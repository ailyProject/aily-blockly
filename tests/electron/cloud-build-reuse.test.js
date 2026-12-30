'use strict';
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { CloudBuildBroker } = require('../../electron/cloud-build/broker');
const { registerCloudBuildHandlers } = require('../../electron/cloud-build/ipc');
const protocol = require('../../electron/cloud-build/protocol');
const { captureSnapshot, captureIdentity, SKETCH_SOURCES_INPUT } = require('../../electron/cloud-build/snapshot');
const { captureBuildSource } = require('../../child/scripts/build-source-capture');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-reuse-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const boardModule = '@aily-project/board-test';
  const boardPackage = { name: boardModule, version: '1.0.0' }, board = {};
  const boardRoot = path.join(root, 'node_modules', boardModule);
  fs.mkdirSync(boardRoot, { recursive: true });
  fs.writeFileSync(path.join(boardRoot, 'package.json'), JSON.stringify(boardPackage));
  fs.writeFileSync(path.join(boardRoot, 'board.json'), JSON.stringify(board));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'test', dependencies: { [boardModule]: '1.0.0' } }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/header.h'), '#define VALUE 1');
  const f = { root, generation: 1, activationId: 'editor-1', jobs: 0, uploads: 0, requestId: 0, settings: { gatewayUrl: 'http://localhost:4318' },
    profile: { profileDigest: 'a'.repeat(64), runner: 'aily-builder', boardModule, boardVersion: '1.0.0',
      boardDigest: protocol.boardDigest(boardPackage, board), capabilities: { compile: true, analysis: true },
      metadata: { boardOptions: { FlashSize: {} }, defaults: { FlashSize: '4M' } } },
    keys: crypto.generateKeyPairSync('ed25519'), sender: {}, events: [],
    config: { currentProjectPath: root, boardModule, code: 'void setup() {}\nvoid loop() {}' } };
  const bytes = Buffer.from('firmware bytes');
  const artifact = { artifactId: 'firmware', path: 'sketch.bin', role: 'firmware', sizeBytes: bytes.length, sha256: protocol.sha256(bytes) };
  const broker = f.broker = new CloudBuildBroker({ pollIntervalMs: 1, initialPollIntervalMs: 0, artifactRetryDelayMs: 0,
    getOwner: () => ({ generation: f.generation }), fetch: async () => new Response(bytes),
    querySource: async () => ({ ok: true, source: { projectPath: root, boardModule, activationId: f.activationId, mode: 'blockly' } }) });
  broker.capabilities = async () => ({ protocolVersion: 1, publicKey: f.keys.publicKey.export({ type: 'spki', format: 'pem' }) });
  broker.targets = async () => ({ profiles: [f.profile] });
  broker.uploadSnapshot = async record => { f.uploads++; f.snapshot = record.snapshot; return { inputDigest: record.snapshot.inputDigest, snapshotId: 'input' }; };
  broker.request = async (_settings, endpoint, body) => {
    if (endpoint === '/api/v1/build/jobs') { f.jobs++; f.action = body.action; return { jobId: 'job-' + f.jobs }; }
    if (endpoint.includes('/logs?') || endpoint.endsWith('/cancel')) return {};
    if (endpoint.endsWith('/result')) {
      const manifest = { schemaVersion: 1, kind: 'aily-cloud-build-result', jobId: 'job-' + f.jobs,
        inputDigest: f.snapshot.inputDigest, profileDigest: f.profile.profileDigest, boardDigest: f.snapshot.boardDigest,
        boardModule, boardVersion: '1.0.0', action: f.action, attempt: 1, runner: 'aily-builder', fixture: false, artifacts: [artifact] };
      const signature = { algorithm: 'Ed25519', value: crypto.sign(null, Buffer.from(protocol.canonicalJson(manifest)), f.keys.privateKey).toString('base64') };
      return { manifest, signature, artifacts: [{ ...artifact, downloadUrl: '/api/v1/build/artifacts/firmware' }] };
    }
    return { status: 'succeeded', attempt: 1, lastSeq: 0 };
  };
  f.run = (action = 'compile') => broker.run(f.sender, { requestId: 'run-' + ++f.requestId, action,
    profileDigest: f.profile.profileDigest, settings: f.settings, config: { ...f.config } }, event => f.events.push(event));
  f.manifest = update => { const filename = path.join(root, 'package.json'); const pkg = JSON.parse(fs.readFileSync(filename)); update(pkg); fs.writeFileSync(filename, JSON.stringify(pkg)); };
  return f;
}

