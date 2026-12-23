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

function displayText(field: Blockly.Field, block: Blockly.BlockSvg): string {
  const display = (field as any).getDisplayText_() as string;
  const arrow = field instanceof Blockly.FieldDropdown ? (field as any).arrow?.textContent || '' : '';
  return block.RTL ? arrow + display : display + arrow;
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

  *collect(blocks: readonly Blockly.BlockSvg[], staging?: {
    defer: (block: Blockly.BlockSvg) => void;
    mount: () => void;
  }): Generator<void> {
    const samples = new Map<Measurement, SVGTextElement>();
    let count = 0;
    for (const block of blocks) {
      let sample = false;
      for (const input of block.inputList) for (const field of input.fieldRow) {
        if (!hasNativeTextMeasurement(field) || !field.isVisible()) continue;
        const text = (field as any).textElement_ as SVGTextElement | null;
        if (!text) continue;
        // renderSelectedText adds this class. Batch the writes before any reads.
        if (field instanceof Blockly.FieldDropdown) text.classList.add('blocklyDropdownText');
        const content = displayText(field, block);
        const className = text.getAttribute('class') || '';
        const key = content + '\n' + className;
        let measurement = this.widths.get(key);
        if (!measurement) {
          measurement = { content, className, size: '', weight: '', family: '' };
          this.widths.set(key, measurement);
          samples.set(measurement, text);
          sample = true;
        }
        const group = this.byBlock.get(block);
        if (group) group.push(measurement);
        else this.byBlock.set(block, [measurement]);
      }
      if (!sample) staging?.defer(block);
      if (++count % 64 === 0) yield;
    }
    staging?.mount();
    for (const [measurement, text] of samples) {
      if (!text.isConnected) continue;
      const style = getComputedStyle(text);
      measurement.size = style.fontSize;
      measurement.weight = style.fontWeight;
      measurement.family = style.fontFamily;
      if (++count % 64 === 0) yield;
    }
  }

  /** A field may have changed while the loader yielded. Never read a
   * disconnected text node's style on a cache miss. */
  covers(block: Blockly.BlockSvg): boolean {
    const group = this.byBlock.get(block);
    let i = 0;
    for (const input of block.inputList) for (const field of input.fieldRow) {
      const measurement = group?.[i++];
      const text = (field as any).textElement_ as SVGTextElement | null;
      if (!measurement?.size || !text || measurement.className !== (text.getAttribute('class') || '') ||
          measurement.content !== displayText(field, block)) return false;
    }
    return true;
  }

  /** Call only inside a synchronous startTextWidthCache / stopTextWidthCache pair. */
  prime(block?: Blockly.BlockSvg): void {
    for (const measurement of block ? this.byBlock.get(block) ?? [] : this.widths.values()) {
      if (!measurement.size) continue;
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
