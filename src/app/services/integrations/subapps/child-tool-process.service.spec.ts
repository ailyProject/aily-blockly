import { ChildToolProcessService } from './child-tool-process.service';

describe('ChildToolProcessService shutdown diagnostics', () => {
  it('keeps stderr in the project log without raising an error notification after confirmed quit', () => {
    const previousApi = window['electronAPI'];
    let beginShutdown: () => void;
    window['electronAPI'] = {
      childToolSession: {
        onHostShutdown: (callback: () => void) => {
          beginShutdown = callback;
          return () => {};
        },
      },
    } as unknown as typeof previousApi;

    try {
      const service = new ChildToolProcessService(null, null);
      const internal = service as any;
      const config = { id: 'aily-chat' };
      const session = internal.ensureSession(config.id);
      session.streamId = 'chat-stream';
      const writeProjectLog = spyOn(internal, 'appendChildToolLog');
      const consoleError = spyOn(console, 'error');
      const consoleInfo = spyOn(console, 'info');

      internal.handleProcessOutput(config, session, session.streamId, { type: 'stderr', data: 'Runtime failure' });
      expect(consoleError).toHaveBeenCalledOnceWith('[child-tool:aily-chat] stderr', 'Runtime failure');

      beginShutdown();
      internal.handleProcessOutput(config, session, session.streamId, { type: 'stderr', data: 'Shutdown diagnostic' });
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleInfo).toHaveBeenCalledOnceWith('[child-tool:aily-chat] stderr', 'Shutdown diagnostic');
      expect(writeProjectLog.calls.allArgs()).toEqual([
        ['aily-chat', 'stderr Runtime failure', 'ERROR'],
        ['aily-chat', 'stderr Shutdown diagnostic', 'ERROR'],
      ]);
      service.ngOnDestroy();
    } finally {
      window['electronAPI'] = previousApi;
    }
  });
});
