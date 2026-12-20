import * as Blockly from 'blockly';

const standardFields = new Set<Function>([
  Blockly.FieldLabel, Blockly.FieldLabelSerializable, Blockly.FieldTextInput,
  Blockly.FieldNumber, Blockly.FieldDropdown, Blockly.FieldVariable,
]);

export function hasNativeTextMeasurement(field: Blockly.Field): boolean {
  if (!standardFields.has(field.constructor)) return false;
  const prototype = field.constructor.prototype;
  return field.getSize === prototype.getSize && field.isVisible === prototype.isVisible &&
    field.getText === prototype.getText && (field as any).getText_ === prototype.getText_ &&
    (field as any).render_ === prototype.render_ && (field as any).getDisplayText_ === prototype.getDisplayText_ &&
    (!(field instanceof Blockly.FieldDropdown) || typeof (field as any).selectedOption?.[0] === 'string');
}

interface Measurement {
  content: string;
  className: string;
  size: string;
  weight: string;
  family: string;
}

/** Store font data, never a live CSSStyleDeclaration or a global Blockly cache,
 * across frames. Use the first field in workspace order for each cache key. */
export class BlocklyTextMeasurements {
  private readonly probe = document.createElementNS('http://www.w3.org/2000/svg', 'text');
  private readonly widths = new Map<string, Measurement>();
  private readonly byBlock = new Map<Blockly.BlockSvg, Measurement[]>();

  *collect(blocks: readonly Blockly.BlockSvg[]): Generator<void> {
    const fields: Array<{ block: Blockly.BlockSvg; field: Blockly.Field; text: SVGTextElement }> = [];
    let count = 0;
    for (const block of blocks) {
      for (const input of block.inputList) for (const field of input.fieldRow) {
        if (!hasNativeTextMeasurement(field) || !field.isVisible()) continue;
        const text = (field as any).textElement_ as SVGTextElement | null;
        if (!text) continue;
        // renderSelectedText adds this class. Batch the writes before any reads.
        if (field instanceof Blockly.FieldDropdown) text.classList.add('blocklyDropdownText');
        fields.push({ block, field, text });
      }
      if (++count % 64 === 0) yield;
    }
    for (const { block, field, text } of fields) {
      if (block.isDisposed() || field.getSourceBlock() !== block) continue;
      const display = (field as any).getDisplayText_() as string;
      const arrow = field instanceof Blockly.FieldDropdown ? (field as any).arrow?.textContent || '' : '';
      const content = block.RTL ? arrow + display : display + arrow;
      const className = text.getAttribute('class') || '';
      const key = content + '\n' + className;
      let measurement = this.widths.get(key);
      if (!measurement) {
        const style = getComputedStyle(text);
        measurement = { content, className, size: style.fontSize, weight: style.fontWeight, family: style.fontFamily };
        this.widths.set(key, measurement);
      }
      const group = this.byBlock.get(block);
      if (group) group.push(measurement);
      else this.byBlock.set(block, [measurement]);
      if (++count % 64 === 0) yield;
    }
  }

  /** Call only inside a synchronous startTextWidthCache / stopTextWidthCache pair. */
  prime(block?: Blockly.BlockSvg): void {
    for (const measurement of block ? this.byBlock.get(block) ?? [] : this.widths.values()) {
      this.probe.textContent = measurement.content;
      this.probe.setAttribute('class', measurement.className);
      Blockly.utils.dom.getFastTextWidthWithSizeString(this.probe, measurement.size, measurement.weight, measurement.family);
    }
  }
}

export function primeBlocklyTextWidths(workspace: Blockly.WorkspaceSvg): void {
  const measurements = new BlocklyTextMeasurements();
  for (const _ of measurements.collect(workspace.getAllBlocks(false))) { /* synchronous load */ }
  measurements.prime();
}
