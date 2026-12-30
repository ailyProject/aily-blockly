import { Injectable, NgZone, Optional } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';

import {
  CmdOutput,
  isCmdTerminalOutput,
  CmdService,
  CrossPlatformCmdService,
  LogService,
  PlatformService,
  ElectronService,
  ChatPerformanceTracer,
} from '@core/platform/public-api';

import { NzMessageService } from 'ng-zorro-antd/message';
import { NoticeService, ActionState, ActionService, WorkflowService, ProcessState, yieldForNoticePaint } from '@core/app-shell/public-api';
import { ProjectService, ProjectDebugConfigurationService, projectDataRuntime } from '@domain/project/public-api';
import { ConfigService } from '@core/preferences/public-api';
import { MetricsService } from '@core/metrics/public-api';
import { type BlockCodeMapping } from '../components/blockly/generators/arduino/arduino';
import { BlocklyService } from './blockly.service';
import { _ProjectService as BlocklyProjectService } from './project.service';
import { canDeferGeneratedArtifactRecovery, isBuildWorkspaceBusyError, writePreparedArduinoGeneratedArtifacts } from './generated-code-artifacts';
import { BuilderService, CompileValidationService, persistBuildResult, buildCancelledResult, createProjectBuildLog, capturedBuildInput, resolveCurrentBuildExecution, runUploadVerification, type ProjectBuildLog, type BuildCheckpoint, type BuildInput, type BuildProvenance, type BlocklyBuildInput, type BuildSnapshot, type ResolvedBuildExecution } from '@domain/build/public-api';
import { NpmService } from '@domain/dependencies/public-api';
import { firstValueFrom } from 'rxjs';
import { debounceTime, filter } from 'rxjs/operators';

import {
  AilyBuilderOutputLineBuffer,
  AilyBuilderProgressEvent,
  isAilyBuilderProgressLine,
  parseAilyBuilderProgressLine,
  parseProgramStorageError,
  parseLegacyAilyBuilderProgressLine
} from '../../../utils/aily-builder-progress.utils';

import { parseToolLoadFailure } from '../../../utils/aily-builder-tool-load';
import { appendProjectLog, type ProjectLogLevel } from '../../../utils/project-log.utils';
import { writeBuildRequest, captureBuildRequestGuard, captureUploadInputGuard, buildManifestForGuard, buildSourceStale } from '../../../utils/build-request.utils';
import { BlocklyCodePreparationInvalidatedError, type PreparedBlocklyCode } from './prepared-project-code';
import { assertBlocklyBuildSource } from './blockly-build-source';
import { publishGeneratorMacros } from './prepared-generator-config';
import { isBlocklyWorkspaceInteracting } from '../utils/blockly-performance';
import { patchBuildMetadata, captureBuildSource } from '../../../utils/build-publication.utils';
import { getActiveProjectGeneratorRevision } from './blockly-generator-runtime.service';
import { readBoardSimulationCapabilities, savedSimulationConfigurationBoard } from '../../../integrations/simulator/board-capability-check';
import { includesWifi } from '../../../integrations/simulator/wifi-sdk-capability';
import { validateProjectSceneHeadV1 } from '@aily-project/simulator-protocol/scene';
import type { SceneEditorDocumentV2 } from '@aily-project/scene-model';
import { BuildSourceQueryService } from '../../../integrations/build/build-source-query.service';
import { createSimulatorSceneGpioBuildMetadata } from '../../../integrations/simulator/simulator-scene-gpio-build-metadata';
import { sha256Hex } from '../../../utils/crypto.utils';
import { runCloudBuildWithProgress, cloudBuildProgressPresentation, CLOUD_BUILD_LOCAL_REQUESTED, isUnsupportedCloudBuild } from '../../../utils/cloud-build-progress.utils';
import { withLocalBuildSwitch, CLOUD_BUILD_CLOUD_REQUESTED } from '../../../utils/local-build-switch.utils';
import type { CloudBoardProfile } from '../../../utils/cloud-build-settings.utils';
import { createCloudBuildLocalRetry } from '../../../utils/cloud-build-local-retry.utils';
import { BlocklyProjectFailureNoticeService } from '../../../integrations/blockly/blockly-project-failure-notice.service';
import {
  PYTHON_PROJECT_ENTRY,
  normalizeProjectMode,
  resolveLinuxBoardProjectRoute,
} from '@shared/public-api';

const AILY_CHAT_LEX_COMPLETION_PENDING_COUNT_KEY = '__AILY_CHAT_LEX_COMPLETION_PENDING_COUNT__';
const AILY_CHAT_AGENT_LOOP_PENDING_COUNT_KEY = '__AILY_CHAT_AGENT_LOOP_PENDING_COUNT__';
const PREPROCESS_IDLE_TIMEOUT_MS = 1800;
const PREPROCESS_PENDING_CHAT_POLL_MS = 500;
const PREPROCESS_PENDING_RETRY_MS = 2000;
const PREPROCESS_PENDING_CHAT_MAX_WAIT_MS = 10_000;
const PREPROCESS_POST_CHAT_QUIET_MS = 1500;
const PREPROCESS_SLOW_PHASE_MS = 32;
const PREPROCESS_ERROR_OUTPUT_LIMIT = 64 * 1024;
type BuildPreparation = Partial<Omit<BlocklyBuildInput, 'graphSemanticRevision' | 'requestId'>>;
type BuildActionState = ActionState & { buildInput?: BuildInput };

@Injectable({ providedIn: 'root' })

export class _BuilderService {
  private buildAttempt = 0;
  private cloudBuildUsesIsolatedWorkspace = false;
  private activeBuildLog?: ProjectBuildLog;
  private activeExecutionConfig?: any;
  private explicitPreprocess?: { requestId: string; cancellation: AbortController; config?: any };

  private isolatedBuilds(): boolean { return window['builder']?.isolatedBuildExecutionVersion === 1; }

  private async prepareExecution(config: any, workspace: PreparedBlocklyCode['sourceWorkspace'],
    operation: 'compile' | 'preprocess', assertCurrent: () => void): Promise<any> {
    const prepare = () => {
      assertCurrent();
      this.projectService.assertActiveProjectDirectory?.(config.currentProjectPath);
      return this.isolatedBuilds() ? window['builder'].prepareBuildExecution(config, workspace, operation) : config;
    };
    return window['builder']?.sharedBuildExecutionVersion === 1
      ? this.builderService.runSharedBuildPreparation(config.currentProjectPath, prepare)
      : prepare();
  }

  private async abandonPreparedPreprocess({ currentProjectPath, execution, sourceCapture }: any): Promise<void> {
    try { await window['builder']?.abandonPreparedPreprocess?.({ currentProjectPath, execution, sourceCapture }); }
    catch (error) { console.warn('Could not retire unstarted background preprocess inputs:', error); }
  }

  async getCurrentBuildPath(signal?: AbortSignal): Promise<string> {
    if (!this.isolatedBuilds()) return this.projectService.getBuildPath();
    const execution = await resolveCurrentBuildExecution(this.projectService.currentProjectPath, signal);
    return execution?.buildPath ?? '';
  }

  constructor(
    private cmdService: CmdService,
    private crossPlatformCmdService: CrossPlatformCmdService,
    private message: NzMessageService,
    private translate: TranslateService,
    private noticeService: NoticeService,
    private logService: LogService,
    private workflowService: WorkflowService,
    private configService: ConfigService,
    private actionService: ActionService,
    private projectService: ProjectService,
    private blocklyService: BlocklyService,
    private platformService: PlatformService,
    private electronService: ElectronService,
    private npmService: NpmService,
    private compileValidationService: CompileValidationService,
    private ngZone: NgZone,
    private projectDebugConfigurationService:
      ProjectDebugConfigurationService,
    private metrics: MetricsService,
    private builderService: BuilderService,
    @Optional() private blocklyProjectService?: BlocklyProjectService,
    @Optional() private buildSourceQuery?: BuildSourceQueryService,
    @Optional() private projectFailureNotice?: BlocklyProjectFailureNoticeService,
  ) { }

  // buildInProgress = false;
  private streamId: string | null = null;
  private buildSubscription: any = null; // 保存订阅引用
  private buildPromiseReject: any = null; // 保存 Promise 的 reject 函数
  private buildCancellation: AbortController | null = null;
  private activeBuildRequestId: string | null = null;
  // 云任务独立绑定请求号和取消回执，忽略上一轮编译的进度，并等取消完成后释放构建状态。
  private activeCloudRequestId: string | null = null;
  private cloudCancelPromise: Promise<unknown> | null = null;
  private localSwitchAction?: () => void;
  private localStopPending: Promise<unknown> = Promise.resolve();
  private simulationProcessReleased?: Promise<void>;
  private buildCompleted = false;
  private isErrored = false; // 标识是否为错误状态
  private buildStartTime: number = 0; // 编译开始时间
  private progressTimer: any = null; // 进度检查定时器
  private currentProgress: number = 0; // 当前显示的进度
  private hasReceivedRealProgress: boolean = false; // 是否已收到真实进度
  private dependencySubscription: any = null; // 保存依赖变化订阅引用
  private preprocessProcess: any = null; // 保存当前运行的预处理订阅
  private preprocessStreamId: string | null = null; // 保存预处理的 streamId
  private isolatedPreprocessStreamId: string | null = null;
  private preprocessError: string | null = null; // 保存预编译错误信息
  private preprocessFullError: string = ''; // 保存预编译完整错误日志
  private pendingPrecompile: boolean = false; // 标记是否有待处理的预编译
  private preprocessRunGeneration = 0;
  private preprocessSavePauses = 0;
  private preprocessPreparations = new Set<number>();
  private pendingPrecompileTimer: ReturnType<typeof setTimeout> | null = null;
  private preprocessStop: Promise<void> | null = null;
  private pendingPrecompileBlockedLogged = false;
  private aiWaitingSubscription: any = null; // 保存 AI 等待状态订阅引用
  private workflowStateSubscription: any = null; // 保存流程状态订阅引用
  private lastWorkflowState: ProcessState | null = null;

  currentProjectPath = "";
  lastCode = "";
  passed = false;
  cancelled = false;

  boardJson: any = null;
  isUploading = false;

  private initialized = false; // 防止重复初始化
  private codePreparationSequence = 0;

  private t(key: string, params?: Record<string, any>): string {
    return this.translate.instant(`BLOCKLY_EDITOR.BUILD.${key}`, params);
  }

  private isCloudBuild(): boolean {
    return this.configService.getCompileBackend() === 'cloud' && this.projectService.isCloudBuild();
  }

  private compileSettingsKey(): string {
    return this.configService.getCompileSettingsKey();
  }

  private buildNoticeTitle(boardName: string): string {
    return this.t('RUNNING_TITLE', { board: boardName });
  }

  private buildProgressText(progress: AilyBuilderProgressEvent): string {
    const translationKey = `BLOCKLY_EDITOR.BUILD.PROGRESS_${progress.stage.toUpperCase()}`;
    const translated = this.translate.instant(translationKey);

    return translated === translationKey ? progress.message : translated;
  }

  private appendCompileLog(message: string, level: ProjectLogLevel = 'INFO'): void {
    appendProjectLog(this.projectService.currentProjectPath, 'compile', level, message);
  }

  private messageWithDuration(message: string, seconds: string): string {
    return this.t('MESSAGE_WITH_DURATION', { message, seconds });
  }

  private updateCancelledNotice(buildDuration: string, setTimeout = 5000): void {
    this.noticeService.update({
      title: this.t('CANCELLED_TITLE'),
      text: this.t('CANCELLED_WITH_TIME', { seconds: buildDuration }),
      state: 'warn',
      setTimeout,
      isCancellationNotice: true
    });
  }

  private isInstallInProgress(): boolean {
    return this.preprocessSavePauses > 0 || this.npmService.isInstalling || this.workflowService.currentState === ProcessState.INSTALLING;
  }

  private getPendingChatBackgroundOperationCount(): number {
    const value = (globalThis as Record<string, unknown>)[AILY_CHAT_LEX_COMPLETION_PENDING_COUNT_KEY];

    return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
  }

  private getPendingChatAgentLoopCount(): number {
    const value = (globalThis as Record<string, unknown>)[AILY_CHAT_AGENT_LOOP_PENDING_COUNT_KEY];

    return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
  }

  private getPendingChatBlockingOperationCount(): number {
    return this.getPendingChatBackgroundOperationCount() + this.getPendingChatAgentLoopCount();
  }

  private waitForOneIdleBoundary(): Promise<void> {
    return new Promise(resolve => {
      const requestIdle = (globalThis as any).requestIdleCallback as
        | ((callback: () => void, options?: { timeout?: number }) => number)
        | undefined;

      if (typeof requestIdle === 'function') {
        requestIdle(() => resolve(), { timeout: PREPROCESS_IDLE_TIMEOUT_MS });

        return;
      }

      setTimeout(resolve, PREPROCESS_PENDING_CHAT_POLL_MS);
    });
  }

  private waitForDelay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private recordPreprocessDuration(tag: string, startedAt: number, detail?: string): void {
    const durationMs = Date.now() - startedAt;

    ChatPerformanceTracer.recordDuration(
      `builder_preprocess_${tag}`,
      durationMs,
      detail,
      { slowThresholdMs: PREPROCESS_SLOW_PHASE_MS },
    );

    if (durationMs >= PREPROCESS_SLOW_PHASE_MS) {
      console.info('[Builder][PreprocessSchedule] slow phase', {
        tag,
        durationMs,
        detail,
      });
    }
  }

  private async runBuilderPreprocessPhase<T>(
    tag: string,
    operation: () => T | Promise<T>,
    detail?: string,
  ): Promise<T> {
    const startedAt = Date.now();

    try {
      return await ChatPerformanceTracer.runWithSurface(
        'builder_preprocess',
        operation,
        detail ? `${tag}:${detail}` : tag,
      );
    } finally {
      this.recordPreprocessDuration(tag, startedAt, detail);
    }
  }

  /** Builds read a stable snapshot; only save/ABS edits may take the input fence.
   * Wait outside the project queue so an explicit save can still commit an open
   * editor. Recheck inside the queued reader to cover interactions that start
   * during resource preparation, not just the first idle check.
   */
  private async runWithInteractiveProjectCode<T>(
    workspace: BlocklyService['workspace'],
    consume: (prepared: PreparedBlocklyCode & { code: string }, assertCurrent: () => void) => Promise<T>,
    force: boolean,
    isCancelled: () => boolean,
  ): Promise<T> {
    const projectPath = this.projectService.currentProjectPath;
    const session = projectDataRuntime.getSessionToken();
    const runtimeRevision = getActiveProjectGeneratorRevision();
    const pageId = this.blocklyService.getActivePageId();
    const sequence = this.codePreparationSequence;

    const assertContext = () => {
      if (isCancelled()) throw new BlocklyCodePreparationInvalidatedError(this.t('CANCELLED_TITLE'));

      if (projectPath !== this.projectService.currentProjectPath || session !== projectDataRuntime.getSessionToken()) {
        throw buildSourceStale('project', 'Project changed before code capture.');
      }
      assertBlocklyBuildSource(this.projectService, 'compile');
      if (sequence !== this.codePreparationSequence || workspace !== this.blocklyService.workspace) {
        throw buildSourceStale('workspace', 'Workspace changed before code capture.');
      }

      if (pageId !== this.blocklyService.getActivePageId()) throw buildSourceStale('page', 'Active page changed before code capture.');
      if (runtimeRevision !== getActiveProjectGeneratorRevision()) throw buildSourceStale('generator', 'Generator changed before code capture.');
    };

    const interacting = () => this.blocklyService.isWorkspaceEditBlocked() || isBlocklyWorkspaceInteracting(workspace);

    while (true) {
      assertContext();

      if (!interacting()) {
        let result: T;

        try {
          const ready = await this.blocklyService.runWithBackgroundProjectCode(async (prepared, assertCurrent) => {
            assertContext();

            result = await consume(prepared, () => { assertContext(); assertCurrent(); });
          }, () => isCancelled() || sequence !== this.codePreparationSequence || interacting(), force, 'build');

          assertContext();

          if (ready) return result!;
        } catch (error) {
          assertContext();

          if (!isBuildWorkspaceBusyError(error)) throw error;
        }
      }

      await this.waitForDelay(100);
    }
  }

  private async generateWorkspaceCodeForPreprocess(
    workspace: BlocklyService['workspace'],
    detail?: string,
    forceGenerate = false,
    writeSketch = false,
    isCancelled: () => boolean = () => false,
  ): Promise<string> {
    await this.waitForOneIdleBoundary();

    const projectPath = this.projectService.currentProjectPath;

    return this.runBuilderPreprocessPhase(
      'workspace_to_code',
      () => this.runWithInteractiveProjectCode(workspace, async (prepared, assertCurrent) => {
        if (workspace !== this.blocklyService.workspace || projectPath !== this.projectService.currentProjectPath) throw new Error('Build project changed.');
        if (!this.isolatedBuilds() || this.isCloudBuild()) await publishGeneratorMacros(projectPath, prepared.projectMacros, assertCurrent);

        assertCurrent();

        if (!this.isolatedBuilds() || this.isCloudBuild()) await writePreparedArduinoGeneratedArtifacts(projectPath, prepared.artifacts, writeSketch ? prepared.code : undefined);

        assertCurrent();
        this.blocklyService.publishPreparedCodeView(prepared.code, prepared.blockCodeMapText ?? null);

        return prepared.code;
      }, forceGenerate, isCancelled),
      detail,
    );
  }

