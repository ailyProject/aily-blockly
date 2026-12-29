import { composeBlocklyPage, type BlocklyProjectDocument } from '../../../editors/blockly-editor/services/blockly-project-model';
import { indexAbsAbi } from './abs-abi-index';
import { absJson } from './abs-json';
import { AbsSyncError, getAbsFieldDefinition, type AbsAbiBlock, type AbsAbiWorkspace, type AbsProjection } from './abs-state';

type Variable = { id: string; name: string; type?: string };
const only = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));

function nativeComment(value: unknown, workspace = false): boolean {
  const keys = workspace ? ['id', 'collapsed', 'editable', 'movable', 'deletable'] : ['pinned'];
  return only(value, ['text', 'x', 'y', 'width', 'height', ...keys]) &&
    Object.entries(value).every(([key, item]) => {
      if (key === 'text' || key === 'id') return typeof item === 'string';
      return keys.includes(key) ? typeof item === 'boolean' : Number.isFinite(item);
    });
}

/** Opaque data and custom serializers could own additional references. Only accept
 * the native presentation state and scalar structural mutation counters here. */
function knownState(block: AbsAbiBlock): boolean {
  if (!only(block, ['type', 'id', 'x', 'y', 'fields', 'inputs', 'next', 'extraState', 'collapsed', 'deletable',
    'movable', 'editable', 'enabled', 'disabled', 'disabledReasons', 'inline', 'shadow', 'icons'])) return false;
  const reasons = block['disabledReasons'];
  if (reasons != null && (!Array.isArray(reasons) || reasons.some(reason => typeof reason !== 'string'))) return false;
  if (block.next && !only(block.next, ['block'])) return false;
  if (Object.values(block.inputs ?? {}).some(edge => !only(edge, ['block', 'shadow']))) return false;
  const icons = block['icons'];
  if (icons != null && (!only(icons, ['comment']) || !nativeComment(icons['comment']))) return false;
  const extra = block.extraState;
  return extra == null || only(extra, ['hasElse', 'elseIfCount', 'itemCount']) &&
    Object.entries(extra).every(([key, value]) => key === 'hasElse' ? typeof value === 'boolean' : Number.isSafeInteger(value));
}

/** A name or an arbitrary JSON {id} is never proof of a binding. Count only
 * contract-backed references, including disabled blocks and dormant shadows. */
function usedVariables(base: AbsProjection, document: BlocklyProjectDocument, byId: Map<string, Variable>): Set<string> | undefined {
  const roots: AbsAbiBlock[] = [...document.sharedModel.procedureBlocks];
  for (const page of document.pages) {
    if (!only(page, ['id', 'title', 'content', 'viewState'])) return;
    const content = page.content as AbsAbiWorkspace;
    const comments = content?.['workspaceComments'];
    if (!only(content, ['blocks', 'workspaceComments'])
      || comments !== undefined && (!Array.isArray(comments) || !comments.every(comment => nativeComment(comment, true)))
      || page.viewState && !only(page.viewState, ['scale', 'scrollX', 'scrollY'])
      || !only(content.blocks, ['blocks', 'languageVersion']) || !Array.isArray(content.blocks.blocks)) return;
    for (const block of content.blocks.blocks) roots.push(block);
  }
  const used = new Set<string>();
  let blocks: Map<string, AbsAbiBlock>;
  try {
    blocks = indexAbsAbi({ blocks: { blocks: roots } });
  } catch (error) {
    if (error instanceof AbsSyncError) return;
    throw error;
  }
  for (const [id, block] of blocks) {
    if (!knownState(block)) return;
    const fields = base.contracts.fields[id];
    if (fields && Object.entries(fields).some(([key, field]) => field.symbol && !Object.hasOwn(block.fields ?? {}, key))) return;
    for (const [name, value] of Object.entries(block.fields ?? {})) {
      const field = getAbsFieldDefinition(base.contracts, id, name);
      if (!field) return;
      const symbol = field.symbol;
      if (!symbol) {
        if (!['field_input', 'field_number', 'field_checkbox', 'field_label_serializable', 'field_dropdown'].includes(field.type)
          || typeof value === 'object' || typeof value === 'string' && byId.has(value)) return;
        continue;
      }
      if (symbol.kind !== 'variable') return;
      const state = symbol.storage === 'variable-state' && only(value, ['id', 'type', 'name']) ? value : undefined;
      const modelId = symbol.storage === 'id' ? value : state?.['id'];
      const model = typeof modelId === 'string' && byId.get(modelId);
      if (!model || symbol.allowedTypes && !symbol.allowedTypes.includes(model.type ?? '')
        || state && ('name' in state && state['name'] !== model.name || 'type' in state && state['type'] !== (model.type ?? ''))) return;
      used.add(model.id);
    }
  }
  return used;
}

/** Only retire a duplicate when every collision has a single proven owner.
 * Never rewrite references or collect unrelated, unused variables. */