function authenticated(f) {
  f.subject = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', user_type: 'user' };
  f.settings = { gatewayUrl: 'https://api.aily.pro', publicKey: f.keys.publicKey.export({ type: 'spki', format: 'pem' }) };
  f.broker.getAuth = async () => ({ ok: true, authenticated: true, apiServer: f.settings.gatewayUrl, generation: 1,
    accessToken: `e30.${Buffer.from(JSON.stringify({ sub: JSON.stringify(f.subject) })).toString('base64url')}.fixture` });
  return f;
}

function uploadActivationFixture(f, mode) {
  if (mode === 'coder') {
    const source = path.join(f.root, 'sketch', 'src');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'main.cpp'), f.config.code);
    f.manifest(pkg => { pkg.type = 'coder'; pkg.entry = 'src/main.cpp'; });
  }
  f.activeProject = f.root;
  f.capture = () => {
    const workspace = mode === 'blockly' ? { documentText: 'saved blocks', pageId: 'main', revision: f.revision || 1, runtimeRevision: f.revision || 1 } : undefined;
    f.config.sourceCapture = captureBuildSource(f.config, workspace);
  };
  f.capture();
  f.broker.getGatewaySettings = () => f.settings;
  f.broker.querySource = async () => f.activeProject === f.root
    ? { ok: true, source: { projectPath: f.root, boardModule: f.config.boardModule, activationId: f.activationId,
        mode, saved: f.saved !== false, workspace: f.config.sourceCapture.workspace } }
    : { ok: false, sourceReason: 'project' };
  return f;
}

test('legacy profiles preserve the complete wire input and capable profiles bind only effective source roots', t => {
  const f = uploadActivationFixture(fixture(t), 'coder');
  const capable = { ...f.profile, capabilities: { ...f.profile.capabilities, projectSketchSourcesV1: true } };
  const put = filename => {
    const dest = path.join(f.root, 'sketch', filename);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, 'int value;');
  };
  const legacy = () => captureSnapshot(f.config, f.profile);
  const modern = () => captureSnapshot(f.config, capable);
  const roots = snapshot => JSON.parse(Buffer.from(snapshot.files.find(file => file.path === SKETCH_SOURCES_INPUT).dataBase64, 'base64'));
  put('src/tests/ignore.cpp'); put('src/examples/ignore.c'); put('src/foo.hpp'); put('src/.cache/out.cpp');
  put('support/other.cc'); put('support2/other.cxx'); put('unrelated/ignored.cpp');
  assert.equal(JSON.stringify(legacy()), JSON.stringify(modern()));
  const before = legacy();
  f.manifest(pkg => { pkg.sourceRoots = ['support', '/etc', '../', 'src/tests', 'missing', 'support']; });
  assert.equal(JSON.stringify(legacy()), JSON.stringify(before));
  assert.deepEqual(roots(modern()), { schemaVersion: 1, roots: ['sketch/src', 'sketch/support'] });
  const first = modern();
  assert.equal(first.inputDigest, captureIdentity(f.config, capable).inputDigest);
  f.manifest(pkg => { pkg.sourceRoots = ['support2']; });
  assert.notEqual(first.inputDigest, modern().inputDigest);
  f.manifest(pkg => { pkg.sourceRoots = []; });
  for (const ext of ['c', 'cc', 'cpp', 'cxx', 's', 'S']) {
    const filename = 'src/nested/code.' + ext;
    put(filename);
    assert.deepEqual(roots(modern()).roots, ['sketch/src']);
    fs.unlinkSync(path.join(f.root, 'sketch', filename));
  }
  put('include/api.hpp');
  f.manifest(pkg => { pkg.sourceRoots = ['include']; });
  assert.deepEqual(roots(modern()).roots, ['sketch/include', 'sketch/src']);
  put('src/a.cpp');
  f.manifest(pkg => { pkg.sourceRoots = ['.', 'src', 'support']; });
  assert.deepEqual(roots(modern()).roots, ['sketch', 'sketch/src', 'sketch/support']);
  f.manifest(pkg => { pkg.entry = 'src/app.ino'; });
  fs.writeFileSync(path.join(f.root, 'sketch/src/app.ino'), f.config.code);
  assert.equal(JSON.stringify(legacy()), JSON.stringify(modern()));
});

