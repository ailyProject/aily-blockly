import { localCompileDiagnostic, localCompileErrorEvents } from '../../../../../tests/fixtures/local-compile-error-events';
import { CoderBuildInfoService } from './coder-build-info.service';
import { CompileService } from './compile.service';
import { recordCompileNotices } from '../../../../../tests/fixtures/compile-notice-probe';
import { NpmService } from '../dependencies/public-api';
import { CmdService } from '@core/platform/public-api';
import { of, Subject } from 'rxjs';
import { canOfferLocalBuildFallback, CLOUD_BUILD_LOCAL_REQUESTED } from '../../../utils/cloud-build-progress.utils';
import { ProjectBuildReceipts } from '../../integrations/automation/project-build-receipts';

describe('Coder build metadata', () => {
  const root = '/projects/coder';
  let files: Map<string, string>;
  let originalFs: any;
  let originalPath: any;
  let originalBuilder: any;
  let originalCmd: any;
  let electron: any;
  let project: any;
  let metadata: CoderBuildInfoService;
  const packagePath = `${root}/package.json`;
  const readManifest = () => JSON.parse(files.get(packagePath)!);
  const writeManifest = (value: any) => files.set(packagePath, JSON.stringify(value));

  beforeEach(() => {
    originalFs = window['fs'];
    originalPath = window['path'];
    originalBuilder = window['builder'];
    originalCmd = window['cmd'];
    files = new Map([
      [packagePath, JSON.stringify({
        type: 'coder', entry: 'src/main.cpp', dependencies: { '@aily-project/board-test': '1.0.0' },
      })],
      [`${root}/sketch/src/main.cpp`, '#include "helper.h"\nvoid setup() {}'],
      [`${root}/sketch/src/helper.h`, '#define VALUE 1'],
      [`${root}/sketch/libraries/Local/src/local.cpp`, 'int local = 1;'],
    ]);
    const exists = (path: string) => files.has(path) || [...files.keys()].some(key => key.startsWith(`${path}/`));
    window['fs'] = {
      readFileSync: (path: string) => {
        if (!files.has(path)) throw new Error(`Missing file: ${path}`);
        return files.get(path);
      },
      writeFileSync: (path: string, content: string) => files.set(path, content),
      mkdirSync() {}, renameSync: (from: string, to: string) => { files.set(to, files.get(from)!); files.delete(from); },
      readFileAsBase64: (path: string) => btoa(files.get(path)!),
      existsSync: exists,
      readDirSync: (path: string) => {
        const names = new Set([...files.keys()].filter(key => key.startsWith(`${path}/`))
          .map(key => key.slice(path.length + 1).split('/')[0]));
        return [...names].map(name => ({
          name, _isFile: files.has(`${path}/${name}`), _isDirectory: !files.has(`${path}/${name}`),
        }));
      },
    };
    window['path'] = {
      join: (...parts: string[]) => parts.join('/'),
      isExists: exists,
      getAilyBuilderPath: () => '/builder',
      getAppDataPath: () => '/app-data',
      getAilyChildPath: () => '/child',
    };
    electron = {
      pathJoin: (...segments: string[]) => segments.filter(Boolean).join('/'),
      calculateHash: async (content: string) => {
        const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
        return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
      },
    };
    project = { requireBoardBuildAccess: async () => {}, captureCurrentProjectGuard: () => () => true, beginBuildBackendOperation: () => ({ release() {} }), currentProjectPath: root, isAilyCodeProject: () => true,
      getProjectDependencySession: (projectPath: string) => ({ projectPath, projectSessionId: 'coder-opening', signal: new AbortController().signal }),
      getProjectDependencyStatus: () => 'ready',
      ensureCustomPartitionFile: async (_path: string, assertCurrent: () => void) => { assertCurrent(); return null; },
      getProjectDependencyBlockMessage: () => undefined,
      getProjectPlatformDependencyFailure: () => undefined,
      ensureCoderBoardSelected: jasmine.createSpy('selectBoard').and.resolveTo(true) };
    metadata = new CoderBuildInfoService(electron);
    window['builder'] = { captureBuildSource: jasmine.createSpy('captureBuildSource').and.returnValue({ digest: 'captured' }),
      patchBuildMetadata: (projectPath: string, patch: any) => {
      const target = `${projectPath}/package.json`;
      const manifest = { ...JSON.parse(files.get(target)!), ...patch };
      files.set(target, JSON.stringify(manifest)); return manifest;
    } };
  });

  afterEach(() => {
    window['fs'] = originalFs;
    window['path'] = originalPath;
    window['builder'] = originalBuilder;
    window['cmd'] = originalCmd;
  });

  it('persists a content hash covering headers, local libraries and build configuration', async () => {
    let previous = await metadata.updateCodeHash(root);
    for (const path of [`${root}/sketch/src/helper.h`, `${root}/sketch/libraries/Local/src/local.cpp`]) {
      files.set(path, `${files.get(path)}\n// changed`);
      const next = await metadata.updateCodeHash(root);
      expect(next).not.toBe(previous);
      expect(readManifest().codeHash).toBe(next);
      previous = next;
    }
    writeManifest({ ...readManifest(), projectConfig: { CPUFreq: '240' } });
    expect(await metadata.updateCodeHash(root)).not.toBe(previous);
  });

  it('hashes native Arduino tabs and recursive sources without hashing its own metadata or caches', async () => {
    writeManifest({ ...readManifest(), arduinoSketch: true, entry: 'Blink.ino' });
    files.set(`${root}/Blink.ino`, 'void setup() {}');
    files.set(`${root}/Configuration.h`, '#define USER_SETTING 1');
    files.set(`${root}/src/core.cpp`, 'void loop() {}');
    const first = await metadata.updateCodeHash(root);
    files.set(`${root}/sketch/preprocess.json`, 'generated');
    files.set(`${root}/sketch/build-config.json`, 'generated');
    files.set(`${root}/package-lock.json`, 'npm metadata');
    files.set(`${root}/.log/compile/latest.log`, 'build output');
    files.set(`${root}/.workspace-history/snapshot.ino`, 'editor history');
    expect(await metadata.updateCodeHash(root)).toBe(first);
    files.set(`${root}/src/core.cpp`, 'void loop() { delay(1); }');
    expect(await metadata.updateCodeHash(root)).not.toBe(first);
  });

  it('ignores generated caches and cloud metadata and normalizes manifest key order', async () => {
    const hash = await metadata.updateCodeHash(root);
    for (const path of ['sketch/build-config.json', 'sketch/preprocess.json', 'sketch/library-cache.json',
      'sketch/upload-config.json', 'sketch/target-compile.json', 'sketch/compile-preprocess-abcd.json', 'sketch/.DS_Store',
      'sketch/src/.DS_Store', '.aily/build/main.bin', 'sketch/.build/cache']) files.set(`${root}/${path}`, 'output');
    const manifest = readManifest();
    writeManifest({ dependencies: manifest.dependencies, entry: manifest.entry, type: manifest.type,
      cloudId: '123', nickname: 'Renamed', buildInfo: { lastBuildTime: 'changed' } });
    expect(await metadata.updateCodeHash(root)).toBe(hash);
  });

  it('ignores retired platform metadata while still hashing board dependency changes', async () => {
    const hash = await metadata.updateCodeHash(root);
    writeManifest({ ...readManifest(), platform: '@aily-project/platform-unused', platformVersion: '9.0.0' });
    expect(await metadata.updateCodeHash(root)).toBe(hash);
    writeManifest({ ...readManifest(), dependencies: { '@aily-project/board-test': '2.0.0' } });
    expect(await metadata.updateCodeHash(root)).not.toBe(hash);
  });

  it('hashes legacy custom partitions at their build destination before preprocessing copies them', async () => {
    writeManifest({ ...readManifest(), projectConfig: { PartitionScheme: 'custom' } });
    files.set(`${root}/partitions.csv`, 'partition contents');
    const hash = await metadata.updateCodeHash(root);
    files.set(`${root}/sketch/src/partitions.csv`, 'partition contents');
    expect(await metadata.updateCodeHash(root)).toBe(hash);
    files.set(`${root}/sketch/src/partitions.csv`, 'updated partition');
    expect(await metadata.updateCodeHash(root)).not.toBe(hash);
  });

  it('hashes the selected board custom partition fallback and preserves project overrides', async () => {
    writeManifest({ ...readManifest(), projectConfig: { PartitionScheme: 'custom' } });
    const boardCsv = `${root}/node_modules/@aily-project/board-test/partitions.csv`;
    files.set(boardCsv, 'board partitions');
    const before = await metadata.updateCodeHash(root);
    files.set(`${root}/sketch/src/partitions.csv`, 'board partitions');
    expect(await metadata.updateCodeHash(root)).toBe(before);
    files.set(boardCsv, 'new board default');
    expect(await metadata.updateCodeHash(root)).toBe(before);
    files.set(`${root}/sketch/src/partitions.csv`, 'user partitions');
    expect(await metadata.updateCodeHash(root)).not.toBe(before);
  });

  function createCompiler(command: (call: number, service: CompileService) => number) {
    files.set(`${root}/node_modules/@aily-project/board-test/package.json`, '{"name":"@aily-project/board-test","version":"1.0.0"}');
    files.set(`${root}/node_modules/@aily-project/board-test/board.json`, '{"name":"test"}');
    const service = new CompileService(
      project, {} as any, { createDirectory: async () => {} } as any, electron,
      { startBuild: () => true, finishBuild: () => {}, updateNotice: () => {} } as any,
      { za7: '/7z' } as any, { getCompileBackend: () => 'local', getCompileSettingsKey: () => 'local', data: {}, isCoderProduct: () => true } as any,
      { warning: () => {}, error: () => {} } as any,
      { triggerAfterSuccessfulCompile: () => {} } as any,
      { update: () => {} } as any,
      { instant: (key: string) => key } as any, metadata,
      { assertCoderDependenciesReady: jasmine.createSpy('preflight').and.resolveTo(),
        ensureLocalCompilerDependencies: jasmine.createSpy('compilerIntegrity').and.resolveTo(),
        prepareCoderBuildDependencies: jasmine.createSpy('prepareCoderBuildDependencies').and.resolveTo() } as any,
      { record: jasmine.createSpy('record') } as any,
    );
    let calls = 0;
    spyOn<any>(service, 'runOneShotCommand').and.callFake(async () => ({
      exitCode: command(++calls, service), combined: 'compiler output', stdout: '', stderr: '', signal: null,
    }));
    // Project log I/O is outside the build metadata contract.
    spyOn<any>(service, 'publishBuildLog');
    spyOn<any>(service, 'handleFailNotice');
    return service;
  }



  for (const scenario of [
    { name: 'stdout-typed-error', stream: 'stdout', newline: true, ending: 'typed-error', noWarning: true },
    { name: 'stderr-tail-typed-error', stream: 'stderr', newline: false, ending: 'typed-error' },
    { name: 'captured-native-error', stream: 'stderr', newline: true, ending: 'close', native: true },
    { name: 'silent-stderr-close', stream: 'stderr', newline: true, ending: 'close', silent: true },
    { name: 'stderr-close', stream: 'stderr', newline: true, ending: 'close' },
    { name: 'stderr-tail-close', stream: 'stderr', newline: false, ending: 'close' },
    { name: 'stdout-close-fallback', stream: 'stdout', newline: true, ending: 'close' },
    { name: 'request-log-full-raw', stream: 'stderr', newline: false, ending: 'close', requestLog: true },
    { name: 'stderr-tail-observable-error', stream: 'stderr', newline: false, ending: 'observable-error' },
  ]) it('local Coder diagnostic appears once: ' + scenario.name, async () => {
    const compiler: any = createCompiler(() => 1), entries: any[] = [], notices: any[] = [];
    const logService = { update: (entry: any) => entries.push(entry) };
    const noticeService = recordCompileNotices(logService, notices);
    compiler.logService = logService; compiler.application.updateNotice = (notice: any) => noticeService.update(notice);
    let listener: any, rejectRun!: (reason: unknown) => void;
    window['cmd'] = { onData: (_id: string, callback: any) => { listener = callback; return () => { listener = undefined; }; },
      run: () => new Promise((_resolve, reject) => { rejectRun = reject; }) };
    const cmd = new CmdService(logService as any), spawn = cmd.spawn.bind(cmd);
    spyOn(cmd, 'spawn').and.callFake((command, args, options, silent) => spawn(command, args, options, scenario.silent || silent));
    compiler.cmdService = cmd;
    compiler.runOneShotCommand.and.callThrough(); compiler.publishBuildLog.and.callThrough(); compiler.handleFailNotice.and.callThrough();
    window['fs'].appendFileSync = (file: string, content: string) => files.set(file, (files.get(file) || '') + content);
    if (scenario.requestLog) window['fs'].lstatSync = () => ({ _isSymbolicLink: false });
    const normal = scenario.native ? 'Starting compilation of' : 'LOCAL_CODER_NORMAL_' + scenario.name;
    const warning = 'warning: LOCAL_CODER_WARNING_' + scenario.name;
    const diagnostic = scenario.native ? localCompileDiagnostic : '[ERROR] source.cpp:4:3: LOCAL_CODER_DIAGNOSTIC_' + scenario.name;
    const transport = 'LOCAL_CODER_TRANSPORT_' + scenario.name;
    const pending = compiler.runCompileFromDisk({ requestId: 'owned-request-log' });
    for (let n = 0; n < 100 && !compiler.cmdService.spawn.calls.count(); n++) await new Promise(resolve => setTimeout(resolve, 1));
    expect(compiler.cmdService.spawn).toHaveBeenCalledTimes(1);
    expect(compiler.cmdService.spawn.calls.first().args[2]).toEqual(jasmine.objectContaining({
      projectPath: root, projectSessionId: 'coder-opening',
    }));
    if (scenario.native) localCompileErrorEvents.forEach(event => listener({ ...event }));
    else {
    if (scenario.requestLog) listener({ type: 'stdout', data: '\n  RAW_MARGIN_PRESERVED  \r\n' });
    listener({ type: 'stdout', data: normal + '\n' });
    if (!scenario.noWarning) listener({ type: 'stderr', data: warning + '\n' });
    listener({ type: scenario.stream, data: diagnostic + (scenario.newline ? '\n' : '') });
    }
    if (scenario.ending === 'observable-error') rejectRun(new Error(transport));
    else if (scenario.ending === 'typed-error') listener({ type: 'error', error: transport });
    else listener({ type: 'close', code: 1 });
    const outcome = await pending;
    expect(outcome.success).toBeFalse();
    if (scenario.requestLog) {
      expect(outcome.result.buildLog).toEqual(jasmine.objectContaining({
        version: 1, requestId: 'owned-request-log', project: root, complete: true,
      }));
      const captured = files.get(outcome.result.buildLog.path)!;
      expect(captured).toContain('\n  RAW_MARGIN_PRESERVED  \r\n');
      expect(captured).toContain(normal + '\n');
      expect(captured).toContain(warning + '\n');
      expect(captured).toContain(diagnostic);
    }
    const count = (marker: string) => entries.reduce((n, entry) => n + String(entry.detail || '').split(marker).length - 1, 0);
    console.log('LOCAL_LOG_REPRO ' + JSON.stringify({ editor: 'Coder', scenario: scenario.name,
      normal: count(normal), warning: count(warning), diagnostic: count(diagnostic),
      errorEntries: entries.filter(entry => entry.state === 'error').length,
      finalNoticeHasDiagnostic: notices.filter(notice => notice.state === 'error').at(-1)?.detail?.includes(diagnostic) || false }));
    expect(count(normal)).withContext('normal stdout replayed after local failure').toBe(1);
    if (!scenario.native && !scenario.noWarning) expect(count(warning)).withContext('warning missing or replayed after local failure').toBe(1);
    expect(count(diagnostic)).withContext('diagnostic missing or replayed after local failure').toBe(1);
    expect(notices.filter(notice => notice.state === 'error').at(-1)?.detail).toContain(diagnostic);
    if (scenario.ending === 'typed-error') expect(notices.filter(notice => notice.state === 'error').at(-1)?.detail).toContain(transport);
  });

  for (const stage of ['preflight', 'cloud-execution', 'local-error', 'cancel-preparation']) it(`retries a failed cloud Coder task only after clicking: ${stage}`, async () => {
    const compiler: any = createCompiler(() => stage === 'local-error' ? 1 : 0);
    let local = false, owners = 0;
    project.beginBuildBackendOperation = () => {
      owners++;
      return { useLocal() { local = true; }, release() { if (--owners === 0) local = false; } };
    };
    project.isCloudBuild = () => !local;
    project.getCloudBoardProfile = async () => ({ boardModule: '@aily-project/board-test', capabilities: { compile: true } });
    Object.assign(compiler.configService, { getCompileBackend: () => 'cloud', getCompileSettingsKey: () => 'cloud', getCloudBuildSettings: () => ({}) });
    compiler.application.currentProcessState = 'IDLE';
    compiler.application.startBuild = () => { compiler.application.currentProcessState = 'BUILDING'; return true; };
    compiler.application.finishBuild = (ok: boolean) => { compiler.application.currentProcessState = ok ? 'IDLE' : 'ERROR'; };
    const fault = stage === 'cloud-execution'
      ? Object.assign(new Error('This CI resource generator requires a supported exact SDK and citool version.'), { code: 'CI_RESOURCE_UNSUPPORTED' })
      : Object.assign(new Error('Board no longer supports cloud builds'), { code: 'CLOUD_BOARD_UNSUPPORTED' });
    Object.assign(compiler.npmService, { ensureCloudLibrarySources: async () => {}, prepareCompileBackend: async () => {
      if (!local && stage !== 'cloud-execution') throw fault;
    }, prepareLocalCompileBackend: jasmine.createSpy('localDeps').and.callFake(async () => {
      expect(local).toBeTrue(); expect(owners).toBe(1);
      if (stage === 'cancel-preparation') { compiler.cancel(); throw new Error('cancelled'); }
    }) });
    spyOn(compiler, 'runCloudCompile').and.rejectWith(fault);
    const result = await compiler.runCompileFromDisk();
    expect(result.success).toBeFalse();
    expect(result.result).toEqual(jasmine.objectContaining({
      code: fault.code, text: 'PROJECT.CLOUD_TARGET_UNAVAILABLE', fullStdErr: fault.message,
    }));
    expect(compiler.runCloudCompile).toHaveBeenCalledTimes(stage === 'cloud-execution' ? 1 : 0);
    expect(compiler.runOneShotCommand).not.toHaveBeenCalled();
    expect(compiler.npmService.prepareLocalCompileBackend).not.toHaveBeenCalled();
    const [, , summary, detail, retry] = compiler.handleFailNotice.calls.mostRecent().args;
    expect(summary).toBe('PROJECT.CLOUD_TARGET_UNAVAILABLE');
    expect(detail).toBe(fault.message);
    expect(retry).toEqual(jasmine.any(Function)); expect(owners).toBe(0);
    const pending = retry(); await retry(); await pending;
    expect(compiler.npmService.prepareLocalCompileBackend).toHaveBeenCalledTimes(1);
    expect(compiler.runOneShotCommand.calls.count()).toBe(stage === 'cancel-preparation' ? 0 : 1);
    expect(readManifest().buildInfo.lastBuildStatus).toBe(stage === 'cancel-preparation' ? 'cancelled' : stage === 'local-error' ? 'failed' : 'success');
    expect(JSON.parse(files.get(`${root}/.log/compile/latest-result.json`)!)).toEqual(jasmine.objectContaining({
      success: stage !== 'local-error' && stage !== 'cancel-preparation', source: 'manual',
    }));
    expect(local).toBeFalse(); expect(owners).toBe(0);
    expect(compiler.configService.getCompileBackend()).toBe('cloud');
    if (stage === 'local-error') expect(compiler.handleFailNotice.calls.mostRecent().args[4]).toBeUndefined();
  });

  it('checks the local Coder firmware under cloud preference without contacting the cloud target', async () => {
    const compiler: any = createCompiler(() => 0);
    project.isCloudBuild = () => true;
    Object.assign(compiler.configService, { getCompileBackend: () => 'cloud', getCompileSettingsKey: () => 'cloud' });
    const verify = window['builder'].canReuseCoderUpload = jasmine.createSpy('localReceipt').and.resolveTo(true);
    expect(await compiler.canReuseLocalCoderBuildForUpload(root, () => false)).toBeTrue();
    expect(verify).toHaveBeenCalledOnceWith({ currentProjectPath: root, boardModule: '@aily-project/board-test', appDataPath: '/app-data' });
    expect(compiler.npmService.assertCoderDependenciesReady).not.toHaveBeenCalled();
    verify.and.resolveTo(false);
    expect(await compiler.canReuseLocalCoderBuildForUpload(root, () => false)).toBeFalse();
  });

  it('checks a cached Coder cloud firmware against current disk inputs under local preference', async () => {
    const compiler: any = createCompiler(() => 0);
    project.isCloudBuild = () => false;
    const originalCloud = window['cloudBuild'];
    const reusable = jasmine.createSpy('cloudReceipt').and.resolveTo(true);
    window['cloudBuild'] = { reusable };
    try {
      expect(await compiler.canReuseCloudBuildForUpload(root)).toBeTrue();
      expect(reusable).toHaveBeenCalledOnceWith({ config: jasmine.objectContaining({
        currentProjectPath: root, code: files.get(root + '/sketch/src/main.cpp'), sourceCapture: { digest: 'captured' },
      }), forUpload: true });
      expect(compiler.npmService.assertCoderDependenciesReady).not.toHaveBeenCalled();
      reusable.and.callFake(async () => { project.currentProjectPath = '/elsewhere'; return true; });
      expect(await compiler.canReuseCloudBuildForUpload(root)).toBeFalse();
    } finally {
      window['cloudBuild'] = originalCloud;
    }
  });

  function createSwitchingCompiler(exitCode = 0) {
    files.set(`${root}/node_modules/@aily-project/board-test/package.json`, '{"name":"@aily-project/board-test","version":"1.0.0"}');
    files.set(`${root}/node_modules/@aily-project/board-test/board.json`, '{"name":"test"}');
    const compiler: any = createCompiler(() => exitCode);
    const operation = { local: false, useLocal() { this.local = true; }, useCloud() { this.local = false; }, release: jasmine.createSpy('release') };
    project.beginBuildBackendOperation = () => operation;
    project.isCloudBuild = () => !operation.local;
    project.getCloudBoardProfile = async () => ({ boardModule: '@aily-project/board-test', profileDigest: 'profile', capabilities: { compile: true } });
    Object.assign(compiler.configService, { getCompileBackend: () => 'cloud', getCompileSettingsKey: () => 'cloud', getCloudBuildSettings: () => ({}) });
    Object.assign(compiler.npmService, { prepareCompileBackend: async () => {}, ensureCloudLibrarySources: async () => {},
      prepareLocalCompileBackend: jasmine.createSpy('prepareLocal').and.callFake(async () => { expect(project.isCloudBuild()).toBeFalse(); }) });
    spyOn(compiler.application, 'finishBuild');
    spyOn(compiler, 'runCloudCompile').and.rejectWith(Object.assign(new Error('local requested'), { code: CLOUD_BUILD_LOCAL_REQUESTED }));
    return { compiler, operation };
  }

  for (const preprocessOnly of [false, true]) {
    it('honors a receipt-bound local backend with the cloud preference enabled: ' + (preprocessOnly ? 'preprocess' : 'compile'),
      async () => {
        const { compiler, operation } = createSwitchingCompiler();
        operation.release.and.callFake(() => { operation.local = false; });
        const previousCloud = window['cloudBuild'];
        const invalidate = jasmine.createSpy('invalidate').and.resolveTo();
        window['cloudBuild'] = { invalidate };
        try {
          const result = await compiler.runCompileFromDisk({ requestId: 'local-only', backend: 'local', preprocessOnly });
          expect(result.success).toBeTrue();
          expect(result.result.buildLog.requestId).toBe('local-only');
          const requestFile = compiler.runOneShotCommand.calls.first().args[0].configFilePath;
          expect(JSON.parse(files.get(requestFile)!).buildRequestId).toBe(preprocessOnly ? undefined : 'local-only');
          expect(compiler.runCloudCompile).not.toHaveBeenCalled();
          expect(compiler.npmService.prepareLocalCompileBackend).toHaveBeenCalledOnceWith(root, jasmine.any(Function),
            jasmine.any(Function), { preserveCloudArtifact: preprocessOnly });
          expect(compiler.runOneShotCommand).toHaveBeenCalledOnceWith(jasmine.objectContaining({
            scriptPath: preprocessOnly ? '/child/scripts/preprocess.js' : '/child/scripts/compile.js',
          }), jasmine.any(Function), root, undefined);
          expect(invalidate.calls.count()).toBe(preprocessOnly ? 0 : 1);
          expect(operation.release).toHaveBeenCalledTimes(1);
          expect(project.isCloudBuild()).toBeTrue();
          expect(compiler.configService.getCompileBackend()).toBe('cloud');
        } finally {
          window['cloudBuild'] = previousCloud;
        }
      });
  }

  it('waits for the exact Coder dependency session before the first explicit cloud build', async () => {
    const { compiler } = createSwitchingCompiler();
    const session = { projectPath: root, projectSessionId: 'warm-cloud-opening', signal: new AbortController().signal };
    project.getProjectDependencySession = () => session;
    let dependencyStatus = 'idle';
    project.getProjectDependencyStatus = () => dependencyStatus;
    compiler.runCloudCompile.and.resolveTo({ success: true });
    const prepareBackend = spyOn(compiler.npmService, 'prepareCompileBackend').and.resolveTo();
    let enterPreparation!: () => void;
    let finishPreparation!: () => void;
    const preparing = new Promise<void>(resolve => { enterPreparation = resolve; });
    const preparation = new Promise<void>(resolve => { finishPreparation = resolve; });
    const prepareDependencies = compiler.npmService.prepareCoderBuildDependencies.and.callFake(() => {
      enterPreparation();
      return preparation;
    });

    const pending = compiler.runCompileFromDisk({ requestId: 'first-warm-cloud-build' });
    await preparing;
    expect(prepareDependencies).toHaveBeenCalledOnceWith(root, session, jasmine.any(AbortSignal));
    expect(prepareBackend).not.toHaveBeenCalled();
    expect(compiler.runCloudCompile).not.toHaveBeenCalled();
    dependencyStatus = 'ready';
    finishPreparation();

    const outcome = await pending;
    expect(outcome.success).toBeTrue();
    expect(outcome.result.buildLog.requestId).toBe('first-warm-cloud-build');
    expect(prepareBackend).toHaveBeenCalledOnceWith(root, jasmine.any(Function), true);
    expect(prepareBackend).toHaveBeenCalledBefore(compiler.npmService.assertCoderDependenciesReady);
    expect(compiler.npmService.assertCoderDependenciesReady).toHaveBeenCalledBefore(compiler.runCloudCompile);
    expect(compiler.runCloudCompile).toHaveBeenCalledTimes(1);
    expect(compiler.runOneShotCommand).not.toHaveBeenCalled();
  });

  function waitForDependencySignal(compiler: any): Promise<AbortSignal> {
    return new Promise(entered => {
      compiler.npmService.prepareCoderBuildDependencies.and.callFake((_path: string, _session: unknown, signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          entered(signal);
        }),
      );
    });
  }

  it('cancels a cloud build while waiting for dependency preparation without dispatching it', async () => {
    const { compiler, operation } = createSwitchingCompiler();
    const session = { projectPath: root, projectSessionId: 'warm-cloud-opening', signal: new AbortController().signal };
    project.getProjectDependencySession = () => session;
    const prepareBackend = spyOn(compiler.npmService, 'prepareCompileBackend');
    const preparing = waitForDependencySignal(compiler);
    const recordCloudFailure = jasmine.createSpy('recordCloudFailure');

    const pending = compiler.runCompileFromDisk({ requestId: 'cancel-warm-cloud-build', localFallback: { recordCloudFailure } });
    const signal = await preparing;
    compiler.cancel();
    const outcome = await pending;

    expect(signal.aborted).toBeTrue();
    expect(session.signal.aborted).toBeFalse();
    expect(outcome.success).toBeFalse();
    expect(outcome.result).toEqual(jasmine.objectContaining({ code: 'BUILD_CANCELLED', buildOutcome: 'cancelled',
      buildLog: jasmine.objectContaining({ requestId: 'cancel-warm-cloud-build' }) }));
    expect(prepareBackend).not.toHaveBeenCalled();
    expect(compiler.runCloudCompile).not.toHaveBeenCalled();
    expect(compiler.runOneShotCommand).not.toHaveBeenCalled();
    expect(recordCloudFailure).not.toHaveBeenCalled();
    expect(operation.release).toHaveBeenCalledTimes(1);
  });

  it('settles the waiting cloud request as stale promptly when the compile setting changes', async () => {
    const { compiler, operation } = createSwitchingCompiler();
    let backend = 'cloud';
    const settingsChanged = new Subject<void>();
    Object.assign(compiler.configService, {
      getCompileBackend: () => backend, getCompileSettingsKey: () => backend, configReloaded$: settingsChanged,
    });
    const prepareBackend = spyOn(compiler.npmService, 'prepareCompileBackend');
    const preparing = waitForDependencySignal(compiler);

    const pending = compiler.runCompileFromDisk({ requestId: 'obsolete-warm-cloud-build' });
    const signal = await preparing;
    expect(settingsChanged.observed).toBeTrue();
    backend = 'local';
    settingsChanged.next();
    const outcome = await pending;

    expect(signal.aborted).toBeTrue();
    expect(settingsChanged.observed).toBeFalse();
    expect(outcome.success).toBeFalse();
    expect(outcome.result).toEqual(jasmine.objectContaining({ code: 'BUILD_SOURCE_STALE',
      buildLog: jasmine.objectContaining({ requestId: 'obsolete-warm-cloud-build' }) }));
    expect(prepareBackend).not.toHaveBeenCalled();
    expect(compiler.runCloudCompile).not.toHaveBeenCalled();
    expect(compiler.runOneShotCommand).not.toHaveBeenCalled();
    expect(operation.release).toHaveBeenCalledTimes(1);
  });

  it('prepares a blocked Coder project for one explicit local build without rechecking the cloud target', async () => {
    const { compiler, operation } = createSwitchingCompiler();
    let dependenciesBlocked = true;
    project.getProjectDependencyBlockMessage = () => dependenciesBlocked ? 'Dependency preparation failed' : undefined;
    operation.release.and.callFake(() => { operation.local = false; });
    const cloudPreflight = spyOn(compiler.npmService, 'prepareCompileBackend').and.rejectWith(
      Object.assign(new Error('Cloud target unavailable'), { code: 'CLOUD_TARGET_UNAVAILABLE' }),
    );
    const prepareLocal = compiler.npmService.prepareLocalCompileBackend.and.callFake(async (projectPath: string) => {
      expect(projectPath).toBe(root);
      expect(operation.local).toBeTrue();
      dependenciesBlocked = false;
    });

    const result = await compiler.runLocalCompileFromDisk(root);

    expect(result.success).toBeTrue();
    expect(prepareLocal).toHaveBeenCalledTimes(1);
    expect(prepareLocal).toHaveBeenCalledBefore(compiler.npmService.assertCoderDependenciesReady);
    expect(compiler.npmService.assertCoderDependenciesReady).toHaveBeenCalledBefore(compiler.runOneShotCommand);
    expect(compiler.runOneShotCommand).toHaveBeenCalledTimes(1);
    expect(cloudPreflight).not.toHaveBeenCalled();
    expect(compiler.npmService.prepareCoderBuildDependencies).not.toHaveBeenCalled();
    expect(compiler.runCloudCompile).not.toHaveBeenCalled();
    expect(operation.release).toHaveBeenCalledTimes(1);
    expect(operation.local).toBeFalse();
    expect(compiler.configService.getCompileBackend()).toBe('cloud');
    expect(compiler.configService.getCompileSettingsKey()).toBe('cloud');

    const ordinaryBuild = await compiler.runCompileFromDisk();
    expect(ordinaryBuild.result.code).toBe('CLOUD_TARGET_UNAVAILABLE');
    expect(cloudPreflight).toHaveBeenCalledTimes(1);
    expect(prepareLocal).toHaveBeenCalledTimes(1);
    expect(compiler.runOneShotCommand).toHaveBeenCalledTimes(1);
  });

  it('offers the existing local retry when a ready Coder project loses its cloud target during build readiness checks', async () => {
    const { compiler } = createSwitchingCompiler();
    const cloudPreflight = spyOn(compiler.npmService, 'prepareCompileBackend').and.resolveTo();
    const error = Object.assign(new Error('Cloud target unavailable'), { code: 'CLOUD_TARGET_UNAVAILABLE' });
    const assertReady = compiler.npmService.assertCoderDependenciesReady.and.rejectWith(error);
    const recordCloudFailure = jasmine.createSpy('recordCloudFailure');

    const result = await compiler.runCompileFromDisk({ requestId: 'cloud-target-lost', localFallback: { recordCloudFailure } });

    expect(result.success).toBeFalse();
    expect(result.result.code).toBe('CLOUD_TARGET_UNAVAILABLE');
    expect(result.result.buildLog.requestId).toBe('cloud-target-lost');
    expect(cloudPreflight).toHaveBeenCalledBefore(assertReady);
    expect(assertReady).toHaveBeenCalledOnceWith(root, 'cloud-build');
    expect(recordCloudFailure).toHaveBeenCalledOnceWith(error, jasmine.any(Function));
    await expectAsync(recordCloudFailure.calls.mostRecent().args[1]()).toBeResolved();
    expect(compiler.handleFailNotice.calls.mostRecent().args[4]).toEqual(jasmine.any(Function));
    expect(compiler.runCloudCompile).not.toHaveBeenCalled();
    expect(compiler.npmService.prepareLocalCompileBackend).not.toHaveBeenCalled();
    expect(compiler.runOneShotCommand).not.toHaveBeenCalled();
  });

  it('does not report cloud analysis as a Build success', async () => {
    const { compiler } = createSwitchingCompiler();
    project.getCloudBoardProfile = async () => ({ boardModule: '@aily-project/board-test', profileDigest: 'profile', capabilities: { analysis: true } });
    compiler.runCloudCompile.and.resolveTo({ success: true });
    expect((await compiler.runCompileFromDisk({ preprocessOnly: true })).success).toBeTrue();
    expect(compiler.metrics.record).not.toHaveBeenCalled();
    expect(compiler.runOneShotCommand).not.toHaveBeenCalled();
  });

  for (const backend of ['local', 'cloud']) it(`rejects a Coder buffer edited during a ${backend} compile`, async () => {
    let saved = true;
    const compiler: any = backend === 'cloud' ? createSwitchingCompiler().compiler : createCompiler(() => {
      saved = false;
      return 0;
    });
    if (backend === 'cloud') compiler.runCloudCompile.and.callFake(async () => {
      saved = false;
      return { success: true };
    });
    const check = jasmine.createSpy('buffer is saved').and.callFake(async () => saved);
    compiler.application.captureCoderBuildBuffer = jasmine.createSpy('capture buffer').and.returnValue(check);
    const validate = spyOn(compiler.compileValidationService, 'triggerAfterSuccessfulCompile');

    const result = await compiler.runCompileFromDisk();

    expect(compiler.application.captureCoderBuildBuffer).toHaveBeenCalledOnceWith(root);
    expect(check).toHaveBeenCalledTimes(2);
    expect(result).toEqual(jasmine.objectContaining({ success: false, result: jasmine.objectContaining({
      state: 'error', code: 'BUILD_SOURCE_STALE', text: 'BLOCKLY_EDITOR.BUILD.SOURCE_STALE.inputs',
      fullStdErr: jasmine.stringMatching('The Coder editor changed during compilation'),
    }) }));
    expect(compiler.handleFailNotice.calls.mostRecent().args.slice(2, 5)).toEqual([
      'BLOCKLY_EDITOR.BUILD.SOURCE_STALE.inputs', jasmine.stringMatching('BUILD_SOURCE_STALE:'), undefined,
    ]);
    expect(validate).not.toHaveBeenCalled();
    expect(readManifest().buildInfo.lastBuildStatus).toBe('failed');
  });

  it('reports an uncompiled cloud profile with its capability detail and a manual local action', async () => {
    const { compiler } = createSwitchingCompiler();
    project.getCloudBoardProfile = async () => ({ boardModule: '@aily-project/board-test', capabilities: { compile: false } });

    const result = await compiler.runCompileFromDisk();

    expect(result.success).toBeFalse();
    expect(result.result).toEqual(jasmine.objectContaining({
      code: 'CLOUD_COMPILE_UNSUPPORTED', text: 'PROJECT.CLOUD_TARGET_UNAVAILABLE',
      fullStdErr: 'This cloud target does not support compilation.',
    }));
    expect(compiler.handleFailNotice.calls.mostRecent().args[4]).toEqual(jasmine.any(Function));
    expect(compiler.runCloudCompile).not.toHaveBeenCalled();
    expect(compiler.npmService.prepareLocalCompileBackend).not.toHaveBeenCalled();
  });

  for (const stage of ['board-support', 'target-profile', 'cloud-run', 'nested-upload', 'unconfirmed', 'analysis']) {
    it(`reports Coder cloud failure without starting local compilation: ${stage}`, async () => {
      const { compiler, operation } = createSwitchingCompiler();
      Object.assign(operation, { isNested: stage === 'nested-upload' });
      const offline = Object.assign(new Error('Gateway unavailable'), { code: 'gateway_closing', httpStatus: 503 });
      compiler.npmService.prepareCompileBackend = async () => { if (stage === 'board-support') throw offline; };
      if (stage === 'target-profile') project.getCloudBoardProfile = async () => { throw offline; };
      if (stage === 'analysis') project.getCloudBoardProfile = async () => ({ boardModule: '@aily-project/board-test',
        profileDigest: 'profile', capabilities: { analysis: true } });
      const compatibility = Object.assign(new Error('Unsupported SDK'), {
        code: 'CI_RESOURCE_UNSUPPORTED', ciResourceReason: 'sdk-toolchain-unsupported',
      });
      compiler.runCloudCompile.and.rejectWith(stage === 'unconfirmed' ? Object.assign(compatibility, { remoteCleanupConfirmed: false })
        : stage === 'cloud-run' ? compatibility : offline);
      let guard: (() => Promise<void>) | undefined;
      const result = await compiler.runCompileFromDisk({ requestId: 'coder-cloud-failure', preprocessOnly: stage === 'analysis', localFallback: {
        recordCloudFailure: (error: unknown, check: () => Promise<void>) => { if (canOfferLocalBuildFallback(error)) guard = check; },
      } });
      expect(result.success).toBeFalse();
      expect(result.result.buildLog.requestId).toBe('coder-cloud-failure');
      expect(compiler.npmService.prepareLocalCompileBackend).not.toHaveBeenCalled();
      expect(compiler.runOneShotCommand).not.toHaveBeenCalled();
      if (['board-support', 'target-profile', 'cloud-run'].includes(stage)) {
        expect(guard).toEqual(jasmine.any(Function));
        if (guard) await expectAsync(guard()).toBeResolved();
      } else expect(guard).toBeUndefined();
      if (stage === 'cloud-run' && guard) {
        files.set(`${root}/sketch/src/helper.h`, '#define VALUE 2');
        await expectAsync(guard()).toBeRejectedWithError(/source changed/);
      }
      expect(operation.release).toHaveBeenCalledTimes(1);
      expect(compiler.configService.getCompileBackend()).toBe('cloud');
    });
  }

  it('locally compiles Coder after receiving a checked CI resource incompatibility receipt', async () => {
    const { compiler, operation } = createSwitchingCompiler();
    operation.release.and.callFake(() => { operation.local = false; });
    const failure = Object.assign(new Error('Unsupported CI SDK version'), {
      code: 'CI_RESOURCE_UNSUPPORTED', ciResourceReason: 'sdk-toolchain-unsupported',
    });
    compiler.runCloudCompile.and.rejectWith(failure);
    const receipts = new ProjectBuildReceipts();
    const run = (requestId: string, from?: string) => receipts.start(root, { version: 1, requestId, waitMs: 10_000 }, 'full',
      async localFallback => {
        const outcome = await compiler.runCompileFromDisk({ requestId, localFallback });
        return { ok: outcome.success, code: outcome.result.code, buildLog: outcome.result.buildLog };
      }, from);

    const cloud = await run('original-cloud');
    expect(cloud.result).toEqual(jasmine.objectContaining({ ok: false, code: failure.code, localFallback: { fromRequestId: 'original-cloud' } }));
    expect(compiler.npmService.prepareLocalCompileBackend).not.toHaveBeenCalled();
    expect(compiler.runOneShotCommand).not.toHaveBeenCalled();

    const result = await run('explicit-local', cloud.result?.['localFallback']?.fromRequestId);
    expect(result.result?.['ok']).toBeTrue();
    expect(compiler.runCloudCompile).toHaveBeenCalledTimes(1);
    expect(compiler.npmService.prepareLocalCompileBackend).toHaveBeenCalledTimes(1);
    expect(compiler.runOneShotCommand).toHaveBeenCalledTimes(1);
    expect(result.result?.['buildLog'].requestId).toBe('explicit-local');
    expect(project.isCloudBuild()).toBeTrue();
  });

  for (const exitCode of [0, 1]) it(`returns the local result and publishes metadata only once after cloud handoff (exit ${exitCode})`, async () => {
    const { compiler, operation } = createSwitchingCompiler(exitCode);
    let finish!: (value: any) => void;
    compiler.runOneShotCommand.and.returnValue(new Promise(resolve => { finish = resolve; }));
    let settled = false;
    const pending = compiler.runCompileFromDisk().finally(() => { settled = true; });
    for (let n = 0; n < 40 && !compiler.runOneShotCommand.calls.count(); n++) await new Promise(resolve => setTimeout(resolve, 0));
    expect(compiler.runOneShotCommand).toHaveBeenCalledTimes(1);
    expect(settled).toBeFalse(); expect(compiler.application.finishBuild).not.toHaveBeenCalled();
    expect(operation.release).not.toHaveBeenCalled();
    finish({ exitCode, combined: 'local compiler diagnostic', stdout: '', stderr: '', signal: null });
    const result = await pending;
    expect(result.success).toBe(exitCode === 0);
    expect(compiler.metrics.record.calls.allArgs()).toEqual(exitCode === 0
      ? [['compile_attempted'], ['build_succeeded']] : [['compile_attempted']]);
    if (exitCode) expect(result.result.fullStdErr).toBe('local compiler diagnostic');
    expect(readManifest().buildInfo.lastBuildStatus).toBe(exitCode ? 'failed' : 'success');
    expect(compiler.application.finishBuild).toHaveBeenCalledTimes(1);
    expect(operation.release).toHaveBeenCalledTimes(1);
    const request = [...files.entries()].find(([name]) => name.includes('compile-request-'))!;
    expect(JSON.parse(request[1]).ailyBuilderPath).toBe('/builder');
  });

  for (const ending of ['cloud', 'local', 'unsupported', 'outage', 'cancel']) it(`keeps the Coder request and metadata through a round trip ending in ${ending}`, async () => {
    const { compiler, operation } = createSwitchingCompiler();
    compiler.runOneShotCommand.and.callThrough();
    const commands = [new Subject<any>(), new Subject<any>()];
    let launches = 0, stopped!: (value: boolean) => void, clouds = 0;
    compiler.cmdService = { spawn: jasmine.createSpy('spawn').and.callFake(() => commands[launches++]),
      kill: jasmine.createSpy('kill').and.returnValue(new Promise<boolean>(resolve => { stopped = resolve; })) };
    Object.assign(project, {
      getProjectDependencySession: () => ({ projectPath: root }), assertProjectDependencySession() {},
      getCoderProjectContext: () => project,
      resolveCompileBackend: async () => {
        if (ending === 'unsupported') throw Object.assign(new Error('Board no longer supports cloud builds'), { code: 'CLOUD_BOARD_UNSUPPORTED' });
        if (ending === 'outage') throw Object.assign(new Error('Cloud worker offline'), { code: 'CLOUD_BOARD_OFFLINE' });
        return 'cloud';
      },
    });
    // Exercise the real reentry adapter: ProjectService rejects unsupported boards.
    compiler.npmService = Object.assign(Object.create(NpmService.prototype), compiler.npmService,
      { prjService: project, configService: compiler.configService });
    compiler.runCloudCompile.and.callFake(async () => {
      if (++clouds === 1 || ending === 'local') throw Object.assign(new Error('local requested'), { code: CLOUD_BUILD_LOCAL_REQUESTED });
      return { success: true };
    });
    const save = spyOn(metadata, 'saveBuildInfo').and.callThrough();
    if (ending === 'cancel') {
      window['fs'].appendFileSync = (file: string, content: string) => files.set(file, (files.get(file) || '') + content);
      window['fs'].lstatSync = () => ({ _isSymbolicLink: false });
    }
    const pending = compiler.runCompileFromDisk({ requestId: 'owned-round-trip' });
    for (let n = 0; n < 100 && !launches; n++) await new Promise(resolve => setTimeout(resolve, 1));
    expect(launches).toBe(1);
    commands[0].next({ type: 'stdout', data: 'compiling locally\n' }); compiler.localSwitchAction();
    if (ending === 'cancel') compiler.cancel();
    commands[0].complete(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(compiler.runCloudCompile).toHaveBeenCalledTimes(1);
    expect(compiler.application.finishBuild).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
    stopped(true);
    if (ending === 'local') {
      for (let n = 0; n < 100 && launches < 2; n++) await new Promise(resolve => setTimeout(resolve, 1));
      expect(launches).toBe(2);
      commands[1].next({ type: 'stdout', data: 'compiled\n' });
      commands[1].next({ type: 'close', code: 0 }); commands[1].complete();
    }
    const result = await pending;
    if (ending === 'cancel') {
      expect(result.result.buildLog).toEqual(jasmine.objectContaining({ requestId: 'owned-round-trip', complete: false }));
      expect(result.result.buildLog.error).toContain('streaming');
      expect(files.get(result.result.buildLog.path)).toContain('compiling locally');
    }
    if (ending === 'local' || ending === 'cloud') {
      expect(result.result.buildProvenance).toEqual(jasmine.objectContaining({
        version: 1, buildRequestId: 'owned-round-trip', backend: ending,
        backendSwitch: { from: ending === 'local' ? 'cloud' : 'local', to: ending },
      }));
    }
    expect(result.result.state).toBe(ending === 'cancel' ? 'warn' : ['unsupported', 'outage'].includes(ending) ? 'error' : 'done');
    expect(compiler.metrics.record.calls.allArgs()).toEqual(['cancel', 'unsupported', 'outage'].includes(ending)
      ? [['compile_attempted']] : [['compile_attempted'], ['build_succeeded']]);
    if (ending === 'unsupported') {
      expect(result.result.code).toBe('CLOUD_BOARD_UNSUPPORTED');
      expect(result.result.text).toBe('PROJECT.CLOUD_TARGET_UNAVAILABLE');
      expect(result.result.fullStdErr).toContain('Board no longer supports cloud builds');
      expect(launches).toBe(1);
      expect(operation.local).toBeFalse();
      expect(compiler.localSwitchAction).toBeUndefined();
      expect(readManifest().buildInfo.lastBuildStatus).toBe('failed');
    }
    expect(clouds).toBe(['cancel', 'unsupported', 'outage'].includes(ending) ? 1 : 2);
    expect(compiler.application.finishBuild).toHaveBeenCalledTimes(1); expect(save).toHaveBeenCalledTimes(1);
    expect(operation.release).toHaveBeenCalledTimes(1);
    expect(window['builder'].captureBuildSource).toHaveBeenCalledTimes(1);
  });

  it('does not offer cloud reentry to an originally local Coder task', async () => {
    const compiler: any = createCompiler(() => 0);
    expect((await compiler.runCompileFromDisk()).success).toBeTrue();
    expect(compiler.runOneShotCommand.calls.first().args[3]).toBeUndefined();
  });

  it('stops before local launch when cancelled while preparing the local toolchain', async () => {
    const { compiler, operation } = createSwitchingCompiler();
    compiler.npmService.prepareLocalCompileBackend.and.callFake(async () => compiler.cancel());
    const result = await compiler.runCompileFromDisk();
    expect(result.result.state).toBe('warn');
    expect(compiler.runOneShotCommand).not.toHaveBeenCalled();
    expect(readManifest().buildInfo.lastBuildStatus).toBe('cancelled');
    expect(operation.release).toHaveBeenCalledTimes(1);
  });

  for (const reason of ['installing', 'retry required']) {
    it(`rejects direct disk compilation while dependencies report ${reason}`, async () => {
      project.getProjectDependencyBlockMessage = jasmine.createSpy('block').and.returnValue(reason);
      const command = jasmine.createSpy('command').and.returnValue(0);
      const compiler = createCompiler(command);
      const result = await compiler.runCompileFromDisk({ projectPath: root });
      expect(result).toEqual({ success: false, result: { state: 'warn', text: reason, buildOutcome: 'not-started' } });
      expect(project.getProjectDependencyBlockMessage).toHaveBeenCalledOnceWith(root);
      expect(command).not.toHaveBeenCalled();
      expect(window['builder'].captureBuildSource).not.toHaveBeenCalled();
    });
  }

  for (const startingStatus of ['idle', 'installing']) it(`prepares the current ${startingStatus} session before the first explicit local compile`, async () => {
    const command = jasmine.createSpy('command').and.returnValue(0);
    const compiler = createCompiler(command) as any;
    const session = { projectPath: root, projectSessionId: 'local-after-cloud', signal: new AbortController().signal };
    project.getProjectDependencySession = () => session;
    let status = startingStatus;
    project.getProjectDependencyStatus = () => status;
    project.getProjectDependencyBlockMessage = () => status === 'installing' ? 'installing dependencies' : undefined;
    let enterPreparation!: () => void;
    let finishPreparation!: () => void;
    const entered = new Promise<void>(resolve => { enterPreparation = resolve; });
    const preparation = new Promise<void>(resolve => { finishPreparation = resolve; });
    const prepare = compiler.npmService.prepareCoderBuildDependencies.and.callFake(() => {
      enterPreparation();
      return preparation;
    });
    const lock = spyOn(compiler.application, 'startBuild').and.returnValue(true);

    const pending = compiler.runCompileFromDisk({ requestId: 'first-local-after-cloud' });
    await entered;
    expect(prepare).toHaveBeenCalledOnceWith(root, session, jasmine.any(AbortSignal));
    expect(lock).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    status = 'ready';
    finishPreparation();

    const result = await pending;
    expect(result.success).toBeTrue();
    expect(result.result.buildLog.requestId).toBe('first-local-after-cloud');
    expect(lock).toHaveBeenCalledTimes(1);
    expect(command).toHaveBeenCalled();
  });

  for (const reason of ['cancel', 'settings']) it(`does not dispatch a local compile when ${reason} interrupts dependency preparation`, async () => {
    const command = jasmine.createSpy('command').and.returnValue(0);
    const compiler = createCompiler(command) as any;
    const session = { projectPath: root, projectSessionId: 'local-after-cloud', signal: new AbortController().signal };
    project.getProjectDependencySession = () => session;
    project.getProjectDependencyStatus = () => 'idle';
    const settingsChanged = new Subject<void>();
    let settingsKey = 'local';
    Object.assign(compiler.configService, { getCompileSettingsKey: () => settingsKey, configReloaded$: settingsChanged });
    const lock = spyOn(compiler.application, 'startBuild');
    const entered = waitForDependencySignal(compiler);

    const pending = compiler.runCompileFromDisk({ requestId: 'interrupted-local-first-build' });
    const signal = await entered;
    if (reason === 'cancel') compiler.cancel();
    else { settingsKey = 'cloud'; settingsChanged.next(); }

    const result = await pending;
    expect(result.success).toBeFalse();
    expect(result.result.code).toBe(reason === 'cancel' ? 'BUILD_CANCELLED' : 'BUILD_SOURCE_STALE');
    expect(signal.aborted).toBeTrue();
    expect(session.signal.aborted).toBeFalse();
    expect(settingsChanged.observed).toBeFalse();
    expect(lock).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  });

  it('waits for disk dependency verification before acquiring the build lock or starting a compiler', async () => {
    const command = jasmine.createSpy('command').and.returnValue(0);
    const compiler = createCompiler(command);
    let checked!: () => void;
    (compiler as any).npmService.assertCoderDependenciesReady.and.returnValue(new Promise<void>(resolve => { checked = resolve; }));
    const start = spyOn((compiler as any).application, 'startBuild').and.returnValue(true);
    const pending = compiler.runCompileFromDisk();
    expect(start).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    checked();
    expect((await pending).success).toBeTrue();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('does not start a compiler when files are missing despite an earlier ready state', async () => {
    const command = jasmine.createSpy('command').and.returnValue(0);
    const compiler = createCompiler(command);
    (compiler as any).npmService.assertCoderDependenciesReady.and.rejectWith(new Error('SDK incomplete'));
    const start = spyOn((compiler as any).application, 'startBuild');
    expect(await compiler.runCompileFromDisk()).toEqual({ success: false, result: { state: 'warn', text: 'SDK incomplete', buildOutcome: 'not-started' } });
    expect(start).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    expect(window['builder'].captureBuildSource).not.toHaveBeenCalled();
  });

  it('keeps Blockly disk compilation outside the Coder preflight', async () => {
    const compiler = createCompiler(() => 0);
    (compiler as any).configService.isCoderProduct = () => false;
    (compiler as any).npmService.assertCoderDependenciesReady.and.rejectWith(new Error('must not run'));
    expect((await compiler.runCompileFromDisk()).success).toBeTrue();
    expect((compiler as any).npmService.assertCoderDependenciesReady).not.toHaveBeenCalled();
    expect(project.ensureCoderBoardSelected).not.toHaveBeenCalled();
  });

  for (const backend of ['local', 'cloud']) {
    it(`opens board selection before ${backend} preparation for an unconfigured Arduino project`, async () => {
      writeManifest({ type: 'coder', arduinoSketch: true, entry: 'Blink.ino', dependencies: {} });
      files.set(`${root}/Blink.ino`, 'void setup() {}\nvoid loop() {}');
      const before = files.get(packagePath);
      project.ensureCoderBoardSelected.and.resolveTo(false);
      project.isCloudBuild = () => backend === 'cloud';
      const compiler: any = createCompiler(() => 0);
      compiler.configService.getCompileBackend = () => backend;
      compiler.configService.getCloudBuildSettings = () => ({});
      compiler.npmService.prepareCompileBackend = jasmine.createSpy('prepareBackend');
      const start = spyOn(compiler.application, 'startBuild');
      expect(await compiler.runCompileFromDisk()).toEqual({ success: false,
        result: { state: 'warn', text: '请先选择开发板，再编译或上传 Arduino 工程。', buildOutcome: 'not-started' } });
      expect(project.ensureCoderBoardSelected).toHaveBeenCalledOnceWith(root);
      expect(start).not.toHaveBeenCalled();
      expect(compiler.npmService.ensureLocalCompilerDependencies).not.toHaveBeenCalled();
      expect(compiler.npmService.assertCoderDependenciesReady).not.toHaveBeenCalled();
      expect(compiler.npmService.prepareCompileBackend).not.toHaveBeenCalled();
      expect(compiler.runOneShotCommand).not.toHaveBeenCalled();
      expect(compiler.metrics.record).not.toHaveBeenCalled();
      expect(files.get(packagePath)).toBe(before);
    });
  }

  it('compiles the native source after the user selects a board', async () => {
    electron.pathJoin = (...parts: string[]) => parts.filter(part => part && part !== '.').join('/');
    writeManifest({ ...readManifest(), arduinoSketch: true, entry: 'Blink.ino' });
    files.set(`${root}/Blink.ino`, 'void setup() {}\nvoid loop() {}');
    project.currentPackageData = readManifest();
    const compiler: any = createCompiler(() => 0);
    expect((await compiler.runCompileFromDisk()).success).toBeTrue();
    expect(project.ensureCoderBoardSelected).toHaveBeenCalledOnceWith(root);
    expect(compiler.runOneShotCommand).toHaveBeenCalled();
  });

  it('waits for automatic compiler repair before starting a local compilation', async () => {
    const command = jasmine.createSpy('command').and.returnValue(0);
    const compiler = createCompiler(command);
    let repaired!: () => void;
    (compiler as any).npmService.ensureLocalCompilerDependencies.and.returnValue(new Promise<void>(resolve => { repaired = resolve; }));
    const running = compiler.runCompileFromDisk();
    expect(command).not.toHaveBeenCalled();
    repaired();
    expect((await running).success).toBeTrue();
    expect(command).toHaveBeenCalled();
  });

  it('does not launch compilation after automatic compiler repair fails', async () => {
    const command = jasmine.createSpy('command').and.returnValue(0);
    const compiler = createCompiler(command);
    (compiler as any).npmService.ensureLocalCompilerDependencies.and.rejectWith(new Error('Compiler extraction incomplete'));
    expect((await compiler.runCompileFromDisk()).success).toBeFalse();
    expect(command).not.toHaveBeenCalled();
  });

  it('preserves compiler diagnostics when a cloud-style error reaches the shared failure handler', async () => {
    const detail = "src/main.cpp:4:3: error: 'missing_symbol' was not declared in this scope\n  4 | missing_symbol();";
    const service = createCompiler(() => {
      throw Object.assign(new Error('Compiler exited with code 1'), { fullStdErr: detail });
    });
    const result = await service.runCompileFromDisk({ projectPath: root });
    expect(result.success).toBeFalse();
    expect(result.result.fullStdErr).toBe(detail);
    expect(result.result.text).toBe('Compiler exited with code 1');
    expect((service as any).handleFailNotice).toHaveBeenCalledWith(root, jasmine.any(String), 'Compiler exited with code 1', detail, undefined, false);
  });

  it('records successful compilation against the captured project even after a project switch', async () => {
    const service = createCompiler(() => {
      project.currentProjectPath = '/projects/other';
      return 0;
    });
    expect((await service.runCompileFromDisk({ projectPath: root })).success).toBeTrue();
    const manifest = readManifest();
    expect(manifest.buildInfo.lastBuildStatus).toBe('success');
    expect(manifest.buildInfo.lastBuildCode).toBe(manifest.codeHash);
    expect(files.has('/projects/other/package.json')).toBeFalse();
    files.set(`${root}/sketch/src/helper.h`, 'modified after successful build');
    await metadata.updateCodeHash(root);
    expect(readManifest().buildInfo.lastBuildCode).not.toBe(readManifest().codeHash);
  });

  it('keeps the compiled hash distinct when input changes during compilation', async () => {
    const before = await metadata.updateCodeHash(root);
    const service = createCompiler(call => {
      if (call === 1) files.set(`${root}/sketch/src/helper.h`, 'changed while compiling');
      return 0;
    });
    expect((await service.runCompileFromDisk()).success).toBeTrue();
    expect(readManifest().buildInfo.lastBuildCode).toBe(before);
    expect(readManifest().codeHash).not.toBe(before);
  });

  it('keeps a successful Coder build publishable after compiler context is regenerated and saved', async () => {
    files.set(`${root}/sketch/target-compile.json`, JSON.stringify({ inputs: [{ sha256: 'previous-manifest' }] }));
    const service = createCompiler(() => {
      files.set(`${root}/sketch/target-compile.json`, JSON.stringify({ inputs: [{ sha256: 'current-manifest' }] }));
      return 0;
    });
    expect((await service.runCompileFromDisk()).success).toBeTrue();
    await metadata.updateCodeHash(root);
    expect(readManifest().buildInfo.lastBuildStatus).toBe('success');
    expect(readManifest().codeHash).toBe(readManifest().buildInfo.lastBuildCode);
    // Same-named files under user sources are not the generated root context.
    files.set(`${root}/sketch/src/target-compile.json`, 'user input');
    await metadata.updateCodeHash(root);
    expect(readManifest().codeHash).not.toBe(readManifest().buildInfo.lastBuildCode);
  });

  it('records preprocess-only completion as successful and releases the build lock once', async () => {
    const service = createCompiler(() => 0);
    const finish = spyOn((service as any).application, 'finishBuild');
    const notice = spyOn((service as any).application, 'updateNotice');

    expect((await service.runCompileFromDisk({ preprocessOnly: true })).success).toBeTrue();
    expect((service as any).metrics.record).not.toHaveBeenCalled();
    expect(readManifest().buildInfo.lastBuildStatus).toBe('success');
    expect(finish).toHaveBeenCalledOnceWith(true, undefined);
    expect(notice.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ state: 'done', progress: 100, setTimeout: 3000 }));
  });

  it('holds the build lock until build metadata has been persisted', async () => {
    const service = createCompiler(() => 0);
    const finish = spyOn((service as any).application, 'finishBuild');
    let completeMetadata!: () => void;
    const enteredMetadata = new Promise<void>(resolve => {
      spyOn(metadata, 'saveBuildInfo').and.callFake(() => {
        resolve();
        return new Promise<void>(complete => { completeMetadata = complete; });
      });
    });
    const build = service.runCompileFromDisk();
    await enteredMetadata;
    expect(finish).not.toHaveBeenCalled();
    completeMetadata();
    await build;
    expect(finish).toHaveBeenCalledOnceWith(true, undefined);
  });

  it('hands normal compilation to one transactional child instead of preprocessing twice', async () => {
    const service = createCompiler(() => 0);
    expect((await service.runCompileFromDisk()).success).toBeTrue();
    const calls = (service as any).runOneShotCommand.calls;
    expect(calls.count()).toBe(1);
    expect(calls.first().args[0].scriptPath).toContain('compile.js');
    expect(calls.first().args[0].configFilePath).toContain('/.temp/compile-request-');
    expect(calls.first().args[0].buildDeliveryRequest).toBeUndefined();
  });

  it('opts into host delivery for compilation but not preprocess-only commands', async () => {
    for (const preprocessOnly of [false, true]) {
      const service = createCompiler(() => 0);
      expect((await service.runCompileFromDisk({ recordProjectDelivery: true, preprocessOnly })).success).toBeTrue();
      const request = (service as any).runOneShotCommand.calls.first().args[0];
      expect(request.buildDeliveryRequest).toBe(preprocessOnly ? undefined : request.configFilePath);
      expect(JSON.parse(files.get(request.configFilePath)!).recordProjectDelivery).toBeTrue();
    }
  });

  it('launches the supervised child directly with separate arguments and a fixed working directory', async () => {
    const service = createCompiler(() => 0);
    (service as any).runOneShotCommand.and.callThrough();
    const spawn = jasmine.createSpy('spawn').and.returnValue(of({ type: 'close', code: 0, streamId: 'test' }));
    (service as any).cmdService.spawn = spawn;
    expect((await service.runCompileFromDisk()).success).toBeTrue();
    const [command, args, options] = spawn.calls.first().args;
    expect(command).toBe('node'); expect(args[0]).toBe('/child/scripts/compile.js');
    expect(args[1]).toContain('/.temp/compile-request-');
    expect(options.cwd).toBe(root); expect(options.shellProfile).toBeFalse();
    expect(options.buildWorkspace).toBe(root);
  });

  it('retains the requested root when the UI switches projects during preparation', async () => {
    const service = createCompiler(() => 0);
    let continuePreparation!: () => void;
    let enteredPreparation!: () => void;
    const preparing = new Promise<void>(resolve => { enteredPreparation = resolve; });
    spyOn<any>(service, 'resolveBoardModule').and.callFake(() => new Promise(resolve => {
      enteredPreparation();
      continuePreparation = () => resolve('@aily-project/board-test');
    }));
    const build = service.runCompileFromDisk();
    await preparing;
    project.currentProjectPath = '/projects/other';
    continuePreparation();
    expect((await build).success).toBeTrue();
    expect((service as any).runOneShotCommand.calls.first().args[2]).toBe(root);
  });

  it('does not launch when target configuration changes during asynchronous resolution', async () => {
    const service = createCompiler(() => 0);
    spyOn<any>(service, 'resolveBoardModule').and.callFake(async () => {
      writeManifest({ ...readManifest(), projectConfig: { CPUFreq: '80' } });
      return '@aily-project/board-test';
    });
    const result = await service.runCompileFromDisk();
    expect(result.success).toBeFalse(); expect(result.result.code).toBe('BUILD_SOURCE_STALE');
    expect((service as any).runOneShotCommand).not.toHaveBeenCalled();
  });

  it('does not launch when the host rejects an outdated disk source capture', async () => {
    const service = createCompiler(() => 0);
    window['builder'].captureBuildSource.and.throwError('BUILD_SOURCE_STALE: newer disk edit');
    const result = await service.runCompileFromDisk();
    expect(result.success).toBeFalse(); expect(result.result.text).toContain('newer disk edit');
    expect((service as any).runOneShotCommand).not.toHaveBeenCalled();
  });

  it('checks configuration again after writing the isolated request', async () => {
    const service = createCompiler(() => 0);
    window['fs'].writeFileSync = (filename: string, content: string) => {
      files.set(filename, content);
      if (filename.includes('compile-request-')) writeManifest({ ...readManifest(), entry: 'src/other.cpp' });
    };
    const result = await service.runCompileFromDisk();
    expect(result.success).toBeFalse(); expect(result.result.code).toBe('BUILD_SOURCE_STALE');
    expect((service as any).runOneShotCommand).not.toHaveBeenCalled();
  });

  it('does not publish cancelled metadata or finish the build before supervised stop completes', async () => {
    let stopped!: () => void;
    let entered!: () => void;
    const cancelling = new Promise<void>(resolve => { entered = resolve; });
    const service = createCompiler((_call, compiler) => {
      (compiler as any).activeStreamId = 'registered-build';
      (compiler as any).cmdService.kill = () => {
        entered(); return new Promise<void>(resolve => { stopped = resolve; });
      };
      compiler.cancel(); return 1;
    });
    const save = spyOn(metadata, 'saveBuildInfo').and.callThrough();
    const finish = spyOn((service as any).application, 'finishBuild');
    const result = service.runCompileFromDisk();
    await cancelling; await Promise.resolve();
    expect(save).not.toHaveBeenCalled(); expect(finish).not.toHaveBeenCalled();
    stopped(); await result;
    expect(readManifest().buildInfo.lastBuildStatus).toBe('cancelled');
    expect(finish).toHaveBeenCalledTimes(1);
  });

  for (const outcome of ['failed', 'cancelled'] as const) {
    it(`replaces previous successful build metadata after ${outcome} compilation`, async () => {
      const hash = await metadata.updateCodeHash(root);
      await metadata.saveBuildInfo(root, hash, 'success', 1);
      const service = createCompiler((_call, compiler) => {
        if (outcome === 'cancelled') compiler.cancel();
        return 1;
      });
      expect((await service.runCompileFromDisk()).success).toBeFalse();
      expect(readManifest().buildInfo.lastBuildStatus).toBe(outcome);
    });
  }
});
