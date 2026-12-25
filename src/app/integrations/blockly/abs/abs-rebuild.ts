import { replaceBlocklyPageWorkspace, type BlocklyProjectDocument } from '../../../editors/blockly-editor/services/blockly-project-model';
import { createAbsProjection } from './abs-identity-map';
import { assertAbsProtectedBlocks } from './abs-import-policy';
import type { AbsProjection, AbsProjectionContracts } from './abs-state';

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
