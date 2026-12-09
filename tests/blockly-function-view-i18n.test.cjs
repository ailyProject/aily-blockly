'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const languages = require('../public/i18n/i18n.json');

const keys = ['ALL', 'BLOCKS', 'GLOBAL', 'LABEL', 'OTHER', 'UNNAMED'];

for (const { code } of languages) {
  test(`Blockly function view labels are translated for ${code}`, () => {
    const { BLOCKLY_FUNCTION_VIEW: labels } = require(`../public/i18n/${code}/${code}.json`);
    assert.ok(labels, `${code} is missing the Blockly function view dictionary`);
    assert.deepEqual(Object.keys(labels).sort(), keys);
    for (const key of keys) {
      assert.equal(typeof labels[key], 'string');
      assert.ok(labels[key].trim() && !labels[key].includes('BLOCKLY_FUNCTION_VIEW.'), key);
    }
  });
}
