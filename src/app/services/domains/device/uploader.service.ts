import { Inject, Injectable, Optional } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';
import { ElectronService } from '@core/platform/public-api';
import { BuilderService, type BuildInput } from '@domain/build/public-api';
import { NpmService } from '@domain/dependencies/public-api';
import { ConfigService } from '@core/preferences/public-api';
import { MetricsService } from '@core/metrics/public-api';
import { SerialService } from './serial.service';
import { captureSerialUploadDevice, inspectUploadSerialPort, readSerialUploadConflict, serialUploadConflict } from './serial-upload-conflict';
import { captureNonSerialTarget, retryFirmwareChanged, SerialUploadRetry, uploadBuildIdentity } from './upload-dispatch';
import { throwIfUploadCancelled } from './upload-cancellation';
import type { UploadRecoveryPolicy } from './policies/upload-recovery-policy';
import { ProjectService, CODER_EXECUTION_PORT, CODER_BOARD_REQUIRED_MESSAGE, type CoderExecutionPort } from '@domain/project/public-api';
import { resolveUploadDispatchMode } from './policies/upload-dispatch-policy';

import {
  DEVICE_APPLICATION_PORT,
  type DeviceApplicationPort,
} from './ports/device-application.port';

import {
  type LinuxBoardConnector,
  type LinuxBoardExecutionRoute,
  normalizeProjectMode,
  resolveLinuxBoardConnectorSelection,
  resolveLinuxBoardExecutionRoute,
} from '@shared/public-api';

export type FirmwareUploadOptions =
  | { preparedFirmware: BuildInput; reuseCloudFirmware?: never; reuseExistingFirmware?: never; expectedArtifactId?: never }
  | { preparedFirmware?: never; reuseCloudFirmware: true; reuseExistingFirmware?: never; expectedArtifactId?: never }
  | { preparedFirmware?: never; reuseCloudFirmware?: never; reuseExistingFirmware: true; expectedArtifactId?: never }
  | { preparedFirmware?: never; reuseCloudFirmware?: never; reuseExistingFirmware?: never; expectedArtifactId: string };

@Injectable({
  providedIn: 'root'
})

export class UploaderService {
  private uploadOperationSequence = 0;
  private activeUpload?: AbortController;
  private serialRetry?: SerialUploadRetry;

  constructor(
    @Inject(DEVICE_APPLICATION_PORT)
    private application: DeviceApplicationPort,
    private electronService: ElectronService,
    private serialService: SerialService,
    private projectService: ProjectService,
    private builderService: BuilderService,
    private translate: TranslateService,
    @Optional() @Inject(CODER_EXECUTION_PORT) private coderExecution: CoderExecutionPort | null,
    private npmService: NpmService,
    private configService: ConfigService,
    private metrics: MetricsService,
  ) { }

  requiresLocalPort(): boolean {
    // Arduino 始终使用本地端口；Python 仅在所选 Linux 连接方式为 serial 时需要端口。
    if (!this.isPythonProject()) return true;

    const route = this.currentLinuxBoardRoute();

    return route ? this.currentLinuxBoardTransport(route) === 'serial' : false;
  }

  private isPythonProject(): boolean {
    // 上传模式与生成器保持同源，只由项目 package.json.devmode 决定。
    return normalizeProjectMode(this.projectService.currentPackageData) === 'python';
  }

  private currentLinuxBoardRoute(): LinuxBoardExecutionRoute | null {
    // Python 项目还必须匹配 board.json.mode/connector 才能进入 Linux 执行路径。
    return resolveLinuxBoardExecutionRoute(
      this.projectService.currentPackageData,
      this.projectService.currentBoardConfig,
    );
  }

  private currentLinuxBoardTransport(
    route: LinuxBoardExecutionRoute,
  ): LinuxBoardConnector | null {
    return resolveLinuxBoardConnectorSelection(
      route.connectors,
      this.application.getLinuxBoardSelectedTransport(),
    );
  }

