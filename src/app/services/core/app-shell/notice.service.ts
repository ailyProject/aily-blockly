import { Injectable, signal } from '@angular/core';
import { Subject } from 'rxjs';
import { LogService } from '@core/platform/public-api';
import type { NoticeOptions } from '@shared/public-api';

export type { NoticeOptions } from '@shared/public-api';

type ProjectWarning = { notice: NoticeOptions; owner?: string };

function canRetainWarning(notice: NoticeOptions): boolean {
  return (notice.state === 'error' || notice.state === 'warn') && notice.allowAiProcess !== false
    && !!(notice.detail || notice.onAiProcess);
}

function projectWarningDiagnosis(notice: NoticeOptions): NoticeOptions {
  const { onAiProcess, onRetry, onRetryLocally, onClose, onRetain, stop, onSwitchToLocal, onSwitchToCloud, ...diagnosis } = notice;
  return diagnosis;
}

/** Let the renderer paint before synchronous toolchain or firmware checks.
 * A minimized window may stop producing frames after the visibility check. */
export function yieldForNoticePaint(): Promise<void> {
  if (typeof document === 'undefined' || document.hidden || !document.querySelector('app-notification')) return Promise.resolve();
  return new Promise(resolve => {
    const fallback = window.setTimeout(() => {
      window.cancelAnimationFrame(frame);
      resolve();
    }, 64);
    const frame = window.requestAnimationFrame(() => {
      window.clearTimeout(fallback);
      window.setTimeout(resolve, 0);
    });
  });
}

@Injectable({
  providedIn: 'root'
})
export class NoticeService {

  data: NoticeOptions;
  private owner: string | undefined;
  private workspaceProjectPath: string | undefined;
  private readonly ownedNotices = new Map<string, NoticeOptions>();
  private readonly visibleWorkspaceNotice = signal<NoticeOptions | null>(null);
  private readonly projectWarnings = signal(new Map<string, ProjectWarning>());
  readonly workspaceNotice = this.visibleWorkspaceNotice.asReadonly();

  stateSubject = new Subject<NoticeOptions>();

  // noticeList: NoticeOptions[] = [];

  constructor(
    private logService: LogService
  ) { }

  get unownedError(): NoticeOptions | undefined {
    return !this.owner && this.data?.state === 'error' ? this.data : undefined;
  }

  /** Restore live ownership after editor recreation or a temporary error.
   * Completed/legacy notices are not replayed and active tasks keep priority. */
  restoreOwnedPresentation(): boolean {
    let next: [string, NoticeOptions] | undefined;
    if (this.data?.state === 'doing') {
      if (!this.owner || this.ownedNotices.get(this.owner) !== this.data) return false;
      next = [this.owner, this.data];
    } else {
      next = [...this.ownedNotices.entries()].reverse().find(([, notice]) => notice.state === 'doing');
    }
    if (!next) return false;
    this.owner = next[0];
    this.publish(next[1], false);
    return true;
  }

  update(opts: NoticeOptions) {
    if (this.retainOutsideWorkspace(opts)) return;
    this.owner = undefined;
    this.publish(opts);
  }

  /** Only retire this preparation notice if no progress, error or other task has replaced it. */
  beginPreparation(opts: NoticeOptions, visible = true) {
    if (this.data?.state === 'doing') return undefined;
    const notice = { ...opts, preparationId: crypto.randomUUID() };
    this.update(notice);
    return {
      painted: visible ? yieldForNoticePaint() : Promise.resolve(),
      close: () => { if (this.data === notice) this.clear(); },
    };
  }

  updateOwned(owner: string, opts: NoticeOptions): boolean {
    if (!owner || this.retainOutsideWorkspace(opts)) return false;
    this.ownedNotices.set(owner, opts);
    const keepsPanel = this.data?.state === 'doing' && (!this.data.preparationId || !!this.data.stop);
    if (keepsPanel && this.owner !== owner) return false;
    this.owner = owner;
    this.publish(opts);
    return true;
  }

  clearOwned(owner: string): boolean {
    this.ownedNotices.delete(owner);
    if (!owner || this.owner !== owner) return false;
    this.clear();
    return true;
  }

