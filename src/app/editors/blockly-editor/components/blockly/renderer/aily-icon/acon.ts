import * as Blockly from "blockly";

type BlockSvg = Blockly.BlockSvg;

interface AilyIconState {
  type: 'image' | 'i' | 'svg';
  width: number; // 宽度
  height: number; // 高度
  alt?: string; // 图片alt，仅image类型有效
  src: string; // 图片类型为src，svg类型为path，i类型为icon class
  class?: string; // 扩展类名
  fontSize?: string; // 仅 i类型有效
  color?: string; // 颜色，仅svg、i类型有效
}

export const AILY_ICON_TYPE = new (Blockly.icons.IconType as any)('aily-icon');

const visibleIcons = new WeakSet<BlockSvg>();

/** A mount callback already runs inside viewport.deferView. Nested callbacks
 * would otherwise miss first paint, export and virtualization shutdown. */
export function withVisibleAilyIcon(block: BlockSvg, draw: () => void) {
  visibleIcons.add(block);
  try { draw(); } finally { visibleIcons.delete(block); }
}

export class AilyIcon extends Blockly.icons.Icon {
  static readonly TYPE = AILY_ICON_TYPE;

  // static readonly WEIGHT = -1;

  private cancelDeferredView?: () => void;

  private state: AilyIconState = {
    type: 'i',
    width: 20,
    height: 20,
    src: 'fa-solid fa-bed-pulse',
    alt: '*',
    class: 'inner-icon',
    fontSize: '16px',
    color: 'white',
  };

  constructor(protected override readonly sourceBlock: BlockSvg, state?: Partial<AilyIconState> | string) {
    super(sourceBlock);
    if (state) {
      this.loadState(state);
    }
  }

  override getType(): any {
    return AilyIcon.TYPE;
  }

  // override getWeight(): number {
  //   return AilyIcon.WEIGHT;
  // }

  override getSize(): Blockly.utils.Size {
    return new Blockly.utils.Size(this.state.width, this.state.height);
  }

  // Library icons describe the block; they are not independent controls.
  override canBeFocused(): boolean {
    return false;
  }

  override isClickableInFlyout(_autoClosingFlyout: boolean): boolean {
    return false;
  }

  protected override recomputeAriaContext(): void {
    if (!this.svgRoot) return;
    Blockly.utils.aria.setState(this.svgRoot, Blockly.utils.aria.State.HIDDEN, true);
  }

  override initView(pointerdownListener: (e: PointerEvent) => void): void {
    if (this.svgRoot) return;

    super.initView(pointerdownListener);

    // Hit the block underneath, including through foreignObject font icons.
    // Otherwise Blockly starts an icon gesture, focuses it and uses its
    // default cursor instead of the block's grab/drag interaction.
    this.svgRoot!.style.pointerEvents = 'none';

    const viewport = this.sourceBlock.workspace.getViewportRenderer();
    if (viewport && !visibleIcons.has(this.sourceBlock)) {
      // Decorative contents have an explicit size. Offscreen font/image DOM
      // can wait until first visibility without changing fields or geometry.
      this.cancelDeferredView = viewport.deferView(this.sourceBlock, () => {
        this.cancelDeferredView = undefined;
        this.createIconContent();
        this.applyColour();
      });
    } else {
      this.createIconContent();
    }
  }

  override dispose(): void {
    this.cancelDeferredView?.();
    this.cancelDeferredView = undefined;
    super.dispose();
  }

  /**
   * 创建 icon 的 SVG 内容
   */
  private createIconContent(): void {
    if (!this.svgRoot) return;

    switch (this.state.type) {
      case "image":
        this.createImageIcon();
        break;
      case "svg":
        this.createSvgIcon();
        break;
      case "i":
        this.createFontIcon();
        break;
    }
  }

  /**
   * 创建图片类型的 icon
   */
  private createImageIcon(): void {
    if (!this.svgRoot) return;

    Blockly.utils.dom.createSvgElement(
      Blockly.utils.Svg.IMAGE,
      {
        'class': this.state.class || 'aily-icon-image',
        'width': this.state.width,
        'height': this.state.height,
        'alt': this.state.alt || '*',
      },
      this.svgRoot,
    ).setAttributeNS(
      Blockly.utils.dom.XLINK_NS,
      'xlink:href',
      this.state.src,
    );
  }

