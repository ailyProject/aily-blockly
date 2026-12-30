import { readBoardSimulationCapabilities } from '../../../integrations/simulator/board-capability-check';
import type { SceneEditorDocumentV2 } from '@aily-project/scene-model';
import { Inject, Injectable } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';
import { NzMessageService } from 'ng-zorro-antd/message';
import { Subscription } from 'rxjs';

import { isCmdTerminalOutput,
  CmdOutput,
  CmdService,
  CrossPlatformCmdService,
  ElectronService,
  LogService,
  PlatformService,
} from '@core/platform/public-api';
import { ProjectService, coderSourceDirectory, CODER_BOARD_REQUIRED_MESSAGE, type PlatformDependencyFailure } from '@domain/project/public-api';
import { NpmService } from '@domain/dependencies/public-api';
import { ConfigService } from '@core/preferences/public-api';
import { MetricsService } from '@core/metrics/public-api';
import { CompileValidationService } from './compile-validation.service';
import { CoderBuildInfoService } from './coder-build-info.service';
import { persistBuildResult } from './build-result-snapshot';
import { capturedBuildInput, type BuildInput, type BuildProvenance } from './build-input';
import { createProjectBuildLog, type ProjectBuildLog, type ProjectBuildLogReference } from './project-build-log';
import { buildCancelledResult } from './build-cancellation';
import { writeBuildRequest, buildSourceStale, captureBuildRequestGuard, captureUploadInputGuard } from '../../../utils/build-request.utils';
import { captureBuildSource } from '../../../utils/build-publication.utils';
import { createSimulatorSceneGpioBuildMetadata } from '../../../integrations/simulator/simulator-scene-gpio-build-metadata';
import type { CloudBoardProfile } from '../../../utils/cloud-build-settings.utils';
import { canRetryCloudBuildLocally, isUnsupportedCloudBuild, runCloudBuildWithProgress, cloudBuildProgressPresentation, type BuildLocalFallbackControl, CLOUD_BUILD_LOCAL_REQUESTED } from '../../../utils/cloud-build-progress.utils';
import { withLocalBuildSwitch, CLOUD_BUILD_CLOUD_REQUESTED } from '../../../utils/local-build-switch.utils';
import { createCloudBuildLocalRetry } from '../../../utils/cloud-build-local-retry.utils';

import {
  BUILD_APPLICATION_PORT,
  type BuildActionState,
  type BuildApplicationPort,
} from './ports/build-application.port';

import {
  AilyBuilderOutputLine,
  AilyBuilderOutputLineBuffer,
  AilyBuilderProgressEvent,
  isAilyBuilderProgressLine,
  parseAilyBuilderProgressLine,
  parseLegacyAilyBuilderProgressLine,
} from '../../../utils/aily-builder-progress.utils';

import {
  appendProjectLog,
  ProjectLogLevel,
} from '../../../utils/project-log.utils';

export interface DiskCompileOptions {
  preprocessOnly?: boolean;
  projectPath?: string;
  code?: string;
  recordProjectDelivery?: boolean;
  /** Original provider request; only its captured stream may be cancelled. */
  requestId?: string;
  signal?: AbortSignal;
  graphSemanticRevision?: string;
  sceneDocument?: SceneEditorDocumentV2;
  backend?: 'local';
  localFallback?: BuildLocalFallbackControl;
}

interface DiskCompileResult {
  success: boolean;
  result: BuildActionState & { fullStdErr?: string; buildLog?: ProjectBuildLogReference; buildOutcome?: string; buildInput?: BuildInput; buildProvenance?: BuildProvenance; code?: string;
    details?: { dependencyFailure?: PlatformDependencyFailure } };
}

interface DiskCompileProgressState {
  percent: number;
  text: string;
  hasStructuredProgress: boolean;
}

interface OneShotCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  combined: string;
  signal: string | null;
}

/** 保存本次 Coder 构建的后端及固定配置身份；用户修改设置后拒绝发布旧结果。 */
interface DiskCompileContext {
  cloud: boolean;
  executedBackend?: BuildProvenance['backend'];
  previousBackend?: BuildProvenance['backend'];
  sourceSha256?: string;
  assertCloudFailureSource?: () => Promise<void>;
  retryLocally?: () => void;

  settingsKey?: string;
  settings?: ReturnType<ConfigService['getCloudBuildSettings']>;
  backendOperation?: ReturnType<ProjectService['beginBuildBackendOperation']>;
}

@Injectable({ providedIn: 'root' })

export class CompileService {
  private activeBuildLog?: ProjectBuildLog;
  private activeExecutionConfig?: any;
  private buildAttempt = 0;
  private cancelled = false;
  private dependencyWait?: AbortController;
  private activeSub: Subscription | null = null;
  private activeStreamId: string | null = null;

  private activeCommandCancel: (() => void) | null = null;

  // 云请求独立于本地子进程；取消时等待主进程撤销远程任务后再释放构建锁。
  private activeCloudRequestId: string | null = null;
  private stopPending: Promise<unknown> = Promise.resolve();
  private activeRequestId: string | null = null;
  private scopedStopStarted = false;
  private localSwitchAction?: () => void;
  private localSwitchPending: Promise<unknown> = Promise.resolve();

  constructor(
    private projectService: ProjectService,
    private cmdService: CmdService,
    private crossPlatformCmdService: CrossPlatformCmdService,
    private electronService: ElectronService,
    @Inject(BUILD_APPLICATION_PORT)
    private application: BuildApplicationPort,
    private platformService: PlatformService,
    private configService: ConfigService,
    private message: NzMessageService,
    private compileValidationService: CompileValidationService,
    private logService: LogService,
    private translate: TranslateService,
    private coderBuildInfo: CoderBuildInfoService,
    private npmService: NpmService,
    private metrics: MetricsService,
  ) { }

  cancel(requestId?: string): void {
    if (requestId !== undefined && requestId !== this.activeRequestId) return;

    if (this.activeStreamId || this.activeCloudRequestId) {
      this.activeBuildLog?.markIncomplete('Build was cancelled while output was streaming; the process tail may not have been captured.');
    }

    this.cancelled = true;
    this.dependencyWait?.abort(Object.assign(new Error(this.t('CANCELLED_TITLE')), { code: 'BUILD_CANCELLED' }));
    if (this.activeExecutionConfig?.execution) {
      try { window['builder'].cancelBuildExecution(this.activeExecutionConfig); }
      catch (error) { console.warn('Could not persist build cancellation; stopping the registered process tree:', error); }
    }

    const streamId = this.activeStreamId;

    if (this.activeRequestId) {
      // A provider cancellation is not a UI-only unsubscribe. Keep the original
      // operation and build slot until Main confirms the physical process tree.
      if (streamId && !this.scopedStopStarted) {
        this.scopedStopStarted = true;

        this.stopPending = this.cmdService.kill(streamId).then(stopped => {
          if (stopped !== true) return new Promise<never>(() => {});

          this.activeCommandCancel?.();
        }, error => {
          console.warn('Scoped compiler termination remains unconfirmed:', error);

          return new Promise<never>(() => {});
        });
      }

      return;
    }

    if (streamId) {
      this.stopPending = this.cmdService.kill(streamId).catch((error) => {
        console.warn('Failed to stop the active build process:', error);
      });

      this.activeStreamId = null;
    }

    // Resolve the current command immediately as cancelled. Merely
    // unsubscribing leaves runCompileFromDisk awaiting a Promise forever.
    this.activeCommandCancel?.();

    const cloudRequestId = this.activeCloudRequestId;

    if (cloudRequestId) {
      this.stopPending = Promise.all([this.stopPending, Promise.resolve().then(() => window['cloudBuild'].cancel({ requestId: cloudRequestId }))]).catch(() => {
        // 主进程负责重试远程取消并使该请求失效，界面无需重复提交取消请求。
      });
    }
  }

  isWaitingForDependencies(): boolean {
    return !!this.dependencyWait && !this.dependencyWait.signal.aborted;
  }

  async runCompileFromDisk(options: DiskCompileOptions = {}): Promise<DiskCompileResult> {
    options.signal?.throwIfAborted();

    if (options.requestId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(options.requestId)) {
      throw new Error('Invalid scoped Coder build request.');
    }

    return this.compileAttemptWithBackend(options);
  }

