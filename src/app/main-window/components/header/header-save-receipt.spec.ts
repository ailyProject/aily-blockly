import { fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import { HeaderComponent } from './header.component';
import { BlocklyProjectFailureNoticeService } from '../../../integrations/blockly/blockly-project-failure-notice.service';
import { NoticeService, type NoticeOptions } from '@core/app-shell/public-api';

describe('Header original save completion', () => {
  let header: any;
  beforeEach(() => {
    header = Object.create(HeaderComponent.prototype);
    header.projectService = {
      currentProjectPath: '/isolated/project',
      captureCurrentProjectGuard() {
        const path = this.currentProjectPath;
        return () => this.currentProjectPath === path;
      },
      save: jasmine.createSpy('save'),
    };
    header.message = { error: jasmine.createSpy('error') };
    header.resolveSaveConflictFromUi = jasmine.createSpy('conflict').and.resolveTo(undefined);
  });

  it('retains one UI submission beyond the former five-second feedback deadline', fakeAsync(() => {
    let finish!: (result: any) => void;
    header.projectService.save.and.returnValue(new Promise(resolve => { finish = resolve; }));
    let saved: boolean | undefined;
    header.saveProjectFromUi().then((result: boolean) => { saved = result; });
    tick(6000);
    expect(header.projectSavingFromUi).toBeTrue();
    expect(saved).toBeUndefined();
    expect(header.message.error).not.toHaveBeenCalled();
    header.saveProjectFromUi();
    expect(header.projectService.save).toHaveBeenCalledOnceWith('/isolated/project');
    finish({ success: true }); flushMicrotasks();
    expect(saved).toBeTrue();
    expect(header.projectSavingFromUi).toBeFalse();
  }));

  it('does not acknowledge a replacement project from the old task completion', fakeAsync(() => {
    let finish!: (result: any) => void;
    header.projectService.save.and.returnValue(new Promise(resolve => { finish = resolve; }));
    let saved: boolean | undefined;
    header.saveProjectFromUi().then((result: boolean) => { saved = result; });
    header.projectService.currentProjectPath = '/isolated/other';
    finish({ success: true }); flushMicrotasks();
    expect(saved).toBeFalse();
    expect(header.message.error).not.toHaveBeenCalled();
  }));

  it('reports the original disk failure without retrying the write', async () => {
    header.projectService.save.and.resolveTo({ success: false, error: 'disk full' });
    expect(await header.saveProjectFromUi()).toBeFalse();
    expect(header.message.error).toHaveBeenCalledOnceWith('disk full');
    expect(header.projectService.save).toHaveBeenCalledTimes(1);
    expect(header.projectSavingFromUi).toBeFalse();
  });

  it('shows the original save diagnostic and opens a single project-bound repair only after a click', fakeAsync(() => {
    let finish!: () => void;
    const repairProject = jasmine.createSpy('repairProject').and.returnValue(new Promise<void>(resolve => { finish = resolve; }));
    const notices = new NoticeService({ update() {} } as any);
    header.projectFailureNotice = new BlocklyProjectFailureNoticeService(notices, header.projectService, { repairProject } as any,
      { instant: (key: string) => key } as any);
    const failure = { success: false, error: 'save result unknown', code: 'PROJECT_SAVE_PUBLICATION_UNKNOWN',
      diagnostic: { code: 'BLOCKLY_DUPLICATE_ID', message: 'duplicate block identity', blockIds: ['id-one'] },
      saveReceipt: { version: 2, requestId: 'pub2-original-save', state: 'unknown', project: '/isolated/project', operation: 'project_save' } };
    header.projectFailureNotice.showWorkspaceFailure('/isolated/project', failure.diagnostic, 'generation');
    header.projectService.save.and.resolveTo(failure);
    void header.saveProjectFromUi(); flushMicrotasks();
    const first = notices.data as NoticeOptions;
    expect(first.title).toBe('PROJECT.SAVE_RESULT_UNCONFIRMED');
    expect(first.text).toBe('PROJECT.BLOCK_IDENTITY_ERROR');
    expect(first.detail).toContain('PROJECT_SAVE_PUBLICATION_UNKNOWN');
    expect(first.detail).toContain('pub2-original-save');
    header.projectFailureNotice.showWorkspaceFailure('/isolated/project', { code: 'BLOCKLY_DUPLICATE_ID', message: 'new diagnostic' }, 'generation');
    expect(notices.data).toBe(first);
    expect(header.message.error).not.toHaveBeenCalled();
    expect(repairProject).not.toHaveBeenCalled();
    first.onAiProcess!(); first.onAiProcess!();
    expect(repairProject).toHaveBeenCalledOnceWith({ projectPath: '/isolated/project', operation: 'save',
      title: 'PROJECT.SAVE_RESULT_UNCONFIRMED', detail: 'duplicate block identity', code: 'BLOCKLY_DUPLICATE_ID',
      blockIds: ['id-one'], saveReceipt: { version: 2, requestId: 'pub2-original-save', state: 'unknown' } });
    finish(); flushMicrotasks();
    header.projectService.currentProjectPath = '/isolated/replacement';
    first.onAiProcess!();
    expect(repairProject).toHaveBeenCalledTimes(1);
    expect(header.projectService.save).toHaveBeenCalledTimes(1);
    first.onClose!();
    expect(notices.data).toBeNull();
  }));

  it('shows a same-path directory replacement without granting the AI action access to the replacement', async () => {
    const repairProject = jasmine.createSpy('repairProject');
    const notices = new NoticeService({ update() {} } as any);
    header.projectFailureNotice = new BlocklyProjectFailureNoticeService(notices, header.projectService, { repairProject } as any,
      { instant: (key: string) => key } as any);
    header.projectService.captureCurrentProjectGuard = () => () => false;
    header.projectService.save.and.resolveTo({ success: false, code: 'PROJECT_VIEW_ATTACHMENT_CHANGED', error: 'directory replaced' });
    expect(await header.saveProjectFromUi()).toBeFalse();
    expect(notices.data.allowAiProcess).toBeFalse();
    expect(notices.data.onAiProcess).toBeUndefined();
    expect(notices.data.detail).toContain('directory replaced');
    expect(header.message.error).not.toHaveBeenCalled();
    expect(repairProject).not.toHaveBeenCalled();
  });

  it('deduplicates an automatic save error while preserving the active compile notice', () => {
    const notices = new NoticeService({ update() {} } as any), running = { state: 'doing', title: 'Compile', stop() {} };
    notices.updateOwned('active-build', running);
    const repairProject = jasmine.createSpy('repairProject').and.resolveTo(undefined);
    const failureNotice = new BlocklyProjectFailureNoticeService(notices, header.projectService, { repairProject } as any,
      { instant: (key: string) => key } as any);
    const update = spyOn(notices, 'updateOwned').and.callThrough();
    const failure = { code: 'BLOCKLY_DUPLICATE_ID', error: 'duplicate block identity' };
    failureNotice.showSaveFailure('/isolated/project', failure, { background: true });
    failureNotice.showSaveFailure('/isolated/project', failure, { background: true });
    expect(update).toHaveBeenCalledTimes(1);
    expect(notices.data).toBe(running);
    expect(repairProject).not.toHaveBeenCalled();
    notices.clearOwned('active-build');
    expect(notices.data.title).toBe('PROJECT.AUTO_SAVE_ERROR');
    failureNotice.clearSaveFailure();
    expect(notices.data).toBeNull();
  });

  it('shows a repair session refusal on the original save card', fakeAsync(() => {
    const repairProject = jasmine.createSpy('repairProject').and.rejectWith(new Error('Update aily Chat to start project repair'));
    const notices = new NoticeService({ update() {} } as any);
    header.projectFailureNotice = new BlocklyProjectFailureNoticeService(notices, header.projectService, { repairProject } as any,
      { instant: (key: string) => key } as any);
    header.projectService.save.and.resolveTo({ success: false, code: 'BLOCKLY_DUPLICATE_ID', error: 'Original block identity error' });
    void header.saveProjectFromUi(); flushMicrotasks();
    const original = notices.data;
    original.onAiProcess!(); flushMicrotasks();
    expect(notices.data).toBe(original);
    expect(notices.data.aiProcessError).toBe('Update aily Chat to start project repair');
    expect(notices.data.detail).toContain('Original block identity error');
    expect(notices.data.onAiProcess).toBeDefined();
    expect(header.message.error).not.toHaveBeenCalled();
  }));

  it('automatically restores the same runtime before saving without a picker or dialog', async () => {
    let blocked = true;
    header.projectService.hasBlocklyRuntimeRecovery = () => blocked;
    header.projectService.recoverBlocklyRuntimeInPlace = jasmine.createSpy('restore').and.callFake(async (path: string) => {
      expect(path).toBe('/isolated/project');
      blocked = false;
      return { ready: true };
    });
    header.projectService.save.and.callFake(async () => {
      expect(blocked).toBeFalse();
      return { success: true };
    });
    header.modal = { create: jasmine.createSpy('modal') };
    header.selectSaveAsFolder = jasmine.createSpy('picker');
    expect(await header.saveProjectFromUi()).toBeTrue();
    expect(header.projectService.recoverBlocklyRuntimeInPlace).toHaveBeenCalledTimes(1);
    expect(header.projectService.save).toHaveBeenCalledTimes(1);
    expect(header.modal.create).not.toHaveBeenCalled();
    expect(header.selectSaveAsFolder).not.toHaveBeenCalled();
  });

  it('does not save or offer a recovery copy after recovery cancellation', async () => {
    header.projectService.hasBlocklyRuntimeRecovery = () => true;
    header.projectService.recoverBlocklyRuntimeInPlace = jasmine.createSpy('restore').and.resolveTo({ ready: false, cancelled: true });
    header.modal = { create: jasmine.createSpy('modal') };
    expect(await header.saveProjectFromUi()).toBeFalse();
    expect(header.projectService.save).not.toHaveBeenCalled();
    expect(header.projectService.recoverBlocklyRuntimeInPlace).toHaveBeenCalledTimes(1);
    expect(header.modal.create).not.toHaveBeenCalled();
    expect(header.message.error).not.toHaveBeenCalled();
  });

  it('ignores an old runtime recovery after the current project is replaced', async () => {
    header.projectService.hasBlocklyRuntimeRecovery = () => true;
    header.projectService.recoverBlocklyRuntimeInPlace = jasmine.createSpy('restore').and.callFake(async () => {
      header.projectService.currentProjectPath = '/isolated/newer-project';
      return { ready: true };
    });
    expect(await header.saveProjectFromUi()).toBeFalse();
    expect(header.projectService.save).not.toHaveBeenCalled();
    expect(header.message.error).not.toHaveBeenCalled();
  });

  it('accepts a committed document while its generated code waits for the active build', async () => {
    header.autoSaveState = 'error';
    header.autoSaveError = 'previous failure';
    header.cd = { markForCheck: jasmine.createSpy('markForCheck') };
    header.projectService.save.and.resolveTo({ success: false, projectSaved: true,
      generatedCodePublished: false, partial: true, code: 'BUILD_WORKSPACE_BUSY', error: 'BUILD_WORKSPACE_BUSY: busy' });
    expect(await header.saveProjectFromUi()).toBeTrue();
    expect(header.message.error).not.toHaveBeenCalled();
    expect(header.projectService.save).toHaveBeenCalledTimes(1);
    expect(header.autoSaveState).toBe('saved');
    expect(header.autoSaveError).toBe('');
    expect(header.cd.markForCheck).toHaveBeenCalledTimes(1);
  });

  it('still reports contention before any confirmed document commit', async () => {
    header.projectService.save.and.resolveTo({ success: false, projectSaved: false,
      code: 'BUILD_WORKSPACE_BUSY', error: 'document not saved' });
    expect(await header.saveProjectFromUi()).toBeFalse();
    expect(header.message.error).toHaveBeenCalledOnceWith('document not saved');
  });
});
