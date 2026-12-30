// 管理主窗口和子窗口的创建、状态同步及窗口控制操作。
const { ipcMain, BrowserWindow, MessageChannelMain, app, screen, webContents, safeStorage } = require("electron");
const { randomUUID } = require('node:crypto');
const { createWindowStateController } = require('./window-state');
const { createConfiguredBrowserExecutionHost } = require('./subapp-browser-resource-config');

const browserExecutionHost = createConfiguredBrowserExecutionHost({ BrowserWindow, MessageChannelMain,
    allowLoopbackHttp: !app.isPackaged && process.argv.includes('--serve'),
    windowBounds: contents => simulatorWindowBounds(BrowserWindow.fromWebContents(contents)),
    viewLoadTimeoutMs: 30000,
});

const { requestWindowAttention } = require('./window-attention');
const { subappLaunches } = require('./subapp-launch-reservations');

const {
    getActiveCmdProcesses,
    getCmdProcessMessagePortInfo,
    killCmdProcess,
    onCmdProcessMessage,
    onCmdProcessExit,
    sendCmdProcessMessage,
} = require('./cmd');

const { killRegisteredProcessTree } = require('./process-tree');

const {
    buildSubWindowRouteUrl,
} = require('./sub-window-route');

const {
    acquireOwner: acquireChildToolOwner,
    authorizeMessagePortSend: authorizeChildToolMessagePortSend,
    bindMessageController: bindChildToolMessageController,
    clearMessageControllerBinding: clearChildToolMessageControllerBinding,
    authorizeRestart: authorizeChildToolRestart,
    classifyRegistration: classifyChildToolSessionRegistration,
    electMessageControllerOwner: electChildToolMessageControllerOwner,
    ownerCount: childToolOwnerCount,
    hasOwnerId: childToolHasOwnerId,
    releaseOwner: releaseChildToolOwner,
    releaseOwnerFromSessions: releaseChildToolOwnerFromSessions,
    setMessageControllerOwner: setChildToolMessageControllerOwner,
    unbindMessageController: unbindChildToolMessageController,
} = require('./child-tool-session-leases');

const { normalizeProcessMessage } = require('./child-process-message-port');

const {
    prepareIdleChatRestart,
    stopChildToolSessionProcess: stopChildToolSessionProcessWithDependencies,
} = require('./child-tool-session-process');

const { AilyHostAuthRelay } = require('./aily-host-auth-relay');
const { handleSubappSafeStorageMessage } = require('./subapp-safe-storage-bridge');

const {
    BUILTIN_SUB_WINDOW_MINIMUM_SIZE,
    CHILD_WINDOW_LAYOUTS,
    SUBAPP_SUB_WINDOW_MINIMUM_SIZE,
    calculateChildWindowLayout,
    clampBoundsToWorkArea,
    resolveChildWindowClass,
    resolveChildWindowMinimumSize,
} = require('./child-window-layout');

const {
    attachMacWindowCloseBridge,
    authorizeRendererWindowClose,
    shouldUseNativeMacFrame,
} = require('./mac-window-controls');

const { exec, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const CODE_VIEWER_STATE_CHANNEL = 'blockly-code-viewer-state';
const CODE_VIEWER_STATE_UPDATE_CHANNEL = 'blockly-code-viewer-state-update';
const CODE_VIEWER_STATE_GET_CHANNEL = 'blockly-code-viewer-state-get';
/** 后台预缓冲子窗口数量�? 个待�?+ 1 个备�?*/
const SUB_WINDOW_POOL_SIZE = 2;
const CHILD_TOOL_RELEASE_GRACE_MS = 15000;
const CHILD_TOOL_PENDING_MESSAGE_LIMIT = 16;
const CHILD_TOOL_PENDING_STREAM_LIMIT = 16;
const CHILD_TOOL_PENDING_TOTAL_BYTES = 1024 * 1024;
/** @type {Map<string, { hostInfo: any, streamId: string, messagePort: any, owners: Map<string, any>, releaseTimer: NodeJS.Timeout | null }>} */
const childToolSessions = new Map();
let localSerialHost = null;
let localNetworkHost = null;
let localGattHost = null;
const { SubappBrowserOwnerBridge } = require('./subapp-browser-owner-bridge');

const browserOwnerBridge = new SubappBrowserOwnerBridge({ send: sendCmdProcessMessage,
    resolveRuntime: streamId => [...childToolSessions.values()].find(session => session.streamId === streamId
        && !session.exit && getCmdProcessMessagePortInfo(streamId)) || null,
});

const { SubappNodeControlBroker } = require('./subapp-node-control-broker');

const nodeControlBroker = new SubappNodeControlBroker({ MessageChannelMain, send: sendCmdProcessMessage,
    resolveRuntime: streamId => [...childToolSessions.values()].find(session => session.streamId === streamId
        && !session.exit && getCmdProcessMessagePortInfo(streamId)) || null,
});

const { SubappBrowserProcessBroker } = require('./subapp-browser-process-broker');

const browserProcessBroker = new SubappBrowserProcessBroker({ host: browserExecutionHost,
    send: sendCmdProcessMessage,
    resolveStream: streamId => {
        for (const [toolId, session] of childToolSessions) {
            if (session.streamId === streamId && !session.stopping && isChildToolSessionAlive(session) && getCmdProcessMessagePortInfo(streamId)) {
                return { toolId, messagePort: session.messagePort };
            }
        }

        return null;
    },
});

const chatIsolationSessions = new WeakSet();

// Electron normally puts loopback frames on different ports in one renderer.
// Ask Chromium to isolate only the registered Chat origin, so Blockly layout
// and native import cannot monopolize the Chat frame's event loop.
function installChatFrameIsolation(browserSession) {
    if (chatIsolationSessions.has(browserSession)) return;
    const filter = { urls: ['http://127.0.0.1/*', 'http://localhost/*'], types: ['subFrame'] };
    browserSession.webRequest.onHeadersReceived(filter, (details, done) => {
        const chat = childToolSessions.get('aily-chat');
        if (!chat?.hostInfo?.url || chat.exit || !childToolHasOwnerId(chat, details.webContentsId)) return done({});
        try {
            if (new URL(details.url).origin !== new URL(chat.hostInfo.url).origin) return done({});
        } catch {
            return done({});
        }
        const responseHeaders = { ...details.responseHeaders };
        for (const name of Object.keys(responseHeaders)) {
            if (name.toLowerCase() === 'origin-agent-cluster') delete responseHeaders[name];
        }
        responseHeaders['Origin-Agent-Cluster'] = ['?1'];
        done({ responseHeaders });
    });
    chatIsolationSessions.add(browserSession);
}

const { SubappOwnerSupervisor, registerSubappOwnerSupervisor } = require('./subapp-owner-supervisor');

const subappOwnerSupervisor = new SubappOwnerSupervisor({
    resolveRuntime: (toolId, ownerId) => {
        const runtime = childToolSessions.get(toolId);

        return runtime && childToolHasOwnerId(runtime, ownerId) ? runtime : null;
    },
});

const childToolOwnerCleanupRegistrations = new Set();
const pendingChildToolProcessMessages = new Map();
let ailyHostAuthRelay = null;
const SUB_WINDOW_DARK_BACKGROUND_COLOR = '#2b2d30';
const SUB_WINDOW_LIGHT_BACKGROUND_COLOR = '#e8e8e8';

function readThemeFromConfigFile(configPath) {
    try {
        if (fs.existsSync(configPath)) {
            const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

            return config && config.theme;
        }
    } catch (e) {
        console.warn('[SubWindowPool] 读取主题配置失败:', e.message);
    }

    return null;
}

function getSubWindowBackgroundColor() {
    const appDataPath = process.env.AILY_APPDATA_PATH || app.getPath('userData');

    const theme =
        readThemeFromConfigFile(path.join(appDataPath, 'config.json')) ||
        readThemeFromConfigFile(path.join(__dirname, 'config', 'config.json'));

    return theme === 'light'
        ? SUB_WINDOW_LIGHT_BACKGROUND_COLOR
        : SUB_WINDOW_DARK_BACKGROUND_COLOR;
}

function applySubWindowMinimumSize(win, minimumSize = BUILTIN_SUB_WINDOW_MINIMUM_SIZE) {
    if (!win || win.isDestroyed()) {
        return;
    }

    try {
        win.setMinimumSize(minimumSize.width, minimumSize.height);
    } catch (e) {
        console.warn('[SubWindowPool] 子窗口最小尺寸设置失�?', e.message);
    }
}

function readSubWindowMinimumSize(win) {
    try {
        const [width, height] = win.getMinimumSize();

        return {
            width: Math.max(1, Math.round(Number(width) || 1)),
            height: Math.max(1, Math.round(Number(height) || 1)),
        };
    } catch (_error) {
        return BUILTIN_SUB_WINDOW_MINIMUM_SIZE;
    }
}

/** Set only after the user accepts quit; a cancelled request must leave subapps alive. */
let applicationIsQuitting = false;
let rendererShutdownNotified = false;

function beginWindowShutdown({ notifyRenderers = true } = {}) {
    applicationIsQuitting = true;

    if (notifyRenderers) notifyWindowShutdown();
}

/** Owner finalizers still need the original Renderer providers to ACK their
 * final clear. Notify those providers only after the owner drain has settled. */

function notifyWindowShutdown() {
    applicationIsQuitting = true;

    if (rendererShutdownNotified) return;

    rendererShutdownNotified = true;

    // Notify every renderer in this host before main.js terminates its child processes.
    for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
            try { win.webContents.send('child-tool-host-shutdown'); }
            catch (error) { console.warn('Shutdown notification failed:', error.message); }
        }
    }
}

async function shutdownSubappOwners(options) {
    const results = await Promise.allSettled([localSerialHost?.dispose(), localNetworkHost?.dispose(), localGattHost?.dispose()]);
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    const owners = await subappOwnerSupervisor.shutdown(options);

    return { ...owners, complete: owners.complete && errors.length === 0,
      errors: [...owners.errors, ...errors.map(error => String(error?.message || error))] };
}

// 设置窗口只在仍停留于本应用的完整来源和路由时，才能读取部署信息或检测云连接。
function isAppSettingsWindowUrl(actual, expected) {
    try {
        const source = new URL(actual), application = new URL(expected);

        return ['http:', 'https:'].includes(application.protocol)
            && !application.username && !application.password && !source.username && !source.password && source.origin === application.origin
            && source.pathname === application.pathname && source.search === application.search
            && /^#\/settings(?:\?[^#]*)?$/u.test(source.hash);
    } catch { return false; }
}

/**
 * 与正式子窗口一致的 webPreferences，用于预热池与即用窗口�?
 */
function getSubWindowWebPreferences() {
    return {
        nodeIntegration: true,
        webSecurity: false,
        preload: path.join(__dirname, 'preload.js'),
        backgroundThrottling: false,
    };
}

function sanitizeChildToolId(toolId) {
    return String(toolId || '').trim();
}

function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false;
    }

    try {
        process.kill(pid, 0);

        return true;
    } catch (_) {
        return false;
    }
}

function cloneChildToolSession(session) {
    return session
        ? {
            hostInfo: session.hostInfo,
            streamId: session.streamId,
            messagePort: session.messagePort ? { ...session.messagePort } : null,
            refCount: childToolOwnerCount(session),
        }

        : null;
}

function broadcastChildToolSessionStateChanged() {
    const payload = listChildToolSessions();

    for (const win of BrowserWindow.getAllWindows()) {
        try {
            if (!win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
                win.webContents.send('child-tool-session-state-changed', payload);
            }
        } catch (error) {
            console.error('Error sending child-tool-session-state-changed:', error.message);
        }
    }
}

function cancelChildToolRelease(session) {
    if (!session || !session.releaseTimer) {
        return;
    }

    clearTimeout(session.releaseTimer);

    session.releaseTimer = null;
}

const stopRegisteredChildToolSessions = require('./child-tool-session-shutdown').createChildToolSessionShutdown({
    beginShutdown: () => beginWindowShutdown({ notifyRenderers: false }),
    drainOwners: shutdownSubappOwners,
    getSessions: () => childToolSessions.values(),
    cancelRelease: cancelChildToolRelease,
    stopSession: stopChildToolSessionProcess,
});

async function stopChildToolSessionProcess(session) {
    if (!session) return false;
    if (session.stopPromise) return session.stopPromise;

    session.stopping = true;

    const stopPromise = Promise.resolve().then(async () => {
        await localNetworkHost?.closeRuntime(session.streamId);
        await localGattHost?.closeRuntime(session.streamId);
        await localSerialHost?.revokeRuntime(session.streamId);
        await browserExecutionHost.closeRuntime(session.streamId);

        if (session.nativeStop) {
            try { await session.nativeStop(); }
            catch (error) {
                console.warn('[ChildToolSession] Native cleanup remains unconfirmed', { streamId: session.streamId, code: error.code || 'SUBAPP_STOP_UNCONFIRMED' });

                return false;
            }

            handleChildToolProcessExit({ streamId: session.streamId, code: 0, signal: null, expected: true });

            return true;
        }

        const stopped = await stopChildToolSessionProcessWithDependencies(session, {
            fetchImpl: typeof fetch === 'function' ? fetch : undefined,
            getActiveProcesses: getActiveCmdProcesses,
            isPidAlive,
            killProcessTree: killRegisteredProcessTree,
            killStream: killCmdProcess,
        });

        // Windows may confirm termination before Node delivers the close event.
        if (stopped) {
            handleChildToolProcessExit({ streamId: session.streamId, code: null, signal: null, expected: true });
        }

        return stopped;
    });

    session.stopPromise = stopPromise;

    try {
        const stopped = await stopPromise;

        if (!stopped && session.stopPromise === stopPromise) session.stopPromise = null;

        return stopped;
    } catch (error) {
        if (session.stopPromise === stopPromise) session.stopPromise = null;

        throw error;
    } finally {
        session.stopping = false;
    }
}

