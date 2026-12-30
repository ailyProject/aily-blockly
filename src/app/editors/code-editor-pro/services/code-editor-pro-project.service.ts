import { Injectable } from '@angular/core';
import { ActionService, OperationFailureNoticeService } from '@core/app-shell/public-api';
import { ProjectService, type ProjectCopySnapshot } from '@domain/project/public-api';
import { CoderBuildInfoService } from '@domain/build/public-api';
import { coderSourceFailure, runCoderSourceRequest, type CoderSourceCapabilities, type CoderSourceEdit, type CoderSourceRequest, type CoderSourceResult } from './code-editor-pro-source';

export interface CodeEditorProPersistenceBridge {
  saveAll(): Promise<{ ok: boolean; message?: string; dirtyBefore?: number; dirtyAfter?: number }>;
  hasUnsavedChanges(): Promise<boolean>;
  captureCopy?(): Promise<{ token: string; files: Array<{ path: string; bytes: Uint8Array }> }>;
  checkCopy?(token: string): Promise<void>;
  completeCopy?(token: string): Promise<void>;
  sourceReady?(): boolean;
  sourceCapabilities?(): CoderSourceCapabilities | undefined;
  source?(request: CoderSourceRequest): Promise<CoderSourceResult>;
}

type CoderSaveStage = 'editor-connection' | 'editor-buffer' | 'library-dependencies' | 'code-hash';

export class CoderProjectSaveError extends Error {
  readonly code: string;

  constructor(readonly stage: CoderSaveStage, readonly editorSaved: boolean, readonly reported: boolean, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    const code = (cause as { code?: unknown })?.code;
    this.code = typeof code === 'string' ? code : 'CODER_PROJECT_SAVE_FAILED';
  }
}

