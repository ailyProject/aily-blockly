const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const electronRequire = createRequire(path.resolve(__dirname, '../../electron/package.json'));
const { AppUpdater } = electronRequire('electron-updater/out/AppUpdater');
const { CancellationToken } = electronRequire('builder-util-runtime');
const { createBuildPlan, createBuilderConfig } = require('../../scripts/build-electron');

function fixture({ packaged = true, platform = 'win32', flavor = 'global', product = 'coder', installerProduct = product, region = flavor === 'cn' ? 'cn' : 'eu', userConfig, beta, betaHost = false, prepareStableSubapps } = {}) {
  const config = structuredClone(require('../../electron/config/config.json'));
  config.lang = 'en';
  const userConfigPath = path.resolve(__dirname, 'fixtures/updater-user/config.json');
  const env = { AILY_BUILD_PRODUCT: product, AILY_BUILD_FLAVOR: flavor, AILY_REGION: region };
  if (userConfig) env.AILY_APPDATA_PATH = path.dirname(userConfigPath);
  const plan = createBuildPlan(['--product', product, '--flavor', flavor], config);
  const publish = createBuilderConfig(plan, {}).publish[0];
  const updater = new AppUpdater(null, {
    version: '0.1.6', isPackaged: true, whenReady: async () => {},
  });
  updater._testOnlyOptions = { platform };
  updater.configOnDisk = { value: Promise.resolve(publish) };
  updater.stagingUserIdPromise = { value: Promise.resolve('1b3f8d27-6df2-4ced-8e64-0967262f7804') };
  const requests = [];
  const logs = [];
  const payload = Buffer.from('signed update fixture');
  const sha512 = createHash('sha512').update(payload).digest('base64');
  let offeredVersion = '0.1.7';
  const failingDownloadHosts = new Set();
  // Intercept the HTTP executor boundary: GenericProvider constructs and parses
  // the real request, while this transport never contacts production feeds.
  updater.httpExecutor = {
    createRequest() {},
    async request(options) {
      const url = new URL(`${options.protocol}//${options.hostname}${options.port ? `:${options.port}` : ''}${options.path}`);
      url.search = '';
      requests.push(url.href);
      if (url.pathname.endsWith('.yml')) {
        // Domestic sync publishes the CN manifest under the common channel name.
        const targetFlavor = url.hostname === 'dl.yiyu.pro' ? 'CN-' : '';
        const file = platform === 'darwin'
          ? `aily-${installerProduct}-${targetFlavor}macos-${offeredVersion}-arm64.zip`
          : `aily-${installerProduct}-${targetFlavor}Setup-${offeredVersion}.exe`;
        return JSON.stringify({ version: offeredVersion, files: [{ url: file, sha512, size: payload.length }] });
      }
      if (failingDownloadHosts.has(url.hostname)) throw new Error('mirror unavailable');
      return payload;
    },
  };
  updater.doDownloadUpdate = async ({ updateInfoAndProvider }) => {
    const file = updateInfoAndProvider.provider.resolveFiles(updateInfoAndProvider.info)[0];
    const bytes = await updater.httpExecutor.request({
      protocol: file.url.protocol, hostname: file.url.hostname, path: file.url.pathname,
    });
    assert.equal(bytes.length, file.info.size);
    assert.equal(createHash('sha512').update(bytes).digest('base64'), file.info.sha512);
    return [file.url.href];
  };
  const handlers = new Map();
  const logger = { info: message => logs.push(message), warn() {}, error() {}, transports: { file: {} } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../electron/updater.js'), 'utf8'), {
    module,
    __dirname: path.resolve(__dirname, '../../electron'),
    process: { platform, execPath: `G:\\Program Files\\aily ${product}\\aily ${product}.exe`, arch: platform === 'darwin' ? 'arm64' : 'x64', env },
    Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: 'Asia/Shanghai' }) }) },
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, AbortSignal, AbortController,
    require(id) {
      if (id === 'electron') return {
        app: { isPackaged: packaged, getLocale: () => config.lang },
        ipcMain: { handle: (name, handler) => handlers.set(name, handler), on() {} },
      };
      if (id === './beta-update' && beta) return beta;
      if (id === 'electron-updater') return { autoUpdater: updater, CancellationToken };
      if (id === 'electron-log') return logger;
      if (id === 'fs') return {
        ...fs,
        existsSync: file => file === userConfigPath ? !!userConfig : fs.existsSync(file),
        readFileSync: (file, ...args) => file === path.join(__dirname, '../../electron/config/config.json')
          ? JSON.stringify(config) : file === userConfigPath ? JSON.stringify(userConfig) : fs.readFileSync(file, ...args),
      };
      return electronRequire(id);
    },
  }, { filename: path.join(__dirname, '../../electron/updater.js') });
  const statuses = [];
  const permissions = [];
  const sender = { send: (_channel, status) => statuses.push(status) };
  const revoke = module.exports.registerUpdaterHandlers(
    { webContents: sender, show() {}, focus() {} }, undefined, value => permissions.push(value), betaHost, prepareStableSubapps,
  );

  return {
    config, env, updater, requests, logs, statuses, permissions, revoke,
    prepareSubapps: () => handlers.get('prepare-stable-subapps')({ sender }),
    install: () => handlers.get('quit-and-install')({ sender }),
    rollbackCheck: (source = sender) => handlers.get('check-stable-rollback')({ sender: source }),
    rollbackDownload: version => handlers.get('start-download')({ sender }, undefined, version),
    betaCheck: (source = sender) => handlers.get('check-for-beta-updates')({ sender: source }),
    isBetaHost: () => handlers.get('is-beta-host')(),
    betaDownload: version => handlers.get('start-download')({ sender }, version),
    check: () => handlers.get('check-for-updates')(),
    download: () => handlers.get('start-download')(),
    cancel: () => handlers.get('cancel-download')(),
    mirrors: () => Array.from(module.exports.__testing.getDownloadMirrorSources({ ailyBuildFlavor: 'cn' }), source => source.region),
    offerVersion: version => { offeredVersion = version; },
    failDownload: host => failingDownloadHosts.add(host),
  };
}