test('multi-source jobs negotiate only equivalent capable nodes while a legacy-only fleet remains usable', async t => {
  const f = uploadActivationFixture(fixture(t), 'coder');
  fs.writeFileSync(path.join(f.root, 'sketch/src/driver.cpp'), 'int x;');
  f.capture();
  f.profile.fqbn = 'test:board:test';
  const old = f.profile;
  const capable = { ...old, profileDigest: 'c'.repeat(64), capabilities: { compile: true, projectSketchSourcesV1: true } };
  const first = await f.run();
  assert.equal(first.success, true);
  assert.ok(!f.snapshot.files.some(file => file.path === SKETCH_SOURCES_INPUT));
  assert.equal(f.events.filter(event => event.log?.includes('工程源码目录')).length, 1);
  const legacyDigest = f.snapshot.inputDigest;
  const caps = f.broker.capabilities, request = f.broker.request;
  f.broker.capabilities = async () => ({ ...await caps(), targetSelection: { version: 1, policy: 'priority-idle-v1', maxCandidates: 64 } });
  f.broker.targets = async () => ({ profiles: [old, capable] });
  f.broker.request = async (settings, endpoint, body, ...rest) => {
    const response = await request(settings, endpoint, body, ...rest);
    if (endpoint === '/api/v1/build/jobs') {
      assert.equal(body.profileDigest, capable.profileDigest);
      assert.deepEqual(body.candidateProfileDigests, [capable.profileDigest]);
      response.profileDigest = capable.profileDigest;
      f.profile = capable;
    }
    return response;
  };
  assert.equal((await f.run()).success, true);
  assert.notEqual(f.snapshot.inputDigest, legacyDigest);
  assert.equal(f.jobs, 2);
  assert.equal((await f.run()).success, true);
  assert.equal(f.jobs, 2);
  fs.writeFileSync(path.join(f.root, 'sketch/src/driver.cpp'), 'int y;');
  f.capture();
  assert.equal((await f.run()).success, true);
  assert.equal(f.jobs, 3);
});

for (const mode of ['blockly', 'coder']) {
  test(`${mode} upload reactivates the original signed firmware after navigating away and back`, async t => {
    const f = uploadActivationFixture(fixture(t), mode);
    for (const name of ['capabilities', 'targets', 'request', 'uploadSnapshot']) {
      t.mock.method(CloudBuildBroker.prototype, name, f.broker[name]);
    }
    t.mock.method(globalThis, 'fetch', f.broker.fetch);
    const sender = Object.assign(new EventEmitter(), { id: 1, mainFrame: {}, isDestroyed: () => false, send() {} });
    let handler, uploaded;
    const controller = registerCloudBuildHandlers({
      ipcMain: { handle: (_channel, callback) => { handler = callback; } },
      getOwner: candidate => candidate === sender ? { generation: f.generation } : undefined,
      getGatewaySettings: () => f.settings, getRegion: () => 'cn', buildFlavor: 'cn',
      backend: 'cloud', getRuntimeRoot: () => f.root, querySource: f.broker.querySource,
      uploadArtifact: async (record, _request, { assertCurrent }) => {
        await assertCurrent();
        uploaded = { jobId: record.manifest.jobId, directory: record.directory, activationId: record.activationId };
        return true;
      },
    });
    t.after(() => controller.shutdown());
    const invoke = (action, args = {}) => handler({ sender, senderFrame: sender.mainFrame }, {
      action, requestId: 'user-action', projectPath: f.root, config: f.config, profileDigest: f.profile.profileDigest, ...args,
    });
    const compiled = await invoke('compile');
    assert.equal(compiled.ok, true, JSON.stringify(compiled));
    const filename = path.join(compiled.result.artifactPath, 'sketch.bin');
    const before = fs.statSync(filename);
    if (mode === 'blockly') {
      assert.deepEqual(await invoke('invalidate', { preserveCompleted: true }), { ok: true, result: true });
      assert.deepEqual(await invoke('hasArtifact'), { ok: true, result: false });
    }
    f.activeProject = undefined;
    f.activationId = 'editor-away';
    assert.deepEqual(await invoke('reusable', { forUpload: true }), { ok: true, result: false });
    f.activeProject = f.root;
    f.activationId = 'editor-2';
    f.revision = 2;
    f.capture();
    f.settings.gatewayUrl += '/'; // Equivalent gateway spellings retain the same signing authority.
    await controller.setBackend('local');
    assert.deepEqual(await invoke('hasUploadCandidate'), { ok: true, result: true });
    assert.deepEqual(await invoke('reusable'), { ok: true, result: false });
    assert.equal((await invoke('upload')).error.code, 'BUILD_SOURCE_STALE');
    assert.deepEqual(await invoke('reusable', { forUpload: true }), { ok: true, result: true });
    assert.deepEqual(await invoke('upload'), { ok: true, result: true });
    assert.deepEqual(uploaded, { jobId: compiled.result.jobId, directory: compiled.result.artifactPath, activationId: 'editor-2' });
    assert.equal(fs.statSync(filename).mtimeMs, before.mtimeMs);
    assert.equal(f.jobs, 1);
    assert.equal(f.uploads, 1);
  });
}

