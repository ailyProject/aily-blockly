import { CommonModule } from '@angular/common';
import { ChangeDetectorRef, Component, EventEmitter, Input, NgZone, OnChanges, OnDestroy, OnInit, Output, SimpleChanges, ViewChild } from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { ActivatedRoute, Router } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { NzMessageService } from 'ng-zorro-antd/message';
import { NzModalService } from 'ng-zorro-antd/modal';
import { NzToolTipModule } from 'ng-zorro-antd/tooltip';
import { Connection, WindowMessenger, connect } from 'penpal';
import { combineLatest, firstValueFrom, merge, Subscription } from 'rxjs';
import { SubWindowComponent } from '../../components/sub-window/sub-window.component';
import { ToolContainerComponent } from '../../components/tool-container/tool-container.component';
import { ChildToolConfig, getChildToolConfig, isAppAvailableForApplication, usesProjectToolView } from '../../configs/tool.config';
import { AILY_CODER_EDITOR_SUBAPP_ID } from '../../configs/required-subapp.config';
import {
  ChatUpdateService,
  ChildToolHostInfo,
  ChildToolProcessService,
  type ChildToolRuntimeSnapshot,
  type SubappCatalogItem,
  type SubappInstallProgress,
  SubappManagerService,
  subappMeetsTarget,
  subappNeedsRestart,
  ChildAppHostRegistryService,
  resolveChildCloseDecision,
  type ChildAppLifecycleOptions,
  type ChildAppWindowPlacement,
  RequiredSubappService,
  toHostResourceLifecycleRequest,
  SubappActivityService,
  SubappWorkspaceHostProviderService,
  type SubappActivity,
} from '@integration/subapps/public-api';
import { AuthService } from '@core/auth/public-api';
import {
  ConfigService,
  resolveDevelopmentModeContext,
  ThemeService,
  ToolI18nService,
} from '@core/preferences/public-api';
import { BlocklyService } from '../../editors/blockly-editor/services/blockly.service';
import { ElectronService, LogService, PlatformService } from '@core/platform/public-api';
import { MainUiAutomationService, AiOperationRegistryService } from '@integration/automation/public-api';
import { NoticeService, OperationFailureNoticeService, UiService } from '@core/app-shell/public-api';
import { NotificationComponent } from '../../components/notification/notification.component';
import { ProjectService, type CoderWorkspaceContext } from '@domain/project/public-api';
import { SerialService, type HostSerialPort } from '@domain/device/public-api';
import { SubappActivityDockComponent } from '../../components/subapp-activity-dock/subapp-activity-dock.component';
import { ChildToolNativeObserverComponent } from '../child-tool-native-observer/child-tool-native-observer.component';
import { ChildToolBrowserSurfaceComponent } from '../child-tool-browser-surface/child-tool-browser-surface.component';
import { isNewerVerifiedBlocklyChat } from '../subapp-runtime-version';
import {
  type ChildAuthStateSnapshot,
  normalizeChildAuthStateSnapshot,
  resolveChildAuthStateSnapshot,
} from './child-auth-state';
import { ChildAiOperationNotice } from './child-tool-ai-operation-notice';
import { ChildAiOperationState, type ChildAiRunOwner } from './child-tool-ai-operation-state';

type HostStatus = 'idle' | 'starting' | 'ready' | 'error' | 'closed';
type HostMessageState = 'success' | 'info' | 'warning' | 'error' | 'loading';

type ChildLifecycleReason = 'close' | 'restart' | 'update';

interface HostProjectContext {
  serialPort?: HostSerialPort | null;
  workspace?: string | null;
  coderWorkspace?: CoderWorkspaceContext | null;
  version?: number;
}

interface HostAuthContext {
  authenticated?: boolean;
  version?: number;
  user?: unknown;
  quotaSnapshot?: unknown;
}

interface NormalizedHostMessage {
  title: string;
  code?: string;
  text: string;
  detail: string;
  state: HostMessageState;
  logState: string;
  showMessage: boolean;
  sendToLog: boolean;
  duration?: number;
}

interface ChildSurfaceWindowRequest {
  surface?: string;
  params?: Record<string, string | number | boolean>;
  title?: string;
  width?: number;
  height?: number;
  alwaysOnTop?: boolean;
}

interface ChatResourcePickerRequest {
  kind?: 'file' | 'folder';
}

const AI_OPERATION_SYNC_NOTICE_TIMEOUT_MS = 10_000;

@Component({
  selector: 'app-child-tool-host',
  imports: [
    CommonModule,
    TranslateModule,
    NzToolTipModule,
    SubWindowComponent,
    ToolContainerComponent,
    SubappActivityDockComponent,
    ChildToolNativeObserverComponent,
    ChildToolBrowserSurfaceComponent,
    NotificationComponent,
  ],
  templateUrl: './child-tool-host.component.html',
  styleUrl: './child-tool-host.component.scss'
})
export class ChildToolHostComponent implements OnInit, OnChanges, OnDestroy {
  @Input() toolId = '';
  @Input() active = true;
  @Input() presentationId = '';
  @Output() readonly dockWidthChange = new EventEmitter<number>();

  currentUrl = '';
  resolvedToolId = '';
  titleKey = 'SUBAPP_DOCK.TITLE';
  routePath = '';
  hostStatus: HostStatus = 'idle';
  get isNativeObserver(): boolean { return this.config?.runtime?.observer === true; }
  get isBrowserExecution(): boolean { return !!this.config?.runtime?.browserExecution; }
  browserSurfaceVisible = false;
  @ViewChild(ChildToolBrowserSurfaceComponent) private browserSurface?: ChildToolBrowserSurfaceComponent;
  iframeSrc: SafeResourceUrl | null = null;
  frameLoaded = false;
  errorMessage = '';
  serverInfo: ChildToolHostInfo | null = null;
  childVersion = '';
  closing = false;
  subappUpdateInProgress = false;
  subappUpdateProgress = 0;
  subappRestartInProgress = false;
  uiHealthFailed = false;
  private readonly windowButtons: string[];

  get standaloneWinBtns(): string[] {
    return usesProjectToolView(this.resolvedToolId)
      ? this.windowButtons.filter(button => button !== 'go-main')
      : this.windowButtons;
  }

  private config: ChildToolConfig | null = null;
  private initialized = false;
  private acquired = false;
  private penpalConnection: Connection | null = null;
  private remoteApi: any = null;
  private childFrameElement: HTMLIFrameElement | null = null;
  private webviewDebuggerSurfaceId = '';
  private webviewDebuggerSurfaceEventCleanup: (() => void) | null = null;
  private webviewDebuggerSurfaceBounds: Record<string, number> | null = null;
  private childReadyTimer: ReturnType<typeof setTimeout> | null = null;
  private childToolUrl = '';
  private penpalRemoteWindow: Window | null = null;
  private penpalState: 'idle' | 'connecting' | 'connected' | 'failed' = 'idle';
  private readonly hostContextId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  private hostContextVersion = 0;
  private beforeCloseTask: Promise<boolean> | null = null;
  private settledCloseForDestroy: {
    toolId: string;
    presentationId: string;
    connection: Connection | null;
    remoteWindow: Window | null;
    remoteApi: unknown;
  } | null = null;
  private restartTask: Promise<Record<string, unknown>> | null = null;
  private runtimeRecoveryScheduled = false;
  private runtimeRecoveryRequestTimes: number[] = [];
  private readonly runtimeRecoveryWindowMs = 2 * 60 * 1000;
  private readonly maxRuntimeRecoveriesPerWindow = 2;
  private langSubscription: Subscription | null = null;
  private themeSubscription: Subscription | null = null;
  private projectPathSubscription: Subscription | null = null;
  private closedNavigationSession: { project: string; sessionId: string } | null = null;
  private closedNavigationListenerCleanup: (() => void) | null = null;
  private serialPortSubscription: Subscription | null = null;
  private standaloneSerialPort: HostSerialPort | null = null;
  private blockSelectionSubscription: Subscription | null = null;
  private toolSignalSubscription: Subscription | null = null;
  private subappActivitySubscription: Subscription | null = null;
  private chatActivityTitlesVersion = 0;
  private configReloadSubscription: Subscription | null = null;
  private aiWritingStateSubscription: Subscription | null = null;
  private authStateSubscription: Subscription | null = null;
  private runtimeSubscription: Subscription | null = null;
  private subappCatalogSubscription: Subscription | null = null;
  private subappProgressSubscription: Subscription | null = null;
  private subappRestartRequired = false;
  private deferPreparedUpdateOnInitialLaunch = false;
  private lastKnownApiServer = '';
  private standaloneWorkspace: string | null | undefined;
  private standaloneCoderWorkspace: CoderWorkspaceContext | null | undefined;
  private standaloneWorkspaceVersion = -1;
  private projectContextListenerRegistered = false;
  private projectContextListenerCleanup: (() => void) | null = null;
  private standaloneAuthSnapshot: ChildAuthStateSnapshot | null = null;
  private standaloneAuthVersion = -1;
  private authContextListenerRegistered = false;
  private authContextListenerCleanup: (() => void) | null = null;
  private unregisterHostController: (() => void) | null = null;
  private ailyChatOperationActive = false;
  private ailyChatOperationSessionId = '';
  private aiOperationStateScope = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  private aiOperationProtocol?: ChildAiOperationState;
  private aiOperationVersion2 = false;
  private stopChatUpdateWatch?: () => void;
  private aiSnapshotKnown = false;
  private aiLegacyRunning = false;
  private aiLegacyRunSessionId = '';
  private aiLegacyStopping = false;
  private aiOperationNotice?: ChildAiOperationNotice;
  private aiOperationSyncNoticeTimer?: ReturnType<typeof setTimeout> | 'expired';
  private readonly pendingExternalInputSignals: Array<Record<string, unknown>> = [];
  ailyChatSessionId = '';

  constructor(
    private route: ActivatedRoute,
    private router: Router,
    private uiService: UiService,
    private toolI18n: ToolI18nService,
    private sanitizer: DomSanitizer,
    private processService: ChildToolProcessService,
    private projectService: ProjectService,
    private ngZone: NgZone,
    private cdr: ChangeDetectorRef,
    private translate: TranslateService,
    private themeService: ThemeService,
    private message: NzMessageService,
    private modal: NzModalService,
    private logService: LogService,
    private childHostRegistry: ChildAppHostRegistryService,
    private authService: AuthService,
    private configService: ConfigService,
    private blocklyService: BlocklyService,
    private electronService: ElectronService,
    private mainUiAutomation: MainUiAutomationService,
    private subappManager: SubappManagerService,
    private noticeService: NoticeService,
    private subappActivityService: SubappActivityService,
    private requiredSubapps: RequiredSubappService,
    private aiOperationRegistry: AiOperationRegistryService,
    platformService: PlatformService,
    private workspaceHostProviders: SubappWorkspaceHostProviderService,
    private serialService: SerialService,
    private operationFailures: OperationFailureNoticeService,
    private chatUpdates: ChatUpdateService,
  ) {
    this.windowButtons = platformService.isMac()
      ? ['go-main']
      : ['go-main', 'minimize', 'maximize', 'close'];
    this.langSubscription = this.translate.onLangChange.subscribe(() => {
      if (this.aiOperationNotice) this.refreshAiOperationNotice(true);
      this.syncHostContext();
      this.pushChatSubappActivities();
    });
    this.themeSubscription = this.themeService.themeChanged$.subscribe(() => this.syncHostContext());
    this.serialPortSubscription = this.serialService.selectedPort$.subscribe(() => {
      if (this.initialized && !this.isStandalone && this.resolvedToolId === 'serial-debugger') this.syncHostContext();
    });
    this.projectPathSubscription = merge(
      combineLatest([
        this.projectService.currentProjectPath$,
        this.projectService.coderWorkspace$,
        this.workspaceHostProviders.readyWorkspaceChanges$,
      ]),
      this.projectService.projectOpeningChanged$,
    ).subscribe(() => {
      if (this.projectService.currentProjectPath) this.closedNavigationSession = null;
      else if (this.projectService.closedRestartSessionHint) this.closedNavigationSession = this.projectService.closedRestartSessionHint;
      this.refreshAiOperationNotice();
      if (this.initialized) {
        this.syncHostContext(true);
      }
    });
    this.blockSelectionSubscription = combineLatest([
      this.blocklyService.selectedBlockIdsSubject,
      this.blocklyService.blockCodeMapSubject,
    ]).subscribe(() => {
      if (this.initialized && this.isAilyChatTool()) {
        this.syncHostContext();
      }
    });
    this.aiWritingStateSubscription = combineLatest([
      this.blocklyService.aiOperationWriting$,
      this.blocklyService.workspaceRecoveryRequired$,
    ]).subscribe(() => this.refreshAiOperationNotice());
    this.authStateSubscription = merge(
      this.authService.isLoggedIn$,
      this.authService.authChanged$,
    ).subscribe(() => {
      if (this.initialized && this.isStandalone) return;
      this.pushChildAuthState();
    });
    this.lastKnownApiServer = this.normalizeApiServer(this.configService.getCurrentApiServer());
    this.configReloadSubscription = this.configService.configReloaded$.subscribe(() => {
      this.handleApiServerChange();
      this.syncHostContext();
    });
  }

  get isStandalone(): boolean {
    return this.currentUrl.startsWith('/child-tool/');
  }

  get backendFailedKey(): string {
    return this.key('BACKEND_FAILED');
  }

  get backendFailedText(): string {
    return this.translateWithFallback(this.backendFailedKey, {
      zh_cn: '子应用启动失败',
      zh_hk: '子應用啟動失敗',
      default: 'Child app failed to start'
    });
  }

  get isLoading(): boolean {
    return this.hostStatus === 'starting' || (this.hostStatus === 'ready' && !this.frameLoaded);
  }

  get childUiUnavailableText(): string {
    return this.translateWithFallback(this.key('UI_UNRESPONSIVE'), {
      zh_cn: '子应用界面无响应，后台任务仍会继续运行。',
      zh_hk: '子應用介面沒有回應，背景任務仍會繼續執行。',
      default: 'The child interface is not responding. Background tasks will continue.'
    });
  }

  get childUiUnavailableTitle(): string {
    return this.translateWithFallback(this.key('UI_UNAVAILABLE'), {
      zh_cn: '子应用界面暂时不可用',
      zh_hk: '子應用介面暫時不可用',
      default: 'Child interface is temporarily unavailable'
    });
  }

  get canReloadChildUi(): boolean {
    return this.canRetryInitialization || (!!this.childToolUrl && this.acquired);
  }

  private get canRetryInitialization(): boolean {
    return this.initialized && !this.closing && !this.acquired && this.hostStatus === 'error';
  }

  get reloadChildUiText(): string {
    return this.translateWithFallback(this.key('RELOAD_UI'), {
      zh_cn: '重新加载界面',
      zh_hk: '重新載入介面',
      default: 'Reload interface'
    });
  }

  get isAilyChat(): boolean {
    return this.isAilyChatTool();
  }

  get switchingChatVersion(): boolean {
    return this.isAilyChatTool() && this.processService?.chatUpdateInProgress === true;
  }

  get showSubappVersionAction(): boolean {
    const item = this.currentSubappCatalogItem;
    const updateState = item?.updateStatus.state;
    const alreadyRunning = this.hostStatus === 'ready'
      && subappMeetsTarget(this.childVersion, item?.updateStatus.targetVersion, this.config);
    return !!item
      && (this.switchingChatVersion
        || this.subappUpdateInProgress
        || this.subappRestartInProgress
        || (!alreadyRunning && updateState !== undefined && updateState !== 'current')
        || this.isSubappRestartRequired);
  }

