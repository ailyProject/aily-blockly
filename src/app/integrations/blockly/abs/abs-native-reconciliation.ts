import type { NativeCandidateRequest, NativeCandidateResult } from '../../../editors/blockly-editor/services/blockly-native-candidate-protocol';
import { cloneBlocklyJson } from '@domain/project/public-api';
import { absJson } from './abs-json';
import { indexAbsAbi } from './abs-abi-index';
import { AbsSyncError } from './abs-state';
import { retainedRootBindings } from './abs-retained-root-bindings';
import { type AbsReconcileDraft, AbsReconcileOptions, createAbsReconciler } from './abs-reconciler';
import { prepareAbsReconciledResources } from './abs-prepared-reconciliation';
import { assertAbsReadback } from './abs-readback';
import { assertAbsDeclaredBlockShape } from './abs-declarative-contracts';
import { normalizeAbsSerializedWorkspace } from './abs-serialized-workspace';
import { readAbsSyntax } from './abs-syntax';
import { prepareAbsVariableCreations } from './abs-variable-intents';
import { captureAbsNativeValues } from './abs-native-resources';
import { prepareAbsNativeModelInputs } from './abs-native-model-inputs';
import { absDeclarationRequestId } from './abs-declaration-intents';
import { walkAbsRawSyntax } from './abs-syntax-binding';
import { absSyntaxOptions } from './abs-syntax-contracts';
import { applyDuplicateRetirement } from './abs-duplicate-models';
import { retireEmptyProjectModels } from './abs-empty-project-models';
import { orderAbsSharedRoots } from './abs-program-state';
import { retainedAbsNativeModelCalls } from './abs-retained-native-models';
import { retainedInactiveAbsCalls } from './abs-native-preservation';
import { applyAbsVariableRenames, planAbsVariableRenames } from './abs-variable-renames';

export type AbsNativeExecutor = (request: Omit<NativeCandidateRequest, 'steps'>) => Promise<NativeCandidateResult>;

/** No alternate save path: native execution only supplies this transaction's detached draft. */
export async function prepareAbsNativeReconciliation(reconciler: ReturnType<typeof createAbsReconciler>,
  options: AbsReconcileOptions, execute: AbsNativeExecutor, assertCurrent: () => void, assertScope = assertCurrent, initial?: AbsReconcileDraft) {
  let partial = false;
  const discover: AbsNativeExecutor = request => {
    partial = !!request.hostCalls?.some(call => call.retainedId !== undefined);
    return execute(request);
  };
  try {
    return await prepareNativeDraft(reconciler, options, discover, assertCurrent, assertScope, initial);
  } catch (error) {
    // A dynamic field or generator can depend on a different root. Only
    // discovery may fall back, once, in a new detached realm. Never retry
    // verification, cancellation, stale revisions, timeouts or publication.
    if (!partial || !canRediscoverNativeBindings(error)) throw error;
    assertCurrent();
    return prepareNativeDraft(reconciler, options, execute, assertCurrent, assertScope);
  }
}

export function canRediscoverNativeBindings(error: unknown): boolean {
  const failure = error as Partial<AbsSyncError> | undefined;
  if (failure?.code === 'ABS_LIMIT') return failure.diagnostic?.capacity?.resource === 'requestCharacters';
  return !!failure?.code && ['ABS_NATIVE_BINDING_INVALID', 'ABS_NATIVE_BINDING_CHANGED', 'ABS_GENERATION_FAILED',
    'ABS_RUNTIME_SHAPE_UNSUPPORTED', 'ABS_FIELD_OPTION_INVALID', 'ABS_CONNECTION_INCOMPATIBLE',
    'ABS_NATIVE_MODEL_PREPARATION', 'ABS_SYMBOL_MISSING', 'ABS_SYMBOL_TYPE_MISMATCH',
    'ABS_NATIVE_UI_CONTRACT_CHANGED', 'ABS_NATIVE_CONFIGURATION_CONFLICT'].includes(failure.code);
}

