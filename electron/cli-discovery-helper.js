'use strict';
const path = require('node:path');
const { spawn } = require('node:child_process');
const { runtime } = require('./owned-process');
const { pruneDiscoveryFiles } = require('./cli-discovery-lifecycle');

function disconnect() {
  if (process.connected) process.disconnect();
}

function send(message, callback = () => {}) {
  if (!process.connected) return;
  process.send(message, error => error ? disconnect() : callback());
}

async function startObserver(request) {
  const { type, pid, filename, instanceId } = request;
  if (type !== 'watch' || pid !== process.ppid || !path.isAbsolute(filename)
      || path.basename(filename) !== `${pid}.json` || !/^[0-9a-f-]{36}$/.test(instanceId)) {
    throw new Error('Invalid observer request');
  }

  const native = runtime();
  if (!native) throw new Error('Native runtime unavailable');
  const processCreated = native.binding.identity(pid);
  if (!/^[1-9]\d{0,19}$/.test(processCreated)) throw new Error('Host process identity unavailable');

  // The launcher waits on the original process handle and outlives the helper.
  const observer = spawn(native.launcher, ['--watch', String(pid), processCreated, filename, instanceId],
    { detached: true, windowsHide: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    observer.once('spawn', resolve);
    observer.once('error', reject);
  });
  observer.unref();

  // Current publication is independent of cleanup. Old tokens stay in this
  // process, where the native API checks the identity on the same file handle.
  process.once('message', async message => {
    if (message?.type !== 'prune') {
      send({ type: 'unavailable' }, disconnect);
      return;
    }
    try {
      await pruneDiscoveryFiles(path.dirname(filename), { native });
      send({ type: 'pruned' }, disconnect);
    } catch {
      send({ type: 'unavailable' }, disconnect);
    }
  });
  send({ type: 'ready', processCreated });
}

process.once('message', request => {
  void startObserver(request).catch(() => send({ type: 'unavailable' }, disconnect));
});
