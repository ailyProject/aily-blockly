'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { acquireOwner, releaseOwner } = require('../../electron/child-tool-session-leases');
const { prepareIdleChatRestart } = require('../../electron/child-tool-session-process');

const idleHealth = { ok: true, state: 'ready', agent: { openSessions: 4, streamingSessions: 0 } };
const idleReceipt = { ok: true, idleRestartVersion: 1 };
const chatUrl = 'http://127.0.0.1:4100/?token=local%2Btoken';
const reply = (body, status = 200) => ({ status, json: async () => body });

function chatHarness() {
  const harness = createHarness();
  const session = harness.register('chat-stream', 'aily-chat');
  session.hostInfo.url = chatUrl;
  session.hostInfo.persistent = true;
  const request = { toolId: 'aily-chat', streamId: session.streamId, leaseId: 'panel', onlyIfIdle: true };
  const restart = (overrides = {}) => harness.api.restartChildToolSession({ ...request, ...overrides }, 1);
  const calls = [], stops = [];
  harness.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return reply(url.pathname === '/health' ? { ...idleHealth, ...idleReceipt } : idleReceipt);
  };
  harness.stop = async current => { stops.push(current.streamId); return true; };
  return { harness, session, restart, calls, stops };
}

test('idle Chat update probes the registered process and reserves idle state without passing its token in the URL', async () => {
  const { session, restart, calls, stops } = chatHarness();
  acquireOwner(session, 1, 'panel');
  assert.equal((await restart({ url: 'http://127.0.0.1:9999/?token=wrong' })).success, true);
  assert.deepEqual(calls.map(call => call.url), ['http://127.0.0.1:4100/health', 'http://127.0.0.1:4100/api/prepare-update']);
  assert.ok(calls.every(({ options }) => options.redirect === 'error' && options.cache === 'no-store'));
  assert.equal(calls[0].options.headers, undefined);
  assert.equal(calls[1].options.method, 'POST');
  assert.equal(calls[1].options.headers.Authorization, 'Bearer local+token');
  assert.deepEqual(stops, ['chat-stream']);
});

test('an unowned persistent legacy Chat can update only after a positive idle snapshot', async () => {
  const { harness, restart, stops } = chatHarness();
  const attempts = [];
  harness.fetch = async url => { attempts.push(url.pathname); return reply(idleHealth); };
  assert.equal((await restart({ leaseId: '' })).success, true);
  assert.deepEqual(attempts, ['/health']);
  assert.deepEqual(stops, ['chat-stream']);
});

test('automatic restart requires an exact stream and exclusive ownership, even with a shared restart flag', async () => {
  const { session, restart, calls, stops } = chatHarness();
  acquireOwner(session, 1, 'panel');
  for (const invalid of [{ streamId: '' }, { streamId: 'stale' }, { leaseId: 'other' }, { restartShared: true }]) {
    assert.equal((await restart(invalid)).success, false);
  }
  acquireOwner(session, 2, 'standalone');
  assert.equal((await restart()).reason, 'shared-runtime-in-use');
  assert.equal((await restart({ restartShared: true })).success, false);
  assert.deepEqual(calls, []);
  assert.deepEqual(stops, []);
});

test('a busy, failed or ambiguous idle check never reaches the process stopper or downgrades to legacy checks', async () => {
  const { harness, session, restart, stops } = chatHarness();
  const modern = reply({ ...idleHealth, ...idleReceipt });
  for (const responses of [
    [reply({ ...idleHealth, agent: { streamingSessions: 1 } })], [reply({ ...idleHealth, agent: {} })],
    [reply({ ...idleHealth, agent: { streamingSessions: '0' } })], [reply({ ...idleHealth, state: 'starting' })],
    [reply({ ...idleHealth, ok: false })], [reply(idleHealth, 500)], [reply({ ...idleHealth, idleRestartVersion: 2 })],
    [modern, reply(idleReceipt, 409)], [modern, reply({ ok: false, idleRestartVersion: 1 })],
    [modern, reply({ ok: true })], [modern, reply({ ok: true, idleRestartVersion: 2 })], [modern], [],
  ]) {
    harness.fetch = async () => {
      if (!responses.length) throw new Error('offline');
      return responses.shift();
    };
    assert.equal((await restart()).reason, 'chat-not-idle');
    assert.equal(harness.api.childToolSessions.get('aily-chat'), session);
  }
  assert.deepEqual(stops, []);
  assert.equal(harness.messages.length, 0);
});

test('Chat idle checks restrict the endpoint and bound the time spent waiting for the complete response', async () => {
  let called = false;
  for (const url of ['invalid', 'https://127.0.0.1:4100/', 'http://127.0.0.1/', 'http://localhost:4100/',
    'http://user@127.0.0.1:4100/', 'http://192.0.2.1:4100/']) {
    assert.equal(await prepareIdleChatRestart(url, () => true, { fetchImpl: () => { called = true; } }), false);
  }
  assert.equal(called, false);
  const health = reply({ ...idleHealth, ...idleReceipt });
  assert.equal(await prepareIdleChatRestart('http://127.0.0.1:4100/', () => true, { fetchImpl: async () => health }), false);
  const pending = new Promise(() => {});
  for (const fetchImpl of [() => pending, async url => url.pathname === '/health' ? health : { status: 200, json: () => pending }]) {
    assert.equal(await prepareIdleChatRestart(chatUrl, () => true, { fetchImpl, timeoutMs: 10 }), false);
  }
});

