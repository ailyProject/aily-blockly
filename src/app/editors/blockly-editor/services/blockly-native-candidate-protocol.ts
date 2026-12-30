import type { BlocklyGeneratorMode } from './blockly-generator-factory';
import type { AbsHostBoundCall, AbsNativeBinding, AbsNativeCreation } from '../../../integrations/blockly/abs/abs-native-binding';
import type { AbsAbiWorkspace, AbsProjectionContracts } from '../../../integrations/blockly/abs/abs-state';
import type { AilyDataRef } from '@domain/project/project-data/public-api';
import type { AbsNativeModelDeclaration } from '../../../integrations/blockly/abs/abs-native-model-declarations';
import type { NativeGenerationEvidence } from './blockly-native-generation-evidence';
import type { NativeGraphicsContext } from './blockly-native-graphics-context';
import type { NativeCandidateProgress } from './blockly-native-progress';
import type { AbsBlockConfiguration, AbsBlockConfigurationRequest } from '../../../integrations/blockly/abs/abs-configured-block';

/** Data-only boundary. No host objects, functions, paths-to-load or filesystem APIs. */
export type NativeReplayStep =
  | { kind: 'script'; source: string; label: string }
  | { kind: 'definitions'; definitions: Record<string, any>[]; libraryName?: string }
  | { kind: 'context'; mode?: BlocklyGeneratorMode; messages?: Record<string, string>; boardConfig?: unknown; packageJson?: unknown }
  | { kind: 'messages'; value: Record<string, string> }
  | { kind: 'i18n'; packageName: string; value: unknown };

export interface NativeCandidateBlock {
  id: string;
  type: string;
  extraState?: unknown;
  /** Explicit sequence, never JSON key sorting or private updateShape_* calls. */
  fields: Array<{ name: string; value: unknown }>;
}

export interface NativeCandidateRequest {
  /** Host visual configuration, independent of library replay and project semantics. */
  graphics?: NativeGraphicsContext;
  /** Internal deterministic namespace, never an Agent model-creation permission. */
  modelRequestId?: string;
  /** Exact unchanged producer subtrees and model IDs from the committed baseline.
   * Existing repeated registrations are not new object declarations. */
  retainedModelCalls?: number[];
  retainedModelIds?: string[];
  steps: NativeReplayStep[];
  blocks: NativeCandidateBlock[];
  /** Read the shape of one isolated configuration. No ABS or code generation. */
  inspect?: AbsBlockConfigurationRequest;
  /** Internal binding. Mutually exclusive with explicit blocks; no new public Agent contract. */
  abs?: string;
  /** Assigned by the existing identity reconciler; source offsets are not persisted IDs. */
  identities?: Array<{ start: number; id: string }>;
  /** Exact transaction-local creation journal from the first isolated binding. */
  creations?: AbsNativeCreation[];
  /** Host-adapter calls participate in syntax only; the complete ABI is verified later. */
  hostCalls?: AbsHostBoundCall[];
  /** Exact host-owned model table, not permission for callbacks to create/rename models. */
  variables?: NativeVariableState[];
  /** Already resolved by the host store; no path, filesystem session or service bridge. */
  values?: Array<{ ref: AilyDataRef; value: unknown }>;
  /** Verify the final merged ABI and actual code generation before touching the host. */
  verify?: { state: AbsAbiWorkspace; contracts: AbsProjectionContracts;
    /** Reconciled new roots only; apply the host placement policy before UI/generation. */
    newRootIds?: string[];
    /** Internal pass selection; the host evaluator always owns both passes. */
    uiPhase?: 'before-ui' | 'settled';
    modelDeclarations?: Array<AbsNativeModelDeclaration & { ownerId: string }> };
}

export interface NativeVariableState { id: string; name: string; type?: string; [key: string]: unknown }

export interface NativeCandidateResult {
  /** Internal evidence, consumed and removed by the host evaluator. */
  generationEvidence?: NativeGenerationEvidence;
  /** Native evidence, not by itself a prepared/validated ABS commit capability. */
  state: Record<string, any>;
  structures: Array<{ id: string; type: string; rows: Array<{
    input: { name: string; connection?: { type: number } };
    fields: Array<{ name: string; SERIALIZABLE: boolean }>;
  }> }>;
  binding?: AbsNativeBinding;
  configuration?: AbsBlockConfiguration;
}

export interface NativeCandidateOptions {
  assertCurrent: () => void;
  signal?: AbortSignal;
  /** Host-only observation of this evaluation's own private MessageChannel. */
  onPhase?: NativeCandidateProgress;
  /** Explicit overall deadline; defaults to 10s per independent realm (at most
   * two realms for before/settled verification), not an unbounded retry budget. */
  timeoutMs?: number;
  /** Limit each disposable realm independently, within the overall deadline. */
  perPassTimeoutMs?: number;
}