async function stopAllChildToolSessions() {
    const result = await stopRegisteredChildToolSessions();

    notifyWindowShutdown();

    const transports = await Promise.allSettled([browserExecutionHost.closeAll(), nodeControlBroker.closeAll()]);

    return { ...result, complete: result.complete && transports.every(item => item.status === 'fulfilled') };
}

function deliverChildToolProcessMessage(toolId, session, message) {
    if (!session?.messagePort || !(session.owners instanceof Map)) {
        return 0;
    }

    // Retain only the latest bounded negotiation record for controller handoff.
    // It is an opaque channel transcript, not product-specific interpretation.
    if (message?.type === 'aily-subapp-host-provider.negotiation.request') {
        try {
            session.lastProviderNegotiationRequest = normalizeProcessMessage(
                message, session.messagePort.maxMessageBytes,
            ).message;
        } catch (_) {
            delete session.lastProviderNegotiationRequest;
        }
    }

    const currentControllerOwnerId = electChildToolMessageControllerOwner(session);

    const orderedOwnerIds = Array.from(new Set([
        currentControllerOwnerId,
        ...Array.from(session.owners.values(), owner => owner.ownerId),
    ])).filter(Boolean);

    for (const ownerId of orderedOwnerIds) {
        const ownerWebContents = webContents.fromId(ownerId);

        if (!ownerWebContents || ownerWebContents.isDestroyed()) {
            clearChildToolMessageControllerBinding(session, ownerId);

            continue;
        }

        try {
            setChildToolMessageControllerOwner(session, ownerId);

            ownerWebContents.send('child-tool-session-message', {
                toolId,
                streamId: session.streamId,
                message,
            });

            return 1;
        } catch (error) {
            clearChildToolMessageControllerBinding(session, ownerId);

            console.warn('[ChildToolSession] process message delivery failed', {
                toolId,
                streamId: session.streamId,
                ownerId,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    return 0;
}

function routeChildToolProcessMessage(event) {
    const streamId = String(event?.streamId || '').trim();

    if (!streamId || !getCmdProcessMessagePortInfo(streamId)) return;

    const sessionEntry = Array.from(childToolSessions.entries())
        .find(([, session]) => session.streamId === streamId);

    if (sessionEntry) {
        if (browserOwnerBridge.handle(streamId, event.message)) return;
        if (nodeControlBroker.handle(streamId, event.message)) return;
        if (browserProcessBroker.handle(streamId, event.message)) return;

        if (handleSubappSafeStorageMessage(sessionEntry[0], streamId, event.message, safeStorage, sendCmdProcessMessage)) {
            return;
        }

        if (ailyHostAuthRelay?.handle(sessionEntry[0], sessionEntry[1].streamId, event.message)) {
            return;
        }

        deliverChildToolProcessMessage(sessionEntry[0], sessionEntry[1], event.message);

        return;
    }

    bufferPendingChildToolProcessMessage(streamId, event);
}

function bufferPendingChildToolProcessMessage(streamId, event) {
    if (!pendingChildToolProcessMessages.has(streamId)) {
        while (pendingChildToolProcessMessages.size >= CHILD_TOOL_PENDING_STREAM_LIMIT) {
            pendingChildToolProcessMessages.delete(pendingChildToolProcessMessages.keys().next().value);
        }

        pendingChildToolProcessMessages.set(streamId, []);
    }

    const pending = pendingChildToolProcessMessages.get(streamId);

    pending.push({
        message: event.message,
        sizeBytes: Number(event.sizeBytes) || 0,
    });

    while (pending.length > CHILD_TOOL_PENDING_MESSAGE_LIMIT) pending.shift();

    trimPendingChildToolProcessMessages();
}

function trimPendingChildToolProcessMessages() {
    while (pendingChildToolMessageBytes() > CHILD_TOOL_PENDING_TOTAL_BYTES) {
        const oldestStreamId = pendingChildToolProcessMessages.keys().next().value;
        const oldest = pendingChildToolProcessMessages.get(oldestStreamId);

        oldest?.shift();

        if (!oldest?.length) pendingChildToolProcessMessages.delete(oldestStreamId);
    }
}

function pendingChildToolMessageBytes() {
    return Array.from(pendingChildToolProcessMessages.values())
        .flat()
        .reduce((total, entry) => total + entry.sizeBytes, 0);
}

function flushPendingChildToolProcessMessages(toolId, session) {
    const pending = pendingChildToolProcessMessages.get(session.streamId) || [];

    pendingChildToolProcessMessages.delete(session.streamId);

    for (const entry of pending) {
        if (handleSubappSafeStorageMessage(toolId, session.streamId, entry.message, safeStorage, sendCmdProcessMessage)) continue;
        if (ailyHostAuthRelay?.handle(toolId, session.streamId, entry.message)) continue;

        deliverChildToolProcessMessage(toolId, session, entry.message);
    }
}

onCmdProcessMessage(routeChildToolProcessMessage);
onCmdProcessExit(handleChildToolProcessExit);

function handleChildToolProcessExit(event) {
    void localGattHost?.closeRuntime(event.streamId).catch(error => {
        console.warn('[LocalGatt] Runtime exit cleanup requires retry', error.message);
    });

    void localNetworkHost?.closeRuntime(event.streamId).catch(error => {
        console.warn('[LocalNetwork] Runtime exit cleanup requires retry', error.message);
    });

    void localSerialHost?.revokeRuntime(event.streamId).catch(error => {
        console.warn('[LocalSerial] Runtime exit cleanup requires retry', error.message);
    });

    nodeControlBroker.runtimeExited(event.streamId);

    void browserExecutionHost.closeRuntime(event.streamId).catch(error => {
        console.warn('[BrowserExecution] Runtime exit teardown remains unconfirmed', error.message);
    });

    pendingChildToolProcessMessages.delete(event.streamId);
    ailyHostAuthRelay?.releaseProcess(event.streamId);

    for (const [toolId, session] of childToolSessions) {
        if (session.streamId !== event.streamId || session.exit) continue;

        session.exit = {
            code: event.code,
            signal: event.signal,
            expected: event.expected || session.stopping === true || applicationIsQuitting,
            ...(event.terminal ? { terminal: { ...event.terminal } } : {}),
        };

        clearChildToolMessageControllerBinding(session);
        delete session.lastProviderNegotiationRequest;
        cancelChildToolRelease(session);
        console.info('[ChildToolSession] Runtime exited', { toolId, streamId: event.streamId, ...session.exit });
        broadcastChildToolSessionStateChanged();
    }
}

function scheduleChildToolRelease(toolId, session) {
    if (!session || session.releaseTimer) {
        return;
    }

    if (session.hostInfo?.persistent === true) {
        console.info('[ChildToolSession] Persistent Runtime retained after final lease release', {
            toolId,
            streamId: session.streamId,
        });

        return;
    }

    console.info('[ChildToolSession] Runtime release scheduled', {
        toolId,
        streamId: session.streamId,
        graceMs: CHILD_TOOL_RELEASE_GRACE_MS,
    });

    session.releaseTimer = setTimeout(() => {
        session.releaseTimer = null;

        if (childToolOwnerCount(session) > 0) {
            console.info('[ChildToolSession] Runtime release cancelled by active lease', {
                toolId,
                streamId: session.streamId,
                refCount: childToolOwnerCount(session),
            });

            return;
        }

        console.info('[ChildToolSession] Runtime stopping after final lease release', {
            toolId,
            streamId: session.streamId,
        });

        void stopChildToolSessionProcess(session).then(stopped => {
            if (!stopped || childToolSessions.get(toolId) !== session) return;

            pendingChildToolProcessMessages.delete(session.streamId);
            childToolSessions.delete(toolId);
            broadcastChildToolSessionStateChanged();
        }).catch(() => {
            console.warn('[ChildToolSession] Release failed; Runtime registration retained', { toolId, streamId: session.streamId });
        });
    }, CHILD_TOOL_RELEASE_GRACE_MS);
}

function releaseChildToolSession(toolIdOrPayload, ownerId) {
    const payload = toolIdOrPayload && typeof toolIdOrPayload === 'object'
        ? toolIdOrPayload
        : { toolId: toolIdOrPayload };

    const normalizedToolId = sanitizeChildToolId(payload.toolId);
    const session = childToolSessions.get(normalizedToolId);

    if (!session) {
        return { success: false, reason: 'not-found' };
    }

    const expectedStreamId = String(payload.streamId || '').trim();

    if (expectedStreamId && session.streamId !== expectedStreamId) {
        return {
            success: false,
            reason: 'stale-session',
            currentStreamId: session.streamId,
        };
    }

    const releaseResult = releaseChildToolOwner(session, ownerId, payload.leaseId);

    if (!releaseResult.success) {
        return {
            success: false,
            reason: releaseResult.reason,
            session: cloneChildToolSession(session),
        };
    }

    if (childToolOwnerCount(session) === 0) {
        scheduleChildToolRelease(normalizedToolId, session);
    }

    console.info('[ChildToolSession] lease released', {
        toolId: normalizedToolId,
        streamId: session.streamId,
        ownerId,
        leaseId: String(payload.leaseId || ''),
        refCount: childToolOwnerCount(session),
    });

    return { success: true, session: cloneChildToolSession(session) };
}

function releaseChildToolSessionsForOwner(ownerId, reason = 'destroyed') {
    void localGattHost?.closeSender(ownerId).catch(error => {
        console.warn('[LocalGatt] Renderer cleanup requires retry', error.message);
    });

    void localNetworkHost?.closeSender(ownerId).catch(error => {
        console.warn('[LocalNetwork] Renderer cleanup requires retry', error.message);
    });

    void localSerialHost?.revokeSender(ownerId).catch(error => {
        console.warn('[LocalSerial] Renderer cleanup requires retry', error.message);
    });

    let controllerReleased = false;

    for (const session of childToolSessions.values()) {
        controllerReleased = clearChildToolMessageControllerBinding(session, ownerId) || controllerReleased;
    }

    const released = releaseChildToolOwnerFromSessions(childToolSessions, ownerId);

    for (const { toolId, session } of released) {
        console.info('[ChildToolSession] renderer owner released', {
            toolId,
            streamId: session.streamId,
            ownerId,
            reason,
            refCount: childToolOwnerCount(session),
        });

        if (childToolOwnerCount(session) === 0) {
            scheduleChildToolRelease(toolId, session);
        }
    }

    if (released.length > 0 || controllerReleased) {
        broadcastChildToolSessionStateChanged();
    }
}

function trackChildToolSessionOwner(webContents) {
    const ownerId = Number(webContents?.id);

    if (!Number.isInteger(ownerId) || ownerId <= 0 || childToolOwnerCleanupRegistrations.has(ownerId)) {
        return ownerId;
    }

    childToolOwnerCleanupRegistrations.add(ownerId);
    webContents.on('render-process-gone', () => releaseChildToolSessionsForOwner(ownerId));

    webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) releaseChildToolSessionsForOwner(ownerId);
    });

    webContents.once('destroyed', () => {
        childToolOwnerCleanupRegistrations.delete(ownerId);
        releaseChildToolSessionsForOwner(ownerId, 'destroyed');
    });

    return ownerId;
}

async function restartChildToolSession(toolIdOrPayload, ownerId) {
    const payload = toolIdOrPayload && typeof toolIdOrPayload === 'object'
        ? toolIdOrPayload : { toolId: toolIdOrPayload };

    const normalizedToolId = sanitizeChildToolId(payload.toolId);
    const session = childToolSessions.get(normalizedToolId);

    if (!session) {
        return { success: false, reason: 'not-found' };
    }
    const onlyIfIdle = payload.onlyIfIdle === true;
    if (onlyIfIdle && (normalizedToolId !== 'aily-chat' || !payload.streamId || payload.restartShared === true)) {
        return { success: false, reason: 'chat-not-idle' };
    }
    const authorization = authorizeChildToolRestart(session, ownerId, payload);

    if (!authorization.success) return authorization;
    if (onlyIfIdle) {
        const processId = () => getActiveCmdProcesses().find(item => item.streamId === payload.streamId)?.pid;
        const pid = processId();
        const { leaseRevision } = session;
        const url = session.hostInfo?.url;
        // Allow an incoming lease or explicit restart to take precedence
        // while either HTTP request is pending.
        const isCurrent = () => !applicationIsQuitting && !session.exit && !session.stopping
            && !session.restartPromise && childToolSessions.get(normalizedToolId) === session
            && session.leaseRevision === leaseRevision && session.hostInfo?.url === url
            && authorizeChildToolRestart(session, ownerId, payload).success
            && pid > 0 && processId() === pid;
        if (session.idleRestartPending
            || (payload.expectedVersion && session.hostInfo?.runtimeConfig?.version !== payload.expectedVersion)
            || !isCurrent()) return { success: false, reason: 'chat-not-idle' };
        session.idleRestartPending = true;
        try {
            if (!await prepareIdleChatRestart(url, isCurrent) || !isCurrent()) {
                return { success: false, reason: 'chat-not-idle' };
            }
        } finally {
            session.idleRestartPending = false;
        }
    }
    if (session.restartPromise) return session.restartPromise;

    const task = (async () => {
        cancelChildToolRelease(session);

        const stopped = await stopChildToolSessionProcess(session);

        if (!stopped) {
            return { success: false, reason: 'process-still-running' };
        }

        pendingChildToolProcessMessages.delete(session.streamId);

        if (childToolSessions.get(normalizedToolId) === session) childToolSessions.delete(normalizedToolId);

        return { success: true };
    })();

    session.restartPromise = task;

    try {
        return await task;
    } finally {
        session.restartPromise = null;
    }
}

function resolveChildToolIdsForCatalogId(catalogId, includeDependencies = false) {
    const id = sanitizeChildToolId(catalogId);

    if (!id) return [];

    const dependants = includeDependencies ? [...childToolSessions.entries()]
        .filter(([, session]) => session.nativePackageDependencies?.includes(id)).map(([toolId]) => toolId) : [];

    try {
        const { TOOL_ID_ALIASES } = require('./subapp-manager');
        const aliased = TOOL_ID_ALIASES[id];

        return Array.from(new Set([id, aliased, ...dependants].filter(Boolean)));
    } catch (_) {
        return [id, ...dependants];
    }
}

function getRunningSubappConfig(catalogId) {
    for (const toolId of resolveChildToolIdsForCatalogId(catalogId)) {
        const session = childToolSessions.get(toolId);

        if (session?.hostInfo?.runtimeConfig && isChildToolSessionAlive(session)) return session.hostInfo.runtimeConfig;
    }

    return null;
}

function listChildToolHoldersForCatalogId(catalogId) {
    const id = sanitizeChildToolId(catalogId);

    if (!id) return [];

    const toolIds = resolveChildToolIdsForCatalogId(id, true);
    const holders = [];

    for (const toolId of toolIds) {
        const session = childToolSessions.get(toolId);

        if (!session) continue;

        const pid = Number.isInteger(session?.hostInfo?.pid)
            ? session.hostInfo.pid
            : null;

        holders.push({
            pid,
            name: toolId,
            toolId,
            source: 'child-tool-session',
        });
    }

    for (const { streamId, pid, subappLaunchId, subappPackageDependencies } of getActiveCmdProcesses()) {
        if (subappLaunchId && (toolIds.includes(subappLaunchId) || subappPackageDependencies?.includes(id))
            && childToolSessions.get(subappLaunchId)?.streamId !== streamId) {
            holders.push({ pid, name: subappLaunchId, toolId: subappLaunchId, source: 'child-tool-startup' });
        }
    }

    return holders;
}

async function forceStopChildToolByCatalogId(catalogId) {
    const id = sanitizeChildToolId(catalogId);

    if (!id) return { success: false, reason: 'not-found' };

    const toolIds = resolveChildToolIdsForCatalogId(id, true);
    let stopped = false;
    let failed = false;

    for (const toolId of toolIds) {
        const session = childToolSessions.get(toolId);

        if (!session) continue;

        cancelChildToolRelease(session);

        const processStopped = await stopChildToolSessionProcess(session);

        if (!processStopped) {
            failed = true;

            continue;
        }

        if (session.streamId) {
            pendingChildToolProcessMessages.delete(session.streamId);
        }

        if (childToolSessions.get(toolId) === session) childToolSessions.delete(toolId);

        stopped = true;
    }

    if (stopped) {
        broadcastChildToolSessionStateChanged();
    }

    // A native command holds the exact packages before its ready message.
    for (const { streamId, subappLaunchId, subappPackageDependencies } of getActiveCmdProcesses()) {
        if (!subappPackageDependencies || !subappLaunchId
            || !(toolIds.includes(subappLaunchId) || subappPackageDependencies.includes(id))
            || childToolSessions.get(subappLaunchId)?.streamId === streamId) continue;

        if (await killCmdProcess(streamId)) stopped = true;
        else if (getActiveCmdProcesses().some(process => process.streamId === streamId)) failed = true;
    }

    return {
        success: stopped && !failed,
        reason: failed ? 'process-still-running' : stopped ? undefined : 'not-found'
    };
}

function isChildToolSessionAlive(session) {
    if (!session || session.exit || session.stopping) {
        return false;
    }

    if (session.streamId && getActiveCmdProcesses().some(processInfo => processInfo.streamId === session.streamId)) {
        return true;
    }

    return isPidAlive(session?.hostInfo?.pid);
}

function listChildToolSessions() {
    const activeProcesses = new Map(
        getActiveCmdProcesses().map((processInfo) => [processInfo.streamId, processInfo])
    );

    return Array.from(childToolSessions.entries()).map(([toolId, session]) => {
        const processInfo = session?.streamId ? activeProcesses.get(session.streamId) : null;
        const running = !session.exit && (!!processInfo || isPidAlive(session?.hostInfo?.pid));

        return {
            toolId,
            streamId: session?.streamId || '',
            hostInfo: session?.hostInfo || null,
            messagePort: session?.messagePort ? { ...session.messagePort } : null,
            refCount: childToolOwnerCount(session),
            running,
            ...(session.exit ? { exit: session.exit } : {}),
            pid: processInfo?.pid ?? session?.hostInfo?.pid,
            command: processInfo?.command || '',
            cwd: processInfo?.cwd || '',
            durationMs: processInfo?.durationMs || 0,
        };
    });
}

/** @type {import('electron').BrowserWindow[]} */
let subWindowPool = [];
/** @type {boolean} */
let subWindowReplenishScheduled = false;

function scheduleReplenishSubWindowPool(loadBasePage) {
    if (applicationIsQuitting) {
        return;
    }

    if (subWindowReplenishScheduled) {
        return;
    }

    subWindowReplenishScheduled = true;

    setImmediate(() => {
        subWindowReplenishScheduled = false;

        if (applicationIsQuitting) {
            return;
        }

        replenishSubWindowPool(loadBasePage);
    });
}

/**
 * 创建不可见（opacity 0）、不出现在任务栏的预缓冲子窗口并完成首屏加载�?
 * Windows 上不可设 transparent: true，否则会禁用 thickFrame 带来的边缘吸附与标题栏双击最大化�?
 */
function pushPooledSubWindow(loadBasePage) {
    if (applicationIsQuitting) {
        return;
    }

    try {
        const win = new BrowserWindow({
            frame: shouldUseNativeMacFrame(),
            show: false,
            opacity: 0,
            backgroundColor: getSubWindowBackgroundColor(),
            skipTaskbar: true,
            autoHideMenuBar: true,
            thickFrame: true,
            closable: true,
            titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
            alwaysOnTop: false,
            width: 800,
            height: 600,
            minWidth: SUBAPP_SUB_WINDOW_MINIMUM_SIZE.width,
            minHeight: SUBAPP_SUB_WINDOW_MINIMUM_SIZE.height,
            webPreferences: getSubWindowWebPreferences(),
        });

        const onClosedWhilePooled = () => {
            const idx = subWindowPool.indexOf(win);

            if (idx !== -1) {
                subWindowPool.splice(idx, 1);
            }

            delete win.__subWindowPoolClosedHandler;

            if (!applicationIsQuitting) {
                scheduleReplenishSubWindowPool(loadBasePage);
            }
        };

        win.__subWindowPoolClosedHandler = onClosedWhilePooled;

        win.once('closed', onClosedWhilePooled);
        subWindowPool.push(win);
        loadBasePage(win.webContents);
    } catch (e) {
        console.warn('[SubWindowPool] 预缓冲子窗口创建失败:', e.message);
    }
}

function replenishSubWindowPool(loadBasePage) {
    if (applicationIsQuitting) {
        return;
    }

    while (subWindowPool.length < SUB_WINDOW_POOL_SIZE) {
        const prevLen = subWindowPool.length;

        pushPooledSubWindow(loadBasePage);

        if (subWindowPool.length === prevLen) {
            break;
        }
    }
}

/**
 * 从池中取出窗口后移除池的 closed 监听并触发补位�?
 * @param {import('electron').BrowserWindow} win
 * @param {(wc: import('electron').WebContents) => void} loadBasePage
 */

function removePoolHandlersFromWin(win, loadBasePage) {
    const h = win.__subWindowPoolClosedHandler;

    if (typeof h === 'function') {
        win.removeListener('closed', h);
        delete win.__subWindowPoolClosedHandler;
    }

    scheduleReplenishSubWindowPool(loadBasePage);
}

/**
 * 将子窗口居中到「主窗口当前所在显示器」的工作区内（多屏跟随主窗口）�?
 * @param {import('electron').BrowserWindow} subWindow
 * @param {import('electron').BrowserWindow | null} mainWin
 * @param {number} width
 * @param {number} height
 */
function centerSubWindowOnMainDisplay(
    subWindow,
    mainWin,
    width,
    height,
    minimumSize = BUILTIN_SUB_WINDOW_MINIMUM_SIZE,
) {
    try {
        if (!subWindow || subWindow.isDestroyed()) {
            return;
        }

        const wa =
            mainWin && !mainWin.isDestroyed()
                ? screen.getDisplayMatching(mainWin.getBounds()).workArea
                : screen.getPrimaryDisplay().workArea;

        const w = Math.min(Math.max(minimumSize.width, width), wa.width);
        const h = Math.min(Math.max(minimumSize.height, height), wa.height);
        const x = Math.round(wa.x + Math.max(0, (wa.width - w) / 2));
        const y = Math.round(wa.y + Math.max(0, (wa.height - h) / 2));

        subWindow.setBounds({ x, y, width: w, height: h });
    } catch (e) {
        console.warn('[SubWindowPool] 子窗口居中定位失�?', e.message);
    }
}

function simulatorWindowBounds(ownerWindow) {
    const { workArea } = ownerWindow
        ? screen.getDisplayMatching(ownerWindow.getBounds())
        : screen.getPrimaryDisplay();

    const minWidth = Math.min(1179, workArea.width);
    const minHeight = Math.min(806, workArea.height);

    return {
        x: workArea.x + Math.round((workArea.width - minWidth) / 2),
        y: workArea.y + Math.round((workArea.height - minHeight) / 2),
        width: minWidth,
        height: minHeight,
        minWidth,
        minHeight,
    };
}

/**
 * 在窗口展示前一次性确定显示器、位置和尺寸；未提供显式位置时保持主窗口所在屏居中。
 */
function placeSubWindowBeforeReveal(
    subWindow,
    mainWin,
    options,
    width,
    height,
    minimumSize = BUILTIN_SUB_WINDOW_MINIMUM_SIZE,
) {
    try {
        if (!subWindow || subWindow.isDestroyed()) return;

        const displays = screen.getAllDisplays();

        const mainDisplay = mainWin && !mainWin.isDestroyed()
            ? screen.getDisplayMatching(mainWin.getBounds())
            : screen.getPrimaryDisplay();

        const requestedDisplayId = options && options.displayId;

        const targetDisplay = requestedDisplayId === undefined || requestedDisplayId === null
            ? mainDisplay
            : displays.find(display => String(display.id) === String(requestedDisplayId)) || mainDisplay;

        const workArea = targetDisplay.workArea;
        const requestedWidth = Number.isFinite(Number(width)) ? Math.round(Number(width)) : 800;
        const requestedHeight = Number.isFinite(Number(height)) ? Math.round(Number(height)) : 600;
        const nextWidth = clampNumber(requestedWidth, minimumSize.width, workArea.width);
        const nextHeight = clampNumber(requestedHeight, minimumSize.height, workArea.height);

        const relativeToDisplay = requestedDisplayId !== undefined
            && requestedDisplayId !== null
            && options.relativeToDisplay !== false;

        const hasX = Number.isFinite(Number(options && options.x));
        const hasY = Number.isFinite(Number(options && options.y));
        const requestedX = hasX ? Math.round(Number(options.x)) : Math.round((workArea.width - nextWidth) / 2);
        const requestedY = hasY ? Math.round(Number(options.y)) : Math.round((workArea.height - nextHeight) / 2);

        const candidate = {
            x: relativeToDisplay || !hasX ? workArea.x + requestedX : requestedX,
            y: relativeToDisplay || !hasY ? workArea.y + requestedY : requestedY,
            width: nextWidth,
            height: nextHeight,
        };

        const bounds = options && options.clampToWorkArea === false
            ? candidate
            : clampBoundsToWorkArea(candidate, workArea, {
                width: minimumSize.width,
                height: minimumSize.height,
            });

        if (subWindow.isFullScreen()) subWindow.setFullScreen(false);
        if (subWindow.isMinimized()) subWindow.restore();
        if (subWindow.isMaximized()) subWindow.unmaximize();

        subWindow.setBounds(bounds);
    } catch (e) {
        console.warn('[SubWindowPool] 子窗口初始定位失败:', e.message);
        centerSubWindowOnMainDisplay(subWindow, mainWin, width, height, minimumSize);
    }
}

function clampNumber(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

function waitForWindowEvent(senderWindow, event, action) {
    let settle;

    const happened = new Promise(resolve => {
        settle = resolve;
    });

    senderWindow.once(event, settle);

    try {
        action();
    } catch (error) {
        senderWindow.removeListener(event, settle);

        throw error;
    }

    return Promise.race([
        happened,
        new Promise(resolve => setTimeout(resolve, 1000)),
    ]).finally(() => senderWindow.removeListener(event, settle));
}

async function setCurrentWindowSize(senderWindow, requestedWidth, requestedHeight) {
    if (!senderWindow || senderWindow.isDestroyed()) {
        return { success: false, error: 'window-not-found' };
    }

    const width = Math.round(Number(requestedWidth));
    const height = Math.round(Number(requestedHeight));

    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return { success: false, error: 'invalid-size' };
    }

    const display = screen.getDisplayMatching(senderWindow.getBounds());
    const workArea = display.workArea;
    const [minWidth, minHeight] = senderWindow.getMinimumSize();
    const nextWidth = clampNumber(width, minWidth || 1, workArea.width);
    const nextHeight = clampNumber(height, minHeight || 1, workArea.height);
    const currentBounds = senderWindow.getBounds();
    const centerX = currentBounds.x + currentBounds.width / 2;
    const centerY = currentBounds.y + currentBounds.height / 2;

    if (senderWindow.isFullScreen()) {
        await waitForWindowEvent(senderWindow, 'leave-full-screen', () => senderWindow.setFullScreen(false));
    }

    if (senderWindow.isMaximized()) {
        await waitForWindowEvent(senderWindow, 'unmaximize', () => senderWindow.unmaximize());
    }

    // setBounds changes the outer frame. On a frameless Windows window the web
    // page keeps its previous size, and getBounds is a couple of pixels larger
    // than the requested content. Size the client area, then apply once more
    // after the native resize has been processed.
    const apply = () => {
        senderWindow.setContentBounds({
            x: clampNumber(
                Math.round(centerX - nextWidth / 2),
                workArea.x,
                workArea.x + workArea.width - nextWidth
            ),
            y: clampNumber(
                Math.round(centerY - nextHeight / 2),
                workArea.y,
                workArea.y + workArea.height - nextHeight
            ),
            width: nextWidth,
            height: nextHeight,
        });
    };

    apply();

    if (process.platform === 'win32') {
        await new Promise(resolve => setTimeout(resolve, 50));

        if (!senderWindow.isDestroyed()) apply();
    }

    if (senderWindow.isDestroyed()) return { success: false, error: 'window-not-found' };

    const [contentWidth, contentHeight] = senderWindow.getContentSize();

    return {
        success: true,
        requested: { width, height },
        bounds: senderWindow.getBounds(),
        content: { width: contentWidth, height: contentHeight },
    };
}

function terminateAilyProcess() {
    console.info('[PROC_TRACE][APP_NAME_KILL_DISABLED]');
}

function registerWindowHandlers(mainWindow, options = {}) {
    installChatFrameIsolation(mainWindow.webContents.session);
    const stateController = options.windowStateController || createWindowStateController({ screen });

    registerSubappOwnerSupervisor(ipcMain, subappOwnerSupervisor);

    mainWindow.webContents.ipc.on('subapp-browser-theme', (event, theme) => {
        if (event.senderFrame === mainWindow.webContents.mainFrame) browserExecutionHost.setTheme(theme);
    });

    const authRelay = new AilyHostAuthRelay({
        readAccessToken: options.readAccessToken,
        sendToRenderer: payload => mainWindow.webContents.send('child-tool-host-auth-request', payload),
        sendToProcess: sendCmdProcessMessage,
    });

    ailyHostAuthRelay = authRelay;

    const resolveRendererUrl = typeof options.resolveRendererUrl === 'function'
        ? options.resolveRendererUrl
        : null;

    const onAuthResponse = (event, payload = {}) => {
        if (event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) return;
        const relayId = typeof payload.relayId === 'string' ? payload.relayId.trim() : '';

        if (!relayId) return;

        authRelay.complete(relayId, payload.result);
    };

    const onAuthReady = (event, payload = {}) => {
        if (event.sender === mainWindow.webContents
            && payload.generation > 0
            && payload.generation === options.getRendererGeneration?.()) authRelay.rendererReady();
    };
    const onAuthState = (event, data) => {
        if (event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) return;
        authRelay.setAccount(data?.authenticated === true ? data.user?.id : undefined);
    };
    ipcMain.on('host-auth-state-changed', onAuthState);
    ipcMain.on('child-tool-host-auth-response', onAuthResponse);
    ipcMain.on('renderer-ready', onAuthReady);

    mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) authRelay.rendererUnavailable();
    });

    mainWindow.webContents.on('render-process-gone', () => authRelay.rendererUnavailable());

    mainWindow.once('closed', () => {
        ipcMain.removeListener('host-auth-state-changed', onAuthState);
        ipcMain.removeListener('child-tool-host-auth-response', onAuthResponse);
        ipcMain.removeListener('renderer-ready', onAuthReady);
        authRelay.close();
    });

    // 添加一个映射来存储已打开的窗�?
    const openWindows = new Map();
    const SETTINGS_WINDOW_URL = '/settings';
    let settingsWarmWindow = null;
    let settingsWarmWindowReady = false;
    let pendingSettingsOpenData = null;
    let settingsWarmCreateTimer = null;

    let codeViewerState = {
        code: '',
        selectedBlockId: null,
        selectedBlockIds: [],
        blockCodeMap: [],
        updatedAt: 0,
    };

    const sendCodeViewerState = (targetWindow) => {
        try {
            if (targetWindow && !targetWindow.isDestroyed() && targetWindow.webContents && !targetWindow.webContents.isDestroyed()) {
                targetWindow.webContents.send(CODE_VIEWER_STATE_CHANNEL, codeViewerState);
            }
        } catch (error) {
            console.error('[IPC] send blockly code-viewer state failed:', error.message);
        }
    };

    const broadcastCodeViewerState = () => {
        sendCodeViewerState(mainWindow);
        openWindows.forEach((subWindow) => sendCodeViewerState(subWindow));
    };

    const normalizeSubWindowUrl = (windowUrl) => {
        if (typeof windowUrl !== 'string') {
            return '';
        }

        const trimmedUrl = windowUrl.trim();

        if (!trimmedUrl) {
            return '';
        }

        const hashRouteIndex = trimmedUrl.indexOf('#/');
        const routeUrl = hashRouteIndex >= 0 ? trimmedUrl.slice(hashRouteIndex + 2) : trimmedUrl;

        return `/${routeUrl.replace(/^\/+/, '')}`;
    };

    const notifySubWindowState = (windowUrl, isOpen) => {
        try {
            if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
                mainWindow.webContents.send('sub-window-state-changed', {
                    path: normalizeSubWindowUrl(windowUrl),
                    open: !!isOpen,
                });
            }
        } catch (error) {
            console.error('Error sending sub-window-state-changed:', error.message);
        }
    };

    const notifyChildToolSessionStateChanged = () => {
        broadcastChildToolSessionStateChanged();
    };

    const applySubWindowClass = (targetWindow, windowUrl, requestedWindowClass = '') => {
        const windowClass = resolveChildWindowClass(windowUrl, requestedWindowClass);

        if (!targetWindow || targetWindow.isDestroyed()) {
            return windowClass;
        }

        targetWindow.__ailyWindowClass = windowClass;

        return windowClass;
    };

    /** Windows 普通顶层窗按用户最后选择的窗口调整 Z-order，不建立 Win32 owner 关系。 */
    const moveFocusedWindowToTop = (targetWindow) => {
        try {
            if (process.platform === 'win32'
                && targetWindow
                && !targetWindow.isDestroyed()
                && targetWindow.isVisible()
                && !targetWindow.isMinimized()
                && !targetWindow.isAlwaysOnTop()
                && typeof targetWindow.moveTop === 'function') {
                targetWindow.moveTop();
            }
        } catch (error) {
            console.warn('[WindowLayer] 聚焦窗口层级调整失败:', error.message);
        }
    };

    const focusSubWindow = (targetWindow) => {
        if (!targetWindow || targetWindow.isDestroyed()) {
            return false;
        }

        if (targetWindow.isMinimized()) {
            targetWindow.restore();
        }

        if (!targetWindow.isVisible()) {
            targetWindow.setOpacity(1);
            targetWindow.show();
        }

        if (typeof targetWindow.moveTop === 'function') {
            targetWindow.moveTop();
        }

        targetWindow.focus();

        return true;
    };

    const focusSubWindowByUrl = (windowUrl) => {
        const normalizedWindowUrl = normalizeSubWindowUrl(windowUrl);

        if (!normalizedWindowUrl) {
            return false;
        }

        const existingWindow = openWindows.get(normalizedWindowUrl);

        if (existingWindow && !existingWindow.isDestroyed()) {
            notifySubWindowState(normalizedWindowUrl, true);

            return focusSubWindow(existingWindow);
        }

        openWindows.delete(normalizedWindowUrl);

        return false;
    };

    const readSubWindowState = (windowUrl) => {
        const normalizedWindowUrl = normalizeSubWindowUrl(windowUrl);
        const targetWindow = normalizedWindowUrl ? openWindows.get(normalizedWindowUrl) : null;

        if (!targetWindow || targetWindow.isDestroyed()) {
            if (normalizedWindowUrl) {
                openWindows.delete(normalizedWindowUrl);
            }

            return {
                path: normalizedWindowUrl,
                open: false,
                visible: false,
                focused: false,
                minimized: false,
                maximized: false,
                fullScreen: false,
                alwaysOnTop: false,
                windowClass: resolveChildWindowClass(normalizedWindowUrl),
                parentWindowId: null,
                ownedByMainWindow: false,
                bounds: null,
            };
        }

        const display = screen.getDisplayMatching(targetWindow.getBounds());
        const primaryDisplay = screen.getPrimaryDisplay();
        const parentWindow = targetWindow.getParentWindow();

        return {
            path: normalizedWindowUrl,
            open: true,
            visible: targetWindow.isVisible(),
            focused: targetWindow.isFocused(),
            minimized: targetWindow.isMinimized(),
            maximized: targetWindow.isMaximized(),
            fullScreen: targetWindow.isFullScreen(),
            alwaysOnTop: targetWindow.isAlwaysOnTop(),
            windowClass: targetWindow.__ailyWindowClass
                || resolveChildWindowClass(normalizedWindowUrl),
            parentWindowId: parentWindow?.id ?? null,
            ownedByMainWindow: parentWindow === mainWindow,
            bounds: targetWindow.getBounds(),
            display: {
                id: display.id,
                label: display.label || '',
                scaleFactor: display.scaleFactor,
                rotation: display.rotation,
                bounds: display.bounds,
                workArea: display.workArea,
                primary: display.id === primaryDisplay.id,
            },
        };
    };

    const listDisplaySnapshots = () => {
        const primaryDisplay = screen.getPrimaryDisplay();

        return screen.getAllDisplays()
            .map((display) => ({
                id: display.id,
                label: display.label || '',
                scaleFactor: display.scaleFactor,
                rotation: display.rotation,
                bounds: display.bounds,
                workArea: display.workArea,
                primary: display.id === primaryDisplay.id,
            }))
            .sort((left, right) => Number(right.primary) - Number(left.primary)
                || left.bounds.x - right.bounds.x
                || left.bounds.y - right.bounds.y);
    };

    const listSubWindowEnvironment = () => {
        const windows = [];

        for (const [windowUrl, targetWindow] of openWindows.entries()) {
            if (!targetWindow || targetWindow.isDestroyed()) {
                openWindows.delete(windowUrl);

                continue;
            }

            windows.push(readSubWindowState(windowUrl));
        }

        return {
            success: true,
            mainWindow: mainWindow && !mainWindow.isDestroyed()
                ? {
                    open: true,
                    visible: mainWindow.isVisible(),
                    focused: mainWindow.isFocused(),
                    minimized: mainWindow.isMinimized(),
                    maximized: mainWindow.isMaximized(),
                    fullScreen: mainWindow.isFullScreen(),
                    alwaysOnTop: mainWindow.isAlwaysOnTop(),
                    childWindowIds: mainWindow.getChildWindows().map(childWindow => childWindow.id),
                    bounds: mainWindow.getBounds(),
                    display: listDisplaySnapshots().find(display =>
                        display.id === screen.getDisplayMatching(mainWindow.getBounds()).id) || null,
                }
                : null,
            displays: listDisplaySnapshots(),
            windows,
        };
    };

    const prepareWindowForBoundsChange = (targetWindow) => {
        if (targetWindow.isFullScreen()) targetWindow.setFullScreen(false);
        if (targetWindow.isMinimized()) targetWindow.restore();
        if (targetWindow.isMaximized()) targetWindow.unmaximize();
    };

    const setSubWindowBoundsByUrl = async (windowUrl, options = {}) => {
        const normalizedWindowUrl = normalizeSubWindowUrl(windowUrl);
        const targetWindow = normalizedWindowUrl ? openWindows.get(normalizedWindowUrl) : null;

        if (!targetWindow || targetWindow.isDestroyed()) {
            return { success: false, error: 'window-not-found', path: normalizedWindowUrl };
        }

        const displays = screen.getAllDisplays();
        const requestedDisplayId = options.displayId;
        const currentBounds = targetWindow.getBounds();
        const currentDisplay = screen.getDisplayMatching(currentBounds);

        const targetDisplay = requestedDisplayId === undefined || requestedDisplayId === null
            ? currentDisplay
            : displays.find(display => String(display.id) === String(requestedDisplayId));

        if (!targetDisplay) {
            return {
                success: false,
                error: `display-not-found:${String(requestedDisplayId)}`,
                availableDisplays: listDisplaySnapshots(),
            };
        }

        const requestedBounds = options.bounds && typeof options.bounds === 'object' ? options.bounds : options;
        const numberOr = (value, fallback) => Number.isFinite(Number(value)) ? Math.round(Number(value)) : fallback;

        const relativeToDisplay = requestedDisplayId !== undefined
            && requestedDisplayId !== null
            && options.relativeToDisplay !== false;

        const currentRelativeX = currentBounds.x - currentDisplay.workArea.x;
        const currentRelativeY = currentBounds.y - currentDisplay.workArea.y;
        const rawX = numberOr(requestedBounds.x, targetDisplay.workArea.x + currentRelativeX);
        const rawY = numberOr(requestedBounds.y, targetDisplay.workArea.y + currentRelativeY);

        const candidate = {
            x: relativeToDisplay && Number.isFinite(Number(requestedBounds.x))
                ? targetDisplay.workArea.x + rawX
                : rawX,
            y: relativeToDisplay && Number.isFinite(Number(requestedBounds.y))
                ? targetDisplay.workArea.y + rawY
                : rawY,
            width: numberOr(requestedBounds.width, currentBounds.width),
            height: numberOr(requestedBounds.height, currentBounds.height),
        };

        const minimum = readSubWindowMinimumSize(targetWindow);
        const sizeClamped = clampBoundsToWorkArea(candidate, targetDisplay.workArea, minimum);

        const nextBounds = options.clampToWorkArea === false
            ? { ...sizeClamped, x: candidate.x, y: candidate.y }
            : sizeClamped;

        prepareWindowForBoundsChange(targetWindow);
        targetWindow.setBounds(nextBounds);

        if (options.focus === true) focusSubWindow(targetWindow);

        await new Promise(resolve => setTimeout(resolve, 120));

        return {
            success: true,
            requested: {
                displayId: requestedDisplayId ?? null,
                relativeToDisplay,
                clampToWorkArea: options.clampToWorkArea !== false,
                bounds: requestedBounds,
            },
            state: readSubWindowState(normalizedWindowUrl),
        };
    };

    const resolveArrangementDisplays = (options = {}) => {
        const allDisplays = screen.getAllDisplays();
        const requestedIds = Array.isArray(options.displayIds) ? [...new Set(options.displayIds.map(String))] : [];

        if (requestedIds.length > 0) {
            const selected = requestedIds
                .map(id => allDisplays.find(display => String(display.id) === id))
                .filter(Boolean);

            if (selected.length !== requestedIds.length) {
                const foundIds = new Set(selected.map(display => String(display.id)));

                return {
                    error: `display-not-found:${requestedIds.filter(id => !foundIds.has(id)).join(',')}`,
                    displays: [],
                };
            }

            return { displays: selected };
        }

        if (options.displayMode === 'all') {
            const current = screen.getDisplayMatching(mainWindow.getBounds());

            return {
                displays: [
                    current,
                    ...allDisplays.filter(display => display.id !== current.id)
                        .sort((left, right) => left.bounds.x - right.bounds.x || left.bounds.y - right.bounds.y),
                ],
            };
        }

        if (options.displayMode === 'primary') {
            return { displays: [screen.getPrimaryDisplay()] };
        }

        return { displays: [screen.getDisplayMatching(mainWindow.getBounds())] };
    };

    const arrangeSubWindows = async (options = {}) => {
        const layout = CHILD_WINDOW_LAYOUTS.includes(options.layout) ? options.layout : 'auto';

        const requestedPaths = Array.isArray(options.paths)
            ? [...new Set(options.paths.map(normalizeSubWindowUrl).filter(Boolean))]
            : [];

        const entries = [];
        const missingPaths = [];
        const candidates = requestedPaths.length > 0 ? requestedPaths : [...openWindows.keys()];

        for (const windowUrl of candidates) {
            const targetWindow = openWindows.get(windowUrl);

            if (!targetWindow || targetWindow.isDestroyed()) {
                openWindows.delete(windowUrl);
                missingPaths.push(windowUrl);

                continue;
            }

            entries.push({ path: windowUrl, window: targetWindow });
        }

        if (requestedPaths.length > 0 && missingPaths.length > 0) {
            return {
                success: false,
                error: 'window-not-found',
                missingPaths,
                message: '部分目标子窗口未打开；请先打开或 detach 后再排列。',
            };
        }

        if (entries.length === 0) {
            return { success: false, error: 'no-open-windows', message: '当前没有可排列的独立子窗口。' };
        }

        const displayResolution = resolveArrangementDisplays(options);

        if (displayResolution.error) {
            return {
                success: false,
                error: displayResolution.error,
                availableDisplays: listDisplaySnapshots(),
            };
        }

        const displays = displayResolution.displays.slice(0, entries.length);
        const baseCount = Math.floor(entries.length / displays.length);
        let remainder = entries.length % displays.length;
        let cursor = 0;
        const arranged = [];
        const displayResults = [];

        for (const display of displays) {
            const groupSize = baseCount + (remainder > 0 ? 1 : 0);
            remainder = Math.max(0, remainder - 1);
            const group = entries.slice(cursor, cursor + groupSize);

            cursor += groupSize;

            const calculation = calculateChildWindowLayout(layout, group.length, display.workArea, options);

            displayResults.push({
                displayId: display.id,
                requestedLayout: calculation.requestedLayout,
                resolvedLayout: calculation.resolvedLayout,
                windowCount: group.length,
            });

            group.forEach((entry, index) => {
                prepareWindowForBoundsChange(entry.window);

                const minimum = readSubWindowMinimumSize(entry.window);
                const bounds = clampBoundsToWorkArea(calculation.bounds[index], display.workArea, minimum);

                entry.window.setBounds(bounds);
                entry.window.show();
                arranged.push({ path: entry.path, bounds, displayId: display.id });
            });
        }

        if (options.focus !== false && entries[0]) focusSubWindow(entries[0].window);

        await new Promise(resolve => setTimeout(resolve, 160));

        return {
            success: true,
            requestedLayout: layout,
            displayMode: options.displayMode || 'current',
            displays: displayResults,
            windows: arranged.map(item => ({ ...item, state: readSubWindowState(item.path) })),
        };
    };

    const controlSubWindowByUrl = async (windowUrl, action) => {
        const normalizedWindowUrl = normalizeSubWindowUrl(windowUrl);
        const targetWindow = normalizedWindowUrl ? openWindows.get(normalizedWindowUrl) : null;

        if (!targetWindow || targetWindow.isDestroyed()) {
            return { success: false, error: 'window-not-found', state: readSubWindowState(normalizedWindowUrl) };
        }

        switch (String(action || '')) {
            case 'focus':
                focusSubWindow(targetWindow);

                break;
            case 'restore':
                if (targetWindow.isMinimized()) targetWindow.restore();

                targetWindow.show();
                targetWindow.focus();

                break;
            case 'minimize':
                targetWindow.minimize();

                break;
            case 'maximize':
                if (targetWindow.isMinimized()) targetWindow.restore();
                if (!targetWindow.isMaximized()) targetWindow.maximize();

                targetWindow.show();

                break;
            case 'unmaximize':
                if (targetWindow.isMaximized()) targetWindow.unmaximize();

                break;
            case 'close':
                targetWindow.close();

                break;
            default:
                return {
                    success: false,
                    error: `unsupported-window-action:${String(action || '')}`,
                    state: readSubWindowState(normalizedWindowUrl),
                };
        }

        await new Promise((resolve) => setTimeout(resolve, 120));

        return { success: true, state: readSubWindowState(normalizedWindowUrl) };
    };

    ipcMain.on('child-app-host-ready', (event, toolId) => {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (!win || win === mainWindow || win.isDestroyed() || typeof toolId !== 'string') return;
        win.__childAppHostToolId = toolId;
        win.emit('child-app-host-ready', toolId);
    });

    const requestChildAppHostCommand = (windowUrl, command, timeoutMs = 120000) => {
        const normalizedWindowUrl = normalizeSubWindowUrl(windowUrl);
        const targetWindow = normalizedWindowUrl ? openWindows.get(normalizedWindowUrl) : null;

        if (!targetWindow || targetWindow.isDestroyed()) {
            return Promise.resolve({ ok: false, message: `独立子应用窗口未打开: ${normalizedWindowUrl}` });
        }

        return new Promise((resolve) => {
            const requestId = `child-app-host-${Date.now()}-${Math.random().toString(16).slice(2)}`;
            const responseChannel = 'child-app-host-command-response';

            const finish = result => {
                clearTimeout(timer);
                clearTimeout(readyTimer);
                ipcMain.removeListener(responseChannel, listener);
                targetWindow.removeListener('closed', onClosed);
                targetWindow.removeListener('child-app-host-ready', sendWhenReady);
                resolve(result);
            };

            // A confirmed close can destroy the renderer before its IPC reply arrives.
            const onClosed = () => finish({ ok: command?.action === 'close' || command?.action === 'closeAll' });
            let readyTimer;
            const timer = setTimeout(() => {
                finish({ ok: false, message: `子应用宿主命令超时: ${command?.action || 'unknown'}` });
            }, timeoutMs);

            const listener = (event, payload = {}) => {
                if (event.sender !== targetWindow.webContents || payload.requestId !== requestId) {
                    return;
                }

                finish(payload.result && typeof payload.result === 'object'
                    ? payload.result
                    : { ok: false, message: '子应用宿主返回了无效结果' });
            };

            // A pooled BrowserWindow can exist before Angular has registered
            // the controller. Deliver once, to this window and tool only.
            const sendWhenReady = toolId => {
                if (toolId !== command?.toolId) return;
                targetWindow.removeListener('child-app-host-ready', sendWhenReady);
                clearTimeout(readyTimer);
                ipcMain.on(responseChannel, listener);
                try {
                    targetWindow.webContents.send('child-app-host-command', { requestId, command });
                } catch (error) {
                    finish({ ok: false, message: error.message, commandDispatched: false });
                }
            };
            targetWindow.once('closed', onClosed);
            if (command?.toolId && targetWindow.__childAppHostToolId !== command.toolId) {
                targetWindow.on('child-app-host-ready', sendWhenReady);
                readyTimer = setTimeout(() => {
                    finish({ ok: false, message: `子应用宿主尚未就绪: ${command.toolId}`, commandDispatched: false });
                }, 8000);
            } else {
                sendWhenReady(command?.toolId);
            }
        });
    };

    const loadSubWindowBasePage = (webContents) => {
        /** 池中仅占位，不加�?SPA 根页，避免出�?index / 首页再切目标页的闪屏；正式打开时再 load 路由 */
        webContents.loadURL('about:blank');
    };

    const resolveSubWindowRouteUrl = (routePath) => {
        return buildSubWindowRouteUrl(routePath, resolveRendererUrl);
    };

    /**
     * @param {import('electron').BrowserWindow} subWindow
     * @param {string} windowUrl
     */
    const attachSubWindowLifecycleListeners = (subWindow, windowUrl) => {
        subWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
            if (isMainFrame && !isInPlace) delete subWindow.__childAppHostToolId;
        });
        subWindow.on('focus', () => moveFocusedWindowToTop(subWindow));

        attachMacWindowCloseBridge(
            subWindow,
            () => {
                if (!subWindow.isDestroyed() && !subWindow.webContents.isDestroyed()) {
                    subWindow.webContents.send('window-close-request');
                }
            },
            {
                isQuitting: () => applicationIsQuitting,
                waitForChildHost: normalizeSubWindowRoutePath(windowUrl).startsWith('child-tool/'),
            },
        );

        subWindow.on('enter-full-screen', () => {
            try {
                if (subWindow && subWindow.webContents) {
                    subWindow.webContents.send('window-full-screen-changed', true);
                }
            } catch (error) {
                console.error('Error sending sub-window-full-screen-changed:', error.message);
            }
        });

        subWindow.on('leave-full-screen', () => {
            try {
                if (subWindow && subWindow.webContents) {
                    subWindow.webContents.send('window-full-screen-changed', false);
                }
            } catch (error) {
                console.error('Error sending sub-window-full-screen-changed:', error.message);
            }
        });

        subWindow.on('maximize', () => {
            try {
                if (subWindow && subWindow.webContents) {
                    subWindow.webContents.send('window-maximize-changed', true);
                }
            } catch (error) {
                console.error('Error sending window-maximize-changed:', error.message);
            }
        });

        subWindow.on('unmaximize', () => {
            try {
                if (subWindow && subWindow.webContents) {
                    subWindow.webContents.send('window-maximize-changed', false);
                }
            } catch (error) {
                console.error('Error sending window-maximize-changed:', error.message);
            }
        });

        subWindow.on('closed', () => {
            openWindows.delete(windowUrl);
            notifySubWindowState(windowUrl, false);
        });
    };

    const clearSettingsWarmReadyTimer = (win) => {
        if (win?.__settingsWarmReadyTimer) {
            clearTimeout(win.__settingsWarmReadyTimer);
            delete win.__settingsWarmReadyTimer;
        }
    };

    function scheduleSettingsWarmWindow(delayMs = 0) {
        if (applicationIsQuitting || settingsWarmCreateTimer
            || (settingsWarmWindow && !settingsWarmWindow.isDestroyed())) {
            return;
        }

        settingsWarmCreateTimer = setTimeout(() => {
            settingsWarmCreateTimer = null;

            createSettingsWarmWindow();
        }, delayMs);
    }

    function createSettingsWarmWindow() {
        if (applicationIsQuitting
            || (settingsWarmWindow && !settingsWarmWindow.isDestroyed())) {
            return;
        }

        let win;

        try {
            win = new BrowserWindow({
                frame: shouldUseNativeMacFrame(),
                show: false,
                opacity: 0,
                backgroundColor: getSubWindowBackgroundColor(),
                skipTaskbar: true,
                autoHideMenuBar: true,
                thickFrame: true,
                closable: true,
                titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
                alwaysOnTop: false,
                width: 700,
                height: 550,
                minWidth: BUILTIN_SUB_WINDOW_MINIMUM_SIZE.width,
                minHeight: BUILTIN_SUB_WINDOW_MINIMUM_SIZE.height,
                webPreferences: getSubWindowWebPreferences(),
            });
        } catch (error) {
            console.warn('[SettingsWindowWarmup] 创建窗口失败:', error.message);

            if (pendingSettingsOpenData) {
                scheduleSettingsWarmWindow(1000);
            }

            return;
        }

        settingsWarmWindow = win;
        settingsWarmWindowReady = false;
        win.__settingsWarmRetryDelayMs = 0;

        const replaceFailedWarmWindow = (reason) => {
            if (win.isDestroyed()) {
                return;
            }

            win.__settingsWarmRetryDelayMs = 1000;

            console.warn(`[SettingsWindowWarmup] ${reason}，稍后重试`);
            win.destroy();
        };

        win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
            if (!isMainFrame || errorCode === -3) {
                return;
            }

            replaceFailedWarmWindow(`页面加载失败 (${errorCode}: ${errorDescription})`);
        });

        win.webContents.on('render-process-gone', (_event, details) => {
            replaceFailedWarmWindow(`渲染进程退出 (${details.reason})`);
        });

        win.once('closed', () => {
            clearSettingsWarmReadyTimer(win);

            const wasActive = openWindows.get(SETTINGS_WINDOW_URL) === win;
            const retryDelayMs = Number(win.__settingsWarmRetryDelayMs) || 0;

            if (settingsWarmWindow === win) {
                settingsWarmWindow = null;
                settingsWarmWindowReady = false;
            }

            if (!applicationIsQuitting && (wasActive || retryDelayMs === 0 || pendingSettingsOpenData)) {
                scheduleSettingsWarmWindow(retryDelayMs);
            }
        });

        win.__settingsWarmReadyTimer = setTimeout(() => {
            if (settingsWarmWindow === win && !settingsWarmWindowReady) {
                replaceFailedWarmWindow('页面就绪超时');
            }
        }, 15000);

        try {
            void win.loadURL(resolveSubWindowRouteUrl('settings'))
                .catch(error => replaceFailedWarmWindow(`页面加载失败 (${error.message})`));
        } catch (error) {
            replaceFailedWarmWindow(`页面加载失败 (${error.message})`);
        }
    }

    function revealSettingsWarmWindow(data) {
        const win = settingsWarmWindow;

        if (!win || win.isDestroyed() || !settingsWarmWindowReady
            || openWindows.get(SETTINGS_WINDOW_URL) === win) {
            return false;
        }

        const width = data.width ? data.width : 700;
        const height = data.height ? data.height : 550;

        const minimumSize = resolveChildWindowMinimumSize(SETTINGS_WINDOW_URL, {
            width: data.minWidth,
            height: data.minHeight,
        }, 'builtin');

        try {
            applySubWindowClass(win, SETTINGS_WINDOW_URL, 'builtin');
            win.setAlwaysOnTop(!!data.alwaysOnTop);
            applySubWindowMinimumSize(win, minimumSize);
            placeSubWindowBeforeReveal(win, mainWindow, data, width, height, minimumSize);

            if (data.data || data.url || data.title) {
                win.webContents.send('window-init-data', {
                    url: data.url,
                    title: data.title,
                    data: data.data,
                });
            }

            win.setOpacity(1);
            win.setSkipTaskbar(false);

            if (!focusSubWindow(win)) {
                throw new Error('窗口已不可用');
            }
        } catch (e) {
            console.warn('[SettingsWindowWarmup] 显示窗口失败:', e.message);

            win.__settingsWarmRetryDelayMs = 1000;

            if (!win.isDestroyed()) {
                win.destroy();
            }

            return false;
        }

        pendingSettingsOpenData = null;

        openWindows.set(SETTINGS_WINDOW_URL, win);
        notifySubWindowState(SETTINGS_WINDOW_URL, true);
        attachSubWindowLifecycleListeners(win, SETTINGS_WINDOW_URL);

        return true;
    }

    const onSettingsWindowReady = (event) => {
        if (!settingsWarmWindow || settingsWarmWindow.isDestroyed()
            || event.sender !== settingsWarmWindow.webContents) {
            return;
        }

        settingsWarmWindowReady = true;

        clearSettingsWarmReadyTimer(settingsWarmWindow);

        if (pendingSettingsOpenData) {
            revealSettingsWarmWindow(pendingSettingsOpenData);
        }
    };

    ipcMain.on('settings-window-ready', onSettingsWindowReady);

    const onMainRendererReadyForSettingsWarmup = (event) => {
        if (!mainWindow.isDestroyed() && event.sender === mainWindow.webContents) {
            scheduleSettingsWarmWindow();
        }
    };

    ipcMain.on('renderer-ready', onMainRendererReadyForSettingsWarmup);

    mainWindow.once('closed', () => {
        ipcMain.removeListener('settings-window-ready', onSettingsWindowReady);
        ipcMain.removeListener('renderer-ready', onMainRendererReadyForSettingsWarmup);

        if (settingsWarmCreateTimer) {
            clearTimeout(settingsWarmCreateTimer);

            settingsWarmCreateTimer = null;
        }

        clearSettingsWarmReadyTimer(settingsWarmWindow);
    });

    mainWindow.on('focus', () => {
        try {
            moveFocusedWindowToTop(mainWindow);

            // 仅清除本功能设置�?Dock 角标，避免覆盖其它模块可能的徽章
            if (process.platform === 'darwin' && app.dock && typeof app.dock.getBadge === 'function') {
                try {
                    if (app.dock.getBadge() === '!') {
                        app.dock.setBadge('');
                    }
                } catch (_e) { /* dock API 不可用时忽略 */ }
            }

            if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
                mainWindow.webContents.send('window-focus');
            }
        } catch (error) {
            console.error('Error sending window-focus:', error.message);
        }
    });

    mainWindow.on('blur', () => {
        // 检查窗口是否已销毁以�?webContents 是否有效
        try {
            if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
                mainWindow.webContents.send('window-blur');
            }
        } catch (error) {
            console.error('Error sending window-blur:', error.message);
        }
    });

    mainWindow.on('enter-full-screen', () => {
        try {
            if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
                mainWindow.webContents.send('window-full-screen-changed', true);
            }
        } catch (error) {
            console.error('Error sending window-full-screen-changed:', error.message);
        }
    });

    mainWindow.on('leave-full-screen', () => {
        try {
            if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
                mainWindow.webContents.send('window-full-screen-changed', false);
            }
        } catch (error) {
            console.error('Error sending window-full-screen-changed:', error.message);
        }
    });

    // 为主窗口注册最大化/还原状态监�?
    mainWindow.on('maximize', () => {
        try {
            if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
                mainWindow.webContents.send('window-maximize-changed', true);
            }
        } catch (error) {
            console.error('Error sending window-maximize-changed:', error.message);
        }
    });

    mainWindow.on('unmaximize', () => {
        try {
            if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
                mainWindow.webContents.send('window-maximize-changed', false);
            }
        } catch (error) {
            console.error('Error sending window-maximize-changed:', error.message);
        }
    });

    ipcMain.on("window-open", (event, data) => {
        const normalizedWindowUrl = normalizeSubWindowUrl(data.path);

        const windowUrl = /^\/settings\/?(?:\?.*)?$/.test(normalizedWindowUrl)
            ? SETTINGS_WINDOW_URL
            : normalizedWindowUrl;

        const simulatorBounds = windowUrl === '/child-tool/simulator' && data.applyInitialBounds !== true
            ? simulatorWindowBounds(mainWindow)
            : null;

        const width = simulatorBounds?.width ?? (data.width || 800);
        const height = simulatorBounds?.height ?? (data.height || 600);
        const alwaysOnTop = data.alwaysOnTop ? data.alwaysOnTop : false;
        const needInitPayload = !!(data.data || data.url || data.title);
        const windowClass = resolveChildWindowClass(windowUrl, data.windowClass);

        const minimumSize = resolveChildWindowMinimumSize(windowUrl, {
            width: simulatorBounds?.minWidth ?? data.minWidth,
            height: simulatorBounds?.minHeight ?? data.minHeight,
        }, windowClass);

        // 检查是否已存在该URL的窗�?
        if (openWindows.has(windowUrl)) {
            const existingWindow = openWindows.get(windowUrl);

            // 确保窗口仍然有效
            if (existingWindow && !existingWindow.isDestroyed()) {
                applySubWindowClass(existingWindow, windowUrl, windowClass);
                applySubWindowMinimumSize(existingWindow, minimumSize);

                // 激活已存在的窗�?
                const currentBounds = existingWindow.getBounds();

                if (
                    data.applyInitialBounds === true
                    || currentBounds.width < minimumSize.width
                    || currentBounds.height < minimumSize.height
                ) {
                    placeSubWindowBeforeReveal(
                        existingWindow,
                        mainWindow,
                        data,
                        data.width ?? currentBounds.width,
                        data.height ?? currentBounds.height,
                        minimumSize,
                    );
                }

                notifySubWindowState(windowUrl, true);
                focusSubWindow(existingWindow);

                return;
            } else {
                // 如果窗口已被销毁，从映射中移除
                openWindows.delete(windowUrl);
            }
        }

        if (windowUrl === SETTINGS_WINDOW_URL) {
            pendingSettingsOpenData = data;

            if (!settingsWarmWindow || settingsWarmWindow.isDestroyed()) {
                settingsWarmWindow = null;

                createSettingsWarmWindow();
            }

            if (settingsWarmWindowReady) {
                revealSettingsWarmWindow(data);
            }

            return;
        }

        let subWindow = null;

        while (subWindowPool.length > 0) {
            const candidate = subWindowPool.shift();

            if (!candidate || candidate.isDestroyed()) {
                continue;
            }

            removePoolHandlersFromWin(candidate, loadSubWindowBasePage);

            subWindow = candidate;

            subWindow.setBackgroundColor(getSubWindowBackgroundColor());

            break;
        }

        if (!subWindow) {
            subWindow = new BrowserWindow({
                frame: shouldUseNativeMacFrame(),
                show: false,
                opacity: 0,
                backgroundColor: getSubWindowBackgroundColor(),
                autoHideMenuBar: true,
                thickFrame: true,
                closable: true,
                titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
                alwaysOnTop,
                width,
                height,
                minWidth: minimumSize.width,
                minHeight: minimumSize.height,
                webPreferences: getSubWindowWebPreferences(),
            });
        } else {
            try {
                subWindow.setAlwaysOnTop(!!alwaysOnTop);
            } catch (e) {
                console.warn('[SubWindowPool] 子窗口置顶设置失�?', e.message);
            }
        }

        applySubWindowClass(subWindow, windowUrl, windowClass);
        applySubWindowMinimumSize(subWindow, minimumSize);
        placeSubWindowBeforeReveal(subWindow, mainWindow, data, width, height, minimumSize);
        openWindows.set(windowUrl, subWindow);
        notifySubWindowState(windowUrl, true);
        attachSubWindowLifecycleListeners(subWindow, windowUrl);

        const sendInitToSubWindow = () => {
            if (needInitPayload) {
                subWindow.webContents.send('window-init-data', {
                    url: data.url,
                    title: data.title,
                    data: data.data,
                });
            }
        };

        const revealPooledSubWindow = () => {
            try {
                if (subWindow.isDestroyed()) {
                    return;
                }

                subWindow.setOpacity(1);
                subWindow.setSkipTaskbar(false);
                subWindow.show();
                subWindow.focus();
            } catch (e) {
                console.warn('[SubWindowPool] 显示子窗口失�?', e.message);
            }
        };

        let subWindowRevealFinalized = false;
        let revealFallbackTimer = null;

        const finalizeSubWindowReveal = () => {
            if (subWindowRevealFinalized || subWindow.isDestroyed()) {
                return;
            }

            subWindowRevealFinalized = true;

            if (revealFallbackTimer) {
                clearTimeout(revealFallbackTimer);

                revealFallbackTimer = null;
            }

            sendInitToSubWindow();
            revealPooledSubWindow();
        };

        const revealAfterRendererPaint = () => {
            if (subWindowRevealFinalized || subWindow.isDestroyed()) {
                return;
            }

            subWindow.webContents.executeJavaScript(
                'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
                true
            ).then(finalizeSubWindowReveal).catch(finalizeSubWindowReveal);
        };

        subWindow.once('ready-to-show', revealAfterRendererPaint);
        subWindow.webContents.once('did-finish-load', revealAfterRendererPaint);
        subWindow.webContents.once('did-navigate-in-page', revealAfterRendererPaint);

        revealFallbackTimer = setTimeout(revealAfterRendererPaint, 3000);

        // Electron can reject loadURL with ERR_FAILED before a closing window
        // reports isDestroyed(). Do not issue a second close for that navigation.
        let closingDuringLoad = false;
        const onNavigationClose = event => { closingDuringLoad = !event.defaultPrevented; };
        subWindow.on('close', onNavigationClose);
        subWindow.loadURL(resolveSubWindowRouteUrl(data.path)).catch(error => {
            if (closingDuringLoad || subWindow.isDestroyed() || error.code === 'ERR_ABORTED') return;
            console.error('[SubWindow] Renderer load failed', error.code || error.message);
            if (!subWindow.__childAppHostToolId && normalizeSubWindowRoutePath(windowUrl).startsWith('child-tool/')) {
                subWindow.close();
            }
        }).finally(() => subWindow.removeListener('close', onNavigationClose));
    });

    ipcMain.handle("window-focus-by-url", (_event, windowUrl) => {
        return focusSubWindowByUrl(windowUrl);
    });

    ipcMain.handle("window-state-by-url", (_event, windowUrl) => {
        return readSubWindowState(windowUrl);
    });

    ipcMain.handle("window-list", () => {
        return listSubWindowEnvironment();
    });

    ipcMain.handle("window-set-bounds-by-url", async (_event, payload = {}) => {
        return await setSubWindowBoundsByUrl(payload.path, payload);
    });

    ipcMain.handle("window-arrange", async (_event, payload = {}) => {
        return await arrangeSubWindows(payload);
    });

    ipcMain.handle("window-control-by-url", async (_event, payload = {}) => {
        return await controlSubWindowByUrl(payload.path, payload.action);
    });

    ipcMain.handle("child-app-host-command-by-url", (_event, payload = {}) => {
        const timeoutMs = Number(payload.timeoutMs);

        return requestChildAppHostCommand(
            payload.path,
            payload.command,
            Number.isFinite(timeoutMs)
                ? Math.max(100, Math.min(120000, Math.round(timeoutMs)))
                : 120000
        );
    });

    ipcMain.handle("child-tool-session-acquire", (event, toolIdOrPayload) => {
        if (applicationIsQuitting) return null;

        const payload = toolIdOrPayload && typeof toolIdOrPayload === 'object'
            ? toolIdOrPayload
            : { toolId: toolIdOrPayload, leaseId: 'legacy-renderer' };

        const normalizedToolId = sanitizeChildToolId(payload.toolId);
        const session = childToolSessions.get(normalizedToolId);

        if (!session?.hostInfo) {
            return null;
        }

        if (!isChildToolSessionAlive(session)) {
            cancelChildToolRelease(session);
            childToolSessions.delete(normalizedToolId);

            return null;
        }

        cancelChildToolRelease(session);

        const ownerId = trackChildToolSessionOwner(event.sender);
        const acquired = acquireChildToolOwner(session, ownerId, payload.leaseId || 'legacy-renderer');

        if (!acquired.success) {
            return null;
        }

        console.info('[ChildToolSession] shared lease acquired', {
            toolId: normalizedToolId,
            streamId: session.streamId,
            ownerId,
            leaseId: String(payload.leaseId || 'legacy-renderer'),
            refCount: childToolOwnerCount(session),
        });

        return cloneChildToolSession(session);
    });

    ipcMain.handle("child-tool-session-register", async (event, payload = {}) => {
        if (applicationIsQuitting) return { success: false, reason: 'application-quitting' };

        const toolId = sanitizeChildToolId(payload.toolId);

        if (!toolId || !payload.hostInfo || !payload.streamId) {
            return { success: false, reason: 'invalid-payload' };
        }

        const checkLaunch = () => {
            if (payload.subappLaunchToken === undefined) return undefined;

            const finish = subappLaunches.checkRegistration(payload.subappLaunchToken, event.sender, payload);

            if (!getActiveCmdProcesses().some(process => process.streamId === payload.streamId && process.subappLaunchId === toolId)) {
                throw new Error('Subapp process exited before registration.');
            }

            return finish;
        };

        let finishLaunch = checkLaunch();
        const messagePort = getCmdProcessMessagePortInfo(payload.streamId);
        const existing = childToolSessions.get(toolId);
        const ownerId = trackChildToolSessionOwner(event.sender);
        const leaseId = String(payload.leaseId || 'legacy-renderer');

        const registration = classifyChildToolSessionRegistration(
            existing,
            payload.streamId,
            isChildToolSessionAlive(existing),
        );

        if (registration === 'same-stream') {
            cancelChildToolRelease(existing);

            const acquired = acquireChildToolOwner(existing, ownerId, leaseId);

            if (acquired.success) finishLaunch?.();

            return acquired.success
                ? { success: true, session: cloneChildToolSession(existing) }
                : { success: false, reason: acquired.reason };
        }

        if (registration === 'reuse-existing') {
            cancelChildToolRelease(existing);

            const acquired = acquireChildToolOwner(existing, ownerId, leaseId);

            if (!acquired.success) {
                return { success: false, reason: acquired.reason };
            }

            console.info('[ChildToolSession] Concurrent Runtime start reused existing process', {
                toolId,
                existingStreamId: existing.streamId,
                candidateStreamId: payload.streamId,
                ownerId,
                leaseId,
                refCount: childToolOwnerCount(existing),
            });

            notifyChildToolSessionStateChanged();

            return { success: true, reused: true, session: cloneChildToolSession(existing) };
        }

        if (registration === 'replace-stale' && existing?.streamId) {
            cancelChildToolRelease(existing);
            await stopChildToolSessionProcess(existing);
            pendingChildToolProcessMessages.delete(existing.streamId);

            finishLaunch = checkLaunch();
        }

        if (applicationIsQuitting) return { success: false, reason: 'application-quitting' };

        const session = {
            hostInfo: payload.hostInfo,
            streamId: payload.streamId,
            messagePort,
            owners: new Map(),
            releaseTimer: null,
        };

        const acquired = acquireChildToolOwner(session, ownerId, leaseId);

        if (!acquired.success) {
            return { success: false, reason: acquired.reason };
        }

        childToolSessions.set(toolId, session);
        finishLaunch?.();

        console.info('[ChildToolSession] Runtime registered', {
            toolId,
            streamId: payload.streamId,
            ownerId,
            leaseId,
            refCount: childToolOwnerCount(session),
        });

        notifyChildToolSessionStateChanged();
        flushPendingChildToolProcessMessages(toolId, session);

        return { success: true, session: cloneChildToolSession(childToolSessions.get(toolId)) };
    });

    ipcMain.handle("child-tool-session-message-send", async (event, payload = {}) => {
        const toolId = sanitizeChildToolId(payload.toolId);
        const session = childToolSessions.get(toolId);

        const authorization = authorizeChildToolMessagePortSend(
            session,
            event.sender?.id,
            payload,
        );

        if (!authorization.success) return authorization;

        // This lifecycle namespace is issued only by the Main-owned View
        // broker. A legacy renderer controller cannot manufacture its context.
        if (typeof payload.message?.type === 'string' && payload.message.type.startsWith('aily-subapp-node-control.')) {
            return { success: false, reason: 'reserved-message-type' };
        }

        return await sendCmdProcessMessage(authorization.streamId, payload.message);
    });

    ipcMain.handle("child-tool-session-controller-bind", async (event, payload = {}) => {
        if (event.sender !== mainWindow.webContents) {
            return { success: false, reason: 'message-controller-not-authorized' };
        }

        const session = childToolSessions.get(sanitizeChildToolId(payload.toolId));
        const nextBinding = typeof payload.bindingId === 'string' ? payload.bindingId.trim() : '';

        if (session?.providerMessageController && payload.streamId === session.streamId
            && session.messagePort && !session.exit && !session.stopping && nextBinding && nextBinding.length <= 128
            && session.providerMessageController.bindingId !== nextBinding) {
            await localNetworkHost?.closeBinding({ senderId: session.providerMessageController.ownerId,
                toolId: payload.toolId, streamId: session.streamId, bindingId: session.providerMessageController.bindingId });

            await localGattHost?.closeBinding({ senderId: session.providerMessageController.ownerId,
                toolId: payload.toolId, streamId: session.streamId, bindingId: session.providerMessageController.bindingId });

            await localSerialHost?.revokeBinding(session.providerMessageController.ownerId, {
                toolId: payload.toolId, streamId: session.streamId, bindingId: session.providerMessageController.bindingId,
            });
        }

        const result = bindChildToolMessageController(
            session, event.sender.id, payload, mainWindow.webContents.id,
        );

        if (!result.success) return result;

        trackChildToolSessionOwner(event.sender);

        return {
            ...result,
            negotiationRequest: session.lastProviderNegotiationRequest || null,
        };
    });

    ipcMain.handle("child-tool-session-controller-unbind", async (event, payload = {}) => {
        if (event.sender !== mainWindow.webContents) {
            return { success: false, reason: 'message-controller-not-authorized' };
        }

        await localNetworkHost?.closeBinding({ senderId: event.sender.id, toolId: payload.toolId,
            streamId: payload.streamId, bindingId: payload.bindingId });

        await localGattHost?.closeBinding({ senderId: event.sender.id, toolId: payload.toolId,
            streamId: payload.streamId, bindingId: payload.bindingId });

        await localSerialHost?.revokeBinding(event.sender.id, payload);

        return unbindChildToolMessageController(
            childToolSessions.get(sanitizeChildToolId(payload.toolId)),
            event.sender.id, payload, mainWindow.webContents.id,
        );
    });

    ipcMain.handle("child-tool-session-release", (event, payload) => {
        const result = releaseChildToolSession(payload, event.sender?.id);

        notifyChildToolSessionStateChanged();

        return result;
    });

    ipcMain.handle("child-tool-session-restart", async (event, toolId) => {
        const result = await restartChildToolSession(toolId, event.sender?.id);

        notifyChildToolSessionStateChanged();

        return result;
    });

    ipcMain.handle("child-tool-session-unregister", (_event, payload = {}) => {
        const toolId = sanitizeChildToolId(payload.toolId);
        const session = childToolSessions.get(toolId);

        if (!session || (payload.streamId && session.streamId !== payload.streamId)) {
            if (payload.streamId) pendingChildToolProcessMessages.delete(payload.streamId);

            return { success: false, reason: 'not-found' };
        }

        cancelChildToolRelease(session);
        pendingChildToolProcessMessages.delete(session.streamId);
        childToolSessions.delete(toolId);
        notifyChildToolSessionStateChanged();

        return { success: true };
    });

    ipcMain.handle("child-tool-session-list", () => {
        return listChildToolSessions();
    });

    ipcMain.handle("child-tool-session-stop", async (_event, toolId) => {
        const normalizedToolId = sanitizeChildToolId(toolId);
        const session = childToolSessions.get(normalizedToolId);

        if (!session) {
            return { success: false, reason: 'not-found' };
        }

        cancelChildToolRelease(session);

        const stopped = await stopChildToolSessionProcess(session);

        if (!stopped) {
            return { success: false, reason: 'process-still-running' };
        }

        pendingChildToolProcessMessages.delete(session.streamId);

        if (childToolSessions.get(normalizedToolId) === session) childToolSessions.delete(normalizedToolId);

        notifyChildToolSessionStateChanged();

        return { success: true };
    });

    ipcMain.on("window-minimize", (event) => {
        const senderWindow = BrowserWindow.fromWebContents(event.sender);

        if (senderWindow) {
            senderWindow.minimize();
        }
    });

    ipcMain.on("window-maximize", (event) => {
        const win = BrowserWindow.fromWebContents(event.sender);

        if (win) void stateController.change(win, 'maximize');
    });

    ipcMain.handle('window-toggle-maximize', (event) => {
        const win = BrowserWindow.fromWebContents(event.sender);

        return win ? stateController.change(win) : { success: false, error: 'window-not-found' };
    });

    ipcMain.on('window-get-state', event => {
        const win = BrowserWindow.fromWebContents(event.sender);

        if (win) stateController.attach(win);

        event.returnValue = win ? stateController.snapshot(win) : null;
    });

    ipcMain.handle('window-get-diagnostics', event => {
        const win = BrowserWindow.fromWebContents(event.sender);

        return {
            ...stateController.diagnostics(mainWindow),
            currentWindow: win ? (stateController.attach(win), stateController.snapshot(win)) : null,
            system: { platform: process.platform, osRelease: require('os').release(), osVersion: require('os').version(),
                electron: process.versions.electron, chromium: process.versions.chrome },
        };
    });

    ipcMain.handle("window-set-size", (event, data = {}) => {
        const senderWindow = BrowserWindow.fromWebContents(event.sender);

        return setCurrentWindowSize(senderWindow, data.width, data.height);
    });

    ipcMain.on("window-close", (event) => {
        const senderWindow = BrowserWindow.fromWebContents(event.sender);

        // 检查是否是主窗口，如果是主窗口，关闭整个应用程�?
        if (senderWindow === mainWindow) {
            app.quit();
        } else {
            authorizeRendererWindowClose(senderWindow);
            senderWindow?.close();
        }
    });

    // Keep the renderer available until main has drained its AppData leases.
    mainWindow.on('close', (event) => {
        if (options.canCloseMainWindow?.()) return;

        event.preventDefault();
        app.quit();
    });

    // 修改为同步处理程�?
    ipcMain.on("window-is-maximized", (event) => {
        const senderWindow = BrowserWindow.fromWebContents(event.sender);
        const isMaximized = senderWindow ? senderWindow.isMaximized() : false;

        event.returnValue = isMaximized;
    });

    // 添加 unmaximize 处理程序
    ipcMain.on("window-unmaximize", (event) => {
        const win = BrowserWindow.fromWebContents(event.sender);

        if (win) void stateController.change(win, 'restore');
    });

    // 监听获取全屏状态的请求
    ipcMain.handle('window-is-full-screen', (event) => {
        const senderWindow = BrowserWindow.fromWebContents(event.sender);

        return senderWindow.isFullScreen();
    });

    // 检查窗口是否获得焦点（同步�?
    ipcMain.on("window-is-focused", (event) => {
        const senderWindow = BrowserWindow.fromWebContents(event.sender);
        const isFocused = senderWindow ? senderWindow.isFocused() : false;
        event.returnValue = isFocused;
    });

    /**
     * 在应用处于后台时请求用户注意：任务栏闪烁（Windows）、Dock 弹跳与角标（macOS）�?
     * 与系统通知配合，解决「通知一闪而过不易察觉」的问题�?
     */
    ipcMain.handle('window-request-attention', (event) => {
        const senderWindow = BrowserWindow.fromWebContents(event.sender);

        return requestWindowAttention(senderWindow);
    });

    // 检查窗口是否最小化（同步）
    ipcMain.on("window-is-minimized", (event) => {
        const senderWindow = BrowserWindow.fromWebContents(event.sender);
        const isMinimized = senderWindow ? senderWindow.isMinimized() : false;
        event.returnValue = isMinimized;
    });

    ipcMain.on("window-go-main", (event, data) => {
        const senderWindow = BrowserWindow.fromWebContents(event.sender);

        mainWindow.webContents.send("window-go-main", normalizeSubWindowUrl(data));
        senderWindow.close();
    });

    ipcMain.handle("window-return-main", (event, data) => {
        const senderWindow = BrowserWindow.fromWebContents(event.sender);
        const normalizedPath = normalizeSubWindowUrl(data);

        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("window-go-main", normalizedPath);

            if (mainWindow.isMinimized()) {
                mainWindow.restore();
            }

            mainWindow.show();

            if (typeof mainWindow.moveTop === 'function') {
                mainWindow.moveTop();
            }

            mainWindow.focus();
        }

        if (senderWindow && senderWindow !== mainWindow && !senderWindow.isDestroyed()) {
            senderWindow.hide();
        }

        return { success: true };
    });

    ipcMain.on("window-alwaysOnTop", (event, alwaysOnTop) => {
        const senderWindow = BrowserWindow.fromWebContents(event.sender);

        senderWindow.setAlwaysOnTop(alwaysOnTop);
    });

    ipcMain.handle('operation-failure:retry-origin', (event, payload = {}) => {
        const origin = Number.isSafeInteger(payload.origin) ? BrowserWindow.fromId(payload.origin) : undefined;
        if (event.sender !== mainWindow?.webContents || !origin || origin.isDestroyed()
            || typeof payload.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(payload.id)) {
            return { ok: false, error: '原操作窗口已关闭或不可用。' };
        }
        const target = origin.webContents;
        const requestId = randomUUID();
        return new Promise(resolve => {
            const finish = result => {
                ipcMain.removeListener('operation-failure:result', receive);
                target.removeListener('destroyed', onClosed);
                clearTimeout(timer);
                resolve(result);
            };
            const receive = (response, reply) => {
                if (response.sender === target && reply?.requestId === requestId) finish(reply.result);
            };
            const onClosed = () => finish({ ok: false, error: '原操作窗口已关闭，恢复结果待核实。' });
            const timer = setTimeout(() => finish({ ok: false, error: '原操作恢复等候超时，结果待核实。' }), 12 * 60_000);
            ipcMain.on('operation-failure:result', receive);
            target.once('destroyed', onClosed);
            try { target.send('operation-failure:retry', { id: payload.id, requestId }); }
            catch { onClosed(); }
        });
    });

    function isSettingsWindowSender(sender) {
        const win = settingsWarmWindow;
        if (!win || win.isDestroyed() || win.webContents.isDestroyed()
            || sender !== win.webContents || sender.isDestroyed()) return false;
        return isAppSettingsWindowUrl(sender.getURL(), resolveSubWindowRouteUrl('settings'));
    }

    ipcMain.handle("window-send", (event, data) => {
        if (data?.data?.action === 'start-beta-update' && !isSettingsWindowSender(event.sender)) return 'disabled';

        const senderWindow = BrowserWindow.fromWebContents(event.sender);

        if (data.to == 'main') {
            // 创建唯一消息ID
            const messageId = Date.now().toString() + Math.random().toString(36).substr(2, 5);

            // 创建Promise等待响应
            return new Promise((resolve) => {
                // 设置一次性监听器接收响应
                const responseListener = (event, response) => {
                    if (response.messageId === messageId) {
                        // 收到对应ID的响应，移除监听器并返回结果
                        ipcMain.removeListener('main-window-response', responseListener);
                        // console.log('window-send response', response);
                        resolve(response.data || "success");
                    }
                };

                // 注册监听�?
                ipcMain.on('main-window-response', responseListener);

                // 发送消息到main窗口，带上messageId
                mainWindow.webContents.send("window-receive", {
                    form: senderWindow.id,
                    data: data.data,
                    messageId: messageId
                });

                if (data?.data?.action === 'open-project-in-coder'
                    || data?.data?.action === 'request-login'
                    || data?.data?.action === 'repair-operation-failure'
                    || data?.data?.action === 'open-notice-log'
                    || data?.data?.action === 'switch-service-region'
                    || data?.data?.action === 'auth-token-invalid') {
                    if (mainWindow.isMinimized()) {
                        mainWindow.restore();
                    }

                    mainWindow.show();

                    if (typeof mainWindow.moveTop === 'function') {
                        mainWindow.moveTop();
                    }

                    mainWindow.focus();
                }

                // 自定义超时或默认9秒超�?
                setTimeout(() => {
                    ipcMain.removeListener('main-window-response', responseListener);
                    resolve("timeout");
                }, data?.timeout || 9000);
            });
        }

        return true;
    });

    ipcMain.on(CODE_VIEWER_STATE_UPDATE_CHANNEL, (_event, data = {}) => {
        codeViewerState = {
            ...codeViewerState,
            ...data,
            updatedAt: Date.now(),
        };

        broadcastCodeViewerState();
    });

    ipcMain.handle(CODE_VIEWER_STATE_GET_CHANNEL, () => codeViewerState);

    // 用于sub窗口改变main窗口状态显�?
    ipcMain.on('state-update', (event, data) => {
        console.log('state-update: ', data);
        mainWindow.webContents.send('state-update', data);
    });


    const connectionGraphChannel = 'iframe-message-connection-graph';
    const isConnectionGraphPath = windowPath => {
        const [route, query] = windowPath.split('?', 2);
        if (!['iframe', 'connection-graph-window'].includes(route.replace(/^\/+/, '')) || !query) return false;
        const frameUrl = new URLSearchParams(query).get('url');
        try { return new URL(frameUrl).pathname.replace(/\/+$/, '') === '/connection-graph'; }
        catch { return false; }
    };

    ipcMain.on(connectionGraphChannel, (event, payload) => {
        const mainContents = mainWindow.webContents;
        if (mainContents.isDestroyed() || event.senderFrame !== event.sender.mainFrame
            || !payload || typeof payload.type !== 'string') return;
        const fromMain = event.sender === mainContents;
        const graphWindows = [...openWindows.entries()].filter(([windowPath, win]) =>
            isConnectionGraphPath(windowPath) && !win.isDestroyed() && !win.webContents.isDestroyed());
        if (!fromMain && !graphWindows.some(([, win]) => event.sender === win.webContents)) return;
        if (fromMain) {
            for (const [, win] of graphWindows) win.webContents.send(connectionGraphChannel, payload);
        }
        mainContents.send(connectionGraphChannel, payload);
    });

    scheduleReplenishSubWindowPool(loadSubWindowBasePage);

    return { isSettingsWindowSender };
}

