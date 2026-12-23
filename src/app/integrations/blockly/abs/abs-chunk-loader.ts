import * as Blockly from 'blockly';
import { createBrowserFrameBudget } from '@shared/public-api';
import { withNativeStateLoading } from '../../../editors/blockly-editor/services/blockly-native-state-loading';
import { releaseChunkedBlocklyRender } from '../../../editors/blockly-editor/utils/blockly-chunk-render';
import { BlocklyLoadConnections } from '../../../editors/blockly-editor/utils/blockly-load-connections';
import { BlocklyViewportRows } from '../../../editors/blockly-editor/utils/blockly-viewport-rows';
import { withNativeFragmentRenders } from '../../../editors/blockly-editor/utils/blockly-native-render-batch';

type BlockState = Blockly.serialization.blocks.State;

interface PendingFragment {
  state: BlockState;
  parent?: { id: string; input?: string };
}

const BLOCKS_PER_BATCH = 64;
const BLOCKS_PER_FRAGMENT = 32;
const FIRST_PAINT_BLOCK_LIMIT = 6 * BLOCKS_PER_BATCH;
const FIRST_PAINT_ROOT_LIMIT = 16;

/** Only split at a complete root boundary, in native deserialization order.
 * Bound the lookahead even for a project consisting of one very long stack. */
function firstVisiblePrefix(roots: BlockState[], workspace: Blockly.WorkspaceSvg): number {
  if (roots.length < 2) return 0;
  const view = workspace.getMetricsManager().getViewMetrics(true);
  if (!view.width || !view.height) return 0;
  let count = 0, end = 0;
  for (let i = 0; i < Math.min(roots.length - 1, FIRST_PAINT_ROOT_LIMIT); i++) {
    const root = roots[i];
    const pending = [root];
    while (pending.length) {
      if (++count > FIRST_PAINT_BLOCK_LIMIT) return end;
      const block = pending.pop()!;
      for (const slot of Object.values(block.inputs ?? {})) {
        const child = slot.block ?? slot.shadow;
        if (child) pending.push(child);
      }
      const next = block.next?.block ?? block.next?.shadow;
      if (next) pending.push(next);
    }
    const x = root.x ?? 0, y = root.y ?? 0;
    if (x >= view.left && x < view.left + view.width && y >= view.top && y < view.top + view.height) end = i + 1;
  }
  return end;
}

/** The viewport mounts visible descendants under their root SVG. Move those
 * SVGs intact while the regular canvas is detached for the remaining stacks.
 * Restore their original paint order before the final viewport refresh. */
function holdOpeningRoots(canvas: SVGGElement, roots: readonly Blockly.BlockSvg[]): () => void {
  const layer = canvas.cloneNode(false) as SVGGElement;
  layer.removeAttribute('id');
  layer.setAttribute('data-blockly-opening-roots', '');
  const restore = () => {
    const anchor = canvas.firstChild;
    try {
      for (const svg of Array.from(layer.children)) canvas.insertBefore(svg, anchor);
    } finally { layer.remove(); }
  };
  try {
    canvas.before(layer);
    for (const root of roots) {
      const svg = root.getSvgRoot();
      if (svg.parentNode === canvas) layer.append(svg);
    }
    return restore;
  } catch (error) { restore(); throw error; }
}

/** Cut only real connections; fields, mutators and fallback shadow trees stay intact. */
function takeFragment(source: BlockState, budget: number): {
  state: BlockState;
  deferred: PendingFragment[];
  blockCount: number;
} {
  const deferred: PendingFragment[] = [];
  let blockCount = 0;

  const visit = (block: BlockState): BlockState => {
    blockCount++;
    const state: BlockState = { ...block, id: block.id || Blockly.utils.idGenerator.genUid() };

    const connection = (
      slot: Blockly.serialization.blocks.ConnectionState,
      input?: string,
    ): Blockly.serialization.blocks.ConnectionState => {
      if (!slot.block) return slot;
      if (blockCount < budget) return { ...slot, block: visit(slot.block) };

      deferred.push({ state: slot.block, parent: { id: state.id!, input } });
      const { block: _block, ...remaining } = slot;
      return remaining;
    };

    if (block.inputs) {
      state.inputs = Object.fromEntries(
        Object.entries(block.inputs).map(([name, slot]) => [name, connection(slot, name)]),
      );
    }
    if (block.next) state.next = connection(block.next);
    return state;
  };

  const state = visit(source);
  return { state, deferred, blockCount };
}

