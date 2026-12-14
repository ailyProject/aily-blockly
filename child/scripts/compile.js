const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ailyCodeProject = require('./aily-code-project');
const { runCompilePreprocess } = require('./compile-preprocess');
const { readBuilderCapabilities } = require('./builder-capabilities');
const { authorizeSimulationTransportProfile } = require('./simulation-transport-profile');
const { readLibraryProjections } = require('./library-source-evidence');
const { captureProjectSources, confirmProjectSources, invalidateBuildDelivery, publishBuildDelivery, reportBuildDelivery } = require('./compile-delivery');
const { acquireBuildWorkspace } = require('./build-workspace-lease');
const { readBuildRequest } = require('./build-request');
const { confirmBuildSource, confirmPreparedBuildSource } = require('./build-source-capture');
const { builderArchiveOptions, compileWithArchiveRecovery } = require('./builder-archive-recovery');
const { captureBlocklyUploadInputs, publishBlocklyUploadState, invalidateBlocklyUploadState, materializeEspSrModel } = require('./blockly-upload-state');
const { captureCoderUploadInputs, publishCoderUploadState, invalidateCoderUploadState } = require('./coder-upload-state');

const { recordFor, startBuildExecution, finishBuildExecution, validateSharedBuildLaunch,
    confirmSharedBuildInputs, assertSharedBuildSupervisor, settleUnstartedSharedBuild, retainSharedBuildSource,
    captureSimulationBuildArtifact } = require('./build-execution-workspace');

const { captureBlocklyCompileSource } = require('./compile-source');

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

function exitWithFatalError(error) {
    writeProjectInputDifference(error);
    logger.error(`[ERROR] ${formatFatalError(error)}`);
    process.exit(1);
}

/** Failure-only diagnostics, not build acceptance. Keep them out of stdout,
 * stderr and user-facing error messages. A failed write must not hide the cause. */
function writeProjectInputDifference(error) {
    if (error?.code !== 'PROJECT_INPUTS_CHANGED' || !error.projectInputDifferences
        || typeof error.projectInputDiagnosticRoot !== 'string') return;

    let temporary, stillOwned;

    try {
        const root = error.projectInputDiagnosticRoot;
        const rootIdentity = fs.lstatSync(root);

        if (!rootIdentity.isDirectory() || rootIdentity.isSymbolicLink() || fs.realpathSync(root) !== root) return;

        const directory = path.join(root, '.build'), identity = fs.lstatSync(directory);

        if (!identity.isDirectory() || identity.isSymbolicLink() || fs.realpathSync(directory) !== directory) return;

        stillOwned = () => {
            const currentRoot = fs.lstatSync(root), current = fs.lstatSync(directory);

            return currentRoot.isDirectory() && !currentRoot.isSymbolicLink()
                && rootIdentity.dev === currentRoot.dev && rootIdentity.ino === currentRoot.ino
                && fs.realpathSync(root) === root && current.isDirectory() && !current.isSymbolicLink()
                && identity.dev === current.dev && identity.ino === current.ino
                && fs.realpathSync(directory) === directory;
        };

        const destination = path.join(directory, 'aily-project-input-difference.json');

        const safeDestination = () => {
            if (!fs.existsSync(destination)) return true;

            const existing = fs.lstatSync(destination);

            return existing.isFile() && !existing.isSymbolicLink() && existing.nlink === 1;
        };

        if (!safeDestination()) return;

        const text = JSON.stringify(error.projectInputDifferences, null, 2) + '\n';

        if (Buffer.byteLength(text) > 32 * 1024) return;

        temporary = `${destination}.${process.pid}.${crypto.randomUUID()}.tmp`;

        fs.writeFileSync(temporary, text, { flag: 'wx' });

        if (!stillOwned() || !safeDestination()) return;

        fs.renameSync(temporary, destination);

        temporary = undefined;
    } catch { /* Preserve the original error even when finite diagnostics fail. */ }

    finally {
        if (temporary) { try { if (stillOwned?.()) fs.unlinkSync(temporary); } catch { /* Best effort for this owned temporary only. */ } }
    }
}

