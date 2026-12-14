import { CodeEditorProProjectService } from '../../../editors/code-editor-pro/services/code-editor-pro-project.service';
import { CoderProjectRuntimeService } from '../../../integrations/coder/coder-project-runtime.service';
import { CoderBoardConfigService } from '../../../integrations/coder/coder-board-config.service';
import { CoderEditorLayoutService } from '../../../integrations/coder/coder-editor-layout.service';
import { CommonModule } from '@angular/common';
import { ChangeDetectorRef, Component, ElementRef, isDevMode, NgZone, OnDestroy, OnInit, ViewChild, viewChild, inject } from '@angular/core';
import { HEADER_BTNS, HEADER_BTNS_LINUX, HEADER_MENU, IMenuItem } from '../../../configs/menu.config';
import { NzToolTipModule } from 'ng-zorro-antd/tooltip';
import { FormsModule } from '@angular/forms';

import { ProjectService, RECENT_PROJECTS_STORAGE_LIMIT, isProjectSaveConflict,
  type ProjectConflictChoice } from '@domain/project/public-api';
import { OperationFailureNoticeService, UiService, UpdateService } from '@core/app-shell/public-api';
import { BuilderService, ProbeRsService } from '@domain/build/public-api';

import {
  UploaderService,
  PortItem,
  SerialService,
  BleOtaDeviceItem,
  UploaderBleService,
  hasLinkUploadParam,
  readSerialUploadConflict,
  selectSerialPort,
} from '@domain/device/public-api';

import { MenuComponent } from '../../../components/menu/menu.component';
import { HeaderMenuLayerDirective } from './header-menu-layer.directive';
import { ActBtnComponent } from '../act-btn/act-btn.component';
import { NzMessageService } from 'ng-zorro-antd/message';
import { NzModalService } from 'ng-zorro-antd/modal';
import { UnsaveDialogComponent } from '../unsave-dialog/unsave-dialog.component';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { NavigationEnd, Router } from '@angular/router';
import { isCmdTerminalOutput, ElectronService, PlatformService, CmdOutput, CmdService } from '@core/platform/public-api';
import { ConfigService } from '@core/preferences/public-api';
import { AuthService } from '@core/auth/public-api';
import { AppItem } from '../../../configs/tool.config';
import { AppStoreService } from '../../../tools/app-store/app-store.service';
import { RequiredSubappService, SubappBrowserSurfaceService } from '@integration/subapps/public-api';
import { Subscription, merge } from 'rxjs';
import { BlocklyService } from '../../../editors/blockly-editor/services/blockly.service';

import {
  UiAutomationRegistryService,
  MainUiAutomationService,
  type UiAutomationCommandResult,
  type UiAutomationMenuItem,
  type UiAutomationMenuListOptions,
  mainMenuAutomationRejection,
} from '@integration/automation/public-api';

import {
  shouldRunBoardConfigSelectionEffects,
} from './board-config-selection';

import {
  SerialOperationQueue,
  type LinuxBoardConnector,
  normalizeProjectMode,
  resolveLinuxBoardExecutionRoute,
} from '@shared/public-api';

import {
  LinuxBoardConnectorService,
  type LinuxBoardConnectorState,
  type LinuxBoardSshSettings,
} from '@integration/device/public-api';

import { ConnectorSettingDialogComponent } from '../connector-setting-dialog/connector-setting-dialog.component';
import { ProjectAutoSave, type AutoSaveState } from './project-auto-save';
import { BlocklyProjectFailureNoticeService } from '../../../integrations/blockly/blockly-project-failure-notice.service';

interface BoardMenuChoice {
  item: IMenuItem;
  timer?: ReturnType<typeof setTimeout>;
}

interface PortMenuContent {
  project: string;

  board: ProjectService['currentBoardConfig'];

  boardModule?: string;
  settings: string;
  connectors: string;

  currentProject: () => boolean;
  serial?: IMenuItem[];
  ota?: IMenuItem[];
  boardOptions?: IMenuItem[];
  optionsSnapshot?: readonly IMenuItem[];

  awaitingSavedOptions?: boolean;
  optionsRequest?: Promise<IMenuItem[]>;

  publish?: () => void;

  choices?: Map<string, BoardMenuChoice>;
}

interface NetworkOtaTarget {
  id: string;
  name?: string;
  host: string;
  port: number;
  username: string;
  password: string;
  uploadPath: string;
  ssl?: boolean;
  timeoutMs?: number;
}

@Component({
  selector: 'app-header',
  imports: [
    CommonModule,
    NzToolTipModule,
    MenuComponent,
    HeaderMenuLayerDirective,
    ActBtnComponent,
    TranslateModule
  ],
  templateUrl: './header.component.html',
  styleUrl: './header.component.scss',
})

export class HeaderComponent implements OnInit, OnDestroy {
  private readonly coderLayout = inject(CoderEditorLayoutService);
  private readonly surfaces = inject(SubappBrowserSurfaceService);

  get showCanvasSwitch(): boolean {
    return this.electronService.isElectron && this.router.url.includes('/main/blockly-editor');
  }

  get simulationActive(): boolean {
    return !!this.surfaces.canvas?.active;
  }

  showBlocks(): void {
    this.surfaces.canvas?.hide();
  }

  async showSimulator(mode: 'embedded' | 'window'): Promise<void> {
    const project = this.projectService.currentProjectPath;
    if (!project || !this.surfaces.canvas) return;

    try {
      await this.requiredSubapps.ensureInstalled('aily-simulator');
      if (this.destroyed || project !== this.projectService.currentProjectPath || !this.surfaces.canvas) return;

      const result = await this.mainUiAutomation.openChildApp({ toolId: 'simulator', mode });
      if (result['ok'] !== true) throw new Error(String(result['message']));
    } catch (error) {
      this.message.error(error.message);
    }
  }

  get showCoderSidebarToggle(): boolean {
    return this.router.url.includes('/main/code-editor-pro') && !!this.projectService.currentProjectPath;
  }

  get coderSidebarVisible(): boolean | null {
    return this.coderLayout.sidebarVisible(this.projectService.currentProjectPath);
  }

  toggleCoderSidebar(): void {
    this.coderLayout.toggleSidebar(this.projectService.currentProjectPath);
  }

  private readonly coderRuntime = inject(CoderProjectRuntimeService);
  private readonly coderBoardConfig = inject(CoderBoardConfigService);
  private readonly operationFailures = inject(OperationFailureNoticeService);
  private readonly coderPersistence = inject(CodeEditorProProjectService);
  private readonly requiredSubapps = inject(RequiredSubappService);
  private readonly mainUiAutomation = inject(MainUiAutomationService);
  private readonly coderHeaderButtons = new Map<string, IMenuItem[]>();

  headerBtns: IMenuItem[] = HEADER_BTNS;
  headerMenu = HEADER_MENU;
  headerApps: AppItem[] = [];

  get isMac() {
    return this.platformService.isMac();
  }

  private _isWindowFullScreen = false;

  get isWindowFullScreen() {
    return this._isWindowFullScreen;
  }

  isMacFullScreen = false;

  private unsubscribeFullScreenChanged?: () => void;
  private unsubscribeMaximizeChanged?: () => void;
  private unsubscribeWindowStateChanged?: () => void;
  private unsubscribeCloseRequest?: () => void;
  private bleDevicesSubscription?: Subscription;
  private appStoreSubscription?: Subscription;
  private boardChangeSubscription?: Subscription;
  private dependencySubscription?: Subscription;
  private blePortListRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private networkOtaDiscoveredTargets: NetworkOtaTarget[] = [];
  private networkOtaScanInProgress = false;
  private networkOtaScanCancelled = false;
  private networkOtaScanStreamId: string | null = null;
  private unsaveDialogOpen = false; // 标记未保存对话框是否已打开
  private boardChoiceQueue?: SerialOperationQueue;
  private applyingBoardChoice?: PortMenuContent;
  private boardSettingsProgressId?: string;
  private boardSettingsResultId?: string;
  private openingPartitionManager = false;
  private destroyed = false;
  private partitionInstallSubscription?: Subscription;
  private partitionInstallMessageId?: string;

  private unregisterHeaderMenuAutomation: (() => void) | null = null;
  private connectorStateSubscription?: Subscription;
  connectorState: LinuxBoardConnectorState;

  connectorStopBtn: IMenuItem = {
    name: 'MENU.STOP',
    action: 'connector-stop',
    icon: 'fa-regular fa-stop',
    type: 'act-btn',
    color: '#d4380d',
    state: 'default',
  };

  get projectData() {
    return this.projectService.currentPackageData || { path: '', name: '' };
  }

  get projectTitle(): string {
    const applicationName = this.configService.getApplicationName();

    return this.projectService.currentProjectPath
      ? this.projectData.nickname || this.projectData.name || applicationName
      : applicationName;
  }

  hasUnsavedProjectChanges = false;

  autoSaveState: AutoSaveState = '';
  autoSaveError = '';
  private autoSave?: ProjectAutoSave;
  private unsavedSubscriptions = new Subscription();
  private unsavedCheckTimer?: ReturnType<typeof setTimeout>;
  private coderUnsavedPoll?: ReturnType<typeof setInterval>;
  private unsavedCheckRevision = 0;
  private unsavedCheckRunning = false;

  private watchProjectUnsavedState(): void {
    this.autoSave = new ProjectAutoSave({
      project: () => this.projectService.currentProjectPath,
      enabled: () => this.configService.data?.blockly?.autoSave === true
        && this.router.url.includes('/main/blockly-editor'),
      ready: () => !this.destroyed && !this.projectSavingFromUi && !this.projectSavingAs
        && !this.projectConflictResolving && !this.unsaveDialogOpen
        && !this.blocklyService.aiWriting && !this.blocklyService.aiWaitWriting
        && !this.blocklyService.isWorkspaceEditBlocked()
        && !this.blocklyService.workspace?.isDragging()
        && !this.projectService.isProjectTransitionInProgress(this.projectService.currentProjectPath)
        && !this.projectService.isProjectDependencyPreparationInProgress(this.projectService.currentProjectPath)
        && ['loaded', 'saved'].includes(this.projectService.stateSubject.value),
      dirty: () => this.projectService.hasUnsavedChanges(),
      save: path => this.projectService.saveInBackground(path),
      failed: (path, failure) => this.ngZone.run(() => this.projectFailureNotice.showSaveFailure(path, failure, { background: true })),
      busy: busy => this.ngZone.run(() => {
        if (busy) this.uiService.updateFooterState({ owner: 'project-auto-save', state: 'doing',
          text: this.translate.instant('PROJECT.AUTO_SAVE_SAVING') });

        else if (!['saved', 'error'].includes(this.autoSaveState))
          this.uiService.updateFooterState({ owner: 'project-auto-save', state: '', text: '' });
      }),
      state: (state, error) => this.ngZone.run(() => {
        this.autoSaveState = state; this.autoSaveError = error || ''; this.cd.markForCheck();
        if (state === 'saved') this.projectFailureNotice.clearSaveFailure();
        if (!state) this.uiService.updateFooterState({ owner: 'project-auto-save', state: '', text: '' });

        if (state === 'saved' || state === 'error') {
          this.uiService.updateFooterState({ owner: 'project-auto-save', state: state === 'saved' ? 'done' : 'error',
            text: this.translate.instant(state === 'saved' ? 'PROJECT.AUTO_SAVE_SAVED' : 'PROJECT.AUTO_SAVE_ERROR'),
            timeout: state === 'saved' ? 3000 : 10000 });
        }
      }),
    });

    this.unsavedSubscriptions.add(this.blocklyService.projectDirtyState.activity.subscribe(() => this.autoSave?.edited()));

    this.unsavedSubscriptions.add(this.projectService.libraryChangesChanged.subscribe(() => {
      // Saving dependencies also broadcasts clean status. That acknowledgement
      // must not obsolete the in-flight save or start another idle save.
      if (this.projectService.hasCachedLibraryChanges()) this.autoSave?.edited();
    }));

    let enabled = this.configService.data?.blockly?.autoSave === true;

    this.unsavedSubscriptions.add(this.configService.configReloaded$.subscribe(() => {
      const next = this.configService.data?.blockly?.autoSave === true;

      if (next === enabled) return;

      enabled = next;

      this.autoSave?.cancel();

      if (next && (this.blocklyService.projectDirtyState.changed.value || this.projectService.hasCachedLibraryChanges())) {
        this.autoSave?.edited();
      }
    }));

    this.unsavedSubscriptions.add(this.projectService.currentProjectPath$.subscribe(() => {
      this.projectFailureNotice.clearSaveFailure();
      this.projectFailureNotice.clearWorkspaceFailure();
      this.clearBoardSettingsMessage();

      if (this.showPortList) this.closePortList();

      this.autoSave?.cancel();
      this.setProjectUnsaved(false);
      this.syncCoderUnsavedPoll();
      this.scheduleUnsavedCheck();
    }));

    this.unsavedSubscriptions.add(this.projectService.stateSubject.subscribe(state => {
      if (state === 'default' || state === 'loading' || state === 'closing') this.setProjectUnsaved(false);
      if (state === 'saved') this.projectFailureNotice.clearSaveFailure();
      this.scheduleUnsavedCheck();
    }));

    this.unsavedSubscriptions.add(merge(
      this.projectService.libraryChangesChanged,
      this.blocklyService.projectDirtyState.changed,
    ).subscribe(() => this.scheduleUnsavedCheck()));

    this.unsavedSubscriptions.add(this.router.events.subscribe(event => {
      if (event instanceof NavigationEnd) this.syncCoderUnsavedPoll();

      this.scheduleUnsavedCheck();
    }));
  }

