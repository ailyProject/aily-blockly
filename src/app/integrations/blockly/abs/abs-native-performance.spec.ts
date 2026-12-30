import * as Blockly from 'blockly';
import { captureNativeBlock } from '../../../editors/blockly-editor/services/blockly-native-instance';
import { nativeCandidateBudget, nativeCandidateTimeout, NATIVE_CANDIDATE_PHASES } from '../../../editors/blockly-editor/services/blockly-native-progress';
import { restoreAbsFailure, serializeAbsFailure } from './abs-diagnostics';
import { bindNativeAbs } from '../../../editors/blockly-editor/services/blockly-native-abs-binding';
import { NativeCandidateWorkspace } from '../../../editors/blockly-editor/services/blockly-native-candidate-workspace';
import { createNativeStructureObserver } from '../../../editors/blockly-editor/services/blockly-native-structure';
import { prepareNativeModels } from '../../../editors/blockly-editor/services/blockly-native-model-preparation';
import type { AbsSyntaxNode } from './abs-state';
import { NativeCandidateProgressReporter, NativeCandidateTiming } from '../../../editors/blockly-editor/services/blockly-native-observation';
import { NativeCandidateModels } from '../../../editors/blockly-editor/services/blockly-native-models';
import { readAbsFieldToken } from './abs-field-values';
import { AbsCheckRun } from './abs-check-run';

