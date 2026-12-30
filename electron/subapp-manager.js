// 远端子应用目录与用户级 npm 安装管理。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { execFile } = require('child_process');
const { spawn } = require('./owned-process');
const semver = require('semver');

const {
  SubappReleaseTrustError,
  normalizeSubappReleaseTrustPolicies,
  requiresTrustedSubappDistribution,
  validateSubappDistribution,
  verifyDownloadedSubappDistribution,
} = require('./subapp-release-trust');

const { killRegisteredProcessTree } = require('./process-tree');
const versions = require('./subapp-version-store');
const { acquireInstallLock: acquireUpdateLock } = require('./subapp-install-lock');
const { subappLaunches } = require('./subapp-launch-reservations');
const { extractNpmTarballInBackground } = require('./subapp-package-worker-client');
const { isRetiredUninstallName, retiredUninstallPrefix, runSubappVersionCleanup } = require('./subapp-version-cleanup');
const { resolveAilyNpmPrefix } = require('./appdata-path');
const subappBinRouter = require('./subapp-bin-router');
const { downloadFileWithProgress, fault, duration } = require('./subapp-download');

const { CHAT_ID, CHAT_PACKAGE, chatCompatibilityError, supportsChatStartup,
  verifyBlocklyChatArtifact, verifyBlocklyChatRuntime } = require('./blockly-chat-compatibility');

const { validateDistribution, validatePlatformDistributions, selectSubappPlatformEntry,
  selectSubappPlatformIndex, assertPackagePlatform } = require('./subapp-platform-distribution');

// Host permissions must never come from JSON supplied by a catalog.
const BETA_HOST = Symbol('betaHost');
const BETA_PRODUCT = Symbol('betaProduct');
const STABLE_INSTALL = Symbol('stableInstall');
const INDEX_CACHE_FILE = 'subapp-index.json';
const INDEX_CACHE_META_FILE = 'subapp-index.meta.json';
const UPDATE_STATE_FILE = 'state.json';
const UPDATE_PACKAGE_FILE = 'package.tgz';
const UPDATE_SCHEMA_VERSION = 1;
const VERSION_CLEANUP_DELAY_MS = 5_000;
const VERSION_CLEANUP_RETRY_MS = 60_000;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;

const TOOL_ID_ALIASES = Object.freeze({
  'ffs-manager': 'ffs-manager-child',
  'aily-simulator': 'simulator',
});

const STARTUP_TIMEOUTS = Object.freeze({
  'aily-chat': 30000,
  'ffs-manager-child': 10000,
});

const BUNDLED_CODER_ID = 'aily-coder-editor';
const BUNDLED_CODER_PACKAGE = '@aily-project/subapp-aily-coder-editor';
const mutationQueues = new Map();
const SUBAPP_HEALTH_OUTPUT_LIMIT = 64 * 1024;
const SUBAPP_HEALTH_STARTUP_TIMEOUT_MS = 30000;
const SUBAPP_HEALTH_SHUTDOWN_TIMEOUT_MS = 15000;
const MAX_SUBAPP_STARTUP_TIMEOUT_MS = 5 * 60 * 1000;
const preparationControllers = new Map();
const pendingUninstalls = new Map();
const operationKey = (rootDir, id) => `${path.resolve(rootDir)}\0${id}`;

async function bounded(operation, milliseconds, code, message) {
  let timer;

  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(fault(code, message)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

function buildSubappIndexUrl(resourceUrl) {
  const normalizedResourceUrl = String(resourceUrl || '').trim().replace(/\/+$/, '');

  return normalizedResourceUrl ? `${normalizedResourceUrl}/subapp-index.json` : '';
}

function readDefaultIndexUrl() {
  try {
    const config = require('./config/config.json');
    const defaultRegion = config?.region || 'cn';

    return buildSubappIndexUrl(config?.regions?.[defaultRegion]?.resource);
  } catch (error) {
    console.warn('[subapp-manager] failed to read the default resource config:', error.message || error);

    return '';
  }
}

const DEFAULT_INDEX_URL = readDefaultIndexUrl();

function resolveAppDataPath(env = process.env, platform = process.platform, home = os.homedir()) {
  const platformPath = platform === 'win32' ? path.win32 : path.posix;

  if (env.AILY_APPDATA_PATH) return platformPath.resolve(env.AILY_APPDATA_PATH);
  if (platform === 'win32') return platformPath.join(home, 'AppData', 'Local', 'aily-project');
  if (platform === 'darwin') return platformPath.join(home, 'Library', 'aily-project');

  return platformPath.join(home, '.config', 'aily-project');
}

function resolveSubappRoot(options = {}) {
  const platform = options.platform || process.platform;
  const platformPath = platform === 'win32' ? path.win32 : path.posix;

  if (options.rootDir) return path.resolve(options.rootDir);

  const env = options.env || process.env;

  // Main and its child runtimes must discover the same trusted installation.
  // An explicit process configuration also lets isolated candidates reuse the
  // installed SDK prefix without replacing another active Subapp generation.
  if (env.AILY_SUBAPP_INSTALL_ROOT) return platformPath.resolve(env.AILY_SUBAPP_INSTALL_ROOT);

  return platformPath.join(resolveAilyNpmPrefix({
    env,
    platform,
    appDataPath: resolveAppDataPath(options.env, platform, options.home),
  }), 'app');
}

function resolveSubappUpdateRoot(options = {}) {
  const platform = options.platform || process.platform;
  const platformPath = platform === 'win32' ? path.win32 : path.posix;

  if (options.updateRootDir) return path.resolve(options.updateRootDir);

  return platformPath.join(
    resolveAppDataPath(options.env, options.platform, options.home),
    'temp',
    'subapp-updates',
  );
}

function updateVersionDirectory(updateRootDir, id, version) {
  return path.join(updateRootDir, validateId(id), validateVersion(version));
}

function updateStatePath(updateRootDir, id, version) {
  return path.join(updateVersionDirectory(updateRootDir, id, version), UPDATE_STATE_FILE);
}

function updatePackagePath(updateRootDir, id, version) {
  return path.join(updateVersionDirectory(updateRootDir, id, version), UPDATE_PACKAGE_FILE);
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireText(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a non-empty string`);
  }

  return value.trim();
}

function normalizeLocale(value) {
  return String(value || 'en').trim().toLowerCase().replace(/-/g, '_');
}

function normalizeOnly(value, id) {
  if (value === undefined) return 'all';

  return requireText(value, `${id} only`).toLowerCase();
}

function resolveEnabledFlag(...candidates) {
  for (const value of candidates) {
    if (typeof value === 'boolean') return value;
  }

  return true;
}

function validateId(value) {
  const id = requireText(value, 'subapp id');

  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(id)) {
    throw new Error(`Invalid subapp id: ${id}`);
  }

  return id;
}

function validatePackageName(value) {
  const packageName = requireText(value, 'subapp package');

  if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(packageName)) {
    throw new Error(`Invalid subapp package: ${packageName}`);
  }

  return packageName;
}

function validateVersion(value) {
  const version = requireText(value, 'subapp version');

  if (semver.valid(version) !== version) {
    throw new Error(`Invalid subapp version: ${version}`);
  }

  return version;
}

function validateUpdatePolicy(value, id) {
  if (value === undefined) return { download: 'background', install: 'next-launch' };
  if (!isObject(value)) throw new Error(`${id} update policy must be an object`);

  if (value.download !== 'background' || value.install !== 'next-launch') {
    throw new Error(`${id} update policy must use background download and next-launch install`);
  }

  return {
    download: 'background',
    install: 'next-launch',
  };
}

const isBeta = version => semver.prerelease(version)?.[0] === 'beta';

function selectorFor(entry, version, product) {
  return product && isBeta(version) ? versions.betaSelector(entry, product) : entry;
}

function acceptsRelease(version, betaHost) {
  const tag = semver.prerelease(version)?.[0];

  return tag === undefined || (betaHost === true && tag === 'beta');
}

function validateIndex(rawIndex, betaHost = false, local = false) {
  if (!isObject(rawIndex)) {
    throw new Error('Subapp index must be a JSON object');
  }

  if (rawIndex.dev !== undefined && typeof rawIndex.dev !== 'boolean') {
    throw new Error('Subapp index dev flag must be a boolean');
  }

  const index = rawIndex.dev === true ? { dev: true } : {};

  for (const [indexId, rawEntry] of Object.entries(rawIndex)) {
    if (indexId === 'dev') continue;
    if (!isObject(rawEntry)) throw new Error(`Invalid subapp entry: ${indexId}`);

    const id = validateId(rawEntry.id || indexId);

    if (id !== indexId) throw new Error(`Subapp index key does not match id: ${indexId}`);

    const version = validateVersion(rawEntry.version);
    const linked = local && rawIndex.dev && ['dev', 'next'].includes(semver.prerelease(version)?.[0]);

    if (!linked && !acceptsRelease(version, betaHost)) continue;

    const namespace = requireText(rawEntry.namespace, `${id} namespace`);
    const titleKey = requireText(rawEntry.titleKey, `${id} titleKey`);
    const app = isObject(rawEntry.app) ? rawEntry.app : {};

    for (const flag of ['autoInstall', 'defaultToolbar']) {
      if (app[flag] !== undefined && typeof app[flag] !== 'boolean') {
        throw new Error(`${id} app.${flag} must be a boolean`);
      }
    }

    const i18n = isObject(rawEntry.i18n) ? rawEntry.i18n : {};
    const locales = isObject(i18n.locales) ? i18n.locales : {};
    const defaultLocale = normalizeLocale(i18n.defaultLocale || 'en');
    const update = validateUpdatePolicy(rawEntry.update, id);
    const dist = validateDistribution(rawEntry.dist, id);
    const platforms = validatePlatformDistributions(rawEntry.platforms, id);

    index[id] = {
      ...rawEntry,
      id,
      only: normalizeOnly(rawEntry.only, id),
      titleKey,
      namespace,
      package: validatePackageName(rawEntry.package),
      version,
      ...(betaHost ? { [BETA_HOST]: true } : {}),
      app: {
        ...app,
        name: typeof app.name === 'string' && app.name.trim() ? app.name.trim() : titleKey,
        description: typeof app.description === 'string' && app.description.trim()
          ? app.description.trim()
          : `${namespace}.DESCRIPTION`,
        icon: typeof app.icon === 'string' && app.icon.trim()
          ? app.icon.trim()
          : 'fa-light fa-puzzle-piece',
        enabled: resolveEnabledFlag(
          app.enabled,
          app.enable,
          rawEntry.enabled,
          rawEntry.enable,
        ),
        extension: app.extension === true,
        autoInstall: app.autoInstall === true,
        defaultToolbar: app.defaultToolbar === true,
      },
      i18n: {
        ...i18n,
        defaultLocale,
        locales,
      },
      ...(update ? { update } : {}),
      ...(dist ? { dist } : {}),
      ...(platforms ? { platforms } : {}),
      ...(isObject(rawEntry.compatibility) ? { compatibility: rawEntry.compatibility } : {}),
      ...(rawEntry.distribution !== undefined
        ? { distribution: validateSubappDistribution(rawEntry.distribution) }
        : {}),
    };
  }

  return index;
}

function packagePathFor(rootDir, packageName) {
  const modulesRoot = path.join(rootDir, 'node_modules');
  const packagePath = path.resolve(modulesRoot, ...packageName.split('/'));
  const relative = path.relative(modulesRoot, packagePath);

  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Unsafe subapp package path: ${packageName}`);
  }

  return packagePath;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;

  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporaryPath, filePath);
  } finally {
    if (fs.existsSync(temporaryPath)) fs.rmSync(temporaryPath, { force: true });
  }
}

function parseIntegrity(value) {
  const match = String(value || '').trim().match(/^(sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/);

  if (!match) throw new Error('Package integrity must be a sha256, sha384, or sha512 SRI digest');

  return { algorithm: match[1], digest: match[2] };
}

function verifyFileIntegrity(filePath, integrity) {
  const expected = parseIntegrity(integrity);
  const actual = createHash(expected.algorithm).update(fs.readFileSync(filePath)).digest('base64');

  if (actual !== expected.digest) {
    throw new Error(`Subapp package integrity mismatch: expected ${integrity}`);
  }

  return true;
}

function isDistRelativePath(value) {
  const normalized = String(value || '').replace(/\\/g, '/').replace(/^\.?\//, '');

  return normalized === 'dist' || normalized.startsWith('dist/');
}

function resolveUiIndex(packagePath, packageJson) {
  const headless = packageJson?.ailySubapp?.runtime?.headless;
  const observer = packageJson?.ailySubapp?.runtime?.observer;

  if (observer !== undefined && (typeof observer !== 'boolean' || (observer && headless !== true))) {
    throw new Error('runtime.observer must be boolean and requires an explicit headless runtime');
  }

  if (headless !== undefined && typeof headless !== 'boolean') {
    throw new Error('ailySubapp.runtime.headless must be a boolean');
  }

  if (headless) {
    if (packageJson?.ailySubapp?.ui || packageJson?.aily?.uiIndex || packageJson?.ailyBlockly?.uiIndex) {
      throw new Error('Headless subapps cannot declare UI surfaces or uiIndex');
    }

    return null;
  }

  const configured = typeof packageJson?.aily?.uiIndex === 'string'
    ? packageJson.aily.uiIndex.trim()
    : typeof packageJson?.ailyBlockly?.uiIndex === 'string'
      ? packageJson.ailyBlockly.uiIndex.trim()
      : '';

  // Host may only serve package-root UI. Never fall back to dist/<id>/ui.
  const candidates = [
    configured && !isDistRelativePath(configured) ? configured : '',
    path.join('ui', 'index.html'),
  ].filter(Boolean);

  return candidates.find((candidate) => fs.existsSync(path.join(packagePath, candidate)))
    || candidates[0]
    || path.join('ui', 'index.html');
}

// A missing UI is valid only through the explicit manifest contract above.
// Share this predicate across discovery, selection and activation.
function hasRunnableEntries({ packagePath, mainEntry, uiIndex }) {
  const exists = entry => !isDistRelativePath(entry)
    && fs.statSync(resolvePackageRelativePath(packagePath, entry, 'Subapp entry').resolved,
      { throwIfNoEntry: false })?.isFile() === true;

  return exists(mainEntry) && (uiIndex === null || exists(uiIndex));
}

/**
 * Prefer the package-root portable layout. Source packages that still point
 * `main` into `dist/<id>/` are rewritten onto that nested root when it already
 * has a flattened portable package.json; otherwise dist entries are rejected.
 */
function resolveRunnablePackage(packagePath, catalogId, packageJson) {
  const root = {
    packagePath,
    packageJson,
    mainEntry: typeof packageJson.main === 'string' && packageJson.main.trim() ? packageJson.main.trim() : 'index.js',
    uiIndex: resolveUiIndex(packagePath, packageJson),
  };

  if (hasRunnableEntries(root)) return root;

  const nestedPortablePath = path.join(packagePath, 'dist', catalogId);
  const nestedPackageJsonPath = path.join(nestedPortablePath, 'package.json');

  if (fs.existsSync(nestedPackageJsonPath)) {
    try {
      const nestedPackageJson = readJson(nestedPackageJsonPath);

      const nestedMain = typeof nestedPackageJson.main === 'string' && nestedPackageJson.main.trim()
        ? nestedPackageJson.main.trim()
        : 'index.js';

      const nestedUiIndex = resolveUiIndex(nestedPortablePath, nestedPackageJson);

      if (hasRunnableEntries({ packagePath: nestedPortablePath, mainEntry: nestedMain, uiIndex: nestedUiIndex })) {
        return {
          packagePath: nestedPortablePath,
          packageJson: nestedPackageJson,
          mainEntry: nestedMain,
          uiIndex: nestedUiIndex,
        };
      }
    } catch {
      // Fall through to the declared package root.
    }
  }

  return root;
}

function resolvePackageRelativePath(packagePath, relativePath, label) {
  const value = requireText(relativePath, label);

  if (path.isAbsolute(value)) {
    throw new Error(`${label} must be package-relative`);
  }

  const resolved = path.resolve(packagePath, value);
  const relative = path.relative(packagePath, resolved);

  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Unsafe ${label}: ${value}`);
  }

  return { relative: value.replace(/\\/g, '/'), resolved };
}

function positiveInteger(value, fallback, max) {
  const number = Number(value);

  if (!Number.isFinite(number) || number <= 0) return fallback;

  return Math.min(max, Math.floor(number));
}

function optionalBoundedInteger(value, label, min, max) {
  if (value === undefined) return undefined;

  const number = Number(value);

  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`);
  }

  return number;
}

