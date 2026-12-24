import * as Blockly from 'blockly';
import { BehaviorSubject } from 'rxjs';
import {
  captureBlocklyIdentityRecoveryDocument, assertBlocklyDocumentIdentities, BlocklyProjectModelError, type BlocklyProjectDocument,
} from '../../../editors/blockly-editor/services/blockly-project-model';
import { planBlocklyIdentityRecovery } from '../../../editors/blockly-editor/services/blockly-identity-recovery';
import { BlocklyProjectRevision } from '../../../editors/blockly-editor/services/blockly-project-revision';
import { BlocklyService } from '../../../editors/blockly-editor/services/blockly.service';
import { BlocklyWorkspaceEditGate } from '../../../editors/blockly-editor/services/blockly-workspace-edit-lease';
import { serializeAbsFailure } from './abs-diagnostics';

describe('live Blockly identity recovery', () => {
  let workspace: Blockly.Workspace;
  const source = (): BlocklyProjectDocument => ({
    schemaVersion: 3, activePageId: 'main', openedPageIds: ['main', 'other'], sharedModel: { procedureBlocks: [] },
    pages: [{ id: 'main', title: 'Main', content: { blocks: { blocks: [] } } },
      { id: 'other', title: 'Other', content: { blocks: { blocks: [{ type: 'identity_repair_value', id: 'original' }] } } }],
  });
  const read = (project = source()) => captureBlocklyIdentityRecoveryDocument(project,
    Blockly.serialization.workspaces.save(workspace), () => 'local', { scale: 1, scrollX: 0, scrollY: 0 });

  beforeEach(() => {
    Blockly.defineBlocksWithJsonArray([
      { type: 'identity_repair_owner', message0: 'value %1', args0: [{ type: 'input_value', name: 'VALUE' }] },
      { type: 'identity_repair_value', message0: '%1', args0: [{ type: 'field_number', name: 'NUM', value: 42 }], output: null },
    ]);
    workspace = new Blockly.Workspace();
  });
  afterEach(() => {
    workspace.dispose();
    delete Blockly.Blocks['identity_repair_owner'];
    delete Blockly.Blocks['identity_repair_value'];
  });

  function buildEditor(project = source()): BlocklyService {
    return Object.assign(Object.create(BlocklyService.prototype), {
      _workspace: workspace, workspaceEditGate: new BlocklyWorkspaceEditGate(), buildRevision: new BlocklyProjectRevision(),
      readStoredProjectDocument: () => project,
    });
  }

  for (const disabled of [false, true]) it('keeps build checks stable without editing a covered default, disabled=' + disabled, () => {
    const editor = buildEditor();
    const owner = workspace.newBlock('identity_repair_owner', 'build-shadow-1');
    owner.setDisabledReason(disabled, 'MANUALLY_DISABLED');
    const connection = owner.getInput('VALUE')!.connection!;
    const child = workspace.newBlock('identity_repair_value', 'visible');
    connection.connect(child.outputConnection!);
    connection.setShadowState({ type: 'identity_repair_value', id: 'original', fields: { NUM: 31 } });
    const original = read(), before = editor.captureBuildSnapshot();
    expect(editor.captureBuildSnapshot()).toEqual(before);
    expect(read()).toEqual(original);
    expect(() => editor.captureProjectSnapshot()).toThrowError(BlocklyProjectModelError);
    const saved = JSON.parse(before.documentText);
    assertBlocklyDocumentIdentities(saved);
    const slot = saved.pages[0].content.blocks.blocks[0].inputs.VALUE;
    expect(slot.block.id).toBe('visible');
    expect(slot.shadow.fields.NUM).toBe(31);
    expect(saved.pages[1].content.blocks.blocks[0].id).toBe('original');
    child.setFieldValue(8, 'NUM');
    expect(editor.captureBuildSnapshot().revision).not.toBe(before.revision);
    expect(connection.getShadowState()!.id).toBe('original');
  });

  it('fails closed on visible or ambiguous conflicts even under a disabled root', () => {
    const owner = workspace.newBlock('identity_repair_owner', 'owner');
    owner.setDisabledReason(true, 'MANUALLY_DISABLED');
    const connection = owner.getInput('VALUE')!.connection!;
    connection.connect(workspace.newBlock('identity_repair_value', 'original').outputConnection!);
    expect(() => buildEditor().captureBuildSnapshot()).toThrowError(BlocklyProjectModelError);
    connection.targetBlock()!.dispose(false);
    connection.connect(workspace.newBlock('identity_repair_value', 'visible').outputConnection!);
    connection.setShadowState({ type: 'identity_repair_value', id: 'original' });
    const project = { ...source(), opaque: { reference: 'original' } };
    expect(() => buildEditor(project).captureBuildSnapshot()).toThrowError(BlocklyProjectModelError);
  });

  it('changes only the proven hidden default and its native XML cache', () => {
    const owner = workspace.newBlock('identity_repair_owner', 'owner');
    const value = workspace.newBlock('identity_repair_value', 'visible');
    value.setFieldValue(7, 'NUM');
    const connection = owner.getInput('VALUE')!.connection!;
    connection.connect(value.outputConnection!);
    connection.setShadowState({ type: 'identity_repair_value', id: 'original', fields: { NUM: 51 } });
    const before = read(), retainedState = connection.getShadowState()!, retainedDom = connection.getShadowDom()!;
    expect(() => assertBlocklyDocumentIdentities(before)).toThrowError(BlocklyProjectModelError);
    const plan = planBlocklyIdentityRecovery(before, workspace);
    expect(plan.issues).toEqual([jasmine.objectContaining({ kind: 'duplicate', blockId: 'original', locations: [
      jasmine.objectContaining({ pageId: 'main', hidden: true }),
      jasmine.objectContaining({ pageId: 'other', hidden: false }),
    ] })]);
    expect(plan.repair!.changes).toBe(1);
    plan.repair!.applyNativeChanges();
    expect(read()).toEqual(plan.repair!.document);
    expect(connection.targetBlock()).toBe(value);
    expect(connection.getShadowState()).toBe(retainedState);
    expect(connection.getShadowDom()).toBe(retainedDom);
    expect(retainedDom.getAttribute('id')).toBe(retainedState.id!);
    expect(value.getFieldValue('NUM')).toBe(7);
    const replacementId = retainedState.id;
    expect(replacementId).not.toBe('original');
    plan.repair!.restoreNativeChanges();
    expect(read()).toEqual(before);
    expect(retainedDom.getAttribute('id')).toBe('original');
    plan.repair!.applyNativeChanges();
    value.outputConnection!.disconnect();
    expect(connection.targetBlock()!.isShadow()).toBeTrue();
    expect(connection.targetBlock()!.id).toBe(replacementId);
    expect(connection.targetBlock()!.getFieldValue('NUM')).toBe(51);
  });

  it('reports conflicting visible blocks and keeps the original canvas and inactive page', () => {
    const live = workspace.newBlock('identity_repair_value', 'original'), before = read();
    const plan = planBlocklyIdentityRecovery(before, workspace);
    expect(plan.reason).toBe('BLOCKLY_DUPLICATE_ID');
    expect(plan.issues[0].locations.map(item => [item.pageId, item.hidden])).toEqual([['main', false], ['other', false]]);
    expect(plan.repair).toBeUndefined();
    expect(read()).toEqual(before);
    expect(workspace.getBlockById('original')).toBe(live);
  });

  it('rechecks the latest unsaved fields before changing the editor and keeps the full repaired document', () => {
    const current = source(), gate = new BlocklyWorkspaceEditGate(), lease = gate.acquire();
    const editor: BlocklyService = Object.create(BlocklyService.prototype);
    const refresh = spyOn(editor, 'requestCodeViewerRefresh');
    Object.assign(editor, { _workspace: workspace, workspaceEditGate: gate, projectDocumentSchemaVersion: current.schemaVersion,
      documentMetadata: { preferredTheme: 'dark' }, pagesSubject: new BehaviorSubject(current.pages),
      activePageIdSubject: new BehaviorSubject(current.activePageId),
      openedPageIdsSubject: new BehaviorSubject(current.openedPageIds), sharedModelSubject: new BehaviorSubject(current.sharedModel) });
    const owner = workspace.newBlock('identity_repair_owner', 'owner');
    const value = workspace.newBlock('identity_repair_value', 'visible');
    const connection = owner.getInput('VALUE')!.connection!;
    connection.connect(value.outputConnection!);
    connection.setShadowState({ type: 'identity_repair_value', id: 'original' });
    try {
      const stale = editor.inspectBlockIdentityRecovery(lease);
      value.setFieldValue(9, 'NUM');
      expect(() => stale.apply!()).toThrowError(/changed before identity repair/);
      expect(connection.getShadowState()!.id).toBe('original');
      expect(() => editor.getProjectDocument(lease)).toThrowError(BlocklyProjectModelError);
      expect(refresh).not.toHaveBeenCalled();
      expect(editor.inspectBlockIdentityRecovery(lease).apply!()).toBe(1);
      expect(refresh).toHaveBeenCalledOnceWith(true);
      const document = editor.getProjectDocument(lease);
      expect(document['preferredTheme']).toBe('dark');
      expect(document.pages[1]).toEqual(current.pages[1]);
      expect(document.pages[0].content.blocks.blocks[0].inputs.VALUE.block.fields.NUM).toBe(9);
      expect(connection.targetBlock()).toBe(value);
    } finally { lease.release(); }
  });

  it('retains the hidden default when an opaque reference could give its old identity meaning', () => {
    const owner = workspace.newBlock('identity_repair_owner', 'owner');
    const value = workspace.newBlock('identity_repair_value', 'visible');
    const connection = owner.getInput('VALUE')!.connection!;
    connection.connect(value.outputConnection!);
    connection.setShadowState({ type: 'identity_repair_value', id: 'original' });
    const before = read({ ...source(), opaque: { reference: 'original' } });
    const plan = planBlocklyIdentityRecovery(before, workspace);
    expect(plan.reason).toBe('BLOCKLY_IDENTITY_REFERENCE_AMBIGUOUS');
    expect(plan.repair).toBeUndefined();
    expect(connection.getShadowState()!.id).toBe('original');
  });

  it('preserves a trusted host identity failure without granting a library error the same diagnostic', () => {
    const message = 'Duplicate or invalid block identity across pages/shared state.';
    const typed = serializeAbsFailure(new BlocklyProjectModelError('BLOCKLY_DUPLICATE_ID', message, ['private']));
    expect(typed.code).toBe('ABS_BLOCK_IDENTITY_INVALID');
    expect(typed.diagnostic!.reason).toBe('invalid-or-duplicate-block-id');
    expect(JSON.stringify(typed)).not.toContain('private');
    expect(serializeAbsFailure({ ...typed }).code).toBe('ABS_GENERATION_FAILED');
  });
});
