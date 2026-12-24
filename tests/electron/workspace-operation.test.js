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

test('Electron reads a large transfer created by a separate Node runtime exactly once', async t => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const directory = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'aily-workspace-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bytes = 768 * 1024 + 1;
  const request = { ...commit, params: { ...commit.params, abs: '' } };
  request.params.abs = 'a'.repeat(bytes - Buffer.byteLength(JSON.stringify(request)));
  const body = JSON.stringify(request);
  await fs.writeFile(path.join(directory, 'request.json'), body, { mode: 0o600 });
  const transfer = { name: path.basename(directory), bytes, requestHash: createHash('sha256').update(body).digest('hex') };
  const script = `
    const { dispatchWorkspace } = require('./workspace-operation');
    const assert = require('node:assert/strict');
    const transfer = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    let calls = 0;
    dispatchWorkspace(process.cwd(), { version: 1, transfer }, (operation, params) => {
      assert.equal(operation, 'abs_apply');
      assert.equal(params.abs.length, ${request.params.abs.length});
      calls++;
      return { ok: false };
    }).then(result => {
      assert.equal(calls, 1);
      assert.equal(result.workspace.requestHash, transfer.requestHash);
    }).catch(error => { console.error(error); process.exitCode = 1; });
  `;
  require('node:child_process').execFileSync(require('electron'), ['-e', script], {
    cwd: path.dirname(require.resolve('../../electron/workspace-operation')), windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, input: JSON.stringify(transfer), timeout: 15000,
  });
});

