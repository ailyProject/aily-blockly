import { AbsCheckRun, type AbsCheckExecution } from './abs-check-run';
import { AbsPrecheckFailure } from './abs-precheck';
import { AbsComposeFailure } from './abs-compose';
import { Injectable } from '@angular/core';
import { AbsWorkspaceSyncService } from './abs-workspace-sync.service';
import { assertGenerationCandidate, assertGenerationRequest, readGenerationApplyValidation, readMergedAuthorSources } from './abs-generation-protocol';
import { AbsSyncError } from './abs-state';
import { absJson } from './abs-identity-map';
import { serializeAbsFailure } from './abs-diagnostics';
import { AbsApplicationFailure } from './abs-application-failure';
import { assertAbsChangeBinding, captureAbsChanges } from './abs-change-evidence';
import { AbsCandidateJournal, assertCandidateArchiveRequest } from './abs-candidate-journal';
import { openAbsHostStorage } from './abs-host-storage';
import { rejectAbsLiveRequest } from './abs-live-protocol';
import type { MediaImportTarget } from '../project-media-target';

/** Wire adaptation only. Preparation, leases, publication and recovery belong to the coordinator. */
@Injectable({ providedIn: 'root' })
export class AbsGenerationToolsService {
  constructor(private readonly sync: AbsWorkspaceSyncService) {}

  capabilities(input: Record<string, any>) {
    return Object.hasOwn(input, 'blockId') ? this.sync.describeBlockInstance(input) : this.sync.describeCapabilities(input);
  }
  configuredCapabilities(input: Record<string, unknown>, signal?: AbortSignal) { return this.sync.describeConfiguredCapabilities(input, signal); }
  captureMediaImportTarget(target: MediaImportTarget) { return this.sync.captureMediaImportTarget(target); }
  observeApplication(requestId: string) { return this.sync.observeApplication(requestId); }
  async workspaceMigration(operation: 'prepare' | 'select', input: Record<string, any>) {
    try {
      if (operation === 'prepare') {
        if (input['version'] !== 1 || input['action'] !== 'prepare_workspace_migration'
          || Object.keys(input).some(key => !['version', 'action'].includes(key)))
          throw new AbsSyncError('ABS_REQUEST_INVALID', 'Migration preparation requires version 1 and its runtime action.');
        return await this.sync.prepareWorkspaceModeMigration();
      }
      return await this.sync.migrateWorkspaceMode(input);
    } catch (error) {
      const failure = serializeAbsFailure(error);
      return { ok: false, operation: operation === 'prepare' ? 'abs_protocol' : 'abs_workspace_migrate', ...failure,
        ...(failure.code === 'ABS_BLOCK_IDENTITY_INVALID' ? { nextAction: {
          tool: 'project_recover', input: { action: 'inspect_block_identities' },
        } } : {}) };
    }
  }

  async blockIdentityRecovery(path: string, input: Record<string, unknown>) {
    const scope = { operation: 'block_identity_recovery', project: path };
    const action = input['action'], token = input['token'];
    if (!(action === 'inspect' && Object.keys(input).length === 1
      || action === 'repair' && Object.keys(input).length === 2 && typeof token === 'string' && /^[a-f0-9]{64}$/.test(token))) {
      return { ...scope, ok: false, code: 'ABS_REQUEST_INVALID', message: '积木 ID 修复需要本次检查返回的确认凭据。' };
    }
    try { return await this.sync.recoverBlockIdentities(path, action, typeof token === 'string' ? token : undefined); }
    catch (error) { return { ...scope, ok: false, ...serializeAbsFailure(error) }; }
  }

  async candidateBackup(project: string, input: Record<string, any>, assertCurrent: () => void) {
    try {
      assertGenerationRequest(input); assertCandidateArchiveRequest(input); assertCurrent();
      const journal = new AbsCandidateJournal(await openAbsHostStorage(project, assertCurrent), project, assertCurrent);
      const result = await journal.read(input['recordHash']);
      return { ok: true, operation: 'abs_recovery', project, candidateApplied: false, ...result,
        receipt: { version: 2, requestId: input['requestId'], action: input['action'], candidateApplied: false } };
    } catch (error) { return { ok: false, operation: 'abs_recovery', project, candidateApplied: false, ...serializeAbsFailure(error) }; }
  }

