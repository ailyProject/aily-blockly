import type { VariableDeclarationContract } from '../../../editors/blockly-editor/services/blockly-variable-declaration-contract';
import { ordinaryDeclarationNameProblem } from './abs-declaration-name';
import { inspectAbsSourceEdits, type AbsSourceEditOrigin, type AbsSourceEdits } from './abs-edit-provenance';
import { indexAbsAbi, indexAbsSyntax } from './abs-identity-map';
import { AbsSyncError, getAbsFieldDefinition, type AbsAbiBlock, type AbsAbiWorkspace, type AbsProjection,
  type AbsProjectionContracts, type AbsSyntaxNode } from './abs-state';
import { parseAbsSyntax } from './abs-syntax';
import { absSyntaxOptions } from './abs-syntax-contracts';

interface AbsVariableRename { id: string; ownerId: string; previousName: string; name: string }
interface VariableModel { id: string; name: string; type?: string }

/** A retained, attested global declaration and all of its visible references
 * must carry exact edit provenance before its existing model can change names. */
export function planAbsVariableRenames(baseline: AbsProjection, source: string, edited: AbsSyntaxNode[],
  describe: (type: string) => VariableDeclarationContract | undefined, sourceEdits?: AbsSourceEdits,
  origin?: AbsSourceEditOrigin): AbsVariableRename[] {
  if (!sourceEdits) return [];
  const original = parseAbsSyntax(baseline.abs, absSyntaxOptions(baseline.workspace, baseline.contracts));
  const matches = inspectAbsSourceEdits(baseline.abs, source, original, edited, sourceEdits, origin).matches;
  const successors = new Map([...matches].map(([next, before]) => [before, next]));
  const previousEntries = indexAbsSyntax(original), nextEntries = indexAbsSyntax(edited);
  const previousByNode = new Map(previousEntries.map(entry => [entry.node, entry]));
  const beforeByPath = new Map(previousEntries.map(entry => [entry.path, entry]));
  const afterByPath = new Map(nextEntries.map(entry => [entry.path, entry]));
  const ids = new Map(baseline.map.nodes.map(node => [node.start, node.blockId]));
  const blocks = indexAbsAbi(baseline.workspace);
  const models = (baseline.workspace['variables'] ?? []) as VariableModel[];
  const occupied = new Set(models.map(model => model.name.toLowerCase()));
  const renames: AbsVariableRename[] = [];
  const owner = (entry: typeof previousEntries[number], paths: typeof beforeByPath, declaration: VariableDeclarationContract) => {
    while (entry.slot === '@next' && entry.parent) entry = paths.get(entry.parent)!;
    const root = entry.parent ? paths.get(entry.parent) : undefined;
    return root?.parent === null && root.node.type === declaration.owner.type && !root.node.disabled
      && entry.slot === declaration.owner.input ? root.node : undefined;
  };
  for (const entry of nextEntries) {
    const node = entry.node, old = matches.get(node);
    if (!old) continue;
    const declaration = describe(node.type);
    if (!declaration) continue;
    const id = ids.get(old.start), block = id === undefined ? undefined : blocks.get(id);
    const from = block?.fields?.[declaration.nameField], token = node.fields[declaration.nameField];
    if (!token || token.value === from) continue;
    const name = token.value;
    const fail = (message: string): never => { throw new AbsSyncError('ABS_DECLARATION_RENAME_REQUIRES_HOST', message, node); };
    const previousOwner = owner(previousByNode.get(old)!, beforeByPath, declaration), nextOwner = owner(entry, afterByPath, declaration);
    if (id === undefined || typeof from !== 'string' || typeof name !== 'string' || token.reference
      || old.disabled || node.disabled || !previousOwner || !nextOwner || matches.get(nextOwner) !== previousOwner
      || old.fields['TYPE']?.value !== node.fields['TYPE']?.value || ordinaryDeclarationNameProblem(name)) {
      return fail('Rename the existing active global declaration without changing its type or scope. Use a valid identifier.');
    }
    const named = models.filter(model => model.name.toLowerCase() === from.toLowerCase());
    const model = named[0];
    if (named.length !== 1 || model.name !== from || (model.type ?? '') !== declaration.nativeType
      || renames.some(rename => rename.id === model.id)) return fail('The original declaration must own one existing model.');
    if (occupied.has(name.toLowerCase())) return fail('The new declaration name conflicts with an existing model.');
    const document = baseline.document as { pages?: unknown[] };
    if ((document?.pages?.length ?? 0) > 1 || baseline.contracts.symbolTables?.some(table => table.kind === 'variable')) {
      return fail('This declaration rename requires a single page and the ordinary workspace model table.');
    }
    for (const { node: reference } of previousEntries) {
      for (const [field, value] of Object.entries(reference.fields)) if (value.reference === 'variable' && value.value === from) {
        const fieldId = ids.get(reference.start);
        const definition = fieldId === undefined ? undefined : baseline.contracts.fields[fieldId]?.[field]?.symbol;
        const nextReference = successors.get(reference)?.fields[field];
        if (definition?.kind !== 'variable' || definition.storage === 'name'
          || nextReference?.reference !== 'variable' || nextReference.value !== name) {
          return fail('Rename every existing variable reference with the declaration in the same tracked edit.');
        }
      }
    }
    if (nextEntries.some(({ node: reference }) => Object.values(reference.fields).some(value => value.reference === 'variable' && value.value === from))) {
      return fail('The previous variable name still has a reference in the candidate.');
    }
    occupied.add(name.toLowerCase());
    renames.push({ id: model.id, ownerId: id, previousName: from, name });
  }
  return renames;
}

export function applyAbsVariableRenames(workspace: AbsAbiWorkspace, renames: readonly AbsVariableRename[]): void {
  if (!renames.length) return;
  const names = new Map(renames.map(rename => [rename.id, rename.name]));
  workspace['variables'] = (workspace['variables'] as VariableModel[]).map(model => {
    const name = names.get(model.id);
    return name === undefined ? model : { ...model, name };
  });
}

/** Full Blockly field states cache the name as well as the stable model ID. */
export function refreshRenamedAbsVariableReferences(blocks: Iterable<AbsAbiBlock>, contracts: AbsProjectionContracts,
  renames: readonly AbsVariableRename[]): void {
  if (!renames.length) return;
  const byId = new Map(renames.map(rename => [rename.id, rename]));
  for (const block of blocks) {
    for (const [field, value] of Object.entries(block.fields ?? {})) {
      if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'name')) continue;
      const state = value as { id?: string; name: unknown };
      const rename = state.id === undefined ? undefined : byId.get(state.id);
      if (!rename || state.name !== rename.previousName) continue;
      const symbol = getAbsFieldDefinition(contracts, block.id, field)?.symbol;
      if (symbol?.kind === 'variable' && symbol.storage === 'variable-state') {
        block.fields![field] = { ...state, name: rename.name };
      }
    }
  }
}
