'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { findToolPayload, platformResourcePaths } = require('./platform-resource-layout.cjs');
const { ARCHIVE_FOLDERS, downloadPlatformArchive } = require('./platform-archive-download.cjs');

const RESOURCE_ENV = { sdk: 'AILY_SDK_PATH', compiler: 'AILY_COMPILERS_PATH', tool: 'AILY_TOOLS_PATH' };
const GENERATED_PACKAGE_DESCRIPTION = 'Auto-generated dummy package from aily blockly edge network';

function readExisting(read, fallback) {
    try {
        return read();
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return fallback;
        throw error;
    }
}

function hasPayload(directory, kind, name) {
    const list = relative => readExisting(() => fs.readdirSync(path.join(directory, relative)), []);
    const isFile = relative => readExisting(() => {
        const stat = fs.statSync(path.join(directory, relative));
        return stat.isFile() && stat.size > 0;
    }, false);
    if (kind === 'sdk') return ['boards.txt', 'platform.txt'].every(isFile);
    if (kind === 'compiler') {
        return list('bin').some(file => isFile('bin/' + file));
    }
    return findToolPayload(name, process.platform === 'win32', isFile, list).length > 0;
}

function runNpm(args, env) {
    const npm = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const result = fs.existsSync(npm)
        ? spawnSync(process.execPath, [npm, ...args], { env, stdio: 'inherit', windowsHide: true })
        : spawnSync('npm', args, { env, stdio: 'inherit', windowsHide: true, shell: process.platform === 'win32' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Platform package installation failed (' + result.status + ')');
}

function supportsPreloadedArchive(packageDir, packageName, version, kind) {
    const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
    const scripts = manifest.scripts || {};
    if (manifest.name !== packageName || manifest.version !== version || manifest.description !== GENERATED_PACKAGE_DESCRIPTION
        || scripts.postinstall !== 'node ./postinstall.js'
        || Object.keys(scripts).some(script => script !== 'postinstall' && script !== 'uninstall')
        || ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']
            .some(key => manifest[key] === true || Object.keys(manifest[key] || {}).length > 0)
        || fs.existsSync(path.join(packageDir, 'binding.gyp'))) return false;

    // Versions using the generated wrapper name the archive from package metadata and reuse a local copy.
    const script = readExisting(() => fs.readFileSync(path.join(packageDir, 'postinstall.js'), 'utf8'), '');
    const platformDir = kind === 'sdk' ? '' : '/${osInfo.platform}/${osInfo.arch}';
    const archiveDir = '`${baseUrl}/' + ARCHIVE_FOLDERS[kind] + platformDir + '`';
    return script.includes(archiveDir)
        && /return\s+`\$\{package(?:Base)?Name\}@\$\{packageJson\.version\}\.7z`/.test(script)
        && /const\s+filePath\s*=\s*path\.join\(srcDir,\s*zipFileName\);\s*if\s*\(fs\.existsSync\(filePath\)\)\s*\{\s*return\s+Promise\.resolve\(zipFileName\);/.test(script);
}

async function installVersionedPlatformResource(packageName, version, registry = '') {
    const match = /^@aily-project\/(sdk|compiler|tool)-([a-zA-Z0-9][a-zA-Z0-9_.-]*)$/.exec(packageName || '');
    if (!match || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(version || '')) {
        throw new Error('Expected an exact versioned platform package');
    }
    const [, kind, name] = match;
    const base = process.env[RESOURCE_ENV[kind]];
    if (!base || !path.isAbsolute(base) || process.env.AILY_REPAIR_READONLY_NPM_PREFIX) {
        throw new Error('Writable platform resource directory required');
    }
    if (registry) {
        const url = new URL(registry);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid platform package registry');
    }
    fs.mkdirSync(base, { recursive: true });
    const root = fs.realpathSync(base);
    const stage = fs.mkdtempSync(path.join(root, '.aily-platform-stage-'));
    let preserveStage = false;
    try {
        const env = { ...process.env };
        for (const [resource, key] of Object.entries(RESOURCE_ENV)) {
            env[key] = path.join(stage, resource);
            fs.mkdirSync(env[key]);
        }
        if (registry) {
            env.npm_config_registry = registry;
            env['npm_config_@aily-project:registry'] = registry;
        }
        const prefix = path.join(stage, 'npm');
        fs.mkdirSync(prefix);
        const args = ['install', packageName + '@' + version, '--no-save', '--no-audit',
            '--no-fund', '--foreground-scripts'];
        runNpm([...args, '--prefix', prefix, '--ignore-scripts'], env);
        const packageDir = path.join(prefix, 'node_modules', packageName);
        if (supportsPreloadedArchive(packageDir, packageName, version, kind)) {
            const archive = `${name}@${version}.7z`;
            const archivePath = path.join(packageDir, archive);
            if (!fs.existsSync(archivePath)) await downloadPlatformArchive(kind, archive, archivePath, env);
            runNpm(['--prefix', packageDir, 'run', 'postinstall'], env);
        } else {
            // A fresh prefix lets npm run the complete lifecycle for packages with their own installation contract.
            const installPrefix = path.join(stage, 'npm-install');
            fs.mkdirSync(installPrefix);
            runNpm([...args, '--prefix', installPrefix], env);
        }

        const outputRoot = env[RESOURCE_ENV[kind]];
        const directoryName = platformResourcePaths(kind, name, version, fs.readdirSync(outputRoot)).find(candidate => {
            const output = path.join(outputRoot, candidate);
            return readExisting(() => fs.lstatSync(output).isDirectory(), false) && hasPayload(output, kind, name);
        });
        if (!directoryName) throw new Error('Package did not materialize ' + packageName + '@' + version);
        const source = path.join(outputRoot, directoryName);
        const destination = path.join(root, directoryName);
        const parent = path.dirname(destination);
        if (parent !== root) {
            if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
            if (!fs.lstatSync(parent).isDirectory()) throw new Error('Unsafe platform package destination');
        }
        const previous = path.join(stage, 'previous');
        if (fs.existsSync(destination)) {
            if (!fs.lstatSync(destination).isDirectory()) throw new Error('Unsafe platform package destination');
            if (hasPayload(destination, kind, name) && kind !== 'compiler') return;
            fs.renameSync(destination, previous);
        }
        try {
            fs.renameSync(source, destination);
        } catch (error) {
            if (fs.existsSync(previous)) {
                preserveStage = true;
                if (!fs.existsSync(destination)) {
                    fs.renameSync(previous, destination);
                    preserveStage = false;
                }
            }
            throw error;
        }
    } finally {
        if (!preserveStage) fs.rmSync(stage, { recursive: true, force: true });
    }
}

if (require.main === module) {
    const [name, version, encodedRegistry] = process.argv.slice(2);
    const registry = encodedRegistry ? Buffer.from(encodedRegistry, 'base64').toString('utf8') : '';
    installVersionedPlatformResource(name, version, registry).catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
