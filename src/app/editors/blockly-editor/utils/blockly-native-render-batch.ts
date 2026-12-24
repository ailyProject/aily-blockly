import * as Blockly from 'blockly';
import type { BlocklyViewportRows } from './blockly-viewport-rows';
import { withNativeBlockCreation } from '../services/blockly-native-block-effects';

const nativeQueueRender = Blockly.BlockSvg.prototype.queueRender;
const nativeMoveBy = Blockly.BlockSvg.prototype.moveBy;

/** During deserialization Blockly positions each new block before attaching
 * children. Native moveBy sorts every workspace connection DB, even for a
 * single unrendered block at (0,0). Use the same translation and component
 * updates with ordinary per-connection indexing for that initial placement. */
function initialPlacement(block: Blockly.BlockSvg, restore: Array<() => void>, deferIndex: boolean): void {
  if (block.constructor !== Blockly.BlockSvg || block.moveBy !== nativeMoveBy || Object.hasOwn(block, 'moveBy')) return;
  const reset = () => {
    if (Object.getOwnPropertyDescriptor(block, 'moveBy')?.value === place) delete (block as any).moveBy;
  };
  function place(this: Blockly.BlockSvg, dx: number, dy: number, reason?: string[]) {
    reset();
    if (this !== block || dx !== 0 || dy !== 0 || reason || Blockly.Events.isEnabled() ||
        block.initialized || block.getParent() || block.getChildren(false).length ||
        block.translate !== Blockly.BlockSvg.prototype.translate ||
        block.updateComponentLocations !== Blockly.BlockSvg.prototype.updateComponentLocations) {
      return nativeMoveBy.call(this, dx, dy, reason);
    }
    // The native reader disables tracking just after loading the fields.
    // Avoid inserting and immediately removing connections at (0, 0).
    if (deferIndex && block.setConnectionTracking === Blockly.BlockSvg.prototype.setConnectionTracking) {
      block.setConnectionTracking(false);
    }
    const { x, y } = block.getRelativeToSurfaceXY();
    block.translate(x, y);
    block.updateComponentLocations(new Blockly.utils.Coordinate(x, y));
    block.workspace.resizeContents();
  }
  block.moveBy = place;
  restore.push(reset);
}

/** While constructing one subtree, connection/field callbacks need to dirty
 * each new block, not walk the already loaded ancestor chain for every field.
 * Queue that chain once after the fragment, before the workspace batch flushes.
 * Custom queueRender implementations and existing blocks keep their semantics. */
export function withNativeFragmentRenders<T>(workspace: Blockly.WorkspaceSvg, load: () => T, rows?: BlocklyViewportRows): T {
  const restore: Array<() => void> = [];
  const created = new Set<Blockly.BlockSvg>();
  try {
    return withNativeBlockCreation(workspace, () => load(), block => {
      if (!(block instanceof Blockly.BlockSvg) || block.queueRender !== nativeQueueRender) return;
      initialPlacement(block, restore, !!rows);
      rows?.intercept(block, restore);
      const descriptor = Object.getOwnPropertyDescriptor(block, 'queueRender');
      const original = block.queueRender;
      const queued = block.queueRender = function() {
        return this === block ? Blockly.renderManagement.queueRender(block, false) : original.call(this);
      };
      created.add(block);
      restore.push(() => {
        // A native extension may intentionally replace this instance's method.
        if (Object.getOwnPropertyDescriptor(block, 'queueRender')?.value !== queued) return;
        if (descriptor) Object.defineProperty(block, 'queueRender', descriptor);
        else delete (block as any).queueRender;
      });
    });
  } finally {
    for (const undo of restore.reverse()) undo();
    // Include the old parent of every fragment root. Never leave an existing
    // ancestor with stale geometry, including after a failed native callback.
    for (const block of created) {
      if (!block.isDisposed() && !created.has(block.getParent()!)) {
        Blockly.renderManagement.queueRender(block);
      }
    }
  }
}