test('Windows updater identifies the running installation for both products only when packaged', () => {
  for (const product of ['coder', 'blockly']) {
    assert.equal(fixture({ product }).updater.installDirectory, `G:\\Program Files\\aily ${product}`);
    assert.equal(fixture({ product, packaged: false }).updater.installDirectory, undefined);
    assert.equal(fixture({ product, platform: 'darwin' }).updater.installDirectory, undefined);
  }
});

for (const platform of ['win32', 'darwin']) {
  for (const flavor of ['cn', 'global']) {
    test(`Coder ${platform} ${flavor} requests its product manifest and disallows downgrade`, async () => {
      const app = fixture({ platform, flavor });
      const origin = flavor === 'cn' ? 'https://dl.yiyu.pro' : 'https://dl.aily.pro';
      const url = `${origin}/blockly/latest-coder${platform === 'darwin' ? '-mac' : ''}.yml`;
      const result = await app.check();
      assert.equal(result.isUpdateAvailable, true);
      assert.equal(result.updateInfo.files[0].url.includes('-CN-'), flavor === 'cn');
      assert.deepEqual(app.requests, [url]);
      assert.ok(app.logs.some(log => log.startsWith('[Updater] checking update manifest ') && log.includes(url)));
      assert.equal(app.updater.allowDowngrade, false);
      app.offerVersion('0.1.5');
      assert.equal((await app.check()).isUpdateAvailable, false);
    });
  }
}

test('Coder Global switches to CN then restores its packaged source using the common product channel', async () => {
  const app = fixture({ platform: 'darwin' });
  app.config.lang = 'zh_CN';
  assert.ok((await app.check()).updateInfo.files[0].url.includes('-CN-'));
  assert.equal(app.updater.allowDowngrade, false);
  assert.deepEqual(app.requests, ['https://dl.yiyu.pro/blockly/latest-coder-mac.yml']);
  assert.ok(app.logs.some(log => log.startsWith('[Updater] forced update manifest source ') && log.includes(app.requests[0])));
  app.config.lang = 'en';
  assert.equal((await app.check()).updateInfo.files[0].url.includes('-CN-'), false);
  assert.equal(app.requests[1], 'https://dl.aily.pro/blockly/latest-coder-mac.yml');
  assert.ok(app.logs.some(log => log.startsWith('[Updater] restored packaged update manifest source ') && log.includes(app.requests[1])));
  assert.equal(app.updater.allowDowngrade, false);
  app.offerVersion('0.1.5');
  assert.equal((await app.check()).isUpdateAvailable, false);
});

