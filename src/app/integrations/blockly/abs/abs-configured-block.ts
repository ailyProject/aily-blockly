import { AbsSyncError } from './abs-state';
import { normalizeAbsSerializedField, resolveAbsFieldValue, type AbsFieldDefinition } from './abs-field-values';
import type { AbsBlockShapeContract } from './abs-declarative-contracts';
import type { AbsArgumentDefinition } from './abs-syntax';

export type AbsBlockFieldValue = string | number | boolean;
export type AbsBlockConfigurationRequest = { type: string; fields: Record<string, AbsBlockFieldValue> };
type ObservableShape = Pick<AbsBlockShapeContract, 'fields' | 'inputs' | 'output' | 'previous' | 'next' | 'argumentOrder'>;
export type AbsConfiguredBlockShape = ObservableShape & {
  argumentOrder: readonly AbsArgumentDefinition[];
};
export type AbsBlockConfiguration =
  | { status: 'supported'; type: string; shape: AbsConfiguredBlockShape; optionsTruncated?: true }
  | { status: 'unsupported' | 'unknown'; type: string; reason: string; field?: string; values?: AbsBlockFieldValue[]; optionsTruncated?: true };

const MAX_FIELDS = 16;
const MAX_ARGUMENTS = 64;
const MAX_FIELD_OPTIONS = 64;
const MAX_TOTAL_OPTIONS = 256;
const MAX_VALUE_LENGTH = 256;
const MAX_SHAPE_BYTES = 48 * 1024;
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype']);

function isFieldValue(value: unknown): value is AbsBlockFieldValue {
  return typeof value === 'string' && value.length <= MAX_VALUE_LENGTH
    || typeof value === 'number' && Number.isFinite(value) || typeof value === 'boolean';
}

export function readAbsBlockConfiguration(input: Record<string, unknown>): AbsBlockConfigurationRequest {
  const { type, fields } = input;
  const invalid = () => new AbsSyncError('ABS_REQUEST_INVALID', 'Specify one block type and up to 16 scalar field selections.');
  if (input['version'] !== 1 || Object.keys(input).some(key => !['version', 'type', 'fields'].includes(key))
    || typeof type !== 'string' || !type || type.length > 256
    || !fields || typeof fields !== 'object' || Array.isArray(fields)
    || ![null, Object.prototype].includes(Object.getPrototypeOf(fields))) throw invalid();
  const entries = Object.entries(fields);
  if (entries.length > MAX_FIELDS || entries.some(([name, value]) => !name || name.length > 64 || /[\r\n]/.test(name)
    || forbiddenKeys.has(name) || !isFieldValue(value))) throw invalid();
  return { type, fields: Object.fromEntries(entries) as AbsBlockConfigurationRequest['fields'] };
}

export function absConfigurationFieldValue(value: AbsBlockFieldValue, field: AbsFieldDefinition): unknown {
  return normalizeAbsSerializedField(resolveAbsFieldValue({
    raw: typeof value === 'string' ? value : JSON.stringify(value), value, quoted: typeof value === 'string',
  }, field), field);
}

export function absConfigurationFieldRejection(type: string, field: string, definition: AbsFieldDefinition): AbsBlockConfiguration {
  const values = definition.options?.map(option => option[1]).filter(isFieldValue).slice(0, MAX_FIELD_OPTIONS);
  return { status: 'unsupported', type, reason: 'field-value-rejected', field, ...(values ? { values } : {}),
    ...(values && values.length !== definition.options?.length ? { optionsTruncated: true } : {}) };
}

export function describeConfiguredBlockShape(type: string, shape: ObservableShape): AbsBlockConfiguration {
  const { fields, inputs, argumentOrder, output, previous, next } = shape;
  if (!argumentOrder || argumentOrder.length > MAX_ARGUMENTS || argumentOrder.some(argument =>
    !argument.name || argument.name.length > 256 || forbiddenKeys.has(argument.name))) {
    return { status: 'unknown', type, reason: 'shape-unavailable' };
  }
  const projectedFields: Record<string, AbsFieldDefinition> = Object.fromEntries(Object.entries(fields).map(([name, field]) => {
    const { options, preservedValue: _preservedValue, ...definition } = field;
    return [name, { ...definition, ...(options ? { options: [] } : {}) }];
  }));
  const configured = { fields: projectedFields, inputs, argumentOrder, output, previous, next };
  const encoder = new TextEncoder();
  const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
  let byteBudget = MAX_SHAPE_BYTES - jsonBytes(configured);
  if (byteBudget < 0) return { status: 'unknown', type, reason: 'shape-unavailable' };
  let optionBudget = MAX_TOTAL_OPTIONS;
  let optionsTruncated = false;
  for (const [name, { options }] of Object.entries(fields)) {
    if (!options) continue;
    const bounded: [string | null, AbsBlockFieldValue][] = [];
    for (const [label, value] of options) {
      if (bounded.length === MAX_FIELD_OPTIONS || !optionBudget) break;
      if (!isFieldValue(value)) continue;
      const option: [string | null, AbsBlockFieldValue] = [typeof label === 'string' ? label.slice(0, MAX_VALUE_LENGTH) : null, value];
      const bytes = jsonBytes(option) + (bounded.length ? 1 : 0);
      if (bytes > byteBudget) continue;
      bounded.push(option);
      optionBudget--;
      byteBudget -= bytes;
    }
    projectedFields[name].options = bounded;
    optionsTruncated ||= bounded.length !== options.length;
  }
  return { status: 'supported', type, shape: configured,
    ...(optionsTruncated ? { optionsTruncated: true } : {}) };
}

export function describeFixedBlockConfiguration(
  { type, fields }: AbsBlockConfigurationRequest, shape: ObservableShape,
): AbsBlockConfiguration {
  for (const [name, value] of Object.entries(fields)) {
    if (!Object.hasOwn(shape.fields, name)) return { status: 'unsupported', type, reason: 'field-unavailable', field: name };
    const field = shape.fields[name];
    if (field.symbol) return { status: 'unknown', type, reason: 'model-field-requires-context', field: name };
    try { absConfigurationFieldValue(value, field); }
    catch { return absConfigurationFieldRejection(type, name, field); }
  }
  return describeConfiguredBlockShape(type, shape);
}
