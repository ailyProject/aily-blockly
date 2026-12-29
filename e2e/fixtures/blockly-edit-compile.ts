import { execFileSync } from 'node:child_process';
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { expect } from './electron-app';
import { sha256 } from './blockly-edit-save';

export async function compileEditedProject(win: Page, info: TestInfo, project: string, profile: string, label: string) {
  const latest = async () => JSON.parse(await readFile(path.join(project, '.log/compile/latest-result.json'), 'utf8'));
  const previous = await latest().catch(() => null);
  const builder = process.env['AILY_E2E_BUILDER'];
  const entry = path.join(profile, 'npm-global/bin/aily-builder');
  let observed = false;
  await win.locator('app-header app-act-btn[data-action="compile"]').click();
  await expect.poll(async () => {
    if (builder && !observed && process.platform === 'darwin') {
      const processes = execFileSync('ps', ['-axo', 'command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      observed = processes.includes(entry + ' compile ');
    }
    const result = await latest().catch(() => null);
    return result?.finishedAt > (previous?.finishedAt ?? 0);
  }, { timeout: 120_000, intervals: [200, 300, 500] }).toBe(true);
  const receipt = await latest();
  await writeFile(info.outputPath(label + '-compile.json'), JSON.stringify(receipt, null, 2));
  expect(receipt.success, receipt.fullStdErr).toBe(true);
  expect(receipt.buildRequestId).not.toBe(previous?.buildRequestId);
  const report = JSON.parse(await readFile(path.join(project, '.build/aily-builder-compile-report.json'), 'utf8'));
  expect(report.status).toBe('passed');
  const binary = path.join(project, '.build/sketch.bin');
  const bytes = (await stat(binary)).size;
  expect(bytes).toBeGreaterThan(0);
  const sketch = await readFile(path.join(project, '.temp/sketch/sketch.ino'), 'utf8');
  const evidence: Record<string, unknown> = { bytes, firmware: sha256(await readFile(binary)), report };
  if (builder && process.platform === 'darwin') {
    expect(observed, 'Expected an actual child from the isolated Builder installation').toBe(true);
    const main = await realpath(entry);
    const bundle = path.join(path.dirname(main), 'aily-builder.js');
    const digest = sha256(await readFile(bundle));
    expect(digest).toBe(sha256(await readFile(path.join(builder, 'dist/bundle-min/aily-builder.js'))));
    Object.assign(evidence, { entry, main, digest });
  }
  await writeFile(info.outputPath(label + '-build.json'), JSON.stringify(evidence, null, 2));
  await writeFile(info.outputPath(label + '-compiled.ino'), sketch);
  return sketch;
}
