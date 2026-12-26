import { boundedMergeConflicts, maxMergeBatch, type AbsMergeConflict } from './abs-conflict-values';
import { absJson, hashAbsText } from './abs-identity-map';
import type { AbsChangeCapture } from './abs-change-evidence';
import type { AbsGenerationCandidateRequest } from './abs-generation-protocol';
import { AbsSyncError } from './abs-state';

export interface AbsMergeChoice {
  field: string;
  reason: string;
  choice: 'current' | 'target';
  resolutionKey: string;
}

export interface AbsMergeReview {
  workingVersion: string;
  choices: AbsMergeChoice[];
}

const digest = (value: unknown) => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
// Bound the total request, including all earlier batches. Only maxMergeBatch
// new decisions are offered at once, independent of the number already made.
export const maxMergeChoices = 1024;

export function validMergeReview(review: AbsMergeReview): boolean {
  return !!review && Object.keys(review).length === 2 && digest(review.workingVersion)
    && Array.isArray(review.choices) && review.choices.length > 0 && review.choices.length <= maxMergeChoices
    && review.choices.every(item => item && Object.keys(item).length === 4 && digest(item.resolutionKey)
      && typeof item.field === 'string' && item.field.startsWith('/') && item.field.length <= 256
      && typeof item.reason === 'string' && /^[a-z-]{1,96}$/.test(item.reason)
      && (item.choice === 'current' || item.choice === 'target'))
    && new Set(review.choices.map(item => item.field)).size === review.choices.length;
}

export function staleMergeReview(): never {
  throw new AbsSyncError('ABS_MERGE_RESOLUTION_STALE',
    'The canvas, pending edit or reviewed conflict changed. Both versions are retained. Inspect the current canvas before continuing.');
}

const nextKey = (parent: string, index: number, item: { field: string; reason: string }) =>
  hashAbsText(absJson([parent, index, item.field, item.reason]));

/** A batch starts at the digest of all prior decisions. Keys within it form
 * a chain of ordered paths, independent of which side the reviewer picks.
 * A one-at-a-time client may stop at any prefix and request a fresh batch.
 * The strict merge still has to encounter every path and verify ownership. */
export async function mergeWithReview<T>(
  changes: AbsChangeCapture,
  request: AbsGenerationCandidateRequest,
  program: () => { pageId: string; text: string; rebuild?: true; retained: [number, string][]; removed: string[]; retired: string[] },
  readVersion: () => Promise<string>,
  merge: (choices?: AbsMergeChoice[]) => Promise<T> | T,
): Promise<T> {
  const { review, base } = changes.evidence;
  const choices = review?.choices ?? [];
  const prepare = async () => {
    const version = await readVersion();
    if (review && (version !== review.workingVersion || !validMergeReview(review))) staleMergeReview();
    // Transport nonces and newly allocated block IDs can change on every
    // check. Bind the original identities and program, not those transient IDs.
    const root = await hashAbsText(absJson([base.document, program()]));
    const binding = { version, ref: request.workingCandidate, variables: request.createVariables ?? [], root };
    let reviewed = await hashAbsText(absJson(binding));
    let previousKey: string | undefined;
    let batchSize = 0;
    for (const [index, item] of choices.entries()) {
      if (previousKey && batchSize < maxMergeBatch && item.resolutionKey === await nextKey(previousKey, index, item)) {
        batchSize++;
      } else {
        if (item.resolutionKey !== await nextKey(reviewed, index, item)) {
          // In-flight single-item reviews from the previous host used the
          // full prefix. Never allow that quadratic format past its old cap.
          if (index >= 8 || item.resolutionKey !== await hashAbsText(absJson({
            ...binding, field: item.field, reason: item.reason, prior: choices.slice(0, index),
          }))) staleMergeReview();
        }
        batchSize = 1;
      }
      previousKey = item.resolutionKey;
      reviewed = await hashAbsText(absJson([reviewed, previousKey, item.choice]));
    }
    return { version, reviewed };
  };
  const accepted = review ? await prepare() : undefined;
  try {
    return await merge(review?.choices);
  } catch (error) {
    if (!(error instanceof AbsSyncError) || error.code !== 'ABS_DOCUMENT_MERGE_CONFLICT' || !error.diagnostic) throw error;
    const { conflicts, resolutionKey: _ignored, ...first } = error.diagnostic;
    const { field, reason, conflictValues } = first;
    const { version, reviewed } = accepted ?? await prepare();
    const available: AbsMergeConflict[] = [];
    const used = new Set(choices.map(item => item.field));
    if (first.choiceAvailable && field && reason && field.length <= 256 && conflictValues) {
      const batch = boundedMergeConflicts(conflicts, first) ?? [{ field, reason, choiceAvailable: true as const, conflictValues }];
      let parent = reviewed;
      for (const item of batch) {
        const index = choices.length + available.length;
        if (index >= maxMergeChoices || used.has(item.field)) break;
        parent = await nextKey(parent, index, item);
        available.push({ ...item, resolutionKey: parent });
        used.add(item.field);
      }
    }
    throw new AbsSyncError(error.code, error.message, error.range, error.blockIds, {
      ...first, workingVersion: version, choiceAvailable: available.length > 0,
      ...(available.length && { resolutionKey: available[0].resolutionKey, conflicts: available }),
    });
  }
}
