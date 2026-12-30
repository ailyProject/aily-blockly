import { recordLibraryMutation } from '../../editors/blockly-editor/services/blockly-library-history';
import type { ProjectSaveRequest } from '@domain/project/public-api';
import type { BlocklyProjectDocument } from '../../editors/blockly-editor/services/blockly.service';
import { Injectable, Injector } from '@angular/core';
import { ActionService, OperationFailureNoticeService, UiService, WorkflowService, ProcessState } from '@core/app-shell/public-api';
import { DEPENDENCY_APPLICATION_PORT, NpmService } from '@domain/dependencies/public-api';
import { ConfigService } from '@core/preferences/public-api';
import {
  BlocklyLibraryRuntimeRebuildInput,
  ProjectApplicationPort,
  ProjectService,
  type BlocklySaveAsSnapshot,
  type ProjectSaveDispatchResult,
  type ProjectRecoveryFragment,
  type ProjectConflictChoice,
  type ProjectConflictResolution,
  type AilyDataRef,
  canonicalProjectJsonStringify,
  materializeGenericProjectDataValues,
  projectDataRuntime,
} from '@domain/project/public-api';
import { AiOperationRegistryService } from '@integration/automation/public-api';
import { isAilyLibraryPackageName } from '@shared/public-api';
import { applyCdcSerialPortOverrides } from '../../editors/blockly-editor/components/blockly/abf';
import { BlocklyGeneratorRuntimeService } from '../../editors/blockly-editor/services/blockly-generator-runtime.service';
import { BlocklyService } from '../../editors/blockly-editor/services/blockly.service';
import { _ProjectService as BlocklyEditorProjectService } from '../../editors/blockly-editor/services/project.service';
import { BrowserProjectDocumentService } from './browser-project-document.service';
import { fenceBlocklyWorkspaceInput } from '../../editors/blockly-editor/services/blockly-workspace-edit-lease';
import { CoderProjectRuntimeService } from '../coder/coder-project-runtime.service';
import { NzModalService } from 'ng-zorro-antd/modal';
import { firstValueFrom } from 'rxjs';
import { PasteInstallDialogComponent } from '../../editors/blockly-editor/components/paste-install-dialog/paste-install-dialog.component';
import { AbsWorkspaceSyncService } from '../blockly/abs/abs-workspace-sync.service';
import { openAbsHostStorage } from '../blockly/abs/abs-host-storage';
import { settleAbsProjectOpen } from '../blockly/abs/abs-project-restart';
import { readSavedAbiAfterRecoveryFailure } from '../blockly/abs/abs-project-open';
import { CodeEditorProProjectService } from '../../editors/code-editor-pro/services/code-editor-pro-project.service';
import { observeOpenEnvironment, settleLinkedProjectEnvironment } from '../blockly/environment-settlement';
import { mergeGeneratorMacros } from '../../editors/blockly-editor/services/prepared-generator-config';
import { captureBuildSource } from '../../utils/build-publication.utils';

@Injectable({ providedIn: 'root' })
export class ProjectApplicationAdapter implements ProjectApplicationPort {
  constructor(
    private readonly actionService: ActionService,
    private readonly uiService: UiService,
    private readonly aiOperationRegistry: AiOperationRegistryService,
    private readonly npmService: NpmService,
    private readonly projectService: ProjectService,
    private readonly generatorRuntime: BlocklyGeneratorRuntimeService,
    private readonly blocklyService: BlocklyService,
    private readonly blocklyEditorProjectService: BlocklyEditorProjectService,
    private readonly browserProjectDocument: BrowserProjectDocumentService,
    private readonly injector: Injector,
  ) {
    this.blocklyEditorProjectService.setEnvironmentRuntimeReader?.(async project => {
      const runtime = await this.projectService.readBlocklyEnvironmentRuntime(project);
      const libraryNames = (await this.npmService.getAllInstalledLibraries(project)).map(item => item.name);
      runtime.assertCurrent();
      return { ...runtime, libraryNames };
    });
  }

  get operationFailures(): OperationFailureNoticeService {
    return this.injector.get(OperationFailureNoticeService);
  }

  publishBlocklyEnvironmentMutation(project: string, mutate: (publication: unknown) => Promise<any>, request?: ProjectSaveRequest) {
    return this.blocklyEditorProjectService.publishEnvironmentMutation(project, mutate, request);
  }

