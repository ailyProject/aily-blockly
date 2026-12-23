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
  const release = beginBatch?.(workspace) ?? (() => Blockly.renderManagement.triggerQueuedRenders(workspace));
  // A yielded frame must not lay out thousands of partially connected SVGs.
  // Restore the canvas before measuring fonts/final geometry. Only presentation
  // is hidden: every model and native connection is still created normally.
  const canvas = workspace.rendered ? workspace.getCanvas() : null;
  const placeholder = canvas?.parentNode ? document.createComment('blockly-loading') : null;
  if (placeholder) canvas!.replaceWith(placeholder);
  const budget = createBrowserFrameBudget({ budgetMs: 16 });
  let rows: BlocklyViewportRows | undefined;
  let connections: BlocklyLoadConnections | undefined;
  let complete = false;
  try {
    if (lazyViews && placeholder && beginBatch) rows = BlocklyViewportRows.create(workspace);
    if (rows && !Blockly.Events.isEnabled()) connections = new BlocklyLoadConnections();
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
    // The sliced draw mounts its CSS samples before releasing the native
    // queue. Restore both even if collecting the block list fails first.
    let released = false;
    const finish = () => {
      if (released) return;
      released = true;
      try { placeholder?.replaceWith(canvas!); }
      finally { try { release(); } finally { connections?.finish(); } }
    };
    try {
      const blocks = complete && beginBatch && placeholder?.isConnected ? workspace.getAllBlocks(false) : [];
      if (blocks.length >= 1000) {
        await releaseChunkedBlocklyRender(workspace, blocks, finish, async () => {
          await budget.checkpoint('abs.native-draw');
          assertCurrent();
        }, placeholder!, rows);
      }
    } finally {
      try { rows?.restoreAll(); } finally { finish(); }
    }
  }
  assertCurrent();
  return { blockCount, batchCount };
}