@Injectable({
  providedIn: 'root',
})
export class CodeEditorProProjectService {
  private initialized = false;
  // Keys only match paths; host calls need the registered spelling because the
  // native project-root check compares it with the on-disk case.
  private readonly persistenceBridges = new Map<string, { path: string; bridge: CodeEditorProPersistenceBridge }>();
  private key(path: string): string {
    return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  constructor(
    private actionService: ActionService,
    private projectService: ProjectService,
    private coderBuildInfo: CoderBuildInfoService,
    private operationFailures?: OperationFailureNoticeService,
  ) {}

  init() {
    if (this.initialized) {
      console.warn('CodeEditorProProjectService 已经初始化，跳过重复初始化');
      return;
    }
    this.initialized = true;
    this.actionService.listen(
      'saveProject',
      () => this.saveAllOpenProjects(),
      'code-editor-pro-save-project',
    );
    this.actionService.listen(
      'project-check-unsaved',
      async () => ({ hasUnsavedChanges: await this.hasUnsavedChanges() }),
      'code-editor-pro-check-unsaved',
    );
    this.actionService.listen(
      'project-save',
      async (action) => {
        const path = action.payload?.path || this.projectService.currentProjectPath;
        try {
          await this.saveAll(path);
          return { success: true, path };
        } catch (error) {
          if (!(error instanceof CoderProjectSaveError)) throw error;
          return { success: false, path, error: error.message, code: error.code,
            coderSave: { stage: error.stage, editorSaved: error.editorSaved, failureReported: error.reported } };
        }
      },
      'code-editor-pro-project-save',
    );
  }

  registerPersistenceBridge(path: string, bridge: CodeEditorProPersistenceBridge): void {
    this.persistenceBridges.set(this.key(path), { path, bridge });
  }

  unregisterPersistenceBridge(path: string, bridge: CodeEditorProPersistenceBridge): void {
    if (this.persistenceBridges.get(this.key(path))?.bridge === bridge) this.persistenceBridges.delete(this.key(path));
  }

  workspaceReady(path: string): boolean {
    return !!path && this.persistenceBridges.get(this.key(path))?.bridge.sourceReady?.() === true;
  }

  workspaceCapabilities(path: string): Record<string, { actions: string[]; formats: string[] }> {
    const bridge = this.persistenceBridges.get(this.key(path))?.bridge;
    if (!bridge?.source || !bridge.sourceReady?.() || typeof window['fs']?.coderWorkspace !== 'function') return {};
    const caps = bridge.sourceCapabilities?.();
    const text = { actions: ['read', 'commit', 'status'], formats: ['text/1'] };
    return {
      ...(caps?.fileProbe === 1 ? { 'coder.file': text } : {}),
      ...(caps?.bufferEdit === 1 ? { 'coder.buffer': text } : {}),
    };
  }

  async workspace(path: string, input: unknown, assertCurrent: () => void): Promise<Record<string, any>> {
    const key = this.key(path), entry = this.persistenceBridges.get(key);
    const resource = (input as { resource?: string })?.resource;
    if (!entry?.bridge.source || !resource || !Object.prototype.hasOwnProperty.call(this.workspaceCapabilities(path), resource))
      return coderSourceFailure('CODER_SOURCE_UNSUPPORTED', 'The current Coder editor does not support this resource.');
    const capabilities = entry.bridge.sourceCapabilities?.();
    const current = () => {
      assertCurrent();
      this.projectService.assertActiveProjectDirectory(entry.path);
      if (this.persistenceBridges.get(key) !== entry || capabilities !== entry.bridge.sourceCapabilities?.())
        throw Object.assign(new Error('The Coder editor changed during the request.'), { code: 'CODER_SOURCE_TARGET_UNCONFIRMED' });
    };
    current();
    return window['fs'].coderWorkspace(entry.path, input, current,
      (request: CoderSourceRequest, settle: (value: CoderSourceResult) => void) => {
        current();
        void entry.bridge.source!(request).then(settle, () => settle({
          ok: false, code: 'CODER_SOURCE_RESULT_UNKNOWN', commandDispatched: true, editOutcome: 'unknown',
        }));
      });
  }

  async source(path: string, input: { file: string; edit?: CoderSourceEdit }, assertCurrent: () => void): Promise<CoderSourceResult> {
    const key = this.key(path), entry = this.persistenceBridges.get(key), native = window['fs'];
    if (typeof native?.captureCoderSourceVersion !== 'function' || typeof native.withCoderSourceWrite !== 'function')
      return coderSourceFailure('CODER_SOURCE_UNSUPPORTED', 'The current Coder host cannot validate source files.');
    if (!entry?.bridge.source)
      return coderSourceFailure('CODER_SOURCE_EDITOR_UNAVAILABLE', 'The current Coder editor is not connected.');
    const current = () => {
      assertCurrent();
      this.projectService.assertActiveProjectDirectory(entry.path);
      if (this.persistenceBridges.get(key) !== entry)
        throw Object.assign(new Error('The Coder editor changed during the source request.'), { code: 'CODER_SOURCE_TARGET_UNCONFIRMED' });
    };
    return runCoderSourceRequest(entry.path, input, current, request => entry.bridge.source!(request), native);
  }

  async saveAll(requestedPath = this.projectService.currentProjectPath): Promise<{ ok: true }> {
    const key = this.key(requestedPath), entry = this.persistenceBridges.get(key);
    const path = entry?.path ?? requestedPath;
    const current = path === this.projectService.currentProjectPath ? this.projectService.captureCurrentProjectGuard?.() : undefined;
    const attachment = () => {
      const proof = window['fs']?.captureProjectAttachment?.(path);
      return proof?.version === 1 && proof.identity ? JSON.stringify(proof) : undefined;
    };
    let original: string | undefined;
    try { original = attachment(); } catch { /* An unavailable attachment cannot authorize continuation. */ }
    const assertEditor = () => {
      this.projectService.assertActiveProjectDirectory(path);
      if (this.persistenceBridges.get(key) !== entry || original && attachment() !== original) {
        throw new Error('Coder 保存对应的编辑器或项目目录已切换。');
      }
    };
    // The editor shortcut can save directly, bypassing ProjectService's menu action.
    const resolveAttachment = this.operationFailures?.captureProjectResolution?.('project_save', 'project-attachment', path);
    let stage: CoderSaveStage = 'editor-connection', editorSaved = false;
    let result: Awaited<ReturnType<CodeEditorProPersistenceBridge['saveAll']>> | undefined;
    try {
      if (!entry) throw new Error(`aily Coder 保存通道尚未就绪: ${requestedPath}`);
      stage = 'editor-buffer';
      assertEditor();
      result = await entry.bridge.saveAll();
      if (!result.ok || result.dirtyAfter !== undefined && result.dirtyAfter !== 0) {
        throw new Error(result.message || 'aily Coder 未能确认全部代码文件已保存');
      }
      editorSaved = true;
      stage = 'library-dependencies';
      assertEditor();
      await this.projectService.saveLibraryChanges(path);
      stage = 'code-hash';
      assertEditor();
      if (path && this.projectService.isAilyCodeProject(path)) await this.coderBuildInfo.updateCodeHash(path);
      resolveAttachment?.();
      return { ok: true };
    } catch (cause) {
      const reporter = this.operationFailures;
      const error = new CoderProjectSaveError(stage, editorSaved, !!reporter, cause);
      const title = editorSaved ? 'Coder 代码已保存，工程保存尚未完成' : 'Coder 工程保存失败';
      const moved = !editorSaved && error.code === 'PROJECT_VIEW_ATTACHMENT_CHANGED';
      reporter?.report({ operation: 'project_save', title, error, projectPath: path, stage: moved ? 'project-attachment' : stage,
        target: moved ? undefined : { editorSaved, ...(typeof result?.dirtyBefore === 'number' ? { dirtyBefore: result.dirtyBefore } : {}),
          ...(typeof result?.dirtyAfter === 'number' ? { dirtyAfter: result.dirtyAfter } : {}) },
        ...(editorSaved && entry && original && current?.() ? { retry: async () => {
          if (!current()) throw new Error('原 Coder 工程视图已切换。');
          assertEditor();
          // A library save can fail after publication. Continue only once the editor and library manager verify clean state.
          if (!await this.hasSavedProject(path)) throw error;
          if (!current()) throw new Error('原 Coder 工程视图已切换。');
          assertEditor();
          if (this.projectService.isAilyCodeProject(path)) await this.coderBuildInfo.updateCodeHash(path);
          return { ok: true };
        } } : {}),
      });
      throw error;
    }
  }

  async saveAllOpenProjects(): Promise<{ ok: true }> {
    await Promise.all([...this.persistenceBridges.values()].map(({ path }) => this.saveAll(path)));
    return { ok: true };
  }

  async prepareCopy(path: string): Promise<ProjectCopySnapshot> {
    const bridge = this.persistenceBridges.get(this.key(path))?.bridge;
    if (!bridge?.captureCopy || !bridge.checkCopy) throw new Error('另存为需要更新后的 Coder 编辑器，请更新编辑器后重试。');
    const captured = await bridge.captureCopy();
    const paths = window['path'];
    const inside = (value: string) => !!value && !paths.isAbsolute(value) && value !== '..' && !/^\.\.[/\\]/.test(value);
    let coderManifestText: string | undefined;
    const files = captured.files.filter(file => {
      const relative = paths.relative(path, file.path);
      if (!inside(relative)) throw new Error(`未保存文件不在当前项目内，请先处理该文件：${file.path}`);
      if (relative.toLowerCase() !== 'package.json') return true;
      if (coderManifestText !== undefined) throw new Error('存在多个未保存的项目清单，请先处理 package.json。');
      try { coderManifestText = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes); }
      catch { throw new Error('请将项目 package.json 转换为 UTF-8 后再另存为。'); }
      return false;
    });
    const dirtyHistory = files.find(file => {
      const relative = window['path'].relative(path, file.path).replaceAll('\\', '/').toLowerCase();
      return relative === '.workspace-history' || relative.startsWith('.workspace-history/')
        || relative === '.aily/workspace-mode.json'
        || relative === '.aily/history-recovery' || relative.startsWith('.aily/history-recovery/');
    });
    if (dirtyHistory) throw new Error(`工程历史文件有未保存的修改，请先在原工程处理：${dirtyHistory.path}`);
    const assertCurrent = async () => {
      if (this.persistenceBridges.get(this.key(path))?.bridge !== bridge) throw new Error('Coder 编辑器已切换，请重新执行另存为。');
      await bridge.checkCopy!(captured.token);
    };
    await assertCurrent();
    return {
      coderManifestText, assertCurrent, release: () => undefined,
      complete: async () => { await bridge.completeCopy?.(captured.token); },
      write: async target => {
        const fs = window['fs'];
        const root = await fs.realpathAsync(target);
        for (const file of files) {
          const relative = paths.relative(path, file.path);
          const destination = paths.join(target, relative);
          // cp preserves symlinks. Never follow one back into A while applying dirty buffers.
          const physical = fs.existsSync(destination) ? await fs.realpathAsync(destination)
            : paths.join(await fs.realpathAsync(paths.dirname(destination)), paths.basename(destination));
          if (!inside(paths.relative(root, physical))) throw new Error(`另存为文件指向项目外部：${relative}`);
          await assertCurrent();
          fs.writeFileSync(destination, file.bytes);
        }
        await assertCurrent();
      },
    };
  }

