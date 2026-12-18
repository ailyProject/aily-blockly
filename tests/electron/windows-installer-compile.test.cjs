const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { createBuilderConfig, createBuildPlan } = require('../../scripts/build-electron');

const root = path.resolve(__dirname, '../..');
const outputRoot = path.join(root, 'tests/.artifacts/windows-installer-compile');

// Compile the real installer AND uninstaller with the locked electron-builder.
// Native installs are opt-in on an elevated Windows test host. Never launch the MZ fixture.
const install = process.env.AILY_TEST_WINDOWS_SILENT_INSTALL === '1';
for (const product of ['blockly', 'coder']) {
  test(`${product} Windows installer and uninstaller compile with production hooks`, { timeout: install ? 420000 : 300000 }, async t => {
    await fs.mkdir(outputRoot, { recursive: true });
    const directory = await fs.mkdtemp(path.join(outputRoot, `${product}-`));
    const guid = randomUUID();
    const productName = `aily ${product} Test ${guid.slice(0, 8)}`;
    await fs.mkdir(path.join(directory, 'payload/resources'), { recursive: true });
    await fs.writeFile(path.join(directory, 'payload', `${productName}.exe`), 'MZ compilation fixture');
    await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({
      name: `aily-${product}-shortcut-compile-test`, version: '1.0.1',
      description: 'NSIS compilation fixture only', author: 'aily', main: 'main.js',
    }));
    const plan = createBuildPlan(['--product', product], require('../../electron/config/config.json'));
    const config = createBuilderConfig(plan, require('../../package.json').build);
    Object.assign(config, {
      appId: `pro.aily.installer-test.${guid}`,
      extraMetadata: {},
      protocols: [],
      productName,
      electronVersion: require('electron/package.json').version,
      artifactBuildStarted: path.join(root, config.artifactBuildStarted),
      directories: { buildResources: path.join(root, 'build'), output: path.join(directory, 'out') },
      publish: null,
      win: { target: 'nsis', signAndEditExecutable: false, icon: path.join(root, 'public/icon.ico') },
      nsis: {
        ...config.nsis,
        guid,
        deleteAppDataOnUninstall: false,
        include: path.join(root, config.nsis.include),
        shortcutName: productName,
        artifactName: 'compile-test.exe',
        runAfterFinish: false,
      },
    });
    await fs.writeFile(path.join(directory, 'builder.json'), JSON.stringify(config));
    let log = '';
    const code = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [require.resolve('electron-builder/cli.js'),
        '--projectDir', directory, '--config', 'builder.json', '--win', '--x64',
        '--prepackaged', 'payload', '--publish', 'never'], {
        cwd: root,
        env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', data => { log += data; });
      child.stderr.on('data', data => { log += data; });
      const timer = setTimeout(() => child.kill(), 170000);
      child.once('error', reject);
      child.once('exit', exitCode => { clearTimeout(timer); resolve(exitCode); });
    });
    await fs.writeFile(path.join(directory, 'compile.log'), log);
    assert.equal(code, 0, `NSIS compilation failed; ${directory}/compile.log\n${log.slice(-3000)}`);
    const installer = await fs.readFile(path.join(directory, 'out/compile-test.exe'));
    assert.equal(installer.subarray(0, 2).toString(), 'MZ');
    assert.ok(installer.length > 100000);
    if (install) {
      await t.test('silent /D preserves spaces and an in-place upgrade retains the directory', () => {
        assert.equal(process.platform, 'win32');
        const result = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File',
          path.join(__dirname, 'fixtures/windows-silent-install.ps1'),
          '-Installer', path.join(directory, 'out/compile-test.exe'),
          '-Name', productName, '-Id', guid], { encoding: 'utf8', timeout: 240000 });
        assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message);
      });
    }
  });
}
