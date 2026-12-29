import { HttpClient } from '@angular/common/http';
import { NpmService } from '@domain/dependencies/public-api';
import { TestBed } from '@angular/core/testing';
import { BehaviorSubject, of, Subject } from 'rxjs';
import { NzMessageService } from 'ng-zorro-antd/message';
import { TranslateService } from '@ngx-translate/core';
import { NoticeService } from '@core/app-shell/public-api';
import { CmdService, CrossPlatformCmdService, ElectronService, LogService, PlatformService } from '@core/platform/public-api';
import { ConfigService } from '@core/preferences/public-api';
import { MetricsService } from '@core/metrics/public-api';
import { ProjectService, CODER_EXECUTION_PORT } from '@domain/project/public-api';
import {
  BUILD_ACTION_PORT,
  BuilderService,
  CoderBuildInfoService,
  CompileService,
  CompileValidationService,
  ProbeRsService,
} from '@domain/build/public-api';
import { SerialService, UploaderService } from '@domain/device/public-api';
import { CoderProjectRuntimeService } from './coder-project-runtime.service';

describe('Coder concurrent process integration', () => {
  let runtime: CoderProjectRuntimeService;
  let project: any;
  let serial: any;
  let commands: { command: string; output: Subject<any>; id: string; projectSessionId?: string }[];
  let killed: string[];
  let originals: any;
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));

  beforeEach(() => {
    spyOn(NpmService.prototype, 'assertCoderDependenciesReady').and.resolveTo();
    spyOn(NpmService.prototype, 'ensureLocalCompilerDependencies').and.resolveTo();
    originals = { path: window['path'], fs: window['fs'], cmd: window['cmd'], builder: window['builder'] };
    window['builder'] = { captureBuildSource: () => ({ digest: 'fixture-source' }) };
    window['path'] = { join: (...parts: string[]) => parts.join('/'), isExists: () => true,
      getAilyBuilderPath: () => '/builder', getAilyChildPath: () => '/child', getAppDataPath: () => '/appdata' };
    window['fs'] = { existsSync: () => true, appendFileSync: () => {}, mkdirSync: () => {}, readFileSync: (path: string) => path.endsWith('package.json')
      ? JSON.stringify({ type: 'coder', entry: 'src/main.cpp', dependencies: { '@aily-project/board-uno': '1' } }) : 'void setup() {}\nvoid loop() {}',
      writeFileSync: jasmine.createSpy('write'), renameSync: () => {} };
    commands = []; killed = [];
    spyOn(CmdService.prototype, 'run').and.callFake((command: string) => {
      const output = new Subject<any>(); const id = `process-${commands.length}`;
      commands.push({ command, output, id }); return output;
    });
    spyOn(CmdService.prototype, 'spawn').and.callFake((file, args, options) => {
      const output = new Subject<any>(); const id = options!.streamId!;
      commands.push({ command: [file, ...args].join(' '), output, id, projectSessionId: options?.projectSessionId }); return output;
    });
    spyOn(CmdService.prototype, 'kill').and.callFake(async (id: string) => { killed.push(id); return true; });
    const contexts = new Map<string, any>();
    project = {
      currentProjectPath: '/a', currentProjectPath$: new BehaviorSubject('/a'),
      captureCurrentProjectGuard: () => { const path = project.currentProjectPath; return () => project.currentProjectPath === path; },
      coderProjects$: new BehaviorSubject([{ path: '/a' }, { path: '/b' }]),
      coderProjects: [{ path: '/a' }, { path: '/b' }],
      coderOperationsSubject: new BehaviorSubject(new Map()),
      getProjectMode: () => 'coder',
      isProjectTransitionInProgress: jasmine.createSpy('transition').and.returnValue(false),
      getProjectDependencyBlockMessage: jasmine.createSpy('dependencyBlock').and.returnValue(undefined),
      getProjectPlatformDependencyFailure: jasmine.createSpy('platformFailure').and.returnValue(undefined),
      getProjectDependencyStatus: jasmine.createSpy('dependencyStatus').and.returnValue('ready'),
      hasCoderCloudPreflightFailure: jasmine.createSpy('cloudPreflightFailure').and.returnValue(false),
      beginCoderOperation: () => () => {},
      ensureCoderBoardSelected: jasmine.createSpy('selectBoard').and.resolveTo(true),
      getCoderProjectContext(path: string) {
        if (!contexts.has(path)) contexts.set(path, {
          currentProjectPath: path, isCoderProjectContext: true,
          getProjectDependencySession: () => ({ projectPath: path, projectSessionId: `opening:${path}` }),
          requireBoardBuildAccess: async () => {}, captureCurrentProjectGuard: () => () => true, beginBuildBackendOperation: () => ({ release() {} }),
          coderProjects: project.coderProjects, currentBoardConfig: {}, boardChangeSubject: new Subject(),
          isAilyCodeProject: () => true, beginCoderOperation: () => () => {},
          ensureCoderBoardSelected: (path: string) => project.ensureCoderBoardSelected(path),
          syncCurrentBoardConfig: async () => true,
          ensureCustomPartitionFile: async (_path: string, assertCurrent: () => void) => { assertCurrent(); return null; },
          getProjectDependencyBlockMessage: (path: string) => project.getProjectDependencyBlockMessage(path),
          getProjectDependencyStatus: (path: string) => project.getProjectDependencyStatus(path),
          isCloudBuild: () => false,
        });
        return contexts.get(path);
      },
    };
    serial = { currentPort: null, currentPortInfo: null,
      getSerialPorts: async () => [{ name: '/dev/A', type: 'serial' }, { name: '/dev/B', type: 'serial' }] };
    TestBed.configureTestingModule({ providers: [
      CoderProjectRuntimeService, NoticeService, LogService, CmdService,
      { provide: CODER_EXECUTION_PORT, useExisting: CoderProjectRuntimeService },
      { provide: ProjectService, useValue: project }, { provide: SerialService, useValue: serial },
      { provide: BUILD_ACTION_PORT, useValue: { hasListener: () => false, dispatchWithFeedback: () => of({ success: true }) } },
      { provide: CrossPlatformCmdService, useValue: {} },
      { provide: ElectronService, useValue: { pathJoin: (...parts: string[]) => parts.join('/'), isWindowFocused: () => true } },
      { provide: PlatformService, useValue: { za7: '/7z' } },
      { provide: ConfigService, useValue: { getCompileBackend: () => 'local', getCompileSettingsKey: () => 'local', data: {}, isCoderProduct: () => true } },
      { provide: MetricsService, useValue: { record: () => {} } },
      { provide: HttpClient, useValue: {} },
      { provide: NzMessageService, useValue: { warning: () => {}, error: () => {} } },
      { provide: TranslateService, useValue: { instant: (key: string) => key } },
      { provide: CompileValidationService, useValue: { triggerAfterSuccessfulCompile: () => {} } },
      { provide: CoderBuildInfoService, useValue: {
        updateCodeHash: async (path: string) => `hash:${path}`,
        saveBuildInfo: async () => {},
      } },
    ] });
    runtime = TestBed.inject(CoderProjectRuntimeService);
  });
  afterEach(() => { TestBed.resetTestingModule(); Object.assign(window, originals); });

  function started(command: typeof commands[number]): void { command.output.next({ type: 'stdout', data: 'running\n', streamId: command.id }); }
  function finish(command: typeof commands[number]): void { command.output.next({ type: 'close', code: 0, streamId: command.id }); command.output.complete(); }

  function failedOpening() {
    const a = runtime.getSession('/a');
    const controller = new AbortController();
    const session = { projectPath: '/a', projectSessionId: 'original', signal: controller.signal };
    const dirty = jasmine.createSpy('dirty').and.resolveTo(false);
    const sync = jasmine.createSpy('sync').and.resolveTo(true);
    Object.assign(a.project, {
      getProjectDependencySession: () => session,
      assertProjectDependencySession: () => controller.signal.throwIfAborted(), syncCurrentBoardConfig: sync,
    });
    project.hasUnsavedLibraryChanges = dirty;
    project.isLibraryMutationInProgress = () => false;
    project.getProjectDependencyStatus.and.returnValue('error');
    const prepare = spyOn(a.injector.get(NpmService), 'ensureProjectAndBoardDeps')
      .and.callFake(async (_path, options) => {
        await options?.onBoardDepsSettled?.();
        project.getProjectDependencyStatus.and.returnValue('ready');
        return true;
      });
    return { a, controller, session, dirty, sync, prepare };
  }

  it('revalidates the original Coder opening after a library repair and uses its own board context', async () => {
    const { prepare, session, sync } = failedOpening();
    const recover = runtime.captureLibraryInstallRecovery('/a')!;
    expect(prepare).not.toHaveBeenCalled();
    expect(await recover()).toBeTrue();
    expect(prepare).toHaveBeenCalledOnceWith('/a', jasmine.objectContaining({ verifyInstalledProject: true }), session);
    expect(sync).toHaveBeenCalledOnceWith(session);
    expect(runtime.captureLibraryInstallRecovery('/a')).toBeUndefined();
    expect(commands).toEqual([]);
  });

  it('leaves busy, cloud and pinned platform failures with their original owners', () => {
    const { a } = failedOpening();
    a.busy = 'upload';
    expect(runtime.captureLibraryInstallRecovery('/a')).toBeUndefined();
    a.busy = null;
    project.hasCoderCloudPreflightFailure.and.returnValue(true);
    expect(runtime.captureLibraryInstallRecovery('/a')).toBeUndefined();
    project.hasCoderCloudPreflightFailure.and.returnValue(false);
    project.getProjectPlatformDependencyFailure.and.returnValue({ disposition: 'unavailable' });
    expect(runtime.captureLibraryInstallRecovery('/a')).toBeUndefined();
  });

  it('does not discard manual changes or retry into a replacement opening', async () => {
    const { dirty, controller, prepare } = failedOpening();
    dirty.and.resolveTo(true);
    expect(await runtime.captureLibraryInstallRecovery('/a')!()).toBeFalse();
    dirty.and.callFake(async () => { controller.abort(); return false; });
    expect(await runtime.captureLibraryInstallRecovery('/a')!()).toBeFalse();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('reports the blocked pinned SDK without starting a build or granting a backend fallback', async () => {
    const dependencyFailure = { packageName: '@aily-project/sdk-esp32', version: '1.0.0', disposition: 'unavailable' };
    const builder = spyOn(runtime.getSession('/a').injector.get(BuilderService), 'build');
    project.getProjectDependencyBlockMessage.and.returnValue('dependency failure');
    project.getProjectPlatformDependencyFailure.and.returnValue(dependencyFailure);
    const recordCloudFailure = jasmine.createSpy('record failure');

    await expectAsync(runtime.build('/a', { requestId: 'ordinary', localFallback: { recordCloudFailure } }))
      .toBeRejectedWith(jasmine.objectContaining({
        code: 'CODER_PLATFORM_DEPENDENCY_FAILED', buildOutcome: 'not-started', details: { dependencyFailure },
      }));
    expect(project.getProjectPlatformDependencyFailure).toHaveBeenCalledOnceWith('/a');
    expect(builder).not.toHaveBeenCalled();
    expect(recordCloudFailure).not.toHaveBeenCalled();
  });

  it('admits only the active Coder build with request-bound fallback controls after a cloud preflight failure', async () => {
    const builder = spyOn(runtime.getSession('/a').injector.get(BuilderService), 'build').and.resolveTo({ state: 'done' });
    const recording = { recordCloudFailure: jasmine.createSpy('record failure') };
    const local = { local: { fromRequestId: 'original', assertCurrent: async () => {} } };
    project.getProjectDependencyBlockMessage.and.returnValue('dependency failure');
    await expectAsync(runtime.build('/a', { requestId: 'ordinary', localFallback: recording })).toBeRejectedWithError('dependency failure');
    project.hasCoderCloudPreflightFailure.and.returnValue(true);
    await expectAsync(runtime.build('/a')).toBeRejectedWithError('dependency failure');
    await expectAsync(runtime.build('/a', { requestId: 'analysis', localFallback: recording, preprocessOnly: true })).toBeRejectedWithError('dependency failure');
    await expectAsync(runtime.build('/b', { requestId: 'background', localFallback: recording })).toBeRejectedWithError('dependency failure');
    expect(builder).not.toHaveBeenCalled();

    await runtime.build('/a', { requestId: 'original', localFallback: recording });
    await runtime.build('/a', { requestId: 'local', localFallback: local });
    expect(builder.calls.mostRecent().args).toEqual(['/a', { requestId: 'local', localFallback: local }]);
    const sourceCurrent = jasmine.createSpy('source check');
    builder.calls.first().args[1]?.localFallback?.recordCloudFailure?.(new Error('cloud preflight'), sourceCurrent);
    const activeSource = recording.recordCloudFailure.calls.mostRecent().args[1];
    await expectAsync(activeSource()).toBeResolved();
    project.currentProjectPath = '/b';
    await expectAsync(activeSource()).toBeRejectedWithError(/active Coder project changed/);
    expect(sourceCurrent).toHaveBeenCalledTimes(1);
  });

  it('admits an explicit local build after cloud preflight fails, without joining an active dependency installation', async () => {
    const builder = spyOn(runtime.getSession('/a').injector.get(BuilderService), 'build').and.resolveTo({ state: 'done' });
    const options = { backend: 'local' as const, requestId: 'local-only', preprocessOnly: true };
    project.getProjectDependencyBlockMessage.and.returnValue('dependency preparation is running');
    await expectAsync(runtime.build('/a', options)).toBeRejectedWith(jasmine.objectContaining({ buildOutcome: 'not-started' }));
    expect(builder).not.toHaveBeenCalled();

    project.getProjectDependencyBlockMessage.and.returnValue('cloud preflight failed');
    project.hasCoderCloudPreflightFailure.and.returnValue(true);
    await runtime.build('/a', options);
    expect(builder).toHaveBeenCalledOnceWith('/a', options);
  });

  for (const state of ['done', 'error']) it(`owns the project while a notification retries locally and reports ${state}`, async () => {
    const session = runtime.getSession('/a');
    let complete!: () => void;
    const retry = jasmine.createSpy('retry').and.callFake(async () => {
      session.notice.update({ state: 'doing', text: 'local' });
      await new Promise<void>(resolve => { complete = resolve; });
      session.notice.update({ state, text: 'completed' });
    });
    project.getProjectDependencyBlockMessage.and.returnValue('dependency failure');
    session.notice.update({ state: 'error', text: 'cloud', onRetryLocally: retry });
    const click = session.state.notice!.onRetryLocally!;
    const pending = click(); click();
    expect(session.busy).toBe('build'); expect(runtime.getState('/a').build).toBe('doing');
    expect(retry).toHaveBeenCalledTimes(1);
    complete(); await pending;
    expect(session.busy).toBeNull(); expect(runtime.getState('/a').build).toBe(state);
  });

  it('ignores a local retry notification after switching to another project', async () => {
    const session = runtime.getSession('/a'), retry = jasmine.createSpy('retry');
    session.notice.update({ state: 'error', text: 'cloud', onRetryLocally: retry });
    const click = session.state.notice!.onRetryLocally!;
    project.currentProjectPath = '/b'; project.currentProjectPath$.next('/b');
    await click(); expect(retry).not.toHaveBeenCalled();
  });

  it('allows a background dependency failure to retry locally after activating its project', async () => {
    const session = runtime.getSession('/b');
    const retry = jasmine.createSpy('retry').and.callFake(() => session.notice.update({ state: 'done' }));
    project.getProjectDependencyBlockMessage.and.returnValue('dependency failure');
    session.notice.update({ state: 'error', onRetry: () => {}, onRetryLocally: retry });
    const click = session.state.notice!.onRetryLocally!;
    await click();
    expect(retry).not.toHaveBeenCalled();
    project.currentProjectPath = '/b';
    project.currentProjectPath$.next('/b');
    await click();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(runtime.getState('/b').build).toBe('done');
  });

  it('does not start a build while board source/configuration is being synchronized', async () => {
    project.isProjectTransitionInProgress.and.returnValue(true);
    await expectAsync(runtime.build('/a')).toBeRejectedWithError(/配置正在更新/);
    expect(commands.length).toBe(0);
  });

  it('rejects build and upload requests before creating processes while dependencies are unavailable', async () => {
    project.getProjectDependencyBlockMessage.and.returnValue('retry dependencies');
    await expectAsync(runtime.build('/a')).toBeRejectedWithError('retry dependencies');
    await expectAsync(runtime.upload('/a', '/dev/A')).toBeRejectedWithError('retry dependencies');
    expect(commands).toEqual([]);
    expect(runtime.getState('/a').build).toBe('default');
    expect(runtime.getState('/a').upload).toBe('default');
  });

  it('admits only an explicit build to join the active Coder cloud dependency preparation', async () => {
    const { injector, project: context } = runtime.getSession('/a');
    spyOn(context, 'isCloudBuild').and.returnValue(true);
    const pending = spyOn(injector.get(NpmService), 'hasPendingCoderDependencyPreparation').and.returnValue(false);
    const builder = spyOn(injector.get(BuilderService), 'build').and.resolveTo({ state: 'done' });
    project.getProjectDependencyStatus.and.returnValue('installing');
    project.getProjectDependencyBlockMessage.and.returnValue('installing dependencies');

    await expectAsync(runtime.build('/a')).toBeRejectedWithError('installing dependencies');
    pending.and.returnValue(true);
    expect(runtime.canJoinDependencyPreparation()).toBeTrue();
    expect(runtime.canJoinDependencyPreparation('/b')).toBeFalse();
    await expectAsync(runtime.build('/a', { preprocessOnly: true })).toBeRejectedWithError('installing dependencies');
    await expectAsync(runtime.build('/a', { clearCache: true })).toBeRejectedWithError('installing dependencies');
    await expectAsync(runtime.build('/a', { localFallback: { local: {
      fromRequestId: 'cloud-request', assertCurrent: async () => {},
    } } })).toBeRejectedWithError('installing dependencies');
    await expectAsync(runtime.upload('/a', '/dev/A')).toBeRejectedWithError('installing dependencies');
    expect(builder).not.toHaveBeenCalled();

    const options = { requestId: 'cloud-request', localFallback: { recordCloudFailure: jasmine.createSpy('record cloud failure') } };
    await expectAsync(runtime.build('/a', options)).toBeResolvedTo({ state: 'done' });
    expect(builder).toHaveBeenCalledOnceWith('/a', jasmine.objectContaining({ requestId: options.requestId }));
    const failure = new Error('cloud preflight');
    const sourceCurrent = jasmine.createSpy('source current');
    builder.calls.mostRecent().args[1]?.localFallback?.recordCloudFailure?.(failure, sourceCurrent);
    const assertActive = options.localFallback.recordCloudFailure.calls.mostRecent().args[1];
    await expectAsync(assertActive()).toBeResolved();
    project.currentProjectPath = '/b';
    await expectAsync(assertActive()).toBeRejectedWithError(/active Coder project changed/);
    expect(sourceCurrent).toHaveBeenCalledTimes(1);
    project.currentProjectPath = '/a';

    project.getProjectDependencyStatus.and.returnValue('error');
    project.getProjectDependencyBlockMessage.and.returnValue('retry dependencies');
    await expectAsync(runtime.build('/a')).toBeRejectedWithError('retry dependencies');
    expect(builder).toHaveBeenCalledTimes(1);
  });

  it('lets an explicit local compile join the active project preparation without granting cloud fallback', async () => {
    const { injector } = runtime.getSession('/a');
    const builder = spyOn(injector.get(BuilderService), 'build').and.resolveTo({ state: 'done' });
    spyOn(injector.get(NpmService), 'hasPendingCoderDependencyPreparation').and.returnValue(true);
    project.getProjectDependencyStatus.and.returnValue('installing');
    project.getProjectDependencyBlockMessage.and.returnValue('installing dependencies');
    const options = { requestId: 'local-first', localFallback: { recordCloudFailure: jasmine.createSpy('recordCloudFailure') } };

    await expectAsync(runtime.build('/a', options)).toBeResolvedTo({ state: 'done' });
    expect(builder.calls.mostRecent().args[1]).toBe(options);
    await expectAsync(runtime.upload('/a', '/dev/A')).toBeRejectedWithError('installing dependencies');
  });

  it('binds an idle cloud build fallback to the current project after obtaining its dependency session', async () => {
    const session = runtime.getSession('/a');
    session.project.isCloudBuild = () => true;
    project.getProjectDependencyStatus.and.returnValue('idle');
    const dependencySession = spyOn(session.project, 'getProjectDependencySession').and.callThrough();
    const capture = spyOn(project, 'captureCurrentProjectGuard').and.callThrough();
    const builder = spyOn(session.injector.get(BuilderService), 'build').and.resolveTo({ state: 'done' });
    const recordCloudFailure = jasmine.createSpy('record cloud failure');
    await runtime.build('/a', { requestId: 'cloud-request', localFallback: { recordCloudFailure } });

    expect(dependencySession).toHaveBeenCalledOnceWith('/a');
    expect(dependencySession).toHaveBeenCalledBefore(capture);
    builder.calls.mostRecent().args[1]?.localFallback?.recordCloudFailure?.(new Error('cloud failure'), async () => {});
    project.currentProjectPath = '/b';
    await expectAsync(recordCloudFailure.calls.mostRecent().args[1]()).toBeRejectedWithError(/active Coder project changed/);
  });

  it('shows preparation before Coder preflight, rejects reentry, and preserves progress from another owner', async () => {
    const session = runtime.getSession('/a');
    let fail!: (error: Error) => void;
    session.project.syncCurrentBoardConfig = () => new Promise((_resolve, reject) => { fail = reject; });
    const build = runtime.build('/a');
    const notices = TestBed.inject(NoticeService);
    expect(notices.data).toEqual(jasmine.objectContaining({ state: 'doing', preparationId: jasmine.any(String) }));
    await expectAsync(runtime.build('/a')).toBeRejectedWithError(/编译/);
    expect(notices.updateOwned('download', { title: 'Download', state: 'doing' })).toBeTrue();
    fail(new Error('board unavailable'));
    await expectAsync(build).toBeRejectedWithError('board unavailable');
    expect(session.notice.data).toBeNull();
    expect(notices.data.title).toBe('Download');
    expect(session.busy).toBeNull();
  });

  it('keeps the active build stoppable when cloud dependency progress replaces its notice', async () => {
    const session = runtime.getSession('/a');
    const compiler = session.injector.get(CompileService);
    const waiting = spyOn(compiler, 'isWaitingForDependencies').and.returnValue(false);
    const cancel = spyOn(compiler, 'cancel');
    let started!: () => void;
    let finish!: (value: { state: string }) => void;
    const enteredBuild = new Promise<void>(resolve => { started = resolve; });
    spyOn(session.injector.get(BuilderService), 'build').and.callFake(() => {
      started();
      return new Promise(resolve => { finish = resolve; });
    });
    const build = runtime.build('/a');
    await enteredBuild;
    const notices = TestBed.inject(NoticeService);
    const progress = { title: 'Preparing dependencies', state: 'doing' as const };
    session.notice.update(progress);
    expect(notices.data.stop).toBeUndefined();

    waiting.and.returnValue(true);
    const existingStop = jasmine.createSpy('existing stop');
    session.notice.update({ ...progress, stop: existingStop });
    expect(notices.data.stop).toBe(existingStop);
    session.notice.update({ ...progress });
    expect(notices.data.stop).toEqual(jasmine.any(Function));
    const previousStop = notices.data.stop!;
    session.notice.update({ ...progress });
    previousStop();
    expect(cancel).not.toHaveBeenCalled();
    notices.data.stop!();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(existingStop).not.toHaveBeenCalled();

    finish({ state: 'done' });
    await build;
  });

  it('restores an actionable dependency failure and its retry when returning to a project', () => {
    project.getProjectDependencyBlockMessage.and.returnValue('retry dependencies');
    const a = runtime.getSession('/a'); runtime.getSession('/b');
    const retry = jasmine.createSpy('retry');
    const shown: any[] = [];
    TestBed.inject(NoticeService).stateSubject.subscribe(value => shown.push(value));
    a.notice.update({ title: 'Dependencies failed', state: 'error', onRetry: retry });
    project.currentProjectPath = '/b'; project.currentProjectPath$.next('/b');
    project.currentProjectPath = '/a'; project.currentProjectPath$.next('/a');
    expect(shown.at(-1)?.title).toBe('Dependencies failed');
    shown.at(-1).onRetry();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('does not replay an already presented failure when Coder dependency blocking is disabled', () => {
    const a = runtime.getSession('/a'); runtime.getSession('/b');
    const shown: any[] = [];
    TestBed.inject(NoticeService).stateSubject.subscribe(value => shown.push(value));
    a.notice.update({ title: 'Dependencies failed', state: 'error', onRetry: () => {} });
    project.currentProjectPath = '/b'; project.currentProjectPath$.next('/b');
    project.currentProjectPath = '/a'; project.currentProjectPath$.next('/a');
    expect(shown.at(-1)).toBeNull();
  });

  it('records command and RPC failures in the owning project without leaking across tabs', async () => {
    (CmdService.prototype.run as jasmine.Spy).and.callThrough();
    (CmdService.prototype.spawn as jasmine.Spy).and.callThrough();
    const callbacks = new Map<string, (data: any) => void>();
    window['cmd'] = {
      onData: (id: string, callback: (data: any) => void) => {
        callbacks.set(id, callback); return () => callbacks.delete(id);
      },
      run: async () => ({ success: true }),
    };
    const a = runtime.getSession('/a'); const b = runtime.getSession('/b');
    const visible = TestBed.inject(LogService);
    a.injector.get(CmdService).run('npm install', '/a', false).subscribe();
    const [id, callback] = [...callbacks.entries()][0];
    callback({ type: 'stderr', data: 'dependency install failed', streamId: id });
    // Finish A after switching to B: the failure must remain attached to A.
    project.currentProjectPath = '/b'; project.currentProjectPath$.next('/b');
    callback({ type: 'close', code: 1, streamId: id });
    a.notice.update({ title: 'Library preparation failed', detail: 'Unknown aily Coder Agent method: coder.library.materialize', state: 'error' });
    expect((await visible.readPage()).entries).toEqual([]);
    expect(b.log.list).toEqual([]);
    project.currentProjectPath = '/a'; project.currentProjectPath$.next('/a');
    const entries = (await visible.readPage()).entries;
    expect(entries.map(entry => entry.detail)).toEqual([
      'npm install', 'npm install\ndependency install failed',
      'Unknown aily Coder Agent method: coder.library.materialize',
    ]);
    project.currentProjectPath = ''; project.currentProjectPath$.next('');
    expect((await visible.readPage()).entries).toEqual([]);
  });

  it('starts both real compile pipelines before either finishes and cancels only the addressed process', async () => {
    const a = runtime.build('/a').catch(error => error);
    const b = runtime.build('/b');
    await tick();
    expect(commands.length).toBe(2);
    expect(commands[0].command).toContain('/a/.temp/compile-request-');
    expect(commands[1].command).toContain('/b/.temp/compile-request-');
    expect(commands.map(command => command.projectSessionId)).toEqual(['opening:/a', 'opening:/b']);
    commands.forEach(started);
    project.currentProjectPath = '/b'; project.currentProjectPath$.next('/b');
    runtime.cancel('/a', 'build');
    await a;
    expect(killed).toEqual([commands[0].id]);
    expect(runtime.getState('/b').build).toBe('doing');
    finish(commands[1]);
    expect((await b).state).toBe('done');
    expect(commands.length).toBe(2);
    expect(runtime.getState('/a').build).toBe('warn');
    expect(runtime.getState('/b').build).toBe('done');
  });

  it('asks for a board before resolving a port or starting an upload session', async () => {
    project.ensureCoderBoardSelected.and.resolveTo(false);
    const resolve = spyOn(runtime, 'resolvePort');
    expect(await runtime.upload('/a')).toEqual({ state: 'warn',
      text: '请先选择开发板，再编译或上传 Arduino 工程。', buildOutcome: 'not-started' });
    expect(resolve).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
    expect(runtime.getState('/a').upload).toBe('default');
  });

  describe('upload target selection', () => {
    const probe = { name: 'CMSIS-DAP', type: 'debugger', probeVidPid: '0D28:0204', probeSerial: 'probe-first' };
    const second = { ...probe, probeSerial: 'probe-second' };
    const live = (serial: string | null) => ({ index: 0, vidPid: '0d28:0204', serial });
    let list: jasmine.Spy;
    let ports: jasmine.Spy;
    function select(info: typeof probe, target = serial) {
      target.currentPort = info.name;
      target.currentPortInfo = { ...info };
    }
    function intercept(path: string) {
      const session = runtime.getSession(path);
      const get = session.injector.get.bind(session.injector);
      const upload = jasmine.createSpy('upload').and.resolveTo({ state: 'done' });
      spyOn(session.injector, 'get').and.callFake(((token: any, ...args: any[]) => token === UploaderService
        ? { requiresLocalPort: () => true, upload } : get(token, ...args)) as any);
      return upload;
    }

    beforeEach(() => {
      select(probe);
      list = spyOn(TestBed.inject(ProbeRsService), 'listProbes').and.resolveTo({
        success: true, probes: [live(probe.probeSerial), live(second.probeSerial)],
      });
      ports = spyOn(serial, 'getSerialPorts').and.resolveTo([{ name: 'COM15', type: 'serial' }]);
    });

    it('preserves the probe with and without an explicit name and does not rank it as a serial port', async () => {
      const upload = intercept('/a');
      for (const port of [undefined, probe.name]) {
        await runtime.upload('/a', port);
        expect(runtime.getSession('/a').serial.currentPortInfo).toEqual(probe);
        expect(serial.currentPortInfo).toEqual(probe);
      }
      expect(upload).toHaveBeenCalledTimes(2);
      expect(ports).not.toHaveBeenCalled();
      expect((await runtime.resolvePort('/a')).selection.selected?.name).toBe('COM15');
      expect(serial.currentPortInfo).toEqual(probe);
    });

    it('still honors explicit serial requests, automatic serial choice and retry identity checks', async () => {
      const upload = intercept('/a');
      await runtime.upload('/a', 'COM15');
      expect(serial.currentPort).toBe('COM15');
      serial.currentPort = null;
      serial.currentPortInfo = null;
      await runtime.upload('/a');
      expect(serial.currentPortInfo).toEqual({ name: 'COM15', type: 'serial' });
      await expectAsync(runtime.upload('/a', 'COM15', undefined, { name: 'COM15', serialNumber: 'previous' }))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'SERIAL_RETRY_DEVICE_CHANGED' }));
      expect(upload).toHaveBeenCalledTimes(2);
      expect(list).not.toHaveBeenCalled();
    });

    it('keeps the selected BLE and network upload metadata out of serial and probe discovery', async () => {
      const upload = intercept('/a');
      for (const type of ['ble', 'network-ota']) {
        const target = { name: 'device-id', type, extra: { deviceId: 'device-id', target: { host: 'example.test' } } };
        serial.currentPort = target.name;
        serial.currentPortInfo = target;
        await runtime.upload('/a');
        expect(runtime.getSession('/a').serial.currentPortInfo).toEqual(target);
      }
      expect(upload).toHaveBeenCalledTimes(2);
      expect(ports).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    });

    it('refuses missing, replaced, duplicate or unreadable probes without choosing the only serial port', async () => {
      const upload = intercept('/a');
      for (const probes of [[], [live(second.probeSerial)], [live(probe.probeSerial), live(probe.probeSerial)]]) {
        list.and.resolveTo({ success: true, probes });
        await expectAsync(runtime.upload('/a')).toBeRejectedWith(jasmine.objectContaining({
          code: 'UPLOAD_PROBE_UNAVAILABLE', uploadStarted: false, uploadOutcome: 'not-started',
        }));
      }
      list.and.rejectWith(new Error('probe list failed'));
      await expectAsync(runtime.upload('/a', probe.name)).toBeRejectedWith(jasmine.objectContaining({ code: 'UPLOAD_PROBE_UNAVAILABLE' }));
      expect(upload).not.toHaveBeenCalled();
      expect(ports).not.toHaveBeenCalled();
      expect(serial.currentPortInfo).toEqual(probe);
    });

    it('only accepts an unnumbered probe when the USB selector uniquely identifies it', async () => {
      const upload = intercept('/a');
      select({ ...probe, probeSerial: '' });
      for (const probes of [[live(null), live('other')], [live('other')]]) {
        list.and.resolveTo({ success: true, probes });
        await expectAsync(runtime.upload('/a')).toBeRejectedWith(jasmine.objectContaining({ code: 'UPLOAD_PROBE_UNAVAILABLE' }));
      }
      list.and.resolveTo({ success: true, probes: [live(null)] });
      await runtime.upload('/a');
      expect(upload).toHaveBeenCalledTimes(1);
    });

    it('rejects a same-name switch during preparation and at final dispatch', async () => {
      const upload = intercept('/a');
      const pending = runtime.upload('/a');
      select(second);
      await expectAsync(pending).toBeRejectedWith(jasmine.objectContaining({ uploadStarted: false }));
      expect(upload).not.toHaveBeenCalled();
      select(probe);
      upload.and.callFake(async (_path, _port, _firmware, check) => { select(second); check(); });
      await expectAsync(runtime.upload('/a')).toBeRejectedWith(jasmine.objectContaining({ uploadStarted: false }));
      expect(serial.currentPortInfo).toEqual(second);
    });

    it('does not follow a session changed by a concurrent port listing even if the menu switches back', async () => {
      intercept('/a').and.callFake(async (_path, _port, _firmware, check) => {
        select(second);
        await runtime.resolvePort('/a');
        select(probe);
        check();
      });
      await expectAsync(runtime.upload('/a')).toBeRejectedWith(jasmine.objectContaining({
        code: 'PROJECT_UPLOAD_CONTEXT_CHANGED', uploadStarted: false,
      }));
    });

    it('locks by full probe identity across projects and releases the lock after a failed attempt', async () => {
      let fail!: (error: Error) => void;
      intercept('/a').and.returnValue(new Promise((_, reject) => { fail = reject; }));
      const b = intercept('/b');
      const background = runtime.getSession('/b').serial;
      const a = runtime.upload('/a').catch(error => error);
      await tick();
      select({ ...probe, name: 'other label', probeVidPid: '0d28:0204' }, background);
      await expectAsync(runtime.upload('/b')).toBeRejectedWithError(/设备正在被其他工程/);
      select(second, background);
      await runtime.upload('/b');
      fail(new Error('failed'));
      await a;
      select(probe, background);
      await runtime.upload('/b');
      expect(b).toHaveBeenCalledTimes(2);
      expect(serial.currentPortInfo).toEqual(probe);
    });
  });

  it('holds a foreground upload to its original activation through the final dispatch check', async () => {
    const session = runtime.getSession('/a');
    const get = session.injector.get.bind(session.injector);
    const flash = jasmine.createSpy('flash');
    spyOn(session.injector, 'get').and.callFake(((token: any, ...args: any[]) => token === UploaderService ? {
      requiresLocalPort: () => true,
      upload: async (_path, _port, _firmware, current) => {
        project.currentProjectPath = '/b'; project.currentProjectPath$.next('/b');
        project.currentProjectPath = '/a'; project.currentProjectPath$.next('/a');
        if (current()) flash();
      },
    } : get(token, ...args)) as any);
    await expectAsync(runtime.upload('/a', '/dev/A')).toBeRejectedWith(jasmine.objectContaining({
      code: 'PROJECT_UPLOAD_CONTEXT_CHANGED', uploadStarted: false, uploadOutcome: 'not-started',
    }));
    expect(flash).not.toHaveBeenCalled();
    expect(session.busy).toBeNull();
  });

  it('lets separate devices upload concurrently, rejects a shared port, and releases the lease after failure', async () => {
    const pending: Record<string, { resolve: (value: any) => void; reject: (value: any) => void }> = {};
    for (const path of ['/a', '/b']) {
      const session = runtime.getSession(path);
      const get = session.injector.get.bind(session.injector);
      spyOn(session.injector, 'get').and.callFake(((token: any, ...args: any[]) => token === UploaderService ? {
        requiresLocalPort: () => true,
        upload: () => new Promise((resolve, reject) => { pending[path] = { resolve, reject }; }),
      } : get(token, ...args)) as any);
    }
    const a = runtime.upload('/a', '/dev/A'); await tick();
    await expectAsync(runtime.upload('/b', '/dev/A')).toBeRejectedWithError(/设备正在被其他工程/);
    const b = runtime.upload('/b', '/dev/B').catch(error => error); await tick();
    expect(Object.keys(pending)).toEqual(['/a', '/b']);
    pending['/b'].reject(new Error('upload failed')); await b;
    expect(runtime.getState('/a').upload).toBe('doing');
    const retry = runtime.upload('/b', '/dev/B'); await tick();
    pending['/b'].resolve({ state: 'done' }); await retry;
    pending['/a'].resolve({ state: 'done' }); await a;
    expect(runtime.getState('/a').upload).toBe('done');
    expect(runtime.getState('/b').upload).toBe('done');
  });

  it('restores each project device selection and notification on activation', () => {
    const a = runtime.getSession('/a'); const b = runtime.getSession('/b');
    serial.currentPort = '/dev/A'; serial.currentPortInfo = { name: '/dev/A', type: 'serial' };
    b.serial.currentPort = '/dev/B'; b.serial.currentPortInfo = { name: '/dev/B', type: 'serial' };
    a.notice.update({ title: 'A build', text: 'A progress', state: 'doing', progress: 20 });
    b.notice.update({ title: 'B upload', text: 'B progress', state: 'doing', progress: 60 });
    const shown: any[] = []; TestBed.inject(NoticeService).stateSubject.subscribe(value => shown.push(value));
    project.currentProjectPath = '/b'; project.currentProjectPath$.next('/b');
    expect(serial.currentPort).toBe('/dev/B'); expect(shown.at(-1).title).toBe('B upload');
    project.currentProjectPath = '/a'; project.currentProjectPath$.next('/a');
    expect(serial.currentPort).toBe('/dev/A'); expect(shown.at(-1).title).toBe('A build');
  });

  it('shows each completed build once across project switches, including a background completion', () => {
    const a = runtime.getSession('/a'); const b = runtime.getSession('/b');
    const shown: any[] = [];
    TestBed.inject(NoticeService).stateSubject.subscribe(value => shown.push(value));

    a.notice.update({ title: 'A completed', state: 'done', setTimeout: 600000 });
    b.notice.update({ title: 'B completed', state: 'done', setTimeout: 600000 });
    expect(shown.filter(value => value?.title === 'A completed').length).toBe(1);
    expect(shown.filter(value => value?.title === 'B completed').length).toBe(0);

    project.currentProjectPath = '/b'; project.currentProjectPath$.next('/b');
    expect(shown.at(-1)?.title).toBe('B completed');
    project.currentProjectPath = '/a'; project.currentProjectPath$.next('/a');
    expect(shown.at(-1)).toBeNull();
    project.currentProjectPath = '/b'; project.currentProjectPath$.next('/b');
    expect(shown.at(-1)).toBeNull();
    expect(shown.filter(value => value?.title === 'A completed').length).toBe(1);
    expect(shown.filter(value => value?.title === 'B completed').length).toBe(1);

    b.notice.update({ title: 'B rebuilt', state: 'done', setTimeout: 600000 });
    expect(shown.at(-1)?.title).toBe('B rebuilt');
  });

  it('restores a running build after switching away and shows its completion once', () => {
    const a = runtime.getSession('/a'); runtime.getSession('/b');
    const shown: any[] = [];
    TestBed.inject(NoticeService).stateSubject.subscribe(value => shown.push(value));
    a.notice.update({ title: 'A building', state: 'doing', progress: 35 });
    project.currentProjectPath = '/b'; project.currentProjectPath$.next('/b');
    project.currentProjectPath = '/a'; project.currentProjectPath$.next('/a');
    expect(shown.at(-1)?.title).toBe('A building');
    a.notice.update({ title: 'A completed', state: 'done' });
    expect(shown.at(-1)?.title).toBe('A completed');
    project.currentProjectPath = '/b'; project.currentProjectPath$.next('/b');
    project.currentProjectPath = '/a'; project.currentProjectPath$.next('/a');
    expect(shown.at(-1)).toBeNull();
    expect(shown.filter(value => value?.title === 'A completed').length).toBe(1);
  });
});
