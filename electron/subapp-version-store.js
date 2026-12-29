// Immutable, per-version subapp installations selected by a small atomic manifest.
// Layout: store/<package-basename>/<version>/source and store/<package-basename>/active.json.
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const semver = require('semver');

// Keep immutable releases shared. Each product may opt into its own preview
// without changing the active.json used by stable hosts and the external CLI.
const BETA_SELECTOR = Symbol('betaSelector');
const BETA_SELECTORS = Object.freeze({ blockly: 'active.blockly-beta.json', coder: 'active.coder-beta.json' });

function betaSelector(entry, product) {
  if (!Object.hasOwn(BETA_SELECTORS, product)) throw new Error('Invalid Beta product');
  return { ...entry, [BETA_SELECTOR]: BETA_SELECTORS[product] };
}

const SCHEMA_VERSION = 2;
const READY_FILE = 'ready.json';
const RETAINED_RELEASES = 3;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const GENERATION_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateSegment(value) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..'
    || /[<>:"/\\|?*\x00-\x1f]/.test(value) || /[. ]$/.test(value)
    || WINDOWS_RESERVED.test(value) || Buffer.byteLength(value, 'utf8') > 255) {
    throw new Error(`Unsafe version-store path component: ${String(value)}`);
  }
  return value;
}

function validateVersion(value) {
  if (typeof value !== 'string' || semver.valid(value) !== value) {
    throw new Error(`Invalid version-store version: ${String(value)}`);
  }
  return validateSegment(value);
}

function validateEntry(entry, requireVersion = true) {
  if (!isObject(entry) || typeof entry.id !== 'string'
    || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(entry.id)) {
    throw new Error('Invalid version-store catalog id');
  }
  validateSegment(entry.id);
  if (typeof entry.package !== 'string' || entry.package.length > 214
    || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(entry.package)) {
    throw new Error('Invalid version-store package name');
  }
  entry.package.split('/').forEach(validateSegment);
  if (requireVersion) validateVersion(entry.version);
}

function storeKeyForPackage(packageName) {
  const parts = String(packageName || '').split('/');
  return validateSegment(parts[parts.length - 1]);
}

function validateDistribution(value) {
  if (value === null || value === undefined) return null;
  if (!isObject(value) || typeof value.tarball !== 'string'
    || !/^https?:\/\//i.test(value.tarball) || typeof value.integrity !== 'string'
    || !/^(?:sha256|sha384|sha512)-[A-Za-z0-9+/]+={0,2}$/.test(value.integrity)) {
    throw new Error('Invalid version-store distribution');
  }
  const url = new URL(value.tarball);
  if (!url.hostname || url.username || url.password) throw new Error('Invalid version-store distribution URL');
  return { tarball: value.tarball, integrity: value.integrity };
}

function validateInstallMode(value) {
  if (!['portable', 'legacy-npm', 'development', 'next'].includes(value)) {
    throw new Error(`Invalid version-store install mode: ${String(value)}`);
  }
  return value;
}

