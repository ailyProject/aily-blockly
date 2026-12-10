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
  const checkPath = () => {
    access.checkRoot();
    let directory = root;
    for (const part of parts.slice(0, -1)) {
      directory = path.join(directory, part);
      access.checkDirectory(directory);
    }
  };
  const describe = stat => [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join(':');
  const version = () => {
    checkPath();
    const before = fs.lstatSync(source, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n)
      throw fail('CODER_SOURCE_PATH_INVALID', 'Only regular, unlinked source files are allowed.');
    if (before.size > BigInt(maxBytes)) throw fail('CODER_SOURCE_TOO_LARGE', 'The source exceeds the supported size.');
    const fd = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const expected = describe(before);
    try {
      const read = fs.fstatSync(fd, { bigint: true });
      if (!read.isFile() || read.nlink !== 1n || describe(read) !== expected)
        throw fail('CODER_SOURCE_VERSION_CONFLICT', 'The source changed on disk.');
      const bytes = Buffer.alloc(Number(before.size));
      const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
      checkPath();
      const after = fs.lstatSync(source, { bigint: true });
      if (length !== bytes.length || describe(fs.fstatSync(fd, { bigint: true })) !== expected
        || !after.isFile() || after.nlink !== 1n || describe(after) !== expected)
        throw fail('CODER_SOURCE_VERSION_CONFLICT', 'The source changed on disk.');
      return createHash('sha256').update(expected).update(bytes).digest('hex');
    } finally { fs.closeSync(fd); }
  };
  return { access, version };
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

module.exports = { captureCoderSourceVersion, withCoderSourceWrite };
