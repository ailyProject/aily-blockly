'use strict';

/**
 * 判断项目根是否为 Coder 布局（package.json.type === "coder"）。
 * Blockly 打开的 aily-code 骨架与纯 Blockly 工程的区分点在此文件。
 */
const fs = require('fs');
const path = require('path');

function isAilyCodeProjectRoot(projectRoot) {
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
        return manifest?.type === 'coder';
    } catch {
        return false;
    }
}

function resolveCompileWorkspacePath(projectRoot) {
    return path.join(projectRoot, 'sketch');
}

/**
 * 从 package.json 读取 entry，默认为 src/main.cpp，返回绝对路径。
 * 仅在 isAilyCodeProjectRoot 为 true 时调用。
 */
function resolveCompileSourcePath(projectRoot) {
    const packagePath = path.join(projectRoot, 'package.json');
    let entry = 'src/main.cpp';
    try {
        const manifest = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
        if (manifest.entry && typeof manifest.entry === 'string') {
            entry = manifest.entry.replace(/\\/g, '/');
        }
    } catch (e) {
        // entry 缺失或 JSON 损坏时使用默认入口
    }
    const segments = entry.split('/').filter(Boolean);
    if (entry.startsWith('/') || /^[A-Za-z]:\//.test(entry) || segments.includes('..')) {
        throw new Error(`package.json entry escapes the sketch workspace: ${entry}`);
    }
    const manifest = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    const sourceRoot = manifest.arduinoSketch === true ? projectRoot : resolveCompileWorkspacePath(projectRoot);
    return path.normalize(path.join(sourceRoot, ...segments));
}

function resolveLibrariesPath(projectRoot) {
    return path.join(resolveCompileWorkspacePath(projectRoot), 'libraries');
}

const protectedDirectories = new Set(['libraries', 'node_modules', 'data', 'examples', 'extras', 'test', 'tests', 'docs']);
const isProjectSourceSegment = segment => !segment.startsWith('.') && !protectedDirectories.has(segment.toLowerCase());

/** Only authored, physical Coder source directories become sketch units.
 * Local library directories still use the library resolver. */
function resolveProjectSourceRoots(projectRoot, manifest, compileSourcePath) {
    if (path.extname(compileSourcePath).toLowerCase() === '.ino') return [];
    const workspace = manifest.arduinoSketch === true ? projectRoot : resolveCompileWorkspacePath(projectRoot);
    const realWorkspace = fs.realpathSync(workspace);
    const roots = new Set();
    const declared = Array.isArray(manifest.sourceRoots) ? manifest.sourceRoots : [];
    for (const entry of [path.relative(workspace, path.dirname(compileSourcePath)) || '.', ...declared]) {
        if (typeof entry !== 'string' || !entry.trim() || path.isAbsolute(entry) || path.win32.isAbsolute(entry)) continue;
        const segments = entry.split(/[\\/]/).filter(segment => segment && segment !== '.');
        if (!segments.every(isProjectSourceSegment)) continue;
        const target = path.join(workspace, ...segments);
        try {
            const canonical = fs.realpathSync(target);
            if (path.relative(path.join(realWorkspace, ...segments), canonical) === '' && fs.statSync(canonical).isDirectory()) {
                roots.add(target);
            }
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
    return [...roots];
}

function resolvePreprocessResultPath(projectRoot) {
    return path.join(resolveCompileWorkspacePath(projectRoot), 'preprocess.json');
}

function collectArduinoLibraryDirectories(projectRoot) {
    return [
        path.join(require('node:os').homedir(), 'Documents', 'Arduino', 'libraries'),
        path.join(path.dirname(projectRoot), 'libraries'),
        path.join(projectRoot, 'libraries'),
    ].filter(directory => fs.existsSync(directory) && fs.statSync(directory).isDirectory());
}

/**
 * 固件输出目录：`.aily/build/<frameworkSegment>`，
 * framework 取自 package.json.framework，缺省为 devmode 再缺省 arduino。
 */
function resolveFrameworkBuildDir(projectRoot) {
    const packagePath = path.join(projectRoot, 'package.json');
    let fw = 'arduino';
    try {
        const manifest = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
        const raw = manifest?.framework ?? manifest?.devmode ?? 'arduino';
        fw = String(raw || 'arduino').trim() || 'arduino';
    } catch (e) {
        // 使用默认框架名
    }
    const seg = fw.toLowerCase().replace(/[^a-z0-9_-]+/g, '_') || 'arduino';
    return path.join(projectRoot, '.aily', 'build', seg);
}

module.exports = {
    isAilyCodeProjectRoot,
    resolveCompileWorkspacePath,
    resolveCompileSourcePath,
    resolveLibrariesPath,
    resolveProjectSourceRoots,
    isProjectSourceSegment,
    resolvePreprocessResultPath,
    collectArduinoLibraryDirectories,
    resolveFrameworkBuildDir
};
