import { BlocklyLiveOperationBridgeService } from '@integration/automation/public-api';

describe('shared project tools route by project mode', () => {
  const board = '@aily-project/board-old';
  const target = '@aily-project/board-new';
  function fixture() {
    let manifest: any = { type: 'coder', dependencies: { [board]: '1' }, entry: 'firmware/app.cpp' };
    let activeBoard = board;
    const session = { editorReady: true, busy: null as string | null,
      project: { syncCurrentBoardConfig: jasmine.createSpy('syncCoder').and.resolveTo(true) } };
    const service: any = Object.create(BlocklyLiveOperationBridgeService.prototype);
    service.projectService = {
      currentProjectPath: '/coder', coderProjects: [{ path: '/coder' }],
      getProjectMode: () => 'coder', isAilyCodeProject: () => true,
      isProjectTransitionInProgress: () => false,
      isLibraryMutationInProgress: () => false,
      currentBoardConfig: {}, getRuntimeBoardModule: () => activeBoard,
      getPackageJson: async () => manifest,
      setPackageJson: jasmine.createSpy('persist').and.callFake(async value => { manifest = value; }),
      getBoardConfigMenu: async () => [{ key: 'Speed', children: [{ key: 'Speed', data: 'fast' }] }],
      getBlocklyProjectLoadStatus: jasmine.createSpy('blocklyStatus').and.throwError('Coder must not query Blockly readiness'),
      changeBoard: jasmine.createSpy('nativeSwitch').and.callFake(async value => {
        activeBoard = value.name;
        manifest.dependencies = { [value.name]: value.version };
      }),
    };
    service.coderRuntime = { getSession: () => session, build: jasmine.createSpy('coderPreprocess').and.resolveTo({}) };
    service.configService = { init: async () => {}, boardDict: { [target]: { version: '2' }, [board]: { version: '1' } } };
    service.builderService = { triggerPreprocess: jasmine.createSpy('blocklyPreprocess').and.throwError('Wrong preprocessor') };
    service.blocklyEditor = { setAiWritingActive: jasmine.createSpy('blocklyWrite').and.throwError('Wrong editor') };
    service.aiOperations = { setActive: jasmine.createSpy('aiActive') };
    service.electronService = {};
    return { service, session, manifest: () => manifest,
      execute: (operation: string, params = {}, path = '/coder') => service.executeOperation({ operation, params, path }) };
  }

  let originalFs: any;
  beforeEach(() => { originalFs = window['fs']; });
  afterEach(() => { window['fs'] = originalFs; });

  function installFixture() {
    const f = fixture();
    const request = { toolId: 'aily-coder-editor', tool: 'coder_library_install',
      context: { developmentMode: 'coder', workspaceRoot: '/coder' } };
    const attachment = { version: 1, root: '/coder', identity: { dev: '1', ino: '2', birthtimeNs: '3' } };
    window['fs'] = { captureProjectAttachment: () => attachment };
    const environment = { project: '/coder', status: 'completed', current: true, requestId: 'original', attachment };
    const library = { ready: true };
    const response = { ok: true, toolId: request.toolId, tool: request.tool,
      result: { ok: true, library, dependencyEnvironment: environment } };
    const recover = jasmine.createSpy('recover').and.resolveTo(true);
    const capture = jasmine.createSpy('capture').and.returnValue(recover);
    f.service.coderRuntime.captureLibraryInstallRecovery = capture;
    f.service.configService.isCoderProduct = () => true;
    const rpc = jasmine.createSpy('rpc').and.resolveTo(response);
    f.service.subappAgentBridgeService = { execute: rpc };
    return { request, response, environment, library, rpc, capture, recover,
      install: () => f.execute('subapp_agent_call', request) };
  }

  it('waits for Coder dependency recovery and preserves the original install history receipt', async () => {
    const f = installFixture();
    const result = await f.install();
    expect(f.capture).toHaveBeenCalledOnceWith('/coder');
    expect(f.capture).toHaveBeenCalledBefore(f.rpc);
    expect(f.rpc).toHaveBeenCalledBefore(f.recover);
    expect(f.recover).toHaveBeenCalledTimes(1);
    expect(result.result.projectDependencies.ready).toBeTrue();
    expect(result.result.dependencyEnvironment).toBe(f.environment);
    expect(result.result.library).toBe(f.library);
  });

  it('keeps install success distinct from a failed or unconfirmed project preparation', async () => {
    const f = installFixture();
    f.recover.and.rejectWith(new Error('old opening cancelled'));
    const result = await f.install();
    expect(result.ok).toBeTrue();
    expect(result.result.library.ready).toBeTrue();
    expect(result.result.dependencyEnvironment).toBe(f.environment);
    expect(result.result.projectDependencies.ready).toBeFalse();
    expect(result.result.projectDependencies.message).toContain('Do not repeat');
    expect(f.rpc).toHaveBeenCalledTimes(1);
  });

  it('ignores unrelated RPCs and refuses stale, wrong-project or unsuccessful install receipts', async () => {
    const f = installFixture();
    f.request.context.developmentMode = 'blockly';
    expect(await f.install()).toBe(f.response);
    f.request.context.developmentMode = 'coder';
    f.request.tool = 'coder_library_search';
    expect(await f.install()).toBe(f.response);
    expect(f.capture).not.toHaveBeenCalled();
    f.request.tool = f.response.tool;
    f.environment.current = false;
    expect((await f.install()).result.projectDependencies.ready).toBeFalse();
    f.environment.current = true;
    f.environment.project = '/other';
    expect((await f.install()).result.projectDependencies.ready).toBeFalse();
    f.environment.project = '/coder';
    f.environment.status = 'restored';
    expect((await f.install()).result.projectDependencies.ready).toBeFalse();
    f.environment.status = 'completed';
    f.environment.attachment = { ...f.environment.attachment, root: '/replaced' };
    expect((await f.install()).result.projectDependencies.ready).toBeFalse();
    f.library.ready = false;
    expect(await f.install()).toBe(f.response);
    expect(f.recover).not.toHaveBeenCalled();
  });

  it('reads board identity using Coder readiness even without Blockly state', async () => {
    const f = fixture();
    const result = await f.execute('get_board_config', { section: 'pins' });
    expect(result.ok).toBeTrue();
    expect(result.boardPackage).toBe(board);
    expect(f.service.projectService.getBlocklyProjectLoadStatus).not.toHaveBeenCalled();
  });

  it('persists Coder configuration and preprocesses through its own runtime', async () => {
    const f = fixture();
    const result = await f.execute('set_board_config', { config_key: 'Speed', config_value: 'fast' });
    expect(result.ok).toBeTrue();
    expect(result.preprocess_requested).toBeTrue();
    expect(f.manifest().projectConfig.Speed).toBe('fast');
    expect(f.service.coderRuntime.build).toHaveBeenCalledOnceWith('/coder', { preprocessOnly: true });
    expect(f.service.builderService.triggerPreprocess).not.toHaveBeenCalled();
  });

  it('reports persisted configuration honestly if Coder preprocessing fails', async () => {
    const f = fixture(); f.service.coderRuntime.build.and.rejectWith(new Error('SDK unavailable'));
    const result = await f.execute('set_board_config', { config_key: 'Speed', config_value: 'fast' });
    expect(result.ok).toBeFalse(); expect(result.persisted).toBeTrue();
    expect(result.reason).toBe('board_config_sync_failed');
    expect(result.message).toContain('SDK unavailable');
  });

  it('switches Coder through the native lifecycle without Blockly mutation or runtime sync', async () => {
    const f = fixture();
    const result = await f.execute('board_switch', { boardName: target, developmentMode: 'coder' });
    expect(result.ok).toBeTrue(); expect(result.developmentMode).toBe('coder');
    expect(result.boardPackage).toBe(target);
    expect(f.service.projectService.changeBoard).toHaveBeenCalledOnceWith({ name: target, version: '2' }, undefined);
    expect(f.session.project.syncCurrentBoardConfig).toHaveBeenCalledTimes(1);
    expect(f.service.blocklyEditor.setAiWritingActive).not.toHaveBeenCalled();
    expect(f.manifest().entry).toBe('firmware/app.cpp');
  });

  it('same-board Coder requests are idempotent and still attest readiness', async () => {
    const f = fixture();
    const result = await f.execute('board_switch', { boardName: board, developmentMode: 'coder' });
    expect(result.ok).toBeTrue(); expect(result.changed).toBeFalse();
    expect(f.service.projectService.changeBoard).not.toHaveBeenCalled();
  });

  it('rejects wrong mode, wrong project, busy and unready contexts before changing a board', async () => {
    const f = fixture();
    expect((await f.execute('board_switch', { boardName: target, developmentMode: 'blockly' })).reason).toBe('project_mode_mismatch');
    expect((await f.execute('board_switch', { boardName: target }, '/other')).ok).toBeFalse();
    f.session.busy = 'build';
    expect((await f.execute('board_switch', { boardName: target })).reason).toBe('project_operation_busy');
    expect((await f.execute('set_board_config', { config_key: 'Speed', config_value: 'fast' })).reason).toBe('project_operation_busy');
    f.session.busy = null; f.session.editorReady = false;
    expect((await f.execute('board_switch', { boardName: target })).reason).toBe('project_not_ready');
    expect(f.service.projectService.changeBoard).not.toHaveBeenCalled();
    expect(f.service.projectService.setPackageJson).not.toHaveBeenCalled();
  });

  it('still rejects Blockly workspace operations in Coder', async () => {
    const f = fixture();
    for (const operation of ['abs_projection', 'abs_apply', 'block_metadata_snapshot', 'library_runtime_sync']) {
      expect((await f.execute(operation)).reason).toBe('coder_operation_mismatch');
    }
  });
});
