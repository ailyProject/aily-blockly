import { ChangeDetectorRef, Component, OnDestroy, TemplateRef, ViewChild } from '@angular/core';
import { firstValueFrom, lastValueFrom, reduce, Subject, Subscription, takeUntil } from 'rxjs';
import { SubWindowComponent } from '../../components/sub-window/sub-window.component';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzInputModule } from 'ng-zorro-antd/input';
import { FormsModule } from '@angular/forms';
import { CommonModule } from '@angular/common';
import { BidiModule } from '@angular/cdk/bidi';
import { OperationFailureNoticeService, UiService } from '@core/app-shell/public-api';
import { NotificationComponent } from '../../components/notification/notification.component';
import { NzRadioModule } from 'ng-zorro-antd/radio';
import {
  SettingsService,
  TranslationService,
  ConfigService,
  ThemeService,
  ThemeMode,
} from '@core/preferences/public-api';
import { SimplebarAngularComponent, SimplebarAngularModule } from 'simplebar-angular';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { NzSwitchModule } from 'ng-zorro-antd/switch';
import { NzSelectModule } from 'ng-zorro-antd/select';
import { AuthService, switchServiceRegionAndRequestLogin } from '@core/auth/public-api';
import { NzModalRef, NzModalService } from 'ng-zorro-antd/modal';
import { NzProgressModule } from 'ng-zorro-antd/progress';
import { BaseDialogComponent, DialogButton } from '../../components/base-dialog/base-dialog.component';
import { UnsaveDialogComponent } from '../../main-window/components/unsave-dialog/unsave-dialog.component';
import { NzMessageService } from 'ng-zorro-antd/message';
import { isCmdTerminalOutput, CmdService, ElectronService } from '@core/platform/public-api';
import { NzToolTipModule } from "ng-zorro-antd/tooltip";
import { NpmService } from '@domain/dependencies/public-api';
import { AILY_CODER_EDITOR_SUBAPP_ID } from '../../configs/required-subapp.config';
import { isCloudCompilationSupported } from '../../utils/cloud-build-settings.utils';
import { RequiredSubappService, RequiredSubappState, ChildAppSafetyService } from '@integration/subapps/public-api';
import {
  PROJECT_ROOT_PATH_SETTING_CHANGED_ACTION,
  resolveConfiguredProjectRootPath,
} from '@domain/project/public-api';

type CacheClearOption = 'all' | 'unused-7' | 'unused-30';
type DependencyRemovalOption = 'all' | 'unused-30' | 'unused-90';

interface CleanupDialogState {
  kind: 'dependencies' | 'cache';
  phase: 'confirm' | 'running' | 'success' | 'error';
  title: string;
  text: string;
  percent: number;
}

interface CacheStats {
  totalFiles: number;
  totalSizeFormatted: string;
}

interface HostAuthState {
  authenticated: boolean;
  canUseCloudCompilation: boolean;
  openProtectedToolIds: string[];
}

@Component({
  selector: 'app-settings',
  imports: [
    NotificationComponent,
    CommonModule,
    BidiModule,
    FormsModule,
    SubWindowComponent,
    NzButtonModule,
    NzInputModule,
    NzRadioModule,
    SimplebarAngularModule,
    TranslateModule,
    NzSwitchModule,
    NzSelectModule,
    NzToolTipModule,
    NzProgressModule,
    BaseDialogComponent
  ],
  templateUrl: './settings.component.html',
  styleUrl: './settings.component.scss',
})
export class SettingsComponent implements OnDestroy {
  @ViewChild('scrollContainer', { static: false }) scrollContainer: SimplebarAngularComponent;
  @ViewChild('cleanupDialogTemplate', { static: true }) cleanupDialogTemplate: TemplateRef<unknown>;

  activeSection = 'SETTINGS.SECTIONS.BASIC'; // 当前活动的部分
  private scrollElement: HTMLElement | null = null;
  private readonly scrollHandler = () => this.onScroll();
  private scrollTargetSection: string | null = null;
  private scrollEndTimer: ReturnType<typeof setTimeout> | null = null;

  // simplebar 配置选项
  options = {
    autoHide: true,
    scrollbarMinSize: 50
  };

  private readonly sectionItems = [
    {
      name: 'SETTINGS.SECTIONS.BASIC',
      icon: 'fa-light fa-gear'
    },
    {
      name: 'SETTINGS.SECTIONS.THEME',
      icon: 'fa-light fa-gift'
    },
    {
      name: 'SETTINGS.SECTIONS.BLOCKLY',
      icon: 'fa-light fa-puzzle-piece'
    },
    {
      name: 'SETTINGS.SECTIONS.COMPILATION',
      icon: 'fa-light fa-screwdriver-wrench'
    },
    {
      name: 'SETTINGS.SECTIONS.REPOSITORY',
      icon: 'fa-light fa-globe'
    },
    {
      name: 'SETTINGS.SECTIONS.DEPENDENCIES',
      icon: 'fa-light fa-layer-group'
    },
    {
      name: 'SETTINGS.SECTIONS.TOOLS_AND_SUBAPP',
      icon: 'fa-light fa-hammer'
    },
    // {
    //   name: 'SETTINGS.SECTIONS.MCP',
    //   icon: 'fa-light fa-webhook'
    // },
    {
      name: 'SETTINGS.SECTIONS.CACHE',
      icon: 'fa-light fa-broom'
    },
    // {
    //   name: 'SETTINGS.SECTIONS.DEVMODE',
    //   icon: 'fa-light fa-gear-code'
    // },
  ];

  get items() {
    // 独立 Coder 的启动/构建身份决定可用设置，不改写共享 Blockly 配置。
    return this.sectionItems.filter(item =>
      (item.name !== 'SETTINGS.SECTIONS.BLOCKLY' || !this.coderProduct)
      && (item.name !== 'SETTINGS.SECTIONS.COMPILATION' || this.showCloudCompilation));
  }

  // 缓存管理
  cacheStats: CacheStats = { totalFiles: 0, totalSizeFormatted: '0 B' };
  cacheSizeLoading = false;
  cacheClearing: CacheClearOption | null = null;
  dependencyRemoving: DependencyRemovalOption | null = null;
  private cacheStatsRequestId = 0;
  private _clearCacheSubscription: Subscription | null = null;
  cleanupDialog: CleanupDialogState | null = null;
  readonly cleanupPercentFormat = (percent: number): string => `${percent}%`;
  private cleanupModalRef: NzModalRef | null = null;
  private cacheProgressTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private readonly cleanupDestroyed$ = new Subject<void>();

  // 用于跟踪安装/卸载状态
  boardOperations = {};
  ailyBuilderStatus: any = null;
  ailyLinterStatus: any = null;
  ailyConnectorStatus: any = null;
  ailyToolsCheckingUpdates = false;
  applying = false;
  blocklySaveState: 'idle' | 'saving' | 'saved' | 'error' = 'idle';
  private blocklySaveRevision = 0;

  betaHost = false;
  betaChecking = false;
  betaSaving = false;
  private betaRevision = 0;

