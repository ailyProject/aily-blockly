import { getBoardConfig, setBoardConfig } from './board-config-operation';

describe('board config build facts', () => {
  let previousPath: any;
  let previousFs: any;
  let previousEnv: any;
  beforeEach(() => {
    previousPath = window['path']; previousFs = window['fs']; previousEnv = window['env'];
    window['path'] = {
      getAppDataPath: () => '/app', join: (...parts: string[]) => parts.join('/'),
      isAbsolute: (path: string) => path.startsWith('/'), resolve: (path: string) => path,
      isDir: () => true,
    };
    window['fs'] = { existsSync: () => true, statSync: () => ({ _isFile: true, size: 1 }), readDirSync: () => [] };
    window['env'] = { get: async () => undefined };
  });
  afterEach(() => { window['path'] = previousPath; window['fs'] = previousFs; window['env'] = previousEnv; });

  function project() {
    return {
      currentProjectPath: '/project', currentBoardConfig: { core: 'test', compilerParam: '-b test:board' },
      getPackageJson: async () => ({ dependencies: { '@aily-project/board-test': '1' } }),
      getRuntimeBoardModule: () => '@aily-project/board-test',
      getBoardModule: async () => '@aily-project/board-test',
      getBoardDependencies: async () => ({ '@aily-project/sdk-test': '1.0.0' }),
      isAilyCodeProject: () => false,
      isCloudBuild: () => false,
      getBoardConfigMenu: jasmine.createSpy('menu').and.resolveTo([]),
    };
  }

  it('build-only inspection skips the board menu and uses current effective dependencies', async () => {
    const service = project();
    const result = await getBoardConfig(service as any, 'build');
    expect(result['ok']).toBeTrue();
    expect((result['buildEnvironment'] as any).artifacts[0].root).toBe('/app/sdk/test_1.0.0');
    expect(service.getBoardConfigMenu).not.toHaveBeenCalled();
  });

  it('reads Blockly compiler and tool payloads from the same configured roots as Builder', async () => {
    const service = project();
    service.getBoardDependencies = async () => ({
      '@aily-project/sdk-test': '1.0.0',
      '@aily-project/compiler-demo': '2.3.0',
      '@aily-project/tool-uploader': '1.0.0',
    });
    const overrides = {
      AILY_SDK_PATH: '/shared/sdk', AILY_COMPILERS_PATH: '/app/tools', AILY_TOOLS_PATH: '/app/tools',
    };
    window['env'].get = async (key: string) => overrides[key];
    const sdk = '/shared/sdk/test_1.0.0';
    const compiler = '/app/tools/demo@2.3.0';
    const uploader = '/app/tools/uploader@1.0-arduino2';
    const program = window['platform']?.isWindows ? 'program.exe' : 'program';
    const payload = uploader + '/bin/' + program;
    const files = new Set([sdk + '/boards.txt', sdk + '/platform.txt', payload]);
    const directories = new Set(['/app/tools', compiler, compiler + '/bin', uploader, uploader + '/bin']);
    window['fs'].existsSync = (path: string) => files.has(path) || directories.has(path);
    window['fs'].statSync = (path: string) => ({ _isFile: files.has(path), size: 1 });
    window['fs'].readDirSync = (path: string) => path === '/app/tools' ? ['uploader@1.0-arduino2']
      : path === uploader + '/bin' ? [program] : [];

    const inspect = async () => (await getBoardConfig(service as any, 'build'))['buildEnvironment'] as any;
    const facts = await inspect();
    expect(facts.artifacts.map(({ root, installed }) => [root, installed])).toEqual([
      [sdk, true], [compiler, true], [uploader, true],
    ]);
    expect(facts.searchRoots).toEqual([sdk, uploader]);
    directories.delete(compiler + '/bin');
    files.delete(payload);
    expect((await inspect()).artifacts.map(item => item.installed)).toEqual([true, false, false]);
    expect(service.getBoardConfigMenu).not.toHaveBeenCalled();
  });

  it('resolves Coder SDK aliases using Builder markers and current platform overrides', async () => {
    const service = project();
    service.isAilyCodeProject = () => true;
    service.getBoardDependencies = async () => ({
      '@aily-project/sdk-test': '1.0.0',
      '@aily-project/compiler-xpack-arm-none-eabi-gcc': '14.2.1',
      '@aily-project/tool-idf_esp32s3': '5.5.1',
    });
    const overrides = {
      AILY_SDK_PATH: '/shared/sdk', AILY_COMPILERS_PATH: '/shared/compiler', AILY_TOOLS_PATH: '/shared/tools',
    };
    window['env'].get = async (key: string) => overrides[key];
    const sdk = '/shared/sdk/test@1.0.0';
    const compiler = '/shared/compiler/xpack-arm-none-eabi-gcc@14.2.1-1.1';
    const tool = '/shared/tools/esp32-arduino-libs@5.5.1/esp32s3';
    const context = '/project/sketch/target-compile.json';
    const files = new Set([
      '/app/sdk/test_1.0.0/boards.txt', '/app/sdk/test_1.0.0/platform.txt',
      '/shared/sdk/test_1.0.0/boards.txt', sdk + '/boards.txt', sdk + '/platform.txt',
      tool + '/flags/includes', tool + '/flags/defines', context,
    ]);
    const directories = new Set(['/shared/tools', tool, compiler + '/bin']);
    window['fs'].existsSync = (path: string) => files.has(path) || directories.has(path);
    window['fs'].statSync = (path: string) => ({ _isFile: files.has(path), size: 1 });

    const result = await getBoardConfig(service as any, 'build');
    const facts = result['buildEnvironment'] as any;
    expect(facts.backend).toBe('local');
    expect(facts.status).toBe('available');
    expect(facts.artifacts.map(({ root, installed }) => [root, installed])).toEqual([
      [sdk, true], [compiler, true], [tool, true],
    ]);
    expect(facts.searchRoots).toEqual([sdk, tool]);
    expect(facts.targetCompileContext).toEqual(jasmine.objectContaining({ path: context, exists: true, readOnly: true }));

    service.isCloudBuild = () => true;
    const cloud = (await getBoardConfig(service as any, 'build'))['buildEnvironment'] as any;
    expect(cloud.backend).toBe('cloud');
    expect(cloud.status).toBe('unavailable');
    expect(cloud.searchRoots).toEqual([]);
    expect(cloud.targetCompileContext.exists).toBeTrue();
  });

  it('does not reuse a same-version SDK left in the former root after a Coder root change', async () => {
    const service = project();
    service.isAilyCodeProject = () => true;
    let selectedSdkRoot = '/old-sdk';
    window['env'].get = async (key: string) => key === 'AILY_SDK_PATH' ? selectedSdkRoot : undefined;
    const ready = new Set(['/old-sdk/test_1.0.0', '/app/sdk/test_1.0.0']);
    const directories = new Set([...ready, '/new-sdk/test_1.0.0', '/new-sdk/test@1.0.0']);
    window['fs'].existsSync = (path: string) => directories.has(path)
      || [...ready].some(root => path === root + '/platform.txt' || path === root + '/boards.txt')
      || path === '/new-sdk/test@1.0.0/boards.txt';

    const getFacts = async () => (await getBoardConfig(service as any, 'build'))['buildEnvironment'] as any;
    expect((await getFacts()).searchRoots).toEqual(['/old-sdk/test_1.0.0']);
    selectedSdkRoot = '/new-sdk';
    const result = await getFacts();
    expect(result.status).toBe('unavailable');
    expect(result.artifacts[0]).toEqual(jasmine.objectContaining({
      root: '/new-sdk/test_1.0.0', version: '1.0.0', installed: false,
    }));
    expect(result.searchRoots).toEqual([]);
    expect(result.targetCompileContext.exists).toBeFalse();
  });

  it('rejects relative platform overrides for both project modes, like preprocessing', async () => {
    const service = project();
    window['env'].get = async (key: string) => key === 'AILY_SDK_PATH' ? 'relative' : undefined;
    const blockly = (await getBoardConfig(service as any, 'build'))['buildEnvironment'] as any;
    expect(blockly.status).toBe('unavailable');
    expect(blockly.reason).toContain('AILY_SDK_PATH');
    expect(blockly.backend).toBeUndefined();
    service.isAilyCodeProject = () => true;
    const coder = (await getBoardConfig(service as any, 'build'))['buildEnvironment'] as any;
    expect(coder.status).toBe('unavailable');
    expect(coder.reason).toContain('AILY_SDK_PATH');
  });

  for (const coder of [false, true]) it('reports the declared MCU in every section without requiring an SDK; coder=' + coder, async () => {
    const service = project(); service.isAilyCodeProject = () => coder;
    service.currentBoardConfig = { core: 'other-sdk', compilerParam: '', mcu: 'esp32s3' } as any;
    service.getBoardDependencies = async () => ({} as any);
    window['fs'].existsSync = () => false;
    for (const section of ['all', 'build', 'pins']) {
      const result = await getBoardConfig(service as any, section);
      expect(result['ok']).toBeTrue();
      expect(result['mcu']).toBe('esp32s3');
    }
  });

  it('does not invent an MCU for a legacy board package', async () => {
    expect((await getBoardConfig(project() as any))['mcu']).toBeNull();
  });

  it('the existing all response retains configuration and adds facts without persisting defaults', async () => {
    const service = project();
    const result = await getBoardConfig(service as any);
    expect(result['config_items']).toEqual([]);
    expect(result['buildEnvironment']).toBeDefined();
    expect(service.getBoardConfigMenu).toHaveBeenCalledOnceWith({ persistDefaults: false });
  });

  it('reports unavailable facts instead of guessing SDK paths or failing unrelated board configuration', async () => {
    const service = project();
    service.getBoardDependencies = async () => { throw new Error('dependencies unavailable'); };
    const result = await getBoardConfig(service as any);
    expect(result['ok']).toBeTrue();
    expect((result['buildEnvironment'] as any).status).toBe('unavailable');
    expect(result['config_items']).toEqual([]);
  });

  it('does not mix build facts from a project switched during the query', async () => {
    const service = project();
    service.getBoardDependencies = async () => {
      service.currentProjectPath = '/other';
      return { '@aily-project/sdk-test': '2.0.0' };
    };
    const result = await getBoardConfig(service as any, 'build');
    expect(result['ok']).toBeFalse();
    expect(result['reason']).toBe('project_changed');
    expect(result['buildEnvironment']).toBeUndefined();
  });

  it('rejects a new manifest while the old board is still loaded, including pin-only reads', async () => {
    const service = project();
    service.getRuntimeBoardModule = () => '@aily-project/board-old';
    for (const section of ['all', 'build', 'pins']) {
      const result = await getBoardConfig(service as any, section);
      expect(result['ok']).toBeFalse();
      expect(result['reason']).toBe('board_state_mismatch');
      expect(result['buildEnvironment']).toBeUndefined();
    }
    expect(service.getBoardConfigMenu).not.toHaveBeenCalled();
  });

  it('pin-only reads attest identity without computing menus or build facts', async () => {
    const service = project();
    const result = await getBoardConfig(service as any, 'pins');
    expect(result['boardPackage']).toBe('@aily-project/board-test');
    expect(result['buildEnvironment']).toBeUndefined();
    expect(service.getBoardConfigMenu).not.toHaveBeenCalled();
  });

  it('retains Coder boardDependencies and legacy target lookup support', async () => {
    const service = project(); service.isAilyCodeProject = () => true;
    service.getPackageJson = async () => ({ boardDependencies: { '@aily-project/board-test': '1' } }) as any;
    expect((await getBoardConfig(service as any, 'pins'))['ok']).toBeTrue();
    service.getPackageJson = async () => ({}) as any;
    expect((await getBoardConfig(service as any, 'pins'))['ok']).toBeTrue();
  });

  function failedPinSynchronization(error: Error) {
    const service: any = project();
    const manifest = { dependencies: { '@aily-project/board-test': '1' }, projectConfig: { pnum: 'old' } };
    service.getPackageJson = async () => manifest;
    service.setPackageJson = jasmine.createSpy('persist selected config').and.resolveTo();
    service.getBoardConfigMenu.and.resolveTo([{ key: 'pnum', children: [
      { key: 'pnum', data: 'next', extra: { syncPinConfig: true } },
    ] }]);
    service.syncBoardPinConfig = jasmine.createSpy('sync pins').and.rejectWith(error);
    const builder: any = { triggerPreprocess: jasmine.createSpy('preprocess') };
    return { service, builder };
  }

  it('returns the original unknown save receipt and safe failure facts without replaying pin synchronization', async () => {
    const receipt = { version: 1, requestId: 'ui-save-original', project: '/project',
      operation: 'project_save', state: 'unknown' };
    const error = Object.assign(new Error('Observe the original save request'), {
      code: 'PROJECT_SAVE_RECEIPT_UNKNOWN', partial: true,
      saveReceipt: { ...receipt, capability: 'private-retry-token' },
      capability: 'do-not-forward', requestId: 'must-not-replace-original',
    });
    const { service, builder } = failedPinSynchronization(error);
    const result = await setBoardConfig(service, builder, {} as any, { config_key: 'pnum', config_value: 'next' });
    expect(result['ok']).toBeFalse();
    expect(result['persisted']).toBeTrue();
    expect(result['reason']).toBe('board_config_sync_failed');
    expect(result['code']).toBe('PROJECT_SAVE_RECEIPT_UNKNOWN');
    expect(result['saveReceipt']).toEqual(receipt);
    expect(result['partial']).toBeTrue();
    expect(result['capability']).toBeUndefined();
    expect(result['requestId']).toBeUndefined();
    expect(service.setPackageJson).toHaveBeenCalledTimes(1);
    expect(service.syncBoardPinConfig).toHaveBeenCalledTimes(1);
    expect(builder.triggerPreprocess).not.toHaveBeenCalled();
  });

  it('does not forward a foreign save receipt or malformed failure facts', async () => {
    const error = Object.assign(new Error('Invalid foreign save failure'), {
      code: 123, partial: 'true', saveReceipt: { version: 1, requestId: 'other-request', project: '/other',
        operation: 'project_save', state: 'unknown', capability: 'private-token' },
    });
    const { service, builder } = failedPinSynchronization(error);
    const result = await setBoardConfig(service, builder, {} as any, { config_key: 'pnum', config_value: 'next' });
    expect(result['ok']).toBeFalse();
    expect(result['code']).toBeUndefined();
    expect(result['saveReceipt']).toBeUndefined();
    expect(result['partial']).toBeUndefined();
    expect(service.syncBoardPinConfig).toHaveBeenCalledTimes(1);
    expect(builder.triggerPreprocess).not.toHaveBeenCalled();
  });
});