  runLocalCompileFromDisk(projectPath: string): Promise<DiskCompileResult> {
    return this.compileAttemptWithBackend({ projectPath }, true);
  }

  private async compileAttemptWithBackend(options: DiskCompileOptions, retryLocally = false): Promise<DiskCompileResult> {
    options = { ...options, requestId: options.requestId ?? crypto.randomUUID() };
    const root = (options.projectPath || this.projectService.currentProjectPath || '').trim();
    const explicitLocal = options.backend === 'local';
    const prepareLocal = retryLocally || explicitLocal;
    const context: DiskCompileContext = {
      cloud: !explicitLocal && this.configService.getCompileBackend() === 'cloud' && this.projectService.isCloudBuild(root),
      settingsKey: this.configService.getCompileSettingsKey(),
    };

    if (context.cloud) context.settings = { ...this.configService.getCloudBuildSettings() };

    if (!root) {
      this.message.warning('No project is currently open.');

      return {
        success: false,
        result: { state: 'warn', text: 'No project is currently open; build cannot start.', buildOutcome: 'not-started' },
      };
    }

    const coder = this.configService.isCoderProduct() && this.projectService.isAilyCodeProject(root);
    if (coder && !await this.projectService.ensureCoderBoardSelected(root)) {
      return { success: false, result: { state: 'warn', text: CODER_BOARD_REQUIRED_MESSAGE, buildOutcome: 'not-started' } };
    }

    const dependencySession = this.projectService.getProjectDependencySession(root);
    const { projectPath, projectSessionId } = dependencySession;
    const projectCurrent = this.projectService.captureCurrentProjectGuard();
    const explicitCoderBuild = coder && !options.preprocessOnly && !options.graphSemanticRevision && !options.recordProjectDelivery;
    const dependencyContextCurrent = () => projectCurrent() && context.settingsKey === this.configService.getCompileSettingsKey();
    if (!context.cloud && !prepareLocal) {
      const status = explicitCoderBuild ? this.projectService.getProjectDependencyStatus(root) : undefined;
      if (status === 'idle' || status === 'installing') {
        // Local dependencies may acquire the installation workflow, so wait before starting the compiler.
        try {
          const blocked = await this.waitForDependencies(dependencyContextCurrent, async signal => {
            this.application.updateNotice({ title: this.t('PREPARING_TITLE'),
              text: this.translate.instant('CLOUD_BUILD.PREPARING_LOCAL'), state: 'doing',
              showProgress: false, setTimeout: 0, stop: () => this.cancel() });
            await this.npmService.prepareCoderBuildDependencies(root, dependencySession, signal);
            signal.throwIfAborted();
            return this.checkCompileDependencies(root, false);
          }, options.signal);
          if (blocked) return blocked;
        } catch (error) {
          const { code, message } = error as { code?: string; message?: string };
          const text = message || String(error);
          if (code === 'BUILD_CANCELLED') return { success: false, result: buildCancelledResult(text) };
          this.message.warning(text);
          return { success: false, result: { state: 'warn', text, code, buildOutcome: 'not-started' } };
        }
      } else {
        const blocked = await this.checkCompileDependencies(root, false);
        if (blocked) return blocked;
      }
    }

    options.signal?.throwIfAborted();

    if (!this.application.startBuild()) {
      const state = this.application.currentProcessState;
      let msg = 'System is busy';

      if (state === 'BUILDING') {
        msg = 'Build is already running';
      } else if (state === 'UPLOADING') {
        msg = 'Upload is already running';
      } else if (state === 'INSTALLING') {
        msg = 'Dependency installation is already running';
      }

      this.message.warning(`${msg}; please try again later.`);

      return { success: false, result: { state: 'warn', text: msg, buildOutcome: 'not-started' } };
    }

    const attempt = this.buildAttempt = (this.buildAttempt || 0) + 1;
    const attemptStartedAt = Date.now();
    let settled!: () => void;
    const cleanup = new Promise<void>(resolve => { settled = resolve; });

    context.retryLocally = createCloudBuildLocalRetry({
      settled: cleanup,
      isCurrent: () => this.buildAttempt === attempt && projectCurrent()
        && this.configService.getCompileSettingsKey() === context.settingsKey,
      canStart: () => ['IDLE', 'ERROR'].includes(this.application.currentProcessState),
      retry: async () => {
        const outcome = await this.compileAttemptWithBackend({ ...options, projectPath: root, requestId: undefined, localFallback: undefined }, true);

        if (!options.preprocessOnly) persistBuildResult(root, outcome.success, outcome.result, undefined, undefined, 'manual');

        return outcome;
      },
    });

    if (!options.preprocessOnly) this.metrics.record('compile_attempted');

    this.cancelled = false;
    this.activeExecutionConfig = undefined;
    this.stopPending = Promise.resolve();
    this.activeRequestId = options.signal ? options.requestId! : null;
    this.scopedStopStarted = false;

    const cancelOriginal = () => this.cancel(options.requestId);

    options.signal?.addEventListener('abort', cancelOriginal, { once: true });

    if (options.signal?.aborted) cancelOriginal();

    this.localSwitchAction = undefined;
    this.localSwitchPending = Promise.resolve();

    this.application.updateNotice({ title: this.t('PREPARING_TITLE'), text: this.t('DEPENDENCY_ANALYSIS_RUNNING'),
      state: 'doing', progress: 0, setTimeout: 0, stop: () => this.cancel() });

    const capture = await createProjectBuildLog(root, options.requestId);

    this.activeBuildLog = capture;

    try {
    const execution = await capture.run(async () => {
    try {
      if (this.cancelled) throw new Error(this.t('CANCELLED_TITLE'));
      if (!projectCurrent() || ((explicitCoderBuild || explicitLocal) && !dependencyContextCurrent())) {
        throw Object.assign(buildSourceStale('project', 'Build project or settings changed before compilation.'), { buildOutcome: 'not-started' });
      }
      context.backendOperation = this.projectService.beginBuildBackendOperation(root);

      const fallback = options.localFallback?.local;

      if (fallback) {
        if (!context.cloud || context.backendOperation.isNested || options.preprocessOnly || options.graphSemanticRevision || options.recordProjectDelivery) {
          throw Object.assign(new Error('The local fallback no longer belongs to an active cloud compile.'),
            { code: 'BUILD_FALLBACK_UNAVAILABLE', buildOutcome: 'not-started' });
        }

        await fallback.assertCurrent();
        capture.append(`AI requested local compilation after cloud build ${fallback.fromRequestId}.\n`);
        await this.switchCloudCompileToLocal(root, context);
        await fallback.assertCurrent();
      } else if (explicitLocal) {
        if (context.backendOperation.isNested) {
          throw Object.assign(new Error('A build already owns the project backend.'), { code: 'BUILD_BACKEND_UNAVAILABLE', buildOutcome: 'not-started' });
        }
        capture.append('Explicit local build backend requested.\n');
        await this.switchCloudCompileToLocal(root, context, options.preprocessOnly === true);
        if (!dependencyContextCurrent()) {
          throw Object.assign(buildSourceStale('project', 'Build project or settings changed during local preparation.'), { buildOutcome: 'not-started' });
        }
      } else if (retryLocally) {
        await this.switchCloudCompileToLocal(root, context);
      }

      if (context.cloud && !context.backendOperation.isNested && !options.preprocessOnly && !options.graphSemanticRevision
        && !options.recordProjectDelivery && options.localFallback?.recordCloudFailure) {
        try {
          const boardModule = await this.resolveBoardModule(root);

          if (!boardModule) throw new Error('The Coder board is unavailable.');

          const boardFiles = ['package.json', 'board.json'].map(name =>
            this.electronService.pathJoin(root, 'node_modules', boardModule, name));

          const assertBoard = captureBuildRequestGuard(() => boardFiles.map(file => window['fs'].readFileSync(file, 'utf8')));
          const codeHash = await this.coderBuildInfo.calculateCodeHash(root);

          context.assertCloudFailureSource = async () => {
            const current = () => projectCurrent() && this.configService.getCompileBackend() === 'cloud'
              && context.settingsKey === this.configService.getCompileSettingsKey();

            if (!current()) throw buildSourceStale('project', 'The project or compile settings changed after the cloud failure.');

            if (await this.coderBuildInfo.calculateCodeHash(root) !== codeHash || !current()) {
              throw buildSourceStale('inputs', 'The Coder source changed after the cloud failure.');
            }

            assertBoard();
          };
        } catch { /* Failure to capture an exact source only withholds the fallback offer. */ }
      }
      if (!fallback && !prepareLocal && this.configService.getCompileBackend() === 'cloud') {
        let recheckFailedPreparation = !!context.assertCloudFailureSource;
        if (context.cloud && explicitCoderBuild) {
          await this.waitForDependencies(dependencyContextCurrent, async signal => {
            const status = this.projectService.getProjectDependencyStatus(root);
            capture.append(`Coder cloud dependency session: ${projectSessionId}, status before preparation: ${status}.\n`);
            if (status === 'idle' || status === 'installing') {
              // A target error discovered by this preparation belongs to the current compile's retry action.
              recheckFailedPreparation = true;
              this.application.updateNotice({ title: this.t('PREPARING_TITLE'),
                text: this.translate.instant('CLOUD_BUILD.STAGES.PREPARING'),
                state: 'doing', progress: 0, setTimeout: 0, stop: () => this.cancel() });
            }
            await this.npmService.prepareCoderBuildDependencies(root, dependencySession, signal);
            capture.append(`Coder cloud dependency status after preparation: ${this.projectService.getProjectDependencyStatus(root)}.\n`);
          });
        }
        await this.npmService.prepareCompileBackend(root, () => this.cancelled, recheckFailedPreparation);
        if (this.cancelled) throw new Error(this.t('CANCELLED_TITLE'));

        if (context.settingsKey !== this.configService.getCompileSettingsKey() || root !== this.projectService.currentProjectPath) {
          throw new Error('BUILD_SOURCE_STALE: Build settings or the active project changed.');
        }

        context.cloud = this.projectService.isCloudBuild(root);

        if (context.cloud) context.settings = { ...this.configService.getCloudBuildSettings() };
      }

      if (context.cloud && ((options.recordProjectDelivery !== undefined && options.recordProjectDelivery !== false)
        || (options.graphSemanticRevision !== undefined && options.graphSemanticRevision !== ''))) {
        return { success: false, result: { state: 'error', text: 'PROTOCOL_UNSUPPORTED: Cloud compilation does not support simulator or delivery builds.' } };
      }

      if (context.cloud || prepareLocal || fallback) {
        const blocked = await this.checkCompileDependencies(root, context.cloud);
        if (this.cancelled) throw new Error(this.t('CANCELLED_TITLE'));
        if (context.cloud && (!projectCurrent() || context.settingsKey !== this.configService.getCompileSettingsKey())) {
          throw Object.assign(buildSourceStale('project', 'Build project or settings changed during cloud dependency validation.'),
            { buildOutcome: 'not-started' });
        }
        if (blocked) return blocked;
      }

      // Keep the root captured at submission, even if the UI switches projects.
      return await this.runCompile(root, options, context, { projectPath, projectSessionId });
    } catch (error: any) {
      const unsupported = !this.cancelled && context.cloud && isUnsupportedCloudBuild(error);
      const detail = error?.fullStdErr || error?.message || String(error);

      const text = this.cancelled ? this.t('CANCELLED_TITLE') : unsupported
        ? this.translate.instant('PROJECT.CLOUD_TARGET_UNAVAILABLE') : error?.message || String(error);

      if (this.cancelled && !options.preprocessOnly) {
        await Promise.all([this.stopPending, this.localSwitchPending]);
        await this.coderBuildInfo.saveBuildInfo(root, '', 'cancelled', (Date.now() - attemptStartedAt) / 1000);
      }

      this.application.finishBuild(false, text);

      if (this.cancelled) this.updateCancelledNotice(text);
      else this.handleFailNotice(root, this.t('FAILED_TITLE'), text, detail, context.cloud ? context.retryLocally : undefined);

      if (!this.cancelled && context.cloud && context.assertCloudFailureSource) {
        options.localFallback?.recordCloudFailure?.(error, context.assertCloudFailureSource);
      }

      return { success: false, result: this.cancelled ? buildCancelledResult(text) : { state: 'error', text,
        ...(unsupported ? { fullStdErr: detail } : {}),
        ...(typeof error?.code === 'string' ? { code: error.code } : {}),
        ...(error?.details?.dependencyFailure ? { details: { dependencyFailure: error.details.dependencyFailure } } : {}),
        ...(error?.buildOutcome ? { buildOutcome: error.buildOutcome } : explicitLocal ? { buildOutcome: 'not-started' } : {}) } };
    } finally {
      options.signal?.removeEventListener('abort', cancelOriginal);

      this.activeRequestId = null;

      if (this.application.currentProcessState === 'BUILDING') this.application.finishBuild(false, 'Build preparation failed');

      context.backendOperation?.release();
      settled();
    }
    });

    const buildInput = capturedBuildInput(this.activeExecutionConfig?.execution, execution.buildLog.requestId);
    const buildProvenance: BuildProvenance | undefined = context.executedBackend
      && execution.result.buildOutcome !== 'not-started'
      ? { version: 1, buildRequestId: execution.buildLog.requestId, backend: context.executedBackend,
        ...(context.previousBackend && context.previousBackend !== context.executedBackend
          ? { backendSwitch: { from: context.previousBackend, to: context.executedBackend } } : {}),
        ...(context.sourceSha256 ? { sourceSha256: context.sourceSha256 } : {}) }
      : undefined;
    return { ...execution, ...(buildInput ? { buildInput } : {}),
      result: { ...execution.result, buildLog: execution.buildLog, ...(buildInput ? { buildInput } : {}),
        ...(buildProvenance ? { buildProvenance } : {}) } };
    } finally { if (this.activeBuildLog === capture) this.activeBuildLog = undefined; }
  }

