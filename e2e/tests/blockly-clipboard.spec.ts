import { writeFile } from 'node:fs/promises';
import { test, expect } from '../fixtures/electron-app';
import { changePage, openEditProject, removeRoots } from '../fixtures/blockly-clipboard';

test.skip(!process.env['AILY_E2E_PLATFORM_SEED'] || !process.env['AILY_E2E_BOARD'], 'Requires a platform seed and board template.');

test('clipboard toolbox matrix', async ({}, info) => {
  const singles = process.env['AILY_E2E_CLIPBOARD_SINGLE'] === '1';
  test.setTimeout(singles ? 5_400_000 : 900_000);
  const a = await openEditProject(info, 'source');
  try {
    const b = await openEditProject(info, 'target');
    try {
      const first = await changePage(a, 'create-source', 'createPage', '样本');
      const second = await changePage(a, 'create-destination', 'createPage', '粘贴');
      await changePage(b, 'create-target', 'createPage', '接收');
      const categories = await a.win.evaluate(async () => {
        const w = window as any, ws = w.blocklyWorkspace, toolbox = ws.getToolbox();
        const groups: { name: string; templates: any[] }[] = [];
        const known = new Set<string>();
        for (const category of toolbox.getToolboxItems()) {
          if (!category.getContents?.()?.length) continue;
          toolbox.setSelectedItem(category);
          await w.Blockly.renderManagement.finishQueuedRenders();
          const templates: any[] = [];
          for (const block of ws.getFlyout().getWorkspace().getTopBlocks(true)) {
            if (known.has(block.type)) continue;
            known.add(block.type);
            templates.push(w.Blockly.serialization.blocks.save(block, { saveIds: false }));
          }
          if (templates.length) groups.push({ name: category.getName(), templates });
        }
        toolbox.clearSelection();
        return groups.sort((a, b) => a.templates.length - b.templates.length);
      });
      expect(categories.length).toBeGreaterThan(0);
      await writeFile(info.outputPath('toolbox.json'), JSON.stringify(categories, null, 2));
      const coverage: object[] = [];
      const batches = singles ? categories.flatMap(group => group.templates.map(template =>
        ({ name: group.name, templates: [template] }))) : categories;
      for (const [index, category] of batches.entries()) {
        const tag = 'group-' + index + '-';
        console.log('Category', category.name, category.templates.length);
        if (index === 0) await changePage(a, tag + 'switch', 'switchPage', first);
        const originals = await a.win.evaluate(templates => {
          const w = window as any, ws = w.blocklyWorkspace;
          return templates.map((state, i) => {
            const block = w.Blockly.serialization.blocks.append({ ...state, x: 25 + i % 4 * 380, y: 25 + Math.floor(i / 4) * 210 }, ws, { recordUndo: true });
            return { id: block.id as string, type: block.type as string, movable: block.isMovable(), deletable: block.isDeletable() };
          });
        }, category.templates);
        await a.verify(tag + 'add');
        await a.action('workspaceSelectAll');
        await a.verify(tag + 'select', true);
        for (const enabled of [false, true]) {
          await a.action('blockDisable');
          await a.verify(tag + (enabled ? 'enable' : 'disable'));
          expect(await a.win.evaluate(() => (window as any).blocklyWorkspace.getTopBlocks(false)
            .map(block => block.isEnabled()))).toEqual(originals.map(() => enabled));
        }
        const text = await a.copy(tag + 'copy');
        const expected = originals.filter(item => item.movable && item.deletable).map(item => item.type).sort();
        expect(JSON.parse(text).blocks.map(item => JSON.parse(item).blockState.type).sort()).toEqual(expected);
        const same = await a.paste(tag + 'same-page', text);
        await removeRoots(a, tag + 'remove-same', same.map(b => b.id));
        await changePage(a, tag + 'switch-other', 'switchPage', second);
        const other = await a.paste(tag + 'cross-page', text, 'blockPasteFromStorage');
        const source = await a.disk();
        const target = await b.paste(tag + 'cross-project', text);
        expect(await a.disk()).toBe(source);
        await removeRoots(b, tag + 'clear-target', target.map(b => b.id));
        await removeRoots(a, tag + 'clear-other', other.map(b => b.id));
        await changePage(a, tag + 'return', 'switchPage', first);
        await removeRoots(a, tag + 'clear', originals.map(b => b.id));
        coverage.push({ name: category.name, copied: expected, protected: originals.filter(item => !item.movable || !item.deletable) });
        await writeFile(info.outputPath('coverage.json'), JSON.stringify(coverage, null, 2));
      }
      expect(coverage).toHaveLength(batches.length);
      await changePage(a, 'back-to-source', 'switchPage', a.main);
      await changePage(b, 'back-to-target', 'switchPage', b.main);
    } finally { await b.close(); }
  } finally { await a.close(); }
});