function directory(rootDir, segments, { create = false, optional = false } = {}) {
  let current = path.resolve(rootDir);
  if (create) fs.mkdirSync(current, { recursive: true });
  try {
    if (!fs.statSync(current).isDirectory()) throw new Error('Version-store root is not a directory');
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  }
  for (const segment of segments) {
    current = path.join(current, validateSegment(segment));
    if (create) {
      try { fs.mkdirSync(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (optional && error.code === 'ENOENT') return null;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Unsafe version-store directory: ${current}`);
    }
  }
  return current;
}

function readJson(file, optional = false) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) {
    if (optional && error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Unsafe version-store manifest: ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(temporary, file);
        break;
      } catch (error) {
        if (process.platform !== 'win32' || attempt >= 4
          || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (2 ** attempt));
      }
    }
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    fs.rmSync(temporary, { force: true });
  }
}

function storeRoot(rootDir, entry, options = {}) {
  validateEntry(entry, false);
  return directory(rootDir, ['store', storeKeyForPackage(entry.package)], options);
}

function versionRoot(rootDir, entry, options = {}) {
  validateEntry(entry);
  return directory(rootDir, [
    'store', storeKeyForPackage(entry.package), validateVersion(entry.version),
  ], options);
}

function selectionLockPath(rootDir, entry) {
  validateEntry(entry, false);
  return path.join(rootDir, 'store', '.selection-locks', storeKeyForPackage(entry.package));
}

function validateRelativeSource(value, version) {
  const normalized = `${validateVersion(version)}/source`;
  if (value !== normalized) throw new Error(`Invalid version-store source path: ${String(value)}`);
  return normalized;
}

function validateLocator(value, entry) {
  if (!isObject(value) || value.version === undefined || value.path === undefined) {
    throw new Error(`Invalid version-store locator: ${entry.id}`);
  }
  const version = validateVersion(value.version);
  const locator = { version, path: validateRelativeSource(value.path, version) };
  if (value.integrity !== null && value.integrity !== undefined) {
    if (typeof value.integrity !== 'string'
      || !/^(?:sha256|sha384|sha512)-[A-Za-z0-9+/]+={0,2}$/.test(value.integrity)) {
      throw new Error(`Invalid version-store integrity: ${entry.id}`);
    }
    locator.integrity = value.integrity;
  }
  return locator;
}

function inspectVersion(rootDir, entry, locator, generation = locator.version) {
  const storeKey = storeKeyForPackage(entry.package);
  const versionDirectory = directory(rootDir, ['store', storeKey, generation]);
  const source = directory(rootDir, ['store', storeKey, generation, 'source']);
  const ready = readJson(path.join(versionDirectory, READY_FILE));
  if (!isObject(ready) || ready.schemaVersion !== SCHEMA_VERSION || ready.complete !== true
    || ready.packageName !== entry.package || ready.storeKey !== storeKey
    || ready.version !== locator.version || ready.path !== locator.path
    || typeof ready.installedAt !== 'string' || !Number.isFinite(Date.parse(ready.installedAt))) {
    throw new Error(`Invalid version-store completion receipt: ${entry.id}@${locator.version}`);
  }
  const distribution = validateDistribution(ready.distribution);
  const installMode = validateInstallMode(ready.installMode);
  const integrity = distribution?.integrity || (typeof ready.integrity === 'string' ? ready.integrity : null);
  if ((locator.integrity || null) !== (integrity || null)) {
    throw new Error(`Version-store integrity does not match: ${entry.id}@${locator.version}`);
  }
  const manifest = readJson(path.join(source, 'package.json'));
  if (!isObject(manifest) || manifest.name !== entry.package || manifest.version !== locator.version) {
    throw new Error(`Version-store installed package does not match: ${entry.id}@${locator.version}`);
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    id: entry.id,
    packageName: entry.package,
    storeKey,
    version: locator.version,
    path: locator.path,
    ...(integrity ? { integrity } : {}),
    distribution,
    installedAt: ready.installedAt,
    installMode,
    project: versionDirectory,
    packagePath: source,
    source: installMode === 'development' ? 'development' : 'version-store',
    ...(installMode === 'development' ? { development: true } : {}),
    ...(installMode === 'next' ? { localNext: true } : {}),
  };
}

function isStagingDirectory(name) {
  const match = /^\.staging-(.+)-(.{36})$/.exec(name);
  return Boolean(match && GENERATION_TOKEN.test(match[2]) && semver.valid(match[1]));
}

// The package install lock covers both the shared partial file and the private extraction tree.
async function prepareDownload(candidate, entry, integrity) {
  const parent = path.dirname(candidate.project);
  const key = createHash('sha256').update(JSON.stringify([entry.package, entry.version, integrity])).digest('hex');
  const filename = `.download-${key}.part`;

  for (const item of await fs.promises.readdir(parent, { withFileTypes: true })) {
    const obsolete = item.isFile() && /^\.download-[a-f0-9]{64}\.part$/.test(item.name) && item.name !== filename;
    const interrupted = item.isDirectory() && isStagingDirectory(item.name) && item.name !== candidate.token;

    if (obsolete || interrupted) {
      // A failed preparation can still be disposing its private tree after
      // releasing the install lock. Allow transient handle contention to clear.
      await fs.promises.rm(path.join(parent, item.name), {
        recursive: interrupted, force: true, maxRetries: 3, retryDelay: 100,
      });
    }
  }

  return path.join(parent, filename);
}

function createCandidate(rootDir, entry) {
  validateEntry(entry);
  const parent = storeRoot(rootDir, entry, { create: true });
  const active = readJson(path.join(parent, 'active.json'), true);
  if (active && active.packageName !== entry.package) {
    throw new Error(`Version-store key belongs to another package: ${storeKeyForPackage(entry.package)}`);
  }
  for (const item of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!item.isDirectory() || !semver.valid(item.name)) continue;
    const ready = readJson(path.join(parent, item.name, READY_FILE), true);
    if (ready && ready.packageName !== entry.package) {
      throw new Error(`Version-store key belongs to another package: ${storeKeyForPackage(entry.package)}`);
    }
  }
  const token = `.staging-${entry.version}-${randomUUID()}`;
  const project = path.join(parent, token);
  fs.mkdirSync(project);
  const source = path.join(project, 'source');
  fs.mkdirSync(source);
  return { token, project, source, tarball: path.join(project, 'package.tgz') };
}

function isTransientDirectoryRename(error) {
  return ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);
}

function renameDelayMs(attempt) {
  return Math.min(1000, 50 * (2 ** attempt));
}

function publishBusyError(destination, cause) {
  const error = new Error(`新版本目录暂时无法完成替换，请稍后重试。\n${destination}`);
  error.code = 'SUBAPP_VERSION_PUBLISH_BUSY';
  error.keepsPreviousVersion = true;
  error.cause = cause;
  return error;
}

function markDestinationExists(error, source, destination) {
  if (!error) {
    error = new Error(`EPERM: operation not permitted, rename '${source}' -> '${destination}'`);
    error.code = 'EEXIST';
  }
  error.destinationExists = true;
  return error;
}

// Windows reports EPERM both for a locked tree and for an existing destination.
// Retry only while the destination is still absent; yield so the host UI stays responsive.
async function renameDirectory(source, destination, options = {}) {
  const retries = Number.isInteger(options.renameAttempts) ? options.renameAttempts : 7;
  const sleep = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => new Promise(resolve => setTimeout(resolve, ms));
  const wrapFailure = options.wrapFailure !== false;
  let last;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (fs.existsSync(destination)) throw markDestinationExists(null, source, destination);
    try {
      fs.renameSync(source, destination);
      return;
    } catch (error) {
      last = error;
      if (fs.existsSync(destination)) throw markDestinationExists(error, source, destination);
      if (!isTransientDirectoryRename(error) || attempt >= retries) break;
      await sleep(renameDelayMs(attempt));
    }
  }
  if (!wrapFailure) throw last;
  throw publishBusyError(destination, last);
}

function versionIsReferenced(rootDir, entry) {
  try {
    return referencedVersions(rootDir, entry).has(entry.version);
  } catch {
    // A corrupt selector must not be used as permission to move the live directory.
    return true;
  }
}

function discardStaging(candidate) {
  try { fs.rmSync(candidate.project, { recursive: true, force: true }); } catch { /* The published version is already usable. */ }
}

async function publishCandidate(rootDir, entry, candidate, options = {}) {
  validateEntry(entry);
  const parent = storeRoot(rootDir, entry, { create: true });
  const candidateName = typeof candidate?.token === 'string' ? candidate.token : '';
  const candidatePrefix = `.staging-${entry.version}-`;
  const candidateToken = candidateName.startsWith(candidatePrefix)
    ? candidateName.slice(candidatePrefix.length) : '';
  if (!candidate || typeof candidate.project !== 'string'
    || path.dirname(path.resolve(candidate.project)) !== path.resolve(parent)
    || path.basename(candidate.project) !== candidateName
    || !GENERATION_TOKEN.test(candidateToken)
    || path.resolve(candidate.source) !== path.resolve(candidate.project, 'source')) {
    throw new Error('Version-store candidate path is invalid');
  }
  const manifest = readJson(path.join(candidate.source, 'package.json'));
  if (!isObject(manifest) || manifest.name !== entry.package || manifest.version !== entry.version) {
    throw new Error(`Version-store installed package does not match: ${entry.id}@${entry.version}`);
  }
  const distribution = validateDistribution(options.distribution);
  const integrity = distribution?.integrity || options.integrity || null;
  if (integrity && !/^(?:sha256|sha384|sha512)-[A-Za-z0-9+/]+={0,2}$/.test(integrity)) {
    throw new Error('Invalid version-store integrity');
  }
  const relativePath = `${entry.version}/source`;
  writeJsonAtomic(path.join(candidate.project, READY_FILE), {
    schemaVersion: SCHEMA_VERSION,
    complete: true,
    packageName: entry.package,
    storeKey: storeKeyForPackage(entry.package),
    version: entry.version,
    path: relativePath,
    ...(integrity ? { integrity } : {}),
    distribution,
    installMode: options.installMode === 'development'
      ? 'development'
      : options.installMode === 'legacy-npm'
        ? 'legacy-npm'
        : options.installMode === 'next' ? 'next' : 'portable',
    installedAt: new Date().toISOString(),
  });

  const destination = path.join(parent, entry.version);
  const locator = {
    version: entry.version, path: relativePath, ...(integrity ? { integrity } : {}),
  };
  const inspectPrepared = () => {
    const prepared = inspectVersion(rootDir, entry, locator);
    options.validatePrepared?.(prepared);
    return prepared;
  };
  let replacementBackup;
  let movedNew = false;
  const restoreOptions = { ...options, wrapFailure: false };
  const rollback = async () => {
    if (replacementBackup && fs.existsSync(replacementBackup)) {
      if (fs.existsSync(destination)) {
        await renameDirectory(destination, path.join(parent, `.failed-repair-${randomUUID()}`), restoreOptions);
      }
      await renameDirectory(replacementBackup, destination, restoreOptions);
      replacementBackup = undefined;
    } else if (movedNew && fs.existsSync(destination)) {
      await renameDirectory(destination, path.join(parent, `.failed-repair-${randomUUID()}`), restoreOptions);
    }
    movedNew = false;
  };
  if (options.replacementTransaction) options.replacementTransaction.rollback = rollback;

  // A different version stays where it is. This publish only moves the new
  // generation, and the caller switches active.json after this function returns.
  if (fs.existsSync(destination) && !options.replace) {
    try {
      const existing = inspectPrepared();
      discardStaging(candidate);
      return existing;
    } catch (inspectError) {
      if (versionIsReferenced(rootDir, entry)) throw publishBusyError(destination, inspectError);
      await renameDirectory(destination, path.join(parent, `.failed-${entry.version}-${randomUUID()}`), options);
    }
  } else if (fs.existsSync(destination)) {
    const replaced = path.join(parent, `.replaced-${entry.version}-${randomUUID()}`);
    await renameDirectory(destination, replaced, options);
    replacementBackup = replaced;
    try {
      await renameDirectory(candidate.project, destination, options);
      movedNew = true;
    } catch (error) {
      if (!fs.existsSync(destination) && fs.existsSync(replaced)) {
        try {
          await renameDirectory(replaced, destination, restoreOptions);
          replacementBackup = undefined;
          movedNew = false;
        } catch (restoreError) {
          error.message += `\n先前版本仍保留在 ${replaced}：${restoreError.message}`;
        }
      }
      throw error;
    }
  }

  if (!movedNew && fs.existsSync(candidate.project)) {
    try {
      await renameDirectory(candidate.project, destination, options);
      movedNew = true;
    } catch (error) {
      if (!error.destinationExists || options.replace) throw error;
      const existing = inspectPrepared();
      discardStaging(candidate);
      return existing;
    }
  }

  try {
    const prepared = inspectPrepared();
    if (replacementBackup && !options.retainPrevious) {
      discardStaging({ project: replacementBackup });
      replacementBackup = undefined;
    }
    return replacementBackup ? { ...prepared, replacementBackup } : prepared;
  } catch (error) {
    await rollback();
    throw error;
  }
}

function readPrepared(rootDir, entry) {
  validateEntry(entry);
  const parent = versionRoot(rootDir, entry, { optional: true });
  if (!parent) return null;
  const ready = readJson(path.join(parent, READY_FILE), true);
  if (!ready) return null;
  return inspectVersion(rootDir, entry, {
    version: entry.version,
    path: `${entry.version}/source`,
    ...(ready.integrity ? { integrity: ready.integrity } : {}),
  });
}

function activePath(rootDir, entry, create = false) {
  const parent = storeRoot(rootDir, entry, { create, optional: !create });
  return parent ? path.join(parent, entry[BETA_SELECTOR] || 'active.json') : null;
}

function readActiveManifest(rootDir, entry) {
  const file = activePath(rootDir, entry);
  if (!file) return null;
  return parseActiveManifest(readJson(file, true), entry);
}

// Caller holds selection and preparation admission for this package. A process
// exit between the two replacement renames can otherwise leave no launch path.
function restoreInterruptedReplacement(rootDir, entry, validatePrepared) {
  const active = readActiveManifest(rootDir, entry);
  if (!active || isUninstalling(rootDir, entry)) return false;
  const parent = storeRoot(rootDir, entry);
  const target = path.join(parent, active.selected.version);
  if (fs.lstatSync(target, { throwIfNoEntry: false })) return false;
  const prefix = `.replaced-${active.selected.version}-`;
  const backups = fs.readdirSync(parent, { withFileTypes: true })
    .filter(item => item.isDirectory() && item.name.startsWith(prefix)
      && GENERATION_TOKEN.test(item.name.slice(prefix.length)))
    .map(item => item.name);
  const valid = [];
  for (const name of backups) {
    try {
      const prepared = inspectVersion(rootDir, entry, active.selected, name);
      if (!['portable', 'legacy-npm'].includes(prepared.installMode)) continue;
      validatePrepared(prepared);
      valid.push(prepared.project);
    } catch { /* Only a complete backup matching the persisted selection can be restored. */ }
  }
  if (valid.length !== 1) return false;
  fs.renameSync(valid[0], target);
  return true;
}

function parseActiveManifest(manifest, entry) {
  if (manifest === undefined) return null;
  const storeKey = storeKeyForPackage(entry.package);
  if (!isObject(manifest) || manifest.schemaVersion !== SCHEMA_VERSION
    || manifest.packageName !== entry.package || manifest.storeKey !== storeKey
    || manifest.disabled !== false || !['auto', 'pinned'].includes(manifest.mode)) {
    throw new Error(`Invalid active version-store manifest: ${entry.id}`);
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    packageName: entry.package,
    storeKey,
    disabled: false,
    mode: manifest.mode,
    selected: validateLocator(manifest.selected, entry),
    previous: manifest.previous ? validateLocator(manifest.previous, entry) : null,
  };
}

function referencedVersions(rootDir, entry) {
  const parent = storeRoot(rootDir, entry, { optional: true });
  const protectedVersions = new Set();
  if (!parent) return protectedVersions;
  for (const [filename, missingFlag] of [
    ['active.json'],
    ...Object.values(BETA_SELECTORS).map(name => [name]),
    ['active.json.aily-dev-backup', 'devActiveOriginallyMissing'],
    ['active.json.aily-next-backup', 'nextActiveOriginallyMissing'],
  ]) {
    const record = readJson(path.join(parent, filename), true);
    if (missingFlag && record?.[missingFlag] === true && Object.keys(record).length === 1) continue;
    const manifest = parseActiveManifest(record, entry);
    if (manifest) {
      protectedVersions.add(manifest.selected.version);
      if (manifest.previous) protectedVersions.add(manifest.previous.version);
    }
  }
  return protectedVersions;
}

function listPreparedReleases(rootDir, entry) {
  const parent = storeRoot(rootDir, entry, { optional: true });
  if (!parent) return [];
  const releases = [];
  for (const item of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!item.isDirectory() || semver.valid(item.name) !== item.name) continue;
    try {
      const prepared = readPrepared(rootDir, { ...entry, version: item.name });
      if (prepared && ['portable', 'legacy-npm'].includes(prepared.installMode)) {
        releases.push(prepared);
      }
    } catch {
      // An unverifiable directory does not belong to the release inventory.
    }
  }
  return releases.sort((a, b) => semver.rcompare(a.version, b.version));
}

function collectObsoleteVersions(rootDir, entry) {
  const protectedVersions = referencedVersions(rootDir, entry);
  return listPreparedReleases(rootDir, entry)
    .slice(RETAINED_RELEASES)
    .filter(item => !protectedVersions.has(item.version))
    .map(item => ({ version: item.version, directory: item.project }));
}

function readSelection(rootDir, entry, validatePrepared = () => {}) {
  validateEntry(entry, false);
  const manifest = readActiveManifest(rootDir, entry);
  if (!manifest) return null;
  let selected;
  try {
    selected = inspectVersion(rootDir, entry, manifest.selected);
    validatePrepared(selected);
  } catch (error) {
    if (!manifest.previous) throw error;
    const previous = inspectVersion(rootDir, entry, manifest.previous);
    validatePrepared(previous);
    return {
      ...previous,
      selectionMode: manifest.mode,
      fallback: true,
      selectionError: error.message,
    };
  }
  if (manifest.mode === 'auto' && manifest.previous) {
    try {
      const previous = inspectVersion(rootDir, entry, manifest.previous);
      validatePrepared(previous);
      if (semver.gt(previous.version, selected.version)) {
        return { ...previous, selectionMode: manifest.mode, fallback: true };
      }
    } catch {
      // A valid selected version must not be hidden by damaged historical metadata.
    }
  }
  return { ...selected, selectionMode: manifest.mode };
}

function activate(rootDir, entry, prepared, options = {}) {
  validateEntry(entry, false);
  const selected = inspectVersion(rootDir, entry, validateLocator(prepared, entry));
  let previous = null;
  try {
    // Older hosts compare both locators and would reactivate a higher Beta.
    const active = options.resetHistory ? null : readActiveManifest(rootDir, entry);
    if (active) {
      if (active.selected.version === selected.version && active.selected.path === selected.path
        && (active.selected.integrity || null) === (selected.integrity || null)
        && active.mode === (options.mode === 'pinned' ? 'pinned' : 'auto')) {
        clearManualUninstall(rootDir, entry);
        return selected;
      }
      // Stable hosts share this selector but cannot launch a Beta predecessor.
      const keepStable = semver.prerelease(selected.version)?.[0] === 'beta'
        && semver.prerelease(active.selected.version)?.[0] === 'beta'
        && active.previous && !semver.prerelease(active.previous.version);
      previous = keepStable ? active.previous : active.selected;
    }
  } catch {
    // A verified version repairs an invalid selector without retaining the corrupt locator.
  }
  const locator = {
    version: selected.version,
    path: selected.path,
    ...(selected.integrity ? { integrity: selected.integrity } : {}),
  };
  writeJsonAtomic(activePath(rootDir, entry, true), {
    schemaVersion: SCHEMA_VERSION,
    packageName: entry.package,
    storeKey: storeKeyForPackage(entry.package),
    disabled: false,
    mode: options.mode === 'pinned' ? 'pinned' : 'auto',
    selected: locator,
    previous,
    activatedAt: new Date().toISOString(),
  });
  clearManualUninstall(rootDir, entry);
  return selected;
}

// Keep the user's removal decision outside the package directory being deleted.
// Catalog identity survives both version changes and package-name migrations.
function manualUninstallPath(rootDir, entry, create = false) {
  validateEntry(entry, false);
  const parent = directory(rootDir, ['store', '.uninstalled'], { create, optional: !create });
  return parent ? path.join(parent, `${entry.id}.json`) : null;
}

function markManuallyUninstalled(rootDir, entry) {
  writeJsonAtomic(manualUninstallPath(rootDir, entry, true), {
    schemaVersion: 1,
    id: entry.id,
    uninstalledAt: new Date().toISOString(),
  });
}

function isManuallyUninstalled(rootDir, entry) {
  const file = manualUninstallPath(rootDir, entry);
  const value = file && readJson(file, true);
  return !!value && value.schemaVersion === 1 && value.id === entry.id;
}

function clearManualUninstall(rootDir, entry) {
  const file = manualUninstallPath(rootDir, entry);
  if (file) fs.rmSync(file, { force: true });
}

function uninstallMarkerPath(rootDir, entry, create = false) {
  validateEntry(entry, false);
  const parent = directory(rootDir, ['store', '.uninstalling'], { create, optional: !create });
  return parent ? path.join(parent, `${storeKeyForPackage(entry.package)}.json`) : null;
}

function beginUninstall(rootDir, entry) {
  writeJsonAtomic(uninstallMarkerPath(rootDir, entry, true), {
    schemaVersion: 1,
    packageName: entry.package,
    storeKey: storeKeyForPackage(entry.package),
    startedAt: new Date().toISOString(),
  });
}

function isUninstalling(rootDir, entry) {
  const file = uninstallMarkerPath(rootDir, entry);
  if (!file) return false;
  const value = readJson(file, true);
  if (!value) return false;
  return value.schemaVersion === 1 && value.packageName === entry.package
    && value.storeKey === storeKeyForPackage(entry.package);
}

function removeAllVersions(rootDir, entry) {
  validateEntry(entry, false);
  const target = path.join(path.resolve(rootDir), 'store', storeKeyForPackage(entry.package));
  fs.rmSync(target, { recursive: true, force: true });
}

function finishUninstall(rootDir, entry) {
  const file = uninstallMarkerPath(rootDir, entry);
  if (file) fs.rmSync(file, { force: true });
}

module.exports = {
  SCHEMA_VERSION,
  activePath,
  betaSelector,
  activate,
  beginUninstall,
  collectObsoleteVersions,
  createCandidate,
  prepareDownload,
  isStagingDirectory,
  finishUninstall,
  isManuallyUninstalled,
  isUninstalling,
  listPreparedReleases,
  markManuallyUninstalled,
  publishCandidate,
  readActiveManifest,
  readPrepared,
  readSelection,
  referencedVersions,
  removeAllVersions,
  restoreInterruptedReplacement,
  selectionLockPath,
  storeKeyForPackage,
  storeRoot,
  versionRoot,
};