/** Hold just the already mounted part of the last complete page on screen.
 * Never duplicate a non-virtualized graph, expose two sets of Blockly IDs,
 * or keep another project's view around on open, restore or page switch. */
export async function withPreviousAbsViewport<T>(workspace: Blockly.WorkspaceSvg, load: () => Promise<T>): Promise<T> {
  const canvas = workspace.getCanvas();
  const mounted = workspace.getViewportRenderer()?.getStats().mounted;
  if (!mounted || mounted > 1024 || !canvas.isConnected) return load();
  const still = canvas.cloneNode(true) as SVGGElement;
  still.removeAttribute('id');
  still.classList.remove('blocklyBlockCanvas');
  still.setAttribute('aria-hidden', 'true');
  still.setAttribute('inert', '');
  still.setAttribute('data-abs-previous-viewport', '');
  still.style.pointerEvents = 'none';
  for (const child of Array.from(still.querySelectorAll('foreignObject,script,animate,set'))) child.remove();
  for (const child of Array.from(still.querySelectorAll('[id],[data-id],[tabindex]'))) {
    child.removeAttribute('id');
    child.removeAttribute('data-id');
    child.removeAttribute('tabindex');
  }
  canvas.after(still);
  try { return await load(); }
  finally { still.remove(); }
}

