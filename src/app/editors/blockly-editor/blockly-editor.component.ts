import type { CloudBoardProfile } from '../../utils/cloud-build-settings.utils';
import { readSavedAbiAfterRecoveryFailure, restoreAbsProjectCaches } from '../../integrations/blockly/abs/abs-project-open';
import { changedBoardKeys, forgetSavedBoardSelections, refreshLiveBoardDropdowns } from './services/blockly-board-dropdowns';
import { openAbsHostStorage } from '../../integrations/blockly/abs/abs-host-storage';
import { recoverAbsProjectOperation, settleAbsProjectOpen } from '../../integrations/blockly/abs/abs-project-restart';
import { AbsOperationJournal } from '../../integrations/blockly/abs/abs-operation-journal';
import { sameAbsSavedState } from '../../integrations/blockly/abs/abs-save-semantics';
import { prepareAbsLoadNormalization, bindAbsLoadNormalizationReadback, deferredAbsLoadNormalization,
  type AbsLoadNormalizationInput, type AbsLoadNormalizationDeferred } from '../../integrations/blockly/abs/abs-load-normalization';
import { ChangeDetectorRef, Component, inject, NgZone, OnDestroy, OnInit } from '@angular/core';
import { LibManagerComponent } from './components/lib-manager/lib-manager.component';
import { UiService, OnboardingService, NoticeService, OperationFailureNoticeService } from '@core/app-shell/public-api';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { ActivatedRoute } from '@angular/router';
import { ElectronService, CmdService, CrossPlatformCmdService } from '@core/platform/public-api';
import { NzMessageService } from 'ng-zorro-antd/message';
import { NzModalService } from 'ng-zorro-antd/modal';
import { ConfigService } from '@core/preferences/public-api';
import { NpmService, LocalLibrarySyncService, BlocklyLibraryPackageService } from '@domain/dependencies/public-api';
import {
  AILY_BLOCKLY_USED_LIBRARIES_FIELD,
  BlocklyProjectDocument,
  BlocklyService,
  BlocklyUsedLibraryManifest,
  BlocklyUsedLibraryManifestEntry,
} from './services/blockly.service';
import { BlocklyComponent } from './components/blockly/blockly.component';
import { _ProjectService } from './services/project.service';
import { _UploaderService } from './services/uploader.service';
import { _BuilderService } from './services/builder.service';
import { BitmapUploadService } from './services/bitmap-upload.service';
import { BoardAuthPromptService, hasBlocklyProjectLoadNotice, ProjectService, projectDataRuntime, ProjectDataError, type AilyDataRef, type DeferredProjectDataNormalization } from '@domain/project/public-api';
import { BlocklyOpeningFields } from './services/blockly-opening-fields';
import type { BlocklyWorkspaceEditLease } from './services/blockly-workspace-edit-lease';
import { DevToolComponent } from './components/dev-tool/dev-tool.component';
import { BLOCKLY_ONBOARDING_CONFIG } from '../../configs/onboarding.config';
import { CodeViewerIpcService } from './services/code-viewer-ipc.service';
import { MissingLibInfo, PasteInstallDialogComponent } from './components/paste-install-dialog/paste-install-dialog.component';
import { Subscription } from 'rxjs';
import { createBrowserFrameBudget } from '@shared/public-api';
import { projectResourceGc } from './services/project-resource-gc.service';
import { BlocklyGeneratorRuntimeService } from './services/blockly-generator-runtime.service';
import { isBuildWorkspaceBusyError } from './services/generated-code-artifacts';
import { canTransferProjectAbi } from './utils/project-abi-transfer';
import { assertKnownMissingLibraryRecoverySources, installMissingLibrariesManaged, type MissingLibraryInstall } from './services/missing-project-libraries';
import { readManagedLibraryEnvironment } from '../../services/domains/project/project-managed-library-environment';
import { projectDependencyInstallDiagnostic } from '../../utils/project-dependency-diagnostic.utils';
import { sha256Hex } from '../../utils/crypto.utils';
import {
  normalizeProjectMode,
} from '@shared/public-api';

/** The libraries and toolbox are valid; the saved workspace must stay unopened. */
class ProjectToolboxOnlyLoadError extends Error {
  constructor(message: string, readonly blocklyProjectLoadNotice = false) { super(message); }
}
class ReportedProjectDependencyError extends Error {
  readonly blocklyProjectLoadNotice = true;
}
type ProjectDependencySession = ReturnType<ProjectService['getProjectDependencySession']>;
type BlocklyLibraryInstallFailure = { name: string; spec: string; message: string };
type IsolatedLibraryChange = { action: 'install' | 'remove'; package: string; expectedAbiSha256?: string };

@Component({
  selector: 'app-blockly-editor',
  imports: [
    BlocklyComponent,
    LibManagerComponent,
    TranslateModule,
    DevToolComponent,
  ],
  providers: [_BuilderService, _UploaderService, BitmapUploadService],
  templateUrl: './blockly-editor.component.html',
  styleUrl: './blockly-editor.component.scss',
})
export class BlocklyEditorComponent implements OnInit, OnDestroy {
  showLibraryManager = false;
  private releasePreprocessSaveGuard?: () => void;

  private readonly packageJsonWatchDebounceMs = 300;
  /** 会话/检查点恢复会短暂改写 package.json，移除告警需等依赖集合稳定后再确认。 */
  private readonly removedLibrarySettleMs = 1200;
  private readonly pendingLibraryLoadRetryMs = 1000;
  private readonly maxPendingLibraryLoadAttempts = 120;
  private readonly pendingBoardReloadRetryMs = 1000;
  private readonly maxPendingBoardReloadAttempts = 120;
  private readonly projectLoadedCodeRefreshDelayMs = 1000;
  private packageJsonWatcherDispose: (() => void) | null = null;
  private packageJsonWatchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private removedLibrarySettleTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingLibraryLoadTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingBoardReloadTimer: ReturnType<typeof setTimeout> | null = null;
  private projectLoadedCodeRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private projectLoadedCodeRefreshSequence = 0;
  private watchedPackageJsonProjectPath: string | null = null;
  private watchedPackageJsonSignature = '';
  private watchedLibraryDependencies = new Map<string, string>();
  private watchedBoardDependencies = new Map<string, string>();
  private pendingLibraryDependencies = new Set<string>();
  private pendingRemovedLibraryDependencies = new Set<string>();
  private pendingLibraryLoadAttempts = new Map<string, number>();
  private pendingLibraryLoadInProgress = false;
  private pendingBoardDependencyReload: {
    projectPath: string;
    addedBoardNames: string[];
    previousBoardNames: string[];
    attempts: number;
  } | null = null;
  private boardDependencyReloadInProgress = false;
  private boardConfigUpdatedSubscription: Subscription | null = null;
  private runtimeCdcEnabled: boolean | undefined;
  private loadedProjectPath: string | null = null;
  private toolboxOnlyProjectPath: string | null = null;
  private toolboxReadyProjectPath: string | null = null;
  private isolatedLibraryInstallFailures = new Map<string, BlocklyLibraryInstallFailure>();
  private isolatedPreviewDocument?: BlocklyProjectDocument;
  private isolatedPreviewAbi?: string;
  private releaseIsolatedLibraryRepair?: () => void;
  private openingRead?: {
    session: ProjectDependencySession;
    owner: () => void;
    saved?: { text: string; abi: unknown };
    close: () => void;
  };
  private projectLoadSequence = 0;
  private projectRouteSubscription: Subscription | null = null;

  devmode;

  get developerMode(): boolean {
    const devmode = (this.configService.data as any).devmode;
    return typeof devmode === 'boolean' ? devmode : !!devmode?.enabled;
  }

  constructor(
    private cd: ChangeDetectorRef,
    private uiService: UiService,
    private activatedRoute: ActivatedRoute,
    private blocklyService: BlocklyService,
    private electronService: ElectronService,
    private message: NzMessageService,
    private modal: NzModalService,
    private configService: ConfigService,
    private npmService: NpmService,
    private cmdService: CmdService,
    private crossPlatformCmdService: CrossPlatformCmdService,
    private projectService: ProjectService,
    private _projectService: _ProjectService,
    private _builderService: _BuilderService,
    private _uploadService: _UploaderService,
    private onboardingService: OnboardingService,
    private translate: TranslateService,
    private noticeService: NoticeService,
    private ngZone: NgZone,
    private localLibrarySyncService: LocalLibrarySyncService,
    private codeViewerIpcService: CodeViewerIpcService,
    private blocklyLibraryPackageService: BlocklyLibraryPackageService,
    private generatorRuntime: BlocklyGeneratorRuntimeService,
    private boardAuthPrompt: BoardAuthPromptService,
  ) { }

  ngOnInit(): void {
    this.projectRouteSubscription = this.activatedRoute.queryParams.subscribe(async (params) => {
      this.openingRead?.close();
      const sequence = ++this.projectLoadSequence;
      if (params['path']) {
        const requestedProjectPath = params['path'];
        let dataSession: string | null = null;
        const isCurrent = () => sequence === this.projectLoadSequence
          && (dataSession === null || projectDataRuntime.getSessionToken() === dataSession);
        const assertCurrent = () => {
          if (!isCurrent() || this.projectService.currentProjectPath !== requestedProjectPath) {
            throw new ProjectDataError('cancelled', 'Project load was superseded by another project session.');
          }
        };
        console.log('project path', requestedProjectPath);
        try {
          if (this.toolboxOnlyProjectPath) {
            this.abortFailedProjectLoad();
            this.toolboxOnlyProjectPath = null;
          }
          if (
            this.loadedProjectPath
            && this.loadedProjectPath !== requestedProjectPath
            && this.generatorRuntime.isActive()
          ) {
            await this.projectService.projectOpen(requestedProjectPath);
            return;
          }
          this._projectService.currentProjectPath = requestedProjectPath;
          this.toolboxReadyProjectPath = null;
          // ProjectService already owns the view after a normal navigation.
          // Confirming that route must preserve the original activation revision.
          if (this.projectService.currentProjectPath !== requestedProjectPath) {
            this.projectService.currentProjectPath = requestedProjectPath;
          }
          this.projectService.beginBlocklyProjectLoad(requestedProjectPath);
          projectDataRuntime.configure(params['path']);
          dataSession = projectDataRuntime.getSessionToken();
          await this.loadProject(requestedProjectPath, assertCurrent);
          assertCurrent();
          this.loadedProjectPath = requestedProjectPath;
        } catch (error) {
          // An old normalization/publication may finish after navigation. It must
          // neither load into nor tear down the new project's workspace/Realm.
          if (!isCurrent() || (dataSession !== null && this.projectService.currentProjectPath !== requestedProjectPath)) return;
          const cancellation = error as { code?: string; reason?: string };
          if (cancellation?.code === 'PROJECT_DEPENDENCY_CANCELLED'
            && cancellation.reason !== 'compile-settings-changed') return;
          if (error instanceof ProjectToolboxOnlyLoadError || this.toolboxReadyProjectPath === requestedProjectPath) {
            this.toolboxOnlyProjectPath = requestedProjectPath;
            this.clearProjectLoadedCodeRefreshTimer();
            this.stopPackageJsonDependencyWatch();
            this.localLibrarySyncService.stop();
          } else {
            this.abortFailedProjectLoad();
          }
          this.reportProjectLoadFailure(requestedProjectPath, error);
        }
      } else {
        this.message.error('没有找到项目路径');
      }
    });

    this._projectService.init();
    this._builderService.init();
    this.releasePreprocessSaveGuard = this._projectService.bindPreprocessSaveGuard(
      path => this._builderService.pauseBackgroundPreprocessForSave(path),
    );
    this._uploadService.init();
    this.boardConfigUpdatedSubscription = this.projectService.boardConfigUpdatedSubject.subscribe((boardConfig) => {
      this.applyRuntimeBoardConfig(boardConfig);
    });
    this.boardConfigUpdatedSubscription.add(this.projectService.cloudBoardHydratedSubject.subscribe(boardConfig => {
      this.applyRuntimeBoardConfig(boardConfig, true);
    }));

    // 阻止鼠标按键前进后退
    window.history.replaceState(null, '', window.location.href);
    window.history.pushState(null, '', window.location.href);
  }

  private abortFailedProjectLoad(): void {
    this.loadedProjectPath = null;
    this.toolboxReadyProjectPath = null;
    this.clearProjectLoadedCodeRefreshTimer();
    this.stopPackageJsonDependencyWatch();
    this.localLibrarySyncService.stop();
    try {
      // Runtime isolation teardown requires workspace disposal before the host
      // checkpoint and iframe Realm are released. BlocklyService.reset owns
      // that ordering and also unregisters project-owned Data Slots.
      this.blocklyService.reset();
    } finally {
      try {
        // Idempotent safeguard: if a project-defined workspace dispose hook
        // throws inside reset(), the tainted iframe Realm must still be gone.
        this.generatorRuntime.destroy();
      } finally {
        projectDataRuntime.reset();
      }
    }
  }