function readRuntimeResourceLifecycleConfig(declaredRuntime) {
  const declared = declaredRuntime?.resourceLifecycle;

  if (declared === undefined) return null;

  if (!isObject(declared)) {
    throw new Error('ailySubapp.runtime.resourceLifecycle must be an object');
  }

  if (!Array.isArray(declared.resources) || declared.resources.length === 0) {
    throw new Error('ailySubapp.runtime.resourceLifecycle.resources must be a non-empty array');
  }

  const resources = [...new Set(declared.resources.map((value, index) => {
    const resource = requireText(value, `ailySubapp.runtime.resourceLifecycle.resources[${index}]`);

    if (!/^[a-z][a-z0-9._-]{0,63}$/.test(resource)) {
      throw new Error(`Invalid Subapp Runtime resource kind: ${resource}`);
    }

    return resource;
  }))];

  const suspendMethod = requireText(
    declared.suspendMethod,
    'ailySubapp.runtime.resourceLifecycle.suspendMethod',
  );

  const resumeMethod = requireText(
    declared.resumeMethod,
    'ailySubapp.runtime.resourceLifecycle.resumeMethod',
  );

  const timeoutMs = optionalBoundedInteger(
    declared.timeoutMs,
    'ailySubapp.runtime.resourceLifecycle.timeoutMs',
    100,
    10 * 60 * 1000,
  );

  return {
    resources,
    suspendMethod,
    resumeMethod,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function readRuntimeProcessMessagePortConfig(declaredRuntime) {
  const declared = declaredRuntime?.processMessagePort;

  if (declared === undefined) return null;

  if (!isObject(declared)) {
    throw new Error('ailySubapp.runtime.processMessagePort must be an object');
  }

  if (declared.transport !== 'node-ipc-v1') {
    throw new Error('ailySubapp.runtime.processMessagePort.transport must be node-ipc-v1');
  }

  const maxMessageBytes = optionalBoundedInteger(
    declared.maxMessageBytes,
    'ailySubapp.runtime.processMessagePort.maxMessageBytes',
    1024,
    8 * 1024 * 1024,
  );

  return {
    transport: 'node-ipc-v1',
    ...(maxMessageBytes !== undefined ? { maxMessageBytes } : {}),
  };
}

function validateUiSurfaceName(value, label) {
  const name = requireText(value, label);

  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(name)) {
    throw new Error(`Invalid ${label}: ${name}`);
  }

  return name;
}

function readSubappUiConfig(packagePath, packageJson, uiIndex) {
  const declared = packageJson?.ailySubapp?.ui;

  if (declared === undefined) return null;

  if (!isObject(declared)) {
    throw new Error('ailySubapp.ui must be an object');
  }

  if (!isObject(declared.surfaces) || !Object.keys(declared.surfaces).length) {
    throw new Error('ailySubapp.ui.surfaces must be a non-empty object');
  }

  const surfaces = {
    default: {
      entry: String(uiIndex || path.join('ui', 'index.html')).replace(/\\/g, '/'),
    },
  };

  for (const [rawName, rawSurface] of Object.entries(declared.surfaces)) {
    const name = validateUiSurfaceName(rawName, 'UI surface name');

    if (!isObject(rawSurface)) {
      throw new Error(`UI surface ${name} must be an object`);
    }

    const entry = resolvePackageRelativePath(
      packagePath,
      typeof rawSurface.entry === 'string' && rawSurface.entry.trim()
        ? rawSurface.entry
        : uiIndex,
      `ailySubapp.ui.surfaces.${name}.entry`,
    );

    if (!fs.existsSync(entry.resolved)) {
      throw new Error(`Subapp UI surface entry not found: ${entry.relative}`);
    }

    const minWidth = optionalBoundedInteger(
      rawSurface.minWidth,
      `ailySubapp.ui.surfaces.${name}.minWidth`,
      160,
      4096,
    );

    const minHeight = optionalBoundedInteger(
      rawSurface.minHeight,
      `ailySubapp.ui.surfaces.${name}.minHeight`,
      120,
      4096,
    );

    const preferredHeight = optionalBoundedInteger(
      rawSurface.preferredHeight,
      `ailySubapp.ui.surfaces.${name}.preferredHeight`,
      120,
      8192,
    );

    if (minHeight !== undefined && preferredHeight !== undefined && preferredHeight < minHeight) {
      throw new Error(`UI surface ${name} preferredHeight must be greater than or equal to minHeight`);
    }

    if (rawSurface.interactive !== undefined && typeof rawSurface.interactive !== 'boolean') {
      throw new Error(`ailySubapp.ui.surfaces.${name}.interactive must be a boolean`);
    }

    surfaces[name] = {
      entry: entry.relative,
      ...(minWidth !== undefined ? { minWidth } : {}),
      ...(minHeight !== undefined ? { minHeight } : {}),
      ...(preferredHeight !== undefined ? { preferredHeight } : {}),
      ...(rawSurface.interactive !== undefined ? { interactive: rawSurface.interactive } : {}),
    };
  }

  return { surfaces };
}

function validateAgentToolPresentation(rawPresentation, toolName) {
  if (rawPresentation === undefined) return null;

  if (!isObject(rawPresentation)) {
    throw new Error(`Agent tool ${toolName} presentation must be an object`);
  }

  const mode = rawPresentation.mode;

  if (mode !== 'embedded' && mode !== 'window' && mode !== 'dock') {
    throw new Error(`Agent tool ${toolName} presentation.mode must be embedded, window, or dock`);
  }

  let surface;

  if (rawPresentation.surface !== undefined) {
    surface = validateUiSurfaceName(
      rawPresentation.surface,
      `agent tool ${toolName} presentation.surface`,
    );
  }

  const supportedAutoOpen = new Set(['never', 'first-active', 'always', 'on-error']);
  let autoOpen;

  if (rawPresentation.autoOpen !== undefined) {
    autoOpen = requireText(
      rawPresentation.autoOpen,
      `agent tool ${toolName} presentation.autoOpen`,
    );

    if (!supportedAutoOpen.has(autoOpen)) {
      throw new Error(
        `Agent tool ${toolName} presentation.autoOpen must be never, first-active, always, or on-error`,
      );
    }
  }

  let when;

  if (rawPresentation.when !== undefined) {
    if (!isObject(rawPresentation.when)) {
      throw new Error(`Agent tool ${toolName} presentation.when must be an object`);
    }

    const param = requireText(
      rawPresentation.when.param,
      `agent tool ${toolName} presentation.when.param`,
    );

    const values = rawPresentation.when.values;

    if (!Array.isArray(values) || !values.length || values.some(value =>
      typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean'
    )) {
      throw new Error(
        `Agent tool ${toolName} presentation.when.values must contain JSON scalar values`,
      );
    }

    when = { param, values: [...values] };
  }

  return {
    mode,
    ...(surface ? { surface } : {}),
    ...(autoOpen ? { autoOpen } : {}),
    ...(when ? { when } : {}),
  };
}

function validateAgentLifecycle(rawLifecycle) {
  if (rawLifecycle === undefined) return null;

  if (!isObject(rawLifecycle)) {
    throw new Error('Subapp Agent lifecycle must be an object');
  }

  const lifecycle = {};

  for (const name of ['ownerLease', 'ownerRelease', 'sessionRelease']) {
    const request = rawLifecycle[name];

    if (request === undefined) continue;

    const label = `Subapp Agent lifecycle.${name}`;

    if (!isObject(request)) throw new Error(`${label} must be an object`);

    const method = requireText(request.method, `${label}.method`);

    if (name === 'ownerLease' && (request.protocol !== 'process-file-v1' || !rawLifecycle.ownerRelease)) {
      throw new Error(`${label} requires process-file-v1 and ownerRelease`);
    }

    const params = request.params;

    if (params !== undefined && !isObject(params)) {
      throw new Error(`${label}.params must be an object`);
    }

    lifecycle[name] = {
      method,
      ...(name === 'ownerLease' ? { protocol: 'process-file-v1' } : {}),
      ...(params ? { params } : {}),
      timeoutMs: positiveInteger(request.timeoutMs, 5000, 30000),
    };
  }

  return lifecycle;
}

function validateAgentTool(rawTool, index) {
  if (!isObject(rawTool)) throw new Error(`Agent tool ${index + 1} must be an object`);

  const name = requireText(rawTool.name, `agent tool ${index + 1} name`);

  if (!/^[a-z][a-z0-9_]{0,99}$/.test(name)) {
    throw new Error(`Invalid agent tool name: ${name}`);
  }

  const rpc = isObject(rawTool.rpc) ? rawTool.rpc : {};
  const method = typeof rpc.method === 'string' && rpc.method.trim() ? rpc.method.trim() : '';

  const actionParam = typeof rpc.actionParam === 'string' && rpc.actionParam.trim()
    ? rpc.actionParam.trim()
    : '';

  const methods = isObject(rpc.methods)
    ? Object.fromEntries(Object.entries(rpc.methods)
      .filter(([action, mappedMethod]) => action && typeof mappedMethod === 'string' && mappedMethod.trim())
      .map(([action, mappedMethod]) => [action, mappedMethod.trim()]))
    : {};

  if (!method && (!actionParam || !Object.keys(methods).length)) {
    throw new Error(`Agent tool ${name} must declare rpc.method or rpc.actionParam + rpc.methods`);
  }

  if (!isObject(rawTool.inputSchema)) {
    throw new Error(`Agent tool ${name} inputSchema must be an object`);
  }

  const presentation = validateAgentToolPresentation(rawTool.presentation, name);

  return {
    name,
    description: typeof rawTool.description === 'string' ? rawTool.description.trim() : name,
    rpc: {
      ...(method ? { method } : {}),
      ...(actionParam ? { actionParam, methods } : {}),
    },
    ...(presentation ? { presentation } : {}),
    permission: rawTool.permission === 'change' ? 'change' : 'read',
    requiresSession: rawTool.requiresSession === true,
    supportsCancellation: rawTool.supportsCancellation === true,
    timeoutMs: positiveInteger(rawTool.timeoutMs, 15000, 10 * 60 * 1000),
    maxTimeoutMs: positiveInteger(rawTool.maxTimeoutMs, 60000, 10 * 60 * 1000),
    maxInputBytes: positiveInteger(rawTool.maxInputBytes, 1024 * 1024, 16 * 1024 * 1024),
    maxOutputBytes: positiveInteger(rawTool.maxOutputBytes, 48 * 1024, 1024 * 1024),
    inputSchema: rawTool.inputSchema,
  };
}

function readSubappAgentConfig(packagePath, packageJson) {
  const declared = packageJson?.ailySubapp?.agent;

  if (!isObject(declared)) return null;

  const toolsDeclaration = isObject(declared.tools) ? declared.tools : {};

  const manifest = resolvePackageRelativePath(
    packagePath,
    toolsDeclaration.manifest,
    'ailySubapp.agent.tools.manifest',
  );

  if (!fs.existsSync(manifest.resolved)) {
    throw new Error(`Subapp Agent manifest not found: ${manifest.relative}`);
  }

  const rawManifest = readJson(manifest.resolved);

  if (!isObject(rawManifest) || !Array.isArray(rawManifest.tools)) {
    throw new Error('Subapp Agent manifest must contain a tools array');
  }

  const tools = rawManifest.tools.map(validateAgentTool);
  const lifecycle = validateAgentLifecycle(rawManifest.lifecycle);
  const names = new Set();

  for (const tool of tools) {
    if (names.has(tool.name)) throw new Error(`Duplicate subapp Agent tool: ${tool.name}`);

    names.add(tool.name);
  }

  const skills = Array.isArray(declared.skills)
    ? declared.skills.map((skill, index) => resolvePackageRelativePath(
      packagePath,
      skill,
      `ailySubapp.agent.skills[${index}]`,
    ).relative)

    : [];

  const protocolVersion = positiveInteger(
    rawManifest.protocolVersion ?? declared.protocolVersion,
    1,
    100,
  );

  const transport = requireText(
    rawManifest.transport || toolsDeclaration.transport || declared.transport,
    'ailySubapp.agent transport',
  );

  if (protocolVersion !== 1) {
    throw new Error(`Unsupported ailySubapp.agent protocolVersion: ${protocolVersion}`);
  }

  if (transport !== 'aily-child-rpc') {
    throw new Error(`Unsupported ailySubapp.agent transport: ${transport}`);
  }

  return {
    protocolVersion,
    transport,
    skills,
    manifestPath: manifest.relative,
    ...(lifecycle && Object.keys(lifecycle).length ? { lifecycle } : {}),
    tools,
  };
}

function resolveInstalledPackagePath(rootDir, entry) {
  const legacyPath = packagePathFor(rootDir, entry.package);

  // An interrupted uninstall suppresses every package source until cleanup is retried.
  try {
    if (versions.isUninstalling(rootDir, entry)) {
      return { packagePath: legacyPath, disabled: true, uninstalling: true };
    }
  } catch (error) {
    return {
      packagePath: legacyPath,
      disabled: true,
      uninstalling: true,
      selectionError: error.message,
    };
  }

  // Legacy development links remain readable during migration. New dev runs use
  // a pinned <version>-dev generation in the version store below.
  if (fs.lstatSync(legacyPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return { packagePath: legacyPath, development: true, source: 'development' };
  }

  const betaHost = entry[BETA_HOST] ?? defaultManager?.betaHost;
  const betaProduct = entry[BETA_PRODUCT] ?? defaultManager?.betaProduct;
  // Unscoped Beta selections predate Coder previews and belong to Blockly.
  const allowLegacyBeta = betaHost && betaProduct !== 'coder';
  let needsStableInstall = false;
  let selectionError;
  let selection = null;

  function validateRuntime(prepared) {
    const manifest = readJson(path.join(prepared.packagePath, 'package.json'));
    const runnable = resolveRunnablePackage(prepared.packagePath, entry.id, manifest);

    if (!hasRunnableEntries(runnable)) throw new Error(`Selected subapp runtime is incomplete: ${entry.id}`);
  }

  try {
    selection = versions.readSelection(rootDir, entry, prepared => {
      if (!prepared.development && !prepared.localNext && !acceptsRelease(prepared.version, allowLegacyBeta)) {
        // Try the previous selection first. A Beta-only install needs its stable package on startup.
        needsStableInstall = semver.prerelease(prepared.version)?.[0] === 'beta';

        throw new Error('Selected subapp is outside the host release channel');
      }

      validateRuntime(prepared);
    });
  } catch (error) {
    selectionError = error.message;
  }

  if (betaProduct && !selection?.development && !selection?.localNext) {
    try {
      const preview = versions.readSelection(rootDir, versions.betaSelector(entry, betaProduct), prepared => {
        if (!isBeta(prepared.version) || prepared.development || prepared.localNext) throw new Error('Invalid Beta selection');

        validateRuntime(prepared);
      });

      if (preview && (!selection || semver.gt(preview.version, selection.version))) selection = preview;
    } catch (error) {
      selectionError ||= error.message;

      if (selection) selection = { ...selection, selectionError };
    }
  }

  if (selection?.selectionMode === 'pinned') return selection;

  // Old npm installs remain valid. In auto mode, a newer B wins so an old host cannot
  // silently downgrade a version selected by a newer host.
  if (fs.existsSync(path.join(legacyPath, 'package.json'))) {
    try {
      const legacy = readJson(path.join(legacyPath, 'package.json'));
      const legacyVersion = legacy.name === entry.package && semver.valid(legacy.version) ? legacy.version : null;

      if (!acceptsRelease(legacyVersion, allowLegacyBeta)) {
        return selection || { packagePath: legacyPath, disabled: true, needsStableInstall: semver.prerelease(legacyVersion)?.[0] === 'beta' };
      }

      if (!selection || (legacyVersion && semver.gt(legacyVersion, selection.version))) {
        return { packagePath: legacyPath, source: 'legacy-npm', selectionError };
      }
    } catch (error) {
      selectionError ||= error.message;
    }
  }

  if (selection) return selection;

  return { packagePath: legacyPath, source: 'legacy-npm', selectionError, needsStableInstall };
}

function readInstalledState(rootDir, entry, selected = resolveInstalledPackagePath(rootDir, entry)) {
  const packagePath = selected.packagePath;
  const packageJsonPath = path.join(packagePath, 'package.json');

  if (selected.disabled || !fs.existsSync(packageJsonPath)) {
    return {
      installed: false,
      installedVersion: null,
      packagePath,
      config: null,
      ...(selected.uninstalling ? { uninstalling: true } : {}),
      ...(selected.needsStableInstall ? { needsStableInstall: true } : {}),
    };
  }

  try {
    const development = selected.development === true;
    const localNext = selected.localNext === true;
    const packageJson = readJson(packageJsonPath);

    if (!development && packageJson.name !== entry.package) {
      throw new Error('Installed subapp package name does not match the catalog');
    }

    const installedVersion = typeof packageJson.version === 'string' ? packageJson.version : null;
    const runnable = resolveRunnablePackage(packagePath, entry.id, packageJson);
    const runnablePackagePath = runnable.packagePath;
    const runnablePackageJson = runnable.packageJson;

    const packageApp = isObject(runnablePackageJson?.ailySubapp?.app)
      ? runnablePackageJson.ailySubapp.app
      : {};

    const mainEntry = runnable.mainEntry;
    const uiIndex = runnable.uiIndex;
    const rejectsDistLayout = isDistRelativePath(mainEntry) || isDistRelativePath(uiIndex);
    const complete = hasRunnableEntries(runnable);
    const toolId = TOOL_ID_ALIASES[entry.id] || entry.id;
    const ui = complete && uiIndex !== null ? readSubappUiConfig(runnablePackagePath, runnablePackageJson, uiIndex) : null;

    const declaredRuntime = isObject(runnablePackageJson?.ailySubapp?.runtime)
      ? runnablePackageJson.ailySubapp.runtime
      : {};

    const apiServer = declaredRuntime.apiServer === 'required'
      ? 'required'
      : declaredRuntime.apiServer === 'optional'
        ? 'optional'
        : null;

    const startupTimeoutMs = positiveInteger(
      declaredRuntime.startupTimeoutMs,
      STARTUP_TIMEOUTS[toolId] || 0,
      MAX_SUBAPP_STARTUP_TIMEOUT_MS,
    );

    const resourceLifecycle = readRuntimeResourceLifecycleConfig(declaredRuntime);
    const processMessagePort = readRuntimeProcessMessagePortConfig(declaredRuntime);

    const browserExecution = declaredRuntime.browserExecution
      ? { protocol: require('./subapp-browser-execution-source').readBrowserExecutionSource({
        packagePath: runnablePackagePath, packageName: entry.package, version: installedVersion,
      }).protocol }

      : null;

    const nodeControl = declaredRuntime.nodeControl === undefined ? null
      : { protocol: require('./subapp-node-control-source').readNodeControlSource({
        packagePath: runnablePackagePath, packageName: entry.package, version: installedVersion,
      }).protocol };

    const runtime = {
      ...(declaredRuntime.headless === true ? { headless: true } : {}),
      ...(declaredRuntime.observer === true ? { observer: true } : {}),
      ...(apiServer ? { apiServer } : {}),
      ...(processMessagePort ? { processMessagePort } : {}),
      ...(browserExecution ? { browserExecution } : {}),
      ...(nodeControl ? { nodeControl } : {}),
      ...(resourceLifecycle ? { resourceLifecycle } : {}),
    };

    let agent = null;
    let agentError = '';

    try {
      agent = complete ? readSubappAgentConfig(runnablePackagePath, runnablePackageJson) : null;
    } catch (error) {
      agentError = error.message;
    }

    return {
      installed: complete,
      installedVersion,
      development,
      localNext,
      integrity: selected.integrity,
      packagePath: runnablePackagePath,
      config: complete ? {
        id: toolId,
        catalogId: entry.id,
        titleKey: entry.titleKey,
        namespace: entry.namespace,
        version: installedVersion || '',
        packageName: entry.package,
        packagePath: runnablePackagePath,
        env: {
          AILY_SUBAPP_INSTALL_ROOT: rootDir,
          AILY_SUBAPP_PACKAGE_PATH: runnablePackagePath,
          AILY_SUBAPP_VERSION: installedVersion || '',
          // A preview must use its bundled CLI, not the router for the shared stable selection.
          AILY_SUBAPP_SOURCE: selected.source === 'version-store' && isBeta(installedVersion) ? 'beta'
            : selected.source || (development ? 'development' : 'legacy-npm'),
          ...(entry.id === 'aily-simulator' && entry.package === '@aily-project/aily-simulator'
              && process.env.AILY_PRIVATE_NODE_LOCAL_GATT_DIAGNOSTIC_V1 === '1'
            ? { AILY_PRIVATE_NODE_LOCAL_GATT_DIAGNOSTIC_V1: '1' }
            : {}),
          ...(subappBinRouter.isStableRouterReady(rootDir)
            ? { AILY_SUBAPP_BIN_ROUTER: subappBinRouter.stableRouterPath(rootDir) }
            : {}),
        },
        entry: mainEntry,
        ...(uiIndex !== null ? { uiIndex } : {}),
        ...(uiIndex !== null || runtime.observer ? { routePath: `/child-tool/${toolId}` } : {}),
        ...(startupTimeoutMs ? { startupTimeoutMs } : {}),
        ...(Object.keys(runtime).length ? { runtime } : {}),
        ...(ui ? { ui } : {}),
        ...(agent ? { agent } : {}),
        app: {
          ...entry.app,
          ...(uiIndex === null && !runtime.observer ? { enabled: false, available: false } : {}),
          id: toolId,
          extension: entry.app.extension === true || packageApp.extension === true,
          ...(toolId === 'aily-chat' ? { more: 'v2' } : {}),
        },
      } : null,
      ...(selected.selectionError ? { selectionWarning: selected.selectionError } : {}),
      ...(rejectsDistLayout
        ? { installError: `Subapp entry must be package-root (got ${mainEntry}); dist/ layouts are not runnable` }
        : agentError
          ? { installError: agentError }
          : {}),
    };
  } catch (error) {
    return {
      installed: false,
      installedVersion: null,
      packagePath,
      config: null,
      installError: error.message,
    };
  }
}

function resolveLocalizedCopy(entry, locale) {
  const normalized = normalizeLocale(locale);
  const language = normalized.split('_')[0];
  const locales = entry.i18n.locales;

  const translation = locales[normalized]
    || locales[language]
    || locales[entry.i18n.defaultLocale]
    || locales.en
    || {};

  return {
    name: (typeof translation.TITLE === 'string' ? translation.TITLE : entry.app.name)
      .replace(/\baily\b/gi, 'aily'),
    description: (typeof translation.DESCRIPTION === 'string'
      ? translation.DESCRIPTION
      : entry.app.description).replace(/\baily\b/gi, 'aily'),
  };
}

function hasUpdate(installedVersion, availableVersion) {
  if (!installedVersion) return false;

  if (semver.valid(installedVersion) && semver.valid(availableVersion)) {
    return semver.gt(availableVersion, installedVersion);
  }

  return installedVersion !== availableVersion;
}

function createCatalogState(rootDir, index, locale, meta = {}) {
  return {
    indexUrl: meta.indexUrl || DEFAULT_INDEX_URL,
    source: meta.source || 'network',
    fetchedAt: meta.fetchedAt || new Date().toISOString(),
    warning: meta.warning || null,
    installRoot: rootDir,
    apps: Object.entries(index)
      .filter(([id]) => id !== 'dev')
      .map(([, entry]) => entry)
      .filter((entry) => entry.app.enabled !== false)
      .map((entry) => {
        const installedState = readInstalledState(rootDir, entry);

        const updateAvailable = installedState.installed
          && !installedState.development
          && !installedState.localNext
          && hasUpdate(installedState.installedVersion, entry.version);

        const updateStatus = readSubappUpdateStatus(
          meta.updateRootDir || resolveSubappUpdateRoot(),
          entry,
          installedState,
          meta.updateOperations?.get(`${entry.id}@${entry.version}`) || null,
          rootDir,
          meta,
        );

        const copy = resolveLocalizedCopy(entry, locale);
        const toolId = TOOL_ID_ALIASES[entry.id] || entry.id;

        const localizedConfig = installedState.config
          ? {
              ...installedState.config,
              app: {
                ...installedState.config.app,
                name: copy.name,
                description: copy.description,
              },
            }

          : null;

        return {
          app: {
            ...entry.app,
            ...(installedState.needsStableInstall ? { autoInstall: true } : {}),
            name: copy.name,
            description: copy.description,
          },
          id: entry.id,
          toolId,
          only: entry.only,
          packageName: entry.package,
          availableVersion: entry.version,
          installedVersion: installedState.installedVersion,
          installed: installedState.installed,
          uninstalling: installedState.uninstalling === true,
          manuallyUninstalled: !installedState.installed && versions.isManuallyUninstalled(rootDir, entry),
          updateAvailable,
          updateStatus,
          ...(entry.update ? { updatePolicy: entry.update } : {}),
          installPath: installedState.packagePath,
          titleKey: entry.titleKey,
          namespace: entry.namespace,
          name: copy.name,
          description: copy.description,
          icon: entry.app.icon,
          ai: entry.app.ai === true,
          enabled: true,
          extension: localizedConfig?.app?.extension === true || entry.app.extension === true,
          config: localizedConfig,
          ...(installedState.installError ? { installError: installedState.installError } : {}),
        };
      }),
  };
}

function ensureInstallProject(rootDir) {
  fs.mkdirSync(rootDir, { recursive: true });

  const packageJsonPath = path.join(rootDir, 'package.json');

  if (!fs.existsSync(packageJsonPath)) {
    fs.writeFileSync(packageJsonPath, `${JSON.stringify({
      name: 'aily-installed-subapps',
      private: true,
      version: '1.0.0',
      description: 'aily Blockly user-installed child applications',
      dependencies: {},
    }, null, 2)}\n`);
  }
}

function readBundledCoderFallback(options = {}) {
  const env = options.env || process.env;

  if ((options.buildProduct || env.AILY_BUILD_PRODUCT) !== 'coder') return null;

  const childPath = options.childPath || env.AILY_CHILD_PATH;

  if (!childPath) return null;

  const manifestPath = path.join(childPath, `${BUNDLED_CODER_ID}.json`);
  const tarballPath = path.join(childPath, `${BUNDLED_CODER_ID}.tgz`);

  if (!fs.existsSync(manifestPath) || !fs.existsSync(tarballPath)) return null;

  const manifest = readJson(manifestPath);

  if (manifest.schemaVersion !== 1 || manifest.entry?.package !== BUNDLED_CODER_PACKAGE) {
    throw new Error('Invalid bundled aily Coder Editor manifest');
  }

  const entry = validateIndex({ [BUNDLED_CODER_ID]: manifest.entry })[BUNDLED_CODER_ID];

  if (!entry) return null;

  parseIntegrity(manifest.integrity);

  return { entry, tarballPath, integrity: manifest.integrity };
}

function npmExecutable(env = process.env, platform = process.platform) {
  const childPath = env.AILY_CHILD_PATH || '';

  const bundled = platform === 'win32'
    ? path.join(childPath, 'node', 'npm.cmd')
    : path.join(childPath, 'node', 'bin', 'npm');

  return childPath && fs.existsSync(bundled) ? bundled : (platform === 'win32' ? 'npm.cmd' : 'npm');
}

// Windows + shell:true 时，带空格路径（如 D:\Program Files\...）必须加引号，
// 否则 cmd 会在空格处截断，表现为 'D:\Program' 不是内部或外部命令。
function quoteWindowsShellPath(filePath) {
  return `"${String(filePath).replace(/"/g, '""')}"`;
}

function prepareNpmSpawn(args, options = {}) {
  const platform = options.platform || process.platform;
  const command = npmExecutable(options.env, platform);

  if (platform !== 'win32') {
    return { command, args, shell: false };
  }

  const searchPath = Object.entries(options.env || {}).find(([key]) => key.toLowerCase() === 'path')?.[1]
    ?? Object.entries(process.env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';

  const commands = command !== 'npm.cmd' ? [command] : String(searchPath).split(';')
    .filter(Boolean).map(directory => path.join(directory.replace(/^"|"$/g, ''), 'npm.cmd'));

  for (const npmCommand of commands) {
    const directory = path.dirname(npmCommand);
    const cli = path.join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js');

    if (!fs.existsSync(cli)) continue;

    const node = path.join(directory, 'node.exe');

    return {
      command: fs.existsSync(node) ? node : process.execPath,
      args: [cli, ...args],
      shell: false,
      env: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }

  // Compatibility for unusual legacy npm.cmd layouts. Never send expansion characters to cmd.
  if ([command, ...args].some(value => /["%\r\n]/.test(String(value)))) {
    throw new Error('Cannot safely run this npm path through cmd.exe; install the bundled npm CLI');
  }

  return {
    command: quoteWindowsShellPath(command),
    args: args.map(quoteWindowsShellPath),
    shell: true,
  };
}

function runNpm(args, options = {}) {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted();

    const { command, args: spawnArgs, shell, env: spawnEnv } = prepareNpmSpawn(args, options);
    const env = { ...process.env };

    for (const [key, value] of Object.entries({ ...(options.env || {}), ...spawnEnv })) {
      if ((options.platform || process.platform) === 'win32') {
        for (const existing of Object.keys(env)) {
          if (existing.toLowerCase() === key.toLowerCase()) delete env[existing];
        }
      }

      env[key] = value;
    }

    const child = spawn(command, spawnArgs, {
      env,
      cwd: options.cwd,
      shell,
      windowsHide: true,
    });

    const processClosed = new Promise(resolve => child.once('close', resolve));
    let settled = false, stopping = false;

    const finish = (error, value) => {
      if (settled) return;

      settled = true;

      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);

      if (error) reject(error); else resolve(value);
    };

    const stop = async error => {
      if (settled || stopping) return;

      stopping = true;

      try {
        const stopped = child.pid && await bounded(
          (options.killProcessTree || killRegisteredProcessTree)(child.pid, 'subapp-npm', { ownedProcess: child }),
          15000, 'SUBAPP_STOP_TIMEOUT', 'Timed out stopping subapp npm');

        if (!stopped) error.processClosed = processClosed;
      } catch { error.processClosed = processClosed; }

      finish(error);
    };

    const abort = () => { void stop(options.signal.reason || fault('SUBAPP_CANCELLED', 'Subapp npm cancelled')); };

    const timer = setTimeout(() => { void stop(fault('SUBAPP_NPM_TIMEOUT', 'Subapp npm exceeded its time limit')); },
      duration(options.npmTimeoutMs, 5 * 60 * 1000));

    options.signal?.addEventListener('abort', abort, { once: true });

    if (options.signal?.aborted) abort();

    let stdout = '';
    let stderr = '';

    const handleChunk = (chunk, stream) => {
      const text = String(chunk);

      if (stream === 'stdout') stdout += text;
      else stderr += text;

      if (typeof options.onOutput === 'function') {
        try { options.onOutput(text, stream); } catch (error) { void stop(error); }
      }
    };

    child.stdout?.on('data', (chunk) => handleChunk(chunk, 'stdout'));
    child.stderr?.on('data', (chunk) => handleChunk(chunk, 'stderr'));
    child.once('error', error => { if (!stopping) finish(error); });

    child.once('close', (code) => {
      if (stopping) return; // wait for descendant termination before deleting staging

      if (code === 0) {
        finish(null, { code, stdout, stderr });
      } else {
        finish(new Error(stderr.trim() || stdout.trim() || `npm exited with ${code}`));
      }
    });
  });
}

function clampProgress(value) {
  if (!Number.isFinite(value)) return 0;

  return Math.max(0, Math.min(100, Math.round(value)));
}

function parseDependencyProgressLog(text) {
  const line = String(text || '').trim();

  if (!line) return null;

  if (/^(下载完成|Download complete)[:：]?/i.test(line)) {
    return { phase: 'download', percent: 100 };
  }

  const match = line.match(/^(下载进度|Download progress|解压进度|Extract progress)[:：]?\s*(\d+(?:\.\d+)?)/i);

  if (!match) return null;

  const percent = Math.max(0, Math.min(100, Number(match[2])));
  const isDownload = /^(下载进度|Download progress)/i.test(match[1]);

  return {
    phase: isDownload ? 'download' : 'extract',
    percent,
  };
}

function createMutationProgressTracker({ id, action, onProgress } = {}) {
  let downloadProgress = 0;
  let extractProgress = 0;
  let lastProgress = 0;

  function emit(phase) {
    const singleDependencyProgress = downloadProgress * 0.5 + extractProgress * 0.5;
    const overall = clampProgress(singleDependencyProgress);

    lastProgress = Math.max(lastProgress, overall, phase === 'start' ? 1 : 0);

    if (phase === 'complete') lastProgress = 100;

    if (typeof onProgress === 'function') {
      onProgress({
        id,
        action,
        phase,
        percent: lastProgress,
        downloadProgress,
        extractProgress,
      });
    }

    return lastProgress;
  }

  return {
    start() {
      downloadProgress = 0;
      extractProgress = 0;
      lastProgress = 0;

      return emit('start');
    },
    setDownload(percent) {
      downloadProgress = Math.max(downloadProgress, clampProgress(percent));

      return emit('download');
    },
    setExtract(percent) {
      if (clampProgress(percent) > 0) {
        downloadProgress = Math.max(downloadProgress, 100);
      }

      extractProgress = Math.max(extractProgress, clampProgress(percent));

      return emit('extract');
    },
    handleLog(line) {
      const parsed = parseDependencyProgressLog(line);

      if (!parsed) return lastProgress;

      return parsed.phase === 'download'
        ? this.setDownload(parsed.percent)
        : this.setExtract(parsed.percent);
    },
    complete() {
      downloadProgress = 100;
      extractProgress = 100;

      return emit('complete');
    },
    get percent() {
      return lastProgress;
    },
  };
}

function createProgressOutputHandler(tracker, previousHandler) {
  let pending = '';

  return (chunk, stream) => {
    if (typeof previousHandler === 'function') {
      previousHandler(chunk, stream);
    }

    if (!tracker) return;

    pending += String(chunk || '');
    const parts = pending.split(/\r\n|\n|\r/g);

    pending = parts.pop() || '';

    for (const line of parts) {
      tracker.handleLog(line);
    }
  };
}

function resolvePackageTarballUrl(entry, npmRunner, options = {}) {
  if (typeof options.resolveTarballUrl === 'function') {
    return Promise.resolve(options.resolveTarballUrl(entry)).then((url) => {
      const value = String(url || '').trim();

      if (!/^https?:\/\//i.test(value)) {
        throw new Error(`Unable to resolve tarball URL for ${entry.package}@${entry.version}`);
      }

      return value;
    });
  }

  return Promise.resolve(npmRunner(
    ['view', `${entry.package}@${entry.version}`, 'dist.tarball'],
    options,
  )).then((result) => {
    const value = String(result?.stdout || '').trim().replace(/^"|"$/g, '');

    if (!/^https?:\/\//i.test(value)) {
      throw new Error(`Unable to resolve tarball URL for ${entry.package}@${entry.version}`);
    }

    return value;
  });
}

async function resolvePackageDistribution(entry, npmRunner, options = {}) {
  if (entry.dist) return entry.dist;

  if (typeof options.resolveDistribution === 'function') {
    return validateDistribution(await options.resolveDistribution(entry), entry.id);
  }

  const result = await npmRunner(
    ['view', `${entry.package}@${entry.version}`, 'dist', '--json'],
    options,
  );

  let dist;

  try {
    dist = JSON.parse(String(result?.stdout || '').trim());
  } catch (error) {
    throw new Error(`Unable to read package distribution for ${entry.package}@${entry.version}`);
  }

  return validateDistribution(dist, entry.id);
}

async function fetchRemoteIndex(indexUrl, fetchImpl = globalThis.fetch, betaHost = false) {
  if (typeof fetchImpl !== 'function') throw new Error('Fetch API is not available');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetchImpl(indexUrl, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });

    if (!response.ok) throw new Error(`Subapp index request failed: HTTP ${response.status}`);

    const text = await response.text();

    if (Buffer.byteLength(text, 'utf8') > MAX_INDEX_BYTES) {
      throw new Error('Subapp index is too large');
    }

    return validateIndex(JSON.parse(text), betaHost);
  } finally {
    clearTimeout(timer);
  }
}

async function withBetaReleases(index, registry, fetchImpl = globalThis.fetch, chatOnly = false) {
  const result = { ...index };
  const signal = AbortSignal.timeout(5000);

  await Promise.all(Object.values(index).map(async entry => {
    const chat = entry.id === CHAT_ID && entry.package === CHAT_PACKAGE;

    if (!entry.app.enabled || (chatOnly && !chat)) return;

    // An npm tag cannot replace a catalog release's platform map or signed distribution.
    if (entry.platforms || entry.distribution) return;

    try {
      const url = registry.replace(/\/+$/, '') + '/' + entry.package.replace('/', '%2f');

      const response = await fetchImpl(url, {
        headers: { Accept: 'application/vnd.npm.install-v1+json' },
        signal,
      });

      if (!response.ok) throw new Error('HTTP ' + response.status);

      const metadata = await response.json();
      const version = metadata['dist-tags']?.beta;

      if (!version || semver.prerelease(version)?.[0] !== 'beta' || !semver.gt(version, entry.version)) return;

      const release = metadata.versions?.[version];

      if (metadata.name !== entry.package || release?.version !== version || !release.dist) {
        throw new Error('Invalid Beta package metadata');
      }

      result[entry.id] = {
        ...entry,
        version: validateVersion(version),
        dist: validateDistribution(release.dist, entry.id),
        app: { ...entry.app, autoInstall: chat || entry.app.autoInstall },
        update: chat ? entry.update : undefined,
        // Install defaults on the shared stable selection first. Each host
        // can then switch Chat to its own prepared preview.
        [STABLE_INSTALL]: chat || entry.app.autoInstall ? entry : undefined,
      };
    } catch (error) {
      console.warn('[subapp-manager] Beta lookup failed:', entry.id, error.message);
    }
  }));

  return result;
}

function writeIndexCache(rootDir, index, indexUrl) {
  ensureInstallProject(rootDir);

  const cachePath = path.join(rootDir, INDEX_CACHE_FILE);
  const tempPath = `${cachePath}.${process.pid}.tmp`;

  fs.writeFileSync(tempPath, `${JSON.stringify(index, null, 2)}\n`);
  fs.renameSync(tempPath, cachePath);

  const metaPath = path.join(rootDir, INDEX_CACHE_META_FILE);
  const metaTempPath = `${metaPath}.${process.pid}.tmp`;

  fs.writeFileSync(metaTempPath, `${JSON.stringify({ indexUrl }, null, 2)}\n`);
  fs.renameSync(metaTempPath, metaPath);
}

function readIndexCache(rootDir, indexUrl, betaHost) {
  const cachePath = path.join(rootDir, INDEX_CACHE_FILE);
  const metaPath = path.join(rootDir, INDEX_CACHE_META_FILE);

  if (fs.existsSync(metaPath)) {
    const meta = readJson(metaPath);

    if (meta?.indexUrl && meta.indexUrl !== indexUrl) {
      return null;
    }
  }

  return fs.existsSync(cachePath) ? validateIndex(readJson(cachePath), betaHost) : null;
}

function readDevelopmentIndexCache(rootDir, betaHost) {
  const cachePath = path.join(rootDir, INDEX_CACHE_FILE);

  if (!fs.existsSync(cachePath)) return null;

  const rawIndex = readJson(cachePath);

  return rawIndex?.dev === true ? validateIndex(rawIndex, betaHost, true) : null;
}

function mergeDevelopmentLinkedEntries(rootDir, remoteIndex, developmentIndex) {
  const merged = { ...remoteIndex };

  delete merged.dev;

  for (const [id, entry] of Object.entries(developmentIndex || {})) {
    if (id === 'dev') continue;

    try {
      const selected = resolveInstalledPackagePath(rootDir, entry);

      if (selected.development === true || selected.localNext === true) {
        merged[id] = entry;
      }
    } catch {
      // Ignore stale local catalog entries whose dev/next generation is no longer active.
    }
  }

  return merged;
}

function restoreCatalogAfterUninstall(rootDir, entry) {
  const localIndex = readDevelopmentIndexCache(rootDir);

  if (!localIndex) return;

  const cachePath = path.join(rootDir, INDEX_CACHE_FILE);
  const backupPath = `${cachePath}.aily-dev-backup`;
  const backup = fs.existsSync(backupPath) ? readJson(backupPath) : null;
  const originalIndex = backup?.devIndexOriginallyMissing === true ? {} : backup || {};
  const remainingLocalIndex = { ...localIndex };

  delete remainingLocalIndex[entry.id];

  const localEntries = mergeDevelopmentLinkedEntries(rootDir, {}, remainingLocalIndex);
  const hasLocalEntries = Object.keys(localEntries).length > 0;

  const restored = hasLocalEntries
    ? { ...originalIndex, ...localEntries, dev: true }
    : { ...originalIndex };

  if (!hasLocalEntries) delete restored.dev;

  if (Object.keys(restored).length > 0) {
    writeJsonAtomic(cachePath, restored);
  } else {
    fs.rmSync(cachePath, { force: true });
  }

  if (!hasLocalEntries) fs.rmSync(backupPath, { force: true });
}

function stagedManifestPaths(updateRootDir, id, version) {
  const directory = updateVersionDirectory(updateRootDir, id, version);

  return {
    directory,
    package: path.join(directory, UPDATE_PACKAGE_FILE),
    state: path.join(directory, UPDATE_STATE_FILE),
  };
}

function readUpdateRecord(updateRootDir, entry) {
  const statePath = updateStatePath(updateRootDir, entry.id, entry.version);

  if (!fs.existsSync(statePath)) return null;

  try {
    const record = readJson(statePath);

    if (
      record?.schemaVersion !== UPDATE_SCHEMA_VERSION
      || record?.id !== entry.id
      || record?.packageName !== entry.package
      || record?.version !== entry.version
      || !['ready', 'failed'].includes(record?.state)
    ) {
      throw new Error('Staged update metadata does not match the catalog entry');
    }

    return record;
  } catch (error) {
    return {
      schemaVersion: UPDATE_SCHEMA_VERSION,
      id: entry.id,
      packageName: entry.package,
      version: entry.version,
      state: 'failed',
      phase: 'download',
      error: error.message || String(error),
    };
  }
}

function verifyStagedAssets(updateRootDir, record, rootDir = null) {
  const paths = stagedManifestPaths(updateRootDir, record.id, record.version);

  if (!record.distribution) {
    throw new Error('Staged update metadata is incomplete');
  }

  const distribution = validateDistribution(record.distribution, record.id);

  // Version-store preparations keep the verified archive beside source, not in
  // the legacy update cache. Rebuild damaged entries locally before activation.
  if (rootDir && record.versionStore === true && !fs.existsSync(paths.package)) {
    const preparedRoot = versions.versionRoot(rootDir, {
      id: record.id, package: record.packageName, version: record.version,
    }, { optional: true });

    if (preparedRoot) paths.package = path.join(preparedRoot, UPDATE_PACKAGE_FILE);
  }

  if (!fs.existsSync(paths.package)) throw new Error('Staged update package is missing');

  const stat = fs.lstatSync(paths.package);

  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Staged update package is not a regular file');

  return paths;
}

function readSubappUpdateStatus(updateRootDir, entry, installedState, operation = null, rootDir = null, options = {}) {
  const targetVersion = entry.version;

  if (installedState.development
    || installedState.localNext
    || !installedState.installed
    || !hasUpdate(installedState.installedVersion, targetVersion)) {
    return { state: 'current', targetVersion };
  }

  if (!entry.update) {
    return { state: 'available', targetVersion };
  }

  if (operation && operation.version === targetVersion) {
    return {
      state: operation.state,
      targetVersion,
      progress: clampProgress(operation.progress),
      ...(operation.phase ? { phase: operation.phase } : {}),
      ...(operation.error ? { error: operation.error } : {}),
    };
  }

  if (rootDir) {
    try {
      const prepared = readPreparedVersion(rootDir, entry, options);

      if (prepared) return { state: 'ready', targetVersion, ready: true, downloadedAt: prepared.installedAt };
    } catch (error) {
      return { state: 'failed', targetVersion, ready: false, error: error.message };
    }
  }

  const record = readUpdateRecord(updateRootDir, entry);

  if (!record) return { state: 'available', targetVersion };

  if (record.state === 'failed' && record.phase !== 'install') {
    return {
      state: 'failed',
      targetVersion,
      ready: false,
      error: record.error || 'Subapp update download failed',
    };
  }

  try {
    verifyStagedAssets(updateRootDir, record, rootDir);

    if (record.state === 'failed') {
      return {
        state: 'failed',
        targetVersion,
        ready: record.phase === 'install',
        error: record.error || 'Subapp update failed',
      };
    }

    return {
      state: 'ready',
      targetVersion,
      ready: true,
      downloadedAt: record.stagedAt,
    };
  } catch (error) {
    return {
      state: 'failed',
      targetVersion,
      ready: false,
      error: error.message || String(error),
    };
  }
}

// Extraction and dependency resolution happen in a private generation. Activation never runs npm.
function validatePreparedPackage(packagePath, entry, options = {}) {
  const manifest = readJson(path.join(packagePath, 'package.json'));

  assertPackagePlatform(manifest, options);

  if (manifest.name !== entry.package || manifest.version !== entry.version) {
    throw new Error(`Prepared subapp package identity does not match: ${entry.id}@${entry.version}`);
  }

  const runnable = resolveRunnablePackage(packagePath, entry.id, manifest);

  if (!hasRunnableEntries(runnable)) {
    throw new Error(`Prepared subapp runtime is incomplete: ${entry.id}@${entry.version}`);
  }

  return { manifest, runnable };
}

function portablePackageStatus(packagePath, manifest, options = {}) {
  const declaration = isObject(manifest.ailyPortable) ? manifest.ailyPortable : null;
  const scripts = isObject(manifest.scripts) ? manifest.scripts : {};

  if (['preinstall', 'install', 'postinstall'].some(name => typeof scripts[name] === 'string' && scripts[name].trim())) {
    return { portable: false, reason: 'package has install lifecycle scripts' };
  }

  const dependencies = {
    ...(isObject(manifest.dependencies) ? manifest.dependencies : {}),
    ...(isObject(manifest.optionalDependencies) ? manifest.optionalDependencies : {}),
    ...(isObject(manifest.peerDependencies) ? manifest.peerDependencies : {}),
  };

  const bundled = new Set([
    ...(Array.isArray(manifest.bundledDependencies) ? manifest.bundledDependencies : []),
    ...(Array.isArray(manifest.bundleDependencies) ? manifest.bundleDependencies : []),
  ]);

  // Aily Coder Editor 0.1.6/0.1.7 were already published as complete runtime
  // bundles before the portable marker became mandatory. Keep this narrowly
  // scoped compatibility path so those immutable packages are not sent through
  // npm after extraction. Generic unmarked packages still use legacy npm.
  if (!declaration || declaration.version !== 1) {
    const isSelfContainedCoder = manifest.name === BUNDLED_CODER_PACKAGE
      && manifest.ailySubapp?.id === BUNDLED_CODER_ID
      && ['0.1.6', '0.1.7'].includes(manifest.version)
      && ['darwin', 'win32', 'linux'].includes(options.platform || process.platform)
      && ['arm64', 'x64'].includes(options.arch || process.arch)
      && Object.keys(dependencies).length === 0
      && fs.existsSync(path.join(packagePath, 'runtime', 'index.js'));

    return isSelfContainedCoder
      ? { portable: true, compatibility: 'aily-coder-editor-pre-portable-marker' }
      : { portable: false, reason: 'missing ailyPortable v1' };
  }

  const platform = options.platform || process.platform;
  const architecture = options.arch || process.arch;

  if (Array.isArray(declaration.platforms) && !declaration.platforms.includes(platform)) {
    throw new Error(`Subapp package does not support ${platform}`);
  }

  if (Array.isArray(declaration.architectures) && !declaration.architectures.includes(architecture)) {
    throw new Error(`Subapp package does not support ${architecture}`);
  }

  for (const dependency of Object.keys(dependencies)) {
    if (!bundled.has(dependency)
      || !fs.existsSync(path.join(packagePath, 'node_modules', ...dependency.split('/'), 'package.json'))) {
      return { portable: false, reason: `dependency is not bundled: ${dependency}` };
    }
  }

  return { portable: true };
}

function readPreparedVersion(rootDir, entry, options = {}) {
  const prepared = versions.readPrepared(rootDir, entry);

  if (!prepared) return null;

  validatePreparedPackage(prepared.packagePath, entry, options);

  const expected = entry.distribution
    ? { tarball: entry.distribution.tarballUrl, integrity: entry.distribution.tarballIntegrity } : entry.dist;

  if (expected && (prepared.integrity !== expected.integrity
    || prepared.distribution?.tarball !== expected.tarball)) {
    throw new Error(`Prepared subapp distribution does not match: ${entry.id}@${entry.version}`);
  }

  return prepared;
}

async function prepareVersionPackage(rootDir, entry, npmRunner, options = {}) {
  if (!acceptsRelease(entry.version, options.betaHost)) {
    throw fault('SUBAPP_RELEASE_NOT_ALLOWED', 'Subapp version is outside the host release channel');
  }

  entry = selectSubappPlatformEntry(entry, options);

  if (!entry) throw new Error(`Subapp has no distribution for ${options.platform || process.platform}-${options.arch || process.arch}`);

  const trusted = trustedPackageDistribution(entry, options);
  const key = operationKey(rootDir, entry.id);

  if (pendingUninstalls.has(key)) throw fault('SUBAPP_UNINSTALLING', `Subapp uninstall is in progress: ${entry.id}`);

  const controller = new AbortController();
  const parentSignal = options.signal;
  const abort = () => controller.abort(parentSignal.reason);

  parentSignal?.addEventListener('abort', abort, { once: true });

  if (parentSignal?.aborted) abort();

  const controllers = preparationControllers.get(key) || new Set();

  controllers.add(controller);
  preparationControllers.set(key, controllers);

  options = { ...options, signal: controller.signal };

  const lockRoot = path.join(rootDir, 'store', '.locks', versions.storeKeyForPackage(entry.package));
  let release;
  let candidate;
  let published = false;
  let processClosed;
  let failure;

  try {
    release = await waitForUpdateLock(lockRoot, options);

    options.signal.throwIfAborted();

    if (versions.isUninstalling(rootDir, entry)) {
      throw new Error(`Subapp uninstall is still being completed: ${entry.id}`);
    }

    if (!options.reinstall) {
      try {
        const existing = readPreparedVersion(rootDir, entry, options);

        if (existing) return existing;
      } catch {
        // Repair into a new generation; never overwrite files a running process may hold.
      }
    }

    candidate = versions.createCandidate(rootDir, entry);

    const tracker = options.progressTracker;
    const bundle = options.bundledCoderFallback;

    const distribution = trusted
      ? { tarball: trusted.tarballUrl, integrity: trusted.tarballIntegrity }
      : bundle ? null : (entry.dist || options.distribution || await resolvePackageDistribution(entry, npmRunner, options));

    const source = bundle?.tarballPath || options.tarballPath;
    let tarball = candidate.tarball;

    if (source) {
      await fs.promises.copyFile(source, tarball);
    } else {
      tarball = await versions.prepareDownload(candidate, entry, distribution.integrity);

      await (options.downloadFile || downloadFileWithProgress)(
        distribution.tarball, tarball, percent => tracker?.setDownload(percent),
        { ...options, resumeIntegrity: distribution.integrity },
      );
    }

    tracker?.setDownload(100);

    try {
      if (trusted) await verifyDownloadedSubappDistribution({
        entry, indexUrl: options.indexUrl, policies: options.releaseTrustPolicies, tarballPath: tarball,
        platform: options.platform, arch: options.arch,
      });

      await extractNpmTarballInBackground(tarball, candidate.source, {
        integrity: bundle?.integrity || distribution.integrity,
        onProgress: percent => tracker?.setExtract(percent),
        signal: options.signal,
        timeoutMs: options.extractTimeoutMs,
      });
    } finally {
      // A crash during extraction leaves a resumable file. On normal completion
      // or verification failure the candidate owns the archive and its cleanup.
      if (!source) await fs.promises.rename(tarball, candidate.tarball);
    }

    let { manifest } = validatePreparedPackage(candidate.source, entry, options);
    let portability = portablePackageStatus(candidate.source, manifest, options);

    if (bundle && !portability.portable) {
      // The application-owned offline fallback is validated as a self-contained artifact below.
      portability = { portable: true, bundledFallback: true };
    }

    if (!portability.portable) {
      if (options.requirePortable) throw chatCompatibilityError();

      // Compatibility path for older npm packages: install dependencies and run lifecycle scripts
      // inside A/source. The shared legacy app project and B are never reified.
      const npmSource = fs.realpathSync(candidate.source);

      await npmRunner([
        'install', '--prefix', npmSource, '--omit=dev', '--no-audit', '--no-fund',
        '--foreground-scripts', '--cache', path.join(rootDir, 'store', versions.storeKeyForPackage(entry.package), 'download-cache', 'npm-cache'),
        '--prefer-offline',
      ], withProgressOutput({ ...options, cwd: npmSource }, tracker));

      ({ manifest } = validatePreparedPackage(candidate.source, entry, options));
    }

    if (bundle) {
      if (manifest.ailySubapp?.id !== entry.id
        || !fs.existsSync(path.join(candidate.source, 'runtime', 'index.js'))
        || Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies }).length) {
        throw new Error('Bundled aily Coder Editor is not a complete self-contained package');
      }
    }

    options.signal.throwIfAborted();

    if (versions.isUninstalling(rootDir, entry)) {
      throw new Error(`Subapp was uninstalled while preparing: ${entry.id}`);
    }

    await options.beforePublish?.(candidate.source);

    const prepared = await versions.publishCandidate(rootDir, entry, candidate, {
      distribution,
      integrity: bundle?.integrity || distribution?.integrity,
      installMode: portability.portable ? 'portable' : 'legacy-npm',
      replace: options.reinstall === true,
      retainPrevious: options.retainPrevious === true,
      replacementTransaction: options.replacementTransaction,
      renameAttempts: options.renameAttempts,
      sleep: options.sleep,
      validatePrepared: prepared => validatePreparedPackage(prepared.packagePath, entry, options),
    });

    published = true;

    tracker?.setExtract(100);

    return prepared;
  } catch (error) {
    processClosed = error.processClosed;
    failure = error;
  } finally {
    // Published generations are immutable, including when progress delivery throws.
    parentSignal?.removeEventListener('abort', abort);
    controllers.delete(controller);

    if (!controllers.size) preparationControllers.delete(key);

    const discardCandidate = async () => {
      if (candidate && !published) {
        await fs.promises.rm(candidate.project, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    };

    const cleanupFailed = error => console.warn('[subapp-manager] private staging cleanup failed:', error.message);

    if (processClosed && release) {
      // Retain the guard while a live npm process can write into the install tree.
      void processClosed.then(() => {
        release();

        return discardCandidate();
      }).catch(cleanupFailed);
    } else {
      release?.();
      // Failed candidates have unique paths. A slow deletion can finish after
      // preparation returns without delaying launches, updates or uninstall.
      void discardCandidate().catch(cleanupFailed);
    }
  }

  if (failure) throw failure;
}

function recordPreparedUpdate(updateRootDir, entry, prepared) {
  const record = {
    schemaVersion: UPDATE_SCHEMA_VERSION, id: entry.id, packageName: entry.package,
    version: entry.version, state: 'ready', phase: 'download', stagedAt: prepared.installedAt,
    entry, distribution: prepared.distribution, versionStore: true,
  };

  writeJsonAtomic(updateStatePath(updateRootDir, entry.id, entry.version), record);

  return record;
}

async function stageSubappUpdate(rootDir, updateRootDir, entry, npmRunner, options = {}) {
  const installedState = readInstalledState(rootDir, entry);

  if (installedState.development || installedState.localNext) {
    throw new Error(`Local subapp cannot be updated: ${entry.id}`);
  }

  if (!installedState.installed || !hasUpdate(installedState.installedVersion, entry.version)) {
    throw new Error(`Subapp update is not available: ${entry.id}`);
  }

  const tracker = options.progressTracker;

  tracker?.start();

  try {
    const existing = readUpdateRecord(updateRootDir, entry);
    let stagedOptions = options;

    // Accept tarballs downloaded by old hosts, without depending on the old shared npm cache.
    if (existing) {
      try {
        const paths = verifyStagedAssets(updateRootDir, existing, rootDir);

        stagedOptions = { ...options, tarballPath: paths.package, distribution: existing.distribution };
      } catch { /* Re-download an incomplete legacy cache. */ }
    }

    const prepared = await prepareVersionPackage(rootDir, entry, npmRunner, stagedOptions);
    const record = recordPreparedUpdate(updateRootDir, entry, prepared);

    tracker?.complete();

    return record;
  } catch (error) {
    if (error.code === 'SUBAPP_CANCELLED') throw error;

    const reported = explainKeptVersion(
      'download-update',
      installedState.installed ? installedState.installedVersion : null,
      false,
      error,
    );

    writeJsonAtomic(updateStatePath(updateRootDir, entry.id, entry.version), {
      schemaVersion: UPDATE_SCHEMA_VERSION, id: entry.id, packageName: entry.package,
      version: entry.version, state: 'failed', phase: 'download', entry,
      failedAt: new Date().toISOString(), error: reported.message || String(reported),
    });

    throw reported;
  }
}

async function waitForUpdateLock(directory, options = {}) {
  const deadline = options.waitUntilCancelled ? Infinity : performance.now() + duration(options.lockTimeoutMs, 120000);
  let release;

  while (true) {
    options.signal?.throwIfAborted();

    release = acquireUpdateLock(directory);

    if (release) break;

    const remaining = deadline - performance.now();

    if (remaining <= 0) throw fault('SUBAPP_LOCK_TIMEOUT', `Timed out waiting for subapp installation lock: ${directory}`);

    await sleep(Math.min(100, Math.max(1, remaining)));
  }

  return release;
}

function packageInstallFromTarballArgs(rootDir, tarballPath) {
  return [
    'install', '--prefix', rootDir, '--save-exact', '--omit=dev', '--no-audit', '--no-fund',
    '--foreground-scripts', tarballPath,
  ];
}

function withProgressOutput(options = {}, tracker) {
  return {
    ...options,
    onOutput: createProgressOutputHandler(tracker, options.onOutput),
  };
}

function sleep(ms, sleepImpl = globalThis.setTimeout) {
  return new Promise((resolve) => sleepImpl(resolve, ms));
}

function isBusyRenameError(error) {
  if (!error) return false;
  if (error.code === 'EBUSY' || error.errno === -4082) return true;

  const text = error.message || String(error);

  if (/\bEBUSY\b/i.test(text)) return true;

  // Windows 锁定文件时常表现为 EPERM + rename/rmdir/unlink
  if ((error.code === 'EPERM' || /\bEPERM\b/i.test(text))
    && /\b(rename|rmdir|unlink|rm)\b/i.test(text)) {
    return true;
  }

  return false;
}

function formatBusyRenameError(packagePath, cause) {
  const detail = packagePath ? `\n被占用目录: ${packagePath}` : '';

  const error = new Error(
    `子应用目录正在被占用，无法卸载/更新。请确认已关闭该子应用后重试。${detail}`,
  );

  error.code = 'EBUSY';
  error.cause = cause;

  return error;
}

function formatBusyCancelledError(packagePath) {
  const detail = packagePath ? `\n被占用目录: ${packagePath}` : '';

  const error = new Error(
    `子应用目录正在被占用，已取消强制关闭。${detail}`,
  );

  error.code = 'EBUSY_CANCELLED';

  return error;
}

function explainKeptVersion(action, previousVersion, switched, error) {
  if (!error || switched || !previousVersion) return error;
  if (!['install', 'update', 'install-update', 'download-update'].includes(action)) return error;
  if (error.code === 'SUBAPP_CANCELLED' || error.code === 'EBUSY_CANCELLED' || error.code === 'EBUSY') return error;
  if (error.requiresForceClose === true) return error;
  if (String(error.message || '').includes('仍可继续使用')) return error;

  const wrapped = new Error(`更新失败，当前版本 ${previousVersion} 仍可继续使用。\n${error.message}`);

  wrapped.code = error.code || 'SUBAPP_UPDATE_FAILED';
  wrapped.cause = error;
  wrapped.keepsPreviousVersion = true;

  return wrapped;
}

function formatBusyNeedsForceError(packagePath, holders = [], cause) {
  const detail = packagePath ? `\n被占用目录: ${packagePath}` : '';

  const error = new Error(
    `子应用目录正在被占用，需要强制关闭相关进程后重试。${detail}`,
  );

  error.code = 'EBUSY';
  error.requiresForceClose = true;
  error.packagePath = packagePath || '';
  error.holders = Array.isArray(holders) ? holders : [];
  error.cause = cause;

  return error;
}

function getDefaultBusyDialogStrings() {
  return {
    BUSY_TITLE: 'Subapp directory is in use',
    BUSY_MESSAGE: 'Related processes are locking the install directory. Force close them to continue uninstall/update?',
    BUSY_UNKNOWN_HOLDERS: 'No specific process was identified; related child-tool processes will still be stopped.',
    FORCE_CLOSE_CONTINUE: 'Force close and continue',
    CANCEL: 'Cancel',
  };
}

function getSubappBusyDialogStrings(options = {}) {
  const defaults = getDefaultBusyDialogStrings();

  if (typeof options.getBusyDialogStrings === 'function') {
    try {
      return { ...defaults, ...options.getBusyDialogStrings() };
    } catch (error) {
      console.warn('[subapp-manager] getBusyDialogStrings failed:', error.message || error);
    }
  }

  return defaults;
}

function readProcessCommands(platform = process.platform) {
  const windows = platform === 'win32';
  const command = windows ? 'powershell.exe' : 'ps';

  const args = windows
    ? ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress']
    : ['-ww', '-axo', 'pid=,command='];

  return new Promise((resolve, reject) => {
    execFile(command, args, { windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(error);

      try {
        const rows = windows
          ? [JSON.parse(stdout || '[]')].flat().map(row => ({ pid: row.ProcessId, command: row.CommandLine || '' }))

          : stdout.trim().split('\n').map(line => {
            const match = line.trim().match(/^(\d+)\s+(.*)$/);

            return { pid: Number(match?.[1]), command: match?.[2] || '' };
          });

        resolve(rows.filter(row => Number(row.pid) !== process.pid).map(row => row.command));
      } catch (parseError) {
        reject(parseError);
      }
    });
  });
}

// Inventory failures defer destructive cleanup. They must never be interpreted as idle.
async function hasProcessesUsingPackagePath(packagePath, platform = process.platform) {
  try {
    const commands = await readProcessCommands(platform);
    const needle = path.resolve(packagePath);

    return commands.some(command => platform === 'win32'
      ? command.toLowerCase().includes(needle.toLowerCase()) : command.includes(needle));
  } catch {
    return true;
  }
}

function listProcessesUsingPath(packagePath, options = {}) {
  const platform = options.platform || process.platform;

  if (!packagePath) return Promise.resolve([]);

  if (platform !== 'win32') {
    const execFileImpl = options.execFileImpl || execFile;
    const needle = path.posix.isAbsolute(packagePath) ? path.posix.resolve(packagePath) : path.resolve(packagePath);

    return new Promise((resolve) => {
      execFileImpl(
        'ps',
        ['-ww', '-axo', 'pid=,command='],
        { windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
        (error, stdout) => {
          if (error) {
            console.warn('[subapp-manager] listProcessesUsingPath failed:', error.message || error);
            resolve([]);

            return;
          }

          const selfPid = process.pid;

          resolve(String(stdout || '').trim().split('\n').flatMap((line) => {
            const match = line.trim().match(/^(\d+)\s+(.*)$/);
            const pid = Number(match?.[1]);
            const commandLine = match?.[2] || '';

            if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid || !commandLine.includes(needle)) {
              return [];
            }

            const executable = commandLine.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/)?.slice(1).find(Boolean) || '';

            return [{
              pid,
              name: path.posix.basename(executable) || 'unknown',
              commandLine,
              source: 'command-line',
            }];
          }));
        },
      );
    });
  }

  const execFileImpl = options.execFileImpl || execFile;
  const needle = path.resolve(packagePath).toLowerCase();

  return new Promise((resolve) => {
    // Do not embed the target path in the inventory command: the scanner and
    // its shell would match themselves and falsely block an idle uninstall.
    execFileImpl(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress'],
      { windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          console.warn('[subapp-manager] listProcessesUsingPath failed:', error.message || error);
          resolve([]);

          return;
        }

        const text = String(stdout || '').trim();

        if (!text) {
          resolve([]);

          return;
        }

        try {
          const parsed = JSON.parse(text);
          const rows = Array.isArray(parsed) ? parsed : [parsed];
          const selfPid = process.pid;

          resolve(rows
            .map((row) => ({
              pid: Number.parseInt(row?.ProcessId, 10),
              name: String(row?.Name || '').trim() || 'unknown',
              commandLine: String(row?.CommandLine || ''),
              source: 'command-line',
            }))
            .filter((row) => Number.isInteger(row.pid) && row.pid > 0 && row.pid !== selfPid
              && row.commandLine.toLowerCase().includes(needle)));
        } catch (parseError) {
          console.warn('[subapp-manager] listProcessesUsingPath parse failed:', parseError.message || parseError);
          resolve([]);
        }
      },
    );
  });
}