export async function loadAbsWorkspaceInChunks(
  abi: Record<string, any>,
  workspace: Blockly.WorkspaceSvg,
  onProgress?: (blocks: number, batches: number) => void,
  assertCurrent: () => void = () => undefined,
  fieldOrder?: (block: Blockly.Block) => readonly string[] | undefined,
  withFragment: <T>(load: () => T) => T = load => load(),
  lazyViews = false,
  singleField?: (type: string) => void,
  onFirstPaint?: (roots: readonly Blockly.BlockSvg[]) => void,
): Promise<{ blockCount: number; batchCount: number }> {
  // appendInternal is exported by the bundled Blockly runtime. It preserves
  // parent-before-field loading and queues rendering instead of forcing it.
  if (typeof Blockly.serialization.blocks.appendInternal !== 'function') {
    throw new Error('当前 Blockly 运行时不支持 ABS 切片装载。');
  }

  assertCurrent();
  const replacingLargePage = workspace.rendered && workspace.getAllBlocks(false).length >= 1000;
  if (replacingLargePage) {
    // Keep the native serializers' clear/load ordering atomic. Do not combine
    // recursive disposal with either the prior snapshot or the first new batch.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    assertCurrent();
  }
  const pending: PendingFragment[] = (abi['blocks']?.blocks || [])
    .map((state: BlockState) => ({ state }))
    .reverse();
  let blockCount = 0;
  let batchCount = 0;
  let fragmentLimit = BLOCKS_PER_FRAGMENT;
  // Keep models complete while yielding input handling between fragments.
  // Geometry and the viewport index are refreshed after the graph is connected,
  // rather than repeatedly rendering a growing long stack at every browser frame.
  const beginBatch = (Blockly.renderManagement as typeof Blockly.renderManagement & {
    beginWorkspaceRenderBatch?: (workspace: Blockly.WorkspaceSvg) => () => void;
  }).beginWorkspaceRenderBatch;
  let release: (() => void) | undefined = beginBatch?.(workspace) ?? (() => Blockly.renderManagement.triggerQueuedRenders(workspace));
  // A yielded frame must not lay out thousands of partially connected SVGs.
  // Restore the canvas before measuring fonts/final geometry. Only presentation
  // is hidden: every model and native connection is still created normally.
  const canvas = workspace.rendered ? workspace.getCanvas() : null;
  const placeholder = canvas?.parentNode ? document.createComment('blockly-loading') : null;
  if (placeholder) canvas!.replaceWith(placeholder);
  const budget = createBrowserFrameBudget({ budgetMs: 16 });
  let rows: BlocklyViewportRows | undefined;
  let connections: BlocklyLoadConnections | undefined;
  let painted: Set<Blockly.BlockSvg> | undefined;
  let restorePaint: (() => void) | undefined;
  let complete = false;
  // The native render queue, connection index and row templates belong to
  // one batch each. Always release them, including on a rejected first paint.
  const flush = async (draw: boolean, first = false) => {
    const finish = () => {
      const end = release;
      if (!end) return;
      release = undefined;
      try {
        placeholder?.replaceWith(canvas!);
        restorePaint?.();
      } finally { try { end(); } finally { connections?.finish(); } }
    };
    try {
      const blocks = draw && beginBatch && placeholder?.isConnected ? workspace.getAllBlocks(false) : [];
      if (blocks.length >= 1000 || first && blocks.length) {
        const remaining = painted ? blocks.filter(block => !painted!.has(block)) : blocks;
        await releaseChunkedBlocklyRender(workspace, remaining, finish, async () => {
          await budget.checkpoint('abs.native-draw');
          assertCurrent();
        }, placeholder!, rows);
      }
    } finally {
      try { rows?.restoreAll(); } finally { finish(); }
    }
  };
  try {
    if (lazyViews && placeholder && beginBatch) rows = BlocklyViewportRows.create(workspace);
    if (rows && !Blockly.Events.isEnabled()) connections = new BlocklyLoadConnections();
    const prefix = onFirstPaint && connections && placeholder?.isConnected && !replacingLargePage
      ? firstVisiblePrefix(abi['blocks']?.blocks ?? [], workspace) : 0;
    const remaining = pending.length - prefix;
    Blockly.serialization.workspaces.load({
      ...abi,
      blocks: { ...abi['blocks'], blocks: [] },
    }, workspace);
    if (replacingLargePage) {
      await budget.checkpoint('abs.native-clear');
      assertCurrent();
    }
    while (pending.length > 0) {
      assertCurrent();
      let batchBlocks = 0;
      while (pending.length > 0 && batchBlocks < BLOCKS_PER_BATCH) {
        assertCurrent();
        const item = pending.pop()!;
        const fragment = takeFragment(item.state, Math.min(fragmentLimit, BLOCKS_PER_BATCH - batchBlocks));
        const parent = item.parent ? workspace.getBlockById(item.parent.id) : undefined;
        const parentConnection = item.parent
          ? item.parent.input !== undefined
            ? parent?.getInput(item.parent.input)?.connection
            : parent?.nextConnection
          : undefined;
        if (item.parent && !parentConnection) {
          throw new Error(`ABS 切片连接不存在: ${item.parent.id}/${item.parent.input ?? 'next'}`);
        }

        const group = Blockly.Events.getGroup(), recordUndo = Blockly.Events.getRecordUndo();
        const fragmentStarted = performance.now();
        try {
          const append = () => Blockly.serialization.blocks.appendInternal(fragment.state, workspace, {
            parentConnection: parentConnection || undefined, recordUndo: false,
          });
          const root = withFragment(() => withNativeFragmentRenders(workspace, () =>
            withNativeStateLoading(Blockly, workspace, fragment.state, append, fieldOrder, rows ? singleField : undefined), rows));
          connections?.afterAppend(root);
        } finally {
          // Native appendInternal restores these only on success. A rejected
          // library field/type must not change the next project's undo policy.
          Blockly.Events.setGroup(group); Blockly.Events.setRecordUndo(recordUndo);
        }
        pending.push(...fragment.deferred.reverse());
        batchBlocks += fragment.blockCount;
        // Fixed 32-block fragments exceed a frame on slower machines. Adapt
        // using actual construction time; never skip models to meet the budget.
        const elapsed = performance.now() - fragmentStarted;
        fragmentLimit = Math.max(1, Math.min(BLOCKS_PER_FRAGMENT,
          Math.floor(fragment.blockCount * 16 / Math.max(1, elapsed))));
        if (prefix && !painted && pending.length === remaining && !pending.at(-1)?.parent &&
            onFirstPaint && beginBatch && canvas && placeholder?.isConnected) {
          await flush(true, true);
          assertCurrent();
          const roots = workspace.getTopBlocks(false);
          painted = new Set(workspace.getAllBlocks(false));
          release = beginBatch(workspace);
          rows = BlocklyViewportRows.create(workspace);
          connections = rows ? new BlocklyLoadConnections() : undefined;
          restorePaint = holdOpeningRoots(canvas, roots);
          canvas.replaceWith(placeholder);
          if (roots.some(root => root.getSvgRoot().isConnected)) onFirstPaint(roots);
          assertCurrent();
        }
        await budget.checkpoint('abs.native-load');
        assertCurrent();
      }

      blockCount += batchBlocks;
      batchCount++;
      onProgress?.(blockCount, batchCount);
      await budget.checkpoint('abs.native-load');
    }
    assertCurrent();
    complete = true;
  } finally {
    await flush(complete);
  }
  assertCurrent();
  return { blockCount, batchCount };
}
