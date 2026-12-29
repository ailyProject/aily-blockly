'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { getBridgeDir, startCliBridge } = require('../../electron/cli-bridge');

test('incomplete build proof is authenticated, scoped, short-lived and consumed once', { timeout: 10000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aily-cli-transfer-'));
  t.mock.method(os, 'homedir', () => home);
  const requestId = randomUUID();
  const project = path.join(home, 'project');
  const action = 'blockly-live-operation';
  let receiptState = 'unknown';
  let starts = 0;
  const bridge = startCliBridge({
    handleCommand(_, payload) {
      if (payload.operation === 'project_build') starts++;
      return { ok: true, buildReceipt: { version: 1, requestId, state: receiptState, project } };
    },
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => {
    bridge.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const signal = AbortSignal.timeout(8000);
  while (!bridge.getPort()) await delay(10, undefined, { signal });
  const endpoint = 'http://127.0.0.1:' + bridge.getPort() + '/command';
  const { token } = JSON.parse(fs.readFileSync(path.join(getBridgeDir(), process.pid + '.json'), 'utf8'));
  const base = { token, action, path: project, params: { buildRequest: { version: 1, requestId } } };
  const start = JSON.stringify({ ...base, operation: 'project_build' });
  const headers = nonce => ({
    'Content-Length': Buffer.byteLength(start),
    'X-Aily-Build-Transfer': createHash('sha256').update(JSON.stringify([token, project, requestId, nonce])).digest('hex'),
  });
  const observe = async (nonce, patch = {}) => {
    const res = await fetch(endpoint, {
      method: 'POST', signal,
      headers: { 'X-Aily-Build-Observe': nonce },
      body: JSON.stringify({ ...base, operation: 'project_build_status', ...patch }),
    });
    assert.equal(res.status, patch.token ? 401 : 200);
    return (await res.json()).incompleteBuildTransfer;
  };
  const interrupt = async nonce => {
    const req = http.request(endpoint, { method: 'POST', agent: false, headers: headers(nonce), signal });
    req.on('error', () => {});
    await new Promise(resolve => req.write(start.slice(0, 12), resolve));
    req.destroy();
    await delay(30);
  };

  const nonce = randomUUID();
  await interrupt(nonce);
  assert.equal(starts, 0);
  assert.equal(await observe(nonce, { token: 'invalid' }), undefined);
  assert.equal(await observe(nonce, { path: home }), undefined);
  assert.equal(await observe(nonce, { params: { buildRequest: { requestId: randomUUID() } } }), undefined);
  assert.equal(await observe(randomUUID()), undefined);
  assert.equal(await observe(nonce), nonce);
  assert.equal(await observe(nonce), undefined);

  const conflict = randomUUID();
  await interrupt(conflict);
  receiptState = 'running';
  assert.equal(await observe(conflict), undefined);
  receiptState = 'unknown';
  assert.equal(await observe(conflict), undefined);

  const expired = randomUUID();
  await interrupt(expired);
  const later = Date.now() + 31000;
  const clock = t.mock.method(Date, 'now', () => later);
  assert.equal(await observe(expired), undefined);
  clock.mock.restore();
  const complete = randomUUID();
  await (await fetch(endpoint, { method: 'POST', headers: headers(complete), body: start, signal })).json();
  assert.equal(starts, 1);
  assert.equal(await observe(complete), undefined);
});
