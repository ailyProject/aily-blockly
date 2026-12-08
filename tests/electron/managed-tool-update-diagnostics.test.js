'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createManagedToolLifecycle } = require('../../electron/tools/managed-npm-cli');

const tool = {
  toolKey: 'test-managed-tool',
  packageName: '@aily-project/test-managed-tool',
  requireChildPath: false,
  getPrefix: () => tmpdir(),
  probe: () => ({ ok: true, version: '1.0.0' }),
};

test('tool update reports the resolved version and npm failure across Electron', async () => {
  const lifecycle = createManagedToolLifecycle(tool, {
    getLatestVersion: async () => '1.0.1',
    installPackage: async ({ packageSpec }) => {
      assert.equal(packageSpec, '@aily-project/test-managed-tool@1.0.1');
      throw Object.assign(new Error('npm installation failed'), { code: 1, stderr: 'integrity verification failed' });
    },
  });

  const { retryToken, ...diagnostic } = await lifecycle.checkForUpdateForRenderer(10);
  assert.match(retryToken, /^[0-9a-f-]+$/);
  assert.deepEqual(diagnostic, {
    ok: false,
    error: 'npm installation failed',
    code: '1',
    detail: 'integrity verification failed',
    stage: 'install-version',
    packageName: tool.packageName,
    installedVersion: '1.0.0',
    targetVersion: '1.0.1',
  });
});

test('tool continuation selects the original resolved target once and verifies the installed version', async () => {
  let version = '1.0.0';
  let registryLookups = 0;
  let installs = 0;
  const lifecycle = createManagedToolLifecycle({ ...tool, probe: () => ({ ok: true, version }) }, {
    getLatestVersion: async () => {
      registryLookups++;
      return registryLookups === 1 ? '1.0.1' : '1.0.2';
    },
    installPackage: async ({ packageSpec }) => {
      assert.equal(packageSpec, '@aily-project/test-managed-tool@1.0.1');
      if (++installs === 1) throw new Error('temporary npm failure');
      version = '1.0.1';
    },
  });
  const { retryToken } = await lifecycle.checkForUpdateForRenderer(10);
  assert.equal((await lifecycle.retryFailedUpdate(retryToken, 11)).ok, false);
  assert.equal((await lifecycle.retryFailedUpdate(retryToken, 10)).version, '1.0.1');
  assert.equal((await lifecycle.retryFailedUpdate(retryToken, 10)).ok, false);
  assert.equal(registryLookups, 1);
  assert.equal(installs, 2);
});

test('tool continuation rejects a changed installed version inside the mutation queue', async () => {
  let version = '1.0.0';
  let installs = 0;
  const lifecycle = createManagedToolLifecycle({ ...tool, probe: () => ({ ok: true, version }) }, {
    getLatestVersion: async () => '1.0.1',
    installPackage: async () => {
      installs++;
      throw new Error('temporary npm failure');
    },
  });
  const { retryToken } = await lifecycle.checkForUpdateForRenderer(10);
  version = '1.0.2';
  assert.equal((await lifecycle.retryFailedUpdate(retryToken, 10)).code, 'MANAGED_TOOL_UPDATE_TARGET_CHANGED');
  assert.equal(installs, 1);
  assert.equal(version, '1.0.2');
});

test('first install continuation is eligible only while its package and CLI remain absent', async t => {
  const prefix = fs.mkdtempSync(path.join(tmpdir(), 'aily-managed-tool-retry-'));
  t.after(() => fs.rmSync(prefix, { recursive: true, force: true }));
  const packageRoot = path.join(prefix, 'node_modules', tool.packageName);
  let installs = 0;
  const lifecycle = createManagedToolLifecycle({
    ...tool, getPrefix: () => prefix, probe: () => ({ ok: false }),
  }, {
    getLatestVersion: async () => '1.0.1',
    installPackage: async () => {
      installs++;
      throw new Error('temporary npm failure');
    },
  });
  const { retryToken } = await lifecycle.checkForUpdateForRenderer(10);
  assert.match(retryToken, /^[0-9a-f-]+$/);

  fs.mkdirSync(packageRoot, { recursive: true });
  assert.equal((await lifecycle.retryFailedUpdate(retryToken, 10)).code, 'MANAGED_TOOL_UPDATE_TARGET_CHANGED');
  assert.equal((await lifecycle.checkForUpdateForRenderer(10)).retryToken, undefined);
  assert.equal(installs, 2);
});

test('tool update reports a version lookup failure without guessing a target version', async () => {
  const lifecycle = createManagedToolLifecycle(tool, {
    getLatestVersion: async () => {
      throw Object.assign(new Error('registry lookup failed'), { code: 'ETIMEDOUT' });
    },
    installPackage: async () => assert.fail('No version was resolved'),
  });

  assert.deepEqual(await lifecycle.checkForUpdateForRenderer(), {
    ok: false,
    error: 'registry lookup failed',
    code: 'ETIMEDOUT',
    detail: undefined,
    stage: 'resolve-version',
    packageName: tool.packageName,
    installedVersion: '1.0.0',
    targetVersion: undefined,
  });
});
