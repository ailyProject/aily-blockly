const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { posix: path, resolve } = require('node:path');
const vm = require('node:vm');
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
  const module = { exports: {} }, polls = new Set(), timers = new Set(), calls = [], times = new Map();
  const commands = {
    async removeItem(dest) { calls.push(['remove', dest]); },
    async createDirectory() {},
    async copyItem(src, dest) { calls.push(['copy', src, dest]); },
  };
  const electron = {
    exists: () => true, pathJoin: path.join,
    readFile: file => JSON.stringify({ ailyLocalLibrarySources: { [name]: source(path.dirname(file)) } }),
  };
  vm.runInNewContext(code, {
    module, exports: module.exports, console,
    require: id => ({
      '@angular/core': { Injectable: () => subject => subject },
      '@shared/public-api': { isAilyLibraryPackageName: value => value === name },
    })[id],
    window: { path, fs: { readdirSync: () => ['generator.js'],
      statSync: file => ({ size: 42, mtime: times.get(path.dirname(file)) || 'initial' }) } },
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
  return { service, commands, calls, times, tick, polls };
}

test('manual import waits for both halves of an in-flight sync and skips the freshly copied destination', async () => {
  const { service, commands, calls, times, tick, polls } = fixture();
  const remove = Promise.withResolvers(), copy = Promise.withResolvers();
  commands.removeItem = () => { calls.push('remove'); return remove.promise; };
  commands.copyItem = () => { calls.push('copy'); return copy.promise; };
  times.set(target(project), 'older copy');
  service.start(project);
  const importing = service.withManualImport(project, source(project), () => true, async () => {
    calls.push('manual');
    times.set(target(project), 'new copy with different mtime');
  });
  await flush();
  assert.deepEqual(calls, ['remove']);
  await assert.rejects(service.withManualImport(project, source(project), () => true, async () => calls.push('duplicate')));
  remove.resolve();
  await flush();
  assert.deepEqual(calls, ['remove', 'copy']);
  copy.resolve();
  await importing;
  await tick();
  assert.deepEqual(calls, ['remove', 'copy', 'manual']);
  assert.equal(polls.size, 1);
  times.set(source(project), 'later source edit');
  await tick();
  assert.deepEqual(calls, ['remove', 'copy', 'manual', 'remove', 'copy']);
});

test('a source edit during manual import is picked up as soon as monitoring resumes', async () => {
  const { service, times, calls, tick } = fixture();
  await service.withManualImport(project, source(project), () => true, async () => {
    times.set(source(project), 'edited while rebuilding');
  });
  await flush();
  await tick();
  assert.deepEqual(calls, [['remove', target(project)], ['copy', source(project), target(project)]]);
});

test('an import failure returns the original error and resumes the existing project watcher', async () => {
  const { service, times, calls, tick, polls } = fixture();
  service.start(project);
  const error = new Error('dependency change failed');
  await assert.rejects(service.withManualImport(project, source(project), () => true, async () => {
    assert.equal(polls.size, 0);
    throw error;
  }), e => e === error);
  times.set(source(project), 'edited after failure');
  await tick();
  assert.deepEqual(calls, [['remove', target(project)], ['copy', source(project), target(project)]]);
});

test('switching projects while a copy is pending cancels the old import and preserves the new watcher', async () => {
  const { service, commands, calls, times, tick, polls } = fixture();
  const pending = Promise.withResolvers(), copy = commands.copyItem;
  commands.copyItem = async (src, dest) => { await pending.promise; await copy(src, dest); };
  times.set(source(project), 'original project edit');
  service.start(project);
  await flush();
  const importing = service.withManualImport(project, source(project), () => true, async () => calls.push('stale import'));
  service.start(other);
  pending.resolve();
  await importing;
  assert.equal(polls.size, 1);
  times.set(source(other), 'new project edit');
  await tick();
  assert.deepEqual(calls, [
    ['remove', target(project)], ['copy', source(project), target(project)],
    ['remove', target(other)], ['copy', source(other), target(other)],
  ]);
});