  private syncCoderUnsavedPoll(): void {
    if (!this.showCoderSidebarToggle) {
      clearInterval(this.coderUnsavedPoll);

      this.coderUnsavedPoll = undefined;
    } else if (this.coderUnsavedPoll === undefined) {
      this.ngZone.runOutsideAngular(() => {
        this.coderUnsavedPoll = setInterval(() => {
          if (!this.unsavedCheckRunning) this.scheduleUnsavedCheck();
        }, 1000);
      });
    }
  }

  private scheduleUnsavedCheck(): void {
    this.unsavedCheckRevision++;

    clearTimeout(this.unsavedCheckTimer);

    this.ngZone.runOutsideAngular(() => {
      this.unsavedCheckTimer = setTimeout(() => {
        this.unsavedCheckTimer = undefined;

        void this.refreshProjectUnsavedState();
      }, 200);
    });
  }

  private setProjectUnsaved(value: boolean): void {
    if (this.destroyed || value === this.hasUnsavedProjectChanges) return;

    this.ngZone.run(() => {
      this.hasUnsavedProjectChanges = value;

      this.cd.markForCheck();
    });
  }

  private async refreshProjectUnsavedState(): Promise<void> {
    if (this.destroyed || this.unsavedCheckRunning) return;

    const path = this.projectService.currentProjectPath;

    if (!path || ['default', 'loading', 'closing'].includes(this.projectService.stateSubject.value)) {
      this.setProjectUnsaved(false);

      return;
    }

    const revision = this.unsavedCheckRevision;

    this.unsavedCheckRunning = true;

    try {
      const dirty = this.showCoderSidebarToggle
        ? !await this.coderPersistence.hasSavedProject(path, true)
        : this.projectService.hasCachedLibraryChanges(path) || this.blocklyService.projectDirtyState.changed.value;

      if (revision === this.unsavedCheckRevision && path === this.projectService.currentProjectPath) {
        this.setProjectUnsaved(dirty);
      }
    } catch {
      // Busy edits or a failed save are not proof of a clean project. Keep the
      // previous marker until the next content/lifecycle event gives a valid reply.
    } finally {
      this.unsavedCheckRunning = false;

      if (!this.destroyed && revision !== this.unsavedCheckRevision && !this.unsavedCheckTimer) {
        this.scheduleUnsavedCheck();
      }
    }
  }

  @ViewChild('projectTitleInput') projectTitleInput?: ElementRef<HTMLInputElement>;

  isEditingProjectTitle = false;
  isSavingProjectTitle = false;

  private editingProjectPath = '';

  get canEditProjectTitle(): boolean {
    return !!this.projectService.currentProjectPath && !this.isSavingProjectTitle;
  }

  startEditingProjectTitle(): void {
    if (!this.canEditProjectTitle || this.isEditingProjectTitle) return;

    this.editingProjectPath = this.projectService.currentProjectPath;
    this.isEditingProjectTitle = true;

    this.cd.detectChanges();

    const input = this.projectTitleInput?.nativeElement;

    if (input) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }

  onProjectTitleKeydown(event: KeyboardEvent): void {
    event.stopPropagation();

    if (event.isComposing || event.keyCode === 229) return;

    if (event.key === 'Enter') {
      event.preventDefault();
      void this.saveProjectTitle((event.target as HTMLInputElement).value);
    } else if (event.key === 'Escape' && !this.isSavingProjectTitle) {
      event.preventDefault();

      this.isEditingProjectTitle = false;
    }
  }

  private readonly onProjectTitleOutsidePointerDown = (event: PointerEvent): void => {
    const input = this.projectTitleInput?.nativeElement;

    if (this.isEditingProjectTitle && input && event.target !== input) {
      this.ngZone.run(() => void this.saveProjectTitle(input.value));
    }
  };

  async saveProjectTitle(value: string): Promise<void> {
    if (!this.isEditingProjectTitle || this.isSavingProjectTitle) return;

    const nickname = value.trim();
    const projectPath = this.editingProjectPath;

    if (!projectPath || projectPath !== this.projectService.currentProjectPath
      || !nickname || nickname === this.projectTitle) {
      this.isEditingProjectTitle = false;

      return;
    }

    this.isSavingProjectTitle = true;

    try {
      // 只提交昵称，让服务合并当前项目配置；库变更未保存时一并保留在内存。
      await this.projectService.setPackageJson({ nickname });

      if (projectPath === this.projectService.currentProjectPath) {
        this.projectService.addRecentlyProject({
          name: this.projectData.name,
          path: projectPath,
          nickname,
        });
      }

      this.isEditingProjectTitle = false;
    } catch (error) {
      console.error('保存项目名称失败:', error);
      this.message.error(this.translate.instant('PROJECT_SETTING_DIALOG.ERROR_SAVE_FAILED'));
    } finally {
      this.isSavingProjectTitle = false;

      this.cd.markForCheck();
    }
  }

  get openToolList() {
    return this.uiService.openToolList;
  }

  get terminalIsOpen() {
    return this.uiService.terminalIsOpen;
  }

  get isPythonProject(): boolean {
    // 顶栏模式与生成/上传一致，只读取当前项目 package.json.devmode。
    return normalizeProjectMode(this.projectService.currentPackageData) === 'python';
  }

  private loadHeaderButtons(): void {
    const template = this.isPythonProject ? HEADER_BTNS_LINUX : HEADER_BTNS;
    const path = this.projectService.currentProjectPath;

    if (this.projectService.getProjectMode(path) === 'coder') {
      if (!this.coderHeaderButtons.has(path)) this.coderHeaderButtons.set(path, template.map(item => ({ ...item })));

      this.headerBtns = this.coderHeaderButtons.get(path)!;

      this.syncCoderActionStates();
    } else this.headerBtns = template;

    this.initShortcutMap();
  }

  private syncCoderActionStates(): void {
    if (this.projectService.getProjectMode(this.projectService.currentProjectPath) !== 'coder') return;

    const state = this.coderRuntime.getState(this.projectService.currentProjectPath);

    for (const item of this.headerBtns) {
      if (item.action === 'compile') item.state = this.projectService.getCoderOperation(this.projectService.currentProjectPath)?.kind === 'build' ? 'doing' : state.build;
      if (item.action === 'play' || item.action === 'upload') item.state = state.upload;
    }
  }

  get linuxBoardConnectors(): LinuxBoardConnector[] {
    // 只有 Python 项目与 Linux 板能力匹配时才显示 SSH/串口执行入口；Arduino 得到空列表。
    return resolveLinuxBoardExecutionRoute(
      this.projectService.currentPackageData,
      this.projectService.currentBoardConfig,
    )?.connectors || [];
  }

  get isLinuxBoardProject(): boolean {
    return this.linuxBoardConnectors.length > 0;
  }

  supportsLinuxBoardConnector(connector: LinuxBoardConnector): boolean {
    return this.linuxBoardConnectors.includes(connector);
  }

  get currentPort() {
    // Linux 板优先展示已选连接端点；未进入 Linux 路由时继续展示 Arduino 的本地端口。
    if (
      this.connectorState.selectedTransport !== null
      && this.supportsLinuxBoardConnector(this.connectorState.selectedTransport)
      && this.connectorState.endpointLabel
    ) {
      return this.connectorState.endpointLabel;
    }

    if (this.serialService.currentPortInfo?.type === 'ble'
      || this.serialService.currentPortInfo?.type === 'network-ota') {
      return this.serialService.currentPortInfo?.text || this.serialService.currentPort;
    }

    return this.serialService.currentPort;
  }

  set currentPort(port) {
    this.serialService.currentPort = port;
  }

  get currentBoard() {
    return this.projectService.currentBoardConfig?.name;
  }

  currentUrl = null;

  get isDevMode() {
    return isDevMode()
  }

  constructor(
    private projectService: ProjectService,
    private uiService: UiService,
    private builderService: BuilderService,
    private uploaderService: UploaderService,
    private serialService: SerialService,
    private cd: ChangeDetectorRef,
    private message: NzMessageService,
    private modal: NzModalService,
    private updateService: UpdateService,
    private router: Router,
    private electronService: ElectronService,
    private configService: ConfigService,
    private authService: AuthService,
    private translate: TranslateService,
    private platformService: PlatformService,
    private probeRsService: ProbeRsService,
    private uploaderBleService: UploaderBleService,
    private ngZone: NgZone,
    private appStoreService: AppStoreService,
    private cmdService: CmdService,
    private blocklyService: BlocklyService,
    private uiAutomationRegistry: UiAutomationRegistryService,
    private linuxBoardConnector: LinuxBoardConnectorService,
    private projectFailureNotice: BlocklyProjectFailureNoticeService,
  ) {
    this.connectorState = this.linuxBoardConnector.snapshot;
  }

  ngOnInit(): void {
    // Blockly 会阻止事件冒泡及默认的焦点切换，必须在捕获阶段处理外部点击。
    this.ngZone.runOutsideAngular(() => {
      document.addEventListener('pointerdown', this.onProjectTitleOutsidePointerDown, true);
    });

    this.watchProjectUnsavedState();
    this.loadHeaderButtons();

    if (this.configService.isCoderProduct()) {
      this.dependencySubscription = this.projectService.projectDependencyChanges.subscribe(() => {
        this.cd.markForCheck();
      });
    }

    this.unregisterHeaderMenuAutomation = this.uiAutomationRegistry.registerMenuProvider('header', {
      list: (options) => this.createHeaderMenuAutomationSnapshot(options).items,
      execute: (itemId, options) => this.executeHeaderMenuAutomationItem(itemId, options),
    });

    this.refreshHeaderApps();

    this.appStoreSubscription = this.appStoreService.layout$.subscribe(() => {
      this.refreshHeaderApps();
      setTimeout(() => this.cd.detectChanges(), 0);
    });

    this.boardChangeSubscription = this.projectService.boardChangeSubject.subscribe(() => {
      void this.resetDebuggerSelectionAfterBoardChange();
    });

    this.boardChangeSubscription.add(merge(this.projectService.boardConfigUpdatedSubject,
      this.projectService.cloudBoardHydratedSubject, this.configService.configReloaded$).subscribe(() => {
      if (this.showPortList && !this.portMenuMatchesContext(this.portMenuContent)) void this.getDevicePortList();
    }));

    this.connectorStateSubscription = this.linuxBoardConnector.state$.subscribe(state => {
      const wasRunning = this.connectorState.running;

      this.connectorState = state;

      const playButton = this.headerBtns.find(button => button.action === 'play');

      if (playButton && state.running && playButton.state !== 'stopping') {
        playButton.state = 'running';
      } else if (playButton && !state.running && (wasRunning || playButton.state === 'stopping')) {
        playButton.state = 'default';
      }

      this.cd.markForCheck();
    });
  }

