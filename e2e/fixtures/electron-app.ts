import {seedPlatform} from './platform-seed';
import { test as base, _electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
export type { ElectronApplication, Page } from '@playwright/test';

/**
 * Electron 启动夹具（fixture）。
 *
 * 关键点：
 *  - 以项目根目录为 cwd，args 传 '.' —— Electron 把项目根作为 app 路径，
 *    主进程 electron/main.js 走「非 --serve」分支，loadFile('renderer/index.html')
 *    加载 global-setup 暂存好的生产渲染层。
 *  - 传入临时 --user-data-dir：main.js 的 setupPooledUserDataPath() 会在该目录下
 *    创建 instances/instance-N 隔离实例，从而不污染真实用户数据、也不触碰真实实例锁。
 *  - main.js 会预缓冲若干隐藏子窗口（通用池为 about:blank，另有设置专用预热窗）。因此必须用
 *    getMainWindow() 按 <app-main-window> 是否存在来识别真正的主窗口，
 *    而不能直接用 firstWindow()。
 */

const ROOT = path.resolve(__dirname, '..', '..');
let electronPreflightDone = false;
const onboardingDismissalPages = new WeakSet<Page>();

type AilyFixtures = {
  electronApp: ElectronApplication;
  mainWindow: Page;
};

type LaunchedAilyElectron = {
  app: ElectronApplication;
  userDataDir: string;
  close: () => Promise<void>;
};

export async function launchAilyElectron(options: {
  environment?: Readonly<Record<string, string>>;
  appDataPath?: string;
  logConsole?: boolean;
  config?: Readonly<Record<string, unknown>>;
  cloudAccessToken?: string;
  /** Serve a frozen build through the real production renderer server. */
  rendererDirectory?: string;
} = {}): Promise<LaunchedAilyElectron> {
  assertElectronCanLaunch();

  const userDataDir = await mkdtemp(path.join(os.tmpdir(), 'aily-e2e-'));
  const { ELECTRON_RUN_AS_NODE, ...env } = process.env;

  let app: ElectronApplication;
  try {
    const minimap = options.environment?.['AILY_E2E_MINIMAP'] || process.env['AILY_E2E_MINIMAP'];
    if (minimap === '1' || minimap === '0') {
      const config = JSON.parse(await readFile(path.join(ROOT, 'electron/config/config.json'), 'utf8'));
      config.blockly.minimap = minimap === '1';
      await writeFile(path.join(userDataDir, 'config.json'), JSON.stringify(config));
    }
    // Optional read-only toolchain seed for offline compile verification. Copy
    // only installed packages/binaries into this test's disposable appdata;
    // never copy accounts, auth, projects, .npmrc, locks or subapp activations.
    const toolchainSeed = options.environment?.['AILY_E2E_TOOLCHAIN_SEED']
      ?? process.env['AILY_E2E_TOOLCHAIN_SEED'];
    if (toolchainSeed) {
      const seedProject = options.environment?.['AILY_E2E_TOOLCHAIN_PROJECT'] || process.env['AILY_E2E_TOOLCHAIN_PROJECT'];
      if (seedProject) await seedPlatform(seedProject, userDataDir, toolchainSeed);
      const resources = seedProject ? ['npm-global/bin', 'npm-global/lib'] :
        ['package.json', 'package-lock.json', 'node_modules', 'tools', 'sdk', 'npm-global/bin', 'npm-global/lib'];
      for (const relative of resources) {
        const source = path.join(toolchainSeed, relative);
        if (!existsSync(source)) continue;
        const destination = path.join(userDataDir, relative);
        await mkdir(path.dirname(destination), {recursive: true});
        await cp(source, destination, { recursive: true, mode: constants.COPYFILE_FICLONE,
          verbatimSymlinks: relative === 'npm-global/bin' });
      }
    }
    // Seed before Electron starts: copying over an active subapp installation
    // races its startup/update publication and can invalidate both versions.
    const coderStoreSeed = options.environment?.['AILY_E2E_CODER_STORE_SEED'];
    const coderRoot = coderStoreSeed && process.env['AILY_E2E_CODER_ROOT'];
    if (coderRoot) {
      // Activate only the built runtime in the test profile. Copying the source
      // server would make index.js pick the development entry over runtime/.
      const store = require('../../electron/subapp-version-store');
      const packages = path.join(userDataDir, 'npm-global/app');
      const manifest = JSON.parse(await readFile(path.join(coderRoot, 'package.json'), 'utf8'));
      const entry = { id: 'aily-coder-editor', package: manifest.name, version: manifest.version };
      const candidate = store.createCandidate(packages, entry);
      for (const name of ['package.json', 'index.js', 'runtime', 'ui', 'i18n', 'agent', 'skill/aily-coder-library']) {
        await cp(path.join(coderRoot, name), path.join(candidate.source, name),
          { recursive: true, mode: constants.COPYFILE_FICLONE });
      }
      const prepared = await store.publishCandidate(packages, entry, candidate, { installMode: 'development' });
      store.activate(packages, entry, prepared, { mode: 'pinned' });
      console.log(`[e2e] Activated built Coder runtime ${entry.version} in the isolated profile.`);
    } else if (coderStoreSeed) {
      await cp(coderStoreSeed, path.join(userDataDir, 'npm-global/app/store/subapp-aily-coder-editor'),
        {recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE});
    }
    if (options.config) {
      await writeFile(path.join(userDataDir, 'config.json'), JSON.stringify(options.config), 'utf8');
    }
    if (options.cloudAccessToken) {
      await writeFile(path.join(userDataDir, '.aily'), JSON.stringify({ access_token: options.cloudAccessToken }), { mode: 0o600 });
    }
    let entry = '.', serve = Boolean(process.env['AILY_E2E_DEV_URL']);
    if (options.rendererDirectory) {
      entry = path.join(userDataDir, 'renderer-bootstrap.cjs'); serve = false;
      await writeFile(entry, `
const path = require('node:path');
const root = ${JSON.stringify(ROOT)}, directory = ${JSON.stringify(path.resolve(options.rendererDirectory))};
process.env.AILY_APP_VERSION = require(path.join(root, 'package.json')).version;
const renderer = require(path.join(root, 'electron/packaged-renderer-server'));
const create = renderer.createPackagedRendererServer;
renderer.createPackagedRendererServer = options => {
  const server = create(options);
  return { ...server, start: options => server.start({ ...options, rootDirectory: directory }) };
};
require(path.join(root, 'electron/main.js'));
`);
    }
    app = await _electron.launch({
      args: [entry, ...(serve ? ['--serve'] : []), `--user-data-dir=${userDataDir}`],
      cwd: ROOT,
      timeout: 60_000,
      env: {
        ...env,
        ...options.environment,
        // 标记测试环境，便于后续在应用内按需关闭自动更新 / 引导等。
        AILY_E2E: '1',
        AILY_APPDATA_PATH: options.appDataPath || userDataDir,
      },
    });
    // The normal dev URL already matches main-process window ownership checks.
    // Redirecting it to itself would loop and prevent any renderer from loading.
    if (!options.rendererDirectory && process.env['AILY_E2E_DEV_URL'] && !/^http:\/\/localhost:4200\/?$/.test(process.env['AILY_E2E_DEV_URL'])) {
      await app.context().route('http://localhost:4200/**', route => route.fulfill({
        status: 302, headers: { location: process.env['AILY_E2E_DEV_URL']! },
      }));
    }
  } catch (error) {
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  if (options.logConsole !== false) {
    app.on('console', (msg) => {
      console.log(`[electron:${msg.type()}] ${msg.text()}`);
    });
  }
  app.on('close', () => {});

  let closed = false;
  return {
    app,
    userDataDir,
    close: async () => {
      if (closed) {
        return;
      }
      closed = true;
      try {
        await closeAilyElectronApp(app);
      } finally {
        await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

export async function closeAilyElectronApp(app: ElectronApplication, timeoutMs = 10_000): Promise<void> {
  let processRef: ReturnType<ElectronApplication['process']>;
  try {
    processRef = app.process();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/_object|closed|Target page, context or browser has been closed/i.test(message)) {
      return;
    }
    throw error;
  }
  const started = Date.now();
  let didExit = processRef.exitCode !== null || processRef.signalCode !== null;
  processRef.once('exit', (code, signal) => {
    didExit = true;
    console.log('[e2e] Electron exit', { pid: processRef.pid, code, signal, durationMs: Date.now() - started });
  });

  await app
    .evaluate(({ app, ipcMain }) => {
      ipcMain.once('window-close-checking', () => console.info('[e2e] Window close check started'));
      ipcMain.once('window-close-confirmed', (_event, reply) => console.info('[e2e] Window close permitted:', reply?.allowed === true));
      // app.exit() 会绕过 before-quit / will-quit，导致编译、终端等子进程
      // 来不及执行主进程里注册的清理逻辑。
      app.quit();
    })
    .catch(() => {});

  await waitForElectronExit(processRef, timeoutMs);

  if (didExit || processRef.exitCode !== null || processRef.signalCode !== null) {
    return;
  }

  // Counts only. Never dump editor contents, command lines or application URLs.
  const diagnostic = Promise.all([
    app.evaluate(({ BrowserWindow, app }) => ({
      windows: BrowserWindow.getAllWindows().length,
      processes: app.getAppMetrics().map(({ pid, type }) => ({ pid, type })),
      handles: process.getActiveResourcesInfo?.().reduce((counts: Record<string, number>, type: string) => {
        counts[type] = (counts[type] || 0) + 1;
        return counts;
      }, {}),
    })).catch(() => null),
    ...app.windows().map(page => page.evaluate(() => ({
      unsaved: !!document.querySelector('app-unsave-dialog'),
      modals: document.querySelectorAll('.ant-modal-content').length,
      runningOrStopping: document.querySelectorAll('app-header app-act-btn .fa-stop').length,
    })).catch(() => null)),
  ]);
  const state = await Promise.race([diagnostic, new Promise(resolve => setTimeout(() => resolve(null), 1000))]);
  console.warn('[e2e] Electron still open', { pid: processRef.pid, durationMs: Date.now() - started, state });
  await Promise.race([app.close(), waitForElectronExit(processRef, timeoutMs)]).catch(() => {});

  if (didExit || processRef.exitCode !== null || processRef.signalCode !== null) {
    return;
  }

  console.warn(`[e2e] Electron ${processRef.pid ?? ''} 优雅关闭超时，强制清理本次测试进程树。`);
  forceKillElectronProcessTree(processRef);
  await waitForElectronExit(processRef, timeoutMs);

  if (didExit || processRef.exitCode !== null || processRef.signalCode !== null) {
    return;
  }

  throw new Error(`[e2e] Electron ${processRef.pid ?? ''} 强制关闭后仍未退出。`);
}

function forceKillElectronProcessTree(processRef: ReturnType<ElectronApplication['process']>): void {
  const pid = processRef.pid;
  if (!pid) {
    return;
  }

  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }

  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    processRef.kill('SIGKILL');
  }
}

async function waitForElectronExit(processRef: ReturnType<ElectronApplication['process']>, timeoutMs: number): Promise<void> {
  if (processRef.exitCode !== null || processRef.signalCode !== null) {
    return;
  }

  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    processRef.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function assertElectronCanLaunch(): void {
  if (electronPreflightDone) {
    return;
  }

  const electronCli = path.join(ROOT, 'node_modules', 'electron', 'cli.js');
  if (!existsSync(electronCli)) {
    throw new Error('[e2e] 未找到 Electron CLI。请先执行 `npm install` 安装 devDependencies。');
  }

  const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
  const result = spawnSync(process.execPath, [electronCli, '--version'], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
    timeout: 15_000,
  });

  if (result.status !== 0) {
    const detail = [
      result.error ? `error=${result.error.message}` : '',
      result.signal ? `signal=${result.signal}` : '',
      `status=${result.status}`,
      result.stdout ? `stdout=${result.stdout.trim()}` : '',
      result.stderr ? `stderr=${result.stderr.trim()}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const macHint =
      process.platform === 'darwin'
        ? ' macOS 下可先检查 Electron.app 是否能直接运行、是否被系统策略拦截，必要时重装依赖或重新签名 Electron.app。'
        : '';
    throw new Error(`[e2e] Electron CLI 预检失败，无法启动 Electron。${detail}.${macHint}`);
  }

  electronPreflightDone = true;
}

/**
 * 在所有已打开窗口中找到「主窗口」。
 * 主窗口加载 /main 路由并渲染 <app-main-window>；预缓冲子窗口加载 about:blank。
 */
export async function getMainWindow(app: ElectronApplication, timeoutMs = 60_000): Promise<Page> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;

  // 先确保至少有一个窗口已创建。
  await app.firstWindow({ timeout: timeoutMs }).catch((e) => (lastErr = e));

  while (Date.now() < deadline) {
    for (const win of app.windows()) {
      try {
        const url = win.url();
        if (!url || url.startsWith('about:blank')) continue;
        const count = await win.locator('app-main-window').count();
        if (count > 0) {
          await installOnboardingAutoDismiss(win);
          return win;
        }
      } catch (e) {
        lastErr = e;
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  throw new Error(
    `[e2e] 在 ${timeoutMs}ms 内未找到主窗口（含 <app-main-window>）。最近错误：${String(lastErr)}`,
  );
}

async function installOnboardingAutoDismiss(win: Page): Promise<void> {
  if (onboardingDismissalPages.has(win)) {
    return;
  }

  await win.evaluate(() => {
    const dismiss = () => {
      const button = document.querySelector<HTMLButtonElement>('app-onboarding .btn-skip');
      if (!button || button.dataset['e2eDismissed'] === 'true') {
        return;
      }
      button.dataset['e2eDismissed'] = 'true';
      button.click();
    };

    const observer = new MutationObserver(dismiss);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    dismiss();
  });
  onboardingDismissalPages.add(win);
}

/**
 * 通过 hash 路由导航当前窗口（应用使用 withHashLocation()）。
 * 例：navigate(win, '/code-viewer') -> location.hash = '#/code-viewer'
 */
export async function navigate(win: Page, route: string): Promise<void> {
  const hash = route.startsWith('#') ? route : `#${route}`;
  await win.evaluate((h) => {
    window.location.hash = h;
  }, hash);
}

/**
 * 以「打开 Blockly 项目」方式导航到编辑器。
 * BlocklyEditorComponent 监听 path 查询参数并调用 loadProject(path)。
 */
export async function openBlocklyProject(win: Page, projectPath: string): Promise<void> {
  const encoded = encodeURIComponent(projectPath);
  await navigate(win, `/main/blockly-editor?path=${encoded}`);
}

export async function readAilyHostOperation(
  app: ElectronApplication,
  operation: string,
  projectPath: string,
  params: Record<string, unknown> = {},
  timeoutMs = 12_000,
): Promise<Record<string, any> & { ready?: boolean; phase?: string; code?: string }> {
  // The product fixtures launch Electron with a private home directory.
  const home = await app.evaluate(() => process.platform === 'win32' ? process.env['USERPROFILE'] : process.env['HOME']);
  const discoveryPath = path.join(home || os.homedir(), '.aily-blockly', 'cli-bridge', `${app.process().pid}.json`);
  const connection = JSON.parse(await readFile(discoveryPath, 'utf8'));
  const response = await app.context().request.post(`http://127.0.0.1:${connection.port}/command`, {
    data: {
      token: connection.token,
      action: 'blockly-live-operation',
      operation,
      path: projectPath,
      params,
    },
    timeout: timeoutMs,
  });
  const status = await response.json();
  if (!response.ok() || status.ok !== true) {
    throw new Error(`[e2e] ${operation} 失败：${status.message || `HTTP ${response.status()}`}`);
  }
  return status;
}

export const test = base.extend<AilyFixtures>({
  electronApp: async ({}, use) => {
    const launched = await launchAilyElectron({
      appDataPath: process.env['AILY_E2E_APPDATA_PATH'] || undefined,
    });

    try {
      await use(launched.app);
    } finally {
      await launched.close();
    }
  },

  mainWindow: async ({ electronApp }, use) => {
    const win = await getMainWindow(electronApp);
    await win.waitForLoadState('domcontentloaded').catch(() => {});
    await use(win);
  },
});

export { expect };
export { ROOT };
