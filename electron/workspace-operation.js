'use strict';

const { createHash } = require('node:crypto');
const { isAbsolute, join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { lstat, open } = require('node:fs/promises');
const { constants } = require('node:fs');

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = { ok: false, commandDispatched: false, code: 'WORKSPACE_REQUEST_INVALID',
  message: 'The requested workspace operation is invalid or unavailable.' };

// Translate only known actions. Re-enter the native admission path, including
// original-publication identity, renderer fencing, timeouts and save guards.
function route({ resource, action, operationId, params, changeEvidence }) {
  if (resource === 'coder.file' || resource === 'coder.buffer') {
    if (['read', 'commit', 'status'].includes(action) && changeEvidence === undefined) return 'coder_source';
    return;
  }
  if (resource !== 'blockly.program' || params.version !== 2 || params.requestId !== operationId) return;
  switch (action) {
    case 'read':
      if (params.action === 'candidate_capture' || params.action === 'candidate_legacy_capture') return 'abs_recovery';
      break;
    case 'check':
    case 'commit':
      if (typeof params.abs === 'string' && !Object.hasOwn(params, 'absPath') && record(changeEvidence) && [1, 2].includes(changeEvidence.version) && record(params.workingCandidate))
        return action === 'check' ? 'abs_validate' : 'abs_apply';
      break;
    case 'status':
      if (params.action === 'observe_apply') return 'abs_recovery';
      break;
    case 'withdrawIfUnstarted': return 'abs_cancel_unstarted';
  }
}

function programResult(result, action, operationId) {
  const application = result.application?.status;
  const publication = result.publication?.status;
  const outcome = action === 'read' || action === 'check' ? 'unknown'
    : application === 'NOT_STARTED' && publication === 'NOT_COMMITTED' ? 'notStarted'
    : application === 'ROLLED_BACK' && publication === 'NOT_COMMITTED' ? 'rolledBack'
    : publication === 'COMMITTED' && result.receipt?.requestId === operationId && result.receipt.output?.binding?.generation
      && result.receipt.output.binding.generation === result.publication.generation ? 'committed' : 'unknown';
  return { scope: 'program', outcome, writer: outcome === 'unknown' ? 'unknown' : 'closed',
    ...(outcome === 'committed' ? { revision: result.receipt.output.binding.generation } : {}) };
}

// Keep the HTTP limit intact. Only a private one-use temporary directory
// is addressable, never a caller-supplied path or a link into a project.
async function readTransfer({ name, bytes, requestHash }) {
  if (typeof name !== 'string' || !/^aily-workspace-[A-Za-z0-9]{6}$/.test(name)
      || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > 128 * 1024 * 1024
      || typeof requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(requestHash)) return;
  const directory = join(tmpdir(), name);
  const owned = stat => !process.getuid || (stat.uid === BigInt(process.getuid()) && !(stat.mode & 0o077n));
  const parent = await lstat(directory, { bigint: true });
  if (!parent.isDirectory() || !owned(parent)) return;
  const file = join(directory, 'request.json');
  const original = await lstat(file, { bigint: true });
  const valid = stat => stat.isFile() && stat.nlink === 1n && stat.size === BigInt(bytes) && owned(stat);
  if (!valid(original)) return;
  // Windows Electron may omit the volume on a path stat. Require the exact
  // file ID and times, and compare the real volume on both descriptor reads.
  const matches = (named, handle) => valid(named) && valid(handle)
    && (named.dev === handle.dev || (process.platform === 'win32' && named.dev === 0n && named.ino !== 0n))
    && named.ino === handle.ino && named.birthtimeNs === handle.birthtimeNs
    && named.mtimeNs === handle.mtimeNs && named.ctimeNs === handle.ctimeNs;
  const descriptor = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const current = await descriptor.stat({ bigint: true });
    if (!matches(original, current)) return;
    const body = await descriptor.readFile();
    const after = await descriptor.stat({ bigint: true });
    if (current.dev !== after.dev || !matches(current, after)
      || !matches(await lstat(file, { bigint: true }), after)) return;
    if (body.length !== bytes || createHash('sha256').update(body).digest('hex') !== requestHash) return;
    return JSON.parse(body.toString('utf8'));
  } finally { await descriptor.close(); }
}

// The renderer holds a project lifecycle lease through editor validation and
// publication. Queue only competing Coder commits, before taking that lease.
// Reads and original-operation observations must remain independent.
const coderWrites = new Map();
function queueCoderWrite(project, signal, send) {
  const path = resolve(project);
  const key = process.platform === 'win32' ? path.toLowerCase() : path;
  const previous = coderWrites.get(key) || Promise.resolve();
  const run = () => signal?.aborted
    ? { ok: false, commandDispatched: false, code: 'RENDERER_REQUEST_CANCELLED', message: 'The queued Coder edit was cancelled.' }
    : send();
  const task = previous.then(run, run);
  coderWrites.set(key, task);
  const clear = () => { if (coderWrites.get(key) === task) coderWrites.delete(key); };
  void task.then(clear, clear);
  return task;
}

// Only a validation can be detached. A status packet cannot dispatch work,
// select another project, extend a stalled stage or start a publication.
const checks = new Map();
const checkFailure = (code, stage) => ({ ok: false, code, stage, operation: 'abs_validate',
  candidateApplied: false, publication: { status: 'NOT_COMMITTED' } });
