import { fakeAsync, tick } from '@angular/core/testing';
import { BehaviorSubject } from 'rxjs';
import { ChatUpdateService, ChildToolProcessService } from '@integration/subapps/public-api';
import { ChildToolHostComponent } from './child-tool-host.component';

describe('automatic Chat update', () => {
  const id = 'aily-chat';
  let originalApi: unknown;
  beforeEach(() => { originalApi = window['childToolSession']; });
  afterEach(() => { (window as any).childToolSession = originalApi; });

  function fixture() {
    const config = { id, version: '0.1.9', env: { AILY_SUBAPP_SOURCE: 'version-store' } };
    const item = {
      id, toolId: id, config, installed: true, installedVersion: config.version, availableVersion: '0.1.10',
      updatePolicy: { download: 'background', install: 'next-launch' },
      updateStatus: { state: 'ready', targetVersion: '0.1.10' },
    };
    const state$ = new BehaviorSubject({ apps: [item] });
    const manager = { state$, get state() { return state$.value; }, refresh: jasmine.createSpy().and.resolveTo() };
    const old = { url: 'http://127.0.0.1:3456', runtimeConfig: config };
    const row = { toolId: id, streamId: 'current', refCount: 1, running: true, hostInfo: old };
    const restart = jasmine.createSpy('restart').and.resolveTo({ success: true });
    (window as any).childToolSession = { list: async () => [row], restart };

    const processes: any = new ChildToolProcessService(null, null);
    const session = processes.ensureSession(id);
    Object.assign(session, { running: true, streamId: row.streamId, refCount: 1, hostInfo: old, version: config.version });
    processes.requireConfig = () => config;
    processes.startSession = jasmine.createSpy('startSession').and.callFake(async () => {
      session.version = '0.1.10';
      session.hostInfo = { url: 'http://127.0.0.1:4567', runtimeConfig: { ...config, version: session.version } };
      session.running = true;
      return session.hostInfo;
    });
    processes.publishRuntimeState(id, 'ready', session);

    const host = Object.assign(Object.create(ChildToolHostComponent.prototype), {
      resolvedToolId: id, subappManager: manager, processService: processes, initialized: true, acquired: true, hostStatus: 'ready',
      penpalState: 'connected', frameLoaded: true, pendingExternalInputSignals: [], aiOperationStateScope: 'scope',
      remoteApi: { healthCheck: jasmine.createSpy().and.resolveTo({ ok: true }), beforeClose: jasmine.createSpy() },
      aiOperationRegistry: { setActive() {} }, blocklyService: { clearAiWaitWriting() {}, setAiExecutionActive() {} },
      projectService: {}, refreshAiOperationNotice() {},
    });
    let revision = 0;
    const report = (phase?: string, noticeOnly = false) => host.reportAiOperationState({
      version: 2, scope: 'scope', bridgeInstanceId: 'ui', revision: ++revision, visibleSessionId: 'front',
      runs: phase ? [{ sessionId: 'background', turnId: 'turn', running: true, active: false, phase,
        ...(noticeOnly ? { noticeOnly } : {}) }] : [],
    });
    const updates = new ChatUpdateService(manager as any, processes);
    const watch = () => updates.watch(() => host.confirmChatIdle());
    return { updates, watch, report, host, config, item, state$, row, session, restart, manager, processes, old };
  }

  it('waits for a known idle snapshot across all sessions without invoking the aborting close hook', fakeAsync(() => {
    const f = fixture();
    const stop = f.watch();
    tick(1500);
    expect(f.restart).not.toHaveBeenCalled();
    for (const phase of ['running', 'reconnecting', 'stopping', 'settling']) {
      f.report(phase);
      tick(5000);
      expect(f.restart).not.toHaveBeenCalled();
    }
    f.report('settling', true);
    tick(5000);
    expect(f.restart).not.toHaveBeenCalled();
    f.report();
    f.host.remoteApi.healthCheck.and.resolveTo({ ok: true, canRestartForUpdate: false });
    tick(5000);
    expect(f.restart).not.toHaveBeenCalled();
    f.host.remoteApi.healthCheck.and.resolveTo({ ok: true, canRestartForUpdate: true });
    tick(5000);
    expect(f.restart).toHaveBeenCalledOnceWith({ toolId: id, streamId: 'current', leaseId: f.session.leaseId, onlyIfIdle: true });
    expect(f.host.remoteApi.beforeClose).not.toHaveBeenCalled();
    expect(f.processes.getRuntimeSnapshot(id).version).toBe('0.1.10');
    expect(f.manager.refresh).toHaveBeenCalledOnceWith(false);
    stop();
  }));

  it('rechecks activity, target and surface after the asynchronous health check', fakeAsync(() => {
    const f = fixture();
    f.report();
    const stop = f.watch();
    f.host.remoteApi.healthCheck.and.callFake(async () => { f.report('running'); return { ok: true }; });
    tick(1500);
    f.report();
    f.host.remoteApi.healthCheck.and.callFake(async () => { f.item.updateStatus.state = 'downloading'; return { ok: true }; });
    tick(5000);
    f.item.updateStatus.state = 'ready';
    f.state$.next(f.manager.state);
    f.host.remoteApi.healthCheck.and.callFake(async () => { stop(); return { ok: true }; });
    tick(6000);
    expect(f.host.remoteApi.healthCheck).toHaveBeenCalledTimes(3);
    expect(f.restart).not.toHaveBeenCalled();
  }));

  it('protects demand sessions and shared owners, and retains the running version after a denied restart', fakeAsync(() => {
    const f = fixture();
    const stop = f.watch();
    f.host.reportAiOperationState({ active: false, running: true, sessionId: 'legacy' });
    tick(1500);
    f.host.reportAiOperationState({ active: false, running: false, sessionId: 'legacy' });
    f.session.refCount = 2;
    tick(5000);
    f.processes.prewarmReleaseTimers.set(id, 1);
    f.row.refCount = 2;
    tick(5000);
    expect(f.restart).not.toHaveBeenCalled();
    f.row.refCount = 1;
    f.restart.and.resolveTo({ success: false, reason: 'chat-not-idle' });
    tick(5000);
    expect(f.session.hostInfo).toBe(f.old);
    expect(f.processes.startSession).not.toHaveBeenCalled();
    f.restart.and.resolveTo({ success: true });
    tick(5000);
    expect(f.restart).toHaveBeenCalledTimes(2);
    expect(f.session.refCount).toBe(2);
    stop();
  }));

  it('temporarily disables new input and recovery during the switch, then unlocks on rejection', fakeAsync(() => {
    const f = fixture();
    let release: (result: { success: boolean }) => void;
    f.restart.and.returnValue(new Promise(resolve => { release = resolve; }));
    const stop = f.watch();
    f.report();
    tick(1500);
    expect(f.host.switchingChatVersion).toBeTrue();
    expect(f.host.requestRuntimeRecovery({}).reason).toBe('already-in-progress');
    release({ success: false });
    tick();
    expect(f.host.switchingChatVersion).toBeFalse();
    expect(f.session.hostInfo).toBe(f.old);
    stop();
  }));

  it('does not start a closed Chat and updates a persistent one without reopening the panel', fakeAsync(() => {
    const f = fixture();
    f.processes.sessions.clear();
    f.row.running = false;
    const stop = f.updates.watch();
    tick(1500);
    expect(f.restart).not.toHaveBeenCalled();
    f.row.running = true;
    f.row.refCount = 0;
    f.state$.next(f.manager.state);
    tick(1500);
    expect(f.restart).toHaveBeenCalledTimes(1);
    expect(f.processes.getRuntimeSnapshot(id).refCount).toBe(0);
    stop();
  }));

  it('ignores other tools, local development, incomplete, equal, older and prerelease targets', fakeAsync(() => {
    const f = fixture();
    f.report();
    const stop = f.watch();
    f.item.toolId = 'other';
    tick(1500);
    f.item.toolId = id;
    for (const target of ['0.1.5', '0.1.9', '0.1.11-rc.1', 'invalid']) {
      f.item.availableVersion = f.item.updateStatus.targetVersion = target;
      f.state$.next(f.manager.state);
      tick(2000);
    }
    f.item.availableVersion = f.item.updateStatus.targetVersion = '0.1.10';
    f.config.env.AILY_SUBAPP_SOURCE = 'development';
    f.state$.next(f.manager.state);
    tick(2000);
    f.config.env.AILY_SUBAPP_SOURCE = 'version-store';
    f.item.updateStatus.state = 'downloading';
    f.state$.next(f.manager.state);
    tick(2000);
    expect(f.restart).not.toHaveBeenCalled();
    f.item.updateStatus.state = 'current';
    f.item.installedVersion = '0.1.10';
    f.state$.next(f.manager.state);
    tick(1500);
    expect(f.restart).toHaveBeenCalledTimes(1);
    stop();
  }));

  it('reselects Coder Chat on idle opt-in and revocation without promoting a preview to the shared install', fakeAsync(() => {
    const f = fixture();
    const originalApi = (window as any).electronAPI;
    const beta = '0.1.10-beta.1';
    Object.assign(f.item, { betaAllowed: true, availableVersion: beta });
    f.item.updateStatus.targetVersion = beta;
    Object.assign(f.config, { catalogId: id });
    f.processes.configService = { isCoderProduct: () => true };
    // Run the Coder acquisition path: only the native process and IPC are simulated.
    delete f.processes.startSession;
    (window as any).childToolSession.onStateChanged = () => () => {};
    const prepareLaunch = jasmine.createSpy().and.callFake(async () => ({
      token: 'reservation', config: { ...f.config, version: f.item.availableVersion },
    }));
    const finishLaunch = jasmine.createSpy().and.resolveTo();
    (window as any).electronAPI = { subapps: { prepareLaunch, finishLaunch } };
    f.processes.startServer = async (config, session) => {
      f.row.streamId = 'stream-' + config.version;
      f.row.hostInfo = { ...f.old, runtimeConfig: config };
      Object.assign(session, { running: true, streamId: f.row.streamId, hostInfo: f.row.hostInfo });
      return session.hostInfo;
    };
    const stop = f.watch();
    try {
      f.report('running');
      tick(1500);
      expect(f.restart).not.toHaveBeenCalled();
      f.report();
      tick(5000);
      expect(f.processes.getRuntimeSnapshot(id).version).toBe(beta);
      expect(f.item.installedVersion).toBe('0.1.9');
      expect(prepareLaunch).toHaveBeenCalledOnceWith({ id, deferPreparedUpdate: false });
      Object.assign(f.item, { betaAllowed: false, availableVersion: f.item.installedVersion });
      f.item.updateStatus.state = 'current';
      f.state$.next(f.manager.state);
      tick(1500);
      expect(f.processes.getRuntimeSnapshot(id).version).toBe(f.item.installedVersion);
      expect(f.restart).toHaveBeenCalledTimes(2);
      expect(finishLaunch).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      (window as any).electronAPI = originalApi;
    }
  }));

  it('verifies the Blockly update before dispatch and checks idle again when verification finishes', fakeAsync(() => {
    const f = fixture();
    const originalElectronApi = (window as any).electronAPI;
    const next = {
      ...f.config, catalogId: id, version: '0.1.10', blocklyChatFingerprint: { outputHash: 'new' },
    };
    let complete: (result: { config: typeof next; token: string }) => void;
    const prepareLaunch = jasmine.createSpy().and.returnValue(new Promise(resolve => { complete = resolve; }));
    const finishLaunch = jasmine.createSpy().and.resolveTo();
    (window as any).electronAPI = { subapps: { prepareLaunch, finishLaunch } };
    f.processes.requiresBlocklyChat = () => true;
    Object.assign(f.config, { catalogId: id });
    const startServer = jasmine.createSpy().and.callFake(async (_config, session) => {
      session.running = true;
      session.hostInfo = { ...f.old, runtimeConfig: next };
    });
    f.processes.startServer = startServer;
    const stop = f.watch();
    try {
      f.report();
      tick(1500);
      expect(f.processes.getRuntimeSnapshot(id).version).toBe('0.1.9');
      expect(f.host.switchingChatVersion).toBeFalse();
      expect(startServer).not.toHaveBeenCalled();
      f.report('running');
      complete({ config: next, token: 'reservation' });
      tick();
      expect(startServer).not.toHaveBeenCalled();
      expect(finishLaunch).toHaveBeenCalledWith('reservation');

      f.report();
      tick(5000);
      expect(startServer.calls.mostRecent().args[2]).toBe('reservation');
      expect(f.restart).not.toHaveBeenCalled();
      expect(f.processes.getRuntimeSnapshot(id).version).toBe('0.1.10');
    } finally {
      stop();
      (window as any).electronAPI = originalElectronApi;
    }
  }));

  it('hides a stale install action after the running Chat reaches the target version', () => {
    const f = fixture();
    Object.assign(f.host, { childVersion: '0.1.10' });
    expect(f.host.showSubappVersionAction).toBeFalse();
    f.host.childVersion = '0.1.9';
    expect(f.host.showSubappVersionAction).toBeTrue();
  });

  it('does not repeatedly restart if the launch selector falls back to the current version', fakeAsync(() => {
    const f = fixture();
    f.report();
    f.processes.startSession.and.callFake(async () => {
      Object.assign(f.session, { running: true, streamId: 'current', hostInfo: f.old });
      return f.old;
    });
    const stop = f.watch();
    tick(1500);
    f.state$.next(f.manager.state);
    tick(10000);
    expect(f.restart).toHaveBeenCalledTimes(1);
    stop();
  }));
});
