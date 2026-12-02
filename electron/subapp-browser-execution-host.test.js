'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createHash, randomUUID } = require('node:crypto');
const { SubappBrowserExecutionHost } = require('./subapp-browser-execution-host');
const { readBrowserExecutionSource, PROTOCOL } = require('./subapp-browser-execution-source');
const { createPackagedRendererServer } = require('./packaged-renderer-server');
const { SubappOwnerSupervisor } = require('./subapp-owner-supervisor');
const { registerBrowserExecutionHandlers } = require('./subapp-browser-execution-ipc');
const { SubappBrowserProcessBroker, REQUEST, RESULT } = require('./subapp-browser-process-broker');
const { SubappNodeControlBroker, TYPES: NODE_CONTROL_TYPES } = require('./subapp-node-control-broker');
const { readNodeControlSource, PROTOCOL: NODE_CONTROL_PROTOCOL } = require('./subapp-node-control-source');
const { SubappBrowserOwnerBridge, TYPES: OWNER_TYPES } = require('./subapp-browser-owner-bridge');

const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aily-browser-host-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'public'));
    fs.writeFileSync(path.join(dir, 'public', 'execution.html'), '<!doctype html><title>Execution</title>');
    fs.writeFileSync(path.join(dir, 'public', 'view.html'), '<!doctype html><title>View</title>');
    fs.writeFileSync(path.join(dir, 'public', 'core.wasm'), Buffer.from([0,97,115,109,1,0,0,0]));
    const declaration = { protocol: PROTOCOL, root: 'public', entry: 'execution.html',
        sha256: createHash('sha256').update(fs.readFileSync(path.join(dir, 'public', 'execution.html'))).digest('hex') };
    const manifest = { name: '@fixture/subapp', version: '1.2.3', ailySubapp: { runtime: { browserExecution: declaration },
        ui: { surfaces: { full: { entry: 'public/view.html' } } } } };
    const save = () => fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest)); save();
    const config = { id: 'fixture', catalogId: 'fixture', version: manifest.version, packageName: manifest.name, packagePath: dir };
    return { dir, config, manifest, declaration, save, source: () => readBrowserExecutionSource(config) };
}

class Port extends EventEmitter {
    postMessage(data, ports = []) { if (this.closed) throw new Error('Port closed'); queueMicrotask(() => { if (!this.peer.closed) this.peer.emit('message', { data, ports }); }); }
    start() {} close() { this.closed = true; }
}
class Channel { constructor() { this.port1 = new Port(); this.port2 = new Port(); this.port1.peer = this.port2; this.port2.peer = this.port1; } }
let nextContents = 10;
class Contents extends EventEmitter {
    constructor() { super(); this.id = ++nextContents; this.url = ''; this.received = []; this.dead = false;
        this.session = { setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, webRequest: { onBeforeRequest: handler => { this.requestHandler = handler; } } }; }
    isDestroyed() { return this.dead; } getURL() { return this.url; } setWindowOpenHandler(handler) { this.popup = handler; }
    postMessage(channel, data, ports) { this.received.push({ channel, data, ports }); this.emit('delivered', { data, ports }); }
}

function harness(t, options = {}) {
    const f = fixture(t), windows = [], lifecycle = [], activePorts = new Map();
    let servers = 0, serverCloses = 0;
    const ready = options.ready || (() => true);
    class Window extends EventEmitter {
        constructor(opts) { super(); this.options = opts; this.webContents = new Contents(); this.dead = false; windows.push(this);
            this.webContents.on('delivered', ({ data, ports }) => {
                if (data.role !== 'host') return;
                const port = ports[0]; this.hostPort = port;
                port.on('message', ({ data: message, ports: attached }) => {
                    lifecycle.push(message);
                    options.onLifecycle?.(message);
                    if (message.type === 'attach') activePorts.set(message.connectionId, attached[0]);
                    if (message.type === 'detach') {
                        if (options.detachFailure?.()) { port.postMessage({ id: message.id, ok: false }); return; }
                        activePorts.get(message.connectionId)?.close(); activePorts.delete(message.connectionId);
                    }
                    if (message.type === 'shutdown') { for (const connection of activePorts.values()) connection.close(); activePorts.clear(); }
                    if (message.type === 'owner-release' && options.ownerReleaseFailure?.()) { port.postMessage({ id: message.id, ok: false }); return; }
                    if (!options.ignore?.(message)) port.postMessage({ id: message.id, ok: true, value: { resources: 0 } });
                });
                if (ready()) port.postMessage({ type: 'ready', protocol: PROTOCOL });
            });
        }
        async loadURL(url) { this.webContents.url = url; await options.load?.(this); }
        isDestroyed() { return this.dead; } show() { this.shown = true; }
        destroy() { if (this.dead) return; this.dead = true; this.webContents.dead = true;
            this.webContents.emit('destroyed'); this.emit('closed'); }
    }
    const host = new SubappBrowserExecutionHost({ BrowserWindow: Window, MessageChannelMain: Channel, timeoutMs: options.timeoutMs || 100,
        viewLoadTimeoutMs: options.viewLoadTimeoutMs,
        createServer: (entry, source) => {
            options.onCreateServer?.(entry, source);
            return { async start() { servers++; return await options.serverStart?.() ?? options.resourceLocation ?? { origin: 'http://127.0.0.1:49152' }; },
                async close() { serverCloses++; if (options.serverCloseFailure?.()) throw new Error('Static listener close unconfirmed'); } };
        } });
    const runtimeId = 'registered-fixture-stream', source = f.source();
    function owner(id = 1, leaseId = randomUUID()) {
        let valid = true; const cleanups = new Set();
        const guard = () => { if (!valid) throw new Error('Owner revoked'); };
        Object.assign(guard, { runtime: { streamId: runtimeId }, ownerSessionId: leaseId,
            attachCleanup(cleanup) { guard(); cleanups.add(cleanup); return () => cleanups.delete(cleanup); } });
        return { runtimeId, source, ownerId: id, leaseId, guard, cleanups,
            async revoke() { valid = false; for (const cleanup of [...cleanups]) { await cleanup(); cleanups.delete(cleanup); } } };
    }
    t.after(async () => {
        if (options.unconfirmedCrash) await assert.rejects(host.closeAll(), /unconfirmed|owned/);
        else await host.closeAll();
    });
    return { ...f, source, host, windows, lifecycle, activePorts, owner, runtimeId,
        get serverCloses() { return serverCloses; }, get servers() { return servers; } };
}

test('only a selected package version, bounded local entry and matching HTML hash can execute', t => {
    const f = fixture(t); assert.equal(f.source().version, '1.2.3');
    assert.throws(() => readBrowserExecutionSource({ ...f.config, version: '2.0.0' }), /identity/);
    for (const entry of ['../outside.html', 'https://remote/entry.html', '/absolute.html', 'x\\entry.html', 'x%2fentry.html']) {
        f.declaration.entry = entry; f.save(); assert.throws(f.source);
    }
    f.declaration.entry = 'execution.html'; f.declaration.sha256 = '0'.repeat(64); f.save(); assert.throws(f.source, /integrity/);
    f.declaration.sha256 = createHash('sha256').update(fs.readFileSync(path.join(f.dir, 'public/execution.html'))).digest('hex');
    f.manifest.ailySubapp.runtime.headless = true; f.save(); assert.throws(f.source, /supported/);
});

const hostedResources = () => ({ origin: 'https://resources.example', resourceBaseUrl: 'https://resources.example/releases/r1/',
    resourceIdentity: 'r1', resourcePaths: ['execution.html', 'view.html', 'core.wasm'] });

test('private signed Host delivery requires an actual Node ACK and exact current owner connection', async t => {
    const h = harness(t), a = h.owner(), acquired = await h.host.acquire(a);
    a.guard.processLeaseIdentity = () => ({ sessionId: a.leaseId, ownerPid: process.pid, leaseFile: '/controlled/owner-lease.json' });
    const connection = await h.host.connectRuntime({ ...a, ...acquired });
    const input = { ...a, ...acquired, connectionId: connection.connectionId,
        response: { configuration: {}, lease: {}, revocations: {} } };
    await assert.rejects(h.host.refreshRuntimeAuthorization(input), /acknowledged current Node owner/);
    const gate = Promise.withResolvers();
    const binding = h.host.bindNodeOwner({ ...a, ...acquired, bindingId: connection.connectionId,
        bridge: { async bind(node) { await gate.promise; node.nodeBound = true; }, async released() {} } });
    await assert.rejects(h.host.refreshRuntimeAuthorization(input), /acknowledged current Node owner/);
    gate.resolve(); await binding;
    assert.equal(await h.host.refreshRuntimeAuthorization(input), null);
    const sent = h.lifecycle.filter(frame => frame.type === 'authorize'); assert.equal(sent.length, 1);
    assert.equal(sent[0].connectionId, connection.connectionId);
    await assert.rejects(h.host.refreshRuntimeAuthorization({ ...input, connectionId: randomUUID() }));
    await assert.rejects(h.host.refreshRuntimeAuthorization({ ...input, ownerId: 999 }));
    await assert.rejects(h.host.refreshRuntimeAuthorization({ ...input,
        response: { ...input.response, lease: { oversized: 'x'.repeat(448 * 1024) } } }), /Invalid signed refresh/);
    assert.equal(h.lifecycle.filter(frame => frame.type === 'authorize').length, 1);
});

test('Main-only resource location pins entry, surfaces and release for all current owners; provider updates wait for a new runtime', async t => {
    let selected = hostedResources(); const creations = [];
    const h = harness(t, { serverStart: async () => selected, onCreateServer: (entry, source) => creations.push({ entry, source }) });
    const a = h.owner(), b = h.owner(2), first = await h.host.acquire(a), state = h.host.runtimes.get(a.runtimeId);
    const resolvedIdentity = state.resolvedIdentity;
    assert.equal(creations[0].entry, h.source.entry); assert.equal(creations[0].source, h.source);
    assert.equal(h.windows[0].webContents.getURL(), selected.resourceBaseUrl + 'execution.html');
    assert.equal(first.surfaces.full, selected.resourceBaseUrl + 'view.html');
    assert.equal(state.resourceIdentity, 'r1'); assert.ok(Object.isFrozen(state.resourcePaths));
    assert.equal(Object.hasOwn(first, 'resourceIdentity'), false); assert.equal(Object.hasOwn(first, 'resolvedIdentity'), false);
    selected.resourcePaths.pop();
    assert.deepEqual(state.resourcePaths, ['execution.html', 'view.html', 'core.wasm']);
    selected = { ...hostedResources(), resourceBaseUrl: 'https://resources.example/releases/r2/', resourceIdentity: 'r2' };
    const joined = await h.host.acquire(b);
    assert.equal(joined.executionId, first.executionId); assert.equal(state.resolvedIdentity, resolvedIdentity);
    assert.equal(joined.surfaces.full, 'https://resources.example/releases/r1/view.html'); assert.equal(creations.length, 1);
    const view = await h.host.openView({ ...a, executionId: first.executionId, surface: 'full' }, { show: false });
    assert.equal(h.windows[1].webContents.getURL(), first.surfaces.full);
    await h.host.closeView({ ...a, ...view }); await h.host.release(a); await h.host.release(b);
    const next = await h.host.acquire(h.owner(3));
    assert.notEqual(next.executionId, first.executionId); assert.equal(next.surfaces.full, 'https://resources.example/releases/r2/view.html');
    assert.notEqual(h.host.runtimes.get(a.runtimeId).resolvedIdentity, resolvedIdentity); assert.equal(creations.length, 2);
});

