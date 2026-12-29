const path = require('path');
const { spawnSync } = require('child_process');
const { getProductAppId, getProductAuthConfig, getProductUpdateChannel } = require('../electron/build-product');

const BUILD_PRODUCTS = Object.freeze({
  blockly: Object.freeze({
    id: 'blockly',
    appId: getProductAppId('blockly'),
    productName: 'aily blockly',
    appUserModelId: getProductAppId('blockly'),
    outputDirectory: 'dist/aily-blockly/',
    artifactBase: 'aily-blockly',
    artifactBaseCn: 'aily-blockly-CN',
    installerInclude: 'build/installer.nsh',
    shortcutName: 'aily blockly',
  }),
  coder: Object.freeze({
    id: 'coder',
    appId: getProductAppId('coder'),
    productName: 'aily coder',
    appUserModelId: getProductAppId('coder'),
    outputDirectory: 'dist/aily-coder/',
    artifactBase: 'aily-coder',
    artifactBaseCn: 'aily-coder-CN',
    installerInclude: 'build/installer-coder.nsh',
    shortcutName: 'aily coder',
  }),
});

function readOption(args, option, fallback) {
  const index = args.indexOf(option);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

function normalizeFlavor(value) {
  return value === 'global' ? 'global' : 'cn';
}

function normalizeProduct(value) {
  return value === 'coder' ? 'coder' : 'blockly';
}

function withoutFileAssociations(options = {}) {
  const { fileAssociations: _fileAssociations, ...rest } = options;
  return rest;
}

function createBuilderConfig(plan, baseConfig) {
  const product = plan.product;
  const coderAssociations = plan.buildProduct === 'coder' ? {
    fileAssociations: [
      { ext: 'aci', name: 'aily Coder Project', role: 'Editor', mimeType: 'application/x-aily-coder-project' },
      { ext: 'ino', name: 'Arduino Sketch', role: 'Editor', mimeType: 'text/x-arduino', rank: 'Alternate' },
    ],
  } : {};
  return {
    ...baseConfig,
    appId: product.appId,
    productName: product.productName,
    extraMetadata: {
      ...(baseConfig.extraMetadata || {}),
      ...(plan.buildProduct === 'coder'
        ? { name: 'aily-coder', productName: product.productName, description: product.productName }
        : {}),
      ailyBuildFlavor: plan.buildFlavor,
      ailyBuildProduct: plan.buildProduct,
      ...(plan.beta ? { ailyBuildChannel: 'beta' } : {}),
      ailyAppUserModelId: product.appUserModelId,
    },
    directories: {
      ...(baseConfig.directories || {}),
      output: product.outputDirectory,
    },
    extraResources: [
      ...(baseConfig.extraResources || []).filter(
        (resource) => resource?.to !== 'app-update.yml',
      ),
    ],
    publish: [{
      provider: 'generic',
      url: plan.updateBaseUrl,
      ...(plan.buildProduct === 'coder' ? { channel: getProductUpdateChannel(plan.buildProduct) } : {}),
    }],
    protocols: (baseConfig.protocols || []).map((protocol) => ({
      ...protocol,
      ...(protocol?.name === 'aily Blockly OAuth'
        ? {
          name: plan.buildProduct === 'coder' ? 'aily Coder OAuth' : protocol.name,
          schemes: getProductAuthConfig(plan.buildProduct).protocols,
        }
        : {}),
    })),
    win: {
      ...withoutFileAssociations(baseConfig.win),
      ...coderAssociations,
      artifactName: `${plan.artifactPrefix}-\${version}.\${ext}`,
    },
    mac: {
      ...withoutFileAssociations(baseConfig.mac),
      ...coderAssociations,
      artifactName: `${plan.artifactPrefix}-macos-\${version}-\${arch}.\${ext}`,
    },
    linux: {
      ...withoutFileAssociations(baseConfig.linux),
      ...coderAssociations,
      artifactName: `${plan.artifactPrefix}-linux-\${version}-\${arch}.\${ext}`,
    },
    nsis: {
      ...(baseConfig.nsis || {}),
      artifactName: `${plan.artifactPrefix}-Setup-\${version}.\${ext}`,
      include: product.installerInclude,
      shortcutName: product.shortcutName,
    },
  };
}

function createBuildPlan(args, appConfig) {
  const buildFlavor = normalizeFlavor(readOption(args, '--flavor', 'cn'));
  const buildProduct = normalizeProduct(readOption(args, '--product', 'blockly'));
  const product = BUILD_PRODUCTS[buildProduct];
  const artifactPrefix = buildFlavor === 'cn'
    ? product.artifactBaseCn
    : product.artifactBase;
  const officialRegionKey = buildFlavor === 'global' ? 'eu' : 'cn';
  const configuredUpdateBaseUrl = appConfig?.regions?.[officialRegionKey]?.updater;
  const updateBaseUrl = String(configuredUpdateBaseUrl || '').trim().replace(/\/+$/, '');

  if (!configuredUpdateBaseUrl) {
    throw new Error(`Missing updater URL for flavor "${buildFlavor}" (region: ${officialRegionKey})`);
  }

  const builderArgs = buildProduct === 'coder'
    ? ['build', '--config', 'build/electron-builder.coder.js']
    : [
      'build',
      `-c.extraMetadata.ailyBuildFlavor=${buildFlavor}`,
      `-c.extraMetadata.ailyBuildProduct=${buildProduct}`,
      `-c.extraMetadata.ailyAppUserModelId=${product.appUserModelId}`,
      '-c.publish.provider=generic',
      `-c.publish.url=${updateBaseUrl}`,
      `-c.win.artifactName=${artifactPrefix}-\${version}.\${ext}`,
      `-c.nsis.artifactName=${artifactPrefix}-Setup-\${version}.\${ext}`,
      `-c.mac.artifactName=${artifactPrefix}-macos-\${version}-\${arch}.\${ext}`,
    ];

  const betaBranch = buildProduct === 'coder' ? 'beta-coder' : 'beta';
  const beta = args.includes('--beta') || process.env.GITHUB_REF_NAME === betaBranch;
  if (beta) {
    builderArgs.push('-c.extraMetadata.ailyBuildChannel=beta');
  }

  if (args.includes('--dir')) {
    builderArgs.push('--dir');
  }

  return {
    buildFlavor,
    buildProduct,
    beta,
    product,
    artifactPrefix,
    officialRegionKey,
    updateBaseUrl,
    builderArgs,
  };
}

function run(commandArgs, workspaceRoot, environment) {
  const result = spawnSync(process.execPath, commandArgs, {
    stdio: 'inherit',
    cwd: workspaceRoot,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      ...environment,
    },
  });

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    const error = new Error(`Build command failed with exit code ${result.status || 1}`);
    error.exitCode = result.status || 1;
    throw error;
  }
}

