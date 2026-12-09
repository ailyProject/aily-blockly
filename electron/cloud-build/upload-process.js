'use strict';

const { spawn, getOwnedProcessInfo } = require('../owned-process');
const { captureRegisteredProcessIdentity, killRegisteredProcessTree } = require('../process-tree');

/** Drain the original process tree before giving the serial resource back. */
function settleUploadProcess(child, signal) {
  const owned = !!getOwnedProcessInfo(child);
  const identity = process.platform === 'win32' && !owned ? captureRegisteredProcessIdentity(child) : undefined;
  let stopping;
  const stop = () => {
    stopping ??= (async () => {
      if (!child.pid) return;
      if (process.platform === 'win32') {
        if (!await killRegisteredProcessTree(child.pid, 'cloud-upload', { registered: child, identity })) {
          throw Object.assign(new Error('Uploader process tree could not be stopped.'),
            { code: 'UPLOAD_STOP_FAILED', cleanupConfirmed: false });
        }
        return;
      }
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    })();
    stopping.catch(() => {});
  };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();

  return new Promise((resolve, reject) => {
    let spawnError;
    child.once('error', error => { spawnError = error; });
    child.once('close', async (code, exitSignal) => {
      signal.removeEventListener('abort', stop);
      try {
        if (owned) stop();
        await stopping;
        if (spawnError) throw spawnError;
        resolve({ code, exitSignal });
      } catch (error) {
        reject(error);
      }
    });
  });
}

module.exports = { spawnUploadProcess: spawn, settleUploadProcess };