test('resource provider geometry and explicit entry/surface inventory are checked before any document receives a port', async t => {
    const invalid = [
        { origin: 'http://remote.example', resourceBaseUrl: 'http://remote.example/releases/r1/' },
        { origin: 'https://resources.example/other' },
        { resourceBaseUrl: 'https://elsewhere.example/releases/r1/' },
        { resourceBaseUrl: 'https://user:password@resources.example/releases/r1/' },
        { resourceBaseUrl: 'https://resources.example/releases/r1' },
        { resourceBaseUrl: 'https://resources.example/releases/r1/?query=1' },
        { resourceBaseUrl: 'https://resources.example/releases/r1/#fragment' },
        { resourceBaseUrl: '/releases/r1/' },
        { resourceIdentity: undefined }, { resourceIdentity: '' }, { resourceIdentity: 'r1\n' }, { resourceIdentity: 'r'.repeat(257) },
        { resourcePaths: undefined }, { resourcePaths: [] }, { resourcePaths: Array(4097).fill('execution.html') },
        { resourcePaths: ['execution.html', 'view.html', 'view.html'] },
        { resourcePaths: ['view.html'] }, { resourcePaths: ['execution.html'] },
        { resourcePaths: ['execution.html', 'view.html', '../secret.json'] },
        { resourcePaths: ['execution.html', 'view.html', '/root.wasm'] },
        { resourcePaths: ['execution.html', 'view.html', 'other%2fcore.wasm'] },
    ];
    for (const fields of invalid) {
        const h = harness(t, { resourceLocation: { ...hostedResources(), ...fields } });
        await assert.rejects(h.host.acquire(h.owner()));
        assert.equal(h.windows.length, 0); assert.equal(h.host.runtimes.size, 0); assert.equal(h.serverCloses, 1);
    }
    const incomplete = harness(t, { resourceLocation: { origin: 'http://127.0.0.1:49152', resourceIdentity: 'unbound' } });
    await assert.rejects(incomplete.host.acquire(incomplete.owner()), /requires a base URL/);
    const loopback = harness(t, { resourceLocation: { ...hostedResources(), origin: 'http://127.0.0.1:49152', resourceBaseUrl: 'http://127.0.0.1:49152/releases/r1/' } });
    assert.equal((await loopback.host.acquire(loopback.owner())).surfaces.full, 'http://127.0.0.1:49152/releases/r1/view.html');
});

test('version resource requests allow only exact manifest URLs and owned blobs while legacy origin hosting remains compatible', async t => {
    const h = harness(t, { resourceLocation: hostedResources() }); await h.host.acquire(h.owner());
    const request = (url, method = 'GET') => {
        let outcome; h.windows[0].webContents.requestHandler({ url, method }, value => { outcome = value; }); return outcome.cancel;
    };
    assert.equal(request('https://resources.example/releases/r1/core.wasm'), false);
    assert.equal(request('https://resources.example/releases/r1/execution.html', 'HEAD'), false);
    assert.equal(request('blob:https://resources.example/01234567-89ab-4cde-8fab-0123456789ab'), false);
    for (const url of ['https://resources.example/core.wasm', 'https://resources.example/releases/r2/core.wasm',
        'https://resources.example/releases/r1/unknown.js', 'https://resources.example/releases/r1/core.wasm?q=1',
        'https://resources.example/releases/r1/core.wasm#x', 'https://resources.example/releases/r1/core%2Ewasm',
        'https://resources.example/releases/r1//core.wasm', 'https://resources.example/releases/r1/../r2/core.wasm',
        'https://resources.example.evil/releases/r1/core.wasm', 'http://127.0.0.1:12345/core.wasm',
        'blob:https://elsewhere.example/01234567-89ab-4cde-8fab-0123456789ab', 'blob:null/01234567-89ab-4cde-8fab-0123456789ab',
        'data:text/javascript,alert(1)', 'file:///private.js']) assert.equal(request(url), true, url);
    assert.equal(request('https://resources.example/releases/r1/core.wasm', 'POST'), true);
    let prevented = 0;
    for (const event of ['will-navigate', 'will-redirect']) {
        h.windows[0].webContents.emit(event, { preventDefault() { prevented++; } }, 'https://resources.example/releases/r2/execution.html');
    }
    assert.equal(prevented, 2); assert.equal(h.windows[0].webContents.getURL(), 'https://resources.example/releases/r1/execution.html');
    const legacy = harness(t); await legacy.host.acquire(legacy.owner());
    let result;
    legacy.windows[0].webContents.requestHandler({ url: 'http://127.0.0.1:49152/previous-unlisted.js', method: 'GET' }, value => { result = value; });
    assert.equal(result.cancel, false);
    assert.equal(legacy.windows[0].webContents.getURL(), 'http://127.0.0.1:49152/execution.html');
});

test('only Main manifest member pins admit canonical runtime cache queries without changing surface authority', async t => {
    const selected = hostedResources(), pin = 'a'.repeat(64);
    selected.resourceSha256 = Object.fromEntries(selected.resourcePaths.map(entry => [entry, pin]));
    const h = harness(t, { resourceLocation: selected }), owner = h.owner(), acquired = await h.host.acquire(owner);
    const state = h.host.runtimes.get(owner.runtimeId), request = (url, method = 'GET') => {
        let outcome; h.windows[0].webContents.requestHandler({ url, method }, value => { outcome = value; }); return outcome.cancel;
    };
    const base = selected.resourceBaseUrl, bare = `${base}core.wasm`, versioned = `${bare}?sha256=${pin}`;
    assert.equal(request(bare), false);
    assert.equal(request(versioned), false); assert.equal(request(versioned, 'HEAD'), false);
    selected.resourceSha256['core.wasm'] = 'b'.repeat(64);
    assert.equal(request(versioned), false, 'the original verified pin is captured before provider mutation');
    assert.equal(state.resourceSha256['core.wasm'], pin); assert.ok(Object.isFrozen(state.resourceSha256));
    assert.ok(Object.isFrozen(state.resourceVersionUrls));
    assert.equal(Object.hasOwn(acquired, 'resourceSha256'), false);
    for (const url of [`${bare}?sha256=${'b'.repeat(64)}`, `${versioned}&sha256=${pin}`, `${versioned}&`,
        `${versioned}&extra=1`, `${bare}?extra=1&sha256=${pin}`, `${bare}?sha256=${pin.toUpperCase()}`,
        `${bare}?sha256=%61${pin.slice(1)}`, `${bare}?%73ha256=${pin}`, `${versioned}#x`, `${versioned}#`,
        `${base}unknown.wasm?sha256=${pin}`, `${base.replace('/r1/', '/r2/')}core.wasm?sha256=${pin}`,
        `${base.replace('resources.example', 'elsewhere.example')}core.wasm?sha256=${pin}`]) {
        assert.equal(request(url), true, url);
    }
    assert.equal(request(versioned, 'POST'), true); assert.equal(request(versioned, 'PUT'), true);
    // A version query can select public bytes, never the View's launch/port identity.
    const target = new Contents(); target.url = `${base}view.html?sha256=${pin}`;
    assert.equal(request(target.url), false);
    await assert.rejects(h.host.connect({ ...owner, executionId: acquired.executionId,
        target, purpose: 'view', surface: 'full' }), /trusted/);
    assert.equal(target.received.length, 0);
});

test('Main resource pins are complete, bounded SHA metadata and never accepted without a fixed resource base', async t => {
    const valid = Object.fromEntries(hostedResources().resourcePaths.map(entry => [entry, 'a'.repeat(64)]));
    for (const resourceSha256 of [null, [], {}, { ...valid, extra: 'a'.repeat(64) },
        { ...valid, 'core.wasm': undefined }, { ...valid, 'core.wasm': 'A'.repeat(64) },
        { ...valid, 'core.wasm': { toString: () => 'a'.repeat(64) } }]) {
        const h = harness(t, { resourceLocation: { ...hostedResources(), resourceSha256 } });
        await assert.rejects(h.host.acquire(h.owner()), /resource pins/);
        assert.equal(h.windows.length, 0); assert.equal(h.host.runtimes.size, 0);
    }
    const unbound = harness(t, { resourceLocation: { origin: 'http://127.0.0.1:49152', resourceSha256: valid } });
    await assert.rejects(unbound.host.acquire(unbound.owner()), /requires a base URL/);
    const unpinned = harness(t, { resourceLocation: hostedResources() }); await unpinned.host.acquire(unpinned.owner());
    let result;
    unpinned.windows[0].webContents.requestHandler({ url: `${hostedResources().resourceBaseUrl}core.wasm?sha256=${'a'.repeat(64)}`,
        method: 'GET' }, value => { result = value; });
    assert.equal(result.cancel, true, 'unversioned controlled providers gain no new URL permission');
});

test('same-origin foreign release, surface query and stale instance do not receive View ports', async t => {
    const h = harness(t, { resourceLocation: hostedResources() }), a = h.owner(), acquired = await h.host.acquire(a), target = new Contents();
    for (const url of ['https://resources.example/releases/r2/view.html', 'https://resources.example/releases/r1/execution.html',
        'https://resources.example/releases/r1/view.html?instance=forged', 'https://resources.example/releases/r1/view.html#other']) {
        target.url = url;
        await assert.rejects(h.host.connect({ ...a, executionId: acquired.executionId, target, purpose: 'view', surface: 'full' }), /trusted/);
    }
    target.url = acquired.surfaces.full;
    await assert.rejects(h.host.connect({ ...a, executionId: randomUUID(), target, purpose: 'view', surface: 'full' }), /unavailable/);
    assert.equal(target.received.length, 0);
});

