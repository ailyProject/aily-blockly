import { CodeEditorFrameComponent } from './code-editor-frame.component';
import { fakeAsync, flushMicrotasks } from '@angular/core/testing';
import { ProjectService } from '@domain/project/public-api';

describe('CodeEditorFrameComponent dependency preparation', () => {
  it('checks the installed board on project load and again when a board switch reloads the project', fakeAsync(() => {
    const root = '/project';
    const originalPath = window['path'];
    window['path'] = { resolve: (path: string) => path };
    const lifecycle = (Object.create(ProjectService.prototype) as any).dependencyLifecycle;
    const component: any = Object.create(CodeEditorFrameComponent.prototype);
    const openBoard = { name: '@aily-project/board-open', auth: true };
    const switchedBoard = { name: '@aily-project/board-switched', auth: true };
    const openLogin = jasmine.createSpy('openLogin');
    let board = openBoard;
    Object.assign(component, {
      active: true,
      coderBootstrapGeneration: 0,
      electronService: { isElectron: false, readFile: () => '{"name":"project","type":"coder"}', setTitle() {} },
      configService: { getApplicationName: () => 'Coder' },
      aiCoderDiffBridge: { setWorkspaceRoot() {} },
      projectService: {
        getProjectDependencySession: (path: string) => lifecycle.ensure(path),
        assertProjectDependencySession: (session: any) => lifecycle.assertCurrent(session),
        runProjectDependencyTask: (session: any, work: () => Promise<void>) => lifecycle.run(session, work),
        finishProjectDependencyPreparation: (session: any) => lifecycle.finishPreparation(session),
        discardLibraryChanges: async () => {},
        addRecentlyProject() {},
        stateSubject: { next() {} },
        syncCurrentBoardConfig: async () => true,
        getBoardModule: async () => board.name,
        getBoardPackageJson: async () => board,
      },
      boardAuthPrompt: { promptIfRequired: async (manifest: unknown, canPrompt: () => boolean) => {
        await Promise.resolve();
        if (canPrompt()) openLogin(manifest);
      } },
      beginCoderEmbedLoading() {},
      ensureProjectPackageJsonExists: async () => {},
      ensureNpmDepsWithRetry: async () => {},
      initCoderEmbed: async () => {},
      setupBuildOutputsWatch() {},
    });
    try {
      lifecycle.beginPreparation(root);
      void component.bootstrap(root);
      flushMicrotasks();
      expect(openLogin).toHaveBeenCalledOnceWith(openBoard);

      void component.promptLoginForAuthRequiredBoard(root);
      flushMicrotasks();
      expect(openLogin).toHaveBeenCalledTimes(1);

      board = switchedBoard;
      lifecycle.beginPreparation(root);
      void component.bootstrap(root);
      flushMicrotasks();
      expect(openLogin.calls.allArgs()).toEqual([[openBoard], [switchedBoard]]);
    } finally { window['path'] = originalPath; }
  }));

  it('keeps preparation active after the iframe starts until platform dependencies settle', fakeAsync(() => {
    const originalPath = window['path'];
    window['path'] = { resolve: (path: string) => path };
    const lifecycle = (Object.create(ProjectService.prototype) as any).dependencyLifecycle;
    const session = lifecycle.beginPreparation('/project');
    const component: any = Object.create(CodeEditorFrameComponent.prototype);
    component.coderBootstrapGeneration = 0;
    component.electronService = { isElectron: false };
    component.projectService = {
      getProjectDependencySession: (path: string) => lifecycle.ensure(path),
      assertProjectDependencySession: (current: any) => lifecycle.assertCurrent(current),
      runProjectDependencyTask: (current: any, work: () => Promise<any>) => lifecycle.run(current, work),
      finishProjectDependencyPreparation: (current: any) => lifecycle.finishPreparation(current),
      discardLibraryChanges: jasmine.createSpy('discardLibraries').and.resolveTo(),
    };
    component.beginCoderEmbedLoading = () => {};
    component.ensureProjectPackageJsonExists = async () => {};
    component.loadProject = async () => {};
    component.initCoderEmbed = jasmine.createSpy('initEmbed').and.resolveTo();
    component.setupBuildOutputsWatch = jasmine.createSpy('watch');
    let finish!: () => void;
    component.npmService = { ensureProjectAndBoardDeps: jasmine.createSpy('dependencies').and.returnValue(
      new Promise<void>(resolve => { finish = resolve; }),
    ) };
    let complete = false;
    try {
      component.bootstrap('/project').then(() => { complete = true; });
      flushMicrotasks();
      expect(component.initCoderEmbed).toHaveBeenCalled();
      expect(component.projectService.discardLibraryChanges).toHaveBeenCalledOnceWith('/project', true, false, true);
      expect(component.setupBuildOutputsWatch).toHaveBeenCalledOnceWith('/project');
      expect(lifecycle.isBusy('/project')).toBeTrue();
      expect(complete).toBeFalse();
      finish();
      flushMicrotasks();
      expect(complete).toBeTrue();
      expect(lifecycle.isBusy('/project')).toBeFalse();
    } finally { window['path'] = originalPath; }
  }));

  it('opens the workbench after an install failure and retries without remounting it', async () => {
    const originalPath = window['path'];
    window['path'] = { resolve: (path: string) => path };
    const lifecycle = (Object.create(ProjectService.prototype) as any).dependencyLifecycle;
    const root = '/project';
    const session = lifecycle.beginPreparation(root);
    const component: any = Object.create(CodeEditorFrameComponent.prototype);
    component.coderBootstrapGeneration = 0;
    component.electronService = { isElectron: false };
    const discard = jasmine.createSpy('restoreDependencies').and.returnValues(
      Promise.resolve('missing dependency'), Promise.resolve(undefined),
    );
    component.projectService = {
      getProjectDependencySession: () => session,
      assertProjectDependencySession: (current: any) => lifecycle.assertCurrent(current),
      runProjectDependencyTask: (current: any, work: () => Promise<any>) => lifecycle.run(current, work),
      finishProjectDependencyPreparation: (current: any) => lifecycle.finishPreparation(current),
      setProjectDependencyResult: (current: any, ready: boolean) => lifecycle.setResult(current, ready),
      isProjectDependencyPreparationInProgress: (path: string) => lifecycle.isBusy(path),
      discardLibraryChanges: discard,
    };
    const notice = { update: jasmine.createSpy('notice'), clear: jasmine.createSpy('clear') };
    component.coderRuntime = { getSession: () => ({ notice }) };
    component.translate = { instant: (key: string) => key };
    component.beginCoderEmbedLoading = () => {};
    component.ensureProjectPackageJsonExists = async () => {};
    component.loadProject = jasmine.createSpy('loadProject').and.resolveTo();
    component.initCoderEmbed = jasmine.createSpy('initEmbed').and.resolveTo();
    component.setupBuildOutputsWatch = () => {};
    component.ensureNpmDepsWithRetry = jasmine.createSpy('prepareDependencies').and.callFake(async () => {
      lifecycle.setResult(session, true);
    });
    try {
      await component.bootstrap(root);
      expect(lifecycle.getStatus(root)).toBe('error');
      expect(component.loadProject).toHaveBeenCalledOnceWith(root, session);
      expect(component.initCoderEmbed).toHaveBeenCalledTimes(1);
      expect(component.ensureNpmDepsWithRetry).not.toHaveBeenCalled();
      const failure = notice.update.calls.mostRecent().args[0];
      expect(failure).toEqual(jasmine.objectContaining({ state: 'error', detail: 'missing dependency', sendToLog: true }));

      failure.onRetry();
      failure.onRetry();
      await lifecycle.waitForIdle(session);
      expect(discard).toHaveBeenCalledTimes(2);
      expect(notice.clear).toHaveBeenCalledTimes(1);
      expect(component.ensureNpmDepsWithRetry).toHaveBeenCalledOnceWith(root, session);
      expect(lifecycle.getStatus(root)).toBe('ready');
      expect(component.initCoderEmbed).toHaveBeenCalledTimes(1);
    } finally { window['path'] = originalPath; }
  });

  it('prepares the runtime during library recovery and mounts only after recovery completes', fakeAsync(() => {
    const originalPath = window['path'];
    window['path'] = { resolve: (path: string) => path };
    const lifecycle = (Object.create(ProjectService.prototype) as any).dependencyLifecycle;
    lifecycle.beginPreparation('/project');
    const component: any = Object.create(CodeEditorFrameComponent.prototype);
    component.coderBootstrapGeneration = 0;
    component.electronService = { isElectron: true };
    let restore!: () => void;
    component.projectService = {
      getProjectDependencySession: (path: string) => lifecycle.ensure(path),
      assertProjectDependencySession: (session: any) => lifecycle.assertCurrent(session),
      runProjectDependencyTask: (session: any, work: () => Promise<any>) => lifecycle.run(session, work),
      finishProjectDependencyPreparation: (session: any) => lifecycle.finishPreparation(session),
      discardLibraryChanges: () => new Promise<void>(resolve => { restore = resolve; }),
    };
    const runtime = Promise.resolve({ url: 'http://127.0.0.1:1234/' });
    component.prepareCoderRuntime = jasmine.createSpy('prepareRuntime').and.returnValue(runtime);
    component.beginCoderEmbedLoading = () => {};
    component.ensureProjectPackageJsonExists = async () => {};
    component.loadProject = jasmine.createSpy('loadProject').and.resolveTo();
    component.initCoderEmbed = jasmine.createSpy('initEmbed').and.resolveTo();
    component.setupBuildOutputsWatch = () => {};
    component.ensureNpmDepsWithRetry = async () => {};
    try {
      component.bootstrap('/project');
      flushMicrotasks();
      expect(component.prepareCoderRuntime).toHaveBeenCalledTimes(1);
      expect(component.loadProject).not.toHaveBeenCalled();
      expect(component.initCoderEmbed).not.toHaveBeenCalled();
      restore();
      flushMicrotasks();
      expect(component.initCoderEmbed).toHaveBeenCalledOnceWith('/project', false, lifecycle.get('/project'), runtime);
      expect(lifecycle.isBusy('/project')).toBeFalse();
    } finally { window['path'] = originalPath; }
  }));

  it('does not write delayed embed hints after its session is cancelled', async () => {
    const originalPath = window['path'];
    const originalFs = window['fs'];
    const lifecycle = (Object.create(ProjectService.prototype) as any).dependencyLifecycle;
    const session = lifecycle.beginPreparation('/project');
    const component: any = Object.create(CodeEditorFrameComponent.prototype);
    component.coderEmbedWorkspaceRoot = '/project';
    component.projectService = { assertProjectDependencySession: (current: any) => lifecycle.assertCurrent(current) };
    component.electronService = { exists: () => false, writeFile: jasmine.createSpy('write') };
    window['path'] = { join: (...paths: string[]) => paths.join('/') };
    window['fs'] = { mkdirSync: jasmine.createSpy('mkdir') };
    let finish!: (result: any) => void;
    component.resolveEmbedBuildOutputs = () => new Promise(resolve => { finish = resolve; });
    try {
      const writing = component.writeCoderEmbedHints('/project', session);
      lifecycle.cancel('/project');
      finish({ artifacts: [] });
      await writing;
      expect(window['fs'].mkdirSync).not.toHaveBeenCalled();
      expect(component.electronService.writeFile).not.toHaveBeenCalled();
    } finally { window['path'] = originalPath; window['fs'] = originalFs; }
  });

  it('shares pending runtime preparation and still waits for the startup update gate', async () => {
    const component: any = Object.create(CodeEditorFrameComponent.prototype);
    let finishUpdate!: () => void;
    component.requiredSubapps = { ensureInstalled: jasmine.createSpy('install').and.resolveTo() };
    component.coderEditorUpdates = { ensureUpdatedBeforeLaunch: jasmine.createSpy('update').and.returnValue(
      new Promise<void>(resolve => { finishUpdate = resolve; }),
    ) };
    component.acquireCoderRuntime = jasmine.createSpy('acquire').and.resolveTo({ url: 'http://127.0.0.1:1234/' });
    const first = component.prepareCoderRuntime();
    expect(component.prepareCoderRuntime()).toBe(first);
    await Promise.resolve();
    expect(component.acquireCoderRuntime).not.toHaveBeenCalled();
    finishUpdate();
    await first;
    expect(component.requiredSubapps.ensureInstalled).toHaveBeenCalledTimes(1);
    expect(component.acquireCoderRuntime).toHaveBeenCalledTimes(1);
    expect(component.coderRuntimePreparationPromise).toBeNull();
  });

  it('does not start a runtime for a frame closed while package preparation was pending', async () => {
    const component: any = Object.create(CodeEditorFrameComponent.prototype);
    let installed!: () => void;
    component.requiredSubapps = { ensureInstalled: () => new Promise<void>(resolve => { installed = resolve; }) };
    component.coderEditorUpdates = { ensureUpdatedBeforeLaunch: jasmine.createSpy('update') };
    component.acquireCoderRuntime = jasmine.createSpy('acquire');
    const pending = component.prepareCoderRuntime();
    component.destroyed = true;
    installed();
    await expectAsync(pending).toBeRejectedWithError(/closed during package preparation/);
    expect(component.coderEditorUpdates.ensureUpdatedBeforeLaunch).not.toHaveBeenCalled();
    expect(component.acquireCoderRuntime).not.toHaveBeenCalled();
    expect(component.coderRuntimePreparationPromise).toBeNull();
  });
});

