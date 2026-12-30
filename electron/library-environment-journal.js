'use strict';
const fs = require('node:fs');
const { readSaveSnapshot } = require('./project-save-snapshot');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { rootAttachment, storageExecutor, observeStorageExecutor } = require('./project-file-lock-owner');
const { createProjectFileAccess } = require('./project-file-access');
const { environmentManifest, restoreEnvironmentManifest } = require('./library-manifest-input');
const { historySourceRoots, planHistorySourceRollback, restoreHistorySourcePlan, recoveryConflict } = require('./library-history-local-sources');

const digest = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const same = (left, right) => JSON.stringify(stable(left)) === JSON.stringify(stable(right));
const librarySubmission = (operation, request) => ({
  operation, requestDigest: digest(JSON.stringify(stable({ operation, request }))),
});
const fail = message => Object.assign(new Error(message), { code: 'LIBRARY_ENVIRONMENT_UNCERTAIN' });
const raw = file => { try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const dependencyInputs = { package: 'package.json', lock: 'package-lock.json', npmrc: '.npmrc',
  shrinkwrap: 'npm-shrinkwrap.json', yarn: 'yarn.lock' };
const inputNames = [...Object.values(dependencyInputs), 'node_modules/.package-lock.json'];
const inputHashes = files => Object.fromEntries(Object.entries(dependencyInputs).map(([key, name]) =>
  [key, files[name] === null ? null : digest(files[name])]));
const inputs = root => Object.fromEntries(inputNames.map(name => {
  const file = path.join(root, name), stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) throw fail('Dependency input must remain a regular unlinked file.');
  if (name.startsWith('node_modules/') && stat && fs.lstatSync(path.join(root, 'node_modules')).isSymbolicLink()) throw fail('Dependency input parent became linked.');
  return [name, stat ? raw(file) : null];
}));
const relevantPackage = environmentManifest;
const localSourceRecoveryPackage = text => environmentManifest(text, { localSourceRecovery: true });
// Manual imports store package -> source directory in localSources. Only an
// admitted History restore uses per-file hashes and modes, including on replay.
const hasHistoryLocalSources = request => request.operation === 'history-environment'
  && request.programRef?.request?.operation === 'history_restore' && request.localSources !== undefined;
