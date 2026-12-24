import { ChildToolHostComponent } from './child-tool-host.component';
import { TestBed } from '@angular/core/testing';
import { TranslateModule } from '@ngx-translate/core';
import { NoticeService, UiService } from '@core/app-shell/public-api';
import { NotificationComponent } from '../../components/notification/notification.component';
import { AiOperationRegistryService } from '@integration/automation/public-api';
import { ProjectApplicationAdapter } from '../../integrations/project/project-application.adapter';

describe('Chat whole-run state for Save As', () => {
  let host: any, registry: AiOperationRegistryService, adapter: any;
  beforeEach(() => {
    registry = new AiOperationRegistryService();
    host = Object.create(ChildToolHostComponent.prototype);
    host.hostContextId = 'test'; host.projectService = { currentProjectPath: '/A' };
    host.aiOperationRegistry = registry; host.isAilyChatTool = () => true;
    host.blocklyService = { clearAiWaitWriting() {} };
    host.setAilyChatOperationActive = jasmine.createSpy('writeOverlay');
    adapter = Object.create(ProjectApplicationAdapter.prototype); adapter.aiOperationRegistry = registry;
  });
  it('blocks Save As for thinking/Coder runs without enabling the Blockly writing overlay', () => {
    host.reportAiOperationState({ running: true, active: false, sessionId: 's' });
    expect(adapter.hasRunningAi()).toBeTrue(); expect(registry.hasBlocking('/A')).toBeFalse();
    expect(host.setAilyChatOperationActive).toHaveBeenCalledWith(false, 's');
    host.reportAiOperationState({ running: false, active: false, sessionId: 's' });
    expect(adapter.hasRunningAi()).toBeFalse();
  });
  it('preserves legacy active reports and rejects non-Chat reporters', () => {
    host.reportAiOperationState({ active: true, sessionId: 's' });
    expect(adapter.hasRunningAi()).toBeTrue();
    host.isAilyChatTool = () => false;
    expect(host.reportAiOperationState({ running: true }).ok).toBeFalse();
  });

  it('keeps the same AI card and spinner through native import and continuation without blocking Save As', async () => {
    const notices = new NoticeService({ update() {} } as any);
    await TestBed.configureTestingModule({
      imports: [NotificationComponent, TranslateModule.forRoot()],
      providers: [{ provide: NoticeService, useValue: notices }, { provide: UiService, useValue: {} }],
    }).compileComponents();
    const fixture = TestBed.createComponent(NotificationComponent);
    fixture.detectChanges();
    delete host.setAilyChatOperationActive;
    host.aiOperationStateScope = 'scope';
    host.noticeService = notices;
    host.translate = { instant: (key: string) => key === 'NOTIFICATION.AI_RUNNING' ? 'AI正在操作' : key };
    host.remoteApi = { stopActiveTurn: jasmine.createSpy('stop').and.resolveTo({ requestAccepted: true }) };
    Object.assign(host.blocklyService, { setAiExecutionActive() {}, isWorkspaceRecoveryRequired: () => false });
    const report = (revision: number, turnId: string, noticeOnly = false) => host.reportAiOperationState({
      version: 2, scope: 'scope', bridgeInstanceId: 'bridge', revision, visibleSessionId: 'session',
      runs: turnId ? [{ sessionId: 'session', turnId, running: true, active: !noticeOnly,
        ...(noticeOnly ? { noticeOnly, phase: 'settling' } : { phase: 'running' }) }] : [],
    });
    report(1, 'start');
    const find = (selector: string) => fixture.nativeElement.querySelector(selector);
    const card = find('.notification-box'), spinner = find('.fa-spinner-third');
    expect(card).not.toBeNull();
    expect(spinner).not.toBeNull();
    expect(find('button.red')).not.toBeNull();
    expect(adapter.hasRunningAi()).toBeTrue();
    const unchanged = () => {
      expect(fixture.nativeElement.querySelectorAll('.notification-box').length).toBe(1);
      expect(find('.notification-box')).toBe(card);
      expect(find('.fa-spinner-third')).toBe(spinner);
      expect(find('.notification-box .title').textContent).toBe('AI正在操作');
    };
    report(2, 'start', true);
    unchanged();
    expect(find('button.red')).toBeNull();
    expect(adapter.hasRunningAi()).toBeFalse();
    for (const writing of [true, false]) {
      host.blocklyService.aiOperationWriting = writing;
      host.refreshAiOperationNotice();
      unchanged();
      expect(adapter.hasRunningAi()).toBeFalse();
    }
    report(3, 'continuation');
    unchanged();
    find('button.red').click();
    expect(host.remoteApi.stopActiveTurn).toHaveBeenCalledOnceWith({
      version: 2, scope: 'scope', bridgeInstanceId: 'bridge', sessionId: 'session', turnId: 'continuation',
    });
    report(4, '');
    expect(find('.notification-box')).toBeNull();
    fixture.destroy();
  });
});