  /**
   * Capture code and its serialized Blockly source map inside the same
   * synchronous workspaceToCode() phase. The active project generator's
   * blockCodeMap is mutable runtime state, so reading it after an await could
   * pair a newer map with older sketch bytes.
   */
  private async generateWorkspaceBuildSnapshotForPreprocess(
    workspace: BlocklyService['workspace'],
    detail?: string,
    checkpoint?: BuildCheckpoint,
    isCancelled: () => boolean = () => false,
    captureOnly = false,
  ): Promise<{
    code: string;

    projectMacros: PreparedBlocklyCode['projectMacros'];
    generatedArtifacts: PreparedBlocklyCode['artifacts'];
    sourceWorkspace: PreparedBlocklyCode['sourceWorkspace'];
    assertFresh: () => void;
    blockSourceMappings: Array<{
      blockId: string;
      executionRole: 'statement' | 'value';
      ranges: Array<{ startLine: number; endLine: number }>;
      executableRanges: Array<{ startLine: number; endLine: number }>;
      supportRanges: Array<{ startLine: number; endLine: number }>;
    }>;
  }> {
    await this.waitForOneIdleBoundary();

    const projectPath = this.projectService.currentProjectPath;

    return this.runBuilderPreprocessPhase(
      'workspace_to_code',
      () => this.runWithInteractiveProjectCode(workspace, async (prepared, assertCurrent) => {
        if (workspace !== this.blocklyService.workspace || projectPath !== this.projectService.currentProjectPath) throw new Error('Build project changed.');
        // The prepared revision is guarded for the entire publication, including
        // artifact writes; record the code/map snapshot before that async I/O.
        if (checkpoint) checkpoint.inputCapturedAt = Date.now();

        const publish = !captureOnly && (!this.isolatedBuilds() || this.isCloudBuild());

        if (publish) await publishGeneratorMacros(projectPath, prepared.projectMacros, assertCurrent);

        assertCurrent();

        if (publish) await writePreparedArduinoGeneratedArtifacts(projectPath, prepared.artifacts);

        assertCurrent();
        this.blocklyService.publishPreparedCodeView(prepared.code, prepared.blockCodeMapText ?? null);

        const assertFresh = this.captureBuildSourceGuard(workspace, projectPath, prepared.revision);

        return { code: prepared.code, projectMacros: prepared.projectMacros, generatedArtifacts: prepared.artifacts,
          sourceWorkspace: prepared.sourceWorkspace, assertFresh,
          blockSourceMappings: this.createBlockSourceMappings(
          new Map(prepared.blockCodeMapText ? JSON.parse(prepared.blockCodeMapText) : []), workspace,
        ) };
      }, false, isCancelled),
      detail,
    );
  }

  /** Save-only view changes do not change the captured build revision. */
  private captureBuildSourceGuard(workspace: BlocklyService['workspace'], projectPath: string, revision: number): () => void {
    const runtimeRevision = getActiveProjectGeneratorRevision();
    const dataSession = projectDataRuntime.getSessionToken(), pageId = this.blocklyService.getActivePageId();

    return () => {
      if (projectPath !== this.projectService.currentProjectPath || dataSession !== projectDataRuntime.getSessionToken()) {
        throw buildSourceStale('project', 'Project changed after code capture.');
      }

      if (workspace !== this.blocklyService.workspace) throw buildSourceStale('workspace', 'Workspace changed after code capture.');
      if (this.blocklyService.isWorkspaceEditBlocked()) throw buildSourceStale('busy', 'Workspace is unavailable for source verification.');
      if (pageId !== this.blocklyService.getActivePageId()) throw buildSourceStale('page', 'Active page changed after code capture.');
      if (runtimeRevision !== getActiveProjectGeneratorRevision()) throw buildSourceStale('generator', 'Generator changed after code capture.');

      if (revision !== this.blocklyService.captureBuildSnapshot().revision) {
        throw buildSourceStale('blocks', 'Blockly source changed after code capture.');
      }
    };
  }

  private appendPreprocessErrorOutput(value: unknown): void {
    const text = typeof value === 'string' ? value : String(value ?? '');

    if (!text) {
      return;
    }

    this.preprocessFullError = `${this.preprocessFullError}${text}\n`
      .slice(-PREPROCESS_ERROR_OUTPUT_LIMIT);
  }

  private cancelBackgroundPreprocess(): void {
    const streamId = this.preprocessStreamId;

    if (!streamId || this.preprocessStop) return;

    ++this.preprocessRunGeneration;

    const detached = this.detachIsolatedPreprocess();

    // Keep observing ownership even after the stream's diagnostics become stale.
    const stopping = this.cmdService.kill(streamId).then(stopped => {
      if (this.preprocessStreamId !== streamId) return;
      if (!stopped) throw new Error('预处理任务未确认停止。');

      this.preprocessProcess?.unsubscribe?.();

      this.preprocessProcess = null;
      this.preprocessStreamId = null;
    }).finally(() => {
      if (this.preprocessStop === stopping) this.preprocessStop = null;
    });

    if (!detached) this.preprocessStop = stopping;

    void stopping.catch((error) => {
      console.warn('终止预编译进程失败:', error);
    });
  }

  /** The native observer can outlive the UI owner of a private execution. */
  private detachIsolatedPreprocess(): boolean {
    if (!this.preprocessStreamId || this.preprocessStreamId !== this.isolatedPreprocessStreamId) return false;

    this.preprocessProcess?.unsubscribe();

    this.preprocessProcess = null;
    this.preprocessStreamId = null;
    this.isolatedPreprocessStreamId = null;

    return true;
  }

  private async writeSimulatorSceneGpioBuildMetadata(
    sceneDocument: SceneEditorDocumentV2,
    tempPath: string,
    sourceText: string,
    graphSemanticRevision: string,
  ): Promise<{
    sceneGpioDirectionsPath: string;
    sceneGpioPullsPath: string;
  }> {
    const metadata = createSimulatorSceneGpioBuildMetadata(
      sceneDocument,
      sourceText,
      graphSemanticRevision,
    );

    const sceneGpioDirectionsPath = this.electronService.pathJoin(
      tempPath,
      'aily-scene-gpio-directions.json',
    );

    const sceneGpioPullsPath = this.electronService.pathJoin(
      tempPath,
      'aily-scene-gpio-pulls.json',
    );

    await Promise.all([
      this.writeTextFile(
        sceneGpioDirectionsPath,
        `${JSON.stringify({
          schemaVersion: 1,
          kind: 'aily-scene-gpio-directions',
          graphSemanticRevision,
          directions: metadata.directions,
        }, null, 2)}\n`,
      ),
      this.writeTextFile(
        sceneGpioPullsPath,
        `${JSON.stringify({
          schemaVersion: 1,
          kind: 'aily-scene-gpio-pulls',
          graphSemanticRevision,
          pulls: metadata.pulls,
        }, null, 2)}\n`,
      ),
    ]);

    return {
      sceneGpioDirectionsPath,
      sceneGpioPullsPath,
    };
  }

  private async writeTextFile(filePath: string, content: string): Promise<void> {
    const fsApi = window['fs'] as {
      writeFileSync?: (path: string, content: string) => void;

      promises?: {
        writeFile?: (path: string, content: string) => Promise<void>;
      };
    };

    if (typeof fsApi.promises?.writeFile === 'function') {
      await fsApi.promises.writeFile(filePath, content);

      return;
    }

    await this.waitForOneIdleBoundary();
    fsApi.writeFileSync?.(filePath, content);
  }

  private async waitForBackgroundPreprocessIdle(reason: string): Promise<void> {
    const startedAt = Date.now();
    let pendingChatOperations = this.getPendingChatBlockingOperationCount();

    while (pendingChatOperations > 0 && Date.now() - startedAt < PREPROCESS_PENDING_CHAT_MAX_WAIT_MS) {
      console.info('[Builder][PreprocessSchedule] waiting for chat background completion', {
        reason,
        pendingChatOperations,
        pendingAgentLoops: this.getPendingChatAgentLoopCount(),
        pendingCompletions: this.getPendingChatBackgroundOperationCount(),
        waitMs: Date.now() - startedAt,
      });

      await this.waitForDelay(PREPROCESS_PENDING_CHAT_POLL_MS);

      pendingChatOperations = this.getPendingChatBlockingOperationCount();
    }

    if (reason === 'ai-complete') {
      await this.waitForDelay(PREPROCESS_POST_CHAT_QUIET_MS);
    }

    await this.waitForOneIdleBoundary();

    console.info('[Builder][PreprocessSchedule] idle boundary reached', {
      reason,
      waitMs: Date.now() - startedAt,
      pendingChatOperations: this.getPendingChatBlockingOperationCount(),
      pendingAgentLoops: this.getPendingChatAgentLoopCount(),
      pendingCompletions: this.getPendingChatBackgroundOperationCount(),
    });
  }

  private shouldCancelBackgroundPreprocess(runGeneration: number): boolean {
    if (!this.initialized) return true;

    // 云模式由服务器分析依赖，不启动依赖本机 SDK 的后台预处理。
    if (this.isCloudBuild()) { this.pendingPrecompile = false; return true; }

    const shouldCancel = runGeneration !== this.preprocessRunGeneration
      || this.projectService.isProjectTransitionInProgress?.(this.projectService.currentProjectPath)
      || this.blocklyService.aiWaiting
      || this.getPendingChatBlockingOperationCount() > 0
      || this.isUploading
      || this.isInstallInProgress()
      || [ProcessState.BUILDING, ProcessState.UPLOADING].includes(this.workflowService.currentState);

    if (shouldCancel) {
      this.pendingPrecompile = true;
    }

    return shouldCancel;
  }

  private triggerPendingPrecompile(reason: string, logMessage: string): void {
    if (this.isCloudBuild()) { this.pendingPrecompile = false; return; }

    if (!this.pendingPrecompile) {
      return;
    }

    if (this.pendingPrecompileTimer) {
      return;
    }

    this.pendingPrecompileTimer = setTimeout(() => {
      this.pendingPrecompileTimer = null;

      const pendingChatOperations = this.getPendingChatBlockingOperationCount();

      if (this.blocklyService.aiWaiting || pendingChatOperations > 0) {
        if (!this.pendingPrecompileBlockedLogged) {
          this.pendingPrecompileBlockedLogged = true;

          console.info('[Builder][PreprocessSchedule] agent loop still active, keep preprocess pending', {
            reason,
            pendingChatOperations,
            pendingAgentLoops: this.getPendingChatAgentLoopCount(),
            pendingCompletions: this.getPendingChatBackgroundOperationCount(),
          });
        }

        this.schedulePendingPrecompileRetry(reason, logMessage);

        return;
      }

      const currentState = this.workflowService.currentState;

      if (currentState === ProcessState.BUILDING || currentState === ProcessState.UPLOADING || this.isInstallInProgress()) {
        this.pendingPrecompile = true;

        return;
      }

      console.log(logMessage);

      this.pendingPrecompileBlockedLogged = false;
      this.pendingPrecompile = false;

      this.blocklyService.dependencySubject.next(reason);
    }, 800);
  }

  private schedulePendingPrecompileRetry(reason: string, logMessage: string): void {
    this.pendingPrecompile = true;

    if (this.pendingPrecompileTimer) {
      return;
    }

    this.pendingPrecompileTimer = setTimeout(() => {
      this.pendingPrecompileTimer = null;

      this.triggerPendingPrecompile(reason, logMessage);
    }, PREPROCESS_PENDING_RETRY_MS);
  }

  private async getMissingBoardDependencies(): Promise<string[]> {
    const boardPackageJson = await this.projectService.getBoardPackageJson();

    return this.npmService.getMissingBoardDependencies(boardPackageJson);
  }

  private formatMissingBoardDependenciesMessage(missingDependencies: string[]): string {
    return `开发板依赖未安装完成，请先修复依赖安装: ${missingDependencies.join(', ')}`;
  }

