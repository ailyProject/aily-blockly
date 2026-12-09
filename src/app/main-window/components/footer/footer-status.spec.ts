import { fakeAsync, TestBed, tick } from '@angular/core/testing';
import { BehaviorSubject, Subject } from 'rxjs';
import { TranslateModule } from '@ngx-translate/core';
import { NoticeService, UiService, UpdateService } from '@core/app-shell/public-api';
import { LogService } from '@core/platform/public-api';
import { NotificationComponent } from '../../../components/notification/notification.component';
import { FooterComponent } from './footer.component';

describe('footer transient save status', () => {
  function fixture() {
    const footer: any = Object.create(FooterComponent.prototype);
    footer.cd = { detectChanges() {} }; return footer;
  }

  it('honors the autosave status duration without changing the shared event', fakeAsync(() => {
    const footer = fixture(), event = { state: 'done', text: 'Auto save succeeded', timeout: 3000 };
    footer.changeState(event); tick(2999); expect(footer.actionData.text).toBe(event.text);
    tick(1); expect(footer.actionData).toBeNull(); expect(event.timeout).toBe(3000);
  }));

  it('does not let a completed save timer clear a newer long-running task', fakeAsync(() => {
    const footer = fixture(); footer.changeState({ state: 'done', text: 'Auto save succeeded', timeout: 3000 });
    tick(1000); footer.changeState({ state: 'doing', text: 'Building' }); tick(10000);
    expect(footer.actionData.text).toBe('Building');
  }));
  it('clears only the background save that owns the status', fakeAsync(() => {
    const footer = fixture();
    footer.changeState({ owner: 'project-auto-save', state: 'doing', text: 'Auto saving' });
    tick(15000); expect(footer.actionData.state).toBe('doing');
    footer.changeState({ owner: 'project-auto-save', state: '', text: '' });
    expect(footer.actionData).toBeNull();
    footer.changeState({ state: 'doing', text: 'Building' });
    footer.changeState({ owner: 'project-auto-save', state: '', text: '' });
    expect(footer.actionData.text).toBe('Building');
  }));

});

describe('workspace warning presentation', () => {
  it('keeps one visible alert, reopens its original actions and clears it only for the saved project', fakeAsync(() => {
    const log = new LogService();
    const notices = new NoticeService(log);
    const stateSubject = new Subject();
    const onRetry = jasmine.createSpy('retry');
    const onAiProcess = jasmine.createSpy('repair');
    const onClose = jasmine.createSpy('release actions');
    const openLog = jasmine.createSpy('open original log');
    TestBed.configureTestingModule({
      imports: [FooterComponent, NotificationComponent, TranslateModule.forRoot()],
      providers: [
        { provide: NoticeService, useValue: notices },
        { provide: UiService, useValue: { stateSubject, openLog, ensureNotificationAiLogin: async () => true } },
        { provide: UpdateService, useValue: {
          updateStatus: new BehaviorSubject(''),
          updateProgress: new BehaviorSubject(0),
          activeUpdateInfo: new BehaviorSubject(undefined),
        } },
      ],
    });
    const card = TestBed.createComponent(NotificationComponent);
    card.componentRef.setInput('trackWorkspaceNotice', true);
    card.detectChanges();
    const footer = TestBed.createComponent(FooterComponent);
    footer.componentRef.setInput('projectPath', '/linkbit');
    footer.detectChanges();
    const warning = () => footer.nativeElement.querySelector('button.project-warning-indicator') as HTMLButtonElement;
    const status = () => footer.nativeElement.querySelector('[role="status"]') as HTMLElement;
    const panel = () => card.nativeElement.querySelector('.notification-box') as HTMLElement;
    const close = () => { panel().querySelector<HTMLElement>('.close').click(); tick(500); footer.detectChanges(); };

    stateSubject.next({ state: 'error', text: 'Independent footer failure' });
    expect(status().textContent).toContain('Independent footer failure');
    notices.update({ state: 'error', projectPath: '/linkbit', title: 'Missing library',
      detail: 'Original npm diagnosis', onRetry, onAiProcess, onClose });
    const original = notices.data;
    footer.detectChanges();
    expect(status()).toBeNull();
    expect(warning()).toBeNull();
    stateSubject.next({ state: 'doing', text: 'Independent task in progress' });
    expect(status().textContent).toContain('Independent task in progress');
    close();
    expect(panel()).toBeNull();
    expect(warning()).not.toBeNull();
    stateSubject.next({ state: 'warn', text: 'Independent footer warning' });
    expect(status()).toBeNull();
    warning().click();
    footer.detectChanges();
    expect(warning()).toBeNull();
    expect(panel().textContent).toContain('Missing library');
    card.componentInstance.view();
    card.componentInstance.onRetryClick();
    panel().querySelector<HTMLButtonElement>('.ai-process').click();
    tick();
    expect(openLog).toHaveBeenCalledOnceWith(original.logTarget);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onAiProcess).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(log.list).toEqual([original.logTarget!]);

    close();
    notices.acknowledgeProjectSave('/uno');
    footer.detectChanges();
    expect(warning()).not.toBeNull();
    notices.acknowledgeProjectSave('/linkbit');
    footer.detectChanges();
    expect(warning()).toBeNull();
    expect(status().textContent).toContain('Independent footer warning');
    card.destroy();
    footer.destroy();
  }));
});
