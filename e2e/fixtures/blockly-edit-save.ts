import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { expect } from './electron-app';

export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

export async function dragBlock(win: Page, type: string, existingId?: string) {
  const before = await win.evaluate(async ({ type, existingId }) => {
    const w = window as any, ws = w.blocklyWorkspace;
    let b = existingId && ws.getBlockById(existingId);
    if (!existingId) {
      const toolbox = ws.getToolbox();
      const category = toolbox.getToolboxItems().find(item => item.getContents?.().some?.(entry => entry.type === type));
      if (!category) throw new Error('Missing toolbox category for ' + type);
      toolbox.setSelectedItem(category);
      await w.Blockly.renderManagement.finishQueuedRenders();
      const flyout = ws.getFlyout().getWorkspace();
      b = flyout.getTopBlocks(false).find(block => block.type === type);
      flyout.scrollbar.setY(Math.max(0, b.getRelativeToSurfaceXY().y * flyout.scale - 60));
    }
    b.getSvgRoot().setAttribute('data-edit-drag', 'true');
    const rect = ws.getInjectionDiv().getBoundingClientRect();
    return { ids: ws.getAllBlocks(false).map(b => b.id), x: rect.left + rect.width * .64, y: rect.top + rect.height * (type === 'servo_write' ? .55 : .21),
      initial: b.getRelativeToSurfaceXY().x };
  }, { type, existingId });
  const handle = win.locator(existingId ? '[data-edit-drag] .blocklyText' : '[data-edit-drag] > .blocklyPath').first();
  await expect(handle).toBeVisible();
  // Match the native toolbox drag tests. Start on the block body, clear of
  // editable fields, after the flyout has slid into its final position.
  if (!existingId) await win.waitForTimeout(500);
  await expect.poll(() => handle.evaluate((el, moving) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + (moving ? r.width / 2 : 8), r.y + (moving ? r.height / 2 : 12));
    return !!hit?.closest(moving ? '[data-edit-drag]' : '.blocklyFlyout');
  }, !!existingId)).toBe(true);
  const box = await handle.boundingBox();
  const x = box!.x + (existingId ? box!.width / 2 : 8), y = box!.y + (existingId ? box!.height / 2 : 12);
  await handle.evaluate(el => el.closest('[data-edit-drag]')!.removeAttribute('data-edit-drag'));
  await win.mouse.move(x, y);
  await win.mouse.down();
  try {
    await win.mouse.move(x + 16, y + 6, { steps: 3 });
    await win.mouse.move(existingId ? x + 125 : before.x, existingId ? y + 55 : before.y, { steps: 20 });
    await expect.poll(() => win.evaluate(() => (window as any).blocklyWorkspace.isDragging()), { timeout: 2000 }).toBe(true);
  } finally { await win.mouse.up(); }
  return win.evaluate(({ type, before, existingId }) => {
    const ws = (window as any).blocklyWorkspace;
    const b = existingId ? ws.getBlockById(existingId) : ws.getAllBlocks(false).find(b => b.type === type && !before.ids.includes(b.id));
    if (!b || existingId && b.getRelativeToSurfaceXY().x === before.initial) throw new Error('Drag did not change the workspace');
    return b.id as string;
  }, { type, before, existingId });
}

export function editCheckpoints(win: Page, info: TestInfo, project: string, automatic: boolean) {
  const steps: object[] = [];
  const disk = () => readFile(path.join(project, 'project.abi'), 'utf8');
  const snapshot = () => win.evaluate(async () => {
    const w = window as any;
    await w.Blockly.renderManagement.finishQueuedRenders();
    return JSON.parse(JSON.stringify(w.Blockly.serialization.workspaces.save(w.blocklyWorkspace)));
  });
  const check = async (name: string, options: { readOnly?: boolean; recovery?: boolean } = {}) => {
    console.log('Checking', name);
    // Blockly dispatches grouped deletes after rendering. Let variable cleanup
    // run before recording what the native save must preserve.
    await win.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)))));
    const expected = await snapshot();
    const initial = await disk();
    const title = win.locator('app-header .project-box');
    if (automatic && !options.readOnly) {
      await expect.poll(disk).not.toBe(initial);
      await expect.poll(() => win.evaluate(() => {
        const w = window as any;
        return w.ng.getComponent(document.querySelector('app-header')).autoSaveState;
      })).toBe('saved');
    } else {
      const result = await win.evaluate(async project => {
        const realm = (document.querySelector('iframe[data-blockly-generator-runtime]') as HTMLIFrameElement).contentWindow as any;
        return realm.projectService.save(project, 30000);
      }, project);
      expect(result, name).toMatchObject({ success: true, partial: false, generatedCodePublished: true });
      expect(result.evidence.binding.abiHash).toBe('sha256:' + sha256(await disk()));
    }
    await expect(title).toHaveAttribute('data-unsaved', 'false');
    const text = await disk(), doc = JSON.parse(text);
    const page = doc.pages.find(page => page.id === doc.activePageId);
    const saved = { ...page.content, ...(doc.sharedModel.variables && { variables: doc.sharedModel.variables }) };
    saved.blocks.blocks.unshift(...doc.sharedModel.procedureBlocks);
    const current = await snapshot();
    expect(saved, name).toEqual(current);
    if (options.recovery) {
      // Reconcile just the one injected duplicate. A successful save must
      // preserve every other ID, field, variable and connection.
      const covered = (tree: any) => {
        const shadows: { id: string }[] = [];
        function collect(value: any) {
          if (!value || typeof value !== 'object') return;
          if (value.block && value.shadow) shadows.push(value.shadow);
          Object.values(value).forEach(collect);
        }
        collect(tree);
        return shadows;
      };
      const before = covered(expected), after = covered(current);
      expect(before).toHaveLength(2);
      expect(after).toHaveLength(2);
      expect(before[0].id).toBe(before[1].id);
      expect(after[1].id).not.toBe(before[1].id);
      before[1].id = after[1].id;
    }
    expect(current, name).toEqual(expected);
    if (!options.readOnly) expect(text, name).not.toBe(initial);
    const ids = new Set<string>();
    const visit = (block: any) => {
      expect(typeof block.id === 'string' && !!block.id && !ids.has(block.id), name + ' ' + block.type).toBe(true);
      ids.add(block.id);
      for (const slot of [...Object.values(block.inputs ?? {}), block.next] as any[]) {
        if (slot?.block) visit(slot.block);
        if (slot?.shadow) visit(slot.shadow);
      }
    };
    saved.blocks.blocks.forEach(visit);
    const code = await win.evaluate(() => {
      const realm = (document.querySelector('iframe[data-blockly-generator-runtime]') as HTMLIFrameElement).contentWindow as any;
      return realm.Arduino.workspaceToCode((window as any).blocklyWorkspace) as string;
    });
    await writeFile(info.outputPath(name + '.ino'), code);
    await writeFile(info.outputPath(name + '.abi'), text);
    steps.push({ name, blocks: ids.size, abi: sha256(text), code: sha256(code) });
    await writeFile(info.outputPath('steps.json'), JSON.stringify(steps, null, 2));
    return code;
  };
  return { check, snapshot, disk };
}