  async ngAfterViewInit() {
    this.bleDevicesSubscription = this.uploaderBleService.scanStateChanged.subscribe((state) => {
      //console.log('[BLE:header] scan state changed', state);
      this.ngZone.run(() => {
        this.scheduleBlePortListRefresh();
      });
    });

    if (this.electronService.isElectron) {
      // 初始化窗口最大化状态缓存
      this._isWindowFullScreen = this.electronService.isWindowFullScreen();
      this.isMacFullScreen = window['iWindow'].getState?.()?.fullScreen ?? false;

      this.unsubscribeWindowStateChanged = window['iWindow'].onStateChanged?.((state) => {
        if (this.destroyed) return;

        this.ngZone.run(() => {
          this._isWindowFullScreen = state.canRestore;
          this.isMacFullScreen = state.fullScreen;

          this.cd.detectChanges();
        });
      });

      // 监听窗口全屏状态变化
      this.unsubscribeFullScreenChanged = this.electronService.onWindowFullScreenChanged((isFullScreen: boolean) => {
        this.isMacFullScreen = isFullScreen;

        // 使用 setTimeout 将变更检测推迟到下一个变更检测周期，避免 ExpressionChangedAfterItHasBeenCheckedError
        setTimeout(() => {
          this.cd.detectChanges();
        }, 0);
      });

      // 监听窗口最大化状态变化（用于更新图标）
      this.unsubscribeMaximizeChanged = this.electronService.onWindowMaximizeChanged((isMaximized: boolean) => {
        this._isWindowFullScreen = this.electronService.isWindowFullScreen();

        // 使用 setTimeout 将变更检测推迟到下一个变更检测周期，避免 ExpressionChangedAfterItHasBeenCheckedError
        setTimeout(() => {
          this.cd.detectChanges();
        }, 0);
      });

      if (window['iWindow']?.onCloseRequest) {
        this.unsubscribeCloseRequest = window['iWindow'].onCloseRequest(request => this.confirmWindowClose(request));
      }
    }

    this.coderRuntime.states$.subscribe(() => { this.syncCoderActionStates(); this.cd.markForCheck(); });

    this.projectService.stateSubject.subscribe((state) => {
      if (state == 'loaded' || state == 'saved') {
        this.loadHeaderButtons();

        // 将headerMenu中有disabled的按钮置为可用
        this.headerMenu.forEach((menu) => {
          if (menu.disabled) {
            menu.disabled = false;
          }
        });

        // headerBtns中的按钮都置为默认状态
        // this.headerBtns.forEach((btnGroup) => {
        //   btnGroup.forEach((btn) => {
        //     btn.state = 'default';
        //   });
        // });
      } else {
        // 将headerMenu中有disabled的按钮置禁用
        this.headerMenu.forEach((menu) => {
          if (menu.disabled === false) {
            menu.disabled = true;
          }
        });
      }

      // 使用 setTimeout 将变更检测推迟到下一个变更检测周期，避免 ExpressionChangedAfterItHasBeenCheckedError
      setTimeout(() => {
        this.cd.detectChanges();
      }, 0);
    });

    this.listenShortcutKeys();

    this.authService.showUser.subscribe(state => {
      this.showUser = state;

      // 使用 setTimeout 将变更检测推迟到下一个变更检测周期
      setTimeout(() => {
        this.cd.markForCheck();
      }, 0);
    })

    this.checkAndSetDefaultPort();
  }

  // 检查串口列表并设置默认串口
  private async checkAndSetDefaultPort() {
    try {
      const ports = await this.serialService.getSerialPorts();

      if (ports && ports.length === 1 && !this.currentPort) {
        // 只有一个串口且当前没有选择串口时，设为默认
        this.currentPort = ports[0].name;
        this.serialService.currentPortInfo = { ...ports[0] };
        // 使用 setTimeout 将变更检测推迟到下一个变更检测周期，避免 ExpressionChangedAfterItHasBeenCheckedError
        setTimeout(() => {
          this.cd.detectChanges();
        }, 0);
      }
    } catch (error) {
      console.warn('获取串口列表失败:', error);
    }
  }

  private async resetDebuggerSelectionAfterBoardChange(): Promise<void> {
    // The configuration publisher also raises boardChange after a menu choice.
    if (this.applyingBoardChoice && this.portMenuMatchesContext(this.applyingBoardChoice)) return;

    this.clearBoardSettingsMessage();

    if (this.portMenuContent) {
      this.portMenuContent.optionsRequest = undefined;
      this.portMenuContent.optionsSnapshot = undefined;
      this.portMenuContent.boardOptions = undefined;
    }

    // Invalidate an in-flight probe scan and never carry probe cache across boards.
    this.portListGeneration += 1;
    this.cachedDebuggerItems = [];

    if (this.serialService.currentPortInfo?.type === 'debugger') {
      this.serialService.currentPort = null;
      this.serialService.currentPortInfo = null;

      try {
        const ports = await this.serialService.getSerialPorts();

        const selection = selectSerialPort(ports, {
          boardConfig: this.projectService.currentBoardConfig,
        });

        if (selection.selected?.name) {
          this.serialService.currentPort = selection.selected.name;

          this.serialService.currentPortInfo = {
            ...selection.selected,
            type: selection.selected.type || 'serial',
          };
        }
      } catch (error) {
        console.warn('Failed to select the default serial port after board change:', error);
      }
    }

    if (this.showPortList) {
      await this.getDevicePortList();
    }

    this.cd.detectChanges();
  }

  showMenu = false;

  openMenu(event?: MouseEvent) {
    event?.stopPropagation();

    this.showMenu = !this.showMenu;

    // 展开主菜单时刷新「最近的项目」二级列表（来自配置中的 recentlyProjects）
    if (this.showMenu) {
      this.closePortList();
      this.refreshHeaderRecentProjectsMenu();
    }
  }

  /** 同步左上角菜单中「最近的项目」子项 */
  private refreshHeaderRecentProjectsMenu(): void {
    const entry = this.headerMenu.find((m) => m.action === 'recent-projects-root');

    if (!entry) {
      return;
    }

    const recent = (this.projectService.recentlyProjects || [])
      .slice(0, RECENT_PROJECTS_STORAGE_LIMIT);

    entry.children =
      recent.length > 0
        ? recent.map((p: { name?: string; nickname?: string; path: string }) => ({
            name: p.nickname || p.name || p.path,
            text: p.path,
            action: 'recent-project-open',
            data: { path: p.path },
          }))
        : [
            {
              name: this.translate.instant('MENU.RECENT_PROJECTS_EMPTY'),
              disabled: true,
              action: 'noop',
            },
          ];
  }

  private createHeaderMenuAutomationSnapshot(options: UiAutomationMenuListOptions = {}): {
    items: UiAutomationMenuItem[];

    sourceById: Map<string, IMenuItem>;
  } {
    this.refreshHeaderRecentProjectsMenu();

    const sourceById = new Map<string, IMenuItem>();

    const serialize = (items: readonly IMenuItem[], parentId: string): UiAutomationMenuItem[] => {
      const output: UiAutomationMenuItem[] = [];

      items.forEach((item, index) => {
        if (item.sep) return;

        const visible = !!item.children?.length || item.action === 'recent-projects-root' || this.showInRouter(item);

        if (!visible && options.includeHidden !== true) return;

        const identity = this.headerMenuAutomationIdentity(item, index);
        const id = parentId ? `${parentId}/${identity}` : identity;
        const children = item.children?.length ? serialize(item.children, id) : [];
        const rejection = mainMenuAutomationRejection(item.action, id);

        const entry: UiAutomationMenuItem = {
          id,
          label: this.translate.instant(item.name || item.action || id),
          ...(item.name ? { labelKey: item.name } : {}),
          ...(item.action ? { action: item.action } : {}),
          ...(item.text ? { shortcut: item.text } : {}),
          ...(item.icon ? { icon: item.icon } : {}),
          enabled: item.disabled !== true,
          visible,
          dangerous: item.action === 'app-exit',
          automationBlocked: !!rejection,
          ...(rejection
            ? { automationBlockedReason: String(rejection['reason']) }
            : {}),
          mayPrompt: ['project-new', 'project-open', 'recent-project-open', 'project-close']
            .includes(item.action || ''),
          ...(children.length ? { children } : {}),
        };

        sourceById.set(id, item);
        output.push(entry);
      });

      return output;
    };

    return { items: serialize(this.headerMenu, 'header'), sourceById };
  }

  private async executeHeaderMenuAutomationItem(
    itemId: string,
    _options: { confirm?: boolean } = {},
  ): Promise<UiAutomationCommandResult> {
    const snapshot = this.createHeaderMenuAutomationSnapshot({ includeHidden: true });
    const item = snapshot.sourceById.get(String(itemId || '').trim());

    if (!item) {
      return { ok: false, message: `未找到菜单项: ${itemId}；请重新调用 main_menu_list 获取当前 ID。` };
    }

    if (!this.showInRouter(item) && !item.children?.length && item.action !== 'recent-projects-root') {
      return { ok: false, message: `菜单项在当前界面不可用: ${itemId}` };
    }

    if (item.disabled) {
      return { ok: false, message: `菜单项当前已禁用: ${itemId}` };
    }

    if (item.children?.length || item.action === 'recent-projects-root') {
      return { ok: false, message: `菜单项 ${itemId} 是分组，请选择其 children 中的具体 itemId。` };
    }

    const policyRejection = mainMenuAutomationRejection(item.action, itemId);

    if (policyRejection) {
      return policyRejection;
    }

    if (item.action === 'recent-project-open') {
      await this.onHeaderMenuSubItemClick(item);
    } else {
      const outcome = (await this.process(item, null, 'ai')) || undefined;

      if (item.action === 'project-save') return {
        ok: outcome?.success === true, operation: 'main_menu_execute', itemId, action: item.action,
        ...(outcome || {}), message: outcome?.success === true ? '项目已保存。' : outcome?.error || '编辑器未确认保存成功。',
      };
    }

    return {
      ok: true,
      operation: 'main_menu_execute',
      itemId,
      action: item.action || null,
      message: `已执行菜单项: ${this.translate.instant(item.name || item.action || itemId)}`,
    };
  }

  private headerMenuAutomationIdentity(item: IMenuItem, index: number): string {
    const action = String(item.action || item.key || item.name || `item-${index}`).trim();

    const contextualValue = item.action === 'recent-project-open' && typeof item.data?.path === 'string'
      ? `:${encodeURIComponent(item.data.path)}`
      : '';

    return `${encodeURIComponent(action)}${contextualValue}~${index}`;
  }

  /** 主菜单二级项：打开最近项目 */
  async onHeaderMenuSubItemClick(subItem: IMenuItem) {
    if (subItem.disabled || subItem.action === 'noop') {
      return;
    }

    if (subItem.action === 'recent-project-open') {
      const path = subItem.data?.path as string | undefined;

      if (!path) {
        return;
      }

      if (this.isLoaded()) {
        const canContinue = await this.checkUnsavedChanges('open');

        if (!canContinue) {
          return;
        }
      }

      await this.projectService.projectOpen(path);
      this.closeMenu();
    }
  }

  closeMenu() {
    this.showMenu = false;
  }

  showPortList = false;
  configList: PortItem[] = []
  boardKeywords = [];
  private cachedDebuggerItems: IMenuItem[] = [];
  private portListGeneration = 0;
  private portDeviceRequest?: object;
  private portMenuContent?: PortMenuContent;

  private detectProbes(isCurrent: () => boolean, publish: () => void): void {
    void this.probeRsService.listProbes().then(result => {
      if (!isCurrent()) return;

      this.cachedDebuggerItems = (result.success ? result.probes || [] : []).map(probe => ({
        name: probe.type || probe.name || 'Unknown', text: probe.shortSerial || '',
        type: 'debugger', icon: 'fa-brands fa-usb', extra: { vidPid: probe.vidPid, serial: probe.serial },
      }));

      publish();
    }).catch(error => console.warn('调试探针检测失败:', error));
  }

  openPortList(event?: MouseEvent) {
    if (event) {
      // A cached menu can mount before this click bubbles to document. Keep the
      // opening click out of the menu's outside-click listener and toggle here.
      event.stopPropagation();

      if (this.showPortList) {
        this.closePortList();

        return;
      }

      this.calculatePortListPosition(event);
    } else {
      // 快捷键触发时，查找上传按钮元素获取位置
      const uploadBtn = document.querySelector('[data-action="upload"]') as HTMLElement;

      if (uploadBtn) {
        const rect = uploadBtn.getBoundingClientRect();

        this.portListPosition = {
          x: rect.left + 2,
          y: 40
        };
      } else {
        // 备用位置
        this.portListPosition = { x: 40, y: 40 };
      }
    }

    // Aily Code 在 npm 主板包就绪前可能尚无 currentBoardConfig
    const boardLabel = this.currentBoard ?? '';
    const boardname = boardLabel.replace(' 2560', ' ').replace(' R3', '');

    this.boardKeywords = boardname ? [boardname] : [];

    // 如果已有缓存列表，先展示旧数据，再后台刷新
    this.closeMenu();

    this.showPortList = true;

    this.getDevicePortList();
  }

  closePortList() {
    ++this.portListGeneration;

    if (this.uploaderBleService.isScanning() || this.uploaderBleService.hasActiveRequest()) {
      this.uploaderBleService.cancelScan();
    }

    if (this.networkOtaScanInProgress && this.networkOtaScanStreamId) {
      this.networkOtaScanCancelled = true;

      this.cmdService.kill(this.networkOtaScanStreamId);

      this.networkOtaScanStreamId = null;
      this.networkOtaScanInProgress = false;
    }

    this.showPortList = false;
    // this.cd.detectChanges();
  }