function main(args = process.argv.slice(2)) {
  const workspaceRoot = path.resolve(__dirname, '..');
  const appConfig = require(path.join(workspaceRoot, 'electron', 'config', 'config.json'));
  const plan = createBuildPlan(args, appConfig);
  const environment = {
    AILY_BUILD_FLAVOR: plan.buildFlavor,
    AILY_BUILD_PRODUCT: plan.buildProduct,
    AILY_BUILD_ARTIFACT_PREFIX: plan.artifactPrefix,
    AILY_BUILD_UPDATER_URL: plan.updateBaseUrl,
  };

  if (args.includes('--dry-run')) {
    console.log(JSON.stringify({ ...plan, environment }, null, 2));
    return;
  }

  const simulatorRuntimePrepareScript = path.join(
    workspaceRoot,
    'scripts',
    'prepare-simulator-runtime.js',
  );
  const ngCliPath = path.join(workspaceRoot, 'scripts', 'run-angular.cjs');
  const electronBuilderCliPath = path.join(workspaceRoot, 'node_modules', 'electron-builder', 'cli.js');

  run([simulatorRuntimePrepareScript], workspaceRoot, environment);
  run([ngCliPath, 'build', '--base-href', './'], workspaceRoot, environment);
  run([electronBuilderCliPath, ...plan.builderArgs], workspaceRoot, environment);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error?.message || error);
    process.exit(error?.exitCode || 1);
  }
}

module.exports = {
  BUILD_PRODUCTS,
  createBuilderConfig,
  createBuildPlan,
  normalizeFlavor,
  normalizeProduct,
};
