import { LogService } from '@core/platform/public-api';
import { NgZone } from '@angular/core';
import { NoticeService } from './notice.service';
import { OperationFailureNoticeService } from './operation-failure-notice.service';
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

  it('clears only the recovered subapp launch and retains the failure log', () => {
    const operations = new OperationFailureNoticeService(notices, logs, new NgZone({ enableLongStackTrace: false }));
    const launch = { operation: 'subapp.start', stage: 'start-runtime', error: 'Launch changed' };
    operations.report({ ...launch, title: 'Builder launch', target: { toolId: 'builder' } });
    operations.report({ ...launch, title: 'Chat launch', target: { toolId: 'chat' } });
    operations.resolve('subapp.start', 'start-runtime', { toolId: 'chat' });
    expect(notices.data?.title).toBe('Builder launch');
    expect(logs.list.map(log => log.title)).toEqual(['Builder launch', 'Chat launch']);
  });
});
