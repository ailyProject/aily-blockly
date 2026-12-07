'use strict';

const { execFile } = require('node:child_process');
const { stat } = require('node:fs/promises');
const path = require('node:path');

const MAC_PORT = /^\/dev\/(cu|tty)\.[^/\u0000-\u001f\u007f]{1,120}$/u;
const WINDOWS_PORT = /^(?:\\\\\.\\)?(COM[1-9][0-9]{0,4})$/i;
const WINDOWS_INSPECT_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class AilySerialOwner {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint QueryDosDevice(string name, [Out] char[] target, uint capacity);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFile(string path, uint access, uint sharing, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern uint GetFileType(IntPtr handle);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll")] static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr duplicate,
    uint access, bool inherit, uint options);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint length);
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int kind, IntPtr buffer, int size, out int required);
  [DllImport("ntdll.dll")] static extern int NtQueryObject(IntPtr handle, int kind, IntPtr buffer, int size, out int required);

  const int ExtendedHandleInformation = 64;
  const int ObjectNameInformation = 1;
  const int LengthMismatch = unchecked((int)0xc0000004);
  const uint ProcessDuplicateAndQuery = 0x1040;
  const uint DuplicateSameAccess = 2;
  static readonly int PointerSize = IntPtr.Size;
  static readonly int HeaderSize = 2 * PointerSize;
  static readonly int RowSize = 3 * PointerSize + 16;

  static string PortTarget(string port, out int error) {
    var target = new char[4096];
    if (QueryDosDevice(port, target, (uint)target.Length) == 0) {
      error = Marshal.GetLastWin32Error();
      return null;
    }
    error = 0;
    int end = Array.IndexOf(target, '\0');
    return end > 0 ? new string(target, 0, end) : null;
  }

  public static string Inspect(string port) {
    int error;
    string device = PortTarget(port, out error);
    if (device == null) return error == 2 || error == 3 ? "port-not-found" : "query-failed";

    // Learn the opaque File type index from our own NUL handle. Never open the
    // serial device or ask the user for elevated privileges.
    IntPtr marker = CreateFile("NUL", 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (marker.ToInt64() == -1) return "query-failed";
    IntPtr table = IntPtr.Zero;
    IntPtr nameBuffer = IntPtr.Zero;
    var processes = new Dictionary<int, IntPtr>();
    try {
      int size = 2 * 1024 * 1024;
      int count;
      while (true) {
        table = Marshal.AllocHGlobal(size);
        int needed;
        int status = NtQuerySystemInformation(ExtendedHandleInformation, table, size, out needed);
        if (status == 0) {
          long found = Marshal.ReadIntPtr(table).ToInt64();
          if (found < 0 || found > (size - HeaderSize) / RowSize) return "query-failed";
          count = (int)found;
          break;
        }
        Marshal.FreeHGlobal(table);
        table = IntPtr.Zero;
        if (status != LengthMismatch || needed > 32 * 1024 * 1024 || size == 32 * 1024 * 1024) return "query-failed";
        size = Math.Min(32 * 1024 * 1024, Math.Max(size * 2, needed + 65536));
      }
      int self = Process.GetCurrentProcess().Id;
      short fileTypeIndex = -1;
      for (int i = 0; i < count; i++) {
        int offset = HeaderSize + i * RowSize;
        if (Marshal.ReadIntPtr(table, offset + PointerSize).ToInt64() == self &&
            Marshal.ReadIntPtr(table, offset + 2 * PointerSize) == marker) {
          fileTypeIndex = Marshal.ReadInt16(table, offset + 3 * PointerSize + 6);
          break;
        }
      }
      if (fileTypeIndex == -1) return "query-failed";

      nameBuffer = Marshal.AllocHGlobal(4096);
      var clock = Stopwatch.StartNew();
      for (int i = 0; i < count; i++) {
        if (clock.ElapsedMilliseconds >= 3000) return "inspection-limit";
        int offset = HeaderSize + i * RowSize;
        if (Marshal.ReadInt16(table, offset + 3 * PointerSize + 6) != fileTypeIndex) continue;
        long pidValue = Marshal.ReadIntPtr(table, offset + PointerSize).ToInt64();
        if (pidValue <= 0 || pidValue > int.MaxValue || pidValue == self) continue;
        int pid = (int)pidValue;
        IntPtr process;
        if (!processes.TryGetValue(pid, out process)) {
          process = OpenProcess(ProcessDuplicateAndQuery, false, pid);
          processes.Add(pid, process);
        }
        if (process == IntPtr.Zero) continue;

        IntPtr handle;
        if (!DuplicateHandle(process, Marshal.ReadIntPtr(table, offset + 2 * PointerSize), GetCurrentProcess(), out handle,
          0, false, DuplicateSameAccess)) continue;
        try {
          // Skip disk files and pipes. Query only the kernel name of a possible
          // device, and require an exact match to the current COM mapping.
          uint fileType = GetFileType(handle);
          if (fileType != 2 && fileType != 0) continue;
          int required;
          if (NtQueryObject(handle, ObjectNameInformation, nameBuffer, 4096, out required) != 0) continue;
          int length = (ushort)Marshal.ReadInt16(nameBuffer);
          IntPtr text = Marshal.ReadIntPtr(nameBuffer, PointerSize);
          int characterCount = length / 2;
          long relative = text.ToInt64() - nameBuffer.ToInt64();
          if (characterCount != device.Length || relative < 0 || relative + length > 4096) continue;
          if (!String.Equals(Marshal.PtrToStringUni(text, characterCount), device, StringComparison.OrdinalIgnoreCase)) continue;
          uint exitCode;
          if (!GetExitCodeProcess(process, out exitCode) || exitCode != 259) continue;
          uint capacity = 4096;
          var image = new StringBuilder((int)capacity);
          if (!QueryFullProcessImageName(process, 0, image, ref capacity)) continue;
          if (!String.Equals(PortTarget(port, out error), device, StringComparison.OrdinalIgnoreCase)) return "owner-not-visible";
          return "occupied\t" + pid + "\t" + Path.GetFileName(image.ToString());
        } finally { CloseHandle(handle); }
      }
      return "owner-not-visible";
    } finally {
      foreach (IntPtr process in processes.Values) if (process != IntPtr.Zero) CloseHandle(process);
      if (nameBuffer != IntPtr.Zero) Marshal.FreeHGlobal(nameBuffer);
      if (table != IntPtr.Zero) Marshal.FreeHGlobal(table);
      CloseHandle(marker);
    }
  }
}
'@
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[AilySerialOwner]::Inspect($env:AILY_SERIAL_OWNER_PORT)
`;
const WINDOWS_ENCODED_COMMAND = Buffer.from(WINDOWS_INSPECT_SCRIPT, 'utf16le').toString('base64');

function ownerRecord(pidText, name, source) {
  if (!/^[1-9]\d{0,9}$/.test(pidText)) return null;
  const pid = Number(pidText);
  const basename = String(name || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/[/\\]/).at(-1);
  const safeName = basename.replace(/[^\p{L}\p{N} ._()+-]/gu, '').trim().slice(0, 80);
  if (pid > 0x7fffffff) return null;
  return { pid, name: safeName, source };
}

function runProbe(run, file, args, options) {
  return new Promise(resolve => {
    run(file, args, { encoding: 'utf8', maxBuffer: 64 * 1024, windowsHide: true, ...options }, (error, stdout) => {
      resolve({ error, stdout: String(stdout || '') });
    });
  });
}

function macOwner(stdout, candidates) {
  let pid;
  let name;
  let descriptor;
  for (const field of stdout.split('\0')) {
    const line = field.replace(/^\n+/, '');
    const kind = line[0];
    const value = line.slice(1);
    if (kind === 'p') {
      pid = value;
      name = undefined;
      descriptor = undefined;
    } else if (kind === 'c') {
      name = value;
    } else if (kind === 'f') {
      descriptor = value;
    } else if (kind === 'n' && candidates.includes(value) && /^\d+[a-z]*$/i.test(descriptor || '')) {
      const owner = ownerRecord(pid, name, 'lsof');
      if (owner) return owner;
    }
  }
  return null;
}

async function inspectMac(port, { run, readStat, signal }) {
  const counterpart = port.replace(/^\/dev\/(cu|tty)/, (_, kind) => `/dev/${kind === 'cu' ? 'tty' : 'cu'}`);
  const paths = await Promise.allSettled([port, counterpart].map(candidate => readStat(candidate)));
  const candidates = [port, counterpart].filter((_, index) => paths[index].value?.isCharacterDevice());
  if (!candidates.length) {
    const absent = paths.every(result => result.reason?.code === 'ENOENT');
    return { port, status: 'unconfirmed', reason: absent ? 'port-not-found' : 'query-failed' };
  }
  const { error, stdout } = await runProbe(run, '/usr/sbin/lsof', ['-nP', '-F0pcfn', '--', ...candidates], {
    timeout: 2500, signal,
  });
  const owner = macOwner(stdout, candidates);
  if (owner && (!error || error.code === 1)) return { port, status: 'occupied', owner };
  // lsof may miss handles owned by another account. Exit code 1 alone proves neither absence nor availability.
  return { port, status: 'unconfirmed', reason: !error || error.code === 1 ? 'owner-not-visible' : 'query-failed' };
}

async function inspectWindows(port, { run, systemRoot, signal }) {
  if (!systemRoot) return { port, status: 'unconfirmed', reason: 'unsupported' };
  const executable = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { error, stdout } = await runProbe(run, executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', WINDOWS_ENCODED_COMMAND], {
    timeout: 7000, signal, env: { ...process.env, AILY_SERIAL_OWNER_PORT: port },
  });
  if (error) return { port, status: 'unconfirmed', reason: 'query-failed' };
  const [tag, pid, name] = stdout.trim().split('\t');
  const owner = tag === 'occupied' ? ownerRecord(pid, name, 'windows-native') : null;
  if (owner) return { port, status: 'occupied', owner };
  const reason = ['port-not-found', 'owner-not-visible', 'inspection-limit'].includes(tag) ? tag : 'query-failed';
  return { port, status: 'unconfirmed', reason };
}

async function inspectSerialPortOwner(value, { platform = process.platform, run = execFile, readStat = stat,
  systemRoot = process.env.SystemRoot, signal } = {}) {
  const input = typeof value === 'string' && value.length <= 128 ? value.trim() : '';
  if (!input) return { port: '', status: 'unconfirmed', reason: 'invalid-port' };
  try {
    if (platform === 'darwin' && MAC_PORT.test(input)) return await inspectMac(input, { run, readStat, signal });
    if (platform === 'win32') {
      const match = WINDOWS_PORT.exec(input);
      if (match) return await inspectWindows(match[1].toUpperCase(), { run, systemRoot, signal });
    }
  } catch {
    return { port: input, status: 'unconfirmed', reason: 'query-failed' };
  }
  const reason = platform === 'darwin' || platform === 'win32' ? 'invalid-port' : 'unsupported';
  return { port: '', status: 'unconfirmed', reason };
}

module.exports = { inspectSerialPortOwner };