  /** Missing/unmounted editors are unknown, never implicitly clean. No save. */
  async hasSavedProject(path: string, cachedLibraries = false): Promise<boolean> {
    const key = this.key(path), bridge = this.persistenceBridges.get(key)?.bridge;
    if (!bridge) return false;
    const dirty = (cachedLibraries ? this.projectService.hasCachedLibraryChanges(path)
      : await this.projectService.hasUnsavedLibraryChanges(path)) || await bridge.hasUnsavedChanges();
    return this.persistenceBridges.get(key)?.bridge === bridge && dirty === false;
  }

  /** Recheck the same mounted editor without saving or inspecting unrelated projects. */
  captureBuildBuffer(path: string): (() => Promise<boolean>) | undefined {
    const key = this.key(path), entry = this.persistenceBridges.get(key);
    if (!entry) return undefined;
    return async () => {
      if (this.persistenceBridges.get(key) !== entry) return false;
      const dirty = await entry.bridge.hasUnsavedChanges();
      return this.persistenceBridges.get(key) === entry && dirty === false;
    };
  }

  private async hasUnsavedChanges(): Promise<boolean> {
    const states = await Promise.all([...this.persistenceBridges.values()].map(async ({ path, bridge }) =>
      await this.projectService.hasUnsavedLibraryChanges(path) || await bridge.hasUnsavedChanges()));
    return states.some(Boolean);
  }

  destroy() {
    this.actionService.unlisten('code-editor-pro-save-project');
    this.actionService.unlisten('code-editor-pro-check-unsaved');
    this.actionService.unlisten('code-editor-pro-project-save');
    this.persistenceBridges.clear();
    this.initialized = false;
  }
}
