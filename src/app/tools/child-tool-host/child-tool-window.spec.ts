import { Subject } from 'rxjs';
import { getChildToolConfigs, replaceChildToolConfigs, type ChildToolConfig } from '../../configs/tool.config';
import { ChildToolHostComponent } from './child-tool-host.component';

describe('Child tool window lifecycle', () => {
  const id = 'sample-tool';
  let previousConfigs: ChildToolConfig[];
  let previousWindow: any;
  let close: jasmine.Spy;
  let host: any;

  beforeEach(() => {
    previousConfigs = Object.values(getChildToolConfigs());
    replaceChildToolConfigs([]);
    previousWindow = window['iWindow'];
    close = jasmine.createSpy('close');
    window['iWindow'] = { close };
    host = Object.assign(Object.create(ChildToolHostComponent.prototype), {
      initialized: true,
      router: { url: `/child-tool/${id}?surface=inspect&launch=%7B%7D` },
      route: { snapshot: { paramMap: { get: () => id } } },
      subappManager: { state: { apps: [] }, initialize: async () => {} },
      uiService: { completeToolClose: jasmine.createSpy('completeToolClose') },
      reportSubappFailure: jasmine.createSpy('reportSubappFailure'),
      log: () => {}, logError: () => {},
      refreshAiOperationNotice: () => {},
    });
  });

  afterEach(() => {
    window['iWindow'] = previousWindow;
    replaceChildToolConfigs(previousConfigs);
  });

  it('mounts the window during catalog loading and ignores completion after close', async () => {
    let finish!: () => void;
    host.subappManager.initialize = () => new Promise<void>(resolve => finish = resolve);
    const pending = host.initTool();
    expect(host.isStandalone).toBeTrue();
    expect(host.isLoading).toBeTrue();
    expect((await host.close()).mode).toBe('window');
    expect(close).toHaveBeenCalledTimes(1);
    finish();
    await pending;
    expect(host.reportSubappFailure).not.toHaveBeenCalled();
  });

  it('keeps a failed initialization closable', async () => {
    host.subappManager.initialize = async () => { throw new Error('Catalog unavailable'); };
    await host.initTool();
    expect(host.isStandalone).toBeTrue();
    expect(host.isLoading).toBeFalse();
    expect(host.errorMessage).toBe('Catalog unavailable');
    expect(host.canReloadChildUi).toBeTrue();
    await host.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('re-reads a missing registration without restarting the shared process', async () => {
    await host.initTool();
    expect(host.hostStatus).toBe('error');
    expect(host.isStandalone).toBeTrue();
    expect(host.canReloadChildUi).toBeTrue();
    host.subappManager.refresh = async () => replaceChildToolConfigs([{ id, titleKey: id, namespace: id }]);
    host.processService = {
      observeRuntime: () => new Subject(),
      acquire: jasmine.createSpy('acquire').and.resolveTo({ url: 'http://localhost/' }),
      restart: jasmine.createSpy('restart'),
    };
    host.registerHostController = () => {};
    host.initializeStandaloneProjectContext = host.initializeStandaloneAuthContext = async () => {};
    host.toolI18n = { load: async () => {} };
    host.destroyPenpalConnection = () => {};
    host.buildChildToolUrl = (url: string) => url;
    host.sanitizer = { bypassSecurityTrustResourceUrl: (url: string) => url };
    host.operationFailures = { resolve: () => {} };
    await host.reloadChildUi();
    expect(host.processService.acquire).toHaveBeenCalledTimes(1);
    expect(host.processService.restart).not.toHaveBeenCalled();
    expect(host.hostStatus).toBe('ready');
  });

  it('releases a process acquired after the window was closed', async () => {
    host.currentUrl = host.router.url;
    host.resolvedToolId = id;
    host.config = { id };
    host.destroyPenpalConnection = () => {};
    let finish!: () => void;
    host.processService = {
      acquire: () => new Promise<void>(resolve => finish = resolve),
      release: jasmine.createSpy('release').and.resolveTo(undefined),
    };
    const pending = host.startServer(false);
    await host.close();
    finish();
    await pending;
    expect(host.processService.release).toHaveBeenCalledOnceWith(id);
    expect(host.acquired).toBeFalsy();
    expect(host.iframeSrc).toBeFalsy();
  });

  it('preserves the close guard of a busy child and permits a later close', async () => {
    host.currentUrl = host.router.url;
    host.resolvedToolId = id;
    host.message = { warning: jasmine.createSpy('warning') };
    host.createHostContext = () => ({});
    host.remoteApi = { beforeClose: jasmine.createSpy('beforeClose')
      .and.returnValues({ canClose: false, message: 'Busy' }, { canClose: true }) };
    expect((await host.close()).ok).toBeFalse();
    expect(close).not.toHaveBeenCalled();
    expect(host.message.warning).toHaveBeenCalledWith('Busy');
    expect((await host.close()).ok).toBeTrue();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the embedded panel by input id when no config was resolved', async () => {
    host.router.url = '/main/guide';
    host.toolId = id;
    await host.initTool();
    expect(host.isStandalone).toBeFalse();
    expect((await host.close()).mode).toBe('embedded');
    expect(host.uiService.completeToolClose).toHaveBeenCalledWith(id);
    expect(close).not.toHaveBeenCalled();
  });
});
