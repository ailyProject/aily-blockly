import * as Blockly from 'blockly';
import 'blockly/blocks';
import { BlocklyOpeningFields } from './blockly-opening-fields';
import { BlocklyService } from './blockly.service';
import { BlocklyDeclarativeBlockCatalog } from './blockly-declarative-block-catalog';
import { BlocklyWorkspaceEditGate } from './blockly-workspace-edit-lease';
import { BlocklyProjectDocument } from './blockly-project-model';
import { getActiveProjectGenerator } from './blockly-generator-runtime.service';
import { captureAbsPageReferenceContractSettled } from '../../../integrations/blockly/abs/abs-runtime-references';
import { AbsReferenceContractCache } from '../../../integrations/blockly/abs/abs-reference-contract-cache';

describe('cooperative project opening', () => {
  let host: HTMLDivElement, workspace: Blockly.WorkspaceSvg, service: BlocklyService;
  let gate: BlocklyWorkspaceEditGate, published: jasmine.Spy;
  const type = 'project_open_step';
  const documentWith = (count: number): BlocklyProjectDocument => {
    let block: any;
    for (let n = count - 1; n >= 0; n--) block = {
      type, id: `step${n}`, fields: { TEXT: `value${n}` }, ...(block ? { next: { block } } : {}),
    };
    return { schemaVersion: 3, activePageId: 'one', openedPageIds: ['one'], sharedModel: { procedureBlocks: [] },
      pages: [{ id: 'one', title: 'One', content: { blocks: { blocks: [block] } } }] };
  };
  beforeEach(() => {
    Blockly.Blocks[type] = { init() {
      this.appendDummyInput().appendField(new Blockly.FieldTextInput(''), 'TEXT');
      this.setPreviousStatement(true); this.setNextStatement(true);
    } };
    host = document.createElement('div'); host.style.cssText = 'width:800px;height:600px'; document.body.append(host);
    workspace = Blockly.inject(host, { sounds: false });
    gate = new BlocklyWorkspaceEditGate(); published = jasmine.createSpy('published');
    let stored: BlocklyProjectDocument;
    service = Object.create(BlocklyService.prototype);
    // Keep native loading, ownership checks and cancellation real; isolate only
    // publication/UI services that are covered by the Electron open test.
    Object.assign(service, { _workspace: workspace, workspaceEditGate: gate, iconsMap: new Map(),
      declarativeBlocks: new BlocklyDeclarativeBlockCatalog(),
      setAiWritingActive() {},
      applyProjectDocument: value => { stored = value; }, getStoredProjectDocument: () => stored,
      getProjectDocument: () => ({ ...stored, pages: stored.pages.map(page => page.id === stored.activePageId
        ? { ...page, content: Blockly.serialization.workspaces.save(workspace) } : page) }),
      getActivePage: () => stored.pages[0], finishActivePageLoad: published });
  });
  afterEach(() => { workspace.dispose(); host.remove(); delete Blockly.Blocks[type]; });

  const literalProject = (): BlocklyProjectDocument => ({
    schemaVersion: 3, activePageId: 'one', openedPageIds: ['one'], sharedModel: { procedureBlocks: [] },
    pages: [{ id: 'one', title: 'One', content: { blocks: { blocks: [
      { type: 'text_print', id: 'root', x: 30, y: 20, inputs: { TEXT: {
        block: { type: 'math_number', id: 'number', fields: { NUM: 12 } },
      } } },
      { type: 'text', id: 'word', x: 350, y: 40, fields: { TEXT: 'before' } },
    ] } } }, { id: 'two', title: 'Two', content: { blocks: { blocks: [
      { type: 'math_number', id: 'reserve', x: 70, y: 100, fields: { NUM: 270 } },
    ] } } }],
  });
  const changeLiterals = (project: BlocklyProjectDocument) => {
    const next = structuredClone(project);
    const roots = next.pages[0].content.blocks.blocks;
    roots.find(block => block.id === 'root').inputs.TEXT.block.fields.NUM = 8765;
    roots.find(block => block.id === 'word').fields.TEXT = '保持连接';
    return next;
  };

  it('preserves undo order for repeat edits and a separate open field across handoff', async () => {
    const openingFields = new BlocklyOpeningFields(() => lease.assertCurrent());
    const lease = service.acquireWorkspaceEditLease({ openingFields });
    try {
      await service.loadProjectDocumentForOpen(literalProject(), lease, () => {});
      workspace.clearUndo();
      const number = workspace.getBlockById('number')!.getField('NUM')!;
      const text = workspace.getBlockById('word')!.getField('TEXT')!;
      expect(openingFields.mount(workspace, workspace.getTopBlocks(false))).toBeTrue();
      const enter = (field: Blockly.Field, value: string) => {
        field.getSvgRoot()!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true }));
        const input = Blockly.WidgetDiv.getDiv()!.querySelector<HTMLInputElement>('.blocklyHtmlInput')!;
        input.value = value;
        input.dispatchEvent(new InputEvent('input', { bubbles: true }));
        return () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      };
      enter(number, '35')();
      enter(number, '40')();
      const submit = enter(text, 'after');
      openingFields.commit();
      lease.release();
      submit();
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(workspace.getUndoStack().length).toBe(3);
      workspace.undo(false);
      expect(text.getValue()).toBe('before');
      expect(number.getValue()).toBe(40);
      workspace.undo(false);
      expect(number.getValue()).toBe(35);
      workspace.undo(false);
      expect(number.getValue()).toBe(12);
    } finally { openingFields.dispose(); lease.release(); }
  });

  for (const during of [false, true]) {
    it(`checks the clean reference snapshot when a text edit begins ${during ? 'during' : 'before'} capture`, async () => {
      const openingFields = new BlocklyOpeningFields(() => lease.assertCurrent());
      const lease = service.acquireWorkspaceEditLease({ openingFields });
      try {
        await service.loadProjectDocumentForOpen(literalProject(), lease, () => {});
        const word = workspace.getBlockById('word')!.getField('TEXT')!;
        expect(openingFields.mount(workspace, workspace.getTopBlocks(false))).toBeTrue();
        const baseline = Blockly.serialization.workspaces.save(workspace);
        const edit = () => {
          word.getSvgRoot()!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true }));
          const input = Blockly.WidgetDiv.getDiv()!.querySelector<HTMLInputElement>('.blocklyHtmlInput')!;
          input.value = '新文本';
          input.dispatchEvent(new InputEvent('input', { bubbles: true }));
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          expect(word.getValue()).toBe('新文本');
          expect(word.getSvgRoot()!.textContent).toContain('新文本');
        };
        if (!during) edit();
        const contract = await captureAbsPageReferenceContractSettled(workspace, baseline as any, () => {},
          service.captureDeclarativeBlockDefinitions(), async () => { if (during) edit(); }, openingFields);
        expect(contract.complete).toBeTrue();
        const readback = Blockly.serialization.workspaces.save(workspace);
        openingFields.readBaseline(readback);
        expect(readback).toEqual(baseline);
        expect(word.getValue()).toBe('新文本');
      } finally { openingFields.dispose(); lease.release(); }
    });
  }

  for (const action of ['enter', 'escape', 'handoff', 'cancel', 'stale', 'validator']) {
    it(`owns a native opening field without publishing a partial graph: ${action}`, async () => {
      const openingFields = new BlocklyOpeningFields(() => lease.assertCurrent());
      const lease = service.acquireWorkspaceEditLease({ openingFields });
      try {
        await service.loadProjectDocumentForOpen(literalProject(), lease, () => {});
        workspace.clearUndo();
        const block = workspace.getBlockById('number')!;
        const field = block.getField('NUM')!;
        if (action === 'validator') field.setValidator(() => null);
        expect(openingFields.mount(workspace, workspace.getTopBlocks(false))).toBeTrue();
        const press = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true });
        field.getSvgRoot()!.dispatchEvent(press);
        expect(press.defaultPrevented).toBeTrue();
        expect(() => gate.acquire()).toThrowError(/正在应用更改/);
        const input = Blockly.WidgetDiv.getDiv()?.querySelector<HTMLInputElement>('.blocklyHtmlInput');
        if (action === 'validator') {
          expect(input).toBeFalsy();
          return;
        }
        expect(input).toBeTruthy();
        input!.value = '73';
        input!.dispatchEvent(new InputEvent('input', { bubbles: true }));
        expect(field.getValue()).toBe(73);
        const key = (key: string) => input!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        if (action === 'cancel') return;
        if (action === 'stale') {
          field.setValue(71, false);
          expect(() => openingFields.readBaseline(Blockly.serialization.workspaces.save(workspace))).toThrowError(/outside/);
          return;
        }
        if (action !== 'handoff') key(action === 'escape' ? 'Escape' : 'Enter');
        const saved: any = Blockly.serialization.workspaces.save(workspace);
        openingFields.readBaseline(saved);
        expect(saved.blocks.blocks.find(b => b.id === 'root').inputs.TEXT.block.fields.NUM).toBe(12);
        expect(field.getValue()).toBe(action === 'escape' ? 12 : 73);
        expect(workspace.getUndoStack().length).toBe(0);
        openingFields.commit();
        lease.release();
        if (action === 'handoff') key('Enter');
        expect(input!.isConnected).toBeFalse();
        await new Promise(resolve => setTimeout(resolve, 60));
        expect(workspace.getUndoStack().length).toBe(action === 'escape' ? 0 : 1);
        if (action !== 'escape') {
          workspace.undo(false);
          expect(field.getValue()).toBe(12);
          workspace.undo(true);
          expect(field.getValue()).toBe(73);
        }
      } finally {
        openingFields.dispose();
        lease.release();
        expect(Blockly.Events.isEnabled()).toBeTrue();
        expect(workspace.getInjectionDiv().hasAttribute('data-blockly-opening-edit')).toBeFalse();
        expect(Blockly.WidgetDiv.isVisible()).toBeFalse();
      }
    });
  }

  it('updates only native literals in place and performs a full load for rollback and reopen', async () => {
    const lease = gate.acquire(), events = Blockly.Events.isEnabled();
    try {
      await service.loadProjectDocumentForOpen(literalProject(), lease, () => {});
      const number = workspace.getBlockById('number')!, word = workspace.getBlockById('word')!;
      const root = workspace.getBlockById('root')!;
      const before = service.getProjectDocument(lease), original = structuredClone(before);
      const after = changeLiterals(before);
      await service.loadProjectDocumentSettled(after, lease, () => {}, undefined, before);
      expect(workspace.getBlockById('number')).toBe(number);
      expect(workspace.getBlockById('word')).toBe(word);
      expect(root.getInputTargetBlock('TEXT')).toBe(number);
      expect(number.getFieldValue('NUM')).toBe(8765);
      expect(word.getFieldValue('TEXT')).toBe('保持连接');
      expect(before).toEqual(original);
      expect(service.getProjectDocument(lease)).toEqual(after);
      expect(published).toHaveBeenCalledTimes(2);
      expect(Blockly.Events.isEnabled()).toBe(events);
      await service.loadProjectDocumentSettled(before, lease, () => {});
      expect(number.isDisposed()).toBeTrue();
      expect(service.getProjectDocument(lease)).toEqual(original);
      const restored = workspace.getBlockById('number')!;
      await service.loadProjectDocumentForOpen(after, lease, () => {});
      expect(restored.isDisposed()).toBeTrue();
    } finally { lease.release(); }
  });

  for (const kind of ['validator', 'hidden page', 'structure', 'shadow']) {
    it(`keeps the complete native path when a literal change also involves ${kind}`, async () => {
      const lease = gate.acquire();
      try {
        await service.loadProjectDocumentForOpen(literalProject(), lease, () => {});
        const number = workspace.getBlockById('number')!;
        const before = service.getProjectDocument(lease), after = changeLiterals(before);
        if (kind === 'validator') number.getField('NUM')!.setValidator(() => null);
        if (kind === 'hidden page') after.pages[1].content.blocks.blocks[0].fields.NUM++;
        if (kind === 'structure') after.pages[0].content.blocks.blocks[1].id = 'different';
        if (kind === 'shadow') after.pages[0].content.blocks.blocks.find(block => block.id === 'root')
          .inputs.TEXT.shadow = { type: 'text', id: 'shadow', fields: { TEXT: 'fallback' } };
        await service.loadProjectDocumentSettled(after, lease, () => {}, undefined, before);
        expect(number.isDisposed()).toBeTrue();
        expect(service.getProjectDocument(lease)).toEqual(after);
      } finally { lease.release(); }
    });
  }

  it('rejects a stale same-workspace checkpoint before touching a live field', async () => {
    const lease = gate.acquire();
    try {
      await service.loadProjectDocumentForOpen(literalProject(), lease, () => {});
      const before = service.getProjectDocument(lease);
      workspace.getBlockById('root')!.data = 'unsaved external change';
      await expectAsync(service.loadProjectDocumentSettled(changeLiterals(before), lease, () => {}, undefined, before))
        .toBeRejectedWithError(/canvas changed/);
      expect(workspace.getBlockById('root')!.data).toBe('unsaved external change');
      expect(workspace.getBlockById('number')!.getFieldValue('NUM')).toBe(12);
      expect(published).toHaveBeenCalledTimes(1);
    } finally { lease.release(); }
  });

  for (const change of [false, true]) it(`checks the live canvas before the final publication (late change: ${change})`, async () => {
    const lease = gate.acquire(), contracts = new AbsReferenceContractCache();
    const hydrated = jasmine.createSpy('hydrated');
    const remember = contracts.remember.bind(contracts);
    spyOn(contracts, 'remember').and.callFake((...args) => {
      remember(...args);
      if (change) setTimeout(() => workspace.getBlockById('step0')!.setFieldValue('late change', 'TEXT'), 0);
    });
    Object.assign(service, {
      finishActivePageLoad: BlocklyService.prototype['finishActivePageLoad'],
      selectedBlockSubject: { next() {} }, selectedBlockIdsSubject: { next() {} },
      closeWorkspaceBlockSearch() {}, getActivePageId: () => 'one', pageReferenceContracts: contracts,
      projectPageHydrated: { next: hydrated }, mountExternalToolbox() {},
      loadLibraryFinishedLoadingSubject: { next: published }, requestWorkspaceVisualRefresh() {},
    });
    const project = documentWith(1050);
    project.pages[0].viewState = { scale: 1, scrollX: 0, scrollY: 0 };
    try {
      const reveal = jasmine.createSpy('reveal').and.callFake(() => {
        expect(workspace.getCanvas().isConnected).toBeTrue();
        expect(workspace.getBlockById('step1049')).toBeTruthy();
        expect(gate.blocked).toBeTrue();
        expect(() => gate.acquire()).toThrowError(/正在应用更改/);
        expect(hydrated).not.toHaveBeenCalled();
        expect(published).not.toHaveBeenCalled();
      });
      const load = service.loadProjectDocumentForOpen(project, lease, () => {}, false, reveal);
      if (change) await expectAsync(load).toBeRejectedWithError(/page changed/);
      else await load;
      expect(reveal).toHaveBeenCalledTimes(1);
      expect(contracts.remember).toHaveBeenCalledTimes(1);
      expect(hydrated).toHaveBeenCalledTimes(change ? 0 : 1);
      expect(published).toHaveBeenCalledTimes(change ? 0 : 1);
    } finally { lease.release(); }
  });

  it('leaves oversized reference models uncached but still checks the complete live page', async () => {
    const lease = gate.acquire(), contracts = new AbsReferenceContractCache(1);
    const hydrated = jasmine.createSpy('hydrated');
    const applied = (service as any).applyProjectDocument;
    spyOn(contracts, 'remember').and.callThrough();
    let writes = 0;
    Object.assign(service, {
      finishActivePageLoad: BlocklyService.prototype['finishActivePageLoad'],
      selectedBlockSubject: { next() {} }, selectedBlockIdsSubject: { next() {} },
      closeWorkspaceBlockSearch() {}, getActivePageId: () => 'one', pageReferenceContracts: contracts,
      projectPageHydrated: { next: hydrated }, mountExternalToolbox() {},
      loadLibraryFinishedLoadingSubject: { next: published }, requestWorkspaceVisualRefresh() {},
      applyProjectDocument(value: BlocklyProjectDocument) {
        applied(value);
        if (++writes === 2) workspace.getBlockById('step1000')!.setFieldValue('late change', 'TEXT');
      },
    });
    const project = documentWith(1050);
    project.pages[0].viewState = { scale: 1, scrollX: 0, scrollY: 0 };
    try {
      await expectAsync(service.loadProjectDocumentForOpen(project, lease, () => {})).toBeRejectedWithError(/page changed/);
      expect(contracts.remember).not.toHaveBeenCalled();
      expect(hydrated).not.toHaveBeenCalled();
      expect(published).not.toHaveBeenCalled();
    } finally { lease.release(); }
  });

  for (const size of [2, 1100]) for (const pinned of [false, true]) {
    it(`settles ${pinned ? 'open' : 'closed'} explicit comment coordinates before publishing ${size} blocks`, async () => {
      const project = documentWith(size);
      project.pages[0].content.blocks.blocks[0]['icons'] = { comment: {
        text: 'Retain note 中文', pinned, width: 230, height: 110, x: 410, y: 230,
      } };
      const hook = Blockly.icons.CommentIcon.prototype.loadState;
      const lease = gate.acquire();
      published.and.callFake(() => {
        const state = Blockly.serialization.workspaces.save(workspace) as any;
        expect(state.blocks.blocks[0].icons.comment).toEqual(project.pages[0].content.blocks.blocks[0]['icons']['comment']);
        expect(Blockly.icons.CommentIcon.prototype.loadState).toBe(hook);
      });
      try { await service.loadProjectDocumentForOpen(project, lease, () => {}); }
      finally { lease.release(); }
      expect(published).toHaveBeenCalledTimes(1);
    });
  }

  for (const size of [2, 1100]) it(`keeps fields/connections complete and events balanced before publishing ${size} blocks`, async () => {
    const lease = gate.acquire(); const events = Blockly.Events.isEnabled();
    try {
      await service.loadProjectDocumentForOpen(documentWith(size), lease, () => {});
      expect(workspace.getAllBlocks(false).length).toBe(size);
      expect(workspace.getTopBlocks(false).map(block => block.id)).toEqual(['step0']);
      for (let n = 0; n < size; n++) {
        const block = workspace.getBlockById(`step${n}`)!;
        expect(block.getFieldValue('TEXT')).toBe(`value${n}`);
        expect(block.getNextBlock()?.id ?? null).toBe(n + 1 === size ? null : `step${n + 1}`);
      }
      expect(workspace.getCanvas().style.display).toBe('');
      expect(Blockly.Events.isEnabled()).toBe(events);
      expect(published).toHaveBeenCalledTimes(1);
      expect(() => service.assertWorkspaceEditAvailable()).toThrow();
    } finally { lease.release(); }
    expect(() => service.assertWorkspaceEditAvailable()).not.toThrow();
  });

  it('uses settled pinned comments for a user-facing library retry reload too', async () => {
    const project = documentWith(2);
    const comment = { text: 'Library retry note', pinned: true, width: 230, height: 110, x: 410, y: 230 };
    project.pages[0].content.blocks.blocks[0]['icons'] = { comment };
    const lease = gate.acquire();
    try { await service.loadProjectDocumentForOpen(project, lease, () => {}); }
    finally { lease.release(); }
    published.calls.reset();
    await (service as any).reloadLibraryProjectDocument(service.getProjectDocument(), workspace, getActiveProjectGenerator());
    expect((Blockly.serialization.workspaces.save(workspace) as any).blocks.blocks[0].icons.comment).toEqual(comment);
    expect(published).toHaveBeenCalledTimes(1); expect(service.isWorkspaceEditInProgress()).toBeFalse();
  });

  it('lets navigation cancel between fragments without publishing partial state and permits a later open', async () => {
    let current = true;
    const lease = gate.acquire(), events = Blockly.Events.isEnabled();
    const timer = setTimeout(() => { current = false; }, 0);
    try {
      await expectAsync(service.loadProjectDocumentForOpen(documentWith(1100), lease,
        () => { if (!current) throw new Error('stale project'); })).toBeRejectedWithError('stale project');
      expect(published).not.toHaveBeenCalled();
      expect(workspace.getCanvas().style.display).toBe('');
      expect(Blockly.Events.isEnabled()).toBe(events);
      expect(workspace.getAllBlocks(false).length).toBeLessThan(1100);
      current = true;
      await service.loadProjectDocumentForOpen(documentWith(2), lease, () => {});
      expect(workspace.getAllBlocks(false).length).toBe(2);
      expect(published).toHaveBeenCalledTimes(1);
    } finally { clearTimeout(timer); lease.release(); }
  });

  for (const size of [2, 1100]) it(`restores saved zoom and pan before native readback and painting ${size} blocks`, async () => {
    const project = documentWith(size);
    project.pages[0].viewState = { scale: 0.6, scrollX: -40, scrollY: -250 };
    const scroll = spyOn(workspace, 'scroll').and.callThrough();
    const readback = service.getProjectDocument.bind(service);
    spyOn(service, 'getProjectDocument').and.callFake(owner => {
      expect(workspace.scale).toBe(0.6);
      // A workspace without scrollbars may clamp pan. Its real native API must
      // still receive the saved viewport before any snapshot is read.
      expect(scroll.calls.mostRecent().args).toEqual([-40, -250, false]);
      return readback(owner);
    });
    const frames: string[] = [];
    let frame: number;
    const sample = () => {
      const canvas = workspace.getCanvas();
      if (canvas.isConnected && canvas.querySelector('.blocklyPath')) frames.push(canvas.getAttribute('transform')!);
      frame = requestAnimationFrame(sample);
    };
    // Match publication's existing restoration too: the regression is the
    // earlier visible frame, not the final saved view after opening finishes.
    published.and.callFake(() => (service as any).restoreWorkspaceViewState(project.pages[0].viewState));
    const lease = gate.acquire();
    frame = requestAnimationFrame(sample);
    try {
      await service.loadProjectDocumentForOpen(project, lease, () => {});
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      expect(workspace.scale).toBe(0.6);
      expect(frames.length).toBeGreaterThan(0);
      expect([...new Set(frames)]).toEqual([workspace.getCanvas().getAttribute('transform')!]);
    } finally { cancelAnimationFrame(frame!); lease.release(); }
  });

  it('rejects a stale lease before changing the current project', async () => {
    const lease = gate.acquire(); gate.reset();
    await expectAsync(service.loadProjectDocumentForOpen(documentWith(1100), lease, () => {})).toBeRejected();
    expect(workspace.getAllBlocks(false)).toEqual([]);
    expect(published).not.toHaveBeenCalled();
  });

  it('does not publish when native readback invalidates the activation or runtime', async () => {
    let current = true;
    const readback = service.getProjectDocument.bind(service);
    spyOn(service, 'getProjectDocument').and.callFake(owner => {
      const result = readback(owner); current = false; return result;
    });
    const lease = gate.acquire();
    try {
      await expectAsync(service.loadProjectDocumentForOpen(documentWith(2), lease,
        () => { if (!current) throw new Error('stale runtime'); })).toBeRejectedWithError('stale runtime');
      expect(published).not.toHaveBeenCalled();
    } finally { lease.release(); }
  });

  it('restores undo settings and the canvas after native block construction fails', async () => {
    const document = documentWith(1100);
    let tail = document.pages[0].content.blocks.blocks[0];
    while (tail.next?.block) tail = tail.next.block;
    tail.type = 'missing_project_open_type';
    const lease = gate.acquire(), group = Blockly.Events.getGroup(), recordUndo = Blockly.Events.getRecordUndo();
    try {
      Blockly.Events.setGroup('existing-edit'); Blockly.Events.setRecordUndo(true);
      await expectAsync(service.loadProjectDocumentForOpen(document, lease, () => {})).toBeRejected();
      expect(Blockly.Events.getGroup()).toBe('existing-edit');
      expect(Blockly.Events.getRecordUndo()).toBeTrue();
      expect(workspace.getCanvas().isConnected).toBeTrue();
      expect(published).not.toHaveBeenCalled();
    } finally { lease.release(); Blockly.Events.setGroup(group); Blockly.Events.setRecordUndo(recordUndo); }
  });
});
