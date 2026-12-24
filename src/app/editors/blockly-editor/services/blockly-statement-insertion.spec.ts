import * as Blockly from 'blockly';
import { prepareBlocklyStatementInsertion } from './blockly-statement-insertion';
import type { BlocklyProjectDocument } from './blockly-project-model';

describe('same-page statement insertion', () => {
  let host: HTMLDivElement, workspace: Blockly.WorkspaceSvg, previous: BlocklyProjectDocument;
  const statement = (id: string) => ({ id, type: 'splice_step', fields: { VALUE: id } });
  beforeEach(() => {
    host = document.createElement('div'); document.body.append(host);
    workspace = Blockly.inject(host, { sounds: false });
    Blockly.Blocks['splice_step'] = { init() {
      this.appendDummyInput().appendField(new Blockly.FieldTextInput('default'), 'VALUE');
      this.setPreviousStatement(true); this.setNextStatement(true);
    } };
    Blockly.serialization.blocks.append({ ...statement('first'), x: 70, y: 35, next: { block: statement('last') } }, workspace);
    Blockly.serialization.blocks.append({ ...statement('separate'), x: 300, y: 80 }, workspace);
    previous = { schemaVersion: 2, activePageId: 'a', openedPageIds: ['a'], sharedModel: { procedureBlocks: [] },
      pages: [{ id: 'a', title: 'page', content: Blockly.serialization.workspaces.save(workspace) },
        { id: 'b', title: 'other', content: { blocks: { blocks: [] } } }] };
  });
  afterEach(() => {
    workspace.dispose(); host.remove(); delete Blockly.Blocks['splice_step'];
  });
  function plan() {
    const doc = structuredClone(previous);
    const first = doc.pages[0].content.blocks.blocks[0];
    first.next = { block: { ...statement('new1'), next: { block: { ...statement('new2'), next: first.next } } } };
    return doc;
  }
  const execute = (action: () => void) => {
    Blockly.Events.disable();
    try { action(); } finally { Blockly.Events.enable(); }
  };
  it('retains the prefix, suffix and other roots with a native field round trip', () => {
    const target = plan(), snapshot = JSON.stringify(target);
    const old = workspace.getAllBlocks(false);
    const update = prepareBlocklyStatementInsertion(workspace, previous, target);
    expect(update).toBeDefined(); execute(update!);
    for (const block of old) expect(workspace.getBlockById(block.id)).toBe(block);
    expect(workspace.getBlockById('new2')!.getNextBlock()!.id).toBe('last');
    expect(Blockly.serialization.workspaces.save(workspace)).toEqual(target.pages[0].content);
    expect(JSON.stringify(target)).toEqual(snapshot);
    expect(previous.pages[0].content.blocks.blocks[0].next.block.id).toBe('last');
  });
  it('supports an empty next connection', () => {
    const target = structuredClone(previous);
    target.pages[0].content.blocks.blocks[0].next.block.next = { block: statement('end') };
    execute(prepareBlocklyStatementInsertion(workspace, previous, target)!);
    expect(workspace.getBlockById('last')!.getNextBlock()!.id).toBe('end');
  });
  it('falls back for an unrelated change, hidden suffix edit or nontrivial new state', () => {
    for (const change of [
      (doc: any) => doc.pages[1].title = 'changed',
      (doc: any) => doc.sharedModel.variables = [{ id: 'a' }],
      (doc: any) => doc.pages[0].content.blocks.blocks[0].next.block.next.block.next.block.fields.VALUE = 'changed',
      (doc: any) => doc.pages[0].content.blocks.blocks[0].next.block.extraState = {},
      (doc: any) => doc.pages[0].content.blocks.blocks[0].next.block.icons = { comment: {} },
      (doc: any) => doc.pages[0].content.blocks.blocks[0].next.shadow = statement('shadow'),
    ]) {
      const target = plan(); change(target);
      expect(prepareBlocklyStatementInsertion(workspace, previous, target)).toBeUndefined();
    }
    expect(workspace.getAllBlocks(false).length).toBe(3);
  });
  it('rejects changes to the connection before splicing', () => {
    const update = prepareBlocklyStatementInsertion(workspace, previous, plan())!;
    workspace.getBlockById('first')!.nextConnection!.disconnect();
    expect(() => execute(update)).toThrowError(/insertion point changed/);
    expect(workspace.getBlockById('new1')).toBeNull();
  });
  it('leaves rollback to the caller and restores undo flags on native failure', () => {
    const update = prepareBlocklyStatementInsertion(workspace, previous, plan())!;
    const undo = Blockly.Events.getRecordUndo(), group = Blockly.Events.getGroup();
    expect(() => execute(() => update(() => { throw new Error('load rejected'); }))).toThrow();
    expect(Blockly.Events.getRecordUndo()).toBe(undo);
    expect(Blockly.Events.getGroup()).toBe(group);
  });
});
