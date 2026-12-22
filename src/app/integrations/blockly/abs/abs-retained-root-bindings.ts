import { indexAbsAbi } from './abs-abi-index';
import { absJson } from './abs-json';
import type { AbsHostBoundCall } from './abs-native-binding';
import type { AbsReconcileDraft, AbsReconcileOptions } from './abs-reconciler';
import type { AbsProjection } from './abs-state';
import { walkAbsRawSyntax, type AbsRawNode } from './abs-syntax-binding';

/** Discovery only. A draft that already passed the ordinary identity matcher
 * can supply syntax for byte-unchanged, independent roots. Never omit a node
 * from final native load, generator checks, readback or publication. */
export function retainedRootBindings(baseline: AbsProjection, source: string, roots: readonly AbsRawNode[],
  draft: AbsReconcileDraft, options: AbsReconcileOptions): AbsHostBoundCall[] {
  if (draft.identities.length < 1000 || roots.length < 2 || !draft.added.length || draft.removed.length ||
      options.variableCreation || draft.retiredModels?.length || draft.implicitBlockIds?.length ||
      absJson(baseline.workspace['variables'] ?? []) !== absJson(draft.workspace['variables'] ?? [])) return [];
  const prior = baseline.workspace.blocks.blocks, next = draft.workspace.blocks.blocks;
  if (roots.length !== prior.length || roots.length !== next.length ||
      roots.some((root, i) => root.type !== prior[i].type || prior[i].id !== next[i].id)) return [];
  const original = new Map(baseline.map.nodes.map(item => [item.blockId, item]));
  const assigned = new Map(draft.identities.map(item => [item.start, item.id]));
  if (assigned.size !== draft.identities.length) return [];
  const blocks = indexAbsAbi(baseline.workspace);
  const retained: AbsHostBoundCall[] = [];
  let changed = false;
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i], block = prior[i], previous = original.get(block.id);
    if (!previous || assigned.get(root.start) !== block.id) return [];
    const end = roots[i + 1]?.start ?? source.length;
    const previousEnd = i + 1 < roots.length ? original.get(prior[i + 1].id)?.start : baseline.abs.length;
    if (previousEnd === undefined) return [];
    const unchanged = source.slice(root.start, end) === baseline.abs.slice(previous.start, previousEnd)
      && absJson(block) === absJson(next[i]);
    for (const { node, disabled } of walkAbsRawSyntax([root])) {
      const id = assigned.get(node.start);
      if (!id) return [];
      assigned.delete(node.start);
      // New declarations, dynamic state, dormant/shadow syntax and host
      // adapters need the complete discovery environment.
      if (disabled || node.shadowFields || options.hostPrepared?.(node.type) ||
          !unchanged && options.declaration?.(node.type)) return [];
      if (!unchanged) continue;
      const old = original.get(id), abi = blocks.get(id);
      if (!old || !abi || old.blockType !== node.type || abi.type !== node.type ||
          old.start - previous.start !== node.start - root.start) return [];
      // Hosted calls cannot derive implicit mutator state during discovery.
      if (Object.hasOwn(abi, 'extraState') !== Object.hasOwn(node, 'extraState') ||
          Object.hasOwn(node, 'extraState') && absJson(node.extraState) !== absJson(abi.extraState)) return [];
      const order = baseline.contracts.syntax?.[id];
      if (!order && (node.omittedParentheses || node.parameters.some(p => !p.name) ||
          node.sections.some(s => !s.name || s.inline))) return [];
      // Named inputs can bind with no order. A partial order, however, would
      // reject existing value inputs at runtime. The ordinary draft may have
      // completed it with a verified per-instance structural contract.
      const prepared = draft.contracts.syntax?.[id] ?? order;
      if (prepared && abi.inputs && Object.keys(abi.inputs).some(name =>
          !prepared.some(arg => arg.kind !== 'field' && arg.name === name))) return [];
      retained.push({ type: node.type, start: node.start, retainedId: id, ...(order ? { argumentOrder: order } : {}) });
    }
    if (!unchanged) changed = true;
  }
  // Value shorthand may synthesize calls without raw syntax of their own.
  return changed && retained.length >= 1000 && !assigned.size ? retained : [];
}
