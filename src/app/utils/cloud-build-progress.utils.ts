import type { BuildSnapshot } from '@domain/build/public-api';

/** 两种编辑器共用的云编译进度；事件只更新界面，成功状态仍以主进程校验后的结果为准。 */
export interface CloudBuildProgressEvent {
  requestId?: string;
  jobId?: string;
  stage?: string;
  progress?: number;
  attempt?: number;
  log?: string;
  stream?: string;
  nonce?: string;
  requirements?: Array<{ name: string; version: string; installed: boolean }>;
}

interface CloudBuildProgressCallbacks {
  assertCurrent?: () => void | Promise<void>;
  isCurrent: () => boolean;
  log: (text: string, stream: 'stdout' | 'stderr') => void;
  /** Request-owned persistence must not depend on UI throttling or visibility. */
  rawLog?: (text: string, stream: 'stdout' | 'stderr') => void;
  logIncomplete?: (reason: string) => void;
  progress: (event: CloudBuildProgressEvent) => void;
  /** 注册本次任务的切换动作；返回 false 表示任务已结束或不再属于当前调用。 */
  localSwitch?: (requestSwitch: () => boolean) => void;
  prepareTool?: (tool: { name: string; version: string }) => Promise<void>;
}

export const CLOUD_BUILD_LOCAL_REQUESTED = 'CLOUD_BUILD_LOCAL_REQUESTED';

export interface BuildLocalFallbackControl {
  recordCloudFailure?: (error: unknown, assertCurrent: () => void | Promise<void>) => void;
  local?: { fromRequestId: string; assertCurrent: () => void | Promise<void> };
}

const KNOWN_CLOUD_WORKER_FAILURES = new Set([
  'CLOUD_BOARD_OFFLINE', 'NODE_CAPACITY_EXCEEDED', 'node_restarted', 'offer_lost', 'task_missing', 'worker_stopped',
]);
const GATEWAY_SERVER_FAILURES = new Set(['GATEWAY_HTTP_ERROR', 'GATEWAY_ERROR', 'internal_error', 'gateway_closing']);
const UNSUPPORTED_CLOUD_BUILD_CODES = new Set([
  'CLOUD_BOARD_NOT_ENABLED', 'CLOUD_BOARD_UNSUPPORTED', 'CLOUD_TARGET_UNAVAILABLE',
  'CLOUD_COMPILE_UNSUPPORTED', 'CI_RESOURCE_UNSUPPORTED',
]);

const confirmedCoderCloudPreflight = Symbol('confirmedCoderCloudPreflight');

type CloudBuildFault = {
  code?: string;
  ciResourceReason?: string;
  httpStatus?: number;
  cleanupConfirmed?: boolean;
  remoteCleanupConfirmed?: boolean;
  [confirmedCoderCloudPreflight]?: true;
};

export function isUnsupportedCloudBuild(error: unknown): boolean {
  return UNSUPPORTED_CLOUD_BUILD_CODES.has((error as CloudBuildFault | undefined)?.code ?? '');
}

function cloudBuildCleanupAllowsRetry(fault: CloudBuildFault | undefined): boolean {
  return fault?.cleanupConfirmed !== false && fault?.remoteCleanupConfirmed !== false;
}

export function isCoderCloudPreflightFailure(error: unknown): boolean {
  const fault = error as CloudBuildFault | undefined;
  return cloudBuildCleanupAllowsRetry(fault)
    && (fault?.code === 'CLOUD_BOARD_UNSUPPORTED' || fault?.code === 'CLOUD_TARGET_UNAVAILABLE');
}

/** The live Coder dependency check, rather than an external error field, authorizes this case. */
export function confirmCoderCloudPreflightFailure(error: unknown): unknown {
  if (!isCoderCloudPreflightFailure(error)) return error;
  return Object.assign(new Error(error instanceof Error ? error.message : String(error)), error,
    { [confirmedCoderCloudPreflight]: true });
}

