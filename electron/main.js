// Electron 主进程入口，负责应用生命周期、窗口和核心模块初始化。
const path = require("path");
const os = require("os");
const fs = require("fs");
const { spawn } = require("child_process");
const semver = require('semver');
const WinState = require('electron-win-state').default;

const {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  dialog,
  screen,
  shell,
  Menu,
  powerMonitor,
  powerSaveBlocker,
  safeStorage,
  nativeImage,
  nativeTheme,
} = require("electron");

const { isWin32, isDarwin, isLinux } = require("./platform");
const { createCloudProjectOpenQueue, parseCloudProjectOpen } = require('./cloud-project-protocol');
const { inspectMacosLaunchLocation, showMacosInstallGuide } = require("./macos-launch-location");
const { createWindowStateController } = require('./window-state');
const windowStateController = createWindowStateController({ screen });
const { getPlatformResources } = require("./child-resources");
const projectLock = require("./project-lock");
const { createProjectViewNavigation } = require('./project-view-navigation');
const { createProjectCrashResume, readProjectCreateRecovery, readProjectNavigationRecovery } = require('./project-crash-resume');
const { observeProjectWorkspaceMigration, replacePreparedWorkspaceMigration } = require('./project-workspace-mode');
const { startCliBridge } = require("./cli-bridge");
const { dispatchWorkspace } = require('./workspace-operation');
const { routeLiveOperationProject, routeProjectReload, projectLifecycleRequestRejection } = require('./live-operation-project-routing');
const { createProjectUploadReceipts } = require('./project-upload-receipts');
let projectUploadReceipts;
const { createRepairEnvironmentController, readRepairBootstrap, rendererOverride, shutdownRepairEnvironment } = require('./project-repair-environment');
const { createRepairContinuationController, checkRepairProjectOpen } = require('./project-repair-lineage');
const { createRepairHandoffController, repairForkPolicy } = require('./project-repair-handoff');
const { coderWorkspaceHistory } = require('./coder-workspace-history');
const repairBootstrap = readRepairBootstrap(process.env.AILY_REPAIR_BOOTSTRAP, { execPath: process.execPath, appPath: app.getAppPath() });
let repairEnvironmentController;
let repairContinuationController;
let repairBootstrapStarted = false;

if (repairBootstrap) {
  process.env.AILY_APPDATA_PATH = repairBootstrap.record.privateAppData;
  process.env.AILY_REPAIR_READONLY_NPM_PREFIX = repairBootstrap.record.sharedResources.npmPrefix;

  app.setPath('userData', repairBootstrap.record.profile);
} else {
  delete process.env.AILY_REPAIR_READONLY_NPM_PREFIX;
}

const builder = require("./tools/builder");
const linter = require("./tools/linter");
const connector = require("./tools/connector");
const { createPackagedRendererServer } = require("./packaged-renderer-server");
const { loadPackagedRendererSecurityOptions } = require("./packaged-renderer-security-config");
const { resolveDevRendererUrl } = require("./dev-renderer-url");

const {
  markToolRefreshedForAppVersion,
  shouldRefreshToolForAppVersion,
} = require("./tools/aily-tools-install-state");

const { loadProductConfig, saveProductConfig } = require("./config-persistence");
const { resolveAilyAppDataPath, resolveAilyNpmPrefix } = require("./appdata-path");
const { registerSafeStorageIpc } = require("./safe-storage-ipc");
const { refreshApplicationMenu } = require('./application-menu');

const {
  createDevelopmentProtocolArgs,
  getProductAppId,
  normalizeBuildProduct,
  resolveBuildProduct,
  getProductAuthConfig,
  isProductProtocolUrl,
} = require('./build-product');

const {
  registerWebviewDebuggerSurfaceHandlers,
} = require('./webview-debugger-surface');

const ORIGINAL_PROCESS_PATH = process.env.PATH || process.env.Path || "";
const ORIGINAL_SUBAPP_INDEX_URL = process.env.AILY_SUBAPP_INDEX_URL || "";
const ORIGINAL_AILY_NPM_REGISTRY = process.env.AILY_NPM_REGISTRY || "";
let cachedPackagedMetadata;

function getPackagedMetadata() {
  if (cachedPackagedMetadata !== undefined) {
    return cachedPackagedMetadata;
  }

  const candidatePaths = [];

  try {
    candidatePaths.push(path.join(app.getAppPath(), 'package.json'));
  } catch (error) {
    // ignore before app is fully ready
  }

  candidatePaths.push(path.join(__dirname, '..', 'package.json'));

  for (const packageJsonPath of candidatePaths) {
    try {
      if (!packageJsonPath || !fs.existsSync(packageJsonPath)) {
        continue;
      }

      cachedPackagedMetadata = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

      return cachedPackagedMetadata;
    } catch (error) {
      console.warn('读取打包元数据失败:', error.message || error);
    }
  }

  cachedPackagedMetadata = null;

  return cachedPackagedMetadata;
}

function getPackagedBuildProduct() {
  return getPackagedMetadata()?.ailyBuildProduct;
}

function isBetaHost() {
  return getPackagedMetadata()?.ailyBuildChannel === 'beta' || semver.prerelease(app.getVersion())?.[0] === 'beta';
}

function getBuildProduct() {
  return resolveBuildProduct({
    environment: process.env,
    packagedProduct: getPackagedBuildProduct(),
    argv: process.argv,
  });
}

function applyAppIdentity(product) {
  const isCoderProduct = normalizeBuildProduct(product) === 'coder';

  app.setName(isCoderProduct ? 'aily Coder' : 'aily blockly');

  if (isWin32) {
    app.setAppUserModelId(getProductAppId(product));
  }
}

registerSafeStorageIpc(ipcMain, safeStorage);

require('./project-companion').registerProjectCompanionIpc(ipcMain, shell, {
  development: !app.isPackaged && process.argv.includes('--serve')
    ? { executable: process.execPath, entry: path.join(__dirname, 'main.js') }
    : undefined,
});

// 设置应用名称，用于 Windows 系统通知显示
applyAppIdentity(getBuildProduct());
// The Blockly loader expires after 120s idle or 300s of active loading.
const projectOpenTimeoutMs = getBuildProduct() === 'coder' ? 130000 : 310000;
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=4096');
// 禁用 GPU 着色器磁盘缓存，避免 GPUCache 累积导致启动变慢
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
// 限制 HTTP 磁盘缓存为 100MB，防止无限增长
app.commandLine.appendSwitch('disk-cache-size', '104857600');

const PROTOCOLS = getProductAuthConfig(getBuildProduct()).protocols;
const isSupportedProtocolUrl = url => isProductProtocolUrl(getBuildProduct(), url);

// Hub desktop handoffs are local, short-lived and independent of Console/OAuth.
const hubDesktopRequests = new Map();
const hubDesktopWebOrigins = new Set(['https://hub.aily.pro', 'https://hub.yiyu.pro']);
const hubDesktopRelayPath = '/api/v1/hub/auth/desktop/relay';

function isHubDesktopProtocol(value) {
  try {
    const url = new URL(value);
    return url.protocol === `${getProductAuthConfig(getBuildProduct()).protocol}:`
      && url.hostname === 'auth' && url.pathname === '/hub';
  } catch { return false; }
}

function parseHubDesktopProtocol(value) {
  if (!isHubDesktopProtocol(value)) throw new Error('Invalid Hub handoff');
  const url = new URL(value);
  const keys = ['request', 'state', 'code_challenge', 'redirect_uri', 'sourceApiUrl', 'returnUrl'];
  if (url.searchParams.has('relay_uri')) {
    const rawRelay = url.searchParams.get('relay_uri');
    const relay = new URL(rawRelay);
    if (relay.protocol !== 'https:' || rawRelay !== relay.origin + hubDesktopRelayPath) throw new Error('Invalid Hub handoff');
    keys.push('relay_uri');
  }
  if (url.username || url.password || url.port || url.hash || value.length > 8192
      || [...url.searchParams.keys()].length !== keys.length
      || keys.some(key => url.searchParams.getAll(key).length !== 1)
      || !/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('request'))) throw new Error('Invalid Hub handoff');
  return Object.fromEntries(keys.map(key => [key, url.searchParams.get(key)]));
}

function hubDesktopPipe(request) {
  const name = `aily-hub-${getBuildProduct()}-${request}`;
  if (process.platform === 'win32') return `\\\\.\\pipe\\${name}`;
  const id = require('node:crypto').createHash('sha256').update(name).digest('hex').slice(0, 32);
  return path.join(os.tmpdir(), `ah-${id}`);
}

function forwardHubDesktopAuthorization(value) {
  return new Promise((resolve, reject) => {
    let request;
    try { request = parseHubDesktopProtocol(value).request; } catch (error) { reject(error); return; }
    const socket = require('node:net').createConnection(hubDesktopPipe(request));
    let reply = '';
    const fail = () => { socket.destroy(); reject(new Error('Hub handoff unavailable')); };
    socket.on('error', fail);
    socket.setTimeout(2000, fail);
    socket.once('connect', () => socket.write(`${value}\n`));
    socket.on('data', chunk => { reply += chunk.toString('utf8'); if (reply.length > 16) fail(); });
    socket.once('end', () => {
      socket.destroy();
      if (reply === 'ok\n') resolve(); else fail();
    });
  });
}

async function beginHubDesktopRequest(event, request, hubOrigin) {
  const sender = event.sender, frame = event.senderFrame;
  if (typeof request !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(request) || frame !== sender.mainFrame
      || !hubDesktopWebOrigins.has(hubOrigin) || sender.isDestroyed() || !BrowserWindow.fromWebContents(sender)
      || hubDesktopRequests.has(request)
      || [...hubDesktopRequests.values()].some(entry => entry.sender === sender)) return false;
  const pipe = hubDesktopPipe(request);
  const entry = { sender, expiresAt: Date.now() + 120000, close: null, relay: null };
  const navigated = (_event, _url, _inPlace, isMainFrame) => { if (isMainFrame) entry.close(); };
  const server = require('node:net').createServer(socket => {
    let input = '', handled = false;
    socket.on('error', () => {});
    socket.setTimeout(2000, () => socket.destroy());
    socket.on('data', chunk => {
      if (handled) return;
      input += chunk.toString('utf8');
      if (Buffer.byteLength(input) > 8192) { socket.destroy(); return; }
      if (!input.includes('\n')) return;
      handled = true;
      try {
        const data = parseHubDesktopProtocol(input.slice(0, input.indexOf('\n')));
        if (data.request !== request || hubDesktopRequests.get(request) !== entry || entry.relay
            || Date.now() >= entry.expiresAt || sender.isDestroyed() || sender.mainFrame !== frame) throw new Error();
        if (data.relay_uri) {
          if (data.relay_uri !== hubOrigin + hubDesktopRelayPath
              && data.relay_uri !== 'https://hubapi.aily.pro' + hubDesktopRelayPath) throw new Error();
          entry.relay = { uri: data.relay_uri, state: data.state, frame };
          server.close();
        } else {
          entry.close();
        }
        frame.send('hub-desktop-authorize', data);
        socket.end('ok\n');
      } catch { socket.end('stale\n'); }
    });
  });
  const timer = setTimeout(() => entry.close(), 120000);
  timer.unref();
  entry.close = () => {
    if (hubDesktopRequests.get(request) !== entry) return;
    hubDesktopRequests.delete(request);
    clearTimeout(timer);
    sender.removeListener('destroyed', entry.close);
    sender.removeListener('did-start-navigation', navigated);
    if (server.listening) server.close();
  };
  hubDesktopRequests.set(request, entry);
  sender.once('destroyed', entry.close);
  sender.on('did-start-navigation', navigated);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(pipe, () => {
        if (hubDesktopRequests.get(request) !== entry) { server.close(); reject(new Error()); return; }
        try {
          if (process.platform !== 'win32') fs.chmodSync(pipe, 0o600);
          resolve();
        } catch { reject(new Error('Hub handoff unavailable')); }
      });
    });
    server.on('error', () => entry.close());
    return true;
  } catch { entry.close(); return false; }
}

async function relayHubDesktopCode(event, request, state, code) {
  const entry = hubDesktopRequests.get(request);
  if (!entry?.relay || !isCurrentMainRenderer(event.sender) || event.sender !== entry.sender
      || event.senderFrame !== entry.relay.frame || event.senderFrame !== event.sender.mainFrame
      || Date.now() >= entry.expiresAt || state !== entry.relay.state
      || typeof code !== 'string' || !code || code.length > 1024) return false;
  entry.close();
  const response = await fetch(entry.relay.uri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ request, state, code }),
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  await response.body?.cancel();
  return response.ok;
}

// A protocol-launched process only forwards to an already registered local owner.
const hubDesktopLaunch = process.argv.find(isHubDesktopProtocol);
if (hubDesktopLaunch) {
  forwardHubDesktopAuthorization(hubDesktopLaunch).then(() => app.exit(0), () => app.exit(1));
  return;
}

// 历史通知只转发给发起进程，不分配新 profile 或创建空窗口。
const { isNotificationActivationUrl, forwardNotificationActivation } = require('./notification-activation');
const notificationActivationUrl = isWin32 && process.argv.find(value => isNotificationActivationUrl(value, getBuildProduct()));

if (notificationActivationUrl) {
  forwardNotificationActivation(notificationActivationUrl, getBuildProduct()).then(
    () => app.exit(0),
    error => { console.warn('通知所属窗口已不可用:', error.message); app.exit(1); },
  );

  return;
}

// OAuth实例管理
const OAUTH_STATE_FILE = 'oauth-instances.json';

// 获取OAuth状态文件路径
function getOAuthStateFilePath() {
  // 获取原始用户数据路径（在设置实例隔离之前的路径）
  let originalUserDataPath;

  if (shouldUseMultiInstance()) {
    // 在多实例模式下，需要获取原始的用户数据路径
    const currentPath = app.getPath('userData');
    const instancesMatch = currentPath.match(/(.*)[/\\]instances[/\\][^/\\]+$/);

    if (instancesMatch) {
      originalUserDataPath = instancesMatch[1];
    } else {
      // 如果路径不包含 instances，可能是第一次运行或路径格式不同
      originalUserDataPath = currentPath;
    }
  } else {
    originalUserDataPath = app.getPath('userData');
  }

  return path.join(originalUserDataPath, OAUTH_STATE_FILE);
}

// 注册当前实例为OAuth发起者
function registerOAuthInstance(state) {
  try {
    const stateFilePath = getOAuthStateFilePath();
    const currentUserDataPath = app.getPath('userData');

    const instanceInfo = {
      instanceId: process.pid, // 使用进程ID作为实例标识
      userDataPath: currentUserDataPath,
      timestamp: Date.now(),
      state: state
    };

    // console.log('注册OAuth实例信息:', {
    //   state,
    //   instanceId: instanceInfo.instanceId,
    //   userDataPath: currentUserDataPath,
    //   stateFilePath
    // });

    let oauthStates = {};

    if (fs.existsSync(stateFilePath)) {
      try {
        oauthStates = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
      } catch (error) {
        console.warn('读取OAuth状态文件失败，将创建新文件:', error);

        oauthStates = {};
      }
    }

    oauthStates[state] = instanceInfo;
    // 清理超过10分钟的过期状态
    const now = Date.now();

    Object.keys(oauthStates).forEach(key => {
      if (now - oauthStates[key].timestamp > 10 * 60 * 1000) {
        delete oauthStates[key];
      }
    });

    // 确保状态文件目录存在
    const stateFileDir = path.dirname(stateFilePath);

    if (!fs.existsSync(stateFileDir)) {
      fs.mkdirSync(stateFileDir, { recursive: true });
    }

    fs.writeFileSync(stateFilePath, JSON.stringify(oauthStates, null, 2));

    // console.log('已注册OAuth状态:', state, '实例ID:', instanceInfo.instanceId);
    // console.log('OAuth状态文件内容:', oauthStates);

    return instanceInfo;
  } catch (error) {
    console.error('注册OAuth实例失败:', error);

    return null;
  }
}

// 查找OAuth回调对应的实例
function findOAuthInstance(state) {
  try {
    const stateFilePath = getOAuthStateFilePath();

    console.log('查找OAuth实例，状态文件路径:', stateFilePath);

    if (!fs.existsSync(stateFilePath)) {
      console.log('OAuth状态文件不存在:', stateFilePath);

      return null;
    }

    const oauthStates = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));

    console.log('OAuth状态文件内容:', oauthStates);
    console.log('查找状态:', state);

    const instanceInfo = oauthStates[state];

    if (instanceInfo) {
      console.log('找到匹配的实例信息:', instanceInfo);

      // 检查实例是否仍然存在（通过检查用户数据目录）
      if (fs.existsSync(instanceInfo.userDataPath)) {
        console.log('目标实例目录存在:', instanceInfo.userDataPath);

        return instanceInfo;
      } else {
        console.log('目标实例目录不存在，清理状态:', instanceInfo.userDataPath);

        // 清理不存在的实例
        delete oauthStates[state];

        fs.writeFileSync(stateFilePath, JSON.stringify(oauthStates, null, 2));
      }
    } else {
      console.log('未找到匹配的实例信息，可用状态:', Object.keys(oauthStates));
    }

    return null;
  } catch (error) {
    console.error('查找OAuth实例失败:', error);

    return null;
  }
}

// 向指定实例发送OAuth回调数据
function sendOAuthCallbackToInstance(instanceInfo, callbackData) {
  try {
    // 创建一个临时文件来传递回调数据给目标实例
    const callbackFilePath = path.join(instanceInfo.userDataPath, 'oauth-callback.json');

    fs.writeFileSync(callbackFilePath, JSON.stringify({
      ...callbackData,
      timestamp: Date.now()
    }));

    console.log('已将OAuth回调数据写入目标实例文件:', callbackFilePath);

    return true;
  } catch (error) {
    console.error('发送OAuth回调数据失败:', error);

    return false;
  }
}

// 检查指定 PID 的进程是否仍在运行
function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

function hasOtherRunningInstances() {
  const currentUserDataPath = app.getPath('userData');
  const baseUserDataPath = currentUserDataPath.replace(/[/\\]instances[/\\][^/\\]+$/, '');
  const instancesDirectory = path.join(baseUserDataPath, 'instances');

  if (!fs.existsSync(instancesDirectory)) return false;

  try {
    return fs.readdirSync(instancesDirectory, { withFileTypes: true }).some((entry) => {
      if (!entry.isDirectory() || !/^instance-\d+$/.test(entry.name)) return false;

      const lockFilePath = path.join(instancesDirectory, entry.name, 'instance.lock');

      if (!fs.existsSync(lockFilePath)) return false;

      try {
        const lock = JSON.parse(fs.readFileSync(lockFilePath, 'utf8'));

        return lock.pid !== process.pid && isProcessRunning(Number(lock.pid));
      } catch {
        return false;
      }
    });
  } catch (error) {
    console.warn('扫描其他应用实例失败，延后子应用更新:', error.message || error);

    return true;
  }
}

// 清理实例目录中导致启动变慢的 Chromium 缓存（保留 HTTP 缓存）
function clearSlowCaches(instancePath) {
  const slowCacheDirs = ['GPUCache', 'Code Cache'];

  for (const dir of slowCacheDirs) {
    const dirPath = path.join(instancePath, dir);

    if (fs.existsSync(dirPath)) {
      try {
        fs.rmSync(dirPath, { recursive: true, force: true });
      } catch (e) {
        console.warn(`清理 ${dir} 失败:`, e.message);
      }
    }
  }
}

// Keep the native profile lease until the process actually exits. Releasing
// it during will-quit would allow a new process to reuse Chromium's directory
// while the previous browser process is still shutting down.
let heldInstanceProfile = null;

function setupPooledUserDataPath() {
  const { claimInstanceProfile } = require('./instance-profile-pool');

  heldInstanceProfile = claimInstanceProfile(app.getPath('userData'));

  clearSlowCaches(heldInstanceProfile.path);
  app.setPath('userData', heldInstanceProfile.path);
  console.log('实例用户数据目录:', heldInstanceProfile.path);

  return heldInstanceProfile.path;
}

// 检查是否需要多实例模式
function shouldUseMultiInstance() {
  // 启用多实例模式，允许同时运行多个实例
  return true;
}

// 只有在需要多实例时才设置独立的用户数据目录
if (shouldUseMultiInstance()) {
  // 检查是否是协议启动
  const isProtocolLaunch = process.argv.some(isSupportedProtocolUrl);

  if (!isProtocolLaunch) {
    // 只有非协议启动才设置实例隔离
    setupPooledUserDataPath();
  } else {
    console.log('协议启动，跳过实例隔离设置');
  }
}

const usesMacDevelopmentProtocol = process.platform === 'darwin' && process.defaultApp;

if (!repairBootstrap && !usesMacDevelopmentProtocol) {
  for (const protocol of PROTOCOLS) {
    app.removeAsDefaultProtocolClient(protocol);
  }
}

const args = process.argv.slice(1);
const serve = args.some((val) => val === "--serve");
const devRendererOrigin = serve
  ? rendererOverride(process.env.AILY_DEV_RENDERER_ORIGIN) || rendererOverride(process.env.AILY_DEV_RENDERER_URL) || 'http://localhost:4200'
  : null;
process.env.DEV = serve;

let packagedRendererServer;

async function ensurePackagedRendererServerStarted() {
  if (serve) return null;

  packagedRendererServer ??= createPackagedRendererServer(loadPackagedRendererSecurityOptions());

  return packagedRendererServer.start({
    rootDirectory: path.join(__dirname, "..", "renderer"),
  });
}

function resolveAppRendererUrl(hash = "") {
  if (!serve) {
    return packagedRendererServer.rendererUrl(hash);
  }

  return resolveDevRendererUrl(hash, devRendererOrigin);
}

function loadAppRenderer(targetWindow, hash = "") {
  return targetWindow.loadURL(resolveAppRendererUrl(hash));
}

// Angular dev server 会把依赖预构建到 .angular/cache 下；重启后路径可能变化。
// 开发态若继续复用 Electron 的 HTTP cache，容易命中已失效的旧 chunk URL
if (serve) {
  app.commandLine.appendSwitch('disable-http-cache');
}

// 注册协议处理
for (const protocol of repairBootstrap ? [] : PROTOCOLS) {
  // macOS development registers its dedicated receiver when login starts.
  if (usesMacDevelopmentProtocol) continue;

  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(protocol, process.execPath, createDevelopmentProtocolArgs({
        appEntry: path.resolve(process.argv[1]),
        product: getBuildProduct(),
        serve,
      }));
    }
  } else {
    app.setAsDefaultProtocolClient(protocol);
  }
}

// 文件关联处理
let pendingFileToOpen = null;
const startupProjectOpen = require('./project-open-path').createProjectStartupOpen();
let projectOpenRendererReady = false;
const pendingProjectImports = [];
let projectImportRunning = false;
ipcMain.on('project-open-ready', (event) => {
  if (mainWindow && event.sender === mainWindow.webContents) {
    projectOpenRendererReady = true;

    if (pendingFileToOpen) void updateMainWindowWithPendingData();
    void processPendingProjectImports();
    if (repairBootstrap && !repairBootstrapStarted) {
      repairBootstrapStarted = true;

      void requestMainWindow('cli-bridge:blockly-live-operation', 'cli-bridge:blockly-live-operation:response',
        { operation: 'project_repair_bootstrap', params: {} }, 130000).then(result => {
        repairBootstrap.complete(result?.loadStatus, result?.normalizationTransitions);
      }).catch(error => { repairBootstrap.failed(); console.error('Independent repair bootstrap failed:', error.message); });
    }
  }
});

ipcMain.handle('project-repair-admission', event => {
  if (!repairBootstrap || event.sender !== mainWindow?.webContents) return null;

  return repairBootstrap.admission();
});

ipcMain.handle('project-repair-environment-ensure', async (event, sourceProject, requestId) => {
  if (event.sender !== mainWindow?.webContents || repairBootstrap) throw new Error('Only the original host renderer may launch its completed repair fork.');

  repairEnvironmentController ??= createRepairEnvironmentController({ appDataPath: process.env.AILY_APPDATA_PATH,
    execPath: process.execPath, appPath: app.getAppPath(), serve,
    sourceRendererGeneration: () => rendererGeneration,
    sourceViewRetained: record => record.parentHostPid === process.pid && record.sourceRendererGeneration === rendererGeneration && !!mainWindow && !mainWindow.isDestroyed()
      && !mainWindow.webContents.isDestroyed() && projectLock.normalizeProjectPathLoose(getOpenedProjectPathFromWindow()) === projectLock.normalizeProjectPathLoose(record.sourceProject) });

  return repairEnvironmentController.ensure(sourceProject, requestId);
});