describe('native candidate performance boundaries', () => {
  it('rechecks every live model after indexing and refreshes references after a declaration', () => {
    const workspace = new Blockly.Workspace();
    try {
      const input = [{ id: 'one', name: 'first' }, { id: 'two', name: 'second' }];
      const models = new NativeCandidateModels(workspace, input);
      models.load();
      const lookup = (name: string) => models.resolve(readAbsFieldToken('$' + name), {
        type: 'field_variable', symbol: { kind: 'variable', storage: 'id' },
      });
      expect(lookup('first')).toBe('one');
      expect(() => lookup('newModel')).toThrow();
      const added = models.declare(4, 'producer', 'newModel', '', 'owned');
      expect(lookup('newModel')).toBe(added.id);
      const map = workspace.getVariableMap(), live = map.getAllVariables();
      const read = spyOn(map, 'getAllVariables').and.returnValue([...live].reverse());
      models.assertCurrent();
      read.and.returnValue([live[0], live[0], live[2]]);
      expect(() => models.assertCurrent()).toThrowError(/variable ownership/);
      read.and.returnValue(live);
      const name = spyOn(live[1], 'getName').and.returnValue('unrequested');
      expect(() => models.assertCurrent()).toThrowError(/variable ownership/);
      name.and.callThrough();
      models.assertCurrent();
      expect(() => models.assertCurrent([...input, { id: added.id, name: added.name, extra: true }])).toThrowError(/variable ownership/);
    } finally { workspace.dispose(); }
  });

  it('reports binding and each host-selected pass once per phase and ignores later cancellation', () => {
    const stages: string[] = [], controller = new AbortController();
    const check = new AbsCheckRun({ checkSignal: controller.signal, onCheckProgress: stage => stages.push(stage) });
    const binding = check.nativeReporter()!, verify = check.nativeReporter()!;
    binding('replay'); binding('binding'); binding('models'); binding('views'); binding('models');
    for (const pass of ['before-ui', 'settled'] as const) {
      verify('replay', pass); verify('load', pass); verify('replay', pass); verify('ui', pass);
    }
    controller.abort();
    verify('generate', 'settled');
    expect(stages).toEqual(['replay', 'binding', 'models', 'views', 'replay', 'load', 'ui', 'replay', 'load', 'ui']);
  });

  it('parses detached declaration syntax once per type and keeps two complete binding readbacks', () => {
    const definition = { type: 'abs_binding_probe', message0: '%1', args0: [{ type: 'field_input', name: 'TEXT', text: '' }], output: null };
    let declarationsRead = 0;
    const declaration = { ...definition };
    Object.defineProperty(declaration, 'args0', { enumerable: true, get() { declarationsRead++; return definition.args0; } });
    const run = (count: number) => {
      // Each production binding runs in a fresh realm/registry. Do not nest
      // observers from earlier runs on this test's shared host registration.
      Blockly.Blocks[definition.type] = { init() { this.jsonInit(definition); } };
      const workspace = new Blockly.Workspace();
      try {
        const execution = new NativeCandidateWorkspace(Blockly, workspace, createNativeStructureObserver(), () => {});
        const readback = spyOn(execution, 'result').and.callThrough();
        declarationsRead = 0;
        const finish = bindNativeAbs('# ABS Schema: 2\n' + Array.from({ length: count }, (_, i) => `abs_binding_probe("value-${i}")`).join('\n'),
          execution, new Map([[definition.type, declaration]]));
        const reads = declarationsRead;
        const result = finish();
        expect(readback).toHaveBeenCalledTimes(2);
        expect(result.binding!.instances.length).toBe(count);
        expect(result.state['blocks'].blocks.map(block => block.fields.TEXT)).toEqual(
          Array.from({ length: count }, (_, i) => `value-${i}`));
        return reads;
      } finally { workspace.dispose(); }
    };
    try {
      const once = run(1);
      expect(once).toBeGreaterThan(0);
      expect(run(20)).toBe(once);
      // Another candidate must read its own declaration, not a process/type cache.
      expect(run(1)).toBe(once);
    } finally { delete Blockly.Blocks[definition.type]; }
  });

  it('rejects contract getters that mutate state between the two binding readbacks', () => {
    Blockly.Blocks['abs_binding_effect'] = { init() {
      this.appendDummyInput().appendField(new Blockly.FieldTextInput('value'), 'TEXT');
    } };
    const workspace = new Blockly.Workspace();
    try {
      const observer = createNativeStructureObserver();
      const execution = new NativeCandidateWorkspace(Blockly, workspace, observer, () => {});
      const finish = bindNativeAbs('# ABS Schema: 2\nabs_binding_effect("value")', execution, new Map());
      const read = observer.readNativeBlockJson;
      spyOn(observer, 'readNativeBlockJson').and.callFake(block => {
        block.setFieldValue('changed', 'TEXT'); return read(block);
      });
      expect(finish).toThrowError(/changed|overwrote/i);
    } finally { workspace.dispose(); delete Blockly.Blocks['abs_binding_effect']; }
  });

  for (const pending of [false, true]) it(`avoids empty dependency scans but preserves live unresolved dependencies (${pending})`, () => {
    Blockly.Blocks['abs_ready_parent'] = { init() { this.appendValueInput('VALUE'); } };
    Blockly.Blocks['abs_ready_child'] = { init() { this.setOutput(true); } };
    Blockly.Blocks['abs_ready_producer'] = { init() {} };
    const workspace = new Blockly.Workspace(), previous = Object.getOwnPropertyDescriptor(window, 'registerVariableToBlockly');
    try {
      window['registerVariableToBlockly'] = () => {};
      const parent = workspace.newBlock('abs_ready_parent'), child = workspace.newBlock('abs_ready_child');
      const producer = workspace.newBlock('abs_ready_producer');
      parent.getInput('VALUE')!.connection!.connect(child.outputConnection!);
      const descendants = spyOn(child, 'getDescendants').and.callThrough();
      const generator = new Blockly.Generator('abs-ready');
      generator.init = () => {};
      let unresolved = pending;
      const visited: string[] = [];
      for (const block of [parent, child, producer]) generator.forBlock[block.type] = () => {
        visited.push(block.type);
        if (block === producer) unresolved = false;
        return '';
      };
      const execution = new NativeCandidateWorkspace(Blockly, workspace, createNativeStructureObserver(), () => {});
      const nodes = new Map([parent, child, producer].map((block, start) => [{ start, fields: {} } as AbsSyntaxNode, block]));
      expect(prepareNativeModels(execution, generator, nodes,
        () => new Set(unresolved ? [child] : []), 'request')).toEqual([]);
      expect(visited).toEqual(pending ? [producer.type, parent.type, child.type] : [parent.type, child.type, producer.type]);
      if (pending) expect(descendants).toHaveBeenCalled();
      else expect(descendants).not.toHaveBeenCalled();
      expect(window['registerVariableToBlockly']).toBeDefined();
    } finally {
      if (previous) Object.defineProperty(window, 'registerVariableToBlockly', previous); else delete window['registerVariableToBlockly'];
      workspace.dispose();
      for (const type of ['abs_ready_parent', 'abs_ready_child', 'abs_ready_producer']) delete Blockly.Blocks[type];
    }
  });
  it('bounds each fresh realm and preserves caller-supplied overall deadlines', () => {
    expect(nativeCandidateBudget(undefined, 1)).toEqual({ perPassMs: 10000, totalMs: 10000 });
    expect(nativeCandidateBudget(undefined, 2)).toEqual({ perPassMs: 10000, totalMs: 20000 });
    expect(nativeCandidateBudget(3000, 2)).toEqual({ perPassMs: 3000, totalMs: 3000 });
    expect(nativeCandidateBudget(60000, 2, 30000)).toEqual({ perPassMs: 30000, totalMs: 60000 });
    expect(nativeCandidateBudget(13000, 2, 30000)).toEqual({ perPassMs: 13000, totalMs: 13000 });
    expect(nativeCandidateBudget(undefined, 2, 45000)).toEqual({ perPassMs: 45000, totalMs: 60000 });
    for (const value of [0, -1, NaN, Infinity, 60001]) expect(() => nativeCandidateBudget(30000, 2, value)).toThrowError(/Invalid/);
    for (const value of [0, -1, NaN, Infinity, 60001]) expect(() => nativeCandidateBudget(value, 2)).toThrowError(/Invalid/);
  });
  it('measures completed realm phases without counting message delivery delay as phase execution', () => {
    let now = 0;
    const replies: Record<string, any>[] = [];
    const reporter = new NativeCandidateProgressReporter(value => replies.push(value), () => now);
    reporter.progress('load'); now = 40; reporter.progress('ui');
    now = 55; reporter.ui({ callbacks: 64, pending: 1, snapshots: 65, callbackMs: 5, snapshotMs: 10 });
    now = 70; reporter.progress('generate'); now = 85; reporter.progress('ui'); now = 90; reporter.progress('readback');
    const last = replies[replies.length - 1];
    expect(last['completedPhases'].find((value: any) => value.phase === 'ui').elapsedMs).toBe(35);
    expect(last['completedPhases'].find((value: any) => value.phase === 'load').elapsedMs).toBe(40);
    expect(last['ui'].snapshots).toBe(65);
    now = 0;
    const timing = new NativeCandidateTiming(() => now);
    now = 10; timing.hostPhaseChanged('realm');
    now = 110; timing.observe({ ...last, elapsedMs: 90 }); now = 150;
    const captured = timing.snapshot();
    expect(captured.elapsedMs).toBe(150);
    expect(captured.realmElapsedMs).toBe(90);
    expect(captured.lastObservationAgeMs).toBe(40);
    expect(captured.completedPhases.find(value => value.phase === 'load')!.elapsedMs).toBe(40);
    expect(captured.ui!.snapshotMs).toBe(10);
  });
  it('roundtrips bounded native timing while removing arbitrary trace contents', () => {
    const value: any = { elapsedMs: 10000, lastObservationAgeMs: 250, realmElapsedMs: 9750,
      completedPhases: [{ phase: 'load', elapsedMs: 9000, source: 'secret' }, { phase: '../private', elapsedMs: 5 }, { phase: 'ui', elapsedMs: Infinity }],
      ui: { callbacks: 64, pending: 40, snapshots: 65, callbackMs: 5, snapshotMs: 700, fields: 'secret' }, path: 'secret' };
    const result = serializeAbsFailure(nativeCandidateTimeout('ui', 10000, value));
    expect(result.diagnostic!.nativeTiming).toEqual({ elapsedMs: 10000, lastObservationAgeMs: 250, realmElapsedMs: 9750,
      completedPhases: [{ phase: 'load', elapsedMs: 9000 }], ui: { callbacks: 64, pending: 40, snapshots: 65, callbackMs: 5, snapshotMs: 700 } });
    value.elapsedMs = NaN;
    expect(serializeAbsFailure(nativeCandidateTimeout('ui', 10000, value)).diagnostic!.nativeTiming).toBeUndefined();
  });
  it('captures only block-local seed data without visiting the descendant graph', () => {
    Blockly.Blocks['abs_seed_probe'] = { init() { this.appendDummyInput().appendField(new Blockly.FieldTextInput('value'), 'TEXT'); } };
    const workspace = new Blockly.Workspace();
    try {
      const block = workspace.newBlock('abs_seed_probe', 'owner');
      const child = Object.defineProperty({ id: 'child', type: 'abs_seed_probe' }, 'fields', {
        enumerable: true, get() { throw new Error('descendant traversal'); },
      });
      const definition = { type: block.type, message0: '%1', args0: [{ type: 'field_input', name: 'TEXT' }] };
      const execution = { native: Blockly, observer: {
        readNativeBlockStructure: () => block.inputList.map(input => ({ input, fields: input.fieldRow })),
        readNativeBlockJson: () => definition,
      } } as any;
      const state = { id: block.id, type: block.type, fields: { TEXT: 'value' }, data: 'metadata', x: 1, y: 2,
        inputs: { VALUE: { block: child } }, next: { block: child } };
      const result = captureNativeBlock(execution, new Map(), block, state);
      expect(result.seed).toEqual({ id: 'owner', type: block.type, fields: { TEXT: 'value' }, data: 'metadata' });
      state.fields.TEXT = 'changed'; expect(result.seed.fields!['TEXT']).toBe('value');
    } finally { workspace.dispose(); delete Blockly.Blocks['abs_seed_probe']; }
  });

  for (const phase of NATIVE_CANDIDATE_PHASES) it('classifies timeout in ' + phase + ' without claiming a syntax or capacity error', () => {
    const result = serializeAbsFailure(restoreAbsFailure(serializeAbsFailure(nativeCandidateTimeout(phase, 10000))));
    expect(result.code).toBe('ABS_NATIVE_TIMEOUT');
    expect(result.diagnostic!.reason).toBe('native-timeout-' + phase);
    expect(result.diagnostic!.hint).toContain('before apply');
    expect(result.diagnostic!.hint).toMatch(/do not (?:repeat|retry) unchanged/i);
    expect(result.diagnostic!.hint).toContain('project_recover');
    expect(result.diagnostic!.truncated).not.toBeTrue();
  });
});
