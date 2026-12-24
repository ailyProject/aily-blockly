import * as Blockly from 'blockly';
import { isBlocklyBlockActive } from '../services/blockly-block-activity';
import { AilyIcon, getBlockDefinition, withVisibleAilyIcon } from '../components/blockly/renderer/aily-icon/acon';
import { Renderer as AilyThrasos } from '../components/blockly/renderer/aily-thrasos/renderer';
import { BlocklyTextMeasurements, fixedImage, hasNativeTextMeasurement } from './blockly-text-measurement';

type Row = Blockly.BlockSvg;
const native = Blockly.BlockSvg.prototype;
const renderers = new Set<Function>([AilyThrasos, Blockly.thrasos.Renderer]);
const inputs = new Set<Function>([Blockly.inputs.ValueInput, Blockly.inputs.DummyInput,
  Blockly.inputs.EndRowInput, Blockly.inputs.StatementInput]);
const fields = [Blockly.FieldLabel, Blockly.FieldLabelSerializable, Blockly.FieldNumber,
  Blockly.FieldTextInput, Blockly.FieldVariable, Blockly.FieldDropdown, Blockly.FieldImage] as Function[];

// Only native text and fixed-size image fields have idempotent model initialization and
// draw without library callbacks. Custom views must run at load time.
function eligible(block: Row, attaching = false): boolean {
  return (attaching || !!block.getParent()) && !block.isCollapsed() &&
    !block.isInsertionMarker() && block.isEnabled() && !block.getIcons().length &&
    !(block.outputConnection && block.nextConnection) && block.addIcon === native.addIcon &&
    block.getIcons === native.getIcons && !Object.hasOwn(block, 'getIcons') &&
    block.inputList.every(input => inputs.has(input.constructor) && input.isVisible() &&
      !Object.hasOwn(input, 'init') &&
      input.init === Blockly.inputs.Input.prototype.init && input.initModel === Blockly.inputs.Input.prototype.initModel &&
      input.fieldRow.every(field => {
        const proto = field.constructor.prototype;
        // FieldVariable acquires its selected label only after loadState.
        // Recheck without this provision before accepting a layout sample.
        return (hasNativeTextMeasurement(field, attaching) || fixedImage(field)) && field.isVisible() && Object.isExtensible(field) &&
          field.init === proto.init && field.initModel === proto.initModel &&
          !Object.hasOwn(field, 'updateSize_') && !Object.hasOwn(field, 'shouldAddBorderRect_') &&
          !Object.hasOwn(field, 'dispose') && !Object.hasOwn(field, 'initView') && !Object.hasOwn(field, 'getFocusableElement') &&
          !Object.hasOwn(field, 'showEditor') && !Object.hasOwn(field, 'getSvgRoot') &&
          !Object.hasOwn(field, 'getSize') && !field.getSvgRoot();
      }));
}

function initialShadow(this: Row, shadow: boolean) {
  delete (this as any).setShadow;
  if (shadow || this.isShadow() || this.initialized) native.setShadow.call(this, shadow);
}

function initialParent(this: Row, parent: Row | null) {
  delete (this as any).setParent;
  const viewport = this.workspace.getViewportRenderer();
  if (!viewport || !parent || this.initialized || this.getParent() || this.isShadow() ||
      !this.isEnabled() || this.isCollapsed() || this.getIcons().length) {
    return native.setParent.call(this, parent);
  }
  Blockly.Block.prototype.setParent.call(this, parent);
  viewport.invalidate();
  if (this.updateDisabled === native.updateDisabled && !Object.hasOwn(this, 'updateDisabled') &&
      this.getInheritedDisabled === native.getInheritedDisabled && this.getSurroundParent === native.getSurroundParent &&
      !this.getChildren(false).length) this.updateDisabled = initialDisabled;
}

