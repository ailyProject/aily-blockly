import { Subject } from 'rxjs';
import { BlocklyWorkspaceEditGate } from '../../../editors/blockly-editor/services/blockly-workspace-edit-lease';
import { assertProjectLoadPreserved, BlocklyProjectCleanState } from '../../../editors/blockly-editor/services/blockly-project-clean-state';
import { BlocklyProjectDocument } from '../../../editors/blockly-editor/services/blockly-project-model';
import { _ProjectService } from '../../../editors/blockly-editor/services/project.service';
import { createAilyProjectDataValue, projectDataRuntime } from '@domain/project/public-api';
import { ProjectApplicationAdapter } from '../../project/project-application.adapter';
import { HeaderComponent } from '../../../main-window/components/header/header.component';
import { ProjectNewComponent } from '../../../pages/project-new/project-new.component';
import { canonicalProjectJsonStringify, cloneProjectJson } from '@domain/project/project-document/public-api';
import { BlocklyProjectRevision, projectBuildDocument } from '../../../editors/blockly-editor/services/blockly-project-revision';

const source = (): BlocklyProjectDocument => ({ schemaVersion: 3, activePageId: 'main', openedPageIds: ['main'],
  $ailyProjectData: { schemaVersion: 1, mode: 'external-only' },
  pages: [{ id: 'main', title: 'Main', content: { blocks: { languageVersion: 0, blocks: [
    { type: 'controls_ifelse', id: 'if', deletable: false, fields: { TEST: 'kept' } },
  ] } } }, { id: 'other', title: 'Other', content: { blocks: { languageVersion: 0, blocks: [] } } }],
  sharedModel: { procedureBlocks: [] } });

