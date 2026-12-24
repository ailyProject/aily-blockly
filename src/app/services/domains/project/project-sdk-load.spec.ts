import { ProjectService } from './project.service';

describe('board configuration menu SDK readiness', () => {
  const sdkPath = '/app/sdk/esp32_3.3.10';
  const boardsPath = `${sdkPath}/boards.txt`;
  let oldPath: any, oldFs: any, oldEnv: any;
  let existingPaths: Set<string>;
  let errorLog: jasmine.Spy, warningLog: jasmine.Spy;

  beforeEach(() => {
    oldPath = window['path']; oldFs = window['fs']; oldEnv = window['env'];
    existingPaths = new Set([sdkPath, boardsPath]);

    window['path'] = { getAppDataPath: () => '/app', join: (...parts: string[]) => parts.join('/'),
      isExists: (path: string) => existingPaths.has(path) };

    window['env'] = { get: async () => '/app/sdk' };

    window['fs'] = {
      existsSync: (path: string) => existingPaths.has(path),
      readFileSync: jasmine.createSpy('read boards.txt').and.returnValue([
        'esp32s3.name=ESP32S3 Dev Module',
        'esp32s3.menu.CDCOnBoot.default=Disabled',
        'esp32s3.menu.CDCOnBoot.default.build.cdc_on_boot=0',
        'esp32s3.menu.CDCOnBoot.cdc=Enabled',
        'esp32s3.menu.CDCOnBoot.cdc.build.cdc_on_boot=1',
      ].join('\n')),
    };

    errorLog = spyOn(console, 'error');
    warningLog = spyOn(console, 'warn');
  });

  afterEach(() => {
    window['path'] = oldPath; window['fs'] = oldFs; window['env'] = oldEnv;
  });

  function fixture() {
    const service: any = Object.create(ProjectService.prototype);

    // 原型夹具也需提供工程和后端身份，保留菜单异步过程中的上下文变更校验。
    service.currentProjectPathSubject = { value: '/project' };
    service.configService = { data: { compile: { backend: 'local' } }, getCompileSettingsKey: () => 'local' };
    const manifest: any = { projectConfig: { CDCOnBoot: 'cdc' } };
    service.isAilyCodeProject = () => false;
    service.currentBoardConfig = { type: 'esp32:esp32:esp32s3' };

    service.currentBoardMenuConfig = [
      { name: 'USB CDC On Boot', key: 'CDCOnBoot', children: [], extra: { selectFirstByDefault: true } },
      {
        name: 'Board variant', key: 'Variant', extra: { selectFirstByDefault: true, syncPinConfig: true },
        children: [{ name: 'Default variant', data: 'default', extra: { build: { variant: 'esp32s3' } } }],
      },
    ];

    service.currentBoardPinConfig = { board: 'saved-board', variant: 'saved-variant', variant_h: null };
    service.electronService = { pathJoin: (...parts: string[]) => parts.join('/') };
    service.translate = { instant: () => 'SDK is not ready' };
    service.getPackageJson = jasmine.createSpy('get package').and.resolveTo(manifest);

    service.getBoardDependencies = jasmine.createSpy('get dependencies').and.resolveTo({
      '@aily-project/sdk-esp32': '3.3.10',
    });

    service.setPackageJson = jasmine.createSpy('set package').and.resolveTo();
    service.syncBoardPinConfig = jasmine.createSpy('sync pins').and.resolveTo();

    return { service, manifest };
  }

  function expectUnavailableMenu(menu: any[], service: any, manifest: any) {
    expect(menu).toContain(jasmine.objectContaining({
      name: 'PROJECT.SDK_CONFIG_NOT_READY', tooltip: 'SDK is not ready', disabled: true,
    }));

    expect(menu.find(item => item.name === 'PROJECT.SDK_CONFIG_NOT_READY').key).toBeFalsy();

    expect(menu.find(item => item.key === 'CDCOnBoot')).toEqual(jasmine.objectContaining({
      disabled: true, tooltip: 'SDK is not ready', children: [],
    }));

    const staticMenu = menu.find(item => item.key === 'Variant');

    expect(staticMenu.disabled).toBeFalsy();
    expect(staticMenu.children[0].data).toBe('default');
    expect(manifest).toEqual({ projectConfig: { CDCOnBoot: 'cdc' } });
    expect(service.currentBoardPinConfig).toEqual({ board: 'saved-board', variant: 'saved-variant', variant_h: null });
    expect(service.setPackageJson).not.toHaveBeenCalled();
    expect(service.syncBoardPinConfig).not.toHaveBeenCalled();
  }

  it('keeps available static options and saved CDC selection until the SDK is ready on a later open', async () => {
    const { service, manifest } = fixture();

    existingPaths.clear();
    expectUnavailableMenu(await service.getBoardConfigMenu(), service, manifest);
    expectUnavailableMenu(await service.getBoardConfigMenu(), service, manifest);
    expect(errorLog).not.toHaveBeenCalled();
    expect(warningLog).toHaveBeenCalled();
    expect(window['fs'].readFileSync).not.toHaveBeenCalled();
    existingPaths.add(sdkPath); existingPaths.add(boardsPath);

    const readyMenu = await service.getBoardConfigMenu();

    expect(readyMenu.some((item: any) => item.name === 'PROJECT.SDK_CONFIG_NOT_READY')).toBeFalse();

    const cdc = readyMenu.find((item: any) => item.key === 'CDCOnBoot');

    expect(cdc.disabled).toBeFalsy();

    expect(cdc.children.map((child: any) => [child.data, child.check])).toEqual([
      ['default', false], ['cdc', true],
    ]);

    expect(errorLog).not.toHaveBeenCalled();
  });

  it('leaves runtime CDC projection undecided before the local SDK is installed', async () => {
    const { service } = fixture();
    const board = { type: 'esp32:esp32:esp32s3', core: 'esp32', cdcSerialPort: [{}] };
    existingPaths.clear();
    expect(await service.isCdcOnBootEnabledForProject(board, undefined, null, { optionalSdk: true })).toBeUndefined();
    expect(errorLog).not.toHaveBeenCalled();
    expect(warningLog).toHaveBeenCalled();
    existingPaths.add(sdkPath);
    existingPaths.add(boardsPath);
    expect(await service.isCdcOnBootEnabledForProject(board, undefined, null, { optionalSdk: true })).toBeTrue();
  });

  function cdcFixture() {
    const { service, manifest } = fixture();
    delete manifest.projectConfig.CDCOnBoot;
    const board = { type: 'esp32:esp32:target', core: 'esp32:esp32', cdcSerialPort: [['USB', 'Serial']] };
    service.currentBoardConfig = board;
    service.currentBoardMenuConfig = [{ key: 'CDCOnBoot', children: [] }];
    service.runtimeBoardModules = new WeakMap();
    const applyCdc = jasmine.createSpy('apply CDC');
    Object.defineProperty(service, 'application', { value: { applyCdcSerialPortOverrides: applyCdc } });
    const sdk = (lines: string[]) => window['fs'].readFileSync.and.returnValue(['target.name=Test', ...lines].join('\n'));
    sdk([
      'target.build.cdc_on_boot=0',
      'target.menu.CDCOnBoot.first=USB',
      'target.menu.CDCOnBoot.first.build.cdc_on_boot=1',
      'target.menu.CDCOnBoot.alternate=UART',
      'target.menu.CDCOnBoot.alternate.build.cdc_on_boot=0',
    ]);
    return { service, manifest, board, applyCdc, sdk };
  }

  it('uses the first SDK menu flag for the runtime and upload without persisting the default', async () => {
    const { service, board, manifest, applyCdc } = cdcFixture();
    const menu = await service.getBoardConfigMenu({ persistDefaults: false });
    expect(menu[0].children.find(child => child.check).data).toBe('first');
    const runtime = await service.resolveBoardConfigForRuntime(board, null);
    expect(applyCdc).toHaveBeenCalledOnceWith(runtime, true);
    expect(await service.isCdcOnBootEnabledForProject(board)).toBeTrue();
    expect(manifest.projectConfig).toEqual({});
    expect(service.setPackageJson).not.toHaveBeenCalled();
    expect(service.syncBoardPinConfig).not.toHaveBeenCalled();
  });

  it('respects a disabled first option, a saved override and an explicit selection in that order', async () => {
    const { service, board, manifest, sdk } = cdcFixture();
    sdk([
      'target.build.cdc_on_boot=1',
      'target.menu.CDCOnBoot.cdc=Disabled',
      'target.menu.CDCOnBoot.cdc.build.cdc_on_boot=0',
      'target.menu.CDCOnBoot.default=Enabled',
      'target.menu.CDCOnBoot.default.build.cdc_on_boot=1',
    ]);
    expect(await service.isCdcOnBootEnabledForProject(board)).toBeFalse();
    manifest.projectConfig.CDCOnBoot = 'default';
    expect(await service.isCdcOnBootEnabledForProject(board)).toBeTrue();
    expect(await service.isCdcOnBootEnabledForProject(board, 'cdc')).toBeFalse();
    expect(await service.isCdcOnBootEnabledForProject(board, 'unknown')).toBeFalse();
    expect(manifest.projectConfig).toEqual({ CDCOnBoot: 'default' });
  });

  it('inherits the SDK base flag for a valid option without an override, never for an invalid selection', async () => {
    const { service, board, sdk } = cdcFixture();
    sdk(['target.build.cdc_on_boot=1', 'target.menu.CDCOnBoot.auto=Automatic']);
    expect(await service.isCdcOnBootEnabledForProject(board)).toBeTrue();
    expect(await service.isCdcOnBootEnabledForProject(board, 'auto')).toBeTrue();
    expect(await service.isCdcOnBootEnabledForProject(board, 'missing')).toBeFalse();
  });

  it('resolves local CDC before menu loading and keeps the original ports while the SDK is unavailable', async () => {
    const { service, board, manifest, applyCdc, sdk } = cdcFixture();
    service.currentBoardMenuConfig = [];
    delete manifest.projectConfig;
    existingPaths.clear();
    await service.resolveBoardConfigForRuntime(board, null);
    expect(applyCdc).not.toHaveBeenCalled();
    existingPaths.add(sdkPath);
    existingPaths.add(boardsPath);
    expect(await service.isCdcOnBootEnabledForProject(board)).toBeTrue();
    sdk(['target.build.cdc_on_boot=1']);
    expect(await service.isCdcOnBootEnabledForProject(board)).toBeTrue();
    sdk(['target.build.cdc_on_boot=0']);
    expect(await service.isCdcOnBootEnabledForProject(board)).toBeFalse();
    expect(manifest.projectConfig).toBeUndefined();
    expect(service.setPackageJson).not.toHaveBeenCalled();
  });

  it('restores the local CDC projection when dependencies resynchronize the active Blockly board', async () => {
    const { service, board, manifest, applyCdc } = cdcFixture();
    const previous = window['boardConfig'];
    try {
      service.getBoardJson = async () => board;
      service.boardConfigUpdatedSubject = { next: jasmine.createSpy('published board') };
      expect(await service.syncCurrentBoardConfig()).toBeTrue();
      expect(applyCdc).toHaveBeenCalledOnceWith(service.currentBoardConfig, true);
      expect(service.currentBoardConfig).not.toBe(board);
      expect(window['boardConfig']).toBe(service.currentBoardConfig);
      expect(service.boardConfigUpdatedSubject.next).toHaveBeenCalledOnceWith(service.currentBoardConfig);
      manifest.projectConfig.CDCOnBoot = 'alternate';
      expect(await service.syncCurrentBoardConfig()).toBeTrue();
      expect(applyCdc).toHaveBeenCalledWith(service.currentBoardConfig, false);
      expect(service.setPackageJson).not.toHaveBeenCalled();
    } finally {
      window['boardConfig'] = previous;
    }
  });

  it('does not persist menu defaults when the SDK directory exists but boards.txt is missing', async () => {
    const { service, manifest } = fixture();

    existingPaths.delete(boardsPath);
    expectUnavailableMenu(await service.getBoardConfigMenu(), service, manifest);
    expect(errorLog).not.toHaveBeenCalled();
    expect(window['fs'].readFileSync).not.toHaveBeenCalled();
  });

  it('loads board options from the exact alternate SDK directory', async () => {
    const { service } = fixture();
    existingPaths = new Set(['/app/sdk/esp32@3.3.10', '/app/sdk/esp32@3.3.10/boards.txt', '/app/sdk/esp32_3.3.9']);

    const menu = await service.getBoardConfigMenu();

    expect(menu.find((item: any) => item.key === 'CDCOnBoot').disabled).toBeFalsy();
    expect(window['fs'].readFileSync).toHaveBeenCalledWith('/app/sdk/esp32@3.3.10/boards.txt', 'utf8');
  });

  it('reads ready SDK options and keeps normal default persistence and pin synchronization', async () => {
    const { service, manifest } = fixture();
    const menu = await service.getBoardConfigMenu({ persistDefaults: true });

    expect(window['fs'].readFileSync).toHaveBeenCalledOnceWith(boardsPath, 'utf8');

    expect(menu.find((item: any) => item.key === 'CDCOnBoot').children).toContain(jasmine.objectContaining({
      name: 'Enabled', data: 'cdc', check: true,
    }));

    expect(manifest.projectConfig).toEqual({ CDCOnBoot: 'cdc', Variant: 'default' });
    expect(service.setPackageJson).toHaveBeenCalledOnceWith(manifest);

    expect(service.syncBoardPinConfig).toHaveBeenCalledOnceWith(jasmine.objectContaining({
      key: 'Variant', data: 'default',
    }));

    expect(errorLog).not.toHaveBeenCalled();
  });

  it('preserves static-board defaults without showing an SDK warning when no SDK is declared', async () => {
    const { service, manifest } = fixture();

    service.getBoardDependencies.and.resolveTo({});

    service.currentBoardMenuConfig = service.currentBoardMenuConfig.filter((item: any) => item.key === 'Variant');

    const menu = await service.getBoardConfigMenu({ persistDefaults: true });

    expect(menu.length).toBe(1);
    expect(menu[0].disabled).toBeFalsy();
    expect(manifest.projectConfig).toEqual({ CDCOnBoot: 'cdc', Variant: 'default' });
    expect(service.setPackageJson).toHaveBeenCalledOnceWith(manifest);
    expect(service.syncBoardPinConfig).toHaveBeenCalledTimes(1);
    expect(window['fs'].readFileSync).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
    expect(warningLog).not.toHaveBeenCalled();
  });

  it('retains the original read error for diagnosis without writing fallback configuration', async () => {
    const { service, manifest } = fixture();
    const readError = new Error('EACCES: permission denied reading boards.txt');

    window['fs'].readFileSync.and.throwError(readError);
    expectUnavailableMenu(await service.getBoardConfigMenu(), service, manifest);

    const diagnostics = [...warningLog.calls.allArgs(), ...errorLog.calls.allArgs()];

    expect(diagnostics.some(args => args.includes(readError))).toBeTrue();
  });

  it('offers same-MCU SDK variants without changing the saved selection or crossing FQBNs', async () => {
    const { service, manifest } = fixture();

    service.currentBoardConfig = { type: 'STMicroelectronics:stm32:GenF4' };

    service.currentBoardMenuConfig = [{
      name: 'STM32.BOARD', key: 'pnum', children: [],
      extra: { optionNameIncludes: 'F407VG', selectFirstByDefault: true, syncPinConfig: true },
    }];

    service.getBoardDependencies.and.resolveTo({ '@aily-project/sdk-stm32': '3.0.0' });

    window['fs'].readFileSync.and.returnValue([
      'GenF4.name=Generic STM32F4 series',
      'GenF4.menu.pnum.BLACK_F407VG=Black F407VG',
      'GenF4.menu.pnum.BLACK_F407VG.build.variant=STM32F4xx/F407V(E-G)T_F417V(E-G)T',
      'GenF4.menu.pnum.BLACK_F407VG.build.variant_h=variant_BLACK_F407VX.h',
      'GenF4.menu.pnum.DIYMORE_F407VGT=DIYMORE STM32F407VGT',
      'GenF4.menu.pnum.DIYMORE_F407VGT.build.variant=STM32F4xx/F407V(E-G)T_F417V(E-G)T',
      'GenF4.menu.pnum.DIYMORE_F407VGT.build.board=DIYMORE_F407VGT',
      'GenF4.menu.pnum.DIYMORE_F407VGT.build.variant_h=variant_{build.board}.h',
      'GenF4.menu.pnum.GENERIC_F407VGTX=Generic F407VGTx',
      'GenF4.menu.pnum.GENERIC_F407VGTX.build.variant=STM32F4xx/F407V(E-G)T_F417V(E-G)T',
      'GenF4.menu.pnum.GENERIC_F401RETX=Generic F401RETx',
      'Disco.name=Discovery',
      'Disco.menu.pnum.DISCO_F407VG=STM32F4DISCOVERY',
    ].join('\n'));

    existingPaths.add('/app/sdk/stm32_3.0.0');
    existingPaths.add('/app/sdk/stm32_3.0.0/boards.txt');

    const variantsAndHeaders = [
      ['BLACK_F407VG', 'variant_BLACK_F407VX.h'],
      ['DIYMORE_F407VGT', 'variant_DIYMORE_F407VGT.h'],
      ['GENERIC_F407VGTX', 'variant_generic.h'],
    ];

    for (const [selected, variantHeader] of variantsAndHeaders) {
      manifest.projectConfig = { pnum: selected };

      const menu = await service.getBoardConfigMenu();
      const variants = menu.find((item: any) => item.key === 'pnum').children;

      expect(variants.map((child: any) => child.data)).toEqual(variantsAndHeaders.map(([value]) => value));
      expect(variants.filter((child: any) => child.check).map((child: any) => child.data)).toEqual([selected]);

      expect(variants.find((child: any) => child.data === selected).extra.build).toEqual({
        variant: 'STM32F4xx/F407V(E-G)T_F417V(E-G)T',
        variant_h: variantHeader,
      });

      expect(service.currentBoardPinConfig).toEqual({ board: 'saved-board', variant: 'saved-variant', variant_h: null });
      expect(manifest.projectConfig).toEqual({ pnum: selected });
    }

    expect(window['fs'].readFileSync).toHaveBeenCalledWith('/app/sdk/stm32_3.0.0/boards.txt', 'utf8');
    expect(service.setPackageJson).not.toHaveBeenCalled();
    expect(service.syncBoardPinConfig).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  });
});
