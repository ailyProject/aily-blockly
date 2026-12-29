import { decodeAbsMap, absMapJson } from './abs-map-json';
import { AbsSyncError, type AbsProjection, type AbsIdentityMap } from './abs-state';
import { absJson, hashAbsText, validateAbsProjection } from './abs-identity-map';
import type { AbsBaselineStore, AbsProjectAttachment, AbsSyncStoragePort } from './abs-baseline-store';
import { splitDeletionPatch, type AbsChangeEvidence } from './abs-change-evidence';
import type { AbsSourceEdit, AbsSourceEditOrigin, AbsSourceEdits } from './abs-edit-provenance';
import { composeBlocklyPage } from '../../../editors/blockly-editor/services/blockly-project-model';
import { splitAbsState } from './abs-full-state';
import { assertAbsContractsCompatible } from './abs-contract-compatibility';
import { acceptedInputEditProof } from './abs-accepted-input-edits';

export interface WorkingCandidateRef { version: 1; id: string; revisionHash: string }
interface ObjectRef { hash: string; bytes: number }
interface CandidateRecord {
  version: 1; kind: 'agent'; id: string;
  owner: { sessionId: string; intentAnchorId: string };
  project: { logicalId: string; attachment: AbsProjectAttachment };
  scope: { kind: 'project' } | { kind: 'pages'; pageIds: string[] };
  base: { document: ObjectRef; abs: ObjectRef; map: ObjectRef; contracts: ObjectRef; published: unknown };
  source: ObjectRef; parent?: WorkingCandidateRef;
  derivation: { kind: 'capture' } | { kind: 'fork' } | { kind: 'splices'; edits: ObjectRef } | { kind: 'replace'; mapping: 'unresolved' };
  intent: { anchorId: string };
}
type PublishedStore = Pick<AbsBaselineStore, 'loadIntent' | 'readDerivedAbi' | 'inspectCommittedAncestor' | 'readAcceptedAuthorInput'>
  & Partial<Pick<AbsBaselineStore, 'readCommittedSnapshot' | 'inspectPending'>>;
const object = (v: any): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const rawHash = (v: any): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const fail = (message: string): never => { throw new AbsSyncError('ABS_CANDIDATE_OBJECT_INVALID', message); };
export function assertWorkingCandidateRef(value: any): asserts value is WorkingCandidateRef {
  if (!object(value) || value['version'] !== 1 || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value['id'])
    || !rawHash(value['revisionHash']) || Object.keys(value).some(key => !['version', 'id', 'revisionHash'].includes(key)))
    throw new AbsSyncError('ABS_CANDIDATE_REF_INVALID', 'An exact immutable candidate reference is required.');
}
export async function workingCandidateKey(ref: WorkingCandidateRef) {
  assertWorkingCandidateRef(ref); return hashAbsText(absJson(ref));
}
export async function workingCandidateBinding(baseline: AbsProjection) {
  return { generation: baseline.map.generation, scope: baseline.map.scope, abiHash: baseline.map.baseAbiHash,
    absHash: baseline.map.baseAbsHash, mapHash: await hashAbsText(absMapJson(baseline.map)) };
}
export async function readCandidateObject(ref: ObjectRef, read: (hash: string) => Promise<string | null>): Promise<string> {
  if (!object(ref) || !rawHash(ref.hash) || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) fail('Invalid History object reference.');
  const text = await read(ref.hash);
  if (typeof text !== 'string' || new TextEncoder().encode(text).byteLength !== ref.bytes
    || await hashAbsText(text) !== `sha256:${ref.hash}`) fail('The retained candidate object differs from its exact bytes.');
  return text;
}

/** A piece retains its original UTF-16 interval or new text. This composes the
 * actual edit operations, including equal-text replacements, without a diff. */