  init() {
    if (this.initialized) {
      console.warn('_BuilderService 已经初始化过了，跳过重复初始化');

      return;
    }

    this.initialized = true;

    this.actionService.listen('compile-begin', async (action) => {
      const checkpoint: BuildCheckpoint = {};

      try {
        const graphSemanticRevision =
          action.payload?.graphSemanticRevision as string | undefined;

        const requestId = action.payload?.requestId as string | undefined;
        const preparation = { projectPath: action.payload?.projectPath, clearCache: action.payload?.clearCache === true,
          backend: action.payload?.backend, localFallback: action.payload?.localFallback, sceneDocument: action.payload?.sceneDocument,
          sourceDocumentSchemaVersion: action.payload?.sourceDocumentSchemaVersion,
          source: action.payload?.source, simulationDebug: action.payload?.simulationDebug === true };

        const result = action.payload?.preprocessOnly === true
          ? await this.preprocessProject(requestId ?? crypto.randomUUID(), checkpoint, preparation)
          : await this.build(graphSemanticRevision, requestId, checkpoint, preparation);

        return { success: true, result, checkpoint };
      } catch (msg) {
        return { success: false, result: msg, checkpoint };
      }
    }, 'builder-compile-begin');

    this.actionService.listen('compile-cancel', (action) => {
      const requestId = action.payload?.requestId as string | undefined;

      this.cancel(requestId);
    }, 'builder-compile-cancel');
    this.actionService.listen('compile-reset', () => {
      this.passed = false;
      this.lastCode = "";
      ++this.preprocessRunGeneration;
    }, 'builder-compile-reset');

    this.actionService.listen('preprocess-stop', async (action) => {
      await this.stopPreprocess();

      return { success: true };
    }, 'builder-preprocess-stop');

    this.actionService.listen('preprocess-trigger', async (action) => {
      // 手动触发预编译
      const reason = action.payload?.reason || 'manual';

      console.log(`收到预编译触发请求，原因: ${reason}`);

      if (action.payload?.clearCache === true) {
        try { await this.preparePreprocessCache(action.payload?.projectPath); }
        catch (error) { return { success: false, error }; }
      }

      // 配置变更时使编译缓存失效，强制下次上传重新编译
      if (reason === 'config-changed') {
        this.passed = false;
      }

      this.blocklyService.dependencySubject.next(reason);

      return { success: true };
    }, 'builder-preprocess-trigger');

    // 保存订阅引用以便后续取消
    this.dependencySubscription = this.ngZone.runOutsideAngular(() => (
      this.blocklyService.dependencySubject.pipe(
        debounceTime(500),
      ).subscribe(async (data) => {
      const runGeneration = ++this.preprocessRunGeneration;

      (this.preprocessPreparations ??= new Set()).add(runGeneration);

      try {
      if (this.isCloudBuild()) {
        this.pendingPrecompile = false;

        try { await this.stopPreprocess(); } catch (error) { console.warn('Stopping local preprocessing failed:', error); }

        return;
      }

      // 检查项目加载状态，如果正在加载中则跳过预处理
      if (!data || this.projectService.stateSubject.value === 'loading') {
        console.log('项目正在加载中，跳过依赖预处理');

        return;
      }

      // 互斥条件1：AI操作期间不触发自动预编译，但标记需要延迟执行
      if (this.blocklyService.aiWaiting || this.getPendingChatBlockingOperationCount() > 0) {
        console.log('AI操作进行中，标记延迟预编译');

        this.pendingPrecompile = true;

        return;
      }

      // 互斥条件2：依赖安装进行中不触发自动预编译，但保留一次待补执行
      if (this.isInstallInProgress()) {
        console.log('依赖安装进行中，标记延迟预编译');

        this.pendingPrecompile = true;

        return;
      }

      // Unsaved canvas edits are foreground work. Keep one advisory request
      // pending until a real save completes instead of racing its publication.
      try {
        if (await this.projectService.hasUnsavedChanges()) {
          this.pendingPrecompile = true;

          return;
        }
      } catch (error) {
        this.pendingPrecompile = true;

        console.info('[Builder][PreprocessSchedule] defer until the canvas can be saved', error);

        return;
      }

      if (this.shouldCancelBackgroundPreprocess(runGeneration)) return;

      await this.waitForBackgroundPreprocessIdle(String(data || 'dependency'));

      if (this.shouldCancelBackgroundPreprocess(runGeneration)) {
        console.log('AI操作进行中，idle 后继续延迟预编译');

        return;
      }

      if (this.isInstallInProgress()) {
        console.log('依赖安装进行中，idle 后继续延迟预编译');

        this.pendingPrecompile = true;

        return;
      }

      // 互斥条件3：编译或上传进行中不触发自动预编译
      const currentState = this.workflowService.currentState;

      if (currentState === ProcessState.BUILDING || currentState === ProcessState.UPLOADING) {
        console.log('编译/上传进行中，跳过自动预编译');

        return;
      }

      let missingBoardDependencies: string[] = [];

      try {
        missingBoardDependencies = await this.getMissingBoardDependencies();
      } catch (error) {
        console.warn('[后台预处理] 检查开发板依赖失败，跳过自动预编译:', error);

        return;
      }

      if (this.shouldCancelBackgroundPreprocess(runGeneration)) {
        return;
      }

      if (missingBoardDependencies.length > 0) {
        console.warn('[后台预处理] 开发板依赖未安装完成，跳过自动预编译:', missingBoardDependencies);

        this.pendingPrecompile = false;

        return;
      }

      console.log('检测到依赖变化，准备重新预处理');

      // A newer advisory request invalidates the old result, not its process
      // tree. Let its delegated workspace transaction finish normally first.
      if (this.preprocessProcess || this.preprocessStreamId || this.preprocessStop) {
        console.log('等待正在运行的预处理进程自然结束...');

        const stopStartedAt = Date.now();

        try {
          await this.waitForPreprocessDrain(this.projectService.currentProjectPath,
            () => this.shouldCancelBackgroundPreprocess(runGeneration), 'background');
        } catch (error) {
          if (this.initialized) this.pendingPrecompile = true;
          if (!this.shouldCancelBackgroundPreprocess(runGeneration)) console.warn('后台预处理仍在运行，本次更新保持待处理:', error);

          return;
        } finally {
          this.recordPreprocessDuration('drain_existing_process', stopStartedAt);
        }
      }

      if (this.shouldCancelBackgroundPreprocess(runGeneration)) {
        return;
      }

      // 2. 在后台运行预处理脚本
      let unstartedExecution: any;

      try {
        await this.waitForOneIdleBoundary();

        if (this.shouldCancelBackgroundPreprocess(runGeneration)) {
          return;
        }

        // 检查 workspace 是否已初始化
        if (!this.blocklyService.workspace) {
          console.log('Blockly workspace 未初始化，跳过自动预编译');

          return;
        }
        
        const captured = this.isolatedBuilds()
          ? await this.generateWorkspaceBuildSnapshotForPreprocess(this.blocklyService.workspace, 'background_preprocess', undefined,
            () => this.shouldCancelBackgroundPreprocess(runGeneration))
          : { code: await this.generateWorkspaceCodeForPreprocess(this.blocklyService.workspace, 'background_preprocess', false, false,
            () => this.shouldCancelBackgroundPreprocess(runGeneration)), projectMacros: undefined, generatedArtifacts: undefined,
            sourceWorkspace: undefined, assertFresh: () => {} };

        const { code, projectMacros, generatedArtifacts, sourceWorkspace, assertFresh } = captured;

        if (!code) {
          return;
        }

        try {
          await this.waitForAilyBuilderReady();
        } catch (error) {
          console.warn('aily-builder 未准备完成，跳过本次后台预处理:', error);

          return;
        }

        const currentProjectPath = this.projectService.currentProjectPath;
        const boardModule = await this.projectService.getBoardModule();

        if (this.shouldCancelBackgroundPreprocess(runGeneration)) {
          return;
        }

        const appDataPath = window['path'].getAppDataPath();
        const ailyChildPath = window['path'].getAilyChildPath();
        // 参数校验：检查所有必需参数是否存在
        const missingParams: string[] = [];

        if (!currentProjectPath) missingParams.push('currentProjectPath');
        if (!boardModule) missingParams.push('boardModule');
        if (!appDataPath) missingParams.push('appDataPath');
        if (!ailyChildPath) missingParams.push('ailyChildPath');

        if (missingParams.length > 0) {
          console.error('[后台预处理] 参数校验失败，缺少以下参数:', missingParams.join(', '));

          console.error('[后台预处理] 参数详情:', {
            currentProjectPath,
            boardModule,
            appDataPath,
            ailyChildPath
          });

          return;
        }

        const assertCurrent = () => {
          if (this.shouldCancelBackgroundPreprocess(runGeneration) || currentProjectPath !== this.projectService.currentProjectPath) {
            throw new BlocklyCodePreparationInvalidatedError('Background preprocessing was superseded.');
          }
          assertFresh();
        };
        const buildConfig = await this.prepareExecution({
          currentProjectPath,
          boardModule,
          code,
          projectMacros,
          generatedArtifacts,
          appDataPath,
          za7Path: this.platformService.za7,
          devmode: this.configService.data.devmode || false,
          partitionFilePath: this.electronService.pathJoin(currentProjectPath, 'partitions.csv')
        }, sourceWorkspace, 'preprocess', assertCurrent);
        if (buildConfig.execution?.operation === 'preprocess') unstartedExecution = buildConfig;
        assertCurrent();

        const writeConfigStartedAt = Date.now();

        if (buildConfig.execution?.layout !== 'shared') {
          // Older runtimes retain the saved preprocess configuration.
          const executionTempPath = this.electronService.pathJoin(buildConfig.currentProjectPath, '.temp');

          if (!window['path'].isExists(executionTempPath)) {
            const mkdirStartedAt = Date.now();

            await this.crossPlatformCmdService.createDirectory(executionTempPath, true);
            this.recordPreprocessDuration('create_temp_dir', mkdirStartedAt);
          }

          await this.writeTextFile(this.electronService.pathJoin(executionTempPath, 'build-config.json'), JSON.stringify(buildConfig, null, 2));
        }

        const configFilePath = await this.writeCompileRequest(buildConfig);

        this.recordPreprocessDuration('write_config', writeConfigStartedAt);
        await this.waitForOneIdleBoundary();

        if (this.shouldCancelBackgroundPreprocess(runGeneration)) {
          return;
        }

        // 运行预处理脚本（后台运行）
        const preprocessScriptPath = this.electronService.pathJoin(window['path'].getAilyChildPath(), 'scripts', 'preprocess.js');

        console.log('开始后台运行预处理脚本');

        // 重置预编译错误状态
        this.preprocessError = null;
        this.preprocessFullError = '';

        // 使用 cmdService 在后台运行预处理脚本，并把标准输出转发到日志面板。
        if (this.shouldCancelBackgroundPreprocess(runGeneration) || this.workflowService.currentState === ProcessState.BUILDING) return;

        const spawnStartedAt = Date.now();
        const preprocessStreamId = `builder_preprocess_${Date.now()}_${Math.random().toString(36).slice(2)}`;

        this.preprocessStreamId = preprocessStreamId;

        if (buildConfig.execution?.operation === 'preprocess' && buildConfig.currentProjectPath !== currentProjectPath) {
          this.isolatedPreprocessStreamId = preprocessStreamId;
        }

        this.pendingPrecompile = false;

        let settled = false;
        let ownershipRetained = false;

        const isCurrent = () => this.initialized && runGeneration === this.preprocessRunGeneration
          && currentProjectPath === this.projectService.currentProjectPath && this.preprocessStreamId === preprocessStreamId;

        const settleOwnedStream = () => {
          settled = true;

          if (this.preprocessStreamId === preprocessStreamId) {
            this.preprocessProcess = null;

            if (!ownershipRetained) {
              this.preprocessStreamId = null;
              this.isolatedPreprocessStreamId = null;
            }
          }
        };

        // CmdService dispatches on call. From here, the child owns settlement.
        unstartedExecution = undefined;

        const subscription = this.cmdService.spawn(
          'node',
          [preprocessScriptPath, configFilePath],
          { ...this.projectService.getProjectDependencySession?.(currentProjectPath),
            streamId: preprocessStreamId, forwardStdout: true, buildWorkspace: buildConfig.currentProjectPath,
            ...(buildConfig.execution?.layout === 'shared' ? { shellProfile: false } : {}),
            backgroundPreprocess: true, observeExit: true },
          true,
        ).subscribe({
          next: (output) => {
            if (isCmdTerminalOutput(output)) ownershipRetained = output.ownershipReleased === false;
            if (!isCurrent()) return;

            // 将预编译普通输出发送到日志（错误信息先收集，最后统一发送）
            if (output.data) {
              // 检查输出中是否包含错误信息
              if (output.data.includes('[ERROR]') || output.data.toLowerCase().includes('error:')) {
                this.appendPreprocessErrorOutput(output.data);

                // 提取关键错误信息
                const errorLine = output.data.split('\n').find((line: string) =>
                  line.includes('[ERROR]') || line.toLowerCase().includes('error:')
                );

                if (errorLine) {
                  this.preprocessError = errorLine.trim();
                }
              } else {
                this.logService.update({ "detail": output.data, "state": "doing" });
              }
            }

            if (output.type === 'error') {
              const processError = output.error || '预编译进程启动失败';

              this.appendPreprocessErrorOutput(processError);

              if (!this.preprocessError) {
                this.preprocessError = processError;
              }

              return;
            }

            if (output.error) {
              // 收集错误信息，不单独发送
              this.appendPreprocessErrorOutput(output.error);

              if (!this.preprocessError) {
                this.preprocessError = output.error;
              }
            }

            // 检查进程退出码
            if (isCmdTerminalOutput(output) && ((output.code ?? 0) !== 0 || output.signal)) {
              if (!this.preprocessError) {
                this.preprocessError = output.signal
                  ? `预编译进程被信号终止: ${output.signal}`
                  : `预编译进程异常退出，退出码: ${output.code}`;
              }

              if (!this.preprocessFullError) {
                this.appendPreprocessErrorOutput(this.preprocessError);
              }
            }
          },
          error: (error) => {
            try {
              if (!isCurrent()) return;

              const errorMsg = error?.error || error?.message || error || '预编译进程异常结束';

              console.warn('后台预处理失败:', errorMsg);

              this.preprocessError = '后台预处理失败: ' + errorMsg;

              this.appendPreprocessErrorOutput('后台预处理失败: ' + errorMsg);
            } catch (diagnosticError) {
              console.warn('无法记录后台预处理诊断:', diagnosticError);
            } finally { settleOwnedStream(); }
          },
          complete: () => {
            try {
              if (!isCurrent()) return;

              if (this.preprocessError) {
                console.warn('后台预处理完成但有错误:', this.preprocessError);

                const cleanFullError = this.preprocessFullError.replace(/\[\d+(;\d+)*m/g, '');

                this.logService.update({ "detail": cleanFullError, "state": "error" });
                this.appendCompileLog(cleanFullError, 'ERROR');
              } else {
                console.log('后台预处理完成');
              }
            } catch (diagnosticError) {
              console.warn('无法记录后台预处理诊断:', diagnosticError);
            } finally { settleOwnedStream(); }
          }
        });

        this.recordPreprocessDuration('spawn_command_stream', spawnStartedAt);

        // 保存订阅引用以便后续终止
        if (!settled && this.preprocessStreamId === preprocessStreamId) this.preprocessProcess = subscription;
      } catch (error) {
        if (error instanceof BlocklyCodePreparationInvalidatedError) return;

        console.warn('启动后台预处理失败:', error);
      } finally {
        if (unstartedExecution) void this.abandonPreparedPreprocess(unstartedExecution);
      }
      } finally { this.preprocessPreparations.delete(runGeneration); }
      })
    ));

    this.lastWorkflowState = this.workflowService.currentState;

    this.workflowStateSubscription = this.ngZone.runOutsideAngular(() => (
      this.workflowService.state$.subscribe(async (state) => {
      const previousState = this.lastWorkflowState;

      this.lastWorkflowState = state;

      if (state === previousState) {
        return;
      }

      if (state === ProcessState.INSTALLING) {
        ++this.preprocessRunGeneration;
        this.pendingPrecompile = true;

        return;
      }

      if (previousState === ProcessState.INSTALLING && state === ProcessState.IDLE) {
        this.triggerPendingPrecompile('install-complete', '依赖安装完成，触发延迟的预编译');
      }
      })
    ));

    // 监听 AI 操作状态变化
    this.aiWaitingSubscription = this.ngZone.runOutsideAngular(() => (
      this.blocklyService.aiExecutionActive$.subscribe((waiting) => {
        this.handleAiExecutionActiveChange(waiting);
      })
    ));
  }

  private handleAiExecutionActiveChange(waiting: boolean): void {
    if (waiting) {
      this.preprocessRunGeneration += 1;
      // Its output is now stale, but killing a delegated compiler transaction
      // can strand unknown descendants. Keep observing its normal completion.
      this.pendingPrecompile = true;
    } else {
      // AI 操作完成，触发延迟的预编译
      this.triggerPendingPrecompile('ai-complete', 'AI操作已完成，触发延迟的预编译');
    }
  }

  destroy() {
    ++this.codePreparationSequence;

    if (this.explicitPreprocess) this.cancel(this.explicitPreprocess.requestId);

    this.actionService.unlisten('builder-compile-begin');
    this.actionService.unlisten('builder-compile-cancel');
    this.actionService.unlisten('builder-compile-reset');
    this.actionService.unlisten('builder-preprocess-stop');
    this.actionService.unlisten('builder-preprocess-trigger');
    this.clearProgressTimer(); // 清理定时器

    if (this.pendingPrecompileTimer) {
      clearTimeout(this.pendingPrecompileTimer);

      this.pendingPrecompileTimer = null;
    }

    this.pendingPrecompileBlockedLogged = false;

    this.preprocessRunGeneration++;

    void this.stopPreprocess().catch(error => console.warn('终止预处理进程失败:', error));
    
    // 取消依赖变化订阅
    if (this.dependencySubscription) {
      this.dependencySubscription.unsubscribe();

      this.dependencySubscription = null;

      console.log('已取消依赖变化订阅');
    }

    // 取消 AI 等待状态订阅
    if (this.aiWaitingSubscription) {
      this.aiWaitingSubscription.unsubscribe();

      this.aiWaitingSubscription = null;
    }

    if (this.workflowStateSubscription) {
      this.workflowStateSubscription.unsubscribe();

      this.workflowStateSubscription = null;
    }

    this.lastWorkflowState = null;
    this.pendingPrecompile = false;
    // 清理预编译错误状态
    this.preprocessError = null;
    this.preprocessFullError = '';
    this.initialized = false; // 重置初始化状态
  }

  /**
   * 停止正在运行的预编译进程
   * 供外部调用（例如清除缓存时）
   */
  async stopPreprocess(): Promise<void> {
    this.cancelBackgroundPreprocess();

    await this.preprocessStop;

    // 清理预编译错误状态
    this.preprocessError = null;
    this.preprocessFullError = '';
  }

  private async clearOwnedBuildCache(projectPath: string, projectCurrent: () => boolean): Promise<void> {
    if (!projectCurrent() || projectPath !== this.projectService.currentProjectPath
      || this.workflowService.currentState !== ProcessState.BUILDING) {
      throw Object.assign(new Error('BUILD_SOURCE_STALE: Build project changed before cache preparation.'), { buildOutcome: 'not-started' });
    }

    try { await this.builderService.clearBuildCache(projectPath); }

    catch (error) {
      if (this.builderService.usesSharedBuildCache?.(projectPath) && error && typeof error === 'object') {
        Object.assign(error, { buildOutcome: 'not-started' });
      }

      throw error;
    }
  }

  /** Reserve the workflow only for the mutation, then schedule ordinary advisory preprocessing. */
  private async preparePreprocessCache(projectPath: string): Promise<void> {
    const projectCurrent = this.projectService.captureCurrentProjectGuard();

    if (!projectPath || projectPath !== this.projectService.currentProjectPath || !this.workflowService.startBuild()) {
      throw Object.assign(new Error('Cache preparation was not admitted for the active Blockly project.'), { buildOutcome: 'not-started' });
    }

    let failure: string | undefined;

    try {
      ++this.preprocessRunGeneration;

      this.detachIsolatedPreprocess();
      await this.waitForPreprocessDrain(projectPath, () => !projectCurrent(), 'background');
      await this.clearOwnedBuildCache(projectPath, projectCurrent);

      if (!projectCurrent()) throw new Error('The Blockly project changed during cache preparation.');
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);

      throw error;
    } finally {
      this.workflowService.finishBuild(failure === undefined, failure);
    }
  }

  /**
   * 检查预编译是否正在进行中
   */
  isPreprocessing(): boolean {
    return !!(this.preprocessProcess || this.preprocessStreamId || this.preprocessStop);
  }

  private async waitForPreprocessDrain(projectPath: string, isCancelled: () => boolean,
    purpose: 'compile' | 'upload' | 'background', budgetMs = 60_000): Promise<void> {
    const startedAt = Date.now();

    const assertCurrent = () => {
      if (isCancelled() || projectPath !== this.projectService.currentProjectPath) {
        throw new Error(`${purpose} cancelled or project changed while waiting for preprocessing.`);
      }
    };

    assertCurrent();

    while (this.isPreprocessing()) {
      assertCurrent();

      if (Date.now() - startedAt >= budgetMs) throw Object.assign(
        new Error('Background preprocessing is still running; no process was terminated. Retry after its normal completion.'),
        { code: 'BACKGROUND_PREPROCESS_BUSY' });

      await this.waitForDelay(Math.min(100, budgetMs - (Date.now() - startedAt)));
    }

    assertCurrent();
  }

  /** Save/library operations outrank advisory preprocessing. Stop only our
   * registered background command with confirmed tree cleanup, hold scheduling
   * through the real save, then coalesce the deferred analysis. */
  async pauseBackgroundPreprocessForSave(projectPath: string): Promise<() => void> {
    this.preprocessSavePauses = (this.preprocessSavePauses || 0) + 1;

    let released = false;

    const release = () => {
      if (released) return;

      released = true;

      --this.preprocessSavePauses;
      if (!this.preprocessSavePauses && this.pendingPrecompile && this.initialized && projectPath === this.projectService.currentProjectPath) {
        this.triggerPendingPrecompile('save-complete', '项目保存完成，继续待处理的后台依赖分析');
      }
    };

    try {
      const assertCurrent = () => {
        if (!this.initialized || projectPath !== this.projectService.currentProjectPath) {
          throw new Error('save cancelled or project changed before background preprocessing yielded.');
        }
      };

      assertCurrent();

      ++this.preprocessRunGeneration;

      // An idle, unchanged save creates no analysis work. Preserve requests
      // already queued, preparing, or running; dependency changes during the
      // save will enqueue their own request through the normal subscription.
      this.pendingPrecompile ||= this.isPreprocessing() || (this.preprocessPreparations?.size ?? 0) > 0;

      if (this.isPreprocessing()) await this.stopPreprocess();

      assertCurrent();

      return release;
    } catch (error) { release(); throw error; }
  }

  /** Upload owns scheduling before it owns the device. Let an already-running
   * preprocess finish; queued background work must not start during this handoff. */
  async waitForUploadPreprocess(isCancelled: () => boolean): Promise<void> {
    const started = performance.now();
    try {
      if (this.isCloudBuild()) { await this.stopPreprocess(); return; }
      ++this.preprocessRunGeneration;
      const projectPath = this.projectService.currentProjectPath;
      this.detachIsolatedPreprocess();
      await this.waitForPreprocessDrain(projectPath, isCancelled, 'upload');
    } finally {
      console.info('[upload] waitForUploadPreprocess', { durationMs: Math.round(performance.now() - started) });
    }
  }

  async canReuseBuildForUpload(
    isCancelled: () => boolean,
    captureExecution?: (execution: ResolvedBuildExecution) => void,
    backend?: 'local' | 'cloud',
    captureSourceGuard?: (assertFresh: () => void | Promise<void>) => void,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const projectPath = this.projectService.currentProjectPath;
    const projectCurrent = this.projectService.captureCurrentProjectGuard();
    const settingsKey = this.compileSettingsKey();
    const cloud = backend ? backend === 'cloud' : this.isCloudBuild();
    const isolatedLocal = !cloud && this.isolatedBuilds();
    const verifyLocal = window['builder']?.canReuseBlocklyUpload;

    // An isolated local receipt also covers successful builds from a prior
    // editor instance. Always compare its inputs with the active canvas.
    if (!cloud && !isolatedLocal && (!this.passed || projectPath !== this.currentProjectPath)) return false;
    if (!cloud && !verifyLocal) return false;
    const workspace = this.blocklyService.workspace;
    const runtimeBoard = this.projectService.getRuntimeBoardModule?.();
    const boardModule = await this.projectService.getBoardModule();
    const assertContext = () => {
      signal?.throwIfAborted();
      if (isCancelled() || !projectCurrent() || projectPath !== this.projectService.currentProjectPath) {
        throw buildSourceStale('project', 'Upload project changed or cancelled.');
      }
      if (settingsKey !== this.compileSettingsKey() || (!backend && cloud !== this.isCloudBuild())) {
        throw buildSourceStale('settings', 'Upload build configuration changed.');
      }
      if (this.projectService.getRuntimeBoardModule?.() !== runtimeBoard || (runtimeBoard && runtimeBoard !== boardModule)) {
        throw buildSourceStale('inputs', 'Upload board changed.');
      }
    };
    assertContext();
    // Release the editor operation queue before checking firmware on disk.
    // A save or edit during that check must invalidate the old result.
    const { prepared, assertFresh } = await this.runWithInteractiveProjectCode(workspace, async (prepared, assertCurrent) => {
      assertCurrent();
      return { prepared, assertFresh: this.captureBuildSourceGuard(workspace, projectPath, prepared.revision) };
    }, false, isCancelled);
    assertContext();
    if (!boardModule) return false;
    const assertBoard = captureUploadInputGuard(projectPath, boardModule, (...parts) => this.electronService.pathJoin(...parts));
    const assertInputs = () => this.blocklyService.readAfterWorkspaceEdit(() => {
      assertContext(); assertFresh(); assertBoard();
    });
    // Pure read: do not publish generated files or acquire a build workspace.
    const config = { currentProjectPath: projectPath, boardModule, code: prepared.code,
      projectMacros: prepared.projectMacros, generatedArtifacts: prepared.artifacts,
      ...(cloud && this.cloudBuildUsesIsolatedWorkspace ? { isolatedCloudBuild: true } : {}) };
    let reusable: boolean;
    let execution: ResolvedBuildExecution | null = null;
    if (cloud) {
      if (!window['cloudBuild']?.reusable || !prepared.sourceWorkspace) return false;
      const sourceCapture = captureBuildSource(config, prepared.sourceWorkspace);
      reusable = await window['cloudBuild'].reusable({ config: { ...config, sourceCapture }, forUpload: true });
    } else if (captureExecution) {
      execution = await runUploadVerification(signal, (...id) => window['builder'].resolveBuildExecution(projectPath, config, ...id));
      reusable = !!execution;
    } else {
      reusable = (isolatedLocal || prepared.code === this.lastCode)
        && await runUploadVerification<boolean>(signal, (...id) => verifyLocal(config, ...id));
    }
    await assertInputs();
    if (execution) captureExecution?.(execution);
    if (reusable) captureSourceGuard?.(assertInputs);
    return reusable === true;
  }