describe('project loaded-state admission and comparison', () => {
  let state: BlocklyProjectCleanState;
  let before: BlocklyProjectDocument;
  let after: BlocklyProjectDocument;
  beforeEach(() => {
    state = new BlocklyProjectCleanState(); before = source(); after = structuredClone(before);
    after.pages[0].content.blocks.blocks[0].extraState = { hasElse: true };
  });
  it('compares the prepared revision with the acknowledged hydrated document while ignoring camera and format metadata', () => {
    const scope = ['project', 1];
    state.remember(scope, 'externalized ABI bytes', after);
    const current = structuredClone(after);
    delete current['$ailyProjectData'];
    current.pages[0].viewState = { scale: 2, scrollX: 10, scrollY: 20 };
    const projected = () => canonicalProjectJsonStringify(projectBuildDocument(current));
    expect(state.compareBuildDocument(scope, projected())).toEqual({ abiText: 'externalized ABI bytes', savedMatch: 'matched' });
    current.pages[0].content.blocks.blocks[0].fields.TEST = 'edited after save';
    expect(state.compareBuildDocument(scope, projected())).toEqual({ abiText: 'externalized ABI bytes', savedMatch: 'different' });
    expect(state.compareBuildDocument(['different project', 1], projected())).toBeUndefined();
  });
  it('keeps generator inputs and invalidation while excluding only numeric root layout from build receipts', () => {
    const project = structuredClone(after);
    const root = project.pages[0].content.blocks.blocks[0];
    root.x = 11; root.y = 22;
    project.sharedModel.procedureBlocks.push({ ...root, id: 'procedure' });
    const revisions = new BlocklyProjectRevision();
    const first = revisions.observeBuild(project);
    root.x = -2.5; root.y = 100;
    project.sharedModel.procedureBlocks[0].x = 42;
    const moved = revisions.observeBuild(project);
    expect(moved.documentText).toBe(first.documentText);
    expect(moved.documentText).toBe(canonicalProjectJsonStringify(projectBuildDocument(project)));
    expect(moved.revision).toBeGreaterThan(first.revision);
    expect(moved.document.pages[0].content.blocks.blocks[0].x).toBe(-2.5);
    expect(project.sharedModel.procedureBlocks[0].x).toBe(42);
    root.fields.x = 1;
    expect(revisions.observeBuild(project).documentText).not.toBe(first.documentText);
  });
  it('accepts native omitted defaults but still detects later edits and undo', () => {
    assertProjectLoadPreserved(before, after); state.remember(['project', 1], 'disk', after);
    expect(state.compare(['project', 1], 'disk', after)).toBeFalse();
    const edited = structuredClone(after); edited.pages[0].content.blocks.blocks[0].extraState.hasElse = false;
    expect(state.compare(['project', 1], 'disk', edited)).toBeTrue();
    expect(state.compare(['project', 1], 'disk', after)).toBeFalse();
  });
  it('admits a model created by an omitted native variable field and keeps it clean after hydration', () => {
    after.pages[0].content.blocks.blocks[0].fields.VAR = { id: 'default-model' };
    after.sharedModel.variables = [{ id: 'default-model', name: 'sensor', type: 'Sensor' }];
    expect(() => assertProjectLoadPreserved(before, after)).not.toThrow();
    state.remember(['p'], 'disk', before);
    state.acceptHydration(['p'], before, after);
    expect(state.compare(['p'], 'disk', after)).toBeFalse();
    const edited = structuredClone(after); edited.sharedModel.variables[0].name = 'renamed';
    expect(state.compare(['p'], 'disk', edited)).toBeTrue();
  });
  it('still rejects replacement or deletion of saved variable models and changes to saved fields', () => {
    before.sharedModel.variables = [{ id: 'saved-model', name: 'saved' }];
    before.pages[0].content.blocks.blocks[0].fields.VAR = { id: 'saved-model' };
    after = structuredClone(before);
    after.pages[0].content.blocks.blocks[0].fields.VAR = { id: 'replacement' };
    after.sharedModel.variables.push({ id: 'replacement', name: 'other' });
    expect(() => assertProjectLoadPreserved(before, after)).toThrow();
    after = structuredClone(before);
    after.sharedModel.variables = [];
    expect(() => assertProjectLoadPreserved(before, after)).toThrow();
  });
  for (const [name, change] of [
    ['deleted block', (d: any) => d.pages[0].content.blocks.blocks.pop()],
    ['added block', (d: any) => d.pages[0].content.blocks.blocks.push({ id: 'unexpected', type: 'text' })],
    ['changed field', (d: any) => d.pages[0].content.blocks.blocks[0].fields.TEST = 'lost'],
    ['changed protection', (d: any) => d.pages[0].content.blocks.blocks[0].deletable = true],
    ['changed title', (d: any) => d.pages[1].title = 'lost'],
    ['added variable', (d: any) => d.sharedModel.variables = [{ id: 'v', name: 'unexpected' }]],
  ] as const) it(`does not acknowledge ${name} as native defaults`, () => {
    change(after); expect(() => assertProjectLoadPreserved(before, after)).toThrow();
  });
  it('keeps specified extraState and extension payloads strict', () => {
    before.pages[0].content.blocks.blocks[0].extraState = { hasElse: false };
    expect(() => assertProjectLoadPreserved(before, after)).toThrow();
    before = source(); before.pages[0].content.opaque = { keep: true };
    expect(() => assertProjectLoadPreserved(before, after)).toThrow();
  });
  it('does not impose ABS syntax depth on ordinary loaded project chains', () => {
    let block = before.pages[0].content.blocks.blocks[0];
    for (let n = 0; n < 1500; n++) {
      block.next = { block: { id: `chain-${n}`, type: 'text_print' } }; block = block.next.block;
    }
    const copy = cloneProjectJson(before);
    expect(() => assertProjectLoadPreserved(before, copy)).not.toThrow();
    state.remember(['deep'], 'disk', copy);
    expect(state.compare(['deep'], 'disk', before)).toBeFalse();
    block.fields = { TEXT: 'edit at deepest node' };
    expect(state.compare(['deep'], 'disk', before)).toBeTrue();
    expect(() => assertProjectLoadPreserved(before, copy)).toThrow();
  });
  it('never reuses a record for an external file write or another runtime', () => {
    state.remember(['project', 1], 'disk', after);
    expect(() => state.compare(['project', 1], 'external', after)).toThrowError(/outside/);
    expect(() => state.compare(['project', 2], 'disk', after)).toThrowError(/runtime changed/);
    state.clear(); expect(state.compare(['project', 2], 'disk', after)).toBeUndefined();
  });

  for (const drift of ['format', 'root-layout', 'viewport', 'shared-root-layout']) {
    it(`admits ${drift}-only disk drift without acknowledging current code or changing either checkpoint`, () => {
      before.sharedModel.procedureBlocks.push({ type: 'procedures_defnoreturn', id: 'shared', x: 30, y: 60 });
      after.sharedModel = structuredClone(before.sharedModel);
      const originalDisk = JSON.stringify(before), acceptedDocument = structuredClone(after), changedDisk = structuredClone(before);
      state.remember(['p'], originalDisk, acceptedDocument);
      if (drift === 'root-layout') changedDisk.pages[0].content.blocks.blocks[0].x = 500;
      if (drift === 'viewport') changedDisk.pages[0].viewState = { scale: 1.25, scrollX: 35, scrollY: -10 };
      if (drift === 'shared-root-layout') changedDisk.sharedModel.procedureBlocks[0].y = 600;
      const diskText = JSON.stringify(changedDisk, null, 2) + '\r\n';
      expect(state.compare(['p'], diskText, acceptedDocument)).toBeFalse();
      const edited = structuredClone(after); edited.pages[0].content.blocks.blocks[0].fields.TEST = 'local edit';
      expect(state.compare(['p'], diskText, edited)).toBeTrue();
      const layoutEdit = structuredClone(after); layoutEdit.pages[0].viewState = { scale: 1, scrollX: 75, scrollY: 0 };
      expect(state.compare(['p'], diskText, layoutEdit)).toBeTrue();
      expect((state as any).accepted.disk).toBe(originalDisk);
      expect((state as any).accepted.document).toEqual(acceptedDocument);
      expect(state.compare(['p'], originalDisk, acceptedDocument)).toBeFalse();
      expect(state.compare(['p'], diskText, edited)).toBeTrue();
    });
  }

  const externalChanges: Array<[string, (document: any) => void]> = [
    ['field', d => d.pages[0].content.blocks.blocks[0].fields.TEST = 'external'],
    ['metadata', d => d.extension = { changed: true }],
    ['model', d => d.sharedModel.variables = [{ id: 'external-model', name: 'new' }]],
    ['protection', d => d.pages[0].content.blocks.blocks[0].deletable = true],
    ['collapsed', d => d.pages[0].content.blocks.blocks[0].collapsed = true],
    ['disabled', d => d.pages[0].content.blocks.blocks[0].disabled = true],
    ['extraState', d => d.pages[0].content.blocks.blocks[0].extraState = { hasElse: false }],
    ['opaque data', d => d.pages[0].content.blocks.blocks[0].data = 'external'],
    ['unknown viewport', d => d.pages[0].viewState = { extension: true }],
    ['invalid coordinate', d => d.pages[0].content.blocks.blocks[0].x = 'not-layout'],
    ['schema', d => d.schemaVersion = 999],
    ['active page', d => d.activePageId = 'missing-page'],
    ['tabs', d => d.openedPageIds = ['other']],
    ['page owner', d => d.pages[1].content.blocks.blocks.push(d.pages[0].content.blocks.blocks.shift())],
    ['root order', d => d.pages[0].content.blocks.blocks.reverse()],
    ['marker extension', d => d.$ailyProjectData.extension = true],
  ];
  for (const [name, change] of externalChanges) it(`retains a true ${name} external conflict even when the canvas matches that disk`, () => {
    before.pages[0].content.blocks.blocks.push({ type: 'math_number', id: 'second', fields: { NUM: 1 } });
    const originalDisk = JSON.stringify(before), changedDisk = structuredClone(before);
    state.remember(['p'], originalDisk, after); change(changedDisk);
    expect(() => state.compare(['p'], JSON.stringify(changedDisk), changedDisk)).toThrowError(/outside/);
    expect((state as any).accepted.disk).toBe(originalDisk);
    expect(state.compare(['p'], originalDisk, after)).toBeFalse();
  });

  it('does not repair legacy or unknown schemas to excuse layout changes, or accept invalid JSON', () => {
    for (const baseline of [{ blocks: before.pages[0].content.blocks }, { ...before, schemaVersion: 999 }]) {
      const originalDisk = JSON.stringify(baseline), changed: any = structuredClone(baseline);
      state.remember(['p'], originalDisk, after);
      if (changed.pages) changed.pages[0].content.blocks.blocks[0].x = 500;
      else changed.blocks.blocks[0].x = 500;
      expect(() => state.compare(['p'], JSON.stringify(changed), after)).toThrowError(/outside/);
      expect(state.compare(['p'], JSON.stringify(baseline, null, 2), after)).toBeFalse();
      expect(() => state.compare(['p'], '{invalid', after)).toThrowError(/outside/);
    }
  });

  it('keeps resource envelopes exact without resolving them during disk admission', () => {
    const reference = createAilyProjectDataValue({ $ailyData: { schemaVersion: 1, id: `sha256:${'a'.repeat(64)}`,
      codec: 'utf8-v1', logicalType: 'text', storage: 'raw-v1', rawLength: 7, storedLength: 7 } });
    before.pages[0].content.blocks.blocks[0].fields.TEST = reference;
    const originalDisk = JSON.stringify(before), changed: any = structuredClone(before);
    state.remember(['p'], originalDisk, after);
    changed.pages[0].content.blocks.blocks[0].x = 500;
    const resolve = spyOn(projectDataRuntime, 'resolve').and.throwError('Must not resolve resources');
    expect(state.compare(['p'], JSON.stringify(changed), after)).toBeFalse();
    changed.pages[0].content.blocks.blocks[0].fields.TEST.$ailyProjectDataValue.ref.$ailyData.id = `sha256:${'b'.repeat(64)}`;
    expect(() => state.compare(['p'], JSON.stringify(changed), after)).toThrowError(/outside/);
    expect(resolve).not.toHaveBeenCalled();
  });
  it('remembers a detached copy, and a failed load is not clean', () => {
    state.remember(['p'], 'disk', after); after.pages[0].title = 'edit';
    expect(state.compare(['p'], 'disk', after)).toBeTrue();
    state.reject(new Error('load failed')); expect(() => state.compare(['p'], 'disk', before)).toThrowError('load failed');
  });
  it('adopts hydration only for untouched content, preserving edits to other pages', () => {
    state.remember(['p'], 'disk', before);
    state.acceptHydration(['p'], before, after);
    expect(state.compare(['p'], 'disk', after)).toBeFalse();
    const edited = structuredClone(after); edited.pages[1].title = 'user title';
    state.acceptHydration(['p'], edited, edited);
    expect(state.compare(['p'], 'disk', edited)).toBeTrue();
    const blockEdit = structuredClone(after); blockEdit.pages[0].content.blocks.blocks[0].fields.TEST = 'user';
    state.acceptHydration(['p'], blockEdit, blockEdit);
    expect(state.compare(['p'], 'disk', blockEdit)).toBeTrue();
  });

  it('accepts first-visit viewport initialization but never acknowledges an existing layout edit', () => {
    state.remember(['p'], 'disk', before);
    after.pages[0].viewState = { scale: 1, scrollX: 0, scrollY: 0 };
    state.acceptHydration(['p'], before, after);
    expect(state.compare(['p'], 'disk', after)).toBeFalse();
    const edited = structuredClone(after); edited.pages[0].viewState!.scrollX = 200;
    state.acceptHydration(['p'], edited, edited);
    expect(state.compare(['p'], 'disk', edited)).toBeTrue();
    expect(state.compare(['p'], 'disk', after)).toBeFalse();
  });

  for (const [name, change] of [
    ['numeric input', d => d.pages[0].content.blocks.blocks[0].inputs = { VALUE: { block: { type: 'math_number', id: 'n', fields: { NUM: 8 } } } }],
    ['block deletion', d => d.pages[0].content.blocks.blocks = []],
    ['block addition', d => d.pages[1].content.blocks.blocks.push({ type: 'text', id: 'new' })],
    ['comment', d => d.pages[0].content.blocks.blocks[0].icons = { comment: { text: 'user note' } }],
    ['protection', d => d.pages[0].content.blocks.blocks[0].deletable = true],
    ['variable', d => d.sharedModel.variables = [{ id: 'v', name: 'value' }]],
    ['procedure', d => d.sharedModel.procedureBlocks.push({ type: 'procedures_defnoreturn', id: 'f', fields: { NAME: 'task' } })],
    ['serializer', d => d.pages[1].content.extension = { configuration: 'user' }],
    ['page order', d => d.pages.reverse()],
    ['page name', d => d.pages[1].title = 'renamed'],
    ['shared extension', d => d.sharedModel.extension = { x: 1 }],
  ] as Array<[string, (document: any) => void]>) it(`keeps ${name} dirty across hydration, undo and redo`, () => {
    state.remember(['p'], 'disk', after);
    const edited = structuredClone(after); change(edited);
    expect(state.compare(['p'], 'disk', edited)).toBeTrue();
    state.acceptHydration(['p'], edited, edited);
    expect(state.compare(['p'], 'disk', edited)).toBeTrue();
    expect(state.compare(['p'], 'disk', after)).toBeFalse();
    expect(state.compare(['p'], 'disk', edited)).toBeTrue();
  });
});

