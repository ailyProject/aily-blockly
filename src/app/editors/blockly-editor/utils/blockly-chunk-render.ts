import * as Blockly from 'blockly';
import { AilyIcon, getBlockDefinition } from '../components/blockly/renderer/aily-icon/acon';
import { Renderer as AilyThrasos } from '../components/blockly/renderer/aily-thrasos/renderer';
import { Renderer as AilyZelos } from '../components/blockly/renderer/aily-zelos/renderer';
import { BlocklyTextMeasurements, hasNativeTextMeasurement } from './blockly-text-measurement';

const renderers = new Set<Function>([Blockly.thrasos.Renderer, Blockly.zelos.Renderer, AilyThrasos, AilyZelos]);
const native = Blockly.BlockSvg.prototype;
const queue = native.queueRender;
const render = native.renderEfficiently;
const sliceSize = 32;

interface Drawn {
  layout: unknown[];
  changed: boolean;
  reused: boolean;
}

/** Only ordinary value inputs and statement rows. A statement container also
 * measures the whole stack below an input; let Blockly do that on release.
 * In these renderers a next connection contributes to width only if the
 * block ALSO has an output. Connections are always tightened on release. */
function canDraw(block: Blockly.BlockSvg): boolean {
  if (block.constructor !== Blockly.BlockSvg || !block.initialized || block.isDisposed() ||
      !Object.isExtensible(block) || block.statementInputCount || (block.outputConnection && block.nextConnection) ||
      block.renderEfficiently !== render || block.queueRender !== queue ||
      Object.hasOwn(block, 'queueRender') || Object.hasOwn(block, 'renderEfficiently') ||
      block.tightenChildrenEfficiently !== native.tightenChildrenEfficiently ||
      block.getInputsInline !== native.getInputsInline || block.getHeightWidth !== native.getHeightWidth ||
      block.addIcon !== native.addIcon || block.isCollapsed() || !block.isEnabled() ||
      block.getIcons().some(icon => icon.constructor !== AilyIcon)) return false;
  return block.inputList.every(input => input.isVisible() &&
    input.fieldRow.every(field => hasNativeTextMeasurement(field) && field.isVisible()));
}

/** A synchronous check independent of Blockly events (disabled during load).
 * Guard against replacing an input/field or reconnecting without queueRender. */
function layout(block: Blockly.BlockSvg): unknown[] {
  const values: unknown[] = [
    block.getParent(), block.width, block.height, block.RTL, block.type, block.isShadow(),
    block.getInputsInline(), block.outputConnection, block.previousConnection, block.nextConnection,
    block.nextConnection?.targetConnection, block.getStyleName(), JSON.stringify(getBlockDefinition(block.type)),
  ];
  for (const icon of block.getIcons()) {
    const size = icon.getSize();
    values.push(icon, size.width, size.height);
  }
  for (const input of block.inputList) {
    values.push(input, input.align, input.connection, input.connection?.targetConnection);
    for (const field of input.fieldRow) {
      values.push(field, field.getValue(), (field as any).getDisplayText_(), (field as any).isDirty_);
    }
  }
  return values;
}

function sameLayout(block: Blockly.BlockSvg, previous: unknown[]): boolean {
  const values = layout(block);
  return previous.length === values.length && values.every((value, index) => Object.is(value, previous[index]));
}

/** Finish an exclusive, suspended native ABS load. The native queue stays
 * intact: it still owns every connection, translation, event and promise,
 * including when a yield is cancelled, a library changes a block, or a
 * custom renderer is installed. No prototype or global is patched. */
