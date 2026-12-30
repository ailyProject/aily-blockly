import { AbsCheckRun } from './abs-check-run';
import { inspectBlockInstance } from './abs-block-instance';
import { absMapJson } from './abs-map-json';
import { AbsBackgroundComputation } from './abs-background';
import { splitAbsState, decodeAbsState } from './abs-full-state';
import { readAbsHistoryPublication, historyPublicationIdentity, historyPublicationReference, hasNativeHistoryHead, legacyHistoryStorage,
  type AbsHistoryPublicationRequest, type AbsObservedProgramPublication } from './abs-history-publication';
import { mergeAbsHistoryDocument } from './abs-history-document';
import { restoreObservedProgramMap } from './abs-derived-map-recovery';
import { assertProgramDriftObservation, assertProgramDriftShape, type AbsProgramDriftObservation } from './abs-program-drift';
import type { HistoryEnvironmentPlan } from '../history-environment';
import { findLinkedProjectEnvironment, settleLinkedProjectEnvironment } from '../environment-settlement';
import { observeRuntimePublication } from './abs-runtime-publication-observation';
import { AbsOperationJournal, type NativeSaveOperationRef } from './abs-operation-journal';
import { prepareWorkspaceMigrationProof, verifyWorkspaceMigrationRecord } from './abs-workspace-migration';
import { absWorkspaceProtocol } from './abs-workspace-protocol';
import { commitNativeProject, isNativeProjectEvidence, nativeProjectEvidence, observeNativeHead, readNativeProject, type NativeProjectSnapshot } from './native-project-store';
import { AbsApplicationJournal } from './abs-application-journal';
import { nativeSaveIdentity, nativeSaveResult, nativeSaveObservationResponse } from './abs-native-save-result';
import { observeNativePublication } from './abs-native-save-observation';
import { blockStatePublicationIdentity, blockStatePublicationReference, type NativeSaveResultFacts, type NativeSaveBlockStateReceipt } from './abs-native-save-protocol';
import type { ProjectSaveRequest, ProjectSaveOutcome, ProjectSaveReceiptResponse } from '@domain/project/public-api';
import { captureProjectRecoveryFiles, assertProjectRecoveryFilesCurrent, requireProjectProgramPublication } from '@shared/public-api';
import { publishAbsRecoveryCopy, type AbsRecoveryCopyCapture } from './abs-recovery-copy';
import { mergeAbsRequestWorkspace } from './abs-request-merge';
import { assertAbsDeletionIntent } from './abs-deletion-intent';
import { composeAbs } from './abs-compose';
import { precheckAbs, AbsPrecheckFailure } from './abs-precheck';
import { Injectable, NgZone, Optional } from '@angular/core';
import { AbsApplicationFailure } from './abs-application-failure';
import { createNativeCandidateRecovery } from '../../../editors/blockly-editor/services/blockly-native-candidate-recovery';
import { assertAbsProcedureModelIntents } from './abs-procedure-model-intents';
import { BlocklyService, BlocklyProjectDocument } from '../../../editors/blockly-editor/services/blockly.service';
import { _ProjectService, type OwnedBlocklyDocumentMutation } from '../../../editors/blockly-editor/services/project.service';
import { BlocklyWorkspaceEditLease, fenceBlocklyWorkspaceInput } from '../../../editors/blockly-editor/services/blockly-workspace-edit-lease';
import { composeBlocklyPage, replaceBlocklyPageWorkspace, assertBlocklyDocumentIdentities, BlocklyProjectModelError } from '../../../editors/blockly-editor/services/blockly-project-model';
import { getActiveProjectGenerator, getActiveProjectGeneratorRevision } from '../../../editors/blockly-editor/services/blockly-generator-runtime.service';
import { projectDataRuntime, ProjectDataRuntime, cloneBlocklyJson, projectSaveOutcomeError, materializeGenericProjectDataValues,
  type AilyDataRef, type BlocklySaveAsSnapshot, type ProjectCopySnapshot } from '@domain/project/public-api';
import { assertAbsContractsCompatible } from './abs-contract-compatibility';
import { inspectAbsDraft, canInspectAbsDraft, AbsDraftReadiness } from './abs-draft-readiness';
import { absProgramDocument, orderAbsSharedRoots, retainAbsRootLayout, sameAbsProgram } from './abs-program-state';
import { createAbsProjectSnapshotGuard } from './abs-project-snapshot-guard';
import { AbsBaselineStore, AbsDiskSnapshot, AbsPublishResult, absBaselineKey, type AbsCommittedProgramSnapshot, type AbsHistoryAuthorTarget, type AbsMergedAuthorObservation, type AbsSyncStorageAccess, type AbsSyncStoragePort, type AbsViewResolutionRecord } from './abs-baseline-store';
import { openAbsHostStorage } from './abs-host-storage';
import { absJson, assertAbsBaselineContext, assertCurrentAbsProjection, createAbsProjection, hashAbsText } from './abs-identity-map';
import { AbsProjection, AbsProjectionContracts, AbsSyncError, type AbsIdentityMap } from './abs-state';
import { prepareAbsProjectData } from './abs-project-data';
import { prepareAbsReconciledResources } from './abs-prepared-reconciliation';
import { assertAbsResourceContracts } from './abs-resource-contracts';
import { AbsWorkspaceLoadOptions, assertAbsProjectEnvelope, assertAbsRuntimeShapeSupported, assertAbsWorkspaceReadback, captureAbsWorkspaceState, loadAbsWorkspaceState } from './abs-workspace-state';
import { captureAbsDeclarativeContracts } from './abs-declarative-contracts';
import { bindMediaImportTarget } from '../project-media-target';
import type { MediaImportTarget } from '../project-media-target';
import { layoutAbsNewRoots } from './abs-new-root-layout';
import { fenceBlocklyWorkspaceBumps } from '../../../editors/blockly-editor/services/blockly-workspace-layout-fence';
import { ABS_FULL_REPLACEMENT_VERSION, AbsGenerationCandidateRequest, AbsGenerationEvidence, AbsGenerationValidation,
  assertFullReplacementIntent, generationEvidence, type AbsFullReplacementIntent } from './abs-generation-protocol';
import { inspectAbsGeneration } from './abs-generation-inspection';
import { inspectAbsGenerationForRecovery, recoverAbsLocationMetadata } from './abs-baseline-recovery';
import { describeAbsRepair, type AbsRecoveryArchive } from './abs-generation-repair';
import { publishAbsSaveAs, type AbsSaveAsCapture } from './abs-save-as';
import { planAbsVariableCreations } from './abs-variable-intents';
import { captureAbsBundledProcedures } from './abs-bundled-procedures';
import { captureAbsBlockCapabilities } from './abs-block-capabilities';
import { describeFixedBlockConfiguration, readAbsBlockConfiguration, type AbsBlockConfiguration } from './abs-configured-block';
import { captureAbsCustomFunctions } from './abs-custom-functions';
import { captureAbsVariableDeclarations } from './abs-declaration-intents';
import { planDuplicateRetirement } from './abs-duplicate-models';
import { reconcileRebuiltDeclarations } from './abs-rebuild-renames';
import { preserveRebuiltState, rebuildProjection } from './abs-rebuild';
import { prepareAbsNativeReconciliation, type AbsNativeExecutor } from './abs-native-reconciliation';
import { createAbsReconcilerFactory, type AbsReconcileOptions } from './abs-reconciler';
import type { AbsNativeInstance } from './abs-native-binding';
import { describePreparedAbsSyntax } from './abs-syntax-advice';
import { assertSynchronousNativeCandidate } from '../../../editors/blockly-editor/services/blockly-native-candidate-policy';
import type { PreparedBlocklySave } from '../../../editors/blockly-editor/services/prepared-project-save';
import type { PreparedBlocklyCode } from '../../../editors/blockly-editor/services/prepared-project-code';
import { readAbsBlockStateRequest, planAbsBlockStateChanges } from './abs-block-state';
import { AbsBlockStateAdmission } from './abs-block-state-admission';
import { inspectLiveBlockStates, prepareLiveBlockStateOperation } from '../../../editors/blockly-editor/services/blockly-block-state-operation';
import { serializeAbsFailure } from './abs-diagnostics';
import { normalizeAbsSerializedWorkspace } from './abs-serialized-workspace';
import { assertAbsReadback } from './abs-readback';
import { attachAbsDerivedPublication, describeAbsDerivedOutputs, type AbsDerivedOutputs } from './abs-derived-outputs';
import { AbsJournalReopenAdmission, type AbsJournalReopenObservation } from './abs-journal-reopen';
import { AbsRepairDerivedReports } from './abs-repair-derived';
import { canSaveAbsWorkspace, sameAbsSavedProgram, sameAbsSavedState } from './abs-save-semantics';
import { deferredAbsLoadNormalization, matchesAbsLoadNormalizationReadback, verifyAbsLoadNormalization,
  type AbsLoadNormalizationInput, type AbsLoadNormalizationOutcome } from './abs-load-normalization';
import { describeAbsViewConflict, type AbsViewConflictChoice } from './abs-view-conflict';
import { assertProjectLoadPreserved } from '../../../editors/blockly-editor/services/blockly-project-clean-state';
import { normalizeProjectDataDocument } from '@domain/project/public-api';
import { captureAbsNativeValues } from './abs-native-resources';
import { AbsNativeCandidateFailures } from './abs-native-candidate-failures';
import { assertAbsChangeBinding, type AbsChangeCapture } from './abs-change-evidence';
import { readWorkingCandidate, verifyWorkspaceChanges, workingCandidateBinding } from './abs-working-candidate';
import { acceptedInputEditProof } from './abs-accepted-input-edits';
import { mergeAbsStrictDocument } from './abs-strict-document-merge';
import { mergeWithReview, staleMergeReview, type AbsMergeChoice } from './abs-merge-review';
import { readLegacyCandidateCapture } from './abs-legacy-candidate-capture';
import { inspectLegacyAbsMirrors, refreshInvalidAbsMirrors } from './abs-legacy-mirrors';
import type { AbsAcceptedSourceProof } from './abs-workspace-mode';

type AbsExportOptions = { initialize?: boolean; expectedAbiHash?: string; publish?: boolean; rebind?: string;
  reuseCurrent?: boolean; preserveDraft?: string; synchronize?: boolean; save?: boolean };
interface NativeHistoryProgram {
  ok: true;
  project: string;
  programPublicationVersion: 1;
  evidence: ReturnType<typeof nativeProjectEvidence>;
  abi: string;
  workingProgramChecked?: true;
  workingRevision?: number;
  canvasSaved?: boolean;
  abs?: never;
  acceptedSource?: never;
}

interface AbsDocumentSaveCheckpoint {
  journal: AbsOperationJournal;
  id: string;
  native?: { ref: NativeSaveOperationRef; application: AbsApplicationJournal;
    blockState?: (evidence: NativeSaveBlockStateReceipt['output']) => NativeSaveBlockStateReceipt };
}

export interface AbsWorkspaceSyncOutcome {
  publication: AbsPublishResult;
  /** Only a fully committed, still-current application has an applied revision. */
  appliedRevision?: number;
  requiresReload: boolean;
  warnings: readonly string[];
  evidence?: AbsGenerationEvidence;
  abs?: string;
  reused?: boolean;
  inputAbiHash?: string | null;
  draftArchive?: { generation: string; baseGeneration: string | null; origin?: 'initial-baseline' | 'legacy-mirrors'; hash: string; bytes: number };
  recoveryArchive?: AbsRecoveryArchive;
  derivedOutputs?: AbsDerivedOutputs;
  /** Read-only pre-AI user state for history; never a published generation. */
  historyBase?: { snapshot: string; hash: string; inputAbsHash: string | null };
  acceptedSource?: AbsAcceptedSourceProof;
}

/** Explicit v2 coordinator. Not an automatic legacy-format switch.
 * The editor owns FIFO/lease/runtime, ProjectService owns save preparation/derived outputs,
 * the existing baseline kernel owns publication/recovery, and preload owns the common lock.
 */
@Injectable({ providedIn: 'root' })
export class AbsWorkspaceSyncService {
  private readonly reconcile = createAbsReconcilerFactory(AbsBackgroundComputation.validate);
  private readonly blockStateAdmission = new AbsBlockStateAdmission();
  private readonly journalReopen = new AbsJournalReopenAdmission();
  private readonly repairDerived = new AbsRepairDerivedReports();
  private readonly nativeFailures = new AbsNativeCandidateFailures();
  private nativeFailureContext?: {
    key: string; source: string; request: AbsGenerationCandidateRequest; changes?: AbsChangeCapture;
    context: ReturnType<AbsWorkspaceSyncService['context']>;
    document: string; disk: AbsDiskSnapshot;
  };
  private nativeRecoveryCompletion?: { token: string; requestId: string; assertCurrent: () => void };
  private blockIdentityOffer?: {
    token: string; context: ReturnType<AbsWorkspaceSyncService['context']>; snapshotHash: string;
  };
  private completedJournalReopen?: {
    generation: string; token: string; context: ReturnType<AbsWorkspaceSyncService['context']>;
    documentText: string; pointerHash: string; hashes: { abi: string | null; abs: string | null; map: string | null };
    result: { evidence: AbsGenerationEvidence; abs: string; publication: AbsPublishResult; requiresReload: false };
  };
  /** One short-lived candidate handoff. A wire receipt alone is never prepared state. */
  private preparedValidation?: {
    source: string; key: string; requestKey: string; validation: AbsGenerationValidation; expires: number;
    prepared: Awaited<ReturnType<AbsWorkspaceSyncService['prepareGeneration']>>;
  };
  constructor(private readonly editor: BlocklyService, private readonly project: _ProjectService,
    @Optional() private readonly zone?: NgZone) {
    this.project.setAbsSaveHandler?.(async (path, request, background) => {
      if (path !== this.project.currentProjectPath) throw new AbsSyncError('ABS_CONTEXT_STALE', 'Save belongs to another project.');
      requireProjectProgramPublication();
      if (request && request.version !== 2) throw new AbsSyncError('PROJECT_SAVE_PROTOCOL_UPGRADE_REQUIRED',
        'The current publisher requires its matching durable protocol. No legacy save was started.');
      return this.saveDocument(path, request ?? { version: 2, requestId: `pub2-${crypto.randomUUID()}`, operation: 'project_save' }, undefined, background);
    });
    this.project.setAbsSaveAsHandler?.(path => this.captureSaveAsSnapshot(path));
    this.project.setAbsRuntimeMutationHandler?.((path, mutate, request) => this.saveDocument(path,
      request ?? { version: 2, requestId: `pub2-${crypto.randomUUID()}`, operation: 'project_save' }, { runtime: mutate }));
    this.project.setAbsRuntimeMutationObserver?.(async (path, ref) => {
      const guard = () => {
        if (this.project.currentProjectPath !== path) throw new AbsSyncError('ABS_CONTEXT_STALE', 'The original environment project changed.');
      };
      return observeRuntimePublication(path, ref, guard);
    });
    this.project.setAbsRecoveryCopyHandler?.(path => this.captureRecoveryCopySnapshot(path));
    this.project.setAbsLoadNormalizationHandler?.(input => this.publishLoadedNormalization(input));
  }

  /** Read-only across renderer/host restarts. PID addresses an executor; the
   * durable request and its physical attachment establish the saved fact. */
  async observeNativeSave(path: string, request: ProjectSaveRequest, originalTargetPid?: number,
    viewRevision?: () => number): Promise<ProjectSaveReceiptResponse | null> {
    if (request.version !== 2) return null;
    request = structuredClone(request);
    const guard = () => undefined;
    const port = await openAbsHostStorage(path, guard);
    const project = port.attachment?.root ?? path;
    const identity = await nativeSaveIdentity(project, request);
    return observeNativePublication(port, project, identity, { originalTargetPid, viewRevision, input: request.input });
  }

  private async identityRepairPending(port: AbsSyncStoragePort, storage: AbsSyncStorageAccess, path: string) {
    const lockedPort = { ...port, read: (key: string) => storage.read(key) };
    return await storage.read('prepared.json') !== null
      || !!await new AbsOperationJournal(lockedPort, port.attachment?.root ?? path).inspect();
  }

  /** Edit the exact live canvas, without opening a document publication or
   * relying on an invalid snapshot as rollback authority. */
  recoverBlockIdentities(path: string, action: 'inspect' | 'repair', token?: string) {
    return this.run(async (context, lease) => {
      const scope = { operation: 'block_identity_recovery', project: context.path };
      if (context.path !== path) return { ...scope, ok: false, code: 'ABS_CONTEXT_STALE' };
      const guard = () => { context.assertCurrent(); lease.assertCurrent(); };
      const port = await openAbsHostStorage(path, guard);
      return port.withLock(async storage => {
        const pending = await this.identityRepairPending(port, storage, path);
        guard();
        const plan = this.editor.inspectBlockIdentityRecovery(lease);
        if (action === 'repair') {
          const offer = this.blockIdentityOffer;
          const snapshotHash = await hashAbsText(plan.snapshot);
          guard();
          if (offer?.token === token) this.blockIdentityOffer = undefined;
          if (!offer || offer.token !== token || offer.context.path !== path || !offer.context.isCurrent()
            || offer.snapshotHash !== snapshotHash || !plan.apply || pending) {
            return { ...scope, ok: false, code: 'BLOCKLY_IDENTITY_REPAIR_STALE',
              message: '画布或待处理操作已变化，请重新检查积木 ID。' };
          }
          return { ...scope, ok: true, status: 'repaired', changed: plan.apply(),
            message: '已修复隐藏默认积木的 ID。当前画布待保存。' };
        }
        this.blockIdentityOffer = undefined;
        if (!plan.issues.length) return { ...scope, ok: true, status: 'clean', issues: plan.issues };
        if (!plan.apply || pending) {
          return { ...scope, ok: true, status: 'ambiguous', issues: plan.issues,
            code: pending ? 'ABS_TRANSACTION_PENDING' : plan.reason,
            message: pending ? '工程有待核对的操作，请先确认原操作结果。'
              : '当前身份冲突无法安全自动修复。请保留画布，根据位置核查对应积木及其引用。' };
        }
        const [tokenHash, snapshotHash] = await Promise.all([hashAbsText(crypto.randomUUID()), hashAbsText(plan.snapshot)]);
        guard();
        const repairToken = tokenHash.slice('sha256:'.length);
        this.blockIdentityOffer = { token: repairToken, context, snapshotHash };
        return { ...scope, ok: true, status: 'repairable', token: repairToken, issues: plan.issues };
      });
    }, false, false, false);
  }

  /** One native writer for the original request, including tidy's transform.
   * The existing operation journal preserves the latest full Working view
   * before mutation; export reuses that same checkpoint and commit kernel. */
  private async saveDocument(path: string, request: ProjectSaveRequest,
    change?: { runtime: OwnedBlocklyDocumentMutation } | { history: AbsHistoryPublicationRequest<HistoryEnvironmentPlan> }, background = false): Promise<ProjectSaveOutcome> {
    requireProjectProgramPublication();
    const repairMirrors = !change && request.operation === 'project_save';
    const prepared = await this.run(async (initialContext, lease, initialStore, computation) => {
      let context = initialContext, store = initialStore;
      if (path !== context.path) throw new AbsSyncError('ABS_CONTEXT_STALE', 'The native save target changed.');
      let storageGuard = context.assertCurrent;
      const port = await openAbsHostStorage(context.path, () => { storageGuard(); });
      const project = port.attachment?.root ?? context.path;
      const history = change && 'history' in change ? change.history : undefined;
      const identity = history ? await historyPublicationIdentity(project, history) : await nativeSaveIdentity(project, request);
      const journal = new AbsOperationJournal(port, project), application = new AbsApplicationJournal(port, project);
      const original = await journal.findDocumentSave(identity, context.assertCurrent);
      if (original) return { original: await application.observeNativeSave(identity, context.assertCurrent), project, identity, port };
      // Publication follows the exact binding obtained at inspection. Ordinary
      // saves and native bindings never consult legacy mirrors.
      const legacy = port.nativeProjectVersion === 1 && history && !isNativeProjectEvidence({ binding: history.history.expected })
        ? { port: legacyHistoryStorage(port, 'publication'), generation: history.history.expected.generation } : undefined;
      const native = port.nativeProjectVersion === 1 && !legacy;
      if (repairMirrors && !native) await port.retireMalformedPointers?.(true);
      let before: ReturnType<BlocklyService['captureProjectSnapshot']>;
      try {
        before = this.editor.captureProjectSnapshot(lease);
      } catch (error) {
        // Only an unbound native save may repair the live canvas. Never retry
        // publication or substitute a different document for an owned input.
        if (!repairMirrors || request.input || !(error instanceof BlocklyProjectModelError)
          || error.code !== 'BLOCKLY_DUPLICATE_ID') throw error;
        const repaired = await port.withLock(async storage => {
          if (await this.identityRepairPending(port, storage, path)) return false;
          context.assertCurrent();
          lease.assertCurrent();
          const plan = this.editor.inspectBlockIdentityRecovery(lease);
          if (!plan.apply) return false;
          this.blockIdentityOffer = undefined;
          return plan.apply() > 0;
        });
        if (!repaired) throw error;
        before = this.editor.captureProjectSnapshot(lease);
      }
      if (computation) await this.yieldBackgroundSave();
      const guard = this.atRevision(context.assertCurrent, lease, before);
      if (repairMirrors && !computation) store = new AbsBaselineStore(port, context.scope, true);
      if (!native && repairMirrors && await store.workspaceMode() === 'project-v1')
        await this.ensureSavedProjection(context, store, guard, { retireCleanRuntimeRebuild: true });
      const saved = native ? await readNativeProject(port, guard) : undefined;
      const recipe = saved && this.project.readSavedAbiRecipe?.(path);
      if (saved && recipe !== undefined && recipe !== saved.abi)
        throw new AbsSyncError('ABS_DUAL_EDIT_CONFLICT', 'The saved project changed after this canvas opened. Both versions were kept.');
      const disk = saved ? { abi: saved.abi, abs: null, map: null } : repairMirrors ? await this.captureRepairableDisk(context, store, port, before.document, guard, {
        repairLocation: () => computation ? computation.recoverLocation()
          : this.withoutViewChecks(() => recoverAbsLocationMetadata(port, context.scope, guard, store)),
      }) : await store.captureDisk();
      guard();
      const document = await materializeGenericProjectDataValues(before.document, {
        resolve: async <T>(ref: AilyDataRef) => { const value = await projectDataRuntime.resolve<T>(ref); guard(); return value; },
      });
      const admission = legacy ? new AbsOperationJournal(legacyHistoryStorage(port, 'admission'), project) : journal;
      const admitted = await admission.beginDocumentSave({ request: identity, document, disk }, guard, repairMirrors && !request.input, native);
      if (!admitted.created) return { original: await application.observeNativeSave(identity, context.assertCurrent), project, identity, port };
      const checkpoint: AbsDocumentSaveCheckpoint = { journal, id: admitted.ref.operationId, native: { ref: admitted.ref, application } };
      let transformed = false;
      let historyTarget: AbsHistoryAuthorTarget | undefined;
      const assertOwner = () => {
        lease.assertCurrent();
        if (this.project.currentProjectPath !== path || this.editor.workspace !== initialContext.workspace
          || projectDataRuntime.getSessionToken() !== initialContext.session)
          throw new AbsSyncError('ABS_CONTEXT_STALE', 'The runtime mutation changed its project or workspace owner.');
        this.project.assertProjectDirectory?.(path);
      };
      try {
        if (change) {
          // Runtime replacement is an owned phase, not permission for a stale
          // root/workspace or a second editor operation to adopt this request.
          guard();
          const historyDocument = history ? await this.prepareHistoryDocument(history, document, disk, store, guard, saved) : undefined;
          const target = historyDocument?.document;
          historyTarget = historyDocument?.authorTarget;
          transformed = true; storageGuard = assertOwner;
          if (history) {
            if (history.history.environment) {
              const environmentPort = this.project as _ProjectService & {
                restoreHistoryEnvironment?: (environment: HistoryEnvironmentPlan, target: BlocklyProjectDocument,
                  owner: BlocklyWorkspaceEditLease, check: () => void, publication: NativeSaveOperationRef) => Promise<void>;
              };
              if (!environmentPort.restoreHistoryEnvironment) throw new AbsSyncError('PROJECT_PROGRAM_HOST_UPDATE_REQUIRED', 'History environment restoration is unavailable.');
              await environmentPort.restoreHistoryEnvironment(history.history.environment, target!, lease, assertOwner, admitted.ref);
            } else await this.editor.loadProjectDocumentSettled(target!, lease, assertOwner);
            assertOwner();
            assertProjectLoadPreserved(target!, this.editor.captureProjectSnapshot(lease).document,
              state => this.editor.getWorkspaceLoadReadbackView(state));
          } else if ('runtime' in change) await change.runtime(lease, assertOwner, admitted.ref);
          assertOwner();
          context = this.context(true);
          if (context.path !== path || context.workspace !== initialContext.workspace) assertOwner();
          storageGuard = context.assertCurrent;
          store = await this.store(context, !native, legacy?.port);
          if (target) await this.verifyHistoryDocument(target, context, lease);
        } else if (request.operation === 'blocks_tidy') {
          const roots = context.workspace.getTopBlocks(false);
          if (roots.length <= 1) {
            const facts: NativeSaveResultFacts = { projectSaved: false, generatedCodePublished: false, partial: false,
              publication: { status: 'NOT_COMMITTED' }, requiresReload: false, code: 'BLOCKS_TIDY_NOOP' };
            await application.completeNativeSave(admitted.ref, facts, context.assertCurrent);
            await journal.finish(admitted.ref.operationId, context.assertCurrent);
            return { facts, ref: admitted.ref, project, identity, port };
          }
          guard();
          const runtime = window['Blockly'], group = runtime.Events.getGroup();
          runtime.Events.setGroup(true);
          try { transformed = true; context.workspace.cleanUp(); }
          finally { runtime.Events.setGroup(group); }
          guard(); // A layout change is allowed; a program/owner change is not.
        }
        const outcome = saved ? await this.saveNativeDocument(context, lease, port, saved, checkpoint, background)
          : await this.exportInContext(context, lease, store, { save: true },
            legacy ? { expected: disk, generation: legacy.generation } : undefined, checkpoint, computation, historyTarget);
        if (outcome.publication.status !== 'COMMITTED' || outcome.requiresReload || !outcome.evidence) {
          throw Object.assign(new AbsSyncError('ABS_SAVE_INCOMPLETE', outcome.publication.error ?? 'The original native publication is not complete.'),
            { publication: outcome.publication, projectSaved: outcome.publication.abiSaved === true,
              generatedCodePublished: false, partial: outcome.publication.abiSaved === true });
        }
        let linkedEnvironmentError: string | undefined;
        if (change && ('runtime' in change || history?.history.environment)) {
          try {
            // The source seal already proves this request. Resolve its exact
            // Main-owned environment before the generic dependency post-effect.
            await settleLinkedProjectEnvironment(project, () => { context.assertCurrent(); lease.assertCurrent(); }, admitted.ref);
          } catch (error) {
            linkedEnvironmentError = error instanceof Error ? error.message : String(error);
          }
        }
        return { outcome, ref: admitted.ref, project, identity, port, linkedEnvironmentError };
      } catch (error) {
        if (background) console.warn('Background project save failed:', error instanceof Error ? error.stack : error);
        // The journal checks the source preimage under its lock. A linked
        // change must restore the original definitions before reading back Working.
        try {
          const runtimeChange = transformed && change && ('runtime' in change
            || history?.history.environment && (error as any)?.code === 'LIBRARY_HISTORY_RUNTIME_INCOMPLETE');
          const guard = runtimeChange ? assertOwner : () => { context.assertCurrent(); lease.assertCurrent(); };
          guard();
          if (runtimeChange) storageGuard = guard;
          const rollbackStore = runtimeChange ? new AbsBaselineStore(port, context.scope) : store;
          const current = native ? { abi: await port.read('project.abi'), abs: null, map: null } : await rollbackStore.captureDisk();
          if (absJson(current) !== absJson(disk) || (native ? await port.read('native-prepared.json') !== null : await rollbackStore.inspectPending())) throw error;
          const linked = runtimeChange
            ? await findLinkedProjectEnvironment(project, admitted.ref, guard) : undefined;
          const failure: NativeSaveResultFacts = { projectSaved: false, generatedCodePublished: false, partial: false,
            publication: { status: 'NOT_COMMITTED' }, requiresReload: false,
            code: typeof (error as any)?.code === 'string' ? (error as any).code : 'ABS_NATIVE_SAVE_FAILED',
            error: error instanceof Error ? error.message : String(error),
            ...(error instanceof AbsSyncError && error.diagnostic ? {
              diagnostic: { code: error.code, message: error.message, blockIds: error.blockIds },
            } : {}) };
          if (linked) {
            // The intact source preimage proves noncommit under the native
            // lock. Restore the old field definitions before loading Working.
            await application.completeNativeSave(admitted.ref, failure, guard);
            if (!await settleLinkedProjectEnvironment(project, guard, admitted.ref, undefined, 'NOT_COMMITTED')) throw error;
            await this.project.restoreRolledBackEnvironmentRuntime(before.document, lease, guard, linked.requestId);
            assertProjectLoadPreserved(before.document, this.editor.captureProjectSnapshot(lease).document);
            await journal.restored(admitted.ref.operationId, guard);
            return { facts: failure, ref: admitted.ref, project, identity, port, environmentRolledBack: true };
          }
          if (transformed) await this.editor.restoreProjectWorkspaceSnapshotSettled(before.document, lease, guard,
            composeBlocklyPage(before.document, context.scope.pageId).blocks.blocks.map(block => block.id));
          if (!background) assertProjectLoadPreserved(before.document, this.editor.captureProjectSnapshot(lease).document);
          await application.completeNativeSave(admitted.ref, failure, guard);
          await journal.restored(admitted.ref.operationId, guard);
          if (history?.history.environment?.localSources) {
            if (await settleLinkedProjectEnvironment(project, guard, admitted.ref, undefined, 'NOT_COMMITTED')) {
              await this.project.restoreRolledBackEnvironmentRuntime(before.document, lease, guard, history.history.environment.requestId);
            }
          }
          return { facts: failure, ref: admitted.ref, project, identity, port };
        } catch (rollbackError) {
          // An unverified rollback leaves the original recovery records available.
          if (rollbackError !== error) console.warn('Original project publication recovery did not complete:', rollbackError);
          throw error;
        }
      }
    }, true, !!change, !repairMirrors, background);
    if ('original' in prepared) {
      const response = nativeSaveObservationResponse(prepared.project, prepared.identity, prepared.original!, prepared.port.executor);
      if (response?.saveReceipt.state === 'completed' && response.result) return response.result as unknown as ProjectSaveOutcome;
      throw new AbsSyncError('ABS_NATIVE_SAVE_PENDING', 'The exact native save is retained; observe it without starting another writer.');
    }
    if ('facts' in prepared && prepared.facts) return {
      ...nativeSaveResult(prepared.project, prepared.identity, prepared.facts),
      ...(prepared.environmentRolledBack ? { environmentRolledBack: true } : {}),
    };
    const result = prepared.outcome!;
    let dependencyError = prepared.linkedEnvironmentError;
    try {
      this.project.assertProjectDirectory?.(path);
      if (!dependencyError) await window['libraryDependencies']?.save(path);
    }
    catch (error) { dependencyError = error instanceof Error ? error.message : String(error); }
    const generatedCodePublished = result.derivedOutputs?.published ?? result.warnings.length === 0;
    const partial = !generatedCodePublished || !!dependencyError;
    const facts: NativeSaveResultFacts = { projectSaved: true, generatedCodePublished, partial,
      publication: { ...result.publication, status: 'COMMITTED' }, requiresReload: false, evidence: result.evidence!, warnings: result.warnings,
      ...(result.publication.acceptedSource ? { acceptedSource: result.publication.acceptedSource } : {}),
      ...(result.derivedOutputs ? { derivedOutputs: result.derivedOutputs as unknown as Record<string, unknown> } : {}),
      dependencyState: { saved: !dependencyError },
      ...(partial ? { code: dependencyError ? 'PROJECT_DEPENDENCY_SAVE_FAILED' : result.derivedOutputs?.code ?? 'PROJECT_DERIVED_OUTPUT_PENDING',
        error: [result.derivedOutputs?.error, dependencyError].filter(Boolean).join('\n') || result.warnings.join('\n') } : {}),
    };
    // Post-effects update the result of the same sealed source publication.
    // If this append fails the original source is still observable as committed
    // with pending effects; no business save is replayed.
    await new AbsApplicationJournal(prepared.port, prepared.project).completeNativeSave(prepared.ref!, facts, () => undefined);
    return nativeSaveResult(prepared.project, prepared.identity, facts);
  }

