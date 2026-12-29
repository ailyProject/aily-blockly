const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('../../electron/subapp-version-store');

const ENTRY = { id: 'aily-chat', package: '@aily-project/subapp-aily-chat', version: '0.1.33' };
const DIST = { tarball: 'https://registry.example.test/subapp-aily-chat.tgz', integrity: 'sha512-dGVzdA==' };

function fixture(t) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'aily-version-store-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  return { temporary, root: path.join(temporary, 'aily 用户', 'npm-global', 'app') };
}

function writePackage(source, entry, marker = entry.version) {
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({
    name: entry.package, version: entry.version,
  }));
  fs.writeFileSync(path.join(source, 'marker.txt'), marker);
}

function prepare(root, entry = ENTRY, options = {}) {
  const candidate = store.createCandidate(root, entry);
  writePackage(candidate.source, entry, options.marker);
  return store.publishCandidate(root, entry, candidate, {
    distribution: options.distribution === undefined ? DIST : options.distribution,
    integrity: options.integrity,
    installMode: options.installMode,
    replace: options.replace,
    retainPrevious: options.retainPrevious,
    replacementTransaction: options.replacementTransaction,
    renameAttempts: options.renameAttempts,
    sleep: options.sleep,
  });
}

test('publishes the approved A path and an active manifest with relative locators', async (t) => {
  const { root } = fixture(t);
  const prepared = await prepare(root);
  assert.equal(prepared.packagePath, path.join(root, 'store', 'subapp-aily-chat', '0.1.33', 'source'));
  assert.equal(prepared.project, path.dirname(prepared.packagePath));
  store.activate(root, ENTRY, prepared);
  const active = JSON.parse(fs.readFileSync(path.join(root, 'store', 'subapp-aily-chat', 'active.json')));
  assert.deepEqual({
    schemaVersion: active.schemaVersion,
    packageName: active.packageName,
    storeKey: active.storeKey,
    disabled: active.disabled,
    mode: active.mode,
    selected: active.selected,
  }, {
    schemaVersion: 2,
    packageName: ENTRY.package,
    storeKey: 'subapp-aily-chat',
    disabled: false,
    mode: 'auto',
    selected: { version: '0.1.33', path: '0.1.33/source', integrity: DIST.integrity },
  });
  assert.equal(path.isAbsolute(active.selected.path), false);
  assert.equal(store.readSelection(root, { id: ENTRY.id, package: ENTRY.package }).packagePath, prepared.packagePath);
});

test('retained replacement rolls back even when post-rename inspection throws before returning a prepared package', async t => {
  const { root } = fixture(t);
  const original = await prepare(root, ENTRY, { marker: 'old' });
  store.activate(root, ENTRY, original, { mode: 'pinned' });
  const candidate = store.createCandidate(root, ENTRY);
  writePackage(candidate.source, ENTRY, 'new');
  const transaction = {};
  const rename = fs.renameSync, read = fs.readFileSync;
  let replaced = false;
  fs.renameSync = (from, to, ...args) => {
    const result = rename(from, to, ...args);
    if (from === candidate.project) replaced = true;
    return result;
  };
  fs.readFileSync = (file, ...args) => {
    if (replaced && file === path.join(original.project, 'ready.json')) {
      replaced = false;
      throw Object.assign(new Error('post-rename inspection fixture'), { code: 'EIO' });
    }
    return read(file, ...args);
  };
  try {
    await assert.rejects(store.publishCandidate(root, ENTRY, candidate, {
      replace: true, retainPrevious: true, distribution: DIST, replacementTransaction: transaction,
      sleep: async () => {},
    }), /post-rename inspection fixture/);
    await transaction.rollback(); // idempotent: must not move the restored old package again.
  } finally { fs.renameSync = rename; fs.readFileSync = read; }
  assert.equal(fs.readFileSync(path.join(original.packagePath, 'marker.txt'), 'utf8'), 'old');
  assert.equal(store.readActiveManifest(root, ENTRY).mode, 'pinned');
});

test('keeps versions side by side and falls back to the verified previous version', async (t) => {
  const { root } = fixture(t);
  const oldEntry = { ...ENTRY, version: '0.1.32' };
  const old = await prepare(root, oldEntry, { distribution: null, integrity: 'sha512-b2xk' });
  store.activate(root, oldEntry, old);
  const current = await prepare(root);
  store.activate(root, ENTRY, current);
  fs.rmSync(path.join(current.packagePath, 'package.json'));
  const selected = store.readSelection(root, { id: ENTRY.id, package: ENTRY.package });
  assert.equal(selected.version, '0.1.32');
  assert.equal(selected.fallback, true);
  assert.match(selected.selectionError, /ENOENT/);
  assert.ok(fs.existsSync(path.join(old.packagePath, 'package.json')));
});