export function canOfferLocalBuildFallback(error: unknown): boolean {
  const fault = error as CloudBuildFault | undefined;
  if (!fault?.code || !cloudBuildCleanupAllowsRetry(fault)) return false;
  return fault.code === 'CLOUD_TARGET_UNAVAILABLE'
    || (fault.code === 'CLOUD_BOARD_UNSUPPORTED' && fault[confirmedCoderCloudPreflight] === true)
    || (fault.code === 'CI_RESOURCE_UNSUPPORTED' && fault.ciResourceReason === 'sdk-toolchain-unsupported')
    || KNOWN_CLOUD_WORKER_FAILURES.has(fault.code)
    || (GATEWAY_SERVER_FAILURES.has(fault.code) && typeof fault.httpStatus === 'number' && [500, 502, 503, 504].includes(fault.httpStatus));
}

/** Desktop retries also cover unsupported configurations before the local compiler starts. */
export function canRetryCloudBuildLocally(error: unknown): boolean {
  return canOfferLocalBuildFallback(error) || (isUnsupportedCloudBuild(error)
    && cloudBuildCleanupAllowsRetry(error as CloudBuildFault));
}

interface CloudBuildRunResult {
  success?: boolean;
  reused?: boolean;
  state?: string;
  text?: string;
  artifactPath?: string;
  fullStdErr?: string;
  logComplete?: boolean;
  buildSource?: Record<string, unknown>;
  buildSnapshot?: BuildSnapshot;
}

interface CloudBuildProgressBridge {
  preparationRequirements?: (request: { requestId: string; [option: string]: unknown }) => Promise<Array<{ name: string; version: string; installed: boolean }>>;
  run: (request: { requestId: string; [option: string]: unknown }) => Promise<CloudBuildRunResult>;
  completeCIToolPreparation?: (request: { requestId: string; nonce: string; error?: string }) => Promise<unknown>;
  cancel: (request: { requestId: string; discardCompletedArtifact?: true }) => unknown;
  onProgress: (listener: (event: CloudBuildProgressEvent) => void) => (() => void) | void;
}

const CLOUD_BUILD_STAGES = [
  'capturing', 'uploading', 'queued', 'dispatching', 'preparing', 'resources',
  'analyzing', 'compiling', 'finalizing', 'downloading', 'verifying', 'reconnecting', 'complete',
] as const;
type CloudBuildStage = typeof CLOUD_BUILD_STAGES[number];

const PIPELINE_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  capturing: [2, 5], uploading: [5, 10], queued: [10, 10], dispatching: [12, 12],
  preparing: [12, 25], resources: [12, 25], analyzing: [25, 40],
  compiling: [25, 88], finalizing: [88, 94], succeeded: [94, 94],
  downloading: [94, 98], verifying: [98, 99], complete: [100, 100],
};
const LOCAL_PREPARATION = [0, 2] as const;

function overallProgress(stage: string | undefined, value: number, hasJob: boolean): number | undefined {
  // 把各阶段自身的百分比映射到整个流程；下载和签名校验结束前不能显示 100%。
  const range = stage === 'preparing' && !hasJob ? LOCAL_PREPARATION : stage && PIPELINE_RANGES[stage];
  return range ? range[0] + (range[1] - range[0]) * value / 100 : undefined;
}

export function cloudBuildProgressPresentation(event: CloudBuildProgressEvent, translate: (key: string) => string) {
  const stage = CLOUD_BUILD_STAGES.includes(event.stage as CloudBuildStage) ? event.stage as CloudBuildStage : 'compiling';
  const key = `CLOUD_BUILD.STAGES.${stage.toUpperCase()}`;
  const text = translate(key);
  return {
    text: text && text !== key ? text : translate('SETTINGS.FIELDS.CLOUD_COMPILATION'),
    progress: typeof event.progress === 'number' && Number.isFinite(event.progress)
      ? Math.max(0, Math.min(100, event.progress)) : 0,
  };
}

/** 状态立即刷新，日志短暂合并，避免大量编译输出阻塞界面和进度更新。 */
export class CloudBuildProgressBuffer {
  private logs: Array<{ text: string; stream: 'stdout' | 'stderr' }> = [];
  private chars = 0;
  private stage: string | undefined;
  private percent = 0;
  private overallPercent = 0;
  private attempt: number | undefined;
  private hasStatus = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private hasPresented = false;

  constructor(private readonly options: CloudBuildProgressCallbacks) {}