test('Coder stops checking on restoration failure and retries after the packaged configuration is repaired', async () => {
  const app = fixture();
  const packagedConfig = app.updater.configOnDisk;
  app.config.lang = 'zh_CN';
  await app.check();
  app.config.lang = 'en';

  app.updater.configOnDisk = { get value() { return Promise.reject(new Error('Cannot read packaged updater configuration')); } };
  await assert.rejects(app.check(), /Cannot read packaged/);
  assert.equal(app.requests.length, 1);

  app.updater.configOnDisk = { value: Promise.resolve({ provider: 'generic' }) };
  await assert.rejects(app.check(), /missing a URL/);
  assert.equal(app.requests.length, 1);

  // AppUpdater caches a rejected config read. Replace it explicitly here;
  // the test does not assume that another check automatically rereads disk.
  app.updater.configOnDisk = packagedConfig;
  const setFeedURL = app.updater.setFeedURL;
  app.updater.setFeedURL = () => { throw new Error('Cannot restore packaged feed'); };
  await assert.rejects(app.check(), /Cannot restore packaged feed/);
  assert.equal(app.requests.length, 1);

  app.updater.setFeedURL = setFeedURL;
  assert.equal((await app.check()).updateInfo.files[0].url.includes('-CN-'), false);
  assert.deepEqual(app.requests, [
    'https://dl.yiyu.pro/blockly/latest-coder.yml',
    'https://dl.aily.pro/blockly/latest-coder.yml',
  ]);
  assert.equal(app.updater.allowDowngrade, false);
});

for (const region of ['cn', 'eu']) {
  test(`Coder ${region} mirror failure keeps the CN package and checksum without rechecking a manifest`, async () => {
    const app = fixture({ region });
    app.config.lang = 'zh_CN';
    await app.check();
    const hosts = region === 'cn' ? ['dl.yiyu.pro', 'dl.aily.pro'] : ['dl.aily.pro', 'dl.yiyu.pro'];
    app.failDownload(hosts[0]);
    const result = await app.download();
    assert.deepEqual(app.requests, [
      'https://dl.yiyu.pro/blockly/latest-coder.yml',
      ...hosts.map(host => `https://${host}/blockly/aily-coder-CN-Setup-0.1.7.exe`),
    ]);
    assert.equal(result[0], app.requests[2]);
    assert.equal(app.updater.allowDowngrade, false);
  });
}

test('CN installer ordering follows the runtime region and inherits the new field for old users', () => {
  for (const [region, persistedRegion, legacyOrder, expected] of [
    ['cn', 'eu', ['eu', 'cn'], ['cn', 'eu']],
    ['eu', 'cn', ['cn'], ['eu', 'cn']],
    [undefined, 'cn', ['eu', 'cn'], ['cn', 'eu']],
    [undefined, 'eu', ['cn'], ['eu', 'cn']],
  ]) {
    const app = fixture({
      userConfig: { region: persistedRegion, update_download_strategy: { mirror_region_order: legacyOrder } },
    });
    if (region) app.env.AILY_REGION = region;
    else delete app.env.AILY_REGION;
    assert.deepEqual(app.mirrors(), expected);
  }
});

test('CN installer ordering consumes the new region map and uses regional defaults for missing or invalid entries', () => {
  for (const [region, order, expected] of [
    ['cn', { cn: [' eu ', 'cn'] }, ['eu', 'cn']],
    ['eu', { cn: ['cn', 'eu'] }, ['eu', 'cn']],
    ['cn', undefined, ['cn', 'eu']],
    ['cn', { cn: [] }, ['cn', 'eu']],
    ['cn', { cn: ['cn', null] }, ['cn', 'eu']],
    ['localhost', { localhost: ['cn', 'eu'] }, ['eu', 'cn']],
  ]) {
    const app = fixture({ region, userConfig: { download_region_order: order } });
    if (!order) delete app.config.download_region_order;
    assert.deepEqual(app.mirrors(), expected);
  }
  const disabled = fixture();
  disabled.config.update_download_strategy.enabled = false;
  assert.deepEqual(disabled.mirrors(), []);
});

