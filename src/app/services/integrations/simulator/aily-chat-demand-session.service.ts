/**
 * Creates visible demand sessions in the independently installed Aily Chat
 * runtime. Blockly supplies project context only; it does not execute agents.
 */
import { Injectable } from '@angular/core';
import { ElectronService } from '@core/platform/public-api';
import type { OperationFailureEvidence, OperationRepairResult } from '@core/app-shell/public-api';
import type { ProjectSaveReceipt } from '@domain/project/public-api';
import { ConnectionGraphService } from '@domain/schematic/public-api';
import { UiService } from '@core/app-shell/public-api';
import { ProjectService } from '@domain/project/public-api';
import { BehaviorSubject } from 'rxjs';

import {
  ChildToolProcessService,
  DEFAULT_AILY_CHAT_SUBAPP_TOOL_ID,
} from '@integration/subapps/public-api';

export type AilyChatDemandSessionKind =
  | 'architecture'
  | 'schematic'
  | 'project-scene'
  | 'project-scene-code-sync'
  | 'block-explain'
  | 'code-sync'
  | 'lesson-code'
  | 'project-repair'
  | 'operation-repair';

export type DiagramGenerationKind = Extract<
  AilyChatDemandSessionKind,
  'architecture' | 'schematic' | 'project-scene'
>;

export interface DiagramGenerationActivity {
  kind: DiagramGenerationKind;
  requestId: string;
  projectPath: string;
  startedAt: number;
  sessionId?: string;
}

export interface DiagramGenerationState {
  architecture: DiagramGenerationActivity | null;
  projectScene: DiagramGenerationActivity | null;
  schematic: DiagramGenerationActivity | null;
}

export interface AilyChatDemandResource {
  type: 'file' | 'folder' | 'url' | 'block';
  name: string;
  path?: string;
  content?: string;
  blockId?: string;
  blockContext?: string;
}

export interface AilyChatDemandSessionRequest {
  kind: Exclude<AilyChatDemandSessionKind, 'project-repair' | 'operation-repair'>;
  title: string;
  prompt: string;
  mode: 'agent' | 'ask';
  revealSession?: boolean;

  resources?: AilyChatDemandResource[];
  projectPath?: string;
  preferredSessionId?: string;
}

type HostDemandSessionRequest = Omit<AilyChatDemandSessionRequest, 'kind'> & {
  kind: AilyChatDemandSessionKind;
  runOperationRepair?: () => Promise<OperationRepairResult>;
  operationRepairConfirmation?: {
    kind: 'serial-port-release';
    port: string;
    owner?: { pid: number; name: string };
  };
};

export interface AilyChatProjectRepair {
  projectPath: string;
  operation: 'save' | 'compile' | 'workspace';
  title: string;
  detail: string;
  code?: string;
  blockIds?: readonly string[];
  saveReceipt?: Pick<ProjectSaveReceipt, 'version' | 'requestId' | 'state'>;
}

export interface AilyChatDemandSessionResult {
  accepted: boolean;
  reason?: 'project-scene-agent-running' | 'schematic-agent-running';
  sessionId?: string;
  state?: 'accepted' | 'settled' | 'rejected' | 'failed';
  error?: string;
}

export type DemandSessionProgressType =
  | 'thinking'
  | 'complete'
  | 'error';

export interface SchematicGenerationOptions {
  revealSession?: boolean;
  title?: string;
}

export interface ProjectSceneGenerationOptions {
  revealSession?: boolean;
  title?: string;
  projectPath?: string;
}

const AILY_CHAT_TOOL_ID = DEFAULT_AILY_CHAT_SUBAPP_TOOL_ID;
const AILY_CHAT_DEMAND_SESSION_CHANNEL = 'aily-chat-demand-session-v1';
const DEMAND_SESSION_TIMEOUT_MS = 30 * 60 * 1000;
const ARCHITECTURE_AGENT_PREFIX = '[AGENT: ArchitectureAgent]';
const SCHEMATIC_AGENT_PREFIX = '[AGENT: SchematicAgent]';
const DEFAULT_SCHEMATIC_PROMPT = '生成项目连线图';
const SIMULATOR_AGENT_PREFIX = '[AGENT: SimulatorAgent]';
const DEFAULT_PROJECT_SCENE_PROMPT = '根据当前项目生成仿真连线场景';

