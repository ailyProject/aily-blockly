'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const isPathWithin = (root, candidate) => { const relative = path.relative(root, candidate); return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); };

// Use only the top-level edges admitted by the installed environment. A
// healthy library can still resolve a different version as its own dependency.
function projectBlocklyLibraryDependencies(dependencies, projectRoot, failures) {
    if (!failures?.length) return dependencies;
    const projected = { ...dependencies };
    for (const { name, spec, installedManifestSha256 } of failures) {
        if (!/^@aily-project(?:-coder|-linux)?\/lib-[\w.-]+$/u.test(name) || /\/lib-core/u.test(name)
            || !Object.hasOwn(projected, name)) continue;
        if (projected[name] !== spec || readInstallManifestDigest(projectRoot, name) !== installedManifestSha256) {
            throw Object.assign(new Error(`BUILD_SOURCE_STALE: Library dependency ${name} changed; build again.`),
                { code: 'BUILD_SOURCE_STALE' });
        }
        delete projected[name];
    }
    return projected;
}

function readInstallManifestDigest(root, name) {
    const manifest = path.join(root, 'node_modules', name, 'package.json');
    let fd;
    try {
        fd = fs.openSync(manifest, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const entry = fs.fstatSync(fd);
        if (!entry.isFile() || entry.size > 2 * 1024 * 1024) {
            throw Object.assign(new Error(`BUILD_SOURCE_STALE: Invalid library manifest for ${name}.`), { code: 'BUILD_SOURCE_STALE' });
        }
        const bytes = Buffer.alloc(entry.size + 1);
        const size = fs.readSync(fd, bytes);
        if (size !== entry.size || fs.fstatSync(fd).size !== entry.size) {
            throw Object.assign(new Error(`BUILD_SOURCE_STALE: Library manifest for ${name} changed.`), { code: 'BUILD_SOURCE_STALE' });
        }
        return createHash('sha256').update(bytes.subarray(0, size)).digest('hex');
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
}

function isCompilableLibraryPackage(packageName) {
    return typeof packageName === 'string'
        && (packageName.startsWith('@aily-project/lib-')
            || packageName.startsWith('@aily-project-coder/lib-'))
        && !packageName.startsWith('@aily-project/lib-core');
}

function collectLibraryPackages(projectDependencies, currentProjectPath, requireProjectOwnedPackages = false) {
    const libraries = [];
    const visited = new Set();
    const projectPath = path.resolve(currentProjectPath);
    const realProjectPath = fs.realpathSync(currentProjectPath);
    const pending = Object.keys(projectDependencies || {}).map(packageName => ({
        packageName,
        packagePath: path.join(projectPath, 'node_modules', packageName),
    }));

    for (let index = 0; index < pending.length; index++) {
        const { packageName, packagePath } = pending[index];
        if (!isCompilableLibraryPackage(packageName) || !fs.existsSync(packagePath)) {
            continue;
        }
        let realPackagePath;
        try {
            realPackagePath = fs.realpathSync(packagePath);
        } catch {
            continue;
        }
        // Coder package roots are compiler inputs, so keep its real paths inside
        // the project. Blockly keeps its established npm-link/junction behavior:
        // the project-owned node_modules entry may resolve to a canonical local
        // library outside the project and is staged into .temp/libraries.
        if ((requireProjectOwnedPackages && !isPathWithin(realProjectPath, realPackagePath))
            || visited.has(realPackagePath)) {
            continue;
        }
        visited.add(realPackagePath);
        libraries.push({
            packageName,
            packagePath: requireProjectOwnedPackages ? realPackagePath : packagePath
        });

        const packageJsonPath = path.join(realPackagePath, 'package.json');
        if (!fs.existsSync(packageJsonPath)) {
            console.warn(`Library package is not installed: ${packageName}`);
            continue;
        }

        let packageJson;
        try {
            packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
        } catch (error) {
            console.warn(`Failed to read library package.json: ${packageJsonPath}: ${error.message}`);
            continue;
        }

        Object.keys(packageJson.dependencies || {}).forEach(dependencyName => {
            if (!isCompilableLibraryPackage(dependencyName)) return;
            const dependencyPath = resolveLibraryDependencyPath(
                packagePath,
                projectPath,
                dependencyName
            );
            if (dependencyPath) {
                pending.push({ packageName: dependencyName, packagePath: dependencyPath });
            }
        });
    }

    return libraries;
}

function resolveLibraryDependencyPath(parentPackagePath, projectRoot, dependencyName) {
    let cursor = parentPackagePath;
    while (isPathWithin(projectRoot, cursor)) {
        const candidate = path.join(cursor, 'node_modules', dependencyName);
        if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
        if (cursor === projectRoot) break;
        cursor = path.dirname(cursor);
    }
    return null;
}

module.exports = { isCompilableLibraryPackage, collectLibraryPackages, projectBlocklyLibraryDependencies };
