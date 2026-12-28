const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Arch } = require('electron-builder');
const windowsProcess = require('./build-windows-process-runtime.cjs');
const { getPlatformResources } = require('../electron/child-resources');
const { prepareChildResources } = require('./prepare-child-resources');
const { packageBuildLockRuntime } = require('./package-build-lock-runtime.cjs');

// Expand before signing. First launch must leave the sealed .app untouched.
async function unpackMacTools(destination, arch) {
  const resources = getPlatformResources('darwin', arch);
  const sevenZip = path.join(destination, resources['7zip'].file);

  for (const name of ['node', 'probe-rs']) {
    const archive = path.join(destination, resources[name].file);
    const target = path.join(destination, name);
    execFileSync(sevenZip, ['x', archive, `-o${target}`, '-y', '-snld20', '-t7z']);

    const executables = name === 'node' ? ['bin/node', 'bin/npm', 'bin/npx', 'bin/corepack'] : ['probe-rs'];
    for (const executable of executables) {
      await fs.access(path.join(target, executable), fs.constants.X_OK);
    }

    await fs.unlink(archive);
  }
}

module.exports = async function packageChildResources(context) {
  try {
    windowsProcess.verifyPackaged(context);
    const destination = path.join(context.packager.getResourcesDir(context.appOutDir), 'child');
    await packageBuildLockRuntime({ destination, platform: context.electronPlatformName, arch: Arch[context.arch] });
    await prepareChildResources({
      platform: context.electronPlatformName,
      arch: Arch[context.arch],
      destination,
      includeCoder: context.packager.config.extraMetadata?.ailyBuildProduct === 'coder',
    });
    if (context.electronPlatformName === 'darwin') {
      await unpackMacTools(destination, Arch[context.arch]);
    }

    windowsProcess.smokePackaged(context);
  } finally { windowsProcess.releasePackLease(context); }
};