  private async waitForDependencies<T>(isCurrent: () => boolean, work: (signal: AbortSignal) => Promise<T>,
    requestSignal?: AbortSignal): Promise<T> {
    if (this.dependencyWait) throw new Error('A build is already waiting for dependency preparation.');
    const wait = new AbortController();
    this.dependencyWait = wait;
    const signal = requestSignal ? AbortSignal.any([wait.signal, requestSignal]) : wait.signal;
    const abortIfSuperseded = () => {
      if (!isCurrent()) wait.abort(Object.assign(buildSourceStale('project', 'Build project or settings changed during dependency preparation.'),
        { buildOutcome: 'not-started' }));
    };
    const settings = this.configService.configReloaded$?.subscribe(abortIfSuperseded);
    try {
      abortIfSuperseded();
      signal.throwIfAborted();
      const result = await work(signal);
      abortIfSuperseded();
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if ((error as { code?: string })?.code === 'PROJECT_DEPENDENCY_CANCELLED') {
        throw Object.assign(new Error((error as Error).message), { code: 'PROJECT_DEPENDENCY_CANCELLED', buildOutcome: 'not-started' });
      }
      throw error;
    } finally {
      settings?.unsubscribe();
      this.dependencyWait = undefined;
    }
  }

  private async switchCloudCompileToLocal(root: string, context: DiskCompileContext, preserveCloudArtifact = false): Promise<void> {
    if (this.cancelled) throw new Error('Build cancelled.');

    if (root !== this.projectService.currentProjectPath || context.settingsKey !== this.configService.getCompileSettingsKey()) {
      throw new Error('BUILD_SOURCE_STALE: Cloud build settings or the active project changed; build again.');
    }

    context.backendOperation!.useLocal();

    context.cloud = false;

    this.application.updateNotice({ title: this.t('PREPARING_TITLE'),
      text: this.translate.instant('CLOUD_BUILD.PREPARING_LOCAL'), state: 'doing', progress: 0,
      setTimeout: 0, stop: () => this.cancel() });
    await this.npmService.prepareLocalCompileBackend(root, () => this.cancelled, () => this.cancel(), { preserveCloudArtifact });
  }

