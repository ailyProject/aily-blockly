const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LibraryDependencies, runDependencyWorker } = require('../../electron/library-dependencies');
const { LibraryDependencySessions } = require('../../electron/library-dependency-sessions');
const { createHash, randomUUID } = require('node:crypto');
const { librarySubmission } = require('../../electron/library-environment-journal');
const { rootAttachment, storageExecutor } = require('../../electron/project-file-lock-owner');

test('an exact cancellation before Main dispatch persists the original refusal and prevents any late writer', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aily-library-cancel-predispatch-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifest = '{"name":"cancelled-library","dependencies":{}}';
  fs.writeFileSync(path.join(root, 'package.json'), manifest);
  const create = () => new LibraryDependencySessions(new LibraryDependencies({ run: () => assert.fail('No npm worker expected') }));
  const original = { requestId: 'env1-' + randomUUID(), action: 'install', packages: ['test-cancelled@1.0.0'] };
  const { requestDigest } = librarySubmission('mutate', original);
  const attachment = rootAttachment(root), executor = storageExecutor();
  const cancel = { requestId: original.requestId, originalRequest: original, requestDigest, attachment,
    originalExecutorPid: executor.hostPid };
  const sessions = create();
  for (const changed of [
    { ...cancel, originalExecutorPid: 0 },
    { ...cancel, requestDigest: 'sha256:' + '0'.repeat(64) },
    { ...cancel, attachment: { ...attachment, identity: { ...attachment.identity, ino: '0' } } },
  ]) {
    await assert.rejects(sessions.run('cancelEnvironment', root, changed), { code: 'LIBRARY_OPERATION_INVALID' });
    assert.equal(sessions.libraries.environment.find(root, original.requestId), null);
    assert.equal(sessions.requests.size, 0);
  }
  const { environment: refused } = await sessions.run('cancelEnvironment', root, cancel);
  assert.equal(refused.code, 'LIBRARY_OPERATION_CANCELLED');
  assert.equal(refused.status, 'not-started');
  assert.equal(refused.executor.hostPid, executor.hostPid);
  assert.deepEqual(refused.attachment, attachment);
  assert.deepEqual(refused.admission, { status: 'NOT_STARTED', operation: 'mutate', requestDigest });
  const restarted = create();
  assert.deepEqual((await restarted.run('observeEnvironment', root, { requestId: original.requestId })).environment, refused);
  assert.deepEqual((await restarted.run('mutate', root, original)).environment, refused);
  await assert.rejects(restarted.run('mutate', root, { ...original, packages: ['different@1.0.0'] }), /arguments changed/);
  const next = await restarted.run('historyBegin', root, { packages: ['@aily-project/lib-audit'] });
  assert.ok(next.token);
  await restarted.run('historyDiscard', root, { token: next.token });
  assert.equal(fs.readFileSync(path.join(root, 'package.json'), 'utf8'), manifest);
});

test('a refused original library request remains exact across host readers and never reacquires the writer', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aily-library-refusal-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifest = '{"name":"refused-library","dependencies":{}}';
  fs.writeFileSync(path.join(root, 'package.json'), manifest);
  const create = () => new LibraryDependencySessions(new LibraryDependencies({ run: () => assert.fail('No npm worker expected') }));
  const sessions = create(), reader = create();
  const { transaction } = await sessions.run('begin', root);
  const original = { requestId: 'env1-' + randomUUID(), action: 'install', packages: ['test-refused@1.0.0'] };
  await assert.rejects(sessions.run('mutate', root, original), { code: 'LIBRARY_OPERATION_BUSY', commandDispatched: false });
  const receipt = (await reader.run('observeEnvironment', root, { requestId: original.requestId })).environment;
  assert.equal(receipt.project, root);
  assert.equal(receipt.requestId, original.requestId);
  assert.equal(receipt.status, 'not-started');
  assert.equal(receipt.code, 'LIBRARY_OPERATION_BUSY');
  assert.equal(receipt.current, false);
  assert.equal(receipt.candidateApplied, false);
  assert.equal(receipt.admission.status, 'NOT_STARTED');
  assert.match(receipt.admission.requestDigest, /^sha256:[a-f0-9]{64}$/);
  await sessions.run('abort', root, undefined, transaction);
  assert.deepEqual(reader.libraries.environment.pending(root), []);
  assert.deepEqual((await reader.run('mutate', root, original)).environment, receipt);
  await assert.rejects(reader.run('mutate', root, { ...original, packages: ['other@1.0.0'] }), /arguments changed/);
  await assert.rejects(reader.run('removeLocal', root, original), /arguments changed/);
  assert.equal((await reader.run('cancelEnvironment', root, { requestId: original.requestId })).environment.status, 'not-started');
  assert.equal((await reader.run('observeEnvironment', root, { requestId: 'env1-' + randomUUID() })).environment.status, 'unknown');
  const next = await reader.run('begin', root);
  await reader.run('abort', root, undefined, next.transaction);
  assert.equal(fs.readFileSync(path.join(root, 'package.json'), 'utf8'), manifest);
});

test('a missing project manifest reports unknown save state without creating project inputs', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aily-missing-manifest-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'project.abi'), '{}');
  const api = new LibraryDependencies({ run: () => assert.fail('Status must not start a dependency worker') });
  const sessions = new LibraryDependencySessions(api);
  assert.throws(() => api.status(root), { code: 'LIBRARY_DEPENDENCY_MANIFEST_MISSING' });
  assert.deepEqual(fs.readdirSync(root), ['project.abi']);
  await assert.rejects(sessions.run('status', root), { code: 'LIBRARY_DEPENDENCY_MANIFEST_MISSING' });
  assert.deepEqual(fs.readdirSync(root).sort(), ['.aily', 'project.abi']);
  assert.deepEqual(fs.readdirSync(path.join(root, '.aily')), ['project-files.guard']);
  assert.equal(fs.readFileSync(path.join(root, 'project.abi'), 'utf8'), '{}');
});

test('clean reconciliation is fast only for Coder; Blockly, unknown, dirty and history-restored projects keep npm recovery', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aily-reconcile-mode-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const requests = [];
  const api = new LibraryDependencies({ run: async (_root, request) => {
    requests.push(request);
    return { manifest: api.read(root) };
  } });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'mode-test' }));
  const check = async (expected, options = {}) => {
    await api.discard(root, { reconcile: true, ...options });
    assert.equal(requests.at(-1).reconcileOnly, expected);
  };
  await check(false);
  fs.writeFileSync(path.join(root, 'project.aci'), '');
  await check(true);
  fs.writeFileSync(path.join(root, 'project.abi'), '{}');
  await check(false);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'mode-test', type: 'coder' }));
  await check(true);
  await check(false, { historyRestored: true });
  await api.patch(root, { nickname: 'unsaved metadata' });
  await check(false);
  await check(true);
});

