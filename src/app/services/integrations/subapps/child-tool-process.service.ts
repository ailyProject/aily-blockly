import { isCmdTerminalOutput, type CmdPhysicalTerminal } from '../../core/platform/cmd-output';
import { Injectable, OnDestroy } from '@angular/core';
import { ChildToolConfig, getChildToolConfig } from '../../../configs/tool.config';
import { ConfigService } from '@core/preferences/public-api';
import { ProjectService } from '@domain/project/public-api';
import { appendProjectLog, type ProjectLogLevel } from '../../../utils/project-log.utils';
import { BehaviorSubject, distinctUntilChanged, map, Observable } from 'rxjs';
import { classifyRecordedChildToolRuntimeEntry } from './models/child-tool-runtime-entry';
import { runningSubappVersions } from './models/subapp-runtime-version';

export interface ChildToolHostInfo {
  url: string;
  origin?: string;
  wsUrl?: string;
  persistent?: boolean;
  projectRepairVersion?: number;
  operationRepairVersion?: number;
  shutdownUrl?: string;
  port?: number;
  pid?: number;
  apiServer?: string;
  /** Package-relative Node entry used to start this Runtime. */
  entry?: string;
  /** Absolute package root used as cwd for this Runtime. */
  packagePath?: string;
  /** Unique `pnpm dev` session served by this Runtime. */
  devSessionId?: string;
  /** Configuration of this running process, retained across catalog refreshes. */
  runtimeConfig?: ChildToolConfig;
}

export type ChildToolRuntimeState = 'unknown' | 'starting' | 'ready' | 'stopped' | 'error';
type BlocklyChatProbe = 'verified' | 'incompatible' | 'unavailable';

export interface ChildToolRuntimeSnapshot {
  toolId: string;
  version?: string;
  state: ChildToolRuntimeState;
  running: boolean;
  refCount: number;
  hostInfo: ChildToolHostInfo | null;
  error?: string;
  updatedAt: number;
}

export interface ChildToolProcessMessageEvent {
  toolId: string;
  streamId: string;
  message: Record<string, unknown>;
}

export interface ChildToolAcquireOptions {
  /** Keep the version selected when the user opened the UI while a background update was still pending. */
  deferPreparedUpdate?: boolean;
}

interface ChildToolBackendMessage {
  event?: string;
  data?: any;
}

interface SharedChildToolRuntime {
  toolId?: string;
  streamId?: string;
  hostInfo?: ChildToolHostInfo | null;
  running?: boolean;
  refCount?: number;
  exit?: { code: number | null; signal: string | null; expected: boolean; terminal?: CmdPhysicalTerminal };
}

interface ChildToolSession {
  leaseId: string;
  version: string;
  streamId: string;
  stdoutBuffer: string;
  stderrBuffer: string;
  removeListener: (() => void) | null;
  startPromise: Promise<ChildToolHostInfo> | null;
  readyResolve: ((value: ChildToolHostInfo) => void) | null;
  readyReject: ((reason?: any) => void) | null;
  running: boolean;
  hostInfo: ChildToolHostInfo | null;
  refCount: number;
  releaseTimer: ReturnType<typeof setTimeout> | null;
  recoveryTimer: ReturnType<typeof setTimeout> | null;
  recoveryAttempts: number;
  reconcilePromise: Promise<void> | null;
  expectedStopReason: 'release' | 'restart' | 'shutdown' | null;
}

const MAX_PENDING_PROCESS_MESSAGES_PER_TOOL = 32;

@Injectable({
  providedIn: 'root'
})
export class ChildToolProcessService implements OnDestroy {
  private sessions = new Map<string, ChildToolSession>();
  private readonly prewarmReleaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly releaseGraceMs = 15000;
  private readonly recoveryBaseDelayMs = 500;
  private readonly maxRecoveryAttempts = 3;
  private readonly runtimeSnapshots = new Map<string, ChildToolRuntimeSnapshot>();
  private readonly runtimeStatesSubject = new BehaviorSubject<readonly ChildToolRuntimeSnapshot[]>([]);
  private readonly processMessageListeners = new Map<
    string,
    Set<(message: Record<string, unknown>) => void>
  >();
  private readonly runtimeExitListeners = new Map<string, Set<() => void>>();
  private readonly pendingProcessMessages = new Map<
    string,
    Record<string, unknown>[]
  >();
  private removeProcessMessageListener: (() => void) | null = null;
  private removeSessionStateListener: (() => void) | null = null;
  private removeHostShutdownListener: (() => void) | null = null;
  private hostShuttingDown = false;
  private chatUpdateTask: Promise<'busy' | 'restarted'> | null = null;
  readonly runtimeStates$ = this.runtimeStatesSubject.asObservable();

  constructor(
    private configService: ConfigService,
    private projectService: ProjectService,
  ) {
    // DI may construct this service before ElectronService.init installs window aliases.
    const sessionApi = (window as any).electronAPI?.childToolSession || window['childToolSession'];
    this.removeHostShutdownListener = sessionApi?.onHostShutdown?.(() => {
      this.hostShuttingDown = true;
      for (const toolId of this.prewarmReleaseTimers.keys()) this.clearPrewarmRelease(toolId);
      for (const session of this.sessions.values()) {
        session.expectedStopReason = 'shutdown';
        this.cancelReleaseTimer(session);
        this.cancelRecovery(session, true);
      }
    }) || null;
    const onStateChanged = sessionApi?.onStateChanged;
    if (typeof onStateChanged === 'function') {
      this.removeSessionStateListener = onStateChanged((payload: unknown) => {
        this.reconcileSharedRuntimeStates(payload);
      });
    }
  }

  async acquire(toolId: string, options: ChildToolAcquireOptions = {}): Promise<ChildToolHostInfo> {
    if (toolId === 'aily-chat' && this.chatUpdateTask) await this.chatUpdateTask;
    const config = this.requireConfig(toolId);
    if (config.runtime?.processMessagePort) {
      if (
        !window['childToolSession']?.sendMessage
        || !window['childToolSession']?.onMessage
      ) {
        throw new Error('Electron child tool process message bridge is not available');
      }
      this.ensureProcessMessageListener();
    }
    const session = this.ensureSession(config.id);
    const reacquiringIdleRuntime = session.refCount === 0 && session.releaseTimer !== null;
    this.cancelReleaseTimer(session);
    session.refCount += 1;
    this.publishRuntimeState(
      config.id,
      session.running && session.hostInfo ? 'ready' : 'starting',
      session,
    );

    try {
      const hostInfo = await this.startSession(config, session, options, reacquiringIdleRuntime);
      this.publishRuntimeState(config.id, 'ready', session);
      return hostInfo;
    } catch (error) {
      session.refCount = Math.max(0, session.refCount - 1);
      this.publishRuntimeState(config.id, 'error', session, error);
      throw error;
    }
  }

  async release(toolId: string): Promise<void> {
    const config = getChildToolConfig(toolId);
    const session = this.sessions.get(toolId);
    if (!config || !session) return;

    session.refCount = Math.max(0, session.refCount - 1);
    this.publishRuntimeState(
      config.id,
      session.running && session.hostInfo ? 'ready' : 'stopped',
      session,
    );
    if (session.refCount === 0) {
      this.cancelRecovery(session);
      this.scheduleRelease(config, session);
    }
  }

  async ensureRunning(toolId: string): Promise<ChildToolHostInfo> {
    if (toolId === 'aily-chat' && this.chatUpdateTask) await this.chatUpdateTask;
    const config = this.requireConfig(toolId);
    const session = this.sessions.get(config.id);
    if (!session || session.refCount === 0) {
      throw new Error(`Child tool has no active lease: ${toolId}`);
    }
    const streamId = session.streamId;
    const runtimes: SharedChildToolRuntime[] = await window['childToolSession'].list();
    if (session.reconcilePromise) await session.reconcilePromise;
    if (this.sessions.get(config.id) !== session || session.refCount === 0) {
      throw new Error(`Child tool lease was released: ${toolId}`);
    }
    if (!session.startPromise && session.streamId === streamId
      && !runtimes.some(runtime => runtime.toolId === config.id
        && runtime.streamId === streamId && runtime.running)) {
      this.handleClose(session);
    }
    this.cancelRecovery(session, true);
    try {
      const hostInfo = await this.startSession(config, session);
      this.publishRuntimeState(config.id, 'ready', session);
      return hostInfo;
    } catch (error) {
      this.publishRuntimeState(config.id, 'error', session, error);
      throw error;
    }
  }