describe('editor unsaved-state resource and lifecycle boundary', () => {
  let fs: unknown; let disk: string; let document: any; let revision: number;
  let service: _ProjectService; let editor: any;
  beforeEach(() => {
    fs = window['fs']; document = source(); disk = JSON.stringify(document); revision = 1;
    window['fs'] = { readFileSync: () => disk };
    editor = { workspace: {}, getActivePageId: () => document.activePageId,
      projectPageHydrated: new Subject(), captureProjectSnapshot: () => ({ document, revision }),
      getWorkspaceLoadReadbackView: value => value,
      normalizeProjectAbi: value => value, getProjectAbiForSave: (value = document) => value };
    service = new _ProjectService(editor, { listen() {}, unlisten() {} } as any, {} as any);
    service.currentProjectPath = 'D:/project';
    spyOn(projectDataRuntime, 'flushPending').and.resolveTo();
    spyOn(projectDataRuntime, 'getPrepared').and.throwError('cold cache');
  });
  afterEach(() => { service.destroy(); window['fs'] = fs; });
  it('retains the authoritative open snapshot across repeated checks and detects edits', async () => {
    const original = structuredClone(document);
    document.pages[0].content.blocks.blocks[0].extraState = { hasElse: true };
    service.rememberLoadedProject('D:/project', disk, original);
    for (let n = 0; n < 3; n++) expect(await service.hasUnsavedChanges()).toBeFalse();
    document.pages[1].title = 'user edit'; expect(await service.hasUnsavedChanges()).toBeTrue();
    expect(projectDataRuntime.getPrepared).not.toHaveBeenCalled();
  });

  for (const acknowledged of [false, true]) it(`uses the same viewport tolerance in close/save checks (acknowledged=${acknowledged})`, async () => {
    const view = document.pages[0].viewState = { scale: 1, scrollX: 409, scrollY: 120, future: { offset: 0.25 } };
    const saved = structuredClone(document);
    const diskBefore = disk = JSON.stringify(saved);
    if (acknowledged) service.rememberLoadedProject('D:/project', diskBefore, saved);

    view.scrollX = 408.5; view.scrollY = 120.5; revision++;
    expect(await service.hasUnsavedChanges()).toBeFalse();
    if (acknowledged) {
      expect(service.hasUnsavedChangesAtLoadedAbi('D:/project', diskBefore, document)).toBeFalse();
      expect(service.readSavedAbiRecipe('D:/project')).toBe(diskBefore);
    }
    view.scrollX = 408; revision++;
    expect(await service.hasUnsavedChanges()).toBeTrue();
    view.scrollX = 408.5; view.scale = 1.000001; revision++;
    expect(await service.hasUnsavedChanges()).toBeTrue();
    view.scale = 1; view.future.offset = 0.251; revision++;
    expect(await service.hasUnsavedChanges()).toBeTrue();
    view.future.offset = 0.25;
    document.pages[0].content.blocks.blocks[0].fields.TEST = 'changed'; revision++;
    expect(await service.hasUnsavedChanges()).toBeTrue();
    expect(disk).toBe(diskBefore);
  });

  it('offers ordinary dirty saving for layout-only external drift but never ignores actual external code', async () => {
    const originalDisk = disk;
    service.rememberLoadedProject('D:/project', disk, structuredClone(document));
    const layout = JSON.parse(disk); layout.pages[0].content.blocks.blocks[0].x = 500;
    layout.pages[0].viewState = { scale: 1.25, scrollX: 50, scrollY: 0 };
    disk = JSON.stringify(layout);
    const resolve = spyOn(projectDataRuntime, 'resolve').and.throwError('Must not resolve unchanged resources');
    expect(await service.hasUnsavedChanges()).toBeFalse();
    document.pages[0].content.blocks.blocks[0].fields.TEST = 'local edit'; revision++;
    expect(await service.hasUnsavedChanges()).toBeTrue();
    disk = JSON.stringify(document); // D == W must not excuse a true semantic edit to B.
    await expectAsync(service.hasUnsavedChanges()).toBeRejectedWithError(/outside/);
    disk = originalDisk; expect(await service.hasUnsavedChanges()).toBeTrue();
    expect(resolve).not.toHaveBeenCalled();
  });
  it('admits the load owner while keeping concurrent project reads blocked', () => {
    const gate = new BlocklyWorkspaceEditGate(), owner = gate.acquire();
    editor.getProjectDocument = lease => { gate.assertAvailable(lease); return document; };
    editor.getProjectAbiForSave = value => value ?? editor.getProjectDocument();
    try {
      expect(() => service.rememberLoadedProject('D:/project', disk, structuredClone(document))).toThrow();
      expect(() => service.rememberLoadedProject('D:/project', disk, structuredClone(document), owner)).not.toThrow();
      const original = structuredClone(document);
      document.pages[0].content.blocks.blocks[0].fields.TEST = 'changed';
      expect(() => service.rememberLoadedProject('D:/project', disk, original, owner)).toThrow();
      expect(() => editor.getProjectDocument()).toThrow();
    } finally { owner.release(); }
    expect(() => editor.getProjectDocument()).not.toThrow();
  });
  it('accepts only the explicit board-template load, not global empty equivalence', async () => {
    disk = JSON.stringify({ blocks: { blocks: [] } });
    service.rememberLoadedProject('D:/project', disk, structuredClone(document));
    expect(await service.hasUnsavedChanges()).toBeFalse();
    document.pages[0].content.blocks.blocks = [];
    expect(await service.hasUnsavedChanges()).toBeTrue();
  });
  it('keeps UI clean distinct from the strict saved-ABI evidence required by library removal', async () => {
    const original = structuredClone(document), originalDisk = disk;
    editor.getProjectUsedLibraryManifest = () => ({ 'lib-from-other-page': {}, 'lib-from-shared-procedure': {} });
    document.pages[0].content.blocks.blocks[0].extraState = { hasElse: true };
    service.rememberLoadedProject('D:/project', disk, original);
    expect(await service.hasUnsavedChanges()).toBeFalse();
    const revision = await service.getAbiRevisionSnapshot();
    expect(revision.scope).toBe('normalized-materialized-project-abi');
    expect(revision.changed).toBeTrue(); expect(revision.memoryHash).not.toBe(revision.diskHash);
    expect(revision.usedLibraries).toEqual(['lib-from-other-page', 'lib-from-shared-procedure']);
    expect(disk).toBe(originalDisk);
    disk = JSON.stringify(document); spyOn(service, 'syncUsedLibraryManifest').and.returnValue(false);
    await service.publishPreparedSaveOutputs('D:/project', { abiText: disk, documentText: disk }, null, () => {});
    expect(await service.hasUnsavedChanges()).toBeFalse();
    const saved = await service.getAbiRevisionSnapshot();
    expect(saved.changed).toBeFalse(); expect(saved.memoryHash).toBe(saved.diskHash);
  });
  it('resolves a cold cache without creating a baseline from a changed document', async () => {
    const ref = { $ailyData: { schemaVersion: 1, id: `sha256:${'a'.repeat(64)}`, codec: 'utf8-v1',
      logicalType: 'text', storage: 'raw-v1', rawLength: 7, storedLength: 7 } } as const;
    document.pages[0].content.blocks.blocks[0].fields.TEST = 'payload';
    const external = structuredClone(document); external.pages[0].content.blocks.blocks[0].fields.TEST = createAilyProjectDataValue(ref);
    disk = JSON.stringify(external);
    spyOn(projectDataRuntime, 'resolve').and.resolveTo('payload');
    expect(await service.hasUnsavedChanges()).toBeFalse();
    document.pages[0].content.blocks.blocks[0].fields.TEST = 'edit';
    expect(await service.hasUnsavedChanges()).toBeTrue();
    expect(projectDataRuntime.getPrepared).not.toHaveBeenCalled();
    (projectDataRuntime.resolve as jasmine.Spy).and.rejectWith(new Error('missing resource'));
    await expectAsync(service.hasUnsavedChanges()).toBeRejectedWithError('missing resource');
  });
  for (const [fault, change] of [
    ['deleted block', d => d.pages[0].content.blocks.blocks = []],
    ['rejected field', d => d.pages[0].content.blocks.blocks[0].fields.TEST = 'wrong'],
    ['changed protection', d => d.pages[0].content.blocks.blocks[0].deletable = true],
    ['unexpected variable', d => d.sharedModel.variables = [{ id: 'unrequested', name: 'lost' }]],
  ] as Array<[string, (value: any) => void]>) it(`propagates ${fault} admission failure to activation and later dirty checks`, async () => {
    const original = structuredClone(document); change(document);
    expect(() => service.rememberLoadedProject('D:/project', disk, original)).toThrow();
    await expectAsync(service.hasUnsavedChanges()).toBeRejected();
  });
  it('does not erase a current baseline when a stale load caller arrives', async () => {
    service.rememberLoadedProject('D:/project', disk, structuredClone(document));
    expect(() => service.rememberLoadedProject('D:/old', disk, document)).toThrowError(/changed/);
    expect(await service.hasUnsavedChanges()).toBeFalse();
  });
  for (const loaded of [false, true]) it(`keeps cold, hot, explicitly cleared and LRU-evicted resources equivalent (loaded=${loaded})`, async () => {
    // A small test-only cache exercises real eviction without allocating 128 MB.
    const runtime: any = new (projectDataRuntime.constructor as any)();
    runtime.maxPreparedBytes = 8; runtime.sessionId = 'cache-test';
    const ref = { $ailyData: { schemaVersion: 1, id: `sha256:${'a'.repeat(64)}`, codec: 'utf8-v1',
      logicalType: 'text', storage: 'raw-v1', rawLength: 6, storedLength: 6 } } as const;
    const other = { $ailyData: { ...ref.$ailyData, id: `sha256:${'b'.repeat(64)}` } };
    runtime.store = { resolve: jasmine.createSpy('read').and.resolveTo('中文') };
    spyOn(projectDataRuntime, 'resolve').and.callFake(ref => runtime.resolve(ref));
    const put = spyOn(projectDataRuntime, 'put').and.throwError('Dirty check must not create resources');
    document.pages[0].content.blocks.blocks[0].fields.TEST = '中文';
    const external = structuredClone(document);
    external.pages[0].content.blocks.blocks[0].fields.TEST = createAilyProjectDataValue(ref);
    disk = JSON.stringify(external); const diskBefore = disk;
    if (loaded) service.rememberLoadedProject('D:/project', disk, structuredClone(document));
    expect(await service.hasUnsavedChanges()).toBeFalse();
    await runtime.resolve(ref); expect(runtime.getPrepared(ref)).toBe('中文');
    expect(await service.hasUnsavedChanges()).toBeFalse();
    runtime.clearPrepared(); expect(() => runtime.getPrepared(ref)).toThrow();
    expect(await service.hasUnsavedChanges()).toBeFalse();
    await runtime.resolve(ref); await runtime.resolve(other);
    expect(() => runtime.getPrepared(ref)).toThrow(); expect(runtime.getPrepared(other)).toBe('中文');
    expect(await service.hasUnsavedChanges()).toBeFalse();
    document.pages[0].content.blocks.blocks[0].fields.TEST = 'modified';
    expect(await service.hasUnsavedChanges()).toBeTrue();
    expect(put).not.toHaveBeenCalled(); expect(disk).toBe(diskBefore);
  });
  it('acknowledges only the saved snapshot and preserves edits after the commit', async () => {
    service.rememberLoadedProject('D:/project', disk, structuredClone(document));
    document.pages[1].title = 'saved'; disk = JSON.stringify(document);
    spyOn(service, 'syncUsedLibraryManifest').and.returnValue(false);
    await service.publishPreparedSaveOutputs('D:/project', { abiText: disk, documentText: disk }, null, () => {});
    expect(await service.hasUnsavedChanges()).toBeFalse();
    document.pages[1].title = 'new edit'; expect(await service.hasUnsavedChanges()).toBeTrue();
    await expectAsync(service.publishPreparedSaveOutputs('D:/project', { abiText: 'other', documentText: disk }, null, () => {}))
      .toBeRejectedWithError(/stale/);
    expect(await service.hasUnsavedChanges()).toBeTrue();
  });
  it('does not accept a different disk revision between migration and load completion', async () => {
    const opened = disk; disk = JSON.stringify({ external: true });
    expect(() => service.rememberLoadedProject('D:/project', opened, document)).toThrowError(/changed during loading/);
    await expectAsync(service.hasUnsavedChanges()).toBeRejectedWithError(/changed during loading/);
  });

  for (const phase of ['disk', 'revision', 'project', 'page', 'runtime']) {
    it(`rejects a ${phase} change during the fallback resource read without publishing a baseline`, async () => {
      let session = 'original'; spyOn(projectDataRuntime, 'getSessionToken').and.callFake(() => session);
      const ref = { $ailyData: { schemaVersion: 1, id: `sha256:${'a'.repeat(64)}`, codec: 'utf8-v1',
        logicalType: 'text', storage: 'raw-v1', rawLength: 4, storedLength: 4 } } as const;
      const external = structuredClone(document);
      external.pages[0].content.blocks.blocks[0].fields.TEST = createAilyProjectDataValue(ref);
      disk = JSON.stringify(external);
      spyOn(projectDataRuntime, 'resolve').and.callFake(async <T>() => {
        if (phase === 'disk') disk = '{"external":true}';
        if (phase === 'revision') revision++;
        if (phase === 'project') service.currentProjectPath = 'D:/other';
        if (phase === 'page') document.activePageId = 'other';
        if (phase === 'runtime') session = 'replacement';
        return 'kept' as T;
      });
      await expectAsync(service.hasUnsavedChanges()).toBeRejectedWithError(/changed/);
    });
  }
});