test('a clean Coder open can report an install failure after restoring its dependency inputs', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aily-coder-open-install-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifest = { name: 'coder-open', type: 'coder', dependencies: { 'test-package': '1.2.3' } };
  const manifestPath = path.join(root, 'package.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const api = new LibraryDependencies({ run: async (_root, _request, hooks) => {
    await hooks.beforeReify(['node_modules/test-package'], undefined, { 'package-lock.json': '{}' });
    fs.mkdirSync(path.join(root, 'node_modules', 'test-package'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package-lock.json'), '{}');
    throw new Error('No matching version found for test-package@1.2.3.');
  } });

  const result = await api.discard(root, { reconcile: true, allowInstallFailure: true });
  assert.equal(result.installError, 'No matching version found for test-package@1.2.3.');
  assert.equal(result.environment.status, 'restored');
  assert.equal(result.dirty, false);
  assert.deepEqual(result.manifest, manifest);
  assert.equal(fs.existsSync(path.join(root, 'package-lock.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'node_modules', 'test-package')), false);

  const afterHistoryRestore = await api.discard(root, { reconcile: true, historyRestored: true, allowInstallFailure: true });
  assert.equal(afterHistoryRestore.installError, result.installError);
  assert.equal(afterHistoryRestore.environment.status, 'restored');

  await api.patch(root, { nickname: 'pending metadata' });
  await assert.rejects(api.discard(root, { reconcile: true, allowInstallFailure: true }), /No matching version/);
  assert.equal(api.status(root).dirty, true);
});

async function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aily-library-save-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ['a', 'b', 'c', 'd', 'c2']) {
    const dir = path.join(root, 'local-libraries', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `test-${name === 'c2' ? 'c' : name}`, version: name === 'c2' ? '2.0.0' : '1.0.0' }));
  }
  const read = file => fs.readFileSync(path.join(root, file), 'utf8');
  const write = (file, data) => fs.writeFileSync(path.join(root, file), typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  write('package.json', { name: 'library-save-test', version: '1.0.0', dependencies: { 'test-a': 'file:local-libraries/a', 'test-b': 'file:local-libraries/b' } });
  await runDependencyWorker(root, { save: true });
  await runDependencyWorker(root, {});
  const installed = () => fs.readdirSync(path.join(root, 'node_modules')).filter(name => !name.startsWith('.')).sort();
  const api = new LibraryDependencies({ trashLocalDirectory: target => fs.promises.rm(target, { recursive: true }) });
  const install = name => api.mutate(root, { action: 'install', packages: [`test-${name === 'c2' ? 'c' : name}@file:local-libraries/${name}`] });
  const remove = name => api.mutate(root, { action: 'remove', packages: [`test-${name}`] });
  return { root, read, write, installed, api, install, remove };
}

test('public library operations persist manifest and lockfile before returning and survive discard/reopen', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api);
  for (const request of [
    { action: 'remove', packages: ['test-b'] },
    { action: 'install', packages: ['test-c@file:local-libraries/c'] },
    { action: 'install', packages: ['test-d@file:local-libraries/d'] },
  ]) {
    const status = await sessions.run('mutate', f.root, request);
    assert.equal(status.dirty, false);
    assert.deepEqual(JSON.parse(f.read('package.json')).dependencies,
      JSON.parse(f.read('package-lock.json')).packages[''].dependencies);
  }
  const baseline = ['package.json', 'package-lock.json'].map(f.read);
  await sessions.run('discard', f.root);
  await new LibraryDependencies().discard(f.root, { reconcile: true });
  assert.deepEqual(f.installed(), ['test-a', 'test-c', 'test-d']);
  assert.deepEqual(['package.json', 'package-lock.json'].map(f.read), baseline);
});

async function localImportFixture(t) {
  const f = await fixture(t);
  f.write('project.abi', '{}');
  const name = '@aily-project/lib-import', relative = `local-libraries/${name}`;
  const installed = path.join(f.root, 'node_modules', name), canonical = path.join(f.root, relative);
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'aily-import-source-'));
  t.after(() => fs.rmSync(external, { recursive: true, force: true }));
  // The library manager copies the selected folder before calling changeLibraries.
  const select = (version, folder = '本地库 A') => {
    const source = path.join(external, folder);
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name, version }));
    fs.writeFileSync(path.join(source, 'block.json'), '[]');
    fs.writeFileSync(path.join(source, 'generator.js'), `// ${version}`);
    fs.rmSync(canonical, { recursive: true, force: true });
    fs.cpSync(source, canonical, { recursive: true });
    return { action: 'install', packages: [`${name}@file:./${relative}`], options: { installLinks: false },
      localSources: { [name]: source } };
  };
  return { ...f, name, relative, installed, canonical, select, sessions: new LibraryDependencySessions(f.api) };
}

