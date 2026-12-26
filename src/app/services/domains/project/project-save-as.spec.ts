import { BehaviorSubject } from 'rxjs';
import { ProjectService } from './project.service';
import { projectDataRuntime } from './project-data/project-data-runtime';
import { ProjectLifecycleGate } from './project-lifecycle-gate';
import { sha256Hex } from '../../../utils/crypto.utils';

const coderIsolationMarker = '.aily/coder-workspace-isolated';

describe('ProjectService save as mode isolation', () => {
  const source = '/aily Projects/source';
  const target = '/aily Projects/My Copy';
  let service: any;
  let files: Map<string, string>;
  let directories: Set<string>;
  let previousApis: any;
  let fs: any;
  let fsp: any;
  let flush: jasmine.Spy;
  let configure: jasmine.Spy;
  let getStore: jasmine.Spy;
  let snapshot: any;
  let application: any;
  let coderSnapshot: any;
  let sourceCopyLeaseHeld: boolean;

  beforeEach(() => {
    previousApis = { fs: window['fs'], fsp: window['fsp'], path: window['path'], libraryDependencies: window['libraryDependencies'], packageJson: window['packageJson'] };
    files = new Map([
      [`${source}/package.json`, JSON.stringify({
        name: 'source', nickname: 'Source', type: 'coder', cloudId: 'original-cloud',
        dependencies: { '@aily-project/board-test': '1.0.0' }, path: source,
      })],
      [`${source}/sketch/src/main.cpp`, 'old code'],
      [`${source}/sketch/libraries/Local/Local.h`, 'local library'],
    ]);
    directories = new Set(['/aily Projects', source]);
    fs = {
      projectSyncStorageVersion: 2,
      openProjectSyncStorage: async (root: string, guard: () => void) => {
        const read = async (key: string) => { guard(); return files.get(`${root}/.aily/abs-sync/${key}`) ?? null; };
        return { read, withLock: operation => new Promise((resolve, reject) => operation({ read,
          replace: async (key: string, expected: string | null, text: string) => {
            guard(); const path = `${root}/.aily/abs-sync/${key}`;
            if ((files.has(path) ? `sha256:${await sha256Hex(files.get(path)!)}` : null) !== expected) return false;
            files.set(path, text); return true;
          } }, result => result.ok ? resolve(result.value) : reject(new Error(result.error.message)))) };
      },
      existsSync: (path: string) => files.has(path) || directories.has(path),
      isDirectory: (path: string) => directories.has(path),
      isIndependentCoderCopy: (path: string) => files.has(`${path}/${coderIsolationMarker}`),
      lstatSync: (path: string) => ({ _isFile: files.has(path) }),
      realpathAsync: jasmine.createSpy('realpath').and.callFake(async (path: string) => path),
      readFileSync: jasmine.createSpy('read').and.callFake((path: string) => {
        if (!files.has(path)) throw new Error(`ENOENT: ${path}`);
        return files.get(path);
      }),
      writeFileSync: jasmine.createSpy('write').and.callFake((path: string, content: string) => files.set(path, content)),
      mkdirSync: jasmine.createSpy('mkdirSync').and.callFake((path: string) => directories.add(path)),
      copyProjectDirectory: jasmine.createSpy('copy').and.callFake((from: string, to: string, independentCoder?: boolean) => {
        for (const [path, content] of [...files]) {
          if (path.startsWith(`${from}/`)) files.set(to + path.slice(from.length), content);
        }
        if (independentCoder) files.set(`${to}/${coderIsolationMarker}`, '');
      }),
    };
    fsp = {
      mkdir: jasmine.createSpy('mkdir').and.callFake(async (path: string) => {
        if (fs.existsSync(path)) throw new Error('EEXIST');
        directories.add(path);
      }),
      rm: jasmine.createSpy('rm').and.callFake(async (path: string) => {
        directories.delete(path);
        for (const file of [...files.keys()]) if (file.startsWith(`${path}/`)) files.delete(file);
      }),
    };
    window['fs'] = fs;
    window['fsp'] = fsp;
    window['path'] = {
      join: (...parts: string[]) => parts.join('/'),
      basename: (path: string) => path.slice(path.lastIndexOf('/') + 1),
      dirname: (path: string) => path.slice(0, path.lastIndexOf('/')),
      isAbsolute: (path: string) => path.startsWith('/'),
      resolve: (path: string) => path,
      normalize: (path: string) => path,
      isExists: fs.existsSync,
      relative: (from: string, to: string) => to.startsWith(`${from}/`)
        ? to.slice(from.length + 1) : '../' + to.slice(to.lastIndexOf('/') + 1),
    };
    service = Object.create(ProjectService.prototype);
    service.projectLifecycle = new ProjectLifecycleGate();
    service.libraryChanges = new Map();
    service.coderProjectContexts = new Map();
    service.translate = { instant: () => 'AI 任务正在运行，请等待完成后再另存为。' };
    service.coderOperations = new Map();
    service.coderOperationsSubject = new BehaviorSubject(new Map());
    service.coderOperationSubject = new BehaviorSubject(null);
    service.coderProjectsSubject = new BehaviorSubject([]);
    service.coderWorkspaceSubject = new BehaviorSubject(null);
    service.configService = {
      data: { coderWorkspaceGroups: [], recentlyProjects: [] },
      save: jasmine.createSpy('configSave'),
    };
    service.currentProjectPathSubject = new BehaviorSubject(source);
    service.stateSubject = new BehaviorSubject('loaded');
    service.electronService = { isElectron: true };
    service.save = jasmine.createSpy('save').and.callFake(async () => {
      files.set(`${source}/sketch/src/main.cpp`, 'saved dirty editor');
      return { success: true };
    });
    service.projectOpen = jasmine.createSpy('projectOpen').and.callFake(async (path: string) => {
      expect(service.currentProjectPath).toBe(source);
      expect(files.has(`${path}/package.json`)).toBeTrue();
      service.currentProjectPath = path;
      return true;
    });
    service.addRecentlyProject = jasmine.createSpy('recent');
    service.hasUnsavedChanges = jasmine.createSpy('dirty').and.resolveTo(false);
    service.isProjectTransitionInProgress = jasmine.createSpy('transition').and.returnValue(false);
    service.getBlocklyProjectLoadStatus = jasmine.createSpy('loadStatus').and.returnValue({ project: source, state: 'loaded', ready: true });
    Object.defineProperty(service, 'message', { value: { warning: jasmine.createSpy('warning') } });
    snapshot = {
      publish: jasmine.createSpy('publishSnapshot'),
      isCurrent: jasmine.createSpy('snapshotCurrent').and.returnValue(true),
      dispose: jasmine.createSpy('disposeSnapshot'),
    };
    coderSnapshot = {
      assertCurrent: jasmine.createSpy('coderCurrent').and.resolveTo(),
      release: jasmine.createSpy('coderRelease'),
      complete: jasmine.createSpy('coderComplete').and.resolveTo(),
      write: jasmine.createSpy('coderWrite').and.callFake(async (path: string) => {
        files.set(`${path}/sketch/src/main.cpp`, 'unsaved dirty editor');
      }),
    };
    application = {
      hasRunningAi: jasmine.createSpy('runningAi').and.returnValue(false),
      prepareProjectCopy: jasmine.createSpy('prepareCoderCopy').and.resolveTo(coderSnapshot),
      hasActiveProjectMutation: jasmine.createSpy('activeMutation').and.returnValue(false),
      hasActiveBlocklyBuildOrUpload: jasmine.createSpy('activeBuild').and.returnValue(false),
      captureBlocklySaveAsSnapshot: jasmine.createSpy('captureSnapshot').and.callFake(async () => {
        const text = files.get(`${source}/project.abi`);
        snapshot.publish.and.callFake(async (path: string) => {
          files.set(`${path}/project.abi`, text!);
          return { projectSaved: true, generatedCodePublished: true, partial: false };
        });
        return snapshot;
      }),
    };
    application.captureBlocklyRecoveryCopySnapshot = jasmine.createSpy('captureRecovery').and.callFake(
      (path: string) => application.captureBlocklySaveAsSnapshot(path));
    fs.copyRecoveryProjectDirectory = jasmine.createSpy('copyRecovery').and.callFake((from: string, to: string) => {
      fs.copyProjectDirectory(from, to);
      files.delete(`${to}/project.abs`); files.delete(`${to}/project.abs.map.json`);
    });
    sourceCopyLeaseHeld = false;
    fs.projectCopySourceVersion = 1;
    fs.withProjectCopySource = jasmine.createSpy('sourceCopy').and.callFake(async (_path, guard, action) =>
      new Promise(resolve => {
        guard(); sourceCopyLeaseHeld = true;
        action(() => { expect(sourceCopyLeaseHeld).toBeTrue(); }, result => {
          sourceCopyLeaseHeld = false;
          resolve(result.ok ? { ok: true, source: { mode: 'exclusive' } } : { ok: false, error: result.error });
        });
      }));
    window['libraryDependencies'] = { status: jasmine.createSpy('libraryStatus').and.callFake(async () => ({
      dirty: false, busy: false, manifest: JSON.parse(files.get(`${source}/package.json`)!),
    })) };
    service.injector = { get: () => application };
    flush = spyOn(projectDataRuntime, 'flushPending').and.resolveTo();
    configure = spyOn(projectDataRuntime, 'configure');
    getStore = spyOn(projectDataRuntime, 'getStore').and.throwError('Blockly runtime is not configured');
  });

  afterEach(() => Object.assign(window, previousApis));

  it('copies dirty Coder buffers and local libraries without saving the source or requiring project.abi', async () => {
    await service.saveAs(target);

    expect(service.save).not.toHaveBeenCalled();
    expect(application.prepareProjectCopy).toHaveBeenCalledOnceWith(source);
    expect(files.get(`${source}/sketch/src/main.cpp`)).toBe('old code');
    expect(files.get(`${target}/sketch/src/main.cpp`)).toBe('unsaved dirty editor');
    expect(files.get(`${target}/sketch/libraries/Local/Local.h`)).toBe('local library');
    expect(files.get(`${target}/project.aci`)).toBe('');
    expect(files.has(`${source}/project.aci`)).toBeFalse();
    expect(fs.isIndependentCoderCopy(target)).toBeTrue();
    expect(fs.isIndependentCoderCopy(source)).toBeFalse();
    expect(JSON.parse(files.get(`${target}/package.json`)!)).toEqual({
      name: 'my_copy', nickname: 'My Copy', type: 'coder', path: target,
      dependencies: { '@aily-project/board-test': '1.0.0' },
    });
    expect(JSON.parse(files.get(`${source}/package.json`)!)).toEqual(jasmine.objectContaining({ cloudId: 'original-cloud', name: 'source' }));
    expect(service.projectOpen).toHaveBeenCalledOnceWith(target, { lifecycleOwner: jasmine.anything() });
    expect(coderSnapshot.complete).toHaveBeenCalledTimes(1);
    expect(flush).not.toHaveBeenCalled();
    expect(getStore).not.toHaveBeenCalled();
    expect(configure).not.toHaveBeenCalled();
  });

  it('keeps a Coder Save As target out of automatic groups on activation and later opens', async () => {
    const peer = '/aily Projects/peer';
    files.set(`${peer}/package.json`, '{"type":"coder"}');
    directories.add(peer);
    service.registerCoderProject(source);
    await service.saveAs(target);

    expect(service.coderProjects.map(project => project.path)).toEqual([source, target]);
    expect(service.coderWorkspace).toBeNull();

    service.currentProjectPath = source;
    service.currentProjectPath = peer;
    expect(service.coderWorkspace.projects.map(project => project.path)).toEqual([source, peer]);
    service.coderProjectsSubject.next([]);
    service.currentProjectPath = '';
    service.currentProjectPath = source;
    service.currentProjectPath = target;
    expect(service.coderWorkspace).toBeNull();
    expect(service.configService.data.coderWorkspaceGroups[0].projects.map(project => project.path)).toEqual([source, peer]);

    service.currentProjectPath = source;
    await service.addCoderProject(target);
    expect(service.coderWorkspace.projects.map(project => project.path)).toEqual([source, peer, target]);
  });

  it('opens a folder as an independent Coder copy through the project import path', async () => {
    service.getDefaultProjectParentPath = async () => '/aily Projects';
    fs.importProjectDirectory = jasmine.createSpy('import').and.callFake((from, to, _unwrap, independentCoder) => {
      directories.add(to);
      fs.copyProjectDirectory(from, to, independentCoder);
      return to;
    });
    expect(await service.openProjectCopy(source, () => true)).toBeTrue();

    const copy = service.currentProjectPath;
    expect(copy).not.toBe(source);
    expect(fs.importProjectDirectory).toHaveBeenCalledOnceWith(source, copy, false, true);
    expect(fs.isIndependentCoderCopy(copy)).toBeTrue();
    expect(service.coderWorkspace).toBeNull();
  });

  it('continues only the exact landed import and refuses a directory replacement', async () => {
    let inode = '1';
    fs.captureProjectAttachment = (path: string) => ({ version: 1, root: path, identity: { dev: '1', ino: inode, birthtimeNs: '5' } });
    fs.importProjectDirectory = jasmine.createSpy('import').and.returnValue(target);
    service.getDefaultProjectParentPath = async () => '/aily Projects';
    service.projectNavigationIntentRevision = 4;
    const report = jasmine.createSpy('failure notice');
    service.injector = { get: () => ({ operationFailures: { report } }) };
    service.projectOpen.and.callFake(async (_path: string, options: any) => {
      service.projectNavigationIntentRevision++;
      options.assertCopyCurrent();
      throw new Error('workspace engine unavailable');
    });

    expect(await service.openProjectCopy(source, () => true)).toBeFalse();
    const failure = report.calls.mostRecent().args[0];
    expect(failure).toEqual(jasmine.objectContaining({ projectPath: target, stage: 'open-copied-directory', retry: jasmine.any(Function) }));
    inode = '2';
    await expectAsync(failure.retry()).toBeRejected();
    expect(service.projectOpen).toHaveBeenCalledTimes(1);
    expect(fs.importProjectDirectory).toHaveBeenCalledTimes(1);
  });

  it('removes an old workspace membership when Save As recreates a deleted directory', async () => {
    const peer = '/aily Projects/peer';
    const originalGroup = {
      id: 'source-group', name: 'Source workspace', root: source, activeProject: source,
      projects: [source, peer, target].map(path => ({ path, name: path })),
    };
    service.configService.data.coderWorkspaceGroups = [originalGroup];
    expect(directories.has(target)).toBeFalse();

    const writeFile = (path: string, content: string) => files.set(path, content);
    fs.writeFileSync.and.callFake((path: string, content: string) => {
      if (path === `${target}/package.json`) throw new Error('manifest write failed');
      return writeFile(path, content);
    });
    await expectAsync(service.saveAs(target)).toBeRejectedWithError('manifest write failed');
    expect(directories.has(target)).toBeFalse();
    expect(service.configService.data.coderWorkspaceGroups).toEqual([originalGroup]);

    fs.writeFileSync.and.callFake(writeFile);
    await service.saveAs(target);

    expect(service.coderWorkspace).toBeNull();
    expect(service.configService.data.coderWorkspaceGroups).toEqual([jasmine.objectContaining({
      id: 'source-group', root: source,
      projects: [{ path: source, name: 'source' }, { path: peer, name: 'peer' }],
    })]);
  });

  it('retains legacy project.aci while activating the copy as Coder', async () => {
    files.set(`${source}/package.json`, '{"name":"legacy"}');
    files.set(`${source}/project.aci`, 'legacy source');
    await service.saveAs(target);
    expect(files.get(`${target}/project.aci`)).toBe('legacy source');
    expect(service.getProjectMode(target)).toBe('coder');
  });

  it('keeps the source active and creates no destination when editor persistence fails', async () => {
    application.prepareProjectCopy.and.rejectWith(new Error('dirty editor failed to capture'));
    await expectAsync(service.saveAs(target)).toBeRejectedWithError('dirty editor failed to capture');
    expect(fsp.mkdir).not.toHaveBeenCalled();
    expect(fs.copyProjectDirectory).not.toHaveBeenCalled();
    expect(service.projectOpen).not.toHaveBeenCalled();
    expect(service.currentProjectPath).toBe(source);
  });

  it('rejects existing destinations without overwriting their contents', async () => {
    directories.add(target);
    files.set(`${target}/keep.txt`, 'existing data');
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/已存在/);
    expect(service.save).not.toHaveBeenCalled();
    expect(files.get(`${target}/keep.txt`)).toBe('existing data');
    expect(fsp.rm).not.toHaveBeenCalled();
  });

  it('rejects destinations inside the source, including symlinked parents', async () => {
    await expectAsync(service.saveAs(`${source}/copy`)).toBeRejectedWithError(/当前项目内部/);
    fs.realpathAsync.and.callFake(async (path: string) => path === '/alias' ? source : path);
    await expectAsync(service.saveAs('/alias/copy')).toBeRejectedWithError(/当前项目内部/);
    expect(fs.copyProjectDirectory).not.toHaveBeenCalled();
  });

  it('does not overwrite a destination created while waiting for the editor', async () => {
    application.prepareProjectCopy.and.callFake(async () => {
      directories.add(target);
      files.set(`${target}/keep.txt`, 'created during save');
      return coderSnapshot;
    });
    await expectAsync(service.saveAs(target)).toBeRejectedWithError('EEXIST');
    expect(fs.copyProjectDirectory).not.toHaveBeenCalled();
    expect(fsp.rm).not.toHaveBeenCalled();
    expect(files.get(`${target}/keep.txt`)).toBe('created during save');
  });

  it('cleans up an incomplete copy and leaves the original active after a write failure', async () => {
    fs.writeFileSync.and.throwError('disk full');
    await expectAsync(service.saveAs(target)).toBeRejectedWithError('disk full');
    expect(fs.existsSync(target)).toBeFalse();
    expect(files.has(`${target}/sketch/src/main.cpp`)).toBeFalse();
    expect(files.has(`${source}/sketch/src/main.cpp`)).toBeTrue();
    expect(service.projectOpen).not.toHaveBeenCalled();
    expect(service.currentProjectPath).toBe(source);
  });

  it('keeps the completed copy and reports its location when project activation is refused', async () => {
    service.projectOpen.and.resolveTo(false);
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/项目已另存至.*My Copy/);
    expect(files.get(`${target}/sketch/src/main.cpp`)).toBe('unsaved dirty editor');
    expect(fsp.rm).not.toHaveBeenCalled();
    expect(service.currentProjectPath).toBe(source);
  });

  it('aborts if the active project changes while capturing dirty buffers', async () => {
    application.prepareProjectCopy.and.callFake(async () => {
      service.currentProjectPath = '/another/project';
      return coderSnapshot;
    });
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/会话已切换/);
    expect(fs.copyProjectDirectory).not.toHaveBeenCalled();
  });

  for (const mode of ['blockly', 'coder']) it(`blocks ordinary ${mode} Save As before capture while AI runs`, async () => {
    if (mode === 'blockly') {
      files.set(`${source}/package.json`, '{"name":"source","type":"blockly"}');
      files.set(`${source}/project.abi`, '{}');
    }
    application.hasRunningAi.and.returnValue(true);
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/AI 任务正在运行/);
    expect(application.prepareProjectCopy).not.toHaveBeenCalled();
    expect(application.captureBlocklySaveAsSnapshot).not.toHaveBeenCalled();
    expect(fsp.mkdir).not.toHaveBeenCalled();
  });

  it('does not apply the ordinary AI UI gate to an explicit recovery copy', async () => {
    files.set(`${source}/package.json`, '{"name":"source","type":"blockly"}');
    files.set(`${source}/project.abi`, '{}');
    application.hasRunningAi.and.returnValue(true);
    expect(await service.saveRecoveryAs(target)).toEqual(jasmine.objectContaining({ projectSaved: true }));
    expect(application.captureBlocklyRecoveryCopySnapshot).toHaveBeenCalledOnceWith(source);
    expect(files.get(`${source}/project.abi`)).toBe('{}');
  });

  it('retains a committed Blockly copy when an AI task begins before activation', async () => {
    files.set(`${source}/package.json`, '{"name":"source","type":"blockly"}');
    files.set(`${source}/project.abi`, '{}');
    application.captureBlocklySaveAsSnapshot.and.callFake(async () => {
      snapshot.publish.and.callFake(async (path: string) => {
        files.set(`${path}/project.abi`, '{}');
        application.hasRunningAi.and.returnValue(true);
        return { projectSaved: true, generatedCodePublished: true, partial: false };
      });
      return snapshot;
    });
    expect(await service.saveAs(target)).toEqual(jasmine.objectContaining({ projectSaved: true, activated: false }));
    expect(service.projectOpen).not.toHaveBeenCalled(); expect(fsp.rm).not.toHaveBeenCalled();
    expect(files.get(`${target}/project.abi`)).toBe('{}');
  });

  it('saves manifest-declared Coder projects even when a leftover project.abi exists', async () => {
    files.set(`${source}/project.abi`, '{}');
    service.save = ProjectService.prototype.save;
    service.injector = { get: () => ({ dispatchProjectSave: async () => ({ success: true }) }) };
    service.getPackageJson = async () => JSON.parse(files.get(`${source}/package.json`)!);
    service.getBlocklyProjectLoadStatus = jasmine.createSpy('blocklyLoad').and.returnValue({ ready: false });
    expect((await service.save(source)).success).toBeTrue();
    expect(service.getBlocklyProjectLoadStatus).not.toHaveBeenCalled();
  });

  it('activates a Blockly copy through normal loading instead of rebinding only the resource store', async () => {
    files.set(`${source}/package.json`, '{"name":"source"}');
    files.set(`${source}/project.abi`, '{"blocks":{}}');
    const validate = jasmine.createSpy('validate').and.resolveTo({ valid: true });
    getStore.and.returnValue({ collectReferences: () => [], validateReferences: validate } as any);
    await service.saveAs('/blockly-copy');
    expect(service.save).not.toHaveBeenCalled();
    expect(application.captureBlocklySaveAsSnapshot).toHaveBeenCalledOnceWith(source);
    expect(snapshot.publish).toHaveBeenCalledOnceWith('/blockly-copy');
    expect(flush).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
    expect(configure).not.toHaveBeenCalled();
    expect(files.get('/blockly-copy/project.abi')).toBe('{"blocks":{}}');
    expect(service.projectOpen).toHaveBeenCalledOnceWith('/blockly-copy', {});
    expect(service.currentProjectPath).toBe('/blockly-copy');
  });

  it('still rejects Blockly copies with missing external resources', async () => {
    files.set(`${source}/package.json`, '{"name":"source"}');
    files.set(`${source}/project.abi`, '{}');
    application.captureBlocklySaveAsSnapshot.and.rejectWith(new Error('missing resource'));
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/missing resource/);
    expect(fs.copyProjectDirectory).not.toHaveBeenCalled();
    expect(service.currentProjectPath).toBe(source);
  });

  it('keeps a complete Blockly copy and the original context if activation is refused', async () => {
    files.set(`${source}/package.json`, '{"name":"source"}'); files.set(`${source}/project.abi`, '{}');
    getStore.and.returnValue({ collectReferences: () => [], validateReferences: async () => ({ valid: true }) } as any);
    service.projectOpen.and.resolveTo(false);
    expect(await service.saveAs(target)).toEqual(jasmine.objectContaining({ projectSaved: true, activated: false }));
    expect(files.get(`${target}/project.abi`)).toBe('{}');
    expect(service.currentProjectPath).toBe(source); expect(configure).not.toHaveBeenCalled();
    expect(fsp.rm).not.toHaveBeenCalledWith(target, jasmine.anything());
  });

  it('does not merge a Blockly copy into a concurrently created directory', async () => {
    files.set(`${source}/package.json`, '{"name":"source"}'); files.set(`${source}/project.abi`, '{}');
    application.captureBlocklySaveAsSnapshot.and.callFake(async () => {
      directories.add(target); files.set(`${target}/keep`, 'external'); return snapshot;
    });
    await expectAsync(service.saveAs(target)).toBeRejectedWithError('EEXIST');
    expect(fs.copyProjectDirectory).not.toHaveBeenCalled(); expect(fsp.rm).not.toHaveBeenCalled();
    expect(files.get(`${target}/keep`)).toBe('external');
  });

  it('cleans up only the reserved incomplete Blockly copy on publication failure', async () => {
    files.set(`${source}/package.json`, '{"name":"source"}'); files.set(`${source}/project.abi`, '{}');
    getStore.and.returnValue({ collectReferences: () => [], validateReferences: async () => ({ valid: true }) } as any);
    fs.writeFileSync.and.throwError('disk full');
    await expectAsync(service.saveAs(target)).toBeRejectedWithError('disk full');
    expect(fsp.rm).toHaveBeenCalledOnceWith(target, { recursive: true, force: true });
    expect(files.get(`${source}/project.abi`)).toBe('{}'); expect(service.projectOpen).not.toHaveBeenCalled();
  });

  for (const change of ['workspace', 'disk', 'failed-check']) it(`retains the original and completed copy after a late ${change} change`, async () => {
    files.set(`${source}/package.json`, '{"name":"source"}'); files.set(`${source}/project.abi`, '{}');
    getStore.and.returnValue({ collectReferences: () => [], validateReferences: async () => ({ valid: true }) } as any);
    snapshot.isCurrent.and.callFake(() => {
      if (change === 'failed-check') throw new Error('comparison unavailable');
      if (change === 'disk') files.set(`${source}/project.abi`, '{"external":true}');
      return false;
    });
    expect(await service.saveAs(target)).toEqual(jasmine.objectContaining({ projectSaved: true, activated: false }));
    expect(service.projectOpen).not.toHaveBeenCalled(); expect(service.currentProjectPath).toBe(source);
    expect(files.get(`${target}/project.abi`)).toBe('{}');
    expect(fsp.rm).not.toHaveBeenCalledWith(target, jasmine.anything());
  });

  it('preserves spaces for Blockly destinations and uses the filtered project copy bridge', async () => {
    files.set(`${source}/package.json`, '{"name":"source"}'); files.set(`${source}/project.abi`, '{}');
    getStore.and.returnValue({ collectReferences: () => [], validateReferences: async () => ({ valid: true }) } as any);
    await service.saveAs(target);
    expect(fs.copyProjectDirectory).toHaveBeenCalledOnceWith(source, target);
    expect(service.currentProjectPath).toBe(target);
  });

  it('stops a Blockly copy when the runtime is replaced at the same path during resource validation', async () => {
    files.set(`${source}/package.json`, '{"name":"source"}'); files.set(`${source}/project.abi`, '{}');
    let session = 'a'; spyOn(projectDataRuntime, 'getSessionToken').and.callFake(() => session);
    application.captureBlocklySaveAsSnapshot.and.callFake(async () => { session = 'b'; return snapshot; });
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/会话已切换/);
    expect(fs.copyProjectDirectory).not.toHaveBeenCalled(); expect(fs.mkdirSync).not.toHaveBeenCalled();
  });

  it('stops a Blockly copy when snapshot capture switches the active project', async () => {
    files.set(`${source}/package.json`, '{"name":"source"}');
    application.captureBlocklySaveAsSnapshot.and.callFake(async () => { service.currentProjectPath = '/new-project'; return snapshot; });
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/会话已切换/);
    expect(flush).not.toHaveBeenCalled(); expect(fs.copyProjectDirectory).not.toHaveBeenCalled();
  });

  it('rejects an old copy host before saving or reserving a destination', async () => {
    files.set(`${source}/package.json`, '{"name":"source"}'); delete fs.copyProjectDirectory;
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/完整重启/);
    expect(service.save).not.toHaveBeenCalled(); expect(fs.mkdirSync).not.toHaveBeenCalled();
  });

  it('does not copy an ABI changed externally during resource validation', async () => {
    files.set(`${source}/package.json`, '{"name":"source"}'); files.set(`${source}/project.abi`, '{}');
    application.captureBlocklySaveAsSnapshot.and.callFake(async () => {
      files.set(`${source}/project.abi`, '{"external":true}'); throw new Error('project.abi 已被修改');
    });
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/project.abi 已被修改/);
    expect(fs.copyProjectDirectory).not.toHaveBeenCalled(); expect(fs.mkdirSync).not.toHaveBeenCalled();
    expect(files.get(`${source}/project.abi`)).toBe('{"external":true}');
  });

  function dirtyBlocklySnapshot() {
    const original = JSON.stringify({ schemaVersion: 3, pages: [
      { id: 'main', content: { blocks: { blocks: [{ type: 'text', id: 'label', fields: { TEXT: 'disk value' } }] } } },
    ], sharedModel: { variables: [{ id: 'v', name: 'counter', type: 'int' }] } });
    const document = JSON.parse(original);
    document.pages[0].content.blocks.blocks[0].fields.TEXT = 'unsaved canvas';
    document.pages.push({ id: 'second', content: { blocks: { blocks: [] } } });
    const captured = JSON.stringify(document);
    files.set(`${source}/package.json`, '{"name":"source"}');
    files.set(`${source}/project.abi`, original);
    files.set(`${source}/assets/project-data/test.bin`, 'retained resource');
    getStore.and.returnValue({ collectReferences: () => [], validateReferences: async () => ({ valid: true }) } as any);
    service.save.and.callFake(async () => {
      files.set(`${source}/project.abi`, captured);
      return { success: true };
    });
    const snapshot: any = {
      publish: jasmine.createSpy('publishSnapshot').and.callFake(async (path: string) => {
        files.set(`${path}/project.abi`, captured);
        return { projectSaved: true, generatedCodePublished: true, partial: false };
      }),
      isCurrent: jasmine.createSpy('snapshotCurrent').and.returnValue(true),
      dispose: jasmine.createSpy('disposeSnapshot'),
    };
    const application = { captureBlocklySaveAsSnapshot: jasmine.createSpy('captureSnapshot').and.resolveTo(snapshot),
      captureBlocklyRecoveryCopySnapshot: jasmine.createSpy('captureRecoverySnapshot').and.resolveTo(snapshot),
      captureBlocklyRecoveryFragment: jasmine.createSpy('captureRecoveryFragment').and.resolveTo({ documentText: '{}' }),
      hasActiveProjectMutation: jasmine.createSpy('activeMutation').and.returnValue(false),
      hasActiveBlocklyBuildOrUpload: jasmine.createSpy('activeBuild').and.returnValue(false) };
    service.injector = { get: () => application };
    return { original, captured, application, snapshot };
  }

  it('writes the unsaved Blockly snapshot only to the new target, leaving the original project bytes unchanged', async () => {
    const { original, captured, application } = dirtyBlocklySnapshot();
    await service.saveAs(target);
    expect(service.save).not.toHaveBeenCalled();
    expect(application.captureBlocklySaveAsSnapshot).toHaveBeenCalledOnceWith(source);
    expect(files.get(`${source}/project.abi`)).toBe(original);
    expect(files.get(`${target}/project.abi`)).toBe(captured);
    expect(files.get(`${target}/assets/project-data/test.bin`)).toBe('retained resource');
  });

  it('can create the Blockly target when a source build lock rejects source persistence', async () => {
    const { original, captured, application } = dirtyBlocklySnapshot();
    service.save.and.resolveTo({ success: false, error: 'PROJECT_FILE_BUSY: compiler owns source output' });
    application.hasActiveProjectMutation.and.returnValue(true);
    expect(await service.saveAs(target)).toEqual(jasmine.objectContaining({ projectSaved: true, activated: false }));
    expect(service.save).not.toHaveBeenCalled();
    expect(service.projectOpen).not.toHaveBeenCalled();
    expect(files.get(`${source}/project.abi`)).toBe(original);
    expect(files.get(`${target}/project.abi`)).toBe(captured);
  });

  it('fences input for activation, then releases the fence and snapshot', async () => {
    const { snapshot } = dirtyBlocklySnapshot();
    let frozen = false;
    const release = jasmine.createSpy('unfreeze').and.callFake(() => { frozen = false; });
    snapshot.freezeForActivation = jasmine.createSpy('freeze').and.callFake(() => { frozen = true; return release; });
    service.projectOpen.and.callFake(async () => { expect(frozen).toBeTrue(); return true; });
    expect(await service.saveAs(target)).toEqual(jasmine.objectContaining({ projectSaved: true, activated: true }));
    expect(release).toHaveBeenCalledTimes(1);
    expect(snapshot.dispose).toHaveBeenCalledTimes(1);
    expect(frozen).toBeFalse();
  });

  for (const transition of ['navigation', 'lifecycle']) it(`does not enqueue activation after a newer ${transition} starts while publishing`, async () => {
    const { captured, snapshot } = dirtyBlocklySnapshot();
    snapshot.publish.and.callFake(async () => {
      files.set(`${target}/project.abi`, captured);
      if (transition === 'navigation') service.stateSubject.next('loading');
      else service.isProjectTransitionInProgress.and.returnValue(true);
      return { projectSaved: true, generatedCodePublished: true, partial: false };
    });
    expect(await service.saveAs(target)).toEqual(jasmine.objectContaining({ projectSaved: true, activated: false }));
    expect(service.projectOpen).not.toHaveBeenCalled();
    expect(files.get(`${target}/project.abi`)).toBe(captured);
    expect(fsp.rm).not.toHaveBeenCalled();
    expect(snapshot.dispose).toHaveBeenCalledTimes(1);
  });

  it('keeps a committed target when its generated code is only partially published', async () => {
    const { captured, snapshot } = dirtyBlocklySnapshot();
    snapshot.publish.and.callFake(async () => {
      files.set(`${target}/project.abi`, captured);
      return { projectSaved: true, generatedCodePublished: false, partial: true, code: 'BUILD_WORKSPACE_BUSY', error: 'Project saved; generated code is busy.' };
    });
    expect(await service.saveAs(target)).toEqual(jasmine.objectContaining({ projectSaved: true, generatedCodePublished: false, partial: true }));
    expect(fsp.rm).not.toHaveBeenCalled();
    expect(files.get(`${target}/project.abi`)).toBe(captured);
    expect(service.message.warning).toHaveBeenCalled();
  });

  it('retains a committed target when publication loses its acknowledgement', async () => {
    const { captured, snapshot } = dirtyBlocklySnapshot();
    snapshot.publish.and.callFake(async () => {
      files.set(`${target}/project.abi`, captured);
      throw Object.assign(new Error('publication acknowledgement lost'), {
        projectSaved: true, uncertain: true, code: 'ABS_SAVE_AS_INCOMPLETE',
      });
    });
    expect(await service.saveAs(target)).toEqual(jasmine.objectContaining({ projectSaved: true,
      generatedCodePublished: false, partial: true, activated: false, error: jasmine.stringMatching('My Copy') }));
    expect(fsp.rm).not.toHaveBeenCalled();
    expect(service.projectOpen).not.toHaveBeenCalled();
    expect(files.get(`${target}/project.abi`)).toBe(captured);
    expect(snapshot.dispose).toHaveBeenCalledTimes(1);
  });

  it('preserves an uncertain target without asserting that the project was saved', async () => {
    const { snapshot } = dirtyBlocklySnapshot();
    snapshot.publish.and.rejectWith(Object.assign(new Error('commit result unavailable'), { uncertain: true }));
    expect(await service.saveAs(target)).toEqual(jasmine.objectContaining({ projectSaved: false,
      generatedCodePublished: false, partial: true, activated: false, code: 'PROJECT_SAVE_AS_UNKNOWN' }));
    expect(fsp.rm).not.toHaveBeenCalled();
    expect(service.projectOpen).not.toHaveBeenCalled();
    expect(directories.has(target)).toBeTrue();
    expect(snapshot.dispose).toHaveBeenCalledTimes(1);
  });

  it('removes only the reserved target after a definite precommit publication failure', async () => {
    const { original, snapshot } = dirtyBlocklySnapshot();
    snapshot.publish.and.rejectWith(new Error('target reference validation failed'));
    await expectAsync(service.saveAs(target)).toBeRejectedWithError('target reference validation failed');
    expect(fsp.rm).toHaveBeenCalledOnceWith(target, { recursive: true, force: true });
    expect(files.get(`${source}/project.abi`)).toBe(original);
    expect(service.projectOpen).not.toHaveBeenCalled();
    expect(snapshot.dispose).toHaveBeenCalledTimes(1);
  });

  it('retains a committed-source acknowledgement when derived code publication is incomplete', async () => {
    service.save = ProjectService.prototype.save;
    application.dispatchProjectSave = async () => ({ success: false, projectSaved: true,
      generatedCodePublished: false, partial: true, code: 'BUILD_WORKSPACE_BUSY', error: 'Project saved; generated code is busy.' });
    expect(await service.save(source)).toEqual(jasmine.objectContaining({ success: false, projectSaved: true,
      generatedCodePublished: false, partial: true, code: 'BUILD_WORKSPACE_BUSY' }));
    expect(service.stateSubject.value).toBe('saved');
  });

  function pendingLibraryCopy() {
    const document = dirtyBlocklySnapshot();
    const disk = {
      name: 'source', nickname: 'Old source', cloudId: 'source-cloud', path: source,
      dependencies: { '@aily-project/core-test': '1.0.0', '@aily-project/removed': '1.0.0' },
      devDependencies: { '@aily-project/dev-test': '1.0.0' },
      customMetadata: { retain: ['source', 'metadata'] },
    };
    files.set(`${source}/package.json`, JSON.stringify(disk));
    const state: any = {
      dirty: true, busy: false, manifest: { ...disk,
        dependencies: { '@aily-project/core-test': '2.0.0', '@aily-project/added': '3.0.0' },
        devDependencies: { '@aily-project/dev-test': '2.0.0' },
        ailyLocalLibrarySources: { '@aily-project/added': { sourcePath: 'local/added' } },
        ailyBoardConfig: { flashMode: 'dio' },
      },
    };
    const manager = {
      status: jasmine.createSpy('copyLibraryStatus').and.callFake(async () => JSON.parse(JSON.stringify(state))),
      save: jasmine.createSpy('saveLibraries'), discard: jasmine.createSpy('discardLibraries'),
    };
    window['libraryDependencies'] = manager;
    return { ...document, diskText: JSON.stringify(disk), state, manager };
  }

  it('retains an external destination mirror change after a rejected copy publication instead of deleting its directory', async () => {
    const f = pendingLibraryCopy();
    f.snapshot.publish.and.callFake(async () => {
      files.set(`${target}/project.abi`, '{"externalTargetEdit":true}');
      throw Object.assign(new Error('Destination changed before commit'), { code: 'PROJECT_FILE_CONFLICT' });
    });
    expect(await service.saveRecoveryAs(target)).toEqual(jasmine.objectContaining({
      projectSaved: false, activated: false, partial: true, code: 'PROJECT_SAVE_AS_TARGET_CONFLICT',
    }));
    expect(files.get(`${target}/project.abi`)).toBe('{"externalTargetEdit":true}');
    expect(fsp.rm).not.toHaveBeenCalled(); expect(service.projectOpen).not.toHaveBeenCalled();
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
    expect(files.get(`${source}/package.json`)).toBe(f.diskText);
  });

  for (const mode of ['save-as', 'recovery'] as const) it(`publishes effective dirty library additions, removals and versions only into the ${mode} destination`, async () => {
    const f = pendingLibraryCopy();
    if (mode === 'recovery') {
      f.application.captureBlocklyRecoveryCopySnapshot = jasmine.createSpy('captureRecovery').and.resolveTo(f.snapshot);
      fs.copyRecoveryProjectDirectory.and.callFake((from: string, to: string) => {
        for (const [path, text] of [...files]) if (path.startsWith(`${from}/`)) files.set(to + path.slice(from.length), text);
      });
    }
    const outcome = await (mode === 'recovery' ? service.saveRecoveryAs(target) : service.saveAs(target));
    expect(outcome).toEqual(jasmine.objectContaining({ projectSaved: true, activated: true }));
    const copied = JSON.parse(files.get(`${target}/package.json`)!);
    expect(copied.dependencies).toEqual({ '@aily-project/core-test': '2.0.0', '@aily-project/added': '3.0.0' });
    expect(copied.devDependencies).toEqual({ '@aily-project/dev-test': '2.0.0' });
    expect(copied.ailyLocalLibrarySources).toEqual(f.state.manifest.ailyLocalLibrarySources);
    expect(copied.ailyBoardConfig).toEqual(f.state.manifest.ailyBoardConfig);
    expect(copied.customMetadata).toEqual(f.state.manifest.customMetadata);
    expect(copied.name).toBe('my_copy'); expect(copied.nickname).toBe('My Copy');
    expect(copied.path).toBe(target); expect(copied.cloudId).toBeUndefined();
    expect(files.get(`${source}/package.json`)).toBe(f.diskText);
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
    expect(files.get(`${target}/project.abi`)).toBe(f.captured);
    expect(f.manager.status).toHaveBeenCalledWith(source);
    expect(f.manager.save).not.toHaveBeenCalled(); expect(f.manager.discard).not.toHaveBeenCalled();
    expect(service.save).not.toHaveBeenCalled();
    if (mode === 'recovery') {
      expect(f.application.captureBlocklyRecoveryCopySnapshot).toHaveBeenCalledOnceWith(source);
      expect(f.application.captureBlocklySaveAsSnapshot).not.toHaveBeenCalled();
      expect(fs.copyRecoveryProjectDirectory).toHaveBeenCalledOnceWith(source, target);
      expect(fs.copyProjectDirectory).not.toHaveBeenCalled();
    }
  });

  for (const [label, facts] of [
    ['busy', { dirty: true, busy: true, manifest: {} }],
    ['missing', undefined], ['invalid dirty', { busy: false, manifest: {} }],
    ['invalid busy', { dirty: false, busy: 'false', manifest: {} }],
    ['invalid manifest', { dirty: false, busy: false, manifest: [] }],
  ] as Array<[string, any]>) it(`rejects ${label} library facts before capturing or reserving a copy`, async () => {
    const f = pendingLibraryCopy();
    f.manager.status.and.resolveTo(facts);
    await expectAsync(service.saveAs(target)).toBeRejected();
    expect(f.application.captureBlocklySaveAsSnapshot).not.toHaveBeenCalled();
    expect(fsp.mkdir).not.toHaveBeenCalled(); expect(f.snapshot.publish).not.toHaveBeenCalled();
    expect(service.projectOpen).not.toHaveBeenCalled(); expect(service.save).not.toHaveBeenCalled();
    expect(f.manager.save).not.toHaveBeenCalled(); expect(f.manager.discard).not.toHaveBeenCalled();
    expect(files.get(`${source}/package.json`)).toBe(f.diskText);
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
  });

  it('rejects effective library changes during document capture before reserving the destination', async () => {
    const f = pendingLibraryCopy();
    f.application.captureBlocklySaveAsSnapshot.and.callFake(async () => {
      f.state.manifest.dependencies['@aily-project/added'] = '4.0.0';
      return f.snapshot;
    });
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/Effective library dependencies changed/);
    expect(fsp.mkdir).not.toHaveBeenCalled(); expect(f.snapshot.publish).not.toHaveBeenCalled();
    expect(f.snapshot.dispose).toHaveBeenCalledTimes(1);
    expect(files.get(`${source}/package.json`)).toBe(f.diskText);
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
  });

  it('cleans only an uncommitted reserved target when library facts change during directory copy', async () => {
    const f = pendingLibraryCopy();
    fs.copyProjectDirectory.and.callFake((from: string, to: string) => {
      for (const [path, text] of [...files]) if (path.startsWith(`${from}/`)) files.set(to + path.slice(from.length), text);
      f.state.manifest.dependencies['@aily-project/added'] = '4.0.0';
    });
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/Effective library dependencies changed/);
    expect(f.snapshot.publish).not.toHaveBeenCalled();
    expect(fsp.rm).toHaveBeenCalledOnceWith(target, { recursive: true, force: true });
    expect(directories.has(target)).toBeFalse(); expect(files.has(`${target}/package.json`)).toBeFalse();
    expect(files.get(`${source}/package.json`)).toBe(f.diskText);
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
    expect(f.snapshot.dispose).toHaveBeenCalledTimes(1); expect(service.projectOpen).not.toHaveBeenCalled();
  });

  for (const change of ['manifest', 'busy'] as const) it(`keeps a published target but does not activate after library ${change} changes`, async () => {
    const f = pendingLibraryCopy();
    f.snapshot.publish.and.callFake(async () => {
      files.set(`${target}/project.abi`, f.captured);
      if (change === 'manifest') f.state.manifest.dependencies['@aily-project/added'] = '4.0.0';
      else f.state.busy = true;
      return { projectSaved: true, generatedCodePublished: true, partial: false };
    });
    const outcome = await service.saveAs(target);
    expect(outcome).toEqual(jasmine.objectContaining({ projectSaved: true, generatedCodePublished: true, activated: false }));
    expect(outcome.warnings.length).toBeGreaterThan(0);
    expect(files.get(`${target}/project.abi`)).toBe(f.captured);
    expect(JSON.parse(files.get(`${target}/package.json`)!).dependencies['@aily-project/added']).toBe('3.0.0');
    expect(fsp.rm).not.toHaveBeenCalled(); expect(service.projectOpen).not.toHaveBeenCalled();
    expect(files.get(`${source}/package.json`)).toBe(f.diskText);
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
    expect(f.snapshot.dispose).toHaveBeenCalledTimes(1);
  });

  it('uses the independent recovery capture without ordinary save or clearing original quarantine', async () => {
    const f = pendingLibraryCopy();
    const quarantine = { blocked: true };
    f.application.captureBlocklySaveAsSnapshot.and.rejectWith(new Error('ordinary editor lease is quarantined'));
    f.application.captureBlocklyRecoveryCopySnapshot = jasmine.createSpy('recoveryCapture').and.callFake(async () => {
      expect(quarantine.blocked).toBeTrue(); return f.snapshot;
    });
    const outcome = await service.saveRecoveryAs(target);
    expect(outcome).toEqual(jasmine.objectContaining({ projectSaved: true, activated: true }));
    expect(f.application.captureBlocklySaveAsSnapshot).not.toHaveBeenCalled();
    expect(f.application.captureBlocklyRecoveryCopySnapshot).toHaveBeenCalledOnceWith(source);
    expect(fs.copyRecoveryProjectDirectory).toHaveBeenCalledOnceWith(source, target);
    expect(quarantine.blocked).toBeTrue(); expect(service.save).not.toHaveBeenCalled();
    expect(f.manager.save).not.toHaveBeenCalled(); expect(f.manager.discard).not.toHaveBeenCalled();
    expect(files.get(`${source}/package.json`)).toBe(f.diskText);
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
  });

  for (const kind of ['workspace', 'saved-document'] as const) it(`publishes a native-deferred ${kind} copy without freezing or replacing the source view`, async () => {
    const f = dirtyBlocklySnapshot();
    const freeze = jasmine.createSpy('freezeForActivation').and.throwError('No navigation fence is needed');
    f.snapshot.freezeForActivation = freeze;
    if (kind === 'saved-document') {
      service.getBlocklyProjectLoadStatus.and.returnValue({ project: source, ready: false, state: 'error', error: 'missing library' });
      f.application.captureBlocklyRecoveryFragment.and.resolveTo({ documentText: '{"partial":"retained"}' });
    }
    const before = [...files].filter(([name]) => name.startsWith(source + '/'));
    const result = await service.saveRecoveryAs(target, { activation: 'retain-source' });
    expect(result.projectSaved).toBeTrue(); expect(result.activated).toBeFalse();
    expect(result.activationDeferred).toEqual({ reason: 'isolated-repair-host' });
    expect(result.recoverySource.kind).toBe(kind); expect(result.recoverySource.partialCanvas).not.toBe('unavailable');
    expect(service.projectOpen).not.toHaveBeenCalled(); expect(service.currentProjectPath).toBe(source);
    expect(service.save).not.toHaveBeenCalled(); expect(freeze).not.toHaveBeenCalled();
    expect(files.get(`${target}/project.abi`)).toBe(kind === 'workspace' ? f.captured : f.original);
    if (kind === 'workspace') expect(f.snapshot.dispose).toHaveBeenCalledTimes(1);
    for (const [name, text] of before) expect(files.get(name)).toBe(text);
  });

  it('native workspace primary admission permits only the exact saved target and preserves origin through normalizer CAS', async () => {
    const f = dirtyBlocklySnapshot();
    const text = f.captured, hash = `sha256:${await sha256Hex(text)}`, sourceHash = `sha256:${await sha256Hex(f.original)}`;
    const archive = `${target}/.aily/recovery-primary/${'a'.repeat(64)}.json`;
    const origin = { sourceKind: 'workspace', sourceAbiHash: sourceHash };
    const proof = { version: 1, kind: 'native-completed-fork-primary', project: target, sourceProject: source,
      requestId: 'native-workspace-primary', abiHash: hash, archive, origin };
    files.set(`${target}/project.abi`, text);
    files.set(`${target}/package.json`, files.get(`${source}/package.json`)!);
    files.set(archive, JSON.stringify({ version: 1, kind: proof.kind, project: target, sourceProject: source,
      requestId: proof.requestId, primary: { text, hash }, origin }));
    const outcome = { sourceProject: source, project: target, projectSaved: true, generatedCodePublished: false,
      partial: false, activated: false, recoveryArchive: archive, nativePrimaryProof: proof, targetAbiHash: hash,
      recoverySource: { version: 1, kind: 'workspace', complete: true, loadFailed: false, partialCanvas: 'not-applicable' } };
    service.currentProjectPath = '';
    fs.projectRepairEnvironment = { admission: jasmine.createSpy('nativeAdmission').and.resolveTo(outcome) };
    service.projectOpen.and.callFake(async (project: string) => { service.currentProjectPath = project; return false; });
    service.getBlocklyProjectLoadStatus.and.callFake((project: string) => ({ project, ready: false, state: 'error', error: 'missing library' }));
    await service.openIndependentRepairTarget();
    const admitted = await service.inspectSavedRecoveryTarget(target);
    expect(admitted.nativePrimaryProof).toEqual(proof); expect(admitted.recoverySource.kind).toBe('workspace');
    expect(admitted.abiHash).toBe(hash); expect(await service.inspectSavedRecoveryTarget(source)).toBeNull();
    const afterText = '{"schemaVersion":3,"normalized":true}', afterHash = `sha256:${await sha256Hex(afterText)}`;
    files.set(`${target}/project.abi`, afterText);
    await service.recoveryTargets.advanceNormalization(target, { beforeAbiHash: hash, afterAbiHash: afterHash,
      publication: { status: 'COMMITTED', hash: afterHash, backupHash: hash } }, () => {});
    const advanced = await service.inspectSavedRecoveryTarget(target);
    expect(advanced.abiHash).toBe(afterHash); expect(advanced.nativePrimaryProof.abiHash).toBe(hash);
    expect(JSON.parse(files.get(archive)!).primary.text).toBe(text);
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
  });

  for (const invalid of ['foreign-project', 'foreign-archive', 'wrong-hash', 'forged-source'] as const)
    it(`refuses native primary admission with ${invalid} without opening a target`, async () => {
      const f = dirtyBlocklySnapshot(), text = f.captured, hash = `sha256:${await sha256Hex(text)}`;
      const archive = `${target}/.aily/recovery-primary/${'b'.repeat(64)}.json`;
      const proof: any = { version: 1, kind: 'native-completed-fork-primary', project: target, sourceProject: source,
        requestId: 'native-workspace-invalid', abiHash: hash, archive, origin: { sourceKind: 'workspace', sourceAbiHash: hash } };
      files.set(`${target}/project.abi`, text);
      files.set(archive, JSON.stringify({ version: 1, kind: proof.kind, project: target, sourceProject: source,
        requestId: proof.requestId, primary: { text, hash }, origin: proof.origin }));
      if (invalid === 'foreign-project') proof.project = '/foreign';
      if (invalid === 'foreign-archive') proof.archive = '/foreign/primary.json';
      if (invalid === 'wrong-hash') proof.abiHash = 'sha256:' + '0'.repeat(64);
      if (invalid === 'forged-source') proof.origin.sourceKind = 'saved-document';
      const outcome = { projectSaved: true, project: target, sourceProject: source, targetAbiHash: hash,
        recoveryArchive: proof.archive, nativePrimaryProof: proof, recoverySource: { kind: 'workspace', complete: true } };
      service.currentProjectPath = '';
      fs.projectRepairEnvironment = { admission: async () => outcome };
      await expectAsync(service.openIndependentRepairTarget()).toBeRejected();
      expect(service.projectOpen).not.toHaveBeenCalled(); expect(service.hasSavedRecoveryTarget(target)).toBeFalse();
      expect(files.get(`${source}/project.abi`)).toBe(f.original);
    });

  it('recovers a closed legacy source without loading or migrating any source file', async () => {
    const f = dirtyBlocklySnapshot();
    const legacy = '{ "blocks": { "blocks": [] }, "retained": "' + 'large-data-'.repeat(1000) + '" }';
    files.set(`${source}/project.abi`, legacy);
    files.set(`${source}/project.abs`, 'retained old candidate');
    files.set(`${source}/project.abs.map.json`, '{"old":"map"}');
    service.currentProjectPath = '';
    const before = [...files];
    service.projectOpen.and.callFake(async (project: string) => {
      expect(service.currentProjectPath).toBe('');
      expect(sourceCopyLeaseHeld).toBeFalse();
      expect(project).toBe(target);
      files.set(`${target}/project.abi`, '{"schemaVersion":3,"normalizedOnlyInTarget":true}');
      service.currentProjectPath = target;
      return true;
    });
    const result = await service.saveClosedRecoveryAs(source, target);
    expect(result.projectSaved).toBeTrue(); expect(result.activated).toBeTrue();
    expect(result.recoverySource).toEqual({ version: 1, kind: 'saved-document', complete: true,
      loadFailed: false, partialCanvas: 'not-applicable' });
    const archive = JSON.parse(files.get(result.recoveryArchive)!);
    expect(archive.files['project.abi']).toBe(legacy);
    expect(archive.partialCanvas).toEqual({ applicable: false });
    for (const [name, value] of before) expect(files.get(name)).toBe(value);
    expect(service.save).not.toHaveBeenCalled();
    expect(f.application.captureBlocklyRecoveryCopySnapshot).not.toHaveBeenCalled();
    expect(f.application.captureBlocklyRecoveryFragment).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
  });

  for (const code of ['PROJECT_FILE_BUSY', 'PROJECT_RECOVERY_SOURCE_BUSY'])
    it(`retains source and creates no copy when cross-process admission reports ${code}`, async () => {
      dirtyBlocklySnapshot(); service.currentProjectPath = '';
      const before = [...files];
      fs.withProjectCopySource.and.resolveTo({ ok: false, error: { code, message: 'source writer retained' } });
      await expectAsync(service.saveClosedRecoveryAs(source, target)).toBeRejectedWith(jasmine.objectContaining({ code }));
      expect([...files]).toEqual(before); expect(fsp.mkdir).not.toHaveBeenCalled();
      expect(fsp.rm).not.toHaveBeenCalled(); expect(service.projectOpen).not.toHaveBeenCalled();
    });

  it('keeps the published saved-primary target when source-scope finalization fails after publication', async () => {
    dirtyBlocklySnapshot(); service.currentProjectPath = '';
    const before = [...files];
    fs.withProjectCopySource.and.callFake(async (_path, _guard, action) => new Promise(resolve => {
      action(() => {}, result => {
        expect(result.ok).toBeTrue();
        resolve({ ok: false, error: { code: 'ABS_COMMIT_UNCERTAIN', message: 'source release interrupted',
          uncertain: true, callbackStarted: true, callbackCompleted: true } });
      });
    }));
    const result = await service.saveClosedRecoveryAs(source, target);
    expect(result.projectSaved).toBeTrue(); expect(result.partial).toBeTrue(); expect(result.activated).toBeFalse();
    expect(result.recoverySource?.kind).toBe('saved-document'); expect(files.has(result.recoveryArchive)).toBeTrue();
    expect(files.get(`${target}/project.abi`)).toBe(files.get(`${source}/project.abi`));
    expect(fsp.rm).not.toHaveBeenCalled(); expect(service.projectOpen).not.toHaveBeenCalled();
    for (const [name, value] of before) expect(files.get(name)).toBe(value);
  });

  for (const reason of ['view', 'writer', 'build', 'libraries'] as const)
    it(`does not open a closed source over ${reason} ownership or discard any view`, async () => {
      const f = dirtyBlocklySnapshot();
      service.currentProjectPath = reason === 'view' ? '/another-open-project' : '';
      if (reason === 'writer') f.application.hasActiveProjectMutation.and.returnValue(true);
      if (reason === 'build') f.application.hasActiveBlocklyBuildOrUpload.and.returnValue(true);
      if (reason === 'libraries') (service as any).dependencyLifecycle.isBusy = () => true;
      const before = [...files];
      expect(() => service.saveClosedRecoveryAs(source, target)).toThrowError(/replace a live view|active source owner/);
      expect([...files]).toEqual(before); expect(service.save).not.toHaveBeenCalled();
      expect(service.projectOpen).not.toHaveBeenCalled(); expect(fsp.mkdir).not.toHaveBeenCalled();
    });

  it('uses the complete disk document after failed loading and archives the partial canvas separately', async () => {
    const f = dirtyBlocklySnapshot();
    service.getBlocklyProjectLoadStatus.and.returnValue({ project: source, ready: false, state: 'error', error: 'load timeout' });
    const fragment = '{"pages":[{"id":"partial","content":{"blocks":{"blocks":[]}}}]}';
    f.application.captureBlocklyRecoveryFragment = jasmine.createSpy('fragment').and.resolveTo({ documentText: fragment });
    const before = [...files];
    const outcome = await service.saveRecoveryAs(target);
    expect(outcome.recoverySource).toEqual({ version: 1, kind: 'saved-document', complete: true, loadFailed: true, partialCanvas: 'archived' });
    expect(outcome.activated).toBeTrue();
    expect(files.get(`${target}/project.abi`)).toBe(f.original);
    expect(f.application.captureBlocklyRecoveryCopySnapshot).not.toHaveBeenCalled();
    expect(f.application.captureBlocklySaveAsSnapshot).not.toHaveBeenCalled();
    expect(f.snapshot.publish).not.toHaveBeenCalled();
    expect(JSON.parse(files.get(outcome.recoveryArchive)! ).partialCanvas.document).toEqual(JSON.parse(fragment));
    for (const [path, content] of before) expect(files.get(path)).toBe(content);
    expect(service.save).not.toHaveBeenCalled();
  });

  it('prefers the retained complete runtime snapshot over older disk and partial canvas after failed reconstruction', async () => {
    const f = dirtyBlocklySnapshot();
    (f.application as any).hasBlocklyRuntimeRecovery = jasmine.createSpy('retained full runtime snapshot').and.returnValue(true);
    service.getBlocklyProjectLoadStatus.and.returnValue({ project: source, ready: false, state: 'error', error: 'runtime reconstruction failed' });
    f.snapshot.publish.and.callFake(async (path: string) => {
      files.set(`${path}/project.abi`, f.captured);
      return { projectSaved: true, generatedCodePublished: false, partial: true, projectionPending: true,
        recoverySource: { version: 1, kind: 'workspace', origin: 'runtime-snapshot', complete: true,
          loadFailed: false, partialCanvas: 'not-applicable' } };
    });
    const before = [...files], outcome = await service.saveRecoveryAs(target);
    expect(outcome.recoverySource?.origin).toBe('runtime-snapshot');
    expect(files.get(`${target}/project.abi`)).toBe(f.captured);
    expect(f.application.captureBlocklyRecoveryCopySnapshot).toHaveBeenCalledOnceWith(source);
    expect(f.application.captureBlocklyRecoveryFragment).not.toHaveBeenCalled();
    expect(f.application.captureBlocklySaveAsSnapshot).not.toHaveBeenCalled();
    for (const [path, content] of before) expect(files.get(path)).toBe(content);
    expect(service.save).not.toHaveBeenCalled();
  });

  it('never falls back to saved disk or partial canvas when a registered complete runtime snapshot cannot be captured', async () => {
    const f = dirtyBlocklySnapshot();
    (f.application as any).hasBlocklyRuntimeRecovery = jasmine.createSpy('retained snapshot').and.returnValue(true);
    service.getBlocklyProjectLoadStatus.and.returnValue({ project: source, ready: false, state: 'error', error: 'runtime reconstruction failed' });
    f.application.captureBlocklyRecoveryCopySnapshot.and.rejectWith(Error('retained snapshot changed'));
    const before = [...files];
    await expectAsync(service.saveRecoveryAs(target)).toBeRejectedWithError('retained snapshot changed');
    expect([...files]).toEqual(before); expect(f.application.captureBlocklyRecoveryFragment).not.toHaveBeenCalled();
    expect(fsp.mkdir).not.toHaveBeenCalled(); expect(fsp.rm).not.toHaveBeenCalled();
    expect(service.projectOpen).not.toHaveBeenCalled(); expect(service.save).not.toHaveBeenCalled();
  });

  it('saves a disk-based recovery without disposing an unserializable partial view', async () => {
    const f = dirtyBlocklySnapshot();
    service.getBlocklyProjectLoadStatus.and.returnValue({ project: source, ready: false, state: 'error', error: 'load timeout' });
    f.application.captureBlocklyRecoveryFragment = jasmine.createSpy('fragment').and.resolveTo({ error: 'opaque serializer failed' });
    const outcome = await service.saveRecoveryAs(target);
    expect(outcome.projectSaved).toBeTrue(); expect(outcome.activated).toBeFalse();
    expect(outcome.activationBlocked).toEqual({ reason: 'partial-canvas-unavailable', message: 'opaque serializer failed' });
    expect(service.projectOpen).not.toHaveBeenCalled(); expect(service.currentProjectPath).toBe(source);
    expect(files.get(`${target}/project.abi`)).toBe(f.original); expect(files.get(`${source}/project.abi`)).toBe(f.original);
  });

  for (const reason of ['loading', 'writer']) it(`does not bypass an ongoing ${reason} to create a failed-load copy`, async () => {
    const f = dirtyBlocklySnapshot();
    service.getBlocklyProjectLoadStatus.and.returnValue({ project: source, ready: false,
      state: reason === 'loading' ? 'loading' : 'error', ...(reason === 'writer' ? { error: 'load timeout' } : {}) });
    if (reason === 'writer') f.application.hasActiveProjectMutation.and.returnValue(true);
    await expectAsync(service.saveRecoveryAs(target)).toBeRejected();
    expect(fsp.mkdir).not.toHaveBeenCalled(); expect(service.projectOpen).not.toHaveBeenCalled();
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
  });

  async function failedRecoveryTarget() {
    const f = dirtyBlocklySnapshot();
    service.getBlocklyProjectLoadStatus.and.callFake((project: string) => ({ project, ready: false, state: 'error', error: 'missing library' }));
    f.application.captureBlocklyRecoveryFragment = jasmine.createSpy('fragment').and.resolveTo({ documentText: '{"pages":[]}' });
    service.projectOpen.and.callFake(async (project: string) => { service.currentProjectPath = project; return false; });
    const result = await service.saveRecoveryAs(target);
    expect(result.projectSaved).toBeTrue(); expect(result.activated).toBeFalse();
    expect(service.hasSavedRecoveryTarget(target)).toBeTrue();
    return { ...f, result };
  }

  it('offers dependency repair facts only for the exact actual disk recovery target and unchanged ABI', async () => {
    const f = await failedRecoveryTarget();
    const facts = await service.inspectSavedRecoveryTarget(target);
    expect(facts).toEqual(jasmine.objectContaining({ ok: true, operation: 'project_abi_check', project: target,
      sourceProject: source, scope: 'saved-recovery-project', pendingMutation: false, unsavedLibraryChanges: false,
      libraryState: { dirty: false, busy: false } }));
    expect(facts.abiHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(facts.recoverySource.kind).toBe('saved-document');
    expect(await service.inspectSavedRecoveryTarget(source)).toBeNull();
    files.set(`${target}/project.abi`, '{"newer":"document"}');
    expect(await service.inspectSavedRecoveryTarget(target)).toBeNull();
    expect(service.hasSavedRecoveryTarget(target)).toBeFalse();
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
  });

  it('cannot grant recovery dependency permission from an arbitrary copied archive or a former host instance', async () => {
    dirtyBlocklySnapshot();
    files.set(`${target}/project.abi`, '{"pages":[]}');
    files.set(`${target}/recovery-source-manual.json`, '{"recoverySource":{"complete":true}}');
    service.currentProjectPath = target;
    expect(service.hasSavedRecoveryTarget(target)).toBeFalse();
    expect(await service.inspectSavedRecoveryTarget(target)).toBeNull();
    await expectAsync(service.reloadSavedRecoveryTarget(target)).toBeRejected();
    expect(service.projectOpen).not.toHaveBeenCalled();
  });

  it('reopens only an independently saved target after installed dependencies, preserving its latest partial view first', async () => {
    const f = await failedRecoveryTarget();
    f.application.captureBlocklyRecoveryFragment.and.resolveTo({ documentText: '{"partial":"latest target view"}' });
    const priorArchiveCount = [...files.keys()].filter(path => path.startsWith(`${target}/.aily/abs-sync/recoveries/source-`)).length;
    service.projectOpen.calls.reset();
    service.projectOpen.and.callFake(async (project: string, options: any) => {
      expect(project).toBe(target); expect(options.reason).toBe('reload'); expect(options.saveBeforeReload).toBeFalse();
      expect(options.lifecycleOwner).toBeDefined();
      service.getBlocklyProjectLoadStatus.and.returnValue({ project: target, ready: true, state: 'loaded' });
      return true;
    });
    const result = await service.reloadSavedRecoveryTarget(target);
    expect(result.ok).toBeTrue(); expect(result.ready).toBeTrue();
    expect(result.recoveryReload).toEqual(jasmine.objectContaining({ version: 1, project: target, source: 'saved-document', ready: true }));
    expect(result.recoveryReload.beforeAbiHash).toBe(result.recoveryReload.afterAbiHash);
    expect([...files.keys()].filter(path => path.startsWith(`${target}/.aily/abs-sync/recoveries/source-`)).length).toBe(priorArchiveCount + 1);
    expect(JSON.parse(files.get(result.recoveryArchive)! ).partialCanvas.document).toEqual({ partial: 'latest target view' });
    expect(files.get(`${target}/project.abi`)).toBe(f.original); expect(files.get(`${source}/project.abi`)).toBe(f.original);
    expect(service.save).not.toHaveBeenCalled();
  });

  it('does not reload through a recovery target capability while another mutation owns it', async () => {
    const f = await failedRecoveryTarget();
    service.projectOpen.calls.reset();
    f.application.hasActiveProjectMutation.and.returnValue(true);
    await expectAsync(service.reloadSavedRecoveryTarget(target)).toBeRejected();
    expect(service.projectOpen).not.toHaveBeenCalled();
    expect(files.get(`${target}/project.abi`)).toBe(f.original);
  });

  it('does not discard pending library edits through saved-target reload', async () => {
    const f = await failedRecoveryTarget();
    service.projectOpen.calls.reset();
    window['libraryDependencies'].status.and.resolveTo({ dirty: true, busy: false });
    await expectAsync(service.reloadSavedRecoveryTarget(target)).toBeRejectedWithError(/Pending library-manager edits/);
    expect(service.projectOpen).not.toHaveBeenCalled();
    expect(service.projectLifecycle.hasActive(target)).toBeFalse();
    expect(files.get(`${target}/project.abi`)).toBe(f.original);
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
  });

  it('keeps an unserializable recovery-target view active and releases only its own reload lease', async () => {
    const f = await failedRecoveryTarget();
    service.projectOpen.calls.reset();
    f.application.captureBlocklyRecoveryFragment.and.resolveTo({ error: 'target serializer unavailable' });
    const result = await service.reloadSavedRecoveryTarget(target);
    expect(result.ok).toBeFalse(); expect(result.ready).toBeFalse();
    expect(result.activationBlocked.reason).toBe('partial-canvas-unavailable');
    expect(result.recoveryReload).toBeUndefined();
    expect(service.projectOpen).not.toHaveBeenCalled();
    expect(service.projectLifecycle.hasActive(target)).toBeFalse();
    expect(service.currentProjectPath).toBe(target);
    expect(files.get(`${target}/project.abi`)).toBe(f.original);
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
  });

  it('does not turn an unsuccessful normal target reload into readiness', async () => {
    const f = await failedRecoveryTarget();
    service.projectOpen.calls.reset();
    service.projectOpen.and.resolveTo(false);
    const result = await service.reloadSavedRecoveryTarget(target);
    expect(result.ok).toBeFalse(); expect(result.ready).toBeFalse();
    expect(result.recoveryReload.ready).toBeFalse();
    expect(result.loadStatus.error).toBe('missing library');
    expect(service.projectLifecycle.hasActive(target)).toBeFalse();
    expect(files.get(`${target}/project.abi`)).toBe(f.original);
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
  });

  it('releases its reload lease after the saved primary changes during partial capture', async () => {
    const f = await failedRecoveryTarget();
    service.projectOpen.calls.reset();
    f.application.captureBlocklyRecoveryFragment.and.callFake(async () => {
      files.set(`${target}/project.abi`, '{"newer":"retained target document"}');
      return { documentText: '{}' };
    });
    // Capturing the changed primary is not permitted to silently adopt it.
    await expectAsync(service.reloadSavedRecoveryTarget(target)).toBeRejected();
    expect(service.projectOpen).not.toHaveBeenCalled();
    expect(service.projectLifecycle.hasActive(target)).toBeFalse();
    expect(files.get(`${target}/project.abi`)).toBe('{"newer":"retained target document"}');
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
  });

  it('advances an existing same-renderer recovery capability through normal typed CAS even outside child bootstrap', async () => {
    const f = await failedRecoveryTarget();
    service.createProjectDataStore = () => ({ flushPending: async () => {}, collectReferences: () => [], validateReferences: async () => ({ valid: true, issues: [] }) });
    fs.projectFilePublicationVersion = 2;
    fs.replaceProjectText = jasmine.createSpy('normalizeCAS').and.callFake(async request => {
      const path = `${request.projectPath}/${request.fileName}`;
      if (`sha256:${await sha256Hex(files.get(path)!)}` !== request.expectedHash) return { status: 'CONFLICT' };
      files.set(path, request.content);
      return { status: 'COMMITTED', hash: `sha256:${await sha256Hex(request.content)}`, backupHash: request.expectedHash };
    });
    expect(service.independentRepairNormalization).toBeUndefined();
    await service.ensureProjectDataSchemaForLoad(target, JSON.parse(f.original), f.original);
    const admitted = await service.inspectSavedRecoveryTarget(target);
    expect(admitted.scope).toBe('saved-recovery-project'); expect(admitted.abiHash).toBe(`sha256:${await sha256Hex(files.get(`${target}/project.abi`)!)}`);
    expect(admitted.recoveryArchive).toBe(f.result.recoveryArchive); expect(admitted.sourceProject).toBe(source);
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
  });

  for (const changed of ['wrong-before', 'external-after', 'session-changed']) it(`does not rebind a recovery marker after ${changed}`, async () => {
    const f = await failedRecoveryTarget(), prior = await service.inspectSavedRecoveryTarget(target);
    const expectedAfter = '{"normalized":"only acknowledged"}', afterHash = `sha256:${await sha256Hex(expectedAfter)}`;
    if (changed !== 'wrong-before') files.set(`${target}/project.abi`, changed === 'external-after' ? '{"external":"retained"}' : expectedAfter);
    let checks = 0;
    await expectAsync(service.recoveryTargets.advanceNormalization(target, {
      beforeAbiHash: changed === 'wrong-before' ? 'sha256:' + '0'.repeat(64) : prior.abiHash, afterAbiHash: afterHash,
      publication: { status: 'COMMITTED', hash: afterHash, backupHash: prior.abiHash },
    }, () => { if (changed === 'session-changed' && ++checks > 1) throw new Error('stale session'); })).toBeRejected();
    if (changed === 'wrong-before') expect((await service.inspectSavedRecoveryTarget(target)).abiHash).toBe(prior.abiHash);
    else expect(await service.inspectSavedRecoveryTarget(target)).toBeNull();
    expect(files.get(`${source}/project.abi`)).toBe(f.original);
    if (changed === 'external-after') expect(files.get(`${target}/project.abi`)).toBe('{"external":"retained"}');
  });
});

