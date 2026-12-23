import * as Blockly from 'blockly';
import { canonicalProjectJsonStringify, cloneBlocklyJson } from '@domain/project/project-document/public-api';
import { indexAbsAbi } from '../../../integrations/blockly/abs/abs-abi-index';
import { isBlocklyBlockActive } from './blockly-block-activity';
import type { BlocklyProjectDocument } from './blockly-project-model';
import { BlocklyEditError } from './blockly-workspace-edit-lease';

/** Only literal blocks with the native field implementation have no dependent
 * model/shape changes. A validator, per-instance override or subclass must go
 * through the full native loader and its field dependency protocol. */
export function nativeLiteral(block: Blockly.Block, name: string, value: unknown): Blockly.Field | undefined {
  if (block.isDisposed() || block.isShadow() || !isBlocklyBlockActive(block) ||
    block.isCollapsed() || block.loadExtraState || block.saveExtraState) return;
  const field = block.getField(name);
  const prototype = name === 'NUM' ? Blockly.FieldNumber.prototype : Blockly.FieldTextInput.prototype;
  if (!field || Object.getPrototypeOf(field) !== prototype) return;
  for (const key of ['getValue', 'setValue', 'saveState', 'loadState', 'getValidator', 'doClassValidation_',
    'doValueUpdate_', 'doValueInvalid_', 'forceRerender']) {
    if (Reflect.get(field, key) !== Reflect.get(prototype, key)) return;
  }
  if (field.getValidator() || field.getSourceBlock() !== block || field.getValue() !== value) return;
  return field;
}

/** Prove that editing only active-page numeric/text literals reproduces the
 * complete target. Never write into the caller's checkpoint or desired state.
 * The caller retains its edit lease, native readback, journal and rollback. */
export function prepareBlocklyLiteralUpdate(workspace: Blockly.WorkspaceSvg, previous: BlocklyProjectDocument,
  target: BlocklyProjectDocument): (() => void) | undefined {
  if (previous.activePageId !== target.activePageId) return;
  const trial = cloneBlocklyJson(previous);
  const active = (document: BlocklyProjectDocument) => document.pages.find(page => page.id === document.activePageId)?.content;
  const before = active(trial), after = active(target);
  if (!before || !after) return;
  const originals = indexAbsAbi(before);
  const changes: Array<() => void> = [];
  for (const [id, state] of indexAbsAbi(after)) {
    const name = state.type === 'math_number' ? 'NUM' : state.type === 'text' ? 'TEXT' : undefined;
    if (!name) continue;
    const original = originals.get(id);
    const from = original?.fields?.[name], to = state.fields?.[name];
    if (from === to) continue;
    if (!original?.fields || original.type !== state.type ||
      (name === 'NUM' ? !Number.isFinite(from) || !Number.isFinite(to) : typeof from !== 'string' || typeof to !== 'string')) return;
    const block = workspace.getBlockById(id);
    if (!block || block.type !== state.type) return;
    const field = nativeLiteral(block, name, from);
    if (!field) return;
    original.fields[name] = to;
    changes.push(() => {
      if (workspace.getBlockById(id) !== block || nativeLiteral(block, name, from) !== field) {
        throw new BlocklyEditError('BLOCKLY_EDIT_STALE', 'The literal field changed before import.');
      }
      field.setValue(to, false);
      if (field.getValue() !== to) throw new Error('Blockly rejected the imported literal.');
    });
  }
  if (!changes.length || canonicalProjectJsonStringify(trial) !== canonicalProjectJsonStringify(target)) return;
  return () => {
    for (const apply of changes) apply();
    Blockly.renderManagement.triggerQueuedRenders(workspace);
  };
}