ipcMain.handle('project-repair-fork-policy', (event, params) => {
  if (event.sender !== mainWindow?.webContents) throw new Error('Fork policy is private to the active renderer.');

  return repairForkPolicy(repairBootstrap?.record, params, getOpenedProjectPathFromWindow());
});

let pendingRoute = null;
let pendingQueryParams = null;
/** 当前选中的项目。主进程可能还持有其他标签页或切换目标的锁。 */
let heldProjectLockNormalized = null;
const projectViewNavigation = createProjectViewNavigation(projectLock);
const provisionalProjectViews = new Map();

/** 主进程读取 i18n JSON：开发态在仓库 public；打包后 Angular 资源在 app.asar/renderer */
function getMainProcessI18nJsonPath(pack) {
  const file = path.join(pack, `${pack}.json`);

  if (app.isPackaged) {
    return path.join(__dirname, "..", "renderer", "i18n", file);
  }

  return path.join(__dirname, "..", "public", "i18n", file);
}

function getMenuStringForMain(key, fallback) {
  try {
    const loc = (app.getLocale() || "").toLowerCase();
    const pack = loc.startsWith("zh") ? "zh_cn" : "en";
    const fp = getMainProcessI18nJsonPath(pack);

    if (!fs.existsSync(fp)) {
      return fallback;
    }

    const j = JSON.parse(fs.readFileSync(fp, "utf8"));
    const v = j.MENU && j.MENU[key];

    return v || fallback;
  } catch (e) {
    console.warn("getMenuStringForMain:", e);

    return fallback;
  }
}

// File association and companion-app handoff both use the renderer's guarded open entry.
function handleCommandLineArgs(argv, cwd = process.cwd()) {
  const projectPath = require('./project-open-path').projectDirectoryFromArgs(argv, cwd);

  if (projectPath) {
    startupProjectOpen.invalidate();

    pendingFileToOpen = projectPath;

    return true;
  }

  // 处理路由参数
  const routeArg = argv.find(arg => arg.startsWith('--route='));

  if (routeArg) {
    startupProjectOpen.invalidate();

    if (pendingFileToOpen && typeof pendingFileToOpen !== 'string') pendingFileToOpen = null;

    pendingRoute = routeArg.replace('--route=', '');

    console.log('Found route parameter:', pendingRoute);
  }

  // 处理查询参数
  const queryArg = argv.find(arg => arg.startsWith('--query='));

  if (queryArg) {
    try {
      const queryString = queryArg.replace('--query=', '');

      pendingQueryParams = JSON.parse(decodeURIComponent(queryString));

      console.log('Found query parameters:', pendingQueryParams);
    } catch (error) {
      console.error('解析查询参数失败:', error);
    }
  }

  return !!(routeArg || queryArg);
}

// 在应用启动时处理命令行参数
handleCommandLineArgs(process.argv);

