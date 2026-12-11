import { AbsSyncError } from './abs-state';
import { mergeAbsStrictDocument } from './abs-strict-document-merge';
import { absProgramDocument } from './abs-program-state';
import type { BlocklyProjectDocument } from '../../../editors/blockly-editor/services/blockly-project-model';

/** Keep the strict document graph, then preserve only intentional Working
 * layout changes on roots and pages that still exist in the target. */
export function mergeAbsHistoryDocument(base: BlocklyProjectDocument, working: BlocklyProjectDocument,
  target: BlocklyProjectDocument): BlocklyProjectDocument {
  try {
    const result = mergeAbsStrictDocument(absProgramDocument(base), absProgramDocument(working), target) as BlocklyProjectDocument;
    retainMovedRoots(base.sharedModel.procedureBlocks, working.sharedModel.procedureBlocks, result.sharedModel.procedureBlocks);
    const basePages = new Map(base.pages.map(page => [page.id, page])), workingPages = new Map(working.pages.map(page => [page.id, page]));
    for (const page of result.pages) {
      const original = basePages.get(page.id), current = workingPages.get(page.id);
      if (!original || !current) continue;
      retainMovedRoots(original.content?.blocks?.blocks, current.content?.blocks?.blocks, page.content?.blocks?.blocks);
      const viewport = { ...page.viewState };
      retainLayoutChanges(original.viewState, current.viewState, viewport, ['scale', 'scrollX', 'scrollY'] as const);
      if (viewport.scale !== undefined && viewport.scrollX !== undefined && viewport.scrollY !== undefined) {
        page.viewState = { ...viewport, scale: viewport.scale, scrollX: viewport.scrollX, scrollY: viewport.scrollY };
      }
    }
    return result;
  } catch (error) {
    if (
      !(error instanceof AbsSyncError) ||
      error.code !== 'ABS_DOCUMENT_MERGE_CONFLICT'
    )
      throw error;
    throw new AbsSyncError(
      'ABS_HISTORY_DOCUMENT_CONFLICT',
      error.message,
      error.range,
      error.blockIds,
      error.diagnostic,
    );
  }
}

type Positioned = { id: string; type: string; x?: number; y?: number };

function retainMovedRoots(before: Positioned[] = [], working: Positioned[] = [], target: Positioned[] = []): void {
  const original = new Map(before.map(block => [block.id, block])), current = new Map(working.map(block => [block.id, block]));
  for (const block of target) {
    const from = original.get(block.id), to = current.get(block.id);
    if (from?.type === block.type && to?.type === block.type) retainLayoutChanges(from, to, block, ['x', 'y'] as const);
  }
}

function retainLayoutChanges<Key extends string>(before: Partial<Record<Key, number>> | undefined,
  working: Partial<Record<Key, number>> | undefined, target: Partial<Record<Key, number>>, keys: readonly Key[]): void {
  for (const key of keys) {
    const current = working?.[key];
    if (before?.[key] !== current) {
      if (Number.isFinite(current)) target[key] = current;
      else if (current === undefined && Number.isFinite(before?.[key])) delete target[key];
    }
  }
}