test('View cross-document navigation during held attach rejects late port handoff and preserves existing owners', async t => {
    let hold = true;
    const h = harness(t, { resourceLocation: hostedResources(), ignore: message => hold && message.type === 'attach' });
    const a = h.owner(), b = h.owner(2), acquired = await h.host.acquire(a); await h.host.acquire(b);
    const opening = h.host.openView({ ...a, executionId: acquired.executionId, surface: 'full' }, { show: false });
    const rejected = assert.rejects(opening, /Connection ended during attachment/);
    await tick(); const view = h.windows[1], attach = h.lifecycle.find(message => message.type === 'attach');
    view.webContents.emit('did-start-navigation', {}, 'https://resources.example/releases/r2/view.html', false, true);
    hold = false; h.windows[0].hostPort.postMessage({ id: attach.id, ok: true }); await rejected; await tick();
    assert.equal(view.webContents.received.length, 0); assert.equal(view.isDestroyed(), true);
    assert.equal(h.host.isCurrent({ ...a, executionId: acquired.executionId }), true);
    assert.equal(h.host.isCurrent({ ...b, executionId: acquired.executionId }), true);
    assert.equal(h.windows[0].isDestroyed(), false); assert.equal(h.host.runtimes.get(a.runtimeId).connections.size, 0);
});

test('Browser View load can have a separate deadline without extending attach or hidden execution', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let finishLoad;
    const loaded = new Promise(resolve => { finishLoad = resolve; });
    const h = harness(t, { timeoutMs: 10, viewLoadTimeoutMs: 30, resourceLocation: hostedResources(),
        load: win => win.webContents.url.endsWith('/view.html') ? loaded : undefined,
        ignore: message => message.type === 'attach',
    });
    const a = h.owner(), acquired = await h.host.acquire(a);
    const opening = h.host.openView({ ...a, executionId: acquired.executionId, surface: 'full' }, { show: false });
    const rejected = assert.rejects(opening, /Browser execution attach deadline exceeded/);
    await tick();
    t.mock.timers.tick(11);
    await tick();
    assert.equal(h.windows[1].isDestroyed(), false);
    assert.equal(h.lifecycle.some(message => message.type === 'attach'), false);
    finishLoad();
    await tick();
    assert.equal(h.lifecycle.some(message => message.type === 'attach'), true);
    t.mock.timers.tick(10);
    await rejected;
    assert.equal(h.windows[1].isDestroyed(), true);
    assert.equal(h.host.isCurrent({ ...a, executionId: acquired.executionId }), true);
});

test('Browser View load expiry closes its original document before any attach', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let finishLoad;
    const loaded = new Promise(resolve => { finishLoad = resolve; });
    const h = harness(t, { timeoutMs: 10, viewLoadTimeoutMs: 30, resourceLocation: hostedResources(),
        load: win => win.webContents.url.endsWith('/view.html') ? loaded : undefined });
    const a = h.owner(), acquired = await h.host.acquire(a);
    const opening = h.host.openView({ ...a, executionId: acquired.executionId, surface: 'full' }, { show: false });
    const rejected = assert.rejects(opening, /Browser View load deadline exceeded/);
    await tick();
    t.mock.timers.tick(29);
    await tick();
    assert.equal(h.windows[1].isDestroyed(), false);
    t.mock.timers.tick(1);
    await rejected;
    finishLoad();
    await tick();
    assert.equal(h.windows[1].isDestroyed(), true);
    assert.equal(h.windows[1].webContents.received.length, 0);
    assert.equal(h.lifecycle.some(message => message.type === 'attach'), false);
    assert.equal(h.host.isCurrent({ ...a, executionId: acquired.executionId }), true);
});

test('View same-document/subframe navigation keeps its port; a real reload detaches only that View', async t => {
    const h = harness(t, { resourceLocation: hostedResources() }), a = h.owner(), acquired = await h.host.acquire(a);
    const opened = await h.host.openView({ ...a, executionId: acquired.executionId, surface: 'full' }, { show: false }), view = h.windows[1];
    const connection = h.host.viewConnection({ ...a, ...opened });
    view.webContents.url = acquired.surfaces.full + '#fragment';
    view.webContents.emit('did-start-navigation', {}, view.webContents.url, true, true);
    view.webContents.emit('did-start-navigation', {}, 'https://elsewhere.example/', false, false); await tick();
    assert.equal(view.isDestroyed(), false); assert.equal(h.host.runtimes.get(a.runtimeId).connections.has(opened.connectionId), true);
    // Same-document navigation preserves the physical attachment. The existing
    // Node View guard still requires its exact declared URL; do not claim more.
    view.webContents.url = acquired.surfaces.full;
    view.webContents.emit('did-start-navigation', {}, acquired.surfaces.full, false, true); await tick(); await tick();
    assert.equal(view.isDestroyed(), true); assert.throws(connection.assertCurrent);
    assert.equal(h.windows[0].isDestroyed(), false); assert.equal(h.host.isCurrent({ ...a, executionId: acquired.executionId }), true);
    assert.equal(h.lifecycle.filter(message => message.type === 'owner-release').length, 0);
});

test('execution document reload revokes its old instance and source before reacquisition without claiming Node owner evidence', async t => {
    const h = harness(t, { resourceLocation: hostedResources() }), a = h.owner(), acquired = await h.host.acquire(a);
    const execution = h.windows[0];
    execution.webContents.emit('did-start-navigation', {}, execution.webContents.getURL(), false, true); await tick(); await tick();
    assert.equal(h.host.isCurrent({ ...a, executionId: acquired.executionId }), false);
    assert.equal(execution.isDestroyed(), true); assert.equal(h.serverCloses, 1); assert.equal(h.host.runtimes.size, 0);
    const next = await h.host.acquire(h.owner()); assert.notEqual(next.executionId, acquired.executionId);
    assert.equal(h.lifecycle.filter(message => message.type === 'owner-release').length, 0);
});

async function supervisedBrowserOwner(t, options = {}) {
    const order = [], h = harness(t, { ...options, onLifecycle: message => {
        order.push(`worker:${message.type}`); options.onLifecycle?.(message);
    } });
    const renderer = new Contents(), handlers = new Map(), frames = []; renderer.mainFrame = {};
    const runtime = { streamId: h.runtimeId, messagePort: { maxMessageBytes: 32768 }, hostInfo: {
        wsUrl: 'ws://127.0.0.1:49151/ws', runtimeConfig: { ...h.config, agent: { lifecycle: {
            ownerLease: { method: 'fixture.lease', protocol: 'process-file-v1' }, ownerRelease: { method: 'fixture.release' },
        } } } } };
    const supervisor = new SubappOwnerSupervisor({ resolveRuntime: () => runtime, onError() {}, send: async request => {
        order.push(request.method); if (request.method === 'fixture.release') {
            assert.equal(fs.existsSync(request.processLease.leaseFile), false);
            options.onNodeOwnerRelease?.(request);
        }
    } });
    const generation = supervisor.connect(renderer).generation;
    const input = sessionId => ({ generation, ownerSessionId: sessionId, toolId: 'fixture' });
    let bridge;
    bridge = new SubappBrowserOwnerBridge({ timeoutMs: 100, resolveRuntime: () => runtime, send: async (stream, frame) => {
        frames.push(frame); order.push(frame.type);
        const send = () => bridge.handle(stream, { type: frame.type === OWNER_TYPES.bind ? OWNER_TYPES.bound : OWNER_TYPES.acknowledged,
            version: 1, requestId: frame.requestId, streamId: frame.streamId, executionId: frame.executionId,
            bindingId: frame.bindingId, sessionId: frame.owner.sessionId, ...(frame.releaseId ? { releaseId: frame.releaseId } : {}),
            ok: true });
        await options.nodeAck?.(frame); send(); return { success: true };
    } });
    const broker = new SubappBrowserProcessBroker({ host: h.host, send: async () => ({ success: true }),
        resolveStream: stream => stream === runtime.streamId ? { toolId: 'fixture', messagePort: runtime.messagePort } : null });
    registerBrowserExecutionHandlers({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, host: h.host, supervisor,
        broker, ownerBridge: bridge, resolveRuntime: () => runtime, prepareLaunch: async () => ({ config: h.config, release() {} }) });
    const invoke = (sessionId, payload) => handlers.get('subapp-browser-execution')({ sender: renderer, senderFrame: renderer.mainFrame }, { ...input(sessionId), ...payload });
    const track = sessionId => supervisor.track(renderer, input(sessionId));
    return { ...h, bridge, broker, supervisor, renderer, runtime, order, frames, input, invoke, track };
}

test('Main private binding is gated by the real Node ACK and is reserved before ordinary process traffic', async t => {
    const held = Promise.withResolvers(); let bound;
    const h = await supervisedBrowserOwner(t, { nodeAck: async frame => { if (frame.type === OWNER_TYPES.bind) { bound = frame; await held.promise; } } });
    await h.track('chat-a'); let done = false;
    const binding = h.invoke('chat-a', { action: 'bindProcess', leaseFile: 'renderer-forged' }).then(value => { done = true; return value; });
    while (!bound) await tick();
    assert.equal(done, false); assert.equal(h.broker.connections.size, 0); assert.equal(h.broker.owners.size, 1);
    assert.equal(bound.owner.ownerPid, process.pid); assert.notEqual(bound.owner.leaseFile, 'renderer-forged');
    assert.equal(fs.existsSync(bound.owner.leaseFile), true);
    const concurrent = h.invoke('chat-a', { action: 'bindProcess' }); await tick(); assert.equal(h.frames.length, 1);
    held.resolve(); const [one, two] = await Promise.all([binding, concurrent]); assert.deepEqual(one, two);
    assert.equal(one.connectionId, bound.bindingId); assert.equal(one.endpoint.runtimeId, bound.executionId);
    assert.equal(h.broker.connections.size, 1); assert.equal(h.bridge.pendingCount, 0);
    assert.equal(JSON.stringify(one).includes(bound.owner.leaseFile), false);
    await h.supervisor.release(h.renderer, h.input('chat-a'));
});

