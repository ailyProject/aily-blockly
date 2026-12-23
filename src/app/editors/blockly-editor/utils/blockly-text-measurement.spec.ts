import * as Blockly from 'blockly';
import 'blockly/blocks';
import { releaseChunkedBlocklyRender } from './blockly-chunk-render';
import { loadAbsWorkspaceInChunks, withPreviousAbsViewport } from '../../../integrations/blockly/abs/abs-chunk-loader';
import { loadBlocklyWorkspace } from './blockly-performance';
import { primeBlocklyTextWidths } from './blockly-text-measurement';
import { blocklyOverviewPath } from './blockly-viewport-rows';

describe('batched Blockly text measurement', () => {
  let host: HTMLDivElement;
  let workspace: Blockly.WorkspaceSvg;
  beforeEach(() => {
    Blockly.Events.disable();
    host = document.createElement('div');
    host.style.cssText = 'width:800px;height:600px';
    document.body.appendChild(host);
  });
  afterEach(() => {
    workspace?.dispose(); host.remove(); Blockly.Events.enable();
  });

  for (const rtl of [false, true]) it(`retains native field and block geometry, variables and state (RTL=${rtl})`, () => {
    workspace = Blockly.inject(host, {renderer: 'thrasos', rtl, sounds: false});
    const state = {variables: [{name: '温度', id: 'temperature'}], blocks: {languageVersion: 0, blocks: [
      {type: 'math_arithmetic', id: 'dropdown', fields: {OP: 'MULTIPLY'}},
      {type: 'variables_get', id: 'variable', fields: {VAR: {id: 'temperature'}}},
      {type: 'math_number', id: 'number', fields: {NUM: -1234.56}},
      ...Array.from({length: 1000}, (_, index) => ({type: 'text', id: `label-${index}`, fields: {TEXT: `文本 ${index} Ω`}})),
    ]}};
    const geometry = () => workspace.getAllBlocks(false).map(block => ({
      id: block.id, width: block.width, height: block.height,
      fields: block.inputList.flatMap(input => input.fieldRow.map(field => ({
        value: field.getValue(), width: field.getSize().width, height: field.getSize().height,
        text: field.getSvgRoot()?.textContent,
      }))),
    })).sort((a, b) => a.id.localeCompare(b.id));
    Blockly.utils.dom.startTextWidthCache();
    try {Blockly.serialization.workspaces.load(state, workspace); Blockly.renderManagement.triggerQueuedRenders(workspace);}
    finally {Blockly.utils.dom.stopTextWidthCache();}
    const expectedGeometry = geometry();
    const expectedState = Blockly.serialization.workspaces.save(workspace);
    loadBlocklyWorkspace(workspace, state);
    expect(geometry()).toEqual(expectedGeometry);
    expect(Blockly.serialization.workspaces.save(workspace)).toEqual(expectedState);
  });

  it('reads the font once per text and SVG class, preserving the first field in workspace order', () => {
    workspace = Blockly.inject(host, {sounds: false});
    const elements = ['first', 'duplicate', 'other-class'].map(id => {
      const block = workspace.newBlock('text', id);
      block.setFieldValue('repeated', 'TEXT');
      block.initSvg();
      return (block.getField('TEXT') as any).textElement_ as SVGTextElement;
    });
    elements[2].classList.add('distinct-font');
    const reads = spyOn(window, 'getComputedStyle').and.callThrough();
    Blockly.utils.dom.startTextWidthCache();
    try { primeBlocklyTextWidths(workspace); } finally { Blockly.utils.dom.stopTextWidthCache(); }
    const measured = reads.calls.allArgs().map(([element]) => element);
    expect(elements.map(element => measured.filter(node => node === element).length)).toEqual([1, 0, 1]);
  });

  it('restores the block serializer after a failed load and allows the next load', () => {
    workspace = Blockly.inject(host, {sounds: false});
    const serializer = Blockly.registry.getObject<Blockly.serialization.blocks.BlockSerializer>(Blockly.registry.Type.SERIALIZER, 'blocks')!;
    const descriptor = Object.getOwnPropertyDescriptor(serializer, 'load');
    const original = serializer.load;
    const recordUndo = Blockly.Events.getRecordUndo();
    const group = Blockly.Events.getGroup();
    expect(() => loadBlocklyWorkspace(workspace, {blocks: {blocks: [{type: 'missing_perf_block_type'}]}})).toThrow();
    expect(serializer.load).toBe(original);
    expect(Object.getOwnPropertyDescriptor(serializer, 'load')).toEqual(descriptor);
    expect(Blockly.Events.getRecordUndo()).toBe(recordUndo);
    expect(Blockly.Events.getGroup()).toBe(group);
    loadBlocklyWorkspace(workspace, {blocks: {blocks: [{type: 'text', id: 'recovered'}]}});
    expect(workspace.getBlockById('recovered')).not.toBeNull();
  });

  it('retains a registered custom block serializer', () => {
    workspace = Blockly.inject(host, {sounds: false});
    const serializer = Blockly.registry.getObject<Blockly.serialization.blocks.BlockSerializer>(Blockly.registry.Type.SERIALIZER, 'blocks')!;
    const original = serializer.load;
    const custom = jasmine.createSpy('custom serializer').and.callFake((state, target) => original.call(serializer, state, target));
    serializer.load = custom;
    try {
      loadBlocklyWorkspace(workspace, {blocks: {blocks: [{type: 'text', id: 'custom'}]}});
      expect(custom).toHaveBeenCalledTimes(1);
      expect(serializer.load).toBe(custom);
    } finally {delete (serializer as Partial<Blockly.serialization.blocks.BlockSerializer>).load;}
  });
});