module.exports = {
    beginWindowShutdown,
    restartChildToolSession,
    registerWindowHandlers,
    stopAllChildToolSessions,
    forceStopChildToolByCatalogId,
    listChildToolHoldersForCatalogId,
    getRunningSubappConfig,
    browserExecutionRegistry: {
        localSerialRequireController(ownerId, input) {
            const session = childToolSessions.get(input.toolId);
            const result = authorizeChildToolMessagePortSend(session, ownerId, input);

            if (!session?.providerMessageController || !result.success) throw new Error('Local serial controller binding has ended');
        },
        installLocalSerialHost(host) { localSerialHost = host; },
        networkRequireController(ownerId, input) {
            return module.exports.browserExecutionRegistry.localSerialRequireController(ownerId, input);
        },
        installNetworkHost(host) { localNetworkHost = host; },
        installGattHost(host) { localGattHost = host; },
        resolveOriginalOwnerNetworkControl({ authority, requireCurrentController }) {
            requireCurrentController();

            const original = browserProcessBroker.resolveNetworkOwner({ runtimeId: authority.streamId,
                ownerId: authority.senderId, toolId: authority.toolId });

            if (!original) return null;

            const control = browserExecutionHost.createNetworkOwnerControl(original);

            requireCurrentController(); control.requireCurrent();

            return control;
        },
        resolveOriginalOwnerBluetoothControl({ authority, requireCurrentController }) {
            requireCurrentController();

            // Reuse the actual acknowledged process-owner lookup, never a
            // Renderer sessionId, chosen peer or retained Core snapshot.
            const original = browserProcessBroker.resolveNetworkOwner({ runtimeId: authority.streamId,
                ownerId: authority.senderId, toolId: authority.toolId });

            if (!original) return null;

            const control = browserExecutionHost.createBluetoothOwnerControl(original);

            requireCurrentController(); control.requireCurrent();

            return control;
        },
        broker: browserProcessBroker,
        nodeControlBroker,
        ownerBridge: browserOwnerBridge,
        host: browserExecutionHost,
        supervisor: subappOwnerSupervisor,
        resolveRuntime: (toolId, ownerId) => {
            const runtime = childToolSessions.get(toolId);

            return runtime && !runtime.stopping && isChildToolSessionAlive(runtime)
                && childToolHasOwnerId(runtime, ownerId) ? runtime : null;
        },
    },
    nativeSubappRegistry: {
        supervisor: subappOwnerSupervisor,
        register(sender, { toolId, streamId, publicInfo, stop, packageDependencies = [] }) {
            if (applicationIsQuitting) {
                throw Object.assign(new Error('Application is quitting.'), { code: 'SUBAPP_HOST_SHUTTING_DOWN' });
            }

            const processInfo = getActiveCmdProcesses().find(info => info.streamId === streamId);

            if (sender.isDestroyed() || !processInfo || processInfo.pid !== publicInfo.pid || typeof stop !== 'function') {
                throw new Error('Native Runtime must belong to a live supervised process.');
            }

            const existing = childToolSessions.get(toolId);

            if (existing && isChildToolSessionAlive(existing)) throw new Error('Native Runtime is already registered.');

            cancelChildToolRelease(existing);

            // Native launch dependencies participate in the existing installer
            // holders/stop protocol without pretending to be a second UI runtime.
            const nativePackageDependencies = [...new Set(packageDependencies.map(sanitizeChildToolId).filter(Boolean))];
            const session = { streamId, hostInfo: publicInfo, nativeOwnerControl: true, nativeStop: stop, nativePackageDependencies,
                owners: new Map(), releaseTimer: null };

            acquireChildToolOwner(session, trackChildToolSessionOwner(sender), 'native-runtime');
            childToolSessions.set(toolId, session); broadcastChildToolSessionStateChanged();

            return () => {
                if (childToolSessions.get(toolId) !== session) return;

                cancelChildToolRelease(session); childToolSessions.delete(toolId); broadcastChildToolSessionStateChanged();
            };
        },
    },
};