function protocolLogValue(value) {
  if (typeof value === 'string' && /^(abis|acis|ailyblockly|ailycoder):\/\/auth\/hub(?:[?#]|$)/i.test(value)) return '[Hub desktop handoff]';
  // Download URLs may contain signed query parameters; keep them out of application logs.
  return typeof value === 'string' && /^(abis|acis|ailyblockly|ailycoder):\/\/project\/import(?:[?#]|$)/i.test(value)
    ? '[project import]' : value;
}

const cloudProjectOpenQueue = createCloudProjectOpenQueue(
  () => isCurrentRendererGenerationReady(),
  request => mainWindow.webContents.send('open-cloud-project', request),
);

function handleProtocol(url) {
  console.log('收到协议链接:', protocolLogValue(url));

  try {
    const urlObj = new URL(url);

    if (!isSupportedProtocolUrl(url)) return;
    if (cloudProjectOpenQueue.receive(url, getBuildProduct())) {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
      return;
    }

    // 自定义协议URL中，hostname 可能包含路径的第一部分
    // 例如 abis://auth/callback 或 acis://auth/callback 中，hostname='auth', pathname='/callback'
    // 需要重新构建完整路径
    let fullPath = urlObj.pathname;

    if (urlObj.hostname && urlObj.hostname !== '') {
      fullPath = '/' + urlObj.hostname + urlObj.pathname;
    }

    if (fullPath === '/project/import') {
      const archiveUrl = require('./project-url-import').parseProjectImportUrl(url, getBuildProduct());
      if (!pendingProjectImports.includes(archiveUrl)) pendingProjectImports.push(archiveUrl);
      void processPendingProjectImports();
      return;
    }

    if (fullPath === '/auth/hub') {
      void forwardHubDesktopAuthorization(url).catch(() => console.warn('Hub desktop handoff unavailable'));
      return;
    }

    // 检查是否是OAuth回调（使用完整路径）
    if (fullPath === '/auth/callback') {
      const searchParams = urlObj.searchParams;
      const code = searchParams.get('code');
      const state = searchParams.get('state');
      const error = searchParams.get('error');
      const errorDescription = searchParams.get('error_description');

      console.log('OAuth回调参数:', { code, state, error, errorDescription });

      // 构建回调数据
      const callbackData = {
        code,
        state,
        error,
        error_description: errorDescription
      };

      // 如果有state，尝试找到对应的实例
      if (state) {
        const targetInstance = findOAuthInstance(state);

        if (targetInstance) {
          console.log('找到目标实例:', targetInstance.instanceId, '当前实例路径:', app.getPath('userData'));

          // 如果目标实例就是当前实例
          if (targetInstance.userDataPath === app.getPath('userData')) {
            console.log('OAuth回调属于当前实例');

            if (mainWindow && mainWindow.webContents) {
              mainWindow.webContents.send('oauth-callback', callbackData);

              // 将窗口置前显示
              if (mainWindow.isMinimized()) {
                mainWindow.restore();
              }

              mainWindow.focus();
              mainWindow.show();
            } else {
              // 如果窗口不存在，存储回调数据以便稍后处理
              global.pendingOAuthCallback = callbackData;
            }
          } else {
            // OAuth回调属于其他实例，发送数据给目标实例并退出当前进程
            console.log('OAuth回调属于其他实例，转发回调数据到:', targetInstance.userDataPath);

            const success = sendOAuthCallbackToInstance(targetInstance, callbackData);

            if (success) {
              console.log('OAuth回调数据已转发，当前实例将退出');

              // 延迟退出，确保数据写入完成
              setTimeout(() => {
                app.quit();
              }, 100);
            } else {
              console.error('转发OAuth回调数据失败');
              // 转发失败时，也尝试在当前实例处理
              console.warn('转发失败，尝试在当前实例处理OAuth回调');

              if (mainWindow && mainWindow.webContents) {
                mainWindow.webContents.send('oauth-callback', callbackData);

                if (mainWindow.isMinimized()) {
                  mainWindow.restore();
                }

                mainWindow.focus();
                mainWindow.show();
              } else {
                global.pendingOAuthCallback = callbackData;
              }
            }
          }

          return;
        } else {
          console.warn('未找到对应的OAuth实例，state:', state, '将在当前实例处理');
        }
      } else {
        console.warn('OAuth回调缺少state参数');
      }

      // 如果没有找到对应实例或没有state，在当前实例处理
      console.log('在当前实例处理OAuth回调');

      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('oauth-callback', callbackData);

        // 将窗口置前显示
        if (mainWindow.isMinimized()) {
          mainWindow.restore();
        }

        mainWindow.focus();
        mainWindow.show();
      } else {
        // 如果窗口不存在，存储回调数据以便稍后处理
        global.pendingOAuthCallback = callbackData;
      }

      return;
    }

    // 检查是否是打开示例列表
    // 移除末尾斜杠以兼容不同情况
    const normalizedPath = fullPath.replace(/\/$/, '');

    if (normalizedPath === '/examples' || normalizedPath === '/open-examples' || normalizedPath === '/open-template') {
      const searchParams = urlObj.searchParams;
      const keyword = searchParams.get('keyword');
      const id = searchParams.get('templateId') || searchParams.get('id');
      const sessionId = searchParams.get('sessionId');
      const params = searchParams.get('params');
      const version = searchParams.get('version');
      // 优先使用 keyword，如果有 id 则作为 keyword
      const searchKeyword = keyword || id || '';

      console.log('打开示例列表:', { keyword, id, params, version, searchKeyword });

      const data = {
        keyword: searchKeyword,
        id: id || '',
        sessionId: sessionId || '',
        params: params || '',
        version: version || ''
      };

      if (isCurrentRendererGenerationReady()) {
        mainWindow.webContents.send('open-example-list', data);

        if (mainWindow.isMinimized()) {
          mainWindow.restore();
        }

        mainWindow.focus();
        mainWindow.show();
      } else {
        // 如果窗口不存在或未就绪，存储数据以便稍后处理
        console.log('窗口未就绪，缓存示例列表请求');

        global.pendingExampleListOpen = data;
      }

      return;
    }

    // 处理其他协议链接
    // dialog.showMessageBox({ message: `收到协议：${url}` });
  } catch (error) {
    console.error('解析协议链接失败:', error);
    // dialog.showErrorBox('协议错误', `无法解析协议链接: ${url}`);
  }
}

async function processPendingProjectImports() {
  if (projectImportRunning || !projectOpenRendererReady) return;
  projectImportRunning = true;
  try {
    while (pendingProjectImports.length && projectOpenRendererReady) {
      const archiveUrl = pendingProjectImports[0];
      try {
        const { resolveProjectImportRoot, importProjectUrl } = require('./project-url-import');
        const projectRoot = resolveProjectImportRoot(process.env.AILY_PROJECT_PATH, {
          documents: app.getPath('documents'), home: os.homedir(),
        });
        const directory = await importProjectUrl({
          url: archiveUrl, product: getBuildProduct(),
          projectRoot, sevenZipPath: process.env.AILY_7ZA_PATH,
        });
        pendingFileToOpen = directory;
        await updateMainWindowWithPendingData();
      } catch (error) {
        await dialog.showMessageBox({ type: 'error', title: '工程导入失败', message: error.message });
      } finally {
        pendingProjectImports.shift();
      }
    }
  } finally { projectImportRunning = false; }
}

// ipc handlers模块
const { registerTerminalHandlers, killAllTerminals, getActiveTerminals } = require("./terminal");

const {
  registerWindowHandlers,
  forceStopChildToolByCatalogId,
  listChildToolHoldersForCatalogId,
  getRunningSubappConfig,
  nativeSubappRegistry,
  browserExecutionRegistry,
  beginWindowShutdown,
  stopAllChildToolSessions,
} = require("./window");

const { createApplicationQuitCoordinator } = require('./application-quit');
let libraryDependenciesRegistered = false;
const projectLibraries = new (require('./library-dependencies').LibraryDependencies)();
const librarySessions = new (require('./library-dependency-sessions').LibraryDependencySessions)(projectLibraries);

async function runProjectLibraryOperation(operation, projectPath, request, transaction) {
  try {
    return await librarySessions.run(operation, projectPath, request, transaction);
  } finally {
    if (!['status', 'capabilities', 'observeEnvironment'].includes(operation) && !librarySessions.sessions.has(projectLibraries.root(projectPath)) && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('library-dependencies:changed', { projectPath, ...projectLibraries.status(projectPath) });
    }
  }
}

const { registerNpmHandlers, killAllNpmProcesses, killOwnerProjectNpmProcesses, hasOwnerProjectNpmProcesses, getActiveNpmProcesses, beginNpmShutdown } = require("./npm");
const { cancelProjectTaskScope, isProjectTaskScopeCancelled, readProjectTaskScope } = require('./project-task-scope');
const { registerUpdaterHandlers } = require("./updater");
const { registerCmdHandlers, killAllCmdProcesses, killOwnerProjectCmdProcesses, hasOwnerProjectCmdProcesses, getActiveCmdProcesses, beginCommandShutdown } = require("./cmd");
const { registerAilyServicesStreamHandlers, cancelAllAilyServicesStreams, getActiveAilyServicesStreams } = require("./aily-services-stream");

const {
  executeWebviewFetch,
  executeWebviewSearch,
  getWebviewBridgeStatus,
  registerWebviewBridgeHandlers,
  wakeWebviewBridge,
} = require("./webview-bridge");

const { registerMCPHandlers } = require("./mcp");
const { withAuthCredentialsLock, beginAuthCredentialsShutdown, releaseAllAuthCredentialsLocks } = require('./auth-credentials-lock');
const { registerAppDataResourceCleanupHandlers } = require('./appdata-resource-cleanup');
const { createBuildDeliveryAuthority } = require('./build-delivery-authority');
const { captureSimulatorCompilationBinding } = require('./simulator-compilation-profile');
let buildDeliveryAuthority;
let cloudBuildController;
let windowController;
let simulatorDebugPreviewRegistered = false;
// debug模块
const { initLogger, registerLoggerHandlers } = require("./logger");
// tools
const { registerToolsHandlers } = require("./tools");
const { registerNotificationHandlers } = require("./notification");
const { registerProbeRsHandlers } = require("./probe-rs");
const { registerBleHandlers, registerWebBluetoothChooser } = require("./ble");

const {
  buildSubappIndexUrl,
  registerSubappManagerHandlers,
  prepareStableSubapps,
  setChatBetaAccess,
  resolveSubappRoot,
} = require("./subapp-manager");

const {
  loadBundledSubappReleaseTrustRoot,
} = require("./subapp-release-trust-root");

const { shouldBeginRendererGeneration, createRendererCommandGate } = require("./renderer-lifecycle");
const rendererCommandGate = createRendererCommandGate();
// DOM 出现后，渲染进程还要等 ngOnInit 发来 renderer-ready。这段只覆盖启动握手，不占用整段操作超时。
const RENDERER_STARTUP_WAIT_MS = 20000;
let mainWindow;
let userConf;
let processHealthDiagnosticsRegistered = false;

let projectContextState = {
  workspace: null,
  coderWorkspace: null,
  version: 0,
};
let readHostAccessToken;
let revokeBetaAccess;
let hostAuthState = {
  authenticated: false,
  version: 0,
};

function registerProcessHealthDiagnostics() {
  if (processHealthDiagnosticsRegistered) return;

  processHealthDiagnosticsRegistered = true;

  app.on('render-process-gone', (_event, webContents, details) => {
    console.error('[ProcessHealth][RendererGone]', JSON.stringify({
      reason: details.reason,
      exitCode: details.exitCode,
      webContentsId: webContents?.id,
      url: sanitizeDiagnosticUrl(webContents),
      gpuFeatureStatus: app.getGPUFeatureStatus(),
      processes: summarizeAppProcessMetrics()
    }));
  });

  app.on('child-process-gone', (_event, details) => {
    console.error('[ProcessHealth][ChildGone]', JSON.stringify({
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      serviceName: details.serviceName,
      name: details.name,
      gpuFeatureStatus: app.getGPUFeatureStatus(),
      processes: summarizeAppProcessMetrics()
    }));
  });

  console.info('[ProcessHealth][GPUFeatureStatus]', JSON.stringify(app.getGPUFeatureStatus()));

  void app.getGPUInfo('basic')
    .then(info => console.info('[ProcessHealth][GPUInfo]', JSON.stringify(info)))
    .catch(error => console.warn('[ProcessHealth][GPUInfoFailed]', error));
}

function sanitizeDiagnosticUrl(webContents) {
  try {
    const rawUrl = webContents?.getURL?.() || '';

    if (!rawUrl) return '';

    const parsed = new URL(rawUrl);

    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '';
  }
}

function summarizeAppProcessMetrics() {
  return app.getAppMetrics().map(metric => ({
    pid: metric.pid,
    type: metric.type,
    name: metric.name,
    serviceName: metric.serviceName,
    cpuPercent: metric.cpu?.percentCPUUsage,
    workingSetSize: metric.memory?.workingSetSize,
    peakWorkingSetSize: metric.memory?.peakWorkingSetSize,
    privateBytes: metric.memory?.privateBytes
  }));
}

// === CLI Bridge：供外部 CLI 通过本地回环接口驱动主程序（附加能力） ===
let cliBridge = null;
let projectCrashResume = null;
const dispatchedProjectCreates = new Map();
const dispatchedProjectNavigations = new Map();
const PROJECT_CREATE_RECOVERY_RETENTION_MS = 600_000;

function retainDispatchedProjectCreate(payload, generation) {
  const reference = readProjectCreateRecovery({ ...payload.params, originalInstanceId: cliBridge?.getInstanceId?.() });
  const sourceProject = payload.lifecycle?.sourceProject;
  const now = Date.now();

  if (!reference || reference.createRequest.rendererGeneration !== generation
    || reference.createRequest.deadlineAt <= now || reference.createRequest.deadlineAt > now + 310_000
    || sourceProject !== null && (typeof sourceProject !== 'string' || !path.isAbsolute(sourceProject))) return;

  for (const [id, candidate] of dispatchedProjectCreates) {
    if (candidate.createRequest.deadlineAt + PROJECT_CREATE_RECOVERY_RETENTION_MS < now) dispatchedProjectCreates.delete(id);
  }

  const id = reference.createRequest.requestId;

  if (dispatchedProjectCreates.size < 512 && !dispatchedProjectCreates.has(id)) {
    dispatchedProjectCreates.set(id, { ...reference, sourceProject });
  }
}

function retainDispatchedNavigation(payload, generation) {
  const { navigationRequest, navigationSessionId } = payload.params;

  const reference = readProjectNavigationRecovery({ version: 1, navigationRequest, sessionId: navigationSessionId,
    originalTargetPid: process.pid, originalInstanceId: cliBridge?.getInstanceId?.() });

  const now = Date.now(), source = payload.lifecycle?.sourceProject;
  const active = getOpenedProjectPathFromWindow();

  const current = source === null ? !active : ownsProjectNavigation(source)
    && projectLock.normalizeProjectPathLoose(source) === projectLock.normalizeProjectPathLoose(active);

  if (!reference || !current || navigationRequest.rendererGeneration !== generation
    || navigationRequest.deadlineAt <= now || navigationRequest.deadlineAt > now + 310_000
    || navigationRequest.sourceProject !== source || navigationRequest.operation !== payload.operation) {
    return { ok: false, code: 'PROJECT_NAVIGATION_RECEIPT_SCOPE_INVALID', commandDispatched: false };
  }

  for (const [id, claim] of dispatchedProjectNavigations) {
    if (claim.reference.navigationRequest.deadlineAt + PROJECT_CREATE_RECOVERY_RETENTION_MS < now)
      dispatchedProjectNavigations.delete(id);
  }

  const id = navigationRequest.requestId;

  if (dispatchedProjectNavigations.has(id) || dispatchedProjectNavigations.size >= 512)
    return { ok: false, code: 'PROJECT_NAVIGATION_REQUEST_REUSED', commandDispatched: false };

  let sourceAttachment;

  if (source) {
    try { sourceAttachment = projectLock.captureHeldView(source)?.attachment; }
    catch { return { ok: false, code: 'PROJECT_NAVIGATION_SOURCE_CHANGED', commandDispatched: false }; }

    if (!sourceAttachment)
      return { ok: false, code: 'PROJECT_NAVIGATION_SOURCE_CHANGED', commandDispatched: false };
  }

  const retained = projectCrashResumeController()?.recordNavigation(reference, null, sourceAttachment);

  if (!retained?.ok) return { ok: false, code: retained?.code || 'PROJECT_NAVIGATION_STORAGE_UNAVAILABLE', commandDispatched: false };

  dispatchedProjectNavigations.set(id, { reference, sourceAttachment });

  return undefined;
}

function projectCrashResumeController() {
  if (!projectCrashResume && process.env.AILY_APPDATA_PATH) {
    projectCrashResume = createProjectCrashResume({ stateDirectory: process.env.AILY_APPDATA_PATH,
      profileKey: path.resolve(app.commandLine.getSwitchValue('user-data-dir') || app.getPath('userData')),
      onWarning: warning => console.warn('Project crash navigation:', warning) });
  }

  return projectCrashResume;
}

app.on('quit', () => { projectCrashResume?.suspend(); });

/** 导航主窗口到指定 hash（复用 dev/prod 既有加载方式） */
function navigateMainWindowHash(targetHash) {
  if (!mainWindow || !mainWindow.webContents || mainWindow.isDestroyed()) {
    return false;
  }

  void loadAppRenderer(mainWindow, targetHash);

  try {
    if (mainWindow.isMinimized()) mainWindow.restore();

    mainWindow.focus();
    mainWindow.show();
  } catch (_) {
    /* ignore */
  }

  return true;
}

/** 从当前窗口 URL 中解析正在打开的项目路径（反映 GUI 打开的项目） */
function getOpenedProjectPathFromWindow() {
  try {
    const currentUrl = mainWindow && mainWindow.webContents ? mainWindow.webContents.getURL() : '';
    const m = currentUrl.match(/[?&]path=([^&]+)/);

    return m ? decodeURIComponent(m[1]) : null;
  } catch (_) {
    return null;
  }
}

function getSimulatorProjectName(sender) {
  if (sender !== mainWindow?.webContents) return '';

  const root = getOpenedProjectPathFromWindow();

  if (!root) return '';

  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

    return [manifest.nickname, manifest.name].find(value => typeof value === 'string' && value.trim())?.trim()
      || path.basename(root);
  } catch {
    return path.basename(root);
  }
}

function observeOriginalProjectCreate(operation, params) {
  const acknowledge = operation === 'project_create_acknowledge';
  const unconfirmed = { ok: true, operation, ...(acknowledge ? { acknowledged: false } : { activationCurrent: false }) };
  const query = readProjectCreateRecovery(params);

  if (!query || Object.keys(params).some(name => !['createRequest', 'recoverySessionId', 'originalInstanceId'].includes(name))) {
    return { ok: false, operation, code: 'PROJECT_CREATE_RECOVERY_SCOPE_INVALID', commandDispatched: false };
  }

  const opened = getOpenedProjectPathFromWindow();
  const observedView = isCurrentRendererGenerationReady() && opened && ownsProjectNavigation(opened) ? opened : null;
  const navigation = projectCrashResumeController();

  if (acknowledge) {
    if (!observedView) return unconfirmed;

    const acknowledged = navigation?.acknowledgeCreation(observedView, query)?.acknowledged === true;

    if (acknowledged) mainWindow.webContents.send('project-create-recovery-acknowledged', {
      project: opened, sessionId: query.recoverySessionId,
    });

    return { ok: true, operation, acknowledged };
  }

  const observed = navigation?.observeOriginalCreation(observedView, query);

  if (!observed?.ok || !observed.project || !observed.creation) return unconfirmed;

  const { project, attachment, creation } = observed;

  return { ok: true, operation, rendererGeneration, activationCurrent: observed.activationCurrent,
    ...(observed.activationViewId ? { activationViewId: observed.activationViewId } : {}), projectType: 'blockly',
    recovery: { version: 1, recoverySessionId: creation.recoverySessionId,
      originalInstanceId: creation.originalInstanceId, sourceProject: creation.sourceProject },
    createReceipt: { ...creation.createRequest, state: 'completed', activationCommitted: true,
      createdProject: project, createdAttachment: attachment },
    result: { ok: true, project, projectType: 'blockly' } };
}

function observeOriginalProjectNavigation(operation, params) {
  const reference = readProjectNavigationRecovery(params);

  if (!reference) return { ok: false, operation, code: 'PROJECT_NAVIGATION_RECEIPT_SCOPE_INVALID', commandDispatched: false };

  const opened = getOpenedProjectPathFromWindow();
  const ready = isCurrentRendererGenerationReady();
  const navigation = projectCrashResumeController();

  if (operation === 'project_navigation_acknowledge') {
    const acknowledged = !!opened && ready && ownsProjectNavigation(opened)
      && navigation?.acknowledgeNavigation(opened, reference)?.acknowledged === true;

    if (acknowledged) mainWindow.webContents.send('project-create-recovery-acknowledged', { project: opened, sessionId: reference.sessionId });

    return { ok: true, operation, acknowledged };
  }

  const observed = navigation?.observeNavigation(opened || null, reference);

  if (!observed?.ok || !observed.navigationReceipt) return { ok: true, operation, activationCurrent: false, rendererGeneration };

  const { version, originalTargetPid, originalInstanceId, sessionId } = reference;
  const activationCurrent = observed.activationCurrent && ready && (!opened || ownsProjectNavigation(opened));
  const activationDisposition = ready && (!opened || ownsProjectNavigation(opened)) ? observed.activationDisposition : 'unconfirmed';

  return { ok: true, operation, rendererGeneration, activationCurrent,
    activationDisposition, ...(observed.writerDisposition ? { writerDisposition: observed.writerDisposition } : {}),
    ...(ready && !opened && observed.resumeSource ? { resumeSource: observed.resumeSource } : {}),
    ...(activationCurrent && observed.activationViewId ? { activationViewId: observed.activationViewId } : {}),
    navigationRecovery: { version, originalTargetPid, originalInstanceId, sessionId },
    navigationReceipt: observed.navigationReceipt, result: observed.result };
}

function rendererCommandAvailability() {
  if (!mainWindow || !mainWindow.webContents || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
    return 'closed';
  }

  return isCurrentRendererGenerationReady() ? 'ready' : '';
}

function requestMainWindow(channel, responseChannel, payload, timeoutMs = 12000, signal, onDispatchedTimeout, onDispatch, onDispatchedAbort, onCheckProgress) {
  const deadline = Date.now() + timeoutMs;
  const startupDeadline = Date.now() + Math.min(Math.max(timeoutMs, 0), RENDERER_STARTUP_WAIT_MS);

  const dispatch = (resolve) => {
    if (signal?.aborted) {
      resolve({
        ok: false,
        ...(onDispatchedAbort ? { commandDispatched: false } : {}),
        errorCode: 'RENDERER_REQUEST_CANCELLED',
        message: 'Renderer request was cancelled.',
      });

      return;
    }

    if (rendererCommandAvailability() === 'closed') {
      resolve({ ok: false, errorCode: 'RENDERER_UNAVAILABLE', message: '主窗口不可用' });

      return;
    }

    if (!isCurrentRendererGenerationReady()) {
      resolve({ ok: false, errorCode: 'RENDERER_NOT_READY', message: '渲染进程尚未就绪' });

      return;
    }

    const lifecycleRejection = projectLifecycleRequestRejection(payload?.lifecycle, rendererGeneration);

    if (lifecycleRejection) { resolve(lifecycleRejection); return; }

    const remaining = deadline - Date.now();

    if (remaining <= 0) {
      resolve({ ok: false, commandDispatched: false, errorCode: 'RENDERER_RESPONSE_TIMEOUT', message: '等待渲染进程响应超时' });

      return;
    }

    const requestGeneration = rendererGeneration;
    const requestId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const monitor = channel === 'cli-bridge:blockly-live-operation' && remaining > 30000 && !onCheckProgress;
    let healthTimer, lastPulse = Date.now();
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(healthTimer);
      ipcMain.removeListener(responseChannel, listener);
      signal?.removeEventListener('abort', onAbort);
    };
    const expire = reason => {
      cleanup();
      // A lost renderer cannot prove whether a dispatched writer committed.
      // Keep the original operation eligible for receipt lookup only.
      const result = { ok: false, errorCode: 'RENDERER_RESPONSE_TIMEOUT', message: '等待渲染进程响应超时',
        ...(reason ? { reason } : {}) };
      if (!onDispatchedTimeout || rendererGeneration !== requestGeneration) { resolve(result); return; }
      Promise.resolve().then(() => onDispatchedTimeout(requestGeneration, requestId)).finally(() => resolve(result)).catch(() => {});
    };
    const watchRenderer = () => {
      if (rendererGeneration !== requestGeneration || rendererCommandAvailability() !== 'ready')
        return expire('renderer-disconnected');
      if (monitor && Date.now() - lastPulse >= 30000) return expire('renderer-unresponsive');
      healthTimer = setTimeout(watchRenderer, 1000);
    };
    let timer = setTimeout(expire, remaining);
    let dispatched = false;

    const listener = (event, message) => {
      if (!isCurrentMainRenderer(event.sender)
        || event.senderFrame !== mainWindow.webContents.mainFrame
        || rendererGeneration !== requestGeneration
        || readyRendererGeneration !== requestGeneration
        || !message
        || message.requestId !== requestId
        || Number(message.rendererGeneration) !== requestGeneration) {
        return;
      }
      if (message.ok === undefined && (message.rendererPulse === true || typeof message.checkStage === 'string')) {
        if (monitor && message.rendererPulse === true) lastPulse = Date.now();
        if (typeof message.checkStage === 'string') onCheckProgress?.(message.checkStage);
        return;
      }
      cleanup();
      resolve(message);
    };

    const onAbort = () => {
      clearTimeout(timer);
      if (dispatched && onCheckProgress) {
        cleanup();
        try { onDispatchedTimeout?.(requestGeneration, requestId); } catch { /* renderer already gone */ }
        resolve({ ok: false, code: 'ABS_CHECK_CANCELLED', candidateApplied: false });
        return;
      }
      if (dispatched && onDispatchedAbort) {
        // Give the original operation time to report its actual settlement.
        timer = setTimeout(expire, Math.min(remaining, 15000));
        onDispatchedAbort(requestGeneration, requestId);
        return;
      }
      cleanup();
      resolve({
        ok: false,
        ...(onDispatchedAbort ? { commandDispatched: false } : {}),
        errorCode: 'RENDERER_REQUEST_CANCELLED',
        message: 'Renderer request was cancelled.',
      });
    };

    ipcMain.on(responseChannel, listener);

    if (signal?.aborted) {
      onAbort();

      return;
    }

    signal?.addEventListener('abort', onAbort, { once: true });

    const refusal = onDispatch?.(requestGeneration);

    if (refusal?.commandDispatched === false) {
      cleanup();
      resolve(refusal);

      return;
    }
    dispatched = true;
    if (remaining > 1000) healthTimer = setTimeout(watchRenderer, 1000);
    try {
      mainWindow.webContents.send(channel, {
        ...payload,
        ...(monitor ? { rendererPulseDeadline: deadline } : {}),
        requestId,
        rendererGeneration: requestGeneration,
      });
    } catch {
      expire('renderer-disconnected');
    }
  };

  return new Promise((resolve) => {
    const cancelled = () => resolve({
      ok: false,
      ...(onDispatchedAbort ? { commandDispatched: false } : {}),
      errorCode: 'RENDERER_REQUEST_CANCELLED',
      message: 'Renderer request was cancelled.',
    });

    const waitUntilReady = () => {
      if (signal?.aborted) {
        cancelled();

        return;
      }

      const availability = rendererCommandAvailability();

      if (availability === 'closed') {
        resolve({ ok: false, errorCode: 'RENDERER_UNAVAILABLE', message: '主窗口不可用' });

        return;
      }

      if (availability === 'ready') {
        dispatch(resolve);

        return;
      }

      const remaining = startupDeadline - Date.now();

      if (remaining <= 0) {
        resolve({ ok: false, errorCode: 'RENDERER_NOT_READY', message: '渲染进程尚未就绪' });

        return;
      }

      console.info('[RendererLifecycle] command waiting for renderer', {
        generation: rendererGeneration,
        waitMs: remaining,
      });

      rendererCommandGate.wait(remaining, signal, rendererCommandAvailability).then((status) => {
        if (status === 'aborted') {
          cancelled();

          return;
        }

        if (status === 'closed') {
          resolve({ ok: false, errorCode: 'RENDERER_UNAVAILABLE', message: '主窗口不可用' });

          return;
        }

        if (status === 'ready') {
          if (isCurrentRendererGenerationReady()) dispatch(resolve);
          else if (Date.now() < startupDeadline) waitUntilReady();
          else resolve({ ok: false, errorCode: 'RENDERER_NOT_READY', message: '渲染进程尚未就绪' });

          return;
        }

        resolve({ ok: false, errorCode: 'RENDERER_NOT_READY', message: '渲染进程尚未就绪' });
      });
    };

    waitUntilReady();
  });
}

// 本地、云端编译共用当前编辑器查询；取消任务时立即撤销等待，避免退出多等一次超时。
function queryBuildSource(projectPath, signal) {
  return requestMainWindow('build-source-query', 'build-source-query:response', { projectPath }, 5000, signal);
}

async function queryCloudBuildAuth(request, signal) {
  const answer = await requestMainWindow('cloud-build-auth-query', 'cloud-build-auth-query:response', request, 15000, signal);

  return answer.result || { ok: false, errorCode: 'HOST_AUTH_UNAVAILABLE', message: answer.message || 'The host account is unavailable.' };
}

/** 处理来自 CLI 的命令 */
async function handleCliBridgeCommand(action, payload, commandSignal, workspace, checkProgress) {
  const requestedPath = payload && typeof payload.path === 'string' ? payload.path : '';

  switch (action) {
    case 'coder-workspace-history': {
      try {
        if (!path.isAbsolute(requestedPath)) throw new Error('An attached Coder project is required.');

        const root = fs.realpathSync.native(requestedPath);
        const key = projectLock.normalizeProjectPathLoose(root);

        const assertCurrent = () => {
          if (!isCurrentRendererGenerationReady() || !coderOpenProjects.some(project => {
            try { return projectLock.normalizeProjectPathLoose(fs.realpathSync.native(project)) === key; }
            catch { return false; }
          })) throw new Error('This Host no longer owns the requested Coder project.');
        };

        return await coderWorkspaceHistory(root, payload, assertCurrent);
      } catch (error) {
        return { ok: false, code: error.code || 'CODER_WORKSPACE_HOST_UNAVAILABLE', message: error.message };
      }
    }

    case 'library-dependencies': {
      try {
        const result = await runProjectLibraryOperation(payload.operation, payload.projectPath, payload.request, payload.transaction);

        return { ok: true, ...result };
      } catch (error) {
        if (error?.commandDispatched === false) return { ok: false, commandDispatched: false, code: error.code, message: error.message };

        throw error;
      }
    }

    case 'open': {
      if (!requestedPath) return { ok: false, message: '缺少 path 参数' };
      if (!fs.existsSync(requestedPath)) return { ok: false, message: `项目目录不存在: ${requestedPath}` };

      const dir = path.resolve(requestedPath);

      const result = await requestMainWindow(
        'cli-bridge:blockly-live-operation',
        'cli-bridge:blockly-live-operation:response',
        { path: dir, operation: 'project_open', params: {}, ...(payload.lifecycle !== undefined ? { lifecycle: payload.lifecycle } : {}) },
        projectOpenTimeoutMs,
      );

      return result && typeof result === 'object'
        ? result
        : { ok: false, message: '渲染进程返回了无效的项目加载结果', project: dir };
    }

    case 'reload':
    case 'refresh': {
      const route = routeProjectReload(requestedPath, getOpenedProjectPathFromWindow(),
        payload.lifecycle !== undefined && getBuildProduct() === 'blockly');

      const dir = route.path;

      if (!dir) return { ok: false, message: '当前没有打开的项目,且未提供 path' };
      if (!fs.existsSync(dir)) return { ok: false, message: `项目目录不存在: ${dir}` };

      if (route.operation === 'project_reload') {
        const result = await requestMainWindow(
          'cli-bridge:blockly-live-operation',
          'cli-bridge:blockly-live-operation:response',
          {
            path: dir,
            operation: 'project_reload',
            params: {},
            ...(payload.lifecycle !== undefined ? { lifecycle: payload.lifecycle } : {}),
          },
          120000,
        );

        if (result && typeof result === 'object') {
          return result.ok === true
            ? { ...result, message: `已重载项目(刷新库/积木): ${dir}`, project: dir }
            : result;
        }

        if (!route.canFallbackToOpen) return { ok: false, operation: 'project_reload',
          code: 'PROJECT_RELOAD_RESULT_UNCONFIRMED', message: 'The original project reload result could not be confirmed.' };
      }

      const result = await requestMainWindow(
        'cli-bridge:blockly-live-operation',
        'cli-bridge:blockly-live-operation:response',
        { path: dir, operation: 'project_open', params: {}, ...(payload.lifecycle !== undefined ? { lifecycle: payload.lifecycle } : {}) },
        projectOpenTimeoutMs,
      );

      return result && typeof result === 'object'
        ? result
        : { ok: false, message: '渲染进程返回了无效的项目加载结果', project: dir };
    }

    case 'close': {
      const dir = requestedPath ? path.resolve(requestedPath) : getOpenedProjectPathFromWindow();

      const result = await requestMainWindow(
        'cli-bridge:blockly-live-operation',
        'cli-bridge:blockly-live-operation:response',
        { path: dir || '', operation: 'project_close', params: {}, ...(payload.lifecycle !== undefined ? { lifecycle: payload.lifecycle } : {}) },
        30000,
      );

      return result && typeof result === 'object'
        ? result
        : { ok: false, message: '渲染进程返回了无效的项目关闭结果' };
    }

    case 'blockly-live-operation': {
      const operation = payload && payload.operation;
      if (operation === 'workspace') {
        const generation = payload.lifecycle?.rendererGeneration;
        if (payload.params?.checkControl && generation !== rendererGeneration)
          return { ok: false, code: 'ABS_CHECK_EXPIRED', commandDispatched: false };
        return dispatchWorkspace(requestedPath, payload.params, (native, params, context, job) =>
          handleCliBridgeCommand(action, { ...payload, operation: native, params }, job?.signal ?? commandSignal,
            context, job?.progress), commandSignal, generation);
      }
      if (operation === 'block_identity_recovery' && !path.isAbsolute(requestedPath)) {
        return { ok: false, operation, commandDispatched: false, code: 'ABS_REQUEST_INVALID',
          message: 'Block identity recovery requires the absolute path of the currently opened Blockly project.' };
      }
      if (operation === 'project_upload_status') {
        projectUploadReceipts ??= createProjectUploadReceipts(process.env.AILY_APPDATA_PATH);

        return projectUploadReceipts.status(requestedPath, payload?.params);
      }

      if (operation === 'project_manual_upload_latest') {
        try {
          if (!requestedPath || projectLock.normalizeProjectPathLoose(requestedPath)
            !== projectLock.normalizeProjectPathLoose(getOpenedProjectPathFromWindow())) return { ok: false, operation };

          projectUploadReceipts ??= createProjectUploadReceipts(process.env.AILY_APPDATA_PATH);

          return projectUploadReceipts.latestManual(path.resolve(requestedPath), payload?.params)
            ?? { ok: false, operation };
        } catch { return { ok: false, operation }; }
      }

      if (operation === 'project_repair_inspect' || operation === 'project_repair_resume' || operation === 'project_repair_handoff_prepare') {
        repairContinuationController ??= createRepairContinuationController({ appDataPath: process.env.AILY_APPDATA_PATH,
          execPath: process.execPath, appPath: app.getAppPath(), serve,
          sourceViewRetained: origin => origin.sourceRendererGeneration === rendererGeneration && !!mainWindow && !mainWindow.isDestroyed()
            && !mainWindow.webContents.isDestroyed() && projectLock.normalizeProjectPathLoose(getOpenedProjectPathFromWindow()) === projectLock.normalizeProjectPathLoose(origin.sourceProject) });

        if (operation === 'project_repair_handoff_prepare') {
          if (repairBootstrap) return { ok: false, operation, code: 'PROJECT_REPAIR_HANDOFF_OWNER_REQUIRED',
            message: 'A nested repair target must be prepared by its authenticated root owner, not by another repair child.' };

          repairEnvironmentController ??= createRepairEnvironmentController({ appDataPath: process.env.AILY_APPDATA_PATH,
            execPath: process.execPath, appPath: app.getAppPath(), serve,
            sourceRendererGeneration: () => rendererGeneration,
            sourceViewRetained: record => record.parentHostPid === process.pid && record.sourceRendererGeneration === rendererGeneration
              && !!mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()
              && projectLock.normalizeProjectPathLoose(getOpenedProjectPathFromWindow()) === projectLock.normalizeProjectPathLoose(record.sourceProject) });

          return createRepairHandoffController({ continuation: repairContinuationController, environments: repairEnvironmentController }).prepare(payload.params);
        }

        return operation === 'project_repair_inspect' ? repairContinuationController.inspect(payload.params)
          : repairContinuationController.resume(payload.params);
      }

      if (operation === 'project_repair_shutdown') {
        return shutdownRepairEnvironment(repairBootstrap, payload.params, {
          currentProject: getOpenedProjectPathFromWindow,
          admit: project => requestMainWindow('cli-bridge:blockly-live-operation', 'cli-bridge:blockly-live-operation:response',
            { operation: 'project_repair_shutdown_admission', path: project }, 12000),
          close: () => setImmediate(() => mainWindow?.close()),
        });
      }

      if (operation === 'project_repair_identity' || operation === 'project_repair_adoptable') {
        if (!repairBootstrap || payload.path && projectLock.normalizeProjectPathLoose(payload.path) !== projectLock.normalizeProjectPathLoose(repairBootstrap.record.project))
          return { ok: false, code: 'PROJECT_REPAIR_IDENTITY_MISMATCH', message: 'This host is not the requested independent repair environment.' };

        const current = getOpenedProjectPathFromWindow();

        if (current && projectLock.normalizeProjectPathLoose(current) !== projectLock.normalizeProjectPathLoose(repairBootstrap.record.project))
          return { ok: false, code: 'PROJECT_REPAIR_TARGET_CHANGED', message: 'The independent repair view no longer owns its exact target.' };

        const identity = repairBootstrap.identity(payload.params);

        if (identity.ok !== true || operation === 'project_repair_identity') return identity;

        const status = await requestMainWindow('cli-bridge:blockly-live-operation', 'cli-bridge:blockly-live-operation:response',
          { operation: 'project_repair_adoption_admission', path: repairBootstrap.record.project }, 12000);

        return { ...identity, ownerStatus: { idle: status?.ok === true } };
      }

      if (['project_repair_bootstrap', 'project_repair_shutdown_admission', 'project_repair_adoption_admission'].includes(operation)) return { ok: false, code: 'PROJECT_REPAIR_BOOTSTRAP_PRIVATE', message: 'Repair bootstrap is an internal host operation.' };

      if (operation === 'project_create_recover' || operation === 'project_create_acknowledge')
        return observeOriginalProjectCreate(operation, payload?.params);

      if (operation === 'project_navigation_recover' || operation === 'project_navigation_acknowledge')
        return observeOriginalProjectNavigation(operation, payload?.params);

      if (operation === 'project_navigation_workspace_mode' && getBuildProduct() === 'blockly') {
        const currentView = () => isCurrentRendererGenerationReady() && !getOpenedProjectPathFromWindow()
          ? rendererGeneration : null;

        return projectCrashResumeController()?.observeClosedWorkspaceProtocol(requestedPath, payload?.params, currentView,
          (project, generation) => requestMainWindow(
            'cli-bridge:blockly-live-operation', 'cli-bridge:blockly-live-operation:response',
            { operation, path: project, lifecycle: { version: 1, sourceProject: null, rendererGeneration: generation } }, 4000,
          )) ?? { ok: false, operation, code: 'PROJECT_LIFECYCLE_TARGET_UNCONFIRMED' };
      }

      if (operation === 'abs_workspace_migration_status' && getBuildProduct() === 'blockly')
        return observeProjectWorkspaceMigration(requestedPath, payload?.params);

      if (operation === 'abs_workspace_migration_replace' && getBuildProduct() === 'blockly') {
        const generation = rendererGeneration;
        const refusal = projectLifecycleRequestRejection(payload?.lifecycle, generation);

        if (refusal) return refusal;

        const proveCurrent = () => {
          const current = projectLock.normalizeProjectPathLoose(getOpenedProjectPathFromWindow());
          const target = projectLock.normalizeProjectPathLoose(requestedPath);

          if (!current || current !== target || rendererGeneration !== generation || !isCurrentRendererGenerationReady()
            || payload?.lifecycle && projectLock.normalizeProjectPathLoose(payload.lifecycle.sourceProject) !== current)
            throw Object.assign(new Error('The original migration canvas is no longer active.'), { code: 'PROJECT_LIFECYCLE_CONTEXT_CHANGED' });
        };

        return replacePreparedWorkspaceMigration(requestedPath, payload?.params, proveCurrent);
      }

      const prepareSave = operation === 'project_publication_prepare';
      const saveRequest = payload?.params?.saveRequest;
      const saveWriterEnabled = getBuildProduct() === 'blockly';
      const suppliedSaveWriter = saveWriterEnabled ? payload?.params?.saveWriter : undefined;
      const preparedBoardSave = suppliedSaveWriter !== undefined && ['set_board_config', 'board_switch'].includes(operation);
      const originalSave = (['project_save', 'blocks_tidy'].includes(operation) || preparedBoardSave) && saveRequest?.version === 2;

      if (suppliedSaveWriter !== undefined && (!originalSave || !path.isAbsolute(requestedPath || '')
        || suppliedSaveWriter?.version !== 1 || suppliedSaveWriter.kind !== 'admitted-save' || !suppliedSaveWriter.attachment
        || !Number.isSafeInteger(suppliedSaveWriter.viewRevision) || suppliedSaveWriter.viewRevision < 0
        || !/^sha256:[a-f0-9]{64}$/.test(suppliedSaveWriter.intentHash))) {
        return { ok: false, operation, commandDispatched: false, code: 'PROJECT_SAVE_RECEIPT_INVALID' };
      }

      if (prepareSave && (!saveWriterEnabled || !path.isAbsolute(requestedPath || '')
        || !['project_save', 'blocks_tidy'].includes(saveRequest?.operation) || saveRequest?.version !== 2)) {
        return { ok: false, operation, commandDispatched: false, code: 'PROJECT_SAVE_RECEIPT_INVALID' };
      }

      const route = routeLiveOperationProject(prepareSave || preparedBoardSave ? saveRequest.operation : operation,
        requestedPath, getOpenedProjectPathFromWindow(), path.resolve, payload?.params,
        project => projectLock.captureHeldView(project)?.attachment);

      const dir = route.path;

      if (saveWriterEnabled && operation === 'blocks_set_state' && route.originalPublication && !route.originalAdmissionAttachment)
        return { ok: false, operation, commandDispatched: false, code: 'PROJECT_ADMISSION_CONTEXT_STALE' };

      let nativeSaveWriter = suppliedSaveWriter, saveLifecycle;

      if (prepareSave || originalSave && saveWriterEnabled && !suppliedSaveWriter) {
        if (!route.originalAdmissionAttachment || originalSave && saveRequest.operation !== operation) {
          return { ok: false, operation, commandDispatched: false, code: 'PROJECT_ADMISSION_CONTEXT_STALE',
            message: 'The original project directory no longer matches the open view. Restore or reopen the original directory before saving.' };
        }

        const prepared = await requestMainWindow(
          'cli-bridge:blockly-live-operation', 'cli-bridge:blockly-live-operation:response',
          { operation: 'project_publication_prepare', path: dir, params: payload.params,
            originalAdmissionAttachment: route.originalAdmissionAttachment, lifecycle: payload.lifecycle }, 5000);

        if (prepareSave) return prepared;

        if (prepared?.code === 'PROJECT_SAVE_REQUEST_CONSUMED') {
          return requestMainWindow('cli-bridge:blockly-live-operation', 'cli-bridge:blockly-live-operation:response',
            { operation: 'project_save_status', path: dir, params: payload.params }, 12000);
        }

        if (!prepared?.ok || !prepared.saveWriter) return { ...prepared, ok: false, operation, commandDispatched: false };

        nativeSaveWriter = prepared.saveWriter;
        saveLifecycle = { version: 1, sourceProject: dir, rendererGeneration: prepared.rendererGeneration };
      }

      const originalAdmissionAttachment = route.originalAdmissionAttachment ?? suppliedSaveWriter?.attachment;
      const cliParams = suppliedSaveWriter ? { ...payload.params } : payload?.params;

      if (suppliedSaveWriter) delete cliParams.saveWriter;

      const projectOptionalOperations = new Set([
        'search_boards_libraries',
        'project_create',
        'project_create_status',
        'project_create_cancel',
        'project_open',
        'project_close',
        'project_load_status',
        'project_list',
        'app_info',
        'main_menu_list',
        'main_menu_execute',
        'child_app_list',
        'child_app_get',
        'child_app_recover',
        'child_app_open',
        'child_app_control',
        'child_app_window_list',
        'child_app_window_set_bounds',
        'child_app_window_arrange',
        'subapp_agent_call',
        'subapp_agent_release',
        'subapp_agent_owner',
        'subapp_agent_tools',
      ]);

      if (!dir && !projectOptionalOperations.has(operation) && !route.parameterScoped)
        return { ok: false, message: '当前没有打开的项目,且未提供 path' };

      const liveOperationTimeoutMs = operation === 'project_build_status'
        || operation === 'project_build' && payload?.params?.buildRequest
        ? 25000
        : operation === 'project_build'
        ? 620000
        : operation === 'project_upload'
          ? 920000
        : operation === 'board_switch'
          ? 420000
        : operation === 'child_app_recover' && payload?.params?.action === 'repair'
          ? 620000
        : operation === 'project_create' || operation === 'project_fork'
          ? 300000
          : operation === 'project_open'
            ? projectOpenTimeoutMs
          : operation === 'abs_apply' && payload?.params?.chunk === true
            ? 600000
          : operation === 'project_save' && payload?.params?.chunk === true
            ? 140000
          : operation === 'abs_recovery' && ['candidate_capture', 'candidate_legacy_capture'].includes(payload?.params?.action)
            ? 45000
          : operation === 'abs_recovery' && ['repair', 'history_publish', 'observe_apply'].includes(payload?.params?.action)
            ? 120000
          : operation === 'abs_apply' || operation === 'abs_validate' || operation === 'abs_projection' || operation === 'library_runtime_sync' || operation === 'set_board_config' || operation === 'blocks_set_state'
            ? 120000
            : operation === 'subapp_agent_call' || operation === 'subapp_agent_release' || operation === 'subapp_agent_owner'
              ? 620000
              : operation === 'child_app_control'
              || operation === 'child_app_open'
              || operation === 'child_app_window_set_bounds'
              || operation === 'child_app_window_arrange'
                ? 120000
                : 12000;

      const requestId = payload?.params?.requestId;

      // Without its prepare reply the caller cannot enter the dependency writer.
      // Retire that exact renderer fence before returning the missed observation.
      let releasePreparation = operation === 'library_mutation_prepare' && typeof requestId === 'string'
        ? generation => requestMainWindow('cli-bridge:blockly-live-operation', 'cli-bridge:blockly-live-operation:response', {
          path: dir || '', operation: 'library_mutation_abort', params: { requestId },
          lifecycle: { version: 1, rendererGeneration: generation, sourceProject: dir || null },
        }, 5000)
        : undefined;

      let rendererSendStarted = false;
      const durableNavigation = ['project_open', 'project_close'].includes(operation) && payload?.params?.navigationSessionId !== undefined;
      const navigationRequest = operation === 'project_open' ? cliParams?.navigationRequest : undefined;
      let notifyNavigationStop;

      const dispatchNavigation = generation => {
        if (navigationRequest && commandSignal?.aborted)
          return { ok: false, commandDispatched: false, errorCode: 'RENDERER_REQUEST_CANCELLED' };

        const refusal = durableNavigation ? retainDispatchedNavigation(payload, generation) : undefined;

        if (refusal?.commandDispatched === false || !navigationRequest
          || navigationRequest.rendererGeneration !== generation) return refusal;

        notifyNavigationStop = () => {
          if (rendererGeneration === generation && isCurrentRendererGenerationReady())
            mainWindow.webContents.send('cli-bridge:project-navigation-stop', navigationRequest);
        };

        commandSignal?.addEventListener('abort', notifyNavigationStop, { once: true });

        return refusal;
      };

      if (navigationRequest) releasePreparation = () => notifyNavigationStop?.();
      const stopUpload = operation === 'project_upload' ? (generation, requestId, timedOut = false) => {
        if (rendererGeneration === generation && isCurrentRendererGenerationReady())
          mainWindow.webContents.send('cli-bridge:project-upload-stop', { requestId, rendererGeneration: generation, timedOut });
      } : undefined;
      if (stopUpload) releasePreparation = (generation, requestId) => stopUpload(generation, requestId, true);
      const checking = operation === 'abs_validate' || operation === 'abs_recovery'
        && ['candidate_capture', 'candidate_legacy_capture'].includes(cliParams?.action);
      if (checking) releasePreparation = (generation, requestId) => {
        if (rendererGeneration === generation && isCurrentRendererGenerationReady())
          mainWindow.webContents.send('cli-bridge:abs-check-stop', { requestId, rendererGeneration: generation });
      };
      const coderWrite = operation === 'coder_source' && workspace?.action === 'commit';
      const onDispatch = operation === 'project_create' ? generation => retainDispatchedProjectCreate(payload, generation)
        : durableNavigation || navigationRequest ? dispatchNavigation
        : route.originalPublication || coderWrite ? () => {
          if (coderWrite && commandSignal?.aborted)
            return { ok: false, commandDispatched: false, code: 'RENDERER_REQUEST_CANCELLED', message: 'The queued Coder edit was cancelled.' };
          rendererSendStarted = true;
        } : undefined;
      const dispatch = () => requestMainWindow(
        'cli-bridge:blockly-live-operation',
        'cli-bridge:blockly-live-operation:response',
        {
          path: dir || '',
          operation,
          params: operation === 'project_upload' && cliParams?.uploadRequest
            ? Object.fromEntries(Object.entries(cliParams).filter(([name]) => name !== 'uploadRequest')) : cliParams,
          ...(workspace ? { workspace } : {}),
          ...(checkProgress ? { reportCheckProgress: true } : {}),
          ...(nativeSaveWriter ? { nativeSaveWriter } : {}),
          ...(originalAdmissionAttachment ? { originalAdmissionAttachment } : {}),
          ...(payload.lifecycle !== undefined || saveLifecycle ? { lifecycle: payload.lifecycle ?? saveLifecycle } : {}),
        },
        checkProgress ? 600000 : liveOperationTimeoutMs,
        stopUpload || checking ? commandSignal : undefined,
        releasePreparation,
        onDispatch,
        stopUpload,
        checking ? checkProgress ?? (() => {}) : undefined,
      ).finally(() => { if (notifyNavigationStop) commandSignal?.removeEventListener('abort', notifyNavigationStop); });

      const result = operation === 'project_upload' && cliParams?.uploadRequest !== undefined
        ? await (projectUploadReceipts ??= createProjectUploadReceipts(process.env.AILY_APPDATA_PATH))
          .run(dir, cliParams.uploadRequest, cliParams, dispatch)
        : await dispatch();
      if ((route.originalPublication || coderWrite) && !rendererSendStarted && result?.ok === false)
        return { ...result, commandDispatched: false };

      if (durableNavigation && result?.navigationReceipt) {
        const id = payload.params.navigationRequest?.requestId, claim = dispatchedProjectNavigations.get(id);

        if (claim && result.navigationReceipt.requestId === id
          && result.navigationReceipt.rendererGeneration === claim.reference.navigationRequest.rendererGeneration) {
          const navigation = projectCrashResumeController();
          const activation = result.navigationReceipt.activation;

          if (activation && result.activationCurrent === true) navigation?.recordNavigation(claim.reference, activation, claim.sourceAttachment);

          const recorded = navigation?.finishNavigation(claim.reference, result);

          if (recorded?.ok) dispatchedProjectNavigations.delete(id);

          if (recorded?.activationViewId && result.activationCurrent === true)
            result.activationViewId = recorded.activationViewId;
        }
      }

      if (operation === 'app_info' && result?.lifecycle?.version === 1) {
        if (cliParams?.connectionOnly === true) result.subappInstallRoot = resolveSubappRoot();
        const active = result.lifecycle.sourceProject;

        if (active === null || ownsProjectNavigation(active)) {
          const viewId = projectCrashResumeController()?.viewIdentity(active);

          if (viewId) result.activationViewId = viewId;
        }
      }

      if ((operation === 'project_create' || operation === 'project_create_status') && result?.activationCurrent === true) {
        const receipt = result.createReceipt, created = receipt?.createdProject;
        const navigation = projectCrashResumeController();

        if (receipt?.activationRetained === false && ownsProjectNavigation(created)) {
          const claim = dispatchedProjectCreates.get(receipt.requestId);

          if (claim && claim.createRequest.rendererGeneration === receipt.rendererGeneration && claim.createRequest.deadlineAt === receipt.deadlineAt
            && projectLock.normalizeProjectPathLoose(getOpenedProjectPathFromWindow()) === projectLock.normalizeProjectPathLoose(created)) {
            const retained = navigation?.record(created, { creation: claim, createdAttachment: receipt.createdAttachment });

            if (retained?.ok) {
              receipt.activationRetained = true;

              dispatchedProjectCreates.delete(receipt.requestId);
            }
          }
        }

        const viewId = receipt?.activationRetained !== false && ownsProjectNavigation(created) && navigation?.viewIdentity(created);

        if (viewId) result.activationViewId = viewId;
      }

      if ((operation === 'project_build_status' || operation === 'project_build' && payload?.params?.buildRequest)
        && !result?.buildReceipt && ['RENDERER_RESPONSE_TIMEOUT', 'RENDERER_REQUEST_CANCELLED',
          'RENDERER_UNAVAILABLE', 'RENDERER_NOT_READY'].includes(result?.errorCode)) {
        return { ...result, ok: false, operation, project: dir, buildOutcome: 'unknown',
          errorCode: 'BUILD_OBSERVATION_UNCONFIRMED', buildRequestId: payload?.params?.buildRequest?.requestId };
      }

      return result && typeof result === 'object' ? result : { ok: false, message: '渲染进程返回了无效结果' };
    }

    case 'mcp-runtime': {
      const dir = requestedPath ? path.resolve(requestedPath) : getOpenedProjectPathFromWindow();
      const namespace = payload && payload.namespace;
      const method = payload && payload.method;
      const requestedTimeoutMs = Number(payload && payload.timeoutMs);
      const runtimeTimeoutMs = Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0
        ? Math.max(1000, Math.min(requestedTimeoutMs, 620000))
        : method === 'notify_schematic_saved'
          ? 20000
          : 15000;
      if (!dir) {
        return { ok: false, message: '当前没有打开的项目,且未提供 path' };
      }
      if (!fs.existsSync(dir)) {
        return { ok: false, message: `项目目录不存在: ${dir}` };
      }
      const result = await requestMainWindow(
        'mcp:request',
        'mcp:response',
        {
          namespace,
          method,
          args: payload && payload.args,
          targetProjectPath: dir,
          timeoutMs: runtimeTimeoutMs,
        },
        runtimeTimeoutMs,
      );
      if (!result || typeof result !== 'object') {
        return { ok: false, message: '渲染进程返回了无效结果' };
      }
      if (result.ok === true && result.result && typeof result.result === 'object') {
        return result.result;
      }
      return result;
    }
    case 'webview-bridge-status': {
      const sessionId = typeof payload?.sessionId === 'string'
        ? payload.sessionId.trim()
        : '';

      if (!sessionId) {
        return { ok: false, error: '缺少 sessionId 参数' };
      }

      return getWebviewBridgeStatus();
    }

    case 'webview-bridge-wake': {
      const sessionId = typeof payload?.sessionId === 'string'
        ? payload.sessionId.trim()
        : '';

      if (!sessionId) {
        return { ok: false, error: '缺少 sessionId 参数' };
      }

      return await wakeWebviewBridge();
    }

    case 'webview-bridge-fetch': {
      const sessionId = typeof payload?.sessionId === 'string'
        ? payload.sessionId.trim()
        : '';

      if (!sessionId) {
        return { ok: false, error: '缺少 sessionId 参数' };
      }

      const result = await executeWebviewFetch({
        sessionId,
        url: payload?.url,
        timeoutMs: payload?.timeoutMs,
        waitAfterLoadMs: payload?.waitAfterLoadMs,
        captureFullContent: true,
      });

      if (!result?.ok) {
        return result && typeof result === 'object'
          ? result
          : { ok: false, error: 'WebView fetch 返回了无效结果' };
      }

      return {
        ok: true,
        text: String(result.html || result.text || ''),
        status: Number.isFinite(result.status) ? Number(result.status) : 200,
        contentType: typeof result.contentType === 'string'
          ? result.contentType
          : 'text/html; charset=utf-8',
      };
    }

    case 'webview-bridge-search': {
      const sessionId = typeof payload?.sessionId === 'string'
        ? payload.sessionId.trim()
        : '';

      if (!sessionId) {
        return { ok: false, error: '缺少 sessionId 参数' };
      }

      const result = await executeWebviewSearch({
        sessionId,
        url: payload?.url,
        timeoutMs: payload?.timeoutMs,
        captureFullContent: true,
      });

      return result && typeof result === 'object'
        ? result
        : { ok: false, error: 'WebView search 返回了无效结果' };
    }

    default:
      return { ok: false, message: `未知命令: ${action}` };
  }
}

let coderOpenProjects = [];

ipcMain.on('cli-bridge:coder-projects', (event, projects) => {
  if (event.sender !== mainWindow?.webContents || !Array.isArray(projects)) return;

  coderOpenProjects = [...new Set(projects.filter(project => typeof project === 'string' && path.isAbsolute(project)).map(project => path.resolve(project)))];
});

function getCliBridgeStatus() {
  return {
    pid: process.pid,
    project: getOpenedProjectPathFromWindow(),
    projects: coderOpenProjects,
    serve: !!serve,
    ...(getBuildProduct() === 'blockly' ? { nativeSaveWriterVersion: 1 } : {}),
  };
}

function startCliBridgeIfPossible() {
  if (cliBridge) return;

  // Child runtimes discover this exact authenticated host, never another instance.
  process.env.AILY_LIBRARY_HOST_PID = String(process.pid);

  try {
    cliBridge = startCliBridge({
      handleCommand: handleCliBridgeCommand,
      getStatus: getCliBridgeStatus,
      quitApplication: () => app.quit(),
    });
  } catch (e) {
    console.error('启动 CLI bridge 失败:', e);
  }
}

const DEFAULT_BUILD_FLAVOR = 'cn';

const BUILD_FLAVOR_TO_OFFICIAL_REGION = {
  cn: 'cn',
  global: 'eu'
};

const OFFICIAL_REGION_KEYS = new Set(Object.values(BUILD_FLAVOR_TO_OFFICIAL_REGION));
const ZIP_URL_REGION_KEYS = ['eu', 'cn'];

function normalizeBuildFlavor(flavor) {
  if (typeof flavor !== 'string') {
    return DEFAULT_BUILD_FLAVOR;
  }

  const normalizedFlavor = flavor.trim().toLowerCase();

  return Object.prototype.hasOwnProperty.call(BUILD_FLAVOR_TO_OFFICIAL_REGION, normalizedFlavor)
    ? normalizedFlavor
    : DEFAULT_BUILD_FLAVOR;
}

function getPackagedBuildFlavor() {
  return getPackagedMetadata()?.ailyBuildFlavor;
}

function getBuildFlavor(conf) {
  return normalizeBuildFlavor(process.env.AILY_BUILD_FLAVOR || getPackagedBuildFlavor() || conf?.build_flavor);
}

function getOfficialRegionForFlavor(flavor) {
  return BUILD_FLAVOR_TO_OFFICIAL_REGION[normalizeBuildFlavor(flavor)] || BUILD_FLAVOR_TO_OFFICIAL_REGION[DEFAULT_BUILD_FLAVOR];
}

function isOfficialRegion(regionKey, regions = {}) {
  if (!regionKey || !regions[regionKey]) {
    return false;
  }

  if (typeof regions[regionKey].official === 'boolean') {
    return regions[regionKey].official;
  }

  return OFFICIAL_REGION_KEYS.has(regionKey);
}

function shouldFallbackToOfficialRegion(regionKey, officialRegion, regions = {}) {
  if (!regionKey || !officialRegion || !regions[regionKey]) {
    return true;
  }

  return isOfficialRegion(regionKey, regions) && regionKey !== officialRegion;
}

function normalizeResourceUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function getConfiguredResourceSources(conf = {}) {
  const seenUrls = new Set();
  const configuredSources = Array.isArray(conf.resource_sources) ? conf.resource_sources : [];
  const normalizedConfiguredSources = [];

  for (const source of configuredSources) {
    const url = normalizeResourceUrl(source && source.url);

    if (!url || source?.enabled === false || seenUrls.has(url)) {
      continue;
    }

    seenUrls.add(url);

    normalizedConfiguredSources.push({
      key: typeof source.key === 'string' && source.key.trim() ? source.key.trim() : `resource_${normalizedConfiguredSources.length + 1}`,
      url,
    });
  }

  if (normalizedConfiguredSources.length > 0) {
    return normalizedConfiguredSources;
  }

  const legacySources = [];

  for (const regionKey of ZIP_URL_REGION_KEYS) {
    const resource = normalizeResourceUrl(conf.regions?.[regionKey]?.resource);

    if (!resource || seenUrls.has(resource)) {
      continue;
    }

    seenUrls.add(resource);
    legacySources.push({ key: regionKey, url: resource });
  }

  return legacySources;
}

function getSelectedResourceSourceKey(conf = {}) {
  return typeof conf.resource_source === 'string' && conf.resource_source.trim()
    ? conf.resource_source.trim()
    : 'auto';
}

function getZipUrlState(conf = {}, currentRegion = conf.region) {
  const sources = getConfiguredResourceSources(conf);

  if (sources.length === 0) {
    return { currentUrl: '', urls: [] };
  }

  const selectedKey = getSelectedResourceSourceKey(conf);

  if (selectedKey !== 'auto') {
    const selectedSource = sources.find((source) => source.key === selectedKey) || sources[0];

    return {
      currentUrl: selectedSource.url,
      urls: [selectedSource.url],
    };
  }

  if (currentRegion === 'cn' || currentRegion === 'eu') {
    const configuredOrder = conf.download_region_order?.[currentRegion];

    const regionOrder = Array.isArray(configuredOrder) && configuredOrder.length > 0
      && configuredOrder.every((key) => typeof key === 'string' && key.trim())
      ? configuredOrder.map((key) => key.trim())
      : (currentRegion === 'cn' ? ['cn', 'eu'] : ['eu', 'cn']);

    const preferredUrls = regionOrder.map((key) => normalizeResourceUrl(conf.regions?.[key]?.resource));

    sources.sort((first, second) => {
      const firstIndex = preferredUrls.indexOf(first.url);
      const secondIndex = preferredUrls.indexOf(second.url);

      return (firstIndex < 0 ? preferredUrls.length : firstIndex)
        - (secondIndex < 0 ? preferredUrls.length : secondIndex);
    });
  }

  return {
    currentUrl: sources[0].url,
    urls: sources.map((source) => source.url),
  };
}

let rendererGeneration = 0;
let readyRendererGeneration = 0;
let powerMonitorListenersRegistered = false;
let webviewDebuggerSurfaceHandlersRegistered = false;
let rendererSystemSuspended = false;
let rendererScreenLocked = false;

function isCurrentMainRenderer(sender) {
  return !!mainWindow
    && !mainWindow.isDestroyed()
    && !!mainWindow.webContents
    && !mainWindow.webContents.isDestroyed()
    && sender?.id === mainWindow.webContents.id;
}

function isCurrentRendererGenerationReady() {
  return rendererGeneration > 0
    && readyRendererGeneration === rendererGeneration
    && !!mainWindow && !mainWindow.isDestroyed()
    && isCurrentMainRenderer(mainWindow.webContents);
}

// 两种编译方式使用同一页面身份，刷新前必须撤销旧代次，不能把旧产物交给新页面。
function getCurrentRendererOwner(sender) {
  if (!isCurrentRendererGenerationReady() || (sender && !isCurrentMainRenderer(sender))) return null;

  return { sender: mainWindow.webContents, generation: rendererGeneration };
}

function invalidateRendererGeneration(reason) {
  // 页面刷新或崩溃时撤销旧页面的云任务和固件权限，避免旧产物被新页面误用。
  if (mainWindow && !mainWindow.isDestroyed()) {
    void cloudBuildController?.invalidateOwner(mainWindow.webContents, rendererGeneration);
  }

  dispatchedProjectCreates.clear();
  projectViewNavigation.retireGeneration(rendererGeneration);

  for (const [project, pending] of provisionalProjectViews) {
    if (pending.generation !== rendererGeneration) continue;

    projectLock.releaseLock(project, { viewToken: pending.viewToken });
    provisionalProjectViews.delete(project);
  }

  readyRendererGeneration = 0;

  console.info('[RendererLifecycle] unavailable', {
    generation: rendererGeneration,
    reason,
  });
}

function beginRendererGeneration(reason) {
  invalidateRendererGeneration(reason);

  rendererGeneration += 1;

  console.info('[RendererLifecycle] loading', {
    generation: rendererGeneration,
    reason,
  });

  return rendererGeneration;
}

ipcMain.handle('get-renderer-generation', (event) => {
  return isCurrentMainRenderer(event.sender) ? rendererGeneration : 0;
});

ipcMain.handle('get-app-version', () => (
  !app.isPackaged && process.env.AILY_APP_VERSION
    ? process.env.AILY_APP_VERSION
    : app.getVersion()
));

// 监听渲染进程就绪事件
ipcMain.on('renderer-ready', (event, payload = {}) => {
  const requestedGeneration = Number(payload?.generation);

  if (!isCurrentMainRenderer(event.sender)
    || !Number.isInteger(requestedGeneration)
    || requestedGeneration !== rendererGeneration) {
    console.warn('[RendererLifecycle] ignored stale renderer-ready', {
      requestedGeneration,
      currentGeneration: rendererGeneration,
      senderId: event.sender?.id,
    });

    return;
  }

  console.log('渲染进程已就绪', { generation: requestedGeneration });

  readyRendererGeneration = requestedGeneration;

  rendererCommandGate.notify();
  event.sender.send('renderer-ready-ack', { generation: requestedGeneration });

  // Renderer may have reloaded while the machine was asleep or the screen was locked.
  // Replay the current pause state after the ack so the new renderer cannot start
  // foreground-only timers until the matching resume/unlock event arrives.
  if (rendererSystemSuspended) {
    event.sender.send('renderer-lifecycle', {
      kind: 'suspend',
      generation: rendererGeneration,
    });
  }

  if (rendererScreenLocked) {
    event.sender.send('renderer-lifecycle', {
      kind: 'lock-screen',
      generation: rendererGeneration,
    });
  }

  // 检查是否有待处理的OAuth回调
  if (global.pendingOAuthCallback) {
    console.log('发送待处理的OAuth回调');
    mainWindow.webContents.send('oauth-callback', global.pendingOAuthCallback);

    global.pendingOAuthCallback = null;
  }

  // 检查是否有待处理的示例列表打开请求
  cloudProjectOpenQueue.flush();
  if (global.pendingExampleListOpen) {
    console.log('发送待处理的示例列表请求');
    mainWindow.webContents.send('open-example-list', global.pendingExampleListOpen);

    global.pendingExampleListOpen = null;
  }
});

function registerPowerMonitorLifecycle() {
  if (powerMonitorListenersRegistered) {
    return;
  }

  powerMonitorListenersRegistered = true;

  powerMonitor.on('suspend', () => {
    rendererSystemSuspended = true;

    if (isCurrentRendererGenerationReady()) {
      mainWindow.webContents.send('renderer-lifecycle', {
        kind: 'suspend',
        generation: rendererGeneration,
      });
    }
  });

  powerMonitor.on('resume', () => {
    rendererSystemSuspended = false;

    if (isCurrentRendererGenerationReady()) {
      mainWindow.webContents.send('renderer-lifecycle', {
        kind: 'resume',
        generation: rendererGeneration,
      });
    }
  });

  powerMonitor.on('lock-screen', () => {
    rendererScreenLocked = true;

    if (isCurrentRendererGenerationReady()) {
      mainWindow.webContents.send('renderer-lifecycle', {
        kind: 'lock-screen',
        generation: rendererGeneration,
      });
    }
  });

  powerMonitor.on('unlock-screen', () => {
    rendererScreenLocked = false;

    if (isCurrentRendererGenerationReady()) {
      mainWindow.webContents.send('renderer-lifecycle', {
        kind: 'unlock-screen',
        generation: rendererGeneration,
      });
    }
  });
}

// 检查并解压 child 目录下的平台组件包
function installChildEnv(childPath, options) {
  const child_process = require("child_process");

  const {
    platformDir,
    z7Name,
    extraExtractArgs = [],
    isNodeInstallComplete,
    isProbeRsInstallComplete,
    afterNodeInstall,
  } = options;

  const resources = getPlatformResources();

  function ensure7z() {
    const z7Path = path.join(childPath, z7Name);

    if (fs.existsSync(z7Path)) {
      return z7Path;
    }

    const z7SourcePath = path.join(childPath, platformDir, z7Name);

    if (!fs.existsSync(z7SourcePath)) {
      return null;
    }

    try {
      fs.copyFileSync(z7SourcePath, z7Path);

      if (!isWin32) {
        fs.chmodSync(z7Path, 0o755);
      }

      console.log(`安装 ${z7Name} 成功！`);

      return z7Path;
    } catch (error) {
      console.error(`安装 ${z7Name} 失败，错误码:`, error);

      return null;
    }
  }

  function ensureRg() {
    const rgName = isWin32 ? "rg.exe" : "rg";
    const rgPath = path.join(childPath, rgName);

    if (fs.existsSync(rgPath)) {
      return rgPath;
    }

    const rgSourcePath = path.join(childPath, platformDir, rgName);

    if (!fs.existsSync(rgSourcePath)) {
      return null;
    }

    try {
      fs.copyFileSync(rgSourcePath, rgPath);

      if (!isWin32) {
        fs.chmodSync(rgPath, 0o755);
      }

      console.log(`安装 ${rgName} 成功！`);

      return rgPath;
    } catch (error) {
      console.error(`安装 ${rgName} 失败，错误码:`, error);

      return null;
    }
  }

  function readInstalledHash(targetPath) {
    const versionFile = path.join(targetPath, ".installed-version");

    if (!fs.existsSync(versionFile)) {
      return null;
    }

    try {
      return JSON.parse(fs.readFileSync(versionFile, "utf8")).sha256 || null;
    } catch (_) {
      return null;
    }
  }

  function writeInstalledHash(targetPath, sha256) {
    fs.writeFileSync(path.join(targetPath, ".installed-version"), JSON.stringify({ sha256 }));
  }

  function removeInstallDir(targetPath) {
    if (!fs.existsSync(targetPath)) {
      return;
    }

    try {
      fs.rmSync(targetPath, { recursive: true, force: true });
    } catch (error) {
      console.error(`清理目录失败: ${targetPath}`, error);
    }
  }

  function run7zExtract(z7Path, extractArgs) {
    const result = child_process.spawnSync(z7Path, extractArgs, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });

    if (result.error) {
      throw result.error;
    }

    if (result.status !== 0) {
      const message = result.stderr?.toString()?.trim() || `exit code ${result.status}`;

      throw new Error(message);
    }
  }

  function extract7zPackage(z7Path, archivePath, targetPath, keyword, validateComplete) {
    const installedHash = readInstalledHash(targetPath);
    const archiveHash = resources[keyword].sha256;
    const isComplete = validateComplete(targetPath);

    if (!archivePath || !fs.existsSync(archivePath)) {
      if (isComplete) {
        return true;
      }

      console.error(`未找到 ${keyword} 压缩包: ${archivePath}`);

      return false;
    }

    if (isComplete) {
      if (installedHash === archiveHash) {
        return true;
      }

      console.warn(`${keyword} 与资源清单不匹配，准备重新解压`);
      removeInstallDir(targetPath);
    } else if (fs.existsSync(targetPath)) {
      console.warn(`${keyword} 安装不完整，准备重新解压: ${targetPath}`);
      removeInstallDir(targetPath);
    }

    try {
      fs.mkdirSync(targetPath, { recursive: true });

      const extractArgs = ["x", archivePath, `-o${targetPath}`, "-y", ...extraExtractArgs];

      if (!isWin32) {
        extractArgs.push("-t7z");
      }

      run7zExtract(z7Path, extractArgs);

      if (!validateComplete(targetPath)) {
        throw new Error(`${keyword} 解压后缺少关键文件`);
      }

      writeInstalledHash(targetPath, archiveHash);

      console.log(`安装解压 ${keyword}: ${archivePath} 成功！`);

      if (!serve) {
        fs.unlinkSync(archivePath);
      }

      return true;
    } catch (error) {
      console.error(`安装解压 ${keyword}: ${archivePath} 失败，错误码:`, error);

      return false;
    }
  }

  const z7Path = ensure7z();
  const sourceDir = path.join(childPath, serve ? platformDir : "");

  const packages = [
    { name: "node", afterExtract: afterNodeInstall },
    { name: "probe-rs" },
  ];

  const validators = {
    node: isNodeInstallComplete,
    "probe-rs": isProbeRsInstallComplete,
  };

  for (const pkg of packages) {
    const targetPath = path.join(childPath, pkg.name);
    const sourceArchive = path.join(sourceDir, resources[pkg.name].file);

    const archivePath = fs.existsSync(sourceArchive)
      ? sourceArchive
      : path.join(childPath, platformDir, resources[pkg.name].file);

    if (z7Path) {
      extract7zPackage(z7Path, archivePath, targetPath, pkg.name, validators[pkg.name]);
    } else {
      console.error(`解压 ${pkg.name} 需要 ${z7Name}，但未找到`);
    }

    if (typeof pkg.afterExtract === "function") {
      pkg.afterExtract(targetPath);
    }
  }

  ensureRg();
}

// macos 检查安装环境
function macosInstallEnv(childPath) {
  const NODE_BIN_LINKS = [
    ["corepack", "../lib/node_modules/corepack/dist/corepack.js"],
    ["npm", "../lib/node_modules/npm/bin/npm-cli.js"],
    ["npx", "../lib/node_modules/npm/bin/npx-cli.js"],
  ];

  function isNodeBinEntryValid(binPath, name, relativeTarget) {
    const entryPath = path.join(binPath, name);
    const expectedTarget = path.resolve(binPath, relativeTarget);

    if (!fs.existsSync(entryPath)) {
      return false;
    }

    const stat = fs.lstatSync(entryPath);

    if (stat.isSymbolicLink()) {
      return fs.existsSync(path.resolve(binPath, fs.readlinkSync(entryPath)));
    }

    if (stat.isFile()) {
      return stat.size > 0 && fs.existsSync(expectedTarget);
    }

    return false;
  }

  function repairNodeBinSymlinks(nodePath) {
    const binPath = path.join(nodePath, "bin");

    if (!fs.existsSync(binPath)) {
      return;
    }

    for (const [name, relativeTarget] of NODE_BIN_LINKS) {
      const entryPath = path.join(binPath, name);
      const targetPath = path.join(binPath, relativeTarget);

      if (!fs.existsSync(targetPath)) {
        continue;
      }

      let needsRepair = true;

      if (fs.existsSync(entryPath)) {
        const stat = fs.lstatSync(entryPath);

        if (stat.isSymbolicLink()) {
          const resolvedTarget = path.resolve(binPath, fs.readlinkSync(entryPath));
          needsRepair = resolvedTarget !== path.resolve(targetPath) || !fs.existsSync(resolvedTarget);
        } else if (stat.isFile() && stat.size > 0) {
          needsRepair = false;
        }
      }

      if (!needsRepair) {
        continue;
      }

      try {
        if (fs.existsSync(entryPath)) {
          fs.unlinkSync(entryPath);
        }

        fs.symlinkSync(relativeTarget, entryPath);
        console.log(`已修复 node 软链: ${name} -> ${relativeTarget}`);
      } catch (error) {
        console.warn(`修复 node 软链失败: ${name}`, error);
      }
    }
  }

  function ensureNodeBinExecutable(nodePath) {
    const binPath = path.join(nodePath, "bin");

    if (!fs.existsSync(binPath)) {
      return;
    }

    repairNodeBinSymlinks(nodePath);

    const chmodExecutable = (entryPath, dirent) => {
      try {
        if (dirent.isSymbolicLink()) {
          return;
        }

        if (dirent.isDirectory()) {
          fs.chmodSync(entryPath, 0o755);

          for (const child of fs.readdirSync(entryPath, { withFileTypes: true })) {
            chmodExecutable(path.join(entryPath, child.name), child);
          }

          return;
        }

        fs.chmodSync(entryPath, 0o755);
      } catch (error) {
        console.warn(`设置可执行权限失败: ${entryPath}`, error);
      }
    };

    for (const entry of fs.readdirSync(binPath, { withFileTypes: true })) {
      chmodExecutable(path.join(binPath, entry.name), entry);
    }
  }

  installChildEnv(childPath, {
    platformDir: "macos",
    z7Name: "7zz",
    extraExtractArgs: ["-snld20"],
    isNodeInstallComplete(targetPath) {
      const binPath = path.join(targetPath, "bin");

      if (!fs.existsSync(path.join(binPath, "node"))) {
        return false;
      }

      return NODE_BIN_LINKS.every(([name, relativeTarget]) => (
        isNodeBinEntryValid(binPath, name, relativeTarget)
      ));
    },
    isProbeRsInstallComplete(targetPath) {
      return fs.existsSync(path.join(targetPath, "probe-rs"));
    },
    afterNodeInstall: ensureNodeBinExecutable,
  });
}

// windows 检查安装环境
function windowsInstallEnv(childPath) {
  installChildEnv(childPath, {
    platformDir: "windows",
    z7Name: "7za.exe",
    isNodeInstallComplete(targetPath) {
      return fs.existsSync(path.join(targetPath, "node.exe"));
    },
    isProbeRsInstallComplete(targetPath) {
      return fs.existsSync(path.join(targetPath, "probe-rs.exe"));
    },
  });
}

// 路径转义
function escapePath(path) {
  if (isWin32) {
    return path;
  }

  return path.replace(/(\s|[()&|;<>`$\\])/g, '\\$1');
}

function appendPathSegment(pathValue, segment, options = {}) {
  const { requireExists = true } = options;

  if (!segment || (requireExists && !fs.existsSync(segment))) {
    return pathValue;
  }

  return `${pathValue}${path.delimiter}${segment}`;
}

function normalizeWindowsPathValue(value) {
  if (!isWin32 || !value || typeof value !== 'string') {
    return value;
  }

  let normalized = value.trim().replace(/\//g, '\\');

  normalized = normalized.replace(/^([a-zA-Z]):(?!\\)/, '$1:\\');

  return normalized;
}

function appendExecutableDirIfExists(pathValue, segment, executableName) {
  if (!segment || !executableName) {
    return pathValue;
  }

  const executablePath = path.join(segment, executableName);

  if (!fs.existsSync(executablePath)) {
    return pathValue;
  }

  return appendPathSegment(pathValue, segment);
}

function uniquePathSegments(segments) {
  const seen = new Set();
  const result = [];

  for (const segment of segments) {
    if (!segment || typeof segment !== "string") {
      continue;
    }

    const normalized = segment.trim();

    if (!normalized) {
      continue;
    }

    const key = isWin32 ? normalized.toLowerCase() : normalized;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    result.push(normalized);
  }

  return result;
}

function appendGitToolPaths(pathValue) {
  const envGitPath = process.env.AILY_GIT_PATH || process.env.GIT_EXECUTABLE || "";

  if (envGitPath) {
    const gitPathStatTarget = fs.existsSync(envGitPath) ? envGitPath : "";

    if (gitPathStatTarget) {
      try {
        const stat = fs.statSync(gitPathStatTarget);
        const gitDir = stat.isDirectory() ? gitPathStatTarget : path.dirname(gitPathStatTarget);

        pathValue = appendExecutableDirIfExists(pathValue, gitDir, isWin32 ? "git.exe" : "git");
      } catch (_) {}
    }
  }

  if (isWin32) {
    const pathGitDirs = uniquePathSegments(
      ORIGINAL_PROCESS_PATH
        .split(path.delimiter)
        .filter(segment => segment && fs.existsSync(path.join(segment, "git.exe")))
    );

    for (const gitDir of pathGitDirs) {
      pathValue = appendExecutableDirIfExists(pathValue, gitDir, "git.exe");
    }

    const programFilesRoots = uniquePathSegments([
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs") : "",
      "C:\\Program Files",
      "C:\\Program Files (x86)",
    ]);

    for (const root of programFilesRoots) {
      pathValue = appendExecutableDirIfExists(pathValue, path.join(root, "Git", "cmd"), "git.exe");
      pathValue = appendExecutableDirIfExists(pathValue, path.join(root, "Git", "bin"), "git.exe");
    }

    return pathValue;
  }

  if (isDarwin) {
    for (const gitDir of ["/usr/bin", "/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"]) {
      pathValue = appendExecutableDirIfExists(pathValue, gitDir, "git");
    }

    return pathValue;
  }

  if (isLinux) {
    for (const gitDir of ["/usr/bin", "/usr/local/bin", "/snap/bin"]) {
      pathValue = appendExecutableDirIfExists(pathValue, gitDir, "git");
    }
  }

  return pathValue;
}

// child 工具解压完成后再注入 PATH 与相关环境变量
function applyChildToolEnv(childPath) {
  const nodeBinPath = path.join(childPath, isDarwin ? "node/bin" : "node");
  let customPath = childPath;

  if (fs.existsSync(nodeBinPath)) {
    customPath = `${nodeBinPath}${path.delimiter}${customPath}`;
  }

  if (isWin32) {
    const systemRoot = normalizeWindowsPathValue(process.env.SystemRoot || process.env.windir || 'C:\\Windows');
    const programFiles = normalizeWindowsPathValue(process.env.ProgramFiles || 'C:\\Program Files');

    const systemPaths = [
      path.join(systemRoot, 'System32'),
      path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
      path.join(programFiles, 'PowerShell', '7'),
      systemRoot
    ];

    systemPaths.forEach((sysPath) => {
      customPath = appendPathSegment(customPath, sysPath);
    });

    process.env.SystemRoot = systemRoot;
    process.env.windir = normalizeWindowsPathValue(process.env.windir || systemRoot);
    process.env.ComSpec = normalizeWindowsPathValue(process.env.ComSpec || path.join(systemRoot, 'System32', 'cmd.exe'));
  } else if (isDarwin) {
    ['/bin', '/usr/bin'].forEach((sysPath) => {
      customPath = appendPathSegment(customPath, sysPath);
    });
  } else if (isLinux) {
    customPath = appendPathSegment(customPath, '/bin');
  }

  const probeRsDir = path.join(childPath, "probe-rs");
  const z7Path = path.join(childPath, isWin32 ? "7za.exe" : "7zz");
  const rgPath = path.join(childPath, isWin32 ? "rg.exe" : "rg");
  const probeRsPath = path.join(probeRsDir, `probe-rs${isWin32 ? ".exe" : ""}`);
  customPath = appendPathSegment(customPath, probeRsDir);
  customPath = appendGitToolPaths(customPath);
  process.env.PATH = customPath;

  builder.applyCommandEnv(childPath);

  process.env.AILY_CHILD_PATH = childPath;
  process.env.AILY_7ZA_PATH = fs.existsSync(z7Path) ? z7Path : path.join(childPath, isWin32 ? "7za.exe" : "7zz");
  process.env.AILY_RG_PATH = fs.existsSync(rgPath) ? rgPath : path.join(childPath, isWin32 ? "rg.exe" : "rg");
  process.env.AILY_PROBE_RS_PATH = probeRsPath;
}

function runInstallEnv(childPath) {
  try {
    if (isDarwin && !app.isPackaged) {
      macosInstallEnv(childPath);
    } else if (isWin32) {
      windowsInstallEnv(childPath);
    }
  } catch (error) {
    console.error("installEnv error: ", error);
  }

  applyChildToolEnv(childPath);
}

// 环境变量加载
function loadEnv() {
  let childPath = serve
    ? path.join(__dirname, "..", "child")
    : path.join(process.resourcesPath, "child");

  if (!fs.existsSync(childPath)) {
    const devChildPath = path.join(__dirname, "..", "child");

    if (fs.existsSync(devChildPath)) {
      console.warn(`child 工具目录不存在，回退到开发目录: ${childPath} -> ${devChildPath}`);

      childPath = devChildPath;
    }
  }

  // 读取config.json文件
  const configPath = path.join(__dirname, 'config', "config.json");
  const conf = JSON.parse(fs.readFileSync(configPath));

  const defaultCoderConfig = conf.coder && typeof conf.coder === 'object'
    ? conf.coder
    : {};

  const buildProduct = getBuildProduct();

  // 显式数据目录优先，避免便携部署或隔离验收落入用户默认目录。
  process.env.AILY_APPDATA_PATH = resolveAilyAppDataPath({
    env: process.env,
    platform: process.platform,
    home: os.homedir(),
    config: conf,
  });

  builder.configureCacheEnvironment();

  if (repairBootstrap) process.env.AILY_BUILDER_PATH = path.join(path.dirname(repairBootstrap.record.privateAppData), 'builder-cache');

  process.env.AILY_CONNECTOR_DATA_PATH = path.join(
    process.env.AILY_APPDATA_PATH,
    "connector",
  );

  // 确保应用数据目录存在
  if (!fs.existsSync(process.env.AILY_APPDATA_PATH)) {
    try {
      fs.mkdirSync(process.env.AILY_APPDATA_PATH, { recursive: true });
    } catch (error) {
      console.error("创建应用数据目录失败:", error);
    }
  }

  try {
    initLogger(process.env.AILY_APPDATA_PATH);
    registerLoggerHandlers();
    registerProcessHealthDiagnostics();
  } catch (error) {
    console.error("initLogger error: ", error);
  }

  registerAppDataResourceCleanupHandlers();

  const authStore = require('./auth-store').createAuthStore(
    process.env.AILY_APPDATA_PATH,
    withAuthCredentialsLock,
  );

  const { runAuthCredentialIpc } = require('./auth-store');
  readHostAccessToken = async () => (await authStore.read()).access_token;
  // loadEnv runs again when macOS recreates the main window.
  for (const operation of ['read', 'write', 'clear']) {
    ipcMain.removeHandler(`auth-credentials-${operation}`);
  }

  ipcMain.handle('auth-credentials-read', () => runAuthCredentialIpc(() => authStore.read()));

  ipcMain.handle('auth-credentials-write', (_event, record, expectedRefreshToken) =>
    runAuthCredentialIpc(() => authStore.write(record, expectedRefreshToken)));

  ipcMain.handle('auth-credentials-clear', (_event, expectedAccessToken) =>
    runAuthCredentialIpc(() => authStore.clear(expectedAccessToken)));

  // 检测并读取appdata_path目录下是否有config.json文件
  const userConfigPath = path.join(process.env.AILY_APPDATA_PATH, "config.json");

  const cnRegionUrlKeys = [
    "api_server",
    "web",
    "ucenter_web",
    "tool_web",
    "npm_registry",
    "npm_registry_linux",
    "npm_registry_coder",
    "resource",
    "updater",
  ];

  const defaultRegions = conf.regions || {};
  const defaultCnRegion = (conf.regions && conf.regions.cn) || {};

  const forcedCnRegionUrls = cnRegionUrlKeys.reduce((urls, key) => {
    if (typeof defaultCnRegion[key] === 'string') {
      urls[key] = defaultCnRegion[key];
    }

    return urls;
  }, {});

  const hasCnRegionUrlChanges = (region) => {
    if (!region) {
      return true;
    }

    return cnRegionUrlKeys.some((key) => {
      const correctValue = forcedCnRegionUrls[key];

      return typeof correctValue === 'string' && region[key] !== correctValue;
    });
  };

  // 读取用户配置文件
  try {
    userConf = loadProductConfig(userConfigPath, conf, buildProduct, app.isPackaged ? isBetaHost() : null);
    const initialConfig = structuredClone(userConf);
    let needSave = false;

    if (userConf.regions && userConf.regions.cn) {
      for (const key of cnRegionUrlKeys) {
        const correctValue = forcedCnRegionUrls[key];

        if (typeof correctValue !== 'string') {
          continue;
        }

        const currentValue = userConf.regions.cn[key];

        if (currentValue !== correctValue) {
          console.log(`检测到需要更新的 cn.${key} 地址: ${currentValue || '(空)'} → ${correctValue}`);

          userConf.regions.cn[key] = correctValue;
          needSave = true;
        }
      }
    }

    // 合并配置文件
    const userRegions = userConf.regions || {};

    const userCoderConfig = userConf.coder && typeof userConf.coder === 'object'
      ? userConf.coder
      : {};

    const mergedRegions = Object.fromEntries(
      [...new Set([...Object.keys(defaultRegions), ...Object.keys(userRegions)])]
        .map((regionKey) => [
          regionKey,
          {
            ...(defaultRegions[regionKey] || {}),
            ...(userRegions[regionKey] || {}),
          },
        ]),
    );

    Object.assign(conf, userConf, {
      linux: {
        ...(conf.linux || {}),
        ...(userConf.linux || {}),
      },
      coder: {
        ...defaultCoderConfig,
        ...userCoderConfig,
      },
      regions: mergedRegions,
    });

    const buildFlavor = getBuildFlavor(conf);
    const officialRegion = getOfficialRegionForFlavor(buildFlavor);
    const configuredRegion = conf.region || officialRegion;

    if (shouldFallbackToOfficialRegion(configuredRegion, officialRegion, conf.regions)) {
      conf.region = officialRegion;
      userConf.region = officialRegion;
      needSave = true;
    }

    // 如果配置被修改，保存回文件
    if (needSave) {
      try {
        userConf = saveProductConfig(userConfigPath, buildProduct, initialConfig, userConf);
        console.log("用户配置文件已更新并保存:", userConfigPath);
      } catch (error) {
        console.error("保存用户配置文件失败:", error);
      }
    }
  } catch (error) {
    console.error("读取用户配置文件失败:", error);

    userConf = {}; // 确保userConf是一个对象
  }

  // TODO 下一版本删除，强制将 cn 区域所有地址设置为标准地址
  if (hasCnRegionUrlChanges(conf.regions && conf.regions["cn"])) {
    Object.assign(conf.regions["cn"], forcedCnRegionUrls);
  }

  const buildFlavor = getBuildFlavor(conf);
  const officialRegion = getOfficialRegionForFlavor(buildFlavor);

  const currentRegion = shouldFallbackToOfficialRegion(conf.region, officialRegion, conf.regions)
    ? officialRegion
    : (conf.region || officialRegion);

  const regionConfig = conf.regions && conf.regions[currentRegion] ? conf.regions[currentRegion] : conf.regions[officialRegion];
  const zipUrlState = getZipUrlState(conf, currentRegion);

  // 当前区域
  process.env.AILY_REGION = currentRegion;
  process.env.AILY_BUILD_FLAVOR = buildFlavor;
  process.env.AILY_BUILD_PRODUCT = buildProduct;
  process.env.AILY_OFFICIAL_REGION = officialRegion;

  // npm registry
  process.env.AILY_NPM_REGISTRY = ORIGINAL_AILY_NPM_REGISTRY || regionConfig.npm_registry;
  process.env.AILY_NPM_REGISTRY_LINUX = regionConfig.npm_registry_linux || conf.linux?.npm_registry || "";
  process.env.AILY_NPM_REGISTRY_CODER = regionConfig.npm_registry_coder || "";

  // 显式启动环境可临时覆盖子应用源；默认仍跟随当前服务区域。
  process.env.AILY_SUBAPP_INDEX_URL = ORIGINAL_SUBAPP_INDEX_URL
    || buildSubappIndexUrl(regionConfig.resource);

  // 设置 npm 使用应用数据目录下的配置文件，忽略系统 .npmrc
  const appNpmrcPath = path.join(process.env.AILY_APPDATA_PATH, ".npmrc");

  try {
    const registryLine = "@aily-project:registry=${AILY_NPM_REGISTRY}";
    const linuxRegistryLine = "@aily-project-linux:registry=${AILY_NPM_REGISTRY_LINUX}";
    const coderRegistryLine = "@aily-project-coder:registry=${AILY_NPM_REGISTRY_CODER}";
    const saveExactLine = "save-exact=true";

    if (!fs.existsSync(appNpmrcPath)) {
      fs.writeFileSync(
        appNpmrcPath,
        `${registryLine}\n${linuxRegistryLine}\n${coderRegistryLine}\naudit=false\nfund=false\n${saveExactLine}\n`,
      );
    } else {
      const existingNpmrc = fs.readFileSync(appNpmrcPath, "utf8");
      let nextNpmrc = existingNpmrc;

      if (/^@aily-project:registry=.*$/m.test(nextNpmrc)) {
        nextNpmrc = nextNpmrc.replace(/^@aily-project:registry=.*$/m, registryLine);
      } else {
        nextNpmrc += `${nextNpmrc.endsWith("\n") ? "" : "\n"}${registryLine}\n`;
      }

      if (/^@aily-project-linux:registry=.*$/m.test(nextNpmrc)) {
        nextNpmrc = nextNpmrc.replace(
          /^@aily-project-linux:registry=.*$/m,
          linuxRegistryLine,
        );
      } else {
        nextNpmrc += `${nextNpmrc.endsWith("\n") ? "" : "\n"}${linuxRegistryLine}\n`;
      }

      if (/^@aily-project-coder:registry=.*$/m.test(nextNpmrc)) {
        nextNpmrc = nextNpmrc.replace(
          /^@aily-project-coder:registry=.*$/m,
          coderRegistryLine,
        );
      } else {
        nextNpmrc += `${nextNpmrc.endsWith("\n") ? "" : "\n"}${coderRegistryLine}\n`;
      }

      if (!/^\s*save-exact\s*=/m.test(nextNpmrc)) {
        nextNpmrc += `${nextNpmrc.endsWith("\n") ? "" : "\n"}${saveExactLine}\n`;
      }

      if (nextNpmrc !== existingNpmrc) {
        fs.writeFileSync(appNpmrcPath, nextNpmrc);
      }
    }
  } catch (error) {
    console.error("创建或升级 .npmrc 文件失败:", error);
  }

  process.env.NPM_CONFIG_USERCONFIG = appNpmrcPath;

  // 清理可能来自系统/终端的代理相关环境变量，避免 npm 在 app 内部使用系统代理
  try {
    const proxyEnvKeys = [
      'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy',
      'ALL_PROXY', 'all_proxy', 'PROXY', 'proxy',
      'NPM_CONFIG_PROXY', 'NPM_CONFIG_HTTPS_PROXY', 'npm_config_proxy', 'npm_config_https_proxy',
      'npm_config_https-proxy', 'npm_config_proxy'
    ];

    proxyEnvKeys.forEach((k) => {
      if (process.env[k]) {
        delete process.env[k];
      }
    });

    // 也清理在 env 配置中以 npm 配置形式存在的 https-proxy/http-proxy
    if (process.env.npm_config_https_proxy) delete process.env.npm_config_https_proxy;
    if (process.env.npm_config_http_proxy) delete process.env.npm_config_http_proxy;
  } catch (e) {
    console.error('清理代理环境变量失败:', e);
  }

  // aily-builder / aily-linter / aily-connector 使用独立的 npm 全局 prefix。
  // AppData 根目录本身是开发板、SDK 和工具包的普通 npm 项目；两者共用
  // node_modules 时，开发板依赖的 npm install/uninstall 会清理掉全局工具。
  process.env.AILY_NPM_PREFIX = resolveAilyNpmPrefix({ env: process.env });

  try {
    fs.mkdirSync(process.env.AILY_NPM_PREFIX, { recursive: true });
  } catch (error) {
    console.error("创建应用 npm 全局目录失败:", error);
  }

  process.env.npm_config_prefix = process.env.AILY_NPM_PREFIX;

  // 默认全局编译器路径
  process.env.AILY_COMPILERS_PATH = path.join(process.env.AILY_APPDATA_PATH, "tools",);
  // 默认全局烧录器路径
  process.env.AILY_TOOLS_PATH = path.join(process.env.AILY_APPDATA_PATH, "tools");
  // 默认全局SDK路径
  process.env.AILY_SDK_PATH = path.join(process.env.AILY_APPDATA_PATH, "sdk");

  if (repairBootstrap) {
    process.env.AILY_SDK_PATH = repairBootstrap.record.sharedResources.sdk;
    process.env.AILY_TOOLS_PATH = repairBootstrap.record.sharedResources.tools;
    process.env.AILY_COMPILERS_PATH = repairBootstrap.record.sharedResources.compilers;
  }

  // zip包下载镜像地址：auto 模式输出完整列表，手动模式仅输出选中地址
  process.env.AILY_ZIP_URLS = JSON.stringify(zipUrlState.urls);
  // zip包下载地址
  process.env.AILY_ZIP_URL = zipUrlState.currentUrl || regionConfig.resource;
  // API服务器地址
  process.env.AILY_API_SERVER = regionConfig.api_server;
  process.env.AILY_TOOL_WEB = regionConfig.tool_web || '';
  process.env.AILY_PROJECT_PATH = conf["project_path"];

  // child 目录只管理 Node、7z、probe-rs 等随应用分发的工具；
  // aily-builder、aily-linter 与 aily-connector 由 npm 安装到应用专用的全局 prefix。

  // 先准备应用运行环境；工具路径、按需安装与重试由各自生命周期统一负责。
  if (repairBootstrap) applyChildToolEnv(childPath);
  else runInstallEnv(childPath);

  const appVersion = app.getVersion();
  const isE2E = process.env.AILY_E2E === "1";
  const allowE2ERefresh = process.env.AILY_E2E_ALLOW_TOOL_REFRESH === "1";
  const refreshEnabled = !repairBootstrap && (!isE2E || allowE2ERefresh);
  const localTools = [['aily-builder', builder], ['aily-linter', linter]];
  const toolPolicy = { configPath: userConfigPath, appVersion, refreshEnabled, installIfMissing: refreshEnabled };

  for (const [, tool] of localTools) tool.configure(childPath, toolPolicy);

  if (isE2E && !allowE2ERefresh) {
    console.log("E2E mode: skipping automatic aily-builder, aily-linter and aily-connector latest refresh");
  }

  // 连接服务不依赖 Builder/Linter。npm 安装仍由共享 prefix 队列互斥，不阻塞已就绪的连接能力。
  const connectorInitialization = connector.initialize(
    childPath,
    undefined,
    {
      // Install the latest protocol-compatible connector. Local development uses
      // setup:local-connector or an explicit AILY_CONNECTOR_PROJECT override.
      installManaged: shouldRefreshToolForAppVersion(userConfigPath, 'aily-connector', appVersion, { refreshEnabled }),
    },
  );

  connectorInitialization.then((result) => {
    // 只记录确实完成的刷新；云模式跳过的本地工具不会因此失去升级机会。
    if (result.startupInstallSucceeded) markToolRefreshedForAppVersion(userConfigPath, 'aily-connector', appVersion);

    if (result.startupInstallAttempted && !result.startupInstallSucceeded) {
      console.warn(`aily-connector@latest startup install failed: ${result.startupInstallError || result.error || "unknown error"}`);
    }

    if (!result.ok) {
      console.warn(`aily-connector is not ready: ${result.error || "unknown error"}`);
    }
  }).catch((error) => console.warn("aily-connector initialization failed:", error));

  // 云模式只配置本地工具，不安装；切回本地后的实际 wait-ready 请求负责按需准备。
  if (userConf?.compile?.backend !== 'cloud') {
    for (const [name, tool] of localTools) {
      void tool.ensureReady().then(result => {
        if (!result.ok || result.startupInstallError) console.warn(`${name} 初始化失败: ${result.startupInstallError || result.error}`);
      }).catch(error => console.warn(`${name} 初始化失败:`, error));
    }
  }

  // 当前系统语言
  process.env.AILY_SYSTEM_LANG = app.getLocale();

  // console.log("====process.env:", process.env)
}

// 更新已存在主窗口的内容（用于second-instance处理）
async function updateMainWindowWithPendingData() {
  if (!mainWindow || !mainWindow.webContents) {
    console.log('主窗口不存在，无法更新内容');

    return;
  }

  let targetUrl = null;

  if (pendingFileToOpen) {
    if (!projectOpenRendererReady) return;

    const request = pendingFileToOpen;

    pendingFileToOpen = null;

    if (typeof request !== 'string' && !startupProjectOpen.dispatch(request, rendererGeneration)) return;

    mainWindow.webContents.send('open-project-from-file', request);

    if (mainWindow.isMinimized()) mainWindow.restore();

    mainWindow.focus();

    return;
  } else if (pendingRoute) {
    // 构建路由URL
    let routePath = pendingRoute;

    // 如果有查询参数，添加到路由中
    if (pendingQueryParams) {
      const queryString = new URLSearchParams();

      Object.keys(pendingQueryParams).forEach(key => {
        queryString.append(key, pendingQueryParams[key]);
      });

      routePath += (routePath.includes('?') ? '&' : '?') + queryString.toString();
    }

    console.log('Updating existing window with custom route:', routePath);

    targetUrl = `#/${routePath}`;
    pendingRoute = null;
    pendingQueryParams = null;
  }

  // 如果有目标URL，导航到该页面
  if (targetUrl) {
    await loadAppRenderer(mainWindow, targetUrl);
  }
}

function createWindow() {
  // 检查是否为首次启动（没有窗口状态记录文件）
  const winStateFilePath = path.join(process.env.AILY_APPDATA_PATH, 'window-state.json');
  const isFirstLaunch = !fs.existsSync(winStateFilePath);

  const winState = new WinState({
    defaultWidth: 1200,
    defaultHeight: 780,
    electronStoreOptions: {
      name: 'window-state',
      cwd: process.env.AILY_APPDATA_PATH,
    },
  });

  const normalBounds = windowStateController.normalize(winState.state);

  Object.assign(winState.state, normalBounds);

  mainWindow = new BrowserWindow({
    ...normalBounds,
    show: false,
    minWidth: Math.min(800, normalBounds.width),
    minHeight: Math.min(600, normalBounds.height),
    frame: false,
    titleBarStyle: isDarwin ? 'hiddenInset' : 'default',
    alwaysOnTop: false,
    autoHideMenuBar: true,
    icon: serve ? path.join(__dirname, "../public/icon.ico") : path.join(process.resourcesPath, "icon.ico"),
    webPreferences: {
      nodeIntegration: true,
      webSecurity: false,
      preload: path.join(__dirname, "preload.js"),
      enableBlinkFeatures: 'WebBluetooth',
      // 启用 Web Serial API 支持
      // enableBlinkFeatures: 'Serial',
      // 禁用后台节流和页面可见性，避免在后台时停止渲染
      backgroundThrottling: false,
      pageVisibility: true,
    },
  });

  registerWebBluetoothChooser(mainWindow);

  const projectContents = mainWindow.webContents;

  const publishOpenedProject = () => {
    if (mainWindow?.webContents === projectContents) {
      cliBridge?.updateProject(getOpenedProjectPathFromWindow());
    }
  };

  projectContents.on('did-navigate', publishOpenedProject);

  projectContents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    if (isMainFrame) publishOpenedProject();
  });

  mainWindow.webContents.on('did-start-navigation', (details) => {
    if (!shouldBeginRendererGeneration(details)) {
      return;
    }

    beginRendererGeneration('did-start-navigation');
  });

  windowStateController.attach(mainWindow, { bounds: normalBounds, minimum: { width: 800, height: 600 } });

  // electron-win-state 未持久化 isMaximized / isFullScreen，关闭前写入 store，供下次 ready-to-show 恢复
  mainWindow.on('close', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const state = windowStateController.snapshot(mainWindow);

      Object.assign(winState.state, state.normalBounds);

      winState.state.isMaximized = state.mode === 'maximized';
      winState.state.isFullScreen = state.mode === 'fullscreen';

      winState.saveState();
    }
  });

  // Normal bounds are tracked independently from maximized/fullscreen geometry.
  mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) projectOpenRendererReady = false;
  });

  // mainWindow.setMenu(null);

  // 当页面准备好显示时，再显示窗口（首次启动时最大化）
  mainWindow.once('ready-to-show', () => {
    if (isFirstLaunch || winState.state.isMaximized === true) {
      mainWindow.maximize();
    }

    if (winState.state.isFullScreen === true) {
      mainWindow.setFullScreen(true);
    }

    mainWindow.show();
  });

  // 根据是否有待打开的项目路径或路由参数来决定加载的页面
  let targetUrl = null;

  // File opens use one receiver even on startup, after the renderer subscribes.
  if (!pendingFileToOpen && pendingRoute) {
    // 构建路由URL
    let routePath = pendingRoute;

    // 如果有查询参数，添加到路由中
    if (pendingQueryParams) {
      const queryString = new URLSearchParams();

      Object.keys(pendingQueryParams).forEach(key => {
        queryString.append(key, pendingQueryParams[key]);
      });

      routePath += (routePath.includes('?') ? '&' : '?') + queryString.toString();
    }

    console.log('Loading with custom route:', routePath);

    targetUrl = `#/${routePath}`;
    pendingRoute = null;
    pendingQueryParams = null;
  }

  // 加载页面
  if (targetUrl) {
    void loadAppRenderer(mainWindow, targetUrl);
  } else {
    void loadAppRenderer(mainWindow);
  }

  mainWindow.webContents.on('render-process-gone', (event, details) => {
    console.error('Renderer process gone:', details.reason, 'exitCode:', details.exitCode);
    invalidateRendererGeneration(`render-process-gone:${details.reason}`);

    if (!serve) return;

    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        console.log('Reloading renderer after crash...');
        void loadAppRenderer(mainWindow);
      }
    }, 1000);
  });

  // 开发环境下的热重载处理
  if (serve) {
    // 处理页面加载失败，支持自动恢复
    mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // 只处理主框架的加载失败
      if (!isMainFrame) return;

      // -3 (ERR_ABORTED) 是正常的导航中止（如热重载触发新导航），无需处理
      if (errorCode === -3) return;

      console.log(`页面加载失败: errorCode=${errorCode}, description=${errorDescription}, url=${validatedURL}`);

      // 对于开发环境中的各类加载失败，尝试重新加载
      const retryDelay = errorCode === -102 ? 1000 : 500;

      console.log(`${retryDelay}ms 后尝试重新加载...`);

      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          void loadAppRenderer(mainWindow);
        }
      }, retryDelay);
    });

    // 监听页面加载完成
    mainWindow.webContents.on('did-finish-load', () => {
      console.log('页面加载完成');
    });

    // 开启 DevTools (可选)
    // mainWindow.webContents.openDevTools();
  }

  // 当主窗口被关闭时，进行相应的处理
  mainWindow.on("closed", () => {
    invalidateRendererGeneration('window-closed');

    mainWindow = null;

    cliBridge?.updateProject(null);
    rendererCommandGate.notify();
    app.quit();
  });

  // 注册ipc handlers
  revokeBetaAccess = registerUpdaterHandlers(mainWindow, async () => ({
    email: hostAuthState.user?.email,
    token: await readHostAccessToken(),
  }), setChatBetaAccess, isBetaHost(), prepareStableSubapps);
  registerTerminalHandlers(mainWindow);

  windowController = registerWindowHandlers(mainWindow, {
    readAccessToken: readHostAccessToken,
    windowStateController,
    resolveRendererUrl: resolveAppRendererUrl,
    getRendererGeneration: () => rendererGeneration,
    canCloseMainWindow: () => applicationQuit.canClose(),
  });

  registerNpmHandlers(mainWindow);

  if (!libraryDependenciesRegistered) {
    // Register once; the memory belongs to the process, not a renderer generation.
    libraryDependenciesRegistered = true;

    ipcMain.handle('library-dependencies:capabilities', event => {
      if (!isCurrentMainRenderer(event.sender) || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('Library capabilities require the current main frame.');
      }

      return librarySessions.capabilities();
    });

    ipcMain.handle('library-dependencies', async (event, { operation, projectPath, request, reader }) => {
      if (!isCurrentMainRenderer(event.sender) || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('Library operations require the current main frame.');
      }

      if (operation === 'status') {
        // The preload and the program journal use the same storage executor.
        // Bind that identity to the actual sending frame before using it.
        const publisher = reader?.hostPid === process.pid && reader.storagePid === event.senderFrame.osProcessId ? reader : undefined;

        return librarySessions.readStatus(projectPath, publisher);
      }
      if (operation === 'getBlocklyLibraryInstallFailures') {
        try { return { ok: true, failures: await librarySessions.run(operation, projectPath, request) }; }
        catch (error) { return { ok: false, code: error.code, message: error.message }; }
      }
      try { return await runProjectLibraryOperation(operation, projectPath, request); }
      catch (error) {
        // Electron drops custom Error fields when rejecting an IPC invocation.
        if (error?.code === 'LIBRARY_HISTORY_RECOVERY_CONFLICT') {
          return { ok: false, code: error.code, message: error.message };
        }
        throw error;
      }
    });
  }

  if (!buildDeliveryAuthority) {
    const deliveryChildRoot = path.dirname(path.dirname(require('./child-script-path').childScriptPath('compile.js')));

    buildDeliveryAuthority = createBuildDeliveryAuthority({
      childRoot: deliveryChildRoot,
      getOwner: getCurrentRendererOwner,
      querySource: queryBuildSource,
      captureCompilationBinding: sender => captureSimulatorCompilationBinding(browserExecutionRegistry, sender),
    });

    ipcMain.handle('build-delivery-query', (event, request) => {
      if (!isCurrentMainRenderer(event.sender) || event.senderFrame !== event.sender.mainFrame) throw new Error('Build delivery query requires the current main frame.');

      return buildDeliveryAuthority.query(event.sender, request);
    });
  }

  if (!cloudBuildController) {
    // 主入口只连接应用状态；网络任务、产物租约、烧录取消和防休眠由云编译控制器管理。
    cloudBuildController = require('./cloud-build/ipc').registerCloudBuildHandlers({
      ipcMain,
      backend: userConf?.compile?.backend,
      powerSaveBlocker,
      getOwner: getCurrentRendererOwner,
      // 设置窗口和主页面初始化阶段仅可读取部署信息、检查连接，不能提交编译或烧录。
      canReadGateway: sender => isCurrentMainRenderer(sender) || windowController?.isSettingsWindowSender(sender) === true,
      getAuth: queryCloudBuildAuth,
      querySource: queryBuildSource,
      getBlocklyLibraryInstallFailures: projectPath => projectLibraries.getBlocklyLibraryInstallFailures(projectPath),
      getRuntimeRoot: () => process.env.AILY_TOOLS_PATH || path.join(process.env.AILY_APPDATA_PATH, 'tools'),
    });
  }

  // Debugger consumes a selected artifact, independent of build provenance.
  // Runtime/executable paths remain native configuration, not renderer input.
  if (!simulatorDebugPreviewRegistered) {
    const { createBuildDebugPreview, resolvePreviewConfiguration, registerBuildDebugPreview } = require('./build-debug-preview');
    const { createDebugMonitorPresenter } = require('./simulator-debug-monitor');
    const { registerNativeObserver } = require('./subapp-native-observer');
    const presenter = createDebugMonitorPresenter(BrowserWindow, { ipcMain });

    registerNativeObserver(ipcMain, { presenter, isRenderer: sender => {
      if (isCurrentMainRenderer(sender)) return true;

      // Only the host's own standalone observer route, never child iframes or URLs.
      if (!sender || sender.isDestroyed() || !BrowserWindow.fromWebContents(sender)) return false;

      try {
        const source = new URL(sender.getURL()), host = new URL(mainWindow.webContents.getURL());

        return source.origin === host.origin && source.pathname === host.pathname
          && /^#\/child-tool\/simulator-debugger(?:\?|$)/.test(source.hash);
      } catch { return false; }
    } });

    const preview = createBuildDebugPreview({ registry: nativeSubappRegistry,
      present: presenter,
      configuration: request => resolvePreviewConfiguration({ ...request,
        childRoot: process.env.AILY_CHILD_PATH || path.join(__dirname, '..', 'child'),
        appData: resolveAilyAppDataPath(), runtimeManifestPath: process.env.AILY_SIMDEBUG_RUNTIME_MANIFEST,
        resourcesPath: app.isPackaged ? process.resourcesPath : undefined }) });

    registerBuildDebugPreview(ipcMain, { isCurrentRenderer: isCurrentMainRenderer, preview,
      previewEnabled: process.env.AILY_SIMDEBUG_PREVIEW === '1' });

    simulatorDebugPreviewRegistered = true;
  }

  registerCmdHandlers(mainWindow, { buildDeliveryAuthority, canClearSharedBuild: (event, projectPath) =>
    getBuildProduct() === 'blockly' && !!getCurrentRendererOwner(event.sender) && event.senderFrame === event.sender.mainFrame
    && ownsProjectNavigation(projectPath)
    && projectLock.normalizeProjectPathLoose(projectPath) === projectLock.normalizeProjectPathLoose(getOpenedProjectPathFromWindow()),
  });

  registerAilyServicesStreamHandlers(mainWindow);
  registerWebviewBridgeHandlers();

  if (!webviewDebuggerSurfaceHandlersRegistered) {
    registerWebviewDebuggerSurfaceHandlers({ BrowserWindow, WebContentsView, ipcMain, shell });

    webviewDebuggerSurfaceHandlersRegistered = true;
  }

  registerMCPHandlers(mainWindow);
  registerToolsHandlers(mainWindow);
  registerNotificationHandlers(mainWindow, getBuildProduct());
  registerProbeRsHandlers(mainWindow);
  registerBleHandlers();

  const subappReleaseTrustRoot = loadBundledSubappReleaseTrustRoot();

  registerSubappManagerHandlers(() => mainWindow, {
    browserExecutionRegistry: { ...browserExecutionRegistry, getSimulatorProjectName },
    releaseTrustPolicies: subappReleaseTrustRoot.policies,
    buildProduct: getBuildProduct(),
    betaHost: isBetaHost(),
    canMutateSharedTree: () => !hasOtherRunningInstances(),
    requireBlocklyChatCompatibility: getBuildProduct() !== 'coder',
    allowBlocklyChatDevelopment: serve && !app.isPackaged,
    isCoderProjectOpen: () => getBuildProduct() === 'coder'
      && !!(projectContextState.workspace || heldProjectLockNormalized || coderOpenProjects.length),
    versionCleanupProfiles: [
      path.join(app.getPath('userData').replace(/[/\\]instances[/\\][^/\\]+$/, ''), 'instances'),
      path.join(app.getPath('appData'), getBuildProduct() === 'coder' ? 'aily blockly' : 'aily Coder', 'instances'),
    ],
    getRunningSubappConfig,
    forceStopChildToolByCatalogId,
    listChildToolHoldersForCatalogId,
    canActivateUpdate: (entry) => {
      if (hasOtherRunningInstances()) {
        return { ok: false, reason: 'Another aily blockly instance is running' };
      }

      if (listChildToolHoldersForCatalogId(entry.id).length > 0) {
        return { ok: false, reason: `${entry.id} is already running` };
      }

      return { ok: true };
    },
  });

  builder.registerHandlers(() => mainWindow);
  linter.registerHandlers(() => mainWindow);
  connector.registerHandlers();

  // 在多实例模式下，监听OAuth回调文件的变化
  if (shouldUseMultiInstance()) {
    const callbackFilePath = path.join(app.getPath('userData'), 'oauth-callback.json');

    // 检查是否已有OAuth回调文件
    if (fs.existsSync(callbackFilePath)) {
      try {
        const callbackData = JSON.parse(fs.readFileSync(callbackFilePath, 'utf8'));

        // 检查回调数据是否是最近的（5分钟内）
        if (Date.now() - callbackData.timestamp < 5 * 60 * 1000) {
          console.log('发现OAuth回调文件，发送回调数据');

          if (mainWindow && mainWindow.webContents) {
            mainWindow.webContents.send('oauth-callback', callbackData);
          } else {
            global.pendingOAuthCallback = callbackData;
          }
        }

        // 删除已处理的回调文件
        fs.unlinkSync(callbackFilePath);
      } catch (error) {
        console.error('处理OAuth回调文件失败:', error);
      }
    }

    // 监听OAuth回调文件的创建
    const callbackDir = path.dirname(callbackFilePath);

    if (fs.existsSync(callbackDir)) {
      fs.watch(callbackDir, (eventType, filename) => {
        if (filename === 'oauth-callback.json' && eventType === 'rename') {
          // 延迟一点确保文件写入完成
          setTimeout(() => {
            if (fs.existsSync(callbackFilePath)) {
              try {
                const callbackData = JSON.parse(fs.readFileSync(callbackFilePath, 'utf8'));

                console.log('检测到OAuth回调文件变化，发送回调数据');

                if (mainWindow && mainWindow.webContents) {
                  mainWindow.webContents.send('oauth-callback', callbackData);

                  // 将窗口置前显示
                  if (mainWindow.isMinimized()) {
                    mainWindow.restore();
                  }

                  mainWindow.focus();
                  mainWindow.show();
                }

                // 删除已处理的回调文件
                fs.unlinkSync(callbackFilePath);
              } catch (error) {
                console.error('处理OAuth回调文件变化失败:', error);
              }
            }
          }, 100);
        }
      });
    }
  }
}