test('Blockly local import persists the source mapping across undo, redo, replacement, removal and reinstall', async t => {
  const { root, api, name, relative, installed, canonical, select, sessions, read } = await localImportFixture(t);
  const first = select('1.0.0'), before = read('package-lock.json');
  const { token } = await sessions.run('historyBegin', root, { packages: first.packages });
  t.after(() => api.history.discard(root, token));
  const assertInstalled = request => {
    const manifest = JSON.parse(read('package.json')), lock = JSON.parse(read('package-lock.json'));
    assert.equal(manifest.dependencies[name], `file:${relative}`);
    assert.deepEqual(manifest.ailyLocalLibrarySources, request.localSources);
    assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
    assert.equal(lock.packages[relative].version, JSON.parse(read(`${relative}/package.json`)).version);
    assert.equal(fs.realpathSync(installed), fs.realpathSync(canonical));
    assert.equal(read(`node_modules/${name}/generator.js`), fs.readFileSync(path.join(request.localSources[name], 'generator.js'), 'utf8'));
    assert.deepEqual(api.environment.pending(root), []);
  };
  const install = async request => {
    const result = await sessions.run('mutate', root, request);
    assert.equal(result.environment.status, 'completed');
    assert.equal(result.dirty, false);
    assertInstalled(request);
  };
  await install(first);
  assert.equal((await sessions.run('historyCommit', root, { token })).changed, true);
  await sessions.run('historyRestore', root, { token, forward: false });
  assert.equal(read('package-lock.json'), before);
  assert.equal(api.read(root).ailyLocalLibrarySources, undefined);
  assert.equal(fs.existsSync(installed), false);
  assert.equal(read(`${relative}/generator.js`), '// 1.0.0');
  await sessions.run('historyRestore', root, { token, forward: true });
  assertInstalled(first);
  await install(first);
  await install(select('2.0.0')); // Same source path with updated package metadata.
  const replacement = select('3.0.0', '本地库 B');
  await install(replacement);
  const removal = await sessions.run('mutate', root, { action: 'remove', packages: [name] });
  const { environment } = await sessions.run('observeEnvironment', root, { requestId: removal.environment.requestId });
  assert.deepEqual(environment.removedModules, [`node_modules/${name}`]);
  assert.equal(api.read(root).ailyLocalLibrarySources?.[name], undefined);
  assert.equal(fs.existsSync(installed), false);
  await install(replacement);
  const reopened = new LibraryDependencySessions(new LibraryDependencies());
  assert.deepEqual((await reopened.run('status', root)).manifest.ailyLocalLibrarySources, replacement.localSources);
});

test('a failed Blockly local import restores the prior tree and permits a retry in the same manager', async t => {
  const { root, api, relative, installed, select, sessions, read, write } = await localImportFixture(t);
  const request = select('1.0.0'), inputs = ['package.json', 'package-lock.json', 'project.abi'];
  const before = inputs.map(read);
  write(`${relative}/src.7z`, 'invalid archive');
  await assert.rejects(sessions.run('mutate', root, request), /解压失败/);
  assert.equal(api.status(root).environment.status, 'restored');
  assert.deepEqual(api.environment.pending(root), []);
  assert.deepEqual(inputs.map(read), before);
  assert.equal(fs.existsSync(installed), false);
  assert.equal((await sessions.run('mutate', root, select('1.0.0'))).environment.status, 'completed');
});

test('cold recovery of a legacy Blockly import rejects competing writes before restoring only the interrupted installation', async t => {
  const { root, api, name, relative, installed, select, sessions, read, write } = await localImportFixture(t);
  const request = select('1.0.0');
  const inputs = ['package.json', 'package-lock.json', 'node_modules/.package-lock.json', 'project.abi'];
  const before = inputs.map(read);
  require('node:child_process').execFileSync(process.execPath, [
    path.join(__dirname, 'fixtures/interrupted-local-import.cjs'), root, JSON.stringify(request),
  ], { timeout: 30000 });
  const [pending] = api.environment.pending(root);
  assert.deepEqual(pending.record.request.localSources, request.localSources);
  assert.equal(pending.record.request.operation, 'library-change');
  const published = inputs.map(read);
  assert.deepEqual(JSON.parse(published[0]).ailyLocalLibrarySources, request.localSources);
  const external = path.join(request.localSources[name], 'generator.js');
  fs.writeFileSync(external, '// external edit');
  write(`${relative}/generator.js`, '// project edit');
  for (const [file, content] of [
    ['package.json', { ...api.read(root), dependencies: { ...api.read(root).dependencies, [name]: '2.0.0' } }],
    ['package-lock.json', { lockfileVersion: 3, packages: {} }],
  ]) {
    write(file, content);
    const edited = inputs.map(read);
    await assert.rejects(sessions.run('status', root), { code: 'LIBRARY_ENVIRONMENT_UNCERTAIN' });
    assert.deepEqual(inputs.map(read), edited);
    assert.ok(fs.existsSync(installed));
    assert.equal(api.environment.pending(root).length, 1);
    write(file, published[inputs.indexOf(file)]);
  }
  const { environment } = await sessions.run('status', root);
  assert.deepEqual(environment, { status: 'restored', requestId: pending.record.requestId });
  assert.deepEqual(inputs.map(read), before);
  assert.deepEqual(api.environment.pending(root), []);
  assert.equal(fs.lstatSync(installed, { throwIfNoEntry: false }), undefined);
  assert.equal(fs.readFileSync(external, 'utf8'), '// external edit');
  assert.equal(read(`${relative}/generator.js`), '// project edit');
  assert.equal((await sessions.run('mutate', root, request)).environment.status, 'completed');
});

test('Windows Coder requests share one transaction across drive and directory casing',
  { skip: process.platform !== 'win32' }, async t => {
    const f = await fixture(t), sessions = new LibraryDependencySessions(f.api);
    const canonical = await fs.promises.realpath(f.root);
    const aliases = [canonical[0].toLowerCase() + canonical.slice(1), canonical.toLowerCase()];
    for (const alias of aliases) {
      assert.equal(await fs.promises.realpath(alias), canonical);
      const { transaction } = await sessions.run('begin', alias);
      try {
        assert.equal((await sessions.run('status', canonical)).busy, true);
        assert.equal((await sessions.run('status', alias)).busy, true);
        await sessions.run('mutate', canonical, {
          action: 'install', packages: ['test-c@file:local-libraries/c'],
        }, transaction);
        assert.equal((await sessions.run('status', alias)).dirty, true);
        await sessions.run('end', alias, undefined, transaction);
      } finally {
        if (sessions.sessions.size) await sessions.run('abort', canonical, undefined, transaction);
      }
      assert.equal((await sessions.run('status', canonical)).busy, false);
      assert.equal((await sessions.run('status', alias)).dirty, false);
      assert.equal(sessions.sessions.size, 0);
      assert.equal(f.api.queues.size, 0);
      assert.equal(JSON.parse(f.read('package.json')).dependencies['test-c'], 'file:local-libraries/c');
      await new LibraryDependencies().discard(alias, { reconcile: true });
      assert.deepEqual(f.installed(), ['test-a', 'test-b', 'test-c']);
      await sessions.run('mutate', canonical, { action: 'remove', packages: ['test-c'] });
      assert.deepEqual(f.installed(), ['test-a', 'test-b']);
    }
  });

