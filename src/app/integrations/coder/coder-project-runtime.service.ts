import type { IMenuItem } from '../../configs/menu.config';
import { Injectable, Injector } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import { TranslateService } from '@ngx-translate/core';
import { NoticeService, WorkflowService } from '@core/app-shell/public-api';
import { CmdService, LogService } from '@core/platform/public-api';
import { ProjectService, CODER_BOARD_REQUIRED_MESSAGE, type CoderExecutionPort } from '@domain/project/public-api';
import { BuilderService, CompileService, ProbeRsService, BUILD_APPLICATION_PORT } from '@domain/build/public-api';
import { SerialService, UploaderService, DEVICE_APPLICATION_PORT, captureNonSerialTarget, uploadDeviceKey, assertSerialRetryDevice,
  captureSerialUploadDevice, selectSerialPort, throwIfUploadCancelled, uploadRefused } from '@domain/device/public-api';
import { NpmService, DEPENDENCY_APPLICATION_PORT } from '@domain/dependencies/public-api';
import { BuildApplicationAdapter } from '../build/build-application.adapter';
import { DeviceApplicationAdapter } from '../device/device-application.adapter';
import { DependencyApplicationAdapter } from '../dependencies/dependency-application.adapter';
import { _UploaderService } from '../../editors/blockly-editor/services/uploader.service';
import { _BuilderService } from '../../editors/blockly-editor/services/builder.service';
import type { NoticeOptions } from '@shared/public-api';
import type { CoderSimulationBuildInput } from '../../services/domains/build/builder.service';

export interface CoderProjectRunState {
  build: IMenuItem['state'];
  upload: IMenuItem['state'];
  notice?: NoticeOptions | null;
}

export interface CoderProjectSession {
  injector: Injector;
  project: ProjectService;
  serial: SerialService;
  notice: NoticeService;
  log: LogService;
  busy: 'build' | 'upload' | null;
  editorReady: boolean;
  builderObserved?: boolean;
  noticePresented?: boolean;
  state: CoderProjectRunState;
}

/** Independent service instances own processes, cancellation, progress and selected devices. */
@Injectable({ providedIn: 'root' })
export class CoderProjectRuntimeService implements CoderExecutionPort {
  private readonly sessions = new Map<string, CoderProjectSession>();
  private readonly uploadDevices = new Map<string, string>();
  readonly states$ = new BehaviorSubject<ReadonlyMap<string, CoderProjectRunState>>(new Map());
  private activePath = '';
  private activation = 0;
  private nextLogStreamId = 0;

  constructor(
    private readonly injector: Injector,
    private readonly projects: ProjectService,
    private readonly serial: SerialService,
    private readonly notices: NoticeService,
    private readonly logs: LogService,
    private readonly translate: TranslateService,
  ) {
    projects.currentProjectPath$.subscribe(path => {
      if (this.key(path) === this.key(this.activePath)) return;
      const previous = this.sessions.get(this.key(this.activePath));
      if (previous) this.capturePort(previous);
      this.activePath = path;
      this.activation++;
      if (!path || projects.getProjectMode(path) !== 'coder') {
        this.logs.setDisplaySource(null);
        return;
      }
      const session = this.getSession(path);
      this.serial.currentPort = session.serial.currentPort;
      this.serial.currentPortInfo = session.serial.currentPortInfo;
      this.logs.setDisplaySource(session.log);
      this.notices.clear();
      const notice = session.state.notice;
      if (notice && (notice.state === 'doing' || (notice.state === 'error' && notice.onRetry && this.projects.getProjectDependencyBlockMessage(path)) || !session.noticePresented)) {
        this.notices.update({ ...notice, sendToLog: false });
        session.noticePresented = true;
      }
    });
    projects.coderOperationsSubject.subscribe(() => this.publish());
    projects.coderProjects$.subscribe(open => {
      const paths = new Set(open.map(project => this.key(project.path)));
      for (const [key, session] of this.sessions) {
        if (!paths.has(key) && !session.busy) {
          (session.injector as Injector & { destroy?: () => void }).destroy?.();
          this.sessions.delete(key);
        }
      }
    });
  }

