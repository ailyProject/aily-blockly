import * as Blockly from 'blockly';
import { canonicalProjectJsonStringify, cloneBlocklyJson } from '@domain/project/project-document/public-api';
import { indexAbsAbi } from '../../../integrations/blockly/abs/abs-abi-index';
import type { AbsAbiBlock } from '../../../integrations/blockly/abs/abs-state';
import { isBlocklyBlockActive } from './blockly-block-activity';
import { withNativeStateLoading } from './blockly-native-state-loading';
import type { BlocklyProjectDocument } from './blockly-project-model';
import { BlocklyEditError } from './blockly-workspace-edit-lease';

const MAX_INSERT = 32;
type FieldOrder = (block: Blockly.Block) => readonly string[] | undefined;

function plainLink(link: AbsAbiBlock['next']) {
  return !link || (link.block && Object.keys(link).length === 1);
}

/** Only splice a small new statement stack into one existing next connection.
 * Prove that removing just this stack restores the complete checkpoint. No
 * deletion, move, ownership/model change or edited neighbour is inferred. */
export function prepareBlocklyStatementInsertion(workspace: Blockly.WorkspaceSvg,
  previous: BlocklyProjectDocument, target: BlocklyProjectDocument): ((order?: FieldOrder) => void) | undefined {
  if (previous.activePageId !== target.activePageId || !Blockly.serialization.blocks.appendInternal) return;
  const active = (doc: BlocklyProjectDocument) => doc.pages.find(page => page.id === doc.activePageId)?.content;
  const before = active(previous), after = active(target);
  if (!before || !after) return;
  const old = indexAbsAbi(before), next = indexAbsAbi(after);
  const growth = next.size - old.size;
  if (growth < 1 || growth > MAX_INSERT) return;
  for (const [id, original] of old) {
    const anchor = next.get(id);
    if (!anchor) return;
    const first = anchor.next?.block;
    if (!first || old.has(first.id)) continue;
    if (!plainLink(anchor.next) || !plainLink(original.next)) return;
    let last = first;
    while (last.next && !old.has(last.next.block.id)) {
      if (!plainLink(last.next)) return;
      last = last.next.block;
    }
    if (!plainLink(last.next) || last.next?.block.id !== original.next?.block.id) return;

    // Cut the retained suffix out of a private copy. A matching suffix ID alone
    // does not prove its content, so compare it as part of the restored target.
    const restored = cloneBlocklyJson(target);
    const copied = indexAbsAbi(active(restored));
    const fragment = copied.get(first.id)!;
    const tail = copied.get(last.id)!;
    if (tail.next) copied.get(id)!.next = tail.next;
    else delete copied.get(id)!.next;
    delete tail.next;
    const inserted = indexAbsAbi({ blocks: { blocks: [fragment] } });
    if (inserted.size !== growth) return;
    for (const item of inserted.values()) {
      if (old.has(item.id) || workspace.getBlockById(item.id) || item.extraState !== undefined ||
        item['icons'] || item['collapsed'] || item['disabledReasons'] || item['enabled'] === false ||
        Object.values(item.inputs ?? {}).some(slot => slot.shadow)) return;
    }
    if (canonicalProjectJsonStringify(restored) !== canonicalProjectJsonStringify(previous)) return;
    const parent = workspace.getBlockById(id);
    const suffix = original.next ? workspace.getBlockById(original.next.block.id) : null;
    const link = parent?.nextConnection;
    if (!parent || !link || (original.next && !suffix)) return;
    const intact = () => workspace.getBlockById(id) === parent && parent.type === original.type &&
      !parent.isDisposed() && !parent.isCollapsed() && !parent.isShadow() && isBlocklyBlockActive(parent) &&
      parent.nextConnection === link && !link.getShadowState() && link.targetBlock() === suffix &&
      (!suffix || (workspace.getBlockById(suffix.id) === suffix && !suffix.isShadow() &&
        !suffix.isDisposed() && suffix.previousConnection?.targetConnection === link));
    if (!intact()) return;

    return order => {
      if (!intact() || [...inserted.keys()].some(key => workspace.getBlockById(key))) {
        throw new BlocklyEditError('BLOCKLY_EDIT_STALE', 'The statement insertion point changed before import.');
      }
      // As in the chunk loader, use native parent-before-field loading. After
      // the first mutation an error must go to the transaction's full rollback.
      const group = Blockly.Events.getGroup(), undo = Blockly.Events.getRecordUndo();
      try {
        if (suffix) link.disconnect();
        withNativeStateLoading(Blockly, workspace, fragment, () =>
          Blockly.serialization.blocks.appendInternal(fragment, workspace, { parentConnection: link, recordUndo: false }), order);
        const end = workspace.getBlockById(tail.id);
        if (link.targetBlock()?.id !== first.id || !end || (suffix &&
          (!end.nextConnection || end.nextConnection.isConnected() || !suffix.previousConnection ||
            !end.nextConnection.connect(suffix.previousConnection) || end.getNextBlock() !== suffix))) {
          throw new Error('Blockly did not accept the complete statement insertion.');
        }
        Blockly.renderManagement.triggerQueuedRenders(workspace);
      } finally { Blockly.Events.setGroup(group); Blockly.Events.setRecordUndo(undo); }
    };
  }
}
