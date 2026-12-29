import {
  AfterViewInit,
  ChangeDetectorRef,
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  OnInit,
  ViewChild,
  isDevMode
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { NzToolTipModule } from 'ng-zorro-antd/tooltip';
import { NzMessageService } from 'ng-zorro-antd/message';
import { NzModalService } from 'ng-zorro-antd/modal';
import Sortable from 'sortablejs';
import { ToolContainerComponent } from '../../components/tool-container/tool-container.component';
import { SubWindowComponent } from '../../components/sub-window/sub-window.component';
import { OperationFailureNoticeService, UiService } from '@core/app-shell/public-api';
import { ProjectService } from '@domain/project/public-api';
import {
  APP_STORE_ZONES,
  AppItem,
  AppPlacementZone,
  AppStoreZone
} from './app-store.config';
import { AppStoreService } from './app-store.service';
import { Subscription } from 'rxjs';
import { ConfigService, ToolI18nService } from '@core/preferences/public-api';
import {
  SubappManagerService,
  ChildToolProcessService,
  ChildAppHostRegistryService,
  CoderEditorUpdateService,
  subappNeedsRestart,
} from '@integration/subapps/public-api';
import { MainUiAutomationService } from '@integration/automation/public-api';
import { resolveSubappMoreMenuPosition } from './subapp-more-menu-layout';
import type { SubappMoreMenuPosition } from './subapp-more-menu-layout';
import { AILY_CODER_EDITOR_SUBAPP_ID } from '../../configs/required-subapp.config';
import { getChildToolConfig } from '../../configs/tool.config';
import { isNewerVerifiedBlocklyChat } from '../subapp-runtime-version';

@Component({
  selector: 'app-app-store',
  imports: [
    ToolContainerComponent,
    SubWindowComponent,
    CommonModule,
    TranslateModule,
    NzToolTipModule
  ],
  templateUrl: './app-store.component.html',
  styleUrl: './app-store.component.scss'
})
export class AppStoreComponent implements OnInit, AfterViewInit, OnDestroy {
  currentUrl = '';
  windowInfo = 'MENU.APP_STORE';
  zones: AppStoreZone[] = APP_STORE_ZONES;

  headerZoneApps: AppItem[] = [];
  catalogApps: AppItem[] = [];
  catalogLoading = true;
  catalogError = '';
  catalogWarning = '';
  installRoot = '';
  pendingCatalogId = '';
  pendingProgress = 0;
  checkingCatalogId = '';
  confirmUninstallCatalogId = '';
  openMoreCatalogId = '';
  subappMoreMenuPosition: SubappMoreMenuPosition | null = null;

  private visibleCatalogIds: string[] = [];
  private sortables: Sortable[] = [];
  private layoutSubscription?: Subscription;
  private catalogSubscription?: Subscription;
  private progressSubscription?: Subscription;
  private runtimeSubscription?: Subscription;
  private runningVersions?: ReadonlyMap<string, string>;
  private confirmUninstallTimer?: ReturnType<typeof setTimeout>;
  private isDraggingToolbarApp = false;
  private activeSubappVersions = new Map<string, string>();

  @ViewChild('headerZone') headerZone?: ElementRef<HTMLElement>;

  constructor(
    private uiService: UiService,
    private router: Router,
    private appStoreService: AppStoreService,
    private projectService: ProjectService,
    private cdr: ChangeDetectorRef,
    private toolI18n: ToolI18nService,
    private subappManager: SubappManagerService,
    private childToolProcess: ChildToolProcessService,
    private coderEditorUpdates: CoderEditorUpdateService,
    private mainUiAutomation: MainUiAutomationService,
    private childHostRegistry: ChildAppHostRegistryService,
    private message: NzMessageService,
    private modal: NzModalService,
    private translate: TranslateService,
    private configService: ConfigService,
    private operationFailures: OperationFailureNoticeService,
  ) { }

  ngOnInit(): void {
    this.runtimeSubscription = this.childToolProcess.runtimeStates$.subscribe(() => {
      this.cdr.markForCheck();
    });
    this.runtimeSubscription.add(this.childToolProcess.observeRunningVersions().subscribe(versions => {
      this.runningVersions = versions;
      this.cdr.markForCheck();
    }));
    void this.initTool();
  }

  private async initTool(): Promise<void> {
    await this.toolI18n.load('app-store');
    this.currentUrl = this.router.url;
    this.refreshApps();
    this.layoutSubscription = this.appStoreService.layout$.subscribe(() => {
      this.refreshApps();
      this.cdr.markForCheck();
    });
    this.catalogSubscription = this.subappManager.state$.subscribe((state) => {
      this.catalogLoading = state.loading;
      this.catalogError = state.error || '';
      this.catalogWarning = state.warning || '';
      this.installRoot = state.installRoot;
      this.cdr.markForCheck();
    });
    this.progressSubscription = this.subappManager.progress$.subscribe((progress) => {
      if (!progress || progress.id !== this.pendingCatalogId) {
        if (!this.pendingCatalogId) {
          this.pendingProgress = 0;
        }
        this.cdr.markForCheck();
        return;
      }
      this.pendingProgress = Math.max(this.pendingProgress, Math.round(progress.percent || 0));
      this.cdr.markForCheck();
    });
  }

  ngAfterViewInit(): void {
    setTimeout(() => this.initSortables(), 0);
  }

  ngOnDestroy(): void {
    this.layoutSubscription?.unsubscribe();
    this.catalogSubscription?.unsubscribe();
    this.progressSubscription?.unsubscribe();
    this.runtimeSubscription?.unsubscribe();
    this.sortables.forEach(sortable => sortable.destroy());
    this.sortables = [];
    this.closeSubappMore();
  }

  getZoneApps(zone: AppPlacementZone): AppItem[] {
    return this.headerZoneApps;
  }

  getZoneRef(zone: AppPlacementZone): ElementRef<HTMLElement> | undefined {
    return this.headerZone;
  }

  emptySlots(zone: AppPlacementZone): number[] {
    const count = this.appStoreService.getZoneLimit(zone) - this.getZoneApps(zone).length;
    return count > 0 ? Array.from({ length: count }, (_, index) => index) : [];
  }

  isPinned(app: AppItem, zone: AppPlacementZone): boolean {
    return this.appStoreService.isAppInZone(zone, app.id);
  }

  isZoneFull(zone: AppPlacementZone): boolean {
    return this.appStoreService.getZoneIds(zone).length >= this.appStoreService.getZoneLimit(zone);
  }

  toggleZone(app: AppItem, zone: AppPlacementZone): void {
    if (app.lock || app.extension) {
      return;
    }

    if (this.isPinned(app, zone)) {
      this.appStoreService.removeAppFromZone(zone, app.id);
      return;
    }

    this.appStoreService.addAppToZone(zone, app.id);
  }

  removeFromZone(app: AppItem, zone: AppPlacementZone): void {
    if (app.lock || app.extension) {
      return;
    }

    this.appStoreService.removeAppFromZone(zone, app.id);
  }

  openApp(app: AppItem): void {
    if (app.subapp?.uninstalling) {
      void this.runSubappAction('uninstall', app);
      return;
    }
    if (app.subapp && !app.subapp.installed) {
      this.installSubapp(app);
      return;
    }
    if (app.extension) {
      return;
    }
    const toolName = app.data?.data;
    if (toolName) {
      this.uiService.openTool(toolName);
    }
  }

  openToolbarApp(app: AppItem): void {
    if (this.isDraggingToolbarApp) {
      return;
    }

    this.openApp(app);
  }

  resetToDefault(): void {
    this.appStoreService.resetToDefault();
  }

  refreshCatalog(): void {
    if (this.catalogLoading || this.pendingCatalogId || this.checkingCatalogId) return;
    void this.subappManager.refresh(true);
  }

  private installSubapp(app: AppItem): void {
    if (this.isSubappPending(app)) return;
    this.clearUninstallConfirmation();
    void this.runSubappAction('install', app);
  }

  runSubappMenuAction(app: AppItem): void {
    const catalogId = app.subapp?.catalogId;
    if (!catalogId || !app.subapp?.installed || this.pendingCatalogId || this.checkingCatalogId) return;

    const updateStatus = app.subapp.updateStatus;
    if (this.isSubappRestartRequired(app)) {
      this.closeSubappMore();
      this.confirmSubappRestart(app);
      return;
    }
    if (!app.subapp.updatePolicy && app.subapp.updateAvailable) {
      this.closeSubappMore();
      this.startSubappUpdate(app);
      return;
    }

    if (updateStatus.state === 'ready' || updateStatus.ready === true) {
      this.closeSubappMore();
      this.startSubappUpdate(app);
      return;
    }

    if (updateStatus.state === 'failed') {
      this.closeSubappMore();
      void this.retrySubappUpdateDownload(app);
      return;
    }

    if (updateStatus.state === 'available' || updateStatus.state === 'downloading') {
      return;
    }

    this.closeSubappMore();
    void this.checkSubappUpdateFromCatalog(catalogId);
  }

  isSubappActive(app: AppItem): boolean {
    if (!app.subapp?.installed) {
      return false;
    }
    return app.extension
      ? this.isExtensionProcessRunning(app)
      : this.uiService.isToolOpen(app.id);
  }

  isExtensionOpenDisabled(app: AppItem): boolean {
    return app.extension === true && app.subapp?.installed !== false;
  }

  isExtensionProcessRunning(app: AppItem): boolean {
    return app.extension === true
      && this.childToolProcess.getRuntimeSnapshot(app.id).running;
  }

  isCoderEditorExtension(app: AppItem): boolean {
    return app.extension === true && app.id === AILY_CODER_EDITOR_SUBAPP_ID;
  }

  isSubappUninstallBlocked(app: AppItem): boolean {
    return (app.id === AILY_CODER_EDITOR_SUBAPP_ID
      || app.subapp?.catalogId === AILY_CODER_EDITOR_SUBAPP_ID)
      && this.configService.isCoderProduct()
      && !!this.projectService.currentProjectPath;
  }

  requiresClientRestart(app: AppItem): boolean {
    return app.extension === true && !this.isCoderEditorExtension(app);
  }

  getExtensionProcessInfo(app: AppItem): { port?: number; pid?: number } | null {
    return app.extension === true
      ? this.childToolProcess.getRuntimeSnapshot(app.id).hostInfo
      : null;
  }

  getSubappDisplayVersion(app: AppItem): string {
    if (!this.runningVersions) {
      const runtime = this.childToolProcess.getRuntimeSnapshot(app.id);
      if (runtime.running && runtime.version) return runtime.version;
    }
    return this.runningVersions?.get(app.id) || app.subapp?.installedVersion || app.subapp?.availableVersion || '';
  }

  isSubappRestartRequired(app: AppItem): boolean {
    const hasOpenUi = this.isSubappActive(app) || this.activeSubappVersions.has(app.id);
    if (!hasOpenUi) return false;
    const config = this.childToolProcess.getRuntimeSnapshot(app.id).hostInfo?.runtimeConfig ?? getChildToolConfig(app.id);
    return subappNeedsRestart(app.subapp, this.getSubappActiveVersion(app), config);
  }

  toggleSubappMore(app: AppItem, event: Event): void {
    event.stopPropagation();
    const catalogId = app.subapp?.catalogId;
    if (!catalogId || !app.subapp?.installed || this.pendingCatalogId) return;
    if (this.openMoreCatalogId === catalogId) {
      this.closeSubappMore();
      return;
    }
    this.clearUninstallConfirmation();
    this.subappMoreMenuPosition = this.calculateSubappMoreMenuPosition(event.currentTarget);
    this.openMoreCatalogId = catalogId;
    void this.refreshSubappActiveVersion(app);
    this.cdr.markForCheck();
  }

  isSubappMoreOpen(app: AppItem): boolean {
    return !!app.subapp && this.openMoreCatalogId === app.subapp.catalogId;
  }

  getSubappMoreMenuRight(app: AppItem): number | null {
    return this.isSubappMoreOpen(app) ? this.subappMoreMenuPosition?.right ?? null : null;
  }

  getSubappMoreMenuTop(app: AppItem): number | null {
    return this.isSubappMoreOpen(app) ? this.subappMoreMenuPosition?.top ?? null : null;
  }

  uninstallSubapp(app: AppItem): void {
    const catalogId = app.subapp?.catalogId;
    if (!catalogId || this.pendingCatalogId) return;
    if (this.isSubappUninstallBlocked(app)) {
      this.clearUninstallConfirmation();
      return;
    }
    if (this.confirmUninstallCatalogId !== catalogId) {
      this.clearUninstallConfirmation();
      this.confirmUninstallCatalogId = catalogId;
      this.confirmUninstallTimer = setTimeout(() => {
        this.confirmUninstallCatalogId = '';
        this.confirmUninstallTimer = undefined;
        this.cdr.markForCheck();
      }, 5000);
      this.cdr.markForCheck();
      return;
    }

    this.closeSubappMore();
    void this.runSubappAction('uninstall', app);
  }

  isSubappPending(app: AppItem): boolean {
    return !!app.subapp && this.pendingCatalogId === app.subapp.catalogId;
  }

  getInstallProgressPercent(app: AppItem): number {
    if (!this.isSubappPending(app)) return 0;
    return Math.max(1, Math.min(100, this.pendingProgress || 1));
  }

  getInstallProgressRatio(app: AppItem): string {
    return String(Math.max(0.02, this.getInstallProgressPercent(app) / 100));
  }

  isCheckingSubapp(app: AppItem): boolean {
    return !!app.subapp && this.checkingCatalogId === app.subapp.catalogId;
  }

  isSubappUpdatePreparing(app: AppItem): boolean {
    const state = app.subapp?.updateStatus.state;
    return (state === 'available' && !!app.subapp?.updatePolicy)
      || state === 'downloading'
      || state === 'installing';
  }

  isUninstallConfirming(app: AppItem): boolean {
    return !!app.subapp && this.confirmUninstallCatalogId === app.subapp.catalogId;
  }

  resetUninstallConfirmation(): void {
    this.clearUninstallConfirmation();
  }

  @HostListener('document:click')
  closeSubappMoreOnOutsideClick(): void {
    if (this.openMoreCatalogId) {
      this.closeSubappMore();
      this.cdr.markForCheck();
    }
  }

  @HostListener('document:keydown.escape')
  closeSubappMoreOnEscape(): void {
    this.closeSubappMoreOnOutsideClick();
  }

  @HostListener('window:resize')
  closeSubappMoreOnResize(): void {
    this.closeSubappMoreOnOutsideClick();
  }

  closeSubappMoreOnScroll(): void {
    this.closeSubappMoreOnOutsideClick();
  }

  close(): void {
    this.uiService.closeTool('app-store');
  }

  private initSortables(): void {
    this.sortables.forEach(sortable => sortable.destroy());
    this.sortables = [];

    this.initSortableForZone('header');
  }

  private initSortableForZone(zone: AppPlacementZone): void {
    const element = this.getZoneRef(zone)?.nativeElement;
    if (!element) {
      return;
    }

    const sortable = Sortable.create(element, {
      animation: 150,
      draggable: '.placement-card',
      handle: '.placement-main',
      ghostClass: 'sortable-ghost',
      chosenClass: 'sortable-chosen',
      dragClass: 'sortable-drag',
      onStart: () => {
        this.isDraggingToolbarApp = true;
      },
      onEnd: () => {
        this.syncZoneFromDom(zone, element);
        setTimeout(() => {
          this.isDraggingToolbarApp = false;
        }, 0);
      }
    });

    this.sortables.push(sortable);
  }

  private syncZoneFromDom(zone: AppPlacementZone, element: HTMLElement): void {
    const ids = Array.from(element.querySelectorAll<HTMLElement>('.placement-card'))
      .map(card => card.dataset['id'])
      .filter((id): id is string => !!id);

    this.appStoreService.setVisibleZoneOrder(zone, ids, this.visibleCatalogIds);
  }

  private refreshApps(): void {
    const context = this.createVisibilityContext();
    const canShow = (app: AppItem) => this.appStoreService.isAppVisible(app, context);

    this.catalogApps = this.appStoreService.getEnabledApps().filter(canShow);
    this.visibleCatalogIds = this.catalogApps.map(app => app.id);
    this.headerZoneApps = this.appStoreService.getAppsForZone('header').filter(canShow);
  }

  private async runSubappAction(action: 'install' | 'uninstall', app: AppItem): Promise<void> {
    const subapp = app.subapp;
    if (!subapp || this.pendingCatalogId) return;
    if (action === 'uninstall' && this.isSubappUninstallBlocked(app)) return;
    this.pendingCatalogId = subapp.catalogId;
    this.pendingProgress = 1;
    this.cdr.markForCheck();
    let stage: string = action;
    try {
      if (action !== 'install') {
        stage = 'stop-runtime';
        await this.childToolProcess.stop(app.id);
      }
      if (action === 'uninstall') {
        stage = 'close-surface';
        this.uiService.closeTool(app.id);
      }
      stage = action;
      await this.runSubappMutationWithBusyRetry(action, app);
      this.pendingProgress = 100;
      this.message.success(this.translate.instant(`APP_STORE.${action.toUpperCase()}_SUCCESS`, { name: app.name }));
    } catch (error) {
      if (!this.isBusyCancelledError(error)) {
        this.reportSubappFailure(`subapp.${action}`, stage, error, app);
      }
    } finally {
      this.pendingCatalogId = '';
      this.pendingProgress = 0;
      this.cdr.markForCheck();
    }
  }

  private startSubappUpdate(app: AppItem): void {
    if (
      !app.subapp
      || (app.subapp.updatePolicy
        && app.subapp.updateStatus.state !== 'ready'
        && app.subapp.updateStatus.ready !== true)
    ) return;
    void this.updateSubapp(app);
  }

  private async retrySubappUpdateDownload(app: AppItem): Promise<void> {
    const subapp = app.subapp;
    if (!subapp) return;
    const { catalogId, installedVersion, packageName } = subapp;
    const version = subapp.updateStatus.targetVersion || subapp.availableVersion;
    try {
      await this.subappManager.downloadUpdate(catalogId, version || undefined);
    } catch (error) {
      this.reportSubappFailure('subapp.download-update', 'download', error, app, version
        ? () => this.subappManager.resumeFailedUpdateDownload({ id: catalogId, toolId: app.id, packageName, installedVersion, version })
        : undefined);
    }
  }

  private confirmSubappRestart(app: AppItem): void {
    if (this.isCoderEditorExtension(app)) {
      this.modal.confirm({
        nzClassName: 'subapp-service-confirm-modal',
        nzTitle: this.translate.instant('APP_STORE.RESTART_CONFIRM', { name: app.name }),
        nzContent: this.translate.instant('APP_STORE.RESTART_HINT', { name: app.name }),
        nzOkText: this.translate.instant('APP_STORE.CONFIRM_RESTART'),
        nzCancelText: this.translate.instant('APP_STORE.CANCEL'),
        nzMaskClosable: false,
        nzOnOk: () => this.updateCoderEditorSubapp(app, true, true),
      });
      return;
    }
    if (app.extension) {
      this.showExtensionClientRestartInfo(app);
      return;
    }

    this.modal.confirm({
      nzClassName: 'subapp-service-confirm-modal',
      nzTitle: this.translate.instant('APP_STORE.RESTART_CONFIRM', { name: app.name }),
      nzContent: this.translate.instant('APP_STORE.RESTART_HINT', { name: app.name }),
      nzOkText: this.translate.instant('APP_STORE.CONFIRM_RESTART'),
      nzCancelText: this.translate.instant('APP_STORE.CANCEL'),
      nzMaskClosable: false,
      nzOnOk: () => this.restartSubapp(app),
    });
  }

  private async updateSubapp(app: AppItem): Promise<void> {
    const subapp = app.subapp;
    if (
      !subapp
      || (subapp.updatePolicy
        && subapp.updateStatus.state !== 'ready'
        && subapp.updateStatus.ready !== true)
      || this.pendingCatalogId
    ) return;

    if (this.isCoderEditorExtension(app)) {
      await this.updateCoderEditorSubapp(app);
      return;
    }

    const wasActive = await this.isSubappUiOpen(app);
    const previousInstalledVersion = String(subapp.installedVersion || '').trim();
    let restartTarget: AppItem | null = null;
    let extensionClientRestartRequired = false;
    let forceClose = false;
    let processStopped = false;
    let updateInstalled = false;
    let restartPreviousVersion = false;

    if (wasActive) {
      const confirmed = await this.confirmBusyForceClose(app, 'update');
      if (!confirmed) return;
      forceClose = true;
      // 保持子应用界面打开，便于显示「正在更新」遮罩
      if (!app.extension) {
        this.uiService.openTool(app.id);
      }
    }

    this.pendingCatalogId = subapp.catalogId;
    this.pendingProgress = 1;
    this.cdr.markForCheck();
    let stage = 'prepare';
    try {
      if (wasActive && !app.extension) {
        const preparation = await this.mainUiAutomation.controlChildApp({
          toolId: app.id,
          action: 'prepareUpdate',
          strictLifecycle: true,
        });
        if (preparation['ok'] !== true) {
          throw Object.assign(new Error(String(preparation['message'] || '子应用尚未准备好更新')), { code: preparation['code'] });
        }
      }
      stage = 'stop-runtime';
      await this.childToolProcess.forceStop(app.id);
      processStopped = true;
      if (!wasActive && !app.extension) {
        this.uiService.closeTool(app.id);
      }
      stage = subapp.updatePolicy ? 'install-staged-update' : 'update-package';
      await this.runSubappMutationWithBusyRetry(
        subapp.updatePolicy ? 'installUpdate' : 'update',
        app,
        { forceClose },
      );
      updateInstalled = true;
      stage = 'verify-version';
      this.pendingProgress = 100;
      const updatedApp = this.subappManager.getCatalogApps()
        .find((item) => item.subapp?.catalogId === subapp.catalogId);
      const updatedInstalledVersion = String(updatedApp?.subapp?.installedVersion || '').trim();
      if (wasActive && updatedApp?.subapp?.installed && app.extension) {
        extensionClientRestartRequired = true;
      } else if (wasActive && updatedApp?.subapp?.installed) {
        // 使用中强制更新：完成后自动重启服务（不再弹二次确认）
        restartTarget = updatedApp;
      } else if (
        updatedApp?.subapp?.installed
        && !!updatedInstalledVersion
        && updatedInstalledVersion !== previousInstalledVersion
        && this.isSubappActive(updatedApp)
      ) {
        restartTarget = updatedApp;
      }
      this.message.success(this.translate.instant('APP_STORE.UPDATE_SUCCESS', { name: app.name }));
    } catch (error) {
      if (!this.isBusyCancelledError(error)) {
        this.reportSubappFailure('subapp.update', stage, error, app);
      }
      if (wasActive && processStopped && !updateInstalled) {
        restartPreviousVersion = true;
      }
    } finally {
      this.pendingCatalogId = '';
      this.pendingProgress = 0;
      this.cdr.markForCheck();
    }

    if (restartTarget) {
      // 强制更新前已确认关闭进程，更新完成后自动重启，不再二次确认
      await this.restartSubapp(restartTarget);
    }
    if (restartPreviousVersion) {
      try {
        await this.restartSubapp(app);
      } catch {
        // restartSubapp already reports the recovery error.
      }
    }
    if (extensionClientRestartRequired) {
      this.showExtensionClientRestartInfo(app);
    }
  }

  /**
   * Coder Editor 虽标记为 extension，但它有宿主内嵌界面和可重启 Runtime。
   * 因此复用普通子应用的占用确认语义，并由专用协调器保存所有工程、
   * 停止共享进程、安装一次，再重载全部 Editor surface；无需退出主软件。
   */
  private async updateCoderEditorSubapp(
    app: AppItem,
    runtimeUseConfirmed = false,
    restartFlow = false,
  ): Promise<void> {
    const subapp = app.subapp;
    if (!subapp || this.pendingCatalogId) return;

    const wasActive = await this.isSubappUiOpen(app);
    if (wasActive && !runtimeUseConfirmed) {
      const confirmed = await this.confirmBusyForceClose(app, 'update');
      if (!confirmed) return;
    }

    const restartOnly = restartFlow || (
      subapp.updateStatus.state === 'current' && this.isSubappRestartRequired(app)
    );
    this.pendingCatalogId = subapp.catalogId;
    this.pendingProgress = 1;
    this.cdr.markForCheck();
    try {
      const updated = await this.coderEditorUpdates.updateAndRestart();
      if (!updated) return;
      this.pendingProgress = 100;
      this.message.success(this.translate.instant(
        restartOnly ? 'APP_STORE.RESTART_SUCCESS' : 'APP_STORE.UPDATE_SUCCESS',
        { name: app.name },
      ));
    } catch (error) {
      this.reportSubappFailure('subapp.coder-editor-update', restartOnly ? 'restart' : 'update-and-restart', error, app);
    } finally {
      this.pendingCatalogId = '';
      this.pendingProgress = 0;
      this.cdr.markForCheck();
    }
  }

  private async runSubappMutationWithBusyRetry(
    action: 'install' | 'update' | 'installUpdate' | 'uninstall',
    app: AppItem,
    options: { forceClose?: boolean } = {},
  ): Promise<void> {
    const catalogId = app.subapp?.catalogId;
    if (!catalogId) return;

    const assertCanUninstall = () => {
      if (action === 'uninstall' && this.isSubappUninstallBlocked(app)) {
        throw new Error(this.translate.instant('APP_STORE.CODER_EDITOR_UNINSTALL_BLOCKED'));
      }
    };
    assertCanUninstall();
    try {
      await this.subappManager[action](catalogId, { forceClose: options.forceClose === true });
    } catch (error) {
      if (options.forceClose || !this.isBusyForceRequiredError(error)) {
        throw error;
      }
      const confirmed = await this.confirmBusyForceClose(app, action);
      if (!confirmed) {
        const cancelled = new Error(this.translate.instant('APP_STORE.BUSY_CANCELLED'));
        (cancelled as Error & { code?: string }).code = 'EBUSY_CANCELLED';
        throw cancelled;
      }
      assertCanUninstall();
      if (action === 'update' || action === 'installUpdate') {
        if (!app.extension) {
          this.uiService.openTool(app.id);
        }
      }
      await this.childToolProcess.forceStop(app.id);
      await this.subappManager[action](catalogId, { forceClose: true });
    }
  }

  private confirmBusyForceClose(
    app: AppItem,
    action: 'install' | 'update' | 'uninstall' | string,
  ): Promise<boolean> {
    const actionLabel = action === 'uninstall'
      ? this.translate.instant('APP_STORE.UNINSTALL')
      : this.translate.instant('APP_STORE.INSTALL_UPDATE');
    return new Promise((resolve) => {
      this.modal.confirm({
        nzClassName: 'subapp-service-confirm-modal',
        nzTitle: this.translate.instant('APP_STORE.BUSY_TITLE'),
        nzContent: this.translate.instant('APP_STORE.BUSY_MESSAGE', {
          name: app.name,
          action: actionLabel,
        }),
        nzOkText: this.translate.instant('APP_STORE.FORCE_CLOSE_CONTINUE'),
        nzCancelText: this.translate.instant('APP_STORE.CANCEL'),
        nzOkDanger: true,
        nzMaskClosable: false,
        nzOnOk: () => resolve(true),
        nzOnCancel: () => resolve(false),
      });
    });
  }

  private isBusyForceRequiredError(error: unknown): boolean {
    const err = error as { code?: string; requiresForceClose?: boolean; message?: string } | null;
    if (!err) return false;
    if (err.requiresForceClose === true || err.code === 'EBUSY') return true;
    return /EBUSY|resource busy|被占用/i.test(String(err.message || ''));
  }

  private reportSubappFailure(operation: string, stage: string, error: unknown, app?: AppItem,
    retry?: () => Promise<unknown>, catalogId = app?.subapp?.catalogId): void {
    const subapp = app?.subapp;
    this.operationFailures.report({
      operation, stage, error, retry,
      title: this.translate.instant('APP_STORE.ACTION_FAILED', { message: app?.name || catalogId || '' }),
      target: {
        ...(catalogId ? { catalogId } : {}),
        ...(app ? { toolId: app.id } : {}),
        ...(subapp ? {
          packageName: subapp.packageName,
          installedVersion: subapp.installedVersion || '',
          targetVersion: subapp.updateStatus.targetVersion || subapp.availableVersion,
          updateStage: subapp.updateStatus.state,
        } : {}),
      },
    });
  }

  private isBusyCancelledError(error: unknown): boolean {
    const err = error as { code?: string; message?: string } | null;
    if (!err) return false;
    if (err.code === 'EBUSY_CANCELLED') return true;
    return /已取消强制关闭|BUSY_CANCELLED/i.test(String(err.message || ''));
  }

  private async restartSubapp(app: AppItem): Promise<void> {
    if (this.isCoderEditorExtension(app)) {
      await this.updateCoderEditorSubapp(app);
      return;
    }
    if (app.extension) {
      this.showExtensionClientRestartInfo(app);
      return;
    }
    const catalogId = app.subapp?.catalogId;
    if (!catalogId || this.pendingCatalogId) return;

    this.pendingCatalogId = catalogId;
    this.cdr.markForCheck();
    let stage = 'restart-runtime';
    try {
      const result = await this.mainUiAutomation.controlChildApp({
        toolId: app.id,
        action: 'restart',
      });
      if (result['ok'] !== true) {
        throw Object.assign(new Error(String(result['message'] || this.translate.instant('APP_STORE.RESTART_FAILED'))), {
          code: result['code'], detail: result['detail'],
        });
      }
      stage = 'verify-running-version';
      const expectedVersion = app.subapp?.updateStatus.ready === true
        || app.subapp?.updateStatus.state === 'ready'
        ? String(app.subapp?.availableVersion || '').trim()
        : String(app.subapp?.installedVersion || '').trim();
      const restartedHost = result['host'] as Record<string, unknown> | undefined;
      const runningVersion = String(restartedHost?.['version'] || '').trim();
      const versionMismatch = !!expectedVersion && runningVersion !== expectedVersion;
      const refreshChatRuntime = versionMismatch && app.id === 'aily-chat';
      if (refreshChatRuntime) await this.subappManager.refresh(false);
      if (versionMismatch && !this.isRunningNewerVerifiedBlocklyChat(app, runningVersion, expectedVersion)) {
        throw Object.assign(new Error(`子应用运行版本校验失败：应为 ${expectedVersion}，实际为 ${runningVersion || '未知'}`), {
          code: 'SUBAPP_RUNTIME_VERSION_MISMATCH',
        });
      }
      if (!refreshChatRuntime) await this.subappManager.refresh(false);
      await this.refreshSubappActiveVersion(app);
      this.message.success(this.translate.instant('APP_STORE.RESTART_SUCCESS', { name: app.name }));
    } catch (error) {
      this.reportSubappFailure('subapp.restart', stage, error, app);
      throw error;
    } finally {
      this.pendingCatalogId = '';
      this.cdr.markForCheck();
    }
  }

  private async checkSubappUpdateFromCatalog(catalogId: string): Promise<void> {
    const original = this.subappManager.getCatalogApps().find(item => item.subapp?.catalogId === catalogId);
    this.clearUninstallConfirmation();
    this.checkingCatalogId = catalogId;
    this.cdr.markForCheck();

    try {
      await this.subappManager.refresh(true, true);
      if (this.subappManager.state.error) {
        throw new Error(this.subappManager.state.error);
      }

      const refreshedApp = this.subappManager.getCatalogApps()
        .find((item) => item.subapp?.catalogId === catalogId);
      if (!refreshedApp?.subapp?.installed) {
        throw Object.assign(new Error(`Installed subapp was not found after refreshing the catalog: ${catalogId}`), {
          code: 'SUBAPP_CATALOG_TARGET_UNAVAILABLE',
        });
      }

      const updateStatus = refreshedApp.subapp.updateStatus;
      if (updateStatus.state === 'current') {
        this.message.info(this.translate.instant('APP_STORE.LATEST_VERSION', { name: refreshedApp.name }));
        return;
      }

      if (!refreshedApp.subapp.updatePolicy && refreshedApp.subapp.updateAvailable) {
        this.message.info(this.translate.instant('APP_STORE.UPDATE_HINT', {
          current: this.getSubappDisplayVersion(refreshedApp),
          available: refreshedApp.subapp.availableVersion,
        }));
        return;
      }

      if (updateStatus.state === 'ready' || updateStatus.ready === true) {
        await this.refreshSubappActiveVersion(refreshedApp);
        if (this.isSubappRestartRequired(refreshedApp)) {
          this.confirmSubappRestart(refreshedApp);
        } else {
          this.startSubappUpdate(refreshedApp);
        }
        return;
      }

      if (updateStatus.state === 'failed') {
        await this.retrySubappUpdateDownload(refreshedApp);
        return;
      }

      this.message.info(this.translate.instant('APP_STORE.UPDATE_DOWNLOAD_STARTED', {
        name: refreshedApp.name,
      }));
    } catch (error) {
      this.reportSubappFailure('subapp.check-update', 'catalog-refresh', error, original, async () => {
        await this.subappManager.refresh(true, true);
        if (this.subappManager.state.error) throw new Error(this.subappManager.state.error);
        const current = this.subappManager.state.apps.find(item => item.id === catalogId && item.installed);
        if (!current || (original?.subapp && current.packageName !== original.subapp.packageName)) {
          throw new Error('原子应用已卸载或已从目录移除。');
        }
      }, catalogId);
    } finally {
      this.checkingCatalogId = '';
      this.cdr.markForCheck();
    }
  }

  private clearUninstallConfirmation(): void {
    if (this.confirmUninstallTimer) {
      clearTimeout(this.confirmUninstallTimer);
      this.confirmUninstallTimer = undefined;
    }
    this.confirmUninstallCatalogId = '';
  }

  private getSubappActiveVersion(app: AppItem): string {
    const runningVersion = this.runningVersions?.get(app.id);
    if (runningVersion) return runningVersion;
    const runtime = this.childToolProcess.getRuntimeSnapshot(app.id);
    if (app.extension && runtime.running && runtime.version) {
      return runtime.version;
    }
    const localVersion = this.childHostRegistry.getStatus(app.id)?.['version'];
    if (typeof localVersion === 'string' && localVersion.trim()) {
      return localVersion.trim();
    }
    return this.activeSubappVersions.get(app.id) || '';
  }

  private isRunningNewerVerifiedBlocklyChat(app: AppItem, runningVersion: string, targetVersion: string): boolean {
    if (app.id !== 'aily-chat') return false;
    const runtimeConfig = this.childToolProcess.getRuntimeSnapshot(app.id).hostInfo?.runtimeConfig;
    return isNewerVerifiedBlocklyChat(runtimeConfig, runningVersion, targetVersion)
      || isNewerVerifiedBlocklyChat(getChildToolConfig(app.id), runningVersion, targetVersion);
  }

  private async refreshSubappActiveVersion(app: AppItem): Promise<void> {
    if (app.extension) {
      this.cdr.markForCheck();
      return;
    }
    const result = await this.mainUiAutomation.getChildApp({ toolId: app.id });
    const describedApp = result['app'] as Record<string, any> | undefined;
    const mode = String(describedApp?.['mode'] || 'closed');
    if (mode === 'closed' || mode === 'background') {
      this.activeSubappVersions.delete(app.id);
      return;
    }
    const version = describedApp?.['ui']?.['host']?.['version'];
    if (typeof version === 'string' && version.trim()) {
      this.activeSubappVersions.set(app.id, version.trim());
      this.cdr.markForCheck();
    }
  }

  private showExtensionClientRestartInfo(app: AppItem): void {
    const params = { name: app.name, applicationName: this.configService.getApplicationName() };
    this.modal.info({
      nzClassName: 'subapp-service-confirm-modal',
      nzTitle: this.translate.instant('APP_STORE.RESTART_CLIENT_TITLE', params),
      nzContent: this.translate.instant('APP_STORE.RESTART_CLIENT_HINT', params),
      nzOkText: this.translate.instant('APP_STORE.GOT_IT'),
      nzMaskClosable: false,
    });
  }

  private async isSubappUiOpen(app: AppItem): Promise<boolean> {
    if (this.isSubappActive(app)) return true;
    const result = await this.mainUiAutomation.getChildApp({ toolId: app.id });
    const describedApp = result['app'] as Record<string, unknown> | undefined;
    const mode = String(describedApp?.['mode'] || 'closed');
    return mode === 'window' || mode === 'embedded' || mode === 'embedded_and_window';
  }

  private closeSubappMore(): void {
    this.openMoreCatalogId = '';
    this.subappMoreMenuPosition = null;
    this.clearUninstallConfirmation();
  }

  private calculateSubappMoreMenuPosition(
    trigger: EventTarget | null
  ): SubappMoreMenuPosition {
    const triggerElement = trigger instanceof HTMLElement ? trigger : null;
    const triggerRect = triggerElement?.getBoundingClientRect();
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
    return resolveSubappMoreMenuPosition(triggerRect ?? null, viewportWidth, viewportHeight);
  }

  private createVisibilityContext() {
    return {
      boardCore: this.projectService.currentBoardConfig?.core,
      isDevMode: isDevMode()
    };
  }
}
