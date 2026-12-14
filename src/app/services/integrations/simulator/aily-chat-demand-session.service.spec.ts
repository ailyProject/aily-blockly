import {
  AilyChatDemandSessionService,
  type AilyChatDemandSessionResult,
} from './aily-chat-demand-session.service';
import { BehaviorSubject } from 'rxjs';

describe('AilyChatDemandSessionService', () => {
  const channel = 'aily-chat-demand-session-v1';

  function createHarness(options: { autoRespond?: boolean; repairSupported?: boolean } = {}) {
    const processMessageListeners = new Set<(message: Record<string, unknown>) => void>();
    const sentMessages: Record<string, unknown>[] = [];
    const openedSessions: string[] = [];
    const projectPath = new BehaviorSubject('/tmp/project');
    const projectService = {
      currentProjectPath: projectPath.value,
      currentProjectPath$: projectPath.asObservable(),
      captureCurrentProjectGuard: () => {
        const original = projectPath.value;
        return () => projectPath.value === original;
      },
      getProjectMode: () => 'blockly',
    };
    projectPath.subscribe(path => projectService.currentProjectPath = path);
    const childToolProcess = {
      acquire: async () => options.repairSupported === false ? {} : { projectRepairVersion: 1, operationRepairVersion: 1 },
      release: async () => undefined,
      bindRuntimeGeneration(toolId: string) {
        return {
          sendMessage: (message: Record<string, unknown>) => this.sendMessage(toolId, message),
          dispose: () => undefined,
        };
      },
      onMessage: (
        _toolId: string,
        listener: (message: Record<string, unknown>) => void,
      ) => {
        processMessageListeners.add(listener);
        return () => processMessageListeners.delete(listener);
      },
      sendMessage: async (_toolId: string, message: Record<string, unknown>) => {
        sentMessages.push(message);
        if (options.autoRespond === false) return;
        const requestId = String(message['requestId']);
        queueMicrotask(() => {
          for (const listener of processMessageListeners) listener({
            channel,
            type: 'event',
            requestId,
            event: { type: 'session-created', sessionId: 'session-1' },
          });
          const result: AilyChatDemandSessionResult = {
            accepted: true,
            sessionId: 'session-1',
            state: 'settled',
          };
          for (const listener of processMessageListeners) listener({
            channel,
            type: 'response',
            requestId,
            result,
          });
        });
      },
    };
    const service = new AilyChatDemandSessionService(
      projectService as never,
      childToolProcess as never,
      {
        openAilyChatSession: async (sessionId: string) => {
          openedSessions.push(sessionId);
          return true;
        },
      } as never,
      { isElectron: false } as never,
      {} as never,
    );
    return {
      service,
      projectPath,
      sentMessages,
      openedSessions,
      emitProcessMessage: (message: Record<string, unknown>) => {
        for (const listener of processMessageListeners) listener(message);
      },
    };
  }

  it('creates an ArchitectureAgent demand session without composer injection', async () => {
    const harness = createHarness();

    await harness.service.createArchitectureSession('生成项目架构图');

    expect(harness.sentMessages).toHaveSize(1);
    expect(harness.sentMessages[0]).toEqual(jasmine.objectContaining({
      channel,
      action: 'demand-session.run',
      kind: 'architecture',
      mode: 'agent',
      prompt: '[AGENT: ArchitectureAgent] 生成项目架构图',
      revealSession: true,
    }));
    expect(harness.openedSessions).toEqual(['session-1']);
  });

  it('creates an ask-mode block explanation session with block resources', async () => {
    const harness = createHarness();
    const resources = [{
      type: 'block' as const,
      name: 'digital write',
      blockId: 'block-1',
      blockContext: '<block type="digital_write" />',
    }];

    await harness.service.explainBlocks('解释这个积木块', resources);

    expect(harness.sentMessages[0]).toEqual(jasmine.objectContaining({
      action: 'demand-session.run',
      kind: 'block-explain',
      mode: 'ask',
      prompt: '解释这个积木块',
      resources,
    }));
  });

  it('starts a dedicated repair with original project and save evidence', async () => {
    const harness = createHarness();
    await harness.service.repairProject({ projectPath: '/tmp/project', operation: 'save', title: '工程保存异常',
      detail: 'Duplicate block identity', code: 'BLOCKLY_DUPLICATE_ID', blockIds: ['block-1'],
      saveReceipt: { version: 2, requestId: 'pub2-original', state: 'unknown' } });
    expect(harness.sentMessages).toEqual([jasmine.objectContaining({ kind: 'project-repair', mode: 'agent',
      cwd: '/tmp/project', developmentMode: 'blockly', revealSession: true,
      prompt: jasmine.stringContaining('"requestId":"pub2-original"') })]);
    expect(harness.sentMessages[0]['prompt']).toContain('"blockIds":["block-1"]');
    expect(harness.openedSessions).toEqual(['session-1']);
  });

  it('does not send a repair after the original project was switched while opening Chat', async () => {
    const harness = createHarness();
    const repair = harness.service.repairProject({ projectPath: '/tmp/project', operation: 'save',
      title: '工程保存异常', detail: 'Original failure' });
    harness.projectPath.next('/tmp/other-project');
    await expectAsync(repair).toBeRejectedWithError(/项目已切换/);
    expect(harness.sentMessages).toEqual([]);
  });

  it('reports that an older Chat requires an update without sending the privileged request', async () => {
    const harness = createHarness({ repairSupported: false });
    await expectAsync(harness.service.repairProject({ projectPath: '/tmp/project', operation: 'save',
      title: '工程保存异常', detail: 'Original failure' })).toBeRejectedWithError(/请更新/);
    expect(harness.sentMessages).toEqual([]);
  });

  it('passes a project-free failure and invokes only the exact attached repair once', async () => {
    const harness = createHarness({ autoRespond: false });
    const retry = jasmine.createSpy('resume only original operation').and.resolveTo({ ok: true });
    const repaired = harness.service.repairOperation({
      operation: 'builder_update', stage: 'download', title: 'Builder update failed', message: 'download failed',
      code: 'ETIMEDOUT', detail: '[ETIMEDOUT] Download the originally selected Builder version.',
    }, retry);
    await Promise.resolve();
    const request = harness.sentMessages[0];
    expect(request['kind']).toBe('operation-repair');
    expect(request['cwd']).toBeUndefined();
    expect(request['allowOperationRepair']).toBeTrue();
    expect(request['prompt']).toContain('ETIMEDOUT');

    const message = { channel, type: 'repair-request', requestId: request['requestId'], callId: 'exact-host-repair' };
    harness.emitProcessMessage({ ...message, requestId: 'another-repair' });
    expect(retry).not.toHaveBeenCalled();
    harness.emitProcessMessage(message);
    harness.emitProcessMessage(message);
    await Promise.resolve();
    expect(retry).toHaveBeenCalledOnceWith();
    expect(harness.sentMessages[1]).toEqual(jasmine.objectContaining({
      type: 'repair-response', callId: 'exact-host-repair', result: { ok: true },
    }));
    harness.emitProcessMessage({ channel, type: 'response', requestId: request['requestId'],
      result: { accepted: true, state: 'settled' } });
    await repaired;
  });

  it('uses only the canonical SimulatorAgent marker', async () => {
    const harness = createHarness();

    await harness.service.generateProjectScene('生成项目连线图', { revealSession: true });

    expect(harness.sentMessages[0]).toEqual(jasmine.objectContaining({
      action: 'demand-session.run',
      kind: 'project-scene',
      mode: 'agent',
      prompt: '[AGENT: SimulatorAgent] 生成项目连线图',
    }));
  });

  it('keeps code-sync resources out of the visible prompt body', async () => {
    const harness = createHarness();
    const resources = [{
      type: 'file' as const,
      name: 'Simulator Scene v2',
      path: '.aily/simulator/scene-network-v2.json',
    }];

    await harness.service.requestCodeSync('同步当前 Simulator 连线场景', '同步连线', resources);

    expect(harness.sentMessages[0]).toEqual(jasmine.objectContaining({
      action: 'demand-session.run',
      kind: 'project-scene-code-sync',
      mode: 'agent',
      prompt: '同步当前 Simulator 连线场景',
      resources,
    }));
    expect(String(harness.sentMessages[0]['prompt'])).not.toContain('scene-network-v2.json');
  });

  it('gives Chat a compatible-field migration path only after a verified board rollback', async () => {
    const harness = createHarness();
    const evidence = { operation: 'board-switch', projectPath: '/tmp/project', stage: 'environment-publication',
      title: '切换开发板失败', message: 'Invalid field option', code: 'ABS_FIELD_OPTION_INVALID', detail: 'PIN: 13' };
    await harness.service.repairOperation({ ...evidence,
      target: { boardName: '@aily-project/board-xiao', environmentRolledBack: true } });
    expect(harness.sentMessages[0]['prompt']).toContain('两板通用的表达式');
    expect(harness.sentMessages[0]['prompt']).toContain('@aily-project/board-xiao');
    expect(harness.sentMessages[0]['allowOperationRepair']).toBeUndefined();
    const uncertain = createHarness();
    await uncertain.service.repairOperation(evidence);
    expect(uncertain.sentMessages[0]['prompt']).not.toContain('两板通用的表达式');
  });

  it('requires the Chat serial-release question before spending the original retry', async () => {
    const harness = createHarness({ autoRespond: false });
    const retry = jasmine.createSpy('resume original flash').and.resolveTo({ ok: true });
    const pending = harness.service.repairOperation({
      operation: 'firmware.upload', stage: 'serial-port-open', title: 'Upload failed', message: 'Busy',
      code: 'SERIAL_PORT_BUSY', detail: 'Busy before any write',
      target: { port: 'COM6', ownerName: 'Monitor', ownerPid: 75 },
    }, retry);
    await Promise.resolve();
    const request = harness.sentMessages[0];
    expect(request['operationRepairConfirmation']).toEqual({
      kind: 'serial-port-release', port: 'COM6', owner: { name: 'Monitor', pid: 75 },
    });
    const message = { channel, type: 'repair-request', requestId: request['requestId'], callId: 'retry-1' };
    harness.emitProcessMessage(message);
    expect(retry).not.toHaveBeenCalled();
    expect(harness.sentMessages[1]).toEqual(jasmine.objectContaining({
      type: 'repair-response', result: jasmine.objectContaining({ code: 'SERIAL_RELEASE_CONFIRMATION_REQUIRED' }),
    }));
    harness.emitProcessMessage({ ...message, serialReleaseConfirmed: true });
    harness.emitProcessMessage({ ...message, serialReleaseConfirmed: true });
    await Promise.resolve();
    expect(retry).toHaveBeenCalledOnceWith();
    harness.emitProcessMessage({ channel, type: 'response', requestId: request['requestId'],
      result: { accepted: true, state: 'settled' } });
    await pending;
  });

  it('publishes architecture generation state until the matching request settles', async () => {
    const harness = createHarness({ autoRespond: false });
    const states: Array<{ architecture: { requestId: string; sessionId?: string } | null }> = [];
    const subscription = harness.service.diagramGenerationState$.subscribe(state => states.push(state));

    const pending = harness.service.createArchitectureSession('生成项目架构图');
    expect(harness.service.isDiagramGenerating('architecture')).toBeTrue();

    await Promise.resolve();
    const requestId = String(harness.sentMessages[0]['requestId']);
    harness.emitProcessMessage({
      channel,
      type: 'event',
      requestId,
      event: { type: 'session-created', sessionId: 'architecture-session' },
    });
    expect(states.at(-1)?.architecture).toEqual(jasmine.objectContaining({
      requestId,
      sessionId: 'architecture-session',
    }));

    harness.emitProcessMessage({
      channel,
      type: 'response',
      requestId,
      result: { accepted: true, sessionId: 'architecture-session', state: 'settled' },
    });
    await pending;

    expect(harness.service.isDiagramGenerating('architecture')).toBeFalse();
    expect(states.at(-1)?.architecture).toBeNull();
    subscription.unsubscribe();
  });

  it('clears generation state when the runtime reports an aborted operation', async () => {
    const harness = createHarness({ autoRespond: false });
    const pending = harness.service.createArchitectureSession('生成项目架构图');

    await Promise.resolve();
    const requestId = String(harness.sentMessages[0]['requestId']);
    harness.emitProcessMessage({
      channel,
      type: 'response',
      requestId,
      result: {
        accepted: true,
        sessionId: 'architecture-session',
        state: 'failed',
        error: 'Operation aborted by user',
      },
    });

    await expectAsync(pending).toBeRejectedWithError('Operation aborted by user');
    expect(harness.service.isDiagramGenerating('architecture')).toBeFalse();
  });

  it('rejects a duplicate diagram request without clearing the active request state', async () => {
    const harness = createHarness({ autoRespond: false });
    const first = harness.service.createArchitectureSession('生成项目架构图');

    await expectAsync(
      harness.service.createArchitectureSession('再次生成项目架构图'),
    ).toBeRejectedWithError('框架图正在生成，请等待当前任务结束');
    expect(harness.service.isDiagramGenerating('architecture')).toBeTrue();

    await Promise.resolve();
    expect(harness.sentMessages).toHaveSize(1);
    const requestId = String(harness.sentMessages[0]['requestId']);
    harness.emitProcessMessage({
      channel,
      type: 'response',
      requestId,
      result: { accepted: true, sessionId: 'architecture-session', state: 'settled' },
    });
    await first;
    expect(harness.service.isDiagramGenerating('architecture')).toBeFalse();
  });

  it('coalesces a duplicate project Scene request without reporting an error', async () => {
    const harness = createHarness({ autoRespond: false });
    const request = {
      kind: 'project-scene' as const,
      title: '生成项目连线图',
      prompt: '[AGENT: SimulatorAgent] 生成项目连线图',
      mode: 'agent' as const,
    };
    const first = harness.service.runDemandSession(request);

    await expectAsync(harness.service.runDemandSession(request)).toBeResolvedTo({
      accepted: false,
      reason: 'project-scene-agent-running',
    });
    expect(harness.sentMessages).toHaveSize(1);

    await Promise.resolve();
    const requestId = String(harness.sentMessages[0]['requestId']);
    harness.emitProcessMessage({
      channel,
      type: 'response',
      requestId,
      result: { accepted: true, sessionId: 'project-scene-session', state: 'settled' },
    });
    await first;
  });

  it('clears a stale diagram gate when the active project changes', async () => {
    const harness = createHarness({ autoRespond: false });
    const pending = harness.service.generateProjectScene('生成项目连线图');
    expect(harness.service.isDiagramGenerating('project-scene')).toBeTrue();

    harness.projectPath.next('/tmp/other-project');

    expect(harness.service.isDiagramGenerating('project-scene')).toBeFalse();

    await Promise.resolve();
    const requestId = String(harness.sentMessages[0]['requestId']);
    harness.emitProcessMessage({
      channel,
      type: 'response',
      requestId,
      result: { accepted: true, sessionId: 'project-scene-session', state: 'settled' },
    });
    await pending;
  });

  it('keeps architecture and project Scene generation states independent', async () => {
    const harness = createHarness({ autoRespond: false });
    const architecture = harness.service.createArchitectureSession('生成项目架构图');
    const projectScene = harness.service.generateProjectScene('生成项目连线图');

    expect(harness.service.isDiagramGenerating('architecture')).toBeTrue();
    expect(harness.service.isDiagramGenerating('project-scene')).toBeTrue();

    await Promise.resolve();
    const architectureRequestId = String(
      harness.sentMessages.find(message => message['kind'] === 'architecture')?.['requestId'],
    );
    const projectSceneRequestId = String(
      harness.sentMessages.find(message => message['kind'] === 'project-scene')?.['requestId'],
    );
    harness.emitProcessMessage({
      channel,
      type: 'response',
      requestId: architectureRequestId,
      result: { accepted: true, sessionId: 'architecture-session', state: 'settled' },
    });
    await architecture;
    expect(harness.service.isDiagramGenerating('architecture')).toBeFalse();
    expect(harness.service.isDiagramGenerating('project-scene')).toBeTrue();

    harness.emitProcessMessage({
      channel,
      type: 'response',
      requestId: projectSceneRequestId,
      result: { accepted: true, sessionId: 'project-scene-session', state: 'settled' },
    });
    await projectScene;
    expect(harness.service.isDiagramGenerating('project-scene')).toBeFalse();
  });
});
