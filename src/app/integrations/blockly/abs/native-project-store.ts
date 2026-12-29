import type { AbsSyncStorageAccess, AbsSyncStoragePort } from './abs-baseline-store';
import { absJson, hashAbsText } from './abs-identity-map';
import { AbsSyncError } from './abs-state';

type ReadPort = Pick<AbsSyncStoragePort, 'read'>;
const HEAD = 'native-project.json';
const PENDING = 'native-prepared.json';
const abiKey = (hash: string) => `recoveries/native-abi-${hash.slice(7)}.json`;
const proofKey = async (id: string) => `recoveries/native-commit-${(await hashAbsText(id)).slice(7)}.json`;
const digest = (value: string | null) => value === null ? null : hashAbsText(value);
const isHash = (value: unknown) => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const conflict = (message: string) => new AbsSyncError('NATIVE_PROJECT_CONFLICT', message);
export interface NativeProjectCommit {
  version: 1; kind: 'native-project'; requestId: string; generation: string;
  abiHash: string; abiSaved: true; previousAbiHash: string | null; previousHeadHash: string | null;
}
export interface NativeProjectSnapshot {
  abi: string | null; abiHash: string | null; generation: string | null; requestId: string | null;
}
export interface NativeProjectEvidence {
  binding: { version: 1; kind: 'native-project'; generation: string; abiHash: string;
    scope: { projectKey: string; pageId: string } };
}
export function nativeProjectEvidence(scope: NativeProjectEvidence['binding']['scope'], abiHash: string,
  generation: string | null): NativeProjectEvidence {
  return { binding: { version: 1, kind: 'native-project', scope, abiHash, generation: generation ?? 'native-' + abiHash.slice(7) } };
}
export function isNativeProjectEvidence(value: unknown): value is NativeProjectEvidence {
  const binding = (value as NativeProjectEvidence)?.binding;
  return binding?.version === 1 && binding.kind === 'native-project' && isHash(binding.abiHash);
}

function parseRecord(text: string): NativeProjectCommit {
  let value: NativeProjectCommit;
  try { value = JSON.parse(text); } catch { throw conflict('Malformed native project journal.'); }
  if (value?.version !== 1 || value.kind !== 'native-project' || value.abiSaved !== true
    || typeof value.requestId !== 'string' || !value.requestId || typeof value.generation !== 'string' || !value.generation
    || !isHash(value.abiHash) || value.previousAbiHash !== null && !isHash(value.previousAbiHash)
    || value.previousHeadHash !== null && !isHash(value.previousHeadHash))
    throw conflict('Invalid native project journal.');
  return value;
}
async function retain(access: AbsSyncStorageAccess, key: string, text: string) {
  const previous = await access.read(key);
  if (previous === text) return;
  if (previous !== null || !await access.replace(key, null, text) || await access.read(key) !== text)
    throw conflict('Immutable native recovery copy changed.');
}

/** Immutable original receipt. Observation never repairs or replays a write. */
export async function readNativeProjectCommit(port: ReadPort, requestId: string, guard: () => void) {
  guard();
  const proof = await port.read(await proofKey(requestId));
  const text = proof ?? await port.read(HEAD);
  if (!text) return null;
  const record = parseRecord(text);
  if (record.requestId !== requestId) {
    if (proof !== null) throw conflict('Native request identity changed.');
    return null;
  }
  if (await digest(await port.read(abiKey(record.abiHash))) !== record.abiHash)
    throw conflict('Original native document does not match its receipt.');
  guard();
  return record;
}

async function finish(access: AbsSyncStorageAccess, text: string, guard: () => void) {
  const record = parseRecord(text);
  const head = await access.read(HEAD);
  const abi = await access.read('project.abi');
  const actual = await digest(abi);
  if (head !== text && await digest(head) !== record.previousHeadHash) throw conflict('Native project head changed.');
  if (actual === record.abiHash && await access.read(abiKey(record.abiHash)) === abi) {
    guard();
    if (head !== text && !await access.replace(HEAD, record.previousHeadHash, text))
      throw conflict('Native project head changed while publishing.');
    await retain(access, await proofKey(record.requestId), text);
  } else if (head === text || actual !== record.previousAbiHash) {
    throw conflict('Native project differs from both sides of an interrupted save. The original files were retained.');
  }
  guard();
  if (!await access.replace(PENDING, await hashAbsText(text), null))
    throw conflict('Interrupted native save changed during recovery.');
}

export async function readNativeProjectLocked(access: AbsSyncStorageAccess, guard: () => void): Promise<NativeProjectSnapshot> {
  guard();
  const pending = await access.read(PENDING);
  if (pending !== null) await finish(access, pending, guard);
  const text = await access.read(HEAD);
  const head = text === null ? null : parseRecord(text);
  let abi = await access.read('project.abi');
  if (head && abi === null) {
    // Only a missing document may be restored. Preserve external edits and
    // never replace unexpected bytes with a previous publication.
    const retained = await access.read(abiKey(head.abiHash));
    if (retained === null || await hashAbsText(retained) !== head.abiHash
      || await access.read(await proofKey(head.requestId)) !== text) throw conflict('Missing verified native project copy.');
    guard();
    if (!await access.replace('project.abi', null, retained)) throw conflict('Native project appeared during recovery.');
    abi = retained;
  }
  const abiHash = await digest(abi);
  guard();
  const current = head && abiHash === head.abiHash ? head : null;
  return { abi, abiHash, requestId: current?.requestId ?? null, generation: current?.generation ?? null };
}