test('actual owner departure fences the lease, waits Worker then Node evidence before disconnect and runtime release while B stays alive', async t => {
    const held = Promise.withResolvers(); let evidence;
    const h = await supervisedBrowserOwner(t, { nodeAck: async frame => { if (frame.type === OWNER_TYPES.released && frame.owner.sessionId === 'chat-a') { evidence = frame; await held.promise; } } });
    await h.track('chat-a'); await h.track('chat-b');
    const a = await h.invoke('chat-a', { action: 'bindProcess' }), b = await h.invoke('chat-b', { action: 'bindProcess' });
    const before = h.order.length, releasing = h.supervisor.release(h.renderer, h.input('chat-a'));
    while (!evidence) await tick();
    assert.equal(fs.existsSync(evidence.owner.leaseFile), false);
    assert.equal(h.broker.connections.size, 2); assert.equal(h.host.runtimes.get(h.runtimeId).owners.size, 2);
    assert.deepEqual(h.order.slice(before), ['worker:owner-release', OWNER_TYPES.released]);
    const bAgain = await h.invoke('chat-b', { action: 'bindProcess' }); assert.deepEqual(bAgain, b);
    held.resolve(); assert.equal((await releasing).ok, true);
    assert.deepEqual(h.order.slice(before), ['worker:owner-release', OWNER_TYPES.released, 'worker:detach', 'fixture.release']);
    assert.equal(h.broker.connections.size, 1); assert.equal(h.host.runtimes.get(h.runtimeId).owners.size, 1);
    assert.equal(h.windows[0].isDestroyed(), false); assert.notEqual(a.connectionId, b.connectionId);
    await h.supervisor.release(h.renderer, h.input('chat-b'));
});

test('Worker peer close waits for the same owner confirmation before Agent detach while B stays live', async t => {
    const evidenceGate = Promise.withResolvers(); let workerRelease, evidence, a, h, releasing;
    let holdWorker = true;
    h = await supervisedBrowserOwner(t, {
        ignore: message => message.type === 'owner-release' && holdWorker,
        onLifecycle: message => {
            if (message.type !== 'owner-release' || !holdWorker) return;
            workerRelease = message;
            h.activePorts.get(a.connectionId).close();
            h.broker.connections.get(a.connectionId).connection.port.emit('close');
        },
        nodeAck: async frame => {
            if (frame.type === OWNER_TYPES.released && frame.owner.sessionId === 'chat-a') {
                evidence = frame; await evidenceGate.promise;
            }
        },
    });
    await h.track('chat-a'); await h.track('chat-b');
    a = await h.invoke('chat-a', { action: 'bindProcess' });
    const b = await h.invoke('chat-b', { action: 'bindProcess' });
    try {
        releasing = h.supervisor.release(h.renderer, h.input('chat-a'));
        while (!workerRelease) await tick();
        await tick();
        assert.equal(h.lifecycle.filter(message => message.type === 'detach').length, 0,
            'Closing the actual Worker peer before its owner ACK cannot start Main detach.');
        assert.equal(h.broker.connections.size, 2);
        holdWorker = false;
        h.windows[0].hostPort.postMessage({ id: workerRelease.id, ok: true });
        while (!evidence) await tick();
        await tick();
        assert.equal(h.lifecycle.filter(message => message.type === 'detach').length, 0,
            'The Worker ACK alone is insufficient while the Node evidence ACK is held.');
        assert.equal(h.broker.connections.size, 2);
        assert.deepEqual(await h.invoke('chat-b', { action: 'bindProcess' }), b);
        evidenceGate.resolve();
        assert.equal((await releasing).ok, true);
        assert.equal(h.lifecycle.filter(message => message.type === 'owner-release').length, 1);
        assert.deepEqual(h.lifecycle.filter(message => message.type === 'detach').map(message => message.connectionId), [a.connectionId]);
        assert.equal(h.broker.connections.size, 1);
        assert.equal(h.host.runtimes.get(h.runtimeId).owners.size, 1);
        assert.deepEqual(await h.invoke('chat-b', { action: 'bindProcess' }), b);
    } finally {
        holdWorker = false; evidenceGate.resolve();
        if (workerRelease) h.windows[0].hostPort.postMessage({ id: workerRelease.id, ok: true });
        await releasing?.catch(() => {});
        await h.supervisor.release(h.renderer, h.input('chat-b'));
    }
});

test('Worker peer close retains its connection on failed evidence and retries the original owner confirmation', async t => {
    let fail = true, a, h;
    h = await supervisedBrowserOwner(t, {
        onLifecycle: message => {
            if (message.type !== 'owner-release') return;
            const record = h.broker.connections.get(a.connectionId);
            if (record) { h.activePorts.get(a.connectionId).close(); record.connection.port.emit('close'); }
        },
        nodeAck: async frame => {
            if (fail && frame.type === OWNER_TYPES.released && frame.owner.sessionId === 'chat-a') throw Error('Actual Node evidence send failed');
        },
    });
    await h.track('chat-a'); await h.track('chat-b');
    a = await h.invoke('chat-a', { action: 'bindProcess' });
    const b = await h.invoke('chat-b', { action: 'bindProcess' });
    try {
        assert.equal((await h.supervisor.release(h.renderer, h.input('chat-a'))).ok, false);
        assert.equal(h.lifecycle.filter(message => message.type === 'detach').length, 0);
        assert.equal(h.broker.connections.size, 2);
        assert.equal(h.host.runtimes.get(h.runtimeId).owners.size, 2);
        const original = h.frames.find(frame => frame.type === OWNER_TYPES.released);
        assert.deepEqual(await h.invoke('chat-b', { action: 'bindProcess' }), b);
        fail = false;
        assert.equal((await h.supervisor.release(h.renderer, h.input('chat-a'))).ok, true);
        const retried = h.frames.filter(frame => frame.type === OWNER_TYPES.released);
        assert.ok(retried.length >= 2);
        assert.ok(retried.every(frame => frame.requestId === original.requestId && frame.bindingId === original.bindingId && frame.releaseId === original.releaseId));
        assert.equal(h.lifecycle.filter(message => message.type === 'owner-release').length, 1);
        assert.deepEqual(h.lifecycle.filter(message => message.type === 'detach').map(message => message.connectionId), [a.connectionId]);
        assert.equal(h.broker.connections.size, 1);
    } finally {
        fail = false;
        await h.supervisor.release(h.renderer, h.input('chat-a'));
        await h.supervisor.release(h.renderer, h.input('chat-b'));
    }
});

test('Worker peer close during global close retains Agent connections until their real owner evidence ACKs', async t => {
    const evidenceGate = Promise.withResolvers(); let h, closing, evidenceCount = 0;
    h = await supervisedBrowserOwner(t, {
        onLifecycle: message => {
            if (message.type !== 'owner-release') return;
            const state = h.host.runtimes.get(h.runtimeId);
            for (const [connectionId, connection] of state.connections) {
                if (state.ownerHandles.get(connection.key) !== message.ownerHandle) continue;
                h.activePorts.get(connectionId).close();
                h.broker.connections.get(connectionId).connection.port.emit('close');
            }
        },
        nodeAck: async frame => { if (frame.type === OWNER_TYPES.released) { evidenceCount++; await evidenceGate.promise; } },
    });
    await h.track('chat-a'); await h.track('chat-b');
    await h.invoke('chat-a', { action: 'bindProcess' }); await h.invoke('chat-b', { action: 'bindProcess' });
    try {
        closing = h.host.closeAll();
        while (evidenceCount < 2) await tick();
        await tick();
        assert.equal(h.broker.connections.size, 2,
            'A global close must retain each real connection while its Node evidence ACK is held.');
        assert.equal(h.lifecycle.filter(message => message.type === 'shutdown').length, 0);
        evidenceGate.resolve(); await closing;
        assert.equal(h.broker.connections.size, 0); assert.equal(h.bridge.pendingCount, 0);
        assert.equal(h.host.runtimes.size, 0);
    } finally { evidenceGate.resolve(); await closing?.catch(() => {}); }
});

test('Worker peer close outside owner departure detaches only that connection without publishing release evidence', async t => {
    const h = await supervisedBrowserOwner(t); await h.track('chat-a'); await h.track('chat-b');
    const a = await h.invoke('chat-a', { action: 'bindProcess' }), b = await h.invoke('chat-b', { action: 'bindProcess' });
    h.activePorts.get(a.connectionId).close();
    h.broker.connections.get(a.connectionId).connection.port.emit('close');
    while (h.broker.connections.has(a.connectionId)) await tick();
    assert.deepEqual(h.lifecycle.filter(message => message.type === 'detach').map(message => message.connectionId), [a.connectionId]);
    assert.equal(h.frames.filter(frame => frame.type === OWNER_TYPES.released).length, 0);
    assert.equal(h.lifecycle.filter(message => message.type === 'owner-release').length, 0);
    assert.equal(h.host.runtimes.get(h.runtimeId).owners.size, 2);
    assert.deepEqual(await h.invoke('chat-b', { action: 'bindProcess' }), b);
    await h.supervisor.release(h.renderer, h.input('chat-a'));
    await h.supervisor.release(h.renderer, h.input('chat-b'));
});

test('public execution release revokes Node admission before a held Worker ACK and preserves B', async t => {
    let workerRelease, hold = true;
    const h = await supervisedBrowserOwner(t, { ignore: message => message.type === 'owner-release' && hold,
        onLifecycle: message => { if (message.type === 'owner-release') workerRelease = message; } });
    await h.track('chat-a'); await h.track('chat-b');
    const a = await h.invoke('chat-a', { action: 'bindProcess' }), b = await h.invoke('chat-b', { action: 'bindProcess' });
    const lease = h.frames.find(frame => frame.owner.sessionId === 'chat-a').owner;
    let done = false;
    const releasing = h.invoke('chat-a', { action: 'release', runtimeId: a.endpoint.runtimeId }).then(value => { done = true; return value; });
    while (!workerRelease) await tick();
    assert.equal(done, false); assert.equal(fs.existsSync(lease.leaseFile), false, 'The actual process-file admission capability is removed before Worker release.');
    assert.throws(() => h.supervisor.createOwnerGuard(h.renderer, h.input('chat-a')), /binding has ended/);
    await assert.rejects(h.invoke('chat-a', { action: 'bindProcess' }), /binding has ended/);
    assert.deepEqual(await h.invoke('chat-b', { action: 'bindProcess' }), b);
    assert.equal(h.frames.filter(frame => frame.type === OWNER_TYPES.released).length, 0);
    hold = false; h.windows[0].hostPort.postMessage({ id: workerRelease.id, ok: true });
    const receipt = await releasing; assert.equal(receipt.released, true); assert.equal(receipt.refCount, 1);
    assert.equal(h.host.runtimes.get(h.runtimeId).owners.size, 1); assert.equal(h.windows[0].isDestroyed(), false);
    await h.supervisor.release(h.renderer, h.input('chat-b'));
});