  async settleEnvironmentBeforeOpen(project: string, assertCurrent: () => void, startupSignal?: AbortSignal): Promise<void> {
    // Inspect the original transaction before handoff. A damaged history can
    // defer recovery when the saved ABI already provides a canvas to open.
    if (window['fs']?.projectSyncStorageVersion === 2) {
      const storage = await observeOpenEnvironment(() => openAbsHostStorage(project, assertCurrent), startupSignal);
      const observed = startupSignal
        ? { ...storage, read: (key: string) => observeOpenEnvironment(() => storage.read(key), startupSignal) }
        : storage;
      try { await settleAbsProjectOpen(observed, storage.attachment?.root ?? project, assertCurrent); }
      catch (error) { await readSavedAbiAfterRecoveryFailure(observed, error, assertCurrent); }
    }
    await settleLinkedProjectEnvironment(project, assertCurrent, undefined, startupSignal);
  }

  async openCoderBoardSelector(projectPath: string): Promise<void> {
    // A background Coder request must never change the active project's board.
    if (!this.isSameProjectPath(projectPath, this.projectService.currentProjectPath)) return;
    await this.uiService.openBoardSelector(projectPath);
  }

  updateFooterState(state: { state: string; text: string; timeout?: number }): void {
    this.uiService.updateFooterState(state);
  }

  materializeCoderProjectLibraries(projectPath: string): Promise<void> {
    return this.injector.get(DEPENDENCY_APPLICATION_PORT).materializeCoderProjectLibraries(projectPath);
  }

  closeTerminal(): void {
    this.uiService.closeTerminal();
  }

  closeConnectionGraphWindows(): Promise<boolean> {
    return this.uiService.closeConnectionGraphWindows();
  }

  closeBrowserProjectDocument(): Promise<void> {
    return this.browserProjectDocument.closeDocument();
  }

  hasActiveProjectMutation(projectPath: string): boolean {
    return this.aiOperationRegistry.hasBlocking(projectPath)
      || this.isSameProjectPath(projectPath, this.projectService.currentProjectPath)
        && this.generatorRuntime.isActive() && this.blocklyService.isWorkspaceEditInProgress();
  }

  hasActiveBlocklyBuildOrUpload(projectPath: string, libraryOperation = false): boolean {
    if (!this.isSameProjectPath(projectPath, this.projectService.currentProjectPath)) return false;
    return [ProcessState.BUILDING, ProcessState.UPLOADING, ...(!libraryOperation ? [ProcessState.INSTALLING] : [])]
      .includes(this.injector.get(WorkflowService).currentState);
  }

  captureBlocklySaveAsSnapshot(path: string): Promise<BlocklySaveAsSnapshot> {
    return this.blocklyEditorProjectService.captureSaveAsSnapshot(path);
  }

  async hasVerifiedBlocklyBuild(path: string): Promise<boolean> {
    const changed = () => !this.isSameProjectPath(path, this.projectService.currentProjectPath)
      || !this.isSameProjectPath(path, this.blocklyEditorProjectService.currentProjectPath);
    if (changed()) return false;
    const settings = this.injector.get(ConfigService);
    const settingsKey = settings.getCompileSettingsKey();
    const current = () => !changed() && settingsKey === settings.getCompileSettingsKey();
    const boardModule = await this.projectService.getBoardModule();
    if (!current()) return false;
    // _BuilderService is component-scoped. Resolving it from this root
    // adapter creates an unused instance whose in-memory passed flag is false.
    // Read the actual matching build receipt from the current editor capture.
    let verified = false;
    const ready = await this.blocklyService.runWithBackgroundProjectCode(async (prepared, assertCurrent) => {
      assertCurrent();
      const config = { currentProjectPath: path, boardModule, code: prepared.code,
        projectMacros: prepared.projectMacros, generatedArtifacts: prepared.artifacts };
      if (settings.getCompileBackend() === 'cloud') {
        if (!prepared.sourceWorkspace || !window['cloudBuild']?.reusable) return;
        const sourceCapture = captureBuildSource(config, prepared.sourceWorkspace);
        verified = await window['cloudBuild'].reusable({ config: { ...config, sourceCapture } }) === true;
      } else {
        const inspect = window['builder']?.inspectBlocklyCompileProof;
        if (!inspect) throw new Error('Compile evidence bridge unavailable; restart the host.');
        const proof = await inspect(config);
        if (proof?.version !== 1 || !['verified', 'unverified'].includes(proof.status)) {
          throw new Error('Compile evidence is temporarily unavailable.');
        }
        verified = proof.status === 'verified';
      }
      assertCurrent();
    }, () => !current(), false, 'build');
    return ready && current() && verified;
  }