// 监听 Windows / Linux second-instance 事件
const gotTheLock = app.requestSingleInstanceLock();

if (shouldUseMultiInstance()) {
  // 多实例模式：检查是否是协议启动
  const isProtocolLaunch = process.argv.some(isSupportedProtocolUrl);

  if (isProtocolLaunch) {
    // 协议启动时，检查是否已有其他实例能处理
    if (!gotTheLock) {
      // 如果已有实例在运行，让现有实例处理协议
      console.log('检测到协议启动且已有实例运行，让现有实例处理');

      // 不立即退出，而是让second-instance事件处理
    } else {
      // 如果获得了锁但是是协议启动，说明没有现有实例
      console.log('协议启动且获得锁，将创建实例处理协议');
    }
  } else {
    // 非协议启动的多实例模式：释放单实例锁，允许多个实例运行
    if (gotTheLock) {
      app.releaseSingleInstanceLock();
    }
  }

  // 监听second-instance事件，用于处理协议链接
  app.on('second-instance', (event, commandLine, workingDirectory) => {
    console.log('收到second-instance事件，命令行参数:', commandLine.map(protocolLogValue));

    // 查找协议链接
    const protocolUrl = commandLine.find(isSupportedProtocolUrl);

    if (protocolUrl) {
      console.log('在second-instance中处理协议链接:', protocolLogValue(protocolUrl));

      // 检查是否是示例相关的URL，如果是则忽略（由新实例处理）
      try {
        const urlObj = new URL(protocolUrl);
        let fullPath = urlObj.pathname;

        if (urlObj.hostname && urlObj.hostname !== '') {
          fullPath = '/' + urlObj.hostname + urlObj.pathname;
        }

        const normalizedPath = fullPath.replace(/\/$/, '');

        if (normalizedPath === '/examples' || normalizedPath === '/open-examples' || normalizedPath === '/open-template') {
          console.log('检测到示例相关URL，忽略second-instance处理，将由新实例处理');

          return;
        }
      } catch (e) {
        console.error('解析协议URL失败:', e);
      }

      handleProtocol(protocolUrl);

      // 处理协议后不要置前窗口，让具体的处理逻辑决定
      return;
    } else {
      // 处理其他类型的启动参数（如.abi文件、路由参数等）
      handleCommandLineArgs(commandLine, workingDirectory);

      void (async () => {
        // 如果有待处理的文件或路由，更新主窗口
        if (pendingFileToOpen || pendingRoute) {
          await updateMainWindowWithPendingData();
        }

        // 将现有窗口置前
        if (mainWindow) {
          if (mainWindow.isMinimized()) {
            mainWindow.restore();
          }

          mainWindow.focus();
          mainWindow.show();
        }
      })();
    }
  });
} else {
  // 单实例模式：保持原有逻辑
  if (!gotTheLock) {
    // 如果无法获取单实例锁，说明已有实例在运行
    // 直接退出，让系统的协议处理机制将协议链接传递给已存在的实例
    app.quit();
  } else {
    // 监听second-instance事件，处理协议链接和其他启动参数
    app.on('second-instance', (event, commandLine, workingDirectory) => {
      // 查找协议链接
      const protocolUrl = commandLine.find(isSupportedProtocolUrl);

      if (protocolUrl) {
        console.log('在second-instance中处理协议链接:', protocolLogValue(protocolUrl));
        handleProtocol(protocolUrl);
      } else {
        // 处理其他类型的启动参数（如.abi文件、路由参数等）
        handleCommandLineArgs(commandLine, workingDirectory);

        void (async () => {
          // 如果有待处理的文件或路由，更新主窗口
          if (pendingFileToOpen || pendingRoute) {
            await updateMainWindowWithPendingData();
          }

          // 将现有窗口置前
          if (mainWindow) {
            if (mainWindow.isMinimized()) {
              mainWindow.restore();
            }

            mainWindow.focus();
            mainWindow.show();
          }
        })();
      }
    });
  }
}

