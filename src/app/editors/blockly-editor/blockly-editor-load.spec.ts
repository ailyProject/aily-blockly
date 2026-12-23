import { BehaviorSubject, Subject } from 'rxjs';
import { signal } from '@angular/core';
import { fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { describeSavedBlocks } from './utils/blockly-opening-preview';
import * as Blockly from 'blockly';
import { BlocklyEditorComponent } from './blockly-editor.component';
import { ProjectService, projectDataRuntime } from '@domain/project/public-api';
import { BlocklyService } from './services/blockly.service';
import { canTransferProjectAbi } from './utils/project-abi-transfer';
import { BlocklyLibraryPackageService } from '@domain/dependencies/public-api';
import { hashAbsText } from '../../integrations/blockly/abs/abs-identity-map';
import { projectResourceGc } from './services/project-resource-gc.service';
import { ProjectApplicationAdapter } from '../../integrations/project/project-application.adapter';
import { NoticeService } from '@core/app-shell/public-api';

describe('Blockly startup source and environment settlement', () => {
  it('keeps a host-activated view revision while the editor accepts its route', async () => {
    const route = new Subject<{ path: string }>();
    const board = new Subject<never>();
    let projectPath = '/activated';
    const registerRoute = jasmine.createSpy('registerRoute').and.callFake((path: string) => { projectPath = path; });
    const component: any = Object.create(BlocklyEditorComponent.prototype);
    Object.assign(component, {
      activatedRoute: { queryParams: route }, projectLoadSequence: 0,
      _projectService: { init() {}, bindPreprocessSaveGuard: () => () => {} },
      _builderService: { init() {} }, _uploadService: { init() {} },
      projectService: {
        get currentProjectPath() { return projectPath; }, set currentProjectPath(path: string) { registerRoute(path); },
        boardConfigUpdatedSubject: board, cloudBoardHydratedSubject: new Subject(), beginBlocklyProjectLoad() {},
      },
      generatorRuntime: { isActive: () => false },
      loadProject: async (_path: string, assertCurrent: () => void) => assertCurrent(),
    });
    spyOn(projectDataRuntime, 'configure');
    spyOn(projectDataRuntime, 'getSessionToken').and.returnValue('session');
    spyOn(window.history, 'replaceState'); spyOn(window.history, 'pushState');
    component.ngOnInit();
    try {
      route.next({ path: '/activated' });
      await Promise.resolve();
      expect(component.loadedProjectPath).toBe('/activated');
      expect(registerRoute).not.toHaveBeenCalled();
      route.next({ path: '/route-only' });
      await Promise.resolve();
      expect(registerRoute).toHaveBeenCalledOnceWith('/route-only');
      expect(component.loadedProjectPath).toBe('/route-only');
    } finally { component.projectRouteSubscription.unsubscribe(); component.boardConfigUpdatedSubscription.unsubscribe(); }
  });

  it('checks the original ABS journal before asking the dependency owner even without a linked environment', async () => {
    const originalStorage = window['fs'], originalLibraries = window['libraryDependencies'];
    const order: string[] = [];
    const adapter = Object.create(ProjectApplicationAdapter.prototype) as ProjectApplicationAdapter;
    window['fs'] = { projectSyncStorageVersion: 2, openProjectSyncStorage: async () => ({
      read: async (key: string) => { order.push(key); return null; },
      withLock: () => { throw Error('A project without a prepared transaction has no lock work.'); },
    }) } as any;
    window['libraryDependencies'] = { environmentVersion: 2, pendingEnvironment: async () => { order.push('dependencies'); return []; } };
    try {
      await adapter.settleEnvironmentBeforeOpen('D:/project', () => {});
      expect(order).toEqual(['prepared.json', 'operation.json', 'dependencies']);
    } finally {
      window['fs'] = originalStorage;
      window['libraryDependencies'] = originalLibraries;
    }
  });
});

describe('legacy native-procedure library validation', () => {
  function fixture() {
    const service: any = Object.create(BlocklyLibraryPackageService.prototype);
    service.electronService = { exists: () => true, readFile: () => 'Arduino.forBlock.procedures_defnoreturn = () => "";' };
    const snapshot: any = { readErrors: [], packageJson: { name: '@aily-project/lib-core-functions', version: '0.0.1' },
      blockJson: [], toolboxJson: { kind: 'category', name: '函数定义', custom: 'PROCEDURE' },
      paths: { packageJson: 'package.json', blockJson: 'block.json', toolboxJson: 'toolbox.json', generatorJs: 'generator.js' } };
    snapshot.toolboxRoot = snapshot.toolboxJson;
    return { service, snapshot };
  }
  it('accepts the published dynamic native-procedure category without declarative shapes or static contents', () => {
    const { service, snapshot } = fixture();
    expect(service.validateLibraryPackage(snapshot).errors).toEqual([]);
  });
  it('still rejects an empty shape list from an ordinary or new functions library', () => {
    const { service, snapshot } = fixture();
    snapshot.packageJson.version = '1.0.1';
    expect(service.validateLibraryPackage(snapshot).valid).toBeFalse();
  });
  it('keeps malformed static categories and unknown dynamic callbacks invalid', () => {
    const { service, snapshot } = fixture();
    snapshot.toolboxJson.custom = 'UNKNOWN';
    expect(service.validateLibraryPackage(snapshot).valid).toBeFalse();
  });
  it('keeps a broken generator invalid even for the legacy native library', () => {
    const { service, snapshot } = fixture();
    service.electronService.readFile = () => 'Arduino.forBlock.broken = ;';
    expect(service.validateLibraryPackage(snapshot).valid).toBeFalse();
  });
});

describe('failed Blockly open recovery', () => {
  function dependencyFailureFixture() {
    const projectPath = '/linkbit';
    const component: any = Object.create(BlocklyEditorComponent.prototype);
    const session = { signal: new AbortController().signal };
    component.projectLoadSequence = 1;
    component.projectService = {
      currentProjectPath: projectPath, projectViewRevision: 2, isProjectOpening: false,
      isProjectTransitionInProgress: jasmine.createSpy('transition').and.returnValue(false),
      getBlocklyProjectLoadStatus: jasmine.createSpy('status').and.returnValue({ error: 'dependencies not ready' }),
      projectOpen: jasmine.createSpy('projectOpen').and.resolveTo(true),
      assertProjectDependencySession: jasmine.createSpy('assertProjectDependencySession'),
      assertActiveProjectDirectory: jasmine.createSpy('assertActiveProjectDirectory'),
    };
    return { component, projectPath, session };
  }

  it('retries the failed project through the native reload and ignores duplicate clicks', async () => {
    const { component, projectPath, session } = dependencyFailureFixture();
    let finish!: (value: boolean) => void;
    component.projectService.projectOpen.and.returnValue(new Promise<boolean>(resolve => { finish = resolve; }));
    const retry = component.createDependencyLoadRetry(projectPath, session);
    retry();
    retry();
    expect(component.projectService.assertProjectDependencySession).toHaveBeenCalledOnceWith(session);
    expect(component.projectService.assertActiveProjectDirectory).toHaveBeenCalledOnceWith(projectPath);
    expect(component.projectService.projectOpen).toHaveBeenCalledOnceWith(projectPath, { reason: 'reload', saveBeforeReload: false });
    finish(true);
    await Promise.resolve();
  });

  it('does not accept an old or newly busy retry action for the current project path', () => {
    const { component, projectPath, session } = dependencyFailureFixture();
    const retry = component.createDependencyLoadRetry(projectPath, session);
    component.projectService.isProjectOpening = true;
    retry();
    component.projectService.isProjectOpening = false;
    component.projectService.assertActiveProjectDirectory.and.throwError('directory replaced');
    retry();
    component.projectService.assertActiveProjectDirectory.and.stub();
    component.projectService.projectViewRevision++;
    retry();
    expect(component.projectService.projectOpen).not.toHaveBeenCalled();
  });

  for (const settingsChanged of [false, true]) for (const toolboxReady of [false, true]) {
    it(`${toolboxReady ? 'preserves a loaded toolbox' : 'disposes an unprepared runtime'} after ${settingsChanged ? 'compile settings change' : 'program load failure'}`, async () => {
      const route = new Subject<any>(); const board = new Subject<any>();
      const component: any = Object.create(BlocklyEditorComponent.prototype);
      Object.assign(component, {
        projectLoadSequence: 0, activatedRoute: { queryParams: route },
        _projectService: { init() {}, bindPreprocessSaveGuard: () => () => {} }, _builderService: { init() {} }, _uploadService: { init() {} },
        projectService: { boardConfigUpdatedSubject: board, cloudBoardHydratedSubject: new Subject(), beginBlocklyProjectLoad() {},
          markBlocklyProjectLoadFailed: jasmine.createSpy('failed') },
        uiService: { updateFooterState: jasmine.createSpy('footer') },
        noticeService: { update: jasmine.createSpy('notice') }, translate: { instant: (key: string) => key },
        message: { error: jasmine.createSpy('error') },
        localLibrarySyncService: { stop: jasmine.createSpy('stop') },
        clearProjectLoadedCodeRefreshTimer: jasmine.createSpy('clearRefresh'),
        stopPackageJsonDependencyWatch: jasmine.createSpy('stopWatch'),
        abortFailedProjectLoad: jasmine.createSpy('abort'),
        loadProject: async () => {
          if (toolboxReady) component.toolboxReadyProjectPath = '/failed';
          throw settingsChanged
            ? Object.assign(new Error('Compile settings changed.'), { code: 'PROJECT_DEPENDENCY_CANCELLED', reason: 'compile-settings-changed' })
            : new Error('Blockly changed or discarded persisted state at /attributes/extraState.');
        },
      });
      spyOn(projectDataRuntime, 'configure');
      spyOn(projectDataRuntime, 'getSessionToken').and.returnValue('session');
      spyOn(window.history, 'replaceState'); spyOn(window.history, 'pushState');
      component.ngOnInit();
      try {
        route.next({ path: '/failed' });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(component.loadedProjectPath).toBeUndefined();
        expect(component.projectService.markBlocklyProjectLoadFailed).toHaveBeenCalledWith('/failed',
          jasmine.stringMatching(settingsChanged ? /Compile settings changed/ : /extraState/), undefined, true);
        expect(component.noticeService.update).toHaveBeenCalledOnceWith(jasmine.objectContaining({ state: 'error' }));
        expect(component.message.error).not.toHaveBeenCalled();
        expect(component.uiService.updateFooterState).toHaveBeenCalledWith({ owner: 'blockly-project-load', text: '' });
        if (toolboxReady) {
          expect(component.abortFailedProjectLoad).not.toHaveBeenCalled();
          expect(component.toolboxOnlyProjectPath).toBe('/failed');
          expect(component.stopPackageJsonDependencyWatch).toHaveBeenCalled();
        } else {
          expect(component.abortFailedProjectLoad).toHaveBeenCalled();
        }
      } finally { component.projectRouteSubscription.unsubscribe(); component.boardConfigUpdatedSubscription.unsubscribe(); }
    });
  }

  it('retains an existing actionable dependency notice instead of replacing it or showing a top error', () => {
    const component: any = Object.create(BlocklyEditorComponent.prototype);
    Object.assign(component, {
      noticeService: { update: jasmine.createSpy('notice') },
      message: { error: jasmine.createSpy('toast') },
      uiService: { updateFooterState: jasmine.createSpy('footer') },
      projectService: { markBlocklyProjectLoadFailed: jasmine.createSpy('failed') },
    });
    const error = Object.assign(new Error('missing definitions'), { blocklyProjectLoadNotice: true });
    component.reportProjectLoadFailure('/active', error);
    expect(component.noticeService.update).not.toHaveBeenCalled();
    expect(component.message.error).not.toHaveBeenCalled();
    expect(component.uiService.updateFooterState).toHaveBeenCalledOnceWith({ owner: 'blockly-project-load', text: '' });
    expect(component.projectService.markBlocklyProjectLoadFailed).toHaveBeenCalledOnceWith('/active',
      jasmine.stringMatching(/missing definitions/), undefined, true);
  });
});

describe('deep project ABI parser transport', () => {
  it('bypasses structured cloning of long graphs without parsing twice', async () => {
    const component: any = Object.create(BlocklyEditorComponent.prototype);
    const text = '['.repeat(2300) + '0' + ']'.repeat(2300);
    component.waitForNextFrame = jasmine.createSpy('frame').and.resolveTo();
    component.parseProjectAbiContentInWorker = jasmine.createSpy('worker').and.throwError('must not transfer');
    const parsed = await component.parseProjectAbiContent(text);
    let tail = parsed; for (let i = 0; i < 2300; i++) tail = tail[0];
    expect(tail).toBe(0);
    expect(component.parseProjectAbiContentInWorker).not.toHaveBeenCalled();
    expect(component.waitForNextFrame).toHaveBeenCalledTimes(1);
    await expectAsync(component.parseProjectAbiContent('['.repeat(2300))).toBeRejectedWithError(SyntaxError);
  });
  it('ignores braces, escaped quotes and backslashes inside saved strings', () => {
    expect(canTransferProjectAbi(JSON.stringify({ text: '{[\\"'.repeat(3000) }))).toBeTrue();
    expect(canTransferProjectAbi('['.repeat(256) + '0' + ']'.repeat(256))).toBeTrue();
    expect(canTransferProjectAbi('['.repeat(257) + '0' + ']'.repeat(257))).toBeFalse();
  });
});

describe('saved Blockly structure while dependencies are pending', () => {
  it('counts the active page only, skips dormant shadows and bounds the rows of a long stack', () => {
    const root: any = { type: 'arduino_loop', inputs: {
      A: { block: { type: 'variables_get', fields: { VAR: { id: 'v' } } }, shadow: { type: 'unused' } },
      B: { shadow: { type: 'default' } },
    } };
    let tail = root;
    for (let i = 0; i < 16000; ++i) {
      tail.next = { block: { type: 'next' } };
      tail = tail.next.block;
    }
    const saved = { activePageId: 'two', sharedModel: { variables: [{ id: 'v', name: '<first>' }] },
      pages: [{ id: 'one' }, { id: 'two', title: 'active', content: { blocks: { blocks: [root] } } }] };
    const preview = describeSavedBlocks(saved, 'example')!;
    expect(preview.page).toBe('active');
    expect(preview.count).toBe(16003);
    expect(preview.roots[0].rows.length).toBe(16);
    expect(preview.roots[0].rows[1]).toEqual({ type: 'variables_get', name: '<first>', depth: 1 });
    expect(preview.roots[0].rows[2].type).toBe('default');
    expect(root.inputs.A.shadow.type).toBe('unused');
    expect(describeSavedBlocks({ blocks: { blocks: [null] } }, 'invalid')).toBeUndefined();
  });
});

describe('project load normalization context', () => {
  let component: any;
  let current: boolean;
  let previousFs: any;
  let files: Map<string, string>;
  let readFailures: Map<string, Error>;
  let writerBusy: Error | undefined;
  let storageReplace: jasmine.Spy;
  const guard = () => { if (!current) throw new Error('stale load'); };
  beforeEach(() => {
    current = true;
    previousFs = window['fs']; files = new Map([['project.abi', '{}']]);
    readFailures = new Map(); writerBusy = undefined;
    // Exercise the actual v2 open/restore boundary, including its explicit
    // contextBridge settlement protocol. These legacy-document fixtures have
    // no ABS generation; opening them must not invent one or write any cache.
    window['fs'] = { projectSyncStorageVersion: 2, openProjectSyncStorage: async (_project, assertCurrent) => {
      assertCurrent();
      const read = async (key: string) => {
        assertCurrent();
        if (readFailures.has(key)) throw readFailures.get(key);
        return files.get(key) ?? null;
      };
      storageReplace = jasmine.createSpy('storageReplace').and.callFake(async (key: string, expected: string | null, text: string | null) => {
        assertCurrent(); const before = await read(key);
        if ((before === null ? null : await hashAbsText(before)) !== expected) return false;
        if (text === null) files.delete(key); else files.set(key, text);
        return true;
      });
      return { read, withLock: operation => new Promise((resolve, reject) => {
        assertCurrent();
        if (writerBusy) { reject(writerBusy); return; }
        expect(operation({ read, replace: storageReplace }, result => result.ok === true ? resolve(result.value)
          : reject(Object.assign(new Error(result.error.message), { code: result.error.code })))).toBeUndefined();
      }) };
    } } as any;
    component = Object.create(BlocklyEditorComponent.prototype);
    component.electronService = { pathJoin: (...parts: string[]) => parts.join('/'),
      readFileAsync: jasmine.createSpy('read').and.callFake(async () => files.get('project.abi')) };
    component.parseProjectAbiContent = jasmine.createSpy('parse').and.callFake(async text => JSON.parse(text));
    component.projectService = { ensureProjectDataSchemaForLoad: jasmine.createSpy('normalize').and.callFake(async (_path, document) => document) };
    component.blocklyService = { normalizeProjectAbiForLoad: jasmine.createSpy('model').and.callFake(value => value) };
  });
  afterEach(() => {
    if (storageReplace) expect(storageReplace).not.toHaveBeenCalled();
    window['fs'] = previousFs;
  });
  it('shows only a delayed outline before normalization and clears it when the session is aborted', fakeAsync(() => {
    const preview = component.blocklyService.openingPreview = signal<any>(undefined);
    const session = new AbortController();
    files.set('project.abi', '{"blocks":{"blocks":[{"type":"arduino_setup"}]}}');
    component.startOpeningRead('D:/project', 'name', session, guard);
    tick(319);
    expect(preview()).toBeUndefined();
    tick(1);
    expect(preview()?.count).toBe(1);
    expect(component.projectService.ensureProjectDataSchemaForLoad).not.toHaveBeenCalled();
    expect(component.blocklyService.normalizeProjectAbiForLoad).not.toHaveBeenCalled();
    session.abort();
    expect(preview()).toBeUndefined();
    expect(component.openingRead).toBeUndefined();
  }));
  it('never lets a superseded read replace the next project or its preview', fakeAsync(() => {
    const preview = component.blocklyService.openingPreview = signal<any>(undefined);
    let finish!: (text: string) => void;
    const old = new AbortController(), next = new AbortController();
    const text = '{"blocks":{"blocks":[{"type":"arduino_loop"}]}}';
    component.electronService.readFileAsync.and.returnValues(new Promise<string>(resolve => finish = resolve), Promise.resolve(text));
    component.startOpeningRead('D:/old', 'old', old, guard);
    component.startOpeningRead('D:/next', 'next', next, guard);
    tick(320);
    old.abort();
    finish('{}');
    flushMicrotasks();
    expect(preview()?.title).toBe('next');
    expect(component.parseProjectAbiContent).toHaveBeenCalledTimes(1);
    next.abort();
  }));
  for (const changed of [false, true]) {
    it(`uses the authoritative disk read when prefetched bytes ${changed ? 'have changed' : 'match'}`, async () => {
      component.blocklyService.openingPreview = signal(undefined);
      const session = new AbortController();
      files.set('project.abi', '{"blocks":{"blocks":[{"type":"arduino_setup","id":"a"}]}}');
      component.startOpeningRead('D:/project', 'name', session, guard);
      try {
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(component.openingRead.saved.text).toBe(files.get('project.abi'));
        if (changed) files.set('project.abi', '{"blocks":{"blocks":[{"type":"arduino_loop","id":"b"}]}}');
        const opened = await component.loadProjectAbiDocument('D:/project', guard, session.signal);
        expect(opened.diskText).toBe(files.get('project.abi'));
        expect(opened.document).toEqual(JSON.parse(files.get('project.abi')!));
        expect(component.parseProjectAbiContent).toHaveBeenCalledTimes(changed ? 2 : 1);
      } finally { session.abort(); }
    });
  }
  it('does not begin migration after navigation during the file read', async () => {
    component.electronService.readFileAsync.and.callFake(async () => { current = false; return '{}'; });
    await expectAsync(component.loadProjectAbiDocument('D:/old', guard)).toBeRejectedWithError('stale load');
    expect(component.parseProjectAbiContent).not.toHaveBeenCalled();
    expect(component.projectService.ensureProjectDataSchemaForLoad).not.toHaveBeenCalled();
  });
  it('does not begin migration after navigation during worker parsing', async () => {
    component.parseProjectAbiContent.and.callFake(async () => { current = false; return {}; });
    await expectAsync(component.loadProjectAbiDocument('D:/old', guard)).toBeRejectedWithError('stale load');
    expect(component.projectService.ensureProjectDataSchemaForLoad).not.toHaveBeenCalled();
  });
  for (const [name, code] of [['prepared.json', 'ABS_BASELINE_CORRUPT'], ['operation.json', 'ABS_OPERATION_CORRUPT']]) {
    it(`opens the saved ABI without publishing when ${name} is corrupt`, async () => {
      const abi = '{"blocks":{"blocks":[{"type":"arduino_setup","id":"saved"}]}}';
      const damaged = '{"version":';
      files.set(name, damaged);
      files.set('project.abi', abi);
      const result = await component.loadProjectAbiDocument('D:/project', guard);
      expect(result.document).toEqual(JSON.parse(abi));
      expect(result.diskText).toBe(abi);
      expect(result.completeAbs).toBeFalse();
      expect(result.loadNormalization).toBeUndefined();
      expect(result.deferredNormalization?.code).toBe(code);
      expect(component.projectService.ensureProjectDataSchemaForLoad.calls.argsFor(0)[2]).toBeUndefined();
      expect(files.get(name)).toBe(damaged);
      expect(files.get('project.abi')).toBe(abi);
    });
  }
  it('rechecks undecodable recovery pointers under the original writer lock', async () => {
    const abi = '{"blocks":{"blocks":[{"type":"arduino_setup","id":"saved"}]}}';
    files.set('project.abi', abi);
    for (const [key, code] of [['prepared.json', 'ABS_BASELINE_CORRUPT'], ['operation.json', 'ABS_OPERATION_CORRUPT']]) {
      readFailures.set(key, Object.assign(new Error('invalid UTF-8 journal'), { code }));
      writerBusy = Object.assign(new Error('active writer'), { code: 'PROJECT_FILE_BUSY' });
      await expectAsync(component.loadProjectAbiDocument('D:/project', guard))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_FILE_BUSY' }));
      writerBusy = undefined;
      const opened = await component.loadProjectAbiDocument('D:/project', guard);
      expect(opened.diskText).toBe(abi);
      expect(opened.deferredNormalization?.code).toBe(code);
      readFailures.delete(key);
    }
    readFailures.set('project.abi', Object.assign(new Error('invalid UTF-8 ABI'), { code: 'ABS_STORAGE_ENCODING_INVALID' }));
    await expectAsync(component.loadProjectAbiDocument('D:/project', guard))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_STORAGE_ENCODING_INVALID' }));
  });
  it('keeps the original recovery error when there is no saved Blockly ABI to load', async () => {
    files.set('prepared.json', '{"version":');
    files.delete('project.abi');
    await expectAsync(component.loadProjectAbiDocument('D:/project', guard))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_BASELINE_CORRUPT' }));
    expect(component.parseProjectAbiContent).not.toHaveBeenCalled();
  });
  it('passes the open preflight with a saved ABI and a corrupt prepare journal', async () => {
    const adapter = Object.create(ProjectApplicationAdapter.prototype) as ProjectApplicationAdapter;
    const previousLibraries = window['libraryDependencies'];
    const pendingEnvironment = jasmine.createSpy('pendingEnvironment').and.resolveTo([]);
    const damaged = '{"version":';
    files.set('prepared.json', damaged);
    window['libraryDependencies'] = { environmentVersion: 2, pendingEnvironment };
    try {
      await adapter.settleEnvironmentBeforeOpen('D:/project', guard);
      expect(pendingEnvironment).toHaveBeenCalledOnceWith('D:/project');
      expect(files.get('prepared.json')).toBe(damaged);
    } finally { window['libraryDependencies'] = previousLibraries; }
  });
  it('defers cold-open dependency discard only when the pending ABS journal fails verification', async () => {
    const damaged = '{"version":';
    files.set('prepared.json', damaged);
    const refusal = new Error("Error invoking remote method 'library-dependencies': Error: An ABS generation is pending. Recover or explicitly abandon it before publishing project files.");
    component.projectService.discardLibraryChanges = jasmine.createSpy('discard').and.rejectWith(refusal);
    expect(await component.restoreSavedLibrariesForOpen('D:/project', guard)).toBeTrue();
    expect(component.projectService.discardLibraryChanges).toHaveBeenCalledOnceWith('D:/project');
    expect(files.get('prepared.json')).toBe(damaged);
    files.delete('project.abi');
    await expectAsync(component.restoreSavedLibrariesForOpen('D:/project', guard))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_BASELINE_CORRUPT' }));
    component.projectService.discardLibraryChanges.and.rejectWith(new Error('disk unavailable'));
    await expectAsync(component.restoreSavedLibrariesForOpen('D:/project', guard)).toBeRejectedWithError('disk unavailable');
  });
  it('passes the same guard to disk and in-memory template normalization', async () => {
    files.set('project.abi', '{"blocks":{"blocks":[]}}');
    const template = { blocks: { blocks: [{ type: 'arduino_setup', id: 'protected', deletable: false }] } };
    component.readCurrentBoardTemplateAbi = jasmine.createSpy('template').and.resolveTo(template);
    const result = await component.loadProjectAbiDocument('D:/project', guard);
    expect(result.usedBoardTemplate).toBeTrue();
    expect(result.diskText).toBe('{"blocks":{"blocks":[]}}');
    expect(component.projectService.ensureProjectDataSchemaForLoad.calls.argsFor(0)[3]).toBe(guard);
    expect(component.projectService.ensureProjectDataSchemaForLoad.calls.argsFor(1)).toEqual(['D:/project', template, undefined, guard]);
  });
  it('anchors exact migration publication bytes rather than rereading a possible external edit', async () => {
    component.projectService.ensureProjectDataSchemaForLoad.and.callFake(async (_path, document, _text, check, published) => {
      check(); published('{"migrated":true}');
      files.set('project.abi', '{"external":true}');
      return document;
    });
    const result = await component.loadProjectAbiDocument('D:/project', guard);
    expect(result.diskText).toBe('{"migrated":true}');
    expect(component.electronService.readFileAsync).toHaveBeenCalledTimes(1);
    expect(files.get('project.abi')).toBe('{"external":true}');
  });
  it('does not return an old document after normalization completes in a new context', async () => {
    component.projectService.ensureProjectDataSchemaForLoad.and.callFake(async () => { current = false; return {}; });
    await expectAsync(component.loadProjectAbiDocument('D:/old', guard)).toBeRejectedWithError('stale load');
    expect(component.blocklyService.normalizeProjectAbiForLoad).not.toHaveBeenCalled();
  });

  it('late failure of a route load cannot abort or mark failed a newer project', async () => {
    const route = new Subject<any>(); const board = new Subject<any>(); let session = 0;
    component.projectLoadSequence = 0; component.loadedProjectPath = null;
    component.activatedRoute = { queryParams: route };
    component._projectService = { init: () => {}, bindPreprocessSaveGuard: () => () => {} }; component._builderService = { init: () => {} }; component._uploadService = { init: () => {} };
    Object.assign(component.projectService, { boardConfigUpdatedSubject: board, cloudBoardHydratedSubject: new Subject(),
      beginBlocklyProjectLoad: () => {}, markBlocklyProjectLoadFailed: jasmine.createSpy('failed') });
    component.abortFailedProjectLoad = jasmine.createSpy('abort'); component.message = { error: jasmine.createSpy('error') };
    let rejectOld!: (error: Error) => void;
    component.loadProject = jasmine.createSpy('load').and.callFake(path => path === 'old'
      ? new Promise((_, reject) => { rejectOld = reject; }) : Promise.resolve());
    spyOn(projectDataRuntime, 'configure').and.callFake(() => { session++; });
    spyOn(projectDataRuntime, 'getSessionToken').and.callFake(() => String(session));
    spyOn(window.history, 'replaceState'); spyOn(window.history, 'pushState');
    component.ngOnInit();
    try {
      route.next({ path: 'old' }); route.next({ path: 'new' });
      rejectOld(new Error('old host acknowledgement failed'));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(component.loadedProjectPath).toBe('new');
      expect(component.abortFailedProjectLoad).not.toHaveBeenCalled();
      expect(component.projectService.markBlocklyProjectLoadFailed).not.toHaveBeenCalled();
      expect(component.message.error).not.toHaveBeenCalled();
    } finally { component.projectRouteSubscription.unsubscribe(); component.boardConfigUpdatedSubscription.unsubscribe(); }
  });
});

describe('Blockly dependency preparation cancellation', () => {
  for (const retained of ['none', 'history', 'companion', 'journal'] as const) {
    it(retained === 'journal' ? 'opens a deferred journal from installed dependencies without preparing library sources'
      : retained === 'none' ? 'still collects an ordinary ABI-only project without history'
      : `retains old baseline-only resources for a plain-ABS load with ${retained}`, async () => {
      const component: any = Object.create(BlocklyEditorComponent.prototype);
      const resources = new Map([['old-baseline-only', 'immutable asset bytes']]);
      const gc = spyOn(projectResourceGc, 'cleanupUnreferencedFiles').and.callFake(() => {
        resources.clear(); return { deleted: ['old-baseline-only'], kept: [], errors: [] } as any;
      });
      const previousBoard = window['boardConfig'];
      Object.assign(component, {
        stopPackageJsonDependencyWatch() {}, clearProjectLoadedCodeRefreshTimer() {},
        configService: { ensureLibraryListForProject: async () => {}, getApplicationName: () => 'isolated' },
        electronService: { readFile: () => '{"name":"isolated","devmode":"arduino"}', setTitle() {},
          pathJoin: (...paths: string[]) => paths.join('/'), exists: (file: string) => retained === 'companion' && file.endsWith('/project.abs') },
        projectService: { discardLibraryChanges: async () => {}, addRecentlyProject() {},
          resolveBoardConfigForRuntime: async () => ({}), loadBoardMenuConfig: async () => {}, isCloudBuild: () => false,
          markBlocklyProjectLoaded() {}, markBlocklyLibraryRuntimeReady() {} },
        applyProjectPackageJson() {}, getDeclaredBlocklyLibraryDependencies: () => new Map(),
        npmService: { ensureProjectDependenciesInstalled: jasmine.createSpy('prepareSources').and.resolveTo(true),
          installedOk: jasmine.createSpy('checkDependencies').and.resolveTo(true),
          getAllInstalledLibraries: async () => [], installBoardDeps: async () => {} },
        blocklyService: { waitForWorkspace: async () => {}, withToolboxRefreshBatch: async work => work(),
          getMissingBlockDefinitions: () => [], acquireWorkspaceEditLease: () => ({ assertCurrent() {}, release() {} }),
          loadProjectDocumentForOpen: async () => {} },
        generatorRuntime: { updateContext() {}, markReady() {} }, uiService: { updateFooterState() {} },
        noticeService: { update: jasmine.createSpy('notice') },
        translate: { instant: text => text }, getMissingProjectLibraries: () => [], waitForNextFrame: async () => {},
        loadProjectAbiDocument: async () => ({ document: { pages: [] }, usedBoardTemplate: false,
          diskText: 'original ABI', completeAbs: false,
          ...(retained === 'history' || retained === 'journal' ? { deferredNormalization: { status: 'DEFERRED', code: 'ABS_LOAD_NORMALIZATION_DEFERRED',
            recovery: { tool: 'project_recover' } } } : {}) }),
        ngZone: { runOutsideAngular: work => work() },
        _projectService: { rememberLoadedProject() {}, syncUsedLibraryManifest: jasmine.createSpy('syncLibraryManifest').and.returnValue(false) },
        scheduleProjectLoadedCodeRefresh() {}, promptLoginForAuthRequiredBoard: async () => {},
        startPackageJsonDependencyWatch() {}, localLibrarySyncService: { start() {} }, checkBlocklyOnboarding() {},
      });
      if (retained === 'journal') component.restoreSavedLibrariesForOpen = async () => true;
      spyOn(console, 'warn'); spyOn(console, 'info');
      try {
        await component.prepareProject('D:/isolated-load', { signal: new AbortController().signal }, () => {});
        expect(gc.calls.count()).toBe(retained === 'none' ? 1 : 0);
        expect(resources.size).toBe(retained === 'none' ? 0 : 1);
        expect(component.npmService.installedOk.calls.count()).toBe(retained === 'journal' ? 1 : 0);
        if (retained === 'journal') {
          expect(component.npmService.ensureProjectDependenciesInstalled).not.toHaveBeenCalled();
          expect(component._projectService.syncUsedLibraryManifest).not.toHaveBeenCalled();
        }
      } finally { window['boardConfig'] = previousBoard; }
    });
  }

  for (const superseded of [false, true]) {
    it(`${superseded ? 'rejects a stale route' : 'captures the dependency session'} after startup configuration is loaded`, async () => {
      const component: any = Object.create(BlocklyEditorComponent.prototype);
      let initialized!: () => void;
      const session = { signal: new AbortController().signal };
      component.configService = { initializeProjectCompileBackend: () => new Promise<void>(resolve => { initialized = resolve; }) };
      component.projectService = {
        getProjectDependencySession: jasmine.createSpy('session').and.returnValue(session),
        assertProjectDependencySession: () => {},
        runProjectDependencyTask: async (_session, work) => work(),
        finishProjectDependencyPreparation: jasmine.createSpy('finish'),
      };
      component.prepareProject = jasmine.createSpy('prepare').and.resolveTo();
      let current = true;
      const pending = component.loadProject('/refresh', () => { if (!current) throw new Error('stale route'); });
      expect(component.projectService.getProjectDependencySession).not.toHaveBeenCalled();
      current = !superseded;
      initialized();
      if (superseded) {
        await expectAsync(pending).toBeRejectedWithError('stale route');
        expect(component.prepareProject).not.toHaveBeenCalled();
      } else {
        await pending;
        expect(component.prepareProject).toHaveBeenCalledTimes(1);
        expect(component.projectService.finishProjectDependencyPreparation).toHaveBeenCalledOnceWith(session);
      }
    });
  }

  it('restores an unchanged viewport without closing a category opened during startup', async () => {
    const host = document.createElement('div');
    host.style.cssText = 'width:800px;height:600px'; document.body.append(host);
    Blockly.Blocks['startup_view_probe'] = {init() {this.appendDummyInput().appendField('probe');}};
    const workspace = Blockly.inject(host, {toolbox: {kind: 'categoryToolbox', contents: [
      {kind: 'category', name: 'Probe', contents: [{kind: 'block', type: 'startup_view_probe'}]},
    ]}, zoom: {startScale: 1, minScale: 0.5, maxScale: 2}, move: {scrollbars: true}});
    const service: any = Object.create(BlocklyService.prototype);
    Object.defineProperty(service, 'workspace', {value: workspace});
    try {
      workspace.getToolbox()!.selectItemByPosition(0);
      await Blockly.renderManagement.finishQueuedRenders();
      expect(workspace.getFlyout()!.isVisible()).toBeTrue();
      service.restoreWorkspaceViewState({scale: 1, scrollX: 0, scrollY: 0});
      expect(workspace.getFlyout()!.isVisible()).toBeTrue();
      service.restoreWorkspaceViewState({scale: 0.75, scrollX: 0, scrollY: 0});
      expect(workspace.scale).toBe(0.75);
    } finally {workspace.dispose(); host.remove(); delete Blockly.Blocks['startup_view_probe'];}
  });
  it('unsubscribes a workspace readiness wait when its session is aborted', async () => {
    const service: any = Object.create(BlocklyService.prototype);
    const ready = new BehaviorSubject(null);
    service.workspaceReadySubject = ready;
    const controller = new AbortController();
    const waiting = service.waitForWorkspace(controller.signal);
    expect(ready.observers.length).toBe(1);
    controller.abort();
    await expectAsync(waiting).toBeRejected();
    expect(ready.observers.length).toBe(0);
  });

  it('cancels a suspended animation frame instead of waiting for it on close', async () => {
    const component: any = Object.create(BlocklyEditorComponent.prototype);
    const controller = new AbortController();
    spyOn(window, 'requestAnimationFrame').and.returnValue(42);
    const cancel = spyOn(window, 'cancelAnimationFrame');
    const waiting = component.waitForNextFrame(controller.signal);
    controller.abort();
    await expectAsync(waiting).toBeRejected();
    expect(cancel).toHaveBeenCalledOnceWith(42);
  });

  it('terminates a cancelled parser worker without starting the main-thread fallback', async () => {
    const component: any = Object.create(BlocklyEditorComponent.prototype);
    const worker = { postMessage: jasmine.createSpy('post'), terminate: jasmine.createSpy('terminate') };
    spyOn(window, 'Worker').and.returnValue(worker as any);
    component.parseProjectAbiContentOnMainThread = jasmine.createSpy('fallback');
    const controller = new AbortController();
    const parsing = component.parseProjectAbiContent('{}', controller.signal);
    controller.abort();
    await expectAsync(parsing).toBeRejected();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(component.parseProjectAbiContentOnMainThread).not.toHaveBeenCalled();
  });

  it('settles a missing-library dialog on close and rejects its old install callback', async () => {
    const lifecycle = (Object.create(ProjectService.prototype) as any).dependencyLifecycle;
    const session = lifecycle.beginPreparation('/project');
    const component: any = Object.create(BlocklyEditorComponent.prototype);
    component.projectService = {
      hasSavedRecoveryTarget: () => false,
      assertProjectDependencySession: (current: any) => lifecycle.assertCurrent(current),
      runProjectDependencyTask: (current: any, work: () => Promise<any>) => lifecycle.run(current, work),
    };
    const closed = new Subject<any>();
    const modal = { afterClose: closed, destroy: jasmine.createSpy('destroy').and.callFake(() => closed.next(undefined)) };
    let install!: () => Promise<void>;
    component.modal = { create: (options: any) => { install = () => options.nzData.installFn([]); return modal; } };
    component.installMissingBlocklyLibraries = jasmine.createSpy('install').and.resolveTo();
    const waiting = lifecycle.run(session, () => component.restoreMissingProjectLibraries('/project', [], session));
    lifecycle.cancel('/project');
    await expectAsync(waiting).toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_DEPENDENCY_CANCELLED' }));
    await lifecycle.waitForIdle(session);
    expect(modal.destroy).toHaveBeenCalledTimes(1);
    await expectAsync(install()).toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_DEPENDENCY_CANCELLED' }));
    expect(component.installMissingBlocklyLibraries).not.toHaveBeenCalled();
    closed.complete();
  });

  for (const recoveryTarget of [false, true]) {
    it(`${recoveryTarget ? 'reports missing libraries without awaiting a human for a verified recovery target' : 'keeps confirmation for an ordinary project'}`, async () => {
      const component: any = Object.create(BlocklyEditorComponent.prototype);
      const controller = new AbortController();
      const session = { signal: controller.signal };
      const current = jasmine.createSpy('assertCurrent');
      component.projectService = {
        assertProjectDependencySession: current,
        hasSavedRecoveryTarget: (project: string) => project === '/target' && recoveryTarget,
      };
      const closed = new Subject<any>();
      component.modal = { create: jasmine.createSpy('create').and.returnValue({ afterClose: closed }) };
      component.electronService = { exists: () => !recoveryTarget };
      component.installMissingBlocklyLibraries = jasmine.createSpy('install');
      const libraries = [{ name: '@aily-project/lib-missing', version: '1.0.0', localPath: '/target/local-library' }];
      const waiting = component.restoreMissingProjectLibraries('/target', libraries, session);
      if (recoveryTarget) {
        // A pending modal must fail immediately, rather than consuming the
        // native startup deadline while Agent tools cannot take over.
        await expectAsync(waiting).toBeRejectedWith(jasmine.objectContaining({
          code: 'PROJECT_RECOVERY_LIBRARY_SOURCE_MISSING',
          message: jasmine.stringMatching(/本地积木库来源不存在/),
        }));
        expect(component.modal.create).not.toHaveBeenCalled();
      } else {
        expect(component.modal.create).toHaveBeenCalledTimes(1);
        closed.next({ result: 'installed' });
        await expectAsync(waiting).toBeResolvedTo(true);
      }
      expect(current).toHaveBeenCalledWith(session);
      expect(component.installMissingBlocklyLibraries).not.toHaveBeenCalled();
      closed.complete();
    });
  }
});

it('closes automatic repair progress before prompting for a local source and settles board progress after recovery', async () => {
  const component: any = Object.create(BlocklyEditorComponent.prototype);
  const name = '@aily-project/lib-moved', missing = [{ name, version: 'file:./old-directory' }];
  const notice = new NoticeService(null);
  const previousHost = window['libraryDependencies'], previousBoard = window['boardConfig'];
  let libraryReady = false;
  const reconcile = jasmine.createSpy('reconcile').and.callFake(async () => {
    expect(notice.data).toEqual(jasmine.objectContaining({ title: 'NPM.INSTALLING_TITLE', state: 'doing' }));
    throw new Error('Original local library is unavailable');
  });
  window['libraryDependencies'] = { environmentVersion: 2, reconcile };
  Object.assign(component, {
    stopPackageJsonDependencyWatch() {}, clearProjectLoadedCodeRefreshTimer() {},
    configService: { ensureLibraryListForProject: async () => {}, getApplicationName: () => 'isolated', getNpmRegistryForProject() {} },
    electronService: { readFile: () => '{"name":"isolated"}', setTitle() {}, pathJoin: (...paths: string[]) => paths.join('/'), exists: () => false },
    projectService: { discardLibraryChanges: async () => {}, addRecentlyProject() {}, loadBoardMenuConfig: async () => {},
      resolveBoardConfigForRuntime: async () => ({}), isCloudBuild: () => false, markBlocklyProjectLoaded() {}, markBlocklyLibraryRuntimeReady() {} },
    applyProjectPackageJson() {}, getDeclaredBlocklyLibraryDependencies: () => new Map([[name, missing[0].version]]),
    isBlocklyLibraryPackageReady: () => libraryReady, getMissingDeclaredDependencies: () => [name],
    isBlocklyLibraryPackageName: (value: string) => value === name, getMissingProjectLibraries: () => missing,
    npmService: { installedOk: async () => false, getAllInstalledLibraries: async () => [], installBoardDeps: async () => {
      notice.update({ title: 'NPM.DEPENDENCY_INSTALLING_TITLE', state: 'doing' });
    } },
    restoreMissingProjectLibraries: jasmine.createSpy('recover').and.callFake(async () => {
      expect(notice.data).toBeNull();
      libraryReady = true;
      return true;
    }),
    loadInstalledBlocklyLibraries: async () => {},
    blocklyService: { waitForWorkspace: async () => {}, withToolboxRefreshBatch: async work => work(), getMissingBlockDefinitions: () => [],
      acquireWorkspaceEditLease: () => ({ assertCurrent() {}, release() {} }), loadProjectDocumentForOpen: async () => {} },
    generatorRuntime: { updateContext() {}, markReady() {} }, uiService: { updateFooterState() {} },
    noticeService: notice, translate: { instant: text => text }, waitForNextFrame: async () => {},
    loadProjectAbiDocument: async () => ({ document: { pages: [] }, usedBoardTemplate: true }),
    ngZone: { runOutsideAngular: work => work() }, _projectService: { rememberLoadedProject() {} },
    scheduleProjectLoadedCodeRefresh() {}, promptLoginForAuthRequiredBoard: async () => {},
    startPackageJsonDependencyWatch() {}, localLibrarySyncService: { start() {} }, checkBlocklyOnboarding() {},
  });
  spyOn(console, 'warn');
  try {
    await component.prepareProject('/isolated', { signal: new AbortController().signal }, () => {});
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(component.restoreMissingProjectLibraries).toHaveBeenCalledTimes(1);
    expect(notice.data).toEqual(jasmine.objectContaining({ title: 'NPM.INSTALL_COMPLETE_TITLE', state: 'done', setTimeout: 3000 }));
  } finally {
    window['libraryDependencies'] = previousHost;
    window['boardConfig'] = previousBoard;
  }
});

describe('Blockly project load with isolated registry dependencies', () => {
  const project = '/isolated-registry';
  const working = '@aily-project/lib-working';
  const missing = ['@aily-project/lib-first-missing', '@aily-project/lib-second-missing'];
  const failures = missing.map(name => ({ name, spec: '1.0.0', message: `No matching version found for ${name}@1.0.0.` }));

  function fixture(missingDefinitions: string[] = []) {
    const component: any = Object.create(BlocklyEditorComponent.prototype);
    const session = { signal: new AbortController().signal };
    const callbacks = new Map<string, () => Promise<boolean>>();
    const packageJson = { name: 'isolated-registry', dependencies: Object.fromEntries([working, ...missing].map(name => [name, '1.0.0'])),
      ailyBlocklyUsedLibraries: { [missing[0]]: { blockTypes: ['missing_block'], version: '1.0.0' } } };
    const installed = new Set([working]);
    const remaining = new Set(missing);
    let changeLibraries: (action: 'install' | 'remove', spec: string) => Promise<boolean>;
    type Intent = { retry?: string; change?: { action: 'install' | 'remove'; package: string } };
    const host = {
      reconcileBlocklyLibraries: jasmine.createSpy('isolate').and.callFake(async (_path: string, { retry, change }: Intent = {}) => {
        if (retry) {
          installed.add(retry);
          remaining.delete(retry);
          return { failures: [] };
        }
        if (change) {
          const [name, version] = change.package.slice(1).split('@');
          const packageName = '@' + name;
          if (change.action === 'remove') delete packageJson.dependencies[packageName];
          else { packageJson.dependencies[packageName] = version; installed.add(packageName); }
          remaining.delete(packageName);
        }
        return { failures: failures.filter(failure => remaining.has(failure.name)) };
      }),
    };
    const workspace = {
      waitForWorkspace: async () => {}, withToolboxRefreshBatch: async work => work(),
      loadLibrary: jasmine.createSpy('loadLibrary').and.resolveTo(),
      getMissingBlockDefinitions: () => missingDefinitions,
      getProjectDocument: owner => {
        if (!owner) throw new Error('The library repair must read the live canvas within its edit lease.');
        return { pages: [] };
      },
      normalizeProjectAbi: value => value,
      collectBlockTypesFromProjectDocument: () => ['controls_if', ...missingDefinitions],
      getProjectUsedLibraryManifest: () => ({}),
      setMissingLibraryInstallFailure: (name: string, _path: string, _message: string, callback: () => Promise<boolean>) => callbacks.set(name, callback),
      clearMissingLibraryInstallFailure: (name: string) => callbacks.delete(name),
      showMissingLibraryProjectPreview: jasmine.createSpy('show readonly preview'),
      clearMissingLibraryProjectPreview: jasmine.createSpy('clear readonly preview'),
      acquireWorkspaceEditLease: () => ({ assertCurrent() {}, release() {} }),
      loadProjectDocumentForOpen: jasmine.createSpy('loadOriginal').and.resolveTo(),
    };
    let ready = false;
    Object.assign(component, {
      projectLoadSequence: 1, stopPackageJsonDependencyWatch() {}, clearProjectLoadedCodeRefreshTimer() {},
      blocklyLibraryPackageService: { isLibraryPackageName: name => name.startsWith('@aily-project/lib-') },
      configService: { ensureLibraryListForProject: async () => {}, getApplicationName: () => 'isolated', getNpmRegistryForProject() {} },
      electronService: { readFile: () => JSON.stringify(packageJson), setTitle() {}, pathJoin: (...paths: string[]) => paths.join('/'), exists: () => true },
      projectService: { currentProjectPath: project, projectViewRevision: 1, discardLibraryChanges: async () => {}, addRecentlyProject() {},
        loadBoardMenuConfig: async () => {}, resolveBoardConfigForRuntime: async () => ({}), isCloudBuild: () => false,
        markBlocklyProjectLoaded() { ready = true; }, markBlocklyLibraryRuntimeReady() {}, getBlocklyProjectLoadStatus: () => ({ ready }),
        isProjectTransitionInProgress: () => false, assertActiveProjectDirectory() {}, assertProjectDependencySession() {},
        beginBlocklyProjectLoad() {}, finishProjectDependencyPreparation() {}, getProjectDependencySession: () => session,
        bindBlocklyLibraryRepair: (_project, apply) => { changeLibraries = apply; return () => {}; },
        runProjectDependencyTask: async (_session, operation) => operation(),
        projectOpen: jasmine.createSpy('reopen').and.resolveTo(true),
      },
      applyProjectPackageJson() {}, getDeclaredBlocklyLibraryDependencies: () => new Map(Object.entries(packageJson.dependencies)),
      parseProjectAbiContent: async () => ({ pages: [] }),
      isBlocklyLibraryPackageReady: (_path, name) => installed.has(name), isBlocklyLibraryLoaded: (_path, name) => installed.has(name),
      getMissingProjectLibraries: () => failures.filter(({ name }) => !installed.has(name) && name in packageJson.dependencies),
      restoreMissingProjectLibraries: jasmine.createSpy('original recovery dialog'),
      npmService: { ensureProjectDependenciesInstalled: async (_path, options) => {
        options.onProjectInstallFailure('No matching version found.', 'install'); return false;
      }, invalidateCloudDependencyInventory() {}, getAllInstalledLibraries: async () => [working, ...missing].map(name => ({ name })), installBoardDeps: async () => {} },
      blocklyService: workspace, noticeService: { update: jasmine.createSpy('notice') },
      generatorRuntime: { updateContext() {}, markReady() {} }, uiService: { updateFooterState() {} },
      translate: { instant: text => text }, waitForNextFrame: async () => {},
      loadProjectAbiDocument: async () => ({ document: { pages: [] }, usedBoardTemplate: true }),
      ngZone: { runOutsideAngular: work => work() }, _projectService: { rememberLoadedProject() {} },
      scheduleProjectLoadedCodeRefresh() {}, promptLoginForAuthRequiredBoard: async () => {},
      startPackageJsonDependencyWatch() {}, localLibrarySyncService: { start() {} }, checkBlocklyOnboarding() {},
    });
    return { component, session, callbacks, host, workspace, packageJson,
      changeLibraries: (action: 'install' | 'remove', spec: string) => changeLibraries(action, spec) };
  }

  it('stops between library registrations when a scheduled navigation replaces the project', async () => {
    const { component, session, host, workspace } = fixture();
    const previousHost = window['libraryDependencies'], previousBoard = window['boardConfig'];
    let current = true, elapsed = 0;
    spyOn(performance, 'now').and.callFake(() => elapsed);
    window['libraryDependencies'] = host;
    component.npmService.getAllInstalledLibraries = async () => [{ name: working }, { name: '@aily-project/lib-next' }];
    workspace.loadLibrary.and.callFake(async () => {
      elapsed += 60;
      setTimeout(() => { current = false; }, 0);
    });
    const ready = spyOn(component.generatorRuntime, 'markReady');
    try {
      await expectAsync(component.prepareProject(project, session, () => {
        if (!current) throw new Error('replaced project');
      })).toBeRejectedWithError('replaced project');
      expect(workspace.loadLibrary.calls.allArgs()).toEqual([[working, project]]);
      expect(workspace.loadProjectDocumentForOpen).not.toHaveBeenCalled();
      expect(ready).not.toHaveBeenCalled();
    } finally {
      window['libraryDependencies'] = previousHost;
      window['boardConfig'] = previousBoard;
    }
  });

  for (const used of [false, true]) {
    it(`retires a visible opening outline before isolating a failed library (used: ${used})`, fakeAsync(() => {
      const missingDefinitions = used ? ['missing_block'] : [];
      const { component, session, callbacks, host, workspace } = fixture(missingDefinitions);
      const previousHost = window['libraryDependencies'], previousBoard = window['boardConfig'];
      window['libraryDependencies'] = host;
      const preview = component.blocklyService.openingPreview = signal<any>(undefined);
      component.electronService.readFileAsync = async () => '{"blocks":{"blocks":[{"type":"controls_if"}]}}';
      component.parseProjectAbiContent = async (text: string) => JSON.parse(text);
      const install = component.npmService.ensureProjectDependenciesInstalled;
      component.npmService.ensureProjectDependenciesInstalled = async (...args: unknown[]) => {
        await new Promise(resolve => setTimeout(resolve, 500));
        return install(...args);
      };
      workspace.loadLibrary.and.callFake(async name => {
        expect(preview()).toBeUndefined();
        if (name === missing[0]) missingDefinitions.length = 0;
      });
      try {
        let failure: Error | undefined;
        component.prepareProject(project, session, () => {}).catch((error: Error) => { failure = error; });
        tick(350);
        expect(preview()?.count).toBe(1);
        expect(workspace.loadProjectDocumentForOpen).not.toHaveBeenCalled();
        tick(150);
        expect(preview()).toBeUndefined();
        expect(component.openingRead).toBeUndefined();
        expect(component.projectService.getBlocklyProjectLoadStatus().ready).toBe(!used);
        if (used) expect(failure?.message).toContain('missing_block');
        else expect(failure).toBeUndefined();
        expect(workspace.showMissingLibraryProjectPreview).toHaveBeenCalledTimes(used ? 1 : 0);
        expect(workspace.loadProjectDocumentForOpen).toHaveBeenCalledTimes(used ? 0 : 1);
        expect([...callbacks.keys()]).toEqual(missing);
        callbacks.get(missing[0])!().then(restored => expect(restored).toBeTrue());
        flushMicrotasks();
        expect(workspace.loadProjectDocumentForOpen).toHaveBeenCalledTimes(1);
        expect(component.projectService.getBlocklyProjectLoadStatus().ready).toBeTrue();
        expect([...callbacks.keys()]).toEqual([missing[1]]);
        expect(component.projectService.projectOpen).not.toHaveBeenCalled();
      } finally {
        component.openingRead?.close();
        window['libraryDependencies'] = previousHost;
        window['boardConfig'] = previousBoard;
      }
    }));
  }

  it('opens with two unused missing libraries and retries just the selected package in place', async () => {
    const { component, session, callbacks, host, workspace } = fixture();
    const previousHost = window['libraryDependencies'], previousBoard = window['boardConfig'];
    window['libraryDependencies'] = host;
    try {
      await component.prepareProject(project, session, () => {});
      expect(workspace.loadLibrary.calls.allArgs()).toEqual([[working, project]]);
      expect(workspace.loadProjectDocumentForOpen).toHaveBeenCalledTimes(1);
      expect(component.restoreMissingProjectLibraries).not.toHaveBeenCalled();
      expect([...callbacks.keys()]).toEqual(missing);
      expect(await callbacks.get(missing[0])!()).toBeTrue();
      expect(host.reconcileBlocklyLibraries.calls.allArgs()).toEqual([[project, {}], [project, { retry: missing[0] }]]);
      expect(workspace.loadLibrary).toHaveBeenCalledWith(missing[0], project);
      expect([...callbacks.keys()]).toEqual([missing[1]]);
      expect(component.projectService.projectOpen).not.toHaveBeenCalled();
      component.projectService.projectViewRevision++;
      expect(await callbacks.get(missing[1])!()).toBeFalse();
      expect(host.reconcileBlocklyLibraries).toHaveBeenCalledTimes(2);
    } finally {
      window['libraryDependencies'] = previousHost;
      window['boardConfig'] = previousBoard;
    }
  });

  it('retains the healthy toolbox and refuses to publish a canvas with missing block definitions', async () => {
    const { component, session, callbacks, host, workspace } = fixture(['missing_block']);
    const previousHost = window['libraryDependencies'], previousBoard = window['boardConfig'];
    window['libraryDependencies'] = host;
    try {
      await expectAsync(component.prepareProject(project, session, () => {})).toBeRejectedWithError(/积木定义缺失：missing_block/);
      expect(workspace.loadLibrary.calls.allArgs()).toEqual([[working, project]]);
      expect(workspace.loadProjectDocumentForOpen).not.toHaveBeenCalled();
      expect([...callbacks.keys()]).toEqual(missing);
      expect(component.projectService.getBlocklyProjectLoadStatus().ready).toBeFalse();
    } finally {
      window['libraryDependencies'] = previousHost;
      window['boardConfig'] = previousBoard;
    }
  });

  it('resumes the complete canvas after repairing the only used missing package while another remains unavailable', async () => {
    const missingDefinitions = ['missing_block'];
    const { component, session, callbacks, host, workspace } = fixture(missingDefinitions);
    const previousHost = window['libraryDependencies'], previousBoard = window['boardConfig'];
    window['libraryDependencies'] = host;
    workspace.loadLibrary.and.callFake(async name => { if (name === missing[0]) missingDefinitions.length = 0; });
    try {
      await expectAsync(component.prepareProject(project, session, () => {})).toBeRejectedWithError(/积木定义缺失/);
      expect(await callbacks.get(missing[0])!()).toBeTrue();
      expect(workspace.loadProjectDocumentForOpen).toHaveBeenCalledTimes(1);
      expect(component.projectService.getBlocklyProjectLoadStatus().ready).toBeTrue();
      expect(component.projectService.projectOpen).not.toHaveBeenCalled();
      expect([...callbacks.keys()]).toEqual([missing[1]]);
    } finally {
      window['libraryDependencies'] = previousHost;
      window['boardConfig'] = previousBoard;
    }
  });

  it('allows uninstalling an unused missing dependency and installing independent libraries while the saved canvas is protected', async () => {
    const { component, session, callbacks, host, workspace, packageJson, changeLibraries } = fixture(['missing_block']);
    const previousHost = window['libraryDependencies'], previousBoard = window['boardConfig'];
    window['libraryDependencies'] = host;
    try {
      await expectAsync(component.prepareProject(project, session, () => {})).toBeRejectedWithError(/积木定义缺失/);
      await expectAsync(changeLibraries('remove', missing[0])).toBeRejectedWith(jasmine.objectContaining({ code: 'LIBRARY_IN_USE' }));
      expect(host.reconcileBlocklyLibraries).toHaveBeenCalledTimes(1);
      expect(await changeLibraries('remove', missing[1])).toBeTrue();
      expect(packageJson.dependencies[missing[1]]).toBeUndefined();
      expect(callbacks.has(missing[1])).toBeFalse();
      expect(await changeLibraries('install', '@aily-project/lib-added@2.0.0')).toBeTrue();
      expect(workspace.loadLibrary).toHaveBeenCalledWith('@aily-project/lib-added', project, jasmine.any(Object));
      expect(workspace.loadProjectDocumentForOpen).not.toHaveBeenCalled();
      expect(component.projectService.getBlocklyProjectLoadStatus().ready).toBeFalse();
    } finally {
      window['libraryDependencies'] = previousHost;
      window['boardConfig'] = previousBoard;
    }
  });

  it('loads the preserved original program in place after a replacement version supplies its missing block definitions', async () => {
    const missingDefinitions = ['missing_block'];
    const { component, session, callbacks, host, workspace, packageJson, changeLibraries } = fixture(missingDefinitions);
    const previousHost = window['libraryDependencies'], previousBoard = window['boardConfig'];
    window['libraryDependencies'] = host;
    workspace.loadLibrary.and.callFake(async name => { if (name === missing[0]) missingDefinitions.length = 0; });
    let finishBoardPreparation: () => void;
    const platformPreparation = new Promise<void>(resolve => { finishBoardPreparation = resolve; });
    component.npmService.installBoardDeps = jasmine.createSpy('platform preparation').and.returnValue(platformPreparation);
    try {
      await expectAsync(component.prepareProject(project, session, () => {})).toBeRejectedWithError(/积木定义缺失/);
      component.toolboxOnlyProjectPath = project;
      expect(await changeLibraries('install', missing[0] + '@0.9.0')).toBeTrue();
      expect(packageJson.dependencies[missing[0]]).toBe('0.9.0');
      expect(workspace.loadProjectDocumentForOpen).toHaveBeenCalledTimes(1);
      expect(component.projectService.getBlocklyProjectLoadStatus().ready).toBeTrue();
      expect(component.projectService.projectOpen).not.toHaveBeenCalled();
      expect([...callbacks.keys()]).toEqual([missing[1]]);
      expect(component.npmService.installBoardDeps).toHaveBeenCalledOnceWith(session, { showSuccessNotice: false });
      expect(await changeLibraries('remove', missing[1])).toBeTrue();
      expect(callbacks.has(missing[1])).toBeFalse();
    } finally {
      finishBoardPreparation();
      window['libraryDependencies'] = previousHost;
      window['boardConfig'] = previousBoard;
    }
  });
});