  private async uploadPythonProject(route: LinuxBoardExecutionRoute): Promise<any> {
    const transport = this.currentLinuxBoardTransport(route);

    if (!transport) throw new Error(this.t('SELECT_CONNECTION'));

    const prepared = await this.preparePythonProject(route);

    return this.application.syncAndRunLinuxBoardSource(
      prepared.source,
      prepared.projectPath,
      transport,
      prepared.entry,
    );
  }

  stopPythonProject(): Promise<Record<string, unknown>> {
    return this.application.stopLinuxBoardProject();
  }

  private async preparePythonProject(route: LinuxBoardExecutionRoute): Promise<{
    source: string;
    projectPath: string;
    entry: string;
  }> {
    const projectPath = this.projectService.currentProjectPath;

    if (!projectPath) throw new Error(this.t('INVALID_PROJECT_PATH'));

    await this.builderService.build();

    const currentRoute = this.currentLinuxBoardRoute();

    if (
      this.projectService.currentProjectPath !== projectPath
      || currentRoute?.entry !== route.entry
      || currentRoute?.connectors.join(',') !== route.connectors.join(',')
    ) {
      throw new Error(this.t('PROJECT_CHANGED_DURING_BUILD'));
    }

    const entryPath = this.electronService.pathJoin(projectPath, ...route.entry.split('/'));
    const source = window['fs'].readFileSync(entryPath, 'utf8');

    return { source, projectPath, entry: route.entry };
  }

  /** 未标记类型的历史端口按串口处理。 */
  private isSerialPortType(type: string | null | undefined): boolean {
    return !type || type === 'serial';
  }

  private createUploadOperationId(kind: string, port: any): string {
    this.uploadOperationSequence += 1;

    const normalizedKind = String(kind || 'firmware-upload').replace(/[^a-z0-9_.-]+/gi, '-');
    const normalizedPort = String(port || 'unknown').replace(/[^a-z0-9_.-]+/gi, '-');

    return `${normalizedKind}-${normalizedPort}-${Date.now()}-${this.uploadOperationSequence}`;
  }

  private resumeLifecycleFromPolicy(
    recovery: UploadRecoveryPolicy | null | undefined,
  ): Record<string, unknown> {
    if (!recovery || typeof recovery !== 'object') return {};

    return {
      recovery,
      maxWaitMs: recovery.maxWaitMs,
      retryIntervalMs: recovery.retryIntervalMs,
      settleMs: recovery.settleMs,
    };
  }

