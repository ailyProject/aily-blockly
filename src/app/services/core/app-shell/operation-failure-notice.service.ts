import { Injectable, NgZone } from '@angular/core';
import { LogService } from '@core/platform/public-api';
import { NoticeService, type NoticeOptions } from './notice.service';

export interface OperationFailure {
  operation: string;
  title: string;
  error: unknown;
  projectPath?: string;
  target?: Record<string, string | number | boolean>;
  stage?: string;
  retry?: () => Promise<unknown>;
  exposeRetry?: boolean;
}

export interface OperationFailureEvidence extends Omit<OperationFailure, 'error' | 'retry' | 'exposeRetry'> {
  message: string;
  code?: string;
  detail: string;
}

export interface OperationRepairResult {
  ok: boolean;
  error?: string;
  code?: string;
  detail?: string;
}

type RepairHandler = (
  evidence: OperationFailureEvidence,
  retry?: () => Promise<OperationRepairResult>,
) => Promise<OperationRepairResult>;

interface OperationFailureRecord {
  id: string;
  evidence: OperationFailureEvidence;
  retry?: () => Promise<unknown>;
  retrying?: boolean;
  notice?: NoticeOptions;
}

function failureOwner({ operation, projectPath, stage, target }: Pick<OperationFailure, 'operation' | 'projectPath' | 'stage' | 'target'>): string {
  return JSON.stringify(['operation-failure', operation, projectPath, stage, target]);
}

const MAX_DETAIL = 12_000;
const reportedOperationFailures = new WeakSet<object>();

export function hasOperationFailureNotice(error: unknown): boolean {
  return typeof error === 'object' && error !== null && reportedOperationFailures.has(error);
}

function redact(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[^\s"',;]+/gi, '$1[已隐藏]')
    .replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/gi, '$1')
    .replace(/(\b(?:password|token|access_token|refresh_token|api[_-]?key|secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;]+)/gi, '$1[已隐藏]');
}

function textValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? redact(value.trim()).slice(0, MAX_DETAIL) : undefined;
}

export function operationFailureEvidence(failure: OperationFailure): OperationFailureEvidence {
  const issue = typeof failure.error === 'object' && failure.error !== null ? failure.error as Record<string, unknown> : {};
  const diagnostic = issue['diagnostic'] && typeof issue['diagnostic'] === 'object'
    ? issue['diagnostic'] as Record<string, unknown> : {};
  const nested = issue['cause'] ?? issue['error'];
  const cause = nested && typeof nested === 'object' ? nested as Record<string, unknown> : {};
  const receipt = issue['saveReceipt'] && typeof issue['saveReceipt'] === 'object'
    ? issue['saveReceipt'] as Record<string, unknown> : {};
  const code = textValue(diagnostic['code']) ?? textValue(issue['code']) ?? textValue(cause['code']);
  const message = textValue(diagnostic['message']) ?? textValue(issue['message']) ?? textValue(issue['error'])
    ?? textValue(failure.error) ?? textValue(cause['message']) ?? failure.title;
  const target = failure.target && Object.fromEntries(Object.entries(failure.target).slice(0, 12)
    .filter(([key]) => !/(password|token|secret|api.?key|auth)/i.test(key))
    .map(([key, value]) => [key, typeof value === 'string' ? redact(value).slice(0, 1024) : value]));
  const request = [textValue(receipt['state']), textValue(receipt['requestId'] ?? issue['requestId'])].filter(Boolean).join(' ');
  const extra = [issue['detail'], issue['fullStdErr'], issue['stderr'], cause['message']].map(textValue);
  const detail = [failure.stage && `[${failure.stage}]`, code && `[${code}]`, message,
    failure.projectPath, target && JSON.stringify(target), request, ...extra]
    .filter((entry, index, entries) => entry && entries.indexOf(entry) === index).join('\n').slice(0, MAX_DETAIL);
  return { operation: failure.operation, title: failure.title, projectPath: failure.projectPath,
    target, stage: failure.stage, code, message, detail };
}

@Injectable({ providedIn: 'root' })
export class OperationFailureNoticeService {
  private readonly failures = new Map<string, OperationFailureRecord>();

  private repairHandler?: RepairHandler;

  constructor(
    private readonly notice: NoticeService,
    private readonly log: LogService,
    private readonly zone: NgZone,
  ) {
    const ipc = window['electronAPI']?.ipcRenderer || window['ipcRenderer'];
    ipc?.on('operation-failure:retry', (_event: unknown, payload: { id: string; requestId: string }) => {
      void this.zone.run(() => this.retry(payload.id)).then(result =>
        ipc.send('operation-failure:result', { requestId: payload.requestId, result }));
    });
  }

  connectRepairHandler(handler: RepairHandler): () => void {
    this.repairHandler = handler;
    return () => { if (this.repairHandler === handler) this.repairHandler = undefined; };
  }

