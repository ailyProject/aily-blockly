import * as Blockly from 'blockly';
import { AilyIcon, getBlockDefinition } from '../components/blockly/renderer/aily-icon/acon';
import { Renderer as AilyThrasos } from '../components/blockly/renderer/aily-thrasos/renderer';
import { Renderer as AilyZelos } from '../components/blockly/renderer/aily-zelos/renderer';
import type { BlocklyViewportRows } from './blockly-viewport-rows';
import { BlocklyTextMeasurements, fixedImage, hasNativeTextMeasurement } from './blockly-text-measurement';

const renderers = new Set<Function>([Blockly.thrasos.Renderer, Blockly.zelos.Renderer, AilyThrasos, AilyZelos]);
const native = Blockly.BlockSvg.prototype;
const queue = native.queueRender;
const render = native.renderEfficiently;
const sliceSize = 64;

interface Drawn {
  layout: unknown[];
  changed: boolean;
  reused: boolean;
}

/** Every row contributing to the size of an input must have a known
 * layout, including the entire following chain of a statement input. */
function inputsReady(block: Blockly.BlockSvg, ready: (child: Blockly.BlockSvg) => boolean) {
  for (const input of block.inputList) {
    let child = input.connection?.targetBlock() as Blockly.BlockSvg | null;
    while (child) {
      if (!ready(child)) return false;
      child = child.getNextBlock();
    }
  }
  return true;
}

