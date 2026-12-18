const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { coderWorkspace } = require('../../electron/coder-workspace');
const { dispatchWorkspace } = require('../../electron/workspace-operation');
const { rootAttachment } = require('../../electron/project-file-lock-owner');

function fixture(t) {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aily-coder-workspace-')));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const file = 'sketch/src/main.cpp', target = path.join(project, file), attachment = rootAttachment(project);
  const state = { file, version: 'epoch-$model-1', dirty: false, text: 'x', edits: 0, current: true };
  const send = (request, settle) => {
    if (request.edit) {
      assert.equal(request.edit.expectedVersion, state.version);
      state.edits++;
      state.text = request.edit.newText;
      state.version = 'epoch-$model-2';
      state.dirty = true;
      if (state.lost) return settle({ ok: false, editOutcome: 'unknown' });
    }
    settle({ ok: true, version: state.version, dirty: state.dirty,
      ...(request.edit ? { changed: true } : request.probe ? {} : { text: state.text }) });
  };
  const call = (action, params = {}, operationId, resource = 'coder.file') =>
    dispatchWorkspace(project, { version: 1, action, resource, operationId, params: { file, attachment, ...params } },
      (operation, params, context) => {
        assert.equal(operation, 'coder_source');
        return coderWorkspace(project, { ...context, params }, () => {
          if (!state.current) throw Object.assign(new Error('Editor changed'), { code: 'STALE' });
        }, state.send || send);
      });
  return { project, target, state, call };
}

test('new and existing files are published exactly once and duplicate status observes later changes', async t => {
  const { project, target, state, call } = fixture(t);
  const original = await call('read');
  assert.equal(original.hash, null);
  const id = randomUUID(), input = { baseRef: original.baseRef, change: { text: '新内容\r\n' } };
  const committed = await call('commit', input, id);
  assert.equal(committed.workspace.outcome, 'committed', JSON.stringify(committed));
  assert.equal(committed.workspace.scope, 'file');
  assert.equal(fs.readFileSync(target, 'utf8'), input.change.text);
  assert.equal((await call('status', {}, id)).workspace.current, 'matches');
  assert.equal((await call('commit', { ...input, change: { text: 'replace' } }, id)).code, 'CODER_OPERATION_MISMATCH');
  assert.equal((await call('commit', input, randomUUID())).code, 'CODER_SOURCE_VERSION_CONFLICT');
  if (process.platform !== 'win32') fs.chmodSync(target, 0o750);
  const latest = await call('read');
  const replacement = await call('commit', { baseRef: latest.baseRef, change: { text: 'latest' } }, randomUUID());
  assert.equal(replacement.ok, true);
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o750);
  assert.equal((await call('commit', input, id)).workspace.current, 'changed');
  assert.equal((await call('status', { inputDigest: committed.inputDigest }, id)).workspace.current, 'changed');
  assert.equal(fs.readFileSync(target, 'utf8'), 'latest');
  assert.equal(state.edits, 0);
  assert.equal(fs.existsSync(path.join(project, '.aily/project-files.write.lock')), false);
});

test('replacing an existing source with identical bytes invalidates its revision and never dispatches the stale edit', async t => {
  const { project, target, call } = fixture(t);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'int count = 1;');
  const first = await call('read');
  assert.equal(first.ok, true, JSON.stringify(first));
  fs.writeFileSync(target + '.replacement', first.text);
  fs.renameSync(target + '.replacement', target);
  const change = { text: 'int count = 2;' }, id = randomUUID();
  const rejected = await call('commit', { baseRef: first.baseRef, change }, id);
  assert.equal(rejected.code, 'CODER_SOURCE_VERSION_CONFLICT');
  assert.equal(rejected.commandDispatched, false);
  assert.equal((await call('status', {}, id)).workspace.outcome, 'notStarted');
  assert.equal(fs.readFileSync(target, 'utf8'), first.text);
  const next = await call('read');
  assert.notEqual(next.baseRef, first.baseRef);
  const requests = [randomUUID(), randomUUID()];
  const replies = await Promise.all(requests.map(operationId => call('commit', { baseRef: next.baseRef, change }, operationId)));
  assert.deepEqual(replies.map(reply => reply.workspace.outcome), ['committed', 'notStarted']);
  assert.equal(replies[1].code, 'CODER_SOURCE_VERSION_CONFLICT');
  assert.equal((await call('status', {}, requests[0])).workspace.current, 'matches');
  assert.equal(fs.readFileSync(target, 'utf8'), change.text);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['main.cpp']);
  assert.equal(fs.existsSync(path.join(project, '.aily/project-files.write.lock')), false);
});