// Windows 任务栏跳转列表（Jump List），仅 Windows 有效；macOS 无对应 API，多开见 Dock 菜单「新建实例」或终端 `open -n`。
if (typeof app.setUserTasks === "function") {
  // app.setUserTasks([
  //   {
  //     program: process.execPath,
  //     arguments: "--new-window",
  //     iconPath: process.execPath,
  //     iconIndex: 0,
  //     title: "New Window",
  //     description: "Create a new window",
  //   },
  // ]);
}

// TODO: 最近项目列表

/**
 * Apple Silicon Mac 上若未装 Rosetta，内置 x86_64 子进程无法运行；本机为 arm64 应用时也需要 Rosetta。
 * 已可用则跳过；否则异步触发 softwareupdate，不阻塞窗口创建。
 */
function ensureRosettaIfNeededOnDarwin() {
  if (!isDarwin) {
    return;
  }

  try {
    const { execSync, execFile, execFileSync } = require("child_process");

    const arm64Machine =
      execSync("sysctl -n hw.optional.arm64", {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() === "1";

    if (!arm64Machine) {
      return;
    }

    try {
      execFileSync("/usr/bin/arch", ["-x86_64", "/usr/bin/true"], { stdio: "ignore" });
      console.log("Rosetta 已就绪，内置 x86 工具可在此 Mac 上运行");

      return;
    } catch {
      // 未安装或 Rosetta 不可用，继续安装流程
    }

    execFile(
      "/usr/sbin/softwareupdate",
      ["--install-rosetta", "--agree-to-license"],
      { stdio: "inherit" },
      (err) => {
        if (err) {
          console.warn(
            "自动安装 Rosetta 未成功，内置 x86 工具可能无法运行，可手动安装 Rosetta:",
            err.message
          );
        } else {
          console.log("Rosetta：自动安装命令执行成功");
        }
      }
    );
  } catch (e) {
    console.warn("检测 Apple Silicon / Rosetta 失败，跳过自动安装:", e.message);
  }
}

// 未安装到「应用程序」时只显示安装引导，不初始化内置工具、主窗口或项目。
let macosInstallGuideWindow = null;

function openMacosInstallGuideIfNeeded() {
  if (!isDarwin || !app.isPackaged || repairBootstrap) return false;

  const report = inspectMacosLaunchLocation({
    platform: process.platform,
    paths: [process.execPath, app.getAppPath(), process.resourcesPath],
    appName: app.getName(),
    product: getBuildProduct(),
    locale: app.getLocale(),
  });

  if (!report.unsafe) return false;

  macosInstallGuideWindow = showMacosInstallGuide({ BrowserWindow, ipcMain, shell, app, nativeImage, nativeTheme, report });

  return true;
}

app.on("ready", async () => {
  if (openMacosInstallGuideIfNeeded()) return;

  // 检查是否是协议启动
  const protocolUrl = process.argv.find(isSupportedProtocolUrl);

  // 判断是否是纯转发型协议（不需要创建窗口的协议路径）
  if (protocolUrl) {
    try {
      const urlObj = new URL(protocolUrl);
      let fullPath = urlObj.pathname;

      if (urlObj.hostname && urlObj.hostname !== '') {
        fullPath = '/' + urlObj.hostname + urlObj.pathname;
      }

      // The existing instance handles project imports; forwarding must not create another copy/window.
      if (fullPath === '/project/open' && !gotTheLock && parseCloudProjectOpen(protocolUrl, getBuildProduct())) {
        app.quit();
        return;
      }
      if (fullPath === '/project/import' && !gotTheLock) {
        require('./project-url-import').parseProjectImportUrl(protocolUrl, getBuildProduct());
        app.quit();
        return;
      }

      // OAuth 回调：无需创建窗口，直接转发给已运行的实例后退出
      if (fullPath === '/auth/callback') {
        console.log('检测到 OAuth 回调协议启动，跳过窗口创建，直接转发处理');
        handleProtocol(protocolUrl);

        // handleProtocol 内部对找到目标实例的情况会调用 app.quit()
        // 兜底：若未找到目标实例（主窗口已关闭等异常情况），延迟退出
        setTimeout(() => {
          app.quit();
        }, 500);

        return;
      }
    } catch (e) {
      console.error('应用启动时解析协议 URL 失败:', e);
    }
  }

  try {
    if (!repairBootstrap) ensureRosettaIfNeededOnDarwin();

    loadEnv();
    applyAppIdentity(process.env.AILY_BUILD_PRODUCT);
    // Run after Electron's ready listeners have installed the default native menu.
    setImmediate(() => refreshApplicationMenu({ app, Menu }));
  } catch (error) {
    console.error("loadEnv error: ", error);
  }

  if (isDarwin && app.dock) {
    setupDarwinDockMenu();
  }

  if (isWin32 && !repairBootstrap) {
    setupWindowsJumpListTasks();
  }

  if (protocolUrl) {
    console.log('应用启动时检测到协议参数:', protocolLogValue(protocolUrl));
    // 延迟处理协议，确保窗口创建完成
    setTimeout(() => {
      handleProtocol(protocolUrl);
    }, 1000);
  }

  // 创建主窗口
  try {
    await ensurePackagedRendererServerStarted();
  } catch (error) {
    console.error("Failed to start packaged renderer server:", error);

    dialog.showErrorBox(
      `Unable to start ${app.getName()}`,
      `The application interface could not be loaded: ${error.message}`,
    );

    app.quit();

    return;
  }

  // Preloads inherit this immutable execution address when the renderer is
  // created. Setting it only after createWindow loses the original main PID.
  process.env.AILY_LIBRARY_HOST_PID = String(process.pid);

  if (!repairBootstrap && !pendingFileToOpen && !pendingRoute) {
    const interrupted = projectCrashResumeController()?.interruptedProject();

    if (interrupted?.ok && interrupted.project) {
      pendingFileToOpen = startupProjectOpen.stage(interrupted);
    }
  }

  createWindow();
  registerPowerMonitorLifecycle();
  // 启动 CLI bridge（供外部 CLI 驱动打开/关闭/重载项目）
  startCliBridgeIfPossible();
});

// === Web Serial API 支持 ===
// 渲染端选择串口路径后，通过 IPC 设置首选端口；随后调用 navigator.serial.requestPort()
// 时由主进程 select-serial-port 事件按路径匹配并自动选中，与 ESPConnect 在浏览器内
// 直接用 WebSerial 的体验一致。
const webSerialPreferredPortByContents = new WeakMap();

ipcMain.handle('webserial-set-preferred-port', (event, portPath) => {
  if (event?.sender && typeof portPath === 'string' && portPath) {
    webSerialPreferredPortByContents.set(event.sender, portPath);
  }

  return true;
});

ipcMain.handle('webserial-clear-preferred-port', (event) => {
  if (event?.sender) {
    webSerialPreferredPortByContents.delete(event.sender);
  }

  return true;
});

function normalizePortPath(value) {
  return typeof value === 'string' ? value.toLowerCase().replace(/[\\/]/g, '') : '';
}

function isAllowedWebDevicePermission(permission) {
  return permission === 'serial' || permission === 'bluetooth' || permission === 'bluetoothScanning';
}

function isAllowedWebDeviceType(deviceType) {
  return deviceType === 'serial' || deviceType === 'bluetooth' || deviceType === 'bluetoothLE';
}

app.on('web-contents-created', (event, contents) => {
  contents.session.on('select-serial-port', (event, portList, webContents, callback) => {
    event.preventDefault();

    if (!Array.isArray(portList) || portList.length === 0) {
      callback('');

      return;
    }

    const preferred = webSerialPreferredPortByContents.get(contents);

    if (preferred) {
      const target = normalizePortPath(preferred);
      const match = portList.find(p => normalizePortPath(p.portName) === target || normalizePortPath(p.path) === target);

      if (match) {
        callback(match.portId);

        return;
      }
    }

    // 兜底：优先匹配 ESP 系常见 VID/PID
    const espVids = new Set(['303a', '10c4', '1a86', '0403', '067b']);
    const espMatch = portList.find(p => espVids.has(String(p.vendorId || '').toLowerCase()));

    if (espMatch) {
      callback(espMatch.portId);

      return;
    }

    callback(portList[0].portId);
  });

  contents.session.setPermissionCheckHandler((wc, permission) => {
    return isAllowedWebDevicePermission(permission);
  });

  contents.session.setPermissionRequestHandler((wc, permission, callback) => {
    callback(isAllowedWebDevicePermission(permission));
  });

  contents.session.setDevicePermissionHandler((details) => {
    return isAllowedWebDeviceType(details.deviceType);
  });
});

// 当所有窗口都被关闭时退出应用（macOS 除外）
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

async function cleanupRegisteredChildProcesses() {
  const startedAt = Date.now();

  const stop = async (step, action) => {
    const stepStartedAt = Date.now();

    try {
      const result = await action();

      console.info('[PROC_TRACE][APP_CLEANUP_STEP]', {
        step, durationMs: Date.now() - stepStartedAt,
        status: result === false || result?.complete === false ? 'incomplete' : 'settled',
      });

      return result;
    } catch (error) {
      console.warn('[PROC_TRACE][APP_CLEANUP_STEP]', {
        step, durationMs: Date.now() - stepStartedAt, status: 'failed',
        error: error?.message || String(error),
      });

      throw error;
    }
  };

  beginWindowShutdown({ notifyRenderers: false });

  try { cliBridge?.close(); } catch (error) { console.warn('CLI bridge shutdown:', error); }

  console.info('[PROC_TRACE][APP_CLEANUP_START]', {
    cmd: getActiveCmdProcesses(),
    npm: getActiveNpmProcesses(),
    terminals: getActiveTerminals(),
    ailyServicesStreams: getActiveAilyServicesStreams()
  });

  beginCommandShutdown();
  beginNpmShutdown();
  beginAuthCredentialsShutdown();

  await Promise.allSettled([
    (async () => {
      try {
        const childTools = await stop('child-tools', stopAllChildToolSessions);

        if (!childTools.complete) console.warn('[PROC_TRACE][CHILD_TOOL_SHUTDOWN_INCOMPLETE]', childTools);
      } finally {
        await Promise.allSettled([
          stop('commands', killAllCmdProcesses),
          stop('npm', killAllNpmProcesses),
          stop('terminals', killAllTerminals),
          stop('aily-services', cancelAllAilyServicesStreams),
        ]);
      }
    })(),
    stop('library-workers', () => require('./library-dependencies').stopLibraryDependencyWorkers()),
    stop('cloud-build', () => cloudBuildController?.shutdown()),
    stop('connector', () => connector.shutdown()),
    stop('renderer-server', () => packagedRendererServer?.close()),
  ]);

  await stop('native-jobs', () => require('./owned-process').stopAllOwnedProcesses());
  releaseAllAuthCredentialsLocks();
  console.info('[PROC_TRACE][APP_CLEANUP_COMPLETE]', { durationMs: Date.now() - startedAt });
}

const applicationQuit = createApplicationQuitCoordinator({
  app, ipcMain,
  getWindow: () => mainWindow,
  canConfirm: () => isCurrentRendererGenerationReady(),
  confirmUnavailable: async win => {
    const result = await dialog.showMessageBox(win, {
      type: 'warning', title: '无法确认保存状态',
      message: '编辑器尚未就绪或已停止响应，无法检查未保存的更改。',
      detail: '仍然退出可能丢失未保存的编辑。取消后可以等待界面恢复再重试。',
      buttons: ['取消', '仍然退出'], defaultId: 0, cancelId: 0, noLink: true,
    });

    return result.response === 1;
  },
  cleanup: cleanupRegisteredChildProcesses,
  onError: error => console.warn('[PROC_TRACE][APP_CLEANUP_ERROR]', error?.message || String(error)),
});

app.on("will-quit", () => {
  console.info('[PROC_TRACE][APP_WILL_QUIT]', {
    cmd: getActiveCmdProcesses(),
    npm: getActiveNpmProcesses(),
    terminals: getActiveTerminals(),
    ailyServicesStreams: getActiveAilyServicesStreams()
  });

  releaseAllAuthCredentialsLocks();
  projectLock.releaseAll();
  provisionalProjectViews.clear();

  heldProjectLockNormalized = null;

  // The profile's native lease is released by process teardown. Its PID
  // publication is retained until then; the next allocator reclaims it safely.
});

// 在 macOS 上，当应用被激活时（如点击 Dock 图标），重新创建窗口
app.on("activate", async () => {
  if (macosInstallGuideWindow) {
    if (!macosInstallGuideWindow.isDestroyed()) macosInstallGuideWindow.focus();

    return;
  }

  if (mainWindow === null) {
    // 先加载环境变量
    try {
      loadEnv();
    } catch (error) {
      console.error("loadEnv error: ", error);
    }

    // 创建主窗口
    try {
      await ensurePackagedRendererServerStarted();
      createWindow();
    } catch (error) {
      console.error("Failed to restart packaged renderer server:", error);

      dialog.showErrorBox(
        `Unable to start ${app.getName()}`,
        `The application interface could not be loaded: ${error.message}`,
      );
    }
  }
});

// 用于嵌入的iframe打开外部链接
app.on('web-contents-created', (event, contents) => {
  // 处理iframe中的链接点击
  contents.setWindowOpenHandler(({ url, frameName }) => {
    if (frameName === 'aily-header-menu' && url === 'about:blank' && isCurrentMainRenderer(contents)) {
      const owner = mainWindow;

      return {
        action: 'allow',
        createWindow(options) {
          // The popup shares its opener's DOM access but paints above the simulator.
          const layer = new WebContentsView(options);
          const popup = layer.webContents;
          const resize = () => {
            const { width, height } = owner.getContentBounds();

            layer.setBounds({ x: 0, y: 0, width, height });
          };

          const detach = () => {
            owner.removeListener('resize', resize);
            contents.ipc.removeListener('dismiss-header-menu', dismiss);
            contents.removeListener('did-start-navigation', onNavigation);

            if (!owner.isDestroyed()) owner.contentView.removeChildView(layer);
          };

          const dismiss = () => {
            popup.removeListener('destroyed', detach);
            detach();
            popup.close({ waitForBeforeUnload: false });
          };

          const onNavigation = (_event, _url, inPlace, mainFrame) => {
            if (mainFrame && !inPlace) dismiss();
          };

          layer.setBackgroundColor('#00000000');
          owner.contentView.addChildView(layer);
          resize();
          owner.on('resize', resize);
          contents.ipc.on('dismiss-header-menu', dismiss);
          contents.on('did-start-navigation', onNavigation);

          popup.setZoomFactor(contents.getZoomFactor());
          popup.on('will-navigate', event => event.preventDefault());
          popup.setWindowOpenHandler(() => ({ action: 'deny' }));
          popup.once('destroyed', detach);
          popup.focus();

          return popup;
        },
      };
    }

    shell.openExternal(url);

    return { action: 'deny' }; // 阻止在Electron中打开
  });
});

// macOS下处理文件打开
app.on('open-file', (event, filePath) => {
  event.preventDefault();

  const projectDir = require('./project-open-path').projectDirectoryForFile(filePath);

  if (projectDir) {
    console.log('macOS open-file:', filePath);
    console.log('Project directory:', projectDir);
    startupProjectOpen.invalidate();

    pendingFileToOpen = projectDir;

    if (mainWindow && mainWindow.webContents) void updateMainWindowWithPendingData();
  }
});

// macOS下处理协议链接
app.on('open-url', (event, url) => {
  event.preventDefault();
  console.log('macOS open-url:', protocolLogValue(url));
  handleProtocol(url);
});

// 文件选择
ipcMain.handle("select-file", async (event, data) => {
  const senderWindow = BrowserWindow.fromWebContents(event.sender);

  const result = await dialog.showOpenDialog(senderWindow, {
    title: data.title || '选择文件',
    defaultPath: data.path,
    properties: ["openFile"],
  });

  if (result.canceled) {
    return "";
  }

  return result.filePaths[0];
});

// 项目管理相关
// 打开项目用
ipcMain.handle("select-folder", async (event, data) => {
  const senderWindow = BrowserWindow.fromWebContents(event.sender);

  const result = await dialog.showOpenDialog(senderWindow, {
    defaultPath: data.path,
    properties: ["openDirectory"],
  });

  if (result.canceled) {
    return data.path;
  }

  return result.filePaths[0];
});

// 跨版本项目占用：尝试获取 / 释放锁、前置其他进程窗口
ipcMain.handle('project-commands-stop-status', (event, data) => {
  if (!isCurrentMainRenderer(event.sender) || event.senderFrame !== mainWindow.webContents.mainFrame) return { ok: false };

  let scope;

  try { scope = readProjectTaskScope(data); } catch { return { ok: false }; }

  if (!scope) return { ok: false };

  const owner = event.sender, { projectPath, projectSessionId } = scope;

  if (!isProjectTaskScopeCancelled(owner, scope)) return { ok: true, ...scope, state: 'unknown' };

  const active = hasOwnerProjectCmdProcesses(owner, projectPath, projectSessionId)
    || hasOwnerProjectNpmProcesses(owner, projectPath, projectSessionId);

  return { ok: true, ...scope, state: active ? 'stopping' : 'stopped' };
});

ipcMain.handle('project-commands-stop', async (event, data) => {
  if (!isCurrentMainRenderer(event.sender) || event.senderFrame !== mainWindow.webContents.mainFrame
      || typeof data?.projectPath !== 'string' || !path.isAbsolute(data.projectPath)) {
    return { ok: false, error: 'Invalid project close owner.' };
  }

  let scope;

  try { scope = cancelProjectTaskScope(event.sender, data); }
  catch { return { ok: false, error: 'Invalid project task scope.' }; }

  const stopped = await Promise.all([
    killOwnerProjectCmdProcesses(event.sender, scope.projectPath, scope.projectSessionId),
    killOwnerProjectNpmProcesses(event.sender, scope.projectPath, scope.projectSessionId),
  ]);

  return { ok: stopped.every(Boolean) };
});

ipcMain.handle('project-manual-upload-receipt', (event, input) => {
  const owner = getCurrentRendererOwner(event.sender);

  if (!owner || event.senderFrame !== mainWindow.webContents.mainFrame
    || typeof input?.project !== 'string' || !path.isAbsolute(input.project)) return null;

  const project = path.resolve(input.project);

  projectUploadReceipts ??= createProjectUploadReceipts(process.env.AILY_APPDATA_PATH);

  if (input.action === 'begin'
    && projectLock.normalizeProjectPathLoose(project) === projectLock.normalizeProjectPathLoose(getOpenedProjectPathFromWindow()))

    return projectUploadReceipts.beginManual(project, input.device, owner.generation);

  if (input.action === 'finish')
    projectUploadReceipts.finishManual(project, input.request, input.result, owner.generation);

  return null;
});

ipcMain.handle("project-lock-try", (event, data) => {
  const { projectPath, provisional, auxiliary, recoveryToken } = data || {};
  if (!isCurrentMainRenderer(event.sender) || event.senderFrame !== mainWindow.webContents.mainFrame
    || typeof projectPath !== 'string' || !path.isAbsolute(projectPath))
    return { ok: false, code: 'PROJECT_VIEW_CHANGED', error: 'The current project view did not request this lock.' };

  if (projectViewNavigation.isClaimed(projectPath)) {
    if (projectViewNavigation.currentProject() !== projectLock.normalizeProjectPathLoose(projectPath))
      return { ok: false, code: 'PROJECT_VIEW_BUSY', error: 'Another navigation owns this view reservation.' };
  }

  if (repairBootstrap) {
    const rejection = checkRepairProjectOpen(repairBootstrap.record, projectPath);

    if (rejection) return rejection;
  }
  const r = projectLock.tryAcquireLock(projectPath, { strict: !!repairBootstrap, recoveryToken, recoveryScope: rendererGeneration });
  if (r.ok && provisional === true && !r.alreadyHeld) {
    provisionalProjectViews.set(r.normalizedPath, { viewToken: r.viewToken, generation: rendererGeneration });
  } else if (r.ok && provisional !== true) {
    provisionalProjectViews.delete(r.normalizedPath);

    if (auxiliary !== true) {
      heldProjectLockNormalized = r.normalizedPath;

      projectViewNavigation.selectLegacy(r.normalizedPath, rendererGeneration);
    }
  }

  return r;
});

ipcMain.handle("project-lock-release", (event, data) => {
  if (!isCurrentMainRenderer(event.sender) || event.senderFrame !== mainWindow.webContents.mainFrame)
    return { ok: false, code: 'PROJECT_VIEW_CHANGED', error: 'The current project view did not request this release.' };

  const { projectPath, viewToken } = data || {};
  const target = projectPath || heldProjectLockNormalized;

  if (!target) {
    return { ok: true };
  }

  if (projectViewNavigation.isClaimed(target)) {
    return { ok: false, code: 'PROJECT_VIEW_CHANGED', error: 'The project view requires its original reservation.' };
  }

  const beforeHeld = heldProjectLockNormalized;
  const normalized = projectLock.normalizeProjectPathLoose(target);
  const pending = provisionalProjectViews.get(normalized);
  const r = projectLock.releaseLock(target, viewToken ? { viewToken } : pending);

  if (!projectLock.isHeld(normalized)) {
    if (pending) provisionalProjectViews.delete(normalized);

    if (beforeHeld === normalized) {
      heldProjectLockNormalized = null;

      projectViewNavigation.selectLegacy(null);
    }
  }

  return r;
});

ipcMain.handle('project-view-navigation', (event, request) => {
  const invalid = { ok: false, code: 'PROJECT_VIEW_CHANGED', error: 'The original renderer no longer owns this view.' };

  if (!getCurrentRendererOwner(event.sender) || event.senderFrame !== mainWindow.webContents.mainFrame
    || request?.rendererGeneration !== rendererGeneration
    || typeof request?.requestId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(request.requestId)
    || typeof request.sourceProject !== 'string' || !path.isAbsolute(request.sourceProject)
    || typeof request.projectPath !== 'string' || !path.isAbsolute(request.projectPath)) return invalid;

  switch (request.action) {
    case 'reserve': {
      if (repairBootstrap) {
        const rejection = checkRepairProjectOpen(repairBootstrap.record, request.projectPath);

        if (rejection) return rejection;
      }

      if (projectViewNavigation.currentProject() !== heldProjectLockNormalized)
        projectViewNavigation.selectLegacy(heldProjectLockNormalized, rendererGeneration);
      return projectViewNavigation.reserve(request, { strict: !!repairBootstrap,
        recoveryToken: request.recoveryToken, recoveryScope: rendererGeneration });
    }

    case 'promote': {
      const result = projectViewNavigation.promote(request);

      if (result.ok) heldProjectLockNormalized = result.normalizedPath;

      return result;
    }

    case 'observe':
      return projectViewNavigation.observe(request);

    case 'release': {
      const before = projectViewNavigation.currentProject();
      const result = projectViewNavigation.release(request, request.pendingOnly === true);

      if (before === heldProjectLockNormalized && !projectViewNavigation.currentProject()) heldProjectLockNormalized = null;

      return result;
    }

    default: return invalid;
  }
});

// Navigation records identify the accepted project only. They never select a
// program version, recover a transaction or open a copy. Reloads retain them.
function ownsProjectNavigation(projectPath) {
  return typeof projectPath === 'string' && path.isAbsolute(projectPath) && !!heldProjectLockNormalized
    && projectLock.normalizeProjectPathLoose(projectPath) === projectLock.normalizeProjectPathLoose(heldProjectLockNormalized)
    && projectLock.isHeld(projectPath);
}

ipcMain.on('project-navigation-startup-cancel', (event) => {
  if (mainWindow && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame)
    startupProjectOpen.invalidate();
});

ipcMain.handle('project-navigation-startup-check', (event, projectPath, ticket) => (
  !!mainWindow && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame
  && startupProjectOpen.isCurrent(ticket, projectPath, rendererGeneration)
));

ipcMain.handle('project-navigation-active', (event, projectPath, startupTicket) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !ownsProjectNavigation(projectPath))
    return { ok: false, reason: 'project-not-owned' };
  const selectedAttachment = projectLock.captureHeldView(projectPath)?.attachment;
  let restore;

  if (startupTicket !== undefined) {
    if (event.senderFrame !== mainWindow.webContents.mainFrame
      || !(restore = startupProjectOpen.consume(startupTicket, projectPath, rendererGeneration)))

      return { ok: false, reason: 'startup-superseded' };
  } else startupProjectOpen.invalidate();
  const result = projectCrashResumeController()?.record(projectPath, { selectedAttachment, restore, explicit: startupTicket === undefined });
  return result ?? { ok: false, reason: 'navigation-storage-unavailable' };
});

