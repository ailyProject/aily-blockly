import { NpmService } from './npm.service';
import { fakeAsync, flushMicrotasks } from '@angular/core/testing';
import { ProjectService } from '@domain/project/public-api';
import { NoticeService } from '@core/app-shell/public-api';
import { LogService } from '@core/platform/public-api';
import { DependencyApplicationAdapter } from '../../../integrations/dependencies/dependency-application.adapter';

function attachProjectDependencies(service: any, projectPath = '/tmp/project') {
  const lifecycle = (Object.create(ProjectService.prototype) as any).dependencyLifecycle;
  const session = lifecycle.beginPreparation(projectPath);
  service.prjService = {
    ...service.prjService,
    getProjectDependencySession: (path = projectPath) => lifecycle.ensure(path),
    assertProjectDependencySession: (current: any) => lifecycle.assertCurrent(current),
    runProjectDependencyTask: (current: any, work: () => Promise<any>) => lifecycle.run(current, work),
    setProjectDependencyResult: (current: any, ready: boolean) => lifecycle.setResult(current, ready),
    getCoderProjectContext: () => service.prjService,
  };
  return { lifecycle, session };
}

describe('NpmService shared dependency operations', () => {
  let oldPath: any, oldFs: any, oldFsp: any, oldIpc: any, oldNpm: any, oldEnv: any, service: any;
  beforeEach(() => {
    oldPath = window['path']; oldFs = window['fs']; oldNpm = window['npm'];
    oldFsp = window['fsp']; oldIpc = window['ipcRenderer'];
    oldEnv = window['env'];
    window['env'] = { get: jasmine.createSpy('envGet').and.resolveTo(undefined) } as any;
    window['path'] = { getAppDataPath: () => '/app', getAilyChildPath: () => '/child', isExists: () => true,
      join: (...parts: string[]) => parts.join('/'), basename: (s: string) => s.split('/').pop(),
      resolve: (s: string) => s, relative: (root: string, target: string) => target.slice(root.length + 1),
      isAbsolute: (s: string) => s.startsWith('/') };
    window['fs'] = { existsSync: () => true, readFileSync: () => JSON.stringify({ version: '1.0.0', scripts: { uninstall: 'cleanup' } }) };
    window['npm'] = { run: jasmine.createSpy('npm').and.resolveTo() };
    service = Object.create(NpmService.prototype);
    service.cmdService = { runAsyncChecked: jasmine.createSpy('cmd').and.resolveTo() };
    service.application = { updateNotice: jasmine.createSpy('notice'), startInstall() {}, finishInstall() {} };
    service.logService = { update: jasmine.createSpy('log').and.callFake(log => service.handleBoardDependencyProgressLog(log)) };
    service.translate = { instant: (s: string) => s };
    service.configService = { isCoderProduct: () => false, withBoardNpmRegistry: (cmd: string) => cmd, getNpmRegistryForProject: () => '' };
    service.traceToAppLog = () => {};
  });
  afterEach(() => {
    window['path'] = oldPath; window['fs'] = oldFs; window['npm'] = oldNpm;
    window['fsp'] = oldFsp; window['ipcRenderer'] = oldIpc;
    window['env'] = oldEnv;
  });

  it('runs board and package installs directly', async () => {
    await service.installBoard({ name: 'board-test', version: '1' });
    await service.installSDK({ name: 'sdk-test' });
    expect(window['npm'].run).toHaveBeenCalledOnceWith({ cmd: 'npm install board-test@1 --prefix "/app"' });
    expect(service.cmdService.runAsyncChecked).toHaveBeenCalledOnceWith(
      'npm install sdk-test --save-exact --prefix "/app"', '/app', true, false,
    );
  });

  it('runs the package cleanup script before npm uninstall', async () => {
    await service.uninstallSDK({ name: 'sdk-test' });
    expect(service.cmdService.runAsyncChecked.calls.allArgs()).toEqual([
      ['npm run uninstall', '/app/node_modules/sdk-test', true, false],
      ['npm uninstall sdk-test --prefix "/app"', '/app', true, false],
    ]);
  });

  it('repairs a missing extracted SDK without reinstalling its package', async () => {
    service.getPlatformPathBases = async () => ({ sdkBase: '/sdk', compilersBase: '/compiler', toolsBase: '/tools' });
    service.isPlatformPackageOnDisk = jasmine.createSpy('ready').and.returnValues(false, true);
    await service.installBoardDependencies({ boardDependencies: { '@aily-project/sdk-test': '~1.0.0' } }, false, true);
    expect(service.cmdService.runAsyncChecked.calls.first().args[0]).toBe('npm run postinstall');
    expect(window['npm'].run).not.toHaveBeenCalled();
  });

  it('refuses missing or forced platform installation in an independent read-only repair environment', async () => {
    window['env'].get.and.resolveTo('/parent/managed-tools');
    service.getPlatformPathBases = async () => ({ sdkBase: '/sdk', compilersBase: '/compiler', toolsBase: '/tools' });
    service.isPlatformPackageOnDisk = () => false;
    await expectAsync(service.installBoardDependencies({ boardDependencies: { '@aily-project/sdk-test': '1.0.0' } }, false, true))
      .toBeRejectedWithError(/read-only/);
    expect(window['npm'].run).not.toHaveBeenCalled();
    expect(service.cmdService.runAsyncChecked).not.toHaveBeenCalled();
  });

  it('checks existing platform packages against shared resource roots without reinstalling them in a repair environment', async () => {
    const roots = { AILY_SDK_PATH: '/parent/sdk', AILY_COMPILERS_PATH: '/parent/compilers',
      AILY_TOOLS_PATH: '/parent/tools', AILY_REPAIR_READONLY_NPM_PREFIX: '/parent/managed-tools' };
    window['env'].get.and.callFake(async key => roots[key]);
    service.isPlatformPackageOnDisk = jasmine.createSpy('existingResource').and.returnValue(true);
    await service.installBoardDependencies({ boardDependencies: { '@aily-project/sdk-test': '~1.0.0' } }, false);
    expect(service.isPlatformPackageOnDisk).toHaveBeenCalledOnceWith('@aily-project/sdk-test', '~1.0.0',
      { sdkBase: roots.AILY_SDK_PATH, compilersBase: roots.AILY_COMPILERS_PATH, toolsBase: roots.AILY_TOOLS_PATH });
    expect(window['npm'].run).not.toHaveBeenCalled(); expect(service.cmdService.runAsyncChecked).not.toHaveBeenCalled();
  });

  it('continues checking later dependencies after an installed dependency is skipped', async () => {
    service.getPlatformPathBases = async () => ({ sdkBase: '/sdk', compilersBase: '/compiler', toolsBase: '/tools' });
    service.isPlatformPackageOnDisk = jasmine.createSpy('ready').and.returnValues(true, false, true);
    await service.installBoardDependencies({ boardDependencies: {
      '@aily-project/sdk-ready': '~1.0.0', '@aily-project/sdk-missing': '~1.0.0',
    } }, false, true);
    expect(service.cmdService.runAsyncChecked).toHaveBeenCalledOnceWith(
      'npm run postinstall', '/app/node_modules/@aily-project/sdk-missing', true, false, undefined,
    );
    expect(window['npm'].run).not.toHaveBeenCalled();
  });

  it('does not fallback or install the next package after a cancelled postinstall', async () => {
    const { lifecycle, session } = attachProjectDependencies(service);
    service.getPlatformPathBases = async () => ({ sdkBase: '/sdk', compilersBase: '/compiler', toolsBase: '/tools' });
    service.isPlatformPackageOnDisk = () => false;
    let failPostinstall!: (error: Error) => void;
    let postinstallStarted!: () => void;
    const started = new Promise<void>(resolve => { postinstallStarted = resolve; });
    service.cmdService.runAsyncChecked.and.callFake(() => new Promise((_, reject) => {
      failPostinstall = reject;
      postinstallStarted();
    }));
    const install = service.installBoardDependencies({ boardDependencies: {
      '@aily-project/sdk-first': '~1.0.0', '@aily-project/sdk-next': '~1.0.0',
    } }, false, true, session);
    await started;
    expect(service.cmdService.runAsyncChecked).toHaveBeenCalledOnceWith(
      'npm run postinstall', '/app/node_modules/@aily-project/sdk-first', true, false, session,
    );
    lifecycle.cancel(session.projectPath);
    failPostinstall(new Error('command stopped'));
    await expectAsync(install).toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_DEPENDENCY_CANCELLED' }));
    expect(window['npm'].run).not.toHaveBeenCalled();
    expect(service.application.updateNotice.calls.allArgs().some(([notice]: any[]) => notice.state === 'error')).toBeFalse();
  });

  it('scopes native npm and stops before the next package after cancellation', async () => {
    const { lifecycle, session } = attachProjectDependencies(service);
    window['path'].isExists = () => false;
    service.getPlatformPathBases = async () => ({ sdkBase: '/sdk', compilersBase: '/compiler', toolsBase: '/tools' });
    window['npm'].run.and.callFake(async () => { lifecycle.cancel(session.projectPath); });
    await expectAsync(service.installBoardDependencies({ boardDependencies: {
      '@aily-project/sdk-first': '~1.0.0', '@aily-project/sdk-next': '~1.0.0',
    } }, false, true, session)).toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_DEPENDENCY_CANCELLED' }));
    expect(window['npm'].run).toHaveBeenCalledOnceWith({
      cmd: 'npm install @aily-project/sdk-first@~1.0.0 --save-exact --prefix "/app"',
      projectPath: session.projectPath, projectSessionId: session.projectSessionId,
    });
    expect(service.application.updateNotice.calls.allArgs().some(([notice]: any[]) => notice.state === 'done')).toBeFalse();
  });

  it('stages a missing Blockly board tool and accepts both versions without reading the shared wrapper', async () => {
    const name = '@aily-project/tool-esptool_py';
    const old = '/tools/esptool_py@5.3.1';
    const next = '/tools/esptool_py@5.3.0';
    const executable = window['platform']?.isWindows === true ? 'esptool.exe' : 'esptool';
    const files = new Set(['/tools', old, `${old}/${executable}`, `/app/node_modules/${name}/package.json`]);
    service.getPlatformPathBases = async () => ({ sdkBase: '/sdk', compilersBase: '/tools', toolsBase: '/tools' });
    window['path'].isExists = (path: string) => files.has(path);
    window['fs'].readDirSync = () => [];
    window['fs'].statSync = () => ({ _isFile: true, size: 1 });
    window['fs'].readFileSync = jasmine.createSpy('sharedWrapper').and.returnValue('{"version":"5.3.1"}');
    const board = (version: string) => ({
      boardDependencies: { [name]: version },
      dependencies: { '@aily-project/lib-user-choice': '2.0.0' },
    });

    expect(await service.getMissingBoardDependencies(board('5.3.0'))).toEqual([`${name}@5.3.0`]);
    expect(await service.getMissingBoardDependencies(board('5.3.1'))).toEqual([]);
    service.cmdService.runAsyncChecked.and.callFake(async (_cmd: string, _cwd: string, _queue: boolean, _silent: boolean, options: any) => {
      expect(service.application.updateNotice.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ state: 'doing', progress: 1 }));
      const emit = (type: string, data: string) => options.onOutput({ type, data, streamId: 'platform' });
      emit('stdout', '\u001b[32mDownload pro');
      expect(service.application.updateNotice.calls.count()).toBe(1);
      emit('stdout', 'gress: 20%\u001b[0m\rDownload progress: 40%\r');
      emit('stderr', 'Extraction pro');
      emit('stderr', 'gress: 20%\n解压进度: 80%');
      options.onOutput({ type: 'close', code: 0, streamId: 'platform' });
      expect(service.application.updateNotice.calls.allArgs().map(([notice]: any[]) => notice.progress)).toEqual([1, 10, 20, 60, 90]);
      expect(service.logService.update.calls.allArgs().map(([log]: any[]) => [log.title, log.detail])).toEqual([
        [`${name}@5.3.0`, 'Download progress: 20% [######------------------------]'],
        [`${name}@5.3.0`, 'Download progress: 40% [############------------------]'],
        [`${name}@5.3.0`, 'Extraction progress: 20% [######------------------------]'],
        [`${name}@5.3.0`, '解压进度: 80% [########################------]'],
      ]);
      const logs = service.logService.update.calls.allArgs().map(([log]: any[]) => log);
      expect(logs[0].mergeKey).toBe(logs[1].mergeKey);
      expect(logs[0].mergeKey).not.toBe(logs[2].mergeKey);
      service.handleBoardDependencyProgressLog({ detail: 'Download progress: 100%' });
      expect(service.application.updateNotice.calls.count()).toBe(5);
      files.add(next);
      files.add(`${next}/${executable}`);
    });
    await service.installBoardDependencies(board('5.3.0'), false);
    await service.installBoardDependencies(board('5.3.1'), false);
    expect(await service.getMissingBoardDependencies(board('5.3.0'))).toEqual([]);
    expect(await service.getMissingBoardDependencies(board('5.3.1'))).toEqual([]);
    expect(service.cmdService.runAsyncChecked).toHaveBeenCalledOnceWith(
      `node "/child/scripts/install-versioned-platform-resource.js" "${name}" "5.3.0"`, '/app', true, false,
      jasmine.objectContaining({ onOutput: jasmine.any(Function) }));
    expect(service.application.updateNotice.calls.allArgs().map(([notice]: any[]) => notice.state))
      .toEqual(['doing', 'doing', 'doing', 'doing', 'doing', 'doing', 'done']);
    expect(window['npm'].run).not.toHaveBeenCalled();
    expect(window['fs'].readFileSync).not.toHaveBeenCalled();
  });

  it('ignores progress from settled, superseded or cancelled platform installations', () => {
    const { lifecycle, session } = attachProjectDependencies(service);
    const first = service.startBoardDependencyProgress(session, 2, 0, 'first');
    const output = service.boardDependencyCommandOutput(first);
    service.startBoardDependencyProgress(session, 2, 1, 'next');
    service.application.updateNotice.calls.reset();
    output({ type: 'stdout', data: 'Download progress: 99%\r' });
    expect(service.application.updateNotice).not.toHaveBeenCalled();
    const current = service.boardDependencyCommandOutput(service.boardDependencyInstallProgress);
    lifecycle.cancel(session.projectPath);
    current({ type: 'stdout', data: 'Extraction progress: 99%\r' });
    expect(service.application.updateNotice).not.toHaveBeenCalled();
    service.boardDependencyInstallProgress = undefined;
    current({ type: 'close', code: 0 });
    expect(service.application.updateNotice).not.toHaveBeenCalled();
    expect(service.logService.update).not.toHaveBeenCalled();
  });

  for (const superseded of [false, true]) {
    it(`withdraws cancelled board progress before the installer returns${superseded ? ' while preserving the replacement card' : ''}`,
      fakeAsync(() => {
        const { lifecycle, session } = attachProjectDependencies(service);
        const notices = new NoticeService(new LogService());
        service.application = new DependencyApplicationAdapter({} as any, notices, {} as any);
        service.getPlatformPathBases = async () => ({ sdkBase: '/sdk', compilersBase: '/compiler', toolsBase: '/tools' });
        window['path'].isExists = () => false;
        let finish: () => void;
        const installer = new Promise<void>(resolve => { finish = resolve; });
        service.cmdService.runAsyncChecked.and.returnValue(installer);
        const completed = jasmine.createSpy('settled');
        service.installBoardDependencies({ boardDependencies: { '@aily-project/sdk-esp32': '3.3.10' } }, false, true, session)
          .catch(completed);
        flushMicrotasks();
        expect(service.cmdService.runAsyncChecked).toHaveBeenCalledTimes(1);
        const output = service.cmdService.runAsyncChecked.calls.mostRecent().args[4].onOutput;
        output({ type: 'stdout', data: 'Download progress: 23%\r' });
        expect(notices.data).toEqual(jasmine.objectContaining({ state: 'doing' }));
        const replacement = { title: 'New operation', state: 'doing' } as const;
        if (superseded) notices.update(replacement);

        lifecycle.cancel(session.projectPath);
        expect(notices.data).toBe(superseded ? replacement : null);
        expect(completed).not.toHaveBeenCalled();
        output({ type: 'stdout', data: 'Download progress: 99%\r' });
        finish!();
        flushMicrotasks();
        expect(completed).toHaveBeenCalledTimes(1);
        expect(notices.data).toBe(superseded ? replacement : null);
      }));
  }

  it('keeps each dependency and version in separate progress log rows', () => {
    for (const [name, version] of [['@aily-project/sdk-esp32', '3.3.1'], ['@aily-project/sdk-esp32', '3.3.10'],
      ['@aily-project/tool-esptool_py', '5.3.0']]) {
      const progress = service.startBoardDependencyProgress(undefined, 3, 0, name, version);
      service.boardDependencyCommandOutput(progress)({ type: 'stdout', data: 'Download progress: 25%\r' });
    }
    const logs = service.logService.update.calls.allArgs().map(([log]: any[]) => log);
    expect(new Set(logs.map(log => log.mergeKey)).size).toBe(3);
    expect(logs.every(log => log.detail === 'Download progress: 25% [########----------------------]')).toBeTrue();
  });

  it('shows actual percentages as hash bars without losing size, language or an existing package bar', () => {
    expect(service.formatDependencyProgressBar('下载进度: 50% (8.00MB / 16.00MB)', 50))
      .toBe('下载进度: 50% [###############---------------] (8.00MB / 16.00MB)');
    expect(service.formatDependencyProgressBar('Download progress: 0% (0.00MB / 16.00MB)', 0))
      .toBe('Download progress: 0% [------------------------------] (0.00MB / 16.00MB)');
    expect(service.formatDependencyProgressBar('Extraction progress: 100%', 100))
      .toBe('Extraction progress: 100% [##############################]');
    expect(service.formatDependencyProgressBar('下载进度: 33.3% (1MB / 3MB)', 33.3))
      .toBe('下载进度: 33.3% [##########--------------------] (1MB / 3MB)');
    for (const value of ['下载进度: 50% [##########..........]', 'Download progress: 0% [--------------------]'])
      expect(service.formatDependencyProgressBar(value, 50)).toBe(value);
    expect(service.formatDependencyProgressBar('Download complete: esp32@3.3.1.7z (16MB)', 100))
      .toBe('Download complete: esp32@3.3.1.7z (16MB) [##############################] 100%');
  });

  it('reports an already installed package as complete without reinstalling it', async () => {
    await service.installSDK({ name: 'sdk-test', version: '1.0.0' });
    expect(service.cmdService.runAsyncChecked).not.toHaveBeenCalled();
    expect(service.application.updateNotice).toHaveBeenCalledOnceWith(jasmine.objectContaining({ state: 'done' }));
  });

  it('delegates resource removal to main instead of deleting in preload', async () => {
    let exists = true;
    window['fsp'] = { readdir: async (path: string) => path === '/app/sdk' && exists ? ['test'] : [], rm: jasmine.createSpy('unsafe') };
    window['ipcRenderer'] = { invoke: jasmine.createSpy('invoke').and.callFake(async (name: string, data: any) => {
      expect(name).toBe('appdata-resource-remove');
      expect(data).toEqual({ target: '/app/sdk/test' }); exists = false; return { ok: true };
    }) };
    service.getPlatformPathBases = async () => ({ sdkBase: '/app/sdk', compilersBase: '/app/tools', toolsBase: '/app/tools' });
    service.getDeclaredGlobalDependencyNames = () => [];
    service.syncGlobalDependencyUsage = () => ({ version: 2, dependencies: {}, resources: { 'sdk/test': 0 } });
    service.writeGlobalDependencyUsage = () => {};
    const result = await service.removeGlobalDependencies(null);
    expect(result.resourcePaths).toEqual(['/app/sdk/test']);
    expect(window['ipcRenderer'].invoke).toHaveBeenCalledTimes(1); expect(window['fsp'].rm).not.toHaveBeenCalled();
  });
});