async function collectBusyHolders(packagePath, entry, options = {}) {
  const holders = [];
  const seen = new Set();

  const pushHolder = (holder) => {
    if (!holder) return;

    const key = Number.isInteger(holder.pid) && holder.pid > 0
      ? `pid:${holder.pid}`
      : `name:${holder.name || ''}:${holder.toolId || ''}`;

    if (seen.has(key)) return;

    seen.add(key);
    holders.push(holder);
  };

  if (typeof options.listChildToolHolders === 'function' && entry?.id) {
    try {
      const sessionHolders = await options.listChildToolHolders(entry.id);

      for (const holder of Array.isArray(sessionHolders) ? sessionHolders : []) {
        pushHolder(holder);
      }
    } catch (error) {
      console.warn('[subapp-manager] listChildToolHolders failed:', error.message || error);
    }
  }

  const processHolders = typeof options.listBusyHolders === 'function'
    ? await options.listBusyHolders(packagePath)
    : await listProcessesUsingPath(packagePath, options);

  for (const holder of Array.isArray(processHolders) ? processHolders : []) {
    pushHolder(holder);
  }

  return holders;
}

async function createDefaultPromptBusyForceClose(context = {}) {
  const {
    packagePath,
    holders = [],
    getMainWindow = () => null,
    strings = getDefaultBusyDialogStrings(),
    dialogImpl,
  } = context;

  let dialog = dialogImpl;

  if (!dialog) {
    try {
      ({ dialog } = require('electron'));
    } catch (_) {
      return false;
    }
  }

  const holderLines = holders.length
    ? holders.map((holder) => {
      const pidText = Number.isInteger(holder.pid) ? `PID ${holder.pid}` : 'PID ?';

      return `${pidText}: ${holder.name || holder.toolId || 'unknown'}`;
    }).join('\n')
    : strings.BUSY_UNKNOWN_HOLDERS;

  const parentWindow = typeof getMainWindow === 'function' ? getMainWindow() : null;

  const { response } = await dialog.showMessageBox(parentWindow || undefined, {
    type: 'warning',
    title: strings.BUSY_TITLE,
    message: strings.BUSY_TITLE,
    detail: `${strings.BUSY_MESSAGE}\n\n${holderLines}\n\n${packagePath || ''}`.trim(),
    buttons: [strings.CANCEL, strings.FORCE_CLOSE_CONTINUE],
    defaultId: 1,
    cancelId: 0,
    noLink: true,
  });

  return response === 1;
}