ipcMain.handle('project-navigation-created-active', (event, { projectPath, request, recoverySessionId, attachment } = {}) => {
  if (!getCurrentRendererOwner(event.sender) || event.senderFrame !== mainWindow.webContents.mainFrame
    || !ownsProjectNavigation(projectPath)) return { ok: false, reason: 'project-not-owned' };

  const claim = dispatchedProjectCreates.get(request?.requestId), original = claim?.createRequest;

  const supplied = claim && readProjectCreateRecovery({ createRequest: request, recoverySessionId,
    originalInstanceId: claim.originalInstanceId });

  if (!supplied || recoverySessionId !== claim.recoverySessionId || original.rendererGeneration !== rendererGeneration
    || original.deadlineAt !== supplied.createRequest.deadlineAt
    || original.rendererGeneration !== supplied.createRequest.rendererGeneration
    || original.deadlineAt + PROJECT_CREATE_RECOVERY_RETENTION_MS < Date.now()) return { ok: false, reason: 'original-create-not-authorized' };

  const navigation = projectCrashResumeController();
  const save = () => navigation?.record(projectPath, { creation: claim, createdAttachment: attachment });
  let result = save();

  if (['EIO', 'EPERM', 'EBUSY', 'PROJECT_CRASH_RESUME_BUSY'].includes(result?.code)) result = save();

  if (result?.ok) {
    dispatchedProjectCreates.delete(request.requestId);
    startupProjectOpen.invalidate();
  }

  return result ?? { ok: false, reason: 'navigation-storage-unavailable' };
});

