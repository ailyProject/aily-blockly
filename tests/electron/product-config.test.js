'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { loadProductConfig, saveProductConfig } = require('../../electron/config-persistence');

function configFile(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'product-config-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  return path.join(temp, 'config.json');
}

const defaults = { blockly: { sounds: true, betaUpdates: false }, coder: { enabled: true, betaUpdates: false } };

for (const [product, marker, other, otherMarker] of [
  ['blockly', 'lastBlocklyBeta', 'coder', 'lastCoderBeta'],
  ['coder', 'lastCoderBeta', 'blockly', 'lastBlocklyBeta'],
]) {
  test(`${product} rollback only consumes its own marker and switch`, t => {
    const file = configFile(t);
    const both = loadProductConfig(file, defaults, product, true);
    assert.equal(both[marker], true);
    loadProductConfig(file, defaults, other, true);
    for (const id of [product, other]) {
      saveProductConfig(file, id, both, { ...both, [id]: { ...both[id], betaUpdates: true } });
    }
    const dev = loadProductConfig(file, defaults, product, null);
    assert.equal(dev[marker], true);
    assert.equal(dev[otherMarker], true);
    assert.equal(dev[product].betaUpdates, true);
    assert.equal(dev[other].betaUpdates, true);
    const rollback = loadProductConfig(file, defaults, product, false);
    assert.equal(rollback[marker], undefined);
    assert.equal(rollback[otherMarker], true);
    assert.deepEqual(rollback[product], defaults[product]);
    assert.deepEqual(rollback[other], { ...defaults[other], betaUpdates: true });
    const stale = saveProductConfig(file, other, {}, dev);
    assert.deepEqual(stale, rollback);
    const enabled = saveProductConfig(file, product, rollback, dev);
    assert.equal(enabled[marker], undefined);
    assert.equal(loadProductConfig(file, defaults, product, false)[product].betaUpdates, true);
  });
}

test('two hosts writing the same settings file retain both changes', async t => {
  const file = configFile(t);
  loadProductConfig(file, defaults, 'blockly', false);
  const command = `
    const { saveProductConfig } = require(process.argv[1]);
    const [file, product] = process.argv.slice(2);
    for (let i = 0; i < 30; ++i) {
      saveProductConfig(file, product, {}, { [product]: { betaUpdates: i % 2 === 1, count: i } });
    }
  `;
  await Promise.all(['blockly', 'coder'].map(product => promisify(execFile)(process.execPath,
    ['-e', command, require.resolve('../../electron/config-persistence'), file, product])));
  const config = JSON.parse(fs.readFileSync(file));
  for (const product of ['blockly', 'coder']) {
    assert.deepEqual(config[product], { betaUpdates: true, count: 29 });
  }
});
