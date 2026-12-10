import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, getMainWindow, launchAilyElectron, openBlocklyProject, readAilyHostOperation, test } from '../fixtures/electron-app';

const SOURCE = process.env['AILY_E2E_PROJECT'];
const AGENT_ROOT = process.env['AILY_E2E_AGENT_ROOT'];
const hash = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

for (const minimap of [true, false]) {
  test(`AI ABS publication refreshes the minimap and code preview (minimap=${minimap})`, async ({}, testInfo) => {
    test.skip(!SOURCE || !AGENT_ROOT, 'Set AILY_E2E_PROJECT to an installed Blockly project and AILY_E2E_AGENT_ROOT to the built Agent source workspace.');
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aily-ai-minimap-')));
    const project = path.join(root, 'project');
    await cp(SOURCE!, project, { recursive: true, filter: source => ![
      '.git', '.aily', '.temp', '.build', '.log', '.workspace-history',
      'project-open.lock', 'project.abs', 'project.abs.map.json',
    ].includes(path.basename(source)) });
    const launched = await launchAilyElectron({ config: { blockly: { minimap } } });
    const win = await getMainWindow(launched.app);
    await win.addLocatorHandler(win.locator('app-login .login-close'), close => close.click());
    const errors: string[] = [];
    win.on('console', message => {
      if (/Minimap .*failed|Code generation error|Trying to end a gesture recursively/.test(message.text())) {
        errors.push(message.text()); console.log('[minimap-regression]', message.text());
      }
    });
    try {
      await openBlocklyProject(win, project);
      await expect(win.locator('iframe[data-runtime-ready="true"]')).toHaveCount(1, { timeout: 60_000 });
      await expect.poll(() => win.evaluate(project => {
        const realm = (document.querySelector('iframe[data-blockly-generator-runtime]') as HTMLIFrameElement).contentWindow as any;
        return realm.projectService.getBlocklyProjectLoadStatus(project).ready;
      }, project), {timeout: 60_000}).toBe(true);
      const operation = (name: string, params: Record<string, unknown>) =>
        readAilyHostOperation(launched.app, name, project, params, 45_000);

      const saved = await win.evaluate(async project => {
        const B = (window as any).Blockly, ws = (window as any).blocklyWorkspace;
        // Reuse installed libraries but start with only the board's entry roots.
        const state = B.serialization.workspaces.save(ws);
        state.blocks.blocks = state.blocks.blocks.filter(block => ['arduino_global', 'arduino_setup', 'arduino_loop'].includes(block.type))
          .map(({ inputs, next, ...root }) => root);
        delete state.variables;
        B.serialization.workspaces.load(state, ws);
        const setup = ws.getBlocksByType('arduino_setup', false)[0];
        if (!setup) throw new Error('Fixture requires an Arduino setup root.');
        const delay = ws.newBlock('time_delay', 'minimap-delay'); delay.initSvg(); delay.render();
        const number = ws.newBlock('math_number', 'minimap-number'); number.initSvg(); number.setFieldValue(1101, 'NUM'); number.render();
        delay.getInput('DELAY_TIME').connection.connect(number.outputConnection);
        let connection = setup.inputList.find(input => input.connection)?.connection;
        while (connection?.targetBlock()) connection = connection.targetBlock().nextConnection;
        if (!connection) throw new Error('Fixture setup has no free statement connection.');
        connection.connect(delay.previousConnection);
        await B.renderManagement.finishQueuedRenders();
        await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 50)));
        const realm = (document.querySelector('iframe[data-blockly-generator-runtime]') as HTMLIFrameElement).contentWindow as any;
        return realm.projectService.save(project, 30_000);
      }, project);
      expect(saved.success, JSON.stringify(saved)).toBe(true);

      const snapshot = () => win.evaluate(() => {
        const B = (window as any).Blockly, main = (window as any).blocklyWorkspace;
        const mini = document.querySelector('.blockly-minimap') as HTMLElement;
        // The minimap projects the native SVG and never creates another model.
        // Selecting/editing a block changes SVG stacking order. Compare all
        // rendered text values independently of that order, plus native IDs
        // and transforms, so focus changes don't imply stale content.
        const text = svg => Array.from(svg.querySelectorAll('text')).map((element: Element) => element.textContent).sort();
        const blocks = ws => ws.getAllBlocks(false).map(block => ({ id: block.id, type: block.type,
          text: text(block.getSvgRoot()), transform: block.getSvgRoot().getAttribute('transform') }));
        const mainBlocks = blocks(main);
        const projection = mini?.dataset['minimapReady'] === 'true' ? mainBlocks.map(block => {
          const root = Array.from(mini.querySelectorAll('[data-minimap-source]')).find(element =>
            element.getAttribute('data-minimap-source') === main.getBlockById(block.id).getRootBlock().getSvgRoot().id);
          const copies = root ? [root, ...root.querySelectorAll('[data-id]')].filter(element => element.tagName.toLowerCase() === 'g') : [];
          const copy = copies.find(element => element.getAttribute('data-id') === block.id);
          return { ...block, text: copy ? text(copy) : null, transform: copy?.getAttribute('transform') ?? null };
        }) : null;
        return { main: mainBlocks, mini: projection, duplicateModel: B.common.getAllWorkspaces().some(ws => ws.getInjectionDiv?.()?.closest('.blockly-minimap')), eventsEnabled: B.Events.isEnabled(),
          mainNumber: main.getBlockById('minimap-number')?.getFieldValue('NUM') };
      });
      if (minimap) {
        const overview = win.locator('.blockly-minimap');
        await expect(overview).toBeVisible();
        await expect(win.locator('.blockly-minimap > svg')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect.poll(async () => { const state = await snapshot(); return state.mini; }).toEqual((await snapshot()).main);
        const viewport = () => win.evaluate(() => {
          const ws = (window as any).blocklyWorkspace; return { x: ws.scrollX, y: ws.scrollY };
        });
        const box = await overview.boundingBox();
        if (!box) throw new Error('Minimap is not rendered.');
        const initialView = await viewport();
        await overview.click({ position: { x: box.width / 2, y: box.height / 2 } });
        await expect.poll(viewport).not.toEqual(initialView);
        const clickedView = await viewport();
        await overview.press('ArrowDown');
        await expect.poll(viewport).not.toEqual(clickedView);
        const keyboardView = await viewport();
        await win.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await win.mouse.down();
        await win.mouse.move(box.x + box.width / 2, box.y + box.height * 0.65, { steps: 5 });
        await win.mouse.up();
        await expect.poll(viewport).not.toEqual(keyboardView);
      } else {
        expect((await snapshot()).mini).toBeNull();
      }
      for (const [previous, next, addRoot] of [[1101, 2202, true], [2202, 4404, false]] as const) {
        const exported = await operation('abs_recovery', { version: 2, requestId: randomUUID(), action: 'candidate_capture' });
        const capture = { ...exported['capture'], sourceEncoding: exported['historySourceEncoding'] };
        const source: string = capture.abs;
        const stateMarker = source.indexOf('\n# @project-state:');
        const programEnd = stateMarker < 0 ? source.length : stateMarker;
        const program = source.slice(0, programEnd);
        const start = program.indexOf(String(previous));
        expect(start).toBeGreaterThan(-1);
        const edits: Array<{ start: number; end: number; text: string }> = [
          { start, end: start + String(previous).length, text: String(next) },
        ];
        if (addRoot) edits.push({ start: programEnd, end: programEnd, text: '\ntime_delay(math_number(3303))\n' });
        else {
          const extra = /time_delay\(\s*math_number\((?:NUM=)?3303\)\s*\)/.exec(program);
          expect(extra, program).not.toBeNull();
          edits.push({ start: extra!.index, end: extra!.index + extra![0].length, text: '' });
        }
        edits.sort((a, b) => a.start - b.start);
        let candidate = source;
        for (const edit of [...edits].reverse()) candidate = candidate.slice(0, edit.start) + edit.text + candidate.slice(edit.end);
        const prepared = spawnSync(process.execPath, [path.resolve(__dirname, '../fixtures/prepare-working-candidate.mjs'), AGENT_ROOT!, project], {
          encoding: 'utf8', input: JSON.stringify({ capture, source: candidate, edits }), timeout: 20_000,
        });
        if (prepared.error) throw prepared.error;
        expect(prepared.status, prepared.stderr).toBe(0);
        const workingCandidate = JSON.parse(prepared.stdout);
        const requestId = randomUUID();
        const validated = await operation('abs_validate', { version: 2, requestId, abs: candidate, workingCandidate,
          candidate: { hash: hash(candidate), bytes: Buffer.byteLength(candidate) } });
        expect(validated['receipt'].workingCandidate).toEqual(workingCandidate);
        const applied = await operation('abs_apply', { version: 2, requestId, abs: candidate,
          workingCandidate, validation: validated['receipt'], chunk: true });
        expect(applied['publication'].status).toBe('COMMITTED');
        expect(applied['receipt'].workingCandidate).toEqual(workingCandidate);

        // Open an editor immediately after AI completion, while its minimap
        // refresh may still be pending; the refresh must not steal input focus.
        await win.evaluate(() => {
          const ws = (window as any).blocklyWorkspace;
          ws.centerOnBlock('minimap-number');
          ws.getBlockById('minimap-number').getField('NUM').getClickTarget_().setAttribute('data-minimap-probe', 'number');
        });
        await win.locator('.blocklyBlockCanvas [data-minimap-probe="number"]').click();
        const input = win.locator('.blocklyHtmlInput');
        await expect(input).toBeFocused();
        await win.waitForTimeout(900);
        await expect(input).toBeFocused();
        await input.press('Enter');
        const current = await snapshot();
        expect(current.mainNumber).toBe(next);
        expect(current.eventsEnabled).toBe(true);
        expect(current.duplicateModel).toBe(false);
        if (minimap) {
          await expect(async () => { const state = await snapshot();
            expect(state.mini).toEqual(state.main); }).toPass({timeout: 15_000});
          const visibleNumber = await win.evaluate(next => {
            return document.querySelector('.blockly-minimap')?.textContent;
          }, next);
          expect(visibleNumber).toContain(String(next));
        } else expect(current.mini).toBeNull();
        // Publication waits while the native editor owns focus, then resumes
        // with the latest AI result through the existing coalesced IPC update.
        await expect.poll(async () => JSON.stringify(await win.evaluate(() =>
          (window as any).electronAPI.codeViewer.getState()))).toContain(`delay(${next})`);
        const saved = await readFile(path.join(project, 'project.abi'), 'utf8');
        expect(saved).toContain(String(next));
        const savedProgram = (await readFile(path.join(project, 'project.abs'), 'utf8')).split('\n# @project-state:')[0];
        expect(savedProgram).toContain(String(next));
        expect(savedProgram.includes('3303')).toBe(addRoot);
      }
      expect(errors).toEqual([]);
      await win.screenshot({ path: testInfo.outputPath(`ai-minimap-${minimap ? 'enabled' : 'disabled'}.png`) });
      await testInfo.attach('minimap-evidence', { contentType: 'application/json', body: JSON.stringify(await snapshot(), null, 2) });
    } catch (error) {
      console.log('[minimap-state]', await win.evaluate(() => ({ focus: document.activeElement?.outerHTML.slice(0, 240),
        workspaces: (window as any).Blockly?.common.getAllWorkspaces().map(ws => ({id: ws.id, blocks: ws.getAllBlocks(false).length,
          div: ws.getInjectionDiv?.()?.outerHTML.slice(0, 240)})) })).catch(() => null));
      await win.screenshot({ path: testInfo.outputPath('failure.png') }).catch(() => {});
      throw error;
    } finally {
      await launched.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
}