  private async sendSerialResourceUploadSignal(
    signal: string,
    port: any,
    portType = this.serialService.currentPortInfo?.type,
    lifecycle: Record<string, unknown> = {},
  ): Promise<void> {
    const resolvedPortType = portType || 'serial';

    if (!port || !this.isSerialPortType(resolvedPortType)) {
      console.log(`[Uploader] 跳过 ${signal}：非串口设备（port=${port}, portType=${resolvedPortType}）`);

      return;
    }

    // 让订阅方（AI 串口调试器、文件系统管理器等）把"释放串口"的
    // Promise 推进 waitFor，这里等它们全部完成后再开始处理后续动作。
    const waitFor: Promise<void>[] = [];

    const payload: Record<string, unknown> = {
      port,
      portType: resolvedPortType,
      waitFor,
      reason: 'firmware-upload',
      restore: true,
      ...lifecycle,
    };

    const subappLifecycleTask = this.application.handleSubappSignal(signal, payload);

    if (subappLifecycleTask) waitFor.push(subappLifecycleTask);

    this.application.sendToolSignal(signal, payload);
    console.log(`[Uploader] ${signal} 发出，收到 ${waitFor.length} 个 waitFor Promise（port=${port}）`);

    if (waitFor.length > 0) {
      try {
        await Promise.all(waitFor);
        console.log(`[Uploader] ${signal} 所有订阅方已完成释放`);
      } catch (err) {
        if (signal === 'serial-monitor:disconnect') throw err;

        console.warn(`[Uploader] ${signal} 等待订阅方完成时报错:`, err);
      }
    }

    // node-serialport 的 close 回调返回后，Windows 还要短暂窗口才会真正放开
    // 独占句柄；这里给外部 esptool.exe 等 child_process 一点缓冲，避免
    // "Could not open COMx, the port is busy" 报错。即使本次没有订阅方释放
    // 串口（waitFor=0），上一次其他串口工具的关闭也可能
    // 刚发生不久，仍然需要这个缓冲。
    if (signal === 'serial-monitor:disconnect') {
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }

  async uploadManual() {
    const project = this.projectService.currentProjectPath;
    const port = this.serialService.currentPort;
    const selected = this.serialService.currentPortInfo;
    const record = window['uploader']?.manualReceipt;
    if (!record || !project || !port || this.isPythonProject()) {
      return this.upload();
    }

    const projectCurrent = this.projectService.captureCurrentProjectGuard();
    const nonSerial = this.projectService.isAilyCodeProject(project) ? captureNonSerialTarget(this.serialService) : undefined;
    const device = {
      name: port, type: selected?.type, serialNumber: selected?.serialNumber,
      vendorId: selected?.vendorId, productId: selected?.productId, pnpId: selected?.pnpId,
    };

    const request = await record({ action: 'begin', project, device }).catch(() => null);

    const finish = (result: Record<string, unknown>) => request
      ? record({ action: 'finish', project, request, result }).catch(() => undefined)
      : undefined;

    const current = () => {
      const active = this.serialService.currentPortInfo;
      return projectCurrent() && this.serialService.currentPort === port
        && (!nonSerial || nonSerial.matches(this.serialService))
        && active?.serialNumber === device.serialNumber
        && active?.vendorId === device.vendorId && active?.productId === device.productId && active?.pnpId === device.pnpId;
    };

    try {
      const result = await this.upload(project, port, undefined, current);

      await finish(result);

      return result;
    } catch (error: any) {
      await finish({ state: error?.state ?? 'error', notStarted: error?.uploadStarted === false,
        ...(error?.code ? { code: error.code } : {}),
        ...(error?.uploadOutcome === 'unknown' || error?.uploadOutcome === 'failed'
          ? { uploadOutcome: error.uploadOutcome, uploadStarted: error.uploadStarted } : {}) });
      throw error;
    }
  }

  async upload(projectPath = this.projectService.currentProjectPath, port?: string, target?: FirmwareUploadOptions | string,
    manualTargetCurrent?: () => boolean, requestSignal?: AbortSignal, serialRetryDevice?: unknown) {
    throwIfUploadCancelled(requestSignal);
    const initialTarget = !manualTargetCurrent && this.coderExecution && projectPath === this.projectService.currentProjectPath
      && this.projectService.isAilyCodeProject(projectPath) ? captureNonSerialTarget(this.serialService, port) : undefined;
    if (this.configService.isCoderProduct() && !await this.projectService.ensureCoderBoardSelected(projectPath)) {
      return { state: 'warn', text: CODER_BOARD_REQUIRED_MESSAGE, buildOutcome: 'not-started' };
    }

    const firmware: FirmwareUploadOptions | undefined = typeof target === 'string' ? { expectedArtifactId: target } : target;

    if (firmware?.expectedArtifactId !== undefined && !/^[a-f0-9]{64}$/.test(firmware.expectedArtifactId)) {
      throw new Error('SIMULATION_UPLOAD_UNSUPPORTED: A verified Blockly firmware Artifact is required.');
    }

    const projectCurrent = firmware ? this.projectService.captureCurrentProjectGuard() : undefined;

    const assertUploadCurrent = () => {
      throwIfUploadCancelled(requestSignal);
      if ((manualTargetCurrent && !manualTargetCurrent()) || (initialTarget && !initialTarget.matches(this.serialService))) {
        throw Object.assign(new Error(this.translate.instant('SERIAL.SELECT_PORT_FIRST')), { uploadStarted: false, uploadOutcome: 'not-started' });
      }

      if (firmware && (this.projectService.isAilyCodeProject(projectPath) || this.isPythonProject()
        || !projectCurrent?.() || this.projectService.currentProjectPath !== projectPath
        || this.serialService.currentPort !== port)) {
        throw Object.assign(new Error('Prepared firmware upload no longer owns the requested project and port.'),
          { code: 'PREPARED_FIRMWARE_UNAVAILABLE', uploadStarted: false, uploadOutcome: 'not-started' });
      }
    };

    assertUploadCurrent();
    if (this.coderExecution && this.projectService.isAilyCodeProject(projectPath) && !this.projectService.isCoderProjectContext) {
      return this.coderExecution.upload(projectPath, port, requestSignal, serialRetryDevice, manualTargetCurrent);
    }
    if (this.configService.isCoderProduct()) {
      try { await this.npmService.assertCoderDependenciesReady(projectPath, 'firmware-upload'); }
      catch (error) { throw Object.assign(error, { uploadStarted: false, uploadOutcome: 'not-started' }); }
    }
    assertUploadCurrent();
    if (this.activeUpload) throw { state: 'warn', text: this.translate.instant('BLOCKLY_EDITOR.UPLOAD.BUSY_UPLOADING'),
      uploadStarted: false, uploadOutcome: 'not-started' };
    const retry = (this.serialRetry ??= new SerialUploadRetry()).take(projectPath, serialRetryDevice, () =>
      captureSerialUploadDevice(this.serialService.currentPort, this.serialService.currentPortInfo));
    retry?.();
    const upload = new AbortController();
    const signal = requestSignal ? AbortSignal.any([requestSignal, upload.signal]) : upload.signal;
    this.activeUpload = upload;
    const finish = this.projectService.beginCoderOperation('upload');

    try {
      return await this.uploadCurrentProject(firmware, () => {
        throwIfUploadCancelled(signal);
        assertUploadCurrent();
        retry?.();
      }, signal, !!retry, manualTargetCurrent);
    } finally {
      this.activeUpload = undefined;
      finish();
    }
  }

  private async uploadCurrentProject(firmware: FirmwareUploadOptions | undefined, assertUploadCurrent: () => void,
    signal?: AbortSignal, retry = false, originalTargetCurrent?: () => boolean) {
    // Python 将 main.py 交给 Linux connector 同步并运行；其余项目保留原 Arduino 固件上传流程。
    if (this.isPythonProject()) {
      const pythonRoute = this.currentLinuxBoardRoute();

      if (!pythonRoute) {
        throw new Error(this.t('INVALID_BOARD_CONFIG'));
      }

      const result = await this.uploadPythonProject(pythonRoute);

      if (result?.state === 'done') this.metrics.record('upload_succeeded');

      return result;
    }

    const uploadPort = this.serialService.currentPort;
    const uploadPortType = this.serialService.currentPortInfo?.type;
    const uploadDevice = typeof uploadPort === 'string'
      ? captureSerialUploadDevice(uploadPort, this.serialService.currentPortInfo) : undefined;
    const projectPath = this.projectService.currentProjectPath;
    const operationId = this.createUploadOperationId('firmware-upload', uploadPort);
    const projectCurrent = this.projectService.captureCurrentProjectGuard?.();
    const settings = this.configService.getCompileSettingsKey?.();
    let selectedBuild = uploadBuildIdentity(projectPath);
    const dispatchGuard = {
      assertCurrent: assertUploadCurrent, retry,
      selectFirmware: (backend: 'local' | 'cloud', requestId?: string) => {
        selectedBuild = uploadBuildIdentity(projectPath, backend, requestId);
        if (retry && !selectedBuild) throw retryFirmwareChanged();
      },
    };
    // Use the selection made before the command started. A concurrent build or
    // project switch while diagnosing a failure must never become its retry.
    const retryDevice = () => {
      if (!uploadDevice || retry || !selectedBuild || !projectCurrent || !this.isSerialPortType(uploadPortType)) return;
      const current = () => {
        try {
          return projectCurrent() && settings === this.configService.getCompileSettingsKey?.()
            && (!originalTargetCurrent || originalTargetCurrent());
        } catch { return false; }
      };
      return this.serialRetry?.issue(projectPath, current, uploadDevice, selectedBuild);
    };
    let enteredEditor = false;
    let uploadOutcome = 'failed';
    let resourceRecovery: UploadRecoveryPolicy | undefined;
    let restoreSerial = true;
    // Coder has already presented its project-scoped notice before board and port selection.
    const preparation = this.projectService.isCoderProjectContext ? undefined : this.application.beginUploadPreparation(
      this.translate.instant('BLOCKLY_EDITOR.UPLOAD.UPLOADING_TITLE'),
      this.translate.instant('BLOCKLY_EDITOR.UPLOAD.PREPARING_DATA'),
    );

    try {
      await Promise.all([
        preparation?.painted,
        this.sendSerialResourceUploadSignal('serial-monitor:disconnect', uploadPort, uploadPortType, { operationId }),
      ]);
      if (typeof uploadPort === 'string' && this.isSerialPortType(uploadPortType)) {
        const ownership = await inspectUploadSerialPort(uploadPort);
        assertUploadCurrent();
        if (ownership.status === 'occupied') {
          throw serialUploadConflict(uploadPort, ownership,
            this.translate.instant('BLOCKLY_EDITOR.UPLOAD.SERIAL_PORT_BUSY', { port: uploadPort }), undefined, uploadDevice);
        }
      }
      const hasBlocklyUploader = this.application.hasActionListener('uploader-upload-begin');
      const isAilyCodeProject = this.projectService.isAilyCodeProject();
      const uploadDispatchMode = resolveUploadDispatchMode({ isAilyCodeProject, hasBlocklyUploader });

      assertUploadCurrent();

      let uploadResult: any;
      let uploadFeedbackError = '';
      let uploadFeedbackSuccess = true;

      if (uploadDispatchMode === 'coder-direct') {
        // Coder 路由不挂载 BlocklyEditorComponent，因此没有 upload-begin 监听器。
        // 直接进入共享上传器，避免等待五分钟超时；共享上传器只在构建入口和
        // buildPath 上区分 Coder，串口、板卡命令、进度与恢复语义保持一致。
        enteredEditor = true;
        uploadResult = await this.application.uploadFromBlocklyEditor(signal, dispatchGuard);
      } else if (uploadDispatchMode === 'blockly-action') {
        const payload = firmware ? { ...firmware, projectPath, port: uploadPort } : {};
        enteredEditor = true;
        const feedback = await this.application.dispatchActionWithFeedback('upload-begin',
          { ...payload, signal, dispatchGuard }, 0);
        uploadResult = feedback?.data?.result;
        uploadFeedbackError = feedback?.error || '';
        uploadFeedbackSuccess = feedback?.success !== false && feedback?.data?.success !== false;
      } else {
        throw new Error('当前上传编辑器尚未就绪，请等待项目完成加载后重试。');
      }

      resourceRecovery = uploadResult?.resourceRecovery;

      const uploadSuccess = uploadFeedbackSuccess
        && !!uploadResult
        && uploadResult?.state !== 'error';

      if (!uploadSuccess) {
        const conflict = readSerialUploadConflict(uploadResult);
        if (conflict) throw conflict;
        const error: any = new Error(uploadResult?.text || uploadFeedbackError || '上传失败');
        error.state = uploadResult?.state || 'error';
        error.text = uploadResult?.text || uploadFeedbackError || '上传失败';
        if (uploadResult?.code) error.code = uploadResult.code;
        if (typeof uploadResult?.uploadStarted === 'boolean') error.uploadStarted = uploadResult.uploadStarted;
        if (uploadResult?.uploadOutcome) error.uploadOutcome = uploadResult.uploadOutcome;
        if (uploadResult?.cleanupConfirmed === false) error.cleanupConfirmed = false;
        error.result = uploadResult;

        throw error;
      }

      if (uploadResult?.state === 'done') this.metrics.record('upload_succeeded');

      if (!this.electronService.isWindowFocused()) {
        this.electronService.notify('上传', uploadResult?.text || '');
      }

      uploadOutcome = 'success';

      return uploadResult;
    } catch (error: any) {
      restoreSerial = error?.cleanupConfirmed !== false;
      const conflict = readSerialUploadConflict(error);
      if (conflict) {
        const diagnosed = conflict.serialPortConflict.owner || !conflict.detail || typeof uploadPort !== 'string'
          ? conflict
          : serialUploadConflict(uploadPort, await inspectUploadSerialPort(uploadPort), conflict.text, conflict.detail, uploadDevice);
        const device = retryDevice();
        if (device) diagnosed.serialPortConflict.device = device;
        this.application.publishUploadFailure(this.translate.instant('BLOCKLY_EDITOR.UPLOAD.FAILED_TITLE'),
          diagnosed.text, diagnosed.detail);
        throw diagnosed;
      }
      if (!this.electronService.isWindowFocused()) {
        this.electronService.notify('上传', error?.text || error?.message || '上传失败');
      }
      if (error?.uploadStarted === true && uploadDevice) {
        const retryable = error.uploadOutcome === 'failed' && !signal?.aborted && !error.code && error.cleanupConfirmed !== false;
        error.selectedPort = (retryable && retryDevice()) || uploadDevice;
      }
      if (!enteredEditor && error && typeof error === 'object') {
        Object.assign(error, { uploadStarted: false, uploadOutcome: 'not-started' });
      }
      throw error;
    } finally {
      preparation?.close();
      if (restoreSerial) await this.sendSerialResourceUploadSignal(
        'serial-monitor:connect',
        uploadPort,
        uploadPortType,
        {
          operationId,
          outcome: uploadOutcome,
          ...this.resumeLifecycleFromPolicy(resourceRecovery),
        },
      );
    }
  }

  private t(key: string, params?: Record<string, unknown>): string {
    return this.translate.instant(`AILY_CONNECTOR.${key}`, params);
  }

  /**
  * 取消当前编译过程
  */

  cancel(projectPath = this.projectService.currentProjectPath) {
    if (this.coderExecution && this.projectService.isAilyCodeProject(projectPath) && !this.projectService.isCoderProjectContext) { this.coderExecution.cancel(projectPath, 'upload'); return; }
    if (this.activeUpload) {
      this.activeUpload.abort();
      return;
    }

    this.application.dispatchAction('upload-cancel', {}, result => {
      if (result.success) {
      } else {
      }
    });
  }

  /**
   * 烧录 softdevice 到 nRF5 设备
   * @param softdeviceName softdevice 名称，如 "s110" 或 "none"
   * @param serialPort 串口名称
   * @returns Promise 表示烧录结果
   */
  async flashSoftdevice(softdeviceName: string, serialPort: string): Promise<{ success: boolean; message: string }> {
    if (this.configService.isCoderProduct()) {
      try {
        await this.npmService.assertCoderDependenciesReady(this.projectService.currentProjectPath);
      } catch (error) {
        return { success: false, message: error instanceof Error ? error.message : String(error) };
      }
    }

    const uploadPort = serialPort || this.serialService.currentPort;
    const uploadPortType = this.serialService.currentPortInfo?.type;
    const operationId = this.createUploadOperationId('flash-softdevice', uploadPort);
    let uploadOutcome = 'failed';

    try {
      await this.sendSerialResourceUploadSignal(
        'serial-monitor:disconnect',
        uploadPort,
        uploadPortType,
        { operationId },
      );

      const result = await this.application.dispatchActionWithFeedback('flash-softdevice', {
        softdeviceName,
        serialPort
      }, 300000);

      uploadOutcome = result.data?.result?.success ? 'success' : 'failed';
      
      if (!this.electronService.isWindowFocused()) {
        const message = result.data?.result?.success ? 'SoftDevice 烧录成功' : 'SoftDevice 烧录失败';

        this.electronService.notify('烧录', message);
      }

      return result.data?.result || { success: false, message: '烧录失败' };
    } catch (error: any) {
      if (!this.electronService.isWindowFocused()) {
        this.electronService.notify('烧录', 'SoftDevice 烧录失败');
      }

      return { success: false, message: error.message || '烧录失败' };
    } finally {
      await this.sendSerialResourceUploadSignal(
        'serial-monitor:connect',
        uploadPort,
        uploadPortType,
        { operationId, outcome: uploadOutcome },
      );
    }
  }
}
