'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const runtime = require('../scripts/build-windows-process-runtime.cjs');
const root = path.resolve(__dirname, '..');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aily-native-build-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const binary = dll => { const bytes = Buffer.alloc(128);bytes.write('MZ');bytes.writeUInt32LE(64, 60);bytes.write('PE\0\0', 64);bytes.writeUInt16LE(0x8664, 68);bytes.writeUInt16LE(dll ? 0x2000 : 0, 86);bytes.writeUInt16LE(0x20b, 88);return bytes; };
  const files = { 'aily-job.node': binary(true), 'aily-job-launcher.exe': binary(false) };
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(directory, name), bytes);
  const manifest = { version: 2, platform: 'win32', arch: 'x64', napi: 8, toolchain: { kind: 'clang-cl', baseline: 'sse2' },
    source: hash(Buffer.concat(['job.cc', 'launcher.cc'].map(name => fs.readFileSync(path.join(root, 'electron/native/windows-process', name))))),
    recipe: hash(fs.readFileSync(path.join(root, 'scripts/build-windows-process-runtime.cjs'))),
    files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, hash(bytes)])) };
  const save = () => fs.writeFileSync(path.join(directory, 'runtime.json'), JSON.stringify(manifest));save();
  return { directory, manifest, files, save };
}
test('verification rejects stale sources and a changed build recipe', t => {
  const f = fixture(t);assert.equal(runtime.verify('x64', f), f.directory);
  f.manifest.source = 'old-source';f.save();assert.throws(() => runtime.verify('x64', f), /rebuilt/);
  const g = fixture(t);g.manifest.recipe = 'old-recipe';g.save();assert.throws(() => runtime.verify('x64', g), /rebuilt/);
});
test('verification rejects corrupt bytes, wrong architecture and a DLL masquerading as a launcher', t => {
  const f = fixture(t), file = path.join(f.directory, 'aily-job-launcher.exe');
  fs.appendFileSync(file, 'changed');assert.throws(() => runtime.verify('x64', f), /checksum/);
  const bytes = f.files['aily-job-launcher.exe'];bytes.writeUInt16LE(0xaa64, 68);fs.writeFileSync(file, bytes);
  f.manifest.files['aily-job-launcher.exe'] = hash(bytes);f.save();assert.throws(() => runtime.verify('x64', f), /architecture/);
  bytes.writeUInt16LE(0x8664, 68);bytes.writeUInt16LE(0x2000, 86);fs.writeFileSync(file, bytes);
  f.manifest.files['aily-job-launcher.exe'] = hash(bytes);f.save();assert.throws(() => runtime.verify('x64', f), /binary type/);
});
test('unsupported target fails rather than shipping x64 bytes under another architecture', () => {
  assert.throws(() => runtime.build('arm64'), /supports x64/);
});
for (const useBundledClang of [false, true]) test(`${useBundledClang ? 'Bundled clang-cl' : 'Explicit MSVC'} builds and audits both Windows binaries for SSE2`, async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.directory, 'node_api.h'), '');
  const dumpbin = path.join(f.directory, 'dumpbin.exe');
  fs.writeFileSync(dumpbin, '');
  const vcInstallDir = path.join(f.directory, 'Visual Studio', 'VC');
  const bundledClang = path.join(vcInstallDir, 'Tools', 'Llvm', 'x64', 'bin', 'clang-cl.exe');
  fs.mkdirSync(path.dirname(bundledClang), { recursive: true });
  fs.writeFileSync(bundledClang, '');
  const module = { exports: {} }, file = path.join(root, 'scripts/build-windows-process-runtime.cjs');
  const invocations = [], audited = [];
  let instructions = '  0000000000000000: 66 0F EF C0        pxor xmm0,xmm0\r\n  0000000000000008: C5 6D FF';
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, __filename: file, __dirname: path.dirname(file), console: { info() {} }, Buffer,
    process: { platform: 'win32', env: {
      GITHUB_ACTIONS: 'true', NODE_INCLUDE_DIR: f.directory, VCINSTALLDIR: vcInstallDir, VSCMD_ARG_TGT_ARCH: 'x64',
      ...(!useBundledClang && { WINDOWS_CXX: 'cl.exe' }), Cl: '/arch:AVX2', _cl_: '/arch:AVX512',
      CCC_OVERRIDE_OPTIONS: '+-mavx2', INCLUDE: 'toolchain/include',
      PATH: f.directory, VCToolsVersion: '14.52.37029',
    } },
    require: name => name === 'node:child_process' ? { execFileSync: (compiler, args, options) => {
      if (args.includes('--version')) {
        assert.equal(compiler, bundledClang);
        return 'clang version 22.1.3\r\nTarget: x86_64-pc-windows-msvc\r\n';
      }
      if (compiler === dumpbin) {
        assert.deepEqual(Array.from(args.slice(0, 2)), ['/NOLOGO', '/DISASM:BYTES']);
        audited.push(path.basename(args[2]));
        return instructions;
      }
      invocations.push({ compiler, args, env: options.env });
      const output = args.find(arg => arg.startsWith('/OUT:')).slice('/OUT:'.length);
      fs.writeFileSync(output, f.files[path.basename(output)]);
    } } : require(name),
  });
  const destinationRoot = path.join(f.directory, '.aily/windows-process-runtime');
  const context = { electronPlatformName: 'win32', arch: require('electron-builder').Arch.x64,
    appOutDir: path.join(f.directory, 'dist'), packager: { projectDir: f.directory } };
  const pack = async () => {
    try { await module.exports.prepareForPack(context); }
    finally { module.exports.releasePackLease(context); }
  };
  const tracked = path.join(f.directory, 'electron/native/windows-process/x64');
  fs.mkdirSync(tracked, { recursive: true });
  fs.writeFileSync(path.join(tracked, 'runtime.json'), 'stale');
  await pack();
  assert.equal(fs.readFileSync(path.join(tracked, 'runtime.json'), 'utf8'), 'stale');
  const output = path.join(destinationRoot, 'x64');
  assert.equal(invocations.length, 2);
  assert.equal(invocations[0].args.includes('/Bv'), !useBundledClang);
  assert(invocations[0].args.includes('/LD'));
  assert(!invocations[1].args.includes('/LD'));
  assert.deepEqual(audited, ['job.cc.obj', 'launcher.cc.obj']);
  const toolchain = JSON.parse(fs.readFileSync(path.join(output, 'runtime.json'), 'utf8')).toolchain;
  assert.equal(toolchain.kind, useBundledClang ? 'clang-cl' : 'msvc');
  assert.equal(toolchain.baseline, 'sse2');
  assert.equal(toolchain.version, useBundledClang ? 'clang version 22.1.3' : '14.52.37029');
  for (const { compiler, args, env } of invocations) {
    assert.equal(compiler, useBundledClang ? bundledClang : 'cl.exe');
    const target = useBundledClang
      ? ['--no-default-config', '--target=x86_64-pc-windows-msvc', '/clang:-march=x86-64', '-fuse-ld=link']
      : ['/arch:SSE2'];
    for (const flag of [...target, '/O1', '/MT', '/GS', '/guard:cf', '/D_USE_STD_VECTOR_ALGORITHMS=0',
      '/DYNAMICBASE', '/NXCOMPAT', '/HIGHENTROPYVA', '/GUARD:CF']) assert(args.includes(flag));
    assert.equal(env.Cl, undefined);
    assert.equal(env._cl_, undefined);
    assert.equal(env.CCC_OVERRIDE_OPTIONS, undefined);
    assert.equal(env.INCLUDE, 'toolchain/include');
  }
  instructions = '  0000000000004FAA: C5 F9 EF C0        vpxor xmm0,xmm0,xmm0';
  await assert.rejects(pack(), /baseline violation.*4FAA.*vpxor/);
  instructions = '  0000000000000000: 62 F1 7D 08 EF C0  vpxord xmm0,xmm0,xmm0';
  assert.throws(() => module.exports.build('x64', { destinationRoot }), /baseline violation.*vpxord/);
  instructions = 'No disassembly of this object';
  assert.throws(() => module.exports.build('x64', { destinationRoot }), /No instruction bytes/);
  assert.equal(module.exports.verify('x64', { directory: output }), output);
});
test('tracked runtime matches the source, build recipe and SSE2 audit', () => {
  const directory = path.join(root, 'electron/native/windows-process/x64');
  assert.equal(runtime.verify('x64', { directory }), directory);
});
test('Windows packaging stages only verified prebuilt files without invoking any toolchain', async t => {
  const f = fixture(t), module = { exports: {} };
  const file = path.join(root, 'scripts/build-windows-process-runtime.cjs');
  const context = { electronPlatformName: 'win32', arch: require('electron-builder').Arch.x64,
    appOutDir: path.join(f.directory, 'dist'), packager: { projectDir: f.directory } };
  const source = path.join(f.directory, 'electron/native/windows-process/x64');
  const staged = path.join(f.directory, '.aily/windows-process-runtime/x64');
  const expected = [...Object.keys(f.files), 'runtime.json'].sort();
  for (const directory of [source, staged]) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'unrelated.exe'), '');
  }
  for (const name of expected) fs.copyFileSync(path.join(f.directory, name), path.join(source, name));
  let executions = 0;
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, __filename: file, __dirname: path.dirname(file), console, Buffer,
    process: { platform: 'win32', env: { WINDOWS_CXX: 'cl.exe', NODE_INCLUDE_DIR: 'missing' } },
    require: name => name === 'node:child_process' ? { execFileSync() { executions++;assert.fail('unexpected subprocess'); } } : require(name),
  });
  const pack = async () => {
    try { await module.exports.prepareForPack(context); }
    finally { module.exports.releasePackLease(context); }
  };
  await pack();
  assert.deepEqual(fs.readdirSync(staged).sort(), expected);
  for (const name of expected) assert.deepEqual(fs.readFileSync(path.join(staged, name)), fs.readFileSync(path.join(source, name)));

  // A previously staged copy must never mask bad or missing tracked artifacts.
  const manifest = path.join(source, 'runtime.json'), launcher = path.join(source, 'aily-job-launcher.exe');
  for (const change of [{ source: 'old' }, { recipe: 'old' }, { toolchain: {} }, { napi: 9 }, { arch: 'arm64' }]) {
    fs.writeFileSync(manifest, JSON.stringify({ ...f.manifest, ...change }));
    await assert.rejects(pack(), /rebuild:windows-process/);
  }
  fs.copyFileSync(path.join(f.directory, 'runtime.json'), manifest);
  fs.appendFileSync(launcher, 'corrupt');
  await assert.rejects(pack(), /checksum.*rebuild:windows-process/);
  fs.unlinkSync(launcher);
  await assert.rejects(pack(), /ENOENT.*rebuild:windows-process/);
  assert.equal(runtime.verify('x64', { directory: staged }), staged);
  assert.equal(executions, 0);
});
test('macOS packaging skips compilation and Windows runtime validation', async () => {
  await runtime.prepareForPack({ electronPlatformName: 'darwin' });
  runtime.verifyPackaged({ electronPlatformName: 'darwin' });
  runtime.smokePackaged({ electronPlatformName: 'darwin' });
});
for (const unpacked of [true, false]) test(`packaged verification checks actual ASAR flags and external bytes: unpacked=${unpacked}`, async t => {
  const { createPackageWithOptions } = require('@electron/asar');
  const f = fixture(t), resources = path.join(f.directory, 'resources'), source = path.join(f.directory, 'source');
  const relative = 'electron/native/windows-process/x64';
  const files = path.join(source, relative);fs.mkdirSync(files, { recursive: true });
  for (const name of ['aily-job.node', 'aily-job-launcher.exe', 'runtime.json']) fs.copyFileSync(path.join(f.directory, name), path.join(files, name));
  fs.mkdirSync(resources);
  await createPackageWithOptions(source, path.join(resources, 'app.asar'), unpacked ? { unpack: '**/*' } : {});
  const destination = path.join(resources, 'app.asar.unpacked', relative);
  // Physical files alone are insufficient if the archive still marks them packed.
  if (!unpacked) fs.cpSync(files, destination, { recursive: true });
  const context = { electronPlatformName: 'win32', arch: require('electron-builder').Arch.x64,
    appOutDir: f.directory, packager: { getResourcesDir: () => resources } };
  if (!unpacked) { assert.throws(() => runtime.verifyPackaged(context), /outside ASAR/);return; }
  runtime.verifyPackaged(context);
  fs.appendFileSync(path.join(destination, 'aily-job.node'), 'tampered');
  assert.throws(() => runtime.verifyPackaged(context), /checksum/);
});
test('Blockly and Coder stage Windows prebuilds before collection and validate after packing', () => {
  const blockly = require('../package.json').build, coder = require('../build/electron-builder.coder');
  for (const config of [blockly, coder]) {
    assert.equal(config.beforePack, 'scripts/prepare-windows-process-runtime.cjs');
    assert.equal(config.afterPack, 'scripts/package-child-resources.js');
    assert(config.asarUnpack.includes('.aily/windows-process-runtime/**/*.{node,exe,json}'));
    assert(config.files.find(item => item?.from === 'electron').filter.includes('!native/windows-process/**'));
    assert.deepEqual(config.win.files, [{ from: '.aily/windows-process-runtime', to: 'electron/native/windows-process', filter: ['${arch}/*.{node,exe,json}'] }]);
    assert.equal(config.mac.files, undefined);
  }
});
test('ASAR verification uses Windows separators when executed on Windows', t => {
  const f = fixture(t), module = { exports: {} }, files = [];
  const file = path.join(root, 'scripts/build-windows-process-runtime.cjs');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, __filename: file, __dirname: path.dirname(file), console, process, Buffer,
    require: name => {
      if (name === 'node:path') return path.win32;
      if (name === '@electron/asar') return { statFile: (_archive, name) => { files.push(name);return { unpacked: true }; } };
      if (name === 'node:fs') return { readFileSync: name => {
        const basename = path.win32.basename(name);
        if (['aily-job.node', 'aily-job-launcher.exe', 'runtime.json'].includes(basename)) return fs.readFileSync(path.join(f.directory, basename));
        return fs.readFileSync(path.join(root, basename === 'build-windows-process-runtime.cjs' ? 'scripts' : 'electron/native/windows-process', basename));
      } };
      return require(name);
    },
  });
  module.exports.verifyPackaged({ electronPlatformName: 'win32', arch: require('electron-builder').Arch.x64,
    appOutDir: 'C:\\app', packager: { getResourcesDir: () => 'C:\\app\\resources' } });
  assert.deepEqual(files, ['aily-job.node', 'aily-job-launcher.exe', 'runtime.json'].map(name => `electron\\native\\windows-process\\x64\\${name}`));
});
test('Windows packaged smoke checks descriptor removal and joins native cleanup with a clean load environment', async t => {
  const invocations = [];
  const module = { exports: {} }, file = path.join(root, 'scripts/build-windows-process-runtime.cjs');
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, __filename: file, __dirname: path.dirname(file), console: { info() {} },
    process: { platform: 'win32', env: { NODE_PATH: 'developer-modules', AILY_CHILD_PATH: 'developer-child' } },
    require: name => name === 'node:child_process' ? { execFileSync: (...args) => {
      invocations.push(args);
      return args[1][0] === '-e' ? 'PACKAGED_WINDOWS_JOB_OK' : 'PACKAGED_WINDOWS_CLI_DISCOVERY_OK';
    } } : require(name),
  });
  const resources = path.join(os.tmpdir(), 'native-smoke/resources');
  module.exports.smokePackaged({ electronPlatformName: 'win32', appOutDir: path.dirname(resources),
    packager: { getResourcesDir: () => resources, appInfo: { productFilename: 'aily blockly' } } });
  assert.equal(invocations.length, 2);
  const [invocation, cliProbe] = invocations;
  const profile = path.join(invocation[1][3], 'cli-profile');
  assert.deepEqual(Array.from(cliProbe[1]), [path.join(root, 'tests/electron/fixtures/windows-packaged-cli-smoke.cjs'), resources, profile]);
  assert.equal(cliProbe[2].env.HOME, profile);
  assert.equal(cliProbe[2].env.USERPROFILE, profile);
  assert.equal(cliProbe[2].env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(cliProbe[2].env.NODE_PATH, undefined);
  assert.equal(cliProbe[2].env.AILY_CHILD_PATH, undefined);
  assert.equal(invocation[2].env.NODE_PATH, undefined);
  assert.equal(invocation[2].env.AILY_CHILD_PATH, undefined);
  assert.equal(invocation[2].env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(fs.existsSync(invocation[1][3]), false);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aily-native-smoke-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const removals = [];
  const child = new EventEmitter();child.stdout = new EventEmitter();child.stderr = { pipe() {} };
  const messages = [];let stopped = false;
  vm.runInNewContext(invocation[1][1], {
    process: { argv: ['electron', resources, directory], pid: 1234, execPath: 'electron.exe', env: {}, stderr: {}, exit: assert.fail },
    console: { log: message => messages.push(message), error: assert.fail },
    setTimeout: () => ({}), clearTimeout() {},
    require: name => name.includes('owned-process.js') ? {
      runtime: () => ({ binding: {
        bootId: () => '00112233-4455-6677-8899-aabbccddeeff',
        removeDescriptor: (filename, field, identity) => {
          assert.equal(filename, path.join(directory, '1234.json'));
          removals.push(identity);
          const descriptor = JSON.parse(fs.readFileSync(filename, 'utf8'));
          if (descriptor[field] !== identity) return false;
          fs.unlinkSync(filename);
          return true;
        },
      } }), spawn: () => child,
      stopOwnedProcess: async target => { assert.equal(target, child);stopped = true;return true; },
      getOwnedProcessInfo: () => ({ active: 0 }),
    } : name === path.join(resources, 'child/scripts/system-boot-id.js') ? {
      isSystemBootId: require('../child/scripts/system-boot-id').isSystemBootId,
      getSystemBootId: () => 'win32:00112233-4455-6677-8899-aabbccddeeff',
    } : require(name),
  });
  assert.deepEqual(removals, ['b'.repeat(32), 'a'.repeat(32)]);
  assert.deepEqual(fs.readdirSync(directory), []);
  child.stdout.emit('data', Buffer.from('ready:1234\n'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, true);assert.deepEqual(messages, ['PACKAGED_WINDOWS_JOB_OK']);
});
