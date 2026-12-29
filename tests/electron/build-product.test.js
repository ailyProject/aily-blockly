const assert = require('node:assert/strict');
const test = require('node:test');
const { createBuildPlan, createBuilderConfig } = require('../../scripts/build-electron');
const {
  createDevelopmentProtocolArgs,
  getProductAuthConfig,
  getProductAppId,
  isProductProtocolUrl,
  resolveBuildProduct,
} = require('../../electron/build-product');

test('Windows process, packaged metadata and shortcut identities retain the original installer IDs', () => {
  const base = require('../../package.json').build;
  const config = require('../../electron/config/config.json');
  assert.equal(base.appId, 'blockly.aily.pro');
  assert.equal(base.nsis.createDesktopShortcut, true);
  assert.equal(base.nsis.createStartMenuShortcut, true);
  for (const product of ['blockly', 'coder']) {
    for (const flavor of ['cn', 'global']) {
      const plan = createBuildPlan(['--product', product, '--flavor', flavor], config);
      const built = createBuilderConfig(plan, base);
      const expected = `${product}.aily.pro`;
      assert.equal(built.appId, expected);
      assert.equal(built.extraMetadata.ailyAppUserModelId, expected);
      assert.equal(getProductAppId(product), expected);
      assert.equal(plan.product.appUserModelId, expected);
      if (product === 'blockly') {
        assert.ok(plan.builderArgs.includes(`-c.extraMetadata.ailyAppUserModelId=${expected}`));
      }
    }
  }
  assert.equal(getProductAppId(undefined), base.appId);
});

for (const product of ['coder', 'blockly']) {
  test(`${product} OAuth cold start retains product identity without launcher environment`, () => {
    const config = getProductAuthConfig(product);
    const appEntry = 'D:\\Aily Workspace\\electron\\main.js';
    const registered = createDevelopmentProtocolArgs({ appEntry, product, serve: true });
    const callback = `${config.redirectUri}?code=test-code&state=test-state`;
    const restartedProduct = resolveBuildProduct({ argv: ['electron.exe', ...registered, callback] });

    assert.equal(restartedProduct, product);
    assert.deepEqual(getProductAuthConfig(restartedProduct), config);
    assert.equal(isProductProtocolUrl(restartedProduct, callback), true);
    const otherProduct = product === 'coder' ? 'blockly' : 'coder';
    assert.equal(isProductProtocolUrl(restartedProduct, getProductAuthConfig(otherProduct).redirectUri), false);
    assert.equal(registered[0], appEntry);
    assert.equal(registered.includes('--serve'), true);
  });
}

test('packaged product and explicit development environment keep existing precedence', () => {
  const argv = ['electron.exe', 'main.js', '--aily-build-product=coder'];
  assert.equal(resolveBuildProduct(), 'blockly');
  assert.equal(resolveBuildProduct({ argv }), 'coder');
  assert.equal(resolveBuildProduct({ argv, packagedProduct: 'blockly' }), 'blockly');
  assert.equal(resolveBuildProduct({ argv, packagedProduct: 'coder', environment: { AILY_BUILD_PRODUCT: 'blockly' } }), 'blockly');
  assert.equal(resolveBuildProduct({ argv: ['main.js', '--aily-build-product=unknown'] }), 'blockly');
});

test('non-serve development callbacks keep the built renderer mode', () => {
  const args = createDevelopmentProtocolArgs({ appEntry: '/workspace/electron/main.js', product: 'coder' });
  assert.equal(args.includes('--serve'), false);
  assert.equal(resolveBuildProduct({ argv: ['electron', ...args] }), 'coder');
});

test('Coder stable and beta packages use the same product channel at their configured regional updater locations', () => {
  const appConfig = require('../../electron/config/config.json');
  for (const flavor of ['cn', 'global']) {
    const plan = createBuildPlan(['--product', 'coder', '--flavor', flavor], appConfig);
    const url = flavor === 'cn' ? 'https://dl.yiyu.pro/blockly' : 'https://dl.aily.pro/blockly';
    assert.equal(plan.updateBaseUrl, url);
    for (const version of ['0.1.7', '0.1.7-beta.1']) {
      const config = createBuilderConfig(plan, { extraMetadata: { version } });
      assert.deepEqual(config.publish, [{ provider: 'generic', url, channel: 'latest-coder' }]);
      assert.equal(config.extraMetadata.version, version);
    }
    const blockly = createBuildPlan(['--flavor', flavor], appConfig);
    assert.deepEqual(createBuilderConfig(blockly, {}).publish, [{ provider: 'generic', url }]);
  }
  const customConfig = { regions: { cn: { updater: 'http://localhost:4874/downloads/' } } };
  assert.equal(createBuildPlan(['--product', 'coder'], customConfig).updateBaseUrl, 'http://localhost:4874/downloads');
});

test('Coder macOS packages include the ARM64 app in DMG and updater ZIP targets', () => {
  const config = require('../../build/electron-builder.coder');
  assert.deepEqual(config.mac.target, [
    { target: 'dmg', arch: ['arm64'] },
    { target: 'zip', arch: ['arm64'] },
  ]);
});

test('only the product’s own preview branch or explicit --beta tags its build', () => {
  const config = require('../../electron/config/config.json');
  const original = process.env.GITHUB_REF_NAME;
  try {
    for (const product of ['blockly', 'coder']) {
      for (const branch of ['deploy', 'deploy-coder', 'beta', 'beta-coder']) {
        process.env.GITHUB_REF_NAME = branch;
        for (const explicit of [true, false]) {
          const args = ['--product', product, ...(explicit ? ['--beta'] : [])];
          const plan = createBuildPlan(args, config);
          const beta = explicit || branch === (product === 'coder' ? 'beta-coder' : 'beta');
          assert.equal(plan.builderArgs.includes('-c.extraMetadata.ailyBuildChannel=beta'), beta);
          assert.equal(createBuilderConfig(plan, {}).extraMetadata.ailyBuildChannel, beta ? 'beta' : undefined);
        }
      }
    }
  } finally {
    if (original === undefined) delete process.env.GITHUB_REF_NAME;
    else process.env.GITHUB_REF_NAME = original;
  }
});