  async createBlocklyCoderProject(path: string): Promise<string> {
    if (window['fs']?.blocklyCoderConversionVersion !== 2) throw new Error('请重启应用后再转换当前 Blockly 源码');
    let target: string | undefined;
    try {
      return await this.blocklyService.runWithPreparedProjectCode((prepared, assertCurrent) => {
        assertCurrent();
        if (!this.isSameProjectPath(path, this.projectService.currentProjectPath)
          || !this.isSameProjectPath(path, this.blocklyEditorProjectService.currentProjectPath)) {
          throw new Error('Blockly 项目已切换，无法转换旧编辑器源码');
        }
        const manifest = JSON.parse(window['fs'].readFileSync(window['path'].join(path, 'package.json'), 'utf8'));
        const merged = mergeGeneratorMacros(manifest, prepared.projectMacros ?? []);
        target = window['fs'].convertBlocklyProjectToCoder(path, undefined, {
          code: prepared.code, artifacts: prepared.artifacts, macros: merged.MACROS,
        });
        return target!;
      });
    } catch (error) {
      if (target) await window['fsp'].rm(target, { recursive: true, force: true });
      throw error;
    }
  }

  captureBlocklyRecoveryCopySnapshot(path: string): Promise<BlocklySaveAsSnapshot> {
    return this.blocklyEditorProjectService.captureRecoveryCopySnapshot(path);
  }

  async captureBlocklyRecoveryFragment(path: string): Promise<ProjectRecoveryFragment> {
    const workspace = this.blocklyService.workspace, token = projectDataRuntime.getSessionToken();
    const assertCurrent = () => {
      if (!this.isSameProjectPath(path, this.projectService.currentProjectPath)
        || !this.isSameProjectPath(path, this.blocklyEditorProjectService.currentProjectPath)
        || workspace !== this.blocklyService.workspace || token !== projectDataRuntime.getSessionToken()
        || this.blocklyService.isWorkspaceEditInProgress()) {
        throw new Error('The partial native view changed or belongs to another project.');
      }
    };
    try {
      assertCurrent();
      const snapshot = this.blocklyService.captureRecoverySnapshot();
      const document = await materializeGenericProjectDataValues(snapshot.document, {
        resolve: async <TValue>(ref: AilyDataRef) => { const value = await projectDataRuntime.resolve<TValue>(ref); assertCurrent(); return value; },
      });
      assertCurrent();
      if (this.blocklyService.captureRecoverySnapshot().documentText !== snapshot.documentText) {
        throw new Error('The partial native view changed while its data references were read.');
      }
      const isCurrent = () => {
        try { assertCurrent(); return this.blocklyService.captureRecoverySnapshot().documentText === snapshot.documentText; }
        catch { return false; }
      };
      return { documentText: canonicalProjectJsonStringify(document), isCurrent,
        freezeForActivation: () => {
          if (!isCurrent()) throw new Error('The partial native view changed before activation.');
          return fenceBlocklyWorkspaceInput(workspace?.getParentSvg?.()?.parentElement ?? undefined);
        } };
    } catch (error) {
      return { error: (error instanceof Error ? error.message : String(error)).slice(0, 2000) };
    }
  }

  hasRunningAi(): boolean {
    return this.aiOperationRegistry.readActive().some(operation => operation.source.startsWith('child-chat-run:')
      || operation.source.startsWith('child-tool:'));
  }

  prepareProjectCopy(projectPath: string) {
    return this.projectService.getProjectMode(projectPath) === 'coder'
      ? this.injector.get(CodeEditorProProjectService).prepareCopy(projectPath)
      : this.injector.get(AbsWorkspaceSyncService).prepareCopy();
  }

