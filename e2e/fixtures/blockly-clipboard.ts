import os from 'node:os';
import path from 'node:path';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import type { TestInfo } from '@playwright/test';
import { expect, getMainWindow, launchAilyElectron, openBlocklyProject } from './electron-app';
import { editCheckpoints, observeEditor, sha256 } from './blockly-edit-save';
import { createEditProject } from './servo-workspace';

export type Editor = Awaited<ReturnType<typeof openEditProject>>;

export async function openEditProject(info: TestInfo, role: 'source' | 'target' | 'missing', automatic = false) {
  const project = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aily-clipboard-' + role + '-')));
  const board = (role === 'missing' && process.env['AILY_E2E_TRANSFER_BOARD']) || process.env['AILY_E2E_BOARD']!;
  await createEditProject(project, board, role);
  const launch = await launchAilyElectron({
    environment: { AILY_E2E_TOOLCHAIN_SEED: process.env['AILY_E2E_PLATFORM_SEED']!, AILY_E2E_TOOLCHAIN_PROJECT: project },
    config: { selectedLanguage: 'zh_cn', blocklyOnboardingCompleted: true, blockly: { autoSave: automatic, minimap: false } },
  });
  const errors: string[] = [];
  try {
    const win = await getMainWindow(launch.app);
    const ready = await observeEditor(win, launch.app, project, errors);
    const { check, snapshot, disk } = editCheckpoints(win, info, project, automatic, role + '-');
    const connect = async () => {
      await ready();
      // Isolate only text transport. Both renderers invoke the product's
      // clipboard serializer, library resolver, project-data import and paster.
      await win.evaluate(() => {
        const w = window as any;
        w.__ailyClipboard = {
          writeText(value: string) { w.clipboardTestText = value; },
          readText() { return w.clipboardTestText ?? ''; },
        };
      });
    };
    await openBlocklyProject(win, project);
    await connect();
    const baseline = await check('open', { readOnly: true });
    const marker = role === 'source' ? 'delay(137)' : 'delay(263)';
    expect(baseline).toContain(marker);
    const main = JSON.parse(await disk()).activePageId;
    const verify = async (name: string, readOnly = false) => {
      const code = await check(name, { readOnly });
      const saved = JSON.parse(await disk());
      const setup = saved.pages.find(p => p.id === main).content.blocks.blocks.find(b => b.id === 'setup');
      expect(setup.inputs.ARDUINO_SETUP.block.inputs.DELAY_TIME.shadow.fields.NUM, name).toBe(role === 'source' ? 137 : 263);
      if (saved.activePageId === main) expect(code, name).toContain(marker);
      expect(errors, name).toEqual([]);
      return code;
    };
    const reopen = async (name: string) => {
      const before = JSON.parse(await disk());
      await win.reload({ waitUntil: 'domcontentloaded' });
      await connect();
      const code = await verify(name, true);
      const after = JSON.parse(await disk());
      const program = doc => [doc.sharedModel, doc.activePageId, doc.openedPageIds, doc.pages.map(p => [p.id, p.title, p.content])];
      expect(program(after), name).toEqual(program(before));
      return code;
    };
    const action = async (command: string, id?: string) => win.evaluate(async ({ command, id }) => {
      const w = window as any, ws = w.blocklyWorkspace, B = w.Blockly;
      const block = id && ws.getBlockById(id);
      if (id && !block) throw Error('Missing selected block ' + id);
      if (block) {
        const selected = B.common.getSelected();
        selected?.dragSelection?.clear();
        selected?.clearAll_?.();
        B.common.setSelected(block);
      }
      if (command.startsWith('multiselect')) {
        const shortcut = B.ShortcutRegistry.registry.getRegistry()[command];
        if (!shortcut.preconditionFn(ws)) throw Error('Unavailable ' + command);
        await shortcut.callback(ws, new KeyboardEvent('keydown'));
      } else {
        const item = B.ContextMenuRegistry.registry.getItem(command);
        const scope = { workspace: ws, block: block || ws.getTopBlocks(true)[0] };
        if (item.preconditionFn(scope) !== 'enabled') throw Error('Unavailable ' + command);
        await item.callback(scope);
      }
      await B.renderManagement.finishQueuedRenders();
    }, { command, id });
    const copy = async (name: string, id?: string, command = 'multiselectCopy') => {
      const cut = command === 'multiselectCut';
      const before = await snapshot();
      await win.evaluate(() => { (window as any).clipboardTestText = ''; });
      await action(command, id);
      await expect.poll(() => win.evaluate(() => !!(window as any).clipboardTestText)).toBe(true);
      const text: string = await win.evaluate(() => (window as any).clipboardTestText);
      const data = JSON.parse(text);
      expect(data.format).toBe('aily-blockly-clipboard');
      expect(data.blocks.length).toBeGreaterThan(0);
      if (id) expect(data.blocks.map(item => JSON.parse(item).blockState.id)).toEqual([id]);
      if (!cut) expect(await snapshot()).toEqual(before);
      await writeFile(info.outputPath(role + '-' + name + '.clipboard.json'), text);
      await verify(name, !cut);
      return text;
    };
    const roots = () => win.evaluate(() => (window as any).blocklyWorkspace.getTopBlocks(false)
      .map(b => ({ id: b.id as string, type: b.type as string })) as { id: string; type: string }[]);
    const paste = async (name: string, text: string, command = 'multiselectPaste') => {
      const before = await roots();
      await win.evaluate(text => { (window as any).clipboardTestText = text; }, text);
      await action(command);
      const added = (await roots()).filter(b => !before.some(old => old.id === b.id));
      const payload = JSON.parse(text);
      const children = new Set(payload.connections.map(pair => pair[1]));
      const types = payload.blocks.filter((_, i) => !children.has(i)).map(item => JSON.parse(item).blockState.type);
      expect(added.map(b => b.type).sort(), name).toEqual(types.sort());
      await verify(name);
      // Compare the complete connection tree including covered shadows. Variable
      // IDs and declaration names may be remapped by the destination project.
      const pasted = await win.evaluate(ids => {
        const w = window as any;
        return ids.map(id => w.Blockly.serialization.blocks.save(w.blocklyWorkspace.getBlockById(id), { addNextBlocks: true }));
      }, added.map(b => b.id));
      const incoming = payload.blocks.map(item => JSON.parse(item).blockState);
      for (const [parent, child] of payload.connections) incoming[parent].next = { block: incoming[child] };
      const topology = (block: any): any => {
        const slot = (value: any) => ({ block: topology(value?.block), shadow: topology(value?.shadow) });
        return block && { type: block.type, collapsed: !!block.collapsed,
          inputs: Object.fromEntries(Object.entries(block.inputs ?? {}).map(([key, value]) => [key, slot(value)])),
          next: slot(block.next) };
      };
      const structures = blocks => blocks.map(topology).sort((a, b) => a.type.localeCompare(b.type));
      expect(structures(pasted), name + ' pasted inputs').toEqual(structures(incoming.filter((_, i) => !children.has(i))));
      return added;
    };
    const close = async () => {
      try {
        await win.screenshot({ path: info.outputPath(role + '.png') }).catch(() => {});
        await writeFile(info.outputPath(role + '-evidence.json'), JSON.stringify({ project, board, errors,
          abi: sha256(await disk()), renderer: win.url(), clipboard: 'isolated-text' }, null, 2));
      } finally { await launch.close(); }
    };
    return { project, main, win, roots, action, copy, paste, verify, reopen, disk, snapshot, close };
  } catch (error) { await launch.close(); throw error; }
}