  private async checkCompileDependencies(root: string, cloud = false) {
    const dependencyBlock = this.projectService.getProjectDependencyBlockMessage(root);

    if (dependencyBlock) {
      this.message.warning(dependencyBlock);
      const dependencyFailure = this.projectService.getProjectPlatformDependencyFailure(root);
      return { success: false, result: { state: 'warn', text: dependencyBlock, buildOutcome: 'not-started',
        ...(dependencyFailure ? { code: 'CODER_PLATFORM_DEPENDENCY_FAILED', details: { dependencyFailure } } : {}) } };
    }

    try {
      if (!cloud) await this.npmService.ensureLocalCompilerDependencies(root);

      if (this.configService.isCoderProduct()) {
        await this.npmService.assertCoderDependenciesReady(root, cloud ? 'cloud-build' : 'build');
      }
    } catch (error) {
      if (cloud && canRetryCloudBuildLocally(error)) throw error;

      const text = error instanceof Error ? error.message : String(error);
      const { code, fullStdErr, details } = (error ?? {}) as NonNullable<DiskCompileResult['result']>;
      if (code || fullStdErr) this.activeBuildLog?.append(`Dependency validation: ${code ?? 'failed'} ${fullStdErr ?? text}\n`);
      this.message.warning(text);
      return { success: false, result: { state: 'warn', text, buildOutcome: 'not-started',
        ...(code ? { code } : {}), ...(fullStdErr ? { fullStdErr } : {}),
        ...(details?.dependencyFailure ? { details: { dependencyFailure: details.dependencyFailure } } : {}) } };
    }

    return undefined;
  }
  private async runCompile(root: string, options: DiskCompileOptions, context: DiskCompileContext,
    projectScope: Pick<ReturnType<ProjectService['getProjectDependencySession']>, 'projectPath' | 'projectSessionId'>,
  ): Promise<DiskCompileResult> {
    const packagePath = this.electronService.pathJoin(root, 'package.json');
    const isAilyCodeProject = this.projectService.isAilyCodeProject(root);

    const bufferIsSaved = isAilyCodeProject && !options.preprocessOnly
      ? this.application.captureCoderBuildBuffer?.(root) : undefined;

    const source = this.readCompileSource(root, packagePath, isAilyCodeProject, options.code);

    if (source.success === false) {
      this.handleFailNotice(root, this.t('FAILED_TITLE'), source.error, source.error, context.cloud ? context.retryLocally : undefined);
      this.application.finishBuild(false, source.error);

      return { success: false, result: { state: 'error', text: source.error } };
    }

    const started = Date.now();
    let compiledHash: string | undefined;
    let buildStatus: 'success' | 'failed' = 'failed';
    let finishReason: string | undefined;
    const boundToActiveSettings = context.cloud || options.localFallback?.local !== undefined || options.backend === 'local';

    try {
      const assertBufferCurrent = async () => {
        if (bufferIsSaved && !await bufferIsSaved().catch(() => false) && !this.cancelled) {
          throw buildSourceStale('inputs', 'The Coder editor changed during compilation or could not be checked. Save and build again.');
        }
      };

      const assertCloudContext = () => {
        if (!boundToActiveSettings) return;
        if (this.configService.getCompileSettingsKey() !== context.settingsKey
          || this.projectService.currentProjectPath !== root) {
          throw buildSourceStale('settings', 'Build settings or the active project changed; build again.');
        }
      };

      assertCloudContext();
      if (!context.cloud && !(options.backend === 'local' && options.preprocessOnly)) {
        await window['cloudBuild']?.invalidate?.({ projectPath: root });
      }
      // Ignore only publisher-owned result metadata, which updateCodeHash writes.
      const assertManifest = captureBuildRequestGuard(() => {
        const { codeHash: _hash, buildInfo: _info, ...manifest } = JSON.parse(window['fs'].readFileSync(packagePath, 'utf8'));

        return manifest;
      });

      const boardModule = await this.resolveBoardModule(root);

      assertManifest();
      assertCloudContext();

      if (!boardModule) {
        finishReason = 'Missing board module';

        const text = isAilyCodeProject ? '请先在顶部选择开发板，再编译或上传 Arduino 工程。' : 'Cannot resolve board module from the active project.';

        this.handleFailNotice(root, this.t('FAILED_TITLE'), text, text, context.cloud ? context.retryLocally : undefined);

        return { success: false, result: { state: 'error', text } };
      }

      if (!options.preprocessOnly) {
        await this.projectService.requireBoardBuildAccess(root, () => root === this.projectService.currentProjectPath, boardModule);
        assertManifest(); assertCloudContext();
      }
      const boardName = boardModule.replace('@aily-project/board-', '').replace('@aily-project/coder-', '');
      const action = options.preprocessOnly ? 'analysis' : 'compile';
      let cloudProfile: CloudBoardProfile | undefined;

      // 云模式按目标能力准备源码和元数据，不检查或安装本机编译器路径。
      if (context.cloud) {
        await this.npmService.ensureCloudLibrarySources(root);
        assertManifest(); assertCloudContext();

        cloudProfile = await this.projectService.getCloudBoardProfile({ refresh: true, compileAction: action });

        assertManifest(); assertCloudContext();

        if (context.cloud && cloudProfile?.boardModule !== boardModule) throw new Error('BUILD_SOURCE_STALE: The selected cloud board changed.');

        if (context.cloud && cloudProfile?.capabilities?.[action] !== true) {
          if (options.preprocessOnly) throw new Error('当前云编译节点不支持预处理/代码分析，请选择支持 analysis 的节点。');

          throw Object.assign(new Error('This cloud target does not support compilation.'), { code: 'CLOUD_COMPILE_UNSUPPORTED' });
        }
      }

      let ailyBuilderPath = context.cloud ? undefined : window['path'].getAilyBuilderPath();
      let ailyChildPath = context.cloud ? undefined : window['path'].getAilyChildPath();

      if (!context.cloud && (!ailyBuilderPath || !ailyChildPath)) {
        finishReason = 'Missing builder paths';

        const text = 'aily-builder path is unavailable.';

        this.handleFailNotice(root, this.t('FAILED_TITLE'), text, text, context.cloud ? context.retryLocally : undefined);

        return { success: false, result: { state: 'error', text } };
      }

      const buildTitle = this.buildNoticeTitle(boardName);
      const preparingText = this.t('DEPENDENCY_ANALYSIS_RUNNING');

      this.application.updateNotice({
        title: this.t('PREPARING_TITLE'),
        text: preparingText,
        state: 'doing',
        progress: 0,
        setTimeout: 0,
        stop: () => this.cancel(),
      });

      this.publishBuildLog(root, preparingText, 'stdout', 'doing', buildTitle);

      await this.projectService.ensureCustomPartitionFile(root, () => {
        assertManifest(); assertCloudContext();

        if (this.cancelled) throw new Error('Build cancelled before partition preparation.');
      });

      if (isAilyCodeProject) compiledHash = await this.coderBuildInfo.updateCodeHash(root);

      assertManifest(); assertCloudContext();

      const buildConfig = this.createBuildConfig(root, boardModule, source.code, isAilyCodeProject, context, options);

      const configurationBoard = options.sceneDocument?.extensions?.['simulationConfigurationBoard'];
      if (options.graphSemanticRevision) {
        const check = await readBoardSimulationCapabilities(this.projectService, configurationBoard, { code: source.code });
        this.activeBuildLog?.append(check.message + '\n');
        this.publishBuildLog(root, check.message, 'stdout', 'doing', buildTitle);
        if (check.status === 'unsupported') throw Object.assign(new Error(check.message), { code: 'SIMULATION_CONFIGURATION_UNSUPPORTED' });
        if (check.wifi?.status === 'unsupported') Object.assign(buildConfig, { simulationWifiRestriction: check.wifi.message });
        if (Object.keys(check.overrides).length) Object.assign(buildConfig, { simulationOverrides: check.overrides });
      }

      if (options.graphSemanticRevision) Object.assign(buildConfig, {
        graphSemanticRevision: options.graphSemanticRevision,
        sourceDocumentSchemaVersion: 2,
        ...await this.writeSceneGpioMetadata(root, source.code, options),
      });

      const sourceCapture = captureBuildSource(buildConfig);
      const sourceHash = (sourceCapture as { sourceSha256?: unknown } | undefined)?.sourceSha256;
      if (typeof sourceHash === 'string' && /^[a-f0-9]{64}$/.test(sourceHash)) context.sourceSha256 = sourceHash;
      assertManifest();
      assertCloudContext();

      if (this.cancelled) throw new Error('Build cancelled before launch.');

      let allowCloudSwitch = context.cloud;

      const localSwitch = {
        boardName,
        isCurrent: () => {
          try { assertCloudContext(); assertManifest(); return !this.cancelled && this.configService.getCompileBackend() === 'cloud'; }

          catch { return false; }
        },
      };

      // Every attempt retains the original caller, source capture and workflow lock.
      while (true) {
        try {
          // 云端分析/编译和本地执行共用源码捕获，后续由主进程校验并保存可烧录产物。
          if (context.cloud) {
            let result: any;

            try {
              await assertBufferCurrent();
              assertCloudContext(); assertManifest();

              if (this.cancelled) throw new Error('Build cancelled before launch.');
              context.executedBackend = 'cloud';
              result = await this.runCloudCompile(root, { ...buildConfig, sourceCapture }, context.settings!,
                cloudProfile!, action, boardName, context.settingsKey);
            } catch (error) {
              if (error?.code !== CLOUD_BUILD_LOCAL_REQUESTED) throw error;

              assertCloudContext(); assertManifest();
              context.previousBackend = context.executedBackend;
              context.executedBackend = undefined;
              await this.switchCloudCompileToLocal(root, context);
              assertCloudContext(); assertManifest();

              ailyBuilderPath = window['path'].getAilyBuilderPath();
              ailyChildPath = window['path'].getAilyChildPath();

              if (!ailyBuilderPath || !ailyChildPath) throw new Error('aily-builder path is unavailable.');

              buildConfig.ailyBuilderPath = ailyBuilderPath;
            }

            if (result) {
              await assertBufferCurrent();
              assertCloudContext(); assertManifest();

              if (this.cancelled) throw new Error('Cloud build cancelled.');
              if (result?.success !== true) throw new Error(result?.text || 'Cloud compilation failed.');

              buildStatus = 'success';

              if (!options.preprocessOnly) {
                this.metrics.record('build_succeeded');
                this.compileValidationService.triggerAfterSuccessfulCompile();
              }

              const seconds = ((Date.now() - started) / 1000).toFixed(2);

              const completeText = options.preprocessOnly ? '云端预处理完成'
                : result.reused === true ? this.translate.instant('CLOUD_BUILD.REUSED_RESULT', { seconds })
                : this.translate.instant('CLOUD_BUILD.COMPLETE_WITH_TIME', { seconds });

              this.application.updateNotice({ title: this.t('COMPLETE_TITLE'), text: completeText, state: 'done', setTimeout: 600000 });
              this.publishBuildLog(root, completeText, 'stdout', 'done', this.t('COMPLETE_TITLE'));

              return { success: true, result: { state: 'done', text: completeText } };
            }
          }

          const isolated = !isAilyCodeProject && window['builder']?.isolatedBuildExecutionVersion === 1;

          const executionConfig = isolated ? await window['builder'].prepareBuildExecution({ ...buildConfig, buildRequestId: options.requestId,
            executionRetryOf: this.activeExecutionConfig?.execution?.id },
            undefined, options.preprocessOnly ? 'preprocess' : 'compile') : {
              ...buildConfig, sourceCapture,
              ...(isAilyCodeProject && !options.preprocessOnly ? { buildRequestId: options.requestId } : {}),
            };
          this.activeExecutionConfig = executionConfig;

          if (this.cancelled && executionConfig.execution) window['builder'].cancelBuildExecution(executionConfig);

          const executionRoot = executionConfig.currentProjectPath;

          const configFilePath = await writeBuildRequest(executionRoot, executionConfig, {
            join: (...parts) => this.electronService.pathJoin(...parts),
            exists: filename => window['path'].isExists(filename),
            mkdir: directory => this.crossPlatformCmdService.createDirectory(directory, true),
            write: (filename, text) => window['fs'].writeFileSync(filename, text),
          });

          await options.localFallback?.local?.assertCurrent();
          await assertBufferCurrent();
          assertManifest();
          assertCloudContext();

          if (this.cancelled) throw new Error('Build cancelled before launch.');

          // Normal compile.js owns its preprocessing transaction; do not perform
          // the same mutable preparation twice with an unlocked gap in between.
          if (options.preprocessOnly) {
            const preprocessScriptPath = this.electronService.pathJoin(ailyChildPath, 'scripts', 'preprocess.js');

            const pre = await this.runOneShotCommand({ scriptPath: preprocessScriptPath, configFilePath, ...projectScope }, (line) => {
              this.publishBuildLog(root, line.line, line.type);
            }, executionRoot, allowCloudSwitch ? localSwitch : undefined);

            if (this.cancelled) {
              finishReason = 'Cancelled';

              const sec = ((Date.now() - started) / 1000).toFixed(2);
              const text = this.t('CANCELLED_WITH_TIME', { seconds: sec });

              this.publishBuildLog(root, text, 'stdout', 'warn', this.t('CANCELLED_TITLE'));
              this.updateCancelledNotice(text);

              return { success: false, result: buildCancelledResult(text) };
            }

            if (pre.exitCode !== 0) {
              const detail = pre.combined || pre.stderr + pre.stdout;

              finishReason = 'Preprocess failed';

              this.handleFailNotice(
                root,
                this.t('PRECOMPILE_FAILED_TITLE'),
                this.t('PRECOMPILE_FAILED_DETAIL'),
                detail,
                undefined, true,
              );

              return {
                success: false,
                result: {
                  state: 'error',
                  text: this.t('MESSAGE_WITH_DURATION', {
                    message: this.t('PRECOMPILE_FAILED_TITLE'),
                    seconds: ((Date.now() - started) / 1000).toFixed(2),
                  }),
                  fullStdErr: detail,
                },
              };
            }

            buildStatus = 'success';

            const completeText = this.t('PRECOMPILE_COMPLETE_TITLE');

            this.application.updateNotice({ title: completeText, text: completeText,
              state: 'done', progress: 100, setTimeout: 3000 });

            return { success: true, result: { state: 'done', text: completeText } };
          }

          const compileScriptPath = this.electronService.pathJoin(ailyChildPath, 'scripts', 'compile.js');

          const progressState: DiskCompileProgressState = {
            percent: 0,
            text: this.t('FAST_BUILD_HINT'),
            hasStructuredProgress: false,
          };

          this.application.updateNotice({
            title: buildTitle,
            text: progressState.text,
            state: 'doing',
            progress: 0,
            setTimeout: 0,
            stop: () => this.cancel(),
          });
          context.executedBackend = 'local';
          const cmp = await this.runOneShotCommand({ scriptPath: compileScriptPath, configFilePath, ...projectScope,
            ...(options.recordProjectDelivery === true ? { buildDeliveryRequest: configFilePath } : {}) }, (line) => {
            if (this.consumeBuildProgressLine(line.line, boardName, progressState)) {
              return;
            }

            this.publishBuildLog(root, line.line, line.type);
          }, executionRoot, allowCloudSwitch ? localSwitch : undefined);

          const buildDuration = ((Date.now() - started) / 1000).toFixed(2);

          if (!this.cancelled) await assertBufferCurrent();

          if (this.cancelled) {
            finishReason = 'Cancelled';

            const text = this.t('CANCELLED_WITH_TIME', { seconds: buildDuration });

            this.publishBuildLog(root, text, 'stdout', 'warn', this.t('CANCELLED_TITLE'));
            this.updateCancelledNotice(text);

            return { success: false, result: buildCancelledResult(text) };
          }

          if (cmp.exitCode !== 0) {
            const detail = cmp.combined || cmp.stderr + cmp.stdout;

            if (isAilyCodeProject && /\bBUILD_SOURCE_STALE:/.test(detail)) {
              throw Object.assign(buildSourceStale('inputs', 'The Coder build inputs changed. Save and build again.'), {
                fullStdErr: detail, buildOutputAlreadyLogged: true,
              });
            }

            finishReason = 'Compile failed';

            const text = this.t('FAILED_WITH_TIME', { seconds: buildDuration });

            this.handleFailNotice(root, this.t('FAILED_TITLE'), text, detail, undefined, true);

            return {
              success: false,
              result: { state: 'error', text, fullStdErr: detail },
            };
          }

          buildStatus = 'success';

          this.metrics.record('build_succeeded');
          this.compileValidationService.triggerAfterSuccessfulCompile();

          const completeText = this.t('COMPLETE_WITH_TIME', { seconds: buildDuration });

          this.application.updateNotice({
            title: this.t('COMPLETE_TITLE'),
            text: completeText,
            state: 'done',
            setTimeout: 600000,
          });

          this.publishBuildLog(root, completeText, 'stdout', 'done', this.t('COMPLETE_TITLE'));

          return { success: true, result: { state: 'done', text: completeText } };
        } catch (error) {
          if (error?.code !== CLOUD_BUILD_CLOUD_REQUESTED) throw error;

          await this.localSwitchPending;
          assertCloudContext(); assertManifest();

          if (this.cancelled) throw new Error('Build cancelled.');

          context.backendOperation!.useCloud();
          context.previousBackend = context.executedBackend;
          context.executedBackend = undefined;
          context.cloud = true;
          context.cloud = await this.npmService.prepareCloudCompileBackend(root, () => this.cancelled);

          assertCloudContext(); assertManifest();

          if (context.cloud) {
            cloudProfile = await this.projectService.getCloudBoardProfile({ refresh: true, compileAction: action });

            assertCloudContext(); assertManifest();

            if (cloudProfile?.boardModule !== boardModule) throw new Error('BUILD_SOURCE_STALE: The selected cloud board changed.');

            if (cloudProfile?.capabilities?.[action] !== true) {
              if (options.preprocessOnly) throw new Error('This cloud target does not support the requested build action.');

              throw Object.assign(new Error('This cloud target does not support compilation.'), { code: 'CLOUD_COMPILE_UNSUPPORTED' });
            }
          } else {
            if (!context.backendOperation!.local) context.backendOperation!.useLocal();

            allowCloudSwitch = false;
          }
        }
      }
    } catch (e: any) {
      const rawMessage = e?.message || String(e);
      const stale = isAilyCodeProject && e?.code === 'BUILD_SOURCE_STALE';

      const msg = stale ? this.t('SOURCE_STALE.inputs') : context.cloud && isUnsupportedCloudBuild(e)
        ? this.translate.instant('PROJECT.CLOUD_TARGET_UNAVAILABLE') : rawMessage;

      buildStatus = 'failed';
      finishReason = this.cancelled ? 'Cancelled' : msg;

      if (this.cancelled) {
        const text = this.t('CANCELLED_WITH_TIME', { seconds: ((Date.now() - started) / 1000).toFixed(2) });

        this.publishBuildLog(root, text, 'stdout', 'warn', this.t('CANCELLED_TITLE'));
        this.updateCancelledNotice(text);

        return { success: false, result: buildCancelledResult(text) };
      }

      this.message.error(msg);

      const detail = typeof e?.fullStdErr === 'string' && e.fullStdErr ? e.fullStdErr : rawMessage;

      this.handleFailNotice(root, this.t('FAILED_TITLE'), msg, detail, context.cloud && !stale ? context.retryLocally : undefined, context.cloud || e?.buildOutputAlreadyLogged === true);

      if (context.cloud && context.assertCloudFailureSource) options.localFallback?.recordCloudFailure?.(e, context.assertCloudFailureSource);

      return { success: false, result: { state: 'error', text: msg, fullStdErr: detail,
        ...(typeof e?.code === 'string' ? { code: e.code } : {}), ...(e?.buildOutcome ? { buildOutcome: e.buildOutcome } : {}) } };
    } finally {
      // Cancellation resolves the UI command promptly, but metadata is another
      // workspace writer: wait for supervised process-tree cleanup first.
      await Promise.all([this.stopPending, this.localSwitchPending]);

      let metadataError: string | undefined;

      if (compiledHash || this.cancelled) {
        try {
          await this.coderBuildInfo.saveBuildInfo(
            root,
            compiledHash || '',
            this.cancelled ? 'cancelled' : buildStatus,
            Number(((Date.now() - started) / 1000).toFixed(2)),
          );
        } catch (error: any) {
          metadataError = error?.message || 'Failed to save Coder build metadata.';
          buildStatus = 'failed';
          finishReason = metadataError;
        }
      }

      // Keep the build lock until metadata is persisted; a second build must
      // not reset cancellation state or overwrite this build's result midway.
      this.application.finishBuild(buildStatus === 'success', finishReason);

      if (metadataError) {
        this.handleFailNotice(root, this.t('FAILED_TITLE'), metadataError, metadataError);

        return { success: false, result: { state: 'error', text: metadataError } };
      }
    }
  }