  async prewarm(toolId: string, holdMs = 90000): Promise<ChildToolHostInfo> {
    const config = this.requireConfig(toolId);
    const normalizedHoldMs = Math.max(this.releaseGraceMs, Math.min(5 * 60 * 1000, Math.round(holdMs)));
    const existingTimer = this.prewarmReleaseTimers.get(config.id);
    const existingSession = this.sessions.get(config.id);
    if (existingTimer && existingSession?.running && existingSession.hostInfo) {
      clearTimeout(existingTimer);
      this.schedulePrewarmRelease(config.id, normalizedHoldMs);
      return existingSession.hostInfo;
    }

    if (existingTimer) {
      clearTimeout(existingTimer);
      this.prewarmReleaseTimers.delete(config.id);
      await this.release(config.id);
    }

    const hostInfo = await this.acquire(config.id);
    this.schedulePrewarmRelease(config.id, normalizedHoldMs);
    return hostInfo;
  }

  get chatUpdateInProgress(): boolean {
    return this.chatUpdateTask != null;
  }

  /** Never use forceStopSession here. Explicit restarts can replace a shared
   * process and fall back to kill, even when another view is working. */
  async restartChatIfIdle(
    running: string,
    target: string,
    surfaceCount: number,
    confirmIdle: () => Promise<boolean>,
  ): Promise<'busy' | 'absent' | 'restarted'> {
    const toolId = 'aily-chat';
    if (surfaceCount > 1 || this.hostShuttingDown || this.chatUpdateTask) return 'busy';
    const api = window['childToolSession'];
    const rows: SharedChildToolRuntime[] = await api.list().catch(() => null);
    if (!Array.isArray(rows)) return 'busy';
    const row = rows.find(item => item.toolId === toolId && item.running);
    if (!row?.streamId || row.hostInfo?.runtimeConfig?.version !== running) return 'absent';
    const current = this.sessions.get(toolId);
    const eligible = () => !this.hostShuttingDown && !this.chatUpdateTask
      && this.sessions.get(toolId) === current && !current?.startPromise && !current?.reconcilePromise
      && !current?.expectedStopReason && !current?.recoveryTimer
      && (current?.refCount ?? 0) === surfaceCount + Number(this.prewarmReleaseTimers.has(toolId))
      && (current ? current.running && current.streamId === row.streamId && row.refCount === 1 : row.refCount === 0);
    if (!eligible() || !await confirmIdle() || !eligible()) return 'busy';

    const config = this.requireConfig(toolId);
    const leaseId = current?.leaseId ?? this.createLeaseId(toolId);
    const subapps = (window as any).electronAPI?.subapps;
    let prepared: { config: ChildToolConfig; token: string } | undefined;
    try {
      if (this.requiresBlocklyChat(config)) {
        if (!subapps?.prepareLaunch || !config.catalogId) return 'busy';
        // Keep the old Runtime available while Electron verifies the new package.
        prepared = await subapps.prepareLaunch({
          id: config.catalogId,
          chatUpdate: {
            from: running, to: target, packagePath: row.hostInfo.runtimeConfig.packagePath,
            streamId: row.streamId, leaseId,
          },
        });
        if (!prepared || prepared.config.version !== target || !prepared.config.blocklyChatFingerprint
          || !eligible() || !await confirmIdle() || !eligible()) return 'busy';
      }

      const session = current ?? this.ensureSession(toolId);
      session.leaseId = leaseId;
      this.cancelReleaseTimer(session);
      const task = prepared
        ? this.replaceIdleBlocklyChat(session, prepared)
        : this.replaceIdleChat(config, session, row.streamId);
      this.chatUpdateTask = task;
      try {
        return await task;
      } finally {
        this.chatUpdateTask = null;
        const active = this.sessions.get(toolId);
        if (active && !active.refCount) {
          if (active.running) this.scheduleRelease(config, active);
          else this.sessions.delete(toolId);
        }
      }
    } finally {
      if (prepared) await subapps.finishLaunch(prepared.token);
    }
  }

  private async replaceIdleBlocklyChat(
    previous: ChildToolSession,
    prepared: { config: ChildToolConfig; token: string },
  ): Promise<'busy' | 'restarted'> {
    const { config, token } = prepared;
    const next: ChildToolSession = {
      ...previous,
      streamId: '', hostInfo: null, running: false, version: config.version || '',
      removeListener: null, readyResolve: null, readyReject: null,
      releaseTimer: null, recoveryTimer: null, reconcilePromise: null, startPromise: null,
    };
    try {
      await this.startServer(config, next, token);
      if (!next.running || this.hostShuttingDown || this.sessions.get(config.id) !== previous) {
        await this.stopSession(config, next, this.hostShuttingDown ? 'shutdown' : 'release');
        return 'busy';
      }
      next.refCount = previous.refCount;
      this.cancelReleaseTimer(previous);
      this.cancelRecovery(previous, true);
      this.handleClose(previous);
      this.sessions.set(config.id, next);
      this.publishRuntimeState(config.id, 'ready', next);
      return 'restarted';
    } catch (error) {
      if (error instanceof Error && error.message.includes('CHAT_UPDATE_BUSY')) return 'busy';
      if (!previous.running) this.scheduleRecovery(config, previous, String(error));
      throw error;
    }
  }

  private async replaceIdleChat(
    config: ChildToolConfig,
    session: ChildToolSession,
    streamId: string,
  ): Promise<'busy' | 'restarted'> {
    // The main process marks an actual stop as expected. A crash while it
    // probes idle state must still trigger normal recovery.
    const result = await window['childToolSession'].restart({
      toolId: config.id, streamId, leaseId: session.leaseId, onlyIfIdle: true,
    }).catch(() => null);
    if (!result?.success) return 'busy';

    if (this.hostShuttingDown || this.sessions.get(config.id) !== session) return 'busy';
    this.handleClose(session);
    this.publishRuntimeState(config.id, 'starting', session);
    try {
      // Use the same local version selection and verification as a cold start.
      await this.startSession(config, session);
      this.publishRuntimeState(config.id, 'ready', session);
      return 'restarted';
    } catch (error) {
      this.publishRuntimeState(config.id, 'error', session, error);
      this.scheduleRecovery(config, session, String(error));
      throw error;
    }
  }

  async restart(toolId: string): Promise<ChildToolHostInfo> {
    if (toolId === 'aily-chat' && this.chatUpdateTask) await this.chatUpdateTask;
    const config = this.requireConfig(toolId);
    const session = this.ensureSession(config.id);
    this.cancelReleaseTimer(session);
    this.cancelRecovery(session, true);
    this.publishRuntimeState(config.id, 'starting', session);
    try {
      await this.forceStopSession(config, session, 'restart');
      const hostInfo = await this.startSession(config, session);
      this.publishRuntimeState(config.id, 'ready', session);
      return hostInfo;
    } catch (error) {
      this.publishRuntimeState(config.id, 'error', session, error);
      throw error;
    }
  }

  async stop(toolId: string): Promise<void> {
    const config = getChildToolConfig(toolId);
    const session = this.sessions.get(toolId);
    if (config && session) {
      this.clearPrewarmRelease(config.id);
      this.cancelReleaseTimer(session);
      this.cancelRecovery(session, true);
      await this.stopSession(config, session, 'shutdown');
      this.sessions.delete(toolId);
      this.publishRuntimeState(config.id, 'stopped', session);
      return;
    }
    this.publishRuntimeState(config?.id || toolId, 'stopped');
  }

  async forceStop(toolId: string): Promise<void> {
    const config = getChildToolConfig(toolId);
    const normalizedToolId = config?.id || toolId;
    const session = this.sessions.get(normalizedToolId);
    if (config && session) {
      this.clearPrewarmRelease(normalizedToolId);
      this.cancelReleaseTimer(session);
      this.cancelRecovery(session, true);
      await this.forceStopSession(config, session, 'shutdown');
      this.sessions.delete(normalizedToolId);
      this.publishRuntimeState(normalizedToolId, 'stopped', session);
      return;
    }

    const result = await window['childToolSession']?.stop?.(normalizedToolId);
    if (result?.success !== true && result?.reason !== 'not-found') {
      throw new Error(`${normalizedToolId} related process tree could not be stopped`);
    }
    this.publishRuntimeState(normalizedToolId, 'stopped');
  }

