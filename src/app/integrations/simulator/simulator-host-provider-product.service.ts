import { Injectable, NgZone } from '@angular/core';
import { lastValueFrom } from 'rxjs';
import { CmdService } from '@core/platform/public-api';
import { AilyChatDemandSessionService } from '@integration/simulator/public-api';
import { SimulatorBoardDemonstrationProvider } from './simulator-board-demonstration-provider';
import { createSimulatorLocalSerialHostProvider } from './simulator-local-serial-host-provider';

import {
  SimulatorHostProviderOperationError,
  SimulatorProjectHostProviderAdapter,
  createSimulatorHostProviderDispatcherAdapterBundle,
  createSimulatorNetworkHostProviderAdapter,
  createSimulatorGattHostProviderAdapter,
  type SimulatorProjectHostProviderAdapterOptions,
} from '@aily-project/simulator-host-sdk/providers';

import type {
  SimulatorSubappHostProjectDebugConfigurationReadV1,
  SimulatorSubappHostProjectDebugConfigurationSnapshotV1,
  HostGattProducerStateV1, HostGattBoundProviderResultV1,
} from '@aily-project/simulator-protocol/host';

import type { HostNetworkProviderRequestV1, HostNetworkProviderResultV1 } from '@aily-project/simulator-protocol/connectivity-network-provider';
import type { HostGattProviderRequestV1 } from '@aily-project/simulator-protocol/connectivity-gatt-provider';
import { BuilderService } from '@domain/build/public-api';
import { ProjectDebugConfigurationService, ProjectService } from '@domain/project/public-api';
import { ProjectHardwareIntentProviderService } from './project-hardware-intent-provider.service';
import { SimulatorEntitlementAccountService } from './simulator-entitlement-account.service';

import {
  SubappHostProviderDispatcher,
  SubappHostProviderProductRegistryService,
  type SubappHostProviderAdapter,
  type SubappHostProviderProductOpenContext,
  type SubappHostProviderProductSession,
} from '@integration/subapps/public-api';

import { SimulatorBuildProductComposition } from './simulator-build-product-composition';
import { CoderProjectRuntimeService } from '../coder/coder-project-runtime.service';
import { CoderSimulatorSourceBridgeService } from '../coder/coder-simulator-source-bridge.service';
import { CodeEditorProProjectService } from '../../editors/code-editor-pro/services/code-editor-pro-project.service';
import { CoderSimulatorBuildExecutionPort } from './simulator-coder-build-execution-port';
import { createSimulatorCoderSourceReader } from './simulator-coder-source-reader';
import { SimulatorCoderEditorCallbackAuthority } from './simulator-coder-editor-callback-authority';
import { createSimulatorBuildExecutionSlot } from './simulator-build-callback-authority';

import {
  SimulatorBlocklyEditorCallbackAuthority,
} from './simulator-blockly-editor-callback-authority';

import {
  SimulatorEntitlementCallbackAuthority,
} from './simulator-entitlement-callback-authority';

import type {
  SimulatorActiveProjectBindingPort,
} from './simulator-build-execution-port';

import { createSimulatorElectronProjectArtifactFilePort } from './simulator-electron-project-artifact-file-port';
import { BlocklyService } from '../../editors/blockly-editor/services/blockly.service';

import { captureSimulatorProjectReadAuthority,
  type SimulatorCurrentProjectScope, type SimulatorProjectReadAuthorityCapture } from './simulator-current-project-scope';

const SIMULATOR_TOOL_ID = 'simulator';
const SIMULATOR_PROVIDER_MESSAGE_BUDGET = 4 * 1024 * 1024 + 16 * 1024;

/**
 * Registers Blockly's Project/Build/Editor/Entitlement callbacks for the independently
 * installed Simulator Subapp. It never acquires or controls the Child Tool
 * process; the generic Child Tool Host supplies and owns that lifecycle.
 */
@Injectable({ providedIn: 'root' })

export class SimulatorHostProviderProductService {
  private readonly buildExecutionSlot = createSimulatorBuildExecutionSlot();

  private unregister: (() => void) | null = null;

