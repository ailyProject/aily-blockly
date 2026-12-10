import { ChangeDetectorRef, Component, Input, Optional, TemplateRef, ViewChild, ViewContainerRef } from '@angular/core';
import { Overlay, type OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import { NzProgressModule } from 'ng-zorro-antd/progress';
import { CommonModule } from '@angular/common';
import { NoticeOptions, NoticeService, UiService } from '@core/app-shell/public-api';
import { TranslateModule } from '@ngx-translate/core';
import { Subscription } from 'rxjs';

@Component({
  selector: 'app-notification',
  imports: [
    NzProgressModule,
    CommonModule,
    TranslateModule
  ],
  templateUrl: './notification.component.html',
  styleUrl: './notification.component.scss'
})
export class NotificationComponent {

  @Input() workspaceOrigin?: HTMLElement;
  @Input() trackWorkspaceNotice = false;
  @ViewChild('card', { static: true }) private card?: TemplateRef<{ onWorkspaceOverlay: boolean }>;
  protected workspaceOverlay?: OverlayRef;

  data: NoticeOptions;
  isClosable = true;

  willClose = false;
  animateEntrance = true;

  progressValue = 0; // 显示的当前进度值
  targetProgress = 0; // 目标进度值
  animationFrameId: number | undefined; // 动画帧ID
  animationDuration = 300; // 动画持续时间（毫秒）
  // 通知重建或更新时释放旧订阅、关闭定时器，避免旧任务把新进度弹窗关闭。
  private noticeSubscription?: Subscription;
  private closeTimer?: ReturnType<typeof setTimeout>;
  private presentation?: NoticeOptions;
  private workspaceResize?: ResizeObserver;

  constructor(
    private noticeService: NoticeService,
    private cd: ChangeDetectorRef,
    private uiService: UiService,
    @Optional() private overlay?: Overlay,
    @Optional() private viewContainer?: ViewContainerRef,
  ) { }

  timer;

  ngOnInit(): void {
    this.noticeSubscription = this.noticeService.stateSubject.subscribe(data => this.showNotice(data));
    // Editor reload replaces this view without changing its operation owner.
    // Restore only its live presentation, without repeating work or logs.
    if (!this.noticeService.restoreOwnedPresentation() && this.noticeService.data?.state === 'error') {
      this.showNotice(this.noticeService.data);
    }
    if (this.workspaceOrigin) {
      this.noticeSubscription.add(this.uiService.projectSettingsOpen$.subscribe(open => {
        if (open) this.showOverProjectSettings();
        else this.closeWorkspaceOverlay();
        this.cd.markForCheck();
      }));
    }
  }

  private showNotice(data: NoticeOptions): void {
    // An update to the same notice during its exit animation must not reopen it.
    if (this.willClose && this.presentation === data) return;
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.closeTimer = undefined;
    if (!this.data || this.willClose) this.animateEntrance = true;
    if (data?.preparationId) this.animateEntrance = false;
    this.willClose = false;

    const closable = data ? (data.closable ?? data.state !== 'doing') : true;
    this.isClosable = closable;
    this.presentation = data;
    if (this.trackWorkspaceNotice) this.noticeService.setWorkspaceNotice(data);
    this.data = data ? { ...data, closable, showProgress: data.showProgress !== false,
      text: data.text ? this.cleanAnsi(data.text) : data.text } : data;

    // 如果有进度值，启动进度动画
    if (this.data && this.data.progress !== undefined) {
      this.startProgressAnimation(this.data.progress);
    }

    if (this.timer) {
      clearTimeout(this.timer);
    }
    if (this.data?.setTimeout) {
      this.timer = setTimeout(() => {
        this.close();
      }, this.data.setTimeout);
    }
    // 尺寸交给 CSS 计算，进度更新时不再同步测量整个 Blockly 工作区。
    this.cd.detectChanges();
    this.workspaceOverlay?.updatePosition();
  }

  ngOnDestroy(): void {
    this.noticeSubscription?.unsubscribe();
    if (this.trackWorkspaceNotice && this.presentation) this.noticeService.hideWorkspaceNotice(this.presentation);
    this.closeWorkspaceOverlay();
    if (this.animationFrameId !== undefined) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = undefined;
    }
    if (this.timer) {
      clearTimeout(this.timer);
    }
    if (this.closeTimer) clearTimeout(this.closeTimer);
  }

  private showOverProjectSettings(): void {
    if (!this.workspaceOrigin || !this.overlay || !this.viewContainer || !this.card || this.workspaceOverlay) return;
    const positionStrategy = this.overlay.position()
      .flexibleConnectedTo(this.workspaceOrigin)
      .withFlexibleDimensions(false)
      .withPush(false)
      .withPositions([
        { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'bottom', offsetX: -16, offsetY: -16 },
      ]);
    const overlay = this.overlay.create({ positionStrategy, scrollStrategy: this.overlay.scrollStrategies.reposition() });
    this.workspaceOverlay = overlay;
    // The Settings modal already owns its backdrop and Escape handling. The
    // card joins its overlay stack without its own backdrop or keyboard listener.
    overlay.attach(new TemplatePortal(this.card, this.viewContainer, { onWorkspaceOverlay: true }));
    if (typeof ResizeObserver !== 'undefined') {
      this.workspaceResize = new ResizeObserver(() => overlay.updatePosition());
      this.workspaceResize.observe(this.workspaceOrigin);
      this.workspaceResize.observe(overlay.overlayElement);
    }
  }

  private closeWorkspaceOverlay(): void {
    this.workspaceResize?.disconnect();
    this.workspaceResize = undefined;
    const overlay = this.workspaceOverlay;
    this.workspaceOverlay = undefined;
    overlay?.dispose();
  }

  close(manual = false) {
    if (this.closeTimer) return;
    const closing = this.data;
    const presentation = this.presentation;
    const projectPath = presentation?.projectPath;
    const keepWarning = !!(this.trackWorkspaceNotice && projectPath && (manual
      ? this.noticeService.rememberProjectWarning(projectPath, presentation)
      : this.noticeService.isRememberedWarning(projectPath, presentation)));
    if (!keepWarning) closing?.onClose?.();
    if (this.data !== closing) return; // Owner dismissal may reveal another current notice.
    if (this.timer) clearTimeout(this.timer);
    this.willClose = true;
    this.closeTimer = setTimeout(() => {
      this.closeTimer = undefined;
      this.data = null;
      this.willClose = false;
      this.presentation = undefined;
      this.cd.detectChanges();
      if (presentation) {
        if (this.trackWorkspaceNotice) this.noticeService.hideWorkspaceNotice(presentation);
        if (keepWarning) this.noticeService.finishWarningDismissal(presentation);
        else this.noticeService.revealOwnedAfterClose(presentation);
      }
    }, 500);
  }

  // 开始进度动画
  startProgressAnimation(targetValue: number): void {
    targetValue = this.clampProgress(targetValue);
    // 相同进度的日志或状态重放不重启动画，防止高频输出使显示值一直落后。
    if (targetValue === this.targetProgress
      && (this.animationFrameId !== undefined || this.progressValue === targetValue)) return;

    // 取消之前的动画帧
    if (this.animationFrameId !== undefined) {
      cancelAnimationFrame(this.animationFrameId);
    }

    const startValue = this.clampProgress(this.progressValue);
    const startTime = performance.now();
    const endValue = targetValue;

    // 动画函数
    const animateProgress = (currentTime: number) => {
      this.animationFrameId = undefined;
      const elapsedTime = currentTime - startTime;
      // 同一帧内的工作区渲染可能晚于帧时间戳，需限制下界，避免进度倒退到负数。
      const progress = Math.max(0, Math.min(elapsedTime / this.animationDuration, 1));

      // 计算当前值（使用缓动函数使动画更平滑）
      this.progressValue = this.clampProgress(
        Math.round(startValue + (endValue - startValue) * this.easeOutQuad(progress))
      );
      this.cd.detectChanges();

      // 如果动画未完成，则继续请求动画帧
      if (progress < 1) {
        this.animationFrameId = requestAnimationFrame(animateProgress);
      } else {
        this.progressValue = endValue; // 确保最终值准确
        this.targetProgress = endValue;
      }
    };

    // 保存目标值并启动动画
    this.targetProgress = targetValue;
    this.animationFrameId = requestAnimationFrame(animateProgress);
  }

  // 缓动函数，使动画更自然
  private clampProgress(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(100, Math.floor(value)));
  }

  easeOutQuad(t: number): number {
    return t * (2 - t);
  }

  stop() {
    this.data.stop();
  }

  /** 通知条「重试」：由业务注入 onRetry（须自行幂等/防并发） */
  onRetryClick() {
    this.data?.onRetry?.();
  }

  view() {
    this.uiService.openLog(this.data?.logTarget);
  }

  // 清除 ANSI 格式化字符，先移除 SGR 颜色序列，再清除残留 ESC 字符
  private cleanAnsi(text: string): string {
    if (!text) return '';
    return text.replace(/\x1b\[[\d;]*m/g, '').replace(/\x1b/g, '');
  }

  private cleanLogContent(text: string): string {
    if (!text) return '';
    let cleaned = this.cleanAnsi(text);
    cleaned = cleaned.replace(/^\s*\[(ERROR|INFO|WARN|WARNING|DEBUG|TRACE|FATAL)\]\s*/gim, '');
    return cleaned;
  }

  async sendAI() {
    if (this.data?.allowAiProcess === false) return;
    const presentation = this.presentation;
    if (!await this.uiService.ensureNotificationAiLogin() || presentation !== this.presentation) return;
    if (this.data?.onAiProcess) {
      this.data.onAiProcess();
      return;
    }
    const detail = this.cleanLogContent(this.data?.detail || '');
    this.uiService.openAndSendToChat(`log:\n${detail}`, {
      sender: 'NotificationComponent',
      type: 'log'
    });
  }

}