test('publishes a pinned version-dev generation as development', async (t) => {
  const { root } = fixture(t);
  const devEntry = { ...ENTRY, version: `${ENTRY.version}-dev` };
  const prepared = await prepare(root, devEntry, { distribution: null, installMode: 'development' });
  store.activate(root, devEntry, prepared, { mode: 'pinned' });

  const selected = store.readSelection(root, { id: ENTRY.id, package: ENTRY.package });
  assert.equal(selected.version, '0.1.33-dev');
  assert.equal(selected.packagePath, path.join(
    root, 'store', 'subapp-aily-chat', '0.1.33-dev', 'source',
  ));
  assert.equal(selected.installMode, 'development');
  assert.equal(selected.development, true);
  assert.equal(selected.source, 'development');
  assert.equal(selected.selectionMode, 'pinned');
});

test('publishes a pinned version-next generation as a local packaged build', async (t) => {
  const { root } = fixture(t);
  const nextEntry = { ...ENTRY, version: `${ENTRY.version}-next` };
  const prepared = await prepare(root, nextEntry, {
    distribution: null,
    integrity: 'sha512-bG9jYWwtbmV4dA==',
    installMode: 'next',
  });
  store.activate(root, nextEntry, prepared, { mode: 'pinned' });

  const selected = store.readSelection(root, { id: ENTRY.id, package: ENTRY.package });
  assert.equal(selected.version, '0.1.33-next');
  assert.equal(selected.installMode, 'next');
  assert.equal(selected.localNext, true);
  assert.equal(selected.integrity, 'sha512-bG9jYWwtbmV4dA==');
  assert.equal(selected.development, undefined);
  assert.equal(selected.source, 'version-store');
  assert.equal(selected.selectionMode, 'pinned');
});

test('same-version repair uses a staged replacement and never mutates files in place', async (t) => {
  const { root } = fixture(t);
  const first = await prepare(root, ENTRY, { marker: 'first' });
  assert.equal(fs.readFileSync(path.join(first.packagePath, 'marker.txt'), 'utf8'), 'first');
  const second = await prepare(root, ENTRY, { marker: 'second', replace: true });
  assert.equal(second.packagePath, first.packagePath);
  assert.equal(fs.readFileSync(path.join(second.packagePath, 'marker.txt'), 'utf8'), 'second');
  assert.equal(fs.readdirSync(path.dirname(second.project)).some(name => name.startsWith('.replaced-')), false);
});

test('relative active locators continue to work after moving the whole npm prefix', async (t) => {
  const { temporary, root } = fixture(t);
  const prepared = await prepare(root);
  store.activate(root, ENTRY, prepared, { mode: 'pinned' });
  const moved = path.join(temporary, 'moved prefix', 'app');
  fs.mkdirSync(path.dirname(moved), { recursive: true });
  fs.renameSync(root, moved);
  const selected = store.readSelection(moved, { id: ENTRY.id, package: ENTRY.package });
  assert.equal(selected.packagePath, path.join(moved, 'store', 'subapp-aily-chat', '0.1.33', 'source'));
  assert.equal(selected.selectionMode, 'pinned');
});

test('uninstall marker survives version deletion and is cleared only after cleanup completes', async (t) => {
  const { root } = fixture(t);
  await prepare(root);
  store.beginUninstall(root, ENTRY);
  assert.equal(store.isUninstalling(root, ENTRY), true);
  store.removeAllVersions(root, ENTRY);
  assert.equal(fs.existsSync(path.join(root, 'store', 'subapp-aily-chat')), false);
  assert.equal(store.isUninstalling(root, ENTRY), true);
  store.finishUninstall(root, ENTRY);
  assert.equal(store.isUninstalling(root, ENTRY), false);
});

test('manual uninstall decisions survive package cleanup and updates, then clear on activation', async t => {
  const { root } = fixture(t);
  assert.equal(store.isManuallyUninstalled(root, ENTRY), false);
  store.markManuallyUninstalled(root, ENTRY);
  store.removeAllVersions(root, ENTRY);
  assert.equal(store.isManuallyUninstalled(root, { ...ENTRY, version: '0.2.0' }), true);
  assert.equal(store.isManuallyUninstalled(root, { ...ENTRY, package: '@aily-project/new-chat' }), true);
  assert.equal(store.isManuallyUninstalled(root, { ...ENTRY, id: 'other-app' }), false);
  const prepared = await prepare(root);
  assert.equal(store.isManuallyUninstalled(root, ENTRY), true);
  store.activate(root, ENTRY, prepared);
  assert.equal(store.isManuallyUninstalled(root, ENTRY), false);
});