  get betaEnabled(): boolean {
    return this.configService.betaUpdatesEnabled;
  }

  async saveBetaUpdates(enabled: boolean, fromRollback = false): Promise<boolean> {
    if (this.betaSaving) return false;
    this.betaSaving = true;
    if (!enabled) {
      this.betaRevision++;
      this.betaChecking = false;
    }

    try {
      await this.configService.saveBetaUpdates(enabled);
    } catch {
      if (!this.destroyed) this.message.error(this.translateService.instant('UPDATE_DIALOG.BETA_SAVE_FAILED'));
      return false;
    } finally {
      this.betaSaving = false;
      if (!this.destroyed) this.cdr.markForCheck();
    }

    if (this.destroyed || this.betaEnabled !== enabled) return false;
    if (enabled) void this.checkBetaUpdates();
    else if (!fromRollback) this.offerStableRollback();
    return true;
  }

  async checkBetaUpdates() {
    if (!this.betaEnabled || this.betaChecking || this.betaSaving) return;

    const revision = ++this.betaRevision;
    this.betaChecking = true;
    try {
      const { status, version } = await window['iWindow'].send({
        to: 'main',
        data: { action: 'check-beta-updates' },
        timeout: 30_000,
      });
      if (this.destroyed || revision !== this.betaRevision || !this.betaEnabled || status === 'disabled') return;

      if (status === 'available') {
        this.offerBetaUpdate(version);
        return;
      }

      const messages = {
        login: 'BETA_LOGIN',
        denied: 'BETA_DENIED',
        current: 'BETA_CURRENT',
        busy: 'BETA_BUSY',
        packaged: 'BETA_PACKAGED',
      };
      this.message.info(this.translateService.instant('UPDATE_DIALOG.' + (messages[status] || 'BETA_ERROR'), {
        product: this.configService.productLabel,
      }));
    } catch {
      if (revision === this.betaRevision) this.message.error(this.translateService.instant('UPDATE_DIALOG.BETA_ERROR'));
    } finally {
      if (revision === this.betaRevision) this.betaChecking = false;
      if (!this.destroyed) this.cdr.markForCheck();
    }
  }

  private offerBetaUpdate(version: string) {
    const t = (key: string) => this.translateService.instant('UPDATE_DIALOG.' + key, { version });
    this.modal.confirm({
      nzClassName: 'subapp-service-confirm-modal',
      nzCentered: true,
      nzTitle: t('TITLE_NEW_VERSION'),
      nzContent: t('BETA_CONFIRM'),
      nzOkText: t('UPDATE_NOW'),
      nzCancelText: t('REMIND_LATER'),
      nzMaskClosable: false,
      nzOnOk: async () => {
        const status = await window['iWindow'].send({
          to: 'main',
          data: { action: 'start-beta-update', version },
        });

        if (status === 'started') this.uiService.closeWindow();
        else this.message.error(t(status === 'busy' ? 'BETA_BUSY' : 'BETA_ERROR'));
      },
    });
  }

  offerStableRollback() {
    if (!this.betaHost || this.destroyed || this.betaSaving || this.betaChecking) return;

    const t = (key: string) => this.translateService.instant('UPDATE_DIALOG.' + key, { product: this.configService.productLabel });
    this.modal.confirm({
      nzClassName: 'subapp-service-confirm-modal',
      nzCentered: true,
      nzTitle: t('ROLLBACK_CONFIRM'),
      nzContent: t('ROLLBACK_DESCRIPTION'),
      nzOkText: t('ROLLBACK_NOW'),
      nzCancelText: this.translateService.instant('COMMON.CANCEL'),
      nzMaskClosable: false,
      nzOnOk: async () => {
        // A direct rollback leaves the switch untouched until the user confirms.
        if (this.betaEnabled && !await this.saveBetaUpdates(false, true)) return false;

        const status = await window['iWindow'].send({
          to: 'main',
          data: { action: 'rollback-to-stable' },
          timeout: 30_000,
        });
        if (status === 'started') {
          this.uiService.closeWindow();
          return;
        }

        this.message.error(t(status === 'busy' ? 'BETA_BUSY' : 'ROLLBACK_ERROR'));
        return false;
      },
    });
  }

  async saveBlocklyPreference(key: 'renderer' | 'autoSave' | 'minimap' | 'sounds', value: string | boolean) {
    const revision = ++this.blocklySaveRevision;
    this.blocklySaveState = 'saving';
    try {
      await this.configService.saveBlocklyPreference(key, value);
      if (revision === this.blocklySaveRevision) this.blocklySaveState = 'saved';
    } catch (error) {
      console.error('Failed to save Blockly preference', error);
      if (revision === this.blocklySaveRevision) this.blocklySaveState = 'error';
    } finally { if (!this.destroyed) this.cdr.markForCheck(); }
  }
  regionSwitching = false;
  private ailyBuilderStatusTimer: ReturnType<typeof setTimeout> | null = null;
  private ailyLinterStatusTimer: ReturnType<typeof setTimeout> | null = null;
  private ailyConnectorStatusTimer: ReturnType<typeof setTimeout> | null = null;
  private settingsReadyObserver: MutationObserver | null = null;

  // 搜索关键字
  boardSearchKeyword: string = '';

  get boardList() {
    return this.settingsService.boardList.concat(
      this.settingsService.toolList,
      this.settingsService.sdkList,
      this.settingsService.compilerList
    );;
  }

  // 过滤后的开发板列表
  get filteredBoardList() {
    if (!this.boardSearchKeyword || this.boardSearchKeyword.trim() === '') {
      return this.boardList;
    }
    const keyword = this.boardSearchKeyword.toLowerCase().trim();
    return this.boardList.filter(board =>
      board.name.toLowerCase().includes(keyword) ||
      (board.version && board.version.toLowerCase().includes(keyword))
    );
  }

  get npmRegistryList() {
    return this.configService.getRegionList();
  }

  get apiServerList() {
    return this.configService.getRegionList();
  }

  get resourceSourceList() {
    return this.configService.getResourceSourceList();
  }

  // 区域对应的国旗映射
  regionFlags: { [key: string]: string } = {
    'cn': '🇨🇳',
    'eu': '🇪🇺',
    'us': '🇺🇸',
    'jp': '🇯🇵',
    'kr': '🇰🇷',
    'localhost': ''
  };

  // 获取区域列表（仅启用的区域）
  get regionList() {
    return this.configService.getEnabledRegionList();
  }

  getRegionLabel(region: { key: string; name: string }): string {
    const translationKey = `SETTINGS.FIELDS.REGION_${region.key.toUpperCase()}`;
    const translated = this.translateService.instant(translationKey);
    return translated !== translationKey ? translated : region.name;
  }

  // 获取区域对应的国旗
  getRegionFlag(key: string): string {
    return this.regionFlags[key] || '🌐';
  }

  // 当前选择的区域
  get selectedRegion() {
    return this.configData.region || 'cn';
  }

  set selectedRegion(value: string) {
    this.configData.region = value;
  }

  get selectedResourceSource() {
    return this.configData.resource_source || 'auto';
  }