ipcMain.handle('project-navigation-record-original', (event, { requestId, activation } = {}) => {
  if (!getCurrentRendererOwner(event.sender) || event.senderFrame !== mainWindow.webContents.mainFrame
    || (activation?.state === 'open' && !ownsProjectNavigation(activation.project)))

    return { ok: false, reason: 'project-not-owned' };

  const claim = dispatchedProjectNavigations.get(requestId);

  if (!claim || claim.reference.navigationRequest.rendererGeneration !== rendererGeneration)
    return { ok: false, reason: 'original-navigation-not-authorized' };

  const navigation = projectCrashResumeController();
  const recorded = navigation?.recordNavigation(claim.reference, activation, claim.sourceAttachment);

  if (recorded?.ok && activation?.state === 'closed') {
    const hint = navigation.closedSessionHint();

    if (hint) event.sender.send('project-navigation-closed', hint);
  }

  return recorded ?? { ok: false, reason: 'navigation-storage-unavailable' };
});

ipcMain.handle('project-navigation-closed-session', event => (mainWindow && !mainWindow.isDestroyed()
  && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame
  && !getOpenedProjectPathFromWindow() ? projectCrashResumeController()?.closedSessionHint() ?? null : null));

ipcMain.handle('project-navigation-can-reopen', (event, { proof, project } = {}) => (
  !!getCurrentRendererOwner(event.sender) && event.senderFrame === mainWindow.webContents.mainFrame && !getOpenedProjectPathFromWindow()
  && projectCrashResumeController()?.canReopenFrom(proof, project) === true
));