describe('project check feedback is fail-closed for all editors', () => {
  const adapter = (result: any) => {
    const a: any = Object.create(ProjectApplicationAdapter.prototype);
    a.projectService = { currentProjectPath: 'D:/project' };
    a.actionService = { dispatch: (_type, _payload, callback) => callback(result) };
    return a as ProjectApplicationAdapter;
  };
  for (const flag of [true, false]) it(`keeps the existing boolean result ${flag}`, async () => {
    expect(await adapter({ success: true, data: { hasUnsavedChanges: flag } }).hasUnsavedBlocklyChanges()).toBe(flag);
  });
  for (const result of [{ success: false, error: 'timeout' }, { success: true },
    { success: true, data: { hasUnsavedChanges: Promise.resolve(false) } }]) it('rejects missing, failed or unawaited feedback', async () => {
      await expectAsync(adapter(result).hasUnsavedBlocklyChanges()).toBeRejected();
    });
  it('keeps the project open instead of showing a save dialog when checking fails', async () => {
    const h: any = Object.create(HeaderComponent.prototype);
    h.projectService = { getProjectMode: () => 'blockly', captureCurrentProjectGuard: () => () => true,
      hasUnsavedChanges: async () => { throw new Error('unavailable'); } };
    h.message = { error: jasmine.createSpy('error') }; h.modal = { create: jasmine.createSpy('dialog') };
    for (const action of ['open', 'new']) expect(await h.checkUnsavedChanges(action)).toBeFalse();
    expect(h.modal.create).not.toHaveBeenCalled(); expect(h.message.error).toHaveBeenCalled();
  });
  it('keeps the new-project wizard on the current project after a check failure', async () => {
    const wizard: any = Object.create(ProjectNewComponent.prototype);
    wizard.isOnEditorRoute = () => true;
    wizard.projectService = { captureCurrentProjectGuard: () => () => true,
      hasUnsavedChanges: async () => { throw new Error('unavailable'); } };
    wizard.message = { error: jasmine.createSpy('error') }; wizard.nzModal = { create: jasmine.createSpy('dialog') };
    expect(await wizard.confirmSwitchWithUnsavedIfNeeded()).toBeFalse();
    expect(wizard.nzModal.create).not.toHaveBeenCalled(); expect(wizard.message.error).toHaveBeenCalled();
  });
});