test('rejects unsafe package keys, non-canonical versions and forged candidates', async (t) => {
  const { root } = fixture(t);
  for (const entry of [
    { ...ENTRY, package: '@aily-project/CON' },
    { ...ENTRY, version: 'v0.1.33' },
    { ...ENTRY, version: '../0.1.33' },
  ]) assert.throws(() => store.createCandidate(root, entry), /Unsafe|Invalid/);
  const candidate = store.createCandidate(root, ENTRY);
  writePackage(candidate.source, ENTRY);
  await assert.rejects(store.publishCandidate(root, ENTRY, {
    ...candidate, project: path.join(root, 'outside'), source: candidate.source,
  }, { distribution: DIST }), /candidate path is invalid/);
});

test('a locked staging rename retries and does not switch the active version by itself', async (t) => {
  const { root } = fixture(t);
  const previousEntry = { ...ENTRY, version: '0.1.32' };
  const previous = await prepare(root, previousEntry, { distribution: null, integrity: 'sha512-b2xk' });
  store.activate(root, previousEntry, previous);
  const activeBefore = fs.readFileSync(store.activePath(root, ENTRY), 'utf8');
  const candidate = store.createCandidate(root, ENTRY);
  writePackage(candidate.source, ENTRY, 'latest');
  const rename = fs.renameSync;
  let denied = 2;
  fs.renameSync = (from, to, ...args) => {
    if (denied > 0 && String(from).includes(`${path.sep}.staging-`) && path.basename(String(to)) === ENTRY.version) {
      denied -= 1;
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM' });
    }
    return rename.call(fs, from, to, ...args);
  };
  try {
    const prepared = await store.publishCandidate(root, ENTRY, candidate, {
      distribution: DIST, renameAttempts: 4, sleep: async () => {},
    });
    assert.equal(denied, 0);
    assert.equal(fs.readFileSync(path.join(prepared.packagePath, 'marker.txt'), 'utf8'), 'latest');
    assert.equal(fs.readFileSync(store.activePath(root, ENTRY), 'utf8'), activeBefore);
    assert.equal(store.readSelection(root, { id: ENTRY.id, package: ENTRY.package }).version, '0.1.32');
    store.activate(root, ENTRY, prepared);
    assert.equal(store.readSelection(root, { id: ENTRY.id, package: ENTRY.package }).version, ENTRY.version);
  } finally {
    fs.renameSync = rename;
  }
});

test('a rename that stays locked reports update failure and leaves the previous version selected', async (t) => {
  const { root } = fixture(t);
  const previousEntry = { ...ENTRY, version: '0.1.32' };
  const previous = await prepare(root, previousEntry, { distribution: null, integrity: 'sha512-b2xk' });
  store.activate(root, previousEntry, previous);
  const candidate = store.createCandidate(root, ENTRY);
  writePackage(candidate.source, ENTRY, 'latest');
  const rename = fs.renameSync;
  fs.renameSync = (from, to, ...args) => {
    if (String(from).includes(`${path.sep}.staging-`) && path.basename(String(to)) === ENTRY.version) {
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM' });
    }
    return rename.call(fs, from, to, ...args);
  };
  try {
    await assert.rejects(store.publishCandidate(root, ENTRY, candidate, {
      distribution: DIST, renameAttempts: 1, sleep: async () => {},
    }), (error) => {
      assert.equal(error.code, 'SUBAPP_VERSION_PUBLISH_BUSY');
      assert.match(error.message, /尚未启用|无法完成替换/);
      return true;
    });
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(store.readSelection(root, { id: ENTRY.id, package: ENTRY.package }).version, '0.1.32');
  assert.equal(fs.existsSync(path.join(root, 'store', 'subapp-aily-chat', ENTRY.version)), false);
});

test('an unreferenced broken generation is moved aside so the latest package can be published', async (t) => {
  const { root } = fixture(t);
  const previousEntry = { ...ENTRY, version: '0.1.32' };
  const previous = await prepare(root, previousEntry, { distribution: null, integrity: 'sha512-b2xk' });
  store.activate(root, previousEntry, previous);
  const broken = path.join(root, 'store', 'subapp-aily-chat', ENTRY.version);
  fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, 'partial.txt'), 'partial');
  const prepared = await prepare(root, ENTRY, { sleep: async () => {} });
  assert.equal(fs.readFileSync(path.join(prepared.packagePath, 'marker.txt'), 'utf8'), ENTRY.version);
  assert.equal(store.readSelection(root, { id: ENTRY.id, package: ENTRY.package }).version, '0.1.32');
  assert.equal(fs.existsSync(path.join(previous.packagePath, 'package.json')), true);
  store.activate(root, ENTRY, prepared);
  assert.equal(store.readSelection(root, { id: ENTRY.id, package: ENTRY.package }).version, ENTRY.version);
});