function isDevelopmentEnvironment() {
    return process.env.DEV === 'true' || process.env.DEV === '1';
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
        logger.error('Usage: node compile.js <config-path>');
        process.exit(1);
    }

    let config;

    try {
        config = readBuildRequest(configPath);

        if (config.execution?.layout === 'shared') {
            config = validateSharedBuildLaunch(configPath, config.currentProjectPath, 'compile');

            assertSharedBuildSupervisor(config);
        }
    } catch (error) {
        logger.error('Failed to read config file:', error);
        process.exit(1);
    }

    const {
        currentProjectPath,
        boardModule,
        code
    } = config;

    // 辅助函数：递归创建目录
    function mkdirp(dir) {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    let workspace;

    try {
        if (config.execution) recordFor(config);

        workspace = acquireBuildWorkspace(currentProjectPath, 'compile');

        startBuildExecution(config, workspace);

        const isAilyCode = ailyCodeProject.isAilyCodeProjectRoot(currentProjectPath);

        if (isAilyCode) invalidateCoderUploadState(currentProjectPath);

        confirmBuildSource(config);
        confirmSharedBuildInputs(config);
        invalidateBuildDelivery(currentProjectPath);

        const builderCommand = 'aily-builder';
        const capabilities = readBuilderCapabilities(builderCommand);
        const hardwareSceneSupported = capabilities.artifact && capabilities.graph && capabilities.workspace
            && (capabilities.inputs || capabilities.verification);
        const recordDelivery = config.recordProjectDelivery === true && (!config.hardwareSceneMetadata || hardwareSceneSupported);
        const projectSnapshot = recordDelivery ? captureProjectSources(config) : null;

        // 1. 路径准备（Coder 编译入口见 package.json.entry，产物输出到 .aily/build/<framework>）
        if (!isAilyCode) invalidateBlocklyUploadState(currentProjectPath);

        const tempPath = isAilyCode
            ? ailyCodeProject.resolveCompileWorkspacePath(currentProjectPath)
            : path.join(currentProjectPath, '.temp');

        const buildPath = path.join(currentProjectPath, '.build');

        const blockSourceMapPath = path.join(
            buildPath,
            'aily-block-source-map.json'
        );

        const builderCompileReportPath = path.join(
            buildPath,
            'aily-builder-compile-report.json'
        );

        const sketchPath = isAilyCode ? tempPath : path.join(tempPath, 'sketch');
        const sketchFilePath = path.join(sketchPath, 'sketch.ino');

        const compileSourcePath = isAilyCode
            ? ailyCodeProject.resolveCompileSourcePath(currentProjectPath)
            : sketchFilePath;

        const preprocessCachePath = isAilyCode
            ? ailyCodeProject.resolvePreprocessResultPath(currentProjectPath)
            : path.join(tempPath, 'preprocess.json');

        let frameworkOutputDir = null;

        if (isAilyCode) {
            frameworkOutputDir = ailyCodeProject.resolveFrameworkBuildDir(currentProjectPath);
        }

        // Preprocessing exclusively owns source preparation; do not duplicate it here.
        mkdirp(tempPath);
        // Never let a previous build's Blockly mapping survive a source change.
        // The Builder independently verifies all source metadata before adding
        // this file to the simulation Artifact.
        fs.rmSync(blockSourceMapPath, { force: true });
        fs.rmSync(builderCompileReportPath, { force: true });

        if (!isAilyCode && Array.isArray(config.blockSourceMappings)) {
            mkdirp(buildPath);

            const sourceBytes = Buffer.from(code, 'utf8');

            const sourceMap = {
                schemaVersion: 1,
                kind: 'aily-block-source-map',
                source: {
                    path: path.basename(sketchFilePath),
                    sizeBytes: sourceBytes.length,
                    sha256: crypto
                        .createHash('sha256')
                        .update(sourceBytes)
                        .digest('hex')
                },
                mappings: normalizeBlockSourceMappings(
                    config.blockSourceMappings
                )
            };

            fs.writeFileSync(
                blockSourceMapPath,
                `${JSON.stringify(sourceMap, null, 2)}\n`,
                'utf8'
            );
        }

        // 输出目录就绪（upload / getBuildPath 与此一致）
        if (frameworkOutputDir) {
            mkdirp(frameworkOutputDir);
        }

        // A saved file can belong to the pre-edit workspace. Derive dependencies
        // from this frozen compile input, not the existence of a background cache.
        await runCompilePreprocess(config, tempPath, preprocessCachePath, undefined, workspace.childEnvironment());
        workspace.assertOwned();
        confirmBuildSource(config);
        confirmSharedBuildInputs(config);

        const preparedSnapshot = confirmPreparedBuildSource(config);

        if (projectSnapshot) confirmProjectSources(projectSnapshot, config, 'before-target-compile');

        const materializedSource = !isAilyCode ? captureBlocklyCompileSource(config, compileSourcePath) : undefined;

        if (materializedSource) retainSharedBuildSource(config, materializedSource);

        const librarySnapshot = projectSnapshot ? readLibraryProjections(config) : undefined;
        const uploadInputs = isAilyCode ? captureCoderUploadInputs(config) : captureBlocklyUploadInputs(config);
        // 3. 读取板子信息获取boardType
        const boardModulePath = path.join(currentProjectPath, 'node_modules', boardModule);
        const boardJsonPath = path.join(boardModulePath, 'board.json');

        if (!fs.existsSync(boardJsonPath)) {
            throw new Error(`未找到板子配置文件: ${boardJsonPath}`);
        }

        const boardJson = JSON.parse(fs.readFileSync(boardJsonPath, 'utf8'));
        // 4. 获取编译命令中的boardType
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

                    break;
                }
            }
        }

        if (!boardType) {
            throw new Error('未找到板子类型(boardType)');
        }

        // 5. 执行编译
        let args = [
            'compile',
            `"${compileSourcePath}"`,
            '--board', `"${boardType}"`,
            '--build-path', `"${buildPath}"`,
            '--preprocess-result', `"${preprocessCachePath}"`,
        ];

        let simulatorArtifactRequested = config.graphSemanticRevision !== undefined && (!config.hardwareSceneMetadata || hardwareSceneSupported);
        const simulatorDebugRequested = (simulatorArtifactRequested && !config.hardwareSceneMetadata) || config.simulationDebug === true;
        if (simulatorDebugRequested && config.simulationWifiRestriction) {
            const { dependencies } = JSON.parse(fs.readFileSync(preprocessCachePath, 'utf8'));
            if (dependencies.some(item => item.type === 'library' && item.name === 'WiFi')) {
                throw Object.assign(new Error('依赖分析已选择 WiFi。\n' + config.simulationWifiRestriction), { code: 'SIMULATION_CONFIGURATION_UNSUPPORTED' });
            }
        }

        if (simulatorArtifactRequested && config.hardwareSceneMetadata && boardType.startsWith('esp32:')) {
            const { dependencies } = JSON.parse(fs.readFileSync(preprocessCachePath, 'utf8'));
            const providerLibraries = ['WiFi', 'BLE', 'BluetoothSerial', 'NimBLE-Arduino'];
            if (dependencies.some(item => item.type === 'library' && providerLibraries.includes(item.name))) {
                simulatorArtifactRequested = false;
            }
        }
        const recordBuildInputs = projectSnapshot !== null || config.recordBuildInputs === true;
        const simulationTransport = await authorizeSimulationTransportProfile(config, preprocessCachePath, boardType);

        if (simulationTransport && (!recordBuildInputs || !capabilities.artifact || !capabilities.debug
            || capabilities.simulationTransportProfile !== simulationTransport.profile)) {
            throw new Error('Current Builder does not support the host-authorized simulation compilation profile; upgrade it before simulating.');
        }

        if (recordBuildInputs && (!capabilities.artifact || !(capabilities.inputs || capabilities.verification) || !capabilities.workspace)) {
            throw new Error('Current Builder cannot record build-graph facts with workspace ownership; upgrade it before requesting project delivery.');
        }

        if (simulatorArtifactRequested && !config.hardwareSceneMetadata && (!capabilities.artifact || !capabilities.graph || !capabilities.debug)) {
            throw new Error('Current Builder does not support Scene-bound simulation debug artifacts; upgrade it before simulating.');
        }

        if (simulatorDebugRequested && (!capabilities.artifact || !capabilities.debug)) {
            throw new Error('Current Builder does not support headless simulation debug artifacts; upgrade it before simulating.');
        }

        if (capabilities.artifact && (simulatorDebugRequested || recordBuildInputs)) {
            args.push(
                '--emit-artifact-manifest',
                `"${path.join(buildPath, 'aily-artifact-manifest.json')}"`
            );

            if (simulatorDebugRequested) args.push('--simulation-debug');

            if (simulatorArtifactRequested) {
                if (!/^[a-f0-9]{64}$/.test(config.graphSemanticRevision)) {
                    throw new Error('graphSemanticRevision 必须是小写 SHA-256。');
                }

                if (!capabilities.graph) {
                    throw new Error(
                        '当前 aily-builder 不支持 Scene graph provenance，'
                        + '不能生成可替换的仿真 Artifact。'
                    );
                }

                args.push(
                    '--graph-semantic-revision',
                    config.graphSemanticRevision
                );

                if (config.sourceDocumentSchemaVersion !== undefined) {
                    if (
                        config.sourceDocumentSchemaVersion !== 1
                        && config.sourceDocumentSchemaVersion !== 2
                    ) {
                        throw new Error(
                            'sourceDocumentSchemaVersion 必须是 1 或 2。'
                        );
                    }

                    args.push(
                        '--scene-document-schema-version',
                        String(config.sourceDocumentSchemaVersion)
                    );
                }

                for (const [configKey, option] of [
                    ['sceneGpioDirectionsPath', '--scene-gpio-directions'],
                    ['sceneGpioPullsPath', '--scene-gpio-pulls']
                ]) {
                    const metadataPath = config[configKey];

                    if (metadataPath === undefined) {
                        continue;
                    }

                    if (
                        typeof metadataPath !== 'string'
                        || metadataPath.trim().length === 0
                        || !path.isAbsolute(metadataPath)
                    ) {
                        throw new Error(`${configKey} must be an absolute path.`);
                    }

                    args.push(option, `"${metadataPath}"`);
                }
            }
        }

        if (recordBuildInputs) args.push('--record-build-inputs');
        if (simulationTransport) args.push('--simulation-transport-profile', simulationTransport.profile);

        const archive = builderArchiveOptions({
            execution: config.execution,
            projectPath: currentProjectPath,
            recordsProjectDelivery: !!projectSnapshot,
            isAilyCode,
            verifiedLocalArchiveCache: capabilities.verifiedLocalArchiveCache,
            generateLegacy: isDevelopmentEnvironment() || process.env.AILY_E2E === '1'
        });

        args.push(...archive.args);

        /** @type {{ cwd: string, shell: boolean, stdio: string[], env?: NodeJS.ProcessEnv }} */
        const spawnOpts = {
            cwd: currentProjectPath,
            shell: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...workspace.builderEnvironment('compile'), ...archive.env }
        };

        if (frameworkOutputDir) {
            spawnOpts.env = {
                ...spawnOpts.env,
                AILY_BUILDER_BUILD_PATH: frameworkOutputDir
            };
        }

        logger.log(`执行编译: ${builderCommand} ${args.join(' ')}`);

        const startedAt = new Date();

        if (materializedSource) captureBlocklyCompileSource(config, compileSourcePath, materializedSource);

        const attempt = await compileWithArchiveRecovery(builderCommand, args, spawnOpts, () => {
            workspace.assertOwned(); workspace.assertBuilderIdle();
            confirmBuildSource(config);
            confirmSharedBuildInputs(config);
            confirmPreparedBuildSource(config, preparedSnapshot);
            simulationTransport?.assertCurrent();

            if (materializedSource) captureBlocklyCompileSource(config, compileSourcePath, materializedSource);
            if (projectSnapshot) confirmProjectSources(projectSnapshot, config);
        });

        const { exitCode, signal, spawnError, output } = attempt;

        args = attempt.args;

        workspace.assertBuilderIdle();

        let deliveryError = null;

        try {
            if (materializedSource) captureBlocklyCompileSource(config, compileSourcePath, materializedSource);
            if (spawnError || signal || exitCode !== 0) invalidateBuildDelivery(currentProjectPath);
            else {
                confirmBuildSource(config);
                confirmSharedBuildInputs(config);
                materializeEspSrModel(preprocessCachePath, buildPath, { shared: config.execution?.layout === 'shared' });
                confirmPreparedBuildSource(config, preparedSnapshot);

                if (simulationTransport) await simulationTransport.confirm();

                if (projectSnapshot) {
                    const receipt = publishBuildDelivery(config, projectSnapshot, compileSourcePath, boardType, librarySnapshot, workspace.buildId);

                    await reportBuildDelivery(config, receipt);
                }

                if (!isAilyCode) publishBlocklyUploadState(config, uploadInputs);
            }
        } catch (error) {
            deliveryError = error;

            invalidateBuildDelivery(currentProjectPath);

            if (!isAilyCode) invalidateBlocklyUploadState(currentProjectPath);

            output.push(`\n[BUILD_DELIVERY_ERROR] ${formatFatalError(error)}\n`);
        }

        writeBuilderCompileReport(
            builderCompileReportPath,
            buildBuilderCompileReport({
                status: !spawnError && !signal && !deliveryError && exitCode === 0
                    ? 'passed'
                    : 'failed',
                builderCommand,
                buildId: workspace.buildId,
                args,
                code: exitCode,
                signal,
                spawnError: spawnError || deliveryError,
                startedAt,
                archiveRecovery: attempt.archiveRecovery,
                output: output.join('')
            })
        );

        if (spawnError || deliveryError) {
            throw spawnError || deliveryError;
        }

        if (signal) {
            throw new Error(`编译进程被信号终止: ${signal}`);
        }

        if (exitCode !== 0) {
            const partitionError = output.join('').match(/ESP32_PARTITION_FLASH_CAPACITY: ([^\r\n\x1b]+)/)?.[1];
            if (partitionError) throw new Error(`分区方案超出当前 Flash 容量，请调整闪存大小或分区方案。 ${partitionError}`);
            throw new Error(`编译进程异常退出，退出码: ${exitCode}`);
        }

        if (isAilyCode && !config.simulationOverrides) publishCoderUploadState(config, uploadInputs);

        logger.log('编译完成');
    } catch (error) {
        writeProjectInputDifference(error);
        logger.error(`[ERROR] ${error.message}`);

        if (!workspace && config.execution?.layout === 'shared') {
            settleUnstartedSharedBuild(currentProjectPath, config.execution, error);
        }

        process.exitCode = 1;
    } finally {
        // Only the acquiring host releases, after preprocess/compiler close and
        // delivery/report completion. A rejected contender never owns cleanup.
        let simulationArtifact, artifactError;
        try {
            if (config.execution?.simulation && workspace && process.exitCode !== 1) {
                simulationArtifact = captureSimulationBuildArtifact(config, workspace);
            }
        } catch (error) {
            artifactError = error;
            process.exitCode = 1;
        }

        try {
            if (workspace) workspace.release();
        } catch (error) {
            finishBuildExecution(config, false);

            throw error;
        }

        if (workspace || config.execution?.layout !== 'shared') {
            finishBuildExecution(config, !!workspace && process.exitCode !== 1, simulationArtifact);
        }
        if (artifactError) throw artifactError;
    }
}

