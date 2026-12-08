import { HeaderComponent } from './header.component';
import { SerialUploadConflictError } from '@domain/device/public-api';

describe('Header compile readiness', () => {
  let header: any;

  beforeEach(() => {
    header = Object.create(HeaderComponent.prototype);
    header.projectService = {
      currentProjectPath: '/projects/current',
      isProjectOpening: true,
      getProjectMode: jasmine.createSpy('mode').and.returnValue('blockly'),
      getProjectDependencyBlockMessage: jasmine.createSpy('dependencyBlock').and.returnValue(undefined),
      ensureCoderBoardSelected: jasmine.createSpy('selectBoard').and.resolveTo(true),
    };
    header.builderService = { build: jasmine.createSpy('build').and.resolveTo({ state: 'done' }) };
    header.translate = { instant: (key: string) => key };
    header.message = { info: jasmine.createSpy('info') };
    header.connectorState = { running: false };
    header.configService = { isCoderProduct: jasmine.createSpy('isCoderProduct').and.returnValue(false) };
    header.coderRuntime = { canJoinCloudDependencyPreparation: jasmine.createSpy('canJoin').and.returnValue(false) };
    header.uploaderService = { requiresLocalPort: jasmine.createSpy('requiresPort').and.returnValue(true),
      upload: jasmine.createSpy('upload').and.resolveTo({ state: 'done' }) };
    header.serialService = { currentPort: null };
  });

  it('does not dispatch while Blockly is loading and can compile once loading finishes', async () => {
    const item = { action: 'compile', state: 'default' };
    await header.process(item, null, 'manual');
    expect(header.builderService.build).not.toHaveBeenCalled();
    expect(item.state).toBe('default');
    expect(header.message.info).toHaveBeenCalledOnceWith('MAIN_WINDOW.PROJECT_LOADING');

    header.projectService.isProjectOpening = false;
    await header.process(item, null, 'manual');
    expect(header.builderService.build).toHaveBeenCalledOnceWith(undefined, { source: 'manual' });
    expect(item.state).toBe('done');
  });

  it('keeps duplicate clicks blocked while a build is pending', async () => {
    header.projectService.isProjectOpening = false;
    let finish!: (result: { state: string }) => void;
    const build = new Promise(resolve => { finish = resolve; });
    header.builderService.build.and.returnValue(build);
    const item = { action: 'compile', state: 'default' };
    await header.process(item);
    await header.process(item);
    expect(item.state).toBe('doing');
    expect(header.builderService.build).toHaveBeenCalledTimes(1);
    finish({ state: 'done' });
    await build;
    expect(item.state).toBe('done');
  });

  it('preserves the Coder build path during project activation', async () => {
    header.projectService.getProjectMode.and.returnValue('coder');
    await header.process({ action: 'compile', state: 'default' });
    expect(header.builderService.build).toHaveBeenCalledTimes(1);
    expect(header.message.info).not.toHaveBeenCalled();
  });

  for (const action of ['compile', 'play', 'upload']) {
    it(`requests a board before dependency or serial-port checks for Coder ${action}`, async () => {
      header.configService.isCoderProduct.and.returnValue(true);
      header.projectService.ensureCoderBoardSelected.and.resolveTo(false);
      const item = { action, state: 'default' };
      await header.process(item, null, 'manual');
      expect(header.projectService.ensureCoderBoardSelected).toHaveBeenCalledTimes(1);
      expect(header.projectService.getProjectDependencyBlockMessage).not.toHaveBeenCalled();
      expect(header.builderService.build).not.toHaveBeenCalled();
      expect(header.uploaderService.requiresLocalPort).not.toHaveBeenCalled();
      expect(header.uploaderService.upload).not.toHaveBeenCalled();
      expect(item.state).toBe('default');
    });
  }

  it('admits a Coder compile, but keeps Play and Upload blocked, during joinable cloud preparation', async () => {
    header.configService.isCoderProduct.and.returnValue(true);
    header.projectService.getProjectMode.and.returnValue('coder');
    header.projectService.getProjectDependencyBlockMessage.and.returnValue('installing');
    header.coderRuntime.canJoinCloudDependencyPreparation.and.returnValue(true);

    const compile = { action: 'compile', state: 'default' };
    expect(header.dependencyBlockMessage(compile)).toBeUndefined();
    await header.process(compile, null, 'manual');
    await header.process({ action: 'play', state: 'default' }, null, 'manual');
    await header.process({ action: 'upload', state: 'default' }, null, 'manual');

    expect(header.builderService.build).toHaveBeenCalledOnceWith(undefined, { source: 'manual' });
    expect(header.uploaderService.upload).not.toHaveBeenCalled();
    expect(header.message.info).toHaveBeenCalledTimes(2);
    expect(header.message.info).toHaveBeenCalledWith('installing');
  });

  it('does not request a board from Blockly compilation', async () => {
    header.projectService.isProjectOpening = false;
    await header.process({ action: 'compile', state: 'default' });
    expect(header.projectService.ensureCoderBoardSelected).not.toHaveBeenCalled();
    expect(header.builderService.build).toHaveBeenCalledTimes(1);
  });

  for (const action of ['compile', 'play', 'upload']) {
    it(`blocks ${action} during dependency installation and after failure`, async () => {
      header.configService.isCoderProduct.and.returnValue(true);
      header.projectService.getProjectMode.and.returnValue('coder');
      const item = { action, state: 'default' };
      for (const reason of ['installing', 'retry required']) {
        header.projectService.getProjectDependencyBlockMessage.and.returnValue(reason);
        await header.process(item);
        expect(header.message.info).toHaveBeenCalledWith(reason);
        expect(header.builderService.build).not.toHaveBeenCalled();
        expect(item.state).toBe('default');
      }
    });
  }

  it('does not apply Coder dependency blocking to Blockly software even when opening a Coder project', async () => {
    header.projectService.getProjectMode.and.returnValue('coder');
    header.projectService.getProjectDependencyBlockMessage.and.returnValue('retry required');
    for (const action of ['compile', 'play', 'upload']) {
      expect(header.dependencyBlockMessage({ action })).toBeUndefined();
    }
    await header.process({ action: 'compile', state: 'default' });
    expect(header.projectService.getProjectDependencyBlockMessage).not.toHaveBeenCalled();
    expect(header.builderService.build).toHaveBeenCalledTimes(1);
    expect(header.message.info).not.toHaveBeenCalled();
  });

  it('keeps the stop action available during dependency repair', () => {
    header.configService.isCoderProduct.and.returnValue(true);
    header.connectorState.running = true;
    header.projectService.getProjectDependencyBlockMessage.and.returnValue('installing');
    expect(header.dependencyBlockMessage({ action: 'play', state: 'running' })).toBeUndefined();
    expect(header.dependencyBlockMessage({ action: 'upload', state: 'running' })).toBeUndefined();
  });

  it('publishes manual upload recovery and refuses retry on a replacement device', async () => {
    const port = 'COM6';
    const serialNumber = 'original';
    const owner = { pid: 54, name: 'Other Monitor', source: 'fixture' };
    const fail = new SerialUploadConflictError({ port, owner, release: 'manual' }, 'Serial port is busy.');
    header.projectService.captureCurrentProjectGuard = () => () => true;
    header.configService.getCompileSettingsKey = () => 'local';
    header.serialService = {
      currentPort: port,
      currentPortInfo: { serialNumber },
      getSerialPorts: jasmine.createSpy('ports').and.resolveTo([{ name: port, serialNumber: 'replacement' }]),
    };
    header.uploaderService.uploadManual = jasmine.createSpy('manual upload').and.rejectWith(fail);
    header.operationFailures = { report: jasmine.createSpy('report') };
    const item = { action: 'upload', state: 'default' };

    await expectAsync(header.runToolbarUpload(item, 'manual')).toBeRejectedWith(fail);
    const failure = header.operationFailures.report.calls.mostRecent().args[0];
    expect(item.state).toBe('error');
    expect(failure.exposeRetry).toBeTrue();
    expect(failure.target).toEqual({ port, ownerName: owner.name, ownerPid: owner.pid });
    await expectAsync(failure.retry()).toBeRejectedWithError('BLOCKLY_EDITOR.UPLOAD.SERIAL_RETRY_TARGET_CHANGED');
    expect(header.uploaderService.uploadManual).toHaveBeenCalledTimes(1);

    header.serialService.getSerialPorts.and.resolveTo([{ name: port, serialNumber }]);
    header.uploaderService.uploadManual.and.resolveTo({ state: 'done' });
    expect(await failure.retry()).toEqual({ state: 'done' });
    expect(header.uploaderService.uploadManual).toHaveBeenCalledTimes(2);
  });
});