async function prepareNativeDraft(reconciler: ReturnType<typeof createAbsReconciler>,
  options: AbsReconcileOptions, execute: AbsNativeExecutor, assertCurrent: () => void, assertScope: () => void, initial?: AbsReconcileDraft) {
  const source = reconciler.source;
  const syntax = readAbsSyntax(source); // Reject a malformed document before replaying any library.
  const baseline = reconciler.snapshot();
  applyDuplicateRetirement(baseline, options.unusedDuplicates);
  if (options.checkpoint) await options.checkpoint();
  const parseOptions = absSyntaxOptions(baseline.workspace, baseline.contracts, options);
  const readDefinitions = options.withSynchronousRead ?? (<T>(read: () => T) => read());
  const hostCalls: NonNullable<NativeCandidateRequest['hostCalls']> = retainedInactiveAbsCalls(baseline, syntax);
  if (initial && !hostCalls.length && !options.variableCreation) {
    const retained = readDefinitions(() => retainedRootBindings(baseline, source, syntax, initial, options));
    for (const call of retained) hostCalls.push(call);
  }
  const preserved = new Set(hostCalls.map(call => call.start));
  readDefinitions(() => { for (const { node } of walkAbsRawSyntax(syntax)) if (!preserved.has(node.start) && options.prepareBlock && options.hostPrepared?.(node.type)) {
    const fields = Object.fromEntries(node.parameters.filter(parameter => parameter.name && parameter.token)
      .map(parameter => [parameter.name!, parameter.token!.value]));
    const extraState = Object.hasOwn(node, 'extraState') ? node.extraState : parseOptions.prepareExtraState?.(node);
    const initialOrder = parseOptions.argumentOrder?.(node.type, extraState, fields)?.filter(arg => arg.kind !== 'statementInput');
    node.parameters.filter(parameter => !parameter.name).forEach((parameter, index) => {
      const argument = initialOrder?.[index];
      if (argument?.kind === 'field' && parameter.token) fields[argument.name] = parameter.token.value;
    });
    const argumentOrder = parseOptions.argumentOrder?.(node.type, extraState, fields);
    hostCalls.push({ start: node.start, type: node.type, ...(argumentOrder ? { argumentOrder } : {}),
      ...(extraState === undefined ? {} : { extraState }) });
  } });
  const modelRequestId = await absDeclarationRequestId(baseline.map.generation, source);
  const retainedModelCalls = retainedAbsNativeModelCalls(baseline.abs, source, syntax);
  const retainedModelIds = (baseline.workspace['variables'] as Array<{ id: string }> | undefined)?.map(model => model.id) ?? [];
  const bootstrap = (renames: ReturnType<typeof planAbsVariableRenames> = []) => {
    const state = cloneBlocklyJson(baseline.workspace);
    if (!options.keepRebuildModels && source !== baseline.abs) retireEmptyProjectModels(baseline, state, source);
    prepareAbsVariableCreations(state, options.variableCreation);
    applyAbsVariableRenames(state, renames);
    if (options.declaration) readDefinitions(() => prepareAbsNativeModelInputs(syntax, state, options, modelRequestId));
    return state['variables'];
  };
  assertScope();
  // These tentative inputs only unblock shape binding. Scope/identity/model
  // decisions remain with reconcileAbsDraft and replace this table below.
  let bootstrapVariables = bootstrap();
  const values = await captureAbsNativeValues(syntax, assertScope);
  const run = async (request: Omit<NativeCandidateRequest, 'steps'>) => {
    // The executor captures the full live program after the last scheduling
    // boundary, immediately before dispatch. Only private inputs are touched
    // here. Recheck the full program on return before using any evidence.
    assertScope();
    const result = await execute(request);
    if (options.checkpoint) await options.checkpoint();
    assertCurrent();
    if (options.checkpoint) await options.checkpoint();
    return result;
  };
  const bind = async (identities?: NativeCandidateRequest['identities'], variables = bootstrapVariables, creations?: NativeCandidateRequest['creations']) => {
    const suppliedIds = new Set((variables as Array<{ id: string }> | undefined)?.map(model => model.id));
    const result = await run({ blocks: [], abs: source, modelRequestId, retainedModelCalls,
      retainedModelIds: retainedModelIds.filter(id => suppliedIds.has(id)), values, ...(hostCalls.length ? { hostCalls } : {}),
      ...(variables === undefined ? {} : { variables: variables as NativeCandidateRequest['variables'] }), ...(identities ? { identities } : {}),
      ...(creations ? { creations } : {}) });
    if (!result.binding || result.binding.source !== source) throw new AbsSyncError('ABS_NATIVE_BINDING_STALE', 'Native executor did not bind the requested source.');
    if (absJson(result.binding.hostCalls ?? []) !== absJson(hostCalls)) throw new AbsSyncError('ABS_NATIVE_BINDING_INVALID', 'Native executor changed host preparation coverage.');
    return result.binding;
  };
  let provisional = await bind();
  if (options.declaration && options.sourceEdits) {
    const renames = readDefinitions(() => planAbsVariableRenames(baseline, source, provisional.syntax,
      options.declaration!, options.sourceEdits, options.sourceEditOrigin));
    if (renames.length) {
      bootstrapVariables = bootstrap(renames);
      provisional = await bind();
    }
  }
  // Reuse the sole identity matcher, including ambiguity and protected-block policies.
  // The provisional tree is never externalized, loaded, persisted or used as a receipt.
  if (options.checkpoint) await options.checkpoint();
  const planned = await reconciler.draft({ ...options, nativeBinding: provisional });
  assertScope();
  const identities = new Map(planned.identities.map(item => [item.start, item.id]));
  const binding = await bind(planned.identities, planned.workspace['variables'], provisional.creations ?? []);
  if (absJson(binding.syntax) !== absJson(provisional.syntax)
    || binding.instances.length + hostCalls.length !== identities.size
    || binding.instances.some(item => identities.get(item.start) !== item.id)) {
    throw new AbsSyncError('ABS_NATIVE_BINDING_CHANGED', 'Native binding changed when replayed with reconciled identities.');
  }
  if (absJson(binding.creations ?? []) !== absJson(provisional.creations ?? [])
    || absJson(binding.defaults ?? []) !== absJson(provisional.defaults ?? [])
    || absJson(binding.modelDeclarations ?? []) !== absJson(provisional.modelDeclarations ?? [])) {
    throw new AbsSyncError('ABS_NATIVE_BINDING_CHANGED', 'Native default ownership, identity or content changed during replay.');
  }
  if (options.checkpoint) await options.checkpoint();
  const draft = await reconciler.draft({ ...options, nativeBinding: binding,
    newId: node => identities.get(node.start)! });
  assertScope();
  if (absJson(draft.identities) !== absJson(planned.identities)) throw new AbsSyncError('ABS_NATIVE_BINDING_CHANGED', 'Native identity assignment changed.');
  if (absJson(draft.workspace['variables'] ?? []) !== absJson(planned.workspace['variables'] ?? [])) {
    throw new AbsSyncError('ABS_NATIVE_BINDING_CHANGED', 'Native declaration model planning changed.');
  }
  const blocks = indexAbsAbi(draft.workspace);
  const instances = new Map(binding.instances.map(instance => [instance.id, instance] as const));
  const added = new Set(draft.added);
  if (instances.size !== binding.instances.length) throw new AbsSyncError('ABS_NATIVE_BINDING_INVALID', 'Duplicate native instance identity.');
  for (const effect of binding.defaults ?? []) for (const instance of effect.instances) {
    // Existing owners keep ABI authority; only newly adopted defaults enter the draft.
    if (!added.has(instance.id)) continue;
    if (instances.has(instance.id)) throw new AbsSyncError('ABS_NATIVE_BINDING_INVALID', 'Default identity conflicts with an ABS call.');
    instances.set(instance.id, { ...instance, start: effect.owner });
  }
  for (const [id, instance] of instances) {
    const block = blocks.get(id);
    if (!block || block.type !== instance.type) throw new AbsSyncError('ABS_NATIVE_BINDING_INVALID', 'Native instance is not present in the reconciled workspace.');
  }
  // Resource I/O reads a private draft. Check attachment, replay and lease
  // throughout. Capture the complete live workspace before accepting the result.
  if (options.checkpoint) await options.checkpoint();
  const candidate = await prepareAbsReconciledResources(source, draft, assertScope);
  if (options.checkpoint) await options.checkpoint();
  const materialized = await candidate.materialize();
  assertScope();
  if (options.checkpoint) await options.checkpoint();
  orderAbsSharedRoots(materialized, baseline.document, candidate.contracts);
  const hydrated = indexAbsAbi(materialized);
  for (const [id, instance] of instances) assertAbsDeclaredBlockShape(hydrated.get(id)!, instance.shape);
  // Check the metadata/shadow merge, native loading and actual generator effects in
  // the disposable realm before the active workspace may execute any callbacks.
  const preparedModels = (binding.modelDeclarations ?? []).filter(effect =>
    !(bootstrapVariables as Array<{ id: string }> | undefined)?.some(model => model.id === effect.id));
  const verified = await run({ blocks: [], values: await captureAbsNativeValues(materialized, assertScope),
    verify: { state: materialized, contracts: candidate.contracts,
      newRootIds: materialized.blocks.blocks.filter(block => added.has(block.id)).map(block => block.id),
      ...(binding.modelDeclarations?.length ? { modelDeclarations: binding.modelDeclarations.map(effect => ({ ...effect, ownerId: identities.get(effect.start)! })) } : {}) } });
  assertAbsReadback(materialized, normalizeAbsSerializedWorkspace(verified.state), {
    fieldDefinition: (_type, name, id) => candidate.contracts.fields[id]?.[name],
  });
  return { candidate, materialized, instances, preparedModels };
}
