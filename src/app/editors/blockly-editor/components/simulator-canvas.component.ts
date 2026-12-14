import { Component, ElementRef, NgZone, OnDestroy, inject, signal } from '@angular/core';
import { OverlayContainer } from '@angular/cdk/overlay';
import { NzMessageService } from 'ng-zorro-antd/message';
import { Subscription } from 'rxjs';

import { ProjectService } from '@domain/project/public-api';
import {
  BrowserCanvas, SubappBrowserSurfaceService, SubappWorkspaceHostProviderService,
  measureBrowserSurface,
} from '@integration/subapps/public-api';

@Component({
  selector: 'app-simulator-canvas',
  host: { '[class.active]': 'active', '[attr.aria-busy]': 'loading()' },
  template: '@if (loading()) { <i class="fa-light fa-spinner-third fa-spin" role="status"></i> }',
  styles: [`
    :host {
      position: absolute;
      inset: 0;
      visibility: hidden;
      display: grid;
      place-items: center;
      color: var(--aily-text-secondary);
      background: var(--aily-bg-primary);
      font-size: 24px;
    }

    :host.active { visibility: visible; }
  `],
})
export class SimulatorCanvasComponent implements BrowserCanvas, OnDestroy {
  readonly toolId = 'simulator';
  readonly loading = signal(false);
  private readonly selected = signal(false);
  private readonly element = inject(ElementRef<HTMLElement>).nativeElement;
  private readonly surfaces = inject(SubappBrowserSurfaceService);
  private readonly providers = inject(SubappWorkspaceHostProviderService);
  private readonly overlays = inject(OverlayContainer);
  private readonly message = inject(NzMessageService);
  private readonly zone = inject(NgZone);
  private readonly workspaceChanges: Subscription;
  private readonly removeReturnListener?: () => void;
  private readonly resize = new ResizeObserver(() => this.schedule());
  private readonly popups = new MutationObserver(() => this.schedule());
  private frame = 0;
  private opening?: Promise<void>;

  get active() { return this.selected(); }

  constructor() {
    this.surfaces.canvas = this;

    this.workspaceChanges = inject(ProjectService).currentProjectPath$.subscribe(path => {
      const view = this.surfaces.getWindow(this.toolId);
      if (view && view.workspace !== path) this.close();
    });

    this.removeReturnListener = window['ipcRenderer']?.on('subapp-return-to-canvas', async (_event, connectionId) => {
      const view = this.surfaces.getWindow(this.toolId);
      if (!view || view.closing || (await view.ready).connectionId !== connectionId) return;

      this.zone.run(() => void this.show().catch(error => this.message.error(error.message)));
    });
  }

  show(): Promise<void> {
    if (this.active) return this.opening ?? Promise.resolve();

    this.selected.set(true);
    this.opening ??= this.mount().finally(() => {
      this.loading.set(false);
      this.opening = undefined;
    });

    return this.opening;
  }

  private async mount(): Promise<void> {
    const workspace = this.providers.readBrowserSurfaceWorkspace(this.toolId);
    this.loading.set(true);

    try {
      if (!workspace) throw new Error('请等待工程加载完成');

      const view = await this.surfaces.openWindow(this.toolId, false);
      await view.ready;
      if (!this.active || view.closing || view.workspace !== workspace) return;

      await view.embed(this.geometry());

      if (this.active) {
        this.observe();
        this.schedule();
      }
    } catch (error) {
      this.hide();
      throw error;
    }
  }

  hide(): void {
    if (!this.active) return;

    this.selected.set(false);
    this.resize.disconnect();
    this.popups.disconnect();
    document.removeEventListener('visibilitychange', this.schedule);
    cancelAnimationFrame(this.frame);
    this.frame = 0;

    void this.update();
  }

  ngOnDestroy(): void {
    this.workspaceChanges.unsubscribe();
    this.removeReturnListener?.();
    this.surfaces.canvas = undefined;
    this.close();
  }

  private close(): void {
    this.hide();
    void this.surfaces.getWindow(this.toolId)?.close().catch(error => this.message.error(error.message));
  }

  private observe(): void {
    this.resize.observe(this.element);
    document.addEventListener('visibilitychange', this.schedule);

    // Angular menus and modal backdrops cannot paint over a native child view.
    const header = document.querySelector('app-header');
    if (header) this.popups.observe(header, { childList: true });
    this.popups.observe(this.overlays.getContainerElement(), { childList: true });
  }

  private geometry() {
    const covered = document.querySelector('app-header > app-menu, .cdk-overlay-backdrop');
    return measureBrowserSurface(this.element, this.active && !covered);
  }

  private readonly schedule = () => {
    if (!this.active || this.frame) return;

    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      void this.update();
    });
  };

  private async update(): Promise<void> {
    const view = this.surfaces.getWindow(this.toolId);
    if (!view || view.closing) return;

    try {
      await view.update(this.geometry());
    } catch (error) {
      this.message.error(error.message);
    }
  }
}
