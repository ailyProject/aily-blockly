'use strict';
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

async function pruneDiscoveryFiles(directory, { native, isAlive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
} } = {}) {
  let files;try { files = await fs.promises.readdir(directory); } catch (_) { return; }
  for (const file of files) {
    if (!/^\d+\.json$/.test(file)) continue;
    try {
      const filename = path.join(directory, file), descriptor = JSON.parse(await fs.promises.readFile(filename, 'utf8'));
      if (!Number.isSafeInteger(descriptor.pid) || descriptor.pid <= 0 || file !== `${descriptor.pid}.json`) continue;
      let alive = isAlive(descriptor.pid);
      if (alive && native && /^\d+$/.test(descriptor.processCreated || '')) {
        // A reused PID is not the host that published this descriptor. An
        // inaccessible process is kept; a slow /ping never authorizes deletion.
        try { alive = native.binding.identity(descriptor.pid) === descriptor.processCreated; } catch (_) { continue; }
      }
      if (alive) continue;
      const field = descriptor.instanceId ? 'instanceId' : 'token', value = descriptor[field];
      if (!/^[a-f0-9-]{16,128}$/.test(value || '')) continue;
      if (native) native.binding.removeDescriptor(filename, field, value);
      // Windows uses an exclusive native file handle for identity-safe removal.
      // On other platforms this change leaves the existing lifecycle intact.
    } catch (_) { /* Transient writes and other owners' files remain untouched. */ }
  }
}

function spawnDiscoveryHelper() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:ELECTRON_RUN_AS_NODE|ELECTRON_NO_ASAR|NODE_OPTIONS|NODE_PATH|AILY_CHILD_PATH)$/i.test(key)) delete env[key];
  }
  env.ELECTRON_RUN_AS_NODE = '1';
  const entry = path.join(__dirname, 'cli-discovery-helper.js');
  // RunAsNode can require the bundled entry directly from app.asar. An OS
  // process keeps native exceptions out of Electron even during cold launch.
  return childProcess.spawn(process.execPath, ['-e', 'require(process.argv[1])', entry],
    { env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
}

function startDiscoveryFileMaintenance(filename, instanceId, logger, {
  platform = process.platform, startupTimeoutMs = 3500, pruneTimeoutMs = 5000,
} = {}) {
  if (platform !== 'win32') return { ready: Promise.resolve({}), prune() {}, close() {} };

  const { promise: ready, resolve: resolveIdentity } = Promise.withResolvers();
  let helper, timer;
  let phase = 'starting';

  function close() {
    if (phase === 'closed') return;
    phase = 'closed';
    clearTimeout(timer);
    resolveIdentity({});
    helper?.kill();
  }

  function fail(reason) {
    if (phase === 'closed') return;
    logger.warn('[cli-bridge] discovery helper:', reason);
    close();
  }

  function send(message) {
    try {
      helper.send(message, error => { if (error) fail('IPC send failed'); });
    } catch {
      fail('IPC send failed');
    }
  }

  function prune() {
    if (phase !== 'ready') return;
    phase = 'pruning';
    timer = setTimeout(() => fail('stale descriptor cleanup timed out'), pruneTimeoutMs);
    send({ type: 'prune' });
  }

  try {
    helper = spawnDiscoveryHelper();
  } catch {
    fail('could not start');
    return { ready, prune, close };
  }

  helper.on('error', error => fail(`process error (${error.code || 'unknown'})`));
  // IPC can disconnect before exit. The deadlines still bound missing replies,
  // and the exit event preserves the native failure code for diagnosis.
  helper.once('exit', (code, signal) => {
    const hex = Number.isInteger(code) ? ` [0x${(code >>> 0).toString(16).toUpperCase().padStart(8, '0')}]` : '';
    fail(`exited (${signal || code})${hex}`);
  });
  helper.on('message', message => {
    if (phase === 'starting' && message?.type === 'ready' && typeof message.processCreated === 'string'
        && /^[1-9]\d{0,19}$/.test(message.processCreated)) {
      clearTimeout(timer);
      phase = 'ready';
      resolveIdentity({ processCreated: message.processCreated });
    } else if (phase === 'pruning' && message?.type === 'pruned') {
      clearTimeout(timer);
      phase = 'closed';
    } else {
      fail('invalid or unsuccessful response');
    }
  });
  helper.unref();
  timer = setTimeout(() => fail('observer startup timed out'), startupTimeoutMs);
  send({ type: 'watch', filename, instanceId, pid: process.pid });
  return { ready, prune, close };
}

module.exports = { pruneDiscoveryFiles, startDiscoveryFileMaintenance };
