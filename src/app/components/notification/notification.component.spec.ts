import { ChangeDetectorRef } from '@angular/core';
import { fakeAsync, TestBed, tick } from '@angular/core/testing';
import { TranslateModule } from '@ngx-translate/core';
import { BehaviorSubject } from 'rxjs';
import { NoticeService, UiService } from '@core/app-shell/public-api';
import { NotificationComponent } from './notification.component';

describe('NotificationComponent progress animation', () => {
  let component: NotificationComponent;
  let nextFrame: FrameRequestCallback;
  let cancelFrame: jasmine.Spy;

  beforeEach(() => {
    component = new NotificationComponent(
      {} as any,
      { detectChanges: jasmine.createSpy('detectChanges') } as unknown as ChangeDetectorRef,
      {} as any,
    );
    spyOn(performance, 'now').and.returnValue(1000);
    spyOn(window, 'requestAnimationFrame').and.callFake(callback => {
      nextFrame = callback;
      return 1;
    });
    cancelFrame = spyOn(window, 'cancelAnimationFrame');
  });

  afterEach(() => component.ngOnDestroy());

  it('查看详情传递通知自己的日志目标，不依赖终端 PID', () => {
    const ui = Object.create(UiService.prototype) as UiService;
    ui.isMainWindow = true;
    const events = new BehaviorSubject<any>(null);
    ui.actionSubject = events;
    const publish = spyOn(events, 'next').and.callThrough();
    const poll = spyOn(window, 'setInterval');
    const target = { timestamp: 1000, mergeKey: 'notice-error' };
    const notice = new NotificationComponent({} as any, {} as any, ui);
    notice.data = { state: 'error', detail: 'failure', logTarget: target };
    notice.view();
    notice.view();
    expect(ui.terminalIsOpen).toBeTrue();
    expect(publish.calls.allArgs()).toEqual([
      [{ action: 'open', type: 'bottom-sider', data: 'log' }],
      [{ action: 'reveal', type: 'log', data: target }],
      [{ action: 'open', type: 'bottom-sider', data: 'log' }],
      [{ action: 'reveal', type: 'log', data: target }],
    ]);
    expect(poll).not.toHaveBeenCalled();
  });

  it('never goes negative when a shared frame timestamp predates a long render', () => {
    component.startProgressAnimation(100);
    nextFrame(400);
    expect(component.progressValue).toBe(0);
    nextFrame(1000);
    expect(component.progressValue).toBe(0);
    nextFrame(1150);
    expect(component.progressValue).toBe(75);
    nextFrame(1300);
    expect(component.progressValue).toBe(100);
    expect(component.targetProgress).toBe(100);
  });

  it('keeps a decreasing or interrupted progress animation within its endpoints', () => {
    component.progressValue = 100;
    component.startProgressAnimation(0);
    nextFrame(400);
    expect(component.progressValue).toBe(100);
    nextFrame(1150);
    expect(component.progressValue).toBe(25);
    component.startProgressAnimation(50);
    expect(cancelFrame).toHaveBeenCalled();
    nextFrame(1300);
    expect(component.progressValue).toBe(50);
  });

  it('recovers from an invalid starting value and clamps invalid targets', () => {
    for (const initial of [-442, 300, NaN, Infinity]) {
      component.progressValue = initial;
      component.startProgressAnimation(120);
      nextFrame(400);
      expect(component.progressValue).toBeGreaterThanOrEqual(0);
      expect(component.progressValue).toBeLessThanOrEqual(100);
      nextFrame(1300);
      expect(component.progressValue).toBe(100);
    }
    for (const target of [-1, NaN, Infinity]) {
      component.startProgressAnimation(target);
      nextFrame(1300);
      expect(component.progressValue).toBe(0);
    }
  });

  it('renders bounded start, middle and final frames in the real notification template', async () => {
    const stateSubject = new BehaviorSubject<any>(null);
    await TestBed.configureTestingModule({
      imports: [NotificationComponent, TranslateModule.forRoot()],
      providers: [
        { provide: NoticeService, useValue: { stateSubject, restoreOwnedPresentation() {} } },
        { provide: UiService, useValue: {} },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(NotificationComponent);
    fixture.detectChanges();
    stateSubject.next({ state: 'doing', title: 'Download', text: 'Progress' });
    fixture.componentInstance.startProgressAnimation(100);
    // Angular's render scheduler also requests frames. Retain this animation's
    // callback so scheduler callbacks cannot replace the controlled test frame.
    const animateFrame = nextFrame;
    const percent = () => fixture.nativeElement.querySelector('.num-box').textContent.trim();
    animateFrame(400);
    expect(percent()).toBe('0%');
    animateFrame(1150);
    expect(percent()).toBe('75%');
    animateFrame(1300);
    expect(percent()).toBe('100%');
    fixture.destroy();
  });

  it('sizes short/long notices and action buttons without synchronous layout reads during progress updates', async () => {
    const stateSubject = new BehaviorSubject<any>(null);
    await TestBed.configureTestingModule({
      imports: [NotificationComponent, TranslateModule.forRoot()],
      providers: [{provide: NoticeService, useValue: {stateSubject, restoreOwnedPresentation() {}}}, {provide: UiService, useValue: {}}],
    }).compileComponents();
    const fixture = TestBed.createComponent(NotificationComponent);
    fixture.detectChanges();
    const reads = spyOn(Element.prototype, 'getBoundingClientRect').and.callThrough();
    const update = (data: any) => {
      reads.calls.reset(); stateSubject.next(data);
      expect(reads).not.toHaveBeenCalled();
      return fixture.nativeElement.querySelector('.notification-box') as HTMLElement;
    };
    let box = update({state: 'doing', title: 'A', text: 'B', progress: 10});
    expect(box.getBoundingClientRect().width).toBeGreaterThanOrEqual(250);
    expect(box.getBoundingClientRect().width).toBeLessThanOrEqual(252);
    box = update({state: 'doing', title: 'Download', text: 'Long filename '.repeat(40), progress: 20, stop() {}});
    expect(box.getBoundingClientRect().width).toBeLessThanOrEqual(450);
    expect(box.getBoundingClientRect().width).toBeGreaterThanOrEqual(448);
    const text = box.querySelector('.text') as HTMLElement;
    expect(text.scrollWidth).toBeGreaterThan(text.clientWidth);
    box = update({state: 'error', title: 'Error', text: 'Retry', onRetry() {}, detail: 'log'});
    expect(box.querySelectorAll('.btns .btn').length).toBe(3);
    expect(box.getBoundingClientRect().width).toBeLessThanOrEqual(450);
    fixture.destroy();
  });
  it('shows the task-local switch only on error and invokes it only on click', async () => {
    const stateSubject = new BehaviorSubject<any>(null), retry = jasmine.createSpy('retry');
    await TestBed.configureTestingModule({
      imports: [NotificationComponent, TranslateModule.forRoot()],
      providers: [{provide: NoticeService, useValue: {stateSubject, restoreOwnedPresentation() {}}}, {provide: UiService, useValue: {}}],
    }).compileComponents();
    const fixture = TestBed.createComponent(NotificationComponent);
    fixture.detectChanges();
    stateSubject.next({state: 'doing', text: 'cloud', onRetryLocally: retry});
    expect(fixture.nativeElement.querySelector('.retry-locally')).toBeNull();
    stateSubject.next({state: 'error', text: 'gateway failed', onRetryLocally: retry});
    const button = fixture.nativeElement.querySelector('button.retry-locally');
    expect(button.textContent).toContain('CLOUD_BUILD.SWITCH_TO_LOCAL');
    expect(retry).not.toHaveBeenCalled(); button.click();
    expect(retry).toHaveBeenCalledTimes(1);
    stateSubject.next({state: 'error', text: 'local compiler error'});
    expect(fixture.nativeElement.querySelector('.retry-locally')).toBeNull();
    fixture.destroy();
  });

  it('invokes a scoped AI action on click without using the generic log handoff', async () => {
    const stateSubject = new BehaviorSubject<any>(null), onAiProcess = jasmine.createSpy('AI action');
    const openAndSendToChat = jasmine.createSpy('generic log handoff');
    const ensureNotificationAiLogin = jasmine.createSpy('login gate').and.resolveTo(false);
    await TestBed.configureTestingModule({
      imports: [NotificationComponent, TranslateModule.forRoot()],
      providers: [{ provide: NoticeService, useValue: { stateSubject, restoreOwnedPresentation() {} } },
        { provide: UiService, useValue: { openAndSendToChat, ensureNotificationAiLogin } }],
    }).compileComponents();
    const fixture = TestBed.createComponent(NotificationComponent);
    fixture.detectChanges();
    stateSubject.next({ state: 'error', title: 'Save failed', detail: 'original diagnostic', onAiProcess });
    expect(onAiProcess).not.toHaveBeenCalled();
    fixture.nativeElement.querySelector('button.ai-process').click();
    await fixture.whenStable();
    expect(ensureNotificationAiLogin).toHaveBeenCalledTimes(1);
    expect(onAiProcess).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('button.ai-process')).not.toBeNull();
    ensureNotificationAiLogin.and.resolveTo(true);
    fixture.nativeElement.querySelector('button.ai-process').click();
    await fixture.whenStable();
    expect(onAiProcess).toHaveBeenCalledTimes(1);
    expect(openAndSendToChat).not.toHaveBeenCalled();
    stateSubject.next({ state: 'error', title: 'Directory replaced', detail: 'original diagnostic', allowAiProcess: false });
    expect(fixture.nativeElement.querySelector('button.ai-process')).toBeNull();
    await fixture.componentInstance.sendAI();
    expect(openAndSendToChat).not.toHaveBeenCalled();
    fixture.destroy();
  });

});

describe('NotificationComponent owned notice lifecycle', () => {
  let notices: NoticeService;

  beforeEach(async () => {
    notices = new NoticeService({ update() {} } as any);
    await TestBed.configureTestingModule({
      imports: [NotificationComponent, TranslateModule.forRoot()],
      providers: [
        { provide: NoticeService, useValue: notices },
        { provide: UiService, useValue: {} },
      ],
    }).compileComponents();
  });

  it('paints preparation directly and keeps later progress visible in the same panel', async () => {
    const fixture = TestBed.createComponent(NotificationComponent);
    fixture.detectChanges();
    const prep = notices.beginPreparation({ title: 'Preparing build', state: 'doing', showProgress: false })!;
    const panel = fixture.nativeElement.querySelector('.notification-box');
    expect(panel.textContent).toContain('Preparing build');
    expect(panel.classList.contains('animate__fadeInRight')).toBeFalse();
    await prep.painted;
    notices.update({ title: 'Compiling', state: 'doing', progress: 25 });
    prep.close();
    expect(panel.textContent).toContain('Compiling');
    expect(panel.classList.contains('animate__fadeInRight')).toBeFalse();
    notices.clear();
    notices.update({ title: 'Other notification', state: 'done' });
    expect(fixture.nativeElement.querySelector('.notification-box').classList.contains('animate__fadeInRight')).toBeTrue();
    fixture.destroy();
  });

  it('renders the same running owner and Stop action after the editor view is recreated', () => {
    const stop = jasmine.createSpy('stop');
    notices.updateOwned('running-owner', {
      title: 'AI正在操作', state: 'doing', stop, closable: false, showProgress: false,
    });
    const current = notices.data;
    const first = TestBed.createComponent(NotificationComponent);
    first.detectChanges();
    expect(first.nativeElement.querySelector('.notification-box .title').textContent).toBe('AI正在操作');
    first.destroy();

    const next = TestBed.createComponent(NotificationComponent);
    next.detectChanges();
    expect(next.nativeElement.querySelector('.notification-box .title').textContent).toBe('AI正在操作');
    expect(notices.data).toBe(current);
    expect(stop).not.toHaveBeenCalled();
    next.nativeElement.querySelector('.btn.red').click();
    expect(stop).toHaveBeenCalledTimes(1);
    notices.clearOwned('running-owner');
    expect(next.nativeElement.querySelector('.notification-box')).toBeNull();
    next.destroy();

    const settled = TestBed.createComponent(NotificationComponent);
    settled.detectChanges();
    expect(settled.nativeElement.querySelector('.notification-box')).toBeNull();
    settled.destroy();
  });

  it('does not resurrect a closed owned result that has no owner dismissal callback', () => {
    const first = TestBed.createComponent(NotificationComponent);
    first.detectChanges();
    notices.updateOwned('finished-owner', { title: 'Finished result', state: 'done', showProgress: false });
    first.nativeElement.querySelector('.close').click();
    first.destroy();
    expect(notices.data.title).toBe('Finished result');

    const next = TestBed.createComponent(NotificationComponent);
    next.detectChanges();
    expect(next.nativeElement.querySelector('.notification-box')).toBeNull();
    next.destroy();
  });

  it('reveals a queued error after the foreground compile result closes', fakeAsync(() => {
    const fixture = TestBed.createComponent(NotificationComponent);
    fixture.detectChanges();
    notices.update({ title: 'Compiling', state: 'doing', stop() {}, showProgress: false });
    expect(notices.updateOwned('auto-save', { title: 'Auto save failed', state: 'error' })).toBeFalse();
    expect(fixture.nativeElement.querySelector('.notification-box .title').textContent).toBe('Compiling');
    notices.update({ title: 'Compile completed', state: 'done' });
    fixture.nativeElement.querySelector('.close').click();
    tick(500);
    expect(fixture.nativeElement.querySelector('.notification-box .title').textContent).toBe('Auto save failed');
    fixture.destroy();
  }));

  it('keeps details and local retry visible when AI repair cannot start', () => {
    const fixture = TestBed.createComponent(NotificationComponent);
    fixture.detectChanges();
    const onAiProcess = jasmine.createSpy('AI repair'), onRetryLocally = jasmine.createSpy('local retry');
    const logTarget = { mergeKey: 'original-compile-diagnosis' };
    notices.update({ title: 'Compile failed', text: 'Workspace unavailable', detail: 'original compiler error',
      state: 'error', onAiProcess, onRetryLocally, logTarget, sendToLog: false });
    notices.updateAiProcessError(onAiProcess, 'Update aily Chat to open project repair');
    expect(fixture.nativeElement.querySelector('.text').textContent).toContain('Update aily Chat');
    expect(fixture.nativeElement.querySelector('button.ai-process')).not.toBeNull();
    fixture.nativeElement.querySelector('button.retry-locally').click();
    expect(onRetryLocally).toHaveBeenCalledTimes(1);
    expect(notices.data.detail).toBe('original compiler error');
    expect(notices.data.logTarget).toBe(logTarget);
    fixture.destroy();
  });

  it('restores the live owner covered by a load error and clears that presentation when the owner settles', () => {
    const stop = jasmine.createSpy('stop');
    const running = { title: 'AI正在操作', state: 'doing', stop, closable: false, showProgress: false };
    notices.updateOwned('running-owner', running);
    const first = TestBed.createComponent(NotificationComponent);
    first.detectChanges();
    notices.update({ title: '加载项目失败', state: 'error', showProgress: false });
    expect(first.nativeElement.querySelector('.notification-box .title').textContent).toBe('加载项目失败');
    first.destroy();

    const next = TestBed.createComponent(NotificationComponent);
    next.detectChanges();
    expect(next.nativeElement.querySelector('.notification-box .title').textContent).toBe('AI正在操作');
    expect(notices.data).toBe(running);
    expect(stop).not.toHaveBeenCalled();
    next.nativeElement.querySelector('.btn.red').click();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(notices.clearOwned('running-owner')).toBeTrue();
    expect(next.nativeElement.querySelector('.notification-box')).toBeNull();
    next.destroy();

    const settled = TestBed.createComponent(NotificationComponent);
    settled.detectChanges();
    expect(settled.nativeElement.querySelector('.notification-box')).toBeNull();
    settled.destroy();
  });
});