export async function releaseChunkedBlocklyRender(
  workspace: Blockly.WorkspaceSvg,
  blocks: Blockly.BlockSvg[],
  release: () => void,
  checkpoint: () => Promise<void>,
): Promise<void> {
  const canvas = workspace.getCanvas();
  const display = canvas.style.getPropertyValue('display');
  const priority = canvas.style.getPropertyPriority('display');
  const renderer = workspace.getRenderer();
  const viewport = workspace.getViewportRenderer();
  const theme = workspace.getTheme();
  const measurements = new BlocklyTextMeasurements();
  const drawn = new Map<Blockly.BlockSvg, Drawn>();
  const remaining: Blockly.BlockSvg[] = [];
  let complete = false;
  let changed = false;
  const invalidated = () => { changed = true; };
  const observer = new MutationObserver(invalidated);

  function watchQueue(this: Blockly.BlockSvg) {
    const entry = drawn.get(this);
    if (entry) entry.changed = true;
    return queue.call(this);
  }

  function useDrawing(this: Blockly.BlockSvg) {
    const entry = drawn.get(this);
    // Install this forwarding method in the same slice as its SVG drawing.
    // Only the final synchronous release may consume it. Calls from a library
    // between slices and all cancellation paths retain full native rendering.
    if (!complete) {
      if (entry) entry.changed = true;
      return render.call(this);
    }
    if (this.renderEfficiently === useDrawing) delete (this as any).renderEfficiently;
    if (this.queueRender === watchQueue) delete (this as any).queueRender;
    else if (entry) entry.changed = true;
    if (!entry || entry.changed || !canDraw(this) || !sameLayout(this, entry.layout) ||
        !this.inputList.every(input => {
          const child = input.connection?.targetBlock();
          return !child || drawn.get(child as Blockly.BlockSvg)?.reused;
        })) {
      return render.call(this);
    }
    // Even a pre-drawn row needs final offsets, including the following
    // statement, which may itself have been drawn by a custom renderer.
    this.tightenChildrenEfficiently();
    entry.reused = true;
  }

  try {
    // Keep real CSS inheritance while avoiding a layout of the entire SVG at
    // every paint. Custom fields run only after the canvas is visible again.
    canvas.style.setProperty('display', 'none', 'important');
    for (const _ of measurements.collect(blocks)) await checkpoint();
    if (renderers.has(renderer.constructor) && renderer.render === renderer.constructor.prototype.render) {
      // getAllBlocks(false) is breadth-first in the bundled Blockly. Reverse
      // order pre-draws value inputs first. Always require the actual inputs.
      for (let end = blocks.length; end > 0; end -= sliceSize) {
        Blockly.utils.dom.startTextWidthCache();
        try {
          // Setting the measurement canvas font after an SVG write can force
          // style resolution over the entire workspace. Prime the whole slice
          // before its first drawing, within the same synchronous Blockly cache.
          const start = Math.max(0, end - sliceSize);
          for (let i = end - 1; i >= start; i--) measurements.prime(blocks[i]);
          for (let i = end - 1; i >= start; i--) {
            const block = blocks[i];
            if (!canDraw(block) || !block.getSvgRoot().isConnected ||
                !block.inputList.every(input => {
                  const child = input.connection?.targetBlock();
                  return !child || drawn.has(child as Blockly.BlockSvg);
                })) {
              remaining.push(block);
              continue;
            }
            renderer.render(block);
            if (!canDraw(block)) continue;
            drawn.set(block, { layout: layout(block), changed: false, reused: false });
            block.queueRender = watchQueue;
            block.renderEfficiently = useDrawing;
          }
        } finally { Blockly.utils.dom.stopTextWidthCache(); }
        // Listen between slices only. Never allocate mutation records for
        // thousands of SVG writes made by the renderer itself.
        observer.observe(canvas, { subtree: true, attributes: true, childList: true, characterData: true });
        // The native geometry, collision and viewport pass is indivisible.
        // Always start it in a fresh task, not at the end of a full slice.
        if (end <= sliceSize) await new Promise<void>(resolve => setTimeout(resolve, 0));
        await checkpoint();
        if (observer.takeRecords().length) changed = true;
        observer.disconnect();
        if (changed || workspace.getRenderer() !== renderer || workspace.getViewportRenderer() !== viewport ||
            workspace.getTheme() !== theme || renderer.render !== renderer.constructor.prototype.render) return;
      }
    }
    complete = true;
  } finally {
    observer.disconnect();
    canvas.style.setProperty('display', display, priority);
    Blockly.utils.dom.startTextWidthCache();
    try {
      try {
        if (complete) {
          if (!drawn.size) measurements.prime();
          else for (const block of remaining) measurements.prime(block);
        }
      } finally { release(); }
    } finally {
      for (const block of drawn.keys()) {
        if (block.queueRender === watchQueue) delete (block as any).queueRender;
        if (block.renderEfficiently === useDrawing) delete (block as any).renderEfficiently;
      }
      Blockly.utils.dom.stopTextWidthCache();
    }
  }
}