describe('cooperative ABS drawing', () => {
  let host: HTMLDivElement;
  let workspace: Blockly.WorkspaceSvg;
  let previousIcons: unknown;
  beforeEach(() => {
    Blockly.Events.disable();
    host = document.createElement('div');
    host.style.cssText = 'width:800px;height:600px';
    document.body.appendChild(host);
    previousIcons = (window as any).__ailyBlockDefinitionsMap;
    (window as any).__ailyBlockDefinitionsMap = new Map([
      ['variables_set', 'fa-regular fa-value-absolute'], ['math_number', 'fa-regular fa-calculator'],
    ]);
  });
  afterEach(() => {
    workspace?.dispose(); host.remove(); Blockly.Events.enable();
    (window as any).__ailyBlockDefinitionsMap = previousIcons;
  });

  function state(rows: number, stacks: number, repeatValues = false) {
    return {variables: [{name: '温度', id: 'temperature'}], blocks: {languageVersion: 0, blocks:
      Array.from({length: stacks}, (_, stack) => {
        let next: Blockly.serialization.blocks.ConnectionState | undefined;
        for (let i = rows - 1; i >= 0; i--) {
          next = {block: {
            type: 'variables_set', id: 'set-' + stack + '-' + i, fields: {VAR: {id: 'temperature'}},
            inputs: {VALUE: {block: {type: 'math_number', id: 'value-' + stack + '-' + i, fields: {NUM: repeatValues ? i : i + stack / 100}}}},
            ...(next ? {next} : {}),
          }};
        }
        return {type: 'controls_if', id: 'container-' + stack, x: stack * 250, y: 20, inputs: {DO0: next!}};
      }),
    }};
  }

  function geometry() {
    return workspace.getAllBlocks(false).map(block => [
      block.id, block.width, block.height, block.getRelativeToSurfaceXY(), block.pathObject.svgPath.getAttribute('d'),
      ...[block.nextConnection, block.previousConnection, block.outputConnection,
        ...block.inputList.map(input => input.connection)].map(connection => connection && [connection.x, connection.y]),
      ...block.inputList.flatMap(input => input.fieldRow.map(field => field.getSvgRoot()?.textContent)),
    ]);
  }

  it('keeps enclosing disabled state, variable identity, labels and connection tracking after deferred drawing', async () => {
    workspace = Blockly.inject(host, {renderer: 'aily-thrasos', sounds: false, scrollbars: true});
    workspace.setViewportRendering(true);
    const input = state(13, 38, true);
    Object.assign(input.blocks.blocks[37], {disabledReasons: ['MANUALLY_DISABLED']});
    const check = jasmine.createSpy('definition');
    await loadAbsWorkspaceInChunks(input, workspace, undefined, undefined, undefined, undefined, true, check);
    await Blockly.renderManagement.finishQueuedRenders();
    expect(check).toHaveBeenCalledWith('variables_set');
    expect(check).toHaveBeenCalledWith('math_number');
    const container = workspace.getBlockById('container-37')!;
    const row = workspace.getBlockById('set-37-12')!;
    const value = workspace.getBlockById('value-37-12')!;
    expect(row.getFieldValue('VAR')).toBe('temperature');
    expect(row.getInheritedDisabled()).toBeTrue();
    expect(value.getInheritedDisabled()).toBeTrue();
    const inputConnection = row.getInput('VALUE')!.connection as Blockly.RenderedConnection;
    expect(inputConnection.neighbours(3)).toContain(value.outputConnection!);
    for (const block of [row, value]) {
      for (const key of ['setParent', 'setShadow', 'setConnectionTracking', 'updateDisabled']) {
        expect(Object.hasOwn(block, key)).withContext(key).toBeFalse();
      }
    }
    workspace.getViewportRenderer()!.ensureElement(row.getSvgRoot());
    expect(row.getSvgRoot().textContent).toContain('温度');
    expect(row.getFocusableElement().getAttribute('aria-label')).toBeTruthy();
    container.setDisabledReason(false, 'MANUALLY_DISABLED');
    expect(row.getInheritedDisabled()).toBeFalse();
    expect(value.getInheritedDisabled()).toBeFalse();
    expect(row.getFieldValue('VAR')).toBe('temperature');
  });

  // Reading a field's SVG can itself materialize a deferred row.
  function modelGeometry() {
    return workspace.getAllBlocks(false).map(block => [
      block.id, block.width, block.height, block.childlessWidth, block.getRelativeToSurfaceXY(),
      ...[block.nextConnection, block.previousConnection, block.outputConnection,
        ...block.inputList.map(input => input.connection)].map(c => c && [c.x, c.y, c.targetBlock()?.id]),
    ]);
  }

  function hasNoView(block: Blockly.BlockSvg) {
    return !block.getSvgRoot().isConnected && !block.pathObject.svgPath.getAttribute('d') &&
      !block.getSvgRoot().querySelector('text, .blocklyField, .blocklyEditableField');
  }

  for (const cancel of [false, true]) it(`keeps the real first stack visible while other stacks load (cancel=${cancel})`, async () => {
    host.style.cssText += ';position:fixed;top:0;left:0';
    workspace = Blockly.inject(host, {renderer: 'aily-thrasos', sounds: false, scrollbars: true});
    workspace.setViewportRendering(true);
    workspace.setScale(0.9);
    workspace.scroll(7, 12, false);
    const input = state(13, 38, true);
    // Leave room for the longer number after the final native reflow.
    input.blocks.blocks.forEach((root, i) => root.x = i * 420);
    const layer = () => host.querySelector('[data-blockly-opening-roots]');
    let first: Blockly.BlockSvg | undefined, late = false, draw = false;
    const verify = () => {
      expect(first?.getSvgRoot().isConnected).toBeTrue();
      const target = first!.getField('NUM')!.getSvgRoot()!;
      const rect = target.getBoundingClientRect();
      expect(rect.width).toBeGreaterThan(0);
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      expect(target.contains(hit)).withContext(`hit ${hit?.closest('[data-id]')?.getAttribute('data-id')}`).toBeTrue();
      expect(workspace.getBlockById('value-0-0')).toBe(first!);
    };
    const painting = jasmine.createSpy('first').and.callFake((roots: readonly Blockly.BlockSvg[]) => {
      expect(roots[0]).toBe(workspace.getBlockById('container-0')!);
      expect(workspace.getBlockById('value-0-12')).not.toBeNull();
      expect(workspace.getBlockById('container-37')).toBeNull();
      first = workspace.getBlockById('value-0-0')!;
      expect(layer()?.contains(first.getSvgRoot())).toBeTrue();
      verify();
      first.setFieldValue(97531, 'NUM');
    });
    const load = loadAbsWorkspaceInChunks(input, workspace, count => {
      if (count < 256 || late) return;
      late = true;
      verify();
      if (cancel) throw new Error('cancel after first paint');
    }, () => {
      if (late && !draw && workspace.getCanvas().style.display === 'none') {
        draw = true;
        verify();
      }
    }, undefined, undefined, true, undefined, painting);
    if (cancel) await expectAsync(load).toBeRejectedWithError('cancel after first paint');
    else await load;
    await Blockly.renderManagement.finishQueuedRenders();
    expect(painting).toHaveBeenCalledTimes(1);
    expect(late).toBeTrue();
    expect(layer()).toBeNull();
    expect(workspace.getCanvas().contains(first!.getSvgRoot())).toBeTrue();
    verify();
    expect(first!.getFieldValue('NUM')).toBe(97531);
    expect(workspace.scale).toBe(0.9);
    if (!cancel) {
      expect(draw).toBeTrue();
      expect(workspace.getAllBlocks(false).length).toBe(1026);
      expect(workspace.getTopBlocks(false).map(block => block.id)).toEqual(input.blocks.blocks.map(root => root.id));
    }
  }, 30000);

  it('leaves a long first root or an offscreen prefix to the normal final render', async () => {
    workspace = Blockly.inject(host, {renderer: 'thrasos', sounds: false, scrollbars: true});
    workspace.setViewportRendering(true);
    const paint = jasmine.createSpy('first');
    const offscreen = state(5, 3);
    offscreen.blocks.blocks.forEach(root => root.x += 2500);
    for (const input of [state(193, 2), offscreen]) {
      await loadAbsWorkspaceInChunks(input, workspace, undefined, undefined, undefined, undefined, true, undefined, paint);
      expect(workspace.getTopBlocks(false).map(root => root.id)).toEqual(input.blocks.blocks.map(root => root.id));
      expect(workspace.getCanvas().isConnected).toBeTrue();
      expect(host.querySelector('[data-blockly-opening-roots]')).toBeNull();
    }
    expect(paint).not.toHaveBeenCalled();
  }, 30000);

  it('returns the mounted roots and releases the viewport if the opening owner rejects the callback', async () => {
    workspace = Blockly.inject(host, {renderer: 'thrasos', sounds: false, scrollbars: true});
    workspace.setViewportRendering(true);
    const input = state(13, 5);
    const load = loadAbsWorkspaceInChunks(input, workspace, undefined, undefined, undefined, undefined, true, undefined,
      () => { throw new Error('stale opening'); });
    await expectAsync(load).toBeRejectedWithError('stale opening');
    await Blockly.renderManagement.finishQueuedRenders();
    expect(host.querySelector('[data-blockly-opening-roots]')).toBeNull();
    expect(workspace.getCanvas().isConnected).toBeTrue();
    await loadAbsWorkspaceInChunks(input, workspace, undefined, undefined, undefined, undefined, true);
    expect(workspace.getBlockById('value-0-0')?.getSvgRoot().isConnected).toBeTrue();
  });

  for (const renderer of ['thrasos', 'aily-thrasos']) it(`keeps complete layout while creating ${renderer} views on demand`, async () => {
    workspace = Blockly.inject(host, {renderer, sounds: false, scrollbars: true});
    workspace.setViewportRendering(true);
    const viewport = workspace.getViewportRenderer()!;
    const input = state(13, 38, true);
    loadBlocklyWorkspace(workspace, input);
    const layout = modelGeometry(), rendered = geometry();
    const outlines = workspace.getAllBlocks(false).map(block => block.pathObject.svgPath.getAttribute('d') || '');
    const saved = Blockly.serialization.workspaces.save(workspace);

    await loadAbsWorkspaceInChunks(input, workspace, undefined, undefined, undefined, undefined, true);
    await Blockly.renderManagement.finishQueuedRenders();
    const blocks = workspace.getAllBlocks(false);
    const nextNumber = () => blocks.find(block => hasNoView(block) && block.getField('NUM'))!;
    expect(blocks.map(blocklyOverviewPath)).toEqual(outlines);
    expect(blocks.filter(hasNoView).length).toBeGreaterThan(blocks.length / 2);
    expect(modelGeometry()).toEqual(layout);
    expect(Blockly.serialization.workspaces.save(workspace)).toEqual(saved);

    const measured = nextNumber();
    expect(measured.getField('NUM')!.getSize().width).toBeGreaterThan(0);
    expect(measured.getSvgRoot().isConnected).toBeFalse();

    const scrolled = nextNumber();
    workspace.centerOnBlock(scrolled.id, true);
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(scrolled.getSvgRoot().isConnected).toBeTrue();
    expect(scrolled.pathObject.svgPath.getAttribute('d')).toBeTruthy();
    expect(scrolled.getSvgRoot().querySelector('text')).not.toBeNull();

    const revealed = nextNumber();
    viewport.ensureElement(revealed.getSvgRoot());
    expect(revealed.getSvgRoot().isConnected).toBeTrue();
    expect(revealed.pathObject.svgPath.getAttribute('d')).toBeTruthy();
    if (renderer === 'aily-thrasos') expect(revealed.getSvgRoot().querySelector('foreignObject i')).not.toBeNull();
    viewport.refresh();
    expect(revealed.getSvgRoot().isConnected).toBeFalse();

    const field = nextNumber().getField('NUM')!;
    Blockly.getFocusManager().focusNode(field);
    expect(document.activeElement).toBe(field.getFocusableElement());
    Blockly.getFocusManager().focusNode(workspace.getRootFocusableNode());
    viewport.refresh();

    const edited = nextNumber();
    const width = edited.width, value = edited.getFieldValue('NUM');
    edited.setFieldValue(1234567890, 'NUM');
    await Blockly.renderManagement.finishQueuedRenders();
    expect(edited.width).toBeGreaterThan(width);
    edited.setFieldValue(value, 'NUM');
    await Blockly.renderManagement.finishQueuedRenders();
    expect(modelGeometry()).toEqual(layout);
    expect(blocks.some(hasNoView)).toBeTrue();
    viewport.withAllBlocksRendered(() => {
      expect(blocks.every(block => block.getSvgRoot().isConnected && !!block.pathObject.svgPath.getAttribute('d'))).toBeTrue();
      expect(geometry()).toEqual(rendered);
    });
    expect(viewport.getStats().mounted).toBeLessThan(blocks.length);
    expect(Blockly.serialization.workspaces.save(workspace)).toEqual(saved);
  }, 30000);

  for (const rtl of [false, true]) it(`lays out mixed native fields and nested statements before first paint (RTL=${rtl})`, async () => {
    const labels = ['ii', 'WW', '测量 Ω', 'é 🧭'];
    const image = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg"/%3E';
    const type = 'viewport_statement_probe';
    Blockly.Blocks[type] = {
      init() {
        this.setPreviousStatement(true);
        this.setNextStatement(true);
        this.appendDummyInput('TITLE').appendField(new Blockly.FieldImage(image, 18, 12, '*', undefined, true));
        this.appendStatementInput('BODY');
      },
      loadExtraState({dropdown}: {dropdown: boolean}) {
        const field = dropdown ? new Blockly.FieldDropdown(labels.map(text => [text, text])) : new Blockly.FieldTextInput('');
        this.getInput('TITLE').appendField(field, 'LABEL');
      },
    };
    try {
      workspace = Blockly.inject(host, {renderer: 'aily-thrasos', rtl, sounds: false});
      workspace.setViewportRendering(true);
      const input = state(13, 38, true);
      for (const [stack, root] of input.blocks.blocks.entries()) {
        root.x = stack * 500;
        let index = stack;
        for (let row = root.inputs.DO0.block; row; row = row.next?.block) {
          row.type = type;
          row.extraState = {dropdown: stack % 2 === 0};
          row.fields = {LABEL: labels[index++ % labels.length]};
          row.inputs = {BODY: {block: {type: 'text_print', id: 'print-' + row.id,
            next: index % 3 ? undefined : {block: {type: 'text_print', id: 'second-' + row.id}}}}};
        }
      }
      const transforms = () => workspace.getAllBlocks(false).flatMap(block =>
        block.inputList.flatMap(input => input.fieldRow.map(field => field.getSvgRoot()?.getAttribute('transform'))));
      loadBlocklyWorkspace(workspace, input);
      const layout = modelGeometry(), rendered = geometry(), positions = transforms();
      const outlines = workspace.getAllBlocks(false).map(block => block.pathObject.svgPath.getAttribute('d') || '');
      await loadAbsWorkspaceInChunks(input, workspace, undefined, undefined, undefined, undefined, true);
      const blocks = workspace.getAllBlocks(false);
      expect(modelGeometry()).toEqual(layout);
      expect(blocks.map(blocklyOverviewPath)).toEqual(outlines);
      const waiting = blocks.filter(block => block.type === type && hasNoView(block));
      expect(waiting.some(block => block.getField('LABEL') instanceof Blockly.FieldTextInput)).toBeTrue();
      expect(waiting.some(block => block.getField('LABEL') instanceof Blockly.FieldDropdown)).toBeTrue();
      expect(waiting.some(block => block.getSvgRoot().querySelector('image'))).toBeFalse();
      workspace.getViewportRenderer()!.withAllBlocksRendered(() => {
        expect(waiting.every(block => !!block.getSvgRoot().querySelector('image'))).toBeTrue();
        expect(geometry()).toEqual(rendered);
        expect(transforms()).toEqual(positions);
      });
    } finally { delete Blockly.Blocks[type]; }
  }, 30000);

  it('restores pending field views when cancelled after lazy layout has started', async () => {
    workspace = Blockly.inject(host, {renderer: 'thrasos', sounds: false});
    workspace.setViewportRendering(true);
    const canvas = workspace.getCanvas();
    const cancelled = loadAbsWorkspaceInChunks(state(13, 38, true), workspace, undefined, () => {
      const block = workspace.getBlockById('value-37-12');
      if (canvas.style.display === 'none' && block?.width && hasNoView(block)) throw new Error('cancel drawing');
    }, undefined, undefined, true);
    await expectAsync(cancelled).toBeRejectedWithError('cancel drawing');
    await Blockly.renderManagement.finishQueuedRenders();
    expect(canvas.isConnected).toBeTrue();
    expect(canvas.style.display).toBe('');
    expect(workspace.getAllBlocks(false).every(block => block.pathObject.svgPath.getAttribute('d') &&
      block.inputList.every(input => input.fieldRow.every(field => !!field.getSvgRoot())))).toBeTrue();
  }, 30000);

  it('recovers after cancelling a lazy load and materializes unseen rows when virtualization is disabled', async () => {
    workspace = Blockly.inject(host, {renderer: 'aily-thrasos', sounds: false});
    workspace.setViewportRendering(true);
    const input = state(13, 38, true);
    const cancelled = loadAbsWorkspaceInChunks(input, workspace, count => {
      if (count >= 256) throw new Error('cancel views');
    }, undefined, undefined, undefined, true);
    await expectAsync(cancelled).toBeRejectedWithError('cancel views');
    await Blockly.renderManagement.finishQueuedRenders();
    expect(workspace.getCanvas().isConnected).toBeTrue();
    expect(workspace.getCanvas().style.display).toBe('');
    loadBlocklyWorkspace(workspace, input);
    const expected = geometry();
    await loadAbsWorkspaceInChunks(input, workspace, undefined, undefined, undefined, undefined, true);
    expect(workspace.getAllBlocks(false).some(hasNoView)).toBeTrue();
    workspace.setViewportRendering(false);
    expect(workspace.getAllBlocks(false).every(block => block.getSvgRoot().isConnected)).toBeTrue();
    expect(geometry()).toEqual(expected);
  }, 30000);

  for (const [renderer, rtl, viewport] of [
    ['aily-thrasos', false, true], ['aily-zelos', true, false], ['aily-zelos', true, true],
  ] as const) it(`matches stack and connection geometry with ${renderer}, viewport=${viewport}`, async () => {
    workspace = Blockly.inject(host, {renderer, rtl, sounds: false});
    workspace.setViewportRendering(viewport);
    const input = state(13, 38, viewport);
    loadBlocklyWorkspace(workspace, input);
    const original = geometry();
    const saved = Blockly.serialization.workspaces.save(workspace);
    let during = 0, drawnOffline = false;
    await loadAbsWorkspaceInChunks(input, workspace, undefined, () => {
      if (workspace.getCanvas().style.display !== 'none') return;
      const block = workspace.getBlockById('value-37-12');
      if (!block?.width) return;
      during++;
      drawnOffline ||= block.getSvgRoot().parentNode instanceof DocumentFragment;
    });
    await Blockly.renderManagement.finishQueuedRenders();
    expect(during).toBeGreaterThan(1);
    expect(drawnOffline).toBe(viewport);
    if (viewport) {
      const renderer = workspace.getViewportRenderer()!;
      const svg = workspace.getBlockById('value-37-12')!.getSvgRoot();
      expect(svg.isConnected).toBeFalse();
      renderer.ensureElement(svg);
      expect(svg.isConnected).toBeTrue();
      renderer.refresh();
      expect(svg.isConnected).toBeFalse();
    }
    expect(geometry()).toEqual(original);
    expect(Blockly.serialization.workspaces.save(workspace)).toEqual(saved);
    expect(workspace.getAllBlocks(false).some(block => Object.hasOwn(block, 'queueRender') ||
      Object.hasOwn(block, 'renderEfficiently'))).toBeFalse();
  }, 30000);

  for (const phase of ['collect', 'draw', 'redraw']) it(`restores staged rows on ${phase} interruption`, async () => {
    workspace = Blockly.inject(host, {renderer: 'thrasos', sounds: false});
    workspace.setViewportRendering(true);
    const canvas = workspace.getCanvas();
    let interrupted = false;
    const result = loadAbsWorkspaceInChunks(state(13, 38, true), workspace, undefined, () => {
      if (interrupted) return;
      const block = workspace.getBlockById('value-1-0');
      if (!block || !(block.getSvgRoot().parentNode instanceof DocumentFragment)) return;
      if (phase === 'collect' ? canvas.isConnected : !block.width) return;
      interrupted = true;
      if (phase !== 'redraw') throw new Error('cancel staging');
      const before = block.width;
      block.setFieldValue(1234567890, 'NUM');
      block.renderEfficiently();
      expect(block.getSvgRoot().isConnected).toBeTrue();
      expect(block.width).toBeGreaterThan(before);
    });
    if (phase === 'redraw') await result;
    else await expectAsync(result).toBeRejectedWithError('cancel staging');
    await Blockly.renderManagement.finishQueuedRenders();
    expect(interrupted).toBeTrue();
    expect(canvas.isConnected).toBeTrue();
    expect(canvas.style.display).toBe('');
    const after = geometry();
    loadBlocklyWorkspace(workspace, Blockly.serialization.workspaces.save(workspace));
    expect(geometry()).toEqual(after);
  }, 30000);

  for (const cancel of [false, true]) it('keeps only a non-interactive viewport while replacing a large page, cancel=' + cancel, async () => {
    workspace = Blockly.inject(host, {renderer: 'thrasos', sounds: false});
    workspace.setViewportRendering(true);
    loadBlocklyWorkspace(workspace, state(13, 38));
    const before = workspace.getCanvas().getAttribute('transform');
    const old = () => host.querySelector<SVGGElement>('[data-abs-previous-viewport]');
    let observed = false;
    const result = withPreviousAbsViewport(workspace, () => loadAbsWorkspaceInChunks(state(13, 38), workspace, () => {
      if (observed) return;
      observed = true;
      expect(workspace.getCanvas().isConnected).toBeFalse();
      expect(old()?.querySelector('.blocklyPath')).toBeTruthy();
      expect(old()?.querySelector('[data-id],[id],[tabindex]')).toBeNull();
      expect(old()?.getAttribute('transform')).toBe(before);
      expect(old()?.getAttribute('aria-hidden')).toBe('true');
      expect(old()?.style.pointerEvents).toBe('none');
      if (cancel) throw new Error('cancel');
    }));
    if (cancel) await expectAsync(result).toBeRejectedWithError('cancel');
    else await result;
    expect(observed).toBeTrue();
    expect(old()).toBeNull();
    expect(workspace.getCanvas().isConnected).toBeTrue();
  }, 30000);

  async function draw(checkpoint: (block: Blockly.BlockSvg) => void) {
    workspace = Blockly.inject(host, {renderer: 'thrasos', sounds: false});
    const release = Blockly.renderManagement.beginWorkspaceRenderBatch(workspace);
    Blockly.serialization.workspaces.load(state(18, 1), workspace);
    const block = workspace.getBlockById('value-0-17')!;
    await releaseChunkedBlocklyRender(workspace, workspace.getAllBlocks(false), release, async () => {
      if (block.width) checkpoint(block);
    });
  }

  it('rechecks a field changed while yielded and lays out its parent again', async () => {
    let updated = false;
    await draw(block => {
      if (updated) return;
      updated = true;
      block.setFieldValue(1234567890, 'NUM');
    });
    expect(updated).toBeTrue();
    const after = geometry();
    loadBlocklyWorkspace(workspace, Blockly.serialization.workspaces.save(workspace));
    expect(geometry()).toEqual(after);
  });

  it('forwards an explicit render during a yield and still renders queued changes on release', async () => {
    let checked = false;
    await draw(block => {
      if (checked) return;
      checked = true;
      const width = block.width;
      block.setFieldValue(1234567890, 'NUM');
      block.renderEfficiently();
      expect(block.width).toBeGreaterThan(width);
      block.setFieldValue(17, 'NUM');
    });
    expect(checked).toBeTrue();
    const after = geometry();
    loadBlocklyWorkspace(workspace, Blockly.serialization.workspaces.save(workspace));
    expect(geometry()).toEqual(after);
  });

  it('retains an extension replacement and does not suppress a second queue request', async () => {
    const custom = jasmine.createSpy('custom draw').and.callFake(function(this: Blockly.BlockSvg) {
      Blockly.BlockSvg.prototype.renderEfficiently.call(this);
    });
    await draw(block => {
      if (block.renderEfficiently === custom) return;
      block.queueRender();
      block.renderEfficiently = custom;
    });
    expect(custom).toHaveBeenCalledTimes(1);
    expect(workspace.getBlockById('value-0-17')!.renderEfficiently).toBe(custom);
  });

  it('releases all pending geometry, restores instance methods and permits reload after cancellation', async () => {
    await expectAsync(draw(() => { throw new Error('cancel'); })).toBeRejectedWithError('cancel');
    await Blockly.renderManagement.finishQueuedRenders();
    expect(workspace.getCanvas().style.display).toBe('');
    for (const block of workspace.getAllBlocks(false)) {
      expect(block.width).toBeGreaterThan(0);
      expect(Object.hasOwn(block, 'queueRender')).toBeFalse();
      expect(Object.hasOwn(block, 'renderEfficiently')).toBeFalse();
    }
    await loadAbsWorkspaceInChunks(state(1, 1), workspace);
    expect(workspace.getAllBlocks(false).length).toBe(3);
  });
});