async function forceCloseBusyHolders(packagePath, entry, holders, options = {}) {
  if (typeof options.forceStopChildToolByCatalogId === 'function' && entry?.id) {
    try {
      await options.forceStopChildToolByCatalogId(entry.id);
    } catch (error) {
      console.warn('[subapp-manager] forceStopChildToolByCatalogId failed:', error.message || error);
    }
  }

  const killProcessTree = options.killProcessTree || killRegisteredProcessTree;

  const pids = Array.from(new Set(
    (Array.isArray(holders) ? holders : [])
      .map((holder) => holder?.pid)
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid),
  ));

  for (const pid of pids) {
    try {
      await killProcessTree(pid, `subapp-busy:${entry?.id || path.basename(packagePath || '')}`);
    } catch (error) {
      console.warn('[subapp-manager] killProcessTree failed:', error.message || error);
    }
  }
}

async function ensureVersionReplacementIsIdle(rootDir, entry, options = {}) {
  const target = path.join(
    rootDir,
    'store',
    versions.storeKeyForPackage(entry.package),
    entry.version,
  );

  if (!fs.existsSync(target)) return;

  const holders = await collectBusyHolders(target, entry, options);

  if (holders.length) {
    if (options.forceClose !== true) throw formatBusyNeedsForceError(target, holders);

    await forceCloseBusyHolders(target, entry, holders, options);

    const sleepImpl = options.sleep || sleep;

    await sleepImpl(Number.isFinite(options.forceCloseSettleMs) ? options.forceCloseSettleMs : 500);
  }

  const isBusy = options.hasProcessesUsingPath || hasProcessesUsingPackagePath;
  const sleepImpl = options.sleep || sleep;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (!await isBusy(target, options.platform || process.platform)) return;
    if (attempt < 3) await sleepImpl(100 * (attempt + 1));
  }

  throw formatBusyNeedsForceError(target, holders);
}

async function resolveBusyConflictAndRetry(operation, context = {}) {
  const {
    packagePath,
    entry,
    options = {},
    platform = options.platform || process.platform,
  } = context;

  if (platform !== 'win32') {
    throw context.error || formatBusyRenameError(packagePath);
  }

  if (options.busyForceAttempted) {
    throw context.error || formatBusyRenameError(packagePath);
  }

  const holders = await collectBusyHolders(packagePath, entry, options);
  // forceClose=true：由渲染层弹窗确认后传入，主进程直接强杀并重试（不再弹 Electron 原生框）。
  // 未带 forceClose 时抛给渲染层，用软件内 UI 提示。
  const shouldForceClose = options.forceClose === true;

  if (!shouldForceClose) {
    if (typeof options.promptBusyForceClose === 'function') {
      const proceed = await options.promptBusyForceClose({
        packagePath,
        holders,
        action: context.action,
        entry,
      });

      if (!proceed) {
        throw formatBusyCancelledError(packagePath);
      }
    } else {
      throw formatBusyNeedsForceError(packagePath, holders, context.error);
    }
  }

  await forceCloseBusyHolders(packagePath, entry, holders, options);

  const sleepImpl = options.sleep || sleep;

  await sleepImpl(Number.isFinite(options.forceCloseSettleMs) ? options.forceCloseSettleMs : 500);

  return operation({ ...options, busyForceAttempted: true, forceClose: true });
}

async function renameWithBusyRetry(src, dest, options = {}) {
  const retries = Number.isInteger(options.retries) ? options.retries : 4;
  const baseDelayMs = Number.isFinite(options.baseDelayMs) ? options.baseDelayMs : 500;
  const sleepImpl = options.sleep || sleep;
  let lastError;

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      if (options.renameAsync) await options.renameAsync(src, dest);
      else fs.renameSync(src, dest);

      return;
    } catch (error) {
      lastError = error;

      if (attempt <= retries && isBusyRenameError(error)) {
        await sleepImpl(baseDelayMs * attempt);

        continue;
      }

      throw isBusyRenameError(error) ? formatBusyRenameError(src, error) : error;
    }
  }

  throw formatBusyRenameError(src, lastError);
}

function removePackageFromRootManifests(rootDir, packageName) {
  for (const name of ['package.json', 'package-lock.json']) {
    const file = path.join(rootDir, name);

    if (!fs.existsSync(file)) continue;

    const manifest = readJson(file);
    let changed = false;

    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      if (isObject(manifest[field]) && Object.prototype.hasOwnProperty.call(manifest[field], packageName)) {
        delete manifest[field][packageName];
        changed = true;
      }
    }

    if (name === 'package-lock.json') {
      if (isObject(manifest.packages?.[''])) {
        for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
          if (isObject(manifest.packages[''][field])
            && Object.prototype.hasOwnProperty.call(manifest.packages[''][field], packageName)) {
            delete manifest.packages[''][field][packageName];
            changed = true;
          }
        }
      }

      const packageKey = `node_modules/${packageName}`;

      if (isObject(manifest.packages) && Object.prototype.hasOwnProperty.call(manifest.packages, packageKey)) {
        delete manifest.packages[packageKey];
        changed = true;
      }
    }

    if (changed) writeJsonAtomic(file, manifest);
  }
}