test('a lease, process or shutdown change during either Chat check invalidates the automatic restart', async () => {
  for (const endpoint of ['/health', '/api/prepare-update']) {
    for (const change of ['owner', 'brief-owner', 'exit', 'missing-process', 'new-pid', 'replacement', 'quit']) {
      const { harness, session, restart, stops, calls } = chatHarness();
      acquireOwner(session, 1, 'panel');
      const fetch = harness.fetch;
      harness.fetch = async (url, options) => {
        if (url.pathname === endpoint) {
          if (change === 'owner') acquireOwner(session, 2, 'another-window');
          if (change === 'brief-owner') {
            acquireOwner(session, 2, 'another-window');
            releaseOwner(session, 2, 'another-window');
          }
          if (change === 'exit') harness.exit({ streamId: session.streamId, expected: false });
          if (change === 'missing-process') harness.active = [];
          if (change === 'new-pid') harness.active[0].pid++;
          if (change === 'replacement') harness.register('replacement', 'aily-chat');
          if (change === 'quit') harness.api.beginWindowShutdown();
        }
        return fetch(url, options);
      };
      assert.equal((await restart()).reason, 'chat-not-idle', endpoint + change);
      assert.equal(calls.length, endpoint === '/health' ? 1 : 2);
      assert.deepEqual(stops, []);
    }
  }
});

test('concurrent shared restarts stop once and broadcast an expected exit to all windows', async () => {
  const harness = createHarness();
  const session = harness.register('shared-stream');

  acquireOwner(session, 1, 'background');
  acquireOwner(session, 2, 'standalone');

  let stops = 0, finish;

  harness.stop = () => {
    stops++;

    return new Promise(resolve => { finish = resolve; });
  };

  const request = { toolId: 'fixture', streamId: 'shared-stream', leaseId: 'standalone', restartShared: true };
  const first = harness.api.restartChildToolSession(request, 2);
  const second = harness.api.restartChildToolSession({ ...request, leaseId: 'background' }, 1);

  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stops, 1);
  assert.equal(harness.api.childToolSessions.get('fixture'), session);
  finish(true);

  for (const result of await Promise.all([first, second])) assert.equal(result.success, true);

  assert.equal(harness.api.childToolSessions.has('fixture'), false);
  assert.equal(harness.messages.length, 2);
  assert.equal(harness.messages.every(message => message.payload[0].exit.expected), true);
});

test('an unconfirmed shared restart keeps its registration and can be retried', async () => {
  const harness = createHarness();
  const session = harness.register('shared-stream');

  acquireOwner(session, 1, 'background');
  acquireOwner(session, 2, 'standalone');

  const request = { toolId: 'fixture', streamId: 'shared-stream', leaseId: 'standalone', restartShared: true };
  harness.stop = async () => false;

  assert.equal((await harness.api.restartChildToolSession(request, 2)).reason, 'process-still-running');
  assert.equal(harness.api.childToolSessions.get('fixture'), session);
  assert.equal(session.owners.size, 2);
  assert.equal(harness.messages.length, 0);

  harness.stop = async () => true;

  assert.equal((await harness.api.restartChildToolSession(request, 2)).success, true);
  assert.equal(harness.api.childToolSessions.has('fixture'), false);
});

test('main broadcasts an exact-stream exit to every window even after its spawning renderer has gone', () => {
  const harness = createHarness();
  const session = harness.register('stream-1');

  harness.exit({ streamId: 'other-stream', code: 1, signal: null, expected: false });
  assert.equal(harness.messages.length, 0);
  harness.exit({ streamId: 'stream-1', code: 1, signal: null, expected: false });
  assert.equal(harness.messages.length, 2);

  for (const message of harness.messages) {
    assert.equal(message.channel, 'child-tool-session-state-changed');
    assert.equal(message.payload[0].running, false);
    assert.equal(message.payload[0].exit.expected, false);
  }

  assert.equal(harness.api.isChildToolSessionAlive(session), false);
  harness.register('stream-2');
  harness.exit({ streamId: 'stream-1', code: 1, signal: null, expected: false });
  assert.equal(harness.messages.length, 2);
  assert.equal(harness.api.listChildToolSessions()[0].running, true);
});

test('graceful shutdown is marked expected before the process exits', async () => {
  const harness = createHarness();
  const session = harness.register('stream-1');

  harness.stop = async current => {
    assert.equal(current.stopping, true);
    harness.exit({ streamId: 'stream-1', code: 0, signal: null, expected: false });

    return true;
  };

  assert.equal(await harness.api.stopChildToolSessionProcess(session), true);
  assert.equal(session.stopping, false);
  assert.equal(harness.messages[0].payload[0].exit.expected, true);
});

