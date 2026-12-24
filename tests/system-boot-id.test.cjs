'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const vm = require('node:vm');
const test = require('node:test');
const filename = require.resolve('../child/scripts/system-boot-id');
const uuid = '11111111-1111-4111-8111-111111111111';

for (const platform of ['darwin', 'linux', 'win32']) {
  for (const response of [uuid, '', '00000000-0000-0000-0000-000000000000', new Error('denied')]) {
    test(`${platform} kernel identity is cached and invalid queries remain unknown (${String(response)})`, () => {
      let calls = 0;
      const read = () => { calls++; if (response instanceof Error) throw response; return response; };
      const local = createRequire(filename);
      const context = { module: { exports: {} }, process: { platform, env: { SystemRoot: 'C:\\Windows' } },
        require: name => name === 'node:fs' ? { readFileSync: read } : name === 'node:child_process' ? {
          execFileSync: (command, args, options) => {
            assert.equal(options.windowsHide, true); assert.ok(options.timeout <= 3000);
            assert.equal(options.shell, undefined);
            if (platform === 'win32') {
              assert.ok(args.includes('-NoProfile')); assert.ok(args.includes('-NonInteractive'));
              assert.match(args.at(-1), /NtQuerySystemInformation\(90/);
            }
            return read();
          },
        } : local(name),
      };
      vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
      const { getSystemBootId, isSystemBootId } = context.module.exports;
      const expected = response === uuid ? `${platform}:${uuid}` : null;
      assert.equal(getSystemBootId(), expected); assert.equal(getSystemBootId(), expected);
      assert.equal(calls, 1);
      assert.equal(isSystemBootId(`${platform}:00000000-0000-0000-0000-000000000000`), false);
    });
  }
}

test('a Windows timeout can be retried by a subsequent request after a bounded cooldown', () => {
  let calls = 0, now = 5000;
  const local = createRequire(filename);
  const context = { module: { exports: {} }, process: { platform: 'win32', env: { SystemRoot: 'C:\\Windows' } },
    require: name => name === 'node:perf_hooks' ? { performance: { now: () => now } } : name === 'node:child_process' ? {
      execFileSync: (_command, _args, options) => {
        assert.equal(options.timeout, 3000);
        if (++calls === 1) throw Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' });
        return uuid;
      },
    } : local(name),
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  const { getSystemBootId } = context.module.exports;
  assert.equal(getSystemBootId(), null);
  assert.equal(getSystemBootId(), null);
  assert.equal(calls, 1);
  now += 2000;
  assert.equal(getSystemBootId(), `win32:${uuid}`);
  now += 10000;
  assert.equal(getSystemBootId(), `win32:${uuid}`);
  assert.equal(calls, 2);
});

// Load the production module with Windows paths on any developer machine.
function windowsFixture({ packaged, binding, powershell } = {}) {
  const root = 'C:\\app';
  const native = path.win32.join(root, packaged ? 'app.asar.unpacked' : '', 'electron/native/windows-process/x64/aily-job.node');
  const local = createRequire(filename), warnings = [], loads = [];
  let now = 0, shellCalls = 0;
  const context = {
    module: { exports: {} }, __dirname: path.win32.join(root, 'child/scripts'),
    process: { platform: 'win32', arch: 'x64', env: { SystemRoot: 'C:\\Windows', AILY_CHILD_PATH: 'C:\\unrelated' } },
    console: { warn: (key, detail) => warnings.push({ key, ...detail }) },
    require(name) {
      if (name === 'node:fs') return { existsSync: file => file === native ? !!binding : !!packaged && file === 'C:\\app\\app.asar' };
      if (name === 'node:path') return path.win32;
      if (name === 'node:perf_hooks') return { performance: { now: () => now } };
      if (name === 'node:child_process') return { execFileSync() { shellCalls++; return powershell?.(); } };
      if (name === native) { loads.push(name); return binding; }
      return local(name);
    },
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return { ...context.module.exports, warnings, loads, native, shellCalls: () => shellCalls, advance: ms => { now += ms; } };
}

for (const packaged of [false, true]) {
  test(`Windows ${packaged ? 'external child' : 'development'} loads the native GUID lazily without a PowerShell probe`, () => {
    const f = windowsFixture({ packaged, binding: { bootId: () => '00112233-4455-6677-8899-AABBCCDDEEFF' } });
    assert.equal(f.loads.length, 0);
    assert.equal(f.getSystemBootId(), 'win32:00112233-4455-6677-8899-aabbccddeeff');
    assert.equal(f.getSystemBootId(), 'win32:00112233-4455-6677-8899-aabbccddeeff');
    assert.deepEqual(f.loads, [f.native]);
    assert.equal(f.shellCalls(), 0);
    assert.deepEqual(f.warnings, []);
  });
}

test('native Windows probe fails closed and retries on later requests after 1, 3, then 10 seconds', () => {
  const values = [Object.assign(new Error('denied'), { code: 'BOOT_QUERY_FAILED' }), '', '00000000-0000-0000-0000-000000000000', 'bad', uuid];
  const f = windowsFixture({ binding: { bootId() {
    const value = values.shift();
    if (value instanceof Error) throw value;
    return value;
  } } });
  for (const [index, delay] of [1000, 3000, 10000, 10000].entries()) {
    assert.equal(f.getSystemBootId(), null);
    f.advance(delay - 1);
    assert.equal(f.getSystemBootId(), null);
    assert.equal(f.warnings.length, index + 1);
    assert.equal(f.warnings[index].source, 'native');
    assert.equal(f.warnings[index].reason, index === 0 ? 'BOOT_QUERY_FAILED' : 'INVALID_GUID');
    assert.equal(f.warnings[index].retryInMs, delay);
    f.advance(1);
  }
  assert.equal(f.getSystemBootId(), `win32:${uuid}`);
  assert.equal(f.shellCalls(), 0);
});

for (const binding of [undefined, {}]) {
  test(`Windows ${binding ? 'legacy binding' : 'standalone child'} recovers after a failed Add-Type probe`, () => {
    let first = true;
    const f = windowsFixture({ binding, powershell() {
      if (first) {
        first = false;
        throw Object.assign(new Error('unavailable temporary path'), { status: 1 });
      }
      return uuid;
    } });
    assert.equal(f.getSystemBootId(), null);
    assert.equal(f.warnings[0].reason, 'EXIT_1');
    assert.equal(f.warnings[0].source, 'powershell');
    f.advance(1300);
    assert.equal(f.getSystemBootId(), `win32:${uuid}`);
    assert.equal(f.shellCalls(), 2);
  });
}

test('independent processes read the same actual kernel boot identity', () => {
  const { getSystemBootId, isSystemBootId } = require(filename);
  const current = getSystemBootId();
  const child = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify(require(process.argv[1]).getSystemBootId()))', filename],
    { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout), current);
  if (process.platform === 'win32' && process.arch === 'x64') {
    const native = require('../electron/native/windows-process/x64/aily-job.node');
    assert.equal(current, `win32:${native.bootId()}`);
  }
  if (current !== null) assert.equal(isSystemBootId(current), true);
});
