const { isCompilableLibraryPackage, collectLibraryPackages, projectBlocklyLibraryDependencies } = require('./library-packages');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, exec, execFile, execFileSync } = require('child_process');
const os = require('os');
const ailyCodeProject = require('./aily-code-project');
const targetCompileContext = require('./target-compile-context');
const { prepareCompileSource, captureBlocklyCompileSource } = require('./compile-source');
const { captureLibrarySource, createLibrarySourceFingerprint, createLibraryProjectionRecorder, writeLibraryProjections } = require('./library-source-evidence');
const { acquireBuildWorkspace, OWNER_ENV } = require('./build-workspace-lease');
const { invalidateBuildDeliveryTicket } = require('./compile-delivery');
const { invalidateBlocklyUploadState } = require('./blockly-upload-state');
const { readBuildRequest } = require('./build-request');
const { confirmBuildSource, confirmPreparedBuildSource } = require('./build-source-capture');

const { recordFor, startBuildExecution, finishBuildExecution, retireStandalonePreprocessInputs,
    validateSharedBuildLaunch, confirmSharedBuildInputs, mergeGeneratorInputs, assertSharedBuildSupervisor, settleUnstartedSharedBuild,
    resolveBuildExecution, retainSharedBuildSource } = require('./build-execution-workspace');

const { resolvePlatformResourceRoots, resolveBoardResourceDirectory, prepareBuilderToolsPath, prepareBuilderLibraryPath } = require('./platform-resource-roots');
const { readBuilderCapabilities } = require('./builder-capabilities');
const LIBRARY_CACHE_SCHEMA_VERSION = 2;
const CODER_LOCAL_LIBRARY_RECEIPT = '.aily-coder-local-library.json';

// 简单的日志工具
const logger = {
    log: (...args) => console.log(...args),
    warn: (...args) => console.warn(...args),
    error: (...args) => console.error(...args)
};

function formatFatalError(error) {
    if (!error) return 'Unknown error';

    if (error instanceof Error) {
        return error.stack || error.message;
    }

    return String(error);
}

function getBoardOptionEntries(projectConfig) {
    if (!projectConfig || typeof projectConfig !== 'object') {
        return [];
    }

    return Object.entries(projectConfig).filter(([, value]) => (
        value !== null && value !== undefined && value !== ''
    ));
}

function exitWithFatalError(error) {
    logger.error(`[ERROR] ${formatFatalError(error)}`);
    process.exit(1);
}

process.on('uncaughtException', (error) => {
    exitWithFatalError(error);
});

process.on('unhandledRejection', (reason) => {
    exitWithFatalError(reason);
});

async function main() {
    const configPath = process.argv[2];

    if (!configPath) {
        logger.error('Usage: node preprocess.js <config-path>');
        process.exit(1);
    }

    let config;

    try {
        config = readBuildRequest(configPath);

        if (config.execution?.layout === 'shared' && config.execution.operation === 'preprocess') {
            config = validateSharedBuildLaunch(configPath, config.currentProjectPath, 'preprocess');
        }

        assertSharedBuildSupervisor(config);
    } catch (error) {
        logger.error('Failed to read config file:', error);
        process.exit(1);
    }

    if (config.execution) recordFor(config);

    const standalone = config.execution?.operation === 'preprocess';
    let workspace;

    try {
        workspace = acquireBuildWorkspace(config.currentProjectPath, 'preprocess', { inherited: process.env[OWNER_ENV] });
    } catch (error) {
        if (standalone && config.execution.layout === 'shared') {
            settleUnstartedSharedBuild(config.currentProjectPath, config.execution, error);
        }

        throw error;
    }

    let completed = false;

    try {
        if (standalone) startBuildExecution(config, workspace);

        confirmBuildSource(config);
        confirmSharedBuildInputs(config);

        if (standalone && config.execution.layout === 'shared' && !config.explicitPreprocess
            && resolveBuildExecution(config.currentProjectPath, config)?.layout === 'shared') {
            completed = true;

            return;
        }

        invalidateBuildDeliveryTicket(config.currentProjectPath);

        if (standalone && config.execution.layout === 'shared') invalidateBlocklyUploadState(config.currentProjectPath);

        // Library preparation can spawn an archive extractor before the Builder.
        workspace.markDelegated();
        await preprocessProject(config, workspace);
        confirmBuildSource(config);
        confirmPreparedBuildSource(config);
        confirmSharedBuildInputs(config);

        if (standalone && config.execution.layout === 'shared' && config.explicitPreprocess) {
            const filename = path.join(config.currentProjectPath, '.temp', 'sketch', 'sketch.ino');

            retainSharedBuildSource(config, captureBlocklyCompileSource(config, filename));
        }

        completed = true;
    } finally {
        workspace.release();

        if (standalone) {
            finishBuildExecution(config, completed);
            retireStandalonePreprocessInputs(config);
        }
    }
}

