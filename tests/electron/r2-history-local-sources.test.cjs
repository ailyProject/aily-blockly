const assert = require('node:assert/strict');
const { execFileSync, fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { buildSync } = require('esbuild');
const { digest } = require('../../electron/library-dependency-conflicts');
const { LibraryDependencies } = require('../../electron/library-dependencies');
const { historyEnvironmentDigest } = require('../../electron/library-history-local-sources');
const { openProjectSyncStorage, openProjectSyncStorageBridge } = require('../../electron/project-sync-storage');

const packageName = '@aily-project/lib-r2-history';
const packageRoot = `local-libraries/${packageName}`;
const installedRoot = `node_modules/${packageName}`;
const source = `${packageRoot}/src/binary.dat`;
const readme = `${packageRoot}/README.md`;
const oldSource = Buffer.from([0, 1, 255, 253]);
const newSource = Buffer.from([255, 0, 254, 3]);
const guard = () => {};
const invalid = { code: 'LIBRARY_ENVIRONMENT_INVALID' };
const recoveryConflict = { code: 'LIBRARY_HISTORY_RECOVERY_CONFLICT' };
let testRoot, kernel, bundle;

test.before(() => {
  const parent = path.resolve('tests/test-results/r2-history-local-sources');
  fs.mkdirSync(parent, { recursive: true });
  testRoot = fs.mkdtempSync(path.join(parent, 'run-'));
  bundle = path.join(testRoot, 'kernel.cjs');
  const domain = path.resolve('tests/electron/fixtures/r0-publication-domain-exports.ts');
  buildSync({ entryPoints: ['tests/electron/fixtures/r0-publication-kernel.ts'], bundle: true, platform: 'node',
    format: 'cjs', target: 'node22', outfile: bundle, logLevel: 'silent', alias: {
      '@domain/project/public-api': domain, '@domain/project/project-data/public-api': domain,
    } });
  kernel = require(bundle);
});

test.after(() => { if (testRoot) fs.rmSync(testRoot, { recursive: true, force: true }); });

async function fixture(t, run, { localSources, spec = `file:./${packageRoot}`, originalSpec = '1.0.0',
  legacy = false, deferStart = false, originalOrder, targetOrder } = {}) {
  const root = fs.mkdtempSync(path.join(testRoot, 'project-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const absolute = relative => path.join(root, relative);
  const read = relative => fs.readFileSync(absolute(relative));
  const write = (relative, bytes, mode = 0o644) => {
    fs.mkdirSync(path.dirname(absolute(relative)), { recursive: true });
    fs.writeFileSync(absolute(relative), bytes, { mode });
  };
  execFileSync(process.execPath, [path.resolve('tests/electron/fixtures/r0-publication-worker.cjs'), 'fixture', root, bundle]);
  const input = JSON.parse(read('r0-input.json'));
  const original = JSON.stringify({ name: 'r2-project', dependencies: { [packageName]: originalSpec }, blocklyToolboxOrder: originalOrder });
  const target = JSON.stringify({ name: 'r2-project', dependencies: { [packageName]: spec }, blocklyToolboxOrder: targetOrder });
  const originalLock = '{"lockfileVersion":3,"packages":{}}';
  write('package.json', original);
  write('package-lock.json', originalLock);
  write(`${packageRoot}/package.json`, JSON.stringify({ name: packageName, version: '1.0.0' }));
  write(readme, 'untouched original source');
  write(source, oldSource, 0o640);
  write(`${installedRoot}/retained.txt`, 'installed original');
  const mode = fs.statSync(absolute(source)).mode & 0o777;
  const contentHash = digest(newSource);
  const plan = { version: 1, requestId: 'r2-env-' + randomUUID(), operation: 'history-environment',
    files: { 'package.json': { expectedHash: digest(original), content: target },
      'package-lock.json': { expectedHash: digest(originalLock), content: originalLock } },
    localSources: localSources ?? { [source]: { expectedHash: digest(oldSource), expectedMode: mode, contentHash, mode: 0o751 } } };
  const object = `.workspace-history/objects/${contentHash.slice(7, 9)}/${contentHash.slice(7)}.blob`;
  write(object, newSource);
  const storage = await openProjectSyncStorage(root, guard);
  const request = { version: 2, requestId: 'pub2-' + randomUUID(), operation: 'history_restore',
    inputDigest: digest('original publication'), historyEnvironmentDigest: historyEnvironmentDigest(plan) };
  if (legacy) {
    delete request.historyEnvironmentDigest;
    delete plan.localSources;
  }
  const operations = new kernel.AbsOperationJournal(storage, root);
  if (deferStart) return { root, absolute, read, write, original, target, originalLock, storage, operations, plan, request,
    libraries: new LibraryDependencies({ run }) };
  const { ref } = await operations.beginDocumentSave({ request, document: input.baseProjection.document, disk: input.next.expected }, guard);
  return { root, absolute, read, write, original, target, mode, object, storage, operations, plan: { ...plan, programRef: ref },
    libraries: new LibraryDependencies({ run }) };
}

async function failNative(ctx) {
  const { programRef, requestId } = ctx.plan;
  const application = new kernel.AbsApplicationJournal(ctx.storage, ctx.root);
  await application.completeNativeSave(programRef, { projectSaved: false, generatedCodePublished: false, partial: false,
    publication: { status: 'NOT_COMMITTED' }, requiresReload: false, code: 'ABS_OPERATION_CANCELLED', cancelled: true }, guard);
  await ctx.operations.restored(programRef.operationId, guard);
  const observation = await application.observeNativeSave(programRef.request, guard);
  return { requestId, programRef, observation };
}

test('legacy History cannot add a canonical local library before its files exist', async t => {
  let calls = 0;
  const ctx = await fixture(t, async () => { calls++; }, { legacy: true, spec: `file:${packageRoot}` });
  const metadata = ctx.read(`${packageRoot}/package.json`);
  fs.unlinkSync(ctx.absolute(`${packageRoot}/package.json`));
  for (const [file, contents] of Object.entries({
    'package.json': metadata, 'toolbox.json': '{}', 'block.json': '[]', 'generator.js': '// generator',
  })) {
    await assert.rejects(ctx.libraries.configure(ctx.root, ctx.plan), error =>
      error.code === invalid.code && error.message.includes(packageName) && error.message.includes(file));
    assert.equal(calls, 0);
    assert.equal(ctx.read('package.json').toString(), ctx.original);
    assert.equal(ctx.libraries.environment.find(ctx.root, ctx.plan.requestId), null);
    assert.deepEqual(await ctx.libraries.pendingEnvironment(ctx.root), []);
    ctx.write(`${packageRoot}/${file}`, contents);
  }
  const result = await ctx.libraries.configure(ctx.root, ctx.plan);
  assert.deepEqual(result.historyRuntimeLibraries, [packageName]);
  assert.equal(result.environment.status, 'completed');
});

test('source-only History still requires a reload when the canonical dependency did not change', async t => {
  const ctx = await fixture(t, async () => {}, { originalSpec: `file:./${packageRoot}` });
  assert.equal(ctx.original, ctx.target);
  const result = await ctx.libraries.configure(ctx.root, ctx.plan);
  assert.deepEqual(result.historyRuntimeLibraries, [packageName]);
  assert.deepEqual(ctx.read(source), newSource);
});

test('History can leave a missing library unchanged, remove its local binding or select an external source', async t => {
  for (const spec of [`file:${packageRoot}`, '1.0.0', 'file:../external']) {
    const ctx = await fixture(t, async () => {}, { legacy: true, originalSpec: `file:./${packageRoot}`, spec });
    const result = await ctx.libraries.configure(ctx.root, ctx.plan);
    assert.equal(result.historyRuntimeLibraries, undefined);
    assert.equal(result.environment.status, 'completed');
  }
});

test('exact binary sources and permissions reach npm after journal preservation and before runtime preparation', async t => {
  const steps = [];
  const ctx = await fixture(t, async (_, request) => {
    assert.deepEqual(ctx.read(source), newSource);
    assert.equal((fs.statSync(ctx.absolute(source)).mode & (process.platform === 'win32' ? 0o200 : 0o777)),
      process.platform === 'win32' ? 0o200 : 0o751);
    assert.equal(JSON.parse(ctx.read('package.json')).dependencies[packageName], `file:./${packageRoot}`);
    const original = ctx.libraries.environment.find(ctx.root, ctx.plan.requestId);
    const archive = path.join(original.folder, 'trees', digest(packageRoot).slice(7));
    assert.deepEqual(fs.readFileSync(path.join(archive, 'src/binary.dat')), oldSource);
    assert.equal(fs.readFileSync(path.join(original.folder, 'trees', digest(installedRoot).slice(7), 'retained.txt'), 'utf8'), 'installed original');
    if (request.materializeSources) assert.deepEqual(request.historyCanonicalSources, [packageRoot]);
    steps.push(request.materializeSources ? 'sources' : 'npm');
  });
  const bridge = await openProjectSyncStorageBridge(ctx.root, guard);
  assert.equal(bridge.readHistoryObjectBytes, undefined, 'binary storage remains private to Main');
  const first = await ctx.libraries.configure(ctx.root, ctx.plan);
  assert.deepEqual(first.historyRuntimeLibraries, [packageName]);
  assert.equal(first.environment.current, true);
  assert.equal(first.environment.status, 'completed');
  assert.deepEqual(steps, ['npm', 'sources']);
  const replay = await ctx.libraries.configure(ctx.root, ctx.plan);
  assert.deepEqual(replay.historyRuntimeLibraries, [packageName]);
  assert.equal(replay.environment.status, 'completed');
  await assert.rejects(ctx.libraries.configure(ctx.root, { ...ctx.plan, localSources: {
    [source]: { ...ctx.plan.localSources[source], mode: 0o777 },
  } }), invalid);
  await assert.rejects(ctx.libraries.configure(ctx.root, { ...ctx.plan,
    programRef: { ...ctx.plan.programRef, operationId: randomUUID() } }), invalid);
  assert.deepEqual(steps, ['npm', 'sources'], 'reuse never starts npm again');
});

test('a failed npm reconcile restores source and installed checkpoints before returning', async t => {
  const ctx = await fixture(t, async () => {
    assert.deepEqual(ctx.read(source), newSource);
    fs.rmSync(ctx.absolute(installedRoot), { recursive: true });
    fs.symlinkSync(ctx.absolute(packageRoot), ctx.absolute(installedRoot), process.platform === 'win32' ? 'junction' : 'dir');
    throw Error('fixture npm failure');
  });
  await assert.rejects(ctx.libraries.configure(ctx.root, ctx.plan), /fixture npm failure/);
  const pending = ctx.libraries.environment.find(ctx.root, ctx.plan.requestId);
  assert.deepEqual(pending.record.request.programRef, ctx.plan.programRef);
  assert.deepEqual(pending.record.request.localSources, ctx.plan.localSources);
  assert.equal((await ctx.libraries.pendingEnvironment(ctx.root)).length, 1);
  assert.equal((await ctx.libraries.observeEnvironment(ctx.root, ctx.plan)).environment.status, 'restored');
  assert.equal(ctx.read('package.json').toString(), ctx.original);
  assert.deepEqual(ctx.read(source), oldSource);
  assert.equal(fs.statSync(ctx.absolute(source)).mode & 0o777, ctx.mode);
  assert.equal(ctx.read(`${installedRoot}/retained.txt`).toString(), 'installed original');
  assert.equal(fs.lstatSync(ctx.absolute(installedRoot)).isSymbolicLink(), false);
  const settlement = await failNative(ctx);
  const before = fs.readdirSync(pending.folder).sort();
  assert.equal((await ctx.libraries.settleLinkedEnvironment(ctx.root, settlement)).environment.status, 'restored');
  assert.deepEqual(await ctx.libraries.pendingEnvironment(ctx.root), []);
  assert.deepEqual(fs.readdirSync(pending.folder).sort(), [...before, 'program-resolution.json'].sort(),
    'the already restored local sources are not restored a second time');
});

test('native failure never replays a terminal rollback over later manual changes to local sources', async t => {
  const ctx = await fixture(t, async () => {});
  await ctx.libraries.configure(ctx.root, ctx.plan);
  const settlement = await failNative(ctx);
  const manual = Buffer.from('later manual edit');
  ctx.write(source, manual);
  await assert.rejects(ctx.libraries.settleLinkedEnvironment(ctx.root, settlement), recoveryConflict);
  assert.deepEqual(ctx.read(source), manual);
  assert.equal(ctx.read('package.json').toString(), ctx.target);
  ctx.write(source, newSource);
  assert.equal((await ctx.libraries.settleLinkedEnvironment(ctx.root, settlement)).environment.status, 'restored');
  assert.deepEqual(ctx.read(source), oldSource);
});

test('native failure rolls back a completed local-source environment with the latest toolbox order', async t => {
  const ctx = await fixture(t, async () => {}, { originalOrder: ['control', 'logic'], targetOrder: ['logic', 'control'] });
  await ctx.libraries.configure(ctx.root, ctx.plan);
  assert.deepEqual(JSON.parse(ctx.read('package.json')).blocklyToolboxOrder, ['logic', 'control']);
  const settlement = await failNative(ctx);
  const toolbox = { ...JSON.parse(ctx.target), blocklyToolboxOrder: ['control', 'sensors', 'logic'] };
  const config = { ...toolbox, macros: ['FEATURE=1'] };
  ctx.write('package.json', JSON.stringify(config));
  await assert.rejects(ctx.libraries.settleLinkedEnvironment(ctx.root, settlement), recoveryConflict);
  assert.deepEqual(JSON.parse(ctx.read('package.json')), config);
  assert.deepEqual(ctx.read(source), newSource);

  ctx.write('package.json', JSON.stringify(toolbox));
  const { environment } = await ctx.libraries.settleLinkedEnvironment(ctx.root, settlement);
  assert.equal(environment.status, 'restored');
  assert.equal(environment.current, true);
  assert.deepEqual(JSON.parse(ctx.read('package.json')), { ...JSON.parse(ctx.original), blocklyToolboxOrder: toolbox.blocklyToolboxOrder });
  assert.deepEqual(ctx.read(source), oldSource);
});

for (const outcome of ['success', 'failure']) test(`History preserves edits to an untouched local file after npm ${outcome}`, async t => {
  const ctx = await fixture(t, async (_, request) => {
    if (request.materializeSources) return;
    ctx.write(readme, 'user edit made during npm');
    if (outcome === 'failure') throw Error('npm worker failed');
  });
  await assert.rejects(ctx.libraries.configure(ctx.root, ctx.plan), recoveryConflict);
  assert.equal((await ctx.libraries.observeEnvironment(ctx.root, ctx.plan)).environment.status, 'unknown');
  assert.equal(ctx.read(readme).toString(), 'user edit made during npm');
  assert.deepEqual(ctx.read(source), newSource);
  assert.equal(ctx.read('package.json').toString(), ctx.target);
  assert.equal((await ctx.libraries.pendingEnvironment(ctx.root)).length, 1);

  const settlement = await failNative(ctx);
  ctx.write(readme, 'untouched original source');
  assert.equal((await ctx.libraries.settleLinkedEnvironment(ctx.root, settlement)).environment.status, 'restored');
  assert.deepEqual(ctx.read(source), oldSource);
});

test('cold rollback after a real interrupted Main waits for later source and configuration edits', { timeout: 10_000 }, async t => {
  const ctx = await fixture(t, async () => assert.fail('Recovery must not run npm'),
    { deferStart: true, originalOrder: ['control', 'logic'], targetOrder: ['logic', 'control'] });
  ctx.write('plan.json', JSON.stringify({ request: ctx.request, plan: ctx.plan }));
  const { AILY_LIBRARY_HOST_PID, ...env } = process.env;
  const worker = fork(path.resolve('tests/electron/fixtures/r2-interrupted-history-source-worker.cjs'), [ctx.root, bundle, ctx.absolute('plan.json')], { env });
  const exit = once(worker, 'exit');
  t.after(async () => { if (worker.exitCode === null && !worker.signalCode) { worker.kill('SIGKILL'); await exit; } });
  const [programRef] = await Promise.race([once(worker, 'message'), exit.then(() => assert.fail('Main exited before npm was paused'))]);
  assert.deepEqual(ctx.read(source), newSource);
  worker.kill('SIGKILL');
  await exit;
  const application = new kernel.AbsApplicationJournal(ctx.storage, ctx.root);
  const observation = await application.observeNativeSave(ctx.request, guard);
  const unpublishedSource = await ctx.operations.inspectUnpublishedDocumentSave(programRef, guard);
  assert.equal(observation.state, 'pending');
  assert.equal(unpublishedSource?.kind, 'source-not-published');
  const input = { requestId: ctx.plan.requestId, programRef, observation, unpublishedSource };
  const retained = ctx.libraries.environment.find(ctx.root, ctx.plan.requestId);
  const checkpoint = fs.readdirSync(retained.folder).sort();

  ctx.write(readme, 'changed in an external editor');
  await assert.rejects(ctx.libraries.settleLinkedEnvironment(ctx.root, input), recoveryConflict);
  assert.equal(ctx.read(readme).toString(), 'changed in an external editor');
  assert.deepEqual(ctx.read(source), newSource);
  assert.equal(ctx.read('package.json').toString(), ctx.target);
  assert.deepEqual(fs.readdirSync(retained.folder).sort(), checkpoint, 'no rollback inputs are displaced');

  ctx.write(readme, 'untouched original source');
  const newFile = `${packageRoot}/src/manual-note.txt`;
  ctx.write(newFile, 'new source file after the interruption');
  await assert.rejects(ctx.libraries.settleLinkedEnvironment(ctx.root, input), recoveryConflict);
  assert.equal(ctx.read(newFile).toString(), 'new source file after the interruption');
  fs.unlinkSync(ctx.absolute(newFile));
  ctx.write('package-lock.json', '{"lockfileVersion":3,"packages":{"manual":{}}}');
  await assert.rejects(ctx.libraries.settleLinkedEnvironment(ctx.root, input), recoveryConflict);
  ctx.write('package-lock.json', ctx.originalLock);
  const target = JSON.parse(ctx.target);
  for (const [field, value] of Object.entries({
    projectConfig: { PartitionScheme: 'manual' }, macros: ['FEATURE=1'], type: 'coder', entry: 'Main.ino', arduinoSketch: true,
  })) {
    const updated = { ...target, [field]: value };
    ctx.write('package.json', JSON.stringify(updated));
    await assert.rejects(ctx.libraries.settleLinkedEnvironment(ctx.root, input), recoveryConflict, field);
    assert.deepEqual(JSON.parse(ctx.read('package.json')), updated);
    assert.deepEqual(ctx.read(source), newSource);
  }

  ctx.write('package.json', '{ incomplete manual edit');
  await assert.rejects(ctx.libraries.settleLinkedEnvironment(ctx.root, input), recoveryConflict);
  // Clearing the toolbox ordering is independent of the checkpoint, even if it changed the order.
  delete target.blocklyToolboxOrder;
  ctx.write('package.json', JSON.stringify(target));
  const originalReadme = fs.statSync(ctx.absolute(readme)).ino;
  for (let iteration = 0; iteration < 2; iteration++) {
    const { environment } = await ctx.libraries.settleLinkedEnvironment(ctx.root, input);
    assert.equal(environment.status, 'restored');
    assert.equal(environment.current, true);
  }
  assert.deepEqual(ctx.read(source), oldSource);
  assert.deepEqual(JSON.parse(ctx.read('package.json')), { name: 'r2-project', dependencies: { [packageName]: '1.0.0' } });
  assert.equal(fs.statSync(ctx.absolute(readme)).ino, originalReadme, 'unrelated source files are not moved or rewritten');
});

test('sources outside a canonical target dependency and altered objects fail before any environment write', async t => {
  let calls = 0;
  const malformed = await fixture(t, () => { calls++; }, { spec: '../../unowned' });
  await assert.rejects(malformed.libraries.configure(malformed.root, malformed.plan), invalid);
  const corrupt = await fixture(t, () => { calls++; });
  corrupt.write(corrupt.object, Buffer.from([255, 1, 252]));
  await assert.rejects(corrupt.libraries.configure(corrupt.root, corrupt.plan), { code: 'ABS_CANDIDATE_OBJECT_INVALID' });
  const wrongBinding = await fixture(t, () => { calls++; });
  const versionChanged = { ...wrongBinding.plan, files: {
    ...wrongBinding.plan.files, 'package.json': { ...wrongBinding.plan.files['package.json'], content: wrongBinding.target + ' ' },
  } };
  await assert.rejects(wrongBinding.libraries.configure(wrongBinding.root, versionChanged), { code: 'LIBRARY_ENVIRONMENT_UNCERTAIN' });
  for (const ctx of [malformed, corrupt, wrongBinding]) {
    assert.equal(ctx.libraries.environment.find(ctx.root, ctx.plan.requestId), null);
    assert.equal(ctx.read('package.json').toString(), ctx.original);
    assert.deepEqual(ctx.read(source), oldSource);
  }
  assert.equal(calls, 0);
});
