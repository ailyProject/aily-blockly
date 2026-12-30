const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { posix: path, resolve } = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { setImmediate: flush } = require('node:timers/promises');
const { transformSync } = require('esbuild');

const file = resolve(__dirname, '../../src/app/services/domains/dependencies/local-library-sync.service.ts');
const { code } = transformSync(fs.readFileSync(file, 'utf8'), {
  loader: 'ts', format: 'cjs', target: 'es2022', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
});
const name = '@aily-project/lib-sync', project = '/project', other = '/other';
const source = root => `/external${root}`;
const target = root => path.join(root, 'local-libraries', name);

function fixture() {
  const module = { exports: {} }, polls = new Set(), timers = new Set(), calls = [];
  const contents = new Map([project, other].flatMap(root => [[source(root), 'initial'], [target(root), 'initial']]));

  const files = {
    readdirSync: () => ['generator.js'],
    lstatSync: () => ({ _isFile: true }),
    fileContentDigestSync: file => crypto.createHash('sha256').update(contents.get(path.dirname(file))).digest('hex'),
    renameSync(from, to) {
      assert.ok(contents.has(from));
      assert.equal(contents.has(to), false);
      contents.set(to, contents.get(from));
      contents.delete(from);
    },
    rmSync: folder => contents.delete(folder),
  };

  const commands = {
    async createDirectory() {},
    async copyItem(src, dest) {
      assert.ok(dest.startsWith(target(src.slice('/external'.length)) + '.incoming-'));
      calls.push(['stage', src]);
      contents.set(dest, contents.get(src));
    },
  };
  const electron = {
    exists: file => contents.has(file) || [project, other].some(root => file === root || file === path.join(root, 'package.json')),
    pathJoin: path.join,
    readFile: file => JSON.stringify({ ailyLocalLibrarySources: { [name]: source(path.dirname(file)) } }),
  };
  vm.runInNewContext(code, {
    module, exports: module.exports, console, crypto,
    require: id => ({
      '@angular/core': { Injectable: () => subject => subject },
      '@shared/public-api': { isAilyLibraryPackageName: value => value === name },
    })[id],
    window: { path, fs: files },
    setInterval: callback => { polls.add(callback); return callback; },
    clearInterval: callback => polls.delete(callback),
    setTimeout: callback => { timers.add(callback); return callback; },
    clearTimeout: callback => timers.delete(callback),
  });
  const service = new module.exports.LocalLibrarySyncService(electron, commands);
  const tick = async () => {
    for (const poll of [...polls]) poll();
    for (const timer of [...timers]) { timers.delete(timer); timer(); }
    await flush();
  };
  return { service, commands, calls, contents, tick, polls };
}

test('manual import waits for an in-flight staged copy without publishing the stale destination', async () => {
  const { service, commands, calls, contents, tick, polls } = fixture();
  const pending = Promise.withResolvers(), copy = commands.copyItem;
  commands.copyItem = async (src, dest) => { await pending.promise; await copy(src, dest); };
  contents.set(target(project), 'older copy');

  const initial = service.start(project);
  const importing = service.withManualImport(project, source(project), () => true, async () => {
    assert.equal(contents.get(target(project)), 'older copy');
    calls.push('manual');
    contents.set(target(project), contents.get(source(project)));
  });

  await flush();
  assert.deepEqual(calls, []);
  await assert.rejects(service.withManualImport(project, source(project), () => true, async () => calls.push('duplicate')));
  pending.resolve();
  await Promise.all([initial, importing]);
  await tick();
  assert.deepEqual(calls, [['stage', source(project)], 'manual']);
  assert.equal(polls.size, 1);

  contents.set(source(project), 'later source edit');
  await tick();
  assert.equal(contents.get(target(project)), 'later source edit');
  assert.equal(contents.size, 4);
});

test('a source edit during manual import is picked up as soon as monitoring resumes', async () => {
  const { service, contents, calls, tick } = fixture();
  await service.withManualImport(project, source(project), () => true, async () => {
    contents.set(source(project), 'edited while rebuilding');
  });
  await flush();
  await tick();
  assert.deepEqual(calls, [['stage', source(project)]]);
  assert.equal(contents.get(target(project)), contents.get(source(project)));
  assert.equal(contents.size, 4);
});

test('an import failure returns the original error and resumes the existing project watcher', async () => {
  const { service, contents, calls, tick, polls } = fixture();
  service.start(project);
  const error = new Error('dependency change failed');
  await assert.rejects(service.withManualImport(project, source(project), () => true, async () => {
    assert.equal(polls.size, 0);
    throw error;
  }), e => e === error);
  contents.set(source(project), 'edited after failure');
  await tick();
  assert.deepEqual(calls, [['stage', source(project)]]);
  assert.equal(contents.get(target(project)), contents.get(source(project)));
  assert.equal(contents.size, 4);
});

test('switching projects while a copy is pending cancels the old import and preserves the new watcher', async () => {
  const { service, commands, calls, contents, tick, polls } = fixture();
  const pending = Promise.withResolvers(), copy = commands.copyItem;
  commands.copyItem = async (src, dest) => { await pending.promise; await copy(src, dest); };
  contents.set(source(project), 'original project edit');
  service.start(project);
  await flush();
  const importing = service.withManualImport(project, source(project), () => true, async () => calls.push('stale import'));
  service.start(other);
  pending.resolve();
  await importing;
  assert.equal(polls.size, 1);
  contents.set(source(other), 'new project edit');
  await tick();
  assert.deepEqual(calls, [
    ['stage', source(project)], ['stage', source(other)],
  ]);
  assert.equal(contents.get(target(project)), 'initial');
  assert.equal(contents.get(target(other)), 'new project edit');
  assert.equal(contents.size, 4);
});
