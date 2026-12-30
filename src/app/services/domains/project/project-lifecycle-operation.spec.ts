import { NoticeService } from '@core/app-shell/public-api';
import { BehaviorSubject, Subject } from 'rxjs';
import { ProjectService } from './project.service';
import { boardPublicationRequest } from './project-board-publication-request';
import { ProjectLifecycleGate } from './project-lifecycle-gate';
import { AiOperationRegistryService, BlocklyLiveOperationBridgeService } from '@integration/automation/public-api';

describe('library discard before application quit', () => {
  function fixture() {
    const service: any = Object.create(ProjectService.prototype);

    Object.defineProperty(service, 'currentProjectPath', { value: '/broken' });
    Object.defineProperty(service, 'coderProjects', { value: [{ path: '/healthy' }, { path: '/healthy' }] });

    service.libraryChanges = new Map([['/broken', {}]]);
    service.normalizeProjectPath = (path: string) => path;
    service.getProjectMode = () => 'blockly';
    service.getBlocklyProjectLoadStatus = () => ({ ready: true });
    service.rebuildBlocklyRuntimeAfterLibraryChange = jasmine.createSpy('rebuild').and.resolveTo();

    service.discardLibraryChanges = jasmine.createSpy('discard').and.callFake(async (path: string) => {
      if (path === '/broken') throw new Error('ENOENT package.json');
    });

    return service;
  }

  it('attempts every open project once and reports failures to the quit decision', async () => {
    const service = fixture();

    await expectAsync(service.discardLibraryChangesBeforeQuit()).toBeRejectedWithError(AggregateError);
    expect(service.discardLibraryChanges.calls.allArgs()).toEqual([['/broken'], ['/healthy']]);
    expect(service.rebuildBlocklyRuntimeAfterLibraryChange).not.toHaveBeenCalled();
  });

  it('does not rebuild the editor that is about to quit after successful recovery', async () => {
    const service = fixture(); service.discardLibraryChanges.and.resolveTo();

    await service.discardLibraryChangesBeforeQuit();
    expect(service.discardLibraryChanges).toHaveBeenCalledTimes(2);
    expect(service.rebuildBlocklyRuntimeAfterLibraryChange).not.toHaveBeenCalled();
  });
});

describe('dirty checks after a rejected Blockly open', () => {
  function fixture(mode: string | null, status: { ready: boolean; error?: string }) {
    const service: any = Object.create(ProjectService.prototype);

    service.configService = { getCompileSettingsKey: () => 'local' };
    service.currentProjectPathSubject = new BehaviorSubject('/failed');
    service.stateSubject = new BehaviorSubject('error');
    service.getProjectMode = () => mode;
    service.getBlocklyProjectLoadStatus = () => status;

    if (mode !== 'coder' && status.error) service.blocklyProjectLoadFailure = { path: '/failed', error: status.error };

    const dirty = jasmine.createSpy('dirty').and.rejectWith(new Error('ProjectDataRuntime is not configured for flush.'));

    Object.defineProperty(service, 'application', { value: { hasUnsavedBlocklyChanges: dirty } });

    return { service, dirty };
  }

  it('allows close, switch and retry without querying a partial or destroyed Blockly runtime', async () => {
    const { service, dirty } = fixture('blockly', { ready: false, error: 'readback mismatch' });

    expect(await service.hasUnsavedChanges()).toBeFalse();
    expect(dirty).not.toHaveBeenCalled();
  });

  it('allows leaving a failed activation even if its manifest cannot identify the mode', async () => {
    const { service, dirty } = fixture(null, { ready: false, error: 'invalid manifest' });

    expect(await service.hasUnsavedChanges()).toBeFalse();
    expect(dirty).not.toHaveBeenCalled();
  });

  it('allows cancelling preparation before the editor can answer dirty-state queries', async () => {
    const { service, dirty } = fixture('blockly', { ready: false });

    service.beginBlocklyProjectLoad('/failed');
    expect(await service.hasUnsavedChanges()).toBeFalse();
    expect(dirty).not.toHaveBeenCalled();
  });

  it('still checks a loaded code editor that used the legacy opening route', async () => {
    const { service, dirty } = fixture('coder', { ready: false });

    service.beginBlocklyProjectLoad('/failed');
    service.stateSubject.next('loaded');
    await expectAsync(service.hasUnsavedChanges()).toBeRejectedWithError(/not configured/);
    expect(dirty).toHaveBeenCalledTimes(1);
  });

  it('does not let late load success or failure revive a cancelled or closed project', () => {
    const { service } = fixture('blockly', { ready: false });

    service.beginBlocklyProjectLoad('/failed');
    service.getProjectDependencySession('/failed');
    service.dependencyLifecycle.cancel('/failed');
    service.markBlocklyProjectLoaded('/failed');
    service.markBlocklyProjectLoadFailed('/failed', 'late error');
    expect(service.stateSubject.value).toBe('loading');
    service.currentProjectPathSubject.next('');

    service.loadingBlocklyProjectPath = '';

    service.stateSubject.next('default');
    service.dependencyLifecycle.release(service.dependencyLifecycle.get('/failed'));
    service.markBlocklyProjectLoadFailed('/failed', 'late error');
    expect(service.stateSubject.value).toBe('default');
    expect(service.blocklyProjectLoadFailure).toBeNull();
  });

  for (const [mode, status] of [
    ['blockly', { ready: true }], ['blockly', { ready: false }], ['coder', { ready: false, error: 'coder error' }],
  ] as const) it(`retains the dirty-state error boundary for ${mode} ${JSON.stringify(status)}`, async () => {
    const { service, dirty } = fixture(mode, status);

    await expectAsync(service.hasUnsavedChanges()).toBeRejectedWithError(/not configured/);
    expect(dirty).toHaveBeenCalledTimes(1);
  });
});