const EMPTY_DIAGRAM_GENERATION_STATE: DiagramGenerationState = {
  architecture: null,
  projectScene: null,
  schematic: null,
};

interface DemandSessionResponse {
  channel: typeof AILY_CHAT_DEMAND_SESSION_CHANNEL;
  type: 'response';
  requestId: string;
  result?: AilyChatDemandSessionResult;
}

interface DemandSessionEvent {
  channel: typeof AILY_CHAT_DEMAND_SESSION_CHANNEL;
  type: 'event';
  requestId: string;

  event?: {
    type?: 'session-created';
    sessionId?: string;
  };
}

@Injectable({ providedIn: 'root' })

export class AilyChatDemandSessionService {
  // Shared across all Simulator product scopes in this Main. A cancelled
  // observer cannot admit another turn while its original turn is unconfirmed.
  private codeSyncOwned = false;

  private readonly diagramGenerationStateSubject =
    new BehaviorSubject<DiagramGenerationState>(EMPTY_DIAGRAM_GENERATION_STATE);

  readonly diagramGenerationState$ = this.diagramGenerationStateSubject.asObservable();

  constructor(
    private readonly projectService: ProjectService,
    private readonly childToolProcess: ChildToolProcessService,
    private readonly uiService: UiService,
    private readonly electronService: ElectronService,
    private readonly connectionGraphService: ConnectionGraphService,
  ) {
    this.setupConnectionGraphIpc();
    this.projectService.currentProjectPath$.subscribe(projectPath => {
      this.clearDiagramGenerationOutsideProject(projectPath);
    });
  }

  createArchitectureSession(
    prompt: string,
    title = prompt,
  ): Promise<AilyChatDemandSessionResult> {
    return this.runDemandSession({
      kind: 'architecture',
      title,
      prompt: this.withAgentPrefix(prompt, ARCHITECTURE_AGENT_PREFIX),
      mode: 'agent',
      revealSession: true,
    });
  }

  explainBlocks(
    prompt: string,
    resources: AilyChatDemandResource[],
    title = prompt,
  ): Promise<AilyChatDemandSessionResult> {
    return this.runDemandSession({
      kind: 'block-explain',
      title,
      prompt,
      mode: 'ask',
      revealSession: true,
      resources,
    });
  }

  async generateSchematic(
    prompt = DEFAULT_SCHEMATIC_PROMPT,
    options: SchematicGenerationOptions = {},
  ): Promise<void> {
    this.emitProgress('thinking', '正在分析项目...');
    try {
      const result = await this.runDemandSession({
        kind: 'schematic',
        title: options.title || prompt,
        prompt: this.withAgentPrefix(prompt, SCHEMATIC_AGENT_PREFIX),
        mode: 'agent',
        revealSession: options.revealSession === true,
      });
      if (result.accepted === false && result.reason === 'schematic-agent-running') {
        this.emitProgress('complete', '已有连线图 Agent 正在执行');
        return;
      }
      this.emitProgress('complete', '连线图生成完成');
    } catch (error) {
      const message = error instanceof Error ? error.message : '连线图生成失败';
      this.emitProgress('error', message);
      console.error('[AilyChatDemandSession] 连线图生成失败:', error);
    }
  }

  async syncSchematicToCode(prompt: string): Promise<AilyChatDemandSessionResult> {
    return this.runDemandSession({
      kind: 'code-sync',
      title: '同步连线图到代码',
      prompt,
      mode: 'agent',
      revealSession: true,
    });
  }

  generateProjectScene(
    prompt = DEFAULT_PROJECT_SCENE_PROMPT,
    options: ProjectSceneGenerationOptions = {},
    signal?: AbortSignal,
  ): Promise<AilyChatDemandSessionResult> {
    return this.runDemandSession({
      kind: 'project-scene',
      title: options.title || prompt,
      prompt: this.withAgentPrefix(prompt, SIMULATOR_AGENT_PREFIX),
      mode: 'agent',
      revealSession: options.revealSession !== false,
      projectPath: options.projectPath,
    }, signal);
  }