test('a library operation archives only changed packages and its attempts share one recovery copy', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api);
  await sessions.run('mutate', f.root, { action: 'remove', packages: ['test-b'] });
  const recovery = path.join(f.root, '.aily/dependency-recovery');
  const trees = [];
  const visit = folder => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(folder, entry.name);
      if (entry.name === 'trees') trees.push(child); else visit(child);
    }
  };
  visit(recovery);
  assert.ok(trees.length > 1, 'The session operation retains original and attempt checkpoints');
  const archived = trees.map(folder => fs.readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isDirectory()));
  for (const entries of archived) assert.equal(entries.length, 1, 'Unchanged installed packages are not copied into recovery');
  const inodes = new Set(trees.map((folder, index) => fs.statSync(path.join(folder, archived[index][0].name, 'package.json')).ino));
  assert.equal(inodes.size, 1, 'Attempts checkpointed together link the original archive instead of copying it again');
});

test('settled operations beyond the latest five drop archived bytes but keep their observation records', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api);
  for (let index = 0; index < 4; index++) {
    await sessions.run('mutate', f.root, { action: 'remove', packages: ['test-b'] });
    await sessions.run('mutate', f.root, { action: 'install', packages: ['test-b@file:local-libraries/b'] });
  }
  const recovery = path.join(f.root, '.aily/dependency-recovery');
  const operations = fs.readdirSync(recovery).filter(name => name.startsWith('environment-')).map(name => path.join(recovery, name));
  assert.equal(operations.length, 8);
  for (const folder of operations) {
    assert.ok(fs.existsSync(path.join(folder, 'checkpoint.json')) && fs.existsSync(path.join(folder, 'result.json')));
  }
  const retained = operations.filter(folder => fs.existsSync(path.join(folder, 'trees')));
  assert.equal(retained.length, 5);
  const newest = operations.map(folder => JSON.parse(fs.readFileSync(path.join(folder, 'checkpoint.json'), 'utf8')))
    .map((record, index) => ({ folder: operations[index], createdAt: record.payload.createdAt }))
    .sort((left, right) => right.createdAt - left.createdAt).slice(0, 5).map(value => value.folder);
  assert.deepEqual(retained.sort(), newest.sort());
  for (let wait = 0; operations.some(folder => fs.readdirSync(folder).some(name => name.startsWith('pruned-'))); wait++) {
    assert.ok(wait < 100, 'Discarded archives are removed in the background');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await sessions.run('mutate', f.root, { action: 'remove', packages: ['test-b'] });
  assert.deepEqual(f.installed(), ['test-a']);
});

test('automatic library save preserves build fingerprints refreshed during npm and source preparation', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api), run = f.api.run;
  let revision = 0;
  f.api.run = async (root, request) => {
    const result = await run(root, request);
    if (!request.save) f.write('package.json', { ...JSON.parse(f.read('package.json')),
      codeHash: `build-${++revision}`, buildInfo: { lastBuildCode: `build-${revision}` } });
    return result;
  };
  await sessions.run('mutate', f.root, { action: 'install', packages: ['test-c@file:local-libraries/c'] });
  const saved = JSON.parse(f.read('package.json'));
  assert.equal(revision, 2);
  assert.equal(saved.codeHash, 'build-2');
  assert.deepEqual(saved.buildInfo, { lastBuildCode: 'build-2' });
  assert.ok(saved.dependencies['test-c']);
  assert.deepEqual(JSON.parse(f.read('package-lock.json')).packages[''].dependencies, saved.dependencies);
  assert.equal(f.api.status(f.root).dirty, false);
});

test('automatic source preparation expands root/nested archives and transitives, preserves edits and rejects bad archives', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api);
  const { execFileSync } = require('node:child_process');
  const extractor = path.resolve(__dirname, '../../child', process.platform === 'win32' ? '7za.exe' : '7zz');
  for (const [folder, nested] of [['archive', false], ['nested', true], ['bad', false], ['empty', true]]) {
    const directory = path.join(f.root, 'local-libraries', folder);
    const input = path.join(f.root, `archive-input-${folder}`, ...(nested ? ['src'] : []));
    fs.mkdirSync(directory, { recursive: true }); fs.mkdirSync(input, { recursive: true });
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: `@aily-project/lib-${folder}`, version: '1.0.0',
      ...(folder === 'archive' ? { dependencies: { '@aily-project/lib-nested': 'file:../nested' } } : {}) }));
    if (folder !== 'empty') fs.writeFileSync(path.join(input, 'Fixture.h'), `// ${folder}\n`);
    execFileSync(extractor, ['a', '-t7z', path.join(directory, 'src.7z'), '.'], {
      cwd: path.join(f.root, `archive-input-${folder}`), stdio: 'pipe',
    });
    if (folder === 'bad') fs.writeFileSync(path.join(directory, 'src.7z'), 'invalid archive');
  }
  const install = folder => sessions.run('mutate', f.root, { action: 'install',
    packages: [`@aily-project/lib-${folder}@file:local-libraries/${folder}`], options: { installLinks: false } });
  await install('archive');
  const source = name => path.join(f.root, 'node_modules', `@aily-project/lib-${name}`, 'src/Fixture.h');
  assert.equal(fs.readFileSync(source('archive'), 'utf8'), '// archive\n');
  assert.equal(fs.readFileSync(source('nested'), 'utf8'), '// nested\n');
  // R2 source expansion owns the same physical lock. Production startup does
  // not nest that lock; a competing writer must finish before any extraction.
  fs.rmSync(path.dirname(source('archive')), { recursive: true });
  const { createProjectFileAccess, acquireProjectFileLock } = require('../../electron/project-file-access');
  const lock = await acquireProjectFileLock(createProjectFileAccess(f.root, f.root), () => {});
  const preparing = sessions.run('prepare', f.root);
  try {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(fs.existsSync(source('archive')), false, 'No source write may bypass a live native writer');
  } finally { lock.release(); }
  await preparing;
  assert.equal(fs.readFileSync(source('archive'), 'utf8'), '// archive\n');
  fs.writeFileSync(source('archive'), '// user edit\n');
  const baseline = ['package.json', 'package-lock.json'].map(f.read);
  for (const folder of ['bad', 'empty']) {
    await assert.rejects(install(folder), /解压失败/);
    assert.deepEqual(['package.json', 'package-lock.json'].map(f.read), baseline);
    assert.equal(f.api.status(f.root).dirty, false);
    assert.equal(sessions.sessions.size, 0);
    assert.equal(fs.existsSync(path.join(f.root, 'node_modules', `@aily-project/lib-${folder}`)), false);
    assert.equal(fs.existsSync(path.join(f.root, 'local-libraries', folder, 'src')), false);
    assert.deepEqual(fs.readdirSync(path.join(f.root, 'local-libraries', folder)).filter(name => name.startsWith('.src-extract-')), []);
  }
  assert.equal(fs.readFileSync(source('archive'), 'utf8'), '// user edit\n');
  await sessions.run('mutate', f.root, { action: 'remove', packages: ['@aily-project/lib-archive'] });
  assert.equal(JSON.parse(f.read('package.json')).dependencies['@aily-project/lib-archive'], undefined);
  assert.equal(fs.existsSync(path.join(f.root, 'node_modules/@aily-project/lib-archive')), false);
});