test('public release retries failed Worker or evidence with the same revoked owner instead of reopening its guard', async t => {
    for (const failure of ['worker', 'evidence']) {
        let fail = true;
        const h = await supervisedBrowserOwner(t, { ownerReleaseFailure: () => failure === 'worker' && fail,
            nodeAck: async frame => { if (failure === 'evidence' && fail && frame.type === OWNER_TYPES.released) throw Error('Node evidence unavailable'); } });
        await h.track('chat-a'); await h.track('chat-b');
        const a = await h.invoke('chat-a', { action: 'bindProcess' }), b = await h.invoke('chat-b', { action: 'bindProcess' });
        await assert.rejects(h.invoke('chat-a', { action: 'release', runtimeId: a.endpoint.runtimeId }), /requires retry/);
        assert.throws(() => h.supervisor.createOwnerGuard(h.renderer, h.input('chat-a')), /binding has ended/);
        assert.deepEqual(await h.invoke('chat-b', { action: 'bindProcess' }), b);
        const original = h.frames.find(frame => frame.type === OWNER_TYPES.released);
        fail = false;
        assert.equal((await h.invoke('chat-a', { action: 'release', runtimeId: a.endpoint.runtimeId })).refCount, 1);
        if (original) for (const frame of h.frames.filter(frame => frame.type === OWNER_TYPES.released)) {
            assert.equal(frame.releaseId, original.releaseId); assert.equal(frame.bindingId, original.bindingId);
        }
        assert.equal(h.host.runtimes.get(h.runtimeId).owners.size, 1);
        await h.supervisor.release(h.renderer, h.input('chat-b'));
    }
});

test('public release retains the successful physical Host receipt when the final Node owner RPC needs retry', async t => {
    let fail = true;
    const h = await supervisedBrowserOwner(t, { onNodeOwnerRelease: request => {
        if (request.ownerSessionId === 'chat-a' && fail) throw Error('Actual Node owner finalizer failed');
    } });
    await h.track('chat-a'); await h.track('chat-b');
    const a = await h.invoke('chat-a', { action: 'bindProcess' }); await h.invoke('chat-b', { action: 'bindProcess' });
    await assert.rejects(h.invoke('chat-a', { action: 'release', runtimeId: a.endpoint.runtimeId }), /requires retry/);
    assert.equal(h.host.runtimes.get(h.runtimeId).owners.size, 1);
    assert.equal(h.supervisor.renderers.get(h.renderer.id).bindings.size, 2);
    const releases = h.order.filter(value => value === 'worker:owner-release').length;
    fail = false;
    const receipt = await h.invoke('chat-a', { action: 'release', runtimeId: a.endpoint.runtimeId });
    assert.equal(receipt.refCount, 1); assert.equal(h.order.filter(value => value === 'worker:owner-release').length, releases);
    assert.equal(h.supervisor.renderers.get(h.renderer.id).bindings.size, 1);
    await h.supervisor.release(h.renderer, h.input('chat-b'));
});

test('an evidence timeout retains the exact Main owner and release UUID for retry without replaying Worker release', async t => {
    let fail = true;
    const h = await supervisedBrowserOwner(t, { nodeAck: async frame => { if (frame.type === OWNER_TYPES.released && fail) throw Error('actual Node receipt unavailable'); } });
    await h.track('chat-a'); await h.track('chat-b');
    await h.invoke('chat-a', { action: 'bindProcess' }); await h.invoke('chat-b', { action: 'bindProcess' });
    assert.equal((await h.supervisor.release(h.renderer, h.input('chat-a'))).ok, false);
    const released = h.frames.find(frame => frame.type === OWNER_TYPES.released);
    assert.equal(h.host.runtimes.get(h.runtimeId).owners.size, 2); assert.equal(h.bridge.pendingCount, 1);
    await assert.rejects(h.invoke('chat-a', { action: 'bindProcess' }), /binding has ended/);
    fail = false; assert.equal((await h.supervisor.release(h.renderer, h.input('chat-a'))).ok, true);
    const retried = h.frames.filter(frame => frame.type === OWNER_TYPES.released);
    assert.equal(retried[1].releaseId, released.releaseId); assert.equal(retried[1].bindingId, released.bindingId);
    assert.equal(h.order.filter(value => value === 'worker:owner-release').length, 1);
    assert.equal(h.host.runtimes.get(h.runtimeId).owners.size, 1); assert.equal(h.bridge.pendingCount, 0);
    await h.supervisor.release(h.renderer, h.input('chat-b'));
});

test('a failed Worker owner ACK never publishes Node evidence and retains A while B remains usable', async t => {
    let fail = true; const h = await supervisedBrowserOwner(t, { ownerReleaseFailure: () => fail });
    await h.track('chat-a'); await h.track('chat-b');
    await h.invoke('chat-a', { action: 'bindProcess' }); const b = await h.invoke('chat-b', { action: 'bindProcess' });
    assert.equal((await h.supervisor.release(h.renderer, h.input('chat-a'))).ok, false);
    assert.equal(h.frames.filter(frame => frame.type === OWNER_TYPES.released).length, 0);
    assert.equal(h.host.runtimes.get(h.runtimeId).owners.size, 2);
    assert.deepEqual(await h.invoke('chat-b', { action: 'bindProcess' }), b);
    fail = false; assert.equal((await h.supervisor.release(h.renderer, h.input('chat-a'))).ok, true);
    assert.equal(h.frames.filter(frame => frame.type === OWNER_TYPES.released).length, 1);
    await h.supervisor.release(h.renderer, h.input('chat-b'));
});

test('owner release during held Node binding cannot admit a late Agent context', async t => {
    const held = Promise.withResolvers(); let entered = false;
    const h = await supervisedBrowserOwner(t, { nodeAck: async frame => { if (frame.type === OWNER_TYPES.bind) { entered = true; await held.promise; } } });
    await h.track('chat-a');
    const binding = h.invoke('chat-a', { action: 'bindProcess' }), rejected = assert.rejects(binding, /ended|expired|revoked/i);
    while (!entered) await tick();
    let done = false; const releasing = h.supervisor.release(h.renderer, h.input('chat-a')).then(value => { done = true; return value; });
    await tick(); assert.equal(done, false); assert.equal(h.broker.connections.size, 0);
    held.resolve(); await rejected; assert.equal((await releasing).ok, true);
    assert.equal(h.broker.connections.size, 0); assert.equal(h.broker.owners.size, 0); assert.equal(h.host.runtimes.size, 0);
    assert.equal(h.frames.filter(frame => frame.type === OWNER_TYPES.released).length, 1);
});

test('closing a View or replacing an Agent connection is not release evidence and cannot silently rebind another connection', async t => {
    const h = await supervisedBrowserOwner(t); await h.track('chat-a');
    const endpoint = await h.invoke('chat-a', { action: 'bindProcess' });
    const view = await h.invoke('chat-a', { action: 'openView', runtimeId: endpoint.endpoint.runtimeId, surface: 'full' });
    await h.invoke('chat-a', { action: 'closeView', runtimeId: endpoint.endpoint.runtimeId, connectionId: view.connectionId });
    assert.equal(h.frames.filter(frame => frame.type === OWNER_TYPES.released).length, 0);
    const record = h.broker.connections.get(endpoint.connectionId); await h.broker.revoke(record);
    await assert.rejects(h.invoke('chat-a', { action: 'bindProcess' }), /confirmed retirement/);
    assert.equal(h.frames.filter(frame => frame.type === OWNER_TYPES.bind).length, 1);
    await h.supervisor.release(h.renderer, h.input('chat-a'));
});

test('unconfirmed Agent cancellation plus retried View close requires actual old owner retirement before a fresh lease recovers', async t => {
    let paused = false;
    const h = await supervisedBrowserOwner(t, { ignore: message => paused && message.type === 'detach' });
    const sent = [];
    h.broker.send = async (stream, message) => { sent.push({ stream, message }); return { success: true }; };
    h.broker.cancelGraceMs = 10;
    await h.track('chat-a'); await h.track('chat-b');
    const a = await h.invoke('chat-a', { action: 'bindProcess' }), b = await h.invoke('chat-b', { action: 'bindProcess' });
    const view = await h.invoke('chat-a', { action: 'openView', runtimeId: a.endpoint.runtimeId, surface: 'full' });
    const record = h.broker.connections.get(a.connectionId);
    const frame = { type: REQUEST, version: 1, runtimeId: a.endpoint.runtimeId, connectionId: a.connectionId,
        requestId: 'unconfirmed-original', timeoutMs: 100, payload: { method: 'session.release' } };
    try {
        paused = true;
        h.broker.handle(h.runtimeId, frame);
        await assert.rejects(h.invoke('chat-a', { action: 'closeView', runtimeId: a.endpoint.runtimeId, connectionId: view.connectionId }), /cleanup was not acknowledged/);
        const end = Date.now() + 1500;
        while (!record.retiring || record.revoking) { assert(Date.now() < end, 'Original cancel/detach must reach its actual failed outcome.'); await tick(); }
        assert.equal(h.broker.pendingCount, 1); assert.equal(record.closed, undefined);
        assert.equal(h.windows[1].isDestroyed(), false);
        assert.equal(h.frames.filter(f => f.type === OWNER_TYPES.released).length, 0);
        paused = false;
        await h.invoke('chat-a', { action: 'closeView', runtimeId: a.endpoint.runtimeId, connectionId: view.connectionId });
        assert.equal(h.windows[1].isDestroyed(), true);
        assert.equal(record.retiring, true); assert.equal(h.broker.pendingCount, 1);
        await assert.rejects(h.invoke('chat-a', { action: 'bindProcess' }), /being revoked/);
        assert.equal(h.frames.filter(f => f.type === OWNER_TYPES.bind).length, 2, 'View ACK never mints replacement private owner I/O.');
        assert.equal(h.frames.filter(f => f.type === OWNER_TYPES.released).length, 0, 'View detach is not Worker/Node owner release evidence.');
        const retired = await h.invoke('chat-a', { action: 'release', runtimeId: a.endpoint.runtimeId });
        assert.equal(retired.released, true); assert.equal(retired.refCount, 1);
        assert.equal(record.closed, true); assert.equal(h.broker.pendingCount, 0);
        assert.equal(h.broker.connections.has(a.connectionId), false); assert.equal(h.broker.connections.has(b.connectionId), true);
        assert.equal(h.frames.filter(f => f.type === OWNER_TYPES.released && f.owner.sessionId === 'chat-a').length, 1);
        assert.equal(sent.filter(row => row.message.requestId === frame.requestId).length, 1, 'The original unconfirmed terminal must not be followed by a contradictory success.');
        await assert.rejects(h.invoke('chat-a', { action: 'bindProcess' }), /binding has ended/);
        await h.track('chat-a-fresh');
        const fresh = await h.invoke('chat-a-fresh', { action: 'bindProcess' });
        assert.notEqual(fresh.connectionId, a.connectionId); assert.equal(fresh.endpoint.runtimeId, b.endpoint.runtimeId, 'Owner B keeps the original shared execution alive.');
        const freshView = await h.invoke('chat-a-fresh', { action: 'openView', runtimeId: fresh.endpoint.runtimeId, surface: 'full' });
        assert.notEqual(freshView.connectionId, view.connectionId);
        const request = { ...frame, connectionId: fresh.connectionId, requestId: 'actual-fresh-result', timeoutMs: 1000 };
        h.broker.handle(h.runtimeId, request); await tick();
        h.activePorts.get(fresh.connectionId).postMessage({ ...request, type: RESULT, ok: true, result: { originalFreshOwner: true } });
        await tick();
        assert.equal(sent.find(row => row.message.requestId === request.requestId).message.result.originalFreshOwner, true);
        await h.invoke('chat-a-fresh', { action: 'release', runtimeId: fresh.endpoint.runtimeId });
        assert.equal(h.broker.connections.has(b.connectionId), true);
        await h.invoke('chat-b', { action: 'release', runtimeId: b.endpoint.runtimeId });
        assert.equal(h.host.runtimes.size, 0); assert.equal(h.broker.owners.size, 0); assert.equal(h.broker.connections.size, 0);
        assert.equal(h.broker.pendingCount, 0); assert.equal(h.broker.pendingBytes, 0); assert.equal(h.bridge.pendingCount, 0);
    } finally { paused = false; }
});