  async inspectHistoryProgram(checkWorking = false, verifyNativeCanvas = false, nativeHistory = true) {
    if (checkWorking || verifyNativeCanvas) {
      const context = this.context();
      return this.editor.runProjectOperation(async () => {
        context.assertCurrent();
        const lease = this.editor.acquireWorkspaceEditLease();
        try {
          const working = this.editor.captureProjectSnapshot(lease);
          const atRevision = this.atRevision(context.assertCurrent, lease, working);
          const guard = () => {
            try { atRevision(); }
            catch (error) {
              if (error instanceof AbsSyncError && error.code === 'ABS_REVISION_STALE') {
                throw new AbsSyncError('ABS_HISTORY_PROGRAM_CHANGED', 'The Blockly program changed during History inspection.');
              }
              throw error;
            }
          };
          return await this.readHistoryProgram(context.path, guard, nativeHistory || verifyNativeCanvas, working.document,
            verifyNativeCanvas ? { revision: working.revision, checkWorking } : undefined);
        } finally { lease.release(); }
      });
    }
    const path = this.project.currentProjectPath, guard = () => {
      if (!path || this.project.currentProjectPath !== path) throw new AbsSyncError('ABS_CONTEXT_STALE', 'The history project changed.');
    };
    return this.readHistoryProgram(path, guard, nativeHistory);
  }

  private async saveNativeDocument(context: ReturnType<AbsWorkspaceSyncService['context']>, lease: BlocklyWorkspaceEditLease,
    port: AbsSyncStoragePort, saved: NativeProjectSnapshot, checkpoint: AbsDocumentSaveCheckpoint, background: boolean) {
    return this.withoutViewChecks(async () => {
      const owner = () => { context.assertCurrent(); lease.assertCurrent(); };
      if (background) await this.yieldBackgroundSave();
      const generated = await this.withViewChecks(() => this.editor.prepareProjectCode(owner, lease));
      const snapshot = this.editor.captureProjectSnapshot(lease);
      if (generated && generated.revision !== snapshot.revision)
        throw new AbsSyncError('ABS_RUNTIME_CAPTURE_CHANGED', 'Prepared code no longer belongs to the current canvas.');
      const atRevision = this.atRevision(context.assertCurrent, lease, snapshot);
      atRevision();
      // User edits after this capture stay dirty. Never publish a stale preview.
      if (background) { lease.allowUserEdits?.(); await this.yieldBackgroundSave(); }
      const guard = background ? owner : () => { atRevision(); };
      const prepared = await this.project.prepareSave(snapshot.document, guard);
      const { ref, application } = checkpoint.native!;
      const generation = crypto.randomUUID();
      const evidence = nativeProjectEvidence(context.scope, await hashAbsText(prepared.abiText), generation);
      await commitNativeProject(port, { requestId: ref.request.requestId, generation, abi: prepared.abiText, expectedAbi: saved.abi,
        beforeCommit: async access => {
          const operation = JSON.parse(await access.read('operation.json') ?? '{}');
          if (operation.id !== checkpoint.id || operation.state !== 'pending')
            throw new AbsSyncError('ABS_TRANSACTION_CONFLICT', 'The native save no longer owns its original operation.');
          await application.stageNativeSave({ ref, evidence, inputAbiHash: saved.abiHash,
            ...(checkpoint.native?.blockState ? { blockState: checkpoint.native.blockState(evidence) } : {}) }, guard, access);
        },
      }, guard);
      if (!await application.sealNativeSave(ref, guard))
        throw new AbsSyncError('ABS_COMMIT_UNCERTAIN', 'The original native project commit has not been sealed.');
      await checkpoint.journal.finish(checkpoint.id, guard);
      let derived = describeAbsDerivedOutputs(generated);
      try {
        const publishPreview = () => !background || this.editor.captureProjectSnapshot(lease).revision === snapshot.revision;
        derived = attachAbsDerivedPublication(derived, await this.withViewChecks(() =>
          this.project.publishPreparedSaveOutputs(context.path, prepared, generated ?? null, guard, { publishPreview })));
      } catch (error) { derived = describeAbsDerivedOutputs(generated, { error }); }
      const publication: AbsPublishResult = { native: true, status: 'COMMITTED', generation,
        abiSaved: true, absMirrored: false, mapPublished: false };
      return { publication, evidence, requiresReload: false, warnings: derived.warnings, derivedOutputs: derived.output };
    });
  }

