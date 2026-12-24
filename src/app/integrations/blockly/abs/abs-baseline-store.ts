import { cloneProjectJson } from '@domain/project/project-document-json';
import { absMapJson } from './abs-map-json';
import { captureAbsAbiRecipe, deriveAbsAbi } from './abs-abi-derivation';
import { decodeAbsState, splitAbsState } from './abs-full-state';
import { absJson, assertCurrentAbsProjection, createAbsProjection, reconstructAbsProjection, hashAbsText, validateAbsProjection } from './abs-identity-map';
import { ABS_PROJECTION_VERSION, AbsIdentityMap, AbsProjection, AbsSyncError } from './abs-state';
import { readAbsWorkspaceMode, type AbsWorkspaceMode, type AbsAuthorSourceRecord, type AbsAcceptedSourceProof } from './abs-workspace-mode';
import { generationEvidence, type AbsGenerationEvidence } from './abs-generation-protocol';
import { sameAbsProgram } from './abs-program-state';
import type { AbsRecoveryArchive } from './abs-generation-repair';
import type { AbsProgramDriftObservation } from './abs-program-drift';

import type { CopiedProjectLockRecovery, InvalidAbsMirrorRecovery, LegacyProjectFileLockObservation, ProjectFileLockObservation, ProjectStorageAttachment, ProjectStorageExecutor,
  ProjectStorageExecutorObservation } from '@shared/project-sync-storage-bridge';

export type AbsProjectAttachment = ProjectStorageAttachment;
export type AbsStorageExecutor = ProjectStorageExecutor;
export type AbsStorageExecutorObservation = ProjectStorageExecutorObservation;

/**
 * Project-scoped host capability. Keys are relative to its private sync directory,
 * except the three explicit project mirrors. The host owns path confinement,
 * single-file atomic writes and a lock shared with ALL product/Agent file writers.
 * CAS does not claim to lock arbitrary external processes: retain recovery copies.
 */
export interface AbsSyncStorageAccess {
  readonly attachment?: AbsProjectAttachment;
  readonly executor?: AbsStorageExecutor;

  read(key: string): Promise<string | null>;
  replace(key: string, expectedByteHash: string | null, content: string | null): Promise<boolean>;
  retireInvalidAbsMirror?(request: InvalidAbsMirrorRecovery): Promise<boolean>;
}

export interface AbsSyncStoragePort {
  readonly nativeProjectVersion?: 1;
  retireMalformedPointers?(includeCommitted?: boolean): Promise<void>;

  readonly attachment?: AbsProjectAttachment;
  readonly executor?: AbsStorageExecutor;

  observeExecutor?(original: AbsStorageExecutor): Promise<AbsStorageExecutorObservation>;
  retireEmptyProjectFileLock?(observation: LegacyProjectFileLockObservation): Promise<boolean>;
  retireProjectFileLock?(observation: ProjectFileLockObservation): Promise<boolean>;
  retireCopiedLock?(proof: CopiedProjectLockRecovery): Promise<void>;
  read(key: string): Promise<string | null>;
  /** Write capability exists only inside this callback; never store a global active lock. */
  withLock<T>(operation: (storage: AbsSyncStorageAccess) => Promise<T>): Promise<T>;
}

export interface AbsDiskSnapshot { abi: string | null; abs: string | null; map: string | null }

export interface AbsCommittedProgramSnapshot {
  projection: AbsProjection; abi: string | null; pointerHash: string;
  workspaceMode?: AbsWorkspaceMode; authorSource?: AbsAuthorSourceRecord;
}

export interface AbsMergedAuthorObservation {
  version: 1;

  mergedFrom: string;
  /** Current accepted source bytes when the public author file has subsequent edits. */
  acceptedAbs?: string;
}

export interface AbsViewResolutionRecord { token: string; choice: 'keep_view' | 'replace_view'; inputAbiHash: string }

export interface AbsJournalRecovery {
  action: 'recover' | 'abandon'; generation: string; token: string; scope: AbsIdentityMap['scope'];
}

export interface AbsGenerationInput {
  projection: AbsProjection;
  mode: 'import' | 'export';
  /** Exact caller input, not a re-rendered approximation; retained even on conflict. */
  inputAbs: string | null;
  /** Already prepared save shape. Export alone must not create/save project.abi. */
  abi: string | null;
  expected: AbsDiskSnapshot;
  /** Exact replaced map retained only for an explicit scope/map rebind. */
  inputMap?: string | null;
  /** Explicit draft refresh: inputAbs/inputMap are the durable original draft pair. */
  draftBaseGeneration?: string;
  /** Replaced historical public mirrors have no authority to name a draft base. */
  legacyMirrorArchive?: true;
  recoveryArchive?: { key: string; hash: string };
  /** Only saved-source-preserving map/pointer recovery may set this marker. */
  metadataOnly?: true;

  /** Internal publisher intent: validated input acceptance, or History's
   * semantic-only publication whose author transition belongs to Lex. */
  authorIntent?: 'candidate' | 'preserve';
  /** Exact separate public source included in the validated import. */
  mergedAuthor?: string;
}

interface GenerationRecord extends Omit<AbsGenerationInput, 'expected'> {
  schemaVersion: 1;

  expected: AbsDiskSnapshot; // Byte hashes, unlike canonical ABI hashes in the map.
  previousCommitted: string | null;

  /** Exact predecessor pointer for checksum-verified historical observation.
   * Missing on legacy records; it is never permission to restore old content. */
  previousPointer?: string | null;
  workspaceMode?: 'project-v1';
  authorSource?: AbsAuthorSourceRecord;
  /** Exact accepted author provenance of a verified History target. */
  restoredAuthor?: { generation: string; pointerHash: string };
}

export interface AbsHistoryAuthorTarget {
  source: string;
  format?: 'abs' | 'abi';
  document: unknown;
}

interface AbsStageOptions {
  mergedCandidate?: boolean;
  historyTarget?: AbsHistoryAuthorTarget;
}

const metadataPreservesAuthor = (record: Pick<GenerationRecord, 'workspaceMode' | 'authorSource' | 'expected' | 'draftBaseGeneration'>) =>
  record.workspaceMode === 'project-v1' && !!record.draftBaseGeneration && !!record.authorSource
  && record.authorSource.disposition !== 'refreshed' && record.authorSource.inputHash === record.expected.abs
  && record.authorSource.hash === record.expected.abs;

interface GenerationPointer { schemaVersion: 1; generation: string; hash: string }

interface CommittedMirrorRestoration {
  schemaVersion: 1;

  kind: 'aily-abs-committed-mirror-restoration';
  generation: string;
  token: string;
  committed: string;
  original: AbsDiskSnapshot;
}

export interface AbsPublishResult {
  native?: true;
  status: 'COMMITTED' | 'NOT_COMMITTED' | 'MIRROR_PENDING' | 'CONFLICT';
  generation: string;
  abiSaved: boolean;
  absMirrored: boolean;
  mapPublished: boolean;
  error?: string;
  acceptedSource?: AbsAcceptedSourceProof;
}

const ABI = 'project.abi';
const ABS = 'project.abs';
const MAP = 'project.abs.map.json';
const PREPARED = 'prepared.json';
const COMMITTED = 'committed.json';
const RESTORATION_KIND = 'aily-abs-committed-mirror-restoration';

export function absBaselineKey(generation: string): string {
  if (!/^[A-Za-z0-9_-]{1,96}$/.test(generation)) throw new AbsSyncError('ABS_GENERATION_INVALID', 'Invalid generation identifier.');

  return `baselines/${generation}.json`;
}

const hashNullable = (text: string | null) => text === null ? Promise.resolve(null) : hashAbsText(text);

/** Immutable baseline storage and recoverable mirror publication, independent of Blockly/Angular. */
export class AbsBaselineStore {
  private readonly scope: AbsIdentityMap['scope'];
  // An operation can reuse a verified generation for map repair and publication.
  // Every hit still checks exact immutable file bytes; live CAS and scope checks remain mandatory.
  private readonly verified = new Map<string, { text: string; record: GenerationRecord; pointer: GenerationPointer }>();
  private selectedMode?: AbsWorkspaceMode;

  constructor(private readonly port: AbsSyncStoragePort, scope: AbsIdentityMap['scope'], private readonly reuseVerifiedRecords = false) {
    this.scope = { ...scope };
  }

  async workspaceMode(storage: Pick<AbsSyncStorageAccess, 'read'> = this.port): Promise<AbsWorkspaceMode> {
    const mode = await readAbsWorkspaceMode(storage);

    if (this.selectedMode !== undefined && this.selectedMode !== mode)
      throw new AbsSyncError('ABS_WORKSPACE_MODE_CHANGED', 'The selected project execution mode changed; no fallback was selected.');

    return this.selectedMode = mode;
  }

  private async rememberVerified(generation: string, text: string, record: GenerationRecord) {
    const pointer: GenerationPointer = { schemaVersion: 1, generation, hash: await hashAbsText(text) };

    if (this.reuseVerifiedRecords) {
      // Callers cannot mutate verified evidence. Worker responses are detached JSON.
      const pending: any[] = [record, pointer];

      while (pending.length) {
        const value = pending.pop();

        if (!value || typeof value !== 'object' || Object.isFrozen(value)) continue;

        pending.push(...Object.values(value)); Object.freeze(value);
      }

      if (this.verified.size >= 2) this.verified.delete(this.verified.keys().next().value!);

      this.verified.set(generation, { text, record, pointer });
    }

    return { record, pointer };
  }