test('an actual execution crash cannot manufacture a Worker release ACK or private Node evidence', async t => {
    const h = await supervisedBrowserOwner(t, { unconfirmedCrash: true }); await h.track('chat-a');
    await h.invoke('chat-a', { action: 'bindProcess' });
    h.windows[0].webContents.emit('render-process-gone'); await tick(); await tick();
    assert.equal(h.frames.filter(frame => frame.type === OWNER_TYPES.released).length, 0);
    assert.equal((await h.supervisor.release(h.renderer, h.input('chat-a'))).ok, false);
    assert.equal(h.host.runtimes.size, 1); assert.equal(h.supervisor.renderers.get(h.renderer.id).bindings.size, 1);
    assert.equal(h.windows[0].isDestroyed(), true);
    assert.equal(h.order.filter(value => value === 'fixture.release').length, 0);
});

test('Node control is disabled unless the Main-selected installed package declares the exact registered protocol', t => {
    const f = fixture(t);
    assert.equal(readNodeControlSource(f.config), null);
    f.manifest.ailySubapp.runtime.nodeControl = { protocol: NODE_CONTROL_PROTOCOL }; f.save();
    assert.throws(() => readNodeControlSource(f.config), /requires a registered/);
    f.manifest.ailySubapp.runtime.processMessagePort = { transport: 'node-ipc-v1', maxMessageBytes: 2 * 1024 * 1024 }; f.save();
    const selected = readNodeControlSource(f.config);
    assert.equal(selected.maxMessageBytes, 1024 * 1024); assert.equal(selected.packageName, f.manifest.name);
    assert.equal(Object.isFrozen(selected), true);
    assert.throws(() => readNodeControlSource({ ...f.config, version: 'other-version' }), /identity changed/);
    f.manifest.ailySubapp.runtime.nodeControl.owner = 'renderer-selected'; f.save();
    assert.throws(() => readNodeControlSource(f.config), /Unsupported/);
    f.manifest.ailySubapp.runtime.nodeControl = { protocol: 'unregistered-protocol' }; f.save();
    assert.throws(() => readNodeControlSource(f.config), /Unsupported/);
});

test('concurrent owners share one sandbox execution document and pinned version', async t => {
    const h = harness(t), a = h.owner(), b = h.owner(2);
    const [one, two] = await Promise.all([h.host.acquire(a), h.host.acquire(b)]);
    assert.equal(one.executionId, two.executionId); assert.equal(h.windows.length, 1); assert.equal(h.servers, 1);
    assert.equal(two.refCount, 2);
    const prefs = h.windows[0].options.webPreferences;
    assert.equal(prefs.sandbox, true); assert.equal(prefs.nodeIntegration, false); assert.equal(prefs.contextIsolation, true);
    assert.equal(prefs.nodeIntegrationInWorker, false); assert.equal(prefs.backgroundThrottling, false);
    await assert.rejects(h.host.acquire({ ...b, source: { ...h.source, identity: 'different-build' } }), /pinned/);
    await a.revoke(); assert.equal(h.windows[0].isDestroyed(), false); assert.equal(h.host.runtimes.size, 1);
    const closed = await b.revoke(); assert.equal(closed, undefined); assert.equal(h.windows[0].isDestroyed(), true);
    assert.equal(h.host.runtimes.size, 0); assert.equal(h.serverCloses, 1);
});

test('late View receives its direct peer port; destroying View detaches only that connection', async t => {
    const h = harness(t), a = h.owner(); const acquired = await h.host.acquire(a);
    const connection = await h.host.openView({ ...a, executionId: acquired.executionId, surface: 'full' }, { show: false });
    const view = h.windows[1], handed = view.webContents.received[0];
    assert.equal(handed.data.connectionId, connection.connectionId); assert.equal(view.shown, undefined);
    const peer = h.activePorts.get(connection.connectionId), actual = handed.ports[0];
    const received = new Promise(resolve => actual.once('message', ({ data }) => resolve(data)));
    peer.postMessage({ snapshot: { sessionId: 'same-domain-session', cursor: 17 } });
    assert.deepEqual(await received, { snapshot: { sessionId: 'same-domain-session', cursor: 17 } });
    view.destroy(); await tick(); await tick();
    assert.equal(h.activePorts.size, 0); assert.equal(h.windows[0].isDestroyed(), false); assert.equal(h.host.runtimes.size, 1);
    const reattached = await h.host.openView({ ...a, executionId: acquired.executionId, surface: 'full' }, { show: false });
    assert.equal(reattached.executionId, acquired.executionId); assert.equal(h.windows.length, 3);
    const receipt = await h.host.closeView({ ...a, ...reattached }); assert.equal(receipt.physicalClosed, true);
});

test('a destroyed managed window stays available to its original owner for close acknowledgement', async t => {
    const h = harness(t), owner = h.owner(), other = h.owner(2);
    const acquired = await h.host.acquire(owner); await h.host.acquire(other);
    const view = await h.host.openView({ ...owner, ...acquired, surface: 'full' }, { managedClose: true });
    const original = { ...owner, ...view };

    h.windows[1].destroy();
    await tick();

    assert.equal(h.activePorts.has(view.connectionId), false);
    assert.throws(() => h.host.managedWindow({ ...other, ...view }, 'waitForWindowClose'), /managed window/);
    assert.throws(() => h.host.managedWindow(original, 'focusWindow'), /no longer current/);
    assert.equal(await h.host.managedWindow(original, 'waitForWindowClose'), false);
    assert.deepEqual(await h.host.closeView(original), { detached: true, physicalClosed: true });
    assert.equal(h.activePorts.has(view.connectionId), false);
    assert.equal(h.lifecycle.filter(frame => frame.type === 'detach' && frame.connectionId === view.connectionId).length, 1);
    assert.equal(h.windows[0].isDestroyed(), false);
});

test('a managed window renderer failure ends the View while another owner keeps the runtime', async t => {
    const h = harness(t), owner = h.owner(), other = h.owner(2);
    const acquired = await h.host.acquire(owner); await h.host.acquire(other);
    const view = await h.host.openView({ ...owner, ...acquired, surface: 'full' }, { managedClose: true });
    const original = { ...owner, ...view }, closing = h.host.managedWindow(original, 'waitForWindowClose');

    h.windows[1].webContents.emit('render-process-gone');
    assert.equal(await closing, false);
    assert.throws(() => h.host.viewConnection(original), /no longer current/);
    assert.deepEqual(await h.host.closeView(original), { detached: true, physicalClosed: true });
    assert.equal((await h.host.release(owner)).refCount, 1);
    assert.equal(h.windows[0].isDestroyed(), false);
});

test('a managed window close button waits for its renderer to acknowledge the request', async t => {
    const h = harness(t), owner = h.owner(), acquired = await h.host.acquire(owner);
    const view = await h.host.openView({ ...owner, ...acquired, surface: 'full' }, { managedClose: true });
    const original = { ...owner, ...view }, closing = h.host.managedWindow(original, 'waitForWindowClose');
    const window = h.windows[1];
    let prevented = false;

    window.emit('close', { preventDefault() { prevented = true; } });
    assert.equal(await closing, true);
    assert.equal(prevented, true);
    assert.equal(window.isDestroyed(), false);
    assert.deepEqual(await h.host.closeView(original), { detached: true, physicalClosed: true });
});

test('owner A release closes only A ports/Views and leaves B execution usable', async t => {
    const h = harness(t), a = h.owner(), b = h.owner(2);
    const acquired = await h.host.acquire(a); await h.host.acquire(b);
    await h.host.openView({ ...a, executionId: acquired.executionId, surface: 'full' }, { show: false });
    const target = new Contents(); target.id = b.ownerId;
    await h.host.connect({ ...b, executionId: acquired.executionId, target });
    assert.equal((await h.host.release(a)).refCount, 1); assert.equal(h.windows[1].isDestroyed(), true);
    assert.equal(h.activePorts.size, 1); assert.equal(h.windows[0].isDestroyed(), false);
    const closed = await h.host.release(b);
    assert.equal(closed.acknowledged, true); assert.equal(closed.physicalClosed, true); assert.equal(closed.value.resources, 0);
    assert.equal(h.activePorts.size, 0); assert.equal(h.host.runtimes.size, 0);
});

test('stale handle, unrelated renderer and untrusted View origin/version never receive ports', async t => {
    const h = harness(t), a = h.owner(), acquired = await h.host.acquire(a), target = new Contents();
    await assert.rejects(h.host.connect({ ...a, executionId: acquired.executionId, target }), /owning/);
    target.url = 'https://remote.example/view.html';
    await assert.rejects(h.host.connect({ ...a, executionId: acquired.executionId, target, purpose: 'view', surface: 'full' }), /trusted/);
    target.url = 'http://127.0.0.1:49152/view.html?token=forged';
    await assert.rejects(h.host.connect({ ...a, executionId: acquired.executionId, target, purpose: 'view', surface: 'full' }), /trusted/);
    target.id = a.ownerId;
    await assert.rejects(h.host.connect({ ...a, executionId: randomUUID(), target }), /unavailable/);
    assert.equal(target.received.length, 0);
});