export function composeCandidateSplices(base: string, batches: AbsSourceEdits, expected: string): AbsSourceEdits | undefined {
  type Piece = { start: number; end: number } | { text: string };
  let pieces: Piece[] = [{ start: 0, end: base.length }];
  const length = (p: Piece) => 'text' in p ? p.text.length : p.end - p.start;
  const slice = (from: number, to: number): Piece[] => {
    const result: Piece[] = []; let offset = 0;
    for (const p of pieces) {
      const size = length(p), left = Math.max(from - offset, 0), right = Math.min(to - offset, size);
      if (right > left) result.push('text' in p ? { text: p.text.slice(left, right) } : { start: p.start + left, end: p.start + right });
      offset += size; if (offset >= to) break;
    }
    return result;
  };
  for (const batch of batches) {
    const size = pieces.reduce((total, p) => total + length(p), 0);
    let end = -1;
    for (const edit of batch) {
      if (!object(edit) || !Number.isSafeInteger(edit.start) || !Number.isSafeInteger(edit.end) || edit.start < 0
        || edit.start <= end || edit.end < edit.start || edit.end > size || typeof edit.text !== 'string') fail('Invalid candidate splice relationship.');
      end = edit.end;
    }
    // All offsets in a batch refer to the same original parent. Build against
    // that snapshot once; applying reverse edits with an old end truncates tails.
    const nextPieces: Piece[] = []; let cursor = 0;
    for (const edit of batch) {
      nextPieces.push(...slice(cursor, edit.start));
      if (edit.text) nextPieces.push({ text: edit.text });
      cursor = edit.end;
    }
    nextPieces.push(...slice(cursor, size)); pieces = nextPieces;
  }
  if (pieces.map(p => 'text' in p ? p.text : base.slice(p.start, p.end)).join('') !== expected) fail('Candidate edits do not produce their exact source.');
  const edits: AbsSourceEdit[] = []; let cursor = 0, inserted = '';
  for (const p of pieces) {
    if ('text' in p) { inserted += p.text; continue; }
    if (p.start !== cursor || inserted) edits.push({ start: cursor, end: p.start, text: inserted });
    cursor = p.end; inserted = '';
  }
  if (cursor !== base.length || inserted) edits.push({ start: cursor, end: base.length, text: inserted });
  return edits.length ? [edits] : undefined;
}

/** Exact refs only. Workspace heads, paths, and matching bodies never select a
 * revision here. Session/branch admission belongs to the SDK before dispatch. */
