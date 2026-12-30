import * as Blockly from 'blockly';
import { AbsSyncError } from './abs-state';

const maxOptions = 128;
const tooLarge = () => new AbsSyncError('ABS_INSTANCE_TOO_LARGE', 'The selected block exceeds the inspection limit.');

function fieldKind(field: Blockly.Field): string {
  if (field instanceof Blockly.FieldVariable) return 'field_variable';
  if (field instanceof Blockly.FieldDropdown) return 'field_dropdown';
  if (field instanceof Blockly.FieldNumber) return 'field_number';
  if (field instanceof Blockly.FieldCheckbox) return 'field_checkbox';
  if (field instanceof Blockly.FieldTextInput) return 'field_input';
  return 'custom';
}

function describeField(field: Blockly.Field) {
  const type = fieldKind(field);
  const value: unknown = field.getValue();
  const scalar = typeof value === 'boolean' || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
  const data = { name: field.name!, type, ...(scalar ? { value } : {}), text: field.getText() };
  if (!(field instanceof Blockly.FieldDropdown)) return data;
  try {
    const options = field.getOptions(false);
    return { ...data, options: options.slice(0, maxOptions).map(([label, stored]) =>
      [typeof label === 'string' ? label : ('alt' in label ? label.alt : label.textContent) || '', stored]),
      ...(options.length > maxOptions ? { optionsTruncated: true } : {}) };
  } catch {
    // A third-party option provider can be unavailable until another field is selected.
    return { ...data, optionsUnavailable: true };
  }
}

/** One live instance only. No block construction, generator, serialization or traversal of connected blocks. */
export function inspectBlockInstance(workspace: Blockly.Workspace, input: Record<string, unknown>, libraryFor: (type: string) => string) {
  const id = input['blockId'];
  if (input['version'] !== 1 || Object.keys(input).some(key => key !== 'version' && key !== 'blockId')
    || typeof id !== 'string' || !id.trim() || id.length > 256) {
    throw new AbsSyncError('ABS_REQUEST_INVALID', 'Provide exactly one existing blockId on the current canvas.');
  }
  const block = workspace.getBlockById(id);
  if (!block || block.isInsertionMarker() || block.isDisposed()) return null;
  if (block.inputList.length > 128) throw tooLarge();
  const target = (connection: Blockly.Connection | null) => connection?.targetBlock()?.id ?? null;
  const inputs = block.inputList.map(input => ({
    name: input.name, kind: input.type === Blockly.inputs.inputTypes.VALUE ? 'value'
      : input.type === Blockly.inputs.inputTypes.STATEMENT ? 'statement' : 'dummy',
    fields: input.fieldRow.filter(field => !!field.name).map(describeField),
    ...(input.connection ? { targetId: target(input.connection), check: input.connection.getCheck() } : {}),
  }));
  const instance = {
    blockId: id, type: block.type, library: libraryFor(block.type),
    enabled: block.isEnabled(), collapsed: block.isCollapsed(), shadow: block.isShadow(),
    parentId: block.getParent()?.id ?? null, inputs,
    connections: {
      ...(block.outputConnection ? { output: target(block.outputConnection) } : {}),
      ...(block.previousConnection ? { previous: target(block.previousConnection) } : {}),
      ...(block.nextConnection ? { next: target(block.nextConnection) } : {}),
    },
  };
  if (workspace.getBlockById(id) !== block || block.isDisposed()) return null;
  if (JSON.stringify(instance).length > 32768) throw tooLarge();
  return instance;
}
