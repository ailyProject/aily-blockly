#!/usr/bin/env node
'use strict';

// npm run build:sim:win。三个仓库需已安装开发依赖，后两个仓库可通过环境变量指定。
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { createHash } = require('node:crypto');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const simulator = path.resolve(process.env.AILY_SIMULATOR_SOURCE_ROOT || path.join(root, '../aily-simulator'));
const builder = path.resolve(process.env.AILY_BUILDER_SOURCE_ROOT || path.join(root, '../aily-builder'));
const product = 'aily Blockly Sim';
const appId = 'sim.blockly.aily.pro';
const npm = [
  process.env.npm_execpath,
  path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
  path.resolve(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js'),
].find(file => file && fs.existsSync(file));

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');

function run(cwd, args, capture = false) {
  return execFileSync(process.execPath, args, {
    cwd, encoding: 'utf8', stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
  });
}

function copyInputs(from, to, files) {
  for (const file of files) {
    fs.cpSync(path.join(from, file), path.join(to, file), {
      recursive: true,
      filter: source => !['node_modules', '.DS_Store'].includes(path.basename(source)),
    });
  }
}

// 只改临时副本。若上游调整了隔离点，明确失败，避免悄悄打出读写正式版数据的包。
function edit(file, changes) {
  let text = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n');

  for (const [before, after] of changes) {
    if (!text.includes(before) || text.indexOf(before) !== text.lastIndexOf(before)) {
      throw new Error(`请复核 ${file} 中的仿真版配置位置：${before}`);
    }
    text = text.replace(before, () => after);
  }

  fs.writeFileSync(file, text);
}

function buildSimulator() {
  const current = path.join(simulator, '.runtime/distribution/browser-current.json');
  const previous = fs.existsSync(current) ? fs.readFileSync(current) : null;
  const output = run(simulator, ['scripts/build-browser-subapp.mjs'], true);
  const { packageRoot } = JSON.parse(output.trim().split('\n').at(-1));

  // 打包脚本同时更新本地调试入口。只还原本次构建写入的指向。
  if (read(current).packageRoot === packageRoot) {
    if (previous) fs.writeFileSync(current, previous);
    else fs.unlinkSync(current);
  }

  const manifest = read(path.join(packageRoot, 'package.json'));
  const locales = {};
  for (const file of fs.readdirSync(path.join(packageRoot, 'i18n'))) {
    const { TITLE, DESCRIPTION } = read(path.join(packageRoot, 'i18n', file)).AILY_SIMULATOR;
    locales[path.basename(file, '.json')] = { TITLE, DESCRIPTION };
  }

  const entry = {
    id: 'aily-simulator', titleKey: 'AILY_SIMULATOR.TITLE', namespace: 'AILY_SIMULATOR',
    package: manifest.name, version: manifest.version,
    app: { ...manifest.ailySubapp.app, defaultToolbar: true },
    i18n: { defaultLocale: 'en', locales },
  };
  write('electron/resources/bundled-subapps.json', { [entry.id]: entry });

  return packageRoot;
}

function buildBuilder() {
  const source = path.resolve('builder-src');
  copyInputs(builder, source, [
    'src', 'main.ts', 'package.json', 'tsconfig.json', 'bundle.js', 'copy-ninja.js', 'ninja', 'resources',
  ]);
  fs.symlinkSync(path.join(builder, 'node_modules'), 'builder-src/node_modules', 'junction');

  edit('builder-src/main.ts', [
    ["path.join(userDataPath, 'aily-builder', 'project', uniqueSketchName)",
      "path.join(process.env.AILY_BUILDER_PATH, 'project', uniqueSketchName)"],
  ]);
  edit('builder-src/src/utils/CacheDirectory.ts', [
    ["path.join(homeDirectory, 'AppData', 'Local', 'aily-builder', bucketName)",
      'path.join(process.env.AILY_BUILDER_PATH, bucketName)'],
  ]);
  edit('builder-src/src/utils/ShortPath.ts', [
    [String.raw`C:\\.aily-builder'`, String.raw`C:\\.aily-builder-sim'`],
  ]);

  run(source, ['node_modules/typescript/bin/tsc']);
  run(source, ['copy-ninja.js']);
  run(source, ['bundle.js', '--minify']);

  const target = 'builder/node_modules/@aily-project/aily-builder';
  fs.cpSync('builder-src/dist/bundle-min', target, { recursive: true });
  fs.copyFileSync(path.join(builder, 'LICENSE'), path.join(target, 'LICENSE'));

  const { capabilities } = JSON.parse(run(target, ['index.js', 'capabilities', '--json'], true));
  if (capabilities.simulationArtifactManifest?.cliOption !== '--emit-artifact-manifest'
      || capabilities.blockSourceMap?.artifactRole !== 'source-map'
      || capabilities.debugSourceSnapshot?.artifactRole !== 'debug-source') {
    throw new Error('本地 aily-builder 缺少仿真编译能力，请检查 Builder 分支。');
  }

  fs.writeFileSync('builder/aily-builder.cmd',
    '@echo off\r\n"%~dp0..\\child\\node\\node.exe" "%~dp0node_modules\\@aily-project\\aily-builder\\index.js" %*\r\n');
}

function isolateBlockly() {
  const defaults = read('electron/config/config.json');
  defaults.appdata_path.win32 = '%HOMEPATH%\\AppData\\Local\\aily-project-sim';
  defaults.project_path = '%HOMEPATH%\\Documents\\aily-project-sim';
  write('electron/config/config.json', defaults);

  edit('src/app/services/domains/project/project.service.ts', [
    ["pathApi.join(pathApi.getUserDocuments(), 'aily-project')", "pathApi.join(pathApi.getUserDocuments(), 'aily-project-sim')"],
    ['${separator}aily-project${separator}', '${separator}aily-project-sim${separator}'],
  ]);

  edit('electron/build-product.js', [
    ["'blockly.aily.pro'", `'${appId}'`],
    ["'abis'", "'abissim'"],
    ["'ailyblockly'", "'ailyblocklysim'"],
  ]);

  edit('electron/main.js', [
    ['const { isWin32, isDarwin, isLinux }', `const appData = path.join(process.env.LOCALAPPDATA, 'aily-project-sim');
const profile = path.join(app.getPath('appData'), '${product}');

fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);

process.env.AILY_BUILD_PRODUCT = 'blockly';
process.env.AILY_APPDATA_PATH = appData;
process.env.AILY_NPM_PREFIX = path.join(appData, 'npm-global');
process.env.AILY_SUBAPP_INSTALL_ROOT = path.join(process.env.AILY_NPM_PREFIX, 'app');
process.env.NPM_CONFIG_CACHE = path.join(appData, 'npm-cache');
process.env.AILY_SERIAL_RUNTIME_DIR = path.join(appData, 'serial-debugger', 'runtime');
process.env.PI_CODING_AGENT_DIR = path.join(appData, 'chat');
process.env.AILY_CHAT_APP_DATA_PATH = appData;
process.env.AILY_CLI_PROFILE = '.aily-blockly-sim';
delete process.env.AILY_CONNECTOR_PROJECT;

const { isWin32, isDarwin, isLinux }`],
    ["app.setName(isCoderProduct ? 'aily Coder' : 'aily blockly');", `app.setName('${product}');`],
    ["      path.join(app.getPath('appData'), getBuildProduct() === 'coder' ? 'aily blockly' : 'aily Coder', 'instances'),\n", ''],
    ['aily-hub-${getBuildProduct()}', 'aily-hub-sim-${getBuildProduct()}'],
  ]);

  for (const file of ['electron/cli-bridge.js', 'electron/project-repair-environment.js']) {
    edit(file, [["'.aily-blockly'", "process.env.AILY_CLI_PROFILE || '.aily-blockly'"]]);
  }

  fs.writeFileSync('electron/updater.js', `const { ipcMain, app } = require('electron');

exports.registerUpdaterHandlers = () => {
  ipcMain.removeHandler('check-for-updates');
  ipcMain.handle('check-for-updates', event => {
    event.sender.send('update-status', { status: 'not-available', info: { version: app.getVersion() } });
    return null;
  });
};
`);

  edit('electron/tools/builder.js', [
    ["path.join(os.homedir(), 'AppData', 'Local', 'aily-builder')", "path.join(process.env.AILY_APPDATA_PATH, 'builder-cache')"],
    ['  getManagedNpmPrefix,\n', ''],
    ['let getMainWindow =', "const getManagedNpmPrefix = () => path.join(process.resourcesPath, 'builder');\n\nlet getMainWindow ="],
    ['  preserveNewerThanLatest: true,', '  getPrefix: getManagedNpmPrefix,'],
    ['  applyManagedCommandEnv();', '  applyManagedCommandEnv();\n  applyManagedCommandEnv(getManagedNpmPrefix());'],
    ['lifecycle.configure(childPath, options);', 'lifecycle.configure(childPath, { ...options, refreshEnabled: false, installIfMissing: false });'],
    ['  onNpmLog: sendNpmLog,', `  onNpmLog: sendNpmLog,
  getLatestVersion: () => lifecycle.getStatus().version,
  beforeMutation() { throw new Error('仿真版的编译工具随应用一起更新。'); },`],
  ]);

  // 内置目录在无网络时也可用。联网刷新其他子应用时保留这次打包的仿真器。
  edit('electron/subapp-manager.js', [
    ['const DEFAULT_INDEX_URL = readDefaultIndexUrl();', `const DEFAULT_INDEX_URL = readDefaultIndexUrl();
const bundled = require('./resources/bundled-subapps.json');`],
    ['function resolveInstalledPackagePath(rootDir, entry) {', `function resolveInstalledPackagePath(rootDir, entry) {
  if (bundled[entry.id]?.package === entry.package) {
    return { packagePath: path.join(process.resourcesPath, 'simulator'), development: true, source: 'bundled' };
  }
`],
    ['const bundle = readBundledCoderFallback(options);', 'const bundle = bundled;'],
    ['const index = { [BUNDLED_CODER_ID]: bundle.entry, ...loaded.index };',
      'const index = { ...loaded.index, ...validateIndex(bundle) };'],
  ]);
}

function prepareWorkspace() {
  copyInputs(root, '.', [
    'src', 'public', 'electron', 'scripts', 'build', 'child/scripts', 'tests/electron/fixtures/windows-packaged-cli-smoke.cjs',
    'angular.json', 'tsconfig.json', 'tsconfig.app.json', 'package.json', 'package-lock.json',
  ]);

  // 仅本次独立版调整首屏预算。普通构建仍使用原有阈值。
  const angular = read('angular.json');
  const production = angular.projects['aily-blockly'].architect.build.configurations.production;
  const initial = production.budgets.find(budget => budget.type === 'initial');
  if (initial.maximumError === '8MB') initial.maximumError = '8.1MB';
  write('angular.json', angular);

  // 让 run-angular 把 Host SDK 写进临时副本，不覆盖开发环境的 @aily-project。
  fs.mkdirSync('node_modules');
  for (const dep of fs.readdirSync(path.join(root, 'node_modules'), { withFileTypes: true })) {
    if (dep.name === '@aily-project' || !dep.isDirectory()) continue;
    fs.symlinkSync(path.join(root, 'node_modules', dep.name), path.join('node_modules', dep.name), 'junction');
  }

  fs.mkdirSync(path.join(root, '.aily/child-cache'), { recursive: true });
  fs.mkdirSync('.aily');
  fs.symlinkSync(path.join(root, '.aily/child-cache'), '.aily/child-cache', 'junction');

  run('electron', [npm, 'ci', '--os=win32', '--cpu=x64', '--ignore-scripts', '--include=optional',
    '--prefer-offline', '--no-fund', '--no-audit']);
}

async function packageApp(simulatorPath) {
  const pkg = read('package.json');
  const electron = createRequire(require.resolve('electron/package.json'));
  const version = electron('./package.json').version;
  const archive = await electron('@electron/get').downloadArtifact({
    artifactName: 'electron', version, platform: 'win32', arch: 'x64',
    checksums: electron('./checksums.json'),
    mirrorOptions: { customDir: '{{ version }}', mirror: 'https://npmmirror.com/mirrors/electron/' },
  });

  pkg.name = 'aily-blockly-sim';
  pkg.description = pkg.productName = product;
  const config = pkg.build;
  Object.assign(config, {
    appId, productName: product, publish: null, protocols: [],
    npmRebuild: false, electronVersion: version, electronDist: path.dirname(archive),
    directories: { output: 'output' },
    extraMetadata: { ailyBuildProduct: 'blockly', ailyBuildFlavor: 'cn', ailyAppUserModelId: appId },
  });

  delete config.win.fileAssociations;
  delete config.nsis;
  config.win.signAndEditExecutable = false;
  config.extraResources = config.extraResources.filter(item => item.to !== 'app-update.yml');
  config.extraResources.push({ from: simulatorPath, to: 'simulator' }, { from: 'builder', to: 'builder' });
  write('package.json', pkg);

  // 原有资源准备脚本按根依赖的真实路径校验锁文件。渲染端已构建，主进程 SDK 在 electron/node_modules。
  fs.renameSync('node_modules', 'renderer-dependencies');
  fs.symlinkSync(path.join(root, 'node_modules'), 'node_modules', 'junction');
  run('.', [require.resolve('electron-builder/cli.js'), '--win', '--x64', '--dir', '--publish', 'never']);

  brandExecutable(pkg);
  fs.renameSync('output/win-unpacked', path.join('output', product));

  const { path7za } = require('7zip-bin');
  const filename = `${pkg.name}-${pkg.version}-win-x64.zip`;
  execFileSync(path7za, ['a', '-tzip', '-mx=5', filename, product], { cwd: 'output', stdio: 'inherit' });
  execFileSync(path7za, ['t', filename], { cwd: 'output', stdio: 'inherit' });

  const destination = path.join(dist, filename);
  fs.renameSync(path.join('output', filename), destination);
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(destination)) hash.update(chunk);

  console.log(`\n构建完成 ${destination}\nSHA-256 ${hash.digest('hex')}`);
}

