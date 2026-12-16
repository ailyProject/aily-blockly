import { evaluateNativeCandidate } from '../../../editors/blockly-editor/services/blockly-native-candidate';
import type { NativeCandidateRequest } from '../../../editors/blockly-editor/services/blockly-native-candidate-protocol';
import { modelSteps } from './abs-native-models.fixture';
import { normalizeAbsSerializedWorkspace } from './abs-serialized-workspace';

describe('native model proof during repeated generation', () => {
  const run = (request: NativeCandidateRequest) => evaluateNativeCandidate(request, { assertCurrent() {} });
  const prepare = async () => {
    const steps: NativeCandidateRequest['steps'] = [...structuredClone(modelSteps),
      { kind: 'definitions', definitions: [{ type: 'model_scope', message0: '%1',
        args0: [{ type: 'input_statement', name: 'DO' }], previousStatement: null, nextStatement: null }] },
      { kind: 'script', label: 'initializer-scope', source: `
        Arduino.forBlock.model_scope = (block, generator) => generator.statementToCode(block, 'DO');
      ` }];
    const result = await run({ steps, blocks: [], modelRequestId: 'repeat-native-model-proof',
      variables: [{ id: 'existing', name: 'other', type: 'Sensor' }],
      abs: '# ABS Schema: 2\nmodel_scope()\n    test_object_init("sensor", Sensor)\ntest_object_read($sensor)' });
    const { instances, modelDeclarations } = result.binding!;
    return (source: string) => run({ blocks: [], steps: [...steps, { kind: 'script', label: 'repeat-generation', source: `
      let settled = false;
      Arduino.forBlock.model_scope = (block, generator) => {
        setTimeout(() => { settled = true; }, 50);
        return generator.statementToCode(block, 'DO');
      };
      ${source}
    ` }], verify: {
      state: normalizeAbsSerializedWorkspace(result.state),
      contracts: { fields: Object.fromEntries(instances.map(item => [item.id, item.shape.fields])) },
      modelDeclarations: modelDeclarations!.map(effect => ({ ...effect,
        ownerId: instances.find(item => item.start === effect.start)!.id })),
    } });
  };

  // S31: core variable definitions install a monitor once per block instance.
  // An unrelated Wire block schedules a UI refresh, requiring a second generation.
  it('keeps a proven once-per-instance registration when another block schedules work', async () => {
    const verify = await prepare();
    const result = await verify(`
      Arduino.forBlock.test_object_init = block => {
        if (!block.monitored) {
          block.monitored = true;
          registerVariableToBlockly(block.getFieldValue('NAME'), block.getFieldValue('KIND'));
        }
        return '';
      };
    `);
    expect(result.state['variables'].map((model: any) => model.name).sort()).toEqual(['other', 'sensor']);
    expect(result.generationEvidence).toBeUndefined();
  });

  for (const [reason, source] of [
    ['missing on first generation', 'Arduino.forBlock.test_object_init = () => "";'],
    ['missing owner visit', `
      const scope = Arduino.forBlock.model_scope;
      Arduino.forBlock.model_scope = (block, generator) => {
        if (block.done) return '';
        block.done = true;
        return scope(block, generator);
      };
    `],
    ['rename to an existing model', `
      Arduino.forBlock.test_object_init = block => {
        registerVariableToBlockly(block.done ? 'other' : 'sensor', 'Sensor');
        block.done = true;
        return '';
      };
    `],
    ['changed type', `
      Arduino.forBlock.test_object_init = block => {
        registerVariableToBlockly('sensor', block.done ? 'Other' : 'Sensor');
        block.done = true;
        return '';
      };
    `],
    ['another block claiming ownership', `
      Arduino.forBlock.test_object_read = block => {
        if (block.done) registerVariableToBlockly('sensor', 'Sensor');
        block.done = true;
        return ['sensor.read()', 0];
      };
    `],
    ['UI callback suppressing an otherwise repeated registration', `
      Arduino.forBlock.test_object_init = block => {
        if (!settled) registerVariableToBlockly('sensor', 'Sensor');
        return '';
      };
    `],
  ]) it('rejects ' + reason, async () => {
    const verify = await prepare();
    await expectAsync(verify(source)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_MODEL_DECLARATION_CHANGED' }));
  });
});
