'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { inspectSerialPortOwner } = require('../../electron/serial-port-owner');

const macPort = '/dev/cu.usbmodem1101';
const macAlias = '/dev/tty.usbmodem1101';
const charDevice = async () => ({ isCharacterDevice: () => true });

test('macOS matches either serial alias and ignores the unrelated process and non-FD records', async () => {
  const result = await inspectSerialPortOwner(macPort, {
    platform: 'darwin',
    readStat: charDevice,
    run(file, args, options, callback) {
      assert.equal(file, '/usr/sbin/lsof');
      assert.deepEqual(args, ['-nP', '-F0pcfn', '--', macPort, macAlias]);
      assert.ok(options.timeout <= 3000);
      const fields = [
        'p11', 'cUnrelated', '\nf4', 'n/dev/cu.unrelated', '\n',
        'p12', 'cNo Descriptor', '\nftxt', `n${macPort}`, '\n',
        'p1234', 'cAily Monitor\x1b[31m', '\nf12', `n${macAlias}`, '\n',
      ];
      callback(null, fields.join('\0'));
    },
  });
  assert.deepEqual(result, { port: macPort, status: 'occupied', owner: { pid: 1234, name: 'Aily Monitor', source: 'lsof' } });
});

test('macOS reports a missing device and does not mistake an invisible owner for a free port', async () => {
  const missing = await inspectSerialPortOwner(macPort, {
    platform: 'darwin',
    readStat: async () => { throw Object.assign(new Error('Not found'), { code: 'ENOENT' }); },
    run: () => assert.fail('Missing device should not invoke lsof'),
  });
  assert.deepEqual(missing, { port: macPort, status: 'unconfirmed', reason: 'port-not-found' });
  const invisible = await inspectSerialPortOwner(macPort, {
    platform: 'darwin', readStat: charDevice,
    run: (_file, _args, _options, callback) => callback(Object.assign(new Error('No match'), { code: 1 }), ''),
  });
  assert.deepEqual(invisible, { port: macPort, status: 'unconfirmed', reason: 'owner-not-visible' });
});

test('Windows delivers the normalized port as data and reports only the verified process identity', async () => {
  const result = await inspectSerialPortOwner(String.raw`\\.\com6`, {
    platform: 'win32', systemRoot: String.raw`C:\Windows`,
    run(file, args, options, callback) {
      assert.equal(file, String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
      assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
      assert.ok(options.timeout <= 7000);
      assert.equal(options.env.AILY_SERIAL_OWNER_PORT, 'COM6');
      callback(null, 'occupied\t4820\tC:\\tools\\Serial Monitor.exe\r\n');
    },
  });
  assert.deepEqual(result, { port: 'COM6', status: 'occupied', owner: { pid: 4820, name: 'Serial Monitor.exe', source: 'windows-native' } });
});

test('unsupported hosts, malformed inputs, inaccessible process tables, and missing COM mappings stay unconfirmed', async () => {
  const unavailable = () => assert.fail('Invalid or unsupported port must not launch a command');
  assert.deepEqual(await inspectSerialPortOwner('COM6 & whoami', { platform: 'win32', run: unavailable }), {
    port: '', status: 'unconfirmed', reason: 'invalid-port',
  });
  assert.deepEqual(await inspectSerialPortOwner('/dev/ttyUSB0', { platform: 'linux', run: unavailable }), {
    port: '', status: 'unconfirmed', reason: 'unsupported',
  });

  for (const [error, stdout, reason] of [
    [new Error('Access denied'), '', 'query-failed'],
    [null, 'inspection-limit\r\n', 'inspection-limit'],
    [null, 'port-not-found\r\n', 'port-not-found'],
    [null, 'occupied\t-2\tInvalid.exe', 'query-failed'],
  ]) {
    assert.deepEqual(await inspectSerialPortOwner('COM7', {
      platform: 'win32', systemRoot: String.raw`C:\Windows`,
      run: (_file, _args, _options, callback) => callback(error, stdout),
    }), { port: 'COM7', status: 'unconfirmed', reason });
  }
});