  dispatchProjectSave(path: string, timeoutMs: number, request?: ProjectSaveRequest, background = false): Promise<ProjectSaveDispatchResult> {
    return new Promise((resolve) => {
      this.actionService.dispatch('project-save', { path, ...(request ? { saveRequest: request } : {}), ...(background ? { background: true } : {}) }, (result) => {
        const outcome = result.data;
        if (outcome?.code === 'ACTION_HANDLER_UNAVAILABLE') {
          resolve({ success: false, code: 'PROJECT_SAVE_HANDLER_UNAVAILABLE', projectSaved: false,
            generatedCodePublished: false, partial: false, error: '保存处理器尚未就绪，未开始保存。' });
          return;
        }
        if (outcome?.success === false && outcome.coderSave) {
          const { error, code, coderSave } = outcome;
          resolve({ success: false, error, code, coderSave });
          return;
        }
        const structured = outcome && typeof outcome.projectSaved === 'boolean'
          && typeof outcome.generatedCodePublished === 'boolean' && typeof outcome.partial === 'boolean'
          ? outcome : undefined;
        resolve({ ...structured, success: result.success && (!structured || structured.projectSaved && !structured.partial),
          error: structured?.error || (structured?.partial ? '项目文件已保存，但生成代码未完整发布。' : result.error) });
      }, timeoutMs, { requireHandler: true });
    });
  }

  hasSavedCoderProject(path: string): Promise<boolean> {
    return this.injector.get(CodeEditorProProjectService).hasSavedProject(path);
  }

  observeProjectPublication(path: string, request: ProjectSaveRequest, originalTargetPid?: number) {
    return this.injector.get(AbsWorkspaceSyncService).observeNativeSave(path, request, originalTargetPid,
      () => this.projectService.projectViewRevision);
  }

  async inspectBlocklyConflict(path: string) {
    this.assertConflictProject(path);
    return this.injector.get(AbsWorkspaceSyncService).inspectViewConflict();
  }

  async resolveBlocklyConflict(path: string, choice: ProjectConflictChoice, token: string): Promise<ProjectConflictResolution> {
    this.assertConflictProject(path);
    const outcome = await this.injector.get(AbsWorkspaceSyncService).resolveViewConflict(choice, token);
    const projectSaved = outcome.publication.status === 'COMMITTED' && !outcome.requiresReload;
    const generatedCodePublished = outcome.derivedOutputs?.published ?? outcome.warnings.length === 0;
    return { project: path, choice, refreshed: outcome.refreshed, generation: outcome.publication.generation,
      projectSaved, generatedCodePublished, partial: !projectSaved || !generatedCodePublished,
      ...(!projectSaved || !generatedCodePublished ? { code: outcome.derivedOutputs?.code ?? 'ABS_VIEW_RESOLUTION_INCOMPLETE',
        error: outcome.derivedOutputs?.error ?? outcome.publication.error ?? outcome.warnings.join('\n') } : {}) };
  }

  private assertConflictProject(path: string): void {
    if (!this.isSameProjectPath(path, this.projectService.currentProjectPath)
      || this.projectService.getProjectMode(path) !== 'blockly'
      || !this.projectService.getBlocklyProjectLoadStatus(path)?.ready) {
      throw Object.assign(new Error('Conflict resolution requires this fully loaded Blockly project.'), { code: 'ABS_CONTEXT_STALE' });
    }
  }

  hasUnsavedBlocklyChanges(): Promise<boolean> {
    const path = this.projectService.currentProjectPath;
    return new Promise((resolve, reject) => {
      this.actionService.dispatch('project-check-unsaved', {}, (result) => {
        if (path !== this.projectService.currentProjectPath) return reject(new Error('Project changed during the unsaved-state check.'));
        if (!result.success || typeof result.data?.hasUnsavedChanges !== 'boolean') {
          return reject(Object.assign(new Error(result.data?.error || result.error || 'The editor did not return a valid unsaved-state result.'),
            typeof result.data?.code === 'string' ? { code: result.data.code } : {}));
        }
        resolve(result.data.hasUnsavedChanges);
      }, 15000);
    });
  }

  async captureBlocklyLibraryDocument(): Promise<unknown> {
    const workspace = this.blocklyService.workspace, session = projectDataRuntime.getSessionToken();
    const document = this.blocklyService.getProjectAbiForSave(this.blocklyService.getProjectDocument());
    const materialized = await materializeGenericProjectDataValues(document, {
      resolve: async <T>(ref: AilyDataRef) => projectDataRuntime.resolve<T>(ref),
    });
    if (workspace !== this.blocklyService.workspace || session !== projectDataRuntime.getSessionToken()) {
      throw new Error('Project changed while capturing library history.');
    }
    return materialized;
  }