  async selectPort(item) {
    if (item.action) {
      await this.process(item);

      return
    }

    if (item.type === 'ble') {
      try {
        const device = await this.uploaderBleService.selectDevice(item.extra?.deviceId || item.name);

        item = {
          ...item,
          name: device.id,
          text: device.name,
          icon: item.icon || 'fa-brands fa-bluetooth-b',
          extra: {
            ...(item.extra || {}),
            deviceId: device.id,
          }
        };
      } catch (error) {
        this.message.error(error?.message || '选择 BLE 设备失败');

        return;
      }
    }

    if (item.type === 'network-ota') {
      const target = this.normalizeNetworkOtaTarget(item.extra?.target);

      if (!target) {
        this.message.error(this.translate.instant('NETWORK_OTA.INVALID_HOST'));

        return;
      }

      this.selectNetworkOtaTarget(target);

      return;
    }

    try {
      // Linux 串口执行还需同步连接器状态；Arduino 只更新原 SerialService 选择。
      if (this.supportsLinuxBoardConnector('serial') && (!item.type || item.type === 'serial')) {
        await this.linuxBoardConnector.selectSerialPort(item.name);
      }

      this.serialService.currentPort = item.name;

      this.serialService.currentPortInfo = {
        name: item.name,
        text: item.text,
        type: item.type,
        icon: item.icon,
        vendorId: item.vendorId,
        productId: item.productId,
        pnpId: item.pnpId,
        serialNumber: item.serialNumber,
        probeSerial: item.extra?.serial || '',
        probeVidPid: item.extra?.vidPid || '',
        extra: item.extra,
      };
    } catch (error) {
      this.message.error(error instanceof Error
        ? error.message
        : String(error || this.translate.instant('AILY_CONNECTOR.UNKNOWN_ERROR')));

      return;
    }

    this.closePortList();
  }

  private portMenuMatchesContext(content?: PortMenuContent): boolean {
    if (!content || !content.currentProject() || content.project !== this.projectService.currentProjectPath
      || content.settings !== this.configService.getCompileSettingsKey()
      || content.connectors !== this.linuxBoardConnectors.join(',')) return false;

    const board = this.projectService.currentBoardConfig;

    if (content.board === board) return true;

    // Saving a choice projects new pins/CDC onto a fresh runtime object. Only
    // adopt it for the active write to this exact installed board and route.
    if (this.applyingBoardChoice !== content || this.projectService.isBoardSwitchInProgress
      || !content.boardModule || this.projectService.getRuntimeBoardModule() !== content.boardModule
      || content.board?.type !== board?.type || content.board?.version !== board?.version
      || hasLinkUploadParam(content.board) !== hasLinkUploadParam(board)) return false;

    content.board = board;

    return true;
  }

  private discardBoardMenuSnapshot(content: PortMenuContent): void {
    content.optionsSnapshot = undefined;

    // Keep confirmed unavailable feedback and pending selections in place.
    // A fresh lookup decides which of these rows may accept input again.
    const keepRows = content.boardOptions?.[0]?.type === 'board-config-unavailable'
      || content.choices?.size || this.applyingBoardChoice === content || content.awaitingSavedOptions;

    content.boardOptions = keepRows
      ? content.boardOptions?.map(row => row.disabled || row.sep ? row : { ...row, disabled: true })
      : undefined;
  }

  async getDevicePortList(devicesOnly = false): Promise<void> {
    const board = this.projectService.currentBoardConfig;
    const connectors = this.linuxBoardConnectors;

    if (!this.portMenuMatchesContext(this.portMenuContent)) {
      devicesOnly = false;
      this.cachedDebuggerItems = [];

      this.portMenuContent = { project: this.projectService.currentProjectPath, board,
        boardModule: this.projectService.getRuntimeBoardModule(),
        settings: this.configService.getCompileSettingsKey(), connectors: connectors.join(','),
        currentProject: this.projectService.captureCurrentProjectGuard() };
    }

    if (!devicesOnly) ++this.portListGeneration;

    const generation = this.portListGeneration;
    const deviceRequest = this.portDeviceRequest = {};
    const content = this.portMenuContent!;

    // A queued selection already has an optimistic check on its verified row.
    if (!devicesOnly && (!content.optionsSnapshot || !this.projectService.isBoardConfigMenuSnapshotCurrent(content.optionsSnapshot))) {
      this.discardBoardMenuSnapshot(content);
    }

    const isCurrent = () => !this.destroyed && generation === this.portListGeneration && this.portMenuMatchesContext(content);
    const supportsSsh = connectors.includes('ssh');
    const supportsSerial = connectors.includes('serial');
    const linux = supportsSsh || supportsSerial;
    const boardSelector = { name: this.translate.instant('BOARD_SELECTOR.TITLE'),
      icon: 'fa-light fa-layer-group', action: 'board-select' };

    const publish = () => {
      if (!isCurrent()) return;

      const devices = [...(content.serial ?? [])];

      if (content.ota?.length) {
        if (devices.length) devices.push({ sep: true });

        devices.push(...content.ota);
      }

      if (!devices.length && content.serial && (linux || content.ota)) {
        devices.push({ name: linux ? 'AILY_CONNECTOR.DEVICE_NOT_FOUND' : 'Device not found',
          text: '', type: 'serial', icon: 'fa-light fa-triangle-exclamation', disabled: true });
      }

      if (supportsSsh) {
        if (devices.length) devices.push({ sep: true });

        devices.push({ name: 'SSH_CONNECTION_DIALOG.TITLE',
          text: this.connectorState.selectedTransport === 'ssh' ? this.connectorState.endpointLabel : '',
          icon: 'fa-light fa-network-wired', action: 'connector-settings',
          current: this.connectorState.selectedTransport === 'ssh' });
      }

      if (this.cachedDebuggerItems.length) {
        if (devices.length) devices.push({ sep: true });

        devices.push(...this.cachedDebuggerItems);
      }

      if (!linux) devices.push(...(content.boardOptions ?? []));
      if (devices.length) devices.push({ sep: true });

      this.configList = [...devices, boardSelector];

      this.cd.markForCheck();
    };

    // The board selector is actionable immediately. Only reuse rows belonging
    // to this project, board and backend while their independent sources refresh.
    content.publish = publish;

    publish();

    if (supportsSsh && !supportsSerial) return;

    const ports = this.serialService.getSerialPorts().catch(error => {
      console.warn('获取串口列表失败:', error);

      return [];
    }).then(items => {
      if (!isCurrent() || this.portDeviceRequest !== deviceRequest) return;

      content.serial = linux ? items.map(item => ({ ...item, current:
        this.connectorState.selectedTransport === 'serial' && item.name === this.serialService.currentPort })) : items;

      publish();
    });

    if (linux) return ports;
    if (!devicesOnly && hasLinkUploadParam(board)) this.detectProbes(isCurrent, publish);

    const ota = this.getOtaPortMenuItems().catch(error => {
      console.warn('获取 OTA 端口菜单失败:', error);

      return [];
    }).then(items => {
      if (!isCurrent() || this.portDeviceRequest !== deviceRequest) return;

      content.ota = items;

      publish();
    });

    if (devicesOnly) {
      await Promise.all([ports, ota]);

      return;
    }

    await Promise.all([ports, ota, this.refreshPortBoardOptions(content)]);
  }

  private async refreshPortBoardOptions(content: PortMenuContent): Promise<void> {
    const generation = this.portListGeneration;

    const request = content.optionsRequest = this.projectService.getBoardConfigMenu().catch(error => {
      console.warn('读取主板选项失败:', error);

      return [] as IMenuItem[];
    });

    const rows = await request;

    if (request !== content.optionsRequest) return;

    content.optionsRequest = undefined;

    if (this.destroyed || (generation !== this.portListGeneration && this.showPortList)
      || content !== this.portMenuContent || !this.portMenuMatchesContext(content)) return;

    content.awaitingSavedOptions = false;
    content.optionsSnapshot = this.projectService.isBoardConfigMenuSnapshotCurrent(rows) ? rows : undefined;

    const previous = content.boardOptions;

    content.boardOptions = rows.map(row => {
      if (!row.key || row.disabled) return row;

      const pending = content.choices?.get(row.key)?.item;

      const choice = pending && row.children?.find(child => !child.disabled && child.key === pending.key
        && child.data === pending.data);

      if (choice) row.children!.forEach(child => child.check = child === choice);

      // An open flyout belongs to its parent object. Keep a unique live row,
      // replacing all its fields (including removed permissions and old children).
      const matches = previous?.filter(item => item.key === row.key);

      if (matches?.length !== 1 || matches[0].disabled || rows.filter(item => item.key === row.key).length !== 1) return row;

      const parent = matches[0];

      for (const key of Object.keys(parent) as (keyof IMenuItem)[]) {
        if (!(key in row)) delete parent[key];
      }

      return Object.assign(parent, row);
    });

    content.publish?.();
  }

  private async getOtaPortMenuItems(): Promise<IMenuItem[]> {
    const { ble, network } = await this.getOtaCapabilities();
    const bleItems = ble ? this.uploaderBleService.getPortMenuItems(this.serialService.currentPort) : [];
    const networkItems = network ? await this.getNetworkOtaPortMenuItems(this.serialService.currentPort) : [];

    return [...bleItems, ...(bleItems.length && networkItems.length ? [{ sep: true }] : []), ...networkItems];
  }

  private isEsp32Core(core = (this.projectService.currentBoardConfig?.['core'] || '').toLowerCase()): boolean {
    return core === 'esp32' || core.startsWith('esp32:');
  }

  private async getNetworkOtaPortMenuItems(currentPort?: string): Promise<IMenuItem[]> {
    const savedTargets = await this.getNetworkOtaTargets();
    const targets = this.mergeNetworkOtaTargets(savedTargets, this.networkOtaDiscoveredTargets);

    const items: IMenuItem[] = [{
      name: this.translate.instant(this.networkOtaScanInProgress ? 'NETWORK_OTA.SEARCHING_DEVICE' : 'NETWORK_OTA.SEARCH_DEVICE'),
      action: 'network-ota-scan',
      type: 'network-ota-action',
      icon: this.networkOtaScanInProgress ? 'fa-light fa-spinner fa-spin' : 'fa-light fa-magnifying-glass',
      disabled: this.networkOtaScanInProgress,
    }];

    for (const target of targets) {
      items.push({
        name: target.name || this.translate.instant('NETWORK_OTA.DEFAULT_TARGET_NAME'),
        text: `${target.host}:${target.port}`,
        type: 'network-ota',
        icon: 'fa-light fa-wifi',
        current: currentPort === target.id,
        extra: { target },
      });
    }

    return items;
  }

  private mergeNetworkOtaTargets(...targetGroups: NetworkOtaTarget[][]): NetworkOtaTarget[] {
    const targetMap = new Map<string, NetworkOtaTarget>();

    for (const targetGroup of targetGroups) {
      for (const target of targetGroup || []) {
        const normalized = this.normalizeNetworkOtaTarget(target);

        if (!normalized) continue;

        const key = `${normalized.host}:${normalized.port}:${normalized.uploadPath}`;

        if (!targetMap.has(key)) {
          targetMap.set(key, normalized);
        }
      }
    }

    return Array.from(targetMap.values());
  }

  private async getNetworkOtaTargets(): Promise<NetworkOtaTarget[]> {
    try {
      const packageJson = await this.projectService.getPackageJson();
      const targets = packageJson?.projectConfig?.networkOtaTargets;

      if (!Array.isArray(targets)) return [];

      return targets
        .map((target: any) => this.normalizeNetworkOtaTarget(target))
        .filter((target: NetworkOtaTarget | null): target is NetworkOtaTarget => !!target);
    } catch (error) {
      console.warn('读取 WiFi OTA 目标失败:', error);

      return [];
    }
  }

  private normalizeNetworkOtaTarget(target: any): NetworkOtaTarget | null {
    const host = (target?.host || '').toString().trim();
    const port = Number(target?.port || 65280);
    const uploadPath = (target?.uploadPath || '/sketch').toString().trim();

    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;

    const normalizedUploadPath = uploadPath.startsWith('/') ? uploadPath : `/${uploadPath}`;

    return {
      id: target?.id || `network-ota:${host}:${port}:${normalizedUploadPath}`,
      name: (target?.name || '').toString().trim(),
      host,
      port,
      username: (target?.username || 'arduino').toString(),
      password: (target?.password || 'password').toString(),
      uploadPath: normalizedUploadPath,
      ssl: !!target?.ssl,
      timeoutMs: Math.max(1000, Number(target?.timeoutMs || 60000)),
    };
  }

  private selectNetworkOtaTarget(target: NetworkOtaTarget): void {
    this.serialService.currentPort = target.id;

    this.serialService.currentPortInfo = {
      name: target.id,
      text: target.name || `${target.host}:${target.port}`,
      type: 'network-ota',
      icon: 'fa-light fa-wifi',
      extra: { target },
    };

    this.closePortList();
  }

