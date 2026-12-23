import { AbsFieldDefinition, normalizeAbsSerializedField } from './abs-field-values';
import { cloneBlocklyJson } from '@domain/project/project-document/public-api';
import { absJson } from './abs-json';
import { indexAbsAbi } from './abs-abi-index';
import { AbsAbiBlock, AbsAbiWorkspace, AbsSyncError } from './abs-state';
import { normalizeAbsCommentPlacement } from './abs-comment-state';

export interface AbsReadbackOptions {
  fieldDefinition?: (type: string, field: string, id: string) => AbsFieldDefinition | undefined;
  mode?: 'complete' | 'requested';
  /** Ordinary project loading has its own structural admission, not ABS syntax depth budgets. */
  index?: (workspace: AbsAbiWorkspace) => Map<string, AbsAbiBlock>;
}
const BLOCK_DEFAULTS = { deletable: true, movable: true, editable: true, collapsed: false, data: '' };

/** One policy for transitional requested values and complete baseline transactions. */
export function assertAbsReadback(expected: AbsAbiWorkspace, actual: AbsAbiWorkspace, options: AbsReadbackOptions = {}): void {
  prepareReadback(expected, options)(actual);
}

/** Own one immutable expected state; each invocation still indexes and checks the
 * complete fresh readback. No revision shortcut or caller-owned cached proof.
 * Field contracts are read each time, not assumed to be callback-free constants. */
export function createAbsReadbackVerifier(expected: AbsAbiWorkspace, options: Omit<AbsReadbackOptions, 'index'> = {}) {
  return prepareReadback(cloneBlocklyJson(expected), { fieldDefinition: options.fieldDefinition, mode: options.mode });
}

