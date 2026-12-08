import { LibManagerComponent } from './lib-manager.component';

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
