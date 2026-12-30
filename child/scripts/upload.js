const fs = require('fs');
const path = require('path');
const { resolvePlatformResourceRoots, resolveBoardResourceDirectory } = require('./platform-resource-roots');
const { spawn } = require('child_process');
const os = require('os');
const ailyCodeProject = require('./aily-code-project');
const { selectFirmwareFile } = require('./firmware-selection');
const { readBlocklyUploadArtifacts, resolveEspSrUploadCommand } = require('./blockly-upload-state');
const { canReuseCoderUpload } = require('./coder-upload-state');
const { acquireBuildWorkspace } = require('./build-workspace-lease');
const { resolveBuiltinUploader } = require('./builtin-uploaders');
const { findUploadToolDependency, findPinnedUploadToolDirectories, resolveToolExecutableInDirectory } = require('./upload-tool-version');
const { verifyUploadArtifact, resolveVerifiedFirmware, assertVerifiedFirmwareArguments } = require('./verified-upload');

// 简单的日志工具
const logger = {
    log: (...args) => console.log(...args),
    warn: (...args) => console.warn(...args),
    error: (...args) => console.error(...args)
};

// 延时函数
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
// 动态加载 serialport 模块
let SerialPort = null;
let fixedUploadInventory = null;
let restrictToolSearch = false;
let builtinToolsPath = null;

function formatFatalError(error) {
    if (!error) return 'Unknown error';

    if (error instanceof Error) {
        return error.stack || error.message;
    }

    return String(error);
}

function exitWithFatalError(error) {
    logger.error(`[ERROR] ${formatFatalError(error)}`);
    process.exit(1);
}

// These SDK wrappers launch vendor CLIs that are not bundled with the core.
// Check before touching a port: jlink_upload.bat ends with del, which can hide
// the missing JLink.exe failure by returning zero. Keep the selected recipe.
function assertUploadPrerequisites(command, args = [], { platform = os.platform(), cwd = process.cwd(), env = process.env } = {}) {
    if (platform !== 'win32') return [];

    const unquote = value => String(value || '').replace(/^"|"$/g, '');
    const basename = value => path.win32.basename(unquote(value)).toLowerCase();
    const executable = basename(command);
    const jlink = executable === 'jlink_upload.bat';

    const cube = executable === 'stm32cubeprog.sh' || (
        ['busybox.exe', 'busybox', 'sh.exe', 'bash.exe'].includes(executable)
        && args.some(value => basename(value) === 'stm32cubeprog.sh')
    );

    if (!jlink && !cube) return [];

    const environment = name => {
        const key = Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase());

        return key === undefined ? '' : String(env[key] || '');
    };

    const pathDirectories = environment('PATH').split(';').filter(Boolean).map(unquote);

    const find = (name, directories) => {
        for (const directory of directories) {
            const filename = path.resolve(cwd, directory, name);

            try { if (fs.statSync(filename).isFile()) return filename; } catch {}
        }

        return null;
    };

    const name = jlink ? 'JLink.exe' : 'STM32_Programmer_CLI.exe';
    // cmd.exe searches its working directory before PATH. The busybox shell
    // helper uses PATH and, if missing there, these two exact install locations.
    let filename = find(name, jlink ? [cwd, ...pathDirectories] : pathDirectories);

    if (!filename && cube) {
        // busybox normalizes Path to PATH, but preserves the casing of these
        // other variables. The SDK shell script reads only their uppercase names.
        const directories = ['PROGRAMW6432', 'PROGRAMFILES'].map(name => env[name]).filter(Boolean)
            .map(directory => path.join(directory, 'STMicroelectronics', 'STM32Cube', 'STM32CubeProgrammer', 'bin'));

        filename = find(name, directories);
    }

    if (!filename) {
        const installation = jlink
            ? 'SEGGER J-Link Software and Documentation Pack，并将 JLink.exe 所在目录加入 PATH（https://www.segger.com/downloads/jlink/）'
            : 'STM32CubeProgrammer，或将 STM32_Programmer_CLI.exe 所在目录加入 PATH（https://www.st.com/en/development-tools/stm32cubeprog.html）';

        const error = new Error(`UPLOADER_PREREQUISITE_MISSING: 未找到 ${name}。请安装 ${installation}；也可在设备菜单中选择已连接且受支持的调试器。`);

        error.code = 'UPLOADER_PREREQUISITE_MISSING';
        error.executable = name;

        throw error;
    }

    return [{ executable: name, path: filename }];
}

const UPLOAD_OUTPUT_TAIL_LIMIT = 64 * 1024;

function hasFatalUploadOutput(output) {
    const text = String(output || '');

    return /\bfatal\b[^\r\n]*\berror\b|\berror\b[^\r\n]*\bfatal\b/i.test(text);
}

function reportInterruptedTool(code, signal) {
    // POSIX shells can translate a child's signal into a 128 + signal status.
    if (signal || code === null || (process.platform !== 'win32' && code > 128 && code < 160)) {
        logger.error('[UPLOAD_TOOL_INTERRUPTED] 上传工具异常退出。');
    }
}

function normalizeUploadExitCode(code, signal, output) {
    if (typeof code === 'number' && code !== 0) {
        return code;
    }

    if (signal || code !== 0 || hasFatalUploadOutput(output)) {
        return 1;
    }

    return 0;
}

