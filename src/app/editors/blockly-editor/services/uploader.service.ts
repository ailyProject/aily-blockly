import { Injectable, inject } from "@angular/core";
import { Observable } from 'rxjs';
import { TranslateService } from '@ngx-translate/core';
import { ProjectService } from "@domain/project/public-api";
import { assertBlocklyBuildSource } from './blockly-build-source';

import {
  SerialService,
  BleOtaProgress,
  UploaderBleService,
  resolveUploadRecoveryPolicy,
  type FirmwareUploadOptions,
  type UploadRecoveryPolicy,
  type UploadDispatchGuard,
  uploadRefused,
  retryFirmwareChanged,
  assertSerialRetryDevice,
  captureSerialUploadDevice,
  getLinkUploadParam,
  isSerialPortOpenBusy,
  reportsFirmwareWrite,
  serialUploadConflict,
  throwIfUploadCancelled,
  uploadCancellation,
  UPLOAD_TIMEOUT,
} from '@domain/device/public-api';

import { NzMessageService } from "ng-zorro-antd/message";
import { _BuilderService } from "./builder.service";
import { BuilderService as HostBuilderService, ProbeRsService, isSharedBuildExecution, requirePreparedBuildExecution, resolveCurrentBuildExecution, type ResolvedBuildExecution, type SharedBuildExecution } from "@domain/build/public-api";
import { NoticeService, ActionState, ActionService, WorkflowService, ProcessState } from '@core/app-shell/public-api';
import { NzModalService } from "ng-zorro-antd/modal";
import { isCmdTerminalOutput, CmdOutput, CmdService, LogService } from '@core/platform/public-api';
import { NpmService } from "@domain/dependencies/public-api";
import { BlocklyService } from "./blockly.service";
import { appendProjectLog, type ProjectLogLevel } from '../../../utils/project-log.utils';

interface NetworkOtaUploadTarget {
  id?: string;
  name?: string;
  host: string;
  port: number;
  username: string;
  password: string;
  uploadPath: string;
  ssl?: boolean;
  timeoutMs?: number;
}

interface Esp32UploadProgressState {
  expectedFiles: number;
  currentFileIndex: number;
  completedFiles: number;

  eraseRegionSizes: number[];

  currentFileBytes: number;
  currentFileStartAddress: number | null;
  incremental: boolean;
}

interface UploadActionState extends ActionState {
  resourceRecovery?: UploadRecoveryPolicy;
  firmwareBackend?: 'local' | 'cloud';
  firmwareBuildRequestId?: string;
  selectedPort?: { type: 'serial'; name: string };
}

type FirmwareUploadRequest = FirmwareUploadOptions & {
  projectPath: string;
  port: string;
};

function mapLogStateToLevel(state?: string): ProjectLogLevel {
  switch ((state || '').toLowerCase()) {
    case 'error':
      return 'ERROR';
    case 'doing':
      return 'DEBUG';
    default:
      return 'INFO';
  }
}

@Injectable({ providedIn: 'root' })

export class _UploaderService {
  private translate = inject(TranslateService);
  private readonly probeRs = inject(ProbeRsService);

  constructor(
    private projectService: ProjectService,
    private serialService: SerialService,
    private message: NzMessageService,
    private _builderService: _BuilderService,
    private hostBuilderService: HostBuilderService,
    private noticeService: NoticeService,
    private modal: NzModalService,
    private cmdService: CmdService,
    private logService: LogService,
    private npmService: NpmService,
    private actionService: ActionService,
    private blocklyService: BlocklyService,
    private workflowService: WorkflowService,
    private uploaderBleService: UploaderBleService
  ) { }

  uploadInProgress = false;
  private streamId: string | null = null;
  private uploadCompleted = false;
  private isErrored = false;
  private processExitCode: number | null = null; // 记录进程退出码
  cancelled = false;
  private coderBuildActive = false;
  // 这是云产物的本地烧录请求号；串口与烧录子进程始终由本机主进程管理。
  private activeCloudUploadId: string | null = null;
  private cloudUploadFirmwarePath: string | null = null;
  // 覆盖编译、工具准备及本机烧录的整个云产物上传流程，取消前半程也必须等旧流程退出。
  private cloudUploadInProgress = false;
  private activeUpload?: {
    controller: AbortController;
    started: boolean;
    projectPath: string;
    logCurrent?: () => boolean;
    dispatchGuard?: UploadDispatchGuard;
    transferUnconfirmed?: boolean;
    assertFirmwareCurrent?: () => Promise<void>;
    deadline?: ReturnType<typeof setTimeout>;
    stopping?: Promise<unknown>;
    cleanupUnconfirmed?: boolean;
  };
  private initialized = false; // 防止重复初始化

  // 定义正则表达式，匹配常见的进度格式
  progressRegexPatterns = [

    // Writing | ################################################## | 78% 0.12s
    /\|\s*#+\s*\|\s*\d+%.*$/,
    // [==============================] 84% (11/13 pages)
    /\[\s*={1,}>*\s*\]\s*\d+%.*$/,
    // Writing | ████████████████████████████████████████████████▉  | 98% 
    /\|\s*\d+%\s*$/,
    // Writing at 0x00a2b8d7 [============================> ]  97.1% 196608/202563 bytes...
    /Writing\s+at\s+0x[0-9a-f]+\s+\[.*?\]\s+(\d+(?:\.\d+)?)%/i,
    // Writing at 0x0005446e... (18 %)
    // Writing at 0x0002d89e... (40 %)
    // Writing at 0x0003356b... (50 %)
    /Writing\s+at\s+0x[0-9a-f]+\.\.\.\s+\(\d+\s*%\)/i,
    // Wrote and verified address 0x08001700 (79.31%)
    /Wrote\s+and\s+verified\s+address\s+0x[0-9a-f]+\s+\((\d+(?:\.\d+)?)%\)/i,
    // stc-cli (STC32): Writing...  50% (93440/186880 bytes)
    // 限定完整写入格式，避免将其他工具的普通百分比日志识别为上传进度。
    /^Writing\.\.\.\s+(\d+(?:\.\d+)?)\s*%\s+\(\d+\/\d+\s+bytes\)$/i,
    // 或者只是数字+百分号（例如：[====>    ] 70%）
    /\b(\d+(?:\.\d+)?)%\b/,
    // 70% 13/18
    /^(\d+)%\s+\d+\/\d+/,
    // 标准格式：数字%（例如：70%）
    /(?:进度|Progress)[^\d]*?(\d+)%/i,
    // 带空格的格式（例如：70 %）
    /(?:进度|Progress)[^\d]*?(\d+)\s*%/i,
  ];

  init() {
    if (this.initialized) {
      console.warn('_UploaderService 已经初始化过了，跳过重复初始化');

      return;
    }

    this.initialized = true;

    this.actionService.listen('upload-begin', async (action) => {
      try {
        const prepared = action.payload?.preparedFirmware || action.payload?.reuseCloudFirmware || action.payload?.reuseExistingFirmware || action.payload?.expectedArtifactId
          ? action.payload : undefined;
        const result = await this.upload(prepared, action.payload?.signal, action.payload?.dispatchGuard);

        return { success: true, result };
      } catch (msg) {
        return { success: false, result: msg };
      }
    }, 'uploader-upload-begin');

    this.actionService.listen('upload-cancel', (action) => {
      this.cancel();
    }, 'uploader-upload-cancel');
    
    // 监听 softdevice 烧录请求
    this.actionService.listen('flash-softdevice', async (action) => {
      try {
        const { softdeviceName, serialPort } = action.payload;
        const result = await this.flashSoftdevice(softdeviceName, serialPort);

        return { success: result.success, result };
      } catch (error: any) {
        return { success: false, result: { success: false, message: error.message || this.uploadT('SOFTDEVICE_FLASH_FAILED_SHORT') } };
      }
    }, 'uploader-flash-softdevice');
  }

  destroy() {
    console.log("_UploaderService destroy");
    this.actionService.unlisten('uploader-upload-begin');
    this.actionService.unlisten('uploader-upload-cancel');
    this.actionService.unlisten('uploader-flash-softdevice');

    this.initialized = false; // 重置初始化状态
  }

  /**
   * 安全的通知更新方法
   * 在取消状态下阻止所有非取消相关的UI更新
   */
  private safeUpdateNotice(config: any) {
    // 如果已取消，只允许更新为取消状态
    if (this.cancelled) {
      if (config.state === 'warn' && config.isCancellationNotice) {
        this.noticeService.update(config);
      }

      // 其他所有更新都被忽略
      return;
    }
    
    // 正常状态下直接更新
    this.noticeService.update(config);
  }

  // ESP32 upload progress helpers.
  private clampProgress(value: number): number {
    if (!Number.isFinite(value)) return 0;

    return Math.max(0, Math.min(100, Math.floor(value)));
  }