  private formatProjectLoadError(error: unknown): string {
    if (error instanceof ProjectDataError) {
      const diagnostics = Array.isArray(error.details?.['diagnostics'])
        ? error.details['diagnostics'] as Array<Record<string, unknown>>
        : [];
      const first = diagnostics[0];
      if (first) {
        const owner = [first['blockType'], first['fieldName']].filter(Boolean).join('.');
        const actual = Number(first['canonicalLength']);
        const threshold = Number(first['threshold']);
        const size = Number.isFinite(actual) ? `${actual} bytes` : 'unknown size';
        const limit = Number.isFinite(threshold) ? `${threshold} bytes` : 'the configured limit';
        return `项目数据加载失败：${owner || first['jsonPointer'] || 'unknown field'} 为 ${size}，超过 ${limit}。`;
      }
      return `项目数据加载失败：${error.message}`;
    }
    return `加载项目失败：${error instanceof Error ? error.message : String(error)}`;
  }

  private reportProjectLoadFailure(projectPath: string, error: unknown): void {
    const detail = this.formatProjectLoadError(error);
    if (!hasBlocklyProjectLoadNotice(error)) {
      this.noticeService.update({
        projectPath,
        title: this.translate.instant('PROJECT.CANNOT_OPEN_PROJECT').trim().replace(/[:：]$/, ''),
        text: error instanceof Error ? error.message : detail,
        detail,
        state: 'error',
      });
    }
    // Blockly mirrors console.error into another actionable notice. Keep the
    // original diagnostics in the console without replacing the right-side card.
    console.warn('加载项目失败', error);
    this.uiService.updateFooterState({ owner: 'blockly-project-load', text: '' });
    const code = (error as { code?: string } | null)?.code;
    this.projectService.markBlocklyProjectLoadFailed(projectPath, detail,
      code === 'ABS_OPERATION_LOCATION_UNPROVEN' ? code : undefined, true);
  }

  ngOnDestroy(): void {
    this.openingRead?.close();
    this.releaseIsolatedLibraryRepair?.();
    this.releasePreprocessSaveGuard?.();
    this.releasePreprocessSaveGuard = undefined;
    ++this.projectLoadSequence;
    this.projectRouteSubscription?.unsubscribe();
    this.projectRouteSubscription = null;
    this.boardConfigUpdatedSubscription?.unsubscribe();
    this.boardConfigUpdatedSubscription = null;
    this.uiService.closeTool('code-viewer');
    this.clearProjectLoadedCodeRefreshTimer();
    this.localLibrarySyncService.stop();
    this.stopPackageJsonDependencyWatch();
    this._projectService.destroy();
    this._builderService.cancel();
    this._builderService.destroy();
    this._uploadService.cancel();
    this._uploadService.destroy();
    this.codeViewerIpcService.clear();
    this.electronService.setTitle(this.configService.getApplicationName());
    this.blocklyService.reset();
    projectDataRuntime.reset();
  }

  /** Read the saved ABI in parallel with the dependency worker. This read
   * has no publication authority. Recovery and a fresh disk read still decide
   * which bytes to open and only identical bytes can reuse the parsed object. */
  private startOpeningRead(projectPath: string, session: ProjectDependencySession, check: () => void): void {
    this.openingRead?.close();
    const controller = new AbortController();
    const close = () => {
      session.signal.removeEventListener('abort', close);
      controller.abort();
      if (this.openingRead === read) {
        this.openingRead = undefined;
      }
    };
    const read: NonNullable<BlocklyEditorComponent['openingRead']> = { session, owner: check, close };
    this.openingRead = read;
    session.signal.addEventListener('abort', close, { once: true });
    void (async () => {
      const text = await this.electronService.readFileAsync(this.electronService.pathJoin(projectPath, 'project.abi'));
      if (this.openingRead !== read) return;
      check();
      const abi = await this.parseProjectAbiContent(text, controller.signal);
      if (this.openingRead !== read) return;
      read.saved = { text, abi };
    })().catch(close);
  }

  async loadProject(projectPath, assertCurrent: () => void = () => {}) {
    // A direct renderer refresh can reach this route before stored cloud
    // preferences and their login state have settled.
    await this.configService.initializeProjectCompileBackend();
    assertCurrent();
    const session = this.projectService.getProjectDependencySession(projectPath);
    const assertSession = () => {
      assertCurrent();
      this.projectService.assertProjectDependencySession(session);
    };
    const onRetryInstall = this.createDependencyLoadRetry(projectPath, session);
    try {
      await this.projectService.runProjectDependencyTask(session, () => this.prepareProject(projectPath, session, assertSession, onRetryInstall));
    } finally {
      if (this.openingRead?.owner === assertSession) this.openingRead.close();
      this.projectService.finishProjectDependencyPreparation(session);
    }
  }

  private createDependencyLoadRetry(projectPath: string, session: ProjectDependencySession): () => void {
    const sequence = this.projectLoadSequence;
    const view = this.projectService.projectViewRevision;
    const ownsProjectView = () => sequence === this.projectLoadSequence && view === this.projectService.projectViewRevision
      && this.projectService.currentProjectPath === projectPath;
    let pending = false;
    return () => {
      if (pending || !ownsProjectView() || this.projectService.isProjectOpening
        || this.projectService.isProjectTransitionInProgress(projectPath)
        || !this.projectService.getBlocklyProjectLoadStatus(projectPath).error) return;
      try {
        this.projectService.assertProjectDependencySession(session);
        this.projectService.assertActiveProjectDirectory(projectPath);
      } catch { return; }
      pending = true;
      void this.projectService.projectOpen(projectPath, { reason: 'reload', saveBeforeReload: false }).catch(error => {
        // A new editor reports a repeated install failure and owns its own retry.
        if (ownsProjectView() && !hasBlocklyProjectLoadNotice(error)) {
          this.message.error(projectDependencyInstallDiagnostic(error) || this.translate.instant('NPM.INSTALL_FAILED_TITLE'));
        }
      }).finally(() => { pending = false; });
    };
  }

  private async prepareProject(projectPath: string, session: ProjectDependencySession, assertCurrent: () => void,
    onRetryInstall?: () => void,
  ) {
    assertCurrent();
    this.stopPackageJsonDependencyWatch();
    this.clearProjectLoadedCodeRefreshTimer();
    this.releaseIsolatedLibraryRepair?.();
    this.releaseIsolatedLibraryRepair = undefined;
    // 打开时按已保存的根清单恢复未保存的库安装状态。
    const libraryWritesDeferred = await this.restoreSavedLibrariesForOpen(projectPath, assertCurrent);
    assertCurrent();
    // 加载项目package.json
    let packageJson = JSON.parse(
      this.electronService.readFile(`${projectPath}/package.json`),
    );
    // package.json.devmode 是项目模式的唯一来源；旧项目缺失时保持 Arduino 兼容。
    this.devmode = normalizeProjectMode(packageJson) || 'arduino';
    // 与 Aily Code（code-editor-pro）共用：node_modules 不齐则 npm install
    const hasMissingLocalLibrary = [...this.getDeclaredBlocklyLibraryDependencies(packageJson)]
      .some(([name, version]) => version.startsWith('file:')
        && !this.isBlocklyLibraryPackageReady(projectPath, name));
    if (!libraryWritesDeferred && !hasMissingLocalLibrary && typeof this.electronService.readFileAsync === 'function') {
      this.startOpeningRead(projectPath, session, assertCurrent);
    }
    // Python 项目在库管理器使用前按需加载 Linux 目录；Arduino 继续使用启动时的默认目录。
    await this.configService.ensureLibraryListForProject(packageJson);
    assertCurrent();

    this.electronService.setTitle(`${this.configService.getApplicationName()} - ${packageJson.nickname || packageJson.name}`);
    // 添加到最近打开的项目
    this.projectService.addRecentlyProject({
      name: packageJson.name,
      path: projectPath,
      nickname: packageJson.nickname || packageJson.name,
    });
    // 设置当前项目路径和package.json数据
    this.applyProjectPackageJson(packageJson);
    const host = window['libraryDependencies'];
    const readBoard = async () => {
      await this.projectService.loadBoardMenuConfig(assertCurrent);
      assertCurrent();
      const board = await this.projectService.resolveBoardConfigForRuntime(undefined, null);
      assertCurrent();
      return board;
    };
    let installedBoard: Awaited<ReturnType<typeof readBoard>> | undefined;
    let npmFailure: { detail: string; stage: 'install' | 'sources' } | undefined;
    const dependenciesInstalled = hasMissingLocalLibrary ? false : libraryWritesDeferred
      ? await this.npmService.installedOk(projectPath, session)
      : await this.npmService.ensureProjectDependenciesInstalled(projectPath, {
        deferSuccessNotice: true,
        onRetryInstall,
        readInstalledBoard: async () => { installedBoard = await readBoard(); },
        onProjectInstallFailure: (detail, stage) => { npmFailure = { detail, stage }; },
      }, session);
    assertCurrent();
    if (!dependenciesInstalled && this.openingRead?.session === session) this.openingRead.close();
    const isolatedLibraries = new Map<string, BlocklyLibraryInstallFailure>();
    this.isolatedLibraryInstallFailures = isolatedLibraries;
    this.isolatedPreviewDocument = undefined;
    this.isolatedPreviewAbi = undefined;
    if (!dependenciesInstalled && !hasMissingLocalLibrary) {
      let failureDetail = npmFailure?.detail;
      if (!libraryWritesDeferred && npmFailure?.stage === 'install' && typeof host?.reconcileBlocklyLibraries === 'function') {
        try {
          for (const [name, failure] of await this.reconcileBlocklyLibraries(projectPath, packageJson, session, assertCurrent)) {
            isolatedLibraries.set(name, failure);
          }
          failureDetail = undefined;
        } catch (error) {
          assertCurrent();
          const detail = projectDependencyInstallDiagnostic(error);
          failureDetail = [...new Set([npmFailure.detail, detail].filter(Boolean))].join('\n');
        }
      }
      if (failureDetail) {
        this.noticeService.update({
          projectPath,
          title: this.translate.instant('NPM.INSTALL_FAILED_TITLE'),
          text: this.translate.instant('NPM.BOARD_DEPS_INSTALL_FAILED'),
          detail: failureDetail,
          state: 'error',
          ...(onRetryInstall ? { onRetry: onRetryInstall } : {}),
        });
        throw new ReportedProjectDependencyError('项目依赖安装未完成，无法继续加载 Blockly 项目。');
      }
      if (libraryWritesDeferred || !npmFailure) {
        throw new Error('项目依赖安装未完成，无法继续加载 Blockly 项目。');
      }
    }

    const missingDeclaredLibraries: string[] = [];
    let dependencyInstallError = '';
    // The normal preparation has already verified every declared dependency.
    // Only the missing-local-library path bypasses it and needs a separate check.
    const needsDependencyRepair = hasMissingLocalLibrary && !await this.npmService.installedOk(projectPath, session);
    assertCurrent();
    if (needsDependencyRepair) {
      const preparation = this.noticeService.beginPreparation({
        title: this.translate.instant('NPM.INSTALLING_TITLE'),
        text: this.translate.instant('BLOCKLY_EDITOR.INSTALLING_DEPS'),
        state: 'doing',
        icon: 'fa-light fa-cubes',
        showProgress: false,
      }, false);
      try {
        // 项目依赖安装随 devmode 选择 Linux 仓库；Arduino 项目不附加专用 registry。
        const host = window['libraryDependencies'];
        if (host?.environmentVersion !== 2 || typeof host.reconcile !== 'function') throw new Error('The matching dependency environment publisher is unavailable.');
        const registry = this.configService.getNpmRegistryForProject(packageJson);
        await host.reconcile(projectPath, { options: registry ? { '@aily-project:registry': registry } : {} });
      } catch (error) {
        assertCurrent();
        dependencyInstallError = projectDependencyInstallDiagnostic(error);
      } finally {
        preparation?.close();
      }
      assertCurrent();
      const installedAfterAttempt = await this.npmService.installedOk(projectPath);
      assertCurrent();
      if (!installedAfterAttempt) {
        packageJson = this.readProjectPackageJson(projectPath) || packageJson;
        this.applyProjectPackageJson(packageJson);

        const missingDependencies = this.getMissingDeclaredDependencies(projectPath, packageJson);
        const missingLibraries = missingDependencies.filter((name) => this.isBlocklyLibraryPackageName(name));
        const blockingDependencies = missingDependencies.filter((name) => !this.isBlocklyLibraryPackageName(name));

        if (missingLibraries.length === 0 || blockingDependencies.length > 0) {
          const declared = { ...packageJson.dependencies, ...packageJson.devDependencies };
          const missingSpecs = missingDependencies.map(name => {
            const version = declared[name];
            return typeof version === 'string' && /^[\d^~.*<>=vV|xX -]+$/.test(version) ? `${name}@${version}` : name;
          });
          const missingDependencyDetail = missingDependencies.length > 0
            ? `缺失依赖：${missingSpecs.join(', ')}`
            : 'npm install 执行完成但依赖检查未通过';
          this.noticeService.update({
            projectPath,
            title: this.translate.instant('NPM.INSTALL_FAILED_TITLE'),
            text: this.translate.instant('NPM.BOARD_DEPS_INSTALL_FAILED'),
            detail: dependencyInstallError ? `${dependencyInstallError}\n${missingDependencyDetail}` : missingDependencyDetail,
            state: 'error',
            sendToLog: true,
            ...(onRetryInstall ? { onRetry: onRetryInstall } : {}),
          });
          throw new ReportedProjectDependencyError(`项目依赖不完整，无法继续加载：${missingDependencyDetail}`);
        }

        missingDeclaredLibraries.push(...missingLibraries);
        console.warn('[ProjectLoad] opening missing Blockly library recovery:', missingLibraries);
      }
    }
    // 3. 加载开发板module中的board.json
    this.uiService.updateFooterState({
      owner: 'blockly-project-load',
      state: 'doing',
      text: this.translate.instant('BLOCKLY_EDITOR.LOADING_BOARD_CONFIG'),
    });
    const boardJson = installedBoard ?? await readBoard();
    assertCurrent();

    this.projectService.currentBoardConfig = boardJson;
    this.blocklyService.boardConfig = boardJson;
    window['boardConfig'] = boardJson;
    this.runtimeCdcEnabled = !!boardJson?._cdcEnabled;
    // 4. 加载blockly library
    this.uiService.updateFooterState({
      owner: 'blockly-project-load',
      state: 'doing',
      text: this.translate.instant('BLOCKLY_EDITOR.LOADING_BLOCKLY_LIB'),
    });
    // 获取项目目录下的所有blockly库
    const libraryModuleList = (
      await this.npmService.getAllInstalledLibraries(projectPath)
    ).map((item) => item.name).filter(name => !isolatedLibraries.has(name));
    assertCurrent();

    await this.blocklyService.waitForWorkspace(session.signal);
    assertCurrent();
    this.generatorRuntime.updateContext({
      projectPath,
      boardConfig: boardJson,
      packageJson,
      projectService: this.projectService,
    });

    await this.blocklyService.withToolboxRefreshBatch(async () => {
      const budget = createBrowserFrameBudget({ budgetMs: 16 });
      for (let index = 0; index < libraryModuleList.length; index++) {
        // Keep generator dependencies ordered and flush only the final toolbox.
        if (index) {
          await budget.checkpoint('project.open.libraries');
          assertCurrent();
        }
        const libPackageName = libraryModuleList[index];
        this.uiService.updateFooterState({
          owner: 'blockly-project-load',
          state: 'doing',
          text: this.translate.instant('BLOCKLY_EDITOR.LOADING_LIB', {
            name: libPackageName,
          }),
        });
        await this.blocklyService.loadLibrary(libPackageName, projectPath);
        assertCurrent();
      }
    });
    assertCurrent();
    this.toolboxReadyProjectPath = projectPath;
    const loadPrepared = (currentSession: ProjectDependencySession, check: () => void) => this.loadPreparedProject(
      projectPath, this.readProjectPackageJson(projectPath) || packageJson, boardJson, currentSession, check,
      isolatedLibraries, missingDeclaredLibraries, dependencyInstallError,
    );
    if (isolatedLibraries.size) this.showIsolatedLibraries(projectPath, isolatedLibraries, loadPrepared);
    await loadPrepared(session, assertCurrent);
  }

