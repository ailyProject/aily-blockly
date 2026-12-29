import type { AbsProjectAttachment } from './abs-baseline-store';
import type { AbsSourceEdit } from './abs-edit-provenance';
import type { AbsGenerationBinding } from './abs-generation-protocol';
import { absJson, hashAbsText } from './abs-identity-map';
import { validMergeReview, type AbsMergeReview } from './abs-merge-review';
import { AbsSyncError } from './abs-state';

/** Workspace v1 carries the captured projection and the actual changes.
 * Session, fork, object-store and branch bookkeeping stays with the caller. */
export interface AbsChangeEvidence {
  /** v2 contains a net patch. A deletion and later insertion at that exact
   * location may be separate, without sending any intermediate draft. */
  version: 1 | 2;
  review?: AbsMergeReview;
  base: {
    document: string; abs: string; map: string; contracts: string;
    scope: { kind: 'project' } | { kind: 'pages'; pageIds: string[] };
    attachment: AbsProjectAttachment;
    published: AbsGenerationBinding | null;
  };
  steps: Array<{ kind: 'splices'; edits: AbsSourceEdit[] } | { kind: 'replace'; source: string }>;
}

export interface AbsChangeCapture { evidence: AbsChangeEvidence; hash: string }

function exact(value: unknown, keys: string[]) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

const invalid = (): never => { throw new AbsSyncError('ABS_REQUEST_INVALID', 'Invalid workspace change evidence.'); };

/** A second v2 batch is allowed only to distinguish deleting a call then
 * inserting at that gap from overwriting the call. The second batch uses the
 * shortened source's UTF-16 coordinates. Recover the single net patch for
 * ordinary source verification without admitting a private intermediate text. */
export function splitDeletionPatch({ version, base, steps }: AbsChangeEvidence) {
  if (version !== 2 || steps.length <= 1) return;
  if (steps.length !== 2 || base.published !== null) invalid();
  const batch = (step: AbsChangeEvidence['steps'][number], length: number) => {
    if (step.kind !== 'splices' || !step.edits.length) return invalid();
    const edits = [...step.edits].sort((a, b) => a.start - b.start);
    let end = -1;
    for (const edit of edits) {
      if (!Number.isSafeInteger(edit.start) || !Number.isSafeInteger(edit.end) || edit.start <= end
        || edit.end < edit.start || edit.end > length || typeof edit.text !== 'string') invalid();
      end = edit.end;
    }
    return edits;
  };
  const deletions = batch(steps[0], base.abs.length);
  if (deletions.some(edit => edit.start === edit.end || edit.text !== '')) invalid();
  const remaining = deletions.reduce((length, edit) => length - (edit.end - edit.start), base.abs.length);
  const changes = batch(steps[1], remaining);
  let index = 0, offset = 0;
  const net = changes.map(edit => {
    const deletion = deletions[index], start = edit.start + offset;
    if (deletion && start === deletion.start) {
      if (edit.start !== edit.end || !edit.text) invalid();
      index++;
      offset += deletion.end - deletion.start;
    } else if (deletion && edit.end + offset >= deletion.start) invalid();
    return { start, end: edit.end + offset, text: edit.text };
  });
  if (index !== deletions.length) invalid();
  return { net, batches: [deletions, changes] };
}

function checkPublished(value: AbsGenerationBinding | null) {
  if (value === null) return;
  const hash = (item: unknown) => typeof item === 'string' && /^sha256:[a-f0-9]{64}$/.test(item);
  if (!exact(value, ['generation', 'scope', 'abiHash', 'absHash', 'mapHash'])
    || typeof value.generation !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(value.generation)
    || !exact(value.scope, ['projectKey', 'pageId']) || typeof value.scope.projectKey !== 'string'
    || typeof value.scope.pageId !== 'string' || !value.scope.pageId
    || value.abiHash !== null && !hash(value.abiHash) || !hash(value.absHash) || !hash(value.mapHash)) invalid();
}

/** Detach before the first await. Only the digest is eligible for receipts,
 * prepared-cache keys and durable application records. */
export async function captureAbsChanges(value: unknown): Promise<AbsChangeCapture> {
  if (!exact(value, ['version', 'base', 'steps']) && !exact(value, ['version', 'base', 'steps', 'review'])) invalid();
  const text = absJson(value), evidence = JSON.parse(text) as AbsChangeEvidence;
  const { base, steps } = evidence;
  if (Object.hasOwn(evidence, 'review') && (evidence.version !== 2 || !validMergeReview(evidence.review!))) invalid();
  if (![1, 2].includes(evidence.version) || !Array.isArray(steps)
    || evidence.version === 2 && (steps.length > 2 || base?.published !== null)
    || !exact(base, ['document', 'abs', 'map', 'contracts', 'scope', 'attachment', 'published'])
    || typeof base.document !== 'string' || typeof base.abs !== 'string' || typeof base.map !== 'string'
    || typeof base.contracts !== 'string' || !base.attachment) invalid();
  const scope = base.scope;
  if (scope?.kind === 'pages') {
    if (!exact(scope, ['kind', 'pageIds']) || !Array.isArray(scope.pageIds) || !scope.pageIds.length
      || new Set(scope.pageIds).size !== scope.pageIds.length
      || scope.pageIds.some(page => typeof page !== 'string' || !page)) invalid();
  } else if (scope?.kind !== 'project' || !exact(scope, ['kind'])) invalid();
  checkPublished(base.published);
  for (const step of steps) {
    if (step?.kind === 'replace') {
      if (!exact(step, ['kind', 'source']) || typeof step.source !== 'string') invalid();
    } else if (step?.kind !== 'splices' || !exact(step, ['kind', 'edits'])
      || !Array.isArray(step.edits)
      || step.edits.some(edit => !exact(edit, ['start', 'end', 'text']))) invalid();
  }
  splitDeletionPatch(evidence);
  return { evidence, hash: await hashAbsText(text) };
}

export function assertAbsChangeBinding(hash?: string, capture?: AbsChangeCapture) {
  if (hash !== capture?.hash) {
    throw new AbsSyncError('ABS_REQUEST_INVALID', 'The exact workspace change evidence must accompany its preparation receipt.');
  }
}

/** Validate the envelope before admission. A mismatched duplicate must
 * not consume the legitimate writer's ID by recording a refusal. */
export async function assertWorkspaceApplyEvidence(validation: unknown, workspace?: { changeEvidence?: unknown },
  source?: string): Promise<void> {
  const { changeEvidenceHash: hash, candidate } = (validation ?? {}) as {
    changeEvidenceHash?: string; candidate?: { hash: string; bytes: number };
  };
  if (workspace === undefined && hash === undefined) return;
  if (!workspace || !Object.hasOwn(workspace, 'changeEvidence') || hash === undefined
    || typeof source !== 'string' || candidate?.bytes !== new TextEncoder().encode(source).byteLength
    || candidate.hash !== await hashAbsText(source)) invalid();
  assertAbsChangeBinding(hash, await captureAbsChanges(workspace.changeEvidence));
}