test('Windows transfer accepts an omitted path volume only for a stable file and descriptor', async () => {
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../../electron/workspace-operation'), 'utf8');
  const data = Buffer.from(JSON.stringify(commit));
  const transfer = { name: 'aily-workspace-ABC123', bytes: data.length, requestHash: createHash('sha256').update(data).digest('hex') };
  const identity = { dev: 37n, ino: 2n ** 58n + 1n, size: BigInt(data.length), nlink: 1n,
    birthtimeNs: 1n, mtimeNs: 5n, ctimeNs: 6n, isFile: () => true };
  async function probe(pathChange = {}, descriptorChange = {}, platform = 'win32') {
    let names = 0, handles = 0, closed = false, calls = 0;
    const access = {
      lstat: async (file, options) => {
        if (!file.endsWith('request.json')) return { isDirectory: () => true };
        assert.equal(options.bigint, true);
        return { ...identity, dev: 0n, ...(names++ ? pathChange : {}) };
      },
      open: async () => ({
        stat: async options => {
          assert.equal(options.bigint, true);
          return { ...identity, ...(handles++ ? descriptorChange : {}) };
        },
        readFile: async () => data,
        close: async () => { closed = true; },
      }),
    };
    const context = { module: {}, process: { platform }, Buffer,
      require: name => name === 'node:fs/promises' ? access : require(name) };
    require('node:vm').runInNewContext(source, context);
    const result = await context.module.exports.dispatchWorkspace(__dirname, { version: 1, transfer },
      () => { calls++; return { ok: false }; });
    assert.equal(closed, true);
    if (!calls) assert.equal(result.code, 'WORKSPACE_REQUEST_INVALID');
    return calls;
  }
  assert.equal(await probe(), 1);
  assert.equal(await probe({}, {}, 'linux'), 0);
  for (const changed of [{ ino: identity.ino + 1n }, { dev: 38n }, { ctimeNs: 7n },
    { birthtimeNs: 2n }, { mtimeNs: 9n }, { nlink: 2n }, { size: 0n }, { isFile: () => false }]) {
    assert.equal(await probe(changed), 0);
    assert.equal(await probe({}, changed), 0);
  }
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

test('only Coder commits to the same project queue, and a cancelled waiter never reaches the renderer', async () => {
  const order = [];
  const controller = new AbortController();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const invoke = (id, { project = __dirname, resource = 'coder.file', action = 'commit', signal } = {}) =>
    dispatchWorkspace(project, { version: 1, action, resource, operationId: randomUUID(), params: { file: id } },
      async () => {
        order.push(id);
        if (id === 'first') await held;
        return { ok: true };
      }, signal);
  const first = invoke('first');
  const cancelled = invoke('cancelled', { signal: controller.signal });
  const second = invoke('second', { resource: 'coder.buffer' });
  const third = invoke('third');
  controller.abort();
  await Promise.all([invoke('read', { action: 'read' }), invoke('status', { action: 'status' }),
    invoke('other', { project: __dirname + '/other' })]);
  const beforeRelease = order.slice().sort();
  release();
  await Promise.all([first, second, third]);
  assert.deepEqual(beforeRelease, ['first', 'other', 'read', 'status']);
  assert.deepEqual(order.slice(-2), ['second', 'third']);
  const refused = await cancelled;
  assert.equal(refused.commandDispatched, false);
  assert.equal(refused.workspace.outcome, 'notStarted');
  assert.equal(refused.workspace.writer, 'closed');
});

test('Coder admission refusals are distinct from lost writes, failed status and later editor errors', async () => {
  const request = { ...base, action: 'commit', resource: 'coder.file', params: { file: 'sketch/src/main.cpp' } };
  const busy = { ok: false, code: 'PROJECT_OPERATION_BUSY' };
  const unsent = { ...busy, commandDispatched: false };
  const rejected = await dispatchWorkspace(__dirname, request, () => unsent);
  assert.equal(rejected.code, busy.code);
  assert.equal(rejected.workspace.operationId, requestId);
  assert.equal(rejected.workspace.outcome, 'notStarted');
  assert.equal(rejected.workspace.writer, 'closed');
  assert.equal(rejected.workspace.current, 'unknown');
  for (const result of [
    await dispatchWorkspace(__dirname, { ...request, action: 'status' }, () => unsent),
    await dispatchWorkspace(__dirname, request, () => busy),
    await dispatchWorkspace(__dirname, request, () => ({ ...busy, commandDispatched: true, editOutcome: 'unknown' })),
    await dispatchWorkspace(__dirname, request, () => ({ ...unsent, workspaceResult: { outcome: 'unknown', writer: 'unknown' } })),
  ]) {
    assert.equal(result.workspace.outcome, 'unknown');
    assert.equal(result.workspace.writer, 'unknown');
  }
  const thrown = dispatchWorkspace(__dirname, request, () => { throw new Error('IPC interrupted'); });
  const next = dispatchWorkspace(__dirname, { ...request, operationId: randomUUID() }, () => ({ ok: true }));
  await assert.rejects(thrown, /IPC interrupted/);
  assert.equal((await next).ok, true);
});

function stagedRequest(id = randomUUID()) {
  return { ...commit, action: 'check', operationId: id, checkMode: 'staged-v1', checkChunk: true,
    params: { ...commit.params, requestId: id, workingCandidate: { revisionHash: randomUUID() } } };
}
function checkControl(request, command = 'observe') {
  return { ...base, operationId: request.operationId, action: 'check', checkMode: 'staged-v1', params: {},
    checkControl: { command, requestHash: createHash('sha256').update(JSON.stringify(request)).digest('hex') } };
}

test('staged validation observes only the original generation, input and project without repeating a check', async () => {
  const request = stagedRequest(), control = checkControl(request);
  const wait = Promise.withResolvers();
  let calls = 0, report;
  const send = (body, project = __dirname, generation = 4) => dispatchWorkspace(project, body, (op, input, workspace, job) => {
    calls++;
    assert.equal(op, 'abs_validate');
    assert.equal(input.abs, 'example');
    assert.equal(workspace.checkChunk, true);
    report = job.progress;
    return wait.promise;
  }, undefined, generation);
  const start = await send(request);
  assert.equal(start.code, 'ABS_CHECK_RUNNING');
  report('native');
  const observed = await send(control);
  assert.equal(observed.checkProgress.stage, 'native');
  assert.equal(observed.workspace.requestHash, start.workspace.requestHash);
  assert.equal((await send(request)).code, 'ABS_CHECK_RUNNING');
  assert.equal((await send({ ...request, checkChunk: false })).code, 'WORKSPACE_REQUEST_INVALID');
  assert.equal((await send(control, __dirname, 5)).code, 'WORKSPACE_REQUEST_INVALID');
  assert.equal((await send(control, __filename)).code, 'WORKSPACE_REQUEST_INVALID');
  assert.equal((await send({ ...control, action: 'commit' })).code, 'WORKSPACE_REQUEST_INVALID');
  const second = stagedRequest();
  second.params.workingCandidate = request.params.workingCandidate;
  assert.equal((await send(second)).code, 'ABS_CHECK_BUSY');
  wait.resolve({ ok: true, receipt: { requestId: request.operationId } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await send(control)).receipt.requestId, request.operationId);
  assert.deepEqual(await send(control), await send(control));
  assert.equal(calls, 1);
});

test('cancelled validation cannot publish a late success and unknown controls never start a job', async () => {
  const request = stagedRequest(), wait = Promise.withResolvers();
  let signal;
  const send = body => dispatchWorkspace(__dirname, body, (_op, _input, _workspace, job) => {
    assert.equal(signal, undefined);
    signal = job.signal;
    return wait.promise;
  }, undefined, 1);
  assert.equal((await send(checkControl(request))).code, 'ABS_CHECK_EXPIRED');
  await send(request);
  const cancel = checkControl(request, 'cancel');
  assert.equal((await send({ ...cancel, checkControl: { ...cancel.checkControl, requestHash: 'a'.repeat(64) } })).code, 'WORKSPACE_REQUEST_INVALID');
  assert.equal(signal.aborted, false);
  assert.equal((await send(cancel)).code, 'ABS_CHECK_CANCELLED');
  assert.equal(signal.aborted, true);
  wait.resolve({ ok: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await send(checkControl(request))).code, 'ABS_CHECK_CANCELLED');
});

test('an unresponsive renderer expires without allowing a late stage to restart the timer', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const request = stagedRequest();
  let job;
  const send = body => dispatchWorkspace(__dirname, body, (_op, _input, _workspace, context) => {
    job = context;
    return new Promise(() => {});
  }, undefined, 9);
  await send(request);
  t.mock.timers.tick(13000);
  job.progress('native');
  assert.equal(job.signal.aborted, true);
  assert.equal((await send(checkControl(request))).code, 'ABS_CHECK_STALLED');
  const repeat = stagedRequest();
  repeat.params.workingCandidate = request.params.workingCandidate;
  assert.equal((await send(repeat)).code, 'ABS_CHECK_STALLED');
  assert.equal(job.signal.aborted, true);
  assert.equal((await send(stagedRequest())).code, 'ABS_CHECK_RUNNING');
  t.mock.timers.tick(16000);
  assert.equal(job.signal.aborted, true);
});