function stagedCheck(project, generation, request, hash, start) {
  const { operationId, checkControl } = request;
  if (!Number.isSafeInteger(generation) || generation <= 0) return invalid;
  const existing = checks.get(operationId);
  if (existing) {
    if (existing.project !== project || existing.generation !== generation || existing.hash !== hash) return invalid;
    return existing.observe(checkControl?.command);
  }
  if (checkControl) return checkFailure('ABS_CHECK_EXPIRED');
  // Never queue a second expensive validation behind a disconnected client
  // checking the same immutable revision.
  const revision = request.params.workingCandidate?.revisionHash;
  for (const active of checks.values()) {
    if (active.project !== project || active.generation !== generation || !revision || active.revision !== revision) continue;
    if (!active.done) return checkFailure('ABS_CHECK_BUSY', active.stage);
    if (active.stalled) return checkFailure('ABS_CHECK_STALLED', active.stage);
  }
  if (checks.size >= 32) {
    for (const [id, job] of checks) if (job.done) { checks.delete(id); break; }
    if (checks.size >= 32) return checkFailure('ABS_CHECK_BUSY');
  }
  const controller = new AbortController();
  const started = Date.now();
  let lastPoll = started, lastProgress = started, result;
  const job = { project, generation, hash, revision, done: false, stage: 'dispatch', sequence: 0,
    observe(command) {
      if (command === 'cancel' && !job.done) stop('ABS_CHECK_CANCELLED');
      lastPoll = Date.now();
      return result || { ok: false, code: 'ABS_CHECK_RUNNING', operation: 'abs_validate',
        checkProgress: { stage: job.stage, sequence: job.sequence, elapsedMs: lastPoll - started } };
    },
  };
  const finish = value => {
    if (job.done) return;
    job.done = true;
    job.stalled = value?.code === 'ABS_CHECK_STALLED';
    result = value;
    clearInterval(watch);
    setTimeout(() => { if (checks.get(operationId) === job) checks.delete(operationId); }, 30000).unref();
  };
  const stop = code => {
    finish(checkFailure(code, job.stage));
    controller.abort();
  };
  const watch = setInterval(() => {
    const now = Date.now();
    if (now - lastPoll > 15000) stop('ABS_CHECK_ABANDONED');
    else if (now - lastProgress > (job.sequence ? 45000 : 12000) || now - started > 600000) stop('ABS_CHECK_STALLED');
  }, 1000);
  watch.unref();
  checks.set(operationId, job);
  const progress = stage => {
    if (job.done || stage === job.stage || !/^[a-z]{1,32}$/.test(stage)) return;
    job.stage = stage;
    job.sequence++;
    lastProgress = Date.now();
  };
  Promise.resolve().then(() => start({ signal: controller.signal, progress }))
    .then(finish, () => finish(checkFailure('ABS_CHECK_INTERRUPTED', job.stage)));
  return job.observe();
}

async function dispatchWorkspace(project, request, execute, signal, generation) {
  if (request?.version === 1 && record(request.transfer)) {
    try { request = await readTransfer(request.transfer); } catch { return invalid; }
  }
  if (typeof project !== 'string' || !isAbsolute(project) || !record(request) || request.version !== 1 || !record(request.params)) return invalid;
  const { resource, action, operationId } = request;
  if ((operationId !== undefined || action !== 'read' || resource === 'blockly.program')
    && (typeof operationId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(operationId))) return invalid;
  const control = request.checkControl;
  const staged = request.checkMode === 'staged-v1';
  if (staged && (resource !== 'blockly.program' || action !== 'check')) return invalid;
  if (control !== undefined && (!staged || !record(control) || !['observe', 'cancel'].includes(control.command)
    || !/^[0-9a-f]{64}$/.test(control.requestHash) || Object.keys(request.params).length || request.changeEvidence !== undefined)) return invalid;
  const operation = control ? undefined : route(request);
  if (!operation && !control) return invalid;
  const requestHash = control?.requestHash ?? createHash('sha256').update(JSON.stringify(request)).digest('hex');
  const send = job => execute(operation, request.params,
    operation === 'coder_source' ? { resource, action, operationId, version: 1 }
      : { changeEvidence: request.changeEvidence, ...(staged && request.checkChunk === true ? { checkChunk: true } : {}) }, job);
  const coderWrite = operation === 'coder_source' && action === 'commit';
  const { workspaceResult, ...result } = await (staged ? stagedCheck(project, generation, request, requestHash, send)
    : coderWrite ? queueCoderWrite(project, signal, send) : send());
  const facts = resource === 'blockly.program' ? { ...workspaceResult, ...programResult(result, action, operationId) }
    : coderWrite && !workspaceResult && result.ok === false && result.commandDispatched === false
      ? { outcome: 'notStarted', writer: 'closed' } : workspaceResult;
  return { ...result, workspace: { outcome: 'unknown', current: 'unknown', writer: 'unknown',
    scope: resource === 'coder.buffer' ? 'buffer' : 'file', ...facts, version: 1, resource, action, operationId, requestHash } };
}

module.exports = { dispatchWorkspace };