const literal = '复制 A&B <测试> 0123';
const sampleStack = {
  type: 'controls_repeat', id: 'sample', fields: { TIMES: 3 },
  inputs: { DO: { block: {
    type: 'servo_write', id: 'write', fields: { PIN: '0' },
    inputs: { ANGLE: { shadow: { type: 'servo_angle', id: 'default', fields: { ANGLE: 75 } },
      block: { type: 'servo_read', id: 'read', fields: { PIN: '0' } } } },
    next: { block: { type: 'serial_println', fields: { SERIAL: 'Serial' },
      inputs: { VAR: { block: { type: 'text', fields: { TEXT: literal } } } } } },
  } } },
};

for (const automatic of [false, true]) test('clipboard workflow ' + (automatic ? 'auto' : 'explicit'), async ({}, info) => {
  const a = await openEditProject(info, 'source', automatic);
  try {
    const b = await openEditProject(info, 'target', automatic);
    try {
      const attach = async (editor: typeof a, id: string) => editor.win.evaluate(id => {
        const ws = (window as any).blocklyWorkspace;
        ws.getBlockById('loop').getInput('ARDUINO_LOOP').connection.connect(ws.getBlockById(id).previousConnection);
      }, id);
      await a.win.evaluate(stack => {
        const w = window as any;
        w.Blockly.serialization.blocks.append({ ...stack, x: 490, y: 130 }, w.blocklyWorkspace, { recordUndo: true });
      }, sampleStack);
      await a.verify('add-stack');
      await attach(a, 'sample');
      const initial = await a.verify('connect-stack');
      expect(initial).toContain(literal);
      expect(initial).toContain('servo_0.write(servo_0.read())');
      await a.action('blockDisable', 'write');
      const disabled = await a.verify('disable-child');
      expect(disabled).not.toContain('servo_0.write(');
      expect(disabled).toContain(literal);
      await a.action('blockDisable', 'write');
      expect(await a.verify('enable-child')).toBe(initial);
      await a.win.evaluate(() => (window as any).blocklyWorkspace.getBlockById('sample').setCommentText('保留注释 0123'));
      await a.verify('comment');
      await a.action('blockCollapseExpand', 'sample');
      await a.verify('collapse');
      await a.action('blockDisable', 'sample');
      expect(await a.verify('disable')).not.toContain(literal);
      const text = await a.copy('copy-disabled', 'sample', 'blockCopyToStorage');
      const [one] = await a.paste('paste-disabled', text);
      const [two] = await a.paste('paste-again', text);
      const inspect = (editor: typeof a, id: string) => editor.win.evaluate(id => {
        const block = (window as any).blocklyWorkspace.getBlockById(id);
        const write = block.getInputTargetBlock('DO');
        return { enabled: block.isEnabled(), collapsed: block.isCollapsed(), comment: block.getCommentText(),
          angle: write.getInput('ANGLE').connection.getShadowState().fields.ANGLE,
          read: write.getInputTargetBlock('ANGLE').type, text: write.getNextBlock().getInputTargetBlock('VAR').getFieldValue('TEXT') };
      }, id);
      const expected = { enabled: false, collapsed: true, comment: '保留注释 0123', angle: 75, read: 'servo_read', text: literal };
      for (const { id } of [one, two]) expect(await inspect(a, id)).toEqual(expected);
      await a.win.evaluate(() => (window as any).blocklyWorkspace.undo(false));
      await a.verify('undo-paste');
      expect(await a.roots()).not.toContainEqual(two);
      await a.win.evaluate(() => (window as any).blocklyWorkspace.undo(true));
      await a.verify('redo-paste');
      expect(await inspect(a, two.id)).toEqual(expected);
      await a.action('blockDuplicate', one.id);
      await a.verify('duplicate');
      const extras = (await a.roots()).filter(b => b.type === 'controls_repeat');
      expect(extras).toHaveLength(3);
      await removeRoots(a, 'clear-copies', extras.map(b => b.id));
      const [incoming] = await b.paste('cross-project', text, 'blockPasteFromStorage');
      await b.reopen('reopen-disabled');
      expect(await inspect(b, incoming.id)).toEqual(expected);
      await b.action('blockCollapseExpand', incoming.id);
      await b.verify('expand');
      await b.action('blockDisable', incoming.id);
      await b.verify('enable');
      await attach(b, incoming.id);
      expect(await b.verify('connect-copy')).toContain(literal);
      await b.win.evaluate(id => {
        const write = (window as any).blocklyWorkspace.getBlockById(id).getInputTargetBlock('DO');
        write.getInputTargetBlock('ANGLE').dispose(false);
      }, incoming.id);
      expect(await b.verify('uncover')).toContain('servo_0.write(75)');
      expect(await inspect(a, 'sample')).toEqual(expected);
      const cut = await b.copy('cut-stack', incoming.id, 'multiselectCut');
      expect((await b.snapshot()).blocks.blocks.find(block => block.id === 'loop').inputs).toBeUndefined();
      const [back] = await a.paste('paste-back', cut);
      expect(back.id).not.toBe('sample');
      await a.action('blockDelete', back.id);
      await a.verify('delete-returned');
      const moved = await a.copy('cut-original', 'sample', 'multiselectCut');
      const [restored] = await a.paste('restore-cut', moved);
      expect(restored.id).toBe('sample');
      expect(await inspect(a, restored.id)).toEqual(expected);
      await a.reopen('reopen-restored');
      await b.reopen('reopen-cut');
    } finally { await b.close(); }
  } finally { await a.close(); }
});