  private async writeSceneGpioMetadata(root: string, code: string, options: DiskCompileOptions) {
    const revision = options.graphSemanticRevision!;
    const metadata = createSimulatorSceneGpioBuildMetadata(options.sceneDocument, code, revision);
    const directory = this.electronService.pathJoin(root, '.temp');

    await this.crossPlatformCmdService.createDirectory(directory, true);
    options.signal?.throwIfAborted();

    const token = crypto.randomUUID();
    const sceneGpioDirectionsPath = this.electronService.pathJoin(directory, `aily-coder-scene-${token}-directions.json`);
    const sceneGpioPullsPath = this.electronService.pathJoin(directory, `aily-coder-scene-${token}-pulls.json`);

    window['fs'].writeFileSync(sceneGpioDirectionsPath, JSON.stringify({ schemaVersion: 1,
      kind: 'aily-scene-gpio-directions', graphSemanticRevision: revision, directions: metadata.directions }));

    window['fs'].writeFileSync(sceneGpioPullsPath, JSON.stringify({ schemaVersion: 1,
      kind: 'aily-scene-gpio-pulls', graphSemanticRevision: revision, pulls: metadata.pulls }));

    return { sceneGpioDirectionsPath, sceneGpioPullsPath };
  }

  /** 首次编译和烧录前的复用检查共用输入组装，避免遗漏分区等影响固件的参数。 */
  private createBuildConfig(root: string, boardModule: string, code: string, isCoder: boolean,
    context: DiskCompileContext, options: DiskCompileOptions = {}) {
    return {
      currentProjectPath: root, boardModule, code,
      appDataPath: window['path'].getAppDataPath(), za7Path: this.platformService.za7,
      ailyBuilderPath: context.cloud ? undefined : window['path'].getAilyBuilderPath(),
      devmode: this.configService.data.devmode || false,
      ...(options.recordProjectDelivery === true ? { recordProjectDelivery: true } : {}),
      ...(isCoder && options.graphSemanticRevision && options.requestId ? { buildRequestId: options.requestId } : {}),
      partitionFilePath: isCoder ? this.electronService.pathJoin(root, 'sketch', 'src', 'partitions.csv')
        : this.electronService.pathJoin(root, 'partitions.csv'),
    };
  }

