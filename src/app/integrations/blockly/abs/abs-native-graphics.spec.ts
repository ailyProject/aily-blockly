import * as Blockly from 'blockly';
import { evaluateNativeCandidate } from '../../../editors/blockly-editor/services/blockly-native-candidate';
import type { NativeCandidateRequest } from '../../../editors/blockly-editor/services/blockly-native-candidate-protocol';
import { supportsNativeCoreWorkspace } from '../../../editors/blockly-editor/services/blockly-native-core-workspace';

describe('isolated native graphical candidate', () => {
  const source = `
    Blockly.Blocks.graphical_owner = { init() {
      if (!(this instanceof Blockly.BlockSvg) || !this.workspace.rendered ||
        !this.workspace.getParentSvg().isConnected || this.workspace.getParentSvg().getBoundingClientRect().width < 100) {
        throw Error('not a real, measurable graphical workspace');
      }
      this.appendDummyInput().appendField(new Blockly.FieldDropdown([['off', 'OFF'], ['on', 'ON']]), 'MODE');
      this.getField('MODE').setValidator(mode => {
        if (this.getInput('VALUE')) this.removeInput('VALUE');
        if (mode === 'ON') {
          const connection = this.appendValueInput('VALUE').setCheck('Number').connection;
          const child = this.workspace.newBlock('math_number');
          child.setFieldValue(8, 'NUM'); child.setShadow(true);
          child.initSvg(); child.render();
          if (!child.getSvgRoot().isConnected || !child.getSvgRoot().querySelector('path').getAttribute('d')) throw Error('missing native graphics');
          connection.connect(child.outputConnection);
        }
        return mode;
      });
    } };
    Arduino.forBlock.graphical_owner = block => {
      Arduino.addSetup('graphical', 'consume(' + (Arduino.valueToCode(block, 'VALUE', 0) || '0') + ');'); return '';
    };
    Arduino.forBlock.math_number = block => [String(block.getFieldValue('NUM')), 0];
  `;
  const request = (abs = 'graphical_owner(ON, math_number(32))'): NativeCandidateRequest => ({
    steps: [{ kind: 'context', mode: 'arduino' }, { kind: 'script', label: 'unknown-graphical-library', source }],
    abs: '# ABS Schema: 2\n' + abs, blocks: [],
  });
  const run = (value: NativeCandidateRequest) => evaluateNativeCandidate(value, { assertCurrent() {} });
  afterEach(() => expect(document.querySelectorAll('[data-blockly-native-candidate]').length).toBe(0));

  it('keeps the graphical path for unknown code, fields, extensions and layout operations', async () => {
    const definition: any = { type: 'core_probe', message0: '%1', args0: [{ type: 'field_number', name: 'NUM' }] };
    const candidate: NativeCandidateRequest = { blocks: [], steps: [{ kind: 'context', mode: 'arduino' },
      { kind: 'definitions', definitions: [definition] }], abs: '# ABS Schema: 2\n' + 'core_probe(3)\n'.repeat(1000) };
    expect(await supportsNativeCoreWorkspace(candidate)).toBeTrue();
    definition.extensions = ['custom_onload'];
    expect(await supportsNativeCoreWorkspace(candidate)).toBeFalse();
    delete definition.extensions;
    definition.args0[0].type = 'field_custom';
    expect(await supportsNativeCoreWorkspace(candidate)).toBeFalse();
    definition.args0[0].type = 'field_number';
    const verified: NativeCandidateRequest = { blocks: [], steps: candidate.steps, verify: { contracts: { fields: {} },
      state: { blocks: { blocks: Array.from({ length: 1000 }, (_, i) => ({ type: 'core_probe', id: String(i) })) } } } };
    expect(await supportsNativeCoreWorkspace(verified)).toBeTrue();
    verified.verify!.newRootIds = ['1'];
    expect(await supportsNativeCoreWorkspace(verified)).toBeFalse();
    // A script's label never proves that its init or generation is data-only.
    const original = await run(candidate);
    candidate.steps.push({ kind: 'script', label: '@aily-project/lib-core-math/generator.js', source: `
      if (!Blockly.getMainWorkspace().rendered) throw Error('missing SVG workspace');
    ` });
    expect(await supportsNativeCoreWorkspace(candidate)).toBeFalse();
    const graphical = await run(candidate);
    expect(original.state).toEqual(graphical.state);
    expect(original.binding).toEqual(graphical.binding);
  });

  it('disables native tracking before assembling a chain without walking every completed suffix', async () => {
    const count = 128;
    const result = await run({
      steps: [{ kind: 'script', label: 'chain-tracking-probe', source: `
        const track = Blockly.BlockSvg.prototype.setConnectionTracking;
        const visited = new WeakSet();
        Blockly.BlockSvg.prototype.setConnectionTracking = function(enabled) {
          if (!enabled) {
            if (visited.has(this)) throw Error('recursive tracking repeated on a descendant');
            visited.add(this);
          }
          return track.call(this, enabled);
        };
        Blockly.Blocks.graphical_chain_root = { init() { this.appendStatementInput('DO'); } };
        Blockly.Blocks.graphical_chain_item = { init() {
          this.setPreviousStatement(true); this.setNextStatement(true);
          const init = this.initSvg;
          this.initSvg = function() {
            if (!visited.has(this)) throw Error('missing tracking setup');
            return init.call(this);
          };
        } };
      ` }],
      blocks: [], abs: '# ABS Schema: 2\ngraphical_chain_root()\n' + '    graphical_chain_item()\n'.repeat(count),
    });
    expect(result.binding!.instances.length).toBe(count + 1);
  });

  it('uses real SVG creation/render/connect, preserving the native default shadow under an explicit value', async () => {
    const result = await run(request());
    const root = result.state['blocks'].blocks[0];
    expect(result.state['blocks'].blocks.length).toBe(1);
    expect(root.inputs.VALUE.block.fields.NUM).toBe(32);
    expect(result.binding!.defaults[0].state.shadow!.fields!['NUM']).toBe(8);
    expect(result.binding!.instances.length).toBe(2);
  });

  it('adopts only connected owned defaults and supports removing the dynamic input', async () => {
    const root = (await run(request('graphical_owner(ON)'))).state['blocks'].blocks[0];
    expect(root.inputs.VALUE.shadow.fields.NUM).toBe(8);
    const empty = (await run(request('graphical_owner(OFF)'))).state['blocks'].blocks[0];
    expect(empty.inputs?.VALUE).toBeUndefined();
  });

  it('replays final ABI with protection, coordinates and saved shadow identities', async () => {
    const value = request(); delete value.abs;
    const state = { blocks: { blocks: [{ type: 'graphical_owner', id: 'root', x: 30, y: 60, deletable: false,
      fields: { MODE: 'ON' }, inputs: { VALUE: {
        shadow: { type: 'math_number', id: 'fallback', fields: { NUM: 8 } },
        block: { type: 'math_number', id: 'value', fields: { NUM: 32 } },
      } } }] } };
    value.verify = { state, contracts: { fields: { root: {
      MODE: { type: 'field_dropdown', options: [['off', 'OFF'], ['on', 'ON']] },
    } } } };
    const root = (await run(value)).state['blocks'].blocks[0];
    expect(root).toEqual(jasmine.objectContaining({ id: 'root', x: 30, y: 60, deletable: false }));
    expect(root.inputs.VALUE.shadow.id).toBe('fallback');
    expect(root.inputs.VALUE.block.id).toBe('value');
  });

  it('drains state-neutral frames and cancels frames without browser races', async () => {
    const value = request();
    value.steps.push({ kind: 'script', label: 'frames', source: `
      const init = Blockly.Blocks.graphical_owner.init;
      Blockly.Blocks.graphical_owner.init = function() {
        init.call(this);
        cancelAnimationFrame(requestAnimationFrame(() => { throw Error('cancelled frame'); }));
        requestAnimationFrame(time => { if (!Number.isFinite(time)) throw Error('invalid timestamp'); this.setTooltip('ready'); });
      };
    ` });
    await run(value);
  });

  it('does not auto-bump overlapping scratch roots while preparing native geometry', async () => {
    const value = request('graphical_owner(OFF)\nmath_number(3)');
    value.steps.push({ kind: 'script', label: 'empty-native-socket', source: `
      const init = Blockly.Blocks.graphical_owner.init;
      Blockly.Blocks.graphical_owner.init = function() { init.call(this); this.appendValueInput('EMPTY'); };
    ` });
    const roots = (await run(value)).state['blocks'].blocks;
    expect(roots.length).toBe(2);
    expect(roots.map(block => [block.x, block.y])).toEqual([[0, 0], [0, 0]]);
  });

  it('preserves adjacent saved roots when a later render runs after native connection tracking resumes', async () => {
    const editorBump = Blockly.BlockSvg.prototype.bumpNeighbours;
    const state = { blocks: { blocks: [
      { type: 'adjacent_statement', id: 'upper', x: 0, y: 0 },
      { type: 'adjacent_statement', id: 'lower', x: 0, y: 25 },
    ] } };
    const value: NativeCandidateRequest = { blocks: [], steps: [
      { kind: 'context', mode: 'arduino' }, { kind: 'script', label: 'adjacent-roots', source: `
        Blockly.Blocks.adjacent_statement = { init() {
          this.appendDummyInput().appendField('step');
          this.setPreviousStatement(true); this.setNextStatement(true);
          // Deserialization restores connection tracking at t=1. A field or
          // generator can request another genuine render after that point.
          setTimeout(() => { this.queueRender(); }, 2);
        } };
        Arduino.forBlock.adjacent_statement = () => '';
      ` },
    ], verify: { state, contracts: { fields: { upper: {}, lower: {} } } } };
    const result = await run(value);
    expect(result.state['blocks'].blocks.map(block => [block.id, block.x, block.y]))
      .toEqual([['upper', 0, 0], ['lower', 0, 25]]);
    expect(Blockly.BlockSvg.prototype.bumpNeighbours).toBe(editorBump);
  });

  for (const changesCode of [false, true])
  it('separates candidate layout from program semantics, code depends on layout: ' + changesCode, async () => {
    const value = request(); delete value.abs;
    value.steps.push({ kind: 'script', label: 'move-saved-root', source: `
      const init = Blockly.Blocks.graphical_owner.init;
      Blockly.Blocks.graphical_owner.init = function() {
        init.call(this); setTimeout(() => { this.moveBy(40, 0); }, 2);
      };
      Arduino.forBlock.graphical_owner = block => {
        ${changesCode ? "Arduino.addSetup('position', String(block.getRelativeToSurfaceXY().x) + ';');" : ''}
        return '';
      };
    ` });
    value.verify = { state: { blocks: { blocks: [
      { type: 'graphical_owner', id: 'root', x: 30, y: 60, fields: { MODE: 'OFF' } },
    ] } }, contracts: { fields: { root: {
      MODE: { type: 'field_dropdown', options: [['off', 'OFF'], ['on', 'ON']] },
    } } } };
    if (changesCode) await expectAsync(run(value)).toBeRejectedWithError(/changed generated code/);
    else expect((await run(value)).state['blocks'].blocks[0]).toEqual(jasmine.objectContaining({ x: 30, y: 60 }));
  });

  for (const effect of [
    `this.setFieldValue('OFF', 'MODE')`,
    `this.appendValueInput('UNREQUESTED')`,
    `try { fetch('https://example.invalid/'); } catch {}`,
    `try { Promise.resolve().then(() => {}); } catch {}`,
    `const repeat = () => requestAnimationFrame(repeat); repeat()`,
  ]) it('rejects unsafe or semantic frame work: ' + effect, async () => {
    const value = request();
    value.steps.push({ kind: 'script', label: 'unsafe-frame', source: `
      const init = Blockly.Blocks.graphical_owner.init;
      Blockly.Blocks.graphical_owner.init = function() { init.call(this); requestAnimationFrame(() => { ${effect}; }); };
    ` });
    await expectAsync(run(value)).toBeRejected();
    await run(request('graphical_owner(OFF)'));
  });
});