  private async loadPreparedProject(projectPath: string, packageJson: any,
    boardJson: Awaited<ReturnType<ProjectService['resolveBoardConfigForRuntime']>>, session: ProjectDependencySession,
    assertCurrent: () => void, isolatedLibraries: ReadonlyMap<string, BlocklyLibraryInstallFailure>,
    missingDeclaredLibraries: readonly string[], dependencyInstallError: string,
  ): Promise<void> {
    // 5. 加载project.abi数据
    this.uiService.updateFooterState({
      owner: 'blockly-project-load',
      state: 'doing',
      text: this.translate.instant('BLOCKLY_EDITOR.LOADING_BLOCKLY_PROGRAM'),
    });
    const {
      document: projectDocument,
      usedBoardTemplate: usedBoardTemplateAbi,
      diskText, completeAbs, loadNormalization, deferredNormalization, recoveredOperation,
    } = await this.loadProjectAbiDocument(projectPath, assertCurrent, session.signal);
    assertCurrent();

    if (this.openingRead?.session === session) this.openingRead.close();
    const missingProjectLibraries = this.getMissingProjectLibraries(projectPath, packageJson, projectDocument)
      .filter(lib => !isolatedLibraries.has(lib.name));
    if (missingProjectLibraries.length > 0) {
      const restored = await this.restoreMissingProjectLibraries(projectPath, missingProjectLibraries, session);
      assertCurrent();
      if (!restored) {
        this.handleMissingProjectLibrariesCancelled(missingProjectLibraries);
        throw new ProjectToolboxOnlyLoadError(`项目缺少仍在使用的积木库：${missingProjectLibraries.map((lib) => lib.name).join(', ')}`, true);
      }

      packageJson = this.readProjectPackageJson(projectPath) || packageJson;
      this.applyProjectPackageJson(packageJson);
      await this.loadInstalledBlocklyLibraries(projectPath);
      assertCurrent();
    }

    await this.waitForNextFrame(session.signal);
    assertCurrent();
    const missingBlockDefinitions = this.blocklyService.getMissingBlockDefinitions(projectDocument);
    if (missingBlockDefinitions.length > 0) {
      if (isolatedLibraries.size) {
        this.isolatedPreviewDocument = projectDocument;
        this.isolatedPreviewAbi = diskText;
        this.showIsolatedLibraryNotice(isolatedLibraries, false);
        this.blocklyService.showMissingLibraryProjectPreview(projectDocument);
        throw new ProjectToolboxOnlyLoadError(
          `积木定义缺失：${missingBlockDefinitions.join(', ')}。请在工具箱重试异常库以恢复完整画布。`, true,
        );
      }
      throw new ProjectToolboxOnlyLoadError(
        `积木定义缺失：${missingBlockDefinitions.join(', ')}。已加载可用工具箱；请恢复对应积木库后重新打开项目。`,
      );
    }
    // Recovery, schema publication and templates must first establish their
    // own disk generation. Only ordinary opens may edit the live first batch.
    const openingFields = recoveredOperation || usedBoardTemplateAbi || loadNormalization || deferredNormalization
      ? undefined : new BlocklyOpeningFields(assertCurrent, () => this.uiService.updateFooterState({
          owner: 'blockly-project-load', state: 'doing',
          text: this.translate.instant('BLOCKLY_EDITOR.OPENING_FIELDS'),
        }));
    const loadLease = this.blocklyService.acquireWorkspaceEditLease({ openingFields });
    try {
      await this.ngZone.runOutsideAngular(() =>
        this.blocklyService.loadProjectDocumentForOpen(projectDocument, loadLease, () => {
          assertCurrent();
          this.projectService.markBlocklyLoadProgress(projectPath);
        }, this.projectService.isCloudBuild()));
      assertCurrent();
      // Comments settle after rendering. Keep queued pointer/keyboard input out
      // of this frame gap: a drag can detach a child before /roots admission.
      await this.waitForNextFrame(session.signal);
      assertCurrent();
      loadLease.assertCurrent();
      if (recoveredOperation) {
        await this._projectService.rememberRecoveredProject(projectPath, diskText, projectDocument, loadLease);
        await recoveredOperation(loadLease);
      } else this._projectService.rememberLoadedProject(projectPath, diskText, projectDocument, loadLease);
      if (loadNormalization && !bindAbsLoadNormalizationReadback(loadNormalization,
        this.blocklyService.captureProjectSnapshot(loadLease))) {
        throw new Error('The normalized native load acknowledgement could not be bound to its original snapshot.');
      }
      loadLease.openingFields?.commit();
    } catch (error) {
      if (openingFields?.changed) this.message.warning(this.translate.instant('BLOCKLY_EDITOR.OPENING_EDITS_CANCELLED'));
      throw error;
    } finally {
      try { openingFields?.dispose(); } finally { loadLease.release(); }
    }
    if (loadNormalization) {
      const outcome = await this._projectService.publishLoadedNormalization(loadNormalization);
      assertCurrent();
      if (outcome.status === 'DEFERRED') {
        console.warn('[ProjectAbi] Normalization was loaded without replacing the original ABS generation.', outcome);
      }
      // A successful handler acknowledges its new ABI under its own FIFO lease.
      // Never remember the old diskText again after that journal has committed.
    } else if (deferredNormalization) {
      console.warn('[ProjectAbi] Original ABS/draft retained; normalization publication needs inspected recovery.', deferredNormalization);
    }
    // Even an older plain-ABS generation, or a deferred load, can retain resource
    // roots absent from the current canvas. A successful normalization also just
    // published complete history; never GC only the active document afterwards.
    const retainsAbsCompanion = ['project.abs', 'project.abs.map.json'].some(
      name => this.electronService.exists(this.electronService.pathJoin(projectPath, name)));
    if (!usedBoardTemplateAbi && !completeAbs && !retainsAbsCompanion && !loadNormalization && !deferredNormalization && !recoveredOperation) {
      try {
        const cleanup = projectResourceGc.cleanupUnreferencedFiles(projectPath, [projectDocument, packageJson]);
        if (cleanup.deleted.length > 0) {
          console.info(`[ProjectResourceGC] Removed ${cleanup.deleted.length} unreferenced project resource(s).`);
        }
      } catch (error) {
        console.warn('[ProjectResourceGC] Resource cleanup was skipped:', error);
      }
    }
    if (!usedBoardTemplateAbi && !deferredNormalization && this._projectService.syncUsedLibraryManifest(projectPath, projectDocument)) {
      packageJson = this.readProjectPackageJson(projectPath) || packageJson;
      this.applyProjectPackageJson(packageJson);
    }

    // 6. 加载项目目录中project.abi（这是blockly格式的json文本必须要先安装库才能加载这个json，因为其中可能会用到一些库）
    if (this.isolatedPreviewDocument) this.blocklyService.clearMissingLibraryProjectPreview();
    this.isolatedPreviewDocument = undefined;
    this.isolatedPreviewAbi = undefined;
    this.uiService.updateFooterState({
      state: 'done',
      text: this.translate.instant('BLOCKLY_EDITOR.PROJECT_LOAD_SUCCESS'),
    });
    this.projectService.markBlocklyProjectLoaded(projectPath);
    this.generatorRuntime.markReady(projectPath);
    this.projectService.markBlocklyLibraryRuntimeReady(projectPath);
    this.scheduleProjectLoadedCodeRefresh();
    void this.promptLoginForAuthRequiredBoard(projectPath, session);

    const stillMissingLibraries = missingDeclaredLibraries.filter(name => !this.isBlocklyLibraryPackageReady(projectPath, name));
    if (isolatedLibraries.size) this.showIsolatedLibraryNotice(isolatedLibraries, true);
    if (stillMissingLibraries.length > 0) {
      this.noticeService.update({
        projectPath,
        failureKind: 'libraries', failedLibraries: stillMissingLibraries,
        title: '项目已加载，部分积木库缺失',
        text: `缺失积木库：${stillMissingLibraries.join(', ')}`,
        detail: dependencyInstallError || '请检查 package.json 中的库版本或本地 file: 路径。',
        state: 'error',
        sendToLog: false,
      });
    }

    this.startPackageJsonDependencyWatch(projectPath);
    this.localLibrarySyncService.start(projectPath);
    // 检查是否需要显示新手引导
    this.checkBlocklyOnboarding();

    // A slow gateway must not keep this editor's dependency task alive and block a later reopen.
    if (this.projectService.isCloudBuild()) {
      void this.projectService.hydrateCloudBoardAfterOpen(boardJson, assertCurrent,
        publish => this.blocklyService.runProjectOperation(async () => publish())).then(profile => {
        if (profile && !session.signal.aborted) return this.finishOpenedBoardDependencies(
          session, assertCurrent, stillMissingLibraries.length + isolatedLibraries.size, profile);
      }).catch(error => {
        if (!session.signal.aborted) console.warn('[ProjectLoad] Background board resources:', error);
      });
    } else {
      const boardPreparation = this.finishOpenedBoardDependencies(session, assertCurrent, stillMissingLibraries.length + isolatedLibraries.size);
      if (this.toolboxOnlyProjectPath === projectPath) {
        // The repaired canvas is usable as soon as it loads. A local SDK
        // download must release the repair operation so other libraries can be handled.
        void boardPreparation.catch(error => {
          if (!session.signal.aborted) console.warn('[ProjectLoad] Background board resources:', error);
        });
      } else {
        await boardPreparation;
      }
    }
  }

