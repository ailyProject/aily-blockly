import { ProjectService } from './project.service';

describe('Blockly library runtime continuation', () => {
  const project = '/project';
  let oldHost: unknown;
  let host: any;
  let service: any;
  let activation: boolean;
  let manifest: string;
  let signature: string;
  const release = jasmine.createSpy('release');

  beforeEach(() => {
    oldHost = window['libraryDependencies'];
    host = window['libraryDependencies'] = {
      pendingEnvironment: jasmine.createSpy('pendingEnvironment').and.resolveTo([]),
      status: jasmine.createSpy('status').and.resolveTo({ busy: false }),
    };
    activation = true;
    manifest = 'original manifest';
    signature = 'original runtime';
    release.calls.reset();
    service = {
      currentProjectPath: project,
      captureCurrentProjectGuard: () => () => activation,
      getEffectivePackageText: () => manifest,
      getBlocklyLibraryRuntimeSignature: () => signature,
      isLibraryMutationInProgress: () => false,
      hasBlocklyRuntimeRecovery: () => false,
      application: { hasActiveBlocklyBuildOrUpload: () => false },
      acquireProjectLifecycle: () => ({ release }),
      ensureBlocklyLibraryRuntimeReady: jasmine.createSpy('ready').and.resolveTo(),
      getBlocklyLibraryRuntimeFingerprint: jasmine.createSpy('fingerprint').and.resolveTo('verified'),
      changeLibraries: jasmine.createSpy('changeLibraries'),
    };
  });

  afterEach(() => { window['libraryDependencies'] = oldHost; });

  function capture(): () => Promise<void> {
    return ProjectService.prototype.captureBlocklyLibraryRuntimeRetry.call(service, project);
  }

  it('rebuilds the verified original runtime without mutating dependencies', async () => {
    await capture()();
    expect(service.ensureBlocklyLibraryRuntimeReady).toHaveBeenCalledOnceWith(project, jasmine.any(Function));
    expect(service.changeLibraries).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('rejects a changed project activation, manifest or runtime files before joining an operation', async () => {
    const retry = capture();
    activation = false;
    await expectAsync(retry()).toBeRejectedWith(jasmine.objectContaining({ code: 'LIBRARY_RUNTIME_RETRY_STALE' }));
    activation = true;
    manifest = 'changed';
    await expectAsync(retry()).toBeRejectedWith(jasmine.objectContaining({ code: 'LIBRARY_RUNTIME_RETRY_STALE' }));
    manifest = 'original manifest';
    signature = 'changed';
    await expectAsync(retry()).toBeRejectedWith(jasmine.objectContaining({ code: 'LIBRARY_RUNTIME_RETRY_STALE' }));
    expect(host.pendingEnvironment).not.toHaveBeenCalled();
    expect(service.ensureBlocklyLibraryRuntimeReady).not.toHaveBeenCalled();
  });

  it('declines an unresolved environment and fails if the runtime is unverified after rebuilding', async () => {
    host.pendingEnvironment.and.resolveTo([{ requestId: 'original request' }]);
    await expectAsync(capture()()).toBeRejectedWith(jasmine.objectContaining({ code: 'LIBRARY_RUNTIME_RETRY_BLOCKED' }));
    expect(service.ensureBlocklyLibraryRuntimeReady).not.toHaveBeenCalled();
    host.pendingEnvironment.and.resolveTo([]);
    service.getBlocklyLibraryRuntimeFingerprint.and.resolveTo(null);
    await expectAsync(capture()()).toBeRejectedWith(jasmine.objectContaining({ code: 'LIBRARY_RUNTIME_NOT_READY' }));
    expect(release).toHaveBeenCalledTimes(2);
  });
});
