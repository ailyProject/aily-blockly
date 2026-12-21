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
export const maxMergeChoices = 8;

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

/** Review is tied to one frozen patch, canvas, candidate and ordered sequence of
 * decisions. No project data, caller-provided values or replacement authority
 * are taken from the choices. The strict merge must still encounter each path. */
export async function mergeWithReview<T>(
  changes: AbsChangeCapture,
  request: AbsGenerationCandidateRequest,
  program: () => { pageId: string; text: string; retained: [number, string][]; removed: string[]; retired: string[] },
  readVersion: () => Promise<string>,
  merge: (choices?: AbsMergeChoice[]) => Promise<T> | T,
): Promise<T> {
  const { review, base } = changes.evidence;
  let version: string | undefined;
  let root: string | undefined;
  const choices = review?.choices ?? [];
  const key = async (field: string, reason: string, index: number) => {
    // A subsequent check has a fresh transport nonce. A local projection
    // can also rotate generation IDs without changing the frozen program.
    root ??= await hashAbsText(absJson([base.document, program()]));
    return hashAbsText(absJson({ version,
      ref: request.workingCandidate, variables: request.createVariables ?? [], root, field, reason, prior: choices.slice(0, index) }));
  };
  if (review) {
    version = await readVersion();
    if (version !== review.workingVersion) staleMergeReview();
    for (const [index, item] of choices.entries()) {
      if (item.resolutionKey !== await key(item.field, item.reason, index)) staleMergeReview();
    }
  }
  try {
    return await merge(review?.choices);
  } catch (error) {
    if (!(error instanceof AbsSyncError) || error.code !== 'ABS_DOCUMENT_MERGE_CONFLICT' || !error.diagnostic) throw error;
    const { field, reason } = error.diagnostic;
    version ??= await readVersion();
    const selectable = error.diagnostic.choiceAvailable === true && field && reason && field.length <= 256
      && choices.length < maxMergeChoices && !choices.some(item => item.field === field);
    throw new AbsSyncError(error.code, error.message, error.range, error.blockIds, {
      ...error.diagnostic, workingVersion: version, choiceAvailable: !!selectable,
      ...(selectable ? { resolutionKey: await key(field, reason, choices.length) } : {}),
    });
  }
}
