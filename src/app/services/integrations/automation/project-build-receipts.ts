import { canOfferLocalBuildFallback, type BuildLocalFallbackControl } from '../../../utils/cloud-build-progress.utils';

/** A build owns its Promise; a caller only owns a bounded observation of it. */
export interface ProjectBuildRequest {
  version: 1;
  requestId: string;
  waitMs?: number;
}

export interface ProjectBuildReceiptResponse {
  ok: true;
  operation: 'project_build' | 'project_build_status';
  buildReceipt: { version: 1; requestId: string; project: string; state: 'running' | 'completed' | 'unknown' };
  result?: Record<string, any>;
}

interface BuildEntry {
  project: string;
  signature: string;
  completedAt?: number;
  result?: Record<string, any>;
  waiters: Set<() => void>;
  fallbackGuard?: () => void | Promise<void>;
}

type PersistedBuild = { state: ProjectBuildReceiptResponse['buildReceipt']['state']; result?: Record<string, any> };
export type ProjectSimulationMode = 'headless' | 'scene';

export function isProjectSimulationMode(value: unknown): value is ProjectSimulationMode {
  return value === 'headless' || value === 'scene';
}

export function unavailableSimulationArtifact(simulation: ProjectSimulationMode) {
  return { ok: false, simulation, buildOutcome: 'unknown', code: 'SIMULATION_ARTIFACT_UNVERIFIED',
    message: '原仿真产物已无法核对，请重新构建。' } as const;
}

function verifiedArtifact(value: any) {
  return value?.exists === true && value.readOnly === true && typeof value.path === 'string' && value.path
    && /^[a-f0-9]{64}$/.test(value.sha256) && /^[a-f0-9]{64}$/.test(value.artifactId) ? value : undefined;
}

function fault(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: 'BUILD_RECEIPT_CONFLICT' });
}

function projectKey(project: string): string {
  const normalized = project.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//') ? normalized.toLowerCase() : normalized;
}

export function readProjectBuildRequest(value: unknown): ProjectBuildRequest {
  const request = value as ProjectBuildRequest;
  if (!request || typeof request !== 'object' || Array.isArray(request) || request.version !== 1
    || typeof request.requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(request.requestId)
    || request.waitMs !== undefined && (!Number.isInteger(request.waitMs) || request.waitMs < 0 || request.waitMs > 10_000)) {
    throw Object.assign(new Error('Invalid build receipt request.'), { code: 'BUILD_RECEIPT_INVALID' });
  }
  return { version: 1, requestId: request.requestId, waitMs: request.waitMs ?? 0 };
}

/** Live replies retain the full result; original disk evidence survives renderer replacement. */
export class ProjectBuildReceipts {
  private readonly entries = new Map<string, BuildEntry>();

  constructor(private readonly retentionMs = 10 * 60_000, private readonly completedLimit = 32,
    private readonly readPersisted?: (project: string, requestId: string) => PersistedBuild | undefined,
    private readonly readCurrentSimulation?: (project: string, requestId: string, retained: Record<string, any>) => Promise<PersistedBuild | undefined>) {}

  start(project: string, request: ProjectBuildRequest, signature: string,
    run: (control: BuildLocalFallbackControl) => Promise<Record<string, any>>, fallbackFromRequestId?: string,
    operation?: 'compile' | 'preprocess'): Promise<ProjectBuildReceiptResponse> {
    this.prune();
    let entry = this.find(project, request.requestId);
    if (entry && entry.signature !== signature) throw fault('Build request ID already belongs to different compile options.');
    if (!entry) {
      const original = this.readPersisted?.(project, request.requestId);
      if (original) return Promise.resolve(this.response('project_build', project, request, original));
      const fallback = fallbackFromRequestId === undefined ? undefined : this.find(project, fallbackFromRequestId);
      if (fallbackFromRequestId !== undefined && (fallback?.completedAt === undefined || !fallback.fallbackGuard
        || fallback.result?.['localFallback']?.fromRequestId !== fallbackFromRequestId)) {
        throw Object.assign(new Error('No matching live cloud build failure permits this local compilation.'), { code: 'BUILD_FALLBACK_UNAVAILABLE' });
      }
      entry = { project, signature, waiters: new Set() };
      this.entries.set(request.requestId, entry);
      const owned = entry;
      const fallbackGuard = fallback?.fallbackGuard;
      if (fallback) fallback.fallbackGuard = undefined;
      const assertFallbackCurrent = async () => {
        try { await fallbackGuard?.(); }
        catch (error) {
          throw Object.assign(new Error(error instanceof Error ? error.message : String(error)),
            { code: 'BUILD_FALLBACK_UNAVAILABLE', buildOutcome: 'not-started' });
        }
      };
      const control: BuildLocalFallbackControl = fallbackGuard
        ? { local: { fromRequestId: fallbackFromRequestId!, assertCurrent: assertFallbackCurrent } }
        : { recordCloudFailure: (error, guard) => { if (canOfferLocalBuildFallback(error)) owned.fallbackGuard = guard; } };
      void Promise.resolve().then(async () => {
        if (fallbackGuard) await assertFallbackCurrent();
        return run(control);
      }).then(
        async result => {
          owned.result = result;
          if (result?.['ok'] === false && !['not-started', 'cancelled', 'unknown'].includes(result['buildOutcome']) && owned.fallbackGuard) {
            try {
              await owned.fallbackGuard();
              owned.result = { ...result, localFallback: { fromRequestId: request.requestId } };
            } catch { owned.fallbackGuard = undefined; }
          } else owned.fallbackGuard = undefined;
        },
        error => {
          owned.fallbackGuard = undefined;
          owned.result = { ok: false, operation: 'project_build', project,
            code: error?.code, buildOutcome: error?.buildOutcome ?? (fallbackGuard ? 'not-started' : undefined),
            ...(error?.buildLog ? { buildLog: error.buildLog } : {}),
            ...(error?.buildSnapshot ? { buildSnapshot: error.buildSnapshot } : {}),
            message: error instanceof Error ? error.message : String(error) };
        },
      ).then(() => {
        owned.completedAt = Date.now();
        if (operation === 'compile') rememberCompletion(project, request.requestId, owned.result, owned.completedAt);
        for (const finish of [...owned.waiters]) finish();
        this.prune();
      });
    }
    return this.observe('project_build', project, request, entry);
  }