if (require.main === module) {
    process.on('uncaughtException', (error) => {
        exitWithFatalError(error);
    });

    process.on('unhandledRejection', (reason) => {
        exitWithFatalError(reason);
    });
}

function loadSerialPort() {
    if (SerialPort) return SerialPort;

    const resourcesPath = path.resolve(__dirname, '..', '..');

    const possiblePaths = [
        path.join(resourcesPath, 'app.asar.unpacked', 'electron', 'node_modules', 'serialport', 'dist'),
        path.join(resourcesPath, 'app.asar.unpacked', 'electron', 'node_modules', 'serialport'),
        path.join(__dirname, '..', '..', 'electron', 'node_modules', 'serialport', 'dist'),
        path.join(__dirname, '..', '..', 'electron', 'node_modules', 'serialport'),
        'serialport'
    ];

    let lastError = null;

    for (const modulePath of possiblePaths) {
        try {
            const serialportModule = require(modulePath);

            SerialPort = serialportModule.SerialPort || serialportModule;

            // logger.log('成功加载 serialport 模块:', modulePath);
            return SerialPort;
        } catch (e) {
            lastError = e;
        }
    }

    const detail = lastError ? `，最后错误: ${lastError.message}` : '';

    throw new Error(`无法加载 serialport 模块，请确保已安装依赖${detail}`);
}

// 获取串口列表
async function getPortsList() {
    try {
        const SP = loadSerialPort();
        const ports = await SP.list();

        return ports;
    } catch (error) {
        logger.error('获取串口列表失败:', error);

        return [];
    }
}

// 1200bps touch 操作：以1200波特率连接串口并断开，触发板子重置
async function perform1200bpsTouch(portPath) {
    logger.log('执行 1200bps touch, 串口:', portPath);

    const SP = loadSerialPort();
    
    return new Promise((resolve, reject) => {
        const port = new SP({
            path: portPath,
            baudRate: 1200,
            autoOpen: false
        });

        port.open((err) => {
            if (err) {
                logger.error('1200bps touch 串口打开失败:', err.message);
                reject(err);

                return;
            }

            // 等待250ms后关闭
            setTimeout(() => {
                port.close((closeErr) => {
                    if (closeErr) {
                        logger.warn('1200bps touch 串口关闭警告:', closeErr.message);
                    }

                    // 再等待250ms让板子完成重置
                    setTimeout(() => {
                        logger.log('1200bps touch 完成');
                        resolve();
                    }, 250);
                });
            }, 250);
        });
    });
}

// 轮询等待新串口出现
// portsBefore: 操作前的串口列表
// timeout: 超时时间（毫秒），默认 10000
// interval: 轮询间隔（毫秒），默认 200
// 返回新端口路径，超时返回 null
async function waitForNewPort(portsBefore, timeout = 10000, interval = 200) {
    const startTime = Date.now();

    logger.log(`开始轮询等待新串口（超时 ${timeout}ms，间隔 ${interval}ms）...`);

    while (Date.now() - startTime < timeout) {
        const portsNow = await getPortsList();

        // console.log('当前串口列表:', portsNow.map(p => p.path));
        const newPorts = portsNow.filter(
            p => !portsBefore.some(ep => ep.path === p.path)
        );

        if (newPorts.length > 0) {
            logger.log(`轮询 ${Date.now() - startTime}ms 后检测到新端口:`, newPorts[0].path);

            return newPorts[0].path;
        }

        await delay(interval);
    }

    logger.log(`轮询超时（${timeout}ms），未检测到新端口`);

    return null;
}

function normalizeUploadParam(value) {
    if (!value || typeof value !== 'string') {
        return '';
    }

    return value.trim().replace(/;+$/, '').trim();
}

function readUploadCommandFromPreprocess(currentProjectPath, localPreprocessPath) {
    const preprocessPath = localPreprocessPath || (ailyCodeProject.isAilyCodeProjectRoot(currentProjectPath)
        ? ailyCodeProject.resolvePreprocessResultPath(currentProjectPath)
        : path.join(currentProjectPath, '.temp', 'preprocess.json'));

    if (!fs.existsSync(preprocessPath)) {
        return { success: false, reason: 'preprocess.json 不存在' };
    }

    let preprocess;

    try {
        preprocess = JSON.parse(fs.readFileSync(preprocessPath, 'utf8'));
    } catch (error) {
        return { success: false, reason: `preprocess.json 解析失败: ${error.message}` };
    }

    const upload = preprocess?.upload;
    const command = normalizeUploadParam(resolveEspSrUploadCommand(preprocess, path.join(currentProjectPath, '.build')));

    if (!command) {
        return {
            success: false,
            reason: 'preprocess.json 缺少 upload.command，请使用支持完整上传命令的 aily-builder 重新预处理'
        };
    }

    return {
        success: true,
        uploadParam: command,
        toolName: upload.toolName || '',
        uploadFlags: {
            'upload.use_1200bps_touch': upload.use1200bpsTouch,
            'upload.wait_for_upload_port': upload.waitForUploadPort
        }
    };
}