  async captureNativeDisk(): Promise<AbsDiskSnapshot> {
    if (await this.port.read('native-prepared.json') !== null)
      throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'A native program publication is pending.');
    return { abi: await this.port.read('project.abi'), abs: null, map: null };
  }

  async captureDisk(storage: Pick<AbsSyncStorageAccess, 'read'> = this.port): Promise<AbsDiskSnapshot> {
    await this.workspaceMode(storage);

    const [abi, abs, map] = await Promise.all([storage.read(ABI), storage.read(ABS), storage.read(MAP)]);

    await this.workspaceMode(storage);

    return { abi, abs, map };
  }

  /** Creates a generation only. Does not publish ABS, mark it ready, or save ABI. */
  async stage(input: AbsGenerationInput, expectedCommitted?: string | null, options: AbsStageOptions = {}): Promise<string> {
    return this.stageGeneration(input, expectedCommitted, options);
  }
  private async stageGeneration(input: AbsGenerationInput, expectedCommitted: string | null | undefined,
    { mergedCandidate = false, freshRoot = false, historyTarget }: AbsStageOptions & { freshRoot?: boolean }) {
    input = cloneProjectJson(input);

    this.assertScope(input.projection);
    await validateAbsProjection(input.projection);

    const generation = input.projection.map.generation;
    const key = absBaselineKey(generation);

    if (input.projection.map.baselineRef !== key) throw new AbsSyncError('ABS_MAP_INVALID', 'Baseline reference must be derived by the host.');

    if ((input.mode === 'import' && (typeof input.abi !== 'string' || typeof input.inputAbs !== 'string'))
      || (input.mode === 'export' && input.abi !== null) || !['import', 'export'].includes(input.mode)) {
      throw new AbsSyncError('ABS_GENERATION_INVALID', 'Invalid save/export generation.');
    }

    const savedAbi = input.mode === 'import' ? input.abi : input.expected.abi;

    if (input.metadataOnly && (input.mode !== 'import' || input.abi !== input.expected.abi
      || input.projection.abs !== input.expected.abs && !(input.draftBaseGeneration && input.authorIntent))) {
      throw new AbsSyncError('ABS_GENERATION_INVALID', 'A metadata-only recovery must preserve exact saved ABI and ABS bytes.');
    }

    const savedHash = savedAbi === null ? null : await hashAbsText(absJson(JSON.parse(savedAbi)));

    if (input.projection.map.savedAbiHash !== savedHash) throw new AbsSyncError('ABS_MAP_INVALID', 'Saved ABI hash does not match the prepared save shape.');

    const expected = await this.hashDisk(input.expected);
    const mergedFrom = await this.mergedAuthorHash(input, expected.abs);

    await this.assertDraftArchive({ ...input, expected });

    if (input.recoveryArchive) await this.readRepairArchive(input.recoveryArchive);

    if (input.inputMap !== undefined && (typeof input.inputMap !== 'string' && input.inputMap !== null
      || await hashNullable(input.inputMap) !== expected.map)) throw new AbsSyncError('ABS_GENERATION_INVALID', 'Recovery map must retain the exact replaced bytes.');

    await this.port.withLock(async storage => {
      const workspaceMode = await this.workspaceMode(storage);

      if (input.authorIntent !== undefined && !['candidate', 'preserve'].includes(input.authorIntent)
        || (input.authorIntent === 'preserve' || mergedFrom) && workspaceMode !== 'project-v1'
        || historyTarget && (input.authorIntent !== 'preserve' || input.mode !== 'import'))

        throw new AbsSyncError('ABS_GENERATION_INVALID', 'Author preservation requires its project-v1 History publisher.');

      const previousPointer = await storage.read(COMMITTED);
      const previousCommitted = await hashNullable(previousPointer);

      if (expectedCommitted !== undefined && expectedCommitted !== previousCommitted) {
        throw new AbsSyncError('ABS_BASELINE_STALE', 'Committed generation changed before staging.');
      }

      let authorSource: AbsAuthorSourceRecord | undefined;

      if (workspaceMode === 'project-v1') {
        const predecessor = freshRoot || previousPointer === null ? null : this.parsePointer(previousPointer);
        const loaded = predecessor && await this.readGeneration(storage, predecessor.generation, true);

        if (loaded && absJson(loaded.pointer) !== absJson(predecessor)) throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Accepted predecessor checksum changed.');

        const previous = loaded?.record;
        const current = expected.abs;
        const accepted = input.authorIntent === 'candidate' && input.mode === 'import' && current === await hashNullable(input.inputAbs);

        const clean = freshRoot || current === null || current === await hashNullable(previous?.projection.abs ?? null)
          || !!previous?.authorSource && previous.authorSource.disposition !== 'preserved' && current === previous.authorSource.hash;

        const disposition = input.authorIntent === 'preserve' ? 'preserved' : accepted ? (mergedCandidate ? 'refreshed' : 'accepted')
          : clean || mergedFrom ? 'refreshed' : 'preserved';

        authorSource = { version: 1, inputHash: current, disposition,
          hash: disposition === 'refreshed' ? await hashAbsText(input.projection.abs) : current,
          ...(mergedFrom ? { mergedFrom } : {}) };
      }

      const restoredAuthor = historyTarget && await this.findRestoredAuthor(previousPointer, input.projection, historyTarget, storage);

      const record: GenerationRecord = { ...input, schemaVersion: 1, expected,
        ...(authorSource ? { workspaceMode: 'project-v1', authorSource } : {}),
        ...(restoredAuthor ? { restoredAuthor } : {}),
        previousCommitted, ...(freshRoot ? {} : { previousPointer }) };

      if (input.metadataOnly && input.projection.abs !== input.expected.abs && !metadataPreservesAuthor(record))
        throw new AbsSyncError('ABS_GENERATION_INVALID', 'A metadata-only recovery must preserve the exact author ABS.');

      const { projection, abi, ...journal } = record;
      const { generation, baselineRef, scope, savedAbiHash } = projection.map;

      const content = absJson({ ...journal, schemaVersion: 2, snapshot: projection.abs,
        context: { generation, baselineRef, scope, savedAbiHash },
        abiRecipe: abi === null ? null : captureAbsAbiRecipe(projection, abi) });

      const existing = await storage.read(key);

      if (existing === content) { if (this.reuseVerifiedRecords) await this.rememberVerified(generation, content, record); return; }

      if (existing !== null || !await storage.replace(key, null, content)) {
        throw new AbsSyncError('ABS_GENERATION_EXISTS', 'An immutable generation cannot be overwritten.');
      }

      if (this.reuseVerifiedRecords) await this.rememberVerified(generation, content, record);
    });

    return generation;
  }

  async load(generation: string): Promise<AbsProjection> {
    const projection = (await this.readGeneration(this.port, generation)).record.projection;

    assertCurrentAbsProjection(projection);

    return projection;
  }

  /** Original edit intent may predate a verified directory migration. Follow
   * committed predecessor checksums and permit scope edges only when the
   * successor was a byte-preserving metadata transaction. The immutable old
   * record remains untouched; this view never grants publication authority. */
  async loadIntent(generation: string): Promise<AbsProjection> {
    try { return await this.load(generation); }
    catch (error) { if (!(error instanceof AbsSyncError) || error.code !== 'ABS_SCOPE_INVALID') throw error; }

    const current = await this.port.read(COMMITTED);
    let text = current, successor: GenerationRecord | undefined, migrated = false;
    const seen = new Set<string>();

    while (text !== null) {
      const pointer = this.parsePointer(text), loaded = await this.readGeneration(this.port, pointer.generation, true);
      const record = loaded.record;

      if (seen.has(pointer.generation) || absJson(pointer) !== absJson(loaded.pointer)) {
        throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Intent ancestry checksum changed.');
      }

      seen.add(pointer.generation);

      if (!successor) this.assertScope(record.projection);

      else if (absJson(successor.projection.map.scope) !== absJson(record.projection.map.scope)) {
        const retainedDraft = successor.draftBaseGeneration === pointer.generation
          && successor.inputMap === absMapJson(record.projection.map) && successor.mode === 'import'
          && typeof successor.abi === 'string' && await hashNullable(successor.abi) === successor.expected.abi;

        if (successor.metadataOnly !== true && !retainedDraft || successor.projection.abs !== record.projection.abs
          || successor.projection.map.scope.pageId !== record.projection.map.scope.pageId) {
          throw new AbsSyncError('ABS_SCOPE_INVALID', 'Intent ancestry crossed an unverified scope change.');
        }

        migrated = true;
      }

      if (pointer.generation === generation) {
        if (!migrated || record.projection.map.scope.pageId !== this.scope.pageId) break;
        if (await this.port.read(COMMITTED) !== current) throw new AbsSyncError('ABS_BASELINE_STALE', 'Intent ancestry changed during location recovery.');

        const projection = record.projection;

        return reconstructAbsProjection(projection.workspace, { document: projection.document, contracts: projection.contracts,
          generation, baselineRef: projection.map.baselineRef, savedAbiHash: projection.map.savedAbiHash, scope: this.scope }, projection.abs);
      }

      if (record.previousPointer === undefined || await hashNullable(record.previousPointer) !== record.previousCommitted) break;

      successor = record; text = record.previousPointer;
    }

    if (await this.port.read(COMMITTED) !== current) throw new AbsSyncError('ABS_BASELINE_STALE', 'Intent ancestry changed during location recovery.');

    throw new AbsSyncError('ABS_SCOPE_INVALID', 'The original intent is not an ancestor of a verified location recovery.');
  }

  async readDerivedAbi(generation: string): Promise<string | null> {
    return (await this.readGeneration(this.port, generation, true)).record.abi;
  }

  /** Check only the original staged input retained after an interrupted apply.
   * An immutable generation record is not evidence that it was published. */
  async matchesRestoredApplicationStage(storage: Pick<AbsSyncStorageAccess, 'read'>, evidence: Awaited<ReturnType<typeof generationEvidence>>,
    inputAbs: string, disk: AbsDiskSnapshot, committed: string): Promise<boolean> {
    const { record } = await this.readGeneration(storage, evidence.binding.generation);

    return record.mode === 'import' && record.inputAbs === inputAbs && record.abi !== null
      && record.previousPointer === committed && record.previousCommitted === await hashAbsText(committed)
      && absJson(record.expected) === absJson(await this.hashDisk(disk))
      && absJson(await generationEvidence(record.projection, record.abi)) === absJson(evidence);
  }

  /** Read the exact accepted input, including a History publication that proved
   * its target carried that input's program. A preserved draft grants nothing. */

  async readAcceptedAuthorInput(generation: string): Promise<string | null> {
    const accepted = await this.inspectCommittedAncestor(generation);

    if (!accepted) return null;

    const loaded = await this.readGeneration(this.port, generation);
    const record = loaded.record;

    if (accepted.pointerHash !== await hashAbsText(absJson(loaded.pointer))
      || accepted.projection.abs !== record.projection.abs || accepted.abi !== record.abi)

      throw new AbsSyncError('ABS_BASELINE_STALE', 'The exact accepted input changed during observation.');

    return record.restoredAuthor ? this.restoredAuthorInput(record, this.port) : this.acceptedAuthorInput(record);
  }

  private async acceptedAuthorInput(record: GenerationRecord): Promise<string | null> {
    const author = record.authorSource;

    if (record.workspaceMode !== 'project-v1' || record.mode !== 'import' || record.authorIntent !== 'candidate'
      || author?.disposition !== 'accepted' || typeof record.inputAbs !== 'string') return null;

    if (author.hash !== author.inputHash || author.hash !== record.expected.abs
      || await hashAbsText(record.inputAbs) !== author.hash)

      throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'The exact accepted author input hash changed.');

    return record.inputAbs;
  }

  private async restoredAuthorInput(record: GenerationRecord, storage: Pick<AbsSyncStorageAccess, 'read'>): Promise<string | null> {
    const reference = record.restoredAuthor;

    if (!reference) return null;

    const origin = await this.readGeneration(storage, reference.generation, true);

    if (await hashAbsText(absJson(origin.pointer)) !== reference.pointerHash
      || !this.sameAuthorProgram(origin.record.projection, record.projection))
      throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'The restored author origin changed.');

    return this.acceptedAuthorInput(origin.record);
  }

  private async findRestoredAuthor(head: string | null, projection: AbsProjection, target: AbsHistoryAuthorTarget,
    storage: Pick<AbsSyncStorageAccess, 'read'>): Promise<GenerationRecord['restoredAuthor']> {
    const matchesHistoryTarget = sameAbsProgram(target.document, projection.document);
    let semanticOrigin: { reference: NonNullable<GenerationRecord['restoredAuthor']>; authorHash: string } | undefined;
    let ambiguousOrigin = false;

    try {
      for await (const { record, text } of this.committedLineage(head, storage)) {
        if (!this.sameAuthorProgram(record.projection, projection)) continue;

        const source = target.format === 'abi' ? record.abi : record.projection.abs;
        const exactTarget = source === target.source;

        if (!exactTarget && (!matchesHistoryTarget || ambiguousOrigin)) continue;

        if (await this.acceptedAuthorInput(record) !== null) {
          const reference = { generation: record.projection.map.generation, pointerHash: await hashAbsText(absJson(this.parsePointer(text))) };

          if (exactTarget) return reference;

          const authorHash = record.authorSource!.hash;

          if (!semanticOrigin) semanticOrigin = { reference, authorHash };
          else if (semanticOrigin.authorHash !== authorHash) ambiguousOrigin = true;
        } else if (exactTarget && record.restoredAuthor && await this.restoredAuthorInput(record, storage) !== null) {
          return record.restoredAuthor;
        }
      }

      // Working snapshots may differ from a committed projection in layout.
      // Their author is unambiguous only if all equivalent accepted inputs agree.
      if (!ambiguousOrigin) return semanticOrigin?.reference;
    } catch (error) {
      // Restoring a verified program does not depend on optional older author history.
      if (!(error instanceof AbsSyncError) || !['ABS_BASELINE_CORRUPT', 'ABS_BASELINE_MISSING'].includes(error.code)) throw error;
    }

    return undefined;
  }

  private sameAuthorProgram(a: AbsProjection, b: AbsProjection): boolean {
    return absJson(a.map.scope) === absJson(b.map.scope) && sameAbsProgram(a.document, b.document);
  }

  async readArchivedDraft(generation: string): Promise<{ generation: string; baseGeneration: string | null;
    origin?: 'initial-baseline' | 'legacy-mirrors'; abs: string; hash: string; bytes: number }> {
    const { record } = await this.readGeneration(this.port, generation, true);

    if (record.projection.map.scope.projectKey !== this.scope.projectKey)
      throw new AbsSyncError('ABS_SCOPE_INVALID', 'Archived draft belongs to a different project.');

    const legacy = record.legacyMirrorArchive === true && record.expected.abs !== null;

    const initial = !record.draftBaseGeneration && record.previousCommitted === null && record.expected.map === null
      && record.expected.abs !== null && typeof record.inputAbs === 'string'
      && await hashAbsText(record.inputAbs) === record.expected.abs;

    if (!record.draftBaseGeneration && !initial && !legacy) throw new AbsSyncError('ABS_DRAFT_ARCHIVE_MISSING', 'This generation is not an archived draft.');

    return { generation, baseGeneration: record.draftBaseGeneration ?? null,
      ...(legacy ? { origin: 'legacy-mirrors' as const } : initial ? { origin: 'initial-baseline' as const } : {}), abs: record.inputAbs!,
      hash: record.expected.abs!, bytes: new TextEncoder().encode(record.inputAbs!).byteLength };
  }

  /** Exact originals are durable before any replacement of user-visible mirrors. */
  async archiveRepair(generation: string, expected: AbsDiskSnapshot, pointerHash: string,
    workspace: string, repairToken: string, assertCurrent: () => void, resolution?: AbsViewResolutionRecord,
    programDrift?: AbsProgramDriftObservation): Promise<AbsRecoveryArchive> {
    absBaselineKey(generation);

    resolution = resolution && { ...resolution };

    if (resolution && (!/^sha256:[a-f0-9]{64}$/.test(resolution.token) || resolution.token !== repairToken
      || !['keep_view', 'replace_view'].includes(resolution.choice) || resolution.inputAbiHash !== await hashNullable(expected.abi))) {
      throw new AbsSyncError('ABS_RECOVERY_ARCHIVE_INVALID', 'Invalid view resolution archive binding.');
    }

    return this.port.withLock(async storage => {
      assertCurrent();

      if (await storage.read(PREPARED) !== null) throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'Recover the existing transaction before repair.');

      const pointer = await storage.read(COMMITTED);

      if (await hashNullable(pointer) !== pointerHash || absJson(await this.captureDisk(storage)) !== absJson(expected)) {
        throw new AbsSyncError('ABS_REPAIR_STALE', 'Repair inputs changed; inspect again.');
      }

      if (!pointer) throw new AbsSyncError('ABS_BASELINE_MISSING', 'Repair requires the inspected baseline.');

      const previous = this.parsePointer(pointer);
      const baseline = await storage.read(absBaselineKey(previous.generation));

      if (baseline === null || await hashAbsText(baseline) !== previous.hash) {
        throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Original baseline changed before archival.');
      }

      const content = absJson({ schemaVersion: 1, generation, authority: 'workspace', repairToken, scope: this.scope,
        disk: expected, committed: { pointer, baseline }, workspace, ...(resolution ? { resolution } : {}),
        ...(programDrift ? { programDrift } : {}) });

      const key = `recoveries/${generation}.json`;

      assertCurrent();

      if (!await storage.replace(key, null, content)) throw new AbsSyncError('ABS_RECOVERY_ARCHIVE_CONFLICT', 'Repair archive already exists.');

      const file = async (text: string | null) => ({ hash: await hashNullable(text), bytes: text === null ? 0 : new TextEncoder().encode(text).byteLength });

      const files = { abi: await file(expected.abi), abs: await file(expected.abs), map: await file(expected.map),
        committed: await file(pointer), baseline: await file(baseline) };

      assertCurrent();

      return { generation, key, hash: await hashAbsText(content), files, draft: files.abs, ...(resolution ? { resolution } : {}) };
    });
  }

  async readRepair(generation: string) {
    const { archive, recoveryArchive } = await this.inspectRepair(generation);
    const abs = archive.disk.abs as string | null;

    return { authority: 'workspace' as const, recoveryArchive,
      draft: { abs, hash: await hashNullable(abs), bytes: abs === null ? 0 : new TextEncoder().encode(abs).byteLength } };
  }

  async inspectRepair(generation: string) {
    const { record } = await this.readGeneration(this.port, generation);

    if (!record.recoveryArchive) throw new AbsSyncError('ABS_RECOVERY_ARCHIVE_MISSING', 'This generation has no repair archive.');

    const archive = await this.readRepairArchive(record.recoveryArchive);
    const file = async (text: string | null) => ({ hash: await hashNullable(text), bytes: text === null ? 0 : new TextEncoder().encode(text).byteLength });

    const files = { abi: await file(archive.disk.abi), abs: await file(archive.disk.abs), map: await file(archive.disk.map),
      committed: await file(archive.committed.pointer), baseline: await file(archive.committed.baseline) };

    return { archive, recoveryArchive: { generation, ...record.recoveryArchive, files, draft: files.abs,
      ...(archive.resolution ? { resolution: archive.resolution as AbsViewResolutionRecord } : {}) } };
  }

  private async readRepairArchive(reference: { key: string; hash: string }) {
    if (!/^recoveries\/[A-Za-z0-9_-]{1,96}\.json$/.test(reference.key) || !/^sha256:[a-f0-9]{64}$/.test(reference.hash)) {
      throw new AbsSyncError('ABS_RECOVERY_ARCHIVE_INVALID', 'Invalid recovery archive reference.');
    }

    const content = await this.port.read(reference.key);

    if (content === null || await hashAbsText(content) !== reference.hash) {
      throw new AbsSyncError('ABS_RECOVERY_ARCHIVE_INVALID', 'Recovery archive is missing or changed.');
    }

    const value = JSON.parse(content);

    if (value.schemaVersion !== 1 || value.authority !== 'workspace' || !/^sha256:[a-f0-9]{64}$/.test(value.repairToken) || !value.disk
      || !['abi', 'abs', 'map'].every(key => value.disk[key] === null || typeof value.disk[key] === 'string')
      || typeof value.committed?.pointer !== 'string' || typeof value.committed?.baseline !== 'string'
      || typeof value.workspace !== 'string') throw new AbsSyncError('ABS_RECOVERY_ARCHIVE_INVALID', 'Invalid archived repair inputs.');

    if (value.resolution && (Object.keys(value.resolution).sort().join(',') !== 'choice,inputAbiHash,token'
      || value.resolution.token !== value.repairToken || !['keep_view', 'replace_view'].includes(value.resolution.choice)
      || value.resolution.inputAbiHash !== await hashNullable(value.disk.abi))) {
      throw new AbsSyncError('ABS_RECOVERY_ARCHIVE_INVALID', 'Invalid archived view resolution.');
    }

    return value;
  }

  private async assertDraftArchive(record: Pick<AbsGenerationInput, 'mode' | 'inputAbs' | 'inputMap' | 'draftBaseGeneration' | 'legacyMirrorArchive' | 'expected'>) {
    if (record.legacyMirrorArchive !== undefined) {
      if (record.legacyMirrorArchive !== true || record.draftBaseGeneration !== undefined
        || record.expected.abs === null || typeof record.inputAbs !== 'string' || record.inputMap === undefined
        || await hashAbsText(record.inputAbs) !== record.expected.abs || await hashNullable(record.inputMap) !== record.expected.map) {
        throw new AbsSyncError('ABS_GENERATION_INVALID', 'Legacy mirror archival must retain the exact displaced source and sidecar.');
      }
    }

    if (record.draftBaseGeneration === undefined) return;

    absBaselineKey(record.draftBaseGeneration);

    if (!['export', 'import'].includes(record.mode) || typeof record.inputAbs !== 'string' || typeof record.inputMap !== 'string'
      || await hashAbsText(record.inputAbs) !== record.expected.abs
      || JSON.parse(record.inputMap).generation !== record.draftBaseGeneration) {
      throw new AbsSyncError('ABS_GENERATION_INVALID', 'Draft archive must retain the exact source bytes and original generation map.');
    }
  }

  /** The host pointer, not an edited public map, selects the authoritative baseline. */
  async loadCommitted(): Promise<AbsProjection | null> {
    const committed = await this.inspectCommitted();

    if (committed) this.assertScope(committed.projection);
    if (committed) assertCurrentAbsProjection(committed.projection);

    return committed?.projection ?? null;
  }
  /** Cross-scope, checksum-verified diagnosis only. Does not authorize load/apply/recovery. */
  async inspectCommitted(): Promise<{ projection: AbsProjection; pointerHash: string } | null> {
    const snapshot = await this.readCommittedSnapshot();

    return snapshot ? { projection: snapshot.projection, pointerHash: snapshot.pointerHash } : null;
  }

  /** Background consumers pin one immutable committed record. In-progress
   * mirror replacement cannot splice a new ABI into an older ABS/map pair. */

  async readCommittedSnapshot(): Promise<AbsCommittedProgramSnapshot | null> {
    const text = await this.port.read(COMMITTED);

    if (text === null) return null;

    const pointer = this.parsePointer(text);
    const loaded = await this.readGeneration(this.port, pointer.generation, true);

    if (absJson(pointer) !== absJson(loaded.pointer)) throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Committed baseline checksum mismatch.');
    if (await this.port.read(COMMITTED) !== text) throw new AbsSyncError('ABS_BASELINE_STALE', 'Committed generation changed during capture.');

    return { projection: loaded.record.projection, abi: loaded.record.abi, pointerHash: await hashAbsText(text),
      ...(loaded.record.workspaceMode ? { workspaceMode: loaded.record.workspaceMode, authorSource: loaded.record.authorSource } : {}) };
  }

  /** Recreate a missing derived head from the saved ABI. No prior generation is a source of this write. */
  async ensureSavedProjection(project: (abi: string) => Promise<AbsProjection>,
    writerIdle: (port: AbsSyncStoragePort) => Promise<boolean>, guard: () => void) {
    const read = async (store: AbsBaselineStore) => {
      try { return await store.readCommittedSnapshot(); }
      catch (error) {
        if (!(error instanceof AbsSyncError) || !['ABS_BASELINE_MISSING', 'ABS_BASELINE_CORRUPT'].includes(error.code)) throw error;

        return null;
      }
    };

    const existing = await read(this);

    if (existing || await this.workspaceMode() !== 'project-v1') return existing;

    return this.port.withLock(async storage => {
      const port: AbsSyncStoragePort = { ...this.port, read: key => storage.read(key), withLock: operation => operation(storage) };
      const locked = new AbsBaselineStore(port, this.scope, true);
      const current = await read(locked);

      if (current) return current;

      if (await locked.workspaceMode() !== 'project-v1' || await storage.read(PREPARED) !== null || !await writerIdle(port))
        throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'A current writer owns this projection.');

      const expected = await locked.captureDisk(storage);

      if (expected.abi === null) return null;

      const projection = await project(expected.abi);

      guard();

      let keepDraft = expected.abs !== null;

      if (expected.abs !== null) {
        try { keepDraft = splitAbsState(expected.abs).program !== splitAbsState(projection.abs).program; }
        catch (error) { if (!(error instanceof AbsSyncError) || error.code !== 'ABS_STATE_INVALID') throw error; }
      }

      const generation = await locked.stageGeneration({ projection, expected, mode: 'import', abi: expected.abi,
        inputAbs: expected.abs ?? projection.abs, ...(keepDraft ? { authorIntent: 'preserve' as const } : {}) },
        await hashNullable(await storage.read(COMMITTED)), { freshRoot: true });

      // The input ABI is already durable. commit checks its exact bytes before publishing the map and index.
      const result = await locked.commit(generation, guard, async () => { guard(); });

      if (result.status !== 'COMMITTED') throw new AbsSyncError('ABS_DISK_CONFLICT', result.error ?? 'Project changed during projection refresh.');

      return locked.readCommittedSnapshot();
    });
  }

  /** Read-only evidence for a named source already merged into the committed lineage. */
  async observeMergedAuthor(snapshot: AbsCommittedProgramSnapshot, sourceHashes: readonly string[], author: string | null,
    assertCurrent: () => void = () => {}): Promise<AbsMergedAuthorObservation | null> {
    if (!sourceHashes.length || author === null || snapshot.abi === null
      || snapshot.projection.map.scope.projectKey !== this.scope.projectKey
      || await this.workspaceMode() !== 'project-v1') return null;

    const head = await this.port.read(COMMITTED);

    if (head === null || await hashAbsText(head) !== snapshot.pointerHash || await this.port.read(PREPARED) !== null) return null;

    const map = absMapJson(snapshot.projection.map);

    const sameDisk = async () => {
      const disk = await this.captureDisk();

      return disk.abi === snapshot.abi && disk.abs === author && disk.map === map;
    };

    if (!await sameDisk()) return null;

    const requested = new Set(sourceHashes), accepted = snapshot.projection.abs, dirty = author !== accepted;

    for await (const { record } of this.committedLineage(head)) {
      assertCurrent();

      if (record.projection.map.scope.projectKey !== this.scope.projectKey) return null;

      const source = record.authorSource;

      if (!source?.mergedFrom || !requested.has(source.mergedFrom)) continue;
      if (!await sameDisk() || await this.port.read(PREPARED) !== null || await this.port.read(COMMITTED) !== head) return null;

      assertCurrent();

      return { version: 1, mergedFrom: source.mergedFrom, ...(dirty ? { acceptedAbs: accepted } : {}) };
    }

    return null;
  }

  private async mergedAuthorHash(input: Pick<AbsGenerationInput, 'mode' | 'authorIntent' | 'mergedAuthor' | 'inputAbs'>,
    expectedHash: string | null): Promise<string | undefined> {
    if (input.mergedAuthor === undefined) return undefined;

    if (input.mode !== 'import' || input.authorIntent !== 'candidate' || typeof input.mergedAuthor !== 'string'
      || input.mergedAuthor === input.inputAbs || !expectedHash || await hashAbsText(input.mergedAuthor) !== expectedHash) {
      throw new AbsSyncError('ABS_GENERATION_INVALID', 'The merged author must be the exact separate public input.');
    }

    return expectedHash;
  }

  /** The accepted semantic output and the author's current draft are separate
   * facts in project-v1. ABI/map still have to match the exact generation. */
  async matchesAcceptedDisk(snapshot: Pick<AbsCommittedProgramSnapshot, 'projection' | 'abi'>, disk: AbsDiskSnapshot): Promise<boolean> {
    const mode = await this.workspaceMode();

    return disk.abi === snapshot.abi && disk.map === absMapJson(snapshot.projection.map)
      && (mode === 'project-v1' || disk.abs === snapshot.projection.abs);
  }
  async acceptedSourceProof(generation: string, storage: Pick<AbsSyncStorageAccess, 'read'> = this.port,
    allowHistorical = false): Promise<AbsAcceptedSourceProof | undefined> {
    if (await this.workspaceMode(storage) !== 'project-v1') return undefined;

    const loaded = await this.readGeneration(storage, generation, true);

    if (!this.port.attachment) return undefined;

    const pointer = await storage.read(COMMITTED);
    const current = pointer === absJson(loaded.pointer);

    if (!current && (!allowHistorical || !await this.inspectCommittedAncestor(generation))) return undefined;

    const author = await storage.read(ABS), authorHash = await hashNullable(author);
    const binding = (await generationEvidence(loaded.record.projection, loaded.record.abi)).binding;

    if (await storage.read(COMMITTED) !== pointer) throw new AbsSyncError('ABS_BASELINE_STALE', 'Accepted source changed during observation.');

    return { version: 1, workspaceMode: 'project-v1', attachment: this.port.attachment, binding,
      committedHash: await hashAbsText(absJson(loaded.pointer)), authorSource: { path: 'project.abs', hash: authorHash,
        bytes: author === null ? null : new TextEncoder().encode(author).byteLength,
        // Migration selects the author engine without rewriting the immutable
        // accepted predecessor. An older generation has no author disposition;
        // only exact equality to its normalized source can establish clean.
        pending: !current || (loaded.record.authorSource
          ? loaded.record.authorSource.disposition === 'preserved' || authorHash !== loaded.record.authorSource.hash
          : authorHash !== await hashAbsText(loaded.record.projection.abs)) } };
  }

  /** Repair only a derived map of the same verified saved source. This does
   * not create a generation, acknowledge an edit or replace a retained request.
   * The damaged bytes remain in the existing recovery archive before CAS. */
  async restoreCommittedMap(assertCurrent: () => void,
    observed?: { disk: AbsDiskSnapshot; pointerHash: string; inactiveOperation?: { text: string | null } }): Promise<{ changed: boolean; generation: string }> {
    let selected: AbsCommittedProgramSnapshot | null;

    try { selected = await this.readCommittedSnapshot(); }

    catch (error) {
      if (!(error instanceof AbsSyncError) || !['ABS_BASELINE_CORRUPT', 'ABS_BASELINE_MISSING'].includes(error.code)) throw error;

      throw new AbsSyncError('ABS_MAP_REPAIR_UNPROVEN', 'The saved source requires its existing complete recovery path.');
    }

    assertCurrent();

    if (!selected || selected.abi === null || selected.projection.map.scope.projectKey !== this.scope.projectKey
      || this.scope.pageId && selected.projection.map.scope.pageId !== this.scope.pageId) {
      throw new AbsSyncError('ABS_MAP_REPAIR_UNPROVEN', 'No complete saved source proves this map cache.');
    }

    const map = absMapJson(selected.projection.map), generation = selected.projection.map.generation;

    return this.port.withLock(async storage => {
      assertCurrent();

      const pointer = await storage.read(COMMITTED), disk = await this.captureDisk(storage);
      const inactiveOperation = observed?.inactiveOperation;
      const sameOperation = async () => !inactiveOperation || await storage.read('operation.json') === inactiveOperation.text;

      if (pointer === null || await hashAbsText(pointer) !== selected.pointerHash
        || disk.abi !== selected.abi || (await this.workspaceMode(storage) !== 'project-v1' && disk.abs !== selected.projection.abs && !inactiveOperation)
        || !await sameOperation()
        || await storage.read(PREPARED) !== null
        || observed && (observed.pointerHash !== selected.pointerHash || absJson(observed.disk) !== absJson(disk))) {
        throw new AbsSyncError('ABS_MAP_REPAIR_UNPROVEN', 'Source or original observation changed; no map was replaced.');
      }

      if (disk.map === map) return { changed: false, generation };

      const archive = absJson({ version: 1, kind: 'derived-map', generation,
        pointerHash: selected.pointerHash, map: disk.map });

      const key = `recoveries/map-${(await hashAbsText(archive)).slice(7)}.json`;
      const previous = await storage.read(key);

      if (previous !== null && previous !== archive || previous === null && !await storage.replace(key, null, archive)) {
        throw new AbsSyncError('ABS_DISK_CONFLICT', 'Could not preserve the original derived map.');
      }

      assertCurrent();

      if (await storage.read(COMMITTED) !== pointer || await storage.read(PREPARED) !== null
        || !await sameOperation()
        || absJson(await this.captureDisk(storage)) !== absJson(disk)) {
        throw new AbsSyncError('ABS_DISK_CONFLICT', 'Source changed before derived map restoration.');
      }

      if (!await storage.replace(MAP, await hashNullable(disk.map), map)) {
        throw new AbsSyncError('ABS_DISK_CONFLICT', 'Map changed during derived cache restoration.');
      }

      assertCurrent();

      if (await storage.read(COMMITTED) !== pointer || await storage.read(PREPARED) !== null
        || !await sameOperation()
        || absJson(await this.captureDisk(storage)) !== absJson({ ...disk, map })) {
        throw new AbsSyncError('ABS_COMMIT_UNCERTAIN', 'Derived map restoration requires a fresh source observation.');
      }

      return { changed: true, generation };
    });
  }

  /** A verified successor's CAS predecessor proves a historical commit even
   * when its response was lost before the operation receipt was sealed. */
  async inspectCommittedAncestor(generation: string): Promise<{ projection: AbsProjection; pointerHash: string; abi: string | null } | null> {
    return this.findCommittedGeneration(record => record.projection.map.generation === generation);
  }

  /** Authenticate an exact preimage left by a legacy writer without attributing
   * any subsequent generation or source outcome to that writer. No writes. */
  async hasCommittedPreimage(source: { disk: AbsDiskSnapshot; committed: string | null }): Promise<boolean> {
    const initial = await this.port.read(COMMITTED);

    if (source.committed !== null) {
      const pointer = this.parsePointer(source.committed);
      const original = await this.readGeneration(this.port, pointer.generation, true);

      if (absJson(pointer) !== absJson(original.pointer) || original.record.projection.map.scope.projectKey !== this.scope.projectKey
        || original.record.abi !== source.disk.abi || absMapJson(original.record.projection.map) !== source.disk.map) return false;
    }

    if (initial === source.committed) return absJson(await this.captureDisk()) === absJson(source.disk)
      && await this.port.read(COMMITTED) === initial;

    const [expected, previousHash] = await Promise.all([this.hashDisk(source.disk), hashNullable(source.committed)]);

    const successor = await this.findCommittedGeneration(record => record.previousPointer === source.committed
      && record.previousCommitted === previousHash && absJson(record.expected) === absJson(expected)
      && record.projection.map.scope.projectKey === this.scope.projectKey);

    return successor !== null && await this.port.read(COMMITTED) === initial;
  }

  /** A retained History sidecar may still name an earlier accepted program.
   * Only bytes witnessed by a publication can explain this divergence. */
  async hasPublishedHistoryAuthor(source: string): Promise<boolean> {
    return (await this.findCommittedGeneration(record => record.projection.map.scope.projectKey === this.scope.projectKey
      && (record.projection.abs === source || record.authorSource?.disposition === 'accepted' && record.inputAbs === source))) !== null;
  }

  private async findCommittedGeneration(matches: (record: GenerationRecord) => boolean): Promise<AbsCommittedProgramSnapshot | null> {
    const current = await this.port.read(COMMITTED);

    for await (const { record, text } of this.committedLineage(current)) {
      if (matches(record)) {
        if (await this.port.read(COMMITTED) !== current) throw new AbsSyncError('ABS_BASELINE_STALE', 'Committed generation changed during historical observation.');

        return { projection: record.projection, pointerHash: await hashAbsText(text), abi: record.abi };
      }
    }

    if (await this.port.read(COMMITTED) !== current) throw new AbsSyncError('ABS_BASELINE_STALE', 'Committed generation changed during historical observation.');

    return null;
  }

  private async *committedLineage(head: string | null, storage: Pick<AbsSyncStorageAccess, 'read'> = this.port) {
    const seen = new Set<string>();

    for (let text = head; text !== null;) {
      const pointer = this.parsePointer(text);

      if (seen.has(pointer.generation)) throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Cyclic committed generation lineage.');

      seen.add(pointer.generation);

      const { record, pointer: actual } = await this.readGeneration(storage, pointer.generation, true);

      if (absJson(pointer) !== absJson(actual)) throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Historical committed generation checksum mismatch.');

      yield { record, text };

      const previous: string | null | undefined = record.previousPointer;

      if (previous === undefined) return;
      if (await hashNullable(previous) !== record.previousCommitted) throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Historical predecessor pointer changed.');

      text = previous;
    }
  }

  /** Verify a metadata-only successor chain. This is an observation of saved
   * source identity, never a permission to replace a native view or candidate. */
  async isMetadataOnlyContinuation(previousPointer: string | null, abi: string): Promise<boolean> {
    const current = await this.port.read(COMMITTED), sourceHash = await hashAbsText(abi);
    let text = current, verified = true;
    const seen = new Set<string>();

    while (text !== null && text !== previousPointer) {
      const pointer = this.parsePointer(text), loaded = await this.readGeneration(this.port, pointer.generation, true);
      const record = loaded.record;

      if (seen.has(pointer.generation)) throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Cyclic committed metadata lineage.');

      seen.add(pointer.generation);

      if (absJson(pointer) !== absJson(loaded.pointer) || record.metadataOnly !== true || record.mode !== 'import'
        || record.abi !== abi || record.expected.abi !== sourceHash
        || record.expected.abs !== await hashAbsText(record.projection.abs) && !metadataPreservesAuthor(record)
        || record.projection.map.scope.projectKey !== this.scope.projectKey || record.previousPointer === undefined
        || await hashNullable(record.previousPointer) !== record.previousCommitted) { verified = false; break; }

      text = record.previousPointer;
    }

    if (await this.port.read(COMMITTED) !== current) throw new AbsSyncError('ABS_BASELINE_STALE', 'Metadata recovery lineage changed during observation.');

    return verified && current !== previousPointer && text === previousPointer;
  }

  /** Read-only diagnosis. A pending journal is never interpreted as permission to replay ABI. */
  async inspectPending(): Promise<(AbsPublishResult & { mode: 'import' | 'export' }) | null> {
    const text = await this.port.read(PREPARED);

    if (text === null) return null;

    if (this.isRestoration(text)) {
      const state = await this.readRestoration(this.port, text);
      const disk = await this.captureDisk();

      return { ...this.restorationPublication(state, disk, 'MIRROR_PENDING'), mode: 'import' };
    }

    const pointer = this.parsePointer(text);
    const { record, pointer: actual } = await this.readGeneration(this.port, pointer.generation);

    if (absJson(pointer) !== absJson(actual)) throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Prepared baseline checksum mismatch.');

    const result = await this.classifyFailure(this.port, record, 'Pending generation requires explicit recovery.');

    if (await this.port.read(PREPARED) !== text) throw new AbsSyncError('ABS_BASELINE_STALE', 'Pending generation changed during inspection.');

    return { ...result, mode: record.mode };
  }

  /** Exact journal authority, not general permission to reset the project or its editor. */
  inspectJournalRecovery(): Promise<AbsJournalRecovery | null> {
    return this.port.withLock(storage => this.describeJournalRecovery(storage));
  }

  /** Check the prepared and predecessor bytes against an authenticated original request. */
  async inspectBoundJournalRecovery(source: { disk: AbsDiskSnapshot; committed: string; candidate?: string;
    native?: AbsGenerationEvidence }): Promise<AbsJournalRecovery | null> {
    const offered = await this.describeJournalRecovery(this.port);

    if (!offered || offered.scope.projectKey !== this.scope.projectKey || offered.scope.pageId !== this.scope.pageId) return null;

    const { record } = await this.readGeneration(this.port, offered.generation, true);
    const original = this.parsePointer(source.committed), previous = await this.readGeneration(this.port, original.generation, true);

    if (source.native && (!record.abi || absJson(source.native) !== absJson(await generationEvidence(record.projection, record.abi)))) return null;

    const author = record.authorSource;
    const preserved = source.native && record.authorIntent === 'preserve' && author?.disposition === 'preserved';

    if (preserved && (source.disk.abs === null || author.hash !== record.expected.abs
      || author.inputHash !== record.expected.abs || await this.port.read('project.abs') !== source.disk.abs)) return null;

    if (record.mode !== 'import' || record.previousPointer !== source.committed
      || record.previousCommitted !== await hashAbsText(source.committed)
      || absJson(record.expected) !== absJson(await this.hashDisk(source.disk))
      || (source.candidate !== undefined && record.inputAbs !== source.candidate)
      || absJson(previous.pointer) !== absJson(original)
      || previous.record.projection.map.scope.projectKey !== this.scope.projectKey
      || previous.record.projection.map.scope.pageId !== this.scope.pageId
      || source.disk.abi === null || source.disk.abi !== previous.record.abi
      || source.disk.abs !== (previous.record.authorSource?.disposition === 'accepted' ? previous.record.inputAbs : previous.record.projection.abs)
        && ((record.workspaceMode ?? 'overlay-v1') !== 'project-v1' || !preserved && source.disk.abs !== source.candidate)
      || source.disk.map !== absMapJson(previous.record.projection.map)
      || await this.workspaceMode(this.port) !== (record.workspaceMode ?? 'overlay-v1')) return null;

    return offered;
  }

  private async describeJournalRecovery(storage: Pick<AbsSyncStorageAccess, 'read'>): Promise<AbsJournalRecovery | null> {
    const prepared = await storage.read(PREPARED);

    if (prepared === null) return null;

    const pointer = this.parsePointer(prepared), loaded = await this.readGeneration(storage, pointer.generation, true);

    if (absJson(pointer) !== absJson(loaded.pointer)) throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Prepared baseline checksum mismatch.');

    const { record } = loaded, disk = await this.captureDisk(storage), hashes = await this.hashDisk(disk);
    const committed = await storage.read(COMMITTED), committedHash = await hashNullable(committed);

    if (committed !== prepared && committedHash !== record.previousCommitted) return null;

    const action = absJson(hashes) === absJson(record.expected) ? 'abandon' : 'recover';

    if (action === 'recover' && (record.mode === 'import' ? disk.abi !== record.abi : hashes.abi !== record.expected.abi)) return null;

    if (![[disk.abs, record.projection.abs, hashes.abs, record.expected.abs],
      [disk.map, absMapJson(record.projection.map), hashes.map, record.expected.map]].every(([current, output, actual, expected]) => current === output || actual === expected)) return null;

    const scope = record.projection.map.scope;

    const token = await hashAbsText(absJson({ version: 1, action, scope,
      generation: pointer.generation, preparedHash: await hashAbsText(prepared), baselineHash: pointer.hash,
      committedHash, hashes }));

    return { action, generation: pointer.generation, token, scope: { ...scope } };
  }

  private async assertJournalRecovery(storage: AbsSyncStorageAccess, action: 'recover' | 'abandon',
    generation: string | undefined, token: string): Promise<void> {
    const offered = await this.describeJournalRecovery(storage);

    if (!offered || offered.action !== action || offered.generation !== generation || offered.token !== token) {
      throw new AbsSyncError('ABS_JOURNAL_RECOVERY_STALE', 'The inspected journal, scope or project files changed. Inspect once for a new journal capability.');
    }
  }

  /**
   * Called only after resource validation and workspace readback. commitAbi must
   * save this exact text using the host's prepared-project save port, not recapture
   * the current workspace. It executes inside withLock and must not acquire it again.
   */
  async commit(
    generation: string, assertCurrent: () => void,
    commitAbi: (text: string, expectedByteHash: string | null, storage: AbsSyncStorageAccess) => Promise<void>,
    beforePublish?: (storage: AbsSyncStorageAccess) => Promise<void>,
  ): Promise<AbsPublishResult> {
    return this.port.withLock(async storage => {
      const { record, pointer } = await this.readGeneration(storage, generation);

      if (await this.workspaceMode(storage) !== (record.workspaceMode ?? 'overlay-v1'))
        throw new AbsSyncError('ABS_WORKSPACE_MODE_CHANGED', 'The prepared generation belongs to another execution mode.');

      assertCurrentAbsProjection(record.projection);

      if (record.recoveryArchive) await this.readRepairArchive(record.recoveryArchive);
      if (await storage.read(PREPARED) !== null) throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'Recover or abandon the prepared transaction first.');

      if (absJson(await this.hashDisk(await this.captureDisk(storage))) !== absJson(record.expected)) {
        return this.result(storage, record, 'CONFLICT', 'Project files changed during preparation.');
      }

      assertCurrent();

      // The original application stage and the prepared pointer share this
      // writer. No lock handoff or concurrent publication may separate them.
      if (beforePublish) {
        await beforePublish(storage);
        assertCurrent();
      }

      const pointerText = absJson(pointer);

      if (!await storage.replace(PREPARED, null, pointerText)) throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'Another transaction was prepared.');

      try {
        // A host guard must run after every asynchronous boundary before mutation.
        assertCurrent();

        if (absJson(await this.hashDisk(await this.captureDisk(storage))) !== absJson(record.expected)) {
          return this.result(storage, record, 'CONFLICT', 'Project files changed before ABI commit.');
        }

        assertCurrent();

        if (record.mode === 'import') await commitAbi(record.abi!, record.expected.abi, storage);

        assertCurrent();

        return await this.publish(storage, record, pointerText, assertCurrent);
      } catch (error) {
        return this.classifyFailure(storage, record, error);
      }
    });
  }

  /** Restart recovery verifies actual bytes; it never re-applies or re-saves input ABS. */
  async recover(assertCurrent: () => void, capability?: { generation?: string; token?: string }): Promise<AbsPublishResult | null> {
    return this.port.withLock(async storage => {
      if (capability?.token !== undefined) await this.assertJournalRecovery(storage, 'recover', capability.generation, capability.token);

      const text = await storage.read(PREPARED);

      if (text === null) return null;
      if (this.isRestoration(text)) return (await this.restoreMirrorsLocked(storage, text, assertCurrent)).publication;

      const pointer = this.parsePointer(text);
      const { record, pointer: actual } = await this.readGeneration(storage, pointer.generation);

      if (absJson(pointer) !== absJson(actual)) throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Prepared baseline checksum mismatch.');
      if (record.recoveryArchive) await this.readRepairArchive(record.recoveryArchive);

      try { return await this.publish(storage, record, text, assertCurrent); }
      catch (error) { return this.classifyFailure(storage, record, error); }
    });
  }

  /** Explicit cancellation only before ABI commit; immutable input/baseline stays available. */
  async abandon(generation: string, token?: string): Promise<void> {
    await this.port.withLock(async storage => {
      if (token !== undefined) await this.assertJournalRecovery(storage, 'abandon', generation, token);

      const text = await storage.read(PREPARED);

      if (text === null) return;
      if (this.isRestoration(text)) throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'Committed mirror restoration must be recovered; its original bytes remain archived.');

      const pointer = this.parsePointer(text);
      const { record, pointer: actual } = await this.readGeneration(storage, generation);

      if (absJson(pointer) !== absJson(actual)) throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Cannot abandon a different or corrupt transaction.');

      if (absJson(await this.hashDisk(await this.captureDisk(storage))) !== absJson(record.expected)) {
        throw new AbsSyncError('ABS_TRANSACTION_CONFLICT', 'Files have changed; retain the recovery record.');
      }

      if (!await storage.replace(PREPARED, await hashAbsText(text), null)) throw new AbsSyncError('ABS_TRANSACTION_CONFLICT', 'Prepared record changed.');
    });
  }

  /** Explicit repair authority is bound to current bytes, not an edited public map. */
  async inspectCommittedRestoration() {
    return this.port.withLock(async storage => {
      const prepared = await storage.read(PREPARED);

      if (prepared !== null) return undefined; // Existing journals belong only to explicit recover.

      let state;

      try { state = await this.prepareRestoration(storage); }
      catch (error) { if ((error as any)?.code === 'ABS_RESTORE_UNAVAILABLE') return undefined; throw error; }

      if (!state || absJson(state.record.original) === absJson(state.target)) return undefined;

      return { token: state.record.token, generation: state.record.generation, scope: this.scope,
        hashes: state.hashes, committedPointerHash: await hashAbsText(state.record.committed), pending: false };
    });
  }

  async restoreCommittedMirrors(generation: string, token: string, assertCurrent: () => void) {
    if (!/^sha256:[a-f0-9]{64}$/.test(token)) throw new AbsSyncError('ABS_RESTORE_STALE', 'Inspect committed mirror restoration before acting.');

    return this.port.withLock(async storage => {
      if (await storage.read(PREPARED) !== null) throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'Recover the existing prepared transaction first.');

      const state = await this.prepareRestoration(storage);

      if (!state || state.record.generation !== generation || state.record.token !== token) {
        throw new AbsSyncError('ABS_RESTORE_STALE', 'Committed generation or mirror bytes changed; inspect again.');
      }

      const text = absJson(state.record);
      const archived = await storage.read(state.archiveKey);

      assertCurrent();

      if (archived !== text && (archived !== null || !await storage.replace(state.archiveKey, null, text))) {
        throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Restoration archive cannot be replaced.');
      }

      if (await storage.read(COMMITTED) !== state.record.committed
        || absJson(await this.captureDisk(storage)) !== absJson(state.record.original)) {
        throw new AbsSyncError('ABS_RESTORE_STALE', 'Project changed while archiving restoration inputs.');
      }

      assertCurrent();

      if (!await storage.replace(PREPARED, null, text)) throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'Another transaction was prepared.');

      return this.restoreMirrorsLocked(storage, text, assertCurrent);
    });
  }

  private isRestoration(text: string): boolean {
    try { return JSON.parse(text)?.kind === RESTORATION_KIND; } catch { return false; }
  }

  private async prepareRestoration(storage: Pick<AbsSyncStorageAccess, 'read'>) {
    const committed = await storage.read(COMMITTED);

    if (committed === null) return undefined;

    const original = await this.captureDisk(storage);
    const pointer = this.parsePointer(committed);
    const loaded = await this.readGeneration(storage, pointer.generation, true);

    if (absJson(pointer) !== absJson(loaded.pointer)) throw new AbsSyncError('ABS_BASELINE_CORRUPT', 'Committed baseline checksum mismatch.');

    if (absJson(loaded.record.projection.map.scope) !== absJson(this.scope)
      || loaded.record.projection.map.projectionVersion !== ABS_PROJECTION_VERSION) return undefined;

    assertCurrentAbsProjection(loaded.record.projection);

    const hashes = await this.hashDisk(original);

    const token = await hashAbsText(absJson({ kind: RESTORATION_KIND, scope: this.scope,
      committed: await hashAbsText(committed), hashes }));

    const record: CommittedMirrorRestoration = { schemaVersion: 1, kind: RESTORATION_KIND,
      generation: pointer.generation, token, committed, original };

    return this.restorationState(record, loaded.record, hashes);
  }

  private async restorationState(record: CommittedMirrorRestoration, baseline: GenerationRecord, hashes: AbsDiskSnapshot) {
    const abi = baseline.mode === 'import' ? baseline.abi : record.original.abi;

    // An export stores no ABI bytes. Its current exact saved ABI is usable only
    // when it still proves the immutable record's byte and canonical bindings.
    if (abi === null || baseline.mode === 'export' && await hashAbsText(abi) !== baseline.expected.abi
      || await hashAbsText(absJson(JSON.parse(abi))) !== baseline.projection.map.savedAbiHash) {
      throw new AbsSyncError('ABS_RESTORE_UNAVAILABLE', 'The committed baseline cannot prove exact saved ABI bytes.');
    }

    const id = `restore_${record.token.slice(7)}`;

    return { record, hashes, archiveKey: `restorations/${id}.json`,
      archive: { id, hashes }, projection: baseline.projection,
      target: { abi, abs: baseline.projection.abs, map: absJson(baseline.projection.map) } };
  }

  private async readRestoration(storage: Pick<AbsSyncStorageAccess, 'read'>, text: string) {
    try {
      const record: CommittedMirrorRestoration = JSON.parse(text);

      if (record.schemaVersion !== 1 || record.kind !== RESTORATION_KIND
        || Object.keys(record).sort().join(',') !== 'committed,generation,kind,original,schemaVersion,token'
        || typeof record.committed !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(record.token)
        || !record.original || Object.keys(record.original).sort().join(',') !== 'abi,abs,map'
        || Object.values(record.original).some(value => value !== null && typeof value !== 'string')) throw new Error('Invalid restoration record.');

      const pointer = this.parsePointer(record.committed);

      if (pointer.generation !== record.generation) throw new Error('Restoration generation mismatch.');

      const loaded = await this.readGeneration(storage, record.generation);

      if (absJson(pointer) !== absJson(loaded.pointer)) throw new Error('Restoration baseline checksum mismatch.');

      assertCurrentAbsProjection(loaded.record.projection);

      const hashes = await this.hashDisk(record.original);

      if (record.token !== await hashAbsText(absJson({ kind: RESTORATION_KIND, scope: this.scope,
        committed: await hashAbsText(record.committed), hashes }))) throw new Error('Restoration token binding mismatch.');

      const state = await this.restorationState(record, loaded.record, hashes);

      if (await storage.read(state.archiveKey) !== text) throw new Error('Immutable restoration archive is missing or changed.');

      return state;
    } catch (error) { throw new AbsSyncError('ABS_BASELINE_CORRUPT', String(error)); }
  }

  private restorationPublication(state: Awaited<ReturnType<AbsBaselineStore['readRestoration']>>,
    disk: AbsDiskSnapshot, status: AbsPublishResult['status']): AbsPublishResult {
    return { status, generation: state.record.generation, abiSaved: disk.abi === state.target.abi,
      absMirrored: disk.abs === state.target.abs, mapPublished: disk.map === state.target.map };
  }

  private async restoreMirrorsLocked(storage: AbsSyncStorageAccess, text: string, assertCurrent: () => void) {
    const state = await this.readRestoration(storage, text);

    const check = async () => {
      if (await storage.read(PREPARED) !== text || await storage.read(COMMITTED) !== state.record.committed) {
        throw new AbsSyncError('ABS_RESTORE_STALE', 'Committed pointer or restoration journal changed.');
      }

      const disk = await this.captureDisk(storage);

      for (const key of ['abi', 'abs', 'map'] as const) {
        if (disk[key] !== state.record.original[key] && disk[key] !== state.target[key]) {
          throw new AbsSyncError('ABS_TRANSACTION_CONFLICT', 'A newer mirror edit was retained; restoration cannot overwrite it.');
        }
      }

      assertCurrent(); return disk;
    };

    for (const [key, property] of [[ABI, 'abi'], [ABS, 'abs'], [MAP, 'map']] as const) {
      const disk = await check();

      if (disk[property] === state.target[property]) continue;

      assertCurrent();

      if (!await storage.replace(key, state.hashes[property], state.target[property])) {
        throw new AbsSyncError('ABS_TRANSACTION_CONFLICT', `${key} changed during restoration; recovery state was retained.`);
      }
    }

    const publication = this.restorationPublication(state, await check(), 'COMMITTED');

    if (!publication.abiSaved || !publication.absMirrored || !publication.mapPublished) {
      throw new AbsSyncError('ABS_TRANSACTION_CONFLICT', 'Mirrors changed after restoration; recovery state was retained.');
    }

    assertCurrent();

    if (!await storage.replace(PREPARED, await hashAbsText(text), null)) publication.status = 'MIRROR_PENDING';

    return { publication, restorationArchive: state.archive, projection: state.projection, abi: state.target.abi };
  }

  private async publish(storage: AbsSyncStorageAccess, record: GenerationRecord, pointerText: string, assertCurrent: () => void): Promise<AbsPublishResult> {
    if (await this.workspaceMode(storage) !== (record.workspaceMode ?? 'overlay-v1'))
      throw new AbsSyncError('ABS_WORKSPACE_MODE_CHANGED', 'The prepared generation belongs to another execution mode.');

    const status = await this.result(storage, record, 'MIRROR_PENDING');
    const abiHash = await hashNullable(await storage.read(ABI));

    if (record.mode === 'import' && !status.abiSaved) {
      return { ...status, status: abiHash === record.expected.abi ? 'NOT_COMMITTED' : 'CONFLICT' };
    }

    if (record.mode === 'export' && abiHash !== record.expected.abi) return { ...status, status: 'CONFLICT' };

    const committed = await storage.read(COMMITTED);

    if (committed !== pointerText && await hashNullable(committed) !== record.previousCommitted) {
      return this.result(storage, record, 'CONFLICT', 'Committed generation changed.');
    }

    const outputMap = absMapJson(record.projection.map);
    const author = record.authorSource;
    const publishAuthor = !author || author.disposition === 'refreshed';

    const mirrors = publishAuthor ? [[ABS, record.expected.abs, record.projection.abs], [MAP, record.expected.map, outputMap]]
      : [[MAP, record.expected.map, outputMap]];

    const currentAuthorHash = author ? await hashNullable(await storage.read(ABS)) : null;

    if (author && currentAuthorHash !== author.inputHash && currentAuthorHash !== author.hash)
      return this.result(storage, record, 'CONFLICT', 'The author draft changed before publication.');

    // Precheck all outputs before writing. A retained author is still an exact
    // CAS input, never the accepted projection disguised as a disk snapshot.
    for (const [key, expected, output] of mirrors) {
      const current = await storage.read(key!);

      if (current !== output && await hashNullable(current) !== expected) return this.result(storage, record, 'CONFLICT', `${key} contains a newer edit.`);
    }

    for (const [key, expected, output] of mirrors) {
      const current = await storage.read(key);

      if (current === output) continue;
      if (await hashNullable(current) !== expected) return this.result(storage, record, 'CONFLICT', `${key} changed during publication.`);

      assertCurrent();

      if (!await storage.replace(key, expected, output)) return this.result(storage, record, 'CONFLICT', `${key} changed during publication.`);
    }

    if (author && await hashNullable(await storage.read(ABS)) !== author.hash)
      return this.result(storage, record, 'CONFLICT', 'The author draft changed during publication.');

    const complete = await this.result(storage, record, 'COMMITTED');

    if ((!author && !complete.absMirrored) || !complete.mapPublished || (record.mode === 'import' && !complete.abiSaved)) {
      return { ...complete, status: 'CONFLICT', error: 'Files changed after publication; recovery copies were retained.' };
    }

    const previous = await storage.read(COMMITTED);

    if (previous !== pointerText) {
      if (await hashNullable(previous) !== record.previousCommitted) return this.result(storage, record, 'CONFLICT', 'Committed generation changed.');

      assertCurrent();

      if (!await storage.replace(COMMITTED, record.previousCommitted, pointerText)) return this.result(storage, record, 'CONFLICT', 'Committed generation changed.');
    }

    const preparedHash = await hashAbsText(pointerText);

    assertCurrent();

    if (!await storage.replace(PREPARED, preparedHash, null)) return { ...complete, status: 'MIRROR_PENDING', error: 'Prepared journal cleanup is pending.' };

    return author ? this.result(storage, record, 'COMMITTED') : complete;
  }

  private async result(storage: Pick<AbsSyncStorageAccess, 'read'>, record: GenerationRecord, status: AbsPublishResult['status'], error?: string): Promise<AbsPublishResult> {
    const disk = await this.captureDisk(storage);

    return {
      status, generation: record.projection.map.generation,
      abiSaved: record.mode === 'import' && disk.abi === record.abi,
      absMirrored: disk.abs === record.projection.abs, mapPublished: disk.map === absMapJson(record.projection.map),
      ...(error ? { error } : {}),
      ...(status === 'COMMITTED' && record.workspaceMode === 'project-v1'
        ? { acceptedSource: await this.acceptedSourceProof(record.projection.map.generation, storage) } : {}),
    };
  }

  private async classifyFailure(storage: Pick<AbsSyncStorageAccess, 'read'>, record: GenerationRecord, error: unknown): Promise<AbsPublishResult> {
    try {
      const result = await this.result(storage, record, 'MIRROR_PENDING', String(error));

      if (record.mode === 'import' && !result.abiSaved) {
        result.status = await hashNullable(await storage.read(ABI)) === record.expected.abi ? 'NOT_COMMITTED' : 'CONFLICT';
      }

      return result;
    } catch (inspectionError) {
      throw new AbsSyncError('ABS_COMMIT_UNCERTAIN', `Cannot inspect the commit point; retain recovery state and do not roll back: ${String(inspectionError)}`);
    }
  }

  private async hashDisk(disk: AbsDiskSnapshot): Promise<AbsDiskSnapshot> {
    const [abi, abs, map] = await Promise.all([hashNullable(disk.abi), hashNullable(disk.abs), hashNullable(disk.map)]);

    return { abi, abs, map };
  }

  private async readGeneration(storage: Pick<AbsSyncStorageAccess, 'read'>, generation: string, inspection = false): Promise<{ record: GenerationRecord; pointer: GenerationPointer }> {
    const text = await storage.read(absBaselineKey(generation));

    if (text === null) throw new AbsSyncError('ABS_BASELINE_MISSING', 'Immutable ABS/ABI baseline is missing.');

    const verified = this.verified.get(generation);

    if (verified?.text === text) {
      if (!inspection) this.assertScope(verified.record.projection);

      return { record: verified.record, pointer: verified.pointer };
    }

    let record: GenerationRecord;

    try {
      const stored = JSON.parse(text);

      if (stored.schemaVersion === 2) {
        const decoded = await decodeAbsState(stored.snapshot);

        const projection = await reconstructAbsProjection(decoded.workspace, { ...stored.context,
          document: decoded.document, contracts: decoded.contracts }, stored.snapshot);

        if (projection.abs !== stored.snapshot) throw new Error('Complete snapshot is not canonical.');

        const { snapshot, context, abiRecipe, ...journal } = stored;

        record = { ...journal, schemaVersion: 1, projection,
          abi: abiRecipe === null ? null : deriveAbsAbi(projection, abiRecipe) };
      } else record = stored;

      if (record.schemaVersion !== 1 || record.projection.map.generation !== generation
        || record.projection.map.baselineRef !== absBaselineKey(generation)) throw new Error('Invalid generation record.');

      // Previous snapshots may be inspected/recovered byte-for-byte, but load,
      // stage and new commit entrypoints cannot apply or republish them as new work.
      if (stored.schemaVersion === 1) await validateAbsProjection(record.projection, true);

      if (!['import', 'export'].includes(record.mode)
        || record.authorIntent !== undefined && !['candidate', 'preserve'].includes(record.authorIntent)
        || record.authorIntent === 'preserve' && record.workspaceMode !== 'project-v1'
        || (record.mode === 'import' && (typeof record.abi !== 'string' || typeof record.inputAbs !== 'string'))
        || (record.mode === 'export' && record.abi !== null)
        || !record.expected || Object.keys(record.expected).sort().join(',') !== 'abi,abs,map'
        || ![...Object.values(record.expected), record.previousCommitted].every(hash => hash === null || /^sha256:[a-f0-9]{64}$/.test(hash))) {
        throw new Error('Invalid commit record.');
      }

      if (record.mode === 'import' && await hashAbsText(absJson(JSON.parse(record.abi!))) !== record.projection.map.savedAbiHash) {
        throw new Error('Prepared save shape changed.');
      }

      if (record.restoredAuthor !== undefined) {
        if (record.workspaceMode !== 'project-v1' || record.mode !== 'import' || record.authorIntent !== 'preserve'
          || !record.restoredAuthor || record.restoredAuthor.generation === generation
          || !/^sha256:[a-f0-9]{64}$/.test(record.restoredAuthor.pointerHash)) throw new Error('Invalid restored author origin.');

        absBaselineKey(record.restoredAuthor.generation);
      }

      const mergedFrom = await this.mergedAuthorHash(record, record.expected.abs);

      if (record.workspaceMode !== undefined || record.authorSource !== undefined || mergedFrom) {
        const author = record.authorSource;

        if (record.workspaceMode !== 'project-v1' || author?.version !== 1
          || !['accepted', 'refreshed', 'preserved'].includes(author.disposition)
          || author.inputHash !== record.expected.abs
          || author.hash !== (author.disposition === 'refreshed' ? await hashAbsText(record.projection.abs) : author.inputHash)
          || author.mergedFrom !== mergedFrom || mergedFrom && author.disposition !== 'refreshed'
          || record.authorIntent === 'preserve' && author.disposition !== 'preserved'
          || author.disposition === 'accepted' && (record.authorIntent !== 'candidate' || record.mode !== 'import'
            || await hashNullable(record.inputAbs) !== author.hash)) throw new Error('Invalid author/accepted source separation.');
      }

      if (record.metadataOnly && (record.metadataOnly !== true || record.mode !== 'import'
        || await hashNullable(record.abi) !== record.expected.abi
        || await hashAbsText(record.projection.abs) !== record.expected.abs && !metadataPreservesAuthor(record))) {
        throw new Error('Invalid metadata-only recovery source binding.');
      }

      if (record.inputMap !== undefined && (typeof record.inputMap !== 'string' && record.inputMap !== null
        || await hashNullable(record.inputMap) !== record.expected.map)) throw new Error('Recovery map bytes changed.');

      await this.assertDraftArchive(record);
    } catch (error) { throw new AbsSyncError('ABS_BASELINE_CORRUPT', String(error)); }

    if (!inspection) this.assertScope(record.projection);

    return this.rememberVerified(generation, text, record);
  }
  private parsePointer(text: string): GenerationPointer {
    try {
      const pointer = JSON.parse(text) as GenerationPointer;

      absBaselineKey(pointer.generation);

      if (pointer.schemaVersion !== 1 || !/^sha256:[a-f0-9]{64}$/.test(pointer.hash)) throw new Error('Invalid pointer.');

      return pointer;
    } catch (error) { throw new AbsSyncError('ABS_BASELINE_CORRUPT', String(error)); }
  }

  private assertScope(projection: AbsProjection): void {
    if (absJson(projection.map.scope) !== absJson(this.scope)) throw new AbsSyncError('ABS_SCOPE_INVALID', 'Baseline belongs to a different project or page.');
  }
}
