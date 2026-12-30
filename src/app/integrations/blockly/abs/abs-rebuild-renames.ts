import { indexAbsAbi } from './abs-abi-index';
import { absJson } from './abs-json';
import { matchRebuiltBlocks } from './abs-rebuild-matching';
import type { AbsReconcileOptions } from './abs-reconciler';
import { AbsSyncError, getAbsFieldDefinition, type AbsAbiBlock, type AbsAbiWorkspace,
  type AbsProjection, type AbsProjectionContracts } from './abs-state';

type Model = { id: string; name: string; type?: string };
type Declaration = NonNullable<AbsReconcileOptions['declaration']>;

/** A replacement draft may have renamed a colliding declaration and every
 * reference. Only an explicitly reviewed rebuild may preserve that binding.
 * Never use ordering alone, or relax tracked edits for ordinary imports. */
export function reconcileRebuiltDeclarations(base: AbsProjection,
  candidate: { workspace: AbsAbiWorkspace; contracts: AbsProjectionContracts; retiredModels: string[] },
  describe: Declaration): Map<string, string> | undefined {
  if (!candidate.retiredModels.length || (base.document as { pages?: unknown[] }).pages?.length !== 1) return;
  const previous = base.workspace['variables'] as Model[], retired = new Set(candidate.retiredModels);
  const models = candidate.workspace['variables'] as Model[];
  const existing = new Set(previous.map(model => model.id));
  if (!models.some(model => !existing.has(model.id) && !model.type)) return;

  const refuse = (): never => { throw new AbsSyncError('ABS_REBUILD_STATE_UNRESOLVED',
    'The original declarations and their references cannot be aligned safely. Both versions were retained.',
    undefined, [], { reason: 'unverified-rebuilt-declaration' }); };
  const aliases = new Map<string, Model>();
  const declarations = new Map<string, { field: string; original: AbsAbiBlock }>();
  const roots = new Map(candidate.workspace.blocks.blocks.map(block => [block.id, block]));
  for (const owner of base.workspace.blocks.blocks) {
    const next = roots.get(owner.id);
    if (!next || next.type !== owner.type) continue;
    for (const [input, slot] of Object.entries(owner.inputs ?? {})) {
      let target = next.inputs?.[input]?.block;
      for (let block = slot.block; block && target; block = block.next?.block, target = target.next?.block) {
        const effect = describe(block.type);
        if (!effect || effect.nativeType || effect.owner.type !== owner.type || effect.owner.input !== input ||
            target.type !== block.type) continue;
        const field = effect.nameField, from = block.fields?.[field], to = target.fields?.[field];
        if (from === to || typeof from !== 'string' || typeof to !== 'string') continue;
        const prior = previous.filter(model => model.name === from && !model.type);
        if (!prior.some(model => retired.has(model.id))) continue;
        const kept = prior.filter(model => !retired.has(model.id));
        const fresh = models.filter(model => model.name === to && !model.type && !existing.has(model.id));
        if (kept.length !== 1 || fresh.length !== 1 || aliases.has(fresh[0].id) ||
            absJson(block.fields) !== absJson({ ...target.fields, [field]: from })) refuse();
        aliases.set(fresh[0].id, kept[0]);
        declarations.set(target.id, { field, original: block });
      }
    }
  }
  if (!aliases.size) return;
  const renamed = new Map([...aliases].map(([id, model]) => [model.id, models.find(item => item.id === id)!.name]));
  if (renamed.size !== aliases.size) refuse();

  // Compare a private view with original spellings. Every old block, each
  // declaration and both sides of every affected reference must correspond.
  const view = structuredClone(candidate.workspace);
  const blocks = indexAbsAbi(view);
  for (const [id, { field, original }] of declarations) blocks.get(id)!.fields![field] = original.fields![field];
  view['variables'] = models.map(model => ({ ...model, name: aliases.get(model.id)?.name ?? model.name }));
  const matches = matchRebuiltBlocks(base.workspace, view);
  const original = indexAbsAbi(base.workspace);
  if (matches.size !== original.size) refuse();
  for (const [id, entry] of declarations) if (matches.get(entry.original.id) !== id) refuse();

  const fields = (block: AbsAbiBlock, contracts: AbsProjectionContracts) => {
    const refs = new Map<string, string>();
    for (const [name, value] of Object.entries(block.fields ?? {})) {
      const symbol = getAbsFieldDefinition(contracts, block.id, name)?.symbol;
      if (symbol?.kind !== 'variable') continue;
      const id = symbol.storage === 'id' ? value : symbol.storage === 'variable-state' && value?.['id'];
      if (typeof id !== 'string') refuse();
      refs.set(name, id as string);
    }
    return refs;
  };
  const byTarget = new Map([...matches].map(([id, target]) => [target, original.get(id)!]));
  const used = new Set<string>();
  const rewritten = indexAbsAbi(candidate.workspace);
  for (const [id, block] of rewritten) {
    const before = byTarget.get(id);
    const old = before ? fields(before, base.contracts) : new Map<string, string>();
    const current = fields(block, candidate.contracts);
    for (const [name, ref] of old)
      if (renamed.has(ref) && aliases.get(current.get(name)!)?.id !== ref) refuse();
    for (const [name, ref] of current) {
      if (renamed.has(ref)) refuse();
      const model = aliases.get(ref);
      if (!model) continue;
      if (old.get(name) !== model.id) refuse();
      const value = block.fields![name];
      block.fields![name] = typeof value === 'string' ? model.id : { ...value as object, id: model.id };
      used.add(model.id);
    }
  }
  if (used.size !== aliases.size) refuse();
  candidate.workspace['variables'] = models.filter(model => !aliases.has(model.id)).map(model =>
    renamed.has(model.id) ? { ...model, name: renamed.get(model.id)! } : model);
  return matches;
}