  report(failure: OperationFailure): void {
    const evidence = operationFailureEvidence(failure);
    const id = crypto.randomUUID();
    const owner = failureOwner(evidence);
    const record: OperationFailureRecord = { id, evidence, retry: failure.retry };
    if (!this.failures.has(owner) && this.failures.size >= 20) {
      const oldest = this.failures.keys().next().value;
      this.failures.delete(oldest);
      this.notice.clearOwned(oldest);
    }
    this.failures.delete(owner);
    this.failures.set(owner, record);
    const log = { title: evidence.title, detail: evidence.detail, state: 'error', mergeKey: `operation-failure-${id}` };
    const sendToMain = !this.repairHandler && window['iWindow']?.send;
    if (sendToMain) void sendToMain({ to: 'main', data: { action: 'log', log } })
      .then(result => { if (result?.success !== true) this.log.update(log); }, () => this.log.update(log));

    let active = false;
    const handle = () => {
      if (active || this.failures.get(owner) !== record) return;
      active = true;
      this.notice.updateAiProcessError(handle);
      const action = sendToMain
        ? sendToMain({ to: 'main', timeout: 31 * 60_000,
          data: { action: 'repair-operation-failure', evidence, retryId: record.retry ? id : undefined } })
        : this.startRepair(evidence, record.retry ? () => this.retry(id) : undefined);
      void Promise.resolve(action).then(result => {
        if (result === 'timeout') throw new Error('主窗口未响应，请重试。');
        if (result?.ok === false) throw new Error(result.error);
      }).catch(error => {
        this.notice.updateAiProcessError(handle, operationFailureEvidence({ ...failure, error }).message);
      }).finally(() => { active = false; });
    };

    const logTarget = sendToMain ? { ...log, streamId: this.log.ownStreamId } : this.log.update(log);
    record.notice = {
      projectPath: evidence.projectPath,
      title: evidence.title, text: evidence.message, detail: evidence.detail, state: 'error',
      logTarget, sendToLog: false, onAiProcess: handle,
      ...(failure.exposeRetry && record.retry ? { onRetry: () => { void this.retry(id); } } : {}),
      onClose: () => {
        if (this.failures.get(owner) !== record) return;
        this.failures.delete(owner);
        this.notice.clearOwned(owner);
      },
    };
    this.notice.updateOwned(owner, record.notice);
    if (typeof failure.error === 'object' && failure.error !== null) reportedOperationFailures.add(failure.error);
  }

  /** A retry may settle only the exact project notice visible when it started. */
  captureProjectResolution(operation: string, stage: string, projectPath: string): (() => void) | undefined {
    if (!projectPath) return;
    const owner = failureOwner({ operation, projectPath, stage });
    const record = this.failures.get(owner);
    if (!record) return;
    return () => {
      if (this.failures.get(owner) !== record) return;
      this.failures.delete(owner);
      if (record.notice) this.notice.tryDismissResolved(record.notice);
    };
  }

  resolve(operation: string, stage: string, target: NonNullable<OperationFailure['target']>): void {
    const fields = Object.entries(target);
    if (!fields.length) return;
    for (const [owner, { evidence, notice }] of this.failures) {
      if (evidence.operation !== operation || evidence.stage !== stage ||
        !fields.every(([key, value]) => evidence.target?.[key] === value)) continue;
      this.failures.delete(owner);
      if (notice) this.notice.tryDismissResolved(notice);
    }
  }

  async startRepair(evidence: OperationFailureEvidence, retry?: () => Promise<OperationRepairResult>): Promise<OperationRepairResult> {
    if (!this.repairHandler) return { ok: false, error: '主窗口尚未准备好处理此异常，请重试。' };
    return this.repairHandler(evidence, retry);
  }

  private async retry(id: string): Promise<OperationRepairResult> {
    const entry = [...this.failures.entries()].find(([, record]) => record.id === id);
    if (!entry?.[1].retry) return { ok: false, code: 'OPERATION_REPAIR_EXPIRED', error: '原操作恢复入口已失效，请重新核对当前状态。' };
    const [owner, record] = entry;
    if (record.retrying) return { ok: false, code: 'OPERATION_REPAIR_BUSY', error: '原操作正在等待确认或重试。' };
    const action = record.retry;
    record.retrying = true;
    try {
      record.retry = undefined;
      const result = await action();
      const outcome = result && typeof result === 'object' ? result as Record<string, unknown> : {};
      if (result === false || outcome['ok'] === false || outcome['success'] === false) {
        throw (result === false ? new Error('宿主未确认操作成功。') : result);
      }
      this.log.update({ title: 'AI 修复', detail: '宿主已完成原操作的恢复步骤。', state: 'done' });
      if (this.failures.get(owner) === record) {
        this.failures.delete(owner);
        if (record.notice) this.notice.tryDismissResolved(record.notice);
      }
      return { ok: true };
    } catch (error) {
      const evidence = operationFailureEvidence({ operation: 'repair', title: '宿主操作恢复失败', error });
      this.log.update({ title: evidence.title, detail: evidence.detail, state: 'error' });
      return { ok: false, code: evidence.code, error: evidence.message, detail: evidence.detail };
    } finally {
      record.retrying = false;
    }
  }
}