  private async waitForAilyBuilderReady(): Promise<void> {
    if (window['builder']?.waitForReady) {
      await window['builder'].waitForReady();
    }
  }

  private writeCompileRequest(config: { currentProjectPath: string; execution?: { layout?: string }; configFilePath?: string }): Promise<string> {
    if (config.execution?.layout === 'shared') {
      if (!config.configFilePath) return Promise.reject(new Error('The original shared build request file is unavailable.'));

      return Promise.resolve(config.configFilePath);
    }

    return writeBuildRequest(config.currentProjectPath, config, {
      join: (...parts) => this.electronService.pathJoin(...parts),
      exists: filename => window['path'].isExists(filename),
      mkdir: directory => this.crossPlatformCmdService.createDirectory(directory, true),
      write: (filename, text) => this.writeTextFile(filename, text),
    });
  }

  /** Startup is background publication, not an explicit build/save operation. */
  async generateAndWriteProjectSourceInBackground(isCancelled: () => boolean): Promise<boolean> {
    const workspace = this.blocklyService.workspace;
    const projectPath = this.projectService.currentProjectPath;
    const python = normalizeProjectMode(this.projectService.currentPackageData) === 'python';

    if (!workspace || !projectPath || isCancelled()) return false;

    return this.blocklyService.runWithBackgroundProjectCode(async (prepared, assertCurrent) => {
      if (!this.isolatedBuilds() || this.isCloudBuild()) {
        try {
          await publishGeneratorMacros(projectPath, prepared.projectMacros, assertCurrent);
          assertCurrent();
          await writePreparedArduinoGeneratedArtifacts(projectPath, prepared.artifacts, python ? undefined : prepared.code);
          assertCurrent();

          if (python) await this.writeTextFileAtomic(this.electronService.pathJoin(projectPath, PYTHON_PROJECT_ENTRY), prepared.code);
        } catch (error) {
          if (!await canDeferGeneratedArtifactRecovery(projectPath, error)) throw error;
        }
      }

      assertCurrent();
      this.blocklyService.publishPreparedCodeView(prepared.code, prepared.blockCodeMapText ?? null);
    }, () => isCancelled() || projectPath !== this.projectService.currentProjectPath
      || isBlocklyWorkspaceInteracting(workspace), true);
  }

    /**
     * 从当前工作区生成并写入 sketch.ino 文件（不触发完整预编译）
     * 显式生成入口；项目打开后的自动发布使用非独占的 background 入口。
     */
    async generateAndWriteSketchIno(): Promise<void> {
        try {
            const workspace = this.blocklyService.workspace;

            if (!workspace) return;

            await this.generateWorkspaceCodeForPreprocess(workspace, 'sketch_ino', false, true);
        } catch (error) {
            console.warn('[Builder] 自动生成 sketch.ino 失败:', error);
        }
    }

  private async writeTextFileAtomic(filePath: string, content: string): Promise<void> {
    const writeAtomic = window['fs']?.writeFileBufferAtomicAsync;

    if (typeof writeAtomic !== 'function') {
      throw new Error('Atomic file writing is unavailable');
    }

    await writeAtomic(filePath, new TextEncoder().encode(content));
  }

  async generateAndWritePythonEntry(): Promise<ActionState> {
    const workspace = this.blocklyService.workspace;
    const currentProjectPath = this.projectService.currentProjectPath;

    // 生成目标由项目 devmode 决定，不要求板卡在线或已选择连接方式。
    const route = resolveLinuxBoardProjectRoute(
      this.projectService.currentPackageData,
    );

    if (!workspace || !currentProjectPath || !route) {
      throw new Error('Python project is not ready');
    }

    // Bind freshness to the snapshot captured after editing settles, not to the
    // revision that existed before waiting for a text/comment editor to close.
    const { code, assertFresh } = await this.generateWorkspaceBuildSnapshotForPreprocess(workspace, 'python_main');

    assertFresh();

    const mainFilePath = this.electronService.pathJoin(currentProjectPath, PYTHON_PROJECT_ENTRY);

    await this.writeTextFileAtomic(mainFilePath, code);
    assertFresh();

    this.lastCode = code;

    console.log('[Builder] main.py generated:', mainFilePath);

    return {
      state: 'done',
      text: `${PYTHON_PROJECT_ENTRY} generated`,
      desc: mainFilePath,
    };
  }
    private async ensureAilyBuilderReady(): Promise<void> {
        if (window['builder']?.ensure) {
            await window['builder'].ensure();
        }
    }

    private async getAilyBuilderRuntimeConfig(): Promise<{ ailyBuilderPath: string; ailyBuilderCommand: string }> {
        await this.ensureAilyBuilderReady();

        return {
            ailyBuilderPath: window['path'].getAilyBuilderPath(),
            ailyBuilderCommand: window['path'].getAilyBuilderCommand()
        };
    }

    private async invalidateBuildCacheIfBuilderChanged(tempPath: string, buildPath: string): Promise<void> {
        const configFilePath = this.electronService.pathJoin(tempPath, 'build-config.json');

        if (!window['path'].isExists(configFilePath)) {
            return;
        }

        try {
            const buildConfig = JSON.parse(window['fs'].readFileSync(configFilePath, 'utf8'));
            const currentBuilder = await this.getAilyBuilderRuntimeConfig();

            if (
                buildConfig.ailyBuilderPath !== currentBuilder.ailyBuilderPath ||
                buildConfig.ailyBuilderCommand !== currentBuilder.ailyBuilderCommand
            ) {
                this.removeDirIfExists(tempPath);
                this.removeDirIfExists(buildPath);
                console.log('aily-builder 已切换，清除旧构建缓存');
            }
        } catch (error) {
            console.warn('检查 aily-builder 构建缓存状态失败:', error);
        }
    }

    private removeDirIfExists(dirPath: string): void {
        if (!window['path'].isExists(dirPath)) {
            return;
        }

        try {
            window['fs'].rmdirSync(dirPath);
        } catch (error) {
            console.warn('删除目录失败:', dirPath, error);
        }
    }

  private buildErrorText(error: any, duringTargetLookup: boolean): string {
    if (error?.code === 'BUILD_BOOT_ID_UNAVAILABLE') return this.t('BOOT_ID_UNAVAILABLE');
    const gatewayUnavailable = duringTargetLookup && (['GATEWAY_TIMEOUT', 'GATEWAY_UNREACHABLE'].includes(error?.code)
      || error?.httpStatus === 408 || error?.httpStatus === 429 || error?.httpStatus >= 500 && error?.httpStatus < 600);

    if (gatewayUnavailable || isUnsupportedCloudBuild(error)) return this.translate.instant('PROJECT.CLOUD_TARGET_UNAVAILABLE');

    const detail = String(error?.message || error?.text || error);

    if (error?.code !== 'BUILD_SOURCE_STALE' && !detail.startsWith('BUILD_SOURCE_STALE:')) return detail;

    const key = `SOURCE_STALE.${error?.sourceReason || 'unknown'}`;
    const message = this.t(key);

    return message === `BLOCKLY_EDITOR.BUILD.${key}` ? detail : message;
  }

  private handleCompileError(errorMessage: string, sendToLog: boolean = true, details?: string,
    onRetryLocally?: () => void, logSummaryOnly = false, onAiProcess?: () => void): void {
    // 计算编译耗时
    const buildEndTime = Date.now();
    const buildDuration = this.buildStartTime > 0 ? ((buildEndTime - this.buildStartTime) / 1000).toFixed(2) : '0.00';

    console.log(`编译错误，耗时: ${buildDuration} 秒`);

    // 去除前后空格，保持排版整洁
    const cleanErrorMessage = errorMessage.trim();
    const cleanDetailMessage = (details || errorMessage).trim();

    this.noticeService.update({
      projectPath: this.projectService?.currentProjectPath,
      failureKind: 'compile',
      title: this.t('FAILED_TITLE'),
      text: this.messageWithDuration(cleanErrorMessage, buildDuration),
      state: 'error',
      detail: cleanDetailMessage,
      onRetryLocally,
      ...(onAiProcess ? { onAiProcess } : {}),
      setTimeout: 600000,
      sendToLog: sendToLog && !logSummaryOnly
    });

    if (sendToLog && logSummaryOnly) {
      this.logService.update({ title: this.t('FAILED_TITLE'), detail: cleanErrorMessage, state: 'error' });
    }

    this.passed = false;
    this.isErrored = true;
    // this.buildInProgress = false;
  }

  async build(
    graphSemanticRevision?: string,
    requestId?: string,
    checkpoint: BuildCheckpoint = {},
    preparation: BuildPreparation = {},
  ): Promise<BuildActionState> {
    return this.buildAttemptWithBackend(graphSemanticRevision, requestId, checkpoint, false, preparation);
  }

  private async buildAttemptWithBackend(
    graphSemanticRevision?: string,
    requestId?: string,
    checkpoint: BuildCheckpoint = {},
    retryLocally = false,
    preparation: BuildPreparation = {},
  ): Promise<BuildActionState> {
    // 提交时固定配置与项目；任务内切换编译后端不会改变用户设置，也不能混用两类产物。
    requestId ??= crypto.randomUUID();

    const simulation = graphSemanticRevision !== undefined || preparation.simulationDebug === true;
    let cloudBuild = this.isCloudBuild();
    const requestedProjectPath = this.projectService.currentProjectPath;
    const dismissFailure = this.noticeService?.captureFailureResolution?.(requestedProjectPath, 'compile');
    const successTimeout = preparation.source === 'ai' ? 3000 : 600000;
    if ((preparation.projectPath !== undefined && preparation.projectPath !== requestedProjectPath)
      || (preparation.clearCache && !preparation.projectPath)) {
      throw Object.assign(new Error('The requested Blockly build project is no longer active.'), { buildOutcome: 'not-started' });
    }
    assertBlocklyBuildSource(this.projectService, 'compile');
    if (
      graphSemanticRevision !== undefined
      && !/^[a-f0-9]{64}$/.test(graphSemanticRevision)
    ) {
      return Promise.reject({
        state: 'error',
        text: 'Simulator graph semantic revision is invalid.',
      });
    }

    if (
      requestId !== undefined
      && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)
    ) {
      return Promise.reject({
        state: 'error',
        text: 'Provider Build request id is invalid.',
      });
    }

    // Python 的“构建”只生成 main.py；没有 Python 路由时继续执行原 Arduino 编译流程。
    const pythonRoute = resolveLinuxBoardProjectRoute(this.projectService.currentPackageData);
    if (pythonRoute && preparation.backend === 'local') {
      throw Object.assign(new Error('This project generates a Python entry and has no local compiler.'),
        { code: 'BUILD_BACKEND_UNAVAILABLE', buildOutcome: 'not-started' });
    }
    if (!this.workflowService.startBuild()) {
      const state = this.workflowService.currentState;
      let msg = this.t('BUSY_SYSTEM');

      if (state === ProcessState.BUILDING) msg = this.t('BUSY_BUILDING');

      else if (state === ProcessState.UPLOADING) msg = this.t('BUSY_UPLOADING');
      else if (state === ProcessState.INSTALLING) msg = this.t('BUSY_INSTALLING');
      
      this.message.warning(this.t('BUSY_RETRY_LATER', { message: msg }));

      return Promise.reject({ state: 'warn', text: this.t('BUSY_WAIT', { message: msg }) });
    }

    this.activeExecutionConfig = undefined;
    checkpoint.startedAt = Date.now();