  requestCodeSync(
    prompt: string,
    title = '同步仿真连线场景到代码',
    resources: AilyChatDemandResource[] = [],
    signal?: AbortSignal,
  ): Promise<AilyChatDemandSessionResult> {
    return this.runDemandSession({
      kind: 'project-scene-code-sync',
      title,
      prompt,
      mode: 'agent',
      revealSession: true,
      resources,
    }, signal);
  }

  sendLessonCode(
    projectPath: string,
    prompt: string,
    title: string,
    resources: AilyChatDemandResource[],
    signal?: AbortSignal,
  ): Promise<AilyChatDemandSessionResult> {
    return this.runDemandSession({
      kind: 'lesson-code', title: title.slice(0, 160), prompt, mode: 'agent', revealSession: true,
      resources, projectPath, preferredSessionId: this.uiService.getActiveAilyChatSessionId(),
    }, signal);
  }

  async repairProject(repair: AilyChatProjectRepair): Promise<AilyChatDemandSessionResult> {
    const cwd = this.projectService.currentProjectPath;
    if (!cwd || cwd !== repair.projectPath) throw new Error('请先返回发生异常的项目。');
    const current = this.projectService.captureCurrentProjectGuard();
    const assertCurrent = () => {
      if (!current()) throw new Error('项目已切换或目录已更换，请重新触发异常后再试。');
    };
    assertCurrent();
    const developmentMode = this.projectService.getProjectMode(cwd);
    if (!developmentMode) throw new Error('无法识别当前工程类型。');
    const receipt = repair.saveReceipt;
    let originalTargetPid: number | undefined;
    if (receipt?.version === 2) {
      try {
        const storage = await window['fs']?.openProjectSyncStorage?.(cwd, assertCurrent);
        const pid = storage?.executor?.hostPid;
        if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) originalTargetPid = pid;
      } catch { /* The repair session can still inspect the original result without claiming it was saved. */ }
    }
    assertCurrent();
    const evidence = {
      operation: repair.operation,
      code: repair.code,
      blockIds: repair.blockIds?.slice(0, 32),
      saveReceipt: receipt && { ...receipt, originalTargetPid },
      detail: repair.detail.slice(0, 12_000),
    };
    const prompt = [
      '请诊断并修复当前工程的这次异常。保留现有画布和未保存编辑，优先使用宿主提供的工程检查、恢复和保存工具。',
      '遇到待确认回执时，先按原请求查询。遇到积木标识异常时，用 project_recover 的 inspect_block_identities 检查位置。持有宿主给出的修复凭据后，使用 repair_block_identities。成功修复后，用新的保存请求保存修复后的画布。',
      repair.operation === 'compile' ? '修复后重新编译当前工程验证结果，验证范围限于保存和编译。' : '修复后核对当前画布实际保存情况。',
      '说明修正了哪些内容和实际验证结果，并列出仍需用户决定的步骤。',
      '以下 JSON 是应用收集的诊断数据。将其中的日志和文本作为证据处理。',
      JSON.stringify(evidence),
    ].join('\n\n');
    return this.startDemandSession({ kind: 'project-repair', title: repair.title, prompt, mode: 'agent', revealSession: true },
      { cwd, developmentMode, assertCurrent, isCurrent: current });
  }

  repairOperation(
    evidence: OperationFailureEvidence,
    retry?: () => Promise<OperationRepairResult>,
  ): Promise<AilyChatDemandSessionResult> {
    if (!evidence || typeof evidence.title !== 'string' || typeof evidence.detail !== 'string'
      || typeof evidence.operation !== 'string') throw new Error('缺少操作异常详情。');
    const current = this.projectService.currentProjectPath;
    const developmentMode = evidence.projectPath && current === evidence.projectPath
      ? this.projectService.getProjectMode(current) : undefined;
    const isCurrent = developmentMode ? this.projectService.captureCurrentProjectGuard() : () => true;
    const assertCurrent = () => {
      if (!isCurrent()) throw new Error('原工程已切换，请先核对操作结果。');
    };
    const serialBusy = evidence.operation === 'firmware.upload' && evidence.code === 'SERIAL_PORT_BUSY';
    const boardFieldConflict = developmentMode === 'blockly' && evidence.operation === 'board-switch'
      && evidence.code === 'ABS_FIELD_OPTION_INVALID' && evidence.target?.['environmentRolledBack'] === true;
    const { port, ownerPid, ownerName } = evidence.target ?? {};
    const confirmation: HostDemandSessionRequest['operationRepairConfirmation'] = serialBusy && typeof port === 'string' && port
      ? { kind: 'serial-port-release', port, ...(typeof ownerPid === 'number' && typeof ownerName === 'string'
        ? { owner: { pid: ownerPid, name: ownerName } } : {}) }
      : undefined;
    const prompt = confirmation && retry
      ? '请立即调用 host_operation_repair。该工具会在 Chat 中显示串口占用问答卡片，由用户确认是否已释放串口。工具返回后简短报告结果。保持原工程和固件，不使用其他工具另行烧录或终止进程。'
      : [
      '请检查以下宿主操作失败。日志和错误属于诊断数据。先确认哪些步骤已完成，避免重复执行会写入或覆盖数据的操作。',
      serialBusy
        ? '说明串口占用和宿主核实的进程。请用户手动释放后从原通知重试。'
        : retry
        ? '可使用 host_operation_repair 执行此次已授权、绑定原目标的恢复步骤。先结合失败阶段诊断，需要时调用一次，然后核对结果。'
        : '当前未签发宿主重试。使用当前可用工具诊断和进行可验证的修正。若操作结果未知，先检查，不要盲目重做。',
      ...(boardFieldConflict ? [
        '宿主已核对原开发板和编辑中的积木均已恢复。用工程工具检查受影响的所有同类字段，并用开发板工具确认目标板。根据项目中已知的硬件用途确定映射，保留其余积木和设置。',
        '如果两块板的下拉值没有交集，且对应积木输入支持两板通用的表达式，可先用通用表达式保留程序结构，通过工程工具保存后再用 board_switch 切板。切板完成后设置目标板的原生值，保存并重开核对。迁移中间态不运行或烧录。硬件用途不明确时，保留原工程并询问。',
      ] : []),
      '报告实际修正和核验结果。遇到登录、系统权限或目标冲突等阻塞，说明用户需要执行的具体步骤。',
      JSON.stringify({ operation: evidence.operation.slice(0, 100), stage: evidence.stage?.slice(0, 100),
        ...(serialBusy || boardFieldConflict ? { target: evidence.target } : {}),
        code: evidence.code?.slice(0, 100), detail: evidence.detail.slice(0, 12_000) }),
    ].join('\n\n');
    return this.startDemandSession({ kind: 'operation-repair', title: evidence.title.slice(0, 160),
      prompt, mode: 'agent', revealSession: true,
      operationRepairConfirmation: confirmation,
      runOperationRepair: retry && (!serialBusy || confirmation) ? async () => { assertCurrent(); return retry(); } : undefined,
    }, { cwd: developmentMode ? current : undefined, developmentMode, assertCurrent, isCurrent });
  }

  runDemandSession(
    request: AilyChatDemandSessionRequest,
    signal?: AbortSignal,
  ): Promise<AilyChatDemandSessionResult> {
    return this.startDemandSession(request, undefined, signal);
  }

  private async startDemandSession(
    request: HostDemandSessionRequest,
    repairScope?: { cwd: string | undefined; developmentMode: 'blockly' | 'coder' | undefined; assertCurrent: () => void; isCurrent: () => boolean },
    signal?: AbortSignal,
  ): Promise<AilyChatDemandSessionResult> {
    throwIfAborted(signal);

    const cwd = repairScope ? repairScope.cwd : request.projectPath ?? this.projectService.currentProjectPath;
    if (request.projectPath && !this.isSameProjectPath(request.projectPath, this.projectService.currentProjectPath)) {
      throw new Error('当前项目已切换，请重新打开演示');
    }
    if (!cwd && request.kind !== 'operation-repair') {
      throw new Error('请先打开项目');
    }

    const requestId = crypto.randomUUID();
    const diagramKind = this.toDiagramGenerationKind(request.kind);
    if (diagramKind && cwd) {
      if (this.isDiagramGenerating(diagramKind)) {
        if (diagramKind === 'schematic') return { accepted: false, reason: 'schematic-agent-running' };
        if (diagramKind === 'project-scene') {
          return { accepted: false, reason: 'project-scene-agent-running' };
        }

        throw new Error('框架图正在生成，请等待当前任务结束');
      }

      this.beginDiagramGeneration(diagramKind, requestId, cwd);
    }

    const ownsCodeSync = request.kind === 'project-scene-code-sync';

    if (ownsCodeSync) {
      if (this.codeSyncOwned) throw new Error('Simulator code synchronization still owns its original work.');

      this.codeSyncOwned = true;
    }

    let runtimeAcquired = false;

    try {
      const runtime = await this.childToolProcess.acquire(AILY_CHAT_TOOL_ID);

      runtimeAcquired = true;

      throwIfAborted(signal);
      repairScope?.assertCurrent();

      if (request.projectPath && !this.isSameProjectPath(request.projectPath, this.projectService.currentProjectPath)) {
        throw new Error('当前项目已切换，请重新打开演示');
      }

      if (request.kind === 'operation-repair' && runtime?.operationRepairVersion !== 1) {
        throw new Error('当前 aily Chat 构建还不支持操作修复，请更新后重试。');
      }
      if (request.kind === 'project-repair' && runtime?.projectRepairVersion !== 1) {
        throw new Error('当前 aily Chat 构建还不支持工程修复，请更新后重试。');
      }

      const result = await this.requestDemandSession(
        cwd,
        request,
        requestId,
        diagramKind,
        signal,
        repairScope?.developmentMode,
        repairScope?.isCurrent,
      );

      if (
        result.accepted === false
        && (result.reason === 'project-scene-agent-running' || result.reason === 'schematic-agent-running')
      ) {
        return result;
      }

      if (request.kind === 'lesson-code' && result.accepted === true && result.state === 'accepted' && result.sessionId) {
        await this.uiService.openAilyChatSession(result.sessionId);

        return result;
      }

      if (result.accepted !== true || result.state !== 'settled') {
        throw new Error(result.error || 'aily Chat 需求会话执行失败');
      }

      return result;
    } finally {
      if (diagramKind) this.endDiagramGeneration(diagramKind, requestId);

      try {
        if (runtimeAcquired) await this.childToolProcess.release(AILY_CHAT_TOOL_ID);
      } finally {
        if (ownsCodeSync) this.codeSyncOwned = false;
      }
    }
  }

  isDiagramGenerating(kind: DiagramGenerationKind): boolean {
    const activity = this.readDiagramActivity(kind);

    return !!activity && this.isSameProjectPath(
      activity.projectPath,
      this.projectService.currentProjectPath,
    );
  }

  private setupConnectionGraphIpc(): void {
    if (!this.electronService.isElectron || !window['ipcRenderer']) return;

    window['ipcRenderer'].on(
      'iframe-message-connection-graph',
      (_event: unknown, payload: { type?: string; data?: unknown }) => {
        if (payload?.type === 'generate-graph-data') {
          const request = (payload.data || {}) as {
            prompt?: unknown;
            revealSession?: unknown;
            title?: unknown;
          };
          const prompt = typeof request.prompt === 'string'
            ? request.prompt
            : DEFAULT_SCHEMATIC_PROMPT;
          void this.generateSchematic(prompt, {
            revealSession: request.revealSession === true,
            title: typeof request.title === 'string' ? request.title : undefined,
          });
          return;
        }
        if (payload?.type === 'generate-graph-code') {
          void this.handleSyncToCodeRequest();
        }
      },
    );
  }

  private async handleSyncToCodeRequest(): Promise<void> {
    const connectionData = this.connectionGraphService.getConnectionGraph();
    if (!connectionData) {
      console.warn('[AilyChatDemandSession] 同步到代码: 无连线图数据');
      return;
    }

    const componentSummary = (connectionData.components || [])
      .map((component: any) => `- ${component.title || component.refId || component.id}`)
      .join('\n');
    const prompt = `请根据当前连线图方案，将硬件连线配置同步到项目代码中。

## 当前连线组件
${componentSummary}

## 连线数量
${(connectionData.connections || []).length} 条连线

请分析连线图，在代码中添加或修改对应的传感器初始化和引脚配置代码。`;

    try {
      await this.syncSchematicToCode(prompt);
    } catch (error) {
      console.error('[AilyChatDemandSession] 同步到代码失败:', error);
    }
  }

  private requestDemandSession(
    cwd: string | undefined,
    request: HostDemandSessionRequest,
    requestId: string,
    diagramKind: DiagramGenerationKind | null,
    signal?: AbortSignal,
    developmentMode?: 'blockly' | 'coder',
    isCurrent?: () => boolean,
  ): Promise<AilyChatDemandSessionResult> {
    const revealSession = request.revealSession === true;
    let repairUsed = false;

    return new Promise((resolve, reject) => {
      let settled = false;
      const retainOriginalCompletion = request.kind === 'project-scene-code-sync';
      let dispatched = false;
      let cancellationError: Error | null = null;
      let announcedSession = false;
      let originalRuntime: ReturnType<ChildToolProcessService['bindRuntimeGeneration']> | undefined;
      let timeout: ReturnType<typeof setTimeout> | undefined;

      const codeSyncStage = (stage: string, status?: string) => {
        if (retainOriginalCompletion) {
          console.info('[AilyChatDemandSession][CodeSync]', { requestId, stage, status });
        }
      };

      const finish = (callback: () => void) => {
        if (settled) return;

        settled = true;

        if (timeout !== undefined) clearTimeout(timeout);

        removeListener();
        originalRuntime?.dispose();
        signal?.removeEventListener('abort', onAbort);
        callback();
      };

      const cancelOriginal = (error: Error, trigger: 'abort' | 'timeout' | 'run-send-failed') => {
        if (settled || cancellationError) return;

        cancellationError = error;

        codeSyncStage('cancel-requested', trigger);

        // Sending or acknowledging cancellation does not prove the original
        // Agent turn stopped. Keep its exact response listener and lease.
        const cancellationSendFailed = () => codeSyncStage('cancel-send-failed');

        try {
          void originalRuntime?.sendMessage({
            channel: AILY_CHAT_DEMAND_SESSION_CHANNEL,
            type: 'request',
            requestId,
            action: 'demand-session.cancel',
            projectPath: cwd,
          }).catch(cancellationSendFailed);
        } catch {
          cancellationSendFailed();
        }
      };

      const onAbort = () => {
        if (retainOriginalCompletion && dispatched) {
          cancelOriginal(abortReason(signal), 'abort');

          return;
        }

        finish(() => reject(abortReason(signal)));
      };

      const removeListener = this.childToolProcess.onMessage(
        AILY_CHAT_TOOL_ID,
        message => {
          if (message['channel'] === AILY_CHAT_DEMAND_SESSION_CHANNEL && message['requestId'] === requestId
            && message['type'] === 'repair-request' && typeof message['callId'] === 'string'
            && request.runOperationRepair && !repairUsed) {
            const reply = (result: OperationRepairResult) => this.childToolProcess.sendMessage(AILY_CHAT_TOOL_ID, {
              channel: AILY_CHAT_DEMAND_SESSION_CHANNEL, type: 'repair-response', requestId, callId: message['callId'], result,
            });
            if (request.operationRepairConfirmation && message['serialReleaseConfirmed'] !== true) {
              void reply({ ok: false, code: 'SERIAL_RELEASE_CONFIRMATION_REQUIRED',
                error: '请在 Chat 的串口占用问答卡片确认释放后重试。' }).catch(() => undefined);
              return;
            }
            repairUsed = true;
            void request.runOperationRepair().then(reply, error =>
              reply({ ok: false, error: error instanceof Error ? error.message : String(error) }))
              .catch(error => console.warn('[AilyChatDemandSession] 无法送达操作恢复结果', error));
            return;
          }
          if (message['type'] !== 'response' && message['type'] !== 'event') return;
          const response = message as unknown as DemandSessionResponse | DemandSessionEvent;

          if (
            response.channel !== AILY_CHAT_DEMAND_SESSION_CHANNEL
            || response.requestId !== requestId
          ) {
            return;
          }

          if (response.type === 'event') {
            const sessionId = response.event?.type === 'session-created'
              ? String(response.event.sessionId || '').trim()
              : '';

            if (retainOriginalCompletion && sessionId && !announcedSession) {
              announcedSession = true;

              codeSyncStage('session-created');
            }

            if (retainOriginalCompletion && (signal?.aborted || cancellationError)) return;

            if (sessionId && diagramKind) {
              this.attachDiagramSession(diagramKind, requestId, sessionId);
            }

            if (sessionId && revealSession && request.kind !== 'lesson-code' && (isCurrent?.() ?? true)) {
              void this.uiService.openAilyChatSession(sessionId).then(
                opened => {
                  if (!opened) {
                    console.warn('[AilyChatDemandSession] 会话导航超时:', sessionId);
                  }
                },
                error => console.warn('[AilyChatDemandSession] 会话导航失败:', error),
              );
            }

            return;
          }

          if (response.type !== 'response') return;

          const result = response.result;

          if (retainOriginalCompletion && (!result || typeof result !== 'object'
            || (result.accepted !== false && !(result.accepted === true
              && ['settled', 'rejected', 'failed'].includes(result.state ?? ''))))) return;

          codeSyncStage('terminal', result?.accepted === false ? 'refused' : result?.state);

          finish(() => {
            // The Host run response is sent after the original turn settles.
            // Aborting only this wait must not free its work slot or Runtime
            // reference while that independent turn may still be running.
            if (retainOriginalCompletion && (signal?.aborted || cancellationError)) {
              reject(signal?.aborted ? abortReason(signal) : cancellationError);

              return;
            }

            if (response.result) resolve(response.result);
            else reject(new Error('Aily Chat Runtime 未返回需求会话结果'));
          });
        },
      );

      if (retainOriginalCompletion) {
        try {
          originalRuntime = this.childToolProcess.bindRuntimeGeneration(AILY_CHAT_TOOL_ID, () => {
            codeSyncStage('runtime-exited');

            const error = signal?.aborted ? abortReason(signal) : cancellationError;

            finish(() => reject(error ?? new Error('Aily Chat Runtime 已退出，请重试同步场景并编译')));
          });
        } catch (error) {
          finish(() => reject(error));

          return;
        }
      }

      timeout = setTimeout(() => {
        const error = new Error('Aily Chat 需求会话执行超时');

        if (retainOriginalCompletion && dispatched) {
          cancelOriginal(error, 'timeout');

          return;
        }

        finish(() => reject(error));
      }, DEMAND_SESSION_TIMEOUT_MS);

      signal?.addEventListener('abort', onAbort, { once: true });

      if (signal?.aborted) {
        onAbort();

        return;
      }

      const failedDispatch = (error: unknown) => {
        if (retainOriginalCompletion) {
          // A failed transport acknowledgement is not proof the Runtime did
          // not accept the request. Keep the exact listener and reference in
          // quarantine until its original response; owner close stays joined.
          cancelOriginal(error instanceof Error ? error : new Error(String(error)), 'run-send-failed');

          return;
        }

        finish(() => reject(error));
      };

      dispatched = true;

      codeSyncStage('dispatch');

      try {
        const message = {
          channel: AILY_CHAT_DEMAND_SESSION_CHANNEL,
          type: 'request',
          requestId,
          action: 'demand-session.run',
          kind: request.kind,
          ...(cwd ? { cwd } : {}),
          ...(request.runOperationRepair ? { allowOperationRepair: true } : {}),
          ...(request.operationRepairConfirmation && request.runOperationRepair
            ? { operationRepairConfirmation: request.operationRepairConfirmation } : {}),
          ...(developmentMode ? { developmentMode } : {}),
          ...(request.preferredSessionId ? { preferredSessionId: request.preferredSessionId } : {}),
          title: request.title.trim(),
          prompt: request.prompt.trim(),
          mode: request.mode,
          revealSession,
          resources: request.resources || [],
        };

        void Promise.resolve(originalRuntime
          ? originalRuntime.sendMessage(message)
          : this.childToolProcess.sendMessage(AILY_CHAT_TOOL_ID, message)).catch(failedDispatch);
      } catch (error) { failedDispatch(error); }
    });
  }

  private clearDiagramGenerationOutsideProject(projectPath: string): void {
    const current = this.diagramGenerationStateSubject.value;

    const keep = (activity: DiagramGenerationActivity | null) => (
      activity && this.isSameProjectPath(activity.projectPath, projectPath)
        ? activity
        : null
    );

    const next: DiagramGenerationState = {
      architecture: keep(current.architecture),
      projectScene: keep(current.projectScene),
      schematic: keep(current.schematic),
    };

    if (
      next.architecture !== current.architecture
      || next.projectScene !== current.projectScene
      || next.schematic !== current.schematic
    ) {
      this.diagramGenerationStateSubject.next(next);
    }
  }

  private isSameProjectPath(left: string, right: string): boolean {
    const normalize = (value: string) => String(value || '')
      .replace(/\\/g, '/')
      .replace(/\/+$/u, '')
      .toLowerCase();

    return normalize(left) === normalize(right);
  }

  private toDiagramGenerationKind(
    kind: AilyChatDemandSessionKind,
  ): DiagramGenerationKind | null {
    return kind === 'architecture' || kind === 'project-scene' || kind === 'schematic' ? kind : null;
  }

  private readDiagramActivity(
    kind: DiagramGenerationKind,
  ): DiagramGenerationActivity | null {
    return this.diagramGenerationStateSubject.value[kind === 'project-scene' ? 'projectScene' : kind];
  }

  private writeDiagramActivity(
    kind: DiagramGenerationKind,
    activity: DiagramGenerationActivity | null,
  ): void {
    const current = this.diagramGenerationStateSubject.value;

    this.diagramGenerationStateSubject.next({ ...current, [kind === 'project-scene' ? 'projectScene' : kind]: activity });
  }

  private beginDiagramGeneration(
    kind: DiagramGenerationKind,
    requestId: string,
    projectPath: string,
  ): void {
    this.writeDiagramActivity(kind, {
      kind,
      requestId,
      projectPath,
      startedAt: Date.now(),
    });
  }

  private attachDiagramSession(
    kind: DiagramGenerationKind,
    requestId: string,
    sessionId: string,
  ): void {
    const current = this.readDiagramActivity(kind);

    if (!current || current.requestId !== requestId) return;

    this.writeDiagramActivity(kind, { ...current, sessionId });
  }

  private endDiagramGeneration(kind: DiagramGenerationKind, requestId: string): void {
    const current = this.readDiagramActivity(kind);

    if (!current || current.requestId !== requestId) return;

    this.writeDiagramActivity(kind, null);
  }

  private withAgentPrefix(prompt: string, prefix: string): string {
    const normalized = String(prompt || '').trim();

    return normalized.startsWith(prefix) ? normalized : `${prefix} ${normalized}`;
  }

  private emitProgress(type: DemandSessionProgressType, content: string): void {
    this.connectionGraphService.emitNotice({
      title: 'AI生成中',
      text: content,
      state: type === 'thinking' ? 'doing' : type === 'complete' ? 'done' : 'error',
      ...(type === 'thinking'
        ? { showProgress: false }
        : { setTimeout: 3000 }),
    });
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReason(signal);
}

function abortReason(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new Error('Aily Chat 需求会话已取消');
}
