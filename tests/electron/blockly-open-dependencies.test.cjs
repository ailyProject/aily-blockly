const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const tar = require('tar');
const { LibraryDependencies, runDependencyWorker } = require('../../electron/library-dependencies');
const { LibraryDependencySessions } = require('../../electron/library-dependency-sessions');
const { isCompilableLibraryPackage } = require('../../child/scripts/library-packages');

const board = '@aily-project/board-open-fixture';
const library = '@aily-project/lib-open-fixture';
const nested = '@aily-project/lib-open-transitive';

async function fixture(t, beforeMetadata) {
  const parent = path.resolve('tests/test-results/blockly-open-dependencies');
  fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'case-'));
  const packages = new Map(), archives = new Map(), hits = [];
  const server = http.createServer(async (request, response) => {
    const key = decodeURIComponent(request.url.slice(1));
    hits.push(key);
    if (archives.has(key)) {
      response.setHeader('Cache-Control', 'public, max-age=3600');
      return response.end(archives.get(key));
    }
    const versions = packages.get(key);
    if (!versions) { response.writeHead(404); return response.end(); }
    if (beforeMetadata) await beforeMetadata(key, response);
    if (response.writableEnded) return;
    response.setHeader('Cache-Control', 'no-cache');
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ name: key, 'dist-tags': { latest: Object.keys(versions).at(-1) }, versions }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const registry = `http://127.0.0.1:${server.address().port}`;
  // Keep npm's real config loader and cache across opens, isolated from user data.
  const keys = ['NPM_CONFIG_CACHE', 'npm_config_cache', 'NPM_CONFIG_USERCONFIG', 'npm_config_userconfig'];
  const original = keys.map(key => [key, process.env[key]]);
  for (const key of keys) process.env[key] = path.join(directory, key.toLowerCase().endsWith('_cache') ? 'cache' : 'user.npmrc');
  t.after(async () => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function publish(name, version, { source, dependencies } = {}) {
    const manifest = { name, version, dependencies,
      scripts: { postinstall: `node -e "require('fs').writeFileSync('postinstall-ran', 'yes')"` } };
    const folder = fs.mkdtempSync(path.join(directory, 'publish-'));
    const contents = path.join(folder, 'package');
    fs.mkdirSync(contents);
    fs.writeFileSync(path.join(contents, 'package.json'), JSON.stringify(manifest));
    if (source === 'invalid') fs.writeFileSync(path.join(contents, 'src.7z'), 'Invalid archive');
    else if (source) {
      fs.writeFileSync(path.join(folder, 'fixture.h'), source);
      const compressor = process.env.AILY_7ZA_PATH || path.resolve('child', process.platform === 'win32' ? '7za.exe' : '7zz');
      execFileSync(compressor, ['a', '-t7z', path.join(contents, 'src.7z'), 'fixture.h'], { cwd: folder, stdio: 'ignore' });
    }
    const file = path.join(folder, 'package.tgz');
    await tar.c({ cwd: folder, file, gzip: true }, ['package']);
    const key = `${name}/-/${version}.tgz`, bytes = fs.readFileSync(file);
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    archives.set(key, bytes);
    if (!packages.has(name)) packages.set(name, {});
    packages.get(name)[version] = { ...manifest, dist: { integrity, tarball: `${registry}/${key}` } };
  }

  function project(dependencies, beforeWrite) {
    const root = fs.mkdtempSync(path.join(directory, 'project-'));
    const workers = [], writes = new Set();
    const manager = new LibraryDependencies({ run(project, request, hooks) {
      const owner = manager.environment.owned.get(project);
      assert.ok(owner && fs.existsSync(path.join(owner.folder, 'checkpoint.json')));
      workers.push(request);
      return runDependencyWorker(project, request, { ...hooks, async beforeReify(locations, worker, inputs) {
        await hooks.beforeReify(locations, worker, inputs);
        for (const name of Object.keys(inputs || {})) {
          writes.add(name);
          beforeWrite?.(root, name);
        }
      } });
    } });
    const sessions = new LibraryDependencySessions(manager);
    const original = JSON.stringify({ name: 'open-fixture', version: '1.0.0', dependencies }, null, 4) + '\n';
    const abi = '{"blocks":{"languageVersion":0,"blocks":[]}}\n';
    const read = file => fs.readFileSync(path.join(root, file), 'utf8');
    fs.writeFileSync(path.join(root, 'package.json'), original);
    fs.writeFileSync(path.join(root, 'project.abi'), abi);
    return { root, workers, writes, read,
      open: () => sessions.run('reconcile', root, { options: { registry, '@aily-project:registry': registry } }),
      assertPreserved(pending = 0) {
        assert.equal(read('package.json'), original);
        assert.equal(read('project.abi'), abi);
        assert.equal(manager.environment.pending(root).length, pending);
      },
      assertInstalled(name, version) {
        const location = `node_modules/${name}`;
        const locked = JSON.parse(read('package-lock.json')).packages[location];
        assert.equal(locked.version, version);
        assert.equal(locked.integrity, packages.get(name)[version].dist.integrity);
        assert.equal(JSON.parse(read(`${location}/package.json`)).version, version);
        assert.equal(fs.existsSync(path.join(root, location, 'postinstall-ran')), false);
      },
    };
  }
  return { publish, project, hits };
}

test('fresh installs overlap direct registry metadata reads and reuse the same responses in npm', async t => {
  let release;
  const bothRequested = new Promise(resolve => { release = resolve; });
  const pending = new Set();
  let overlap = false;
  const f = await fixture(t, async name => {
    pending.add(name);
    if (pending.size === 2) { overlap = true; release(); }
    const timeout = setTimeout(release, 2500);
    try { await bothRequested; }
    finally { clearTimeout(timeout); pending.delete(name); }
  });
  await f.publish(board, '1.0.0');
  await f.publish(library, '1.0.1');
  const project = f.project({ [board]: '1.0.0', [library]: '^1.0.0' });
  await project.open();
  assert.equal(overlap, true);
  assert.deepEqual(f.hits.filter(key => !key.endsWith('.tgz')).sort(), [board, library].sort());
  project.assertInstalled(library, '1.0.1');
  project.assertPreserved();
});

test('a registry outage does not start a second retry schedule during metadata prefetch', async t => {
  const f = await fixture(t, async (_name, response) => {
    response.writeHead(503);
    response.end('registry temporarily unavailable');
  });
  fs.writeFileSync(process.env.NPM_CONFIG_USERCONFIG,
    'fetch-retries=1\nfetch-retry-mintimeout=10\nfetch-retry-maxtimeout=10\n');
  await f.publish(board, '1.0.0');
  const project = f.project({ [board]: '1.0.0' });
  await assert.rejects(project.open(), /503|temporarily unavailable/i);
  project.assertPreserved();
  assert.equal(f.hits.filter(key => key === board).length, 3, 'one prefetch and npm with its normal retry');
});

test('one managed worker installs, locks and expands a new Blockly project while npm still resolves ranges on cache hits', async t => {
  const f = await fixture(t);
  const dependencies = { [board]: '1.0.0', [library]: '^1.0.0' };
  await f.publish(board, '1.0.0');
  await f.publish(board, '2.0.0');
  await f.publish(nested, '1.0.0', { source: '// transitive source\n' });
  await f.publish(library, '1.0.0', { source: '// direct source\n', dependencies: { [nested]: '1.0.0' } });
  const first = f.project(dependencies);
  const result = await first.open();
  assert.equal(result.sourcesPrepared, true);
  assert.equal(result.environment.status, 'completed');
  assert.equal(result.environment.current, true);
  assert.equal(first.workers.length, 1);
  assert.ok(first.writes.has('package-lock.json'));
  assert.ok(first.writes.has('node_modules/.package-lock.json'));
  first.assertPreserved();
  assert.deepEqual(JSON.parse(first.read('package-lock.json')).packages[''].dependencies, dependencies);
  first.assertInstalled(board, '1.0.0');
  first.assertInstalled(library, '1.0.0');
  first.assertInstalled(nested, '1.0.0');
  assert.equal(first.read(`node_modules/${library}/src/fixture.h`), '// direct source\n');
  assert.equal(first.read(`node_modules/${nested}/src/fixture.h`), '// transitive source\n');
  assert.ok(fs.statSync(path.join(first.root, 'node_modules/.package-lock.json')).mtimeMs
    >= fs.statSync(path.join(first.root, 'node_modules', nested)).mtimeMs, 'expansion must keep the written hidden lock usable');

  await f.publish(library, '1.1.0', { dependencies: { [nested]: '1.0.0' } });
  const offset = f.hits.length;
  const fresh = f.project(dependencies);
  assert.equal((await fresh.open()).sourcesPrepared, true);
  assert.equal(fresh.workers.length, 1);
  fresh.assertPreserved();
  fresh.assertInstalled(board, '1.0.0');
  fresh.assertInstalled(library, '1.1.0');
  assert.equal(fresh.read(`node_modules/${nested}/src/fixture.h`), '// transitive source\n');
  assert.deepEqual(f.hits.slice(offset).filter(key => key.endsWith('.tgz')), [`${library}/-/1.1.0.tgz`]);

  const locked = f.project(dependencies);
  fs.writeFileSync(path.join(locked.root, 'package-lock.json'), first.read('package-lock.json'));
  assert.equal((await locked.open()).sourcesPrepared, true);
  assert.equal(locked.workers.length, 3);
  locked.assertInstalled(library, '1.0.0');
  locked.assertPreserved();
});

test('a failed first source expansion restores both npm locks and the installed tree before reporting failure', async t => {
  const f = await fixture(t);
  await f.publish(board, '1.0.0');
  await f.publish(nested, '1.0.0', { source: '// sibling being extracted\n' });
  await f.publish(library, '1.0.0', { source: 'invalid', dependencies: { [nested]: '1.0.0' } });
  const project = f.project({ [board]: '1.0.0', [library]: '1.0.0' });
  await assert.rejects(project.open(), /解压失败/);
  assert.equal(project.workers.length, 1);
  assert.ok(project.writes.has('package-lock.json'));
  assert.ok(project.writes.has('node_modules/.package-lock.json'));
  project.assertPreserved();
  for (const file of ['package-lock.json', 'node_modules/.package-lock.json', `node_modules/${board}`, `node_modules/${library}`, `node_modules/${nested}`]) {
    assert.equal(fs.existsSync(path.join(project.root, file)), false, file);
  }
});

test('a competing lock written after the npm save is retained and never acknowledged as the installed lock', async t => {
  const f = await fixture(t);
  await f.publish(library, '1.0.0');
  const external = '{"lockfileVersion":3,"packages":{},"owner":"another writer"}\n';
  let replaced;
  const project = f.project({ [library]: '1.0.0' }, (root, name) => {
    // Arborist checkpoints the hidden lock after writing the canonical lock.
    if (name !== 'node_modules/.package-lock.json') return;
    const lock = path.join(root, 'package-lock.json');
    replaced = JSON.parse(fs.readFileSync(lock, 'utf8'));
    fs.writeFileSync(lock, external);
  });
  await assert.rejects(project.open(), /lock changed|Dependency inputs changed/);
  assert.equal(replaced.packages[`node_modules/${library}`].version, '1.0.0');
  assert.equal(project.read('package-lock.json'), external);
  project.assertPreserved(1);
});

test('local file dependencies retain the separate npm reconciliation, lock save and source preparation', async t => {
  const f = await fixture(t);
  const project = f.project({ [library]: 'file:local-library' });
  const local = path.join(project.root, 'local-library');
  fs.mkdirSync(local);
  fs.writeFileSync(path.join(local, 'package.json'), JSON.stringify({ name: library, version: '1.0.0' }));
  assert.equal((await project.open()).sourcesPrepared, true);
  project.assertPreserved();
  assert.equal(project.workers.length, 3);
  assert.equal(project.workers[0].reconcileOnly, true);
  assert.equal(project.workers[1].save, true);
  assert.equal(project.workers[2].materializeSources, true);
  assert.equal(fs.realpathSync(path.join(project.root, 'node_modules', library)), fs.realpathSync(local));
  assert.deepEqual(f.hits, []);
});

test('prepare skips a worker only for saved board and core roots, and rechecks each changed manifest', async t => {
  const parent = path.resolve('tests/test-results/blockly-open-dependencies');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'prepare-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const core = '@aily-project/lib-core-math', unknown = '@other/lib-core-fixture';
  const dependencies = { [board]: '1.0.0', [core]: '1.0.0' };
  assert.equal(isCompilableLibraryPackage(board), false);
  assert.equal(isCompilableLibraryPackage(core), false);
  assert.equal(isCompilableLibraryPackage(unknown), false);
  assert.equal(isCompilableLibraryPackage(library), true);
  fs.writeFileSync(path.join(root, 'project.abi'), '{}');
  for (const name of [board, core, unknown, library]) {
    const directory = path.join(root, 'node_modules', name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
  }
  const workers = [];
  const sessions = new LibraryDependencySessions(new LibraryDependencies({ run(project, request, hooks) {
    workers.push(request);
    return runDependencyWorker(project, request, hooks);
  } }));
  function prepare(extra = {}) {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'open-fixture', dependencies, ...extra }));
    return sessions.run('prepare', root);
  }
  assert.deepEqual((await prepare()).manifest.dependencies, dependencies);
  assert.equal(workers.length, 0);
  await prepare({ optionalDependencies: { [unknown]: '1.0.0' } });
  assert.equal(workers.length, 1);
  const source = path.join(root, 'node_modules', library, 'src');
  fs.mkdirSync(source);
  const extra = { devDependencies: { [library]: '1.0.0' } };
  await assert.rejects(prepare(extra), /src 目录不完整/);
  fs.writeFileSync(path.join(source, 'fixture.h'), '// source\n');
  await prepare(extra);
  assert.equal(workers.length, 3);
  await prepare();
  assert.equal(workers.length, 3);
  await prepare({ type: 'coder' });
  assert.equal(workers.length, 4);
  assert.ok(workers.every(request => request.materializeSources === true));
});