  private async getOtaCapabilities(): Promise<{ ble: boolean; network: boolean }> {
    const core = (this.projectService.currentBoardConfig?.['core'] || '').toLowerCase();

    if (!this.isEsp32Core(core)) return { ble: false, network: false };

    try {
      const packageJson = await this.projectService.getPackageJson();

      const dependencies = {
        ...(packageJson?.dependencies || {}),
        ...(packageJson?.devDependencies || {}),
        ...(packageJson?.optionalDependencies || {}),
        ...(packageJson?.peerDependencies || {}),
      };

      return { ble: Object.hasOwn(dependencies, '@aily-project/lib-bleota'),
        network: Object.hasOwn(dependencies, '@aily-project/lib-wifiota') };
    } catch (error) {
      console.warn('读取项目依赖失败:', error);

      return { ble: false, network: false };
    }
  }

  onClick(item, event = null) {
    this.process(item, event, event?.isTrusted ? 'manual' : 'system');
  }

  isOpenTool(btn) {
    if (btn.data.type == 'terminal') {
      return this.terminalIsOpen;
    } else if (btn.data && btn.data.data) {
      return this.uiService.isToolOpen(btn.data.data);
    }

    return false;
  }

  onMenuClick(item) {
    if (item.disabled) return;

    this.process(item, null, 'manual');
    this.closeMenu();
  }

  async selectSaveAsFolder() {
    const sourcePath = this.projectService.currentProjectPath;

    if (this.projectService.getProjectMode(sourcePath) === 'coder') {
      return window['ipcRenderer'].invoke('select-folder-saveAs', {
        path: window['path'].dirname(sourcePath),
        suggestedName: window['path'].basename(sourcePath) + '_new',
        returnEmptyOnCancel: true,
      });
    }

    const folderPath = await window['ipcRenderer'].invoke('select-folder-saveAs', {
      path: this.projectData.path,
      suggestedName: this.projectData.name + '_new',
      returnEmptyOnCancel: true,
    });

    // console.log('选中的文件夹路径：', folderPath);
    return folderPath;
  }

  async openProject() {
    return this.projectService.selectAndOpenProject({
      defaultPath: this.projectData.path,
      beforeOpen: async () => !this.isLoaded() || this.checkUnsavedChanges('open'),
    });
  }

  private coderProjectsAdding = false;

  private async addCoderProjects(): Promise<void> {
    if (this.coderProjectsAdding || this.projectService.getProjectMode(this.projectService.currentProjectPath) !== 'coder') return;

    this.coderProjectsAdding = true;

    try {
      const selection = await window['ipcRenderer'].invoke('dialog-select-files', {
        title: this.translate.instant('MENU.PROJECT_ADD'),
        defaultPath: window['path'].dirname(this.projectService.currentProjectPath),
        properties: ['openDirectory', 'multiSelections'],
      });

      for (const path of selection?.filePaths || []) await this.projectService.addCoderProject(path);
    } catch (error) {
      this.message.error(error instanceof Error ? error.message : String(error));
    } finally {
      this.coderProjectsAdding = false;
    }
  }

  updateSubscription: any = null;
  private workspaceImageExporting = false;
  private projectSavingAs = false;
  private projectSavingFromUi = false;
  private projectConflictResolving = false;

  /** The UI chooses a conflict strategy; ordinary Agent saves never open a modal. */
  private async saveProjectFromUi(path = this.projectService.currentProjectPath): Promise<boolean> {
    if (this.projectSavingFromUi || this.projectSavingAs || this.projectConflictResolving || this.unsaveDialogOpen) return false;

    const unchanged = this.projectService.captureCurrentProjectGuard();

    this.projectSavingFromUi = true;

    try {
      if (this.projectService.hasBlocklyRuntimeRecovery?.(path)
        && !await this.restoreBlocklyRuntimeFromUi(path, unchanged)) return false;

      // Observe the original save task until it settles. A feedback deadline
      // cannot prove that persistence failed or release this UI submission.
      const saved = await this.projectService.save(path);

      if (saved?.code === 'PROJECT_VIEW_ATTACHMENT_CHANGED' && this.projectService.currentProjectPath === path) {
        if (!this.projectFailureNotice?.showSaveFailure(path, saved, { allowRepair: false })) this.message.error(saved.error);
        return false;
      }

      if (!unchanged()) return false;

      // The editable document is committed. Its derived outputs are queued
      // until the active build releases ownership; this is not a failed save.
      if (saved?.success === true || (saved?.projectSaved === true && saved?.code === 'BUILD_WORKSPACE_BUSY')) {
        this.projectFailureNotice?.clearSaveFailure();
        if (this.autoSaveState === 'error') {
          this.autoSaveState = 'saved'; this.autoSaveError = ''; this.cd.markForCheck();
        }

        return true;
      }

      const resolved = await this.resolveSaveConflictFromUi(path, saved);

      if (resolved !== undefined) return resolved && unchanged();

      if (this.projectService.hasBlocklyRuntimeRecovery?.(path)) {
        return await this.saveRestoredBlocklyProjectFromUi(path, unchanged);
      }
      if (!this.projectFailureNotice?.showSaveFailure(path, saved)) this.message.error(saved?.error || '编辑器未确认保存成功');
      return false;
    } catch (error) {
      if (!unchanged()) return false;

      const resolved = await this.resolveSaveConflictFromUi(path, error);

      if (resolved !== undefined) return resolved && unchanged();

      if (this.projectService.hasBlocklyRuntimeRecovery?.(path)) {
        return await this.saveRestoredBlocklyProjectFromUi(path, unchanged);
      }
      if (!this.projectFailureNotice?.showSaveFailure(path, error)) this.message.error(error instanceof Error ? error.message : String(error));
      return false;
    } finally { this.projectSavingFromUi = false; }
  }

  private async restoreBlocklyRuntimeFromUi(path: string, unchanged: () => boolean): Promise<boolean> {
    if (!unchanged()) return false;
    if (!this.projectService.hasBlocklyRuntimeRecovery?.(path)) return true;

    let restored;

    try { restored = await this.projectService.recoverBlocklyRuntimeInPlace(path); }

    catch (error) {
      if (unchanged() && !this.projectFailureNotice?.showSaveFailure(path, error))
        this.message.error(error instanceof Error ? error.message : String(error));
      return false;
    }

    if (!unchanged()) return false;
    if (restored.ready) return true;
    if (!restored.cancelled && !this.projectFailureNotice?.showSaveFailure(path, restored))
      this.message.error(restored.message || '工程尚未恢复，完整内容已保留。');
    return false;
  }

  /** Only a known native recovery admits one new save; lost save replies are
   * observed by their original receipt and never enter this branch. */
  private async saveRestoredBlocklyProjectFromUi(path: string, unchanged: () => boolean): Promise<boolean> {
    if (!await this.restoreBlocklyRuntimeFromUi(path, unchanged)) return false;

    const saved = await this.projectService.save(path);

    if (!unchanged()) return false;
    if (saved?.success || saved?.projectSaved) {
      this.projectFailureNotice?.clearSaveFailure();
      return true;
    }
    if (!this.projectFailureNotice?.showSaveFailure(path, saved)) this.message.error(saved?.error || '工程已恢复，但保存尚未完成。');
    return false;
  }

  private async resolveSaveConflictFromUi(path: string, failure: unknown): Promise<boolean | undefined> {
    if (!isProjectSaveConflict(failure) || this.projectService.getProjectMode(path) !== 'blockly') return undefined;
    if (this.projectConflictResolving || this.unsaveDialogOpen) return false;

    const unchanged = this.projectService.captureCurrentProjectGuard();
    let ownsOpenDialog = false;

    this.projectConflictResolving = true;

    try {
      const offer = await this.projectService.inspectSaveConflict(path);

      if (!unchanged()) return false;
      if (!offer) throw new Error('当前项目未提供安全的保存冲突处理，请保留当前视图和原项目。');

      const choice = await this.ngZone.run(() => new Promise<ProjectConflictChoice | undefined>(resolve => {
        this.unsaveDialogOpen = true;
        ownsOpenDialog = true;

        const modal = this.modal.create({
          nzTitle: null, nzFooter: null, nzClosable: false, nzMaskClosable: false,
          nzBodyStyle: { padding: '0' }, nzWidth: 'min(560px, calc(100vw - 32px))',
          nzContent: UnsaveDialogComponent,
          nzData: {
            title: '保存版本冲突',
            text: '当前视图与已保存版本存在冲突。处理前会保留原数据，请选择如何保存。',
            detail: '保留当前视图会保存现有积木，不刷新；使用最新版本会加载经验证的项目状态，替换当前视图。',
            buttons: [
              { text: 'UNSAVE_DIALOG.CANCEL', type: 'default', action: 'cancel' },
              { text: '保留当前视图并保存', type: 'primary', action: 'keep_view' },
              { text: '使用最新版本并刷新', type: 'default', action: 'replace_view' },
            ],
          },
        });

        modal.afterClose.subscribe(result => {
          this.unsaveDialogOpen = false;
          ownsOpenDialog = false;

          resolve(result?.result === 'keep_view' || result?.result === 'replace_view' ? result.result : undefined);
        });
      }));

      if (!choice || !unchanged()) return false;

      const resolved = await this.projectService.resolveSaveConflict(path, choice, offer.token);

      if (!unchanged() || resolved.projectSaved !== true || resolved.partial) return false;
      this.projectFailureNotice?.clearSaveFailure();
      this.message.success?.(choice === 'keep_view' ? '已保留当前视图并保存。' : '已使用最新版本刷新并保存。');

      return true;
    } catch (error) {
      if (unchanged()) this.message.error(error instanceof Error ? error.message : String(error));

      return false;
    } finally {
      if (ownsOpenDialog) this.unsaveDialogOpen = false;

      this.projectConflictResolving = false;
    }
  }

