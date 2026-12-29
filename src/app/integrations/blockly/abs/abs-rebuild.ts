import { composeBlocklyPage, replaceBlocklyPageWorkspace, type BlocklyProjectDocument } from '../../../editors/blockly-editor/services/blockly-project-model';
import { collectProjectBlockLocations } from '@domain/project/project-document/public-api';
import { createAbsProjection } from './abs-identity-map';
import { assertAbsProtectedBlocks } from './abs-import-policy';
import { AbsSyncError, type AbsAbiWorkspace, type AbsProjection, type AbsProjectionContracts } from './abs-state';
import type { AbsNativeInstance } from './abs-native-binding';
import type { prepareAbsReconciledResources } from './abs-prepared-reconciliation';
import { indexAbsAbi } from './abs-abi-index';
import { matchRebuiltBlocks } from './abs-rebuild-matching';
import { applyAbsCommentEdit } from './abs-state-edits';
import { readAbsSyntax } from './abs-syntax';
import { walkAbsRawSyntax } from './abs-syntax-binding';

/** Detached identity space for an explicit native rebuild. Never publish this
 * skeleton. The real Working projection still owns revision checks, history,
 * shared data, rollback and the complete target comparison. */
export async function rebuildProjection(base: AbsProjection) {
  const { workspace, map, contracts } = base;
  const roots = workspace.blocks.blocks.filter(block => block['deletable'] === false)
    .map(({ inputs, next, ...root }) => root);
  const skeleton = { ...workspace, blocks: { ...workspace.blocks, blocks: roots } };
  assertAbsProtectedBlocks(workspace, skeleton);
  const ids = new Set(roots.map(root => root.id));
  const keep = <T>(table: Record<string, T>) => Object.fromEntries(Object.entries(table).filter(([id]) => ids.has(id)));
  const retained: AbsProjectionContracts = {
    ...contracts, fields: keep(contracts.fields),
    ...(contracts.syntax && { syntax: keep(contracts.syntax) }),
    ...(contracts.selectors && { selectors: keep(contracts.selectors) }),
    ...(contracts.procedures && { procedures: keep(contracts.procedures) }),
  };
  const document = replaceBlocklyPageWorkspace(base.document as BlocklyProjectDocument, map.scope.pageId, skeleton,
    block => retained.procedures?.[block.id]?.role);
  // Preserve the generation used to derive declaration IDs. Model retirement
  // must still be proven by the host, including the other pages and serializers.
  return createAbsProjection(skeleton, { generation: map.generation, baselineRef: map.baselineRef,
    scope: map.scope, savedAbiHash: map.savedAbiHash, document, contracts: retained });
}

/** Called only on the detached compact candidate, before strict merge,
 * resource materialization and the mandatory final native readback. */
