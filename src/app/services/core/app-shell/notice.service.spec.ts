import { LogService } from '@core/platform/public-api';
import { NgZone } from '@angular/core';
import { NoticeService } from './notice.service';
import { hasOperationFailureNotice, OperationFailureNoticeService } from './operation-failure-notice.service';
import type { NoticeOptions } from '@shared/public-api';

describe('通知日志关联', () => {
  let logs: LogService;
  let notices: NoticeService;

  beforeEach(() => {
    logs = new LogService();
    notices = new NoticeService(logs);
  });

  it('在发布通知前关联实际日志，后续输出不改变目标', () => {
    const notice: NoticeOptions = { title: '编译失败', detail: 'missing_symbol', state: 'error' };
    let published: NoticeOptions | undefined;
    notices.stateSubject.subscribe(value => published = { ...value });
    notices.update(notice);
    const target = published!.logTarget;
    expect(target?.mergeKey).toMatch(/^notice-/);
    expect(logs.list.at(-1)).toEqual(target);
    logs.update({ detail: 'unrelated output' });
    expect(published!.logTarget).toBe(target);
    expect(target?.detail).toBe('missing_symbol');
  });

  it('关联已有流式日志且不重复写入，转发时保留原目标', () => {
    logs.update({ title: '编译', detail: 'first failure', state: 'error' });
    logs.update({ detail: 'unrelated output' });
    const notice: NoticeOptions = { title: '编译失败', detail: 'first failure\nfull diagnostics', state: 'error', sendToLog: false };
    notices.update(notice);
    expect(notice.logTarget).toEqual(logs.list[0]);
    logs.update({ detail: 'later output' });
    notices.update({ ...notice, sendToLog: false });
    expect(notices.data.logTarget?.detail).toBe('first failure');
    expect(logs.list.length).toBe(3);
  });

  it('同毫秒相同错误的不同通知具有不同日志目标', () => {
    spyOn(Date, 'now').and.returnValue(1234);
    notices.update({ title: 'Error', detail: 'same error', state: 'error' });
    const first = notices.data.logTarget;
    notices.update({ title: 'Error', detail: 'same error', state: 'error' });
    expect(first?.timestamp).toBe(notices.data.logTarget?.timestamp);
    expect(first?.mergeKey).not.toBe(notices.data.logTarget?.mergeKey);
  });

  it('当前显示 Coder 工程时，宿主通知仍关联写入它自己的日志流', async () => {
    const coder = new LogService();
    coder.setStreamId('coder-a');
    const coderEntry = coder.update({ detail: 'Coder project log' });
    logs.setDisplaySource(coder);
    notices.update({ title: '保存失败', detail: 'Original host error EACCES', state: 'error' });

    const target = notices.data.logTarget;
    expect(target?.streamId).toBe('main');
    expect((await logs.readPage()).entries).toEqual([coderEntry!]);
    expect((await logs.readPage({}, target?.streamId)).entries).toEqual([target!]);
    expect(logs.list).toEqual([coderEntry!]);
  });

  it('keeps the diagnosis across project activation and uses new actions when the failure recurs', () => {
    const first: NoticeOptions = { projectPath: '/linkbit', state: 'error', title: 'Install failed', detail: 'ETARGET',
      onRetry: jasmine.createSpy('previous-session retry') };
    notices.updateOwned('install', first);
    notices.setWorkspaceNotice(first);
    expect(notices.rememberProjectWarning('/linkbit', first)).toBeTrue();
    notices.hideWorkspaceNotice(first);
    notices.finishWarningDismissal(first);
    notices.changeWorkspaceProject('/uno');
    expect(notices.hasProjectWarning('/uno')).toBeFalse();
    notices.changeWorkspaceProject('/linkbit');
    notices.reopenProjectWarning('/linkbit');
    expect(notices.data.logTarget).toBe(first.logTarget);
    expect(notices.data.onRetry).toBeUndefined();

    const second = { ...first, onRetry: jasmine.createSpy('current-session retry') };
    notices.updateOwned('install', second);
    notices.setWorkspaceNotice(second);
    notices.acknowledgeProjectSave('/linkbit');
    expect(notices.data).toBeNull();
    expect(notices.hasProjectWarning('/linkbit')).toBeFalse();
    expect(logs.list.length).toBe(2);
  });

  it('removes the original board failure when closing the project and creating another one', () => {
    notices.changeWorkspaceProject('/original');
    const operations = new OperationFailureNoticeService(notices, logs, new NgZone({ enableLongStackTrace: false }));
    const error = new Error('Target board rejected a pin');
    operations.report({ operation: 'board-switch', projectPath: '/original', title: 'Board switch failed',
      error, retry: async () => true });
    expect(hasOperationFailureNotice(error)).toBeTrue();
    expect(hasOperationFailureNotice(new Error(error.message))).toBeFalse();
    const original = notices.data;
    notices.setWorkspaceNotice(original);
    expect(original.onAiProcess).toBeDefined();

    notices.changeWorkspaceProject('');
    notices.changeWorkspaceProject('/new');
    expect(notices.data).toBeNull();
    expect(notices.workspaceNotice()).toBeNull();
    expect(notices.hasProjectWarning('/new')).toBeFalse();
    notices.reopenProjectWarning('/original');
    expect(notices.data).toBeNull();

    notices.changeWorkspaceProject('/original');
    notices.reopenProjectWarning('/original');
    expect(notices.data?.detail).toBe(original.detail);
    expect(notices.data?.logTarget).toBe(original.logTarget);
    expect(notices.data?.onAiProcess).toBeUndefined();
    expect(logs.list.length).toBe(1);
  });

  it('withdraws queued and late faults from the previous project while leaving unscoped progress intact', () => {
    notices.changeWorkspaceProject('/old');
    const busy = { state: 'doing', title: 'Other task' };
    notices.updateOwned('busy', busy);
    const onRetain = jasmine.createSpy('release priority');
    const queued: NoticeOptions = { projectPath: '/old', state: 'error', detail: 'Queued old error', onRetain };
    expect(notices.updateOwned('save', queued)).toBeFalse();
    notices.changeWorkspaceProject('/new');
    expect(notices.data).toBe(busy);
    expect(notices.hasProjectWarning('/old')).toBeTrue();
    expect(onRetain).toHaveBeenCalledOnceWith();

    const onClose = jasmine.createSpy('do not dismiss the new owner');
    notices.clearOwned('busy');
    const current = { projectPath: '/new', state: 'error', detail: 'Current error', onClose };
    notices.updateOwned('save', current);
    expect(notices.updateOwned('save', { projectPath: '/old', state: 'error', detail: 'Late old error' })).toBeFalse();
    notices.update({ projectPath: '/old', state: 'warn', detail: 'Late unowned warning' });
    expect(notices.data).toBe(current);
    expect(onClose).not.toHaveBeenCalled();
    notices.clearOwned('save');
    expect(notices.data).toBeNull();
    expect(logs.list.map(log => log.detail)).toEqual(['Queued old error', 'Current error', 'Late old error', 'Late unowned warning']);
  });

  it('clears only the recovered subapp launch and retains the failure log', () => {
    const operations = new OperationFailureNoticeService(notices, logs, new NgZone({ enableLongStackTrace: false }));
    const launch = { operation: 'subapp.start', stage: 'start-runtime', error: 'Launch changed' };
    operations.report({ ...launch, title: 'Builder launch', target: { toolId: 'builder' } });
    operations.report({ ...launch, title: 'Chat launch', target: { toolId: 'chat' } });
    operations.resolve('subapp.start', 'start-runtime', { toolId: 'chat' });
    expect(notices.data?.title).toBe('Builder launch');
    expect(logs.list.map(log => log.title)).toEqual(['Builder launch', 'Chat launch']);
  });

  it('retires only the captured project error, including its retained warning, leaving later work intact', () => {
    const original: NoticeOptions = { projectPath: '/a', state: 'error', failureKind: 'compile', detail: 'failed' };
    notices.update(original);
    const dismiss = notices.captureFailureResolution('/a', 'compile');
    notices.captureFailureResolution('/b', 'compile')();
    notices.captureFailureResolution('/a', 'libraries')();
    expect(notices.data).toBe(original);
    notices.setWorkspaceNotice(original);
    expect(notices.rememberProjectWarning('/a', original)).toBeTrue();
    notices.finishWarningDismissal(original);
    const newer = { ...original };
    notices.update(newer);
    dismiss();
    expect(notices.isRememberedWarning('/a', newer)).toBeTrue();
    expect(notices.data).toBe(newer);
    notices.captureFailureResolution('/a', 'compile')();
    expect(notices.hasProjectWarning('/a')).toBeFalse();
    expect(notices.data).toBeNull();
    expect(logs.list.length).toBe(2);
  });

  it('dismisses only the matching original project failure after a successful save retry', () => {
    const service = new OperationFailureNoticeService(notices, logs, new NgZone({ enableLongStackTrace: false }));
    const save = { operation: 'project_save', stage: 'project-attachment', error: 'moved' };
    service.report({ ...save, projectPath: '/b', title: 'Other tab' });
    service.report({ ...save, projectPath: '/a', title: 'First error' });
    const earlier = service.captureProjectResolution(save.operation, save.stage, '/a');
    service.report({ ...save, projectPath: '/a', title: 'New error' });
    earlier?.();
    expect(notices.data?.title).toBe('New error');
    service.captureProjectResolution(save.operation, save.stage, '/a')?.();
    expect(notices.data?.title).toBe('Other tab');
    expect(logs.list.length).toBe(3);
  });

  it('does not resurrect a resolved failure behind a busy owner', () => {
    const progress = { state: 'doing', title: 'Other task' };
    notices.updateOwned('busy', progress);
    const error = { state: 'error', detail: 'unavailable' };
    notices.updateOwned('repair', error);
    notices.tryDismissResolved(error);
    expect(notices.data).toBe(progress);
    notices.clearOwned('busy');
    expect(notices.data).toBeNull();
  });

  it('keeps a failed repair and lets a successful retry return even if notification cleanup throws', async () => {
    const operations = new OperationFailureNoticeService(notices, logs, new NgZone({ enableLongStackTrace: false }));
    const report = (ok: boolean) => operations.report({ operation: 'library_install', title: 'Broken library',
      projectPath: '/a', error: 'unavailable', retry: async () => ({ ok }) });
    let retry!: () => Promise<{ ok: boolean }>;
    operations.connectRepairHandler(async (_, callback) => { retry = callback!; return { ok: true }; });
    report(false);
    const original = notices.data;
    original.onAiProcess!();
    expect((await retry()).ok).toBeFalse();
    expect(notices.data).toBe(original);
    report(true);
    notices.data.onAiProcess!();
    const clear = spyOn(notices, 'clear').and.throwError('panel disposed');
    expect((await retry()).ok).toBeTrue();
    expect(clear).toHaveBeenCalledTimes(1);
    notices.update({ state: 'doing', title: 'Next task' });
    expect(notices.data.title).toBe('Next task');
  });

  it('discards a retained operation error on verified repair without hiding a newer notice', async () => {
    const operations = new OperationFailureNoticeService(notices, logs, new NgZone({ enableLongStackTrace: false }));
    let retry!: () => Promise<{ ok: boolean }>;
    operations.connectRepairHandler(async (_, callback) => { retry = callback!; return { ok: true }; });
    operations.report({ operation: 'install', title: 'Missing', projectPath: '/a', error: 'missing', retry: async () => true });
    const original = notices.data;
    original.onAiProcess!();
    notices.setWorkspaceNotice(original);
    expect(notices.rememberProjectWarning('/a', original)).toBeTrue();
    notices.finishWarningDismissal(original);
    const busy = { state: 'doing', title: 'Another download' };
    notices.updateOwned('another', busy);
    expect((await retry()).ok).toBeTrue();
    expect(notices.data).toBe(busy);
    expect(notices.hasProjectWarning('/a')).toBeFalse();
  });
});