  private async reconcileBlocklyLibraries(projectPath: string, packageJson: unknown, session: ProjectDependencySession, assertCurrent: () => void,
    intent: { retry?: string; change?: IsolatedLibraryChange } = {},
  ): Promise<Map<string, BlocklyLibraryInstallFailure>> {
    const host = window['libraryDependencies'];
    const registry = this.configService.getNpmRegistryForProject(packageJson);
    const { failures } = await host.reconcileBlocklyLibraries(projectPath, {
      ...(registry ? { options: { '@aily-project:registry': registry } } : {}),
      ...intent,
    });
    assertCurrent();
    this.npmService.invalidateCloudDependencyInventory(session);
    return new Map((failures as BlocklyLibraryInstallFailure[]).map(failure => [failure.name, {
      ...failure, message: projectDependencyInstallDiagnostic(failure.message) || '无法安装积木库。',
    }]));
  }

  private showIsolatedLibraries(projectPath: string, failures: Map<string, BlocklyLibraryInstallFailure>,
    loadPrepared: (session: ProjectDependencySession, check: () => void) => Promise<void>,
  ): void {
    const sequence = this.projectLoadSequence;
    const view = this.projectService.projectViewRevision;
    const ownsView = () => sequence === this.projectLoadSequence && view === this.projectService.projectViewRevision
      && this.projectService.currentProjectPath === projectPath;
    const assertCurrent = () => {
      if (!ownsView()) throw new Error('工程已切换。');
      this.projectService.assertActiveProjectDirectory(projectPath);
    };
    // Serialize different retry buttons as they share one project dependency tree.
    let queue = Promise.resolve();
    const enqueue = (work: () => Promise<boolean>) => {
      const operation = queue.then(async () => {
        const dismissFailure = this.noticeService?.captureFailureResolution?.(projectPath, 'libraries');
        const restored = await work();
        if (restored && !failures.size && ownsView() && this.projectService.getBlocklyProjectLoadStatus(projectPath).ready) dismissFailure?.();
        return restored;
      });
      queue = operation.then(() => undefined, () => undefined);
      return operation;
    };
    const register = (failure: BlocklyLibraryInstallFailure) => {
      this.blocklyService.setMissingLibraryInstallFailure(failure.name, projectPath, failure.message,
        () => enqueue(() => retry(failure.name)));
    };
    const retry = async (name: string): Promise<boolean> => {
      const failure = failures.get(name);
      if (!failure || !ownsView() || this.projectService.isProjectOpening
        || this.projectService.isProjectTransitionInProgress(projectPath)) return false;
      try {
        assertCurrent();
        const packageJson = this.readProjectPackageJson(projectPath);
        const declarations = { ...packageJson?.dependencies, ...packageJson?.devDependencies,
          ...packageJson?.optionalDependencies, ...packageJson?.peerDependencies };
        if (declarations[name] !== failure.spec) {
          throw new Error('库依赖声明已变更，请重新打开工程。');
        }
        const session = this.projectService.getProjectDependencySession(projectPath);
        const remaining = await this.projectService.runProjectDependencyTask(session,
          () => this.reconcileBlocklyLibraries(projectPath, packageJson, session, assertCurrent, { retry: name }));
        assertCurrent();
        const failedAgain = remaining.get(name);
        if (failedAgain || !this.isBlocklyLibraryPackageReady(projectPath, name)) {
          throw new Error(failedAgain?.message || '安装后未找到积木库文件。');
        }
        await this.blocklyService.loadLibrary(name, projectPath);
        assertCurrent();
        if (!this.isBlocklyLibraryLoaded(projectPath, name)) {
          throw new Error(`已安装 ${name}，但积木定义或生成器未能加载。`);
        }
        this.blocklyService.clearMissingLibraryInstallFailure(name, projectPath);
        failures.delete(name);
        if (!failures.size && !this.isolatedPreviewDocument && !this.projectService.getBlocklyProjectLoadStatus(projectPath).ready) {
          return !!await this.projectService.projectOpen(projectPath, { reason: 'reload', saveBeforeReload: false });
        }
        return await finishChange(session, name);
      } catch (error) {
        if (ownsView()) {
          const current = { ...failure, message: projectDependencyInstallDiagnostic(error) || failure.message };
          failures.set(name, current);
          register(current);
        }
        return false;
      }
    };
    const finishChange = async (session: ProjectDependencySession, name: string): Promise<boolean> => {
      const ready = this.projectService.getBlocklyProjectLoadStatus(projectPath).ready;
      const deferred = this.isolatedPreviewDocument;
      if (!ready && deferred) {
        const missing = this.blocklyService.getMissingBlockDefinitions(deferred);
        if (!missing.length) {
          const loaded = await this.resumeIsolatedProjectLoad(projectPath, session, assertCurrent, loadPrepared);
          if (loaded && !failures.size) this.releaseIsolatedLibraryRepair?.();
          return loaded;
        }
        this.blocklyService.showMissingLibraryProjectPreview(deferred);
        if (!failures.size) {
          this.reportProjectLoadFailure(projectPath,
            new ProjectToolboxOnlyLoadError(`已更新库依赖，保存的画布仍缺少积木定义：${missing.join(', ')}。`));
          return false;
        }
      }
      if (ready) this.projectService.markBlocklyLibraryRuntimeReady(projectPath);
      if (failures.size) this.showIsolatedLibraryNotice(failures, ready, false);
      else if (ready) {
        this.releaseIsolatedLibraryRepair?.();
        const current = this.noticeService.data;
        if (!current || (current.failureKind === 'libraries' && current.projectPath === projectPath)) {
          this.noticeService.update({ projectPath, title: '积木库已更新', text: name, state: 'done', setTimeout: 3000 });
        }
      }
      return true;
    };

    this.releaseIsolatedLibraryRepair = this.projectService.bindBlocklyLibraryRepair(projectPath,
      (action, packageSpec) => enqueue(async () => {
        assertCurrent();
        if (!failures.size) return false;
        const versionSeparator = packageSpec.indexOf('@', 1);
        const name = versionSeparator === -1 ? packageSpec : packageSpec.slice(0, versionSeparator);
        if (!this.isBlocklyLibraryPackageName(name)) throw new Error('请提供有效的积木库包名。');
        if (action === 'remove' && !failures.has(name)) return false;
        const packageJson = this.readProjectPackageJson(projectPath);
        if (!packageJson) throw new Error('积木库清单无法读取。');

        const session = this.projectService.getProjectDependencySession(projectPath);
        const check = () => { assertCurrent(); this.projectService.assertProjectDependencySession(session); };
        const change: IsolatedLibraryChange = { action, package: packageSpec };
        const wasLoaded = this.isBlocklyLibraryLoaded(projectPath, name);
        if (action === 'install' && wasLoaded && this.isolatedPreviewDocument) {
          throw new Error('请先恢复画布，再更新已加载的积木库。');
        }
        const lease = this.blocklyService.acquireWorkspaceEditLease();
        try {
          if (action === 'remove') {
            const abiPath = this.electronService.pathJoin(projectPath, 'project.abi');
            let savedDocument: BlocklyProjectDocument | undefined;
            if (this.electronService.exists(abiPath)) {
              const abi = this.electronService.readFile(abiPath);
              if (this.isolatedPreviewAbi !== undefined && abi !== this.isolatedPreviewAbi) {
                throw new Error('保存的工程已变化，请重新打开后核对积木使用情况。');
              }
              savedDocument = this.blocklyService.normalizeProjectAbi(await this.parseProjectAbiContent(abi, session.signal));
              change.expectedAbiSha256 = await sha256Hex(abi);
            }
            this.assertUnusedIsolatedLibrary(name, packageJson, lease, savedDocument);
          }
          check();
          lease.assertCurrent();
          const remaining = await this.projectService.runProjectDependencyTask(session,
            () => this.reconcileBlocklyLibraries(projectPath, packageJson, session, check, { change }));
          check();
          lease.assertCurrent();
          const currentPackage = this.readProjectPackageJson(projectPath);
          if (!currentPackage) throw new Error('积木库变更已写入，无法读取新的积木库清单。');
          this.applyProjectPackageJson(currentPackage);
          this.generatorRuntime.updateContext({ packageJson: currentPackage });
          for (const previous of failures.keys()) {
            if (!remaining.has(previous)) this.blocklyService.clearMissingLibraryInstallFailure(previous, projectPath);
          }
          failures.clear();
          for (const [key, failure] of remaining) { failures.set(key, failure); register(failure); }
          if (action === 'install' && !wasLoaded) {
            await this.blocklyService.loadLibrary(name, projectPath, lease);
            check();
            if (!this.isBlocklyLibraryLoaded(projectPath, name)) {
              throw new Error(`已安装 ${name}，但积木定义或生成器未能加载。请查看此库的错误详情。`);
            }
          }
        } finally {
          lease.release();
        }
        if (action === 'install' && wasLoaded) await this.projectService.rebuildBlocklyRuntimeAfterLibraryChange(projectPath, check);
        check();
        await finishChange(session, name);
        return true;
      }));
    for (const failure of failures.values()) register(failure);
  }

  private assertUnusedIsolatedLibrary(name: string, packageJson: any, lease: BlocklyWorkspaceEditLease,
    savedDocument?: BlocklyProjectDocument): void {
    const current = this.isolatedPreviewDocument ?? this.blocklyService.getProjectDocument(lease);
    const documents = savedDocument ? [current, savedDocument] : [current];
    const savedUsage = this.normalizeUsedLibraryManifest(packageJson?.[AILY_BLOCKLY_USED_LIBRARIES_FIELD]);
    const knownMissingTypes = new Set(Object.values(savedUsage).flatMap(entry => entry.blockTypes));
    for (const document of documents) {
      const blockTypes = new Set(this.blocklyService.collectBlockTypesFromProjectDocument(document));
      if (savedUsage[name]?.blockTypes.some(type => blockTypes.has(type))
        || this.blocklyService.getProjectUsedLibraryManifest(packageJson, document)[name]) {
        throw Object.assign(new Error('工程仍在使用此库的积木。请恢复该库并删除或替换这些积木后再卸载。'),
          { code: 'LIBRARY_IN_USE' });
      }
      if (this.blocklyService.getMissingBlockDefinitions(document).some(type => !knownMissingTypes.has(type))) {
        throw Object.assign(new Error('无法确认缺失积木属于哪个库。请先恢复依赖，再卸载此库。'),
          { code: 'LIBRARY_USAGE_UNKNOWN' });
      }
    }
  }

  private async resumeIsolatedProjectLoad(projectPath: string, session: ProjectDependencySession,
    assertCurrent: () => void, loadPrepared: (session: ProjectDependencySession, check: () => void) => Promise<void>,
  ): Promise<boolean> {
    const check = () => { assertCurrent(); this.projectService.assertProjectDependencySession(session); };
    check();
    this.projectService.beginBlocklyProjectLoad(projectPath);
    try {
      await this.projectService.runProjectDependencyTask(session, () => loadPrepared(session, check));
      check();
      this.loadedProjectPath = projectPath;
      this.toolboxOnlyProjectPath = null;
      return this.projectService.getBlocklyProjectLoadStatus(projectPath).ready;
    } catch (error) {
      // A backend setting can retire the dependency session while this view
      // still owns the visible load. Settle that load so repair stays available.
      assertCurrent();
      this.reportProjectLoadFailure(projectPath, error);
      return false;
    } finally {
      this.projectService.finishProjectDependencyPreparation(session);
    }
  }

  private showIsolatedLibraryNotice(failures: ReadonlyMap<string, BlocklyLibraryInstallFailure>, ready: boolean,
    sendToLog = true,
  ): void {
    if (!failures.size) return;
    const names = [...failures.keys()];
    const projectPath = this.projectService.currentProjectPath;
    const sequence = this.projectLoadSequence;
    const view = this.projectService.projectViewRevision;
    this.noticeService.update({
      projectPath,
      failureKind: 'libraries', failedLibraries: names,
      title: ready ? '项目已加载，部分积木库安装失败' : '部分积木库安装失败',
      text: `在工具箱重试，或到库管理安装可用版本：${names.join(', ')}`,
      detail: [...failures.values()].map(({ name, spec, message }) => `${name}@${spec}\n${message}`).join('\n\n'),
      state: 'error',
      sendToLog,
      ...(names.length === 1 ? { onRetry: () => {
        if (sequence === this.projectLoadSequence && view === this.projectService.projectViewRevision
          && projectPath === this.projectService.currentProjectPath && failures.has(names[0])) {
          void this.blocklyService.retryLibrary(names[0], projectPath);
        }
      } } : {}),
    });
  }