  push(event: CloudBuildProgressEvent): void {
    if (this.disposed) return;
    const hadPresented = this.hasPresented;
    const log = typeof event.log === 'string' ? event.log : '';
    const hasLog = log.length > 0;
    const hasPercent = typeof event.progress === 'number' && Number.isFinite(event.progress);
    const attempt = Number.isSafeInteger(event.attempt) && event.attempt! >= 0 ? event.attempt : undefined;
    const staleAttempt = attempt !== undefined && this.attempt !== undefined && attempt < this.attempt;
    // 重放日志可能携带旧阶段；只有明确的状态事件才能推进阶段，重试前的状态不能覆盖当前任务。
    if (!staleAttempt && (hasPercent || (!hasLog && typeof event.stage === 'string')) && this.options.isCurrent()) {
      const stage = typeof event.stage === 'string' ? event.stage : this.stage;
      const newAttempt = attempt !== undefined && this.attempt !== undefined && attempt > this.attempt;
      const incoming = hasPercent ? Math.max(0, Math.min(100, event.progress!)) : newAttempt ? 0 : this.percent;
      const percent = !newAttempt && stage === this.stage ? Math.max(this.percent, incoming) : incoming;
      this.attempt = attempt ?? this.attempt;
      if (!this.hasStatus || newAttempt || stage !== this.stage || percent !== this.percent) {
        this.stage = stage;
        this.percent = percent;
        this.hasStatus = true;
        this.hasPresented = true;
        const overall = overallProgress(stage, percent, !!event.jobId);
        this.overallPercent = newAttempt ? overall ?? 0 : Math.max(this.overallPercent, overall ?? this.overallPercent);
        this.options.progress({ requestId: event.requestId, jobId: event.jobId,
          stage: stage === 'succeeded' ? 'finalizing' : stage, progress: this.overallPercent, attempt: this.attempt });
      }
    }
    if (hasLog) {
      // 限制积压的日志量；大消息直接刷新，避免长编译任务持续占用内存。
      if (this.chars + log.length > 65536 || this.logs.length >= 64) this.flush();
      this.logs.push({ text: log, stream: event.stream === 'stderr' ? 'stderr' : 'stdout' });
      this.chars += log.length;
    }
    if (!this.logs.length) return;
    if (!hadPresented || this.chars >= 65536 || this.logs.length >= 64) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), 50);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const logs = this.logs;
    this.logs = []; this.chars = 0;
    if (!logs.length) return;
    if (this.disposed || !this.options.isCurrent()) return;
    this.hasPresented = true;
    let group: { text: string; stream: 'stdout' | 'stderr' } | undefined;
    for (const item of logs) {
      if (group?.stream === item.stream) group.text += `\n${item.text}`;
      else { if (group) this.options.log(group.text, group.stream); group = { ...item }; }
    }
    if (group) this.options.log(group.text, group.stream);
  }

  dispose(): void {
    this.flush();
    this.disposed = true;
  }
}