function canDraw(block: Blockly.BlockSvg, rows?: BlocklyViewportRows): boolean {
  if (block.constructor !== Blockly.BlockSvg || !block.initialized || block.isDisposed() ||
      !Object.isExtensible(block) || (block.statementInputCount && !rows?.manages(block)) || (block.outputConnection && block.nextConnection) ||
      block.renderEfficiently !== render || block.queueRender !== queue ||
      Object.hasOwn(block, 'queueRender') || Object.hasOwn(block, 'renderEfficiently') ||
      block.tightenChildrenEfficiently !== native.tightenChildrenEfficiently ||
      block.getInputsInline !== native.getInputsInline || block.getHeightWidth !== native.getHeightWidth ||
      block.addIcon !== native.addIcon || block.isCollapsed() || !block.isEnabled() ||
      block.getIcons().some(icon => icon.constructor !== AilyIcon)) return false;
  return block.inputList.every(input => input.isVisible() &&
    input.fieldRow.every(field => (hasNativeTextMeasurement(field) || (rows && fixedImage(field))) && field.isVisible()));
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
  placeholder?: Comment,
  rows?: BlocklyViewportRows,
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
  // In a virtualized workspace each child SVG starts as a direct canvas
  // child. Leave roots, CSS samples and custom elements in their real DOM.
  // Only pre-draw standard rows whose field widths are known. Blockly's
  // beforeMeasure and viewport refresh own subsequent attachment and order.
  const staged = document.createDocumentFragment();
  const mount = () => placeholder?.replaceWith(canvas);
  const supported = renderers.has(renderer.constructor) && renderer.render === renderer.constructor.prototype.render;
  const stillCurrent = () => workspace.getRenderer() === renderer && workspace.getViewportRenderer() === viewport &&
    workspace.getTheme() === theme && renderer.render === renderer.constructor.prototype.render;
  const staging = supported && viewport && placeholder ? {
    mount,
    defer(block: Blockly.BlockSvg) {
      const svg = block.getSvgRoot();
      if ((svg.parentNode === canvas || (!svg.parentNode && rows?.missingFields(block))) &&
          block.getParent() && canDraw(block, rows)) staged.appendChild(svg);
    },
  } : undefined;
  let complete = false;
  let changed = false;
  // Blockly translates the entire canvas on resize, even when its contents
  // are hidden. Pan does not change row geometry in workspace coordinates.
  // Keep the native fallback for zoom, block transforms and all other writes.
  const scale = workspace.scale;
  const canvasTransform = () => canvas.getAttribute('transform')?.replace(/^translate\([^)]+\)\s*/, '');
  const initialTransform = canvasTransform();
  const invalidated = (records: MutationRecord[]) => {
    if (workspace.scale !== scale || records.some(record =>
        record.type !== 'attributes' || record.target !== canvas ||
        record.attributeName !== 'transform' || canvasTransform() !== initialTransform)) changed = true;
  };
  const observer = new MutationObserver(invalidated);

  // Aily renderers add fixed-size icons on first draw. The full tree is
  // already queued by the loader, including all ancestors of this row.
  function queueRow(this: Blockly.BlockSvg) {
    return Blockly.renderManagement.queueRender(this, false);
  }

  function watchQueue(this: Blockly.BlockSvg) {
    const entry = drawn.get(this);
    if (entry) entry.changed = true;
    return queue.call(this);
  }

  function redraw(block: Blockly.BlockSvg) {
    const svg = block.getSvgRoot();
    if (svg.parentNode === staged) canvas.appendChild(svg);
    rows?.restore(block);
    render.call(block);
  }

  function useDrawing(this: Blockly.BlockSvg) {
    const entry = drawn.get(this);
    // Install this forwarding method in the same slice as its SVG drawing.
    // Only the final synchronous release may consume it. Calls from a library
    // between slices and all cancellation paths retain full native rendering.
    if (!complete) {
      if (entry) entry.changed = true;
      return redraw(this);
    }
    if (this.renderEfficiently === useDrawing) delete (this as any).renderEfficiently;
    if (this.queueRender === watchQueue) delete (this as any).queueRender;
    else if (entry) entry.changed = true;
    if (!entry || entry.changed || !canDraw(this, rows) || !sameLayout(this, entry.layout) ||
        !inputsReady(this, child => !!drawn.get(child)?.reused)) {
      return redraw(this);
    }
    // Even a pre-drawn row needs final offsets, including the following
    // statement, which may itself have been drawn by a custom renderer.
    this.tightenChildrenEfficiently();
    entry.reused = true;
    rows?.commit(this);
  }

  try {
    // Keep real CSS inheritance while avoiding a layout of the entire SVG at
    // every paint. Custom fields run only after the canvas is visible again.
    canvas.style.setProperty('display', 'none', 'important');
    if (rows && (!staging || !rows.supports(workspace))) {
      rows.restoreAll();
      rows = undefined;
    }
    if (!staging) mount();
    if (rows) {
      for (let i = 0; i < blocks.length; i++) {
        rows.prepare(blocks[i]);
        if ((i + 1) % sliceSize === 0) await checkpoint();
      }
    }
    for (const _ of measurements.collect(blocks, staging)) await checkpoint();
    if (supported) {
      if (!stillCurrent()) return;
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
            if (!canDraw(block, rows) || (!block.getSvgRoot().isConnected &&
                (block.getSvgRoot().parentNode !== staged || (!rows?.missingFields(block) && !measurements.covers(block)))) ||
                !inputsReady(block, child => drawn.has(child))) {
              const svg = block.getSvgRoot();
              if (svg.parentNode === staged) canvas.appendChild(svg);
              rows?.restore(block);
              remaining.push(block);
              continue;
            }
            block.queueRender = queueRow;
            try {
              if (rows) rows.draw(block, measurements, () => renderer.render(block));
              else renderer.render(block);
            }
            finally { if (block.queueRender === queueRow) delete (block as any).queueRender; }
            if (!canDraw(block, rows)) continue;
            drawn.set(block, { layout: layout(block), changed: false, reused: false });
            block.queueRender = watchQueue;
            block.renderEfficiently = useDrawing;
          }
        } finally { Blockly.utils.dom.stopTextWidthCache(); }
        // Listen between slices only. Never allocate mutation records for
        // thousands of SVG writes made by the renderer itself.
        const observe = { subtree: true, attributes: true, childList: true, characterData: true };
        observer.observe(canvas, observe);
        observer.observe(staged, observe);
        // The native geometry, collision and viewport pass is indivisible.
        // Always start it in a fresh task, not at the end of a full slice.
        if (end <= sliceSize) await new Promise<void>(resolve => setTimeout(resolve, 0));
        await checkpoint();
        invalidated(observer.takeRecords());
        observer.disconnect();
        if (changed || !stillCurrent()) return;
      }
    }
    complete = true;
  } finally {
    observer.disconnect();
    if (!complete) canvas.appendChild(staged);
    mount();
    canvas.style.setProperty('display', display, priority);
    Blockly.utils.dom.startTextWidthCache();
    try {
      try {
        rows?.restoreAll(complete ? block => block.renderEfficiently === useDrawing : undefined);
        if (complete) {
          if (!drawn.size) measurements.prime();
          else for (const block of remaining) measurements.prime(block);
        }
      } finally {
        if (complete && rows) rows.release(workspace, release);
        else release();
      }
    } finally {
      staged.replaceChildren();
      for (const block of drawn.keys()) {
        if (block.queueRender === watchQueue) delete (block as any).queueRender;
        if (block.renderEfficiently === useDrawing) delete (block as any).renderEfficiently;
      }
      Blockly.utils.dom.stopTextWidthCache();
    }
  }
}