test('Coder transaction commits only at end; failed publication retains recoverable staged state', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api);
  const { transaction } = await sessions.run('begin', f.root);
  const before = f.read('package.json');
  await sessions.run('mutate', f.root, { action: 'remove', packages: ['test-b'] }, transaction);
  assert.equal(f.read('package.json'), before);
  await sessions.run('end', f.root, undefined, transaction);
  assert.equal(JSON.parse(f.read('package.json')).dependencies['test-b'], undefined);
  assert.equal(f.api.status(f.root).dirty, false);
  const run = f.api.run;
  f.api.run = (root, request) => request.save ? Promise.reject(new Error('publication failed')) : run(root, request);
  await assert.rejects(sessions.run('mutate', f.root, { action: 'install', packages: ['test-c@file:local-libraries/c'] }), /publication failed/);
  assert.equal(f.api.status(f.root).dirty, true);
  assert.equal(sessions.sessions.size, 0);
  f.api.run = run;
  await sessions.run('save', f.root);
  assert.equal(f.api.status(f.root).dirty, false);
  assert.ok(JSON.parse(f.read('package.json')).dependencies['test-c']);
});

test('Coder install receipt binds exact historic inputs and restores the npm tree from History objects', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api);
  const hash = text => `sha256:${createHash('sha256').update(text).digest('hex')}`;
  const manifestName = 'package.json', lockName = 'package-lock.json';
  f.write(manifestName, { ...JSON.parse(f.read(manifestName)), type: 'coder', codeHash: 'prior' });
  const readInputs = () => ({ [manifestName]: f.read(manifestName), [lockName]: f.read(lockName) });
  const inputHashes = inputs => ({ package: hash(inputs[manifestName]), lock: hash(inputs[lockName]), npmrc: null,
    shrinkwrap: null, yarn: null });
  const begin = requestId => sessions.run('begin', f.root, { requireClean: true,
    originalRequest: { requestId, historyTracking: 'coder-install' } });
  const before = readInputs(), requestId = 'env1-' + randomUUID();
  const { transaction } = await begin(requestId);
  await sessions.run('mutate', f.root, { action: 'install', packages: ['test-c@file:local-libraries/c'] }, transaction);
  const { dependencyEnvironment: receipt } = await sessions.run('end', f.root, undefined, transaction);
  const after = readInputs();
  assert.equal(receipt.requestId, requestId);
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.current, true);
  assert.deepEqual(receipt.beforeHashes, inputHashes(before));
  assert.deepEqual(receipt.hashes, inputHashes(after));
  assert.notEqual(receipt.hashes.package, receipt.beforeHashes.package);
  assert.ok(f.installed().includes('test-c'));
  assert.equal(JSON.stringify(receipt).includes('file:local-libraries/c'), false);

  const noop = await begin('env1-' + randomUUID());
  const { dependencyEnvironment: same } = await sessions.run('end', f.root, undefined, noop.transaction);
  assert.deepEqual(same.beforeHashes, same.hashes);

  f.write(manifestName, { ...JSON.parse(after[manifestName]), codeHash: 'outside-install' });
  const { environment: old } = await sessions.run('observeEnvironment', f.root, { requestId });
  assert.equal(old.current, false);
  assert.deepEqual(old.hashes, receipt.hashes, 'a later observation must not reassign live bytes to the original install');

  function store(text) {
    const contentHash = hash(text), digest = contentHash.slice(7);
    const bucket = path.join(f.root, '.workspace-history', 'objects', digest.slice(0, 2));
    fs.mkdirSync(bucket, { recursive: true });
    fs.writeFileSync(path.join(bucket, `${digest}.blob`), text);
    return contentHash;
  }
  const configureRequest = target => ({ operation: 'coder-history', requestId: 'env1-' + randomUUID(),
    files: Object.fromEntries(Object.entries(readInputs()).map(([name, current]) =>
      [name, { expectedHash: hash(current), contentHash: store(target[name]) }])) });
  const undo = configureRequest(before);
  await f.api.patch(f.root, { nickname: 'unsaved manual change' });
  await assert.rejects(sessions.run('configure', f.root, undo), { code: 'LIBRARY_CHANGES_UNSAVED' });
  assert.equal(f.api.status(f.root).manifest.nickname, 'unsaved manual change');
  assert.equal(f.api.environment.find(f.root, undo.requestId), null);
  await sessions.run('discard', f.root);

  const { environment: undone } = await sessions.run('configure', f.root, undo);
  assert.equal(undone.current, true);
  assert.deepEqual(undone.hashes, inputHashes(before));
  assert.deepEqual(readInputs(), before);
  assert.equal(f.installed().includes('test-c'), false);

  const { environment: redone } = await sessions.run('configure', f.root, configureRequest(after));
  assert.equal(redone.current, true);
  assert.deepEqual(readInputs(), after);
  assert.ok(f.installed().includes('test-c'));

  const removeId = 'env1-' + randomUUID();
  const remove = await sessions.run('begin', f.root, { requireClean: true,
    originalRequest: { requestId: removeId, historyTracking: 'coder-remove' } });
  await sessions.run('mutate', f.root, { action: 'remove', packages: ['test-c'] }, remove.transaction);
  const { dependencyEnvironment: removed } = await sessions.run('end', f.root, undefined, remove.transaction);
  assert.equal(removed.requestId, removeId);
  assert.equal(removed.status, 'completed');
  assert.equal(removed.current, true);
  assert.deepEqual(removed.beforeHashes, inputHashes(after));
  assert.deepEqual(removed.hashes, inputHashes(readInputs()));
  assert.equal(f.installed().includes('test-c'), false);
  await sessions.run('configure', f.root, configureRequest(after));
  assert.ok(f.installed().includes('test-c'));

  f.write(manifestName, { ...JSON.parse(after[manifestName]), type: 'blockly' });
  f.write('project.abi', '{}');
  await assert.rejects(sessions.run('configure', f.root, configureRequest(before)), { code: 'CODER_PROJECT_REQUIRED' });
});