  get subappVersionActionLabel(): string {
    if (this.subappUpdateInProgress) {
      const progress = this.subappUpdateProgress > 0 ? ` ${this.subappUpdateProgress}%` : '';
      return `${this.translate.instant('APP_STORE.INSTALLING_UPDATE')}${progress}`;
    }
    if (this.switchingChatVersion || this.subappRestartInProgress) {
      return this.translate.instant('APP_STORE.RESTARTING');
    }
    if (this.isSubappRestartRequired) {
      return this.translate.instant('APP_STORE.RESTART');
    }
    const status = this.currentSubappCatalogItem?.updateStatus;
    if (status?.state === 'downloading') {
      const progress = status.progress ? ` ${status.progress}%` : '';
      const label = status.phase === 'extract'
        ? 'APP_STORE.INSTALLING_UPDATE'
        : 'APP_STORE.DOWNLOADING_UPDATE';
      return `${this.translate.instant(label)}${progress}`;
    }
    if (status?.state === 'available') {
      return this.translate.instant(this.currentSubappCatalogItem?.updatePolicy
        ? 'APP_STORE.PREPARING_UPDATE'
        : 'APP_STORE.UPDATE');
    }
    if (status?.state === 'ready') {
      return this.translate.instant('APP_STORE.INSTALL_UPDATE');
    }
    if (status?.state === 'failed') {
      return this.translate.instant(status.ready
        ? 'APP_STORE.RETRY_INSTALL_UPDATE'
        : 'APP_STORE.RETRY_UPDATE_DOWNLOAD');
    }
    return this.translate.instant('APP_STORE.RESTART');
  }

  get subappVersionActionTooltip(): string {
    const item = this.currentSubappCatalogItem;
    if (!this.isSubappRestartRequired
      && !this.subappVersionActionBusy
      && item?.updateStatus.state === 'ready') {
      return this.translate.instant('APP_STORE.INSTALL_UPDATE_TOOLTIP', {
        available: item.availableVersion,
      });
    }
    return this.subappVersionActionLabel;
  }

  get subappVersionActionBusy(): boolean {
    const state = this.currentSubappCatalogItem?.updateStatus.state;
    return this.subappUpdateInProgress
      || this.switchingChatVersion
      || this.subappRestartInProgress
      || (state === 'available' && !!this.currentSubappCatalogItem?.updatePolicy)
      || state === 'downloading'
      || state === 'installing';
  }

  get isSubappRestartRequired(): boolean {
    const processRunning = this.hostStatus === 'ready' || this.hostStatus === 'starting';
    return this.subappRestartRequired
      || (processRunning && subappNeedsRestart(this.currentSubappCatalogItem, this.childVersion, this.config));
  }

  ngOnInit(): void {
    this.initialized = true;
    this.closedNavigationListenerCleanup = window['ipcRenderer']?.on?.('project-navigation-closed',
      (_event, hint) => this.ngZone.run(() => {
        if (!this.isAilyChatTool() || this.resolveHostWorkspace()) return;
        this.closedNavigationSession = hint ?? null;
        this.syncHostContext(true);
      })) ?? null;
    this.subappCatalogSubscription = this.subappManager.state$.subscribe(() => {
      this.syncSubappRestartRequirement();
      this.pushChatSubappActivities();
      this.cdr.markForCheck();
    });
    this.subappProgressSubscription = this.subappManager.progress$.subscribe((progress) => {
      this.applySubappUpdateProgress(progress);
      this.cdr.markForCheck();
    });
    this.toolSignalSubscription = this.uiService.actionSubject.subscribe((action: any) => this.forwardToolSignal(action));
    this.subappActivitySubscription = this.subappActivityService.activities$.subscribe(() => {
      if (this.initialized && this.isAilyChatTool()) {
        this.pushChatSubappActivities();
        this.cdr.markForCheck();
      }
    });
    void this.initTool();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (this.initialized && changes['toolId'] && !changes['toolId'].firstChange) {
      void this.initTool();
    }

    if (this.initialized && changes['active']) {
      this.syncHostContext(true);
      void this.syncWebviewDebuggerSurfaceVisibility();
    }
  }

  ngOnDestroy(): void {
    this.initialized = false;
    this.stopChatUpdateWatch?.();
    this.closedNavigationListenerCleanup?.();
    this.closedNavigationListenerCleanup = null;
    this.serialPortSubscription?.unsubscribe();
    this.langSubscription?.unsubscribe();
    this.langSubscription = null;
    this.themeSubscription?.unsubscribe();
    this.themeSubscription = null;
    this.projectPathSubscription?.unsubscribe();
    this.projectPathSubscription = null;
    this.blockSelectionSubscription?.unsubscribe();
    this.blockSelectionSubscription = null;
    this.toolSignalSubscription?.unsubscribe();
    this.toolSignalSubscription = null;
    this.subappActivitySubscription?.unsubscribe();
    this.subappActivitySubscription = null;
    this.configReloadSubscription?.unsubscribe();
    this.configReloadSubscription = null;
    this.aiWritingStateSubscription?.unsubscribe();
    this.aiWritingStateSubscription = null;
    this.authStateSubscription?.unsubscribe();
    this.authStateSubscription = null;
    this.runtimeSubscription?.unsubscribe();
    this.runtimeSubscription = null;
    this.subappCatalogSubscription?.unsubscribe();
    this.subappCatalogSubscription = null;
    this.subappProgressSubscription?.unsubscribe();
    this.subappProgressSubscription = null;
    this.clearAiOperationNotice();
    this.projectContextListenerCleanup?.();
    this.projectContextListenerCleanup = null;
    this.projectContextListenerRegistered = false;
    this.authContextListenerCleanup?.();
    this.authContextListenerCleanup = null;
    this.authContextListenerRegistered = false;
    this.unregisterHostController?.();
    this.unregisterHostController = null;
    this.pendingExternalInputSignals.length = 0;
    const releaseToolId = this.acquired ? this.resolvedToolId : '';
    this.acquired = false;
    const closeDecision = this.settledCloseForDestroy;
    const closeAlreadySettled = !!closeDecision && this.matchesCloseDecision(closeDecision);
    this.settledCloseForDestroy = null;
    const finishDestroy = async () => {
      this.destroyPenpalConnection();
      if (releaseToolId) {
        await this.processService.release(releaseToolId);
      }
    };
    if (closeAlreadySettled) void finishDestroy();
    else void this.notifyChildBeforeClose('close').then(finishDestroy, finishDestroy);
  }

  private matchesCloseDecision(decision: NonNullable<ChildToolHostComponent['settledCloseForDestroy']>): boolean {
    return decision.toolId === (this.resolvedToolId || this.toolId)
      && decision.presentationId === this.presentationId
      && decision.connection === this.penpalConnection
      && decision.remoteWindow === this.penpalRemoteWindow
      && decision.remoteApi === this.remoteApi;
  }

  async close(options: ChildAppLifecycleOptions = {}): Promise<Record<string, unknown>> {
    if (this.closing) return { ok: false, message: '子应用正在关闭' };
    const closingToolId = this.resolvedToolId || this.toolId, closingPresentationId = this.presentationId;
    const closeDecision = {
      toolId: closingToolId,
      presentationId: closingPresentationId,
      connection: this.penpalConnection,
      remoteWindow: this.penpalRemoteWindow,
      remoteApi: this.remoteApi,
    };
    this.settledCloseForDestroy = null;
    this.closing = true;

    if (this.isBrowserExecution) {
      try { await this.browserSurface?.close(); }
      catch (error) { this.closing = false; return { ok: false, message: this.stringifyHostMessageValue(error) || 'Browser View cleanup remains unconfirmed.' }; }
    }

    // Browser Surface close already joins its original View, Node and Worker ACKs.
    // That document has no legacy iframe/Penpal beforeClose endpoint.
    const canClose = this.isBrowserExecution || await this.notifyChildBeforeClose('close', options.strict === true);
    if (!canClose) {
      this.closing = false;
      this.refreshAiOperationNotice();
      return { ok: false, message: '子应用拒绝关闭，可能存在未完成操作。' };
    }

    // A reply from an old document cannot close a replacement connection.
    if (!this.isBrowserExecution) {
      const stale = () => {
        this.closing = false;
        return { ok: false, message: '子应用已切换，请重新关闭。' };
      };

      if (!this.matchesCloseDecision(closeDecision)) return stale();

      if (options.strict === true && this.resolvedToolId) {
        await this.processService.forceStop(this.resolvedToolId);
        if (!this.matchesCloseDecision(closeDecision)) return stale();

        this.acquired = false;
      }
    }

    if (this.isAilyChatTool()) {
      // Retire the connection and its notice before Angular removes the panel.
      this.destroyPenpalConnection(false);
      Object.assign(closeDecision, { connection: null, remoteWindow: null, remoteApi: null });
      this.clearAiOperationNotice();
    }

    if (this.isStandalone) {
      this.settledCloseForDestroy = closeDecision;
      window['iWindow']?.close?.();
      return { ok: true, toolId: this.resolvedToolId, action: 'close', mode: 'window' };
    }

    if (closingToolId) {
      // Keep the settled policy decision for this document's destruction only.
      // A non-strict timeout may allow close, but remains an error in its log.
      this.settledCloseForDestroy = closeDecision;
      if (closingPresentationId) this.uiService.completeToolPresentationClose(closingToolId, closingPresentationId);
      else this.uiService.completeToolClose(closingToolId);
    } else {
      this.closing = false;
    }
    return { ok: true, toolId: closingToolId, action: 'close', mode: 'embedded' };
  }

  restart(): Promise<Record<string, unknown>> {
    if (this.isNativeObserver) return Promise.resolve({ ok: false, message: 'An observer cannot restart the execution Runtime.' });
    if (this.isBrowserExecution) return Promise.resolve({ ok: false, message: 'A Browser View cannot restart the shared execution Runtime.' });
    if (this.restartTask) {
      return this.restartTask;
    }

    const task = this.performRestart();
    this.restartTask = task;
    const clearRestartTask = () => {
      if (this.restartTask === task) {
        this.restartTask = null;
      }
    };
    void task.then(clearRestartTask, clearRestartTask);
    return task;
  }

  async restartFromSurface(): Promise<void> {
    if (this.canRetryInitialization) return this.initTool(true);
    const item = this.currentSubappCatalogItem;
    try {
      const result = await this.restart();
      if (result['ok'] !== true) this.reportSubappFailure('subapp.restart', 'restart-runtime', result, item);
    } catch (error) {
      this.reportSubappFailure('subapp.restart', 'restart-runtime', error, item);
    }
  }

  async prepareUpdate(options: ChildAppLifecycleOptions = {}): Promise<Record<string, unknown>> {
    const prepared = await this.notifyChildBeforeClose('update', options.strict === true);
    return prepared
      ? { ok: true, toolId: this.resolvedToolId, action: 'prepareUpdate' }
      : { ok: false, toolId: this.resolvedToolId, action: 'prepareUpdate', code: 'SUBAPP_UPDATE_BLOCKED',
        message: '子应用拒绝更新，可能存在未完成操作。' };
  }

  async runSubappVersionAction(event: Event): Promise<void> {
    event.stopPropagation();
    if (this.subappVersionActionBusy) return;

    const item = this.currentSubappCatalogItem;
    if (!item) return;

    if (this.isSubappRestartRequired) {
      this.confirmUpdatedSubappRestart();
      return;
    }

    if (!item.updatePolicy && item.updateAvailable) {
      await this.installSubappUpdate(item, false);
      return;
    }

    if (item.updateStatus.state === 'ready' || item.updateStatus.ready === true) {
      await this.installSubappUpdate(item, true);
      return;
    }

    if (item.updateStatus.state === 'failed') {
      await this.retrySubappUpdateDownload(item);
      return;
    }

  }

  async reloadChildUi(): Promise<void> {
    if (this.canRetryInitialization) return this.initTool(true);
    if (!this.config || !this.acquired || this.closing || this.hostStatus === 'closed') return;
    const previous = this.serverInfo;
    try {
      const hostInfo = await this.processService.ensureRunning(this.config.id);
      if (!this.initialized || this.closing || !this.acquired) return;
      // A replacement Runtime is already remounted by observeRuntime.
      if (previous?.url !== hostInfo.url || previous?.pid !== hostInfo.pid) return;
      await this.reloadChildFrame('manual');
    } catch (error) {
      this.hostStatus = 'error';
      this.errorMessage = error instanceof Error ? error.message : String(error);
      this.reportSubappFailure('subapp.reload-ui', 'reload-surface', error);
      this.cdr.markForCheck();
    }
  }

  private handleApiServerChange(): void {
    const nextApiServer = this.normalizeApiServer(this.configService.getCurrentApiServer());
    if (!nextApiServer || nextApiServer === this.lastKnownApiServer) {
      return;
    }

    const previousApiServer = this.lastKnownApiServer;
    this.lastKnownApiServer = nextApiServer;

    if (!this.initialized || !this.acquired || !this.isAilyChatTool()) {
      return;
    }

    this.log('service region changed', {
      previousApiServer,
      nextApiServer,
    });
    void this.restartForApiServerChange();
  }

  private restartForApiServerChange(): Promise<Record<string, unknown>> {
    return this.forceRestart();
  }

  private forceRestart(): Promise<Record<string, unknown>> {
    if (this.restartTask) {
      return this.restartTask;
    }

    // Host-owned recovery must be able to replace an unhealthy Runtime even
    // when the child cannot complete its normal beforeClose handshake.
    const task = this.performRestart(true);
    this.restartTask = task;
    const clearRestartTask = () => {
      if (this.restartTask === task) {
        this.restartTask = null;
      }
    };
    void task.then(clearRestartTask, clearRestartTask);
    return task;
  }

  private async performRestart(force = false): Promise<Record<string, unknown>> {
    if (this.isBrowserExecution) return { ok: false, message: 'A Browser View cannot restart the shared execution Runtime.' };
    if (!this.config) return { ok: false, code: 'SUBAPP_CONFIG_UNAVAILABLE', message: '子应用配置未就绪' };
    if (!force && !await this.notifyChildBeforeClose('restart')) {
      return { ok: false, code: 'SUBAPP_RESTART_BLOCKED', message: '子应用拒绝重启，可能存在未完成操作。' };
    }

    const itemBeforeRestart = this.currentSubappCatalogItem;
    const expectedVersion = itemBeforeRestart?.updateStatus.ready === true
      || itemBeforeRestart?.updateStatus.state === 'ready'
      ? String(itemBeforeRestart.availableVersion || '').trim()
      : String(itemBeforeRestart?.installedVersion || '').trim();
    if (!force && itemBeforeRestart
      && (itemBeforeRestart.updateStatus.ready === true
        || itemBeforeRestart.updateStatus.state === 'ready')
      && !isNewerVerifiedBlocklyChat(this.config, this.childVersion, expectedVersion)) {
      await this.subappManager.installUpdate(itemBeforeRestart.id);
    }
    const updatedConfig = getChildToolConfig(this.resolvedToolId);
    if (!updatedConfig) {
      return { ok: false, code: 'SUBAPP_CONFIG_UNAVAILABLE', message: `子应用配置未找到: ${this.resolvedToolId}` };
    }
    this.config = updatedConfig;
    this.childVersion = updatedConfig.version || '';
    this.titleKey = updatedConfig.titleKey;
    this.routePath = updatedConfig.routePath || `/child-tool/${updatedConfig.id}`;

    this.destroyPenpalConnection();
    this.serverInfo = null;
    this.iframeSrc = null;
    this.frameLoaded = false;
    this.hostStatus = 'closed';
    const startFailure = await this.startServer(true);
    const restartedStatus = this.hostStatus as HostStatus;
    if (restartedStatus === 'ready') {
      await this.subappManager.refresh(false);
      const runningVersion = String(this.childVersion || '').trim();
      if (expectedVersion && runningVersion !== expectedVersion
        && !isNewerVerifiedBlocklyChat(this.config, runningVersion, expectedVersion)) {
        this.subappRestartRequired = true;
        return {
          ok: false,
          code: 'SUBAPP_RUNTIME_VERSION_MISMATCH',
          toolId: this.resolvedToolId,
          action: 'restart',
          message: `子应用运行版本校验失败：应为 ${expectedVersion}，实际为 ${runningVersion || '未知'}`
        };
      }
      this.subappRestartRequired = false;
      return { ok: true, toolId: this.resolvedToolId, action: 'restart', host: this.hostAutomationStatus() };
    }
    return { ok: false, toolId: this.resolvedToolId, action: 'restart', ...startFailure,
      message: this.errorMessage || '子应用重启失败' };
  }