// RenderedConnection calls updateDisabled on both ends of each link. A
// just-created row starts visually enabled and has no child views yet.
// Coalesce only this paint (not isEnabled/getInheritedDisabled) until the
// native reader finishes the row. Actual disabled transitions stay eager.
function initialDisabled(this: Row) {
  if (this.initialized || !this.isEnabled() || !this.getParent()) {
    delete (this as any).updateDisabled;
    native.updateDisabled.call(this);
  }
}

function finishDisabled(block: Row) {
  if (block.updateDisabled !== initialDisabled) return;
  delete (block as any).updateDisabled;
  if (!block.isDeadOrDying() && !isBlocklyBlockActive(block)) native.updateDisabled.call(block);
}

function connections(block: Row) {
  return [block.previousConnection, block.nextConnection, block.outputConnection,
    ...block.inputList.map(input => input.connection as Blockly.RenderedConnection | null)];
}

// No IDs or user values are transferred. Actual text widths, classes and layout
// choices must match in one renderer/theme. A following statement changes
// the corner, but contributes no size to an ordinary statement row.
function rowKey(block: Row): string {
  return JSON.stringify([block.type, block.getStyleName(), block.RTL, block.isShadow(), block.hat,
    block.isEditable(), block.getInputsInline(), getBlockDefinition(block.type),
    block.getPreviousBlock()?.getNextBlock() === block, !!block.getNextBlock(),
    connections(block).map(conn => conn && [conn.type, conn.getCheck()]),
    block.inputList.map(input => [input.type, input.name, input.align, input.fieldRow.map(field =>
      [fields.indexOf(field.constructor), field.name, (field as any).class, field.isEnabled(),
        field.EDITABLE, field.getFlipRtl(), fixedImage(field) ? field.getSize() : undefined])])]);
}

function childrenKey(block: Row): string {
  return JSON.stringify(block.inputList.map(input => {
    const child = input.connection?.targetBlock() as Row | null;
    if (!child) return null;
    const size = child.getHeightWidth();
    return [size.width, size.height, child.childlessWidth, child.isShadow()];
  }));
}

interface Geometry {
  width: number;
  height: number;
  childlessWidth: number;
  offsets: Array<{x: number; y: number} | null>;
  path: string;
}

interface View {
  geometry: Geometry;
  prime: () => void;
}

const waiting = new WeakMap<Row, View & {cancel: () => void}>();

/** The overview only needs the shared outline, never the DOM of every row. */
export function blocklyOverviewPath(block: Row): string {
  return waiting.get(block)?.geometry.path ?? block.pathObject.svgPath.getAttribute('d') ?? '';
}

// initModel and initSvg share Blockly's initialized flag. The standard
// field model is idempotent, the UI (listeners, ARIA and fields) runs once.
function initView(block: Row) {
  block.initialized = false;
  native.initSvg.call(block);
}

