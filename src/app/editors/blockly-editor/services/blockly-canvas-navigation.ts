import type * as Blockly from 'blockly';
import { type BlocklyFunctionViewState, isBlocklyFunctionViewBlockVisible } from '../utils/blockly-function-view';

interface CanvasControls {
  workspace: Blockly.WorkspaceSvg;
  view: () => BlocklyFunctionViewState;
  selectView(id: string): void;
  search(query: string): { blockId: string; displayText: string }[];
  selectBlock(block: Blockly.BlockSvg): void;
}

const allowed: Record<string, readonly string[]> = {
  inspect: ['offset'], find: ['query', 'blockId', 'offset'], focus: ['query', 'blockId'],
  view: ['scopeId'], pan: ['dx', 'dy'], zoom: ['scale'], fit: [],
};
const limit = 25;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 256;
const refuse = (code: string, message: string) => ({ ok: false, code, message });
const invalid = () => refuse('BLOCKLY_VIEW_INVALID', 'Invalid canvas action or parameters.');

/** All mutations are synchronous view operations on the already bound workspace.
 * Never expand collapsed blocks or write workspace/program state to reveal a match. */
export function navigateBlocklyCanvas(host: CanvasControls, params: Record<string, unknown>): Record<string, unknown> {
  const { action, blockId, query, scopeId, scale, dx = 0, dy = 0, offset = 0 } = params;
  if (typeof action !== 'string' || !Object.hasOwn(allowed, action)
    || Object.keys(params).some(key => key !== 'action' && !allowed[action].includes(key))
    || !finite(offset) || !Number.isSafeInteger(offset) || offset < 0) return invalid();

  const ws = host.workspace;
  if (!ws || ws.isDragging()) return refuse('BLOCKLY_VIEW_BUSY', 'The workspace is unavailable or being dragged.');
  const describe = () => {
    const { viewLeft, viewTop, viewWidth, viewHeight } = ws.getMetrics();
    const { scopeId, visibleCount, totalCount } = host.view();
    return { scopeId, visibleCount, totalCount, scale: ws.scale, viewLeft, viewTop, viewWidth, viewHeight };
  };
  const before = describe();
  if (!(before.viewWidth > 0 && before.viewHeight > 0)) return refuse('BLOCKLY_VIEW_BUSY', 'The workspace is not visible.');
  const complete = () => ({ ok: true, action, before, viewport: describe() });
  const options = host.view().options;
  if (action === 'inspect') return {
    ...complete(), totalViews: options.length,
    views: options.slice(offset, offset + limit).map(({ id, label, count }) => ({ scopeId: id, label: label.slice(0, 128), count })),
    ...(offset + limit < options.length ? { nextOffset: offset + limit } : {}),
  };
  if (action === 'view') {
    if (typeof scopeId !== 'string') return invalid();
    if (scopeId && !options.some(item => item.id === scopeId)) return refuse('BLOCKLY_VIEW_NOT_FOUND', 'Unknown function view.');
    if (scopeId !== before.scopeId) host.selectView(scopeId);
    return host.view().scopeId === scopeId ? complete() : refuse('BLOCKLY_VIEW_BUSY', 'Function view unavailable.');
  }
  if (action === 'pan') {
    if (!finite(dx) || !finite(dy) || (!dx && !dy) || Math.max(Math.abs(dx), Math.abs(dy)) > 10000) return invalid();
    ws.scroll(ws.scrollX - dx, ws.scrollY - dy);
    return complete();
  }
  if (action === 'zoom') {
    const { minScale, maxScale, scaleSpeed } = ws.options.zoomOptions;
    if (!finite(scale) || scale <= 0 || scale > 10 || scaleSpeed <= 1) return invalid();
    const next = Math.max(minScale, Math.min(scale, maxScale));
    if (next !== ws.scale) ws.zoomCenter(Math.log(next / ws.scale) / Math.log(scaleSpeed));
    return complete();
  }
  if (action === 'fit') {
    if (before.visibleCount) ws.zoomToFit();
    return complete();
  }

  if ((query === undefined) === (blockId === undefined) || (query !== undefined && !text(query))
    || (blockId !== undefined && !text(blockId))) return invalid();
  const found = new Map<string, string>();
  if (typeof blockId === 'string') {
    const block = ws.getBlockById(blockId);
    if (block && !block.isInsertionMarker()) found.set(block.id, block.type);
  } else if (typeof query === 'string') {
    const needle = query.trim().toLowerCase();
    for (const item of options) if (item.label.toLowerCase().includes(needle)) found.set(item.id, item.label);
    for (const match of host.search(query.trim())) if (!found.has(match.blockId)) found.set(match.blockId, match.displayText);
  }
  const position = (block: Blockly.BlockSvg, viewport: ReturnType<typeof describe>) => {
    const { x, y } = block.getRelativeToSurfaceXY();
    const left = x * viewport.scale - viewport.viewLeft, top = y * viewport.scale - viewport.viewTop;
    const inFunctionView = isBlocklyFunctionViewBlockVisible(block);
    return { x, y, inFunctionView, screenX: left, screenY: top,
      originOnScreen: inFunctionView && left >= 0 && top >= 0 && left < viewport.viewWidth && top < viewport.viewHeight };
  };
  const matches = [...found].slice(offset, offset + limit).flatMap(([id, label]) => {
    const block = ws.getBlockById(id);
    if (!block) return [];
    return [{ blockId: id, type: block.type, label: label.slice(0, 128), rootId: block.getRootBlock().id,
      ...position(block, before) }];
  });
  const summary = { total: found.size, matches, ...(offset + limit < found.size ? { nextOffset: offset + limit } : {}) };
  if (action === 'find') return { ...complete(), ...summary };
  if (!found.size) return refuse('BLOCKLY_BLOCK_NOT_FOUND', 'No matching block.');
  if (found.size !== 1) return { ...refuse('BLOCKLY_VIEW_AMBIGUOUS', 'Multiple matches. Choose an exact blockId.'), ...summary };
  const target = matches[0] && ws.getBlockById(matches[0].blockId);
  if (!target) return refuse('BLOCKLY_BLOCK_NOT_FOUND', 'The block is no longer available.');
  for (let parent = target.getSurroundParent(); parent; parent = parent.getSurroundParent()) {
    if (parent.isCollapsed()) return refuse('BLOCKLY_BLOCK_COLLAPSED', 'The block is inside a collapsed ancestor.');
  }
  // The editor wraps centerOnBlock to reveal the owning function when filtered.
  ws.centerOnBlock(target.id, true);
  host.selectBlock(target);
  const result = complete();
  return { ...result, target: { ...matches[0], ...position(target, result.viewport) } };
}