  private parseEsp32FlashFileCount(line: string): number {
    if (!/\bwrite[-_]?flash\b/i.test(line)) return 0;

    const matches = line.match(/\b0x[0-9a-f]+\b\s+(?:"[^"]+\.(?:bin|hex|eep|img|uf2)"|\S+\.(?:bin|hex|eep|img|uf2))/gi);

    return matches?.length || 0;
  }

  private parseEsp32EraseRegionSize(line: string): number | null {
    const match = line.match(/Flash will be erased from 0x([0-9a-f]+) to 0x([0-9a-f]+)/i);

    if (!match) return null;

    const start = parseInt(match[1], 16);
    const end = parseInt(match[2], 16);

    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;

    return end - start + 1;
  }

  private parseEsp32CompressedSize(line: string): { originalBytes: number; compressedBytes: number } | null {
    const match = line.match(/^Compressed\s+(\d+)\s+bytes\s+to\s+(\d+)\.\.\./i);

    if (!match) return null;

    return {
      originalBytes: parseInt(match[1], 10),
      compressedBytes: parseInt(match[2], 10),
    };
  }

  private startEsp32FlashFile(state: Esp32UploadProgressState, currentFileBytes = 0): void {
    if (state.currentFileIndex >= 0) {
      state.completedFiles = Math.max(state.completedFiles, state.currentFileIndex + 1);
    }

    state.currentFileIndex += 1;

    if (state.expectedFiles > 0) {
      state.currentFileIndex = Math.min(state.currentFileIndex, state.expectedFiles - 1);
      state.completedFiles = Math.min(state.completedFiles, state.expectedFiles);
    }

    state.currentFileBytes = Math.max(0, currentFileBytes);
    state.currentFileStartAddress = null;
    state.incremental = false;
  }

  private completeEsp32FlashFile(state: Esp32UploadProgressState): number | null {
    if (state.expectedFiles <= 0 || state.currentFileIndex < 0) return null;

    state.completedFiles = Math.min(
      state.expectedFiles,
      Math.max(state.completedFiles, state.currentFileIndex + 1)
    );

    if (state.eraseRegionSizes.length === state.expectedFiles) {
      const totalBytes = state.eraseRegionSizes.reduce((sum, size) => sum + size, 0);

      const completedBytes = state.eraseRegionSizes
        .slice(0, Math.min(state.completedFiles, state.eraseRegionSizes.length))
        .reduce((sum, size) => sum + size, 0);

      state.currentFileBytes = 0;

      if (totalBytes > 0) {
        return this.clampProgress((completedBytes / totalBytes) * 100);
      }
    }

    const weightedProgress = this.clampProgress((state.completedFiles / state.expectedFiles) * 100);

    state.currentFileBytes = 0;

    return weightedProgress;
  }

  private isUploadErrorLine(line: string): boolean {
    return /error\s*:|\bfailed\b|\bfatal\b[^\r\n]*\berror\b|\berror\b[^\r\n]*\bfatal\b|can't open device|could not open port/i.test(line);
  }

  private calculateEsp32FlashProgress(state: Esp32UploadProgressState, rawProgress: number): number {
    const regionProgress = this.clampProgress(rawProgress);

    if (state.expectedFiles <= 0 || state.currentFileIndex < 0) {
      return regionProgress;
    }

    if (state.eraseRegionSizes.length === state.expectedFiles) {
      const fallbackBytes = state.currentFileBytes || state.eraseRegionSizes[state.currentFileIndex] || 1;
      const totalBytes = state.eraseRegionSizes.reduce((sum, size) => sum + size, 0);

      const completedBytes = state.eraseRegionSizes
        .slice(0, Math.min(state.completedFiles, state.eraseRegionSizes.length))
        .reduce((sum, size) => sum + size, 0);

      const currentRegionBytes = state.eraseRegionSizes[state.currentFileIndex] || fallbackBytes;

      if (totalBytes > 0) {
        const overallProgress = ((completedBytes + currentRegionBytes * (regionProgress / 100)) / totalBytes) * 100;

        return this.clampProgress(Math.min(99, overallProgress));
      }
    }

    const completedFiles = Math.min(state.completedFiles, state.expectedFiles);
    const overallProgress = ((completedFiles + regionProgress / 100) / state.expectedFiles) * 100;

    return this.clampProgress(Math.min(99, overallProgress));
  }

  private appendUploadLog(message: string, level: ProjectLogLevel = 'INFO'): void {
    const active = this.activeUpload;
    try {
      // A stale callback must not create .log at a moved or replaced path.
      if (active && !active.logCurrent?.()) return;
      appendProjectLog(active?.projectPath ?? this.projectService.currentProjectPath, 'upload', level, message);
    } catch (error) {
      // A missing or read-only directory must not strand a pending upload receipt.
      console.warn('Unable to record upload log', error);
    }
  }

  // 添加这个错误处理方法
  private handleUploadError(errorMessage: string, title = this.uploadT('FAILED_TITLE'), details?: string) {
    // console.error("handle errror: ", errorMessage);
    const cleanDetailMessage = (details || errorMessage || '').toString().trim();

    this.appendUploadLog(cleanDetailMessage || errorMessage, 'ERROR');

    this.noticeService.update({
      title: title,
      text: errorMessage,
      detail: cleanDetailMessage,
      state: 'error',
      setTimeout: 600000
    });

    this.cmdService.kill(this.streamId || '');

    this.isErrored = true;
    this._builderService.isUploading = false;
  }

  private async verifyFirmware<T>(verify: () => Promise<T>): Promise<T> {
    const started = performance.now();
    const active = this.activeUpload;
    // Avoid flashing a notice for a quick cache miss. Never dismiss a newer
    // notice or let an old stop button cancel the next upload.
    const notice = {
      projectPath: this.projectService.currentProjectPath,
      title: this.uploadT('UPLOADING_TITLE'), text: this.uploadT('CHECKING_FIRMWARE'),
      state: 'doing' as const, showProgress: false, setTimeout: 0,
      stop: () => { if (this.activeUpload === active) this.cancel(); },
    };
    const timer = setTimeout(() => this.safeUpdateNotice(notice), 100);
    try {
      active?.controller.signal.throwIfAborted();
      const result = await verify();
      active?.controller.signal.throwIfAborted();
      return result;
    } finally {
      clearTimeout(timer);
      if (this.noticeService.data === notice) this.noticeService.clear();
      console.info('[upload] verifyFirmware', { durationMs: Math.round(performance.now() - started) });
    }
  }

  private uploadErrorText(error: any): string {
    if (error?.code === 'BUILD_BOOT_ID_UNAVAILABLE') return this.translate.instant('BLOCKLY_EDITOR.BUILD.BOOT_ID_UNAVAILABLE');
    if (error?.code === 'BUILD_SOURCE_STALE') return this.translate.instant(`BLOCKLY_EDITOR.BUILD.SOURCE_STALE.${error.sourceReason || 'unknown'}`);
    return error?.message || this.uploadT('FAILED_TITLE');
  }

  async upload(prepared?: FirmwareUploadRequest, signal?: AbortSignal, dispatchGuard?: UploadDispatchGuard): Promise<UploadActionState> {
    throwIfUploadCancelled(signal);
    if (this.activeUpload || this.uploadInProgress || this.cloudUploadInProgress) {
      throw { state: 'warn', text: this.uploadT('BUSY_UPLOADING'), uploadStarted: false, uploadOutcome: 'not-started' };
    }
    assertBlocklyBuildSource(this.projectService, 'upload');

    this.isErrored = false;
    this.cancelled = false;
    this.uploadCompleted = false;
    this.processExitCode = null; // 重置进程退出码
    this.streamId = null;
    this['shouldKillImmediately'] = false;
    this.uploadInProgress = true; // 立即设置为true，使取消功能生效
    const active: NonNullable<_UploaderService['activeUpload']> = {
      controller: new AbortController(), started: false, projectPath: this.projectService.currentProjectPath, dispatchGuard,
    };
    this.activeUpload = active;
    const forwardCancellation = () => this.cancel(signal?.reason);
    signal?.addEventListener('abort', forwardCancellation, { once: true });
    let resourceRecovery: UploadRecoveryPolicy | undefined;
    let backendOperation: ReturnType<ProjectService['beginBuildBackendOperation']> | undefined;
    let cloudLocalUpload: any;
    let disposeCloudInvalidation: (() => void) | undefined;
    let selectedFirmware: Pick<UploadActionState, 'firmwareBackend' | 'firmwareBuildRequestId' | 'selectedPort'> | undefined;

    return new Promise<UploadActionState>(async (resolve, reject) => {
      try {
        // 烧录全过程绑定项目、后端和依赖会话，切换项目或设置后不能继续烧录旧固件。
        const projectPath = this.projectService.currentProjectPath;
        const initialCloud = this.projectService.isCloudBuild();
        let cloud = initialCloud;

        backendOperation = this.projectService.beginBuildBackendOperation(projectPath);
        this.cloudUploadInProgress = cloud;
        const dependencySession = this.projectService.getProjectDependencySession(projectPath);
        const activationCurrent = this.projectService.captureCurrentProjectGuard();
        active.logCurrent = activationCurrent;
        dispatchGuard?.assertCurrent();
        await this.projectService.requireBoardBuildAccess(projectPath, activationCurrent);
        throwIfUploadCancelled(signal);
        const firmware = prepared?.preparedFirmware;
        const reuseCloud = prepared?.reuseCloudFirmware === true;
        const expectedArtifactId = prepared?.expectedArtifactId;

        const assertContext = () => {
          if (!active.started) dispatchGuard?.assertCurrent();
          if (this.cancelled || !activationCurrent() || this.projectService.currentProjectPath !== projectPath
              || (initialCloud && !backendOperation.local) !== this.projectService.isCloudBuild()) {
            const reason = this.projectService.currentProjectPath !== projectPath || !activationCurrent() ? 'project' : 'settings';
            throw Object.assign(new Error(this.translate.instant(`BLOCKLY_EDITOR.BUILD.SOURCE_STALE.${reason}`)),
              { code: 'PROJECT_UPLOAD_CONTEXT_CHANGED' });
          }

          if (!active.started) assertBlocklyBuildSource(this.projectService, 'upload');
          if (initialCloud || cloud) this.projectService.assertProjectDependencySession(dependencySession);

          if (prepared && (prepared.projectPath !== projectPath || prepared.port !== this.serialService.currentPort
            || this.projectService.isAilyCodeProject(projectPath))) {
            throw Object.assign(new Error('Prepared firmware upload no longer owns the requested project and port.'),
              { code: 'PREPARED_FIRMWARE_UNAVAILABLE' });
          }
        };

        // 重置ESP32上传状态，防止进度累加
        const esp32UploadState: Esp32UploadProgressState = {
          expectedFiles: 0,
          currentFileIndex: -1,
          completedFiles: 0,
          eraseRegionSizes: [],
          currentFileBytes: 0,
          currentFileStartAddress: null,
          incremental: false
        };

        // 先判断当前是否处于编译状态
        if (this.workflowService.currentState === ProcessState.BUILDING) {
          const message = this.uploadT('BUILDING_RETRY_LATER');

          // 尚未取得上传流程所有权，拒绝时立即撤销入口标记，避免本地模式后续上传被误判为重入。
          this.uploadInProgress = false;

          this.message.warning(message);
          reject({ state: 'warn', text: message });

          return;
        }

        // 提前捕获串口号，避免 build 期间设备重新插拔导致端口变化的竞态条件
        const capturedSerialPort = this.serialService.currentPort;
        const capturedPortInfo = this.serialService.currentPortInfo;
        const capturedDevice = captureSerialUploadDevice(capturedSerialPort, capturedPortInfo);
        let verifiedBuild: Record<string, string> | undefined;

        if (expectedArtifactId !== undefined) {
          if (typeof expectedArtifactId !== 'string' || !/^[a-f0-9]{64}$/.test(expectedArtifactId)
            || this.projectService.isAilyCodeProject(projectPath)
            || !['serial', 'debugger'].includes(capturedPortInfo?.type || 'serial')) {
            throw new Error('SIMULATION_UPLOAD_UNSUPPORTED: Bound Artifact upload requires Blockly and a serial port or debug probe.');
          }

          this._builderService.isUploading = true;

          await this._builderService.waitForUploadPreprocess(() => this.cancelled);

          const verification = await window['ipcRenderer'].invoke('build-delivery-query', { projectPath, expectedArtifactId });

          if (verification?.status !== 'source-current' || verification.verifiedBuild?.artifactId !== expectedArtifactId) {
            throw new Error('SIMULATION_UPLOAD_STALE: Rebuild and rerun simulation before uploading.');
          }

          verifiedBuild = verification.verifiedBuild;
        }

        if (!capturedSerialPort) {
          this.uploadInProgress = false;

          const message = this.uploadT('SELECT_PORT_MESSAGE');

          this.handleUploadError(message, this.uploadT('SELECT_PORT_TITLE'));
          reject({ state: 'error', text: message });

          return;
        }

        const boardJson = await this.projectService.getBoardJson();
        let verifiedExecution: ResolvedBuildExecution | undefined;
        let assertFirmwareSourceCurrent: (() => void | Promise<void>) | undefined;

        const captureExecution = window['builder']?.sharedBuildExecutionVersion === 1
          || (window['builder']?.isolatedBuildExecutionVersion === 1 && window['builder'].resolveBuildExecutionInWorker)
          ? (execution: ResolvedBuildExecution) => { verifiedExecution = execution; } : undefined;

        // A local build retires the prior cloud result. The receipt selects a
        // candidate; the active source and firmware checks below authorize reuse.
        const cloudBuild = window['cloudBuild'];
        const hasCloudCandidate = cloudBuild?.hasUploadCandidate ?? cloudBuild?.hasArtifact;

        const cloudCandidate = reuseCloud || (!firmware && (hasCloudCandidate
          ? await hasCloudCandidate({ projectPath }) : initialCloud));

        const candidateBackend = cloudCandidate ? 'cloud' : 'local';

        const findReusableFirmware = async (verify: (backend: 'cloud' | 'local') => Promise<boolean>) => {
          if (await verify(candidateBackend)) return candidateBackend;

          // An active cloud record is only a hint. A stale cloud result must
          // not hide a verified local result for the current source.
          if (candidateBackend === 'cloud' && !reuseCloud && await verify('local')) return 'local';
        };
        const verifyBlocklyFirmware = (backend: 'cloud' | 'local') => this.verifyFirmware(() =>
          this._builderService.canReuseBuildForUpload(() => this.cancelled, captureExecution, backend,
            assertFresh => { assertFirmwareSourceCurrent = assertFresh; }, active.controller.signal));
        active.assertFirmwareCurrent = async () => {
          await assertFirmwareSourceCurrent?.();
          assertContext();
        };
        const selectReusableFirmware = (backend: 'cloud' | 'local') => {
          cloud = backend === 'cloud';

          if (!cloud && initialCloud) backendOperation.useLocal();

          this.cloudUploadInProgress = cloud;
        };

        assertContext();

        if (prepared && !verifiedBuild) {
          this._builderService.isUploading = true;

          const reusableBackend = await findReusableFirmware(verifyBlocklyFirmware);

          if (!reusableBackend) {
            if (dispatchGuard?.retry) throw retryFirmwareChanged();
            const message = 'No verified firmware matches the current Blockly project.';

            throw Object.assign(new Error(message), {
              code: prepared.reuseExistingFirmware ? 'PROJECT_REUSABLE_FIRMWARE_REQUIRED' : 'BUILD_ARTIFACT_STALE',
            });
          }

          assertContext();
          selectReusableFirmware(reusableBackend);

          selectedFirmware = {
            firmwareBackend: reusableBackend,
            ...(firmware || verifiedExecution
              ? { firmwareBuildRequestId: firmware?.buildRequestId ?? verifiedExecution?.buildRequestId } : {}),
          };
        }

        const isDebuggerUpload = capturedPortInfo?.type === 'debugger';
        const debuggerUploadParam = getLinkUploadParam(boardJson);

        if (isDebuggerUpload && !debuggerUploadParam) {
          this.uploadInProgress = false;
          this._builderService.isUploading = false;

          const message = this.uploadT('MISSING_DEBUGGER_UPLOAD_PARAM');

          this.handleUploadError(message, this.uploadT('FAILED_TITLE'));


          reject({ state: 'error', text: message });

          return;
        }

        if (capturedPortInfo?.type === 'network-ota' && !await this.canUseWifiOta()) {
          this.uploadInProgress = false;
          this._builderService.isUploading = false;

          const message = this.networkT('MISSING_DEPENDENCY');

          this.handleUploadError(message, this.networkT('UPLOAD_FAILED_TITLE'), message);
          reject({ state: 'error', text: message });

          return;
        }

        if (capturedPortInfo?.type === 'ble') {
          try {
            await this.uploaderBleService.authorizeDevice(capturedSerialPort, progress => {
              if (this.cancelled) return;

              this.noticeService.update({
                title: this.t('UPLOADING_TITLE'),
                text: progress.text || this.t('CONFIRMING_DEVICE'),
                state: 'doing',
                progress: Math.max(0, Math.min(100, Math.floor(progress.progress || 0))),
                setTimeout: 0,
                stop: () => { this.cancel(); }
              });
            }, capturedPortInfo?.text || capturedPortInfo?.name);
          } catch (error) {
            this.uploadInProgress = false;
            this._builderService.isUploading = false;

            const message = error?.message || error?.text || this.t('UPLOAD_FAILED_FALLBACK');

            this.handleUploadError(message, this.t('UPLOAD_FAILED_TITLE'), message);
            reject({ state: 'error', text: message });

            return;
          }
        }

        // 第一步：检查是否需要编译。Coder 页面没有 Blockly workspace，
        // 但仍复用后续同一套板卡上传脚本、进度、错误和资源恢复流程；
        // 唯一差异是从 package.json.entry 构建并使用 Coder 的实际产物目录。
        const isAilyCodeProject = this.projectService.isAilyCodeProject(projectPath);
        const verifyLocalCoderBuild = isAilyCodeProject && !!window['builder']?.canReuseCoderUpload;
        let buildPath: string;
        let sharedExecution: SharedBuildExecution | undefined;

        assertContext();

        if (verifiedBuild) {
          const execution = await this.verifyFirmware(() => resolveCurrentBuildExecution(projectPath, active.controller.signal));
          await active.assertFirmwareCurrent();

          buildPath = execution?.buildPath ?? window['path'].join(projectPath, '.build');
          if (isSharedBuildExecution(execution)) sharedExecution = execution;
        } else if (firmware) {
          const execution = await this.verifyFirmware(() => requirePreparedBuildExecution(projectPath, firmware, active.controller.signal));
          await active.assertFirmwareCurrent();
          buildPath = execution.buildPath;

          if (captureExecution && (verifiedExecution?.buildRequestId !== execution.buildRequestId
            || verifiedExecution?.inputDigest !== execution.inputDigest)) {
            throw Object.assign(new Error('Prepared firmware changed during verification.'), { code: 'BUILD_ARTIFACT_STALE' });
          }

          if (isSharedBuildExecution(execution)) {
            if (verifiedExecution?.executionId !== execution.executionId) {
              throw Object.assign(new Error('Prepared firmware changed during verification.'), { code: 'BUILD_ARTIFACT_STALE' });
            }

            sharedExecution = execution;
          }
        } else if (isAilyCodeProject) {
          let compiling = false;
          try {
            this.coderBuildActive = true;

            const reusableBackend = await this.verifyFirmware(() => findReusableFirmware(async backend =>
              (backend === 'cloud' || verifyLocalCoderBuild)
              && await this.hostBuilderService.canReuseBuildForUpload(projectPath, () => this.cancelled, backend)));

            assertContext();

            if (reusableBackend) {
              selectReusableFirmware(reusableBackend);
            } else {
              if (dispatchGuard?.retry) throw retryFirmwareChanged();
              if (this.projectService.isCoderProjectContext && this.projectService.getProjectDependencyStatus(projectPath) === 'idle') {
                const ready = await this.npmService.ensureProjectAndBoardDeps(projectPath, undefined, dependencySession);

                assertContext();

                if (!ready) throw new Error(this.translate.instant('NPM.DEPS_RETRY_REQUIRED'));
              }
              compiling = true;
              const buildResult = await this.hostBuilderService.build(projectPath);
              compiling = false;

              console.log('Coder build result:', buildResult);
              assertContext();

              cloud = initialCloud && !backendOperation.local;

              if ((cloud || verifyLocalCoderBuild)
                && !await this.hostBuilderService.canReuseBuildForUpload(projectPath, () => this.cancelled, cloud ? 'cloud' : 'local')) {
                throw new Error('BUILD_SOURCE_STALE: Coder inputs changed during compilation; build again before upload.');
              }
            }

            buildPath = cloud ? '' : await this.projectService.getBuildPath();

            assertContext();

            if (!cloud && (!buildPath || !window['fs'].existsSync(buildPath))) {
              throw new Error(`Coder build output directory does not exist: ${buildPath || '(empty)'}`);
            }
          } catch (error) {
            this.uploadInProgress = false;

            if (this.cancelled) {
              this.noticeService.update({
                title: this.uploadT('BUILD_CANCELLED'),
                text: this.uploadT('BUILD_CANCELLED'),
                state: 'warn',
                setTimeout: 55000,
                isCancellationNotice: true
              });

              reject({ state: 'warn', text: this.uploadT('BUILD_CANCELLED') });

              return;
            }

            // A validation or context failure is an upload refusal, not a compiler diagnostic.
            if (error?.code === 'PROJECT_UPLOAD_CONTEXT_CHANGED' || error?.uploadStarted === false) throw error;
            assertContext();
            if (!compiling) throw error;
            const buildErrorDetails = (error?.fullStdErr || error?.text || error?.message || error || '').toString();
            const message = this.uploadT('BUILD_FAILED_CHECK_CODE');

            this.handleUploadError(message, this.uploadT('BUILD_FAILED_TITLE'), buildErrorDetails);
            reject({ state: 'error', text: message });

            return;
          } finally {
            this.coderBuildActive = false;
          }
        } else {
          this._builderService.isUploading = true;

          if (this._builderService.isPreprocessing()) {
            this.safeUpdateNotice({
              title: this.translate.instant('BLOCKLY_EDITOR.BUILD.PREPARING_TITLE'),
              text: this.translate.instant('BLOCKLY_EDITOR.BUILD.PRECOMPILE_RUNNING'),
              state: 'doing', setTimeout: 0, stop: () => this.cancel(),
            });
          }

          await this._builderService.waitForUploadPreprocess(() => this.cancelled);
          assertContext();

          const reusableBackend = prepared ? undefined : await findReusableFirmware(verifyBlocklyFirmware);

          assertContext();

          if (reusableBackend) selectReusableFirmware(reusableBackend);

          if (!prepared && !reusableBackend) {
            if (dispatchGuard?.retry) throw retryFirmwareChanged();
            try {
              const buildResult = await this._builderService.build();

              console.log("build result:", buildResult);
              assertContext();

              cloud = initialCloud && !backendOperation.local;

              // The editor may have changed while the compiler was running.
              // Never upload that older firmware automatically after a build.
              if ((cloud || window['builder']?.canReuseBlocklyUpload)
                && !await verifyBlocklyFirmware(cloud ? 'cloud' : 'local')) {
                throw new Error('BUILD_SOURCE_STALE: Project inputs or firmware changed during compilation; build again before upload.');
              }

              if ((verifiedExecution?.layout === 'shared' || verifiedExecution?.isolatedRecovery)
                && buildResult.buildInput?.executionId !== verifiedExecution.executionId) {
                throw new Error('BUILD_ARTIFACT_STALE: Another build replaced the requested firmware.');
              }

              // 编译成功，继续上传流程
            } catch (error) {
              this.uploadInProgress = false; // 重置状态
              this._builderService.isUploading = false;

              // 检查编译是否被取消
              if (this._builderService.cancelled || this.cancelled) {
                this.noticeService.update({
                  title: this.uploadT('BUILD_CANCELLED'),
                  text: this.uploadT('BUILD_CANCELLED'),
                  state: 'warn',
                  setTimeout: 55000,
                  isCancellationNotice: true
                });

                reject({ state: 'warn', text: this.uploadT('BUILD_CANCELLED') });

                return;
              } else {
                if (error?.code === 'PROJECT_UPLOAD_CONTEXT_CHANGED' || error?.uploadStarted === false) throw error;
                const buildErrorDetails = (error?.fullStdErr || error?.text || error?.message || error || '').toString();

                // The cloud build already reported its cause and owns the explicit local retry.
                if (initialCloud && this.noticeService.data?.state === 'error' && this.noticeService.data.onRetryLocally) {
                  this.appendUploadLog(buildErrorDetails, 'ERROR');

                  this.isErrored = true;

                  reject(error);

                  return;
                }
                const inputFailure = error?.code === 'BUILD_BOOT_ID_UNAVAILABLE' || error?.code === 'BUILD_SOURCE_STALE'
                  || error?.code === 'PROJECT_LOAD_FAILED';
                const message = inputFailure ? this.uploadErrorText(error) : this.uploadT('BUILD_FAILED_CHECK_CODE');
                this.handleUploadError(message, this.uploadT('BUILD_FAILED_TITLE'), buildErrorDetails);
                reject({ state: 'error', text: message,
                  ...(inputFailure ? { code: error.code, uploadStarted: false, uploadOutcome: 'not-started' } : {}) });

                return;
              }
            }

            // 检查编译是否成功
            if (!this._builderService.passed) {
              this.uploadInProgress = false; // 重置状态

              const message = this.uploadT('BUILD_FAILED_CHECK_CODE');

              this.handleUploadError(message, this.uploadT('BUILD_FAILED_TITLE'), this.uploadT('BUILD_FAILED_NO_ARTIFACT'));
              reject({ state: 'error', text: message });

              return;
            }
          }

          if (!cloud && captureExecution) {
            if (!verifiedExecution) throw new Error('BUILD_ARTIFACT_STALE: No verified current build execution; build again.');

            buildPath = verifiedExecution.buildPath;

            if (isSharedBuildExecution(verifiedExecution)) sharedExecution = verifiedExecution;
          } else {
            buildPath = cloud ? '' : await this._builderService.getCurrentBuildPath(active.controller.signal);
          }

          assertContext();
        }

        if (cloud) {
          assertContext();

          const portType = ['ble', 'network-ota', 'debugger'].includes(capturedPortInfo?.type)
            ? capturedPortInfo.type : 'serial';

          const uploadMode = await this.prepareCloudUploader(assertContext, portType);

          if (uploadMode === 'cloud-recipe') {
            const requestId = `cloud-local-upload-${crypto.randomUUID()}`;
            this.activeCloudUploadId = requestId;
            cloudLocalUpload = await window['cloudBuild'].prepareArtifactUpload({ requestId, projectPath, portType });

            assertContext();

            buildPath = cloudLocalUpload.buildPath;

            const primary = cloudLocalUpload.uploadArtifactInventory?.primary;

            this.cloudUploadFirmwarePath = typeof primary === 'string' && /\.bin$/i.test(primary)
              ? window['path'].join(buildPath, primary) : null;

            disposeCloudInvalidation = window['cloudBuild'].onProgress((event: any) => {
              if (event?.requestId === requestId && event.stage === 'upload-invalidated' && !this.cancelled) this.cancel();
            });
          } else if (capturedPortInfo?.type && capturedPortInfo.type !== 'serial') {
            throw new Error('This older cloud result requires a physical serial upload. Recompile to receive its cloud-resolved Windows upload configuration.');
          }

          assertContext();

          // 下载烧录工具后再次核对源码身份；主进程在真正烧录前还会检查签名与文件内容。
          if (!await window['cloudBuild'].artifactPath({ projectPath })) throw new Error('BUILD_SOURCE_STALE: Cloud firmware is no longer current.');

          assertContext();
        }
        
        if (assertFirmwareSourceCurrent) {
          await assertFirmwareSourceCurrent();
          assertContext();
        }

        selectedFirmware ??= {
          firmwareBackend: cloud ? 'cloud' : 'local',
          ...(verifiedExecution?.buildRequestId ? { firmwareBuildRequestId: verifiedExecution.buildRequestId } : {}),
          ...(verifyLocalCoderBuild && !cloud && (capturedPortInfo?.type || 'serial') === 'serial'
            ? { selectedPort: { type: 'serial', name: capturedSerialPort } } : {}),
        };

        dispatchGuard?.selectFirmware?.(cloud ? 'cloud' : 'local', selectedFirmware.firmwareBuildRequestId);

        // 检查是否在编译期间被取消
        if (this.cancelled) {
          this.uploadInProgress = false;

          this.noticeService.update({
            title: this.uploadT('CANCELLED'),
            text: this.uploadT('CANCELLED'),
            state: 'warn',
            setTimeout: 55000,
            isCancellationNotice: true
          });

          this.workflowService.finishUpload(false, 'Cancelled during build');
          reject({ state: 'warn', text: this.uploadT('CANCELLED') });

          return;
        }

        // 第二步：编译完成或不需要编译，现在进入上传状态
        if (!this.workflowService.startUpload()) {
          const state = this.workflowService.currentState;
          let msg = this.uploadT('BUSY_SYSTEM');

          if (state === ProcessState.UPLOADING) msg = this.uploadT('BUSY_UPLOADING');
          else if (state === ProcessState.INSTALLING) msg = this.uploadT('BUSY_INSTALLING');

          this.uploadInProgress = false; // 重置上传状态
          this._builderService.isUploading = false; // 确保设置为false

          this.message.warning(this.uploadT('BUSY_RETRY_LATER', { message: msg }));
          reject({ state: 'warn', text: this.uploadT('BUSY_WAIT', { message: msg }) });

          return;
        }

        // 设置上传状态（uploadInProgress 已在方法开始时设置）
        this._builderService.isUploading = true;

        if (!cloud) this.cloudUploadInProgress = false;

        if (cloud && !cloudLocalUpload) {
          assertContext();

          this.startNativeUpload(active);
          const result = await this.uploadCloudResult(projectPath, capturedSerialPort, assertContext);


          resolve(result);

          return;
        }

        if (cloudLocalUpload) {
          await window['cloudBuild'].assertArtifactUpload({ requestId: cloudLocalUpload.requestId });
          assertContext();
        }

        if (capturedPortInfo?.type === 'ble') {
          try {
            if(cloudLocalUpload){
              await window['cloudBuild'].beginArtifactUploadRoute({requestId:cloudLocalUpload.requestId,transport:'ble'});
              assertContext();
            }

            const result = await this.uploadByBle(buildPath, capturedPortInfo, boardJson?.name, sharedExecution);


            resolve(result);
          } catch (error) {
            if (error instanceof Error) throw error;

            reject(error);
          }

          return;
        }

        if (capturedPortInfo?.type === 'network-ota') {
          try {
            const result = await this.uploadByNetworkOta(buildPath, capturedPortInfo, boardJson?.name, sharedExecution);


            resolve(result);
          } catch (error) {
            if (error instanceof Error) throw error;

            reject(error);
          }

          return;
        }

        const boardModule = await this.projectService.getBoardModule();

        // 调试探针只使用 linkUploadParam；串口的 uploadParam 为空时，upload.js 才使用
        // preprocess.json 中由 aily-builder 从 SDK 变体配置解析出的完整命令。
        const uploadParam = isDebuggerUpload
          ? debuggerUploadParam
          : boardJson.uploadParam;

        const { flags, cleanParam } = this.extractFlags(uploadParam);
        const use_1200bps_touch = isDebuggerUpload ? false : !!flags['use_1200bps_touch'];

        // 兼容两种写法(--wait_for_upload_port和--wait_for_upload)，优先使用标准名
        const wait_for_upload = isDebuggerUpload
          ? false
          : !!(flags['wait_for_upload_port'] || flags['wait_for_upload']);

        const cdcOnBoot = !isDebuggerUpload
          && await this.projectService.isCdcOnBootEnabledForProject(boardJson);

        if (assertFirmwareSourceCurrent) await assertFirmwareSourceCurrent();
        assertContext();

        resourceRecovery = resolveUploadRecoveryPolicy({
          boardJson,
          boardModule,
          uploadParam: cleanParam,
          use1200bpsTouch: use_1200bps_touch,
          waitForUploadPort: wait_for_upload,
          cdcOnBoot,
        });

        console.log('提取的上传标志:', flags);
        console.log('清理后的上传参数:', cleanParam);

        let lastUploadText = this.uploadT('UPLOADING_BOARD', { board: boardJson.name });
        // 准备上传配置
        const currentProjectPath = this.projectService.currentProjectPath;
        // 获取当前选中的 STM32.BOARD (pnum) 选项，用于 probe-rs download 参数
        const pnum = this.projectService.currentBoardPinConfig?.board || null;
        let configFilePath: string;
        let uploadScriptPath: string;
        let sharedBuildWorkspace: string | undefined;

        if (!cloudLocalUpload) {
          const isolated = !this.projectService.isAilyCodeProject(currentProjectPath)
            && window['builder']?.isolatedBuildExecutionVersion === 1;
          const execution = sharedExecution ?? (firmware
            ? await this.verifyFirmware(() => requirePreparedBuildExecution(currentProjectPath, firmware, active.controller.signal))
            : verifiedExecution ?? (isolated ? await resolveCurrentBuildExecution(currentProjectPath, active.controller.signal) : null));
          if (!sharedExecution && (firmware || (isolated && !verifiedExecution))) await active.assertFirmwareCurrent();
          if (isolated && !execution) throw new Error('BUILD_ARTIFACT_STALE: No verified current build execution; build again.');
          assertContext();
          const uploadProjectPath = execution?.currentProjectPath ?? currentProjectPath;

          if (execution?.layout === 'shared') {
            const canonical = (value: unknown) => String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

            if (uploadProjectPath !== execution.logicalProjectPath || canonical(uploadProjectPath) !== canonical(currentProjectPath)
              || !/^[a-f0-9-]{36}$/.test(execution.executionId)) {
              throw new Error('BUILD_ARTIFACT_STALE: Shared firmware does not belong to this project.');
            }

            sharedBuildWorkspace = uploadProjectPath;

            const requestRoot = execution.storage === 'cache' ? ['.build', 'requests'] : ['.aily', 'build-executions'];

            configFilePath = window['path'].join(uploadProjectPath, ...requestRoot, execution.executionId,
              `upload-request-${crypto.randomUUID()}.json`);
          } else {
            const tempPath = this.projectService.isAilyCodeProject(currentProjectPath)
              ? window['path'].join(currentProjectPath, 'sketch')
              : window['path'].join(uploadProjectPath, '.temp');

            if (!window['fs'].existsSync(tempPath)) {
              window['fs'].mkdirSync(tempPath, { recursive: true });
            }

            configFilePath = window['path'].join(tempPath, 'upload-config.json');
          }

          const uploadConfig = {
            currentProjectPath: uploadProjectPath,
            buildPath: execution?.buildPath ?? buildPath,
            ...(execution ? { preprocessPath: execution.preprocessPath, buildExecution: execution } : {}),
            ...(verifyLocalCoderBuild && !cloud ? { verifyCoderBuild: true } : {}),
            boardModule,
            appDataPath: window['path'].getAppDataPath(),
            serialPort: capturedSerialPort,
            portType: capturedPortInfo?.type || 'serial',
            portText: capturedPortInfo?.text || '',
            probeSerial: capturedPortInfo?.probeSerial || '',
            probeVidPid: capturedPortInfo?.probeVidPid || '',
            uploadParam: cleanParam, // 传递清理后的上传参数
            use_1200bps_touch,
            wait_for_upload,
            pnum,
            ...(verifiedBuild ? { expectedArtifactId, verifiedBuild } : {}),
          };

          try {
            const configText = JSON.stringify(uploadConfig, null, 2);

            if (sharedBuildWorkspace) await window['fs'].writeFileSync(configFilePath, configText, { flag: 'wx' });
            else await window['fs'].writeFileSync(configFilePath, configText);
          } catch (err) {
            this.uploadInProgress = false; // 重置上传状态
            this._builderService.isUploading = false;

            const message = this.uploadT('CONFIG_WRITE_FAILED_WITH_MESSAGE', { message: err.message || err });

            this.handleUploadError(message);
            this.workflowService.finishUpload(false, 'Config write failed');
            reject({ state: 'error', text: this.uploadT('CONFIG_WRITE_FAILED') });

            return;
          }

          // 运行上传脚本（1200bps_touch 和 wait_for_upload 预处理已移至 upload.js）
          uploadScriptPath = window['path'].join(window['path'].getAilyChildPath(), 'scripts', 'upload.js');

          const uploadCmd = `node "${uploadScriptPath}" "${configFilePath}"`;

          console.log("Final upload cmd: ", uploadCmd);
        }

        // Coder may have built firmware since the session selected and locked the probe.
        if (isAilyCodeProject && isDebuggerUpload) {
          const present = await this.probeRs.isProbeAvailable(capturedPortInfo.probeVidPid, capturedPortInfo.probeSerial);
          await active.assertFirmwareCurrent();
          if (!present) throw uploadRefused('UPLOAD_PROBE_UNAVAILABLE', this.uploadT('DEBUGGER_UNAVAILABLE'));
        }

        const title = this.uploadT('UPLOADING_TITLE');
        const completeTitle = this.uploadT('COMPLETE_TITLE');
        const errorTitle = this.uploadT('FAILED_TITLE');
        const completeText = this.uploadT('COMPLETE_TEXT');
        let lastProgress = 0;
        let errorText = '';
        let fullErrorText = '';
        const observeTransfer = (text: string) => {
          if (reportsFirmwareWrite(text) || /UPLOAD_TOOL_INTERRUPTED|Hash of data verified|Hard resetting via/i.test(text)) active.transferUnconfirmed = true;
        };
        const reportSerialOpenFailure = (detail: string) => {
          if (this.cancelled || active.cleanupUnconfirmed || active.transferUnconfirmed
            || reportsFirmwareWrite(detail) || typeof capturedSerialPort !== 'string'
            || (capturedPortInfo?.type && capturedPortInfo.type !== 'serial')
            || !isSerialPortOpenBusy(detail, capturedSerialPort)) return;
          const text = this.uploadT('SERIAL_PORT_BUSY', { port: capturedSerialPort });
          return serialUploadConflict(capturedSerialPort, { status: 'unconfirmed' }, text, detail);
        };

        this.uploadInProgress = true;

        this.noticeService.update({ title: title, text: lastUploadText, state: 'doing', progress: 0, setTimeout: 0, stop: () => { this.cancel(); } });

        // probe-rs/调试探针上传: 使用合成进度（因为 probe-rs 在非 TTY 模式下不输出进度条）
        let hasRealProgress = false;
        let syntheticProgressTimer: any = null;

        if (isDebuggerUpload) {
          const syntheticPhases = [
            { delay: 300,  progress: 3,  text: this.uploadT('CONNECTING_DEVICE') },
            { delay: 800,  progress: 8,  text: this.uploadT('ERASING') },
            { delay: 1200, progress: 15, text: this.uploadT('ERASING') },
            { delay: 1800, progress: 20, text: this.uploadT('UPLOADING') },
            { delay: 2500, progress: 35, text: this.uploadT('UPLOADING') },
            { delay: 3500, progress: 50, text: this.uploadT('UPLOADING') },
            { delay: 5000, progress: 65, text: this.uploadT('UPLOADING') },
            { delay: 6500, progress: 78, text: this.uploadT('UPLOADING') },
            { delay: 8000, progress: 88, text: this.uploadT('VERIFYING') },
            { delay: 9500, progress: 95, text: this.uploadT('VERIFYING') },
          ];

          const startTime = Date.now();

          syntheticProgressTimer = setInterval(() => {
            if (hasRealProgress || this.cancelled || this.isErrored || this.uploadCompleted) {
              clearInterval(syntheticProgressTimer);

              syntheticProgressTimer = null;

              return;
            }

            const elapsed = Date.now() - startTime;
            // 找到当前时间点应该显示的最新阶段
            let currentPhase = null;

            for (let i = syntheticPhases.length - 1; i >= 0; i--) {
              if (elapsed >= syntheticPhases[i].delay) {
                currentPhase = syntheticPhases[i];

                break;
              }
            }

            if (currentPhase && currentPhase.progress > lastProgress) {
              lastProgress = currentPhase.progress;
              lastUploadText = currentPhase.text;

              this.safeUpdateNotice({
                title: title,
                text: currentPhase.text,
                state: 'doing',
                progress: currentPhase.progress,
                setTimeout: 0,
                stop: () => { this.cancel(); }
              });
            }
          }, 300);
        }

        let bufferData = '';

        // A USB device may have been replaced under the same port name while
        // preparing an upload. Read the live list without changing the selection.
        if (dispatchGuard && (dispatchGuard.retry || prepared) && (capturedPortInfo?.type || 'serial') === 'serial') {
          const ports = await this.serialService.getSerialPorts();
          assertSerialRetryDevice(capturedDevice, ports.find(port => port.name === capturedSerialPort));
          await active.assertFirmwareCurrent();
        }
        await new Promise<void>((completeCommand) => {
        assertContext();

        if (currentProjectPath !== this.projectService.currentProjectPath
          || this.projectService.isProjectTransitionInProgress(currentProjectPath)) {
          throw new Error('Upload cancelled: project is closing or has changed.');
        }

        if (this.cancelled) {
          completeCommand();

          return;
        }

        this.streamId = cloudLocalUpload ? `cloud:${cloudLocalUpload.requestId}` : `firmware-upload-${crypto.randomUUID()}`;
        this.startNativeUpload(active);
        (cloudLocalUpload ? this.createCloudLocalUploadStream(cloudLocalUpload.requestId, {
          serialPort: capturedSerialPort, portType: capturedPortInfo?.type || 'serial', portText: capturedPortInfo?.text || '',
          probeSerial: capturedPortInfo?.probeSerial || '', probeVidPid: capturedPortInfo?.probeVidPid || '', pnum,
        }) : this.cmdService.spawn(
          'node',
          [uploadScriptPath, configFilePath],
          { streamId: this.streamId, observeExit: true, requireOwnershipRelease: true,
            shellProfile: false, cwd: currentProjectPath, projectPath, projectSessionId: dependencySession.projectSessionId,
            ...(verifiedBuild ? { expectedArtifactId } : {}),
            ...(verifiedBuild || sharedBuildWorkspace || (verifyLocalCoderBuild && !cloud)
              ? { buildWorkspace: sharedBuildWorkspace ?? currentProjectPath } : {}) },
          false,
        )).subscribe({
          next: async (output: CmdOutput) => {
            if (isCmdTerminalOutput(output)) {
              if (sharedBuildWorkspace) {
                try { window['fs'].unlinkSync(configFilePath); }
                catch { /* The request stays inside its original execution if cleanup is denied. */ }
              }

              const trailingLine = bufferData.trim();

              if (trailingLine) {
                errorText = trailingLine;
                observeTransfer(trailingLine);

                if (this.isUploadErrorLine(trailingLine)) {
                  fullErrorText += trailingLine + '\n';
                }

                this.logService.update({
                  detail: trailingLine,
                  state: this.isErrored ? 'error' : undefined
                });

                bufferData = '';
              }

              if (!this.cancelled && (output.signal || output.code === null)) active.transferUnconfirmed = true;
              this.processExitCode = output.signal || output.code === null ? 1 : output.code ?? 0;

              if (!this.cancelled && this.processExitCode !== 0) {
                errorText = output.signal
                  ? this.uploadT('PROCESS_SIGNAL_TERMINATED', { signal: output.signal })
                  : this.uploadT('PROCESS_EXITED_WITH_CODE', { code: this.processExitCode });

                if (!fullErrorText) {
                  fullErrorText = errorText;
                }

                this.isErrored = true;
              }

              return;
            }

            if (output.type === 'error') {
              errorText = output.error || this.uploadT('PROCESS_START_FAILED');

              if (!fullErrorText) {
                fullErrorText = errorText;
              }

              this.isErrored = true;

              return;
            }
            
            // 如果已被取消，不处理任何上传数据，直接返回
            if (this.cancelled) {
              console.log("上传已被取消，跳过数据处理");

              return;
            }

            if (output.data) {
              const data = output.data;

              if (data.includes('\r\n') || data.includes('\n') || data.includes('\r')) {
                // 分割成行，同时处理所有三种换行符情况
                const lines = (bufferData + data).split(/\r\n|\n|\r/);

                // 最后一个可能不完整的行保留为新的bufferData
                bufferData = lines.pop() || '';

                lines.forEach((line: string) => {
                  // 如果已取消，不再处理任何行
                  if (this.cancelled) {
                    return;
                  }
                  
                  const trimmedLine = line.trim();

                  if (trimmedLine) {
                    errorText = trimmedLine;
                    observeTransfer(trimmedLine);

                    // 仅收集疑似错误输出作为诊断信息。烧录工具可能输出可恢复的
                    // failed/error 提示，是否失败应由最终退出码或进程错误决定。
                    if (this.isUploadErrorLine(trimmedLine)) {
                      fullErrorText += trimmedLine + '\n';
                    }

                    if (this.isErrored) {
                      this.logService.update({ "detail": line, "state": "error" });
                      this.appendUploadLog(line, 'ERROR');

                      return;
                    } else {
                      this.logService.update({ "detail": line });
                      this.appendUploadLog(line, 'DEBUG');
                    }

                    // probe-rs 进度跟踪 (Erasing/Programming/Verifying 三阶段)
                    // 匹配直接输出格式和 upload.js 中继的 [probe-rs:phase] 标记
                    const probeRsMatch = trimmedLine.match(/^\s*(?:\[probe-rs:phase\]\s*)?(Erasing|Programming|Verifying)\s+.*?(\d+)%/i);
                    // probe-rs 完成标志: "Finished in X.XXs" 或 "[probe-rs:phase] Finished"
                    const probeRsFinished = /(?:^\s*Finished\s+in\s+[\d.]+s|\[probe-rs:phase\]\s*Finished)/i.test(trimmedLine);
                    // ESP32特定进度跟踪
                    let isESP32Format = /Writing\s+at\s+0x[0-9a-f]+\s+\[[^\]]*\]\s+\d+(?:\.\d+)?%\s+\d+\/\d+\s+bytes\.\.\./i.test(trimmedLine);
                    const esp32FlashFileCount = this.parseEsp32FlashFileCount(trimmedLine);

                    if (esp32FlashFileCount > 0) {
                      esp32UploadState.expectedFiles = Math.max(esp32UploadState.expectedFiles, esp32FlashFileCount);
                    }

                    const esp32EraseRegionSize = this.parseEsp32EraseRegionSize(trimmedLine);

                    // 新版 esptool 逐文件输出擦除范围；只使用写入前已知的完整范围计算字节权重。
                    if (esp32EraseRegionSize !== null && esp32UploadState.currentFileIndex < 0) {
                      esp32UploadState.eraseRegionSizes.push(esp32EraseRegionSize);

                      esp32UploadState.expectedFiles = Math.max(esp32UploadState.expectedFiles, esp32UploadState.eraseRegionSizes.length);
                    }

                    const esp32FileHeader = trimmedLine.match(/^Writing\s+['"](.+?)['"]\s+at\s+0x([0-9a-f]+)/i);
                    const esp32CompressedSize = this.parseEsp32CompressedSize(trimmedLine);

                    if (esp32FileHeader) {
                      this.startEsp32FlashFile(esp32UploadState);

                      esp32UploadState.currentFileStartAddress = parseInt(esp32FileHeader[2], 16);

                      try {
                        esp32UploadState.currentFileBytes = window['fs'].statSync(esp32FileHeader[1]).size;
                      } catch {
                        // 无法读取文件大小时，增量写入保留阶段进度，等待最终文件校验。
                      }
                    } else if (esp32CompressedSize) {
                      // 文件头确定文件边界；增量烧录的多次 Compressed 属于同一文件。
                      if (esp32UploadState.currentFileStartAddress === null) {
                        this.startEsp32FlashFile(esp32UploadState, esp32CompressedSize.originalBytes);
                      } else if (!esp32UploadState.incremental) {
                        esp32UploadState.currentFileBytes = esp32CompressedSize.originalBytes;
                      }
                    }

                    if (/^Reflashing\s+\d+\s+changed\s+sectors?\s+at\s+0x[0-9a-f]+/i.test(trimmedLine)) {
                      esp32UploadState.incremental = true;
                    }

                    const esp32FileComplete =
                      trimmedLine.includes('Hash of data verified') ||
                      /^['"].+?['"]\s+at\s+0x[0-9a-f]+\s+verified\.$/i.test(trimmedLine);

                    let progressValue = 0;

                    // 优先处理 probe-rs 格式
                    if (probeRsMatch) {
                      hasRealProgress = true; // 检测到真实进度数据，停止合成进度
                      const phase = probeRsMatch[1].toLowerCase();
                      const phaseProgress = parseInt(probeRsMatch[2], 10);

                      // Erasing: 0-15%, Programming: 15-85%, Verifying: 85-99%
                      if (phase === 'erasing') {
                        progressValue = Math.floor(phaseProgress * 0.15);
                        lastUploadText = this.uploadT('ERASING');
                      } else if (phase === 'programming') {
                        progressValue = 15 + Math.floor(phaseProgress * 0.70);
                        lastUploadText = this.uploadT('UPLOADING');
                      } else if (phase === 'verifying') {
                        progressValue = 85 + Math.floor(phaseProgress * 0.14);
                        lastUploadText = this.uploadT('VERIFYING');
                      }

                      // 强制刷新显示（probe-rs 阶段切换时进度可能回到0再上升）
                      lastProgress = Math.min(lastProgress, progressValue - 1);
                    } else if (probeRsFinished) {
                      hasRealProgress = true;
                      progressValue = 100;
                      lastUploadText = this.uploadT('COMPLETE_TEXT');
                      this.uploadCompleted = true;
                    } else if (isESP32Format) {
                      const numericMatch = trimmedLine.match(/Writing\s+at\s+0x([0-9a-f]+).*?(\d+(?:\.\d+)?)%/i);

                      if (numericMatch) {
                        let regionProgress = parseFloat(numericMatch[2]);

                        if (esp32UploadState.incremental && esp32UploadState.currentFileStartAddress !== null) {
                          // 差异块的百分比只代表该块；用实际 Flash 地址映射整个固件的进度。
                          regionProgress = esp32UploadState.currentFileBytes > 0
                            ? (parseInt(numericMatch[1], 16) - esp32UploadState.currentFileStartAddress)
                              / esp32UploadState.currentFileBytes * 100
                            : 0;
                        }

                        progressValue = this.calculateEsp32FlashProgress(esp32UploadState, regionProgress);
                      }
                    } else {
                      for (const regex of this.progressRegexPatterns) {
                        const match = trimmedLine.match(regex);

                        if (match) {
                          let numericMatch = trimmedLine.match(/(\d+(?:\.\d+)?)%/);

                          if (!numericMatch) {
                            numericMatch = trimmedLine.match(/(\d+(?:\.\d+)?)\s*%/);
                          }

                          if (numericMatch) {
                            progressValue = parseFloat(numericMatch[1]);
                            progressValue = Math.floor(progressValue);

                            if (lastProgress == 0 && progressValue > 100) {
                              progressValue = 0;
                            }

                            break;
                          }
                        }
                      }
                    }

                    const completedFileProgress = esp32FileComplete
                      ? this.completeEsp32FlashFile(esp32UploadState)
                      : null;

                    if (completedFileProgress !== null) {
                      progressValue = Math.max(progressValue, completedFileProgress);
                    }

                    progressValue = this.clampProgress(progressValue);

                    if (progressValue && progressValue > lastProgress) {
                      lastProgress = progressValue;

                      // 更新UI前检查是否已取消
                      if (!this.cancelled) {
                        this.safeUpdateNotice({
                          title: title,
                          text: lastUploadText,
                          state: 'doing',
                          progress: lastProgress,
                          setTimeout: 0,
                          stop: () => {
                            this.cancel()
                          }
                        });
                      }
                    }

                    // 进度为100%时标记完成
                    if (lastProgress >= 100) {
                      this.uploadCompleted = true;
                    }

                    // 处理特定的完成标志: Wrote 198144 bytes to E:/NEW.UF2
                    if (trimmedLine.includes('Wrote') && trimmedLine.includes('bytes to')) {
                      this.uploadCompleted = true;
                    }

                    // 检测更多成功标志
                    // avrdude: flash/eeprom verified
                    if (trimmedLine.toLowerCase().includes('verified') && 
                        (trimmedLine.toLowerCase().includes('flash') || 
                         trimmedLine.toLowerCase().includes('bytes') ||
                         trimmedLine.toLowerCase().includes('written'))) {
                      this.uploadCompleted = true;
                    }

                    // esptool: Hard resetting via RTS pin... (ESP32上传完成标志)
                    if (trimmedLine.toLowerCase().includes('hard resetting') ||
                        trimmedLine.toLowerCase().includes('leaving...')) {
                      this.uploadCompleted = true;
                    }

                    // stm32flash: Done. / STM32 上传完成
                    if (trimmedLine.toLowerCase() === 'done.' || 
                        trimmedLine.toLowerCase().includes('starting execution at')) {
                      this.uploadCompleted = true;
                    }

                    // probe-rs: Finished in X.XXs
                    if (/^\s*Finished\s+in\s+[\d.]+s/i.test(trimmedLine)) {
                      this.uploadCompleted = true;
                    }

                    // 记录进程退出码
                    const exitCodeMatch = trimmedLine.match(/^exit code: (\d+)$/i);

                    if (exitCodeMatch) {
                      this.processExitCode = parseInt(exitCodeMatch[1], 10);
                    }
                  }
                });
              } else {
                // 没有换行符，直接追加
                bufferData += data;
              }
            } else {
              bufferData += '';
            }
          },
          error: (error: any) => {
            if (syntheticProgressTimer) { clearInterval(syntheticProgressTimer); syntheticProgressTimer = null; }

            completeCommand();
            console.log("上传命令错误:", error);
            if (error?.cleanupConfirmed === false) active.cleanupUnconfirmed = true;

            this.uploadInProgress = false; // 确保重置上传状态
            this._builderService.isUploading = false;

            const fullErrorMessage = (error?.error || error?.stack || error?.message || String(error)).toString();
            const conflict = reportSerialOpenFailure([fullErrorText, bufferData, fullErrorMessage].filter(Boolean).join('\n'));
            if (!conflict && error?.code !== 'BUILD_BOOT_ID_UNAVAILABLE') active.transferUnconfirmed = true;
            const message = conflict?.text || this.uploadErrorText(error);
            this.handleUploadError(message, this.uploadT('FAILED_TITLE'), conflict?.detail || fullErrorMessage);
            this.workflowService.finishUpload(false, message);

            reject(conflict ?? {
              state: 'error', text: message,
              ...(error?.code === 'BUILD_BOOT_ID_UNAVAILABLE'
                ? { code: error.code, uploadStarted: false, uploadOutcome: 'not-started' } : {}),
              ...(resourceRecovery ? { resourceRecovery } : {}),
            });
          },
          complete: () => {
            if (syntheticProgressTimer) { clearInterval(syntheticProgressTimer); syntheticProgressTimer = null; }

            completeCommand();
            console.log("上传命令完成，cancelled:", this.cancelled, "isErrored:", this.isErrored, "uploadCompleted:", this.uploadCompleted, "processExitCode:", this.processExitCode);
            
            // 确保 uploadInProgress 在所有情况下都被重置
            this.uploadInProgress = false;

            if (!this.cancelled && !this.isErrored && this.processExitCode !== null && this.processExitCode !== 0) {
              this.isErrored = true;

              if (!errorText) {
                errorText = this.uploadT('PROCESS_EXITED_WITH_CODE', { code: this.processExitCode });
              }

              if (!fullErrorText) {
                fullErrorText = errorText;
              }
            }
            
            // 如果没有检测到完成标志且没有错误，且进程正常退出(code 0)，认为上传成功
            // 这是为了处理某些上传工具没有明确的完成输出但实际已成功的情况
            if (!this.uploadCompleted && !this.isErrored && !this.cancelled && (this.processExitCode === null || this.processExitCode === 0)) {
              // 进程正常退出（Observable complete 表示进程已结束）
              // 如果没有错误标志，则假定成功
              console.log("进程已正常结束，未检测到明确完成标志，假定上传成功");

              this.uploadCompleted = true;
            }
            
            // 第一优先级：检查是否已取消
            if (this.cancelled) {
              console.warn("上传中断 - 用户取消");

              // 安全更新UI
              this.safeUpdateNotice({
                title: this.uploadT('CANCELLED'),
                text: this.uploadT('CANCELLED'),
                state: 'warn',
                setTimeout: 55000,
                isCancellationNotice: true
              });

              this._builderService.isUploading = false;

              this.workflowService.finishUpload(false, 'Cancelled');


              reject({
                state: 'warn',
                text: this.uploadT('CANCELLED'),
                ...(resourceRecovery ? { resourceRecovery } : {}),
              });
            } else if (this.isErrored) {
              console.log("上传命令完成 - 发生错误");
              console.log("[Uploader][DIAG] errorText =", errorText);
              console.log("[Uploader][DIAG] fullErrorText =", fullErrorText);

              this._builderService.isUploading = false;

              const conflict = reportSerialOpenFailure(fullErrorText);
              const summary = conflict?.text;
              const failureText = summary || errorText || this.uploadT('PROCESS_ERROR');

              this.handleUploadError(summary || this.uploadT('PROCESS_ERROR'), this.uploadT('FAILED_TITLE'),
                fullErrorText || failureText);

              this.workflowService.finishUpload(false, failureText);


              reject(conflict ?? {
                state: 'error',
                text: failureText, uploadStarted: true, uploadOutcome: 'failed',
                ...(resourceRecovery ? { resourceRecovery } : {}),
              });
            } else if (this.uploadCompleted) {
              console.log("上传完成");

              // 安全更新UI
              if (!this.cancelled) {
                this.safeUpdateNotice({
                  title: completeTitle,
                  text: completeText,
                  state: 'done',
                  setTimeout: 55000
                });
              }

              this._builderService.isUploading = false;

              this.workflowService.finishUpload(true);


              resolve({
                state: 'done',
                text: this.uploadT('COMPLETE_TEXT'),
                ...(resourceRecovery ? { resourceRecovery } : {}),
              });
            } else {
              // 这个分支理论上不应该被触发，因为上面已经处理了正常结束的情况
              // 但作为兜底逻辑保留
              console.warn("上传状态异常，可能是由于进程异常退出");

              // 安全更新UI
              this.safeUpdateNotice({
                title: errorTitle,
                text: lastUploadText,
                detail: this.uploadT('ABNORMAL_STATUS_DETAIL'),
                state: 'error',
                setTimeout: 600000
              });

              this._builderService.isUploading = false;

              this.workflowService.finishUpload(false, 'Upload incomplete');


              reject({
                state: 'error',
                text: this.uploadT('INCOMPLETE_CHECK_LOG'),
                ...(resourceRecovery ? { resourceRecovery } : {}),
              });
            }
          }
        });
        }).finally(() => {
          if (syntheticProgressTimer) clearInterval(syntheticProgressTimer);
        });
      } catch (error) {
        this.uploadInProgress = false;
        this._builderService.isUploading = false; // 确保在异常情况下设置为false

        if (error?.code === 'PROJECT_REUSABLE_FIRMWARE_REQUIRED') {
          reject({ state: 'error', text: error.message, code: error.code });

          return;
        }

        if (this.cancelled) {
          this.workflowService.finishUpload(false, 'Cancelled');
          if (error?.cleanupConfirmed === false) active.cleanupUnconfirmed = true;


          reject({ state: 'warn', text: this.uploadT('CANCELLED') });

          return;
        }

        const fullErrorMessage = (error?.error || error?.stack || error?.message || String(error)).toString();

        const message = this.uploadErrorText(error);
        this.handleUploadError(message, this.uploadT('FAILED_TITLE'), fullErrorMessage);
        this.workflowService.finishUpload(false, message);

        reject({
          state: 'error', text: message,
          ...((prepared || !active.started) && typeof error?.code === 'string' ? { code: error.code } : {}),
          ...(error?.code === 'BUILD_BOOT_ID_UNAVAILABLE' || error?.code === 'BUILD_SOURCE_STALE'
            || error?.code === 'PROJECT_LOAD_FAILED' && !active.started
            ? { code: error.code, uploadStarted: false, uploadOutcome: 'not-started' } : {}),
          ...(resourceRecovery ? { resourceRecovery } : {}),
        });
      }
    }).then(result => {
      if (active.controller.signal.aborted) throw uploadCancellation(active.controller.signal.reason, active.started);
      return selectedFirmware && result.state === 'done' ? { ...result, ...selectedFirmware } : result;
    }).catch(error => {
      if (active.started && (active.transferUnconfirmed || active.cleanupUnconfirmed) && error?.uploadStarted !== false) {
        throw Object.assign(error, { code: 'PROJECT_UPLOAD_RESULT_UNCONFIRMED', uploadStarted: true, uploadOutcome: 'unknown',
          ...(active.cleanupUnconfirmed ? { cleanupConfirmed: false } : {}) });
      }
      if (!active.controller.signal.aborted) {
        if (!active.started && typeof error === 'object' && error) {
          Object.assign(error, { uploadStarted: false, uploadOutcome: 'not-started' });
        }
        throw error;
      }
      const failure = uploadCancellation(active.controller.signal.reason, active.started, !active.cleanupUnconfirmed);
      this.noticeService.update({
        title: failure.state === 'error' ? this.uploadT('FAILED_TITLE') : this.uploadT('CANCELLED'),
        text: failure.text, state: failure.state, setTimeout: 55000, isCancellationNotice: true,
      });
      throw Object.assign(failure,
        resourceRecovery ? { resourceRecovery } : {});
    }).finally(async () => {
      clearTimeout(active.deadline);
      signal?.removeEventListener('abort', forwardCancellation);
      await active.stopping;
      disposeCloudInvalidation?.();

      if (cloudLocalUpload) await window['cloudBuild'].finishArtifactUpload({ requestId: cloudLocalUpload.requestId }).catch(() => undefined);

      this.activeCloudUploadId = null;
      this.cloudUploadFirmwarePath = null;

      backendOperation?.release();

      // 云流程取消后仍等待所有异步准备和本机烧录退出，期间拒绝下一轮上传，避免旧回调清掉新状态。
      if (this.cloudUploadInProgress) {
        this.cloudUploadInProgress = false;
        this.uploadInProgress = false;
        this._builderService.isUploading = false;
      }
      this.activeUpload = undefined;
    });
  }

  private startNativeUpload(active: NonNullable<_UploaderService['activeUpload']>, deadline = 300000): void {
    assertBlocklyBuildSource(this.projectService, 'upload');
    active.dispatchGuard?.assertCurrent();
    active.started = true;
    active.deadline = setTimeout(() => {
      if (this.activeUpload === active) this.cancel(UPLOAD_TIMEOUT);
    }, deadline);
  }

  /** 由主进程选择烧录路径，仅安装所选路径使用的工具。 */
  private async prepareCloudUploader(assertContext: () => void, portType: string): Promise<'cloud-recipe' | 'legacy'> {
    assertContext();

    const bridge = window['cloudBuild'];

    if (!bridge?.artifactUploadInfo) throw new Error('Cloud upload metadata bridge is unavailable. Upload preparation is blocked by a host capability mismatch; preserve the build result and report upload as incomplete.');

    const info = await bridge.artifactUploadInfo({ projectPath: this.projectService.currentProjectPath, portType });

    assertContext();

    if (info?.protocol === 'cloud-recipe') {
      if (!Array.isArray(info.requirements)) throw new Error('The cloud firmware has no uploader tool inventory.');

      for (const dependency of info.requirements) {
        if (dependency.kind !== 'tool'
            || !/^@aily-project\/tool-[A-Za-z0-9_.-]+$/.test(dependency.name || '')
            || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(dependency.version || '')) throw new Error('Invalid exact uploader tool dependency.');

        assertContext();

        if (!dependency.installed) {
          await this.npmService.installCloudUploadTool({ name: dependency.name, version: dependency.version });
        }

        assertContext();
      }

      return 'cloud-recipe';
    }

    const tools: Record<string, { protocol: string; uploaderId: string; name: string }> = {
      avrdude: { protocol: 'avrdude', uploaderId: 'avrdude', name: '@aily-project/tool-avrdude' },
      esptool_py: { protocol: 'esptool', uploaderId: 'esptool', name: '@aily-project/tool-esptool_py' },
    };

    const tool = tools[info?.toolId];

    if (!tool || tool.protocol !== info.protocol || tool.uploaderId !== info.uploaderId) {
      throw new Error('This cloud firmware does not declare a supported local serial uploader. Compile the project again.');
    }

    const version = info.toolVersion, packageVersion = info.packageVersion;

    if ([version, packageVersion].some(value => typeof value !== 'string'
        || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(value))) {
      throw new Error('Invalid exact local uploader version in cloud firmware.');
    }

    assertContext();

    const toolsPath = await window['env'].get('AILY_TOOLS_PATH');

    assertContext();

    const directory = window['path'].join(toolsPath, `${info.toolId}@${version}`);

    if (!window['fs'].existsSync(directory)) await this.npmService.installCloudUploadTool({ name: tool.name, version: packageVersion });

    assertContext();

    if (!window['fs'].existsSync(directory)) throw new Error(`The installed ${info.toolId}@${version} package did not provide its local uploader. Reinstall this tool before uploading.`);

    return 'legacy';
  }

  private createCloudLocalUploadStream(requestId: string, device: any): Observable<CmdOutput> {
    return new Observable<CmdOutput>(subscriber => {
      const bridge = window['cloudBuild'];

      const dispose = bridge.onProgress((event: any) => {
        if (event?.requestId !== requestId || event.stage !== 'upload-output') return;

        subscriber.next({ ...event.output, streamId: `cloud:${requestId}` });
      });

      Promise.resolve(bridge.runArtifactUpload({ requestId, ...device })).then(
        () => subscriber.complete(), error => subscriber.error(error));

      return () => dispose();
    });
  }

  /** 使用主进程已校验的云产物在本机烧录，保留现有设备占用、取消和通知生命周期。 */
  private async uploadCloudResult(projectPath: string, serialPort: string, assertContext: () => void): Promise<UploadActionState> {
    const bridge = window['cloudBuild'];

    if (!bridge?.upload || !bridge?.onProgress) throw new Error('Cloud upload bridge is unavailable.');

    const requestId = `cloud-upload-${crypto.randomUUID()}`;

    this.activeCloudUploadId = requestId;

    let dispose: (() => void) | undefined;
    let progress = 0;

    try {
      assertContext();

      dispose = bridge.onProgress((event: any) => {
        if (event?.requestId !== requestId || this.cancelled) return;

        try { assertContext(); } catch { return; }

        if (typeof event.progress === 'number' && Number.isFinite(event.progress)) {
          progress = Math.max(progress, Math.min(100, event.progress));
        }

        if (event.log) this.appendUploadLog(event.log);

        this.safeUpdateNotice({ title: this.uploadT('UPLOADING_TITLE'), text: event.log || this.uploadT('UPLOADING'),
          progress, state: 'doing', setTimeout: 0, stop: () => this.cancel() });
      });

      const result = await bridge.upload({ requestId, projectPath, serialPort });

      assertContext();

      if (!result?.success || this.cancelled) throw new Error('Cloud artifact upload did not complete.');

      this.uploadCompleted = true;

      this.workflowService.finishUpload(true);
      this.safeUpdateNotice({ title: this.uploadT('COMPLETE_TITLE'), text: this.uploadT('COMPLETE_TEXT'), state: 'done', progress: 100, setTimeout: 3000 });

      return { state: 'done', text: this.uploadT('COMPLETE_TEXT') };
    } finally {
      dispose?.();

      this.activeCloudUploadId = null;
      this.uploadInProgress = false;
      this._builderService.isUploading = false;
    }
  }

  /**
   * 从上传参数中提取标志
   * @param uploadParam 上传参数字符串或对象
   * @returns 包含提取的标志和清理后的参数
   */
  private extractFlags(uploadParam: string | any): { flags: { [key: string]: boolean | string }, cleanParam: string } {
    const flags: { [key: string]: boolean | string } = {};
    let cleanParam = '';

    if (typeof uploadParam === 'string') {
      cleanParam = uploadParam;
      
      // 处理方括号包裹的预处理标志，支持逗号分隔的多个标志
      // 例如: [--use_1200bps_touch] 或 [--use_1200bps_touch,--wait_for_upload_port] 或 [--flag=value]
      const bracketGroupPattern = /\[((?:--?\w+(?:=\S+)?)(?:,--?\w+(?:=\S+)?)*)\]/g;
      let match;
      
      while ((match = bracketGroupPattern.exec(uploadParam)) !== null) {
        const groupContent = match[1]; // 例如: --use_1200bps_touch,--wait_for_upload_port
        const flagItems = groupContent.split(',');

        for (const item of flagItems) {
          const flagMatch = item.trim().match(/--?(\w+)(?:=(\S+))?/);

          if (flagMatch) {
            const flagName = flagMatch[1];
            const flagValue = flagMatch[2];

            flags[flagName] = flagValue !== undefined ? flagValue : true;
          }
        }
      }
      
      // 移除方括号包裹的标志组（含逗号分隔），保留其他所有参数
      cleanParam = cleanParam.replace(/\[(?:--?\w+(?:=\S+)?)(?:,--?\w+(?:=\S+)?)*\]\s*/g, '');
      // 清理多余的空格
      cleanParam = cleanParam.trim().replace(/\s+/g, ' ');
    } else if (typeof uploadParam === 'object' && uploadParam !== null) {
      // 如果是对象，直接提取 flags 属性
      if (uploadParam.flags) {
        Object.assign(flags, uploadParam.flags);
      }
      
      // 提取其他参数
      cleanParam = uploadParam.param || uploadParam.command || '';
    }

    return { flags, cleanParam };
  }

  private async uploadByNetworkOta(buildPath: string, portInfo: any, boardName = '', sharedExecution?: SharedBuildExecution): Promise<ActionState> {
    let target: NetworkOtaUploadTarget;

    try {
      target = this.getNetworkOtaTarget(portInfo);
    } catch (error) {
      const message = error?.message || this.networkT('UPLOAD_FAILED_FALLBACK');

      this.uploadInProgress = false;
      this._builderService.isUploading = false;

      this.handleUploadError(message, this.networkT('UPLOAD_FAILED_TITLE'), message);
      this.workflowService.finishUpload(false, message);

      throw { state: 'error', text: message };
    }

    const firmwarePath = await this.resolveOtaFirmwareFile(buildPath, 'network-ota', sharedExecution);
    await this.activeUpload?.assertFirmwareCurrent?.();

    if (!firmwarePath) {
      const message = this.networkT('NO_FIRMWARE');

      this.logNetworkOtaUpload(this.networkT('LOG_ERROR', { message }), 'error');
      this.logNetworkOtaUpload(this.networkT('LOG_BUILD_PATH', { path: buildPath }), 'error');

      this.uploadInProgress = false;
      this._builderService.isUploading = false;

      this.handleUploadError(message, this.networkT('UPLOAD_FAILED_TITLE'), this.networkT('LOG_BUILD_PATH', { path: buildPath }));
      this.workflowService.finishUpload(false, 'WiFi OTA firmware not found');

      throw { state: 'error', text: message };
    }

    const firmwareStats = window['fs'].statSync(firmwarePath);
    const firmwareSize = Number(firmwareStats?.size || 0);
    const firmwareName = window['path'].basename(firmwarePath);
    const targetName = target.name || boardName || `${target.host}:${target.port}`;

    this.logNetworkOtaUpload(this.networkT('LOG_PREPARE_UPLOAD', { target: targetName }));
    this.logNetworkOtaUpload(this.networkT('LOG_FIRMWARE_FILE', { path: firmwarePath }));
    this.logNetworkOtaUpload(this.networkT('LOG_FIRMWARE_SIZE', { size: this.formatBytes(firmwareSize) }));

    const currentProjectPath = this.projectService.currentProjectPath;
    const cloudUploadId = this.cloudUploadInProgress ? this.activeCloudUploadId : null;
    const { projectPath, projectSessionId } = this.projectService.getProjectDependencySession(currentProjectPath);
    let uploadCmd: string;
    let sharedRequestPath: string | undefined;

    if (!cloudUploadId) {
      const tempPath = this.projectService.isAilyCodeProject(currentProjectPath)
        ? window['path'].join(currentProjectPath, 'sketch')
        : window['path'].join(currentProjectPath, '.temp');

      if (!window['fs'].existsSync(tempPath)) {
        window['fs'].mkdirSync(tempPath, { recursive: true });
      }

      const uploadConfig = {
        firmwarePath,
        host: target.host,
        port: target.port,
        username: target.username,
        password: target.password,
        uploadPath: target.uploadPath,
        ssl: !!target.ssl,
        timeoutMs: target.timeoutMs || 60000,
        ...(sharedExecution ? { buildExecution: sharedExecution } : {}),
      };

      const configFilePath = window['path'].join(tempPath, sharedExecution
        ? `network-ota-upload-${crypto.randomUUID()}.json` : 'network-ota-upload-config.json');

      try {
        const config = JSON.stringify(uploadConfig, null, 2);

        if (sharedExecution) {
          window['fs'].writeFileSync(configFilePath, config, { flag: 'wx', mode: 0o600 });

          sharedRequestPath = configFilePath;
        } else {
          await window['fs'].writeFileSync(configFilePath, config);
        }
      } catch (err) {
        this.uploadInProgress = false;
        this._builderService.isUploading = false;

        const message = this.uploadT('CONFIG_WRITE_FAILED_WITH_MESSAGE', { message: err.message || err });

        this.handleUploadError(message);
        this.workflowService.finishUpload(false, 'WiFi OTA config write failed');

        throw { state: 'error', text: this.uploadT('CONFIG_WRITE_FAILED') };
      }

      const uploadScriptPath = window['path'].join(window['path'].getAilyChildPath(), 'scripts', 'network-ota-upload.js');

      uploadCmd = `node "${uploadScriptPath}" "${configFilePath}"`;
    }

    const title = this.networkT('UPLOADING_TITLE');
    let lastProgress = 0;
    let errorText = '';
    let fullErrorText = '';
    let completed = false;
    let processExitCode: number | null = null;
    let bufferData = '';

    this.uploadInProgress = true;
    this.uploadCompleted = false;

    this.noticeService.update({
      title,
      text: this.networkT('PREPARING', { target: targetName || firmwareName }),
      state: 'doing',
      progress: 0,
      setTimeout: 0,
      stop: () => { this.cancel(); }
    });

    return new Promise<ActionState>((resolve, reject) => {
      const handleLine = (line: string) => {
        const trimmedLine = line.trim();

        if (!trimmedLine || this.cancelled) return;

        const progressMatch = trimmedLine.match(/^\[network-ota:progress\]\s+(\d+)(?:\s+(.*))?$/);

        if (progressMatch) {
          const progressValue = Math.max(0, Math.min(100, Number(progressMatch[1] || 0)));
          const progressText = progressMatch[2] || this.networkT('UPLOADING_FALLBACK');

          if (progressValue >= lastProgress || progressValue === 100) {
            lastProgress = progressValue;

            this.safeUpdateNotice({
              title,
              text: progressText,
              state: 'doing',
              progress: progressValue,
              setTimeout: 0,
              stop: () => { this.cancel(); },
            });
          }

          this.logNetworkOtaUpload(`${progressText} ${progressValue}%`);

          return;
        }

        if (trimmedLine === '[network-ota:done]') {
          completed = true;
          this.uploadCompleted = true;

          return;
        }

        const errorMatch = trimmedLine.match(/^\[network-ota:error\]\s*(.*)$/);

        if (errorMatch) {
          errorText = errorMatch[1] || this.networkT('UPLOAD_FAILED_FALLBACK');
          fullErrorText += `${errorText}\n`;
          this.isErrored = true;

          this.logNetworkOtaUpload(errorText, 'error');

          return;
        }

        if (/error|failed|timed out|http\s+[45]\d\d/i.test(trimmedLine)) {
          errorText = trimmedLine;
          fullErrorText += `${trimmedLine}\n`;
          this.isErrored = true;

          this.logNetworkOtaUpload(trimmedLine, 'error');

          return;
        }

        this.logNetworkOtaUpload(trimmedLine);
      };

      try {
        if (currentProjectPath !== this.projectService.currentProjectPath
          || this.projectService.isProjectTransitionInProgress(currentProjectPath)) {
          throw new Error('Upload cancelled: project is closing or has changed.');
        }

        if (this.cancelled) {
          reject({ state: 'warn', text: this.networkT('CANCELLED') });

          return;
        }
      const active = this.activeUpload;
      const commandScope = { projectPath, projectSessionId };
      if (active) {
        this.streamId = cloudUploadId ? `cloud:${cloudUploadId}` : `firmware-upload-${crypto.randomUUID()}`;
        this.startNativeUpload(active, Math.max(300000, Number(target.timeoutMs) || 0));
        Object.assign(commandScope, { streamId: this.streamId, observeExit: true, requireOwnershipRelease: true });
      }
      (cloudUploadId
        ? this.createCloudLocalUploadStream(cloudUploadId,{portType:'network-ota',networkTarget:target})
        : this.cmdService.run(uploadCmd, currentProjectPath, false, false, commandScope)).subscribe({
          next: (output: CmdOutput) => {
            if (!active) this.streamId = output.streamId;

            if (isCmdTerminalOutput(output)) {
              processExitCode = output.code ?? (output.signal ? 1 : 0);

              if (!this.cancelled && processExitCode !== 0) {
                errorText = output.signal
                  ? this.uploadT('PROCESS_SIGNAL_TERMINATED', { signal: output.signal })
                  : this.uploadT('PROCESS_EXITED_WITH_CODE', { code: processExitCode });

                if (!fullErrorText) {
                  fullErrorText = output.stderr || output.stdout || errorText;
                }

                this.isErrored = true;
              }

              return;
            }

            if (output.type === 'error') {
              errorText = output.error || this.uploadT('PROCESS_START_FAILED');

              if (!fullErrorText) {
                fullErrorText = errorText;
              }

              this.isErrored = true;

              return;
            }

            if (this.cancelled && this['shouldKillImmediately'] && this.streamId) {
              if(!this.streamId.startsWith('cloud:'))this.cmdService.kill(this.streamId);

              this['shouldKillImmediately'] = false;

              return;
            }

            if (this.cancelled) return;

            if (output.data) {
              const lines = (bufferData + output.data).split(/\r\n|\n|\r/);
              bufferData = lines.pop() || '';

              lines.forEach(handleLine);
            }
          },
          error: (error: any) => {
            this.uploadInProgress = false;
            this._builderService.isUploading = false;

            const fullErrorMessage = (error?.error || error?.stack || error?.message || String(error)).toString();

            this.handleUploadError(error.message || this.networkT('UPLOAD_FAILED_FALLBACK'), this.networkT('UPLOAD_FAILED_TITLE'), fullErrorMessage);
            this.workflowService.finishUpload(false, error.message || 'WiFi OTA upload error');
            reject({ state: 'error', text: error.message || this.networkT('UPLOAD_FAILED_FALLBACK') });
          },
          complete: () => {
            if (bufferData.trim()) {
              handleLine(bufferData);

              bufferData = '';
            }

            this.uploadInProgress = false;

            if (this.cancelled) {
              this.logNetworkOtaUpload(this.networkT('LOG_UPLOAD_CANCELLED'), 'warn');

              this.safeUpdateNotice({
                title: this.networkT('CANCELLED'),
                text: this.networkT('CANCELLED'),
                state: 'warn',
                setTimeout: 55000,
                isCancellationNotice: true,
              });

              this._builderService.isUploading = false;

              this.workflowService.finishUpload(false, 'WiFi OTA cancelled');
              reject({ state: 'warn', text: this.networkT('CANCELLED') });

              return;
            }

            if (!completed && !this.isErrored && (processExitCode === null || processExitCode === 0)) {
              completed = true;
            }

            if (this.isErrored) {
              const message = errorText || this.networkT('UPLOAD_FAILED_FALLBACK');

              this._builderService.isUploading = false;

              this.handleUploadError(message, this.networkT('UPLOAD_FAILED_TITLE'), fullErrorText || message);
              this.workflowService.finishUpload(false, message);
              reject({ state: 'error', text: message });

              return;
            }

            if (completed) {
              this.uploadCompleted = true;
              this._builderService.isUploading = false;

              this.workflowService.finishUpload(true);
              this.logNetworkOtaUpload(this.networkT('LOG_UPLOAD_DONE', { size: this.formatBytes(firmwareSize) }), 'done');

              this.safeUpdateNotice({
                title: this.networkT('UPLOAD_DONE_TITLE'),
                text: this.networkT('UPLOAD_DONE_TEXT', { size: this.formatBytes(firmwareSize) }),
                state: 'done',
                setTimeout: 55000,
              });

              resolve({ state: 'done', text: this.networkT('UPLOAD_DONE_SHORT') });

              return;
            }

            const message = this.networkT('UPLOAD_FAILED_FALLBACK');

            this._builderService.isUploading = false;

            this.handleUploadError(message, this.networkT('UPLOAD_FAILED_TITLE'), fullErrorText || message);
            this.workflowService.finishUpload(false, message);
            reject({ state: 'error', text: message });
          }
        });
      } catch (error) {
        this.uploadInProgress = false;
        this._builderService.isUploading = false;

        this.workflowService.finishUpload(false, error.message);
        reject(error?.code === 'PROJECT_LOAD_FAILED' ? error : { state: 'error', text: error.message });
      }
    }).finally(() => {
      if (sharedRequestPath) {
        try { window['fs'].unlinkSync(sharedRequestPath); } catch { /* The build may have cleared .temp. */ }
      }
    });
  }

  private async resolveOtaFirmwareFile(buildPath: string, mode: 'ble' | 'network-ota',
    sharedExecution?: SharedBuildExecution): Promise<string> {
    try {
      if (this.cloudUploadFirmwarePath) return this.cloudUploadFirmwarePath;

      if (window['builder']?.isolatedBuildExecutionVersion === 1
          && !this.projectService.isAilyCodeProject(this.projectService.currentProjectPath)) {
        const execution = sharedExecution ?? await this.verifyFirmware(() =>
          resolveCurrentBuildExecution(this.projectService.currentProjectPath, this.activeUpload?.controller.signal));
        if (!execution || execution.buildPath !== buildPath) throw new Error('BUILD_ARTIFACT_STALE: OTA output does not belong to the current completed execution.');
      }

      return this.uploaderBleService.findFirmwareFile(buildPath);
    } catch (error) {
      throwIfUploadCancelled(this.activeUpload?.controller.signal);
      const message = error?.message || String(error);

      this.uploadInProgress = false;
      this._builderService.isUploading = false;

      this.handleUploadError(message, mode === 'ble' ? this.t('UPLOAD_FAILED_TITLE') : this.networkT('UPLOAD_FAILED_TITLE'), message);
      this.workflowService.finishUpload(false, message);

      throw { state: 'error', text: message };
    }
  }

  private async uploadByBle(buildPath: string, portInfo: any, boardName = '', sharedExecution?: SharedBuildExecution): Promise<ActionState> {
    const firmwarePath = await this.resolveOtaFirmwareFile(buildPath, 'ble', sharedExecution);

    if (!firmwarePath) {
      const message = this.t('NO_FIRMWARE');

      this.logBleUpload(this.t('LOG_ERROR', { message }), 'error');
      this.logBleUpload(this.t('LOG_BUILD_PATH', { path: buildPath }), 'error');

      this.uploadInProgress = false;
      this._builderService.isUploading = false;

      this.handleUploadError(message, this.t('UPLOAD_FAILED_TITLE'), this.t('LOG_BUILD_PATH', { path: buildPath }));
      this.workflowService.finishUpload(false, 'BLE OTA firmware not found');

      throw { state: 'error', text: message };
    }

    const firmware = sharedExecution
      ? await this.verifyFirmware<Uint8Array>(() => window['builder'].readSharedBuildFirmware(sharedExecution, firmwarePath))
      : this.uploaderBleService.readFirmwareFile(firmwarePath);
    await this.activeUpload?.assertFirmwareCurrent?.();
    const firmwareName = window['path'].basename(firmwarePath);
    let lastProgress = -1;
    let lastLoggedProgress = -1;
    let lastLoggedState = '';
    let lastLoggedText = '';
    const targetName = boardName || portInfo?.text || portInfo?.name || this.t('DEFAULT_TARGET_NAME');

    this.logBleUpload(this.t('LOG_PREPARE_UPLOAD', { target: targetName }));
    this.logBleUpload(this.t('LOG_FIRMWARE_FILE', { path: firmwarePath }));
    this.logBleUpload(this.t('LOG_FIRMWARE_SIZE', { size: this.formatBytes(firmware.byteLength) }));

    this.uploadInProgress = true;
    this.uploadCompleted = false;

    this.noticeService.update({
      title: this.t('UPLOADING_TITLE'),
      text: this.t('PREPARING', { target: boardName || portInfo?.text || firmwareName }),
      state: 'doing',
      progress: 0,
      setTimeout: 0,
      stop: () => { this.cancel(); }
    });

    const updateProgress = (progress: BleOtaProgress) => {
      if (this.cancelled) return;

      const progressValue = Math.max(0, Math.min(100, Math.floor(progress.progress || 0)));
      const progressText = progress.text || this.t('UPLOADING_FALLBACK');
      const shouldLogState = progress.state !== lastLoggedState;
      const shouldLogText = progress.state !== 'sending' && progressText !== lastLoggedText;

      const shouldLogProgress = progress.state === 'sending'
        && progressValue > lastLoggedProgress
        && (progressValue === 100 || progressValue - lastLoggedProgress >= 5);

      if (shouldLogState || shouldLogText || shouldLogProgress) {
        const bytesText = typeof progress.bytesSent === 'number' && typeof progress.totalBytes === 'number'
          ? ` (${this.formatBytes(progress.bytesSent)} / ${this.formatBytes(progress.totalBytes)})`
          : '';

        const sectorText = typeof progress.sectorIndex === 'number' && typeof progress.sectorCount === 'number'
          ? ` ${this.t('SECTOR_PROGRESS', { current: progress.sectorIndex + 1, total: progress.sectorCount })}`
          : '';

        const speedText = progress.speed ? `, ${this.formatBytes(progress.speed)}/s` : '';

        this.logBleUpload(`${progressText} ${progressValue}%${bytesText}${sectorText}${speedText}`.trim());

        lastLoggedState = progress.state;
        lastLoggedText = progressText;

        if (progress.state === 'sending') {
          lastLoggedProgress = progressValue;
        }
      }

      if (progressValue === lastProgress && progress.state === 'sending') return;

      lastProgress = progressValue;

      const isVerifyingFirmware = progress.state === 'stopping';

      this.safeUpdateNotice({
        title: isVerifyingFirmware ? progressText : this.t('UPLOADING_TITLE'),
        text: isVerifyingFirmware ? this.uploadT('PLEASE_WAIT') : (progress.text || this.t('UPLOADING_TITLE')),
        state: 'doing',
        progress: progressValue,
        setTimeout: 0,
        stop: () => { this.cancel(); },
      });
    };

    assertBlocklyBuildSource(this.projectService, 'upload');
    if (this.activeUpload) {
      this.activeUpload.dispatchGuard?.assertCurrent();
      this.activeUpload.started = true;
    }
    try {
      const result = await this.uploaderBleService.uploadFirmware(firmware, {
        updateType: 'flash',
        progress: updateProgress,
      });

      if (this.cancelled) {
        throw { state: 'warn', text: this.t('CANCELLED') };
      }

      this.uploadCompleted = true;
      this.uploadInProgress = false;
      this._builderService.isUploading = false;

      this.workflowService.finishUpload(true);
      this.logBleUpload(this.t('LOG_UPLOAD_DONE', { size: this.formatBytes(result.bytes), elapsed: (result.elapsedMs / 1000).toFixed(1) }), 'done');

      this.safeUpdateNotice({
        title: this.t('UPLOAD_DONE_TITLE'),
        text: this.t('UPLOAD_DONE_TEXT', { size: this.formatBytes(result.bytes) }),
        state: 'done',
        setTimeout: 55000,
      });

      return { state: 'done', text: this.t('UPLOAD_DONE_SHORT') };
    } catch (error) {
      this.uploadInProgress = false;
      this._builderService.isUploading = false;

      if (this.cancelled || error?.state === 'warn') {
        this.logBleUpload(this.t('LOG_UPLOAD_CANCELLED'), 'warn');

        this.safeUpdateNotice({
          title: this.t('CANCELLED'),
          text: this.t('CANCELLED'),
          state: 'warn',
          setTimeout: 55000,
          isCancellationNotice: true,
        });

        this.workflowService.finishUpload(false, 'BLE OTA cancelled');

        throw { state: 'warn', text: this.t('CANCELLED') };
      }

      const message = error?.message || error?.text || this.t('UPLOAD_FAILED_FALLBACK');

      this.logBleUpload(this.t('LOG_UPLOAD_FAILED', { message }), 'error');
      this.handleUploadError(message, this.t('UPLOAD_FAILED_TITLE'), message);
      this.workflowService.finishUpload(false, message);

      throw { state: 'error', text: message };
    } finally {
      await this.uploaderBleService.disconnect().catch(() => undefined);
    }
  }

  private formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;

    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  }

  private getNetworkOtaTarget(portInfo: any): NetworkOtaUploadTarget {
    const source = portInfo?.extra?.target || portInfo?.extra || {};
    const host = (source.host || portInfo?.name || '').toString().trim();
    const port = Number(source.port || 65280);
    const uploadPath = (source.uploadPath || '/sketch').toString().trim();

    if (!host) {
      throw new Error(this.networkT('INVALID_HOST'));
    }

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(this.networkT('INVALID_PORT'));
    }

    return {
      id: source.id || portInfo?.name,
      name: source.name || portInfo?.text || '',
      host,
      port,
      username: (source.username || 'arduino').toString(),
      password: (source.password || 'password').toString(),
      uploadPath: uploadPath.startsWith('/') ? uploadPath : `/${uploadPath}`,
      ssl: !!source.ssl,
      timeoutMs: Math.max(1000, Number(source.timeoutMs || 60000)),
    };
  }

  private async hasProjectDependency(dependencyName: string): Promise<boolean> {
    try {
      const packageJson = await this.projectService.getPackageJson();

      const dependencies = {
        ...(packageJson?.dependencies || {}),
        ...(packageJson?.devDependencies || {}),
        ...(packageJson?.optionalDependencies || {}),
        ...(packageJson?.peerDependencies || {}),
      };

      return Object.prototype.hasOwnProperty.call(dependencies, dependencyName);
    } catch (error) {
      console.warn('读取项目依赖失败:', error);

      return false;
    }
  }

  private async canUseWifiOta(): Promise<boolean> {
    const core = (this.projectService.currentBoardConfig?.['core'] || '').toLowerCase();

    return this.isEsp32Core(core) && await this.hasProjectDependency('@aily-project/lib-wifiota');
  }

  private isEsp32Core(core: string): boolean {
    return core === 'esp32' || core.startsWith('esp32:');
  }

  private logNetworkOtaUpload(detail: string, state?: string) {
    this.logService.update({
      detail: `[WiFi OTA] ${detail}`,
      state,
    });

    this.appendUploadLog(`[WiFi OTA] ${detail}`, mapLogStateToLevel(state));
  }

  private logBleUpload(detail: string, state?: string) {
    this.logService.update({
      detail: `[BLE OTA] ${detail}`,
      state,
    });

    this.appendUploadLog(`[BLE OTA] ${detail}`, mapLogStateToLevel(state));
  }

  private uploadT(key: string, params?: Record<string, any>): string {
    return this.translate.instant(`BLOCKLY_EDITOR.UPLOAD.${key}`, params);
  }

  private t(key: string, params?: Record<string, any>): string {
    return this.translate.instant(`BLE_OTA.${key}`, params);
  }

  private networkT(key: string, params?: Record<string, any>): string {
    return this.translate.instant(`NETWORK_OTA.${key}`, params);
  }

  /**
* 取消当前上传过程
*/
  cancel(reason?: unknown) {
    const operation = this.activeUpload;
    if (operation) {
      if (operation.controller.signal.aborted) return;
      operation.controller.abort(reason);
      this.cancelled = true;
      this.uploaderBleService.cancel();
      if (this.workflowService.currentState === ProcessState.BUILDING) {
        if (this.coderBuildActive) this.hostBuilderService.cancel();
        else this._builderService.cancel();
      }
      const cloudRequest = this.activeCloudUploadId;
      const streamId = this.streamId;
      const stops: Promise<unknown>[] = [];
      if (cloudRequest) stops.push(Promise.resolve().then(() => window['cloudBuild'].cancelUpload({ requestId: cloudRequest })));
      if (streamId && !streamId.startsWith('cloud:')) stops.push(this.cmdService.kill(streamId, 12000, true));
      operation.stopping = Promise.allSettled(stops);
      return;
    }
    if (!this.uploadInProgress) {
      return;
    }
    
    console.log("取消上传，当前streamId:", this.streamId);
    
    // 立即设置取消标志，阻止所有后续处理
    this.cancelled = true;

    if (this.cloudUploadInProgress) {
      this.noticeService.update({ title: this.uploadT('CANCELLED'), text: this.uploadT('CANCELLED'), state: 'warn', setTimeout: 55000, isCancellationNotice: true });

      if (this.activeCloudUploadId) {
        const requestId = this.activeCloudUploadId;

        void Promise.resolve().then(() => window['cloudBuild'].cancelUpload({ requestId })).catch(() => undefined);
        this.uploaderBleService.cancel();

        if (this.streamId && !this.streamId.startsWith('cloud:')) this.cmdService.kill(this.streamId);
        else if (!this.streamId) this['shouldKillImmediately'] = true;
      } else if (this.workflowService.currentState === ProcessState.BUILDING) {
        if (this.coderBuildActive) this.hostBuilderService.cancel();
        else this._builderService.cancel();
      }

      // 尚未启动本机烧录时由各异步准备后的上下文检查退出；不提前 reject 或释放本轮状态。
      return;
    }

    this.uploadInProgress = false;
    this._builderService.isUploading = false;

    this.uploaderBleService.cancel();
    
    // 立即更新通知状态为已取消
    this.noticeService.update({
      title: this.uploadT('CANCELLED'),
      text: this.uploadT('CANCELLED'),
      state: 'warn',
      setTimeout: 55000,
      isCancellationNotice: true
    });
    
    // 如果正在编译，取消编译
    if (this.workflowService.currentState === ProcessState.BUILDING) {
      if (this.coderBuildActive) {
        this.hostBuilderService.cancel();
      } else {
        this._builderService.cancel();
      }
    }
    
    // 立即杀死进程（无论streamId是否存在）
    // 如果streamId存在，杀死它；如果不存在，可能需要等待它被设置后再杀死
    if (this.streamId) {
      console.log("杀死上传进程:", this.streamId);
      this.cmdService.kill(this.streamId);
    } else if (this.serialService.currentPortInfo?.type === 'ble') {
      console.log("BLE OTA 上传已请求取消");
    } else {
      console.log("streamId尚未设置，将在获取后立即杀死");

      // 标记为需要立即杀死，当streamId被设置后会立即杀死
      this['shouldKillImmediately'] = true;
    }
    
    // 完成工作流状态
    this.workflowService.finishUpload(false, 'Cancelled by user');
    
  }

  /**
   * 烧录 softdevice 到 nRF5 设备
   * 使用 upload.js 脚本进行烧录，与正常上传流程一致
   * @param softdeviceName softdevice 名称，如 "s110" 或 "none"
   * @param serialPort 串口名称
   * @returns Promise 表示烧录结果
   */
  async flashSoftdevice(softdeviceName: string, serialPort: string): Promise<{ success: boolean; message: string }> {
    try {
      const currentProjectPath = this.projectService.currentProjectPath;
      const { projectPath, projectSessionId } = this.projectService.getProjectDependencySession(currentProjectPath);
      // 获取 softdevice hex 文件路径
      const hexPath = await this.projectService.getSoftdeviceHexPath(softdeviceName);

      if (!hexPath) {
        return { success: false, message: this.uploadT('SOFTDEVICE_HEX_NOT_FOUND', { name: softdeviceName }) };
      }

      // 获取 board.json 配置
      const boardJson = await this.projectService.getBoardJson();

      if (!boardJson || !boardJson.uploadParam) {
        return { success: false, message: this.uploadT('UPLOAD_PARAM_CONFIG_NOT_FOUND') };
      }

      // 获取上传参数模板并替换 hex 文件路径
      let uploadParam = boardJson.uploadParam;

      // 替换 ${'*.hex'} 为实际的 hex 文件路径（不加引号，因为外层可能已有{{}}）
      uploadParam = uploadParam.replace(/\$\{['"]?\*\.hex['"]?\}/g, hexPath);
      uploadParam = uploadParam.replace(/\$\{'\*\.hex'\}/g, hexPath);

      console.log('Softdevice 上传参数:', uploadParam);

      // 准备上传配置 - 使用与 upload.js 相同的配置格式
      const boardModule = await this.projectService.getBoardModule();
      const appDataPath = window['path'].getAppDataPath();

      // 创建一个临时的 buildPath，用于存放 softdevice hex 文件
      const tempBuildPath = this.projectService.isAilyCodeProject(currentProjectPath)
        ? window['path'].join(currentProjectPath, '.build', 'softdevice')
        : window['path'].join(currentProjectPath, '.temp', 'softdevice');

      if (!window['fs'].existsSync(tempBuildPath)) {
        window['fs'].mkdirSync(tempBuildPath, { recursive: true });
      }

      // 复制 hex 文件到临时目录
      const hexFileName = window['path'].basename(hexPath);
      const tempHexPath = window['path'].join(tempBuildPath, hexFileName);

      window['fs'].copySync(hexPath, tempHexPath);

      const uploadConfig = {
        currentProjectPath,
        buildPath: tempBuildPath,
        boardModule,
        appDataPath,
        serialPort,
        uploadParam,
        use_1200bps_touch: false,
        wait_for_upload: false
      };

      // 写入配置文件
      const tempPath = this.projectService.isAilyCodeProject(currentProjectPath)
        ? window['path'].join(currentProjectPath, 'sketch')
        : window['path'].join(currentProjectPath, '.temp');

      if (!window['fs'].existsSync(tempPath)) {
        window['fs'].mkdirSync(tempPath, { recursive: true });
      }

      const configFilePath = window['path'].join(tempPath, 'softdevice-upload-config.json');

      window['fs'].writeFileSync(configFilePath, JSON.stringify(uploadConfig, null, 2));

      // 运行上传脚本
      const uploadScriptPath = window['path'].join(window['path'].getAilyChildPath(), 'scripts', 'upload.js');
      const uploadCmd = `node "${uploadScriptPath}" "${configFilePath}"`;

      console.log('Softdevice 上传命令:', uploadCmd);

      const title = this.uploadT('SOFTDEVICE_FLASHING_TITLE');
      const completeTitle = this.uploadT('SOFTDEVICE_FLASH_SUCCESS_TITLE');
      const errorTitle = this.uploadT('SOFTDEVICE_FLASH_FAILED_TITLE');

      // 显示烧录中通知
      this.noticeService.update({
        title: title,
        text: this.uploadT('INITIALIZING'),
        state: 'doing',
        progress: 0,
        setTimeout: 0
      });

      // 执行上传命令
      return new Promise((resolve) => {
        let hasError = false;
        let errorMessage = '';
        let uploadCompleted = false;
        let lastProgress = 0;
        let currentStage = '';

        try {
        if (currentProjectPath !== this.projectService.currentProjectPath
          || this.projectService.isProjectTransitionInProgress(currentProjectPath)) {
          throw new Error('Upload cancelled: project is closing or has changed.');
        }

        this.cmdService.run(uploadCmd, currentProjectPath, false, false, { projectPath, projectSessionId }).subscribe({
          next: (output: CmdOutput) => {
            if (isCmdTerminalOutput(output)) {
              if ((output.code ?? 0) !== 0 || output.signal) {
                hasError = true;

                errorMessage = output.signal
                  ? this.uploadT('SOFTDEVICE_PROCESS_SIGNAL_TERMINATED', { signal: output.signal })
                  : this.uploadT('SOFTDEVICE_PROCESS_EXITED_WITH_CODE', { code: output.code });
              }

              return;
            }

            if (output.type === 'error') {
              hasError = true;
              errorMessage = output.error || this.uploadT('SOFTDEVICE_PROCESS_START_FAILED');

              return;
            }

            if (output.data) {
              console.log('Softdevice 烧录输出:', output.data);
              this.appendUploadLog(output.data, 'DEBUG');

              const data = output.data;

              // 检查是否有错误信息
              if (data.includes('[ERROR]') || data.includes('Error:') || data.includes('error:')) {
                hasError = true;
                errorMessage = data;

                this.appendUploadLog(data, 'ERROR');
              }

              // 解析 OpenOCD 烧录进度
              // 初始化阶段 (0-10%)
              if (data.includes('CMSIS-DAP: Interface ready') || data.includes('clock speed')) {
                lastProgress = 5;
                currentStage = this.uploadT('CONNECTING_DEVICE');
              }

              if (data.includes('SWD IDCODE') || data.includes('nrf51.cpu')) {
                lastProgress = 10;
                currentStage = this.uploadT('DEVICE_DETECTED');
              }

              // 编程阶段 (10-60%)
              if (data.includes('** Programming Started **')) {
                lastProgress = 15;
                currentStage = this.uploadT('START_WRITING');
              }

              if (data.includes('auto erase enabled')) {
                lastProgress = 20;
                currentStage = this.uploadT('ERASING');
              }

              if (data.includes('Padding image section')) {
                lastProgress = 25;
                currentStage = this.uploadT('PREPARING_DATA');
              }

              if (data.includes('using fast async flash loader')) {
                lastProgress = 30;
                currentStage = this.uploadT('FAST_WRITE_MODE');
              }

              // 写入完成时解析进度
              const writeMatch = data.match(/wrote (\d+) bytes.*in ([\d.]+)s/);

              if (writeMatch) {
                lastProgress = 55;
                currentStage = this.uploadT('WRITTEN_KB', { size: Math.round(parseInt(writeMatch[1]) / 1024) });
              }

              if (data.includes('** Programming Finished **')) {
                lastProgress = 60;
                currentStage = this.uploadT('WRITE_COMPLETE');
              }

              // 验证阶段 (60-90%)
              if (data.includes('** Verify Started **')) {
                lastProgress = 65;
                currentStage = this.uploadT('START_VERIFYING');
              }

              const verifyMatch = data.match(/verified (\d+) bytes/);

              if (verifyMatch) {
                lastProgress = 85;
                currentStage = this.uploadT('VERIFIED_KB', { size: Math.round(parseInt(verifyMatch[1]) / 1024) });
              }

              if (data.includes('** Verified OK **')) {
                lastProgress = 90;
                currentStage = this.uploadT('VERIFY_SUCCESS');
              }

              // 完成阶段 (90-100%)
              if (data.includes('** Resetting Target **')) {
                lastProgress = 95;
                currentStage = this.uploadT('RESETTING_DEVICE');
              }

              if (data.includes('shutdown command invoked')) {
                lastProgress = 100;
                currentStage = this.uploadT('SOFTDEVICE_FLASH_COMPLETE');
                uploadCompleted = true;
              }

              // 更新进度显示
              if (lastProgress > 0) {
                this.noticeService.update({
                  title: title,
                  text: currentStage || this.uploadT('SOFTDEVICE_FLASHING_TEXT', { name: softdeviceName }),
                  state: 'doing',
                  progress: lastProgress,
                  setTimeout: 0
                });
              }
            }
          },
          error: (error: any) => {
            console.error('Softdevice 烧录错误:', error);

            this.noticeService.update({
              title: errorTitle,
              text: this.uploadT('SOFTDEVICE_FLASH_FAILED_WITH_MESSAGE', { message: error.message || error }),
              state: 'error',
              setTimeout: 60000
            });

            resolve({ success: false, message: this.uploadT('SOFTDEVICE_FLASH_FAILED_WITH_MESSAGE', { message: error.message || error }) });
          },
          complete: () => {
            console.log('Softdevice 烧录命令执行完成, hasError:', hasError, 'uploadCompleted:', uploadCompleted);

            if (hasError) {
              this.noticeService.update({
                title: errorTitle,
                text: errorMessage || this.uploadT('SOFTDEVICE_FLASH_FAILED_TITLE'),
                state: 'error',
                setTimeout: 60000
              });

              resolve({ success: false, message: errorMessage || this.uploadT('SOFTDEVICE_FLASH_FAILED_TITLE') });
            } else {
              this.noticeService.update({
                title: completeTitle,
                text: this.uploadT('SOFTDEVICE_FLASH_SUCCESS_TEXT', { name: softdeviceName }),
                state: 'done',
                setTimeout: 5000
              });

              resolve({ success: true, message: this.uploadT('SOFTDEVICE_FLASH_SUCCESS_SHORT') });
            }
          }
        });
        } catch (error) {
          resolve({ success: false, message: error.message });
        }
      });
    } catch (error: any) {
      console.error('烧录 softdevice 失败:', error);

      this.noticeService.update({
        title: this.uploadT('SOFTDEVICE_FLASH_FAILED_TITLE'),
        text: this.uploadT('SOFTDEVICE_FLASH_FAILED_WITH_MESSAGE', { message: error.message || error }),
        state: 'error',
        setTimeout: 60000
      });

      return { success: false, message: this.uploadT('SOFTDEVICE_FLASH_FAILED_WITH_MESSAGE', { message: error.message || error }) };
    }
  }
}
