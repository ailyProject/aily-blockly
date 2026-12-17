'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { sourceAccess, maxBytes } = require('./coder-source-access');
const { projectFileGuard, acquireProjectFileLock, projectFileFault: fault,
  projectFileHash } = require('./project-file-access');

const invalid = () => fault('CODER_SOURCE_REQUEST_INVALID', 'Invalid Coder workspace request.');
const stale = () => fault('CODER_SOURCE_VERSION_CONFLICT', 'The source changed. Read the current version before editing.');
const unknown = () => fault('CODER_SOURCE_RESULT_UNKNOWN', 'The original write could not be confirmed. Inspect the source before editing again.');
const mismatch = () => fault('CODER_OPERATION_MISMATCH', 'The operation belongs to different input or a different project.');
const sameAttachment = (a, b) => a?.version === 1 && b?.version === 1 && a.root === b.root
  && ['dev', 'ino', 'birthtimeNs'].every(key => a.identity?.[key] === b.identity?.[key]);
const isText = text => typeof text === 'string' && Buffer.byteLength(text) <= maxBytes && Buffer.from(text).toString() === text;
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');

function writeExclusive(file, bytes, mode) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    if (mode !== undefined) fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
    return fs.fstatSync(fd, { bigint: true });
  } finally { fs.closeSync(fd); }
}

// Two immutable receipts under the shared project lock. An interrupted intent
// never authorizes a replay, and never blocks an unrelated operation.
function journal(access, operationId, create) {
  let directory = access.root;
  const check = () => {
    access.checkRoot();
    directory = access.root;
    for (const name of ['.aily', 'file-publications', 'coder']) {
      directory = path.join(directory, name);
      if (create) {
        try { fs.mkdirSync(directory); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      access.checkDirectory(directory);
    }
  };
  const record = part => path.join(directory, operationId + '.' + part + '.json');
  return {
    read(part) {
      let data;
      try {
        check();
        data = access.readRegular(record(part));
      } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      if (!data) return null;
      try {
        const value = JSON.parse(data);
        if (value?.operationId === operationId && sameAttachment(value.attachment, access.attachment)) return value;
      } catch { /* A torn receipt is not proof of success or of a safe retry. */ }
      throw unknown();
    },
    write(part, value) {
      check();
      writeExclusive(record(part), JSON.stringify({ operationId, attachment: access.attachment, ...value }));
    }
  };
}

function changeDigest(resource, { file, baseRef, change }) {
  if (typeof baseRef !== 'string' || !/^(?:missing|[a-f0-9]{64})\.[\w$-]{1,120}$/.test(baseRef)
    || !change || typeof change !== 'object' || Array.isArray(change)) throw invalid();
  if (resource === 'coder.file') {
    if (Object.keys(change).length !== 1 || !isText(change.text)) throw invalid();
    return digest([resource, file, baseRef, change.text]);
  }
  if (Object.keys(change).length !== 2 || !change.oldText || !isText(change.oldText) || !isText(change.newText)) throw invalid();
  return digest([resource, file, baseRef, change.oldText, change.newText]);
}

function editor(send, request) {
  const deadlineAt = Date.now() + 7500;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(unknown()), 8000);
    const settle = result => {
      clearTimeout(timer);
      if (!result?.ok) {
        if (result?.editOutcome === 'unknown' || result?.ok !== false) return reject(unknown());
        return reject(Object.assign(fault(result.code || 'CODER_SOURCE_EDITOR_UNAVAILABLE', result.message || 'Editor unavailable.'), { refused: true }));
      }
      if (typeof result.dirty !== 'boolean' || typeof result.version !== 'string' || !/^[\w$-]{1,120}$/.test(result.version)
        || (request.edit && typeof result.changed !== 'boolean')) return reject(unknown());
      resolve(result);
    };
    try {
      if (send({ ...request, deadlineAt }, settle) !== undefined) throw invalid();
    } catch (error) { clearTimeout(timer); reject(error); }
  });
}

// Same-directory atomic replacement. The editor probe and disk CAS have
// independent revisions. No await from the final file recheck to publication.
function publish(source, before, text, guard, dispatch) {
  const bytes = Buffer.from(text);
  if (before.bytes?.equals(bytes)) return before;
  source.checkPath(true);
  const temporary = path.join(path.dirname(source.source), '.coder-' + randomUUID() + '.tmp');
  const owned = writeExclusive(temporary, bytes, before.mode);
  let remove = true;
  const verify = () => {
    source.checkPath();
    const stat = fs.lstatSync(temporary, { bigint: true });
    if (!stat.isFile() || stat.dev !== owned.dev || stat.ino !== owned.ino) throw stale();
  };
  try {
    verify();
    if (!source.access.readRegular(temporary)?.equals(bytes)) throw stale();
    guard();
    if (source.snapshot(true).version !== before.version) throw stale();
    dispatch();
    if (before.bytes === null) fs.linkSync(temporary, source.source);
    else { fs.renameSync(temporary, source.source); remove = false; }
  } finally {
    if (remove) { verify(); fs.unlinkSync(temporary); }
  }
  const after = source.snapshot();
  if (!after.bytes.equals(bytes)) throw unknown();
  return after;
}

