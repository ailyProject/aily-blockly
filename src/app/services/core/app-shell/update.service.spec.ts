import { fakeAsync, tick } from '@angular/core/testing';
import { EMPTY, Subject } from 'rxjs';
import { ConfigService } from '../preferences/config.service';
import { UpdateService } from './update.service';

describe('Application Beta updates', () => {
  let previous: any;
  let updater: any;
  let config: ConfigService;
  let service: UpdateService;
  let notify: (status: any) => void;

  beforeEach(() => {
    previous = { updater: window['updater'], builder: window['builder'] };
    updater = {
      onUpdateStatus: (callback: typeof notify) => { notify = callback; },
      checkForUpdates: jasmine.createSpy('stable'),
      checkForBetaUpdates: jasmine.createSpy('preview').and.resolveTo({ status: 'available', version: '2.0.0-beta.1' }),
      checkStableRollback: jasmine.createSpy('rollback').and.resolveTo({ status: 'available', version: '1.0.0' }),
      downloadUpdate: jasmine.createSpy('download'),
      prepareStableSubapps: jasmine.createSpy('prepare').and.resolveTo(),
      quitAndInstall: jasmine.createSpy('install').and.resolveTo(),
    };
    Object.assign(window, { updater, builder: undefined });
    const auth = { isLoggedIn$: EMPTY, getAuthInitializationState: () => 'signed_in' };
    config = new ConfigService({} as any, {} as any, auth as any);
    service = new UpdateService(
      { isElectron: true } as any,
      { create: () => ({ afterClose: new Subject<void>() }) } as any,
      config, {} as any, { openWindowPathList: [] } as any,
      { prepareAllForApplicationUpdate: async () => ({ ok: true }) } as any,
      {} as any, {} as any,
      { collectActiveChildAppIds: () => [], prepareRegisteredWork: async () => {} } as any,
      auth as any,
    );
  });

  afterEach(() => { Object.assign(window, previous); });

  for (const product of ['coder', 'blockly'] as const) {
    const other = product === 'coder' ? 'blockly' : 'coder';

    it(`checks the ${product} Beta channel at startup even with ${other} disabled`, fakeAsync(() => {
      (config as any).runtimeBuildProduct = product;
      config.data = { [product]: { betaUpdates: true }, [other]: { betaUpdates: false } };
      service.init();
      tick(5000);
      expect(updater.checkForBetaUpdates).toHaveBeenCalledTimes(1);
      expect(updater.checkForUpdates).not.toHaveBeenCalled();
      service.downloadUpdate();
      expect(updater.downloadUpdate).toHaveBeenCalledOnceWith('2.0.0-beta.1', undefined);
    }));

    it(`checks stable and rolls back ${product} while ${other} remains enabled`, fakeAsync(() => {
      (config as any).runtimeBuildProduct = product;
      config.data = { [product]: { betaUpdates: false }, [other]: { betaUpdates: true } };
      service.init();
      tick(5000);
      expect(updater.checkForBetaUpdates).not.toHaveBeenCalled();
      expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
      void service.rollbackToStable();
      tick();
      expect(updater.downloadUpdate).toHaveBeenCalledOnceWith(undefined, '1.0.0');
      notify({ status: 'downloaded', rollback: true, info: { version: '1.0.0' } });
      tick();
      expect(updater.prepareStableSubapps).toHaveBeenCalledBefore(updater.quitAndInstall);
      expect(updater.quitAndInstall).toHaveBeenCalledTimes(1);
      expect(config.data[other].betaUpdates).toBeTrue();
    }));
  }
});