  /** Capture identity before work starts. A later error, even with the same
   * title or owner, must not be dismissed by an older completion. */
  captureFailureResolution(projectPath: string, kind: NonNullable<NoticeOptions['failureKind']>) {
    const originals = new Set([this.data, this.projectWarnings().get(projectPath)?.notice]
      .filter((notice): notice is NoticeOptions => !!notice && notice.projectPath === projectPath
        && notice.state === 'error' && notice.failureKind === kind));
    return (resolvedLibraries?: ReadonlySet<string>) => {
      for (const notice of originals) {
        if (resolvedLibraries && (!notice.failedLibraries?.length ||
          !notice.failedLibraries.every(name => resolvedLibraries.has(name)))) continue;
        this.tryDismissResolved(notice);
      }
    };
  }

  /** Presentation cleanup cannot change an already confirmed operation result.
   * Do not call onClose, which can cancel work or release an unrelated owner. */
  tryDismissResolved(notice: NoticeOptions): void {
    if (!notice || notice.state !== 'error') return;
    try {
      const path = notice.projectPath;
      if (path && this.isRememberedWarning(path, notice)) {
        const warnings = new Map(this.projectWarnings());
        warnings.delete(path);
        this.projectWarnings.set(warnings);
      }
      for (const [owner, candidate] of this.ownedNotices) {
        if (candidate === notice) this.ownedNotices.delete(owner);
      }
      if (this.data === notice) this.clear();
    } catch (error) {
      console.warn('[NoticeService] Failed to dismiss a resolved notification', error);
    }
  }

  setWorkspaceNotice(notice: NoticeOptions | null): void {
    this.visibleWorkspaceNotice.set(notice);
  }

  hideWorkspaceNotice(notice: NoticeOptions): void {
    if (this.workspaceNotice() === notice) this.setWorkspaceNotice(null);
  }

  rememberProjectWarning(projectPath: string, notice: NoticeOptions): boolean {
    if (!projectPath || this.data !== notice || this.workspaceNotice() !== notice
      || !canRetainWarning(notice)) return false;

    const warnings = new Map(this.projectWarnings());
    warnings.set(projectPath, { notice, owner: this.owner });
    this.projectWarnings.set(warnings);
    // Keep the original actions alive while removing this notice from the foreground queue.
    if (this.owner && this.ownedNotices.get(this.owner) === notice) this.ownedNotices.delete(this.owner);
    notice.onRetain?.();
    return true;
  }

  isRememberedWarning(projectPath: string, notice: NoticeOptions): boolean {
    return this.projectWarnings().get(projectPath)?.notice === notice;
  }

  hasProjectWarning(projectPath: string): boolean {
    return this.projectWarnings().has(projectPath);
  }

  reopenProjectWarning(projectPath: string): void {
    if (this.workspaceProjectPath !== undefined && projectPath !== this.workspaceProjectPath) return;
    const warning = this.projectWarnings().get(projectPath);
    if (!warning || this.workspaceNotice()) return;
    this.owner = warning.owner;
    this.publish(warning.notice, false);
  }

  finishWarningDismissal(notice: NoticeOptions): void {
    if (this.data !== notice) return;
    if (this.owner && this.ownedNotices.get(this.owner) === notice) this.ownedNotices.delete(this.owner);
    this.clear();
  }

  changeWorkspaceProject(projectPath: string): void {
    this.workspaceProjectPath = projectPath;
    const active = this.data;
    const departing = new Set<NoticeOptions>();
    for (const [owner, notice] of this.ownedNotices) {
      if (this.belongsToWorkspace(notice)) continue;
      this.ownedNotices.delete(owner);
      if (notice !== active) departing.add(notice);
    }
    const activeIsDeparting = active && !this.belongsToWorkspace(active);
    if (activeIsDeparting) departing.add(active);

    const warnings = new Map(this.projectWarnings());
    for (const [path, { notice }] of warnings) {
      if (path === projectPath) continue;
      // Actions were admitted by the previous project session. Keep its diagnosis
      // and exact log target until a new session reports the failure again.
      warnings.set(path, { notice: projectWarningDiagnosis(notice) });
    }
    for (const notice of departing) this.retainDiagnosis(warnings, notice);
    this.projectWarnings.set(warnings);
    for (const notice of departing) notice.onRetain?.();
    if (activeIsDeparting && this.data === active) {
      this.hideWorkspaceNotice(active);
      this.clear();
    }
  }