  private async readHistoryProgram(path: string, guard: () => void, nativeHistory: boolean, working?: BlocklyProjectDocument,
    canvas?: { revision: number; checkWorking: boolean }) {
    const port = await openAbsHostStorage(path, guard);
    // A pre-native reader verifies an already committed ABS generation. Never
    // generate mirrors for it or fall back once the native writer owns the disk.
    const legacy = port.nativeProjectVersion === 1 && !nativeHistory && !await hasNativeHistoryHead(port)
      && await port.read('committed.json') !== null;
    if (port.nativeProjectVersion === 1 && !legacy) {
      const current = await observeNativeHead(port, guard);
      if (!current.abi || !current.abiHash) throw new AbsSyncError('ABS_HISTORY_BASELINE_REQUIRED', 'History needs a saved native document.');
      const document = JSON.parse(current.abi);
      const comparison = { normalize: (value: unknown) => this.editor.normalizeProjectAbi(value),
        resolve: <T>(ref: AilyDataRef) => projectDataRuntime.resolve<T>(ref), assertCurrent: guard };
      const checkProgram = working && (!canvas || canvas.checkWorking);
      if (checkProgram && !await sameAbsSavedProgram(document, working, comparison))
        throw new AbsSyncError('ABS_HISTORY_PROGRAM_CHANGED', 'The Blockly program differs from the saved project.');
      const canvasSaved = canvas && working ? await sameAbsSavedState(document, working, comparison) : undefined;
      const latest = await observeNativeHead(port, guard);
      if (latest.abi !== current.abi || latest.generation !== current.generation)
        throw new AbsSyncError('ABS_HISTORY_BASELINE_STALE', 'The saved head changed during History inspection.');
      guard();
      const evidence = nativeProjectEvidence({ projectKey: path, pageId: document.activePageId ?? working?.activePageId ?? '' },
        current.abiHash, current.generation);
      const program: NativeHistoryProgram = { ok: true, project: path, programPublicationVersion: 1, evidence, abi: current.abi,
        ...(checkProgram ? { workingProgramChecked: true as const } : {}),
        ...(canvas ? { workingRevision: canvas.revision, canvasSaved } : {}) };
      return program;
    }
    const store = new AbsBaselineStore(port, { projectKey: path, pageId: '' });
    const snapshot = await store.readCommittedSnapshot(); guard();
    if (!snapshot || snapshot.abi === null) throw new AbsSyncError('ABS_HISTORY_BASELINE_REQUIRED', 'History requires an existing complete saved snapshot.');
    const acceptedSource = await store.acceptedSourceProof(snapshot.projection.map.generation); guard();
    const evidence = await generationEvidence(snapshot.projection, snapshot.abi);
    if (working) {
      const matches = await sameAbsSavedProgram(JSON.parse(snapshot.abi), working, {
        normalize: value => this.editor.normalizeProjectAbi(value), resolve: ref => projectDataRuntime.resolve(ref), assertCurrent: guard,
      });
      if (!matches) throw new AbsSyncError('ABS_HISTORY_PROGRAM_CHANGED', 'The Blockly program differs from the saved project.');
    }
    if (working || legacy) {
      const pointer = await port.read('committed.json');
      if (pointer === null || await hashAbsText(pointer) !== snapshot.pointerHash || legacy && await hasNativeHistoryHead(port)) {
        throw new AbsSyncError('ABS_HISTORY_BASELINE_STALE', 'The saved head changed during History inspection.');
      }
      if (legacy && await port.read('prepared.json') !== null)
        throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'An earlier ABS publication is still pending.');
      guard();
    }
    return { ok: true, project: path, programPublicationVersion: 1,
      evidence, abs: snapshot.projection.abs, ...(working ? { workingProgramChecked: true as const } : {}),
      ...(acceptedSource ? { acceptedSource } : {}) };
  }

  /** Runtime readiness boundary under the original project FIFO/editor lease.
   * Unlike static discovery, it may publish a pristine project's first saved
   * baseline; final mode selection also requires the native publication lock. */
  prepareWorkspaceModeMigration() {
    return this.run(async (context, lease, store) => {
      let working = this.editor.captureProjectSnapshot(lease);
      let check = this.atRevision(context.assertCurrent, lease, working);
      const guard = () => { check(); };
      const port = await openAbsHostStorage(context.path, guard);
      // Native projects bind to their physical attachment, including before
      // the first save. Negotiation must never bootstrap or repair ABS files.
      if (port.nativeProjectVersion === 1) {
        const reply = await absWorkspaceProtocol(context.path, { version: 1 }, guard, port);
        // Pre-native Chat requires an explicit deferral to stay in overlay mode
        // when the host advertises project-v1 but cannot prepare a legacy baseline.
        if (!reply.ok || !('protocol' in reply) || !('workspaceMode' in reply.protocol)
          || reply.protocol.workspaceMode !== 'overlay-v1') return reply;
        return { ...reply, migrationDeferred: { version: 1 as const, reason: 'saved-program-unavailable' as const } };
      }
      await port.retireMalformedPointers?.(true);
      if (await store.workspaceMode() === 'project-v1') await this.ensureSavedProjection(context, store, guard);
      const protocol = await absWorkspaceProtocol(context.path, { version: 1 }, guard, port); guard();
      if (await store.workspaceMode() === 'project-v1') {
        if (!protocol.ok && (!('code' in protocol) || protocol.code !== 'ABS_WORKSPACE_MODE_UNINITIALIZED')) return protocol;
        await this.captureRepairableDisk(context, store, port, working.document, guard);
        if (protocol.ok) return protocol;
        await this.withoutViewChecks(() => prepareWorkspaceMigrationProof(port, working, guard, 'project-v1'));
        guard();
        return absWorkspaceProtocol(context.path, { version: 1 }, guard, port);
      }
      if (!protocol.ok) return protocol;
      const accepted = await store.readCommittedSnapshot();
      const pending = await store.inspectPending(), journal = await new AbsOperationJournal(port, context.path).inspect(); guard();
      const deferred = (reason: 'saved-program-unavailable' | 'source-projection-present' | 'publication-pending' | 'saved-working-differs') =>
        ({ ...protocol, migrationDeferred: { version: 1 as const, reason } });
      if (pending || journal) return deferred('publication-pending');
      const disk = await this.captureRepairableDisk(context, store, port, working.document, guard);
      const legacy = await inspectLegacyAbsMirrors(disk, accepted?.projection); guard();
      if (accepted?.abi === null && !legacy) return deferred('saved-program-unavailable');
      // Relocated projects still require the existing rebind proof.
      if (accepted && accepted.projection.map.scope.projectKey === context.scope.projectKey
        && !legacy && disk.abi !== null && accepted.abi !== disk.abi
        && disk.abs === accepted.projection.abs && disk.map === absMapJson(accepted.projection.map)) {
        const matchesCanvas = await sameAbsSavedProgram(JSON.parse(disk.abi), working.document, {
          normalize: value => this.editor.normalizeProjectAbi(value), resolve: ref => projectDataRuntime.resolve(ref), assertCurrent: guard,
        });
        guard();
        if (!matchesCanvas) return deferred('saved-working-differs');
        const projection = await this.projectSavedAbi(context, disk.abi, guard);
        guard();
        let generation: string;
        try {
          generation = await store.stage({ projection, mode: 'import', abi: disk.abi, inputAbs: disk.abs,
            expected: disk }, accepted.pointerHash);
        } catch (error) {
          // An older writer may use JSON formatting the compact ABI recipe cannot reproduce.
          // Keep the original bytes and use the live overlay until an actual save.
          if ((error as { code?: string })?.code === 'ABS_ABI_DERIVATION_INVALID') {
            guard(); return deferred('source-projection-present');
          }
          throw error;
        }
        // The exact ABI is already on disk. Only publish its derived ABS and map under the original CAS.
        const refreshed = await store.commit(generation, guard, async () => guard());
        if (refreshed.status !== 'COMMITTED') throw new AbsSyncError('ABS_WORKSPACE_MIGRATION_CONFLICT',
          'The saved project changed during workspace projection refresh.');
      }
      let draftArchive: AbsWorkspaceSyncOutcome['draftArchive'];
      if (!accepted || legacy) {
        const reason = disk.abi === null ? 'saved-program-unavailable'
          : !legacy && (disk.abs !== null || disk.map !== null) ? 'source-projection-present'
          : (this.project.hasUnsavedChangesAtLoadedAbi(context.path, disk.abi, working.document)
            ?? (absJson(this.editor.normalizeProjectAbi(JSON.parse(disk.abi))) !== absJson(this.editor.normalizeProjectAbi(working.document))))
            ? 'saved-working-differs' : undefined;
        if (reason) return deferred(reason);
        // Only the acknowledged saved canvas may bootstrap this engine.
        // The normal publisher retains any displaced historical draft in the
        // immutable generation before changing mirrors under their original CAS.
        const initialized = await this.exportInContext(context, lease, store, { initialize: true, save: true },
          { expected: disk, generation: accepted?.projection.map.generation ?? null }); guard();
        if (initialized.publication.status !== 'COMMITTED') throw new AbsSyncError('ABS_WORKSPACE_MIGRATION_PENDING',
          'The first accepted publication must settle before workspace migration.');
        draftArchive = initialized.draftArchive;
        working = this.editor.captureProjectSnapshot(lease);
        check = this.atRevision(context.assertCurrent, lease, working);
      }
      const migration = await this.withoutViewChecks(() => prepareWorkspaceMigrationProof(port, working, guard)); guard();
      return { ...protocol, migration, ...(draftArchive ? { draftArchive } : {}) };
    }, false, true, false);
  }

  async migrateWorkspaceMode(input: Record<string, any>) {
    if (input['version'] !== 1 || !/^[a-f0-9]{64}$/.test(input['recordHash'] ?? '')
      || Object.keys(input).some(key => !['version', 'recordHash'].includes(key)))
      throw new AbsSyncError('ABS_REQUEST_INVALID', 'Mode migration requires its exact immutable prepared record.');
    const selection = await this.run(async (context, lease) => {
      const working = this.editor.captureProjectSnapshot(lease), check = this.atRevision(context.assertCurrent, lease, working);
      const guard = () => { check(); };
      const port = await openAbsHostStorage(context.path, guard);
      const request = await verifyWorkspaceMigrationRecord(port, input['recordHash'], working, guard); guard();
      const select = window['fs']?.selectProjectWorkspaceMode;
      if (typeof select !== 'function') throw new AbsSyncError('ABS_STORAGE_HOST_UNAVAILABLE', 'The native mode selector is unavailable.');
      const selected = await select(context.path, request, guard); guard();
      if (selected?.ok !== true) throw new AbsSyncError(selected?.error?.code ?? 'ABS_WORKSPACE_MIGRATION_CONFLICT',
        selected?.error?.message ?? 'The native mode selection did not complete.');
      const migrationReceipt = selected.value;
      // The former storage capability was revoked by the mode switch. Obtain
      // fresh proof rather than reading through that old mode-bound capability.
      const protocol = await absWorkspaceProtocol(context.path, { version: 1 }, guard); guard();
      if (!protocol.ok) return { ...protocol, migrationReceipt };
      return { ...protocol, migrationReceipt };
    }, false, true, false);
    return { ...selection, operation: 'abs_workspace_migrate' };
  }

  async publishHistoryProgram(input: unknown) {
    requireProjectProgramPublication();
    const envelope = await readAbsHistoryPublication(input, false);
    const original = await this.observeHistoryProgram(envelope);
    if (original.code !== 'ABS_HISTORY_PUBLICATION_NOT_FOUND') return original;
    const path = this.project.currentProjectPath, guard = () => {
      if (!path || this.project.currentProjectPath !== path) throw new AbsSyncError('ABS_CONTEXT_STALE', 'The history project changed before publication.');
    };
    const port = await openAbsHostStorage(path, guard);
    const request = await port.withLock(storage => readAbsHistoryPublication(envelope, true,
      hash => storage.read(`history-objects/${hash.slice(7)}`)));
    guard();
    await this.saveDocument(path, { version: 2, requestId: request.requestId, operation: 'project_save' }, { history: request });
    return this.observeHistoryProgram(request);
  }

  async observeHistoryProgram(input: unknown, originalTargetPid?: number,
    path = this.project.currentProjectPath): Promise<AbsObservedProgramPublication> {
    const guard = () => {
      if (!path || this.project.currentProjectPath !== path) throw new AbsSyncError('ABS_CONTEXT_STALE', 'The history observer project changed.');
    };
    guard();
    const request = await readAbsHistoryPublication(input, false);
    const port = await openAbsHostStorage(path, guard), project = port.attachment?.root ?? path;
    const identity = await historyPublicationIdentity(project, request);
    const application = new AbsApplicationJournal(port, project);
    let observed = await application.observeNativeSave(identity, guard);
    if ((observed.state === 'pending' || observed.state === 'unknown') && observed.ref
      && (originalTargetPid === undefined || observed.ref.executor.hostPid === originalTargetPid)
      && await new AbsOperationJournal(port, project).settleRestoredHistorySave(observed.ref, guard)) {
      observed = await application.observeNativeSave(identity, guard);
    }
    if (observed.state === 'completed' && observed.result.publication.status === 'NOT_COMMITTED'
      && request.history.environment?.localSources
      && (originalTargetPid === undefined || observed.ref.executor.hostPid === originalTargetPid)) {
      const host = window['libraryDependencies'], ref = observed.ref;
      const pending = await host?.pendingEnvironment?.(project);
      guard();
      if (pending?.some(entry => entry.programRef.request.requestId === ref.request.requestId)
        || this.editor.isLibraryRuntimeReady?.() === false) {
        observed = { state: 'pending', ref, code: 'ABS_HISTORY_ENVIRONMENT_PENDING', publication: { status: 'UNKNOWN' } };
      }
    }
    if (port.nativeProjectVersion === 1 && observed.state === 'completed' && observed.current
      && observed.result.publication.status === 'COMMITTED' && !isNativeProjectEvidence(observed.result.evidence)
      && await hasNativeHistoryHead(port)) {
      // The original receipt remains durable even if a native writer took over
      // without changing the ABI bytes or the old generation pointer.
      observed = { ...observed, current: false };
    }
    const response = nativeSaveObservationResponse(project, identity, observed, port.executor, originalTargetPid);
    return { ...(response ?? { ok: true, saveReceipt: { version: 2, requestId: identity.requestId, project,
      operation: 'history_restore', state: 'unknown' }, code: 'ABS_HISTORY_PUBLICATION_NOT_FOUND' }),
      project: path, operation: 'abs_recovery', historyPublication: historyPublicationReference(request, identity) };
  }

  async observeBlockState(input: unknown, originalTargetPid?: number,
    path = this.project.currentProjectPath, viewRevision?: () => number): Promise<AbsObservedProgramPublication> {
    const request = readAbsBlockStateRequest(input);
    if (request.action !== 'update') throw new AbsSyncError('ABS_REQUEST_INVALID', 'State observation requires the original update request.');
    const port = await openAbsHostStorage(path, () => undefined), project = port.attachment?.root ?? path;
    const identity = await blockStatePublicationIdentity(project, request);
    const observed = await observeNativePublication(port, project, identity, { originalTargetPid, viewRevision });
    return { ...(observed
      ?? { ok: true, saveReceipt: { version: 2, requestId: identity.requestId, project, operation: 'blocks_set_state', state: 'unknown' },
        code: 'ABS_BLOCK_STATE_PUBLICATION_NOT_FOUND' }), operation: 'abs_recovery', project,
      statePublication: blockStatePublicationReference(request, identity) };
  }

  private async prepareHistoryDocument(request: AbsHistoryPublicationRequest<HistoryEnvironmentPlan>, working: unknown,
    disk: AbsDiskSnapshot, store: AbsBaselineStore, guard: () => void, native?: NativeProjectSnapshot): Promise<{ document: BlocklyProjectDocument; authorTarget: AbsHistoryAuthorTarget }> {
    const saved = native ? null : await store.readCommittedSnapshot(); guard();
    const binding = native?.abi && native.abiHash
      ? nativeProjectEvidence({ projectKey: this.project.currentProjectPath, pageId: JSON.parse(native.abi).activePageId ?? '' },
        native.abiHash, native.generation).binding
      : saved?.abi ? (await generationEvidence(saved.projection, saved.abi)).binding : null;
    if (!binding || absJson(binding) !== absJson(request.history.expected)) {
      throw new AbsSyncError('ABS_HISTORY_BASELINE_STALE', 'The saved head changed before history publication; the original Working document is retained.');
    }
    const decode = async (source: string, format?: 'abs' | 'abi') => {
      if (format !== 'abi') return (await decodeAbsState(source)).document;
      let document: BlocklyProjectDocument;
      try { document = JSON.parse(source); }
      catch { throw new AbsSyncError('ABS_HISTORY_DOCUMENT_INVALID', 'The retained ABI snapshot is not valid JSON.'); }
      if (document?.schemaVersion !== 3 || !Array.isArray(document.pages) || !document.pages.length || !document.sharedModel
        || !Array.isArray(document.sharedModel.procedureBlocks) || typeof document.activePageId !== 'string'
        || document.pages.some(page => typeof page?.id !== 'string' || !Array.isArray(page?.content?.blocks?.blocks))
        || !document.pages.some(page => page.id === document.activePageId)) {
        throw new AbsSyncError('ABS_HISTORY_DOCUMENT_INVALID', 'Only a complete retained project document can be imported from legacy ABI history.');
      }
      assertBlocklyDocumentIdentities(document); return document;
    };
    const base = await decode(request.history.base.source!, request.history.base.format);
    const comparison = {
      normalize: (value: unknown) => this.editor.normalizeProjectAbi(value),
      resolve: async <T>(ref: AilyDataRef) => { const value = await projectDataRuntime.resolve<T>(ref); guard(); return value; },
      assertCurrent: guard,
    };
    let persisted: unknown;
    try { if (disk.abi !== null) persisted = JSON.parse(disk.abi); } catch { /* A malformed ABI is a competing edit. */ }
    if (!persisted || !await sameAbsSavedProgram(base, working, comparison)
      || !await sameAbsSavedProgram(base, persisted, comparison)) {
      throw new AbsSyncError('ABS_HISTORY_PROGRAM_CHANGED', 'The Blockly program changed after this History checkpoint.');
    }
    if (saved && disk.abs !== saved.projection.abs) {
      const currentHash = disk.abs === null ? null : await hashAbsText(disk.abs);
      let recognized = saved.authorSource?.hash === currentHash;
      if (recognized && disk.abs !== null && saved.authorSource?.disposition === 'preserved') {
        recognized = await store.hasPublishedHistoryAuthor(disk.abs);
      }
      if (!recognized && disk.abs !== null && saved.workspaceMode === 'project-v1') {
        // Lex can finish a verified author transition after the native receipt
        // has sealed. The current generation's source proof accounts for it.
        recognized = disk.abs === await store.readAcceptedAuthorInput(saved.projection.map.generation);
      }
      if (!recognized && disk.abs !== null) {
        const decoded = await decodeAbsState(disk.abs).catch(() => undefined);
        recognized = !!decoded && await sameAbsSavedProgram(base, decoded.document, comparison);
      }
      guard();
      if (!recognized) throw new AbsSyncError('ABS_HISTORY_PROGRAM_CHANGED', 'The editable ABS source changed after this History checkpoint.');
    }
    const source = request.history.source!, format = request.history.candidate.format;
    const target = await decode(source, format);
    const materialize = (document: unknown) => materializeGenericProjectDataValues(document, {
      resolve: async <T>(ref: AilyDataRef) => { const value = await projectDataRuntime.resolve<T>(ref); guard(); return value; },
    });
    const baseDocument = await materialize(base), targetDocument = await materialize(target);
    guard();
    const desired = mergeAbsHistoryDocument(baseDocument as BlocklyProjectDocument, working as BlocklyProjectDocument,
      targetDocument as BlocklyProjectDocument);
    if (desired?.schemaVersion !== 3 || !Array.isArray(desired.pages) || !desired.sharedModel
      || typeof desired.activePageId !== 'string' || !desired.pages.some(page => page.id === desired.activePageId)) {
      throw new AbsSyncError('ABS_HISTORY_DOCUMENT_INVALID', 'History did not contain a complete project document; its original bytes are retained.');
    }
    return { document: this.editor.normalizeProjectAbiForLoad(desired), authorTarget: { source, format, document: target } };
  }

  private async verifyHistoryDocument(document: BlocklyProjectDocument,
    context: ReturnType<AbsWorkspaceSyncService['context']>, lease: BlocklyWorkspaceEditLease) {
    const current = this.editor.captureProjectSnapshot(lease), guard = this.atRevision(context.assertCurrent, lease, current);
    assertProjectLoadPreserved(document, current.document, state => this.editor.getWorkspaceLoadReadbackView(state));
    const replay = this.editor.captureNativeReplay?.();
    if (replay) {
      const state = composeBlocklyPage(document, document.activePageId);
      const { evaluateNativeCandidate } = await import('../../../editors/blockly-editor/services/blockly-native-candidate');
      const verified = await evaluateNativeCandidate({ steps: replay.steps, graphics: replay.graphics, blocks: [],
        values: await captureAbsNativeValues(state, guard), verify: { state, contracts: { fields: {} } } },
        { assertCurrent: () => { guard(); replay.assertCurrent(); } });
      assertAbsReadback(state, normalizeAbsSerializedWorkspace(verified.state));
    }
    guard();
  }

  /** Trusted open-path continuation, after native readback and release of the
   * load lease. Normalization is not an ABS edit and never consumes a draft.
   * The old saved recipe and all mirrors are archived before the same save
   * journal publishes a new generation under the ordinary FIFO/editor lease. */
  publishLoadedNormalization(input: AbsLoadNormalizationInput): Promise<AbsLoadNormalizationOutcome> {
    input.assertCurrent();
    if (input.projectPath !== this.project.currentProjectPath) {
      return Promise.resolve(deferredAbsLoadNormalization(input.projectPath, 'ABS_CONTEXT_STALE'));
    }
    return this.run(async (context, lease, store) => {
      const assertContext = () => { context.assertCurrent(); input.assertCurrent(); lease.assertCurrent(); };
      const quarantineCurrent = (reason: string) => {
        if (!context.isCurrent()) return;
        try { assertContext(); } catch { return; }
        lease.quarantine(reason);
      };
      assertContext();
      const port = await openAbsHostStorage(context.path, assertContext);
      if (port.nativeProjectVersion !== 1 && !await verifyAbsLoadNormalization(store, input, context.scope)) {
        return deferredAbsLoadNormalization(context.path, 'ABS_LOAD_NORMALIZATION_DEFERRED');
      }
      const snapshot = this.editor.captureProjectSnapshot(lease);
      if (!matchesAbsLoadNormalizationReadback(input, snapshot)) {
        return deferredAbsLoadNormalization(context.path, 'ABS_LOAD_NORMALIZATION_READBACK_CHANGED');
      }
      const guard = () => {
        assertContext();
        const current = this.editor.captureProjectSnapshot(lease);
        if (!matchesAbsLoadNormalizationReadback(input, current)) {
          throw new AbsSyncError('ABS_LOAD_NORMALIZATION_READBACK_CHANGED', 'Native load state changed before normalization publication.');
        }
        assertContext(); return current;
      };
      let prepared: PreparedBlocklySave, projection: AbsProjection, generation: string;
      let initialJournal: { journal: AbsOperationJournal; id: string } | undefined;
      try {
        prepared = await this.project.prepareSave(snapshot.document, guard);
        if (!await sameAbsSavedProgram(JSON.parse(prepared.abiText), JSON.parse(input.persistedText), {
          normalize: value => this.editor.normalizeProjectAbi(value),
          resolve: ref => projectDataRuntime.resolve(ref), assertCurrent: guard,
        })) return deferredAbsLoadNormalization(context.path, 'ABS_LOAD_NORMALIZATION_READBACK_CHANGED');
        if (port.nativeProjectVersion === 1) {
          const current = await readNativeProject(port, guard);
          if (current.abi !== input.originalContent || current.generation !== input.expected.generation)
            return deferredAbsLoadNormalization(context.path, 'ABS_LOAD_NORMALIZATION_DEFERRED');
          const committed = await commitNativeProject(port, { requestId: crypto.randomUUID(),
            expectedAbi: current.abi, abi: prepared.abiText }, guard);
          guard();
          this.project.rememberLoadedProject(context.path, prepared.abiText, snapshot.document, lease);
          return { status: 'COMMITTED', abiText: prepared.abiText, generation: committed.generation };
        }
        const runtime = captureAbsWorkspaceState(context.workspace, guard, context.definitions, () => { context.assertRuntime(); input.assertCurrent(); lease.assertCurrent(); });
        const compact = await this.compactDocument(snapshot.document, runtime.contracts, guard);
        generation = crypto.randomUUID();
        projection = await this.projection(compact, runtime.contracts, prepared.abiText, context.scope, guard, generation);
        const token = await hashAbsText(absJson({ kind: 'load-normalization',
          originalContent: input.originalContent, persistedText: input.persistedText, expected: input.expected }));
        await this.assertDisk(store, input.expected.disk, guard);
        const archive = input.expected.pointerHash === null ? undefined
          : await store.archiveRepair(generation, input.expected.disk, input.expected.pointerHash,
            absJson(snapshot.document), token, guard);
        if (input.expected.pointerHash === null) {
          const journal = new AbsOperationJournal(await openAbsHostStorage(context.path, () => { guard(); }), context.path);
          initialJournal = { journal, id: await journal.begin({ kind: 'document-save',
            document: snapshot.document, disk: input.expected.disk }, guard) };
        }
        await store.stage({ projection, mode: 'import', abi: prepared.abiText,
          inputAbs: input.expected.disk.abs ?? projection.abs, inputMap: input.expected.disk.map, expected: input.expected.disk,
          ...(archive ? { recoveryArchive: { key: archive.key, hash: archive.hash } } : {}) }, input.expected.pointerHash);
      } catch (error) {
        if ((error as any)?.code === 'ABS_LOAD_NORMALIZATION_READBACK_CHANGED') {
          return deferredAbsLoadNormalization(context.path, 'ABS_LOAD_NORMALIZATION_READBACK_CHANGED');
        }
        throw error;
      }
      let publication: AbsPublishResult;
      let abiWriteAttempted = false;
      try {
        publication = await store.commit(generation, guard, async (text, expectedHash, storage) => {
          guard();
          abiWriteAttempted = true;
          if (text !== prepared.abiText || !await storage.replace('project.abi', expectedHash, text)) {
            throw new AbsSyncError('ABS_ABI_COMMIT_CONFLICT', 'Project ABI changed during load normalization.');
          }
        });
      } catch (error) {
        // Pre-ABI admission failures cannot have saved anything. Once a write
        // was attempted, a lost host acknowledgement must retain protection.
        // Confirmed NOT_COMMITTED outcomes are returned normally below.
        if (!abiWriteAttempted) {
          if ((error as any)?.code === 'ABS_LOAD_NORMALIZATION_READBACK_CHANGED') {
            return deferredAbsLoadNormalization(context.path, 'ABS_LOAD_NORMALIZATION_READBACK_CHANGED');
          }
          throw error;
        }
        quarantineCurrent('Load normalization outcome is unknown; inspect the retained journal before writing.');
        throw new AbsSyncError('ABS_LOAD_NORMALIZATION_OUTCOME_UNKNOWN', `Load normalization acknowledgement is unknown: ${String(error)}`,
          undefined, [], { hint: 'Keep the source and migration archive. Call project_recover action=inspect once; recover only the offered pending journal or already committed generation. Do not repeat normalization, delete locks or apply an old draft.' });
      }
      if (publication.status !== 'COMMITTED') {
        if (publication.abiSaved) quarantineCurrent('Normalized ABI committed; recover its pending generation before writing.');
        return deferredAbsLoadNormalization(context.path, 'ABS_LOAD_NORMALIZATION_INCOMPLETE');
      }
      try {
        guard();
        // This open-path acknowledgement intentionally does not generate C++, run
        // library save hooks or republish manifests as a side effect of migration.
        this.project.rememberLoadedProject(context.path, prepared.abiText, snapshot.document, lease);
        this.editor.publishAbsContext(projection, guard().revision, assertContext);
        if (initialJournal) await initialJournal.journal.finish(initialJournal.id, guard);
      } catch (error) {
        quarantineCurrent('Normalization committed but native acknowledgement changed; inspect before writing.');
        throw error;
      }
      return { status: 'COMMITTED', abiText: prepared.abiText, generation };
    });
  }

  private async captureRecoveryCopySnapshot(path: string): Promise<BlocklySaveAsSnapshot> {
    if (path !== this.project.currentProjectPath) return Promise.reject(new AbsSyncError('ABS_CONTEXT_STALE', 'Recovery copy belongs to another project.'));
    // Runtime reconstruction may have left a partial live canvas. Its retained
    // pre-rebuild document is authoritative for copying; never serialize that
    // partial canvas and label it a complete recovery source.
    const retained = await this.project.captureLibraryRuntimeRecoveryCopy?.(path);
    if (retained) return retained;
    return this.editor.runRecoveryCopyOperation(async () => {
      const context = this.context(), snapshot = this.editor.captureRecoverySnapshot();
      const guard = () => {
        context.assertCurrent();
        if (this.editor.captureRecoverySnapshot().documentText !== snapshot.documentText) {
          throw new AbsSyncError('ABS_REVISION_STALE', 'Recovery canvas changed during capture.');
        }
      };
      const sourceFiles = await captureProjectRecoveryFiles(path,
        ['project.abi', 'project.abs', 'project.abs.map.json'], context.assertCurrent);
      // Resolve cache-only resources by reading them. Never flush the source,
      // prepare code, run custom serialization or probe its dynamic contracts.
      const document = await materializeGenericProjectDataValues(snapshot.document, {
        resolve: async <TValue>(ref: AilyDataRef) => { const value = await projectDataRuntime.resolve<TValue>(ref); guard(); return value; },
      });
      guard();
      const capture: AbsRecoveryCopyCapture = { sourceProject: path, documentText: absJson(document),
        abiShapeText: absJson(this.editor.getProjectAbiForSave(document)), sourceFiles };
      let disposed = false;
      const assertContext = () => { if (disposed) throw new AbsSyncError('ABS_CONTEXT_STALE', 'Recovery copy was disposed.'); context.assertCurrent(); };
      return {
        publish: target => { assertContext(); return publishAbsRecoveryCopy(target, capture, assertContext); },
        isCurrent: () => { try { assertContext(); guard(); assertProjectRecoveryFilesCurrent(path, sourceFiles); return true; } catch { return false; } },
        freezeForActivation: () => { assertContext(); guard(); assertProjectRecoveryFilesCurrent(path, sourceFiles); return fenceBlocklyWorkspaceInput(context.workspace.getParentSvg?.()?.parentElement ?? undefined); },
        dispose: () => { disposed = true; },
      };
    });
  }

  private captureSaveAsSnapshot(path: string): Promise<BlocklySaveAsSnapshot> {
    if (path !== this.project.currentProjectPath) return Promise.reject(new AbsSyncError('ABS_CONTEXT_STALE', 'Save As belongs to another project.'));
    return this.run(async (context, lease) => {
      const generated = await this.withViewChecks(() => this.editor.prepareProjectCode(context.assertCurrent, lease));
      const snapshot = this.editor.captureProjectSnapshot(lease);
      const assertRevision = this.atRevision(context.assertCurrent, lease, snapshot);
      const port = await openAbsHostStorage(path, context.assertCurrent);
      const runtime = port.nativeProjectVersion === 1 ? null : captureAbsWorkspaceState(context.workspace, assertRevision, context.definitions,
        () => { context.assertRuntime(); lease.assertCurrent(); });
      const capture: AbsSaveAsCapture = { documentText: absJson(snapshot.document),
        abiShapeText: absJson(this.editor.getProjectAbiForSave(snapshot.document)), contractsText: absJson(runtime?.contracts ?? {}), generated };
      assertRevision();
      let disposed = false;
      const assertContext = () => {
        if (disposed) throw new AbsSyncError('ABS_CONTEXT_STALE', 'Save As snapshot was disposed.');
        context.assertCurrent();
      };
      const isCurrent = () => {
        try { assertContext(); return this.editor.captureProjectSnapshot().revision === snapshot.revision; }
        catch { return false; }
      };
      return {
        ...(port.nativeProjectVersion === 1 ? { nativeProjectVersion: 1 as const } : {}),
        publish: target => { assertContext(); return publishAbsSaveAs(target, capture, assertContext); },
        isCurrent, dispose: () => { disposed = true; },
        freezeForActivation: () => {
          if (!isCurrent()) throw new AbsSyncError('ABS_REVISION_STALE', 'Source changed before Save As activation.');
          return fenceBlocklyWorkspaceInput(context.workspace.getParentSvg?.()?.parentElement ?? undefined);
        },
      };
    });
  }

  /** Blockly updates its own SVG. Angular only needs published state/progress,
   * not a whole-editor view check for every internal frame or load fragment. */
  private withoutViewChecks<T>(action: () => T): T {
    return this.zone ? this.zone.runOutsideAngular(action) : action();
  }

  private withViewChecks<T>(action: () => T): T {
    return this.zone ? this.zone.run(action) : action();
  }

  /** Retain the live revision while publishing an independent generation only in the copy. */
  prepareCopy(): Promise<ProjectCopySnapshot> {
    const context = this.context();
    return this.editor.runProjectOperation(async () => {
      context.assertCurrent();
      const lease = this.editor.acquireWorkspaceEditLease();
      try {
        await projectDataRuntime.flushPending();
        const sourceStore = await this.store(context);
        if (await sourceStore.inspectPending()) throw new AbsSyncError('ABS_TRANSACTION_PENDING', '请先恢复未完成的项目保存，再另存为。');
        const expected = await sourceStore.captureDisk();
        const committed = await sourceStore.inspectCommitted();
        if (committed) this.assertMirrors(committed.projection, expected, await sourceStore.workspaceMode() !== 'project-v1');
        const generated = await this.editor.prepareProjectCode(context.assertCurrent, lease);
        const snapshot = this.editor.captureProjectSnapshot(lease);
        if (generated && generated.revision !== snapshot.revision) throw new AbsSyncError('ABS_REVISION_STALE', '项目在准备另存为时发生变化，请重试。');
        const checkRevision = this.atRevision(context.assertCurrent, lease, snapshot);
        const guard = () => { checkRevision(); };
        const runtime = captureAbsWorkspaceState(context.workspace, guard, context.definitions,
          () => { context.assertRuntime(); lease.assertCurrent(); });
        const assertCurrent = async () => { guard(); await this.assertDisk(sourceStore, expected, guard); };
        return {
          assertCurrent,
          release: () => lease.release(),
          write: async target => {
            await assertCurrent();
            // The destination runtime externalizes new values into the copy, never into A.
            const data = new ProjectDataRuntime();
            data.configure(target);
            const prepared = await this.project.prepareSave(snapshot.document, guard, data);
            const compact = await prepareAbsProjectData(snapshot.document, guard, data);
            assertAbsResourceContracts(composeBlocklyPage(snapshot.document, snapshot.document.activePageId),
              composeBlocklyPage(compact.document, snapshot.document.activePageId), runtime.contracts);
            const scope = { ...context.scope, projectKey: target };
            const projection = await this.projection(compact.document, runtime.contracts, prepared.abiText, scope, guard);
            const targetStore = new AbsBaselineStore(await openAbsHostStorage(target, guard), scope);
            const disk = await targetStore.captureDisk();
            await targetStore.stage({ projection, mode: 'import', inputAbs: disk.abs ?? projection.abs,
              abi: prepared.abiText, expected: disk });
            const publication = await targetStore.commit(projection.map.generation, guard, async (text, hash, storage) => {
              guard();
              if (text !== prepared.abiText || !await storage.replace('project.abi', hash, text)) {
                throw new AbsSyncError('ABS_ABI_COMMIT_CONFLICT', '另存为项目写入冲突。');
              }
            });
            if (publication.status !== 'COMMITTED') throw new AbsSyncError('ABS_SAVE_INCOMPLETE', publication.error ?? '另存为项目未完整保存。');
            await this.project.publishCopyOutputs(target, snapshot.document, generated, guard);
            await assertCurrent();
          },
        };
      } catch (error) { lease.release(); throw error; }
    });
  }

  describeBlockInstance(input: Record<string, unknown>) {
    const context = this.context();
    const instance = inspectBlockInstance(context.workspace, input, type => this.editor.blockTypeToLibMap.get(type)?.name ?? 'host');
    context.assertCurrent();
    return { version: 1, scope: context.scope, runtimeRevision: context.runtimeRevision, blocks: [], instance };
  }

  /** Synchronous runtime-scoped advice. No lease, persistence, generation or callback probing. */
  describeCapabilities(input: Record<string, any>) {
    if (input['version'] !== 1 || Object.keys(input).some(key => !['version', 'type', 'types', 'filter'].includes(key))
      || ['type', 'filter'].some(key => input[key] !== undefined && (typeof input[key] !== 'string' || input[key].length > 256))
      || input['type'] !== undefined && !input['type']
      || ['type', 'types', 'filter'].filter(key => input[key] !== undefined).length > 1
      || input['types'] !== undefined && (!Array.isArray(input['types']) || !input['types'].length || input['types'].length > 16
        || input['types'].some(type => typeof type !== 'string' || !type || type.length > 256)
        || new Set(input['types']).size !== input['types'].length)) {
      throw new AbsSyncError('ABS_REQUEST_INVALID', 'Invalid ABS capability query.');
    }
    const context = this.context(), runtimeRevision = getActiveProjectGeneratorRevision();
    let nativeValidation = false;
    try {
      const replay = this.editor.captureNativeReplay();
      assertSynchronousNativeCandidate({ steps: replay.steps, graphics: replay.graphics, blocks: [] });
      replay.assertCurrent(); nativeValidation = true;
    } catch { /* Advice stays conservative when the complete runtime cannot be replayed. */ }
    const filter = (input['filter'] ?? '').toLowerCase();
    const selected: string[] | undefined = input['type'] !== undefined ? [input['type']] : input['types'];
    const types = selected ?? context.definitions.types;
    const describe = captureAbsBlockCapabilities(context.definitions, nativeValidation);
    const blocks = types.map(type => ({ type, library: this.editor.blockTypeToLibMap.get(type)?.name ?? 'host' }))
      .filter(item => !filter || item.type.toLowerCase().includes(filter) || item.library.toLowerCase().includes(filter))
      .map(item => ({ ...item, ...describe(item.type) }));
    const instanceSyntax = selected ? this.editor.describeCommittedAbsSyntax(selected) : undefined;
    context.assertCurrent();
    return { version: 1, scope: context.scope, runtimeRevision, blocks, workingCandidateVersion: 1,
      ...(selected ? { instanceSyntax: instanceSyntax ?? { scope: 'unavailable', reason: 'no-current-committed-snapshot' } } : {}) };
  }

  /** Configuration discovery is read-only, including for opaque dynamic blocks. */
  async describeConfiguredCapabilities(input: Record<string, unknown>, signal?: AbortSignal) {
    const query = readAbsBlockConfiguration(input);
    const context = this.context();
    const report = this.describeCapabilities({ version: 1, type: query.type });
    const [block] = report.blocks;
    let configuration: AbsBlockConfiguration;
    if (block.level === 'unavailable') {
      configuration = { status: 'unsupported', type: query.type, reason: 'block-not-registered' };
    } else if (block.level === 'create' && block.contract === 'declarative-v1') {
      configuration = describeFixedBlockConfiguration(query, block.shape);
    } else if (block.level === 'preserve-only') {
      configuration = { status: 'unknown', type: query.type, reason: 'runtime-replay-unavailable' };
    } else {
      try {
        const replay = this.editor.captureNativeReplay();
        const { evaluateNativeCandidate } = await import('../../../editors/blockly-editor/services/blockly-native-candidate');
        const result = await evaluateNativeCandidate({ steps: replay.steps, graphics: replay.graphics, blocks: [], inspect: query }, {
          signal, assertCurrent: () => { context.assertCurrent(); replay.assertCurrent(); },
        });
        configuration = result.configuration ?? { status: 'unknown', type: query.type, reason: 'shape-unavailable' };
      } catch {
        signal?.throwIfAborted();
        configuration = { status: 'unknown', type: query.type, reason: 'runtime-probe-failed' };
      }
    }
    context.assertCurrent();
    signal?.throwIfAborted();
    return { ...report, configuration };
  }

  captureMediaImportTarget(target: MediaImportTarget) {
    const context = this.context();
    return bindMediaImportTarget(target, context.definitions, context.assertCurrent);
  }

  /** Read-only authoring advice; never acquires a write lease or publishes a generation. */
  authoring(operation: 'abs_compose' | 'abs_precheck', input: Record<string, any>) {
    const key = operation === 'abs_compose' ? 'program' : 'abs';
    if (input['version'] !== 1 || Object.keys(input).some(name => !['version', key].includes(name))
      || !Object.hasOwn(input, key) || operation === 'abs_precheck' && typeof input['abs'] !== 'string'
      || JSON.stringify(input).length > 4 * 1024 * 1024) {
      throw new AbsSyncError('ABS_REQUEST_INVALID', 'Invalid or oversized structured authoring request.');
    }
    const context = this.context();
    const shapes = captureAbsDeclarativeContracts(context.definitions);
    const procedures = captureAbsBundledProcedures(context.definitions);
    const custom = captureAbsCustomFunctions(context.definitions);
    const blockContract = (type: string, extra?: unknown, fields?: Readonly<Record<string, unknown>>) =>
      custom.get(type, extra) ?? procedures.get(type, extra) ?? shapes.get(type, extra, fields);
    const known = new Set(context.definitions.types);
    const definitions = { blockContract, knownType: (type: string) => known.has(type),
      deferType: (type: string) => !!context.definitions.procedure?.(type) || !!custom.describe(type),
      argumentOrder: (type: string, extra?: unknown, fields?: Readonly<Record<string, unknown>>) => blockContract(type, extra, fields)?.argumentOrder,
      fieldSelectors: (type: string) => shapes.get(type)?.fieldShape?.map(rule => rule.field),
      fieldDefinition: (type: string, name: string) => custom.field(type, name) ?? shapes.get(type)?.fields[name] };
    const read = () => operation === 'abs_compose' ? composeAbs(input['program'], definitions)
      : { precheck: precheckAbs(input['abs'], definitions) };
    const result = context.definitions.withSynchronousRead ? context.definitions.withSynchronousRead(read) : read();
    context.assertCurrent();
    return { ok: result.precheck.ok, operation, project: context.path, ...result };
  }

  /** initialize must be explicit when replacing an existing unversioned ABS mirror. */
  exportGeneration(options: AbsExportOptions = {}): Promise<AbsWorkspaceSyncOutcome> {
    options = { ...options };
    if (options.synchronize && (options.initialize || options.publish === false || options.rebind || options.preserveDraft)) {
      return Promise.reject(new AbsSyncError('ABS_REQUEST_INVALID', 'Turn synchronization cannot initialize, rebind or replace a draft.'));
    }
    const mayRefresh = options.publish !== false && !options.synchronize && options.rebind === undefined && options.preserveDraft === undefined;
    return this.run(async (context, lease, store) => {
      if (mayRefresh) {
        const working = this.editor.captureProjectSnapshot(lease);
        const guard = this.atRevision(context.assertCurrent, lease, working);
        // Keep the same physical storage capability. Check ownership inside
        // reads and the complete canvas at mirror repair and publication.
        const port = await openAbsHostStorage(context.path, () => { context.assertCurrent(); lease.assertCurrent(); });
        await this.captureRepairableDisk(context, store, port, working.document, guard);
        guard();
        store = await this.store({ ...context, assertCurrent: () => { guard(); } }, true, port);
      }
      return this.exportInContext(context, lease, store, options);
    }, true, false, !mayRefresh);
  }

  private async captureRepairableDisk(context: ReturnType<AbsWorkspaceSyncService['context']>, store: AbsBaselineStore,
    port: AbsSyncStoragePort, working: BlocklyProjectDocument, assertCurrent: () => unknown,
    save?: { repairLocation(): Promise<void> }): Promise<AbsDiskSnapshot> {
    const capture = async () => { await save?.repairLocation(); return store.captureDisk(); };
    try { return await capture(); }
    catch (error) {
      if ((error as { code?: string })?.code !== 'ABS_STORAGE_ENCODING_INVALID') throw error;
      const guard = () => { assertCurrent(); };
      await refreshInvalidAbsMirrors(port, port.attachment?.root ?? context.path, async abi => {
        // A save owns its current unsaved canvas. Only its original loaded ABI
        // may stand for the independent on-disk baseline used to repair mirrors.
        if (save && this.project.readSavedAbiRecipe(context.path) === abi) return;
        const dirty = this.project.hasUnsavedChangesAtLoadedAbi(context.path, abi, working);
        if (dirty ?? !await sameAbsSavedProgram(JSON.parse(abi), working, {
          normalize: value => this.editor.normalizeProjectAbi(value), resolve: ref => projectDataRuntime.resolve(ref), assertCurrent: guard,
        })) throw new AbsSyncError('ABS_DUAL_EDIT_CONFLICT', 'The saved ABI does not match the current canvas; original mirror bytes were retained.');
      }, guard);
      return capture();
    }
  }

  /** Shared by save/export and explicit state changes under the SAME FIFO lease. */
  private yieldBackgroundSave(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, 0));
  }

  private async captureBackgroundSave(context: ReturnType<AbsWorkspaceSyncService['context']>, lease: BlocklyWorkspaceEditLease) {
    const guard = () => { context.assertCurrent(); lease.assertCurrent(); };
    await this.yieldBackgroundSave(); guard();
    const generated = await this.withViewChecks(() => this.editor.prepareProjectCode(guard, lease));
    await this.yieldBackgroundSave(); guard();
    const snapshot = this.editor.captureProjectSnapshot(lease);
    if (generated && generated.revision !== snapshot.revision)
      throw new AbsSyncError('ABS_RUNTIME_CAPTURE_CHANGED', 'Prepared background code no longer belongs to the captured canvas.');
    const runtime = captureAbsWorkspaceState(context.workspace, guard, context.definitions, context.assertRuntime);
    // Native getters and generators may register models. Verify their complete
    // readback once before releasing input; all later phases use detached data.
    this.atRevision(guard, lease, snapshot)();
    lease.allowUserEdits?.();
    await this.yieldBackgroundSave(); guard();
    return { snapshot, generated, runtime };
  }

  private exportInContext(context: ReturnType<AbsWorkspaceSyncService['context']>, lease: BlocklyWorkspaceEditLease,
    store: AbsBaselineStore, options: AbsExportOptions,
    input?: { expected: AbsDiskSnapshot; generation: string | null }, checkpoint?: AbsDocumentSaveCheckpoint, computation?: AbsBackgroundComputation,
    historyTarget?: AbsHistoryAuthorTarget): Promise<AbsWorkspaceSyncOutcome> {
    const initialize = options.initialize === true || options.save === true;
    const preserveAuthor = historyTarget !== undefined;
    return this.withoutViewChecks(async (): Promise<AbsWorkspaceSyncOutcome> => {
      let saveCheckpoint = checkpoint;
      try {
      const projectTree = await store.workspaceMode() === 'project-v1';
      const captured = computation ? await this.captureBackgroundSave(context, lease) : undefined;
      const inspection = options.rebind !== undefined || options.preserveDraft !== undefined ? await inspectAbsGeneration(store, context.scope) : undefined;
      if (options.rebind !== undefined && (options.preserveDraft !== undefined || initialize || options.publish === false || !inspection.diagnostics.rebind
        || options.rebind !== inspection.diagnostics.rebind.token)) {
        throw new AbsSyncError('ABS_REBIND_STALE', 'Rebind requires the current inspection token, clean source and canonical export. Inspect again; never rebase a candidate.');
      }
      const expected = inspection?.disk ?? await store.captureDisk();
      if (input && absJson(expected) !== absJson(input.expected)) {
        throw new AbsSyncError('ABS_DISK_CONFLICT', 'Project files changed after state-operation preflight. No newer writer may become this operation\'s save baseline.');
      }
      if (options.expectedAbiHash !== undefined && (expected.abi === null || await hashAbsText(expected.abi) !== options.expectedAbiHash)) {
        throw new AbsSyncError('ABS_BASELINE_STALE', 'Saved ABI changed before export.');
      }
      if (await store.inspectPending()) throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'Recover the pending generation before exporting.');
      const mayUpgradeLegacy = !projectTree && !inspection && !options.synchronize && options.publish !== false;
      const savedCommit = !inspection && (options.save || mayUpgradeLegacy) ? await store.readCommittedSnapshot() : null;
      const legacy = mayUpgradeLegacy ? await inspectLegacyAbsMirrors(expected, savedCommit?.projection) : undefined;
      const committed = inspection ? inspection.committed?.projection : options.save || legacy ? savedCommit?.projection : await store.loadCommitted();
      // Explicit current-view saves/state operations own their canvas, not an
      // unrelated pending ABS draft. Retain that exact draft/map in the normal
      // immutable generation journal before publishing the current view.
      const archiveCurrentDraft = !legacy && !projectTree && !!committed && expected.abs !== null && expected.abs !== committed.abs
        && (options.save === true || input?.generation !== undefined && input.generation !== null);
      if (input && (committed?.map.generation ?? null) !== input.generation) {
        throw new AbsSyncError('ABS_BASELINE_STALE', 'Committed generation changed after state-operation preflight.');
      }
      if (!legacy && committed && !inspection) this.assertMirrors(committed, expected, !projectTree && options.publish !== false && !archiveCurrentDraft);
      else if (!legacy && !committed && (expected.map !== null || expected.abs !== null && !initialize)) {
        throw new AbsSyncError('ABS_INITIALIZATION_REQUIRED', 'An existing mirror requires explicit generation initialization; orphan maps are never overwritten.', undefined, [], {
          reason: expected.map === null ? 'initial-baseline' : 'orphan-map',
          hint: expected.map === null
            ? 'No pending transaction or map exists. Explicit initialize=true may establish the first baseline from the trusted current canvas while preserving the old ABS.'
            : 'An orphan map exists. Preserve it and inspect project recovery; initialization cannot overwrite it.',
        });
      }
      context.assertCurrent();
      let snapshot = captured?.snapshot ?? this.editor.captureProjectSnapshot(lease);
      let assertCurrent = captured
        ? () => { context.assertCurrent(); lease.assertCurrent(); return snapshot; }
        : this.atRevision(context.assertCurrent, lease, snapshot);
      if (legacy && !committed && expected.abi !== null
        && this.project.hasUnsavedChangesAtLoadedAbi(context.path, expected.abi, snapshot.document) === undefined
        && !await sameAbsSavedProgram(JSON.parse(expected.abi), snapshot.document, {
          normalize: value => this.editor.normalizeProjectAbi(value),
          resolve: ref => projectDataRuntime.resolve(ref), assertCurrent,
        })) {
        throw new AbsSyncError('ABS_DUAL_EDIT_CONFLICT', 'The saved ABI changed after the canvas opened; the original companions were retained.');
      }
      if (options.save && !saveCheckpoint) {
        const document = await materializeGenericProjectDataValues(snapshot.document, {
          resolve: async <T>(ref: AilyDataRef) => { const value = await projectDataRuntime.resolve<T>(ref); assertCurrent(); return value; },
        });
        const journal = new AbsOperationJournal(await openAbsHostStorage(context.path, context.assertCurrent), context.path);
        saveCheckpoint = { journal, id: await journal.begin({ kind: 'document-save', document, disk: expected }, assertCurrent) };
      }
      let prepared: PreparedBlocklySave | undefined;
      let generated: PreparedBlocklyCode | null | undefined;
      if (committed) {
        const diskHash = expected.abi === null ? null : await hashAbsText(absJson(JSON.parse(expected.abi)));
        if (diskHash !== committed.map.savedAbiHash) {
          // Compare D with the actual saved ABI B, not only with edited canvas W.
          // A layout-only D drift is not a competing edit. Recipe verification
          // and the unchanged raw three-file CAS retain publication authority.
          prepared = await this.project.prepareSave(snapshot.document, assertCurrent);
          const savedAbi = this.acknowledgedDiskAbi(context.path, expected.abi) ?? await store.readDerivedAbi(committed.map.generation);
          if (!await canSaveAbsWorkspace(savedAbi, expected.abi, prepared.abiText, {
            normalize: value => this.editor.normalizeProjectAbi(value),
            resolve: ref => projectDataRuntime.resolve(ref), assertCurrent,
          })) {
            throw new AbsSyncError('ABS_DUAL_EDIT_CONFLICT', 'Saved ABI and workspace diverged; reconcile the external edit before exporting a new generation.', undefined, undefined,
              { hint: 'Call project_recover action=inspect once for disk/canvas comparison. Do not retry save/export/apply or refresh without a token; preserve both versions until the intended source is established.' });
          }
        }
        assertCurrent();
      }
      if (captured) {
        generated = captured.generated;
        await this.yieldBackgroundSave(); assertCurrent();
        prepared ??= await this.project.prepareSave(snapshot.document, assertCurrent);
        await this.yieldBackgroundSave(); assertCurrent();
      } else if (options.publish !== false) {
        // A stale candidate cannot be applied, but a clean mirror can be replaced
        // from the current canvas. Save + projection share one lease and journal;
        // no inspection of the OLD runtime contract grants or denies this operation.
        // A normal save always prepares code (which may register models). Seal
        // the complete document after that phase instead of externalizing and
        // validating the same project twice before every save.
        if (!options.save) prepared ??= await this.project.prepareSave(snapshot.document, assertCurrent);
        if (options.save || expected.abi === null || !sameAbsProgram(JSON.parse(prepared!.abiText), JSON.parse(expected.abi))) {
          assertCurrent();
          generated = await this.withViewChecks(() => this.editor.prepareProjectCode(context.assertCurrent, lease));
          context.assertCurrent();
          snapshot = this.editor.captureProjectSnapshot(lease);
          if (generated && generated.revision !== snapshot.revision) {
            throw new AbsSyncError('ABS_RUNTIME_CAPTURE_CHANGED', 'Prepared code no longer belongs to the current canvas.');
          }
          assertCurrent = this.atRevision(context.assertCurrent, lease, snapshot);
          prepared = await this.project.prepareSave(snapshot.document, assertCurrent);
        }
      } else prepared = undefined;
      const runtime = captured?.runtime ?? captureAbsWorkspaceState(context.workspace, assertCurrent, context.definitions,
          () => { context.assertRuntime(); lease.assertCurrent(); });
      const previewCurrent = () => !computation || this.editor.captureProjectSnapshot(lease).revision === snapshot.revision;
      if (options.preserveDraft !== undefined) {
        const readiness = await inspectAbsDraft(inspection!, snapshot.document, runtime);
        assertCurrent();
        if (initialize || options.publish === false || !readiness.refresh || readiness.refresh.token !== options.preserveDraft) {
          throw new AbsSyncError('ABS_REFRESH_STALE', 'Draft refresh requires the current inspection token and unchanged inspected canvas/files. Inspect again; no draft was overwritten.');
        }
      }
      const compact = await this.compactDocument(snapshot.document, runtime.contracts, assertCurrent);
      // Save may reuse only byte-identical ABI, including layout/inactive pages.
      // Still verify current disk/contracts and republish derived outputs: a
      // clean canvas does not prove generated files or dependencies are intact.
      const unchangedSave = options.save && prepared?.abiText === expected.abi;
      const mirrored = expected.abs === committed?.abs;
      const previousAuthor = savedCommit?.authorSource;
      const reuseAuthor = projectTree && unchangedSave && !!savedCommit && savedCommit.abi === expected.abi
        && (previousAuthor?.disposition === 'preserved'
          ? (preserveAuthor || !mirrored) && expected.abs !== null && previousAuthor.hash === await hashAbsText(expected.abs)
          : !preserveAuthor && mirrored);
      if (!legacy && (!projectTree || reuseAuthor) && (options.reuseCurrent || unchangedSave) && options.publish !== false && !inspection && !archiveCurrentDraft && committed
        && sameAbsProgram(compact, committed.document)
        && absJson(runtime.contracts) === absJson(committed.contracts)
        && absJson(context.scope) === absJson(committed.map.scope)
        && committed.map.savedAbiHash === (expected.abi === null ? null : await hashAbsText(absJson(JSON.parse(expected.abi))))) {
        const evidence = await generationEvidence(committed, expected.abi);
        const acceptedSource = reuseAuthor ? await store.acceptedSourceProof(committed.map.generation) : undefined;
        await this.assertDisk(store, expected, assertCurrent);
        // A byte-identical save has no ABI write. This durable acknowledgement
        // is its save point, after the exact view/source checks and before any
        // fallible derived publication or clean-state announcement.
        if (saveCheckpoint?.native) await saveCheckpoint.native.application.stageNativeSave({
          ref: saveCheckpoint.native.ref, evidence, inputAbiHash: expected.abi === null ? null : await hashAbsText(expected.abi),
          ...(saveCheckpoint.native.blockState ? { blockState: saveCheckpoint.native.blockState(evidence) } : {}),
        }, assertCurrent);
        if (saveCheckpoint) await saveCheckpoint.journal.finishUnchangedSave(saveCheckpoint.id, expected, assertCurrent,
          saveCheckpoint.native ? (access, original, pointer) => saveCheckpoint!.native!.application.sealNativeUnchangedLocked(
            saveCheckpoint!.native!.ref, access, original, pointer, assertCurrent) : undefined);
        let derived = describeAbsDerivedOutputs(generated);
        if (prepared && generated !== undefined) {
          try { derived = attachAbsDerivedPublication(derived, await this.withViewChecks(() => this.project.publishPreparedSaveOutputs(context.path, prepared, generated ?? null, () => { assertCurrent(); }, { publishPreview: previewCurrent }))); }
          catch (error) { derived = describeAbsDerivedOutputs(generated, { error }); }
        }
        if (previewCurrent()) this.withViewChecks(() => this.editor.publishAbsContext(committed, assertCurrent().revision, context.assertCurrent));
        return { publication: { status: 'COMMITTED', generation: committed.map.generation,
          abiSaved: false, absMirrored: mirrored, mapPublished: true, ...(acceptedSource ? { acceptedSource } : {}) }, requiresReload: false,
          warnings: derived.warnings, derivedOutputs: derived.output, evidence, abs: committed.abs, reused: true };
      }
      const savedAbi = prepared?.abiText ?? expected.abi;
      const projection = await this.projection(compact, runtime.contracts, savedAbi, context.scope, assertCurrent, undefined, computation);
      const evidence = await generationEvidence(projection, savedAbi);
      await this.assertDisk(store, expected, assertCurrent);
      if (options.publish === false) return { publication: { status: 'NOT_COMMITTED', generation: projection.map.generation,
        abiSaved: false, absMirrored: false, mapPublished: false }, requiresReload: false, warnings: [], evidence, abs: projection.abs };
      await store.stage({ projection, mode: prepared ? 'import' : 'export', inputAbs: expected.abs ?? projection.abs, abi: prepared?.abiText ?? null, expected,
        ...(projectTree && preserveAuthor ? { authorIntent: 'preserve' as const } : {}),
        ...(inspection || archiveCurrentDraft || legacy?.retainMap ? { inputMap: expected.map } : {}),
        ...(legacy?.retainDraft ? { legacyMirrorArchive: true as const } : {}),
        ...(options.preserveDraft || archiveCurrentDraft ? { draftBaseGeneration: committed!.map.generation } : {}) },
        input?.generation === null || legacy && !savedCommit ? null : inspection?.committed?.pointerHash ?? savedCommit?.pointerHash,
        projectTree && historyTarget ? { historyTarget } : undefined);
      if (saveCheckpoint?.native) await saveCheckpoint.native.application.stageNativeSave({
        ref: saveCheckpoint.native.ref, evidence, inputAbiHash: expected.abi === null ? null : await hashAbsText(expected.abi),
        ...(saveCheckpoint.native.blockState ? { blockState: saveCheckpoint.native.blockState(evidence) } : {}),
      }, assertCurrent);
      const archived = options.preserveDraft || archiveCurrentDraft || legacy?.retainDraft || !legacy && input?.generation === null && expected.abs !== null
        ? await store.readArchivedDraft(projection.map.generation) : undefined;
      const draftArchive = archived ? { generation: archived.generation, baseGeneration: archived.baseGeneration,
        ...(archived.origin ? { origin: archived.origin } : {}), hash: archived.hash, bytes: archived.bytes } : undefined;
      assertCurrent();
      let publication: AbsPublishResult;
      try {
        publication = await store.commit(projection.map.generation, assertCurrent, async (text, expectedHash, storage) => {
          assertCurrent();
          if (!prepared) throw new AbsSyncError('ABS_EXPORT_SAVE_FORBIDDEN', 'This publication has no prepared derived ABI.');
          if (text !== prepared.abiText || !await storage.replace('project.abi', expectedHash, text)) {
            throw new AbsSyncError('ABS_ABI_COMMIT_CONFLICT', 'Prepared ABI changed before commit.');
          }
        });
      } catch (error) {
        if (prepared && context.isCurrent()) lease.quarantine(`Turn synchronization commit needs inspection: ${String(error)}`);
        throw error;
      }
      let derived = describeAbsDerivedOutputs(generated);
      const requiresReload = !!prepared && publication.abiSaved && publication.status !== 'COMMITTED';
      if (requiresReload) lease.quarantine('Canvas saved but generation publication is pending; inspect before reopening.');
      if (publication.status === 'COMMITTED') {
        assertCurrent();
        if (saveCheckpoint?.native && !await saveCheckpoint.native.application.sealNativeSave(saveCheckpoint.native.ref, assertCurrent))
          throw new AbsSyncError('ABS_COMMIT_UNCERTAIN', 'The original native source commit has not been sealed.');
        if (saveCheckpoint) await saveCheckpoint.journal.finish(saveCheckpoint.id, assertCurrent);
        if (prepared) {
          try { derived = attachAbsDerivedPublication(derived, await this.withViewChecks(() => this.project.publishPreparedSaveOutputs(context.path, prepared, generated ?? null, () => { assertCurrent(); }, { publishPreview: previewCurrent }))); }
          catch (error) {
            derived = describeAbsDerivedOutputs(generated, { error });
          }
        }
        if (previewCurrent()) this.withViewChecks(() => this.editor.publishAbsContext(projection, assertCurrent().revision, context.assertCurrent));
      }
      return { publication, requiresReload, warnings: derived.warnings, derivedOutputs: derived.output, ...(draftArchive ? { draftArchive,
          inputAbiHash: expected.abi === null ? null : await hashAbsText(expected.abi) } : {}),
        ...(publication.status === 'COMMITTED' ? { evidence, abs: projection.abs } : {}) };
      } catch (error) {
        // A preparation failure has not started a document transaction. Keep
        // the complete attempted save view durable, while allowing a corrected
        // save to supersede it. Pending/unknown commits retain their journal.
        if (saveCheckpoint && context.isCurrent() && !await store.inspectPending()) {
          await saveCheckpoint.journal.restored(saveCheckpoint.id, context.assertCurrent);
        }
        throw error;
      }
    });
  }

  /** Only explicit manual-disable/collapse intents. Ordinary ABS edits retain all
   * user state. IDs come from bounded inspection, never guessed from block order. */
  setBlockState(input: unknown, markWriter?: () => void): Promise<any> {
    const request = readAbsBlockStateRequest(input);
    return this.run(async (context, lease, store) => {
      const assertCurrent = () => { context.assertCurrent(); lease.assertCurrent(); };
      assertCurrent();
      const publicationPort = await openAbsHostStorage(context.path, assertCurrent);
      const native = publicationPort.nativeProjectVersion === 1;
      // The single-use token binds the live workspace and the exact saved
      // document. Exchange files do not authorize edits on native projects.
      const saved = native ? await observeNativeHead(publicationPort, assertCurrent) : undefined;
      const nativeDisk = saved && { abi: saved.abi, abs: null, map: null };
      if (request.action === 'inspect') {
        let committed: AbsProjection | null = null, baseline: { status: string; code?: string };
        let expectedCanvas: string | undefined;
        let assertInspection: (() => unknown) | undefined;
        try {
          committed = native ? null : await store.loadCommitted();
          baseline = { status: native ? 'native' : committed ? 'committed' : 'missing' };
          if (!committed) {
            const disk = nativeDisk ?? await store.captureDisk();
            if (native ? await publicationPort.read('native-prepared.json') !== null : await store.inspectPending())
              baseline = { status: 'unavailable', code: 'ABS_TRANSACTION_PENDING' };
            else if (disk.map !== null) baseline = { status: 'unavailable', code: 'ABS_INITIALIZATION_REQUIRED' };
            else {
              const snapshot = this.editor.captureProjectSnapshot(lease);
              assertCurrent();
              assertInspection = this.atRevision(context.assertCurrent, lease, snapshot);
              expectedCanvas = this.blockStateAdmission.issue(absJson({ scope: context.scope,
                runtimeRevision: context.runtimeRevision, session: context.session, snapshot, disk }), () => {
                try { context.assertCurrent(); return true; } catch { return false; }
              });
            }
          }
        } catch (error) {
          baseline = { status: 'unavailable', code: (error as any)?.code ?? 'ABS_STATE_INSPECTION_UNAVAILABLE' };
        }
        assertCurrent();
        const result = inspectLiveBlockStates(context.workspace, request);
        assertInspection?.();
        const locations = new Map(committed?.map.nodes.map(node => [node.blockId, node]) ?? []);
        return { ok: true, operation: 'blocks_set_state', project: context.path, requiresReload: false,
          ...(committed ? { expectedGeneration: committed.map.generation } : { baseline }),
          ...(expectedCanvas ? { expectedCanvas } : {}), ...result,
          instances: result.instances.map(state => {
            const node = locations.get(state.blockId);
            return { ...state, ...(node ? { sourceRange: { start: node.start, end: node.end }, astPath: node.astPath,
              source: 'committed-abs', sourceGeneration: committed!.map.generation } : {}) };
          }), receipt: { version: 2, requestId: request.requestId, action: 'inspect', ...(expectedCanvas ? { expectedCanvas } : {}) } };
      }
      requireProjectProgramPublication();
      const publicationProject = publicationPort.attachment?.root ?? context.path;
      const identity = await blockStatePublicationIdentity(publicationProject, request);
      const statePublication = blockStatePublicationReference(request, identity);
      const journal = new AbsOperationJournal(publicationPort, publicationProject);
      const applicationJournal = new AbsApplicationJournal(publicationPort, publicationProject);
      const withPublication = async (result: Record<string, any>, known?: Awaited<ReturnType<AbsApplicationJournal['observeNativeSave']>>) => {
        const observed = known ?? await applicationJournal.observeNativeSave(identity, assertCurrent);
        const response = nativeSaveObservationResponse(publicationProject, identity, observed, publicationPort.executor);
        return { ...(response?.result ?? {}), ...result, statePublication, ...(response ? { saveReceipt: response.saveReceipt,
          ...(response.publicationObservation ? { publicationObservation: response.publicationObservation } : {}) } : {}) };
      };
      const previous = await journal.findDocumentSave(identity, assertCurrent);
      if (previous) {
        const observed = await applicationJournal.observeNativeSave(identity, assertCurrent);
        if (observed.state === 'completed') return withPublication(nativeSaveResult(publicationProject, identity, observed.result, observed.current), observed);
        return withPublication({ ok: false, operation: 'blocks_set_state', project: context.path, publication: { status: 'UNKNOWN' },
          code: 'ABS_BLOCK_STATE_PUBLICATION_PENDING', requestId: request.requestId, candidateApplied: false }, observed);
      }
      const committed = native ? null : await store.loadCommitted();
      if (committed ? request.expectedCanvas !== undefined || request.expectedGeneration !== committed.map.generation
        : request.expectedCanvas === undefined) {
        throw new AbsSyncError('ABS_BASELINE_STALE', 'Inspect current block states and use their exact generation or first-baseline canvas token before updating.');
      }
      const expected = nativeDisk ?? await store.captureDisk();
      const recipe = saved && this.project.readSavedAbiRecipe?.(context.path);
      if (saved && recipe !== undefined && recipe !== saved.abi)
        throw new AbsSyncError('ABS_DUAL_EDIT_CONFLICT', 'The saved project changed after this canvas opened. Both versions were kept.');
      if (committed && expected.abi === null) throw new AbsSyncError('ABS_BASELINE_MISSING', 'Save/export the current canvas before changing block state.');
      if (native ? await publicationPort.read('native-prepared.json') !== null : await store.inspectPending())
        throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'Inspect and recover the pending generation before changing block state.');
      if (committed) this.assertMirrors(committed, expected, await store.workspaceMode() !== 'project-v1');
      else if (expected.map !== null) throw new AbsSyncError('ABS_INITIALIZATION_REQUIRED', 'An orphan map cannot authorize first-baseline state changes. Inspect project recovery.');
      assertCurrent();
      const before = this.editor.captureProjectSnapshot(lease);
      if (!committed) this.blockStateAdmission.consume(request.expectedCanvas!, absJson({ scope: context.scope,
        runtimeRevision: context.runtimeRevision, session: context.session, snapshot: before, disk: expected }));
      // A user may explicitly disable a block whose active option provider is
      // broken. State admission needs complete serialized data, not execution
      // of that provider before the requested disable can take effect.
      const captureState = () => {
        assertCurrent();
        const state = normalizeAbsSerializedWorkspace(window['Blockly'].serialization.workspaces.save(context.workspace));
        assertCurrent(); return state;
      };
      const rollback = captureState();
      const plan = planAbsBlockStateChanges(rollback, request);
      const operation = prepareLiveBlockStateOperation(context.workspace, plan, assertCurrent);
      const restore = () => {
        this.withViewChecks(() => operation.restore());
        assertAbsReadback(rollback, captureState());
      };
      const inputAbiHash = expected.abi === null ? null : await hashAbsText(expected.abi);
      const stateReceipt = (output?: NativeSaveBlockStateReceipt['output']) => ({ version: 2 as const, requestId: request.requestId, action: 'update' as const,
        ...(request.expectedCanvas ? { expectedCanvas: request.expectedCanvas } : { expectedGeneration: request.expectedGeneration }),
        changes: request.changes, inputAbiHash, beforeStates: plan.beforeStates, states: operation.states(), ...(output ? { output } : {}) });
      await this.assertDisk(store, expected, this.atRevision(context.assertCurrent, lease, before), native);
      let mutated = false;
      let checkpoint: AbsDocumentSaveCheckpoint | undefined;
      try {
        const guard = this.atRevision(context.assertCurrent, lease, before);
        const document = await materializeGenericProjectDataValues(before.document, {
          resolve: async <T>(ref: AilyDataRef) => { const value = await projectDataRuntime.resolve<T>(ref); guard(); return value; },
        });
        const admitted = await journal.beginDocumentSave({ request: identity, document, disk: expected }, guard, false, native);
        if (!admitted.created) {
          const observed = await applicationJournal.observeNativeSave(identity, assertCurrent);
          if (observed.state === 'completed') return withPublication(nativeSaveResult(publicationProject, identity, observed.result, observed.current), observed);
          throw new AbsSyncError('ABS_BLOCK_STATE_PUBLICATION_PENDING', 'The original state publication is retained.');
        }
        checkpoint = { journal, id: admitted.ref.operationId, native: { ref: admitted.ref, application: applicationJournal,
          blockState: evidence => ({ ...stateReceipt(evidence), output: evidence }) } };
        markWriter?.();
        mutated = true;
        this.withViewChecks(() => operation.apply());
        assertAbsReadback(plan.workspace, captureState());
        // The editor handles generation/model registration as it does for a
        // normal user state change. The save seal captures the resulting models.
        const outcome = saved ? await this.saveNativeDocument(context, lease, publicationPort, saved, checkpoint, false)
          : await this.exportInContext(context, lease, store, { save: true },
          { expected, generation: committed?.map.generation ?? null }, checkpoint);
        if (outcome.publication.status === 'NOT_COMMITTED' && !outcome.publication.abiSaved) {
          restore();
          assertProjectLoadPreserved(before.document, this.editor.captureProjectSnapshot(lease).document);
          const pending = await store.inspectJournalRecovery();
          if (pending) {
            if (pending.action !== 'abandon' || pending.generation !== outcome.publication.generation)
              throw new AbsSyncError('ABS_BLOCK_STATE_SAVE_UNCERTAIN', 'The original state publication cannot be confirmed unstarted.');
            await store.abandon(pending.generation, pending.token);
          }
          await applicationJournal.completeNativeSave(checkpoint.native!.ref, {
            projectSaved: false, generatedCodePublished: false, partial: false,
            publication: { status: 'NOT_COMMITTED' }, requiresReload: false, code: 'ABS_BLOCK_STATE_SAVE_INCOMPLETE',
            error: outcome.publication.error ?? 'The native state publication did not commit.',
          }, assertCurrent);
          await journal.restored(checkpoint.id, assertCurrent);
          return withPublication({ ok: false, operation: 'blocks_set_state', project: context.path, ...outcome,
            projectSaved: false, partial: false, application: 'ROLLED_BACK', code: 'ABS_BLOCK_STATE_SAVE_INCOMPLETE',
            error: outcome.publication.error ?? 'The state change was restored and its original publication is durably not committed.' });
        }
        const committedOutput = outcome.publication.status === 'COMMITTED' && !!outcome.evidence &&
          (native || ('abs' in outcome && typeof outcome.abs === 'string'));
        const partial = !committedOutput || outcome.requiresReload || outcome.derivedOutputs?.published === false;
        const receipt = stateReceipt(committedOutput ? outcome.evidence! : undefined);
        if (committedOutput) {
          await applicationJournal.completeNativeSave(checkpoint.native!.ref, {
            projectSaved: true, generatedCodePublished: outcome.derivedOutputs?.published !== false, partial,
            publication: { ...outcome.publication, status: 'COMMITTED' }, evidence: outcome.evidence!, requiresReload: false,
            ...(outcome.publication.acceptedSource ? { acceptedSource: outcome.publication.acceptedSource } : {}),
            warnings: outcome.warnings, derivedOutputs: outcome.derivedOutputs as unknown as Record<string, unknown>,
            blockState: { ...receipt, output: outcome.evidence! },
          }, assertCurrent);
        }
        return withPublication({ ok: !partial, operation: 'blocks_set_state', project: context.path, ...outcome,
          projectSaved: outcome.publication.abiSaved, partial,
          ...(partial ? { code: committedOutput ? outcome.derivedOutputs?.code ?? 'PROJECT_DERIVED_OUTPUT_PENDING' : 'ABS_BLOCK_STATE_SAVE_INCOMPLETE',
            error: outcome.derivedOutputs?.error ?? outcome.publication.error ?? (outcome.warnings.join('\n') || 'Block state publication requires inspection.') } : {}),
          receipt });
      } catch (error) {
        // Never roll a committed/uncertain generation back behind its files. Only
        // an unchanged disk with no journal permits restoring these tracked flags.
        let application = 'NOT_STARTED', rollbackError: unknown;
        if (mutated && checkpoint) {
          try {
            const observed = await applicationJournal.observeNativeSave(identity, assertCurrent);
            if (observed.state === 'completed' && observed.current && observed.result.publication.status === 'COMMITTED') {
              const saved = native ? await store.captureNativeDisk() : await store.captureDisk(), current = this.editor.captureProjectSnapshot(lease);
              const guard = this.atRevision(context.assertCurrent, lease, current);
              if (saved.abi !== null && await sameAbsSavedState(JSON.parse(saved.abi), current.document, {
                normalize: value => this.editor.normalizeProjectAbi(value),
                resolve: ref => projectDataRuntime.resolve(ref), assertCurrent: guard,
              }) && absJson(native ? await store.captureNativeDisk() : await store.captureDisk()) === absJson(saved)) {
                guard();
                return withPublication({ ...nativeSaveResult(publicationProject, identity, observed.result, true), sourceCommitted: true }, observed);
              }
            }
          } catch { /* A failed proof/readback leaves the ordinary unknown path intact. */ }
        }
        if (mutated) {
          application = 'UNKNOWN';
          try {
            assertCurrent();
            if ((native ? !await publicationPort.read('native-prepared.json') : !await store.inspectPending()) &&
              absJson(native ? await store.captureNativeDisk() : await store.captureDisk()) === absJson(expected)) {
              restore();
              application = 'ROLLED_BACK';
            }
          } catch (failure) { rollbackError = failure; }
        }
        const failure = serializeAbsFailure(error);
        if (checkpoint && application !== 'UNKNOWN') {
          try {
            assertCurrent();
            assertProjectLoadPreserved(before.document, this.editor.captureProjectSnapshot(lease).document);
            await applicationJournal.completeNativeSave(checkpoint.native!.ref, {
              projectSaved: false, generatedCodePublished: false, partial: false,
              publication: { status: 'NOT_COMMITTED' }, requiresReload: false,
              code: failure.code ?? 'ABS_BLOCK_STATE_SAVE_FAILED', error: failure.message,
            }, assertCurrent);
            await journal.restored(checkpoint.id, assertCurrent);
          } catch (finalizationError) { application = 'UNKNOWN'; rollbackError = finalizationError; }
        }
        if (application === 'UNKNOWN' && context.isCurrent()) {
          lease.quarantine('Block state publication or rollback is uncertain; inspect project recovery before another mutation.');
        }
        const failed = { ok: false, operation: 'blocks_set_state', project: context.path, ...failure, application,
          requiresReload: application === 'UNKNOWN', partial: application === 'UNKNOWN',
          ...(rollbackError ? { rollbackError: serializeAbsFailure(rollbackError) } : {}),
          recovery: 'Resume the original request in this project and preserve later edits.' };
        return checkpoint && application !== 'UNKNOWN'
          ? withPublication({ ...failed, publication: { status: 'NOT_COMMITTED' }, projectSaved: false }) : failed;
      }
    }, request.action !== 'inspect');
  }

  /** Read-only Working capture. It deliberately avoids store(), location repair,
   * save preparation and publication, including when Published is unavailable. */
  captureWorkingCandidate(mergedAuthorSources: readonly string[] = [], canvasOnly = false, includeReplacementVersion: boolean | 'review' = false,
    check = new AbsCheckRun()) {
    const context = this.context();
    return this.editor.runProjectOperation(async () => {
      check.assertActive();
      context.assertCurrent();
      const lease = this.editor.acquireWorkspaceEditLease();
      try {
        return await this.withoutViewChecks(async () => {
          const assertScope = () => { check.assertActive(); context.assertCurrent(); lease.assertCurrent(); };
          await check.stage('snapshot', assertScope);
          const before = this.editor.captureProjectSnapshot(lease), guard = this.atRevision(assertScope, lease, before);
          const runtime = captureAbsWorkspaceState(context.workspace, assertScope, context.definitions, () => { context.assertRuntime(); lease.assertCurrent(); });
          guard(); // Native field callbacks must not change the source.
          // Work on detached data. The I/O bridge checks scope on every read.
          // History admission, repair and final readback still check the full
          // document, including edits not reflected in the Blockly event counter.
          const document = await this.compactDocument(before.document, runtime.contracts, assertScope);
          await check.stage('baseline', assertScope);
          const projection = await this.projection(document, runtime.contracts, null, context.scope, assertScope);
          const port = await openAbsHostStorage(context.path, assertScope);
          if (!port.attachment) throw new AbsSyncError('ABS_CANDIDATE_ATTACHMENT_STALE', 'Working capture requires the physical project attachment.');
          check.assertActive();
          if (!canvasOnly) guard();
          const facts = canvasOnly ? undefined : await this.captureCandidateHistory(port, context, mergedAuthorSources, guard);
          const version = includeReplacementVersion
            ? await this.captureReplacementVersion(context, port, document, includeReplacementVersion === 'review' ? 'review' : before.revision) : undefined;
          const working: { revision: number; reviewVersion?: string; replacementVersion?: string } = { revision: before.revision };
          if (includeReplacementVersion === 'review') working.reviewVersion = version;
          else if (version) working.replacementVersion = version;
          const live = { version: 1 as const, document: absJson(document), abs: projection.abs, map: absMapJson(projection.map),
            contracts: absJson(projection.contracts), scope: { kind: 'pages' as const, pageIds: [context.scope.pageId] },
            attachment: port.attachment, working };
          await check.stage('finalize');
          const current = guard();
          if (version && current.revision !== before.revision) throw this.staleReplacement();
          return { ...live, published: null, ...facts };
        });
      } finally { lease.release(); }
    });
  }

  private async captureReplacementVersion(context: ReturnType<AbsWorkspaceSyncService['context']>, port: AbsSyncStoragePort,
    document: BlocklyProjectDocument, revision: number | 'review'): Promise<string> {
    const store = new AbsBaselineStore(port, context.scope);
    const native = port.nativeProjectVersion === 1;
    const disk = native ? await store.captureNativeDisk() : await store.captureDisk();
    const published = native ? null : await store.readCommittedSnapshot();
    await this.assertDisk(store, disk, context.assertCurrent, native);
    return this.replacementVersion(context, port, document, revision, disk, published?.pointerHash ?? null);
  }

  private async replacementVersion(context: ReturnType<AbsWorkspaceSyncService['context']>, port: AbsSyncStoragePort,
    document: BlocklyProjectDocument, revision: number | 'review', disk: AbsDiskSnapshot, published: string | null): Promise<string> {
    if (!port.attachment) throw new AbsSyncError('ABS_CANDIDATE_ATTACHMENT_STALE', 'Full replacement requires the physical project attachment.');
    const [abi, abs, map, program] = await Promise.all([
      ...[disk.abi, disk.abs, disk.map].map(text => text === null ? null : hashAbsText(text)),
      hashAbsText(absJson(absProgramDocument(document))),
    ]);
    // Full replacement requires an exact editor revision. A field review
    // tolerates viewport-only revisions. Keep the physical disk, program,
    // editor session and runtime bound, with a distinct token namespace.
    return hashAbsText(absJson({ version: ABS_FULL_REPLACEMENT_VERSION, attachment: port.attachment, scope: context.scope,
      session: context.session, runtime: context.runtimeRevision, revision, published, abi, abs, map, program }));
  }

  private staleReplacement(): AbsSyncError {
    return new AbsSyncError('ABS_REPLACEMENT_STALE', 'The canvas or saved files changed after the replacement preview. Export the current canvas again.');
  }

  async captureFullReplacementFromUi(): Promise<{ source: string; workingVersion: string }> {
    const capture = await this.captureWorkingCandidate([], true, true);
    return { source: splitAbsState(capture.abs).program, workingVersion: capture.working.replacementVersion! };
  }

  async replaceFromUi(source: string, workingVersion: string): Promise<AbsWorkspaceSyncOutcome> {
    requireProjectProgramPublication();
    const replacement = { version: ABS_FULL_REPLACEMENT_VERSION, workingVersion };
    assertFullReplacementIntent(replacement);
    if (!source.trim()) throw new AbsSyncError('ABS_REQUEST_INVALID', 'Candidate source is empty.');
    return this.applyPreparedGeneration(source, '', {}, undefined, undefined, replacement);
  }

  private acknowledgedDiskAbi(project: string, abi: string | null): string | undefined {
    return abi !== null && this.project.readSavedAbiRecipe(project) === abi ? abi : undefined;
  }

  private projectSavedAbi(context: ReturnType<AbsWorkspaceSyncService['context']>, abi: string, guard: () => void) {
    guard();
    const runtime = captureAbsWorkspaceState(context.workspace, context.assertCurrent, context.definitions, context.assertRuntime);
    guard();
    const parsed = JSON.parse(abi);
    const { $ailyProjectData, ...saved } = parsed;
    const document = saved.schemaVersion === 3 && Array.isArray(saved.pages) ? saved : this.editor.normalizeProjectAbi(parsed);
    return this.projection(document, runtime.contracts, abi, context.scope, guard);
  }

  private ensureSavedProjection(context: ReturnType<AbsWorkspaceSyncService['context']>, store: AbsBaselineStore, guard: () => void,
    { retireCleanRuntimeRebuild = false } = {}) {
    return store.ensureSavedProjection(abi => this.projectSavedAbi(context, abi, guard), async port => {
      const journal = new AbsOperationJournal(port, context.path);
      return retireCleanRuntimeRebuild ? journal.retireCleanRuntimeRebuild(guard) : !await journal.inspect();
    }, guard);
  }

  private async captureCandidateHistory(port: AbsSyncStoragePort, context: ReturnType<AbsWorkspaceSyncService['context']>,
    mergedAuthorSources: readonly string[], guard: () => void) {
    if (port.retireMalformedPointers) {
      await port.retireMalformedPointers(true);
      guard();
    }
    const scope = context.scope;
    const captureStore = new AbsBaselineStore(port, scope, true), workspaceMode = await captureStore.workspaceMode();
    let published: AbsGenerationEvidence['binding'] | null = null;
    let saved: AbsCommittedProgramSnapshot | null = null;
    let mergedFrom: string | undefined;
    let publishedObservation: { status: string; code?: string } = { status: 'none' };
    try {
      saved = workspaceMode === 'project-v1' ? await this.ensureSavedProjection(context, captureStore, guard)
        : await captureStore.readCommittedSnapshot();
      if (saved) {
        published = (await generationEvidence(saved.projection, saved.abi)).binding;
        if (saved.projection.map.scope.projectKey === scope.projectKey) mergedFrom = saved.authorSource?.mergedFrom;
        publishedObservation = { status: 'captured' };
      }
    } catch (error) {
      if (workspaceMode === 'project-v1') throw error;
      publishedObservation = { status: 'unavailable', code: (error as any)?.code ?? 'ABS_PUBLISHED_UNAVAILABLE' };
    }
    if (workspaceMode === 'project-v1' && (!published || published.abiHash === null))
      throw new AbsSyncError('ABS_WORKSPACE_MODE_UNINITIALIZED', 'Project mode requires a verified accepted program.');
    const author = workspaceMode === 'project-v1' ? await port.read('project.abs') : null;
    const authorHash = author === null ? null : await hashAbsText(author);
    const authorSource = workspaceMode === 'project-v1' ? { version: 1, path: 'project.abs', text: author,
      hash: authorHash, bytes: author === null ? null : new TextEncoder().encode(author).byteLength,
      ...(mergedFrom && mergedFrom !== authorHash && authorHash === published?.absHash ? { mergedFrom } : {}) } : undefined;
    let authorMerge: AbsMergedAuthorObservation | null = null;
    if (authorSource && saved && mergedAuthorSources.length) {
      // A damaged or unavailable old generation cannot invalidate current Working reads.
      try { authorMerge = await captureStore.observeMergedAuthor(saved, mergedAuthorSources, author, guard); }
      catch { guard(); }
    }
    guard();
    return { ...(authorSource ? { workspaceMode, authorSource, accepted: published } : {}), ...(authorMerge ? { authorMerge } : {}),
      published, publishedObservation };
  }

  async captureLegacyCandidate(legacy: unknown, check = new AbsCheckRun()) {
    const context = this.context();
    const assertCurrent = () => { check.assertActive(); context.assertCurrent(); };
    await check.stage('baseline', assertCurrent);
    const port = await openAbsHostStorage(context.path, assertCurrent);
    const capture = await readLegacyCandidateCapture(port, context.path, legacy);
    await check.stage('finalize', assertCurrent);
    return capture;
  }

  async bindWorkingCandidate(source: string, request: AbsGenerationCandidateRequest, changes?: AbsChangeCapture) {
    if (!request.workingCandidate) return request;
    const context = this.context(), port = await openAbsHostStorage(context.path, context.assertCurrent);
    const { baseline } = changes
      ? await verifyWorkspaceChanges(changes.evidence, port.attachment, context.scope, source, undefined, undefined, AbsBackgroundComputation.validate)
      : await readWorkingCandidate(request.workingCandidate, port, context.scope, source);
    if (request.candidate.hash !== await hashAbsText(source) || request.candidate.bytes !== new TextEncoder().encode(source).byteLength)
      throw new AbsSyncError('ABS_CANDIDATE_OBJECT_INVALID', 'Submitted source differs from the fixed candidate revision.');
    const base = await workingCandidateBinding(baseline);
    if (request.base !== undefined && absJson(request.base) !== absJson(base))
      throw new AbsSyncError('ABS_CANDIDATE_OBJECT_INVALID', 'The preparation projection differs from the frozen Working base.');
    context.assertCurrent(); return { ...request, base, ...(changes ? { changeEvidenceHash: changes.hash } : {}) };
  }

  /** Exercise the real native checks without preparing an application. Only a
   * diagnostic may leave a separate, possibly invalid disk draft out of scope.
   * Never cache this result, reserve a writer or persist recovery for it. */
  probeGeneration(source: string, request: AbsGenerationCandidateRequest, changes?: AbsChangeCapture, check = new AbsCheckRun()): Promise<void> {
    return this.run(async (context, lease, store) => {
      await this.withoutViewChecks(() => this.prepareGeneration(context, lease, store, source,
        request.base.generation, request, { probeOnly: true, changes, check }));
    }, false, false, false, false, check, changes?.evidence.version === 2);
  }

  validateGeneration(source: string, request: AbsGenerationCandidateRequest, allowNativeRecovery = true,
    changes?: AbsChangeCapture, check = new AbsCheckRun()): Promise<AbsGenerationValidation & { syntaxAdvice: ReturnType<typeof describePreparedAbsSyntax> }> {
    assertAbsChangeBinding(request.changeEvidenceHash, changes);
    if (['preparedModels', 'preparedVariables', 'retiredModels', 'rebuildVariableCount', 'workspaceRevision'].some(key => Object.hasOwn(request, key))) {
      return Promise.reject(new AbsSyncError('ABS_REQUEST_INVALID', 'Preparation evidence is host output, not candidate input.'));
    }
    request = JSON.parse(absJson(request));
    return this.run(async (context, lease, store) => {
      const { requestId, ...intent } = request;
      // Tool-level dry-run followed by apply has a new transport nonce, not a
      // new candidate. Explicit variable IDs, however, are request-bound.
      const requestKey = absJson({ ...intent, ...(request.createVariables?.length ? { requestId } : {}) });
      const cached = this.preparedValidation;
      let reuse = cached?.source === source && cached.requestKey === requestKey && cached.expires >= Date.now();
      if (reuse) {
        // A library operation may replace definitions without changing this
        // candidate or publication. An obsolete detached preparation is only
        // a cache miss; fresh preparation still runs all contract checks.
        try { cached!.prepared.assertRuntimeCurrent(); } catch { reuse = false; }
      }
      if (!reuse) this.preparedValidation = undefined;
      // Reuse the same disk/program/runtime/contract checks as application. No
      // receipt-only cache and no bypass of edits made after the first dry-run.
      // Preparation owns detached candidate data, not Angular view publication.
      // Include pure analysis/storage reads, not only the native iframe phase.
      const prepared = await this.withoutViewChecks(() => reuse
        ? this.prepareApplication(context, lease, store, source, request.base.generation, cached!.validation, undefined, changes, check)
        : this.prepareGeneration(context, lease, store, source, request.base.generation, request, { allowNativeRecovery, changes, check }));
      check.assertActive();
      const result = { ...request, workspaceRevision: prepared.before.revision,
        ...(request.replacement?.rebuild ? { rebuildVariableCount: prepared.rebuildVariableCount } : {}),
        ...(prepared.preparedModels.length ? { preparedModels: prepared.preparedModels } : {}),
        ...(prepared.candidate.retiredModels.length ? { retiredModels: prepared.candidate.retiredModels } : {}),
        syntaxAdvice: describePreparedAbsSyntax(prepared.candidate.workspace, prepared.candidate.contracts, prepared.candidate.identities),
        ...(request.createVariables ? { preparedVariables: planAbsVariableCreations({ requestId: request.requestId, variables: request.createVariables }) } : {}) };
      this.preparedValidation = { source, key: this.validationKey(result), requestKey, validation: result,
        expires: reuse ? cached!.expires : Date.now() + 30000, prepared };
      return result;
    }, true, false, !request.workingCandidate, false, check, changes?.evidence.version === 2);
  }

  private async prepareGeneration(context: ReturnType<AbsWorkspaceSyncService['context']>, lease: BlocklyWorkspaceEditLease,
    store: AbsBaselineStore, source: string, generation: string, binding?: AbsGenerationCandidateRequest | AbsGenerationValidation,
    options: { allowNativeRecovery?: boolean; nativeReplacement?: AbsFullReplacementIntent; probeOnly?: true; changes?: AbsChangeCapture; check?: AbsCheckRun } = {}) {
      const { allowNativeRecovery = true, nativeReplacement, probeOnly, changes, check = new AbsCheckRun() } = options;
      const assertScope = () => { check.assertActive(); context.assertCurrent(); lease.assertCurrent(); };
      const checkpoint = () => check.checkpoint(assertScope);
      await check.stage('baseline', assertScope);
      assertAbsChangeBinding(binding?.changeEvidenceHash, changes);
      const replacement = nativeReplacement ?? binding?.replacement;
      const rebuild = replacement?.rebuild === true;
      if (rebuild && (!binding?.workingCandidate || nativeReplacement || changes?.evidence.version !== 2
        || changes.evidence.steps.length !== 1 || changes.evidence.steps[0].kind !== 'replace'
        || splitAbsState(source).state !== null)) {
        throw new AbsSyncError('ABS_REQUEST_INVALID', 'Rebuild requires a native whole-program proposal without embedded workspace state.');
      }
      if (changes?.evidence.review && (!binding?.workingCandidate || replacement && !rebuild || probeOnly)) staleMergeReview();
      // Reuse only in detached preparation. Live field capture still checks
      // each registered type around callbacks on the actual block instances.
      const shapes = captureAbsDeclarativeContracts(context.definitions, { reuseStaticShapes: true });
      const procedures = captureAbsBundledProcedures(context.definitions);
      const custom = captureAbsCustomFunctions(context.definitions);
      const blockContract = (type: string, extra?: unknown, fields?: Readonly<Record<string, unknown>>) => custom.get(type, extra) ?? procedures.get(type, extra) ?? shapes.get(type, extra, fields);
      const port = binding?.workingCandidate || replacement ? await openAbsHostStorage(context.path, context.assertCurrent) : undefined;
      const native = changes?.evidence.version === 2 || !!nativeReplacement && port?.nativeProjectVersion === 1;
      const expected = native ? await store.captureNativeDisk() : await store.captureDisk();
      if (await store.inspectPending()) throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'Recover or explicitly abandon the pending generation first.');
      const readDefinitions = context.definitions.withSynchronousRead ?? (<T>(read: () => T) => read());
      const proveAcceptedInput: typeof acceptedInputEditProof = (baseline, input) =>
        readDefinitions(() => acceptedInputEditProof(baseline, input, shapes.get));
      const fixed = changes ? await verifyWorkspaceChanges(changes.evidence, port!.attachment, context.scope, source, store, proveAcceptedInput, AbsBackgroundComputation.validate)
        : binding?.workingCandidate ? await readWorkingCandidate(binding.workingCandidate, port!, context.scope, source, store, proveAcceptedInput)
        : undefined;
      if (!native && port?.nativeProjectVersion === 1 && await port.read('native-project.json') !== null)
        throw new AbsSyncError('ABS_NATIVE_IMPORT_REQUIRED', 'This project uses native storage. Submit a versioned native import.');
      const published = native ? null : await store.readCommittedSnapshot(), committed = published?.projection ?? null;
      if (committed && !fixed) assertCurrentAbsProjection(committed);
      if (!fixed && !nativeReplacement && !committed) throw new AbsSyncError('ABS_BASELINE_MISSING', 'An authoritative committed generation is required.');
      if (!fixed && !nativeReplacement && generation !== committed!.map.generation) throw new AbsSyncError('ABS_BASELINE_STALE', 'The candidate belongs to another generation.');
      const requestPriority = !!fixed || !!nativeReplacement || binding?.concurrentEdits === 'request-priority';
      let baseline = fixed?.baseline ?? committed!;
      if (requestPriority && !fixed && !nativeReplacement) {
        try { baseline = await store.loadIntent(binding!.intentGeneration!); }
        catch (error) {
          if (!(error instanceof AbsSyncError) || error.code !== 'ABS_BASELINE_MISSING') throw error;

          throw new AbsSyncError('ABS_INTENT_GENERATION_UNKNOWN', 'The requested intent generation does not exist; the current committed baseline is readable.', undefined, [], {
            reason: 'intent-generation-unknown', received: binding!.intentGeneration!, expected: committed.map.generation,
            hint: 'Preserve the candidate and check its original verified generation. The current generation is context, not a replacement intent. Do not reload, fork or repair the healthy baseline to resolve this reference error.',
          });
        }
      }
      if (committed && !fixed) this.assertMirrors(committed, expected, false);
      if (binding) {
        const evidence = fixed ? { binding: await workingCandidateBinding(fixed.baseline) } : await generationEvidence(committed!, expected.abi);
        if (absJson(binding.base) !== absJson(evidence.binding) || binding.candidate.hash !== await hashAbsText(source)
          || binding.candidate.bytes !== new TextEncoder().encode(source).byteLength) {
          throw new AbsSyncError('ABS_BASELINE_STALE', 'Candidate bytes or generation binding changed; no automatic rebase is allowed.');
        }
      }
      await check.stage('snapshot', assertScope);
      const before = this.editor.captureProjectSnapshot(lease);
      const candidatePageId = fixed?.baseline.map.scope.pageId ?? context.scope.pageId;
      // An acknowledged native load can be newer than the last ABS publication.
      const loadedRecipe = fixed || nativeReplacement ? this.project.readSavedAbiRecipe(context.path) : undefined;
      const savedRecipe = loadedRecipe === expected.abi ? loadedRecipe : published?.abi ?? loadedRecipe ?? null;
      if ((fixed || nativeReplacement) && (savedRecipe !== null || expected.abi !== null) && !await canSaveAbsWorkspace(savedRecipe, expected.abi,
        absJson(this.editor.getProjectAbiForSave(before.document)), {
          normalize: value => this.editor.normalizeProjectAbi(value),
          resolve: ref => projectDataRuntime.resolve(ref), assertCurrent: () => { context.assertCurrent(); lease.assertCurrent(); },
        })) throw new AbsSyncError('ABS_DISK_CONFLICT', 'The saved program changed outside its publication. The fixed candidate, disk program and Working view are retained.',
          undefined, [], { reason: 'external-program-change', field: 'project.abi' });
      if (!before.document.pages.some(page => page.id === candidatePageId))
        throw new AbsSyncError('ABS_DOCUMENT_MERGE_CONFLICT', 'The candidate page was deleted; the fixed candidate and current project are retained.',
          undefined, [], { reason: 'page-delete-edit', field: `/pages/${candidatePageId}` });
      await checkpoint();
      const assertPreparing = this.atRevision(assertScope, lease, before);
      await checkpoint();
      const rollback = captureAbsWorkspaceState(context.workspace, assertScope, context.definitions,
        () => { context.assertRuntime(); lease.assertCurrent(); });
      await checkpoint();
      assertPreparing();
      await checkpoint();
      const compact = await this.compactDocument(before.document, rollback.contracts, assertScope);
      await check.stage('precheck', assertPreparing);
      if (replacement) {
        const currentVersion = await this.replacementVersion(context, port!, compact, before.revision, expected, published?.pointerHash ?? null);
        assertPreparing();
        if (replacement.workingVersion !== currentVersion || candidatePageId !== context.scope.pageId
          // A verified rebuild merges the original author base against this
          // exact live version. Plain replacements still require identical data.
          || fixed && !rebuild && !sameAbsProgram(compact, fixed.baseline.document)) throw this.staleReplacement();
        if (!native && expected.abs !== null && expected.abs !== committed?.abs
          && !(published?.workspaceMode === 'project-v1' && published.authorSource?.disposition === 'accepted'
            && published.authorSource.hash === await hashAbsText(expected.abs))) {
          throw new AbsSyncError('ABS_SOURCE_CONFLICT', 'An independent ABS draft must be preserved. Resolve the draft before replacing the canvas.');
        }
        if (nativeReplacement) baseline = await this.projection(compact, rollback.contracts, null, context.scope, assertPreparing);
      }
      await checkpoint();
      const unchanged = !requestPriority || probeOnly ? sameAbsProgram(compact, baseline.document) : false;
      if (probeOnly && (!fixed || replacement || !unchanged || candidatePageId !== context.scope.pageId)) {
        throw new AbsSyncError('ABS_REVISION_STALE', 'The isolated probe requires the unchanged active canvas and cannot replace it.');
      }
      if (!requestPriority && binding && 'workspaceRevision' in binding && binding.workspaceRevision !== before.revision && !unchanged) {
        throw new AbsSyncError('ABS_REVISION_STALE', 'Program changed after candidate validation.');
      }
      if (!fixed && !nativeReplacement) assertAbsBaselineContext(committed!.map, {
        generation, scope: context.scope,
        currentAbiHash: requestPriority || unchanged ? committed!.map.baseAbiHash : await hashAbsText(absJson(compact)),
        currentPageAbiHash: requestPriority || unchanged ? committed!.map.pageAbiHash : await hashAbsText(absJson(composeBlocklyPage(compact, context.scope.pageId))),
        savedAbiHash: expected.abi === null ? null : await hashAbsText(absJson(JSON.parse(expected.abi))),
      });
      if (requestPriority) {
        // Added/removed user blocks change the instance catalogue, not the
        // library protocol. Compare surviving identities; merged nodes still
        // require declared shape checks and complete native readback below.
        const ids = new Set(Object.keys(baseline.contracts.fields).filter(id => Object.hasOwn(rollback.contracts.fields, id)));
        const retained = (contracts: AbsProjectionContracts): AbsProjectionContracts => {
          const pick = (record: Record<string, any> | undefined) => Object.fromEntries(Object.entries(record ?? {}).filter(([id]) => ids.has(id)));
          return { ...contracts, fields: pick(contracts.fields), syntax: pick(contracts.syntax),
            selectors: pick(contracts.selectors), procedures: pick(contracts.procedures) };
        };
        // A cold ABI projection uses named fields without the editor's
        // runtime JS contracts. Never use those hints to weaken actual
        // dropdown, variable, mutator or native readback validation.
        if (changes?.evidence.version === 2 &&
            Object.values(baseline.contracts.syntax ?? {}).every(args => args.every(arg => arg.kind === 'statementInput')) &&
            !baseline.contracts.procedures && !baseline.contracts.selectors) {
          for (const [id, fields] of Object.entries(baseline.contracts.fields)) {
            const current = rollback.contracts.fields[id];
            if (!current) continue;
            for (const name of Object.keys(fields)) {
              if (!Object.hasOwn(current, name))
                throw new AbsSyncError('ABS_RUNTIME_CONTRACT_STALE', 'A selected field is unavailable.', undefined, [], { field: name, blockId: id });
            }
          }
        } else assertAbsContractsCompatible(retained(baseline.contracts), retained(rollback.contracts), rollback.state);
      } else assertAbsContractsCompatible(baseline.contracts, rollback.contracts, rollback.state);
      assertPreparing();
      await checkpoint();
      const unusedDuplicates = native && fixed && !probeOnly && (!replacement || rebuild)
        ? planDuplicateRetirement(baseline, compact, rollback.contracts) : undefined;
      const importBase = rebuild ? await rebuildProjection(baseline) : baseline;
      assertPreparing();
      const functionSyntax = readDefinitions(() => custom.syntax(source, importBase.workspace));
      const reconcileOptions: AbsReconcileOptions = {
        withSynchronousRead: readDefinitions, checkpoint,
        sourceEdits: rebuild ? undefined : fixed?.sourceEdits ?? binding?.sourceEdits,
        sourceEditOrigin: rebuild ? undefined : fixed?.sourceEditOrigin,
        ...(fixed?.readonlyStateOrigin !== undefined ? { readonlyStateOrigin: fixed.readonlyStateOrigin } : {}),
        requireDeletionEvidence: !!binding && !replacement,
        unusedDuplicates, keepRebuildModels: rebuild,
        recoverOwners: native && !!fixed && !probeOnly && !replacement,
        prepareExtraState: functionSyntax.prepareExtraState,
        declaration: captureAbsVariableDeclarations(context.definitions, shapes.get),
        argumentOrder: (type, extra, fields) => functionSyntax.argumentOrder?.(type, extra, fields) ?? shapes.get(type, extra, fields)?.argumentOrder,
        fieldSelectors: type => shapes.get(type)?.fieldShape?.map(rule => rule.field),
        fieldDefinition: (type, name, id) => custom.field(type, name)
          ?? (requestPriority && id && !Object.hasOwn(rollback.contracts.fields, id)
            ? baseline.contracts.fields[id]?.[name] : rollback.fieldDefinition(type, name, id))
          ?? shapes.get(type)?.fields[name],
        blockContract: shapes.get, prepareBlock: (block, previous, workspace, contracts) => {
          procedures.prepare(block, previous, workspace, contracts); custom.prepare(block, previous, workspace, contracts);
        },
        hostPrepared: type => !!context.definitions.procedure?.(type) || !!custom.describe(type),
        ...(binding?.createVariables ? { variableCreation: { requestId: binding.requestId, variables: binding.createVariables } } : {}),
      };
      await checkpoint();
      const precheck = readDefinitions(() => precheckAbs(source, { ...reconcileOptions, blockContract, deferType: reconcileOptions.hostPrepared,
        knownType: type => context.definitions.types.includes(type) }));
      if (!precheck.ok) throw new AbsPrecheckFailure(precheck);
      await checkpoint();
      assertAbsProcedureModelIntents(source, binding?.createVariables, reconcileOptions, type => {
        if (custom.describe(type)?.protocol.kind === 'definition') return { nameField: 'FUNC_NAME', modelType: 'FUNC' };
        return context.definitions.procedure?.(type)?.role === 'definition' ? {} : undefined;
      });
      await checkpoint();
      const reconciler = this.reconcile(importBase, source, absJson({
        runtimeRevision: context.runtimeRevision, session: context.session, contracts: rollback.contracts,
      }));
      let candidate: Awaited<ReturnType<typeof prepareAbsReconciledResources>>;
      let materialized: Awaited<ReturnType<typeof candidate.materialize>>;
      let instances: ReadonlyMap<string, AbsNativeInstance> | undefined;
      let preparedModels: NonNullable<AbsGenerationValidation['preparedModels']> = [];
      // Unlike assertPreparing, this guard does not capture the short-lived lease.
      let assertRuntimeCurrent = context.assertCurrent;
      const createNativePreparation = async () => {
        const replay = this.editor.captureNativeReplay();
        assertRuntimeCurrent = () => { context.assertCurrent(); replay.assertCurrent(); };
        const assertNative = () => { assertPreparing(); replay.assertCurrent(); };
        // The detached realm needs cheap ownership checks during transport.
        // The full program is checked before execution and before trusting its result.
        const assertNativeScope = () => { check.assertActive(); assertRuntimeCurrent(); lease.assertCurrent(); };
        const { evaluateNativeCandidate } = await import('../../../editors/blockly-editor/services/blockly-native-candidate');
        const execute = createNativeCandidateRecovery((request, options) =>
          evaluateNativeCandidate(request, { ...options, assertCurrent: assertNativeScope,
            signal: check.signal, onPhase: check.nativeReporter() }), assertNative, checkpoint);
        // The detached draft and the merged page often have identical native
        // input. Reuse only a completed verification from this replay and this
        // preparation. Binary resources have structured-clone semantics and
        // deliberately bypass JSON equality. Never reuse a binding execution.
        let verified: { input: string; result: Awaited<ReturnType<AbsNativeExecutor>> } | undefined;
        const executeWithReplay: AbsNativeExecutor = async request => {
          await check.stage(request.verify ? 'verify' : 'native', assertNativeScope);
          // The wire canonicalizes the block state. Contract maps are keyed by
          // block/field ID; preserve the order of all syntax and model arrays.
          const input = request.verify && !request.values?.length && requestPriority ? absJson(request) : undefined;
          if (input !== undefined && verified?.input === input) {
            assertNative();
            return verified.result;
          }
          const result = await execute({ ...request, steps: replay.steps, graphics: replay.graphics });
          if (input !== undefined) verified = { input, result };
          return result;
        };
        return { assertNative, assertNativeScope, execute: executeWithReplay };
      };
      let nativePreparation: Awaited<ReturnType<typeof createNativePreparation>> | undefined;
      let initialDraft: import('./abs-reconciler').AbsReconcileDraft | undefined;
      let needsNative = false;
      try {
        await check.stage('reconcile', assertScope);
        const draft = await reconciler.draft(reconcileOptions);
        await checkpoint();
        assertPreparing();
        // A declarative JSON shape says nothing about generator-created models.
        // New blocks must get the same native preparation even without a consumer.
        needsNative = draft.added.length > 0 && typeof this.editor.captureNativeReplay === 'function';
        if (native && needsNative && fixed && !replacement && !probeOnly) initialDraft = draft;
        // Only the final authoritative draft needs resource externalization and
        // hydration. Native preparation discards this provisional draft, but its
        // strict syntax/identity/field/protection checks above still run.
        if (!needsNative) {
          // The resource runtime sees only the detached draft. Keep the
          // project, lease and runtime checks on every call, and compare
          // the full live program on either side of preparation.
          await checkpoint();
          candidate = await prepareAbsReconciledResources(source, draft, assertScope);
          await checkpoint();
          materialized = await candidate.materialize();
          assertPreparing();
          await checkpoint();
          this.assertRuntimeShape(context.definitions, rollback.state, materialized, candidate.contracts, blockContract);
        }
      } catch (error) {
        // Native execution can supply missing structure, never relax field/identity,
        // protection, baseline, resource or transaction errors from the pure path.
        if (!(error instanceof AbsSyncError) || !['ABS_SYNTAX_INVALID', 'ABS_RUNTIME_SHAPE_UNSUPPORTED', 'ABS_SYMBOL_MISSING'].includes(error.code)
          || typeof this.editor.captureNativeReplay !== 'function') throw error;
        needsNative = true;
      }
      if (needsNative) {
        await check.stage('native', assertScope);
        const { workspaceRevision, preparedModels: ignoredModels, preparedVariables, retiredModels, syntaxAdvice,
          ...request } = (binding ?? {}) as AbsGenerationValidation & { syntaxAdvice?: unknown };
        const { requestId: nativeNonce, ...nativeIntent } = request;
        const failureKey = binding && !probeOnly ? await hashAbsText(absJson({ request: { ...nativeIntent, ...(binding.createVariables?.length ? { requestId: nativeNonce } : {}) },
          source, disk: expected, document: before.document, runtimeRevision: context.runtimeRevision, session: context.session })) : undefined;
        assertPreparing();
        if (failureKey) {
          const previous = this.nativeFailures.matching(failureKey);
          if (previous) throw previous;
        }
        nativePreparation = await createNativePreparation();
        const { assertNative, execute } = nativePreparation;
        try {
          const prepared = await prepareAbsNativeReconciliation(reconciler, reconcileOptions, execute, assertNative, nativePreparation.assertNativeScope, initialDraft);
          ({ candidate, materialized, instances, preparedModels } = prepared);
        } catch (error) {
          // Only detached preparation is recoverable here. No apply/save is replayed.
          assertNative();
          if (failureKey && binding) {
            const remembered = await this.nativeFailures.remember({ key: failureKey, source, request,
              base: binding.base, candidate: binding.candidate, error, assertCurrent: context.assertCurrent,
              // Native imports have no prepare_native command in the live protocol.
              allowRecovery: allowNativeRecovery && !native });
            if (remembered) this.nativeFailureContext = { key: failureKey, source, request, changes,
              context, document: absJson(before.document), disk: expected };
          }
          throw error;
        }
      }
      if (binding && 'workspaceRevision' in binding && absJson(binding.preparedModels ?? []) !== absJson(preparedModels)) {
        throw new AbsSyncError('ABS_MODEL_DECLARATION_CHANGED', 'Native model preparation changed after validation. Validate the same candidate again.');
      }
      if (binding && 'workspaceRevision' in binding && absJson(binding.retiredModels ?? []) !== absJson(candidate.retiredModels)) {
        throw new AbsSyncError('ABS_MODEL_DECLARATION_CHANGED', 'Retired model evidence changed after validation. Validate the same candidate again.');
      }
      if (rebuild) {
        const aligned = !reconcileOptions.variableCreation && !preparedModels.length && reconcileOptions.declaration
          ? readDefinitions(() => reconcileRebuiltDeclarations(baseline, candidate, reconcileOptions.declaration!)) : undefined;
        instances = preserveRebuiltState(baseline.workspace, candidate, source, instances, aligned, compact);
      }
      await check.stage('merge', assertScope);
      // A probe has no deletion intent, even if its source has a tracked edit.
      if (probeOnly) assertAbsDeletionIntent(baseline, source, candidate.removed);
      let historyBase: AbsWorkspaceSyncOutcome['historyBase'];
      let mergedAuthor: string | undefined;
      let mergedCandidate = false;
      let fullDocument: BlocklyProjectDocument | undefined;
      if (requestPriority) {
        let currentWorkspace = composeBlocklyPage(compact, candidatePageId);
        let historyContracts = rollback.contracts;
        // An inline caller can coexist with a separately edited public draft.
        // Resolve a distinct public draft against the committed generation. An
        // exact input already accepted by that generation is part of Working.
        const observedAuthorHash = !probeOnly && expected.abs !== null && expected.abs !== committed?.abs && expected.abs !== source
          ? await hashAbsText(expected.abs) : null;
        const acceptedAuthor = published?.workspaceMode === 'project-v1' && published.authorSource?.disposition === 'accepted'
          && committed?.map.scope.projectKey === context.scope.projectKey && published.authorSource.hash === observedAuthorHash;
        if (committed && expected.abs !== null && observedAuthorHash && !acceptedAuthor && !fixed?.sourceHashes.has(observedAuthorHash)) {
          const draftBase = splitAbsState(expected.abs).state === splitAbsState(baseline.abs).state ? baseline : committed;
          if (draftBase.map.scope.pageId !== candidatePageId) throw new AbsSyncError('ABS_DOCUMENT_MERGE_CONFLICT',
            'A retained public draft does not match this canvas. Both immutable sources are preserved.', undefined, [], { reason: 'public-draft-page-identity', field: '/pages' });
          const draft = await this.reconcile(draftBase, expected.abs, absJson({ runtimeRevision: context.runtimeRevision, session: context.session }))
            .draft({ ...reconcileOptions, unusedDuplicates: undefined, keepRebuildModels: undefined, recoverOwners: false,
              sourceEdits: undefined, sourceEditOrigin: undefined,
              readonlyStateOrigin: undefined, requireDeletionEvidence: false });
          const user = await prepareAbsReconciledResources(expected.abs, draft, assertPreparing);
          currentWorkspace = mergeAbsRequestWorkspace(draftBase.workspace, currentWorkspace, user.workspace);
          if (await store.workspaceMode() === 'project-v1') mergedAuthor = expected.abs;
          historyContracts = { ...rollback.contracts,
            fields: { ...rollback.contracts.fields, ...user.contracts.fields },
            procedures: { ...rollback.contracts.procedures, ...user.contracts.procedures } };
          candidate.contracts = { ...candidate.contracts, fields: { ...user.contracts.fields, ...candidate.contracts.fields } };
        }
        await checkpoint();
        const userResources = await prepareAbsProjectData(currentWorkspace, assertScope);
        await checkpoint();
        this.assertRuntimeShape(context.definitions, candidatePageId === context.scope.pageId ? rollback.state : baseline.workspace,
          await userResources.materialize(), historyContracts, blockContract);
        const userDocument = replaceBlocklyPageWorkspace(compact, candidatePageId, currentWorkspace,
          block => historyContracts.procedures?.[block.id]?.role);
        await checkpoint();
        const userProjection = await this.projection(userDocument, historyContracts, expected.abi, context.scope, assertPreparing);
        historyBase = { snapshot: userProjection.abs, hash: await hashAbsText(userProjection.abs),
          inputAbsHash: expected.abs === null ? null : await hashAbsText(expected.abs) };
        const targetDocument = replaceBlocklyPageWorkspace(baseline.document as BlocklyProjectDocument, candidatePageId,
          candidate.workspace, block => candidate.contracts.procedures?.[block.id]?.role);
        const computation = this.importWorker(baseline.map.nodes.length, context.scope, assertScope);
        const collectConflicts = changes?.evidence.version === 2 && !!binding?.workingCandidate && (!replacement || rebuild) && !probeOnly;
        const merge = (resolutions?: AbsMergeChoice[]) => {
          const mergeOptions = { collectConflicts, referenceContracts: { [candidatePageId]: candidate.contracts },
            reuseMatchingInsertions: changes?.evidence.version === 2 && !!binding?.workingCandidate && !replacement,
            ...(resolutions ? { resolutions: resolutions.map(({ field, reason, choice }) => ({ field, reason, choice })) } : {}) };
          return computation
            ? computation.merge(baseline.document as BlocklyProjectDocument, userDocument, targetDocument, mergeOptions)
            : mergeAbsStrictDocument(baseline.document as BlocklyProjectDocument, userDocument, targetDocument, mergeOptions);
        };
        let mergedDocument: BlocklyProjectDocument;
        try {
          mergedDocument = collectConflicts
            ? await mergeWithReview(changes, binding, () => {
                // Host-assigned IDs for new calls rotate between checks.
                // Preserve the identity of every surviving original call.
                const added = new Set(candidate.added);
                return { pageId: candidatePageId, text: splitAbsState(source).program,
                  ...(rebuild && { rebuild: true }),
                  retained: candidate.identities.filter(item => !added.has(item.id)).map(item => [item.start, item.id]),
                  removed: candidate.removed, retired: candidate.retiredModels ?? [] };
              },
              () => this.replacementVersion(context, port!, compact, 'review', expected, null), merge)
            : await merge();
        } finally { computation?.dispose(); }
        mergedCandidate = !sameAbsProgram(targetDocument, mergedDocument);
        await checkpoint();
        const resources = await prepareAbsProjectData(mergedDocument, assertScope);
        await checkpoint();
        fullDocument = await resources.materialize();
        materialized = composeBlocklyPage(fullDocument, context.scope.pageId);
        // Preserve absent optional tables. Manufacturing an empty procedures
        // object here invalidates an otherwise byte-identical native check.
        const procedures = { ...rollback.contracts.procedures, ...candidate.contracts.procedures };
        candidate.contracts = { ...candidate.contracts,
          fields: { ...rollback.contracts.fields, ...candidate.contracts.fields },
          ...(Object.keys(procedures).length ? { procedures } : {}) };
        assertPreparing();
      }
      // Persistence composes shared definitions before page-local roots. Apply the
      // same stable partition before loading, so save/reopen cannot
      // change the live root order. Only captured/prepared ownership is authority.
      await checkpoint();
      orderAbsSharedRoots(materialized, before.document, candidate.contracts);
      this.assertRuntimeShape(context.definitions, rollback.state, materialized, candidate.contracts, blockContract, instances);
      await check.stage('verify', assertScope);
      await this.assertDisk(store, expected, assertScope, native);
      // Code remains bound to the generation; layout follows the latest editor
      // snapshot, including moves made since export or during native preparation.
      const current = assertPreparing();
      if (replacement && current.revision !== before.revision) throw this.staleReplacement();
      const currentWorkspace = composeBlocklyPage(current.document, context.scope.pageId);
      retainAbsRootLayout(materialized, currentWorkspace);
      retainAbsRootLayout(rollback.state, currentWorkspace);
      this.editor.assertWorkspaceSharedChange(current.document, materialized, lease);
      if (fullDocument) fullDocument = replaceBlocklyPageWorkspace(fullDocument, context.scope.pageId, materialized,
        block => candidate.contracts.procedures?.[block.id]?.role);
      if (requestPriority && this.editor.captureNativeReplay) {
        // Reconciliation verifies its own draft. The strict merge may retain
        // additional current nodes/models; verify that final target separately.
        nativePreparation ??= await createNativePreparation();
        const { assertNative, execute } = nativePreparation;
        const identities = new Map(candidate.identities.map(item => [item.start, item.id]));
        const pageStates = fullDocument ? fullDocument.pages.filter(page => {
          const old = current.document.pages.find(item => item.id === page.id);
          return page.id === context.scope.pageId || !old || !sameAbsProgram(composeBlocklyPage(current.document, page.id), composeBlocklyPage(fullDocument!, page.id));
        }).map(page => composeBlocklyPage(fullDocument!, page.id)) : [materialized];
        for (const state of pageStates) {
          await checkpoint();
          const verified = await execute({ blocks: [],
            values: await captureAbsNativeValues(state, assertScope), verify: { state, contracts: candidate.contracts,
              newRootIds: state.blocks.blocks.filter(block => candidate.added.includes(block.id)).map(block => block.id),
              ...(preparedModels.length ? { modelDeclarations: preparedModels.map(item => ({ ...item, ownerId: identities.get(item.start)! })) } : {}) } });
          await checkpoint();
          assertNative();
          await checkpoint();
          assertAbsReadback(state, normalizeAbsSerializedWorkspace(verified.state), {
            fieldDefinition: (_type, name, id) => candidate.contracts.fields[id]?.[name],
          });
        }
      }
      await check.stage('finalize', assertScope);
      await this.assertDisk(store, expected, assertPreparing, native);
      const variables = materialized['variables'];
      const rebuildVariableCount = Array.isArray(variables) ? variables.length : 0;
      if (rebuild && binding && 'workspaceRevision' in binding && binding.rebuildVariableCount !== rebuildVariableCount)
        throw this.staleReplacement();
      return { expected, expectedPublished: published?.pointerHash ?? null, baselineSource: baseline.abs, baselineGeneration: baseline.map.generation,
        rebuildVariableCount,
        before: current, rollback, candidate, materialized, fullDocument, preparedModels, assertRuntimeCurrent, historyBase, mergedAuthor, mergedCandidate };
  }

  private validationKey(value: AbsGenerationValidation): string {
    const keys = ['version', 'requestId', 'base', 'candidate', 'workspaceRevision', 'sourceEdits',
      'createVariables', 'preparedVariables', 'preparedModels', 'retiredModels', 'rebuildVariableCount', 'concurrentEdits', 'intentGeneration', 'workingCandidate', 'replacement', 'changeEvidenceHash'];
    return absJson(Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]])));
  }

  private async prepareApplication(context: ReturnType<AbsWorkspaceSyncService['context']>, lease: BlocklyWorkspaceEditLease,
    store: AbsBaselineStore, source: string, generation: string, validation?: AbsGenerationValidation,
    nativeReplacement?: AbsFullReplacementIntent, changes?: AbsChangeCapture, check = new AbsCheckRun()) {
    assertAbsChangeBinding(validation?.changeEvidenceHash, changes);
    const prepare = () => this.prepareGeneration(context, lease, store, source, generation, validation, { nativeReplacement, changes, check });
    const cached = this.preparedValidation;
    this.preparedValidation = undefined; // Never replay a consumed or failed application.
    if (!validation || !cached || cached.expires < Date.now() || cached.source !== source
      || validation.base.generation !== generation || cached.key !== this.validationKey(validation)) {
      return prepare();
    }
    await check.stage('reuse', context.assertCurrent);
    const prepared = cached.prepared;
    prepared.assertRuntimeCurrent(); context.assertCurrent(); lease.assertCurrent();
    const scope = () => { check.assertActive(); prepared.assertRuntimeCurrent(); context.assertCurrent(); lease.assertCurrent(); };
    const checkpoint = () => check.checkpoint(scope);
    const before = this.editor.captureProjectSnapshot(lease);
    await checkpoint();
    if (changes?.evidence.review && before.revision !== prepared.before.revision) return prepare();
    if (validation.replacement && before.revision !== prepared.before.revision) throw this.staleReplacement();
    if (!sameAbsProgram(prepared.before.document, before.document)) {
      if (validation.workingCandidate || validation.concurrentEdits === 'request-priority') return prepare();
      throw new AbsSyncError('ABS_REVISION_STALE', 'Program changed after candidate validation.');
    }
    const assertCurrent = this.atRevision(scope, lease, before);
    if (await store.inspectPending()) throw new AbsSyncError('ABS_TRANSACTION_PENDING', 'Recover the pending generation first.');
    const published = changes?.evidence.version === 2 ? null : await store.readCommittedSnapshot(), baseline = published?.projection;
    if ((published?.pointerHash ?? null) !== prepared.expectedPublished) {
      if (validation.workingCandidate) return prepare();
      throw new AbsSyncError('ABS_BASELINE_STALE', 'Published state changed after preparation.');
    }
    assertCurrent();
    if (!validation.workingCandidate && baseline?.map.generation !== generation) throw new AbsSyncError('ABS_BASELINE_STALE', 'Generation changed after validation.');
    const expected = changes?.evidence.version === 2 ? await store.captureNativeDisk() : await store.captureDisk();
    assertCurrent();
    if (validation.replacement && expected.abs !== prepared.expected.abs) throw this.staleReplacement();
    // An Agent may persist these exact candidate bytes after validation. No
    // unrelated draft, ABI edit or map/generation change may reuse preparation.
    if (expected.abi !== prepared.expected.abi || expected.map !== prepared.expected.map
      || expected.abs !== prepared.expected.abs && expected.abs !== source) {
      if (validation.workingCandidate || validation.concurrentEdits === 'request-priority' && expected.abi === prepared.expected.abi && expected.map === prepared.expected.map)
        return prepare();
      throw new AbsSyncError('ABS_DISK_CONFLICT', 'Project files changed after candidate validation.');
    }
    if (prepared.mergedAuthor !== undefined && expected.abs !== prepared.mergedAuthor)
      return prepare();
    if (baseline && !validation.workingCandidate) this.assertMirrors(baseline, expected, false);
    await this.assertDisk(store, expected, scope, changes?.evidence.version === 2);
    await checkpoint();
    // Check after disk I/O and again after the native field callbacks.
    const current = assertCurrent();
    if (changes?.evidence.review && current.revision !== before.revision) staleMergeReview();
    if (validation.replacement && current.revision !== before.revision) throw this.staleReplacement();
    // Inspect fields in one synchronous traversal. Only the per-field guards
    // omit disk I/O. A fresh full snapshot after capture also covers the yield.
    await checkpoint();
    const rollback = captureAbsWorkspaceState(context.workspace, scope, context.definitions,
      () => { context.assertRuntime(); lease.assertCurrent(); });
    await checkpoint();
    const latest = assertCurrent();
    if (changes?.evidence.review && latest.revision !== before.revision) staleMergeReview();
    if (validation.replacement && latest.revision !== before.revision) throw this.staleReplacement();
    await checkpoint();
    assertAbsContractsCompatible(prepared.rollback.contracts, rollback.contracts, rollback.state);
    await checkpoint();
    const materialized = cloneBlocklyJson(prepared.materialized);
    const latestWorkspace = composeBlocklyPage(latest.document, context.scope.pageId);
    retainAbsRootLayout(materialized, latestWorkspace);
    retainAbsRootLayout(rollback.state, latestWorkspace);
    this.editor.assertWorkspaceSharedChange(latest.document, materialized, lease);
    const fullDocument = prepared.fullDocument ? replaceBlocklyPageWorkspace(cloneBlocklyJson(prepared.fullDocument), context.scope.pageId,
      materialized, block => prepared.candidate.contracts.procedures?.[block.id]?.role) : undefined;
    return { ...prepared, expected, before: latest, rollback, materialized, fullDocument };
  }

  applyGeneration(source: string, generation: string, options: AbsWorkspaceLoadOptions = {}, validation?: AbsGenerationValidation,
    markWriteAttempt?: () => void, changes?: AbsChangeCapture): Promise<AbsWorkspaceSyncOutcome> {
    return this.applyPreparedGeneration(source, generation, options, validation, markWriteAttempt, undefined, changes);
  }

  private applyPreparedGeneration(source: string, generation: string, options: AbsWorkspaceLoadOptions, validation?: AbsGenerationValidation,
    markWriteAttempt?: () => void, nativeReplacement?: AbsFullReplacementIntent, changes?: AbsChangeCapture): Promise<AbsWorkspaceSyncOutcome> {
    options = { ...options };
    if (validation) validation = JSON.parse(absJson(validation));
    return this.run(async (context, lease, store) => {
      const { expected, expectedPublished, before, rollback, candidate, materialized, fullDocument, historyBase, mergedAuthor, mergedCandidate, baselineGeneration } = await this.withoutViewChecks(async () => {
        try {
          const prepared = await this.prepareApplication(context, lease, store, source, generation, validation, nativeReplacement, changes);
          // Validation is read-only and may inspect any candidate. Application
          // must never adopt another writer's draft, even if it was already
          // present at validation or the prepared handoff has since expired.
          if (!nativeReplacement && !validation?.workingCandidate && validation?.concurrentEdits !== 'request-priority'
            && prepared.expected.abs !== prepared.baselineSource && prepared.expected.abs !== source) {
            throw new AbsSyncError('ABS_SOURCE_CONFLICT', 'ABS contains another unapplied edit. Preserve both candidates and read the current draft before preparing a new edit; do not overwrite it or rebind the old candidate.');
          }
          return prepared;
        } catch (error) { throw new AbsApplicationFailure(error, 'NOT_STARTED'); }
      });

      const scope = () => { context.assertCurrent(); lease.assertCurrent(); };
      const schedule = new AbsCheckRun();
      const checkpoint = () => schedule.checkpoint(scope);
      const checkWorking = this.atRevision(context.assertCurrent, lease, before);
      const guardOperation = () => {
        const current = checkWorking();
        if ((nativeReplacement || validation?.replacement) && current.revision !== before.revision) throw this.staleReplacement();
        return current;
      };
      const completeBefore = await materializeGenericProjectDataValues(before.document, {
        resolve: async <T>(ref: AilyDataRef) => { const value = await projectDataRuntime.resolve<T>(ref); guardOperation(); return value; },
      });
      const operationPort = await openAbsHostStorage(context.path, context.assertCurrent);
      const journal = new AbsOperationJournal(operationPort, context.path);
      const operationId = await journal.begin({ kind: 'abs-apply',
        ...(changes?.evidence.version === 2 || nativeReplacement && operationPort.nativeProjectVersion === 1
          ? { nativeProjectVersion: 1 as const } : {}), document: completeBefore, disk: expected,
        candidate: { source, generation: nativeReplacement ? baselineGeneration : generation, hash: await hashAbsText(source) },
        ...(validation ? { application: { requestId: validation.requestId, validation } } : {}) }, guardOperation, markWriteAttempt);
      const application = new AbsApplicationJournal(await openAbsHostStorage(context.path, context.assertCurrent), context.path);
      let mutated = false, commitStarted = false;
      let publication: AbsPublishResult | undefined;
      const runtime = window['Blockly'];
      const group = runtime.Events.getGroup(), recordUndo = runtime.Events.getRecordUndo();
      const restore = async () => {
        mutated = false; // Never retry a failed rollback.
        context.assertCurrent(); lease.assertCurrent();
        runtime.Events.disable();
        try {
          await this.editor.restoreProjectWorkspaceSnapshotSettled(before.document, lease,
            () => { context.assertCurrent(); lease.assertCurrent(); }, rollback.state.blocks.blocks.map(block => block.id));
        } finally { runtime.Events.enable(); }
        context.definitions.customFunctions?.synchronize(context.workspace, rollback.state);
        const restored = captureAbsWorkspaceState(context.workspace, context.assertCurrent, context.definitions, context.assertRuntime);
        assertAbsWorkspaceReadback(rollback.state, restored.state, rollback, context.definitions);
        await journal.restored(operationId, context.assertCurrent);
      };
      try {
        mutated = true;
        const loadOptions = options.onProgress && this.zone ? { ...options,
          onProgress: (blocks: number, batches: number) => this.zone!.run(() => options.onProgress!(blocks, batches)),
        } : options;
        // A formatting-only edit may prepare the exact state already on the
        // canvas. Zero delta requires no native callbacks: preserve instances
        // rather than clearing and rebuilding them. Compare the whole state,
        // including dormant shadows, models, root order/layout and serializers.
        // The editor may update proven native literals in place. All readback,
        // generation, save/commit and rollback checks below still apply.
        if (fullDocument && !sameAbsProgram(before.document, fullDocument)) {
          await this.withoutViewChecks(() => this.editor.loadProjectDocumentSettled(fullDocument, lease, context.assertCurrent, undefined, before.document));
          context.definitions.customFunctions?.synchronize(context.workspace, materialized);
          layoutAbsNewRoots(materialized, candidate.added, context.workspace, context.assertCurrent);
        } else if (!fullDocument && absJson(materialized) !== absJson(rollback.state)) {
          await this.withoutViewChecks(() => loadAbsWorkspaceState(materialized, context.workspace, loadOptions, context.assertCurrent, candidate.contracts));
          context.definitions.customFunctions?.synchronize(context.workspace, materialized);
          layoutAbsNewRoots(materialized, candidate.added, context.workspace, context.assertCurrent);
        }
        // New-root placement updates the trusted workspace expectation. Derive
        // the complete document from that same plan before later callbacks run.
        const expectedDocument = fullDocument ? replaceBlocklyPageWorkspace(fullDocument, context.scope.pageId,
          materialized, block => candidate.contracts.procedures?.[block.id]?.role) : undefined;
        // Library model registration belongs before complete readback and the save seal.
        await checkpoint();
        const generated = await this.editor.prepareProjectCode(context.assertCurrent, lease);
        context.assertCurrent();
        await checkpoint();
        const actual = captureAbsWorkspaceState(context.workspace, scope, context.definitions,
          () => { context.assertRuntime(); lease.assertCurrent(); });
        await checkpoint();
        assertAbsWorkspaceReadback(materialized, actual.state, actual, context.definitions);
        this.editor.assertWorkspaceSharedChange(before.document, actual.state, lease);
        await checkpoint();
        const applied = this.editor.captureProjectSnapshot(lease);
        await checkpoint();
        if (expectedDocument) assertProjectLoadPreserved(expectedDocument, applied.document, state => this.editor.getWorkspaceLoadReadbackView(state));
        else assertAbsProjectEnvelope(before.document, applied.document, context.scope.pageId);
        if (generated && generated.revision !== applied.revision) throw new AbsSyncError('ABS_RUNTIME_CAPTURE_CHANGED', 'Prepared code no longer belongs to the applied revision.');
        await checkpoint();
        const assertApplied = this.atRevision(context.assertCurrent, lease, applied);
        // Detached resource preparation does not publish a program. Check the
        // complete applied revision at its boundaries and on every commit CAS.
        assertApplied();
        await checkpoint();
        const prepared = await this.project.prepareSave(applied.document, scope);
        await checkpoint();
        const savedCompact = await this.compactDocument(applied.document, actual.contracts, scope);
        await checkpoint();
        const projection = await this.projection(savedCompact, actual.contracts, prepared.abiText, context.scope, assertApplied);
        await checkpoint();
        const evidence = await generationEvidence(projection, prepared.abiText);
        const port = await openAbsHostStorage(context.path, context.assertCurrent);
        const native = changes?.evidence.version === 2 || !!nativeReplacement && port.nativeProjectVersion === 1;
        if (native) {
          // A native import writes only the accepted ABI and its resources.
          // Retain the exact post-load source in the request receipt, never in
          // the user-owned exchange file.
          const nativePublication: AbsPublishResult = { native: true, status: 'COMMITTED',
            generation: projection.map.generation, abiSaved: true, absMirrored: false, mapPublished: false };
          const committed = await commitNativeProject(port, {
            requestId: validation?.requestId ?? operationId, generation: projection.map.generation,
            abi: prepared.abiText, expectedAbi: expected.abi,
            beforeCommit: async storage => {
              if (validation) await application.stage(operationId, validation, {
                publication: nativePublication, appliedRevision: applied.revision, requiresReload: false,
                evidence, abs: projection.abs, warnings: [],
                derivedOutputs: { published: false, code: 'PROJECT_DERIVED_OUTPUT_PENDING' },
                ...(historyBase ? { historyBase } : {}),
              }, assertApplied, storage);
              assertApplied();
              commitStarted = true;
            },
          }, assertApplied);
          if (committed.generation !== evidence.binding.generation || committed.abiHash !== evidence.binding.abiHash || !committed.abiSaved)
            throw new AbsSyncError('ABS_COMMIT_UNCERTAIN', 'Native readback did not match the imported document.');
          publication = nativePublication;
        } else {
          const projectTree = await store.workspaceMode() === 'project-v1';
          await store.stage({ projection, mode: 'import', inputAbs: source, abi: prepared.abiText, expected,
            ...(projectTree ? { authorIntent: 'candidate' as const } : {}),
            ...(mergedAuthor === undefined ? {} : { mergedAuthor }) }, expectedPublished, { mergedCandidate });
          assertApplied();
          publication = await this.withoutViewChecks(() => store.commit(projection.map.generation, assertApplied, async (text, expectedHash, storage) => {
            assertApplied();
            if (text !== prepared.abiText || !await storage.replace('project.abi', expectedHash, text)) {
              throw new AbsSyncError('ABS_ABI_COMMIT_CONFLICT', 'Prepared ABI changed before commit.');
            }
          }, async storage => {
            if (validation) await application.stage(operationId, validation, {
              publication: { status: 'COMMITTED', generation: projection.map.generation, abiSaved: true,
                absMirrored: !projectTree || expected.abs === projection.abs || (mergedCandidate && expected.abs === source), mapPublished: true },
              appliedRevision: applied.revision, requiresReload: false, evidence, abs: projection.abs,
              warnings: ['The original derived-code publication was not observed; source application is independently verified.'],
              derivedOutputs: { published: false, code: 'PROJECT_DERIVED_OUTPUT_PENDING' }, ...(historyBase ? { historyBase } : {}),
            }, assertApplied, storage);
            commitStarted = true;
          }));
        }
        if (!publication.abiSaved) {
          await restore();
          return { publication, requiresReload: false, warnings: [] };
        }
        if (publication.status !== 'COMMITTED') {
          lease.quarantine('ABI was saved but generation publication is pending; inspect and explicitly recover before reopening.');
          return { publication, requiresReload: true, warnings: [] };
        }
        assertApplied();
        if (validation && !await application.seal(operationId, assertApplied)) throw new AbsSyncError('ABS_COMMIT_UNCERTAIN', 'The original application commit proof is not yet complete.');
        await checkpoint();
        let derived = describeAbsDerivedOutputs(generated);
        try { derived = attachAbsDerivedPublication(derived, await this.project.publishPreparedSaveOutputs(context.path, prepared, generated, () => { assertApplied(); })); }
        catch (error) { derived = describeAbsDerivedOutputs(generated, { error }); }
        await checkpoint();
        const published = assertApplied();
        this.editor.publishAbsContext(projection, published.revision, context.assertCurrent);
        const outcome = { publication, appliedRevision: published.revision, requiresReload: false,
          ...(native ? { abs: projection.abs } : {}),
          warnings: derived.warnings, derivedOutputs: derived.output, evidence,
          ...(publication.acceptedSource ? { acceptedSource: publication.acceptedSource } : {}),
          ...(historyBase ? { historyBase } : {}) };
        await checkpoint();
        if (validation) await application.complete(operationId, outcome, context.assertCurrent);
        await journal.finish(operationId, context.assertCurrent);
        return outcome;
      } catch (error) {
        if (mutated && context.isCurrent()) {
          if (commitStarted) {
            // An interrupted host acknowledgement or saved ABI is not safe to undo in memory.
            lease.quarantine(`Generation commit needs explicit inspection: ${String(error)}`);
          } else {
            try { await restore(); }
            catch (rollbackError) {
              const reason = `Rollback failed; the durable complete pre-operation view and candidate are retained for same-project recovery: ${String(rollbackError)}. Original failure: ${String(error)}`;
              lease.quarantine(reason);
              throw new AbsSyncError('ABS_ROLLBACK_FAILED', reason);
            }
            if (validation?.workingCandidate) {
              const guardRollback = () => { context.assertCurrent(); lease.assertCurrent(); };
              try {
                await application.completeRolledBack(operationId, { code: (error as any)?.code,
                  message: error instanceof Error ? error.message : String(error), diagnostic: (error as any)?.diagnostic },
                guardRollback, async originalDocument => {
                  const restored = this.editor.captureProjectSnapshot(lease);
                  const assertRestored = this.atRevision(context.assertCurrent, lease, restored);
                  const complete = await materializeGenericProjectDataValues(restored.document, {
                    resolve: async <T>(ref: AilyDataRef) => { const value = await projectDataRuntime.resolve<T>(ref); assertRestored(); return value; },
                  });
                  assertRestored();
                  assertProjectLoadPreserved(originalDocument as BlocklyProjectDocument, complete,
                    state => this.editor.getWorkspaceLoadReadbackView(state));
                });
              } catch (terminalError) {
                throw new AbsApplicationFailure(new AbsSyncError('ABS_APPLY_ROLLBACK_RECEIPT_UNAVAILABLE',
                  `The native rollback completed, but its original terminal result could not be recorded: ${String(terminalError)}`), 'ROLLED_BACK');
              }
            }
            throw new AbsApplicationFailure(error, 'ROLLED_BACK');
          }
        }
        throw error;
      } finally {
        if (context.isCurrent()) {
          this.editor.markWorkspaceCodeDirty();
          runtime.Events.setGroup(group); runtime.Events.setRecordUndo(recordUndo);
          // Native loading suppressed change events. Refresh the final canvas,
          // including a restored snapshot on failure, once its edit lease ends.
          this.editor.requestWorkspaceVisualRefresh();
        }
      }
    }, true, false, !validation?.workingCandidate && !nativeReplacement);
  }

  /** Disk-only recovery remains callable for a quarantined editor. It never unblocks,
   * loads, saves, generates code or marks the current workspace clean. Host lock owns exclusion.
   */
  async inspectRecovery() {
    const context = this.context();
    const store = await this.store(context);
    const result = await store.inspectPending(); context.assertCurrent(); return result;
  }

  async observeApplication(requestId: string) {
    const context = this.context(), port = await openAbsHostStorage(context.path, context.assertCurrent);
    const observed = await new AbsApplicationJournal(port, context.path).observe(requestId, context.assertCurrent);
    const result = observed.result;
    if (result.currentDocumentRecovery?.settlement) return result;
    const currentCommit = observed.projection && result.applicationObservation.current;
    const unknown = result.publication?.status === 'UNKNOWN';
    if (!currentCommit && !unknown) return result;
    try {
      const before = this.editor.captureProjectSnapshot(), guard = () => {
        context.assertCurrent();
        if (this.editor.captureProjectSnapshot().revision !== before.revision) throw new AbsSyncError('ABS_REVISION_STALE', 'The current view changed during application observation.');
      };
      if (unknown) {
        const recovery = await new AbsOperationJournal(port, context.path).inspectRestoredApplication(requestId, guard,
          async document => {
            if (!await sameAbsSavedState(before.document, document, {
              normalize: value => this.editor.normalizeProjectAbi(value),
              resolve: async <T>(ref: AilyDataRef) => { const value = await projectDataRuntime.resolve<T>(ref); guard(); return value; },
              assertCurrent: guard,
            })) throw new AbsSyncError('ABS_RESTORE_INCOMPLETE', 'The current complete Working view differs from the retained recovery document.');
            guard();
          });
        guard();
        if (recovery) result.currentDocumentRecovery = recovery;
        return result;
      }
      const materialize = (document: unknown) => materializeGenericProjectDataValues(document, {
        resolve: async <T>(ref: AilyDataRef) => { const value = await projectDataRuntime.resolve<T>(ref); guard(); return value; },
      });
      const actual = await materialize(before.document), expected = await materialize(observed.projection!.document);
      guard();
      result.applicationObservation.current = sameAbsProgram(actual, expected);
    } catch {
      // A busy or changed view grants no current-view authority. The original
      // commit or UNKNOWN outcome remains observable without a recovery fact.
      context.assertCurrent(); result.applicationObservation.current = false;
    }
    return result;
  }

  inspectLibraryRuntimeRecovery() {
    return this.project.inspectLibraryRuntimeRecovery?.();
  }

  recoverLibraryRuntime(token: string, requestId: string, observe: boolean) {
    return this.project.recoverLibraryRuntime(token, requestId, observe);
  }

  /** Disk recovery remains available under quarantine. Draft readiness additionally
   * captures the current workspace under its lease, without flushing/writing assets. */
  /** Read current failure evidence without granting baseline/map repair authority. */
  async describeNativeCandidateFailure(source?: string) {
    if (!this.nativeFailureContext || source !== undefined && this.nativeFailureContext.source !== source) return undefined;
    try { return await this.run((context, lease, store) => this.inspectNativeFailure(context, lease, store), false); }
    catch { return undefined; } // A replacement scope never inherits an old offer.
  }

  private async inspectNativeFailure(context: ReturnType<AbsWorkspaceSyncService['context']>,
    lease: BlocklyWorkspaceEditLease, store: AbsBaselineStore) {
    const capture = this.nativeFailureContext;
    if (!capture) return undefined;
    capture.context.assertCurrent(); context.assertCurrent(); lease.assertCurrent();
    if (absJson(this.editor.captureProjectSnapshot(lease).document) !== capture.document
      || absJson(await store.captureDisk()) !== absJson(capture.disk) || await store.inspectPending()) return undefined;
    context.assertCurrent(); capture.context.assertCurrent();
    return this.nativeFailures.describe(capture.key);
  }

  /** Runs outside the ABS FIFO: the existing runtime rebuild owns that FIFO and
   * its edit lease. Never wait for a nested project operation while holding it. */
  prepareNativeCandidate(token: string, requestId: string, observe: boolean) {
    return this.nativeFailures.run(token, requestId, observe, async captured => {
      const capture = this.nativeFailureContext;
      if (!capture || capture.key !== captured.key) throw new AbsSyncError('ABS_NATIVE_RECOVERY_STALE', 'The failed candidate changed.');
      const admitted = await this.run((context, lease, store) => this.inspectNativeFailure(context, lease, store), false);
      if (!admitted) throw new AbsSyncError('ABS_NATIVE_RECOVERY_STALE', 'The candidate, canvas or files changed before recovery.');
      const admit = (lease?: BlocklyWorkspaceEditLease) => {
        capture.context.assertCurrent();
        if (absJson(this.editor.captureProjectSnapshot(lease).document) !== capture.document) {
          throw new AbsSyncError('ABS_NATIVE_RECOVERY_STALE', 'The canvas changed before runtime reconstruction.');
        }
      };
      await this.project.rebuildNativeCandidateRuntime(admit);
      // Rebuild preserves the canvas but intentionally replaces the runtime
      // epoch. Guard its data/scope independently before normal preparation.
      await this.run(async (context, lease, store) => {
        if (context.path !== capture.context.path || context.workspace !== capture.context.workspace
          || context.scope.pageId !== capture.context.scope.pageId || context.session !== capture.context.session) {
          throw new AbsSyncError('ABS_NATIVE_RECOVERY_STALE', 'Project scope changed during runtime reconstruction.');
        }
        await this.assertDisk(store, capture.disk, () => { context.assertCurrent(); lease.assertCurrent(); });
      }, false);
      this.preparedValidation = undefined;
      const result = await this.validateGeneration(captured.source, captured.request, false, capture.changes);
      this.nativeRecoveryCompletion = { token, requestId, assertCurrent: this.context().assertCurrent };
      return result;
    });
  }

  assertNativeRecoveryCurrent(token: string, requestId: string): void {
    const completed = this.nativeRecoveryCompletion;
    if (!completed || completed.token !== token || completed.requestId !== requestId) {
      throw new AbsSyncError('ABS_NATIVE_RECOVERY_STALE', 'The prepared native recovery belongs to another execution.');
    }
    completed.assertCurrent();
  }

  assertNativeRecoveryRequest(token: string, requestId: string): void {
    this.nativeFailures.capture(token, requestId);
  }

  async inspectGeneration() {
    const context = this.context();
    const port = await openAbsHostStorage(context.path, context.assertCurrent);
    if (port.nativeProjectVersion === 1) {
      // A native project can have a saved ABI before the first journaled save.
      // Neither a legacy projection nor an exchange file is a baseline here.
      const saved = await observeNativeHead(port, context.assertCurrent);
      const issues: string[] = [];
      if (await port.read('native-prepared.json') !== null) issues.push('ABS_TRANSACTION_PENDING');
      else if (!saved.generation && await port.read('native-project.json') !== null) issues.push('NATIVE_PROJECT_CONFLICT');
      if (!saved.abi) issues.push('ABS_SAVED_ABI_REQUIRED');
      else {
        try { JSON.parse(saved.abi); } catch { issues.push('ABS_ABI_INVALID'); }
      }
      const latest = await observeNativeHead(port, context.assertCurrent);
      context.assertCurrent();
      if (latest.abi !== saved.abi || latest.generation !== saved.generation)
        throw new AbsSyncError('ABS_BASELINE_STALE', 'Native project changed during inspection. Inspect again.');
      return { pending: null, diagnostics: { scope: context.scope, nativeProjectVersion: 1,
        generation: saved.generation ?? undefined, issues, hashes: { abi: saved.abiHash, abs: null, map: null },
        status: issues.length ? 'blocked' : 'ready' } };
    }
    const store = await this.store(context, false, port);
    const inspection = await inspectAbsGenerationForRecovery(store, context.scope)
      .catch(error => { context.assertCurrent(); throw error; });
    context.assertCurrent();
    const completed = this.completedJournalReopen;
    if (completed) {
      const observed = await this.observeJournalReopen(completed.generation, completed.token);
      if (observed) return { pending: inspection.pending, diagnostics: { ...inspection.diagnostics,
        reopen: { action: 'reopen' as const, generation: completed.generation, token: completed.token,
          scope: context.scope, reused: true } } };
    }
    if (this.journalReopen.matches()) {
      // A recovered journal may leave the old native canvas quarantined. Read
      // its complete state without taking a write lease or invoking generators.
      try {
        const observation = await this.captureJournalReopen(context);
        const reopen = await this.journalReopen.offer(observation);
        context.assertCurrent();
        if (reopen) return { pending: inspection.pending, diagnostics: { ...inspection.diagnostics, reopen } };
      } catch (error) {
        const failure = serializeAbsFailure(error);
        return { pending: inspection.pending, diagnostics: { ...inspection.diagnostics,
          reopenBlocked: failure } };
      }
    }
    if (inspection.diagnostics.workspaceMode !== 'project-v1'
      && (canInspectAbsDraft(inspection) || inspection.committed && !inspection.pending && inspection.diagnostics.issues.length > 0)) {
      return this.run(async (context, lease, store) => {
        const current = await inspectAbsGeneration(store, context.scope);
        const snapshot = this.editor.captureProjectSnapshot(lease);
        const assertCurrent = this.atRevision(context.assertCurrent, lease, snapshot);
        const runtime = captureAbsWorkspaceState(context.workspace, assertCurrent, context.definitions,
          () => { context.assertRuntime(); lease.assertCurrent(); });
        const diagnostics = await inspectAbsDraft(current, snapshot.document, runtime);
        const nativeFailure = await this.inspectNativeFailure(context, lease, store).catch(() => undefined);
        if (nativeFailure) diagnostics.nativeCandidateFailure = nativeFailure;
        if (diagnostics.draft && nativeFailure?.candidate.hash === diagnostics.draft.hash) diagnostics.draft.canValidate = false;
        diagnostics.repair = await describeAbsRepair({ ...current, diagnostics }, snapshot.document, runtime.contracts);
        const conflictResolution = current.committed ? await describeAbsViewConflict({ project: context.path,
          scope: context.scope, disk: current.disk, pointerHash: current.committed.pointerHash,
          snapshot, contracts: runtime.contracts, repairToken: diagnostics.repair?.token }) : undefined;
        const completed = await this.observeViewResolution(context, lease, store);
        const draftArchive = await this.inspectDraftArchive(store, context.scope, current.committed?.projection.map);
        await this.assertDisk(store, current.disk, assertCurrent);
        if ((await store.inspectCommitted())?.pointerHash !== current.committed?.pointerHash || await store.inspectPending()) {
          throw new AbsSyncError('ABS_BASELINE_STALE', 'Generation changed during draft inspection. Inspect again.');
        }
        return { pending: current.pending, diagnostics, ...(conflictResolution ? { conflictResolution } : {}),
          ...(draftArchive ? { draftArchive } : {}),
          ...(completed ? { completedResolution: { token: completed.resolution.token, choice: completed.choice,
            inputAbiHash: completed.inputAbiHash, source: { kind: completed.choice === 'keep_view' ? 'workspace' : 'saved-abi', abiHash: completed.inputAbiHash },
            output: completed.evidence, recoveryArchive: completed.recoveryArchive, candidateApplied: false } } : {}) };
      }, false, false, false);
    }
    const draftArchive = await this.inspectDraftArchive(store, context.scope, inspection.committed?.projection.map);
    context.assertCurrent();
    return { pending: inspection.pending, diagnostics: inspection.diagnostics as typeof inspection.diagnostics & AbsDraftReadiness,
      ...(draftArchive ? { draftArchive } : {}) };
  }

  private async inspectDraftArchive(store: AbsBaselineStore, scope: AbsIdentityMap['scope'], map?: AbsIdentityMap) {
    if (!map || map.scope.projectKey !== scope.projectKey) return;
    const archived = await store.readArchivedDraft(map.generation).catch(error => {
      if ((error as { code?: string })?.code !== 'ABS_DRAFT_ARCHIVE_MISSING') throw error;
      return undefined;
    });
    return archived && { generation: archived.generation, baseGeneration: archived.baseGeneration,
      ...(archived.origin ? { origin: archived.origin } : {}), hash: archived.hash, bytes: archived.bytes };
  }

  async readArchivedDraft(generation: string) {
    const path = this.project.currentProjectPath, guard = () => {
      if (!path || this.project.currentProjectPath !== path) throw new AbsSyncError('ABS_CONTEXT_STALE', 'The archive project changed.');
    };
    const port = await openAbsHostStorage(path, guard);
    const store = new AbsBaselineStore(port, { projectKey: port.attachment?.root ?? path, pageId: '' });
    const draft = await store.readArchivedDraft(generation); guard(); return draft;
  }

  /** Explicit, archived derivative rebuild. Never parses the old draft as authority. */
  repairGeneration(token: string, authority: string): Promise<AbsWorkspaceSyncOutcome> {
    if (authority !== 'workspace') return Promise.reject(new AbsSyncError('ABS_REPAIR_AUTHORITY_INVALID', 'Repair requires authority=workspace.'));
    return this.run((context, lease, store) => this.repairInContext(context, lease, store, token));
  }

  /** Internal preserving reconciliation of an observed disk drift. The live
   * canvas is the source; old application requests are only readonly lineage. */
  reconcileProgramDrift(input: unknown): Promise<AbsWorkspaceSyncOutcome> {
    return this.run(async (context, lease, store) => {
      const snapshot = this.editor.captureProjectSnapshot(lease);
      const guard = this.atRevision(context.assertCurrent, lease, snapshot);
      const assertCurrent = () => { guard(); };
      const port = await openAbsHostStorage(context.path, assertCurrent);
      assertProgramDriftShape(input);
      if (await store.workspaceMode() === 'project-v1' && absJson(input.attachment) === absJson(port.attachment)) {
        const committed = await store.inspectCommitted();
        if (committed) {
          try {
            const previous = await store.inspectRepair(committed.projection.map.generation);
            guard();
            if (absJson(previous.archive.programDrift) === absJson(input))
              return this.repairInContext(context, lease, store, previous.archive.repairToken,
                undefined, undefined, undefined, input);
          } catch (error) { if ((error as any)?.code !== 'ABS_RECOVERY_ARCHIVE_MISSING') throw error; }
        }
      }
      const observation = await assertProgramDriftObservation(port, snapshot.revision, input, assertCurrent);
      if (observation.originalRequestId) {
        const original = await new AbsApplicationJournal(port, context.path).observe(observation.originalRequestId, assertCurrent);
        if (original.result.publication?.status !== 'COMMITTED'
          || absJson(original.result.receipt?.workingCandidate) !== absJson(observation.sourceRef)) {
          throw new AbsSyncError('ABS_PROGRAM_DRIFT_STALE', 'The original committed application does not bind this exact candidate.');
        }
      }
      const inspection = await inspectAbsGeneration(store, context.scope);
      const runtime = captureAbsWorkspaceState(context.workspace, guard, context.definitions,
        () => { context.assertRuntime(); lease.assertCurrent(); });
      const readiness = await inspectAbsDraft(inspection, snapshot.document, runtime);
      const offer = await describeAbsRepair({ ...inspection, diagnostics: readiness }, snapshot.document, runtime.contracts, observation);
      guard();
      if (!offer) throw new AbsSyncError('ABS_PROGRAM_DRIFT_UNAVAILABLE', 'The current project does not offer a preserving Working repair.');
      // Recheck after inspection and before entering the existing archival and
      // transactional publisher. Its exact three-file/head CAS stays intact.
      await assertProgramDriftObservation(port, guard().revision, observation, assertCurrent);
      return this.repairInContext(context, lease, store, offer.token, undefined, undefined, undefined, observation);
    }, true, false, false);
  }

  private async repairInContext(context: ReturnType<AbsWorkspaceSyncService['context']>, lease: BlocklyWorkspaceEditLease,
    store: AbsBaselineStore, token: string, resolution?: AbsViewResolutionRecord, onCommit?: () => void,
    assertInspectedView?: () => unknown, programDrift?: AbsProgramDriftObservation): Promise<AbsWorkspaceSyncOutcome> {
      const inspection = await inspectAbsGeneration(store, context.scope);
      assertInspectedView?.();
      let snapshot = this.editor.captureProjectSnapshot(lease);
      const initialGuard = this.atRevision(context.assertCurrent, lease, snapshot);
      let guard = assertInspectedView ? () => { assertInspectedView(); return initialGuard(); } : initialGuard;
      let runtime = captureAbsWorkspaceState(context.workspace, guard, context.definitions,
        () => { context.assertRuntime(); lease.assertCurrent(); });
      // A lost reply must not turn a completed repair into another dead end.
      // Reuse only the exact committed result, never a historical draft or log.
      if (inspection.committed && !inspection.pending && inspection.diagnostics.issues.length === 0
        && sameAbsProgram(snapshot.document, inspection.committed.projection.document)
        && absJson(runtime.contracts) === absJson(inspection.committed.projection.contracts)
        && await hashAbsText(absJson(JSON.parse(inspection.disk.abi!))) === inspection.committed.projection.map.savedAbiHash) {
        try {
          const previous = await store.inspectRepair(inspection.committed.projection.map.generation);
          if (previous.archive.repairToken === token) {
            await this.assertDisk(store, inspection.disk, guard);
            if ((await store.inspectCommitted())?.pointerHash !== inspection.committed.pointerHash) throw new AbsSyncError('ABS_REPAIR_STALE', 'Committed repair changed.');
            const projection = inspection.committed.projection;
            const evidence = await generationEvidence(projection, inspection.disk.abi);
            const acceptedSource = await store.acceptedSourceProof(projection.map.generation);
            const derived = this.repairDerived.observe(token, evidence.binding);
            guard(); this.editor.publishAbsContext(projection, snapshot.revision, context.assertCurrent);
            return { publication: { status: 'COMMITTED', generation: projection.map.generation,
              abiSaved: true, absMirrored: inspection.disk.abs === projection.abs, mapPublished: true,
              ...(acceptedSource ? { acceptedSource } : {}) }, requiresReload: false,
              ...(acceptedSource ? { acceptedSource } : {}),
              warnings: derived.warnings, derivedOutputs: derived.output,
              recoveryArchive: previous.recoveryArchive, evidence, abs: projection.abs, reused: true,
              inputAbiHash: previous.recoveryArchive.files.abi.hash };
          }
        } catch (error) { if ((error as any)?.code !== 'ABS_RECOVERY_ARCHIVE_MISSING') throw error; }
      }
      const readiness = await inspectAbsDraft(inspection, snapshot.document, runtime);
      const offer = await describeAbsRepair({ ...inspection, diagnostics: readiness }, snapshot.document, runtime.contracts, programDrift);
      guard();
      if (!offer || token !== offer.token) throw new AbsSyncError('ABS_REPAIR_STALE', 'Repair token no longer matches the inspected inputs and canvas. Inspect again.');
      const generation = crypto.randomUUID();
      const archive = await store.archiveRepair(generation, inspection.disk, inspection.committed!.pointerHash,
        absJson(snapshot.document), resolution?.token ?? token, guard, resolution, programDrift);
      guard();
      const generated = await this.withViewChecks(() => this.editor.prepareProjectCode(context.assertCurrent, lease));
      context.assertCurrent();
      snapshot = this.editor.captureProjectSnapshot(lease);
      if (generated && generated.revision !== snapshot.revision) throw new AbsSyncError('ABS_RUNTIME_CAPTURE_CHANGED', 'Code preparation changed before repair.');
      guard = this.atRevision(context.assertCurrent, lease, snapshot);
      const prepared = await this.project.prepareSave(snapshot.document, guard);
      runtime = captureAbsWorkspaceState(context.workspace, guard, context.definitions,
        () => { context.assertRuntime(); lease.assertCurrent(); });
      const compact = await this.compactDocument(snapshot.document, runtime.contracts, guard);
      const projection = await this.projection(compact, runtime.contracts, prepared.abiText, context.scope, guard, generation);
      const evidence = await generationEvidence(projection, prepared.abiText);
      await this.assertDisk(store, inspection.disk, guard);
      await store.stage({ projection, mode: 'import', abi: prepared.abiText,
        inputAbs: inspection.disk.abs ?? projection.abs, inputMap: inspection.disk.map, expected: inspection.disk,
        recoveryArchive: { key: archive.key, hash: archive.hash } }, inspection.committed!.pointerHash);
      let publication: AbsPublishResult;
      try {
        onCommit?.();
        publication = await store.commit(generation, guard, async (text, expectedHash, storage) => {
          guard();
          if (text !== prepared.abiText || !await storage.replace('project.abi', expectedHash, text)) {
            throw new AbsSyncError('ABS_ABI_COMMIT_CONFLICT', 'Project ABI changed during repair.');
          }
        });
      } catch (error) {
        // Repair never replaces the live canvas. The pending journal / current
        // generation still fences normal writes; do not add a permanent editor
        // quarantine that would also block inspection and recovery snapshots.
        throw new AbsSyncError('ABS_REPAIR_OUTCOME_UNKNOWN', `Repair commit acknowledgement is unknown: ${String(error)}`,
          undefined, [], { hint: 'Preserve the candidate and token. Inspect once; recover a pending journal, or retrieve the already committed repair with the same token. Do not assume rollback or delete recovery records.' });
      }
      const requiresReload = publication.abiSaved && publication.status !== 'COMMITTED';
      if (requiresReload) lease.quarantine('Repair ABI committed; finish the existing generation recovery before writing.');
      let derived = describeAbsDerivedOutputs(generated);
      if (publication.status === 'COMMITTED') {
        try {
          const publication = await this.project.publishPreparedSaveOutputs(context.path, prepared, generated, () => { guard(); }, { preserveSuperseded: true });
          derived = attachAbsDerivedPublication(derived, publication);
        }
        catch (error) { derived = describeAbsDerivedOutputs(generated, { error }); }
        this.editor.publishAbsContext(projection, guard().revision, context.assertCurrent);
        this.repairDerived.remember(resolution?.token ?? token, evidence.binding, derived);
      }
      return { publication, requiresReload, warnings: derived.warnings, derivedOutputs: derived.output, recoveryArchive: archive,
        ...(publication.acceptedSource ? { acceptedSource: publication.acceptedSource } : {}),
        inputAbiHash: inspection.disk.abi === null ? null : await hashAbsText(inspection.disk.abi),
        ...(publication.status === 'COMMITTED' ? { evidence, abs: projection.abs } : {}) };
  }

  async inspectViewConflict() {
    const result = await this.inspectGeneration();
    const offer = 'conflictResolution' in result ? result.conflictResolution : undefined;
    if (!offer) throw new AbsSyncError('ABS_VIEW_CONFLICT_UNAVAILABLE', 'No verified view conflict is available. Inspect project recovery without changing source files.');
    return offer;
  }

  /** Observation of one durable completed choice; never calls load, generate,
   * publish outputs or replays a resolution after a missing acknowledgement. */
  private async observeViewResolution(context: ReturnType<AbsWorkspaceSyncService['context']>, lease: BlocklyWorkspaceEditLease,
    store: AbsBaselineStore, expected?: { token: string; choice: AbsViewConflictChoice }) {
    const inspection = await inspectAbsGeneration(store, context.scope);
    if (!inspection.committed || inspection.pending || inspection.diagnostics.issues.length) return;
    const projection = inspection.committed.projection;
    let previous: Awaited<ReturnType<AbsBaselineStore['inspectRepair']>>;
    try { previous = await store.inspectRepair(projection.map.generation); }
    catch (error) { if ((error as any)?.code === 'ABS_RECOVERY_ARCHIVE_MISSING') return; throw error; }
    const resolution = previous.archive.resolution as AbsViewResolutionRecord | undefined;
    if (!resolution || !/^sha256:[a-f0-9]{64}$/.test(resolution.token) || resolution.token !== previous.archive.repairToken
      || !['keep_view', 'replace_view'].includes(resolution.choice)
      || resolution.inputAbiHash !== previous.recoveryArchive.files.abi.hash
      || expected && (resolution.token !== expected.token || resolution.choice !== expected.choice)) return;
    const snapshot = this.editor.captureProjectSnapshot(lease);
    const guard = () => {
      context.assertCurrent(); lease.assertCurrent();
      const current = this.editor.captureProjectSnapshot(lease);
      if (current.revision !== snapshot.revision || absJson(current.document) !== absJson(snapshot.document)) {
        throw new AbsSyncError('ABS_VIEW_RESOLUTION_OBSERVATION_STALE', 'The view changed while the completed choice was being observed. No new edit was acknowledged.');
      }
      return current;
    };
    if (inspection.disk.abi === null || await hashAbsText(absJson(JSON.parse(inspection.disk.abi))) !== projection.map.savedAbiHash
      || !await sameAbsSavedState(snapshot.document, projection.document, {
        normalize: value => this.editor.normalizeProjectAbi(value), resolve: ref => projectDataRuntime.resolve(ref), assertCurrent: guard,
      })) return;
    await this.assertDisk(store, inspection.disk, guard);
    if ((await store.inspectCommitted())?.pointerHash !== inspection.committed.pointerHash) return;
    const evidence = await generationEvidence(projection, inspection.disk.abi), derived = this.repairDerived.observe(resolution.token, evidence.binding);
    guard();
    return { publication: { status: 'COMMITTED' as const, generation: projection.map.generation, abiSaved: true, absMirrored: true, mapPublished: true },
      requiresReload: false, evidence, abs: projection.abs, recoveryArchive: previous.recoveryArchive,
      inputAbiHash: resolution.inputAbiHash, choice: resolution.choice, refreshed: resolution.choice === 'replace_view',
      resolution, projection, snapshot, guard, reused: true, derivedOutputs: derived.output, warnings: derived.warnings };
  }

  /** Shared by user save/exit and explicit Agent choices. No implicit candidate
   * application, mtime selection, lock deletion or receipt-only rebase. */
  resolveViewConflict(choice: AbsViewConflictChoice, token: string, observeOnly = false): Promise<AbsWorkspaceSyncOutcome & {
    choice: AbsViewConflictChoice; refreshed: boolean;
  }> {
    if (!['keep_view', 'replace_view'].includes(choice) || !/^sha256:[a-f0-9]{64}$/.test(token)) {
      return Promise.reject(new AbsSyncError('ABS_REQUEST_INVALID', 'Select keep_view or replace_view with the current conflict token.'));
    }
    return this.run(async (context, lease, store) => {
      const observed = await this.observeViewResolution(context, lease, store, { token, choice });
      if (observed) {
        const { snapshot, guard } = observed;
        const abi = await store.readDerivedAbi(observed.publication.generation);
        guard();
        if (abi === null) throw new AbsSyncError('ABS_ABI_DERIVATION_INVALID', 'Completed resolution has no verified saved recipe.');
        this.project.rememberLoadedProject(context.path, abi, snapshot.document, lease);
        this.withViewChecks(() => this.editor.publishAbsContext(observed.projection, snapshot.revision, () => { guard(); }));
        const { projection: _projection, resolution: _resolution, snapshot: _snapshot, guard: _guard, ...result } = observed;
        return result;
      }
      if (observeOnly) throw new AbsSyncError('ABS_VIEW_RESOLUTION_UNOBSERVED', 'This exact completed choice could not be verified. No resolution was replayed; keep the pending intent and inspect recovery.');
      let admitted = false;
      try {
      const inspection = await inspectAbsGeneration(store, context.scope);
      const before = this.editor.captureProjectSnapshot(lease);
      const beforeText = absJson(before.document);
      const guard = () => {
        context.assertCurrent(); lease.assertCurrent();
        const current = this.editor.captureProjectSnapshot(lease);
        if (current.revision !== before.revision || absJson(current.document) !== beforeText) {
          throw new AbsSyncError('ABS_VIEW_CONFLICT_STALE', 'The inspected view changed before resolution; no newer view may be replaced or acknowledged.');
        }
        return current;
      };
      const runtime = captureAbsWorkspaceState(context.workspace, guard, context.definitions, context.assertRuntime);
      const diagnostics = await inspectAbsDraft(inspection, before.document, runtime);
      const repair = await describeAbsRepair({ ...inspection, diagnostics }, before.document, runtime.contracts);
      const offer = inspection.committed && await describeAbsViewConflict({ project: context.path,
        scope: context.scope, disk: inspection.disk, pointerHash: inspection.committed.pointerHash,
        snapshot: before, contracts: runtime.contracts, repairToken: repair?.token });
      guard();
      if (!offer || token !== offer.token || !repair) throw new AbsSyncError('ABS_VIEW_CONFLICT_STALE', 'The files or view changed. Inspect once for a new conflict choice; no version was replaced.');
      if (choice === 'keep_view') {
        const outcome = await this.repairInContext(context, lease, store, repair.token,
          { token, choice, inputAbiHash: offer.inputAbiHash }, () => { admitted = true; }, guard);
        return { ...outcome, choice, refreshed: false };
      }

      const check = () => { context.assertCurrent(); lease.assertCurrent(); };
      const normalized = await normalizeProjectDataDocument({ projectPath: context.path,
        document: JSON.parse(inspection.disk.abi!), materialize: true }, projectDataRuntime.getStore(), guard);
      const desired = this.editor.normalizeProjectAbiForLoad(normalized.document);
      const desiredState = composeBlocklyPage(desired, desired.activePageId);
      // Verify native loading/generation in the existing disposable realm first.
      // The same exact readback check also applies to the active native load.
      if (typeof this.editor.captureNativeReplay === 'function') {
        const replay = this.editor.captureNativeReplay();
        const { evaluateNativeCandidate } = await import('../../../editors/blockly-editor/services/blockly-native-candidate');
        const verified = await evaluateNativeCandidate({ steps: replay.steps, graphics: replay.graphics, blocks: [],
          values: await captureAbsNativeValues(desiredState, guard), verify: { state: desiredState, contracts: { fields: {} } } },
          { assertCurrent: () => { guard(); replay.assertCurrent(); } });
        assertAbsReadback(desiredState, normalizeAbsSerializedWorkspace(verified.state));
      }
      guard();
      const generation = crypto.randomUUID();
      // The capability spans an intentional native replacement. Before it, bind
      // the inspected view; afterwards bind the verified new view. A permanent
      // old-view guard would reject every legitimate refresh on the next IO.
      let storageGuard: () => void = () => { guard(); };
      const target = new AbsBaselineStore(await openAbsHostStorage(context.path, () => { storageGuard(); }),
        { projectKey: context.path, pageId: desired.activePageId });
      const archive = await target.archiveRepair(generation, inspection.disk, inspection.committed!.pointerHash,
        absJson(before.document), token, guard, { token, choice, inputAbiHash: offer.inputAbiHash });
      let mutated = false, commitStarted = false;
      let sealed: { projection: AbsProjection; abi: string; guard: () => unknown } | undefined;
      try {
        await this.assertDisk(store, inspection.disk, guard);
        mutated = true;
        storageGuard = check;
        await this.withViewChecks(() => this.editor.loadProjectDocumentSettled(desired, lease, check));
        check();
        const loaded = this.editor.captureProjectSnapshot(lease);
        assertProjectLoadPreserved(desired, loaded.document, state => this.editor.getWorkspaceLoadReadbackView(state));
        const generated = await this.editor.prepareProjectCode(check, lease);
        const applied = this.editor.captureProjectSnapshot(lease);
        assertProjectLoadPreserved(desired, applied.document, state => this.editor.getWorkspaceLoadReadbackView(state));
        if (generated && generated.revision !== applied.revision) throw new AbsSyncError('ABS_RUNTIME_CAPTURE_CHANGED', 'Source refresh changed during code preparation.');
        const assertApplied = this.atRevision(check, lease, applied);
        storageGuard = () => { assertApplied(); };
        const captured = captureAbsWorkspaceState(context.workspace, assertApplied, context.definitions, context.assertRuntime);
        const prepared = await this.project.prepareSave(applied.document, assertApplied);
        const compact = await this.compactDocument(applied.document, captured.contracts, assertApplied);
        const scope = { projectKey: context.path, pageId: applied.document.activePageId };
        const projection = await this.projection(compact, captured.contracts, prepared.abiText, scope, assertApplied, generation);
        await this.assertDisk(target, inspection.disk, assertApplied);
        await target.stage({ projection, mode: 'import', abi: prepared.abiText, inputAbs: inspection.disk.abs,
          inputMap: inspection.disk.map, expected: inspection.disk,
          recoveryArchive: { key: archive.key, hash: archive.hash } }, inspection.committed!.pointerHash);
        sealed = { projection, abi: prepared.abiText, guard: assertApplied };
        commitStarted = true; admitted = true;
        const publication = await target.commit(generation, assertApplied, async (text, hash, storage) => {
          assertApplied();
          if (!await storage.replace('project.abi', hash, text)) throw new AbsSyncError('ABS_ABI_COMMIT_CONFLICT', 'Saved source changed during refresh.');
        });
        if (publication.status !== 'COMMITTED') {
          if (publication.abiSaved) lease.quarantine('Source refresh committed ABI but needs journal completion.');
          else {
            await this.withViewChecks(() => this.editor.loadProjectDocumentSettled(before.document, lease, check));
            check(); assertProjectLoadPreserved(before.document, this.editor.captureProjectSnapshot(lease).document);
          }
          return { publication, requiresReload: publication.abiSaved, warnings: [], choice, refreshed: false, recoveryArchive: archive };
        }
        let derived = describeAbsDerivedOutputs(generated);
        try {
          const publication = await this.project.publishPreparedSaveOutputs(context.path, prepared, generated, () => { assertApplied(); }, { preserveSuperseded: true });
          derived = attachAbsDerivedPublication(derived, publication);
        }
        catch (error) { derived = describeAbsDerivedOutputs(generated, { error }); }
        this.withViewChecks(() => this.editor.publishAbsContext(projection, assertApplied().revision, check));
        const evidence = await generationEvidence(projection, prepared.abiText);
        this.repairDerived.remember(token, evidence.binding, derived);
        return { publication, requiresReload: false, warnings: derived.warnings, derivedOutputs: derived.output,
          evidence, abs: projection.abs,
          recoveryArchive: archive, inputAbiHash: offer.inputAbiHash, choice, refreshed: true };
      } catch (error) {
        if (mutated && context.isCurrent()) {
          if (commitStarted) {
            let verifiedCommitted = false;
            try {
              const current = await target.inspectCommitted(), disk = await target.captureDisk(); sealed?.guard();
              verifiedCommitted = !!sealed && current?.projection.map.generation === generation
                && disk.abi === sealed.abi && disk.abs === sealed.projection.abs && disk.map === absMapJson(sealed.projection.map);
            } catch { /* Unknown stays fenced, not a reason to replay the choice. */ }
            if (!verifiedCommitted) lease.quarantine('Source refresh acknowledgement is uncertain; inspect the existing journal, never replay this choice.');
          }
          else {
            try {
              await this.withViewChecks(() => this.editor.loadProjectDocumentSettled(before.document, lease, check));
              check(); assertProjectLoadPreserved(before.document, this.editor.captureProjectSnapshot(lease).document);
            } catch (rollbackError) {
              lease.quarantine(`Source refresh rollback could not be verified: ${String(rollbackError)}`);
              throw new AbsSyncError('ABS_ROLLBACK_FAILED', `Source refresh failed and preserved recovery requires inspection: ${String(error)}`);
            }
            throw new AbsApplicationFailure(error, 'ROLLED_BACK');
          }
        }
        throw error;
      } finally {
        if (context.isCurrent()) { this.editor.markWorkspaceCodeDirty(); this.editor.requestWorkspaceVisualRefresh(); }
      }
      } catch (error) {
        if (!admitted && !(error instanceof AbsApplicationFailure) && (error as any)?.code !== 'ABS_ROLLBACK_FAILED') {
          throw new AbsApplicationFailure(error, 'NOT_STARTED');
        }
        throw error;
      }
    }, true, choice === 'replace_view');
  }

  async readRepair(generation: string) {
    const context = this.context(), store = await this.store(context);
    const result = await store.readRepair(generation); context.assertCurrent(); return result;
  }

  async recoverGeneration(generation?: string, token?: string): Promise<AbsPublishResult | null> {
    const context = this.context();
    const store = await this.store(context);
    const result = await store.recover(context.assertCurrent, { generation, token }); context.assertCurrent();
    if (token && generation && result?.status === 'COMMITTED' && result.generation === generation) {
      this.journalReopen.remember(generation, token);
    }
    return result;
  }

  private async captureJournalReopen(context = this.context()): Promise<AbsJournalReopenObservation> {
    const snapshot = this.editor.captureRecoverySnapshot(), store = await this.store(context);
    const assertCurrent = () => {
      context.assertCurrent();
      if (this.editor.captureRecoverySnapshot().documentText !== snapshot.documentText) {
        throw new AbsSyncError('ABS_JOURNAL_REOPEN_STALE', 'The full canvas changed during journal recovery inspection.');
      }
    };
    const inspection = await inspectAbsGeneration(store, context.scope);
    if (!inspection.committed || inspection.pending || inspection.diagnostics.issues.length
      || !inspection.disk.abi || !this.journalReopen.matches(inspection.committed.projection.map.generation)) {
      throw new AbsSyncError('ABS_JOURNAL_REOPEN_UNAVAILABLE', 'Only the just-recovered committed journal with intact project mirrors can be reopened.');
    }
    const libraries = await window['libraryDependencies']?.status(context.path);
    if (!libraries || libraries.dirty || libraries.busy) {
      throw new AbsSyncError('ABS_JOURNAL_REOPEN_BUSY', 'Finish or recover pending dependency changes before reopening this journal.');
    }
    const saved = await materializeGenericProjectDataValues(JSON.parse(inspection.disk.abi), {
      resolve: async <TValue>(ref: AilyDataRef) => { const value = await projectDataRuntime.resolve<TValue>(ref); assertCurrent(); return value; },
    });
    const memory = this.editor.normalizeProjectAbi(this.editor.getProjectAbiForSave(snapshot.document));
    if (!sameAbsProgram(memory, this.editor.normalizeProjectAbi(saved))) {
      throw new AbsSyncError('ABS_JOURNAL_REOPEN_CANVAS_DIVERGED', 'The complete canvas differs from the recovered saved ABI. Both versions remain preserved; reopening would lose unsaved state and is not authorized.');
    }
    await this.assertDisk(store, inspection.disk, assertCurrent);
    if ((await store.inspectCommitted())?.pointerHash !== inspection.committed.pointerHash || await store.inspectPending()) {
      throw new AbsSyncError('ABS_JOURNAL_REOPEN_STALE', 'Recovered generation changed while inspecting reopen.');
    }
    assertCurrent();
    const canvasHash = await hashAbsText(snapshot.documentText); assertCurrent();
    return { generation: inspection.committed.projection.map.generation, scope: context.scope,
      pointerHash: inspection.committed.pointerHash, hashes: inspection.diagnostics.hashes,
      canvasHash, revision: snapshot.revision, runtimeRevision: context.runtimeRevision };
  }

  /** The descriptor never crosses IPC. Hold its native input fence until activation finishes. */
  async beginJournalReopen(generation: string, token: string) {
    const context = this.context();
    const release = fenceBlocklyWorkspaceInput(context.workspace.getParentSvg?.()?.parentElement ?? undefined);
    try {
      const observation = await this.captureJournalReopen(context);
      this.journalReopen.consume(generation, token, observation);
      const snapshot = this.editor.captureRecoverySnapshot();
      const assertCurrent = () => {
        context.assertCurrent();
        if (this.editor.captureRecoverySnapshot().documentText !== snapshot.documentText) {
          throw new AbsSyncError('ABS_JOURNAL_REOPEN_STALE', 'Canvas changed before recovery activation; the candidate remains unapplied.');
        }
      };
      return { path: context.path, generation, token, observation, assertCurrent, release };
    } catch (error) { release(); throw error; }
  }

  async verifyJournalReopen(input: Awaited<ReturnType<AbsWorkspaceSyncService['beginJournalReopen']>>) {
    const context = this.context(), store = await this.store(context);
    if (absJson(context.scope) !== absJson(input.observation.scope)) throw new AbsSyncError('ABS_JOURNAL_REOPEN_UNKNOWN', 'Recovery activation belongs to another project/page.');
    const inspection = await inspectAbsGeneration(store, context.scope);
    if (!inspection.committed || inspection.pending || inspection.diagnostics.issues.length
      || inspection.committed.pointerHash !== input.observation.pointerHash
      || absJson(inspection.diagnostics.hashes) !== absJson(input.observation.hashes)) {
      throw new AbsSyncError('ABS_JOURNAL_REOPEN_UNKNOWN', 'Project mirrors changed during activation; inspect before another write.');
    }
    // A newly activated workspace must also preserve every page and hidden flag.
    const snapshot = this.editor.captureRecoverySnapshot();
    const saved = await materializeGenericProjectDataValues(JSON.parse(inspection.disk.abi!), {
      resolve: async <TValue>(ref: AilyDataRef) => { const value = await projectDataRuntime.resolve<TValue>(ref); context.assertCurrent(); return value; },
    });
    if (this.editor.isWorkspaceEditBlocked() || !sameAbsProgram(
      this.editor.normalizeProjectAbi(this.editor.getProjectAbiForSave(snapshot.document)), this.editor.normalizeProjectAbi(saved))) {
      throw new AbsSyncError('ABS_JOURNAL_REOPEN_UNKNOWN', 'The activated canvas does not prove the recovered complete saved program.');
    }
    const evidence = await generationEvidence(inspection.committed.projection, inspection.disk.abi);
    await this.assertDisk(store, inspection.disk, context.assertCurrent);
    context.assertCurrent();
    if ((await store.inspectCommitted())?.pointerHash !== inspection.committed.pointerHash || await store.inspectPending()) {
      throw new AbsSyncError('ABS_JOURNAL_REOPEN_UNKNOWN', 'New canvas or generation changed before activation verification completed.');
    }
    context.assertCurrent();
    if (this.editor.captureRecoverySnapshot().documentText !== snapshot.documentText) {
      throw new AbsSyncError('ABS_JOURNAL_REOPEN_UNKNOWN', 'New canvas changed during activation verification.');
    }
    const result = { evidence, abs: inspection.committed.projection.abs,
      publication: { status: 'COMMITTED' as const, generation: input.generation,
        abiSaved: true, absMirrored: true, mapPublished: true }, requiresReload: false as const };
    this.completedJournalReopen = { generation: input.generation, token: input.token, context,
      documentText: snapshot.documentText, pointerHash: inspection.committed.pointerHash,
      hashes: inspection.diagnostics.hashes, result };
    return result;
  }

  /** A lost reply can observe one exact completed activation, never invoke it twice. */
  async observeJournalReopen(generation: string, token: string) {
    const completed = this.completedJournalReopen;
    if (!completed || completed.generation !== generation || completed.token !== token) return undefined;
    try {
      const context = this.context(); completed.context.assertCurrent(); context.assertCurrent();
      const store = await this.store(context, false), inspection = await inspectAbsGeneration(store, context.scope);
      const libraries = await window['libraryDependencies']?.status(context.path);
      if (!libraries || libraries.dirty || libraries.busy || inspection.pending || inspection.diagnostics.issues.length
        || inspection.committed?.pointerHash !== completed.pointerHash
        || absJson(inspection.diagnostics.hashes) !== absJson(completed.hashes)
        || this.editor.isWorkspaceEditBlocked() || this.editor.captureRecoverySnapshot().documentText !== completed.documentText) {
        this.completedJournalReopen = undefined; return undefined;
      }
      completed.context.assertCurrent(); context.assertCurrent();
      return { ...completed.result, reused: true as const };
    } catch { this.completedJournalReopen = undefined; return undefined; }
  }

  async abandonGeneration(generation: string, token?: string): Promise<void> {
    const context = this.context();
    const store = await this.store(context);
    await store.abandon(generation, token); context.assertCurrent();
    if (token) {
      const committed = await store.inspectCommitted(); context.assertCurrent();
      if (committed) this.journalReopen.remember(committed.projection.map.generation, token);
    }
  }

  beginHistoryNavigation(): Promise<{ token: string }> {
    return Promise.reject(new AbsSyncError('ABS_HISTORY_PROTOCOL_UPGRADE_REQUIRED',
      'History must submit its retained snapshot to the document publisher; external program-file writes are not admitted.'));
  }

  sealHistoryNavigation(_token: string): Promise<void> {
    return Promise.reject(new AbsSyncError('ABS_HISTORY_PROTOCOL_UPGRADE_REQUIRED', 'An external file write cannot be sealed as a source publication.'));
  }

  releaseHistoryNavigation(_token: string): void { /* No cross-request writer lease exists in this protocol. */ }

  private run<T>(operation: (context: ReturnType<AbsWorkspaceSyncService['context']>, lease: BlocklyWorkspaceEditLease, store: AbsBaselineStore, computation?: AbsBackgroundComputation) => Promise<T>, flush = true, allowPageChange = false, repairLocation = true, background = false, check?: AbsCheckRun, detachedCheck = false): Promise<T> {
    const context = this.context(allowPageChange); // Before queueing, not when an old task eventually starts.
    return this.editor.runProjectOperation(async () => {
      context.assertCurrent();
      check?.assertActive();
      const lease = background || detachedCheck ? this.editor.acquireWorkspaceEditLease({ background: true }) : this.editor.acquireWorkspaceEditLease();
      let releaseLayout = () => undefined;
      let computation: AbsBackgroundComputation | undefined;
      try {
        const nativeStorage = await openAbsHostStorage(context.path, context.assertCurrent);
        context.assertCurrent(); lease.assertCurrent();
        // Native checks prepare an isolated workspace. Leave the user's
        // canvas interactive and let the revision guard reject changed input.
        if (detachedCheck) lease.allowUserEdits?.();
        else releaseLayout = fenceBlocklyWorkspaceBumps(context.workspace);
        if (background) {
          const allow = lease.allowUserEdits;
          lease.allowUserEdits = () => { allow?.(); releaseLayout(); };
        }
        check?.assertActive();
        if (flush) await projectDataRuntime.flushPending();
        check?.assertActive();
        context.assertCurrent(); lease.assertCurrent();
        let store: AbsBaselineStore;
        if (background && nativeStorage.nativeProjectVersion !== 1) {
          const port = nativeStorage;
          computation = new AbsBackgroundComputation(port, context.scope, () => { context.assertCurrent(); lease.assertCurrent(); });
          if (repairLocation && port.nativeProjectVersion !== 1) await computation.recoverLocation();
          store = computation.store(new AbsBaselineStore(port, context.scope));
        } else store = await this.store(context, repairLocation, nativeStorage);
        return await operation(context, lease, store, computation);
      } finally { computation?.dispose(); try { releaseLayout(); } finally { lease.release(); } }
    });
  }

  private context(allowPageChange = false) {
    const path = this.project.currentProjectPath, pageId = this.editor.getActivePageId(), workspace = this.editor.workspace;
    const definitions = this.editor.captureDeclarativeBlockDefinitions();
    const generator = getActiveProjectGenerator(), runtimeRevision = getActiveProjectGeneratorRevision();
    const session = projectDataRuntime.getSessionToken();
    const isCurrent = () => !!path && !!workspace && path === this.project.currentProjectPath
      && (allowPageChange || pageId === this.editor.getActivePageId()) && workspace === this.editor.workspace
      && generator === getActiveProjectGenerator() && runtimeRevision === getActiveProjectGeneratorRevision()
      && session === projectDataRuntime.getSessionToken();
    // Native field/procedure loops are synchronous, over a captured runtime.
    // Check the live editor identity on every iteration. Opening/statting the
    // project directory is reserved for both boundaries and every I/O guard.
    const assertRuntime = () => {
      if (!isCurrent()) throw new AbsSyncError('ABS_CONTEXT_STALE', 'ABS operation belongs to a stale project/page/runtime.');
      definitions.assertCurrent();
    };
    const assertCurrent = () => {
      assertRuntime();
      this.project.assertProjectDirectory?.(path);
    };
    assertCurrent();
    return { path, workspace, definitions, runtimeRevision, session, scope: { projectKey: path, pageId }, isCurrent, assertRuntime, assertCurrent };
  }

  private assertRuntimeShape(definitions: ReturnType<AbsWorkspaceSyncService['context']>['definitions'],
    ...args: Parameters<typeof assertAbsRuntimeShapeSupported>) {
    const inspect = () => assertAbsRuntimeShapeSupported(...args);
    // Shape inspection only reads the captured declarations. Validate all used
    // registrations before/after the synchronous traversal, not once per block.
    if (definitions.withSynchronousRead) definitions.withSynchronousRead(inspect);
    else inspect();
  }

  private async store(context: ReturnType<AbsWorkspaceSyncService['context']>, repairLocation = true, supplied?: import('./abs-baseline-store').AbsSyncStoragePort) {
    const port = supplied ?? await openAbsHostStorage(context.path, context.assertCurrent);
    // Re-read exact bytes on every access, but validate a given immutable
    // generation only once within this operation, including working candidates.
    const store = new AbsBaselineStore(port, context.scope, true);
    if (repairLocation && port.nativeProjectVersion !== 1) await this.withoutViewChecks(() => recoverAbsLocationMetadata(port, context.scope, context.assertCurrent, store));
    context.assertCurrent(); return store;
  }

  async restoreProgramMap(observation: unknown) {
    const context = this.context();
    const port = await openAbsHostStorage(context.path, context.assertCurrent);
    return restoreObservedProgramMap(port, context.path, observation, context.assertCurrent);
  }

  private atRevision(assertContext: () => void, lease: BlocklyWorkspaceEditLease,
    snapshot: { revision: number; document: BlocklyProjectDocument }) {
    return createAbsProjectSnapshotGuard(snapshot, () => this.editor.captureProjectSnapshot(lease),
      () => { assertContext(); lease.assertCurrent(); });
  }

  private async compactDocument(document: BlocklyProjectDocument, contracts: AbsProjectionContracts, assertCurrent: () => void) {
    const result = await prepareAbsProjectData(document, assertCurrent);
    assertAbsResourceContracts(composeBlocklyPage(document, document.activePageId),
      composeBlocklyPage(result.document, document.activePageId), contracts);
    assertCurrent(); return result.document;
  }

  private importWorker(size: number, scope: AbsProjection['map']['scope'], assertCurrent: () => void) {
    return size >= 1000 && typeof Worker !== 'undefined' ? new AbsBackgroundComputation(null, scope, assertCurrent) : undefined;
  }

  private async projection(document: BlocklyProjectDocument, contracts: AbsProjectionContracts, abi: string | null,
    scope: AbsProjection['map']['scope'], assertCurrent: () => void, generation: string = crypto.randomUUID(), computation?: AbsBackgroundComputation) {
    const worker = computation ?? this.importWorker(Object.keys(contracts.fields).length, scope, () => {});
    try {
      const create = worker ? worker.projection.bind(worker) : createAbsProjection;
      const projection = await create(composeBlocklyPage(document, scope.pageId), { document, contracts,
        generation, baselineRef: absBaselineKey(generation), scope,
        savedAbiHash: abi === null ? null : await hashAbsText(absJson(JSON.parse(abi))) });
      assertCurrent(); return projection;
    } finally { if (!computation) worker?.dispose(); }
  }

  private assertMirrors(baseline: AbsProjection, disk: AbsDiskSnapshot, exporting: boolean) {
    if (disk.map !== absMapJson(baseline.map)) throw new AbsSyncError('ABS_MAP_INVALID', 'Public map differs from the authoritative committed baseline.');
    if (exporting && disk.abs !== baseline.abs) throw new AbsSyncError('ABS_SOURCE_CONFLICT', 'ABS contains an unapplied edit; export will not overwrite it.');
  }

  private async assertDisk(store: AbsBaselineStore, expected: AbsDiskSnapshot, assertCurrent: () => void, native = false) {
    const actual = native ? await store.captureNativeDisk() : await store.captureDisk(); assertCurrent();
    if (absJson(actual) !== absJson(expected)) throw new AbsSyncError('ABS_DISK_CONFLICT', 'Project files changed during candidate preparation.');
  }
}