test('collects only unreferenced generations outside the three newest release versions', async t => {
  const { root } = fixture(t);
  const releases = new Map();
  for (let patch = 1; patch <= 11; patch += 1) {
    const entry = { ...ENTRY, version: `0.1.${patch}` };
    releases.set(patch, { entry, prepared: await prepare(root, entry) });
  }
  const active = store.activePath(root, ENTRY);
  for (const [previous, selected, backup] of [
    [1, 2, 'aily-dev-backup'],
    [3, 4, 'aily-next-backup'],
    [5, 6],
  ]) {
    for (const patch of [previous, selected]) {
      const { entry, prepared } = releases.get(patch);
      store.activate(root, entry, prepared, { mode: 'pinned' });
    }
    if (backup) fs.copyFileSync(active, `${active}.${backup}`);
  }

  const candidates = store.collectObsoleteVersions(root, releases.get(11).entry);
  assert.deepEqual(candidates.sort((a, b) => a.version.localeCompare(b.version)), [7, 8].map(patch => {
    const { entry, prepared } = releases.get(patch);
    return { version: entry.version, directory: prepared.project };
  }));
  assert.equal(store.readSelection(root, ENTRY).version, '0.1.6');
  for (const { prepared } of releases.values()) assert.ok(fs.existsSync(prepared.project));
});

test('skips local builds, unverified directories and junctions when recognizing releases', async t => {
  const { temporary, root } = fixture(t);
  const obsoleteEntry = { ...ENTRY, version: '0.1.30' };
  const obsolete = await prepare(root, obsoleteEntry, { installMode: 'legacy-npm' });
  for (const version of ['0.1.31', '0.1.32']) await prepare(root, { ...ENTRY, version });
  const current = await prepare(root);
  store.activate(root, ENTRY, current);
  await prepare(root, { ...ENTRY, version: '0.2.0-dev' }, { distribution: null, installMode: 'development' });
  await prepare(root, { ...ENTRY, version: '0.2.0-next' }, { distribution: null, installMode: 'next' });

  const parent = path.dirname(current.project);
  const unverified = await prepare(root, { ...ENTRY, version: '0.2.2' });
  fs.rmSync(path.join(unverified.project, 'ready.json'));
  const outside = await prepare(path.join(temporary, 'outside'), { ...ENTRY, version: '0.2.3' });
  fs.symlinkSync(outside.project, path.join(parent, outside.version), process.platform === 'win32' ? 'junction' : 'dir');
  fs.mkdirSync(path.join(parent, '.staging-0.2.4'));

  const active = store.activePath(root, ENTRY);
  fs.writeFileSync(`${active}.aily-dev-backup`, JSON.stringify({ devActiveOriginallyMissing: true }));
  fs.writeFileSync(`${active}.aily-next-backup`, JSON.stringify({ nextActiveOriginallyMissing: true }));

  assert.deepEqual(store.collectObsoleteVersions(root, ENTRY), [{ version: obsolete.version, directory: obsolete.project }]);
  assert.ok(fs.existsSync(outside.project));
});

test('does not nominate releases when a selector cannot be verified', async t => {
  const { root } = fixture(t);
  for (const version of ['0.1.30', '0.1.31', '0.1.32']) await prepare(root, { ...ENTRY, version });
  store.activate(root, ENTRY, await prepare(root));
  const active = store.activePath(root, ENTRY);
  const original = fs.readFileSync(active);
  assert.equal(store.collectObsoleteVersions(root, ENTRY).length, 1);

  for (const file of [active, `${active}.aily-dev-backup`, `${active}.aily-next-backup`]) {
    fs.writeFileSync(file, '{');
    let candidates;
    try {
      candidates = store.collectObsoleteVersions(root, ENTRY);
    } catch (error) {
      assert.ok(error instanceof SyntaxError, `Unexpected error for ${path.basename(file)}: ${error.message}`);
      candidates = [];
    }
    assert.deepEqual(candidates, [], path.basename(file));
    if (file === active) fs.writeFileSync(active, original);
    else fs.rmSync(file);
  }
});

test('consecutive Beta updates preserve the last regular release for a stable host', async t => {
  const { root } = fixture(t);
  store.activate(root, ENTRY, await prepare(root));

  for (const version of ['0.1.34-beta.1', '0.1.34-beta.2', '0.1.35-beta.1']) {
    const entry = { ...ENTRY, version };
    store.activate(root, entry, await prepare(root, entry));
    assert.equal(store.readSelection(root, entry).version, version);
    assert.equal(store.readActiveManifest(root, entry).previous.version, ENTRY.version);
  }

  const stable = { ...ENTRY, version: '0.1.35' };
  store.activate(root, stable, await prepare(root, stable));
  const next = { ...ENTRY, version: '0.1.36-beta.1' };
  store.activate(root, next, await prepare(root, next));
  assert.equal(store.readActiveManifest(root, next).previous.version, stable.version);
});