  status(project: string, request: ProjectBuildRequest): Promise<ProjectBuildReceiptResponse> {
    this.prune();
    return this.observe('project_build_status', project, request, this.find(project, request.requestId));
  }

  private find(project: string, requestId: string): BuildEntry | undefined {
    const entry = this.entries.get(requestId);
    if (entry && projectKey(entry.project) !== projectKey(project)) throw fault('Build request ID belongs to another project.');
    return entry;
  }

  private async observe(operation: ProjectBuildReceiptResponse['operation'], project: string,
    request: ProjectBuildRequest, entry?: BuildEntry): Promise<ProjectBuildReceiptResponse> {
    if (entry && entry.completedAt === undefined && request.waitMs) {
      await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); entry.waiters.delete(finish); resolve(); };
        const timer = setTimeout(finish, request.waitMs);
        entry.waiters.add(finish);
      });
    }
    const retained = entry?.completedAt !== undefined ? entry.result : undefined;
    const mode = retained?.['simulation'];
    if (retained?.['ok'] === true && isProjectSimulationMode(mode) && this.readPersisted) {
      const observed = this.readCurrentSimulation
        ? await this.readCurrentSimulation(project, request.requestId, retained) : this.readPersisted(project, request.requestId);
      const current = observed?.result;
      const artifactManifest = current?.['simulation'] === mode && current['ok'] === true
        ? verifiedArtifact(current['artifacts']?.artifactManifest) : undefined;
      return this.response(operation, entry!.project, request, { state: observed?.state ?? 'completed',
        result: artifactManifest ? { ...retained, artifacts: { artifactManifest } }
          : current?.['simulation'] === mode && current['ok'] === false ? current
            : { project, operation: 'project_build', ...unavailableSimulationArtifact(mode) } });
    }
    const recovered = !entry || entry.result?.['buildOutcome'] === 'unknown'
      ? this.readPersisted?.(project, request.requestId) : undefined;
    const observed = recovered ?? (entry
      ? entry.completedAt === undefined ? { state: 'running' as const } : { state: 'completed' as const, result: entry.result }
      : { state: 'unknown' as const });
    return this.response(operation, entry?.project ?? project, request, observed);
  }

  private response(operation: ProjectBuildReceiptResponse['operation'], project: string, request: ProjectBuildRequest,
    observed: PersistedBuild): ProjectBuildReceiptResponse {
    return { ok: true, operation, buildReceipt: { version: 1, requestId: request.requestId, project, state: observed.state },
      ...(observed.result ? { result: observed.result } : {}) };
  }

  private prune(): void {
    const completed = [...this.entries].filter(([, entry]) => entry.completedAt !== undefined)
      .sort(([, a], [, b]) => a.completedAt! - b.completedAt!);
    const cutoff = Date.now() - this.retentionMs;
    let excess = completed.length - this.completedLimit;
    for (const [id, entry] of completed) {
      if (entry.completedAt! < cutoff || excess > 0) { this.entries.delete(id); excess--; }
    }
  }
}

