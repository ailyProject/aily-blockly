'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../../electron/window'), 'utf8');
const start = source.indexOf("    ipcMain.on('child-app-host-ready'");
const end = source.indexOf('\n    const loadSubWindowBasePage', start);
function fixture() {
  const win = new EventEmitter(), ipcMain = new EventEmitter(), sent = [];
  win.isDestroyed = () => false;
  win.webContents = { send: (_channel, payload) => sent.push(payload) };
  const context = { openWindows: new Map([['/child-tool/ffs-manager-child', win]]), normalizeSubWindowUrl: path => path,
    mainWindow: {}, BrowserWindow: { fromWebContents: sender => sender === win.webContents ? win : null },
    ipcMain, setTimeout, clearTimeout };
  vm.runInNewContext(source.slice(start,end)+'\nthis.request=requestChildAppHostCommand;', context);
  const ready = (id, sender = win.webContents) => ipcMain.emit('child-app-host-ready', { sender }, id);
  return { win, ipcMain, sent, ready, request: (action, toolId) => context.request('/child-tool/ffs-manager-child', { action, toolId }, 20) };
}
for (const action of ['close','closeAll']) test(`${action} succeeds when the window closes before the renderer reply`, async () => {
  const f = fixture(), result = f.request(action); f.win.emit('closed');
  assert.equal((await result).ok,true); assert.equal(f.ipcMain.listenerCount('child-app-host-command-response'),0);
});
test('an explicit cancellation does not close the window and removes all temporary listeners', async () => {
  const f = fixture(), result = f.request('closeAll');
  f.ipcMain.emit('child-app-host-command-response', { sender: {} }, { requestId:f.sent[0].requestId,result:{ok:true} });
  assert.equal(f.ipcMain.listenerCount('child-app-host-command-response'),1);
  f.ipcMain.emit('child-app-host-command-response', { sender:f.win.webContents }, { requestId:f.sent[0].requestId,result:{ok:false} });
  assert.equal((await result).ok,false); assert.equal(f.win.listenerCount('closed'),0);
});
test('a missing response fails safely and removes window and IPC listeners', async () => {
  const f=fixture(); assert.equal((await f.request('closeAll')).ok,false);
  assert.equal(f.win.listenerCount('closed'),0); assert.equal(f.ipcMain.listenerCount('child-app-host-command-response'),0);
});
test('immediate embed waits for the matching controller and dispatches exactly once', async () => {
  const f = fixture();
  const result = f.request('embed', 'ffs-manager-child');
  f.ready('ffs-manager-child', {});
  f.ready('other');
  assert.equal(f.sent.length, 0);
  f.ready('ffs-manager-child');
  f.ready('ffs-manager-child');
  assert.equal(f.sent.length, 1);
  f.ipcMain.emit('child-app-host-command-response', { sender: f.win.webContents },
    { requestId: f.sent[0].requestId, result: { ok: true } });
  assert.equal((await result).ok, true);
  assert.equal(f.win.listenerCount('child-app-host-ready'), 0);
});
test('closed or timed out windows never deliver a deferred command later', async () => {
  for (const close of [true, false]) {
    const f = fixture();
    const result = f.request('embed', 'ffs-manager-child');
    if (close) f.win.emit('closed');
    assert.equal((await result).ok, false);
    f.ready('ffs-manager-child');
    assert.equal(f.sent.length, 0);
    assert.equal(f.win.listenerCount('child-app-host-ready'), 0);
  }
});
test('an already-ready window delivers immediately and cleans up if the renderer is gone', async () => {
  const f = fixture();
  f.ready('ffs-manager-child');
  f.win.webContents.send = () => { throw Error('renderer gone'); };
  const result = await f.request('embed', 'ffs-manager-child');
  assert.equal(result.ok, false);
  assert.equal(result.commandDispatched, false);
  assert.equal(result.message, 'renderer gone');
  assert.equal(f.win.listenerCount('closed'), 0);
  assert.equal(f.ipcMain.listenerCount('child-app-host-command-response'), 0);
});