  constructor(
    private readonly registry: SubappHostProviderProductRegistryService,
    private readonly project: ProjectService,
    private readonly builder: BuilderService,
    private readonly hardwareIntent: ProjectHardwareIntentProviderService,
    private readonly entitlementAccount: SimulatorEntitlementAccountService,
    private readonly blockly: BlocklyService,
    private readonly projectDebug: ProjectDebugConfigurationService,
    private readonly ngZone: NgZone,
    private readonly demandSessions: AilyChatDemandSessionService,
    private readonly commands: CmdService,
    private readonly coder?: CoderProjectRuntimeService,
    private readonly coderPersistence?: CodeEditorProProjectService,
    private readonly coderSimulatorSources?: CoderSimulatorSourceBridgeService,
  ) {}

  ensureRegistered(): void {
    if (this.unregister) return;

    this.unregister = this.registry.register(SIMULATOR_TOOL_ID, {
      open: (context) => this.open(context),
    });
  }

  private async open(
    context: SubappHostProviderProductOpenContext,
  ): Promise<SubappHostProviderProductSession> {
    const scope = await this.openCurrentProjectScope(undefined, context.runtimePackagePath);
    const hardware = context.localSerial ? createSimulatorLocalSerialHostProvider(context.localSerial) : null;

    const network = context.localNetwork ? createSimulatorNetworkHostProviderAdapter({
      request: (request: HostNetworkProviderRequestV1, signal: AbortSignal) => context.localNetwork!.request(request as unknown as Record<string, unknown>, signal) as unknown as Promise<HostNetworkProviderResultV1>,
      close: () => context.localNetwork!.close(),
    }) : null;

    const gatt = context.localGatt ? createSimulatorGattHostProviderAdapter({
      bound: true,
      bindingState: (signal: AbortSignal) => context.localGatt!.bindingState(signal) as unknown as Promise<HostGattProducerStateV1>,
      request: (producerId: string, request: HostGattProviderRequestV1, signal: AbortSignal) => context.localGatt!.request(producerId, request as unknown as Record<string, unknown>, signal) as unknown as Promise<HostGattBoundProviderResultV1>,
      closeProducer: (producerId: string) => context.localGatt!.closeProducer(producerId),
      close: () => context.localGatt!.close(),
    }) : null;

    return bindProviderSession(context, [...(scope?.adapters ?? []), ...(hardware ? [hardware] : []), ...(network ? [network] : []), ...(gatt ? [gatt] : [])] as readonly SubappHostProviderAdapter[], async () => {
      const results = await Promise.allSettled([scope?.close(), hardware?.close?.(), network?.close(), gatt?.close()]);
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);

      if (errors.length) throw new AggregateError(errors, 'Simulator product resource cleanup requires retry.');
    }, gatt ? { [gatt.provider]: gatt.capabilities } : undefined);
  }

  /** Build the active code once before opening the Simulator, through Blockly's normal Builder. */
  async prepareCurrentProjectForSimulation(signal?: AbortSignal, options: { requestId?: string; clearCache?: boolean } = {}) {
    const scope = await this.openCurrentProjectScope(signal);

    if (!scope) throw new Error('请先打开一个 Blockly 或 Coder 项目。');

    const current = AbortSignal.any([scope.activation.signal, ...(signal ? [signal] : [])]);
    const requestId = options.requestId ?? `simulator-open-${crypto.randomUUID()}`;
    const isCoder = this.project.isAilyCodeProject(scope.activation.path);
    const cancel = () => { if (!isCoder) this.builder.cancelActiveBlocklyProjectBuild(requestId); };

    current.addEventListener('abort', cancel, { once: true });

    try {
      scope.requireCurrent();

      const scene = await scope.callbacks.readScene({
        projectIdentity: scope.projectIdentity,
        sceneId: scope.sceneId,
      }, current);

      if (scene.kind !== 'aily-project-scene-network-descriptor') {
        throw new Error('当前项目还没有电路场景，请先生成电路连线。');
      }

      const input = { requestId, graphSemanticRevision: scene.document.graphSemanticRevision, sceneDocument: scene.document };

      if (isCoder && !this.coder) throw new Error('Coder simulation builder is unavailable.');

      const result = isCoder
        ? await this.coder!.buildForSimulation(scope.activation.path, { ...input, signal: current, clearCache: options.clearCache })

        : await this.builder.buildActiveBlocklyProject({
          ...input, projectPath: scope.activation.path, clearCache: options.clearCache,
        });

      scope.requireCurrent();

      const context = await scope.callbacks.readContext({ projectIdentity: scope.projectIdentity }, current);

      if (!context.activeArtifactRevision) throw new Error('Builder 未生成当前项目的仿真固件。');

      await scope.callbacks.readArtifact({
        projectIdentity: scope.projectIdentity,
        artifactRevision: context.activeArtifactRevision,
      }, current);

      scope.requireCurrent();

      return result;
    } finally {
      current.removeEventListener('abort', cancel);
      await scope.close();
    }
  }

  /** The normal Browser caller borrows the same product construction as the
   * Native registration. No Runtime, project table or replacement owner is
   * created here; a same-path reload ends the original captured session. */
  async openCurrentProjectScope(
    signal?: AbortSignal,
    runtimePackagePath?: string,
  ): Promise<SimulatorCurrentProjectScope | null> {
    signal?.throwIfAborted();

    const captured = this.project.captureCurrentProjectActivation();
    const projectRoot = this.readActiveProjectRoot();

    if (!captured || !projectRoot || !sameProjectRoot(captured.path, projectRoot)) return null;

    const editorKind = this.project.isAilyCodeProject(projectRoot) ? 'coder' as const : 'blockly' as const;
    const lifetime = new AbortController();
    const activationSignal = AbortSignal.any([captured.signal, lifetime.signal, ...(signal ? [signal] : [])]);
    let closeRequested = false, closed = false, closing: Promise<void> | null = null;
    const pending = new Set<Promise<unknown>>();
    const cleanup = new Set<() => void | Promise<void>>();

    const requireCurrent = () => {
      activationSignal.throwIfAborted();

      if (closeRequested) throw new SimulatorHostProviderOperationError('cancelled');

      captured.requireCurrent();

      const current = this.readActiveProjectRoot();

      if (!current || !sameProjectRoot(current, projectRoot)) throw new SimulatorHostProviderOperationError('conflict');
    };

    function trackOriginal<T>(action: () => T | Promise<T>): Promise<T> {
      const original = Promise.resolve().then(action).finally(() => { pending.delete(original); });

      pending.add(original);
      void original.catch(() => { /* Observing rejection does not cancel or release the actual operation. */ });

      return original;
    }

    function run<T>(external: AbortSignal, action: (current: AbortSignal) => T | Promise<T>): Promise<T> {
      try { requireCurrent(); external.throwIfAborted(); }

      catch (error) { return Promise.reject(error); }

      const current = AbortSignal.any([activationSignal, external]);

      const original = Promise.resolve().then(() => { requireCurrent(); current.throwIfAborted(); return action(current); })
        .then(value => { requireCurrent(); current.throwIfAborted(); return value; })
        .finally(() => { pending.delete(original); });

      pending.add(original);
      void original.catch(() => { /* Original callbacks remain joined until their actual outcome. */ });

      return original;
    }
    function close(): Promise<void> {
      closeRequested = true;

      lifetime.abort(new DOMException('The caller closed its original Simulator product scope.', 'AbortError'));

      if (closed) return Promise.resolve();
      if (closing) return closing;

      const original = Promise.resolve().then(async () => {
        const failures: unknown[] = [];

        for (const release of [...cleanup]) {
          try { await release(); cleanup.delete(release); } catch (error) { failures.push(error); }
        }

        // Abort is an intent, not proof that an ignored file operation settled.
        // A composite callback may reject before a sibling file operation.
        // Join each original operation, including children started while a
        // currently pending callback unwinds after cancellation.
        while (pending.size) await Promise.allSettled([...pending]);

        if (failures.length) throw new AggregateError(failures, 'Original Simulator product cleanup remains unconfirmed.');

        closed = true;
      }).finally(() => { if (closing === original) closing = null; });

      closing = original;

      void original.catch(() => { /* Keep failed releases for retry on this exact scope. */ });

      return original;
    }

    const ended = () => {
      if (!closeRequested) void close().catch(error => console.error('Original Simulator product scope cleanup remains unconfirmed', error));
    };

    try {
      requireCurrent();

      const normalizedRoot = normalizeProjectRoot(projectRoot);
      const rootDigest = await sha256Text(normalizedRoot);

      requireCurrent();

      const projectIdentity = `project-v1-${rootDigest}`;
      const workspaceIdentity = `workspace-v1-${rootDigest}`;

      const activeProject: SimulatorActiveProjectBindingPort = {
        readActiveBinding: () => {
          try { requireCurrent(); } catch { return null; }

          const activeRoot = this.project.currentProjectPath;

          if (
            !activeRoot
            || this.project.isProjectOpening
            || (this.project.isAilyCodeProject(activeRoot) ? 'coder' : 'blockly') !== editorKind
            || !sameProjectRoot(activeRoot, projectRoot)
          ) {
            return null;
          }

          return {
            projectRoot,
            projectIdentity,
            sceneId: 'main',
            editorKind,
          };
        },
        isSameProjectRoot: sameProjectRoot,
      };

      const files = createSimulatorElectronProjectArtifactFilePort({
        path: {
          join: (...segments) => window['path'].join(...segments),
          resolve: (filePath) => window['path'].resolve(filePath),
          relative: (from, to) => window['path'].relative(from, to),
        },
        fs: {
          existsSync: (filePath) => window['fs'].existsSync(filePath),
          readFileBufferAsync: (filePath) => (
            trackOriginal(() => window['fs'].readFileBufferAsync(filePath))
          ),
          replaceProjectText: (request, assertCurrent) => (
            trackOriginal(() => window['fs'].replaceProjectText(request, assertCurrent))
          ),
          lstatSync: (filePath) => window['fs'].lstatSync(filePath),
          realpathAsync: (filePath) => trackOriginal(() => window['fs'].realpathAsync(filePath)),
        },
      });

      const coderSource = editorKind === 'coder' ? createSimulatorCoderSourceReader({
        requireCurrent,
        hasSavedProject: async () => this.coderPersistence?.hasSavedProject(projectRoot) ?? false,
        readManifest: () => JSON.parse(window['fs'].readFileSync(files.join(projectRoot, 'package.json'), 'utf8')),
        readEntry: (entry, nativeArduino) => window['fs'].readFileSync(
          files.join(projectRoot, ...(nativeArduino ? [] : ['sketch']), entry), 'utf8'),
        capture: (code, boardModule) => window['electronAPI'].builder.captureBuildSource({
          currentProjectPath: projectRoot, boardModule, code,
        }),
        readDelivery: () => {
          const filename = files.join(projectRoot, '.build', 'aily-build-delivery.json');

          return window['fs'].existsSync(filename) ? JSON.parse(window['fs'].readFileSync(filename, 'utf8')) : null;
        },
      }) : null;

      const readWorkspaceSource = async (signal: AbortSignal) => {
        if (coderSource) return coderSource.read(signal);
        if (signal.aborted) throw new SimulatorHostProviderOperationError('cancelled');
        if (!activeProject.readActiveBinding()) return null;

        const revision = this.blockly.getWorkspaceContentRevision();
        const code = this.blockly.getReusableGeneratedCode();

        if (code === null) return null;

        const sourceSha256 = await sha256Text(code);

        if (signal.aborted) throw new SimulatorHostProviderOperationError('cancelled');

        const isCurrent = () => (
          !!activeProject.readActiveBinding()
          && revision === this.blockly.getWorkspaceContentRevision()
          && code === this.blockly.getReusableGeneratedCode()
        );

        return isCurrent() ? { sha256: sourceSha256, isCurrent } : null;
      };

      const composition = new SimulatorBuildProductComposition({
        buildExecutionSlot: this.buildExecutionSlot,
        projectRoot,
        projectIdentity,
        workspaceIdentity,
        sceneId: 'main',
        files,
        activeProject,
        builderService: this.builder,
        readWorkspaceSource,
        isArtifactCurrent: async (artifact, signal) => {
          if (coderSource) return coderSource.isArtifactCurrent(artifact, signal);

          const source = await readWorkspaceSource(signal);

          if (!source || source.sha256 !== artifact.build.source.sha256 || !source.isCurrent()) return false;

          if (artifact.build.graph && window['builder']?.isolatedBuildExecutionVersion === 1) {
            const delivery = await window['ipcRenderer'].invoke('build-delivery-query', { projectPath: projectRoot,
              simulationGraphRevision: artifact.build.graph.graphSemanticRevision, expectedArtifactId: artifact.artifactId }).catch(() => null);
            return delivery?.status === 'source-current' && source.isCurrent();
          }
          return source.isCurrent();
        },
        ...(coderSource ? {
          createExecution: (readers) => {
            if (!this.coder) throw new Error('Coder simulation builder is unavailable.');

            return new CoderSimulatorBuildExecutionPort({ projectRoot, projectIdentity, sceneId: 'main',
              activeProject, builder: this.coder, ...readers });
          },
        } : {}),
      });

      cleanup.add(() => composition.close());

      const demonstrations = new SimulatorBoardDemonstrationProvider({ projectIdentity, projectRoot, workspaceIdentity, files,
        compile: async (board, graph, signal, program) => {
          const streamId = `board-demo-${crypto.randomUUID()}`;
          const script = window['path'].join(window['path'].getAilyChildPath(), 'scripts', 'compile-board-demonstration.js');
          let releasing: Promise<void> | null = null;

          const release = (): Promise<void> => {
            if (releasing) return releasing;

            const original = Promise.resolve().then(() => this.commands.kill(streamId)).then(stopped => {
              if (stopped !== true) throw new Error('Board demonstration process cleanup remains unconfirmed.');

              cleanup.delete(release);
            }).finally(() => { if (releasing === original) releasing = null; });

            releasing = original;

            return original;
          };

          cleanup.add(release);

          const cancel = () => { void release().catch(() => { /* Retain this original stream for cleanup retry. */ }); };
          let failed = false;
          let failure: unknown;

          signal.addEventListener('abort', cancel, { once: true });

          try {
            const result = await lastValueFrom(this.commands.spawn('node', [script, board.path, board.demoPath, window['path'].getAppDataPath(), graph, ...(program ? [program] : [])],
              { streamId, signal }, true));

            signal.throwIfAborted();

            if (result.type !== 'close' || result.code !== 0) throw new Error(result.stderr || 'Board demonstration compilation failed.');

            const line = result.stdout?.split(/\r?\n/).reverse().find(line => line.startsWith('AILY_DEMO_BUILD '));
            const built = line && JSON.parse(line.slice('AILY_DEMO_BUILD '.length));

            if (typeof built?.root !== 'string') throw new Error('Board demonstration compilation returned no Artifact directory.');

            return built.root;
          } catch (error) {
            failed = true;
            failure = error;

            throw error;
          } finally {
            signal.removeEventListener('abort', cancel);

            try { await release(); }
            catch (cleanupError) {
              if (failed) throw new AggregateError([failure, cleanupError], 'Board demonstration compilation and cleanup failed.');

              throw cleanupError;
            }
          }
        },
        assertCurrent: () => {
          if (!activeProject.readActiveBinding()) throw new SimulatorHostProviderOperationError('conflict');
        },
        readBoard: async signal => {
          const path = await this.project.getBoardPackagePath();
          const manifest = await this.project.getBoardPackageJson();

          if (!activeProject.readActiveBinding() || (this.project.getRuntimeBoardModule()
            && this.project.getRuntimeBoardModule() !== manifest.name)) throw new SimulatorHostProviderOperationError('conflict');

          const packagePath = runtimePackagePath;

          if (!packagePath) throw new SimulatorHostProviderOperationError('operation-failed', 'Simulator resources are unavailable.');

          const assets = files.join(packagePath, 'assets');

          const index = JSON.parse(new TextDecoder('utf-8', { fatal: true })
            .decode(await files.readFile(files.join(assets, 'demo-index.json'), signal)));

          const id = index[manifest.name];

          if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) {
            throw new SimulatorHostProviderOperationError('operation-failed', 'This board has no demonstration resources.');
          }

          return { id, path, demoPath: files.join(assets, id, 'demo'), name: manifest.name, version: manifest.version };
        },
      });

      cleanup.add(() => demonstrations.close());

      const editor = editorKind === 'blockly' ? new SimulatorBlocklyEditorCallbackAuthority({
        projectRoot,
        projectIdentity,
        sceneId: 'main',
        activeProject,
        source: {
          readState: (boundProjectRoot) => {
            const state = this.projectDebug.refresh(boundProjectRoot);

            return {
              sourceMapRevision: state.sourceMapRevision,
              sourcePath: state.artifactSourcePath,
              workspaceCurrent: state.buildConsistency === 'current',
            };
          },
          resolveBlockIdByGeneratedLine: (line) => (
            this.blockly.getBlockIdByGeneratedLine(line)
          ),
        },
        view: {
          hasBlock: (blockId) => this.blockly.hasWorkspaceBlock(blockId),
          showDebugBlock: (boundProjectRoot, blockId, focus) => {
            this.ngZone.run(() => {
              this.blockly.setDebugExecutionMarker(
                boundProjectRoot,
                blockId,
                { focus },
              );
            });
          },
          clearDebugBlock: (boundProjectRoot) => {
            this.ngZone.run(() => {
              this.blockly.clearDebugExecutionMarker(boundProjectRoot);
            });
          },
        },
      }) : coderSource && this.coderSimulatorSources ? new SimulatorCoderEditorCallbackAuthority({
        readArtifact: artifactRevision => run(activationSignal,
          signal => composition.readCurrentDebugArtifact(artifactRevision, signal)),
        editorPath: artifactPath => coderSource.editorPath(artifactPath),
        show: (path, line, sha256, focus) => this.coderSimulatorSources!.show(projectRoot, { path, line, sha256, focus }),
        clear: () => this.coderSimulatorSources!.clear(projectRoot),
      }) : null;

      cleanup.add(() => editor?.close());

      const entitlement = new SimulatorEntitlementCallbackAuthority({
        account: this.entitlementAccount,
      });

      cleanup.add(() => entitlement.close());

      const projectActivationSubscription =
        // An activation event itself revokes this capture. Do not depend on
        // whether other subscribers have already updated their selected state.
        this.project.projectActivation$.subscribe(ended);

      cleanup.add(() => projectActivationSubscription.unsubscribe());

      const callbacks = Object.freeze<SimulatorProjectHostProviderAdapterOptions>({
        ...(editorKind === 'blockly' ? {
        requestBoardDemonstrationCode: (request, current) => run(current, async signal => {
          const source = await demonstrations.read({ projectIdentity: request.projectIdentity, lessonId: request.lessonId }, signal);
          const lesson = source.script.lessons.find(item => item.id === request.lessonId);

          if (!lesson || source.boardPackageName !== request.boardPackageName || source.revision !== request.expectedRevision
            || source.sourceCode !== request.sourceCode || !activeProject.readActiveBinding()) {
            throw new SimulatorHostProviderOperationError('conflict');
          }

          const result = await this.demandSessions.sendLessonCode(projectRoot,
            `请根据「${source.script.title} / ${lesson.title}」的示例，把对应功能添加到当前项目代码中。先读取当前代码，保留已有功能，按当前开发板的引脚和库配置合并初始化与循环逻辑。不要整段覆盖项目代码，也不要修改课程示例文件。\n\n课程说明：${lesson.explanation}\n\n参考程序已作为资源附在本条消息中。`,
            `添加课程功能：${lesson.title}`, [{ type: 'file', name: 'demo.ino', content: source.sourceCode }], signal);

          if (!result.sessionId) throw new SimulatorHostProviderOperationError('operation-failed');

          return { projectIdentity: request.projectIdentity, lessonId: lesson.id, sessionId: result.sessionId };
        }),
        compileBoardDemonstration: (request, current) => run(current, signal => demonstrations.compile(request, signal)),
        readBoardDemonstration: (request, current) => run(current, signal => demonstrations.read(request, signal)),
        writeBoardDemonstration: (request, current) => run(current, signal => demonstrations.write(request, signal)),
        } satisfies Partial<SimulatorProjectHostProviderAdapterOptions> : {}),
        readContext: (request, current) => run(current, bound => composition.projectCallbacks.readContext(request, bound)),
        readScene: (request, current) => run(current, bound => composition.projectCallbacks.readScene(request, bound)),
        writeScene: (request, current) => run(current, bound => composition.projectCallbacks.writeScene(request, bound)),
        readArtifact: (request, current) => run(current, bound => composition.projectCallbacks.readArtifact(request, bound)),
        readArtifactChunk: (request, current) => run(current, bound => demonstrations.hasArtifactReference(request.artifactReference)
          ? demonstrations.readArtifactChunk(request, bound)
          : composition.projectCallbacks.readArtifactChunk(request, bound)),
        ...(editorKind === 'blockly' ? {
        readHardwareIntent: (request, current) => run(current, bound => this.hardwareIntent.resolve(request, bound)),
        readDebugConfiguration: (request, current) => run(current, bound => this.readProjectDebugConfiguration({
          request, signal: bound, projectRoot, projectIdentity, composition, activeProject,
        })),
        } satisfies Partial<SimulatorProjectHostProviderAdapterOptions> : {}),
      });

      const captureArtifactReadAuthority = (input: SimulatorProjectReadAuthorityCapture) => {
        return captureSimulatorProjectReadAuthority(input, {
          activation: activationSignal, projectIdentity, workspaceIdentity, requireCurrent,
          captureValidity: descriptor => composition.captureArtifactReadValidity(descriptor),
          readWorkspaceState: () => coderSource ? coderSource.readState()
            : ({ revision: this.blockly.getWorkspaceContentRevision(), code: this.blockly.getReusableGeneratedCode() }),
          readContext: async signal => callbacks.readContext({ projectIdentity }, signal),
        });
      };

      const bundle = createSimulatorHostProviderDispatcherAdapterBundle({
        project: callbacks,
        build: composition.buildCallbacks,
        ...(editor ? { editor: editor.callbacks } : {}),
        entitlement: entitlement.callbacks,
      });

      cleanup.add(() => bundle.close());

      let projectAdapter: SimulatorProjectHostProviderAdapter | null = null;

      cleanup.add(() => projectAdapter?.close());
      activationSignal.addEventListener('abort', ended, { once: true });
      cleanup.add(() => activationSignal.removeEventListener('abort', ended));
      requireCurrent();

      return Object.freeze({
        activation: Object.freeze({ path: captured.path, projectSessionId: captured.projectSessionId,
          signal: activationSignal, requireCurrent }),
        projectIdentity, workspaceIdentity, sceneId: 'main' as const,
        get project() { requireCurrent(); return projectAdapter ??= new SimulatorProjectHostProviderAdapter(callbacks); },
        callbacks, buildCallbacks: composition.buildCallbacks, ...(editor ? { editorCallbacks: editor.callbacks } : {}),
        entitlementCallbacks: entitlement.callbacks, adapters: bundle.adapters,
        requireCurrent, captureArtifactReadAuthority, close,
        snapshot: () => ({ closeRequested, closed, pendingOperations: pending.size, retainedCleanupSteps: cleanup.size,
          cleanupPending: closing !== null, WorkerPhysicalExitConfirmed: false as const,
          NodeBusinessACK: false as const, MainBusinessACK: false as const }),
      });
    } catch (error) {
      try { await close(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Simulator product scope creation and cleanup failed.'); }

      throw error;
    }
  }

  private readActiveProjectRoot(): string | null {
    const projectRoot = this.project.currentProjectPath;

    if (
      !projectRoot
      || this.project.isProjectOpening
    ) {
      return null;
    }

    return projectRoot;
  }

  private async readProjectDebugConfiguration(input: {
    request: SimulatorSubappHostProjectDebugConfigurationReadV1;
    signal: AbortSignal;
    projectRoot: string;
    projectIdentity: string;
    composition: SimulatorBuildProductComposition;
    activeProject: SimulatorActiveProjectBindingPort;
  }): Promise<SimulatorSubappHostProjectDebugConfigurationSnapshotV1> {
    if (input.signal.aborted) {
      throw new SimulatorHostProviderOperationError('cancelled');
    }

    const binding = input.activeProject.readActiveBinding();

    if (
      !binding
      || binding.projectIdentity !== input.projectIdentity
      || input.request.projectIdentity !== input.projectIdentity
      || !sameProjectRoot(binding.projectRoot, input.projectRoot)
    ) {
      throw new SimulatorHostProviderOperationError('conflict');
    }

    const context = await input.composition.projectCallbacks.readContext(
      { projectIdentity: input.projectIdentity },
      input.signal,
    );

    if (
      context.activeArtifactRevision !== input.request.artifactRevision
    ) {
      throw new SimulatorHostProviderOperationError('conflict');
    }

    const state = this.projectDebug.refresh(input.projectRoot);

    if (input.signal.aborted) {
      throw new SimulatorHostProviderOperationError('cancelled');
    }

    if (state.configurationError || state.sourceMapError) {
      throw new SimulatorHostProviderOperationError('operation-failed');
    }

    if (
      state.sourceMapRevision !== input.request.sourceMapRevision
      || state.buildConsistency === 'dirty'
    ) {
      throw new SimulatorHostProviderOperationError('conflict');
    }

    return {
      schemaVersion: 1,
      kind: 'aily-simulator-host-project-debug-configuration-snapshot',
      projectIdentity: input.projectIdentity,
      artifactRevision: input.request.artifactRevision,
      sourceMapRevision: input.request.sourceMapRevision,
      configuration: {
        ...state.configuration,
        breakpoints: state.configuration.breakpoints
          .filter((breakpoint) => (
            breakpoint.sourceMapRevision === input.request.sourceMapRevision
          ))
          .map((breakpoint) => ({ ...breakpoint })),
      },
    };
  }
}