export async function readWorkingCandidate(ref: WorkingCandidateRef, port: AbsSyncStoragePort, scope: AbsIdentityMap['scope'], source: string,
  originStore?: PublishedStore,
  proveAcceptedInput: typeof acceptedInputEditProof = acceptedInputEditProof) {
  assertWorkingCandidateRef(ref);
  const read = (hash: string) => port.read(`history-objects/${hash}`);
  const seen = new Set<string>(), chain: CandidateRecord[] = [];
  let next: WorkingCandidateRef | undefined = ref;
  while (next) {
    if (seen.has(next.revisionHash)) fail('Candidate ancestry contains a cycle.');
    seen.add(next.revisionHash);
    const raw = await read(next.revisionHash);
    if (raw === null || await hashAbsText(raw) !== `sha256:${next.revisionHash}`) fail('Candidate revision is missing or corrupt.');
    let record: CandidateRecord;
    try { record = JSON.parse(raw); } catch { return fail('Candidate revision is not JSON.'); }
    if (record.version !== 1 || record.kind !== 'agent' || record.id !== next.id || !object(record.base)
      || !object(record.owner) || !record.owner.sessionId || !record.owner.intentAnchorId
      || record.intent?.anchorId !== record.owner.intentAnchorId || !object(record.project)
      || !record.project.logicalId || !object(record.scope) || !['pages', 'project'].includes(record.scope.kind)
      || record.scope.kind === 'pages' && (!Array.isArray(record.scope.pageIds) || !record.scope.pageIds.length)) fail('Invalid candidate identity or page scope.');
    if (!port.attachment || absJson(record.project.attachment) !== absJson(port.attachment))
      throw new AbsSyncError('ABS_CANDIDATE_ATTACHMENT_STALE', 'The candidate belongs to a different physical project.');
    if (record.project.logicalId !== (await hashAbsText(port.attachment.root)).slice(7)) fail('Candidate logical workspace does not match its physical project.');
    if (chain.length && ['base', 'project', 'scope', 'intent'].some(key => absJson((record as any)[key]) !== absJson((chain[0] as any)[key]))) fail('Candidate ancestry changed its frozen base or intent.');
    const child = chain[chain.length - 1];
    if (child && child.derivation.kind !== 'fork'
      && (record.id !== child.id || absJson(record.owner) !== absJson(child.owner))) fail('Candidate ancestry changed its owner without an explicit fork.');
    if (child?.derivation.kind === 'fork' && (child.id === record.id || absJson(child.source) !== absJson(record.source))) fail('Candidate fork must inherit the exact parent source under a new identity.');
    chain.push(record);
    if (record.parent) {
      assertWorkingCandidateRef(record.parent);
      if (record.derivation.kind !== 'fork' && record.parent.id !== record.id) fail('Candidate parent has a different identity.');
    }
    next = record.parent;
  }
  chain.reverse();
  const record = chain[chain.length - 1];
  const [documentText, baseAbs, mapText, contractsText] = await Promise.all([
    readCandidateObject(record.base.document, read), readCandidateObject(record.base.abs, read),
    readCandidateObject(record.base.map, read), readCandidateObject(record.base.contracts, read),
  ]);
  if (chain[0].derivation?.kind !== 'capture' || chain[0].parent) fail('Candidate capture differs from its exact revision.');
  const verified = await verifyCandidateChanges({ document: documentText, abs: baseAbs, map: mapText,
    contracts: contractsText, published: record.base.published, scope: record.scope }, scope, source,
    historyChanges(chain, read), chain.some(item => item.derivation.kind === 'replace'), originStore, proveAcceptedInput);
  return { ref, record, ...verified };
}

type ReplayStep = { kind: 'replace' | 'capture' | 'fork'; source: string }
  | { kind: 'splices'; edits: AbsSourceEdit[]; source?: string };

async function* historyChanges(chain: CandidateRecord[], read: (hash: string) => Promise<string | null>): AsyncGenerator<ReplayStep> {
  // Bounded prefetch avoids retaining every full source body in a long chain.
  for (let offset = 0; offset < chain.length; offset += 4) {
    const bodies = await Promise.all(chain.slice(offset, offset + 4).map(item => readCandidateObject(item.source, read)));
    for (let at = 0; at < bodies.length; at++) {
      const index = offset + at, derivation = chain[index].derivation, source = bodies[at];
      if (!index) yield { kind: 'capture', source };
      else if (derivation?.kind === 'fork') yield { kind: 'fork', source };
      else if (derivation?.kind === 'replace' && derivation.mapping === 'unresolved') yield { kind: 'replace', source };
      else if (derivation?.kind === 'splices') {
        const edits = JSON.parse(await readCandidateObject(derivation.edits, read));
        yield { kind: 'splices', edits, source };
      } else fail('Invalid candidate ancestry derivation.');
    }
  }
}

/** No Agent storage access. The attachment is from an open Host project,
 * and the optional store only verifies Host-published author input. */
export async function verifyWorkspaceChanges(evidence: AbsChangeEvidence, attachment: AbsProjectAttachment | undefined,
  scope: AbsIdentityMap['scope'], source: string, originStore?: PublishedStore,
  proveAcceptedInput: typeof acceptedInputEditProof = acceptedInputEditProof, validate = validateAbsProjection) {
  if (!attachment || absJson(attachment) !== absJson(evidence.base.attachment))
    throw new AbsSyncError('ABS_CANDIDATE_ATTACHMENT_STALE', 'The candidate belongs to a different physical project.');
  const split = splitDeletionPatch(evidence);
  const steps = split ? [{ kind: 'splices' as const, edits: split.net }] : evidence.steps.map(step => step.kind !== 'splices' ? step :
    { ...step, edits: [...step.edits].sort((a, b) => a.start - b.start || a.end - b.end) });
  const verified = await verifyCandidateChanges(evidence.base, scope, source, steps,
    evidence.steps.some(step => step.kind === 'replace'), originStore, proveAcceptedInput, validate);
  if (!split) return verified;
  // Keep the original deletion intervals only for a verified base-relative
  // patch. Never carry them across re-anchoring to a different author input.
  const net = split.net.filter(edit => edit.text || edit.start !== edit.end);
  if (verified.sourceEditOrigin || !verified.sourceEdits || absJson(verified.sourceEdits) !== absJson([net]))
    fail('Split edits lost their original base.');
  return { ...verified, sourceEdits: split.batches };
}