  private key(path: string): string { return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); }
  private isActive(path: string): boolean { return this.key(path) === this.key(this.projects.currentProjectPath); }

  getState(path: string): CoderProjectRunState {
    return this.sessions.get(this.key(path))?.state || { build: 'default', upload: 'default' };
  }

  canJoinDependencyPreparation(path = this.projects.currentProjectPath): boolean {
    if (!this.isActive(path) || this.projects.getProjectDependencyStatus(path) !== 'installing') return false;
    const session = this.sessions.get(this.key(path));
    return session?.injector.get(NpmService).hasPendingCoderDependencyPreparation(path) === true;
  }

  /** Capture the failed opening before the library RPC. A later opening at the same path
   * must never inherit the earlier operation's permission to retry preparation. */
  captureLibraryInstallRecovery(path: string) {
    const runtime = this.sessions.get(this.key(path));
    const recoverable = () => this.projects.getProjectDependencyStatus(path) === 'error'
      && !this.projects.getProjectPlatformDependencyFailure(path) && !this.projects.hasCoderCloudPreflightFailure(path)
      && !this.projects.isProjectTransitionInProgress(path) && !this.projects.isLibraryMutationInProgress(path);
    if (!runtime || runtime.busy || !recoverable()) return;
    const project = runtime.project;
    const session = project.getProjectDependencySession(path);
    const current = project.captureCurrentProjectGuard();
    const ownsSession = () => this.sessions.get(this.key(path)) === runtime && !session.signal.aborted && current();

    return async () => {
      // Refresh the root service's view so a background tab cannot replace the active manifest.
      if (!ownsSession() || await this.projects.hasUnsavedLibraryChanges(path)
        || !ownsSession() || runtime.busy || !recoverable()) return false;
      project.assertProjectDependencySession(session);
      const ready = await runtime.injector.get(NpmService).ensureProjectAndBoardDeps(path, {
        verifyInstalledProject: true,
        onBoardDepsSettled: async () => {
          if (!ownsSession() || !await project.syncCurrentBoardConfig(session)) {
            throw new Error('Coder board configuration did not synchronize');
          }
        },
      }, session);
      return ready && ownsSession() && this.projects.getProjectDependencyStatus(path) === 'ready';
    };
  }

  getSession(path: string): CoderProjectSession {
    const key = this.key(path);
    const existing = this.sessions.get(key);
    if (existing) return existing;
    const project = this.projects.getCoderProjectContext(path);
    const serial = Object.assign(Object.create(this.serial), { currentPort: null, currentPortInfo: null }) as SerialService;
    const child = Injector.create({ parent: this.injector, providers: [
      { provide: ProjectService, useValue: project },
      { provide: SerialService, useValue: serial },
      WorkflowService, NoticeService, LogService, CmdService, NpmService, CompileService, BuilderService, UploaderService, _UploaderService,
      // Coder never uses the Blockly generator/cache. Its legacy uploader status is local.
      { provide: _BuilderService, useValue: { isUploading: false } },
      { provide: BUILD_APPLICATION_PORT, useClass: BuildApplicationAdapter },
      { provide: DEVICE_APPLICATION_PORT, useClass: DeviceApplicationAdapter },
      { provide: DEPENDENCY_APPLICATION_PORT, useClass: DependencyApplicationAdapter },
    ] });
    const sessionLog = child.get(LogService);
    const sessionId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${++this.nextLogStreamId}`;
    sessionLog.setStreamId(`coder-${sessionId}`);
    const session: CoderProjectSession = {
      injector: child, project, serial, notice: child.get(NoticeService), log: sessionLog,
      busy: null, editorReady: false, state: { build: 'default', upload: 'default' },
    };
    this.sessions.set(key, session);
    session.notice.stateSubject.subscribe(notice => {
      if (notice?.state === 'doing' && !notice.stop && session.busy === 'build'
        && child.get(CompileService).isWaitingForDependencies()) {
        const stop = () => {
          if (this.isActive(path) && session.busy === 'build' && session.state.notice?.stop === stop) this.cancel(path, 'build');
        };
        notice = { ...notice, stop };
      }
      if (notice?.onRetryLocally) {
        const retry = notice.onRetryLocally;
        const current = session.project.captureCurrentProjectGuard();
        notice = { ...notice, onRetryLocally: () => {
          if (!this.isActive(path) || !current() || session.busy) return;
          // The explicit retry repairs dependencies and must still participate
          // in per-project busy state, close protection and header status.
          return this.run(path, 'build', async () => {
            await retry();
            return { state: session.state.notice?.state || 'error' };
          }, { repairLocalDependencies: true }).catch(() => undefined);
        } };
      }
      const previous = session.state.notice;
      session.state = { ...session.state, notice };
      session.noticePresented = false;
      this.publish();
      if (this.isActive(path)) {
        if (notice) {
          this.notices.update({ ...notice, sendToLog: false });
          session.noticePresented = true;
        } else if (!previous?.preparationId || previous.preparationId === this.notices.data?.preparationId) {
          this.notices.clear();
        }
      }
    });
    session.log.stateSubject.subscribe(log => {
      if (this.isActive(path)) this.logs.stateSubject.next(log);
    });
    return session;
  }

  private capturePort(session: CoderProjectSession): void {
    session.serial.currentPort = this.serial.currentPort;
    session.serial.currentPortInfo = this.serial.currentPortInfo ? { ...this.serial.currentPortInfo } : null;
  }

  private publish(): void {
    this.states$.next(new Map([...this.sessions].map(([path, session]) => [path, session.state])));
  }

  private async run(path: string, kind: 'build' | 'upload',
    execute: (session: CoderProjectSession, cloudPreflightCurrent?: () => boolean) => Promise<any>,
    { repairLocalDependencies = false, preprocessOnly = false, requestBoundFallback = false, explicitLocalBuild = false,
      joinDependencyPreparation = false } = {}): Promise<any> {
    if (this.projects.isProjectTransitionInProgress(path)) throw new Error('工程配置正在更新，请完成后再编译或上传。');
    const dependencyBlock = this.projects.getProjectDependencyBlockMessage(path);
    const joiningPreparation = dependencyBlock && joinDependencyPreparation && this.canJoinDependencyPreparation(path);
    const recoverCloudPreflight = dependencyBlock && (requestBoundFallback || explicitLocalBuild) && this.isActive(path)
      && this.projects.hasCoderCloudPreflightFailure(path);
    if (dependencyBlock && !repairLocalDependencies && !recoverCloudPreflight && !joiningPreparation) {
      const dependencyFailure = this.projects.getProjectPlatformDependencyFailure(path);
      throw Object.assign(new Error(dependencyBlock), { state: 'warn',
        ...(explicitLocalBuild || dependencyFailure ? { buildOutcome: 'not-started' } : {}),
        ...(dependencyFailure ? { code: 'CODER_PLATFORM_DEPENDENCY_FAILED',
          details: { dependencyFailure } } : {}) });
    }
    const session = this.getSession(path);
    if (session.busy) throw new Error(`工程正在${session.busy === 'build' ? '编译' : '上传'}: ${path}`);
    const prepareCloudPreflight = requestBoundFallback && joinDependencyPreparation && this.isActive(path)
      && session.project.isCloudBuild(path)
      && (joiningPreparation || (!dependencyBlock && this.projects.getProjectDependencyStatus(path) === 'idle'));
    // A settings change can leave the old dependency session in the registry until the new owner is requested.
    if (prepareCloudPreflight) session.project.getProjectDependencySession(path);
    const cloudPreflightCurrent = recoverCloudPreflight || prepareCloudPreflight ? this.projects.captureCurrentProjectGuard() : undefined;
    session.busy = kind;
    session.state = { ...session.state, [kind]: 'doing' };
    const finish = this.projects.beginCoderOperation(kind, path);
    this.publish();
    const visible = this.isActive(path);
    const showPreparation = !preprocessOnly && !repairLocalDependencies && !(visible && this.notices.data?.state === 'doing');
    const preparation = showPreparation ? session.notice.beginPreparation({
      title: this.translate.instant(kind === 'build' ? 'BLOCKLY_EDITOR.BUILD.PREPARING_TITLE' : 'BLOCKLY_EDITOR.UPLOAD.UPLOADING_TITLE'),
      ...(kind === 'upload' ? { text: this.translate.instant('BLOCKLY_EDITOR.UPLOAD.PREPARING_DATA') } : {}),
      state: 'doing', showProgress: false,
    }, visible) : undefined;
    try {
      if (preparation) await preparation.painted;
      if (!repairLocalDependencies && !recoverCloudPreflight) await session.project.syncCurrentBoardConfig();
      if (!session.builderObserved) {
        session.builderObserved = true;
        session.injector.get(BuilderService).buildFinishedSubject.subscribe(event => {
          session.state = { ...session.state, build: event.success ? 'done' : event.result?.state === 'warn' ? 'warn' : 'error' };
          this.publish();
        });
      }
      const result = await execute(session, cloudPreflightCurrent);
      session.state = { ...session.state, [kind]: result?.state || 'done' };
      return result;
    } catch (error: any) {
      session.state = { ...session.state, [kind]: error?.state || 'error' };
      throw error;
    } finally {
      preparation?.close();
      finish();
      session.busy = null;
      this.publish();
    }
  }

  build(path: string, options: NonNullable<Parameters<CoderExecutionPort['build']>[1]> = {}): Promise<any> {
    const recordCloudFailure = options.localFallback?.recordCloudFailure;
    const requestBoundFallback = !!options.requestId && !options.preprocessOnly && !options.clearCache
      && !!(recordCloudFailure || options.localFallback?.local);
    const explicitLocalBuild = options.backend === 'local';
    const joinDependencyPreparation = !options.preprocessOnly && !options.clearCache && !options.localFallback?.local && !explicitLocalBuild;
    return this.run(path, 'build', async (session, cloudPreflightCurrent) => {
      const builder = session.injector.get(BuilderService);
      if (options.clearCache) await builder.clearBuildCache(path);
      if (!cloudPreflightCurrent || !recordCloudFailure || options.localFallback?.local) return builder.build(path, options);
      const assertActiveProject = () => {
        if (!cloudPreflightCurrent()) throw new Error('The active Coder project changed after the cloud preflight.');
      };
      return builder.build(path, { ...options, localFallback: {
        recordCloudFailure: (error, assertSourceCurrent) => recordCloudFailure(error, async () => {
          assertActiveProject();
          await assertSourceCurrent();
          assertActiveProject();
        }),
      } });
    }, { preprocessOnly: options.preprocessOnly, requestBoundFallback, explicitLocalBuild, joinDependencyPreparation });
  }

  buildForSimulation(path: string, input: CoderSimulationBuildInput): Promise<unknown> {
    input.signal.throwIfAborted();
    if (this.projects.getProjectMode(path) !== 'coder') throw new Error('A Coder project is required.');
    return this.run(path, 'build', async session => {
      input.signal.throwIfAborted();
      const builder = session.injector.get(BuilderService);

      if (input.clearCache) await builder.clearBuildCache(path);

      const result = await builder.buildCoderProjectForSimulation(path, input);
      input.signal.throwIfAborted();
      return result;
    });
  }

  async resolvePort(path: string, requestedPort?: string) {
    const session = this.getSession(path);
    if (this.isActive(path)) this.capturePort(session);
    await session.project.syncCurrentBoardConfig();
    const ports = await this.serial.getSerialPorts();
    const selection = selectSerialPort(ports, { requestedPort, currentPort: session.serial.currentPort, boardConfig: session.project.currentBoardConfig });
    return { session, ports, selection };
  }

  async upload(path: string, port?: string, signal?: AbortSignal, serialRetryDevice?: unknown,
    manualTargetCurrent?: () => boolean): Promise<any> {
    throwIfUploadCancelled(signal);
    // Addressed background sessions remain independent. An upload started
    // from the active project cannot follow a tab switch during preflight.
    const activation = this.isActive(path) ? this.activation : undefined;
    const source = activation !== undefined ? this.serial : this.sessions.get(this.key(path))?.serial;
    const selected = captureNonSerialTarget(source, port);
    const assertTarget = (bound?: SerialService) => {
      if (activation !== undefined && (this.activation !== activation || !this.isActive(path))) {
        throw uploadRefused('PROJECT_UPLOAD_CONTEXT_CHANGED', this.translate.instant('BLOCKLY_EDITOR.BUILD.SOURCE_STALE.project'));
      }
      if ((manualTargetCurrent && !manualTargetCurrent())
        || (selected && (!selected.matches(source) || (bound && !selected.matches(bound))))) {
        throw uploadRefused('PROJECT_UPLOAD_CONTEXT_CHANGED', this.translate.instant('BLOCKLY_EDITOR.UPLOAD.SERIAL_RETRY_TARGET_CHANGED'));
      }
      return true;
    };
    if (!await this.projects.ensureCoderBoardSelected(path)) {
      return { state: 'warn', text: CODER_BOARD_REQUIRED_MESSAGE, buildOutcome: 'not-started' };
    }
    let enteredUploader = false;
    return this.run(path, 'upload', async session => {
      throwIfUploadCancelled(signal);
      assertTarget();
      if (this.isActive(path)) this.capturePort(session);
      const uploader = session.injector.get(UploaderService);
      let device = '';
      if (uploader.requiresLocalPort()) {
        const serial = selected ? undefined : (await this.resolvePort(path, port)).selection;
        const probeMissing = selected?.port.type === 'debugger'
          && !await this.injector.get(ProbeRsService).isProbeAvailable(selected.port.probeVidPid, selected.port.probeSerial);
        throwIfUploadCancelled(signal);
        assertTarget();
        if (probeMissing) {
          const text = this.translate.instant('BLOCKLY_EDITOR.UPLOAD.DEBUGGER_UNAVAILABLE');
          session.notice.update({ title: this.translate.instant('BLOCKLY_EDITOR.UPLOAD.FAILED_TITLE'), state: 'error', text });
          throw uploadRefused('UPLOAD_PROBE_UNAVAILABLE', text);
        }
        const target = selected?.port ?? serial?.selected;
        if (!target) throw new Error(serial?.message);
        assertSerialRetryDevice(serialRetryDevice, target);
        device = uploadDeviceKey(target);
        if (this.uploadDevices.has(device)) throw new Error(`设备正在被其他工程上传占用: ${target.name}`);
        session.serial.currentPort = target.name;
        session.serial.currentPortInfo = { ...target };
        this.uploadDevices.set(device, path);
        if (!selected && this.isActive(path)) {
          this.serial.currentPort = session.serial.currentPort;
          this.serial.currentPortInfo = session.serial.currentPortInfo;
        }
      }
      // Listing ports may refresh the session independently of the toolbar.
      const targetCurrent = () => assertTarget(session.serial);
      try {
        enteredUploader = true;
        const selectedPort = device ? captureSerialUploadDevice(session.serial.currentPort, session.serial.currentPortInfo) : undefined;
        const result = await uploader.upload(path, port, undefined, targetCurrent, signal, serialRetryDevice);
        return selectedPort && result?.state === 'done' ? { ...result, selectedPort } : result;
      } finally { if (device) this.uploadDevices.delete(device); }
    }).catch(error => {
      if (!enteredUploader && error && typeof error === 'object') {
        Object.assign(error, { uploadStarted: false, uploadOutcome: 'not-started' });
      }
      throw error;
    });
  }

  cancel(path: string, kind: 'build' | 'upload'): void {
    const session = this.sessions.get(this.key(path));
    if (!session) return;
    if (kind === 'upload' || session.busy === 'upload') session.injector.get(UploaderService).cancel();
    else session.injector.get(BuilderService).cancel();
  }
}