  assertNativeRecoveryCurrent(input: Record<string, any>) {
    this.sync.assertNativeRecoveryCurrent(input['token'], input['requestId']);
  }

  assertNativeRecoveryRequest(input: Record<string, any>) {
    this.sync.assertNativeRecoveryRequest(input['token'], input['requestId']);
  }

  async blockState(input: Record<string, unknown>, markWriter?: () => void) {
    try { return { ...await (markWriter ? this.sync.setBlockState(input, markWriter) : this.sync.setBlockState(input)), operation: 'blocks_set_state' }; }
    catch (error) {
      return { ok: false, operation: 'blocks_set_state', ...serializeAbsFailure(error),
        ...(error instanceof AbsApplicationFailure ? { publication: { status: 'NOT_COMMITTED' },
          application: { status: error.applicationStatus } } : {}),
        ...((error as any)?.publication ? { publication: (error as any).publication } : {}),
        ...((error as any)?.application ? { application: (error as any).application } : {}),
        ...((error as any)?.projectSaved !== undefined ? { projectSaved: (error as any).projectSaved,
          generatedCodePublished: (error as any).generatedCodePublished === true, partial: (error as any).partial === true } : {}) };
    }
  }

  async observeBlockState(path: string | undefined, input: Record<string, unknown>, viewRevision?: () => number) {
    const operation = 'abs_recovery';
    try {
      assertGenerationRequest(input);
      const pid = input['originalTargetPid'];
      if (input['action'] !== 'observe_state' || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1
        || Object.keys(input).some(key => !['version', 'requestId', 'action', 'state', 'originalTargetPid'].includes(key))) {
        throw new AbsSyncError('ABS_REQUEST_INVALID', 'State observation requires the exact original request and executor.');
      }
      return { receipt: { version: 2, requestId: input['requestId'], action: 'observe_state' },
        ...await this.sync.observeBlockState(input['state'], pid, path, viewRevision) };
    } catch (error) {
      return { ok: false, operation, project: path, candidateApplied: false, ...serializeAbsFailure(error) };
    }
  }

  authoring(operation: 'abs_compose' | 'abs_precheck', input: Record<string, any>) {
    try { return this.sync.authoring(operation, input); }
    catch (error) {
      return { ok: false, operation, ...serializeAbsFailure(error),
        ...(error instanceof AbsComposeFailure ? { composeDiagnostics: error.composeDiagnostics } : {}) };
    }
  }