export function unusedDuplicateIds(base: AbsProjection): string[] | undefined {
  const original = base.document as BlocklyProjectDocument;
  const models: Variable[] | undefined = original?.sharedModel?.variables;
  const marker = original?.['$ailyProjectData'];
  if (!Array.isArray(models) || models.length < 2 || ![2, 3].includes(original.schemaVersion)
    || !base.contracts?.fields || base.contracts.symbolTables?.length
    || marker !== undefined && (!only(marker, ['schemaVersion', 'mode']) || marker['schemaVersion'] !== 1 || marker['mode'] !== 'external-only')
    || !Array.isArray(original.pages) || !Array.isArray(original.sharedModel.procedureBlocks)
    || !only(original.sharedModel, ['variables', 'procedureBlocks'])
    || !only(original, ['$ailyProjectData', 'schemaVersion', 'activePageId', 'openedPageIds', 'pages', 'sharedModel'])) return;
  const byId = new Map<string, Variable>(), groups = new Map<string, Variable[]>();
  for (const model of models) {
    if (!only(model, ['id', 'name', 'type']) || typeof model.id !== 'string' || !model.id || byId.has(model.id)
      || typeof model.name !== 'string' || !model.name.trim() || model.type !== undefined && typeof model.type !== 'string') return;
    byId.set(model.id, model);
    const key = JSON.stringify([model.type ?? '', model.name.toLowerCase()]);
    const group = groups.get(key);
    if (group) group.push(model);
    else groups.set(key, [model]);
  }
  if (groups.size === models.length) return;
  const used = usedVariables(base, original, byId);
  if (!used) return;
  const retired = new Set<string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    if (!group.every(model => model.name === group[0].name) || group.filter(model => used.has(model.id)).length !== 1) return;
    for (const model of group) if (!used.has(model.id)) retired.add(model.id);
  }
  const pageId = base.map?.scope?.pageId;
  if (!pageId || original.pages.filter(page => page.id === pageId).length !== 1) return;
  if (absJson(composeBlocklyPage(original, pageId)) !== absJson(base.workspace)) return;
  return [...retired];
}

/** Only a verified candidate can request recovery. Re-prove ownership on the
 * current document so an edit on another page cannot lose a new reference. */
export function planDuplicateRetirement(base: AbsProjection, live: BlocklyProjectDocument,
  contracts: AbsProjection['contracts']): string[] | undefined {
  const models = (base.document as BlocklyProjectDocument)?.sharedModel?.variables;
  if (!models?.length || models.some(model => typeof model?.name !== 'string') ||
    new Set(models.map(model => JSON.stringify([model.type ?? '', model.name.toLowerCase()]))).size === models.length) return;
  let repair = unusedDuplicateIds(base);
  // Cold file projections infer only a subset of the field contracts. Fill
  // those gaps only for identical block IDs, types, fields and mutations.
  // A concurrent edit on another block need not invalidate this proof.
  if (!repair && !base.contracts.symbolTables?.length && !base.contracts.procedures && !base.contracts.selectors &&
      Object.values(base.contracts.syntax ?? {}).every(args => args.every(arg => arg.kind === 'statementInput'))) {
    const current = indexAbsAbi(composeBlocklyPage(live, base.map.scope.pageId));
    const fields = Object.create(null);
    for (const [id, block] of indexAbsAbi(base.workspace)) {
      const next = current.get(id);
      const unchanged = next?.type === block.type &&
        absJson([block.fields ?? {}, block.extraState ?? null]) === absJson([next.fields ?? {}, next.extraState ?? null]);
      fields[id] = unchanged ? contracts.fields[id] ?? {} : base.contracts.fields[id] ?? {};
    }
    repair = unusedDuplicateIds({ ...base, contracts: { ...base.contracts, fields } });
  }
  if (!repair) return;
  // A concurrent serializer may already have discarded some stale IDs.
  // Reinsert those only in this proof, so a new reference still vetoes removal.
  const present = new Set(live.sharedModel.variables?.map(model => model.id));
  const retired = new Set(repair);
  const missing = models.filter(model => retired.has(model.id) && !present.has(model.id));
  const document = missing.length ? { ...live, sharedModel: { ...live.sharedModel,
    variables: [...live.sharedModel.variables ?? [], ...missing] } } : live;
  const current = unusedDuplicateIds({ ...base, contracts, document,
    workspace: composeBlocklyPage(document, base.map.scope.pageId) });
  const unused = new Set(current);
  if (repair.every(id => unused.has(id))) return repair;
}

/** Only applied to private snapshots AFTER the original bytes were captured.
 * Identity/provenance checks and the three-way merge keep their original base. */
export function applyDuplicateRetirement(snapshot: AbsProjection, ids?: readonly string[]): void {
  if (!ids?.length) return;
  const retired = new Set(ids);
  const document = snapshot.document as BlocklyProjectDocument;
  const keep = (model: Variable) => !retired.has(model.id);
  document.sharedModel.variables = document.sharedModel.variables!.filter(keep);
  snapshot.workspace['variables'] = (snapshot.workspace['variables'] as Variable[]).filter(keep);
}
