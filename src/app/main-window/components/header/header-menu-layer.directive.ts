import { AfterViewInit, DestroyRef, Directive, ElementRef, inject, input } from '@angular/core';
import { MenuComponent } from '../../../components/menu/menu.component';

@Directive({ selector: 'app-menu[appHeaderMenuLayer]' })
export class HeaderMenuLayerDirective implements AfterViewInit {
  readonly appHeaderMenuLayer = input.required<boolean>();

  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject(ElementRef<HTMLElement>).nativeElement;
  private readonly menu = inject(MenuComponent);

  private readonly dismissOnEscape = (event: KeyboardEvent) => {
    if (event.key === 'Escape') this.menu.closeMenu();
  };

  ngAfterViewInit(): void {
    if (!this.appHeaderMenuLayer()) return;

    const popup = window.open('about:blank', 'aily-header-menu', 'popup');

    if (!popup) throw new Error('无法打开菜单弹层');

    const page = popup.document;
    const base = page.createElement('base');

    base.href = document.baseURI;
    page.head.append(base);
    page.documentElement.dataset['theme'] = document.documentElement.dataset['theme'];

    document.head.querySelectorAll('style, link[rel="stylesheet"]').forEach(style => {
      page.head.append(style.cloneNode(true));
    });

    page.body.style.setProperty('background', 'transparent', 'important');
    page.body.append(this.host);

    page.addEventListener('click', this.menu.handleDocumentClick);
    page.addEventListener('contextmenu', this.menu.handleDocumentClick);
    page.addEventListener('keydown', this.dismissOnEscape);
    document.addEventListener('keydown', this.dismissOnEscape);

    this.destroyRef.onDestroy(() => {
      document.removeEventListener('keydown', this.dismissOnEscape);
      window['ipcRenderer'].send('dismiss-header-menu');
    });
  }
}