/** 只复用云任务的桥接与进度生命周期；源码准备、取消等待和结果发布仍由各编辑器管理。 */
export async function runCloudBuildWithProgress(
  request: { requestId: string; [option: string]: unknown },
  bridge: CloudBuildProgressBridge | undefined,
  callbacks: CloudBuildProgressCallbacks,
): Promise<CloudBuildRunResult> {
  if (typeof bridge?.run !== 'function' || typeof bridge?.cancel !== 'function' || typeof bridge?.onProgress !== 'function') {
    throw new Error('Cloud build bridge is unavailable; restart the desktop application.');
  }
  let toolPreparation: Promise<void> | undefined;
  let switching = false;
  let settled = false;
  const assertCurrent = async () => {
    if (!switching && callbacks.isCurrent()) return;
    if (!switching && callbacks.assertCurrent) {
      await callbacks.assertCurrent();
      if (!switching && callbacks.isCurrent()) return;
    }
    throw Object.assign(new Error('Cloud build source changed.'), { code: 'BUILD_SOURCE_STALE' });
  };
  let cancellation: Promise<{ error?: unknown }> | undefined;
  const buffer = new CloudBuildProgressBuffer({ ...callbacks, isCurrent: () => !switching && callbacks.isCurrent() });
  // Keep this invocation's raw output independently of the throttled UI buffer.
  // Compiler diagnostics can arrive on stdout (e.g. Ninja), not just stderr.
  const logs: string[] = [];
  let unsubscribe: (() => void) | void = undefined;
  try {
    unsubscribe = bridge.onProgress(event => {
      if (event?.requestId === request.requestId && typeof event.log === 'string') {
        if (!switching && callbacks.isCurrent()) logs.push(event.log);
        callbacks.rawLog?.(event.log, event.stream === 'stderr' ? 'stderr' : 'stdout');
      }
      if (event?.requestId === request.requestId && !switching) {
        if (event.stage === 'ci-tools-required' && event.nonce && !toolPreparation) {
          toolPreparation = (async () => {
            let error: string | undefined;
            try {
              if (!callbacks.prepareTool || !bridge.completeCIToolPreparation || !Array.isArray(event.requirements)) throw new Error('CI resource tool preparation is unavailable.');
              for (const tool of event.requirements) {
                await assertCurrent();
                if (!tool.installed) await callbacks.prepareTool(tool);
              }
            } catch (failure) { error = failure?.message || String(failure); }
            if (bridge.completeCIToolPreparation) await bridge.completeCIToolPreparation({ requestId: request.requestId, nonce: event.nonce!, error });
            else await bridge.cancel({ requestId: request.requestId });
          })();
          toolPreparation.catch(() => {});
          return;
        }
        if (callbacks.isCurrent()) buffer.push(event);
      }
    });
    const running = (async () => {
      const requirements = await bridge.preparationRequirements?.(request) || [];
      for (const tool of requirements) {
        await assertCurrent();
        if (!tool.installed) {
          if (!callbacks.prepareTool) throw new Error('Cloud resource tool preparation is unavailable.');
          await callbacks.prepareTool(tool);
        }
      }
      await assertCurrent();
      return bridge.run(request);
    })();
    callbacks.localSwitch?.(() => {
      if (settled || switching || !callbacks.isCurrent()) return false;
      switching = true;
      cancellation = Promise.resolve().then(() => bridge.cancel({ requestId: request.requestId, discardCompletedArtifact: true }))
        .then(() => ({}), error => ({ error }));
      return true;
    });
    let result: CloudBuildRunResult;
    let failure: unknown;
    try { result = await running; } catch (error) { failure = error; }
    settled = true;
    const logEvidence = (failure || result) as { logComplete?: boolean } | undefined;
    if (logEvidence?.logComplete !== true) callbacks.logIncomplete?.('Cloud build log completeness was not confirmed by the host.');
    if (switching) {
      const terminalOutput = (failure as { fullStdErr?: string } | undefined)?.fullStdErr || result?.fullStdErr;
      if (typeof terminalOutput === 'string' && terminalOutput) callbacks.rawLog?.(`[Cloud terminal output]\n${terminalOutput}`, 'stderr');
      // 等云请求释放工作区以及取消回执，两者完成前绝不能启动本地编译。
      const cancelled = await cancellation;
      if (cancelled?.error) throw cancelled.error;
      if ((failure as { cleanupConfirmed?: boolean } | undefined)?.cleanupConfirmed === false) throw failure;
      if (callbacks.isCurrent()) throw Object.assign(new Error('Continue this build locally.'), { code: CLOUD_BUILD_LOCAL_REQUESTED });
      throw failure || Object.assign(new Error('Cloud build was cancelled or replaced.'), { code: 'CANCELLED' });
    }
    if (failure) throw failure;
    if (result?.success === false) {
      throw Object.assign(new Error(result.text || 'Cloud compilation failed.'), result);
    }
    if (typeof result?.fullStdErr === 'string' && result.fullStdErr) callbacks.rawLog?.(`[Cloud terminal output]\n${result.fullStdErr}`, 'stderr');
    return result;
  } catch (error) {
    if (error?.code === CLOUD_BUILD_LOCAL_REQUESTED) throw error;
    const message = error?.message || String(error);
    if (typeof error?.fullStdErr === 'string' && error.fullStdErr) callbacks.rawLog?.(`[Cloud terminal output]\n${error.fullStdErr}`, 'stderr');
    const output = [error?.fullStdErr, ...logs].filter(text => typeof text === 'string' && text).join('\n');
    // contextBridge may reject with a plain object; retain its code and message.
    throw Object.assign(new Error(message), error, {
      fullStdErr: output ? (output.includes(message) ? output : `${output}\n${message}`) : message,
    });
  } finally {
    settled = true;
    await cancellation;
    await toolPreparation?.catch(() => {});
    try { if (typeof unsubscribe === 'function') unsubscribe(); }
    finally { buffer.dispose(); }
  }
}
