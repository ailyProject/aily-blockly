import { canonicalProjectJsonStringify, cloneProjectJson } from '@domain/project/project-document/public-api';
import { collectProjectBlocks } from '@domain/project/project-data/public-api';
import { assertAbsReadback } from '../../../integrations/blockly/abs/abs-readback';
import { sameAbsProgram } from '../../../integrations/blockly/abs/abs-program-state';
import type { AbsAbiBlock, AbsAbiWorkspace } from '../../../integrations/blockly/abs/abs-state';
import { BlocklyProjectDocument, composeBlocklyPage, sameBlocklyDocumentForUnsavedCheck } from './blockly-project-model';
import { projectBuildDocument } from './blockly-project-revision';

const same = (a: unknown, b: unknown) => a === undefined || b === undefined
  ? a === b : canonicalProjectJsonStringify(a) === canonicalProjectJsonStringify(b);
type RuntimeView = (workspace: AbsAbiWorkspace) => AbsAbiWorkspace;

/** Read-only disk admission. A presentation-only rewrite must not remove the
 * Save choice on exit, but it is never a new clean checkpoint. No normalizer,
 * resource resolution or current-canvas equality can excuse external code. */
function sameSavedDiskProgram(before: string, after: string): boolean {
  try {
    const baseline = JSON.parse(before), disk = JSON.parse(after);
    return baseline?.schemaVersion === 3 && disk?.schemaVersion === 3
      && Array.isArray(baseline.pages) && Array.isArray(disk.pages)
      ? sameAbsProgram(baseline, disk) : same(baseline, disk);
  } catch { return false; }
}

/** A newly introduced variable field may create its default model when an old
 * archive omitted that field. Accept only models referenced by those omitted
 * fields, never missing/replaced saved models or unrelated new variables. */
const loadedDefaultVariableIds = (expected: Map<string, AbsAbiBlock>, blocks: Map<string, AbsAbiBlock>): Set<string> => {
  const defaults = new Set<string>();
  for (const [id, saved] of expected) {
    const loaded = blocks.get(id);
    for (const [name, value] of Object.entries(loaded?.fields ?? {})) {
      if (!Object.hasOwn(saved.fields ?? {}, name) && value && typeof value === 'object'
        && !Array.isArray(value) && typeof value['id'] === 'string') defaults.add(value['id']);
    }
  }
  return defaults;
};
const assertLoadedVariables = (expected: AbsAbiWorkspace, actual: AbsAbiWorkspace, defaults: ReadonlySet<string>): void => {
  const variableIds = (state: AbsAbiWorkspace): Set<string> => {
    const models = state['variables'] ?? [];
    if (!Array.isArray(models) || models.some(model => typeof model?.id !== 'string' || !model.id)) {
      throw new Error('Invalid variable identities in the loaded project.');
    }
    const ids = new Set<string>(models.map(model => model.id));
    if (ids.size !== models.length) throw new Error('Duplicate variable identities in the loaded project.');
    return ids;
  };
  const expectedIds = variableIds(expected), actualIds = variableIds(actual);
  if ([...expectedIds].some(id => !actualIds.has(id))
    || [...actualIds].some(id => !expectedIds.has(id) && !defaults.has(id))) {
    throw new Error('Project variable identities changed during loading.');
  }
};

const indexLoadedBlocks = (workspace: AbsAbiWorkspace): Map<string, AbsAbiBlock> => {
  const result = new Map<string, AbsAbiBlock>();
  for (const { state } of collectProjectBlocks(workspace)) {
    const block = state as AbsAbiBlock;
    if (typeof block.id !== 'string' || !block.id || typeof block.type !== 'string' || result.has(block.id) || result.size >= 100000) {
      throw new Error('Invalid block identities in the loaded project.');
    }
    result.set(block.id, block);
  }
  return result;
};

/** Only serialization defaults may be added. Persisted state may not disappear.
 * This admission check never runs a generator or mutates a workspace. */
export function assertProjectLoadPreserved(before: BlocklyProjectDocument, after: BlocklyProjectDocument,
  runtimeView: RuntimeView = workspace => workspace): void {
  const envelope = ({ pages, sharedModel, ...document }: BlocklyProjectDocument) => ({ ...document,
    pages: pages.map(({ content, viewState, ...page }) => page) });
  if (!same(envelope(before), envelope(after))) throw new Error('Project metadata changed during loading.');
  // Each comparison owns detached page views. The same immutable indexes prove
  // default variables, the complete ID set and the native readback in this call.
  const pageView = (id: string) => {
    const source = composeBlocklyPage(before, id);
    const expected = id === before.activePageId ? runtimeView(source) : source;
    const actual = composeBlocklyPage(after, id);
    return { expected, actual, original: indexLoadedBlocks(expected), loaded: indexLoadedBlocks(actual) };
  };
  const active = pageView(before.activePageId);
  const defaultVariables = loadedDefaultVariableIds(active.original, active.loaded);
  for (const page of before.pages) {
    const { expected, actual, original, loaded } = page.id === before.activePageId ? active : pageView(page.id);
    if (original.size !== loaded.size || [...original.keys()].some(id => !loaded.has(id))) {
      throw new Error('Project block identities changed during loading.');
    }
    assertLoadedVariables(expected, actual, defaultVariables);
    assertAbsReadback(expected, actual, { mode: 'requested',
      index: workspace => workspace === expected ? original : workspace === actual ? loaded : indexLoadedBlocks(workspace) });
  }
  const extensions = ({ variables, procedureBlocks, ...rest }: any) => rest;
  if (!same(extensions(before.sharedModel), extensions(after.sharedModel))) throw new Error('Shared project data changed during loading.');
}

