import { Injectable } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';
import { NoticeService } from '@core/app-shell/public-api';
import { ProjectService, type ProjectSaveDiagnostic, type ProjectSaveReceipt } from '@domain/project/public-api';
import { AilyChatDemandSessionService } from '@integration/simulator/public-api';

interface ProjectFailure {
  code?: string;
  error?: string;
  message?: string;
  projectSaved?: boolean;
  blockIds?: readonly string[];
  diagnostic?: ProjectSaveDiagnostic;
  saveReceipt?: ProjectSaveReceipt;
}

const SAVE_NOTICE = 'blockly-project-save-error';
const WORKSPACE_NOTICE = 'blockly-project-workspace-error';
type WorkspaceFailureSource = 'migration' | 'generation';

@Injectable({ providedIn: 'root' })
export class BlocklyProjectFailureNoticeService {
  private lastAutoSaveFailure?: string;
  private lastWorkspaceFailure?: { key: string; source: WorkspaceFailureSource };
  private saveNoticeHasPriority = false;
  private readonly repairingProjects = new Set<string>();

  constructor(private readonly notice: NoticeService, private readonly project: ProjectService,
    private readonly chat: AilyChatDemandSessionService, private readonly translate: TranslateService) {}

  showSaveFailure(projectPath: string, failure: unknown, options: { background?: boolean; allowRepair?: boolean } = {}): boolean {
    if (!projectPath || this.project.currentProjectPath !== projectPath) return false;
    const result = this.failureDetails(failure);
    const awaitingReceipt = result.saveReceipt?.state === 'unknown' || result.saveReceipt?.state === 'running'
      || result.saveReceipt?.state === 'queued';
    const title = this.translate.instant(awaitingReceipt ? 'PROJECT.SAVE_RESULT_UNCONFIRMED'
      : result.projectSaved ? 'PROJECT.SAVE_PARTIAL_ERROR' : options.background ? 'PROJECT.AUTO_SAVE_ERROR' : 'PROJECT.SAVE_ERROR');
    const summary = this.identitySummary(result.code) ?? result.message ?? title;
    const detail = [result.code && `[${result.code}]`, result.message, result.blockIds?.join(', '),
      result.receiptCode && `[${result.receiptCode}]`,
      result.saveReceipt && `[${result.saveReceipt.state}] ${result.saveReceipt.requestId}`].filter(Boolean).join('\n') || summary;
    const key = JSON.stringify([projectPath, result.code, result.message, result.blockIds, awaitingReceipt]);
    if (options.background && (this.lastAutoSaveFailure === key || this.saveNoticeHasPriority && !result.saveReceipt)) return true;
    if (options.background) this.lastAutoSaveFailure = key;
    this.saveNoticeHasPriority = !!result.saveReceipt || options.allowRepair === false;
    if (this.saveNoticeHasPriority) this.notice.clearOwned(WORKSPACE_NOTICE);
    this.notice.updateOwned(SAVE_NOTICE, { projectPath, title, text: summary, detail, state: 'error',
      ...(options.allowRepair === false ? { allowAiProcess: false }
        : { onAiProcess: this.repairAction(projectPath, 'save', title, result, summary) }),
      onRetain: () => { this.saveNoticeHasPriority = false; },
      onClose: () => { this.saveNoticeHasPriority = false; this.notice.clearOwned(SAVE_NOTICE); } });
    return true;
  }

  compileFailure(projectPath: string, failure: unknown) {
    if (!projectPath || this.project.currentProjectPath !== projectPath) return undefined;
    const result = this.failureDetails(failure);
    if (!this.isWorkspaceFailure(result.code)) return undefined;
    const title = this.translate.instant('BLOCKLY_EDITOR.BUILD.FAILED_TITLE');
    const summary = this.identitySummary(result.code) ?? result.message ?? title;
    return { summary, onAiProcess: this.repairAction(projectPath, 'compile', title, result, summary) };
  }