export function preserveRebuiltState(before: AbsAbiWorkspace,
  candidate: Awaited<ReturnType<typeof prepareAbsReconciledResources>>, source: string,
  instances?: ReadonlyMap<string, AbsNativeInstance>,
  alignedDeclarations?: Map<string, string>, working?: BlocklyProjectDocument): ReadonlyMap<string, AbsNativeInstance> | undefined {
  const after = candidate.workspace;
  const matches = alignedDeclarations ?? matchRebuiltBlocks(before, after,
    working && composeBlocklyPage(working, working.activePageId));
  const targets = indexAbsAbi(after);
  const original = indexAbsAbi(before);
  // A dormant default is not a call in the readable program. Reattach it
  // only under the very same occupied input, never in place of a live child.
  for (const [id, destination] of matches) {
    const block = original.get(id)!;
    const target = targets.get(destination)!;
    for (const [name, input] of Object.entries(block.inputs ?? {})) {
      const slot = target.inputs?.[name];
      if (!input.block || !input.shadow || !slot?.block || slot.shadow) continue;
      slot.shadow = structuredClone(input.shadow);
      for (const [shadowId, shadow] of indexAbsAbi({ blocks: { blocks: [slot.shadow] } })) {
        if (targets.has(shadowId)) throw new AbsSyncError('ABS_DUPLICATE_ID', 'Overlapping dormant defaults.');
        targets.set(shadowId, shadow);
        matches.set(shadowId, shadowId);
      }
    }
  }
  const edits = new Map([...walkAbsRawSyntax(readAbsSyntax(source))]
    .filter(({ node }) => Object.hasOwn(node, 'comment')).map(({ node }) => [node.start, node] as const));
  const starts = new Map(candidate.identities.map(({ id, start }) => [id, start]));
  const roots = new Set(after.blocks.blocks);
  const retained = new Map<string, string>();
  let unresolved: string[] = [];
  for (const [id, block] of original) {
    const target = targets.get(matches.get(id)!);
    if (!target) {
      if (block['icons'] || block['comment'] || block['data'] !== undefined || block['disabled'] || block['enabled'] === false ||
          block['collapsed'] || (Array.isArray(block['disabledReasons']) && block['disabledReasons'].length) || block['editable'] === false ||
          block['movable'] === false || Object.hasOwn(block, 'inline')) unresolved.push(id);
      continue;
    }
    if (target.id === id) continue; // Reconciled on the retained skeleton, including explicit edits.
    if (targets.has(id)) throw new AbsSyncError('ABS_DUPLICATE_ID', 'Rebuilt identity is already in use.', undefined, [id]);
    retained.set(target.id, id);
    for (const key of ['collapsed', 'inline', 'editable', 'movable', 'enabled', 'disabled', 'disabledReasons', 'icons', 'comment', 'data']) {
      if (Object.hasOwn(block, key)) target[key] = structuredClone(block[key]);
    }
    if (roots.has(target) && Number.isFinite(block['x']) && Number.isFinite(block['y'])) {
      target['x'] = block['x']; target['y'] = block['y'];
    }
    const edit = edits.get(starts.get(target.id)!);
    if (edit) applyAbsCommentEdit(target, edit);
  }
  if (unresolved.length && working) {
    // A manually removed block has no state left to transfer. Only the full,
    // version-checked host document can prove absence; a move to another page,
    // a shared procedure or a covered shadow keeps the protection in force.
    const ids = new Set(collectProjectBlockLocations(working).map(entry => entry.state['id']));
    if (!ids.has(undefined)) {
      unresolved = unresolved.filter(id => {
        const block = original.get(id)!;
        return ids.has(id) || block['editable'] === false || block['movable'] === false || block['deletable'] === false;
      });
    }
  }
  if (unresolved.length) throw new AbsSyncError('ABS_REBUILD_STATE_UNRESOLVED',
    'Some annotated or manually configured blocks have no unique destination. Both versions were retained.',
    undefined, unresolved.slice(0, 16), { reason: 'unmatched-block-state', received: unresolved.length });
  // Reuse original IDs *before* the three-way merge. A new ID would turn
  // a user's single field edit into an unrelated deletion and insertion.
  // Remap only schema-owned IDs, never strings in fields or extension state.
  const resolve = (id: string) => retained.get(id) ?? id;
  for (const [fresh, original] of retained) targets.get(fresh)!.id = original;
  assertAbsProtectedBlocks(before, after);
  const rekey = <T>(table: Record<string, T>) =>
    Object.fromEntries(Object.entries(table).map(([id, value]) => [resolve(id), value]));
  const contracts = candidate.contracts;
  contracts.fields = rekey(contracts.fields);
  if (contracts.syntax) contracts.syntax = rekey(contracts.syntax);
  if (contracts.selectors) contracts.selectors = rekey(contracts.selectors);
  if (contracts.procedures) contracts.procedures = rekey(contracts.procedures);
  candidate.identities = candidate.identities.map(({ start, id }) => ({ start, id: resolve(id) }));
  candidate.added = candidate.added.filter(id => !retained.has(id));
  candidate.retained = [...matches.keys()];
  candidate.removed = [...original.keys()].filter(id => !matches.has(id));
  if (!instances) return;
  return new Map([...instances].map(([id, instance]) => {
    const original = resolve(id);
    return [original, original === id ? instance : { ...instance, id: original, seed: { ...instance.seed, id: original } }];
  }));
}
