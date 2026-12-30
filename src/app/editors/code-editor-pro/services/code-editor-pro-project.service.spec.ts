import { CodeEditorProProjectService } from './code-editor-pro-project.service';

describe('CodeEditorProProjectService host paths', () => {
  const projectPath = '/Users/Dev/Documents/Coder-Project';
  let service: CodeEditorProProjectService, handlers: Map<string, (action?: any) => any>, project: any, bridge: any;
  let buildInfo: { updateCodeHash: jasmine.Spy }, failures: { report: jasmine.Spy; captureProjectResolution: jasmine.Spy };

  beforeEach(() => {
    handlers = new Map();
    const actions = { listen: (name: string, handler: (action?: any) => any) => handlers.set(name, handler), unlisten: () => undefined };
    project = {
      currentProjectPath: projectPath,
      assertActiveProjectDirectory: jasmine.createSpy('assertDirectory'),
      hasUnsavedLibraryChanges: jasmine.createSpy('libraryStatus').and.resolveTo(false),
      saveLibraryChanges: jasmine.createSpy('librarySave').and.resolveTo(),
      isAilyCodeProject: jasmine.createSpy('isAilyCodeProject').and.returnValue(true),
      captureCurrentProjectGuard: () => () => project.currentProjectPath === projectPath,
    };
    buildInfo = { updateCodeHash: jasmine.createSpy('updateCodeHash').and.resolveTo() };
    failures = { report: jasmine.createSpy('report'), captureProjectResolution: jasmine.createSpy('capture') };
    service = new CodeEditorProProjectService(actions as any, project, buildInfo as any, failures as any);
    service.init();
    bridge = { saveAll: jasmine.createSpy('saveAll').and.resolveTo({ ok: true }), hasUnsavedChanges: jasmine.createSpy('dirty').and.resolveTo(false) };
    service.registerPersistenceBridge(projectPath, bridge);
  });

  it('checks unsaved libraries with the registered path spelling', async () => {
    expect(await handlers.get('project-check-unsaved')!()).toEqual({ hasUnsavedChanges: false });
    expect(project.hasUnsavedLibraryChanges).toHaveBeenCalledOnceWith(projectPath);
  });

  it('checks the opening identity even when the tab is inactive and the replacement predates save-all', async () => {
    project.currentProjectPath = '/another';
    project.assertActiveProjectDirectory.and.throwError('folder replaced');
    await expectAsync(service.saveAllOpenProjects()).toBeRejectedWithError('folder replaced');
    expect(project.assertActiveProjectDirectory).toHaveBeenCalledOnceWith(projectPath);
    expect(bridge.saveAll).not.toHaveBeenCalled();
    expect(project.saveLibraryChanges).not.toHaveBeenCalled();
    project.assertActiveProjectDirectory.and.stub();
    await service.saveAllOpenProjects();
    expect(bridge.saveAll).toHaveBeenCalledTimes(1);
  });

  it('saves every open project with the registered path spelling', async () => {
    await service.saveAllOpenProjects();
    expect(bridge.saveAll).toHaveBeenCalledTimes(1);
    expect(project.saveLibraryChanges).toHaveBeenCalledOnceWith(projectPath);
    expect(project.isAilyCodeProject).toHaveBeenCalledOnceWith(projectPath);
  });

  it('matches a differently cased request but publishes with the registered path', async () => {
    await service.saveAll(projectPath.toLowerCase() + '/');
    expect(project.saveLibraryChanges).toHaveBeenCalledOnceWith(projectPath);
  });

  it('resolves the same directory warning after a complete shortcut save, never after a partial save', async () => {
    project.assertActiveProjectDirectory.and.throwError(Object.assign(new Error('moved'), { code: 'PROJECT_VIEW_ATTACHMENT_CHANGED' }));
    await expectAsync(service.saveAll()).toBeRejectedWithError('moved');
    expect(failures.report).toHaveBeenCalledWith(jasmine.objectContaining({
      stage: 'project-attachment', projectPath, target: undefined,
    }));
    expect(bridge.saveAll).not.toHaveBeenCalled();
    const resolve = jasmine.createSpy('resolve');
    failures.captureProjectResolution.and.returnValue(resolve);
    project.assertActiveProjectDirectory.and.stub();
    buildInfo.updateCodeHash.and.rejectWith(new Error('hash failed'));
    await expectAsync(service.saveAll()).toBeRejectedWithError('hash failed');
    expect(resolve).not.toHaveBeenCalled();
    buildInfo.updateCodeHash.and.resolveTo();
    await service.saveAll();
    expect(failures.captureProjectResolution).toHaveBeenCalledWith('project_save', 'project-attachment', projectPath);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('reports unconfirmed editor writes with their native save stage and skips later writes', async () => {
    bridge.saveAll.and.resolveTo({ ok: true, dirtyBefore: 2, dirtyAfter: 1 });
    const result = await handlers.get('project-save')!({ payload: { path: projectPath } });
    expect(result.coderSave).toEqual({ stage: 'editor-buffer', editorSaved: false, failureReported: true });
    expect(failures.report.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({
      stage: 'editor-buffer', target: { editorSaved: false, dirtyBefore: 2, dirtyAfter: 1 },
    }));
    expect(failures.report.calls.mostRecent().args[0].retry).toBeUndefined();
    expect(project.saveLibraryChanges).not.toHaveBeenCalled();
  });

  it('continues after a code hash failure without saving the editor or libraries again', async () => {
    const previous = window['fs'];
    window['fs'] = { captureProjectAttachment: () => ({ version: 1, root: projectPath, identity: { dev: '1', ino: '5', birthtimeNs: '9' } }) };
    try {
      buildInfo.updateCodeHash.and.rejectWith(new Error('hash failed'));
      await expectAsync(service.saveAll()).toBeRejectedWithError('hash failed');
      const failure = failures.report.calls.mostRecent().args[0];
      expect(failure).toEqual(jasmine.objectContaining({ stage: 'code-hash', target: { editorSaved: true }, retry: jasmine.any(Function) }));
      buildInfo.updateCodeHash.and.resolveTo();
      await failure.retry();
      expect(buildInfo.updateCodeHash).toHaveBeenCalledTimes(2);
      expect(bridge.saveAll).toHaveBeenCalledTimes(1);
      expect(project.saveLibraryChanges).toHaveBeenCalledTimes(1);
    } finally { window['fs'] = previous; }
  });

  it('rejects dirty Coder History buffers before reserving a new project', async () => {
    const previousPath = window['path'];
    window['path'] = { relative: (from: string, to: string) => to.slice(from.length + 1), isAbsolute: value => value.startsWith('/') };
    bridge.captureCopy = jasmine.createSpy('capture');
    bridge.checkCopy = jasmine.createSpy('check').and.resolveTo();
    try {
      for (const relative of ['.workspace-history/workspace.json', '.aily/workspace-mode.json', '.aily/history-recovery/copy-1/workspace-mode.json']) {
        bridge.captureCopy.and.resolveTo({ token: 'copy', files: [{ path: `${projectPath}/${relative}`, bytes: new Uint8Array() }] });
        await expectAsync(service.prepareCopy(projectPath)).toBeRejectedWithError(/工程历史文件/);
      }
      bridge.captureCopy.and.resolveTo({ token: 'copy', files: [{ path: `${projectPath}/src/main.cpp`, bytes: new Uint8Array() }] });
      expect(await service.prepareCopy(projectPath)).toEqual(jasmine.objectContaining({ write: jasmine.any(Function) }));
    } finally {
      window['path'] = previousPath;
    }
  });
});
