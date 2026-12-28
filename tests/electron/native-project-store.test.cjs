const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { buildSync } = require('esbuild');
const { openProjectSyncStorage } = require('../../electron/project-sync-storage');

const repo = path.resolve(__dirname, '../..'), domain = path.join(__dirname, 'fixtures/r0-publication-domain-exports.ts');
const source = buildSync({ absWorkingDir: repo, stdin: { loader: 'ts', resolveDir: repo, contents: `
  export * from './tests/electron/fixtures/r0-publication-kernel';
  export * from './src/app/integrations/blockly/abs/native-project-store';
  export {restoreAbsProjectCaches} from './src/app/integrations/blockly/abs/abs-project-open';
  export {readSavedProjectProgram} from './src/app/integrations/blockly/abs/abs-program-reader';
` }, bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node22',
  alias: { '@domain/project/public-api': domain, '@domain/project/project-data/public-api': domain } });
const kernel = { exports: {} };
new Function('module', 'exports', 'require', source.outputFiles[0].text)(kernel, kernel.exports, require);
const { commitNativeProject, readNativeProject, readNativeProjectCommit, nativeProjectEvidence,
  AbsOperationJournal, AbsApplicationJournal, nativeSaveIdentity, hashAbsText, observeNativePublication,
  restoreAbsProjectCaches, readSavedProjectProgram, recoverAbsProjectOperation } = kernel.exports;
const guard = () => {};
const document = (v = 1) => ({ schemaVersion: 3, activePageId: 'main',
  pages: ['main', 'other'].map(id => ({ id, content: { blocks: { blocks: [{ type: 'custom', id, extension: { v } }] } } })),
  sharedModel: { variables: [{ id: 'v', name: 'T' }], procedureBlocks: [] }, extra: { v } });
const abi = v => JSON.stringify(document(v));

async function fixture(t, initial = null) {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-project-')));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const file = name => path.join(project, name);
  fs.writeFileSync(file('package.json'), '{"name":"native-test","type":"blockly"}');
  if (initial !== null) fs.writeFileSync(file('project.abi'), initial);
  const port = await openProjectSyncStorage(project, guard);
  assert.equal(port.nativeProjectVersion, 1);
  return { project, file, port };
}

test('native save, duplicate acknowledgement, external CAS and missing-file recovery preserve the complete document', async t => {
  const { port, file, project } = await fixture(t);
  const input = { abi: abi(1), expectedAbi: null, requestId: randomUUID() };
  const first = await commitNativeProject(port, input, guard);
  assert.deepEqual(await commitNativeProject(port, input, guard), first);
  assert.deepEqual(await readNativeProjectCommit(port, input.requestId, guard), first);
  await assert.rejects(commitNativeProject(port, { ...input, abi: abi(2) }, guard), { code: 'NATIVE_PROJECT_CONFLICT' });
  assert.equal(await restoreAbsProjectCaches(port, project, guard), input.abi);
  for (const key of ['project.abs', 'project.abs.map.json', 'committed.json', 'native-prepared.json']) assert.equal(await port.read(key), null);
  fs.rmSync(file('project.abi'));
  assert.equal((await readNativeProject(port, guard)).abi, input.abi);
  fs.writeFileSync(file('project.abi'), abi(3));
  await assert.rejects(commitNativeProject(port, { abi: abi(2), expectedAbi: input.abi, requestId: randomUUID() }, guard),
    { code: 'NATIVE_PROJECT_CONFLICT' });
  assert.equal((await readNativeProject(port, guard)).generation, null);
  assert.equal(await port.read('project.abi'), abi(3));
});

test('migration retains exact damaged draft and map, then exports ABI plus manifest without inspecting public companions', async t => {
  const { project, file, port } = await fixture(t, abi(1));
  const invalid = Buffer.from([0xff, 0, 0x80, 0xfe]);
  for (const name of ['project.abs', 'project.abs.map.json']) fs.writeFileSync(file(name), invalid);
  fs.mkdirSync(file('.aily/abs-sync'), { recursive: true });
  fs.writeFileSync(file('.aily/abs-sync/committed.json'), invalid);
  assert.equal(await restoreAbsProjectCaches(port, project, guard, { preferSavedAbi: true }), abi(1));
  const legacyExport = await readSavedProjectProgram(project, guard, port);
  assert.deepEqual(legacyExport.files, { 'project.abi': abi(1), 'project.abs': null, 'project.abs.map.json': null });
  await commitNativeProject(port, { requestId: randomUUID(), expectedAbi: abi(1), abi: abi(2) }, guard);
  const copies = fs.readdirSync(file('.aily/abs-sync/recoveries')).filter(n => n.endsWith('.bin'));
  assert.equal(copies.length, 2);
  for (const name of copies) assert.deepEqual(fs.readFileSync(file('.aily/abs-sync/recoveries/' + name)), invalid);
  for (const name of ['project.abs', 'project.abs.map.json']) assert.deepEqual(fs.readFileSync(file(name)), invalid);
  const exported = await readSavedProjectProgram(project, guard, port);
  assert.equal(exported.source, 'native');
  assert.deepEqual(exported.files, { 'project.abi': abi(2), 'project.abs': null, 'project.abs.map.json': null });
  assert.equal(JSON.parse(exported.packageText).name, 'native-test');
  await assert.rejects(port.withLock(access => access.replace('prepared.json', null, '{}')), { code: 'NATIVE_PROJECT_REQUIRED' });
});

