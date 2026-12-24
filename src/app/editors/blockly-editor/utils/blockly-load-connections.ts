import * as Blockly from 'blockly';

const tracking = Blockly.BlockSvg.prototype.setConnectionTracking;

/**
 * appendInternal starts a recursive connection-index walk on a timer for
 * every appended fragment. During an exclusive workspace load these walks
 * overlap and index thousands of connections at the origin. Hold only
 * those requests until the native layout has positioned the connections.
 */
export class BlocklyLoadConnections {
  private readonly pending = new Set<Blockly.BlockSvg>();
  private readonly installed = new Set<Blockly.BlockSvg>();
  private readonly defer: Blockly.BlockSvg['setConnectionTracking'];

  constructor() {
    const pending = this.pending;
    this.defer = function(this: Blockly.BlockSvg, enabled: boolean) {
      if (enabled) pending.add(this);
      else {
        pending.delete(this);
        tracking.call(this, false);
      }
    };
  }

  afterAppend(block: Blockly.Block) {
    if (!(block instanceof Blockly.BlockSvg) || block.constructor !== Blockly.BlockSvg ||
        block.setConnectionTracking !== tracking || Object.hasOwn(block, 'setConnectionTracking') ||
        !Object.isExtensible(block)) return;
    block.setConnectionTracking = this.defer;
    this.installed.add(block);
    // appendInternal already scheduled tracking for this root. Its timer
    // may run after the last fragment has drawn and the edit lease ends.
    // Register it now so finish() can index it even on a timer-free frame.
    this.pending.add(block);
  }

  finish() {
    for (const block of this.installed) {
      if (block.setConnectionTracking === this.defer) delete (block as any).setConnectionTracking;
    }
    // A fragment can have moved, been disposed, or become detached between
    // slices. Use the current graph. An intact native ancestor will already
    // cover the subtrees below it, except for inputs of collapsed blocks.
    for (const block of this.pending) {
      if (block.isDeadOrDying()) continue;
      let covered = false;
      let child = block;
      let parent = child.getParent();
      while (parent && parent.setConnectionTracking === tracking &&
          (!parent.isCollapsed() || parent.getNextBlock() === child)) {
        if (this.pending.has(parent)) { covered = true; break; }
        child = parent;
        parent = child.getParent();
      }
      if (!covered) block.setConnectionTracking(true);
    }
  }
}
