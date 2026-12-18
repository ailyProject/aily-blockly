const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { captureCoderSourceVersion, withCoderSourceWrite } = require('../../electron/coder-source-access');

test('source revisions bind the open volume even when Windows lstat reports zero', t => {
  const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aily-source-volume-')));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const file = 'main.cpp', source = path.join(project, file), bytes = Buffer.from('int count = 1;');
  fs.writeFileSync(source, bytes);
  const fd = fs.openSync(source, 'r');
  let opened;
  try { opened = fs.fstatSync(fd, { bigint: true }); }
  finally { fs.closeSync(fd); }
  const named = fs.lstatSync(source, { bigint: true });
  t.diagnostic(`${process.platform} Electron ${process.versions.electron ?? 'n/a'} lstat.dev=${named.dev} fstat.dev=${opened.dev}`);
  const identity = [opened.dev, opened.ino, opened.birthtimeNs, opened.ctimeNs, opened.mtimeNs, opened.size].join(':');
  const expected = createHash('sha256').update(identity).update(bytes).digest('hex');
  const capture = () => captureCoderSourceVersion(project, file);
  assert.deepEqual(capture(), { ok: true, version: expected });

  const lstat = fs.lstatSync;
  let device = 0n;
  t.mock.method(fs, 'lstatSync', (name, options) => {
    const stat = lstat(name, options);
    if (name === source) stat.dev = device;
    return stat;
  });
  if (process.platform === 'win32') assert.deepEqual(capture(), { ok: true, version: expected });
  else if (opened.dev !== 0n) assert.equal(capture().code, 'CODER_SOURCE_VERSION_CONFLICT');
  device = opened.dev + 1n;
  assert.equal(capture().code, 'CODER_SOURCE_VERSION_CONFLICT');
  device = named.dev;
  const fstat = fs.fstatSync;
  let reads = 0;
  t.mock.method(fs, 'fstatSync', (handle, options) => {
    const stat = fstat(handle, options);
    if (stat.ino === opened.ino && ++reads === 2) stat.dev += 1n;
    return stat;
  });
  assert.equal(capture().code, 'CODER_SOURCE_VERSION_CONFLICT');
});

test('versions existing project sources and rejects reassignment, aliases and inaccessible trees', async t => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aily-coder-source-')));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const file = 'sketch/src/main.cpp', source = path.join(project, file);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'int value = 1;');
  const first = captureCoderSourceVersion(project, file);
  assert.equal(first.ok, true);
  assert.match(first.version, /^[a-f0-9]{64}$/);

  for (const invalid of [source, '../main.cpp', 'sketch/src/../main.cpp', 'sketch\\src\\main.cpp', '.build/main.cpp', 'node_modules/test/main.cpp', 'package.json'])
    assert.equal(captureCoderSourceVersion(project, invalid).ok, false, invalid);

  fs.linkSync(source, path.join(project, 'shared.cpp'));
  assert.equal(captureCoderSourceVersion(project, file).code, 'CODER_SOURCE_PATH_INVALID');
  fs.unlinkSync(path.join(project, 'shared.cpp'));
  if (process.platform !== 'win32') {
    fs.symlinkSync('sketch/src', path.join(project, 'aliased'));
    assert.equal(captureCoderSourceVersion(project, 'aliased/main.cpp').ok, false);
    fs.symlinkSync(file, path.join(project, 'aliased.cpp'));
    assert.equal(captureCoderSourceVersion(project, 'aliased.cpp').ok, false);
  }
  fs.writeFileSync(source, 'int value = 2;');
  assert.notEqual(captureCoderSourceVersion(project, file).version, first.version);
  const stale = await withCoderSourceWrite(project, file, first.version, () => {}, () => assert.fail('stale edit sent'));
  assert.equal(stale.code, 'CODER_SOURCE_VERSION_CONFLICT');
  assert.equal(stale.commandDispatched, false);
  const latest = captureCoderSourceVersion(project, file).version;
  const success = await withCoderSourceWrite(project, file, latest, () => {}, (current, settle) => {
    current();
    assert.ok(fs.existsSync(path.join(project, '.aily/project-files.write.lock')));
    settle({ ok: true });
  });
  assert.equal(success.ok, true);
  assert.equal(fs.existsSync(path.join(project, '.aily/project-files.write.lock')), false);
  assert.equal(fs.readFileSync(source, 'utf8'), 'int value = 2;');
});