  async prepareBlocklyLibraryEdit(projectPath: string, removedPackages: string[] = [], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const workspace = this.blocklyService.workspace;
    if (!workspace || !this.isBlocklyLibraryRuntimeReady(projectPath)) throw new Error('Blockly library runtime is not ready.');
    this.blocklyService.assertWorkspaceEditAvailable();
    const releaseInput = fenceBlocklyWorkspaceInput(workspace.getParentSvg()?.parentElement ?? undefined, { allowNavigation: true });
    let resumePreprocess: (() => void) | undefined;
    let inputReleased = false;
    const release = () => {
      signal?.removeEventListener('abort', release);
      if (!inputReleased) {
        inputReleased = true;
        releaseInput();
      }
      const resume = resumePreprocess;
      resumePreprocess = undefined;
      resume?.();
    };
    signal?.addEventListener('abort', release, { once: true });
    try {
      resumePreprocess = await this.blocklyEditorProjectService.pauseBackgroundPreprocess(projectPath);
      signal?.throwIfAborted();
      if (workspace !== this.blocklyService.workspace || projectPath !== this.projectService.currentProjectPath) {
        throw new Error('Project changed before the library transaction could start.');
      }
      workspace.cancelCurrentGesture();
      const document = await this.captureBlocklyLibraryDocument();
      signal?.throwIfAborted();
      const used = this.blocklyService.getProjectUsedLibraryManifest(this.projectService.currentPackageData, document as BlocklyProjectDocument);
      if (removedPackages.some(name => used[name])) throw Object.assign(new Error('项目仍在使用待卸载库的积木，请先删除或替换这些积木。'), {code:'LIBRARY_IN_USE'});
      return { document, usedLibraries: Object.keys(used), release, record: (restore: (forward: boolean) => Promise<void | boolean>) => {
        if (workspace !== this.blocklyService.workspace) throw new Error('Blockly workspace changed before recording library history.');
        recordLibraryMutation(workspace, restore, error => this.updateFooterState({ state: 'error', text: String(error instanceof Error ? error.message : error) }));
      } };
    } catch (error) { release(); throw error; }
  }

  async confirmBlocklyLibraryRestore(offer: { forward: boolean; packages: string[];
    changes: { name: string; field?: string; before: string | null; after: string | null }[] }, apply: () => Promise<void>): Promise<boolean> {
    const action = offer.forward ? '重做' : '撤销';
    const changes: typeof offer.changes = offer.changes.length ? offer.changes : offer.packages.map(name => ({ name, after: '锁定版本', before: null }));
    const modal = this.injector.get(NzModalService).create({
      nzContent: PasteInstallDialogComponent, nzFooter: null, nzClosable: false,
      nzMaskClosable: false, nzKeyboard: false, nzWidth: 560,
      nzData: {
        title: `${action}库变更`,
        message: '此操作需要重新安装或移除以下依赖，成功后恢复积木。画布不会自动保存，可能需要联网。',
        confirmText: `恢复依赖并${action}`,
        missingLibs: changes.map(change => ({ name: changes.filter(item => item.name === change.name).length > 1
          ? `${change.name}（${change.field}）` : change.name, blockType: '',
          version: change.after === null ? `移除（当前 ${change.before}）` : `安装 ${change.after}` })),
        installFn: apply,
      },
    });
    return (await firstValueFrom(modal.afterClose))?.result === 'installed';
  }

  isBlocklyLibraryRuntimeReady(path: string): boolean {
    return this.isSameProjectPath(path, this.blocklyEditorProjectService.currentProjectPath)
      && this.blocklyService.isLibraryRuntimeReady();
  }

  hasBlocklyRuntimeRecovery(path: string): boolean {
    return this.isSameProjectPath(path, this.blocklyEditorProjectService.currentProjectPath)
      && this.blocklyEditorProjectService.hasLibraryRuntimeRecovery();
  }

  recoverBlocklyRuntimeInPlace(path: string, signal?: AbortSignal, restoration?: 'dependencies-restored') {
    if (!this.isSameProjectPath(path, this.blocklyEditorProjectService.currentProjectPath)) {
      return Promise.resolve({ ready: false, code: 'PROJECT_RECOVERY_CONTEXT_STALE', message: 'The selected project changed.' });
    }
    return this.blocklyEditorProjectService.recoverRuntimeInPlace(signal, restoration);
  }

  async acknowledgeBlocklyRecoveryDiscard(path: string): Promise<void> {
    if (this.isSameProjectPath(path, this.blocklyEditorProjectService.currentProjectPath)) {
      await this.blocklyEditorProjectService.discardRetainedOperation(path);
    }
  }