describe('project lifecycle admission across sessions', () => {
  function fixture() {
    const service: any = Object.create(ProjectService.prototype);
    const registry = new AiOperationRegistryService();
    service.projectNavigationIntentRevision = 0;
    service.projectLifecycle = new ProjectLifecycleGate();
    service.currentProjectPathSubject = new BehaviorSubject('/a');
    service.stateSubject = new BehaviorSubject('loaded');
    service.projectOpenTask = null;
    service.projectNavigationIntentRevision = 0;
    service.projectOpeningChangedSubject = new Subject<void>();
    service.projectOpeningChanged$ = service.projectOpeningChangedSubject.asObservable();
    service.coderProjectsSubject = new BehaviorSubject([]);
    service.coderOperationsSubject = new BehaviorSubject(new Map());
    service.messageService = { warning: jasmine.createSpy('warning') };
    service.stateSubject = new BehaviorSubject('loaded');

    Object.defineProperty(service, 'router', { value: { url: '/main/guide' } });

    service.getProjectMode = () => 'blockly';
    service.save = jasmine.createSpy('save').and.resolveTo({ success: true });
    service.projectOpenInternal = jasmine.createSpy('open').and.resolveTo(true);
    service.closeInternal = jasmine.createSpy('close').and.resolveTo(true);
    service.stopProjectCommands = jasmine.createSpy('stopCommands').and.resolveTo();

    Object.defineProperty(service, 'application', { value: { hasActiveProjectMutation: (path: string) => registry.hasBlocking(path), closeConnectionGraphWindows: async () => true } });

    return { service, registry };
  }

  function coderCloseFixture() {
    const { service } = fixture();
    service.projectNavigationIntentRevision = 0;
    service.getProjectMode = () => 'coder';
    service.application.hasSavedCoderProject = jasmine.createSpy('hasSavedCoderProject').and.resolveTo(true);
    return service;
  }

  it('reports a Coder lifecycle refusal as unsent only before invoking the editor', async () => {
    const service = coderCloseFixture();
    const original = window['fs'];
    const attachment = { version: 1, root: '/a', identity: { dev: '1', ino: '2', birthtimeNs: '3' } };
    window['fs'] = { captureProjectAttachment: () => attachment };
    service.viewRevision = 3;
    const workspace = jasmine.createSpy('workspace');
    const bridge = Object.assign(Object.create(BlocklyLiveOperationBridgeService.prototype), {
      projectService: service, coderRuntime: { getSession: () => ({ editorReady: true }) },
      electronService: { currentRendererGeneration: 2 }, coderEditor: { workspace },
      ngZone: { run: (task: () => unknown) => task() },
    });
    const commit = async () => {
      const send = jasmine.createSpy('send');
      await bridge.handleIpcPayload({ send }, {
        requestId: crypto.randomUUID(), operation: 'coder_source', path: '/a', rendererGeneration: 2,
        lifecycle: { version: 1, sourceProject: '/a', rendererGeneration: 2 },
        workspace: { resource: 'coder.file', action: 'commit', operationId: crypto.randomUUID() },
        params: { viewRevision: 3, file: 'sketch/src/a.cpp', attachment },
      });
      return send.calls.mostRecent().args[1];
    };
    try {
      const lease = service.acquireProjectLifecycle(['/a']);
      const busy = await commit();
      lease.release();
      expect(busy).toEqual(jasmine.objectContaining({ ok: false, code: 'PROJECT_OPERATION_BUSY', commandDispatched: false }));
      expect(workspace).not.toHaveBeenCalled();

      workspace.and.rejectWith(Object.assign(new Error('late error'), { code: 'PROJECT_OPERATION_BUSY' }));
      expect((await commit()).commandDispatched).not.toBeFalse();
      expect(workspace).toHaveBeenCalledTimes(1);
      service.viewRevision++;
      expect(await commit()).toEqual(jasmine.objectContaining({ code: 'CODER_SOURCE_TARGET_UNCONFIRMED', commandDispatched: false }));
      expect(workspace).toHaveBeenCalledTimes(1);
    } finally {
      window['fs'] = original;
    }
  });

  it('allows manual open, reload and close while a session remains active', async () => {
    const { service, registry } = fixture();

    registry.setActive('chat', true, { projectPath: '/a', sessionId: 'session-a' });
    expect(await service.projectOpen('/b')).toBeTrue();
    expect(await service.projectOpen('/a', { reason: 'reload' })).toBeTrue();
    expect(await service.close()).toBeTrue();
    expect(registry.hasActive('/a')).toBeTrue();
  });

  it('does not let chat tool names or the former close bypass evade a real write', async () => {
    const { service, registry } = fixture();

    registry.setActive('write', true, { projectPath: '/a', blocksProjectLifecycle: true });

    for (const reason of ['open', 'reload', 'chat-tool-open', 'chat-tool-reload', 'chat-tool-create']) {
      expect(await service.projectOpen('/b', { reason })).toBeFalse();
    }

    expect(await service.close({ allowDuringChatTool: true })).toBeFalse();
    expect(service.projectOpenInternal).not.toHaveBeenCalled();
    expect(service.closeInternal).not.toHaveBeenCalled();
  });

  it('keeps board ownership during its internal reload while blocking unrelated disposal', async () => {
    const { service, registry } = fixture();

    registry.setActive('chat', true, { projectPath: '/a' });

    const board = service.acquireProjectLifecycle(['/a']);

    service.boardSwitchLifecycle = { projectPath: '/a', token: board.token };

    expect(await service.projectOpen('/b', { reason: 'chat-tool-open' })).toBeFalse();
    expect(await service.close()).toBeFalse();
    await expectAsync(service.reloadAfterBoardSwitch('/a')).toBeResolved();
    expect(service.isProjectTransitionInProgress('/a')).toBeTrue();
    board.release(); expect(service.isProjectTransitionInProgress('/a')).toBeFalse();
  });

  it('propagates reload rejection instead of reporting a completed board switch', async () => {
    const { service } = fixture();

    service.projectOpenInternal.and.resolveTo(false);
    await expectAsync(service.reloadAfterBoardSwitch('/a')).toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_RELOAD_REJECTED' }));
    expect(service.isProjectTransitionInProgress('/a')).toBeFalse();
  });

  it('waits for the latest Blockly edits to save before board reload', async () => {
    const { service } = fixture();
    let finishSave!: (value: { success: boolean }) => void;

    service.save.and.returnValue(new Promise(resolve => { finishSave = resolve; }));

    const reload = service.reloadAfterBoardSwitch('/a');

    expect(service.save).toHaveBeenCalledOnceWith('/a');
    expect(service.projectOpenInternal).not.toHaveBeenCalled();
    finishSave({ success: true });

    await reload;

    expect(service.projectOpenInternal).toHaveBeenCalledTimes(1);
  });

  it('retains the edited workspace when saving before board reload fails', async () => {
    const { service } = fixture();

    service.save.and.resolveTo({ success: false, error: 'disk full' });
    await expectAsync(service.reloadAfterBoardSwitch('/a')).toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_RELOAD_REJECTED' }));
    expect(service.projectOpenInternal).not.toHaveBeenCalled();
  });

  it('allows activating retained Coder projects during another project write, but not reload/disposal', async () => {
    const { service, registry } = fixture();

    service.getProjectMode = () => 'coder';

    service.coderProjectsSubject.next([{ path: '/a' }, { path: '/b' }]);
    registry.setActive('write-b', true, { projectPath: '/b', blocksProjectLifecycle: true });
    expect(await service.projectOpen('/b', { reason: 'chat-tool-open' })).toBeTrue();
    expect(await service.projectOpen('/b', { reason: 'chat-tool-reload' })).toBeFalse();
    expect(await service.close()).toBeFalse();
    registry.setActive('write-a', true, { projectPath: '/a', blocksProjectLifecycle: true });
    expect(await service.projectOpen('/a')).toBeFalse(); // implicit same-path reload
  });

  it('protects save-through-close and does not dispose if saving fails', async () => {
    const { service } = fixture();

    service.getBlocklyProjectLoadStatus = () => ({ ready: true });

    service.save = jasmine.createSpy('save').and.callFake(async () => {
      expect(service.isProjectTransitionInProgress('/a')).toBeTrue();
      expect(await service.projectOpen('/b')).toBeFalse();

      return { success: false, error: 'disk full' };
    });

    await expectAsync(service.close({ save: true })).toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_SAVE_FAILED' }));
    expect(service.closeInternal).not.toHaveBeenCalled();
    expect(service.isProjectTransitionInProgress('/a')).toBeFalse();
  });

  it('saves the exact Coder target before closing even without a ready Blockly runtime', async () => {
    const service = coderCloseFixture();
    service.getBlocklyProjectLoadStatus = jasmine.createSpy('getBlocklyProjectLoadStatus').and.returnValue({ ready: false });
    service.coderProjectsSubject.next([{ path: '/a' }, { path: '/b' }]);
    service.save.and.callFake(async (path: string) => {
      expect(service.isProjectTransitionInProgress(path)).toBeTrue();
      expect(service.isCoderSaveClosePending).toBeTrue();
      expect(service.closeInternal).not.toHaveBeenCalled();
      return { success: true };
    });
    service.closeInternal.and.callFake(async () => {
      expect(service.isCoderSaveClosePending).toBeTrue();
      return true;
    });
    expect(await service.close({ save: true })).toBeTrue();
    expect(service.isCoderSaveClosePending).toBeFalse();
    expect(service.save).toHaveBeenCalledOnceWith('/a');
    expect(service.getBlocklyProjectLoadStatus).not.toHaveBeenCalled();
    expect(service.application.hasSavedCoderProject.calls.allArgs()).toEqual([['/b'], ['/b'], ['/a']]);
    expect(service.closeInternal).toHaveBeenCalledOnceWith(['/a', '/b'], undefined);
  });

  it('keeps a Coder editor open on a failed save and permits a new close', async () => {
    const service = coderCloseFixture();
    service.save.and.resolveTo({ success: false, error: 'read-only source' });
    await expectAsync(service.close({ save: true })).toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_SAVE_FAILED' }));
    expect(service.currentProjectPath).toBe('/a');
    expect(service.closeInternal).not.toHaveBeenCalled();
    expect(service.isProjectTransitionInProgress('/a')).toBeFalse();
    expect(service.isCoderSaveClosePending).toBeFalse();
    service.save.and.resolveTo({ success: true });
    expect(await service.close({ save: true })).toBeTrue();
  });

  it('rejects closing a Coder view with a dirty or unconfirmed retained tab before any save', async () => {
    const service = coderCloseFixture();
    service.coderProjectsSubject.next([{ path: '/a' }, { path: '/b' }]);
    service.application.hasSavedCoderProject.and.resolveTo(false);
    await expectAsync(service.close({ save: true })).toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_CLOSE_UNSAVED_CHANGES' }));
    expect(service.application.hasSavedCoderProject).toHaveBeenCalledOnceWith('/b');
    expect(service.save).not.toHaveBeenCalled();
    expect(service.stopProjectCommands).not.toHaveBeenCalled();
    expect(service.closeInternal).not.toHaveBeenCalled();
  });

  it('leaves Coder open when edits arrive before post-save verification', async () => {
    const service = coderCloseFixture();
    service.application.hasSavedCoderProject.and.resolveTo(false);
    await expectAsync(service.close({ save: true })).toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_CLOSE_UNSAVED_CHANGES' }));
    expect(service.save).toHaveBeenCalledOnceWith('/a');
    expect(service.closeInternal).not.toHaveBeenCalled();
  });

  it('does not close the active project for a stale cross-project tool request', async () => {
    const { service } = fixture();
    const bridge: any = Object.create(BlocklyLiveOperationBridgeService.prototype);
    bridge.projectService = service;

    const result = await bridge.execute({ operation: 'project_close', path: '/other' });

    expect(result.reason).toBe('project_mismatch');
    expect(service.closeInternal).not.toHaveBeenCalled();
    service.currentProjectPathSubject.next('');
    expect((await bridge.execute({ operation: 'project_close', path: '/other' })).ok).toBeTrue();
    expect(service.closeInternal).not.toHaveBeenCalled();
  });

  it('releases lifecycle ownership if the loader throws', async () => {
    const { service } = fixture();

    service.projectOpenInternal.and.rejectWith(new Error('load failed'));
    await expectAsync(service.projectOpen('/b')).toBeRejectedWithError('load failed');
    expect(service.isProjectTransitionInProgress('/a')).toBeFalse();
    expect(service.isProjectTransitionInProgress('/b')).toBeFalse();
  });

  it('notifies after setting an opening task and after clearing that exact task', async () => {
    const { service } = fixture();
    let finishOpen!: (opened: boolean) => void;

    service.projectOpenInternal.and.returnValue(new Promise<boolean>(resolve => { finishOpen = resolve; }));

    const notifications: Array<{ path: string | null; opening: boolean }> = [];

    service.projectOpeningChanged$.subscribe(() => notifications.push({
      path: service.projectOpenTask?.path ?? null,
      opening: service.isProjectOpening,
    }));

    const opening = service.projectOpen('/b');

    expect(service.projectOpenTask.path).toBe('/b');
    expect(notifications).toEqual([{ path: '/b', opening: true }]);
    finishOpen(true);
    await expectAsync(opening).toBeResolvedTo(true);
    expect(service.projectOpenTask).toBeNull();

    expect(notifications).toEqual([
      { path: '/b', opening: true },
      { path: null, opening: false },
    ]);
  });

  it('remains opening when loaded is published before the task clears and then notifies readiness', async () => {
    const { service } = fixture();

    service.stateSubject.next('loading');

    let finishOpen!: (opened: boolean) => void;

    service.projectOpenInternal.and.returnValue(new Promise<boolean>(resolve => { finishOpen = resolve; }));

    const notifications: Array<{ state: string; opening: boolean }> = [];
    const openingAtLoaded: boolean[] = [];

    service.projectOpeningChanged$.subscribe(() => notifications.push({
      state: service.stateSubject.value,
      opening: service.isProjectOpening,
    }));

    service.stateSubject.subscribe((state: string) => {
      if (state === 'loaded') openingAtLoaded.push(service.isProjectOpening);
    });

    const opening = service.projectOpen('/b');

    service.stateSubject.next('loaded');
    expect(openingAtLoaded).toEqual([true]);
    expect(service.isProjectOpening).toBeTrue();
    expect(notifications).toEqual([{ state: 'loading', opening: true }]);
    finishOpen(true);

    await opening;

    expect(service.isProjectOpening).toBeFalse();

    expect(notifications).toEqual([
      { state: 'loading', opening: true },
      { state: 'loaded', opening: false },
    ]);
  });

  it('does not clear a replacement root task or notify its readiness from an old finally', async () => {
    const { service } = fixture();
    let finishOpen!: (opened: boolean) => void;

    service.projectOpenInternal.and.returnValue(new Promise<boolean>(resolve => { finishOpen = resolve; }));

    const notifications: Array<{ root: string; opening: boolean }> = [];

    service.projectOpeningChanged$.subscribe(() => notifications.push({
      root: service.currentProjectPath,
      opening: service.isProjectOpening,
    }));

    const openingA = service.projectOpen('/a');
    const taskA = service.projectOpenTask;

    const replacement = {
      ...taskA,
      path: '/b',
      paths: ['/b'],
      // Reusing the promise deliberately proves task identity, not promise identity.
      promise: taskA.promise,
      lease: { token: Symbol('replacement-b'), release: jasmine.createSpy('releaseB') },
    };

    service.currentProjectPathSubject.next('/b');

    service.projectOpenTask = replacement;

    finishOpen(true);

    await openingA;

    expect(service.projectOpenTask).toBe(replacement);
    expect(service.isProjectOpening).toBeTrue();
    expect(replacement.lease.release).not.toHaveBeenCalled();
    expect(notifications).toEqual([{ root: '/a', opening: true }]);
    expect(service.isProjectTransitionInProgress('/a')).toBeFalse();
  });

  it('clears and notifies the exact failed task while preserving the original error', async () => {
    const { service } = fixture();
    const failure = new Error('loader failed after opening');
    let failOpen!: (error: Error) => void;

    service.projectOpenInternal.and.returnValue(new Promise<boolean>((_resolve, reject) => { failOpen = reject; }));

    const notifications: Array<{ path: string | null; opening: boolean }> = [];

    service.projectOpeningChanged$.subscribe(() => notifications.push({
      path: service.projectOpenTask?.path ?? null,
      opening: service.isProjectOpening,
    }));

    const opening = service.projectOpen('/b');

    expect(notifications).toEqual([{ path: '/b', opening: true }]);
    failOpen(failure);
    expect(await opening.catch((error: unknown) => error)).toBe(failure);
    expect(service.projectOpenTask).toBeNull();
    expect(service.isProjectTransitionInProgress('/a')).toBeFalse();
    expect(service.isProjectTransitionInProgress('/b')).toBeFalse();

    expect(notifications).toEqual([
      { path: '/b', opening: true },
      { path: null, opening: false },
    ]);
  });

  it('ends loading if editor teardown rejects before the new editor can report failure, and permits retry', async () => {
    const { service } = fixture();

    service.stateSubject = new BehaviorSubject('loaded');

    const failure = new Error('FocusManager teardown failed');

    service.projectOpenInternal.and.callFake(async (path: string) => {
      service.beginBlocklyProjectLoad(path);

      throw failure;
    });

    await expectAsync(service.projectOpen('/a', { reason: 'reload' })).toBeRejectedWith(failure);
    expect(service.stateSubject.value).toBe('error');
    expect(service.isProjectOpening).toBeFalse();
    expect(service.getBlocklyProjectLoadStatus('/a').error).toBe(failure.message);
    expect(service.isProjectTransitionInProgress('/a')).toBeFalse();

    service.projectOpenInternal.and.callFake(async (path: string) => {
      service.beginBlocklyProjectLoad(path);
      service.markBlocklyProjectLoaded(path);

      return true;
    });

    expect(await service.projectOpen('/a', { reason: 'reload' })).toBeTrue();
    expect(service.stateSubject.value).toBe('loaded');
    expect(service.blocklyProjectLoadFailure).toBeNull();
  });

  it('does not overwrite another load or Coder state when opening fails before Blockly preparation', async () => {
    const { service } = fixture();

    service.stateSubject = new BehaviorSubject('loaded');

    service.projectOpenInternal.and.rejectWith(new Error('preparation failed'));
    await expectAsync(service.projectOpen('/b')).toBeRejected();
    expect(service.stateSubject.value).toBe('loaded');
    service.beginBlocklyProjectLoad('/other');
    await expectAsync(service.projectOpen('/b')).toBeRejected();
    expect(service.stateSubject.value).toBe('loading');
    expect(service.loadingBlocklyProjectPath).toBe('/other');
  });

  it('protects the entire host mutation including its asynchronous tail and always releases it', async () => {
    const { service, registry } = fixture();
    const bridge: any = Object.create(BlocklyLiveOperationBridgeService.prototype);
    bridge.projectService = service; bridge.aiOperations = registry; bridge.mutationSequence = 0;

    bridge.executeOperation = async () => {
      expect(registry.hasBlocking('/a')).toBeTrue();
      expect(await service.close()).toBeFalse();

      throw new Error('write failed');
    };
    await expectAsync(bridge.executeAdmittedOperation({ operation: 'project_save', path: '/a' }, { version: 2, requestId: 'pub2-00000000-0000-4000-8000-000000000001', operation: 'project_save' })).toBeRejectedWithError('write failed');
    expect(registry.hasBlocking('/a')).toBeFalse();
  });

  it('rejects new writes while an authorized board reload holds the project', async () => {
    const { service, registry } = fixture();
    const board = service.acquireProjectLifecycle(['/a']);
    const bridge: any = Object.create(BlocklyLiveOperationBridgeService.prototype);
    bridge.projectService = service; bridge.aiOperations = registry;
    bridge.executeOperation = jasmine.createSpy('operation');
    const result = await bridge.executeAdmittedOperation({ operation: 'project_save', path: '/a' }, { version: 2, requestId: 'pub2-00000000-0000-4000-8000-000000000001', operation: 'project_save' });
    expect(result.reason).toBe('project_lifecycle_busy');
    expect(bridge.executeOperation).not.toHaveBeenCalled();
    board.release();
  });

  it('admits only the owning dependency-history synchronization and always permits token cleanup', async () => {
    const { service, registry } = fixture();
    const lease = service.acquireProjectLifecycle(['/a']);

    service.libraryHistoryNavigation = { token: 'history-owner', projectPath: '/a' };
    const bridge: any = Object.create(BlocklyLiveOperationBridgeService.prototype);
    bridge.projectService = service; bridge.aiOperations = registry; bridge.mutationSequence = 0;
    bridge.executeOperation = jasmine.createSpy('operation').and.resolveTo({ ok: true });
    const call = (action: string, token = 'history-owner') => bridge.execute({ operation: 'library_history_navigation', path: '/a', params: { action, token } });

    try {
      expect((await call('synchronize', 'other')).reason).toBe('project_lifecycle_busy');
      expect((await call('begin')).reason).toBe('project_lifecycle_busy');
      expect(bridge.executeOperation).not.toHaveBeenCalled();
      expect((await call('synchronize')).ok).toBeTrue();
      expect((await call('release')).ok).toBeTrue();
      expect(registry.hasBlocking('/a')).toBeFalse();
    } finally { service.libraryHistoryNavigation = undefined; lease.release(); }
  });

  it('routes owned dependency synchronization through the mounted editor and releases after runtime failure', async () => {
    const bridge: any = Object.create(BlocklyLiveOperationBridgeService.prototype);

    bridge.projectService = { currentProjectPath: '/a', getProjectMode: () => 'blockly',
      isLibraryMutationInProgress: () => true, ownsLibraryHistoryNavigation: (token: string) => token === 'owned',
      synchronizeLibraryHistoryNavigation: jasmine.createSpy('sync').and.resolveTo(),
      releaseLibraryHistoryNavigation: jasmine.createSpy('release') };

    bridge.getProjectRuntimeStatus = () => ({ ready: true });

    const call = (action: string) => bridge.executeOperation({ operation: 'library_history_navigation', params: { action, token: 'owned', changedPaths: ['package.json'] } });

    expect((await call('synchronize')).ok).toBeTrue();
    expect(bridge.projectService.synchronizeLibraryHistoryNavigation).toHaveBeenCalledOnceWith('owned', ['package.json']);

    bridge.getProjectRuntimeStatus = () => ({ ready: false });

    expect((await call('release')).ok).toBeTrue();
    expect(bridge.projectService.releaseLibraryHistoryNavigation).toHaveBeenCalledOnceWith('owned');
  });

  for (const sameBoard of [false, true]) {
    it(`protects board runtime synchronization and readback after native ownership ends (sameBoard=${sameBoard})`, async () => {
      const { service, registry } = fixture();
      const target = '@aily-project/board-new';
      let board = sameBoard ? target : '@aily-project/board-old';
      service.currentBoardConfig = {};
      service.isAilyCodeProject = () => false;
      service.getRuntimeBoardModule = () => board;
      service.getPackageJson = async () => ({ dependencies: { [board]: '1' } });
      service.getBlocklyProjectLoadStatus = () => ({ ready: true });

      service.changeBoard = async () => {
        expect(registry.hasBlocking('/a')).toBeFalse();

        const lease = service.acquireProjectLifecycle(['/a']);

        service.boardSwitchLifecycle = { projectPath: '/a', token: lease.token };

        try { await service.reloadAfterBoardSwitch('/a'); board = target; }
        finally { service.boardSwitchLifecycle = null; lease.release(); }
      };

      const bridge: any = Object.create(BlocklyLiveOperationBridgeService.prototype);
      bridge.projectService = service; bridge.aiOperations = registry;
      bridge.configService = { init: async () => {}, boardDict: { [target]: { version: '1' } } };
      bridge.blocklyEditor = { setAiWritingActive: jasmine.createSpy('canvasMask') };
      bridge.aiWritingDepth = 0;

      bridge.executeLibraryRuntimeSync = async () => {
        expect(registry.hasBlocking('/a')).toBeTrue();
        expect(await service.close()).toBeFalse();

        return { ready: true };
      };

      registry.setActive('chat', true, { projectPath: '/a' });
      expect((await bridge.executeBoardSwitch({ boardName: target,
        saveRequest: boardPublicationRequest({ kind: 'board-switch', boardName: target }) })).ok).toBeTrue();
      expect(bridge.blocklyEditor.setAiWritingActive).not.toHaveBeenCalled();
      expect(registry.hasActive('/a')).toBeTrue();
      expect(registry.hasBlocking('/a')).toBeFalse();
      expect(service.isProjectTransitionInProgress('/a')).toBeFalse();
    });
  }
});

