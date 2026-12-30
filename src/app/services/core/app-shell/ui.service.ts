/* 这个服务用来控制窗口、工具的显示和隐藏，通过 Subject 来实现组件之间的通信。
 */
import { Injectable, Injector } from '@angular/core';
import { BehaviorSubject, filter, Observable, Subject } from 'rxjs';
import { ElectronService, LogService } from '@core/platform/public-api';
import { Router } from '@angular/router';
import { FeedbackDialogComponent } from '../../../components/feedback-dialog/feedback-dialog.component';
import { resolveAccountStatusCode } from '../../../components/feedback-dialog/feedback-diagnostics.utils';
import { NzModalService } from 'ng-zorro-antd/modal';
import { NzMessageService } from 'ng-zorro-antd/message';
import { ProjectSettingDialogComponent } from '../../../components/project-setting-dialog/project-setting-dialog.component';
import {
  AuthService,
  closeAuthRequiredTools as closeAuthRequiredToolsThroughLifecycle,
  collectOpenAuthRequiredToolIds,
  isAuthRequiredTool,
  ProtectedToolCloseError,
  switchServiceRegionAndRequestLogin,
} from '@core/auth/public-api';
import { getChildToolConfig, usesProjectToolView } from '../../../configs/tool.config';
import { ConfigService } from '@core/preferences/public-api';
import { BoardSelectorDialogComponent } from '../../../main-window/components/board-selector-dialog/board-selector-dialog.component';
import {
  ChildAppHostRegistryService,
  ChildAppSafetyService,
  ChildToolProcessService,
  closeToolThroughLifecycle,
  DEFAULT_AILY_CHAT_SUBAPP_TOOL_ID,
} from '@integration/subapps/public-api';
import { closeConnectionGraphSubWindows } from './project-window-lifecycle';
import { ProcessState, WorkflowService } from './workflow.service';
import type { NoticeLogTarget } from '@shared/public-api';

@Injectable({
  providedIn: 'root',
})
export class UiService {
  // 用来控制窗口和工具的显示和隐藏
  actionSubject = new Subject();

  // 用来更新footer右下角的状态
  stateSubject = new Subject<ActionState>();

  private readonly projectSettingsOpenSubject = new BehaviorSubject(false);
  readonly projectSettingsOpen$ = this.projectSettingsOpenSubject.asObservable();

  // 用来记录当前已打开的工具
  openToolList: string[] = [];
  /** Opaque mount grants, never owner or execution descriptors. */
  readonly toolPresentationIds: Record<string, string> = {};

  openWindowPathList: string[] = [];

  // 用来获取当前最上层的工具
  get topTool() {
    return this.openToolList[this.openToolList.length - 1] || null;
  }

  // 用来记录terminal是否打开
  terminalIsOpen = false;
  // 当前选中的底部面板tab
  currentBottomTab = '';
  theme = 'dark';
  isMainWindow = false;

  private modalService: NzModalService | null = null;
  constructor(
    private electronService: ElectronService,
    private router: Router,
    private authService: AuthService,
    private logService: LogService,
    private configService: ConfigService,
    private injector: Injector,
    private childHostRegistry: ChildAppHostRegistryService,
    private childAppSafety: ChildAppSafetyService,
  ) { }

  private get modal(): NzModalService {
    if (!this.modalService) {
      this.modalService = this.injector.get(NzModalService);
    }
    return this.modalService;
  }


