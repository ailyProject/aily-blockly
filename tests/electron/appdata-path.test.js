const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { resolveAilyAppDataPath, resolveAilyNpmPrefix } = require('../../electron/appdata-path');

const config = {
  appdata_path: {
    win32: '%HOMEPATH%\\AppData\\Local\\aily-project',
    darwin: '~/Library/aily-project',
    linux: '~/.config/aily-project',
  },
};

test('explicit AILY_APPDATA_PATH has priority over platform defaults', () => {
  const explicit = path.resolve('temporary-appdata');
  assert.equal(resolveAilyAppDataPath({
    env: { AILY_APPDATA_PATH: explicit },
    platform: 'win32',
    home: 'C:\\Users\\someone',
    config,
  }), explicit);
});

test('platform config is used only when no explicit path is provided', () => {
  assert.equal(resolveAilyAppDataPath({
    env: {},
    platform: 'win32',
    home: 'C:\\Users\\someone',
    config,
  }), path.resolve('C:\\Users\\someone\\AppData\\Local\\aily-project'));
});

test('main initializes the auth store under the explicitly selected data root', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../electron/main.js'), 'utf8');
  const start = main.indexOf('  const buildProduct = getBuildProduct();', main.indexOf('function loadEnv('));
  const end = main.indexOf('  builder.configureCacheEnvironment();', start);
  assert.ok(start >= 0 && end > start);
  const explicit = path.resolve('isolated-main-appdata');
  const processStub = { env: { AILY_APPDATA_PATH: explicit }, platform: 'win32' };
  vm.runInNewContext(main.slice(start, end), {
    process: processStub, resolveAilyAppDataPath, conf: config,
    getBuildProduct: () => 'blockly', os: { homedir: () => 'C:\\Users\\someone' },
    isWin32: true, isDarwin: false,
  });
  assert.equal(processStub.env.AILY_APPDATA_PATH, explicit);
});

test('main shares credential locking and forwards credential arguments for both products', async () => {
  const main = fs.readFileSync(path.join(__dirname, '../../electron/main.js'), 'utf8');
  const start = main.indexOf("  const authStore = require('./auth-store').createAuthStore(", main.indexOf('function loadEnv('));
  const end = main.indexOf('  const userConfigPath =', start);
  assert.ok(start >= 0 && end > start);
  const explicit = path.resolve('isolated-main-appdata');
  const record = { access_token: 'current' };
  const handlers = new Map();
  const { runAuthCredentialIpc } = require('../../electron/auth-store');
  const writes = [], clears = [];
  let lockCalls = 0, readFailure;
  const context = vm.createContext({
    process: { env: { AILY_APPDATA_PATH: explicit } },
    require: module => {
      assert.equal(module, './auth-store');
      return { runAuthCredentialIpc, createAuthStore: (root, withLock) => {
        assert.equal(root, explicit);
        return {
          read: () => withLock(() => {
            if (readFailure) throw readFailure;
            return record;
          }),
          write: (...args) => withLock(() => { writes.push(args); return true; }),
          clear: token => withLock(() => { clears.push(token); return true; }),
        };
      } };
    },
    withAuthCredentialsLock: operation => {
      lockCalls++;
      return operation();
    },
    ipcMain: {
      removeHandler: channel => handlers.delete(channel),
      handle: (channel, handler) => handlers.set(channel, handler),
    },
  });
  for (const product of ['blockly', 'coder']) {
    context.buildProduct = product;
    vm.runInContext(`{${main.slice(start, end)}}`, context);
    assert.equal(await handlers.get('auth-credentials-read')(), record);
    assert.equal(await handlers.get('auth-credentials-write')(null, record, 'expected-refresh'), true);
    assert.equal(await handlers.get('auth-credentials-clear')(null, 'expected-access'), true);
  }
  assert.equal(lockCalls, 6);
  assert.deepEqual(writes, [[record, 'expected-refresh'], [record, 'expected-refresh']]);
  assert.deepEqual(clears, ['expected-access', 'expected-access']);
  for (const [original, diagnostic] of [
    ['EACCES', 'AUTH_CREDENTIALS_STORAGE_DENIED'],
    ['EISDIR', 'AUTH_CREDENTIALS_STORAGE_IO'],
    ['AUTH_CREDENTIALS_LOCK_UNVERIFIED', 'AUTH_CREDENTIALS_LOCK_UNVERIFIED'],
  ]) {
    readFailure = Object.assign(new Error('native detail with private path and credentials'), { code: original });
    const result = await handlers.get('auth-credentials-read')();
    assert.deepEqual(result, { credentialError: { version: 1, code: diagnostic } });
  }
});

test('npm prefix preserves explicit macOS and Windows paths including spaces', () => {
  assert.equal(resolveAilyNpmPrefix({
    env: { AILY_NPM_PREFIX: '/Volumes/Aily Data/npm-global', AILY_APPDATA_PATH: '/Users/test/Library/aily-project' },
    platform: 'darwin',
  }), '/Volumes/Aily Data/npm-global');
  assert.equal(resolveAilyNpmPrefix({
    env: { AILY_NPM_PREFIX: 'D:\\Aily Data\\npm-global', AILY_APPDATA_PATH: 'C:\\Users\\test\\AppData\\Local\\aily-project' },
    platform: 'win32',
  }), 'D:\\Aily Data\\npm-global');
  assert.equal(resolveAilyNpmPrefix({
    env: { AILY_NPM_PREFIX: '\\\\server\\Aily Data\\npm-global' },
    platform: 'win32',
  }), '\\\\server\\Aily Data\\npm-global');
});

test('npm prefix still follows a custom appdata directory when no prefix is set', () => {
  assert.equal(resolveAilyNpmPrefix({
    env: { AILY_APPDATA_PATH: '/tmp/isolated-aily' },
    platform: 'darwin',
  }), '/tmp/isolated-aily/npm-global');
  assert.equal(resolveAilyNpmPrefix({
    env: { AILY_APPDATA_PATH: 'D:\\Portable Aily\\data' },
    platform: 'win32',
  }), 'D:\\Portable Aily\\data\\npm-global');
});

test('main preserves the selected tools root without changing the login data root', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../electron/main.js'), 'utf8');
  const assignment = main.match(/process\.env\.AILY_NPM_PREFIX\s*=\s*[^;]+;/)?.[0];
  assert.ok(assignment);
  const appData = path.resolve('normal-profile');
  for (const explicit of [path.resolve('isolated-tools'), '']) {
    const processStub = { env: { AILY_APPDATA_PATH: appData, AILY_NPM_PREFIX: explicit } };
    vm.runInNewContext(assignment, { process: processStub, path, resolveAilyNpmPrefix });
    assert.equal(processStub.env.AILY_NPM_PREFIX, explicit || path.join(appData, 'npm-global'));
    assert.equal(processStub.env.AILY_APPDATA_PATH, appData);
  }
});
