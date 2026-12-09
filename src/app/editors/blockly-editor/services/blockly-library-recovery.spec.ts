import * as Blockly from 'blockly';
import { ArduinoGenerator } from '../components/blockly/generators/arduino/arduino';
import { Subject } from 'rxjs';
import { BlocklyService } from './blockly.service';
import { BlocklyGeneratorRuntimeService } from './blockly-generator-runtime.service';
import { BlocklyWorkspaceEditGate } from './blockly-workspace-edit-lease';
import { BlocklyDeclarativeBlockCatalog } from './blockly-declarative-block-catalog';
import { BlocklyProjectCodePreparation } from './prepared-project-code';
import { AbsReferenceContractCache } from '../../../integrations/blockly/abs/abs-reference-contract-cache';
import { BlocklyLibraryPackageService } from '@domain/dependencies/public-api';

describe('Blockly library failure recovery', () => {
  let service: any;
  let runtime: BlocklyGeneratorRuntimeService;
  let sources: Map<string, string>;
  let snapshots: Map<string, any>;
  const projectPath = '/project';
  const packagePath = (name: string) => `${projectPath}/node_modules/${name}`;
  const name = (suffix: string) => `@aily-project/lib-${suffix}`;
  const path = (suffix: string) => packagePath(name(suffix));
  const toolbox = (suffix: string) => service.toolbox.contents.find((item: any) => item.ailyLibraryName === name(suffix));

  beforeEach(() => {
    sources = new Map();
    snapshots = new Map();
    runtime = new BlocklyGeneratorRuntimeService();
    runtime.activate({ mode: 'arduino', projectPath, getWorkspace: () => null });
    service = Object.create(BlocklyService.prototype);
    Object.assign(service, {
      workspaceEditGate: new BlocklyWorkspaceEditGate(),
      declarativeBlocks: new BlocklyDeclarativeBlockCatalog(),
      buildCodePreparation: new BlocklyProjectCodePreparation(),
      projectCodePreparation: new BlocklyProjectCodePreparation(),
      pageReferenceContracts: new AbsReferenceContractCache(),
      generatorRuntime: runtime,
      translateService: { currentLang: 'en', instant: (key: string) => key },
      electronService: {
        pathJoin: (...parts: string[]) => parts.join('/'),
        exists: (file: string) => sources.has(file),
        readFile: (file: string) => sources.get(file),
      },
      blocklyLibraryPackageService: {
        getPackagePath: (_project: string, lib: string) => packagePath(lib),
        readLibraryPackage: (_project: string, lib: string) => snapshots.get(lib),
        validateLibraryPackage: () => ({ valid: true, errors: [], warnings: [] }),
      },
      noticeService: { update: jasmine.createSpy('notice') },
      loadedLibraries: new Set(), loadedLibraryInfos: new Map(), loadedGenerators: new Map(),
      libraryLoadTasks: new Map(), libraryLoadQueue: Promise.resolve(), libraryLoadEpoch: 0,
      failedLibraryLoads: new Map(),
      iconsMap: new Map(), blockDefinitionsMap: new Map(), blockTypeToLibMap: new Map(),
      runtimeDefinedLibraryBlockTypes: new Set(),
      libraryIntegrityFailureLogSignatures: new Map(), libraryIntegrityWarningLogSignatures: new Map(),
      loadLibraryFinishedLoadingSubject: new Subject(),
      toolbox: { kind: 'categoryToolbox', contents: [] },
      getProjectDocument: () => ({ schemaVersion: 3, activePageId: 'one', openedPageIds: ['one'],
        pages: [{ id: 'one', title: 'One', content: { blocks: { blocks: [] } } }], sharedModel: { procedureBlocks: [] } }),
      loadProjectDocument: jasmine.createSpy('restoreDocument'),
      loadProjectDocumentSettled: jasmine.createSpy('settledDocument').and.resolveTo(), setAiWritingActive() {},
      refreshToolboxFromContents: jasmine.createSpy('refreshToolbox'),
      requestCodeViewerRefresh: jasmine.createSpy('refreshCode'),
      ensureToolboxItemIds: () => {}, applyToolboxSortOrderToContents: () => {},
      checkLibraryIntegrity: () => ({ valid: true, errors: [] }),
      resolveLibraryLocalPath: (_project: string, lib: string) => lib === name('bad') ? '/source/local-library' : undefined,
    });
    spyOn(console, 'error');
  });

  afterEach(() => runtime.destroy());

  function library(suffix: string, source = `Arduino.forBlock.recovery_${suffix} = () => '${suffix}';`) {
    const lib = name(suffix);
    const root = path(suffix);
    snapshots.set(lib, {
      ref: { name: lib, path: root },
      paths: { generatorJs: `${root}/generator.js` },
      packageJson: { name: lib, version: '1.0.0' },
      blockJson: [{ type: `recovery_${suffix}`, message0: suffix, previousStatement: null, nextStatement: null }],
      toolboxRoot: { kind: 'category', name: suffix, contents: [{ kind: 'block', type: `recovery_${suffix}` }] },
    });
    sources.set(`${root}/generator.js`, source);
  }

  async function load(suffix: string) { await service.loadLibrary(name(suffix), projectPath); }

  it('settles a real missing-generator integrity failure while retaining its block display and exact diagnostics', async () => {
    library('missing_generator');
    const lib = name('missing_generator'), root = path('missing_generator');
    const snapshot = snapshots.get(lib);
    snapshot.paths = { ...snapshot.paths, packageJson: `${root}/package.json`,
      blockJson: `${root}/block.json`, toolboxJson: `${root}/toolbox.json` };
    snapshot.readErrors = [];
    snapshot.toolboxJson = snapshot.toolboxRoot;
    const packages: any = Object.create(BlocklyLibraryPackageService.prototype);
    packages.electronService = service.electronService;
    const validate = spyOn(packages, 'validateLibraryPackage').and.callThrough();
    Object.assign(service.blocklyLibraryPackageService, {
      validateLibraryPackage: packages.validateLibraryPackage.bind(packages),
      getPackagePaths: packages.getPackagePaths.bind(packages),
      getIntegrityFileSignature: packages.getIntegrityFileSignature.bind(packages),
    });
    service.checkLibraryIntegrity = (BlocklyService.prototype as any).checkLibraryIntegrity;
    expect(packages.validateLibraryPackage(snapshot, lib).valid).toBeTrue();

    sources.delete(snapshot.paths.generatorJs);
    const generator = runtime.getActiveGenerator() as ArduinoGenerator;
    const execute = spyOn(service, 'loadLibGenerator').and.callThrough();
    let settled = false;
    const loading = load('missing_generator').then(() => { settled = true; });
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(settled).toBeTrue();
    await loading;
    await expectAsync(service.whenLibraryLoadsSettled()).toBeResolved();
    expect(validate).toHaveBeenCalledWith(snapshot, lib);
    expect(execute).not.toHaveBeenCalled();
    expect(service.loadedLibraries.has(root)).toBeFalse();
    expect(service.loadedLibraryInfos.has(root)).toBeFalse();
    expect(service.libraryLoadTasks.size).toBe(0);
    expect(runtime.getActiveGenerator()).toBe(generator);
    expect(toolbox('missing_generator').ailyLibraryLoadFailed).toBeTrue();
    const failure = service.failedLibraryLoads.get(root);
    expect(failure.snapshot).toBe(snapshot);
    expect(failure.errors.length).toBe(1);
    expect(failure.errors[0]).toContain('generator.js');
    expect(failure.errors[0]).toContain(snapshot.paths.generatorJs);
    expect(failure.errors[0]).toContain('文件不存在');
    const workspace = new Blockly.Workspace();
    try {
      const block = workspace.newBlock('recovery_missing_generator');
      expect(block.type).toBe('recovery_missing_generator');
      expect(() => generator.forBlock[block.type](block, generator)).toThrowError(/加载失败.*[\s\S]*generator\.js/);
    } finally { workspace.dispose(); }
  });

  it('isolates execution failure, rolls back partial writes and still loads later libraries', async () => {
    library('before', `const sharedHealthyValue = 'before'; Arduino.forBlock.recovery_before = () => sharedHealthyValue;`);
    library('bad', `const failedLexical = 1; Arduino.forBlock.recovery_before = () => 'corrupt';
      Blockly.Msg.RECOVERY_LEAK = 'leak'; Blockly.Extensions.register('recovery_leak', function() {});
      missingRecoverySymbol;`);
    library('after', `const failedLexical = 2; Arduino.forBlock.recovery_after = () => String(failedLexical);`);
    await load('before');
    await expectAsync(load('bad')).toBeResolved();
    await load('after');

    const generator = runtime.getActiveGenerator() as ArduinoGenerator;
    expect(generator.forBlock['recovery_before']({ type: 'recovery_test' } as Blockly.Block, generator)).toBe('before');
    expect(generator.forBlock['recovery_after']({ type: 'recovery_test' } as Blockly.Block, generator)).toBe('2');
    expect(Blockly.Msg['RECOVERY_LEAK']).toBeUndefined();
    expect(Blockly.Extensions.isRegistered('recovery_leak')).toBeFalse();
    expect(service.loadedLibraries.has(path('bad'))).toBeFalse();
    expect(toolbox('bad').ailyLibraryLoadFailed).toBeTrue();
    expect(toolbox('bad').ailyIsLocalLibrary).toBeTrue();
    expect(toolbox('before').ailyLibraryLoadFailed).toBeFalse();
    expect(toolbox('after').ailyLibraryLoadFailed).toBeFalse();
    const workspace = new Blockly.Workspace();
    try {
      expect(workspace.newBlock('recovery_bad').type).toBe('recovery_bad');
      expect(() => generator.forBlock['recovery_bad']({ type: 'recovery_test' } as Blockly.Block, generator)).toThrowError(/加载失败/);
    } finally { workspace.dispose(); }
  });

  it('shows original error and local source context, then clears red state after repair', async () => {
    library('before');
    library('bad', 'const repairedBinding = 1; missingRecoverySymbol;');
    await load('before');
    await load('bad');
    expect(await service.retryLibrary(name('bad'), projectPath)).toBeFalse();
    const notice = service.noticeService.update.calls.mostRecent().args[0];
    expect(notice.detail).toContain('missingRecoverySymbol');
    expect(notice.detail).toContain(`${path('bad')}/generator.js`);
    expect(notice.detail).toContain('/source/local-library');
    expect(typeof notice.onRetry).toBe('function');

    sources.set(`${path('bad')}/generator.js`, `const repairedBinding = 2; Arduino.forBlock.recovery_bad = () => String(repairedBinding);`);
    expect(await service.retryLibrary(name('bad'), projectPath)).toBeTrue();
    expect(toolbox('bad').ailyLibraryLoadFailed).toBeFalse();
    expect(service.failedLibraryLoads.size).toBe(0);
    const generator = runtime.getActiveGenerator() as ArduinoGenerator;
    expect(generator.forBlock['recovery_bad']({ type: 'recovery_test' } as Blockly.Block, generator)).toBe('2');
    expect(service.loadProjectDocumentSettled).toHaveBeenCalled();
    expect(service.loadProjectDocument).not.toHaveBeenCalled();
  });

  it('retains multiple failed placeholders across repeated syntax and runtime failures', async () => {
    library('before');
    library('bad', 'const invalid = ;');
    library('second_bad', 'missingRecoverySymbol;');
    library('after');
    for (const suffix of ['before', 'bad', 'second_bad', 'after']) await load(suffix);
    expect(runtime.isActive()).toBeTrue();
    expect(service.loadedLibraries.size).toBe(2);
    expect(toolbox('bad').ailyLibraryLoadFailed).toBeTrue();
    expect(toolbox('second_bad').ailyLibraryLoadFailed).toBeTrue();
    expect(await service.retryLibrary(name('bad'), projectPath)).toBeFalse();
    expect(service.loadedLibraries.size).toBe(2);
    expect(toolbox('second_bad').ailyLibraryLoadFailed).toBeTrue();
  });

  it('shows multiple missing installations beside loaded libraries and retries only the chosen package', async () => {
    library('healthy_install_neighbor');
    await load('healthy_install_neighbor');
    let finish!: () => void;
    const ready = new Promise<void>(resolve => { finish = resolve; });
    const retryFirst = jasmine.createSpy('retry first installation').and.callFake(async () => {
      await ready;
      library('missing_install_first');
      await load('missing_install_first');
      return true;
    });
    const retrySecond = jasmine.createSpy('retry second installation').and.resolveTo(false);
    service.setMissingLibraryInstallFailure(name('missing_install_first'), projectPath, 'first version is absent', retryFirst);
    service.setMissingLibraryInstallFailure(name('missing_install_second'), projectPath, 'second version is absent', retrySecond);

    library('broken_runtime_neighbor', 'missingNeighborRecoverySymbol;');
    await load('broken_runtime_neighbor');
    expect(toolbox('missing_install_first').ailyLibraryLoadFailed).toBeTrue();
    expect(toolbox('missing_install_first').contents).toEqual([]);
    expect(toolbox('missing_install_second').ailyLibraryLoadFailed).toBeTrue();
    expect(toolbox('broken_runtime_neighbor').ailyLibraryLoadFailed).toBeTrue();
    expect(toolbox('healthy_install_neighbor').ailyLibraryLoadFailed).toBeFalse();

    const first = service.retryLibrary(name('missing_install_first'), projectPath);
    const duplicate = service.retryLibrary(name('missing_install_first'), projectPath);
    await Promise.resolve();
    expect(retryFirst).toHaveBeenCalledTimes(1);
    finish();
    expect(await Promise.all([first, duplicate])).toEqual([true, true]);
    expect(retrySecond).not.toHaveBeenCalled();
    expect(toolbox('missing_install_first').ailyLibraryLoadFailed).toBeFalse();
    expect(toolbox('missing_install_second').ailyLibraryLoadFailed).toBeTrue();
    expect(toolbox('broken_runtime_neighbor').ailyLibraryLoadFailed).toBeTrue();
    expect(toolbox('healthy_install_neighbor').ailyLibraryLoadFailed).toBeFalse();
  });

  it('keeps install diagnostics scoped to the still-current item and guards its notice retry', async () => {
    const retry = jasmine.createSpy('retry installation').and.rejectWith(new Error(
      'npm error No matching version found for @aily-project/lib-install_notice@1.0.0.\nAuthorization: Bearer private-value',
    ));
    service.setMissingLibraryInstallFailure(name('install_notice'), projectPath, 'original missing package', retry);
    expect(await service.retryLibrary(name('install_notice'), projectPath)).toBeFalse();
    const notice = service.noticeService.update.calls.mostRecent().args[0];
    expect(notice.projectPath).toBe(projectPath);
    expect(notice.detail).toContain('No matching version found');
    expect(notice.detail).not.toContain('private-value');

    service.clearMissingLibraryInstallFailure(name('install_notice'), projectPath);
    const reopened = jasmine.createSpy('retry in replacement view').and.resolveTo(false);
    service.setMissingLibraryInstallFailure(name('install_notice'), projectPath, 'reopened', reopened);
    notice.onRetry();
    await Promise.resolve();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(reopened).not.toHaveBeenCalled();
    expect(toolbox('install_notice').ailyLibraryLoadFailed).toBeTrue();
  });

  it('waits for settled native readback before acknowledging a repaired library', async () => {
    library('bad', 'missingRecoverySymbol;'); await load('bad');
    sources.set(`${path('bad')}/generator.js`, 'Arduino.forBlock.recovery_bad = () => "fixed";');
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    service.loadProjectDocumentSettled.and.callFake(async (_document, owner, check) => {
      check(); expect(service.isWorkspaceEditInProgress()).toBeTrue();
      await pending; owner.assertCurrent(); check();
    });
    const retry = service.retryLibrary(name('bad'), projectPath);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(service.noticeService.update.calls.allArgs().some(([notice]) => notice.state === 'done')).toBeFalse();
    finish(); expect(await retry).toBeTrue(); expect(service.isWorkspaceEditInProgress()).toBeFalse();
    expect(service.noticeService.update.calls.mostRecent().args[0].state).toBe('done');
  });

  it('does not replace a project after a retry changed its runtime', async () => {
    library('bad');
    spyOn(service, 'loadLibrary').and.callFake(async () => {
      runtime.rebuild({ projectPath }); service.loadedLibraries.add(path('bad'));
    });
    await expectAsync(service.retryLibrary(name('bad'), projectPath)).toBeRejectedWithError(/changed during library recovery/);
    expect(service.loadProjectDocumentSettled).not.toHaveBeenCalled();
    expect(service.noticeService.update).not.toHaveBeenCalled();
    expect(service.isWorkspaceEditInProgress()).toBeFalse();
  });

  it('retains quarantine and withholds readiness if automatic native recovery fails', async () => {
    library('bad', 'missingRecoverySymbol;'); runtime.markReady(projectPath);
    const ready = spyOn(runtime, 'markReady').and.callThrough();
    service.loadProjectDocumentSettled.and.rejectWith(new Error('native comments failed'));
    await expectAsync(load('bad')).toBeRejectedWithError('native comments failed');
    expect(ready).not.toHaveBeenCalled(); expect(runtime.isReady()).toBeFalse();
    expect(service.isWorkspaceEditInProgress()).toBeFalse(); expect(service.isWorkspaceRecoveryRequired()).toBeTrue();
    expect(service.loadProjectDocument).not.toHaveBeenCalled();
  });

  it('serializes concurrent loads while recovering and deduplicates one library', async () => {
    library('before'); library('bad', 'missingRecoverySymbol;'); library('after');
    await Promise.all([load('before'), load('bad'), load('after'), load('after')]);
    expect(runtime.isActive()).toBeTrue();
    expect(service.loadedLibraries.size).toBe(2);
    expect(service.toolbox.contents.filter((item: any) => item.ailyLibraryName === name('after')).length).toBe(1);
    expect(toolbox('bad').ailyLibraryLoadFailed).toBeTrue();
  });

  it('keeps integrity errors recoverable without rebuilding healthy runtime', async () => {
    library('before'); library('bad'); library('after');
    await load('before');
    const generator = runtime.getActiveGenerator();
    service.checkLibraryIntegrity = (snapshot: any) => snapshot.ref.name === name('bad')
      ? { valid: false, errors: ['generator.js:3: SyntaxError'] } : { valid: true, errors: [] };
    await load('bad'); await load('after');
    expect(runtime.getActiveGenerator()).toBe(generator);
    expect(toolbox('bad').ailyLibraryLoadFailed).toBeTrue();
    expect(service.loadedLibraries.size).toBe(2);
  });
});