function assertSubappUninstallComplete(rootDir, entry, paths) {
  const residuals = paths
    .filter(target => fs.lstatSync(target, { throwIfNoEntry: false }))
    .map(target => path.resolve(target));

  const packageKey = `node_modules/${entry.package}`;

  for (const name of ['package.json', 'package-lock.json']) {
    const file = path.join(rootDir, name);

    if (!fs.existsSync(file)) continue;

    const manifest = readJson(file);

    const declared = ['dependencies', 'devDependencies', 'optionalDependencies']
      .some(field => isObject(manifest[field])
        && Object.prototype.hasOwnProperty.call(manifest[field], entry.package));

    const rootDeclared = ['dependencies', 'devDependencies', 'optionalDependencies']
      .some(field => isObject(manifest.packages?.['']?.[field])
        && Object.prototype.hasOwnProperty.call(manifest.packages[''][field], entry.package));

    const packageLocked = isObject(manifest.packages)
      && Object.prototype.hasOwnProperty.call(manifest.packages, packageKey);

    if (declared || rootDeclared || packageLocked) residuals.push(path.resolve(file));
  }

  if (!residuals.length) return;

  const error = new Error(
    `Subapp uninstall is incomplete; all installed versions and legacy compatibility files must be removed: ${entry.id}\n`
      + residuals.join('\n'),
  );

  error.code = 'SUBAPP_UNINSTALL_INCOMPLETE';
  error.residualPaths = residuals;

  throw error;
}

function declaredBinNames(packagePath, packageName) {
  try {
    const manifest = readJson(path.join(packagePath, 'package.json'));

    if (typeof manifest.bin === 'string') return [packageName.split('/').pop()];

    return isObject(manifest.bin) ? Object.keys(manifest.bin) : [];
  } catch {
    return [];
  }
}

function removeOwnedBinLinks(rootDir, packagePath, packageName, binNames) {
  const binRoot = path.join(rootDir, 'node_modules', '.bin');

  const packageNeedles = [
    path.resolve(packagePath).toLowerCase(),
    `node_modules/${packageName}`.toLowerCase(),
    `node_modules\\${packageName.replaceAll('/', '\\')}`.toLowerCase(),
  ];

  for (const binName of binNames) {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(binName)) continue;

    for (const suffix of ['', '.cmd', '.ps1']) {
      const link = path.join(binRoot, `${binName}${suffix}`);
      const stat = fs.lstatSync(link, { throwIfNoEntry: false });

      if (!stat) continue;

      let owned = false;

      try {
        const evidence = stat.isSymbolicLink()
          ? path.resolve(path.dirname(link), fs.readlinkSync(link)).toLowerCase()
          : stat.isFile() && stat.size <= 128 * 1024
            ? fs.readFileSync(link, 'utf8').toLowerCase()
            : '';

        owned = packageNeedles.some(needle => evidence.includes(needle));
      } catch { /* Preserve ambiguous shims owned by another package. */ }

      if (owned) fs.rmSync(link, { force: true });
    }
  }
}

function assertSubappCanBeUninstalled(id, options) {
  if (id === BUNDLED_CODER_ID && options.isCoderProjectOpen?.()) {
    const error = new Error('Close the current project before uninstalling aily Coder Editor.');

    error.code = 'SUBAPP_REQUIRED_BY_PROJECT';

    throw error;
  }
}

async function uninstallSubappVersions(rootDir, updateRootDir, entry, options = {}) {
  options = { ...options, lockTimeoutMs: duration(options.lockTimeoutMs, 15000) };
  const legacyPath = packagePathFor(rootDir, entry.package);
  const storeKey = versions.storeKeyForPackage(entry.package);
  const storeRoot = path.join(rootDir, 'store');
  const versionStoreRoot = path.join(storeRoot, storeKey);
  const lockDirectory = path.join(storeRoot, '.locks');
  const releasePreparation = await waitForUpdateLock(path.join(lockDirectory, storeKey), options);
  let marked = false, alreadyMarked = false, cleanupStarted = false;
  let deferredRelease = false;

  const select = async operation => {
    const release = await waitForUpdateLock(versions.selectionLockPath(rootDir, entry), options);

    try { return operation(); } finally { release(); }
  };

  const stop = async () => {
    if (typeof options.forceStopChildToolByCatalogId !== 'function') return;

    const stopped = await bounded(options.forceStopChildToolByCatalogId(entry.id),
      duration(options.stopTimeoutMs, 15000), 'SUBAPP_STOP_TIMEOUT', `Timed out stopping subapp: ${entry.id}`);

    if (stopped?.success === false && stopped.reason !== 'not-found') {
      throw new Error(`Unable to stop the running subapp before uninstalling: ${entry.id}`);
    }
  };

  try {
    assertSubappCanBeUninstalled(entry.id, options);

    const binNames = declaredBinNames(legacyPath, entry.package);

    await stop();

    await select(() => {
      assertSubappCanBeUninstalled(entry.id, options);

      try {
        alreadyMarked = versions.isUninstalling(rootDir, entry);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;

        const marker = fs.lstatSync(path.join(storeRoot, '.uninstalling', `${storeKey}.json`));

        if (!marker.isFile() || marker.isSymbolicLink() || marker.nlink !== 1) throw error;

        // An explicit retry can replace its damaged marker. If this attempt
        // also fails, the original attempt may already have removed files.
        alreadyMarked = true;
      }

      versions.beginUninstall(rootDir, entry);

      marked = true;
    });

    if (alreadyMarked && !fs.existsSync(legacyPath) && fs.existsSync(path.dirname(legacyPath))) {
      // The earlier attempt may have moved the legacy package before running
      // its shim cleanup. Recover the declared names from its detached tree.
      for (const name of fs.readdirSync(path.dirname(legacyPath))) {
        if (isRetiredUninstallName(legacyPath, name)) {
          binNames.push(...declaredBinNames(path.join(path.dirname(legacyPath), name), entry.package));
        }
      }
    }

    // A launch may have started before we wrote the marker. Check holders only
    // after new starts are fenced out, including processes still reporting ready.
    await stop();
    assertSubappCanBeUninstalled(entry.id, options);

    const targets = [legacyPath, versionStoreRoot];

    // Stopping, inspecting and deleting files does not hold the selection lock.
    for (const target of targets) {
      const holders = await bounded(collectBusyHolders(target, entry, options), 20000,
        'SUBAPP_INSPECT_TIMEOUT', `Timed out inspecting subapp processes: ${entry.id}`);

      if (holders.length) {
        assertSubappCanBeUninstalled(entry.id, options);

        if (options.forceClose !== true) throw formatBusyNeedsForceError(target, holders);

        await bounded(forceCloseBusyHolders(target, entry, holders, options), 30000,
          'SUBAPP_STOP_TIMEOUT', `Timed out stopping subapp holders: ${entry.id}`);
      }

      const busy = await bounded((options.hasProcessesUsingPath || hasProcessesUsingPackagePath)(target, options.platform || process.platform),
        duration(options.uninstallInspectTimeoutMs, 20000), 'SUBAPP_INSPECT_TIMEOUT', `Timed out inspecting subapp processes: ${entry.id}`);

      if (busy) {
        throw formatBusyNeedsForceError(target, holders);
      }
    }

    assertSubappCanBeUninstalled(entry.id, options);

    const updateCachePath = path.join(updateRootDir, validateId(entry.id));

    // Rename beside the source so even an uninstall spanning two volumes can
    // detach each tree atomically. A cleanup worker removes the detached trees.
    for (const target of [versionStoreRoot, updateCachePath, legacyPath]) {
      const retired = path.join(path.dirname(target), `${retiredUninstallPrefix(target)}${randomUUID()}`);
      // A cancelled download may still be removing its private staging tree.
      // Only the version store shares that tree. Never retry after the deadline.
      const retry = new AbortController();

      const removal = renameWithBusyRetry(target, retired, {
        renameAsync: fs.promises.rename,
        retries: target === versionStoreRoot ? 3 : 0,
        baseDelayMs: 100,
        sleep: ms => delay(ms, undefined, { signal: retry.signal }),
      }).then(() => true, error => {
        if (error.code === 'ENOENT') return false;

        throw error;
      });

      try {
        if (await bounded(removal, duration(options.uninstallCleanupTimeoutMs, 30000),
          'SUBAPP_UNINSTALL_CLEANUP_TIMEOUT', `Timed out moving subapp files: ${entry.id}`)) cleanupStarted = true;
      } catch (error) {
        if (error.code === 'SUBAPP_UNINSTALL_CLEANUP_TIMEOUT') {
          retry.abort();

          // Only this already-issued rename can still finish. Retain its guard
          // until completion so it cannot move a later installation.
          cleanupStarted = true;
          deferredRelease = true;

          void removal.then(releasePreparation, releasePreparation).catch(releaseError => {
            console.warn('[subapp-manager] deferred uninstall release failed:', releaseError.message);
          });
        }

        throw error;
      }
    }

    cleanupStarted = true;

    removeOwnedBinLinks(rootDir, legacyPath, entry.package, binNames);

    const releaseMetadata = await waitForUpdateLock(path.join(storeRoot, '.metadata-lock'), options);

    try {
      removePackageFromRootManifests(rootDir, entry.package);
      assertSubappUninstallComplete(rootDir, entry, [...targets, updateCachePath]);
      restoreCatalogAfterUninstall(rootDir, entry);
      versions.markManuallyUninstalled(rootDir, entry);
      versions.finishUninstall(rootDir, entry);
    } finally { releaseMetadata(); }
  } catch (error) {
    if (marked && !alreadyMarked && !cleanupStarted) {
      await select(() => versions.finishUninstall(rootDir, entry));
    }

    throw error;
  } finally { if (!deferredRelease) releasePreparation(); }
}

async function renamePackagePathWithForceClose(src, dest, entry, options = {}) {
  let nextOptions = options;
  const platform = options.platform || process.platform;

  // 用户已在 UI 确认强制关闭时，先释放占用再 rename，减少首轮 EBUSY。
  if (
    platform === 'win32'
    && options.forceClose === true
    && options.busyForceAttempted !== true
  ) {
    const holders = await collectBusyHolders(src, entry, options);

    await forceCloseBusyHolders(src, entry, holders, options);

    const sleepImpl = options.sleep || sleep;

    await sleepImpl(Number.isFinite(options.forceCloseSettleMs) ? options.forceCloseSettleMs : 500);

    nextOptions = { ...options, busyForceAttempted: true };
  }

  try {
    await renameWithBusyRetry(src, dest, {
      retries: nextOptions.renameRetries,
      baseDelayMs: nextOptions.renameRetryDelayMs,
      sleep: nextOptions.sleep,
    });
  } catch (error) {
    if (!isBusyRenameError(error)) throw error;

    await resolveBusyConflictAndRetry(
      async (retryOptions) => renameWithBusyRetry(src, dest, {
        retries: retryOptions.renameRetries,
        baseDelayMs: retryOptions.renameRetryDelayMs,
        sleep: retryOptions.sleep,
      }),
      {
        packagePath: src,
        entry,
        options: nextOptions,
        action: nextOptions.mutationAction,
        error,
      },
    );
  }
}

async function activateStagedSubappUpdate(rootDir, updateRootDir, entry, npmRunner, options = {}) {
  if (!acceptsRelease(entry.version, options.betaHost)) {
    throw fault('SUBAPP_RELEASE_NOT_ALLOWED', 'Subapp version is outside the host release channel');
  }

  let prepared = readPreparedVersion(rootDir, entry, options);

  if (!prepared) {
    const record = readUpdateRecord(updateRootDir, entry);

    if (!record) throw new Error(`Downloaded update is not available: ${entry.id}`);

    const paths = verifyStagedAssets(updateRootDir, record, rootDir);

    prepared = await prepareVersionPackage(rootDir, entry, npmRunner, {
      ...options, tarballPath: paths.package, distribution: record.distribution,
    });
  }

  const release = options.lockHeld ? () => {} : await waitForUpdateLock(versions.selectionLockPath(rootDir, entry), options);

  try {
    const installed = readInstalledState(rootDir, entry);

    if (installed.development || installed.localNext) {
      throw new Error(`Local subapp cannot be updated: ${entry.id}`);
    }

    if (installed.installed && semver.valid(installed.installedVersion)
      && semver.gt(installed.installedVersion, entry.version)) {
      return { id: entry.id, version: installed.installedVersion, status: 'current' };
    }

    await activatePreparedSubapp(rootDir, entry, prepared, options);
    options.progressTracker?.complete();

    return { id: entry.id, version: entry.version, status: 'installed' };
  } finally {
    release();
  }
}

function trustedPackageDistribution(entry, options) {
  if (entry.distribution && entry.distribution.platform !== `${options.platform || process.platform}-${options.arch || process.arch}`) {
    throw new SubappReleaseTrustError('Subapp signed distribution does not match the host platform.');
  }

  const required = requiresTrustedSubappDistribution(entry, options.indexUrl, options.releaseTrustPolicies, options);

  if (required && !entry.distribution) throw new SubappReleaseTrustError(`A signed distribution is required for ${entry.package}@${entry.version}.`);
  if (!required && entry.distribution) throw new SubappReleaseTrustError(`No trusted release policy matches ${entry.package}@${entry.version}.`);

  return required ? entry.distribution : null;
}

async function activatePreparedSubapp(rootDir, entry, prepared, options) {
  validatePreparedPackage(prepared.packagePath, entry, options);

  if (trustedPackageDistribution(entry, options)) await verifyDownloadedSubappDistribution({
    entry, indexUrl: options.indexUrl, policies: options.releaseTrustPolicies,
    tarballPath: path.join(prepared.project, 'package.tgz'),
    platform: options.platform, arch: options.arch,
  });

  // Version-store activation is an atomic pointer update. Check the candidate
  // first; failure leaves the previous active version and its runtime untouched.
  if (typeof options.verifyInstalledPackage === 'function') await options.verifyInstalledPackage({
    phase: 'candidate', rootDir, entry, packagePath: prepared.packagePath,
  });

  return versions.activate(rootDir, selectorFor(entry, prepared.version, options.buildProduct), prepared);
}

function resolveSubappHealthNodeExecutable(childPath = process.env.AILY_CHILD_PATH) {
  const candidate = require('./tools/managed-npm-cli').getChildNodeExecutable(childPath);

  if (!path.isAbsolute(candidate)) throw new Error('Bundled Node is required for Subapp startup health checks.');

  const executable = fs.realpathSync(candidate);

  if (!fs.statSync(executable).isFile()) throw new Error('Bundled Node health executable is not a regular file.');

  return executable;
}

async function verifyInstalledSubappStartup({
  packagePath,
  entry,
  phase,
  env = process.env,
  execPath = process.execPath,
  startupTimeoutMs = SUBAPP_HEALTH_STARTUP_TIMEOUT_MS,
  shutdownTimeoutMs = SUBAPP_HEALTH_SHUTDOWN_TIMEOUT_MS,
}) {
  const packageManifest = readJson(path.join(packagePath, 'package.json'));

  const mainEntry = resolvePackageRelativePath(
    packagePath,
    packageManifest.main || 'index.js',
    'subapp main entry',
  ).resolved;

  if (!fs.existsSync(mainEntry)) {
    throw new Error(`Subapp ${phase} health check main entry is missing.`);
  }

  const stderr = [];

  const child = spawn(execPath, [
    mainEntry,
    'serve',
    '--host', '127.0.0.1',
    '--port', '0',
  ], {
    cwd: packagePath,
    env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });

  child.stderr.on('data', (chunk) => appendBoundedOutput(stderr, chunk));

  try {
    const startup = await waitForSubappHealthStartup(
      child,
      stderr,
      startupTimeoutMs,
    );

    if (startup.event !== 'ready') {
      throw new Error(
        `Subapp ${phase} startup health check failed: ${publicStartupMessage(startup.data)}`,
      );
    }

    await stopSubappHealthProbe(child, startup.data, shutdownTimeoutMs);

    return {
      status: 'ready',
      phase,
      packageName: entry.package,
      packageVersion: packageManifest.version,
    };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');

      await waitForSubappHealthExit(child, shutdownTimeoutMs).catch(() => {
        child.kill('SIGKILL');
      });
    }
  }
}

function waitForSubappHealthStartup(child, stderr, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;

    const timeout = setTimeout(() => finish(new Error(
      `Subapp startup health check timed out: ${stderr.join('').trim()}`,
    )), timeoutMs);

    const finish = (error, value) => {
      if (settled) return;

      settled = true;

      clearTimeout(timeout);
      child.stdout.off('data', onData);
      child.off('exit', onExit);

      if (error) reject(error);
      else resolve(value);
    };

    const onData = (chunk) => {
      buffer += chunk.toString('utf8');

      if (Buffer.byteLength(buffer, 'utf8') > SUBAPP_HEALTH_OUTPUT_LIMIT) {
        finish(new Error('Subapp startup health output exceeded the allowed limit.'));

        return;
      }

      const lines = buffer.split(/\r?\n/);

      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim()) continue;

        let message;

        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }

        if (message?.event === 'ready' || message?.event === 'fatal') {
          finish(null, { event: message.event, data: message.data });

          return;
        }
      }
    };

    const onExit = (code, signal) => finish(new Error(
      `Subapp exited before startup health was reported (code=${code}, signal=${signal}): ${stderr.join('').trim()}`,
    ));

    child.stdout.on('data', onData);
    child.once('exit', onExit);
  });
}

async function stopSubappHealthProbe(child, readyData, timeoutMs) {
  const shutdownUrl = safeSubappShutdownUrl(readyData);

  if (shutdownUrl) {
    const response = await fetch(shutdownUrl.toString(), {
      method: 'POST',
      headers: { Origin: shutdownUrl.origin },
      signal: AbortSignal.timeout(Math.min(timeoutMs, 10000)),
    });

    if (!response.ok) {
      throw new Error(`Subapp startup health shutdown returned HTTP ${response.status}.`);
    }
  } else {
    child.kill('SIGTERM');
  }

  const exit = await waitForSubappHealthExit(child, timeoutMs);

  if (exit.code !== 0 && exit.signal === null) {
    throw new Error(`Subapp startup health process exited with code ${exit.code}.`);
  }
}

function waitForSubappHealthExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.off('exit', onExit);
      reject(new Error('Subapp startup health process did not stop in time.'));
    }, timeoutMs);

    const onExit = (code, signal) => {
      clearTimeout(timeout);
      resolve({ code, signal });
    };

    child.once('exit', onExit);
  });
}

function safeSubappShutdownUrl(readyData) {
  const baseValue = typeof readyData?.origin === 'string'
    ? readyData.origin
    : typeof readyData?.baseUrl === 'string'
      ? readyData.baseUrl
      : '';

  const shutdownValue = typeof readyData?.shutdownUrl === 'string'
    ? readyData.shutdownUrl
    : '';

  if (!baseValue || !shutdownValue) return null;

  try {
    const baseUrl = new URL(baseValue);
    const shutdownUrl = new URL(shutdownValue, baseUrl);

    if (
      baseUrl.protocol !== 'http:'
      || shutdownUrl.protocol !== 'http:'
      || shutdownUrl.origin !== baseUrl.origin
      || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(shutdownUrl.hostname)
    ) {
      return null;
    }

    return shutdownUrl;
  } catch {
    return null;
  }
}

function appendBoundedOutput(chunks, chunk) {
  chunks.push(chunk.toString('utf8'));

  while (Buffer.byteLength(chunks.join(''), 'utf8') > SUBAPP_HEALTH_OUTPUT_LIMIT) {
    chunks.shift();
  }
}

function publicStartupMessage(data) {
  const message = typeof data?.message === 'string' ? data.message.trim() : '';

  return message || 'runtime reported fatal';
}