test('Coder source preparation holds saves, and a failed operation restores the previous unsaved tree', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api);
  await f.install('c');
  const baseline = f.read('package.json');
  const { transaction } = await sessions.run('begin', f.root);
  await sessions.run('mutate', f.root, { action: 'remove', packages: ['test-b'] }, transaction);
  assert.equal((await sessions.run('status', f.root)).busy, true);
  let saved = false;
  const saving = sessions.run('save', f.root).then(() => { saved = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved, false);
  assert.equal(f.read('package.json'), baseline);
  await sessions.run('abort', f.root, undefined, transaction);
  await saving;
  assert.deepEqual(f.installed(), ['test-a', 'test-b', 'test-c']);
  assert.equal(f.api.status(f.root).dirty, false);
  assert.deepEqual(Object.keys(JSON.parse(f.read('package.json')).dependencies).sort(), ['test-a', 'test-b', 'test-c']);
  await assert.rejects(sessions.run('mutate', f.root, { action: 'remove', packages: ['test-a'] }, transaction), /expired/);
});

test('local and legacy Coder library removal restores bytes without draft directories', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api);
  const directory = name => path.join(f.root, 'sketch/libraries', name);
  for (const name of ['UserLibrary', 'LegacyLibrary']) {
    fs.mkdirSync(path.join(directory(name), 'src'), { recursive: true });
    fs.writeFileSync(path.join(directory(name), 'src/data.bin'), Buffer.from([0, 255, 17]));
    fs.writeFileSync(path.join(directory(name), 'library.properties'), `name=${name}\nversion=1.0.0`);
  }
  const disk = f.read('package.json'), lock = f.read('package-lock.json');
  const staging = await sessions.run('begin', f.root);
  await sessions.run('removeLocal', f.root, { folderName: 'UserLibrary' }, staging.transaction);
  assert.equal(f.api.status(f.root).dirty, true);
  await sessions.run('end', f.root, undefined, staging.transaction);
  assert.equal(f.api.status(f.root).dirty, false);
  const { transaction } = await sessions.run('begin', f.root);
  await sessions.run('removeLocal', f.root, { folderName: 'LegacyLibrary' }, transaction);
  await sessions.run('abort', f.root, undefined, transaction);
  assert.equal(fs.existsSync(directory('UserLibrary')), false);
  assert.equal(fs.existsSync(directory('LegacyLibrary')), true);
  await f.api.discard(f.root, { reconcile: true });
  assert.equal(fs.existsSync(directory('UserLibrary')), false, 'a completed removal is already saved');
  assert.equal(f.api.status(f.root).dirty, false);
  await f.api.removeLocal(f.root, { folderName: 'LegacyLibrary' });
  await f.api.save(f.root);
  await f.api.discard(f.root, { reconcile: true });
  assert.equal(fs.existsSync(directory('LegacyLibrary')), false);
  assert.equal(f.read('package.json'), disk);
  assert.equal(f.read('package-lock.json'), lock);
  assert.equal(fs.existsSync(path.join(f.root, '.temp')), false);
  await assert.rejects(f.api.removeLocal(f.root, { folderName: '../UserLibrary' }), /Invalid/);
  fs.mkdirSync(directory('UserLibrary'), { recursive: true });
  fs.symlinkSync(directory('UserLibrary'), directory('LinkedLibrary'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.api.removeLocal(f.root, { folderName: 'LinkedLibrary' }), /links/);
  assert.equal(fs.existsSync(directory('UserLibrary')), true);
});

test('Coder metadata-only edit and expired child transaction can be discarded without manifest backups', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api, { timeoutMs: 80 });
  const baseline = f.read('package.json');
  const { transaction } = await sessions.run('begin', f.root);
  await sessions.run('patch', f.root, { coderBoardTemplateDependencies: { schemaVersion: 1, dependencies: {} } }, transaction);
  assert.equal(f.api.status(f.root).dirty, true);
  await new Promise(resolve => setTimeout(resolve, 100));
  // Abort waits for real npm reconciliation; a later discard waits for that too.
  await sessions.run('discard', f.root);
  assert.equal(f.api.status(f.root).dirty, false);
  assert.equal(f.read('package.json'), baseline);
});

test('real npm: cumulative installs/removals, save, discard and no draft files', async t => {
  const f = await fixture(t), { root, api } = f;
  assert.notEqual((await runDependencyWorker(root, { reconcileOnly: true })).unchanged, true, 'local sources must still use npm reconciliation');
  const before = ['package.json', 'package-lock.json'].map(f.read);
  for (const [operation, expected] of [
    [() => f.remove('b'), ['test-a']],
    [() => f.install('c'), ['test-a', 'test-c']],
    [() => f.install('d'), ['test-a', 'test-c', 'test-d']],
    [() => f.install('c2'), ['test-a', 'test-c', 'test-d']],
    [() => f.remove('d'), ['test-a', 'test-c']],
  ]) {
    await operation();
    assert.deepEqual(f.installed(), expected);
    assert.deepEqual(['package.json', 'package-lock.json'].map(f.read), before);
    assert.equal(api.status(root).dirty, true);
  }
  assert.equal(JSON.parse(f.read('node_modules/test-c/package.json')).version, '2.0.0');
  await api.save(root);
  const saved = JSON.parse(f.read('package.json'));
  assert.deepEqual(saved.dependencies, { 'test-a': 'file:local-libraries/a', 'test-c': 'file:local-libraries/c2' });
  assert.deepEqual(JSON.parse(f.read('package-lock.json')).packages[''].dependencies, saved.dependencies);
  assert.equal(api.status(root).dirty, false);
  const snapshot = ['package.json', 'package-lock.json'].map(f.read);
  await f.remove('c'); await f.install('b'); await f.install('d');
  await api.discard(root);
  assert.deepEqual(f.installed(), ['test-a', 'test-c']);
  assert.deepEqual(['package.json', 'package-lock.json'].map(f.read), snapshot);
  assert.equal(api.status(root).dirty, false);
  assert.deepEqual(fs.readdirSync(root).sort(), ['.aily', 'local-libraries', 'node_modules', 'package-lock.json', 'package.json']);
  assert.deepEqual(fs.readdirSync(path.join(root, '.aily')).sort(), ['dependency-recovery', 'project-files.guard']);
  assert.ok(fs.readdirSync(path.join(root, '.aily/dependency-recovery')).every(name => /^environment-[0-9a-f]{64}$/.test(name)),
    'Only checksummed original environment checkpoints are retained; no loose manifest drafts');
});

