'use strict';

const { createHash } = require('node:crypto');
const { isAbsolute, join } = require('node:path');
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
      if (typeof params.abs === 'string' && !Object.hasOwn(params, 'absPath') && record(changeEvidence) && changeEvidence.version === 1 && record(params.workingCandidate))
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
  const owned = stat => !process.getuid || (stat.uid === process.getuid() && !(stat.mode & 0o077));
  const parent = await lstat(directory);
  if (!parent.isDirectory() || !owned(parent)) return;
  const file = join(directory, 'request.json');
  const original = await lstat(file);
  if (!original.isFile() || original.nlink !== 1 || original.size !== bytes || !owned(original)) return;
  const descriptor = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const current = await descriptor.stat();
    if (original.ino !== current.ino || original.dev !== current.dev || current.size !== bytes) return;
    const body = await descriptor.readFile();
    if (body.length !== bytes || createHash('sha256').update(body).digest('hex') !== requestHash) return;
    return JSON.parse(body.toString('utf8'));
  } finally { await descriptor.close(); }
}

async function dispatchWorkspace(project, request, execute) {
  if (request?.version === 1 && record(request.transfer)) {
    try { request = await readTransfer(request.transfer); } catch { return invalid; }
  }
  if (typeof project !== 'string' || !isAbsolute(project) || !record(request) || request.version !== 1 || !record(request.params)) return invalid;
  const { resource, action, operationId } = request;
  if ((operationId !== undefined || action !== 'read' || resource === 'blockly.program')
    && (typeof operationId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(operationId))) return invalid;
  const operation = route(request);
  if (!operation) return invalid;
  const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
  const { workspaceResult, ...result } = await execute(operation, request.params,
    operation === 'coder_source' ? { resource, action, operationId, version: 1 } : { changeEvidence: request.changeEvidence });
  const facts = resource === 'blockly.program' ? { ...workspaceResult, ...programResult(result, action, operationId) } : workspaceResult;
  return { ...result, workspace: { outcome: 'unknown', current: 'unknown', writer: 'unknown',
    scope: resource === 'coder.buffer' ? 'buffer' : 'file', ...facts, version: 1, resource, action, operationId, requestHash } };
}

module.exports = { dispatchWorkspace };