  set selectedResourceSource(value: string) {
    this.configData.resource_source = value;
  }

  getResourceSourceLabel(source: { key: string; name?: string; url: string }): string {
    if (source.name) {
      return source.name;
    }

    const translationKey = `SETTINGS.FIELDS.RESOURCE_SOURCE_${String(source.key || '').toUpperCase()}`;
    const translated = this.translateService.instant(translationKey);
    return translated !== translationKey ? translated : source.url;
  }

  // 切换区域
  async onRegionChange(regionKey: string) {
    if (regionKey === this.selectedRegion || this.regionSwitching) {
      return;
    }

    this.regionSwitching = true;
    try {
      const hostAuthState = await this.getHostAuthState();
      if (!hostAuthState.authenticated && hostAuthState.openProtectedToolIds.length === 0) {
        await this.applyRegionChange(regionKey);
        this.regionSwitching = false;
        return;
      }

      const confirmed = await this.childAppSafety.confirmInterruption(
        'region-switch',
        hostAuthState.openProtectedToolIds,
        async confirmation => {
          const modalRef = this.modal.create({
            nzContent: UnsaveDialogComponent,
            nzTitle: null,
            nzFooter: null,
            nzClosable: false,
            nzMaskClosable: false,
            nzCentered: true,
            nzWidth: 440,
            nzBodyStyle: { padding: '0' },
            nzData: {
              title: confirmation.title,
              text: confirmation.text,
              buttons: [
                { text: confirmation.cancelText, action: 'cancel' },
                { text: confirmation.confirmText, action: 'confirm', type: 'primary', danger: confirmation.danger },
              ],
            },
          });
          const result = await firstValueFrom(modalRef.afterClose);
          return result?.result === 'confirm';
        },
      );
      if (!confirmed) {
        this.regionSwitching = false;
        return;
      }
      await this.applyConfirmedRegionChange(regionKey);
      this.regionSwitching = false;
    } catch (error) {
      this.regionSwitching = false;
      console.error('读取主窗口登录状态失败:', error);
    }
  }

  private async getHostAuthState(): Promise<HostAuthState> {
    const sendToMain = window['iWindow']?.send;
    if (typeof sendToMain === 'function') {
      const response = await sendToMain({
        to: 'main',
        data: { action: 'get-auth-state' },
        timeout: 15000,
      });
      if (response === 'timeout' || response?.success !== true) {
        throw new Error('Unable to read main-window authentication state');
      }
      const rawOpenProtectedToolIds: unknown = response.openProtectedToolIds;
      const openProtectedToolIds: string[] = Array.isArray(rawOpenProtectedToolIds)
        ? rawOpenProtectedToolIds.filter((toolId: unknown): toolId is string => typeof toolId === 'string')
        : [];
      return {
        authenticated: response.authenticated === true,
        canUseCloudCompilation: response.canUseCloudCompilation === true,
        openProtectedToolIds: [...new Set(openProtectedToolIds)],
      };
    }

    if (this.authService.getAuthInitializationState() === 'idle') {
      await this.authService.initializeAuth();
    }
    return {
      authenticated: this.authService.isAuthenticated,
      canUseCloudCompilation: this.authService.canUseCloudCompilation,
      openProtectedToolIds: this.uiService.getOpenAuthRequiredToolIds(),
    };
  }

  private async applyConfirmedRegionChange(regionKey: string): Promise<void> {
    const sendToMain = window['iWindow']?.send;
    if (typeof sendToMain === 'function') {
      const response = await sendToMain({
        to: 'main',
        data: { action: 'switch-service-region', regionKey },
        timeout: 30000,
      });
      if (response === 'timeout' || response?.success !== true) {
        throw new Error(response?.error || 'Main-window service region switch failed');
      }
      await this.applyRegionChange(regionKey, false);
      this.uiService.closeWindow();
      return;
    }

    await switchServiceRegionAndRequestLogin(regionKey, {
      closeProtectedTools: () => this.uiService.closeAuthRequiredTools(),
      clearLocalAuthSession: () => this.authService.clearLocalAuthSession(),
      stopProtectedRuntime: () => this.uiService.stopDefaultAilyChatRuntime(),
      setRegion: (nextRegionKey) => this.configService.setRegion(nextRegionKey),
      requestLogin: (reason) => this.authService.requestLogin(reason),
    });
    await this.updateBoardList();
  }

  private async applyRegionChange(regionKey: string, updateMainWindow = true): Promise<void> {
    const sendToMain = window['iWindow']?.send;
    if (updateMainWindow && typeof sendToMain === 'function') {
      const response = await sendToMain({
        to: 'main',
        data: { action: 'set-service-region', regionKey },
        timeout: 15000,
      });
      if (response === 'timeout' || response?.success !== true) {
        throw new Error(response?.error || 'Main-window service region update failed');
      }
    }

    this.selectedRegion = regionKey;
    await this.configService.setRegion(regionKey);
    await this.updateBoardList();
  }

  get langList() {
    return this.translationService.languageList;
  }

  get currentLang() {
    return this.translationService.getSelectedLanguage();
  }

  get settingsDirection(): 'ltr' | 'rtl' {
    return this.currentLang === 'ar' ? 'rtl' : 'ltr';
  }

  languageChanging = false;

  get configData() {
    return this.configService.data;
  }

  // 开启前完成健康检测，保存期间锁定开关；请求代号阻止关闭窗口后的迟到响应修改配置。
  cloudConnectionChecking = false;
  cloudConnectionSaving = false;
  cloudConnectionStatus = '';
  private cloudConnectionRequestId = 0;
  private hostCloudCompilationAllowed: boolean | null = null;
  private cloudAccessRequestId = 0;
  private cloudAuthListenerCleanup?: () => void;

  get showCloudCompilation(): boolean {
    return isCloudCompilationSupported(this.configData?.region, this.configData?.build_flavor);
  }
  get canUseCloudCompilation(): boolean {
    return this.showCloudCompilation
      && (this.hostCloudCompilationAllowed ?? this.configService.canUseCloudCompilation);
  }
  get cloudCompilationEnabled(): boolean {
    return this.canUseCloudCompilation && this.configData?.compile?.backend === 'cloud';
  }

  private async refreshCloudCompilationAccess(): Promise<void> {
    const requestId = ++this.cloudAccessRequestId;
    let allowed = false;
    try {
      allowed = (await this.getHostAuthState()).canUseCloudCompilation;
    } catch { /* 主窗口状态不可用时保持禁用，不沿用旧权益。 */ }
    if (this.destroyed || requestId !== this.cloudAccessRequestId) return;
    this.hostCloudCompilationAllowed = allowed;
    if (!allowed) this.invalidateCloudConnectionCheck();
    this.cdr.markForCheck();
  }

  private invalidateCloudConnectionCheck(): void {
    this.cloudConnectionRequestId++;
    this.cloudConnectionChecking = false;
    this.cloudConnectionStatus = '';
  }