test('clipboard missing dependency cancel and install', async ({}, info) => {
  const a = await openEditProject(info, 'source');
  try {
    await a.win.evaluate(() => {
      const w = window as any;
      w.Blockly.serialization.blocks.append({ type: 'servo_write', id: 'motor', fields: { PIN: '0' },
        inputs: { ANGLE: { shadow: { type: 'servo_angle', fields: { ANGLE: 45 } } } } }, w.blocklyWorkspace);
    });
    await a.verify('add-motor');
    const text = await a.copy('copy-motor', 'motor');
    const original = await a.disk();
    const b = await openEditProject(info, 'missing');
    try {
      const before = await b.snapshot();
      await b.win.evaluate(text => { (window as any).clipboardTestText = text; }, text);
      const dialog = b.win.locator('app-paste-install-dialog');
      const command = (name: string) => dialog.evaluate((el, name) => (window as any).ng.getComponent(el).onButtonClick(name), name);
      await b.action('multiselectPaste');
      await expect(dialog).toContainText('@aily-project/lib-servo');
      await command('cancel');
      await expect(dialog).toHaveCount(0);
      expect(await b.snapshot()).toEqual(before);
      await b.verify('cancel', true);
      await b.action('blockPasteFromStorage');
      await expect(dialog).toContainText('@aily-project/lib-servo');
      await command('install');
      await expect.poll(async () => {
        const error = await dialog.locator('.log-text').allTextContents();
        if (error.length) return error.join(' ');
        return (await b.roots()).some(item => item.type === 'servo_write') ? 'pasted' : 'pending';
      }, { timeout: 90_000 }).toBe('pasted');
      await b.verify('installed');
      const [motor] = (await b.roots()).filter(b => b.type === 'servo_write');
      await b.win.evaluate(id => {
        const ws = (window as any).blocklyWorkspace;
        ws.getBlockById('loop').getInput('ARDUINO_LOOP').connection.connect(ws.getBlockById(id).previousConnection);
      }, motor.id);
      expect(await b.verify('attach')).toContain('servo_0.write(45)');
      expect(await b.reopen('installed-reopen')).toContain('servo_0.write(45)');
      expect(await a.disk()).toBe(original);
    } finally { await b.close(); }
  } finally { await a.close(); }
});