  async detach(options: ChildAppWindowPlacement = {}): Promise<Record<string, unknown>> {
    if (this.presentationId) return { ok: false, errorCode: 'SUBAPP_OWNER_PRESENTATION_MODE',
      message: 'Agent Browser Views support embedded presentation only.' };
    if (!this.config) return { ok: false, message: '子应用配置未就绪' };
    if (this.isStandalone) {
      return { ok: true, toolId: this.resolvedToolId, action: 'detach', message: '子应用已经处于独立窗口模式。' };
    }
    if (!await this.notifyChildBeforeClose('close')) {
      return { ok: false, message: '子应用拒绝切换到独立窗口，可能存在未完成操作。' };
    }

    const opened = this.uiService.openToolWindow(this.resolvedToolId, {
      title: this.getToolDisplayName(),
      ...options,
    });
    if (!opened) {
      return { ok: false, message: `无法为子应用创建独立窗口: ${this.resolvedToolId}` };
    }
    this.uiService.completeToolClose(this.resolvedToolId);
    return { ok: true, toolId: this.resolvedToolId, action: 'detach', mode: 'window' };
  }

  async embed(): Promise<Record<string, unknown>> {
    if (usesProjectToolView(this.resolvedToolId)) {
      return { ok: false, message: '请从积木工程顶栏切换到仿真画布。' };
    }

    if (!this.isStandalone) {
      return { ok: true, toolId: this.resolvedToolId, action: 'embed', message: '子应用已经处于内嵌模式。' };
    }
    if (!await this.notifyChildBeforeClose('close')) {
      return { ok: false, message: '子应用拒绝放回内嵌，可能存在未完成操作。' };
    }

    window['iWindow']?.goMain?.(this.routePath);
    return { ok: true, toolId: this.resolvedToolId, action: 'embed', mode: 'embedded' };
  }

  onFrameLoad(event: Event): void {
    const iframe = event.target as HTMLIFrameElement;
    this.childFrameElement = iframe;
    this.log('iframe load', {
      url: this.sanitizeUrl(this.serverInfo?.url),
      hasContentWindow: !!iframe.contentWindow,
      penpalState: this.penpalState
    });

    if (!iframe.contentWindow) {
      this.hostStatus = 'error';
      this.errorMessage = `${this.resolvedToolId} iframe did not expose contentWindow`;
      this.reportSubappFailure('subapp.start', 'attach-surface', { code: 'SUBAPP_IFRAME_UNAVAILABLE', message: this.errorMessage });
      return;
    }

    if (this.shouldReusePenpalConnection(iframe.contentWindow)) {
      this.log('iframe load ignored for existing Penpal session', {
        penpalState: this.penpalState,
        url: this.sanitizeUrl(this.serverInfo?.url)
      });
      return;
    }

    this.startPenpalConnection(iframe);
  }

  private async initTool(retry = false): Promise<void> {
    // Mount the native close bridge before waiting for the catalog, even when
    // the requested app is missing or initialization fails.
    this.currentUrl = this.router.url;
    this.hostStatus = 'starting';
    this.errorMessage = '';
    const toolId = this.resolveToolId();
    try {
      // initialize() caches its first result. Retry the catalog lookup without
      // restarting a shared Runtime owned by other windows.
      if (retry) await this.subappManager.refresh(false, true);
      else await this.subappManager.initialize();
      if (!this.initialized || this.closing || this.resolveToolId() !== toolId) return;
      await this.initializeToolFromCatalog(toolId);
    } catch (error) {
      if (!this.initialized || this.closing || this.resolveToolId() !== toolId) return;
      this.showConfigError(error instanceof Error ? error.message : String(error));
    }
  }

  private async initializeToolFromCatalog(nextToolId: string): Promise<void> {
    if (!nextToolId) {
      this.showConfigError('Child tool id is missing');
      return;
    }

    if (this.resolvedToolId !== nextToolId) {
      this.ailyChatSessionId = '';
    }

    this.log('init', {
      inputToolId: this.toolId,
      routeToolId: this.route.snapshot.paramMap.get('toolId'),
      resolvedToolId: nextToolId,
      currentUrl: this.router.url
    });

    if (this.acquired && this.resolvedToolId && this.resolvedToolId !== nextToolId) {
      await this.processService.release(this.resolvedToolId);
      this.acquired = false;
    }

    const config = getChildToolConfig(nextToolId);
    if (!config) {
      this.showConfigError(`Child tool is not registered: ${nextToolId}`);
      return;
    }
    if (config.app?.extension === true) {
      this.showConfigError(`${nextToolId} 是扩展服务，不支持在右侧面板或独立窗口中打开。`);
      return;
    }

    this.config = config;
    this.resolvedToolId = config.id;
    this.stopChatUpdateWatch?.();
    this.stopChatUpdateWatch = this.isAilyChatTool()
      ? this.chatUpdates.watch(() => this.confirmChatIdle()) : undefined;
    if (this.isAilyChatTool() && !this.resolveHostWorkspace()) {
      const revision = this.projectService.projectViewRevision;
      const hint = await window['projectLock']?.closedNavigationSession?.().catch(() => null);
      if (this.resolvedToolId === config.id && this.projectService.projectViewRevision === revision && !this.resolveHostWorkspace())
        this.closedNavigationSession = hint ?? null;
    }
    this.refreshAiOperationNotice();
    const catalogItemAtOpen = this.subappManager.state.apps.find(item => item.toolId === config.id);
    // Both products select the newest ready Chat at dispatch, even if the
    // startup catalog was stale when the panel opened.
    this.deferPreparedUpdateOnInitialLaunch = !this.isAilyChatTool() && catalogItemAtOpen?.installed === true
      && catalogItemAtOpen.updatePolicy?.install === 'next-launch'
      && catalogItemAtOpen.updateStatus.state !== 'ready'
      && catalogItemAtOpen.updateStatus.ready !== true;
    this.runtimeSubscription?.unsubscribe();
    this.runtimeSubscription = this.isNativeObserver ? null : this.processService.observeRuntime(config.id).subscribe(snapshot => {
      this.handleRuntimeSnapshot(snapshot);
    });
    this.childVersion = config.version || '';
    this.subappRestartRequired = false;
    this.titleKey = config.titleKey;
    this.routePath = config.routePath || `/child-tool/${config.id}`;
    this.registerHostController();

    if (this.isNativeObserver) {
      this.hostStatus = 'ready'; this.frameLoaded = false;
      await this.toolI18n.load(config.id);
      return; // Observation never acquires a process lease or starts a Runtime.
    }

    await Promise.all([
      this.initializeStandaloneProjectContext(),
      this.initializeStandaloneAuthContext(),
    ]);
    if (!this.initialized || this.closing || this.config !== config) return;

    this.log('config loaded', {
      id: config.id,
      childDir: config.childDir,
      entry: config.entry || 'index.js',
      uiIndex: config.uiIndex || 'ui/index.html'
    });

    await Promise.all([
      this.toolI18n.load(config.id),
      this.toolI18n.load('app-store'),
    ]);
    if (!this.initialized || this.closing || this.config !== config) return;
    this.log('i18n loaded');
    this.operationFailures.resolve('subapp.start', 'resolve-config', { toolId: config.id });
    // The runtime start owns its own 'starting' state and duplicate-start guard.
    this.hostStatus = 'idle';
    this.syncSubappRestartRequirement();
    await this.startServer(false);
  }

  private get currentSubappCatalogItem(): SubappCatalogItem | null {
    if (!this.resolvedToolId) return null;
    return this.subappManager.state.apps.find((item) => item.toolId === this.resolvedToolId) || null;
  }

  private syncSubappRestartRequirement(): void {
    const item = this.currentSubappCatalogItem;
    const processRunning = this.hostStatus === 'ready' || this.hostStatus === 'starting';
    if (!item?.installed || !this.childVersion || !processRunning) return;
    this.subappRestartRequired = subappNeedsRestart(item, this.childVersion, this.config);
  }

  private applySubappUpdateProgress(progress: SubappInstallProgress | null): void {
    const catalogId = this.currentSubappCatalogItem?.id;
    if (
      !catalogId
      || progress?.id !== catalogId
      || (progress.action !== 'install-update' && progress.action !== 'update')
    ) {
      if (!progress || progress?.id !== catalogId) {
        this.subappUpdateInProgress = false;
        this.subappUpdateProgress = 0;
      }
      return;
    }

    this.subappUpdateInProgress = progress.phase !== 'complete' && progress.phase !== 'error';
    this.subappUpdateProgress = Math.max(0, Math.min(100, Math.round(progress.percent || 0)));
  }

  private async retrySubappUpdateDownload(item: SubappCatalogItem): Promise<void> {
    const version = item.updateStatus.targetVersion || item.availableVersion;
    try {
      await this.subappManager.downloadUpdate(item.id, version || undefined);
    } catch (error) {
      this.reportSubappFailure('subapp.download-update', 'download', error, item, version ? async () => {
        if (!this.initialized || this.closing || this.resolveToolId() !== item.toolId) {
          throw new Error('原下载的子应用或版本已变更。');
        }
        return this.subappManager.resumeFailedUpdateDownload({
          id: item.id, toolId: item.toolId, packageName: item.packageName, installedVersion: item.installedVersion, version,
        });
      } : undefined);
    }
  }

  private async installSubappUpdate(item: SubappCatalogItem, staged: boolean): Promise<void> {
    const previousInstalledVersion = String(item.installedVersion || '').trim();
    const processRunning = this.hostStatus === 'ready' || this.hostStatus === 'starting';
    let forceClose = false;
    let processStopped = false;
    let updateInstalled = false;

    if (processRunning) {
      const confirmed = await this.confirmBusyForceClose('update');
      if (!confirmed) return;
      forceClose = true;
    }

    this.subappUpdateInProgress = true;
    this.subappUpdateProgress = 1;
    this.cdr.markForCheck();
    let stage = 'prepare';
    try {
      const preparation = await this.prepareUpdate({ strict: true });
      if (preparation['ok'] !== true) {
        throw Object.assign(new Error(String(preparation['message'] || '子应用尚未准备好更新')), { code: preparation['code'] });
      }
      // 宿主内更新：先停进程，界面保留并显示「正在更新」，完成后自动重启。
      if (this.resolvedToolId) {
        stage = 'stop-runtime';
        await this.processService.forceStop(this.resolvedToolId);
        processStopped = true;
      }
      stage = staged ? 'install-staged-update' : 'update-package';
      try {
        await (staged
          ? this.subappManager.installUpdate(item.id, { forceClose })
          : this.subappManager.update(item.id, { forceClose }));
        updateInstalled = true;
      } catch (error) {
        if (forceClose || !this.isBusyForceRequiredError(error)) {
          throw error;
        }
        const confirmed = await this.confirmBusyForceClose('update');
        if (!confirmed) return;
        forceClose = true;
        this.subappUpdateInProgress = true;
        this.cdr.markForCheck();
        await (staged
          ? this.subappManager.installUpdate(item.id, { forceClose: true })
          : this.subappManager.update(item.id, { forceClose: true }));
        updateInstalled = true;
      }

      stage = 'verify-version';
      const updatedItem = this.currentSubappCatalogItem;
      const updatedInstalledVersion = String(updatedItem?.installedVersion || '').trim();
      const shouldRestart = !!updatedItem?.installed
        && !!updatedInstalledVersion
        && updatedInstalledVersion !== previousInstalledVersion;
      this.message.success(this.translate.instant('APP_STORE.UPDATE_SUCCESS', {
        name: this.getToolDisplayName(),
      }));
      if (shouldRestart || forceClose || processRunning) {
        this.subappRestartRequired = false;
        await this.restartUpdatedSubapp();
      }
    } catch (error) {
      if (!this.isBusyCancelledError(error)) {
        this.reportSubappFailure('subapp.update', stage, error, item);
      }
      if (processRunning && processStopped && !updateInstalled) {
        try {
          await this.restartUpdatedSubapp();
        } catch (restartError) {
          this.reportSubappFailure('subapp.restart', 'restore-runtime', restartError, item);
        }
      }
    } finally {
      this.subappUpdateInProgress = false;
      this.cdr.markForCheck();
    }
  }