test('revoke during server startup joins the pending start and closes the late listener', async t => {
    const gate = Promise.withResolvers(), h = harness(t, { serverStart: () => gate.promise }), a = h.owner();
    const acquisition = h.host.acquire(a); const failed = assert.rejects(acquisition, /cancelled|expired/);
    const revoked = a.revoke(); gate.resolve(); await Promise.all([failed, revoked]);
    assert.equal(h.serverCloses, 1); assert.equal(h.windows.length, 0); assert.equal(h.host.runtimes.size, 0);
});

test('revoke while waiting for ready is bounded and cannot resurrect an execution', async t => {
    const h = harness(t, { ready: () => false }), a = h.owner();
    const acquisition = h.host.acquire(a), failed = assert.rejects(acquisition, /closed|expired/);
    await tick(); await a.revoke(); await failed;
    assert.equal(h.windows[0].isDestroyed(), true); assert.equal(h.serverCloses, 1); assert.equal(h.host.runtimes.size, 0);
});

test('unresponsive startup and shutdown physically close their owned documents/listeners', async t => {
    const h = harness(t, { ready: () => false, timeoutMs: 15 });
    await assert.rejects(h.host.acquire(h.owner()), /deadline/);
    assert.equal(h.windows[0].isDestroyed(), true); assert.equal(h.serverCloses, 1);
    const other = harness(t, { ignore: message => message.type === 'shutdown', timeoutMs: 15 }), owner = other.owner();
    await other.host.acquire(owner); const closed = await other.host.release(owner);
    assert.equal(closed.acknowledged, false); assert.equal(closed.physicalClosed, true); assert.equal(other.host.runtimes.size, 0);
});

test('unacknowledged detach remains attached to owner cleanup and is retryable', async t => {
    let fail = true; const h = harness(t, { detachFailure: () => fail }), a = h.owner(), b = h.owner(2);
    const acquired = await h.host.acquire(a); await h.host.acquire(b);
    await h.host.openView({ ...a, executionId: acquired.executionId, surface: 'full' }, { show: false });
    await assert.rejects(a.revoke(), /not acknowledged/);
    assert.equal(a.cleanups.size, 1); assert.equal(h.activePorts.size, 1); assert.equal(h.windows[0].isDestroyed(), false);
    fail = false; await a.revoke(); assert.equal(a.cleanups.size, 0); assert.equal(h.activePorts.size, 0);
    await b.revoke(); assert.equal(h.host.runtimes.size, 0);
});

test('release fences a held attach before its ACK and rejects same-owner reacquire while B keeps execution alive', async t => {
    const h = harness(t, { ignore: message => ['attach', 'detach'].includes(message.type) });
    const a = h.owner(), b = h.owner(2), acquired = await h.host.acquire(a); await h.host.acquire(b);
    const target = new Contents(); target.id = a.ownerId;
    const attaching = h.host.connect({ ...a, executionId: acquired.executionId, target });
    const rejected = assert.rejects(attaching, /ended during attachment/);
    await tick(); const releasing = h.host.release(a); await tick();
    await assert.rejects(h.host.acquire(a), /pinned/);
    const attach = h.lifecycle.find(message => message.type === 'attach');
    const detach = h.lifecycle.find(message => message.type === 'detach');
    h.windows[0].hostPort.postMessage({ id: attach.id, ok: true }); await tick();
    assert.equal(target.received.length, 0, 'A must not receive the port after execution-owner release began');
    h.windows[0].hostPort.postMessage({ id: detach.id, ok: true });
    await rejected; assert.equal((await releasing).refCount, 1);
    assert.equal(h.windows[0].isDestroyed(), false); assert.equal(target.received.length, 0);
});

test('execution crash revokes all connections and physically closes its static source', async t => {
    const h = harness(t), a = h.owner(); await h.host.acquire(a);
    h.windows[0].webContents.emit('render-process-gone'); await tick(); await tick();
    assert.equal(h.windows[0].isDestroyed(), true); assert.equal(h.serverCloses, 1); assert.equal(h.host.runtimes.size, 0);
});