// Status queries must never complete an interrupted transaction or repair a
// missing file. Only the original writer and project-open recovery do that.
export async function observeNativeHead(port: ReadPort, guard: () => void): Promise<NativeProjectSnapshot> {
  guard();
  const text = await port.read(HEAD);
  const head = text && parseRecord(text);
  const abi = await port.read('project.abi');
  const abiHash = await digest(abi);
  if (!head || head.abiHash !== abiHash || await port.read(PENDING) !== null || await port.read(HEAD) !== text)
    return { abi, abiHash, requestId: null, generation: null };
  guard();
  return { abi, abiHash, requestId: head.requestId, generation: head.generation };
}

export function readNativeProject(port: AbsSyncStoragePort, guard: () => void) {
  return port.withLock(access => readNativeProjectLocked(access, guard));
}

/** Resources are immutable content-addressed files, staged and read back by
 * prepareBlocklySave before publication. The ABI is their sole commit point. */
export function commitNativeProject(port: AbsSyncStoragePort, input: {
  abi: string; expectedAbi: string | null; requestId: string; generation?: string;
  beforeCommit?: (storage: AbsSyncStorageAccess) => Promise<void>;
}, guard: () => void): Promise<NativeProjectCommit> {
  return port.withLock(async access => {
    const current = await readNativeProjectLocked(access, guard);
    const abiHash = await hashAbsText(input.abi);
    const prior = await readNativeProjectCommit(access, input.requestId, guard);
    if (prior) {
      if (prior.abiHash !== abiHash || input.generation && prior.generation !== input.generation)
        throw conflict('The original native request has different content.');
      return prior;
    }
    const operation = await access.read('operation.json');
    const pointer = operation === null ? null : JSON.parse(operation);
    const previous = await access.read(HEAD);
    if (await access.read('prepared.json') !== null)
      throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'Settle the existing publication before writing a native project.');
    if (pointer && pointer.state !== 'completed') {
      if (!input.beforeCommit || pointer.state !== 'pending' || !/^[0-9a-f-]{36}$/.test(pointer.id))
        throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'A different project operation still owns the canvas.');
      const text = await access.read(`recoveries/operation-${pointer.id}.json`);
      if (text === null || await hashAbsText(text) !== pointer.hash) throw conflict('The original operation snapshot changed.');
      const original = JSON.parse(text);
      if (original.nativeProjectVersion !== 1 || original.id !== pointer.id || original.committed !== previous
        || (original.nativeSave?.requestId ?? original.application?.requestId ?? original.id) !== input.requestId)
        throw conflict('The publication does not match the operation that owns this canvas.');
    }
    if (current.abi !== input.expectedAbi) throw conflict('The saved project changed before publication.');
    const parsed = JSON.parse(input.abi);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw conflict('A native project must be a JSON object.');
    const record: NativeProjectCommit = { version: 1, kind: 'native-project', requestId: input.requestId,
      generation: input.generation ?? crypto.randomUUID(), abiSaved: true, abiHash, previousAbiHash: current.abiHash,
      previousHeadHash: await digest(previous) };
    const text = absJson(record);
    parseRecord(text);
    guard();
    if (current.abi !== null && current.abiHash !== null) await retain(access, abiKey(current.abiHash), current.abi);
    await retain(access, abiKey(abiHash), input.abi);
    guard();
    await input.beforeCommit?.(access);
    guard();
    if (await access.read('operation.json') !== operation || await access.read(HEAD) !== previous
      || await access.read('project.abi') !== current.abi) throw conflict('The original project changed during preparation.');
    if (!await access.replace(PENDING, null, text)) throw conflict('Another native project publication is in progress.');
    try {
      guard();
      if (!await access.replace('project.abi', current.abiHash, input.abi))
        throw conflict('The saved project changed during publication.');
    } catch (error) {
      // A failed temporary-file open leaves the source intact. Release only
      // our own intent, under the original lock, before the outer journal
      // proves non-commit. A changed/ambiguous source must remain recoverable.
      guard();
      const knownFailure = ['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT'].includes(String((error as { code?: string })?.code));
      if (current.abi !== input.abi && knownFailure
        && await access.read('operation.json') === operation && await access.read(HEAD) === previous
        && await access.read('project.abi') === current.abi && await access.read(PENDING) === text
        && await access.read(await proofKey(input.requestId)) === null) {
        guard();
        await access.replace(PENDING, await hashAbsText(text), null);
      }
      throw error;
    }
    await finish(access, text, guard);
    if (await access.read(HEAD) !== text || await access.read('project.abi') !== input.abi)
      throw conflict('Native project readback differs from the prepared save.');
    guard();
    return record;
  });
}