/** An editor-session record, not an ABS projection or a new persistent format. */
export class BlocklyProjectCleanState {
  private accepted?: { scope: readonly unknown[]; disk: string; document: BlocklyProjectDocument; buildDocumentText?: string };
  private failure?: Error;

  constructor(private readonly runtimeView?: RuntimeView) {}

  clear(): void { this.accepted = undefined; this.failure = undefined; }

  /** Retain the saved checkpoint, not the unsaved pre-rebuild canvas. This
   * private closure is usable only by the persistence coordinator after readback. */
  captureCheckpoint(): () => void {
    const accepted = this.accepted && { ...this.accepted, scope: [...this.accepted.scope],
      document: cloneProjectJson(this.accepted.document) };
    const failure = this.failure;
    return () => { this.accepted = accepted; this.failure = failure; };
  }

  remember(scope: readonly unknown[], disk: string, document: BlocklyProjectDocument): void {
    this.accepted = { scope: [...scope], disk, document: cloneProjectJson(document) };
    this.failure = undefined;
  }

  /** Original acknowledged load/save bytes; current disk or canvas never grants this record. */
  readSavedAbiRecipe(scope: readonly unknown[]): string | undefined {
    if (this.failure || !this.accepted || !this.matches(scope)) return undefined;
    return this.accepted.disk;
  }

  compareBuildDocument(scope: readonly unknown[], documentText: string) {
    if (this.failure || !this.accepted || !this.matches(scope)) return undefined;
    const accepted = this.accepted;
    accepted.buildDocumentText ??= canonicalProjectJsonStringify(projectBuildDocument(accepted.document));
    return { abiText: accepted.disk, savedMatch: accepted.buildDocumentText === documentText ? 'matched' as const : 'different' as const };
  }

  reject(error: unknown): void {
    this.clear();
    this.failure = error instanceof Error ? error : new Error(String(error));
  }

  compare(scope: readonly unknown[], disk: string, document: BlocklyProjectDocument): boolean | undefined {
    if (this.failure) throw this.failure;
    if (!this.accepted) return undefined;
    if (!this.matches(scope)) throw new Error('Project runtime changed; save or reload before checking unsaved state.');
    if (disk !== this.accepted.disk && !sameSavedDiskProgram(this.accepted.disk, disk)) {
      throw Object.assign(new Error('project.abi changed outside this editor; review or reload the project before closing.'),
        { code: 'ABS_SAVED_ABI_CHANGED' });
    }
    return !sameBlocklyDocumentForUnsavedCheck(document, this.accepted.document);
  }

  /** Visiting an untouched page may add serialization defaults, but must never
   * acknowledge edits to that page, another page, shared models, titles or tabs. */
  acceptHydration(scope: readonly unknown[], before: BlocklyProjectDocument, after: BlocklyProjectDocument): BlocklyProjectDocument | undefined {
    if (!this.accepted || !this.matches(scope)) return;
    const baseline = this.accepted.document;
    const id = before.activePageId;
    const source = before.pages.find(page => page.id === id);
    const target = after.pages.find(page => page.id === id);
    const original = baseline.pages.find(page => page.id === id);
    if (!source || !target || !original || !same(original.content, source.content)
      || !same(baseline.sharedModel, before.sharedModel)) return;
    // A changed ABS page cannot advance the earlier clean baseline. Only an
    // eligible, unchanged page needs a full native-defaults admission check.
    try { assertProjectLoadPreserved(before, after, this.runtimeView); } catch { return; }
    original.content = cloneProjectJson(target.content);
    // First activation may initialize an omitted viewport. Only accept it
    // when no user layout change was present before this load.
    if (same(original.viewState, source.viewState)) {
      if (target.viewState) original.viewState = cloneProjectJson(target.viewState);
      else delete original.viewState;
    }
    baseline.sharedModel = cloneProjectJson(after.sharedModel);
    this.accepted.buildDocumentText = undefined;
    return baseline;
  }

  private matches(scope: readonly unknown[]): boolean {
    return this.accepted!.scope.length === scope.length && this.accepted!.scope.every((value, index) => value === scope[index]);
  }
}
