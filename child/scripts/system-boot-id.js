'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const EMPTY_UUID = '00000000-0000-0000-0000-000000000000';
let cached;
let retryAfter = Infinity;
const retryDelays = [1000, 3000, 10000];
let failures = 0;

// An opaque kernel boot identity, never Date.now() - uptime: clock corrections,
// sleep and restarting Aily must not look like the end of every compiler process.
// Windows SystemBootEnvironmentInformation (90) starts with a GUID on both ABIs.
const WINDOWS_BOOT_ID = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices;
public static class AilyBootIdentity {
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int c, IntPtr p, int n, out int r);
  public static string Read() {
    IntPtr p = Marshal.AllocHGlobal(32);
    try { int r; if (NtQuerySystemInformation(90, p, 32, out r) != 0 || r < 16) return "";
      return ((Guid)Marshal.PtrToStructure(p, typeof(Guid))).ToString();
    } finally { Marshal.FreeHGlobal(p); }
  }
}'
[AilyBootIdentity]::Read()
`;

function windowsBootProbe() {
    // Both Electron and standalone Node execute this file from child/scripts.
    // Resolve only the adjacent, first-party runtime, never CWD or NODE_PATH.
    if (process.arch === 'x64') {
        const root = path.resolve(__dirname, '../..');
        const app = fs.existsSync(path.join(root, 'app.asar')) ? path.join(root, 'app.asar.unpacked') : root;
        const file = path.join(app, 'electron/native/windows-process/x64/aily-job.node');
        if (fs.existsSync(file)) {
            const binding = require(file);
            if (typeof binding.bootId === 'function') return binding.bootId;
        }
    }
    // Compatibility for older bindings and standalone copies of child/scripts.
    // Do not start PowerShell after a failed or invalid native query.
    return null;
}

function getSystemBootId() {
    if (cached !== undefined && (cached !== null || performance.now() < retryAfter)) return cached;
    cached = null;
    retryAfter = Infinity;
    const started = performance.now();
    let source = 'native', reason = 'INVALID_GUID';
    try {
        const options = { encoding: 'utf8', timeout: 3000, maxBuffer: 16384, windowsHide: true };
        let value;
        if (process.platform === 'linux') value = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8');
        else if (process.platform === 'darwin') value = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], options);
        else if (process.platform === 'win32') {
            const probe = windowsBootProbe();
            if (probe) value = probe();
            else {
                source = 'powershell';
                if (!process.env.SystemRoot) reason = 'SYSTEM_ROOT_MISSING';
                else value = execFileSync(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
                    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_BOOT_ID],
                    { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
            }
        }
        value = typeof value === 'string' ? value.trim() : '';
        if (UUID.test(value) && value !== EMPTY_UUID) cached = `${process.platform}:${value.toLowerCase()}`;
    } catch (error) {
        reason = error.code || (Number.isInteger(error.status) ? `EXIT_${error.status}` : 'PROBE_FAILED');
    }
    if (cached === null && process.platform === 'win32') {
        // Keep this request unverified. A later caller can recover from any
        // failure, including an invalid response or a nonzero PowerShell exit.
        const retryInMs = retryDelays[Math.min(failures++, retryDelays.length - 1)];
        const now = performance.now();
        retryAfter = now + retryInMs;
        console.warn('[BUILD_BOOT_ID_UNAVAILABLE]', { source, reason, durationMs: Math.round(now - started), retryInMs });
    }
    return cached;
}

function isSystemBootId(value) {
    if (typeof value !== 'string' || !/^(darwin|linux|win32):/.test(value)) return false;
    const uuid = value.slice(value.indexOf(':') + 1);
    return UUID.test(uuid) && uuid !== EMPTY_UUID;
}

module.exports = { getSystemBootId, isSystemBootId };
