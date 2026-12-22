const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { createProjectFileAccess } = require('./project-file-access');
const { openProjectSyncStorage } = require('./project-sync-storage');
const { digest, fault } = require('./library-dependency-conflicts');

const MAX_LOCAL_SOURCE_FILES = 4096;
const MAX_LOCAL_SOURCE_BYTES = 256 * 1024 * 1024;
const sourcePrefix = 'local-libraries/@aily-project/';
const packageName = /^lib-[A-Za-z0-9][A-Za-z0-9._-]*$/;
const unsafeName = /[\x00-\x1f<>:"\\|?*]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const forbiddenDirectories = new Set(['.aily', '.git', 'node_modules']);
const windows = process.platform === 'win32';
const pathKey = value => windows ? value.toLowerCase() : value;
const invalid = message => fault('LIBRARY_ENVIRONMENT_INVALID', message);
const conflict = () => fault('LIBRARY_DEPENDENCY_INPUT_CHANGED', 'A local library source changed after its History checkpoint.');
const recoveryConflict = relative => fault('LIBRARY_HISTORY_RECOVERY_CONFLICT',
  `A project input changed outside the interrupted History operation: ${relative}.`);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = value => typeof value === 'string' && value.length === 71 && /^sha256:[0-9a-f]{64}$/.test(value);
const modeMask = windows ? 0o200 : 0o777;
const validSource = (value, mode) => value === null ? mode === null
  : hash(value) && Number.isInteger(mode) && mode >= 0 && mode <= 0o777;
const entryMatches = (entry, hash, mode) => hash === null ? !entry
  : entry?.hash === hash && (entry.mode & modeMask) === (mode & modeMask);

function canonical(value) {
  return record(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
}

function historyEnvironmentDigest({ version, requestId, files, localSources }) {
  const references = Object.fromEntries(Object.entries(files).map(([name, field]) => [name,
    { expectedHash: field.expectedHash, contentHash: field.content === null ? null : digest(field.content) }]));
  return digest(JSON.stringify(canonical({ version, requestId, files: references, localSources })));
}

function targetsLocalPackage(root, directory, spec) {
  if (typeof spec !== 'string') return false;
  const value = spec.trim();
  if (!/^(?:file|link):/.test(value)) return false;
  try {
    const target = value.startsWith('file://') ? fileURLToPath(value)
      : decodeURIComponent(value.slice(5)).replace(/\\/g, '/');
    return !target.includes('\0') && path.relative(path.join(root, directory), path.resolve(root, target)) === '';
  } catch { return false; }
}

// Only new canonical dependencies and sources owned by this History step must
// load. An unrelated missing library can still be repaired or removed later.
function historyRuntimeLibraries(root, request, previous, target, preflight = false) {
  if (request.operation !== 'history-environment' || request.programRef?.request?.operation !== 'history_restore') return {};
  const supplied = new Set(Object.keys(request.localSources || {}).map(file => file.split('/').slice(0, 3).join('/')));
  const required = [];
  for (const [name, spec] of Object.entries(target)) {
    const directory = `local-libraries/${name}`;
    if (!directory.startsWith(sourcePrefix) || !packageName.test(directory.slice(sourcePrefix.length))
      || !targetsLocalPackage(root, directory, spec)
      || (!supplied.has(directory) && targetsLocalPackage(root, directory, previous[name]))) continue;
    // Older agents may create the sources only after the program is committed.
    // Reject before installing a dangling link or starting a dependency journal.
    if (preflight && !supplied.has(directory)) {
      for (const file of ['package.json', 'toolbox.json', 'block.json', 'generator.js']) {
        if (!fs.statSync(path.join(root, directory, file), { throwIfNoEntry: false })?.isFile()) {
          throw invalid(`Cannot restore ${name}: ${file} is missing from the local library. Update the History client and retry.`);
        }
      }
    }
    required.push(name);
  }
  return required.length ? { historyRuntimeLibraries: required } : {};
}

function readParent(access, relative, create = false) {
  let parent = access.root;
  for (const segment of relative.split('/').slice(0, -1)) {
    parent = path.join(parent, segment);
    try { access.checkDirectory(parent); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create) return false;
      try { fs.mkdirSync(parent); } catch (creation) { if (creation.code !== 'EEXIST') throw creation; }
      access.checkDirectory(parent);
    }
  }
  return true;
}

function assertSourceInput(access, entry) {
  let bytes = null, stat;
  if (readParent(access, entry.relative)) {
    bytes = access.readRegular(entry.target);
    if (bytes !== null) stat = fs.lstatSync(entry.target, { throwIfNoEntry: false });
  }
  if ((bytes === null ? null : digest(bytes)) !== entry.expectedHash
    || bytes !== null && (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1
      || (stat.mode & modeMask) !== (entry.expectedMode & modeMask))) throw conflict();
}

/** Validate every owned path and blob before reserving a writable environment. */
async function prepareHistoryLocalSources(root, sources, dependencies, assertCurrent) {
  if (!record(sources)) throw invalid('Invalid local library source plan.');
  const fields = Object.entries(sources);
  if (fields.length === 0 || fields.length > MAX_LOCAL_SOURCE_FILES) throw invalid('Invalid local library source count.');
  const directories = new Map(), paths = new Set(), access = createProjectFileAccess(root, root);
  const entries = fields.map(([relative, field]) => {
    const parts = relative.split('/');
    const name = parts[2], directory = sourcePrefix + name;
    if (!relative.startsWith(sourcePrefix) || parts.length < 4 || parts.length > 64 || relative.length > 4096
      || !packageName.test(name) || parts.some(part => !part || part === '.' || part === '..' || part.length > 255 || unsafeName.test(part))
      || parts.slice(3).some(part => forbiddenDirectories.has(part.toLowerCase()))
      || !targetsLocalPackage(root, directory, dependencies[`@aily-project/${name}`])) {
      throw invalid('A History source path is outside the target canonical local library.');
    }
    if (!record(field) || Object.keys(field).sort().join(',') !== 'contentHash,expectedHash,expectedMode,mode'
      || !validSource(field.expectedHash, field.expectedMode) || !validSource(field.contentHash, field.mode)
      || paths.has(pathKey(relative))) throw invalid('Invalid or duplicate local library source binding.');
    paths.add(pathKey(relative));
    directories.set(directory, `node_modules/@aily-project/${name}`);
    return { ...field, relative, target: path.join(root, relative) };
  });
  for (const entry of entries) {
    const parts = entry.relative.split('/');
    if (parts.some((_, index) => index >= 4 && paths.has(pathKey(parts.slice(0, index).join('/'))))) {
      throw invalid('A History source file overlaps another source parent.');
    }
    assertCurrent();
    assertSourceInput(access, entry);
  }
  for (const installed of directories.values()) readParent(access, installed);

  const storage = await openProjectSyncStorage(root, assertCurrent);
  let bytes = 0;
  for (const entry of entries) {
    const content = entry.contentHash === null ? null : storage.readHistoryObjectBytes(entry.contentHash);
    if ((content === null ? null : digest(content)) !== entry.contentHash) throw invalid('A local library History object is missing or changed.');
    bytes += content?.length ?? 0;
    if (bytes > MAX_LOCAL_SOURCE_BYTES) throw invalid('The local library History source plan is too large.');
    entry.content = content;
  }
  const canonicalSources = [...directories.keys()];
  return { access, entries, canonicalSources, locations: [...canonicalSources, ...directories.values()] };
}

const replacementPath = (folder, relative, stage) => path.join(folder, `history-source-${stage}-${digest(relative).slice(7)}`);

function materializeHistoryLocalSources(plan, recoveryFolder, assertCurrent, stage = 'applied') {
  const { access, entries } = plan;
  // Recheck the complete set after the environment copied its rollback trees.
  access.checkDirectory(recoveryFolder);
  for (const entry of entries) assertSourceInput(access, entry);
  for (const entry of entries) {
    assertCurrent();
    assertSourceInput(access, entry);
    if (entry.content === null) {
      if (entry.expectedHash !== null) fs.renameSync(entry.target, path.join(recoveryFolder, `history-source-removed-${randomUUID()}`));
      continue;
    }
    const temporary = path.join(recoveryFolder, `history-source-${randomUUID()}.tmp`);
    try {
      const descriptor = fs.openSync(temporary, 'wx', 0o600);
      try {
        fs.writeFileSync(descriptor, entry.content);
        fs.fchmodSync(descriptor, entry.mode);
        fs.fsyncSync(descriptor);
      } finally { fs.closeSync(descriptor); }
      readParent(access, entry.relative, true);
      assertCurrent();
      assertSourceInput(access, entry);
      if (windows && entry.expectedHash !== null && !(entry.expectedMode & modeMask)) {
        // The old Windows read-only file cannot be replaced in a single rename.
        fs.renameSync(entry.target, replacementPath(recoveryFolder, entry.relative, stage));
      }
      fs.renameSync(temporary, entry.target);
    } finally { fs.rmSync(temporary, { force: true }); }
  }
}

function verifyHistoryLocalSources({ access, entries }) {
  for (const entry of entries) assertSourceInput(access, { ...entry, expectedHash: entry.contentHash, expectedMode: entry.mode });
}

function historySourceRoots(sources) {
  const roots = new Map();
  for (const [relative, fields] of Object.entries(sources)) {
    const parts = relative.split('/'), root = parts.slice(0, 3).join('/'), file = parts.slice(3).join('/');
    if (!root.startsWith(sourcePrefix) || !packageName.test(parts[2]) || !file
      || parts.some(part => !part || unsafeName.test(part)) || !validSource(fields?.expectedHash, fields?.expectedMode)
      || !validSource(fields?.contentHash, fields?.mode)) throw recoveryConflict(relative);
    let files = roots.get(root);
    if (!files) roots.set(root, files = new Map());
    files.set(file, fields);
  }
  return roots;
}

function parkedHistorySourceMatches(access, folder, relative, { hash, mode }, stage) {
  if (!hash || !windows || mode & modeMask) return false;
  const file = replacementPath(folder, relative, stage), bytes = access.readRegular(file);
  if (!bytes || digest(bytes) !== hash) return false;
  return (fs.lstatSync(file).mode & modeMask) === (mode & modeMask);
}

/** An interrupted operation can only have written its admitted bytes. Match
 * each path against its two known values, including files outside the write set
 * whose only possible value is the exact archived one. */
function planHistorySourceRollback(access, relative, changes, original, active, archive, folder, directoryMode) {
  const before = new Map(original.map(entry => [entry.relative, entry]));
  const current = new Map(active.map(entry => [entry.relative, entry]));
  const possibleDirectories = new Set();
  for (const [name, change] of changes) {
    if (!entryMatches(before.get(name), change.expectedHash, change.expectedMode)) throw recoveryConflict(`${relative}/${name}`);
    if (change.contentHash === null) continue;
    const parts = name.split('/');
    for (let index = 0; index < parts.length; index++) possibleDirectories.add(parts.slice(0, index).join('/'));
  }

  const entries = [], prune = [];
  for (const name of new Set([...before.keys(), ...current.keys()])) {
    const pathInProject = name ? `${relative}/${name}` : relative;
    const prior = before.get(name), actual = current.get(name), change = changes.get(name);
    if (prior?.directory || actual?.directory) {
      if (prior?.directory && actual?.directory && (prior.mode & modeMask) === (actual.mode & modeMask)) continue;
      if (!prior && actual?.directory && possibleDirectories.has(name) && (actual.mode & modeMask) === (directoryMode & modeMask)) {
        if (fs.lstatSync(path.join(access.root, pathInProject, '.git'), { throwIfNoEntry: false })) throw recoveryConflict(pathInProject);
        prune.push(pathInProject); continue;
      }
      throw recoveryConflict(pathInProject);
    }
    if (entryMatches(actual, prior?.hash ?? null, prior?.mode)) continue;
    if (!change) throw recoveryConflict(pathInProject);
    const parked = !actual && (
      parkedHistorySourceMatches(access, folder, pathInProject, { hash: prior?.hash, mode: prior?.mode }, 'applied')
      || parkedHistorySourceMatches(access, folder, pathInProject, { hash: change.contentHash, mode: change.mode }, 'rolled-back'));
    if (!entryMatches(actual, change.contentHash, change.mode) && !parked) throw recoveryConflict(pathInProject);
    const target = path.join(access.root, pathInProject);
    if (actual && fs.lstatSync(target).nlink !== 1) throw recoveryConflict(pathInProject);
    entries.push({ relative: pathInProject, target,
      expectedHash: actual?.hash ?? null, expectedMode: actual?.mode ?? null,
      contentHash: prior?.hash ?? null, mode: prior?.mode ?? null,
      ...(prior ? { archive: path.join(archive, name) } : {}) });
  }
  return { access, entries, prune: prune.sort((left, right) => right.length - left.length) };
}

function restoreHistorySourcePlan(plan, folder, assertCurrent) {
  const entries = plan.entries.map(entry => {
    const content = entry.archive ? plan.access.readRegular(entry.archive) : null;
    if ((content === null ? null : digest(content)) !== entry.contentHash) throw recoveryConflict(entry.relative);
    return { ...entry, content };
  });
  materializeHistoryLocalSources({ access: plan.access, entries }, folder, assertCurrent, 'rolled-back');
  for (const relative of plan.prune) {
    assertCurrent();
    const directory = path.join(plan.access.root, relative);
    plan.access.checkDirectory(directory);
    try { fs.rmdirSync(directory); }
    catch (error) { if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') throw recoveryConflict(relative); throw error; }
  }
}

module.exports = { historyEnvironmentDigest, historyRuntimeLibraries, prepareHistoryLocalSources, materializeHistoryLocalSources, verifyHistoryLocalSources,
  historySourceRoots, planHistorySourceRollback, restoreHistorySourcePlan, recoveryConflict };