test('clipboard page lifecycle and connected multi-selection', async ({}, info) => {
  const a = await openEditProject(info, 'source');
  try {
    const first = await changePage(a, 'page-add', 'createPage', '编辑');
    await changePage(a, 'page-rename', 'renamePage', first, '剪贴板 🧩');
    const delay = (NUM: number) => ({ type: 'time_delay', inputs: { DELAY_TIME: { shadow: { type: 'math_number', fields: { NUM } } } } });
    await a.win.evaluate(stack => {
      const w = window as any;
      w.Blockly.serialization.blocks.append(stack, w.blocklyWorkspace, { recordUndo: true });
    }, { ...delay(921), id: 'start', next: { block: { ...delay(922), id: 'end' } } });
    await a.verify('add-pair');
    await a.action('workspaceSelectAll');
    await a.verify('select-pair', true);
    const text = await a.copy('cut-pair', undefined, 'multiselectCut');
    expect(await a.roots()).toHaveLength(0);
    expect(JSON.parse(text).connections).toHaveLength(1);
    const second = await changePage(a, 'new-destination', 'createPage', '接收');
    const [pair] = await a.paste('move-to-other-page', text);
    expect(pair.id).toBe('start');
    const checkPair = async (id: string) => expect(await a.win.evaluate(id => {
      const root = (window as any).blocklyWorkspace.getBlockById(id);
      return [root, root.getNextBlock()].map(b => Number(b.getInputTargetBlock('DELAY_TIME').getFieldValue('NUM')));
    }, id)).toEqual([921, 922]);
    await checkPair(pair.id);
    await changePage(a, 'return-to-source', 'switchPage', first);
    await a.win.evaluate(() => (window as any).blocklyWorkspace.undo(false));
    expect(await a.roots()).toHaveLength(0);
    await a.verify('undo-after-switch', true);
    await changePage(a, 'close-inactive', 'closePage', second);
    await changePage(a, 'open-again', 'openPage', second);
    await checkPair(pair.id);
    await a.reopen('reload-pair');
    // New renderer has no in-process clipboard. Use the app's localStorage
    // fallback, with no injected clipboard payload after the reload.
    await a.win.bringToFront();
    await a.win.evaluate(() => {
      const w = window as any;
      w.Blockly.getFocusManager().focusNode(w.blocklyWorkspace.getRootFocusableNode());
    });
    await a.win.keyboard.press('ControlOrMeta+v');
    await expect.poll(a.roots).toHaveLength(2);
    await a.verify('keyboard-paste');
    const clone = (await a.roots()).find(b => b.id !== pair.id)!;
    await checkPair(clone.id);
    await a.win.evaluate(id => {
      const w = window as any;
      w.Blockly.common.setSelected(w.blocklyWorkspace.getBlockById(id));
    }, clone.id);
    await a.win.keyboard.press('ControlOrMeta+c');
    await expect.poll(() => a.win.evaluate(() => !!(window as any).clipboardTestText)).toBe(true);
    await a.verify('keyboard-copy', true);
    const copied = await a.win.evaluate(() => (window as any).clipboardTestText as string);
    expect(JSON.parse(copied).blocks.length).toBeGreaterThan(0);
    await changePage(a, 'close-active', 'closePage', second);
    await changePage(a, 'back-to-main', 'switchPage', a.main);
    const [pasted] = await a.paste('paste-into-main', copied);
    await a.win.evaluate(id => {
      const ws = (window as any).blocklyWorkspace;
      ws.getBlockById('loop').getInput('ARDUINO_LOOP').connection.connect(ws.getBlockById(id).previousConnection);
    }, pasted.id);
    expect(await a.verify('attach-pair')).toContain('delay(921)');
    await a.reopen('reload-pages');
  } finally { await a.close(); }
});