/** Project routing is checked by the caller. Native inspection binds the execution and current artifact separately. */
export function readNativeBuildReceipt(project: string, requestId: string): PersistedBuild | undefined {
  const value = window['builder']?.inspectBuildExecution?.(project, requestId);
  if (value == null) return readCompletion(project, requestId);
  if (value.version !== 1 || value.buildRequestId !== requestId) return undefined;
  if (value.status === 'running' && value.ownerState === 'live') return { state: 'running' };
  const simulation = isProjectSimulationMode(value.simulation) ? value.simulation : undefined;
  if (!['completed', 'failed', 'cancelled', 'not-started'].includes(value.status)) {
    return { state: 'unknown', ...(simulation ? { result: { project, operation: 'project_build',
      ...unavailableSimulationArtifact(simulation) } } : {}) };
  }
  const isPreprocess = value.operation === 'preprocess';
  const operationName = isPreprocess ? '预处理' : simulation ? '仿真构建' : '编译';
  const artifactManifest = simulation && value.status === 'completed' && value.current === true && value.result
    ? verifiedArtifact(value.simulationArtifact) : undefined;
  const simulationUnavailable = simulation && value.status === 'completed' && !artifactManifest;
  return { state: 'completed', result: { project, operation: 'project_build', ok: value.status === 'completed',
    ...(isPreprocess ? { buildExecutionKind: 'preprocessing' } : {}),
    ...(simulation ? { simulation } : {}),
    ...(simulationUnavailable ? unavailableSimulationArtifact(simulation) : {}),
    ...(artifactManifest ? { artifacts: { artifactManifest } } : {}),
    ...(value.status === 'completed' && !simulationUnavailable && value.result && value.buildInput ? { buildInput: value.buildInput } : {}),
    ...(value.buildSnapshot ? { buildSnapshot: value.buildSnapshot } : {}),
    ...(value.buildHistory?.buildRequestId === requestId && value.buildHistory.operation === 'compile'
      ? { buildProvenance: { version: 1, buildRequestId: requestId, backend: 'local',
        ...(value.buildHistory.sourceSha256 ? { sourceSha256: value.buildHistory.sourceSha256 } : {}) } } : {}),
    ...(value.buildHistory ? { buildHistory: value.buildHistory } : {}),
    ...(value.buildLog ? { buildLog: value.buildLog } : {}),
    ...(value.status === 'not-started' ? { buildOutcome: 'not-started', code: value.code, message: value.message } : {}),
    ...(value.status === 'failed' ? { buildOutcome: 'failed', message: `原${operationName}失败。` } : {}),
    ...(value.status === 'cancelled' ? { buildOutcome: 'cancelled', code: 'BUILD_CANCELLED', message: `原${operationName}已取消。` } : {}) } };
}

/** Some compilers have no native execution index. Retain the exact terminal
 * observation in this application profile, independently of latest-result.
 * Never retain code, error text, firmware paths or permission to upload. */
const completionKey = 'aily.compile.completions.v1';

function validCompletion(item: any): boolean {
  return item?.version === 1 && typeof item.project === 'string' && typeof item.requestId === 'string'
    && Number.isSafeInteger(item.finishedAt) && item.finishedAt > Date.now() - 86400000 && item.finishedAt <= Date.now()
    && typeof item.success === 'boolean' && typeof item.sourceSha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sourceSha256)
    && typeof item.logPath === 'string' && item.logPath.length > 0 && item.logPath.length <= 4096;
}

function completions(): any[] {
  const data = JSON.parse(localStorage.getItem(completionKey) || '[]');
  return Array.isArray(data) ? data.filter(validCompletion).slice(-32) : [];
}

function rememberCompletion(project: string, requestId: string, result: Record<string, any> | undefined, finishedAt: number) {
  const log = result?.['buildLog'], source = result?.['buildProvenance'];
  if (result?.['operation'] !== 'project_build' || result['project'] !== project || result['buildInput']
    || result['result']?.buildInput || result['buildHistory'] || result['cancelled'] || result['code'] === 'BUILD_CANCELLED'
    || result['result']?.state !== (result['ok'] ? 'done' : 'error')
    || (result['buildOutcome'] !== undefined && (result['ok'] || result['buildOutcome'] !== 'failed'))
    || source?.version !== 1 || source.buildRequestId !== requestId || log?.version !== 1
    || log.requestId !== requestId || log.project !== project || log.complete !== true) return;
  const item = { version: 1, project, requestId, finishedAt, success: result['ok'],
    sourceSha256: source.sourceSha256, logPath: log.path };
  if (!validCompletion(item)) return;
  try {
    const items = completions();
    if (!items.some(previous => previous.requestId === requestId)) {
      localStorage.setItem(completionKey, JSON.stringify([...items.slice(-31), item]));
    }
  } catch { /* Storage unavailable. Live receipts remain authoritative. */ }
}

function readCompletion(project: string, requestId: string): PersistedBuild | undefined {
  try {
    const matches = completions().filter(item => item.requestId === requestId);
    if (matches.length !== 1 || matches[0].project !== project) return undefined;
    const { success, finishedAt, sourceSha256, logPath } = matches[0];
    return { state: 'completed', result: {
      ok: success, operation: 'project_build', project, buildExecutionKind: 'compilation',
      buildCompletion: { version: 1, buildRequestId: requestId, sourceSha256, finishedAt, success },
      buildLog: { version: 1, project, requestId, complete: true, path: logPath },
      ...(success ? {} : { buildOutcome: 'failed' }),
    } };
  } catch { return undefined; }
}