const RETAINED_SETTLED_ARCHIVES = 5;
function programSource(root, access = createProjectFileAccess(root, root)) {
  for (const directory of ['.aily', '.aily/abs-sync']) access.checkDirectory(path.join(root, directory));
  const read = name => access.readRegular(path.join(root, name));
  const head = read('.aily/abs-sync/native-project.json');
  const operation = read('.aily/abs-sync/operation.json');
  const pointer = parseProgramRecord(operation);
  let native = head !== null;
  if (!native && pointer?.version === 1 && /^[0-9a-f-]{36}$/.test(pointer.id || '')) {
    const directory = path.join(root, '.aily/abs-sync/recoveries');
    try {
      access.checkDirectory(directory);
      const bytes = access.readRegular(path.join(directory, `operation-${pointer.id}.json`));
      native = !!bytes && digest(bytes) === pointer.hash && parseProgramRecord(bytes)?.nativeProjectVersion === 1;
    } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
  if (native) {
    if (read('.aily/abs-sync/native-prepared.json') !== null) throw fail('The native save must settle before updating its environment.');
    const abi = read('project.abi');
    // The linked-environment wire field always names the selected source
    // pointer. In native mode only the ABI and its native head participate.
    return { 'project.abi': abi === null ? null : digest(abi), 'project.abs': null, 'project.abs.map.json': null,
      '.aily/abs-sync/committed.json': head === null ? null : digest(head),
      '.aily/abs-sync/operation.json': operation === null ? null : digest(operation) };
  }
  return Object.fromEntries(['project.abi', 'project.abs', 'project.abs.map.json', '.aily/abs-sync/committed.json', '.aily/abs-sync/operation.json']
    .map(name => { const bytes = access.readRegular(path.join(root, name)); return [name, bytes === null ? null : digest(bytes)]; }));
}
function programPointer(root, access = createProjectFileAccess(root, root)) {
  const text = access.readRegular(path.join(root, '.aily/abs-sync/operation.json'));
  return text === null ? null : JSON.parse(text.toString('utf8'));
}

function parseProgramRecord(bytes) {
  try { return bytes === null ? null : JSON.parse(bytes.toString('utf8')); }
  catch { return undefined; }
}

function programWorkspaceMode(read) {
  const selected = read('.aily/workspace-mode.json');
  if (selected === null) return 'overlay-v1';
  const mode = parseProgramRecord(selected);
  if (mode?.version === 1 && Object.keys(mode).sort().join(',') === 'mode,version') return mode.mode;
}

function readAcceptedProgram(root, access, read, committedHash) {
  const committed = read('.aily/abs-sync/committed.json'), pointer = parseProgramRecord(committed);
  if (!pointer || digest(committed) !== committedHash || pointer.schemaVersion !== 1
    || typeof pointer.generation !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(pointer.generation)) return null;
  const baselines = '.aily/abs-sync/baselines';
  try { access.checkDirectory(path.join(root, baselines)); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const bytes = read(`${baselines}/${pointer.generation}.json`);
  if (bytes === null || digest(bytes) !== pointer.hash) return null;
  const baseline = parseProgramRecord(bytes);
  const accepted = baseline?.schemaVersion === 2 ? baseline.snapshot : baseline?.schemaVersion === 1 ? baseline.projection?.abs : undefined;
  const context = baseline?.schemaVersion === 2 ? baseline.context : baseline?.projection?.map;
  const verifyPointer = read('.aily/abs-sync/committed.json');
  if (typeof accepted !== 'string' || context?.generation !== pointer.generation
    || typeof context.scope?.projectKey !== 'string' || !path.isAbsolute(context.scope.projectKey)
    || path.relative(root, context.scope.projectKey) !== '' || typeof context.scope.pageId !== 'string' || !context.scope.pageId
    || !verifyPointer?.equals(committed)) return null;
  return { context, absHash: digest(accepted) };
}

/** The author ABS is an independent draft in project-v1. Verify the accepted
 * output selected by the locked project instead of using the draft as a mirror. */
function matchesCurrentProgram(root, result, attachment, requestId) {
  const access = createProjectFileAccess(root, root);
  const actual = programSource(root, access);
  const read = relative => access.readRegular(path.join(root, relative));
  const binding = result.evidence?.binding;
  if (binding?.kind === 'native-project') {
    const head = parseProgramRecord(read('.aily/abs-sync/native-project.json'));
    return binding.version === 1 && result.publication?.native === true && result.publication.abiSaved === true
      && same(attachment, access.attachment) && typeof binding.scope?.projectKey === 'string'
      && path.isAbsolute(binding.scope.projectKey) && path.relative(root, binding.scope.projectKey) === ''
      && head?.kind === 'native-project' && head.version === 1 && head.abiSaved === true
      && typeof requestId === 'string' && head.requestId === requestId
      && binding.generation === head.generation && result.publication.generation === head.generation
      && binding.abiHash === head.abiHash && actual['project.abi'] === head.abiHash;
  }
  if (!binding || binding.abiHash !== actual['project.abi'] || binding.mapHash !== actual['project.abs.map.json']) return false;

  const mode = programWorkspaceMode(read);
  if (mode === 'overlay-v1') return binding.absHash === actual['project.abs'];

  const proof = result.acceptedSource, generation = binding.generation;
  if (mode !== 'project-v1' || !access.attachment || proof?.version !== 1 || proof.workspaceMode !== 'project-v1'
    || !same(proof.attachment, attachment) || !same(proof.attachment, access.attachment) || !same(proof.binding, binding)
    || typeof generation !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(generation)
    || result.publication.generation !== generation || typeof binding.scope?.projectKey !== 'string'
    || !path.isAbsolute(binding.scope.projectKey) || path.relative(access.attachment.root, binding.scope.projectKey) !== ''
    || typeof binding.scope.pageId !== 'string' || !binding.scope.pageId) return false;

  if (actual['.aily/abs-sync/committed.json'] !== proof.committedHash) return false;
  const accepted = readAcceptedProgram(root, access, read, proof.committedHash);
  return accepted?.context.generation === generation && same(accepted.context.scope, binding.scope)
    && accepted.absHash === binding.absHash;
}

/** Compare the exact old published bytes and preserve the current draft as a
 * separate witness. The author exception requires a verified accepted head. */
function matchesAuthorDraftProgram(root, access, actual) {
  const read = relative => access.readRegular(path.join(root, relative));
  if (programWorkspaceMode(read) !== 'project-v1' || !actual['project.abi']) return false;
  const accepted = readAcceptedProgram(root, access, read, actual['.aily/abs-sync/committed.json']);
  const map = parseProgramRecord(read('project.abs.map.json'));
  return !!accepted && map?.generation === accepted.context.generation && same(map.scope, accepted.context.scope)
    && map.savedAbiHash === accepted.context.savedAbiHash && map.baseAbsHash === accepted.absHash;
}

function matchesOriginalProgram(root, access, original, actual) {
  if (!original) return false;
  const unchanged = Object.keys(original).filter(name => !['project.abs', '.aily/abs-sync/operation.json'].includes(name))
    .every(name => original[name] === actual[name]);
  return unchanged && (original['project.abs'] === actual['project.abs'] || matchesAuthorDraftProgram(root, access, actual));
}

/** A native admission may retain a separate author draft. Verify its
 * immutable request and source snapshot under Main's lock. */
function matchesNativeAdmission(root, access, pointer, ref, snapshotHash, actual, requireStageProtocol = false) {
  const requestId = ref?.request?.requestId;
  if (ref?.request?.version !== 2
    || typeof requestId !== 'string' || !/^pub2-[A-Za-z0-9][A-Za-z0-9._:-]{0,121}$/.test(requestId)
    || ref.operationId !== pointer.id || snapshotHash !== pointer.hash
    || !['pending', 'restored', 'completed'].includes(pointer.state) || !same(ref.attachment, access.attachment)) return false;
  const folder = path.join(root, '.aily/abs-sync/recoveries');
  const snapshotBytes = access.readRegular(path.join(folder, `operation-${pointer.id}.json`));
  if (snapshotBytes === null || digest(snapshotBytes) !== pointer.hash) return false;
  const snapshot = readSaveSnapshot(parseProgramRecord(snapshotBytes), name => access.readRegular(path.join(folder, name)));
  const requestKey = digest('native-save-v2\0' + requestId).slice(7);
  const index = parseProgramRecord(access.readRegular(path.join(folder, `request-${requestKey}.json`)));
  if (snapshot?.version !== 1 || snapshot.kind !== 'document-save' || snapshot.id !== pointer.id || snapshot.project !== root
    || !same(snapshot.nativeSave, ref.request) || !same(snapshot.attachment, ref.attachment) || !same(snapshot.executor, ref.executor)
    || index?.version !== 2 || index.kind !== 'native-save' || index.project !== root || index.operationId !== pointer.id
    || index.snapshotHash !== pointer.hash || !same(index.request, ref.request)
    || !same(index.attachment, ref.attachment) || !same(index.executor, ref.executor)
    || requireStageProtocol && (snapshot.sourceStageVersion !== 1 || index.sourceStageVersion !== 1)) return false;

  const hash = value => typeof value === 'string' ? digest(value) : value === null ? null : undefined;
  const committed = pointer.sourceCommitted ?? snapshot.committed, disk = snapshot.disk;
  if (!disk || hash(disk.abi) !== actual['project.abi'] || hash(disk.map) !== actual['project.abs.map.json']
    || hash(committed) !== actual['.aily/abs-sync/committed.json']
    || pointer.sourceCommitted !== undefined && pointer.sourceAbiHash !== actual['project.abi']) return false;
  return hash(disk.abs) === actual['project.abs'] || matchesAuthorDraftProgram(root, access, actual);
}

function directory(root, relative) {
  let current = root;
  for (const part of relative.split('/').filter(Boolean)) {
    current = path.join(current, part);
    try { fs.mkdirSync(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Object.assign(fail('Dependency recovery storage must remain a physical project directory.'),
      { code: 'LIBRARY_DEPENDENCY_ARCHIVE_INVALID' });
  }
  return current;
}

function immutable(file, value) {
  const payload = JSON.stringify(value), text = JSON.stringify({ version: 1, hash: digest(payload), payload: value });
  const temporary = `${file}.${randomUUID()}.tmp`;
  if (fs.existsSync(file)) {
    if (raw(file) !== text) throw fail('An immutable environment checkpoint changed.');
    return;
  }
  const descriptor = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(descriptor, text); fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
  try { fs.renameSync(temporary, file); } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}
function readRecord(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw fail('Dependency checkpoint must remain an unlinked file.');
  const record = JSON.parse(raw(file));
  if (record.version !== 1 || record.hash !== digest(JSON.stringify(record.payload))) throw fail('Dependency checkpoint checksum changed.');
  return record.payload;
}

function readEnvironmentResult(folder, record, name = 'result.json') {
  const result = readRecord(path.join(folder, name));
  if (result.version !== 1 || result.requestId !== record.requestId || result.candidateApplied !== false
    || !['completed', 'restored'].includes(result.status) || (name === 'restoration.json' && result.status !== 'restored')
    || !Array.isArray(result.trees) || result.trees.some(value => logicalRoot(value.relative) !== value.relative)
    || new Set(result.trees.map(value => value.relative)).size !== result.trees.length) {
    throw fail('The original environment terminal changed.');
  }
  return result;
}

function readLinkedResolution(folder, record) {
  const result = readRecord(path.join(folder, 'program-resolution.json'));
  if (result.version !== 1 || result.requestId !== record.requestId || !same(result.programRef, record.request.programRef)
    || !['retained', 'restored', 'superseded'].includes(result.status)) throw fail('The linked environment resolution changed.');
  return result;
}

/** Promote nested npm changes to their owned top-level package. A linked leaf
 * is read through its real source, but no restoration ever writes that source. */
function logicalRoot(relative) {
  const parts = relative.replace(/\\/g, '/').split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) throw fail('Unsafe npm environment path.');
  if (parts[0] === 'node_modules' && parts.length >= 2) {
    if (parts[1] === '.bin' && parts.length === 3 && /^[\w@.-]+$/.test(parts[2])) return parts.join('/');
    if (parts[1].startsWith('.')) throw fail('Npm package changes cannot replace project metadata.');
    const count = parts[1].startsWith('@') ? 3 : 2;
    if (parts.length < count) throw fail('Incomplete scoped package path.');
    return parts.slice(0, count).join('/');
  }
  if (parts[0] === 'sketch' && parts[1] === 'libraries' && parts.length >= 3) return parts.slice(0, 3).join('/');
  if (parts.length === 3 && parts[0] === 'local-libraries' && parts[1] === '@aily-project' && /^lib-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(parts[2])) return parts.join('/');
  throw fail('An npm environment change escaped its project-owned package paths.');
}

function parentIsPhysical(root, relative, create = true) {
  let current = root;
  for (const segment of relative.split('/').slice(0, -1)) {
    current = path.join(current, segment);
    if (create) try { fs.mkdirSync(current); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat && !create) return false;
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) throw fail('A package parent became a link or another directory.');
  }
}

function tree(source, target, ancestors = new Set(), allowLinks = true) {
  const realpath = fs.realpathSync.native || fs.realpathSync;
  const physical = realpath(source), stat = fs.statSync(physical), entries = [];
  if (ancestors.has(physical)) throw fail('A linked library contains a directory cycle.');
  if (!stat.isDirectory() && !stat.isFile()) throw fail('A managed environment leaf must be a directory or regular file.');
  const visit = (from, relative, parents) => {
    if (!allowLinks && fs.lstatSync(from).isSymbolicLink()) throw fail('A retained library archive became linked.');
    const real = realpath(from), value = fs.statSync(real);
    if (value.isDirectory()) {
      if (parents.has(real)) throw fail('A linked library contains a directory cycle.');
      const next = new Set(parents).add(real);
      entries.push({ relative, directory: true, mode: value.mode & 0o777 });
      if (target) {
        fs.mkdirSync(path.join(target, relative), { recursive: true, mode: value.mode & 0o777 });
        fs.chmodSync(path.join(target, relative), value.mode & 0o777);
      }
      for (const name of fs.readdirSync(real).sort()) {
        if (name === '.git') continue; // npm does not mutate the source repository metadata.
        visit(path.join(real, name), relative ? `${relative}/${name}` : name, next);
      }
    } else if (value.isFile()) {
      const bytes = fs.readFileSync(real);
      entries.push({ relative, bytes: bytes.length, hash: digest(bytes), mode: value.mode & 0o777 });
      if (target) {
        const destination = path.join(target, relative), descriptor = fs.openSync(destination, 'wx', value.mode & 0o777);
        try { fs.writeFileSync(descriptor, bytes); fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
        fs.chmodSync(destination, value.mode & 0o777);
      }
    } else throw fail('A managed library contains a special file.');
  };
  visit(physical, '', ancestors);
  return { hash: digest(JSON.stringify(entries)), entries };
}

function danglingLinkTarget(file, stat) {
  if (!stat.isSymbolicLink()) return undefined;
  try { fs.statSync(file); }
  catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return fs.readlinkSync(file);
  }
}

const danglingLinkHash = target => digest(JSON.stringify({ danglingLink: target }));

function installedTree(file, stat) {
  const target = danglingLinkTarget(file, stat);
  return target === undefined ? tree(file) : { hash: danglingLinkHash(target) };
}

/** Recorded archives are never written again, so attempts checkpointed in the
 * same call share their original's fsynced bytes instead of copying them. */
function linkArchive(from, to) {
  const link = (source, target) => {
    const stat = fs.lstatSync(source);
    if (!stat.isDirectory()) return fs.linkSync(source, target);
    fs.mkdirSync(target);
    for (const name of fs.readdirSync(source)) link(path.join(source, name), path.join(target, name));
    fs.chmodSync(target, stat.mode & 0o777);
  };
  try { link(from, to); return true; }
  catch { fs.rmSync(to, { recursive: true, force: true }); return false; }
}

/** The existing dependency manager owns this journal and its one npm executor.
 * It stores no Blockly state and grants no ABS apply/publication authority. */
class LibraryEnvironmentJournal {
  constructor() { this.owned = new Map(); this.latest = new Map(); this.attempts = new Map(); }
  base(root) { return directory(root, '.aily/dependency-recovery'); }
  assertAttachment(root, record) {
    if (!same(rootAttachment(root), record.attachment)) throw fail('The environment checkpoint belongs to another physical project.');
  }
  assertOriginal(operation) {
    if (!same(readRecord(path.join(operation.folder, 'checkpoint.json')), operation.record)) throw fail('The original environment checkpoint changed.');
  }
  publishCheckpoint(root, record) {
    const base = this.base(root);
    const folder = path.join(base, `environment-${digest(record.requestId).slice(7)}`);
    const staging = fs.mkdtempSync(path.join(base, '.environment-'));
    const checkpoint = path.join(staging, 'checkpoint.json');
    try {
      immutable(checkpoint, record);
      // Execution and admission refusal compete for the same nonempty,
      // atomically published directory. A refusal cannot replace a writer.
      try { fs.renameSync(staging, folder); }
      catch (error) {
        if (fs.existsSync(path.join(folder, 'checkpoint.json'))) return false;
        throw error;
      }
      return true;
    } finally {
      try { fs.unlinkSync(checkpoint); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      try { fs.rmdirSync(staging); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  rejectAdmission(root, request, submission, error) {
    if (this.find(root, request.requestId)) return false;
    return this.publishCheckpoint(root, {
      version: 1, requestId: request.requestId, project: root, attachment: rootAttachment(root), executor: storageExecutor(),
      request, submission, admission: { status: 'NOT_STARTED', ...submission },
      code: error.code, message: error.message, createdAt: Date.now(),
    });
  }
  assertAdmission(folder, record) {
    if (record.admission.status !== 'NOT_STARTED' || !same(record.submission, librarySubmission(record.admission.operation, record.request))
      || !same(record.admission, { status: 'NOT_STARTED', ...record.submission })
      || fs.readdirSync(folder).some(name => name !== 'checkpoint.json')) throw fail('The dependency admission terminal changed.');
  }
  pending(root) {
    const base = path.join(root, '.aily/dependency-recovery');
    if (!fs.existsSync(base)) return [];
    directory(root, '.aily/dependency-recovery');
    return fs.readdirSync(base).filter(name => /^environment-[0-9a-f]{64}$/.test(name)).map(name => {
      const folder = path.join(base, name), stat = fs.lstatSync(folder);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail('Dependency operation directory changed.');
      const checkpoint = path.join(folder, 'checkpoint.json');
      if (!fs.existsSync(checkpoint)) return null;
      const record = readRecord(checkpoint);
      if (name !== `environment-${digest(record.requestId).slice(7)}`) throw fail('Dependency request index changed.');
      if (record.admission) { this.assertAdmission(folder, record); return null; }
      if (fs.existsSync(path.join(folder, 'result.json'))) {
        readEnvironmentResult(folder, record);
        if (!record.request.programRef) return null;
        if (fs.existsSync(path.join(folder, 'program-resolution.json'))) {
          readLinkedResolution(folder, record);
          return null;
        }
      }
      return { folder, record };
    }).filter(Boolean);
  }
  begin(root, request, state, assertCurrent, submission) {
    if (this.owned.has(root)) {
      const owned = this.owned.get(root);
      if (request.requestId && request.requestId !== owned.record.requestId) throw fail('Another original environment request is still pending.');
      return owned;
    }
    assertCurrent();
    const requestId = request.requestId ?? randomUUID();
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)) throw fail('Invalid original dependency request.');
    const folder = path.join(this.base(root), `environment-${digest(requestId).slice(7)}`);
    if (fs.existsSync(path.join(folder, 'checkpoint.json'))) throw fail('An original dependency request must be observed, never executed again.');
    const record = JSON.parse(JSON.stringify({ version: 1, requestId, project: root, attachment: rootAttachment(root), executor: storageExecutor(),
      request, before: inputs(root), state: state ?? null, createdAt: Date.now(), ...(submission ? { submission } : {}),
      ...(hasHistoryLocalSources(request) ? { localSourceDirectoryMode: 0o777 & ~process.umask() } : {}),
      ...(request.programRef ? { programSource: programSource(root), programPointer: programPointer(root) } : {}) }));
    if (request.programRef && (!same(request.programRef.attachment, record.attachment)
      || record.programPointer?.id !== request.programRef.operationId || record.programPointer?.state !== 'pending')) {
      throw fail('The environment must attach to its currently admitted native Working checkpoint.');
    }
    if (!this.publishCheckpoint(root, record)) throw fail('An original dependency request must be observed, never executed again.');
    assertCurrent();
    const operation = { folder, record }; this.owned.set(root, operation); return operation;
  }
  assertHistorySourceAdmission(root, ref, historyEnvironmentDigest, assertCurrent) {
    const access = createProjectFileAccess(root, root);
    const actual = programSource(root, access), pointer = programPointer(root, access);
    if (ref?.request?.operation !== 'history_restore' || ref.request.historyEnvironmentDigest !== historyEnvironmentDigest
      || ref.executor?.hostPid !== storageExecutor().hostPid || observeStorageExecutor(ref.executor).state === 'exited'
      || pointer?.version !== 1 || !/^[0-9a-f-]{36}$/.test(pointer.id || '') || pointer.id !== ref.operationId
      || pointer.state !== 'pending' || !/^sha256:[0-9a-f]{64}$/.test(pointer.hash || '')
      || !matchesNativeAdmission(root, access, pointer, ref, pointer.hash, actual)) {
      throw fail('Local library sources must belong to the exact admitted History environment.');
    }
    assertCurrent();
  }
  beginAttempt(root, state, assertCurrent) {
    const original = this.owned.get(root); if (!original) throw fail('An environment attempt needs its original operation.');
    assertCurrent(); this.assertOriginal(original); this.assertAttachment(root, original.record);
    const id = randomUUID(), folder = directory(root, path.relative(root, original.folder).replace(/\\/g, '/') + `/attempts/${id}`);
    const record = JSON.parse(JSON.stringify({ ...original.record, requestId: id, request: { operation: 'dependency-attempt' },
      before: inputs(root), state: state ?? null }));
    immutable(path.join(folder, 'checkpoint.json'), record);
    const attempt = { folder, record }; this.attempts.set(root, [...(this.attempts.get(root) || []), attempt]); return id;
  }
  endAttempt(root, id) { this.attempts.set(root, (this.attempts.get(root) || []).filter(value => value.record.requestId !== id)); }
  attempt(root, id) { return this.attempts.get(root)?.find(value => value.record.requestId === id); }
  preserve(root, locations, assertCurrent, worker, retained, fresh = new Map()) {
    const operation = retained ?? this.owned.get(root);
    if (!operation) throw fail('Npm cannot mutate an environment without its original checkpoint.');
    this.assertAttachment(root, operation.record); this.assertOriginal(operation); assertCurrent();
    if (worker) immutable(path.join(operation.folder, `worker-${worker.storagePid}.json`), worker);
    const roots = [...new Set(locations.map(logicalRoot))].sort();
    const base = directory(root, path.relative(root, operation.folder).replace(/\\/g, '/') + '/trees');
    for (const relative of roots) {
      assertCurrent(); parentIsPhysical(root, relative, false);
      const key = digest(relative).slice(7), metadata = path.join(base, `${key}.json`);
      if (fs.existsSync(metadata)) { readRecord(metadata); continue; }
      const shared = retained && fresh.get(relative);
      if (shared && (!shared.record.exists || shared.record.danglingTarget !== undefined
        || linkArchive(shared.destination, path.join(base, key)))) {
        immutable(metadata, shared.record); assertCurrent(); continue;
      }
      const logical = path.join(root, relative), stat = fs.lstatSync(logical, { throwIfNoEntry: false });
      const record = { version: 1, relative, exists: !!stat };
      const danglingTarget = stat && danglingLinkTarget(logical, stat);
      if (danglingTarget !== undefined) {
        Object.assign(record, { danglingTarget, hash: danglingLinkHash(danglingTarget) });
        if (danglingLinkTarget(logical, fs.lstatSync(logical)) !== danglingTarget)
          throw fail('Library link changed while it was being preserved.');
      } else if (stat) {
        const source = fs.realpathSync(logical), relation = path.relative(source, operation.folder);
        if (!relation || (!path.isAbsolute(relation) && relation !== '..' && !relation.startsWith(`..${path.sep}`))) throw fail('A linked package overlaps its recovery archive.');
        const destination = path.join(base, key);
        if (fs.statSync(logical).isDirectory()) fs.mkdirSync(destination);
        const allowLinks = !hasHistoryLocalSources(operation.record.request) || !relative.startsWith('local-libraries/');
        if (!allowLinks && stat.isSymbolicLink()) throw fail('A canonical History library archive became linked.');
        Object.assign(record, { source, linked: stat.isSymbolicLink(), ...tree(logical, destination, new Set(), allowLinks) });
        if (relative.startsWith('node_modules/.bin/') && stat.isSymbolicLink()) record.linkTarget = fs.readlinkSync(logical);
        if (stat.isSymbolicLink() && relative.startsWith('node_modules/') && !relative.startsWith('node_modules/.bin/')) {
          const internal = path.relative(root, source).replace(/\\/g, '/');
          if (/^local-libraries\/@aily-project\/lib-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(internal)) {
            const canonicalFile = path.join(base, `${digest(internal).slice(7)}.json`);
            if (fs.existsSync(canonicalFile)) {
              const canonical = readRecord(canonicalFile);
              if (canonical.relative === internal && canonical.exists && canonical.hash === record.hash
                && same(canonical.entries, record.entries)) record.internalTarget = internal;
            }
          }
        }
        if (!same(tree(logical, undefined, new Set(), allowLinks), { hash: record.hash, entries: record.entries })) throw fail('Library source changed while it was being preserved.');
      }
      immutable(metadata, record); assertCurrent();
      if (!retained) fresh.set(relative, { destination: path.join(base, key), record });
    }
    if (!retained) for (const attempt of this.attempts.get(root) || []) this.preserve(root, locations, assertCurrent, worker, attempt, fresh);
  }
  complete(root, assertCurrent, status = 'completed') {
    const operation = this.owned.get(root); if (!operation) return undefined;
    assertCurrent(); this.assertAttachment(root, operation.record); this.assertOriginal(operation);
    const records = this.preservedTrees(operation);
    this.historySourcePlans(root, operation, records, assertCurrent);
    const trees = [];
    for (const { data: before } of records) {
      const logical = path.join(root, before.relative);
      const stat = fs.lstatSync(logical, { throwIfNoEntry: false });
      const after = { relative: before.relative, exists: !!stat };
      if (stat) Object.assign(after, installedTree(logical, stat));
      trees.push(after); assertCurrent();
    }
    const result = { version: 1, requestId: operation.record.requestId, status, after: inputs(root), trees, candidateApplied: false };
    immutable(path.join(operation.folder, 'result.json'), result); this.owned.delete(root); this.latest.set(root, result);
    this.prune(root);
    return result;
  }
  /** Settled operations are only observed through their checkpoint/result
   * records, so older archived bytes can go while those records stay. */
  prune(root, keep = RETAINED_SETTLED_ARCHIVES) {
    const base = path.join(root, '.aily/dependency-recovery');
    const active = new Set([this.owned.get(root), ...(this.attempts.get(root) || [])].filter(Boolean)
      .map(operation => path.relative(base, operation.folder).split(path.sep)[0]));
    const settled = [];
    for (const name of fs.existsSync(base) ? fs.readdirSync(base) : []) {
      if (!/^environment-[0-9a-f]{64}$/.test(name)) continue;
      const folder = path.join(base, name);
      try {
        const stat = fs.lstatSync(folder);
        if (!stat.isDirectory() || stat.isSymbolicLink() || !fs.existsSync(path.join(folder, 'result.json'))) continue;
        const record = readRecord(path.join(folder, 'checkpoint.json'));
        if (record.project !== root || name !== `environment-${digest(record.requestId).slice(7)}`
          || (record.request?.programRef && !fs.existsSync(path.join(folder, 'program-resolution.json')))) continue;
        settled.push({ folder, record });
      } catch { /* An unreadable operation stays for recovery to report. */ }
    }
    settled.sort((left, right) => (right.record.createdAt || 0) - (left.record.createdAt || 0));
    for (const { folder, record } of settled.slice(keep)) {
      if (active.has(path.basename(folder))) continue;
      const archives = ['trees', 'attempts'].map(name => path.join(folder, name))
        .filter(data => fs.lstatSync(data, { throwIfNoEntry: false })?.isDirectory());
      if (archives.length) {
        try {
          this.assertAttachment(root, record);
          readEnvironmentResult(folder, record);
          if (fs.existsSync(path.join(folder, 'restoration.json'))) readEnvironmentResult(folder, record, 'restoration.json');
          if (record.request?.programRef) readLinkedResolution(folder, record);
        } catch { continue; } // Preserve rollback bytes until the terminal is independently readable.
        for (const data of archives) {
          try { fs.renameSync(data, path.join(folder, `pruned-${randomUUID()}`)); } catch { /* Retried on the next completion. */ }
        }
      }
      for (const name of fs.readdirSync(folder).filter(name => name.startsWith('pruned-'))) {
        fs.promises.rm(path.join(folder, name), { recursive: true, force: true }).catch(() => { /* Retried on the next completion. */ });
      }
    }
  }
  preserveInputWrites(root, writes, assertCurrent, retained) {
    const operation = retained ?? this.owned.get(root); if (!operation) throw fail('Dependency input write has no original owner.');
    assertCurrent(); this.assertAttachment(root, operation.record); this.assertOriginal(operation);
    const folder = directory(root, path.relative(root, operation.folder).replace(/\\/g, '/') + '/input-writes');
    for (const [name, content] of Object.entries(writes)) {
      if (!inputNames.includes(name) || name === '.npmrc' || typeof content !== 'string') throw fail('Unexpected dependency input writer.');
      const record = { version: 1, name, content }, key = digest(JSON.stringify(record));
      immutable(path.join(folder, `${key.slice(7)}.json`), record); assertCurrent();
    }
    if (!retained) for (const attempt of this.attempts.get(root) || []) this.preserveInputWrites(root, writes, assertCurrent, attempt);
  }
  preservedTrees(operation) {
    const trees = path.join(operation.folder, 'trees');
    return fs.existsSync(trees) ? fs.readdirSync(trees).filter(name => name.endsWith('.json')).map(file => ({
      file, data: readRecord(path.join(trees, file)),
    })) : [];
  }
  historySourcePlans(root, operation, records, assertCurrent) {
    if (!hasHistoryLocalSources(operation.record.request)) return new Map();
    const access = createProjectFileAccess(root, root), plans = new Map();
    const archiveRoot = path.join(operation.folder, 'trees');
    if (records.length) access.checkDirectory(archiveRoot);
    const directoryMode = operation.record.localSourceDirectoryMode ?? (0o777 & ~process.umask());
    for (const [relative, changes] of historySourceRoots(operation.record.request.localSources)) {
      assertCurrent();
      const archived = records.find(entry => entry.data.relative === relative);
      if (!archived) continue; // The original never writes a source before preserving its archive.
      const { file, data } = archived, archive = path.join(archiveRoot, file.slice(0, -5)), target = path.join(root, relative);
      if (file !== `${digest(relative).slice(7)}.json` || data.danglingTarget !== undefined || data.linked === true
        || (data.exists && !same(tree(archive, undefined, new Set(), false), { hash: data.hash, entries: data.entries }))) {
        throw recoveryConflict(relative);
      }
      let active = [];
      try {
        if (parentIsPhysical(root, relative, false) !== false && fs.lstatSync(target, { throwIfNoEntry: false })) {
          active = tree(target, undefined, new Set(), false).entries;
        }
      } catch { throw recoveryConflict(relative); }
      plans.set(relative, planHistorySourceRollback(access, relative, changes, data.entries ?? [], active,
        archive, operation.folder, directoryMode));
    }
    return plans;
  }
  restore(root, operation, assertCurrent) {
    assertCurrent(); this.assertAttachment(root, operation.record); this.assertOriginal(operation);
    for (const name of fs.readdirSync(operation.folder).filter(name => /^worker-\d+\.json$/.test(name))) {
      if (observeStorageExecutor(readRecord(path.join(operation.folder, name))).state !== 'exited') throw fail('An original dependency worker is still active or unknown.');
    }
    const current = inputs(root), before = operation.record.before;
    const { request } = operation.record;
    const localSourceRecovery = hasHistoryLocalSources(request);
    const localImport = request.operation === 'library-change' && request.localSources !== undefined;
    const packageInput = localSourceRecovery ? localSourceRecoveryPackage : relevantPackage;
    // Do not overwrite a competing manifest/lock. Build fingerprints may change
    // independently; restoring dependency metadata preserves their latest values.
    const desired = operation.record.request.effectiveFiles ?? operation.record.request.files;
    const planned = [], inputFolder = path.join(operation.folder, 'input-writes');
    for (const file of fs.existsSync(inputFolder) ? fs.readdirSync(inputFolder) : []) {
      const record = readRecord(path.join(inputFolder, file));
      if (!inputNames.includes(record.name) || typeof record.content !== 'string'
        || file !== `${digest(JSON.stringify(record)).slice(7)}.json`) throw fail('A dependency input write proof changed.');
      planned.push(record);
    }
    let actualPackage;
    try { actualPackage = packageInput(current['package.json']); }
    catch (error) { if (localSourceRecovery) throw recoveryConflict('package.json'); throw error; }
    const packageIntent = desired?.['package.json']?.content ?? planned.find(value => value.name === 'package.json'
      && same(packageInput(value.content), actualPackage))?.content;
    const completed = fs.existsSync(path.join(operation.folder, 'result.json')) ? readRecord(path.join(operation.folder, 'result.json')) : undefined;
    if (localSourceRecovery || localImport) {
      const known = [before['package.json'], packageIntent, completed?.after?.['package.json'],
        ...planned.filter(value => value.name === 'package.json').map(value => value.content)];
      if (!known.some(value => value !== undefined && same(packageInput(value), actualPackage))) {
        if (localSourceRecovery) throw recoveryConflict('package.json');
        throw fail('Dependency inputs changed after the checkpoint; both versions were retained.');
      }
    }
    const restoredPackage = restoreEnvironmentManifest(before['package.json'], packageIntent, current['package.json'], { localSourceRecovery });
    for (const name of inputNames.filter(name => name !== 'package.json' && name !== 'node_modules/.package-lock.json')) {
      const actual = name === 'package.json' ? relevantPackage(current[name]) : current[name];
      const original = name === 'package.json' ? relevantPackage(before[name]) : before[name];
      const target = desired?.[name]?.content;
      const targetValue = name === 'package.json' && target !== undefined ? relevantPackage(target) : target;
      const ownWrite = planned.some(value => value.name === name && (actual === value.content
        || typeof actual === 'string' && value.content.startsWith(actual)));
      if (!same(actual, original) && (target === undefined || !same(actual, targetValue))
        && actual !== completed?.after?.[name] && !ownWrite) {
        if (localSourceRecovery) throw recoveryConflict(name);
        throw fail('Dependency inputs changed after the checkpoint; both versions were retained.');
      }
    }
    const trees = path.join(operation.folder, 'trees');
    const records = this.preservedTrees(operation);
    const localSourcePlans = this.historySourcePlans(root, operation, records, assertCurrent);
    for (const { file, data } of records) {
      if (logicalRoot(data.relative) !== data.relative) throw fail('A retained package path changed.');
      const sourcePlan = localSourcePlans.get(data.relative);
      if (sourcePlan) {
        restoreHistorySourcePlan(sourcePlan, operation.folder, assertCurrent);
        const target = path.join(root, data.relative), stat = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!!stat !== data.exists || (stat && tree(target, undefined, new Set(), false).hash !== data.hash)) {
          throw recoveryConflict(data.relative);
        }
        continue;
      }
      assertCurrent(); parentIsPhysical(root, data.relative, data.exists);
      const target = path.join(root, data.relative), backup = path.join(trees, file.slice(0, -5));
      const dangling = data.danglingTarget !== undefined;
      if (dangling && (!data.exists || typeof data.danglingTarget !== 'string' || !data.danglingTarget
        || data.danglingTarget.includes('\0') || data.hash !== danglingLinkHash(data.danglingTarget)))
        throw fail('A retained dangling library link changed.');
      if (data.exists && !dangling && !same(tree(backup, undefined, new Set(), false), { hash: data.hash, entries: data.entries }))
        throw fail('Retained library bytes changed.');
      if (fs.lstatSync(target, { throwIfNoEntry: false })) {
        // Never delete an unknown newer library or write through a junction.
        // Its original logical directory/link stays inside this same record.
        fs.renameSync(target, path.join(operation.folder, `displaced-${randomUUID()}`));
      }
      if (dangling) {
        const kind = data.relative.startsWith('node_modules/.bin/') ? 'file'
          : process.platform === 'win32' && path.isAbsolute(data.danglingTarget) ? 'junction' : 'dir';
        fs.symlinkSync(data.danglingTarget, target, kind);
        if (fs.readlinkSync(target) !== data.danglingTarget) throw fail('The restored dangling library link changed.');
      } else if (data.exists) {
        if (data.entries[0]?.directory === true) fs.mkdirSync(target);
        tree(backup, target, new Set(), false);
      }
    }
    for (const { data } of records.filter(value => value.data.internalTarget !== undefined)) {
      const canonical = records.find(value => value.data.relative === data.internalTarget)?.data;
      if (!data.linked || !data.relative.startsWith('node_modules/') || data.relative.startsWith('node_modules/.bin/')
        || !/^local-libraries\/@aily-project\/lib-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(data.internalTarget)
        || !canonical?.exists || canonical.entries[0]?.directory !== true || canonical.hash !== data.hash
        || !same(canonical.entries, data.entries)) throw fail('The retained internal library link has no exact canonical archive.');
      assertCurrent();
      const target = path.join(root, data.relative), referent = path.join(root, data.internalTarget);
      const referentStat = fs.lstatSync(referent);
      if (!referentStat.isDirectory() || referentStat.isSymbolicLink()
        || !same(tree(referent, undefined, new Set(), false), { hash: canonical.hash, entries: canonical.entries })
        || !same(tree(target, undefined, new Set(), false), { hash: data.hash, entries: data.entries })) {
        throw fail('The restored internal library referent changed; both versions remain retained.');
      }
      fs.renameSync(target, path.join(operation.folder, `restored-link-copy-${randomUUID()}`));
      fs.symlinkSync(process.platform === 'win32' ? referent : path.relative(path.dirname(target), referent), target,
        process.platform === 'win32' ? 'junction' : 'dir');
      if (!same(tree(target), { hash: data.hash, entries: data.entries })) throw fail('The restored internal library link changed.');
      assertCurrent();
    }
    for (const { data } of records.filter(value => value.data.linkTarget !== undefined)) {
      if (!data.relative.startsWith('node_modules/.bin/') || typeof data.linkTarget !== 'string'
        || data.entries[0]?.directory !== undefined) throw fail('Invalid retained executable link.');
      const target = path.join(root, data.relative), referent = path.resolve(path.dirname(target), data.linkTarget);
      const stat = fs.statSync(referent);
      if (!stat.isFile() || digest(fs.readFileSync(referent)) !== data.entries[0].hash) throw fail('The original executable referent changed; both versions remain retained.');
      fs.unlinkSync(target); // Only the verified regular archive copy just created above.
      fs.symlinkSync(data.linkTarget, target, 'file');
    }
    for (const name of inputNames) {
      const file = path.join(root, name), text = name === 'package.json'
        ? restoredPackage : before[name];
      if (fs.lstatSync(file, { throwIfNoEntry: false })) fs.renameSync(file, path.join(operation.folder, `displaced-lock-${randomUUID()}`));
      if (text !== null) { parentIsPhysical(root, name); fs.writeFileSync(file, text, { flag: 'wx' }); }
    }
    const result = { version: 1, requestId: operation.record.requestId, status: 'restored',
      trees: records.map(({ data }) => ({ relative: data.relative, exists: data.exists, hash: data.hash })), candidateApplied: false };
    const resultName = fs.existsSync(path.join(operation.folder, 'result.json')) ? 'restoration.json' : 'result.json';
    immutable(path.join(operation.folder, resultName), result);
    if (this.owned.get(root) === operation) this.owned.delete(root);
    this.latest.set(root, result);
    return { result, state: operation.record.state };
  }
  settle(root, assertCurrent, { read = false, reader } = {}) {
    if (this.owned.has(root)) return undefined;
    let state;
    for (const operation of this.pending(root)) {
      this.assertAttachment(root, operation.record);
      if (operation.record.request.programRef) {
        const result = path.join(operation.folder, 'result.json');
        const publisher = operation.record.request.programRef.executor;
        if (read && fs.existsSync(result)
          && ((reader && same(reader, publisher)) || observeStorageExecutor(publisher).state === 'active')) {
          this.latest.set(root, readRecord(result));
          continue; // The active publisher may read its completed environment.
        }
        throw Object.assign(fail('The original program publication must be observed before choosing its environment.'),
          { code: 'LIBRARY_ENVIRONMENT_PROGRAM_PENDING', environmentRequestId: operation.record.requestId, programRef: operation.record.request.programRef });
      }
      if (observeStorageExecutor(operation.record.executor).state !== 'exited') throw fail('The original environment executor is still active or unknown.');
      state = this.restore(root, operation, assertCurrent).state;
    }
    return state;
  }
  describe(root) {
    const owned = this.owned.get(root);
    return owned ? { status: 'running', requestId: owned.record.requestId, candidateApplied: false }
      : this.latest.get(root);
  }
  pendingReferences(root) {
    return this.pending(root).filter(value => value.record.request.programRef).map(value => ({
      requestId: value.record.requestId, programRef: value.record.request.programRef,
    }));
  }
  currentMainFinished(root, { folder, record }) {
    const main = storageExecutor(), source = record.request.programRef.executor;
    if (main.hostPid !== main.storagePid || !same(record.executor, main)
      || source.hostPid !== main.hostPid || source.storagePid === main.storagePid
      || this.owned.get(root)?.record.requestId === record.requestId
      || this.attempts.get(root)?.some(attempt => path.dirname(path.dirname(attempt.folder)) === folder)
      || !fs.existsSync(path.join(folder, 'result.json'))) return false;
    const completed = this.observe(root, record.requestId, { forRollback: true });
    return completed.current === true && (completed.status === 'completed'
      || (hasHistoryLocalSources(record.request) && completed.status === 'restored'));
  }
  restoreLinked(root, operation, assertCurrent) {
    if (hasHistoryLocalSources(operation.record.request)) {
      const existing = this.observe(root, operation.record.requestId, { forRollback: true });
      if (['completed', 'restored'].includes(existing.status) && !existing.current) {
        throw recoveryConflict('library environment');
      }
      if (existing.status === 'restored') {
        assertCurrent();
        return { state: operation.record.state };
      }
    }
    return this.restore(root, operation, assertCurrent);
  }
  settleLinked(root, request, assertCurrent) {
    const operation = this.find(root, request?.requestId);
    if (!operation || !same(operation.record.request.programRef, request.programRef)) throw fail('The linked original environment request changed.');
    this.assertOriginal(operation); this.assertAttachment(root, operation.record); assertCurrent();
    const resolution = path.join(operation.folder, 'program-resolution.json');
    if (fs.existsSync(resolution)) return this.observe(root, request.requestId);
    const ref = operation.record.request.programRef, observation = request.observation;
    if (observation?.state === 'completed' && same(observation.ref, ref) && observation.result?.publication?.status === 'COMMITTED') {
      if (observation.current !== true) programSource(root);
      else if (!matchesCurrentProgram(root, observation.result, operation.record.attachment, ref.request.requestId)) {
        throw fail('The committed program/environment attachment is no longer current.');
      }
      if (!fs.existsSync(path.join(operation.folder, 'result.json'))) throw fail('Program commit did not complete the original environment.');
      if (hasHistoryLocalSources(operation.record.request) && this.observe(root, request.requestId).status !== 'completed') {
        throw fail('The published program has no completed local library environment.');
      }
      assertCurrent();
      immutable(resolution, { version: 1, requestId: request.requestId, status: 'retained', programRef: ref, current: observation.current === true });
      const result = this.observe(root, request.requestId); this.latest.set(root, result); return result;
    }
    if (observation?.state === 'completed' && same(observation.ref, ref) && observation.result?.publication?.status === 'NOT_COMMITTED') {
      const access = createProjectFileAccess(root, root);
      const actual = programSource(root, access), pointer = programPointer(root, access), original = operation.record.programPointer;
      if (pointer?.version === 1 && /^[0-9a-f-]{36}$/.test(pointer.id || '') && /^sha256:[0-9a-f]{64}$/.test(pointer.hash || '')
        && pointer.id !== ref.operationId && this.observe(root, request.requestId).current === true) {
        const successor = request.successor, saved = successor?.saved;
        const stamped = { 'project.abi': saved?.abiHash, 'project.abs': saved?.absHash, 'project.abs.map.json': saved?.mapHash,
          '.aily/abs-sync/committed.json': saved?.committedHash, '.aily/abs-sync/operation.json': saved?.operationPointerHash };
        const published = successor?.kind === 'complete-published-successor' && /^sha256:[0-9a-f]{64}$/.test(saved?.committedHash || '')
          && saved.committedHash !== operation.record.programSource['.aily/abs-sync/committed.json'];
        if (successor?.version === 1 && same(successor.attachment, ref.attachment) && same(actual, stamped)
          && (published || successor.kind === 'native-admission'
            && matchesNativeAdmission(root, access, pointer, successor.ref, successor.snapshotHash, actual))) {
          immutable(resolution, { version: 1, requestId: request.requestId, status: 'superseded', programRef: ref,
            successor, candidateApplied: false });
          return { ...this.observe(root, request.requestId), current: false, superseded: true };
        }
      }
      if (!original || pointer?.version !== 1 || pointer.id !== ref.operationId || pointer.id !== original.id
        || pointer.hash !== original.hash || !['pending', 'restored'].includes(pointer.state)
        || !matchesOriginalProgram(root, access, operation.record.programSource, actual)) throw fail('A newer source owner superseded the failed original environment operation.');
      const restored = this.restoreLinked(root, operation, assertCurrent);
      if (!same(programSource(root), actual)) throw fail('The failed original source changed during environment restoration.');
      immutable(resolution, { version: 1, requestId: request.requestId, status: 'restored', programRef: ref, publication: 'NOT_COMMITTED' });
      return { ...this.observe(root, request.requestId), restoredState: restored.state };
    }
    const fact = request.unpublishedSource, source = operation.record.programSource;
    if (!['pending', 'unknown'].includes(observation?.state) || fact?.version !== 1 || fact.kind !== 'source-not-published'
      || fact.requestId !== ref.request.requestId || fact.operationId !== ref.operationId || !same(fact.attachment, ref.attachment)
      || !same(fact.originalExecutor, ref.executor) || fact.oldWriter?.state !== 'exited'
      || !/^sha256:[0-9a-f]{64}$/.test(fact.snapshotHash || '') || !source
      || observeStorageExecutor(ref.executor).state !== 'exited'
      || (observeStorageExecutor(operation.record.executor).state !== 'exited' && !this.currentMainFinished(root, operation))) {
      throw fail('The original source publication is still uncertain; its environment was retained.');
    }
    const expected = { 'project.abi': fact.saved?.abiHash, 'project.abs': fact.saved?.absHash,
      'project.abs.map.json': fact.saved?.mapHash, '.aily/abs-sync/committed.json': fact.saved?.committedHash,
      '.aily/abs-sync/operation.json': fact.saved?.operationPointerHash };
    const access = createProjectFileAccess(root, root);
    const actual = programSource(root, access), pointer = programPointer(root, access), original = operation.record.programPointer;
    const retired = pointer?.state === 'completed' && fact.retiredBeforeSourceStage === true;
    if (!original || pointer?.version !== 1 || pointer.id !== ref.operationId || pointer.id !== original.id
      || pointer.hash !== original.hash || pointer.hash !== fact.snapshotHash || (!retired && !['pending', 'restored'].includes(pointer.state))
      || !same(actual, expected) || !matchesOriginalProgram(root, access, source, actual)) {
      throw fail('The unpublished source or recovery pointer changed after native observation.');
    }
    if (retired) {
      const environment = this.observe(root, request.requestId, { forRollback: true });
      const recoveries = path.join(root, '.aily/abs-sync/recoveries');
      const hasPublication = ['application-', 'application-commit-', 'application-result-'].some(prefix =>
        access.readRegular(path.join(recoveries, `${prefix}${pointer.id}.json`)) !== null);
      if (ref.request.operation !== 'project_save' || observation.state !== 'pending' || !same(observation.ref, ref)
        || original.state !== 'pending' || !same(pointer, { ...original, state: 'completed' })
        || actual['project.abs'] !== source['project.abs'] || hasPublication
        || access.readRegular(path.join(root, '.aily/abs-sync/prepared.json')) !== null
        || !environment.current || !['completed', 'restored'].includes(environment.status)
        || !matchesNativeAdmission(root, access, pointer, ref, fact.snapshotHash, actual, true)) {
        throw fail('The retired save no longer proves an unpublished original environment.');
      }
    }
    const restored = this.restoreLinked(root, operation, assertCurrent);
    assertCurrent();
    if (!same(programSource(root), expected)) throw fail('The source changed while its environment was restored.');
    immutable(resolution, { version: 1, requestId: request.requestId, status: 'restored', programRef: ref,
      snapshotHash: fact.snapshotHash, saved: fact.saved });
    return { ...this.observe(root, request.requestId), restoredState: restored.state };
  }
  find(root, requestId) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)) throw fail('Invalid original dependency request.');
    const folder = path.join(root, '.aily/dependency-recovery', `environment-${digest(requestId).slice(7)}`);
    const checkpoint = path.join(folder, 'checkpoint.json');
    if (!fs.existsSync(checkpoint)) return null;
    directory(root, path.relative(root, folder).replace(/\\/g, '/'));
    const record = readRecord(checkpoint); this.assertAttachment(root, record);
    if (record.requestId !== requestId || record.project !== root) throw fail('Dependency request binding changed.');
    if (record.admission) this.assertAdmission(folder, record);
    return { folder, record };
  }
  observe(root, requestId, { forRollback = false } = {}) {
    const original = this.find(root, requestId);
    if (!original) return { status: 'unknown', requestId, current: false, candidateApplied: false };
    const { folder, record } = original;
    const identity = { version: 1, project: root, attachment: record.attachment, executor: record.executor, observer: storageExecutor() };
    if (record.admission) return { ...identity, status: 'not-started', requestId, current: false, candidateApplied: false,
      admission: record.admission, code: record.code, message: record.message };
    if (!fs.existsSync(path.join(folder, 'result.json'))) return { ...identity, status: 'unknown', requestId, current: false, candidateApplied: false };
    const result = readEnvironmentResult(folder, record, fs.existsSync(path.join(folder, 'restoration.json')) ? 'restoration.json' : 'result.json');
    const actual = inputs(root), expected = result.after ?? record.before;
    const coderChange = record.request.operation === 'library-change' && isCoderHistoryRequest(record.request);
    const exact = coderChange || record.request.operation === 'coder-history';
    const localSourceRecovery = hasHistoryLocalSources(record.request) && (forRollback || result.status === 'restored');
    const packageInput = localSourceRecovery ? localSourceRecoveryPackage : relevantPackage;
    let current = Object.values(dependencyInputs).every(name => {
      if (exact || name !== 'package.json') return actual[name] === expected[name];
      const expectedPackage = packageInput(expected[name]);
      try { return same(packageInput(actual[name]), expectedPackage); }
      catch (error) { if (localSourceRecovery) return false; throw error; }
    });
    for (const value of result.trees ?? []) {
      if (logicalRoot(value.relative) !== value.relative) throw fail('Environment result path changed.');
      const logical = path.join(root, value.relative), stat = fs.lstatSync(logical, { throwIfNoEntry: false });
      if (!!stat !== value.exists || stat && installedTree(logical, stat).hash !== value.hash) current = false;
    }
    return { ...identity, status: result.status, requestId, current, candidateApplied: false,
      ...(record.request.operation === 'library-change' && ['install', 'remove'].includes(record.request.action)
        ? { mutation: { action: record.request.action, packages: (record.request.packages ?? []).map(spec => {
          const separator = spec.indexOf('@', 1); return separator < 0 ? spec : spec.slice(0, separator);
        }) } } : {}),
      // Report only trees whose absence was checked against this exact operation.
      // Include transitive removals, never expose the archived bytes or host paths.
      ...(record.request.operation === 'library-change' && record.request.action === 'remove' && result.status === 'completed'
        ? { removedModules: (result.trees ?? []).filter(value => !value.exists
          && /^node_modules\/@aily-project\/lib-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.relative)).map(value => value.relative) } : {}),
      ...(record.request.localSource ? { ownedPaths: (result.trees ?? []).filter(value => value.relative === `local-libraries/${record.request.localSource.packageName}`)
        .map(value => ({ path: value.relative, exists: value.exists, ...(value.exists ? { hash: value.hash } : {}) })) } : {}),
      ...(coderChange && result.status === 'completed' ? { beforeHashes: inputHashes(record.before) } : {}),
      hashes: inputHashes(exact ? expected : actual) };
  }
}

function isCoderHistoryRequest(request) {
  return request?.historyTracking === 'coder-install' || request?.historyTracking === 'coder-remove';
}

module.exports = { isCoderHistoryRequest, LibraryEnvironmentJournal, librarySubmission, logicalRoot, tree };
