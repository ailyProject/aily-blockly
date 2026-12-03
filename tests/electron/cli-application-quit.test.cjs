'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { getBridgeDir, startCliBridge } = require('../../electron/cli-bridge');

test('CLI quit authenticates and confirms the exact application before handing off to native quit', { timeout: 10000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aily-cli-quit-'));
  t.mock.method(os, 'homedir', () => home);
  const quitting = Promise.withResolvers();
  const requestQuit = t.mock.fn(() => quitting.resolve());
  const handleCommand = t.mock.fn(() => ({ ok: false }));
  const bridge = startCliBridge({
    handleCommand,
    getStatus: () => ({ pid: process.pid }),
    quitApplication: requestQuit,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => {
    bridge.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const signal = AbortSignal.timeout(8000);
  while (!bridge.getPort()) await delay(10, undefined, { signal });
  const endpoint = `http://127.0.0.1:${bridge.getPort()}`;
  const { token, pid, instanceId, applicationQuitVersion } = JSON.parse(
    fs.readFileSync(path.join(getBridgeDir(), `${process.pid}.json`), 'utf8'),
  );
  assert.equal(applicationQuitVersion, 1);
  const post = fields => fetch(`${endpoint}/command`, {
    method: 'POST', signal, body: JSON.stringify({ token, action: 'application-quit', ...fields }),
  });
  const target = { targetPid: pid, instanceId, confirm: true };

  const ping = await (await fetch(`${endpoint}/ping`, { signal })).json();
  assert.equal(ping.applicationQuitVersion, 1);
  assert.equal((await (await post({ action: 'status' })).json()).applicationQuitVersion, 1);
  assert.equal((await post({ ...target, token: 'wrong' })).status, 401);
  for (const fields of [{ ...target, confirm: false }, { ...target, targetPid: pid + 1 }, { ...target, instanceId: 'other' }]) {
    const response = await post(fields);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'APPLICATION_QUIT_SCOPE_MISMATCH');
  }
  assert.equal(requestQuit.mock.callCount(), 0);

  const accepted = await post(target);
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { ok: true, action: 'application-quit', targetPid: pid, instanceId, state: 'accepted' });
  await quitting.promise;
  assert.equal(requestQuit.mock.callCount(), 1);
  assert.equal(handleCommand.mock.callCount(), 0);
});
