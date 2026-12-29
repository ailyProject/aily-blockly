import { CommonModule } from '@angular/common';
import { Component, ElementRef, EventEmitter, Input, Output, ViewChild, inject } from '@angular/core';
import { TranslateModule } from '@ngx-translate/core';
import { CdkMenuModule } from '@angular/cdk/menu';
import { BlocklyService } from '../../../../services/blockly.service';
import { BlocklyFunctionViewState, emptyBlocklyFunctionView } from '../../../../utils/blockly-function-view';

@Component({
  selector: 'app-blockly-workspace',
  imports: [
    CommonModule,
    TranslateModule,
    CdkMenuModule,
  ],
  templateUrl: './blockly-workspace.component.html',
  styleUrl: './blockly-workspace.component.scss',
})
export class BlocklyWorkspaceComponent {
  readonly missingLibraryProjectPreview$ = inject(BlocklyService).missingLibraryProjectPreview$;
  @Input() aiWriting = false;
  @Input() showSpinOverlay = false;
  @Input() isFadingOut = false;
  @Input() functionView: BlocklyFunctionViewState = emptyBlocklyFunctionView();
  @Input() functionViewDisabled = false;
  // Let CDK close the menu and restore its trigger before the editor moves
  // focus into the chosen workspace, so refresh/shortcuts are not left paused.
  @Output() functionSelected = new EventEmitter<string>(true);

  @ViewChild('blocklyDiv', { static: true }) blocklyDiv!: ElementRef<HTMLDivElement>;

  get blocklyHostElement(): HTMLDivElement {
    return this.blocklyDiv.nativeElement;
  }

  updateHoverScroll(viewport: HTMLElement, content: HTMLElement): void {
    // Match MenuComponent: 28 px/s, at least 1.2 s, with a 0.35 s CSS delay.
    const distance = Math.max(0, content.scrollWidth - viewport.clientWidth);
    viewport.classList.toggle('is-overflowing', distance > 0);
    content.style.setProperty('--hover-scroll-distance', `${distance}px`);
    content.style.setProperty('--hover-scroll-duration', `${Math.max(1.2, distance / 28).toFixed(2)}s`);
  }

  onMenuItemFocus(viewport: HTMLElement, content: HTMLElement): void {
    // CDK focuses before the connected overlay finishes positioning. Ensure
    // the focused row is fully visible once the menu has its final geometry.
    requestAnimationFrame(() => {
      if (!viewport.isConnected) return;
      this.updateHoverScroll(viewport, content);
      const row = viewport.parentElement!, menu = row.parentElement!;
      const hovered = menu.querySelector('.function-view__item:hover');
      if (document.activeElement !== row || (hovered && hovered !== row)) return;
      const bounds = menu.getBoundingClientRect(), item = row.getBoundingClientRect();
      if (item.top < bounds.top + 5) menu.scrollTop += item.top - bounds.top - 5;
      else if (item.bottom > bounds.bottom - 5) menu.scrollTop += item.bottom - bounds.bottom + 5;
    });
  }

  get selectedFunction() {
    return this.functionView.options.find(item => item.id === this.functionView.scopeId);
  }
}
