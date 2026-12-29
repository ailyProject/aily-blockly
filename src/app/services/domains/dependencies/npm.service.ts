import { HttpClient } from '@angular/common/http';
import { Inject, Injectable } from '@angular/core';
import { lastValueFrom, reduce } from 'rxjs';

import {
  CmdService,
  type CmdOutput,
  ElectronService,
  LogOptions,
  LogService,
} from '@core/platform/public-api';

import { API } from '../../../configs/api.config';
import { ProjectService, type PlatformDependencyFailure } from '@domain/project/public-api';
import { TranslateService } from '@ngx-translate/core';
import { satisfies, valid, validRange, gt, minVersion, coerce } from 'semver';

import {
  resolvePlatformPackageDirOnDisk,
  resolvePlatformPackageEntries,
} from '../../../utils/platform-packages.utils';

import { BlocklyLibraryPackageService } from './blockly-library-package.service';
import { ConfigService } from '@core/preferences/public-api';
import { canRetryCloudBuildLocally, confirmCoderCloudPreflightFailure, isCoderCloudPreflightFailure, isUnsupportedCloudBuild } from '../../../utils/cloud-build-progress.utils';
import { getCloudEditorDependencies, type CloudBoardProfile } from '../../../utils/cloud-build-settings.utils';
import { scanCloudDependencyInventory, type CloudDependencyInventory, type CloudDependencyPackage,
  type IsolatedBlocklyLibraryFailure } from './cloud-dependency-inventory';
import { findCompilerIntegrityProblem } from '../../../utils/compiler-integrity.utils';
import { readyVersionedPlatformResource, versionedPlatformResource } from '../../../utils/versioned-platform-resource.utils';
import { projectDependencyInstallDiagnostic } from '../../../utils/project-dependency-diagnostic.utils';

import {
  appendScopedNpmRegistry,
  isAilyBoardPackageName,
  isAilyLibraryPackageName,
  type NoticeOptions,
} from '@shared/public-api';

import {
  clearGlobalDependencyResources,
  clearGlobalDependencyResourceDirectories,
  GlobalDependencyUsageState,
  listGlobalDependencyResources,
  reconcileGlobalDependencyUsage,
} from '../../../utils/global-dependency-cleanup.utils';

import {
  DEPENDENCY_APPLICATION_PORT,
  type DependencyApplicationPort,
} from './ports/dependency-application.port';

type GlobalDependencyUsageFile = GlobalDependencyUsageState;
type ProjectDependencySession = ReturnType<ProjectService['getProjectDependencySession']>;

interface ProjectDependencyInstallOptions {
  onRetryInstall?: () => void;
  onProjectInstallFailure?: (detail: string, stage: 'install' | 'sources') => void;
  /** The complete project workflow prepares sources after the SDK and tools. */
  deferCoderSources?: boolean;
  /** Read board metadata while existing local library sources are prepared.
   * No generator registration or editing until both checks have succeeded. */
  readInstalledBoard?: () => Promise<void>;
  deferSuccessNotice?: boolean;
  /** 只在本次统一准备流程内传递扫描结果，独立检查和下次编译仍重新读取磁盘。 */
  cloudInventory?: { value?: CloudDependencyInventory };
}

export interface GlobalDependencyRemovalResult {
  packageNames: string[];
  resourcePaths: string[];
}

const GLOBAL_DEPENDENCY_USAGE_FILE = 'dependency-usage.json';

@Injectable({
  providedIn: 'root'
})

export class NpmService {
  constructor(
    private http: HttpClient,
    private electronService: ElectronService,
    private prjService: ProjectService,
    private cmdService: CmdService,
    @Inject(DEPENDENCY_APPLICATION_PORT)
    private application: DependencyApplicationPort,
    private translate: TranslateService,
    private logService: LogService,
    private blocklyLibraryPackageService: BlocklyLibraryPackageService,
    private configService: ConfigService,
  ) {
    this.logService.stateSubject.subscribe((log) => {
      this.handleBoardDependencyProgressLog(log);
    });
  }

  isInstalling = false;
  private boardDependencyInstallProgress?: BoardDependencyInstallProgress;
  private localCompilePreparation?: { session: ProjectDependencySession; isCancelled: () => boolean; stop: () => void };
  // 只有启动安装状态的工程会话才能结束该状态，防止旧任务覆盖新工程的进度。
  private boardInstallOwnerSession?: ProjectDependencySession;
  private boardDepsInstallPromise?: { session: ProjectDependencySession; promise: Promise<void> };
  private projectDepsInstallPromises?: Map<ProjectDependencySession, Promise<boolean>>;
  private projectNpmFailures?: WeakSet<ProjectDependencySession>;
  // 仅合并同一会话中正在执行的扫描/解压；完成后移除，后续编译仍会检查磁盘上的修改。
  private cloudDependencyWork?: WeakMap<ProjectDependencySession, {
    inventories: Map<string, Promise<CloudDependencyInventory>>;
    sources: Map<string, Promise<void>>;
  }>;
  private cloudInventoryGenerations?: WeakMap<CloudDependencyInventory, object>;

  private getCloudDependencyWork(session: ProjectDependencySession) {
    const work = this.cloudDependencyWork ??= new WeakMap();
    let generation = work.get(session);
    if (!generation) work.set(session, generation = { inventories: new Map(), sources: new Map() });
    return generation;
  }

  invalidateCloudDependencyInventory(session: ProjectDependencySession): void {
    // npm 修复可能替换依赖目录，旧扫描及解压结果必须失效。
    this.cloudDependencyWork?.delete(session);
  }

  async getBlocklyLibraryInstallFailures(projectPath: string, session = this.prjService.getProjectDependencySession(projectPath)):
    Promise<readonly IsolatedBlocklyLibraryFailure[]> {
    this.assertDependencySession(session);
    const host = window['libraryDependencies'];
    if (typeof host?.getBlocklyLibraryInstallFailures !== 'function' || this.isAilyCodeProjectRoot(projectPath)) return [];
    const failures = await host.getBlocklyLibraryInstallFailures(projectPath);
    this.assertDependencySession(session);
    return failures;
  }