function createSubappManager(options = {}) {
  const rootDir = resolveSubappRoot(options);

  const releaseTrustPolicies = normalizeSubappReleaseTrustPolicies(
    options.releaseTrustPolicies,
  );

  const betaProduct = options.betaHost && options.buildProduct;

  if (betaProduct && !['blockly', 'coder'].includes(betaProduct)) throw new Error('Invalid Beta product');

  const updateRootDir = betaProduct
    ? path.join(resolveSubappUpdateRoot(options), `.beta-${betaProduct}`) : resolveSubappUpdateRoot(options);

  try {
    subappBinRouter.ensureStableRouter(rootDir);
  } catch (error) {
    // Older child packages still resolve their direct MCP entry point. Keep the
    // host usable if the stable external launcher cannot be refreshed.
    console.warn('[subapp-manager] failed to install stable bin router:', error.message || error);
  }

  const updateOperations = new Map();
  const backgroundAttempts = new Set();
  const backgroundDownloads = new Map();
  let lastChatCompatibilityRefresh = null;
  let chatBetaAccess = false;
  let currentIndex = null;
  let currentMeta = null;
  let currentIndexUrl = null;
  let indexUrlGeneration = 0;
  let catalogRequest = 0;
  let appliedCatalogRequest = 0;
  let cleanupTimer = null;
  let cleanupRunning = false;
  const cleanupEntries = new Map();

  function scheduleVersionCleanup(index, delay = options.versionCleanupDelayMs ?? VERSION_CLEANUP_DELAY_MS) {
    if (!options.backgroundVersionCleanup) return;

    for (const [id, entry] of Object.entries(index)) {
      if (id !== 'dev') cleanupEntries.set(entry.package, entry);
    }

    if (!cleanupEntries.size || cleanupTimer || cleanupRunning) return;

    cleanupTimer = setTimeout(async () => {
      cleanupTimer = null;
      cleanupRunning = true;

      const batch = [...cleanupEntries.values()];

      cleanupEntries.clear();

      try {
        for (const entry of batch) {
          let retry;

          try {
            const key = operationKey(rootDir, entry.id);

            retry = await runSubappVersionCleanup(rootDir, entry, {
              ...options,
              updateRootDir,
              isBusy: () => pendingUninstalls.has(key) || mutationQueues.has(key)
                || preparationControllers.has(key)
                || [...backgroundDownloads.keys()].some(downloadKey => downloadKey.startsWith(`${entry.id}@`))
                || options.canMutateSharedTree?.() === false,
              isRunning: () => Boolean(options.listChildToolHolders?.(entry.id)?.length),
            });
          } catch {
            retry = true;
          }

          if (retry && !cleanupEntries.has(entry.package)) cleanupEntries.set(entry.package, entry);
        }
      } finally {
        cleanupRunning = false;

        scheduleVersionCleanup({}, options.versionCleanupRetryMs ?? VERSION_CLEANUP_RETRY_MS);
      }
    }, delay);

    cleanupTimer.unref();
  }

  function resolveIndexUrl() {
    const configuredIndexUrl = typeof options.getIndexUrl === 'function'
      ? options.getIndexUrl()
      : options.indexUrl || process.env.AILY_SUBAPP_INDEX_URL || DEFAULT_INDEX_URL;

    return requireText(configuredIndexUrl, 'subapp index URL');
  }

  async function loadIndex(strategy = 'network-first') {
    const loaded = await loadCatalogIndex(strategy);

    return { ...loaded, index: selectSubappPlatformIndex(loaded.index, options) };
  }

  async function loadCatalogIndex(strategy = 'network-first') {
    const bundle = readBundledCoderFallback(options);
    let loaded;

    try {
      // 首次启动不必等待网络，正常刷新仍会获取远端目录及更新信息。
      loaded = await loadConfiguredIndex(bundle && strategy === 'cache-first' ? 'cache-only' : strategy);
    } catch (error) {
      if (!bundle || !['cache-first', 'cache-only', 'network-first'].includes(strategy)) throw error;

      loaded = {
        index: {},
        meta: {
          indexUrl: resolveIndexUrl(), source: 'cache', fetchedAt: new Date().toISOString(),
          warning: strategy === 'network-first' ? error.message : null,
        },
      };
    }

    const index = bundle ? { [BUNDLED_CODER_ID]: bundle.entry, ...loaded.index } : loaded.index;

    if (betaProduct) {
      for (const [id, entry] of Object.entries(index)) {
        if (id !== 'dev') entry[BETA_PRODUCT] = betaProduct;
      }
    }

    scheduleVersionCleanup(index);

    return { ...loaded, index };
  }

  async function loadConfiguredIndex(strategy = 'network-first') {
    if (strategy !== 'network-first' && strategy !== 'cache-first' && strategy !== 'cache-only') {
      throw new Error(`Unsupported subapp catalog load strategy: ${strategy}`);
    }

    const indexUrl = resolveIndexUrl();

    if (currentIndexUrl !== indexUrl) {
      currentIndex = null;
      currentMeta = null;
      currentIndexUrl = indexUrl;
      indexUrlGeneration += 1;
    }

    const loadGeneration = indexUrlGeneration;

    if (currentIndex && strategy !== 'network-first') {
      return { index: currentIndex, meta: currentMeta };
    }

    let cacheError = null;
    let localIndex = null;

    try {
      localIndex = readDevelopmentIndexCache(rootDir, options.betaHost);
    } catch (error) {
      cacheError = error;
    }

    if (localIndex?.dev === true && strategy !== 'network-first') {
      currentIndex = localIndex;

      currentMeta = {
        indexUrl,
        source: 'cache',
        fetchedAt: new Date().toISOString(),
        warning: null,
      };

      return { index: localIndex, meta: currentMeta };
    }

    if (strategy !== 'network-first') {
      try {
        const cached = readIndexCache(rootDir, indexUrl, options.betaHost);

        if (cached) {
          currentIndex = cached;

          currentMeta = {
            indexUrl,
            source: 'cache',
            fetchedAt: new Date().toISOString(),
            warning: null,
          };

          return { index: cached, meta: currentMeta };
        }
      } catch (error) {
        cacheError = error;
      }

      if (strategy === 'cache-only') {
        throw cacheError || new Error('Subapp index cache is unavailable');
      }
    }

    const request = ++catalogRequest;

    try {
      const stableIndex = await fetchRemoteIndex(indexUrl, options.fetchImpl, options.betaHost);
      const registry = (options.env || process.env).AILY_NPM_REGISTRY;

      const remoteIndex = (options.betaHost || chatBetaAccess) && registry && !stableIndex.dev
        ? await withBetaReleases(stableIndex, registry, options.fetchImpl, !options.betaHost)
        : stableIndex;

      // A lagging Beta tag must not download an older Chat than cold launch selects.
      const chat = remoteIndex[CHAT_ID];

      if (options.betaHost && chat?.package === CHAT_PACKAGE && semver.prerelease(chat.version)?.[0] === 'beta') {
        const local = await newestVerifiedChat(chat, chat.version);

        if (local) remoteIndex[CHAT_ID] = { ...chat, version: local.prepared.version, dist: local.prepared.distribution };
      }

      if (
        loadGeneration !== indexUrlGeneration
        || currentIndexUrl !== indexUrl
        || resolveIndexUrl() !== indexUrl
      ) {
        return loadIndex(strategy);
      }

      if (request < appliedCatalogRequest && currentIndex) return { index: currentIndex, meta: currentMeta };

      const index = localIndex?.dev === true
        ? mergeDevelopmentLinkedEntries(rootDir, remoteIndex, localIndex)
        : remoteIndex;

      if (localIndex?.dev !== true) {
        // This cache is shared with stable Blockly and Coder.
        const shared = options.betaHost
          ? Object.fromEntries(Object.entries(stableIndex).filter(([id, item]) => id === 'dev' || acceptsRelease(item.version)))
          : stableIndex;

        writeIndexCache(rootDir, shared, indexUrl);
      }

      appliedCatalogRequest = request;
      currentIndex = index;
      currentMeta = { indexUrl, source: 'network', fetchedAt: new Date().toISOString(), warning: null };

      return { index, meta: currentMeta };
    } catch (error) {
      if (
        loadGeneration !== indexUrlGeneration
        || currentIndexUrl !== indexUrl
        || resolveIndexUrl() !== indexUrl
      ) {
        return loadIndex(strategy);
      }

      if (request < appliedCatalogRequest && currentIndex) return { index: currentIndex, meta: currentMeta };

      if (localIndex?.dev === true) {
        currentIndex = localIndex;

        currentMeta = {
          indexUrl,
          source: 'cache',
          fetchedAt: new Date().toISOString(),
          warning: error.message,
        };

        return { index: localIndex, meta: currentMeta };
      }

      let cached = null;

      try {
        cached = readIndexCache(rootDir, indexUrl, options.betaHost);
      } catch (readError) {
        cacheError = readError;
      }

      if (!cached) throw error;

      currentIndex = cached;

      currentMeta = {
        indexUrl,
        source: 'cache',
        fetchedAt: new Date().toISOString(),
        warning: error.message,
      };

      return { index: cached, meta: currentMeta };
    }
  }

  async function list(payload = {}) {
    const strategy = typeof payload.strategy === 'string'
      ? payload.strategy
      : payload.refresh === true
        ? 'network-first'
        : 'cache-first';

    const { index, meta } = await loadIndex(strategy);

    scheduleBackgroundUpdates(index, meta);

    const state = createCatalogState(rootDir, index, payload.locale || 'en', {
      ...meta,
      updateRootDir,
      updateOperations,
      platform: options.platform,
      arch: options.arch,
    });

    for (const item of state.apps) {
      if ((options.betaHost || chatBetaAccess) && item.id === CHAT_ID) item.betaAllowed = true;

      const runningConfig = options.getRunningSubappConfig?.(item.id);

      if (!runningConfig
        || (runningConfig.env?.AILY_SUBAPP_SOURCE !== 'development'
          && runningConfig.version !== item.installedVersion && !acceptsRelease(runningConfig.version, item.betaAllowed || options.betaHost))
        || (runningConfig.catalogId && runningConfig.catalogId !== item.id)
        || (runningConfig.id && runningConfig.id !== item.toolId)
        || (runningConfig.packageName && runningConfig.packageName !== item.packageName)) continue;

      item.config = runningConfig;

      // Keep the disk selection for installation and recovery. A live release
      // can already satisfy the catalog even when that selection is older.
      if (runningConfig.env?.AILY_SUBAPP_SOURCE === 'development'
        || (item.id === CHAT_ID && options.requireBlocklyChatCompatibility
          && (!runningConfig.blocklyChatFingerprint || runningConfig.blocklyChatFingerprint.development))) continue;

      if (semver.valid(runningConfig.version) && semver.valid(item.availableVersion)
        && semver.gte(runningConfig.version, item.availableVersion)) {
        item.updateAvailable = false;
        item.updateStatus = { state: 'current', targetVersion: item.availableVersion };
      }
    }

    return state;
  }

  function diagnostics() {
    // Read local installation selection only: feedback must never fetch, install or activate updates.
    const entry = { id: 'aily-chat', package: '@aily-project/subapp-aily-chat', version: '0.0.0',
      namespace: 'AILY_CHAT', titleKey: 'AILY_CHAT.NAME', app: {} };

    const selected = readInstalledState(rootDir, entry);
    const running = options.getRunningSubappConfig?.(entry.id);

    return {
      ailyChat: {
        installed: selected.installed,
        installedVersion: selected.installed ? selected.installedVersion : null,
        selectedVersion: selected.config?.version || null,
        selectedSource: selected.config?.env?.AILY_SUBAPP_SOURCE || null,
        running: Boolean(running),
        runningVersion: running?.version || null,
        runningSource: running?.env?.AILY_SUBAPP_SOURCE || null,
      },
    };
  }

  function acceptsChat(version) {
    const optedIn = chatBetaAccess && currentIndex?.[CHAT_ID]?.version === version;

    return acceptsRelease(version, options.betaHost || optedIn);
  }

  async function setChatBetaAccess(enabled) {
    if (options.betaHost) return;

    const chat = currentIndex?.[CHAT_ID];

    if (enabled !== chatBetaAccess) {
      chatBetaAccess = enabled;
      currentIndex = null;
      currentMeta = null;
      indexUrlGeneration++;
    } else if (!enabled) {
      return;
    }

    if (chat) backgroundAttempts.delete(updateKey(chat));

    await list({ refresh: enabled });
    notifyChanged('chat-channel', CHAT_ID);
  }

  function updateKey(entry) {
    return `${entry.id}@${entry.version}`;
  }

  function assertNotUninstalling(id, entry = null) {
    if ((pendingUninstalls.get(operationKey(rootDir, id)) || 0) <= 0
      && (!entry || !versions.isUninstalling(rootDir, entry))) {
      return;
    }

    const error = new Error(`Subapp uninstall is in progress: ${id}`);

    error.code = 'SUBAPP_UNINSTALLING';

    throw error;
  }

  function progressHandler(entry, state, externalHandler) {
    return (progress) => {
      const percent = progress.action === 'download-update'
        ? clampProgress(progress.phase === 'extract'
          ? progress.extractProgress
          : progress.downloadProgress)
        : clampProgress(progress.percent);

      updateOperations.set(updateKey(entry), {
        version: entry.version,
        state,
        progress: percent,
        phase: progress.phase,
        ...(progress.error ? { error: progress.error } : {}),
      });

      if (typeof externalHandler === 'function') {
        externalHandler({ ...progress, percent });
      }
    };
  }

  function notifyChanged(action, id) {
    if (typeof options.onChanged === 'function') options.onChanged({ action, id });
  }

  async function downloadUpdateEntry(entry, payload = {}) {
    assertNotUninstalling(entry.id, entry);

    const key = updateKey(entry);
    const existingDownload = backgroundDownloads.get(key);

    if (existingDownload) return existingDownload;

    const onProgress = typeof payload.onProgress === 'function'
      ? payload.onProgress
      : options.onProgress;

    const tracker = createMutationProgressTracker({
      id: entry.id,
      action: 'download-update',
      onProgress: progressHandler(entry, 'downloading', onProgress),
    });

    const operation = stageSubappUpdate(
      rootDir,
      updateRootDir,
      entry,
      options.runNpm || runNpm,
      {
        ...options,
        indexUrl: resolveIndexUrl(),
        releaseTrustPolicies,
        progressTracker: tracker,
        betaHost: options.betaHost || (entry.id === CHAT_ID && entry.package === CHAT_PACKAGE && chatBetaAccess),
      },
    ).then((record) => {
      updateOperations.delete(key);
      scheduleVersionCleanup({ [entry.id]: currentIndex?.[entry.id] ?? entry });
      notifyChanged('download-update', entry.id);

      return record;
    }).catch((error) => {
      updateOperations.set(key, {
        version: entry.version,
        state: 'failed',
        progress: tracker.percent,
        error: error.message || String(error),
      });

      if (typeof onProgress === 'function') {
        onProgress({
          id: entry.id,
          action: 'download-update',
          phase: 'error',
          percent: tracker.percent,
          error: error.message || String(error),
        });
      }

      notifyChanged('download-update', entry.id);

      throw error;
    }).finally(() => {
      backgroundDownloads.delete(key);
    });

    backgroundDownloads.set(key, operation);

    return operation;
  }

  function scheduleBackgroundUpdates(index, meta) {
    if (meta.source !== 'network' || index.dev === true) return;

    for (const [id, entry] of Object.entries(index)) {
      if (id === 'dev' || entry.app.enabled === false) continue;

      const refreshBlocklyChat = options.requireBlocklyChatCompatibility && id === CHAT_ID
        && lastChatCompatibilityRefresh !== meta && supportsChatStartup(entry.compatibility);

      if (!entry.update && !refreshBlocklyChat) continue;

      const installedState = readInstalledState(rootDir, entry);

      if (
        pendingUninstalls.has(operationKey(rootDir, entry.id))
        || !installedState.installed
        || installedState.development
        || installedState.localNext
      ) {
        continue;
      }

      if (refreshBlocklyChat) {
        void prepareBlocklyChat(entry, installedState, true, meta, true).catch(error => {
          console.warn('[subapp-manager] compatible Chat refresh deferred:', error.message || error);
        });
      }

      if (!entry.update || !hasUpdate(installedState.installedVersion, entry.version)) continue;

      const key = updateKey(entry);
      const status = readSubappUpdateStatus(updateRootDir, entry, installedState, null, rootDir, options);

      if (betaProduct && id === CHAT_ID && isBeta(entry.version) && status.state === 'ready') {
        // A matching package may have been downloaded by the other product.
        // Remember this host's catalog approval for offline launches too.
        const record = readUpdateRecord(updateRootDir, entry);

        if (record?.state === 'ready' && record.distribution?.integrity === entry.dist?.integrity) continue;

        try {
          const prepared = readPreparedVersion(rootDir, entry, options);

          if (prepared?.distribution) recordPreparedUpdate(updateRootDir, entry, prepared);
        } catch (error) {
          console.warn('[subapp-manager] could not record shared Chat preview:', error.message);
        }

        continue;
      }

      const canDownload = status.state === 'available'
        || (status.state === 'failed' && status.ready !== true);

      if (!canDownload || backgroundAttempts.has(key)) continue;

      backgroundAttempts.add(key);

      void downloadUpdateEntry(entry).catch((error) => {
        console.warn('[subapp-manager] background update download failed:', error.message || error);
      });
    }
  }

  function enqueueMutation(id, operation) {
    const key = operationKey(rootDir, id);
    const previous = mutationQueues.get(key) || Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);

    const queued = next.then(() => undefined, () => undefined).finally(() => {
      if (mutationQueues.get(key) === queued) mutationQueues.delete(key);
    });

    mutationQueues.set(key, queued);

    return next;
  }

  const sameChatInstall = (a, b) => a.packagePath === b.packagePath && a.integrity === b.integrity
    && a.installedVersion === b.installedVersion;

  const currentChatCatalog = meta => currentMeta === meta && meta.indexUrl === resolveIndexUrl();

  // The cached catalog can lag behind a completed download or already name a
  // release that isn't on disk yet. Both hosts consider ready releases newest first.
  function newerPreparedChatReleases(entry, installedVersion) {
    return versions.listPreparedReleases(rootDir, entry).filter(prepared => {
      // A shared package is runnable only after this product has seen the
      // release in its catalog or has its own completed download receipt.
      if (betaProduct && isBeta(prepared.version) && entry.version !== prepared.version) {
        const record = readUpdateRecord(updateRootDir, { ...entry, version: prepared.version });

        if (record?.state !== 'ready' || record.distribution?.integrity !== prepared.integrity) return false;
      }

      return prepared.distribution && acceptsChat(prepared.version)
        && hasUpdate(installedVersion, prepared.version)
        && (prepared.version !== entry.version || !entry.dist || prepared.integrity === entry.dist.integrity);
    });
  }

  async function newestVerifiedChat(entry, version) {
    for (const prepared of newerPreparedChatReleases(entry, version)) {
      const config = await verifyPreparedBlocklyChat(entry, prepared);

      if (config) return { config, prepared };
    }

    return null;
  }

  async function verifyPreparedBlocklyChat(entry, prepared) {
    if (prepared.installMode !== 'portable') return null;

    const state = readInstalledState(rootDir, entry, prepared);
    const config = state.config;

    if (!state.installed || !config) return null;

    try {
      const manifest = readJson(path.join(config.packagePath, 'package.json'));

      if (!portablePackageStatus(config.packagePath, manifest, options).portable) return null;
    } catch {
      return null;
    }

    const fingerprint = await verifyBlocklyChatArtifact(config.packagePath, [config.entry, config.uiIndex]);

    return fingerprint ? {
      ...config,
      blocklyChatFingerprint: fingerprint,
      env: { ...config.env, AILY_SUBAPP_SOURCE: 'blockly-compatibility' },
    } : null;
  }

  async function prepareBlocklyChat(entry, installed, ordinaryCatalog, meta, background = false) {
    const eligible = candidate => candidate?.id === CHAT_ID && candidate.app?.enabled !== false
      && candidate.package === CHAT_PACKAGE && (installed.development || installed.localNext
        || acceptsChat(candidate.version));

    if (!eligible(entry) || installed.uninstalling) throw chatCompatibilityError();

    const check = async (state, compatibilityOverride = false) => {
      if (!state?.config) return null;

      try {
        const manifest = readJson(path.join(state.packagePath, 'package.json'));

        if (options.allowBlocklyChatDevelopment && state.development
          && manifest.name === CHAT_PACKAGE && supportsChatStartup(manifest.ailySubapp?.compatibility)) {
          return { ...state.config, blocklyChatFingerprint: { development: true } };
        }

        if (!portablePackageStatus(state.packagePath, manifest, options).portable) return null;
      } catch {
        return null;
      }

      const { entry, uiIndex, env } = state.config;
      const fingerprint = await verifyBlocklyChatArtifact(state.packagePath, [entry, uiIndex]);

      return fingerprint ? {
        ...state.config,
        blocklyChatFingerprint: fingerprint,
        // Its bundled MCP must match this Chat, not the unchanged global selector.
        ...(compatibilityOverride ? { env: { ...env, AILY_SUBAPP_SOURCE: 'blockly-compatibility' } } : {}),
      } : null;
    };

    const current = await check(installed);
    const regularInstall = ordinaryCatalog && !installed.development && !installed.localNext;

    if (current && !regularInstall) return { current };
    if (!installed.installed) throw chatCompatibilityError();

    let next = null;

    if (regularInstall && !background) {
      try {
        next = (await newestVerifiedChat(entry, installed.installedVersion))?.config;
      } catch (error) {
        console.warn('[subapp-manager] prepared Chat update deferred:', error.message || error);
      }
    }

    // This is only a Blockly launch override. Preserve the user's shared Coder
    // selection and all paths held by the original Runtime.
    const overrideRoot = path.join(rootDir, 'blockly-chat-compatibility');
    const cacheRoot = integrity => path.join(overrideRoot, createHash('sha256').update(integrity).digest('hex'));
    const indexUrl = meta.indexUrl;

    const stillCurrent = () => currentChatCatalog(meta)
      && !pendingUninstalls.has(operationKey(rootDir, CHAT_ID));

    const installStillCurrent = () => {
      if (!stillCurrent()) return false;

      const latest = readInstalledState(rootDir, entry);

      return latest.installed && sameChatInstall(installed, latest);
    };

    const cachedEntryPath = path.join(overrideRoot, createHash('sha256').update(indexUrl).digest('hex') + '.json');
    const predecessor = current?.blocklyChatFingerprint;
    const resolveDistribution = target => resolvePackageDistribution(target, options.runNpm || runNpm, options);

    const prepareReplacement = async (target, distribution) => {
      const prepared = await prepareVersionPackage(cacheRoot(distribution.integrity), target, options.runNpm || runNpm, {
        ...options, distribution, requirePortable: true,
        beforePublish: async source => {
          const { runnable } = validatePreparedPackage(source, target);

          if (!await verifyBlocklyChatArtifact(runnable.packagePath, [runnable.mainEntry, runnable.uiIndex])) {
            throw chatCompatibilityError();
          }
        },
      });

      if (prepared.integrity !== distribution.integrity) throw chatCompatibilityError();

      const compatible = await check(readInstalledState(rootDir, target, prepared), true);

      if (!compatible) throw chatCompatibilityError();

      if (installStillCurrent()) {
        writeJsonAtomic(cachedEntryPath, { ...target, dist: distribution, compatibilityPredecessor: predecessor });
      }

      return compatible;
    };

    let selected = current;
    let selectedIntegrity = installed.integrity;

    try {
      const cachedEntry = validateIndex({ [CHAT_ID]: readJson(cachedEntryPath) }, options.betaHost)[CHAT_ID];

      // A private replacement may supersede only the same shared artifact
      // that it was verified against. Do not override a later installation.
      const replacesCurrent = current && cachedEntry?.version === current.version
        && isDeepStrictEqual(cachedEntry.compatibilityPredecessor, predecessor)
        && (!entry.dist || entry.dist.integrity !== installed.integrity);

      if (eligible(cachedEntry) && cachedEntry.dist && (!current || replacesCurrent)) {
        const cached = readPreparedVersion(cacheRoot(cachedEntry.dist.integrity), cachedEntry);

        const compatible = cached?.integrity === cachedEntry.dist.integrity
          ? await check(readInstalledState(rootDir, cachedEntry, cached), true) : null;

        if (compatible && indexUrl === resolveIndexUrl()) {
          if (!isDeepStrictEqual(current?.blocklyChatFingerprint, compatible.blocklyChatFingerprint)) selected = compatible;

          selectedIntegrity = cached.integrity;
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.warn('[subapp-manager] cached compatible Chat could not be verified:', error.message || error);
      }
    }

    if (selected) {
      if (next && !semver.lt(next.version, selected.version)) return { current: selected, next };

      // A version-only catalog can resolve a new distribution for the same
      // version. Resolve it once per successful catalog refresh, never on
      // every launch, and stage it without interrupting the working runtime.
      const checkRebuilt = regularInstall && entry.version === selected.version && supportsChatStartup(entry.compatibility)
        && (entry.dist ? entry.dist.integrity !== selectedIntegrity : meta.source === 'network');

      if (checkRebuilt && stillCurrent() && lastChatCompatibilityRefresh !== meta) {
        lastChatCompatibilityRefresh = meta;

        void resolveDistribution(entry).then(distribution => {
          if (!installStillCurrent() || distribution.integrity === selectedIntegrity) return;

          return prepareReplacement(entry, distribution);
        }).catch(error => {
          console.warn('[subapp-manager] compatible Chat refresh deferred:', error.message || error);
        });
      }

      return { current: selected };
    }

    if (next) return { current: next };
    if (background) return null;

    const catalog = await fetchRemoteIndex(indexUrl, options.fetchImpl, options.betaHost);
    const target = catalog[CHAT_ID];

    if (!eligible(target) || catalog.dev === true || indexUrl !== resolveIndexUrl()) throw chatCompatibilityError();

    return { current: await prepareReplacement(target, await resolveDistribution(target)) };
  }

  function readLaunchInstallation(entry) {
    const installed = readInstalledState(rootDir, entry);

    if (installed.uninstalling || (installed.installed && !installed.selectionWarning)) return installed;

    try {
      // Never wait for preparation while holding the selection lock. Another
      // host can still be in the middle of a same-version publication.
      const release = acquireUpdateLock(path.join(rootDir, 'store', '.locks', versions.storeKeyForPackage(entry.package)));

      if (release) {
        try {
          const selectors = betaProduct ? [versions.betaSelector(entry, betaProduct), entry] : [entry];

          for (const selector of selectors) {
            if (versions.restoreInterruptedReplacement(rootDir, selector, prepared => {
              validatePreparedPackage(prepared.packagePath, { ...entry, version: prepared.version });
            })) return readInstalledState(rootDir, entry);
          }
        } finally { release(); }
      }
    } catch { /* A previous runnable version remains available when recovery cannot move files. */ }

    return installed;
  }

  async function prepareLaunch(payload = {}, signal = options.signal) {
    signal?.throwIfAborted();

    const { index, meta } = await loadIndex('cache-first');

    signal?.throwIfAborted();

    const entry = index[validateId(payload.id)];

    if (!entry) throw new Error('Subapp is not present in the catalog');

    const selectionPath = versions.selectionLockPath(rootDir, entry);
    const lock = () => waitForUpdateLock(selectionPath, { ...options, signal, waitUntilCancelled: true });
    const chatUpdate = payload.chatUpdate;
    const isBlocklyChat = options.requireBlocklyChatCompatibility && entry.id === CHAT_ID;
    let chatInstall = null;

    if (isBlocklyChat) {
      const unlock = await lock();

      try { chatInstall = readLaunchInstallation(entry); }
      finally { unlock(); }
    }

    let updateConfig = null;

    if (chatUpdate !== undefined) {
      const running = options.getRunningSubappConfig?.(entry.id);

      if (!isBlocklyChat || index.dev === true || !chatInstall?.installed
        || chatInstall.development || chatInstall.localNext || chatInstall.uninstalling
        || entry.package !== CHAT_PACKAGE || !running?.blocklyChatFingerprint
        || running.blocklyChatFingerprint.development || running.version !== chatUpdate?.from
        || !semver.valid(running.version) || !semver.valid(chatUpdate.to)) {
        throw fault('CHAT_UPDATE_UNAVAILABLE', 'The running Blockly Chat does not have a prepared update.');
      }

      const rollback = !options.betaHost && !chatBetaAccess && semver.prerelease(running.version)?.[0] === 'beta'
        && !semver.prerelease(chatUpdate.to) && chatUpdate.to === chatInstall.installedVersion;

      if (rollback) {
        const { current } = await prepareBlocklyChat(entry, chatInstall, true, meta);

        if (current?.version === chatUpdate.to) updateConfig = current;
      } else {
        const prepared = newerPreparedChatReleases(entry, running.version)
          .find(candidate => candidate.version === chatUpdate.to);

        updateConfig = prepared && await verifyPreparedBlocklyChat(entry, prepared);
      }

      if (!updateConfig) throw fault('CHAT_UPDATE_UNAVAILABLE', 'The prepared Chat update could not be verified.');
    }

    let compatibleChat = null;

    if (chatInstall && !updateConfig) {
      try {
        compatibleChat = await prepareBlocklyChat(entry, chatInstall, index.dev !== true, meta);
      } catch (error) {
        if (!currentChatCatalog(meta) || !sameChatInstall(chatInstall, readInstalledState(rootDir, entry))) {
          return prepareLaunch(payload, signal);
        }

        throw error;
      }
    }

    const release = await lock();

    const snapshot = config => {
      const entryPath = path.join(config.packagePath, config.entry);
      const selectedFile = fs.statSync(entryPath);

      return {
        config,
        release: () => {},
        async lockForDispatch(dispatchSignal) {
          const unlock = await waitForUpdateLock(selectionPath,
            { ...options, signal: dispatchSignal, waitUntilCancelled: true });

          try {
            dispatchSignal?.throwIfAborted();

            if (versions.isUninstalling(rootDir, entry)) {
              throw fault('SUBAPP_UNINSTALLING', `Subapp uninstall is in progress: ${entry.id}`);
            }

            if (entry.id === CHAT_ID && config.env?.AILY_SUBAPP_SOURCE !== 'development'
              && isBeta(config.version) && !acceptsChat(config.version)) {
              throw fault('SUBAPP_LAUNCH_CHANGED', 'Chat preview access changed during launch');
            }

            // A development selection can resolve to a nested portable runtime.
            // Re-read its outer selection, where the installed version is recorded.
            const actual = config.env?.AILY_SUBAPP_SOURCE === 'development'
              ? readInstalledState(rootDir, entry)
              : readInstalledState(rootDir, entry, { packagePath: config.packagePath });

            const entryFile = fs.statSync(entryPath, { throwIfNoEntry: false });

            if (!actual.installed || actual.packagePath !== config.packagePath
              || actual.installedVersion !== config.version || actual.config.entry !== config.entry
              || !entryFile || entryFile.dev !== selectedFile.dev || entryFile.ino !== selectedFile.ino
              || entryFile.mtimeMs !== selectedFile.mtimeMs || entryFile.size !== selectedFile.size) {
              throw fault('SUBAPP_LAUNCH_CHANGED', `Subapp installation changed during launch: ${entry.id}`);
            }

            return unlock;
          } catch (error) {
            unlock();

            throw error;
          }
        },
      };
    };

    try {
      signal?.throwIfAborted();

      let installed = chatInstall ? readInstalledState(rootDir, entry) : readLaunchInstallation(entry);
      const runningConfig = options.getRunningSubappConfig?.(entry.id) || null;

      if (updateConfig) {
        if (!currentChatCatalog(meta) || !sameChatInstall(chatInstall, installed)
          || runningConfig?.version !== chatUpdate.from || runningConfig?.packagePath !== chatUpdate.packagePath) {
          throw fault('CHAT_UPDATE_UNAVAILABLE', 'The Blockly Chat selection changed during update preparation.');
        }

        return snapshot(updateConfig);
      }

      if (compatibleChat) {
        if (!installed.installed) throw chatCompatibilityError();

        const { current, next } = compatibleChat;

        // A previously verified runtime stays pinned as the catalog moves. The
        // renderer still checks its live evidence before attaching.
        if (runningConfig?.blocklyChatFingerprint && (runningConfig.blocklyChatFingerprint.development
          || acceptsChat(runningConfig.version))) return snapshot(runningConfig);

        if (!currentChatCatalog(meta) || !sameChatInstall(chatInstall, installed)) {
          return prepareLaunch(payload, signal);
        }

        const useNext = next && !runningConfig && payload.deferPreparedUpdate !== true;

        return snapshot(useNext ? next : current);
      }

      if (!runningConfig && payload.deferPreparedUpdate !== true
        && index.dev !== true && !installed.development && !installed.localNext && installed.installed
        && entry.update?.install === 'next-launch') {
        try {
          const prepared = entry.id === CHAT_ID && entry.package === CHAT_PACKAGE
            ? newerPreparedChatReleases(entry, installed.installedVersion)
              .find(candidate => readInstalledState(rootDir, entry, candidate).installed)
            : hasUpdate(installed.installedVersion, entry.version) && readPreparedVersion(rootDir, entry, options);

          if (prepared) {
            if (entry.id === CHAT_ID && isBeta(prepared.version)) {
              // Coder's authorized preview lasts only for this launch. Its next
              // idle restart re-evaluates access against the original stable install.
              return snapshot(readInstalledState(rootDir, entry, prepared).config);
            }

            const target = prepared.version === entry.version
              ? entry : { ...entry, version: prepared.version, dist: prepared.distribution };

            await activatePreparedSubapp(rootDir, target, prepared, { ...options, indexUrl: resolveIndexUrl(), releaseTrustPolicies });

            installed = readInstalledState(rootDir, entry);

            notifyChanged('activate', entry.id);
          }
        } catch (error) {
          // A failed background update must never prevent launching the last working version.
          console.warn('[subapp-manager] prepared version deferred:', error.message);
        }
      }

      if (!installed.installed) throw new Error(`Subapp is not installed: ${entry.id}`);

      assertPackagePlatform(readJson(path.join(installed.packagePath, 'package.json')), options);

      return snapshot(installed.config);
    } finally {
      release();
    }
  }

  /** Trusted Main compositions only. One selection owns the original global
   * install lock for the whole set, rather than recursively taking that lock.
   * This read-only admission keeps the same currently installed versions;
   * prepared updates remain deferred until all composed resources retire. */
  async function prepareLaunchSet(payload = {}) {
    if (!isObject(payload) || Object.keys(payload).sort().join(',') !== 'deferPreparedUpdate,ids'
      || payload.deferPreparedUpdate !== true || !Array.isArray(payload.ids)
      || payload.ids.length < 1 || payload.ids.length > 8) throw new Error('Invalid Main package selection set');

    const ids = payload.ids.map(id => validateId(id));

    if (new Set(ids).size !== ids.length) throw new Error('Duplicate Main package selection');

    const { index } = await loadIndex('cache-first');

    const entries = ids.map(id => {
      const entry = index[id];

      if (!entry) throw new Error('Subapp is not present in the catalog');

      return entry;
    });

    const releases = [];
    const release = () => { for (const unlock of releases.splice(0).reverse()) unlock(); };

    try {
      for (const entry of [...entries].sort((a, b) => a.id.localeCompare(b.id))) {
        releases.push(await waitForUpdateLock(versions.selectionLockPath(rootDir, entry), options));
      }

      const launches = entries.map(entry => {
        const installed = readInstalledState(rootDir, entry);

        if (!installed.installed) throw new Error(`Subapp is not installed: ${entry.id}`);

        assertPackagePlatform(readJson(path.join(installed.packagePath, 'package.json')), options);

        return Object.freeze({ id: entry.id, config: installed.config });
      });

      return Object.freeze({ launches: Object.freeze(launches), release });
    } catch (error) {
      try { release(); }
      catch (cleanupError) {
        throw Object.assign(new AggregateError([error, cleanupError], 'Main package selection cleanup remains owned'),
          { retainedPreparedLaunchSet: Object.freeze({ release }) });
      }

      throw error;
    }
  }

  async function mutate(action, payload = {}) {
    const requestedId = validateId(payload.id);

    if (action === 'uninstall') assertSubappCanBeUninstalled(requestedId, options);
    if (action !== 'uninstall') assertNotUninstalling(requestedId);

    const tracksUninstall = action === 'uninstall';
    const key = operationKey(rootDir, requestedId);

    if (tracksUninstall) {
      pendingUninstalls.set(key, (pendingUninstalls.get(key) || 0) + 1);

      for (const controller of preparationControllers.get(key) || []) {
        controller.abort(fault('SUBAPP_CANCELLED', `Subapp preparation cancelled for uninstall: ${requestedId}`));
      }
    }

    try {
      return await enqueueMutation(requestedId, async () => {
      if (action !== 'uninstall') assertNotUninstalling(requestedId);

      const { index } = await loadIndex('cache-first');
      const id = requestedId;
      const entry = index[id];

      if (!entry) throw new Error(`Subapp is not present in the remote index: ${id}`);

      if (entry.app.enabled === false && action !== 'uninstall') {
        throw new Error(`Subapp is disabled in the remote index: ${id}`);
      }

      ensureInstallProject(rootDir);

      const onProgress = typeof payload.onProgress === 'function'
        ? payload.onProgress
        : options.onProgress;

      const progressTracker = createMutationProgressTracker({
        id,
        action,
        onProgress: progressHandler(
          entry,
          action === 'install-update' ? 'installing' : action,
          onProgress,
        ),
      });

      const indexUrl = resolveIndexUrl();

      const mutationOptions = {
        ...options,
        indexUrl,
        progressTracker,
        releaseTrustPolicies,
        forceClose: payload.forceClose === true || options.forceClose === true,
      };

      let releaseLock = null;
      let previousInstalledVersion = null;
      let switched = false;

      try {
        if (action === 'uninstall') {
          const downloads = [...backgroundDownloads.entries()]
            .filter(([key]) => key.startsWith(`${entry.id}@`))
            .map(([, operation]) => operation.catch(() => null));

          await bounded(Promise.all(downloads), duration(options.lockTimeoutMs, 15000),
            'SUBAPP_LOCK_TIMEOUT', `Timed out waiting for the subapp download to stop: ${entry.id}`);
        }

        let installed = readInstalledState(rootDir, entry);
        const resumesUninstall = action === 'reinstall' && installed.uninstalling && index.dev !== true;

        if (resumesUninstall) {
          await uninstallSubappVersions(rootDir, updateRootDir, entry, mutationOptions);

          installed = readInstalledState(rootDir, entry);
        }

        previousInstalledVersion = installed.installed ? installed.installedVersion : null;

        if (action !== 'uninstall'
          && (installed.development || installed.localNext || index.dev === true)) {
          throw new Error('Local subapps cannot be changed');
        }

        if ((action === 'update' || action === 'install-update')
          && installed.installed && !hasUpdate(installed.installedVersion, entry.version)) {
          return list({ locale: payload.locale || 'en' });
        }

        progressTracker.start();

        if (action !== 'uninstall' && versions.isUninstalling(rootDir, entry)) {
          const error = new Error(`Subapp uninstall must be completed before installation: ${entry.id}`);
          error.code = 'SUBAPP_UNINSTALLING';

          throw error;
        }

        let targetEntry = entry;
        let prepared;

        if (action !== 'uninstall') {
          // Await a concurrent background download so a click never installs the same version twice.
          const downloading = backgroundDownloads.get(updateKey(entry));

          if (downloading) {
            await bounded(downloading, duration(options.lockTimeoutMs, 15000),
              'SUBAPP_DOWNLOAD_PENDING', `A background download is still running: ${entry.id}`);
          }

          if (action === 'install-update') {
            try {
              prepared = readPreparedVersion(rootDir, entry, options);
            } catch (error) {
              // A damaged downloaded generation is rebuilt. The selected version stays until publish succeeds.
              console.warn('[subapp-manager] prepared version will be published again:', error.message);

              prepared = null;
            }

            if (!prepared) {
              const record = readUpdateRecord(updateRootDir, entry);

              if (!record) throw new Error(`Downloaded update is not available: ${entry.id}`);

              const staged = verifyStagedAssets(updateRootDir, record, rootDir);

              prepared = await prepareVersionPackage(rootDir, entry, options.runNpm || runNpm, {
                ...mutationOptions, tarballPath: staged.package, distribution: record.distribution,
              });
            }
          } else {
            const bundle = (action === 'install' || resumesUninstall) && !installed.installed && id === BUNDLED_CODER_ID
              ? readBundledCoderFallback(options) : null;

            const initial = action === 'install' && !installed.installed;
            targetEntry = bundle?.entry || (initial && entry[STABLE_INSTALL]) || entry;

            if (action === 'reinstall' && typeof options.forceStopChildToolByCatalogId === 'function') {
              const stopResult = await options.forceStopChildToolByCatalogId(entry.id);

              if (stopResult?.success === false && stopResult.reason !== 'not-found') {
                throw new Error(`Unable to stop the running subapp before reinstalling: ${entry.id}`);
              }
            }

            if (action === 'reinstall') {
              await ensureVersionReplacementIsIdle(rootDir, targetEntry, mutationOptions);
            }

            prepared = await prepareVersionPackage(rootDir, targetEntry, options.runNpm || runNpm, {
              ...mutationOptions, reinstall: action === 'reinstall', bundledCoderFallback: bundle,
              ...(action === 'reinstall' ? { beforePublish: async source => {
                await mutationOptions.beforePublish?.(source);

                // Package lock -> selection lock, matching repair/uninstall. Keep
                // launches out until the replacement (or rollback) is complete.
                releaseLock = await waitForUpdateLock(versions.selectionLockPath(rootDir, targetEntry), options);

                assertNotUninstalling(requestedId, entry);

                const current = readInstalledState(rootDir, entry);

                if (current.development || current.localNext) throw new Error('Local subapps cannot be changed');

                // A launch may have completed during download. Do not stop holders
                // while owning their launch lock; leave the selected files intact.
                await bounded(ensureVersionReplacementIsIdle(rootDir, targetEntry, { ...mutationOptions, forceClose: false }),
                  duration(options.replacementInspectTimeoutMs, 20000), 'SUBAPP_INSPECT_TIMEOUT',
                  `Unable to confirm the subapp is idle for replacement: ${targetEntry.id}`);
              } } : {}),
            });
          }
        }

        // Uninstall takes the preparation lock before this package's selection lock.
        if (action === 'uninstall') {
          await uninstallSubappVersions(rootDir, updateRootDir, entry, mutationOptions);

          currentIndex = null;
          currentMeta = null;

          progressTracker.complete();

          return list({ locale: payload.locale || 'en' });
        }

        assertNotUninstalling(requestedId, entry);

        if (!releaseLock) releaseLock = await waitForUpdateLock(versions.selectionLockPath(rootDir, targetEntry), options);

        assertNotUninstalling(requestedId, entry);

        // A local dev/next selection may have been added for this app while
        // downloading; other local apps must not block this install.
        const current = readInstalledState(rootDir, entry);

        if (action !== 'uninstall'
          && (current.development || current.localNext)) {
          throw new Error('Local subapps cannot be changed');
        }

        if (!prepared) throw new Error(`Subapp package was not published: ${entry.id}`);

        if (!current.installed || !semver.valid(current.installedVersion)
          || semver.gte(targetEntry.version, current.installedVersion)) {
          // A stable host may run a prepared Chat preview, but must never
          // promote that preview to the shared active.json on manual install.
          if (isBeta(prepared.version) && !options.betaHost) {
            validatePreparedPackage(prepared.packagePath, targetEntry, mutationOptions);

            if (id !== CHAT_ID || !acceptsChat(prepared.version)) {
              throw fault('SUBAPP_RELEASE_NOT_ALLOWED', 'Chat preview is no longer available');
            }
          } else {
            await activatePreparedSubapp(rootDir, targetEntry, prepared, mutationOptions);

            switched = true;
          }
        }

        progressTracker.complete();
      } catch (error) {
        const reported = explainKeptVersion(action, previousInstalledVersion, switched, error);

        if (typeof onProgress === 'function') {
          onProgress({
            id,
            action,
            phase: 'error',
            percent: progressTracker.percent,
            downloadProgress: 0,
            extractProgress: 0,
            error: reported.message || String(reported),
          });
        }

        throw reported;
      } finally {
        releaseLock?.();
        updateOperations.delete(updateKey(entry));
      }

      return list({ locale: payload.locale || 'en' });
      });
    } finally {
      if (tracksUninstall) {
        const remaining = (pendingUninstalls.get(key) || 1) - 1;

        if (remaining > 0) pendingUninstalls.set(key, remaining);
        else pendingUninstalls.delete(key);
      }
    }
  }

  async function downloadUpdate(payload = {}) {
    const { index } = await loadIndex('cache-first');

    if (index.dev === true) throw new Error('Local subapps cannot be updated');

    const id = validateId(payload.id);
    const entry = index[id];

    if (!entry) throw new Error(`Subapp is not present in the remote index: ${id}`);

    if ((payload.expectedVersion !== undefined && payload.expectedVersion !== entry.version)
      || (payload.expectedPackageName !== undefined && payload.expectedPackageName !== entry.packageName))
      throw fault('SUBAPP_UPDATE_TARGET_CHANGED', 'The update version changed after the original download failed.');

    assertNotUninstalling(id, entry);

    if (payload.expectedInstalledVersion !== undefined
      && payload.expectedInstalledVersion !== readInstalledState(rootDir, entry).installedVersion)
      throw fault('SUBAPP_UPDATE_SOURCE_CHANGED', 'The installed version changed after the original download failed.');

    ensureInstallProject(rootDir);
    await downloadUpdateEntry(entry, payload);

    return list({ locale: payload.locale || 'en' });
  }

  /** Agent recovery is not reinstall: keep version and holders, never stop/upgrade. */
  async function repair(payload = {}) {
    const id = validateId(payload.id);

    return enqueueMutation(id, async () => {
      const { index } = await loadIndex('cache-first');
      const entry = index[id];

      if (!entry) throw fault('SUBAPP_REPAIR_UNAVAILABLE', 'Subapp is not present in the managed catalog');

      assertNotUninstalling(id, entry);

      const original = readInstalledState(rootDir, entry);

      if ((payload.expectedVersion !== undefined && payload.expectedVersion !== original.installedVersion)
        || (payload.expectedPackageName !== undefined && payload.expectedPackageName !== entry.packageName))
        throw fault('SUBAPP_REPAIR_SOURCE_CHANGED', 'The installed version changed after the original failure.');

      if (index.dev === true || original.development || original.localNext)
        throw fault('SUBAPP_REPAIR_DEVELOPMENT_LINK', 'Development/next links are read-only. Refresh the active locator; do not rewrite the link.');

      if (!semver.valid(original.installedVersion))
        throw fault('SUBAPP_REPAIR_IDENTITY_REQUIRED', 'A verifiable installed version is required; repair will not install a guessed or latest version.');

      const originalManifest = readJson(path.join(original.packagePath, 'package.json'));
      const selector = selectorFor(entry, original.installedVersion, betaProduct);
      const activeFile = () => versions.activePath(rootDir, selector);

      const activeBytes = () => {
        const file = activeFile();

        return file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      };

      const originalActive = activeBytes();
      const selectionMode = versions.readActiveManifest(rootDir, selector)?.mode || 'auto';
      const selection = versions.readSelection(rootDir, selector);

      const selectedDistribution = selection?.version === original.installedVersion
        && (original.packagePath === selection.packagePath || original.packagePath.startsWith(`${selection.packagePath}${path.sep}`))
        ? selection.distribution : null;

      const identity = () => {
        const current = readInstalledState(rootDir, entry);

        return JSON.stringify([current.packagePath, current.installedVersion, current.development, current.localNext,
          fs.readFileSync(path.join(current.packagePath, 'package.json'), 'utf8'), activeBytes()]);
      };

      const expected = identity();

      const assertIdle = async () => {
        if (options.getRunningSubappConfig?.(id))
          throw fault('SUBAPP_REPAIR_BUSY', 'Subapp is running; wait for it to become idle. Recovery never stops it.');

        const holders = typeof options.listChildToolHolders === 'function'
          ? await options.listChildToolHolders(id) : [];

        const processes = typeof options.listBusyHolders === 'function'
          ? await options.listBusyHolders(original.packagePath) : await listProcessesUsingPath(original.packagePath, options);

        const busy = options.hasProcessesUsingPath || hasProcessesUsingPackagePath;

        if (holders?.length || processes?.length || await busy(original.packagePath, options.platform || process.platform))
          throw fault('SUBAPP_REPAIR_BUSY', 'Subapp has active process/session holders; wait before retrying repair. No processes were stopped.');
      };

      const checkIdle = () => bounded(assertIdle(), duration(options.replacementInspectTimeoutMs, 20000),
        'SUBAPP_INSPECT_TIMEOUT', `Unable to confirm the subapp is idle for repair: ${id}`);

      await checkIdle();

      // Catalog distribution belongs to its catalog version, not necessarily this installed version.
      const target = { ...entry, version: original.installedVersion,
        dist: selectedDistribution || (entry.version === original.installedVersion ? entry.dist : undefined) };

      let release;
      let prepared;
      let activationAttempted = false;
      const transaction = {};

      try {
        prepared = await prepareVersionPackage(rootDir, target, options.runNpm || runNpm, {
          ...options, forceClose: false, reinstall: true, retainPrevious: true,
          replacementTransaction: transaction,
          beforePublish: async source => {
            const manifest = readJson(path.join(source, 'package.json'));
            const runnable = resolveRunnablePackage(source, id, manifest);

            if (!isDeepStrictEqual(originalManifest.ailySubapp?.agent ?? null, runnable.packageJson.ailySubapp?.agent ?? null))
              throw fault('SUBAPP_REPAIR_CAPABILITY_CHANGED', 'Same-version repair must preserve the original Agent declaration and skill list.');

            const agent = readSubappAgentConfig(runnable.packagePath, runnable.packageJson);

            for (const relative of agent?.skills || []) {
              const file = resolvePackageRelativePath(runnable.packagePath, relative, 'Subapp Agent skill');
              const realRoot = fs.realpathSync(runnable.packagePath);

              if (!fs.existsSync(file.resolved) || !fs.statSync(file.resolved).isFile())
                throw fault('SUBAPP_SKILL_MISSING', `Subapp Agent skill not found: ${relative}`);

              const realFile = fs.realpathSync(file.resolved);

              if (!realFile.startsWith(`${realRoot}${path.sep}`))
                throw fault('SUBAPP_SKILL_INVALID', 'Subapp Agent skill escapes its installed package');
            }

            release = await waitForUpdateLock(versions.selectionLockPath(rootDir, entry), options);

            assertNotUninstalling(id, entry);

            if (identity() !== expected) throw fault('SUBAPP_REPAIR_SOURCE_CHANGED', 'Active installation changed while preparing repair. Refresh before retrying.');

            await checkIdle();
          },
        });

        activationAttempted = true;

        versions.activate(rootDir, selector, prepared, { mode: selectionMode });

        return { ok: true, operation: 'child_app_recover', action: 'repair', id,
          version: target.version, packagePath: prepared.packagePath, repaired: true,
          previousPackagePreserved: true };
      } catch (error) {
        // The launch lock remains held while the exact old directory is restored.
        await transaction.rollback?.();

        if (activationAttempted && activeBytes() !== originalActive) {
          if (originalActive === null) fs.rmSync(activeFile(), { force: true });
          else writeJsonAtomic(activeFile(), JSON.parse(originalActive));
        }

        throw error;
      } finally { release?.(); }
    });
  }

  async function prepareStableSubapps() {
    const indexUrl = resolveIndexUrl();

    // The shared cache contains the ordinary catalog, before npm Beta tags are applied.
    const stable = readIndexCache(rootDir, indexUrl, false)
      || await fetchRemoteIndex(indexUrl, options.fetchImpl, false);

    const changes = [];

    const checkSharedTree = () => {
      if (resolveIndexUrl() !== indexUrl || options.canMutateSharedTree?.() === false) {
        throw new Error('Subapp catalog changed or another application instance is running');
      }
    };

    checkSharedTree();

    for (const [id, entry] of Object.entries({ ...currentIndex, ...stable })) {
      if (id === 'dev' || versions.isManuallyUninstalled(rootDir, entry)) continue;

      const installed = readInstalledState(rootDir, { ...entry, [BETA_HOST]: true, [BETA_PRODUCT]: betaProduct });

      if (installed.development || installed.localNext || installed.uninstalling) continue;

      const active = versions.readActiveManifest(rootDir, entry);
      const selector = betaProduct && versions.betaSelector(entry, betaProduct);
      const preview = selector && versions.readActiveManifest(rootDir, selector);
      const chat = id === CHAT_ID && entry.package === CHAT_PACKAGE;
      const verifyChat = chat && (options.requireBlocklyChatCompatibility ?? options.buildProduct !== 'coder');
      const legacyBeta = isBeta(active?.selected.version) || isBeta(active?.previous?.version);
      const betaChat = chat && isBeta(options.getRunningSubappConfig?.(id)?.version);

      if (!preview && !legacyBeta && !isBeta(installed.installedVersion) && !betaChat) continue;

      assertNotUninstalling(id, entry);

      let prepared;
      const local = versions.listPreparedReleases(rootDir, entry);
      // Prefer the user's selected stable version over unrelated staged updates.
      const selected = isBeta(active?.selected.version) ? active.previous?.version : active?.selected.version;

      local.sort((a, b) => Number(b.version === selected) - Number(a.version === selected));

      for (const candidate of local) {
        if (semver.prerelease(candidate.version)) continue;
        if (candidate.version === entry.version && entry.dist && candidate.integrity !== entry.dist.integrity) continue;
        if (!readInstalledState(rootDir, entry, candidate).installed) continue;
        if (verifyChat && !await verifyPreparedBlocklyChat(entry, candidate)) continue;

        prepared = candidate;

        break;
      }

      if (!prepared) {
        if (!stable[id] || semver.prerelease(entry.version)) throw new Error('No stable package for ' + id);

        prepared = await prepareVersionPackage(rootDir, entry, options.runNpm || runNpm, {
          ...options, betaHost: false,
        });

        if (entry.dist && prepared.integrity !== entry.dist.integrity) throw new Error('Stable package integrity mismatch: ' + id);
        if (verifyChat && !await verifyPreparedBlocklyChat(entry, prepared)) throw chatCompatibilityError();
      }

      // Removing this product's preview normally leaves the shared selector byte-for-byte intact.
      const replaceShared = legacyBeta || active?.selected.version !== prepared.version;

      if (!preview && !replaceShared) continue;

      const mode = installed.config?.env.AILY_SUBAPP_SOURCE === 'legacy-npm' ? 'pinned' : active?.mode;

      changes.push({ entry, active, prepared, mode, selector, preview, replaceShared });
    }

    // No active selection is changed until every package and the user's work are ready.
    return async () => {
      const unlock = [];
      const restore = [];

      try {
        changes.sort((a, b) => a.entry.package.localeCompare(b.entry.package));

        for (const { entry } of changes) {
          unlock.push(await waitForUpdateLock(versions.selectionLockPath(rootDir, entry), options));
        }

        checkSharedTree();

        for (const { entry, active, prepared, mode, selector, preview, replaceShared } of changes) {
          assertNotUninstalling(entry.id, entry);

          if (!isDeepStrictEqual(active, versions.readActiveManifest(rootDir, entry))
            || (selector && !isDeepStrictEqual(preview, versions.readActiveManifest(rootDir, selector)))
            || versions.isManuallyUninstalled(rootDir, entry)) {
            throw new Error('Subapp changed during rollback: ' + entry.id);
          }

          validatePreparedPackage(prepared.packagePath, { ...entry, version: prepared.version });

          if (preview) {
            const file = versions.activePath(rootDir, selector);
            const original = readJson(file);

            restore.push(() => writeJsonAtomic(file, original));
            fs.unlinkSync(file);
          }

          if (replaceShared) {
            const file = versions.activePath(rootDir, entry);
            const original = active ? readJson(file) : null;

            // Migrate a pre-isolation Blockly preview before making the shared
            // selector safe for an older Coder installer.
            if (betaProduct === 'coder' && isBeta(active?.selected.version)) {
              const blockly = versions.betaSelector(entry, 'blockly');

              if (!versions.readActiveManifest(rootDir, blockly)) {
                const migrated = versions.activePath(rootDir, blockly);

                restore.push(() => fs.rmSync(migrated, { force: true }));
                writeJsonAtomic(migrated, { ...original, previous: null });
              }
            }

            restore.push(() => original ? writeJsonAtomic(file, original) : fs.rmSync(file, { force: true }));
            versions.activate(rootDir, entry, prepared, { mode, resetHistory: true });
          }
        }
      } catch (error) {
        for (const undo of restore.reverse()) undo();

        throw error;
      } finally {
        for (const release of unlock.reverse()) release();
      }
    };
  }

  return {
    rootDir,
    prepareStableSubapps,
    betaHost: options.betaHost === true,
    betaProduct,
    setChatBetaAccess,
    get indexUrl() {
      return resolveIndexUrl();
    },
    list,
    diagnostics,
    install: (payload) => mutate('install', payload),
    reinstall: (payload) => mutate('reinstall', payload),
    repair,
    update: (payload) => mutate('update', payload),
    downloadUpdate,
    prepareLaunch,
    prepareLaunchSet,
    installUpdate: (payload) => mutate('install-update', payload),
    uninstall: (payload) => mutate('uninstall', payload),
  };
}