// The viewport callback runs before insertion. Fill the native text-width
// cache from this row's measured sample so detached SVGs never supply CSS.
function materialize(block: Row, rerender = false) {
  const view = waiting.get(block);
  if (!view || block.isDeadOrDying()) return;
  waiting.delete(block);
  view.cancel();
  if (block.renderEfficiently === renderRow) delete (block as any).renderEfficiently;
  for (const input of block.inputList) for (const field of input.fieldRow) {
    for (const key of fieldAccess) if ((field as any)[key] === access[key]) delete (field as any)[key];
  }
  for (const conn of connections(block)) {
    if (conn?.getFocusableElement === focusConnection) delete (conn as any).getFocusableElement;
  }
  const queue = block.queueRender;
  const suppress = () => Promise.resolve();
  const local = !Object.hasOwn(block, 'queueRender') && queue === native.queueRender;
  Blockly.utils.dom.startTextWidthCache();
  try {
    if (!rerender) view.prime();
    else if (!block.getSvgRoot().isConnected) block.workspace.getCanvas().appendChild(block.getSvgRoot());
    const viewport = block.workspace.getViewportRenderer();
    if (viewport && !rerender) {
      const svg = block.getSvgRoot();
      const detached = !svg.parentNode;
      // Keep direct field access and export preparation off the live canvas.
      // The viewport will insert the root in the correct paint order.
      if (detached) document.createDocumentFragment().appendChild(svg);
      // A first paint reuses existing indexed geometry. initSvg normally
      // invalidates the entire workspace for each newly created block.
      const invalidate = viewport.invalidate;
      const descriptor = Object.getOwnPropertyDescriptor(viewport, 'invalidate');
      const skip = () => {};
      viewport.invalidate = skip;
      try { initView(block); }
      finally {
        if (detached && svg.parentNode instanceof DocumentFragment) svg.remove();
        if (viewport.invalidate === skip) {
          if (descriptor) Object.defineProperty(viewport, 'invalidate', descriptor);
          else delete (viewport as any).invalidate;
        }
      }
    } else initView(block);
    // The fixed-size icon is included in this very draw. Do not queue the
    // ancestor chain or defer its contents to a second viewport refresh.
    if (local) block.queueRender = suppress;
    withVisibleAilyIcon(block, () => {
      if (rerender) native.renderEfficiently.call(block);
      else block.workspace.getRenderer().render(block);
    });
    for (const icon of block.getIcons()) icon.onLocationChange(block.getRelativeToSurfaceXY());
  } finally {
    if (block.queueRender === suppress) delete (block as any).queueRender;
    Blockly.utils.dom.stopTextWidthCache();
  }
}

function renderRow(this: Row) {
  materialize(this, true);
}

function focusConnection(this: Blockly.RenderedConnection) {
  materialize(this.getSourceBlock());
  return Blockly.RenderedConnection.prototype.getFocusableElement.call(this);
}

// Keyboard navigation asks for the focus target BEFORE ensureElement.
// Explicit field access must also work while a row has never been visible.
const fieldAccess = ['getFocusableElement', 'getSize', 'getSvgRoot', 'showEditor', 'dispose'] as const;
const access = Object.fromEntries(fieldAccess.map(key => [key, function(this: Blockly.Field, ...args: unknown[]) {
  const block = this.getSourceBlock() as Row;
  if (block && !block.isDeadOrDying()) materialize(block);
  return this.constructor.prototype[key].apply(this, args);
}]));

function waitForViewport(block: Row, view: View) {
  const viewport = block.workspace.getViewportRenderer()!;
  waiting.set(block, {...view, cancel: viewport.deferView(block, () => materialize(block))});
  block.renderEfficiently = renderRow;
  for (const input of block.inputList) for (const field of input.fieldRow) Object.assign(field, access);
  for (const conn of connections(block)) {
    if (conn && Object.isExtensible(conn) && !Object.hasOwn(conn, 'getFocusableElement') &&
        conn.getFocusableElement === Blockly.RenderedConnection.prototype.getFocusableElement) {
      conn.getFocusableElement = focusConnection;
    }
  }
}

interface Group {
  key: string;
  sample: Row;
  layouts: Map<string, Geometry>;
  spacing?: Blockly.utils.Size[];
}

/** Thrasos's own geometry pass. Skip DOM placement and connection highlights,
 * but keep the exact outline for the minimap and the native connector offsets. */
class LayoutDrawer extends Blockly.blockRendering.Drawer {
  protected override layoutField_() {}
  outline() {
    this.drawOutline_();
    this.drawInternals_();
    this.recordSizeOnBlock_();
    return this.outlinePath_ + '\n' + this.inlinePath_;
  }
}

