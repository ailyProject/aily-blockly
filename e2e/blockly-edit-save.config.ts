import { defineConfig } from '@playwright/test';

const run = process.env['AILY_EDIT_SAVE_RUN'] ??= String(Date.now());
if (!/^\d+$/.test(run)) throw Error('Invalid edit-save run id');
console.log('Edit-save evidence: e2e/test-results/blockly-edit-save/' + run);

export default defineConfig({
  testDir: './tests', testMatch: ['blockly-edit-save.spec.ts', 'blockly-clipboard.spec.ts'], workers: 1,
  timeout: 360_000, expect: { timeout: 20_000 }, reporter: [['list']],
  outputDir: './test-results/blockly-edit-save/' + run,
});