  private async finishOpenedBoardDependencies(session: ProjectDependencySession, assertCurrent: () => void,
    missingCount: number, openedCloudProfile?: CloudBoardProfile): Promise<void> {
    try {
      assertCurrent();
      await this.npmService.installBoardDeps(session,
        openedCloudProfile ? { showSuccessNotice: false, openedCloudProfile } : { showSuccessNotice: false });
      assertCurrent();
      if (missingCount === 0) this.noticeService.update({
        title: this.translate.instant('NPM.INSTALL_COMPLETE_TITLE'),
        text: this.translate.instant('NPM.DEPS_INSTALL_COMPLETE'),
        state: 'done', progress: 100, setTimeout: 3000,
      });
    } catch (error) {
      // 项目和生成器已经就绪。登录或切换编译设置仅使旧依赖任务失效，
      // 不能把已打开的项目改成加载失败；下次编译会按新会话重新准备依赖。
      if ((error as { code?: string })?.code === 'PROJECT_DEPENDENCY_CANCELLED') return;
      assertCurrent();
      console.error('install board dependencies error', error);
    }
  }

  private async promptLoginForAuthRequiredBoard(projectPath: string, session: ProjectDependencySession): Promise<void> {
    try {
      const boardPackageJson = await this.projectService.getBoardPackageJson();
      this.projectService.assertProjectDependencySession(session);
      await this.boardAuthPrompt.promptIfRequired(boardPackageJson, () => {
        this.projectService.assertProjectDependencySession(session);
        return this.projectService.currentProjectPath === projectPath;
      });
    } catch (error) {
      console.warn('[ProjectLoad] Failed to check board authentication requirement:', error);
    }
  }

  private async restoreSavedLibrariesForOpen(project: string, assertCurrent: () => void): Promise<boolean> {
    try { await this.projectService.discardLibraryChanges(project); }
    catch (error) {
      // Electron invoke can carry only the main process's message.
      const { code, message } = (error ?? {}) as { code?: string; message?: string };
      if (code !== 'ABS_TRANSACTION_PENDING' && message !== "Error invoking remote method 'library-dependencies': Error: An ABS generation is pending. Recover or explicitly abandon it before publishing project files.") throw error;
      const port = await openAbsHostStorage(project, assertCurrent);
      try { await settleAbsProjectOpen(port, project, assertCurrent); }
      catch (recoveryError) {
        // The host refused dependency writes. Leave those unchanged while the
        // independently readable saved ABI supplies the canvas.
        await readSavedAbiAfterRecoveryFailure(port, recoveryError, assertCurrent);
        return true;
      }
      assertCurrent();
      await this.projectService.discardLibraryChanges(project);
    }
    return false;
  }

  private async loadProjectAbiDocument(projectPath: string, assertCurrent: () => void, signal?: AbortSignal): Promise<{
    document: BlocklyProjectDocument;
    usedBoardTemplate: boolean;
    completeAbs: boolean;
    loadNormalization?: AbsLoadNormalizationInput;
    deferredNormalization?: AbsLoadNormalizationDeferred;
    diskText: string;
    recoveredOperation?: (lease: BlocklyWorkspaceEditLease) => Promise<void>;
  }> {
    const abiPath = this.electronService.pathJoin(projectPath, 'project.abi');
    assertCurrent();
    const absPort = await openAbsHostStorage(projectPath, assertCurrent);
    let recovery: Awaited<ReturnType<typeof recoverAbsProjectOperation>> = null;
    let derivedAbi: string | null = null;
    let savedAbi: string | null = null;
    let deferredRecovery: AbsLoadNormalizationDeferred | undefined;
    try {
      recovery = await recoverAbsProjectOperation(absPort, projectPath, assertCurrent);
      if (!recovery) derivedAbi = await restoreAbsProjectCaches(absPort, projectPath, assertCurrent, { preferSavedAbi: true });
    } catch (error) {
      // The saved ABI may be healthy even when a retained recovery record cannot
      // be opened. Render it without publishing normalization or retiring files.
      const { abi, code } = await readSavedAbiAfterRecoveryFailure(absPort, error, assertCurrent);
      savedAbi = abi;
      deferredRecovery = deferredAbsLoadNormalization(projectPath, code);
    }
    let abiContent = savedAbi ?? derivedAbi ?? await this.electronService.readFileAsync(abiPath);
    assertCurrent();
    const prefetched = this.openingRead?.session.signal === signal ? this.openingRead?.saved : undefined;
    let projectAbi = prefetched && prefetched.text === abiContent
      ? prefetched.abi : await this.parseProjectAbiContent(abiContent, signal);
    assertCurrent();
    let diskText = abiContent;
    let normalization: DeferredProjectDataNormalization | undefined;
    // A recovered unsaved view must not first normalize/publish the older disk
    // document. Its complete materialized snapshot needs no external-data migration.
    projectAbi = recovery ? recovery.document : await this.projectService.ensureProjectDataSchemaForLoad(
      projectPath,
      projectAbi,
      deferredRecovery ? undefined : abiContent,
      assertCurrent,
      text => { diskText = text; },
      prepared => { normalization = prepared; },
    );
    assertCurrent();
    // Anchor the exact acknowledged publication, not a later external writer.
    abiContent = '';
    const normalizationPreparation = deferredRecovery ? { outcome: deferredRecovery } : normalization
      ? await prepareAbsLoadNormalization(projectPath, normalization, absPort, assertCurrent) : undefined;
    assertCurrent();

    let usedBoardTemplate = false;
    if (this.hasEmptyLegacyWorkspace(projectAbi)) {
      const boardTemplateAbi = await this.readCurrentBoardTemplateAbi(projectPath, signal);
      assertCurrent();
      if (boardTemplateAbi && !this.hasEmptyLegacyWorkspace(boardTemplateAbi)) {
        projectAbi = await this.projectService.ensureProjectDataSchemaForLoad(
          projectPath,
          boardTemplateAbi,
          undefined,
          assertCurrent,
        );
        assertCurrent();
        usedBoardTemplate = true;
        console.info('[ProjectAbi] project.abi is empty; using the current board template as temporary data.');
      }
    }

    return {
      document: this.blocklyService.normalizeProjectAbiForLoad(recovery?.document ?? projectAbi),
      usedBoardTemplate,
      diskText, completeAbs: derivedAbi !== null,
      ...(recovery ? { recoveredOperation: async (lease: BlocklyWorkspaceEditLease) => {
        const current = await absPort.read('project.abi');
        assertCurrent();
        if (current !== diskText || await absPort.read('native' in recovery ? 'native-project.json' : 'committed.json') !== recovery.committed)
          throw new Error('The saved document changed during recovered view loading.');
        const journal = new AbsOperationJournal(absPort, projectPath);
        await journal.restored(recovery.operationId, assertCurrent);
        try {
          await journal.recordRestoredApplication(recovery.operationId, assertCurrent, async document => {
            lease.assertCurrent();
            const view = this.blocklyService.captureProjectSnapshot(lease);
            const guard = () => {
              assertCurrent(); lease.assertCurrent();
              if (this.blocklyService.captureProjectSnapshot(lease).revision !== view.revision) throw new Error('The recovered view changed during readback.');
            };
            if (!await sameAbsSavedState(view.document, document, {
              normalize: value => this.blocklyService.normalizeProjectAbi(value),
              resolve: <T>(ref: AilyDataRef) => projectDataRuntime.resolve<T>(ref),
              assertCurrent: guard,
            })) throw new Error('The recovered view differs from the retained complete document.');
            guard();
          });
        } catch (error) {
          assertCurrent(); lease.assertCurrent();
          // Historical proof failure keeps that request unverified. The
          // independently validated restored view can still open normally.
          console.warn('[Blockly] Original application recovery could not be recorded:', error);
        }
      } }
        : { ...(normalizationPreparation?.input ? { loadNormalization: normalizationPreparation.input } : {}),
          ...(normalizationPreparation?.outcome ? { deferredNormalization: normalizationPreparation.outcome } : {}) }),
    };
  }

  private hasEmptyLegacyWorkspace(projectAbi: any): boolean {
    return Array.isArray(projectAbi?.blocks?.blocks) && projectAbi.blocks.blocks.length === 0;
  }

