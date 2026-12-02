import { Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { NzInputModule } from 'ng-zorro-antd/input';
import { NzMessageService } from 'ng-zorro-antd/message';
import { NzModalRef } from 'ng-zorro-antd/modal';

import { BaseDialogComponent, type DialogButton } from '../../../components/base-dialog/base-dialog.component';
import { AbsWorkspaceSyncService } from '../../../integrations/blockly/abs/abs-workspace-sync.service';

@Component({
  selector: 'app-abs-replacement-dialog',
  imports: [BaseDialogComponent, FormsModule, NzInputModule, TranslateModule],
  templateUrl: './abs-replacement-dialog.component.html',
  styleUrl: './abs-replacement-dialog.component.scss',
})
export class AbsReplacementDialogComponent implements OnInit {
  private readonly sync = inject(AbsWorkspaceSyncService);
  private readonly modal = inject(NzModalRef);
  private readonly message = inject(NzMessageService);
  private readonly translate = inject(TranslateService);
  private original?: { source: string; workingVersion: string };

  draft = '';
  error = '';
  loading = true;
  submitting = false;
  resultUncertain = false;

  get canEdit(): boolean {
    return !!this.original && !this.submitting && !this.resultUncertain;
  }

  get canReplace(): boolean {
    return this.canEdit && !!this.draft.trim() && this.draft !== this.original?.source;
  }

  get buttons(): DialogButton[] {
    return [
      { text: 'UNSAVE_DIALOG.CANCEL', action: 'cancel', disabled: this.submitting },
      { text: 'ABS_REPLACEMENT.APPLY', action: 'replace', type: 'primary', danger: true,
        disabled: !this.canReplace, loading: this.submitting },
    ];
  }

  async ngOnInit(): Promise<void> {
    try {
      this.original = await this.sync.captureFullReplacementFromUi();
      this.draft = this.original.source;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.loading = false;
    }
  }

  close(): void {
    if (!this.submitting) this.modal.close();
  }

  async onAction(action: string): Promise<void> {
    if (action === 'cancel') { this.close(); return; }
    const original = this.original;
    if (action !== 'replace' || !original || !this.canReplace) return;

    this.submitting = true;
    this.error = '';
    try {
      const result = await this.sync.replaceFromUi(this.draft, original.workingVersion);
      if (result.publication.status === 'COMMITTED' && result.appliedRevision !== undefined && !result.requiresReload) {
        this.message.success(this.translate.instant('ABS_REPLACEMENT.SAVED'));
        this.modal.close(true);
        return;
      }
      this.resultUncertain = result.publication.status !== 'NOT_COMMITTED' || result.requiresReload;
      this.error = this.translate.instant(this.resultUncertain ? 'ABS_REPLACEMENT.CHECK_RESULT' : 'ABS_REPLACEMENT.NOT_APPLIED');
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.submitting = false;
    }
  }
}