  private async captureReusableCoderInputs(root: string, board: string) {
    const checkBuffer = this.application.captureCoderBuildBuffer?.(root);
    const assertBoard = captureUploadInputGuard(root, board, (...parts) => this.electronService.pathJoin(...parts));
    const digest = await this.coderBuildInfo.calculateCodeHash(root);
    return async () => {
      if (checkBuffer && !await checkBuffer()) return false;
      if (digest !== await this.coderBuildInfo.calculateCodeHash(root)) return false;
      if (checkBuffer && !await checkBuffer()) return false;
      assertBoard();
      return true;
    };
  }

  async canReuseLocalCoderBuildForUpload(root: string, isCancelled: () => boolean): Promise<boolean> {
    const verify = window['builder']?.canReuseCoderUpload;
    const projectCurrent = this.projectService.captureCurrentProjectGuard();
    const settingsKey = this.configService.getCompileSettingsKey();

    const isCurrent = () => !isCancelled() && projectCurrent() && this.projectService.currentProjectPath === root
      && this.configService.getCompileSettingsKey() === settingsKey;

    try {
      if (!verify || !isCurrent() || this.projectService.getProjectDependencyBlockMessage(root)) return false;

      const boardModule = await this.resolveBoardModule(root);

      if (!boardModule || !isCurrent()) return false;
      const stillMatches = await this.captureReusableCoderInputs(root, boardModule);
      if (!isCurrent()) return false;
      const reusable = await verify({ currentProjectPath: root, boardModule, appDataPath: window['path'].getAppDataPath() });
      return reusable === true && isCurrent() && await stillMatches() && isCurrent();
    } catch { return false; }
  }

