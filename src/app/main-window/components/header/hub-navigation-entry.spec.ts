import { HeaderComponent } from './header.component';
import { GuideComponent } from '../../../pages/guide/guide.component';

describe('Hub project-square entry wiring', () => {
  it('routes both desktop menus and the guide button through Hub account navigation', async () => {
    const hub = { open: jasmine.createSpy('open').and.resolveTo() };
    const header = Object.create(HeaderComponent.prototype);
    header.configService = { isCoderProduct: () => false };
    header.hubNavigation = hub;
    await header.process({ action: 'example-open' });
    const guide = Object.create(GuideComponent.prototype);
    guide.hubNavigation = hub;
    guide.process({ action: 'playground-open' });
    guide.gotoPlayground();
    expect(hub.open.calls.allArgs()).toEqual([['/projects'], ['/projects'], ['/projects']]);
  });
});

describe('Guide Project Hub homepage link', () => {
  it('opens the configured homepage in the desktop browser after initialization', async () => {
    const guide = Object.create(GuideComponent.prototype);
    const homepage = 'https://hub.yiyu.pro/';
    guide.configService = {
      init: jasmine.createSpy('init').and.resolveTo(),
      getApplicationName: () => 'aily blockly',
      getOfficialHubHomeUrl: jasmine.createSpy('getOfficialHubHomeUrl').and.returnValue(homepage),
    };
    guide.electronService = { openUrl: jasmine.createSpy('openUrl'), setTitle: () => {} };
    spyOn(guide, 'loadSponsors');
    spyOn(guide, 'checkFirstLaunch');

    await guide.ngOnInit();
    const event = new MouseEvent('click', { cancelable: true });
    guide.openHubHome(event);

    expect(guide.hubHomeUrl).toBe(homepage);
    expect(event.defaultPrevented).toBeTrue();
    expect(guide.electronService.openUrl).toHaveBeenCalledOnceWith(homepage);
  });
});