  /** 开启必须检测网关成功后才生效；关闭可直接保存，以便服务故障时恢复本地编译。 */
  async onCloudCompilationChange(enabled: boolean): Promise<void> {
    if (this.destroyed || this.applying || this.cloudConnectionSaving || !this.canUseCloudCompilation) return;
    if (!enabled && !this.cloudCompilationEnabled) {
      this.invalidateCloudConnectionCheck();
      this.configData.compile = { ...(this.configData.compile || {}), backend: 'local' };
      this.cdr.markForCheck();
      return;
    }
    if (enabled && (this.cloudConnectionChecking || this.cloudCompilationEnabled)) return;
    const requestId = ++this.cloudConnectionRequestId;
    const previousCompile = this.configData.compile;
    const previousCloud = this.configData.cloud;
    let startedSaving = false;
    this.cloudConnectionChecking = true;
    this.cloudConnectionStatus = enabled ? this.translateService.instant('SETTINGS.FIELDS.CLOUD_ENABLE_CHECKING') : '';
    try {
      if (enabled) {
        const bridge = window['cloudBuild'];
        if (!bridge?.health) throw Object.assign(new Error('Cloud gateway bridge is unavailable; restart the desktop host.'), { code: 'CLOUD_BRIDGE_UNAVAILABLE' });
        const health = await bridge.health();
        if (this.electronService.isElectron) await this.refreshCloudCompilationAccess();
        if (requestId !== this.cloudConnectionRequestId || this.destroyed || !this.canUseCloudCompilation) return;
        if (health?.healthy !== true) throw new Error('Invalid gateway health response.');
        if (health.settings) {
          this.configData.cloud = { ...(this.configData.cloud || {}), ...health.settings };
        }
      }
      this.configData.compile = { ...(this.configData.compile || {}), backend: enabled ? 'cloud' : 'local' };
      // 开关独立即时保存；一旦开始落盘，关闭窗口也不能留下磁盘与界面不一致的状态。
      startedSaving = true;
      this.cloudConnectionSaving = true;
      await this.configService.saveCompileSettings();
      if (requestId === this.cloudConnectionRequestId && !this.destroyed) {
        this.cloudConnectionStatus = enabled && this.canUseCloudCompilation
          ? this.translateService.instant('SETTINGS.FIELDS.CLOUD_ENABLE_SUCCESS') : '';
      }
    } catch (error: any) {
      if (startedSaving) {
        this.configData.compile = previousCompile;
        this.configData.cloud = previousCloud;
      }
      if (requestId === this.cloudConnectionRequestId && !this.destroyed) {
        console.warn('[CloudBuild] Compilation setting change failed.', { code: error?.code || 'CLOUD_CONNECTION_FAILED' });
        let statusKey = enabled ? 'CLOUD_ENABLE_FAILED' : 'CLOUD_DISABLE_FAILED';
        if (enabled && error?.code === 'CLOUD_BRIDGE_UNAVAILABLE') {
          statusKey = 'CLOUD_ENABLE_RESTART_REQUIRED';
        }
        this.cloudConnectionStatus = this.translateService.instant(`SETTINGS.FIELDS.${statusKey}`);
      }
    } finally {
      if (requestId === this.cloudConnectionRequestId || startedSaving) {
        this.cloudConnectionChecking = false;
        this.cloudConnectionSaving = false;
      }
      if (!this.destroyed) this.cdr.markForCheck();
    }
  }

  get developmentModePreference() {
    return this.configService.getDevelopmentModePreference();
  }

  get coderEnabled() {
    return this.configService.isCoderEnabled();
  }

  get coderProduct() {
    return this.configService.isCoderProduct();
  }

  coderDependencyState: RequiredSubappState = {
    id: AILY_CODER_EDITOR_SUBAPP_ID,
    status: 'loading',
    installed: false,
    installing: false,
    percent: 0,
  };
  private readonly coderDependencySubscription: Subscription;
  private readonly configReloadSubscription: Subscription;

  async onDevelopmentModePreferenceChange(value: string) {
    if (value !== 'coder') {
      await this.configService.setDevelopmentModePreference(value, 'settings');
      return;
    }
    if (this.coderDependencyState.installing) {
      return;
    }
    let stage = 'install-editor';
    try {
      const { installedNow } = await this.requiredSubapps.ensureInstalled(AILY_CODER_EDITOR_SUBAPP_ID);
      stage = 'save-development-mode';
      await this.configService.setDevelopmentModePreference('coder', 'settings');
      if (installedNow) {
        this.message.success(this.translateService.instant('SETTINGS.FIELDS.CODER_EXTENSION_INSTALLED'));
      }
    } catch (error) {
      this.operationFailures.report({
        operation: 'settings.coder-editor', stage, error,
        title: this.translateService.instant('SETTINGS.FIELDS.CODER_EXTENSION_INSTALL_FAILED'),
        target: { catalogId: AILY_CODER_EDITOR_SUBAPP_ID, developmentMode: 'coder' },
      });
    }
  }

  appdata_path: string

  mcpServiceList = []

  constructor(
    private uiService: UiService,
    private settingsService: SettingsService,
    private translationService: TranslationService,
    private configService: ConfigService,
    private authService: AuthService,
    private modal: NzModalService,
    private translateService: TranslateService,
    private themeService: ThemeService,
    private message: NzMessageService,
    private cmdService: CmdService,
    private electronService: ElectronService,
    private npmService: NpmService,
    private readonly requiredSubapps: RequiredSubappService,
    private readonly cdr: ChangeDetectorRef,
    private childAppSafety: ChildAppSafetyService,
    private operationFailures: OperationFailureNoticeService,
  ) {
    this.coderDependencySubscription = this.requiredSubapps.observe(AILY_CODER_EDITOR_SUBAPP_ID)
      .subscribe((state) => {
        this.coderDependencyState = state;
        this.cdr.markForCheck();
      });
    this.configReloadSubscription = this.configService.configReloaded$.subscribe(() => {
      if (!this.cloudConnectionSaving || !this.canUseCloudCompilation) this.invalidateCloudConnectionCheck();
      this.cdr.markForCheck();
    });
  }

  ngOnDestroy() {
    this.destroyed = true;
    this.cloudAuthListenerCleanup?.();
    this.invalidateCloudConnectionCheck();
    this.cleanupDestroyed$.next();
    this.cleanupDestroyed$.complete();
    this.stopCacheProgress();
    this.cleanupModalRef?.destroy();
    this.cacheStatsRequestId++;
    this.settingsReadyObserver?.disconnect();
    this.settingsReadyObserver = null;
    this.scrollElement?.removeEventListener('scroll', this.scrollHandler);
    this.clearScrollEndTimer();
    this.clearAilyBuilderStatusTimer();
    this.clearAilyLinterStatusTimer();
    this.clearAilyConnectorStatusTimer();
    this._clearCacheSubscription?.unsubscribe();
    this.coderDependencySubscription.unsubscribe();
    this.configReloadSubscription.unsubscribe();
  }