function replaySplices(before: string, edits: AbsSourceEdit[]): string {
  let cursor = 0;
  const pieces: string[] = [];
  for (const edit of edits) {
    if (!Number.isSafeInteger(edit.start) || !Number.isSafeInteger(edit.end) || edit.start < cursor
      || edit.end < edit.start || edit.end > before.length || typeof edit.text !== 'string') fail('Invalid candidate splice relationship.');
    pieces.push(before.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  pieces.push(before.slice(cursor));
  return pieces.join('');
}

// The same detached workspace envelope is validated at admission and again
// under the editor lease. Only the reconstruction of the same four immutable
// strings is pure. Scope, attachment, source edits and publication proofs are
// checked on every call. Never retain the caller's parsed/mutable projection.
const validatedProjections = new WeakMap<object, Pick<AbsChangeEvidence['base'], 'abs' | 'map' | 'contracts' | 'document'>>();

async function verifyCandidateChanges(base: Omit<AbsChangeEvidence['base'], 'attachment' | 'published'> & { published: unknown },
  scope: AbsIdentityMap['scope'], source: string, steps: AsyncIterable<ReplayStep> | Iterable<ReplayStep>,
  hasReplacement: boolean, originStore: PublishedStore | undefined, proveAcceptedInput: typeof acceptedInputEditProof, validate = validateAbsProjection) {
  const { document: documentText, abs: baseAbs, map: mapText, contracts: contractsText } = base;
  let document: any, map: any, contracts: any;
  try { document = JSON.parse(documentText); map = decodeAbsMap(JSON.parse(mapText)); contracts = JSON.parse(contractsText); }
  catch { return fail('Frozen candidate projection is not JSON.'); }
  if (map.scope?.projectKey !== scope.projectKey || typeof map.scope?.pageId !== 'string'
    || base.scope.kind === 'pages' && !base.scope.pageIds.includes(map.scope.pageId)) fail('Frozen candidate projection belongs to another project/page.');
  const baseline: AbsProjection = { document, workspace: composeBlocklyPage(document, map.scope.pageId), abs: baseAbs, map, contracts };
  const checked = validatedProjections.get(base);
  if (!checked || checked.abs !== baseAbs || checked.map !== mapText
    || checked.contracts !== contractsText || checked.document !== documentText) {
    await validate(baseline);
    validatedProjections.set(base, { abs: baseAbs, map: mapText, contracts: contractsText, document: documentText });
  }
  const sourceState = splitAbsState(source).state, baseState = splitAbsState(baseAbs).state;
  const needsOrigin = sourceState !== null && sourceState !== baseState || hasReplacement;
  let publishedOrigin: ReturnType<typeof readPublishedStateOrigin> | undefined;
  const getPublishedOrigin = () => publishedOrigin ??= readPublishedStateOrigin(base.published, baseline, source, originStore);
  const stateOrigin = needsOrigin ? await getPublishedOrigin() : undefined;
  const readonlyStateOrigin = stateOrigin?.source;
  const allowedStates = [splitAbsState(baseAbs).state,
    ...(readonlyStateOrigin === undefined ? [] : [splitAbsState(readonlyStateOrigin).state])];
  let exact = true; const batches: AbsSourceEdits = [];
  let sourceEditOrigin: AbsSourceEditOrigin | undefined;
  let previous = baseAbs;
  const restoreAccepted = async (body: string, fromCleanCapture: boolean) => {
    const accepted = await getPublishedOrigin();
    if (body === accepted?.acceptedInput && accepted.samePublishedIdentities) return proveAcceptedInput(baseline, body);
    if (fromCleanCapture && base.published === null && baseState !== null && splitAbsState(body).state === null
      && await matchesCanvasAcceptedInput(baseline, body, originStore)) return proveAcceptedInput(baseline, body);
    return undefined;
  };
  const restore = (body: string, restored: ReturnType<typeof acceptedInputEditProof>) => {
    exact = restored !== undefined;
    batches.length = 0;
    sourceEditOrigin = Array.isArray(restored) ? undefined : restored;
    if (Array.isArray(restored) && restored.length) {
      composeCandidateSplices(baseAbs, [restored], body);
      batches.push(restored);
    }
  };
  const sourceHashes = new Set([await hashAbsText(baseAbs)]);
  for await (const step of steps) {
    const body = step.kind === 'splices' && step.source === undefined ? replaySplices(previous, step.edits) : step.source!;
    if (step.kind === 'capture') { if (body !== baseAbs) fail('Candidate capture source differs from its frozen base.'); }
    else if (step.kind === 'fork') { if (body !== previous) fail('Fork source differs from its original revision.'); }
    else if (step.kind === 'replace') {
      if (body === previous) continue;
      const stateEdit = exact ? readonlyStateReplacement(previous, body, allowedStates) : undefined;
      if (stateEdit) { composeCandidateSplices(previous, [stateEdit], body); batches.push(stateEdit); }
      else {
        // A replacement can discard an untracked draft by restoring an exact
        // trusted source. No edit from the discarded prefix can carry intent.
        restore(body, body === baseAbs ? [] : await restoreAccepted(body, previous === baseAbs && !batches.length));
      }
    } else if (step.kind === 'splices') {
      const edits = step.edits;
      composeCandidateSplices(previous, [edits], body);
      // Selecting the exact previously published author input can be recorded
      // as a formatting splice. Re-anchor only the transition from the clean
      // capture; later tracked edits still retain their own replacement intent.
      const restored = previous === baseAbs && body !== baseAbs && !batches.length
        ? await restoreAccepted(body, true) : undefined;
      if (restored !== undefined) restore(body, restored);
      else batches.push(edits);
    }
    if (body !== previous) sourceHashes.add(await hashAbsText(body));
    previous = body;
  }
  if (previous !== source) fail('Submitted source differs from its exact revision.');
  return { baseline, sourceHashes,
    sourceEdits: exact ? composeCandidateSplices(sourceEditOrigin?.source ?? baseAbs, batches, source) : undefined,
    ...(exact && sourceEditOrigin ? { sourceEditOrigin } : {}),
    ...(readonlyStateOrigin !== undefined ? { readonlyStateOrigin } : {}) };
}

/** A verified state reserialization changes no readable program bytes. Preserve
 * its exact edit interval before composing subsequent genuine Pi edits; a
 * replacement with any program change remains unresolved. */
function readonlyStateReplacement(before: string, after: string, allowed: Array<string | null>): AbsSourceEdit[] | undefined {
  const next = splitAbsState(after);
  if (next.state === null || !allowed.includes(next.state) || splitAbsState(before).program !== next.program) return undefined;
  const marker = '\n# @project-state:', at = before.indexOf(marker);
  if (at < 0 || after.indexOf(marker) !== at) return undefined;
  const start = at + marker.length, previousEnd = before.indexOf('\n', start), nextEnd = after.indexOf('\n', start);
  return [{ start, end: previousEnd < 0 ? before.length : previousEnd,
    text: after.slice(start, nextEnd < 0 ? after.length : nextEnd) }];
}

/** A previous host snapshot can explain an untouched state section after a
 * fresh export changes compatible runtime contracts. It never replaces the
 * frozen Working document or grants authority to arbitrary parent sources. */
async function readPublishedStateOrigin(published: unknown, baseline: AbsProjection, source: string,
  store?: PublishedStore): Promise<{
    source?: string; acceptedInput?: string; samePublishedIdentities?: boolean;
  } | undefined> {
  const state = splitAbsState(source).state, fresh = splitAbsState(baseline.abs).state;
  if (!store || !object(published)
    || typeof published['generation'] !== 'string' || absJson(published['scope']) !== absJson(baseline.map.scope)) return undefined;
  let original: AbsProjection, abi: string | null;
  try {
    original = await store.loadIntent(published['generation']);
    abi = await store.readDerivedAbi(published['generation']);
  } catch (error) {
    if (error instanceof AbsSyncError && ['ABS_BASELINE_MISSING', 'ABS_SCOPE_INVALID'].includes(error.code)) return undefined;
    throw error;
  }
  const binding = { generation: original.map.generation, scope: original.map.scope,
    abiHash: abi === null ? null : await hashAbsText(abi), absHash: original.map.baseAbsHash,
    mapHash: await hashAbsText(absMapJson(original.map)) };
  if (absJson(binding) !== absJson(published)) return undefined;
  const accepted = await store.inspectCommittedAncestor(published['generation']);
  if (!accepted || accepted.projection.abs !== original.abs || accepted.abi !== abi) return undefined;
  const input = await store.readAcceptedAuthorInput(published['generation']);
  const provenance = input === null ? undefined : { acceptedInput: input,
    samePublishedIdentities: samePublishedIds(original, baseline) };
  // Formatting provenance is independent of whether the candidate needs a
  // readonly-state exception (including a valid source with no state section).
  if (state === null || state === fresh || fresh === null) return provenance;
  if (state !== splitAbsState(original.abs).state) {
    // A successful prior apply may retain raw B while publishing normalized C.
    // Only C's own verified accepted input can explain B's unchanged state;
    // neither a parent replacement nor another historical input is authority.
    return input !== null && state === splitAbsState(input).state ? { source: input, ...provenance } : provenance;
  }
  const { contracts: _oldContracts, ...oldState } = JSON.parse(state);
  const { contracts: _freshContracts, ...freshState } = JSON.parse(fresh);
  if (absJson(oldState) !== absJson(freshState)) return provenance;
  assertAbsContractsCompatible(original.contracts, baseline.contracts, baseline.workspace);
  return { source: original.abs, ...provenance };
}

function samePublishedIds(published: AbsProjection, baseline: AbsProjection): boolean {
  const ids = new Map(published.map.nodes.map(node => [node.astPath, node.blockId]));
  return ids.size === baseline.map.nodes.length && baseline.map.nodes.every(node => ids.get(node.astPath) === node.blockId);
}

/** A canvas-only capture never reads the journal itself. When the first edit
 * selects a saved program-only author, read the current committed evidence
 * here without adopting its ABI or granting authority over read-only state. */
async function matchesCanvasAcceptedInput(baseline: AbsProjection, input: string, store?: PublishedStore): Promise<boolean> {
  if (!store?.readCommittedSnapshot || !store.inspectPending) return false;
  try {
    if (await store.inspectPending()) return false;
    const committed = await store.readCommittedSnapshot();
    if (!committed || committed.workspaceMode !== 'project-v1' || committed.abi === null
      || committed.authorSource?.disposition !== 'accepted' || committed.authorSource.hash !== await hashAbsText(input)
      || absJson(committed.projection.map.scope) !== absJson(baseline.map.scope)
      || !samePublishedIds(committed.projection, baseline)
      || await store.readAcceptedAuthorInput(committed.projection.map.generation) !== input) return false;
    return !await store.inspectPending() && (await store.readCommittedSnapshot())?.pointerHash === committed.pointerHash;
  } catch (error) {
    if (error instanceof AbsSyncError && ['ABS_BASELINE_MISSING', 'ABS_BASELINE_CORRUPT', 'ABS_BASELINE_STALE', 'ABS_SCOPE_INVALID'].includes(error.code)) return false;
    throw error;
  }
}