async function preprocessProject(config, workspace) {
    const {
        currentProjectPath,
        boardModule,
        code,
        appDataPath,
        za7Path,
        devmode,
        partitionFilePath: customPartitionFilePath
    } = config;

    const developmentMode = devmode === true || devmode?.enabled === true;
    const libraryEvidence = config.recordProjectDelivery === true ? createLibraryProjectionRecorder() : undefined;
    // 1. 路径准备
    const isAilyCode = ailyCodeProject.isAilyCodeProjectRoot(currentProjectPath);

    const tempPath = isAilyCode
        ? ailyCodeProject.resolveCompileWorkspacePath(currentProjectPath)
        : path.join(currentProjectPath, '.temp');

    const buildPath = path.join(currentProjectPath, '.build');
    const sketchPath = isAilyCode ? tempPath : path.join(tempPath, 'sketch');
    const sketchFilePath = path.join(sketchPath, 'sketch.ino');

    const compileSourcePath = isAilyCode
        ? ailyCodeProject.resolveCompileSourcePath(currentProjectPath)
        : sketchFilePath;

    const localLibrariesPath = isAilyCode
        ? ailyCodeProject.resolveLibrariesPath(currentProjectPath)
        : null;

    const librariesPath = path.join(tempPath, 'libraries');

    const preprocessCachePath = isAilyCode
        ? ailyCodeProject.resolvePreprocessResultPath(currentProjectPath)
        : path.join(tempPath, 'preprocess.json');
    
    const resources = resolvePlatformResourceRoots(appDataPath);
    const { compilerPath, sdkPath, toolsPath, readOnly: readOnlyResources } = resources;
    // 2. 读取项目信息
    const projectPackageJsonPath = path.join(currentProjectPath, 'package.json');

    if (!fs.existsSync(projectPackageJsonPath)) {
        throw new Error(`未找到项目包文件: ${projectPackageJsonPath}`);
    }

    const projectPackageJson = JSON.parse(fs.readFileSync(projectPackageJsonPath, 'utf8'));

    if (config.execution?.layout === 'shared') mergeGeneratorInputs(projectPackageJson, config);
    const dependencies = projectBlocklyLibraryDependencies(projectPackageJson.dependencies || {}, currentProjectPath,
        !isAilyCode ? config.isolatedBlocklyLibraryFailures : undefined);

    const macros = projectPackageJson.macros || projectPackageJson.MACROS || (projectPackageJson.projectConfig && projectPackageJson.projectConfig.macros) || [];
    const projectConfig = { ...projectPackageJson.projectConfig };
    if (config.simulationOverrides) {
        if (config.hardwareSceneMetadata || (!config.graphSemanticRevision && !config.simulationDebug)) {
            throw new Error('Simulation board options require a simulation build.');
        }
        Object.assign(projectConfig, config.simulationOverrides);
    }
    // 3. 读取板子信息
    const boardModulePath = path.join(currentProjectPath, 'node_modules', boardModule);
    const boardJsonPath = path.join(boardModulePath, 'board.json');
    const boardPackageJsonPath = path.join(boardModulePath, 'package.json');

    if (!fs.existsSync(boardJsonPath)) {
        throw new Error(`未找到板子配置文件: ${boardJsonPath}`);
    }

    const boardJson = JSON.parse(fs.readFileSync(boardJsonPath, 'utf8'));

    if (!fs.existsSync(boardPackageJsonPath)) {
        throw new Error(`未找到板子包文件: ${boardPackageJsonPath}`);
    }

    const boardPackageJson = JSON.parse(fs.readFileSync(boardPackageJsonPath, 'utf8'));

    const testContextInputs = targetCompileContext.captureInputs([
        projectPackageJsonPath, boardJsonPath, boardPackageJsonPath,
    ], { projectManifest: projectPackageJsonPath });

    const boardDependencies = boardPackageJson.boardDependencies || {};
    let compiler = '';
    let fullCompilerPath = '';
    let fullSdkPath = '';
    const toolVersions = [];

    Object.entries(boardDependencies).forEach(([key, version]) => {
        if (key.startsWith('@aily-project/compiler-')) {
            const name = key.replace(/^@aily-project\/compiler-/, '');

            compiler = name + '@' + version;
            fullCompilerPath = resolveBoardResourceDirectory(compilerPath, 'compiler', name, version);

            toolVersions.push(compiler);
        } else if (key.startsWith('@aily-project/sdk-')) {
            const name = key.replace(/^@aily-project\/sdk-/, '');

            fullSdkPath = resolveBoardResourceDirectory(sdkPath, 'sdk', name, version);
        } else if (key.startsWith('@aily-project/tool-')) {
            let toolName = key.replace(/^@aily-project\/tool-/, '');

            if (toolName.startsWith('idf_')) {
                toolName = 'esp32-arduino-libs';
            }

            toolVersions.push(toolName + '@' + version);
        }
    });

    if (!fullCompilerPath || !fullSdkPath) {
        throw new Error('未找到编译器或SDK信息');
    }

    // 缓存文件路径
    const cacheFilePath = path.join(tempPath, 'library-cache.json');
    let libraryCache = {};

    if (fs.existsSync(cacheFilePath)) {
        try {
            libraryCache = JSON.parse(fs.readFileSync(cacheFilePath, 'utf8'));
        } catch (e) {
            // ignore
        }
    }

    // 1. 创建文件夹
    mkdirp(tempPath);

    if (!isAilyCode) mkdirp(librariesPath);

    // Cache invalidation is a workspace mutation; do it only under the owner.
    fs.rmSync(preprocessCachePath, { force: true });

    // 2. One source-preparation authority for background and actual builds.
    await prepareCompileSource(config);

    // 3. 处理库文件
    // Coder passes package-local final src roots directly to aily-builder.
    // Localized/editable libraries remain physical roots under sketch/libraries
    // and are searched last so they override npm packages with the same headers.
    const libsPath = collectDependencyLibraryPackages(
        dependencies,
        currentProjectPath,
        isAilyCode
    );

    logger.log(`开始处理 ${libsPath.length} 个库文件`);

    let copiedLibraries = [];
    let librarySearchPaths;
    let projectLibraryPaths = [];

    if (isAilyCode) {
        // Remove the obsolete projection created by older builds. New builds
        // never create .temp/lib* or copy/hard-link dependency sources.
        rm(path.join(currentProjectPath, '.temp', 'libraries'));
        rm(path.join(currentProjectPath, '.temp', 'library-cache.json'));

        librarySearchPaths = await resolveCoderLibrarySearchPaths(
            libsPath,
            currentProjectPath,
            za7Path,
            localLibrariesPath,
            libraryEvidence,
            compiler
        );

        projectLibraryPaths = librarySearchPaths;

        if (projectPackageJson.arduinoSketch === true) {
            const arduinoLibraries = ailyCodeProject.collectArduinoLibraryDirectories(currentProjectPath);

            // Arduino sketchbooks may contain symlinked library folders. Record
            // each canonical library independently, rather than rejecting links
            // merely because they leave the sketchbook's parent directory.
            if (libraryEvidence) for (const directory of arduinoLibraries) {
                for (const name of fs.readdirSync(directory)) {
                    const libraryPath = path.join(directory, name);

                    if (!fs.existsSync(libraryPath) || !fs.statSync(libraryPath).isDirectory()) continue;

                    const canonical = fs.realpathSync(libraryPath);

                    libraryEvidence.add(`arduino:${canonical}`, libraryEvidence.capture(canonical), canonical);
                }
            }

            librarySearchPaths = [...new Set([...arduinoLibraries, ...librarySearchPaths])];
        }
    } else {
        const componentLibraries = collectComponentLibraries(currentProjectPath);
        const shared = config.execution?.layout === 'shared';

        copiedLibraries = await processLibrariesParallel(
            libsPath,
            librariesPath,
            currentProjectPath,
            za7Path,
            developmentMode,
            libraryCache,
            libraryEvidence,
            shared
        );

        copiedLibraries.push(...await processComponentLibraries(componentLibraries, librariesPath, libraryEvidence, shared));

        librarySearchPaths = [librariesPath];
    }

    // 保存缓存
    if (!isAilyCode) {
        try {
            fs.writeFileSync(cacheFilePath, JSON.stringify(libraryCache, null, 2));
        } catch (e) {
            logger.warn('保存库缓存失败:', e);
        }
    }

    // 4. 清理未使用的库
    if (!isAilyCode && fs.existsSync(librariesPath)) {
        const librariesItems = fs.readdirSync(librariesPath);

        const existingFolders = librariesItems
            .filter(item => fs.statSync(path.join(librariesPath, item)).isDirectory());

        if (existingFolders.length > 0) {
            for (const folder of existingFolders) {
                const shouldKeep = copiedLibraries.some(copiedLib => {
                    return folder === copiedLib || folder.startsWith(copiedLib);
                });

                if (!shouldKeep) {
                    const folderToDelete = path.join(librariesPath, folder);

                    logger.log(`删除未使用的库文件夹: ${folder}`);

                    try {
                        rm(folderToDelete);
                    } catch (error) {
                        logger.warn(`删除文件夹 ${folder} 失败:`, error);
                    }
                }
            }
        }
    }

    // 6. 配置路径和参数
    if (!isAilyCode) {
        librarySearchPaths = prependSdkLibrarySearchPath(fullSdkPath, librarySearchPaths);
    }

    // 7. 获取编译命令
    let compilerParam = boardJson.compilerParam;

    if (!compilerParam) {
        throw new Error('未找到编译命令(compilerParam)');
    }

    let compilerParamList = compilerParam.split(' ');
    let boardType = "";

    for (let i = 0; i < compilerParamList.length; i++) {
        if (compilerParamList[i] === '-b' || compilerParamList[i] === '--board') {
            if (i + 1 < compilerParamList.length) {
                boardType = compilerParamList[i + 1];

                compilerParamList.splice(i, 2);

                break;
            }
        }

        if (compilerParamList[i] === '-v' || compilerParamList[i] === '--verbose') {
            compilerParamList.splice(i, 1);
            i--;
        }
    }

    compilerParam = compilerParamList.join(' ');

    // 8. 解析项目编译参数
    const partitionScheme = projectConfig.PartitionScheme;
    preparePartitionSource(partitionScheme, {
        currentProjectPath, sketchPath, customPartitionFilePath, boardModulePath, compileSourcePath, isAilyCode
    });
    // Imported Arduino sketches keep their source CSV convention until the user
    // explicitly selects a partition scheme in the host.
    const useBoardPartitions = boardType.split(':')[1] === 'esp32' && partitionScheme !== 'custom'
        && (projectPackageJson.arduinoSketch !== true || Boolean(partitionScheme));
    let buildProperties = '';

    if (projectConfig) {
        const buildPropertyParams = [];

        for (const [key, value] of getBoardOptionEntries(projectConfig)) {
            buildPropertyParams.push(`--board-options ${key}=${value}`);
        }

        buildProperties = buildPropertyParams.join(' ');

        if (buildProperties) {
            buildProperties = ' ' + buildProperties;
        }
    }

    if (macros) {
        let macroParams = [];

        macros.forEach(macroDef => {
            if (Array.isArray(macroDef)) {
                macroDef.forEach(macro => {
                    macroParams.push(`--build-macros ${macro}`);
                });
            } else if (typeof macroDef === 'string') {
                macroParams.push(`--build-macros ${macroDef}`);
            }
        });

        if (macroParams.length > 0) {
            buildProperties += ' ' + macroParams.join(' ');
        }
    }

    compilerParam += buildProperties;

    // 9. 同步编译器工具
    if (!readOnlyResources) await syncCompilerToolsToToolsPath(fullCompilerPath, toolsPath, compiler);

    const builderToolsPath = prepareBuilderToolsPath(appDataPath, resources, fullCompilerPath, compiler);

    // 10. 执行预编译
    logger.log('开始预编译...');

    const builderCommand = 'aily-builder';

    const pre_args = [
        'preprocess',
        // `...parseArgs(compilerParam)`,
        `"${compileSourcePath}"`,
        '--board', `"${boardType}"`,
        '--sdk-path', `"${fullSdkPath}"`,
        '--tools-path', `"${builderToolsPath}"`,
        '--build-path', `"${buildPath}"`,
        '--tool-versions', `"${toolVersions.join(',')}"`,
        '--save-result', `"${preprocessCachePath}"`
    ];
    const capabilities = (isAilyCode || projectLibraryPaths.length || useBoardPartitions)
        ? readBuilderCapabilities(builderCommand) : {};
    if (useBoardPartitions && capabilities.esp32BoardPartitions) {
        pre_args.push('--build-property', 'aily.partitions.board=true');
    } else if (useBoardPartitions && isAilyCode
        && fs.existsSync(path.join(path.dirname(compileSourcePath), 'partitions.csv'))) {
        throw new Error('当前 Aily Builder 无法使用主板预设分区并保留项目的自定义分区文件，请更新 Aily Builder 后重新编译。');
    }

    const explicitPaths = projectLibraryPaths.length && capabilities.projectLibraryPaths
        ? new Set(projectLibraryPaths) : new Set();

    for (const librarySearchPath of librarySearchPaths) {
        pre_args.push(explicitPaths.has(librarySearchPath) ? '--project-library-path' : '--libraries-path', `"${librarySearchPath}"`);
    }
    if (isAilyCode && capabilities.projectSketchSources) {
        for (const sourceRoot of ailyCodeProject.resolveProjectSourceRoots(currentProjectPath, projectPackageJson, compileSourcePath)) {
            pre_args.push('--sketch-source-root', `"${sourceRoot}"`);
        }
    }

    // 添加项目配置参数（如 UploadSpeed, FlashMode, FlashSize, PartitionScheme, PSRAM 等）
    if (projectConfig) {
        for (const [key, value] of getBoardOptionEntries(projectConfig)) {
            pre_args.push('--board-options', `${key}=${value}`);
        }
    }

    // 添加宏定义参数
    if (macros && macros.length > 0) {
        macros.forEach(macroDef => {
            if (Array.isArray(macroDef)) {
                macroDef.forEach(macro => {
                    pre_args.push('--build-macros', macro);
                });
            } else if (typeof macroDef === 'string') {
                pre_args.push('--build-macros', macroDef);
            }
        });
    }

    logger.log(`执行预编译: ${builderCommand} ${pre_args.join(' ')}`);

    // 使用同步执行预编译，确保完成后再继续
    await new Promise((resolve, reject) => {
        const preChild = spawn(builderCommand, pre_args, {
            cwd: currentProjectPath,
            shell: true,
            stdio: 'inherit',
            env: workspace.builderEnvironment('preprocess')
        });

        let spawnError;

        preChild.on('close', (code, signal) => {
            if (spawnError) { reject(spawnError); return; }

            if (signal) {
                reject(new Error(`预编译进程被信号终止: ${signal}`));

                return;
            }

            if (code !== 0) {
                reject(new Error(`预编译失败，退出码: ${code}`));

                return;
            }

            resolve();
        });

        preChild.on('error', (error) => {
            spawnError = new Error(`预编译进程错误: ${error.message}`);

            if (!preChild.pid) reject(spawnError);
        });
    });

    workspace.assertBuilderIdle();

    try {
        targetCompileContext.publishTargetCompileContext(preprocessCachePath, currentProjectPath, testContextInputs);
    } catch (error) {
        logger.warn('无法写入 C++ 测试上下文:', error.message);
    }

    if (libraryEvidence) writeLibraryProjections(config, libraryEvidence);
}