  async ngOnInit() {
    // 设置是独立渲染窗口，直接读取主窗口权益，不建立第二份登录会话。
    if (this.electronService.isElectron) {
      this.hostCloudCompilationAllowed = false;
      this.cloudAuthListenerCleanup = window['ipcRenderer']?.on?.('host-auth-state-changed', (_event: unknown, state: { authenticated?: boolean }) => {
        if (state?.authenticated === false) {
          this.cloudAccessRequestId++;
          this.hostCloudCompilationAllowed = false;
          this.invalidateCloudConnectionCheck();
          this.cdr.markForCheck();
          return;
        }
        void this.refreshCloudCompilationAccess();
      });
      this.betaHost = await window['updater']?.isBetaHost?.() === true;
      this.cdr.markForCheck();
      await this.refreshCloudCompilationAccess();
    }
  }

  ngAfterViewInit() {
    this.scrollElement = this.scrollContainer?.SimpleBar?.getScrollElement() || null;
    this.scrollElement?.addEventListener('scroll', this.scrollHandler);
    this.updateBoardList();
    void this.loadAilyBuilderStatus();
    void this.loadAilyLinterStatus();
    void this.loadAilyConnectorStatus();
    void this.loadCacheStats();
    this.notifySettingsWindowReady();
  }

  private notifySettingsWindowReady() {
    const sendReady = () => {
      this.settingsReadyObserver?.disconnect();
      this.settingsReadyObserver = null;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        window['ipcRenderer']?.send?.('settings-window-ready');
      }));
    };

    if (!document.getElementById('app-loading-box')) {
      sendReady();
      return;
    }

    this.settingsReadyObserver = new MutationObserver(() => {
      if (!document.getElementById('app-loading-box')) {
        sendReady();
      }
    });
    this.settingsReadyObserver.observe(document.body, { childList: true });
  }

  updateBoardList() {
    const platform = this.configService.data.platform;
    // this.appdata_path = this.configService.data.appdata_path[platform].replace('%HOMEPATH%', window['path'].getUserHome());
    this.appdata_path = window['path'].getAppDataPath();
    // 使用当前区域的仓库地址
    const npmRegistry = this.configService.getCurrentNpmRegistry();
    // this.settingsService.getBoardList(this.appdata_path, npmRegistry);
    void Promise.all([
      this.settingsService.getToolList(this.appdata_path, npmRegistry),
      this.settingsService.getSdkList(this.appdata_path, npmRegistry),
      this.settingsService.getCompilerList(this.appdata_path, npmRegistry)
    ]).catch(error => console.warn('加载依赖列表失败:', error));
  }

  async loadAilyBuilderStatus() {
    if (!window['builder']?.status) {
      return;
    }
    try {
      this.ailyBuilderStatus = await window['builder'].status();
      if (this.shouldPollAilyBuilderStatus()) {
        this.scheduleAilyBuilderStatusReload();
      }
    } catch (error) {
      console.warn('加载 aily-builder 状态失败:', error);
      this.ailyBuilderStatus = null;
    }
  }

  async loadAilyLinterStatus() {
    if (!window['linter']?.status) {
      return;
    }
    try {
      this.ailyLinterStatus = await window['linter'].status();
      if (this.ailyLinterStatus?.installing) {
        this.scheduleAilyLinterStatusReload();
      }
    } catch (error) {
      console.warn('加载 aily-linter 状态失败:', error);
      this.ailyLinterStatus = null;
    }
  }

  async loadAilyConnectorStatus() {
    if (!window['connector']?.status) {
      return;
    }
    try {
      this.ailyConnectorStatus = await window['connector'].status();
      if (this.ailyConnectorStatus?.installing) {
        this.scheduleAilyConnectorStatusReload();
      }
    } catch (error) {
      console.warn('加载 aily-connector 状态失败:', error);
      this.ailyConnectorStatus = null;
    }
  }

  getAilyToolVersion(status: any) {
    return status?.installedVersion || this.translateService.instant('SETTINGS.FIELDS.AILY_TOOL_UNKNOWN');
  }

  getAilyToolStatusText(status: any) {
    if (!status) {
      return this.translateService.instant('SETTINGS.FIELDS.AILY_TOOL_UNKNOWN');
    }
    if (this.ailyToolsCheckingUpdates || status.installing) {
      return '';
    }
    if (status.error) {
      return this.getAilyToolErrorText(status.error);
    }
    if (!status.installed) {
      return this.translateService.instant('SETTINGS.FIELDS.AILY_TOOL_NOT_INSTALLED');
    }
    return '';
  }

  private getAilyToolErrorText(error: unknown) {
    const text = String(error || '').trim();
    const ailyConnectorErrorKeys: Record<string, string> = {
      'aily-connector package entry was not found': 'PACKAGE_NOT_FOUND',
      'aily-connector does not provide the required Linux board capabilities': 'CAPABILITIES_MISSING',
      'aily-connector installation is incomplete': 'INSTALLATION_INCOMPLETE',
      'aily-connector is unavailable': 'CONNECTOR_UNAVAILABLE',
    };
    const connectorErrorKey = ailyConnectorErrorKeys[text];
    if (connectorErrorKey) {
      return this.translateService.instant(`AILY_CONNECTOR.${connectorErrorKey}`);
    }

    const statusMatch = text.match(/(?:^|\r?\n)\s*npm (?:error|ERR!)\s+(\d{3})\b/im);
    if (statusMatch) {
      return `npm error ${statusMatch[1]}`;
    }

    const codeMatch = text.match(/npm (?:error|ERR!)\s+(?:code\s+)?(E[A-Z0-9_]+)\b/i);
    if (codeMatch) {
      const code = /^E\d{3}$/i.test(codeMatch[1]) ? codeMatch[1].slice(1) : codeMatch[1];
      return `npm error ${code}`;
    }

    return text;
  }

  isAilyToolsUpdateLoading() {
    return this.ailyToolsCheckingUpdates ||
      !!this.ailyBuilderStatus?.installing ||
      !!this.ailyLinterStatus?.installing ||
      !!this.ailyConnectorStatus?.installing;
  }

  canCheckAilyToolsUpdates() {
    return !!window['builder']?.checkForUpdate &&
      !!window['linter']?.checkForUpdate &&
      !!window['connector']?.checkForUpdate &&
      !this.isAilyToolsUpdateLoading();
  }

  async checkAilyToolsUpdates() {
    if (!this.canCheckAilyToolsUpdates()) {
      return;
    }

    this.ailyToolsCheckingUpdates = true;
    const updatedTools: string[] = [];
    const failedTools: string[] = [];
    const tools = [
      {
        name: 'aily-builder',
        api: window['builder'],
        status: this.ailyBuilderStatus,
        setStatus: (status: any) => this.ailyBuilderStatus = status
      },
      {
        name: 'aily-linter',
        api: window['linter'],
        status: this.ailyLinterStatus,
        setStatus: (status: any) => this.ailyLinterStatus = status
      },
      {
        name: 'aily-connector',
        api: window['connector'],
        status: this.ailyConnectorStatus,
        setStatus: (status: any) => this.ailyConnectorStatus = status
      }
    ];

    for (const tool of tools) {
      try {
        const result = await tool.api.checkForUpdate();
        if (result?.ok === false) throw result;
        if (result?.status) {
          tool.setStatus(result.status);
        }
        if (result?.updated) {
          updatedTools.push(tool.name);
        }
      } catch (error) {
        failedTools.push(tool.name);
        const evidence = error as {
          stage?: string; packageName?: string; installedVersion?: string | null; targetVersion?: string; retryToken?: string;
        } | null;
        const retryToken = evidence?.retryToken;
        this.operationFailures.report({
          operation: 'toolchain.check-update', stage: evidence?.stage || 'check-and-update', error,
          title: this.translateService.instant('SETTINGS.FIELDS.AILY_TOOLS_UPDATE_FAILED', { tools: tool.name }),
          target: {
            toolId: tool.name,
            packageName: evidence?.packageName || String(tool.status?.packageName || tool.name),
            installedVersion: evidence?.installedVersion === undefined
              ? String(tool.status?.installedVersion || '') : evidence.installedVersion || '',
            ...(evidence?.targetVersion ? { targetVersion: evidence.targetVersion } : {}),
          },
          retry: retryToken && tool.api.retryFailedUpdate ? async () => {
            const result = await tool.api.retryFailedUpdate(retryToken);
            if (result?.status) tool.setStatus(result.status);
            return result;
          } : undefined,
        });
      }
    }

    try {
      await Promise.all([
        this.loadAilyBuilderStatus(),
        this.loadAilyLinterStatus(),
        this.loadAilyConnectorStatus()
      ]);

      if (updatedTools.length) {
        this.message.success(this.translateService.instant('SETTINGS.FIELDS.AILY_TOOLS_UPDATE_DONE', {
          tools: updatedTools.join(', ')
        }));
      } else if (!failedTools.length) {
        this.message.success(this.translateService.instant('SETTINGS.FIELDS.AILY_TOOLS_UP_TO_DATE'));
      }

    } finally {
      this.ailyToolsCheckingUpdates = false;
    }
  }

  private scheduleAilyBuilderStatusReload() {
    this.clearAilyBuilderStatusTimer();
    this.ailyBuilderStatusTimer = setTimeout(() => {
      this.ailyBuilderStatusTimer = null;
      this.loadAilyBuilderStatus();
    }, 2000);
  }

  private shouldPollAilyBuilderStatus() {
    return !!this.ailyBuilderStatus?.installing;
  }

  private clearAilyBuilderStatusTimer() {
    if (this.ailyBuilderStatusTimer) {
      clearTimeout(this.ailyBuilderStatusTimer);
      this.ailyBuilderStatusTimer = null;
    }
  }

  private scheduleAilyLinterStatusReload() {
    this.clearAilyLinterStatusTimer();
    this.ailyLinterStatusTimer = setTimeout(() => {
      this.ailyLinterStatusTimer = null;
      this.loadAilyLinterStatus();
    }, 2000);
  }

  private clearAilyLinterStatusTimer() {
    if (this.ailyLinterStatusTimer) {
      clearTimeout(this.ailyLinterStatusTimer);
      this.ailyLinterStatusTimer = null;
    }
  }

  private scheduleAilyConnectorStatusReload() {
    this.clearAilyConnectorStatusTimer();
    this.ailyConnectorStatusTimer = setTimeout(() => {
      this.ailyConnectorStatusTimer = null;
      this.loadAilyConnectorStatus();
    }, 2000);
  }

  private clearAilyConnectorStatusTimer() {
    if (this.ailyConnectorStatusTimer) {
      clearTimeout(this.ailyConnectorStatusTimer);
      this.ailyConnectorStatusTimer = null;
    }
  }

  async selectLang(lang: { code: string }): Promise<void> {
    const previousLanguage = this.currentLang;
    if (this.languageChanging || lang.code === previousLanguage) {
      return;
    }

    this.languageChanging = true;
    let selectedLanguage: string;
    try {
      selectedLanguage = await this.translationService.setLanguage(lang.code);
    } catch (error) {
      await this.translationService.setLanguage(previousLanguage, { persist: false });
      console.error('Failed to save settings language', error);
      return;
    } finally {
      this.languageChanging = false;
      this.cdr.markForCheck();
    }

    window['ipcRenderer']?.send?.('setting-changed', { action: 'language-changed', data: selectedLanguage });
  }

  async selectProjectFolder(): Promise<void> {
    const pathApi = window['path'];
    const currentPath = resolveConfiguredProjectRootPath(this.configData.project_path, {
      userDocuments: pathApi.getUserDocuments(),
      userHome: pathApi.getUserHome(),
      separator: window['platform'].type === 'win32' ? '\\' : '/',
    });
    const result = await window['ipcRenderer'].invoke('dialog-select-files', {
      title: this.translateService.instant('SETTINGS.FIELDS.PROJECT_FOLDER'),
      defaultPath: currentPath,
      properties: ['openDirectory'],
    });
    if (result?.canceled || !result?.filePaths?.[0]) {
      return;
    }
    this.configData.project_path = result.filePaths[0];
  }

  // 使用锚点滚动到指定部分
  scrollToSection(item) {
    this.activeSection = item.name;
    this.scrollTargetSection = item.name;
    this.clearScrollEndTimer();

    const element = document.getElementById(item.name);
    if (element && this.scrollElement) {
      this.scrollElement.scrollTo({
        top: Math.max(element.offsetTop - 12, 0),
        behavior: 'smooth'
      });
      this.scheduleScrollEnd();
    } else {
      this.scrollTargetSection = null;
    }
  }

  // 监听滚动事件以更新活动菜单项
  onScroll() {
    if (!this.scrollElement) {
      return;
    }

    if (this.scrollTargetSection) {
      this.activeSection = this.scrollTargetSection;
      this.scheduleScrollEnd();
      return;
    }

    this.updateActiveSectionByScrollPosition();
  }

  private updateActiveSectionByScrollPosition() {
    const sections = document.querySelectorAll('.section');
    const scrollPosition = this.scrollElement.scrollTop;

    sections.forEach((section: HTMLElement) => {
      const sectionTop = section.offsetTop;
      const sectionHeight = section.offsetHeight;

      if (scrollPosition >= sectionTop - 50 &&
        scrollPosition < sectionTop + sectionHeight - 50) {
        this.activeSection = section.id.replace('section-', '');
      }
    });
  }

  private scheduleScrollEnd() {
    this.clearScrollEndTimer();
    this.scrollEndTimer = setTimeout(() => {
      this.scrollTargetSection = null;
      this.scrollEndTimer = null;
    }, 120);
  }

  private clearScrollEndTimer() {
    if (this.scrollEndTimer) {
      clearTimeout(this.scrollEndTimer);
      this.scrollEndTimer = null;
    }
  }

  cancel() {
    this.invalidateCloudConnectionCheck();
    this.uiService.closeWindow();
  }

  async apply() {
    if (this.applying || this.cloudConnectionChecking || this.cloudConnectionSaving || this.destroyed) {
      return;
    }

    this.applying = true;
    try {
      await this.configService.applyResourceSourceRuntimeSelection();
      // 保存到config.json，如有需要立即加载的，再加载
      await this.configService.save();
      await window['env']?.set?.({
        key: 'AILY_PROJECT_PATH',
        value: this.configData.project_path,
      });
      window['ipcRenderer'].send('setting-changed', {
        action: PROJECT_ROOT_PATH_SETTING_CHANGED_ACTION,
        data: { path: this.configData.project_path },
      });
      window['ipcRenderer'].send('setting-changed', { action: 'devmode-changed', data: this.configData.devmode });
      window['ipcRenderer'].send('setting-changed', { action: 'blockly-autosave-changed', data: this.configData.blockly.autoSave === true });
      // 保存完毕后关闭窗口
      this.uiService.closeWindow();
    } finally {
      this.applying = false;
    }
  }

  onThemeChange(value: string) {
    const mode: ThemeMode = value === 'light' ? 'light' : 'dark';
    this.themeService.setTheme(mode);
    window['ipcRenderer'].send('setting-changed', { action: 'theme-changed', data: mode });
  }

  async uninstall(board) {
    this.boardOperations[board.name] = { status: 'loading' };
    const result = await this.settingsService.uninstall(board)
    if (result === 'success') {
      board.installed = false;
    }
    else if (result === 'failed') {
      this.boardOperations[board.name] = { status: 'failed' };
    }
  }

  async install(board) {
    this.boardOperations[board.name] = { status: 'loading' };
    const result = await this.settingsService.install(board)
    if (result === 'success') {
      board.installed = true;
    }
    else if (result === 'failed') {
      this.boardOperations[board.name] = { status: 'failed' };
    }
  }

  removeGlobalDependencies(option: DependencyRemovalOption) {
    if (this.cleanupDialog) return;
    if (option === 'all') {
      this.openCleanupDialog('dependencies', true);
      return;
    }

    void this.doRemoveGlobalDependencies(option);
  }

  private async doRemoveGlobalDependencies(option: DependencyRemovalOption): Promise<void> {
    this.dependencyRemoving = option;
    this.openCleanupDialog('dependencies');

    try {
      const unusedDays = option === 'all' ? null : option === 'unused-30' ? 30 : 90;
      const removed = await this.npmService.removeGlobalDependencies(unusedDays, percent => this.updateCleanupProgress(percent));
      if (this.destroyed) return;
      if (removed.packageNames.length === 0 && removed.resourcePaths.length === 0) {
        this.finishCleanupDialog(true, 'SETTINGS.FIELDS.DEPENDENCY_NONE_REMOVED');
        return;
      }

      const removedNames = new Set(removed.packageNames);
      for (const dependency of this.boardList) {
        if (removedNames.has(dependency.name)) {
          dependency.installed = false;
        }
      }
      this.finishCleanupDialog(true, 'NPM.DEPS_UNINSTALL_COMPLETE');
    } catch (error) {
      console.error('Failed to remove global dependencies', error);
      this.finishCleanupDialog(false, 'NPM.DEPS_UNINSTALL_FAILED');
    } finally {
      this.dependencyRemoving = null;
    }
  }

  get cleanupDialogButtons(): DialogButton[] {
    if (this.cleanupDialog?.phase === 'running') return [];
    if (this.cleanupDialog?.phase === 'confirm') {
      return [
        { text: 'SETTINGS.BUTTONS.CANCEL', action: 'cancel' },
        {
          text: this.cleanupDialog.kind === 'cache' ? 'SETTINGS.FIELDS.CACHE_CONFIRM_OK' : 'SETTINGS.FIELDS.UNINSTALL',
          type: 'primary', danger: true, action: 'confirm',
        },
      ];
    }
    return [{ text: 'LOGIN.MODAL_CLOSE', type: 'primary', action: 'close' }];
  }

  onCleanupDialogAction(action: string) {
    if (this.cleanupDialog?.phase === 'running') return;
    if (action === 'confirm' && this.cleanupDialog?.phase === 'confirm') {
      if (this.cleanupDialog.kind === 'cache') {
        void this.startClearCacheProcess('all');
      } else {
        void this.doRemoveGlobalDependencies('all');
      }
      return;
    }
    this.cleanupModalRef?.close();
  }

  private openCleanupDialog(kind: CleanupDialogState['kind'], confirm = false) {
    this.cleanupDialog = {
      kind,
      phase: confirm ? 'confirm' : 'running',
      title: confirm
        ? `SETTINGS.FIELDS.${kind === 'cache' ? 'CACHE' : 'DEPENDENCY'}_CONFIRM_TITLE`
        : kind === 'cache' ? 'SETTINGS.FIELDS.CLEAR_CACHE' : 'SETTINGS.FIELDS.DEPENDENCY_CLEANUP',
      text: confirm
        ? `SETTINGS.FIELDS.${kind === 'cache' ? 'CACHE' : 'DEPENDENCY'}_CONFIRM_DESC`
        : 'SETTINGS.FIELDS.CACHE_CLEARING',
      percent: 0,
    };
    if (this.cleanupModalRef) {
      this.cleanupModalRef.updateConfig({ nzKeyboard: confirm });
      return;
    }
    const modalRef = this.modal.create({
      nzContent: this.cleanupDialogTemplate,
      nzTitle: null,
      nzFooter: null,
      nzClosable: false,
      nzMaskClosable: false,
      nzKeyboard: confirm,
      nzCentered: true,
      nzWidth: 440,
      nzBodyStyle: { padding: '0' },
    });
    this.cleanupModalRef = modalRef;
    modalRef.afterClose.subscribe(() => {
      if (this.cleanupModalRef === modalRef) {
        this.cleanupModalRef = null;
        this.cleanupDialog = null;
      }
    });
  }

  private updateCleanupProgress(percent: number) {
    if (this.destroyed || this.cleanupDialog?.phase !== 'running' || !Number.isFinite(percent)) return;
    this.cleanupDialog.percent = Math.max(this.cleanupDialog.percent, Math.min(99, Math.round(percent)));
    this.cdr.detectChanges();
  }

  private finishCleanupDialog(success: boolean, text: string) {
    if (this.destroyed || !this.cleanupDialog) return;
    this.cleanupDialog.phase = success ? 'success' : 'error';
    this.cleanupDialog.text = text;
    if (success) this.cleanupDialog.percent = 100;
    this.cleanupModalRef?.updateConfig({ nzKeyboard: true });
    this.cdr.detectChanges();
  }

  onDevModeChange() {
    // this.configData.devmode = this.configData.devmode;
  }

  async loadCacheStats() {
    const requestId = ++this.cacheStatsRequestId;
    const builderPath = this.getAilyBuilderPath();
    if (!builderPath) {
      this.cacheStats = this.getEmptyCacheStats();
      this.cacheSizeLoading = false;
      return;
    }

    this.cacheSizeLoading = true;
    try {
      const { size, count } = await window['fsp'].directoryStats(builderPath);
      if (requestId !== this.cacheStatsRequestId) {
        return;
      }
      this.cacheStats = {
        totalFiles: count,
        totalSizeFormatted: this.formatFileSize(size)
      };
    } catch (e) {
      if (requestId !== this.cacheStatsRequestId) {
        return;
      }
      console.error('Failed to load cache stats', e);
      this.cacheStats = this.getEmptyCacheStats();
    } finally {
      if (requestId === this.cacheStatsRequestId) {
        this.cacheSizeLoading = false;
      }
    }
  }

  private getAilyBuilderPath(): string | null {
    const builderPath = window['path'].getAilyBuilderPath();
    if (!builderPath || !window['fs'].existsSync(builderPath)) {
      return null;
    }
    return builderPath;
  }

  private getEmptyCacheStats(): CacheStats {
    return { totalFiles: 0, totalSizeFormatted: '0 B' };
  }

  private formatFileSize(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
      value /= 1024;
      unitIndex++;
    }
    return `${value.toFixed(1)} ${units[unitIndex]}`;
  }

  clearCache(option: CacheClearOption) {
    if (this.cleanupDialog) return;
    if (option === 'all') {
      this.openCleanupDialog('cache', true);
    } else {
      void this.startClearCacheProcess(option);
    }
  }

  private getCacheClearArgs(option: CacheClearOption): string[] {
    const optionArgMap: Record<CacheClearOption, string> = {
      all: '--all',
      'unused-7': '--unused-7',
      'unused-30': '--unused-30'
    };
    return ['cache', 'clear', optionArgMap[option]];
  }

  private async startClearCacheProcess(option: CacheClearOption) {
    this.cacheClearing = option;
    this.openCleanupDialog('cache');

    const command = 'aily-builder';
    const args = this.getCacheClearArgs(option);
    this.sendLog({ detail: `${command} ${args.join(' ')}`, state: 'doing' });
    const startTime = Date.now();

    try {
      // Preview uses the builder's own age rules, including paired cache metadata.
      const preview = await lastValueFrom(this.cmdService.spawn(command, [...args, '--dry-run', '--json'], {}, true).pipe(
        reduce((json, output) => {
          if (output.type === 'error' || (isCmdTerminalOutput(output) && output.code !== 0)) {
            throw new Error(output.error || output.stderr || 'Cache preview failed');
          }
          return output.type === 'stdout' ? json + (output.data || '') : json;
        }, ''),
        takeUntil(this.cleanupDestroyed$),
      ), { defaultValue: null });
      if (this.destroyed) return;
      const totalFiles = JSON.parse(preview).total.deletedFiles;
      if (!Number.isFinite(totalFiles) || totalFiles < 0) {
        throw new Error('Invalid cache preview file count');
      }
      const rootPath = this.getAilyBuilderPath();
      const initialFiles = rootPath ? (await window['fsp'].directoryStats(rootPath)).count : 0;
      if (this.destroyed) return;
      this.updateCleanupProgress(10);

      this._clearCacheSubscription?.unsubscribe();
      this._clearCacheSubscription = this.cmdService.spawn(command, args, {}, true).subscribe({
        next: (output) => {
          if (output.type === 'stdout' || output.type === 'stderr') {
            this.logClearCacheOutput(output.data, output.type === 'stderr' ? 'error' : 'doing');
            return;
          }

          if (isCmdTerminalOutput(output)) {
            this.finishClearCache(output.code === 0, startTime, output.stderr);
          } else if (output.type === 'error') {
            this.finishClearCache(false, startTime, output.error);
          }
        },
        error: (e) => {
          console.error('Failed to clear cache', e);
          this.finishClearCache(false, startTime, String(e));
        }
      });
      if (rootPath && totalFiles > 0 && this.cacheClearing) {
        this.trackCacheProgress(rootPath, initialFiles, totalFiles);
      }
    } catch (error) {
      this.finishClearCache(false, startTime, String(error));
    }
  }

  private trackCacheProgress(rootPath: string, initialFiles: number, totalFiles: number) {
    const dialog = this.cleanupDialog;
    this.cacheProgressTimer = setTimeout(async () => {
      this.cacheProgressTimer = null;
      if (this.destroyed || !this.cacheClearing || this.cleanupDialog !== dialog) return;
      try {
        const { count } = await window['fsp'].directoryStats(rootPath);
        if (this.destroyed || !this.cacheClearing || this.cleanupDialog !== dialog) return;
        // Reserve completion for a successful process exit; scans are approximate
        // while files are disappearing or another window is compiling.
        this.updateCleanupProgress(10 + 89 * Math.max(0, initialFiles - count) / totalFiles);
      } catch (error) {
        console.warn('Failed to read cache cleanup progress', error);
      }
      if (!this.destroyed && this.cacheClearing && this.cleanupDialog === dialog) {
        this.trackCacheProgress(rootPath, initialFiles, totalFiles);
      }
    }, 750);
  }

  private stopCacheProgress() {
    if (this.cacheProgressTimer !== null) {
      clearTimeout(this.cacheProgressTimer);
      this.cacheProgressTimer = null;
    }
  }

  private logClearCacheOutput(data: string | undefined, state: 'doing' | 'error') {
    if (!data) {
      return;
    }

    const lines = data.split(/\r?\n/).filter(l => l.trim());
    for (const line of lines) {
      this.sendLog({ detail: line, state });
    }
  }

  private finishClearCache(success: boolean, startTime: number, errorDetail?: string) {
    if (this.destroyed || !this.cacheClearing) return;
    this.stopCacheProgress();
    const duration = ((Date.now() - startTime) / 1000).toFixed(1);

    if (success) {
      this.sendLog({ detail: `Cache cleared (${duration}s)`, state: 'done' });
      this.finishCleanupDialog(true, 'SETTINGS.FIELDS.CACHE_CLEARED');
    } else {
      this.sendLog({
        title: this.translateService.instant('SETTINGS.FIELDS.CACHE_CLEAR_FAILED'),
        detail: `Cache clear failed (${duration}s) ${errorDetail || ''}`.trim(),
        state: 'error'
      });
      this.finishCleanupDialog(false, 'SETTINGS.FIELDS.CACHE_CLEAR_FAILED');
    }

    this.cacheClearing = null;
    this.loadCacheStats();
  }

  private sendLog(log: { title?: string; detail?: string; state?: string }) {
    if (window['iWindow'] && window['iWindow'].send) {
      window['iWindow'].send({ to: 'main', data: { action: 'log', log } });
    }
  }

  // 搜索框变化处理
  onBoardSearchChange() {
    // 搜索逻辑已通过 filteredBoardList getter 实现
    // 这里可以添加额外的处理逻辑，如防抖等
  }

  openResources() {
    this.electronService.openByExplorer(window['path'].getAppDataPath());
  }

  openCacheFolder() {
    const builderPath = window['path'].getAilyBuilderPath();
    if (!builderPath || !window['fs'].existsSync(builderPath)) {
      this.message.info(this.translateService.instant('SETTINGS.FIELDS.CACHE_NOT_CREATED'));
      return;
    }
    this.electronService.openByExplorer(builderPath);
  }
}