describe('NpmService global cleanup progress', () => {
  let originalApis: Record<string, any>;
  let service: any;
  let progress: number[];

  beforeEach(() => {
    originalApis = Object.fromEntries(['path', 'fsp', 'npm', 'ipcRenderer'].map(key => [key, window[key]]));
    const directories = { '/app/sdk': ['old-sdk'], '/app/tools': ['old-tool'] };
    window['path'] = {
      getAppDataPath: () => '/app',
      resolve: (path: string) => path,
      relative: (from: string, to: string) => to.slice(from.length + 1),
      isAbsolute: (path: string) => path.startsWith('/'),
      basename: (path: string) => path.split('/').pop(),
      join: (...paths: string[]) => paths.join('/'),
    };
    window['fsp'] = {
      readdir: async (path: string) => [...directories[path]],
      rm: jasmine.createSpy('rm').and.callFake(async (path: string) => {
        const base = path.slice(0, path.lastIndexOf('/'));
        directories[base] = directories[base].filter(name => !path.endsWith(`/${name}`));
      }),
    };
    window['npm'] = { run: jasmine.createSpy('run').and.resolveTo() };
    window['ipcRenderer'] = { invoke: jasmine.createSpy('remove').and.callFake(async (_channel: string, data: any) => {
      await window['fsp'].rm(data.target);
      return { ok: true };
    }) };
    service = Object.create(NpmService.prototype);
    Object.assign(service, {
      getPlatformPathBases: async () => ({ sdkBase: '/app/sdk', compilersBase: '/app/tools', toolsBase: '/app/tools' }),
      getDeclaredGlobalDependencyNames: jasmine.createSpy('getNames').and.returnValues(['@aily/sdk'], []),
      syncGlobalDependencyUsage: () => ({
        version: 2, dependencies: { '@aily/sdk': 1 }, resources: { 'sdk/old-sdk': 1, 'tools/old-tool': 1 },
      }),
      writeGlobalDependencyUsage: jasmine.createSpy('writeUsage'),
      runDeclaredUninstallScript: jasmine.createSpy('uninstallScript').and.resolveTo(),
    });
    progress = [];
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(originalApis)) window[key] = value;
  });

  for (const days of [null, 30, 90]) {
    it(`reports completed work for ${days ?? 'all'} cleanup before reaching 100`, async () => {
      const result = await service.removeGlobalDependencies(days, (percent: number) => {
        if (percent === 100) expect(service.writeGlobalDependencyUsage).toHaveBeenCalledTimes(2);
        progress.push(percent);
      });
      expect(result.resourcePaths).toEqual(['/app/sdk/old-sdk', '/app/tools/old-tool']);
      expect(result.packageNames).toEqual(['@aily/sdk']);
      expect(progress[0]).toBe(0);
      expect(progress).toContain(60);
      expect(progress.at(-1)).toBe(100);
      expect(progress.every((value, index) => index === 0 || value >= progress[index - 1])).toBeTrue();
      expect(service.runDeclaredUninstallScript).toHaveBeenCalledBefore(window['npm'].run);
    });
  }

  it('does not report a failed resource deletion as completed work', async () => {
    window['fsp'].rm.and.rejectWith(new Error('resource is locked'));
    await expectAsync(service.removeGlobalDependencies(null, (value: number) => progress.push(value)))
      .toBeRejectedWithError('resource is locked');
    expect(progress.at(-1)).toBe(40);
    expect(window['npm'].run).not.toHaveBeenCalled();
  });
});