  async stopAll(): Promise<void> {
    for (const toolId of this.prewarmReleaseTimers.keys()) {
      this.clearPrewarmRelease(toolId);
    }
    const entries = Array.from(this.sessions.entries());
    for (const [toolId, session] of entries) {
      const config = getChildToolConfig(toolId);
      if (config) {
        this.cancelReleaseTimer(session);
        this.cancelRecovery(session, true);
        await this.stopSession(config, session, 'shutdown');
      }
      this.sessions.delete(toolId);
      this.publishRuntimeState(toolId, 'stopped', session);
    }
  }

  /** The host also tracks background processes and tools owned by other windows. */
  observeRunningVersions(): Observable<ReadonlyMap<string, string>> {
    return new Observable(subscriber => {
      const api = window['childToolSession'];
      if (!api?.onStateChanged || !api.list) return;
      const publish = (sessions: SharedChildToolRuntime[]) => subscriber.next(runningSubappVersions(sessions));

      let receivedUpdate = false;
      const unsubscribe = api.onStateChanged((sessions: SharedChildToolRuntime[]) => {
        receivedUpdate = true;
        publish(sessions);
      });
      // A registration or exit can overtake the initial IPC response.
      void api.list().then((sessions: SharedChildToolRuntime[]) => {
        if (!receivedUpdate && !subscriber.closed) publish(sessions);
      }, () => { /* Keep using local state until the next host event. */ });
      return unsubscribe;
    });
  }

  observeRuntime(toolId: string): Observable<ChildToolRuntimeSnapshot> {
    const id = String(toolId || '').trim();
    return this.runtimeStates$.pipe(
      map(() => this.getRuntimeSnapshot(id)),
      distinctUntilChanged((previous, current) =>
        previous.state === current.state
        && previous.version === current.version
        && previous.running === current.running
        && previous.refCount === current.refCount
        && previous.hostInfo?.url === current.hostInfo?.url
        && previous.hostInfo?.pid === current.hostInfo?.pid
        && previous.hostInfo?.entry === current.hostInfo?.entry
        && previous.hostInfo?.packagePath === current.hostInfo?.packagePath
        && previous.error === current.error),
    );
  }

  getRuntimeSnapshot(toolId: string): ChildToolRuntimeSnapshot {
    const id = String(toolId || '').trim();
    return this.runtimeSnapshots.get(id) || {
      toolId: id,
      version: undefined,
      state: 'unknown',
      running: false,
      refCount: 0,
      hostInfo: null,
      updatedAt: 0,
    };
  }

  onMessage(
    toolId: string,
    listener: (message: Record<string, unknown>) => void,
  ): () => void {
    const config = this.requireConfig(toolId);
    if (!config.runtime?.processMessagePort) {
      throw new Error(`Child tool does not declare a process message port: ${toolId}`);
    }
    if (typeof listener !== 'function') {
      throw new TypeError('Child tool process message listener must be a function');
    }
    this.ensureProcessMessageListener();
    let listeners = this.processMessageListeners.get(config.id);
    if (!listeners) {
      listeners = new Set();
      this.processMessageListeners.set(config.id, listeners);
    }
    listeners.add(listener);
    const pending = this.pendingProcessMessages.get(config.id) || [];
    this.pendingProcessMessages.delete(config.id);
    if (pending.length) {
      queueMicrotask(() => {
        if (!this.processMessageListeners.get(config.id)?.has(listener)) return;
        for (const message of pending) {
          this.deliverProcessMessage(config.id, listener, message);
        }
      });
    }
    return () => {
      listeners?.delete(listener);
      if (listeners?.size === 0) this.processMessageListeners.delete(config.id);
    };
  }

  /** Bind sends and physical exit to the currently leased Runtime generation. */
  bindRuntimeGeneration(toolId: string, onExit: () => void): {
    dispose: () => void;
    sendMessage: (message: Record<string, unknown>) => Promise<void>;
  } {
    const config = this.requireConfig(toolId);
    const session = this.sessions.get(config.id);
    if (!session?.running || !session.streamId) {
      throw new Error(`Child tool Runtime is not running: ${toolId}`);
    }
    const streamId = session.streamId;
    const listeners = this.runtimeExitListeners.get(streamId) ?? new Set<() => void>();
    listeners.add(onExit);
    this.runtimeExitListeners.set(streamId, listeners);
    return {
      dispose: () => {
        listeners.delete(onExit);
        if (listeners.size === 0) this.runtimeExitListeners.delete(streamId);
      },
      sendMessage: message => this.sendMessage(toolId, message, streamId),
    };
  }

  async sendMessage(toolId: string, message: Record<string, unknown>, streamId?: string): Promise<void> {
    const config = this.requireConfig(toolId);
    if (!config.runtime?.processMessagePort) {
      throw new Error(`Child tool does not declare a process message port: ${toolId}`);
    }
    const session = this.sessions.get(config.id);
    if (!session?.running || !session.streamId || (streamId && session.streamId !== streamId)) {
      throw new Error(`Child tool process message port is not ready: ${toolId}`);
    }
    const result = await window['childToolSession']?.sendMessage?.({
      toolId: config.id,
      streamId: session.streamId,
      leaseId: session.leaseId,
      message,
    });
    if (!result?.success) {
      throw new Error(
        `Child tool process message failed: ${result?.reason || 'message-port-unavailable'}`,
      );
    }
  }

  ngOnDestroy(): void {
    this.removeProcessMessageListener?.();
    this.removeProcessMessageListener = null;
    this.removeSessionStateListener?.();
    this.removeSessionStateListener = null;
    this.removeHostShutdownListener?.();
    this.removeHostShutdownListener = null;
    this.processMessageListeners.clear();
    this.pendingProcessMessages.clear();
    this.runtimeExitListeners.clear();
    for (const toolId of this.prewarmReleaseTimers.keys()) {
      this.clearPrewarmRelease(toolId);
    }
    for (const session of this.sessions.values()) this.cancelRecovery(session, true);
    void this.stopAll();
  }

  private requireConfig(toolId: string): ChildToolConfig {
    const config = getChildToolConfig(toolId);
    if (!config) {
      throw new Error(`Child tool is not registered: ${toolId}`);
    }
    return config;
  }

  private ensureSession(toolId: string): ChildToolSession {
    let session = this.sessions.get(toolId);
    if (!session) {
      session = {
        leaseId: this.createLeaseId(toolId),
        version: '',
        streamId: '',
        stdoutBuffer: '',
        stderrBuffer: '',
        removeListener: null,
        startPromise: null,
        readyResolve: null,
        readyReject: null,
        running: false,
        hostInfo: null,
        refCount: 0,
        releaseTimer: null,
        recoveryTimer: null,
        recoveryAttempts: 0,
        reconcilePromise: null,
        expectedStopReason: null
      };
      this.sessions.set(toolId, session);
    }
    return session;
  }

  private scheduleRelease(config: ChildToolConfig, session: ChildToolSession): void {
    if (session.releaseTimer) {
      return;
    }

    this.log(config, 'release scheduled', {
      graceMs: this.releaseGraceMs,
      port: session.hostInfo?.port,
      pid: session.hostInfo?.pid
    });

    session.releaseTimer = setTimeout(() => {
      session.releaseTimer = null;
      if (session.refCount > 0) {
        return;
      }

      void this.stopSession(config, session, 'release').finally(() => {
        if (session.refCount === 0) {
          this.sessions.delete(config.id);
        }
      });
    }, this.releaseGraceMs);
  }

  private schedulePrewarmRelease(toolId: string, holdMs: number): void {
    const timer = setTimeout(() => {
      if (this.prewarmReleaseTimers.get(toolId) !== timer) return;
      this.prewarmReleaseTimers.delete(toolId);
      void this.release(toolId);
    }, holdMs);
    this.prewarmReleaseTimers.set(toolId, timer);
  }

  private clearPrewarmRelease(toolId: string): void {
    const timer = this.prewarmReleaseTimers.get(toolId);
    if (!timer) return;
    clearTimeout(timer);
    this.prewarmReleaseTimers.delete(toolId);
  }

