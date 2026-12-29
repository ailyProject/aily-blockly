import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ElectronApplication, Page, TestInfo } from '@playwright/test';
import { expect, readAilyHostOperation } from './electron-app';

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

export function editCheckpoints(win: Page, info: TestInfo, project: string, automatic: boolean, prefix = '') {
  const steps: object[] = [];
  let lastSaved: string | undefined;
  const generate = async (name: string) => {
    // The isolated builder publishes editor previews. The project-root .ino
    // can belong to an earlier build, so compare against the live publisher.
    const code = await win.evaluate(async () => {
      const w = window as any;
      const editor = w.ng.getComponent(document.querySelector('blockly-main')).blocklyService;
      let result: string | undefined;
      const ready = await editor.runWithBackgroundProjectCode((prepared, current) => {
        current();
        result = prepared.code;
      }, () => false, true, 'build');
      if (!ready || typeof result !== 'string') throw Error('No fresh project generation');
      return result;
    });
    expect(code, name).toMatch(/void\s+setup\s*\(/);
    expect(code, name).toMatch(/void\s+loop\s*\(/);
    expect(code, name).not.toMatch(/\[object Object\]|\b(?:undefined|NaN)\b/);
    return code;
  };
  const verifyGeneration = async (name: string) => {
    const code = await generate(name);
    await expect.poll(() => win.evaluate(() => (window as any).ng
      .getComponent(document.querySelector('blockly-main')).blocklyService.getGeneratedCode()), { message: name + ' preview' }).toBe(code);
    return code;
  };
  const disk = () => readFile(path.join(project, 'project.abi'), 'utf8');
  const snapshot = () => win.evaluate(async () => {
    const w = window as any;
    await w.Blockly.renderManagement.finishQueuedRenders();
    return JSON.parse(JSON.stringify(w.Blockly.serialization.workspaces.save(w.blocklyWorkspace)));
  });
  const check = async (name: string, options: { readOnly?: boolean; recovery?: boolean } = {}) => {
    name = prefix + name;
    console.log('Checking', name);
    // Blockly dispatches grouped deletes after rendering. Let variable cleanup
    // run before recording what the native save must preserve.
    await win.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)))));
    // The generator registers declaration models, including new names after
    // paste. Complete this product step before freezing the expected tree.
    const draft = prefix && !automatic ? await generate(name) : undefined;
    const expected = await snapshot();
    const initial = lastSaved ?? await disk();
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
      if (!result.success || result.partial || !result.generatedCodePublished) {
        await writeFile(info.outputPath(name + '-failure.json'), JSON.stringify({ result, expected }, null, 2));
        console.error('Save failed', name, JSON.stringify(result).slice(0, 1200));
      }
      expect(result, name).toMatchObject({ success: true, partial: false, generatedCodePublished: true });
      expect(result.evidence.binding.abiHash).toBe('sha256:' + sha256(await disk()));
    }
    await expect(title).toHaveAttribute('data-unsaved', 'false');
    const text = await disk(), doc = JSON.parse(text);
    const live = await win.evaluate(() => (window as any).ng.getComponent(document.querySelector('blockly-main'))
      .blocklyService.getProjectDocument());
    const content = ({ activePageId, openedPageIds, sharedModel, pages }) => ({
      activePageId, openedPageIds, sharedModel, pages: pages.map(({ id, title, content }) => ({ id, title, content })),
    });
    expect(content(doc), name + ' pages').toEqual(content(live));
    const page = doc.pages.find(page => page.id === doc.activePageId);
    const current = await snapshot();
    expect(page, name).toBeDefined();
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
    doc.sharedModel.procedureBlocks.forEach(visit);
    for (const part of doc.pages) part.content.blocks.blocks.forEach(visit);
    const code = await verifyGeneration(name);
    if (draft !== undefined) expect(code, name + ' pre-save code').toBe(draft);
    expect(await snapshot(), name + ' generation changed workspace').toEqual(current);
    expect(await disk(), name + ' generation changed disk').toBe(text);
    lastSaved = text;
    await writeFile(info.outputPath(name + '.ino'), code);
    await writeFile(info.outputPath(name + '.abi'), text);
    steps.push({ name, mode: automatic && !options.readOnly ? 'auto' : 'manual', pages: doc.pages.length, blocks: ids.size, abi: sha256(text), code: sha256(code) });
    await writeFile(info.outputPath(prefix + 'steps.json'), JSON.stringify(steps, null, 2));
    return code;
  };
  return { check, snapshot, disk };
}

export async function observeEditor(win: Page, app: ElectronApplication, project: string, errors: string[]) {
  win.on('pageerror', e => errors.push(e.message));
  // A board can request login twice during a reload. Close each prompt once,
  // without waiting for a disappearing button to become stationary.
  const dismissLogin = () => {
    const closed = new WeakSet<HTMLButtonElement>();
    const dismiss = () => document.querySelectorAll<HTMLButtonElement>('app-login .login-close').forEach(button => {
      if (!closed.has(button)) { closed.add(button); button.click(); }
    });
    new MutationObserver(dismiss).observe(document, { childList: true, subtree: true });
    dismiss();
  };
  await win.addInitScript(dismissLogin);
  await win.evaluate(dismissLogin);
  win.on('console', message => {
    if (/Code generation error:|code generation failed:|Failed to write to system clipboard/i.test(message.text())) errors.push(message.text());
  });
  const ready = async () => {
    await win.locator('app-blockly-editor').waitFor();
    await expect.poll(async () => (await readAilyHostOperation(app, 'project_load_status', project))['ready']).toBe(true);
    await expect(win.locator('.blockly-spin')).toHaveCount(0);
  };
  return ready;
}
