import { fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { BehaviorSubject } from 'rxjs';
import { ProjectService } from './project.service';
import { ProjectLifecycleGate } from './project-lifecycle-gate';

describe('Project command lifecycle during close', () => {
  let original: any;
  let service: any;
  let order: string[];
  beforeEach(() => {
    original = { projectLock: window['projectLock'], ipcRenderer: window['ipcRenderer'], path: window['path'], cloudBuild: window['cloudBuild'] };
    order = [];
    window['path'] = { resolve: (value: string) => value, normalize: (value: string) => value };
    window['projectLock'] = { release: jasmine.createSpy('release').and.callFake(async (path: string) => {
      order.push('release:' + path); return { ok: true };
    }) };
    window['ipcRenderer'] = { invoke: jasmine.createSpy('invoke').and.callFake(async (channel: string, data: any) => {
      if (channel === 'project-commands-stop') order.push('stop:' + data.projectPath);
      return { ok: true };
    }) };
    service = Object.create(ProjectService.prototype);
    service.projectLifecycle = new ProjectLifecycleGate();
    service.projectNavigationIntentRevision = 0;
    service.currentProjectPathSubject = new BehaviorSubject('/active');
    service.coderProjectsSubject = new BehaviorSubject([]);
    service.coderWorkspaceSubject = new BehaviorSubject(null);
    service.coderOperationsSubject = new BehaviorSubject(new Map());
    service.coderProjectContexts = new Map();
    service.stateSubject = new BehaviorSubject('loaded');
    service.configService = { getCompileSettingsKey: () => 'fixture-local' };
    service.electronService = { isElectron: true };
    service.messageService = { warning: jasmine.createSpy('warning') };
    service.logService = { update: jasmine.createSpy('log') };
    service.translate = { instant: (key: string) => key };
    // These cases exercise command/session ordering, not mounted-editor
    // disposal (covered by project-library-disposal.spec.ts).
    service.routerService = { url: '/main/guide',
      navigate: jasmine.createSpy('navigate').and.callFake(async () => { order.push('navigate'); return true; }) };
    Object.defineProperty(service, 'application', { value: {
      hasActiveProjectMutation: () => false, closeConnectionGraphWindows: async () => true, closeTerminal() {},
    } });
    spyOn(service, 'getProjectMode').and.returnValue('blockly');
    spyOn(service, 'publishCoderWorkspaceContext');
    spyOn(service, 'publishCoderOperations');
    spyOn(service, 'publishCoderProjects');
    spyOn(service, 'storedCoderWorkspaceFor').and.returnValue(null);
  });
  afterEach(() => Object.assign(window, original));

  it('keeps project admission closed and waits for native commands before disposing the project', fakeAsync(() => {
    let finish!: (value: any) => void;
    window['ipcRenderer'].invoke.and.callFake((channel: string) => channel === 'project-commands-stop'
      ? new Promise(resolve => { finish = resolve; }) : Promise.resolve({ ok: true }));
    let result: boolean | undefined;
    service.close().then((value: boolean) => { result = value; });
    flushMicrotasks();
    expect(service.isProjectTransitionInProgress('/active')).toBeTrue();
    expect(service.currentProjectPath).toBe('/active');
    expect(window['projectLock'].release).not.toHaveBeenCalled();
    expect(service.routerService.navigate).not.toHaveBeenCalled();
    finish({ ok: true }); flushMicrotasks();
    expect(result).toBeTrue();
    expect(service.currentProjectPath).toBe('');
    expect(service.isProjectTransitionInProgress('/active')).toBeFalse();
    expect(order).toEqual(['release:/active', 'navigate']);
    expect(service.logService.update).not.toHaveBeenCalled();
  }));

  it('retains the project and rejects replacement until command stop is confirmed on retry', async () => {
    service.dependencyLifecycle.beginPreparation('/active');
    window['ipcRenderer'].invoke.and.resolveTo({ ok: false });
    expect(await service.close()).toBeFalse();
    expect(service.logService.update).not.toHaveBeenCalled();
    expect(service.currentProjectPath).toBe('/active');
    expect(service.isProjectTransitionInProgress('/active')).toBeTrue();
    expect(window['projectLock'].release).not.toHaveBeenCalled();
    expect(service.routerService.navigate).not.toHaveBeenCalled();
    expect(await service.projectOpen('/next')).toBeFalse();
    window['ipcRenderer'].invoke.and.resolveTo({ ok: true });
    expect(await service.close()).toBeTrue();
    expect(service.isProjectTransitionInProgress('/active')).toBeFalse();
    expect(service.logService.update).toHaveBeenCalledOnceWith({
      title: 'PROJECT.DEPENDENCY_TASKS_STOPPED', detail: '/active', state: 'warn',
    });
  });

  it('settles a lost native stop ACK and closes the original project once', async () => {
    const original = service.getProjectDependencySession('/active');
    window['ipcRenderer'].invoke.and.callFake(async (channel: string, data: any) => {
      if (!channel.startsWith('project-commands-stop')) return { ok: true };
      expect(data.projectSessionId).toBe(original.projectSessionId);
      if (channel === 'project-commands-stop') throw new Error('Native completed stop; ACK lost');
      return { ok: true, ...data, state: 'stopped' };
    });
    expect(await service.close()).toBeTrue();
    expect(service.currentProjectPath).toBe('');
    const stopChannels = window['ipcRenderer'].invoke.calls.allArgs()
      .map(([channel]) => channel).filter(channel => channel.startsWith('project-commands-stop'));
    expect(stopChannels).toEqual([
      'project-commands-stop', 'project-commands-stop-status',
    ]);
    expect(window['projectLock'].release).toHaveBeenCalledOnceWith('/active');
  });

  it('reconciles an undelivered stop before completing the original save and close once', async () => {
    const original = service.getProjectDependencySession('/active');
    const channels: string[] = [];
    let dispatched = false;
    const saved = spyOn(service, 'save').and.resolveTo({ success: true });
    spyOn(service, 'getBlocklyProjectLoadStatus').and.returnValue({ ready: true });
    spyOn(service, 'discardDepartingBlocklyProject').and.resolveTo(true);
    window['ipcRenderer'].invoke.and.callFake(async (channel: string, data: any) => {
      if (!channel.startsWith('project-commands-stop')) return { ok: true };
      expect(data).toEqual({ projectPath: '/active', projectSessionId: original.projectSessionId });
      channels.push(channel);
      if (channel === 'project-commands-stop-status') return { ok: true, ...data, state: dispatched ? 'stopped' : 'unknown' };
      if (channels.length === 1) throw new Error('The first stop did not reach Main');
      dispatched = true;
      throw new Error('Main applied the exact stop but its acknowledgement was lost');
    });
    expect(await service.close({ save: true })).toBeTrue();
    expect(channels).toEqual([
      'project-commands-stop', 'project-commands-stop-status', 'project-commands-stop', 'project-commands-stop-status',
    ]);
    expect(saved).toHaveBeenCalledOnceWith('/active');
    expect(window['projectLock'].release).toHaveBeenCalledOnceWith('/active');
    expect(service.isProjectTransitionInProgress('/active')).toBeFalse();
  });

  it('retries failed cloud invalidation for the observed original scope before releasing it', async () => {
    let attempts = 0;
    const invalidate = jasmine.createSpy('invalidate').and.callFake(async () => {
      if (++attempts === 1) throw new Error('Cloud reply lost');
    });
    window['cloudBuild'] = { invalidate };
    window['ipcRenderer'].invoke.and.callFake(async (channel: string, data: any) =>
      channel === 'project-commands-stop-status' ? { ok: true, ...data, state: 'stopped' } : { ok: true });
    expect(await service.close()).toBeTrue();
    const invalidation = { projectPath: '/active', preserveCompleted: true };
    expect(invalidate.calls.allArgs()).toEqual([[invalidation], [invalidation]]);
    expect(window['projectLock'].release).toHaveBeenCalledOnceWith('/active');
  });

  it('admits the next lifecycle after its exact stopped scope is observable, ignoring a mismatched reply', async () => {
    const original = service.getProjectDependencySession('/active');
    let exact = false;
    window['ipcRenderer'].invoke.and.callFake(async (channel: string, data: any) => {
      expect(data.projectSessionId).toBe(original.projectSessionId);
      if (channel === 'project-commands-stop') throw new Error('Native completed stop; ACK lost');
      return { ok: true, ...data, projectSessionId: exact ? data.projectSessionId : 'different-project-session', state: 'stopped' };
    });
    expect(await service.close()).toBeFalse();
    const operation = jasmine.createSpy('next lifecycle').and.resolveTo(true);
    const admit = () => service.withProjectLifecycleAdmission(() => {}, operation);
    await expectAsync(admit()).toBeRejected();
    expect(operation).not.toHaveBeenCalled();
    exact = true;
    expect(await admit()).toBeTrue();
    expect(operation).toHaveBeenCalledTimes(1);
    expect(window['ipcRenderer'].invoke.calls.allArgs().filter(([channel]) => channel === 'project-commands-stop').length).toBe(1);
    expect(service.getProjectDependencySession('/active')).not.toBe(original);
    expect(window['projectLock'].release).not.toHaveBeenCalled();
  });

  it('stops each project once when closing the workspace', async () => {
    service.coderProjectsSubject.next([{ path: '/active' }, { path: '/tab' }]);
    expect(await service.close()).toBeTrue();
    expect(order.slice(0, 2)).toEqual(['stop:/active', 'stop:/tab']);
    expect(order.indexOf('release:/active')).toBeGreaterThan(order.indexOf('stop:/tab'));
  });

  it('keeps a retained Coder tab when its stop fails and only removes that tab on confirmed retry', async () => {
    const folder = { path: '/tab' };
    service.coderProjectsSubject.next([folder]);
    window['ipcRenderer'].invoke.and.resolveTo({ ok: false });
    await expectAsync(service.removeCoderProject('/tab')).toBeRejected();
    const calls = window['ipcRenderer'].invoke.calls.allArgs();
    expect(calls).toEqual([
      ['project-commands-stop', jasmine.objectContaining({ projectPath: '/tab', projectSessionId: jasmine.any(String) })],
      ['project-commands-stop-status', jasmine.objectContaining({ projectPath: '/tab', projectSessionId: jasmine.any(String) })],
    ]);
    expect(service.currentProjectPath).toBe('/active');
    expect(service.coderProjects).toEqual([folder]);
    expect(window['projectLock'].release).not.toHaveBeenCalled();
    window['ipcRenderer'].invoke.and.resolveTo({ ok: true });
    await service.removeCoderProject('/tab');
    expect(service.coderProjects).toEqual([]);
  });

  it('shares sessions with shallow Coder contexts while isolating each project', async () => {
    service.getProjectMode.and.returnValue('coder');
    service.electronService.readFile = () => '{}';
    window['path'].join = (...parts: string[]) => parts.join('/');
    const a = service.getCoderProjectContext('/a');
    const b = service.getCoderProjectContext('/b');
    const session = service.dependencyLifecycle.beginPreparation('/a');
    expect(a.getProjectDependencySession()).toBe(session);
    expect(a.isProjectDependencyPreparationInProgress()).toBeTrue();
    expect(b.isProjectDependencyPreparationInProgress()).toBeFalse();
    const retained = service.dependencyLifecycle.beginPreparation('/b');
    service.coderProjectsSubject.next([{ path: '/a' }, { path: '/b' }]);
    await service.removeCoderProject('/a');
    expect(session.signal.aborted).toBeTrue();
    expect(retained.signal.aborted).toBeFalse();
    expect(b.isProjectDependencyPreparationInProgress()).toBeTrue();
    expect(order).toEqual(['stop:/a', 'release:/a']);
  });

  it('preserves dependency work when a child window vetoes close before native shutdown or editor disposal', async () => {
    service.application.closeConnectionGraphWindows = async () => false;
    spyOn(service, 'warnConnectionGraphWindowCloseFailure');
    const discard = spyOn(service, 'discardLibraryChanges').and.resolveTo();
    const session = service.getProjectDependencySession('/active');
    expect(await service.close()).toBeFalse();
    // 9912bc4e4 deliberately moved every user-visible veto before cancelling
    // the still-mounted editor's dependencies. A rejected close is no discard.
    expect(session.signal.aborted).toBeFalse();
    expect(order).toEqual([]); expect(discard).not.toHaveBeenCalled();
    expect(service.currentProjectPath).toBe('/active');
    expect(window['projectLock'].release).not.toHaveBeenCalled();
  });

  it('closes after native shutdown without waiting for a stalled renderer tail, and rejects late publication', fakeAsync(() => {
    const session = service.getProjectDependencySession('/active');
    let finish!: () => void;
    let cancelled: unknown;
    service.runProjectDependencyTask(session, () => new Promise<void>(resolve => { finish = resolve; }))
      .catch((error: unknown) => { cancelled = error; });
    let result: boolean | undefined;
    service.close().then((value: boolean) => { result = value; });
    flushMicrotasks();
    expect(session.signal.aborted).toBeTrue();
    expect(cancelled).toEqual(jasmine.objectContaining({ code: 'PROJECT_DEPENDENCY_CANCELLED' }));
    expect(result).toBeTrue();
    expect(service.logService.update).toHaveBeenCalledOnceWith({
      title: 'PROJECT.DEPENDENCY_TASKS_STOPPED', detail: '/active', state: 'warn',
    });
    const reopened = service.getProjectDependencySession('/active');
    expect(reopened.projectSessionId).not.toBe(session.projectSessionId);
    finish(); flushMicrotasks();
    expect(() => service.assertProjectDependencySession(session)).toThrow();
    expect(service.getProjectDependencySession('/active')).toBe(reopened);
  }));

  it('cancels editor preparation while projectOpen is still waiting for loaded', fakeAsync(() => {
    spyOn(service, 'getBlocklyProjectLoadStatus').and.returnValue({ ready: false });
    spyOn(service, 'projectOpenInternal').and.callFake(() => {
      const session = service.dependencyLifecycle.beginPreparation('/active');
      return service.waitForProjectOpenCompletion('/active', session).then(() => true);
    });
    let opened: boolean | undefined;
    let closed: boolean | undefined;
    service.projectOpen('/active').then((result: boolean) => { opened = result; });
    flushMicrotasks();
    expect(service.isProjectDependencyPreparationInProgress('/active')).toBeTrue();
    service.close().then((result: boolean) => { closed = result; });
    flushMicrotasks();
    expect(opened).toBeFalse();
    expect(closed).toBeTrue();
    expect(service.currentProjectPath).toBe('');
  }));

  it('continues the original open while the canvas advances and still requires final readiness', fakeAsync(() => {
    service.beginBlocklyProjectLoad('/active');
    const ready = spyOn(service, 'getBlocklyProjectLoadStatus').and.returnValue({ ready: false });
    let opened = false;
    service.waitForProjectOpenCompletion('/active').then(() => { opened = true; });
    tick(110_000);
    service.markBlocklyLoadProgress('/active');
    tick(20_000);
    expect(service.stateSubject.value).toBe('loading');
    expect(opened).toBeFalse();
    ready.and.returnValue({ ready: true });
    service.markBlocklyProjectLoaded('/active');
    flushMicrotasks();
    expect(opened).toBeTrue();
    tick(300_000);
    expect(service.stateSubject.value).toBe('loaded');
  }));

  for (const mode of ['other project', 'stalled', 'busy']) {
    it('bounds project opening with ' + mode + ' progress', fakeAsync(() => {
      service.beginBlocklyProjectLoad('/active');
      let error: any;
      service.waitForProjectOpenCompletion('/active').catch((failure: Error) => { error = failure; });
      tick(100_000);
      service.markBlocklyLoadProgress(mode === 'other project' ? '/other' : '/active');
      if (mode === 'busy') {
        tick(100_000);
        service.markBlocklyLoadProgress('/active');
      }
      tick(mode === 'other project' ? 19_999 : mode === 'busy' ? 99_999 : 119_999);
      expect(error).toBeUndefined();
      tick(1);
      expect(error?.message).toContain('项目加载超时');
      expect(service.stateSubject.value).toBe('error');
    }));
  }

  it('carries a displayed dependency failure to the original open request while leaving unreported failures eligible for fallback', async () => {
    for (const reported of [true, false]) {
      service.beginBlocklyProjectLoad('/active');
      const open = service.waitForProjectOpenCompletion('/active');
      service.markBlocklyProjectLoadFailed('/active', 'missing library', 'PROJECT_LOAD_FAILED', reported);
      const error = await open.catch(value => value);
      expect(error.message).toBe('missing library');
      expect(error.code).toBe('PROJECT_LOAD_FAILED');
      expect(error.blocklyProjectLoadNotice === true).toBe(reported);
    }
  });
});
