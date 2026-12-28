import * as Blockly from 'blockly';
import 'blockly/blocks';
import { BehaviorSubject, Subject } from 'rxjs';
import { SerialOperationQueue } from '@shared/public-api';
import { projectDataRuntime } from '@domain/project/public-api';
import { BlocklyService } from '../../../editors/blockly-editor/services/blockly.service';
import { _ProjectService } from '../../../editors/blockly-editor/services/project.service';
import { BlocklyGeneratorRuntimeService } from '../../../editors/blockly-editor/services/blockly-generator-runtime.service';
import { BlocklyProjectRevision } from '../../../editors/blockly-editor/services/blockly-project-revision';
import { BlocklyProjectCodePreparation } from '../../../editors/blockly-editor/services/prepared-project-code';
import { BlocklyWorkspaceEditGate } from '../../../editors/blockly-editor/services/blockly-workspace-edit-lease';
import { BlocklyDeclarativeBlockCatalog } from '../../../editors/blockly-editor/services/blockly-declarative-block-catalog';
import { AbsReferenceContractCache } from './abs-reference-contract-cache';
import { sha256Hex } from '../../../utils/crypto.utils';
import { hashAbsText } from './abs-identity-map';

describe('library rebuild transfers runtime ownership without acknowledging edits', () => {
  let editor: BlocklyService, internal: any, project: _ProjectService;
  let runtime: BlocklyGeneratorRuntimeService, live: Blockly.Workspace;
  let files: Map<string, string>, oldFs: unknown, oldPath: unknown, load: jasmine.Spy;
  let storageCapabilities: Array<{ assertCurrent(): void; read(key: string): Promise<string | null>; locks: number }>;
  const path = 'D:/runtime-test';
  const options = () => ({ projectPath: path, packageJson: {}, libraryNames: ['test-library'], projectService: {} });
  const updateLegacyMetadata = (title: string) => internal.pagesSubject.next(internal.pagesSubject.value.map(item =>
    item.id === 'other' ? { ...item, title } : item));
  const field = () => live.getBlockById('text')!;
  const recoveryFiles = () => [...files.keys()].filter(name => name.endsWith('.recovery.json'));

  beforeEach(() => {
    editor = Object.create(BlocklyService.prototype); internal = editor; live = new Blockly.Workspace();
    runtime = new BlocklyGeneratorRuntimeService();
    runtime.activate({ mode: 'arduino', projectPath: path, getWorkspace: () => live as any });
    Object.assign(internal, {
      toolbox: { kind: 'categoryToolbox', contents: [] }, applyToolboxSortOrderToContents() {},
      _workspace: live, projectDocumentSchemaVersion: 3, documentMetadata: {}, generatorRuntime: runtime,
      projectRevision: new BlocklyProjectRevision(), workspaceEditGate: new BlocklyWorkspaceEditGate(),
      buildCodePreparation: new BlocklyProjectCodePreparation(),
      projectCodePreparation: new BlocklyProjectCodePreparation(), projectOperations: new SerialOperationQueue(),
      pageReferenceContracts: new AbsReferenceContractCache(), declarativeBlocks: new BlocklyDeclarativeBlockCatalog(),
      libraryLoadQueue: Promise.resolve(), libraryLoadEpoch: 0, rebuildingLibraryRuntime: false,
      failedLibraryLoads: new Map(), iconsMap: new Map(), blockDefinitionsMap: new Map(), loadedGenerators: new Map(),
      loadedLibraries: new Set(), loadedLibraryInfos: new Map(), runtimeDefinedLibraryBlockTypes: new Set(),
      libraryLoadTasks: new Map(), libraryIntegrityFailureLogSignatures: new Map(), libraryIntegrityWarningLogSignatures: new Map(),
      blockTypeToLibMap: new Map(), setAiWritingActive() {}, hideChaff() {}, refreshToolboxFromContents() {}, requestCodeViewerRefresh() {},
      pagesSubject: new BehaviorSubject([]), sharedModelSubject: new BehaviorSubject({ procedureBlocks: [] }),
      activePageIdSubject: new BehaviorSubject('one'),
      selectedBlockSubject: new BehaviorSubject(null), selectedBlockIdsSubject: new BehaviorSubject([]),
      loadLibraryFinishedLoadingSubject: new Subject(), projectPageHydrated: new Subject(),
      workspaceVisualRefreshRequestSubject: new Subject(), closeWorkspaceBlockSearch() {}, mountExternalToolbox() {},
      loadWorkspaceJson: state => Blockly.serialization.workspaces.load(state, live), getWorkspaceLoadReadbackView: state => state,
    });
    editor.loadProjectDocument(editor.normalizeProjectAbi({ schemaVersion: 3, activePageId: 'one', openedPageIds: ['one'],
      pages: [{ id: 'one', title: 'One', content: { blocks: { languageVersion: 0,
        blocks: [{ type: 'text', id: 'text', fields: { TEXT: 'saved' }, deletable: false }] } } },
      { id: 'other', title: 'Other', content: { blocks: { languageVersion: 0, blocks: [] }, extension: { keep: true } } }],
      sharedModel: { procedureBlocks: [], extension: { keep: 'shared data' } } }));
    load = spyOn(editor, 'loadLibrary').and.resolveTo();
    oldFs = window['fs']; oldPath = window['path']; files = new Map([[`${path}/project.abi`, JSON.stringify(editor.getProjectAbiForSave())]]);
    storageCapabilities = [];
    window['fs'] = { existsSync: file => files.has(file), readFileSync: file => files.get(file), mkdirSync() {},
      writeFileSync: (file, text) => { if (files.has(file)) throw new Error('exists'); files.set(file, text); },
      unlinkSync: file => files.delete(file), projectSyncStorageVersion: 2,
      openProjectSyncStorage: async (_projectPath, assertCurrent) => {
        const read = async key => { assertCurrent(); return files.get(`${path}/.aily/abs-sync/${key}`) ?? files.get(`${path}/${key}`) ?? null; };
        const capability = { assertCurrent, read, locks: 0 };
        storageCapabilities.push(capability);
        return { read, withLock: operation => new Promise((resolve, reject) => {
          assertCurrent(); capability.locks++;
          operation({ read, replace: async (key, hash, text) => {
            assertCurrent();
            const old = await read(key);
            if ((old === null ? null : await hashAbsText(old)) !== hash) return false;
            assertCurrent();
            files.set(`${path}/.aily/abs-sync/${key}`, text); return true;
          } }, result => result.ok ? resolve(result.value) : reject(new Error(result.error.message)));
        }) };
      } };
    spyOn(projectDataRuntime, 'flushPending').and.resolveTo();
    project = new _ProjectService(editor, { listen() {}, unlisten() {} } as any, {} as any);
    project.currentProjectPath = path; project.init();
    project.rememberLoadedProject(path, files.get(`${path}/project.abi`)!, editor.getProjectAbiForSave());
  });
  afterEach(() => { project.destroy(); live.dispose(); runtime.destroy(); window['fs'] = oldFs; window['path'] = oldPath; });

  async function loadLegacyFunctions() {
    const name = '@aily-project/lib-core-functions', root = `${path}/node_modules/${name}`;
    const types = ['procedures_defnoreturn', 'procedures_defreturn', 'procedures_callnoreturn', 'procedures_callreturn', 'procedures_ifreturn'];
    files.set(`${root}/block.json`, '[]');
    files.set(`${root}/generator.js`, types.map(type => `Arduino.forBlock.${type} = () => '';`).join('\n'));
    Object.assign(internal, {
      electronService: { pathJoin: (...parts) => parts.join('/'), exists: file => files.has(file), readFile: file => files.get(file) },
      translateService: { currentLang: 'en' },
      blocklyLibraryPackageService: {
        getPackagePath: () => root,
        readLibraryPackage: () => ({ paths: { generatorJs: `${root}/generator.js` },
          packageJson: { name, version: '0.0.1' }, blockJson: [],
          toolboxRoot: { kind: 'category', name: 'Functions', custom: 'PROCEDURE' } }),
      },
      checkLibraryIntegrity: () => ({ valid: true, errors: [] }), resolveLibraryLocalPath: () => undefined,
    });
    // A previous library's handler must not become owned by the functions library.
    runtime.loadGenerator('previous-library/generator.js', 'Arduino.forBlock.text = () => ["text", 0];');
    load.and.callThrough();
    await editor.loadLibrary(name, path);
    return { name, root, types };
  }

  it('tracks native generator-only blocks for uninstall and persisted dependency usage', async () => {
    const { name, root, types } = await loadLegacyFunctions();
    expect([...internal.loadedGenerators.get(`${root}/generator.js`)].sort()).toEqual([...types].sort());
    expect(internal.runtimeDefinedLibraryBlockTypes.has('procedures_defnoreturn')).toBeFalse();
    expect(internal.blockTypeToLibMap.get('text')?.name).not.toBe(name);
    expect(editor.isLibraryUsedByCurrentProject(root)).toBeFalse();
    expect(editor.isLibraryPackageNameUsedByCurrentProject(name)).toBeFalse();
    const document = editor.getProjectDocument();
    (document.pages[1].content as any).blocks.blocks.push({ type: 'procedures_callnoreturn', id: 'inactive-call' });
    spyOn(editor, 'getProjectDocument').and.returnValue(document);
    expect(editor.isLibraryUsedByCurrentProject(root)).toBeTrue();
    expect(editor.isLibraryPackageNameUsedByCurrentProject(name)).toBeTrue();
    expect(editor.getProjectUsedLibraryManifest()[name].blockTypes).toEqual(['procedures_callnoreturn']);
  });

  it('protects shared native function definitions even if block.json disappears after loading', async () => {
    const { name, root } = await loadLegacyFunctions();
    const document = editor.getProjectDocument();
    document.sharedModel.procedureBlocks.push({ type: 'procedures_defreturn', id: 'shared-function' } as any);
    spyOn(editor, 'getProjectDocument').and.returnValue(document);
    files.delete(`${root}/block.json`);
    expect(editor.isLibraryUsedByCurrentProject(root)).toBeTrue();
    expect(editor.isLibraryPackageNameUsedByCurrentProject(name)).toBeTrue();
  });

  it('keeps usage protection for a red legacy function category with no loaded generator', async () => {
    const { name, root } = await loadLegacyFunctions();
    internal.loadedLibraryInfos.clear(); internal.loadedGenerators.clear(); internal.blockTypeToLibMap.clear();
    internal.failedLibraryLoads.set(root, { snapshot: { ref: { name, path: root },
      packageJson: { name, version: '0.0.1' }, blockJson: [],
      toolboxRoot: { kind: 'category', custom: 'PROCEDURE' } }, errors: ['SyntaxError'] });
    expect(editor.isLibraryUsedByCurrentProject(root)).toBeFalse();
    const document = editor.getProjectDocument();
    document.sharedModel.procedureBlocks.push({ type: 'procedures_defreturn', id: 'shared-function' } as any);
    spyOn(editor, 'getProjectDocument').and.returnValue(document);
    expect(editor.isLibraryUsedByCurrentProject(root)).toBeTrue();
    expect(editor.isLibraryPackageNameUsedByCurrentProject(name)).toBeTrue();
    expect(internal.failedLibraryLoads.has(root)).toBeTrue();
  });

  it('keeps repeated clean reloads clean, preserving disk bytes, protections, pages and shared data', async () => {
    const before = editor.getProjectAbiForSave(), disk = files.get(`${path}/project.abi`);
    for (let round = 0; round < 3; round++) {
      await project.rebuildLibraryRuntime(options());
      expect(await project.hasUnsavedChanges()).toBeFalse(); expect(field().isDeletable()).toBeFalse();
      expect(editor.getProjectAbiForSave()).toEqual(before); expect(files.get(`${path}/project.abi`)).toBe(disk);
      expect(recoveryFiles()).toEqual([]); expect(editor.isWorkspaceEditBlocked()).toBeFalse();
    }
  });
  it('collects library usage from inactive pages, dormant shadows and shared procedures', () => {
    const document = editor.getProjectDocument();
    (document.pages[1].content as any).blocks.blocks.push({ type: 'other_page_block', id: 'other', inputs: { VALUE: {
      shadow: { type: 'dormant_block', id: 'dormant' }, block: { type: 'text', id: 'override', fields: { TEXT: 'value' } },
    } } });
    document.sharedModel.procedureBlocks.push({ type: 'shared_procedure', id: 'procedure' } as any);
    for (const type of ['other_page_block', 'dormant_block', 'shared_procedure']) {
      internal.blockTypeToLibMap.set(type, { name: `@aily-project/lib-${type}`, version: '1.0.0' });
    }
    expect(Object.keys(editor.getProjectUsedLibraryManifest(undefined, document)).sort()).toEqual([
      '@aily-project/lib-dormant_block', '@aily-project/lib-other_page_block', '@aily-project/lib-shared_procedure',
    ]);
  });
  it('retains dirty state and the original saved baseline through a reload and a manual revert', async () => {
    field().setFieldValue('unsaved', 'TEXT'); updateLegacyMetadata('renamed');
    await project.rebuildLibraryRuntime(options());
    expect(field().getFieldValue('TEXT')).toBe('unsaved'); expect(await project.hasUnsavedChanges()).toBeTrue();
    field().setFieldValue('saved', 'TEXT'); expect(await project.hasUnsavedChanges()).toBeTrue();
    updateLegacyMetadata('Other'); expect(await project.hasUnsavedChanges()).toBeFalse();
  });
  for (const [name, edit] of [
    ['comment', (workspace: Blockly.Workspace) => workspace.getBlockById('text')!.setCommentText('user note')],
    ['protection', (workspace: Blockly.Workspace) => workspace.getBlockById('text')!.setDeletable(true)],
    ['disabled', (workspace: Blockly.Workspace) => workspace.getBlockById('text')!.setDisabledReason(true, 'user')],
    ['variable model', (workspace: Blockly.Workspace) => workspace.getVariableMap().createVariable('unused', '', 'model')],
    ['numeric value', (workspace: Blockly.Workspace) => workspace.newBlock('math_number', 'number').setFieldValue(42, 'NUM')],
    ['block deletion', (workspace: Blockly.Workspace) => workspace.getBlockById('text')!.dispose(false)],
    ['procedure definition', (workspace: Blockly.Workspace) => workspace.newBlock('procedures_defnoreturn', 'procedure').setFieldValue('userProcedure', 'NAME')],
    ['connection', (workspace: Blockly.Workspace) => workspace.newBlock('text_print', 'print').getInput('TEXT')!.connection!
      .connect(workspace.getBlockById('text')!.outputConnection!)],
    ['dynamic extraState', (workspace: Blockly.Workspace) => {
      const block: any = workspace.newBlock('controls_if', 'dynamic'); block.elseifCount_ = 1; block.elseCount_ = 1; block.updateShape_();
    }],
  ] as const) it(`retains a native ${name} edit through a rebuild without resetting the baseline`, async () => {
    const saved = editor.getProjectDocument(); edit(live); const edited = editor.getProjectDocument();
    expect(await project.hasUnsavedChanges()).toBeTrue(); await project.rebuildLibraryRuntime(options());
    expect(editor.getProjectDocument()).toEqual(edited); expect(await project.hasUnsavedChanges()).toBeTrue();
    editor.loadProjectDocument(saved); expect(await project.hasUnsavedChanges()).toBeFalse();
  });
  it('serializes against other project work and captures edits made before the queued rebuild starts', async () => {
    let release!: () => void;
    const earlier = editor.runProjectOperation(() => new Promise<void>(resolve => { release = resolve; }));
    await Promise.resolve();
    const rebuilding = project.rebuildLibraryRuntime(options());
    expect(load).not.toHaveBeenCalled(); field().setFieldValue('queued edit', 'TEXT'); release();
    await earlier; await rebuilding;
    expect(field().getFieldValue('TEXT')).toBe('queued edit'); expect(await project.hasUnsavedChanges()).toBeTrue();
  });
  it('owns the edit gate throughout library loading and passes ownership to the loader', async () => {
    load.and.callFake(async (_name, _path, owner) => {
      expect(owner).toBeTruthy(); owner.assertCurrent(); expect(editor.isWorkspaceEditInProgress()).toBeTrue();
      expect(() => editor.captureProjectSnapshot()).toThrow();
      expect(() => editor.getProjectDocument()).toThrow();
      await Promise.resolve(); owner.assertCurrent();
    });
    await project.rebuildLibraryRuntime(options()); expect(editor.isWorkspaceEditInProgress()).toBeFalse();
  });
  const useRealLibraryLoader = () => {
    const snapshot = { paths: { generatorJs: 'test-library/generator.js' },
      packageJson: { version: '1.0.0' },
      blockJson: [{ type: 'audit_library_value', message0: 'value', output: null }] };
    Object.assign(internal, {
      blocklyLibraryPackageService: { getPackagePath: (_path, name) => name, readLibraryPackage: () => snapshot },
      electronService: { pathJoin: (...parts) => parts.join('/'), exists: name => name.endsWith('/generator.js'),
        readFile: () => 'Arduino.forBlock["audit_library_value"] = () => ["1", 0];' },
      translateService: { currentLang: 'en', instant: value => value },
      resolveLibraryLocalPath: () => undefined,
    });
    spyOn<any>(editor, 'checkLibraryIntegrity').and.returnValue({ valid: true, errors: [], warnings: [] });
    load.and.callThrough();
  };
  it('carries explicit edit ownership through the real library, generator and JSON block loaders', async () => {
    useRealLibraryLoader();
    await project.rebuildLibraryRuntime(options());
    expect(internal.loadedLibraries.has('test-library')).toBeTrue();
    expect(Blockly.Blocks['audit_library_value']?.init).toEqual(jasmine.any(Function));
    expect(runtime.getActiveGenerator()!.forBlock['audit_library_value']).toEqual(jasmine.any(Function));
    expect(await project.hasUnsavedChanges()).toBeFalse();
  });
  it('does not register library definitions into a runtime replaced during generator loading', async () => {
    useRealLibraryLoader();
    spyOn(editor, 'loadLibGenerator').and.callFake(async () => {
      runtime.rebuild({ projectPath: path }); return true;
    });
    const register = spyOn(editor, 'loadLibBlocks').and.callThrough();
    await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejectedWithError(/replaced generator/);
    expect(register).not.toHaveBeenCalled(); expect(recoveryFiles().length).toBe(1);
  });
  it('stops a programmatic edit made outside the gate from being replaced by the old snapshot', async () => {
    load.and.callFake(async () => field().setFieldValue('late edit', 'TEXT'));
    const replace = spyOn(editor, 'loadProjectDocument').and.callThrough();
    await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejectedWithError(/stopped replacing/);
    expect(replace).not.toHaveBeenCalled(); expect(field().getFieldValue('TEXT')).toBe('late edit');
    expect(editor.isWorkspaceEditBlocked()).toBeTrue();
  });
  for (const failure of ['load', 'missing-definition', 'readback']) it(`retains a recovery snapshot and refuses a clean/save-ready state after ${failure}`, async () => {
    field().setFieldValue('unsaved source', 'TEXT'); const before = editor.getProjectAbiForSave();
    const disk = files.get(`${path}/project.abi`);
    if (failure === 'load') load.and.rejectWith(new Error('library unavailable'));
    if (failure === 'missing-definition') spyOn<any>(editor, 'collectBlockTypesFromProjectDocument').and.returnValue(['missing-block']);
    if (failure === 'readback') {
      const original = internal.loadWorkspaceJson;
      spyOn(internal, 'loadWorkspaceJson').and.callFake((...args) => { original(...args); field().setDeletable(true); });
    }
    await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejectedWithError(/complete pre-rebuild snapshot is retained/);
    expect(recoveryFiles().length).toBe(1); expect(JSON.parse(files.get(recoveryFiles()[0])!)).toEqual(before);
    expect(files.get(`${path}/project.abi`)).toBe(disk);
    expect(runtime.isReady()).toBeFalse(); await expectAsync(project.hasUnsavedChanges()).toBeRejected();
    expect(editor.isWorkspaceEditBlocked()).toBeTrue();
  });

  /** Fail inside real document loading, after the old native blocks are gone.
   * Subsequent recovery must use the retained full document, not this fragment. */
  function failOneNativeLoad() {
    const original = internal.loadWorkspaceJson;
    let fail = true;
    return spyOn(internal, 'loadWorkspaceJson').and.callFake(state => {
      if (fail) {
        fail = false; live.clear(); live.newBlock('math_number', 'partial-load').setFieldValue(999, 'NUM');
        throw new Error('injected partial native load');
      }
      return original(state);
    });
  }

  it('restores the complete pre-rebuild dirty document and clean checkpoint after a real partial native load failure', async () => {
    field().setFieldValue('retained unsaved source', 'TEXT'); updateLegacyMetadata('retained page');
    files.set(`${path}/project.abs`, 'unapplied original ABS candidate');
    const before = editor.getProjectAbiForSave(), disk = files.get(`${path}/project.abi`), candidate = files.get(`${path}/project.abs`);
    const nativeLoad = failOneNativeLoad();
    await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejectedWithError(/complete pre-rebuild snapshot/);
    expect(live.getBlockById('text')).toBeNull(); expect(live.getBlockById('partial-load')).toBeTruthy();
    expect(editor.isWorkspaceEditBlocked()).toBeTrue(); expect(runtime.isReady()).toBeFalse();
    const offer = (await project.inspectLibraryRuntimeRecovery())!;
    expect(offer.ready).toBeFalse(); expect(offer.status).toBe('available');
    expect(offer.snapshotHash).toBe('sha256:' + await sha256Hex(JSON.stringify(before)));
    const recovered = await project.recoverLibraryRuntime(offer.token, offer.requestId, false);
    expect(recovered.status).toBe('completed'); expect(recovered.value?.ready).toBeTrue();
    expect(recovered.value?.candidateApplied).toBeFalse(); expect(recovered.value?.sourcePreserved).toBeTrue();
    expect(editor.isWorkspaceEditBlocked()).toBeFalse(); expect(runtime.isReady()).toBeTrue();
    expect(editor.getProjectAbiForSave()).toEqual(before); expect(await project.hasUnsavedChanges()).toBeTrue();
    expect(files.get(`${path}/project.abi`)).toBe(disk); expect(files.get(`${path}/project.abs`)).toBe(candidate);
    expect(field().isDeletable()).toBeFalse();
    const attempts = load.calls.count(), documentLoads = nativeLoad.calls.count();
    expect((await project.recoverLibraryRuntime(offer.token, offer.requestId, true)).status).toBe('completed');
    expect((await project.recoverLibraryRuntime(offer.token, offer.requestId, false)).status).toBe('completed');
    expect(load.calls.count()).toBe(attempts); expect(nativeLoad.calls.count()).toBe(documentLoads);
    expect((await project.recoverLibraryRuntime(offer.token, crypto.randomUUID(), false)).status).toBe('unavailable');
    field().setFieldValue('saved', 'TEXT'); updateLegacyMetadata('Other');
    expect(await project.hasUnsavedChanges()).toBeFalse();
  });

  it('reacquires host storage under the recovery lease before durably restoring a failed rebuild', async () => {
    field().setFieldValue('unsaved view owned by the retained operation', 'TEXT');
    files.set(`${path}/project.abs`, 'unapplied candidate');
    const document = editor.getProjectAbiForSave(), disk = files.get(`${path}/project.abi`);
    failOneNativeLoad();
    await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejectedWithError(/complete pre-rebuild snapshot/);
    const ordinaryStorage = storageCapabilities[0];
    const retained = JSON.parse(files.get(`${path}/.aily/abs-sync/operation.json`)!);
    expect(retained.state).toBe('pending');
    expect(storageCapabilities.length).toBe(1);
    // A host capability retains its creating guard. Passing another guard to
    // journal.restored cannot renew this released ordinary edit lease.
    expect(() => ordinaryStorage.assertCurrent()).toThrow();
    await expectAsync(ordinaryStorage.read('operation.json')).toBeRejected();
    const originalLocks = ordinaryStorage.locks;
    const offer = (await project.inspectLibraryRuntimeRecovery())!;
    const recovered = await project.recoverLibraryRuntime(offer.token, offer.requestId, false);
    expect(recovered.status).toBe('completed'); expect(recovered.value?.ready).toBeTrue();
    expect(storageCapabilities.length).toBe(2);
    expect(storageCapabilities[1].locks).toBeGreaterThan(0);
    expect(ordinaryStorage.locks).toBe(originalLocks);
    expect(JSON.parse(files.get(`${path}/.aily/abs-sync/operation.json`)!)).toEqual(jasmine.objectContaining({
      id: retained.id, state: 'restored',
    }));
    expect(editor.isWorkspaceEditBlocked()).toBeFalse(); expect(project.hasLibraryRuntimeRecovery()).toBeFalse();
    expect(runtime.isReady()).toBeTrue(); expect(editor.getProjectAbiForSave()).toEqual(document);
    expect(await project.hasUnsavedChanges()).toBeTrue();
    expect(files.get(`${path}/project.abi`)).toBe(disk); expect(files.get(`${path}/project.abs`)).toBe('unapplied candidate');
    // Neither completed recovery nor read-only observation revives either lease.
    await expectAsync(storageCapabilities[1].read('operation.json')).toBeRejected();
    expect((await project.recoverLibraryRuntime(offer.token, offer.requestId, true)).status).toBe('completed');
    expect(storageCapabilities.length).toBe(2);
  });

  it('keeps one running original restoration observable while its actual library load is pending', async () => {
    failOneNativeLoad();
    await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejected();
    const offer = (await project.inspectLibraryRuntimeRecovery())!;
    let finish!: () => void;
    load.and.callFake(() => new Promise<void>(resolve => { finish = resolve; }));
    const original = project.recoverLibraryRuntime(offer.token, offer.requestId, false);
    for (let turn = 0; turn < 20 && !finish; turn++) await Promise.resolve();
    expect(finish).toBeDefined();
    const attempts = load.calls.count();
    const observed = await project.recoverLibraryRuntime(offer.token, offer.requestId, true);
    const repeated = await project.recoverLibraryRuntime(offer.token, offer.requestId, false);
    expect(observed.status).toBe('running'); expect(repeated.status).toBe('running');
    expect(editor.isWorkspaceEditBlocked()).toBeTrue(); expect(load.calls.count()).toBe(attempts);
    finish(); expect((await original).status).toBe('completed');
    expect(load.calls.count()).toBe(attempts);
  });

  it('retains the full unsaved snapshot after recovery fails again and publishes only it to an independent copy', async () => {
    field().setFieldValue('complete unsaved source', 'TEXT'); const before = editor.getProjectAbiForSave();
    files.set(`${path}/project.abs`, 'original pre-rebuild draft');
    const disk = files.get(`${path}/project.abi`); failOneNativeLoad();
    await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejected();
    const offer = (await project.inspectLibraryRuntimeRecovery())!;
    load.and.rejectWith(Error('library still invalid'));
    const failed = await project.recoverLibraryRuntime(offer.token, offer.requestId, false);
    expect(failed.status).toBe('failed'); expect(failed.value?.failure?.message).toContain('library still invalid');
    const attempts = load.calls.count();
    expect((await project.recoverLibraryRuntime(offer.token, offer.requestId, false)).status).toBe('failed');
    expect(load.calls.count()).toBe(attempts); expect(editor.isWorkspaceEditBlocked()).toBeTrue();
    expect(JSON.parse(files.get(recoveryFiles()[0])!)).toEqual(before);
    expect(live.getBlockById('text')).toBeNull();
    files.set(`${path}/project.abs`, 'new unapplied candidate after failed reconstruction');
    const capture = (await project.captureLibraryRuntimeRecoveryCopy(path))!;
    expect(capture.isCurrent()).toBeTrue();
    window['path'] = { resolve: value => value, join: (...parts) => parts.join('/') };
    window['fs'].replaceProjectText = jasmine.createSpy('target-only CAS').and.callFake(async (request, guard) => {
      guard(); const file = `${request.projectPath}/${request.fileName}`, previous = files.get(file);
      expect(request.projectPath).not.toBe(path);
      expect(request.expectedHash).toBe(previous === undefined ? null : 'sha256:' + await sha256Hex(previous));
      files.set(file, request.content);
      return { status: 'COMMITTED', hash: 'sha256:' + await sha256Hex(request.content) };
    });
    const target = 'D:/runtime-recovery-copy', outcome = await capture.publish(target);
    expect(outcome.projectSaved).toBeTrue(); expect(outcome.recoverySource?.origin).toBe('runtime-snapshot');
    expect(JSON.parse(files.get(`${target}/project.abi`)!)).toEqual(before);
    const archive = JSON.parse(files.get([...files.keys()].find(name => name.startsWith(`${target}/recovery-source-`))!)!);
    expect(archive.files['project.abs']).toBe('new unapplied candidate after failed reconstruction');
    expect(archive.retainedSourceFiles.files['project.abs']).toBe('original pre-rebuild draft');
    expect(files.get(`${path}/project.abi`)).toBe(disk); expect(editor.isWorkspaceEditBlocked()).toBeTrue(); capture.dispose();
  });

  for (const file of ['project.abs', 'project.abs.map.json'])
    it(`preserves a new ${file} independently while restoring the exact complete native snapshot`, async () => {
      files.set(`${path}/${file}`, 'original candidate sidecar');
      field().setFieldValue('unsaved retained canvas', 'TEXT'); const before = editor.getProjectAbiForSave();
      failOneNativeLoad(); await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejected();
      files.set(`${path}/${file}`, 'new candidate sidecar after failed load');
      const offer = (await project.inspectLibraryRuntimeRecovery())!;
      expect((await project.recoverLibraryRuntime(offer.token, offer.requestId, false)).status).toBe('completed');
      expect(editor.getProjectAbiForSave()).toEqual(before);
      expect(files.get(`${path}/${file}`)).toBe('new candidate sidecar after failed load');
    });

  it('still refuses runtime restoration and retained-source copy if the authoritative saved ABI changed', async () => {
    failOneNativeLoad(); await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejected();
    const offer = (await project.inspectLibraryRuntimeRecovery())!, attempts = load.calls.count();
    files.set(`${path}/project.abi`, '{"externalSavedProgram":true}');
    await expectAsync(project.recoverLibraryRuntime(offer.token, offer.requestId, false)).toBeRejected();
    await expectAsync(project.captureLibraryRuntimeRecoveryCopy(path)).toBeRejected();
    expect(load.calls.count()).toBe(attempts); expect(editor.isWorkspaceEditBlocked()).toBeTrue();
    expect(files.get(`${path}/project.abi`)).toBe('{"externalSavedProgram":true}');
  });

  it('renews available/failed capabilities only for changed runtime inputs and keeps old failed requests observation-only', async () => {
    failOneNativeLoad(); await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejected();
    const first = (await project.inspectLibraryRuntimeRecovery())!, generatorPath = `${path}/node_modules/test-library/generator.js`;
    files.set(generatorPath, 'changed runtime input before admission');
    const second = (await project.inspectLibraryRuntimeRecovery())!;
    expect(second.requestId).not.toBe(first.requestId); expect(second.token).not.toBe(first.token);
    const attempts = load.calls.count();
    expect((await project.recoverLibraryRuntime(first.token, first.requestId, false)).status).toBe('unavailable');
    expect(load.calls.count()).toBe(attempts);
    load.and.rejectWith(Error('same input still invalid'));
    expect((await project.recoverLibraryRuntime(second.token, second.requestId, false)).status).toBe('failed');
    expect((await project.inspectLibraryRuntimeRecovery())?.requestId).toBe(second.requestId);
    const failedAttempts = load.calls.count();
    expect((await project.recoverLibraryRuntime(second.token, second.requestId, false)).status).toBe('failed');
    expect(load.calls.count()).toBe(failedAttempts);
    files.set(generatorPath, 'fixed runtime input'); load.and.resolveTo();
    const fixed = (await project.inspectLibraryRuntimeRecovery())!;
    expect(fixed.requestId).not.toBe(second.requestId);
    expect((await project.recoverLibraryRuntime(second.token, second.requestId, true)).status).toBe('failed');
    expect(load.calls.count()).toBe(failedAttempts);
    expect((await project.recoverLibraryRuntime(fixed.token, fixed.requestId, false)).status).toBe('completed');
    expect(editor.isWorkspaceEditBlocked()).toBeFalse();
  });

  it('never reports an old completed restoration as ready for a replacement project', async () => {
    failOneNativeLoad(); await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejected();
    const offer = (await project.inspectLibraryRuntimeRecovery())!;
    expect((await project.recoverLibraryRuntime(offer.token, offer.requestId, false)).status).toBe('completed');
    project.currentProjectPath = 'D:/replacement-project';
    let observed: any;
    try { observed = await project.recoverLibraryRuntime(offer.token, offer.requestId, true); }
    catch (error) { observed = { status: 'rejected', error }; }
    expect(observed.status).not.toBe('completed');
    expect(editor.isWorkspaceEditBlocked()).toBeFalse();
  });

  it('does not let a historical completed snapshot block ordinary inspection after later source persistence', async () => {
    failOneNativeLoad(); await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejected();
    const offer = (await project.inspectLibraryRuntimeRecovery())!;
    expect((await project.recoverLibraryRuntime(offer.token, offer.requestId, false)).status).toBe('completed');
    files.set(`${path}/project.abi`, JSON.stringify({ laterLegitimateSavedDocument: true }));
    expect(await project.inspectLibraryRuntimeRecovery()).toBeUndefined();
  });
  it('does not replace or quarantine another project when a queued operation becomes stale', async () => {
    const rebuilding = project.rebuildLibraryRuntime(options()); project.currentProjectPath = 'D:/other';
    await expectAsync(rebuilding).toBeRejectedWithError(/changed/);
    expect(load).not.toHaveBeenCalled(); expect(recoveryFiles()).toEqual([]); expect(editor.isWorkspaceEditBlocked()).toBeFalse();
  });
  it('does not quarantine a replacement workspace after an asynchronous load fails', async () => {
    load.and.callFake(async () => { internal.workspaceEditGate.reset(); internal._workspace = null; throw new Error('old failed'); });
    await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejected();
    expect(editor.isWorkspaceEditBlocked()).toBeFalse(); expect(recoveryFiles().length).toBe(1);
  });
  it('refuses a rebuild if its recovery snapshot cannot be written', async () => {
    window['fs'].writeFileSync = () => { throw new Error('disk unavailable'); };
    await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejectedWithError('disk unavailable');
    expect(load).not.toHaveBeenCalled(); expect(editor.isWorkspaceEditBlocked()).toBeFalse();
    expect(await project.hasUnsavedChanges()).toBeFalse();
  });
  it('does not acknowledge an external ABI write during library loading', async () => {
    load.and.callFake(async () => { files.set(`${path}/project.abi`, 'external'); });
    await expectAsync(project.rebuildLibraryRuntime(options())).toBeRejectedWithError(/project.abi changed/);
    expect(files.get(`${path}/project.abi`)).toBe('external'); expect(recoveryFiles().length).toBe(1);
  });
  it('keeps the content baseline through incremental library registration and runtime-only configuration changes', async () => {
    useRealLibraryLoader();
    await editor.loadLibrary('test-library', path);
    expect(await project.hasUnsavedChanges()).toBeFalse();
    field().setFieldValue('unsaved', 'TEXT'); runtime.updateBoardConfig({ next: true });
    expect(await project.hasUnsavedChanges()).toBeTrue();
    field().setFieldValue('saved', 'TEXT'); expect(await project.hasUnsavedChanges()).toBeFalse();
  });
  it('rejects in-flight runtime changes but permits a new query without requiring a needless save', async () => {
    (projectDataRuntime.flushPending as jasmine.Spy).and.callFake(async () => runtime.updateBoardConfig({ next: true }));
    await expectAsync(project.hasUnsavedChanges()).toBeRejectedWithError(/runtime changed/);
    (projectDataRuntime.flushPending as jasmine.Spy).and.resolveTo();
    expect(await project.hasUnsavedChanges()).toBeFalse();
  });
});
