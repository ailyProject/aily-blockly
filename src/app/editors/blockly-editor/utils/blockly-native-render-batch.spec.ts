import * as Blockly from 'blockly';
import { BlocklyLoadConnections } from './blockly-load-connections';
import { withNativeFragmentRenders } from './blockly-native-render-batch';

describe('native fragment ancestor rendering', () => {
  let host: HTMLDivElement, workspace: Blockly.WorkspaceSvg;
  beforeEach(() => {
    host = document.createElement('div'); document.body.append(host);
    workspace = Blockly.inject(host, { sounds: false });
    Blockly.Blocks['fragment_parent'] = { init() { this.appendValueInput('VALUE'); this.setOutput(true); } };
    Blockly.Blocks['fragment_value'] = { init() {
      this.appendDummyInput().appendField(new Blockly.FieldTextInput('wide value'), 'TEXT'); this.setOutput(true);
    } };
  });
  afterEach(() => {
    workspace.dispose(); host.remove(); delete Blockly.Blocks['fragment_parent']; delete Blockly.Blocks['fragment_value'];
  });

  it('coalesces deferred tracking at final coordinates and preserves reconnection after a move', () => {
    const root = workspace.newBlock('fragment_parent');
    const leaf = workspace.newBlock('fragment_value');
    const input = root.getInput('VALUE')!.connection as Blockly.RenderedConnection;
    const output = leaf.outputConnection!;
    root.initSvg(); leaf.initSvg();
    input.connect(output);
    Blockly.renderManagement.triggerQueuedRenders(workspace);
    root.setConnectionTracking(false);
    const batch = new BlocklyLoadConnections();
    batch.afterAppend(root);
    batch.afterAppend(leaf);
    root.setConnectionTracking(true);
    leaf.setConnectionTracking(true);
    root.moveBy(50, 75);
    expect(input.neighbours(3)).not.toContain(output);
    batch.finish();
    expect(input.neighbours(3)).toContain(output);
    expect(output.neighbours(3)).toContain(input);
    expect(Object.hasOwn(leaf, 'setConnectionTracking')).toBeFalse();
    expect(Object.hasOwn(root, 'setConnectionTracking')).toBeFalse();
    input.disconnect();
    leaf.moveBy(70, 80);
    expect(input.neighbours(3)).not.toContain(output);
    expect(input.connect(output)).toBeTrue();
    expect(leaf.getParent()).toBe(root);
  });

  it('indexes the last fragment before the native append timer can run', () => {
    const batch = new BlocklyLoadConnections();
    const root = Blockly.serialization.blocks.appendInternal({
      type: 'fragment_parent', inputs: { VALUE: { block: { type: 'fragment_value' } } },
    }, workspace) as Blockly.BlockSvg;
    batch.afterAppend(root);
    Blockly.renderManagement.triggerQueuedRenders(workspace);
    const input = root.getInput('VALUE')!.connection as Blockly.RenderedConnection;
    const output = input.targetBlock()!.outputConnection!;
    expect(input.neighbours(3)).not.toContain(output);
    batch.finish();
    expect(input.neighbours(3)).toContain(output);
    expect(Object.hasOwn(root, 'setConnectionTracking')).toBeFalse();
  });

  it('retains an extension installed after a pending tracking request, including cancellation and disposal', () => {
    const batch = new BlocklyLoadConnections();
    const removed = workspace.newBlock('fragment_value');
    const retained = workspace.newBlock('fragment_value');
    const cancelled = workspace.newBlock('fragment_value');
    for (const block of [removed, retained, cancelled]) {
      batch.afterAppend(block); block.setConnectionTracking(true);
    }
    removed.dispose(false); cancelled.setConnectionTracking(false);
    const active = jasmine.createSpy('enable');
    const inactive = jasmine.createSpy('cancelled');
    retained.setConnectionTracking = active;
    cancelled.setConnectionTracking = inactive;
    batch.finish();
    expect(retained.setConnectionTracking).toBe(active);
    expect(active).toHaveBeenCalledOnceWith(true);
    expect(inactive).not.toHaveBeenCalled();
  });

  it('positions initial zero-offset children without sorting every connection database per block', () => {
    const sorts = workspace.connectionDBList.filter(Boolean).map(db => spyOn(db, 'endBulkUpdates').and.callThrough());
    const release = Blockly.renderManagement.beginWorkspaceRenderBatch(workspace);
    Blockly.Events.disable();
    try {
      withNativeFragmentRenders(workspace, () => Blockly.serialization.blocks.appendInternal({
        type: 'fragment_parent', id: 'root', x: 35, y: 40,
        inputs: { VALUE: { block: { type: 'fragment_value', id: 'leaf' } } },
      }, workspace));
      for (const sort of sorts) expect(sort.calls.count()).toBe(1);
    } finally { Blockly.Events.enable(); release(); }
    const root = workspace.getBlockById('root')!, leaf = workspace.getBlockById('leaf')!;
    expect(root.getRelativeToSurfaceXY()).toEqual(jasmine.objectContaining({ x: 35, y: 40 }));
    expect(leaf.getParent()).toBe(root);
    expect(Object.hasOwn(leaf, 'moveBy')).toBeFalse();
    const before = leaf.outputConnection!.y;
    root.moveBy(0, 20);
    expect(leaf.outputConnection!.y).toBe(before + 20);
  });

  it('updates an existing ancestor and restores normal rendering after attaching a fragment', () => {
    const parent = workspace.newBlock('fragment_parent'); parent.initSvg(); parent.render();
    const width = parent.width;
    const release = Blockly.renderManagement.beginWorkspaceRenderBatch(workspace);
    try {
      withNativeFragmentRenders(workspace, () => Blockly.serialization.blocks.appendInternal({
        type: 'fragment_value', id: 'value', fields: { TEXT: 'a much wider value than the empty parent' },
      }, workspace, { parentConnection: parent.getInput('VALUE')!.connection! }));
    } finally { release(); }
    const child = workspace.getBlockById('value')!;
    expect(child.getParent()).toBe(parent);
    expect(parent.width).toBeGreaterThan(width);
    expect(child.queueRender).toBe(Blockly.BlockSvg.prototype.queueRender);
    expect(Object.hasOwn(child, 'queueRender')).toBeFalse();
    const expandedWidth = parent.width;
    child.setFieldValue('short', 'TEXT'); Blockly.renderManagement.triggerQueuedRenders(workspace);
    expect(parent.width).toBeLessThan(expandedWidth);
  });

  it('preserves a custom renderer and restores created instances after an exception', () => {
    const custom = jasmine.createSpy('custom').and.resolveTo();
    Blockly.Blocks['fragment_value'].init = function() { this.queueRender = custom; };
    let block: Blockly.BlockSvg;
    expect(() => withNativeFragmentRenders(workspace, () => {
      block = workspace.newBlock('fragment_parent');
      const extension = workspace.newBlock('fragment_value');
      expect(extension.queueRender).toBe(custom);
      throw new Error('native failed');
    })).toThrowError('native failed');
    expect(block!.queueRender).toBe(Blockly.BlockSvg.prototype.queueRender);
    expect(Object.hasOwn(block!, 'queueRender')).toBeFalse();
  });

  it('retains a method installed by a native field callback during loading', () => {
    const custom = jasmine.createSpy('extension render').and.resolveTo();
    const block = withNativeFragmentRenders(workspace, () => {
      const value = workspace.newBlock('fragment_parent');
      value.queueRender = custom;
      return value;
    });
    expect(block.queueRender).toBe(custom);
  });
});