  private async readCurrentBoardTemplateAbi(projectPath: string, signal?: AbortSignal): Promise<any | null> {
    try {
      const boardModule = await this.projectService.getBoardModule();
      if (!boardModule) {
        console.warn('[ProjectAbi] cannot use board template: no board dependency was found.');
        return null;
      }

      const boardPackagePath = this.getNodeModulePackagePath(projectPath, boardModule);
      const templateAbiPath = this.electronService.pathJoin(boardPackagePath, 'template', 'project.abi');
      if (!this.electronService.exists(templateAbiPath)) {
        console.warn('[ProjectAbi] board template project.abi does not exist:', templateAbiPath);
        return null;
      }

      const templateContent = await this.electronService.readFileAsync(templateAbiPath);
      return await this.parseProjectAbiContent(templateContent, signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      console.warn('[ProjectAbi] failed to load board template project.abi:', error);
      return null;
    }
  }

  private async parseProjectAbiContent(content: string, signal?: AbortSignal): Promise<any> {
    if (signal?.aborted) throw signal.reason;
    if (typeof Worker === 'undefined' || !canTransferProjectAbi(content)) {
      return this.parseProjectAbiContentOnMainThread(content, signal);
    }

    try {
      return await this.parseProjectAbiContentInWorker(content, signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if ((error as Error)?.name === 'ProjectAbiParseError') {
        throw error;
      }

      console.warn('[ProjectAbiParser] worker unavailable, falling back to main thread parse:', error);
      return this.parseProjectAbiContentOnMainThread(content, signal);
    }
  }

  private parseProjectAbiContentInWorker(content: string, signal?: AbortSignal): Promise<any> {
    return new Promise((resolve, reject) => {
      const requestId = Date.now();
      let worker: Worker;

      try {
        worker = new Worker(
          new URL('./workers/project-abi-parser.worker.ts', import.meta.url),
          { type: 'module' },
        );
      } catch (error) {
        reject(error);
        return;
      }

      const cleanup = () => {
        worker.terminate();
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => { cleanup(); reject(signal?.reason); };
      signal?.addEventListener('abort', onAbort, { once: true });

      worker.onmessage = (event: MessageEvent<{ id: number; data?: any; error?: string }>) => {
        const message = event.data;
        if (!message || message.id !== requestId) {
          return;
        }

        cleanup();
        if (message.error) {
          const parseError = new Error(message.error);
          parseError.name = 'ProjectAbiParseError';
          reject(parseError);
          return;
        }

        resolve(message.data);
      };

      worker.onerror = (error) => {
        cleanup();
        reject(new Error(error.message || 'Project ABI parser worker failed'));
      };

      try {
        worker.postMessage({ id: requestId, content });
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  private async parseProjectAbiContentOnMainThread(content: string, signal?: AbortSignal): Promise<any> {
    await this.waitForNextFrame(signal);
    return JSON.parse(content);
  }

  private waitForNextFrame(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let frame: number | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (frame !== undefined) cancelAnimationFrame(frame);
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(signal?.reason);
      };
      const complete = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      if (typeof requestAnimationFrame === 'function') {
        frame = requestAnimationFrame(complete);
        return;
      }

      timer = setTimeout(complete, 0);
    });
  }

  private scheduleProjectLoadedCodeRefresh(): void {
    this.clearProjectLoadedCodeRefreshTimer();
    const projectPath = this.projectService.currentProjectPath;
    const sequence = this.projectLoadSequence;
    const refreshSequence = this.projectLoadedCodeRefreshSequence;
    const workspace = this.blocklyService.workspace;
    const isCancelled = () => sequence !== this.projectLoadSequence || refreshSequence !== this.projectLoadedCodeRefreshSequence
      || projectPath !== this.projectService.currentProjectPath || workspace !== this.blocklyService.workspace;
    const attempt = async () => {
      this.projectLoadedCodeRefreshTimer = null;
      if (isCancelled()) return;
      let retry = this.blocklyService.isWorkspaceEditBlocked();
      try {
        if (!retry) retry = !await this._builderService.generateAndWriteProjectSourceInBackground(isCancelled);
      } catch (error) {
        retry = isBuildWorkspaceBusyError(error);
        if (!retry && !isCancelled()) console.warn('[loadProject] Failed to generate the project source artifact:', error);
      }
      if (retry && !isCancelled()) {
        this.projectLoadedCodeRefreshTimer = setTimeout(attempt, this.projectLoadedCodeRefreshDelayMs);
      }
    };
    // Source publication and preview share an optimistic background read. Opening
    // a project is not permission for a delayed build lease to cancel user input.
    this.projectLoadedCodeRefreshTimer = setTimeout(attempt, this.projectLoadedCodeRefreshDelayMs);
  }

  private applyRuntimeBoardConfig(boardConfig: any, preserveFieldValues = false): void {
    const previous = this.blocklyService.boardConfig;
    const workspace = this.blocklyService.workspace;
    if (!preserveFieldValues && workspace) forgetSavedBoardSelections(workspace);
    const cdcEnabled = !!boardConfig?._cdcEnabled;
    const shouldRestoreSerialFields = !preserveFieldValues && this.runtimeCdcEnabled === true && !cdcEnabled;
    const serialFieldSnapshots = shouldRestoreSerialFields && Array.isArray(boardConfig?.cdcSerialPort)
      ? this.blocklyService.snapshotSerialFieldValues()
      : null;

    this.blocklyService.boardConfig = boardConfig;
    window['boardConfig'] = boardConfig;
    if (this.generatorRuntime.isActive()) {
      this.generatorRuntime.updateBoardConfig(boardConfig);
    }
    if (preserveFieldValues) {
      const changed = changedBoardKeys(previous, boardConfig);
      this.blocklyService.refreshBoardDependentBlockDefinitions(changed);
      if (workspace && changed.size) refreshLiveBoardDropdowns(workspace, previous, boardConfig, changed);
      this.runtimeCdcEnabled = cdcEnabled;
      return;
    }
    this.blocklyService.refreshBoardDependentBlockDefinitions();
    this.blocklyService.syncSerialDynamicToolboxBlocks();
    this.generatorRuntime.invokeGlobal('updateSerialCustomPorts');

    if (serialFieldSnapshots && Array.isArray(boardConfig?.cdcSerialPort)) {
      this.blocklyService.applySerialPortFieldsAfterCdcDisabled(boardConfig.cdcSerialPort, serialFieldSnapshots);
    }

    this.runtimeCdcEnabled = cdcEnabled;
  }

  private clearProjectLoadedCodeRefreshTimer(): void {
    ++this.projectLoadedCodeRefreshSequence;
    if (this.projectLoadedCodeRefreshTimer) {
      clearTimeout(this.projectLoadedCodeRefreshTimer);
      this.projectLoadedCodeRefreshTimer = null;
    }
  }

  private startPackageJsonDependencyWatch(projectPath: string): void {
    this.stopPackageJsonDependencyWatch();

    const fsApi = window['fs'];
    const watch = fsApi?.watch;
    if (typeof watch !== 'function') {
      console.warn('[PackageJsonWatch] fs.watch is unavailable');
      return;
    }

    if (!this.refreshPackageJsonDependencySnapshot(projectPath)) {
      return;
    }

    this.watchedPackageJsonProjectPath = projectPath;
    this.projectService.isPackageJsonBoardWatcherActive = true;
    this.ngZone.runOutsideAngular(() => {
      try {
        this.packageJsonWatcherDispose = watch(projectPath, (event) => {
          if (event?.eventType === 'error') {
            console.warn('[PackageJsonWatch] watch error:', event.error);
            return;
          }

          if (event?.filename && window['path']?.basename(event.filename) !== 'package.json') {
            return;
          }

          this.schedulePackageJsonDependencyCheck(projectPath);
        });
      } catch (error) {
        console.warn('[PackageJsonWatch] failed to start:', error);
        this.stopPackageJsonDependencyWatch();
      }
    });
  }

  private stopPackageJsonDependencyWatch(): void {
    if (this.packageJsonWatcherDispose) {
      try {
        this.packageJsonWatcherDispose();
      } catch (error) {
        console.warn('[PackageJsonWatch] failed to stop:', error);
      }
      this.packageJsonWatcherDispose = null;
    }

    if (this.packageJsonWatchDebounceTimer) {
      clearTimeout(this.packageJsonWatchDebounceTimer);
      this.packageJsonWatchDebounceTimer = null;
    }

    if (this.removedLibrarySettleTimer) {
      clearTimeout(this.removedLibrarySettleTimer);
      this.removedLibrarySettleTimer = null;
    }

    if (this.pendingLibraryLoadTimer) {
      clearTimeout(this.pendingLibraryLoadTimer);
      this.pendingLibraryLoadTimer = null;
    }

    if (this.pendingBoardReloadTimer) {
      clearTimeout(this.pendingBoardReloadTimer);
      this.pendingBoardReloadTimer = null;
    }

    this.watchedPackageJsonProjectPath = null;
    this.projectService.isPackageJsonBoardWatcherActive = false;
    this.watchedPackageJsonSignature = '';
    this.watchedLibraryDependencies.clear();
    this.watchedBoardDependencies.clear();
    this.pendingLibraryDependencies.clear();
    this.pendingRemovedLibraryDependencies.clear();
    this.pendingLibraryLoadAttempts.clear();
    this.pendingLibraryLoadInProgress = false;
    this.pendingBoardDependencyReload = null;
    this.boardDependencyReloadInProgress = false;
  }

  private schedulePackageJsonDependencyCheck(projectPath: string): void {
    if (this.packageJsonWatchDebounceTimer) {
      clearTimeout(this.packageJsonWatchDebounceTimer);
    }

    this.packageJsonWatchDebounceTimer = setTimeout(() => {
      this.packageJsonWatchDebounceTimer = null;
      void this.handlePackageJsonDependencyChange(projectPath);
    }, this.packageJsonWatchDebounceMs);
  }

  private async libraryMutationBusy(projectPath: string): Promise<boolean> {
    return this.blocklyService.isWorkspaceEditInProgress() || this.projectService.isLibraryMutationInProgress(projectPath)
      || !!(await window['libraryDependencies']?.status(projectPath))?.busy;
  }

  private async handlePackageJsonDependencyChange(projectPath: string): Promise<void> {
    if (this.watchedPackageJsonProjectPath !== projectPath) {
      return;
    }

    if (await this.libraryMutationBusy(projectPath)) {
      this.schedulePackageJsonDependencyCheck(projectPath);
      return;
    }
    // 监视 package.json 时按与首次加载相同的规则比较模式，缺失值仍视为 Arduino。
    const previousProjectMode = normalizeProjectMode(
      this.projectService.currentPackageData,
    ) || 'arduino';
    let nextPackageJson: any;
    try {
      const packageJsonPath = this.electronService.pathJoin(projectPath, 'package.json');
      const nextContent = this.electronService.readFile(packageJsonPath);
      if (nextContent === this.watchedPackageJsonSignature) {
        return;
      }

      nextPackageJson = await this.projectService.getPackageJson(projectPath);
      this.watchedPackageJsonSignature = nextContent;
    } catch (error) {
      console.warn('[PackageJsonWatch] package.json read failed:', error);
      return;
    }

    const nextProjectMode = normalizeProjectMode(nextPackageJson) || 'arduino';
    const projectModeChanged = previousProjectMode !== nextProjectMode;
    this.applyProjectPackageJson(nextPackageJson);

    const nextBoardDependencies = this.getDeclaredBoardDependencies(nextPackageJson);
    const nextLibraryDependencies = this.getDeclaredBlocklyLibraryDependencies(nextPackageJson);
    const nextDeclarations = { ...nextPackageJson?.dependencies, ...nextPackageJson?.devDependencies,
      ...nextPackageJson?.optionalDependencies, ...nextPackageJson?.peerDependencies };
    for (const name of this.isolatedLibraryInstallFailures?.keys() ?? []) {
      if (!Object.hasOwn(nextDeclarations, name)) {
        this.isolatedLibraryInstallFailures.delete(name);
        this.blocklyService.clearMissingLibraryInstallFailure(name, projectPath);
      }
    }

    if (this.projectService.isBoardSwitchInProgress) {
      this.watchedBoardDependencies = nextBoardDependencies;
      this.watchedLibraryDependencies = nextLibraryDependencies;
      return;
    }

    if (await this.projectService.getBlocklyLibraryRuntimeFingerprint(projectPath)) {
      // The existing publisher already rebuilt this exact installed runtime.
      // Observing its manifest must not schedule another npm/save/reload path.
      this.watchedBoardDependencies = nextBoardDependencies;
      this.watchedLibraryDependencies = nextLibraryDependencies;
      return;
    }

    const previousBoardDependencies = this.watchedBoardDependencies;
    const addedBoardNames = Array.from(nextBoardDependencies.keys()).filter(
      (name) => !previousBoardDependencies.has(name),
    ).sort((a, b) => a.localeCompare(b));
    this.watchedBoardDependencies = nextBoardDependencies;

    if (addedBoardNames.length > 0) {
      this.handleAddedBoardDependencies(projectPath, addedBoardNames, previousBoardDependencies);
      return;
    }

    // 生成器按单一模式隔离创建；devmode 改变时重载项目，使生成、构建和上传同时切换。
    if (projectModeChanged) {
      await this.reloadProjectAfterDevelopmentModeChange(projectPath, nextProjectMode);
      return;
    }

    // 对比新旧 package.json 中的 blockly library 依赖变化，找出新增和移除的库
    const previousLibraryDependencies = this.watchedLibraryDependencies;
    const addedLibraryNames = Array.from(nextLibraryDependencies.keys()).filter(
      (name) => !previousLibraryDependencies.has(name),
    ).sort((a, b) => this.compareBlocklyLibraryNames(a, b));
    const removedLibraryNames = Array.from(previousLibraryDependencies.keys()).filter(
      (name) => !nextLibraryDependencies.has(name),
    ).sort((a, b) => this.compareBlocklyLibraryNames(a, b));
    this.watchedLibraryDependencies = nextLibraryDependencies;

    if (removedLibraryNames.length > 0) {
      this.handleRemovedLibraryDependencies(projectPath, removedLibraryNames);
    }

    if (addedLibraryNames.length === 0) {
      return;
    }

    for (const libPackageName of addedLibraryNames) {
      this.pendingRemovedLibraryDependencies.delete(libPackageName);
      if (this.isBlocklyLibraryLoaded(projectPath, libPackageName)) {
        continue;
      }
      this.pendingLibraryDependencies.add(libPackageName);
      if (!this.pendingLibraryLoadAttempts.has(libPackageName)) {
        this.pendingLibraryLoadAttempts.set(libPackageName, 0);
      }
    }

    this.schedulePendingLibraryLoad(projectPath, 0);
  }

  private applyProjectPackageJson(packageJson: any): void {
    this._projectService.currentPackageData = packageJson;
    this.projectService.currentPackageData = packageJson;
    window['packageJson'] = packageJson;
    this.blocklyService.setToolboxSortOrder(packageJson?.blocklyToolboxOrder);
  }

  private handleRemovedLibraryDependencies(projectPath: string, removedLibraryNames: string[]): void {
    for (const libPackageName of removedLibraryNames) {
      this.clearPendingLibrary(libPackageName);
      this.pendingRemovedLibraryDependencies.add(libPackageName);
    }
    this.scheduleRemovedLibrarySettle(projectPath);
  }

  private scheduleRemovedLibrarySettle(projectPath: string): void {
    if (this.removedLibrarySettleTimer) {
      clearTimeout(this.removedLibrarySettleTimer);
    }

    this.removedLibrarySettleTimer = setTimeout(() => {
      this.removedLibrarySettleTimer = null;
      void this.flushRemovedLibraryDependencies(projectPath);
    }, this.removedLibrarySettleMs);
  }

  private readonly operationFailures = inject(OperationFailureNoticeService);

  private async flushRemovedLibraryDependencies(projectPath: string): Promise<void> {
    if (this.watchedPackageJsonProjectPath !== projectPath) {
      this.pendingRemovedLibraryDependencies.clear();
      return;
    }

    if (await this.libraryMutationBusy(projectPath)) { this.scheduleRemovedLibrarySettle(projectPath); return; }
    const candidateNames = Array.from(this.pendingRemovedLibraryDependencies)
      .sort((a, b) => this.compareBlocklyLibraryNames(a, b));
    this.pendingRemovedLibraryDependencies.clear();
    if (candidateNames.length === 0) {
      return;
    }

    // 会话恢复/检查点回放可能先写回旧 package.json 再恢复最终依赖；稳定后再确认是否真的移除。
    const packageJson = this.readProjectPackageJson(projectPath);
    if (!packageJson) {
      return;
    }

    const currentLibraryDependencies = this.getDeclaredBlocklyLibraryDependencies(packageJson);
    this.watchedLibraryDependencies = currentLibraryDependencies;
    const stillRemovedLibraryNames = candidateNames.filter((name) => !currentLibraryDependencies.has(name));
    if (stillRemovedLibraryNames.length === 0) {
      return;
    }

    let shouldRebuildRuntime = false;
    for (const libPackageName of stillRemovedLibraryNames) {
      if (!this.isBlocklyLibraryLoaded(projectPath, libPackageName)) {
        continue;
      }

      if (
        this.blocklyService.isLibraryPackageNameUsedByCurrentProject(libPackageName)
        || this.isProjectLibraryDeclaredAsUsed(projectPath, libPackageName)
      ) {
        console.warn('[PackageJsonWatch] library dependency removed but still used:', libPackageName);
        this.message.warning(`${libPackageName} 已从 package.json 移除，但项目中仍有相关积木`, { nzDuration: 5000 });
        continue;
      }

      shouldRebuildRuntime = true;
    }

    if (shouldRebuildRuntime && this.watchedPackageJsonProjectPath === projectPath) {
      const current = this.projectService.captureCurrentProjectGuard();
      const retry = this.projectService.captureBlocklyLibraryRuntimeRetry(projectPath, current);
      try {
        await this.projectService.rebuildBlocklyRuntimeAfterLibraryChange(projectPath);
        candidateNames.forEach((name) => this.pendingLibraryLoadAttempts.delete(name));
      } catch (error) {
        if (!current()) return;
        const errorMessage = (error as Error)?.message || String(error);
        if (errorMessage.startsWith('[BlocklyLibraryRuntime] retained dependencies are not ready:')) {
          let shouldRetry = false;
          for (const libPackageName of stillRemovedLibraryNames) {
            const attempts = (this.pendingLibraryLoadAttempts.get(libPackageName) || 0) + 1;
            if (attempts < this.maxPendingLibraryLoadAttempts) {
              this.pendingLibraryLoadAttempts.set(libPackageName, attempts);
              this.pendingRemovedLibraryDependencies.add(libPackageName);
              shouldRetry = true;
            } else {
              this.pendingLibraryLoadAttempts.delete(libPackageName);
            }
          }
          if (shouldRetry) {
            console.warn('[PackageJsonWatch] retained libraries are not ready; retrying runtime rebuild:', errorMessage);
            this.scheduleRemovedLibrarySettle(projectPath);
            return;
          }
        }

        console.error('[PackageJsonWatch] Blockly runtime rebuild after library removal failed:', error);
        this.operationFailures.report({
          operation: 'blockly-library-runtime-refresh', title: this.translate.instant('LIB_MANAGER.RUNTIME_REFRESH_FAILED'),
          error, projectPath, stage: 'runtime-rebuild', target: { removedPackages: stillRemovedLibraryNames.join(', ') },
          retry: retry && !this.projectService.hasBlocklyRuntimeRecovery(projectPath) ? retry : undefined,
        });
      }
    }
  }

  private refreshPackageJsonDependencySnapshot(projectPath: string): boolean {
    try {
      const packageJsonPath = this.electronService.pathJoin(projectPath, 'package.json');
      const content = this.electronService.readFile(packageJsonPath);
      const packageJson = JSON.parse(content);
      this.watchedPackageJsonSignature = content;
      this.watchedLibraryDependencies = this.getDeclaredBlocklyLibraryDependencies(packageJson);
      this.watchedBoardDependencies = this.getDeclaredBoardDependencies(packageJson);
      return true;
    } catch (error) {
      console.warn('[PackageJsonWatch] failed to snapshot package.json:', error);
      return false;
    }
  }

  private getDeclaredBlocklyLibraryDependencies(packageJson: any): Map<string, string> {
    const dependencies = {
      ...(packageJson?.dependencies || {}),
      ...(packageJson?.devDependencies || {}),
    };

    const libraryDependencies = new Map<string, string>();
    for (const [name, version] of Object.entries(dependencies)) {
      if (typeof name === 'string' && this.isBlocklyLibraryPackageName(name)) {
        libraryDependencies.set(name, String(version ?? ''));
      }
    }

    return libraryDependencies;
  }

  /** 从项目 dependencies 中提取已声明的开发板包依赖。 */
  private getDeclaredBoardDependencies(packageJson: any): Map<string, string> {
    const dependencies = packageJson?.dependencies || {};

    const boardDependencies = new Map<string, string>();
    for (const [name, version] of Object.entries(dependencies)) {
      if (typeof name === 'string' && this.isBoardPackageName(name)) {
        boardDependencies.set(name, String(version ?? ''));
      }
    }

    return boardDependencies;
  }

  /** 记录新增开发板依赖，并进入等待安装完成后的重载流程。 */
  private handleAddedBoardDependencies(
    projectPath: string,
    addedBoardNames: string[],
    previousBoardDependencies: Map<string, string>,
  ): void {
    const addedBoardNameSet = new Set(addedBoardNames);
    const previousBoardNames = Array.from(previousBoardDependencies.keys())
      .filter((name) => !addedBoardNameSet.has(name))
      .sort((a, b) => a.localeCompare(b));

    this.pendingBoardDependencyReload = {
      projectPath,
      addedBoardNames,
      previousBoardNames,
      attempts: 0,
    };
    this.schedulePendingBoardReload(projectPath, 0);
  }

  /** 安排一次开发板切换重载检查，用于等待 npm install 写完新开发板文件。 */
  private schedulePendingBoardReload(projectPath: string, delayMs: number): void {
    if (this.pendingBoardReloadTimer) {
      clearTimeout(this.pendingBoardReloadTimer);
    }

    this.pendingBoardReloadTimer = setTimeout(() => {
      this.pendingBoardReloadTimer = null;
      void this.reloadProjectAfterBoardDependencyChange(projectPath);
    }, delayMs);
  }

  private async reloadProjectAfterDevelopmentModeChange(
    projectPath: string,
    nextProjectMode: string,
  ): Promise<void> {
    if (this.watchedPackageJsonProjectPath !== projectPath) {
      return;
    }

    this.stopPackageJsonDependencyWatch();
    try {
      const reopened = await this.projectService.projectOpen(projectPath, { reason: 'reload' });
      if (!reopened) {
        throw new Error('Project reload was not started');
      }
    } catch (error) {
      console.error('[PackageJsonWatch] reload after devmode change failed:', error);
      this.message.error(
        `切换开发模式为 ${nextProjectMode} 后重新加载项目失败: `
        + `${(error as Error)?.message || String(error)}`,
      );
      this.startPackageJsonDependencyWatch(projectPath);
    }
  }

  /** 在新开发板包就绪后，移除旧开发板并重新打开项目。 */
  private async reloadProjectAfterBoardDependencyChange(projectPath: string): Promise<void> {
    const pending = this.pendingBoardDependencyReload;
    if (!pending || pending.projectPath !== projectPath || this.boardDependencyReloadInProgress) {
      return;
    }

    if (this.watchedPackageJsonProjectPath !== projectPath) {
      return;
    }

    const notReadyBoardNames = pending.addedBoardNames.filter(
      (boardName) => !this.isBoardPackageReady(projectPath, boardName),
    );
    if (notReadyBoardNames.length > 0 && pending.attempts < this.maxPendingBoardReloadAttempts) {
      pending.attempts += 1;
      this.schedulePendingBoardReload(projectPath, this.pendingBoardReloadRetryMs);
      return;
    }

    if (notReadyBoardNames.length > 0) {
      console.warn('[PackageJsonWatch] board dependency was not ready before reload:', notReadyBoardNames);
    }

    const previousBoardNames = [...pending.previousBoardNames];
    const addedBoardNames = [...pending.addedBoardNames];
    const current = this.projectService.captureCurrentProjectGuard();
    this.stopPackageJsonDependencyWatch();
    this.boardDependencyReloadInProgress = true;

    try {
      await this.projectService.reconcileBlocklyEnvironment(previousBoardNames.filter(name => !addedBoardNames.includes(name)));
      this.projectService.resolveBoardSwitchReload();
      this.boardDependencyReloadInProgress = false;
      this.startPackageJsonDependencyWatch(projectPath);
    } catch (error) {
      this.boardDependencyReloadInProgress = false;
      const waitingSwitch = this.projectService.rejectBoardSwitchReload(error);
      console.error('[PackageJsonWatch] reload after board dependency change failed:', error);
      if (!waitingSwitch && current()) this.operationFailures.report({
        operation: 'blockly-board-reconcile', title: this.translate.instant('PROJECT.BOARD_RUNTIME_RELOAD_FAILED'),
        error, projectPath, stage: 'environment-reconcile',
        target: { previousBoards: previousBoardNames.join(', '), selectedBoards: addedBoardNames.join(', ') },
      });
      this.startPackageJsonDependencyWatch(projectPath);
    }
  }

  private schedulePendingLibraryLoad(projectPath: string, delayMs: number): void {
    if (this.pendingLibraryLoadTimer) {
      clearTimeout(this.pendingLibraryLoadTimer);
    }

    this.pendingLibraryLoadTimer = setTimeout(() => {
      this.pendingLibraryLoadTimer = null;
      void this.loadPendingLibraries(projectPath);
    }, delayMs);
  }

  private async loadPendingLibraries(projectPath: string): Promise<void> {
    if (this.pendingLibraryLoadInProgress || this.pendingLibraryDependencies.size === 0) {
      return;
    }

    if (this.watchedPackageJsonProjectPath !== projectPath) {
      return;
    }

    if (await this.libraryMutationBusy(projectPath)) { this.schedulePendingLibraryLoad(projectPath, this.pendingLibraryLoadRetryMs); return; }
    this.pendingLibraryLoadInProgress = true;
    let shouldLoadInstalledLibraries = false;
    try {
      const pendingLibraryNames = Array.from(this.pendingLibraryDependencies).sort((a, b) =>
        this.compareBlocklyLibraryNames(a, b),
      );
      for (const libPackageName of pendingLibraryNames) {
        if (this.watchedPackageJsonProjectPath !== projectPath) {
          return;
        }

        if (this.isBlocklyLibraryLoaded(projectPath, libPackageName)) {
          shouldLoadInstalledLibraries = true;
          this.clearPendingLibrary(libPackageName);
          continue;
        }

        if (!this.isolatedLibraryInstallFailures?.has(libPackageName)
          && this.isBlocklyLibraryPackageReady(projectPath, libPackageName)) {
          await this.blocklyService.loadLibrary(libPackageName, projectPath);
          if (this.isBlocklyLibraryLoaded(projectPath, libPackageName)) {
            shouldLoadInstalledLibraries = true;
            this.clearPendingLibrary(libPackageName);
            continue;
          }
        }

        const attempts = (this.pendingLibraryLoadAttempts.get(libPackageName) || 0) + 1;
        if (attempts >= this.maxPendingLibraryLoadAttempts) {
          console.warn('[PackageJsonWatch] library dependency was not ready:', libPackageName);
          this.clearPendingLibrary(libPackageName);
        } else {
          this.pendingLibraryLoadAttempts.set(libPackageName, attempts);
        }
      }
    } finally {
      this.pendingLibraryLoadInProgress = false;
    }

    if (shouldLoadInstalledLibraries && this.watchedPackageJsonProjectPath === projectPath) {
      await this.loadInstalledBlocklyLibraries(projectPath);
    }

    if (this.pendingLibraryDependencies.size > 0 && this.watchedPackageJsonProjectPath === projectPath) {
      this.schedulePendingLibraryLoad(projectPath, this.pendingLibraryLoadRetryMs);
    }
  }

  private async loadInstalledBlocklyLibraries(projectPath: string): Promise<void> {
    try {
      const installedLibraries = await this.npmService.getAllInstalledLibraries(projectPath);
      for (const lib of installedLibraries) {
        const libPackageName = lib?.name;
        if (typeof libPackageName !== 'string' || this.isolatedLibraryInstallFailures?.has(libPackageName)) {
          continue;
        }
        if (this.isBlocklyLibraryLoaded(projectPath, libPackageName)) {
          continue;
        }
        if (!this.isBlocklyLibraryPackageReady(projectPath, libPackageName)) {
          continue;
        }

        await this.blocklyService.loadLibrary(libPackageName, projectPath);
      }
    } catch (error) {
      console.warn('[PackageJsonWatch] failed to load installed Blockly libraries:', error);
    }
  }

  private clearPendingLibrary(libPackageName: string): void {
    this.pendingLibraryDependencies.delete(libPackageName);
    this.pendingLibraryLoadAttempts.delete(libPackageName);
  }

  private compareBlocklyLibraryNames(a: string, b: string): number {
    return this.blocklyLibraryPackageService.compareLibraryNames(a, b);
  }

  private isBlocklyLibraryLoaded(projectPath: string, libPackageName: string): boolean {
    return this.blocklyService.loadedLibraries.has(
      this.blocklyLibraryPackageService.getPackagePath(projectPath, libPackageName),
    );
  }

  private isBlocklyLibraryPackageReady(projectPath: string, libPackageName: string): boolean {
    return this.blocklyLibraryPackageService.isPackageReady(projectPath, libPackageName);
  }

  /** 判断开发板包的核心文件是否已经安装完成。 */
  private isBoardPackageReady(projectPath: string, boardPackageName: string): boolean {
    const boardPackagePath = this.getNodeModulePackagePath(projectPath, boardPackageName);
    return ['package.json', 'board.json'].every((fileName) =>
      this.electronService.exists(this.electronService.pathJoin(boardPackagePath, fileName)),
    );
  }

  /** 生成 node_modules 下包路径，兼容 @scope/name 包名。 */
  private getNodeModulePackagePath(projectPath: string, packageName: string): string {
    return this.electronService.pathJoin(projectPath, 'node_modules', ...packageName.split('/'));
  }

  /** 返回 package.json 已声明但 node_modules 中尚未就绪的顶层依赖。 */
  private getMissingDeclaredDependencies(projectPath: string, packageJson: any): string[] {
    const dependencies = {
      ...(packageJson?.dependencies || {}),
      ...(packageJson?.devDependencies || {}),
    };

    return Object.keys(dependencies)
      .filter((packageName) => {
        const packagePath = this.getNodeModulePackagePath(projectPath, packageName);
        return !this.electronService.exists(this.electronService.pathJoin(packagePath, 'package.json'));
      })
      .sort((a, b) => a.localeCompare(b));
  }

  private getMissingProjectLibraries(
    projectPath: string,
    packageJson: any,
    projectDocument: BlocklyProjectDocument,
  ): MissingLibInfo[] {
    const manifest = this.normalizeUsedLibraryManifest(packageJson?.[AILY_BLOCKLY_USED_LIBRARIES_FIELD]);
    const manifestEntries = Object.entries(manifest);

    const projectBlockTypes = new Set(this.blocklyService.collectBlockTypesFromProjectDocument(projectDocument));
    const declaredLibraryDependencies = this.getDeclaredBlocklyLibraryDependencies(packageJson);
    const missingLibraries: MissingLibInfo[] = [];

    for (const [packageName, entry] of manifestEntries) {
      if (!this.isBlocklyLibraryPackageName(packageName)) {
        continue;
      }

      const usedBlockType = entry.blockTypes.find((blockType) => projectBlockTypes.has(blockType));
      if (entry.blockTypes.length > 0 && !usedBlockType) {
        continue;
      }

      const declaredVersion = declaredLibraryDependencies.get(packageName) || '';
      if (this.isBlocklyLibraryPackageReady(projectPath, packageName)) {
        continue;
      }

      missingLibraries.push({
        blockType: usedBlockType || entry.blockTypes[0] || '',
        name: packageName,
        version: declaredVersion || entry.version || '',
        localPath: declaredVersion.startsWith('file:')
          ? this.resolveProjectLocalLibraryPath(projectPath, declaredVersion.slice(5))
          : this.resolveManifestLocalPath(projectPath, entry),
      });
    }

    // Older projects have no usage manifest. A declared but absent library is
    // still a concrete dependency and must reach the same recovery dialog.
    for (const [name, version] of declaredLibraryDependencies) {
      if (this.isBlocklyLibraryPackageReady(projectPath, name)
        || missingLibraries.some(lib => lib.name === name)) continue;
      missingLibraries.push({
        blockType: '', name, version,
        localPath: version.startsWith('file:')
          ? this.resolveProjectLocalLibraryPath(projectPath, version.slice(5)) : '',
      });
    }

    return missingLibraries.sort((a, b) => this.compareBlocklyLibraryNames(a.name, b.name));
  }

  private normalizeUsedLibraryManifest(value: any): BlocklyUsedLibraryManifest {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return {};
    }

    const manifest: BlocklyUsedLibraryManifest = {};
    for (const [packageName, rawEntry] of Object.entries(value)) {
      if (!this.isBlocklyLibraryPackageName(packageName) || !rawEntry || typeof rawEntry !== 'object') {
        continue;
      }

      const entry = rawEntry as Partial<BlocklyUsedLibraryManifestEntry>;
      const blockTypes = Array.isArray(entry.blockTypes)
        ? entry.blockTypes.filter((blockType): blockType is string => typeof blockType === 'string' && blockType.length > 0)
        : [];
      const localPath = typeof entry.localPath === 'string' && entry.localPath.length > 0
        ? entry.localPath
        : undefined;

      manifest[packageName] = {
        version: typeof entry.version === 'string' ? entry.version : String(entry.version || ''),
        localPath,
        blockTypes: Array.from(new Set(blockTypes)).sort(),
        updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
      };
    }

    return manifest;
  }

  private resolveManifestLocalPath(projectPath: string, entry: BlocklyUsedLibraryManifestEntry): string {
    if (entry.localPath) {
      return entry.localPath;
    }

    if (!entry.version?.startsWith('file:')) {
      return '';
    }

    const filePath = entry.version.slice(5);
    return this.resolveProjectLocalLibraryPath(projectPath, filePath);
  }

  private resolveProjectLocalLibraryPath(projectPath: string, filePath: string): string {
    if (!filePath) {
      return '';
    }

    if (window['path']?.isAbsolute?.(filePath) || /^[A-Za-z]:[\\/]/.test(filePath)
      || /^\\\\[^\\]+\\[^\\]+/.test(filePath)) {
      return filePath;
    }

    return this.electronService.pathJoin(projectPath, filePath);
  }

  private async restoreMissingProjectLibraries(projectPath: string, missingLibraries: MissingLibInfo[], session: ProjectDependencySession): Promise<boolean> {
    this.projectService.assertProjectDependencySession(session);
    // A same-project recovery continues this load using the saved exact specs
    // and existing sources. It must not require a second human reload.
    if (this.projectService.hasSavedRecoveryTarget(projectPath)) {
      assertKnownMissingLibraryRecoverySources(missingLibraries, source => this.electronService.exists(source));
      await this.installMissingBlocklyLibraries(projectPath, missingLibraries, session, true);
      this.projectService.assertProjectDependencySession(session);
      return true;
    }
    try {
      this.projectService.assertProjectDependencySession(session);
      await new Promise<void>((resolve, reject) => {
        const modalRef = this.modal.create({
          nzTitle: null,
          nzFooter: null,
          nzClosable: false,
          nzBodyStyle: { padding: '0' },
          nzContent: PasteInstallDialogComponent,
          nzData: {
            missingLibs: missingLibraries,
            title: '项目缺少积木库',
            message: missingLibraries.some(lib => lib.localPath && !this.electronService.exists(lib.localPath))
              ? '项目依赖原作者电脑上的本地积木库；当前设备没有该路径。请选择本机对应库目录，再恢复并加载项目。'
              : '项目中仍在使用以下积木库，但 package.json 或 node_modules 中已缺失。需要先恢复库，再加载项目。',
            confirmText: '恢复并加载项目',
            installFn: async (libs: MissingLibInfo[]) => {
              await this.projectService.runProjectDependencyTask(session, () => this.installMissingBlocklyLibraries(projectPath, libs, session));
            },
          },
          nzWidth: '450px',
        });

        const onAbort = () => {
          modalRef.destroy();
          try { this.projectService.assertProjectDependencySession(session); } catch (error) { reject(error); }
        };
        session.signal.addEventListener('abort', onAbort, { once: true });
        modalRef.afterClose.subscribe((result: any) => {
          session.signal.removeEventListener('abort', onAbort);
          if (result?.result === 'installed') {
            resolve();
          } else {
            reject(new Error('cancelled'));
          }
        });
      });
      this.projectService.assertProjectDependencySession(session);
      return true;
    } catch (error) {
      this.projectService.assertProjectDependencySession(session);
      if ((error as Error)?.message !== 'cancelled') {
        console.error('恢复项目缺失库失败:', error);
      }
      return false;
    }
  }

  private async installMissingBlocklyLibraries(projectPath: string, libraries: MissingLibInfo[], session: ProjectDependencySession, savedSpecs = false): Promise<void> {
    this.projectService.assertProjectDependencySession(session);
    const localLibraries = libraries.filter((lib) => lib.localPath);
    const npmLibraries = libraries.filter((lib) => !lib.localPath);
    const installs: MissingLibraryInstall[] = [];
    for (const lib of localLibraries) {
      if (!lib.localPath || !this.electronService.exists(lib.localPath)) {
        throw new Error(`${lib.name} 的本地库路径不存在: ${lib.localPath || 'unknown'}`);
      }
      const localPackagePath = this.electronService.pathJoin(lib.localPath, 'package.json');
      if (!this.electronService.exists(localPackagePath)
        || JSON.parse(this.electronService.readFile(localPackagePath))?.name !== lib.name) {
        throw new Error(`所选目录不是 ${lib.name} 积木库: ${lib.localPath}`);
      }

      installs.push({ packages: [`${lib.name}@file:./local-libraries/${lib.name}`],
        localSource: { packageName: lib.name, source: lib.localPath, force: false } });
    }
    if (npmLibraries.length > 0) {
      installs.push({ packages: npmLibraries.map((lib) => savedSpecs ? `${lib.name}@${lib.version.trim()}` : this.getNpmInstallSpec(lib)) });
    }
    if (!installs.length) return;
    const current = () => this.projectService.assertProjectDependencySession(session);
    const storage = await window['fs'].openProjectSyncStorage(projectPath, current);
    current();
    const executorPid = storage?.executor?.hostPid;
    if (!Number.isSafeInteger(executorPid) || executorPid <= 0) throw new Error('Missing library recovery has no current physical Main owner.');
    const registry = this.configService.getNpmRegistryForProject(this.projectService.currentPackageData);
    await installMissingLibrariesManaged({ project: projectPath, installs, host: window['libraryDependencies'],
      signal: session.signal, assertCurrent: current,
      options: { installLinks: false, ...(registry ? { '@aily-project:registry': registry } : {}) },
      cancel: requestId => window['ipcRenderer'].invoke('library-dependencies', {
        operation: 'cancelEnvironment', projectPath, request: { requestId } }),
      verify: (requestId, packages) => readManagedLibraryEnvironment(projectPath,
        { requestId, originalTargetPid: executorPid }, { packages, removedPackages: [] }, current),
    });
    current();
    for (const lib of libraries) {
      await this.blocklyService.loadLibrary(lib.name, projectPath);
      this.projectService.assertProjectDependencySession(session);
    }
  }

  private getNpmInstallSpec(lib: MissingLibInfo): string {
    const version = (lib.version || '').trim();
    if (!version || version.startsWith('file:') || /[\s"'`]/.test(version)) {
      return lib.name;
    }
    return `${lib.name}@${version}`;
  }

  private handleMissingProjectLibrariesCancelled(missingLibraries: MissingLibInfo[]): void {
    const libraryNames = missingLibraries.map((lib) => lib.name).join(', ');
    const text = `项目缺少仍在使用的积木库：${libraryNames}`;
    this.uiService.updateFooterState({ owner: 'blockly-project-load', text: '' });
    this.noticeService.update({
      projectPath: this.projectService.currentProjectPath,
      title: '项目加载已暂停',
      text,
      detail: `${text}\n请恢复缺失库后重新打开项目，避免未知积木在加载后被丢失。`,
      state: 'error',
    });
  }

  private readProjectPackageJson(projectPath: string): any | null {
    try {
      const packageJsonPath = this.electronService.pathJoin(projectPath, 'package.json');
      return JSON.parse(this.electronService.readFile(packageJsonPath));
    } catch (error) {
      console.warn('读取项目 package.json 失败:', error);
      return null;
    }
  }

  private isProjectLibraryDeclaredAsUsed(projectPath: string, packageName: string): boolean {
    const packageJson = this.readProjectPackageJson(projectPath);
    const manifest = this.normalizeUsedLibraryManifest(packageJson?.[AILY_BLOCKLY_USED_LIBRARIES_FIELD]);
    const entry = manifest[packageName];
    if (!entry) {
      return false;
    }

    if (entry.blockTypes.length === 0) {
      return true;
    }

    const currentBlockTypes = new Set(this.blocklyService.collectBlockTypesFromProjectDocument(this.blocklyService.getProjectDocument()));
    return entry.blockTypes.some((blockType) => currentBlockTypes.has(blockType));
  }

  private isBlocklyLibraryPackageName(packageName: string): boolean {
    return this.blocklyLibraryPackageService.isLibraryPackageName(packageName);
  }

  /** 判断包名是否为 Aily 开发板包。 */
  private isBoardPackageName(packageName: string): boolean {
    return /^@aily-project(?:-linux)?\/board-[a-zA-Z0-9._-]+$/.test(packageName);
  }

  openProjectManager(event?: MouseEvent) {
    if (this.blocklyService.checkAiWaiting()) {
      return;
    }
    // hideChaff 会关闭所有打开的下拉、输入、WidgetDiv 和 DropDownDiv
    this.blocklyService.workspace.hideChaff();
    // this.uiService.closeToolAll();
    this.showLibraryManager = !this.showLibraryManager;
    this.cd.detectChanges();
  }

  // 检查是否需要显示新手引导
  private checkBlocklyOnboarding() {
    const hasSeenOnboarding =
      this.configService.data.blocklyOnboardingCompleted;
    if (!hasSeenOnboarding) {
      // 延迟显示引导，确保 Blockly 工作区已完全渲染
      setTimeout(() => {
        this.onboardingService.start(BLOCKLY_ONBOARDING_CONFIG, {
          onClosed: () => this.onOnboardingClosed(),
          onCompleted: () => this.onOnboardingClosed(),
        });
      }, 500);
    }
  }

  // 引导关闭或完成时的处理
  private onOnboardingClosed() {
    this.configService.data.blocklyOnboardingCompleted = true;
    this.configService.save();
  }

  // 测试用
  reload() {
    this.projectService.projectOpen();
  }

}
