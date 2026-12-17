import { fakeAsync, flushMicrotasks } from '@angular/core/testing';
import { ProjectService } from '@domain/project/public-api';
import { canOfferLocalBuildFallback } from '../../../utils/cloud-build-progress.utils';
import { NpmService } from './npm.service';

describe('Coder dependency installation and recovery', () => {
  let npm: any;
  let project: any;
  let session: any;
  let lifecycle: any;
  let original: Record<string, any>;

  beforeEach(() => {
    original = { path: window['path'], fs: window['fs'], npm: window['npm'], ipcRenderer: window['ipcRenderer'], env: window['env'], platform: window['platform'] };
    window['env'] = { get: jasmine.createSpy('envGet').and.resolveTo(undefined) };
    window['path'] = { join: (...parts: string[]) => parts.join('/'), getAppDataPath: () => '/app', getAilyChildPath: () => '/child', isExists: () => true,
      basename: (path: string) => path.split('/').pop() };
    window['fs'] = { readFileSync: () => JSON.stringify({ version: '1.0.0' }), readDirSync: () => [],
      statSync: () => ({ _isFile: true, size: 1, mode: 0o755 }) };
    window['platform'] = { isWindows: true };
    window['npm'] = { run: jasmine.createSpy('nativeNpm').and.resolveTo() };
    project = Object.create(ProjectService.prototype);
    project.isAilyCodeProject = () => true;
    project.translate = { instant: (key: string) => key };
    project.currentProjectPathSubject = { value: '/project' };
    project.getBoardModule = jasmine.createSpy('boardModule').and.resolveTo('@aily-project/board-test');
    project.getBoardPackageJson = jasmine.createSpy('boardPackage').and.resolveTo({
      boardDependencies: { '@aily-project/sdk-esp32': '1.0.0' },
    });
    project.getCoderProjectContext = jasmine.createSpy('projectContext').and.returnValue(project);
    project.syncCurrentBoardConfig = jasmine.createSpy('syncBoard').and.resolveTo(true);
    lifecycle = project.dependencyLifecycle;
    session = lifecycle.ensure('/project');
    npm = Object.create(NpmService.prototype);
    npm.prjService = project;
    npm.translate = project.translate;
    project.configService = { getCompileBackend: () => 'local', getCompileSettingsKey: () => 'local', isCoderProduct: jasmine.createSpy('isCoderProduct').and.returnValue(true) };
    npm.configService = { ...project.configService, withProjectNpmRegistry: (cmd: string) => cmd, getNpmRegistryForProject: () => '' };
    npm.application = {
      updateNotice: jasmine.createSpy('notice'),
      materializeCoderProjectLibraries: jasmine.createSpy('sources').and.resolveTo(),
    };
    npm.installedOk = jasmine.createSpy('installed').and.resolveTo(true);
    npm.isAilyCodeProjectRoot = () => true;
    npm.installBoardDeps = jasmine.createSpy('platform').and.resolveTo();
    npm.cmdService = { runAsync: jasmine.createSpy('npm').and.resolveTo({ code: 0 }), runAsyncChecked: jasmine.createSpy('postinstall').and.resolveTo() };
    npm.traceToAppLog = () => {};
    npm.getPlatformPathBases = async () => ({ sdkBase: '/sdk', compilersBase: '/tools', toolsBase: '/tools' });
  });

  afterEach(() => Object.assign(window, original));

  function switchToCloud(): void {
    project.configService.getCompileBackend = npm.configService.getCompileBackend = () => 'cloud';
    project.configService.getCompileSettingsKey = npm.configService.getCompileSettingsKey = () => 'cloud';
    session = project.getProjectDependencySession('/project');
    project.resolveCompileBackend = jasmine.createSpy('boardSupport').and.resolveTo('cloud');
    npm.ensureCloudLibrarySources = jasmine.createSpy('cloudSources').and.resolveTo();
  }

  function failCloudBoardProfile(error: Error): void {
    switchToCloud();
    project.getCloudBoardProfile = jasmine.createSpy('cloudProfile').and.rejectWith(error);
    npm.installBoardDeps.and.callFake(NpmService.prototype.installBoardDeps);
  }

  it('prepares cloud dependencies on the first build after changing a ready local session to cloud', async () => {
    const localSession = project.getProjectDependencySession('/project');
    project.setProjectDependencyResult(localSession, true);
    switchToCloud();
    expect(localSession.signal.aborted).toBeTrue();
    expect(project.getProjectDependencyStatus('/project')).toBe('idle');
    expect(npm.hasPendingCoderDependencyPreparation('/project')).toBeFalse();

    const signal = new AbortController().signal;
    await npm.prepareCoderBuildDependencies('/project', session, signal);
    await npm.prepareCoderBuildDependencies('/project', session, signal);

    expect(npm.installedOk).toHaveBeenCalledOnceWith('/project', session, jasmine.any(Object));
    expect(npm.ensureCloudLibrarySources).toHaveBeenCalledOnceWith('/project', session, undefined);
    expect(npm.installBoardDeps).toHaveBeenCalledOnceWith(session, { showSuccessNotice: false, prepareCloudSources: false });
    expect(npm.application.materializeCoderProjectLibraries).not.toHaveBeenCalled();
    expect(project.getProjectDependencyStatus('/project')).toBe('ready');
    expect(npm.hasPendingCoderDependencyPreparation('/project')).toBeFalse();
  });

  for (const backend of ['cloud', 'local']) it(`joins existing ${backend} installation and cancels only the waiting build`, async () => {
    if (backend === 'cloud') switchToCloud();
    let enterPlatform!: () => void;
    let finishPlatform!: () => void;
    const platformStarted = new Promise<void>(resolve => { enterPlatform = resolve; });
    const platform = new Promise<void>(resolve => { finishPlatform = resolve; });
    npm.installBoardDeps.and.callFake(() => { enterPlatform(); return platform; });
    const installation = npm.ensureProjectAndBoardDeps('/project', undefined, session);
    expect(npm.hasPendingCoderDependencyPreparation('/project')).toBeTrue();
    const stop = new AbortController();
    const waiting = npm.prepareCoderBuildDependencies('/project', session, stop.signal);
    const otherBuild = npm.prepareCoderBuildDependencies('/project', session, new AbortController().signal);
    const cancelled = expectAsync(waiting).toBeRejectedWith(jasmine.objectContaining({ code: 'CANCELLED' }));

    await platformStarted;
    stop.abort();
    await cancelled;
    expect(session.signal.aborted).toBeFalse();
    expect(npm.hasPendingCoderDependencyPreparation('/project')).toBeTrue();
    finishPlatform();
    await expectAsync(installation).toBeResolvedTo(true);
    await expectAsync(otherBuild).toBeResolved();

    expect(npm.installBoardDeps).toHaveBeenCalledTimes(1);
    expect(project.getProjectDependencyStatus('/project')).toBe('ready');
    expect(npm.hasPendingCoderDependencyPreparation('/project')).toBeFalse();
  });

  it('cannot use preparation from the previous backend generation after settings change again', async () => {
    switchToCloud();
    let enterPlatform!: () => void;
    let finishPlatform!: () => void;
    const platformStarted = new Promise<void>(resolve => { enterPlatform = resolve; });
    const platform = new Promise<void>(resolve => { finishPlatform = resolve; });
    npm.installBoardDeps.and.callFake(() => { enterPlatform(); return platform; });
    const cloudSession = session;
    const waiting = npm.prepareCoderBuildDependencies('/project', cloudSession, new AbortController().signal);
    const obsolete = expectAsync(waiting).toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_DEPENDENCY_CANCELLED' }));

    await platformStarted;
    project.configService.getCompileBackend = npm.configService.getCompileBackend = () => 'local';
    project.configService.getCompileSettingsKey = npm.configService.getCompileSettingsKey = () => 'local-again';
    const localSession = project.getProjectDependencySession('/project');
    await obsolete;
    finishPlatform();

    expect(localSession).not.toBe(cloudSession);
    expect(cloudSession.signal.aborted).toBeTrue();
    expect(npm.hasPendingCoderDependencyPreparation('/project')).toBeFalse();
    expect(project.getProjectDependencyStatus('/project')).toBe('idle');
  });

  for (const code of ['CLOUD_TARGET_UNAVAILABLE', 'CLOUD_BOARD_UNSUPPORTED', 'CI_RESOURCE_UNSUPPORTED']) it(`offers a manual local build after ${code} settles`, async () => {
    const targetError = Object.assign(new Error('Original unsupported configuration detail'), { code });
    failCloudBoardProfile(targetError);
    const retryLocally = jasmine.createSpy('retryLocally').and.resolveTo();
    npm.application.updateNotice.and.callFake((notice: { onRetryLocally?: () => void }) => notice.onRetryLocally?.());

    expect(await npm.ensureProjectAndBoardDeps('/project', { onRetryLocally: retryLocally }, session)).toBeFalse();
    expect(project.getCloudBoardProfile).toHaveBeenCalledOnceWith({}, session);
    expect(project.getProjectDependencyStatus('/project')).toBe('error');
    expect(retryLocally).not.toHaveBeenCalled();
    expect(npm.application.materializeCoderProjectLibraries).not.toHaveBeenCalled();
    const notice = npm.application.updateNotice.calls.mostRecent().args[0];
    expect(notice).toEqual(jasmine.objectContaining({
      title: 'BLOCKLY_EDITOR.BUILD.FAILED_TITLE', text: 'PROJECT.CLOUD_TARGET_UNAVAILABLE', detail: targetError.message,
      state: 'error', onRetry: jasmine.any(Function), onRetryLocally: jasmine.any(Function),
    }));

    await notice.onRetryLocally();
    expect(retryLocally).toHaveBeenCalledTimes(1);
  });

  it('ignores local build actions after dependency recovery or session replacement', async () => {
    failCloudBoardProfile(Object.assign(new Error('Cloud target unavailable'), { code: 'CLOUD_TARGET_UNAVAILABLE' }));
    const retryLocally = jasmine.createSpy('retryLocally');
    await npm.ensureProjectAndBoardDeps('/project', { onRetryLocally: retryLocally }, session);
    const { onRetryLocally } = npm.application.updateNotice.calls.mostRecent().args[0];

    project.setProjectDependencyResult(session, true);
    await onRetryLocally();
    lifecycle.cancel('/project');
    lifecycle.release(session);
    const replacement = project.getProjectDependencySession('/project');
    project.setProjectDependencyResult(replacement, false);
    await onRetryLocally();

    expect(retryLocally).not.toHaveBeenCalled();
  });

  it('rechecks a confirmed Coder preflight failure for a new cloud build request', async () => {
    const unavailable = Object.assign(new Error('Cloud target unavailable'), { code: 'CLOUD_TARGET_UNAVAILABLE' });
    const unsupported = Object.assign(new Error('This board does not support cloud builds'), { code: 'CLOUD_BOARD_UNSUPPORTED' });
    failCloudBoardProfile(unavailable);
    expect(await npm.ensureProjectAndBoardDeps('/project', undefined, session)).toBeFalse();
    expect(project.hasCoderCloudPreflightFailure('/project')).toBeTrue();
    expect(canOfferLocalBuildFallback(unsupported)).toBeFalse();

    await npm.prepareCoderBuildDependencies('/project', session, new AbortController().signal);
    expect(project.hasCoderCloudPreflightFailure('/project')).toBeTrue();
    expect(npm.installBoardDeps).toHaveBeenCalledTimes(1);
    project.getCloudBoardProfile.and.rejectWith(unsupported);
    const failure = await npm.prepareCompileBackend('/project', () => false, true).catch((error: unknown) => error);
    expect(project.getCloudBoardProfile.calls.mostRecent().args).toEqual([{ refresh: true }, session]);
    expect(failure).toEqual(jasmine.objectContaining({ code: 'CLOUD_BOARD_UNSUPPORTED', message: unsupported.message }));
    expect(canOfferLocalBuildFallback(failure)).toBeTrue();
    expect(canOfferLocalBuildFallback(unsupported)).toBeFalse();
    expect(npm.installBoardDeps).toHaveBeenCalledTimes(1);

    project.setProjectDependencyResult(session, false);
    expect(project.hasCoderCloudPreflightFailure('/project')).toBeFalse();
    await npm.prepareCompileBackend('/project', () => false, true);
    expect(project.getCloudBoardProfile).toHaveBeenCalledTimes(2);
  });

  it('reapplies cloud dependency preparation when the same target becomes available', async () => {
    failCloudBoardProfile(Object.assign(new Error('Cloud target unavailable'), { code: 'CLOUD_TARGET_UNAVAILABLE' }));
    expect(await npm.ensureProjectAndBoardDeps('/project', undefined, session)).toBeFalse();
    project.getCloudBoardProfile.and.resolveTo({ boardModule: '@aily-project/board-test' });

    await npm.prepareCompileBackend('/project', () => false, true);

    expect(project.getProjectDependencyStatus('/project')).toBe('ready');
    expect(project.hasCoderCloudPreflightFailure('/project')).toBeFalse();
    expect(npm.installBoardDeps).toHaveBeenCalledTimes(2);
  });

  for (const code of ['AUTH_TOKEN_INVALID', 'GATEWAY_TIMEOUT', 'CI_RESOURCE_PREPARATION_FAILED', undefined]) {
    it(`keeps dependency retry as the only action for ${code ?? 'an unstructured error'}`, async () => {
      failCloudBoardProfile(Object.assign(new Error('Cloud target unavailable'), { code }));
      const retryLocally = jasmine.createSpy('retryLocally');

      expect(await npm.ensureProjectAndBoardDeps('/project', { onRetryLocally: retryLocally }, session)).toBeFalse();
      const notice = npm.application.updateNotice.calls.mostRecent().args[0];
      expect(notice.title).toBe('NPM.DEPENDENCY_INSTALL_FAILED_TITLE');
      expect(notice.text).toBe('NPM.BOARD_DEPS_INSTALL_FAILED');
      expect(project.hasCoderCloudPreflightFailure('/project')).toBeFalse();
      expect(notice.onRetry).toEqual(jasmine.any(Function));
      expect(notice.onRetryLocally).toBeUndefined();
      expect(retryLocally).not.toHaveBeenCalled();
    });
  }

  it('repairs an error dependency session completely before a local retry can compile', async () => {
    project.setProjectDependencyResult(session, false);
    expect(project.getProjectDependencyStatus('/project')).toBe('error');
    await npm.prepareLocalCompileBackend('/project', () => false, () => {});
    expect(npm.installBoardDeps).toHaveBeenCalledTimes(1);
    expect(npm.application.materializeCoderProjectLibraries).toHaveBeenCalledTimes(1);
    expect(project.getProjectDependencyStatus('/project')).toBe('ready');
    expect(project.getProjectDependencyBlockMessage('/project')).toBeUndefined();
  });

  it('keeps every build entry blocked through platform install, source preparation and refresh', fakeAsync(() => {
    let platformDone!: () => void;
    let sourcesDone!: () => void;
    let refreshDone!: () => void;
    npm.installBoardDeps.and.returnValue(new Promise<void>(resolve => { platformDone = resolve; }));
    npm.application.materializeCoderProjectLibraries.and.returnValue(new Promise<void>(resolve => { sourcesDone = resolve; }));
    const refresh = jasmine.createSpy('refresh').and.returnValue(new Promise<void>(resolve => { refreshDone = resolve; }));
    let ready: boolean | undefined;
    npm.ensureProjectAndBoardDeps('/project', { onBoardDepsSettled: refresh }, session).then((result: boolean) => { ready = result; });
    expect(project.getProjectDependencyBlockMessage('/project')).toBe('BLOCKLY_EDITOR.INSTALLING_DEPS');
    flushMicrotasks();
    expect(npm.application.materializeCoderProjectLibraries).not.toHaveBeenCalled();
    platformDone(); flushMicrotasks();
    expect(ready).toBeUndefined();
    expect(refresh).not.toHaveBeenCalled();
    sourcesDone(); flushMicrotasks();
    expect(ready).toBeUndefined();
    expect(lifecycle.getStatus('/project')).toBe('installing');
    expect(npm.application.updateNotice.calls.allArgs().some(([notice]: any[]) => notice.state === 'done')).toBeFalse();
    refreshDone(); flushMicrotasks();
    expect(ready).toBeTrue();
    expect(project.getProjectDependencyBlockMessage('/project')).toBeUndefined();
    expect(npm.application.updateNotice.calls.mostRecent().args[0].state).toBe('done');
  }));

  for (const failure of ['npm', 'platform', 'runtime']) {
    it(`retains ${failure} failure and retries the full workflow once for repeated clicks`, fakeAsync(() => {
      if (failure === 'npm') {
        npm.installedOk.and.resolveTo(false);
        npm.cmdService.runAsync.and.rejectWith(new Error('npm unavailable'));
      } else if (failure === 'platform') {
        npm.installBoardDeps.and.rejectWith(new Error('download failed'));
      } else {
        npm.application.materializeCoderProjectLibraries.and.rejectWith(new Error('Timed out while connecting to subapp Runtime: aily-coder-editor'));
      }
      let result: boolean | undefined;
      npm.ensureProjectAndBoardDeps('/project', undefined, session).then((value: boolean) => { result = value; });
      flushMicrotasks();
      expect(result).toBeFalse();
      expect(project.getProjectDependencyBlockMessage('/project')).toBe('NPM.DEPS_RETRY_REQUIRED');
      expect(project.getProjectDependencyBlockMessage('/other')).toBeUndefined();
      const notice = npm.application.updateNotice.calls.mostRecent().args[0];
      expect(notice.state).toBe('error');
      expect(notice.setTimeout).toBeUndefined();
      expect(notice.onRetry).toEqual(jasmine.any(Function));
      npm.installedOk.and.resolveTo(true);
      npm.cmdService.runAsync.and.resolveTo({ code: 0 });
      npm.installBoardDeps.calls.reset();
      npm.installBoardDeps.and.resolveTo();
      npm.application.materializeCoderProjectLibraries.and.resolveTo();
      notice.onRetry(); notice.onRetry(); notice.onRetry();
      expect(lifecycle.getStatus('/project')).toBe('installing');
      flushMicrotasks();
      expect(npm.installBoardDeps).toHaveBeenCalledTimes(1);
      expect(lifecycle.getStatus('/project')).toBe('ready');
      if (failure === 'npm') expect(npm.cmdService.runAsync).toHaveBeenCalledTimes(2);
    }));
  }

  it('does not call source preparation or report success after a nonzero npm exit with files present', async () => {
    npm.installedOk.and.returnValues(Promise.resolve(false), Promise.resolve(true));
    npm.cmdService.runAsync.and.resolveTo({ code: 1, stderr: 'postinstall failed' });
    expect(await npm.ensureProjectAndBoardDeps('/project', undefined, session)).toBeFalse();
    expect(npm.installBoardDeps).not.toHaveBeenCalled();
    expect(npm.application.materializeCoderProjectLibraries).not.toHaveBeenCalled();
    expect(npm.application.updateNotice.calls.mostRecent().args[0].detail).toBe('postinstall failed');
  });

  it('rechecks an externally repaired Coder project and clears the previous npm failure only after verification', async () => {
    npm.installedOk.and.resolveTo(false);
    npm.cmdService.runAsync.and.resolveTo({ code: 1, stderr: 'version unavailable' });
    expect(await npm.ensureProjectAndBoardDeps('/project', undefined, session)).toBeFalse();
    expect(lifecycle.getStatus('/project')).toBe('error');

    const previousInventory = npm.getCloudDependencyWork(session);
    npm.installedOk.calls.reset();
    npm.installedOk.and.callFake(async () => {
      expect(npm.getCloudDependencyWork(session)).not.toBe(previousInventory);
      return true;
    });
    const refresh = jasmine.createSpy('refresh').and.callFake(async () => {
      expect(lifecycle.getStatus('/project')).toBe('installing');
      await project.syncCurrentBoardConfig(session);
    });
    expect(await npm.ensureProjectAndBoardDeps('/project', {
      verifyInstalledProject: true, onBoardDepsSettled: refresh,
    }, session)).toBeTrue();
    expect(npm.installedOk).toHaveBeenCalledOnceWith('/project', session, jasmine.any(Object), true);
    expect(npm.installBoardDeps).toHaveBeenCalledBefore(npm.application.materializeCoderProjectLibraries);
    expect(npm.application.materializeCoderProjectLibraries).toHaveBeenCalledBefore(refresh);
    expect(project.syncCurrentBoardConfig).toHaveBeenCalledOnceWith(session);
    expect(lifecycle.getStatus('/project')).toBe('ready');
    expect(project.getProjectDependencyBlockMessage('/project')).toBeUndefined();

    // The next ordinary preparation must not replay the original failed command.
    expect(await npm.ensureProjectAndBoardDeps('/project', undefined, session)).toBeTrue();
    expect(npm.cmdService.runAsync).toHaveBeenCalledTimes(1);
  });

  it('leaves an incomplete post-install tree blocked until a manual retry runs normal installation', fakeAsync(() => {
    lifecycle.setResult(session, false);
    npm.installedOk.and.resolveTo(false);
    const refresh = jasmine.createSpy('refresh');
    let verified: boolean | undefined;
    npm.ensureProjectAndBoardDeps('/project', { verifyInstalledProject: true, onBoardDepsSettled: refresh }, session)
      .then((value: boolean) => { verified = value; });
    flushMicrotasks();
    expect(verified).toBeFalse();
    expect(project.getProjectDependencyBlockMessage('/project')).toBe('NPM.DEPS_RETRY_REQUIRED');
    expect(npm.cmdService.runAsync).not.toHaveBeenCalled();
    expect(npm.installBoardDeps).not.toHaveBeenCalled();
    expect(npm.application.materializeCoderProjectLibraries).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();

    const failure = npm.application.updateNotice.calls.mostRecent().args[0];
    expect(failure.state).toBe('error');
    npm.installedOk.and.returnValues(Promise.resolve(false), Promise.resolve(true));
    failure.onRetry();
    flushMicrotasks();
    expect(npm.cmdService.runAsync).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(lifecycle.getStatus('/project')).toBe('ready');
  }));

  for (const stage of ['platform', 'sources']) {
    it(`retains the ${stage} gate and editor retry owner after a successful library inventory check`, async () => {
      lifecycle.setResult(session, false);
      const retry = jasmine.createSpy('editorRetry');
      const refresh = jasmine.createSpy('refresh');
      const failingStep = stage === 'platform' ? npm.installBoardDeps : npm.application.materializeCoderProjectLibraries;
      failingStep.and.rejectWith(new Error(`${stage} unavailable`));
      expect(await npm.ensureProjectAndBoardDeps('/project', {
        verifyInstalledProject: true, onRetryInstall: retry, onBoardDepsSettled: refresh,
      }, session)).toBeFalse();
      expect(lifecycle.getStatus('/project')).toBe('error');
      expect(failingStep).toHaveBeenCalledTimes(1);
      expect(refresh).not.toHaveBeenCalled();
      expect(retry).not.toHaveBeenCalled();
      npm.application.updateNotice.calls.mostRecent().args[0].onRetry();
      expect(retry).toHaveBeenCalledTimes(1);
      expect(npm.cmdService.runAsync).not.toHaveBeenCalled();
    });
  }

  it('rejects a late or replayed library verification after the same project is reopened', fakeAsync(() => {
    lifecycle.setResult(session, false);
    let finish!: (ok: boolean) => void;
    npm.installedOk.and.returnValue(new Promise<boolean>(resolve => { finish = resolve; }));
    const errors: string[] = [];
    const verify = () => npm.ensureProjectAndBoardDeps('/project', { verifyInstalledProject: true }, session)
      .catch((error: { code: string }) => errors.push(error.code));
    verify();
    flushMicrotasks();
    lifecycle.cancel('/project');
    lifecycle.release(session);
    const replacement = lifecycle.ensure('/project');
    lifecycle.setResult(replacement, false);
    finish(true);
    flushMicrotasks();
    verify();
    flushMicrotasks();
    expect(errors).toEqual(['PROJECT_DEPENDENCY_CANCELLED', 'PROJECT_DEPENDENCY_CANCELLED']);
    expect(npm.installedOk).toHaveBeenCalledTimes(1);
    expect(npm.installBoardDeps).not.toHaveBeenCalled();
    expect(lifecycle.getStatus('/project')).toBe('error');
  }));

  it('does not retry a cancelled project or publish its late result into a replacement session', fakeAsync(() => {
    npm.installBoardDeps.and.rejectWith(new Error('download failed'));
    npm.ensureProjectAndBoardDeps('/project', undefined, session);
    flushMicrotasks();
    const retry = npm.application.updateNotice.calls.mostRecent().args[0].onRetry;
    lifecycle.cancel('/project'); lifecycle.release(session);
    lifecycle.ensure('/project');
    npm.installBoardDeps.calls.reset();
    retry(); flushMicrotasks();
    expect(npm.installBoardDeps).not.toHaveBeenCalled();
    expect(lifecycle.getStatus('/project')).toBe('idle');
  }));

  it('preserves Blockly build admission while Coder records failed preparation', () => {
    lifecycle.setResult(session, false);
    project.isAilyCodeProject = () => false;
    expect(project.getProjectDependencyBlockMessage('/project')).toBeUndefined();
  });

  it('keeps Blockly software build admission unchanged even for a Coder project', () => {
    project.configService.isCoderProduct.and.returnValue(false);
    lifecycle.setResult(session, false);
    expect(project.getProjectDependencyBlockMessage('/project')).toBeUndefined();
    const preparing = lifecycle.beginPreparation('/project');
    expect(project.getProjectDependencyBlockMessage('/project')).toBeUndefined();
    lifecycle.finishPreparation(preparing);
  });

  it('keeps the original source-before-platform flow in Blockly software with a Coder project', async () => {
    project.configService.isCoderProduct.and.returnValue(false);
    const refresh = jasmine.createSpy('refresh');
    expect(await npm.ensureProjectAndBoardDeps('/project', { onBoardDepsSettled: refresh }, session)).toBeTrue();
    expect(npm.application.materializeCoderProjectLibraries).toHaveBeenCalledBefore(npm.installBoardDeps);
    expect(npm.installBoardDeps).toHaveBeenCalledOnceWith(session, { showSuccessNotice: false });
    expect(npm.installBoardDeps).toHaveBeenCalledBefore(refresh);
    expect(npm.application.updateNotice).toHaveBeenCalledOnceWith(jasmine.objectContaining({ state: 'done', progress: 100 }));
    expect(lifecycle.getStatus('/project')).toBe('idle');
  });

  it('preserves Blockly software platform error propagation without recording a Coder failure', async () => {
    project.configService.isCoderProduct.and.returnValue(false);
    npm.installBoardDeps.and.rejectWith(new Error('download failed'));
    await expectAsync(npm.ensureProjectAndBoardDeps('/project', undefined, session)).toBeRejectedWithError('download failed');
    expect(lifecycle.getStatus('/project')).toBe('idle');
    expect(npm.application.updateNotice).not.toHaveBeenCalled();
  });

  it('does not remove existing SDK directories or rerun their postinstall in Blockly software', async () => {
    project.configService.isCoderProduct.and.returnValue(false);
    const files = new Set(['/sdk/esp32_1.0.0', '/sdk/esp32_1.0.0/boards.txt', '/sdk/esp32_1.0.0/platform.txt']);
    window['path'].isExists = (path: string) => files.has(path);
    window['ipcRenderer'] = { invoke: jasmine.createSpy('remove') };
    npm.getPlatformPathBases = async () => ({ sdkBase: '/sdk', compilersBase: '/tools', toolsBase: '/tools' });
    await npm.installBoardDependencies({ boardDependencies: { '@aily-project/sdk-esp32': '1.0.0' } }, false, true, session);
    expect(window['ipcRenderer'].invoke).not.toHaveBeenCalled();
    expect(npm.cmdService.runAsyncChecked).not.toHaveBeenCalled();
    expect(window['npm'].run).not.toHaveBeenCalled();
    expect(npm.application.updateNotice.calls.mostRecent().args[0].state).toBe('done');
  });

  it('does not report Blockly installation success for a missing staged SDK', async () => {
    project.configService.isCoderProduct.and.returnValue(false);
    window['path'].isExists = () => false;
    npm.getPlatformPathBases = async () => ({ sdkBase: '/sdk', compilersBase: '/tools', toolsBase: '/tools' });
    await expectAsync(npm.installBoardDependencies({ boardDependencies: { '@aily-project/sdk-esp32': '3.3.1' } }, false, true, session))
      .toBeRejectedWithError('NPM.DEPENDENCY_INCOMPLETE');
    expect(npm.cmdService.runAsyncChecked).toHaveBeenCalledOnceWith(
      'node "/child/scripts/install-versioned-platform-resource.js" "@aily-project/sdk-esp32" "3.3.1"', '/app', true, false,
      jasmine.objectContaining({ ...session, onOutput: jasmine.any(Function) }));
    expect(window['npm'].run).not.toHaveBeenCalled();
    expect(npm.application.updateNotice.calls.mostRecent().args[0].state).toBe('error');
  });

  it('leaves an idle session recoverable until the first local build prepares it', async () => {
    await expectAsync(npm.assertCoderDependenciesReady('/project')).toBeRejectedWith(jasmine.objectContaining({
      state: 'warn', code: 'CODER_DEPENDENCY_NOT_READY', fullStdErr: 'Coder dependency preparation status: idle.',
    }));
    expect(lifecycle.getStatus('/project')).toBe('idle');
    expect(npm.application.updateNotice).not.toHaveBeenCalled();
    expect(npm.installedOk).not.toHaveBeenCalled();

    await npm.prepareCoderBuildDependencies('/project', session, new AbortController().signal);
    expect(npm.installBoardDeps).toHaveBeenCalledOnceWith(session, { showSuccessNotice: false });
    expect(project.syncCurrentBoardConfig).toHaveBeenCalledOnceWith(session);
    expect(lifecycle.getStatus('/project')).toBe('ready');
    await expectAsync(npm.assertCoderDependenciesReady('/project')).toBeResolved();
  });

  for (const state of ['installing', 'error']) {
    it(`rejects execution during ${state} without overwriting the install notice`, async () => {
      if (state === 'installing') lifecycle.beginPreparation('/project');
      else lifecycle.setResult(session, false);
      await expectAsync(npm.assertCoderDependenciesReady('/project')).toBeRejected();
      expect(npm.installedOk).not.toHaveBeenCalled();
      expect(npm.application.updateNotice).not.toHaveBeenCalled();
    });
  }

  it('rechecks project dependencies on disk even after a successful installation', async () => {
    lifecycle.setResult(session, true);
    npm.installedOk.and.resolveTo(false);
    await expectAsync(npm.assertCoderDependenciesReady('/project')).toBeRejectedWithError('NPM.DEPS_RETRY_REQUIRED');
    expect(lifecycle.getStatus('/project')).toBe('error');
    expect(npm.application.updateNotice.calls.mostRecent().args[0].onRetry).toEqual(jasmine.any(Function));
    expect(window['npm'].run).not.toHaveBeenCalled();
  });

  for (const code of ['CLOUD_TARGET_UNAVAILABLE', 'CI_RESOURCE_UNSUPPORTED']) it(`returns ${code} to the compile owner while ordinary preflight reports dependency retry`, async () => {
    const targetError = Object.assign(new Error('Original unsupported configuration detail'), { code });
    failCloudBoardProfile(targetError);
    project.setProjectDependencyResult(session, true);

    await expectAsync(npm.assertCoderDependenciesReady('/project', 'cloud-build')).toBeRejectedWith(targetError);
    expect(npm.application.updateNotice).not.toHaveBeenCalled();

    project.setProjectDependencyResult(session, true);
    await expectAsync(npm.assertCoderDependenciesReady('/project')).toBeRejectedWithError('NPM.DEPS_RETRY_REQUIRED');
    expect(npm.application.updateNotice).toHaveBeenCalledOnceWith(jasmine.objectContaining({
      title: 'NPM.DEPENDENCY_INSTALL_FAILED_TITLE', detail: targetError.message, onRetry: jasmine.any(Function),
    }));
  });

  it('admits a firmware upload with ready disk dependencies when the cloud target is unavailable', async () => {
    failCloudBoardProfile(new Error('Cloud target offline'));
    project.setProjectDependencyResult(session, true);

    await npm.assertCoderDependenciesReady('/project', 'firmware-upload');
    expect(npm.installedOk).toHaveBeenCalled();
    expect(project.getCloudBoardProfile).not.toHaveBeenCalled();
    expect(npm.application.updateNotice).not.toHaveBeenCalled();
  });

  it('admits the fresh idle session after a backend settings change only for firmware verification', async () => {
    const previous = project.getProjectDependencySession('/project');
    project.setProjectDependencyResult(previous, true);
    failCloudBoardProfile(new Error('offline'));
    expect(previous.signal.aborted).toBeTrue();
    expect(project.getProjectDependencyStatus('/project')).toBe('idle');

    await npm.assertCoderDependenciesReady('/project', 'firmware-upload');

    expect(npm.installedOk).toHaveBeenCalled();
    expect(project.getCloudBoardProfile).not.toHaveBeenCalled();
    expect(project.getProjectDependencyStatus('/project')).toBe('idle');
    npm.installedOk.and.resolveTo(false);
    await expectAsync(npm.assertCoderDependenciesReady('/project', 'firmware-upload')).toBeRejectedWithError('NPM.DEPS_RETRY_REQUIRED');
    expect(project.getProjectDependencyStatus('/project')).toBe('error');
  });

  it('allows cloud artifact verification under local preferences when the compiler is missing', async () => {
    const originalCloud = window['cloudBuild'];
    const hasArtifact = jasmine.createSpy('hasArtifact').and.resolveTo(true);
    window['cloudBuild'] = { hasArtifact };
    try {
      lifecycle.setResult(session, true);
      window['path'].isExists = (path: string) => !path.endsWith('/boards.txt');
      await npm.assertCoderDependenciesReady('/project', 'firmware-upload');
      expect(hasArtifact).toHaveBeenCalledOnceWith({ projectPath: '/project' });
      hasArtifact.and.resolveTo(false);
      await expectAsync(npm.assertCoderDependenciesReady('/project', 'firmware-upload')).toBeRejectedWithError('NPM.DEPS_RETRY_REQUIRED');
    } finally {
      window['cloudBuild'] = originalCloud;
    }
  });

  for (const missing of ['package', 'version', 'boards.txt', 'tool-directory', 'tool-executable']) {
    it(`rejects execution when ${missing} becomes invalid after successful installation`, async () => {
      lifecycle.setResult(session, true);
      if (missing === 'package' || missing === 'version') {
        project.getBoardPackageJson.and.resolveTo({ boardDependencies: { '@aily-project/sdk-esp32': '^1.0.0' } });
      }
      if (missing === 'package') window['path'].isExists = (path: string) => !path.includes('/app/node_modules/');
      if (missing === 'version') window['fs'].readFileSync = () => JSON.stringify({ version: '0.9.0' });
      if (missing === 'boards.txt') window['path'].isExists = (path: string) => !path.endsWith('/boards.txt');
      if (missing === 'tool-directory') {
        project.getBoardPackageJson.and.resolveTo({ boardDependencies: { '@aily-project/tool-ctags': '1.0.0' } });
        window['path'].isExists = (path: string) => !path.startsWith('/tools/');
      }
      if (missing === 'tool-executable') {
        project.getBoardPackageJson.and.resolveTo({ boardDependencies: { '@aily-project/tool-esptool_py': '5.3.0' } });
        window['path'].isExists = (path: string) => !path.endsWith('/esptool.exe');
      }
      await expectAsync(npm.assertCoderDependenciesReady('/project')).toBeRejectedWithError('NPM.DEPS_RETRY_REQUIRED');
      expect(lifecycle.getStatus('/project')).toBe('error');
      expect(npm.application.updateNotice.calls.mostRecent().args[0].detail).toBe('NPM.DEPENDENCY_INCOMPLETE');
      expect(window['npm'].run).not.toHaveBeenCalled();
    });
  }

  it('checks the requested project context rather than the currently displayed project', async () => {
    lifecycle.setResult(session, true);
    const target = { getBoardModule: jasmine.createSpy('targetBoard').and.resolveTo('target-board'),
      getBoardPackageJson: jasmine.createSpy('targetPackage').and.resolveTo({ boardDependencies: {} }) };
    project.getCoderProjectContext.and.returnValue(target);
    await npm.assertCoderDependenciesReady('/project');
    expect(project.getCoderProjectContext).toHaveBeenCalledOnceWith('/project');
    expect(target.getBoardPackageJson).toHaveBeenCalled();
    expect(project.getBoardPackageJson).not.toHaveBeenCalled();
  });

  it('rejects an install that starts during preflight without turning it into an installation failure', fakeAsync(() => {
    lifecycle.setResult(session, true);
    let checked!: (ready: boolean) => void;
    npm.installedOk.and.returnValue(new Promise<boolean>(resolve => { checked = resolve; }));
    let error: any;
    npm.assertCoderDependenciesReady('/project').catch((value: any) => { error = value; });
    lifecycle.beginPreparation('/project');
    checked(true); flushMicrotasks();
    expect(error.message).toBe('BLOCKLY_EDITOR.INSTALLING_DEPS');
    expect(lifecycle.getStatus('/project')).toBe('installing');
    expect(npm.application.updateNotice).not.toHaveBeenCalled();
  }));

  it('discards preflight results after project cancellation', fakeAsync(() => {
    lifecycle.setResult(session, true);
    let checked!: (ready: boolean) => void;
    npm.installedOk.and.returnValue(new Promise<boolean>(resolve => { checked = resolve; }));
    let error: any;
    npm.assertCoderDependenciesReady('/project').catch((value: any) => { error = value; });
    lifecycle.cancel('/project'); lifecycle.release(session);
    lifecycle.ensure('/project');
    checked(false); flushMicrotasks();
    expect(error.code).toBe('PROJECT_DEPENDENCY_CANCELLED');
    expect(lifecycle.getStatus('/project')).toBe('idle');
    expect(npm.application.updateNotice).not.toHaveBeenCalled();
  }));

  it('skips the Coder preflight in Blockly software even for a Coder project', async () => {
    project.configService.isCoderProduct.and.returnValue(false);
    npm.installedOk.and.resolveTo(false);
    await npm.assertCoderDependenciesReady('/project');
    expect(npm.installedOk).not.toHaveBeenCalled();
    expect(project.getBoardPackageJson).not.toHaveBeenCalled();
    expect(npm.application.updateNotice).not.toHaveBeenCalled();
  });

  it('rejects a partially extracted SDK and accepts it only with both Arduino metadata files', () => {
    const files = new Set(['/sdk/esp32_3.3.1']);
    window['path'].isExists = (path: string) => files.has(path);
    const bases = { sdkBase: '/sdk', compilersBase: '/tools', toolsBase: '/tools' };
    expect(npm.isPlatformPackageOnDisk('@aily-project/sdk-esp32', '3.3.1', bases)).toBeFalse();
    files.add('/sdk/esp32_3.3.1/boards.txt');
    expect(npm.isPlatformPackageOnDisk('@aily-project/sdk-esp32', '3.3.1', bases)).toBeFalse();
    files.add('/sdk/esp32_3.3.1/platform.txt');
    expect(npm.isPlatformPackageOnDisk('@aily-project/sdk-esp32', '3.3.1', bases)).toBeTrue();
  });

  it('does not report a successful npm install when the SDK extraction is still incomplete', async () => {
    window['path'].isExists = () => false;
    npm.getPlatformPathBases = async () => ({ sdkBase: '/sdk', compilersBase: '/tools', toolsBase: '/tools' });
    await expectAsync(npm.installBoardDependencies({ boardDependencies: { '@aily-project/sdk-esp32': '3.3.1' } }, false, true, session))
      .toBeRejectedWithError('NPM.DEPENDENCY_INCOMPLETE');
    expect(npm.application.updateNotice.calls.allArgs().some(([notice]: any[]) => notice.state === 'done')).toBeFalse();
  });

  it('reports the unavailable pinned SDK and retries that same version before unlocking builds', async () => {
    const name = '@aily-project/sdk-esp32';
    const version = '1.0.0';
    const files = new Set<string>();
    window['path'].isExists = (file: string) => files.has(file);
    const board = { boardDependencies: { [name]: version } };
    npm.installBoardDeps.and.callFake(() => npm.installBoardDependencies(board, false, true, session));
    npm.cmdService.runAsyncChecked.and.rejectWith(new Error(
      `npm error code ETARGET\nnpm error notarget No matching version found for ${name}@${version}.`,
    ));

    await expectAsync(npm.ensureProjectAndBoardDeps('/project', undefined, session)).toBeResolvedTo(false);
    expect(project.getProjectPlatformDependencyFailure('/project')).toEqual({
      packageName: name, version, disposition: 'unavailable',
    });
    expect(project.getProjectPlatformDependencyFailure('/other')).toBeUndefined();
    expect(npm.application.updateNotice.calls.mostRecent().args[0].detail).toContain(`${name}@${version}`);
    expect(window['npm'].run).not.toHaveBeenCalled();
    await expectAsync(npm.prepareLocalCompileBackend('/project', () => false, () => {}))
      .toBeRejectedWith(jasmine.objectContaining({ buildOutcome: 'not-started',
        details: { dependencyFailure: { packageName: name, version, disposition: 'unavailable' } } }));

    npm.cmdService.runAsyncChecked.and.callFake(async () => {
      ['/sdk/esp32_1.0.0', '/sdk/esp32_1.0.0/boards.txt', '/sdk/esp32_1.0.0/platform.txt']
        .forEach(file => files.add(file));
    });
    await expectAsync(npm.ensureProjectAndBoardDeps('/project', undefined, session)).toBeResolvedTo(true);
    expect(npm.cmdService.runAsyncChecked.calls.allArgs().map(([command]: [string]) => command)).toEqual([
      'node "/child/scripts/install-versioned-platform-resource.js" "@aily-project/sdk-esp32" "1.0.0"',
      'node "/child/scripts/install-versioned-platform-resource.js" "@aily-project/sdk-esp32" "1.0.0"',
      'node "/child/scripts/install-versioned-platform-resource.js" "@aily-project/sdk-esp32" "1.0.0"',
    ]);
    expect(project.getProjectDependencyStatus('/project')).toBe('ready');
    expect(project.getProjectPlatformDependencyFailure('/project')).toBeUndefined();
  });

  it('does not mistake a transport error or a different missing npm package for an unavailable SDK', async () => {
    const name = '@aily-project/sdk-esp32';
    const version = '1.0.0';
    const board = { boardDependencies: { [name]: version } };
    window['path'].isExists = () => false;
    for (const [message, disposition] of [
      ['npm error code ETIMEDOUT', 'retryable'],
      ['npm error code ETARGET\nnpm error notarget No matching version found for transitive-package@1.0.0.', 'blocked'],
    ]) {
      npm.cmdService.runAsyncChecked.and.rejectWith(new Error(message));
      await expectAsync(npm.installBoardDependencies(board, false, true, session)).toBeRejectedWith(jasmine.objectContaining({
        details: { dependencyFailure: { packageName: name, version, disposition } },
      }));
    }
  });

  it('stages an incomplete pinned SDK without running postinstall in the shared npm prefix', async () => {
    const sdk = '/sdk/esp32_1.0.0';
    const files = new Set([sdk, '/app/node_modules/@aily-project/sdk-esp32/package.json']);
    window['path'].isExists = (path: string) => files.has(path);
    npm.getPlatformPathBases = async () => ({ sdkBase: '/sdk', compilersBase: '/tools', toolsBase: '/tools' });
    npm.cmdService.runAsyncChecked.and.callFake(async () => {
      expect(files.has(sdk)).toBeTrue();
      [sdk, `${sdk}/boards.txt`, `${sdk}/platform.txt`].forEach(path => files.add(path));
    });
    await npm.installBoardDependencies({ boardDependencies: { '@aily-project/sdk-esp32': '1.0.0' } }, false, true, session);
    expect(npm.cmdService.runAsyncChecked).toHaveBeenCalledOnceWith(
      'node "/child/scripts/install-versioned-platform-resource.js" "@aily-project/sdk-esp32" "1.0.0"', '/app', true, false,
      jasmine.objectContaining({ ...session, onOutput: jasmine.any(Function) }));
    expect(window['npm'].run).not.toHaveBeenCalled();
    expect(npm.application.updateNotice.calls.mostRecent().args[0].state).toBe('done');
    await npm.installBoardDependencies({ boardDependencies: { '@aily-project/sdk-esp32': '1.0.0' } }, false, true, session);
    expect(npm.cmdService.runAsyncChecked).toHaveBeenCalledTimes(1);
  });

  it('uses a verified exact tool payload with a newer shared npm record', async () => {
    const board = { boardDependencies: { '@aily-project/tool-esptool_py': '5.3.0' } };
    project.getBoardPackageJson.and.resolveTo(board);
    lifecycle.setResult(session, true);
    window['fs'].readFileSync = jasmine.createSpy('sharedManifest').and.returnValue('{"version":"5.3.1"}');
    const files = new Set(['/tools', '/tools/esptool_py@5.3.0', '/tools/esptool_py@5.3.0/esptool.exe',
      '/tools/esptool_py@5.3.1', '/tools/esptool_py@5.3.1/esptool.exe', '/app/node_modules/@aily-project/tool-esptool_py/package.json']);
    window['path'].isExists = (path: string) => files.has(path);
    await npm.assertCoderDependenciesReady('/project');
    await npm.installBoardDependencies(board, false, true, session);
    expect(window['fs'].readFileSync).not.toHaveBeenCalled();
    expect(window['npm'].run).not.toHaveBeenCalled();
    expect(npm.cmdService.runAsyncChecked).not.toHaveBeenCalled();

    files.delete('/tools/esptool_py@5.3.0/esptool.exe');
    await expectAsync(npm.assertCoderDependenciesReady('/project')).toBeRejectedWithError('NPM.DEPS_RETRY_REQUIRED');
  });
});