describe('CodeEditorFrameComponent ready timeout lifecycle', () => {
  let component: any;

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-09-02T04:00:00Z'));
    component = Object.create(CodeEditorFrameComponent.prototype);
    component.coderEmbedLoading = true;
    component.coderReadyProtocolSupported = true;
    component.coderSystemSuspended = false;
    component.coderScreenLocked = false;
    component.coderEmbedLoaderVisible = false;
    component.coderEmbedFrameReady = false;
    component.coderEmbedRevealing = false;
    component.coderEmbedSrc = 'http://127.0.0.1:12345/';
    component.coderEmbedError = null;
    component.translate = { instant: () => '代码工作区启动超时，请重试' };
    component.message = { error: jasmine.createSpy('error') };
    spyOn(component, 'detachCoderEmbedFrame');
  });

  afterEach(() => {
    component.clearCoderReadyTimeoutTimer();
    jasmine.clock().uninstall();
  });

  it('does not consume the ready timeout while the system is suspended', () => {
    component.armCoderReadyTimeout();
    component.onCoderRendererLifecycle({ kind: 'suspend', generation: 1 });
    jasmine.clock().tick(2 * 60 * 60 * 1000);

    expect(component.coderEmbedError).toBeNull();
    expect(component.detachCoderEmbedFrame).not.toHaveBeenCalled();

    component.onCoderRendererLifecycle({ kind: 'resume', generation: 1 });
    jasmine.clock().tick(29_999);
    expect(component.coderEmbedError).toBeNull();
    jasmine.clock().tick(1);
    expect(component.coderEmbedError).toBe('代码工作区启动超时，请重试');
  });

  it('keeps the timeout paused until both resume and screen unlock have occurred', () => {
    component.armCoderReadyTimeout();
    component.onCoderRendererLifecycle({ kind: 'lock-screen', generation: 1 });
    component.onCoderRendererLifecycle({ kind: 'suspend', generation: 1 });
    jasmine.clock().tick(2 * 60 * 60 * 1000);

    component.onCoderRendererLifecycle({ kind: 'resume', generation: 1 });
    jasmine.clock().tick(30_000);
    expect(component.coderEmbedError).toBeNull();

    component.onCoderRendererLifecycle({ kind: 'unlock-screen', generation: 1 });
    jasmine.clock().tick(30_000);
    expect(component.coderEmbedError).toBe('代码工作区启动超时，请重试');
  });

  it('stops the old runtime, reinstalls the package, and starts a fresh embed', async () => {
    component.coderEmbedWorkspaceRoot = '/projects/coder-demo';
    component.coderRuntimeHostInfo = { url: 'http://127.0.0.1:12345/' };
    component.coderRuntimeAcquirePromise = null;
    component.beginCoderEmbedLoading = jasmine.createSpy('beginCoderEmbedLoading');
    component.isCurrentCoderWorkspace = jasmine.createSpy('isCurrentCoderWorkspace').and.returnValue(true);
    component.childToolProcess = {
      forceStop: jasmine.createSpy('forceStop').and.resolveTo(),
    };
    component.requiredSubapps = {
      reinstall: jasmine.createSpy('reinstall').and.resolveTo({ installedNow: true }),
    };
    component.initCoderEmbed = jasmine.createSpy('initCoderEmbed').and.resolveTo();

    await component.reinstallCoderEmbed();

    expect(component.childToolProcess.forceStop).toHaveBeenCalledOnceWith('aily-coder-editor');
    expect(component.requiredSubapps.reinstall).toHaveBeenCalledOnceWith('aily-coder-editor');
    expect(component.initCoderEmbed).toHaveBeenCalledOnceWith('/projects/coder-demo', false);
    expect(component.coderRuntimeHostInfo).toBeNull();
  });

  it('does not erase complete catalog context during repeated ready/theme replay', async () => {
    const previousPath = window['path']; window['path'] = { getAppDataPath: () => '/app-data' } as any;
    try {
      const postMessage = jasmine.createSpy('postMessage'); const frame = { postMessage };
      component.coderHostContextGeneration = 0;
      component.coderEmbedFrame = { nativeElement: { contentWindow: frame } };
      component.isCurrentCoderWorkspace = () => true;
      component.translate = { currentLang: 'zh_cn' }; component.themeService = { theme: () => 'dark' };
      component.resolveEmbedBuildOutputs = async () => ({ artifacts: [] });
      component.loadPlatformPackagesForEmbed = async () => [{ name: 'sdk', path: '/sdk' }];
      component.buildBoardProfileForEmbed = async () => ({ boardName: 'esp32' });
      component.codeSuggestionHostBridge = { registerDeclarationRoots: () => {} };
      await component.pushAilyCoderHostContext('/project');
      expect(postMessage.calls.allArgs().filter(args => !args[0].payload.boardProfile).length).toBe(1);
      postMessage.calls.reset();
      await Promise.all([component.pushAilyCoderHostContext('/project'), component.pushAilyCoderHostContext('/project'), component.pushAilyCoderHostContext('/project')]);
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(postMessage.calls.mostRecent().args[0].payload.boardProfile.boardName).toBe('esp32');
    } finally { window['path'] = previousPath; }
  });

  it('reports Coder mutation and removal-preflight failures from the owning iframe', async () => {
    const frameWindow = {};
    const log = { update: jasmine.createSpy('log.update') };
    component.projectPath = '/projects/coder-demo';
    component.coderEmbedFrame = { nativeElement: { contentWindow: frameWindow } };
    component.electronService = { isElectron: true };
    component.simulatorSourceBridge = { receive: () => false };
    component.codeSuggestionHostBridge = { handleMessage: () => false };
    component.coderRuntime = {
      getSession: jasmine.createSpy('getSession').and.returnValue({ log }),
    };
    component.operationFailures = { report: jasmine.createSpy('report') };
    component.message = {
      loading: jasmine.createSpy('loading'),
      success: jasmine.createSpy('success'),
      error: jasmine.createSpy('error'),
    };
    component.translate = {
      instant: jasmine.createSpy('instant').and.callFake((key: string) => ({
        'LIB_MANAGER.INSTALLING': '正在安装',
        'LIB_MANAGER.INSTALLED': '已安装',
        'LIB_MANAGER.INSTALL_FAILED': '安装失败',
        'LIB_MANAGER.UNINSTALLING': '正在卸载',
        'LIB_MANAGER.UNINSTALLED': '已卸载',
        'NPM.UNINSTALL_FAILED_TITLE': '卸载失败',
      }[key])),
    };

    const emit = (
      source: unknown,
      state: 'loading' | 'success' | 'error',
      action: 'install' | 'uninstall',
      error?: string,
    ) =>
      component.onCoderNativeFsMessage({
        source,
        data: {
          channel: 'aily-coder-editor-library-operation-feedback',
          state,
          action,
          libraryName: 'Sensor',
          command: action === 'install'
            ? 'npm install @aily-project-coder/lib-sensor@1.2.3 --save --save-exact --ignore-scripts --no-audit --no-fund'
            : 'npm uninstall @aily-project-coder/lib-sensor --ignore-scripts --no-audit --no-fund',
          error,
          ...(action === 'uninstall' && state === 'error' ? { stage: 'resolve-removal', code: 'CODER_LIBRARY_PROVENANCE_REQUIRED',
            libraryRef: 'coder:@aily-project-coder/lib-sensor' } : {}),
        },
      });

    await emit({}, 'error', 'install', 'stale editor failure');
    expect(log.update).not.toHaveBeenCalled();
    expect(component.operationFailures.report).not.toHaveBeenCalled();

    await emit(frameWindow, 'loading', 'install');
    await emit(frameWindow, 'success', 'install');
    await emit(frameWindow, 'error', 'install', 'npm exited with code 1');
    await emit(frameWindow, 'loading', 'uninstall');
    await emit(frameWindow, 'success', 'uninstall');
    await emit(frameWindow, 'error', 'uninstall', 'package is in use');

    expect(log.update.calls.allArgs()).toEqual([
      [{
        title: '执行命令',
        detail: 'npm install @aily-project-coder/lib-sensor@1.2.3 --save --save-exact --ignore-scripts --no-audit --no-fund',
        state: 'info',
      }],
      [{
        title: '执行命令',
        detail: 'npm uninstall @aily-project-coder/lib-sensor --ignore-scripts --no-audit --no-fund',
        state: 'info',
      }],
    ]);
    expect(component.message.loading.calls.allArgs()).toEqual([
      ['Sensor 正在安装...'],
      ['Sensor 正在卸载...'],
    ]);
    expect(component.message.success.calls.allArgs()).toEqual([
      ['Sensor 已安装'],
      ['Sensor 已卸载'],
    ]);
    expect(component.message.error).not.toHaveBeenCalled();
    expect(component.operationFailures.report.calls.allArgs()).toEqual([
      [jasmine.objectContaining({ operation: 'library_install', projectPath: '/projects/coder-demo', stage: 'library-mutation',
        error: jasmine.objectContaining({ message: 'npm exited with code 1' }) })],
      [jasmine.objectContaining({ operation: 'library_remove', projectPath: '/projects/coder-demo', stage: 'resolve-removal',
        error: jasmine.objectContaining({ message: 'package is in use', code: 'CODER_LIBRARY_PROVENANCE_REQUIRED' }),
        target: { libraryName: 'Sensor', libraryRef: 'coder:@aily-project-coder/lib-sensor' } })],
    ]);
  });
});