  private cancelReleaseTimer(session: ChildToolSession): void {
    if (!session.releaseTimer) {
      return;
    }

    clearTimeout(session.releaseTimer);
    session.releaseTimer = null;
  }

  private cancelRecovery(session: ChildToolSession, resetAttempts = false): void {
    if (session.recoveryTimer) {
      clearTimeout(session.recoveryTimer);
      session.recoveryTimer = null;
    }
    if (resetAttempts) session.recoveryAttempts = 0;
  }

  private async startSession(
    config: ChildToolConfig,
    session: ChildToolSession,
    options: ChildToolAcquireOptions = {},
    reacquiringIdleRuntime = false,
  ): Promise<ChildToolHostInfo> {
    this.assertUiRuntime(config);
    this.ensureSessionStateListener();
    if (this.hostShuttingDown) throw new Error('Host is shutting down');
    // An idle development Runtime may still point at a different checkout during the release grace period.
    const devSessionId = reacquiringIdleRuntime && session.running
      ? this.readDevelopmentSessionId(config.packagePath) : '';
    const staleDevelopmentRuntime = devSessionId && session.hostInfo?.devSessionId !== devSessionId;
    if (session.running && session.hostInfo && !staleDevelopmentRuntime && !session.startPromise) {
      return session.hostInfo;
    }

    if (!session.startPromise) {
      session.version = config.version || '';
      session.startPromise = staleDevelopmentRuntime
        ? this.stopSession(config, session, 'restart').then(() => this.startOrAcquireSession(config, session, options))
        : this.startOrAcquireSession(config, session, options);
    }

    const startPromise = session.startPromise;
    try {
      return await startPromise;
    } finally {
      if (session.startPromise === startPromise) {
        session.startPromise = null;
      }
    }
  }