  /** Project and device authority for the partition child app. */
  async partitionManagerRequest(request: any): Promise<any> {
    const actions = ['partition-manager-load', 'partition-manager-save', 'partition-manager-ports', 'partition-manager-read-device'];
    if (!actions.includes(request?.action)) return { success: false, error: '未知分区操作。' };
    if (!this.isMainWindow) {
      return await window['iWindow']?.send?.({ to: 'main', data: request, timeout: request.action === 'partition-manager-read-device' ? 180000 : 15000 })
        || { success: false, error: '主窗口未响应，请重新打开分区管理器。' };
    }
    let data;
    if (request?.action === 'partition-manager-load' || request?.action === 'partition-manager-save') {
      try {
        const [{ ProjectService }, { BuilderService }, { handlePartitionManagerRequest }] = await Promise.all([
          import('@domain/project/public-api'),
          import('@domain/build/public-api'),
          import('@integration/subapps/partition-manager/public-api'),
        ]);
        const project = this.injector.get(ProjectService);
        data = await handlePartitionManagerRequest(project, this.injector.get(BuilderService), request, () =>
          ![ProcessState.IDLE, ProcessState.ERROR].includes(this.injector.get(WorkflowService).currentState)
          || !!project.getCoderOperation(project.currentProjectPath),
        );
        if (request.action === 'partition-manager-save' && data.success) {
          this.injector.get(NzMessageService).success(data.warning || '分区方案已保存。请重新编译，再通过有线烧录使分区变化生效。', { nzDuration: 6000 });
        }
      } catch (error) {
        data = { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    } else if (request?.action === 'partition-manager-ports') {
      try {
        const [{ SerialService }, { listPartitionSerialPorts }] = await Promise.all([
          import('@domain/device/public-api'),
          import('@integration/subapps/partition-manager/public-api'),
        ]);
        data = { success: true, ...await listPartitionSerialPorts(this.injector.get(SerialService)) };
      } catch (error) {
        data = { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    } else if (request?.action === 'partition-manager-read-device') {
      try {
        const [{ ProjectService }, { SerialService }, { SubappResourceLifecycleService }, { readConnectedDevicePartitions }] = await Promise.all([
          import('@domain/project/public-api'),
          import('@domain/device/public-api'),
          import('@integration/subapps/public-api'),
          import('@integration/subapps/partition-manager/public-api'),
        ]);
        const project = this.injector.get(ProjectService);
        if (!request.projectPath || project.currentProjectPath !== request.projectPath) throw new Error('当前项目已切换，请重新打开分区管理器。');
        const device = await readConnectedDevicePartitions(
          this.injector.get(SerialService), this, this.injector.get(SubappResourceLifecycleService),
          () => project.currentProjectPath !== request.projectPath
            || ![ProcessState.IDLE, ProcessState.ERROR].includes(this.injector.get(WorkflowService).currentState)
            || !!project.getCoderOperation(project.currentProjectPath),
          request.port,
        );
        data = { success: true, device };
      } catch (error) {
        data = { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    return data;
  }

  // 初始化UI服务，这个init函数仅供main-window使用
  init(): void {
    if (this.electronService.isElectron) {
      this.isMainWindow = true;
      window['ipcRenderer'].on('window-go-main', (event, toolName) => {
        this.openToolInMainWindow(this.resolveToolNameFromWindowPath(toolName));
      });

      window['ipcRenderer'].on('sub-window-state-changed', (_event, state) => {
        this.updateSubWindowState(state?.path, !!state?.open);
      });

      window['ipcRenderer'].on('window-receive', async (event, message) => {
        // ProjectService replies only after activation or mode rejection completes.
        if (message.data?.action === 'open-project') return;
        // console.log('window-receive', message);
        let data;
        if (String(message.data?.action || '').startsWith('partition-manager-')) {
          data = await this.partitionManagerRequest(message.data);
        } else if (message.data?.action === 'get-feedback-context') {
          data = await this.getFeedbackContext();
        } else if (message.data?.action === 'check-beta-updates') {
          const { UpdateService } = await import('./update.service');
          data = await this.injector.get(UpdateService).checkBetaUpdates(true);
        } else if (message.data?.action === 'start-beta-update') {
          const { UpdateService } = await import('./update.service');
          data = this.injector.get(UpdateService).startBetaUpdate(message.data.version);
        } else if (message.data?.action === 'rollback-to-stable') {
          const { UpdateService } = await import('./update.service');
          data = await this.injector.get(UpdateService).rollbackToStable();
        } else if (message.data?.action === 'get-auth-state') {
          const initializationState = this.authService.getAuthInitializationState();
          if (initializationState === 'idle' || initializationState === 'checking') {
            await this.authService.initializeAuth();
          }
          data = {
            success: true,
            authenticated: this.authService.isLoggedIn,
            initializationState: this.authService.getAuthInitializationState(),
            canUseCloudCompilation: this.configService.canUseCloudCompilation,
            openProtectedToolIds: this.getOpenAuthRequiredToolIds(),
          };
        } else if (message.data?.action === 'request-login') {
          const reason = typeof message.data?.reason === 'string'
            ? message.data.reason.trim().slice(0, 80)
            : '';
          this.authService.requestLogin(reason || 'sub-window');
          data = {
            success: true,
            authenticated: this.authService.isLoggedIn,
            initializationState: this.authService.getAuthInitializationState(),
          };
        } else if (
          message.data?.action === 'auth-token-invalid'
          && message.data?.errorCode === 'AUTH_TOKEN_INVALID'
        ) {
          const expectedAccessToken = message.data?.expectedAccessToken;
          const currentToken = await this.authService.getToken2();
          const accepted = (typeof expectedAccessToken === 'string' || expectedAccessToken === null)
            && (!currentToken || expectedAccessToken === currentToken)
            && this.authService.requestSessionInvalidation(
              'AUTH_TOKEN_INVALID',
              'sub-window',
              expectedAccessToken,
            );
          data = { success: true, accepted };
        } else if (message.data?.action === 'logout') {
          // 处理登出请求
          try {
            const protectedToolIds = this.getOpenAuthRequiredToolIds()
              .filter(toolId => toolId !== 'user-center');
            const confirmed = await this.childAppSafety.confirmInterruption('logout', protectedToolIds);
            if (!confirmed) {
              data = { success: false, cancelled: true };
            } else {
              await this.closeAuthRequiredTools(protectedToolIds);
              await this.authService.logout();
              data = { success: true };
            }
          } catch (error) {
            console.error('登出失败:', error);
            data = { success: false, error: error.message };
          }
        } else if (message.data?.action === 'refresh-auth-token') {
          try {
            const refreshed = await this.authService.refreshAuthToken();
            data = { success: true, refreshed };
          } catch (error) {
            console.error('刷新登录凭证失败:', error);
            data = {
              success: false,
              refreshed: false,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        } else if (message.data?.action === 'switch-service-region') {
          try {
            const regionKey = typeof message.data?.regionKey === 'string'
              ? message.data.regionKey.trim()
              : '';

            await this.switchHostServiceRegion(regionKey);
            data = { success: true };
          } catch (error) {
            console.error('切换服务区域失败:', error);
            data = {
              success: false,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        } else if (message.data?.action === 'set-service-region') {
          try {
            const regionKey = typeof message.data?.regionKey === 'string'
              ? message.data.regionKey.trim()
              : '';
            if (!this.configService.getEnabledRegionList().some((region) => region.key === regionKey)) {
              throw new Error('Unknown or disabled service region');
            }
            await this.configService.setRegion(regionKey);
            data = { success: true };
          } catch (error) {
            console.error('设置服务区域失败:', error);
            data = {
              success: false,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        } else if (message.data?.action === 'log') {
          // 处理子窗口发来的日志
          this.logService.update(message.data.log);
          data = { success: true };
        } else if (message.data?.action === 'open-notice-log') {
          this.openLog(message.data.target);
          data = { success: true };
        } else if (message.data?.action === 'repair-operation-failure') {
          try {
            const { OperationFailureNoticeService } = await import('./operation-failure-notice.service');
            const failure = message.data;
            const retry = typeof failure.retryId === 'string' && /^[0-9a-f-]{36}$/i.test(failure.retryId)
              ? () => window['ipcRenderer'].invoke('operation-failure:retry-origin', {
                id: failure.retryId, origin: message.form,
              }) : undefined;
            data = await this.injector.get(OperationFailureNoticeService).startRepair(failure.evidence, retry);
          } catch (error) {
            data = { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        } else if (message.data?.action === 'get-build-path') {
          // 返回当前项目的构建缓存路径
          try {
            const { ProjectService } = await import('@domain/project/public-api');
            const projectService = this.injector.get(ProjectService);
            if (projectService.currentProjectPath) {
              const buildPath = await projectService.getBuildPath();
              data = { success: true, buildPath };
            } else {
              data = { success: true, buildPath: null };
            }
          } catch (error) {
            data = { success: true, buildPath: null };
          }
        }
        // if (message.data.action == 'open-terminal') {
        //   data = await this.openTerminal();
        //   // console.log('open-terminal', pid);
        // } else if (message.data.action == 'close-terminal') {
        //   this.closeTerminal();
        // } else {
        //   return;
        // }
        // 反馈完成结果
        if (message.messageId) {
          window['ipcRenderer'].send('main-window-response', {
            messageId: message.messageId,
            result: "success",
            data,
          });
        }
      });
    }

  }

  openWindow(opt: WindowOpts) {
    if (getChildToolConfig(this.resolveToolNameFromWindowPath(opt.path))?.app?.extension === true) {
      return;
    }
    this.updateSubWindowState(opt.path, true);
    window['subWindow'].open(opt);
  }

  openToolWindow(name: string, options?: Omit<WindowOpts, 'path'>) {
    const subappConfig = getChildToolConfig(name);
    if (subappConfig?.app?.extension === true) return false;
    const isSubappWindow = !!subappConfig;
    const defaultSurface = subappConfig?.ui?.surfaces?.['default'];
    const minWidth = options?.minWidth ?? defaultSurface?.minWidth;
    const minHeight = options?.minHeight ?? defaultSurface?.minHeight;
    const toolWindowPath = this.getToolWindowPath(name);
    if (!toolWindowPath) {
      return false;
    }

    this.openWindow({
      path: toolWindowPath.replace(/^\/+/, ''),
      title: options?.title || name,
      width: options?.width ?? 1200,
      height: options?.height ?? 800,
      windowClass: isSubappWindow ? 'subapp' : 'builtin',
      ...(minWidth !== undefined ? { minWidth } : {}),
      ...(minHeight !== undefined ? { minHeight } : {}),
      ...(options?.x !== undefined ? { x: options.x } : {}),
      ...(options?.y !== undefined ? { y: options.y } : {}),
      ...(options?.displayId !== undefined ? { displayId: options.displayId } : {}),
      relativeToDisplay: options?.relativeToDisplay !== false,
      clampToWorkArea: options?.clampToWorkArea !== false,
      applyInitialBounds: options?.applyInitialBounds === true,
    });
    return true;
  }

  // 这个方法是给header用的
  turnTool(opt: ToolOpts) {
    if (getChildToolConfig(opt?.data)?.app?.extension === true) return;
    if (this.requestLoginForProtectedTool(opt?.data)) {
      return;
    }
    if (this.topTool == opt.data) {
      this.closeTool(opt.data);
    } else {
      this.openTool(opt.data);
    }
  }

  // 如果其它组件/程序要打开工具，调用这个方法
  openTool(name: string) {
    if (getChildToolConfig(name)?.app?.extension === true) return;
    if (this.requestLoginForProtectedTool(name)) {
      return;
    }
    if (usesProjectToolView(name)) {
      void import('@integration/automation/public-api')
        .then(({ MainUiAutomationService }) => this.injector.get(MainUiAutomationService).openChildApp({ toolId: name, mode: 'window' }))
        .then(result => {
          if (result['ok'] !== true) throw new Error(String(result['message']));
        })
        .catch(error => this.injector.get(NzMessageService).error(error instanceof Error ? error.message : String(error)));
      return;
    }

    // if (name == 'terminal') {
    //   this.openTerminal();
    //   return;
    // }
    const toolWindowPath = this.getToolWindowPath(name);
    if (this.isMainWindow && toolWindowPath && window['subWindow']?.focus) {
      void window['subWindow'].focus(toolWindowPath)
        .then((focused: boolean) => {
          if (!focused) {
            this.openToolInMainWindow(name);
          }
        })
        .catch(() => this.openToolInMainWindow(name));
      return;
    }

    this.openToolInMainWindow(name);
  }

  /**
   * Open a tool in the main-window embedded stack without first attempting
   * to focus a detached child window. Host automation has already resolved
   * the requested presentation mode before calling this method.
   */
  openToolEmbedded(name: string, presentationId?: string): boolean {
    if (usesProjectToolView(name) || getChildToolConfig(name)?.app?.extension === true) return false;
    if (this.requestLoginForProtectedTool(name)) {
      return false;
    }
    this.openToolInMainWindow(name, presentationId);
    return this.topTool === name;
  }

  /** Focus only the currently mounted grant; never open or remount a tool. */
  focusToolPresentation(name: string, presentationId: string): boolean {
    if (!presentationId || !this.openToolList.includes(name)
      || this.toolPresentationIds[name] !== presentationId) return false;
    if (getChildToolConfig(name)?.app?.extension === true || this.requestLoginForProtectedTool(name)) return false;
    this.openToolList = [...this.openToolList.filter(value => value !== name), name];
    return this.topTool === name;
  }

  private openToolInMainWindow(name: string, presentationId?: string) {
    if (usesProjectToolView(name) || getChildToolConfig(name)?.app?.extension === true) return;
    if (!name || this.requestLoginForProtectedTool(name)) {
      return;
    }
    if (!this.openToolList.includes(name)) {
      if (presentationId) this.toolPresentationIds[name] = presentationId;
      else delete this.toolPresentationIds[name];
    }
    this.openToolList = this.openToolList.filter((e) => e !== name);
    this.openToolList.push(name);
    this.actionSubject.next({ action: 'open', type: 'tool', data: name });
  }

  async ensureNotificationAiLogin(): Promise<boolean> {
    if (!this.isMainWindow && window['iWindow']?.send) {
      const state = await window['iWindow'].send({ to: 'main', data: { action: 'get-auth-state' } });
      if (state?.authenticated) return true;
      await window['iWindow'].send({ to: 'main', data: { action: 'request-login', reason: 'notification-ai-process' } });
      return false;
    }
    const state = this.authService.getAuthInitializationState();
    if (state === 'idle' || state === 'checking') await this.authService.initializeAuth();
    if (this.authService.isLoggedIn && !this.authService.isSessionInvalidating) return true;
    this.authService.requestLogin('notification-ai-process');
    return false;
  }

  private requestLoginForProtectedTool(name: string | null | undefined): boolean {
    if (!isAuthRequiredTool(name) || this.authService.isLoggedIn) {
      return false;
    }

    // Local chat history and an existing runtime remain accessible offline.
    // The service still authenticates each remote operation with the stored token.
    if (name === 'aily-chat' && !this.authService.isSessionInvalidating) {
      const state = this.authService.getAuthInitializationState();
      if (this.authService.hasLocalAuthSession || state === 'idle' || state === 'checking') {
        return false;
      }
    }

    this.authService.requestLogin(`tool:${name}`);
    return true;
  }

  private resolveToolNameFromWindowPath(pathOrName: string | null | undefined): string {
    const normalizedPath = this.normalizeToolWindowPath(pathOrName);
    if (!normalizedPath) {
      return '';
    }

    const childToolMatch = normalizedPath.match(/^\/child-tool\/([^/?#]+)/);
    if (childToolMatch?.[1]) {
      return decodeURIComponent(childToolMatch[1]);
    }

    return normalizedPath.replace(/^\/+/, '');
  }

  private getToolWindowPath(name: string): string | null {
    const childToolConfig = getChildToolConfig(name);
    if (childToolConfig) {
      return childToolConfig.routePath || `/child-tool/${childToolConfig.id}`;
    }

    switch (name) {
      case 'code-viewer':
        return `/${name}`;
      default:
        return null;
    }
  }

  private normalizeToolWindowPath(path: string | null | undefined): string | null {
    if (typeof path !== 'string') {
      return null;
    }
    const trimmedPath = path.trim();
    if (!trimmedPath) {
      return null;
    }
    const hashRouteIndex = trimmedPath.indexOf('#/');
    const routePath = hashRouteIndex >= 0 ? trimmedPath.slice(hashRouteIndex + 2) : trimmedPath;
    return `/${routePath.replace(/^\/+/, '')}`;
  }

  private updateSubWindowState(path: string | null | undefined, open: boolean) {
    const normalizedPath = this.normalizeToolWindowPath(path);
    if (!normalizedPath) {
      return;
    }

    const isOpen = this.openWindowPathList.includes(normalizedPath);
    if (open && !isOpen) {
      this.openWindowPathList.push(normalizedPath);
      this.actionSubject.next({ action: 'open', type: 'sub-window', data: normalizedPath });
    } else if (!open && isOpen) {
      this.openWindowPathList = this.openWindowPathList.filter((path) => path !== normalizedPath);
      this.actionSubject.next({ action: 'close', type: 'sub-window', data: normalizedPath });
    }
  }

  private isToolWindowOpen(name: string): boolean {
    if (this.getOpenWindowPathForTool(name)) {
      return true;
    }

    const toolWindowPath = this.getToolWindowPath(name);
    if (!toolWindowPath) {
      return false;
    }

    const normalizedPath = this.normalizeToolWindowPath(toolWindowPath);
    return !!normalizedPath && this.openWindowPathList.includes(normalizedPath);
  }

  private getOpenWindowPathForTool(name: string): string | null {
    return this.openWindowPathList.find((path) => this.resolveToolNameFromWindowPath(path) === name) || null;
  }

  closeTool(name: string): void {
    void this.closeToolAndWait(name);
  }

  async closeToolAndWait(name: string): Promise<boolean> {
    if (name == 'terminal') {
      this.closeTerminal();
      return true;
    }

    const childHostRegistered = this.childHostRegistry.has(name);
    try {
      return await closeToolThroughLifecycle({
        childHostRegistered,
        requestChildClose: () => this.childHostRegistry.control(name, 'close'),
        completeClose: () => this.completeToolClose(name),
      });
    } catch (error) {
      console.warn(`关闭子应用失败: ${name}`, error);
      return false;
    }
  }

  /** Complete a close after the child lifecycle guard has already settled. */
  completeToolClose(name: string): void {
    delete this.toolPresentationIds[name];
    if (!this.openToolList.includes(name)) return;
    this.openToolList = this.openToolList.filter((e) => e !== name);
    this.actionSubject.next({ action: 'close', type: 'tool', data: name });
  }

  /** A retired Agent View may remove only its own exact mount. A delayed old
   * close cannot remove a newer grant or an independently opened UI View. */
  completeToolPresentationClose(name: string, presentationId: string): void {
    if (!presentationId || this.toolPresentationIds[name] !== presentationId) return;
    this.completeToolClose(name);
  }

  getOpenAuthRequiredToolIds(): string[] {
    return collectOpenAuthRequiredToolIds(this.openToolList, this.openWindowPathList);
  }

  async switchHostServiceRegion(regionKey: string): Promise<void> {
    if (!this.configService.getEnabledRegionList().some(region => region.key === regionKey)) {
      throw new Error('Unknown or disabled service region');
    }

    await switchServiceRegionAndRequestLogin(regionKey, {
      closeProtectedTools: () => this.closeAuthRequiredTools(),
      clearLocalAuthSession: () => this.authService.clearLocalAuthSession(),
      stopProtectedRuntime: () => this.stopDefaultAilyChatRuntime(),
      setRegion: nextRegionKey => this.configService.setRegion(nextRegionKey),
      requestLogin: reason => this.authService.requestLogin(reason),
    });
  }

  async closeAuthRequiredTools(toolIds = this.getOpenAuthRequiredToolIds()): Promise<void> {
    const { MainUiAutomationService } = await import('@integration/automation/public-api');
    const mainUiAutomation = this.injector.get(MainUiAutomationService);
    const shouldPrepareHostWork = toolIds.some(
      toolId => toolId === 'aily-chat',
    );
    if (shouldPrepareHostWork) {
      try {
        // This covers host-owned Aily Chat work before the child runtime is
        // prepared through its strict lifecycle below.
        await this.childAppSafety.prepareRegisteredWork();
      } catch {
        throw new ProtectedToolCloseError('aily-chat');
      }
    }
    await closeAuthRequiredToolsThroughLifecycle(toolIds, {
      isChildTool: (toolId) => !!getChildToolConfig(toolId),
      prepareChildApp: (toolId) => mainUiAutomation.controlChildApp({
        toolId,
        action: 'prepareUpdate',
        strictLifecycle: true,
      }),
      controlChildApp: (toolId) => mainUiAutomation.controlChildApp({
        toolId,
        action: 'close',
      }),
      forceCloseToolEverywhere: (toolId) => this.forceCloseToolEverywhere(toolId),
    });
  }

  async stopDefaultAilyChatRuntime(): Promise<void> {
    if (!this.electronService.isElectron) {
      return;
    }

    const childToolProcess = this.injector.get(ChildToolProcessService);
    await childToolProcess.forceStop(DEFAULT_AILY_CHAT_SUBAPP_TOOL_ID);
  }

  async forceCloseToolEverywhere(name: string): Promise<boolean> {
    if (this.openToolList.includes(name)) {
      const closed = await this.closeToolAndWait(name);
      if (!closed) {
        return false;
      }
    }

    const openWindowPath = this.getOpenWindowPathForTool(name);
    if (openWindowPath) {
      try {
        const result = await window['subWindow']?.control?.(openWindowPath, 'close');
        if (result?.success !== true) {
          return false;
        }
        this.updateSubWindowState(openWindowPath, false);
      } catch (error) {
        console.warn(`关闭独立工具窗口失败: ${name}`, error);
        return false;
      }
    }

    return !this.openToolList.includes(name) && !this.getOpenWindowPathForTool(name);
  }

  async closeToolAll(): Promise<void> {
    for (const name of [...this.openToolList].reverse()) {
      await this.closeToolAndWait(name);
    }
  }

  /** Settle every partition draft confirmation before application cleanup stops its Runtime. */
  async closePartitionManagerBeforeQuit(): Promise<boolean> {
    const toolId = 'ffs-manager-child';
    const embedded = await this.childHostRegistry.closeAll(toolId);
    if (embedded['ok'] !== true) return false;
    for (const route of [...this.openWindowPathList]) {
      if (this.resolveToolNameFromWindowPath(route) !== toolId) continue;
      if (typeof window['subWindow']?.command !== 'function') return false;
      await window['subWindow'].control?.(route, 'focus');
      const result = await window['subWindow'].command(route, { toolId, action: 'closeAll' });
      if (result?.ok !== true) return false;
    }
    // Let Angular destroy embedded/compact frames before main starts app.quit().
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    return true;
  }

  async closeConnectionGraphWindows(): Promise<boolean> {
    if (!this.electronService.isElectron) return true;

    try {
      return await closeConnectionGraphSubWindows(window['subWindow']);
    } catch (error) {
      console.warn('关闭项目连线图独立窗口失败:', error);
      return false;
    }
  }

  // 发送工具信号，格式为 "toolname:action"，如 "serial-monitor:disconnect"
  sendToolSignal(signal: string, payload?: unknown) {
    this.actionSubject.next({ action: 'signal', type: 'tool', data: signal, payload });
  }

  /**
   * 打开 aily-chat 面板并发送消息。
   * 仅供普通“带入输入框/自动发送”场景使用。需要独立执行的宿主任务应调用
   * AilyChatDemandSessionService，直接由新版 Runtime 创建需求会话。
   *
   * @param text 要发送的文本内容
   * @param options 发送选项，如 { autoSend: true, cover: true }
   */
  openAndSendToChat(text: string, options?: Record<string, any>): void {
    const targetToolId = this.openPreferredAilyChat();
    void this.waitForChildToolReady(targetToolId).then(ready => {
      if (!ready) {
        console.warn('[AilyChat][ExternalInputDelivery] child tool did not become ready', {
          target: targetToolId,
        });
        return;
      }
      console.info('[AilyChat][ExternalInputDelivery]', {
        phase: 'deliver',
        target: targetToolId,
        textLength: typeof text === 'string' ? text.length : 0,
        autoSend: options?.['autoSend'] === true,
      });
      this.sendToolSignal(`${targetToolId}:external-input`, {
        targetToolId,
        text,
        options: options || {},
      });
    });
  }

  /**
   * Open the Aily Chat surface that is currently highest in the embedded tool
   * stack. The installed React child is the only runtime registered under the
   * canonical `aily-chat` tool id.
   */
  openPreferredAilyChat(): string {
    const targetToolId = DEFAULT_AILY_CHAT_SUBAPP_TOOL_ID;
    this.openTool(targetToolId);
    return targetToolId;
  }

  /** 打开或聚焦 Aily Chat，并在子应用宿主就绪后切换到指定后台 session。 */
  getActiveAilyChatSessionId(): string | undefined {
    const sessionId = this.childHostRegistry.getStatus(DEFAULT_AILY_CHAT_SUBAPP_TOOL_ID)?.['activeChatSessionId'];

    return typeof sessionId === 'string' && sessionId ? sessionId : undefined;
  }

  async openAilyChatSession(sessionId: string): Promise<boolean> {
    const targetSessionId = String(sessionId || '').trim();
    if (!targetSessionId) {
      return false;
    }

    const targetToolId = DEFAULT_AILY_CHAT_SUBAPP_TOOL_ID;
    this.openTool(targetToolId);
    if (!await this.waitForChildToolReady(targetToolId)) return false;
    this.sendToolSignal(`${targetToolId}:session-select`, {
      targetToolId,
      sessionId: targetSessionId,
    });
    return true;
  }

  private async waitForChildToolReady(toolId: string, timeoutMs = 10_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const status = this.childHostRegistry.getStatus(toolId);
      if (status?.['penpalState'] === 'connected' && status?.['frameLoaded'] === true) {
        return true;
      }
      if (status?.['status'] === 'error') return false;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return false;
  }

  openCodeEditorFile(
    projectPath: string,
    filePath: string,
    position?: {
      lineNumber?: number;
      column?: number;
      line?: number;
      character?: number;
    },
  ): Promise<boolean> {
    const normalizedProjectPath = typeof projectPath === 'string' ? projectPath.trim() : '';
    const normalizedFilePath = typeof filePath === 'string' ? filePath.trim() : '';
    if (!normalizedProjectPath || !normalizedFilePath) {
      return Promise.resolve(false);
    }

    const lineNumber = typeof position?.lineNumber === 'number'
      ? position.lineNumber
      : typeof position?.line === 'number'
        ? position.line + 1
        : undefined;
    const column = typeof position?.column === 'number'
      ? position.column
      : typeof position?.character === 'number'
        ? position.character + 1
        : undefined;

    const queryParams: Record<string, string | number> = {
      path: normalizedProjectPath,
      openFile: normalizedFilePath,
    };
    if (typeof lineNumber === 'number' && Number.isFinite(lineNumber) && lineNumber > 0) {
      queryParams['lineNumber'] = lineNumber;
    }
    if (typeof column === 'number' && Number.isFinite(column) && column > 0) {
      queryParams['column'] = column;
    }

    return this.router.navigate(['/main/code-editor'], {
      queryParams,
      replaceUrl: true,
    });
  }

  // 判断某个工具是否打开
  isToolOpen(name: string): boolean {
    return this.openToolList.includes(name) || this.isToolWindowOpen(name);
  }

  turnBottomSider(data = 'default') {
    if (this.terminalIsOpen && this.currentBottomTab === data) {
      // 如果底部面板已经打开且当前选中的就是要打开的tab，则关闭面板
      this.closeTerminal();
    } else if (this.terminalIsOpen) {
      // 如果底部面板已经打开但选中的不是要打开的tab，则切换到指定的tab
      this.switchBottomSiderTab(data);
    } else {
      // 如果底部面板未打开，则打开面板并显示指定的组件
      this.openBottomSider(data);
    }
  }

  // 切换底部面板的tab
  switchBottomSiderTab(data: string) {
    this.currentBottomTab = data;
    if (this.isMainWindow) {
      this.actionSubject.next({ action: 'switch-tab', type: 'bottom-sider', data });
    } else {
      window['iWindow'].send({ to: 'main', data: { action: 'switch-terminal-tab', tab: data } });
    }
  }

  openLog(target?: NoticeLogTarget): void {
    if (!this.isMainWindow && window['iWindow']?.send) {
      void window['iWindow'].send({ to: 'main', data: { action: 'open-notice-log', target } });
      return;
    }
    void this.openBottomSider('log');
    this.actionSubject.next({ action: 'reveal', type: 'log', data: target });
  }

  private async openBottomSider(data: string): Promise<void> {
    this.currentBottomTab = data;
    if (this.isMainWindow) {
      this.actionSubject.next({ action: 'open', type: 'bottom-sider', data });
      this.terminalIsOpen = true;
    } else {
      await window['iWindow'].send({ to: 'main', data: { action: 'open-terminal' } });
    }
  }

  closeTerminal() {
    if (this.isMainWindow) {
      this.actionSubject.next({ action: 'close', type: 'bottom-sider' });
      this.terminalIsOpen = false;
      this.currentBottomTab = '';
    } else {
      window['iWindow'].send({ to: 'main', data: { action: 'close-terminal' } });
    }
  }

  // 更新footer右下角的状态
  updateFooterState(state: ActionState) {
    // 判断当前url是否是main-window
    if (this.isMainWindow || !window['ipcRenderer']?.send) {
      this.stateSubject.next(state);
    } else {
      window['ipcRenderer'].send('state-update', state);
    }
  }

  // 关闭当前窗口
  closeWindow() {
    window['iWindow'].close();
  }


  openFeedback(data?: any) {
    // The existing independent-window host focuses/reuses the same route.
    // Opening the form never submits feedback or uploads an attachment.
    if (typeof window['subWindow']?.open === 'function') {
      this.openWindow({ path: 'feedback', type: 'feedback-open', title: 'aily Feedback',
        data, width: 620, height: 740, minWidth: 520, minHeight: 520, alwaysOnTop: false, windowClass: 'builtin' });
      void this.reportOpenChatIssue().catch(() => undefined);
      return;
    }
    const modalRef = this.modal.create({
      nzTitle: null,
      nzFooter: null,
      nzClosable: false,
      nzCentered: true,
      nzWrapClassName: 'feedback-modal-wrap',
      nzBodyStyle: {
        padding: '0',
      },
      nzContent: FeedbackDialogComponent,
      nzWidth: '520px',
      nzData: data,
    });

    // Start independently of the dialog and its submit/cancel lifecycle.
    void this.reportOpenChatIssue().catch(() => undefined);

    // 处理反馈结果
    modalRef.afterClose.subscribe(result => {
      if (result?.result === 'success') {
        console.log('反馈已提交:', result.data);
      }
    });
  }

  private async reportOpenChatIssue(): Promise<void> {
    const toolId = DEFAULT_AILY_CHAT_SUBAPP_TOOL_ID;
    if (this.childHostRegistry.has(toolId)) {
      await this.childHostRegistry.control(toolId, 'reportIssue');
      return;
    }
    // The existing window command only reaches an already-open detached host.
    const path = this.getToolWindowPath(toolId) || `/child-tool/${toolId}`;
    await window['subWindow']?.command?.(path, { toolId, action: 'reportIssue' });
  }

  private async getFeedbackContext(): Promise<Record<string, unknown>> {
    try {
      const { ProjectService } = await import('@domain/project/public-api');
      const { SerialService } = await import('@domain/device/public-api');
      const project = this.injector.get(ProjectService);
      const unchanged = project.captureCurrentProjectGuard();
      const path = project.currentProjectPath || null;
      const [projectPackage, boardPackageName, boardPackage, logPage] = await Promise.all([
        path ? project.getPackageJson().catch(() => null) : null,
        path ? project.getBoardModule().catch(() => null) : null,
        path ? project.getBoardPackageJson().catch(() => null) : null,
        this.logService.readPage({ mode: 'tail', limit: 500, maxBytes: 128 * 1024 }).catch(() => ({ entries: this.logService.list })),
      ]);
      if (!unchanged()) return { success: false, error: 'Project changed while collecting feedback context' };
      const authState = this.authService.getAuthInitializationState();
      return { success: true, context: {
        projectPath: path, projectPackage, boardPackageName, boardPackage,
        boardName: project.currentBoardConfig?.name || null,
        serialPort: this.injector.get(SerialService).currentPort || null,
        logs: logPage.entries.slice(-500), email: this.authService.currentUser?.email || '',
        accountStatusCode: resolveAccountStatusCode(authState, this.authService.isAuthenticated,
          authState === 'authenticated' ? this.authService.getAuthSnapshot()?.plan : null),
      } };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  openProjectSettings() {
    if (this.projectSettingsOpenSubject.value) return;
    const modalRef = this.modal.create({
      nzTitle: null,
      nzFooter: null,
      nzClosable: false,
      nzBodyStyle: {
        padding: '0',
      },
      nzContent: ProjectSettingDialogComponent,
      nzWidth: '520px',
    });
    this.projectSettingsOpenSubject.next(true);

    modalRef.afterClose.subscribe(() => this.projectSettingsOpenSubject.next(false));
  }

  /** 打开切换开发板弹窗（Header 菜单与 Aily View MCU 节点共用） */
  async openBoardSelector(projectPath?: string): Promise<void> {
    const { ProjectService } = await import('@domain/project/public-api');
    const projectService = this.injector.get(ProjectService);
    const isAilyCode = projectService.isAilyCodeProject();

    // Blockly / Coder 共用 boards.json；工程类型只决定板卡包内使用的模板目录。
    let boardList = this.configService.getBoardListForSelector();
    if (!boardList.length) {
      boardList = await this.configService.loadBoardList();
    }

    if (projectPath && projectService.currentProjectPath !== projectPath) return;
    if (isAilyCode && this.modal.openModals.some(modal => modal.getContentComponent() instanceof BoardSelectorDialogComponent)) return;
    this.modal.create({
      nzTitle: null,
      nzFooter: null,
      nzClosable: false,
      nzBodyStyle: {
        padding: '0',
      },
      nzWidth: '400px',
      nzContent: BoardSelectorDialogComponent,
      nzData: {
        boardList,
        isAilyCode,
      },
    });
  }
}

export interface WindowOpts {
  /** 子窗口业务标识，如 settings-open / project-new，与 preload 路由一致 */
  type?: string;
  path: string;
  data?: any;
  title?: string;
  /** 全局置顶；普通独立窗口应保持 false，由用户焦点决定窗口层级。 */
  alwaysOnTop?: boolean;
  width?: number;
  height?: number;
  /** 窗口可缩放下限；内置窗口和子应用窗口仍受宿主基础下限保护。 */
  minWidth?: number;
  minHeight?: number;
  /** 窗口来源类型，用于宿主尺寸和行为策略；两类独立窗均保持正常顶层窗口语义。 */
  windowClass?: 'builtin' | 'subapp';
  x?: number;
  y?: number;
  displayId?: string | number;
  relativeToDisplay?: boolean;
  clampToWorkArea?: boolean;
  /** 复用现有窗口时，是否应用本次携带的位置与尺寸。 */
  applyInitialBounds?: boolean;
}

export interface ToolOpts {
  type: string;
  data: string;
  title?: string;
}

export interface ActionState {
  /** Scoped clears cannot dismiss another operation's footer status. */
  owner?: string;
  text: string;
  desc?: string;
  state?: 'done' | 'doing' | 'error' | 'warn' | 'loading' | string,
  color?: string;
  icon?: string;
  timeout?: number;
}
