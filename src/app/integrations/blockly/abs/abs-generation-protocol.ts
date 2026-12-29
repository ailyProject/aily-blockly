import { absMapJson } from './abs-map-json';
import { AbsIdentityMap, AbsProjection, AbsSyncError } from './abs-state';
import { absJson, hashAbsText } from './abs-identity-map';
import { AbsPreparedVariable, AbsVariableCreation, assertAbsVariableCreations, planAbsVariableCreations } from './abs-variable-intents';
import { assertAbsSourceEdits, type AbsSourceEdits } from './abs-edit-provenance';
import { assertAbsNativeModelDeclarations, type AbsNativeModelDeclaration } from './abs-native-model-declarations';
import { assertWorkingCandidateRef, type WorkingCandidateRef } from './abs-working-candidate';

/** A byte-bound wire view, not an authority to modify the immutable baseline. */
export interface AbsGenerationBinding {
  generation: string;
  scope: AbsIdentityMap['scope'];
  abiHash: string | null;
  absHash: string;
  mapHash: string;
}
export interface AbsGenerationEvidence { binding: AbsGenerationBinding; absBytes: number }
export interface AbsGenerationRequest { version: 2; requestId: string }
export const ABS_FULL_REPLACEMENT_VERSION = 1;
export interface AbsFullReplacementIntent { version: typeof ABS_FULL_REPLACEMENT_VERSION; workingVersion: string; rebuild?: true }
export interface AbsGenerationCandidateRequest extends AbsGenerationRequest {
  workingCandidate?: WorkingCandidateRef;
  /** Host-computed digest of the workspace change evidence, absent on legacy requests. */
  changeEvidenceHash?: string;
  base: AbsGenerationBinding;
  candidate: { hash: string; bytes: number };
  createVariables?: AbsVariableCreation[];
  sourceEdits?: AbsSourceEdits;
  replacement?: AbsFullReplacementIntent;
  /** Legacy intent selector. All paths now use strict overlapping-edit checks. */
  concurrentEdits?: 'request-priority';
  intentGeneration?: string;
}
export interface AbsGenerationValidation extends AbsGenerationCandidateRequest {
  workspaceRevision: number;
  preparedVariables?: AbsPreparedVariable[];
  preparedModels?: AbsNativeModelDeclaration[];
  /** Exact baseline IDs retired by host policy before preparing new models. */
  retiredModels?: string[];
  /** Includes ordinary declarations, which do not appear in preparedModels. */
  rebuildVariableCount?: number;
}

