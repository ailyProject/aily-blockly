// Executed by the bundled Node, with npm's own config and dependency resolver.
// The request/result travel over pipes; the main dependency manager owns archives.
let checkpointDisconnect;
async function run(request) {
  const path = require('node:path');
  const { createHash } = require('node:crypto');
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const hiddenLockPath = 'node_modules/.package-lock.json';
  let writtenHiddenLock, writtenPackageLock;
  const checkpoint = async (locations, writes) => {
    if (!request.environmentCheckpoint) return;
    const token = require('node:crypto').randomUUID();
    await new Promise((resolve, reject) => {
      const receive = value => {
        if (value?.type !== 'environment-checkpoint-ack' || value.token !== token) return;
        process.removeListener('message', receive);
        value.ok ? resolve() : reject(new Error(value.error || 'Environment preservation failed'));
      };
      process.on('message', receive);
      process.send({ type: 'environment-before-reify', token, locations, ...(writes ? { writes } : {}) });
    });
  };
  if (request.environmentCheckpoint) {
    checkpointDisconnect = () => process.exit(1);
    process.once('disconnect', checkpointDisconnect);
    // npm destructures this builtin before constructing its actual writers.
    // Preserve their exact original input-write intent before delegating; no
    // package/body text is emitted to diagnostics or returned to the model.
    const promises = require('node:fs/promises'), write = promises.writeFile;
    promises.writeFile = async (file, bytes, ...args) => {
      const relative = typeof file === 'string' ? path.relative(process.cwd(), path.resolve(file)).replace(/\\/g, '/') : '';
      if (['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', hiddenLockPath].includes(relative)) {
        const content = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : typeof bytes === 'string' ? bytes : null;
        if (content === null) throw new Error('Unsupported managed dependency input encoding');
        await checkpoint([], { [relative]: content });
        const result = await write.call(promises, file, bytes, ...args);
        if (relative === hiddenLockPath) writtenHiddenLock = hash(bytes);
        if (relative === 'package-lock.json') writtenPackageLock = hash(bytes);
        return result;
      }
      return write.call(promises, file, bytes, ...args);
    };
  }
  async function prepareSources(manifest, hiddenLockSha256 = request.hiddenLockSha256) {
    const fs = require('node:fs');
    const { collectLibraryPackages, extractLibrarySourceArchive, extractLibrarySourceArchiveAsync, createLibrarySourceFingerprint } = require(request.preprocessPath);
    const dependencies = Object.assign({}, ...['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].map(field => manifest[field]));
    const libraries = collectLibraryPackages(dependencies, process.cwd());
    // History binds the canonical files exactly. The compiler can read
    // src.7z in its own build workspace without expanding it through the link.
    const realpath = fs.realpathSync.native || fs.realpathSync;
    const canonical = new Set((request.historyCanonicalSources ?? []).map(relative => path.resolve(process.cwd(), relative)));
    const expansions = libraries.filter(({ packagePath }) => !fs.existsSync(path.join(packagePath, 'src'))
      && fs.existsSync(path.join(packagePath, 'src.7z')) && (!canonical.size || !canonical.has(realpath(packagePath))));
    const expandable = new Set(expansions.map(library => library.packagePath));
    if (expansions.length) await checkpoint(expansions.map(library => path.posix.join('node_modules', library.packageName)));
    const parallel = request.freshInstall && expansions.length > 1 && typeof extractLibrarySourceArchiveAsync === 'function';
    const prepare = async library => {
      const source = path.join(library.packagePath, 'src');
      const archive = path.join(library.packagePath, 'src.7z');
      try {
        if (!fs.existsSync(source) && expandable.has(library.packagePath)) {
          try {
            if (parallel) await extractLibrarySourceArchiveAsync(request.extractor, archive, source);
            else extractLibrarySourceArchive(request.extractor, archive, source);
          }
          catch (error) { throw new Error(`库 ${library.packageName} 解压失败: ${error.message}`); }
        }
        if (fs.existsSync(source)) {
          if (!fs.statSync(source).isDirectory() || !fs.readdirSync(source).length) {
            throw new Error(`库 ${library.packageName} 的 src 目录不完整`);
          }
          createLibrarySourceFingerprint(source);
        }
      } catch (error) {
        if (request.isolatableSources?.includes(library.packageName)) error.sourceLibrary = library.packageName;
        throw error;
      }
    };
    // Fresh registry trees have disjoint, checkpointed package directories.
    // Drain every running extractor before a failure can trigger rollback.
    // Existing trees and library isolation keep deterministic sequential I/O.
    const width = parallel ? 3 : 1;
    for (let i = 0; i < libraries.length; i += width) {
      const results = await Promise.allSettled(libraries.slice(i, i + width).map(prepare));
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    // Source extraction changes package-directory mtimes after npm reify.
    // Without renewing this exact hidden lock, Arborist discards the registry
    // integrity of just-installed packages and offers to unpack them again.
    // Canonical package-lock.json is unaffected.
    if (expansions.length && hiddenLockSha256) {
      const stat = fs.lstatSync(hiddenLockPath, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.nlink === 1 && !fs.lstatSync('node_modules').isSymbolicLink()) {
        const fd = fs.openSync(hiddenLockPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
        try {
          const bound = fs.fstatSync(fd);
          if (bound.dev === stat.dev && bound.ino === stat.ino && hash(fs.readFileSync(fd)) === hiddenLockSha256) {
            const latestExpansion = Math.max(...expansions.map(library => fs.statSync(library.packagePath).mtimeMs));
            fs.futimesSync(fd, bound.atime, new Date(Math.max(Date.now(), Math.ceil(latestExpansion))));
          }
        } finally { fs.closeSync(fd); }
      }
    }
    return { manifest };
  }
  if (request.materializeSources) return prepareSources(request.manifest);
  const Arborist = require(path.join(request.npmRoot, 'node_modules/@npmcli/arborist'));
  const npa = require(path.join(request.npmRoot, 'node_modules/npm-package-arg'));
  if (request.reconcileOnly && !request.freshInstall && !request.save && !request.add?.length && !request.remove?.length && !request.install?.length) {
    const manifest = await readUnchangedDependencyTree(Arborist, npa);
    if (manifest) return { manifest, unchanged: true };
  }
  const Npm = require(path.join(request.npmRoot, 'lib/npm.js'));
  // node -e has no script argument. npm config expects argv[0:2] to be
  // executable/script, otherwise it drops the install command.
  process.argv = [process.execPath, 'npm'];
  const npm = new Npm({ argv: ['install', '--no-audit', '--no-fund', '--foreground-scripts'] });
  try {
    await npm.load();
    // On an empty project npm can install and write its own matching lock
    // from one ideal tree. A package-lock-only request must never install.
    const fresh = request.freshInstall && request.environmentCheckpoint && request.reconcileOnly
      && !request.save && !npm.flatOptions.dryRun && npm.flatOptions.packageLock !== false;
    const additions = new Map((request.add || []).map(spec => [npa(spec).name, spec]));
    for (const spec of request.install || []) additions.set(npa(spec).name, spec);
    let options = { ...npm.flatOptions, ...request.options, path: process.cwd(),
      global: false, workspaces: false, audit: false, fund: false,
      ...(request.reconcileOnly ? { forceActual: true } : {}),
      add: [...additions.values()], rm: (request.remove || []).filter(name => !additions.has(name)), save: request.save === true || !!fresh,
      savePrefix: '', packageLockOnly: request.save === true, foregroundScripts: true,
      // Managed changes promise a bounded filesystem mutation set. Arbitrary
      // lifecycle scripts cannot participate in that promise; source expansion
      // remains the explicit, checkpointed materializeSources operation above.
      ...(request.environmentCheckpoint ? { ignoreScripts: true } : {}) };
    let arb = new Arborist(options);
    let isolation;
    if (request.isolateBlocklyLibraries) {
      if (!request.environmentCheckpoint) throw new Error('Blockly library isolation requires a managed checkpoint.');
      isolation = await planBlocklyLibraryIsolation(Arborist, npa, options, request.isolateBlocklyLibraries);
      ({ arb, options } = isolation);
    }
    if (request.environmentCheckpoint) {
      const actual = await arb.loadActual({ forceActual: !isolation });
      if (fresh && arb.options?.packumentCache) {
        // On a fresh tree Arborist otherwise revalidates direct dependencies
        // serially, even when every tarball is cached. Use this very install's
        // registry, credentials, cache policy and in-memory metadata cache.
        // Arborist still resolves versions and verifies the downloaded bytes.
        const names = Object.keys(request.freshInstall.dependencies || {});
        const pacote = require(path.join(request.npmRoot, 'node_modules/pacote'));
        const width = Math.min(6, Math.max(1, arb.options.maxSockets || 6));
        for (let i = 0; i < names.length; i += width) {
          const results = await Promise.allSettled(names.slice(i, i + width).map(async name => {
            const spec = npa.resolve(name, request.freshInstall.dependencies[name]);
            // A speculative read must not wait through an additional npm
            // backoff cycle. The resolver below retains its configured retries.
            if (spec.registry) await pacote.packument(spec, {
              ...arb.options, fullMetadata: true, retry: { retries: 0 },
            });
          }));
          // Stop prefetching on a miss. The normal resolver owns diagnostics,
          // fallback metadata, failure isolation and retries.
          if (results.some(result => result.status === 'rejected')) break;
        }
      }
      const ideal = await arb.buildIdealTree(options);
      const identity = node => JSON.stringify([node.version, node.resolved, node.integrity,
        node.isLink, node.realpath, node.package?.dependencies, node.package?.optionalDependencies]);
      const locations = new Set();
      const retained = isolation?.retaining.length ? retainedInstallLocations(actual, isolation.retaining) : new Set();
      const retainBins = node => {
        const bins = typeof node?.package?.bin === 'string' ? [node.name.split('/').pop()] : Object.keys(node?.package?.bin || {});
        for (const name of bins) for (const suffix of process.platform === 'win32' ? ['', '.cmd', '.ps1'] : ['']) {
          locations.add(`node_modules/.bin/${name}${suffix}`);
        }
      };
      for (const [location, node] of actual.inventory) {
        if (!location || !location.startsWith('node_modules/')) continue;
        const target = ideal.inventory.get(location);
        if (request.reconcileOnly && node.extraneous || !target || identity(node) !== identity(target) || additions.has(node.name)) {
          if (retained.has(location)) {
            throw new Error(`单独处理 ${isolation.target} 会修改已安装依赖 ${node.name}。请检查依赖后重新打开项目。`);
          }
          locations.add(location);
          retainBins(node);
          retainBins(target);
        }
      }
      for (const [location, node] of ideal.inventory) {
        // Inventory.has() takes a Node; a location string always misses.
        if (location?.startsWith('node_modules/') && !actual.inventory.get(location)) { locations.add(location); retainBins(node); }
      }
      await checkpoint([...locations].sort());
    }
    // Without a root lockfile, plain reify can retain packages recorded by the
    // hidden lockfile after an interrupted edit. A clean reopen must prune them.
    const installTarget = arb.idealTree;
    try {
      if (request.reconcileOnly) await arb.prune(options);
      else await arb.reify(options);
    } catch (error) {
      if (isolation && dependencyCanFailIndependently(error)) {
        error.sourceLibrary = failedInstallCandidate(error, installTarget, isolation.candidates);
      }
      throw error;
    }
    const tree = arb.actualTree || arb.idealTree;
    if (isolation) verifyIsolatedInstall(tree, isolation, options.rm);
    const manifest = JSON.parse(JSON.stringify(tree.package));
    delete manifest._id;
    if (!request.save) for (const name of additions.keys()) {
      // npm accepts a dangling file: link as a successful reify. The library
      // manager must not acknowledge a package that cannot actually be loaded.
      const node = tree.children.get(name);
      const file = node && path.join(node.path, 'package.json');
      if (!file || !require('node:fs').existsSync(file)) throw new Error(`Installed library is missing package.json: ${name}`);
    }
    // Preserve file/link specs, but pin newly resolved registry versions so a
    // later operation/save cannot silently upgrade an unsaved installation.
    for (const name of additions.keys()) {
      const node = tree.children.get(name);
      for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        const spec = manifest[field]?.[name];
        if (spec && node?.version && npa.resolve(name, spec).registry) manifest[field][name] = node.version;
      }
    }
    if (fresh) {
      const fs = require('node:fs');
      // Bind preparation to npm's checkpointed bytes, including the interval
      // between writing the root lock and the hidden lock.
      const verifyLock = () => {
        if (!writtenPackageLock || hash(fs.readFileSync('package-lock.json')) !== writtenPackageLock) {
          throw new Error('Dependency lock changed while preparing library sources.');
        }
      };
      verifyLock();
      await prepareSources(request.freshInstall, writtenHiddenLock);
      verifyLock();
      return { manifest, preparedLock: writtenPackageLock };
    }
    const verifiedBlocklyLibraryManifests = {};
    for (const name of request.verifyBlocklyLibraries || []) {
      try {
        const bytes = installedRootManifest(tree, name);
        if (bytes) verifiedBlocklyLibraryManifests[name] = `sha256:${hash(bytes)}`;
      } catch { /* No usable package manifest to confirm. */ }
    }
    return { manifest, ...(request.verifyBlocklyLibraries ? { verifiedBlocklyLibraryManifests } : {}),
      ...(isolation ? { failures: isolation.failures, isolationCandidates: isolation.candidates, writtenHiddenLock } : {}) };
  } finally { npm.unload(); }
}

const isolatedLibraryName = /^@aily-project(?:-linux)?\/lib-(?!core-)[a-z\d][a-z\d._-]*$/;
const isolationDependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const knownDependencyFailures = new Set(['ETARGET', 'ENOVERSIONS', 'E404', 'E403', 'E401', 'ERESOLVE', 'EBADPLATFORM', 'EINTEGRITY', 'TAR_BAD_ARCHIVE',
  'ENOENT', 'ENOTCACHED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'E500', 'E502', 'E503', 'E504']);

function dependencyCanFailIndependently(error) {
  return knownDependencyFailures.has(error?.code) || knownDependencyFailures.has(error?.cause?.code);
}

function failedInstallCandidate(error, ideal, candidates) {
  const path = require('node:path');
  const pkgid = typeof error.pkgid === 'string' ? error.pkgid.match(/^(@[a-z0-9._-]+\/[a-z0-9._-]+)@/i)?.[1] : undefined;
  if (candidates.includes(pkgid)) return pkgid;
  const url = error.uri || error.url;
  const matches = candidates.filter(name => {
    const node = ideal?.edgesOut.get(name)?.to;
    if (!node) return false;
    if (typeof url === 'string' && node.resolved === url) return true;
    if (typeof error.path !== 'string' || !path.isAbsolute(error.path)) return false;
    const relative = path.relative(node.path, error.path);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function installedRootManifest(tree, name) {
  const fs = require('node:fs');
  const path = require('node:path');
  const edge = tree.edgesOut.get(name);
  if (!edge?.valid || !edge.to) return null;
  const file = path.join(edge.to.path, 'package.json');
  if (!fs.existsSync(file)) return null;
  const bytes = fs.readFileSync(file);
  const actual = JSON.parse(bytes.toString('utf8'));
  return actual.name === edge.to.package.name && actual.version === edge.to.version ? bytes : null;
}

function verifyIsolatedInstall(tree, { candidates, required }, omitted) {
  const expected = new Set([...required, ...candidates].filter(name => !omitted.includes(name)));
  for (const name of expected) {
    if (installedRootManifest(tree, name)) continue;
    const edge = tree.edgesOut.get(name);
    const error = new Error(`Validated install did not produce ${name}${edge?.spec ? '@' + edge.spec : ''}.`);
    if (candidates.includes(name)) error.sourceLibrary = name;
    throw error;
  }
}

function retainedInstallLocations(tree, names) {
  const visited = new Set();
  const pending = names.map(name => tree.edgesOut.get(name)?.to).filter(Boolean);
  while (pending.length) {
    const node = pending.pop();
    if (visited.has(node)) continue;
    visited.add(node);
    for (const edge of node.edgesOut.values()) if (edge.valid && edge.to) pending.push(edge.to);
  }
  return new Set([...visited].map(node => node.location));
}

async function planBlocklyLibraryIsolation(Arborist, npa, originalOptions, selection) {
  const fs = require('node:fs');
  const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const declarations = Object.assign({}, ...isolationDependencyFields.map(field => manifest[field]));
  const required = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
  const candidates = Object.keys(declarations).filter(name => typeof declarations[name] === 'string'
    && isolatedLibraryName.test(name) && ['version', 'range', 'tag'].includes(npa.resolve(name, declarations[name], process.cwd()).type)
    && isolationDependencyFields.every(field => manifest[field]?.[name] === undefined || manifest[field][name] === declarations[name]));
  const retry = selection.retry;
  if (retry && !candidates.includes(retry)) throw new Error('This Blockly library is no longer a declared registry dependency.');
  const unavailable = new Map(selection.unavailable || []);
  if ([...unavailable.keys()].some(name => !candidates.includes(name))) throw new Error('Cannot isolate a required project dependency.');
  const failures = [];
  const optional = new Set(candidates);
  const actual = await new Arborist(originalOptions).loadActual({ forceActual: true });
  const healthy = candidates.filter(name => {
    const edge = actual.edgesOut.get(name);
    return !unavailable.has(name) && !!edge?.valid && !!edge.to && !edge.to.isLink;
  });
  const probe = async names => {
    const options = { ...originalOptions, rm: [...names], save: false };
    const arb = new Arborist(options);
    const tree = await arb.buildIdealTree(options);
    // An omitted root may still be reachable through a healthy-looking library
    // or the board. A proven broken package must never re-enter by that route.
    for (const node of tree.inventory.values()) {
      if (node.location && unavailable.has(node.name)) {
        throw Object.assign(new Error(`${node.name}: ${unavailable.get(node.name)}`), { code: 'ETARGET' });
      }
    }
    return { arb, options };
  };
  if (selection.change) {
    const { action, name, spec } = selection.change;
    if (action === 'install') {
      const installation = npa(spec);
      if (installation.name !== name || !['version', 'range', 'tag'].includes(installation.type)
        || (Object.hasOwn(declarations, name) && !candidates.includes(name))) {
        throw new Error('The selected Blockly library must use a registry version.');
      }
      if (!candidates.includes(name)) candidates.push(name);
    }
    const omitted = selection.omitted || [];
    if (omitted.some(name => !candidates.includes(name))) throw new Error('Cannot omit a required project dependency.');
    const plan = await probe(action === 'remove' ? [...omitted, name] : omitted);
    return { ...plan, failures, candidates, required, target: name,
      retaining: [...required, ...healthy].filter(item => item !== name && !omitted.includes(item)) };
  }
  // A single-package retry keeps the existing healthy roots and leaves the
  // remaining missing roots untouched. The first attempt tries every root.
  const protectedRoots = retry ? healthy.filter(name => name !== retry) : [];
  for (const name of protectedRoots) optional.delete(name);
  let plan = await probe(optional);
  for (const name of retry ? [retry] : [...healthy, ...candidates.filter(name => !healthy.includes(name))]) {
    optional.delete(name);
    try {
      const message = unavailable.get(name);
      if (message) throw Object.assign(new Error(message), { code: 'ETARGET' });
      plan = await probe(optional);
    } catch (error) {
      if (!dependencyCanFailIndependently(error)) throw error;
      optional.add(name);
      failures.push({ name, spec: declarations[name], message: error.message });
    }
  }
  return { ...plan, failures, candidates, required, target: retry,
    retaining: retry ? [...required.filter(name => name !== retry), ...protectedRoots] : [] };
}

/** Read actual manifests rather than trusting node_modules' cached lockfile.
 * Any ambiguity falls back to npm's existing reconciliation path. */
async function readUnchangedDependencyTree(Arborist, npa) {
  try {
    const options = { path: process.cwd(), workspaces: false };
    const tree = await new Arborist(options).loadActual({ forceActual: true });
    if (tree.package.workspaces || tree.package.overrides) return null;
    for (const node of tree.inventory.values()) {
      if (node.isLink || node.extraneous || node.errors.length || node.package.bin) return null;
      for (const edge of node.edgesOut.values()) {
        // Local directories, tarballs and Git sources can change without a
        // version change. Let npm decide how those must be reinstalled.
        const spec = npa.resolve(edge.name, edge.spec, node.path);
        if (!edge.valid || !['version', 'range'].includes(spec.type)) return null;
      }
    }
    const fs = require('node:fs');
    if (fs.existsSync('package-lock.json') || fs.existsSync('npm-shrinkwrap.json')) {
      const saved = await new Arborist(options).loadVirtual();
      if (saved.inventory.size !== tree.inventory.size) return null;
      for (const [location, node] of saved.inventory) {
        const actual = tree.inventory.get(location);
        if (!actual || node.isLink || node.version !== actual.version) return null;
        if (node.resolved !== actual.resolved || node.integrity !== actual.integrity) return null;
      }
    }
    const manifest = JSON.parse(JSON.stringify(tree.package));
    delete manifest._id;
    return manifest;
  } catch {
    return null;
  }
}

if (require.main === module || process.env.AILY_LIBRARY_WORKER === '1') {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', value => { input += value; });
  process.stdin.on('end', () => run(JSON.parse(input)).then(
    result => {
      if (checkpointDisconnect) process.removeListener('disconnect', checkpointDisconnect);
      process.send({ ok: true, ...result }, () => process.disconnect());
    },
    error => {
      if (checkpointDisconnect) process.removeListener('disconnect', checkpointDisconnect);
      process.exitCode = 1;
      process.send({ ok: false, error: error.message, sourceLibrary: error.sourceLibrary }, () => process.disconnect());
    },
  ));
}