test('dirty models, disk races, renderer changes and links cannot authorize file publication', async t => {
  const { project, target, state, call } = fixture(t);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'initial');
  const { baseRef } = await call('read');
  const write = () => call('commit', { baseRef, change: { text: 'new' } }, randomUUID());
  state.dirty = true;
  assert.equal((await write()).code, 'CODER_SOURCE_DIRTY');
  state.dirty = false;
  state.version = 'reloaded';
  assert.equal((await write()).code, 'CODER_SOURCE_VERSION_CONFLICT');
  assert.equal(fs.readFileSync(target, 'utf8'), 'initial');
  state.send = (_, settle) => {
    fs.writeFileSync(target, 'user');
    settle({ ok: true, version: 'epoch-$model-1', dirty: false });
  };
  assert.equal((await write()).code, 'CODER_SOURCE_VERSION_CONFLICT');
  assert.equal(fs.readFileSync(target, 'utf8'), 'user');
  state.send = (_, settle) => {
    state.current = false;
    settle({ ok: true, version: 'epoch-$model-1', dirty: false });
  };
  assert.equal((await call('read')).code, 'STALE');
  state.current = true;
  assert.equal((await call('read', { attachment: { version: 1 } })).code, 'CODER_OPERATION_MISMATCH');
  if (process.platform !== 'win32') {
    fs.symlinkSync('sketch/src', path.join(project, 'linked'));
    assert.equal((await call('read', { file: 'linked/new.cpp' })).ok, false);
  }
});

test('buffer-only edits keep dirty content off disk, replay observes the receipt without repeating the editor edit', async t => {
  const { target, state, call } = fixture(t);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'saved');
  state.dirty = true;
  const read = await call('read', {}, undefined, 'coder.buffer');
  assert.equal(read.text, 'x');
  const id = randomUUID(), input = { baseRef: read.version, change: { oldText: 'x', newText: 'draft' } };
  const edit = await call('commit', input, id, 'coder.buffer');
  assert.equal(edit.workspace.scope, 'buffer');
  assert.equal(edit.dirty, true);
  assert.equal((await call('commit', input, id, 'coder.buffer')).workspace.current, 'matches');
  state.version = 'reloaded';
  assert.equal((await call('status', {}, id, 'coder.buffer')).workspace.current, 'changed');
  assert.equal(state.edits, 1);
  assert.equal(fs.readFileSync(target, 'utf8'), 'saved');
});

test('lost completion never replays a buffer write and never poisons a later independent operation', async t => {
  const { target, state, call } = fixture(t);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'saved');
  state.lost = true;
  const { baseRef } = await call('read', {}, undefined, 'coder.buffer');
  const id = randomUUID(), change = { oldText: 'x', newText: 'draft' };
  const write = () => call('commit', { baseRef, change }, id, 'coder.buffer');
  assert.equal((await write()).workspace.outcome, 'unknown');
  assert.equal((await call('status', {}, id, 'coder.buffer')).workspace.outcome, 'unknown');
  assert.equal((await write()).workspace.outcome, 'unknown');
  assert.equal(state.edits, 1);
  state.lost = false;
  const latest = await call('read', {}, undefined, 'coder.buffer');
  assert.equal((await call('commit', { baseRef: latest.baseRef, change: { oldText: 'draft', newText: 'other' } },
    randomUUID(), 'coder.buffer')).ok, true);
  assert.equal(state.edits, 2);
});

test('an unrelated ABS recovery record is never interpreted as a Coder source lock', async t => {
  const { project, target, call } = fixture(t);
  const record = path.join(project, '.aily/abs-sync/prepared.json');
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, '{}');
  const { baseRef } = await call('read');
  const result = await call('commit', { baseRef, change: { text: 'int value;' } }, randomUUID());
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'int value;');
  assert.equal(fs.readFileSync(record, 'utf8'), '{}');
});
