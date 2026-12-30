import { LibManagerComponent } from './lib-manager.component';
import { BlocklyLibraryPackageService } from '@domain/dependencies/public-api';
import { BlocklyService } from '../../services/blockly.service';

describe('Blockly local import admission and cold discovery', () => {
  const name = '@aily-project/lib-demo';
  const source = '/source';
  let files: Map<string, string>, packages: BlocklyLibraryPackageService, component: any, blockly: any, previous: any;
  const valid = () => {
    files.set('package.json', JSON.stringify({ name, version: '1.0.0' }));
    files.set('block.json', '[{"type":"demo_block","message0":"demo"}]');
    files.set('toolbox.json', '{"kind":"category","name":"demo","contents":[{"kind":"block","type":"demo_block"}]}');
    files.set('generator.js', 'Arduino.forBlock.demo_block = () => "";');
  };
  beforeEach(() => {
    previous = { path: window['path'], ipcRenderer: window['ipcRenderer'] };
    window['ipcRenderer'] = { invoke: async () => source };
    window['path'] = { relative: () => 'local-libraries/@aily-project/lib-demo' };
    files = new Map();
    valid();
    packages = new BlocklyLibraryPackageService({
      pathJoin: (...parts: string[]) => parts.join('/'),
      exists: (path: string) => files.has(path.split('/').pop()!),
      readFile: (path: string) => files.get(path.split('/').pop()!),
    } as any);
    blockly = Object.assign(Object.create(BlocklyService.prototype), {
      blocklyLibraryPackageService: packages, blockTypeToLibMap: new Map([['existing_type', { name: '@aily-project/lib-existing' }]]),
      getLibraryRuntimeSnapshot: () => ({ active: true, loadedLibraries: [name], toolboxLibraries: [name], failedLibraries: [] }),
    });
    component = Object.assign(Object.create(LibManagerComponent.prototype), {
      projectService: { currentProjectPath: '/project', captureCurrentProjectGuard: () => () => true,
        changeLibraries: jasmine.createSpy('change').and.resolveTo(), rebuildBlocklyRuntimeAfterLibraryChange: jasmine.createSpy('rebuild').and.resolveTo() },
      blocklyService: blockly,
      resolveImportedLibraryPath: () => '/project/local', electronService: { exists: () => false },
      copyLibraryToProject: jasmine.createSpy('copy').and.callFake((_path, _name, _guard, run) => run('/project/local')),
      localLibrarySyncService: { withManualImport: async (_root, _path, _current, run) => run() },
      translate: { instant: key => key }, operationFailures: { report: jasmine.createSpy('report') },
      message: { loading: () => {}, success: jasmine.createSpy('success') },
      libraries: { set: jasmine.createSpy('list') },
      libManagerService: { applyLocalization: value => value }, checkInstalled: async () => [],
    });
  });
  afterEach(() => Object.assign(window, previous));
  for (const [label, file, value] of [
    ['missing toolbox', 'toolbox.json', ''], ['null toolbox', 'toolbox.json', 'null'],
    ['null blocks', 'block.json', 'null'], ['invalid script', 'generator.js', 'if ('],
    ['invalid version', 'package.json', JSON.stringify({ name, version: 'not-semver' })],
    ['duplicate block', 'block.json', '[{"type":"existing_type"}]'],
    ['duplicate generator', 'generator.js', 'Arduino.forBlock["existing_type"] = () => "";'],
  ]) it(`refuses ${label} before copying or changing dependencies and accepts a corrected import`, async () => {
    if (value) files.set(file, value); else files.delete(file);
    await component.importLib();
    expect(component.copyLibraryToProject).not.toHaveBeenCalled();
    expect(component.projectService.changeLibraries).not.toHaveBeenCalled();
    expect(component.projectService.rebuildBlocklyRuntimeAfterLibraryChange).not.toHaveBeenCalled();
    expect(component.message.success).not.toHaveBeenCalled();
    expect(component.operationFailures.report).toHaveBeenCalledWith(jasmine.objectContaining({ stage: 'library-validation' }));
    expect(blockly.blockTypeToLibMap.get('existing_type').name).toBe('@aily-project/lib-existing');
    valid();
    await component.importLib();
    expect(component.projectService.changeLibraries).toHaveBeenCalledTimes(1);
    expect(component.message.success).toHaveBeenCalledTimes(1);
  });
  it('uses the runtime admitted by the dependency change without executing the generator a second time', async () => {
    await component.importLib();
    expect(component.projectService.changeLibraries).toHaveBeenCalledTimes(1);
    expect(component.projectService.rebuildBlocklyRuntimeAfterLibraryChange).not.toHaveBeenCalled();
    expect(component.message.success).toHaveBeenCalledTimes(1);
  });
  it('retries the retained runtime without dispatching another import, and rejects a stale action', async () => {
    let current = true;
    component.projectService.captureCurrentProjectGuard = () => () => current;
    component.projectService.changeLibraries.and.rejectWith(new Error('quarantined'));
    component.projectService.hasBlocklyRuntimeRecovery = () => true;
    const recover = component.projectService.recoverBlocklyRuntimeInPlace = jasmine.createSpy('recover')
      .and.resolveTo({ ready: true });
    await component.importLib();
    const notice = component.operationFailures.report.calls.mostRecent().args[0];
    expect(notice.exposeRetry).toBeTrue();
    await notice.retry();
    expect(recover).toHaveBeenCalledOnceWith('/project');
    expect(component.projectService.changeLibraries).toHaveBeenCalledTimes(1);
    current = false;
    await expectAsync(notice.retry()).toBeRejectedWithError(/工程已切换/);
    expect(recover).toHaveBeenCalledTimes(1);
  });
  it('permits same-owner reimport and generator references, but never reports a failed runtime as loaded', async () => {
    blockly.blockTypeToLibMap.set('demo_block', { name });
    files.set('generator.js', 'Arduino.forBlock.demo_block = Arduino.forBlock.existing_type;');
    blockly.getLibraryRuntimeSnapshot = () => ({ active: false, loadedLibraries: [], failedLibraries: [name] });
    await component.importLib();
    expect(component.copyLibraryToProject).toHaveBeenCalledTimes(1);
    expect(component.message.success).not.toHaveBeenCalled();
    expect(component.operationFailures.report).toHaveBeenCalledWith(jasmine.objectContaining({ stage: 'runtime-rebuild' }));
  });
  it('ignores orphan modules only against a matching saved lock and keeps shared, core, explicit and pending libraries', async () => {
    const deps = { [name]: '1.0.0' };
    const lock = { lockfileVersion: 3, packages: {
      '': { dependencies: { ...deps } }, ['node_modules/' + name]: { dependencies: { '@aily-project/lib-shared': '1' } },
      'node_modules/@aily-project/lib-shared': { version: '1.0.0' }, 'node_modules/@aily-project/lib-old': { extraneous: true },
    } };
    files.set('package.json', JSON.stringify({ dependencies: deps, ailyLocalLibrarySources: { '@aily-project/lib-local': '/original' } }));
    files.set('package-lock.json', JSON.stringify(lock));
    const service: any = packages;
    service.pathExists = () => true;
    service.isDirectory = path => path.endsWith('/@aily-project');
    service.readDirectoryNames = () => ['lib-demo', 'lib-core-a', 'lib-shared', 'lib-removed', 'lib-old', 'lib-local'];
    service.scanSingleLibraryPackage = (_path, id) => ({ name: id });
    const names = async (pending = false) => (await packages.scanInstalledLibraries('/project', pending)).map(lib => lib.name);
    expect(await names()).toEqual(['@aily-project/lib-core-a', name, '@aily-project/lib-local', '@aily-project/lib-shared']);
    expect((await names(true)).length).toBe(6);
    lock.packages[''].dependencies[name] = '2';
    files.set('package-lock.json', JSON.stringify(lock));
    expect((await names()).length).toBe(6);
    files.delete('package-lock.json');
    expect((await names()).length).toBe(6);
  });
});