  private async getCloudDependencyInventory(projectPath: string, session: ProjectDependencySession,
    forSourcePreparation = false): Promise<CloudDependencyInventory> {
    this.assertDependencySession(session);
    const generation = this.getCloudDependencyWork(session);
    const root = window['path'].resolve(projectPath);
    const host = window['libraryDependencies'];
    const readIsolatedFailures = forSourcePreparation && typeof host?.getBlocklyLibraryInstallFailures === 'function'
      && !this.isAilyCodeProjectRoot(projectPath);
    // Installation verification remains strict even when a concurrent compile
    // is preparing the available sources of an already opened project.
    const scanKey = readIsolatedFailures ? `sources:${root}` : root;
    const existing = generation.inventories.get(scanKey);
    if (existing) return existing;
    const assertCurrent = () => {
      this.assertDependencySession(session);
      if (this.getCloudDependencyWork(session) !== generation) {
        throw Object.assign(new Error('Cloud dependency installation changed.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
      }
    };
    const promise = (async () => {
      const isolatedBlocklyLibraryFailures = readIsolatedFailures
        ? await this.getBlocklyLibraryInstallFailures(projectPath, session)
        : undefined;
      assertCurrent();
      return scanCloudDependencyInventory(projectPath, { path: window['path'], fs: window['fs'], assertCurrent,
        isolatedBlocklyLibraryFailures });
    })();
    generation.inventories.set(scanKey, promise);
    try {
      const inventory = await promise;
      (this.cloudInventoryGenerations ??= new WeakMap()).set(inventory, generation);
      return inventory;
    }
    finally { if (generation.inventories.get(scanKey) === promise) generation.inventories.delete(scanKey); }
  }

  private isDependencySessionCurrent(session?: ProjectDependencySession): boolean {
    if (!session) return true;
    try {
      this.prjService.assertProjectDependencySession(session);
      return true;
    } catch {
      return false;
    }
  }

  private assertDependencySession(session?: ProjectDependencySession): void {
    if (session) this.prjService.assertProjectDependencySession(session);
  }

  private getNpmErrorMessage(error: any): string {
    return (error?.message || String(error)).replace(/^Error invoking remote method 'npm-run': Error:\s*/i, '');
  }

  private platformDependencyInstallError(error: unknown, target: Pick<PlatformDependencyFailure, 'packageName' | 'version'>) {
    const detail = this.getNpmErrorMessage(error);
    const npmCode = /\bnpm (?:error|ERR!) code ([A-Z0-9_]+)/i.exec(detail)?.[1]?.toUpperCase();
    const systemCode = (error as { code?: unknown } | null)?.code;
    const noVersion = `No matching version found for ${target.packageName}@${target.version}`;
    const exactVersionMissing = valid(target.version) && npmCode === 'ETARGET'
      && detail.split(/\r?\n/).some(line => line.trim().replace(/\.$/, '').endsWith(noVersion));
    const transportErrors = ['EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'ESOCKETTIMEDOUT'];
    const retryable = transportErrors.some(code => code === npmCode || code === systemCode);
    const disposition = exactVersionMissing ? 'unavailable' : retryable ? 'retryable' : 'blocked';
    const dependencyFailure: PlatformDependencyFailure = { ...target, disposition };
    return Object.assign(new Error(detail, { cause: error }), {
      code: typeof systemCode === 'string' ? systemCode : npmCode || 'CODER_PLATFORM_DEPENDENCY_FAILED',
      details: { dependencyFailure },
    });
  }

  private coderDependencyRetryError(projectPath: string) {
    const dependencyFailure = this.prjService.getProjectPlatformDependencyFailure(projectPath);
    const error = new Error(this.translate.instant('NPM.DEPS_RETRY_REQUIRED'));
    return dependencyFailure ? Object.assign(error, {
      code: 'CODER_PLATFORM_DEPENDENCY_FAILED', buildOutcome: 'not-started', details: { dependencyFailure },
    }) : error;
  }

  private traceToAppLog(event: string, data: any = {}): void {
    try {
      if (window['ipcRenderer']?.invoke) {
        void window['ipcRenderer']
          .invoke('log-info', `[PROC_TRACE][NPM_SERVICE_${event}] ${JSON.stringify(data)}`)
          .catch(() => {});
      }
    } catch {
      // 诊断日志不能影响安装流程
    }
  }

  private clampProgress(value: number): number {
    return Math.max(0, Math.min(100, Math.round(value)));
  }

  private updateBoardDependencyNotice(progress: BoardDependencyInstallProgress, value: number) {
    if (!this.isDependencySessionCurrent(progress.session)) return;
    const preparation = this.localCompilePreparation?.session === progress.session ? this.localCompilePreparation : undefined;
    if (preparation?.isCancelled()) return;
    const nextProgress = Math.max(progress.lastProgress, this.clampProgress(value));

    progress.lastProgress = nextProgress;

    const notice: NoticeOptions = {
      title: this.translate.instant('NPM.DEPENDENCY_INSTALLING_TITLE'),
      text: this.translate.instant('NPM.INSTALLING_DEPENDENCY', { name: progress.name }),
      state: 'doing',
      progress: nextProgress,
      ...(preparation ? { stop: preparation.stop, setTimeout: 0 } : {}),
    };
    if (progress.publish) progress.publish(notice);
    else this.application.updateNotice(notice);
  }

  private parseDependencyProgressLog(log: LogOptions): { phase: 'download' | 'extract', percent: number } | null {
    const text = String(log?.detail || log?.title || '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim();

    if (!text) {
      return null;
    }

    if (/^(下载完成|Download complete)[:：]/i.test(text)) {
      return { phase: 'download', percent: 100 };
    }

    const pattern = /^(下载进度|Download progress|解压进度|Extract(?:ion)? progress)[:：]?\s*(\d+(?:\.\d+)?)/i;
    const match = text.match(pattern);

    if (!match) {
      return null;
    }

    const percent = Math.max(0, Math.min(100, Number(match[2])));
    const isDownload = /^(下载进度|Download progress)/i.test(match[1]);

    return {
      phase: isDownload ? 'download' : 'extract',
      percent
    };
  }

  private startBoardDependencyProgress(session: ProjectDependencySession | undefined, total: number, index: number, name: string,
    version?: string, publish?: (notice: NoticeOptions) => void) {
    const progress: BoardDependencyInstallProgress = {
      session, total, index, name, version, publish, downloadProgress: 0, extractProgress: 0,
      lastProgress: Math.max(1, this.clampProgress((index / total) * 100)),
    };
    this.boardDependencyInstallProgress = progress;
    this.updateBoardDependencyNotice(progress, progress.lastProgress);
    return progress;
  }

  private formatDependencyProgressBar(detail: string, percent: number): string {
    // Older package scripts already include their own character bar.
    if (/\[[# .-]+\]/.test(detail)) return detail;
    const filled = Math.round(Math.max(0, Math.min(100, percent)) * 30 / 100);
    const bar = `[${'#'.repeat(filled)}${'-'.repeat(30 - filled)}]`;
    const prefix = /^((?:下载进度|Download progress|解压进度|Extract(?:ion)? progress)[:：]?\s*\d+(?:\.\d+)?%)/i;
    if (prefix.test(detail)) return detail.replace(prefix, `$1 ${bar}`);
    // Completion replaces the same download row, so retain its full bar.
    if (/^(下载完成|Download complete)[:：]/i.test(detail)) return `${detail} ${bar} 100%`;
    return detail;
  }

  private boardDependencyCommandOutput(progress: BoardDependencyInstallProgress): (output: CmdOutput) => void {
    progress.commandOutput = true;
    const pending = { stdout: '', stderr: '' };
    const consume = (line: string) => {
      const detail = line.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim();
      const parsed = this.parseDependencyProgressLog({ detail });
      if (!parsed) return;
      this.handleBoardDependencyProgressLog({ detail }, progress);
      // Keep each package's own percentages in the bottom log. The notice uses
      // aggregate progress; log merging must never combine different packages.
      this.logService.update({
        title: `${progress.name}${progress.version ? `@${progress.version}` : ''}`,
        detail: this.formatDependencyProgressBar(detail, parsed.percent), state: 'doing',
        mergeKey: `platform:${progress.session?.projectSessionId ?? ''}:${progress.name}@${progress.version ?? ''}:${parsed.phase}`,
      });
    };
    return output => {
      if (this.boardDependencyInstallProgress !== progress || !this.isDependencySessionCurrent(progress.session)) return;
      if (output.type === 'stdout' || output.type === 'stderr') {
        const channel = output.type;
        const lines = (pending[channel] + (output.data || '')).split(/\r\n|\r|\n/);
        pending[channel] = lines.pop()!.slice(-8192);
        for (const line of lines) consume(line);
      } else if (output.type === 'close' || output.type === 'error') {
        for (const channel of ['stdout', 'stderr'] as const) {
          consume(pending[channel]);
          pending[channel] = '';
        }
      }
    };
  }

  private handleBoardDependencyProgressLog(log: LogOptions, source?: BoardDependencyInstallProgress) {
    const progress = this.boardDependencyInstallProgress;

    if (!progress || (progress.commandOutput && source !== progress) || !this.isDependencySessionCurrent(progress.session)) {
      return;
    }

    const parsed = this.parseDependencyProgressLog(log);

    if (!parsed) {
      return;
    }

    if (parsed.phase === 'download') {
      progress.downloadProgress = Math.max(progress.downloadProgress, parsed.percent);
    } else {
      // 收到解压进度说明下载必然已完成，避免 downloadProgress=0 导致整体进度偏低
      progress.downloadProgress = 100;
      progress.extractProgress = Math.max(progress.extractProgress, parsed.percent);
    }

    const singleDependencyProgress = progress.downloadProgress * 0.5 + progress.extractProgress * 0.5;
    const overallProgress = ((progress.index + singleDependencyProgress / 100) / progress.total) * 100;

    this.updateBoardDependencyNotice(progress, overallProgress);
  }

  async init() {
    if (this.electronService.isElectron) {
      window['ipcRenderer'].on('window-receive', async (event, message) => {
        // console.log("npm-exec: ", message);
        const action = message.data.action;

        // console.log("action: ", action);
        if (action !== "npm-exec") {
          return;
        }

        const subAction = message.data.detail.action;
        const subData = message.data.detail.data;

        if (subAction === 'install-board-dependencies') {
          const packageJson = JSON.parse(window['fs'].readFileSync(subData));

          await this.installBoardDependencies(packageJson)
        } else if (subAction === 'install-board') {
          const packagePath = await this.installBoard(subData)

          console.log("packagePath: ", packagePath);

          const packageJson = JSON.parse(window['fs'].readFileSync(packagePath));

          await this.installBoardDependencies(packageJson)
        } else if (subAction === 'install-tool') {
          let tool = subData;

          if (typeof (tool) === 'string') {
            tool = JSON.parse(tool);
          }

          await this.installTool(tool);
        } else if (subAction === 'install-sdk') {
          let sdk = subData;

          if (typeof (sdk) === 'string') {
            sdk = JSON.parse(sdk);
          }

          await this.installSDK(sdk);
        } else if (subAction === 'install-compiler') {
          let compiler = subData;

          if (typeof (compiler) === 'string') {
            compiler = JSON.parse(compiler);
          }

          await this.installCompiler(compiler);
        } else if (subAction === 'uninstall-board') {
          let board = subData;

          if (typeof (board) === 'string') {
            board = JSON.parse(board);
          }

          await this.uninstallBoard(board);
        } else if (subAction === 'uninstall-tool') {
          let tool = subData;

          if (typeof (tool) === 'string') {
            tool = JSON.parse(tool);
          }

          await this.uninstallTool(tool);
        } else if (subAction === 'uninstall-sdk') {
          let sdk = subData;

          if (typeof (sdk) === 'string') {
            sdk = JSON.parse(sdk);
          }

          await this.uninstallSDK(sdk);
        } else if (subAction === 'uninstall-compiler') {
          let compiler = subData;

          if (typeof (compiler) === 'string') {
            compiler = JSON.parse(compiler);
          }

          await this.uninstallCompiler(compiler);
        }

        console.log("messageId: ", message.messageId);

        if (message.messageId) {
          console.log("发送消息: ", message.messageId);

          window['ipcRenderer'].send('main-window-response', {
            messageId: message.messageId,
            result: 'success'
          })
        }
      });
    }
  }
  // 安装开发板
  async installBoard(board: any) {
    if (typeof (board) === 'string') {
      board = JSON.parse(board);
    }

    this.isInstalling = true;

    this.application.startInstall();

    // const appDataPath = this.configService.data.appdata_path[this.configService.data.platform].replace('%HOMEPATH%', window['path'].getUserHome());
    const appDataPath = window['path'].getAppDataPath();

    // 独立安装板包时尚无项目清单，按 boards.json.mode 选择 Linux 或默认 Arduino npm 来源。
    const cmd = this.configService.withBoardNpmRegistry(
      `npm install ${board.name}@${board.version}${this.configService?.getCompileBackend?.() === 'cloud' && window['platform']?.type === 'win32' ? ' --global' : ''} --prefix "${appDataPath}"`,
      board,
    );

    // this.uiService.updateFooterState({ state: 'doing', text: this.translate.instant('NPM.INSTALLING', { name: board.name }), timeout: 300000 });
    this.application.updateNotice({ 
      title: this.translate.instant('NPM.INSTALLING_TITLE'), 
      text: this.translate.instant('NPM.INSTALLING', { name: board.name }), 
      state: 'doing',
      showProgress: false,
      setTimeout: 300000
    });

    try {
      await window['npm'].run({ cmd });
    } catch (error) {
      const errorMessage = this.getNpmErrorMessage(error);

      console.error(`安装开发板 ${board.name} 失败:`, error);

      this.application.updateNotice({
        title: this.translate.instant('NPM.INSTALL_FAILED_TITLE'),
        text: this.translate.instant('NPM.INSTALLING', { name: board.name }),
        detail: errorMessage,
        state: 'error'
      });

      this.isInstalling = false;

      this.application.finishInstall(false, errorMessage);

      throw error;
    }

    // this.uiService.updateFooterState({ state: 'done', text: this.translate.instant('NPM.BOARD_INSTALL_COMPLETE') });
    this.application.updateNotice({ 
      title: this.translate.instant('NPM.INSTALL_COMPLETE_TITLE'), 
      text: this.translate.instant('NPM.BOARD_INSTALL_COMPLETE'), 
      state: 'done',
      setTimeout: 3000
    });

    this.isInstalling = false;

    this.application.finishInstall(true);

    // return template/package.json
    return `${appDataPath}/node_modules/${board.name}/template/package.json`;
  }

  /**
   * 若 Coder 工程 node_modules 尚未安装，则按 package.json 声明安装主板包。
   */
  private async ensureAilyCodeBoardPackageInProjectNodeModules(projectPath: string, session?: ProjectDependencySession): Promise<void> {
    this.assertDependencySession(session);
    if (!this.isAilyCodeProjectRoot(projectPath)) {
      return;
    }

    const boardModule = await (session ? this.getDependencyProject(session) : this.prjService).getBoardModule();
    this.assertDependencySession(session);

    if (!boardModule) {
      return;
    }

    const boardPkgJsonPath = window['path'].join(projectPath, 'node_modules', boardModule, 'package.json');

    if (window['path'].isExists(boardPkgJsonPath)) {
      return;
    }

    const packageJsonPath = window['path'].join(projectPath, 'package.json');
    const pkg = JSON.parse(window['fs'].readFileSync(packageJsonPath, 'utf8'));
    let boardRange = String(pkg.dependencies?.[boardModule] ?? pkg.boardDependencies?.[boardModule] ?? '').trim();

    if (!boardRange) {
      boardRange = '*';
      pkg.dependencies = { ...(pkg.dependencies || {}), [boardModule]: boardRange };
      pkg.boardDependencies = { ...(pkg.boardDependencies || {}), [boardModule]: boardRange };

      window['fs'].writeFileSync(packageJsonPath, JSON.stringify(pkg, null, 2));
    }

    // Aily Code 项目补装板包时使用项目 devmode 对应的仓库。
    if (session) this.invalidateCloudDependencyInventory(session);
    await this.cmdService.runAsyncChecked(
      this.configService.withProjectNpmRegistry(`npm install ${boardModule}@${boardRange}`, pkg),
      projectPath, true, false, session,
    );
    this.assertDependencySession(session);
  }

  /**
   * Aily Code 切换开发板后：与打开新 Coder 工程一致，
   * 执行工程目录 npm install，并安装主板 boardDependencies。
   */
  async reinstallDepsForAilyCodeBoardSwitch(projectPath: string): Promise<boolean> {
    if (!this.isAilyCodeProjectRoot(projectPath)) {
      return true;
    }

    if (this.isCloudBuild()) {
      // 云端换板复用普通工程准备，不启动 Coder Runtime；所有命令和迟到通知归属当前会话。
      const session = this.prjService.getProjectDependencySession(projectPath);
      return this.prjService.runProjectDependencyTask(session, async () => {
        const installStateStarted = this.application.startInstall();
        if (installStateStarted) {
          this.boardInstallOwnerSession = session;
          this.isInstalling = true;
        }
        let ready = false;
        try {
          this.application.updateNotice({
            title: this.translate.instant('NPM.INSTALLING_TITLE'),
            text: this.translate.instant('BLOCKLY_EDITOR.INSTALLING_DEPS'),
            state: 'doing', icon: 'fa-light fa-cubes', showProgress: false,
          });
          const projectPackageJson = await this.getDependencyProject(session).getPackageJson() || {};
          this.assertDependencySession(session);
          this.invalidateCloudDependencyInventory(session);
          await this.cmdService.runAsyncChecked(
            this.configService.withProjectNpmRegistry('npm install', projectPackageJson),
            projectPath, true, false, session,
          );
          this.assertDependencySession(session);
          await this.ensureAilyCodeBoardPackageInProjectNodeModules(projectPath, session);
          this.projectNpmFailures?.delete(session);
          ready = await this.ensureProjectAndBoardDeps(projectPath, undefined, session);
          return ready;
        } catch (error) {
          this.assertDependencySession(session);
          this.prjService.setProjectDependencyResult(session, false);
          this.application.updateNotice({
            projectPath,
            title: this.translate.instant('NPM.INSTALL_FAILED_TITLE'),
            text: this.translate.instant('NPM.BOARD_DEPS_INSTALL_FAILED'),
            detail: this.getNpmErrorMessage(error), state: 'error', sendToLog: true,
          });
          return false;
        } finally {
          // 取消也结束自己启动的安装提示，不清除后续工程已经接管的状态。
          if (installStateStarted && this.boardInstallOwnerSession === session) {
            this.finishBoardInstallOwner(session, ready);
            this.isInstalling = false;
          }
        }
      });
    }

    const installStateStarted = this.application.startInstall();

    this.isInstalling = true;

    try {
      setTimeout(() => {
        this.application.updateNotice({
          title: this.translate.instant('NPM.INSTALLING_TITLE'),
          text: this.translate.instant('BLOCKLY_EDITOR.INSTALLING_DEPS'),
          state: 'doing',
          icon: 'fa-light fa-cubes',
          showProgress: false,
        });
      }, 0);

      // this.uiService.updateFooterState({
      //   state: 'doing',
      //   text: this.translate.instant('BLOCKLY_EDITOR.INSTALLING_DEPS'),
      // });

      const projectPackageJson = await this.prjService.getPackageJson() || {};

      // 切板后的整项目依赖恢复继续服从 package.json.devmode。
      await this.cmdService.runAsyncChecked(
        this.configService.withProjectNpmRegistry('npm install', projectPackageJson),
        projectPath,
      );

      await this.ensureAilyCodeBoardPackageInProjectNodeModules(projectPath);

      const installed = await this.installedOk(projectPath);

      if (!installed) {
        const detail = 'npm install 执行完成但工程依赖检查未通过';

        setTimeout(() => {
          this.application.updateNotice({
            title: this.translate.instant('NPM.INSTALL_FAILED_TITLE'),
            text: this.translate.instant('NPM.BOARD_DEPS_INSTALL_FAILED'),
            detail,
            state: 'error',
            sendToLog: false,
          });
        }, 1000);

        if (installStateStarted && this.application.currentProcessState === "INSTALLING") {
          this.application.finishInstall(false, detail);
        }

        return false;
      }

      await this.application.materializeCoderProjectLibraries(projectPath);

      const boardModule = await this.prjService.getBoardModule();

      if (boardModule) {
        const boardPackageJson = (await this.prjService.getBoardPackageJson()) || {};
        const boardDependencies = boardPackageJson.boardDependencies || {};

        if (Object.keys(boardDependencies).length > 0) {
          await this.installBoardDependencies(boardPackageJson, false, true);
        }
      }

      if (installStateStarted && this.application.currentProcessState === "INSTALLING") {
        this.application.finishInstall(true);
      }

      setTimeout(() => {
        this.application.updateNotice({
          title: this.translate.instant('NPM.INSTALL_COMPLETE_TITLE'),
          text: this.translate.instant('NPM.DEPS_INSTALL_COMPLETE'),
          state: 'done',
          showProgress: false,
          setTimeout: 3000,
        });
      }, 100);

      return true;
    } catch (error) {
      const errorMessage = this.getNpmErrorMessage(error);

      if (installStateStarted && this.application.currentProcessState === "INSTALLING") {
        this.application.finishInstall(false, errorMessage);
      }

      setTimeout(() => {
        this.application.updateNotice({
          title: this.translate.instant('NPM.INSTALL_FAILED_TITLE'),
          text: this.translate.instant('NPM.BOARD_DEPS_INSTALL_FAILED'),
          detail: errorMessage,
          state: 'error',
          sendToLog: false,
        });
      }, 1000);

      console.error('[reinstallDepsForAilyCodeBoardSwitch]', error);

      return false;
    } finally {
      this.isInstalling = false;
      this.boardDependencyInstallProgress = undefined;
    }
  }

  private getDependencyProject(session: ProjectDependencySession): ProjectService {
    return this.configService.isCoderProduct() && this.prjService.isAilyCodeProject(session.projectPath)
      ? this.prjService.getCoderProjectContext(session.projectPath)
      : this.prjService;
  }

  private isCloudBuild(projectPath?: string): boolean {
    return this.configService?.getCompileBackend?.() === 'cloud' && this.prjService.isCloudBuild(projectPath);
  }

  hasPendingCoderDependencyPreparation(projectPath: string): boolean {
    if (!this.projectDepsInstallPromises) return false;
    for (const session of this.projectDepsInstallPromises.keys()) {
      if (session.projectPath === projectPath && this.isDependencySessionCurrent(session)) return true;
    }
    return false;
  }

  /** Join the editor's preparation or start it for the current Coder build session. */
  async prepareCoderBuildDependencies(projectPath: string, session: ProjectDependencySession, signal: AbortSignal): Promise<void> {
    const assertBuildCurrent = () => {
      if (signal.aborted) {
        const reason = signal.reason;
        if (typeof reason?.code === 'string') throw reason;
        throw Object.assign(new Error('Build cancelled while preparing dependencies.'), { code: 'CANCELLED' });
      }
      this.assertDependencySession(session);
    };
    assertBuildCurrent();
    const status = this.prjService.getProjectDependencyStatus(projectPath);
    const pending = this.projectDepsInstallPromises?.get(session);
    if (!pending && status !== 'idle') return;

    let onAbort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        try { assertBuildCurrent(); } catch (error) { reject(error); }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      session.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const preparation = pending ?? this.ensureProjectAndBoardDeps(projectPath, {
        onBoardDepsSettled: async () => { await this.getDependencyProject(session).syncCurrentBoardConfig(session); },
      }, session);
      await Promise.race([preparation, cancelled]);
      // A false result leaves the session error and retry/unsupported-target action with its owner.
      assertBuildCurrent();
    } finally {
      signal.removeEventListener('abort', onAbort);
      session.signal.removeEventListener('abort', onAbort);
    }
  }

  /** 编译入口刷新支持状态；运行中由云切到本地时补齐正常本地依赖链。 */
  async prepareCompileBackend(projectPath: string, isCancelled: () => boolean = () => false,
    recheckFailedCoderPreflight = false): Promise<void> {
    if (this.configService.getCompileBackend() !== 'cloud') return;
    const session = this.prjService.getProjectDependencySession(projectPath);
    const project = this.getDependencyProject(session);
    const guard = () => {
      this.assertDependencySession(session);
      if (isCancelled()) throw Object.assign(new Error('Build cancelled during board support lookup.'), { code: 'CANCELLED' });
    };
    guard();
    const boardModule = await project.getBoardModule();
    guard();
    if (!boardModule) return;
    const wasCloud = project.isCloudBuild();
    const recheck = recheckFailedCoderPreflight && this.prjService.hasCoderCloudPreflightFailure(projectPath);
    let backend: 'cloud' | 'local';
    try {
      backend = await project.resolveCompileBackend(session, true);
      guard();
      // The project-open failure grants a fresh lookup, not a fallback for an old target.
      if (recheck && backend === 'cloud') await project.getCloudBoardProfile({ refresh: true }, session);
    } catch (error) {
      // A late unsupported reply must not replace the user's cancellation.
      guard();
      if (recheck && this.prjService.hasCoderCloudPreflightFailure(projectPath)) {
        throw confirmCoderCloudPreflightFailure(error);
      }
      throw error;
    }
    guard();
    if (recheck && backend === 'cloud') {
      // Lookup recovery only reopens the admission gate after normal dependencies are ready.
      const ready = await this.ensureProjectAndBoardDeps(projectPath, undefined, session);
      guard();
      if (!ready) throw this.coderDependencyRetryError(projectPath);
    }
    if (wasCloud && backend === 'local') {
      await this.installBoardDeps(session);
      if (!await this.ensureCoderDependencyLibrarySources(projectPath, undefined, session)) {
        throw new Error(this.translate.instant('NPM.DEPS_RETRY_REQUIRED'));
      }
      await project.syncCurrentBoardConfig(session);
      this.assertDependencySession(session);
    }
  }

  /** 云任务已撤销后，在原任务内补齐本地编译依赖，保留取消和项目身份检查。 */
  async prepareLocalCompileBackend(projectPath: string, isCancelled: () => boolean, stop: () => void,
    { preserveCloudArtifact = false } = {}): Promise<void> {
    const session = this.prjService.getProjectDependencySession(projectPath);
    const project = this.getDependencyProject(session);
    const guard = () => {
      this.assertDependencySession(session);
      if (isCancelled()) throw Object.assign(new Error('Build cancelled during local preparation.'), { code: 'CANCELLED' });
      if (project.isCloudBuild()) throw new Error('Local build operation is no longer active.');
    };
    const preparation = { session, isCancelled, stop };
    this.localCompilePreparation = preparation;
    try {
      guard();
      if (!preserveCloudArtifact) await window['cloudBuild']?.invalidate?.({ projectPath });
      guard();
      if (this.configService.isCoderProduct() && this.prjService.isAilyCodeProject(projectPath)) {
        // A failed cloud preflight can leave a new/error dependency session.
        // Coder needs the complete local chain to attest readiness before the
        // compiler's disk check; installing SDKs alone does not mark it ready.
        if (!await this.ensureProjectAndBoardDeps(projectPath, undefined, session)) {
          throw this.coderDependencyRetryError(projectPath);
        }
      } else {
        await this.installBoardDeps(session, { showSuccessNotice: false });
        guard();
        if (!await this.ensureCoderDependencyLibrarySources(projectPath, undefined, session)) {
          throw new Error(this.translate.instant('NPM.DEPS_RETRY_REQUIRED'));
        }
      }
      guard();
      // 只补齐执行依赖；重发板配置会重建 Blockly 运行时，使原任务的源码快照失效。
      // 板包、用户配置没有变化，本地编译器与上传器会按本次后端重新读取 SDK。
    } finally {
      if (this.localCompilePreparation === preparation) this.localCompilePreparation = undefined;
    }
  }

  /** 本地进程已停止后刷新主板支持状态，不改变用户偏好或编辑器运行时。 */
  async prepareCloudCompileBackend(projectPath: string, isCancelled: () => boolean): Promise<boolean> {
    const session = this.prjService.getProjectDependencySession(projectPath);
    const project = this.getDependencyProject(session);
    const guard = () => {
      this.assertDependencySession(session);
      if (isCancelled()) throw Object.assign(new Error('Build cancelled during cloud preparation.'), { code: 'CANCELLED' });
    };
    guard();
    let backend: 'cloud' | 'local';
    try {
      backend = await project.resolveCompileBackend(session, true);
    } catch (error) {
      guard();
      // A failed cloud selection must not silently restart the local compiler.
      throw error;
    }
    guard();
    if (backend !== 'cloud') return false;
    await this.ensureCloudLibrarySources(projectPath, session);
    guard();
    return true;
  }

  /** Coder execution preflight: completed preparation plus the current files on disk. */
  async assertCoderDependenciesReady(projectPath: string, purpose: 'build' | 'cloud-build' | 'firmware-upload' = 'build'): Promise<void> {
    if (!this.configService.isCoderProduct() || !this.prjService.isAilyCodeProject(projectPath)) return;
    const session = this.prjService.getProjectDependencySession(projectPath);
    const blocked = () => this.prjService.getProjectDependencyBlockMessage(projectPath);
    const reject = (message: string) => Object.assign(new Error(message), { state: 'warn' });
    const initialBlock = blocked();
    if (initialBlock) throw reject(initialBlock);
    // A newly selected backend starts idle. A readiness probe must not mark it failed.
    const status = this.prjService.getProjectDependencyStatus(projectPath);
    if (purpose !== 'firmware-upload' && status !== 'ready') {
      throw Object.assign(reject(this.translate.instant('BLOCKLY_EDITOR.INSTALLING_DEPS')), {
        code: 'CODER_DEPENDENCY_NOT_READY', fullStdErr: `Coder dependency preparation status: ${status}.`,
      });
    }

    try {
      const inventory: { value?: CloudDependencyInventory; error?: unknown } = {};
      if (!await this.installedOk(projectPath, session, inventory)) {
        throw inventory.error ?? Object.assign(new Error('Installed project dependencies failed validation.'), {
          code: 'CODER_DEPENDENCY_INVENTORY_INVALID',
        });
      }
      this.assertDependencySession(session);
      const project = this.getDependencyProject(session);
      const boardModule = await project.getBoardModule();
      this.assertDependencySession(session);
      if (boardModule) {
        const boardPackage = await project.getBoardPackageJson();
        this.assertDependencySession(session);
        const cloud = this.isCloudBuild(projectPath);
        if (cloud && purpose !== 'firmware-upload') {
          await project.getCloudBoardProfile({}, session);
          this.assertDependencySession(session);
        }
        // Cached cloud firmware carries its own signed uploader inventory and needs no local compiler.
        const cloudPackages = cloud || (purpose === 'firmware-upload'
          && await window['cloudBuild']?.hasArtifact?.({ projectPath }) === true);
        this.assertDependencySession(session);
        const missing = await this.getMissingBoardDependencies(boardPackage, projectPath, cloudPackages);
        if (missing.length) {
          throw new Error(this.translate.instant('NPM.DEPENDENCY_INCOMPLETE', {
            name: missing.join(', '),
          }));
        }
      }
      this.assertDependencySession(session);
      const latestBlock = blocked();
      if (latestBlock) throw reject(latestBlock);
    } catch (error) {
      this.assertDependencySession(session);
      // A new install may have started during the async reads. Preserve its state and notice.
      const latestBlock = blocked();
      if (latestBlock) throw reject(latestBlock);
      // The active compile owns the cloud failure and its local retry action.
      if (purpose === 'cloud-build' && this.isCloudBuild(projectPath) && canRetryCloudBuildLocally(error)) throw error;
      this.prjService.setProjectDependencyResult(session, false);
      const message = this.translate.instant('NPM.DEPS_RETRY_REQUIRED');
      const detail = this.getNpmErrorMessage(error);
      this.application.updateNotice({
        projectPath,
        title: this.translate.instant('NPM.DEPENDENCY_INSTALL_FAILED_TITLE'),
        text: message,
        detail,
        state: 'error',
        onRetry: () => {
          if (!this.isDependencySessionCurrent(session)
            || this.prjService.isProjectDependencyPreparationInProgress(projectPath)) return;
          void this.ensureProjectAndBoardDeps(projectPath, {
            onBoardDepsSettled: async () => { await this.getDependencyProject(session).syncCurrentBoardConfig(session); },
          }, session).catch(() => {});
        },
      });
      const code = (error as { code?: unknown } | undefined)?.code;
      throw Object.assign(reject(message), { fullStdErr: detail, ...(typeof code === 'string' ? { code } : {}) });
    }
  }

  /** Blockly / Aily Code 共用：等待工程 npm 和主板平台依赖全部完成。 */
  async ensureProjectAndBoardDeps(
    projectPath: string,
    options?: { onRetryInstall?: () => void; onBoardDepsSettled?: () => void | Promise<void>;
      onRetryLocally?: () => void | Promise<unknown>; verifyInstalledProject?: boolean },
    session = this.prjService.getProjectDependencySession(projectPath),
  ): Promise<boolean> {
    const cloudInventory: { value?: CloudDependencyInventory } = {};
    // Software identity is intentional: Blockly can also open Coder projects.
    if (!this.configService.isCoderProduct()) {
      return this.prjService.runProjectDependencyTask(session, async () => {
        if (!(await this.ensureProjectDependenciesInstalled(projectPath, { ...options, deferSuccessNotice: true }, session))) return false;
        this.assertDependencySession(session);
        const hasBoard = !this.prjService.isAilyCodeProject(projectPath) || await this.prjService.getBoardModule();
        this.assertDependencySession(session);
        // 上一步已经展开库源码；统一链不再重复扫描。单独调用 installBoardDeps 仍完整准备。
        if (hasBoard) {
          if (this.isCloudBuild(projectPath)) await this.installBoardDeps(session, { showSuccessNotice: false, prepareCloudSources: false });
          else await this.installBoardDeps(session, { showSuccessNotice: false });
        }
        this.assertDependencySession(session);
        await options?.onBoardDepsSettled?.();
        this.assertDependencySession(session);
        this.application.updateNotice({
          title: this.translate.instant('NPM.INSTALL_COMPLETE_TITLE'),
          text: this.translate.instant('NPM.DEPS_INSTALL_COMPLETE'),
          state: 'done', progress: 100, setTimeout: 3000,
        });
        return true;
      });
    }

    const pending = this.projectDepsInstallPromises ??= new Map();
    const existing = pending.get(session);
    if (existing) return existing;
    const onRetryInstall = () => {
      if (this.isDependencySessionCurrent(session) && !pending.has(session)) {
        if (options?.onRetryInstall) options.onRetryInstall();
        else void this.ensureProjectAndBoardDeps(projectPath, { ...options, verifyInstalledProject: false }, session).catch(() => {});
      }
    };
    const promise = this.prjService.runProjectDependencyTask(session, async () => {
      let ready = false;
      let cloudPreflightFailed = false;
      let platformFailure: PlatformDependencyFailure | undefined;
      try {
        // One owner reports completion; npm success alone does not unlock builds.
        if (options?.verifyInstalledProject) {
          // A completed Coder library transaction owns the manifest and lockfile.
          // Verify them in place so a second npm install cannot invalidate its history receipt.
          this.invalidateCloudDependencyInventory(session);
          const installed = await this.installedOk(projectPath, session, cloudInventory, true);
          this.assertDependencySession(session);
          if (!installed) throw new Error(this.translate.instant('NPM.DEPS_RETRY_REQUIRED'));
          this.projectNpmFailures?.delete(session);
        } else if (!await this.ensureProjectDependenciesInstalled(projectPath, {
          onRetryInstall, deferCoderSources: true, deferSuccessNotice: true, cloudInventory,
        }, session)) return false;
        this.assertDependencySession(session);
        const project = this.getDependencyProject(session);
        if (this.configService.getCompileBackend() === 'cloud' && await project.getBoardModule()) {
          await project.resolveCompileBackend(session);
          this.assertDependencySession(session);
        }
        const cloudSources = this.isCloudBuild(projectPath);
        // 云端源码在扫描之后立即准备，不跨越后续 editor 资源安装复用旧目录清单。
        if (cloudSources && !await this.ensureCoderDependencyLibrarySources(
          projectPath, { onRetryInstall }, session, cloudInventory.value,
        )) return false;
        this.assertDependencySession(session);
        const hasBoard = !this.prjService.isAilyCodeProject(projectPath) || await this.getDependencyProject(session).getBoardModule();
        this.assertDependencySession(session);
        if (hasBoard) {
          if (cloudSources) await this.installBoardDeps(session, { showSuccessNotice: false, prepareCloudSources: false });
          else await this.installBoardDeps(session, { showSuccessNotice: false });
        }
        this.assertDependencySession(session);
        if (!cloudSources && !await this.ensureCoderDependencyLibrarySources(projectPath, { onRetryInstall }, session)) return false;
        await options?.onBoardDepsSettled?.();
        this.assertDependencySession(session);
        ready = true;
        this.application.updateNotice({
          title: this.translate.instant('NPM.INSTALL_COMPLETE_TITLE'),
          text: this.translate.instant('NPM.DEPS_INSTALL_COMPLETE'),
          state: 'done', progress: 100, setTimeout: 3000,
        });
        return true;
      } catch (error) {
        this.assertDependencySession(session);
        platformFailure = (error as { details?: { dependencyFailure?: PlatformDependencyFailure } } | null)
          ?.details?.dependencyFailure;
        const retryLocally = options?.onRetryLocally;
        const cloud = this.isCloudBuild(projectPath);
        const unsupported = cloud && isUnsupportedCloudBuild(error);
        const offerLocal = retryLocally && cloud && canRetryCloudBuildLocally(error);
        cloudPreflightFailed = cloud && this.configService.isCoderProduct()
          && this.isAilyCodeProjectRoot(projectPath) && isCoderCloudPreflightFailure(error);
        const detail = (platformFailure ? `${platformFailure.packageName}@${platformFailure.version}\n` : '')
          + this.getNpmErrorMessage(error);
        this.application.updateNotice({
          projectPath,
          title: this.translate.instant(offerLocal || unsupported ? 'BLOCKLY_EDITOR.BUILD.FAILED_TITLE' : 'NPM.DEPENDENCY_INSTALL_FAILED_TITLE'),
          text: unsupported ? this.translate.instant('PROJECT.CLOUD_TARGET_UNAVAILABLE')
            : offerLocal ? detail : this.translate.instant('NPM.BOARD_DEPS_INSTALL_FAILED'),
          detail,
          state: 'error', onRetry: onRetryInstall,
          ...(offerLocal ? {
            onRetryLocally: () => {
              if (!pending.has(session) && this.isDependencySessionCurrent(session)
                && this.prjService.getProjectDependencyStatus(projectPath) === 'error') return retryLocally?.();
            },
          } : {}),
        });
        return false;
      } finally {
        if (this.isDependencySessionCurrent(session)) {
          this.prjService.setProjectDependencyResult(session, ready, cloudPreflightFailed, platformFailure);
        }
      }
    });
    pending.set(session, promise);
    try {
      return await promise;
    } finally {
      if (pending.get(session) === promise) pending.delete(session);
    }
  }

  async installBoardDeps(
    session = this.prjService.getProjectDependencySession(),
    options: { showSuccessNotice?: boolean; prepareCloudSources?: boolean; openedCloudProfile?: CloudBoardProfile } = {},
  ) {
    this.assertDependencySession(session);
    if (this.boardDepsInstallPromise?.session === session) {
      return this.boardDepsInstallPromise.promise;
    }

    const promise: Promise<void> = this.prjService.runProjectDependencyTask(session, async () => {
      let installStateStarted = false;

      try {
        const project = this.getDependencyProject(session);
        const boardPackageJson = await project.getBoardPackageJson() || {};
        this.assertDependencySession(session);
        if (!options.openedCloudProfile && this.configService.getCompileBackend() === 'cloud') {
          await project.resolveCompileBackend(session);
          this.assertDependencySession(session);
        }
        if (this.isCloudBuild(session.projectPath)) {
          if (!options.openedCloudProfile) {
            await project.getCloudBoardProfile({}, session);
            this.assertDependencySession(session);
          }
          // 云编译仅保留编辑器资源和库源码，SDK/编译器由云端提供；烧录工具仍按需在本地准备。
          await this.installBoardDependencies(boardPackageJson, false, false, session, false);
          this.assertDependencySession(session);
          if (options.prepareCloudSources !== false) {
            await this.ensureCloudLibrarySources(session.projectPath, session);
          }
          this.assertDependencySession(session);
          return;
        }
        const projectPackageJson = await project.getPackageJson() || {};
        this.assertDependencySession(session);
        const boardDependencies: Record<string, string> = boardPackageJson.boardDependencies || {};
        const boardPlatformDepsReady = await this.areBoardPlatformDepsReady(boardDependencies);
        this.assertDependencySession(session);

        if (!boardPlatformDepsReady) {
          this.isInstalling = true;
          installStateStarted = this.application.startInstall();
          if (installStateStarted) this.boardInstallOwnerSession = session;
        }

        try {
          await this.recordGlobalDependencyUsage(projectPackageJson, boardPackageJson, session);
        } catch (error) {
          this.assertDependencySession(session);
          console.warn('Failed to record global dependency usage:', error);
        }
        this.assertDependencySession(session);

        // console.log("boardPackageJson: ", boardPackageJson);
        if (!boardPlatformDepsReady) {
          await this.installBoardDependencies(boardPackageJson, false, true, session, options.showSuccessNotice !== false);
        } else {
          console.log('[installBoardDeps] 平台依赖已就绪，跳过安装状态');
        }
        this.assertDependencySession(session);

        try {
          // A missing resource may have been installed above. Record again so
          // that concrete on-disk version starts with a fresh timestamp.
          await this.recordGlobalDependencyUsage(projectPackageJson, boardPackageJson, session);
        } catch (error) {
          this.assertDependencySession(session);
          console.warn('Failed to record installed global dependency resources:', error);
        }
        this.assertDependencySession(session);

        if (installStateStarted) this.finishBoardInstallOwner(session, true);
      } catch (error) {
        this.assertDependencySession(session);
        const errorMessage = this.getNpmErrorMessage(error);

        if (installStateStarted) this.finishBoardInstallOwner(session, false, errorMessage);

        throw error;
      } finally {
        // 后端切换会使会话断言失败，但信号不一定已 abort；结束自己拥有的安装状态，避免界面一直忙碌。
        if (installStateStarted) this.finishBoardInstallOwner(session, false);
        if (this.boardDepsInstallPromise?.promise === promise) {
          this.isInstalling = false;
          this.boardDependencyInstallProgress = undefined;
          this.boardDepsInstallPromise = undefined;
        }
      }
    });
    this.boardDepsInstallPromise = { session, promise };

    return promise;
  }

  private finishBoardInstallOwner(session: ProjectDependencySession, success: boolean, message?: string): void {
    if (this.boardInstallOwnerSession !== session) return;
    this.boardInstallOwnerSession = undefined;
    if (this.application.currentProcessState === 'INSTALLING') {
      this.application.finishInstall(success, message);
    }
  }

  private isAilyCodeProjectRoot(projectPath: string): boolean {
    return this.prjService.isAilyCodeProject(projectPath);
  }

  async removeGlobalDependencies(
    unusedDays: 30 | 90 | null,
    onProgress?: (percent: number) => void,
  ): Promise<GlobalDependencyRemovalResult> {
    onProgress?.(0);
    const appDataPath = window['path'].getAppDataPath();
    const bases = await this.getPlatformPathBases();
    const resourceBasePaths = [bases.sdkBase, bases.compilersBase, bases.toolsBase];

    const now = Date.now();
    const dependencyNames = this.getDeclaredGlobalDependencyNames(appDataPath);

    const resources = await listGlobalDependencyResources({
      appDataPath,
      resourceBasePaths,
      pathApi: window['path'],
      fsApi: window['fsp'],
    });

    const usage = this.syncGlobalDependencyUsage(
      appDataPath,
      dependencyNames,
      resources.map((resource) => resource.key),
      now,
    );

    this.writeGlobalDependencyUsage(appDataPath, usage);

    const cutoff = unusedDays === null ? Number.POSITIVE_INFINITY : now - unusedDays * 24 * 60 * 60 * 1000;
    const packagesToRemove = dependencyNames.filter((name) => usage.dependencies[name] <= cutoff);

    const resourceKeysToRemove = Object.keys(usage.resources)
      .filter((key) => usage.resources[key] <= cutoff);

    let resourcePaths: string[] = [];
    onProgress?.(10);
    let completedScripts = 0;
    let completedResources = 0;
    const onResourceRemoved = () => {
      completedResources++;
      onProgress?.(40 + 40 * Math.min(1, completedResources / Math.max(1, resourceKeysToRemove.length)));
    };

    if (packagesToRemove.length > 0) {
      const invalidPackageName = packagesToRemove.find((name) => !this.isValidNpmPackageName(name));

      if (invalidPackageName) {
        throw new Error(`Invalid npm package name: ${invalidPackageName}`);
      }

      // Resource packages (SDKs, compilers and tools) extract files outside
      // node_modules during installation. Run their declared cleanup scripts
      // before npm removes the package directory that contains those scripts.
      for (const packageName of packagesToRemove) {
        await this.runDeclaredUninstallScript(appDataPath, packageName);
        onProgress?.(10 + 30 * ++completedScripts / packagesToRemove.length);
      }
    }
    onProgress?.(40);

    // Main validates the target and owns the asynchronous filesystem removal.
    const cleanupFs = {
      readdir: (path: string) => window['fsp'].readdir(path),
      rm: async (target: string) => {
        const result = await window['ipcRenderer'].invoke('appdata-resource-remove', { target });
        if (result?.ok !== true) throw new Error('APPDATA_RESOURCE_REMOVE_FAILED');
      },
    };
    if (unusedDays === null) {
      resourcePaths = await clearGlobalDependencyResourceDirectories({
        appDataPath,
        resourceBasePaths,
        pathApi: window['path'],
        fsApi: cleanupFs,
        onResourceRemoved,
      });
    } else if (resourceKeysToRemove.length > 0) {
      resourcePaths = await clearGlobalDependencyResources({
        appDataPath,
        resourceBasePaths,
        resourceKeys: resourceKeysToRemove,
        pathApi: window['path'],
        fsApi: cleanupFs,
        onResourceRemoved,
      });
    }
    onProgress?.(80);

    if (packagesToRemove.length > 0) {
      const cmd = `npm uninstall ${packagesToRemove.join(' ')} --prefix "${appDataPath}"`;
      await window['npm'].run({ cmd });
    }
    onProgress?.(90);

    const remainingNames = new Set(this.getDeclaredGlobalDependencyNames(appDataPath));

    for (const name of Object.keys(usage.dependencies)) {
      if (!remainingNames.has(name)) {
        delete usage.dependencies[name];
      }
    }

    const remainingResources = await listGlobalDependencyResources({
      appDataPath,
      resourceBasePaths,
      pathApi: window['path'],
      fsApi: window['fsp'],
    });

    const remainingResourceKeys = new Set(remainingResources.map((resource) => resource.key));

    for (const key of Object.keys(usage.resources)) {
      if (!remainingResourceKeys.has(key)) {
        delete usage.resources[key];
      }
    }

    this.writeGlobalDependencyUsage(appDataPath, usage);

    onProgress?.(100);
    return { packageNames: packagesToRemove, resourcePaths };
  }

  private getResourceKeysForBoardDependencies(
    boardDependencies: Record<string, string>,
    bases: { sdkBase: string; compilersBase: string; toolsBase: string },
  ): Set<string> {
    const keys = new Set<string>();

    for (const entry of resolvePlatformPackageEntries(boardDependencies, bases)) {
      if (!window['path'].isExists(entry.absolutePath)) {
        continue;
      }

      const baseName = entry.kind === 'sdk' ? 'sdk' : 'tools';

      keys.add(`${baseName}/${window['path'].basename(entry.absolutePath)}`);
    }

    return keys;
  }

  private async recordGlobalDependencyUsage(projectPackageJson: any, boardPackageJson: any, session?: ProjectDependencySession): Promise<void> {
    const appDataPath = window['path'].getAppDataPath();
    const bases = await this.getPlatformPathBases();
    this.assertDependencySession(session);
    const resourceBasePaths = [bases.sdkBase, bases.compilersBase, bases.toolsBase];
    const boardDependencies = await this.prjService.getBoardDependencies();
    this.assertDependencySession(session);

    const usedNames = new Set<string>([
      ...this.getDependencyNames(projectPackageJson),
      ...Object.keys(boardDependencies || {})
    ]);

    if (typeof boardPackageJson?.name === 'string' && boardPackageJson.name) {
      usedNames.add(boardPackageJson.name);
    }

    const usedResourceKeys = this.getResourceKeysForBoardDependencies(
      boardDependencies || {},
      bases,
    );

    const now = Date.now();
    const dependencyNames = this.getDeclaredGlobalDependencyNames(appDataPath);
    const declaredNames = new Set(dependencyNames);

    const resources = await listGlobalDependencyResources({
      appDataPath,
      resourceBasePaths,
      pathApi: window['path'],
      fsApi: window['fsp'],
    });
    this.assertDependencySession(session);

    const usage = this.syncGlobalDependencyUsage(
      appDataPath,
      dependencyNames,
      resources.map((resource) => resource.key),
      now,
    );

    for (const name of usedNames) {
      if (declaredNames.has(name)) {
        usage.dependencies[name] = now;
      }
    }

    for (const key of usedResourceKeys) {
      if (Object.prototype.hasOwnProperty.call(usage.resources, key)) {
        usage.resources[key] = now;
      }
    }

    this.writeGlobalDependencyUsage(appDataPath, usage);
  }

  private getDeclaredGlobalDependencyNames(appDataPath: string): string[] {
    const packageJsonPath = window['path'].join(appDataPath, 'package.json');

    if (!window['fs'].existsSync(packageJsonPath)) {
      return [];
    }

    const packageJson = JSON.parse(window['fs'].readFileSync(packageJsonPath, 'utf8'));

    return this.getDependencyNames(packageJson).sort((a, b) => a.localeCompare(b));
  }

  private getDependencyNames(packageJson: any): string[] {
    const names = new Set<string>();

    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const dependencies = packageJson?.[field];

      if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
        continue;
      }

      Object.keys(dependencies).forEach((name) => names.add(name));
    }

    return Array.from(names);
  }

  private syncGlobalDependencyUsage(
    appDataPath: string,
    dependencyNames: string[],
    resourceKeys: string[],
    now: number
  ): GlobalDependencyUsageFile {
    const current = this.readGlobalDependencyUsage(appDataPath);

    return reconcileGlobalDependencyUsage(current, dependencyNames, resourceKeys, now);
  }

  private readGlobalDependencyUsage(appDataPath: string): GlobalDependencyUsageFile {
    const usagePath = window['path'].join(appDataPath, GLOBAL_DEPENDENCY_USAGE_FILE);

    try {
      if (!window['fs'].existsSync(usagePath)) {
        return { version: 2, dependencies: {}, resources: {} };
      }

      const parsed = JSON.parse(window['fs'].readFileSync(usagePath, 'utf8'));
      const dependencies: Record<string, number> = {};
      const resources: Record<string, number> = {};

      for (const [name, timestamp] of Object.entries(parsed?.dependencies || {})) {
        const value = Number(timestamp);

        if (Number.isFinite(value) && value > 0) {
          dependencies[name] = value;
        }
      }

      for (const [key, timestamp] of Object.entries(parsed?.resources || {})) {
        const value = Number(timestamp);

        if (Number.isFinite(value) && value > 0) {
          resources[key] = value;
        }
      }

      return { version: 2, dependencies, resources };
    } catch (error) {
      console.warn('Failed to read global dependency usage, resetting it:', error);

      return { version: 2, dependencies: {}, resources: {} };
    }
  }

  private writeGlobalDependencyUsage(appDataPath: string, usage: GlobalDependencyUsageFile): void {
    const usagePath = window['path'].join(appDataPath, GLOBAL_DEPENDENCY_USAGE_FILE);

    window['fs'].writeFileSync(usagePath, JSON.stringify(usage, null, 2), 'utf8');
  }

  private isValidNpmPackageName(name: string): boolean {
    return /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i.test(name);
  }

  private async runDeclaredUninstallScript(appDataPath: string, packageName: string): Promise<void> {
    const packagePath = window['path'].join(appDataPath, 'node_modules', packageName);
    const packageJsonPath = window['path'].join(packagePath, 'package.json');

    if (!window['fs'].existsSync(packageJsonPath)) {
      return;
    }

    const packageJson = JSON.parse(window['fs'].readFileSync(packageJsonPath, 'utf8'));

    if (typeof packageJson?.scripts?.uninstall !== 'string' || !packageJson.scripts.uninstall.trim()) {
      return;
    }

    await this.cmdService.runAsyncChecked('npm run uninstall', packagePath, true, false);
  }


  /** 已安装版本是否满足 boardDependencies 中的声明（支持 ^ / ~ 等，与 npm 行为一致） */
  private depVersionSatisfiesDecl(installedVersion: string, declared: string): boolean {
    const ins = String(installedVersion ?? '').trim();
    const dec = String(declared ?? '').trim();

    if (!ins || !dec) {
      return false;
    }

    if (ins === dec) {
      return true;
    }

    if (!valid(ins)) {
      return false;
    }

    try {
      return satisfies(ins, dec, { includePrerelease: true });
    } catch {
      return false;
    }
  }

  /**
   * 已安装版本是否高于声明所允许的最低基线（用于判断是否需先卸载再降级；升级场景不卸载）
   */
  private installedIsNewerThanDeclared(installedVersion: string, declared: string): boolean {
    const ins = String(installedVersion ?? '').trim();
    const dec = String(declared ?? '').trim();

    if (!ins || !dec || !valid(ins)) {
      return false;
    }

    let baseline: string | null = null;

    try {
      const m = minVersion(dec);

      baseline = m ? m.version : null;
    } catch {
      baseline = null;
    }

    if (!baseline || !valid(baseline)) {
      const c = coerce(dec);

      baseline = c ? c.version : null;
    }

    if (!baseline || !valid(baseline)) {
      return false;
    }

    try {
      return gt(ins, baseline);
    } catch {
      return false;
    }
  }

  /** 与 preprocess / Platform Packages 树一致：sdk、tools 下的解压目录 */
  private async getPlatformPathBases(): Promise<{
    sdkBase: string;
    compilersBase: string;
    toolsBase: string;
  }> {
    const [sdkBase, compilersBase, toolsBase] = await Promise.all([
      window['env'].get('AILY_SDK_PATH') as Promise<string>,
      window['env'].get('AILY_COMPILERS_PATH') as Promise<string>,
      window['env'].get('AILY_TOOLS_PATH') as Promise<string>,
    ]);

    return { sdkBase, compilersBase, toolsBase };
  }

  private isPlatformPackageOnDisk(
    packageName: string,
    version: string,
    bases: { sdkBase: string; compilersBase: string; toolsBase: string },
  ): boolean {
    const directory = resolvePlatformPackageDirOnDisk(packageName, version, bases);
    if (!directory) return false;
    if (packageName.startsWith('@aily-project/compiler-')) {
      return !this.compilerIntegrityProblem(packageName, directory);
    }
    // Arduino SDK extraction can leave a directory behind after a failed install.
    if (this.configService.isCoderProduct() && packageName.startsWith('@aily-project/sdk-')) {
      return ['boards.txt', 'platform.txt'].every(name => window['path'].isExists(window['path'].join(directory, name)));
    }
    return true;
  }

  private compilerIntegrityProblem(packageName: string, directory: string): string | undefined {
    return findCompilerIntegrityProblem(packageName, directory, window['fs'],
      (...parts) => window['path'].join(...parts), window['platform']?.isWindows === true);
  }

  /** Also recheck after project opening: files may have been removed while the app was running. */
  async ensureLocalCompilerDependencies(projectPath: string): Promise<void> {
    if (this.isCloudBuild(projectPath)) return;
    const session = this.prjService.getProjectDependencySession(projectPath);
    this.assertDependencySession(session);
    const board = await this.getDependencyProject(session).getBoardPackageJson();
    this.assertDependencySession(session);
    const compilers = Object.fromEntries(Object.entries(board?.boardDependencies || {})
      .filter(([name]) => name.startsWith('@aily-project/compiler-'))) as Record<string, string>;
    if (!Object.keys(compilers).length) return;
    const ready = await this.areBoardPlatformDepsReady(compilers);
    this.assertDependencySession(session);
    if (ready) return;
    await this.installBoardDeps(session, { showSuccessNotice: false });
    this.assertDependencySession(session);
    if (!await this.areBoardPlatformDepsReady(compilers)) {
      throw new Error(this.translate.instant('NPM.DEPENDENCY_INCOMPLETE', { name: Object.keys(compilers).join(', ') }));
    }
    this.assertDependencySession(session);
  }

  private async removeIncompleteCompilerDirectory(
    packageName: string, version: string,
    bases: { sdkBase: string; compilersBase: string; toolsBase: string },
    session?: ProjectDependencySession,
  ): Promise<void> {
    if (!packageName.startsWith('@aily-project/compiler-')) return;
    const directory = resolvePlatformPackageDirOnDisk(packageName, version, bases);
    if (!directory) return;
    const problem = this.compilerIntegrityProblem(packageName, directory);
    if (!problem) return;
    this.assertDependencySession(session);
    this.traceToAppLog('COMPILER_REPAIR', { name: packageName, version, directory, problem });
    // The existing main-process allowlist rejects roots, escapes and symlink/junction resources.
    const result = await window['ipcRenderer'].invoke('appdata-resource-remove', { target: directory });
    this.assertDependencySession(session);
    if (result?.ok !== true) throw new Error(result?.error || `Compiler repair failed: ${problem}`);
  }

  private async removeIncompleteSdkDirectory(
    packageName: string,
    version: string,
    bases: { sdkBase: string; compilersBase: string; toolsBase: string },
    session?: ProjectDependencySession,
  ): Promise<void> {
    if (!this.configService.isCoderProduct() || !packageName.startsWith('@aily-project/sdk-')) return;
    const directory = resolvePlatformPackageDirOnDisk(packageName, version, bases);
    if (!directory || ['boards.txt', 'platform.txt'].every(name => window['path'].isExists(window['path'].join(directory, name)))) return;
    this.assertDependencySession(session);
    // SDK postinstall skips an existing directory, including an interrupted extraction.
    // Use the main-process allowlist to remove only this incomplete generated version.
    const result = await window['ipcRenderer'].invoke('appdata-resource-remove', { target: directory });
    this.assertDependencySession(session);
    if (result?.ok !== true) throw new Error(result?.error || this.translate.instant('NPM.DEPENDENCY_INCOMPLETE', { name: packageName }));
  }

  private async areBoardPlatformDepsReady(
    boardDependencies: Record<string, string>,
    local = true,
  ): Promise<boolean> {
    return (await this.getUnreadyBoardPlatformDeps(boardDependencies, local)).length === 0;
  }

  private async getUnreadyBoardPlatformDeps(
    boardDependencies: Record<string, string>,
    local: boolean,
  ): Promise<string[]> {
    const dependencies = Object.entries(boardDependencies);
    if (!dependencies.length) return [];
    const appDataPath = window['path'].getAppDataPath();
    const platformBases = local ? await this.getPlatformPathBases() : undefined;
    const missing: string[] = [];
    for (const [key, declaration] of dependencies) {
      const version = String(declaration ?? '').trim();
      const resource = platformBases && versionedPlatformResource(key, version, platformBases);
      if (resource) {
        if (!readyVersionedPlatformResource(key, version, resource)) missing.push(`${key}@${version}`);
        continue;
      }
      const manifest = `${appDataPath}/node_modules/${key}/package.json`;
      let installedVersion: string | undefined;
      try {
        if (window['path'].isExists(manifest)) {
          installedVersion = JSON.parse(window['fs'].readFileSync(manifest)).version;
        }
      } catch {
        // Treat an unreadable manifest as an incomplete npm installation.
      }
      if (!version || !installedVersion || !this.depVersionSatisfiesDecl(installedVersion, version)
        || (platformBases && /^@aily-project\/(sdk|compiler|tool)-/.test(key) && !this.isPlatformPackageOnDisk(key, version, platformBases))) {
        missing.push(`${key}@${version}`);
      }
    }
    return missing;
  }

  getMissingBoardDependencies(packageJson: any, projectPath?: string, cloudMode = this.isCloudBuild(projectPath)): Promise<string[]> {
    const dependencies = cloudMode ? getCloudEditorDependencies(packageJson) : packageJson?.boardDependencies || {};
    return this.getUnreadyBoardPlatformDeps(dependencies, !cloudMode);
  }
  // 安装开发板依赖
  async installBoardDependencies(packageJson: any, manageInstallState: boolean = true, force = false, session?: ProjectDependencySession, showSuccessNotice = true) {
    this.assertDependencySession(session);
    const cloudMode = this.isCloudBuild(session?.projectPath);
    const boardDependencies: Record<string, string> = cloudMode ? getCloudEditorDependencies(packageJson) : packageJson.boardDependencies || {};
    if (Object.keys(boardDependencies).length === 0) return;

    if (!force && await this.areBoardPlatformDepsReady(boardDependencies, !cloudMode)) {
      this.assertDependencySession(session);
      console.log('[installBoardDependencies] 平台依赖已就绪，跳过');

      return;
    }
    if (await window['env'].get('AILY_REPAIR_READONLY_NPM_PREFIX')) {
      throw new Error('Independent repair environments reuse existing SDK/compiler resources read-only. Missing platform resources cannot be installed or refreshed here; source and shared tools remain unchanged.');
    }
    this.assertDependencySession(session);

    let platformTarget: Pick<PlatformDependencyFailure, 'packageName' | 'version'> | undefined;
    let withdrawProgress: (() => void) | undefined;
    const publishProgress = (notice: NoticeOptions) => { withdrawProgress = this.application.updateNotice(notice); };
    const clearProgress = () => {
      withdrawProgress?.();
      withdrawProgress = undefined;
    };
    session?.signal.addEventListener('abort', clearProgress, { once: true });
    try {
      if (manageInstallState) {
        this.isInstalling = true;

        this.application.startInstall();
      }

      this.boardDependencyInstallProgress = undefined;

      console.log('开始安装开发板依赖...');

      const appDataPath = window['path'].getAppDataPath();
      // Python 项目的板依赖从 Linux 仓库安装；Arduino 留空并沿用既有 managed npm 配置。
      const registry = this.configService.getNpmRegistryForProject(packageJson);
      const platformBases = await this.getPlatformPathBases();
      this.assertDependencySession(session);
      const dependencies = Object.entries(boardDependencies);

      this.traceToAppLog('DEPS_START', {
        packageName: packageJson?.name || '',
        packageVersion: packageJson?.version || '',
        dependencyCount: Object.keys(boardDependencies).length
      });

      for (const [index, [key, version]] of dependencies.entries()) {
        this.assertDependencySession(session);
        const declaredVersion = String(version);
        const depPath = `${appDataPath}/node_modules/${key}`;
        const depPathPackageJson = `${depPath}/package.json`;
        const versionStr = declaredVersion.trim();
        platformTarget = this.configService.isCoderProduct() && /^@aily-project\/(sdk|compiler|tool)-/.test(key)
          ? { packageName: key, version: versionStr } : undefined;
        if (cloudMode) {
          await this.installIsolatedCloudPackage({ name: key, version: declaredVersion }, session, registry);
          this.assertDependencySession(session);
          continue;
        }


        const resource = versionedPlatformResource(key, versionStr, platformBases);
        if (resource) {
          const directory = readyVersionedPlatformResource(key, versionStr, resource);
          if (directory) {
            this.traceToAppLog('DEP_SKIP', { name: key, declaredVersion: versionStr, directory });
            continue;
          }
          const progress = this.startBoardDependencyProgress(session, dependencies.length, index, key, versionStr, publishProgress);
          const script = window['path'].join(window['path'].getAilyChildPath(), 'scripts', 'install-versioned-platform-resource.js');
          const npmRegistry = registry ? new URL(registry).href : '';
          const registryArgument = npmRegistry ? ` "${btoa(npmRegistry)}"` : '';
          this.traceToAppLog('DEP_INSTALL_START', { name: key, version: versionStr, versionedResource: true });
          await this.cmdService.runAsyncChecked(`node "${script}" "${key}" "${versionStr}"${registryArgument}`, appDataPath, true, false, {
            ...session, onOutput: this.boardDependencyCommandOutput(progress),
          });
          this.assertDependencySession(session);
          // A legacy archive alias may first appear after postinstall.
          const installed = versionedPlatformResource(key, versionStr, platformBases);
          if (!installed || !readyVersionedPlatformResource(key, versionStr, installed)) {
            throw new Error(this.translate.instant('NPM.DEPENDENCY_INCOMPLETE', { name: `${key}@${versionStr}` }));
          }
          this.updateBoardDependencyNotice(progress, ((index + 1) / dependencies.length) * 100);
          this.traceToAppLog('DEP_INSTALL_DONE', { name: key, version: versionStr, versionedResource: true });
          continue;
        }

        if (this.configService.isCoderProduct()) {
          await this.removeIncompleteSdkDirectory(key, versionStr, platformBases, session);
          this.assertDependencySession(session);
        }
        await this.removeIncompleteCompilerDirectory(key, versionStr, platformBases, session);
        this.assertDependencySession(session);

        // npm 包版本满足声明时，仍须检查 sdk/tools 解压目录（postinstall 可能未跑）
        if (window['path'].isExists(depPathPackageJson)) {
          const depPackageJson = JSON.parse(window['fs'].readFileSync(depPathPackageJson));

          if (this.depVersionSatisfiesDecl(depPackageJson.version, versionStr)) {
            const platformOnDisk = this.isPlatformPackageOnDisk(key, versionStr, platformBases);

            if (platformOnDisk) {
              console.log(`依赖 ${key} 已安装且平台目录存在`);
              this.traceToAppLog('DEP_SKIP', { name: key, declaredVersion: versionStr, installedVersion: depPackageJson.version, platformReady: true });

              continue;
            }

            const platformPath = resolvePlatformPackageEntries({ [key]: versionStr }, platformBases)[0]
              ?.absolutePath;

            console.log(`依赖 ${key} npm 已满足但平台目录缺失，尝试 postinstall: ${platformPath}`);


            publishProgress({
              title: this.translate.instant('NPM.INSTALLING_TITLE'),
              text: this.translate.instant('NPM.INSTALLING_DEPENDENCY', { name: key }),
              state: 'doing',
              showProgress: false,
              setTimeout: 300000
            });

            try {
              await this.cmdService.runAsyncChecked('npm run postinstall', depPath, true, false, session);
              this.assertDependencySession(session);

              if (this.isPlatformPackageOnDisk(key, versionStr, platformBases)) {
                this.traceToAppLog('DEP_SKIP', { name: key, declaredVersion: versionStr, installedVersion: depPackageJson.version, platformReady: true, afterPostinstall: true });

                continue;
              }
            } catch (error) {
              this.assertDependencySession(session);
              console.warn(`依赖 ${key} postinstall 失败，将重新 npm install:`, error);
            }
          }
        }

        const progress = this.startBoardDependencyProgress(session, dependencies.length, index, key, undefined, publishProgress);

        // --save-exact：与开发板声明版本一致写入 prefix 下 package.json，避免 ^ 导致再次解析到更高版
        const npmCmd = appendScopedNpmRegistry(
          `npm install ${key}@${declaredVersion} --save-exact --prefix "${appDataPath}"`,
          registry,
        );

        console.log(`执行命令: ${npmCmd}, 时间: ${new Date().toISOString()}`);
        this.traceToAppLog('DEP_INSTALL_START', { name: key, version: declaredVersion });
        await window['npm'].run({ cmd: npmCmd, ...(session ? {
          projectPath: session.projectPath, projectSessionId: session.projectSessionId,
        } : {}) });
        this.assertDependencySession(session);
        if (key.startsWith('@aily-project/compiler-') && !this.isPlatformPackageOnDisk(key, versionStr, platformBases)) {
          // npm can say "up to date" without rerunning a failed lifecycle script.
          // A failed extraction may also have deleted its cached archive. Retry
          // postinstall once after clearing any new partial output, then verify.
          await this.removeIncompleteCompilerDirectory(key, versionStr, platformBases, session);
          this.assertDependencySession(session);
          await this.cmdService.runAsyncChecked('npm run postinstall', depPath, true, false, session);
          this.assertDependencySession(session);
        }
        if (this.configService.isCoderProduct() || key.startsWith('@aily-project/compiler-')) {
          if (!await this.areBoardPlatformDepsReady({ [key]: versionStr })) {
            throw new Error(this.translate.instant('NPM.DEPENDENCY_INCOMPLETE', { name: key }));
          }
          this.assertDependencySession(session);
        }
        this.updateBoardDependencyNotice(progress, ((index + 1) / dependencies.length) * 100);
        console.log(`依赖 ${key} 安装成功, 时间: ${new Date().toISOString()}`);
        this.traceToAppLog('DEP_INSTALL_DONE', { name: key, version: declaredVersion });
      }
      platformTarget = undefined;

      // this.uiService.updateFooterState({ state: 'done', text: this.translate.instant('NPM.BOARD_DEPS_INSTALL_COMPLETE') });
      if (showSuccessNotice) this.application.updateNotice({
        title: this.translate.instant('NPM.INSTALL_COMPLETE_TITLE'),
        text: this.translate.instant('NPM.BOARD_DEPS_INSTALL_COMPLETE'),
        state: 'done',
        progress: 100,
        setTimeout: 3000
      });

      if (manageInstallState && this.application.currentProcessState === "INSTALLING") {
        this.application.finishInstall(true);
      }
    } catch (error) {
      this.assertDependencySession(session);
      const errorMessage = this.getNpmErrorMessage(error);

      console.error(error);
      this.traceToAppLog('DEPS_ERROR', { error: errorMessage });
      // this.uiService.updateFooterState({ state: 'error', text: this.translate.instant('NPM.BOARD_DEPS_INSTALL_FAILED') });
      this.application.updateNotice({ 
        title: this.translate.instant('NPM.DEPENDENCY_INSTALL_FAILED_TITLE'), 
        text: this.translate.instant('NPM.BOARD_DEPS_INSTALL_FAILED'), 
        detail: errorMessage,
        state: 'error',
        sendToLog: false
      });

      if (manageInstallState && this.application.currentProcessState === "INSTALLING") {
        this.application.finishInstall(false, errorMessage);
      }

      throw platformTarget ? this.platformDependencyInstallError(error, platformTarget) : error;
    } finally {
      session?.signal.removeEventListener('abort', clearProgress);
      clearProgress();
      if (this.boardDependencyInstallProgress?.session === session) {
        this.boardDependencyInstallProgress = undefined;
      }

      if (manageInstallState && this.isDependencySessionCurrent(session)) {
        this.isInstalling = false;
      }
    }
  }

  // 卸载开发板依赖
  async uninstallBoardDependencies(depName, packageJson: any) {
    try {
      // const appDataPath = this.configService.data.appdata_path[this.configService.data.platform].replace('%HOMEPATH%', window['path'].getUserHome());
      const appDataPath = window['path'].getAppDataPath();
      const boardDependenciesToUninstall = packageJson.boardDependencies || {};
      // 获取所有已安装的包
      const installedPackagesList = await this.getInstalledPackageList(appDataPath);
      const installedBoards = [];

      // 从已安装的包中找出开发板（具有template/package.json的包且包名以@aily-project/board-开头）
      for (const packageItem of installedPackagesList) {
        const packageName = '@' + packageItem.split('@')[1];

        // 排除掉被卸载包本身
        if (packageName === depName) {
          continue;
        }

        // 检查包名是否以board-开头
        if (isAilyBoardPackageName(packageName)) {
          const boardPath = `${appDataPath}/node_modules/${packageName}`;
          const packageJsonPath = `${boardPath}/template/package.json`;

          if (window['path'].isExists(packageJsonPath)) {
            try {
              const boardPackageJson = JSON.parse(window['fs'].readFileSync(packageJsonPath));

              // 排除当前正在卸载的开发板
              if (packageName !== packageJson.name) {
                installedBoards.push({
                  name: packageName,
                  dependencies: boardPackageJson.boardDependencies || {}
                });
              }
            } catch (error) {
              console.error(`无法读取开发板 ${packageName} 的package.json:`, error);
            }
          }
        }
      }

      // this.uiService.updateFooterState({ state: 'doing', text: this.translate.instant('NPM.UNINSTALLING_UNUSED_DEPS'), timeout: 300000 });
      this.application.updateNotice({ 
        title: this.translate.instant('NPM.UNINSTALLING_TITLE'), 
        text: this.translate.instant('NPM.UNINSTALLING_UNUSED_DEPS'), 
        state: 'doing',
        showProgress: false,
        setTimeout: 300000
      });

      // 检查每个依赖是否被其他开发板使用
      console.log("installedBoards: ", installedBoards);
      for (const [depName, depVersion] of Object.entries(boardDependenciesToUninstall)) {
        const isUsedByOtherBoards = installedBoards.some(board =>
          board.dependencies && board.dependencies[depName] !== undefined
        );

        if (!isUsedByOtherBoards) {
          // 如果不被其他开发板使用，则卸载它
          try {
            const depPath = `${appDataPath}/node_modules/${depName}`;

            if (!window['path'].isExists(depPath)) {
              console.log(`依赖 ${depName} 未安装，跳过卸载`);

              continue;
            }

            const npmCmd = `npm uninstall ${depName} --prefix "${appDataPath}"`;

            console.log(`执行命令: ${npmCmd}, 时间: ${new Date().toISOString()}`);

            await window['npm'].run({ cmd: npmCmd });

            console.log(`依赖 ${depName} 卸载成功, 时间: ${new Date().toISOString()}`);
          } catch (error) {
            console.error(`依赖 ${depName} 卸载失败:`, error);
          }
        } else {
          console.log(`依赖 ${depName} 被其他开发板使用，跳过卸载`);
        }
      }

      // this.uiService.updateFooterState({ state: 'done', text: this.translate.instant('NPM.DEPS_UNINSTALL_COMPLETE') });
      this.application.updateNotice({ 
        title: this.translate.instant('NPM.UNINSTALL_COMPLETE_TITLE'), 
        text: this.translate.instant('NPM.DEPS_UNINSTALL_COMPLETE'), 
        state: 'done',
        setTimeout: 3000
      });
    } catch (error) {
      console.error('卸载开发板依赖时出错:', error);

      // this.uiService.updateFooterState({ state: 'error', text: this.translate.instant('NPM.DEPS_UNINSTALL_FAILED') });
      this.application.updateNotice({ 
        title: this.translate.instant('NPM.UNINSTALL_FAILED_TITLE'), 
        text: this.translate.instant('NPM.DEPS_UNINSTALL_FAILED'), 
        state: 'error'
      });
    }
  }
  // 卸载开发板
  async uninstallBoard(board: any) {
    // const appDataPath = this.configService.data.appdata_path[this.configService.data.platform].replace('%HOMEPATH%', window['path'].getUserHome());
    const appDataPath = window['path'].getAppDataPath();
    const packageJson = JSON.parse(window['fs'].readFileSync(`${appDataPath}/node_modules/${board.name}/template/package.json`));
    // 卸载开发板
    const cmd = `npm uninstall ${board.name} --prefix "${appDataPath}"`;

    // this.uiService.updateFooterState({ state: 'doing', text: this.translate.instant('NPM.UNINSTALLING', { name: board.name }), timeout: 300000 });
    this.application.updateNotice({ 
      title: this.translate.instant('NPM.UNINSTALLING_TITLE'), 
      text: this.translate.instant('NPM.UNINSTALLING', { name: board.name }), 
      state: 'doing',
      showProgress: false,
      setTimeout: 300000
    });

    // 添加超时保护和正确的参数名
    await window['npm'].run({ cmd });
    // this.uiService.updateFooterState({ state: 'done', text: this.translate.instant('NPM.BOARD_UNINSTALL_COMPLETE') });
    this.application.updateNotice({ 
      title: this.translate.instant('NPM.UNINSTALL_COMPLETE_TITLE'), 
      text: this.translate.instant('NPM.BOARD_UNINSTALL_COMPLETE'), 
      state: 'done',
      setTimeout: 3000
    });

    return packageJson;
  }
  // 通用安装方法
  private async installPackage(packageInfo: any, type: string, version?: string) {
    // const appDataPath = this.configService.data.appdata_path[this.configService.data.platform].replace('%HOMEPATH%', window['path'].getUserHome());
    const appDataPath = window['path'].getAppDataPath();

    if (!packageInfo || !packageInfo.name) {
      throw new Error(this.translate.instant('NPM.NAME_REQUIRED', { type: type }));
    }

    try {
      let alreadyInstalled = false;
      if (version) {
        const nmPath = `${appDataPath}/node_modules/${packageInfo.name}`;
        const pjPath = `${nmPath}/package.json`;
        let installedVer: string | undefined;

        if (window['path'].isExists(pjPath)) {
          try {
            const pj = JSON.parse(window['fs'].readFileSync(pjPath, 'utf8'));

            if (this.depVersionSatisfiesDecl(pj.version, String(version))) {
              console.log(`${type} ${packageInfo.name} 已安装且满足版本声明，跳过 npm install`);

              alreadyInstalled = true;
            }

            installedVer = pj.version;
          } catch {
            /* 无法读取版本时不按「更高版」卸载 */
          }
        }

        if (
          !alreadyInstalled &&
          window['path'].isExists(nmPath) &&
          installedVer !== undefined &&
          this.installedIsNewerThanDeclared(installedVer, String(version))
        ) {
          await this.cmdService.runAsyncChecked(
            `npm uninstall ${packageInfo.name} --prefix "${appDataPath}"`,
            appDataPath, true, false
          );
        }
      }

      if (!alreadyInstalled) {
        const packageName = version ? `${packageInfo.name}@${version}` : packageInfo.name;
        const cmd = `npm install ${packageName} --save-exact --prefix "${appDataPath}"`;

        // this.uiService.updateFooterState({ state: 'doing', text: this.translate.instant('NPM.INSTALLING', { name: packageInfo.name }), timeout: 300000 });
        this.application.updateNotice({ 
          title: this.translate.instant('NPM.INSTALLING_TITLE'), 
          text: this.translate.instant('NPM.INSTALLING', { name: packageInfo.name }), 
          state: 'doing',
          showProgress: false,
          setTimeout: 300000
        });

        await this.cmdService.runAsyncChecked(cmd, appDataPath, true, false);
      }

      // this.uiService.updateFooterState({ state: 'done', text: this.translate.instant('NPM.INSTALL_COMPLETE', { name: packageInfo.name }) });
      this.application.updateNotice({ 
        title: this.translate.instant('NPM.INSTALL_COMPLETE_TITLE'), 
        text: this.translate.instant('NPM.INSTALL_COMPLETE', { name: packageInfo.name }), 
        state: 'done',
        setTimeout: 3000
      });
    } catch (error) {
      // this.uiService.updateFooterState({ state: 'error', text: this.translate.instant('NPM.INSTALL_FAILED', { name: packageInfo.name }) });
      this.application.updateNotice({ 
        title: this.translate.instant('NPM.INSTALL_FAILED_TITLE'), 
        text: this.translate.instant('NPM.INSTALL_FAILED', { name: packageInfo.name }), 
        state: 'error'
      });

      throw error;
    }
  }

  // 安装工具
  async installTool(tool: any) {
    await this.installPackage(tool, this.translate.instant('NPM.TYPE_TOOL'), tool?.version);
  }

  /** Prepare the exact tool requested by cloud compilation or upload, outside the shared AppData npm graph. */
  async installCloudUploadTool(tool: { name: string; version: string }, session?: ProjectDependencySession): Promise<void> {
    this.assertDependencySession(session);
    if (!tool || !/^@aily-project\/tool-[A-Za-z0-9_.-]+$/.test(tool.name || '')
        || typeof tool.version !== 'string'
        || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(tool.version)
        || !valid(tool.version)) throw new Error('Invalid exact cloud uploader tool dependency.');
    await this.installIsolatedCloudPackage(tool, session);
  }

  /** Keep editor dependency declarations intact without reifying the AppData root graph. */
  private async installIsolatedCloudPackage(tool: { name: string; version: string }, session?: ProjectDependencySession, registry = ''): Promise<void> {
    this.assertDependencySession(session);
    if (!tool || !this.isValidNpmPackageName(tool.name)
        || typeof tool.version !== 'string' || !tool.version.trim()
        || /["%\x00\r\n]/.test(tool.version)) throw new Error('Invalid cloud dependency declaration.');
    const appDataPath = window['path'].getAppDataPath();
    if (typeof appDataPath !== 'string' || !appDataPath || /["\x00\r\n]/.test(appDataPath)) throw new Error('Invalid cloud uploader package path.');
    const windows = window['platform']?.type === 'win32';
    const prefix = windows ? appDataPath : `${appDataPath}/.aily-cloud-tools`;
    const packageBase = windows ? prefix : `${prefix}/lib`;
    const packagePath = `${packageBase}/node_modules/${tool.name}/package.json`;
    let rebuild = false;
    if (window['path'].isExists(packagePath)) {
      try {
        const installed = JSON.parse(window['fs'].readFileSync(packagePath, 'utf8'));
        rebuild = installed.name === tool.name && this.depVersionSatisfiesDecl(installed.version, tool.version);
      } catch { /* Reinstall a missing or unreadable wrapper using its declaration. */ }
    }
    const operation = rebuild ? 'rebuild' : 'install';
    // The global graph keeps cloud tool installation separate from any SDK or
    // compiler in the local project or AppData dependency graph.
    const cmd = appendScopedNpmRegistry(`npm ${operation} "${tool.name}@${tool.version}" --global --prefix "${prefix}" --foreground-scripts`, registry);
    try {
      this.application.updateNotice({
        title: this.translate.instant('NPM.INSTALLING_TITLE'),
        text: this.translate.instant('NPM.INSTALLING', { name: tool.name }),
        state: 'doing', showProgress: false, setTimeout: 300000,
      });
      if (session) await this.cmdService.runAsyncChecked(cmd, appDataPath, true, false, session);
      else await this.cmdService.runAsyncChecked(cmd, appDataPath, true, false);
      this.assertDependencySession(session);
      this.application.updateNotice({
        title: this.translate.instant('NPM.INSTALL_COMPLETE_TITLE'),
        text: this.translate.instant('NPM.INSTALL_COMPLETE', { name: tool.name }),
        state: 'done', setTimeout: 3000,
      });
    } catch (error) {
      this.assertDependencySession(session);
      this.application.updateNotice({
        title: this.translate.instant('NPM.INSTALL_FAILED_TITLE'),
        text: this.translate.instant('NPM.INSTALL_FAILED', { name: tool.name }), state: 'error',
      });
      throw error;
    }
  }

  // 安装SDK
  async installSDK(sdk: any) {
    await this.installPackage(sdk, this.translate.instant('NPM.TYPE_SDK'), sdk?.version);
  }

  // 安装编译器
  async installCompiler(compiler: any) {
    await this.installPackage(compiler, this.translate.instant('NPM.TYPE_COMPILER'), compiler?.version);
  }

  // 通用卸载方法
  private async uninstallPackage(packageInfo: any, type: string) {
    // const appDataPath = this.configService.data.appdata_path[this.configService.data.platform].replace('%HOMEPATH%', window['path'].getUserHome());
    const appDataPath = window['path'].getAppDataPath();

    if (!packageInfo || !packageInfo.name) {
      throw new Error(this.translate.instant('NPM.NAME_REQUIRED', { type: type }));
    }

    const packageNodeModulesPath = `${appDataPath}/node_modules/${packageInfo.name}`;

    if (!window['path'].isExists(packageNodeModulesPath)) {
      console.log(`${type} ${packageInfo.name} 未安装，跳过卸载`);

      return;
    }

    // this.uiService.updateFooterState({ state: 'doing', text: this.translate.instant('NPM.UNINSTALLING', { name: packageInfo.name }), timeout: 300000 });
    this.application.updateNotice({ 
      title: this.translate.instant('NPM.UNINSTALLING_TITLE'), 
      text: this.translate.instant('NPM.UNINSTALLING', { name: packageInfo.name }), 
      state: 'doing',
      showProgress: false,
      setTimeout: 300000
    });

    console.log("PackageNodeModulesPath: ", packageNodeModulesPath);
    await this.runDeclaredUninstallScript(appDataPath, packageInfo.name);
    const cmd = `npm uninstall ${packageInfo.name} --prefix "${appDataPath}"`;
    await this.cmdService.runAsyncChecked(cmd, appDataPath, true, false);
    // this.uiService.updateFooterState({ state: 'done', text: this.translate.instant('NPM.UNINSTALL_COMPLETE', { name: packageInfo.name }) });
    this.application.updateNotice({ 
      title: this.translate.instant('NPM.UNINSTALL_COMPLETE_TITLE'), 
      text: this.translate.instant('NPM.UNINSTALL_COMPLETE', { name: packageInfo.name }), 
      state: 'done',
      setTimeout: 3000
    });
  }

  // 卸载SDK
  async uninstallSDK(sdk: any) {
    await this.uninstallPackage(sdk, this.translate.instant('NPM.TYPE_SDK'));
  }

  // 卸载工具
  async uninstallTool(tool: any) {
    await this.uninstallPackage(tool, this.translate.instant('NPM.TYPE_TOOL'));
  }

  // 卸载编译器
  async uninstallCompiler(compiler: any) {
    await this.uninstallPackage(compiler, this.translate.instant('NPM.TYPE_COMPILER'));
  }

  // 指定获取packageName的可用版本列表
  async getPackageVersionList(packageName: string, registry = ''): Promise<string[]> {
    const command = appendScopedNpmRegistry(
      `npm view ${packageName} versions --json`,
      registry,
    );

    let data = JSON.parse(await window['npm'].run({ cmd: command }))
    let packageVersionList = [];

    if (typeof data === 'string') {
      packageVersionList.push(data);
    } else {
      packageVersionList = data;
    }

    return packageVersionList;
  }

  async getInstalledPackageList(path) {
    let data = JSON.parse(await window['npm'].run({ cmd: `npm list --depth=0 --json --prefix "${path}"` }));
    let installedPackageList = [];

    for (let key in data.dependencies) {
      const item = data.dependencies[key];

      installedPackageList.push(key + '@' + item.version);
    }

    return installedPackageList;
  }

  /**
   * 检查顶层依赖，并递归检查积木库声明的其他积木库依赖。
   */
  async installedOk(path: string, session?: ProjectDependencySession, inventory?: { value?: CloudDependencyInventory; error?: unknown },
    checkBlocklyLibraryVersions = false): Promise<boolean> {
    if (this.isCloudBuild(path)) {
      // 将同一次扫描结果交给源码准备步骤，避免依赖检查通过后立即重复扫描。
      const ownerSession = session ?? this.prjService.getProjectDependencySession(path);
      try {
        const value = await this.getCloudDependencyInventory(path, ownerSession);
        if (inventory) inventory.value = value;
        return true;
      } catch (error) {
        // 未显式传会话的调用也要传播取消，不能把旧工程被关闭误判为依赖缺失并重新安装。
        this.assertDependencySession(ownerSession);
        if (inventory) inventory.error = error;
        return false;
      }
    }
    const startTime = performance.now();

    console.log('[installedOk] 开始检查依赖状态...');

    try {
      const packageJsonPath = window['path'].join(path, 'package.json');
      const nodeModulesPath = window['path'].join(path, 'node_modules');

      if (!window['path'].isExists(packageJsonPath)) {
        return false;
      }

      const packageJson = JSON.parse(window['fs'].readFileSync(packageJsonPath, 'utf8'));
      const dependencies = { ...(packageJson.dependencies || {}), ...(packageJson.devDependencies || {}) };
      let lockedPackages: Record<string, { version?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }> | undefined;
      if (checkBlocklyLibraryVersions) {
        const lockPath = ['npm-shrinkwrap.json', 'package-lock.json']
          .map(name => window['path'].join(path, name)).find(file => window['path'].isExists(file));
        if (lockPath) lockedPackages = JSON.parse(window['fs'].readFileSync(lockPath, 'utf8')).packages;
      }
      const pending = Object.keys(dependencies);
      const checked = new Set<string>();

      while (pending.length > 0) {
        const name = pending.shift()!;

        if (checked.has(name)) {
          continue;
        }

        checked.add(name);

        const dependencyPackageJsonPath = window['path'].join(nodeModulesPath, name, 'package.json');

        if (!window['path'].isExists(dependencyPackageJsonPath)) {
          const elapsed = (performance.now() - startTime).toFixed(1);

          console.log(`[installedOk] 缺少依赖: ${name}，耗时: ${elapsed}ms`);

          return false;
        }

        if (isAilyLibraryPackageName(name)) {
          const dependencyPackageJson = JSON.parse(window['fs'].readFileSync(dependencyPackageJsonPath, 'utf8'));
          const requested = dependencies[name];
          if (checkBlocklyLibraryVersions && typeof requested === 'string' && validRange(requested)) {
            if (!satisfies(dependencyPackageJson.version, requested)) return false;
            const lockedRoot = lockedPackages?.[''];
            if (lockedRoot && ((lockedRoot.devDependencies?.[name] ?? lockedRoot.dependencies?.[name]) !== requested
              || lockedPackages?.[`node_modules/${name}`]?.version !== dependencyPackageJson.version)) return false;
          }

          for (const childName of Object.keys(dependencyPackageJson.dependencies || {})) {
            if (isAilyLibraryPackageName(childName)) {
              pending.push(childName);
            }
          }
        }
      }

      const elapsed = (performance.now() - startTime).toFixed(1);

      console.log(`[installedOk] 检查完成，依赖已完整，耗时: ${elapsed}ms`);

      return true;
    } catch (err) {
      const elapsed = (performance.now() - startTime).toFixed(1);

      console.log(`[installedOk] 检查异常，耗时: ${elapsed}ms`, err);

      return false;
    }
  }

  /**
   * Blockly / Aily Code 打开工程共用：package.json 声明的依赖与 node_modules 不一致时执行 npm install。
   * 依赖完整后仍等待 src.7z 在包内展开；Coder 使用自己的源码映射入口，不复制到 sketch/libraries。
   * @param projectPath 项目根路径
   * @param options.onRetryInstall 若设置，安装失败时通知条展示「重试」并调用此回调（由调用方再次传入本方法以复跑安装）
   * @returns 依赖已就绪 true；安装失败 false
   */
  async ensureProjectDependenciesInstalled(
    projectPath: string,
    options?: ProjectDependencyInstallOptions,
    session = this.prjService.getProjectDependencySession(projectPath),
  ): Promise<boolean> {
    const guardedOptions = options?.onRetryInstall ? { ...options, onRetryInstall: () => {
      if (this.isDependencySessionCurrent(session)) options.onRetryInstall();
    } } : options;
    return this.prjService.runProjectDependencyTask(session, () => this.installProjectDependencies(projectPath, guardedOptions, session));
  }

  private async installProjectDependencies(
    projectPath: string,
    options: ProjectDependencyInstallOptions | undefined,
    session: ProjectDependencySession,
  ): Promise<boolean> {
    if (this.configService.isCoderProduct()) {
      return this.installCoderProjectDependencies(projectPath, options, session);
    }

    // 本地 Blockly 工程重开时，库目录存在仍需核对版本和已保存的 npm 锁。
    const managedBlockly = !this.isAilyCodeProjectRoot(projectPath);
    const inventory: { value?: CloudDependencyInventory } = {};
    const installed = await this.installedOk(projectPath, session, inventory, managedBlockly);
    this.assertDependencySession(session);
    if (installed) {
      const sources = this.ensureCoderDependencyLibrarySources(projectPath, options, session, inventory.value);
      if (!managedBlockly || !options?.readInstalledBoard || this.isCloudBuild(projectPath)) return sources;
      // Drain both jobs on cancellation or failure. A source error retains
      // the same retry notification and takes precedence over board reads.
      const [prepared, board] = await Promise.allSettled([sources, options.readInstalledBoard()]);
      this.assertDependencySession(session);
      if (prepared.status === 'rejected') throw prepared.reason;
      if (!prepared.value) return false;
      if (board.status === 'rejected') throw board.reason;
      return true;
    }

    this.application.updateNotice({
      title: this.translate.instant('NPM.INSTALLING_TITLE'),
      text: this.translate.instant('BLOCKLY_EDITOR.INSTALLING_DEPS'),
      state: 'doing',
      icon: 'fa-light fa-cubes',
      showProgress: false,
    });

    let projectPackageJson: Record<string, unknown> = {};

    try {
      projectPackageJson = JSON.parse(
        window['fs'].readFileSync(window['path'].join(projectPath, 'package.json'), 'utf8'),
      );
    } catch {
      // installedOk() will report the missing or invalid manifest below.
    }

    // 修复项目依赖时仍按当前项目 devmode 选择仓库，避免混装两类板包。
    this.invalidateCloudDependencyInventory(session);
    let installFailure: unknown;
    let sourcesPrepared = false;
    let publicationFailed = false;
    try {
      if (managedBlockly) {
        const host = window['libraryDependencies'];
        if (host?.environmentVersion !== 2 || typeof host.reconcile !== 'function') throw new Error('The matching dependency environment publisher is unavailable.');
        const registry = this.configService.getNpmRegistryForProject(projectPackageJson);
        const result = await host.reconcile(projectPath, { options: registry ? { '@aily-project:registry': registry } : {} });
        if (result?.environment && (result.environment.status !== 'completed' || !result.environment.current)) {
          throw new Error('项目依赖在安装期间发生变化，请检查依赖后重试。');
        }
        // This receipt only covers this call. Reopens, old hosts, cloud source
        // inventories and failed installs must still perform their own check.
        sourcesPrepared = result?.sourcesPrepared === true && !this.isCloudBuild(projectPath);
      } else {
        const result = await this.cmdService.runAsync(this.configService.withProjectNpmRegistry('npm install', projectPackageJson),
          projectPath, true, true, session);
        installFailure = result.stderr || result.error;
      }
    } catch (error) {
      installFailure = error;
      publicationFailed = managedBlockly;
    }
    this.assertDependencySession(session);

    const installedAfterAttempt = await this.installedOk(projectPath, session, inventory, managedBlockly);
    this.assertDependencySession(session);
    // A rejected publication can leave matching package versions on disk,
    // for example when an external lock edit prevents automatic rollback.
    if (publicationFailed || !installedAfterAttempt) {
      const detail = projectDependencyInstallDiagnostic(installFailure) || 'npm install 执行完成但依赖检查未通过';
      if (options?.onProjectInstallFailure) {
        options.onProjectInstallFailure(detail, 'install');
        return false;
      }
      setTimeout(() => {
        if (!this.isDependencySessionCurrent(session)) return;
        this.application.updateNotice({
          title: this.translate.instant('NPM.INSTALL_FAILED_TITLE'),
          text: this.translate.instant('NPM.BOARD_DEPS_INSTALL_FAILED'),
          detail,
          state: 'error',
          // The managed dependency worker has no bottom-log stream; CLI output
          // is kept silent so only this diagnostic becomes a log entry.
          sendToLog: true,
          ...(options?.onRetryInstall ? { onRetry: options.onRetryInstall } : {}),
        });
      }, 1000);

      return false;
    }

    if (!sourcesPrepared && !(await this.ensureCoderDependencyLibrarySources(projectPath, options, session, inventory.value))) {
      return false;
    }
    this.assertDependencySession(session);

    if (!options?.deferSuccessNotice) this.application.updateNotice({
        title: this.translate.instant('NPM.INSTALL_COMPLETE_TITLE'),
        text: this.translate.instant('NPM.DEPS_INSTALL_COMPLETE'),
        state: 'done',
        showProgress: false,
        setTimeout: 3000,
    });

    return true;
  }

  private async installCoderProjectDependencies(
    projectPath: string,
    options: ProjectDependencyInstallOptions | undefined,
    session: ProjectDependencySession,
  ): Promise<boolean> {
    // 已完整安装则不再跑 npm install，缩短冷启动
    const inventory = options?.cloudInventory ?? {};
    const installed = await this.installedOk(projectPath, session, inventory);
    this.assertDependencySession(session);
    if (installed && !this.projectNpmFailures?.has(session)) {
      return options?.deferCoderSources || this.ensureCoderDependencyLibrarySources(projectPath, options, session, inventory.value);
    }

    this.application.updateNotice({
      title: this.translate.instant('NPM.INSTALLING_TITLE'),
      text: this.translate.instant('BLOCKLY_EDITOR.INSTALLING_DEPS'),
      state: 'doing',
      icon: 'fa-light fa-cubes',
      showProgress: false,
    });

    let projectPackageJson: Record<string, unknown> = {};

    try {
      projectPackageJson = JSON.parse(
        window['fs'].readFileSync(window['path'].join(projectPath, 'package.json'), 'utf8'),
      );
    } catch {
      // installedOk() will report the missing or invalid manifest below.
    }

    // 修复项目依赖时仍按当前项目 devmode 选择仓库，避免混装两类板包。
    try {
      this.invalidateCloudDependencyInventory(session);
      const npmResult = await this.cmdService.runAsync(
        this.configService.withProjectNpmRegistry('npm install', projectPackageJson),
        projectPath, true, false, session,
      );
      this.assertDependencySession(session);
      if (npmResult?.type === 'error' || (npmResult?.code ?? 0) !== 0 || !await this.installedOk(projectPath, session, inventory)) {
        throw new Error(npmResult?.error || npmResult?.stderr || 'npm install 执行完成但依赖检查未通过');
      }
      this.assertDependencySession(session);
      this.projectNpmFailures?.delete(session);
    } catch (error) {
      this.assertDependencySession(session);
      (this.projectNpmFailures ??= new WeakSet()).add(session);
      this.application.updateNotice({
        title: this.translate.instant('NPM.INSTALL_FAILED_TITLE'),
        text: this.translate.instant('NPM.BOARD_DEPS_INSTALL_FAILED'),
        detail: this.getNpmErrorMessage(error),
        state: 'error',
        sendToLog: true,
        ...(options?.onRetryInstall ? { onRetry: options.onRetryInstall } : {}),
      });
      return false;
    }

    if (!options?.deferCoderSources && !(await this.ensureCoderDependencyLibrarySources(projectPath, options, session, inventory.value))) {
      return false;
    }
    this.assertDependencySession(session);

    if (!options?.deferSuccessNotice) this.application.updateNotice({
      title: this.translate.instant('NPM.INSTALL_COMPLETE_TITLE'),
      text: this.translate.instant('NPM.DEPS_INSTALL_COMPLETE'),
      state: 'done',
      showProgress: false,
      setTimeout: 3000,
    });

    return true;
  }

  private async ensureCoderDependencyLibrarySources(
    projectPath: string,
    options?: Pick<ProjectDependencyInstallOptions, 'onRetryInstall' | 'onProjectInstallFailure'>,
    session?: ProjectDependencySession,
    inventory?: CloudDependencyInventory,
  ): Promise<boolean> {
    try {
      if (this.configService.isCoderProduct()) {
        this.assertDependencySession(session);
        this.application.updateNotice({
          title: this.translate.instant('NPM.INSTALLING_TITLE'),
          text: this.translate.instant('NPM.PREPARING_LIBRARY_SOURCES'),
          state: 'doing', showProgress: false,
          ...(this.localCompilePreparation && this.localCompilePreparation.session === session
            ? { stop: this.localCompilePreparation.stop, setTimeout: 0 } : {}),
        });
      }
      if (this.isCloudBuild(projectPath)) await this.ensureCloudLibrarySources(projectPath, session, inventory);
      else if (this.isAilyCodeProjectRoot(projectPath)) await this.application.materializeCoderProjectLibraries(projectPath);
      else await window['libraryDependencies'].prepare(projectPath);
      this.assertDependencySession(session);

      return true;
    } catch (error) {
      this.assertDependencySession(session);
      if (options?.onProjectInstallFailure) {
        options.onProjectInstallFailure(projectDependencyInstallDiagnostic(error) || this.getNpmErrorMessage(error), 'sources');
        return false;
      }
      this.application.updateNotice({
        title: this.translate.instant('NPM.INSTALL_FAILED_TITLE'),
        text: this.translate.instant('NPM.BOARD_DEPS_INSTALL_FAILED'),
        detail: this.getNpmErrorMessage(error),
        state: 'error',
        // Materialization runs through RPC, so no command stream records its error.
        sendToLog: true,
        ...(options?.onRetryInstall ? { onRetry: options.onRetryInstall } : {}),
      });

      return false;
    }
  }

  /** 云编译前只准备可编辑的 npm 库源码，不启动本地编译器或 Coder 运行环境。 */
  async ensureCloudLibrarySources(
    projectPath: string, session = this.prjService.getProjectDependencySession(projectPath),
    inventory?: CloudDependencyInventory,
  ): Promise<void> {
    const generation = this.getCloudDependencyWork(session);
    try {
      await this.materializeCloudLibrarySources(projectPath, session, inventory);
    } catch (error) {
      if (this.isDependencySessionCurrent(session) && this.getCloudDependencyWork(session) === generation) {
        this.prjService.setProjectDependencyResult(session, false);
      }
      throw error;
    }
  }

  private async materializeCloudLibrarySources(
    projectPath: string, session: ProjectDependencySession, inventory?: CloudDependencyInventory,
  ): Promise<void> {
    this.assertDependencySession(session);
    const generation = this.getCloudDependencyWork(session);
    const assertCurrent = () => {
      this.assertDependencySession(session);
      if (this.getCloudDependencyWork(session) !== generation) {
        throw Object.assign(new Error('Cloud dependency installation changed.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
      }
    };
    const packages = inventory && this.cloudInventoryGenerations?.get(inventory) === generation
      ? inventory : await this.getCloudDependencyInventory(projectPath, session, true);
    assertCurrent();
    if (packages.root !== window['path'].resolve(projectPath)) throw new Error('Cloud source inventory belongs to another project.');
    for (const item of packages.libraries) {
      assertCurrent();
      let promise = generation.sources.get(item.packageRoot);
      if (!promise) {
        promise = this.materializeCloudLibrarySource(item, packages.root, session, assertCurrent);
        generation.sources.set(item.packageRoot, promise);
      }
      try { await promise; }
      finally {
        if (generation.sources.get(item.packageRoot) === promise) generation.sources.delete(item.packageRoot);
      }
    }
    assertCurrent();
  }

  private async materializeCloudLibrarySource(
    { name, packageRoot }: CloudDependencyPackage, root: string,
    session: ProjectDependencySession, assertCurrent: () => void,
  ): Promise<void> {
    const path = window['path'];
    const fs = window['fs'];
    assertCurrent();
    const source = path.join(packageRoot, 'src');
    const archive = path.join(packageRoot, 'src.7z');
    if (fs.existsSync(source)) {
      const entry = fs.lstatSync(source);
      if (entry._isSymbolicLink || !entry._isDirectory || !fs.readDirSync(source).length) throw new Error(`Cloud library source is incomplete: ${name}`);
      return; // 已有源码可能包含用户修改，始终优先使用，不用压缩包覆盖。
    }
    if (!fs.existsSync(archive)) return;
    const archiveEntry = fs.lstatSync(archive);
    if (archiveEntry._isSymbolicLink || !archiveEntry._isFile) throw new Error(`Cloud library source archive is unsafe: ${name}`);
    const [rootReal, packageReal] = await Promise.all([fs.realpathAsync(root), fs.realpathAsync(packageRoot)]);
    assertCurrent();
    const relative = path.relative(rootReal, packageReal);
    if (relative === '..' || relative.startsWith('../') || relative.startsWith('..\\') || path.isAbsolute(relative)) {
      throw new Error(`Cloud library package escapes the project: ${name}`);
    }
    const extractor = await window['env'].get('AILY_7ZA_PATH');
    assertCurrent();
    if (!extractor) throw new Error('Library source archive extractor is unavailable.');
    const staging = path.join(packageRoot, `.cloud-source-${crypto.randomUUID()}`);
    if (!/^\.cloud-source-[\w-]+$/.test(path.relative(packageRoot, staging))) throw new Error('Unsafe library source staging directory.');
    fs.mkdirSync(staging);
    let cleanupSafe = true;
    try {
      // 先检查压缩包路径、链接与展开规模，再在临时目录解压，成功后一次性发布为 src。
      const listing = await this.runCloudSourceArchive(extractor, ['l', '-slt', '-ba', archive], root, session);
      assertCurrent();
      this.validateCloudSourceArchiveListing(listing);
      await this.runCloudSourceArchive(extractor, ['x', archive, `-o${staging}`, '-y'], root, session);
      assertCurrent();
      const names = fs.readDirSync(staging).map((entry: any) => typeof entry === 'string' ? entry : entry.name);
      const nested = path.join(staging, 'src');
      const prepared = names.length === 1 && names[0] === 'src' && fs.isDirectory(nested) ? nested : staging;
      if (!fs.readDirSync(prepared).length) throw new Error(`Cloud library source archive is empty: ${name}`);
      if (fs.existsSync(source)) throw new Error(`Library source changed during extraction: ${name}`);
      fs.renameSync(prepared, source);
    } catch (error) {
      cleanupSafe = !(error as any)?.nativeCleanupPending;
      throw error;
    } finally {
      if (cleanupSafe && fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  private async runCloudSourceArchive(executable: string, args: string[], projectPath: string, session: ProjectDependencySession): Promise<string> {
    let closed = false;
    const streamId = `cloud-source-${crypto.randomUUID()}`;
    let output: string;
    try {
      output = await lastValueFrom(this.cmdService.spawn(executable, args, {
        cwd: projectPath, projectPath, projectSessionId: session.projectSessionId, signal: session.signal, streamId,
        // 直接启动解压器，避免 Shell 拆分含空格的安装路径或解释路径中的特殊字符。
        shellProfile: false,
      }, true).pipe(reduce((text, event) => {
        if (event.type === 'close') closed = true;
        if (event.type === 'error' || event.type === 'close' && event.code !== 0) throw new Error(event.error || event.stderr || 'Library source archive failed.');
        const next = event.type === 'stdout' ? text + (event.data || '') : text;
        if (next.length > 1024 * 1024) throw new Error('Library source archive inventory exceeds its limit.');
        return next;
      }, '')));
    } catch (error) {
      const failure = error instanceof Error ? error : new Error('Library source archive failed.');
      if (!closed) {
        let stopped = false;
        try { stopped = await this.cmdService.kill(streamId); } catch { /* 未确认原生进程停止时保留临时目录，避免与解压并发删除。 */ }
        if (!stopped) Object.assign(failure, { nativeCleanupPending: true });
      }
      throw failure;
    }
    this.assertDependencySession(session);
    if (!closed) throw new Error('Library source archive did not finish.');
    return output;
  }

  private validateCloudSourceArchiveListing(listing: string): void {
    let count = 0;
    let total = 0;
    for (const record of listing.split(/\r?\n\r?\n/)) {
      const fields = Object.fromEntries(record.split(/\r?\n/).filter(line => line.includes(' = ')).map(line => {
        const at = line.indexOf(' = '); return [line.slice(0, at), line.slice(at + 3)];
      }));
      const name = fields['Path'];
      if (!name) continue;
      const normalized = name.replace(/\\/g, '/');
      if (normalized.startsWith('/') || /[:\x00-\x1f]/.test(normalized)
        || normalized.split('/').some(part => !part || part === '.' || part === '..')
        || fields['Symbolic Link'] || fields['Hard Link'] || /L|l[rwx-]{9}/.test(fields['Attributes'] || '')) throw new Error('Unsafe library source archive entry.');
      const size = Number(fields['Size'] || '0');
      if (!Number.isSafeInteger(size) || size < 0 || size > 128 * 1024 * 1024 || ++count > 4096 || (total += size) > 256 * 1024 * 1024) throw new Error('Library source archive exceeds its limit.');
    }
    if (!count) throw new Error('Library source archive inventory is empty.');
  }

  /**
   * 库列表
   * @param data
   */
  list(data: any) {
    return this.http.get<ResponseModel>(API.projectList, {
      params: data,
    });
  }

  /**
   * 库搜索
   * @param data
   * @param data.text 搜索关键字
   * @param data.size
   * @param data.from
   * @param data.quality
   * @param data.popularity
   * @param data.maintenance
   */
  search(data: any) {
    return this.http.get<SearchResponseModel>(API.projectSearch, {
      params: data,
    });
  }

  async getAllInstalledLibraries(path: string): Promise<any[]> {
    return this.blocklyLibraryPackageService.scanInstalledLibraries(path, this.prjService.hasCachedLibraryChanges(path));
  }
}

interface BoardDependencyInstallProgress {
  session?: ProjectDependencySession;
  total: number;
  index: number;
  name: string;
  version?: string;
  publish?: (notice: NoticeOptions) => void;
  commandOutput?: boolean;
  downloadProgress: number;
  extractProgress: number;
  lastProgress: number;
}

export interface SearchResponseModel {
  objects: any[],
  time: string,
  total: number
}

export interface ResponseModel {
  status: number;
  messages: string;
  data: any;
}