  async prepareBlocklyRecoveryDiscard(path: string, mode?: 'discard' | 'reload') {
    if (!this.isSameProjectPath(path, this.blocklyEditorProjectService.currentProjectPath)) throw new Error('The departing recovery view changed.');
    return this.blocklyEditorProjectService.prepareRetainedDiscard(path, mode);
  }

  applyCdcSerialPortOverrides(boardConfig: any, cdcEnabled: boolean): any {
    return applyCdcSerialPortOverrides(boardConfig, cdcEnabled);
  }

  async rebuildActiveBlocklyLibraryRuntime(
    input: BlocklyLibraryRuntimeRebuildInput,
  ): Promise<boolean> {
    const {
      projectPath,
      packageContent,
      runtimeSignature,
      previousRuntimeSignature,
    } = input;
    if (
      !this.generatorRuntime.isActive()
      || !this.isSameProjectPath(projectPath, this.projectService.currentProjectPath)
    ) {
      return false;
    }

    const packageJson = JSON.parse(packageContent);
    const workspace = this.blocklyService.workspace;
    const libraryNames = (await this.npmService.getAllInstalledLibraries(projectPath))
      .map((item) => item.name);
    if (workspace !== this.blocklyService.workspace
      || !this.isSameProjectPath(projectPath, this.projectService.currentProjectPath)) {
      throw new Error('Project changed while discovering libraries for runtime rebuild.');
    }
    input.assertOwner?.();
    const loadedLibraryNames = Array.from(this.blocklyService.loadedLibraryInfos.values())
      .map((item) => item.packageName);
    const declaredLibraryNames = new Set(
      Object.keys({
        ...(packageJson?.dependencies || {}),
        ...(packageJson?.devDependencies || {}),
        ...(packageJson?.optionalDependencies || {}),
      }).filter((name) => isAilyLibraryPackageName(name)),
    );
    const scannedLibraryNames = new Set(libraryNames);
    const missingRetainedLibraryNames = [...new Set(loadedLibraryNames)]
      .filter((name) => declaredLibraryNames.has(name) && !scannedLibraryNames.has(name))
      .sort((a, b) => a.localeCompare(b));
    if (missingRetainedLibraryNames.length > 0) {
      throw new Error(
        '[BlocklyLibraryRuntime] retained dependencies are not ready: '
        + missingRetainedLibraryNames.join(', '),
      );
    }

    // getAllInstalledLibraries() already returns the toolbox's canonical order.
    const orderedLibraryNames = [...new Set(libraryNames)];
    const normalizedLibraryNames = [...orderedLibraryNames].sort((a, b) => a.localeCompare(b));
    const normalizedLoadedLibraryNames = [...new Set(loadedLibraryNames)].sort((a, b) => a.localeCompare(b));
    if (
      input.retainedDocument === undefined
      && previousRuntimeSignature === runtimeSignature
      && this.isBlocklyLibraryRuntimeReady(projectPath)
      && JSON.stringify(normalizedLoadedLibraryNames) === JSON.stringify(normalizedLibraryNames)
    ) {
      return false;
    }

    this.projectService.currentPackageData = packageJson;
    this.blocklyEditorProjectService.currentPackageData = packageJson;
    window['packageJson'] = packageJson;
    this.blocklyService.setToolboxSortOrder(packageJson?.blocklyToolboxOrder);
    await this.blocklyEditorProjectService.rebuildLibraryRuntime({
      projectPath,
      packageJson,
      libraryNames: orderedLibraryNames,
      projectService: this.projectService,
    }, input.assertOwner, input.retainedDocument as BlocklyProjectDocument | undefined);
    return true;
  }

  reinstallAilyCodeDependencies(projectPath: string): Promise<boolean> {
    if (!this.isSameProjectPath(projectPath, this.projectService.currentProjectPath)) {
      // Conversion installs into an inactive Coder context, never the active Blockly manifest.
      return this.injector.get(CoderProjectRuntimeService).getSession(projectPath).injector
        .get(NpmService).reinstallDepsForAilyCodeBoardSwitch(projectPath);
    }
    return this.npmService.reinstallDepsForAilyCodeBoardSwitch(projectPath);
  }

  private isSameProjectPath(left: string, right: string): boolean {
    const normalize = (value: string) => String(value || '')
      .replace(/\\/g, '/')
      .replace(/\/+$/u, '')
      .toLowerCase();
    return normalize(left) === normalize(right);
  }
}