  /**
   * 创建 SVG 类型的 icon
   */
  private createSvgIcon(): void {
    if (!this.svgRoot) return;

    const svgElement = Blockly.utils.dom.createSvgElement(
      Blockly.utils.Svg.SVG,
      {
        'class': this.state.class || 'aily-icon-svg',
        'width': this.state.width,
        'height': this.state.height,
        'xmlns': 'http://www.w3.org/2000/svg',
        'viewBox': '0 0 512 512',
        'fill': this.state.color || 'currentColor',
      },
      this.svgRoot,
    );
    svgElement.innerHTML = this.state.src;
  }

  /**
   * 创建字体图标类型的 icon
   */
  private createFontIcon(): void {
    if (!this.svgRoot) return;

    const foreignObject = Blockly.utils.dom.createSvgElement(
      Blockly.utils.Svg.FOREIGNOBJECT,
      {
        'class': this.state.class || 'aily-icon-font',
        'width': this.state.width,
        'height': this.state.height,
        'font-size': this.state.fontSize || '16px',
        'color': this.state.color || 'currentColor',
        'style': 'line-height: 1;',
      },
      this.svgRoot,
    );

    foreignObject.innerHTML = `
      <body xmlns="http://www.w3.org/1999/xhtml">
        <i class="${this.state.src}"></i>
      </body>
    `;
  }

  /**
   * 更新 icon 的颜色
   */
  override applyColour(): void {
    if (!this.svgRoot) return;

    const color = this.sourceBlock.getColour();
    if (this.state.type === 'svg' || this.state.type === 'i') {
      const elements = this.svgRoot.querySelectorAll('[fill], [color], i');
      elements.forEach((el) => {
        if (el instanceof SVGElement && el.hasAttribute('fill')) {
          el.setAttribute('fill', this.state.color || color || 'currentColor');
        } else if (el instanceof HTMLElement) {
          el.style.color = this.state.color || color || 'currentColor';
        }
      });
    }
  }

  /**
   * 加载状态配置
   */
  loadState(state: Partial<AilyIconState> | string): void {
    const next = { ...this.state, ...(typeof state === 'string' ? { src: state } : state) };
    if (!next.color) next.color = 'white';
    // Renderers supply the same icon on every measurement. Unchanged data must
    // not tear down/recreate its DOM; real source/style/size changes still do.
    const keys = Object.keys(next) as Array<keyof AilyIconState>;
    if (keys.length === Object.keys(this.state).length && keys.every(key => next[key] === this.state[key])) return;
    this.state = next;

    if (this.svgRoot && !this.cancelDeferredView) {
      this.svgRoot.innerHTML = '';
      this.createIconContent();
      this.applyColour();
    }
  }

  /**
   * 获取当前状态
   */
  getState(): AilyIconState {
    return { ...this.state };
  }

  /**
   * 设置状态
   */
  setState(state: Partial<AilyIconState> | string): void {
    this.loadState(state);
  }
}

/**
 * 注册 AilyIcon 到 Blockly 的 icon 注册表
 * 这样可以通过 block.addIcon() 或 XML 序列化使用
 */
export function registerAilyIcon(): void {
  if (!Blockly.registry.hasItem(Blockly.registry.Type.ICON, AILY_ICON_TYPE.toString())) {
    Blockly.icons.registry.register(AILY_ICON_TYPE, AilyIcon);
  }
}

/**
 * 为指定的块添加 AilyIcon
 * @param block 要添加 icon 的块
 * @param state icon 的配置状态（可选）
 * @returns 创建的 AilyIcon 实例
 */
export function addAilyIconToBlock(
  block: BlockSvg,
  state?: Partial<AilyIconState> | string
): AilyIcon {
  registerAilyIcon();
  const existingIcon = block.getIcon(AILY_ICON_TYPE);
  if (existingIcon instanceof AilyIcon) {
    if (state) {
      existingIcon.setState(state);
    }
    return existingIcon;
  }

  const icon = new AilyIcon(block, state);
  return block.addIcon(icon);
}

/**
 * 获取指定块类型的 BlockDefinition
 * @param blockType
 */
export function getBlockDefinition(blockType: string): any {
  return getBlockIconDefinitions()?.get(blockType) ?? null;
}

/** Actual host icon inputs; values are icon data, not complete block definitions. */
export function getBlockIconDefinitions(): Map<string, unknown> | undefined {
  return (window as any).__ailyBlockDefinitionsMap;
}