describe('Blockly library manager operations during project recovery', () => {
  const packageName = '@aily-project/lib-gxepd2';
  const packageSpec = `${packageName}@1.6.9`;
  const projectPath = '/linkbit';

  function fixture() {
    const component = Object.create(LibManagerComponent.prototype);
    const current = jasmine.createSpy('current project').and.returnValue(true);
    const projectService = {
      currentProjectPath: projectPath,
      captureCurrentProjectGuard: () => current,
      tryRepairBlocklyLibraries: jasmine.createSpy('repair dependencies').and.resolveTo(true),
      changeLibraries: jasmine.createSpy('migrate live library state').and.resolveTo(),
      rebuildBlocklyRuntimeAfterLibraryChange: jasmine.createSpy('refresh ready runtime').and.resolveTo(),
      captureBlocklyLibraryRuntimeRetry: () => undefined,
    };
    const operationFailures = { report: jasmine.createSpy('report failure') };
    const workflowService = { startInstall: () => true, finishInstall: jasmine.createSpy('finish install') };
    Object.assign(component, {
      libraryOperationQueue: [{ type: 'install', lib: { name: packageName, version: '1.6.9' }, current }],
      libraryOperationStates: new Map([[packageName, 'installing']]),
      projectService, operationFailures, workflowService,
      message: { loading: () => {}, success: jasmine.createSpy('success') },
      translate: { instant: (key: string) => key },
      refreshCurrentLibraryList: jasmine.createSpy('refresh library list').and.resolveTo(),
      setDisplayedLibraryState: jasmine.createSpy('update visible library status'),
    });
    return { component, current, projectService, operationFailures, workflowService };
  }

  it('uses the version displayed by the catalog and skips a second runtime rebuild after repair', async () => {
    const { component, projectService, workflowService } = fixture();

    await component.processLibraryOperationQueue();

    expect(projectService.tryRepairBlocklyLibraries).toHaveBeenCalledOnceWith('install', [packageSpec]);
    expect(projectService.changeLibraries).not.toHaveBeenCalled();
    expect(projectService.rebuildBlocklyRuntimeAfterLibraryChange).not.toHaveBeenCalled();
    expect(component.refreshCurrentLibraryList).toHaveBeenCalledTimes(1);
    expect(workflowService.finishInstall).toHaveBeenCalledOnceWith(true, '');
  });

  it('retains the existing library transaction and refresh for a ready project', async () => {
    const { component, projectService } = fixture();
    projectService.tryRepairBlocklyLibraries.and.resolveTo(false);

    await component.processLibraryOperationQueue();

    expect(projectService.changeLibraries).toHaveBeenCalledOnceWith('install', [packageSpec]);
    expect(projectService.rebuildBlocklyRuntimeAfterLibraryChange).toHaveBeenCalledOnceWith(projectPath);
  });

  it('reports a failed repair without starting a second dependency transaction', async () => {
    const { component, projectService, operationFailures, workflowService } = fixture();
    const error = new Error('No matching version found');
    projectService.tryRepairBlocklyLibraries.and.rejectWith(error);

    await component.processLibraryOperationQueue();

    expect(projectService.changeLibraries).not.toHaveBeenCalled();
    expect(projectService.rebuildBlocklyRuntimeAfterLibraryChange).not.toHaveBeenCalled();
    expect(operationFailures.report).toHaveBeenCalledOnceWith(jasmine.objectContaining({
      projectPath, error, stage: 'dependency-change', target: { packageSpec },
    }));
    expect(workflowService.finishInstall).toHaveBeenCalledOnceWith(false, jasmine.stringMatching(/No matching version found/));
  });
});