describe('AI library runtime recovery notice', () => {
  const project = '/counter', first = '@aily-project/lib-one', second = '@aily-project/lib-two';
  function fixture() {
    const notices = new NoticeService({} as any);
    const error = { state: 'error', projectPath: project, failureKind: 'libraries' as const,
      failedLibraries: [first, second], detail: 'install failed', sendToLog: false };
    notices.update(error);
    const bridge: any = Object.create(BlocklyLiveOperationBridgeService.prototype);
    const runtime = { active: true, loadedLibraries: [first], toolboxLibraries: [first], failedLibraries: [second] };
    Object.assign(bridge, { notices, blocklyEditor: { getLibraryRuntimeSnapshot: () => runtime },
      projectService: { currentProjectPath: project, getBlocklyProjectLoadStatus: () => ({ ready: true }),
        ensureBlocklyLibraryRuntimeReady: async () => {} } });
    return { notices, error, runtime, sync: (packages: string[]) => bridge.executeLibraryRuntimeSync({ packages }) };
  }

  it('retains a partially restored warning and retires it only after all named packages are ready', async () => {
    const { notices, error, runtime, sync } = fixture();
    notices.setWorkspaceNotice(error);
    notices.rememberProjectWarning(project, error);
    notices.finishWarningDismissal(error);
    expect((await sync([first])).ok).toBeTrue();
    expect(notices.hasProjectWarning(project)).toBeTrue();
    expect((await sync([second])).ok).toBeFalse();
    expect(notices.hasProjectWarning(project)).toBeTrue();
    runtime.loadedLibraries.push(second);
    runtime.toolboxLibraries.push(second);
    runtime.failedLibraries.length = 0;
    const busy = { state: 'doing', title: 'AI' };
    notices.updateOwned('chat', busy);
    expect((await sync([second])).ok).toBeTrue();
    expect(notices.data).toBe(busy);
    expect(notices.hasProjectWarning(project)).toBeFalse();
  });

  it('returns successful runtime sync and allows the next operation if dismissal throws', async () => {
    const { notices, runtime, sync } = fixture();
    runtime.loadedLibraries.push(second);
    runtime.toolboxLibraries.push(second);
    runtime.failedLibraries.length = 0;
    const clear = spyOn(notices, 'clear').and.throwError('panel already destroyed');
    expect((await sync([first, second])).ready).toBeTrue();
    expect(clear).toHaveBeenCalledTimes(1);
    notices.update({ state: 'doing', title: 'next' });
    expect((await sync([first])).ok).toBeTrue();
    expect(notices.data.title).toBe('next');
    expect(clear).toHaveBeenCalledTimes(1);
  });
});
