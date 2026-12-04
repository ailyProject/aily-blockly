'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const childProcess = require('node:child_process');
const discovery = require('../../electron/cli-discovery-lifecycle');
const { pruneDiscoveryFiles, startDiscoveryFileMaintenance } = discovery;
const { startCliBridge } = require('../../electron/cli-bridge');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aily-discovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const removed = [];
  const native = { binding: { identity: () => '100', removeDescriptor: (...args) => removed.push(args) } };
  function write(pid, data = {}) { const file = path.join(root, pid + '.json');fs.writeFileSync(file, JSON.stringify({ pid, token: 'a'.repeat(32), ...data }));return file; }
  return { root, native, removed, write };
}
test('keeps live and unresponsive instances without probing their HTTP endpoint', async t => {
  const f = fixture(t);f.write(101, { processCreated: '100' });
  await pruneDiscoveryFiles(f.root, { native: f.native, isAlive: () => true });assert.deepEqual(f.removed, []);
});
test('removes only a confirmed dead descriptor with its exact publication identity', async t => {
  const f = fixture(t);const file = f.write(102, { instanceId: 'b'.repeat(32) });
  await pruneDiscoveryFiles(f.root, { native: f.native, isAlive: () => false });assert.deepEqual(f.removed, [[file, 'instanceId', 'b'.repeat(32)]]);
});
test('PID reuse does not keep a descriptor belonging to an older process', async t => {
  const f = fixture(t);const file = f.write(103, { processCreated: '99' });
  await pruneDiscoveryFiles(f.root, { native: f.native, isAlive: () => true });assert.deepEqual(f.removed, [[file, 'token', 'a'.repeat(32)]]);
});
test('inaccessible process identities, malformed files and mismatched filenames remain untouched', async t => {
  const f = fixture(t);f.write(104, { processCreated: '100' });f.native.binding.identity = () => { throw Error('access denied'); };
  f.write(105, { pid: 106 });fs.writeFileSync(path.join(f.root, '107.json'), '{');
  await pruneDiscoveryFiles(f.root, { native: f.native, isAlive: () => true });assert.deepEqual(f.removed, []);
});

async function waitFor(predicate) {
  const signal = AbortSignal.timeout(2000);
  while (!predicate()) await delay(5, undefined, { signal });
}

for (const scenario of ['startup crash', 'startup timeout', 'cleanup crash', 'cleanup timeout', 'normal']) {
  test(`CLI discovery publishes the current descriptor with isolated helper ${scenario}`, async t => {
    const { root } = fixture(t);
    t.mock.method(os, 'homedir', () => root);
    const descriptorPath = path.join(root, '.aily-blockly', 'cli-bridge', process.pid + '.json');
    const readDescriptor = () => JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
    const processCreated = '134081410000000000';
    const requests = [];
    const warnings = [];
    const hasObserver = !scenario.startsWith('startup');
    const helper = new EventEmitter();
    helper.unref = () => {};
    helper.kill = () => { helper.killed = true; };
    const crash = () => queueMicrotask(() => {
      helper.emit('disconnect');
      helper.emit('exit', 0xC000001D);
    });
    helper.send = (message, callback) => {
      requests.push(message);
      callback(null);
      if (message.type === 'watch') {
        if (scenario === 'startup crash') crash();
        if (hasObserver) {
          queueMicrotask(() => helper.emit('message', { type: 'ready', processCreated }));
        }
      } else if (message.type === 'prune') {
        assert.equal(readDescriptor().processCreated, processCreated);
        if (scenario === 'cleanup crash') crash();
        if (scenario === 'normal') queueMicrotask(() => helper.emit('message', { type: 'pruned' }));
      } else {
        assert.fail('Unexpected helper IPC request');
      }
    };
    const polluted = { aily_child_path: 'dev-child', node_path: 'dev-modules', NODE_OPTIONS: '--trace-warnings' };
    for (const [key, value] of Object.entries(polluted)) {
      const original = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (original === undefined) delete process.env[key];
        else process.env[key] = original;
      });
    }
    const spawn = t.mock.method(childProcess, 'spawn', (executable, args, options) => {
      assert.equal(executable, process.execPath);
      assert.deepEqual(args.slice(0, 2), ['-e', 'require(process.argv[1])']);
      assert.equal(path.basename(args[2]), 'cli-discovery-helper.js');
      const keys = Object.keys(options.env).map(key => key.toUpperCase());
      for (const key of Object.keys(polluted)) assert(!keys.includes(key.toUpperCase()));
      assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1');
      assert.deepEqual(options.stdio, ['ignore', 'ignore', 'ignore', 'ipc']);
      return helper;
    });
    t.mock.method(discovery, 'startDiscoveryFileMaintenance', (filename, instanceId, logger) =>
      startDiscoveryFileMaintenance(filename, instanceId, logger, {
        platform: 'win32', startupTimeoutMs: 25, pruneTimeoutMs: 25,
      }));
    const bridge = startCliBridge({
      handleCommand: () => ({ ok: true }),
      getStatus: () => ({ pid: process.pid }),
      logger: { log() {}, error() {}, warn: (...args) => warnings.push(args) },
    });
    t.after(() => bridge.close());

    await waitFor(() => bridge.getPort());
    const descriptor = readDescriptor();
    assert.equal(descriptor.processCreated, hasObserver ? processCreated : undefined);
    assert.equal(descriptor.port, bridge.getPort());
    assert.equal((await (await fetch(`http://127.0.0.1:${descriptor.port}/ping`)).json()).pid, process.pid);
    assert.deepEqual(requests.map(request => request.type), hasObserver ? ['watch', 'prune'] : ['watch']);
    assert.equal(spawn.mock.callCount(), 1);
    assert(!JSON.stringify(requests).includes(descriptor.token));
    if (scenario !== 'normal') await waitFor(() => warnings.length === 1);
    if (scenario.endsWith('crash')) assert.match(warnings[0].join(' '), /0xC000001D/);
    assert.equal(helper.killed || false, scenario !== 'normal');

    bridge.close();
    assert.equal(fs.existsSync(descriptorPath), false);
  });
}
