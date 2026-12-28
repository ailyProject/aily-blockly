import { ProjectService } from './project.service';

describe('Blockly board configuration save ordering', () => {
  const project = '/projects/board-config';
  const boardPath = `${project}/node_modules/@aily-project/board-test/board.json`;
  const update = { digital: ['GPIO17'] };
  let previousFs: any, service: any, write: jasmine.Spy, events: string[];
  let stored: string;

  beforeEach(() => {
    previousFs = window['fs'];
    events = [];
    stored = JSON.stringify({ type: 'test', digital: ['GPIO1'], analog: ['A0'] });
    write = jasmine.createSpy('write board').and.callFake((path: string, content: string) => {
      expect(path).toBe(boardPath); events.push('write'); stored = content;
    });
    window['fs'] = { existsSync: (path: string) => path === boardPath, writeFileSync: write };
    service = {
      currentProjectPath: project, isCoderProjectContext: false,
      getBoardModule: jasmine.createSpy('board module').and.resolveTo('@aily-project/board-test'),
      save: jasmine.createSpy('save').and.callFake(async () => { events.push('saved'); return { success: true }; }),
      projectOpen: jasmine.createSpy('open').and.callFake(async () => { events.push('open'); return true; }),
      electronService: { readFile: jasmine.createSpy('read board').and.callFake(() => stored) },
      translate: { instant: (key: string) => key },
      message: {
        loading: jasmine.createSpy('loading').and.callFake(() => events.push('loading')),
        success: jasmine.createSpy('success').and.callFake(() => events.push('success')),
      },
      boardChangeSubject: { next: jasmine.createSpy('board changed').and.callFake(() => events.push('notify')) },
      application: { updateFooterState: jasmine.createSpy('footer').and.callFake(() => events.push('footer')) },
      syncCurrentBoardConfig: jasmine.createSpy('sync config').and.callFake(async () => { events.push('sync'); return true; }),
    };
  });

  afterEach(() => { window['fs'] = previousFs; });

  const change = (target: any) => ProjectService.prototype.setBoardJson.call(target, update);
  const manifest = { name: 'board-test', ailyBoardOverrides: { analog: ['A0'] } };
  beforeEach(() => {
    service.getPackageJson = jasmine.createSpy('manifest').and.resolveTo(manifest);
    service.publishManifestEnvironment = jasmine.createSpy('publish').and.callFake(async () => { events.push('published'); });
  });

  it('waits for native publication before notifying the editor', async () => {
    let complete!: () => void;
    service.publishManifestEnvironment.and.returnValue(new Promise<void>(resolve => complete = resolve));
    const result = change(service);
    await Promise.resolve(); await Promise.resolve();
    expect(service.publishManifestEnvironment).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    complete();
    await result;
    expect(events).toEqual(['notify']);
  });

  for (const code of ['SAVE_CANCELLED', 'SAVE_UNCONFIRMED', 'PROJECT_RESULT_UNKNOWN', 'PROJECT_CHANGED', 'PROJECT_SAVE_CONFLICT']) {
    it('preserves the original receipt without writing board.json or reopening on ' + code, async () => {
      const failure = Object.assign(new Error(code), { code, requestId: 'original' });
      service.publishManifestEnvironment.and.rejectWith(failure);
      await expectAsync(change(service)).toBeRejectedWith(failure);
      expect(service.publishManifestEnvironment).toHaveBeenCalledTimes(1);
      expect(service.boardChangeSubject.next).not.toHaveBeenCalled();
      expect(service.projectOpen).not.toHaveBeenCalled();
      expect(service.save).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    });
  }

  it('does not publish when the current manifest cannot be read', async () => {
    service.getPackageJson.and.rejectWith(new Error('unavailable'));
    await expectAsync(change(service)).toBeRejectedWithError('unavailable');
    expect(service.publishManifestEnvironment).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('merges pin overrides in one manifest publication and preserves the installed board', async () => {
    await ProjectService.prototype.setBoardJson.call(service, { ...update, type: 'ignored' });
    expect(service.publishManifestEnvironment).toHaveBeenCalledOnceWith(
      { ...manifest, ailyBoardOverrides: { ...manifest.ailyBoardOverrides, ...update } }, 'board-pins');
    expect(events).toEqual(['published', 'notify']);
    expect(write).not.toHaveBeenCalled();
    expect(service.projectOpen).not.toHaveBeenCalled();
  });

  it('retains the Coder in-place pin update without invoking Blockly save or reopen', async () => {
    service.isCoderProjectContext = true;
    await change(service);
    expect(service.save).not.toHaveBeenCalled();
    expect(service.projectOpen).not.toHaveBeenCalled();
    expect(service.syncCurrentBoardConfig).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stored)).toEqual({ type: 'test', digital: ['GPIO17'], analog: ['A0'] });
    expect(events).toEqual(['write', 'sync', 'notify']);
    expect(service.application.updateFooterState).not.toHaveBeenCalled();
    expect(service.message.loading).not.toHaveBeenCalled();
    expect(service.message.success).not.toHaveBeenCalled();
  });
});