test('CN first-source strategy timeout falls back to R2', { timeout: 3000 }, async () => {
  const app = fixture({ flavor: 'cn' });
  app.config.update_download_strategy.first_byte_timeout_ms = 20;
  await app.check();
  const download = app.updater.doDownloadUpdate;
  app.updater.doDownloadUpdate = options => {
    const file = options.updateInfoAndProvider.provider.resolveFiles(options.updateInfoAndProvider.info)[0];
    if (file.url.hostname === 'dl.yiyu.pro') {
      app.requests.push(file.url.href);
      return options.cancellationToken.createPromise(() => {});
    }
    return download(options);
  };
  const result = await app.download();
  assert.deepEqual(app.requests, [
    'https://dl.yiyu.pro/blockly/latest-coder.yml',
    'https://dl.yiyu.pro/blockly/aily-coder-CN-Setup-0.1.7.exe',
    'https://dl.aily.pro/blockly/aily-coder-CN-Setup-0.1.7.exe',
  ]);
  assert.equal(result[0], app.requests[2]);
  assert.ok(app.logs.some(log => log.includes('first-byte-timeout')));
});

test('user cancellation stops the CN download without trying R2', { timeout: 3000 }, async () => {
  const app = fixture({ flavor: 'cn' });
  await app.check();
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  app.updater.doDownloadUpdate = options => {
    const file = options.updateInfoAndProvider.provider.resolveFiles(options.updateInfoAndProvider.info)[0];
    app.requests.push(file.url.href);
    return options.cancellationToken.createPromise(() => { started(); });
  };
  const downloading = app.download();
  await ready;
  await app.cancel();
  assert.equal(await downloading, undefined);
  assert.deepEqual(app.requests, [
    'https://dl.yiyu.pro/blockly/latest-coder.yml',
    'https://dl.yiyu.pro/blockly/aily-coder-CN-Setup-0.1.7.exe',
  ]);
});

test('Coder Global download keeps its selected flavor without entering the CN mirror strategy', async () => {
  const app = fixture();
  await app.check();
  const result = await app.download();
  assert.deepEqual(app.requests, [
    'https://dl.aily.pro/blockly/latest-coder.yml',
    'https://dl.aily.pro/blockly/aily-coder-Setup-0.1.7.exe',
  ]);
  assert.equal(result[0], app.requests[1]);
});

test('Blockly retains its original feed and source switch behavior', async () => {
  const app = fixture({ product: 'blockly', platform: 'darwin' });
  await app.check();
  app.config.lang = 'zh_CN';
  await app.check();
  app.config.lang = 'en';
  await app.check();
  assert.deepEqual(app.requests, [
    'https://dl.aily.pro/blockly/latest-mac.yml',
    'https://dl.yiyu.pro/blockly/latest-mac.yml',
    'https://dl.aily.pro/blockly/latest-mac.yml',
  ]);
  assert.equal(app.updater.allowDowngrade, false);
});

function betaFixture(overrides = {}) {
  return fixture({
    product: 'blockly',
    userConfig: { blockly: { betaUpdates: true } },
    beta: {
      authorizeBeta: async () => ({ email: 'approved@example.invalid' }),
      checkBetaUpdate: async () => ({ status: 'available', info: { version: '0.1.7' } }),
      ...overrides,
    },
  });
}

test('an eligible account may update Chat even without a Blockly release', async () => {
  const app = betaFixture({ checkBetaUpdate: async () => ({ status: 'current' }) });
  assert.equal((await app.betaCheck()).status, 'current');
  assert.deepEqual(app.permissions, [true]);
});