test('discard follows current disk after Chat restore; save preserves unrelated external metadata', async t => {
  const f = await fixture(t);
  await f.install('c');
  f.write('package.json', { ...JSON.parse(f.read('package.json')), description: 'external edit' });
  await f.api.save(f.root);
  assert.equal(JSON.parse(f.read('package.json')).description, 'external edit');
  await f.remove('a');
  const restored = { name: 'restored-chat-version', dependencies: { 'test-d': 'file:local-libraries/d' } };
  f.write('package.json', restored);
  await f.api.discard(f.root);
  assert.deepEqual(JSON.parse(f.read('package.json')), restored);
  assert.deepEqual(f.installed(), ['test-d']);
});

test('failed real install restores the preceding unsaved tree and does not write root files', async t => {
  const f = await fixture(t);
  await f.remove('b'); await f.install('c');
  const before = ['package.json', 'package-lock.json'].map(f.read);
  await assert.rejects(f.api.mutate(f.root, { action: 'install', packages: ['missing@file:./does-not-exist'] }));
  assert.deepEqual(f.installed(), ['test-a', 'test-c']);
  assert.deepEqual(['package.json', 'package-lock.json'].map(f.read), before);
  await f.api.discard(f.root);
  assert.deepEqual(f.installed(), ['test-a', 'test-b']);
});

test('concurrent requests serialize and package metadata waits for save', async t => {
  const f = await fixture(t);
  await Promise.all([f.install('c'), f.remove('b'), f.install('d')]);
  await f.api.patch(f.root, { blocklyToolboxOrder: ['test-d', 'test-c'] });
  assert.equal(JSON.parse(f.read('package.json')).blocklyToolboxOrder, undefined);
  assert.deepEqual(f.installed(), ['test-a', 'test-c', 'test-d']);
  await f.api.save(f.root);
  assert.deepEqual(JSON.parse(f.read('package.json')).blocklyToolboxOrder, ['test-d', 'test-c']);
});

test('real registry resolution pins pending versions, retains transitives and saves without reinstalling', async t => {
  const f = await fixture(t);
  const http = require('node:http');
  const crypto = require('node:crypto');
  const npmRoot = path.join(process.env.AILY_CHILD_PATH || path.join(__dirname, '../../child'), 'node', process.platform === 'win32' ? 'node_modules/npm' : 'lib/node_modules/npm');
  const tar = require(path.join(npmRoot, 'node_modules/tar'));
  const artifacts = new Map();
  for (const [name, version, dependencies] of [['registry-a', '1.0.0', { 'registry-transitive': '^1.0.0' }], ['registry-b', '1.0.0', {}], ['registry-transitive', '1.0.0', {}]]) {
    const directory = path.join(f.root, 'registry', name);
    fs.mkdirSync(path.join(directory, 'package'), { recursive: true });
    const manifest = { name, version, dependencies };
    fs.writeFileSync(path.join(directory, 'package/package.json'), JSON.stringify(manifest));
    const file = path.join(directory, 'package.tgz');
    await tar.c({ gzip: true, file, cwd: directory }, ['package']);
    const body = fs.readFileSync(file);
    artifacts.set(name, { manifest, body, integrity: `sha512-${crypto.createHash('sha512').update(body).digest('base64')}` });
  }
  let requests = 0;
  const server = http.createServer((request, response) => {
    requests++;
    const name = request.url.split('/')[1], pkg = artifacts.get(name);
    if (!pkg) { response.writeHead(404); response.end(); return; }
    if (request.url.endsWith('.tgz')) { response.end(pkg.body); return; }
    const version = { ...pkg.manifest, dist: { tarball: `http://127.0.0.1:${server.address().port}/${name}/package.tgz`, integrity: pkg.integrity } };
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ name, 'dist-tags': { latest: version.version }, versions: { [version.version]: version } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const options = { registry: `http://127.0.0.1:${server.address().port}`, fetchRetries: 0 };
  const before = ['package.json', 'package-lock.json'].map(f.read);
  await f.api.mutate(f.root, { action: 'install', packages: ['registry-a@latest'], options });
  await f.api.mutate(f.root, { action: 'install', packages: ['registry-b@^1.0.0'], options });
  assert.equal(f.api.status(f.root).manifest.dependencies['registry-a'], '1.0.0');
  assert.equal(f.api.status(f.root).manifest.dependencies['registry-b'], '1.0.0');
  assert.ok(f.installed().includes('registry-transitive'));
  assert.deepEqual(['package.json', 'package-lock.json'].map(f.read), before);
  const installedManifest = path.join(f.root, 'node_modules/registry-a/package.json');
  const originalInode = fs.statSync(installedManifest).ino;
  await f.api.save(f.root);
  assert.equal(fs.statSync(installedManifest).ino, originalInode, 'save must not reinstall an already active library');
  assert.deepEqual(JSON.parse(f.read('package-lock.json')).packages[''].dependencies, JSON.parse(f.read('package.json')).dependencies);
  // A fresh host has no in-memory edit state. Reopening a consistent registry
  // tree can be read-only, while crash leftovers still require real npm repair.
  // Local file dependencies deliberately retain the conservative npm path.
  const clean = { name: 'registry-reopen', version: '1.0.0', type: 'coder', dependencies: { 'registry-a': '1.0.0', 'registry-b': '^1.0.0' } };
  f.write('package.json', clean);
  fs.rmSync(path.join(f.root, 'node_modules'), { recursive: true });
  fs.unlinkSync(path.join(f.root, 'package-lock.json'));
  await runDependencyWorker(f.root, { options, save: true });
  await runDependencyWorker(f.root, { options });
  const baseline = ['package.json', 'package-lock.json'].map(f.read);
  const requestsBeforeReopen = requests;
  assert.equal((await runDependencyWorker(f.root, { options, reconcileOnly: true })).unchanged, true);
  assert.equal(requests, requestsBeforeReopen, 'a consistent tree must not contact the registry');
  assert.deepEqual(['package.json', 'package-lock.json'].map(f.read), baseline);
  fs.unlinkSync(path.join(f.root, 'package-lock.json'));
  assert.equal((await runDependencyWorker(f.root, { options, reconcileOnly: true })).unchanged, true, 'Coder projects without a root lockfile are checked too');
  const extra = path.join(f.root, 'node_modules/crash-leftover');
  fs.mkdirSync(extra); fs.writeFileSync(path.join(extra, 'package.json'), JSON.stringify({ name: 'crash-leftover', version: '1.0.0' }));
  assert.notEqual((await runDependencyWorker(f.root, { options, reconcileOnly: true })).unchanged, true);
  assert.equal(fs.existsSync(extra), false);
  fs.rmSync(path.join(f.root, 'node_modules/registry-transitive'), { recursive: true });
  assert.notEqual((await runDependencyWorker(f.root, { options, reconcileOnly: true })).unchanged, true);
  assert.equal(JSON.parse(f.read('node_modules/registry-transitive/package.json')).version, '1.0.0');
  // A stale hidden lockfile must not hide metadata edited in place.
  const manifestPath = path.join(f.root, 'node_modules/registry-a/package.json');
  const original = fs.readFileSync(manifestPath, 'utf8');
  fs.writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(original), version: '0.0.1' }));
  assert.notEqual((await runDependencyWorker(f.root, { options, reconcileOnly: true })).unchanged, true);
  fs.writeFileSync(manifestPath, original);
  // Even a clean actual tree must honor a restored saved manifest's removals.
  f.write('package.json', { ...clean, dependencies: { 'registry-b': '^1.0.0' } });
  const fresh = new LibraryDependencies();
  await fresh.discard(f.root, { reconcile: true });
  assert.deepEqual(f.installed(), ['registry-b']);
});