// 在 macOS 上也可直接写入 Windows 图标和文件版本，无需 Wine 或代码签名。
function brandExecutable(pkg) {
  const res = require('resedit');
  const file = path.join('output/win-unpacked', product + '.exe');
  const exe = res.NtExecutable.from(fs.readFileSync(file), { ignoreCert: true });
  const section = res.NtExecutableResource.from(exe);
  const icons = res.Data.IconFile.from(fs.readFileSync('public/icon.ico'));

  res.Resource.IconGroupEntry.replaceIconsForResource(section.entries, 1, 1033, icons.icons.map(icon => icon.data));

  const [version] = res.Resource.VersionInfo.fromEntries(section.entries);
  version.setFileVersion(pkg.version + '.0', 1033);
  version.setProductVersion(pkg.version + '.0', 1033);
  version.setStringValues({ lang: 1033, codepage: 1200 }, {
    ProductName: product, FileDescription: product, InternalName: pkg.name, CompanyName: pkg.author,
    OriginalFilename: product + '.exe', ProductVersion: pkg.version, FileVersion: pkg.version,
  });

  version.outputToResourceEntries(section.entries);
  section.outputResource(exe);
  fs.writeFileSync(file, Buffer.from(exe.generate()));
}

async function main() {
  if (!npm) throw new Error('请通过 npm run build:sim:win 运行。');
  for (const dir of [root, simulator, builder]) {
    if (!fs.existsSync(path.join(dir, 'node_modules'))) throw new Error(`请先安装开发依赖：${dir}`);
  }

  Object.assign(process.env, {
    AILY_SIMULATOR_SOURCE_ROOT: simulator, AILY_SIMULATOR_MODE: 'subapp',
    AILY_BUILD_PRODUCT: 'blockly', AILY_BUILD_FLAVOR: 'cn',
  });

  fs.mkdirSync(dist, { recursive: true });
  const stage = fs.mkdtempSync(path.join(dist, '.win-sim-'));
  process.chdir(stage);

  try {
    console.log('[1/4] 准备 Windows x64 依赖及独立版配置');
    prepareWorkspace();
    isolateBlockly();

    console.log('[2/4] 构建仿真器与专用 Builder');
    const simulatorPath = buildSimulator();
    buildBuilder();

    console.log('[3/4] 构建 Blockly 和仿真 Host SDK');
    run('.', ['scripts/run-angular.cjs', 'build', '--base-href', './']);

    console.log('[4/4] 打包并校验 Windows 免安装版');
    await packageApp(simulatorPath);
  } finally {
    process.chdir(root);
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
