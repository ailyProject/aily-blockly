import type { PortItem } from './serial.service';

const deviceIdentityFields = ['type', 'serialNumber', 'vendorId', 'productId', 'pnpId'] as const;
export type SerialUploadDevice = Pick<PortItem, 'name' | typeof deviceIdentityFields[number]> & { uploadRetryId?: string };

export interface SerialPortConflict {
  port: string;
  owner?: { pid: number; name: string; source: string };
  device?: SerialUploadDevice;
  release: 'manual';
}

interface SerialPortOwnership {
  status: 'occupied' | 'available' | 'unconfirmed';
  owner?: SerialPortConflict['owner'];
}

export class SerialUploadConflictError extends Error {
  readonly code = 'SERIAL_PORT_BUSY';
  readonly state = 'error';
  readonly uploadStarted = false;
  readonly uploadOutcome = 'not-started';

  constructor(readonly serialPortConflict: SerialPortConflict, readonly text: string, readonly detail?: string) {
    super(text);
  }
}

export async function inspectUploadSerialPort(port: string): Promise<SerialPortOwnership> {
  try {
    const result = await window.electronAPI?.SerialPort?.inspectOwner?.(port) as SerialPortOwnership | undefined;
    if (result?.status === 'occupied' || result?.status === 'available') return result;
  } catch {
    // An unavailable system diagnosis must never mask the uploader's result.
  }
  return { status: 'unconfirmed' };
}

export function captureSerialUploadDevice(port: string, selected?: PortItem | null): SerialUploadDevice {
  return { name: port, ...Object.fromEntries(deviceIdentityFields
    .filter(field => typeof selected?.[field] === 'string' && selected[field].length > 0)
    .map(field => [field, selected?.[field]])) };
}

export function assertSerialRetryDevice(expected: unknown, selected?: PortItem): void {
  if (expected === undefined) return;
  const device = expected as Partial<SerialUploadDevice> | null;
  if (device && selected && typeof device.name === 'string' && device.name === selected.name
    && deviceIdentityFields.every(field => device[field] === undefined || device[field] === selected[field])) return;
  throw Object.assign(new Error('原串口设备已变化，请重新选择设备后发起烧录。'), {
    code: 'SERIAL_RETRY_DEVICE_CHANGED', uploadStarted: false, uploadOutcome: 'not-started',
  });
}

export function serialUploadConflict(port: string, ownership: SerialPortOwnership, text: string, detail?: string,
  device?: SerialUploadDevice): SerialUploadConflictError {
  return new SerialUploadConflictError({
    port,
    ...(ownership.owner ? { owner: ownership.owner } : {}),
    ...(device ? { device } : {}),
    release: 'manual',
  }, text, detail);
}

export function isSerialPortOpenBusy(message: string, port: string): boolean {
  if (/(?:can't|could not|cannot|failed to|unable to) open[^\r\n]*(?:resource busy|device busy|\bEBUSY\b|already in use|used by another|cannot lock port)/i.test(message)) {
    return true;
  }

  const com = /^(?:\\\\\.\\)?(COM[1-9]\d{0,4})$/i.exec(port)?.[1].toUpperCase();
  if (!com) return false;

  // esptool uses the same headline for busy and missing ports. Correlate it
  // with pySerial's Win32 error for the selected COM port, across output lines.
  const openErrors = message.matchAll(
    /could not open port\s+(['"])(?:\\\\\.\\)?(COM[1-9]\d{0,4})\1:\s*PermissionError\(13,[^\r\n]*?,\s*None,\s*(5|32|33)\)/gi,
  );
  for (const [, , failedPort, winError] of openErrors) {
    if (failedPort.toUpperCase() !== com) continue;
    if (winError !== '5') return true;
    const busyOrMissing = new RegExp(`could not open ${com}, the port is busy or doesn['’]t exist\\b`, 'i');
    if (busyOrMissing.test(message)) return true;
  }
  return false;
}

export function reportsFirmwareWrite(line: string): boolean {
  return /\b(?:erasing flash|chip erase|writing (?:flash|at 0x|\d+ bytes|\|)|wrote \d+ bytes|flash (?:written|verified)|programming (?:flash|at ))/i.test(line);
}

export function readSerialUploadConflict(error: unknown): SerialUploadConflictError | undefined {
  const failure = error as Partial<SerialUploadConflictError> | undefined;
  return failure?.code === 'SERIAL_PORT_BUSY' && failure.uploadStarted === false
    && failure.serialPortConflict?.port ? failure as SerialUploadConflictError : undefined;
}

export function serialUploadConflictResult(error: unknown): Record<string, unknown> {
  const failure = readSerialUploadConflict(error);
  if (!failure) return {};
  return { code: failure.code, serialPortConflict: failure.serialPortConflict,
    uploadStarted: failure.uploadStarted, uploadOutcome: failure.uploadOutcome };
}
