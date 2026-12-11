const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const tar = require('tar');
const { LibraryDependencies } = require('../../electron/library-dependencies');
const { LibraryDependencySessions } = require('../../electron/library-dependency-sessions');

const board = '@aily-project/board-isolation-fixture';
const healthy = '@aily-project/lib-isolation-healthy';
const missing = '@aily-project/lib-isolation-first';
const unavailable = '@aily-project/lib-isolation-second';

async function fixture(t, dependencies, optionalDependencies) {
  const parent = path.resolve('tests/test-results/blockly-library-isolation');
  fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'case-'));
  const root = path.join(directory, 'project');
  fs.mkdirSync(root);

  const hits = [];
  const published = new Map();
  const missingArchives = new Set();
  const server = http.createServer((request, response) => {
    const pathname = decodeURIComponent(request.url).replace(/^\//, '');
    hits.push(pathname);
    response.setHeader('Cache-Control', 'no-store');
    const archive = pathname.startsWith('archive/') ? pathname.slice('archive/'.length) : undefined;
    if (archive) {
      const files = [...published.values()].flatMap(versions => [...versions.values()]);
      const item = files.find(entry => entry.archiveId === archive);
      if (item && !missingArchives.has(item.manifest.name)) return response.end(item.bytes);
    } else {
      const files = published.get(pathname);
      if (files?.size) {
        response.setHeader('Content-Type', 'application/json');
        return response.end(JSON.stringify({ name: pathname,
          'dist-tags': { latest: [...files.keys()].at(-1) },
          versions: Object.fromEntries([...files].map(([version, file]) => [version, {
            ...file.manifest, dist: { tarball: `${registry}/archive/${file.archiveId}` },
          }])) }));
      }
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const registry = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const options = { registry, '@aily-project:registry': registry, preferOnline: true, fetchRetries: 0, cache: path.join(directory, 'npm-cache') };
  const sessions = new LibraryDependencySessions(new LibraryDependencies());
  const manifest = { name: 'blockly-library-isolation', version: '1.0.0', dependencies,
    ...(optionalDependencies ? { optionalDependencies } : {}) };
  const sources = {
    'package.json': JSON.stringify(manifest, null, 4) + '\n',
    'package-lock.json': JSON.stringify({ name: manifest.name, version: manifest.version, lockfileVersion: 3, packages: { '': manifest } }) + '\n',
    'project.abi': '{"blocks":{"languageVersion":0,"blocks":[]}}\n',
    'project.abs': '// leave source untouched\n',
  };
  for (const [file, content] of Object.entries(sources)) fs.writeFileSync(path.join(root, file), content);

  async function publish(name, version, dependencies, { badSource = false, withSource = false } = {}) {
    const manifest = { name, version, ...(dependencies ? { dependencies } : {}) };
    const packageDirectory = fs.mkdtempSync(path.join(directory, 'package-'));
    fs.mkdirSync(path.join(packageDirectory, 'package'));
    fs.writeFileSync(path.join(packageDirectory, 'package/package.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(packageDirectory, 'package/fixture.txt'), `${name}@${version}`);
    if (badSource) fs.writeFileSync(path.join(packageDirectory, 'package/src.7z'), 'not a 7z archive');
    if (withSource) {
      const sourceDirectory = path.join(packageDirectory, 'source');
      fs.mkdirSync(sourceDirectory);
      fs.writeFileSync(path.join(sourceDirectory, 'fixture.h'), '#pragma once\n');
      const compressor = process.env.AILY_7ZA_PATH
        || path.resolve('child', process.platform === 'win32' ? '7za.exe' : '7zz');
      execFileSync(compressor, ['a', '-t7z', path.join(packageDirectory, 'package/src.7z'), 'fixture.h'],
        { cwd: sourceDirectory, stdio: 'ignore' });
    }
    const archiveId = `${name.split('/')[1]}-${version}.tgz`;
    const file = path.join(packageDirectory, archiveId);
    await tar.c({ cwd: packageDirectory, file, gzip: true }, ['package']);
    if (!published.has(name)) published.set(name, new Map());
    published.get(name).set(version, { manifest, archiveId, bytes: fs.readFileSync(file) });
  }

  return { root, hits, missingArchives, publish,
    reconcile: () => sessions.run('reconcile', root, { options }),
    isolate: (retry) => sessions.run('reconcileBlocklyLibraries', root, { options, ...(retry ? { retry } : {}) }),
    change: (change) => sessions.run('reconcileBlocklyLibraries', root, { options, change }),
    mutate: async (action, packages) => {
      const requestId = `env1-${randomUUID()}`;
      await sessions.run('mutate', root, { action, packages, options, requestId, expiresAt: Date.now() + 90_000 });
      return sessions.run('observeEnvironment', root, { requestId });
    },
    failures: () => sessions.run('getBlocklyLibraryInstallFailures', root),
    read: (file) => fs.readFileSync(path.join(root, file)),
    installed: (name) => fs.existsSync(path.join(root, 'node_modules', name, 'fixture.txt')),
    assertPreserved() {
      for (const [file, content] of Object.entries(sources)) assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), content);
    },
  };
}

test('real npm keeps independent cold dependencies and retries just the chosen pinned library', async t => {
  const f = await fixture(t, { [board]: '1.0.0', [healthy]: '1.0.0', [missing]: '1.2.0', [unavailable]: '1.0.0' });
  await f.publish(board, '1.0.0');
  await f.publish(healthy, '1.0.0');
  await f.publish(missing, '1.0.0');
  await assert.rejects(f.reconcile(), /No matching version|404 Not Found/);
  assert.equal(f.installed(healthy), false);

  const partial = await f.isolate();
  assert.deepEqual(partial.failures.map(failure => [failure.name, failure.spec]), [[missing, '1.2.0'], [unavailable, '1.0.0']]);
  assert.deepEqual(await f.failures(), partial.failures.map(failure => ({ ...failure, installedManifestSha256: null })));
  assert.ok(f.installed(board));
  assert.ok(f.installed(healthy));
  assert.equal(f.installed(missing), false);
  assert.equal(f.installed(unavailable), false);
  f.assertPreserved();

  const healthyFile = path.join(f.root, 'node_modules', healthy, 'fixture.txt');
  const originalInode = fs.statSync(healthyFile).ino;
  await f.publish(missing, '1.2.0');
  const beforeRetry = f.hits.length;
  assert.deepEqual(await f.isolate(missing), { failures: [] });
  assert.equal(f.hits.slice(beforeRetry).includes(unavailable), false);
  assert.deepEqual((await f.failures()).map(({ name }) => name), [unavailable]);
  assert.ok(f.installed(missing));
  assert.ok(f.installed(healthy));
  assert.equal(fs.statSync(healthyFile).ino, originalInode);
  assert.equal(f.installed(unavailable), false);
  f.assertPreserved();

  await f.publish(unavailable, '1.0.0');
  assert.deepEqual(await f.isolate(unavailable), { failures: [] });
  assert.deepEqual(await f.failures(), []);
  assert.ok(f.installed(unavailable));
  f.assertPreserved();
});

test('an ordinary multi-library publish makes a recovered project buildable in the same host', async t => {
  const f = await fixture(t, { [board]: '1.0.0', [missing]: '1.2.0' });
  await f.publish(board, '1.0.0');
  await f.publish(missing, '1.0.0');
  await f.publish(missing, '0.9.0', undefined, { badSource: true });
  await f.publish(healthy, '1.0.0', undefined, { withSource: true });
  await assert.rejects(f.reconcile(), /No matching version/);
  const isolated = await f.isolate();
  const abi = f.read('project.abi'), abs = f.read('project.abs');

  await assert.rejects(f.mutate('install', [`${missing}@9.0.0`, healthy]), /No matching version/);
  await assert.rejects(f.mutate('install', [`${missing}@0.9.0`, healthy]), /解压失败/);
  assert.deepEqual(await f.failures(), isolated.failures.map(failure => ({ ...failure, installedManifestSha256: null })));
  f.assertPreserved();

  const result = await f.mutate('install', [`${missing}@1.0.0`, healthy]);
  assert.equal(result.environment.status, 'completed');
  assert.equal(result.environment.current, true);
  assert.deepEqual(await f.failures(), []);
  assert.equal(JSON.parse(f.read('package.json')).dependencies[missing], '1.0.0');
  assert.equal(JSON.parse(f.read('package-lock.json')).packages[`node_modules/${missing}`].version, '1.0.0');
  assert.ok(f.installed(missing));
  assert.ok(fs.existsSync(path.join(f.root, 'node_modules', healthy, 'src', 'fixture.h')));
  assert.deepEqual(f.read('project.abi'), abi);
  assert.deepEqual(f.read('project.abs'), abs);
});

test('an ordinary same-pin recovery retains a still unavailable optional library until removal', async t => {
  const f = await fixture(t, { [board]: '1.0.0', [missing]: '1.2.0' }, { [unavailable]: '1.2.0' });
  await f.publish(board, '1.0.0');
  await f.publish(missing, '1.0.0');
  const isolated = await f.isolate();
  assert.deepEqual(isolated.failures.map(({ name }) => name), [missing, unavailable]);

  await f.publish(missing, '1.2.0');
  const recovered = await f.mutate('install', [`${missing}@1.2.0`]);
  assert.equal(recovered.environment.current, true);
  assert.equal(JSON.parse(f.read('package.json')).dependencies[missing], '1.2.0');
  assert.equal(JSON.parse(f.read('package-lock.json')).packages[`node_modules/${missing}`].version, '1.2.0');
  assert.deepEqual((await f.failures()).map(({ name }) => name), [unavailable]);
  assert.equal(f.installed(unavailable), false);

  const removed = await f.mutate('remove', [unavailable]);
  assert.equal(removed.environment.current, true);
  assert.equal(JSON.parse(f.read('package.json')).optionalDependencies?.[unavailable], undefined);
  assert.deepEqual(await f.failures(), []);
});

test('removes one isolated failure and installs healthy libraries while another saved version is unavailable', async t => {
  const additional = '@aily-project/lib-isolation-new';
  const f = await fixture(t, { [board]: '1.0.0', [healthy]: '1.0.0', [missing]: '1.2.0', [unavailable]: '1.2.0' });
  await f.publish(board, '1.0.0');
  await f.publish(healthy, '1.0.0');
  await f.publish(missing, '1.0.0');
  await f.publish(unavailable, '1.0.0');
  await f.publish(additional, '1.0.0', undefined, { withSource: true });
  await f.isolate();
  const healthyPath = path.join(f.root, 'node_modules', healthy, 'fixture.txt');
  const healthyInode = fs.statSync(healthyPath).ino;
  const abi = f.read('project.abi'), abs = f.read('project.abs'), lock = f.read('package-lock.json');
  const expectedAbiSha256 = createHash('sha256').update(abi).digest('hex');
  await assert.rejects(f.change({ action: 'remove', package: missing, expectedAbiSha256: '0'.repeat(64) }), /原项目内容已变化/);
  await assert.rejects(f.change({ action: 'install', package: `${missing}@9.0.0` }), /No matching version/);
  f.assertPreserved();

  const hitOffset = f.hits.length;
  assert.deepEqual((await f.change({ action: 'remove', package: missing, expectedAbiSha256 })).failures.map(x => x.name), [unavailable]);
  assert.deepEqual((await f.change({ action: 'install', package: `${additional}@1.0.0` })).failures.map(x => x.name), [unavailable]);
  assert.deepEqual((await f.failures()).map(x => x.name), [unavailable]);
  assert.ok(!f.hits.slice(hitOffset).includes(unavailable));
  assert.ok(f.installed(additional));
  const additionalRoot = path.join(f.root, 'node_modules', additional);
  const materializedSource = path.join(additionalRoot, 'src', 'fixture.h');
  const originalSourceInode = fs.statSync(materializedSource).ino;
  assert.ok(fs.statSync(path.join(f.root, 'node_modules/.package-lock.json')).mtimeMs
    >= fs.statSync(additionalRoot).mtimeMs, 'source materialization cannot invalidate the exact hidden npm lock');
  assert.equal(fs.statSync(healthyPath).ino, healthyInode);
  const partial = JSON.parse(f.read('package.json'));
  assert.equal(partial.dependencies[missing], undefined);
  assert.equal(partial.dependencies[unavailable], '1.2.0');
  assert.equal(partial.dependencies[additional], '1.0.0');
  assert.deepEqual(f.read('package-lock.json'), lock);

  assert.deepEqual(await f.change({ action: 'install', package: `${unavailable}@1.0.0` }), { failures: [] });
  assert.deepEqual(await f.failures(), []);
  assert.equal(JSON.parse(f.read('package.json')).dependencies[unavailable], '1.0.0');
  assert.equal(JSON.parse(f.read('package-lock.json')).packages[`node_modules/${unavailable}`].version, '1.0.0');
  assert.equal(fs.statSync(materializedSource).ino, originalSourceInode);
  assert.deepEqual(f.read('project.abi'), abi);
  assert.deepEqual(f.read('project.abs'), abs);
});

test('a plain retry finishes the saved npm lock after an earlier selective installation', async t => {
  const f = await fixture(t, { [board]: '1.0.0', [missing]: '1.2.0' });
  await f.publish(board, '1.0.0');
  await f.publish(healthy, '1.0.0');
  const lock = f.read('package-lock.json');
  await f.isolate();
  await f.change({ action: 'install', package: `${healthy}@1.0.0` });
  const manifest = f.read('package.json');
  assert.deepEqual(f.read('package-lock.json'), lock);

  await f.publish(missing, '1.2.0');
  assert.deepEqual(await f.isolate(missing), { failures: [] });
  assert.deepEqual(f.read('package.json'), manifest);
  const completed = JSON.parse(f.read('package-lock.json'));
  assert.equal(completed.packages[`node_modules/${healthy}`].version, '1.0.0');
  assert.equal(completed.packages[`node_modules/${missing}`].version, '1.2.0');
});

test('a critical board or a board-required library failure still fails the operation', async t => {
  const f = await fixture(t, { [board]: '1.0.0', [healthy]: '1.0.0', [missing]: '1.2.0' });
  await f.publish(healthy, '1.0.0');
  await f.publish(missing, '1.0.0');
  await assert.rejects(f.isolate(), /404 Not Found/);
  await f.publish(board, '1.0.0', { [missing]: '1.2.0' });
  await assert.rejects(f.isolate(), /No matching version/);
  assert.deepEqual(await f.failures(), []);
  assert.equal(f.installed(healthy), false);
  f.assertPreserved();
});

test('a resolved library with an unavailable tarball can be isolated after reify', async t => {
  const f = await fixture(t, { [board]: '1.0.0', [healthy]: '1.0.0', [unavailable]: '1.0.0' });
  await f.publish(board, '1.0.0');
  await f.publish(healthy, '1.0.0');
  await f.publish(unavailable, '1.0.0');
  f.missingArchives.add(unavailable);
  assert.deepEqual((await f.isolate()).failures.map(failure => failure.name), [unavailable]);
  assert.ok(f.installed(healthy));
  assert.equal(f.installed(unavailable), false);
  f.assertPreserved();
});

test('an ordinary library with a failed transitive dependency can be isolated independently', async t => {
  const f = await fixture(t, { [board]: '1.0.0', [healthy]: '1.0.0', [missing]: '1.0.0' });
  await f.publish(board, '1.0.0');
  await f.publish(healthy, '1.0.0');
  await f.publish(missing, '1.0.0', { [unavailable]: '1.0.0' });
  const result = await f.isolate();
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].name, missing);
  assert.match(result.failures[0].message, /lib-isolation-second/);
  assert.ok(f.installed(healthy));
  assert.equal(f.installed(missing), false);
  f.assertPreserved();
});

test('a bad library source archive rolls back and leaves other libraries ready', async t => {
  const f = await fixture(t, { [board]: '1.0.0', [healthy]: '1.0.0', [unavailable]: '1.0.0' });
  await f.publish(board, '1.0.0');
  await f.publish(healthy, '1.0.0');
  await f.publish(unavailable, '1.0.0', undefined, { badSource: true });
  const { failures } = await f.isolate();
  assert.equal(failures.length, 1);
  assert.equal(failures[0].name, unavailable);
  assert.match(failures[0].message, /解压失败/);
  assert.ok(f.installed(healthy));
  assert.equal(f.installed(unavailable), false);
  f.assertPreserved();
});

test('build authority fails closed while isolation queues and when a known failure changes', async t => {
  const f = await fixture(t, { [board]: '1.0.0', [unavailable]: '1.0.0' });
  await f.publish(board, '1.0.0');

  const ordinary = f.reconcile();
  assert.deepEqual(await f.failures(), []);
  await assert.rejects(ordinary, /404 Not Found/);

  const installation = f.isolate();
  await assert.rejects(f.failures(), { code: 'LIBRARY_OPERATION_BUSY' });
  assert.equal((await installation).failures.length, 1);
  assert.equal((await f.failures()).length, 1);

  const installed = path.join(f.root, 'node_modules', unavailable, 'package.json');
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.writeFileSync(installed, JSON.stringify({ name: unavailable, version: '0.9.0' }));
  await assert.rejects(f.failures(), { code: 'LIBRARY_DEPENDENCY_INPUT_CHANGED' });
  fs.unlinkSync(installed);

  const manifestFile = path.join(f.root, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.dependencies[unavailable] = '2.0.0';
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  await assert.rejects(f.failures(), { code: 'LIBRARY_DEPENDENCY_INPUT_CHANGED' });
});