export async function changePage(editor: Editor, name: string, method: 'createPage' | 'switchPage' | 'openPage' | 'closePage' | 'renamePage',
  id: string, title?: string) {
  const active = await editor.win.evaluate(async ({ method, id, title }) => {
    const svc = (window as any).ng.getComponent(document.querySelector('blockly-main')).blocklyService;
    const ws = svc.workspace, oldPage = svc.getActivePageId();
    // A page activation dispatches FinishedLoading after the host debounce.
    // Function and variable libraries reconcile their symbols in that event.
    let done: () => void;
    const loaded = new Promise<void>(resolve => { done = resolve; });
    const listener = event => { if (event.type === (window as any).Blockly.Events.FINISHED_LOADING) done(); };
    ws.addChangeListener(listener);
    let timer: ReturnType<typeof setTimeout>;
    try {
      svc[method](id, title);
      if (oldPage !== svc.getActivePageId()) await Promise.race([loaded, new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(Error('Page did not finish loading')), 10000);
      })]);
    } finally {
      clearTimeout(timer!);
      ws.removeChangeListener(listener);
    }
    return svc.getActivePageId() as string;
  }, { method, id, title });
  await editor.verify(name);
  return active;
}

export async function removeRoots(editor: Editor, name: string, ids: string[]) {
  await editor.win.evaluate(ids => {
    const w = window as any, ws = w.blocklyWorkspace, B = w.Blockly;
    B.Events.setGroup(true);
    try { for (const id of ids) ws.getBlockById(id).dispose(false); }
    finally { B.Events.setGroup(false); }
  }, ids);
  await editor.verify(name);
}
