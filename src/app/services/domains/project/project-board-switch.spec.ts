import { ProjectDependencyLifecycle } from './project-dependency-lifecycle';
import { ProjectService } from './project.service';
import { ProjectLifecycleGate } from './project-lifecycle-gate';
import { AiOperationRegistryService } from '@integration/automation/public-api';
import { BehaviorSubject } from 'rxjs';

describe('board switch project persistence', () => {
  let oldPath: any, oldFs: any;
  const target = '@aily-project/board-new';
  beforeEach(() => {
    oldPath = window['path']; oldFs = window['fs'];
    window['path'] = { getAppDataPath: () => '/app', join: (...parts: string[]) => parts.join('/') };
    window['fs'] = { existsSync: () => true, writeFileSync: jasmine.createSpy('write'), readFileSync: () => JSON.stringify({
      board: 'New Board', dependencies: { [target]: '1', '@aily-project/lib-core': '1' },
    }) };
  });
  afterEach(() => { window['path'] = oldPath; window['fs'] = oldFs; });
  it('reports the final manifest from the original board environment and refuses a superseded result', async () => {
    const old = window['libraryDependencies'];
    const environment = { requestId: 'board-env', project: '/project', executor: { instanceId: 'original' },
      status: 'completed', current: true, candidateApplied: false, hashes: { package: 'before' } };
    const observed = { ...environment, hashes: { package: 'after' } };
    const host = {
      environmentVersion: 2,
      configure: async () => ({ environment }),
      observeEnvironment: jasmine.createSpy('observe').and.resolveTo({ environment: observed }),
    };
    const service = { currentProjectPath: '/project', captureCurrentProjectGuard: () => () => true,
      acceptLibraryStatus: () => {}, application: {
        publishBlocklyEnvironmentMutation: async (_: string, publish: Function) => {
          await publish({});
          return { projectSaved: true };
        },
      } };
    const publish = () => (ProjectService.prototype as any).publishManifestEnvironment.call(service, {}, 'board-switch');
    try {
      window['libraryDependencies'] = host;
      expect((await publish()).environment.hashes.package).toBe('after');
      expect(host.observeEnvironment).toHaveBeenCalledWith('/project', { requestId: 'board-env' });
      observed.current = false;
      await expectAsync(publish()).toBeRejectedWithError(/original board environment changed/);
    } finally {
      window['libraryDependencies'] = old;
    }
  });
  function fixture() {
    let nextMessage = 0;
    const message = () => ({ messageId: String(++nextMessage) });
    return {
      currentProjectPath: '/project', isBoardSwitchInProgress: false, boardSwitchReloadWaiter: null,
      isPackageJsonBoardWatcherActive: false,
      acquireProjectLifecycle: () => ({ token: Symbol(), release: () => {} }),
      platformService: { getPlatformSeparator: () => '/' },
      getPackageJson: async () => ({ name: 'user-project', devmode: 'arduino', dependencies: {
        '@aily-project/board-old': '1', '@aily-project/lib-user': '2',
      } }),
      isAilyCodeProject: () => false, normalizeAilyBoardPackageName: (name: string) => name,
      configService: { boardDict: { [target]: { name: target, mode: ['arduino'] } }, recordBoardUsage: () => {}, getNpmRegistryForBoard: () => 'registry' },
      save: jasmine.createSpy('save').and.resolveTo({ success: true }),
      saveInBackground: jasmine.createSpy('saveInBackground').and.resolveTo({ success: true }),
      boardChangeSubject: { next: jasmine.createSpy('changed') },
      publishManifestEnvironment: jasmine.createSpy('publish environment').and.callFake(async (prepare: () => Promise<unknown>) => {
        const manifest = await prepare();
        window['fs'].writeFileSync('/project/package.json', JSON.stringify(manifest));
        return { projectSaved: true };
      }),
      clearBoardSwitchMessage: (ProjectService.prototype as any).clearBoardSwitchMessage,
      message: { loading: jasmine.createSpy('loading').and.callFake(message), success: jasmine.createSpy('success').and.callFake(message),
        error: jasmine.createSpy('error').and.callFake(message), remove: jasmine.createSpy('remove') },
      operationFailures: { report: jasmine.createSpy('operation failure notice') },
      translate: { instant: (key: string) => key },
      getBoardModule: async () => '@aily-project/board-old',
      buildNpmPackageSpec: (name: string) => name,
      application: { updateFooterState: () => {} },
      buildNpmInstallCommand: async () => 'install-board',
      cmdService: { runAsyncChecked: jasmine.createSpy('npm').and.resolveTo() },
      finishBoardSwitchWithoutPackageWatcher: jasmine.createSpy('reload').and.resolveTo(),
      rejectBoardSwitchReload: () => {}, waitForBoardSwitchReload: jasmine.createSpy('waiter').and.resolveTo(),
    };
  }
  function noticeFixture() {
    let entered!: () => void, finish!: () => void, fail!: (error: Error) => void;
    const preparing = new Promise<void>(resolve => { entered = resolve; });
    const publication = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    const service = Object.assign(fixture(), {
      getProjectMode: () => 'blockly', isCoderProjectContext: true,
      currentProjectPathSubject: new BehaviorSubject('/project'),
      setActiveProjectPath: (ProjectService.prototype as any).setActiveProjectPath,
      boardChangeSubject: { next() {} },
      publishManifestEnvironment: () => { entered(); return publication; },
    });
    Object.defineProperty(service, 'currentProjectPath', Object.getOwnPropertyDescriptor(ProjectService.prototype, 'currentProjectPath')!);
    const change = () => ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' });
    return { service, change, preparing, finish, fail };
  }
  it('keeps one board-switch progress message until publication, then replaces only that message', async () => {
    const { service, change, preparing, finish } = noticeFixture();
    const pending = change();
    expect(service.message.loading).toHaveBeenCalledOnceWith('PROJECT.SWITCHING_BOARD', { nzDuration: 0 });
    await preparing;
    await expectAsync(change()).toBeRejectedWithError('开发板切换正在进行中');
    expect(service.message.remove).not.toHaveBeenCalled();
    service.currentProjectPath = '/project'; // Its own reload retains the notice.
    finish();
    await pending;
    expect(service.message.remove.calls.allArgs()).toEqual([['1']]);
    expect(service.message.success).toHaveBeenCalledOnceWith('PROJECT.BOARD_SWITCH_SUCCESS', { nzDuration: 4000, nzAnimate: false });
    await change();
    expect(service.message.remove.calls.allArgs()).toEqual([['1'], ['2'], ['3']]);
    service.currentProjectPath = '/project'; // A later user reload starts a new view.
    expect(service.message.remove.calls.mostRecent().args).toEqual(['4']);
  });
  it('removes board-switch progress before reporting a publication failure', async () => {
    const { service, change, preparing, fail } = noticeFixture();
    const pending = change();
    await preparing;
    const error = Object.assign(new Error('publication failed'), { code: 'BOARD_PUBLICATION_FAILED' });
    fail(error);
    await expectAsync(pending).toBeRejectedWithError('publication failed');
    expect(service.message.remove).toHaveBeenCalledOnceWith('1');
    expect(service.message.remove).toHaveBeenCalledBefore(service.operationFailures.report);
    expect(service.operationFailures.report).toHaveBeenCalledOnceWith({
      operation: 'board-switch', title: 'PROJECT.BOARD_SWITCH_FAILED', error, projectPath: '/project',
      stage: 'environment-publication', target: { boardName: target, boardVersion: '1' },
    });
    expect(service.message.error).not.toHaveBeenCalled();
    expect(service.message.success).not.toHaveBeenCalled();
  });
  it('clears the board-switch notice on departure and ignores its late result after returning to that path', async () => {
    for (const cancelled of [false, true]) {
      const { service, change, preparing, finish, fail } = noticeFixture();
      const pending = change();
      await preparing;
      service.currentProjectPath = '/other';
      expect(service.message.remove).toHaveBeenCalledOnceWith('1');
      service.currentProjectPath = '/project';
      if (cancelled) {
        fail(new Error('cancelled'));
        await expectAsync(pending).toBeRejectedWithError('cancelled');
      } else {
        finish();
        await pending;
      }
      expect(service.message.success).not.toHaveBeenCalled();
      expect(service.message.error).not.toHaveBeenCalled();
      expect(service.operationFailures.report).not.toHaveBeenCalled();
      expect(service.message.remove).toHaveBeenCalledTimes(1);
    }
  });
  it('preserves user library dependencies and uses target template metadata in the same project', async () => {
    const service = fixture();
    await ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' });
    expect(service.cmdService.runAsyncChecked.calls.first().args).toEqual([
      'install-board', undefined, true, false,
    ]);
    const [path, content] = window['fs'].writeFileSync.calls.mostRecent().args;
    expect(path).toBe('/project/package.json');
    const manifest = JSON.parse(content);
    expect(manifest.name).toBe('user-project'); expect(manifest.board).toBe('New Board');
    expect(manifest.dependencies).toEqual({ [target]: '1', '@aily-project/lib-core': '1', '@aily-project/lib-user': '2' });
    expect(service.boardChangeSubject.next).toHaveBeenCalledTimes(1);
    expect(service.finishBoardSwitchWithoutPackageWatcher).not.toHaveBeenCalled();
  });
  it('aborts before installing into another project when selection changes during app-data install', async () => {
    const service = fixture();
    service.cmdService.runAsyncChecked.and.callFake(async () => { service.currentProjectPath = '/other'; });
    await expectAsync(ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' })).toBeRejected();
    expect(service.cmdService.runAsyncChecked).toHaveBeenCalledTimes(1);
    expect(window['fs'].writeFileSync).not.toHaveBeenCalled();
    expect(service.isBoardSwitchInProgress).toBeFalse();
  });
  it('native Coder switching retains the declared entry and user libraries without rewriting source', async () => {
    const service: any = fixture();
    window['path'].isExists = () => true;
    service.isAilyCodeProject = () => true;
    service.getPackageJson = async () => ({ name: 'coder-project', type: 'coder', entry: 'firmware/app.cpp',
      dependencies: { '@aily-project/board-old': '1', '@aily-project/lib-user': '2' } });
    for (const method of ['applyAilyCodeBoardToPackageManifest', 'filterAilyCodeUserPreservedDeps', 'normalizeAilyCodeBoardDepRange']) {
      service[method] = (ProjectService.prototype as any)[method];
    }
    await ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' });
    const writes = window['fs'].writeFileSync.calls.allArgs();
    expect(writes.length).toBe(1);
    expect(writes[0][0]).toBe('/project/package.json');
    const manifest = JSON.parse(writes[0][1]);
    expect(service.message.loading).toHaveBeenCalledBefore(service.saveInBackground);
    expect(service.saveInBackground).toHaveBeenCalledOnceWith('/project');
    expect(service.save).not.toHaveBeenCalled();
    expect(manifest.type).toBe('coder'); expect(manifest.entry).toBe('firmware/app.cpp');
    expect(manifest.dependencies[target]).toBe('^1');
    expect(manifest.dependencies['@aily-project/lib-user']).toBe('2');
    expect(manifest.dependencies['@aily-project/board-old']).toBeUndefined();
    expect(service.finishBoardSwitchWithoutPackageWatcher).toHaveBeenCalledTimes(1);
  });

  function coderReloadFixture() {
    const service: any = fixture();
    const originalRaw = window['fs'].readFileSync;
    const project = '/project';
    let manifest = '';
    const attachment = { version: 1, root: project, identity: { dev: '1', ino: '2', birthtimeNs: '3' } };
    window['fs'].captureProjectAttachment = () => attachment;
    window['fs'].writeFileSync.and.callFake((_file: string, raw: string) => { manifest = raw; });
    window['fs'].readFileSync = (file: string) => file === '/project/package.json' ? manifest : originalRaw();
    window['path'].isExists = () => true;
    service.isAilyCodeProject = () => true;
    service.coderProjects = [{ path: project }];
    service.isSameProjectPath = (a: string, b: string) => a === b;
    service.getProjectMode = () => 'coder';
    service.captureCurrentProjectGuard = () => () => true;
    service.isProjectTransitionInProgress = () => false;
    service.isLibraryMutationInProgress = () => false;
    service.getCoderOperation = () => undefined;
    service.application.reinstallAilyCodeDependencies = jasmine.createSpy('reinstall').and.resolveTo(true);
    service.projectOpen = jasmine.createSpy('open retained editor').and.resolveTo(true);
    for (const name of ['applyAilyCodeBoardToPackageManifest', 'filterAilyCodeUserPreservedDeps', 'normalizeAilyCodeBoardDepRange',
      'captureCoderBoardReloadRetry', 'assertProjectDirectory', 'projectDirectoryMatches', 'finishBoardSwitchWithoutPackageWatcher',
      'reinstallAilyCodeDepsAfterBoardSwitch']) {
      service[name] = (ProjectService.prototype as any)[name];
    }
    const error = Object.assign(new Error('runtime reload failed'), { code: 'PROJECT_RELOAD_REJECTED' });
    service.reloadAfterBoardSwitch = jasmine.createSpy('initial reload').and.rejectWith(error);
    const change = () => ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' });
    return { service, change, error, attachment, changeManifest: () => { manifest += ' '; } };
  }

  it('continues only the retained Coder reload once the original target and dependencies finished', async () => {
    const { service, change, error, changeManifest } = coderReloadFixture();
    service.application.reinstallAilyCodeDependencies.and.callFake(async () => {
      changeManifest(); // npm may normalize the already-written JSON's formatting.
      return true;
    });
    await expectAsync(change()).toBeRejectedWith(error);
    const failure = service.operationFailures.report.calls.mostRecent().args[0];
    expect(failure.stage).toBe('runtime-reload');
    const npmCalls = service.cmdService.runAsyncChecked.calls.count();
    await failure.retry();
    expect(service.projectOpen).toHaveBeenCalledOnceWith('/project', jasmine.objectContaining({ reason: 'reload', interactive: false }));
    expect(service.cmdService.runAsyncChecked).toHaveBeenCalledTimes(npmCalls);
    expect(service.application.reinstallAilyCodeDependencies).toHaveBeenCalledOnceWith('/project');
    expect(window['fs'].writeFileSync).toHaveBeenCalledTimes(1);
  });

  it('withholds reload before a failed reinstall and rejects a changed manifest, directory or view', async () => {
    const failed = coderReloadFixture();
    failed.service.application.reinstallAilyCodeDependencies.and.resolveTo(false);
    await expectAsync(failed.change()).toBeRejected();
    expect(failed.service.operationFailures.report.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ stage: 'dependency-reinstall' }));
    expect(failed.service.operationFailures.report.calls.mostRecent().args[0].retry).toBeUndefined();
    expect(failed.service.reloadAfterBoardSwitch).not.toHaveBeenCalled();

    const original = coderReloadFixture();
    await expectAsync(original.change()).toBeRejected();
    const retry = original.service.operationFailures.report.calls.mostRecent().args[0].retry;
    original.service.projectViewRevision = 1;
    await expectAsync(retry()).toBeRejectedWith(jasmine.objectContaining({ code: 'BOARD_RELOAD_TARGET_STALE' }));
    original.service.projectViewRevision = undefined;
    window['fs'].captureProjectAttachment = () => ({ ...original.attachment, identity: { ...original.attachment.identity, ino: 'other' } });
    await expectAsync(retry()).toBeRejectedWith(jasmine.objectContaining({ code: 'BOARD_RELOAD_TARGET_STALE' }));
    window['fs'].captureProjectAttachment = () => original.attachment;
    original.changeManifest();
    await expectAsync(retry()).toBeRejectedWith(jasmine.objectContaining({ code: 'BOARD_RELOAD_TARGET_STALE' }));
    expect(original.service.projectOpen).not.toHaveBeenCalled();
  });
  it('uses the shared manifest when the dedicated Coder template only provides project files', async () => {
    const service: any = fixture();
    window['path'].isExists = (value: string) => value.endsWith('/template_arduino') || value.endsWith('/template/package.json');
    window['fs'].readFileSync = jasmine.createSpy('read').and.returnValue(JSON.stringify({
      board: 'Shared Template Board', dependencies: { [target]: '1', '@aily-project/lib-core': '1' },
    }));
    service.isAilyCodeProject = () => true;
    service.getPackageJson = async () => ({ name: 'coder-project', type: 'coder', entry: 'src/main.cpp',
      dependencies: { '@aily-project/board-old': '1', '@aily-project/lib-user': '2' } });
    for (const method of ['applyAilyCodeBoardToPackageManifest', 'filterAilyCodeUserPreservedDeps', 'normalizeAilyCodeBoardDepRange']) {
      service[method] = (ProjectService.prototype as any)[method];
    }

    await ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' });

    expect(window['fs'].readFileSync).toHaveBeenCalledWith(
      '/app/node_modules/@aily-project/board-new/template/package.json',
      'utf8',
    );
    const manifest = JSON.parse(window['fs'].writeFileSync.calls.mostRecent().args[1]);
    expect(manifest.type).toBe('coder');
    expect(manifest.board).toBe('Shared Template Board');
    expect(manifest.dependencies[target]).toBe('^1');
    expect(manifest.dependencies['@aily-project/lib-user']).toBe('2');
    expect(service.finishBoardSwitchWithoutPackageWatcher).toHaveBeenCalledTimes(1);
  });
  it('does not require a source template when switching an existing Coder project', async () => {
    const service: any = fixture();
    window['path'].isExists = (value: string) => /\/template_arduino(?:\/package\.json)?$/.test(value);
    window['fs'].existsSync = (value: string) => !value.endsWith('/project.aci');
    service.isAilyCodeProject = () => true;
    service.getPackageJson = async () => ({ name: 'coder-project', type: 'coder', entry: 'firmware/app.cpp',
      dependencies: { '@aily-project/board-old': '1' } });
    for (const method of ['applyAilyCodeBoardToPackageManifest', 'filterAilyCodeUserPreservedDeps', 'normalizeAilyCodeBoardDepRange']) {
      service[method] = (ProjectService.prototype as any)[method];
    }

    await ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' });

    const writes = window['fs'].writeFileSync.calls.allArgs();
    expect(writes.length).toBe(1);
    expect(JSON.parse(writes[0][1]).entry).toBe('firmware/app.cpp');
  });
  it('replaces only receipted Coder template libraries while retaining user additions and version overrides', async () => {
    const service: any = fixture();
    window['path'].isExists = (value: string) => /\/template_arduino(?:\/package\.json)?$/.test(value);
    window['fs'].readFileSync = jasmine.createSpy('read').and.callFake((value: string) => JSON.stringify(
      value.includes('/board-old/')
        ? { dependencies: { '@aily-project/board-old': '1', '@aily-project/lib-onebutton': '^1', '@aily-project/lib-display': '^1' } }
        : { dependencies: { [target]: '1', '@aily-project/lib-linkbit_onebutton': '^2', '@aily-project/lib-display': '^3' } },
    ));
    service.isAilyCodeProject = () => true;
    service.getPackageJson = async () => ({ name: 'coder-project', type: 'coder', entry: 'firmware/app.cpp',
      coderBoardTemplateDependencies: { schemaVersion: 1, boardPackageName: '@aily-project/board-old', dependencies: {
        '@aily-project/lib-onebutton': '^1', '@aily-project/lib-display': '^1',
      } }, dependencies: {
        '@aily-project/board-old': '1', '@aily-project/lib-onebutton': '^1', '@aily-project/lib-display': '^2', '@aily-project/lib-user': '4',
      } });
    for (const method of ['applyAilyCodeBoardToPackageManifest', 'filterAilyCodeUserPreservedDeps', 'normalizeAilyCodeBoardDepRange']) {
      service[method] = (ProjectService.prototype as any)[method];
    }
    await ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' });
    const manifest = JSON.parse(window['fs'].writeFileSync.calls.mostRecent().args[1]);
    expect(manifest.dependencies).toEqual({
      [target]: '^1', '@aily-project/lib-linkbit_onebutton': '^2', '@aily-project/lib-display': '^2', '@aily-project/lib-user': '4',
    });
    expect(manifest.entry).toBe('firmware/app.cpp');
    expect(manifest.coderBoardTemplateDependencies).toEqual({ schemaVersion: 1, boardPackageName: target,
      dependencies: { '@aily-project/lib-linkbit_onebutton': '^2' },
    });
    expect(window['fs'].readFileSync.calls.allArgs().some(args => args[0].includes('/board-old/'))).toBeFalse();
    expect(window['fs'].writeFileSync.calls.allArgs().map(args => args[0])).toEqual(['/project/package.json']);
  });

  it('keeps historical same-range user dependencies unowned across consecutive Coder board switches', async () => {
    const service: any = fixture();
    window['path'].isExists = () => true;
    window['fs'].readFileSync = () => JSON.stringify({ dependencies: {
      [target]: '1', '@aily-project/lib-onebutton': '^1', '@aily-project/lib-new-template': '^2',
    } });
    service.isAilyCodeProject = () => true;
    service.getPackageJson = async () => ({ name: 'coder-project', type: 'coder', dependencies: {
      '@aily-project/board-old': '1', '@aily-project/lib-onebutton': '^1',
    } });
    for (const method of ['applyAilyCodeBoardToPackageManifest', 'filterAilyCodeUserPreservedDeps', 'normalizeAilyCodeBoardDepRange']) {
      service[method] = (ProjectService.prototype as any)[method];
    }
    await ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' });
    const manifest = JSON.parse(window['fs'].writeFileSync.calls.mostRecent().args[1]);
    expect(manifest.dependencies['@aily-project/lib-onebutton']).toBe('^1');
    expect(manifest.coderBoardTemplateDependencies.dependencies).toEqual({ '@aily-project/lib-new-template': '^2' });

    const next: any = { dependencies: { '@aily-project/board-third': '1' } };
    service.applyAilyCodeBoardToPackageManifest(next, { name: '@aily-project/board-third', version: '1' }, manifest, target);
    expect(next.dependencies['@aily-project/lib-onebutton']).toBe('^1');
    expect(next.dependencies['@aily-project/lib-new-template']).toBeUndefined();
    expect(next.coderBoardTemplateDependencies.dependencies).toEqual({});
  });

  it('records template-injected dependencies at the real Coder project creation entry', () => {
    const service: any = fixture();
    service.normalizeAilyCodeBoardDepRange = (ProjectService.prototype as any).normalizeAilyCodeBoardDepRange;
    (ProjectService.prototype as any).updateNewProjectPackageJson.call(service, '/project', {
      name: 'My Coder Project', board: { name: target, version: '1' },
    }, { coderEntry: 'src/main.ino' });
    const manifest = JSON.parse(window['fs'].writeFileSync.calls.mostRecent().args[1]);
    expect(manifest.type).toBe('coder');
    expect(manifest.entry).toBe('src/main.ino');
    expect(manifest.coderBoardTemplateDependencies).toEqual({
      schemaVersion: 1, boardPackageName: target, dependencies: { '@aily-project/lib-core': '1' },
    });
  });

  it('does not trust a template receipt belonging to another board', () => {
    const service: any = fixture();
    for (const method of ['applyAilyCodeBoardToPackageManifest', 'filterAilyCodeUserPreservedDeps', 'normalizeAilyCodeBoardDepRange']) {
      service[method] = (ProjectService.prototype as any)[method];
    }
    const next: any = { dependencies: { [target]: '1' } };
    service.applyAilyCodeBoardToPackageManifest(next, { name: target, version: '1' }, {
      type: 'coder', dependencies: { '@aily-project/board-old': '1', '@aily-project/lib-onebutton': '^1' },
      coderBoardTemplateDependencies: { schemaVersion: 1, boardPackageName: '@aily-project/board-unrelated', dependencies: {
        '@aily-project/lib-onebutton': '^1',
      } },
    }, '@aily-project/board-old');
    expect(next.dependencies['@aily-project/lib-onebutton']).toBe('^1');
  });

  it('aborts manifest writes if the project changes during local install', async () => {
    const service = fixture(); let count = 0;
    window['path'].isExists = () => true;
    service.isAilyCodeProject = () => true;
    service.cmdService.runAsyncChecked.and.callFake(async () => { if (++count === 2) service.currentProjectPath = '/other'; });
    await expectAsync(ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' })).toBeRejected();
    expect(window['fs'].writeFileSync).not.toHaveBeenCalled();
    expect(service.finishBoardSwitchWithoutPackageWatcher).not.toHaveBeenCalled();
  });
  it('same-board repair uses native publication without waiting for an added-board watcher event', async () => {
    const service = fixture(); service.getBoardModule = async () => target;
    service.isPackageJsonBoardWatcherActive = true;
    await ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' });
    expect(service.waitForBoardSwitchReload).not.toHaveBeenCalled();
    expect(service.publishManifestEnvironment).toHaveBeenCalledTimes(1);
    expect(service.finishBoardSwitchWithoutPackageWatcher).not.toHaveBeenCalled();
  });
  it('rejects concurrent board lifecycle work before saving or installing', async () => {
    const service = fixture(); service.isBoardSwitchInProgress = true;
    await expectAsync(ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' })).toBeRejected();
    expect(service.save).not.toHaveBeenCalled();
    expect(service.saveInBackground).not.toHaveBeenCalled();
    expect(service.cmdService.runAsyncChecked).not.toHaveBeenCalled();
  });
  it('does not install a Coder board when the initial save was rejected', async () => {
    const service = fixture();
    service.isAilyCodeProject = () => true;
    service.saveInBackground.and.resolveTo({ success: false, error: 'save rejected' });
    await expectAsync(ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' })).toBeRejectedWithError(/save rejected/);
    expect(service.cmdService.runAsyncChecked).not.toHaveBeenCalled();
    expect(window['fs'].writeFileSync).not.toHaveBeenCalled();
    expect(service.isBoardSwitchInProgress).toBeFalse();
    expect(service.message.loading).toHaveBeenCalledBefore(service.saveInBackground);
    expect(service.message.remove).toHaveBeenCalledOnceWith('1');
    expect(service.message.success).not.toHaveBeenCalled();
  });

  // Retain actual admission and lifecycle ownership across native publication.
  function lifecycleFixture() {
    const service: any = fixture();
    service.dependencyLifecycle = new ProjectDependencyLifecycle(path => path);
    const registry = new AiOperationRegistryService();
    registry.setActive('chat', true, { projectPath: '/project' });
    service.application.hasActiveProjectMutation = (path: string) => registry.hasBlocking(path);
    service.projectLifecycle = new ProjectLifecycleGate();
    service.dependencyLifecycle = new ProjectDependencyLifecycle();
    service.getProjectMode = () => 'blockly';
    service.boardChangeSubject = { next: jasmine.createSpy('changed') };
    service.message.warning = jasmine.createSpy('warning');
    service.acquireProjectLifecycle = (ProjectService.prototype as any).acquireProjectLifecycle;
    service.publishManifestEnvironment.and.callFake(async (prepare: () => Promise<unknown>) => {
      expect(registry.hasActive('/project')).toBeTrue();
      expect(service.projectLifecycle.hasActive('/project')).toBeTrue();
      expect(() => service.projectLifecycle.acquire(['/project'])).toThrow();
      await prepare();
      return { projectSaved: true };
    });
    return { service, registry };
  }

  it('publishes the switch through the real lifecycle guard while Chat remains active', async () => {
    const { service, registry } = lifecycleFixture();
    await ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' });
    expect(service.publishManifestEnvironment).toHaveBeenCalledTimes(1);
    expect(service.boardChangeSubject.next).toHaveBeenCalledTimes(1);
    expect(service.message.success).toHaveBeenCalledTimes(1);
    expect(registry.hasActive('/project')).toBeTrue();
    expect(service.projectLifecycle.hasActive('/project')).toBeFalse();
  });

  it('does not publish board completion when native publication fails', async () => {
    const { service } = lifecycleFixture();
    service.publishManifestEnvironment.and.rejectWith(Object.assign(new Error('runtime reload rejected'), { code: 'PROJECT_RELOAD_REJECTED' }));
    await expectAsync(ProjectService.prototype.changeBoard.call(service, { name: target, version: '1' }))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_RELOAD_REJECTED' }));
    expect(service.boardChangeSubject.next).not.toHaveBeenCalled();
    expect(service.message.success).not.toHaveBeenCalled();
    expect(service.projectLifecycle.hasActive('/project')).toBeFalse();
  });

  function coderRouteFixture(routeActive: boolean, navigated = true) {
    const context = { currentPackageData: { name: 'fixture' }, syncCurrentBoardConfig: jasmine.createSpy('sync').and.resolveTo() };
    const service: any = {
      setActiveProjectPath(path: string) { this.currentProjectPath = path; },
      assertActiveProjectDirectory: jasmine.createSpy('assertActiveProjectDirectory'),
      currentProjectPath: '/project', coderProjects: [{ path: '/project' }],
      dependencyLifecycle: new ProjectDependencyLifecycle(path => path),
      stopProjectCommands: jasmine.createSpy('stopProjectCommands').and.resolveTo(),
      assertProjectDependencySession: (ProjectService.prototype as any).assertProjectDependencySession,
      isSameProjectPath: (a: string, b: string) => a === b,
      ensureProjectModeAllowed: async () => true, getProjectMode: () => 'coder', getCoderOperation: () => undefined,
      electronService: { exists: () => true, setTitle: () => {} },
      configService: { getApplicationName: () => 'Coder', getCompileSettingsKey: () => 'local' },
      getCompileBackendKey: (ProjectService.prototype as any).getCompileBackendKey,
      rememberDependencyBackend: (ProjectService.prototype as any).rememberDependencyBackend,
      application: { dispatchProjectSave: jasmine.createSpy('save').and.resolveTo({ success: true }) },
      getCoderProjectContext: () => context, publishCoderProjectContext: jasmine.createSpy('publish'),
      projectActivationSubject: { next: jasmine.createSpy('activate') },
      router: { createUrlTree: jasmine.createSpy('target').and.returnValue('coder-target'),
        isActive: jasmine.createSpy('isActive').and.returnValue(routeActive),
        navigate: jasmine.createSpy('navigate').and.resolveTo(navigated) },
    };
    return { service, context, open: () => (ProjectService.prototype as any).projectOpenInternal.call(service, '/project', { reason: 'reload' }) };
  }

  it('reloads a retained Coder frame without treating skipped same-URL navigation as rejection', async () => {
    const { service, context, open } = coderRouteFixture(true);
    expect(await open()).toBeTrue();
    expect(service.application.dispatchProjectSave).toHaveBeenCalledOnceWith('/project', 15000);
    expect(service.stopProjectCommands).toHaveBeenCalledOnceWith('/project');
    expect(service.projectActivationSubject.next).toHaveBeenCalledOnceWith({ path: '/project', previousPath: '/project', reason: 'reload', sessionResource: null });
    expect(context.syncCurrentBoardConfig).toHaveBeenCalledTimes(1);
    expect(service.router.isActive).toHaveBeenCalledWith('coder-target', { paths: 'exact', queryParams: 'exact', fragment: 'ignored', matrixParams: 'ignored' });
    expect(service.router.navigate).not.toHaveBeenCalled();
  });

  it('still requires successful navigation when the requested Coder route is not active', async () => {
    const { service, open } = coderRouteFixture(false, false);
    expect(await open()).toBeFalse();
    expect(service.router.navigate).toHaveBeenCalledOnceWith(['/main/code-editor-pro'], { queryParams: { path: '/project' }, replaceUrl: true });
  });

  it('does not save over a Chat restore or an explicit discard reload', async () => {
    for (const options of [{ reason: 'chat-tool-reload' }, { reason: 'reload', saveBeforeReload: false }]) {
      const { service } = coderRouteFixture(true);
      expect(await (ProjectService.prototype as any).projectOpenInternal.call(service, '/project', options)).toBeTrue();
      expect(service.application.dispatchProjectSave).not.toHaveBeenCalled();
      expect(service.projectActivationSubject.next).toHaveBeenCalled();
    }
  });

  it('does not publish a reload or navigate when saving the retained Coder editor fails', async () => {
    const { service, open } = coderRouteFixture(true);
    service.application.dispatchProjectSave.and.resolveTo({ success: false, error: 'unsaved source' });
    await expectAsync(open()).toBeRejectedWithError('unsaved source');
    expect(service.projectActivationSubject.next).not.toHaveBeenCalled();
    expect(service.router.isActive).not.toHaveBeenCalled();
  });
});