describe('NpmService Coder dependency sources', () => {
  let previousLibraries: any;
  beforeEach(() => {
    previousLibraries = window['libraryDependencies'];
    window['libraryDependencies'] = { environmentVersion: 2,
      reconcile: jasmine.createSpy('reconcile').and.resolveTo(), prepare: jasmine.createSpy('prepare').and.resolveTo() };
  });
  afterEach(() => { window['libraryDependencies'] = previousLibraries; });
  function createService(coder = true, alreadyInstalled = false) {
    const service = Object.create(NpmService.prototype) as any;
    service.installedOk = jasmine.createSpy('installedOk').and.returnValues(
      Promise.resolve(alreadyInstalled), Promise.resolve(true),
    );
    service.isAilyCodeProjectRoot = jasmine.createSpy('isAilyCodeProjectRoot').and.returnValue(coder);
    service.cmdService = { runAsync: jasmine.createSpy('runAsync').and.resolveTo({ code: 0 }) };
    service.configService = { isCoderProduct: () => coder, withProjectNpmRegistry: (command: string) => command,
      getNpmRegistryForProject: () => '' };
    service.translate = { instant: (key: string) => key };
    service.application = {
      materializeCoderProjectLibraries: jasmine.createSpy('materializeCoderProjectLibraries').and.resolveTo(),
      updateNotice: jasmine.createSpy('updateNotice'),
    };
    attachProjectDependencies(service);
    // Keep notification ordering deterministic without leaving timers after the test.
    spyOn(window, 'setTimeout').and.callFake(((callback: () => void) => {
      callback();
      return 0;
    }) as any);
    return service;
  }

  it('waits for template source extraction after npm before reporting success', fakeAsync(() => {
    const service = createService();
    let finishSources!: () => void;
    service.application.materializeCoderProjectLibraries.and.returnValue(new Promise<void>(resolve => { finishSources = resolve; }));
    let ready: boolean | undefined;
    service.ensureProjectDependenciesInstalled('/tmp/coder-template').then((value: boolean) => { ready = value; });
    flushMicrotasks();
    expect(service.cmdService.runAsync).toHaveBeenCalledBefore(service.application.materializeCoderProjectLibraries);
    expect(service.application.materializeCoderProjectLibraries).toHaveBeenCalledOnceWith('/tmp/coder-template');
    expect(ready).toBeUndefined();
    expect(service.application.updateNotice.calls.allArgs().some(([notice]: any[]) => notice.state === 'done')).toBeFalse();
    finishSources();
    flushMicrotasks();
    expect(ready).toBeTrue();
    expect(service.application.updateNotice.calls.mostRecent().args[0].state).toBe('done');
  }));

  it('keeps Blockly project installation doing when the caller still has platform preparation to finish', async () => {
    const service = createService(false);
    service.ensureCoderDependencyLibrarySources = async () => true;
    expect(await service.ensureProjectDependenciesInstalled('/tmp/blockly-template', { deferSuccessNotice: true })).toBeTrue();
    expect(window['libraryDependencies'].reconcile).toHaveBeenCalled();
    expect(service.application.updateNotice.calls.allArgs().map(([notice]: any[]) => notice.state)).toEqual(['doing']);
  });

  it('repairs npm-only Coder projects without rerunning npm', async () => {
    const service = createService(true, true);
    expect(await service.ensureProjectDependenciesInstalled('/tmp/coder-template')).toBeTrue();
    expect(service.cmdService.runAsync).not.toHaveBeenCalled();
    expect(service.application.materializeCoderProjectLibraries).toHaveBeenCalledOnceWith('/tmp/coder-template');
  });

  it('returns a retryable failure when source extraction fails', async () => {
    const service = createService();
    service.application.materializeCoderProjectLibraries.and.rejectWith(new Error('src.7z is invalid'));
    const onRetryInstall = jasmine.createSpy('retry');
    expect(await service.ensureProjectDependenciesInstalled('/tmp/coder-template', { onRetryInstall })).toBeFalse();
    expect(service.application.updateNotice.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({
      state: 'error', detail: 'src.7z is invalid', sendToLog: true, onRetry: jasmine.any(Function),
    }));
    service.application.updateNotice.calls.mostRecent().args[0].onRetry();
    expect(onRetryInstall).toHaveBeenCalledTimes(1);
    expect(service.application.updateNotice.calls.allArgs().some(([notice]: any[]) => notice.state === 'done')).toBeFalse();
  });

  it('does not invoke the Coder runtime for Blockly dependency installs', async () => {
    const service = createService(false);
    expect(await service.ensureProjectDependenciesInstalled('/tmp/blockly-template')).toBeTrue();
    expect(service.cmdService.runAsync).not.toHaveBeenCalled();
    expect(window['libraryDependencies'].reconcile).toHaveBeenCalledOnceWith('/tmp/blockly-template', { options: {} });
    expect(service.application.materializeCoderProjectLibraries).not.toHaveBeenCalled();
    expect(window['libraryDependencies'].prepare).toHaveBeenCalledOnceWith('/tmp/blockly-template');
  });

  for (const fail of [false, true]) {
    it(`overlaps board discovery with verified local source preparation and drains both jobs (failure: ${fail})`, fakeAsync(() => {
      const service = createService(false, true);
      service.isCloudBuild = () => false;
      const prepare = window['libraryDependencies'].prepare;
      let finish!: () => void, wake!: () => void;
      prepare.and.returnValue(new Promise<void>((resolve, reject) => {
        finish = fail ? () => reject(new Error('invalid archive')) : resolve;
      }));
      const readInstalledBoard = jasmine.createSpy('board').and.callFake(() => new Promise<void>(resolve => { wake = resolve; }));
      const onProjectInstallFailure = jasmine.createSpy('report');
      let ready: boolean | undefined;
      service.ensureProjectDependenciesInstalled('/tmp/blockly-template', { readInstalledBoard, onProjectInstallFailure })
        .then(result => ready = result);
      flushMicrotasks();
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(readInstalledBoard).toHaveBeenCalledTimes(1);
      finish();
      flushMicrotasks();
      expect(ready).toBeUndefined();
      wake();
      flushMicrotasks();
      expect(ready).toBe(!fail);
      if (fail) expect(onProjectInstallFailure).toHaveBeenCalledOnceWith('invalid archive', 'sources');
    }));
  }

  it('reuses prepared sources only for the just-verified local installation', async () => {
    const service = createService(false);
    service.isCloudBuild = () => false;
    const host = window['libraryDependencies'];
    host.reconcile.and.resolveTo({ sourcesPrepared: true });
    const path = '/tmp/blockly-template';
    expect(await service.ensureProjectDependenciesInstalled(path)).toBeTrue();
    expect(service.installedOk).toHaveBeenCalledTimes(2);
    expect(host.prepare).not.toHaveBeenCalled();
    service.installedOk.and.resolveTo(true);
    expect(await service.ensureProjectDependenciesInstalled(path)).toBeTrue();
    expect(host.prepare).toHaveBeenCalledOnceWith(path);
    expect(host.reconcile).toHaveBeenCalledTimes(1);
  });
  it('does not accept a prepared source receipt after a failed version check', async () => {
    const service = createService(false);
    service.isCloudBuild = () => false;
    service.installedOk.and.resolveTo(false);
    window['libraryDependencies'].reconcile.and.resolveTo({ sourcesPrepared: true });
    const onProjectInstallFailure = jasmine.createSpy('failure');
    expect(await service.ensureProjectDependenciesInstalled('/tmp/blockly-template', { onProjectInstallFailure })).toBeFalse();
    expect(onProjectInstallFailure).toHaveBeenCalledOnceWith(jasmine.any(String), 'install');
    expect(service.application.updateNotice.calls.allArgs().some(([notice]: any[]) => notice.state === 'done')).toBeFalse();
  });
  for (const stale of [false, true]) {
    it(`does not trust leftover matching versions after a ${stale ? 'stale' : 'rejected'} publication`, async () => {
      const service = createService(false);
      const host = window['libraryDependencies'];
      if (stale) host.reconcile.and.resolveTo({ sourcesPrepared: true, environment: { status: 'completed', current: false } });
      else host.reconcile.and.rejectWith(new Error('lock changed'));
      const onProjectInstallFailure = jasmine.createSpy('failure');
      expect(await service.ensureProjectDependenciesInstalled('/tmp/blockly-template', { onProjectInstallFailure })).toBeFalse();
      expect(service.installedOk).toHaveBeenCalledTimes(2);
      expect(onProjectInstallFailure).toHaveBeenCalledOnceWith(stale ? jasmine.stringMatching(/发生变化/) : 'lock changed', 'install');
      expect(host.prepare).not.toHaveBeenCalled();
      expect(service.application.updateNotice.calls.allArgs().map(([notice]: any[]) => notice.state)).toEqual(['doing']);
    });
  }
  it('still prepares the cloud inventory after a local source receipt', async () => {
    const service = createService(false);
    service.isCloudBuild = () => true;
    service.ensureCoderDependencyLibrarySources = jasmine.createSpy('inventory').and.resolveTo(true);
    window['libraryDependencies'].reconcile.and.resolveTo({ sourcesPrepared: true });
    expect(await service.ensureProjectDependenciesInstalled('/tmp/blockly-template')).toBeTrue();
    expect(service.ensureCoderDependencyLibrarySources).toHaveBeenCalledTimes(1);
  });

  it('prepares existing Blockly sources without npm and reports extraction failure as retryable', async () => {
    const service = createService(false, true);
    window['libraryDependencies'].prepare.and.rejectWith(new Error('invalid Blockly archive'));
    expect(await service.ensureProjectDependenciesInstalled('/tmp/blockly-template')).toBeFalse();
    expect(service.cmdService.runAsync).not.toHaveBeenCalled();
    expect(service.application.updateNotice.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({
      state: 'error', detail: 'invalid Blockly archive', sendToLog: true,
    }));
  });

  it('settles standalone Blockly installation without a delayed notice overwriting the next stage', async () => {
    const service = createService(false);
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    (window.setTimeout as unknown as jasmine.Spy).and.callFake((callback: () => void, delay: number) => {
      scheduled.push({ callback, delay }); return 0;
    });
    expect(await service.ensureProjectDependenciesInstalled('/tmp/blockly-template')).toBeTrue();
    expect(scheduled).toEqual([]);
    scheduled.forEach(item => item.callback());
    expect(service.application.updateNotice.calls.allArgs().map(([notice]: any[]) => notice.state)).toEqual(['doing', 'done']);
  });

  it('preserves the delayed Blockly failure notice and its existing retry callback', async () => {
    const service = createService(false);
    service.installedOk.and.resolveTo(false);
    window['libraryDependencies'].reconcile.and.rejectWith(new Error('install failed'));
    const scheduled: Array<{ callback: () => void; delay: number }> = [];
    (window.setTimeout as unknown as jasmine.Spy).and.callFake((callback: () => void, delay: number) => {
      scheduled.push({ callback, delay }); return 0;
    });
    const retry = jasmine.createSpy('retry');
    expect(await service.ensureProjectDependenciesInstalled('/tmp/blockly-template', { onRetryInstall: retry })).toBeFalse();
    expect(service.application.updateNotice.calls.mostRecent().args[0].state).toBe('doing');
    expect(scheduled.map(item => item.delay)).toEqual([1000]);
    scheduled.forEach(item => item.callback());
    const notice = service.application.updateNotice.calls.mostRecent().args[0];
    expect(notice).toEqual(jasmine.objectContaining({ state: 'error', detail: 'install failed', sendToLog: true }));
    notice.onRetry();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('records a single bottom-log entry with the exact npm package and reason without HTTP metadata', async () => {
    const service = createService(false);
    const logs = new LogService();
    const notice = new NoticeService(logs);
    service.application.updateNotice.and.callFake(options => notice.update(options));
    service.installedOk.and.resolveTo(false);
    window['libraryDependencies'].reconcile.and.rejectWith(new Error([
      "Error invoking remote method 'library-dependencies': Error: No matching version found for @aily-project/lib-gxepd2@1.6.10.",
      'npm error code ETARGET',
      'registry https://registry-user:registry-secret@registry.example/npm/private?token=url-secret',
      'response headers:',
      'Authorization: Bearer bearer-secret',
      'Content-Type: application/private',
      'Set-Cookie: cookie-secret',
    ].join('\n')));
    expect(await service.ensureProjectDependenciesInstalled('/tmp/blockly-template')).toBeFalse();
    expect(logs.list.length).toBe(1);
    expect(logs.list[0].detail).toBe([
      'No matching version found for @aily-project/lib-gxepd2@1.6.10.',
      'code ETARGET',
      'registry https://registry.example',
    ].join('\n'));
    expect(notice.data.logTarget).toEqual(logs.list[0]);
  });

  it('invalidates delayed notices and retry callbacks when their project is cancelled', async () => {
    const service = createService();
    const { lifecycle, session } = attachProjectDependencies(service);
    const notices: Array<() => void> = [];
    (window.setTimeout as unknown as jasmine.Spy).and.callFake((callback: () => void) => { notices.push(callback); return 0; });
    service.application.materializeCoderProjectLibraries.and.rejectWith(new Error('source extraction failed'));
    const onRetryInstall = jasmine.createSpy('retry');
    expect(await service.ensureProjectDependenciesInstalled(session.projectPath, { onRetryInstall }, session)).toBeFalse();
    const retry = service.application.updateNotice.calls.mostRecent().args[0].onRetry;
    lifecycle.cancel(session.projectPath);
    service.application.updateNotice.calls.reset();
    notices.forEach(callback => callback());
    retry();
    expect(service.application.updateNotice).not.toHaveBeenCalled();
    expect(onRetryInstall).not.toHaveBeenCalled();
  });
});

describe('NpmService installBoardDeps', () => {
  function createService(boardPlatformDepsReady: boolean, coder = false) {
    const service = Object.create(NpmService.prototype) as any;
    const application = {
      updateNotice: jasmine.createSpy('notice'),
      currentProcessState: 'IDLE',
      startInstall: jasmine.createSpy('startInstall').and.callFake(() => {
        application.currentProcessState = 'INSTALLING';
        return true;
      }),
      finishInstall: jasmine.createSpy('finishInstall').and.callFake(() => {
        application.currentProcessState = 'IDLE';
      })
    };

    service.configService = { isCoderProduct: () => coder, getCompileBackend: () => 'local' };
    service.isInstalling = false;
    service.boardDepsInstallPromise = undefined;
    service.boardDependencyInstallProgress = undefined;
    service.prjService = {
      currentProjectPath: '/tmp/blockly-project',
      isAilyCodeProject: () => coder,
      getBoardModule: async () => '@aily-project/board-test',
      getBoardPackageJson: jasmine.createSpy('getBoardPackageJson').and.resolveTo({
        boardDependencies: { '@aily-project/sdk-test': '1.0.0' }
      }),
      getPackageJson: jasmine.createSpy('getPackageJson').and.resolveTo({})
    };
    service.application = application;
    service.translate = { instant: (key: string) => key };
    service.areBoardPlatformDepsReady = jasmine.createSpy('areBoardPlatformDepsReady').and.resolveTo(boardPlatformDepsReady);
    service.isAilyCodeProjectRoot = jasmine.createSpy('isAilyCodeProjectRoot').and.returnValue(coder);
    service.recordGlobalDependencyUsage = jasmine.createSpy('recordGlobalDependencyUsage').and.resolveTo();
    service.installBoardDependencies = jasmine.createSpy('installBoardDependencies').and.resolveTo();
    attachProjectDependencies(service, service.prjService.currentProjectPath);

    return { service, application };
  }

  it('does not enter INSTALLING when the board platform is already ready', async () => {
    const { service, application } = createService(true);

    await service.installBoardDeps();

    expect(application.startInstall).not.toHaveBeenCalled();
    expect(application.finishInstall).not.toHaveBeenCalled();
    expect(service.installBoardDependencies).not.toHaveBeenCalled();
    expect(service.recordGlobalDependencyUsage).toHaveBeenCalledTimes(2);
    expect(service.isInstalling).toBeFalse();
  });

  it('enters INSTALLING only after the readiness check finds missing platform dependencies', async () => {
    const { service, application } = createService(false);

    await service.installBoardDeps();

    expect(service.areBoardPlatformDepsReady).toHaveBeenCalledBefore(application.startInstall);
    expect(application.startInstall).toHaveBeenCalledTimes(1);
    expect(service.installBoardDependencies).toHaveBeenCalledOnceWith(
      { boardDependencies: { '@aily-project/sdk-test': '1.0.0' } },
      false,
      true,
      service.prjService.getProjectDependencySession(),
      true,
    );
    expect(application.finishInstall).toHaveBeenCalledOnceWith(true, undefined);
    expect(service.isInstalling).toBeFalse();
  });

  it('keeps Coder ready without starting an install when its board dependencies are present', async () => {
    const { service, application } = createService(true, true);

    await service.installBoardDeps();

    expect(application.startInstall).not.toHaveBeenCalled();
    expect(service.installBoardDependencies).not.toHaveBeenCalled();
    expect(service.recordGlobalDependencyUsage).toHaveBeenCalledTimes(2);
    expect(service.isInstalling).toBeFalse();
  });

  it('installs missing Coder board dependencies through the shared installer', async () => {
    const { service, application } = createService(false, true);

    await service.installBoardDeps();

    expect(service.installBoardDependencies).toHaveBeenCalledOnceWith(
      { boardDependencies: { '@aily-project/sdk-test': '1.0.0' } }, false, true, service.prjService.getProjectDependencySession(), true,
    );
    expect(application.finishInstall).toHaveBeenCalledOnceWith(true, undefined);
  });

  it('uses the full local platform installer when the support lookup falls back from cloud', async () => {
    const { service } = createService(false);
    service.configService.getCompileBackend = () => 'cloud';
    let cloud = true;
    service.prjService.isCloudBuild = () => cloud;
    service.prjService.resolveCompileBackend = jasmine.createSpy('support').and.callFake(async () => { cloud = false; return 'local'; });
    service.prjService.getCloudBoardProfile = jasmine.createSpy('cloudTarget');
    await service.installBoardDeps();
    expect(service.prjService.resolveCompileBackend).toHaveBeenCalled();
    expect(service.prjService.getCloudBoardProfile).not.toHaveBeenCalled();
    expect(service.installBoardDependencies).toHaveBeenCalledOnceWith(
      { boardDependencies: { '@aily-project/sdk-test': '1.0.0' } }, false, true, service.prjService.getProjectDependencySession(), true,
    );
    expect(service.configService.getCompileBackend()).toBe('cloud');
  });

  it('waits through platform installation and its final refresh before reporting ready', fakeAsync(() => {
    const { service } = createService(false);
    const { lifecycle, session } = attachProjectDependencies(service);
    service.ensureProjectDependenciesInstalled = jasmine.createSpy('projectNpm').and.resolveTo(true);
    let finishPlatform!: () => void;
    service.installBoardDependencies.and.returnValue(new Promise<void>(resolve => { finishPlatform = resolve; }));
    const settled = jasmine.createSpy('settled');
    let ready = false;
    const task = service.ensureProjectAndBoardDeps(session.projectPath, { onBoardDepsSettled: settled }, session);
    task.then(() => { ready = true; });
    lifecycle.finishPreparation(session);
    flushMicrotasks();
    expect(lifecycle.isBusy(session.projectPath)).toBeTrue();
    expect(ready).toBeFalse();
    expect(settled).not.toHaveBeenCalled();
    expect(service.ensureProjectDependenciesInstalled).toHaveBeenCalledWith(session.projectPath,
      jasmine.objectContaining({ deferSuccessNotice: true }), session);
    expect(service.application.updateNotice).not.toHaveBeenCalled();
    finishPlatform();
    flushMicrotasks();
    expect(ready).toBeTrue();
    expect(settled).toHaveBeenCalledTimes(1);
    expect(lifecycle.isBusy(session.projectPath)).toBeFalse();
    expect(service.application.updateNotice).toHaveBeenCalledOnceWith(jasmine.objectContaining({ state: 'done', progress: 100 }));
  }));

  it('does not let an old installation finally clear the next session', fakeAsync(() => {
    const { service, application } = createService(false);
    const { lifecycle, session } = attachProjectDependencies(service);
    const finish: Array<() => void> = [];
    service.installBoardDependencies.and.callFake(() => new Promise<void>(resolve => { finish.push(resolve); }));
    const old = service.installBoardDeps(session);
    let cancelled = false;
    old.catch(() => { cancelled = true; });
    flushMicrotasks();
    lifecycle.cancel(session.projectPath);
    lifecycle.release(session);
    const next = lifecycle.beginPreparation(session.projectPath);
    let currentDone = false;
    service.installBoardDeps(next).then(() => { currentDone = true; });
    flushMicrotasks();
    const currentRecord = service.boardDepsInstallPromise;
    service.recordGlobalDependencyUsage.calls.reset();
    application.finishInstall.calls.reset();
    finish[0]();
    flushMicrotasks();
    expect(cancelled).toBeTrue();
    expect(service.boardDepsInstallPromise).toBe(currentRecord);
    expect(service.isInstalling).toBeTrue();
    expect(service.recordGlobalDependencyUsage).not.toHaveBeenCalled();
    expect(application.finishInstall).not.toHaveBeenCalled();
    finish[1]();
    flushMicrotasks();
    expect(service.boardDepsInstallPromise).toBeUndefined();
    expect(service.isInstalling).toBeFalse();
    expect(currentDone).toBeTrue();
  }));

  it('releases only the install state it acquired when cancellation settles', fakeAsync(() => {
    const { service, application } = createService(false);
    const { lifecycle, session } = attachProjectDependencies(service);
    let finish!: () => void;
    service.installBoardDependencies.and.returnValue(new Promise<void>(resolve => { finish = resolve; }));
    service.installBoardDeps(session).catch(() => {});
    flushMicrotasks();
    lifecycle.cancel(session.projectPath);
    finish();
    flushMicrotasks();
    expect(application.finishInstall).toHaveBeenCalledOnceWith(false, undefined);
    expect(service.isInstalling).toBeFalse();
  }));
});