test('denied, signed out and offline checks cannot offer an update or enable Chat Beta', async () => {
  for (const status of ['denied', 'login', 'error']) {
    const app = betaFixture({
      authorizeBeta: async () => {
        if (status === 'error') throw new Error('offline');
        return { status };
      },
    });

    assert.equal((await app.betaCheck()).status, status);
    assert.deepEqual(app.permissions, [false]);
    assert.equal(app.statuses.at(-1).status, 'beta-revoked');
    assert.deepEqual(app.requests, []);
  }
});

test('turning off Beta or switching accounts invalidates pending checks at either network step', async () => {
  for (const phase of ['authorizeBeta', 'checkBetaUpdate']) {
    const { promise: pending, resolve } = Promise.withResolvers();
    const { promise: entered, resolve: started } = Promise.withResolvers();
    const app = betaFixture({ [phase]: () => { started(); return pending; } });
    const checking = app.betaCheck();
    await entered;
    app.revoke();
    resolve(phase === 'authorizeBeta' ? { email: 'old@example.invalid' }
      : { status: 'available', info: { version: '0.1.7' } });

    assert.equal((await checking).status, 'disabled');
    assert.equal(app.permissions.at(-1), false);
    assert.equal(app.statuses.at(-1).status, 'beta-revoked');
  }
});

test('revoking permission between confirmation and download never contacts an installer mirror', async () => {
  const app = betaFixture({
    authorizeBetaDownload: async () => {
      throw Object.assign(new Error('Access denied'), { code: 'BETA_ACCESS_REVOKED', reason: 'denied' });
    },
  });

  const available = await app.betaCheck();
  await app.betaDownload(available.version);
  assert.equal(app.statuses.at(-1).status, 'beta-revoked');
  assert.equal(app.statuses.at(-1).reason, 'denied');
  assert.deepEqual(app.permissions, [true, false]);
  assert.deepEqual(app.requests, []);
});

test('explicit Beta exit uses only the checked stable installer without enabling normal downgrades', async () => {
  for (const platform of ['darwin', 'win32']) {
    const app = fixture({ platform, product: 'blockly', betaHost: true });
    app.offerVersion('0.1.4');
    await app.check();
    assert.equal(app.statuses.at(-1).status, 'not-available');

    const result = await app.rollbackCheck();
    assert.equal(result.status, 'available');
    assert.equal(result.version, '0.1.4');
    await app.rollbackDownload('0.1.3');
    assert.equal(app.statuses.at(-1).status, 'error');
    assert.equal(app.requests.length, 2);

    const [url] = await app.rollbackDownload(result.version);
    assert.equal(new URL(url).origin, new URL(app.requests[0]).origin);
    assert.ok(url.includes(result.version));
    assert.equal(app.updater.autoInstallOnAppQuit, false);
    assert.equal(app.updater.allowDowngrade, false);
    await app.check();
    assert.equal(app.statuses.at(-1).status, 'not-available');
  }
});

test('rollback rejects other windows, stable hosts, opted-in users and invalid releases', async () => {
  const opts = { product: 'blockly', betaHost: true };
  for (const overrides of [{ betaHost: false }, { packaged: false }, { userConfig: { blockly: { betaUpdates: true } } }]) {
    const app = fixture({ ...opts, ...overrides });
    assert.equal((await app.rollbackCheck()).status, 'disabled');
    assert.equal(app.requests.length, 0);
  }

  const app = fixture(opts);
  assert.equal((await app.rollbackCheck({})).status, 'disabled');
  for (const version of ['0.1.5-beta.1', '0.1.8-rc.1', 'invalid']) {
    app.offerVersion(version);
    assert.equal((await app.rollbackCheck()).status, 'error');
  }

  app.offerVersion('0.1.6');
  assert.equal((await app.rollbackCheck()).status, 'available');
  app.updater.isUpdateSupported = () => false;
  assert.equal((await app.rollbackCheck()).status, 'error');
  await app.rollbackDownload('0.1.6');
  assert.equal(app.statuses.at(-1).status, 'error');
  assert.ok(app.requests.every(url => url.endsWith('.yml')));
});