async function bindProviderSession(
  context: SubappHostProviderProductOpenContext,
  adapters: readonly SubappHostProviderAdapter[],
  closeProduct: () => void | Promise<void>,
  capabilityAliases?: ConstructorParameters<typeof SubappHostProviderDispatcher>[0]['capabilityAliases'],
): Promise<SubappHostProviderProductSession> {
  const hostInstanceId = `simulator-host:${context.hostInstanceId}`;

  context.localNetwork?.bindHostInstanceId(hostInstanceId);

  const dispatcher = new SubappHostProviderDispatcher({
    hostInstanceId,
    adapters,
    ...(capabilityAliases ? { capabilityAliases } : {}),
    maxMessageBytes: SIMULATOR_PROVIDER_MESSAGE_BUDGET,
  });

  let unbind: (() => void) | null = null;

  // Each successful release is recorded independently. Closing intent remains
  // latched after a failure, while the exact failed release can be retried.
  const releases = new Set<() => void | Promise<void>>([
    () => dispatcher.close(),
    () => { unbind?.(); unbind = null; },
    closeProduct,
  ]);

  let closed = false, closing: Promise<void> | null = null;

  const close = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (closing) return closing;

    const original = Promise.resolve().then(async () => {
      const failures: unknown[] = [];

      for (const release of [...releases]) {
        try { await release(); releases.delete(release); }
        catch (error) { failures.push(error); }
      }

      if (failures.length) throw new AggregateError(failures, 'Simulator provider session cleanup remains unconfirmed.');

      closed = true;
    }).finally(() => { if (closing === original) closing = null; });

    closing = original;

    void original.catch(() => { /* Retain the original failed release for retry. */ });

    return original;
  };

  try {
    unbind = dispatcher.bindTransport(context.transport);
  } catch (error) {
    try { await close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Simulator provider binding and cleanup failed.'); }

    throw error;
  }

  return Object.freeze({ close });
}

function normalizeProjectRoot(projectRoot: string): string {
  const normalized = window['path'].resolve(projectRoot)
    .replaceAll('\\', '/')
    .replace(/\/+$/u, '');

  return isWindowsPath(normalized) ? normalized.toLowerCase() : normalized;
}

function sameProjectRoot(left: string, right: string): boolean {
  return normalizeProjectRoot(left) === normalizeProjectRoot(right);
}

function isWindowsPath(value: string): boolean {
  return /^[A-Za-z]:\//u.test(value);
}

async function sha256Text(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value),
  );

  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}
