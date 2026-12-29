const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { childScriptPath } = require('./child-script-path');
const { isDeepStrictEqual } = require('node:util');

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cloneJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map(cloneJsonValue);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, cloneJsonValue(entry)]),
    );
  }
  return value;
}

function mergeRecordChanges(base, next, latest) {
  const result = {};
  const keys = new Set([
    ...Object.keys(base),
    ...Object.keys(next),
    ...Object.keys(latest),
  ]);

  for (const key of keys) {
    const baseHasKey = Object.prototype.hasOwnProperty.call(base, key);
    const nextHasKey = Object.prototype.hasOwnProperty.call(next, key);
    const latestHasKey = Object.prototype.hasOwnProperty.call(latest, key);

    if (!nextHasKey) {
      if (!baseHasKey && latestHasKey) {
        result[key] = cloneJsonValue(latest[key]);
      }
      continue;
    }

    if (!baseHasKey) {
      result[key] = cloneJsonValue(next[key]);
      continue;
    }

    const baseValue = base[key];
    const nextValue = next[key];
    if (isDeepStrictEqual(baseValue, nextValue)) {
      if (latestHasKey) {
        result[key] = cloneJsonValue(latest[key]);
      }
      continue;
    }

    if (isRecord(baseValue) && isRecord(nextValue)) {
      result[key] = mergeRecordChanges(
        baseValue,
        nextValue,
        latestHasKey && isRecord(latest[key]) ? latest[key] : {},
      );
      continue;
    }

    result[key] = cloneJsonValue(nextValue);
  }

  return result;
}

/**
 * Apply only the fields changed by one renderer to the latest on-disk config.
 * Unchanged fields keep the latest value, preventing a stale BrowserWindow
 * snapshot from reverting settings saved by another window.
 */
function mergeConfigChanges(base, next, latest) {
  if (!isRecord(base) || !isRecord(next) || !isRecord(latest)) {
    throw new TypeError('Config snapshots must be JSON objects');
  }
  return mergeRecordChanges(base, next, latest);
}


// Both desktop products and the tool refresh callbacks write this same file.
// Hold the cross-process lock only for the synchronous read/modify/rename.
function updateConfigFile(filename, change) {
  const { tryAcquireFileLock } = require(childScriptPath('native-file-lock.js'));
  const guard = filename + '.guard';
  const deadline = performance.now() + 500;
  let lock;
  while (!(lock = tryAcquireFileLock(guard))) {
    if (performance.now() >= deadline) throw new Error('Application settings are busy');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  try {
    const current = fs.existsSync(filename)
      ? JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, '')) : null;
    const next = change(current);
    if (next === current) return current;
    const staging = filename + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(staging, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600 });
      fs.renameSync(staging, filename);
    } finally {
      fs.rmSync(staging, { force: true });
    }
    return next;
  } finally {
    lock.close();
  }
}

const betaMarkers = { blockly: 'lastBlocklyBeta', coder: 'lastCoderBeta' };

function loadProductConfig(filename, defaults, product, betaHost) {
  return updateConfigFile(filename, current => {
    const config = current ?? structuredClone(defaults);
    const marker = betaMarkers[product];
    // Development launches must not consume a packaged rollback.
    if (betaHost == null || betaHost === (config[marker] === true)) return config;
    if (betaHost) return { ...config, [marker]: true };
    const next = { ...config, [product]: { ...config[product], betaUpdates: false } };
    delete next[marker];
    return next;
  });
}

function saveProductConfig(filename, product, base, next) {
  return updateConfigFile(filename, current => {
    const latest = current ?? {};
    const merged = mergeConfigChanges(base, next, latest);
    // A renderer can only change its own switch. Host markers belong to startup.
    for (const [id, marker] of Object.entries(betaMarkers)) {
      if (Object.hasOwn(latest, marker)) merged[marker] = latest[marker];
      else delete merged[marker];
      if (id === product) continue;
      if (typeof latest[id]?.betaUpdates === 'boolean') {
        merged[id] = { ...merged[id], betaUpdates: latest[id].betaUpdates };
      } else if (isRecord(merged[id])) {
        delete merged[id].betaUpdates;
      }
    }
    return merged;
  });
}

module.exports = { mergeConfigChanges, updateConfigFile, loadProductConfig, saveProductConfig };