async function coderWorkspace(project, request, assertCurrent, send) {
  const { version, resource, action, operationId, params } = request || {};
  const { file, attachment, baseRef, change } = params || {};
  const disk = resource === 'coder.file', scope = disk ? 'file' : 'buffer';
  let lock, inputDigest, attempted = false, intent;
  const result = (data, outcome, current) => ({
    ...data, file, inputDigest, workspaceResult: { scope, outcome, current,
      writer: outcome === 'unknown' ? 'unknown' : 'closed', revision: data.version }
  });
  const failure = error => {
    const uncertain = attempted || error.code === 'CODER_SOURCE_RESULT_UNKNOWN';
    return result({ ok: false, code: uncertain ? 'CODER_SOURCE_RESULT_UNKNOWN' : error.code || 'CODER_SOURCE_UNAVAILABLE',
      message: error.message, commandDispatched: uncertain, ...(uncertain ? { editOutcome: 'unknown' } : {}) },
      uncertain ? 'unknown' : 'notStarted', 'unknown');
  };
  try {
    if (version !== 1 || (!disk && resource !== 'coder.buffer') || !['read', 'status', 'commit'].includes(action)
      || (action !== 'read' && (typeof operationId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operationId))))
      throw invalid();
    const current = projectFileGuard(assertCurrent);
    current();
    const source = sourceAccess(project, file), { access } = source;
    if (!sameAttachment(attachment, access.attachment)) throw mismatch();
    const guard = () => {
      current();
      access.checkRoot();
      lock?.assertOwned();
    };
    if (action === 'read') {
      const before = source.snapshot(disk);
      const probe = await editor(send, disk ? { file, probe: true } : { file });
      guard();
      if (source.snapshot(disk).version !== before.version) throw stale();
      const text = disk ? before.bytes?.toString() : probe.text;
      if ((text !== undefined && !isText(text)) || (!disk && text === undefined)
        || (disk && before.bytes && !Buffer.from(text).equals(before.bytes))) throw invalid();
      const revision = before.version + '.' + probe.version;
      return result({ ok: true, text, version: revision, baseRef: revision, dirty: probe.dirty,
        hash: projectFileHash(before.bytes), mode: before.mode }, 'committed', 'matches');
    }

    if (action === 'commit') {
      inputDigest = changeDigest(resource, params);
      lock = await acquireProjectFileLock(access, current, 2500);
    } else inputDigest = params.inputDigest;
    guard();
    const records = journal(access, operationId, action === 'commit');
    const first = records.read('intent'), last = records.read('result');
    if (first || last || action === 'status') {
      if (!first) throw unknown();
      if (first.file !== file || first.resource !== resource || (inputDigest && inputDigest !== first.inputDigest)) throw mismatch();
      inputDigest = first.inputDigest;
      if (last?.inputDigest !== inputDigest || !last?.data) throw unknown();
      if (last.data.ok === false) return result({ ...last.data, commandDispatched: false }, 'notStarted', 'unknown');
      if (last.data.ok !== true || typeof last.data.version !== 'string') throw unknown();
      let observed = 'unknown';
      try {
        const revision = disk ? source.snapshot(true).version
          : source.snapshot().version + '.' + (await editor(send, { file, probe: true })).version;
        guard();
        observed = revision === last.data.version ? 'matches' : 'changed';
      } catch { /* A previous commit and its current visibility are separate facts. */ }
      return result(last.data, 'committed', observed);
    }
    records.write('intent', { resource, file, inputDigest });
    intent = records;
    const before = source.snapshot(disk);
    const [expectedDisk, expectedVersion] = baseRef.split('.');
    if (before.version !== expectedDisk) throw stale();
    let data;
    if (disk) {
      const probe = await editor(send, { file, probe: true });
      guard();
      if (probe.dirty) throw fault('CODER_SOURCE_DIRTY', 'Save or discard the unsaved editor changes before publishing this file.');
      if (probe.version !== expectedVersion || source.snapshot(true).version !== before.version) throw stale();
      const after = publish(source, before, change.text, guard, () => { attempted = true; });
      data = { ok: true, version: after.version, hash: projectFileHash(after.bytes), mode: after.mode,
        changed: before !== after, dirty: false };
    } else {
      guard();
      attempted = true;
      const edit = await editor(send, { file, edit: { expectedVersion, ...change } });
      data = { ok: true, version: before.version + '.' + edit.version, dirty: edit.dirty, changed: edit.changed };
    }
    guard();
    records.write('result', { inputDigest, data });
    return result(data, 'committed', 'matches');
  } catch (error) {
    if (error.refused) attempted = false;
    const reply = failure(error);
    if (intent && reply.workspaceResult.outcome === 'notStarted') {
      try { intent.write('result', { inputDigest, data: { ok: false, code: reply.code, message: reply.message } }); }
      catch { /* Keep the intent. A missing receipt cannot be replayed. */ }
    }
    return reply;
  } finally { lock?.release(); }
}

module.exports = { coderWorkspace };