test('a cold loader can check byte-identical saved ABI under lock without writing any project file', async t => {
  const { project, file, port } = await fixture(t, abi(1));
  const { replaceProjectText } = require('../../electron/project-file-writer');
  await commitNativeProject(port, { requestId: randomUUID(), abi: abi(2), expectedAbi: abi(1) }, guard);
  const cold = await openProjectSyncStorage(project, guard);
  assert.equal(await recoverAbsProjectOperation(cold, project, guard), null);
  const content = await restoreAbsProjectCaches(cold, project, guard, { preferSavedAbi: true });
  assert.equal(content, abi(2));
  const before = fs.statSync(file('project.abi'), { bigint: true });
  const request = { projectPath: project, fileName: 'project.abi', expectedHash: await hashAbsText(content), content };
  assert.equal((await replaceProjectText(request, guard)).status, 'COMMITTED');
  assert.equal((await replaceProjectText({ ...request, backup: 'project-data' }, guard)).code, 'NATIVE_PROJECT_REQUIRED');
  assert.equal((await replaceProjectText({ ...request, content: content + ' ' }, guard)).code, 'NATIVE_PROJECT_REQUIRED');
  assert.equal((await replaceProjectText({ ...request, expectedHash: await hashAbsText(abi(1)) }, guard)).status, 'CONFLICT');
  const after = fs.statSync(file('project.abi'), { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(await cold.read('project.abi'), content);
  assert.equal(await cold.read('project.abs'), null);
  assert.equal(await cold.read('project.abs.map.json'), null);
});

test('an ABS-only legacy project imports complete state once and retains the original draft and damaged orphan map', async t => {
  const { project, file, port } = await fixture(t);
  const original = { schemaVersion: 3, activePageId: 'main', openedPageIds: ['main'], sharedModel: { procedureBlocks: [] },
    pages: [{ id: 'main', title: 'Main', content: { blocks: { blocks: [
      { id: 'setup', type: 'root', fields: { TEXT: 'original' } },
    ] } } }, { id: 'other', title: 'Other', content: { blocks: { blocks: [] } }, extension: 'retained' }] };
  const generation = randomUUID();
  const projection = await kernel.exports.createAbsProjection(kernel.exports.composeBlocklyPage(original, 'main'), {
    document: original, generation, baselineRef: kernel.exports.absBaselineKey(generation),
    scope: { projectKey: project, pageId: 'main' }, savedAbiHash: await hashAbsText(kernel.exports.absJson(original)),
  });
  const invalid = Buffer.from([0xff, 0, 0x81]);
  fs.writeFileSync(file('project.abs'), projection.abs);
  fs.writeFileSync(file('project.abs.map.json'), invalid);
  const restored = await restoreAbsProjectCaches(port, project, guard, { preferSavedAbi: true });
  assert.deepEqual(JSON.parse(restored).pages, original.pages);
  assert.equal(await port.read('project.abs'), projection.abs);
  assert.deepEqual(fs.readFileSync(file('project.abs.map.json')), invalid);
  assert.equal(await port.read('committed.json'), null);
  const pointer = await port.read('native-project.json');
  assert.ok(pointer);
  fs.writeFileSync(file('project.abs'), 'independent draft after migration');
  const cold = await openProjectSyncStorage(project, guard);
  assert.equal(await restoreAbsProjectCaches(cold, project, guard), restored);
  assert.equal(await cold.read('native-project.json'), pointer);
  assert.equal(await cold.read('project.abs'), 'independent draft after migration');
  assert.deepEqual(fs.readFileSync(file('project.abs.map.json')), invalid);
});

test('native publication and export leave a pending legacy writer and the live canvas untouched', async t => {
  const { project, file, port } = await fixture(t, abi(1));
  fs.mkdirSync(file('.aily/abs-sync'), { recursive: true });
  fs.writeFileSync(file('.aily/abs-sync/prepared.json'), 'owned by an existing writer');
  fs.writeFileSync(file('project.abs'), 'another draft');
  const input = { requestId: randomUUID(), expectedAbi: abi(1), abi: abi(2) };
  await assert.rejects(commitNativeProject(port, input, guard), { code: 'ABS_TRANSACTION_PENDING' });
  await assert.rejects(readSavedProjectProgram(project, guard, port), { code: 'ABS_TRANSACTION_PENDING' });
  assert.equal(await port.read('prepared.json'), 'owned by an existing writer');
  assert.equal(await port.read('native-project.json'), null);
  assert.equal(await port.read('native-prepared.json'), null);
  assert.equal(await port.read('project.abi'), abi(1));
  assert.equal(await port.read('project.abs'), 'another draft');
});

for (const [failAt, expected] of [['project.abi', 1], ['native-project.json', 2]]) {
  test('cold recovery after interruption before writing ' + failAt, async t => {
    const { project, port } = await fixture(t, abi(1));
    const interrupted = { ...port, withLock: action => port.withLock(access => action({ ...access,
      replace: async (key, ...args) => {
        if (key === failAt) throw new Error('simulated process interruption');
        return access.replace(key, ...args);
      } })) };
    const input = { abi: abi(2), requestId: randomUUID(), expectedAbi: abi(1) };
    await assert.rejects(commitNativeProject(interrupted, input, guard), /simulated/);
    assert.ok(await port.read('native-prepared.json'));
    const cold = await openProjectSyncStorage(project, guard);
    assert.equal(await restoreAbsProjectCaches(cold, project, guard), abi(expected));
    assert.equal(await cold.read('native-prepared.json'), null);
    assert.equal(!!await readNativeProjectCommit(cold, input.requestId, guard), expected === 2);
  });
}

test('native request journal verifies current and historical results without an ABS generation', async t => {
  const { port, project, file } = await fixture(t, abi(1));
  fs.writeFileSync(file('project.abs'), Buffer.from([0xff]));
  const journal = new AbsOperationJournal(port, project), application = new AbsApplicationJournal(port, project);
  const request = await nativeSaveIdentity(project, { version: 2, requestId: 'pub2-' + randomUUID(), operation: 'project_save' });
  const { ref } = await journal.beginDocumentSave({ request, document: document(2), disk: { abi: abi(1), abs: null, map: null } },
    guard, true, true);
  const evidence = nativeProjectEvidence({ projectKey: project, pageId: 'main' }, await hashAbsText(abi(2)), randomUUID());
  const generation = evidence.binding.generation;
  await commitNativeProject(port, { requestId: request.requestId, abi: abi(2), expectedAbi: abi(1), generation,
    beforeCommit: async access => application.stageNativeSave({ ref, evidence, inputAbiHash: await hashAbsText(abi(1)) }, guard, access) }, guard);
  assert.equal(await recoverAbsProjectOperation(port, project, guard), null);
  const pending = await observeNativePublication(port, project, request);
  assert.equal(pending.result.partial, true);
  assert.equal(pending.result.projectSaved, true);
  await application.completeNativeSave(ref, { projectSaved: true, generatedCodePublished: true, partial: false, evidence,
    publication: { status: 'COMMITTED', native: true, generation, abiSaved: true, absMirrored: false, mapPublished: false },
    requiresReload: false }, guard);
  const response = await observeNativePublication(port, project, request);
  assert.equal(response.result.nativePersistence.verified, true);
  assert.equal(response.result.projectionReceipt, undefined);
  assert.equal(response.result.absPersistence, undefined);
  await commitNativeProject(port, { requestId: randomUUID(), abi: abi(3), expectedAbi: abi(2) }, guard);
  assert.equal((await observeNativePublication(port, project, request)).publicationObservation.current, false);
  assert.equal(await port.read('project.abi'), abi(3));
});

test('the old mirror writer and legacy generation writer cannot replace migrated or newly edited exchange files', async t => {
  const { project, port, file } = await fixture(t, abi(1));
  const { replaceProjectText } = require('../../electron/project-file-writer');
  await commitNativeProject(port, { requestId: randomUUID(), abi: abi(2), expectedAbi: abi(1) }, guard);
  for (const name of ['project.abs', 'project.abs.map.json', 'project.abi']) {
    if (name !== 'project.abi') fs.writeFileSync(file(name), 'manually edited after save');
    const before = await port.read(name), expectedHash = await hashAbsText(before);
    const response = await replaceProjectText({ projectPath: project, fileName: name, expectedHash, content: abi(7) }, guard);
    assert.equal(response.code, 'NATIVE_PROJECT_REQUIRED');
    await assert.rejects(port.withLock(access => access.replace(name, expectedHash, abi(7))), { code: 'NATIVE_PROJECT_REQUIRED' });
    assert.equal(await port.read(name), before);
  }
  await commitNativeProject(port, { requestId: randomUUID(), abi: abi(3), expectedAbi: abi(2) }, guard);
  assert.equal(await port.read('project.abs'), 'manually edited after save');
  assert.equal(await port.read('project.abs.map.json'), 'manually edited after save');
});

test('cold recovery preserves a later manual edit and never reapplies an interrupted native import', async t => {
  const { project, port, file } = await fixture(t, abi(1));
  const journal = new AbsOperationJournal(port, project);
  const operationId = await journal.begin({ nativeProjectVersion: 1, kind: 'abs-apply', document: document(9),
    disk: { abi: abi(1), abs: null, map: null } }, guard);
  fs.writeFileSync(file('project.abs'), 'independent later draft');
  const recovered = await recoverAbsProjectOperation(port, project, guard);
  assert.deepEqual(recovered.document, document(9));
  assert.equal(recovered.operationId, operationId);
  assert.equal(recovered.candidateApplied, false);
  await assert.rejects(commitNativeProject(port, { requestId: randomUUID(), abi: abi(2), expectedAbi: abi(1),
    beforeCommit: async () => {} }, guard), { code: 'NATIVE_PROJECT_CONFLICT' });
  fs.writeFileSync(file('project.abi'), abi(3));
  await assert.rejects(recoverAbsProjectOperation(port, project, guard), { code: 'ABS_OPERATION_SOURCE_CHANGED' });
  assert.equal(await port.read('project.abi'), abi(3));
  assert.equal(await port.read('project.abs'), 'independent later draft');
});

test('neither a crash nor an external competing edit can authorize rolling the saved project backwards', async t => {
  const { project, port, file } = await fixture(t, abi(1));
  const interrupted = { ...port, withLock: action => port.withLock(access => action({ ...access,
    replace: async (key, ...args) => {
      if (key === 'native-project.json') throw new Error('simulated interruption');
      return access.replace(key, ...args);
    } })) };
  await assert.rejects(commitNativeProject(interrupted, { requestId: randomUUID(), abi: abi(2), expectedAbi: abi(1) }, guard), /simulated/);
  fs.writeFileSync(file('project.abi'), abi(3));
  fs.writeFileSync(file('project.abs'), 'third version');
  await assert.rejects(restoreAbsProjectCaches(port, project, guard), { code: 'NATIVE_PROJECT_CONFLICT' });
  assert.equal(await port.read('project.abi'), abi(3));
  assert.equal(await port.read('project.abs'), 'third version');
  assert.ok(await port.read('native-prepared.json'));
});

for (const phase of ['before', 'after', 'external', 'uncertain']) {
  test('native publication interruption preserves a safe retry boundary: ' + phase, async t => {
    const { port, file } = await fixture(t, abi(1));
    const input = { abi: abi(2), expectedAbi: abi(1), requestId: randomUUID() };
    const interrupted = { ...port, withLock: action => port.withLock(access => action({
      ...access, replace: async (key, hash, value) => {
        if (key !== 'project.abi') return access.replace(key, hash, value);
        if (phase === 'after') await access.replace(key, hash, value);
        if (phase === 'external') fs.writeFileSync(file(key), abi(3));
        throw Object.assign(new Error(phase), { code: phase === 'uncertain' ? 'ABS_COMMIT_UNCERTAIN' : 'EACCES' });
      }
    })) };
    await assert.rejects(commitNativeProject(interrupted, input, guard), { message: phase });
    assert.equal((await port.read('native-prepared.json')) !== null, phase !== 'before');
    if (phase === 'before') {
      await commitNativeProject(port, { ...input, requestId: randomUUID(), abi: abi(4) }, guard);
      assert.equal(fs.readFileSync(file('project.abi'), 'utf8'), abi(4));
    } else if (phase === 'after') {
      assert.equal((await readNativeProject(port, guard)).requestId, input.requestId);
    } else if (phase === 'external') {
      await assert.rejects(readNativeProject(port, guard));
      assert.equal(fs.readFileSync(file('project.abi'), 'utf8'), abi(3));
    }
  });
}