  private async saveProjectAs(): Promise<void> {
    if (this.projectSavingAs) return;

    const blocked = this.projectService.getSaveAsBlockMessage();

    if (blocked) { this.message.warning(blocked); return; }

    this.projectSavingAs = true;

    try {
      const unchanged = this.projectService.captureCurrentProjectGuard();
      const path = await this.selectSaveAsFolder();

      if (!path) return;

      const blocked = this.projectService.getSaveAsBlockMessage();

      if (blocked) { this.message.warning(blocked); return; }

      if (!unchanged()) {
        throw new Error('当前项目已切换，请重新执行另存为');
      }

      await this.projectService.saveAs(path);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);

      this.message.error(`另存为失败：${detail}`);
    } finally {
      this.projectSavingAs = false;
    }
  }

  dependencyBlockMessage(item: IMenuItem): string | undefined {
    if (!['compile', 'play', 'upload'].includes(item.action)) return undefined;
    if (!this.configService.isCoderProduct()) return undefined;

    // A running program must remain stoppable while dependencies are repaired.
    if (['play', 'upload'].includes(item.action) && (this.connectorState.running || item.state === 'running')) return undefined;
    const dependencyBlock = this.projectService.getProjectDependencyBlockMessage();
    if (dependencyBlock && item.action === 'compile' && this.coderRuntime.canJoinDependencyPreparation()) return undefined;
    return dependencyBlock;
  }

  async process(item: IMenuItem, event = null, source: 'manual' | 'ai' | 'system' = 'system') {
    const stopping = ['play', 'upload'].includes(item.action) && (this.connectorState.running || item.state === 'running');

    if (this.configService.isCoderProduct() && ['compile', 'play', 'upload'].includes(item.action)
      && item.state !== 'doing' && !stopping && !await this.projectService.ensureCoderBoardSelected()) return;

    const dependencyBlock = this.dependencyBlockMessage(item);

    if (dependencyBlock) {
      this.message.info(dependencyBlock);

      return;
    }

    switch (item.action) {
      case 'project-new':
        if (this.isLoaded()) { // 只在已加载项目时检查
          const canContinue = await this.checkUnsavedChanges('new');

          if (!canContinue) return;
        }

        this.uiService.openWindow(item.data);

        break;
      case 'project-open':
        await this.openProject();

        break;
      case 'project-add':
        await this.addCoderProjects();

        break;
      case 'project-save':
        if (source === 'ai' || this.projectService.getProjectMode(this.projectService.currentProjectPath) === 'coder') return this.projectService.save();
        else await this.saveProjectFromUi();

        break;
      case 'project-save-as':
        await this.saveProjectAs();

        break;
      case 'project-settings':
        if (this.projectService.currentProjectPath) this.uiService.openProjectSettings();

        break;
      case 'workspace-export-image':
        await this.exportWorkspaceImage();

        break;
      case 'project-close':
        if (this.isLoaded()) { // 只在已加载项目时检查
          const canContinue = await this.checkUnsavedChanges('close');

          if (!canContinue) return;
        }

        await this.projectService.close();

        break;
      case 'project-open-by-explorer':
        window['other'].openByExplorer(this.projectService.currentProjectPath);

        break;
      case 'tool-open':
        this.uiService.turnTool(item.data);

        break;
      case 'ble-scan':
        this.startBleScan();

        break;
      case 'network-ota-scan':
        this.startNetworkOtaMdnsSearch();

        break;

      // case 'terminal':
      //   this.uiService.turnTerminal(item.data);
      //   break;
      case 'compile':
        if (item.state === 'doing') return;

        if (this.projectService.isProjectOpening
          && this.projectService.getProjectMode(this.projectService.currentProjectPath) !== 'coder') {
          this.message.info(this.translate.instant('MAIN_WINDOW.PROJECT_LOADING'));

          return;
        }

        item.state = 'doing';

        this.builderService.build(undefined, { source }).then(result => {
          item.state = result.state || 'done';
        }).catch(err => {
          // console.log("编译未完成: ", JSON.stringify(err));
          item.state = this.resolveActionErrorState(err, ['buildResult']);
        })

        break;
      case 'play':
        if (this.connectorState.running || item.state === 'running') {
          this.stopLinuxBoardProject(item);

          break;
        }

        if (this.uploaderService.requiresLocalPort() && !this.serialService.currentPort) {
          this.message.warning(this.translate.instant('SERIAL.SELECT_PORT_FIRST'));
          this.openPortList(event);

          return;
        }

        if (item.state === 'doing') return;

        item.state = 'doing';

        this.uploaderService.upload().then(result => {
          item.state = this.connectorState.running
            ? 'running'
            : result.state || 'done';
        }).catch(err => {
          item.state = this.resolveActionErrorState(err, ['result']);
        });

        break;
      case 'upload':
        if (this.isLinuxBoardProject && this.connectorState.running) {
          this.stopLinuxBoardProject(item);

          break;
        }

        // Arduino 和 Linux-serial 需要本地端口；Linux-SSH 由连接器设置提供目标。
        if (this.uploaderService.requiresLocalPort() && !this.serialService.currentPort) {
          this.message.warning(this.translate.instant('SERIAL.SELECT_PORT_FIRST'));
          this.openPortList(event);

          return;
        }

        if (item.state === 'doing') return;
        void this.runToolbarUpload(item, source).catch(() => undefined);
        break;
      case 'connector-stop':
        // 停止操作仅属于 Linux/Python 远端运行，不进入 Arduino 上传流程。
        this.stopLinuxBoardProject(item);

        break;
      case 'connector-settings':
        // 只有声明 SSH 能力的 Linux 板开放连接设置。
        if (!this.supportsLinuxBoardConnector('ssh')) return;

        this.openConnectorSettingDialog();

        break;
      case 'settings-open':
        this.uiService.openWindow(item.data);

        break;
      case 'check-update':
        this.updateService.clearSkipVersions();

        if (!this.updateSubscription) {
          this.updateSubscription = this.updateService.updateStatus.subscribe((status) => {
            // console.log('更新状态:', status);
            if (status === 'not-available') {
              this.message.info('当前已是最新版本');
            }
          });
        }

        this.updateService.checkForUpdates(true);

        break;
      case 'browser-open':
        this.electronService.openUrl(item.data.url);

        break;
      case 'app-exit':
        await this.close();

        break;
      case 'example-open':
        if (this.isLoaded()) {
          this.electronService.openNewInStance('/main/playground');
        } else {
          this.router.navigate(['/main/playground']);
        }

        break;
      case 'board-select':
        this.openBoardSelectorDialog();

        break;
      case 'feedback':
        this.uiService.openFeedback();

        break;
      default:
        console.log('未处理的操作:', item.action);

        break;
    }
  }

  private async exportWorkspaceImage(): Promise<void> {
    if (this.workspaceImageExporting) {
      return;
    }

    this.workspaceImageExporting = true;

    try {
      const workspaceSvg = await this.blocklyService.createWorkspaceImageExportSvg();

      if (!workspaceSvg) {
        this.message.warning(this.translate.instant('MENU.IMAGE_EXPORT_EMPTY'));

        return;
      }

      const filePath = await window['ipcRenderer'].invoke('select-folder-saveAs', {
        suggestedName: this.getWorkspaceSvgExportFilename(),
        title: this.translate.instant('MENU.IMAGE_EXPORT'),
        filters: [
          { name: 'SVG 文件', extensions: ['svg'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });

      if (!filePath) {
        return;
      }

      window['fs'].writeFileSync(this.ensureSvgFileExtension(filePath), workspaceSvg);
      this.message.success(this.translate.instant('MENU.IMAGE_EXPORT_SUCCESS'));
    } catch (error) {
      console.error('Export Blockly workspace image failed:', error);
      this.message.error(this.translate.instant('MENU.IMAGE_EXPORT_FAILED'));
    } finally {
      this.workspaceImageExporting = false;
    }
  }

  private getWorkspaceSvgExportFilename(): string {
    const projectName = String(this.projectData.name || 'blockly-workspace')
      .replace(/[\\/:*?"<>|]/g, '_')
      .trim();

    return `${projectName || 'blockly-workspace'}.svg`;
  }

  private ensureSvgFileExtension(filePath: string): string {
    if (/\.svg$/i.test(filePath)) {
      return filePath;
    }

    return `${filePath}.svg`;
  }

  private async runToolbarUpload(item: IMenuItem, source: 'manual' | 'ai' | 'system'): Promise<unknown> {
    const projectPath = this.projectService.currentProjectPath;
    const projectCurrent = this.projectService.captureCurrentProjectGuard();
    const settings = this.configService.getCompileSettingsKey();
    const board = this.projectService.currentPackageData?.board;
    const portInfo = this.serialService.currentPortInfo;
    item.state = 'doing';
    try {
      const result = await (source === 'manual' ? this.uploaderService.uploadManual() : this.uploaderService.upload());
      item.state = result.state || 'done';
      return result;
    } catch (error) {
      item.state = this.resolveActionErrorState(error, ['result']);
      const conflict = readSerialUploadConflict(error);
      if (source === 'manual' && conflict && projectPath && projectCurrent()) {
        const { port, owner } = conflict.serialPortConflict;
        const target = { port, ...(owner ? { ownerName: owner.name, ownerPid: owner.pid } : {}) };
        const current = () => projectCurrent() && this.serialService.currentPort === port
          && this.configService.getCompileSettingsKey() === settings
          && this.projectService.currentPackageData?.board === board;
        this.operationFailures.report({
          operation: 'firmware.upload',
          title: this.translate.instant('BLOCKLY_EDITOR.UPLOAD.FAILED_TITLE'),
          projectPath, target, stage: 'serial-port-open', error: conflict, exposeRetry: true,
          retry: async () => {
            const liveDevice = (await this.serialService.getSerialPorts()).find(entry => entry.name === port);
            if (!current() || item.state === 'doing' || !liveDevice
              || liveDevice.serialNumber !== portInfo?.serialNumber
              || liveDevice.vendorId !== portInfo?.vendorId || liveDevice.productId !== portInfo?.productId
              || liveDevice.pnpId !== portInfo?.pnpId) {
              throw new Error(this.translate.instant('BLOCKLY_EDITOR.UPLOAD.SERIAL_RETRY_TARGET_CHANGED'));
            }
            return this.runToolbarUpload(item, 'manual');
          },
        });
      }
      throw error;
    }
  }

  private stopLinuxBoardProject(button: IMenuItem): void {
    if (button.state === 'doing' || button.state === 'stopping') return;

    button.state = 'stopping';

    this.uploaderService.stopPythonProject().then(() => {
      button.state = this.connectorState.running ? 'running' : 'default';
    }).catch(err => {
      button.state = this.connectorState.running
        ? 'running'
        : this.resolveActionErrorState(err, ['result']);
    });
  }

  private resolveActionErrorState(err: any, nestedKeys: string[] = []): RunState['state'] {
    const directState = err?.state;

    if (this.isFailureRunState(directState)) {
      return directState;
    }

    for (const key of nestedKeys) {
      const nestedState = err?.[key]?.state;

      if (this.isFailureRunState(nestedState)) {
        return nestedState;
      }
    }

    return 'error';
  }

  private isFailureRunState(state: any): state is Extract<RunState['state'], 'error' | 'warn'> {
    return state === 'error' || state === 'warn';
  }

  minimize() {
    window['iWindow'].minimize();
  }

  async maximize() {
    try {
      const result = await window['iWindow'].toggleMaximize();

      if (this.destroyed) return;
      if (result.state) this._isWindowFullScreen = result.state.canRestore;
      if (!result.success) console.error('Window state change failed:', result.error);

      this.cd.detectChanges();
    } catch (error) { console.error('Window state change failed:', error); }
  }

  ngOnDestroy() {
    this.destroyed = true;

    this.clearBoardSettingsMessage();

    for (const choice of this.portMenuContent?.choices?.values() ?? []) clearTimeout(choice.timer);

    this.unsubscribeWindowStateChanged?.();
    this.unsavedSubscriptions?.unsubscribe();
    this.autoSave?.dispose();
    clearTimeout(this.unsavedCheckTimer);
    clearInterval(this.coderUnsavedPoll);
    this.clearPartitionInstallNotice();
    document.removeEventListener('pointerdown', this.onProjectTitleOutsidePointerDown, true);
    this.unregisterHeaderMenuAutomation?.();

    this.unregisterHeaderMenuAutomation = null;

    this.appStoreSubscription?.unsubscribe();
    this.boardChangeSubscription?.unsubscribe();
    this.dependencySubscription?.unsubscribe();
    this.connectorStateSubscription?.unsubscribe();

    if (this.bleDevicesSubscription) {
      this.bleDevicesSubscription.unsubscribe();
    }

    if (this.blePortListRefreshTimer) {
      clearTimeout(this.blePortListRefreshTimer);

      this.blePortListRefreshTimer = null;
    }

    if (this.networkOtaScanStreamId) {
      this.networkOtaScanCancelled = true;

      this.cmdService.kill(this.networkOtaScanStreamId);

      this.networkOtaScanStreamId = null;
    }

    if (this.electronService.isElectron) {
      // 取消窗口全屏状态变化监听
      if (this.unsubscribeFullScreenChanged) {
        this.unsubscribeFullScreenChanged();
      }

      // 取消窗口最大化状态变化监听
      if (this.unsubscribeMaximizeChanged) {
        this.unsubscribeMaximizeChanged();
      }

      // 取消 Mac 平台关闭请求监听
      if (this.unsubscribeCloseRequest) {
        this.unsubscribeCloseRequest();
      }
    }
  }

  close(): void {
    // Main owns the handshake, including native close and application-menu quit.
    window['iWindow'].close();
  }

  private async confirmWindowClose(request: { requestId?: string }): Promise<void> {
    if (typeof request?.requestId !== 'string' || !request.requestId) return;

    let allowed = false;

    try {
      if (await this.uiService.closePartitionManagerBeforeQuit()) {
        allowed = await this.checkUnsavedChanges('close', { quitting: true });
      }
    }

    catch (error) { this.message.error(`无法确认保存状态：${error instanceof Error ? error.message : String(error)}`); }
    finally { window['iWindow'].confirmClose(request.requestId, allowed); }
  }

  // 快捷键功能，监听键盘事件,执行对应的操作
  private shortcutMap: Map<string, IMenuItem> = new Map();

  private initShortcutMap(): void {
    this.shortcutMap.clear();

    // 处理 HEADER_MENU 的快捷键
    for (const item of HEADER_MENU) {
      if (item.text) {
        // 将快捷键文本转换成标准格式(如: "ctrl+s")
        const shortcutKey = this.normalizeShortcutKey(item.text);

        if (shortcutKey) {
          this.shortcutMap.set(shortcutKey, item);
        }
      }
    }

    // 处理当前项目对应的 Header 按钮快捷键（编译、上传等）
    for (const item of this.headerBtns) {
      if (item.text) {
        const shortcutKey = this.normalizeShortcutKey(item.text);

        if (shortcutKey) {
          this.shortcutMap.set(shortcutKey, item);
        }
      }
    }

    // console.log('已初始化快捷键映射:', Array.from(this.shortcutMap.keys()));
  }

  // 转换快捷键文本为标准格式（Ctrl/⌘ 统一为 ctrl）
  private normalizeShortcutKey(shortcutText: string): string {
    if (!shortcutText) return '';

    return shortcutText.toLowerCase()
      .replace(/ctrl\/⌘|⌘/g, 'ctrl')  // Mac Command 与 Ctrl 等效
      .split('+')
      .map(part => part.trim())
      .filter(part => part)
      .sort((a, b) => {
        // 保证修饰键的顺序：ctrl 在前，shift 在后，其他按字母顺序
        if (a === 'ctrl') return -1;
        if (b === 'ctrl') return 1;
        if (a === 'shift') return -1;
        if (b === 'shift') return 1;

        return a.localeCompare(b);
      })
      .join('+');
  }

  // 从键盘事件生成标准化的快捷键字符串（Mac Command 与 Ctrl 等效）
  private getShortcutFromEvent(event: KeyboardEvent): string {
    const parts: string[] = [];

    if (event.ctrlKey || event.metaKey) parts.push('ctrl');
    if (event.shiftKey) parts.push('shift');
    if (event.altKey) parts.push('alt');

    // 添加主键，忽略修饰键本身
    const key = event.key.toLowerCase();

    if (!['control', 'shift', 'alt', 'meta'].includes(key)) {
      parts.push(key);
    }

    return parts.join('+');
  }

  /* 监听快捷键
  */
  listenShortcutKeys() {
    this.initShortcutMap();

    window.addEventListener('keydown', (event: KeyboardEvent) => {
      // 处理窗口缩放快捷键（Mac 上 Command 与 Ctrl 等效）
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
        if (event.key === '-' || event.key === '_') {
          event.preventDefault();
          this.zoomOut();

          return;
        }

        if (event.key === '=' || event.key === '+') {
          event.preventDefault();
          this.zoomIn();

          return;
        }

        if (event.key === '0') {
          event.preventDefault();
          this.resetZoom();

          return;
        }
      }

      // 处理功能键 F1-F12
      const isFunctionKey = /^f([1-9]|1[0-2])$/i.test(event.key);

      // 处理包含修饰键的组合键或功能键（含 Mac Command）
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || isFunctionKey) {
        const shortcutKey = this.getShortcutFromEvent(event);
        const menuItem = this.shortcutMap.get(shortcutKey);

        if (menuItem && this.showInRouter(menuItem)) {
          event.preventDefault(); // 阻止默认行为
          console.log('快捷键触发:', menuItem.name, shortcutKey);

          // 执行对应的操作
          if (menuItem.action) {
            this.process(menuItem, event, event.isTrusted ? 'manual' : 'system');
          }
        }
      }
    });
  }

  // 窗口缩放功能
  private currentZoomLevel = 0; // 0表示100%缩放

  zoomIn() {
    this.currentZoomLevel = Math.min(this.currentZoomLevel + 0.5, 3);

    this.setZoomLevel(this.currentZoomLevel);
  }

  zoomOut() {
    this.currentZoomLevel = Math.max(this.currentZoomLevel - 0.5, -3);

    this.setZoomLevel(this.currentZoomLevel);
  }

  resetZoom() {
    this.currentZoomLevel = 0;

    this.setZoomLevel(this.currentZoomLevel);
  }

  private setZoomLevel(level: number) {
    if (this.electronService.isElectron) {
      // 使用preload中暴露的webFrame API设置缩放级别
      window['webFrame'].setZoomLevel(level);
    } else {
      // 在浏览器中使用CSS transform作为备选方案
      const zoomFactor = Math.pow(1.2, level);
      document.body.style.transform = `scale(${zoomFactor})`;
      document.body.style.transformOrigin = 'top left';

      if (zoomFactor !== 1) {
        document.body.style.width = `${100 / zoomFactor}%`;
        document.body.style.height = `${100 / zoomFactor}%`;
      } else {
        document.body.style.width = '';
        document.body.style.height = '';
      }
    }
  }

  async checkUnsavedChanges(action: 'close' | 'open' | 'new', { quitting = false }: { quitting?: boolean } = {}): Promise<boolean> {
    const path = this.projectService.currentProjectPath;

    // Coder activation retains each iframe, including its unsaved editor buffers.
    if (action !== 'close' && this.projectService.getProjectMode(this.projectService.currentProjectPath) === 'coder') return true;
    if (this.projectSavingFromUi || this.projectSavingAs || this.projectConflictResolving) return false;

    const unchanged = this.projectService.captureCurrentProjectGuard(false);
    let checkError: string | undefined;
    let runtimeRecovery = this.projectService.hasBlocklyRuntimeRecovery?.(path) === true;

    if (runtimeRecovery) {
      try { if (!await this.restoreBlocklyRuntimeFromUi(path, unchanged)) return false; }
      catch (error) { this.message.error(error instanceof Error ? error.message : String(error)); return false; }

      runtimeRecovery = false;
    }

    // 检查项目是否有未保存的更改
    try {
      if (!runtimeRecovery && !await this.projectService.hasUnsavedChanges()) return unchanged();
    } catch (error) {
      if (isProjectSaveConflict(error) && this.projectService.getProjectMode(path) === 'blockly') {
        return (await this.resolveSaveConflictFromUi(path, error)) === true && unchanged();
      }

      checkError = (error instanceof Error ? error.message : String(error)) || '编辑器未返回有效保存状态。';
      runtimeRecovery = this.projectService.hasBlocklyRuntimeRecovery?.(path) === true;

      if (runtimeRecovery) {
        try {
          if (!await this.restoreBlocklyRuntimeFromUi(path, unchanged)) return false;
          if (!await this.projectService.hasUnsavedChanges()) return unchanged();

          checkError = undefined;
        } catch (recoveryError) {
          this.message.error(recoveryError instanceof Error ? recoveryError.message : String(recoveryError));

          return false;
        }

        runtimeRecovery = false;
      }

      if (action !== 'close' && !runtimeRecovery && checkError) {
        this.message.error(`无法确认保存状态：${checkError}`);

        return false;
      }
    }

    // 如果弹窗已经打开，直接返回 false，避免重复弹出
    if (this.unsaveDialogOpen || !unchanged()) {
      return false;
    }

    // Electron IPC callbacks and their async replies can arrive outside Angular.
    // Attach the modal and its animation/close listeners in the UI zone.
    return this.ngZone.run(() => new Promise<boolean>((resolve) => {
      // 标记弹窗已打开
      this.unsaveDialogOpen = true;

      const modalRef = this.modal.create({
        nzTitle: null,
        nzFooter: null,
        nzClosable: false,
        nzBodyStyle: {
          padding: '0',
        },
        nzWidth: '350px',
        nzContent: UnsaveDialogComponent,
        nzData: checkError ? {
          title: '无法确认保存状态',
          text: '无法确认项目是否有未保存的更改。跳过保存将关闭项目，并丢弃尚未保存的更改。',
          detail: checkError,
          buttons: [
            { text: 'UNSAVE_DIALOG.CANCEL', type: 'default', action: 'cancel' },
            { text: 'UNSAVE_DIALOG.SKIP_SAVE', type: 'primary', danger: true, action: 'continue' },
          ],
        } : { action },
        // nzDraggable: true,
      });

      modalRef.afterClose.subscribe(async result => {
        // 弹窗关闭后重置标志位
        this.unsaveDialogOpen = false;

        if (!result || !unchanged()) {
          // 用户直接关闭对话框，视为取消操作
          resolve(false);

          return;
        }

        switch (result.result) {
          case 'save':
            if (checkError) { resolve(false); return; }

            // 保存项目并继续
            try {
              if (this.projectService.getProjectMode(this.projectService.currentProjectPath) === 'coder') await this.coderPersistence.saveAllOpenProjects();
              else {
                resolve(await this.saveProjectFromUi(path) && unchanged());

                return;
              }

              resolve(unchanged());
            } catch (error) {
              this.message.error(error instanceof Error ? error.message : String(error));
              resolve(false);
            }

            break;
          case 'continue':
            // The picker, project lock or child-window close can still cancel
            // navigation. Only the lifecycle owner may discard dependencies,
            // after the departing Blockly editor has been disposed.
            if (!quitting) { resolve(unchanged()); return; }

            try {
              await this.projectService.acknowledgeBlocklyRecoveryDiscard?.(path);

              if (!unchanged()) { resolve(false); return; }
            } catch (error) {
              this.message.error(error instanceof Error ? error.message : String(error));
              resolve(false);

              return;
            }

            try {
              await this.projectService.discardLibraryChangesBeforeQuit();
              resolve(unchanged());
            } catch (error) {
              // The user explicitly chose to discard. A damaged project must
              // not veto application shutdown by failing dependency recovery.
              console.warn('退出时未能恢复全部库依赖：', error);
              resolve(unchanged());
            }

            break;
          case 'cancel':
          default:
            // 取消操作
            resolve(false);

            break;
        }
      });
    }));
  }

  showInRouter(menuItem: IMenuItem) {
    if (!menuItem.router) {
      return true;
    } else {
      for (const router of menuItem.router) {
        if (this.router.url.indexOf(router) > -1) {
          return true;
        }
      }
    }
  }

  showApp(app: AppItem) {
    return this.appStoreService.isAppVisible(app, {
      routeUrl: this.router.url,
      boardCore: this.projectService.currentBoardConfig?.core,
      isDevMode: this.isDevMode
    });
  }

  private refreshHeaderApps(): void {
    this.headerApps = this.appStoreService.getAppsForZone('header');
  }

  private showInCore(app: AppItem) {
    if (!app.core || app.core.length === 0) {
      return true;
    }

    const currentCore = this.getCurrentBoardCore();

    return app.core.some(core => this.matchesAppCore(core, currentCore));
  }

  private getCurrentBoardCore() {
    return String(this.projectService.currentBoardConfig?.core || '').toLowerCase();
  }

  private matchesAppCore(appCore: string, currentCore: string) {
    const normalizedAppCore = appCore.toLowerCase();

    return currentCore === normalizedAppCore || currentCore.split(':').includes(normalizedAppCore);
  }

  // 判断路由是否为 ['/main/blockly-editor', '/main/code-editor', '/main/code-editor-pro']中的一个，如果是返回true
  isLoaded() {
    for (const router of ['/main/blockly-editor', '/main/code-editor', '/main/code-editor-pro']) {
      if (this.router.url.indexOf(router) > -1) {
        return true;
      }
    }
  }

  private async startBleScan() {
    if (!(await this.getOtaCapabilities()).ble) {
      if (this.showPortList) {
        this.getDevicePortList(true);
      }

      return;
    }

    //console.log('[BLE:header] start scan clicked');
    this.getDevicePortList(true);

    this.uploaderBleService.beginScan().then((device: BleOtaDeviceItem) => {
      //console.log('[BLE:header] scan selected device', device);
      this.selectBleDevice(device);

      if (this.showPortList) {
        this.getDevicePortList(true);
      }
    }).catch(error => {
      const message = error?.message || String(error || '');

      console.warn('[BLE:header] scan failed', error);

      if (message && !/cancel|cancelled|no device selected|user cancelled/i.test(message)) {
        this.message.warning(message);
      }

      if (this.showPortList) {
        this.getDevicePortList(true);
      }
    });
  }

  private scheduleBlePortListRefresh() {
    if (!this.showPortList || this.blePortListRefreshTimer) return;

    this.blePortListRefreshTimer = setTimeout(() => {
      this.blePortListRefreshTimer = null;

      if (this.showPortList) {
        //console.log('[BLE:header] refresh port list after BLE state change');
        this.getDevicePortList(true);
      }
    }, 100);
  }

  private selectBleDevice(device: BleOtaDeviceItem) {
    this.serialService.currentPort = device.id;

    this.serialService.currentPortInfo = {
      name: device.id,
      text: device.name,
      type: 'ble',
      icon: 'fa-brands fa-bluetooth-b',
      extra: { deviceId: device.id },
    };

    this.closePortList();
  }

  private async startNetworkOtaMdnsSearch() {
    if (this.networkOtaScanInProgress) return;

    if (!(await this.getOtaCapabilities()).network) {
      return;
    }

    this.networkOtaScanInProgress = true;
    this.networkOtaScanCancelled = false;
    this.networkOtaDiscoveredTargets = [];

    if (this.showPortList) {
      this.getDevicePortList(true);
    }

    const searchScriptPath = window['path'].join(window['path'].getAilyChildPath(), 'scripts', 'network-ota-mdns-search.js');
    const searchCmd = `node "${searchScriptPath}" --timeout 4000`;
    let outputText = '';
    let errorText = '';
    let exitCode = 0;

    try {
      await new Promise<void>((resolve, reject) => {
        this.cmdService.run(searchCmd, null, false, true).subscribe({
          next: (output: CmdOutput) => {
            this.networkOtaScanStreamId = output.streamId;

            if (output.data) {
              outputText += output.data;
            }

            if (output.type === 'error') {
              errorText = output.error || this.translate.instant('NETWORK_OTA.SEARCH_FAILED');
              exitCode = 1;

              return;
            }

            if (isCmdTerminalOutput(output)) {
              exitCode = output.code ?? (output.signal ? 1 : 0);

              if (exitCode !== 0 && !errorText) {
                errorText = output.stderr || output.stdout || this.translate.instant('NETWORK_OTA.SEARCH_FAILED');
              }
            }
          },
          error: reject,
          complete: () => resolve(),
        });
      });

      if (this.networkOtaScanCancelled) {
        return;
      }

      if (exitCode !== 0) {
        throw new Error(errorText || this.translate.instant('NETWORK_OTA.SEARCH_FAILED'));
      }

      const discoveredTargets = this.parseNetworkOtaMdnsResult(outputText);

      this.networkOtaDiscoveredTargets = discoveredTargets;

      if (discoveredTargets.length > 0) {
        this.message.success(this.translate.instant('NETWORK_OTA.SEARCH_DONE', { count: discoveredTargets.length }));
      } else {
        this.message.warning(this.translate.instant('NETWORK_OTA.SEARCH_EMPTY'));
      }
    } catch (error) {
      if (!this.networkOtaScanCancelled) {
        this.message.error(error?.message || this.translate.instant('NETWORK_OTA.SEARCH_FAILED'));
      }
    } finally {
      this.networkOtaScanInProgress = false;
      this.networkOtaScanStreamId = null;

      if (this.showPortList) {
        this.getDevicePortList(true);
      }
    }
  }

  private parseNetworkOtaMdnsResult(outputText: string): NetworkOtaTarget[] {
    const resultLine = String(outputText || '')
      .split(/\r\n|\n|\r/)
      .map(line => line.trim())
      .reverse()
      .find(line => line.startsWith('[network-ota-mdns:result]'));

    if (!resultLine) {
      return [];
    }

    const rawJson = resultLine.slice('[network-ota-mdns:result]'.length).trim();
    let targets: any[] = [];

    try {
      targets = JSON.parse(rawJson);
    } catch (error) {
      console.warn('Parse WiFi OTA mDNS result failed:', error);

      return [];
    }

    if (!Array.isArray(targets)) {
      return [];
    }

    return targets
      .map(target => this.normalizeNetworkOtaTarget(target))
      .filter((target: NetworkOtaTarget | null): target is NetworkOtaTarget => !!target);
  }

  private isCustomPartitionSubItem(subItem: IMenuItem): boolean {
    return subItem.key === 'PartitionScheme'
      && String(subItem.data || '').toLowerCase() === 'custom';
  }

  private clearPartitionInstallNotice(): void {
    this.partitionInstallSubscription?.unsubscribe();

    this.partitionInstallSubscription = undefined;

    if (this.partitionInstallMessageId) {
      this.message.remove(this.partitionInstallMessageId);

      this.partitionInstallMessageId = undefined;
    }
  }

  private async openPartitionManager(): Promise<void> {
    const projectPath = this.projectService.currentProjectPath;

    if (!projectPath || this.openingPartitionManager || this.destroyed) return;

    this.openingPartitionManager = true;

    this.closePortList();

    try {
      this.partitionInstallSubscription = this.requiredSubapps.observe('ffs-manager-child').subscribe(state => {
        if (!state.installing || this.partitionInstallMessageId) return;

        this.partitionInstallMessageId = this.message.loading(
          '正在安装 ESP32 分区管理器…',
          { nzDuration: 0 },
        ).messageId;
      });

      await this.requiredSubapps.ensureInstalled('ffs-manager-child');

      // Installation can finish after the user has left the original project/window.
      if (this.destroyed || this.projectService.currentProjectPath !== projectPath) return;

      const opened = await this.mainUiAutomation.openChildApp({ toolId: 'ffs-manager-child', mode: 'embedded' });

      if (opened['ok'] !== true) {
        throw new Error(String(opened['message'] || '子应用入口不可用'));
      }
    } catch (error) {
      if (!this.destroyed && this.projectService.currentProjectPath === projectPath) {
        const detail = error instanceof Error ? error.message : String(error);

        this.message.error(`无法打开 ESP32 分区管理器：${detail}。请再次点击“自定义分区”重试。`, { nzDuration: 6000 });
      }
    } finally {
      this.clearPartitionInstallNotice();

      this.openingPartitionManager = false;
    }
  }

  // 选择子菜单项-修改编译上传配置
  async selectSubItem(subItem: IMenuItem) {
    const content = this.portMenuContent;

    if (!content || this.projectService.isBoardSwitchInProgress || !this.portMenuMatchesContext(content) || subItem.disabled) return;

    const parent = content.boardOptions?.find(row => !row.disabled && row.children?.includes(subItem));

    if (!parent) return;

    const key = parent.key || subItem.key;

    if (!key) return;

    this.clearBoardSettingsResult();

    const choices = content.choices ??= new Map();

    clearTimeout(choices.get(key)?.timer);

    const choice: BoardMenuChoice = { item: subItem };

    choices.set(key, choice);

    if (this.isCustomPartitionSubItem(subItem)) {
      const selected = await this.resolvePortBoardChoice(content, parent, subItem);

      if (choices.get(key) !== choice) return;

      choices.delete(key);

      if (selected && this.boardChoiceIsCurrent(content)) {
        // Opening the manager doesn't persist the radio check made by the view.
        content.optionsSnapshot = undefined;

        await this.openPartitionManager();
      }

      return;
    }

    choice.timer = setTimeout(() => {
      const queue = this.boardChoiceQueue ??= new SerialOperationQueue();

      void queue.run(async () => {
        let stage = 'selection-validation';
        let selected: IMenuItem;
        try {
          if (choices.get(key) !== choice) return;
          selected = await this.resolvePortBoardChoice(content, parent, subItem);
          if (!selected || choices.get(key) !== choice || !this.boardChoiceIsCurrent(content)) return;

          this.applyingBoardChoice = content;
          stage = 'configuration-publication';
          await this.applyPortBoardChoice(content, selected, effect => { stage = effect; });
        } catch (error) {
          if (this.boardChoiceIsCurrent(content)) {
            this.clearBoardSettingsResult();
            const value = (selected ?? subItem).data;
            const target: Record<string, string | number | boolean> = { configKey: key };
            if (content.boardModule) target['boardName'] = content.boardModule;
            if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') target['configValue'] = value;
            this.operationFailures?.report({
              operation: 'board-config', title: this.translate.instant('PROJECT.BOARD_SETTINGS_APPLY_FAILED'),
              error, projectPath: content.project, target, stage,
            });
          }
        } finally {
          if (choices.get(key) === choice) choices.delete(key);

          if (this.applyingBoardChoice === content) {
            // Re-read dependent options before dispatching the next choice, even
            // after a failure. Pending choices retain their optimistic check.
            const refresh = !this.destroyed && content === this.portMenuContent && this.portMenuMatchesContext(content);

            this.applyingBoardChoice = undefined;

            if (refresh) {
              content.optionsSnapshot = undefined;
              content.awaitingSavedOptions = true;

              await this.refreshPortBoardOptions(content);
            }
          }
        }
      });
    }, 500);
  }

  private boardChoiceIsCurrent(content: PortMenuContent): boolean {
    return !this.destroyed && !this.projectService.isBoardSwitchInProgress
      && this.portMenuContent === content && this.portMenuMatchesContext(content);
  }

  private async resolvePortBoardChoice(content: PortMenuContent, parent: IMenuItem, subItem: IMenuItem): Promise<IMenuItem | undefined> {
    if (!this.boardChoiceIsCurrent(content)) return;

    if (content.optionsSnapshot && !this.projectService.isBoardConfigMenuSnapshotCurrent(content.optionsSnapshot)) {
      this.discardBoardMenuSnapshot(content);
      content.publish?.();

      if (!content.optionsRequest) void this.refreshPortBoardOptions(content);
    }

    // A displayed snapshot is usable immediately, but an in-flight lookup may
    // forbid this particular choice. Use the latest row and its current effects.
    while (this.boardChoiceIsCurrent(content) && content.optionsRequest) await content.optionsRequest;

    if (!this.boardChoiceIsCurrent(content)) return;

    const row = content.boardOptions?.find(item => !item.disabled && (item === parent || !!parent.key && item.key === parent.key));

    return row?.children?.find(child => !child.disabled && child.key === subItem.key && child.data === subItem.data);
  }

  private clearBoardSettingsMessage(): void {
    this.clearBoardSettingsProgress();
    this.clearBoardSettingsResult();
  }

  private clearBoardSettingsResult(): void {
    if (this.boardSettingsResultId) this.message.remove(this.boardSettingsResultId);

    this.boardSettingsResultId = undefined;
  }

  private clearBoardSettingsProgress(): void {
    if (this.boardSettingsProgressId) this.message.remove(this.boardSettingsProgressId);

    this.boardSettingsProgressId = undefined;
  }

  private async applyPortBoardChoice(content: PortMenuContent, selected: IMenuItem, setStage: (stage: string) => void): Promise<void> {
    const projectPath = content.project;
    const coder = this.projectService.isAilyCodeProject(projectPath);

    this.clearBoardSettingsResult();

    const progress = this.message.loading(
      this.translate.instant('PROJECT.APPLYING_BOARD_SETTINGS'), { nzDuration: 0 },
    );

    this.boardSettingsProgressId = progress.messageId;
    let changed = false;

    try {
      changed = coder ? await this.coderBoardConfig.select(projectPath, selected)
        : (await this.projectService.applyBoardConfiguration(selected)).changed;
    } finally {
      if (this.boardSettingsProgressId === progress.messageId) {
        this.clearBoardSettingsProgress();

        if (changed && this.boardChoiceIsCurrent(content)) {
          this.boardSettingsResultId = this.message.success(
            this.translate.instant('PROJECT.BOARD_SETTINGS_APPLIED'), { nzDuration: 4000, nzAnimate: false },
          ).messageId;
        }
      }
    }

    if (!this.boardChoiceIsCurrent(content) || !shouldRunBoardConfigSelectionEffects(changed, selected)) return;

    if (selected.extra?.selectAction === 'flash-softdevice') {
      if (!this.serialService.currentPort) {
        const messageKey = selected.extra?.selectPortMessage;

        this.message.warning(messageKey ? this.translate.instant(messageKey) : 'Please select a port first');

        return;
      }
      setStage('flash-softdevice');
      await this.uploaderService.flashSoftdevice(selected.data, this.serialService.currentPort);

      if (!this.boardChoiceIsCurrent(content)) return;
      setStage('preprocess');
      if (coder && changed) await this.coderRuntime.build(projectPath, { preprocessOnly: true });
    }
    setStage('preprocess');
    if (changed && !coder) this.builderService.triggerPreprocess('config-changed');
  }

  showUser = false;

  closeUser() {
    this.showUser = false;
  }

  portListPosition = { x: 40, y: 40 };

  calculatePortListPosition(event: MouseEvent) {
    const target = event.target as HTMLElement;
    const rect = target.getBoundingClientRect();

    // 计算端口列表的位置，使其显示在点击元素的下方
    this.portListPosition = {
      x: rect.left + 2,
      y: 40
    };

    // 确保端口列表不会超出窗口边界
    const windowWidth = window.innerWidth;
    const windowHeight = window.innerHeight;
    const portListWidth = 300; // 端口列表的宽度
    const portListHeight = 400; // 端口列表的高度

    if (this.portListPosition.x + portListWidth > windowWidth) {
      this.portListPosition.x = windowWidth - portListWidth - 3;
    }

    if (this.portListPosition.y + portListHeight > windowHeight) {
      this.portListPosition.y = windowHeight - portListHeight - 3;
    }
  }

  async openBoardSelectorDialog() {
    await this.uiService.openBoardSelector();
  }

  openConnectorSettingDialog(settings?: Partial<LinuxBoardSshSettings>): void {
    if (!this.supportsLinuxBoardConnector('ssh')) return;

    this.closePortList();

    this.modal.create({
      nzTitle: null,
      nzFooter: null,
      nzClosable: false,
      nzMaskClosable: false,
      nzBodyStyle: { padding: '0' },
      nzWidth: '440px',
      nzContent: ConnectorSettingDialogComponent,
      nzData: settings ? { settings } : null,
    });
  }

  headerButtonLabel(button: IMenuItem): string {
    if (button.action === 'play' && this.connectorState.running) {
      return this.translate.instant('MENU.STOP');
    }

    // Python/Linux 的构建产物是源码，因此将 Arduino 的“编译”按钮文案改为“生成”。
    if (this.isLinuxBoardProject && button.action === 'compile') {
      return '生成';
    }

    return this.translate.instant(button.name || '');
  }

  appStoreBtn = {
    name: 'MENU.APP_STORE',
    action: 'tool-open',
    data: { type: 'tool', data: "app-store" },
    icon: 'fa-light fa-grid-2-plus',
  }
}

export interface RunState {
  state: 'default' | 'doing' | 'done' | 'error' | 'warn' | 'running' | 'stopping';
  text: string;
}
