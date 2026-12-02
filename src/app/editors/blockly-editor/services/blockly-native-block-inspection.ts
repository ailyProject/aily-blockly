import type * as Blockly from 'blockly';
import { indexAbsAbi } from '../../../integrations/blockly/abs/abs-abi-index';
import { nativeAbsArgumentOrder } from '../../../integrations/blockly/abs/abs-native-arguments';
import { captureAbsFieldContract } from '../../../integrations/blockly/abs/abs-runtime-field-contract';
import { normalizeAbsSerializedWorkspace } from '../../../integrations/blockly/abs/abs-serialized-workspace';
import { absConfigurationFieldRejection, absConfigurationFieldValue, describeConfiguredBlockShape,
  type AbsBlockConfiguration, type AbsBlockConfigurationRequest } from '../../../integrations/blockly/abs/abs-configured-block';
import { NativeFieldConfiguration } from './blockly-native-field-configuration';
import { captureNativeBlock } from './blockly-native-instance';
import { NativeFieldValueRejected, type NativeCandidateWorkspace } from './blockly-native-candidate-workspace';

/** Uses the same ordered field setters and guarded readback as native ABS preparation. */
export function prepareNativeBlockInspection(execution: NativeCandidateWorkspace, declarations: Map<string, Record<string, any>>,
  { type, fields }: AbsBlockConfigurationRequest): (state: Record<string, any>) => AbsBlockConfiguration {
  if (!Object.hasOwn(execution.native.Blocks, type)) return () => ({ status: 'unsupported', type, reason: 'block-not-registered' });
  const block = execution.create({ id: 'configured-block-query', type, fields: [] }, 0);
  const failures = new Map<string, AbsBlockConfiguration>();
  const rejected = new Map<string, Blockly.Field>();
  const configuration = new NativeFieldConfiguration(block);
  const declaration = () => execution.observer.readNativeBlockJson(block) ?? declarations.get(type) ?? { type };
  const deferred = configuration.restore(fields, () => {
    const trace = execution.observer.readNativeBlockStructure(block);
    return trace && nativeAbsArgumentOrder(declaration(), trace)?.filter(argument => argument.kind === 'field').map(argument => argument.name);
  }, (name, value, replaced) => {
    const field = block.getField(name)!;
    rejected.delete(name);
    const modelField = field instanceof execution.native.FieldVariable;
    const definition = captureAbsFieldContract(field, modelField ? undefined : field.saveState());
    if (definition.symbol) {
      failures.set(name, { status: 'unknown', type, reason: 'model-field-requires-context', field: name });
      throw new NativeFieldValueRejected();
    }
    let configured: unknown;
    try { configured = absConfigurationFieldValue(value, definition); }
    catch {
      failures.set(name, absConfigurationFieldRejection(type, name, definition));
      throw new NativeFieldValueRejected();
    }
    try { execution.field(block, name, configured, replaced); }
    catch (error) {
      if (error instanceof NativeFieldValueRejected) {
        failures.set(name, absConfigurationFieldRejection(type, name, definition));
        rejected.set(name, field);
      }
      throw error;
    }
    failures.delete(name);
  }, error => error instanceof NativeFieldValueRejected);

  return state => {
    const seed = indexAbsAbi(normalizeAbsSerializedWorkspace(state)).get(block.id);
    if (!seed) return { status: 'unknown', type, reason: 'shape-unavailable' };
    const { shape } = captureNativeBlock(execution, declarations, block, seed);
    const fieldName = deferred.find(name => failures.get(name)?.status === 'unknown') ?? deferred[0];
    if (fieldName !== undefined) {
      const failure = failures.get(fieldName);
      const current = shape.fields[fieldName];
      if (failure?.status === 'unknown') return failure;
      if (!failure || !current) return { status: 'unknown', type, reason: 'field-unavailable', field: fieldName };
      if (rejected.get(fieldName) === block.getField(fieldName)) return absConfigurationFieldRejection(type, fieldName, current);
      // A provider can add the requested value during native UI initialization.
      // Avoid calling its setter after settlement or claiming it was rejected.
      try { absConfigurationFieldValue(fields[fieldName], current); }
      catch { return absConfigurationFieldRejection(type, fieldName, current); }
      return { status: 'unknown', type, reason: 'field-requires-context', field: fieldName };
    }
    return describeConfiguredBlockShape(type, shape);
  };
}