  private belongsToWorkspace(notice: NoticeOptions): boolean {
    return !notice.projectPath || this.workspaceProjectPath === undefined || notice.projectPath === this.workspaceProjectPath;
  }

  private retainOutsideWorkspace(notice: NoticeOptions): boolean {
    if (this.belongsToWorkspace(notice)) return false;
    const warnings = new Map(this.projectWarnings());
    if (this.retainDiagnosis(warnings, notice)) this.projectWarnings.set(warnings);
    notice.onRetain?.();
    return true;
  }

  private retainDiagnosis(warnings: Map<string, ProjectWarning>, notice: NoticeOptions): boolean {
    // A queued notice may not have been presented or associated with its log.
    if (!notice.logTarget) this.associateLogTarget(notice);
    if (!notice.projectPath || !canRetainWarning(notice)) return false;
    warnings.set(notice.projectPath, { notice: projectWarningDiagnosis(notice) });
    return true;
  }

  acknowledgeProjectSave(projectPath: string): void {
    const warning = this.projectWarnings().get(projectPath);
    if (!warning) return;
    const warnings = new Map(this.projectWarnings());
    warnings.delete(projectPath);
    this.projectWarnings.set(warnings);
    this.finishWarningDismissal(warning.notice);
  }

  /** A completed foreground panel can uncover notices it previously kept queued. */
  revealOwnedAfterClose(presentation: NoticeOptions): void {
    if (this.data === presentation && !this.owner && this.ownedNotices.size) this.clear();
  }

  updateAiProcessError(action: () => void, error?: string): void {
    const notice = [this.data, ...this.ownedNotices.values(), ...[...this.projectWarnings().values()].map(warning => warning.notice)]
      .find(candidate => candidate?.onAiProcess === action);
    if (!notice || notice.aiProcessError === error) return;
    notice.aiProcessError = error;
    if (notice === this.data) this.publish(notice, false);
  }

  private publish(opts: NoticeOptions, writeLog = true): void {
    this.data = opts;
    opts['showDetail'] = false;
    if (writeLog) this.associateLogTarget(opts);

    const projectPath = opts.projectPath;
    const warning = projectPath ? this.projectWarnings().get(projectPath) : undefined;
    if (writeLog && projectPath && warning && warning.notice !== opts && canRetainWarning(opts) && opts.state === warning.notice.state
      && opts.title === warning.notice.title && opts.detail === warning.notice.detail) {
      // A later project activation can report the same failure with fresh actions.
      const warnings = new Map(this.projectWarnings());
      warnings.set(projectPath, { notice: opts, owner: this.owner });
      this.projectWarnings.set(warnings);
    }
    this.stateSubject.next(opts);
  }

  private associateLogTarget(opts: NoticeOptions): void {
    const sendToLog = opts.sendToLog ?? true;
    if (sendToLog && opts.detail) {
      opts.logTarget = this.logService.update({
        title: opts.title,
        detail: opts.detail,
        state: opts.state,
        mergeKey: `notice-${crypto.randomUUID()}`,
      });
    } else if (opts.detail && !opts.logTarget) {
      // 流式输出已经写入日志时，保留通知出现时的记录，而不是点击时的尾部。
      const clean = (text: string | undefined) => (text || '').replace(/\x1b\[[\d;]*m/g, '').trim();
      const details = [clean(opts.detail), clean(opts.text)].filter(Boolean);
      opts.logTarget = [...(this.logService.list || [])].reverse().find(item => {
        const detail = clean(item.detail);
        return !!detail && details.some(expected => expected.includes(detail) || detail.includes(expected));
      });
    }
  }

  clear() {
    this.owner = undefined;
    this.data = null;
    this.stateSubject.next(null);
    // A temporary compiler/download notice must not consume another owner's
    // still-current presentation. Settled owners explicitly withdraw theirs.
    const pending = [...this.ownedNotices.entries()].reverse();
    const next = pending.find(([, notice]) => notice.state === 'doing') ?? pending[0];
    if (next) {
      this.owner = next[0];
      this.publish(next[1]);
    }
  }
}
