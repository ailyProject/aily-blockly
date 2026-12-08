import { HeaderComponent } from './header.component';
import { GuideComponent } from '../../../pages/guide/guide.component';

describe('Built-in project-square entry wiring', () => {
  let header: any;

  beforeEach(() => {
    header = Object.create(HeaderComponent.prototype);
    header.configService = { isCoderProduct: () => false };
    header.router = { navigate: jasmine.createSpy('navigate').and.resolveTo(true) };
    header.electronService = { openNewInStance: jasmine.createSpy('openNewInStance') };
  });

  it('opens the built-in project square in the current window from the guide and an empty main window', async () => {
    spyOn(header, 'isLoaded').and.returnValue(false);
    await header.process({ action: 'example-open' });
    const guide = Object.create(GuideComponent.prototype);
    guide.router = header.router;
    guide.process({ action: 'playground-open' });
    guide.gotoPlayground();

    expect(header.router.navigate.calls.allArgs()).toEqual([
      [['/main/playground']], [['/main/playground']], [['/main/playground']],
    ]);
    expect(header.electronService.openNewInStance).not.toHaveBeenCalled();
  });

  it('opens the built-in project square in a new instance when a project is already loaded', async () => {
    spyOn(header, 'isLoaded').and.returnValue(true);
    await header.process({ action: 'example-open' });

    expect(header.electronService.openNewInStance).toHaveBeenCalledOnceWith('/main/playground');
    expect(header.router.navigate).not.toHaveBeenCalled();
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
