import os from 'node:os';
import { mkdtemp, realpath, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, getMainWindow, launchAilyElectron, openBlocklyProject, readAilyHostOperation, test } from '../fixtures/electron-app';
import { createServoProject, repeat, voice } from '../fixtures/servo-workspace';
import { compileEditedProject } from '../fixtures/blockly-edit-compile';
import { dragBlock, editCheckpoints, sha256 } from '../fixtures/blockly-edit-save';

for (const mode of ['manual', 'automatic', 'compile']) test('Blockly edit and save - ' + mode, async ({}, info) => {
  const seed = process.env['AILY_E2E_PLATFORM_SEED'], board = process.env['AILY_E2E_BOARD'];
  test.skip(!seed || !board, 'Set AILY_E2E_PLATFORM_SEED and AILY_E2E_BOARD (CI1302 board directory).');
  const automatic = mode === 'automatic';
  const project = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aily-edit-save-')));
  await createServoProject(project, board!);
  const launch = await launchAilyElectron({
    environment: { AILY_E2E_TOOLCHAIN_SEED: seed!, AILY_E2E_TOOLCHAIN_PROJECT: project },
    config: { selectedLanguage: 'zh_cn', blocklyOnboardingCompleted: true, blockly: { autoSave: automatic, minimap: false }, compile: { backend: 'local' } },
  });
  const win = await getMainWindow(launch.app);
  const errors: string[] = [];
  win.on('pageerror', e => errors.push(e.message));
  const { check, snapshot, disk } = editCheckpoints(win, info, project, automatic);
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
    if (message.text().includes('Code generation error:')) errors.push(message.text());
  });
  const ready = async () => {
    await win.locator('app-blockly-editor').waitFor();
    await expect.poll(async () => (await readAilyHostOperation(launch.app, 'project_load_status', project))['ready']).toBe(true);
    await expect(win.locator('.blockly-spin')).toHaveCount(0);
  };
  const reopen = async (label: string) => {
    const before = await snapshot();
    await win.reload({ waitUntil: 'domcontentloaded' });
    await ready();
    expect(await snapshot()).toEqual(before);
    await win.screenshot({ path: info.outputPath(label + '-reopened.png') });
  };
  const menu = (id: string, action: string) => win.evaluate(({ id, action }) => {
    const w = window as any, block = w.blocklyWorkspace.getBlockById(id);
    const item = w.Blockly.ContextMenuRegistry.registry.getItem(action);
    if (item.preconditionFn({block}) !== 'enabled') throw Error('Unavailable ' + action);
    item.callback({block});
    return { enabled: block.isEnabled(), collapsed: block.isCollapsed() };
  }, { id, action });
  const appendRepeat = () => win.evaluate(stack => {
    const w = window as any;
    w.Blockly.serialization.blocks.append(stack, w.blocklyWorkspace);
  }, repeat);
  const removeLoopBody = () => win.evaluate(() => (window as any).blocklyWorkspace.getBlockById('loop').getInputTargetBlock('ARDUINO_LOOP').dispose(false));
  try {
    await openBlocklyProject(win, project);
    await ready();
    await win.bringToFront();
    if (mode !== 'compile') {
      const wake = await dragBlock(win, 'chipintelli_asr_on_wakeup');
      await check('add-wakeup');
      await dragBlock(win, 'chipintelli_asr_on_wakeup', wake);
      await check('move');
      const voiceId = await win.evaluate(({ wake, play }) => {
        const w = window as any, ws = w.blocklyWorkspace;
        const block = w.Blockly.serialization.blocks.append(play, ws);
        ws.getBlockById(wake).getInput('HANDLER').connection.connect(block.previousConnection);
        return block.getInputTargetBlock('VOICE_ID').id;
      }, { wake, play: voice('主人我在') });
      expect(await check('connect')).toContain('主人我在');
      await win.evaluate(id => (window as any).blocklyWorkspace.getBlockById(id).setFieldValue('我在这里', 'TEXT'), voiceId);
      expect(await check('edit')).toContain('我在这里');
      await win.keyboard.press('ControlOrMeta+f');
      const search = win.locator('.workspace-search__input');
      await search.fill('我在这里');
      await search.press('Enter');
      await expect(win.locator('.workspace-search__count')).toHaveText(/^1\/[1-9]\d*$/);
      await search.press('Escape');
      await expect(search).toBeHidden();
      await check('lookup', { readOnly: true });
      expect((await menu(wake, 'blockCollapseExpand')).collapsed).toBe(true);
      await check('collapse');
      expect((await menu(wake, 'blockCollapseExpand')).collapsed).toBe(false);
      await check('expand');
      await removeLoopBody();
      await check('remove-loop-body');
      await appendRepeat();
      await check('add-stack');
      expect((await menu('repeat', 'blockDisable')).enabled).toBe(false);
      const disabled = await check('disable');
      expect(disabled).not.toContain('delay(5000)');
      await reopen('disabled');
      expect((await menu('repeat', 'blockDisable')).enabled).toBe(true);
      await check('enable');
      await win.evaluate(() => {
        const ws = (window as any).blocklyWorkspace;
        ws.getBlockById('loop').getInput('ARDUINO_LOOP').connection.connect(ws.getBlockById('repeat').previousConnection);
      });
      expect(await check('attach')).toContain('delay(5000)');
      await win.evaluate(() => (window as any).blocklyWorkspace.getBlockById('repeat').unplug());
      await check('detach');
      await win.evaluate(() => {
        const w = window as any;
        w.Blockly.Events.setGroup(true);
        try { w.blocklyWorkspace.getBlockById('repeat').dispose(false); }
        finally { w.Blockly.Events.setGroup(false); }
      });
      expect(await check('delete')).toBe(disabled);
      for (const redo of [false, true]) {
        await win.evaluate(redo => (window as any).blocklyWorkspace.undo(redo), redo);
        expect(await win.evaluate(() => !!(window as any).blocklyWorkspace.getBlockById('repeat'))).toBe(!redo);
        await check(redo ? 'redo' : 'undo');
      }
      const first = await dragBlock(win, 'servo_write');
      await check('drag-servo');
      const shadow = await win.evaluate(id => {
        const w = window as any, ws = w.blocklyWorkspace;
        const block = ws.getBlockById(id);
        const angle = block.getInputTargetBlock('ANGLE').id;
        ws.getBlockById('loop').getInput('ARDUINO_LOOP').connection.connect(block.previousConnection);
        return angle;
      }, first);
      await check('attach-servo');
      await win.evaluate(id => {
        const w = window as any, ws = w.blocklyWorkspace, block = ws.getBlockById(id);
        const read = w.Blockly.serialization.blocks.append({ type: 'servo_read', fields: { PIN: block.getFieldValue('PIN') } }, ws);
        block.getInput('ANGLE').connection.connect(read.outputConnection);
      }, first);
      const mixed = await check('cover-default');
      expect(mixed).toMatch(/(servo_\w+)\.write\(\1\.read\(\)\);/);
      await dragBlock(win, 'servo_write');
      await check('repeat-drag');
      await reopen('covered');
      const restored = await win.evaluate(id => {
        const b = (window as any).blocklyWorkspace.getBlockById(id);
        b.getInputTargetBlock('ANGLE').dispose(false);
        const fallback = b.getInputTargetBlock('ANGLE');
        return [fallback.id, fallback.isShadow(), Number(fallback.getFieldValue('ANGLE'))];
      }, first);
      expect(restored).toEqual([shadow, true, 90]);
      await check('restore-default');
      await reopen('final');
    } else {
      await win.evaluate(play => {
        const w = window as any;
        w.Blockly.serialization.blocks.append({ type: 'chipintelli_asr_on_wakeup', id: 'wake', x: 580, y: 50,
          inputs: { HANDLER: { block: play } } }, w.blocklyWorkspace);
      }, voice('主人我在'));
      await check('wake');
      const compile = (name: string) => compileEditedProject(win, info, project, launch.userDataDir, name);
      expect(await compile('wake')).toContain('servo_0.write(i)');
      await removeLoopBody();
      await check('clear');
      await appendRepeat();
      await check('stack');
      await menu('repeat', 'blockDisable');
      // Reproduce a legacy flyout collision in two covered defaults, before any save can repair it.
      await win.evaluate(() => {
        const ws = (window as any).blocklyWorkspace;
        const [first, second] = ws.getBlockById('repeat').getDescendants(false)
          .filter(b => b.type === 'servo_write').map(b => b.getInput('ANGLE').connection);
        second.setShadowState({ ...second.getShadowState(), id: first.getShadowState().id });
        if (first.getShadowState().id !== second.getShadowState().id) throw Error('No duplicate');
      });
      const original = await snapshot(), previous = await disk();
      // Exercise the debounced editor preview while the duplicate is still present.
      const preview = await win.evaluate(async () => {
        const component = (window as any).ng.getComponent(document.querySelector('blockly-main'));
        return new Promise<string>((resolve, reject) => {
          let initial = true;
          const timer = setTimeout(() => { subscription.unsubscribe(); reject(Error('No code preview')); }, 15000);
          const subscription = component.blocklyService.codeSubject.subscribe((code: string) => {
            if (initial) return;
            clearTimeout(timer);
            subscription.unsubscribe();
            resolve(code);
          });
          initial = false;
          component.codeGenerationSubject.next();
        });
      });
      expect(preview).toContain('主人我在');
      expect(preview).not.toContain('delay(5000)');
      await writeFile(info.outputPath('disabled-preview.ino'), preview);
      await win.screenshot({ path: info.outputPath('disabled.png') });
      const disabledCode = await compile('disabled');
      expect(disabledCode).not.toContain('delay(5000)');
      expect(await snapshot()).toEqual(original);
      expect(await disk()).toBe(previous);
      const code = await check('repaired', { recovery: true });
      expect(code).not.toContain('delay(5000)');
      await reopen('repaired');
      await win.evaluate(() => (window as any).blocklyWorkspace.getBlockById('repeat').dispose(false));
      expect(await check('delete')).toBe(code);
      await win.evaluate(() => {
        const ws = (window as any).blocklyWorkspace;
        ws.getBlocksByType('servo_write', false).find(b => b.getFieldValue('PIN') === '1').setFieldValue('4', 'PIN');
      });
      await check('pwm-pins');
      await win.evaluate(() => {
        const w = window as any, ws = w.blocklyWorkspace;
        const block = w.Blockly.serialization.blocks.append({ type: 'servo_write', fields: { PIN: '0' },
          inputs: { ANGLE: { block: { type: 'servo_read', fields: { PIN: '0' } } } } }, ws);
        ws.getBlockById('loop').getInput('ARDUINO_LOOP').connection.connect(block.previousConnection);
      });
      await check('mixed');
      const mixed = await compile('mixed');
      expect(mixed).toContain('servo_0.write(servo_0.read())');
      expect(mixed.match(/\.attach\(0\)/g)).toHaveLength(1);
      expect(mixed).toContain('servo_4.attach(4)');
      expect(mixed).not.toContain('servo_1.attach(1)');
    }
    expect(errors).toEqual([]);
  } finally {
    await win.screenshot({ path: info.outputPath('result.png') }).catch(() => {});
    await writeFile(info.outputPath('evidence.json'), JSON.stringify({ project, errors, renderer: win.url(),
      servo: sha256(await readFile(path.join(project, 'node_modules/@aily-project/lib-servo/generator.js'))) }, null, 2));
    await launch.close();
  }
});
