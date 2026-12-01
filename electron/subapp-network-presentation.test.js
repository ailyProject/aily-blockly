'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { NetworkPresentations } = require('./subapp-network-presentation');

function setup() {
    const registry = new NetworkPresentations();
    const workspace = { id: 1, isDestroyed: () => false };
    const url = 'https://editor.example/#/child-tool/simulator';
    const child = Object.assign(new EventEmitter(), { id: 2, getURL: () => url, isDestroyed: () => false });
    const window = Object.assign(new EventEmitter(), { webContents: child });
    const records = new Map([[2, { lease: {}, assertCurrent() {} }]]);
    const authority = { senderId: 1, streamId: 'runtime-a', toolId: 'simulator' };
    const session = { streamId: 'runtime-a', owners: new Set([2]) };
    const resolve = () => registry.resolve({ authority, session, hasOwner: (s, id) => s.owners.has(id),
        requireCurrentController() {}, broker: { resolveNetworkOwner: ({ownerId, runtimeId, toolId}) =>
            runtimeId === 'runtime-a' && toolId === 'simulator' ? records.get(ownerId) || null : null } });
    return { resolve, records, authority, session, child, window, registry,
        registration: { workspace, sender: workspace, window, route: '/child-tool/simulator', url } };
}

test('original embedded owner, no active standalone owner', () => {
    const t = setup(); t.records.set(1, { embedded: true });
    assert.equal(t.resolve(), t.records.get(1));
});
test('only the workspace-created live tool window and its exact stream can supply a network owner', () => {
    const t = setup();
    for (const patch of [{sender: t.child}, {route:'/settings'}, {route:'/child-tool/other'}]) {
        t.registry.register({...t.registration, ...patch}); assert.equal(t.resolve(), null);
    }
    t.registry.register(t.registration);
    const original = t.resolve(); original.assertCurrent();
    t.authority.senderId = 3; assert.equal(t.resolve(), null); t.authority.senderId = 1;
    t.session.streamId = 'other'; assert.equal(t.resolve(), null); t.session.streamId = 'runtime-a';
    t.session.owners.clear(); assert.throws(original.assertCurrent); t.session.owners.add(2);
    t.records.set(1, {}); assert.equal(t.resolve(), null); assert.throws(original.assertCurrent); t.records.delete(1);
    t.child.getURL = () => 'https://elsewhere.example/#/child-tool/simulator';
    assert.equal(t.resolve(), null); assert.throws(original.assertCurrent);
    t.child.getURL = () => t.registration.url; t.window.emit('closed');
    assert.equal(t.resolve(), null); assert.throws(original.assertCurrent);
});
test('a replacement does not inherit a retired presentation or lose its registration when the old window closes', () => {
    const t = setup(); t.registry.register(t.registration); const original=t.resolve();
    const window=Object.assign(new EventEmitter(), { webContents: Object.assign(new EventEmitter(),
        {id: 3, getURL: t.child.getURL, isDestroyed: () => false}) });
    t.registry.register({...t.registration, window}); assert.throws(original.assertCurrent);
    t.window.emit('closed'); t.records.set(3, t.records.get(2)); t.session.owners.add(3);
    t.resolve().assertCurrent(); window.webContents.emit('destroyed'); assert.equal(t.resolve(), null);
});