test('legacy rollback requires successful subapp preparation and activation before handing off to the installer', async () => {
  const calls = [];
  let ready = false;
  const app = fixture({
    product: 'blockly',
    betaHost: true,
    prepareStableSubapps: async () => {
      calls.push('prepare');
      return async () => {
        calls.push('activate');
        if (!ready) throw new Error('selection changed');
      };
    },
  });
  app.updater.quitAndInstall = () => calls.push('install');
  app.updater.doDownloadUpdate = async ({ updateInfoAndProvider }) => {
    app.updater.emit('update-downloaded', updateInfoAndProvider.info);
  };

  await assert.rejects(app.prepareSubapps(), /No stable rollback/);
  app.offerVersion('0.1.5');
  const result = await app.rollbackCheck();
  await app.rollbackDownload(result.version);
  assert.equal(app.statuses.at(-1).rollback, true);
  await assert.rejects(app.install(), /not ready/);
  await app.prepareSubapps();
  assert.deepEqual(calls, ['prepare']);
  await assert.rejects(app.install(), /selection changed/);
  await assert.rejects(app.install(), /not ready/);

  ready = true;
  await app.prepareSubapps();
  await app.install();
  assert.deepEqual(calls, ['prepare', 'activate', 'prepare', 'activate', 'install']);
});

for (const product of ['coder', 'blockly']) {
  const other = product === 'coder' ? 'blockly' : 'coder';
  test(`${product} only checks and downloads a Beta enabled by this product`, async () => {
    const userConfig = { [product]: { betaUpdates: false }, [other]: { betaUpdates: true } };
    const calls = [];
    const app = fixture({ product, userConfig, beta: {
      authorizeBeta: async (_read, _signal, id) => { calls.push(id); return { product: id }; },
      checkBetaUpdate: async (_updater, _flavor, { product: id }) => ({
        status: 'available', product: id, info: { version: '1.0.0-beta.1' },
        provider: { resolveFiles: () => [] },
      }),
      authorizeBetaDownload: async update => { calls.push(update.product); },
    } });
    app.updater.doDownloadUpdate = async () => ['verified'];
    assert.equal(app.isBetaHost(), false);
    assert.notEqual((await app.betaCheck()).status, 'available');
    userConfig[product].betaUpdates = true;
    assert.equal((await app.betaCheck({})).status, 'denied');
    assert.deepEqual(calls, []);
    const result = await app.betaCheck();
    assert.equal(result.status, 'available');
    userConfig[other].betaUpdates = false;
    assert.deepEqual(await app.betaDownload(result.version), ['verified']);
    assert.deepEqual(calls, [product, product]);
    userConfig[product].betaUpdates = false;
    await app.betaDownload(result.version);
    assert.equal(app.statuses.at(-1).status, 'error');
    assert.deepEqual(calls, [product, product]);
  });

  test(`${product} rolls back only its own package, independently of ${other}`, async () => {
    for (const platform of ['win32', 'darwin']) {
      for (const flavor of ['cn', 'global']) {
        const userConfig = { [product]: { betaUpdates: false }, [other]: { betaUpdates: true } };
        const opts = { platform, flavor, userConfig, product, betaHost: true };
        const app = fixture(opts);
        assert.equal(app.isBetaHost(), true);
        app.offerVersion('0.1.5');
        const result = await app.rollbackCheck();
        assert.equal(result.status, 'available');
        const manifest = (product === 'coder' ? 'latest-coder' : 'latest') + (platform === 'darwin' ? '-mac' : '') + '.yml';
        assert.equal(path.basename(app.requests[0]), manifest);
        const [url] = await app.rollbackDownload(result.version);
        assert.ok(path.basename(url).startsWith('aily-' + product + '-'));
        assert.equal(app.updater.allowDowngrade, false);
        const wrong = fixture({ ...opts, installerProduct: other });
        assert.equal((await wrong.rollbackCheck()).status, 'error');
        userConfig[product].betaUpdates = true;
        userConfig[other].betaUpdates = false;
        assert.equal((await app.rollbackCheck()).status, 'disabled');
        await app.rollbackDownload(result.version);
        assert.equal(app.statuses.at(-1).status, 'error');
        assert.equal(app.requests.length, 2);
      }
    }
  });
}