test('failed graceful shutdown clears stop intent so a subsequent crash can recover', async () => {
  const harness = createHarness();
  const session = harness.register('stream-1');
  harness.stop = async () => { throw new Error('shutdown failed'); };

  await assert.rejects(harness.api.stopChildToolSessionProcess(session), /shutdown failed/);
  harness.exit({ streamId: 'stream-1', code: 1, signal: null, expected: false });
  assert.equal(harness.messages[0].payload[0].exit.expected, false);
});

test('confirmed termination broadcasts before registry removal when Node close arrives late', async () => {
  const harness = createHarness();
  const session = harness.register('stream-1');

  assert.equal(await harness.api.stopChildToolSessionProcess(session), true);
  assert.equal(harness.messages.length, 2);
  assert.equal(harness.messages[0].payload[0].exit.expected, true);
  assert.equal(harness.api.listChildToolSessions()[0].running, false);
  harness.api.childToolSessions.delete('fixture');
  harness.exit({ streamId: 'stream-1', code: 1, signal: null, expected: true });
  assert.equal(harness.messages.length, 2);
});

test('isolate only the live Chat frame for a registered owner, including after a runtime port change', () => {
  const { api } = createHarness();
  let calls = 0, receive;
  const browserSession = { webRequest: { onHeadersReceived(filter, handler) {
    calls++;
    assert.deepEqual([...filter.types], ['subFrame']);
    assert.deepEqual([...filter.urls], ['http://127.0.0.1/*', 'http://localhost/*']);
    receive = handler;
  } } };
  api.installChatFrameIsolation(browserSession);
  api.installChatFrameIsolation(browserSession);
  assert.equal(calls, 1);
  const responseHeaders = { 'Content-Type': ['text/html'], 'origin-agent-cluster': ['?0'] };
  function headers(port, webContentsId = 1) {
    let response;
    receive({ url: `http://127.0.0.1:${port}/index.html`, webContentsId, responseHeaders }, result => {
      response = result;
    });
    return response.responseHeaders;
  }
  assert.equal(headers(4100), undefined);
  const chat = { hostInfo: { url: 'http://127.0.0.1:4100/?session=test' }, owners: new Map() };
  acquireOwner(chat, 1, 'panel');
  api.childToolSessions.set('aily-chat', chat);
  assert.equal(headers(4101), undefined);
  assert.equal(headers(4100, 2), undefined);
  const isolated = headers(4100);
  assert.deepEqual([...isolated['Origin-Agent-Cluster']], ['?1']);
  assert.equal(isolated['origin-agent-cluster'], undefined);
  assert.deepEqual(isolated['Content-Type'], ['text/html']);
  assert.deepEqual(responseHeaders['origin-agent-cluster'], ['?0']);
  chat.hostInfo.url = 'http://127.0.0.1:4101/';
  assert.equal(headers(4100), undefined);
  assert.ok(headers(4101));
  chat.exit = { code: 0 };
  assert.equal(headers(4101), undefined);
});

function createHarness() {
  const file = path.join(__dirname, '../../electron/window.js');
  const localRequire = createRequire(file);
  const harness = { messages: [], active: [], stop: async () => true };

  const electron = {
    app: { once() {} },
    BrowserWindow: {
      getAllWindows: () => [1, 2].map(id => ({
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: (channel, payload) => harness.messages.push({ id, channel, payload }),
        },
      })),
    },
  };

  const module = { exports: {} };

  vm.runInNewContext(fs.readFileSync(file, 'utf8') + `
    module.exports.testApi = { childToolSessions, listChildToolSessions, isChildToolSessionAlive, stopChildToolSessionProcess, restartChildToolSession, installChatFrameIsolation, beginWindowShutdown };
  `, {
    module,
    require: id => {
      if (id === 'electron') return electron;

      if (id === './cmd') return {
        getActiveCmdProcesses: () => harness.active,
        onCmdProcessMessage() {},
        onCmdProcessExit: listener => { harness.exit = listener; },
      };

      if (id === './child-tool-session-process') return {
        prepareIdleChatRestart: (url, isCurrent) => prepareIdleChatRestart(url, isCurrent, { fetchImpl: harness.fetch }),
        stopChildToolSessionProcess: (...args) => harness.stop(...args),
      };

      return localRequire(id);
    },
    process, console, URL, clearTimeout, setTimeout, __dirname: path.dirname(file),
  }, { filename: file });

  harness.api = module.exports.testApi;
  harness.register = (streamId, toolId = 'fixture') => {
    const session = { streamId, hostInfo: { pid: process.pid }, owners: new Map(), releaseTimer: null };
    harness.api.childToolSessions.set(toolId, session);
    harness.active = [{ streamId, pid: process.pid }];

    return session;
  };

  return harness;
}