test('confirmed library undo and redo reinstall exact dependencies and lock, retaining unrelated settings', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api);
  const { token } = await sessions.run('historyBegin', f.root, { packages: ['test-b', 'test-c@file:local-libraries/c'] });
  t.after(() => f.api.history.entries.has(token) && f.api.history.discard(f.root, token));
  const before = f.read('package-lock.json');
  await sessions.run('mutate', f.root, { action: 'remove', packages: ['test-b'] });
  await sessions.run('mutate', f.root, { action: 'install', packages: ['test-c@file:local-libraries/c'] });
  const after = f.read('package-lock.json');
  assert.equal((await sessions.run('historyCommit', f.root, { token })).changed, true);
  f.write('package.json', { ...JSON.parse(f.read('package.json')), nickname: 'retained user setting', codeHash: 'latest-build' });
  for (const forward of [false, true, false, true]) {
    await sessions.run('historyRestore', f.root, { token, forward });
    assert.deepEqual(f.installed(), forward ? ['test-a', 'test-c'] : ['test-a', 'test-b']);
    assert.equal(f.read('package-lock.json'), forward ? after : before);
    assert.equal(JSON.parse(f.read('package.json')).nickname, 'retained user setting');
    assert.equal(JSON.parse(f.read('package.json')).codeHash, 'latest-build');
    assert.equal(f.api.status(f.root).busy, false);
  }
});

test('library undo refuses newer dependency edits and leaves canonical local source edits alone', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api);
  const { token } = await sessions.run('historyBegin', f.root, { packages: ['test-b'] });
  t.after(() => f.api.history.discard(f.root, token));
  await sessions.run('mutate', f.root, { action: 'remove', packages: ['test-b'] });
  await sessions.run('historyCommit', f.root, { token });
  const manifest = f.read('package.json');
  f.write('package.json', { ...JSON.parse(manifest), dependencies: { 'test-a': 'file:local-libraries/a', 'test-c': 'file:local-libraries/c' } });
  await assert.rejects(sessions.run('historyRestore', f.root, { token, forward: false }), { code: 'LIBRARY_HISTORY_CONFLICT' });
  assert.equal(JSON.parse(f.read('package.json')).dependencies['test-c'], 'file:local-libraries/c');
  f.write('package.json', manifest);
  await sessions.run('historyRestore', f.root, { token, forward: false });
  const localEdit = path.join(f.root, 'local-libraries/b/user-edit.h');
  fs.writeFileSync(localEdit, 'new user source');
  await sessions.run('historyRestore', f.root, { token, forward: true });
  assert.equal(fs.readFileSync(localEdit, 'utf8'), 'new user source');
});


test('local library undo preserves link topology and never deletes preexisting canonical source', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api);
  const logical = path.join(f.root, 'node_modules', 'test-b'), source = path.join(f.root, 'local-libraries', 'b');
  fs.rmSync(logical, { force: true, recursive: true });
  fs.symlinkSync(source, logical, process.platform === 'win32' ? 'junction' : 'dir');
  const { token } = await sessions.run('historyBegin', f.root, { packages: ['test-b'] });
  t.after(() => f.api.history.discard(f.root, token));
  await sessions.run('mutate', f.root, { action: 'remove', packages: ['test-b'] });
  await sessions.run('historyCommit', f.root, { token });
  await sessions.run('historyRestore', f.root, { token, forward: false });
  assert.equal(fs.realpathSync(logical), fs.realpathSync(source));
  assert.ok(fs.lstatSync(logical).isSymbolicLink());
  await sessions.run('historyRestore', f.root, { token, forward: true });
  assert.ok(fs.existsSync(path.join(source, 'package.json')));
  assert.equal(fs.existsSync(logical), false);
});


test('library undo never rolls back over dependency edits made by an external writer during npm', async t => {
  const f = await fixture(t), sessions = new LibraryDependencySessions(f.api);
  const { token } = await sessions.run('historyBegin', f.root, { packages: ['test-b'] });
  t.after(() => f.api.history.discard(f.root, token));
  await sessions.run('mutate', f.root, { action: 'remove', packages: ['test-b'] });
  await sessions.run('historyCommit', f.root, { token });
  const run = f.api.run;
  f.api.run = async (root, request) => {
    const result = await run(root, request);
    f.write('package.json', {...f.api.read(root), dependencies:{...f.api.read(root).dependencies, 'test-c':'file:local-libraries/c'}});
    return result;
  };
  await assert.rejects(sessions.run('historyRestore', f.root, { token, forward: false }), {code:'LIBRARY_DEPENDENCY_INPUT_CHANGED'});
  assert.equal(f.api.read(f.root).dependencies['test-c'], 'file:local-libraries/c');
});
