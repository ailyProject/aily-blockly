'use strict';

const legacyResourceVersions = {
    'ctags@5.8.0': '5.8-arduino11',
    'pqt-gcc@4.1.0': '4.1.0-1aec55e',
    'pqt-mklittlefs@4.1.0': '4.1.0-1aec55e',
    'pqt-picotool@4.1.0': '4.1.0-1aec55e',
    'pqt-pioasm@4.1.0': '4.1.0-1aec55e',
    'pqt-python3@1.0.1': '1.0.1-base-3a57aed-1',
    'xpack-arm-none-eabi-gcc@14.2.1': '14.2.1-1.1',
};

function platformResourcePaths(kind, name, version, entries = []) {
    const idfChip = kind === 'tool' && /^idf_(esp32[a-z0-9]*)$/.exec(name);
    if (idfChip) return [`esp32-arduino-libs@${version}/${idfChip[1]}`];

    const flat = [`${name}@${version}`, `${name}_${version}`];
    const paths = kind === 'sdk' ? [...flat].reverse() : flat;
    paths.push(`${name}/${version}`);
    const alias = legacyResourceVersions[`${name}@${version}`];
    if (alias) paths.push(`${name}@${alias}`);
    if (kind !== 'tool') return paths;
    const compatibleVersions = new Set([version, version.replace(/\.0$/, '')]);
    for (const entry of [...entries].sort()) {
        if (!entry.startsWith(name + '@')) continue;
        const match = /^(\d+(?:\.\d+){1,2})-arduino\d+$/.exec(entry.slice(name.length + 1));
        if (match && compatibleVersions.has(match[1]) && !paths.includes(entry)) paths.push(entry);
    }
    return paths;
}

function platformResourceRoots(appDataPath, environment, paths) {
    const root = (name, fallback) => {
        const configured = environment[name];
        if (configured === undefined || configured === '') return paths.join(appDataPath, fallback);
        if (typeof configured !== 'string' || !paths.isAbsolute(configured)) throw new Error(`${name} must be an absolute platform resource root.`);
        return paths.resolve(configured);
    };
    return {
        compilerPath: root('AILY_COMPILERS_PATH', 'compiler'),
        sdkPath: root('AILY_SDK_PATH', 'sdk'),
        toolsPath: root('AILY_TOOLS_PATH', 'tools'),
    };
}

/** Keep the candidate directory order and readiness in sync with Builder. */
function selectBoardResourceDirectory(base, kind, name, version, paths) {
    const candidates = platformResourcePaths(kind, name, String(version))
        .map(relative => paths.join(base, relative));
    const ready = kind === 'sdk'
        ? directory => ['boards.txt', 'platform.txt'].every(file => paths.exists(paths.join(directory, file)))
        : directory => paths.exists(paths.join(directory, 'bin'));
    const installed = candidates.find(ready);
    return { root: installed || candidates[0], installed: !!installed };
}

function requiredToolFiles(name, windows) {
    if (name === 'esptool_py') {
        const file = 'esptool' + (windows ? '.exe' : '');
        return [[file], ['bin/' + file]];
    }
    if (/^(?:esp32[a-z0-9]*-libs|idf_esp32[a-z0-9]*)$/.test(name)) return [['flags/includes', 'flags/defines']];
    return [];
}

function findToolPayload(name, windows, isFile, list) {
    const required = requiredToolFiles(name, windows);
    if (required.length) return required.find(files => files.every(isFile)) || [];
    for (const folder of ['', 'bin/', 'win/']) {
        const files = list(folder);
        const binary = files.find(file => (windows ? /\.exe$/i.test(file) : !file.includes('.')) && isFile(folder + file));
        if (binary) return [folder + binary];
    }
    // Header bundles and other data tools may have no launcher.
    for (const folder of list('')) {
        const file = list(folder + '/').find(entry => isFile(folder + '/' + entry));
        if (file) return [folder + '/' + file];
    }
    return list('').filter(file => !/^(?:\.|readme|licen[cs]e|package\.json)/i.test(file) && isFile(file)).slice(0, 1);
}

module.exports = { platformResourcePaths, platformResourceRoots, selectBoardResourceDirectory, findToolPayload };
