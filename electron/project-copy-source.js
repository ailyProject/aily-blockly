'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createProjectFileAccess, acquireCopySourceLock, projectFileGuard } = require('./project-file-access');
const { inspectProjectCopyBuild } = require('./project-copy-admission');

const fail = (code, message) => Object.assign(new Error(message), { code });

function runCallback(callback, guard) {
  return new Promise((resolve, reject) => {
    let returned = false, pending, settled = false;
    const finish = result => {
      if (result?.ok === true) resolve();
      else if (result?.ok === false && typeof result.error?.message === 'string')
        reject(Object.assign(new Error(result.error.message), {
          code: typeof result.error.code === 'string' ? result.error.code : 'PROJECT_RECOVERY_COPY_FAILED',
          ...(result.error.uncertain === true ? { uncertain: true } : {}) }));
      else reject(fail('PROJECT_RECOVERY_COPY_INVALID', 'Invalid source-copy callback settlement.'));
    };
    const settle = result => {
      if (settled) return;
      settled = true;
      if (returned) finish(result); else pending = result;
    };
    try {
      const value = callback(guard, settle); returned = true;
      if (value !== undefined) {
        if (value && typeof value.catch === 'function') value.catch(() => {});
        reject(fail('PROJECT_RECOVERY_COPY_INVALID', 'Source-copy callbacks must return void and settle explicitly.'));
      } else if (settled) finish(pending);
    } catch (error) { reject(error); }
  });
}

/** Copy-only coordination. No write/replace/release capability crosses to the
 * renderer. A conclusively exited writer marker stays intact and continues to
 * block source publications; only a stable read-only copy may use that scope. */
async function withProjectCopySource(project, assertCurrent, callback) {
  let lock, active = true, callbackStarted = false, callbackCompleted = false, result;
  try {
    const context = projectFileGuard(assertCurrent);
    if (typeof project !== 'string' || !path.isAbsolute(project) || typeof callback !== 'function')
      throw fail('PROJECT_RECOVERY_COPY_INVALID', 'A source copy requires its exact project and callback.');
    context();
    const root = await fs.promises.realpath(project); context();
    const access = createProjectFileAccess(root, project);
    try { lock = await acquireCopySourceLock(access, context); }
    catch (error) {
      if (error.code !== 'PROJECT_FILE_BUSY') throw error;
      throw fail('PROJECT_RECOVERY_SOURCE_BUSY', 'A writer is active or its exit is unconfirmed. No copy was started.');
    }
    const mode = lock.retained ? 'retained-dead-owner' : 'exclusive';
    const guard = () => {
      if (!active) throw fail('PROJECT_RECOVERY_COPY_CLOSED', 'The source-copy read scope has ended.');
      lock.assertOwned();
    };
    const check = () => { context(); guard(); };
    const build = () => {
      const observation = inspectProjectCopyBuild(root);
      if (!observation.ok) throw fail(observation.code, observation.message);
      return observation.build;
    };
    check(); const initialBuild = build(); check();
    callbackStarted = true;
    await runCallback(callback, guard); callbackCompleted = true;
    check(); const finalBuild = build(); check();
    result = { ok: true, source: { mode, build: finalBuild.state === 'ownership-unconfirmed' ? finalBuild : initialBuild } };
  } catch (error) {
    result = { ok: false, error: { code: typeof error?.code === 'string' ? error.code : 'PROJECT_RECOVERY_COPY_FAILED',
      message: error instanceof Error ? error.message : String(error),
      callbackStarted, callbackCompleted, ...(callbackCompleted || error?.uncertain === true ? { uncertain: true } : {}) } };
  } finally {
    active = false;
    if (lock) {
      let warnings;
      try { warnings = lock.release(); } catch (error) { warnings = [error.message || String(error)]; }
      if (warnings.length) result = { ok: false, error: { code: 'PROJECT_RECOVERY_COPY_UNCERTAIN',
        message: warnings.join('; '), callbackStarted, callbackCompleted, uncertain: true } };
    }
  }
  return result;
}

module.exports = { withProjectCopySource };