// The measured sample contributes actual border padding, arrows and height.
// Standard text field width varies only by Blockly's measured text width.
// Icons and image fields have fixed dimensions, independent of their content.
function measureLayout(block: Row, group: Group, widths: number[], measurements: BlocklyTextMeasurements) {
  if (!group.spacing) {
    const sample = group.sample;
    const measured = measurements.measureRow(sample, sample);
    if (!measured) return;
    measured.prime();
    group.spacing = sample.inputList.flatMap(input => input.fieldRow)
      .filter(field => !fixedImage(field)).map((field, index) => {
        const size = field.getSize();
        return new Blockly.utils.Size(size.width - measured.widths[index]!, size.height);
      });
  }
  const renderer = block.workspace.getRenderer();
  if (!(renderer instanceof Blockly.thrasos.Renderer)) return;
  const icon = renderer instanceof AilyThrasos && getBlockDefinition(block.type);
  const row = block.inputList.flatMap(input => input.fieldRow).filter(field => !fixedImage(field));
  if (row.length !== group.spacing.length || widths.length !== row.length) return;
  try {
    if (icon) {
      const measuredIcon = new AilyIcon(block, icon);
      block.getIcons = () => [measuredIcon];
    }
    row.forEach((field, index) => {
      const spacing = group.spacing![index];
      field.getSize = () => new Blockly.utils.Size(widths[index] + spacing.width, spacing.height);
    });
    const info = new Blockly.thrasos.RenderInfo(renderer, block);
    info.measure();
    return new LayoutDrawer(block, info).outline();
  } finally {
    if (icon) delete (block as any).getIcons;
    for (const field of row) delete (field as any).getSize;
  }
}

/** Owned by one sliced load. Only lightweight geometry and the CSS samples for
 * that one layout survive release, never the workspace-wide template table. */
export class BlocklyViewportRows {
  private readonly pending = new Set<Row>();
  private readonly groups = new Map<string, Group>();
  private readonly byBlock = new Map<Row, Group>();
  private readonly reused = new Map<Row, View>();

  private constructor(private readonly renderer: Blockly.blockRendering.Renderer) {}

  static create(workspace: Blockly.WorkspaceSvg) {
    const renderer = workspace.getRenderer();
    if (!workspace.getViewportRenderer() || !renderers.has(renderer.constructor) ||
        renderer.render !== renderer.constructor.prototype.render) return;
    return new BlocklyViewportRows(renderer);
  }

  supports(workspace: Blockly.WorkspaceSvg) {
    return workspace.getRenderer() === this.renderer && !!workspace.getViewportRenderer() &&
      this.renderer.render === this.renderer.constructor.prototype.render;
  }

  intercept(block: Row, restore: Array<() => void>) {
    if (block.constructor !== Blockly.BlockSvg || block.initSvg !== native.initSvg ||
        block.initModel !== native.initModel || Object.hasOwn(block, 'initSvg') || !Object.isExtensible(block)) return;
    // setShadow(false) and the first attachment both normally colour and
    // label a block before its fields are loaded. Native initSvg supplies the
    // final colour, ARIA roles and labels after all selectors have settled.
    if (!block.initialized && block.setParent === native.setParent && !Object.hasOwn(block, 'setParent') &&
        block.setShadow === native.setShadow && !Object.hasOwn(block, 'setShadow') &&
        !block.loadExtraState && !block.domToMutation &&
        block.inputList.every(input => input.fieldRow.every(field => field.applyColour === field.constructor.prototype.applyColour)) &&
        block.applyColour === native.applyColour && block.getAriaLabel === native.getAriaLabel &&
        block.getFocusableElement === native.getFocusableElement && !block.getParent() && !block.isShadow() &&
        !Blockly.Events.isEnabled() && eligible(block, true)) {
      block.setShadow = initialShadow;
      block.setParent = initialParent;
      restore.push(() => {
        if (block.setShadow === initialShadow) delete (block as any).setShadow;
        if (block.setParent === initialParent) delete (block as any).setParent;
        if (block.updateDisabled === initialDisabled) delete (block as any).updateDisabled;
      });
    }
    const pending = this.pending;
    const reset = () => { if (block.initSvg === init) delete (block as any).initSvg; };
    function init(this: Row) {
      reset();
      finishDisabled(block);
      if (block.setShadow === initialShadow) delete (block as any).setShadow;
      if (block.setParent === initialParent) delete (block as any).setParent;
      if (this !== block || this.initialized || !eligible(this)) return native.initSvg.call(this);
      this.initModel();
      pending.add(this);
    }
    block.initSvg = init;
    restore.push(reset);
  }