const hash = (value: unknown) => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
export function assertFullReplacementIntent(value: unknown): asserts value is AbsFullReplacementIntent {
  const intent = value as AbsFullReplacementIntent | undefined;
  if (typeof intent !== 'object' || Array.isArray(intent) || intent?.version !== ABS_FULL_REPLACEMENT_VERSION || !hash(intent.workingVersion)
    || Object.hasOwn(intent, 'rebuild') && intent.rebuild !== true
    || Object.keys(intent).some(key => key !== 'version' && key !== 'workingVersion' && key !== 'rebuild')) {
    throw new AbsSyncError('ABS_REQUEST_INVALID', 'Full replacement requires the exact current canvas version from export.');
  }
}
export function assertGenerationProtocolVersion(value: any): void {
  if (value?.version !== 2) {
    const received = value?.version;
    throw new AbsSyncError('ABS_PROTOCOL_REQUIRED',
      'ABS tools require generation protocol version 2. The caller sent a missing or unsupported version; this is not an ABS source syntax error.',
      undefined, [], {
        reason: 'generation-protocol-version', field: 'version', allowedValues: [2],
        received: typeof received === 'string' ? received.slice(0, 80)
          : typeof received === 'number' && Number.isFinite(received) || typeof received === 'boolean' ? received : null,
        hint: 'Reconnect/restart the MCP service using current aily Chat tools. Restarting Blockly alone cannot refresh an old MCP process. Tools construct version 2 and receipts; do not add wire fields to ABS or edit ABI/map data.',
      });
  }
}
export function assertGenerationRequest(value: any): asserts value is AbsGenerationRequest & Record<string, any> {
  assertGenerationProtocolVersion(value);
  if (typeof value.requestId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(value.requestId)) {
    throw new AbsSyncError('ABS_REQUEST_INVALID', 'A valid generation requestId is required.', undefined, [], { reason: 'invalid-request-id' });
  }
}
export function readMergedAuthorSources(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64 || new Set(value).size !== value.length
    || value.some(item => typeof item !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(item))) {
    throw new AbsSyncError('ABS_REQUEST_INVALID', 'Merged author observation requires distinct source hashes.');
  }
  return value;
}
export function assertGenerationProjectionRequest(value: any): void {
  assertGenerationRequest(value);
  if (!hash(value['expectedAbiHash'])
    || ['initialize', 'publish', 'reuseCurrent', 'synchronize'].some(key => value[key] !== undefined && typeof value[key] !== 'boolean')
    || value['rebind'] !== undefined && !hash(value['rebind'])) {
    throw new AbsSyncError('ABS_REQUEST_INVALID', 'Invalid generation export options.');
  }
}
export function assertGenerationCandidate(value: any): asserts value is AbsGenerationCandidateRequest & Record<string, any> {
  assertGenerationRequest(value);
  if (Object.hasOwn(value, 'changeEvidence') || Object.hasOwn(value, 'changeEvidenceHash')
    && (!hash(value['changeEvidenceHash']) || !value['workingCandidate'])) {
    throw new AbsSyncError('ABS_REQUEST_INVALID', 'Invalid workspace change evidence binding.');
  }
  assertAbsVariableCreations(value['createVariables']);
  assertAbsSourceEdits(value['sourceEdits']);
  if (value['replacement'] !== undefined) {
    assertFullReplacementIntent(value['replacement']);
    assertWorkingCandidateRef(value['workingCandidate']);
  }
  if (value['concurrentEdits'] !== undefined && value['concurrentEdits'] !== 'request-priority'
    || value['concurrentEdits'] === 'request-priority' && (typeof value['intentGeneration'] !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(value['intentGeneration']))
    || value['concurrentEdits'] === undefined && value['intentGeneration'] !== undefined) {
    throw new AbsSyncError('ABS_REQUEST_INVALID', 'Invalid concurrent request policy or intent generation.');
  }
  const { base, candidate } = value as any;
  if (value['workingCandidate'] !== undefined) {
    assertWorkingCandidateRef(value['workingCandidate']);
    if (value['sourceEdits'] !== undefined || value['concurrentEdits'] !== undefined || value['intentGeneration'] !== undefined
      || !hash(candidate?.hash) || !Number.isSafeInteger(candidate?.bytes) || candidate.bytes < 1) {
      throw new AbsSyncError('ABS_REQUEST_INVALID', 'Working candidates use their immutable record, not legacy intent or edit proofs.');
    }
    // The Host hydrates base from the record. A preparation receipt still carries
    // this projection binding, but the current Published head is independent.
    if (base === undefined) return;
  }
  if (!base || typeof base.generation !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(base.generation)
    || typeof base.scope?.projectKey !== 'string' || !base.scope.projectKey || typeof base.scope?.pageId !== 'string' || !base.scope.pageId
    || !hash(base.abiHash) || !hash(base.absHash) || !hash(base.mapHash)
    || !hash(candidate?.hash) || !Number.isSafeInteger(candidate?.bytes) || candidate.bytes < 1) {
    throw new AbsSyncError('ABS_REQUEST_INVALID', 'A saved ABI, generation binding and exact candidate bytes are required. Export the project first.');
  }
}
export function assertGenerationValidation(value: any): asserts value is AbsGenerationValidation & Record<string, any> {
  assertGenerationCandidate(value);
  if (!value.base) throw new AbsSyncError('ABS_REQUEST_INVALID', 'The host preparation projection is missing.');
  assertAbsNativeModelDeclarations(value['preparedModels']);
  const count = value['rebuildVariableCount'];
  if (value.replacement?.rebuild ? !Number.isSafeInteger(count) || count < 0 : count !== undefined)
    throw new AbsSyncError('ABS_REQUEST_INVALID', 'Invalid rebuild preview.');
  const retired = value['retiredModels'];
  if (retired !== undefined && (!Array.isArray(retired) || !retired.length
    || retired.some(id => typeof id !== 'string' || !id.length) || new Set(retired).size !== retired.length)) {
    throw new AbsSyncError('ABS_REQUEST_INVALID', 'Invalid retired model evidence.');
  }
  if (!Number.isSafeInteger((value as any).workspaceRevision) || (value as any).workspaceRevision < 0) {
    throw new AbsSyncError('ABS_REQUEST_INVALID', 'The prepared workspace revision is missing.');
  }
  if (value.createVariables ? absJson(value['preparedVariables'] ?? null) !== absJson(planAbsVariableCreations({ requestId: value.requestId, variables: value.createVariables }))
    : value['preparedVariables'] !== undefined) throw new AbsSyncError('ABS_REQUEST_INVALID', 'Prepared variable evidence does not match the creation intent.');
}
/** Shared wire checks. The live bridge additionally binds its library runtime fingerprint. */
export function readGenerationApplyValidation(input: any): AbsGenerationValidation & Record<string, any> {
  assertGenerationRequest(input);
  const validation = input['validation'];
  try {
    assertGenerationValidation(validation);
    if (Object.hasOwn(validation, 'probeOnly') || validation.requestId !== input.requestId || validation['validation']?.scope !== 'prepared-generation'
      || validation['validation']?.ok !== true || input['chunk'] !== undefined && typeof input['chunk'] !== 'boolean'
      || absJson(input['replacement'] ?? null) !== absJson(validation.replacement ?? null)
      || input['replacement'] === null
      || input['workingCandidate'] !== undefined && absJson(input['workingCandidate']) !== absJson(validation.workingCandidate)) {
      throw new Error('The preparation receipt must match this request and scope.');
    }
  } catch (error) {
    throw new AbsSyncError('ABS_REQUEST_INVALID', `Invalid preparation receipt: ${(error as Error).message}`, undefined, [], {
      reason: validation == null ? 'missing-validation-receipt' : 'invalid-validation-receipt',
      hint: 'Use the current Agent ABS apply tool to prepare this candidate. Do not construct receipts or edit generation/map data manually.',
    });
  }
  return validation;
}
export async function generationEvidence(projection: AbsProjection, abi: string | null): Promise<AbsGenerationEvidence> {
  return { binding: { generation: projection.map.generation, scope: { ...projection.map.scope },
    abiHash: abi === null ? null : await hashAbsText(abi), absHash: projection.map.baseAbsHash,
    mapHash: await hashAbsText(absMapJson(projection.map)) }, absBytes: new TextEncoder().encode(projection.abs).byteLength };
}