  showWorkspaceFailure(projectPath: string, failure: unknown, source: WorkspaceFailureSource = 'migration'): boolean {
    const result = this.failureDetails(failure);
    if (source === 'generation' && !this.isWorkspaceFailure(result.code)) return false;
    if (!projectPath || this.project.currentProjectPath !== projectPath || this.saveNoticeHasPriority) return true;
    const title = this.translate.instant('PROJECT.WORKSPACE_PREPARATION_ERROR');
    const summary = this.identitySummary(result.code) ?? result.message ?? title;
    const key = JSON.stringify([projectPath, result.code, result.message, result.blockIds]);
    if (this.lastWorkspaceFailure?.key === key) return true;
    this.lastWorkspaceFailure = { key, source };
    const detail = [result.code && `[${result.code}]`, result.message, result.blockIds?.join(', ')].filter(Boolean).join('\n') || summary;
    this.notice.updateOwned(WORKSPACE_NOTICE, { projectPath, title, text: summary, detail, state: 'error',
      onAiProcess: this.repairAction(projectPath, 'workspace', title, result, summary),
      onClose: () => this.notice.clearOwned(WORKSPACE_NOTICE) });
    return true;
  }

  clearSaveFailure(): void {
    this.lastAutoSaveFailure = undefined;
    this.saveNoticeHasPriority = false;
    this.notice.clearOwned(SAVE_NOTICE);
  }

  clearWorkspaceFailure(source?: WorkspaceFailureSource): void {
    if (source && this.lastWorkspaceFailure?.source !== source) return;
    this.lastWorkspaceFailure = undefined;
    this.notice.clearOwned(WORKSPACE_NOTICE);
  }

  private identitySummary(code?: string): string | undefined {
    if (code === 'BLOCKLY_DUPLICATE_ID' || code === 'BLOCKLY_MODEL_ID_INVALID' || code === 'ABS_BLOCK_IDENTITY_INVALID') {
      return this.translate.instant('PROJECT.BLOCK_IDENTITY_ERROR');
    }
    return undefined;
  }

  private isWorkspaceFailure(code?: string): boolean {
    return !!this.identitySummary(code) || code === 'BLOCKLY_WORKSPACE_TAINTED' || code === 'ABS_WORKSPACE_QUARANTINED'
      || code === 'ABS_STORAGE_HOST_UNAVAILABLE' || code === 'ABS_WORKSPACE_MODE_UNINITIALIZED'
      || code === 'WORKSPACE_MIGRATION_HOST_UNAVAILABLE';
  }

  private failureDetails(failure: unknown) {
    const value: ProjectFailure = failure && typeof failure === 'object' ? failure as ProjectFailure : {};
    return {
      code: value.diagnostic?.code ?? value.code,
      receiptCode: value.diagnostic && value.code !== value.diagnostic.code ? value.code : undefined,
      message: value.diagnostic?.message ?? value.error ?? value.message ?? (typeof failure === 'string' ? failure : undefined),
      blockIds: value.diagnostic?.blockIds ?? value.blockIds,
      saveReceipt: value.saveReceipt,
      projectSaved: value.projectSaved === true,
    };
  }

  private repairAction(projectPath: string, operation: 'save' | 'compile' | 'workspace', title: string,
    failure: ReturnType<BlocklyProjectFailureNoticeService['failureDetails']>, summary: string): () => void {
    const current = this.project.captureCurrentProjectGuard();
    const receipt = failure.saveReceipt;
    const saveReceipt = receipt && { version: receipt.version, requestId: receipt.requestId, state: receipt.state };
    const action = () => {
      if (this.repairingProjects.has(projectPath) || !current()) return;
      this.repairingProjects.add(projectPath);
      this.notice.updateAiProcessError(action);
      void this.chat.repairProject({ projectPath, operation, title, detail: failure.message || summary,
        code: failure.code, blockIds: failure.blockIds, saveReceipt })
        .catch(error => {
          if (current()) this.notice.updateAiProcessError(action, error instanceof Error ? error.message : String(error));
        })
        .finally(() => this.repairingProjects.delete(projectPath));
    };
    return action;
  }
}