test('clipboard dynamic bindings', async ({}, info) => {
  const a = await openEditProject(info, 'source');
  try {
    const number = (NUM: number) => ({ block: { type: 'math_number', fields: { NUM } } });
    const definition = {
      type: 'custom_function_def', id: 'function', x: 480, y: 80,
      fields: { FUNC_NAME: 'readDelay', RETURN_TYPE: 'int' },
      extraState: { paramCount: 0, params: [], returnType: 'int' }, inputs: { RETURN: number(312) },
    };
    await a.win.evaluate(state => {
      const w = window as any;
      w.Blockly.serialization.blocks.append(state, w.blocklyWorkspace, { recordUndo: true });
    }, definition);
    const generated = await a.verify('define');
    expect(generated).toMatch(/int readDelay\(\)[\s\S]*return 312;/);
    const def = await a.copy('copy-definition', 'function');
    const symbol = await a.win.evaluate(() => (window as any).blocklyWorkspace.getBlockById('function').funcVarId_);
    const call = { fields: { FUNC_NAME: { name: 'readDelay', type: 'FUNC', id: symbol } }, extraState: { extraCount: 0, params: [] } };
    const counter = { name: 'stepIndex', type: '', id: 'counter' };
    const stack = { type: 'controls_for', id: 'counter-loop', x: 480, y: 330, fields: { VAR: counter }, inputs: {
      FROM: number(1), TO: number(3), BY: number(1),
      DO: { block: { ...call, type: 'custom_function_call_advance', next: { block: {
        type: 'time_delay', inputs: { DELAY_TIME: { shadow: number(17).block, block: { type: 'variables_get', fields: { VAR: counter } } } },
        next: { block: { type: 'time_delay', inputs: { DELAY_TIME: { block: { ...call, type: 'custom_function_call_return_advance' } } } } },
      } } } },
    } };
    await a.win.evaluate(state => {
      const w = window as any;
      w.Blockly.serialization.blocks.append(state, w.blocklyWorkspace, { recordUndo: true });
    }, stack);
    await a.verify('add-calls');
    const payload = await a.copy('copy-calls', 'counter-loop');
    await a.win.evaluate(() => {
      const ws = (window as any).blocklyWorkspace;
      ws.getBlockById('loop').getInput('ARDUINO_LOOP').connection.connect(ws.getBlockById('counter-loop').previousConnection);
    });
    const reference = await a.verify('connect-source');
    const origin = await a.disk();
    const b = await openEditProject(info, 'target');
    try {
      await b.paste('paste-definition', def);
      const [copy] = await b.paste('paste-calls', payload);
      await b.win.evaluate(id => {
        const ws = (window as any).blocklyWorkspace;
        ws.getBlockById('loop').getInput('ARDUINO_LOOP').connection.connect(ws.getBlockById(id).previousConnection);
      }, copy.id);
      const code = await b.verify('attach-calls');
      expect(code).toMatch(/int readDelay\(\)[\s\S]*return 312;/);
      const loop = (sketch: string) => sketch.slice(sketch.indexOf('void loop('));
      expect(loop(code)).toBe(loop(reference));
      expect(loop(code)).toMatch(/readDelay\(\);[\s\S]*delay\(stepIndex\);[\s\S]*delay\((?:readDelay\(\)|\(readDelay\(\)\))\);/);
      expect(await b.reopen('reopen-calls')).toBe(code);
      expect(await a.disk()).toBe(origin);
    } finally { await b.close(); }
  } finally { await a.close(); }
});