test('owned static server applies isolation and finite files, denying symlink/traversal/dotfiles/unknown types', async t => {
    const f = fixture(t), server = createPackagedRendererServer({ indexFile: 'execution.html', crossOriginIsolated: true,
        strictPublicFiles: true, contentSecurityPolicy: "default-src 'self'" });
    const state = await server.start({ rootDirectory: path.join(f.dir, 'public') }); t.after(() => server.close());
    const wasm = await fetch(state.origin + '/core.wasm'); assert.equal(wasm.status, 200);
    assert.equal(wasm.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(wasm.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(wasm.headers.get('content-type'), 'application/wasm');
    assert.equal(wasm.headers.get('content-security-policy'), "default-src 'self'");
    fs.writeFileSync(path.join(f.dir, 'public', '.hidden.json'), '{}'); fs.writeFileSync(path.join(f.dir, 'public', 'secret.cjs'), '');
    for (const relative of ['.hidden.json', 'secret.cjs', '%2e%2e%2fpackage.json']) {
        assert.notEqual((await fetch(state.origin + '/' + relative)).status, 200);
    }
    // A directory junction needs no Windows symlink privilege and exercises intermediate components.
    fs.symlinkSync(path.join(f.dir, 'public'), path.join(f.dir, 'public', 'linked'), 'junction');
    assert.equal((await fetch(state.origin + '/linked/core.wasm')).status, 404);
    fs.writeFileSync(path.join(f.dir, 'public', 'large.bin'), Buffer.alloc(8 * 1024 * 1024));
    const http = require('node:http');
    let stalledRequest;
    const stalled = await new Promise((resolve, reject) => {
        stalledRequest = http.get(state.origin + '/large.bin', response => { response.pause(); resolve(response); });
        stalledRequest.on('error', reject);
    });
    t.after(() => { stalled.destroy(); stalledRequest.destroy(); });
    let timer;
    await Promise.race([server.close(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Owned server retained stalled public file socket')), 1000);
    })]).finally(() => clearTimeout(timer));
    stalled.destroy(); stalledRequest.destroy(); await assert.rejects(fetch(state.origin));
});

test('IPC requires a real acknowledged registered-owner guard and returns only an opaque endpoint', async t => {
    const h = harness(t), renderer = new Contents(), methods = new Map(); renderer.mainFrame = {};
    const runtime = { streamId: h.runtimeId, nativeOwnerControl: true, hostInfo: { wsUrl: 'ws://127.0.0.1:49151/ws?token=not-public', runtimeConfig: h.config } };
    const supervisor = new SubappOwnerSupervisor({ resolveRuntime: () => runtime });
    const input = { generation: supervisor.connect(renderer).generation, ownerSessionId: randomUUID(), toolId: 'fixture' };
    const event = { sender: renderer, senderFrame: renderer.mainFrame }; let selections = 0, released = 0;
    registerBrowserExecutionHandlers({ ipcMain: { handle: (name, handler) => methods.set(name, handler) }, host: h.host, supervisor,
        resolveRuntime: () => runtime, prepareLaunch: async () => { selections++; return { config: h.config, release() { released++; } }; } });
    const invoke = payload => methods.get('subapp-browser-execution')(event, { ...input, ...payload });
    await assert.rejects(invoke({ action: 'acquire' }), /binding has ended/);
    await supervisor.track(renderer, input);
    const acquired = await invoke({ action: 'acquire', url: 'https://attacker', packagePath: 'C:/attacker' });
    assert.deepEqual(Object.keys(acquired), ['endpoint', 'version']); assert.equal(acquired.endpoint.kind, 'browser-message-port');
    assert.match(acquired.endpoint.runtimeId, /^[a-f0-9-]{36}$/); assert.equal(selections, 1); assert.equal(released, 1);
    assert.equal(JSON.stringify(acquired).includes('127.0.0.1'), false); assert.equal(JSON.stringify(acquired).includes('token'), false);
    await invoke({ action: 'connect', runtimeId: acquired.endpoint.runtimeId }); assert.equal(renderer.received.length, 1);
    // A document crash ends the opaque endpoint while the registered Node owner can
    // remain live. Reacquire must create a new instance, not return a stale cache.
    h.windows[0].webContents.emit('render-process-gone'); await tick(); await tick();
    const replacement = await invoke({ action: 'acquire' });
    assert.notEqual(replacement.endpoint.runtimeId, acquired.endpoint.runtimeId); assert.equal(selections, 2); assert.equal(released, 2);
    await assert.rejects(invoke({ action: 'connect', runtimeId: acquired.endpoint.runtimeId }), /stale/);
    const releasedOwner = await supervisor.release(renderer, input); assert.equal(releasedOwner.ok, true); assert.equal(h.host.runtimes.size, 0);
    await assert.rejects(invoke({ action: 'connect', runtimeId: acquired.endpoint.runtimeId }), /binding has ended/);
});

test('IPC concurrent acquire shares selection; release fences reacquire until its physical close receipt', async t => {
    const h = harness(t, { ignore: message => message.type === 'shutdown' }), renderer = new Contents(), handlers = new Map(); renderer.mainFrame = {};
    const runtime = { streamId: h.runtimeId, nativeOwnerControl: true, hostInfo: { wsUrl: 'ws://127.0.0.1:49151/ws', runtimeConfig: h.config } };
    const supervisor = new SubappOwnerSupervisor({ resolveRuntime: () => runtime });
    const input = { generation: supervisor.connect(renderer).generation, ownerSessionId: randomUUID(), toolId: 'fixture' };
    await supervisor.track(renderer, input);
    const selected = Promise.withResolvers(); let selectionCount = 0;
    registerBrowserExecutionHandlers({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, host: h.host, supervisor,
        resolveRuntime: () => runtime, prepareLaunch: async () => { selectionCount++; await selected.promise; return { config: h.config, release() {} }; } });
    const invoke = payload => handlers.get('subapp-browser-execution')({ sender: renderer, senderFrame: renderer.mainFrame }, { ...input, ...payload });
    const first = invoke({ action: 'acquire' }), second = invoke({ action: 'acquire' });
    assert.equal(selectionCount, 1); selected.resolve(); const [a, b] = await Promise.all([first, second]); assert.deepEqual(a, b);
    const releasing = invoke({ action: 'release', runtimeId: a.endpoint.runtimeId }); await tick();
    await assert.rejects(invoke({ action: 'acquire' }), /being released|binding has ended/);
    const shutdown = h.lifecycle.find(message => message.type === 'shutdown');
    h.windows[0].hostPort.postMessage({ id: shutdown.id, ok: true });
    assert.equal((await releasing).physicalClosed, true); assert.equal(h.host.runtimes.size, 0);
});

test('real supervised IPC bindProcess returns an owner-scoped JSON capability and routes only its registered process', async t => {
    const h = harness(t), renderer = new Contents(), handlers = new Map(), sent = []; renderer.mainFrame = {};
    const runtime = { streamId: h.runtimeId, nativeOwnerControl: true, messagePort: { maxMessageBytes: 4096 },
        hostInfo: { wsUrl: 'ws://127.0.0.1:49151/ws', runtimeConfig: h.config } };
    const supervisor = new SubappOwnerSupervisor({ resolveRuntime: () => runtime });
    const input = { generation: supervisor.connect(renderer).generation, ownerSessionId: randomUUID(), toolId: 'fixture' };
    const broker = new SubappBrowserProcessBroker({ host: h.host, send: async (stream, message) => { sent.push({ stream, message }); },
        resolveStream: stream => stream === runtime.streamId ? { toolId: 'fixture', messagePort: runtime.messagePort } : null });
    registerBrowserExecutionHandlers({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, host: h.host, supervisor, broker,
        resolveRuntime: () => runtime, prepareLaunch: async () => ({ config: h.config, release() {} }) });
    const invoke = payload => handlers.get('subapp-browser-execution')({ sender: renderer, senderFrame: renderer.mainFrame }, { ...input, ...payload });
    await assert.rejects(invoke({ action: 'bindProcess', ownerSessionId: 'forged' }), /binding has ended/);
    await supervisor.track(renderer, input);
    const [one, same] = await Promise.all([invoke({ action: 'bindProcess' }), invoke({ action: 'bindProcess' })]);
    assert.deepEqual(one, same); assert.deepEqual(Object.keys(one), ['endpoint', 'connectionId']); assert.equal(JSON.stringify(one).includes('127.0.0.1'), false);
    assert.equal(renderer.received.length, 0, 'Node binding never hands the private execution port to a renderer');
    const request = { type: REQUEST, version: 1, runtimeId: one.endpoint.runtimeId, connectionId: one.connectionId, requestId: 'finite', payload: {} };
    broker.handle(runtime.streamId, request); await tick();
    h.activePorts.get(one.connectionId).postMessage({ ...request, type: RESULT, ok: true, result: { snapshot: 'bounded' } }); await tick();
    assert.equal(sent.at(-1).stream, runtime.streamId); assert.deepEqual(sent.at(-1).message.result, { snapshot: 'bounded' });
    await supervisor.release(renderer, input);
    assert.equal(h.host.runtimes.size, 0); assert.equal(broker.connections.size, 0); assert.equal(broker.pendingCount, 0);
});

test('opted-in installed View gets an independent private Node port; close failure remains joined and retryable', async t => {
    const h = harness(t), renderer = new Contents(), handlers = new Map(), sent = []; renderer.mainFrame = {};
    h.manifest.ailySubapp.runtime.nodeControl = { protocol: NODE_CONTROL_PROTOCOL };
    h.manifest.ailySubapp.runtime.processMessagePort = { transport: 'node-ipc-v1', maxMessageBytes: 1024 * 1024 }; h.save();
    const runtime = { streamId: h.runtimeId, nativeOwnerControl: true, messagePort: { maxMessageBytes: 1024 * 1024 },
        hostInfo: { wsUrl: 'ws://127.0.0.1:49151/ws', runtimeConfig: h.config } };
    const supervisor = new SubappOwnerSupervisor({ resolveRuntime: () => runtime });
    const input = { generation: supervisor.connect(renderer).generation, ownerSessionId: randomUUID(), toolId: 'fixture' };
    const broker = new SubappBrowserProcessBroker({ host: h.host, send: async () => ({ success: true }),
        resolveStream: stream => stream === runtime.streamId ? { toolId: 'fixture', messagePort: runtime.messagePort } : null });
    let detachFails = true;
    const nodeControlBroker = new SubappNodeControlBroker({ MessageChannelMain: Channel, timeoutMs: 100,
        resolveRuntime: stream => stream === runtime.streamId ? runtime : null,
        send: async (stream, frame) => {
            sent.push({ stream, frame }); const ok = frame.type !== NODE_CONTROL_TYPES.detach || !detachFails;
            queueMicrotask(() => nodeControlBroker.handle(stream, { type: frame.type === NODE_CONTROL_TYPES.attach ? NODE_CONTROL_TYPES.attached : NODE_CONTROL_TYPES.detached,
                version: 1, runtimeId: frame.runtimeId, connectionId: frame.connectionId, requestId: frame.requestId, ok,
                ...(!ok ? { errorCode: 'FIXTURE_FAILURE', error: 'Actual Node detach failed' } : {}) }));
            return { success: true };
        } });
    t.after(async () => { detachFails = false; await nodeControlBroker.closeAll(); });
    registerBrowserExecutionHandlers({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, host: h.host, supervisor, broker, nodeControlBroker,
        resolveRuntime: () => runtime, prepareLaunch: async () => ({ config: h.config, release() {} }) });
    const invoke = payload => handlers.get('subapp-browser-execution')({ sender: renderer, senderFrame: renderer.mainFrame }, { ...input, ...payload });
    await supervisor.track(renderer, input);
    const acquired = await invoke({ action: 'acquire' });
    const view = await invoke({ action: 'openView', runtimeId: acquired.endpoint.runtimeId, surface: 'full', owner: 'forged', url: 'http://attacker' });
    const target = h.windows[1].webContents;
    assert.deepEqual(target.received.map(frame => frame.channel), ['subapp-browser-execution-port', 'subapp-node-control-port']);
    const attachment = sent.find(item => item.frame.type === NODE_CONTROL_TYPES.attach);
    assert.equal(attachment.stream, runtime.streamId); assert.equal(attachment.frame.packageName, h.config.packageName);
    assert.equal(attachment.frame.context.sessionId, input.ownerSessionId);
    assert.deepEqual(attachment.frame.context.browserExecution.endpoint, acquired.endpoint);
    assert.equal(attachment.frame.context.browserExecution.connectionId, [...broker.connections.keys()][0]);
    assert.equal(JSON.stringify(target.received.at(-1).data).includes(input.ownerSessionId), false);
    await assert.rejects(invoke({ action: 'closeView', runtimeId: acquired.endpoint.runtimeId, connectionId: view.connectionId }), /cleanup was not acknowledged/);
    assert.equal(h.windows[1].isDestroyed(), false); assert.equal(nodeControlBroker.connections.size, 1);
    assert.equal(h.host.runtimes.get(runtime.streamId).connections.size, 2);
    detachFails = false;
    await invoke({ action: 'closeView', runtimeId: acquired.endpoint.runtimeId, connectionId: view.connectionId });
    assert.equal(h.windows[1].isDestroyed(), true); assert.equal(nodeControlBroker.connections.size, 0);
    assert.equal(h.host.runtimes.size, 1); assert.equal(broker.connections.size, 1);
    await supervisor.release(renderer, input);
    assert.equal(h.host.runtimes.size, 0); assert.equal(broker.connections.size, 0);
});

test('private owner handle survives connection replacement/View close; only actual owner departure releases domain holds', async t => {
    const h = harness(t), a = h.owner(), b = h.owner(2), acquired = await h.host.acquire(a); await h.host.acquire(b);
    const first = await h.host.connectRuntime({ ...a, executionId: acquired.executionId });
    const handle = h.lifecycle.find(message => message.type === 'attach').ownerHandle;
    assert.match(handle, /^[a-f0-9-]{36}$/); assert.notEqual(handle, a.leaseId);
    assert.equal(JSON.stringify(acquired).includes(handle), false);
    await first.close();
    await h.host.connectRuntime({ ...a, executionId: acquired.executionId });
    const view = await h.host.openView({ ...a, executionId: acquired.executionId, surface: 'full' }, { show: false });
    await h.host.closeView({ ...a, ...view });
    assert.equal(h.lifecycle.filter(message => message.type === 'owner-release').length, 0);
    assert.ok(h.lifecycle.filter(message => message.type === 'attach').every(message => message.ownerHandle === handle));
    assert.equal((await h.host.release(a)).refCount, 1);
    assert.deepEqual(h.lifecycle.filter(message => message.type === 'owner-release').map(message => message.ownerHandle), [handle]);
    assert.equal(h.windows[0].isDestroyed(), false);
});

test('failed private owner release retains its owner/handle and cleanup for retry while another owner runs', async t => {
    let fail = true; const h = harness(t, { ownerReleaseFailure: () => fail }), a = h.owner(), b = h.owner(2);
    await h.host.acquire(a); await h.host.acquire(b);
    await assert.rejects(a.revoke(), /lifecycle request failed/);
    const state = h.host.runtimes.get(a.runtimeId);
    assert.equal(state.owners.size, 2); assert.equal(state.ownerHandles.size, 2); assert.equal(a.cleanups.size, 1);
    assert.equal(h.host.isCurrent({ ...a, executionId: state.executionId }), false);
    assert.equal(h.host.isCurrent({ ...b, executionId: state.executionId }), true);
    fail = false; await a.revoke(); assert.equal(state.owners.size, 1); assert.equal(state.ownerHandles.size, 1);
    await b.revoke(); assert.equal(h.host.runtimes.size, 0);
});

test('final physical listener close failure retains owner cleanup even after domain owner-release ACK', async t => {
    let fail = true; const h = harness(t, { serverCloseFailure: () => fail }), a = h.owner(); await h.host.acquire(a);
    await assert.rejects(h.host.release(a), /listener close unconfirmed/);
    assert.equal(h.host.runtimes.size, 1); assert.equal(a.cleanups.size, 1);
    fail = false; await a.revoke(); assert.equal(h.host.runtimes.size, 0); assert.equal(a.cleanups.size, 0);
});

test('strict static server retains a failed close resource until a subsequent real close acknowledgement', async t => {
    const f = fixture(t); let fail = true, attempts = 0;
    const serverInstance = Object.assign(new EventEmitter(), { listening: false,
        listen() { this.listening = true; queueMicrotask(() => this.emit('listening')); },
        address() { return { port: 49153 }; },
        close(callback) { attempts++; if (fail) callback(new Error('Controlled socket close failure')); else { this.listening = false; callback(); } },
        closeAllConnections() {},
    });
    const server = createPackagedRendererServer({ strictPublicFiles: true, indexFile: 'execution.html', createHttpServer: () => serverInstance });
    await server.start({ rootDirectory: path.join(f.dir, 'public') });
    await assert.rejects(server.close(), /socket close failure/);
    assert.equal(server.status().state, 'ready'); assert.equal(serverInstance.listening, true);
    fail = false; await server.close(); assert.equal(attempts, 2); assert.equal(server.status().state, 'stopped');
});