// Helpers

function mkdirp(dir) {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

function rm(pathToRemove) {
    try {
        const stats = fs.lstatSync(pathToRemove);

        fs.rmSync(pathToRemove, { recursive: true, force: true });
    } catch (e) {
        // Ignore ENOENT (file not found), rethrow others
        if (e.code !== 'ENOENT') {
            logger.warn(`删除失败 ${pathToRemove}:`, e.message);
        }
    }
}

function preparePartitionSource(partitionScheme, context) {
    if (partitionScheme === 'custom') {
        copyCustomPartitionFile(context);
    } else if (!context.isAilyCode) {
        // The Blockly sketch is derived and may outlive a partition or board switch.
        fs.rmSync(path.join(context.sketchPath, 'partitions.csv'), { force: true });
    }
}

function copyCustomPartitionFile({
    currentProjectPath,
    sketchPath,
    customPartitionFilePath,
    boardModulePath,
    compileSourcePath,
    isAilyCode
}) {
    const sourcePartitionFile = isAilyCode
        ? path.join(path.dirname(compileSourcePath), 'partitions.csv')
        : path.join(currentProjectPath, 'src', 'partitions.csv');

    const legacyPartitionFile = path.join(currentProjectPath, 'partitions.csv');

    const candidates = [
        { filePath: sourcePartitionFile, kind: 'source' },
        { filePath: legacyPartitionFile, kind: 'legacy' },
        { filePath: customPartitionFilePath, kind: 'configured' },
        // A board may ship its required custom layout (for example AI-VOX).
        // Use only the selected board's default, after every project-owned input.
        { filePath: boardModulePath && path.join(boardModulePath, 'partitions.csv'), kind: 'board' }
    ].filter(candidate => candidate.filePath && fs.existsSync(candidate.filePath));

    const selected = candidates[0];

    if (!selected) {
        throw new Error(`选择了自定义分区方案，但未找到 partitions.csv 分区文件。请将文件保存到 ${sourcePartitionFile}`);
    }

    if (selected.kind === 'legacy') {
        logger.warn(`检测到旧位置分区文件，建议迁移到 ${sourcePartitionFile}`);
    }

    const destPartitionFilePath = isAilyCode
        ? sourcePartitionFile
        : path.join(sketchPath, 'partitions.csv');

    if (path.resolve(selected.filePath) === path.resolve(destPartitionFilePath)) {
        return;
    }

    try {
        fs.copyFileSync(selected.filePath, destPartitionFilePath);
    } catch (error) {
        throw new Error(`复制分区文件失败: ${error.message}`);
    }
}

function collectDependencyLibraryPackages(projectDependencies, currentProjectPath, isAilyCode = false) {
    return collectLibraryPackages(projectDependencies, currentProjectPath, isAilyCode);
}

/**
 * Aily Coder local libraries: each immediate directory under project-root
 * components/ is one Arduino-compatible library root. Files and symlinks at
 * the components root are deliberately ignored so discovery cannot escape the
 * project-owned source tree.
 */
function collectComponentLibraries(currentProjectPath) {
    const componentsPath = path.join(currentProjectPath, 'components');

    if (!fs.existsSync(componentsPath) || !fs.statSync(componentsPath).isDirectory()) {
        return [];
    }

    return fs.readdirSync(componentsPath, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
        .map(entry => ({
            name: entry.name,
            sourcePath: path.join(componentsPath, entry.name)
        }))
        .sort((left, right) => left.name.localeCompare(right.name));
}

/** Coder uses sketch/libraries directly; these directories are already build inputs. */
function collectWorkspaceLibraries(librariesPath) {
    if (!fs.existsSync(librariesPath) || !fs.statSync(librariesPath).isDirectory()) {
        return [];
    }

    return fs.readdirSync(librariesPath, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
        .map(entry => ({
            name: entry.name,
            sourcePath: path.join(librariesPath, entry.name)
        }))
        .sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Board SDKs may ship Arduino-compatible libraries beside their core and
 * variants. aily-builder does not discover that directory from --sdk-path,
 * so pass it explicitly. Keep it first: later project/package roots retain
 * their existing override precedence.
 */

function prependSdkLibrarySearchPath(fullSdkPath, librarySearchPaths) {
    const current = Array.isArray(librarySearchPaths) ? librarySearchPaths : [];
    const sdkLibrariesPath = path.join(fullSdkPath, 'libraries');

    if (!fs.existsSync(sdkLibrariesPath) || !fs.statSync(sdkLibrariesPath).isDirectory()) {
        return current;
    }

    const sdkRoot = path.resolve(sdkLibrariesPath);

    return [
        sdkLibrariesPath,
        ...current.filter(searchPath => path.resolve(searchPath) !== sdkRoot)
    ];
}

/**
 * Materialize project-local component libraries after npm libraries so an
 * editable project copy has the same precedence as a sketchbook Arduino
 * library. Components are intentionally refreshed every build: their source
 * is local, small, and must never be hidden behind the npm library cache.
 */
async function processComponentLibraries(componentLibraries, librariesPath, evidence, shared = false) {
    const copied = [];

    for (const component of componentLibraries) {
        const targetPath = resolveLibraryTargetPath(librariesPath, component.name);

        if (!targetPath) {
            logger.warn(`忽略不安全的组件库名称: ${String(component.name)}`);

            continue;
        }

        try {
            // Fingerprinting also rejects nested links that escape the library root.
            createLibrarySourceFingerprint(component.sourcePath);
            rm(targetPath);

            const before = evidence?.capture(component.sourcePath);

            linkItem(component.sourcePath, targetPath, shared || !!evidence);

            if (evidence) evidence.add(`component:${component.name}`, before, targetPath, [], true);

            copied.push(component.name);
        } catch (error) {
            throw new Error(`组件库 ${component.name} 处理失败: ${error.message}`);
        }
    }

    return copied;
}

async function processLibrariesParallel(libsPath, librariesPath, currentProjectPath, za7Path, devmode, libraryCache, evidence, shared = false) {
    const tasks = libsPath.map(lib => processLibrary(lib, librariesPath, currentProjectPath, za7Path, devmode, libraryCache, evidence, shared));
    const results = await Promise.all(tasks);

    const failures = results.flatMap((result, index) => result.success ? [] : [
        `${typeof libsPath[index] === 'string' ? libsPath[index] : libsPath[index].packageName}: ${result.error}`
    ]);

    if (failures.length > 0) {
        throw new Error(`Library source preparation failed:\n${failures.join('\n')}`);
    }
    
    const copiedLibraries = [];

    results.forEach(result => {
        copiedLibraries.push(...result.targetNames);
    });

    return copiedLibraries;
}

async function resolveCoderLibrarySearchPaths(libsPath, currentProjectPath, za7Path, localLibrariesPath, evidence, compiler) {
    const result = [];
    const seen = new Set();

    const localizedSourceRoots = collectLocalizedCoderSourceRoots(
        localLibrariesPath,
        currentProjectPath
    );

    const append = (sourcePath, owner = 'coder-local', inputs = []) => {
        if (!sourcePath || !fs.existsSync(sourcePath)) return;

        const canonical = fs.realpathSync(sourcePath);

        if (seen.has(canonical)) return;

        // Reject escaping/cyclic links before handing a source tree to the builder.
        const source = captureLibrarySource(canonical);
        const builderPath = prepareBuilderLibraryPath(compiler, source);

        if (evidence) evidence.add(owner, source, builderPath, inputs);

        seen.add(canonical);
        result.push(builderPath);
    };

    for (const lib of libsPath) {
        const packageName = typeof lib === 'string' ? lib : lib.packageName;

        const packageRoot = typeof lib === 'string'
            ? path.join(currentProjectPath, 'node_modules', lib)
            : lib.packagePath;

        const sourcePathBase = path.join(packageRoot, 'src');
        const inputs = evidence ? [evidence.capture(path.join(packageRoot, 'package.json'))] : [];

        if (!fs.existsSync(sourcePathBase)) {
            const sourceZipPath = path.join(packageRoot, 'src.7z');

            if (!fs.existsSync(sourceZipPath)) {
                logger.warn(`库 ${packageName} 没有 src 或 src.7z，已跳过`);

                continue;
            }

            try {
                if (evidence) inputs.push(evidence.capture(sourceZipPath));

                extractLibrarySourceArchive(za7Path, sourceZipPath, sourcePathBase);
            } catch (error) {
                throw new Error(`库 ${packageName} 解压失败: ${error.message}`);
            }
        }

        const sourcePath = resolveNestedSrcPath(sourcePathBase);
        const packageOverrides = localizedSourceRoots.get(packageName);

        if (!packageOverrides?.size) {
            for (const searchRoot of coderLibraryCompileSearchRoots(sourcePath)) append(searchRoot, packageName, inputs);

            continue;
        }

        // A localized root is the editable project authority. Do not also hand
        // its npm-managed source to the builder: retaining both makes header and
        // library-name resolution depend on incidental scan order after reload.
        for (const root of coderPackageLibraryRoots(sourcePath)) {
            if (!packageOverrides.has(canonicalExistingPath(root))) {
                for (const searchRoot of coderLibraryCompileSearchRoots(root)) append(searchRoot, packageName, inputs);
            }
        }
    }

    // Local project libraries remain last so they override npm roots. Standard
    // Arduino libraries also contribute their src/ directory because that is
    // the public include and recursive compilation root.
    for (const searchRoot of coderLibraryCompileSearchRoots(localLibrariesPath)) append(searchRoot);

    return result;
}

function canonicalExistingPath(candidate) {
    try {
        return fs.realpathSync(candidate);
    } catch {
        return path.resolve(candidate);
    }
}

function collectLocalizedCoderSourceRoots(localLibrariesPath, currentProjectPath) {
    const result = new Map();

    if (!localLibrariesPath || !fs.existsSync(localLibrariesPath)) return result;

    for (const entry of fs.readdirSync(localLibrariesPath, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;

        const receiptPath = path.join(localLibrariesPath, entry.name, CODER_LOCAL_LIBRARY_RECEIPT);
        let receipt;

        try {
            receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
        } catch {
            continue;
        }

        if (receipt?.source !== 'aily-chat'
            || typeof receipt.sourcePackage !== 'string'
            || typeof receipt.sourceLibraryRoot !== 'string') {
            continue;
        }

        const sourceRoot = path.resolve(currentProjectPath, receipt.sourceLibraryRoot);

        if (!isPathWithin(path.resolve(currentProjectPath), sourceRoot)) continue;

        const roots = result.get(receipt.sourcePackage) || new Set();

        roots.add(canonicalExistingPath(sourceRoot));
        result.set(receipt.sourcePackage, roots);
    }

    return result;
}

function coderPackageLibraryRoots(sourcePath) {
    if (!fs.existsSync(sourcePath)) return [];

    const entries = fs.readdirSync(sourcePath, { withFileTypes: true })
        .filter(entry => !entry.name.startsWith('.'));

    if (entries.some(entry => !entry.isDirectory())) return [sourcePath];

    return entries.filter(entry => entry.isDirectory()).map(entry => path.join(sourcePath, entry.name));
}

function coderLibraryCompileSearchRoots(sourcePath) {
    if (!sourcePath || !fs.existsSync(sourcePath)) return [];

    const result = [sourcePath];

    for (const libraryRoot of coderPackageLibraryRoots(sourcePath)) {
        const manifestPath = path.join(libraryRoot, 'library.properties');
        const standardSourceRoot = path.join(libraryRoot, 'src');

        if (fs.existsSync(manifestPath)
            && fs.existsSync(standardSourceRoot)
            && fs.statSync(standardSourceRoot).isDirectory()) {
            result.push(standardSourceRoot);
        }
    }

    return result;
}

async function processLibrary(lib, librariesPath, currentProjectPath, za7Path, devmode, libraryCache, evidence, shared = false) {
    try {
        const packageName = typeof lib === 'string' ? lib : lib.packageName;

        const packageRoot = typeof lib === 'string'
            ? path.join(currentProjectPath, 'node_modules', lib)
            : lib.packagePath;

        const defaultPackageRoot = path.join(currentProjectPath, 'node_modules', packageName);

        const cacheKey = path.resolve(packageRoot) === path.resolve(defaultPackageRoot)
            ? packageName
            : path.relative(currentProjectPath, packageRoot).split(path.sep).join('/');

        const sourcePathBase = path.join(packageRoot, 'src');
        const inputs = evidence ? [evidence.capture(path.join(packageRoot, 'package.json'))] : [];
        // Prepare source
        let sourcePath = sourcePathBase;

        if (!fs.existsSync(sourcePath)) {
            const sourceZipPath = path.join(packageRoot, 'src.7z');

            if (fs.existsSync(sourceZipPath)) {
                try {
                    if (evidence) inputs.push(evidence.capture(sourceZipPath));

                    if (shared) sourcePath = prepareSharedLibraryArchive(za7Path, sourceZipPath, librariesPath, cacheKey);
                    else extractLibrarySourceArchive(za7Path, sourceZipPath, sourcePath);
                } catch (error) {
                    return { targetNames: [], success: false, error: `解压失败: ${error.message}` };
                }
            } else {
                return { targetNames: [], success: true }; // No src, skip
            }
        }

        sourcePath = resolveNestedSrcPath(sourcePath);

        const sourceFingerprint = createLibrarySourceFingerprint(sourcePath);
        const hasDirectFiles = hasDirectSourceFiles(sourcePath);

        const projections = hasDirectFiles
            ? [{ source: sourcePath, name: packageName.split('/').pop() }]
            : fs.readdirSync(sourcePath).filter(name => !name.startsWith('.') && fs.statSync(path.join(sourcePath, name)).isDirectory())
                .map(name => ({ source: path.join(sourcePath, name), name }));

        for (const entry of projections) {
            entry.target = resolveLibraryTargetPath(librariesPath, entry.name);

            if (!entry.target) throw new Error('Invalid library projection target.');
        }

        const cached = libraryCache[cacheKey];

        if (!evidence && !devmode && cached && (!shared || cached.shared === true)
            && isLibraryCacheValid(cached, sourceFingerprint, projections)) {
            return { targetNames: cached.targetNames, success: true };
        }

        removeCachedLibraryTargets(cached, librariesPath);

        // A final src root containing files is itself one Arduino library.
        // Only a directory-only wrapper is expanded into its immediate child roots.
        if (evidence) for (const entry of projections) {
            // Remove old hard links before taking file-state evidence; strict builds copy bytes.
            rm(entry.target);

            entry.before = evidence.capture(entry.source);
        }

        let result;

        if (hasDirectFiles) {
            result = await processLibraryWithHeaders(packageName, sourcePath, librariesPath, shared || !!evidence);
        } else {
            result = await processLibraryDirectories(packageName, sourcePath, librariesPath, shared || !!evidence);
        }

        if (result.success) {
            if (evidence) for (const entry of projections) evidence.add(packageName, entry.before, entry.target, inputs);

            libraryCache[cacheKey] = {
                schemaVersion: LIBRARY_CACHE_SCHEMA_VERSION,
                ...(shared ? { shared: true } : {}),
                sourceFingerprint,
                hasHeaderFiles: hasDirectFiles,
                targetNames: result.targetNames
            };
        }

        return result;
    } catch (error) {
        return { targetNames: [], success: false, error: error.message };
    }
}

function prepareSharedLibraryArchive(za7Path, sourceZipPath, librariesPath, cacheKey) {
    const archiveRoot = path.join(path.dirname(librariesPath), 'library-archives');
    const fingerprint = createLibrarySourceFingerprint(sourceZipPath);
    const cacheKeyHash = crypto.createHash('sha256').update(cacheKey).digest('hex');
    const archive = path.join(archiveRoot, cacheKeyHash.slice(0, 20));

    for (const directory of [archiveRoot, archive]) {
        fs.mkdirSync(directory, { recursive: true });

        if (fs.realpathSync(directory) !== directory) throw new Error('Library archive cache must be project-owned.');
    }

    const target = path.join(archive, 'src');
    const proofPath = path.join(archive, 'proof.json');
    const proofStat = fs.lstatSync(proofPath, { throwIfNoEntry: false });

    if (proofStat && (!proofStat.isFile() || proofStat.nlink !== 1 || proofStat.size > 512)) {
        throw new Error('Invalid library archive cache receipt.');
    }

    let proof;

    try { if (proofStat) proof = JSON.parse(fs.readFileSync(proofPath, 'utf8')); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }

    const targetStat = fs.lstatSync(target, { throwIfNoEntry: false });

    if (targetStat) {
        if (!targetStat.isDirectory() || fs.realpathSync(target) !== target) {
            throw new Error('Library source archive cache must be project-owned.');
        }

        if (proof?.cacheKeyHash === cacheKeyHash && proof.archiveFingerprint === fingerprint
            && proof.sourceFingerprint === createLibrarySourceFingerprint(target)) return target;

        fs.rmSync(target, { recursive: true, force: true });
    }

    if (proofStat) fs.unlinkSync(proofPath);

    extractLibrarySourceArchive(za7Path, sourceZipPath, target);

    if (createLibrarySourceFingerprint(sourceZipPath) !== fingerprint) {
        if (fs.realpathSync(target) === target) fs.rmSync(target, { recursive: true, force: true });

        throw new Error('Library archive changed during shared build preparation.');
    }

    if (fs.realpathSync(target) !== target) throw new Error('Library source archive cache must be project-owned.');

    fs.writeFileSync(proofPath, JSON.stringify({ cacheKeyHash, archiveFingerprint: fingerprint,
        sourceFingerprint: createLibrarySourceFingerprint(target) }), { flag: 'wx' });

    return target;
}

function extractLibrarySourceArchive(za7Path, sourceZipPath, sourcePath) {
    const job = prepareLibraryExtraction(sourceZipPath, sourcePath);
    try {
        execFileSync(za7Path, job.args);
        job.publish();
    } finally { job.cleanup(); }
}

async function extractLibrarySourceArchiveAsync(za7Path, sourceZipPath, sourcePath) {
    const job = prepareLibraryExtraction(sourceZipPath, sourcePath);
    try {
        await require('node:util').promisify(execFile)(za7Path, job.args, { windowsHide: true });
        job.publish();
    } finally { job.cleanup(); }
}

function prepareLibraryExtraction(sourceZipPath, sourcePath) {
    // Windows can read a linked package while mkdir below its junction fails.
    // Keep the logical inputs bound, but create and publish within the same
    // canonical package directory instead of traversing the alias for writes.
    const packagePath = path.dirname(sourcePath);
    const physicalPackagePath = fs.realpathSync(packagePath);
    const physicalArchivePath = fs.realpathSync(sourceZipPath);
    const packageIdentity = fs.statSync(physicalPackagePath, { bigint: true });
    const archiveIdentity = fs.statSync(physicalArchivePath, { bigint: true });
    const sameFile = (before, after) => before.dev === after.dev && before.ino === after.ino;

    const assertInputsUnchanged = () => {
        const currentPackage = fs.statSync(physicalPackagePath, { bigint: true });
        const currentArchive = fs.statSync(physicalArchivePath, { bigint: true });

        if (fs.realpathSync(packagePath) !== physicalPackagePath
            || fs.realpathSync(sourceZipPath) !== physicalArchivePath
            || !sameFile(packageIdentity, currentPackage)
            || !sameFile(archiveIdentity, currentArchive)
            || archiveIdentity.size !== currentArchive.size
            || archiveIdentity.mtimeNs !== currentArchive.mtimeNs
            || archiveIdentity.ctimeNs !== currentArchive.ctimeNs) {
            throw new Error('Library package inputs changed during source extraction.');
        }
    };

    const physicalSourcePath = path.join(physicalPackagePath, path.basename(sourcePath));
    const extractPath = fs.mkdtempSync(path.join(physicalPackagePath, '.src-extract-'));
    const extractIdentity = fs.lstatSync(extractPath, { bigint: true });

    const publish = () => {
        assertInputsUnchanged();

        // A concurrent producer owns a newly appeared src; never remove it.
        if (fs.existsSync(physicalSourcePath)) {
            throw new Error('Library source destination appeared during archive extraction.');
        }

        normalizeExtractedSourceDirectory(extractPath, physicalSourcePath);
    };
    const cleanup = () => {
        // Cleanup only this extraction directory, not a rebound alias/entry.
        if (fs.existsSync(extractPath)
            && sameFile(extractIdentity, fs.lstatSync(extractPath, { bigint: true }))) rm(extractPath);
    };
    try {
        assertInputsUnchanged();
        return { args: ['x', physicalArchivePath, `-o${extractPath}`, '-y'], publish, cleanup };
    } catch (error) { cleanup(); throw error; }
}

function normalizeExtractedSourceDirectory(extractPath, sourcePath) {
    const extractedItems = fs.readdirSync(extractPath).filter(item => !item.startsWith('.'));
    const nestedSourcePath = path.join(extractPath, 'src');

    const extractedSourcePath = extractedItems.length === 1 && extractedItems[0] === 'src' && fs.statSync(nestedSourcePath).isDirectory()
        ? nestedSourcePath
        : extractPath;

    if (!fs.readdirSync(extractedSourcePath).filter(item => !item.startsWith('.')).length) {
        throw new Error('Library source archive is empty.');
    }

    if (fs.existsSync(sourcePath)) {
        throw new Error('Library source destination appeared during archive extraction.');
    }

    fs.renameSync(extractedSourcePath, sourcePath);
}

function isPathWithin(rootPath, candidatePath) {
    const relativePath = path.relative(rootPath, candidatePath);

    return relativePath === ''
        || (!relativePath.startsWith(`..${path.sep}`) && relativePath !== '..' && !path.isAbsolute(relativePath));
}

function isLibraryCacheValid(cached, sourceFingerprint, projections) {
    return cached.schemaVersion === LIBRARY_CACHE_SCHEMA_VERSION
        && cached.sourceFingerprint === sourceFingerprint
        && Array.isArray(cached.targetNames)
        && cached.targetNames.length === projections.length

        && projections.every(entry => {
            if (!cached.targetNames.includes(entry.name)) return false;

            try {
                return createLibrarySourceFingerprint(entry.source) === createLibrarySourceFingerprint(entry.target);
            } catch {
                return false;
            }
        });
}

function removeCachedLibraryTargets(cached, librariesPath) {
    if (!Array.isArray(cached?.targetNames)) return;

    for (const targetName of cached.targetNames) {
        const targetPath = resolveLibraryTargetPath(librariesPath, targetName);

        if (!targetPath) {
            logger.warn(`忽略不安全的库缓存目标: ${String(targetName)}`);

            continue;
        }

        rm(targetPath);
    }
}

function resolveLibraryTargetPath(librariesPath, targetName) {
    if (typeof targetName !== 'string'
        || !targetName
        || targetName === '.'
        || targetName === '..'
        || path.basename(targetName) !== targetName) {
        return null;
    }

    const librariesRoot = path.resolve(librariesPath);

    if (fs.existsSync(librariesRoot) && fs.lstatSync(librariesRoot).isSymbolicLink()) {
        throw new Error('Library projection root must not be a symlink/junction.');
    }

    const targetPath = path.resolve(librariesRoot, targetName);

    if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isSymbolicLink()) {
        throw new Error('Library projection target must not be a symlink/junction.');
    }

    return isPathWithin(librariesRoot, targetPath) ? targetPath : null;
}

function resolveNestedSrcPath(sourcePath) {
    if (!fs.existsSync(sourcePath)) return sourcePath;

    try {
        let items = fs.readdirSync(sourcePath).filter(item => !item.startsWith('.'));

        while (items.length === 1 && items[0] === 'src') {
            const nested = path.join(sourcePath, 'src');

            if (fs.statSync(nested).isDirectory()) {
                sourcePath = nested;
                items = fs.readdirSync(sourcePath).filter(item => !item.startsWith('.'));

                continue;
            }

            break;
        }
    } catch (e) {}

    return sourcePath;
}

function hasDirectSourceFiles(sourcePath) {
    if (!fs.existsSync(sourcePath)) return false;

    try {
        return fs.readdirSync(sourcePath, { withFileTypes: true })
            .some(entry => !entry.name.startsWith('.') && entry.isFile());
    } catch {
        return false;
    }
}

async function processLibraryWithHeaders(lib, sourcePath, librariesPath, copyOnly = false) {
    const targetName = lib.split('/').pop();
    const targetPath = path.join(librariesPath, targetName);

    rm(targetPath);

    try {
        linkItem(sourcePath, targetPath, copyOnly);

        return { targetNames: [targetName], success: true };
    } catch (e) {
        return { targetNames: [], success: false, error: e.message };
    }
}

async function processLibraryDirectories(lib, sourcePath, librariesPath, copyOnly = false) {
    const targetNames = [];

    if (!fs.existsSync(sourcePath)) return { targetNames: [], success: true };

    const items = fs.readdirSync(sourcePath);

    for (const item of items) {
        if (item.startsWith('.')) continue;

        const fullSourcePath = path.join(sourcePath, item);

        if (fs.statSync(fullSourcePath).isDirectory()) {
            const targetPath = path.join(librariesPath, item);
            
            rm(targetPath);
            linkItem(fullSourcePath, targetPath, copyOnly);
            targetNames.push(item);
        }
    }

    return { targetNames, success: true };
}

function linkItem(src, dest, copyOnly = false) {
    const stat = fs.statSync(src);

    if (stat.isDirectory()) {
        if (!fs.existsSync(dest)) {
            fs.mkdirSync(dest, { recursive: true });
        }

        const items = fs.readdirSync(src);

        for (const item of items) {
            linkItem(path.join(src, item), path.join(dest, item), copyOnly);
        }
    } else {
        if (fs.existsSync(dest)) {
            fs.unlinkSync(dest);
        }

        if (copyOnly) { fs.copyFileSync(src, dest); return; }

        try {
            fs.linkSync(src, dest);
        } catch (e) {
            // Fallback to copy if hard link fails (e.g. cross-device)
            fs.copyFileSync(src, dest);
        }
    }
}

async function syncCompilerToolsToToolsPath(compilerPath, toolsPath, compilerDirName) {
    if (!fs.existsSync(compilerPath)) return;

    const relative = path.relative(toolsPath, compilerPath);

    if (!relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) return;

    mkdirp(toolsPath);
    
    const targetCompilerPath = path.join(toolsPath, compilerDirName);
    
    if (fs.existsSync(targetCompilerPath)) return;
    
    try {
        linkItem(compilerPath, targetCompilerPath);
    } catch (e) {
        logger.warn('Failed to link compiler:', e);
    }
}

if (require.main === module) {
    main().catch(e => {
        exitWithFatalError(e);
    });
}

module.exports = {
    copyCustomPartitionFile,
    preparePartitionSource,
    collectComponentLibraries,
    collectDependencyLibraryPackages,
    collectWorkspaceLibraries,
    collectLibraryPackages,
    createLibrarySourceFingerprint,
    extractLibrarySourceArchive,
    extractLibrarySourceArchiveAsync,
    isCompilableLibraryPackage,
    normalizeExtractedSourceDirectory,
    processComponentLibraries,
    processLibrariesParallel,
    prependSdkLibrarySearchPath,
    resolveCoderLibrarySearchPaths,
};