  private async startOrAcquireSession(
    config: ChildToolConfig,
    session: ChildToolSession,
    options: ChildToolAcquireOptions = {},
  ): Promise<ChildToolHostInfo> {
    const api = (window as any).electronAPI?.subapps;
    const requiresVerifiedChat = this.requiresBlocklyChat(config);
    if (!requiresVerifiedChat) {
      const sharedHostInfo = await this.acquireSharedSession(config, session);
      if (sharedHostInfo) return sharedHostInfo;
    } else if (!config.catalogId || !api?.prepareLaunch) {
      throw new Error('Blockly Chat compatibility check is unavailable');
    }
    if (!config.catalogId || !api?.prepareLaunch) return this.startServer(config, session);

    let canReselect = true;
    while (true) {
      const prepared = await api.prepareLaunch({
        id: config.catalogId,
        deferPreparedUpdate: options.deferPreparedUpdate === true,
      });
      try {
        if (this.hostShuttingDown) throw new Error('Host is shutting down');
        const latestConfig = prepared.config as ChildToolConfig;
        if (requiresVerifiedChat && !latestConfig.blocklyChatFingerprint) {
          throw new Error('Blockly Chat compatibility check did not select a verified package');
        }
        session.version = latestConfig.version || '';
        // A concurrent window may have registered a Runtime during selection.
        const readySession = await this.acquireSharedSession(latestConfig, session);
        if (readySession) return readySession;
        return await this.startServer(latestConfig, session, prepared.token);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!canReselect || this.hostShuttingDown || !/SUBAPP_LAUNCH_(?:CHANGED|EXPIRED)\b/.test(message)) throw error;
        canReselect = false;
      } finally {
        await api.finishLaunch(prepared.token);
      }
    }
  }

  private async stopSession(
    config: ChildToolConfig,
    session: ChildToolSession,
    reason: 'release' | 'restart' | 'shutdown' = 'release'
  ): Promise<void> {
    const streamId = session.streamId;
    if (!streamId && !session.running) {
      this.publishRuntimeState(config.id, reason === 'restart' ? 'starting' : 'stopped', session);
      return;
    }

    session.expectedStopReason = reason;
    try {
      this.rejectReady(session, new Error(`${config.id} startup stopped: ${reason}`));
      if (streamId) {
        const result = await window['childToolSession']?.release?.({
          toolId: config.id,
          streamId,
          leaseId: session.leaseId,
        });
        if (!result?.success && result?.reason !== 'lease-not-found' && session.removeListener) {
          await window['cmd']?.kill?.(streamId);
        }
      }
    } finally {
      this.handleClose(session);
      this.publishRuntimeState(config.id, reason === 'restart' ? 'starting' : 'stopped', session);
    }
  }

  private async forceStopSession(
    config: ChildToolConfig,
    session: ChildToolSession,
    reason: 'restart' | 'shutdown'
  ): Promise<void> {
    const streamId = session.streamId;
    session.expectedStopReason = reason;
    this.rejectReady(session, new Error(`${config.id} startup stopped: ${reason}`));

    const stopGlobally = () => reason === 'restart'
      ? window['childToolSession']?.restart?.({
        toolId: config.id,
        streamId,
        leaseId: session.leaseId,
        restartShared: true,
      })
      : window['childToolSession']?.stop?.(config.id);

    let result: any;
    try {
      result = await stopGlobally();
    } catch (error) {
      this.logError(config, 'global process-tree stop failed', error);
    }

    if (result?.reason === 'shared-runtime-in-use') {
      session.expectedStopReason = null;
      throw new Error(`${config.id} Runtime is in use by another window`);
    }
    if (result?.reason === 'owner-not-authorized' || result?.reason === 'stale-session') {
      session.expectedStopReason = null;
      throw new Error(`${config.id} Runtime restart rejected: ${result.reason}`);
    }
    if (result?.success !== true && result?.reason !== 'not-found' && streamId
      && (reason === 'shutdown' || session.removeListener)) {
      await window['cmd']?.kill?.(streamId);
      try {
        result = await stopGlobally();
      } catch (error) {
        this.logError(config, 'global process-tree stop verification failed', error);
      }
    }

    if (result?.success !== true && result?.reason !== 'not-found') {
      session.expectedStopReason = null;
      throw new Error(`${config.id} related process tree could not be stopped`);
    }

    this.handleClose(session);
    this.publishRuntimeState(config.id, reason === 'restart' ? 'starting' : 'stopped', session);
  }

  private async acquireSharedSession(config: ChildToolConfig, session: ChildToolSession): Promise<ChildToolHostInfo | null> {
    const sharedSession = await window['childToolSession']?.acquire?.({
      toolId: config.id,
      leaseId: session.leaseId,
    });
    const hostInfo = sharedSession?.hostInfo as ChildToolHostInfo | undefined;
    if (!hostInfo?.url) {
      return null;
    }

    if (config.blocklyChatFingerprint) {
      const result = await this.probeBlocklyChat(config, hostInfo, true);
      const streamId = String(sharedSession.streamId || '');
      if (result === 'incompatible') {
        this.log(config, 'replace shared Chat without matching ABS capability or build fingerprint', { streamId });
        await this.discardIncompatibleSharedSession(config, session, sharedSession, true);
        return null;
      }
      if (result !== 'verified') {
        await window['childToolSession']?.release?.({ toolId: config.id, streamId, leaseId: session.leaseId });
        throw new Error('The shared Chat could not confirm that it is ready');
      }
    }

    const selectedApiServer = this.selectedApiServerFor(config);
    const sharedApiServer = this.normalizeApiServer(hostInfo.apiServer);
    if (selectedApiServer && sharedApiServer !== selectedApiServer) {
      this.log(config, 'discard shared session with stale service region', {
        selectedApiServer,
        sharedApiServer: sharedApiServer || null,
        streamId: String(sharedSession.streamId || ''),
      });
      await this.discardIncompatibleSharedSession(config, session, sharedSession);
      return null;
    }

    // A registered Runtime retains the package and UI version it started with.
    // An activated update is selected only after the last owner releases it.
    const pinnedVersion = hostInfo.runtimeConfig?.version;
    const versionChanged = pinnedVersion && config.version && pinnedVersion !== config.version;
    if (!versionChanged && await this.sharedSessionUsesStaleEntry(config, hostInfo, String(sharedSession.streamId || ''))) {
      this.log(config, 'discard shared session with stale package entry', {
        expectedEntry: config.entry || 'index.js',
        packagePath: config.packagePath || null,
        streamId: String(sharedSession.streamId || ''),
      });
      await this.discardIncompatibleSharedSession(config, session, sharedSession);
      return null;
    }

    session.streamId = String(sharedSession.streamId || '');
    session.hostInfo = hostInfo;
    session.version = hostInfo.runtimeConfig?.version || session.version;
    session.running = true;
    this.publishRuntimeState(config.id, 'ready', session);
    this.log(config, 'shared session acquired', this.sanitizeHostInfo(hostInfo));
    return hostInfo;
  }

  private async discardIncompatibleSharedSession(
    config: ChildToolConfig, session: ChildToolSession, shared: any, replaceIncompatibleChat = false,
  ): Promise<void> {
    const streamId = String(shared.streamId || '');
    if (Number(shared.refCount) > 1 && !replaceIncompatibleChat) {
      await window['childToolSession']?.release?.({ toolId: config.id, streamId, leaseId: session.leaseId });
      throw new Error(`${config.id} Runtime is in use by another window; close it before changing its service region or development entry`);
    }
    const stopped = await window['childToolSession']?.restart?.({
      toolId: config.id,
      streamId,
      leaseId: session.leaseId,
      ...(replaceIncompatibleChat ? { restartShared: true } : {}),
    });
    if (stopped?.success !== true && stopped?.reason !== 'not-found') {
      await window['childToolSession']?.release?.({ toolId: config.id, streamId, leaseId: session.leaseId });
      throw new Error(`${config.id} Runtime could not be safely replaced: ${stopped?.reason || 'unknown error'}`);
    }
  }

  private async sharedSessionUsesStaleEntry(
    config: ChildToolConfig,
    hostInfo: ChildToolHostInfo,
    streamId: string,
  ): Promise<boolean> {
    const expectedEntry = String(config.entry || 'index.js').replace(/\\/g, '/');
    const recordedEntry = String(hostInfo.entry || '').replace(/\\/g, '/');
    const recordedPackagePath = String(hostInfo.packagePath || '').replace(/\\/g, '/');
    const expectedPackagePath = String(config.packagePath || '').replace(/\\/g, '/');
    const expectedDevSessionId = this.readDevelopmentSessionId(config.packagePath);
    const recordedEntryState = classifyRecordedChildToolRuntimeEntry({
      expectedEntry,
      expectedPackagePath,
      ...(expectedDevSessionId ? { expectedDevSessionId } : {}),
      recordedEntry,
      recordedPackagePath,
      ...(hostInfo.devSessionId ? { recordedDevSessionId: hostInfo.devSessionId } : {}),
    });
    if (recordedEntryState === 'stale') return true;
    // Modern registrations carry both canonical fields. Trust that metadata:
    // Electron's process inventory may expose only `command: "node"`, without
    // argv, so applying the legacy command-string fallback here would falsely
    // restart a healthy shared Runtime every time another renderer attaches.
    if (recordedEntryState === 'current') return false;

    try {
      const listed = await window['childToolSession']?.list?.();
      const rows = Array.isArray(listed) ? listed : [];
      const row = rows.find((item: any) => String(item?.toolId || '') === config.id
        || String(item?.streamId || '') === streamId);
      const command = String(row?.command || '').replace(/\\/g, '/');
      if (!command) return false;
      // Older persistent Runtimes were started as .../server/index.js before the
      // package-root index.js supervisor entry. Reuse would keep a dead UI.
      if (command.includes(`/${expectedEntry} `) || command.endsWith(`/${expectedEntry}`)) {
        return false;
      }
      if (expectedEntry === 'index.js' && /\/server\/index\.js(?:\s|$)/.test(command)) {
        return true;
      }
      if (expectedPackagePath && !command.includes(expectedPackagePath)) {
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  private readDevelopmentSessionId(packagePath: string | undefined): string {
    const fsApi = window['fs'];
    const pathApi = window['path'];
    if (!packagePath || !fsApi?.existsSync || !fsApi?.readFileSync || !pathApi?.join) return '';

    const markerPath = pathApi.join(packagePath, '.aily-dev.json');
    if (!fsApi.existsSync(markerPath)) return '';
    try {
      const marker = JSON.parse(fsApi.readFileSync(markerPath, 'utf8'));
      return typeof marker?.devSessionId === 'string' ? marker.devSessionId.trim() : '';
    } catch {
      return '';
    }
  }

  private assertUiRuntime(config: ChildToolConfig): void {
    if (config.runtime?.headless) {
      throw new Error(`${config.id} is headless; use its native runtime integration, not the UI launcher`);
    }
  }

  private requiresBlocklyChat(config: ChildToolConfig): boolean {
    return config.id === 'aily-chat' && this.configService?.isCoderProduct?.() === false;
  }

  private async verifyBlocklyChat(config: ChildToolConfig, hostInfo: ChildToolHostInfo): Promise<boolean> {
    return await this.probeBlocklyChat(config, hostInfo) === 'verified';
  }

  private async probeBlocklyChat(
    config: ChildToolConfig, hostInfo: ChildToolHostInfo, retryUnavailable = false,
  ): Promise<BlocklyChatProbe> {
    const fingerprint = config.blocklyChatFingerprint;
    const api = (window as any).electronAPI?.subapps;
    if (!fingerprint) return 'unavailable';
    try {
      return await api?.verifyBlocklyChat?.({ url: hostInfo.url, fingerprint, retryUnavailable }) ?? 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  private async startServer(config: ChildToolConfig, session: ChildToolSession, subappLaunchToken?: string): Promise<ChildToolHostInfo> {
    // prepareLaunch may have selected a newer package than startSession saw.
    this.assertUiRuntime(config);
    const cmd = window['cmd'];
    const pathApi = window['path'];
    const fsApi = window['fs'];

    if (!cmd?.run || !cmd?.onData) {
      throw new Error('Electron command bridge is not available');
    }
    if (
      config.runtime?.processMessagePort
      && (
        !window['childToolSession']?.sendMessage
        || !window['childToolSession']?.onMessage
      )
    ) {
      throw new Error('Electron child tool process message bridge is not available');
    }
    this.ensureProcessMessageListener();

    if (!pathApi?.getAilyChildPath || !pathApi?.join) {
      throw new Error('aily child path API is not available');
    }

    const childPath = pathApi.getAilyChildPath();
    const childDir = config.childDir || pathApi.join('tools', config.id);
    const projectPath = config.packagePath || pathApi.join(childPath, childDir);
    const scriptPath = pathApi.join(projectPath, config.entry || 'index.js');
    const uiPath = pathApi.join(projectPath, config.uiIndex || pathApi.join('ui', 'index.html'));
    const hostApiServer = this.normalizeApiServer(this.configService.getCurrentApiServer());
    const parentOrigin = this.resolveParentOrigin();
    if (this.requiresSelectedApiServer(config) && !hostApiServer) {
      throw new Error(`${config.id} requires the API server selected by the host service-region dialog`);
    }

    this.log(config, 'resolve paths', {
      childPath,
      childDir,
      projectPath,
      scriptPath,
      uiPath
    });

    if (!subappLaunchToken && fsApi?.existsSync && !fsApi.existsSync(scriptPath)) {
      const message = `${config.id} backend was not found: ${scriptPath}`;
      this.logError(config, 'backend missing', message);
      throw new Error(message);
    }

    if (!subappLaunchToken && fsApi?.existsSync && !fsApi.existsSync(uiPath)) {
      const message = `${config.id} UI was not found: ${uiPath}`;
      this.logError(config, 'UI missing', message);
      throw new Error(message);
    }

    this.pendingProcessMessages.delete(config.id);
    const streamId = `child_tool_${config.id.replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    session.streamId = streamId;
    session.expectedStopReason = null;
    session.stdoutBuffer = '';
    session.stderrBuffer = '';
    this.log(config, 'spawn server', {
      command: 'node',
      args: [scriptPath, 'serve', '--host', '127.0.0.1', '--port', '0'],
      cwd: projectPath,
      streamId
    });

    let reportedReady = false;
    const readyPromise = new Promise<ChildToolHostInfo>((resolve, reject) => {
      session.readyResolve = value => {
        reportedReady = true;
        resolve(value);
      };
      session.readyReject = reject;
    });

    session.removeListener = cmd.onData(streamId, (output: any) => {
      this.handleProcessOutput(config, session, streamId, output);
    });

    let timeout: ReturnType<typeof setTimeout> | undefined;
    let waitingForDispatch = true;
    try {
      let rejectStartup!: (reason: Error) => void;
      const startupDeadline = new Promise<never>((_resolve, reject) => { rejectStartup = reject; });
      const interval = config.startupTimeoutMs || 8000;
      const expire = () => {
        const detail = reportedReady ? 'server startup was not acknowledged' : 'server did not report ready';
        const reason = `${config.id} ${detail}${this.formatBufferedStderr(session)}`;
        this.logError(config, 'startup timeout', reason);
        rejectStartup(new Error(reason));
      };
      const checkDispatch = async () => {
        if (reportedReady || !subappLaunchToken || !cmd.status) return expire();
        // A same-package publication may legitimately hold dispatch. Only
        // renew while the host still owns this exact, not-yet-spawned stream.
        // A lost status reply must not leave the launch waiting forever either.
        timeout = setTimeout(expire, interval);
        try {
          const status = await cmd.status(streamId);
          if (!waitingForDispatch || reportedReady) return;
          if (status?.streamId === streamId && status.state === 'starting' && status.ownershipReleased === false) {
            clearTimeout(timeout);
            timeout = setTimeout(checkDispatch, interval);
          }
        } catch { /* Keep the acknowledgement deadline. */ }
      };
      timeout = setTimeout(checkDispatch, interval);
      const launch = Promise.resolve(cmd.run({
        command: 'node',
        args: [scriptPath, 'serve', '--host', '127.0.0.1', '--port', '0'],
        cwd: projectPath,
        streamId,
        subappLaunchToken,
        shellProfile: false,
        ...(config.runtime?.processMessagePort
          ? { messagePort: config.runtime.processMessagePort }
          : {}),
        env: {
          AILY_CHILD_TOOL: '1',
          AILY_CHILD_TOOL_ID: config.id,
          ...(parentOrigin
            ? { AILY_CHILD_TOOL_PARENT_ORIGIN: parentOrigin }
            : {}),
          ...(config.env || {}),
          ...(hostApiServer ? { AILY_API_SERVER: hostApiServer } : {})
        }
      })).then(result => {
        if (!waitingForDispatch) return;
        waitingForDispatch = false;
        clearTimeout(timeout);
        if (!result?.success) {
          if (result?.code === 'CHAT_UPDATE_BUSY') throw new Error('CHAT_UPDATE_BUSY');
          const message = result?.error || `Failed to start ${config.id} server`;
          this.logError(config, 'spawn failed', { message, result });
          throw new Error(message);
        }
        // Measure runtime readiness from host dispatch. Installation or a
        // same-package publication has its own lifecycle and never spends this budget.
        timeout = setTimeout(expire, interval);
      });
      const [hostInfo] = await Promise.race([Promise.all([readyPromise, launch]), startupDeadline]);
      clearTimeout(timeout);
      if (config.blocklyChatFingerprint && !await this.verifyBlocklyChat(config, hostInfo)) {
        throw new Error('The running Chat could not confirm its ABS capability and build fingerprint');
      }
      if (session.streamId !== streamId) {
        throw new Error(`${config.id} startup was superseded before registration`);
      }
      const registeredHostInfo: ChildToolHostInfo = {
        ...hostInfo,
        ...(hostApiServer ? { apiServer: hostApiServer } : {}),
        entry: config.entry || 'index.js',
        packagePath: projectPath,
        runtimeConfig: config,
      };
      session.hostInfo = registeredHostInfo;
      const registered = await window['childToolSession']?.register?.({
        toolId: config.id,
        hostInfo: registeredHostInfo,
        streamId,
        leaseId: session.leaseId,
        subappLaunchToken,
      });
      if (registered && registered.success !== true) {
        throw new Error(`${config.id} Runtime registration failed: ${registered.reason || 'unknown error'}`);
      }
      if (registered?.reused === true) {
        return await this.adoptConcurrentSharedSession(config, session, streamId, registered.session);
      }
      session.running = true;
      this.cancelRecovery(session, true);
      this.log(config, 'server ready promise resolved', this.sanitizeHostInfo(registeredHostInfo));
      return registeredHostInfo;
    } catch (error) {
      waitingForDispatch = false;
      clearTimeout(timeout);
      this.rejectReady(session, error);
      await readyPromise.catch(() => undefined);
      await this.cleanupFailedStart(config, session, streamId);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async adoptConcurrentSharedSession(
    config: ChildToolConfig,
    session: ChildToolSession,
    candidateStreamId: string,
    registeredSession: any,
  ): Promise<ChildToolHostInfo> {
    const sharedStreamId = String(registeredSession?.streamId || '');
    const sharedHostInfo = registeredSession?.hostInfo as ChildToolHostInfo | undefined;
    if (!sharedStreamId || !sharedHostInfo?.url) {
      throw new Error(`${config.id} shared Runtime registration did not return a usable session`);
    }

    session.removeListener?.();
    session.removeListener = null;
    session.streamId = '';
    session.running = false;
    const killed = await window['cmd']?.kill?.(candidateStreamId);
    if (killed?.success !== true) {
      await window['childToolSession']?.release?.({
        toolId: config.id,
        streamId: sharedStreamId,
        leaseId: session.leaseId,
      });
      throw new Error(`${config.id} redundant Runtime process could not be stopped`);
    }
    await window['childToolSession']?.unregister?.({
      toolId: config.id,
      streamId: candidateStreamId,
    });
    if (config.blocklyChatFingerprint && !await this.verifyBlocklyChat(config, sharedHostInfo)) {
      await window['childToolSession']?.release?.({
        toolId: config.id, streamId: sharedStreamId, leaseId: session.leaseId,
      });
      throw new Error('The shared Chat could not confirm its ABS capability and build fingerprint');
    }

    session.streamId = sharedStreamId;
    session.hostInfo = sharedHostInfo;
    session.running = true;
    session.stdoutBuffer = '';
    session.stderrBuffer = '';
    session.expectedStopReason = null;
    this.cancelRecovery(session, true);
    this.publishRuntimeState(config.id, 'ready', session);
    this.log(config, 'concurrent start reused shared session', {
      candidateStreamId,
      sharedStreamId,
      ...this.sanitizeHostInfo(sharedHostInfo),
    });
    return sharedHostInfo;
  }

  private async cleanupFailedStart(
    config: ChildToolConfig,
    session: ChildToolSession,
    streamId: string,
  ): Promise<void> {
    this.log(config, 'failed startup cleanup', { streamId });
    try {
      await window['childToolSession']?.unregister?.({
        toolId: config.id,
        streamId,
      });
    } catch {
      // Registration may not have happened yet.
    }
    try {
      await window['cmd']?.kill?.(streamId);
    } finally {
      if (session.streamId === streamId) {
        this.handleClose(session);
        if (this.sessions.get(config.id) === session) {
          this.publishRuntimeState(config.id, 'error', session, `${config.id} failed to start`);
        }
      }
    }
  }

  private handleProcessOutput(
    config: ChildToolConfig,
    session: ChildToolSession,
    streamId: string,
    output: any,
  ): void {
    if (!output) return;
    if (session.streamId !== streamId) {
      if (isCmdTerminalOutput(output)) this.notifyRuntimeExit(streamId);
      this.log(config, 'ignored stale backend event', {
        streamId,
        type: output.type,
      });
      return;
    }

    if (output.type === 'stdout' && output.data) {
      this.consumeStdout(config, session, output.data);
      return;
    }

    // Only this Main-owned Simulator command stream may supply classified notices.
    // Raw bytes still reach the existing buffer immediately and exactly as before.
    const classifiedSimulatorStderr = config.id === 'simulator'
      && /^child_tool_simulator_[A-Za-z0-9_]+$/.test(streamId)
      && output.streamId === streamId && output.stderrPresentation === 'main-simulator-line-v1';
    if (output.type === 'stderr' && output.data) {
      session.stderrBuffer += String(output.data);
      if (!classifiedSimulatorStderr) this.logError(config, 'stderr', this.tailText(String(output.data)));
      return;
    }

    if (output.type === 'stderr-notice') {
      if (classifiedSimulatorStderr && typeof output.data === 'string' && output.data.length > 0
        && output.data.length <= 4096 && new TextEncoder().encode(output.data).byteLength <= 4096
        && (output.classification === 'ordinary' || output.classification === 'internal-cleanup' || output.classification === 'startup')) {
        if (output.classification === 'startup') this.log(config, 'startup progress', output.data);
        else if (output.classification === 'internal-cleanup') this.log(config, 'internal cleanup diagnostic', output.data);
        else this.logError(config, 'stderr', this.tailText(output.data));
      } else {
        this.logError(config, 'invalid stderr notice');
      }
      return;
    }

    if (output.type === 'error') {
      const reason = output.error || `${config.id} server process error`;
      this.logError(config, 'process error', reason);
      this.rejectReady(session, reason);
      this.handleClose(session);
      this.publishRuntimeState(config.id, 'error', session, reason);
      return;
    }

    if (isCmdTerminalOutput(output) || output.type === 'runtime-exit') {
      const expectedStopReason = this.hostShuttingDown
        ? 'shutdown'
        : session.expectedStopReason || (output.expected ? 'shutdown' : null);
      const shouldRecover = !expectedStopReason && session.refCount > 0;
      const reason = `${config.id} server process ended with code ${this.formatProcessExitCode(output.code)}${this.formatBufferedStderr(session)}`;
      const details = {
        code: output.code,
        signal: output.signal,
        expectedStopReason,
        reason
      };

      if (expectedStopReason) {
        this.logExpectedStop(config, details);
        this.rejectReady(session, reason);
      } else if (session.readyReject || (session.running && session.refCount > 0)) {
        this.logError(config, 'process ended', details);
        this.rejectReady(session, reason);
      } else {
        this.log(config, 'process ended', details);
      }
      this.handleClose(session);
      this.publishRuntimeState(
        config.id,
        shouldRecover
          ? 'starting'
          : expectedStopReason === 'restart'
          ? 'starting'
          : expectedStopReason
            ? 'stopped'
            : 'error',
        session,
        expectedStopReason ? undefined : reason,
      );
      if (isCmdTerminalOutput(output)) this.notifyRuntimeExit(streamId);
      void window['childToolSession']?.unregister?.({
        toolId: config.id,
        streamId
      });
      if (shouldRecover) this.scheduleRecovery(config, session, reason);
    }
  }

  private scheduleRecovery(
    config: ChildToolConfig,
    session: ChildToolSession,
    reason: string,
  ): void {
    if (this.hostShuttingDown || session.refCount === 0 || session.running || session.recoveryTimer) return;
    if (session.recoveryAttempts >= this.maxRecoveryAttempts) {
      this.publishRuntimeState(config.id, 'error', session, reason);
      return;
    }

    const delayMs = this.recoveryBaseDelayMs * (2 ** session.recoveryAttempts);
    this.log(config, 'unexpected close recovery scheduled', {
      attempt: session.recoveryAttempts + 1,
      delayMs,
      reason,
    });
    session.recoveryTimer = setTimeout(() => {
      session.recoveryTimer = null;
      if (session.refCount === 0 || session.running) return;
      session.recoveryAttempts += 1;
      void this.startSession(config, session).then(() => {
        this.cancelRecovery(session, true);
        this.publishRuntimeState(config.id, 'ready', session);
      }).catch(error => {
        const recoveryError = error instanceof Error ? error.message : String(error || reason);
        if (session.recoveryAttempts >= this.maxRecoveryAttempts) {
          this.publishRuntimeState(config.id, 'error', session, recoveryError);
          return;
        }
        this.publishRuntimeState(config.id, 'starting', session, recoveryError);
        this.scheduleRecovery(config, session, recoveryError);
      });
    }, delayMs);
  }

  private reconcileSharedRuntimeStates(payload: unknown): void {
    if (this.hostShuttingDown) return;
    const runtimes = Array.isArray(payload) ? payload as SharedChildToolRuntime[] : [];
    for (const runtime of runtimes) {
      if (runtime?.running === false && runtime.streamId && runtime.exit) {
        this.notifyRuntimeExit(runtime.streamId);
      }
    }
    for (const [toolId, session] of this.sessions) {
      const config = getChildToolConfig(toolId);
      if (!config) continue;
      const exited = runtimes.find(runtime => runtime?.toolId === toolId
        && !!session.streamId && runtime.streamId === session.streamId && runtime.running === false);
      if (exited) {
        // A command liveness observation can race the physical terminal event.
        // Keep the original stream registered for callers waiting on that event.
        if (!exited.exit && this.runtimeExitListeners.has(session.streamId)) continue;
        this.handleProcessOutput(config, session, session.streamId, { ...exited.exit, type: 'runtime-exit' });
        continue;
      }
      if ((toolId === 'aily-chat' && this.chatUpdateTask)
        || session.refCount === 0 || session.startPromise || session.readyResolve || session.reconcilePromise) continue;
      const shared = runtimes.find(runtime =>
        runtime?.toolId === toolId
        && runtime.running === true
        && !!runtime.streamId
        && !!runtime.hostInfo?.url);
      if (!shared || (session.running && session.streamId === shared.streamId)) continue;
      session.reconcilePromise = this.reacquireSharedRuntime(config, session).finally(() => {
        session.reconcilePromise = null;
      });
    }
  }

  private notifyRuntimeExit(streamId: string): void {
    const listeners = this.runtimeExitListeners.get(streamId);
    this.runtimeExitListeners.delete(streamId);
    for (const listener of listeners ?? []) listener();
  }

  private ensureSessionStateListener(): void {
    if (this.removeSessionStateListener) return;
    // The host maps preload APIs after root services have been constructed.
    const onStateChanged = window['childToolSession']?.onStateChanged;
    if (typeof onStateChanged !== 'function') {
      throw new Error('Electron child tool lifecycle bridge is not available');
    }
    this.removeSessionStateListener = onStateChanged((payload: unknown) => {
      this.reconcileSharedRuntimeStates(payload);
    });
  }

  private async reacquireSharedRuntime(
    config: ChildToolConfig,
    session: ChildToolSession,
  ): Promise<void> {
    try {
      const shared = await window['childToolSession']?.acquire?.({
        toolId: config.id,
        leaseId: session.leaseId,
      });
      const sharedStreamId = String(shared?.streamId || '');
      const sharedHostInfo = shared?.hostInfo as ChildToolHostInfo | undefined;
      if (!sharedStreamId || !sharedHostInfo?.url) return;
      if (this.requiresBlocklyChat(config) && (!sharedHostInfo.runtimeConfig
        || !await this.verifyBlocklyChat(sharedHostInfo.runtimeConfig, sharedHostInfo))) {
        await window['childToolSession']?.release?.({
          toolId: config.id, streamId: sharedStreamId, leaseId: session.leaseId,
        });
        return;
      }
      const selectedApiServer = this.selectedApiServerFor(config);
      if (selectedApiServer && this.normalizeApiServer(sharedHostInfo.apiServer) !== selectedApiServer) {
        await window['childToolSession']?.release?.({
          toolId: config.id, streamId: sharedStreamId, leaseId: session.leaseId,
        });
        return;
      }
      if (session.refCount === 0) {
        await window['childToolSession']?.release?.({
          toolId: config.id,
          streamId: sharedStreamId,
          leaseId: session.leaseId,
        });
        return;
      }

      const previousStreamId = session.streamId;
      session.removeListener?.();
      session.removeListener = null;
      session.streamId = sharedStreamId;
      session.hostInfo = sharedHostInfo;
      session.running = true;
      session.stdoutBuffer = '';
      session.stderrBuffer = '';
      session.expectedStopReason = null;
      this.cancelRecovery(session, true);
      this.publishRuntimeState(config.id, 'ready', session);
      this.log(config, 'shared session replacement acquired', {
        previousStreamId,
        sharedStreamId,
        ...this.sanitizeHostInfo(sharedHostInfo),
      });
    } catch (error) {
      this.logError(config, 'shared session replacement acquire failed', error);
    }
  }

  private consumeStdout(config: ChildToolConfig, session: ChildToolSession, chunk: string): void {
    session.stdoutBuffer += chunk;
    const lines = session.stdoutBuffer.split(/\r?\n/);
    session.stdoutBuffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        this.handleBackendMessage(config, session, JSON.parse(trimmed));
      } catch {
        this.log(config, 'stdout', trimmed);
      }
    }
  }

  private handleBackendMessage(config: ChildToolConfig, session: ChildToolSession, message: ChildToolBackendMessage): void {
    if (message.event === 'ready' && message.data?.url) {
      // Remount Chat only after registration has attached the actual package
      // and version. Otherwise Coder briefly mounts a second, unverified frame.
      if (config.id === 'aily-chat' || config.blocklyChatFingerprint) {
        this.resolveReady(session, message.data as ChildToolHostInfo);
        return;
      }
      session.hostInfo = message.data as ChildToolHostInfo;
      session.running = true;
      this.publishRuntimeState(config.id, 'ready', session);
      this.log(config, 'backend event: ready', this.sanitizeHostInfo(session.hostInfo));
      this.resolveReady(session, session.hostInfo);
      return;
    }

    if (message.event === 'fatal') {
      const error = message.data?.message || `${config.id} server fatal error`;
      this.logError(config, 'backend event: fatal', error);
      this.publishRuntimeState(config.id, 'error', session, error);
      this.rejectReady(session, error);
      return;
    }

    if (message.event) {
      this.log(config, `backend event: ${message.event}`, message.data || {});
    }
  }

  private resolveReady(session: ChildToolSession, value: ChildToolHostInfo): void {
    const resolve = session.readyResolve;
    session.readyResolve = null;
    session.readyReject = null;
    resolve?.(value);
  }

  private rejectReady(session: ChildToolSession, reason: any): void {
    const reject = session.readyReject;
    session.readyResolve = null;
    session.readyReject = null;
    reject?.(reason instanceof Error ? reason : new Error(String(reason)));
  }

  private handleClose(session: ChildToolSession): void {
    if (session.removeListener) {
      session.removeListener();
      session.removeListener = null;
    }

    session.running = false;
    session.streamId = '';
    session.stdoutBuffer = '';
    session.stderrBuffer = '';
    session.hostInfo = null;
    session.expectedStopReason = null;
  }

  private resolveParentOrigin(): string {
    try {
      const origin = window.location.origin;
      const parsed = new URL(origin);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
        ? parsed.origin
        : '';
    } catch {
      return '';
    }
  }

  private ensureProcessMessageListener(): void {
    if (this.removeProcessMessageListener) return;
    const onMessage = window['childToolSession']?.onMessage;
    if (typeof onMessage !== 'function') return;
    this.removeProcessMessageListener = onMessage(
      (event: ChildToolProcessMessageEvent) => {
        const toolId = String(event?.toolId || '').trim();
        const streamId = String(event?.streamId || '').trim();
        const session = this.sessions.get(toolId);
        if (
          !toolId
          || !streamId
          || !session?.running
          || session.streamId !== streamId
          || !event.message
          || typeof event.message !== 'object'
          || Array.isArray(event.message)
        ) {
          return;
        }
        const listeners = this.processMessageListeners.get(toolId);
        if (!listeners?.size) {
          this.bufferProcessMessage(toolId, event.message);
          return;
        }
        for (const listener of listeners) {
          this.deliverProcessMessage(toolId, listener, event.message);
        }
      },
    );
  }

  private bufferProcessMessage(
    toolId: string,
    message: Record<string, unknown>,
  ): void {
    let pending = this.pendingProcessMessages.get(toolId);
    if (!pending) {
      pending = [];
      this.pendingProcessMessages.set(toolId, pending);
    }
    pending.push(message);
    while (pending.length > MAX_PENDING_PROCESS_MESSAGES_PER_TOOL) {
      pending.shift();
    }
  }

  private deliverProcessMessage(
    toolId: string,
    listener: (message: Record<string, unknown>) => void,
    message: Record<string, unknown>,
  ): void {
    try {
      listener(message);
    } catch (error) {
      const config = getChildToolConfig(toolId);
      if (config) {
        this.logError(config, 'process message listener failed', error);
      }
    }
  }

  private createLeaseId(toolId: string): string {
    const normalizedToolId = String(toolId || 'child-tool').replace(/[^a-zA-Z0-9_-]/g, '_');
    return `${normalizedToolId}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  private publishRuntimeState(
    toolId: string,
    state: ChildToolRuntimeState,
    session?: ChildToolSession,
    error?: unknown,
  ): void {
    const id = String(toolId || '').trim();
    if (!id) return;

    const snapshot: ChildToolRuntimeSnapshot = {
      toolId: id,
      ...(session?.version ? { version: session.version } : {}),
      state,
      running: !!session?.running,
      refCount: session?.refCount || 0,
      hostInfo: session?.hostInfo ? { ...session.hostInfo } : null,
      error: error == null
        ? undefined
        : error instanceof Error
          ? error.message
          : String(error),
      updatedAt: Date.now(),
    };
    this.runtimeSnapshots.set(id, snapshot);
    this.runtimeStatesSubject.next(Array.from(this.runtimeSnapshots.values()));
  }

  private log(config: ChildToolConfig, stage: string, details?: any): void {
    const serializedDetails = this.stringifyLogDetails(details);
    console.info(`[child-tool:${config.id}] ${stage}`, serializedDetails);
    this.appendChildToolLog(config.id, `${stage} ${serializedDetails}`, stage === 'stdout' ? 'DEBUG' : 'INFO');
  }

  private logError(config: ChildToolConfig, stage: string, details?: any): void {
    const serializedDetails = this.stringifyLogDetails(details);
    const title = `[child-tool:${config.id}] ${stage}`;
    // The Blockly editor turns console.error into a visible notice.
    if (this.hostShuttingDown) {
      console.info(title, serializedDetails);
    } else {
      console.error(title, serializedDetails);
    }
    this.appendChildToolLog(config.id, `${stage} ${serializedDetails}`, 'ERROR');
  }

  private logExpectedStop(config: ChildToolConfig, details: any): void {
    const serializedDetails = this.stringifyLogDetails(details);
    this.appendChildToolLog(config.id, `process stopped ${serializedDetails}`, 'DEBUG');
  }

  private sanitizeHostInfo(info: ChildToolHostInfo | any): any {
    if (!info || typeof info !== 'object') return info;

    return {
      ...info,
      url: this.sanitizeUrl(info.url),
      wsUrl: this.sanitizeUrl(info.wsUrl),
      shutdownUrl: this.sanitizeUrl(info.shutdownUrl)
    };
  }

  private sanitizeUrl(url: any): any {
    if (typeof url !== 'string' || !url) return url;

    try {
      const parsed = new URL(url);
      if (parsed.searchParams.has('token')) {
        parsed.searchParams.set('token', '<redacted>');
      }
      return parsed.toString();
    } catch {
      return url.replace(/([?&]token=)[^&]+/g, '$1<redacted>');
    }
  }

  private formatBufferedStderr(session: ChildToolSession): string {
    const stderr = this.tailText(session.stderrBuffer).trim();
    return stderr ? `: ${stderr}` : '';
  }

  private formatProcessExitCode(value: unknown): string {
    if (!Number.isInteger(value)) return 'unknown';
    const code = Number(value);
    const unsigned = code >>> 0;
    if (unsigned <= 0x7fffffff) return String(code);
    const hex = `0x${unsigned.toString(16).toUpperCase().padStart(8, '0')}`;
    return unsigned === 0xC0000409
      ? `${code} (${hex}, Windows fail-fast)`
      : `${code} (${hex})`;
  }

  private tailText(value: string, maxLength = 4000): string {
    const text = String(value || '');
    return text.length > maxLength ? `...${text.slice(-maxLength)}` : text;
  }

  private selectedApiServerFor(config: ChildToolConfig): string {
    return this.requiresSelectedApiServer(config)
      ? this.normalizeApiServer(this.configService.getCurrentApiServer())
      : '';
  }

  private requiresSelectedApiServer(config: ChildToolConfig): boolean {
    return config.runtime?.apiServer === 'required'
      || config.id === 'aily-chat'
      || config.id === 'aily-chat';
  }

  private normalizeApiServer(value: unknown): string {
    return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
  }

  private appendChildToolLog(source: string, message: string, level: ProjectLogLevel): void {
    appendProjectLog(this.projectService.currentProjectPath, source, level, message);
  }

  private stringifyLogDetails(details: any): string {
    if (details == null || details === '') {
      return '';
    }
    if (typeof details === 'string') {
      return details;
    }
    try {
      return JSON.stringify(details);
    } catch {
      return String(details);
    }
  }
}
