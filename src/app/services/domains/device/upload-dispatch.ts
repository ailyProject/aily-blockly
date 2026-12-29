import { assertSerialRetryDevice, type SerialUploadDevice } from './serial-upload-conflict';
import type { PortItem, SerialService } from './serial.service';

export function uploadDeviceKey(port: PortItem): string {
  if (port.type === 'debugger') return `debugger:${port.probeVidPid?.toLowerCase()}:${port.probeSerial || ''}`;
  return `${port.type || 'serial'}:${port.name}`;
}

/** Keep the selection made before asynchronous board checks. A different explicit port requests serial. */
export function captureNonSerialTarget(source: SerialService | undefined, requested?: string) {
  const info = source?.currentPortInfo;
  if (!info?.type || info.type === 'serial' || (requested?.trim() && requested.trim() !== source.currentPort)) return;
  const port: PortItem = { ...info, name: source.currentPort };
  const key = uploadDeviceKey(port);
  return {
    port,
    matches: (current: SerialService) => !!port.name && current.currentPort === port.name
      && !!current.currentPortInfo && uploadDeviceKey(current.currentPortInfo) === key,
  };
}

/** Recheck at the last pre-dispatch boundary, after slow validation or tool installation. */
export interface UploadDispatchGuard {
  assertCurrent(): void;
  retry: boolean;
  selectFirmware?(backend: 'local' | 'cloud', buildRequestId?: string): void;
}

export function uploadRefused(code: string, message: string) {
  return Object.assign(new Error(message), { code, state: 'error', text: message,
    uploadStarted: false, uploadOutcome: 'not-started' });
}

export function retryFirmwareChanged() {
  return uploadRefused('SERIAL_RETRY_FIRMWARE_CHANGED', '固件或工程状态已变化，请核对当前版本后重新发起烧录。');
}

/** This receipt detects a replaced selection. Only the uploader can verify
 * that its original files, board inputs and live program are still current. */
export function uploadBuildIdentity(project: string, backend?: 'local' | 'cloud', requestId?: string): string | undefined {
  try {
    const filename = window['path'].join(project, '.log', 'compile', 'latest-result.json');
    const value = JSON.parse(window['fs'].readFileSync(filename, 'utf8'));
    if (value?.version !== 1 || value.projectPath !== project || value.success !== true
      || typeof value.buildRequestId !== 'string' || !value.buildRequestId
      || (requestId && value.buildRequestId !== requestId)
      || (backend && value.buildProvenance?.backend && value.buildProvenance.backend !== backend)) return;
    return JSON.stringify([value.buildRequestId, value.buildInput, value.buildProvenance, value.finishedAt]);
  } catch { return; }
}

/** A confirmation is scoped to this project session and the original selection.
 * A new attempt consumes it, even if the serial port is still occupied. */
export class SerialUploadRetry {
  private pending?: { id: string; project: string; current: () => boolean; device: SerialUploadDevice; build: string };

  issue(project: string, current: () => boolean, device: SerialUploadDevice,
    build = uploadBuildIdentity(project)): SerialUploadDevice {
    if (!build || !current() || build !== uploadBuildIdentity(project)) return device;
    const id = crypto.randomUUID();
    this.pending = { id, project, current, device: { ...device }, build };
    return { ...device, uploadRetryId: id };
  }

  take(project: string, requested: unknown, selected: () => SerialUploadDevice): (() => void) | undefined {
    const pending = this.pending;
    this.pending = undefined;
    if (requested === undefined) return;
    if (!pending || (requested as SerialUploadDevice)?.uploadRetryId !== pending.id || pending.project !== project)
      throw retryFirmwareChanged();
    return () => {
      assertSerialRetryDevice(pending.device, selected());
      if (!pending.current() || uploadBuildIdentity(project) !== pending.build) throw retryFirmwareChanged();
    };
  }
}