  /** 调用方先保存编辑器，主进程再核对整个项目和库内容；一致时直接复用已校验的云产物。 */
  async canReuseCloudBuildForUpload(root: string, isCancelled: () => boolean = () => false): Promise<boolean> {
    if (!window['cloudBuild']?.reusable) return false;

    const settingsKey = this.configService.getCompileSettingsKey();
    const projectCurrent = this.projectService.captureCurrentProjectGuard();

    const isCurrent = () => !isCancelled() && projectCurrent() && this.projectService.currentProjectPath === root
      && this.configService.getCompileSettingsKey() === settingsKey;

    try {
      if (!isCurrent() || this.projectService.getProjectDependencyBlockMessage(root)) return false;

      const manifestPath = this.electronService.pathJoin(root, 'package.json');

      const assertManifest = captureBuildRequestGuard(() => {
        const { codeHash: _hash, buildInfo: _info, ...manifest } = JSON.parse(window['fs'].readFileSync(manifestPath, 'utf8'));

        return manifest;
      });

      const boardModule = await this.resolveBoardModule(root);

      if (!boardModule || !isCurrent()) return false;
      const stillMatches = await this.captureReusableCoderInputs(root, boardModule);
      if (!isCurrent()) return false;
      const source = this.readCompileSource(root, manifestPath, true);

      if (source.success === false) return false;

      const config = this.createBuildConfig(root, boardModule, source.code, true, { cloud: true });
      const sourceCapture = captureBuildSource(config);
      // 复用已经签名且输入完全一致的产物无需重新调度目标；节点忙闲和离线不影响本地烧录。
      // 主进程仍校验原任务的完整输入、签名及逐文件哈希，新编译才刷新并锁定精确目标。
      const reusable = await window['cloudBuild'].reusable({ config: { ...config, sourceCapture }, forUpload: true });

      assertManifest();
      return reusable === true && isCurrent() && await stillMatches() && isCurrent();
    } catch { return false; }
  }

  /** Coder 与 Blockly 共用进度合并工具，状态立即刷新、日志批量显示，完成仍以主进程结果为准。 */
  private async runCloudCompile(
    root: string, config: unknown, settings: NonNullable<DiskCompileContext['settings']>,
    profile: CloudBoardProfile, action: 'compile' | 'analysis', boardName: string, settingsKey?: string,
  ): Promise<any> {
    const requestLog = this.activeBuildLog;
    const gateway = window['cloudBuild'];
    const requestId = `coder_${crypto.randomUUID()}`;
    this.activeCloudRequestId = requestId;

    let switchToLocal: (() => boolean) | undefined;

    const requestLocal = () => {
      if (!switchToLocal?.()) return;

      this.application.updateNotice({ title: this.buildNoticeTitle(boardName), text: this.translate.instant('CLOUD_BUILD.SWITCHING_TO_LOCAL'),
        state: 'doing', setTimeout: 0, stop: () => this.cancel() });
    };

    try {
      const dependencySession = this.projectService.getProjectDependencySession(root);

      return await runCloudBuildWithProgress({ requestId, config, settings, action,
        profileDigest: profile.profileDigest, catalogTicket: profile.catalogTicket }, gateway, {
        prepareTool: tool => this.npmService.installCloudUploadTool(tool, dependencySession),
        localSwitch: request => {
          switchToLocal = request;

          this.application.updateNotice({ title: this.buildNoticeTitle(boardName), text: this.t('PREPARING_TITLE'),
            state: 'doing', progress: 0, setTimeout: 0, stop: () => this.cancel(), onSwitchToLocal: requestLocal });
        },
        isCurrent: () => this.activeCloudRequestId === requestId && !this.cancelled
          && this.projectService.currentProjectPath === root && this.configService.getCompileSettingsKey() === settingsKey,
        rawLog: text => requestLog?.append(text + '\n'),
        logIncomplete: reason => requestLog?.markIncomplete(reason),
        log: (text, stream) => this.publishBuildLog(root, text, stream),
        progress: event => {
          const presentation = cloudBuildProgressPresentation(event, key => this.translate.instant(key));

          this.application.updateNotice({ title: this.buildNoticeTitle(boardName), ...presentation,
            state: 'doing', setTimeout: 0, stop: () => this.cancel(), onSwitchToLocal: requestLocal });
        },
      });
    } finally {
      if (this.activeCloudRequestId === requestId) this.activeCloudRequestId = null;
    }
  }

  private readCompileSource(
    projectPath: string,
    packagePath: string,
    isAilyCodeProject: boolean,
    explicitCode?: string,
  ): { success: true; code: string } | { success: false; error: string } {
    if (explicitCode) {
      return { success: true, code: explicitCode };
    }

    try {
      if (isAilyCodeProject) {
        const manifest = JSON.parse(window['fs'].readFileSync(packagePath, 'utf8'));

        const entryRel = typeof manifest.entry === 'string' && manifest.entry.trim()
          ? manifest.entry.replace(/\\/g, '/')
          : 'src/main.cpp';

        const segments = entryRel.split('/').filter(Boolean);

        if (
          entryRel.startsWith('/')
          || /^[A-Za-z]:\//.test(entryRel)
          || segments.some(segment => segment === '..')
        ) {
          return { success: false, error: `Invalid Coder entry outside sketch workspace: ${entryRel}` };
        }

        const sourcePath = this.electronService.pathJoin(projectPath, coderSourceDirectory(manifest), ...segments);

        if (!window['path'].isExists(sourcePath)) {
          return { success: false, error: `Entry file does not exist: ${entryRel}` };
        }

        return { success: true, code: window['fs'].readFileSync(sourcePath, 'utf8') };
      }

      const sketchPath = this.electronService.pathJoin(projectPath, '.temp', 'sketch', 'sketch.ino');

      if (!window['path'].isExists(sketchPath)) {
        return {
          success: false,
          error: 'Missing Blockly generated file .temp/sketch/sketch.ino; sync or generate Blockly code before building.',
        };
      }

      return { success: true, code: window['fs'].readFileSync(sketchPath, 'utf8') };
    } catch (error: any) {
      return { success: false, error: error?.message || 'Failed to read project compile source.' };
    }
  }

  private async resolveBoardModule(projectPath: string): Promise<string | null> {
    if (!projectPath) {
      return null;
    }

    try {
      const packageJsonPath = this.electronService.pathJoin(projectPath, 'package.json');

      if (window['path'].isExists(packageJsonPath)) {
        const packageJson = JSON.parse(window['fs'].readFileSync(packageJsonPath, 'utf8'));

        const dependencyNames = [
          ...Object.keys(packageJson.dependencies || {}),
          ...Object.keys(packageJson.devDependencies || {}),
          ...Object.keys(packageJson.boardDependencies || {}),
        ];

        const boardModule = dependencyNames.find(dep => dep.startsWith('@aily-project/board-'))
          ?? dependencyNames.find(dep => dep.startsWith('@aily-project/coder-'));

        if (boardModule) {
          return boardModule;
        }
      }
    } catch {
      /* fall through to Aily Code project metadata/current project service */
    }

    return projectPath === this.projectService.currentProjectPath
      ? this.projectService.getBoardModule()
      : null;
  }

  private t(key: string, params?: Record<string, unknown>): string {
    return this.translate.instant(`BLOCKLY_EDITOR.BUILD.${key}`, params);
  }

  private buildNoticeTitle(boardName: string): string {
    return this.t('RUNNING_TITLE', { board: boardName });
  }

  private buildProgressText(progress: AilyBuilderProgressEvent): string {
    const translationKey = `BLOCKLY_EDITOR.BUILD.PROGRESS_${progress.stage.toUpperCase()}`;
    const translated = this.translate.instant(translationKey);

    return translated === translationKey ? progress.message : translated;
  }