ipcMain.handle('project-navigation-clear', (event, projectPath, options) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || typeof projectPath !== 'string' || !path.isAbsolute(projectPath))
    return { ok: false, reason: 'project-not-owned' };

  if ((options?.retainInterruptedSource || options?.expectedViewId) && event.senderFrame !== mainWindow.webContents.mainFrame)
    return { ok: false, reason: 'project-not-owned' };

  if (options?.expectedViewId && projectCrashResume?.viewIdentity(projectPath) !== options.expectedViewId)
    return { ok: true, cleared: false, reason: 'different-view' };

  return projectCrashResume?.clear(projectPath, { retainInterruptedSource: options?.retainInterruptedSource === true })
    ?? { ok: true, cleared: false };
});

ipcMain.handle("project-lock-focus", (event, data) => {
  if (!isCurrentMainRenderer(event.sender) || event.senderFrame !== mainWindow.webContents.mainFrame
    || typeof data?.projectPath !== 'string' || !path.isAbsolute(data.projectPath) || typeof data.viewToken !== 'string')
    return { ok: false, reason: 'unknown' };

  return projectLock.focusProjectOwner(data.projectPath, data.viewToken);
});

// 另存为用
ipcMain.handle("select-folder-saveAs", async (event, data) => {
  const senderWindow = BrowserWindow.fromWebContents(event.sender);
  // 构建默认路径，确保包含建议的文件名
  let defaultPath;

  if (data.path) {
    defaultPath = data.path;

    // 如果同时提供了建议名称，则附加到路径上
    if (data.suggestedName) {
      defaultPath = path.join(defaultPath, data.suggestedName);
    }
  } else if (data.suggestedName) {
    defaultPath = path.join(app.getPath('documents'), data.suggestedName);
  } else {
    defaultPath = app.getPath('documents');
  }

  const result = await dialog.showSaveDialog(senderWindow, {
    defaultPath: defaultPath,
    properties: ['createDirectory', 'showOverwriteConfirmation'],
    buttonLabel: '保存',
    title: data.title || '项目另存为',
    filters: data.filters || undefined
  });

  if (result.canceled) {
    return data.returnEmptyOnCancel ? '' : data.path || '';
  }

  // 直接返回用户选择的完整路径，保留文件名部分
  return result.filePath;
});

// 通用对话框处理器（用于chat添加文件或文件夹）
ipcMain.handle("dialog-select-files", async (event, options) => {
  const senderWindow = BrowserWindow.fromWebContents(event.sender);

  try {
    const normalizedOptions = {
      ...(options || {}),
      properties: Array.isArray(options?.properties) && options.properties.length > 0
        ? options.properties
        : ["openFile"],
    };

    const result = await dialog.showOpenDialog(senderWindow, normalizedOptions);

    return result;
  } catch (error) {
    throw error;
  }
});

// 环境变量
ipcMain.handle("env-set", (event, data) => {
  process.env[data.key] = data.value;
})

ipcMain.handle("env-get", (event, key) => {
  return process.env[key];
})

let configSaveQueue = Promise.resolve();

process.env.AILY_CONFIG_MERGED_SAVE = '1';

ipcMain.handle("config-save-merged", (_event, payload = {}) => {
  const operation = configSaveQueue.then(async () => {
    if (!process.env.AILY_APPDATA_PATH) {
      throw new Error('AILY_APPDATA_PATH is not initialized');
    }

    const configPath = path.join(process.env.AILY_APPDATA_PATH, 'config.json');
    const merged = saveProductConfig(configPath, getBuildProduct(), payload.base || {}, payload.next || {});
    userConf = merged;

    // 控制器同步切换后端、拒绝迟到请求，再等待旧任务及烧录释放；不在保存配置时安装工具。
    await cloudBuildController?.setBackend(merged.compile?.backend);

    if (typeof merged.project_path === 'string' && merged.project_path.trim()) {
      process.env.AILY_PROJECT_PATH = merged.project_path.trim();
    }

    return { success: true };
  });

  configSaveQueue = operation.catch(() => undefined);

  return operation;
});

// 移动文件到回收站
ipcMain.handle("move-to-trash", async (event, filePath) => {
  try {
    const result = await shell.trashItem(filePath);

    return { success: true, result };
  } catch (error) {
    console.error('Failed to move item to trash:', error);

    return { success: false, error: error.message };
  }
})

function spawnNewAppInstance(data) {
  const { route, queryParams } = data || {};
  const args = ["--new-instance"];

  if (route) {
    args.push(`--route=${route}`);
  }

  if (queryParams) {
    args.push(`--query=${encodeURIComponent(JSON.stringify(queryParams))}`);
  }

  const { spawn } = require("child_process");
  const execPath = process.execPath;
  const appPath = app.getAppPath();
  const spawnArgs = [appPath, ...args];

  console.log("启动新实例:", execPath, spawnArgs);

  const child = spawn(execPath, spawnArgs, {
    detached: true,
    stdio: "ignore",
  });

  child.unref();

  return { success: true, pid: child.pid };
}

function setupDarwinDockMenu() {
  if (!isDarwin || !app.dock) {
    return;
  }

  const label = getMenuStringForMain("NEW_INSTANCE", "New Instance");

  app.dock.setMenu(
    Menu.buildFromTemplate([
      {
        label,
        click: () => {
          spawnNewAppInstance({});
        },
      },
    ])
  );
}

/** Windows 任务栏图标右键「跳转列表」中的用户任务，与 macOS Dock 菜单「新实例」对应 */
function setupWindowsJumpListTasks() {
  if (!isWin32) {
    return;
  }

  try {
    const title = getMenuStringForMain("NEW_INSTANCE", "New Instance");
    const appPath = app.getAppPath();

    const arg0 =
      /[\s"]/.test(appPath) ? `"${appPath.replace(/"/g, '\\"')}"` : appPath;

    app.setUserTasks([
      {
        program: process.execPath,
        arguments: `${arg0} --new-instance`,
        title,
        description: title,
        iconPath: process.execPath,
        iconIndex: 0,
      },
    ]);
  } catch (e) {
    console.warn("setupWindowsJumpListTasks:", e);
  }
}

// 打开新实例
ipcMain.handle("open-new-instance", async (event, data) => {
  try {
    const result = spawnNewAppInstance(data);

    return {
      success: true,
      pid: result.pid,
      message: "新实例已启动",
    };
  } catch (error) {
    console.error("启动新实例失败:", error);

    return {
      success: false,
      error: error.message,
    };
  }
})

// settingChanged
ipcMain.on("setting-changed", (event, data) => {
  if (data?.action === getBuildProduct() + '-preference-changed' && data.data?.key === 'betaUpdates'
    && data.data.value === false) revokeBetaAccess?.();

  BrowserWindow.getAllWindows().forEach((win) => {
    try {
      if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        win.webContents.send("setting-changed", data);
      }
    } catch (error) {
      console.error("setting-changed broadcast failed:", error.message);
    }
  });
});

ipcMain.on("host-project-context-changed", (event, data = {}) => {
  const senderWindow = BrowserWindow.fromWebContents(event.sender);

  if (!mainWindow || senderWindow !== mainWindow) {
    return;
  }

  const rawWorkspace = typeof data.workspace === "string" ? data.workspace : "";
  const coderWorkspace = normalizeCoderWorkspaceContext(data.coderWorkspace);

  projectContextState = {
    workspace: rawWorkspace.trim() ? rawWorkspace : null,
    coderWorkspace,
    serialPort: data.serialPort && typeof data.serialPort.path === 'string'
      && /^(?:COM\d+|\/dev\/[^\s]+)$/i.test(data.serialPort.path)
      ? { path: data.serialPort.path, revision: Number(data.serialPort.revision) || 0 } : null,
    version: projectContextState.version + 1,
  };

  BrowserWindow.getAllWindows().forEach((win) => {
    try {
      if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        win.webContents.send("host-project-context-changed", projectContextState);
      }
    } catch (error) {
      console.error("host-project-context-changed broadcast failed:", error.message);
    }
  });
});

ipcMain.handle("host-project-context-get", () => ({ ...projectContextState }));

function normalizeCoderWorkspaceContext(value) {
  if (!value || typeof value !== "object") return null;

  const id = typeof value.id === "string" ? value.id.trim() : "";
  const root = typeof value.root === "string" ? value.root.trim() : "";
  const activeProject = typeof value.activeProject === "string" ? value.activeProject.trim() : "";

  const projects = Array.isArray(value.projects)
    ? value.projects.flatMap((project) => {
        const path = typeof project?.path === "string" ? project.path.trim() : "";

        if (!path) return [];

        const name = typeof project?.name === "string" && project.name.trim()
          ? project.name.trim()
          : path.replace(/\\/g, "/").split("/").filter(Boolean).pop() || path;

        return [{ path, name }];
      })
    : [];

  if (!id || !root || !activeProject || projects.length < 2) return null;

  return {
    id,
    root,
    activeProject,
    name: typeof value.name === "string" && value.name.trim() ? value.name.trim() : "Coder Workspace",
    projects,
  };
}

ipcMain.on("host-auth-state-changed", (event, data = {}) => {
  const senderWindow = BrowserWindow.fromWebContents(event.sender);

  if (!mainWindow || senderWindow !== mainWindow || typeof data.authenticated !== "boolean") {
    return;
  }

  if (hostAuthState.authenticated && (!data.authenticated || hostAuthState.user?.id !== data.user?.id
    || hostAuthState.user?.email !== data.user?.email)) revokeBetaAccess?.();

  const previousUserId = hostAuthState.authenticated ? hostAuthState.user?.id : undefined;

  hostAuthState = {
    authenticated: data.authenticated,
    ...(data.authenticated && data.user ? { user: data.user } : {}),
    ...(data.authenticated && data.quotaSnapshot ? { quotaSnapshot: data.quotaSnapshot } : {}),
    version: hostAuthState.version + 1,
  };

  if (previousUserId && previousUserId !== hostAuthState.user?.id) void cloudBuildController?.invalidateAuthentication();

  BrowserWindow.getAllWindows().forEach((win) => {
    try {
      if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        win.webContents.send("host-auth-state-changed", hostAuthState);
      }
    } catch (error) {
      console.error("host-auth-state-changed broadcast failed:", error.message);
    }
  });
});

ipcMain.handle("host-auth-state-get", () => ({ ...hostAuthState }));

ipcMain.handle('hub-desktop-begin', (event, request, hubOrigin) => beginHubDesktopRequest(event, request, hubOrigin));
ipcMain.handle('hub-desktop-relay', (event, request, state, code) => relayHubDesktopCode(event, request, state, code));
ipcMain.handle('hub-desktop-cancel', (event, request) => {
  const entry = hubDesktopRequests.get(request);
  if (entry?.sender === event.sender) entry.close();
});
app.on('will-quit', () => {
  for (const entry of hubDesktopRequests.values()) entry.close();
});

// OAuth状态管理的IPC处理器
ipcMain.handle("oauth-register-state", async (event, state) => {
  if (usesMacDevelopmentProtocol) {
    const { registerMacDevelopmentProtocol } = require('./macos-development-protocol');

    await registerMacDevelopmentProtocol({
      cacheRoot: path.join(app.getPath('home'), 'Library', 'Caches', 'aily-development-protocol'),
      executable: process.execPath,
      appEntry: path.resolve(process.argv[1]),
      product: getBuildProduct(),
      serve,
    });
  }

  return registerOAuthInstance(state);
});

ipcMain.handle("oauth-find-instance", (event, state) => {
  return findOAuthInstance(state);
});

// 清理无主实例目录和基础 userData 中的 Chromium 缓存
function cleanupOldInstances() {
  try {
    const originalUserDataPath = app.getPath('userData').replace(/[/\\]instances[/\\][^/\\]+$/, '');
    const instancesDir = path.join(originalUserDataPath, 'instances');

    // 清理基础 userData 路径下的 GPUCache 和 Code Cache（协议启动时可能累积）
    clearSlowCaches(originalUserDataPath);

    if (!fs.existsSync(instancesDir)) {
      return;
    }

    const currentUserData = app.getPath('userData');

    fs.readdirSync(instancesDir).forEach(entry => {
      const instancePath = path.join(instancesDir, entry);

      // Allocation anchors are permanent files, never old instance directories.
      if (!fs.lstatSync(instancePath).isDirectory()) return;

      // 跳过当前正在使用的实例目录
      if (instancePath === currentUserData) return;

      // 检查是否是 instance-N 格式（新格式）
      const isPooledDir = /^instance-\d+$/.test(entry);

      if (isPooledDir) {
        // 新格式：通过锁文件判断是否空闲
        const lockFilePath = path.join(instancePath, 'instance.lock');

        if (fs.existsSync(lockFilePath)) {
          try {
            const lockData = JSON.parse(fs.readFileSync(lockFilePath, 'utf8'));

            if (lockData.pid && isProcessRunning(lockData.pid)) {
              return; // 进程仍在运行，跳过
            }
          } catch {
            // 锁文件损坏，继续清理
          }
        }

        // 空闲的池化目录：不删除整个目录，只清理慢缓存
        clearSlowCaches(instancePath);
      } else {
        // 旧格式（时间戳-随机ID）：清理超过 24 小时的旧目录
        try {
          const stats = fs.statSync(instancePath);
          const maxAge = 24 * 60 * 60 * 1000;

          if (Date.now() - stats.mtime.getTime() > maxAge) {
            fs.rmSync(instancePath, { recursive: true, force: true });
            console.log('已清理旧格式实例目录:', instancePath);
          }
        } catch (e) {
          console.warn('清理旧实例目录失败:', entry, e.message);
        }
      }
    });
  } catch (error) {
    console.error('清理实例目录时出错:', error);
  }
}

cleanupOldInstances();

// ============================================
// Ripgrep 搜索功能
// ============================================
const ripgrep = require('./ripgrep');
const activeRipgrepSearches = new Map();

function createRipgrepSearchController(requestId) {
  const normalizedRequestId = typeof requestId === 'string' ? requestId.trim() : '';
  const controller = new AbortController();

  if (normalizedRequestId) {
    activeRipgrepSearches.get(normalizedRequestId)?.abort();
    activeRipgrepSearches.set(normalizedRequestId, controller);
  }

  return {
    controller,
    dispose() {
      if (normalizedRequestId && activeRipgrepSearches.get(normalizedRequestId) === controller) {
        activeRipgrepSearches.delete(normalizedRequestId);
      }
    }
  };
}

ipcMain.on('ripgrep-cancel-search', (_event, requestId) => {
  const normalizedRequestId = typeof requestId === 'string' ? requestId.trim() : '';

  if (!normalizedRequestId) return;

  activeRipgrepSearches.get(normalizedRequestId)?.abort();
});

// 检查 ripgrep 是否可用
ipcMain.handle("ripgrep-check-available", async (event) => {
  try {
    const available = await ripgrep.isRipgrepAvailable();

    return available;
  } catch (error) {
    console.error('检查 ripgrep 可用性失败:', error);

    return false;
  }
});

// 使用 ripgrep 搜索文件内容
ipcMain.handle("ripgrep-search-files", async (event, params) => {
  try {
    const result = await ripgrep.searchFiles(params);

    return result;
  } catch (error) {
    console.error('Ripgrep 搜索失败:', error);

    return {
      success: false,
      numFiles: 0,
      filenames: [],
      error: error.message
    };
  }
});

// 列出所有内容文件
ipcMain.handle("ripgrep-list-files", async (event, searchPath, limit = 1000) => {
  try {
    const result = await ripgrep.listAllContentFiles(searchPath, limit);

    return result;
  } catch (error) {
    console.error('列出文件失败:', error);

    return {
      success: false,
      files: []
    };
  }
});

// 搜索文件内容并返回匹配的行
ipcMain.handle("ripgrep-search-content", async (event, params) => {
  try {
    const result = await ripgrep.searchContent(params);

    return result;
  } catch (error) {
    console.error('搜索内容失败:', error);

    return {
      success: false,
      matches: [],
      error: error.message
    };
  }
});

// v2 file search: path glob only, backed by `rg --files`.
ipcMain.handle('ripgrep-list-files-v2', async (_event, params = {}) => {
  const search = createRipgrepSearchController(params.requestId);

  try {
    return await ripgrep.listFiles(params, { signal: search.controller.signal });
  } catch (error) {
    return {
      success: false,
      files: [],
      numFiles: 0,
      error: error?.message || String(error)
    };
  } finally {
    search.dispose();
  }
});

// v2 content search: structured, globally bounded `rg --json` results.
ipcMain.handle('ripgrep-search-text-v2', async (_event, params = {}) => {
  const search = createRipgrepSearchController(params.requestId);

  try {
    return await ripgrep.searchText(params, { signal: search.controller.signal });
  } catch (error) {
    return {
      success: false,
      matches: [],
      numMatches: 0,
      error: error?.message || String(error)
    };
  } finally {
    search.dispose();
  }
});

// ============================================
// 异步文件系统 IPC（在主进程执行，不阻塞渲染进程 UI）
// ============================================
const fsPromises = require('fs').promises;
const fsSync = require('fs');

ipcMain.handle("fs-readFile", async (_event, filePath, encoding) => {
  return await fsPromises.readFile(filePath, encoding || 'utf8');
});

ipcMain.handle("fs-writeFile", async (_event, filePath, data, encoding) => {
  await fsPromises.writeFile(filePath, data, encoding || 'utf8');
});

ipcMain.handle("fs-exists", async (_event, filePath) => {
  try {
    await fsPromises.access(filePath);

    return true;
  } catch {
    return false;
  }
});

ipcMain.handle("fs-stat", async (_event, filePath) => {
  const s = await fsPromises.stat(filePath);

  return {
    size: s.size,
    mtime: s.mtime.toISOString(),
    birthtime: s.birthtime.toISOString(),
    _isDirectory: s.isDirectory(),
    _isFile: s.isFile(),
  };
});

ipcMain.handle("fs-lstat", async (_event, filePath) => {
  const s = await fsPromises.lstat(filePath);

  return {
    size: s.size,
    mtime: s.mtime.toISOString(),
    birthtime: s.birthtime.toISOString(),
    _isDirectory: s.isDirectory(),
    _isFile: s.isFile(),
    _isSymbolicLink: s.isSymbolicLink(),
  };
});

ipcMain.handle("fs-readdir", async (_event, dirPath) => {
  return await fsPromises.readdir(dirPath);
});

ipcMain.handle("fs-readDir", async (_event, dirPath) => {
  const entries = await fsPromises.readdir(dirPath, { withFileTypes: true });

  return entries.map(e => ({
    name: e.name,
    _isDirectory: e.isDirectory(),
    _isFile: e.isFile(),
  }));
});

ipcMain.handle("fs-mkdir", async (_event, dirPath, options) => {
  await fsPromises.mkdir(dirPath, options || { recursive: true });
});

ipcMain.handle("fs-unlink", async (_event, filePath) => {
  await fsPromises.unlink(filePath);
});

// ============================================
// Glob IPC（在主进程执行，避免 preload 中 require 解析问题）
// ============================================
ipcMain.handle("glob-search", async (_event, pattern, options) => {
  const glob = require("glob");

  // glob v7: glob.sync exists; glob v10: globSync
  if (typeof glob.sync === 'function') {
    return glob.sync(pattern, options || {});
  } else if (typeof glob.globSync === 'function') {
    return glob.globSync(pattern, options || {});
  }

  throw new Error('glob module API not recognized');
});

ipcMain.handle("glob-search-async", async (_event, pattern, options) => {
  const glob = require("glob");

  // glob v7: default export is callable; glob v10: named export
  if (typeof glob === 'function') {
    return new Promise((resolve, reject) => {
      glob(pattern, options || {}, (err, files) => err ? reject(err) : resolve(files));
    });
  } else if (typeof glob.glob === 'function') {
    return await glob.glob(pattern, options || {});
  }

  throw new Error('glob module API not recognized');
});