  prepare(block: Row) {
    if (!this.pending.has(block)) return;
    if (!eligible(block)) return this.restore(block);
    const key = rowKey(block);
    const group = this.groups.get(key);
    if (group) this.byBlock.set(block, group);
    else {
      const first = {key, sample: block, layouts: new Map()};
      this.groups.set(key, first);
      this.byBlock.set(block, first);
      this.restore(block);
    }
  }

  restore(block: Row) {
    this.reused.delete(block);
    if (this.pending.delete(block) && !block.isDeadOrDying()) initView(block);
  }

  restoreAll(retain?: (block: Row) => boolean) {
    let first: unknown;
    for (const block of this.pending) {
      if (retain?.(block) && this.reused.has(block)) continue;
      try { this.restore(block); } catch (error) { first ??= error; }
    }
    if (first) throw first;
  }

  manages(block: Row) { return this.byBlock.has(block); }

  missingFields(block: Row) { return this.pending.has(block); }

  draw(block: Row, measurements: BlocklyTextMeasurements, draw: () => void) {
    const group = this.byBlock.get(block);
    if (!group) return draw();
    // The loader yields between collecting CSS and laying out descendants.
    // Do not reuse an old template if a callback changed the input shape.
    const metrics = rowKey(block) === group.key && !group.sample.isDisposed() &&
      block.inputList.length === group.sample.inputList.length ?
      measurements.measureRow(block, group.sample) : undefined;
    if (!metrics) {
      this.restore(block);
      const svg = block.getSvgRoot();
      if (!svg.isConnected) block.workspace.getCanvas().appendChild(svg);
      return draw();
    }
    const key = metrics.widths.join(',') + ':' + childrenKey(block);
    const geometry = group.layouts.get(key);
    if (geometry && this.pending.has(block)) {
      block.width = geometry.width;
      block.height = geometry.height;
      block.childlessWidth = geometry.childlessWidth;
      connections(block).forEach((connection, index) => {
        const point = geometry.offsets[index];
        if (connection && point) connection.setOffsetInBlock(point.x, point.y);
      });
      this.reused.set(block, {geometry, prime: metrics.prime});
      return;
    }
    let path = this.pending.has(block) ? measureLayout(block, group, metrics.widths, measurements) : undefined;
    if (path === undefined) {
      this.restore(block);
      metrics.prime();
      draw();
      path = block.pathObject.svgPath.getAttribute('d') || '';
    }
    const layout = {
      width: block.width, height: block.height, childlessWidth: block.childlessWidth,
      offsets: connections(block).map(conn => conn && {...conn.getOffsetInBlock()}),
      path,
    };
    group.layouts.set(key, layout);
    if (this.pending.has(block)) this.reused.set(block, {geometry: layout, prime: metrics.prime});
  }

  commit(block: Row) {
    const view = this.reused.get(block);
    if (view && this.pending.delete(block)) waitForViewport(block, view);
  }

  release(workspace: Blockly.WorkspaceSvg, release: () => void) {
    const viewport = workspace.getViewportRenderer();
    if (!viewport || !this.reused.size) return release();
    const descriptor = Object.getOwnPropertyDescriptor(viewport, 'beforeMeasure');
    const before = viewport.beforeMeasure;
    const reuse = (block: Row) => { if (!this.reused.has(block)) before.call(viewport, block); };
    viewport.beforeMeasure = reuse;
    try { release(); }
    finally {
      if (viewport.beforeMeasure === reuse) {
        if (descriptor) Object.defineProperty(viewport, 'beforeMeasure', descriptor);
        else delete (viewport as any).beforeMeasure;
      }
    }
  }
}