let handlersRegistered = false;
let defaultManager = null;

function prepareStableSubapps() {
  return defaultManager.prepareStableSubapps();
}

function setChatBetaAccess(enabled) {
  defaultManager?.setChatBetaAccess(enabled).catch(error => {
    console.warn('[subapp-manager] Chat channel refresh failed:', error.message);
  });
}

function readSubappBusyDialogStringsFromI18n(getLocale = () => 'en') {
  const defaults = getDefaultBusyDialogStrings();

  try {
    const { app } = require('electron');

    const loc = String(typeof getLocale === 'function' ? getLocale() : getLocale || app.getLocale() || '')
      .toLowerCase();

    const pack = loc.startsWith('zh') ? (loc.includes('hk') || loc.includes('tw') ? 'zh_hk' : 'zh_cn') : 'en';
    const file = path.join(pack, `${pack}.json`);
    const packagedPath = path.join(__dirname, '..', 'renderer', 'i18n', file);
    const devPath = path.join(__dirname, '..', 'public', 'i18n', file);
    const fp = fs.existsSync(packagedPath) ? packagedPath : devPath;

    if (!fs.existsSync(fp)) return defaults;

    const json = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const section = json.SUBAPP || {};

    return {
      BUSY_TITLE: section.BUSY_TITLE || defaults.BUSY_TITLE,
      BUSY_MESSAGE: section.BUSY_MESSAGE || defaults.BUSY_MESSAGE,
      BUSY_UNKNOWN_HOLDERS: section.BUSY_UNKNOWN_HOLDERS || defaults.BUSY_UNKNOWN_HOLDERS,
      FORCE_CLOSE_CONTINUE: section.FORCE_CLOSE_CONTINUE || defaults.FORCE_CLOSE_CONTINUE,
      CANCEL: section.CANCEL || defaults.CANCEL,
    };
  } catch (error) {
    console.warn('[subapp-manager] readSubappBusyDialogStringsFromI18n failed:', error.message || error);

    return defaults;
  }
}

