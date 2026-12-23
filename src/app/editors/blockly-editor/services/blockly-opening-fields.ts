import * as Blockly from 'blockly';
import { collectProjectBlocks } from '@domain/project/project-data/public-api';
import { nativeLiteral } from './blockly-literal-update';

interface Edit {
  block: Blockly.BlockSvg;
  name: string;
  field: Blockly.Field;
  original: unknown;
  value: unknown;
}

/** The opening lease still owns the graph. Only native literals on completed
 * roots can change, through their normal Blockly field editor. Their live
 * values never have to be reset, even for the clean-state acknowledgement. */
export class BlocklyOpeningFields {
  private readonly targets = new Map<Element, Edit>();
  private readonly edited = new Map<string, Edit>();
  private readonly closed: Array<{ edit: Edit; from: unknown; to: unknown }> = [];
  private readonly listeners = new AbortController();
  private root?: Element;
  private current?: { input: HTMLInputElement; edit: Edit; from: unknown };
  private muted = false;

  constructor(private readonly check: () => void, private readonly onReady?: () => void) {}

  get changed(): boolean {
    return [...this.edited.values()].some(edit => edit.original !== edit.value);
  }

  mount(workspace: Blockly.WorkspaceSvg, roots: readonly Blockly.BlockSvg[]): boolean {
    this.check();
    for (const root of roots) {
      for (const block of root.getDescendants(false)) {
        const name = block.type === 'math_number' ? 'NUM' : block.type === 'text' ? 'TEXT' : undefined;
        if (!name || !block.getSvgRoot().isConnected) continue;
        const value = block.getFieldValue(name);
        const field = nativeLiteral(block, name, value);
        const target = field?.getSvgRoot();
        if (!field || !target?.isConnected || !field.isCurrentlyEditable() || !field.isVisible()) continue;
        this.targets.set(target, { block, name, field, original: value, value });
      }
    }
    if (!this.targets.size) return false;
    this.root = workspace.getInjectionDiv();
    this.root.setAttribute('data-blockly-opening-edit', 'true');
    this.onReady?.();
    return true;
  }

  ownsInput(event: Event): boolean {
    return !!this.current && event.target === this.current.input && this.current.input.isConnected;
  }

  private verify(edit: Edit) {
    const { block, name, field, value } = edit;
    if (block.workspace.getBlockById(block.id) !== block || nativeLiteral(block, name, value) !== field) {
      throw new Error('The opening field changed outside the active editor.');
    }
  }

  /** Called from the capture fence. Never forward a pointer to Blockly's
   * gesture manager while another stack still has incomplete connections. */
  pointer(event: PointerEvent): void {
    if (!this.root || event.button !== 0 || event.isPrimary === false) return;
    this.check();
    if (this.current) {
      Blockly.WidgetDiv.hideIfOwner(this.current.edit.field);
      this.recordClosedInput();
    }
    let target = event.target as Element | null;
    while (target && target !== this.root && !this.targets.has(target)) target = target.parentElement;
    const edit = target && this.targets.get(target);
    if (!edit) return;
    this.verify(edit);
    const { field, block } = edit;
    // The native loader already suppresses change events. Keep that scope
    // through the last readback if editing starts, then publish the closed
    // edits exactly once, after the clean undo head has been recorded.
    if (!this.muted) { Blockly.Events.disable(); this.muted = true; }
    field.showEditor();
    const input = Blockly.WidgetDiv.getDiv()?.querySelector<HTMLInputElement>('.blocklyHtmlInput');
    if (!input) return;
    this.current = { input, edit, from: edit.value };
    const remember = () => {
      if (this.current?.input !== input) return;
      edit.value = field.getValue();
      this.edited.set(block.id, edit);
      // The background render batch suspends queued renders. Measure just
      // this changed native field so its live SVG text updates immediately.
      field.getSize();
    };
    const signal = this.listeners.signal;
    // Native handlers run first, including number parsing and Escape rollback.
    input.addEventListener('input', remember, { signal });
    input.addEventListener('keydown', key => {
      if (key.key === 'Escape') remember();
    }, { signal });
    input.addEventListener('keydown', key => {
      if (key.key === 'Tab') {
        key.preventDefault();
        key.stopImmediatePropagation();
        Blockly.WidgetDiv.hideIfOwner(field);
      }
    }, { capture: true, signal });
  }

  /** Only the lease owner's fresh serialization is compared to the saved
   * baseline. Refuse to hide a changed instance, unexpected value or missing
   * field. All connection, identity and remaining field checks still apply. */
  readBaseline(snapshot: any): void {
    if (!this.edited.size) return;
    this.check();
    const pending = new Map(this.edited);
    for (const { state } of collectProjectBlocks(snapshot)) {
      const edit = pending.get(state['id'] as string);
      if (!edit) continue;
      this.verify(edit);
      const fields = state['fields'] as Record<string, unknown> | undefined;
      if (state['type'] !== edit.block.type || !fields || fields[edit.name] !== edit.value) {
        throw new Error('Cannot verify the opening field in the native document.');
      }
      fields[edit.name] = edit.original;
      pending.delete(edit.block.id);
    }
    if (pending.size) throw new Error('An opening field was removed before verification.');
  }

  private recordClosedInput(): void {
    if (!this.current || this.current.input.isConnected) return;
    const { edit, from } = this.current;
    if (edit.value !== from) this.closed.push({ edit, from, to: edit.value });
    this.current = undefined;
  }

  commit(): void {
    this.check();
    for (const edit of this.edited.values()) this.verify(edit);
    this.recordClosedInput();
    this.finish();
    // A still-open field retains focus, its group and native Enter/Escape
    // semantics. Closed inputs must each remain independently undoable,
    // including successive edits of the very same field.
    const group = Blockly.Events.getGroup();
    try {
      for (const { edit, from, to } of this.closed) {
        Blockly.Events.setGroup(true);
        Blockly.Events.fire(new Blockly.Events.BlockChange(edit.block, 'field', edit.name, from, to));
      }
    } finally { Blockly.Events.setGroup(group); }
    this.closed.length = 0;
    this.edited.clear();
    this.current = undefined;
  }

  dispose(): void {
    try {
      if (this.current) Blockly.WidgetDiv.hideIfOwner(this.current.edit.field);
    } finally { this.finish(); }
  }

  private finish(): void {
    this.listeners.abort();
    this.root?.removeAttribute('data-blockly-opening-edit');
    this.root = undefined;
    this.targets.clear();
    if (this.muted) { this.muted = false; Blockly.Events.enable(); }
  }
}
