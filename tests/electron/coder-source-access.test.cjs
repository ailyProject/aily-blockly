const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { captureCoderSourceVersion, withCoderSourceWrite } = require('../../electron/coder-source-access');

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