describe('Coder Save As preserves the saved source', () => {
  const source = '/projects/A', target = '/projects/B';
  let service: any, files: Map<string, string>, directories: Set<string>, original: any;
  let app: any, snapshot: any, fs: any, fsp: any;
  beforeEach(() => {
    original = { fs: window['fs'], fsp: window['fsp'], path: window['path'], libraryDependencies: window['libraryDependencies'], packageJson: window['packageJson'] };
    window['libraryDependencies'] = undefined;
    files = new Map([[`${source}/package.json`, '{"name":"A","type":"coder","cloudId":"original","path":"/projects/A"}'],
      [`${source}/main.cpp`, 'saved'], [`${source}/assets/data.bin`, 'resource']]);
    window['packageJson'] = JSON.parse(files.get(`${source}/package.json`)!);
    directories = new Set([source, '/projects']);
    fs = {
      existsSync: path => files.has(path) || directories.has(path), realpathAsync: async path => path,
      isIndependentCoderCopy: path => files.has(`${path}/${coderIsolationMarker}`),
      readDirSync: () => [],
      readFileSync: path => { if (!files.has(path)) throw new Error('ENOENT'); return files.get(path); },
      writeFileSync: jasmine.createSpy('write').and.callFake((path, text) => files.set(path, text)),
      copyProjectDirectory: jasmine.createSpy('copy').and.callFake((from, to, independentCoder) => {
        for (const [path, text] of [...files]) if (path.startsWith(from + '/')) files.set(to + path.slice(from.length), text);
        if (independentCoder) files.set(`${to}/${coderIsolationMarker}`, '');
      }),
    };
    fsp = {
      mkdir: jasmine.createSpy('mkdir').and.callFake(async path => { if (fs.existsSync(path)) throw new Error('EEXIST'); directories.add(path); }),
      rm: jasmine.createSpy('rm').and.callFake(async path => {
        directories.delete(path); for (const file of [...files.keys()]) if (file.startsWith(path + '/')) files.delete(file);
      }),
    };
    Object.assign(window, { fs, fsp, path: {
      join: (...parts) => parts.join('/'), resolve: path => path, normalize: path => path,
      basename: path => path.slice(path.lastIndexOf('/') + 1), dirname: path => path.slice(0, path.lastIndexOf('/')),
      isAbsolute: path => path.startsWith('/'), isExists: fs.existsSync,
      relative: (from, to) => to.startsWith(from + '/') ? to.slice(from.length + 1) : '../' + to.split('/').pop(),
    } });
    service = Object.create(ProjectService.prototype);
    service.electronService = { isElectron: true };
    service.currentProjectPathSubject = new BehaviorSubject(source);
    service.libraryChanges = new Map(); service.coderProjectContexts = new Map(); service.projectLifecycle = new ProjectLifecycleGate();
    service.dependencyLifecycleState = { isStopping: () => false, get: () => undefined };
    service.translate = { instant: () => 'AI 任务正在运行，请等待完成后再另存为。' };
    snapshot = { assertCurrent: jasmine.createSpy('assert').and.resolveTo(), release: jasmine.createSpy('release'),
      write: jasmine.createSpy('snapshotWrite').and.callFake(async path => files.set(`${path}/main.cpp`, 'unsaved')),
      complete: jasmine.createSpy('complete').and.resolveTo() };
    app = { hasRunningAi: () => false, hasActiveProjectMutation: () => false,
      prepareProjectCopy: jasmine.createSpy('prepare').and.resolveTo(snapshot) };
    service.injector = { get: () => app };
    service.save = jasmine.createSpy('save').and.throwError('Must not save A');
    service.projectOpen = jasmine.createSpy('open').and.callFake(async path => { service.currentProjectPathSubject.next(path); return true; });
  });
  afterEach(() => Object.assign(window, original));

  for (const mode of ['coder']) {
    it(`writes the dirty ${mode} snapshot to B and preserves every source file`, async () => {
      if (mode === 'blockly') { files.set(`${source}/project.abi`, '{"saved":true}'); files.set(`${source}/package.json`, '{"name":"A","type":"blockly","path":"/projects/A"}'); }
      const before = [...files];
      await service.saveAs(target);
      for (const [path, text] of before) expect(files.get(path)).withContext(path).toBe(text);
      expect(files.get(`${target}/main.cpp`)).toBe('unsaved');
      expect(files.get(`${target}/assets/data.bin`)).toBe('resource');
      expect(JSON.parse(files.get(`${target}/package.json`)!)).toEqual({ name: 'b', nickname: 'B', type: mode, path: target });
      expect(service.save).not.toHaveBeenCalled(); expect(snapshot.complete).toHaveBeenCalled();
      expect(service.currentProjectPath).toBe(target); expect(service.projectLifecycle.hasActive(source)).toBeFalse();
    });
    it(`rejects active AI before preparing a ${mode} copy`, async () => {
      app.hasRunningAi = () => true;
      await expectAsync(service.saveAs(target)).toBeRejectedWithError(/AI 任务正在运行/);
      expect(app.prepareProjectCopy).not.toHaveBeenCalled(); expect(fsp.mkdir).not.toHaveBeenCalled();
    });
  }
  it('preserves B identity even when its package.json had an unsaved buffer', async () => {
    snapshot.coderManifestText = '{"name":"A","cloudId":"old","description":"dirty","path":"/projects/A"}';
    await service.saveAs(target);
    expect(JSON.parse(files.get(`${target}/package.json`)!)).toEqual({ name: 'b', nickname: 'B', description: 'dirty', path: target });
  });
  for (const dirty of ['int main() {}', 'null', '[]', '{"dependencies":[]}', '{"devDependencies":{"lib":1}}', '{"type":"blockly"}']) {
    it(`rejects invalid dirty package.json (${dirty}) before publication and allows a same-path retry`, async () => {
      const original = [...files];
      snapshot.coderManifestText = dirty;
      await expectAsync(service.saveAs(target)).toBeRejectedWithError(/package\.json/);
      expect(fsp.mkdir).not.toHaveBeenCalled();
      expect(snapshot.write).not.toHaveBeenCalled();
      expect(snapshot.complete).not.toHaveBeenCalled();
      expect(snapshot.release).toHaveBeenCalled();
      expect([...files]).toEqual(original);
      expect(service.currentProjectPath).toBe(source);
      snapshot.coderManifestText = '{"type":"coder","description":"fixed"}';
      await service.saveAs(target);
      expect(JSON.parse(files.get(`${target}/package.json`)!).description).toBe('fixed');
    });
  }
  it('includes pending dependency edits without saving the original manifest', async () => {
    service.libraryChanges.set(source.toLowerCase(), { name: 'A', type: 'coder', dependencies: { local: '2' } });
    const before = files.get(`${source}/package.json`);
    await service.saveAs(target);
    expect(JSON.parse(files.get(`${target}/package.json`)!).dependencies).toEqual({ local: '2' });
    expect(files.get(`${source}/package.json`)).toBe(before);
  });
  it('keeps editors untouched and creates no directory when snapshot capture fails', async () => {
    app.prepareProjectCopy.and.rejectWith(new Error('editor not ready'));
    await expectAsync(service.saveAs(target)).toBeRejectedWithError('editor not ready');
    expect(fsp.mkdir).not.toHaveBeenCalled(); expect(service.currentProjectPath).toBe(source);
    expect(service.projectLifecycle.hasActive(source)).toBeFalse();
  });
  it('preserves pending libraries and dirty manifest editor content together', async () => {
    service.libraryChanges.set(source.toLowerCase(), { name: 'A', dependencies: { local: '2' } });
    snapshot.coderManifestText = '{"name":"A","description":"unsaved","dependencies":{"local":"1"}}';
    await service.saveAs(target);
    const copy = JSON.parse(files.get(`${target}/package.json`)!);
    expect(copy.description).toBe('unsaved'); expect(copy.dependencies).toEqual({ local: '2' });
    expect(JSON.parse(files.get(`${source}/package.json`)!).cloudId).toBe('original');
  });
  it('rejects existing and nested destinations without deleting their data', async () => {
    directories.add(target); files.set(`${target}/keep`, 'keep');
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/已存在/);
    await expectAsync(service.saveAs(source + '/copy')).toBeRejectedWithError(/当前项目内部/);
    expect(fsp.rm).not.toHaveBeenCalled(); expect(app.prepareProjectCopy).not.toHaveBeenCalled();
  });
  it('does not delete a destination created concurrently while capturing editors', async () => {
    app.prepareProjectCopy.and.callFake(async () => { directories.add(target); files.set(`${target}/keep`, 'keep'); return snapshot; });
    await expectAsync(service.saveAs(target)).toBeRejectedWithError('EEXIST');
    expect(fsp.rm).not.toHaveBeenCalled(); expect(files.get(`${target}/keep`)).toBe('keep');
  });
  it('preserves a possibly published copy when editor writing fails and keeps unsaved source buffers', async () => {
    snapshot.write.and.rejectWith(new Error('disk full'));
    const before = [...files];
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/disk full/);
    for (const [path, text] of before) expect(files.get(path)).toBe(text);
    expect(directories.has(target)).toBeTrue(); expect(fsp.rm).not.toHaveBeenCalled();
    expect(snapshot.complete).not.toHaveBeenCalled(); expect(service.projectOpen).not.toHaveBeenCalled();
    expect(snapshot.release).toHaveBeenCalled();
  });
  it('rejects an AI task that starts during snapshot capture', async () => {
    app.prepareProjectCopy.and.callFake(async () => { app.hasRunningAi = () => true; return snapshot; });
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/AI 任务正在运行/);
    expect(fsp.mkdir).not.toHaveBeenCalled(); expect(snapshot.release).toHaveBeenCalled();
  });
  it('rejects changed editor contents before activation', async () => {
    snapshot.write.and.callFake(async path => { files.set(`${path}/main.cpp`, 'snapshot'); snapshot.assertCurrent.and.rejectWith(new Error('editor changed')); });
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/editor changed/);
    expect(service.projectOpen).not.toHaveBeenCalled(); expect(files.get(`${source}/main.cpp`)).toBe('saved');
    expect(directories.has(target)).toBeTrue(); expect(files.get(`${target}/main.cpp`)).toBe('snapshot');
    expect(fsp.rm).not.toHaveBeenCalled(); expect(snapshot.complete).not.toHaveBeenCalled();
  });
  it('keeps a complete copy and original buffers when activation is refused', async () => {
    service.projectOpen.and.resolveTo(false);
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/项目已另存至/);
    expect(files.get(`${target}/main.cpp`)).toBe('unsaved'); expect(snapshot.complete).not.toHaveBeenCalled();
    expect(fsp.rm).not.toHaveBeenCalled(); expect(service.currentProjectPath).toBe(source);
  });
  it('refuses a stale same-path editor session', async () => {
    const active = { signal: { aborted: false } };
    service.dependencyLifecycleState = { get: () => active, isStopping: () => false };
    app.prepareProjectCopy.and.callFake(async () => { active.signal.aborted = true; return snapshot; });
    await expectAsync(service.saveAs(target)).toBeRejectedWithError(/会话已切换/);
    expect(fs.copyProjectDirectory).not.toHaveBeenCalled();
  });
});