function selectUploadParam(currentProjectPath, configuredUploadParam, localPreprocessPath) {
    const normalizedConfigured = normalizeUploadParam(configuredUploadParam);

    if (normalizedConfigured) {
        return {
            success: true,
            uploadParam: normalizedConfigured,
            source: 'board.json'
        };
    }

    const preprocessResult = readUploadCommandFromPreprocess(currentProjectPath, localPreprocessPath);

    if (preprocessResult.success) {
        return {
            success: true,
            uploadParam: preprocessResult.uploadParam,
            source: 'preprocess',
            toolName: preprocessResult.toolName,
            uploadFlags: preprocessResult.uploadFlags
        };
    }

    return {
        success: false,
        reason: preprocessResult.reason
    };
}

function selectUploadParamForPort(currentProjectPath, portType, boardJson, configUploadParam, localPreprocessPath) {
    if (portType === 'debugger') {
        const debuggerUploadParam = normalizeUploadParam(boardJson?.linkUploadParam);

        if (!debuggerUploadParam) {
            return {
                success: false,
                reason: '当前开发板未配置 linkUploadParam，不能使用调试探针烧录'
            };
        }

        return {
            success: true,
            uploadParam: debuggerUploadParam,
            source: 'board.json'
        };
    }

    const configuredUploadParam = normalizeUploadParam(configUploadParam || boardJson?.uploadParam);

    return selectUploadParam(currentProjectPath, configuredUploadParam, localPreprocessPath);
}