    if (pythonRoute) {
      const project = requestedProjectPath;
      const projectCurrent = this.projectService.captureCurrentProjectGuard();
      const log = await createProjectBuildLog(project, requestId);

      return log.run(async () => {
      try {
        if (preparation.clearCache) await this.clearOwnedBuildCache(project, projectCurrent);

        if (!projectCurrent() || project !== this.projectService.currentProjectPath) {
          throw Object.assign(buildSourceStale('project', 'Build project changed.'), { buildOutcome: 'not-started' });
        }

        const result = await this.generateAndWritePythonEntry();
        if (projectCurrent()) dismissFailure?.();
        this.workflowService.finishBuild(true);

        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error || 'Python build failed');
        const repair = preparation.source === 'manual' && projectCurrent()
          ? this.projectFailureNotice?.compileFailure(project, error) : undefined;
        if (repair) this.handleCompileError(repair.summary, true, error instanceof Error ? error.stack : message,
          undefined, false, repair.onAiProcess);
        this.workflowService.finishBuild(false, message);

        throw error;
      }
      });
    }

    this.metrics.record('compile_attempted');

    this.activeBuildRequestId = requestId ?? null;
    this.localSwitchAction = undefined;
    this.localStopPending = Promise.resolve();

    this.simulationProcessReleased = undefined;

    this.passed = false;
    this.buildCompleted = false;
    this.isErrored = false;
    this.cancelled = false;
    this.buildSubscription = null; // 重置订阅引用
    this.buildPromiseReject = null; // 重置 reject 函数

    this.clearProgressTimer(); // 清理之前的定时器

    this.currentProgress = 0; // 重置进度
    this.hasReceivedRealProgress = false; // 重置进度标记

    const requestedSettingsKey = this.compileSettingsKey();
    const backendOperation = this.projectService.beginBuildBackendOperation(requestedProjectPath);
    // Selecting the backend may replace the dependency session after a settings change.
    const projectCurrent = this.projectService.captureCurrentProjectGuard();
    const attempt = this.buildAttempt = (this.buildAttempt || 0) + 1;
    let settled!: () => void;
    const cleanup = new Promise<void>(resolve => { settled = resolve; });

    const retry = createCloudBuildLocalRetry({
      settled: cleanup,
      isCurrent: () => this.buildAttempt === attempt && projectCurrent()
        && this.compileSettingsKey() === requestedSettingsKey,
      canStart: () => [ProcessState.IDLE, ProcessState.ERROR].includes(this.workflowService.currentState),
      retry: async () => {
        const checkpoint: BuildCheckpoint = {};

        try {
          const result = await this.buildAttemptWithBackend(graphSemanticRevision, undefined, checkpoint, true, { source: preparation.source });
          persistBuildResult(requestedProjectPath, true, result, undefined, checkpoint, 'manual');

          return result;
        } catch (error) {
          if (checkpoint.startedAt && error?.buildOutcome !== 'not-started')
            persistBuildResult(requestedProjectPath, false, undefined, error, checkpoint, 'manual');

          throw error;
        }
      },
    });

    const cancellation = new AbortController();

    this.buildCancellation = cancellation;
    this.streamId = null;
    this.buildStartTime = checkpoint.startedAt;

    this.noticeService.update({ title: this.t('PREPARING_TITLE'), state: 'doing', showProgress: false, preparationId: requestId,
      stop: () => this.cancel(requestId) });

    await yieldForNoticePaint();

    const requestLog = await createProjectBuildLog(requestedProjectPath, requestId);

    this.activeBuildLog = requestLog;
    let simulationWifiRestriction: string | undefined;
    let simulationOverrides: Record<string, string> | undefined;
    let simulationCapabilities: { status: string; message: string } | undefined;

    const fallback = preparation.localFallback?.local;
    let assertCloudFailureSource: (() => void) | undefined;
    let targetLookupFailure: unknown;

    const rememberTargetLookupFailure = (error: unknown): never => {
      targetLookupFailure = error;

      throw error;
    };

    const switchToLocal = async () => {
      if (cancellation.signal.aborted) throw new Error(this.t('CANCELLED_TITLE'));

      if (!projectCurrent() || requestedProjectPath !== this.projectService.currentProjectPath) {
        throw buildSourceStale('project', 'Build project changed before switching to local compilation.');
      }

      if (requestedSettingsKey !== this.compileSettingsKey()) {
        throw buildSourceStale('settings', 'Build settings changed before switching to local compilation.');
      }

      backendOperation.useLocal();

      cloudBuild = false;

      this.safeUpdateNotice({ title: this.t('PREPARING_TITLE'),
        text: this.translate.instant('CLOUD_BUILD.PREPARING_LOCAL'), state: 'doing', progress: 0,
        setTimeout: 0, stop: () => this.cancel(requestId) });

      await this.npmService.prepareLocalCompileBackend(requestedProjectPath,
        () => cancellation.signal.aborted, () => this.cancel(requestId));
    };

    const unavailableCloudSource = () => ({ version: 1, kind: 'cloud-build-source', status: 'unavailable',
      project: requestedProjectPath, buildRequestId: requestLog.requestId, reason: 'build-not-completed' });

    let cloudBuildSnapshot: BuildSnapshot | undefined;
    let executedBackend: BuildProvenance['backend'] | undefined;
    let previousBackend: BuildProvenance['backend'] | undefined;
    const provenance = (snapshot?: BuildSnapshot): BuildProvenance | undefined => executedBackend
      ? { version: 1, buildRequestId: requestLog.requestId, backend: executedBackend,
        ...(previousBackend && previousBackend !== executedBackend
          ? { backendSwitch: { from: previousBackend, to: executedBackend } } : {}),
        ...(snapshot?.sourceSha256 ? { sourceSha256: snapshot.sourceSha256 } : {}) }
      : undefined;
    try {
    const outcome = await requestLog.run(async () => {
    let capturedCode: string | undefined;
    let preparing: Promise<void>;

    const result = new Promise<ActionState>((resolve, reject) => {
      // 保存 reject 函数，以便在 cancel 时使用
      this.buildPromiseReject = reject;

      preparing = (async () => {
      try {
        if (cancellation.signal.aborted) throw new Error(this.t('CANCELLED_TITLE'));

        if (!projectCurrent() || requestedProjectPath !== this.projectService.currentProjectPath) {
          throw Object.assign(buildSourceStale('project', 'Build project changed before compilation.'), { buildOutcome: 'not-started' });
        }

        if (requestedSettingsKey !== this.compileSettingsKey()) {
          throw Object.assign(buildSourceStale('settings', 'Build settings changed before compilation.'), { buildOutcome: 'not-started' });
        }
        await this.projectService.requireBoardBuildAccess(requestedProjectPath, projectCurrent);
        if (!projectCurrent() || cancellation.signal.aborted) throw buildSourceStale('project', 'Build was cancelled.');
        this.currentProjectPath = requestedProjectPath;

        const logSimulation = (message: string) => {
          console.info(message);
          this.appendCompileLog(message);
          requestLog.append(message + '\n');
        };
        const rejectWifiBuild = (message: string): never => {
          logSimulation(message);
          throw Object.assign(new Error(message), { code: 'SIMULATION_CONFIGURATION_UNSUPPORTED', buildOutcome: 'not-started' });
        };

        if (simulation) {
          const selectedBoard = preparation.sceneDocument
            ? preparation.sceneDocument.extensions?.['simulationConfigurationBoard']
            : savedSimulationConfigurationBoard(requestedProjectPath);
          const check = await readBoardSimulationCapabilities(this.projectService, selectedBoard,
            { code: this.blocklyService.getReusableGeneratedCode() });
          if (check.wifi?.status === 'unsupported') simulationWifiRestriction = check.wifi.message;
          if (Object.keys(check.overrides).length) simulationOverrides = check.overrides;
          simulationCapabilities = { status: check.status, message: check.message };
          logSimulation(check.message);
          if (check.status === 'unsupported') throw Object.assign(new Error(check.message),
            { code: 'SIMULATION_CONFIGURATION_UNSUPPORTED', buildOutcome: 'not-started' });

          if (graphSemanticRevision && !preparation.clearCache) {
            const delivery = await window['ipcRenderer'].invoke('build-delivery-query', {
              projectPath: requestedProjectPath, simulationGraphRevision: graphSemanticRevision,
            }).catch(() => undefined);
            if (delivery?.status === 'source-current' && delivery.artifactManifest && projectCurrent() && !cancellation.signal.aborted) {
              if (simulationWifiRestriction && delivery.simulationProviders?.includes('aily.esp32s3-wifi-sdk-driver-v1')) {
                rejectWifiBuild(simulationWifiRestriction);
              }
              const text = '仿真复用已校验的编译产物 ' + delivery.artifactManifest.artifactId;
              logSimulation(text);
              this.passed = this.buildCompleted = true;
              this.safeUpdateNotice({ title: this.t('COMPLETE_TITLE'), text, state: 'done', setTimeout: 600000 });
              this.workflowService.finishBuild(true);
              const cached = { state: 'done', text, reused: true, graphSemanticRevision, artifactManifest: delivery.artifactManifest };
              resolve(cached);
              return;
            }
          }
        }

        if (fallback) {
          if (!cloudBuild || backendOperation.isNested || graphSemanticRevision !== undefined) {
            throw Object.assign(new Error('The local fallback no longer belongs to an active cloud compile.'),
              { code: 'BUILD_FALLBACK_UNAVAILABLE', buildOutcome: 'not-started' });
          }

          await fallback.assertCurrent();
          requestLog.append(`AI requested local compilation after cloud build ${fallback.fromRequestId}.\n`);
          await switchToLocal();
          await fallback.assertCurrent();
        } else if (preparation.backend === 'local') {
          if (backendOperation.isNested) {
            throw Object.assign(new Error('A build already owns the project backend.'), { code: 'BUILD_BACKEND_UNAVAILABLE', buildOutcome: 'not-started' });
          }
          requestLog.append('Explicit local build backend requested.\n');
          try { await switchToLocal(); }
          catch (error) {
            if (error && typeof error === 'object' && !('buildOutcome' in error)) Object.assign(error, { buildOutcome: 'not-started' });
            throw error;
          }
        } else if (retryLocally) {
          backendOperation.useLocal();

          cloudBuild = false;

          this.noticeService.update({ title: this.t('PREPARING_TITLE'),
            text: this.translate.instant('CLOUD_BUILD.SWITCHING_TO_LOCAL'), state: 'doing',
            setTimeout: 0, stop: () => this.cancel(requestId) });

          await this.npmService.prepareLocalCompileBackend(requestedProjectPath,
            () => cancellation.signal.aborted, () => this.cancel(requestId));
        }

        const captureFallbackSource = () => {
          if (!cloudBuild || backendOperation.isNested || graphSemanticRevision !== undefined || !preparation.localFallback?.recordCloudFailure) return;

          try {
            const canvas = this.blocklyService.captureBuildSnapshot().revision;
            const workspace = this.blocklyService.workspace;
            const page = this.blocklyService.getActivePageId();
            const generator = getActiveProjectGeneratorRevision();
            const manifest = this.electronService.pathJoin(requestedProjectPath, 'package.json');
            const boardModule = this.projectService.getRuntimeBoardModule();

            if (!boardModule) throw new Error('The Blockly board is unavailable.');

            const boardFiles = ['package.json', 'board.json'].map(name =>
              this.electronService.pathJoin(requestedProjectPath, 'node_modules', boardModule, name));

            const assertInputs = captureBuildRequestGuard(() => ({
              manifest: buildManifestForGuard(window['fs'].readFileSync(manifest, 'utf8'), true),
              board: boardFiles.map(file => window['fs'].readFileSync(file, 'utf8')),
            }));

            assertCloudFailureSource = () => {
              if (!projectCurrent() || this.compileSettingsKey() !== requestedSettingsKey || this.configService.getCompileBackend() !== 'cloud') {
                throw buildSourceStale('project', 'The project or compile settings changed after the cloud failure.');
              }

              if (this.blocklyService.workspace !== workspace || this.blocklyService.getActivePageId() !== page
                || getActiveProjectGeneratorRevision() !== generator || this.blocklyService.captureBuildSnapshot().revision !== canvas) {
                throw buildSourceStale('blocks', 'The Blockly canvas changed after the cloud failure.');
              }

              if (this.projectService.getRuntimeBoardModule() !== boardModule) throw buildSourceStale('inputs', 'The Blockly board changed after the cloud failure.');

              assertInputs();
            };
          } catch { assertCloudFailureSource = undefined; }
        };

        captureFallbackSource();
        if (!fallback && preparation.backend !== 'local' && this.configService.getCompileBackend() === 'cloud') {
          await this.npmService.prepareCompileBackend(requestedProjectPath, () => cancellation.signal.aborted)
            .catch(rememberTargetLookupFailure);

          if (cancellation.signal.aborted || requestedSettingsKey !== this.compileSettingsKey()
            || requestedProjectPath !== this.projectService.currentProjectPath) throw new Error('Build configuration changed or was cancelled.');

          cloudBuild = this.isCloudBuild();
        }

        const recoveringBuild = (cloudBuild || preparation.clearCache)
          && await window['builder']?.requiresIsolatedBuildRecovery?.(requestedProjectPath);

        const isolatedCloudBuild = recoveringBuild === true && cloudBuild;

        if (cloudBuild && simulation) throw new Error('Cloud compilation does not support simulator graph builds yet.');

        if ((!cloudBuild || (isolatedCloudBuild && preparation.clearCache)) && window['cloudBuild']?.invalidate) {
          await window['cloudBuild'].invalidate({ projectPath: requestedProjectPath });
        }

        const tempPath = this.electronService.pathJoin(this.currentProjectPath, '.temp');

        if (cloudBuild && (this.preprocessProcess || this.preprocessStreamId || this.preprocessStop)) await this.stopPreprocess();

        // Foreground work invalidates advisory results, not their processes.
        ++this.preprocessRunGeneration;

        if (!cloudBuild && this.isPreprocessing()) {
          this.safeUpdateNotice({
            title: this.t('PREPARING_TITLE'),
            text: this.t('PRECOMPILE_RUNNING'),
            state: 'doing',
            progress: 0,
            setTimeout: 0,
            stop: () => this.cancel(requestId)
          });
          
          console.log('检测到后台预编译正在运行，等待其完成...');
        }

        if (!cloudBuild && !this.isolatedBuilds()) await this.waitForPreprocessDrain(requestedProjectPath, () => cancellation.signal.aborted, 'compile');

        if (!cloudBuild) {
          if (cancellation.signal.aborted || !projectCurrent()) throw new Error('Build configuration changed or was cancelled.');

          await this.npmService.ensureLocalCompilerDependencies(requestedProjectPath);
          if (cancellation.signal.aborted || !projectCurrent()) throw new Error('Build configuration changed or was cancelled.');
        }

        if (preparation.clearCache && !recoveringBuild) {
          if (cancellation.signal.aborted) throw new Error(this.t('CANCELLED_TITLE'));

          if (this.activeBuildRequestId !== requestId || requestedSettingsKey !== this.compileSettingsKey()) {
            throw Object.assign(new Error('BUILD_SOURCE_STALE: Build context changed before cache preparation.'), { buildOutcome: 'not-started' });
          }

          await this.clearOwnedBuildCache(requestedProjectPath, projectCurrent);
        }

        // compile.js owns fresh preprocessing in the same supervised transaction.
        // Background diagnostics/cache are advisory, never a gate for a new build.
        this.pendingPrecompile = false;
        this.preprocessError = null;
        this.preprocessFullError = '';

        // 检测是否首次编译
        let isFirstBuild = true;

        try {
          const buildPath = await this.projectService.getBuildPath();

          if (buildPath && window['path'].isExists(buildPath)) {
            isFirstBuild = false;
          }
        } catch (error) {
          console.log('首次编译');
        }

        if (cancellation.signal.aborted) throw new Error('Build cancelled before source capture.');

        let compileCommand: string = "";
        let completeTitle: string = this.t('COMPLETE_TITLE');

        try {
          const projectPath = this.currentProjectPath;

          if (projectPath !== this.projectService.currentProjectPath) throw new Error('Build project changed before capture.');

          const readManifest = (preparingGenerator = false) => ({ path: this.projectService.currentProjectPath,
            manifest: buildManifestForGuard(window['fs'].readFileSync(this.electronService.pathJoin(projectPath, 'package.json'), 'utf8'), preparingGenerator) });

          let assertPackage = captureBuildRequestGuard(() => readManifest(true));
          const boardModule = await this.projectService.getBoardModule();

          assertPackage();

          if (!boardModule || this.projectService.getRuntimeBoardModule() !== boardModule) {
            throw new Error('BUILD_SOURCE_STALE: Loaded Blockly board differs from the build target; reload the project.');
          }

          const assertBoard = captureBuildRequestGuard(() => ['board.json', 'package.json'].map(name =>
            window['fs'].readFileSync(this.electronService.pathJoin(projectPath, 'node_modules', boardModule, name), 'utf8')));

          const boardJson = await this.projectService.getBoardJson();

          const prepareCloudTarget = async () => {
            const guard = () => {
              if (cancellation.signal.aborted) throw new Error(this.t('CANCELLED_TITLE'));

              if (!projectCurrent() || requestedSettingsKey !== this.compileSettingsKey()) {
                throw buildSourceStale('settings', 'Cloud build configuration changed before capture.');
              }

              assertPackage(); assertBoard();
            };

            guard();

            const previousBoard = this.projectService.currentBoardConfig;
            const profile = await this.projectService.prepareCloudBoardForBuild(previousBoard, guard).catch(rememberTargetLookupFailure);

            guard();

            // Applying verified pins/CDC can advance the generator revision.
            if (previousBoard !== this.projectService.currentBoardConfig) captureFallbackSource();
            if (profile.boardModule !== boardModule) throw buildSourceStale('inputs', 'Cloud target board changed.');

            if (profile.capabilities?.compile !== true) {
              throw Object.assign(new Error('This cloud target does not support compilation.'), { code: 'CLOUD_COMPILE_UNSUPPORTED' });
            }

            return profile;
          };

          let cloudProfile: CloudBoardProfile | undefined;

          if (cloudBuild) {
            await this.npmService.ensureCloudLibrarySources(projectPath);

            cloudProfile = await prepareCloudTarget();
          }

          if (!cloudBuild) await this.waitForAilyBuilderReady();

          assertPackage(); assertBoard();

          await this.projectService.ensureCustomPartitionFile(projectPath, () => {
            assertPackage(); assertBoard();

            if (cancellation.signal.aborted) throw new Error(this.t('CANCELLED_TITLE'));
            if (requestedSettingsKey !== this.compileSettingsKey()) throw buildSourceStale('settings', 'Build settings changed.');
          });

          let savedSource = simulation ? await this.buildSourceQuery!.readSavedProjectBoundary(projectPath) : undefined;

          // 获取最新代码，并在同一次同步 generator 调用内冻结其块映射。
          const {
            code,
            projectMacros,
            generatedArtifacts,
            blockSourceMappings,
            sourceWorkspace,
            assertFresh,
          } = await this.generateWorkspaceBuildSnapshotForPreprocess(
            this.blocklyService.workspace,
            'compile_config',
            checkpoint,
            () => cancellation.signal.aborted,
            isolatedCloudBuild,
          );

          await this.blocklyService.readAfterWorkspaceEdit(() => { assertPackage(); assertBoard(); assertFresh(); });

          // Generator-owned macros are now published. From here through launch,
          // all configuration, including those macros, must remain unchanged.
          assertPackage = captureBuildRequestGuard(() => readManifest());
          this.lastCode = code;
          capturedCode = code;
          if (simulationWifiRestriction && includesWifi(code)) rejectWifiBuild(simulationWifiRestriction);

          
          const boardName = boardJson.name;
          const savedConfigPath = this.electronService.pathJoin(tempPath, 'build-config.json');

          // A saved preprocess configuration is not authority for this target.
          // Only the explicit experimental switch survives; derive all inputs now.
          const savedConfig = window['path'].isExists(savedConfigPath)
            ? JSON.parse(window['fs'].readFileSync(savedConfigPath, 'utf8')) : {};

          let hardwareSceneMetadata: ReturnType<typeof createSimulatorSceneGpioBuildMetadata> | undefined;
          if (!simulation && !cloudBuild && this.isolatedBuilds()) {
            const scenePath = window['path'].join(projectPath, '.aily', 'simulator', 'scene-network-v2.json');
            if (window['fs'].existsSync(scenePath)) {
              // A normal build may also supply a scene artifact. Its firmware never depends on that optional metadata.
              try {
                const raw = JSON.parse(await this.electronService.readFileAsync(scenePath));
                const head = await validateProjectSceneHeadV1(raw, { projectIdentity: raw.descriptor.projectIdentity, sceneId: 'main' });
                const document = head.descriptor.document;
                const check = await readBoardSimulationCapabilities(this.projectService);
                if (check.boards.length && check.status !== 'unsupported') {
                  const boundary = await this.buildSourceQuery!.readSavedProjectBoundary(projectPath);
                  if (boundary.boardModule === boardModule && sourceWorkspace
                    && boundary.workspace.documentSha256 === await sha256Hex(sourceWorkspace.documentText)
                    && boundary.workspace.revision === sourceWorkspace.revision
                    && boundary.workspace.runtimeRevision === sourceWorkspace.runtimeRevision
                    && boundary.workspace.pageId === sourceWorkspace.pageId) {
                    hardwareSceneMetadata = createSimulatorSceneGpioBuildMetadata(document, code, document.graphSemanticRevision);
                    graphSemanticRevision = document.graphSemanticRevision;
                    preparation = { ...preparation, sceneDocument: document, sourceDocumentSchemaVersion: 2 };
                    savedSource = boundary;
                  }
                }
              } catch {
                // No reusable scene binding. The normal build captures its own hardware inputs below.
              }
            }
          }

          const buildConfig: any = { currentProjectPath: projectPath, boardModule, code, blockSourceMappings, projectMacros, generatedArtifacts,
            appDataPath: window['path'].getAppDataPath(), za7Path: this.platformService.za7,
            devmode: this.configService.data.devmode || false,
            partitionFilePath: this.electronService.pathJoin(projectPath, 'partitions.csv'),
            ...(simulationWifiRestriction ? { simulationWifiRestriction } : {}),
            ...(simulationOverrides ? { simulationOverrides } : {}),
            ...(isolatedCloudBuild ? { isolatedCloudBuild: true } : {}),
            ...(simulation || graphSemanticRevision || savedConfig.recordProjectDelivery === true ? { recordProjectDelivery: true } : {}),
            ...(!simulation && graphSemanticRevision ? { hardwareSceneMetadata: true } : {}),
            ...(preparation.simulationDebug === true ? { simulationDebug: true } : {}) };

          if (buildConfig.recordProjectDelivery) assertCloudFailureSource = undefined;
          if (!sourceWorkspace) throw new Error('Build source workspace capture is unavailable.');

          if (simulation && savedSource && (savedSource.boardModule !== boardModule
            || savedSource.workspace.documentSha256 !== await sha256Hex(sourceWorkspace.documentText)
            || savedSource.workspace.revision !== sourceWorkspace.revision
            || savedSource.workspace.runtimeRevision !== sourceWorkspace.runtimeRevision
            || savedSource.workspace.pageId !== sourceWorkspace.pageId)) {
            throw buildSourceStale('blocks', 'Saved Blockly source differs from the prepared code.');
          }

          const buildWorkspace = savedSource
            ? { ...sourceWorkspace, savedProjectFiles: savedSource.workspace.savedProjectFiles }
            : sourceWorkspace;

          const savedBuildComparison = await this.blocklyProjectService?.compareSavedBuildDocument(projectPath, sourceWorkspace.documentText);

          if (savedBuildComparison) buildConfig.savedBuildComparison = savedBuildComparison;

          await this.blocklyService.readAfterWorkspaceEdit(assertFresh);

          if (graphSemanticRevision) {
            buildConfig.graphSemanticRevision = graphSemanticRevision;
            buildConfig.sourceDocumentSchemaVersion = preparation.sourceDocumentSchemaVersion;
          }

          if (!this.isolatedBuilds() || cloudBuild) buildConfig.sourceCapture = captureBuildSource(buildConfig, buildWorkspace);

          const assertCurrent = () => {
            if (cancellation.signal.aborted) throw new Error(this.t('CANCELLED_TITLE'));
            if (projectPath !== this.projectService.currentProjectPath) throw buildSourceStale('project', 'Build project changed.');
            if (requestedSettingsKey !== this.compileSettingsKey()) throw buildSourceStale('settings', 'Build settings changed.');

            assertPackage(); assertBoard(); assertFresh();
          };

          // Only a task that actually started in the cloud may return there.
          let allowCloudSwitch = cloudBuild;
          let previousLocalExecutionId: string | undefined;

          while (true) {
            this.buildPromiseReject = reject;

            if (cloudBuild) {
              let state: Awaited<ReturnType<_BuilderService['runCloudCompilation']>> | undefined;

              try {
                executedBackend = 'cloud';
                state = await this.runCloudCompilation(buildConfig, boardName, assertCurrent, cloudProfile!);
                cloudBuildSnapshot = state.buildSnapshot;
              } catch (error) {
                cloudBuildSnapshot = error?.buildSnapshot;

                if (error?.code !== CLOUD_BUILD_LOCAL_REQUESTED) throw error;
                previousBackend = executedBackend;
                executedBackend = undefined;
                cloudBuildSnapshot = undefined;
                assertCurrent();
                await switchToLocal();
                await this.waitForAilyBuilderReady();
                assertCurrent();
              }

              if (state) {
                await this.blocklyService.readAfterWorkspaceEdit(assertCurrent);

                const codeHash = await this.electronService.calculateHash(code);

                await this.blocklyService.readAfterWorkspaceEdit(assertCurrent);

                const duration = ((Date.now() - this.buildStartTime) / 1000).toFixed(2);

                if (!isolatedCloudBuild) await this.saveBuildInfo(projectPath, 'success', duration, codeHash, true);

                await this.blocklyService.readAfterWorkspaceEdit(assertCurrent);
                this.metrics.record('build_succeeded');
                this.compileValidationService.triggerAfterSuccessfulCompile();

                this.passed = true;
                this.cloudBuildUsesIsolatedWorkspace = isolatedCloudBuild;
                this.buildCompleted = true;
                this.buildPromiseReject = null;
                dismissFailure?.();
                this.safeUpdateNotice({ title: this.t('COMPLETE_TITLE'), text: state.text, state: 'done', progress: 100, setTimeout: successTimeout });
                this.workflowService.finishBuild(true);
                resolve(state);

                return;
              }
            }

            const localConfig = { ...buildConfig, buildRequestId: requestId, executionRetryOf: previousLocalExecutionId };

            delete localConfig.isolatedCloudBuild;

            if (graphSemanticRevision && this.isolatedBuilds()) {
              localConfig.sceneGpioMetadata = hardwareSceneMetadata ?? createSimulatorSceneGpioBuildMetadata(
                preparation.sceneDocument!, code, graphSemanticRevision,
              );
            }

            const executionConfig = await this.prepareExecution(localConfig, buildWorkspace, 'compile', assertCurrent);

            if (executionConfig.execution?.isolatedRecovery) {
              const message = '上一次编译的退出状态待确认，正在独立工作区重新编译。';

              this.appendCompileLog(message, 'INFO');
              requestLog.append(`${message}\n`);
            }

            this.activeExecutionConfig = executionConfig;

            if (cancellation.signal.aborted && executionConfig.execution) window['builder'].cancelBuildExecution(executionConfig);

            await this.blocklyService.readAfterWorkspaceEdit(assertCurrent);

            if (graphSemanticRevision && !executionConfig.execution) {
              const executionTemp = this.electronService.pathJoin(executionConfig.currentProjectPath, '.temp');

              if (!window['fs'].existsSync(executionTemp)) window['fs'].mkdirSync(executionTemp, { recursive: true });

              Object.assign(executionConfig, await this.writeSimulatorSceneGpioBuildMetadata(
                preparation.sceneDocument!, executionTemp, code, graphSemanticRevision,
              ));
            }

            const configFilePath = await this.writeCompileRequest(executionConfig);

            await this.blocklyService.readAfterWorkspaceEdit(assertCurrent);

            // 运行编译脚本
            const compileScriptPath = this.electronService.pathJoin(window['path'].getAilyChildPath(), 'scripts', 'compile.js');

            compileCommand = `node "${compileScriptPath}" "${configFilePath}"`;
            completeTitle = this.t('COMPLETE_TITLE');
            let lastProgress = 0;
            let lastBuildText = '';
            const outputLineBuffer = new AilyBuilderOutputLineBuffer();
            let lastStdErr = '';
            let storageError: string | undefined;
            let toolLoadFailure: ReturnType<typeof parseToolLoadFailure>;
            let fullStdErr = '';
            let fullOutput = '';
            let hasStreamedStdout = false;
            let outputComplete = false;
            let lastLogLines: string[] = [];
            let processExitCode: number | null = null;
            let processSignal: string | null = null;
            let hasStructuredBuilderProgress = false;

            this.buildStartTime = Date.now();

            const buildText = isFirstBuild ? this.t('FIRST_BUILD_HINT') : this.t('FAST_BUILD_HINT');

            this.safeUpdateNotice({
              title: this.buildNoticeTitle(boardName),
              text: buildText,
              state: 'doing',
              progress: 0,
              setTimeout: 0,
              stop: () => this.cancel(requestId)
            });

            // 启动进度初始化定时器（3秒后如果还没有进度就显示初始进度）
            // this.startProgressInitTimer(boardName);

            this.logService.update({ detail: compileCommand, state: 'info' });
            // Launch Node directly so a native crash keeps its real exit code and
            // project paths are passed as arguments without another shell parser.
            await fallback?.assertCurrent();
            assertCurrent();

            this.buildCompleted = false;
            this.isErrored = false;
            this.hasReceivedRealProgress = false;
            this.currentProgress = 0;

            try {
              executedBackend = 'local';
              const localResult = await new Promise<ActionState>((resolve, reject) => {
                this.buildPromiseReject = reject;

                const streamId = `blockly_build_${crypto.randomUUID()}`;
                this.streamId = streamId;

                let confirmRelease: (() => void) | undefined;
                if (simulation) {
                  this.simulationProcessReleased = new Promise<void>(resolve => { confirmRelease = resolve; });
                }

                const command = this.cmdService.spawn('node', [compileScriptPath, configFilePath], {
                  ...this.projectService.getProjectDependencySession?.(projectPath),
                  cwd: executionConfig.currentProjectPath,
                  shellProfile: false,
                  buildWorkspace: executionConfig.currentProjectPath,
                  observeExit: true,
                  requireOwnershipRelease: simulation,
                  onOutput: output => {
                    if (output.ownershipReleased === true) confirmRelease?.();
                  },
                  ...(buildConfig.recordProjectDelivery ? { buildDeliveryRequest: configFilePath } : {}),
                  streamId,
                }, true); // This build owns its diagnostic log; suppress CmdService's close-tail replay.

                const output = allowCloudSwitch ? withLocalBuildSwitch(command, {
                  isCurrent: () => {
                    try { assertCurrent(); return !this.cancelled && this.configService.getCompileBackend() === 'cloud'; }
                    catch { return false; }
                  },
                  stop: () => this.cmdService.kill(streamId),
                  ready: request => {
                    this.localSwitchAction = () => { request(); };

                    this.safeUpdateNotice({ title: this.buildNoticeTitle(boardName), text: buildText,
                      state: 'doing', progress: this.currentProgress, setTimeout: 0, stop: () => this.cancel(requestId) });
                  },
                  switching: pending => {
                    this.localStopPending = pending.catch(() => undefined);
                    this.localSwitchAction = undefined;

                    this.safeUpdateNotice({ title: this.buildNoticeTitle(boardName),
                      text: this.translate.instant('CLOUD_BUILD.SWITCHING_TO_CLOUD'), state: 'doing',
                      setTimeout: 0, stop: () => this.cancel(requestId) });
                  },
                }) : command;

                const consumeOutputLines = (lines: Array<{ line: string; type: 'stdout' | 'stderr' }>) => {
                    lines.forEach(({ line, type: outputType }) => {
                          let trimmedLine = line.trim();

                          if (!trimmedLine) return;

                          const diagnostic = outputType === 'stderr' ? parseToolLoadFailure(trimmedLine) : undefined;

                          if (diagnostic) {
                            toolLoadFailure = diagnostic;

                            return;
                          }

                          // aily-builder >= 1.2.11 emits a dedicated JSON progress event.
                          // Consume it here so protocol data never enters the log component.
                          if (isAilyBuilderProgressLine(trimmedLine)) {
                            const builderProgress = parseAilyBuilderProgressLine(trimmedLine);

                            if (builderProgress) {
                              hasStructuredBuilderProgress = true;
                              lastProgress = Math.max(lastProgress, builderProgress.percent);
                              this.currentProgress = Math.max(this.currentProgress, builderProgress.percent);
                              this.hasReceivedRealProgress = true;
                              lastBuildText = this.buildProgressText(builderProgress);

                              this.safeUpdateNotice({
                                title: this.buildNoticeTitle(boardName),
                                text: lastBuildText,
                                state: 'doing',
                                progress: this.currentProgress,
                                setTimeout: 0,
                                stop: () => this.cancel(requestId)
                              });

                              if (builderProgress.status === 'complete' && builderProgress.percent === 100) {
                                this.buildCompleted = true;
                              }
                            }

                            return;
                          }

                          if (trimmedLine.startsWith('BuildText:')) {
                            const lineContent = trimmedLine.replace('BuildText:', '').trim();
                            const buildText = lineContent.split(/[\n\r]/)[0];

                            lastBuildText = buildText;
                          }

                          // Legacy parser retained for aily-builder <= 1.2.10.
                          // Newer builders also emit raw Ninja counters, but those counters are
                          // local to a stage and must not be treated as global progress.
                          const progressValue = parseLegacyAilyBuilderProgressLine(trimmedLine) ?? 0;

                          if (!hasStructuredBuilderProgress && progressValue > lastProgress) {
                            lastProgress = progressValue;
                            this.hasReceivedRealProgress = true;

                            // 确保进度不会倒退
                            if (progressValue > this.currentProgress) {
                              this.currentProgress = progressValue;

                              // 安全更新UI
                              this.safeUpdateNotice({
                                title: this.buildNoticeTitle(boardName),
                                text: lastBuildText,
                                state: 'doing',
                                progress: this.currentProgress,
                                setTimeout: 0,
                                stop: () => this.cancel(requestId)
                              });
                            }
                          }

                          if (!hasStructuredBuilderProgress && lastProgress === 100) {
                            this.buildCompleted = true;
                          }

                          const storageDiagnostic = parseProgramStorageError(trimmedLine);
                          if (storageDiagnostic) {
                            storageError = storageDiagnostic;
                            fullStdErr += storageDiagnostic + '\n';
                          } else if (trimmedLine.includes('Global variables use')) {
                            outputComplete = true;
                            this.buildCompleted = true;

                            this.logService.update({ "detail": trimmedLine, "state": "done" });
                            this.appendCompileLog(trimmedLine, 'INFO');
                          } else if (
                            // 检测更多编译成功标志
                            // Arduino/ESP32: "Sketch uses xxx bytes"
                            trimmedLine.includes('Sketch uses') && trimmedLine.includes('bytes') ||
                            // 某些编译器: "text data bss dec hex filename"
                            trimmedLine.match(/^\s*text\s+data\s+bss\s+dec\s+hex\s+filename/) ||
                            // GCC: "arm-none-eabi-size" 输出
                            (trimmedLine.includes('Program:') && trimmedLine.includes('bytes')) ||
                            // STM32: "已使用" 或 "used"
                            (trimmedLine.toLowerCase().includes('memory') && trimmedLine.toLowerCase().includes('used')) ||
                            // 通用: 包含固件生成成功的标志
                            trimmedLine.includes('.bin generated') || trimmedLine.includes('.hex generated') ||
                            trimmedLine.includes('Successfully created')
                          ) {
                            outputComplete = true;
                            this.buildCompleted = true;

                            this.logService.update({ "detail": trimmedLine, "state": "done" });
                            this.appendCompileLog(trimmedLine, 'INFO');
                          } else {
                            if (!outputComplete) {
                              if (outputType === 'stderr') {
                                if (trimmedLine.includes('[ERROR]') || trimmedLine.toLowerCase().includes("[error]")) {
                                  lastStdErr = trimmedLine;
                                  fullStdErr += trimmedLine + '\n';
                                  this.isErrored = true;
                                } else {
                                  fullStdErr += trimmedLine + '\n';
                                }
                              } else {
                                this.logService.update({ "detail": trimmedLine, "state": "doing" });
                                this.appendCompileLog(trimmedLine, 'DEBUG');
                              }
                            }
                          }

                          fullOutput += trimmedLine + '\n';

                          lastLogLines.push(trimmedLine);

                          if (lastLogLines.length > 30) {
                            lastLogLines.shift();
                          }
                    });
                };

                this.buildSubscription = output.subscribe({
                  next: (output: CmdOutput) => {
                    if (output.data && (output.type === 'stdout' || output.type === 'stderr')) requestLog.append(output.data);
                    if (output.type === 'error' && output.error) requestLog.append(String(output.error) + '\n');

                    // 第一时间检查取消状态
                    if (this.cancelled) {
                      return;
                    }

                    // 尽早捕获 streamId
                    if (!this.streamId && output.streamId) {
                      this.streamId = output.streamId;

                      console.log('捕获到 streamId:', this.streamId);
                    }

                    let outputLines: Array<{ line: string; type: 'stdout' | 'stderr' }> = [];

                    if (isCmdTerminalOutput(output)) {
                      if (output.recovered) requestLog.markIncomplete('The original process exit was recovered after its event was lost.');

                      processExitCode = output.code ?? (output.signal ? 1 : 0);
                      processSignal = output.signal || null;
                      // A process may exit without a final newline.
                      outputLines = outputLineBuffer.flush();
                    }

                    if (output.type === 'error') {
                      this.isErrored = true;

                      consumeOutputLines(outputLineBuffer.flush());

                      const processErrorMessage = output.error || this.t('PROCESS_START_FAILED');
                      lastStdErr = lastStdErr || processErrorMessage;
                      fullStdErr += (fullStdErr && !fullStdErr.endsWith('\n') ? '\n' : '') + processErrorMessage + '\n';
                      fullOutput += processErrorMessage + '\n';

                      return;
                    }

                    if ((output.type === 'stdout' || output.type === 'stderr') && output.data) {
                      if (output.type === 'stdout') hasStreamedStdout = true;

                      outputLines = outputLineBuffer.append(output.type, output.data);
                    }

                    consumeOutputLines(outputLines);

                    if (isCmdTerminalOutput(output) && (processExitCode !== 0 || processSignal)) {
                      this.isErrored = true;

                      const processErrorMessage = processSignal
                        ? this.t('PROCESS_SIGNAL_TERMINATED', { signal: processSignal })
                        : this.t('PROCESS_EXITED_WITH_CODE', { code: processExitCode });

                      lastStdErr = lastStdErr || processErrorMessage;

                      // Flush streamed lines first, then recover missing diagnostics from
                      // the close event without duplicating output already received.
                      fullStdErr = fullStdErr.trim()
                        || output.stderr?.trim()
                        || (!hasStreamedStdout ? output.stdout?.trim() : '')
                        || processErrorMessage;
                    }
                  },
                  error: (error: any) => {
                    if (error?.code === CLOUD_BUILD_CLOUD_REQUESTED) { reject(error); return; }

                    this.isErrored = true;
                    this.buildSubscription = null; // 清理订阅引用
                    this.buildPromiseReject = null; // 清理 reject 引用

                    consumeOutputLines(outputLineBuffer.flush());

                    const fullErrorMessage = (error?.error || error?.stack || error?.message || String(error)).toString();
                    const detail = [fullOutput.trim(), fullErrorMessage].filter(Boolean).join('\n');

                    if (fullStdErr.trim()) {
                      this.logService.update({ detail: fullStdErr.trim(), state: 'error' });
                      this.appendCompileLog(fullStdErr.trim(), 'ERROR');
                    }
                    const failureText = toolLoadFailure ? this.t(toolLoadFailure) : storageError || this.buildErrorText(error, false);
                    this.handleCompileError(failureText, true, detail, undefined, true);
                    this.workflowService.finishBuild(false, failureText);
                    reject({ state: 'error', text: failureText, fullStdErr: detail,
                      ...(typeof error?.code === 'string' ? { code: error.code } : {}),
                      ...(error?.buildOutcome === 'not-started' ? { buildOutcome: error.buildOutcome } : {}) });
                  },
                  complete: async () => {
                    this.clearProgressTimer(); // 清理定时器
                    console.log("编译命令完成： buildCompleted=", this.buildCompleted, "isErrored=", this.isErrored, "cancelled=", this.cancelled, "lastProgress=", lastProgress);

                    // 计算编译耗时（统一计算，避免重复）
                    const buildEndTime = Date.now();
                    const buildDuration = ((buildEndTime - this.buildStartTime) / 1000).toFixed(2);

                    if (!this.cancelled && !this.isErrored && ((processExitCode !== null && processExitCode !== 0) || processSignal)) {
                      this.isErrored = true;

                      const processErrorMessage = processSignal
                        ? this.t('PROCESS_SIGNAL_TERMINATED', { signal: processSignal })
                        : this.t('PROCESS_EXITED_WITH_CODE', { code: processExitCode });

                      lastStdErr = lastStdErr || processErrorMessage;

                      if (!fullStdErr) {
                        fullStdErr = processErrorMessage;
                      }
                    }

                    // Process completion, rather than progress text, owns success.
                    this.buildCompleted = !this.isErrored && !this.cancelled && processExitCode === 0 && !processSignal;

                    if (this.buildCompleted && !this.isErrored && !this.cancelled) {
                      try {
                        const pending = this.blocklyService.readAfterWorkspaceEdit(assertFresh);

                        if (pending) await pending;
                      } catch (error) {
                        this.buildCompleted = false;
                        this.buildPromiseReject = null;

                        reject(error);

                        return;
                      }

                      if (cancellation.signal.aborted) {
                        reject(buildCancelledResult(this.t('CANCELLED_TITLE')));

                        return;
                      }

                      this.metrics.record('build_succeeded');
                      console.log('编译命令执行完成');
                      console.log(`编译耗时: ${buildDuration} 秒`);

                      const displayText = this.extractFirmwareInfo(lastLogLines);
                      const displayTextWithTime = this.messageWithDuration(displayText, buildDuration);

                      // 安全更新UI
                      dismissFailure?.();
                      this.safeUpdateNotice({ title: completeTitle, text: displayTextWithTime, state: 'done', setTimeout: successTimeout });

                      this.passed = true;

                      void this.projectDebugConfigurationService
                        .updateWorkspaceGeneratedCode(
                          this.currentProjectPath,
                          this.lastCode,
                          { refreshArtifact: true },
                        )
                        .catch((error) => {
                          console.warn(
                            '编译成功后核对 Blockly Artifact 失败:',
                            error,
                          );
                        });

                      // 保存编译元数据（不阻塞）
                      this.electronService.calculateHash(code).then(codeHash => {
                        this.saveBuildInfo(buildConfig.currentProjectPath, 'success', buildDuration, codeHash, false, { config: executionConfig });
                      });

                      this.compileValidationService.triggerAfterSuccessfulCompile();
                      this.workflowService.finishBuild(true);
                      resolve({ state: 'done', text: this.t('COMPLETE_WITH_TIME', { seconds: buildDuration }) });
                    } else if (this.isErrored) {
                      const identity = executionConfig.execution;

                      const original = identity?.layout === 'shared'
                        ? window['builder'].inspectBuildExecution(projectPath, requestId) : undefined;

                      if (original?.status === 'not-started' && original.executionId === identity.id
                        && original.buildRequestId === requestId && original.inputDigest === identity.inputDigest) {
                        const message = this.buildErrorText(original, false);
                        this.handleCompileError(message, true, fullStdErr || original.message);
                        this.workflowService.finishBuild(false, message);
                        reject({ state: 'error', text: message, code: original.code,
                          buildOutcome: 'not-started', buildHistory: original.buildHistory, fullStdErr });

                        return;
                      }

                      console.log(`编译失败，耗时: ${buildDuration} 秒`);

                      lastStdErr = lastStdErr.replace(/\[\d+(;\d+)*m/g, '');
                      const diagnosticDetail = fullOutput.trim() || fullStdErr || lastStdErr || this.t('INCOMPLETE');
                      const loadingError = toolLoadFailure && this.t(toolLoadFailure);
                      this.handleCompileError(loadingError || storageError || lastStdErr || this.t('INCOMPLETE'), false, diagnosticDetail);
                      this.logService.update({ detail: fullStdErr, state: 'error' });
                      this.appendCompileLog(fullStdErr || lastStdErr || this.t('INCOMPLETE'), 'ERROR');

                      this.passed = false;

                      // 记录编译失败状态（不阻塞）
                      this.electronService.calculateHash(code).then(codeHash => {
                        this.saveBuildInfo(buildConfig.currentProjectPath, 'failed', buildDuration, codeHash, false, { config: executionConfig });
                      });

                      this.workflowService.finishBuild(false, 'Compilation failed');
                      reject({ state: 'error', text: loadingError || storageError || this.t('FAILED_WITH_TIME', { seconds: buildDuration }), fullStdErr: diagnosticDetail });
                    } else if (this.cancelled) {
                      console.warn("编译中断")
                      console.log(`编译已取消，耗时: ${buildDuration} 秒`);
                      this.updateCancelledNotice(buildDuration, 55000);

                      this.passed = false;

                      reject(buildCancelledResult(this.t('CANCELLED_WITH_TIME', { seconds: buildDuration })));
                    } else {
                      // 处理未知状态：进程异常结束但没有设置任何标志
                      console.error('编译进程异常结束，未知状态，lastProgress:', lastProgress);

                      this.noticeService.update({
                        title: this.t('ABNORMAL_END_TITLE'),
                        text: this.t('ABNORMAL_END_WITH_TIME', { seconds: buildDuration }),
                        state: 'error',
                        setTimeout: 60000
                      });

                      this.passed = false;

                      this.workflowService.finishBuild(false, 'Abnormal termination');
                      reject({ state: 'error', text: this.t('ABNORMAL_END_WITH_TIME', { seconds: buildDuration }) });
                    }

                    // 最后清理订阅和 reject 引用
                    this.buildSubscription = null;
                    this.buildPromiseReject = null;
                  }
                });
              }).finally(async () => {
                this.localSwitchAction = undefined;
                this.streamId = null;
                this.buildSubscription = null;

                await this.localStopPending;
              });

              resolve(localResult);

              return;
            } catch (error) {
              if (error?.code === 'BUILD_SOURCE_STALE') throw error;

              if (error?.code !== CLOUD_BUILD_CLOUD_REQUESTED) {
                // Local completion handlers already publish the final workflow state.
                reject(error);

                return;
              }

              assertCurrent();
              previousBackend = executedBackend;
              executedBackend = undefined;
              previousLocalExecutionId = executionConfig.execution?.id;
              this.activeExecutionConfig = undefined;
              this.buildPromiseReject = reject;

              backendOperation.useCloud();

              cloudBuild = true;

              cloudBuild = await this.npmService.prepareCloudCompileBackend(projectPath, () => cancellation.signal.aborted)
                .catch(rememberTargetLookupFailure);

              assertCurrent();

              if (cloudBuild) {
                // A switch back to the cloud starts a new selection. If its
                // projection changes the generator, the old snapshot must fail.
                cloudProfile = await prepareCloudTarget();

                assertCurrent();
              } else {
                if (!backendOperation.local) backendOperation.useLocal();

                allowCloudSwitch = false;
              }
            }
          }
        } catch (error) {
          if (error.message === '编译已取消' || error.message === this.t('CANCELLED_TITLE')) {
            const buildEndTime = Date.now();
            const buildDuration = ((buildEndTime - this.buildStartTime) / 1000).toFixed(2);

            this.updateCancelledNotice(buildDuration);

            this.cancelled = true;

            cancellation.abort();
            reject(buildCancelledResult(this.t('CANCELLED_WITH_TIME', { seconds: buildDuration })));

            return;
          }

          throw error;
        }
      } catch (error) {
        if (cancellation.signal.aborted) {
          this.passed = false;

          reject(buildCancelledResult(this.t('CANCELLED_TITLE')));

          return;
        }

        const message = this.buildErrorText(error, targetLookupFailure === error);

        if (cloudBuild && assertCloudFailureSource) preparation.localFallback?.recordCloudFailure?.(error, assertCloudFailureSource);

        const detail = (error?.fullStdErr || error?.error || error?.stack || error?.message || String(error)).toString();
        const fullErrorMessage = message === error?.message || detail.includes(message) ? detail : `${message}\n${detail}`;
        const repair = preparation.source === 'manual' && projectCurrent()
          ? this.projectFailureNotice?.compileFailure(requestedProjectPath, error) : undefined;
        if (repair) this.handleCompileError(repair.summary, true, fullErrorMessage, cloudBuild ? retry : undefined, false, repair.onAiProcess);
        else this.handleCompileError(message, true, fullErrorMessage, cloudBuild ? retry : undefined, cloudBuild);
        this.workflowService.finishBuild(false, message);

        reject({ state: 'error', text: message, fullStdErr: fullErrorMessage,
          ...(typeof error?.code === 'string' ? { code: error.code } : {}),
          ...(error?.code === 'BUILD_SOURCE_STALE' ? { sourceReason: error.sourceReason } : {}),
          ...(error?.buildOutcome ? { buildOutcome: error.buildOutcome } : {}) });
      }
      })().catch(reject);
      });

    // Wait for asynchronous preparation to stop before completing cancellation.
    const completion = result.finally(async () => {
      await preparing;

      await this.localStopPending;
      await this.cloudCancelPromise;

      if (cancellation.signal.aborted && cancellation.signal.reason?.buildOutcome !== 'unknown') {
        // Unsubscribe suppresses the command's completion callback. Persist the
        // stop once here, including cancellation before source capture, while
        // this build still owns the workflow and before a new build can start.
        const codeHash = capturedCode === undefined ? '' : await this.electronService.calculateHash(capturedCode);

        await this.saveBuildInfo(requestedProjectPath, 'cancelled',
          ((Date.now() - checkpoint.startedAt!) / 1000).toFixed(2), codeHash, true,
          cloudBuild ? undefined : { config: this.activeExecutionConfig });
      }
    });

    return await completion.catch(error => {
      if (this.buildCancellation === cancellation && this.workflowService.currentState === ProcessState.BUILDING) {
        this.workflowService.finishBuild(false, error?.message || error?.text || 'Build preparation failed');
      }

      // A metadata/cleanup failure must remain visible instead of being
      // disguised as a successfully recorded cancellation.
      throw error;
    }).finally(() => {
      backendOperation.release();

      if (this.buildCancellation === cancellation) {
        this.buildCancellation = null;
        this.activeBuildRequestId = null;
        this.simulationProcessReleased = undefined;
        this.activeCloudRequestId = null;
        this.cloudCancelPromise = null;
      }

      settled();
    });
    });

    const buildInput = capturedBuildInput(this.activeExecutionConfig?.execution, requestId);
    const buildSnapshot = this.activeExecutionConfig?.execution?.buildSnapshot ?? cloudBuildSnapshot;
    const buildProvenance = provenance(buildSnapshot);
    return { ...outcome, ...(simulationCapabilities ? { simulationCapabilities } : {}), ...(buildInput ? { buildInput } : {}),
      ...(buildProvenance ? { buildProvenance } : {}),
      ...(buildSnapshot ? { buildSnapshot } : {}),
      ...(cloudBuild && !(outcome as any).buildSource ? { buildSource: unavailableCloudSource() } : {}) };
    } catch (error) {
      const buildInput = capturedBuildInput(this.activeExecutionConfig?.execution, requestId);
      const buildSnapshot = this.activeExecutionConfig?.execution?.buildSnapshot ?? cloudBuildSnapshot;
      const buildProvenance = provenance(buildSnapshot);
      if (buildProvenance && error && typeof error === 'object' && error.buildOutcome !== 'not-started') {
        Object.assign(error, { buildProvenance });
      }
      if (buildInput && error && typeof error === 'object') Object.assign(error, { buildInput });
      if (buildSnapshot && error && typeof error === 'object') Object.assign(error, { buildSnapshot });
      if (cloudBuild && error && typeof error === 'object') Object.assign(error, { buildSource: unavailableCloudSource() });

      throw error;
    } finally { if (this.activeBuildLog === requestLog) this.activeBuildLog = undefined; }
    }

  /** 复用 Blockly 的构建生命周期；传输、签名校验和产物发布由桌面主进程负责。 */
  private async runCloudCompilation(config: any, boardName: string, assertCurrent: () => void, profile: CloudBoardProfile): Promise<ActionState & {
    buildSource?: Record<string, unknown>; buildSnapshot?: BuildSnapshot;
  }> {
    const requestLog = this.activeBuildLog;
    const bridge = window['cloudBuild'];

    if (!bridge?.run || !bridge?.cancel || !bridge?.onProgress) throw new Error('Cloud compilation bridge is unavailable.');
    if (config.graphSemanticRevision || config.recordProjectDelivery) throw new Error('Cloud compilation does not support simulator or full delivery builds yet.');

    // Each attempt needs a new gateway identity; a cancelled job must never be reused.
    const requestId = crypto.randomUUID();

    this.activeCloudRequestId = requestId;

    const checkCurrent = () => this.blocklyService.readAfterWorkspaceEdit(assertCurrent);

    await checkCurrent();

    const settings = this.configService.getCloudBuildSettings();
    let switchToLocal: (() => boolean) | undefined;

    const requestLocal = () => {
      if (!switchToLocal?.()) return;

      this.safeUpdateNotice({ title: this.buildNoticeTitle(boardName), text: this.translate.instant('CLOUD_BUILD.SWITCHING_TO_LOCAL'),
        state: 'doing', progress: this.currentProgress, setTimeout: 0, stop: () => this.cancel(requestId) });
    };

    try {
      this.safeUpdateNotice({ title: this.buildNoticeTitle(boardName), text: this.t('PREPARING_TITLE'),
        state: 'doing', progress: 0, setTimeout: 0, stop: () => this.cancel(requestId) });

      const dependencySession = this.projectService.getProjectDependencySession(config.currentProjectPath);

      const result = await runCloudBuildWithProgress({ requestId, buildRequestId: requestLog?.requestId || requestId,
        config, settings, profileDigest: profile.profileDigest, catalogTicket: profile.catalogTicket, action: 'compile' }, bridge, {
        prepareTool: async tool => {
          await checkCurrent();
          await this.npmService.installCloudUploadTool(tool, dependencySession);
          await checkCurrent();
        },
        localSwitch: action => {
          switchToLocal = action;

          this.safeUpdateNotice({ title: this.buildNoticeTitle(boardName), text: this.t('PREPARING_TITLE'),
            state: 'doing', progress: 0, setTimeout: 0, stop: () => this.cancel(requestId), onSwitchToLocal: requestLocal });
        },
        isCurrent: () => {
          if (this.cancelled || this.activeCloudRequestId !== requestId) return false;

          try { assertCurrent(); return true; } catch { return false; }
        },
        assertCurrent: checkCurrent,
        log: (text, stream) => {
          this.logService.update({ detail: text, state: stream === 'stderr' ? 'error' : 'doing' });
          this.appendCompileLog(text, stream === 'stderr' ? 'ERROR' : 'INFO');
        },
        rawLog: text => requestLog?.append(text + '\n'),
        logIncomplete: reason => requestLog?.markIncomplete(reason),
        progress: event => {
          const presentation = cloudBuildProgressPresentation(event, key => this.translate.instant(key));

          this.currentProgress = presentation.progress;

          this.safeUpdateNotice({ title: this.buildNoticeTitle(boardName), ...presentation, state: 'doing',
            setTimeout: 0, stop: () => this.cancel(requestId), onSwitchToLocal: requestLocal });
        },
      });

      try { await checkCurrent(); }
      catch (error) { throw Object.assign(error, { buildSnapshot: result?.buildSnapshot }); }

      if (result?.success !== true || result?.state !== 'done') throw new Error(result?.text || 'Cloud compilation failed.');

      const seconds = ((Date.now() - this.buildStartTime) / 1000).toFixed(2);

      return { state: 'done', text: result.reused === true ? this.translate.instant('CLOUD_BUILD.REUSED_RESULT', { seconds })
        : this.translate.instant('CLOUD_BUILD.COMPLETE_WITH_TIME', { seconds }), desc: result.artifactPath,
        ...(result.buildSnapshot ? { buildSnapshot: result.buildSnapshot } : {}),
        buildSource: result.buildSource || { version: 1, kind: 'cloud-build-source', status: 'unavailable',
          project: config.currentProjectPath, buildRequestId: requestLog?.requestId || requestId,
          reason: 'host-source-binding-unavailable' } };
    } finally {
      await this.cloudCancelPromise;

      if (this.activeCloudRequestId === requestId) this.activeCloudRequestId = null;
    }
  }

    /**
     * Keep the build hand-off independent from Blockly generator internals.
     * compile.js combines these ranges with a hash of the exact sketch bytes.
     */
    private createBlockSourceMappings(
      generatedCodeMap: ReadonlyMap<string, BlockCodeMapping>,
      generatedWorkspace: unknown = this.blocklyService.workspace,
    ): Array<{
      blockId: string;
      executionRole: 'statement' | 'value';
      ranges: Array<{ startLine: number; endLine: number }>;
      executableRanges: Array<{ startLine: number; endLine: number }>;
      supportRanges: Array<{ startLine: number; endLine: number }>;
    }> {
      return [...generatedCodeMap.values()]
        .map((mapping) => {
          const block = (generatedWorkspace as {
            getBlockById?: (blockId: string) => {
              outputConnection?: unknown;
            } | null;
          } | null | undefined)?.getBlockById?.(
            mapping.blockId,
          );

          return {
            blockId: mapping.blockId,
            executionRole: block?.outputConnection
              ? 'value' as const
              : 'statement' as const,
            ranges: this.normalizeBlockSourceRanges(mapping.lineRanges),
            executableRanges: this.normalizeBlockSourceRanges(
              mapping.executableLineRanges ?? mapping.lineRanges,
            ),
            supportRanges: this.normalizeBlockSourceRanges(
              mapping.supportLineRanges ?? [],
            ),
          };
        })
        .filter((mapping) => mapping.blockId.length > 0 && mapping.ranges.length > 0)
        .sort((left, right) => left.blockId.localeCompare(right.blockId));
    }

    private normalizeBlockSourceRanges(
      ranges: ReadonlyArray<{ startLine: number; endLine: number }>,
    ): Array<{ startLine: number; endLine: number }> {
      return ranges
        .filter((range) => (
          Number.isSafeInteger(range.startLine)
          && Number.isSafeInteger(range.endLine)
          && range.startLine >= 1
          && range.endLine >= range.startLine
        ))
        .map((range) => ({
          startLine: range.startLine,
          endLine: range.endLine,
        }))
        .sort((left, right) => (
          left.startLine - right.startLine
          || left.endLine - right.endLine
        ));
    }

  /**
   * 保存编译元数据到 package.json
   * @param status 编译状态：success | failed | cancelled
   * @param duration 编译耗时（秒）
   * @param codeHash 代码SHA256哈希值
   */
  private async saveBuildInfo(
    projectPath: string,
    status: 'success' | 'failed' | 'cancelled',
    duration: string,
    codeHash: string,
    requirePersistence = false,
    localExecution?: { config?: any },
  ): Promise<void> {
    try {
      const isolatedLocal = this.isolatedBuilds() && localExecution !== undefined;
      const execution = localExecution?.config;
      let target = projectPath;
      let observed: any;

      if (isolatedLocal) {
        // Cancellation may precede input capture. Its request log already owns
        // the stop; there is no execution manifest to publish and no root fallback.
        if (!execution?.execution) return;
        const builder = window['builder'];
        observed = builder.inspectBuildExecutionInWorker
          ? await builder.inspectBuildExecutionInWorker(projectPath, execution.execution.buildRequestId)
          : builder.inspectBuildExecution(projectPath, execution.execution.buildRequestId);
        if (observed?.executionId !== execution.execution.id || observed?.buildRequestId !== execution.execution.buildRequestId) {
          throw new Error('Build metadata does not belong to the observed execution.');
        }

        // A Stop received after completion must not rewrite that execution as cancelled.
        if (status === 'cancelled' && observed.status === 'completed') return;

        if (observed.status !== (status === 'success' ? 'completed' : status)) {
          throw new Error('Build metadata does not match the execution outcome.');
        }

        target = execution.currentProjectPath;
      }

      const patch = {
        ...(status === 'success' ? { codeHash } : {}),
        buildInfo: {
          lastBuildTime: new Date().toISOString(), lastBuildCode: codeHash,
          lastBuildStatus: status, lastBuildDuration: parseFloat(duration),
        },
      };

      // Shared builds retain their facts in the original execution receipt.
      // Updating the author manifest here can arrive after a newer owner.
      const shared = isolatedLocal && execution.execution.layout === 'shared';
      const manifest = shared ? undefined : patchBuildMetadata(target, patch);

      if (this.projectService.currentProjectPath === projectPath) {
        if (!isolatedLocal) this.projectService.currentPackageData = manifest;

        else if (this.activeExecutionConfig === execution && observed.current && (status !== 'success' || observed.result)) {
          // Private manifests carry captured board/library inputs. Only result
          // fields may update the live project's display data.
          this.projectService.currentPackageData = { ...this.projectService.currentPackageData, ...patch };
        }
      }

      if (manifest) console.log('✅ 编译元数据已保存:', manifest.buildInfo);
    } catch (error) {
      console.error('❌ 保存编译元数据失败:', error);

      if (requirePersistence) throw error;
    }
  }

  /**
   * 从编译日志中提取固件信息
   * @param logLines 编译日志行数组
   * @returns 格式化的固件使用情况文本
   */
  private extractFirmwareInfo(logLines: string[]): string {
    // console.log("logLines: ", logLines);
    const logText = logLines.join(' ');
    // 提取flash信息：Sketch uses 2706878 bytes (86%) of program storage space. Maximum is 3145728 bytes.
    const flashMatch = logText.match(/Sketch uses (\d+) bytes \((\d+)%\) of program storage space\.\s*Maximum is (\d+) bytes/);
    // 提取ram信息：Global variables use 47628 bytes (14%) of dynamic memory, leaving 280052 bytes for local variables. Maximum is 327680 bytes.
    const ramMatch = logText.match(/Global variables use (\d+) bytes \((\d+)%\) of dynamic memory.*?Maximum is (\d+) bytes/);

    if (flashMatch && ramMatch) {
      const flashUsed = flashMatch[1];
      const flashPercent = flashMatch[2];
      const flashMax = flashMatch[3];
      const ramUsed = ramMatch[1];
      const ramPercent = ramMatch[2];
      const ramMax = ramMatch[3];

      return `Flash use ${flashPercent}%   Ram use ${ramPercent}%`;
    }

    return this.t('FIRMWARE_INFO_FALLBACK');
  }

  /**
   * 启动进度初始化定时器
   * 如果3秒后还没有收到真实进度，显示一个初始进度让用户知道程序在运行
   */
  private startProgressInitTimer(boardName: string) {
    let checkCount = 0;
    const requestId = this.activeBuildRequestId;
    
    this.progressTimer = setInterval(() => {
      // 第一时间检查是否已取消
      if (this.cancelled) {
        this.clearProgressTimer();

        return;
      }
      
      checkCount++;
      
      // 如果已经收到真实进度，停止检查
      if (this.hasReceivedRealProgress) {
        this.clearProgressTimer();

        return;
      }
      
      const elapsedSeconds = (Date.now() - this.buildStartTime) / 1000;
      
      // 3秒后如果还没进度，显示初始进度
      if (elapsedSeconds >= 3 && this.currentProgress === 0) {
        // 再次检查是否已取消
        if (this.cancelled) {
          this.clearProgressTimer();

          return;
        }
        
        this.currentProgress = 3;
        
        // 安全更新UI
        this.safeUpdateNotice({
          title: this.buildNoticeTitle(boardName),
          text: this.t('ANALYZING_DEPS'),
          state: 'doing',
          progress: this.currentProgress,
          setTimeout: 0,
          stop: requestId ? () => this.cancel(requestId) : undefined
        });
      }

      // 之后每10秒缓慢增加1%，最多到15%
      else if (this.currentProgress > 0 && this.currentProgress < 15 && checkCount % 10 === 0) {
        // 再次检查是否已取消
        if (this.cancelled) {
          this.clearProgressTimer();

          return;
        }
        
        this.currentProgress++;
        
        // 安全更新UI
        this.safeUpdateNotice({
          title: this.buildNoticeTitle(boardName),
          text: this.t('PROCESSING'),
          state: 'doing',
          progress: this.currentProgress,
          setTimeout: 0,
          stop: requestId ? () => this.cancel(requestId) : undefined
        });
      }
    }, 1000); // 每1秒检查一次
  }

  /**
   * 清理进度模拟定时器
   */

  private clearProgressTimer() {
    if (this.progressTimer) {
      clearInterval(this.progressTimer);

      this.progressTimer = null;
    }
  }

  /**
   * 安全的通知更新方法
   * 在取消状态下阻止所有非取消相关的UI更新
   */
  private safeUpdateNotice(config: any) {
    // 如果已取消，只允许更新为取消状态
    if (this.cancelled) {
      // 只允许显示取消相关的通知
      if (config.state === 'warn' && config.isCancellationNotice) {
        this.noticeService.update(config);
      }

      // 其他所有更新都被忽略
      return;
    }
    
    this.noticeService.update({ ...config,
      ...(config.state === 'doing' && this.localSwitchAction ? { onSwitchToCloud: this.localSwitchAction } : {}) });
  }

  /**
   * 确保取消状态的最终显示
   * 使用延迟确保所有异步回调执行完后，最终状态仍然是"已取消"
   */
  private ensureCancelState(buildDuration: string) {
    // 多次检查确保状态正确
    const checkTimes = [100, 300, 500];

    checkTimes.forEach(delay => {
      setTimeout(() => {
        // 再次检查是否仍处于取消状态
        if (this.cancelled && !this.buildCompleted && !this.isErrored) {
          this.updateCancelledNotice(buildDuration);
        }
      }, delay);
    });
  }

  private detachUnconfirmedBuild(): void {
    const unconfirmed = Object.assign(new Error('原编译停止结果未确认，可以开始新的编译。'), {
      code: 'BUILD_OBSERVATION_UNCONFIRMED', buildOutcome: 'unknown'
    });

    this.cancelled = true;

    this.buildCancellation?.abort(unconfirmed);
    this.buildSubscription?.unsubscribe();
    this.activeBuildLog?.markIncomplete(unconfirmed.message);
    this.clearProgressTimer();
    this.safeUpdateNotice({ title: this.t('CANCELLED_TITLE'), text: unconfirmed.message, state: 'warn', setTimeout: 5000 });
    this.buildPromiseReject?.(unconfirmed);
  }

  /**
   * 取消当前编译过程
   */
  private async preprocessProject(requestId: string, checkpoint: BuildCheckpoint, preparation: BuildPreparation): Promise<ActionState> {
    const project = preparation.projectPath;
    const explicitLocal = preparation.backend === 'local';
    const rejectAdmission = (text: string) => Object.assign(new Error(text), { buildOutcome: 'not-started' });

    if (!project || project !== this.projectService.currentProjectPath || !this.blocklyService.workspace
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)
      || !this.isolatedBuilds() || !explicitLocal && this.isCloudBuild()
      || resolveLinuxBoardProjectRoute(this.projectService.currentPackageData)) {
      throw rejectAdmission('当前项目没有可用的本地 Blockly 预处理器。');
    }

    if (!this.workflowService.startBuild()) throw rejectAdmission('已有项目操作正在运行。');

    checkpoint.startedAt = Date.now();

    const owner: NonNullable<typeof this.explicitPreprocess> = { requestId, cancellation: new AbortController() };
    this.explicitPreprocess = owner;
    let projectCurrent = this.projectService.captureCurrentProjectGuard();
    const settings = this.compileSettingsKey();
    const { signal } = owner.cancellation;
    const contextCurrent = () => projectCurrent() && this.explicitPreprocess === owner && this.compileSettingsKey() === settings;

    const assertCurrent = () => {
      if (signal.aborted) throw signal.reason;
      if (!contextCurrent()) throw buildSourceStale('project', 'Project changed before preprocessing.');
    };

    let dispatched = false;
    let backendOperation: ReturnType<ProjectService['beginBuildBackendOperation']> | undefined;
    try {
      const log = await createProjectBuildLog(project, requestId);

      return await log.run(async () => {
        assertCurrent();
        if (explicitLocal) {
          backendOperation = this.projectService.beginBuildBackendOperation(project);
          if (backendOperation.isNested) throw rejectAdmission('已有项目操作正在使用编译后端。');
          // Backend admission can refresh the dependency session under the same settings.
          projectCurrent = this.projectService.captureCurrentProjectGuard();
          backendOperation.useLocal();
          log.append('Explicit local build backend requested.\n');
          await this.npmService.prepareLocalCompileBackend(project, () => signal.aborted || !contextCurrent(),
            () => this.cancel(requestId), { preserveCloudArtifact: true });
          assertCurrent();
        }
        await this.waitForAilyBuilderReady();
        assertCurrent();

        const boardModule = await this.projectService.getBoardModule();

        assertCurrent();

        const { code, projectMacros, generatedArtifacts, sourceWorkspace, assertFresh } =
          await this.generateWorkspaceBuildSnapshotForPreprocess(this.blocklyService.workspace, 'explicit_preprocess',
            checkpoint, () => signal.aborted || !contextCurrent());

        assertCurrent();
        assertFresh();

        if (!code || !boardModule) throw rejectAdmission('无法捕获预处理所需的源码或板包。');

        if (preparation.clearCache && !await window['builder']?.requiresIsolatedBuildRecovery?.(project)) {
          await this.clearOwnedBuildCache(project, () => !signal.aborted && contextCurrent());
        }

        assertCurrent();
        assertFresh();

        owner.config = await this.prepareExecution({
          currentProjectPath: project, boardModule, code, projectMacros, generatedArtifacts, buildRequestId: requestId,
          explicitPreprocess: true, appDataPath: window['path'].getAppDataPath(), za7Path: this.platformService.za7,
          devmode: this.configService.data.devmode || false,
        }, sourceWorkspace, 'preprocess', () => { assertCurrent(); assertFresh(); });
        assertCurrent();
        assertFresh();

        const file = await this.writeCompileRequest(owner.config);

        assertCurrent();
        assertFresh();

        const script = this.electronService.pathJoin(window['path'].getAilyChildPath(), 'scripts', 'preprocess.js');

        dispatched = true;
        let exit: CmdOutput | undefined, commandError: unknown;

        try {
          exit = await firstValueFrom(this.cmdService.spawn('node', [script, file], {
            ...this.projectService.getProjectDependencySession?.(project),
            streamId: `builder_preprocess_${owner.config.execution.id}`, forwardStdout: true,
            ...(owner.config.execution.layout === 'shared' ? { shellProfile: false } : {}),
            buildWorkspace: owner.config.currentProjectPath, signal, observeExit: true,
            onOutput: output => { if (output.data) log.append(output.data); },
          }, true).pipe(filter(output => isCmdTerminalOutput(output) || output.type === 'error')));
        } catch (error) { commandError = error; }

        if (exit?.recovered || !exit) log.markIncomplete('The original process output may be incomplete.');

        const observed = window['builder'].inspectBuildExecution(project, requestId);
        const history = observed?.buildHistory;

        if (observed?.executionId !== owner.config.execution.id || history?.operation !== 'preprocess'
          || history.inputDigest !== owner.config.execution.inputDigest || history.buildRequestId !== requestId) {
          if (signal.aborted) throw signal.reason;

          throw Object.assign(new Error('预处理原请求的结果未确认。'), { buildOutcome: 'unknown', cause: commandError });
        }

        if (observed.status === 'cancelled') {
          const cancelled = buildCancelledResult('预处理已取消。');

          throw Object.assign(new Error(cancelled.text), cancelled, { buildHistory: history });
        }

        if (observed.status === 'not-started') {
          throw Object.assign(new Error(this.buildErrorText(observed, false)), { code: observed.code, buildOutcome: 'not-started',
            buildHistory: history, fullStdErr: exit?.stderr });
        }

        if (observed.status !== 'completed') {
          throw Object.assign(new Error('预处理失败。'), { buildOutcome: 'failed', buildHistory: history, fullStdErr: exit?.stderr });
        }

        return { state: 'done', text: '预处理成功。', buildHistory: history };
      });
    } catch (error) {
      const failure = signal.aborted && !dispatched
        ? Object.assign(signal.reason, { buildLog: (error as { buildLog?: unknown })?.buildLog }) : error;

      if (!dispatched && failure && typeof failure === 'object' && !('buildOutcome' in failure)) {
        Object.assign(failure, { buildOutcome: 'not-started' });
      }

      throw failure;
    } finally {
      try { if (owner.config && !dispatched) await this.abandonPreparedPreprocess(owner.config); }

      finally {
        backendOperation?.release();
        this.explicitPreprocess = undefined;

        // The workflow reserves the shared editor; the receipt owns preprocessing status.
        this.workflowService.finishBuild(true);
      }
    }
  }

  cancel(requestId?: string) {
    const preprocessing = this.explicitPreprocess;

    if (preprocessing) {
      if (requestId !== undefined && requestId !== preprocessing.requestId) return;

      const config = preprocessing.config;

      if (config) {
        let outcome;

        try { outcome = window['builder'].cancelBuildExecution(config); }
        catch { /* Release the renderer observation if cancellation proof is unavailable. */ }

        const execution = config.execution;

        const matching = outcome?.version === 1 && outcome.id === execution.id
          && outcome.buildRequestId === execution.buildRequestId && outcome.inputDigest === execution.inputDigest;

        if (matching && ['completed', 'failed'].includes(outcome.status)) return;

        if (!matching || outcome.status !== 'cancelled') {
          preprocessing.cancellation.abort(Object.assign(new Error('原预处理停止结果未确认。'), { buildOutcome: 'unknown' }));

          return;
        }
      }

      const cancelled = buildCancelledResult('预处理已取消。');

      preprocessing.cancellation.abort(Object.assign(new Error(cancelled.text), cancelled));

      return;
    }

    if (
      requestId !== undefined
      && requestId !== this.activeBuildRequestId
      && requestId !== this.activeCloudRequestId
    ) {
      console.warn('Ignoring cancellation for a non-active Build request.', {
        requestId,
        activeBuildRequestId: this.activeBuildRequestId,
      });

      return;
    }

    if (this.cancelled) {
      console.log('已经处于取消状态，跳过');

      return; // 避免重复取消
    }

    // 如果当前没有进行中的编译流程，直接返回，避免初始化时误报“编译已取消”
    const isBuilding = this.workflowService.currentState === ProcessState.BUILDING;
    const hasActiveProcess = !!this.buildSubscription || !!this.streamId;

    if (!isBuilding && !hasActiveProcess) {
      console.log('没有进行中的编译，忽略取消请求');

      return;
    }

    const execution = this.activeExecutionConfig;

    const privateExecution = !!execution?.execution?.logicalProjectPath
      && execution.currentProjectPath !== execution.execution.logicalProjectPath && this.isolatedBuilds();

    if (execution?.execution && !this.activeCloudRequestId) {
      if (execution.execution.buildRequestId !== this.activeBuildRequestId) return;

      try {
        // The exact native execution chooses the terminal result. Keep the
        // original stream and log open when Stop did not win that result.
        const outcome = window['builder'].cancelBuildExecution(execution);

        const matching = outcome?.version === 1 && outcome.id === execution.execution.id
          && outcome.buildRequestId === execution.execution.buildRequestId && outcome.inputDigest === execution.execution.inputDigest;

        if (!matching || outcome.status !== 'cancelled') {
          if (privateExecution && (!matching || !['completed', 'failed'].includes(outcome.status))) this.detachUnconfirmedBuild();

          return;
        }
      } catch (error) {
        console.warn('Could not confirm build cancellation; continuing to observe the original execution:', error);

        if (privateExecution) this.detachUnconfirmedBuild();

        return;
      }
    }
    
    console.log('开始取消编译流程...');

    if (hasActiveProcess || this.activeCloudRequestId) {
      this.activeBuildLog?.markIncomplete('Build was cancelled while output was streaming; the process tail may not have been captured.');
    }
    
    // 立即设置取消标志，防止任何后续处理
    this.cancelled = true;

    this.buildCancellation?.abort();

    // 取消远程请求后仍等待主进程完成撤销，避免下一轮编译与旧任务发布产物发生竞争。
    if (this.activeCloudRequestId && window['cloudBuild']?.cancel) {
      const requestId = this.activeCloudRequestId;

      this.cloudCancelPromise = Promise.resolve().then(() => window['cloudBuild'].cancel({ requestId })).catch(() => undefined);
    }

    this.clearProgressTimer(); // 清理定时器
    
    // 计算已经花费的时间
    const buildEndTime = Date.now();
    const buildDuration = this.buildStartTime > 0 ? ((buildEndTime - this.buildStartTime) / 1000).toFixed(2) : '0.00';

    const subscription = this.buildSubscription;
    const streamId = this.streamId;
    const released = !privateExecution && streamId ? this.simulationProcessReleased : undefined;

    // Shared simulator builds must keep the workspace until Main confirms
    // termination or reports ownership release on the original command.
    const unsubscribe = () => {
      try {
        subscription?.unsubscribe();
      } catch (error) {
        console.error('取消订阅失败:', error);
      }
    };

    if (!released) unsubscribe();

    if (streamId) {
      const stop = this.cmdService.kill(streamId, privateExecution ? 3000 : undefined, !!released)
        .catch(error => {
          console.warn('Compiler termination remains unconfirmed:', error);

          return false;
        });

      this.localStopPending = Promise.all([this.localStopPending, stop.then(async stopped => {
        if (!released) return;

        if (!stopped) await released;
        unsubscribe();
      })]);
    }

    // 立即更新 UI 状态
    this.updateCancelledNotice(buildDuration);

    // The build scope finishes workflow after pending preparation has settled.
    
    // 处理尚未结束的编译
    if (this.buildPromiseReject) {
      console.log('执行 Promise reject');

      const rejectFunc = this.buildPromiseReject;

      this.buildPromiseReject = null; // 先清空，避免重复调用
      this.buildSubscription = null; // 同时清空订阅引用
      
      // 使用 setTimeout 确保同步操作完成后再 reject
      setTimeout(() => {
        rejectFunc(buildCancelledResult(this.t('CANCELLED_WITH_TIME', { seconds: buildDuration })));
      }, 0);
    } else {
      console.log('Promise 已完成，仅清理资源');

      this.buildSubscription = null;
    }

    // 确保最终状态显示正确（防止异步回调覆盖）
    this.ensureCancelState(buildDuration);
    console.log('取消编译流程完成');
  }

  // /**
  //  * 获取输出文件路径
  //  * @returns 编译生成的输出文件完整路径
  //  */
  // getOutputFilePath(): string {
  //   return this.outputFilePath;
  // }
}