  async execute(operation: string, input: Record<string, any>, source?: string, onProgress?: (blocks: number, batches: number) => void,
    activateRecovery?: (path: string, assertCurrent: () => void) => Promise<{ project: string; activated: boolean }>, requestedProject?: string,
    execution?: AbsCheckExecution & { archive?: { assertCurrent: () => void; prepareRuntime?: () => Promise<void> }; markApplyWriter?: () => void;
      changeEvidence?: unknown }) {
    if (operation === 'abs_recovery' && input['action'] === 'observe_state') return this.observeBlockState(requestedProject, input);
    const rejected = rejectAbsLiveRequest(operation, input);
    if (rejected) return rejected;
    let applyStarted = false;
    const check = operation === 'abs_validate' || operation === 'abs_recovery'
      && ['candidate_capture', 'candidate_legacy_capture'].includes(input['action']) ? new AbsCheckRun(execution) : undefined;
    try {
      const { abs, absPath, ...wire } = input;
      let params: Record<string, any> = JSON.parse(absJson(wire));
      assertGenerationRequest(params);
      if (operation === 'abs_recovery') {
        const reply = { operation, receipt: { version: 2, requestId: params.requestId, action: params['action'] } };
        const historySourceEncoding = 'abs-tail-v1';
        if (check) await check.stage('queue');
        if (params['action'] === 'candidate_capture') return { ...reply, ok: true, candidateApplied: false, historySourceEncoding,
          capture: await this.sync.captureWorkingCandidate(readMergedAuthorSources(params['mergedAuthorSources']), params['view'] === 'canvas',
            params['reviewVersion'] === true ? 'review' : params['replacementVersion'] === true, check) };
        if (params['action'] === 'candidate_legacy_capture') return { ...reply, ok: true, candidateApplied: false, historySourceEncoding,
          capture: await this.sync.captureLegacyCandidate(params['legacy'], check) };
        if (params['originalTargetPid'] !== undefined
          && (!Number.isSafeInteger(params['originalTargetPid']) || params['originalTargetPid'] < 1)) {
          throw new AbsSyncError('ABS_REQUEST_INVALID', 'Original executor PID must identify a positive process.');
        }
        if (params['action'] === 'history_inspect') {
          return { ...reply, ...await this.sync.inspectHistoryProgram(params['checkWorking'] === true,
            params['verifyNativeCanvas'] === true, params['nativeProjectVersion'] === 1) };
        }
        if (params['action'] === 'restore_program_map') return { ...reply, ...await this.sync.restoreProgramMap(params['observation']) };
        if (params['action'] === 'reconcile_program') {
          const result = await this.sync.reconcileProgramDrift(params['observation']);
          return { ...reply, ...result, project: result.evidence?.binding.scope.projectKey ?? requestedProject,
            ok: result.publication.status === 'COMMITTED' && result.requiresReload === false && !!result.evidence,
            authority: 'workspace', candidateApplied: false,
            receipt: { ...reply.receipt, authority: 'workspace', output: result.evidence,
              recoveryArchive: result.recoveryArchive, candidateApplied: false } };
        }
        if (params['action'] === 'history_publish') return { ...reply, ...await this.sync.publishHistoryProgram(params) };
        if (params['action'] === 'history_observe') return { ...reply,
          ...await this.sync.observeHistoryProgram(params, params['originalTargetPid'], requestedProject) };
        if (params['action'] === 'history_begin') return { ...reply, ok: true, ...await this.sync.beginHistoryNavigation() };
        if (['history_seal', 'history_release'].includes(params['action']) && typeof params['token'] === 'string') {
          if (params['action'] === 'history_seal') await this.sync.sealHistoryNavigation(params['token']);
          else this.sync.releaseHistoryNavigation(params['token']);
          return { ...reply, ok: true };
        }
        if (params['action'] === 'inspect') {
          const runtimeRecovery = await this.sync.inspectLibraryRuntimeRecovery?.();
          if (runtimeRecovery && !runtimeRecovery.ready) return { ...reply, ok: true, project: runtimeRecovery.project, pending: null,
            diagnostics: { runtimeRecovery }, requiresReload: false };
          return { ...reply, ok: true, ...await this.sync.inspectGeneration(), requiresReload: false };
        }
        if (params['action'] === 'recover_runtime' && typeof params['token'] === 'string'
          && /^sha256:[a-f0-9]{64}$/.test(params['token'])
          && (params['observe'] === undefined || typeof params['observe'] === 'boolean')
          && params['authority'] === undefined && params['generation'] === undefined) {
          const result = await this.sync.recoverLibraryRuntime(params['token'], params.requestId, params['observe'] === true);
          const receipt = { ...reply.receipt, token: params['token'], candidateApplied: false,
            ...(params['observe'] === true ? { observe: true } : {}) };
          if (result.status === 'completed' && result.value) return {
            ...reply, ok: true, project: result.value.project, recoveryState: result.status, requiresReload: false,
            runtimeRecovery: result.value, receipt, runtimeRecoveredNow: result.freshCompletion === true,
          };
          return { ...reply, ok: false, project: result.value?.project ?? requestedProject,
            recoveryState: result.status, requiresReload: false, receipt,
            ...(result.value ? { runtimeRecovery: result.value } : {}),
            ...(result.failure ?? result.value?.failure ?? { code: result.status === 'running' ? 'PROJECT_RUNTIME_RECOVERY_PENDING' : 'PROJECT_RUNTIME_RECOVERY_STALE',
              message: 'Observe the exact original runtime recovery; no ABS candidate was applied.' }),
          };
        }
        if (params['action'] === 'prepare_native' && typeof params['token'] === 'string'
          && /^sha256:[a-f0-9]{64}$/.test(params['token'])
          && (params['observe'] === undefined || typeof params['observe'] === 'boolean')
          && params['authority'] === undefined && params['generation'] === undefined) {
          const result = await this.sync.prepareNativeCandidate(params['token'], params.requestId, params['observe'] === true);
          const receipt = { ...reply.receipt, token: params['token'], candidateApplied: false,
            ...(params['observe'] === true ? { observe: true } : {}) };
          if (result.status === 'completed' && result.value) {
            return { ...reply, ok: true, recoveryState: result.status, requiresReload: false,
              project: result.value.base.scope.projectKey,
              receipt: { ...receipt, prepared: { ...result.value, validation: { ok: true, scope: 'prepared-generation' } } } };
          }
          const nativeFailure = await this.sync.describeNativeCandidateFailure();
          return { ...reply, ok: false, recoveryState: result.status, requiresReload: false, receipt,
            ...(result.failure ?? { code: result.status === 'running' ? 'ABS_NATIVE_RECOVERY_PENDING' : 'ABS_NATIVE_RECOVERY_STALE',
              message: 'Observe this exact recovery request; no candidate was applied.' }),
            ...(nativeFailure ? { nativeCandidateFailure: nativeFailure } : {}) };
        }
        if (params['action'] === 'resolve' && ['keep_view', 'replace_view'].includes(params['choice'])
          && typeof params['token'] === 'string' && /^sha256:[a-f0-9]{64}$/.test(params['token'])
          && (params['observe'] === undefined || typeof params['observe'] === 'boolean')
          && params['authority'] === undefined && params['generation'] === undefined) {
          const result = await this.sync.resolveViewConflict(params['choice'], params['token'], params['observe'] === true);
          const ok = result.publication.status === 'COMMITTED' && !result.requiresReload && !!result.evidence && !!result.recoveryArchive;
          return { ...reply, ...result, ok, project: result.evidence?.binding.scope.projectKey ?? requestedProject,
            receipt: { ...reply.receipt, token: params['token'], choice: params['choice'],
              ...(params['observe'] === true ? { observe: true } : {}),
              source: { kind: params['choice'] === 'keep_view' ? 'workspace' : 'saved-abi', abiHash: result.inputAbiHash },
              inputAbiHash: result.inputAbiHash, output: result.evidence, recoveryArchive: result.recoveryArchive,
              candidateApplied: false } };
        }
        if (params['action'] === 'read_repair' && typeof params['generation'] === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(params['generation'])) {
          return { ...reply, ok: true, ...await this.sync.readRepair(params['generation']), requiresReload: false };
        }
        if (params['action'] === 'read_draft' && typeof params['generation'] === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(params['generation'])) {
          return { ...reply, ok: true, draft: await this.sync.readArchivedDraft(params['generation']), requiresReload: false };
        }
        if (params['action'] === 'recover') {
          const publication = await this.sync.recoverGeneration(params['generation'], params['token']);
          return { ...reply, ok: !publication || publication.status === 'COMMITTED' || publication.status === 'NOT_COMMITTED',
            publication, requiresReload: publication !== null,
            ...(params['token'] !== undefined ? { receipt: { ...reply.receipt,
              journal: { action: 'recover', token: params['token'], generation: params['generation'] } } } : {}) };
        }
        throw new AbsSyncError('ABS_REQUEST_INVALID', 'Inspect or read the exact retained record. Recovery uses the current automatic project recovery path.');
      }
      if (typeof source !== 'string' || !source.trim()) throw new AbsSyncError('ABS_REQUEST_INVALID', 'Candidate source is empty.');
      check?.assertActive();
      const changes = execution && Object.hasOwn(execution, 'changeEvidence')
        ? await captureAbsChanges(execution.changeEvidence) : undefined;
      if (check) {
        await check.stage('binding');
        assertGenerationCandidate(params);
        const { probeOnly, ...candidate } = params;
        const request = candidate.workingCandidate ? await this.sync.bindWorkingCandidate(source, candidate, changes) : candidate;
        if (execution?.archive) {
          await check.stage('runtime', execution.archive.assertCurrent);
          await execution.archive.prepareRuntime?.();
          execution.archive.assertCurrent();
        }
        await check.stage('queue', execution?.archive?.assertCurrent);
        if (probeOnly === true) {
          await this.sync.probeGeneration(source, request, changes, check);
          check.assertActive();
          return { ok: true, operation, project: request.base.scope.projectKey, candidateApplied: false,
            probe: { version: 1, requestId: request.requestId, workingCandidate: request.workingCandidate,
              ...(changes ? { changeEvidenceHash: changes.hash } : {}),
              candidate: request.candidate, scope: 'isolated-candidate', ok: true } };
        }
        const { syntaxAdvice, ...prepared } = await this.sync.validateGeneration(source, request, true, changes, check);
        check.assertActive();
        return { ok: true, operation, project: prepared.base.scope.projectKey, syntaxAdvice,
          receipt: { ...prepared, validation: { ok: true, scope: 'prepared-generation' } } };
      }
      if (operation !== 'abs_apply') throw new AbsSyncError('ABS_REQUEST_INVALID', 'Unknown ABS generation operation.');
      const validation = readGenerationApplyValidation(params);
      assertAbsChangeBinding(validation.changeEvidenceHash, changes);
      const result = await this.sync.applyGeneration(source, validation.base.generation, { chunk: params['chunk'] === true, onProgress }, validation,
        () => { execution?.markApplyWriter?.(); applyStarted = true; }, changes);
      const ok = result.publication.status === 'COMMITTED' && !result.requiresReload && result.appliedRevision !== undefined && !!result.evidence;
      return { ...result, ok, operation, project: validation.base.scope.projectKey,
        ...(ok ? { receipt: { ...validation, output: result.evidence,
          ...(result.historyBase ? { historyBase: { hash: result.historyBase.hash, inputAbsHash: result.historyBase.inputAbsHash } } : {}),
          appliedRevision: result.appliedRevision, validation: { ok: true, scope: 'complete-generation' } } } : {}) };
    } catch (error) {
      if (check?.signal?.aborted) return { ok: false, operation, candidateApplied: false, code: 'ABS_CHECK_CANCELLED',
        message: 'The original candidate check was cancelled before application.' };
      if (typeof (error as any)?.code === 'string' && /^LIBRARY_/.test((error as any).code)) throw error;
      const failure = serializeAbsFailure(error);
      const nativeFailure = !input['probeOnly'] && ['abs_validate', 'abs_apply'].includes(operation) && /^ABS_(NATIVE_|RUNTIME_|GENERATION_FAILED$)/.test(failure.code)
        ? await this.sync.describeNativeCandidateFailure(source) : undefined;
      return { ok: false, operation, ...failure,
        ...(nativeFailure ? { nativeCandidateFailure: nativeFailure } : {}),
        ...(operation === 'abs_recovery' && input['action'] === 'resolve' ? {
          ...(requestedProject ? { project: requestedProject } : {}),
          publication: { status: error instanceof AbsApplicationFailure && input['observe'] !== true ? 'NOT_COMMITTED' : 'UNKNOWN' },
          ...(error instanceof AbsApplicationFailure ? { application: { status: error.applicationStatus } } : {}),
          receipt: { version: 2, requestId: input['requestId'], action: 'resolve', token: input['token'], choice: input['choice'],
            ...(input['observe'] === true ? { observe: true } : {}) },
          requiresReload: false, observation: { resultKnown: error instanceof AbsApplicationFailure, operationCancelled: false },
        } : {}),
        ...(operation === 'abs_recovery' && ['ABS_REPAIR_OUTCOME_UNKNOWN', 'ABS_JOURNAL_REOPEN_UNKNOWN'].includes(failure.code) ? {
          publication: { status: 'UNKNOWN' }, requiresReload: false,
          observation: { resultKnown: false, operationCancelled: false },
        } : {}),
        ...(error instanceof AbsPrecheckFailure ? { precheck: error.precheck } : {}),
        ...(operation === 'abs_apply' ? {
          publication: { status: !applyStarted || error instanceof AbsApplicationFailure ? 'NOT_COMMITTED' : 'UNKNOWN' },
          application: { status: error instanceof AbsApplicationFailure ? error.applicationStatus : applyStarted ? 'UNKNOWN' : 'NOT_STARTED' },
        } : {}),
        ...(failure.diagnostic?.hint ? { recovery: failure.diagnostic.hint } : (error as any)?.code === 'ABS_IDENTITY_AMBIGUOUS' ? {
          recovery: 'Identity evidence is ambiguous. Keep the current generation and unapplied draft. Changing field values or querying block_info cannot repair identity. Do not add IDs to ABS, discard the map or force export over the draft.',
        } : {}),
        ...(source && failure.range ? { location: {
          line: source.slice(0, failure.range.start).split('\n').length,
          column: failure.range.start - source.lastIndexOf('\n', failure.range.start - 1),
        } } : {}) };
    }
  }
}
