'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { acquireProjectFileLock, createProjectFileAccess, projectFileGuard } = require('./project-file-access');

const maxBytes = 256 * 1024;
const fail = (code, message) => Object.assign(new Error(message), { code });
const refusal = error => ({ ok: false, code: error.code || 'CODER_SOURCE_UNAVAILABLE', message: error.message, commandDispatched: false });

function sourceAccess(project, file) {
  if (typeof project !== 'string' || !path.isAbsolute(project) || typeof file !== 'string' || file.length > 1024
    || !/\.(?:ino|c|cc|cpp|cxx|h|hh|hpp|hxx)$/i.test(file)
    || file.split('/').some(part => !part || part.startsWith('.') || /[\\:\u0000-\u001f]/.test(part) || part.toLowerCase() === 'node_modules')) {
    throw fail('CODER_SOURCE_PATH_INVALID', 'Specify an existing project-relative source file.');
  }
  const root = fs.realpathSync.native(project);
  const access = createProjectFileAccess(root, project);
  const parts = file.split('/');
  const source = path.join(root, ...parts);
  const checkPath = (create = false) => {
    access.checkRoot();
    let directory = root;
    for (const part of parts.slice(0, -1)) {
      directory = path.join(directory, part);
      if (create) {
        try { fs.mkdirSync(directory); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      access.checkDirectory(directory);
    }
  };
  // Windows Electron may omit the volume in lstat. Bind the open handle
  // to the physical project volume in that case and always version by handle.
  const matchesFile = (named, handle) => named.isFile() && !named.isSymbolicLink()
    && named.ino === handle.ino && named.birthtimeNs === handle.birthtimeNs
    && (named.dev === handle.dev || (process.platform === 'win32' && named.dev === 0n
      && String(handle.dev) === access.attachment?.identity.dev));
  const snapshot = (allowMissing = false) => {
    let before;
    try {
      checkPath();
      before = fs.lstatSync(source, { bigint: true });
    } catch (error) {
      if (!allowMissing || error.code !== 'ENOENT') throw error;
      access.checkRoot();
      return { bytes: null, version: 'missing', mode: 0o644 };
    }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n)
      throw fail('CODER_SOURCE_PATH_INVALID', 'Only regular, unlinked source files are allowed.');
    if (before.size > BigInt(maxBytes)) throw fail('CODER_SOURCE_TOO_LARGE', 'The source exceeds the supported size.');
    const fd = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const read = fs.fstatSync(fd, { bigint: true });
      const unchanged = stat => matchesFile(stat, read) && stat.nlink === 1n && stat.size === read.size
        && stat.ctimeNs === read.ctimeNs && stat.mtimeNs === read.mtimeNs;
      if (!read.isFile() || read.nlink !== 1n || !unchanged(before))
        throw fail('CODER_SOURCE_VERSION_CONFLICT', 'The source changed on disk.');
      const bytes = Buffer.alloc(Number(before.size));
      const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
      checkPath();
      const after = fs.lstatSync(source, { bigint: true });
      const end = fs.fstatSync(fd, { bigint: true });
      if (length !== bytes.length || end.dev !== read.dev || !unchanged(end) || !unchanged(after))
        throw fail('CODER_SOURCE_VERSION_CONFLICT', 'The source changed on disk.');
      const expected = [read.dev, read.ino, read.birthtimeNs, read.ctimeNs, read.mtimeNs, read.size].join(':');
      return { bytes, version: createHash('sha256').update(expected).update(bytes).digest('hex'), mode: Number(before.mode & 0o777n) };
    } finally { fs.closeSync(fd); }
  };
  return { access, source, snapshot, checkPath, matchesFile, version: () => snapshot().version };
}

function captureCoderSourceVersion(project, file) {
  try { return { ok: true, version: sourceAccess(project, file).version() }; }
  catch (error) { return refusal(error); }
}

async function withCoderSourceWrite(project, file, expectedVersion, assertCurrent, send) {
  let lock;
  try {
    const current = projectFileGuard(assertCurrent);
    current();
    const { access, version } = sourceAccess(project, file);
    lock = await acquireProjectFileLock(access, current, 2500);
    const assertVersion = () => {
      current();
      lock.assertOwned();
      if (version() !== expectedVersion) throw fail('CODER_SOURCE_VERSION_CONFLICT', 'The source changed on disk. Read it again before editing.');
    };
    assertVersion();
    return await new Promise((resolve, reject) => {
      if (send(assertVersion, resolve) !== undefined) reject(fail('CODER_SOURCE_REQUEST_INVALID', 'The editor request must settle explicitly.'));
    });
  } catch (error) { return refusal(error); }
  finally { lock?.release(); }
}

module.exports = { maxBytes, sourceAccess, captureCoderSourceVersion, withCoderSourceWrite };