function buildBuilderCompileReport({
    status,
    builderCommand,
    buildId,
    args,
    code,
    signal,
    spawnError,
    startedAt,
    archiveRecovery,
    output
}) {
    const completedAt = new Date();

    const normalizedOutput = output.replace(
        /\u001b\[[0-9;]*m/g,
        ''
    );

    const cacheLines = normalizedOutput
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.includes('[ARCHIVE_CLOUD_CACHE]'))
        .slice(-200);

    const restoreMatch = normalizedOutput.match(
        /\[ARCHIVE_CLOUD_CACHE\]\s+local hits=(\d+)\s+remote hits=(\d+)\s+misses=(\d+)/
    );

    const storeMatch = normalizedOutput.match(
        /\[ARCHIVE_CLOUD_CACHE\]\s+stored archives=(\d+)\s+skipped=(\d+)\s+size=([^\r\n]+)/
    );

    const scheduledMatch = normalizedOutput.match(
        /\[ARCHIVE_CLOUD_CACHE\]\s+scheduled remote downloads=(\d+)/
    );

    return {
        schemaVersion: 1,
        kind: 'aily-builder-compile-report',
        buildId,
        status,
        startedAt: startedAt.toISOString(),
        completedAt: completedAt.toISOString(),
        durationMs: completedAt.getTime() - startedAt.getTime(),
        builder: {
            command: builderCommand,
            args
        },
        exit: {
            code,
            signal: signal || null,
            error: spawnError ? formatFatalError(spawnError) : null
        },
        ...(archiveRecovery ? { archiveRecovery } : {}),
        archiveCloudCache: {
            observed: cacheLines.length > 0,
            localHits: restoreMatch ? Number(restoreMatch[1]) : null,
            remoteHits: restoreMatch ? Number(restoreMatch[2]) : null,
            misses: restoreMatch ? Number(restoreMatch[3]) : null,
            scheduledRemoteDownloads: scheduledMatch
                ? Number(scheduledMatch[1])
                : 0,
            storedArchives: storeMatch ? Number(storeMatch[1]) : null,
            skippedArchives: storeMatch ? Number(storeMatch[2]) : null,
            storedSize: storeMatch ? storeMatch[3].trim() : null,
            lines: cacheLines
        }
    };
}

