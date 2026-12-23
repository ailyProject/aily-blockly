import * as Blockly from 'blockly';
import 'blockly/blocks';
import { releaseChunkedBlocklyRender } from './blockly-chunk-render';
import { loadAbsWorkspaceInChunks, withPreviousAbsViewport } from '../../../integrations/blockly/abs/abs-chunk-loader';
import { loadBlocklyWorkspace } from './blockly-performance';
import { primeBlocklyTextWidths } from './blockly-text-measurement';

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