  private confirmBusyForceClose(action: 'update' | 'uninstall' | string): Promise<boolean> {
    const name = this.getToolDisplayName();
    const actionLabel = action === 'uninstall'
      ? this.translate.instant('APP_STORE.UNINSTALL')
      : this.translate.instant('APP_STORE.INSTALL_UPDATE');
    return new Promise((resolve) => {
      this.modal.confirm({
        nzClassName: 'subapp-service-confirm-modal',
        nzTitle: this.translate.instant('APP_STORE.BUSY_TITLE'),
        nzContent: this.translate.instant('APP_STORE.BUSY_MESSAGE', {
          name,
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

  private isBusyCancelledError(error: unknown): boolean {
    const err = error as { code?: string; message?: string } | null;
    if (!err) return false;
    if (err.code === 'EBUSY_CANCELLED') return true;
    return /已取消强制关闭|BUSY_CANCELLED/i.test(String(err.message || ''));
  }

  private async restartUpdatedSubapp(): Promise<void> {
    const item = this.currentSubappCatalogItem;
    this.subappRestartInProgress = true;
    try {
      const result = await this.mainUiAutomation.controlChildApp({
        toolId: this.resolvedToolId,
        action: 'restart',
      });
      if (result['ok'] !== true) {
        throw Object.assign(new Error(String(result['message'] || this.translate.instant('APP_STORE.RESTART_FAILED'))), {
          code: result['code'], detail: result['detail'],
        });
      }
      this.subappRestartRequired = false;
      this.message.success(this.translate.instant('APP_STORE.RESTART_SUCCESS', {
        name: this.getToolDisplayName(),
      }));
    } catch (error) {
      this.subappRestartRequired = true;
      this.reportSubappFailure('subapp.restart', 'restart-runtime', error, item);
    } finally {
      this.subappRestartInProgress = false;
      this.cdr.markForCheck();
    }
  }

  private confirmUpdatedSubappRestart(): void {
    const name = this.getToolDisplayName();
    this.modal.confirm({
      nzClassName: 'subapp-service-confirm-modal',
      nzTitle: this.translate.instant('APP_STORE.RESTART_CONFIRM', { name }),
      nzContent: this.translate.instant('APP_STORE.RESTART_HINT', { name }),
      nzOkText: this.translate.instant('APP_STORE.CONFIRM_RESTART'),
      nzCancelText: this.translate.instant('APP_STORE.CANCEL'),
      nzMaskClosable: false,
      nzOnOk: () => this.restartUpdatedSubapp(),
    });
  }

  private reportSubappFailure(operation: string, stage: string, error: unknown, item = this.currentSubappCatalogItem,
    retry?: () => Promise<unknown>, title = this.getToolDisplayName()): void {
    const toolId = item?.toolId || this.resolvedToolId || this.resolveToolId();
    this.operationFailures.report({
      operation, stage, error, retry, title,
      target: {
        ...(toolId ? { toolId } : {}),
        ...(this.childVersion ? { runningVersion: this.childVersion } : {}),
        ...(this.serverInfo?.pid ? { runtimePid: this.serverInfo.pid } : {}),
        ...(item ? {
          catalogId: item.id, packageName: item.packageName,
          installedVersion: item.installedVersion || '',
          targetVersion: item.updateStatus.targetVersion || item.availableVersion,
          updateStage: item.updateStatus.state,
        } : {}),
      },
    });
  }

  private registerHostController(): void {
    this.unregisterHostController?.();
    this.unregisterHostController = this.childHostRegistry.register(this.resolvedToolId, {
      status: () => this.hostAutomationStatus(),
      reportIssue: () => this.reportChatSessionIssue(),
      restart: () => this.restart(),
      close: options => this.close(options),
      detach: options => this.detach(options),
      embed: () => this.embed(),
      prepareUpdate: options => this.prepareUpdate(options),
    }, {
      instanceId: this.hostContextId,
      surface: this.resolveLaunchContext().surface,
      primary: this.resolveLaunchContext().surface === 'default',
    });
  }

  private hostAutomationStatus(): Record<string, unknown> {
    return {
      activeChatSessionId: this.isAilyChatTool() ? this.ailyChatSessionId || null : null,
      status: this.hostStatus,
      frameLoaded: this.frameLoaded,
      penpalState: this.penpalState,
      closing: this.closing,
      error: this.errorMessage || null,
      version: this.childVersion || null,
      pid: this.serverInfo?.pid ?? null,
      port: this.serverInfo?.port ?? null,
    };
  }

  private async reportChatSessionIssue(): Promise<Record<string, unknown>> {
    const sessionId = this.ailyChatSessionId;
    if (!this.isAilyChatTool() || !sessionId || typeof this.remoteApi?.reportSessionIssue !== 'function') {
      return { ok: true, skipped: true };
    }
    try {
      return await this.remoteApi.reportSessionIssue({ sessionId });
    } catch {
      // Supplementary diagnostics must not affect the host or the active turn.
      return { ok: false };
    }
  }

  private async startServer(restart: boolean, repairedVersion?: string): Promise<{ code?: string; detail?: string } | void> {
    if (!this.config) return;
    if (!restart && (this.hostStatus === 'starting' || this.hostStatus === 'ready')) {
      return;
    }

    const toolId = this.config.id;
    const item = this.currentSubappCatalogItem;
    this.hostStatus = 'starting';
    this.errorMessage = '';
    this.frameLoaded = false;
    this.uiHealthFailed = false;
    this.childToolUrl = '';
    this.destroyPenpalConnection();
    this.log(restart ? 'restart server' : 'start server');

    if (this.isBrowserExecution) {
      this.iframeSrc = null; this.browserSurfaceVisible = true;
      return; // The presentation controller owns its independent UI lease/ref.
    }

    try {
      const deferPreparedUpdate = !restart && (Boolean(repairedVersion) || this.deferPreparedUpdateOnInitialLaunch);
      this.deferPreparedUpdateOnInitialLaunch = false;
      const hostInfo = restart
        ? await this.processService.restart(toolId)
        : await this.processService.acquire(toolId, { deferPreparedUpdate });
      if (!restart && (!this.initialized || this.closing || this.resolvedToolId !== toolId)) {
        // A close during acquire runs ngOnDestroy before the lease is available.
        await this.processService.release(toolId);
        return;
      }
      this.serverInfo = hostInfo;
      this.acquired = true;
      this.adoptRuntimeConfig(this.serverInfo);
      const childToolUrl = this.buildChildToolUrl(this.serverInfo.url);
      this.childToolUrl = childToolUrl;
      this.log('server acquired', this.sanitizeHostInfo(this.serverInfo));
      this.log('iframe url prepared', this.sanitizeUrl(childToolUrl));
      this.iframeSrc = this.sanitizer.bypassSecurityTrustResourceUrl(childToolUrl);
      this.hostStatus = 'ready';
      this.operationFailures.resolve('subapp.start', 'start-runtime', { toolId });
    } catch (error) {
      this.hostStatus = 'error';
      this.errorMessage = error instanceof Error ? error.message : String(error || '');
      this.logError('start failed', this.errorMessage);
      if (!restart && !repairedVersion) {
        const installedVersion = item?.installedVersion;
        const retry = item?.installed && installedVersion && !this.acquired ? async () => {
          const current = () => {
            const selected = this.currentSubappCatalogItem;
            return this.initialized && !this.closing && this.resolveToolId() === toolId && this.resolvedToolId === toolId &&
              this.hostStatus === 'error' && !this.acquired && selected?.id === item.id &&
              selected.packageName === item.packageName && selected.installedVersion === installedVersion;
          };
          if (!current()) throw new Error('原启动失败的子应用或版本已变更。');
          const result = await this.subappManager.repair(item.id, installedVersion, item.packageName);
          if (result['ok'] !== true) return result;
          if (!current()) throw new Error('子应用已修复，但当前启动目标已变更。');
          const startFailure = await this.startServer(false, installedVersion);
          return this.hostStatus === 'ready' && this.childVersion === installedVersion ? result
            : { ok: false, ...startFailure, error: this.errorMessage || '子应用未按原版本启动。' };
        } : undefined;
        this.reportSubappFailure('subapp.start', 'start-runtime', error, item, retry);
      }
      const issue = error as { code?: unknown; detail?: unknown; stderr?: unknown } | null;
      const detail = issue?.detail ?? issue?.stderr;
      return {
        code: typeof issue?.code === 'string' ? issue.code : undefined,
        detail: typeof detail === 'string' ? detail : undefined,
      };
    }
  }

  private adoptRuntimeConfig(hostInfo: ChildToolHostInfo): void {
    const config = hostInfo.runtimeConfig;
    if (!config) return;
    this.config = config;
    this.childVersion = config.version || '';
    this.titleKey = config.titleKey;
    this.routePath = config.routePath || `/child-tool/${config.id}`;
    this.syncSubappRestartRequirement();
  }

  onBrowserSurfaceReady(hostInfo: ChildToolHostInfo): void {
    this.serverInfo = hostInfo; this.adoptRuntimeConfig(hostInfo);
    this.hostStatus = 'ready'; this.frameLoaded = true; this.uiHealthFailed = false;
    this.cdr.markForCheck();
  }

  onBrowserSurfaceFailed(message: string): void {
    this.hostStatus = 'error'; this.frameLoaded = false; this.errorMessage = message;
    this.cdr.markForCheck();
  }

  private handleRuntimeSnapshot(snapshot: ChildToolRuntimeSnapshot): void {
    const recoveredHost = snapshot.hostInfo;
    if (
      !this.initialized
      || !this.acquired
      || this.closing
      || snapshot.state !== 'ready'
      || !recoveredHost?.url
      || !this.serverInfo
    ) {
      return;
    }

    const sameRuntime = this.serverInfo.url === recoveredHost.url
      && this.serverInfo.pid === recoveredHost.pid
      && this.serverInfo.entry === recoveredHost.entry
      && this.serverInfo.packagePath === recoveredHost.packagePath;
    if (sameRuntime) return;

    this.log('adopt recovered Runtime', {
      previous: this.sanitizeHostInfo(this.serverInfo),
      recovered: this.sanitizeHostInfo(recoveredHost),
    });
    this.serverInfo = recoveredHost;
    this.adoptRuntimeConfig(recoveredHost);
    this.childToolUrl = this.buildChildToolUrl(recoveredHost.url);
    this.frameLoaded = false;
    this.uiHealthFailed = false;
    this.hostStatus = 'starting';
    this.errorMessage = '';
    this.destroyPenpalConnection();
    this.iframeSrc = null;
    this.cdr.detectChanges();

    setTimeout(() => {
      if (!this.initialized || this.closing || this.serverInfo !== recoveredHost) return;
      this.ngZone.run(() => {
        this.iframeSrc = this.sanitizer.bypassSecurityTrustResourceUrl(
          this.withReloadToken(this.childToolUrl),
        );
        this.cdr.markForCheck();
      });
    }, 0);
  }

  private startPenpalConnection(iframe: HTMLIFrameElement): void {
    this.destroyPenpalConnection();
    const operationScope = this.aiOperationStateScope;
    this.penpalRemoteWindow = iframe.contentWindow;
    this.penpalState = 'connecting';

    const allowedOrigin = this.serverInfo?.origin || this.resolveOrigin(this.serverInfo?.url);
    this.log('penpal connect', {
      allowedOrigin: allowedOrigin || '*',
      iframeUrl: this.sanitizeUrl(this.serverInfo?.url)
    });

    const messenger = new WindowMessenger({
      remoteWindow: iframe.contentWindow!,
      allowedOrigins: allowedOrigin ? [allowedOrigin] : ['*']
    });

    this.childReadyTimer = setTimeout(() => {
      if (!this.frameLoaded) {
        this.ngZone.run(() => {
          this.penpalState = 'failed';
          this.uiHealthFailed = true;
          this.hostStatus = 'error';
          this.errorMessage = `${this.resolvedToolId} UI did not report ready`;
          this.reportSubappFailure('subapp.start', 'wait-ui-ready', { code: 'SUBAPP_UI_READY_TIMEOUT', message: this.errorMessage });
        });
      }
    }, 10000);

    this.penpalConnection = connect({
      messenger,
      methods: {
        getHostContext: () => this.createHostContext(),
        partitionManagerRequest: (request: any) => {
          if (this.resolvedToolId !== 'ffs-manager-child') return { success: false, error: '分区项目接口仅供分区管理子应用使用。' };
          return this.ngZone.run(() => this.uiService.partitionManagerRequest(request));
        },
        setDevelopmentMode: (payload: { mode?: string } = {}) => {
          return this.ngZone.run(() => this.setChatDevelopmentMode(payload));
        },
        childReady: (payload: any) => {
          this.ngZone.run(() => {
            this.log('child ready', payload || {});
            this.frameLoaded = true;
            this.uiHealthFailed = false;
            this.hostStatus = 'ready';
            this.errorMessage = '';
            if (payload?.pid && this.serverInfo) {
              this.serverInfo = { ...this.serverInfo, pid: Number(payload.pid) || this.serverInfo.pid };
            }
            this.clearChildReadyTimer();
          });
        },
        childError: (error: any) => {
          this.ngZone.run(() => this.handleChildError(error));
        },
        notifyUserInteraction: (payload: any) => this.notifyUserInteraction(payload),
        reportHostMessage: (payload: any) => this.ngZone.run(() => this.reportHostMessage(payload)),
        requestRuntimeRecovery: (payload: any = {}) => this.ngZone.run(() => this.requestRuntimeRecovery(payload)),
        requestClose: () => {
          this.ngZone.run(() => {
            void this.close();
          });
        },
        requestRestart: () => {
          this.ngZone.run(() => {
            void this.restartFromSurface();
          });
        },
        openExternal: (url: string) => {
          (window as any).electronAPI?.other?.openByBrowser?.(url);
        },
        startGithubLogin: (payload: { inviteCode?: string } = {}) => this.startGithubLogin(payload),
        requestLogin: (payload: { reason?: string } = {}) => this.requestHostLogin(payload),
        requestServiceRegion: (payload: { regionKey?: string } = {}) => this.requestHostServiceRegion(payload),
        openUserSubscription: () => this.openUserSubscription(),
        selectChatResources: (payload: ChatResourcePickerRequest = {}) => this.selectChatResources(payload),
        listChildApps: (payload: { limit?: number } = {}) => this.listChatChildApps(payload),
        openChildApp: (payload: { toolId?: string; mode?: 'embedded' | 'window' } = {}) => this.openChatChildApp(payload),
        openChildSurfaceWindow: (payload: ChildSurfaceWindowRequest = {}) => this.openChildSurfaceWindow(payload),
        openNativeWebviewSurface: (payload: Record<string, unknown> = {}) => this.openNativeWebviewSurface(payload),
        setNativeWebviewSurfaceBounds: (payload: Record<string, unknown> = {}) => this.setNativeWebviewSurfaceBounds(payload),
        commandNativeWebviewSurface: (payload: Record<string, unknown> = {}) => this.commandNativeWebviewSurface(payload),
        closeNativeWebviewSurface: () => this.closeNativeWebviewSurface(),
        focusChildFrame: () => this.focusChildFrame(),
        writeClipboardText: (payload: { text?: string } = {}) => this.writeClipboardText(payload),
        openFile: (payload: { path?: string } = {}) => this.openFile(payload),
        reportAiOperationState: (payload: unknown = {}) => {
          return this.ngZone.run(() => this.reportAiOperationState(payload, operationScope));
        },
        reportActiveChatSession: (payload: { sessionId?: string | null } = {}) => {
          return this.ngZone.run(() => this.reportActiveChatSession(payload));
        },
        reportStartupPhase: (payload: { phase?: string; durationMs?: number } = {}) => {
          const phase = String(payload.phase || '').trim().slice(0, 80);
          const durationMs = Math.max(0, Math.round(Number(payload.durationMs) || 0));
          if (phase) this.log('startup phase', { phase, durationMs });
          return { ok: true };
        },
        setSubappSurfaceState: (payload: {
          sessionId?: string;
          toolId?: string;
          surfaceState?: 'collapsed' | 'expanded';
        } = {}) => this.ngZone.run(() => this.setSubappSurfaceState(payload)),
        sendToolSignal: async (signal: string, payload: any = {}) => {
          return await this.sendToolSignalFromChild(signal, payload);
        }
      }
    });

    const connection = this.penpalConnection;
    void connection.promise
      .then(remote => {
        if (this.penpalConnection !== connection) return;
        this.log('penpal connected');
        this.remoteApi = remote;
        this.penpalState = 'connected';
        this.flushPendingExternalInputSignals();
        this.syncHostContext();
        this.pushChildAuthState();
        this.pushChatSubappActivities();
      })
      .catch(error => {
        // A restart may destroy the previous handshake after a new one has begun.
        if (this.penpalConnection !== connection) return;
        this.ngZone.run(() => {
          this.penpalState = 'failed';
          this.hostStatus = 'error';
          this.errorMessage = error instanceof Error ? error.message : String(error || 'Penpal connection failed');
          this.reportSubappFailure('subapp.start', 'connect-surface', error);
          this.clearChildReadyTimer();
        });
      });
  }

  onNativeObserverError(message: string): void {
    this.handleChildError(message);
    this.cdr.markForCheck();
  }

  private handleChildError(error: any): void {
    const message = this.stringifyHostMessageValue(error?.message ?? error) || `${this.resolvedToolId} child error`;
    const detail = this.stringifyHostMessageValue(error?.detail ?? error?.stack ?? error?.message ?? error) || message;

    this.frameLoaded = false;
    this.uiHealthFailed = true;
    this.hostStatus = 'error';
    this.errorMessage = message;
    this.logError('child error', this.errorMessage);
    this.reportSubappFailure('subapp.ui-error', 'child-surface', { message, detail, code: error?.code });
    this.clearChildReadyTimer();
  }

  private reportHostMessage(payload: any): { ok: boolean; error?: string } {
    const hostMessage = this.normalizeHostMessage(payload);
    if (!hostMessage) {
      return { ok: false, error: 'message is required' };
    }

    this.emitHostMessage(hostMessage);
    return { ok: true };
  }

  private requestRuntimeRecovery(payload: any): Record<string, unknown> {
    if (!this.isAilyChatTool()) {
      return { ok: false, accepted: false, reason: 'unsupported-tool' };
    }
    if (this.runtimeRecoveryScheduled || this.restartTask || this.switchingChatVersion) {
      return { ok: true, accepted: true, reason: 'already-in-progress' };
    }

    const now = Date.now();
    this.runtimeRecoveryRequestTimes = this.runtimeRecoveryRequestTimes.filter(
      timestamp => now - timestamp < this.runtimeRecoveryWindowMs,
    );
    if (this.runtimeRecoveryRequestTimes.length >= this.maxRuntimeRecoveriesPerWindow) {
      this.logError('Runtime recovery budget exhausted', {
        signature: String(payload?.signature || ''),
        commandType: String(payload?.commandType || ''),
        errorCode: String(payload?.errorCode || ''),
      });
      return { ok: false, accepted: false, reason: 'recovery-budget-exhausted' };
    }

    this.runtimeRecoveryRequestTimes.push(now);
    this.runtimeRecoveryScheduled = true;
    const diagnostic = {
      signature: String(payload?.signature || '').slice(0, 160),
      commandType: String(payload?.commandType || '').slice(0, 80),
      errorCode: String(payload?.errorCode || '').slice(0, 80),
      requestId: String(payload?.requestId || '').slice(0, 120),
      sessionId: String(payload?.sessionId || '').slice(0, 160),
      attempt: this.runtimeRecoveryRequestTimes.length,
    };
    this.logError('critical child recovery exhausted; replacing Runtime', diagnostic);
    this.reportHostMessage({
      state: 'warning',
      title: `${this.getToolDisplayName()} Runtime 恢复`,
      message: '关键会话恢复连续失败，宿主正在替换 Runtime。',
      detail: JSON.stringify(diagnostic),
      showMessage: false,
      sendToLog: true,
    });

    setTimeout(() => {
      this.ngZone.run(() => {
        this.runtimeRecoveryScheduled = false;
        void this.forceRestart().then(result => {
          if (result['ok'] !== true) this.logError('Runtime recovery restart failed', result);
        }).catch(error => this.logError('Runtime recovery restart failed', error));
      });
    }, 0);
    return { ok: true, accepted: true };
  }

  private normalizeHostMessage(payload: any): NormalizedHostMessage | null {
    const data = this.isRecord(payload) ? payload : { message: payload };
    const title = this.stringifyHostMessageValue(data['title']) || this.getToolDisplayName();
    const text = this.stringifyHostMessageValue(data['message'] ?? data['text'] ?? data['detail']);
    const detail = this.stringifyHostMessageValue(data['detail'] ?? data['message'] ?? data['text']);

    if (!text && !detail) {
      return null;
    }

    const state = this.normalizeHostMessageState(data['state'] ?? data['level'] ?? data['type']);
    return {
      title,
      ...(typeof data['code'] === 'string' ? { code: data['code'] } : {}),
      text: text || detail,
      detail: detail || text,
      state,
      logState: this.toLogState(state),
      showMessage: data['showMessage'] !== false,
      sendToLog: data['sendToLog'] !== false,
      duration: this.normalizeMessageDuration(data['duration'] ?? data['nzDuration'])
    };
  }

  private emitHostMessage(hostMessage: NormalizedHostMessage): void {
    if (hostMessage.showMessage) {
      const text = hostMessage.title
        ? `${hostMessage.title}: ${hostMessage.text}`
        : hostMessage.text;
      const options = hostMessage.duration === undefined ? undefined : { nzDuration: hostMessage.duration };

      switch (hostMessage.state) {
        case 'success':
          this.message.success(text, options);
          break;
        case 'warning':
          this.message.warning(text, options);
          break;
        case 'error':
          this.reportSubappFailure('subapp.reported-error', 'child-report', {
            message: hostMessage.text, detail: hostMessage.detail, code: hostMessage.code,
          }, undefined, undefined, hostMessage.title);
          return;
        case 'loading':
          this.message.loading(text, options);
          break;
        default:
          this.message.info(text, options);
          break;
      }
    }

    if (hostMessage.sendToLog) {
      this.logService.update({
        title: hostMessage.title,
        detail: hostMessage.detail,
        state: hostMessage.logState
      });
    }
  }

  private normalizeHostMessageState(state: any): HostMessageState {
    const normalized = String(state || 'info').trim().toLowerCase();
    if (normalized === 'success' || normalized === 'done') return 'success';
    if (normalized === 'warn' || normalized === 'warning') return 'warning';
    if (normalized === 'error' || normalized === 'failed' || normalized === 'fatal') return 'error';
    if (normalized === 'loading' || normalized === 'doing') return 'loading';
    return 'info';
  }

  private toLogState(state: HostMessageState): string {
    if (state === 'success') return 'done';
    if (state === 'warning') return 'warn';
    if (state === 'loading') return 'doing';
    return state;
  }

  private normalizeMessageDuration(duration: any): number | undefined {
    if (duration === undefined || duration === null || duration === '') return undefined;
    const value = Number(duration);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }

  private getToolDisplayName(): string {
    const translated = this.titleKey ? this.translate.instant(this.titleKey) : '';
    if (typeof translated === 'string' && translated && translated !== this.titleKey) {
      return translated;
    }
    return this.resolvedToolId || this.toolId || 'Child tool';
  }

  private stringifyHostMessageValue(value: any): string {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value.trim();
    if (value instanceof Error) return value.message || String(value);
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);

    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  private normalizeApiServer(value: unknown): string {
    return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
  }

  private isRecord(value: any): value is Record<string, any> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  private destroyPenpalConnection(preserveKnownRuns = true): void {
    this.settledCloseForDestroy = null;
    this.clearChildReadyTimer();
    const retain = preserveKnownRuns && this.isAilyChatTool() && this.aiOperationVersion2
      && this.aiOperationProtocol?.hasRunning;
    this.aiOperationStateScope = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    this.aiOperationProtocol?.reset(this.aiOperationStateScope, !!retain);
    this.aiOperationVersion2 = !!retain;
    this.aiSnapshotKnown = false;
    this.aiLegacyRunning = false;
    this.aiLegacyRunSessionId = '';
    this.aiLegacyStopping = false;
    this.setAilyChatOperationActive(!!retain && this.aiOperationProtocol.hasActive,
      retain ? this.aiOperationProtocol.selected?.owner.sessionId : '');
    this.aiOperationRegistry.setActive(`child-chat-run:${this.hostContextId}`, !!retain, {
      projectPath: this.projectService.currentProjectPath,
      sessionId: retain ? this.aiOperationProtocol.selected?.owner.sessionId : null,
    });
    void this.closeNativeWebviewSurface();
    this.remoteApi = null;
    if (this.penpalConnection) {
      this.penpalConnection.destroy();
      this.penpalConnection = null;
    }
    this.penpalRemoteWindow = null;
    this.penpalState = 'idle';
  }

  private isWebviewDebuggerTool(): boolean {
    return this.resolvedToolId === 'webview-debugger';
  }

  private getWebviewDebuggerSurfaceApi(): any {
    return (window as any).electronAPI?.webviewDebuggerSurface;
  }

  private normalizeWebviewDebuggerBounds(payload: Record<string, unknown>): Record<string, number> | null {
    const iframe = this.childFrameElement;
    if (!iframe) return null;
    const frameRect = iframe.getBoundingClientRect();
    const local = this.isRecord(payload['bounds']) ? payload['bounds'] : payload;
    const scaleX = frameRect.width / Math.max(1, iframe.clientWidth);
    const scaleY = frameRect.height / Math.max(1, iframe.clientHeight);
    const x = Math.max(0, Number(local['x']) || 0);
    const y = Math.max(0, Number(local['y']) || 0);
    const width = Math.max(1, Number(local['width']) || 1);
    const height = Math.max(1, Number(local['height']) || 1);
    return {
      x: Math.round(frameRect.left + x * scaleX),
      y: Math.round(frameRect.top + y * scaleY),
      width: Math.round(width * scaleX),
      height: Math.round(height * scaleY),
    };
  }

  private async openNativeWebviewSurface(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const api = this.getWebviewDebuggerSurfaceApi();
    if (!this.isWebviewDebuggerTool() || !api) {
      return { ok: false, errorCode: 'WEBVIEW_NATIVE_UNAVAILABLE', error: 'Native WebView surface is unavailable' };
    }
    const bounds = this.normalizeWebviewDebuggerBounds(payload);
    if (!bounds) {
      return { ok: false, errorCode: 'WEBVIEW_FRAME_UNAVAILABLE', error: 'Child frame geometry is unavailable' };
    }
    await this.closeNativeWebviewSurface();
    const result = await api.create({
      url: String(payload['url'] || 'about:blank'),
      bounds,
      visible: this.active,
    });
    if (result?.ok !== true || !result?.surfaceId) return result;
    this.webviewDebuggerSurfaceId = String(result.surfaceId);
    this.webviewDebuggerSurfaceBounds = bounds;
    this.webviewDebuggerSurfaceEventCleanup = api.onEvent((event: any) => {
      if (String(event?.surfaceId || '') !== this.webviewDebuggerSurfaceId) return;
      void Promise.resolve(this.remoteApi?.setNativeWebviewState?.(event)).catch(error => {
        this.logError('native WebView event forward failed', error);
      });
    });
    return result;
  }

  private async setNativeWebviewSurfaceBounds(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const api = this.getWebviewDebuggerSurfaceApi();
    if (!this.isWebviewDebuggerTool() || !api || !this.webviewDebuggerSurfaceId) {
      return { ok: false, errorCode: 'WEBVIEW_NATIVE_UNAVAILABLE', error: 'Native WebView surface is unavailable' };
    }
    const bounds = this.normalizeWebviewDebuggerBounds(payload);
    if (!bounds) {
      return { ok: false, errorCode: 'WEBVIEW_FRAME_UNAVAILABLE', error: 'Child frame geometry is unavailable' };
    }
    this.webviewDebuggerSurfaceBounds = bounds;
    return await api.setBounds({
      surfaceId: this.webviewDebuggerSurfaceId,
      bounds,
      visible: this.active && payload['visible'] !== false,
    });
  }

  private async syncWebviewDebuggerSurfaceVisibility(): Promise<void> {
    const api = this.getWebviewDebuggerSurfaceApi();
    if (!api || !this.webviewDebuggerSurfaceId || !this.webviewDebuggerSurfaceBounds) return;
    await api.setBounds({
      surfaceId: this.webviewDebuggerSurfaceId,
      bounds: this.webviewDebuggerSurfaceBounds,
      visible: this.active,
    }).catch(() => undefined);
  }

  private async commandNativeWebviewSurface(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const api = this.getWebviewDebuggerSurfaceApi();
    if (!this.isWebviewDebuggerTool() || !api || !this.webviewDebuggerSurfaceId) {
      return { ok: false, errorCode: 'WEBVIEW_NATIVE_UNAVAILABLE', error: 'Native WebView surface is unavailable' };
    }
    return await api.command({
      surfaceId: this.webviewDebuggerSurfaceId,
      action: String(payload['action'] || ''),
      params: this.isRecord(payload['params']) ? payload['params'] : {},
    });
  }

  private async closeNativeWebviewSurface(): Promise<Record<string, unknown>> {
    const surfaceId = this.webviewDebuggerSurfaceId;
    this.webviewDebuggerSurfaceId = '';
    this.webviewDebuggerSurfaceBounds = null;
    this.webviewDebuggerSurfaceEventCleanup?.();
    this.webviewDebuggerSurfaceEventCleanup = null;
    const api = this.getWebviewDebuggerSurfaceApi();
    if (!surfaceId || !api) return { ok: true, destroyed: false };
    return await api.destroy({ surfaceId }).catch(error => ({
      ok: false,
      error: error instanceof Error ? error.message : String(error || 'Unable to close native WebView surface'),
    }));
  }

  private async reloadChildFrame(reason: 'manual'): Promise<void> {
    if (!this.childToolUrl || this.hostStatus === 'closed') return;

    this.log('reload child UI', { reason });
    this.frameLoaded = false;
    this.uiHealthFailed = false;
    this.hostStatus = 'starting';
    this.errorMessage = '';
    this.destroyPenpalConnection();
    this.iframeSrc = null;
    this.cdr.detectChanges();

    await new Promise<void>(resolve => setTimeout(resolve, 0));
    const reloadUrl = this.withReloadToken(this.childToolUrl);
    this.ngZone.run(() => {
      this.iframeSrc = this.sanitizer.bypassSecurityTrustResourceUrl(reloadUrl);
      this.cdr.markForCheck();
    });
  }

  private withReloadToken(value: string): string {
    try {
      const url = new URL(value);
      url.searchParams.set('_ailyUiReload', String(Date.now()));
      return url.toString();
    } catch {
      const separator = value.includes('?') ? '&' : '?';
      return `${value}${separator}_ailyUiReload=${Date.now()}`;
    }
  }

  private shouldReusePenpalConnection(contentWindow: Window): boolean {
    return !!this.penpalConnection
      && this.penpalRemoteWindow === contentWindow
      && (this.penpalState === 'connecting' || this.penpalState === 'connected');
  }

  private async notifyChildBeforeClose(reason: ChildLifecycleReason, strict = false): Promise<boolean> {
    if (this.beforeCloseTask) {
      return this.beforeCloseTask;
    }

    const task = this.runChildBeforeClose(reason, strict);
    this.beforeCloseTask = task;
    const clearBeforeCloseTask = () => {
      if (this.beforeCloseTask === task) {
        this.beforeCloseTask = null;
      }
    };
    void task.then(clearBeforeCloseTask, clearBeforeCloseTask);
    return task;
  }

  private async runChildBeforeClose(reason: ChildLifecycleReason, strict: boolean): Promise<boolean> {
    if (this.isNativeObserver) return true; // No process/resource lease belongs to this view.
    const beforeClose = this.remoteApi?.beforeClose;
    if (typeof beforeClose !== 'function') {
      return !strict;
    }

    try {
      const result = await this.withTimeout(
        Promise.resolve(beforeClose({
          reason,
          waitForDecision: true,
          toolId: this.resolvedToolId,
          context: this.createHostContext()
        })),
        reason === 'restart' || reason === 'update' ? 10_000 : 1500
      );
      const canClose = await resolveChildCloseDecision(this.remoteApi, result);

      if (!canClose) {
        const message = this.stringifyHostMessageValue(result?.message || result?.reason)
          || this.translateWithFallback(this.key('CLOSE_BLOCKED'), {
            zh_cn: '子应用暂时不能关闭',
            zh_hk: '子應用暫時不能關閉',
            default: 'Child app is not ready to close'
          });
        this.message.warning(message);
        this.log('beforeClose blocked', {
          reason,
          message
        });
        return false;
      }

      this.log('beforeClose complete', {
        reason,
        result: this.sanitizeLifecycleResult(result)
      });
      return true;
    } catch (error) {
      const errorRecord = this.isRecord(error) ? error : {};
      const errorMessage = this.stringifyHostMessageValue(errorRecord['message'] ?? error)
        || 'Unknown child lifecycle error';
      const errorCode = this.stringifyHostMessageValue(errorRecord['code'] ?? errorRecord['penpalCode']);
      this.logError(
        'beforeClose failed',
        `reason=${reason}${errorCode ? ` code=${errorCode}` : ''} error=${errorMessage}`
      );
      // A lost partition UI handshake must never silently discard its draft.
      return !strict && this.resolvedToolId !== 'ffs-manager-child';
    }
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
      promise
        .then(value => resolve(value))
        .catch(error => reject(error))
        .finally(() => clearTimeout(timeout));
    });
  }

  private sanitizeLifecycleResult(result: any): any {
    if (!result || typeof result !== 'object') {
      return result;
    }

    return {
      ...result,
      context: undefined
    };
  }

  private clearChildReadyTimer(): void {
    if (this.childReadyTimer) {
      clearTimeout(this.childReadyTimer);
      this.childReadyTimer = null;
    }
  }

  private async pushHostContext(refreshSnapshot = false): Promise<void> {
    if (!this.remoteApi?.setHostContext) {
      return;
    }

    const context = this.createHostContext();
    try {
      await Promise.resolve(this.remoteApi.setHostContext(context));
      if (refreshSnapshot && typeof this.remoteApi.refreshHostSnapshot === 'function') {
        await Promise.resolve(this.remoteApi.refreshHostSnapshot());
      }
    } catch {
      // Keep iframe usable; a later sync or active switch will retry.
    }
  }

  private syncHostContext(refreshSnapshot = false): void {
    if (this.remoteApi?.setHostContext) {
      void this.pushHostContext(refreshSnapshot);
    }
  }

  private forwardToolSignal(action: any): void {
    if (action?.action !== 'signal' || action?.type !== 'tool') return;
    if (action?.payload?.source === this.childSignalSource()) return;

    const payload = this.cloneSignalPayload(action.payload);
    const resourceRequest = toHostResourceLifecycleRequest(String(action.data || ''), payload);
    // Resource handoff is delivered directly to every compatible running
    // Runtime by SubappResourceLifecycleService. Keeping it out of the iframe
    // path makes the handoff independent of full/compact UI lifecycle.
    if (resourceRequest) return;
    const forwardedSignal = {
      action: action.action,
      type: action.type,
      data: action.data,
      payload
    };
    if (typeof this.remoteApi?.handleToolSignal !== 'function') {
      if (String(action.data || '') === `${this.resolvedToolId}:external-input`) {
        if (this.pendingExternalInputSignals.length >= 8) {
          this.pendingExternalInputSignals.shift();
        }
        this.pendingExternalInputSignals.push(forwardedSignal);
      }
      return;
    }
    const task = Promise.resolve(this.remoteApi.handleToolSignal(forwardedSignal))
      .then(() => undefined)
      .catch(() => undefined);

    if (Array.isArray(action?.payload?.waitFor)) {
      action.payload.waitFor.push(task);
    } else {
      void task.catch(() => undefined);
    }
  }

  private flushPendingExternalInputSignals(): void {
    if (typeof this.remoteApi?.handleToolSignal !== 'function') return;
    const pending = this.pendingExternalInputSignals.splice(0);
    void pending.reduce(
      (previous, signal) => previous.then(() =>
        Promise.resolve(this.remoteApi?.handleToolSignal(signal)).then(() => undefined),
      ),
      Promise.resolve(),
    ).catch(() => undefined);
  }

  private async sendToolSignalFromChild(signal: string, payload: any = {}): Promise<{ ok: boolean; waitFor: number }> {
    const waitFor: Promise<void>[] = [];
    const nextPayload = {
      ...(payload || {}),
      source: this.childSignalSource(),
      senderToolId: this.resolvedToolId,
      senderContextId: this.hostContextId,
    };

    if (signal === 'serial-monitor:disconnect') {
      nextPayload.waitFor = waitFor;
    }

    this.uiService.sendToolSignal(signal, nextPayload);

    if (waitFor.length) {
      await Promise.all(waitFor);
    }

    if (signal === 'serial-monitor:disconnect') {
      await new Promise(resolve => setTimeout(resolve, 300));
    }

    return { ok: true, waitFor: waitFor.length };
  }

  private cloneSignalPayload(payload: any): any {
    if (!payload || typeof payload !== 'object') return payload || {};
    const { waitFor: _waitFor, ...rest } = payload;
    return rest;
  }

  private childSignalSource(): string {
    return `child-tool:${this.resolvedToolId || this.toolId || 'unknown'}`;
  }

  private buildChildToolUrl(url: string): string {
    const context = this.createHostContext();
    const launch = this.resolveLaunchContext();

    try {
      const nextUrl = new URL(url);
      nextUrl.searchParams.set('lang', String(context['lang'] || 'en'));
      nextUrl.searchParams.set('surface', launch.surface);
      nextUrl.searchParams.set('launch', JSON.stringify(launch.params));
      return nextUrl.toString();
    } catch {
      const separator = url.includes('?') ? '&' : '?';
      const query = new URLSearchParams({
        lang: String(context['lang'] || 'en'),
        surface: launch.surface,
        launch: JSON.stringify(launch.params),
      });
      return `${url}${separator}${query.toString()}`;
    }
  }

  private createHostContext(): Record<string, unknown> {
    const isAilyChat = this.isAilyChatTool();
    const hostAuthentication = this.hasHostAuthentication();
    const launch = this.resolveLaunchContext();
    const workspace = this.resolveHostWorkspace();
    const developmentModeContext = resolveDevelopmentModeContext({
      preference: this.configService.getDevelopmentModePreference(),
      projectPath: workspace,
      isCoderProject: workspace ? this.projectService.isAilyCodeProject(workspace) : false,
    });
    return {
      toolId: this.resolvedToolId,
      contextId: this.hostContextId,
      version: String(++this.hostContextVersion),
      lang: this.normalizeLang(this.translate.currentLang || this.translate.defaultLang || 'en'),
      theme: this.normalizeTheme(this.themeService.theme()),
      platform: (window as any).electronAPI?.platform?.type || 'browser',
      embedded: !this.isStandalone,
      active: this.isStandalone || this.active,
      ...(this.resolvedToolId === 'serial-debugger' ? {
        serialPort: this.isStandalone ? this.standaloneSerialPort : this.serialService.selectedPort$.value,
      } : {}),
      ...developmentModeContext,
      surface: launch.surface,
      surfaceParams: launch.params,
      workspace,
      coderWorkspace: this.resolveHostCoderWorkspace(),
      activeChatSessionId: isAilyChat
        ? (this.ailyChatSessionId || (workspace && this.projectService.getRecoveredCreateSessionId(workspace)) || null)
        : null,
      ...(isAilyChat ? { closedNavigationSession: !workspace && developmentModeContext.developmentMode === 'blockly'
        ? this.closedNavigationSession : null } : {}),
      ...(isAilyChat ? {
        aiOperationStateScope: this.aiOperationStateScope,
        workspacePending: !this.isStandalone && (this.projectService.isProjectOpening
          || (!workspace && !!this.projectService.currentProjectPath)),
      } : {}),
      blockResources: isAilyChat && this.active ? this.createSelectedBlockResources() : [],
      capabilities: {
        snapshotRefresh: true,
        // Detached renderers receive the same token-free, host-owned auth
        // snapshot through Electron IPC. Older hosts retain the child fallback.
        authStateRefresh: hostAuthentication && (!this.isStandalone || this.standaloneAuthSnapshot !== null),
        userInteractionNotifications: true,
        hostGithubLogin: isAilyChat,
        hostLoginDialog: hostAuthentication,
        hostServiceRegion: hostAuthentication,
        userSubscription: isAilyChat,
        resourcePicker: isAilyChat
          && typeof (window as any).dialog?.selectFiles === 'function',
        childAppMenu: isAilyChat,
        clipboardWrite: true,
        openFile: isAilyChat
          && typeof (window as any).electronAPI?.shell?.showItemInFolder === 'function',
        blockSelectionContext: isAilyChat,
        childFrameFocus: isAilyChat,
        childSurfaceWindow: true,
        aiOperationState: isAilyChat,
        ...(isAilyChat ? { aiOperationStateVersion: 2 } : {}),
        subappDock: isAilyChat,
        runtimeRecovery: isAilyChat,
        developmentModeControl: isAilyChat
          && this.configService.isCoderEnabled()
          && !this.configService.isCoderProduct()
      }
    };
  }

  private async setChatDevelopmentMode(payload: { mode?: string } = {}): Promise<Record<string, unknown>> {
    const mode = payload.mode === 'coder' ? 'coder' : payload.mode === 'blockly' ? 'blockly' : null;
    if (!mode) {
      return { ok: false, code: 'INVALID_DEVELOPMENT_MODE', message: 'Development mode must be blockly or coder.' };
    }
    if (this.configService.isCoderProduct()) {
      return mode === 'coder'
        ? { ok: true, context: this.createHostContext() }
        : {
          ok: false,
          code: 'DEVELOPMENT_MODE_LOCKED',
          message: 'aily Coder is locked to Coder mode.',
          context: this.createHostContext(),
        };
    }
    if (!this.configService.isCoderEnabled()) {
      return {
        ok: false,
        code: 'DEVELOPMENT_MODE_UNAVAILABLE',
        message: 'Coder mode is not enabled in this application build.',
        context: this.createHostContext(),
      };
    }

    const workspace = this.resolveHostWorkspace();
    if (workspace) {
      return {
        ok: false,
        code: 'PROJECT_MODE_LOCKED',
        message: 'Development mode follows the currently open project.',
        context: this.createHostContext(),
      };
    }

    try {
      if (mode === 'coder') {
        await this.requiredSubapps.ensureInstalled(AILY_CODER_EDITOR_SUBAPP_ID);
      }
      await this.configService.setDevelopmentModePreference(mode, 'settings');
      return { ok: true, context: this.createHostContext() };
    } catch (error) {
      return {
        ok: false,
        code: 'DEVELOPMENT_MODE_UPDATE_FAILED',
        message: error instanceof Error ? error.message : String(error || 'Failed to update development mode.'),
        context: this.createHostContext(),
      };
    }
  }

  private resolveLaunchContext(): { surface: string; params: Record<string, string> } {
    const requestedSurface = String(this.route.snapshot.queryParamMap.get('surface') || 'default').trim();
    const surfaces = this.config?.ui?.surfaces || {};
    const surface = Object.hasOwn(surfaces, requestedSurface) ? requestedSurface : 'default';
    const rawLaunch = this.route.snapshot.queryParamMap.get('launch');
    if (!rawLaunch || rawLaunch.length > 4096) return { surface, params: {} };
    try {
      const parsed = JSON.parse(rawLaunch);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { surface, params: {} };
      const params: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed).slice(0, 20)) {
        if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key)) continue;
        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
        const text = String(value);
        if (text.length <= 512) params[key] = text;
      }
      return { surface, params };
    } catch {
      return { surface, params: {} };
    }
  }

  private openChildSurfaceWindow(payload: ChildSurfaceWindowRequest): Record<string, unknown> {
    if (!this.config) return { ok: false, code: 'CHILD_CONFIG_UNAVAILABLE' };
    const surface = String(payload?.surface || '').trim();
    const surfaceConfig = this.config.ui?.surfaces?.[surface];
    if (!surface || !surfaceConfig) return { ok: false, code: 'SURFACE_NOT_AVAILABLE' };
    const params: Record<string, string> = {};
    if (payload.params && typeof payload.params === 'object' && !Array.isArray(payload.params)) {
      for (const [key, value] of Object.entries(payload.params).slice(0, 20)) {
        if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key)) continue;
        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
        const text = String(value);
        if (text.length <= 512) params[key] = text;
      }
    }
    const query = new URLSearchParams({ surface, launch: JSON.stringify(params) });
    const path = `${this.config.routePath || `/child-tool/${this.config.id}`}?${query.toString()}`;
    const minWidth = Math.max(400, surfaceConfig.minWidth || 0);
    const minHeight = Math.max(500, surfaceConfig.minHeight || 0);
    const width = Math.max(minWidth, Math.min(1800, Number(payload.width) || 1020));
    const height = Math.max(minHeight, Math.min(1200, Number(payload.height) || surfaceConfig.preferredHeight || 720));
    this.uiService.openWindow({
      path: path.replace(/^\/+/, ''),
      title: typeof payload.title === 'string' ? payload.title.slice(0, 160) : this.titleKey,
      width,
      height,
      minWidth,
      minHeight,
      windowClass: 'subapp',
      alwaysOnTop: payload.alwaysOnTop === true,
      relativeToDisplay: true,
      clampToWorkArea: true,
    });
    return { ok: true, state: 'opened', surface, path };
  }

  private reportActiveChatSession(
    payload: { sessionId?: string | null } = {},
  ): Record<string, unknown> {
    if (!this.isAilyChatTool()) {
      return { ok: false, message: 'Active chat session reporting is only available to aily Chat' };
    }

    const sessionId = typeof payload.sessionId === 'string'
      ? payload.sessionId.trim().slice(0, 512)
      : '';
    if (sessionId === this.ailyChatSessionId) {
      this.pushChatSubappActivities();
      this.cdr.markForCheck();
      return { ok: true, sessionId: sessionId || null };
    }

    this.ailyChatSessionId = sessionId;
    this.pushChatSubappActivities();
    this.cdr.markForCheck();
    return { ok: true, sessionId: sessionId || null };
  }

  private async setSubappSurfaceState(payload: {
    sessionId?: string;
    toolId?: string;
    surfaceState?: 'collapsed' | 'expanded';
  } = {}): Promise<Record<string, unknown>> {
    if (!this.isAilyChatTool()) {
      return { ok: false, message: 'Subapp Dock controls are only available to aily Chat' };
    }

    const sessionId = String(payload.sessionId || '').trim();
    const toolId = String(payload.toolId || '').trim();
    const surfaceState = payload.surfaceState;
    if (!sessionId || sessionId !== this.ailyChatSessionId || !toolId) {
      return { ok: false, message: 'Subapp Dock target does not match the active chat session' };
    }
    if (surfaceState !== 'collapsed' && surfaceState !== 'expanded') {
      return { ok: false, message: 'Subapp Dock surface state is invalid' };
    }

    const current = this.subappActivityService.getActivity(sessionId, toolId);
    if (!current) {
      return { ok: false, message: 'Subapp activity is unavailable for the active chat session' };
    }
    const config = getChildToolConfig(toolId);
    const surface = current.presentation?.surface || 'compact';
    if (surfaceState === 'expanded' && !config?.runtime?.observer && !config?.ui?.surfaces?.[surface]?.entry) {
      // A project tool remains usable from the activity bar without
      // mounting a Dock iframe for an undeclared surface.
      const opened = await this.mainUiAutomation.openChildApp({ toolId, mode: 'embedded' });
      if (opened['ok'] !== true) return opened;
      this.subappActivityService.setSurfaceState(sessionId, toolId, 'collapsed');
      return { ok: true, sessionId, toolId, surfaceState: 'collapsed' };
    }

    const activity = this.subappActivityService.setSurfaceState(sessionId, toolId, surfaceState);
    return activity
      ? { ok: true, sessionId, toolId, surfaceState }
      : { ok: false, message: 'Subapp activity is unavailable for the active chat session' };
  }

  private pushChatSubappActivities(): void {
    const version = ++this.chatActivityTitlesVersion;
    if (!this.isAilyChatTool() || typeof this.remoteApi?.setSubappActivities !== 'function') {
      return;
    }

    const sessionId = this.ailyChatSessionId;
    const remote = this.remoteApi;
    const lang = this.translate.currentLang || this.translate.defaultLang || 'en';
    const activities = sessionId ? this.chatSubappActivities(sessionId) : [];
    const items = activities.map(activity => this.projectSubappActivity(activity));
    void Promise.resolve(remote.setSubappActivities({ sessionId, items })).catch(() => undefined);

    if (!activities.length) return;
    const titles = new Map(items.map(item => [item['toolId'], item['title']]));
    // Collapsed cards also need their namespace. Keep state updates immediate;
    // only the latest pending title load may publish a translated snapshot.
    void Promise.all([...new Set(activities.map(activity => activity.toolId))]
      .map(toolId => this.toolI18n.load(toolId, lang)))
      .then(() => {
        if (version !== this.chatActivityTitlesVersion || this.remoteApi !== remote
          || this.ailyChatSessionId !== sessionId
          || (this.translate.currentLang || this.translate.defaultLang || 'en') !== lang) return;
        const latest = this.chatSubappActivities(sessionId)
          .map(activity => this.projectSubappActivity(activity));
        if (!latest.some(item => titles.get(item['toolId']) !== item['title'])) return;
        return Promise.resolve(remote.setSubappActivities({ sessionId, items: latest }));
      })
      .catch(() => undefined);
  }

  private chatSubappActivities(sessionId: string): SubappActivity[] {
    return this.subappActivityService.getSessionActivities(sessionId)
      .filter(activity => !usesProjectToolView(activity.toolId));
  }

  private projectSubappActivity(activity: SubappActivity): Record<string, unknown> {
    const config = getChildToolConfig(activity.toolId);
    const translatedTitle = config?.titleKey ? this.translate.instant(config.titleKey) : '';
    return {
      sessionId: activity.sessionId,
      toolId: activity.toolId,
      title: typeof translatedTitle === 'string' && translatedTitle && translatedTitle !== config?.titleKey
        ? translatedTitle : activity.title,
      icon: activity.icon,
      toolName: activity.toolName,
      invocationState: activity.invocationState,
      runtimeState: activity.runtimeState,
      surfaceState: activity.surfaceState,
      invocationCount: activity.invocationCount,
      activeInvocationCount: activity.activeInvocationCount,
      lastUsedAt: activity.lastUsedAt,
      extension: config?.app?.extension === true,
      ...(activity.summary ? { summary: { ...activity.summary } } : {}),
    };
  }

  private async confirmChatIdle(): Promise<boolean> {
    const remote = this.remoteApi;
    const idle = () => this.initialized && this.acquired && this.isAilyChatTool()
      && this.hostStatus === 'ready' && this.frameLoaded && this.penpalState === 'connected'
      && !this.closing && !this.restartTask && !this.runtimeRecoveryScheduled && !this.beforeCloseTask && !this.subappVersionActionBusy
      && !this.uiHealthFailed && !this.pendingExternalInputSignals.length && !this.blocklyService.aiOperationWriting
      && this.aiSnapshotKnown && !this.ailyChatOperationActive && !this.aiLegacyRunning
      && !this.aiOperationProtocol?.selected && remote === this.remoteApi;
    // beforeClose('restart') explicitly aborts turns. Only use read-only evidence here.
    if (!idle() || typeof remote?.healthCheck !== 'function') return false;
    try {
      const result = await this.withTimeout<{ ok?: boolean; canRestartForUpdate?: boolean }>(remote.healthCheck(), 2000);
      return result?.ok === true && (result.canRestartForUpdate === undefined || result.canRestartForUpdate === true)
        && idle();
    } catch {
      return false;
    }
  }

  private reportAiOperationState(payload: unknown = {}, scope = this.aiOperationStateScope): Record<string, unknown> {
    if (!this.isAilyChatTool()) {
      return { ok: false, message: 'AI operation state is only available to aily Chat' };
    }
    if (scope !== this.aiOperationStateScope) return { ok: false, code: 'AI_OPERATION_SCOPE_CHANGED' };
    const value = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    if (value['version'] === 2) {
      this.aiOperationProtocol ??= new ChildAiOperationState(this.aiOperationStateScope);
      const acknowledgement = this.aiOperationProtocol.apply(value);
      if (acknowledgement['ok'] !== true) this.aiSnapshotKnown = false;
      if (acknowledgement['applied'] !== true) return acknowledgement;
      this.aiOperationVersion2 = true;
      this.aiSnapshotKnown = true;
      const state = this.aiOperationProtocol;
      this.aiOperationRegistry.setActive(`child-chat-run:${this.hostContextId}`, state.hasRunning, {
        projectPath: this.projectService.currentProjectPath, sessionId: state.selected?.owner.sessionId,
      });
      this.setAilyChatOperationActive(state.hasActive, state.selected?.owner.sessionId);
      if (!state.hasRunning) this.blocklyService.clearAiWaitWriting();
      this.refreshAiOperationNotice();
      return acknowledgement;
    }
    if (this.aiOperationVersion2) return { ok: false, code: 'AI_OPERATION_VERSION_REQUIRED' };

    const sessionId = typeof value['sessionId'] === 'string' ? value['sessionId'].trim() : '';
    if (
      value['active'] !== true &&
      sessionId &&
      (this.aiLegacyRunSessionId || this.ailyChatOperationSessionId) &&
      sessionId !== (this.aiLegacyRunSessionId || this.ailyChatOperationSessionId)
    ) {
      return {
        ok: true,
        active: this.ailyChatOperationActive,
        sessionId: this.ailyChatOperationSessionId,
      };
    }
    // Legacy clients retain their one surface/session scope. Do not retire a
    // different owner, or mutate the whole-run registry before this check.
    this.aiSnapshotKnown = typeof value['running'] === 'boolean' && typeof value['active'] === 'boolean';
    this.aiLegacyRunning = value['running'] === true || value['active'] === true;
    this.aiLegacyRunSessionId = this.aiLegacyRunning ? sessionId : '';
    if (!this.aiLegacyRunning) {
      this.aiLegacyStopping = false;
      this.blocklyService.clearAiWaitWriting();
    }
    this.aiOperationRegistry.setActive(`child-chat-run:${this.hostContextId}`, this.aiLegacyRunning, {
      projectPath: this.projectService.currentProjectPath, sessionId,
    });
    this.setAilyChatOperationActive(value['active'] === true, sessionId);
    return {
      ok: true,
      active: this.ailyChatOperationActive,
      sessionId: this.ailyChatOperationSessionId || null,
    };
  }

  private setAilyChatOperationActive(active: boolean, sessionId = ''): void {
    this.ailyChatOperationActive = active;
    this.ailyChatOperationSessionId = active ? sessionId : '';
    this.aiOperationRegistry.setActive(
      `child-tool:${this.hostContextId}`,
      active,
      {
        projectPath: this.projectService.currentProjectPath,
        sessionId: this.ailyChatOperationSessionId,
      },
    );
    // 会话执行态用于预编译等宿主协调；视觉遮罩由 live Blockly 写入态精确驱动。
    this.blocklyService.setAiExecutionActive(`child-tool:${this.hostContextId}`, active);

    this.refreshAiOperationNotice();
  }

  private refreshAiOperationNotice(refreshText = false): void {
    if (!this.isAilyChatTool() || this.closing) return;
    this.aiOperationNotice ??= new ChildAiOperationNotice(this.noticeService, `child-ai-notice:${this.hostContextId}`,
      key => this.translate.instant(key));
    const synchronizing = this.aiOperationVersion2 && this.aiOperationProtocol?.awaitingSnapshot;
    if (synchronizing) {
      this.aiOperationSyncNoticeTimer ??= setTimeout(() => {
        // Keep tracking the run. Only the waiting notice has a deadline.
        this.aiOperationSyncNoticeTimer = 'expired';
        this.refreshAiOperationNotice();
      }, AI_OPERATION_SYNC_NOTICE_TIMEOUT_MS);
    } else {
      this.clearAiOperationSyncNoticeTimer();
    }
    const selected = this.aiOperationVersion2 ? this.aiOperationProtocol?.selected : undefined;
    const legacySession = this.aiLegacyRunSessionId || this.ailyChatOperationSessionId;
    const running = this.aiOperationSyncNoticeTimer !== 'expired'
      && (this.aiOperationVersion2 ? !!selected : this.aiLegacyRunning || this.ailyChatOperationActive);
    this.aiOperationNotice.update({
      running,
      noticeOnly: selected?.run.noticeOnly,
      stopping: selected?.stopping ?? this.aiLegacyStopping,
      synchronizing,
      automationWriting: this.blocklyService.aiOperationWriting,
      recoveryRequired: this.blocklyService.isWorkspaceRecoveryRequired(),
      projectPath: this.projectService.currentProjectPath || '',
      executionKey: selected ? JSON.stringify(selected.owner) : legacySession,
      ...(running && (selected ? selected.canStop : legacySession)
        ? { stop: () => { void this.requestAiOperationStop(selected?.owner, legacySession); } } : {}),
    }, refreshText);
  }

  private async requestAiOperationStop(owner: ChildAiRunOwner | undefined, legacySession: string): Promise<void> {
    const remote = this.remoteApi, scope = this.aiOperationStateScope;
    if (!remote?.stopActiveTurn) return;
    if (owner) {
      if (!this.aiOperationProtocol?.beginStop(owner)) return;
    } else {
      if (this.aiLegacyStopping || !this.aiLegacyRunning || !legacySession) return;
      this.aiLegacyStopping = true;
    }
    this.refreshAiOperationNotice();
    try {
      const result = await remote.stopActiveTurn(owner ? { ...owner, scope } : { sessionId: legacySession });
      if (scope !== this.aiOperationStateScope || remote !== this.remoteApi) return;
      // Acceptance acknowledges a cancellation request, not native settlement.
      // Only a newer run snapshot and the writer's own finally end this notice.
      if (result?.ok === false || (owner && result?.requestAccepted !== true && result?.settled !== true)) {
        if (owner) this.aiOperationProtocol?.stopRejected(owner);
        else if (this.aiLegacyRunSessionId === legacySession) this.aiLegacyStopping = false;
        this.refreshAiOperationNotice();
      }
    } catch (error) {
      if (scope !== this.aiOperationStateScope || remote !== this.remoteApi) return;
      if (owner) this.aiOperationProtocol?.stopRejected(owner);
      else if (this.aiLegacyRunSessionId === legacySession) this.aiLegacyStopping = false;
      this.refreshAiOperationNotice();
      this.logError('stop active aily Chat turn failed', error);
    }
  }

  private clearAiOperationNotice(): void {
    this.clearAiOperationSyncNoticeTimer();
    this.aiOperationNotice?.clear();
  }

  private clearAiOperationSyncNoticeTimer(): void {
    const timer = this.aiOperationSyncNoticeTimer;
    if (timer !== undefined && timer !== 'expired') clearTimeout(timer);
    this.aiOperationSyncNoticeTimer = undefined;
  }

  private createSelectedBlockResources(): Record<string, unknown>[] {
    return this.blocklyService.getSelectedBlockContextLabels().map(item => ({
      type: 'block',
      name: item.label,
      blockId: item.blockId,
      blockContext: item.formatted,
    }));
  }

  private isAilyChatTool(): boolean {
    return this.resolvedToolId === 'aily-chat';
  }

  private hasHostAuthentication(): boolean {
    return this.isAilyChatTool() || this.resolvedToolId === 'device-manager';
  }

  private async writeClipboardText(payload: { text?: string }): Promise<Record<string, unknown>> {
    const text = typeof payload?.text === 'string' ? payload.text : '';
    if (!text) {
      return { ok: false, message: 'Clipboard text is empty' };
    }
    await this.electronService.clipboardWriteText(text);
    return { ok: true };
  }

  private openFile(payload: { path?: string }): Record<string, unknown> {
    if (!this.isAilyChatTool()) {
      return { ok: false, message: 'File reveal is only available to aily Chat' };
    }

    const fullPath = typeof payload?.path === 'string' ? payload.path.trim() : '';
    const pathApi = (window as any).path;
    const fs = (window as any).fs;
    const showItemInFolder = (window as any).electronAPI?.shell?.showItemInFolder;

    if (!fullPath || !pathApi?.isAbsolute?.(fullPath)) {
      return { ok: false, message: 'File reveal requires an absolute path' };
    }

    let file: { _isFile?: boolean } | null = null;
    try {
      file = fs?.statSync?.(fullPath) ?? null;
    } catch {
      file = null;
    }
    if (file?._isFile !== true) {
      return { ok: false, message: 'The file to reveal does not exist' };
    }
    if (typeof showItemInFolder !== 'function') {
      return { ok: false, message: 'Host file reveal is unavailable' };
    }

    showItemInFolder(fullPath);
    return { ok: true };
  }

  private focusChildFrame(): Record<string, unknown> {
    if (!this.isAilyChatTool() || !this.penpalRemoteWindow) {
      return { ok: false };
    }
    this.penpalRemoteWindow.focus();
    return { ok: true };
  }

  private async selectChatResources(payload: ChatResourcePickerRequest = {}): Promise<Record<string, unknown>> {
    if (!this.isAilyChatTool()) {
      return { ok: false, message: 'Resource selection is only available to aily Chat' };
    }
    const dialog = (window as any).dialog;
    const fs = (window as any).fs;
    if (!dialog?.selectFiles || !fs?.isDirectory) {
      return { ok: false, message: 'Host file picker is unavailable' };
    }
    const kind = payload.kind === 'folder' ? 'folder' : 'file';
    const result = await dialog.selectFiles({
      title: kind === 'folder' ? '选择文件夹' : '选择文件',
      properties: [kind === 'folder' ? 'openDirectory' : 'openFile', 'multiSelections'],
    });
    if (result?.canceled || !Array.isArray(result?.filePaths)) {
      return { ok: true, resources: [] };
    }
    const resources = result.filePaths
      .slice(0, 12)
      .map((path: string) => this.createChatResource(path, fs));
    return { ok: true, resources };
  }

  private createChatResource(path: string, fs: any): Record<string, unknown> {
    const name = String(path).split(/[/\\]/).pop() || path;
    if (!fs.isDirectory(path)) {
      return this.createChatFileResource(path, name, fs);
    }

    return {
      type: 'folder',
      path,
      name,
      children: this.collectChatFolderFiles(path, fs),
    };
  }

  private collectChatFolderFiles(rootPath: string, fs: any): Record<string, unknown>[] {
    const resources: Record<string, unknown>[] = [];
    const pending = [rootPath];
    const ignoredDirectories = new Set(['.git', 'node_modules', 'dist', 'build']);

    while (pending.length && resources.length < 36) {
      const directory = pending.shift()!;
      let entries: Array<{ name: string; _isDirectory?: boolean; _isFile?: boolean }> = [];
      try {
        entries = fs.readDirSync(directory);
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (resources.length >= 36) break;
        if (entry.name.startsWith('.') && entry.name !== '.env') continue;
        const separator = String(directory).includes('\\') ? '\\' : '/';
        const childPath = `${directory}${separator}${entry.name}`;
        if (entry._isDirectory) {
          if (!ignoredDirectories.has(entry.name)) pending.push(childPath);
          continue;
        }
        if (entry._isFile !== false) {
          resources.push(this.createChatFileResource(childPath, entry.name, fs));
        }
      }
    }

    return resources;
  }

  private createChatFileResource(path: string, name: string, fs: any): Record<string, unknown> {
    const maxInlineBytes = 96 * 1024;
    let size = 0;
    try {
      size = Number(fs.statSync(path)?.size) || 0;
    } catch {
      return { type: 'file', path, name, content: `[${name}: failed to inspect]` };
    }

    let content = `[${name}: binary, ${size} bytes]`;
    if (size > maxInlineBytes) {
      content = `[${name}: ${size} bytes, too large to inline]`;
    } else if (this.isChatTextFile(name)) {
      try {
        content = String(fs.readFileSync(path, 'utf8'));
      } catch {
        content = `[${name}: failed to read]`;
      }
    }

    return { type: 'file', path, name, size, content };
  }

  private isChatTextFile(name: string): boolean {
    const extension = String(name).toLowerCase().split('.').pop() || '';
    return new Set([
      'c', 'cc', 'cpp', 'css', 'csv', 'env', 'h', 'hpp', 'html', 'ino', 'java', 'js',
      'json', 'jsx', 'log', 'md', 'mjs', 'py', 'rs', 'scss', 'sh', 'svg', 'toml',
      'ts', 'tsx', 'txt', 'vue', 'xml', 'yaml', 'yml',
    ]).has(extension);
  }

  private async listChatChildApps(payload: { limit?: number } = {}): Promise<Record<string, unknown>> {
    if (!this.isAilyChatTool()) {
      return { ok: false, message: 'Child app listing is only available to aily Chat' };
    }
    const listed = await this.mainUiAutomation.listChildApps({
      limit: Math.max(1, Math.min(100, Number(payload?.limit) || 100)),
    });
    if (listed['ok'] !== true || !Array.isArray(listed['items'])) return listed;

    const catalogByToolId = new Map(this.subappManager.state.apps.map(item => [item.toolId, item]));
    const applicationName = this.configService.getApplicationName();
    const items = listed['items'].filter((value: unknown) => {
      if (!value || typeof value !== 'object') return false;
      const item = value as Record<string, unknown>;
      const toolId = typeof item['id'] === 'string' ? item['id'] : '';
      const catalog = catalogByToolId.get(toolId);
      return item['extension'] !== true
        && catalog?.extension !== true
        && catalog?.app?.extension !== true
        && isAppAvailableForApplication(catalog?.only ?? getChildToolConfig(toolId)?.app?.only, applicationName);
    });
    return { ok: true, items };
  }

  private async openChatChildApp(
    payload: { toolId?: string; mode?: 'embedded' | 'window' } = {},
  ): Promise<Record<string, unknown>> {
    if (!this.isAilyChatTool()) {
      return { ok: false, message: 'Opening child apps is only available to aily Chat' };
    }
    return this.mainUiAutomation.openChildApp({
      toolId: String(payload?.toolId || ''),
      mode: payload?.mode === 'window' ? 'window' : 'embedded',
    });
  }

  private async startGithubLogin(payload: { inviteCode?: string } = {}): Promise<Record<string, unknown>> {
    if (!this.isAilyChatTool()) {
      throw new Error('GitHub login is only available to aily Chat');
    }

    const inviteCode = typeof payload?.inviteCode === 'string'
      ? payload.inviteCode.trim().slice(0, 11)
      : '';
    const response = await firstValueFrom(this.authService.startGitHubOAuth(inviteCode || undefined));
    if (!response?.authorization_url) {
      throw new Error('GitHub authorization URL is unavailable');
    }

    this.electronService.openUrl(response.authorization_url);
    return { ok: true, state: response.state };
  }

  private async requestHostServiceRegion(payload: { regionKey?: string }): Promise<Record<string, unknown>> {
    if (!this.hasHostAuthentication()) return { ok: false, message: 'Service region access is unavailable' };

    try {
      const regionKey = typeof payload.regionKey === 'string' ? payload.regionKey.trim() : '';
      if (!regionKey) throw new Error('Service region key is required');

      if (this.isStandalone) {
        const response = await window['iWindow']?.send?.({
          to: 'main', data: { action: 'switch-service-region', regionKey }, timeout: 30000,
        });

        if (response?.success !== true) throw new Error(response?.error || '服务区域切换失败');
      } else {
        await this.uiService.switchHostServiceRegion(regionKey);
      }

      return { ok: true };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  private async requestHostLogin(payload: { reason?: string } = {}): Promise<Record<string, unknown>> {
    if (!this.hasHostAuthentication()) {
      return { ok: false, message: 'The main-window login dialog is unavailable' };
    }

    const reason = typeof payload.reason === 'string' && payload.reason.trim()
      ? payload.reason.trim().slice(0, 80)
      : this.resolvedToolId;

    if (this.isStandalone) {
      const sendToMain = window['iWindow']?.send;
      if (typeof sendToMain !== 'function') {
        return { ok: false, message: 'The main-window bridge is unavailable' };
      }
      const response = await sendToMain({
        to: 'main',
        data: { action: 'request-login', reason },
        timeout: 3000,
      });
      if (response === 'timeout' || response?.success === false) {
        return { ok: false, message: 'The main-window login request timed out' };
      }

      return { ok: true, authenticated: response?.authenticated === true };
    }

    this.ngZone.run(() => this.authService.requestLogin(reason));
    this.pushChildAuthState();
    return { ok: true, authenticated: this.authService.isLoggedIn };
  }

  private async openUserSubscription(): Promise<Record<string, unknown>> {
    if (!this.isAilyChatTool()) {
      return { ok: false, message: 'The user subscription page is only available to aily Chat' };
    }
    if (!this.authService.isLoggedIn) {
      return { ok: false, message: 'The user is not signed in' };
    }

    const response = await firstValueFrom(this.authService.generateSSOToken('/user/subscription'));
    const targetUrl = typeof response?.target_url === 'string' ? response.target_url.trim() : '';
    if (!targetUrl) {
      return { ok: false, message: 'The user subscription URL is unavailable' };
    }

    this.electronService.openUrl(targetUrl);
    return { ok: true };
  }

  private pushChildAuthState(): void {
    const snapshot = resolveChildAuthStateSnapshot({
      detached: this.isStandalone,
      detachedSnapshot: this.standaloneAuthSnapshot,
      authenticated: this.authService.isLoggedIn,
      user: this.authService.currentUser,
      authSnapshot: this.authService.getAuthSnapshot(),
    });
    if (!snapshot) return;

    if (typeof this.remoteApi?.refreshAuthState === 'function') {
      void Promise.resolve(this.remoteApi.refreshAuthState(snapshot)).catch(() => {
        this.postLegacyChildAuthState(snapshot.authenticated);
      });
      return;
    }
    this.postLegacyChildAuthState(snapshot.authenticated);
  }

  private postLegacyChildAuthState(authenticated: boolean): void {
    this.penpalRemoteWindow?.postMessage({
      type: 'aily-auth-complete',
      authenticated,
    }, '*');
  }

  private async notifyUserInteraction(payload: any): Promise<Record<string, unknown>> {
    return this.electronService.notifyUserInteraction(payload);
  }

  private async initializeStandaloneProjectContext(): Promise<void> {
    if (!this.isStandalone) {
      this.standaloneWorkspace = undefined;
      this.standaloneCoderWorkspace = undefined;
      this.standaloneWorkspaceVersion = -1;
      this.projectContextListenerCleanup?.();
      this.projectContextListenerCleanup = null;
      this.projectContextListenerRegistered = false;
      return;
    }

    const ipcRenderer = window['ipcRenderer'] || (window as any).electronAPI?.ipcRenderer;
    if (!ipcRenderer?.invoke) {
      return;
    }

    if (!this.projectContextListenerRegistered && ipcRenderer.on) {
      const cleanup = ipcRenderer.on(
        'host-project-context-changed',
        (_event: unknown, context: HostProjectContext) => {
          this.ngZone.run(() => this.applyStandaloneProjectContext(context, true));
        }
      );
      if (typeof cleanup === 'function') {
        this.projectContextListenerCleanup = cleanup;
      }
      this.projectContextListenerRegistered = true;
    }

    try {
      const context = await ipcRenderer.invoke('host-project-context-get');
      this.applyStandaloneProjectContext(context, false);
    } catch {
      // Older hosts do not expose project context; keep the local service fallback.
    }
  }

  private async initializeStandaloneAuthContext(): Promise<void> {
    if (!this.isStandalone) {
      this.standaloneAuthSnapshot = null;
      this.standaloneAuthVersion = -1;
      this.authContextListenerCleanup?.();
      this.authContextListenerCleanup = null;
      this.authContextListenerRegistered = false;
      return;
    }

    const ipcRenderer = window['ipcRenderer'] || (window as any).electronAPI?.ipcRenderer;
    if (!ipcRenderer?.invoke) return;

    if (!this.authContextListenerRegistered && ipcRenderer.on) {
      const cleanup = ipcRenderer.on(
        'host-auth-state-changed',
        (_event: unknown, context: HostAuthContext) => {
          this.ngZone.run(() => this.applyStandaloneAuthContext(context, true));
        },
      );
      if (typeof cleanup === 'function') {
        this.authContextListenerCleanup = cleanup;
      }
      this.authContextListenerRegistered = true;
    }

    try {
      const context = await ipcRenderer.invoke('host-auth-state-get');
      this.applyStandaloneAuthContext(context, false);
    } catch {
      // Older hosts do not expose auth context; retain the child fallback.
    }
  }

  private applyStandaloneAuthContext(context: HostAuthContext, refreshChild: boolean): void {
    const version = Number(context?.version);
    if (Number.isFinite(version) && version < this.standaloneAuthVersion) return;

    const snapshot = normalizeChildAuthStateSnapshot(context);
    if (!snapshot) return;

    this.standaloneAuthSnapshot = snapshot;
    this.authService.applyHostAuthStateSnapshot(snapshot);
    if (Number.isFinite(version)) this.standaloneAuthVersion = version;
    if (refreshChild) this.pushChildAuthState();
  }

  private applyStandaloneProjectContext(context: HostProjectContext, refreshSnapshot: boolean): void {
    const version = Number(context?.version);
    if (Number.isFinite(version) && version < this.standaloneWorkspaceVersion) {
      return;
    }

    const rawWorkspace = typeof context?.workspace === 'string' ? context.workspace : '';
    const workspace = rawWorkspace.trim() ? rawWorkspace : null;
    const coderWorkspace = context?.coderWorkspace && typeof context.coderWorkspace === 'object'
      ? context.coderWorkspace
      : null;
    const changed = JSON.stringify(this.standaloneSerialPort) !== JSON.stringify(context?.serialPort || null) || this.standaloneWorkspace !== workspace ||
      JSON.stringify(this.standaloneCoderWorkspace) !== JSON.stringify(coderWorkspace);

    this.standaloneWorkspace = workspace;
    this.standaloneSerialPort = context?.serialPort || null;
    this.standaloneCoderWorkspace = coderWorkspace;
    if (Number.isFinite(version)) {
      this.standaloneWorkspaceVersion = version;
    }

    if (changed && refreshSnapshot) {
      this.syncHostContext(true);
    }
  }

  private resolveHostWorkspace(): string | null {
    if (this.isStandalone && this.standaloneWorkspace !== undefined) {
      return this.standaloneWorkspace;
    }
    return this.workspaceHostProviders.readReadyWorkspace(this.resolvedToolId || this.toolId);
  }

  /** Detached compact surfaces reuse the outer Host's Main-owned projection. */
  get browserSurfaceWorkspace(): string | null {
    if (this.isStandalone && this.standaloneWorkspace !== undefined) {
      return this.standaloneWorkspace;
    }
    return this.workspaceHostProviders.readBrowserSurfaceWorkspace(this.resolvedToolId || this.toolId);
  }

  get surfaceHostWorkspace(): string | null | undefined {
    return this.isStandalone ? this.standaloneWorkspace ?? null : undefined;
  }

  private resolveHostCoderWorkspace(): CoderWorkspaceContext | null {
    if (this.isStandalone && this.standaloneCoderWorkspace !== undefined) {
      return this.standaloneCoderWorkspace;
    }
    return this.projectService.coderWorkspace;
  }

  private normalizeLang(lang: string): string {
    const normalized = String(lang || 'en').trim().toLowerCase().replace(/-/g, '_');
    if (normalized === 'zh' || normalized.startsWith('zh_cn')) return 'zh_cn';
    if (normalized.startsWith('zh_hk') || normalized.startsWith('zh_tw')) return 'zh_hk';
    return normalized || 'en';
  }

  private normalizeTheme(theme: string): 'light' | 'dark' {
    return String(theme || '').toLowerCase() === 'light' ? 'light' : 'dark';
  }

  private resolveToolId(): string {
    return this.toolId || this.route.snapshot.paramMap.get('toolId') || this.route.snapshot.data['childToolId'] || '';
  }

  private resolveOrigin(url?: string): string {
    if (!url) return '';
    try {
      return new URL(url).origin;
    } catch {
      return '';
    }
  }

  private key(name: string): string {
    return this.config?.namespace ? `${this.config.namespace}.${name}` : name;
  }

  private translateWithFallback(key: string, fallback: { zh_cn: string; zh_hk: string; default: string }): string {
    const translated = this.translate.instant(key);
    if (typeof translated === 'string' && translated && translated !== key) {
      return translated;
    }

    const lang = this.normalizeLang(this.translate.currentLang || this.translate.defaultLang || 'en');
    if (lang === 'zh_cn') return fallback.zh_cn;
    if (lang === 'zh_hk') return fallback.zh_hk;
    return fallback.default;
  }

  private showConfigError(message: string): void {
    this.hostStatus = 'error';
    this.errorMessage = message;
    this.titleKey = 'SUBAPP_DOCK.TITLE';
    this.routePath = '';
    this.logError('config error', message);
    this.reportSubappFailure('subapp.start', 'resolve-config', { code: 'SUBAPP_CONFIG_UNAVAILABLE', message });
  }

  private log(stage: string, details?: any): void {
    console.info(`[child-tool-host:${this.resolvedToolId || this.toolId || 'unknown'}] ${stage}`, details ?? '');
  }

  private logError(stage: string, details?: any): void {
    console.error(`[child-tool-host:${this.resolvedToolId || this.toolId || 'unknown'}] ${stage}`, details ?? '');
  }

  private sanitizeHostInfo(info: ChildToolHostInfo | null): any {
    if (!info) return info;

    return {
      ...info,
      url: this.sanitizeUrl(info.url),
      wsUrl: this.sanitizeUrl(info.wsUrl),
      shutdownUrl: this.sanitizeUrl(info.shutdownUrl)
    };
  }

  private sanitizeUrl(url: any): any {
    if (typeof url !== 'string' || !url) return url;

    try {
      const parsed = new URL(url);
      if (parsed.searchParams.has('token')) {
        parsed.searchParams.set('token', '<redacted>');
      }
      return parsed.toString();
    } catch {
      return url.replace(/([?&]token=)[^&]+/g, '$1<redacted>');
    }
  }
}