function parseUploadBoolean(value, fallback = false) {
    if (value === undefined || value === null || value === '') {
        return fallback;
    }

    if (typeof value === 'boolean') {
        return value;
    }

    return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function resolveUploadLifecycleFlags(uploadFlags, defaults = {}) {
    const flags = uploadFlags || {};

    return {
        use1200bpsTouch: parseUploadBoolean(
            flags['upload.use_1200bps_touch'],
            parseUploadBoolean(defaults.use1200bpsTouch, false),
        ),
        waitForUploadPort: parseUploadBoolean(
            flags['upload.wait_for_upload_port'],
            parseUploadBoolean(defaults.waitForUploadPort, false),
        ),
    };
}

function validateCommandResult(command, args) {
    const commandText = String(command || '').replace(/^"|"$/g, '').trim();
    const hasArgs = Array.isArray(args) ? args.some((item) => String(item || '').trim().length > 0) : false;

    return commandText.length > 0 && hasArgs;
}

async function main() {
    const configPath = process.argv[2];

    if (!configPath) {
        logger.error('Usage: node upload.js <config-path>');
        process.exit(1);
    }

    let config;

    try {
        config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (error) {
        logger.error('Failed to read config file:', error);
        process.exit(1);
    }

    const {
        currentProjectPath,
        buildPath,
        boardModule,
        appDataPath,
        serialPort: initialSerialPort,
        portType = 'serial',
        portText = '',
        probeSerial = '',
        probeVidPid = '',
        uploadParam: configUploadParam,
        use_1200bps_touch: configuredUse1200bpsTouch,
        wait_for_upload: configuredWaitForUpload,
        pnum
    } = config;

    // console.log('上传配置:', {
    //     currentProjectPath,
    //     buildPath,
    //     boardModule,
    //     appDataPath,
    //     serialPort: initialSerialPort,
    //     uploadParam: configUploadParam
    // });

    let workspace;
    let verifiedArtifact;

    const verifyCurrentArtifact = () => {
        if (!verifiedArtifact) return;

        workspace.assertOwned();
        verifyUploadArtifact(currentProjectPath, config.verifiedBuild);
    };

    try {
        if (config.expectedArtifactId !== undefined) {
            if (config.expectedArtifactId !== config.verifiedBuild?.artifactId
                || !['serial', 'debugger'].includes(portType)
                || path.resolve(buildPath) !== path.join(fs.realpathSync(currentProjectPath), '.build')) {
                throw new Error('SIMULATION_UPLOAD_STALE: Verified Artifact upload configuration changed.');
            }
        }

        // 1. 路径准备
        if (config.verifyCoderBuild === true) {
            workspace ??= acquireBuildWorkspace(currentProjectPath, 'verify');

            const expectedBuildPath = path.join(workspace.projectRoot, '.build');

            if (fs.realpathSync(buildPath) !== expectedBuildPath || !canReuseCoderUpload(config)) {
                throw new Error('BUILD_ARTIFACT_STALE: Coder firmware or inputs changed; build again.');
            }
        }

        if (config.buildExecution) {
            const original = config.buildExecution;
            let selected;

            if (original.layout === 'shared') {
                if (!process.env.AILY_BUILD_WORKSPACE_SUPERVISOR) throw new Error('Shared upload requires the managed process launcher.');

                ({ workspace, selected } = require('./shared-build-firmware').acquireSharedBuildFirmware(original));
            } else selected = require('./build-execution-workspace').resolveBuildExecution(original.logicalProjectPath);

            if (selected?.simulationOnly) throw new Error('此固件使用了仿真配置，请使用硬件配置编译后烧录。');

            if (!selected || selected.currentProjectPath !== currentProjectPath || selected.buildPath !== buildPath
                || selected.buildRequestId !== original.buildRequestId || selected.inputDigest !== original.inputDigest) {
                throw new Error('BUILD_ARTIFACT_STALE: Upload does not belong to the current completed build execution.');
            }

            if (original.layout === 'shared') workspace.markDelegated();
        }

        if (config.expectedArtifactId !== undefined) {
            workspace ??= acquireBuildWorkspace(currentProjectPath, 'verify');
            verifiedArtifact = verifyUploadArtifact(currentProjectPath, config.verifiedBuild);
        }

        const tempPath = path.join(currentProjectPath, '.temp');
        // const buildPath = path.join(tempPath, 'build');
        const resources = resolvePlatformResourceRoots(appDataPath);
        const { compilerPath, sdkPath } = resources;
        const toolsPath = config.toolsPath || resources.toolsPath;
        fixedUploadInventory = config.uploadArtifactInventory || null;
        restrictToolSearch = config.restrictToolSearch === true;
        builtinToolsPath = resources.toolsPath;
        // 2. 读取项目信息
        const projectPackageJsonPath = path.join(currentProjectPath, 'package.json');

        if (!fs.existsSync(projectPackageJsonPath)) {
            throw new Error(`未找到项目包文件: ${projectPackageJsonPath}`);
        }

        const projectPackageJson = JSON.parse(fs.readFileSync(projectPackageJsonPath, 'utf8'));
        const projectConfig = projectPackageJson.projectConfig || {};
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
        const boardDependencies = boardPackageJson.boardDependencies || {};
        // 4. 根据烧录方式选择 board.json 中的显式命令；显式命令优先于 builder 解析结果。
        // 调试探针只允许使用 linkUploadParam；串口显式参数为空时才回退到预处理结果。
        const isDebuggerUpload = portType === 'debugger';
        // core
        const coreItem = boardJson?.core || 'arduino';
        const core = coreItem.split(":")[0];
        // 5. 根据核心选择不同的上传参数处理方式
        let defaultBaudRate;

        if (core === 'arduino') {
            defaultBaudRate = '115200';
        } else {
            defaultBaudRate = '921600';
        }

        console.log('使用的核心:', core);
        // console.log('默认波特率:', defaultBaudRate);

        // 6. 获取波特率
        const baudRate = projectConfig?.UploadSpeed || defaultBaudRate;

        console.log('使用的波特率:', baudRate);

        // 共用准备：获取工具依赖、SDK路径、平台信息
        const toolDependencies = {};

        Object.entries(boardDependencies || {})
            .filter(([key, value]) => key.startsWith('tool-') || key.startsWith('@aily-project/tool-'))
            .forEach(([key, value]) => {
                let name = key;
                const prefixAily = '@aily-project/tool-';
                const prefixTool = 'tool-';

                if (name.startsWith(prefixAily)) {
                    name = name.slice(prefixAily.length);
                } else if (name.startsWith(prefixTool)) {
                    name = name.slice(prefixTool.length);
                }

                toolDependencies[name] = value;
            });

        let fullSdkPath = '';

        Object.entries(boardDependencies || {}).forEach(([key, version]) => {
            if (key.startsWith('@aily-project/sdk-')) {
                const name = key.replace(/^@aily-project\/sdk-/, '');

                fullSdkPath = resolveBoardResourceDirectory(sdkPath, 'sdk', name, version);
            }
        });

        if (config.sdkDirectory) fullSdkPath = config.sdkDirectory;

        const platform = os.platform() === 'win32' ? 'win32' : (os.platform() === 'darwin' ? 'darwin' : 'linux');

        const uploadSelection = selectUploadParamForPort(
            currentProjectPath,
            portType,
            boardJson,
            configUploadParam,
            config.preprocessPath,
        );

        if (!uploadSelection.success) {
            throw new Error(`未找到可用的上传命令：${uploadSelection.reason || '预处理未输出上传命令'}`);
        }

        const uploadParamSource = uploadSelection.source;
        const uploadParam = uploadSelection.uploadParam;

        const lifecycleFlags = resolveUploadLifecycleFlags(uploadSelection.uploadFlags, {
            use1200bpsTouch: configuredUse1200bpsTouch,
            waitForUploadPort: configuredWaitForUpload,
        });

        const use_1200bps_touch = lifecycleFlags.use1200bpsTouch;
        const wait_for_upload = lifecycleFlags.waitForUploadPort;

        if (uploadParamSource === 'preprocess') {
            logger.log(`[preprocess] 使用 aily-builder 完整上传命令，tool=${uploadSelection.toolName}`);
            logger.log('[preprocess] 上传端口切换标志:', lifecycleFlags);
        }

        logger.log(`上传命令来源: ${uploadParamSource}`);
        logger.log('使用的上传命令:', uploadParam);

        if (isDebuggerUpload) {
            // ========== 调试探针上传路径（不涉及串口）==========
            logger.log('烧录方式: 调试探针 (debugger)', portText || '');

            // 将 pnum 从 GENERIC_F103R8TX 格式转换为 STM32F103R8 芯片名称
            let chipName = pnum;

            if (chipName && chipName.startsWith('GENERIC_')) {
                chipName = 'STM32' + chipName.replace('GENERIC_', '').slice(0, -2);

                logger.log('芯片名称转换:', pnum, '→', chipName);
            }

            const runDebuggerUpload = async (activeUploadParam, sourceTag) => {
                const uploadCommands = activeUploadParam.split(';').map(s => s.trim()).filter(s => s.length > 0);

                if (uploadCommands.length === 0) {
                    throw new Error('上传命令为空');
                }

                logger.log(`共 ${uploadCommands.length} 条上传命令，来源: ${sourceTag}`);

                for (let i = 0; i < uploadCommands.length; i++) {
                    const cmd = uploadCommands[i];

                    logger.log(`执行命令 [${i + 1}/${uploadCommands.length}]: ${cmd}`);

                    const skipToolResolve = sourceTag === 'preprocess' ? true : true;

                    const { command: cmdPath, args: cmdArgs } = await processUploadParams(
                        cmd, buildPath, toolsPath, fullSdkPath, baudRate,
                        toolDependencies, '', platform, chipName, skipToolResolve, config.cloudRecipeSdkIdentity, verifiedArtifact
                    );

                    if (!validateCommandResult(cmdPath, cmdArgs)) {
                        throw new Error('上传命令解析后为空');
                    }

                    if (probeVidPid) {
                        const probeSelector = probeSerial ? `${probeVidPid}:${probeSerial}` : probeVidPid;

                        cmdArgs.push('--probe', probeSelector);
                    }

                    const shellCmd = wrapInQuotesIfNeeded(cmdPath);

                    logger.log(`Executing: ${shellCmd} ${cmdArgs.join(' ')}`);

                    if (verifiedArtifact) assertVerifiedFirmwareArguments(verifiedArtifact, buildPath, cmdArgs);

                    verifyCurrentArtifact();

                    const exitCode = await new Promise((resolveCmd, rejectCmd) => {
                        workspace?.markDelegated();

                        const child = spawn(shellCmd, cmdArgs, {
                            cwd: buildPath,
                            shell: true,
                            stdio: ['inherit', 'pipe', 'pipe']
                        });

                        const stripAnsi = (str) => str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');

                        const detectPhase = (text) => {
                            const clean = stripAnsi(text);
                            const phaseMatch = clean.match(/(Erasing|Programming|Verifying)\s+.*?(\d+)%/i);

                            if (phaseMatch) {
                                logger.log(`[probe-rs:phase] ${phaseMatch[1]} ${phaseMatch[2]}%`);
                            }

                            if (/Finished\s+in\s+[\d.]+s/i.test(clean)) {
                                logger.log('[probe-rs:phase] Finished');
                            }
                        };

                        if (child.stdout) child.stdout.on('data', (data) => {
                            process.stdout.write(data);
                            detectPhase(data.toString());
                        });

                        if (child.stderr) child.stderr.on('data', (data) => {
                            process.stderr.write(data);
                            detectPhase(data.toString());
                        });

                        child.on('close', (code, signal) => {
                            reportInterruptedTool(code, signal);
                            resolveCmd(code);
                        });
                        child.on('error', (err) => rejectCmd(err));
                    });

                    if (exitCode !== 0) {
                        logger.error(`命令 [${i + 1}] 执行失败，退出码: ${exitCode}`);

                        return exitCode || 1;
                    }
                }

                return 0;
            };

            process.exitCode = await runDebuggerUpload(uploadParam, uploadParamSource);

            if (process.exitCode === 0) logger.log('所有上传命令执行完成');

            return;
        }

        // ========== 串口上传路径 ==========
        logger.log('烧录方式: 串口 (serial)', initialSerialPort);

        const SERIAL_PLACEHOLDER = '__SERIAL_PORT_PLACEHOLDER__';

        const resolveSerialCommand = async (activeUploadParam, sourceTag) => {
            const skipToolResolve = sourceTag === 'preprocess';

            const parsed = await processUploadParams(
                activeUploadParam,
                buildPath,
                toolsPath,
                fullSdkPath,
                baudRate,
                toolDependencies,
                SERIAL_PLACEHOLDER,
                platform,
                pnum,
                skipToolResolve,
                config.cloudRecipeSdkIdentity,
                verifiedArtifact
            );

            if (!validateCommandResult(parsed.command, parsed.args)) {
                throw new Error('上传命令解析后为空');
            }

            assertUploadPrerequisites(parsed.command, parsed.args, { platform, cwd: buildPath });

            return parsed;
        };

        const { command, args: templateArgs } = await resolveSerialCommand(uploadParam, uploadParamSource);

        if (uploadParamSource === 'preprocess') {
            isolateEsp32FlashReferences(command, templateArgs, buildPath, fullSdkPath);
        }

        if (verifiedArtifact) assertVerifiedFirmwareArguments(verifiedArtifact, buildPath, templateArgs);

        verifyCurrentArtifact();

        // 上传预处理：处理 1200bps touch 和 wait_for_upload
        // 四种组合：
        //   touch=false, wait=false → 直接使用原端口
        //   touch=true,  wait=false → 执行 1200bps touch，短暂延时后检测一次新端口
        //   touch=false, wait=true  → 不做 touch，轮询等待新端口出现（外部触发）
        //   touch=true,  wait=true  → 执行 1200bps touch，然后轮询等待新端口出现
        let finalSerialPort = initialSerialPort;
        // 如果需要检测新端口，先记录当前端口列表作为基准
        const needDetectNewPort = use_1200bps_touch || wait_for_upload;
        const portsBefore = needDetectNewPort ? await getPortsList() : [];

        if (needDetectNewPort) {
            logger.log('操作前串口列表:', portsBefore.map(p => p.path));
        }

        // Step 1: 执行 1200bps touch（如果配置了）
        if (use_1200bps_touch) {
            try {
                await perform1200bpsTouch(finalSerialPort);
            } catch (err) {
                logger.warn('1200bps touch 警告（将继续尝试上传）:', err.message);
            }
        }

        // Step 2: 等待新端口
        // 注意：只要做了 1200bps touch，就必须轮询等待新的 bootloader 端口出现
        // （与 Arduino IDE 行为一致；SAMD / UNO R4 等板子枚举 bootloader 通常需要 1-3 秒）
        if (wait_for_upload || use_1200bps_touch) {
            const newPort = await waitForNewPort(portsBefore, 3000, 200);

            if (newPort) {
                finalSerialPort = newPort;
            } else {
                logger.log('未检测到新端口，继续使用原端口:', finalSerialPort);
            }
        }

        // 将占位符替换为最终串口，生成最终参数
        logger.log('使用串口:', finalSerialPort);

        const args = templateArgs.map(a => a.replace(SERIAL_PLACEHOLDER, finalSerialPort));
        const shellCommand = wrapInQuotesIfNeeded(command);

        logger.log(`Executing: ${shellCommand} ${args.join(' ')}`);
        verifyCurrentArtifact();

        // 12. 执行上传命令。部分旧版 SDK 包装脚本会吞掉底层工具的异常并返回 0，
        // 因此在透传输出的同时保留末尾内容，用致命错误文本兜底校正退出码。
        const result = await new Promise((resolve, reject) => {
            workspace?.markDelegated();

            const child = spawn(shellCommand, args, {
                cwd: buildPath,
                shell: true,
                stdio: ['inherit', 'pipe', 'pipe']
            });

            let outputTail = '';

            const streamState = {
                stdout: { used: false, endsWithLineBreak: true },
                stderr: { used: false, endsWithLineBreak: true }
            };

            const forwardOutput = (streamName, data) => {
                const text = data.toString();
                outputTail = (outputTail + text).slice(-UPLOAD_OUTPUT_TAIL_LIMIT);
                streamState[streamName].used = true;
                streamState[streamName].endsWithLineBreak = /[\r\n]$/.test(text);

                process[streamName].write(data);
            };

            child.stdout?.on('data', (data) => forwardOutput('stdout', data));
            child.stderr?.on('data', (data) => forwardOutput('stderr', data));
            child.on('error', reject);

            child.on('close', (code, signal) => {
                // 确保无结尾换行的工具错误也能被上层逐行解析器及时消费。
                for (const streamName of ['stdout', 'stderr']) {
                    if (streamState[streamName].used && !streamState[streamName].endsWithLineBreak) {
                        process[streamName].write('\n');
                    }
                }

                resolve({
                    code,
                    signal,
                    outputTail,
                    exitCode: normalizeUploadExitCode(code, signal, outputTail)
                });
            });
        });

        reportInterruptedTool(result.code, result.signal);
        if (result.exitCode !== result.code && hasFatalUploadOutput(result.outputTail)) {
            logger.error('[ERROR] 上传工具报告了致命错误，但返回了退出码 0，已按上传失败处理。');
        }

        process.exitCode = result.exitCode;
    } catch (error) {
        logger.error(`[ERROR] ${error.message}`);

        process.exitCode = error.exitCode || 1;
    } finally {
        workspace?.release();
    }
}

async function processUploadParams(uploadParam, buildPath, toolsPath, sdkPath, baudRate, toolDependencies, serialPort, platform, pnum, skipToolResolve = false, sdkIdentity, verifiedArtifact) {
    // 1. 基础变量替换
    let paramString = uploadParam;

    if (verifiedArtifact) {
        const sdkBootApp0 = path.join(sdkPath, 'tools', 'partitions', 'boot_app0.bin');

        if (paramString.includes(sdkBootApp0)) {
            paramString = paramString.split(sdkBootApp0).join(resolveVerifiedFirmware(verifiedArtifact, buildPath, 'aily-boot-app0.bin'));
        }
    }
    
    // 替换 ${baud}
    if (paramString.includes('${baud}')) {
        paramString = paramString.replace(/\$\{baud\}/g, baudRate);
    }

    // 替换 ${serial}
    if (paramString.includes('${serial}')) {
        paramString = paramString.replace(/\$\{serial\}/g, serialPort);
    }

    // 替换 ${pnum}（STM32.BOARD 选中的开发板型号，用于 probe-rs download）
    if (pnum && paramString.includes('${pnum}')) {
        paramString = paramString.replace(/\$\{pnum\}/g, pnum);
    }

    // 替换 ${boot_app0}
    if (paramString.includes('${boot_app0}')) {
        const bootApp0 = verifiedArtifact ? resolveVerifiedFirmware(verifiedArtifact, buildPath, 'aily-boot-app0.bin')
            : path.join(sdkPath, 'tools', 'partitions', 'boot_app0.bin');

        paramString = paramString.replace(/\$\{boot_app0\}/g, `"${bootApp0}"`);
    }

    // 替换 ${bootloader}
    if (paramString.includes('${bootloader}')) {
        const bootLoaderFile = verifiedArtifact ? resolveVerifiedFirmware(verifiedArtifact, buildPath, '*.bootloader.bin')
            : findFirmwareFile(buildPath, '*.bootloader.bin');

        paramString = paramString.replace(/\$\{bootloader\}/g, `"${bootLoaderFile}"`);
    }

    // 替换 ${partitions}
    if (paramString.includes('${partitions}')) {
        const partitionsFile = verifiedArtifact ? resolveVerifiedFirmware(verifiedArtifact, buildPath, '*.partitions.bin')
            : findFirmwareFile(buildPath, '*.partitions.bin');

        paramString = paramString.replace(/\$\{partitions\}/g, `"${partitionsFile}"`);
    }

    // 分割参数
    let paramList = parseArgs(paramString);
    // 2. 查找工具可执行文件
    const toolName = paramList[0];
    const toolExecutable = toolName.replace(/^"|"$/g, '');
    let commandPath = toolName;
    let pinnedToolDirectory;

    const builtinUploader = restrictToolSearch
        ? await resolveBuiltinUploader(toolName, builtinToolsPath || toolsPath, { platform, sdkIdentity })
        : null;

    if (builtinUploader) commandPath = builtinUploader;

    const pinnedTool = builtinUploader ? null : findUploadToolDependency(toolExecutable, toolDependencies);
    const toolFileName = path.basename(toolExecutable) + (platform === 'win32' && !/\.exe$/i.test(toolExecutable) ? '.exe' : '');

    if (pinnedTool) {
        const directories = findPinnedUploadToolDirectories(toolsPath, pinnedTool.tool, pinnedTool.version);
        const usePreparedPath = skipToolResolve && path.isAbsolute(toolExecutable);

        for (const directory of directories) {
            const executable = usePreparedPath
                ? resolveToolExecutableInDirectory(toolExecutable, directory, platform)
                : await findFile(directory, toolFileName);

            if (executable) {
                pinnedToolDirectory = directory;
                commandPath = usePreparedPath ? toolName.replace(toolExecutable, () => executable) : executable;

                break;
            }
        }

        if (!pinnedToolDirectory) {
            throw new Error(`无法使用烧录工具 ${pinnedTool.tool}@${pinnedTool.version}: ${toolName}`);
        }
    } else if (!skipToolResolve && !builtinUploader) {
        commandPath = await findFile(toolsPath, toolFileName);

        // 如果在 toolsPath 中未找到，尝试从 PATH 环境变量中查找
        if (!commandPath && !restrictToolSearch && process.env.PATH) {
            const pathDirs = process.env.PATH.split(path.delimiter);

            for (const dir of pathDirs) {
                const candidate = path.join(dir, toolFileName);

                if (fs.existsSync(candidate)) {
                    commandPath = candidate;

                    break;
                }
            }
        }

        if (!commandPath) {
            throw new Error(`无法找到可执行文件: ${toolFileName}`);
        }
    }

    // SDK uploaders can delegate to another tool by passing its full path.
    if (skipToolResolve) {
        for (let i = 1; i < paramList.length; i++) {
            const argument = paramList[i];
            const executable = argument.replace(/^--[^=]+=/, '').replace(/^"|"$/g, '');

            if (!path.isAbsolute(executable)) continue;

            const dependency = findUploadToolDependency(executable, toolDependencies);

            if (!dependency) continue;

            const directories = findPinnedUploadToolDirectories(toolsPath, dependency.tool, dependency.version);
            const resolved = directories.map(directory => resolveToolExecutableInDirectory(executable, directory, platform)).find(Boolean);

            if (!resolved) {
                throw new Error(`无法使用烧录工具 ${dependency.tool}@${dependency.version}: ${executable}`);
            }

            paramList[i] = argument.replace(executable, () => resolved);
        }
    }

    // 3. 处理 ${'filename'} 格式的文件路径参数
    for (let i = 1; i < paramList.length; i++) {
        const param = paramList[i];
        const match = param.match(/\$\{\'(.+?)\'\}/);
        
        if (match) {
            const fileName = match[1];
            const ext = path.extname(fileName).toLowerCase().replace('.', '');
            let findRes = '';
            
            if (!['bin', 'elf', 'hex', 'eep', 'img', 'uf2'].includes(ext)) {
                findRes = await findFile(pinnedToolDirectory || toolsPath, fileName);

                if (!findRes) {
                    findRes = await findFile(path.join(sdkPath, 'tools'), fileName);
                }
            } else {
                // console.log('Searching build path for file:', buildPath, fileName);
                findRes = verifiedArtifact ? resolveVerifiedFirmware(verifiedArtifact, buildPath, fileName)
                    : findFirmwareFile(buildPath, fileName);
            }

            if (findRes) {
                const paramHasQuotes = param.startsWith('"') || param.includes('"');
                const replacement = paramHasQuotes ? findRes : `"${findRes}"`;
                paramList[i] = param.replace(`\$\{\'${fileName}\'\}`, replacement);
            } else {
                logger.warn(`无法找到文件: ${fileName}`);
            }
        }
    }

    return {
        command: commandPath,
        args: paramList.slice(1)
    };
}

// 简单的参数解析，处理引号
function parseArgs(str) {
    const args = [];
    let current = '';
    let inQuote = false;

    for (let i = 0; i < str.length; i++) {
        const char = str[i];

        if (char === '"') {
            inQuote = !inQuote;
            current += char;
        } else if (char === ' ' && !inQuote) {
            if (current) {
                args.push(current);

                current = '';
            }
        } else {
            current += char;
        }
    }

    if (current) args.push(current);

    return args;
}

function isolateEsp32FlashReferences(command, args, buildPath, sdkPath) {
    const unquote = arg => (arg || '').replace(/^"|"$/g, '');

    if (!sdkPath || !args.some(arg => arg === 'write-flash' || arg === 'write_flash')) return;
    if (args.includes('--no-fast-flash') || args.includes('--diff-with')) return;

    const sdkTools = path.resolve(sdkPath, 'tools');

    const isSdkFlasher = path.resolve(unquote(command)) === path.join(sdkTools, 'flasher.exe')
        || path.resolve(unquote(args[0])) === path.join(sdkTools, 'flasher.py');

    if (!isSdkFlasher) return;

    const directoryOption = args.indexOf('--build-dir');

    if (directoryOption < 0 || path.resolve(unquote(args[directoryOption + 1])) !== path.resolve(buildPath)) return;

    // Espressif's flasher writes reference copies here after upload. Storing
    // them beside the binaries would invalidate the completed-build receipt.
    const temp = path.join(path.dirname(buildPath), '.temp');
    const references = path.join(temp, 'esp32-flash-references');

    try {
        for (const directory of [temp, references]) {
            fs.mkdirSync(directory, { recursive: true });

            if (!fs.lstatSync(directory).isDirectory()) {
                throw new Error('Invalid ESP32 flash reference directory.');
            }
        }
    } catch (error) {
        logger.warn('ESP32 差量参考目录不可用，将进行全量烧录:', error.message);
        args.push('--no-fast-flash');

        return;
    }

    args[directoryOption + 1] = wrapInQuotesIfNeeded(references);
}

function wrapInQuotesIfNeeded(value) {
    if (!value || value.startsWith('"') || !/\s/.test(value)) {
        return value;
    }

    return `"${value}"`;
}

function findFirmwareFile(buildPath, pattern) {
    const files = [];

    const visit = (directory) => {
        // Firmware discovery must not follow backup links outside this build or
        // symlink loops. Tool discovery below retains its separate legacy rules.
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const filename = path.join(directory, entry.name);

            if (entry.isDirectory()) visit(filename);
            else if (entry.isFile()) files.push(filename);
        }
    };

    if (fs.existsSync(buildPath)) visit(buildPath);

    const selected = selectUploadFirmwareFile(files, pattern, fixedUploadInventory, buildPath);

    if (!selected) throw new Error(`FIRMWARE_NOT_FOUND: 未找到可用于上传的固件 ${pattern}，请重新编译。构建目录：${buildPath}`);
    if (!fs.statSync(selected).size) throw new Error(`FIRMWARE_EMPTY: 固件为空，已停止上传：${selected}`);

    return selected;
}

function selectUploadFirmwareFile(files, pattern, inventory, buildPath) {
    if (!inventory) return selectFirmwareFile(files, pattern, readBlocklyUploadArtifacts(buildPath));

    if (!Array.isArray(inventory.files) || typeof inventory.primary !== 'string'
        || !inventory.files.includes(inventory.primary)) throw new Error('ARTIFACT_INVALID: Invalid fixed cloud upload inventory.');

    const approved = inventory.files.map(relative => {
        if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.split(/[\\/]/).some(part => !part || part === '..' || part === '.')) throw new Error('ARTIFACT_INVALID: Unsafe cloud firmware reference.');

        const filename = path.resolve(buildPath, relative);

        if (!files.includes(filename)) throw new Error(`ARTIFACT_MISSING: Signed cloud firmware is absent: ${relative}`);

        return filename;
    });

    const primary = path.resolve(buildPath, inventory.primary);

    return selectFirmwareFile(approved, pattern, [primary]);
}

// 递归查找文件
async function findFile(basePath, pattern) {
    if (!fs.existsSync(basePath)) return '';

    const files = await findFilesRecursive(basePath);
    let matchedFiles = [];
    
    if (pattern.includes('*')) {
        const regex = new RegExp('^' + pattern.replace(/\./g, '\\.').replace(/\*/g, '.*') + '$');

        matchedFiles = files.filter(f => regex.test(path.basename(f)));
    } else {
        matchedFiles = files.filter(f => path.basename(f) === pattern);
    }

    if (matchedFiles.length === 0) return '';

    // 优先返回路径最短的，或者按某种规则排序
    return matchedFiles[0];
}

async function findFilesRecursive(dir) {
    let results = [];
    const list = fs.readdirSync(dir);

    for (const file of list) {
        const filePath = path.join(dir, file);
        const stat = fs.statSync(filePath);

        if (stat && stat.isDirectory()) {
            results = results.concat(await findFilesRecursive(filePath));
        } else {
            results.push(filePath);
        }
    }

    return results;
}

if (require.main === module) {
    main().catch(e => {
        logger.error(e);
        process.exit(1);
    });
}

module.exports = {
    assertUploadPrerequisites,
    hasFatalUploadOutput,
    normalizeUploadExitCode,
    selectUploadParamForPort,
    processUploadParams,
    selectUploadFirmwareFile,
    isolateEsp32FlashReferences,
};