describe('editor project action typed failure feedback', () => {
  let service: _ProjectService, handlers: Map<string, (action?: any) => Promise<any>>;
  beforeEach(() => {
    handlers = new Map();
    service = new _ProjectService({ projectPageHydrated: new Subject() } as any, {
      listen: (name, callback) => handlers.set(name, callback), unlisten: () => undefined,
    } as any, {} as any);
    service.init();
  });
  afterEach(() => service.destroy());

  it('retains typed save and dirty-check errors without fabricating success or a dirty boolean', async () => {
    const error = Object.assign(new Error('A structured external conflict'), { code: 'ABS_DUAL_EDIT_CONFLICT' });
    spyOn(service, 'save').and.rejectWith(error); spyOn(service, 'hasUnsavedChanges').and.rejectWith(error);
    expect(await handlers.get('project-save')!({ payload: { path: 'D:/owned' } })).toEqual({
      projectSaved: false, generatedCodePublished: false, partial: false, error: error.message, code: error.code });
    expect(await handlers.get('project-check-unsaved')!()).toEqual({ error: error.message, code: error.code });
  });

  it('does not infer a typed conflict from an untyped message or a non-string code', async () => {
    const save = spyOn(service, 'save'), check = spyOn(service, 'hasUnsavedChanges');
    for (const error of [new Error('ABS_DUAL_EDIT_CONFLICT: only a message'), Object.assign(new Error('unknown'), { code: 3 })]) {
      save.and.rejectWith(error); check.and.rejectWith(error);
      const saveResult = await handlers.get('project-save')!({ payload: { path: 'D:/owned' } });
      const checkResult = await handlers.get('project-check-unsaved')!();
      expect(Object.hasOwn(saveResult, 'code')).toBeFalse(); expect(Object.hasOwn(checkResult, 'code')).toBeFalse();
      expect(Object.hasOwn(checkResult, 'hasUnsavedChanges')).toBeFalse();
    }
  });

  it('preserves successful save and boolean feedback unchanged', async () => {
    const result = { projectSaved: true, generatedCodePublished: true, partial: false };
    spyOn(service, 'save').and.resolveTo(result); spyOn(service, 'hasUnsavedChanges').and.resolveTo(false);
    expect(await handlers.get('project-save')!({ payload: { path: 'D:/owned' } })).toBe(result);
    expect(await handlers.get('project-check-unsaved')!()).toEqual({ hasUnsavedChanges: false });
  });
});