function writeBuilderCompileReport(filePath, report) {
    try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });

        const temporaryPath = `${filePath}.${process.pid}.tmp`;

        fs.writeFileSync(
            temporaryPath,
            `${JSON.stringify(report, null, 2)}\n`,
            'utf8'
        );

        fs.rmSync(filePath, { force: true });
        fs.renameSync(temporaryPath, filePath);
    } catch (error) {
        logger.warn(
            `Failed to write Builder compile report ${filePath}: `
            + formatFatalError(error)
        );
    }
}

function normalizeBlockSourceMappings(value) {
    return value
        .filter((mapping) => (
            mapping
            && typeof mapping === 'object'
            && typeof mapping.blockId === 'string'
            && mapping.blockId.length > 0
            && mapping.blockId.length <= 256
            && Array.isArray(mapping.ranges)
        ))
        .map((mapping) => {
            const ranges = normalizeBlockSourceRanges(mapping.ranges);

            return {
                blockId: mapping.blockId,
                ...(mapping.executionRole === 'statement'
                    || mapping.executionRole === 'value'
                    ? { executionRole: mapping.executionRole }
                    : {}),
                ranges,
                ...(Array.isArray(mapping.executableRanges)
                    ? {
                        executableRanges:
                            normalizeBlockSourceRanges(mapping.executableRanges)
                    }
                    : {}),
                ...(Array.isArray(mapping.supportRanges)
                    ? {
                        supportRanges:
                            normalizeBlockSourceRanges(mapping.supportRanges)
                    }
                    : {})
            };
        })
        .filter((mapping) => mapping.ranges.length > 0)
        .sort((left, right) => left.blockId.localeCompare(right.blockId));
}

function normalizeBlockSourceRanges(value) {
    if (!Array.isArray(value)) return [];

    return value
        .filter((range) => (
            range
            && typeof range === 'object'
            && Number.isSafeInteger(range.startLine)
            && Number.isSafeInteger(range.endLine)
            && range.startLine >= 1
            && range.endLine >= range.startLine
        ))
        .map((range) => ({
            startLine: range.startLine,
            endLine: range.endLine
        }))
        .sort((left, right) => (
            left.startLine - right.startLine
            || left.endLine - right.endLine
        ));
}

main().catch(e => {
    exitWithFatalError(e);
});
