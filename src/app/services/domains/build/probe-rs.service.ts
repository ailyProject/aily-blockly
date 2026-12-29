import { Injectable } from '@angular/core';
import { ElectronService } from '@core/platform/public-api';

export interface ProbeRsProbe {
  index: number | null;
  name?: string;
  vidPid?: string;
  serial?: string | null;
  shortSerial?: string | null;
  type?: string;
  raw?: string;
}

export interface ProbeRsDownloadOptions {
  firmwarePath: string;
  chip?: string;
  probe?: string;           // vid:pid[:serial]
  protocol?: string;        // "swd" | "jtag"
  speed?: number;
  format?: string;          // "elf" | "hex" | "bin"
  baseAddress?: number;
  skipBytes?: number;
  verify?: boolean;
}

export interface ProbeRsListResult {
  success: boolean;
  count?: number;
  probes?: ProbeRsProbe[];
  error?: string;
  detail?: string | null;
}

export interface ProbeRsDownloadResult {
  success: boolean;
  firmware?: string;
  chip?: string;
  message?: string;
  error?: string;
  detail?: string | null;
}

@Injectable({
  providedIn: 'root'
})
export class ProbeRsService {

  constructor(
    private electronService: ElectronService
  ) { }

  private get api() {
    return window['probeRs'];
  }

  async listProbes(): Promise<ProbeRsListResult> {
    if (!this.electronService.isElectron) {
      return { success: false, error: 'Not running in Electron' };
    }
    return await this.api.list();
  }

  /** Match the full selector that upload.js will pass to probe-rs, never the menu label. */
  async isProbeAvailable(vidPid?: string, serial = ''): Promise<boolean> {
    if (!vidPid || !/^[\da-f]{4}:[\da-f]{4}$/i.test(vidPid)
      || (serial && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(serial))) return false;
    const result = await this.listProbes().catch(() => null);
    if (!result?.success || !result.probes) return false;
    const matches = result.probes.filter(probe => probe.vidPid?.toLowerCase() === vidPid.toLowerCase()
      && (!serial || probe.serial === serial));
    // With no serial, --probe addresses every device with this VID:PID.
    return matches.length === 1 && (matches[0].serial || '') === serial;
  }

  async download(options: ProbeRsDownloadOptions): Promise<ProbeRsDownloadResult> {
    if (!this.electronService.isElectron) {
      return { success: false, error: 'Not running in Electron' };
    }
    return await this.api.download(options);
  }
}
