const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { dispatchWorkspace } = require('../../electron/workspace-operation');
const { supportsChatStartup, supportsBlocklyAbs } = require('../../electron/blockly-chat-compatibility');

test('startup negotiation coexists with the installed Blockly handshake', () => {
  const legacy = { version: 1, blocklyAbs: { generation: 2, absSchema: 2, workingCandidateVersion: 1,
    legacyDraftTakeover: 1, publicMapSchemas: [1, 2] } };
  const modern = { version: 1, startup: { version: 1, workspaceNegotiation: 1, limitedMode: true } };
  assert.equal(supportsChatStartup(legacy), true);
  assert.equal(supportsBlocklyAbs({ ...legacy, ...modern }), true);
  assert.equal(supportsBlocklyAbs(modern), false);
  assert.equal(supportsChatStartup(modern), true);
  for (const key of Object.keys(modern.startup))
    assert.equal(supportsChatStartup({ ...modern, startup: { ...modern.startup, [key]: undefined } }), false);
});

const requestId = randomUUID();
const base = { version: 1, resource: 'blockly.program', operationId: requestId };
const params = { version: 2, requestId };
const commit = { ...base, action: 'commit', params: { ...params, abs: 'example', workingCandidate: {} }, changeEvidence: { version: 1 } };

test('invalid or ambiguous workspace actions do not reach any writer', async () => {
  for (const request of [
    null, {}, { ...commit, version: 2 }, { ...commit, resource: 'project_save' },
    { ...commit, action: 'project_save' }, { ...commit, operationId: randomUUID() },
    { ...commit, changeEvidence: undefined },
    { ...base, action: 'read', params: { ...params, action: 'history_publish' } },
    { ...base, action: 'status', params: { ...params, action: 'recover_project' } },
  ]) {
    const result = await dispatchWorkspace(__dirname, request, () => assert.fail('unexpected invocation'));
    assert.equal(result.commandDispatched, false);
  }
});

test('one native call with bound evidence and independent current status', async () => {
  let calls = 0;
  const result = await dispatchWorkspace(__dirname, commit, (name, original, context) => {
    assert.equal(name, 'abs_apply');
    assert.deepEqual(original, commit.params);
    assert.equal(context.changeEvidence, commit.changeEvidence);
    calls++;
    return { ok: true, publication: { status: 'COMMITTED', generation: 'g1' },
      receipt: { requestId, output: { binding: { generation: 'g1' } } }, workspaceResult: { current: 'changed' } };
  });
  assert.equal(calls, 1);
  assert.equal(result.workspace.requestHash, createHash('sha256').update(JSON.stringify(commit)).digest('hex'));
  assert.equal(result.workspace.outcome, 'committed');
  assert.equal(result.workspace.current, 'changed');
  assert.equal(result.workspace.writer, 'closed');
  assert.equal(result.workspace.revision, 'g1');
});

test('a matching generation cannot confirm an unrelated application', async () => {
  const result = await dispatchWorkspace(__dirname, commit, () => ({
    ok: true, publication: { status: 'COMMITTED', generation: 'g1' },
    receipt: { requestId: randomUUID(), output: { binding: { generation: 'g1' } } },
  }));
  assert.equal(result.workspace.outcome, 'unknown');
  assert.equal(result.workspace.writer, 'unknown');
  assert.equal(result.workspace.revision, undefined);
});

test('observing an original operation cannot withdraw or retry it', async () => {
  const result = await dispatchWorkspace(__dirname, { ...base, action: 'status', params: { ...params, action: 'observe_apply' } },
    (name, input) => {
      assert.equal(name, 'abs_recovery');
      assert.equal(input.action, 'observe_apply');
      return { ok: false, publication: { status: 'UNKNOWN' } };
    });
  assert.equal(result.workspace.writer, 'unknown');
  assert.equal(result.workspace.outcome, 'unknown');
});

test('oversized requests use a verified private file and cannot select an arbitrary path', async t => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const tmp = require('node:os').tmpdir();
  const directory = await fs.mkdtemp(path.join(tmp, 'aily-workspace-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'request.json');
  const expected = { ...commit, params: { ...commit.params, abs: '积木'.repeat(200000) } };
  const body = JSON.stringify(expected);
  await fs.writeFile(file, body, { mode: 0o600 });
  const transfer = { name: path.basename(directory), bytes: Buffer.byteLength(body),
    requestHash: createHash('sha256').update(body).digest('hex') };
  const reply = await dispatchWorkspace(__dirname, { version: 1, transfer }, (op, input) => {
    assert.equal(op, 'abs_apply');
    assert.deepEqual(input, expected.params);
    return { ok: false };
  });
  assert.equal(reply.workspace.requestHash, transfer.requestHash);
  async function refused(change) {
    const result = await dispatchWorkspace(__dirname, { version: 1, transfer: { ...transfer, ...change } }, () => assert.fail('unsafe transfer'));
    assert.equal(result.commandDispatched, false);
  }
  await refused({ name: '../' + transfer.name });
  await refused({ bytes: transfer.bytes - 1 });
  await refused({ requestHash: '0'.repeat(64) });
  await fs.rename(file, file + '.source');
  await fs.symlink(file + '.source', file);
  await refused({});
});

test('Coder requests bind original input and scope without selecting the Blockly adapter', async () => {
  const request = { ...base, action: 'commit', resource: 'coder.buffer', params: { file: 'src/main.cpp' } };
  const result = await dispatchWorkspace(__dirname, request, (op, input, context) => {
    assert.equal(op, 'coder_source');
    assert.deepEqual({ ...context, params: input }, request);
    return { ok: true, workspaceResult: { outcome: 'committed', writer: 'closed', current: 'matches', revision: 'editor-2' } };
  });
  assert.equal(result.workspace.scope, 'buffer');
  assert.equal(result.workspace.revision, 'editor-2');
});