  /**
   * Consume the same aily-builder progress contract used by Blockly builds.
   * Structured protocol lines are UI events and must not leak into the log.
   */
  private consumeBuildProgressLine(
    line: string,
    boardName: string,
    state: DiskCompileProgressState,
  ): boolean {
    const trimmedLine = line.trim();

    if (!trimmedLine) {
      return true;
    }

    if (isAilyBuilderProgressLine(trimmedLine)) {
      const progress = parseAilyBuilderProgressLine(trimmedLine);

      if (!progress) {
        return false;
      }

      state.hasStructuredProgress = true;
      state.percent = Math.max(state.percent, progress.percent);
      state.text = this.buildProgressText(progress);

      this.updateBuildProgress(boardName, state);

      return true;
    }

    if (trimmedLine.startsWith('BuildText:')) {
      state.text = trimmedLine.slice('BuildText:'.length).trim() || state.text;
    }

    // Compatibility with aily-builder <= 1.2.10. Once a structured event is
    // observed, raw Ninja counters are stage-local and no longer drive global
    // progress.
    if (!state.hasStructuredProgress) {
      const legacyPercent = parseLegacyAilyBuilderProgressLine(trimmedLine);

      if (legacyPercent !== null && legacyPercent > state.percent) {
        state.percent = legacyPercent;

        this.updateBuildProgress(boardName, state);
      }
    }

    return false;
  }

  private updateBuildProgress(
    boardName: string,
    state: DiskCompileProgressState,
  ): void {
    if (this.cancelled) {
      return;
    }

    this.application.updateNotice({
      title: this.buildNoticeTitle(boardName),
      text: state.text,
      state: 'doing',
      progress: state.percent,
      setTimeout: 0,
      stop: () => this.cancel(),
      onSwitchToCloud: this.localSwitchAction,
    });
  }

  private publishBuildLog(
    projectPath: string,
    line: string,
    outputType: 'stdout' | 'stderr',
    state = 'doing',
    title?: string,
  ): void {
    const detail = String(line || '').trim();

    if (!detail) {
      return;
    }

    const isError = outputType === 'stderr' && /(?:\[ERROR\]|\berror:|\bfatal:)/i.test(detail);
    const logState = isError ? 'error' : state;

    this.logService.update({ title, detail, state: logState });

    const level: ProjectLogLevel = isError
      ? 'ERROR'
      : logState === 'done' || logState === 'warn'
        ? 'INFO'
        : 'DEBUG';

    appendProjectLog(projectPath, 'compile', level, detail);
  }

  private updateCancelledNotice(text: string): void {
    this.application.updateNotice({
      title: this.t('CANCELLED_TITLE'),
      text,
      state: 'warn',
      setTimeout: 55000,
      isCancellationNotice: true,
    });
  }

  private handleFailNotice(
    projectPath: string,
    title: string,
    text: string,
    detail: string,
    onRetryLocally?: () => void,
    logSummaryOnly = false,
  ): void {
    const fullDetail = (detail || '').replace(/\[\d+(;\d+)*m/g, '').trim();
    const clean = logSummaryOnly ? fullDetail : fullDetail.slice(0, 8000);

    appendProjectLog(projectPath, 'compile', 'ERROR', text || clean || '(no logs)');

    if (logSummaryOnly) {
      this.logService.update({ title, detail: text || '(no logs)', state: 'error' });
    }

    this.application.updateNotice({
      projectPath,
      title,
      text,
      state: 'error',
      detail: clean || '(no logs)',
      onRetryLocally,
      setTimeout: 600000,
      sendToLog: !logSummaryOnly,
    });
  }

  private runOneShotCommand(
    request: { scriptPath: string; configFilePath: string; projectPath: string; projectSessionId: string; buildDeliveryRequest?: string },
    onLine?: (line: AilyBuilderOutputLine) => void,
    buildWorkspace?: string,
    localSwitch?: { boardName: string; isCurrent: () => boolean },
  ): Promise<OneShotCommandResult> {
    const buildLog = this.activeBuildLog;

    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let combined = '';
      let exitCode = 0;
      let signal: string | null = null;
      let settled = false;
      let sub: Subscription | null = null;
      const lineBuffer = new AilyBuilderOutputLineBuffer();

      const emitLines = (lines: AilyBuilderOutputLine[]) => {
        lines.forEach(line => onLine?.(line));
      };

      const cleanup = (cancelCommand: () => void) => {
        if (this.activeSub === sub) {
          this.activeSub = null;
        }

        if (this.activeCommandCancel === cancelCommand) {
          this.activeCommandCancel = null;
        }

        this.activeStreamId = null;
        this.localSwitchAction = undefined;
      };

      const settle = (cancelCommand: () => void) => {
        if (settled) {
          return;
        }

        settled = true;

        emitLines(lineBuffer.flush());
        sub?.unsubscribe();
        cleanup(cancelCommand);
        resolve({ exitCode, stdout, stderr, combined, signal });
      };

      const cancelCommand = () => {
        exitCode = 1;
        signal = 'cancelled';

        settle(cancelCommand);
      };

      this.activeCommandCancel = cancelCommand;

      const streamId = `disk_build_${crypto.randomUUID()}`;

      this.activeStreamId = streamId;

      const command = this.cmdService.spawn('node', [request.scriptPath, request.configFilePath], {
        cwd: buildWorkspace, shellProfile: false, buildWorkspace, streamId,
        projectPath: request.projectPath, projectSessionId: request.projectSessionId,
        ...(request.buildDeliveryRequest ? { buildDeliveryRequest: request.buildDeliveryRequest } : {}),
      }, true); // onLine owns the build log; CmdService must not replay its close-tail.

      const output = localSwitch ? withLocalBuildSwitch(command, {
        isCurrent: localSwitch.isCurrent,
        stop: () => this.cmdService.kill(streamId),
        ready: action => {
          this.localSwitchAction = () => { action(); };

          this.application.updateNotice({ title: this.buildNoticeTitle(localSwitch.boardName), text: this.t('FAST_BUILD_HINT'),
            state: 'doing', progress: 0, setTimeout: 0, stop: () => this.cancel(), onSwitchToCloud: this.localSwitchAction });
        },
        switching: pending => {
          this.localSwitchPending = pending.catch(() => undefined);
          this.localSwitchAction = undefined;

          this.application.updateNotice({ title: this.buildNoticeTitle(localSwitch.boardName),
            text: this.translate.instant('CLOUD_BUILD.SWITCHING_TO_CLOUD'), state: 'doing', setTimeout: 0, stop: () => this.cancel() });
        },
      }) : command;

      sub = output.subscribe({
        next: (o: CmdOutput) => {
          if (o.data && (o.type === 'stdout' || o.type === 'stderr')) buildLog?.append(o.data);
          if (o.type === 'error' && o.error) buildLog?.append(String(o.error) + '\n');

          if (!this.activeStreamId && o.streamId) {
            this.activeStreamId = o.streamId;
          }

          if (isCmdTerminalOutput(o)) {
            exitCode = o.code ?? (o.signal ? 1 : 0);
            signal = o.signal || null;
          }

          if (o.type === 'error') {
            const errorText = String(o.error || '');

            exitCode = 1;
            stderr += errorText;
            combined += errorText;

            if (errorText) {
              emitLines(lineBuffer.append('stderr', `${errorText}\n`));
            }
          }

          if (o.data) {
            if (o.type === 'stderr') {
              stderr += o.data;
              combined += o.data;

              emitLines(lineBuffer.append('stderr', o.data));
            } else {
              stdout += o.data;
              combined += o.data;

              emitLines(lineBuffer.append('stdout', o.data));
            }
          }
        },
        error: (err) => {
          if (settled) {
            return;
          }

          settled = true;

          if (err?.code !== CLOUD_BUILD_CLOUD_REQUESTED) {
            emitLines(lineBuffer.flush());

            const message = err?.message || String(err);
            const reported = typeof err?.fullStdErr === 'string' ? err.fullStdErr : '';
            const output = reported || combined;
            const detail = output ? (output.includes(message) ? output : output + '\n' + message) : message;
            const alreadyLogged = !!combined && (!reported || combined.includes(reported));

            cleanup(cancelCommand);
            reject(Object.assign(new Error(message), err, { fullStdErr: detail, buildOutputAlreadyLogged: alreadyLogged }));

            return;
          }

          cleanup(cancelCommand);
          reject(err);
        },
        complete: () => {
          settle(cancelCommand);
        },
      });

      this.activeSub = sub;
    });
  }
}