function sendSubappChanged(mainWindow, BrowserWindow, { action, id }) {
  const send = win => {
    try {
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('subapp-manager-changed', { action, id });
      }
    } catch {
      // A renderer can close during delivery. Its next launch reads the version store.
    }
  };

  send(mainWindow);

  if (id !== CHAT_ID && action !== 'activate') return;

  const toolId = TOOL_ID_ALIASES[id] || id;

  // window.js marks each detached host on child-app-host-ready and clears the
  // marker on navigation. Do not wake unrelated tools or pooled windows.
  for (const win of BrowserWindow.getAllWindows()) {
    if (win !== mainWindow && win.__childAppHostToolId === toolId) send(win);
  }
}

function registerSubappManagerHandlers(getMainWindow = () => null, handlerOptions = {}) {
  if (handlersRegistered) return;

  const { BrowserWindow, ipcMain } = require('electron');

  const {
    forceStopChildToolByCatalogId,
    listChildToolHoldersForCatalogId,
    getIndexUrl,
    getRunningSubappConfig,
    isCoderProjectOpen,
    versionCleanupProfiles,
    requireBlocklyChatCompatibility,
    allowBlocklyChatDevelopment,
    betaHost,
  } = handlerOptions;

  const sendProgress = (progress) => {
    const mainWindow = getMainWindow();

    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('subapp-manager-progress', progress);
    }
  };

  const sendChanged = payload => sendSubappChanged(getMainWindow(), BrowserWindow, payload);

  defaultManager = createSubappManager({
    backgroundVersionCleanup: true,
    ...handlerOptions,
    onProgress: sendProgress,
    onChanged: sendChanged,
    platform: process.platform,
    getMainWindow,
    getIndexUrl,
    getRunningSubappConfig,
    isCoderProjectOpen,
    versionCleanupProfiles,
    requireBlocklyChatCompatibility,
    allowBlocklyChatDevelopment,
    getBusyDialogStrings: () => readSubappBusyDialogStringsFromI18n(),
    forceStopChildToolByCatalogId,
    listChildToolHolders: listChildToolHoldersForCatalogId,
    killProcessTree: killRegisteredProcessTree,
    verifyInstalledPackage: handlerOptions.verifyInstalledPackage
      || (input => verifyInstalledSubappStartup({ ...input, execPath: resolveSubappHealthNodeExecutable() })),
  });

  if (handlerOptions.browserExecutionRegistry) {
    require('./subapp-browser-execution-ipc').registerBrowserExecutionHandlers({
      ipcMain, ...handlerOptions.browserExecutionRegistry,
      prepareLaunch: payload => defaultManager.prepareLaunch(payload),
    });

    const registry = handlerOptions.browserExecutionRegistry;

    // The running simulator already owns its installation. Select the same
    // version without holding its update lock for the lifetime of a device.
    const prepareSimulatorHardware = async () => {
      const prepared = await defaultManager.prepareLaunch({ id: 'aily-simulator', deferPreparedUpdate: true });
      const running = getRunningSubappConfig('aily-simulator');

      if (!running || prepared.config.version !== running.version || prepared.config.packagePath !== running.packagePath) {
        prepared.release();

        throw new Error('Simulator hardware package differs from the running simulator');
      }

      return prepared;
    };

    if (registry.localSerialRequireController && registry.installLocalSerialHost) {
      require('./subapp-local-serial-ipc').registerLocalSerialHandlers({
        ipcMain, getMainWindow,
        requireController: registry.localSerialRequireController,
        installHost: registry.installLocalSerialHost,
        prepareLaunch: prepareSimulatorHardware,
      });
    }

    if (registry.networkRequireController && registry.installNetworkHost) {
      const { app, dialog, MessageChannelMain } = require('electron');

      require('./subapp-network-main-ipc').registerConfiguredMainNetworkHostHandlers({
        ipcMain, app, dialog, MessageChannelMain, getMainWindow,
        prepareLaunch: prepareSimulatorHardware,
        requireController: registry.networkRequireController,
        installHost: registry.installNetworkHost,
        resolveOriginalOwnerNetworkControl: registry.resolveOriginalOwnerNetworkControl,
      });
    }

    if (registry.networkRequireController && registry.installGattHost) {
      const { dialog, MessageChannelMain } = require('electron');

      require('./subapp-gatt-main-ipc').registerMainGattHostHandlers({
        ipcMain, dialog, MessageChannelMain, getMainWindow,
        prepareLaunch: prepareSimulatorHardware,
        requireController: registry.networkRequireController,
        installHost: registry.installGattHost,
        resolveOriginalOwnerBluetoothControl: registry.resolveOriginalOwnerBluetoothControl,
      });
    }
  }

  const handleMutation = (action) => async (_event, payload = {}) => {
    let result;

    try {
      result = await defaultManager[action](payload);
    } catch (error) {
      // Electron's invoke rejection preserves the message only.
      return { ok: false, code: error?.code, error: error?.message || String(error),
        requiresForceClose: error?.requiresForceClose === true, keepsPreviousVersion: error?.keepsPreviousVersion === true,
        detail: error?.detail || error?.cause?.message };
    }

    // downloadUpdateEntry already notified Chat hosts, including detached windows.
    if (payload.id !== CHAT_ID || action !== 'downloadUpdate') sendChanged({ action, id: payload.id });

    return result;
  };

  ipcMain.handle('subapp-manager-prepare-launch', (event, payload = {}) =>
    subappLaunches.prepare(event.sender, validateId(payload.id), async signal => {
      const started = performance.now();
      const selection = await defaultManager.prepareLaunch(payload, signal);

      if (payload.chatUpdate === undefined) return selection;

      const { from, to, streamId, leaseId } = payload.chatUpdate;

      console.info('[ChatUpdate] prepared Blockly Chat', { from, to, elapsedMs: Math.round(performance.now() - started) });

      return {
        ...selection,
        async lockForDispatch(dispatchSignal) {
          const unlock = await selection.lockForDispatch(dispatchSignal);

          try {
            const { restartChildToolSession } = require('./window');

            const result = await restartChildToolSession({
              toolId: CHAT_ID, streamId, leaseId, onlyIfIdle: true, expectedVersion: from,
            }, event.sender.id);

            if (!result.success) throw fault('CHAT_UPDATE_BUSY', 'Chat is no longer idle or available for automatic update.');

            dispatchSignal.throwIfAborted();
            console.info('[ChatUpdate] dispatching Blockly Chat', { from, to });

            return unlock;
          } catch (error) {
            unlock();

            throw error;
          }
        },
      };
    }));

  ipcMain.handle('subapp-manager-finish-launch', (event, token) => subappLaunches.finish(token, event.sender));

  ipcMain.handle('subapp-manager-verify-blockly-chat', (_event, { url, fingerprint, retryUnavailable } = {}) => {
    if (requireBlocklyChatCompatibility !== true) return 'unavailable';

    return verifyBlocklyChatRuntime(url, fingerprint, undefined, {
      allowDevelopment: allowBlocklyChatDevelopment === true,
      retryUnavailable: retryUnavailable === true,
    });
  });

  ipcMain.handle('subapp-manager-diagnostics', () => defaultManager.diagnostics());
  ipcMain.handle('subapp-manager-list', (_event, payload = {}) => defaultManager.list(payload));
  ipcMain.handle('subapp-manager-install', handleMutation('install'));
  ipcMain.handle('subapp-manager-reinstall', handleMutation('reinstall'));

  ipcMain.handle('subapp-manager-repair', async (_event, payload = {}) => {
    try {
      const result = await defaultManager.repair(payload);

      sendChanged({ action: 'repair', id: payload.id });

      return result;
    } catch (error) {
      return { ok: false, code: error.code || 'SUBAPP_RECOVERY_FAILED', error: error.message || String(error) };
    }
  });

  ipcMain.handle('subapp-manager-update', handleMutation('update'));
  ipcMain.handle('subapp-manager-download-update', handleMutation('downloadUpdate'));
  ipcMain.handle('subapp-manager-install-update', handleMutation('installUpdate'));
  ipcMain.handle('subapp-manager-uninstall', handleMutation('uninstall'));

  handlersRegistered = true;
}

module.exports = {
  DEFAULT_INDEX_URL,
  TOOL_ID_ALIASES,
  buildSubappIndexUrl,
  activateStagedSubappUpdate,
  clampProgress,
  collectBusyHolders,
  createCatalogState,
  createMutationProgressTracker,
  createSubappManager,
  downloadFileWithProgress,
  forceCloseBusyHolders,
  formatBusyCancelledError,
  formatBusyNeedsForceError,
  isBusyRenameError,
  isDistRelativePath,
  listProcessesUsingPath,
  packagePathFor,
  parseDependencyProgressLog,
  prepareNpmSpawn,
  runNpm,
  quoteWindowsShellPath,
  registerSubappManagerHandlers,
  prepareStableSubapps,
  setChatBetaAccess,
  renamePackagePathWithForceClose,
  renameWithBusyRetry,
  resolveBusyConflictAndRetry,
  resolveRunnablePackage,
  resolveInstalledPackagePath,
  readInstalledState,
  resolveSubappRoot,
  resolveSubappHealthNodeExecutable,
  safeSubappShutdownUrl,
  resolveSubappUpdateRoot,
  resolveUiIndex,
  sendSubappChanged,
  stageSubappUpdate,
  validateIndex,
  verifyInstalledSubappStartup,
  verifyFileIntegrity,
};