for (const [name, change] of [
  ['modified source', f => fs.writeFileSync(path.join(f.root, 'src/header.h'), '#define VALUE 2')],
  ['damaged firmware', (_f, initial) => fs.writeFileSync(path.join(initial.artifactPath, 'sketch.bin'), 'firmware bytes'.replace('b', 'x'))],
  ['changed board option', f => f.manifest(pkg => { pkg.projectConfig = { FlashSize: '8M' }; })],
  ['another account', f => { f.subject.id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'; }],
  ['another gateway', f => { f.settings.gatewayUrl = 'https://api.aily.pro/new-gateway'; }],
  ['another renderer generation', f => { f.generation++; }],
  ['another window', f => { f.sender = {}; }],
  ['explicit cache invalidation', f => f.broker.invalidate(f.root, f.sender)],
]) {
  test(`upload reactivation refuses ${name}`, async t => {
    const f = uploadActivationFixture(authenticated(fixture(t)), 'blockly');
    const first = await f.run();
    f.broker.invalidate(f.root, f.sender, true);
    f.activationId = 'editor-2';
    change(f, first);
    f.capture();
    assert.equal(await f.broker.reusable(f.sender, f.config, f.profile.profileDigest, true), false);
    await assert.rejects(f.broker.acquireCurrentArtifact(f.sender, f.root), { code: 'BUILD_SOURCE_STALE' });
    assert.equal(f.jobs, 1);
  });
}

test('a second navigation during upload revalidation cannot restore the departed grant', async t => {
  const f = uploadActivationFixture(fixture(t), 'blockly');
  await f.run();
  f.broker.invalidate(f.root, f.sender, true);
  f.activationId = 'editor-2';
  const query = f.broker.querySource;
  f.broker.querySource = async (...args) => {
    const result = await query(...args);
    f.broker.invalidate(f.root, f.sender, true);
    return result;
  };
  assert.equal(await f.broker.reusable(f.sender, f.config, undefined, true), false);
  assert.equal(f.broker.hasArtifact(f.sender, f.root), false);
  assert.equal(f.broker.requests.size, 0);
  assert.equal(f.jobs, 1);
});

for (const phase of ['inactive', 'reactivating', 'rebound']) {
  test(`switch-to-local cancellation of the original request revokes ${phase} cloud firmware`, async t => {
    const f = uploadActivationFixture(fixture(t), 'blockly');
    await f.run();
    f.broker.invalidate(f.root, f.sender, true);
    f.activationId = 'editor-2';
    const discard = () => f.broker.cancel(f.sender, 'run-1', { discardCompletedArtifact: true });
    if (phase === 'reactivating') {
      const query = f.broker.querySource;
      f.broker.querySource = async (...args) => {
        assert.equal(await discard(), true);
        return query(...args);
      };
      assert.equal(await f.broker.reusable(f.sender, f.config, undefined, true), false);
    } else {
      if (phase === 'rebound') assert.equal(await f.broker.reusable(f.sender, f.config, undefined, true), true);
      assert.equal(await discard(), true);
    }
    assert.equal(f.broker.hasUploadCandidate(f.sender, f.root), false);
    await assert.rejects(f.broker.acquireCurrentArtifact(f.sender, f.root), { code: 'BUILD_SOURCE_STALE' });
    assert.equal(f.broker.requests.size, 0);
    assert.equal(f.jobs, 1);
  });
}

test('identical current inputs reuse signed bytes without upload or a new cloud job', async t => {
  const f = fixture(t); const first = await f.run(), second = await f.run();
  assert.equal(first.reused, undefined); assert.equal(second.reused, true);
  assert.equal(second.jobId, first.jobId); assert.equal(second.artifactPath, first.artifactPath);
  assert.equal(f.jobs, 1); assert.equal(f.uploads, 1);
  assert.equal(await f.broker.reusable(f.sender, f.config, f.profile.profileDigest), true);
  assert.equal(f.events.at(-1).reused, true);
  assert.equal(f.broker.requests.size, 0); assert.equal(f.broker.artifactUsers.size, 0);
});

test('handed-off targets still negotiate compatible candidates and verify the result of the gateway-selected compiler', async t => {
  const f = fixture(t), broker = f.broker;
  f.profile.fqbn = 'test:board:test';
  const alternative = { ...f.profile, profileDigest: 'b'.repeat(64), platform: 'win32' };
  const wrongMetadata = { ...f.profile, profileDigest: 'c'.repeat(64), metadata: { ...f.profile.metadata, defaults: {} } };
  const baseCapabilities = broker.capabilities, baseRequest = broker.request, baseFetch = broker.fetch;
  broker.capabilities = async (...args) => ({ ...await baseCapabilities(...args), targetLookupByBoard: true,
    targetSelection: { version: 1, policy: 'priority-idle-v1', maxCandidates: 64 } });
  delete broker.targets;
  let catalogs = 0;
  broker.fetch = async (url, options) => {
    if (!url.pathname.endsWith('/targets')) return baseFetch(url, options);
    catalogs++;
    return Response.json({ profiles: [f.profile, alternative, wrongMetadata] });
  };
  broker.request = async (settings, endpoint, body, ...rest) => {
    if (endpoint.startsWith('/api/v1/build/targets')) return CloudBuildBroker.prototype.request.call(broker, settings, endpoint, body, ...rest);
    const response = await baseRequest(settings, endpoint, body, ...rest);
    if (endpoint === '/api/v1/build/jobs') {
      assert.deepEqual(body.candidateProfileDigests, [f.profile.profileDigest, alternative.profileDigest]);
      response.profileDigest = alternative.profileDigest;
      f.profile = alternative; // The fixture signs its result with the admitted digest.
    }
    return response;
  };
  const initialDigest = f.profile.profileDigest;
  const { catalogTicket } = await broker.targets(f.settings, undefined, undefined, { ...f.profile, forBuild: true }, { sender: f.sender, generation: f.generation });
  assert.equal(typeof catalogTicket, 'string');
  const result = await broker.run(f.sender, { requestId: 'ticket-signed', action: 'compile', catalogTicket,
    profileDigest: initialDigest, config: f.config, settings: f.settings }, () => {});
  assert.equal(result.success, true);
  assert.equal(catalogs, 1);
  assert.equal(broker.active.get(f.root).manifest.profileDigest, alternative.profileDigest);
});

for (const reuse of [false, true]) {
  test(`a manual switch revokes only firmware granted by its completed cloud request (reuse=${reuse})`, async t => {
    const f = fixture(t);
    const first = await f.run();
    const requestId = reuse ? 'run-2' : 'run-1';
    if (reuse) {
      const second = await f.run();
      assert.equal(second.reused, true);
      assert.equal(second.artifactPath, first.artifactPath);
    }
    assert.equal(f.broker.requests.size, 0);
    assert.equal(await f.broker.cancel(f.sender, requestId), false);
    const switchToLocal = { discardCompletedArtifact: true };
    assert.equal(await f.broker.cancel({}, requestId, switchToLocal), false);
    assert.equal(await f.broker.cancel(f.sender, reuse ? 'run-1' : 'not-submitted', switchToLocal), false);
    f.generation++;
    assert.equal(await f.broker.cancel(f.sender, requestId, switchToLocal), false);
    f.generation--;
    assert.equal(f.broker.hasArtifact(f.sender, f.root), true);
    assert.equal(await f.broker.cancel(f.sender, requestId, switchToLocal), true);
    assert.equal(f.broker.hasArtifact(f.sender, f.root), false);
    assert.equal(await f.broker.artifactPath(f.sender, f.root, f.config), null);
    assert.equal(f.jobs, 1);
  });
}

test('backend switches and saved pan/zoom keep a verified download available for upload', async t => {
  const f = fixture(t);
  const abi = path.join(f.root, 'project.abi');
  const page = { id: 'main', blocks: [{ type: 'example' }] };
  const doc = { pages: [{ ...page, viewState: { scale: 1, scrollX: 0, scrollY: 0 } }] };
  fs.writeFileSync(abi, JSON.stringify(doc));
  // The live editor supplies its build snapshot with page viewState excluded.
  f.config.sourceCapture = captureBuildSource(f.config, { documentText: JSON.stringify({ pages: [page] }),
    pageId: 'main', revision: 1, runtimeRevision: 1 });
  // Exercise the actual IPC backend transition and broker. Only the gateway
  // fixture and final device operation are substituted.
  for (const name of ['capabilities', 'targets', 'request', 'uploadSnapshot']) {
    t.mock.method(CloudBuildBroker.prototype, name, f.broker[name]);
  }
  t.mock.method(globalThis, 'fetch', f.broker.fetch);
  const sender = Object.assign(new EventEmitter(), { id: 1, mainFrame: {}, isDestroyed: () => false, send() {} });
  let handler, uploadedDirectory;
  const controller = registerCloudBuildHandlers({
    ipcMain: { handle: (_channel, callback) => { handler = callback; } },
    getOwner: () => ({ generation: 1 }), getGatewaySettings: () => f.settings,
    getRegion: () => 'cn', buildFlavor: 'cn', backend: 'cloud', getRuntimeRoot: () => f.root,
    querySource: async () => {
      const result = await f.broker.querySource();
      result.source.workspace = f.config.sourceCapture.workspace;
      return result;
    },
    uploadArtifact: async (record, _request, { assertCurrent }) => {
      await assertCurrent();
      uploadedDirectory = record.directory;
      return true;
    },
  });
  t.after(() => controller.shutdown());
  const invoke = action => handler({ sender, senderFrame: sender.mainFrame }, {
    action, requestId: 'user-action', projectPath: f.root, config: f.config, profileDigest: f.profile.profileDigest,
  });
  assert.deepEqual(await invoke('hasArtifact'), { ok: true, result: false });
  const compiled = await invoke('compile');
  assert.equal(compiled.ok, true, JSON.stringify(compiled));
  await controller.setBackend('local');
  doc.pages[0].viewState = { scale: 2, scrollX: -120, scrollY: 40 };
  fs.writeFileSync(abi, JSON.stringify(doc, null, 2));
  assert.deepEqual(await invoke('hasArtifact'), { ok: true, result: true });
  assert.deepEqual(await invoke('reusable'), { ok: true, result: true });
  assert.deepEqual(await invoke('upload'), { ok: true, result: true });
  assert.equal(uploadedDirectory, compiled.result.artifactPath);
  assert.equal((await invoke('compile')).error.code, 'CLOUD_BUILD_DISABLED');
  fs.writeFileSync(path.join(f.root, 'src/header.h'), '#define VALUE 2');
  assert.deepEqual(await invoke('reusable'), { ok: true, result: false });
  assert.equal((await invoke('upload')).error.code, 'BUILD_SOURCE_STALE');
  await controller.invalidateAuthentication();
  assert.deepEqual(await invoke('hasArtifact'), { ok: true, result: false });
  assert.equal(f.jobs, 1);
  assert.equal(f.uploads, 1);
});

test('cloud receipt distinguishes an unsaved capture and the next saved reuse of the same source', async t => {
  const f = fixture(t), abi = path.join(f.root, 'project.abi');
  f.config.sourceCapture = captureBuildSource(f.config, {
    documentText: '{"value":"B"}', revision: 2, runtimeRevision: 1, pageId: 'main',
  });
  const query = f.broker.querySource;
  f.broker.querySource = async (...args) => {
    const answer = await query(...args);
    answer.source.workspace = f.config.sourceCapture.workspace;
    return answer;
  };
  const saving = (text, savedMatch) => {
    fs.writeFileSync(abi, text);
    f.config.savedBuildComparison = { savedAbiHash: `sha256:${protocol.sha256(text)}`, savedMatch };
  };
  saving('saved A', 'different');
  const first = await f.run();
  const expected = { version: 1, buildRequestId: 'run-1', inputDigest: first.inputDigest,
    sourceSha256: protocol.sha256(f.config.code), documentSha256: protocol.sha256('{"value":"B"}'), workspaceRevision: 2,
    savedAbiHash: `sha256:${protocol.sha256('saved A')}`, savedMatch: 'different' };
  assert.deepEqual(first.buildSnapshot, expected);
  assert.equal(first.buildSource.abiHash, expected.savedAbiHash);
  saving('saved B', 'matched');
  const second = await f.run();
  assert.equal(second.reused, true);
  assert.equal(f.jobs, 1);
  assert.deepEqual(second.buildSnapshot, { ...expected, buildRequestId: 'run-2',
    savedAbiHash: `sha256:${protocol.sha256('saved B')}`, savedMatch: 'matched' });
  assert.deepEqual(first.buildSnapshot, expected);
  fs.writeFileSync(abi, 'external edit');
  const third = await f.run();
  assert.equal(third.buildSnapshot.savedMatch, 'unknown');
});

test('cloud artifact consumption records uploader delegation before entering the native consumer', async t => {
  const f = fixture(t); await f.run();
  await f.broker.withCurrentArtifact(f.sender, f.root, async () => {
    const owner = JSON.parse(fs.readFileSync(path.join(f.root, '.build/aily-workspace.lock')));
    assert.equal(owner.operation, 'verify');
    assert.equal(owner.delegationVersion, 1);
    assert.equal(owner.delegated, true);
  });
  assert.equal(fs.existsSync(path.join(f.root, '.build/aily-workspace.lock')), false);
});

test('the same user can reuse signed output after token role and subject serialization change', async t => {
  const f = authenticated(fixture(t)), first = await f.run();
  f.subject = { user_type: 'admin', id: f.subject.id };
  const second = await f.run();
  assert.equal(second.reused, true); assert.equal(second.jobId, first.jobId);
  assert.equal(f.jobs, 1); assert.equal(f.uploads, 1);
  assert.equal(await f.broker.reusable(f.sender, f.config, f.profile.profileDigest), true);
});

test('an account switch creates a new cloud job instead of reusing the previous user output', async t => {
  const f = authenticated(fixture(t)), first = await f.run();
  f.subject.id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const second = await f.run();
  assert.equal(second.reused, undefined); assert.notEqual(second.jobId, first.jobId);
  assert.equal(f.jobs, 2); assert.equal(f.uploads, 2);
});

test('completed artifacts reject a different token user before any owner snapshot invalidation', async t => {
  const f = authenticated(fixture(t)); await f.run();
  f.subject.id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  await assert.rejects(f.broker.artifactPath(f.sender, f.root, f.config), { code: 'AUTH_ACCOUNT_CHANGED' });
  assert.equal(await f.broker.reusable(f.sender, f.config, f.profile.profileDigest), false);
  assert.equal(f.jobs, 1);
});

test('build metadata changes do not invalidate identical build inputs', async t => {
  const f = fixture(t); await f.run();
  f.manifest(pkg => { pkg.buildInfo = { lastBuildTime: new Date().toISOString() }; pkg.codeHash = 'new receipt'; });
  assert.equal((await f.run()).reused, true);
});

for (const [name, change] of [
  ['generated sketch', f => { f.config.code += '\n// edit'; }],
  ['same-size source edit with restored mtime', f => { const file = path.join(f.root, 'src/header.h'), stat = fs.statSync(file); fs.writeFileSync(file, '#define VALUE 2'); fs.utimesSync(file, stat.atime, stat.mtime); }],
  ['added source', f => fs.writeFileSync(path.join(f.root, 'src/new.h'), 'int extra;')],
  ['deleted source', f => fs.unlinkSync(path.join(f.root, 'src/header.h'))],
  ['macros', f => f.manifest(pkg => { pkg.MACROS = ['FEATURE=1']; })],
  ['board option', f => f.manifest(pkg => { pkg.projectConfig = { FlashSize: '8M' }; })],
  ['profile identity', f => { f.profile.profileDigest = 'b'.repeat(64); }],
  ['gateway identity', f => { f.settings.gatewayUrl = 'http://localhost:4319'; }],
  ['gateway signing key', f => { f.keys = crypto.generateKeyPairSync('ed25519'); }],
  ['owner generation', f => { f.generation++; }],
  ['editor activation', f => { f.activationId = 'editor-2'; }],
  ['renderer', f => { f.sender = {}; }],
  ['damaged artifact', f => { const record = f.broker.active.get(f.root); fs.writeFileSync(path.join(record.directory, 'sketch.bin'), 'firmware wrong'); }],
  ['missing artifact', f => { const record = f.broker.active.get(f.root); fs.unlinkSync(path.join(record.directory, 'sketch.bin')); }],
  ['invalid signature', f => { f.broker.active.get(f.root).signature.value = 'invalid'; }],
  ['explicit invalidation', f => f.broker.invalidate(f.root, f.sender)],
]) test(`${name} submits a new task instead of reusing stale output`, async t => {
  const f = fixture(t); await f.run(); change(f);
  const result = await f.run(); assert.equal(result.reused, undefined); assert.equal(f.jobs, 2); assert.equal(f.uploads, 2);
});

test('analysis requests never reuse a compilation result', async t => {
  const f = fixture(t); await f.run(); assert.equal((await f.run('analysis')).reused, undefined); assert.equal(f.jobs, 2);
});

test('a disk result alone cannot restore reuse authority', async t => {
  const f = fixture(t); const first = await f.run(); f.broker.active.clear();
  assert.equal(fs.existsSync(path.join(first.artifactPath, 'aily-cloud-result.json')), true);
  assert.equal((await f.run()).reused, undefined); assert.equal(f.jobs, 2);
});

test('cancel during reuse verification cannot publish or cancel the previous completed job', async t => {
  const f = fixture(t); await f.run();
  const original = f.broker.acquireArtifactLease.bind(f.broker);
  f.broker.acquireArtifactLease = record => { const lease = original(record); void f.broker.cancel(f.sender, 'run-2'); return lease; };
  await assert.rejects(f.run(), { code: 'CANCELLED' });
  assert.equal(f.jobs, 1); assert.equal(f.broker.active.size, 0); assert.equal(f.broker.artifactUsers.size, 0);
  assert.equal(fs.existsSync(path.join(f.root, '.build/aily-workspace.lock')), false);
});

test('source changed during the final owner check rejects the cached result', async t => {
  const f = fixture(t); await f.run(); let verifying = false;
  const originalLease = f.broker.acquireArtifactLease.bind(f.broker), originalSource = f.broker.querySource;
  f.broker.acquireArtifactLease = record => { verifying = true; return originalLease(record); };
  f.broker.querySource = async (...args) => { if (verifying) fs.writeFileSync(path.join(f.root, 'src/header.h'), '#define VALUE 3'); return originalSource(...args); };
  await assert.rejects(f.run(), { code: 'BUILD_SOURCE_STALE' });
  assert.equal(f.jobs, 1); assert.equal(f.broker.active.size, 0);
});

test('cloud compile refuses a block edit after submission and reports the specific cause', async t => {
  const f = fixture(t);
  f.config.sourceCapture = captureBuildSource(f.config, {
    documentText: '{"blocks":[]}', revision: 1, runtimeRevision: 1, pageId: 'main',
  });
  const query = f.broker.querySource;
  f.broker.querySource = async (...args) => {
    const answer = await query(...args);
    const workspace = f.config.sourceCapture.workspace;
    answer.source.workspace = f.jobs ? { ...workspace, documentSha256: protocol.sha256('edited'), revision: 2 } : workspace;
    return answer;
  };
  await assert.rejects(f.run(), { code: 'BUILD_SOURCE_STALE', sourceReason: 'blocks' });
  assert.equal(f.jobs, 1);
  assert.equal(f.broker.active.size, 0);
});

test('a same-version npm library edit invalidates reuse', async t => {
  const f = fixture(t), name = '@aily-project/lib-example';
  const root = path.join(f.root, 'node_modules', name);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
  const file = path.join(root, 'src/example.h'); fs.writeFileSync(file, '#define LIB_VALUE 1');
  f.manifest(pkg => { pkg.dependencies[name] = '1.0.0'; });
  await f.run(); assert.equal((await f.run()).reused, true);
  const stat = fs.statSync(file); fs.writeFileSync(file, '#define LIB_VALUE 2'); fs.utimesSync(file, stat.atime, stat.mtime);
  assert.equal((await f.run()).reused, undefined); assert.equal(f.jobs, 2);
});

test('custom partition bytes participate in reuse identity', async t => {
  const f = fixture(t), partition = path.join(f.root, 'partitions.csv');
  f.manifest(pkg => { pkg.projectConfig = { PartitionScheme: 'custom' }; });
  fs.writeFileSync(partition, 'app0,app,ota_0,0x10000,0x200000\n');
  await f.run(); assert.equal((await f.run()).reused, true);
  fs.writeFileSync(partition, 'app0,app,ota_0,0x10000,0x300000\n');
  assert.equal((await f.run()).reused, undefined); assert.equal(f.jobs, 2);
});

test('Coder entry and helper files use the same verified-result policy', async t => {
  const f = fixture(t), sketch = path.join(f.root, 'sketch/src');
  fs.mkdirSync(sketch, { recursive: true });
  fs.writeFileSync(path.join(sketch, 'main.cpp'), f.config.code);
  fs.writeFileSync(path.join(sketch, 'helper.h'), '#define VALUE 1');
  f.manifest(pkg => { pkg.type = 'coder'; pkg.entry = 'src/main.cpp'; });
  f.broker.querySource = async () => ({ ok: true, source: { projectPath: f.root, boardModule: f.config.boardModule, activationId: f.activationId, mode: 'coder', saved: true } });
  await f.run(); assert.equal((await f.run()).reused, true);
  fs.writeFileSync(path.join(sketch, 'helper.h'), '#define VALUE 2');
  assert.equal((await f.run()).reused, undefined); assert.equal(f.jobs, 2);
});

test('unsaved Coder state cannot reuse an older saved firmware', async t => {
  const f = fixture(t); await f.run();
  f.broker.querySource = async () => ({ ok: true, source: { projectPath: f.root, boardModule: f.config.boardModule, activationId: f.activationId, mode: 'coder', saved: false } });
  await assert.rejects(f.run(), { code: 'BUILD_SOURCE_STALE' });
  assert.equal(f.jobs, 1); assert.equal(f.broker.active.size, 0);
});

test('artifact replaced during async owner verification is recompiled', async t => {
  const f = fixture(t); await f.run(); let verifying = false, replaced = false;
  const previous = f.broker.active.get(f.root), lease = f.broker.acquireArtifactLease.bind(f.broker), query = f.broker.querySource;
  f.broker.acquireArtifactLease = record => { verifying = true; return lease(record); };
  f.broker.querySource = async (...args) => {
    if (verifying && !replaced) { replaced = true; fs.writeFileSync(path.join(previous.directory, 'sketch.bin'), 'tampered'); }
    return query(...args);
  };
  assert.equal((await f.run()).reused, undefined); assert.equal(f.jobs, 2);
});