test('only ordinary Blockly projects without prior input or install state enter first-install mode', async t => {
  const parent = path.resolve('tests/test-results/blockly-open-dependencies');
  fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, 'eligibility-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // Probe the first dispatch without asking npm to install a workspace or use external config.
  for (const { manifest, file, options, noAbi } of [
    { file: 'node_modules' }, { file: '.npmrc' }, { file: 'npm-shrinkwrap.json' }, { file: 'yarn.lock' },
    { noAbi: true }, { manifest: { type: 'coder' } }, { manifest: { workspaces: ['packages/*'] } },
    { manifest: { overrides: { [library]: '1.0.0' } } }, { manifest: { dependencies: { [library]: 'latest' } } },
    { manifest: { optionalDependencies: { [nested]: '1.0.0' } } }, { options: { offline: true } },
  ]) {
    const root = fs.mkdtempSync(path.join(directory, 'project-'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'check', dependencies: { [library]: '1.0.0' }, ...manifest }));
    if (!noAbi) fs.writeFileSync(path.join(root, 'project.abi'), '{}');
    if (file === 'node_modules') fs.mkdirSync(path.join(root, file));
    else if (file) fs.writeFileSync(path.join(root, file), '');
    const manager = new LibraryDependencies({ run(_project, request) {
      assert.equal(request.freshInstall, undefined, JSON.stringify({ manifest, file, options, noAbi }));
      assert.equal(request.reconcileOnly, true);
      throw new Error('Stopped before npm');
    } });
    await assert.rejects(manager.reconcile(root, { options }), /Stopped before npm/);
  }
});