function prepareReadback(expected: AbsAbiWorkspace, options: AbsReadbackOptions) {
  const index = options.index ?? indexAbsAbi;
  const before = index(expected);
  const complete = options.mode !== 'requested';
  const fail = (path: string, id?: string, values?: { expected: unknown; actual: unknown }): never => {
    const preview = (value: unknown) => (value === undefined ? 'undefined' : absJson(value)).slice(0, 256);
    throw new AbsSyncError('ABS_READBACK_MISMATCH', `Blockly changed or discarded persisted state at ${path}.`, undefined, id ? [id] : [], {
      blockType: id ? before.get(id)?.type : undefined, field: path, reason: 'persisted-state-mismatch',
      ...(values ? { received: preview(values.actual), hint: `Expected serialized value: ${preview(values.expected)}` } : {}),
    });
  };
  const difference = (left: unknown, right: unknown, path: string, depth = 0): { path: string; expected: unknown; actual: unknown } => {
    if (depth < 16 && left && right && typeof left === 'object' && typeof right === 'object'
      && Array.isArray(left) === Array.isArray(right)) {
      const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
      for (const key of keys) {
        const a = Object.hasOwn(left, key) ? Reflect.get(left, key) : undefined;
        const b = Object.hasOwn(right, key) ? Reflect.get(right, key) : undefined;
        if (a === undefined || b === undefined ? a !== b : absJson(a) !== absJson(b)) {
          return difference(a, b, `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, depth + 1);
        }
      }
    }
    return { path, expected: left, actual: right };
  };
  const scalar = (value: unknown) => value === null || typeof value === 'string' ||
    typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value);
  const equal = (left: unknown, right: unknown, path: string, id?: string) => {
    // Most checks are unchanged scalar defaults and ownership tuples.
    // Keep the strict canonical codec for objects, malformed values, and
    // differences that need a precise diagnostic.
    if (left === right && scalar(left)) return;
    if (Array.isArray(left) && Array.isArray(right) && left.length === right.length) {
      let index = 0;
      while (index < left.length && scalar(left[index]) && left[index] === right[index]) index++;
      if (index === left.length) return;
    }
    if (left === undefined || right === undefined ? left !== right : absJson(left) !== absJson(right)) {
      const mismatch = difference(left, right, path);
      fail(mismatch.path, id, mismatch);
    }
  };
  const record = (left: Record<string, unknown>, right: Record<string, unknown>, exact: boolean, path: string, id?: string) => {
    for (const key of Object.keys(left)) {
      equal(Object.hasOwn(left, key) ? left[key] : undefined, Object.hasOwn(right, key) ? right[key] : undefined, `${path}/${key}`, id);
    }
    if (exact) for (const key of Object.keys(right)) {
      if (!Object.hasOwn(left, key)) equal(undefined, right[key], `${path}/${key}`, id);
    }
  };
  const owners = (workspace: AbsAbiWorkspace) => {
    const result = new Map<string, unknown>();
    const pending: Array<{ block: AbsAbiBlock; owner: unknown }> = workspace.blocks.blocks.map(block => ({ block, owner: null }));
    while (pending.length) {
      const { block, owner } = pending.pop()!;
      result.set(block.id, owner);
      for (const [name, input] of Object.entries(block.inputs ?? {})) {
        if (input.block) pending.push({ block: input.block, owner: [block.id, name, 'block'] });
        if (input.shadow) pending.push({ block: input.shadow, owner: [block.id, name, 'shadow'] });
      }
      if (block.next?.block) pending.push({ block: block.next.block, owner: [block.id, 'next'] });
    }
    return result;
  };
  const expectedOwners = owners(expected);
  const expectedIds = complete ? [...before.keys()].sort() : [];
  const expectedRoots = expected.blocks.blocks.map(block => block.id);
  const models = (workspace: AbsAbiWorkspace) => {
    const value = workspace['variables'];
    if (value !== undefined && !Array.isArray(value)) fail('/variables');
    const result = new Map<string, Record<string, unknown>>();
    for (const model of value as any[] ?? []) {
      if (!model || typeof model.id !== 'string' || !model.id || result.has(model.id)) fail('/variables');
      result.set(model.id, { ...model, type: model.type ?? '' });
    }
    return result;
  };
  const expectedVariables = models(expected);
  const expectedVariableIds = [...expectedVariables.keys()].sort();
  const attributes = (value: AbsAbiBlock, original: AbsAbiBlock) => {
    const { fields, inputs, next, ...attributes } = value;
    normalizeAbsCommentPlacement(attributes, original);
    const root = expectedOwners.get(original.id) === null;
    if (!root) { delete attributes['x']; delete attributes['y']; }
    if (root) for (const key of ['x', 'y']) if (typeof attributes[key] === 'number') attributes[key] = Math.round(attributes[key] as number);
    if (complete || Object.hasOwn(original, 'extraState')) attributes['extraState'] = attributes['extraState'] ?? null;
    if (complete || Object.hasOwn(original, 'enabled') || Object.hasOwn(original, 'disabledReasons')) {
      const reasons = attributes['disabledReasons'];
      if (reasons !== undefined && (!Array.isArray(reasons) || reasons.some(reason => typeof reason !== 'string'))) fail('/disabledReasons', original.id);
      attributes['disabledReasons'] = [...new Set([...(reasons as string[] ?? []), ...(attributes['enabled'] === false ? ['MANUALLY_DISABLED'] : [])])].sort();
    }
    delete attributes['enabled'];
    for (const [key, value] of Object.entries(BLOCK_DEFAULTS)) {
      if ((complete || Object.hasOwn(original, key)) && !Object.hasOwn(attributes, key)) attributes[key] = value;
    }
    return attributes;
  };
  const connections = (value: AbsAbiBlock) => Object.fromEntries([
    ...Object.entries(value.inputs ?? {}).map(([name, slot]) => [`input:${name}`, slot] as const),
    ...(value.next ? [['next', value.next] as const] : []),
  ].map(([name, slot]) => {
    const { block: child, shadow, ...state } = slot as { block?: AbsAbiBlock; shadow?: AbsAbiBlock; [key: string]: unknown };
    return [name, { ...state, ...(child ? { block: child.id } : {}), ...(shadow ? { shadow: shadow.id } : {}) }];
  }));
  const serializers = (workspace: AbsAbiWorkspace) => {
    const { blocks, variables, $ailyProjectData, ...state } = workspace;
    return { ...state, blocks: { languageVersion: 0, ...blocks, blocks: [] } };
  };
  const expectedState = serializers(expected);
  const entries = [...before.values()].map(block => ({ block, attributes: attributes(block, block), connections: connections(block) }));

  return (actual: AbsAbiWorkspace): void => {
    const after = index(actual);
    const actualOwners = owners(actual);
    if (complete) equal(expectedIds, [...after.keys()].sort(), '/blockIds');
    equal(expectedRoots, actual.blocks.blocks.filter(block => before.has(block.id)).map(block => block.id), '/roots');
    const actualVariables = models(actual);
    if (complete) equal(expectedVariableIds, [...actualVariables.keys()].sort(), '/variables');
    for (const [id, model] of expectedVariables) equal(model, actualVariables.get(id), '/variables', id);
    for (const entry of entries) {
      const { block } = entry;
      const loaded = after.get(block.id);
      if (!loaded || loaded.type !== block.type) fail('/type', block.id);
      equal(expectedOwners.get(block.id), actualOwners.get(block.id), '/connection', block.id);
      record(entry.attributes, attributes(loaded, block), complete, '/attributes', block.id);
      const fields = (value: AbsAbiBlock) => !options.fieldDefinition ? value.fields ?? {} : Object.fromEntries(Object.entries(value.fields ?? {}).map(([name, stored]) => {
        const definition = options.fieldDefinition?.(block.type, name, block.id);
        if (definition?.symbol?.kind === 'variable' && definition.symbol.storage === 'variable-state') {
          const state = stored as Record<string, unknown>;
          const model = state && typeof state === 'object' ? actualVariables.get(state['id'] as string) : undefined;
          if (!model || (Object.hasOwn(state, 'name') && model['name'] !== state['name'])
            || (Object.hasOwn(state, 'type') && model['type'] !== state['type'])) fail(`/fields/${name}`, block.id);
        }
        return [name, normalizeAbsSerializedField(stored, definition)];
      }));
      record(fields(block), fields(loaded), complete, '/fields', block.id);
      const expectedConnections = entry.connections;
      const actualConnections = connections(loaded);
      if (complete) record(expectedConnections, actualConnections, true, '/connections', block.id);
      else for (const [name, connection] of Object.entries(expectedConnections)) {
        if (!Object.hasOwn(actualConnections, name)) fail(`/connections/${name}`, block.id);
        record(connection, actualConnections[name], false, `/connections/${name}`, block.id);
      }
    }
    record(expectedState, serializers(actual), complete, '/workspace');
  };
}
