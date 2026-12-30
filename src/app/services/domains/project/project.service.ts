import { BoardAuthPromptService } from './board-auth-prompt.service';
import { ensureProjectPartitionFile } from './project-partitions';
import { ensureAilyCloudIgnoreFile } from './aily-cloud-ignore-file';
import { normalizeProjectOpenPath, findArduinoSketchEntry, prepareArduinoSketchProject, ensureCoderProjectFile, CODER_BOARD_REQUIRED_MESSAGE } from './coder/arduino-sketch';
import { Injectable, Injector } from '@angular/core';
import { ProjectLifecycleError, ProjectLifecycleGate, type ProjectLifecycleLease } from './project-lifecycle-gate';
import { ProjectNavigationTransition, type ProjectViewReservation } from './project-navigation-transition';
import { isProjectViewConflict, projectViewOpenError, type ProjectViewLockFailure } from './project-view-ownership';
import { ProjectDependencyLifecycle, type PlatformDependencyFailure, type ProjectDependencySession } from './project-dependency-lifecycle';
import { BehaviorSubject, Subject, firstValueFrom } from 'rxjs';
import { MetricsService } from '@core/metrics/public-api';

import {
  CmdService,
  ElectronService,
  LogService,
  PlatformService,
} from '@core/platform/public-api';

import { NzMessageService } from 'ng-zorro-antd/message';
import { Router } from '@angular/router';
import { generateDateString } from '../../../func/func';
import { sha256Hex } from '../../../utils/crypto.utils';
import { ConfigService, TranslationService } from '@core/preferences/public-api';
import type { IMenuItem } from '../../../configs/menu.config';
import type { NewProjectData } from '../../../types/project-new';
import { TranslateService } from '@ngx-translate/core';
import { NzModalRef, NzModalService } from 'ng-zorro-antd/modal';

import {
  PROJECT_APPLICATION_PORT,
  type ProjectApplicationPort,
} from './ports/project-application.port';

import { projectDataRuntime } from './project-data/project-data-runtime';
import { ProjectDataStore } from './project-data/project-data-store';

import {
  ExternalProjectDataImportResult,
} from './project-data/project-data-legacy-import';

import { normalizeProjectDataDocument, type DeferredProjectDataNormalization } from './project-data/project-data-normalization';
import { ProjectDataError } from './project-data/project-data.types';

import {
  isBoardCompatibleWithProjectMode,
  normalizeProjectMode,
  AILY_LINUX_NPM_SCOPE,
  AILY_NPM_SCOPE,
  AILY_PACKAGE_SCOPES,
  isAilyBoardPackageName,
  isAilyCoreLibraryPackageName,
  isAilyLibraryPackageName,
  isAilyScopedPackageName,
  createBrowserFrameBudget,
  requireProjectProgramPublication,
  type ProjectStorageAttachment,
} from '@shared/public-api';

import {
  CODER_TEMPLATE_DIRECTORY,
  applyCoderProjectPackageConfig,
  type CoderProjectPackageManifest,
  readCoderBoardTemplateDependencies,
  recordCoderBoardTemplateDependencies,
  copyCoderArduinoTemplate,
  findReusableCoderBoardTemplate,
  isCoderProjectPackage,
  resolveCoderProjectCreationTemplate,
} from './coder/coder-project-template';

import {
  RecentProject,
  addRecentProject,
  removeRecentProject,
} from './recent-projects';

import {
  PROJECT_ROOT_PATH_SETTING_CHANGED_ACTION,
  resolveConfiguredProjectRootPath,
} from './project-root-path';

import { detectProjectMode, getProjectApplicationName, type ProjectMode } from './project-mode';
import { deriveProjectPackageName } from './project-package-name';
import { canonicalProjectJsonStringify } from './project-document-json';
import { correctLegacyNanoTemplateBoardName, findReusableBlocklyBoardTemplate } from './blockly-project-template';
import { projectSaveOutcomeError, type ProjectSaveOutcome, type ProjectSaveAsOutcome, type ProjectRecoveryCopyOptions } from './project-save-outcome';

import { isProjectConflictChoice, isProjectConflictOffer, isProjectConflictResolution,
  type ProjectConflictChoice, type ProjectConflictOffer, type ProjectConflictResolution } from './project-conflict';
import { captureProjectCopyLibraries } from './project-copy-libraries';
import { withProjectCopySourceLock } from './project-copy-source-lock';
import { captureProjectDiskRecovery, type ProjectRecoveryFragment } from './project-disk-recovery';
import { ProjectRecoveryTargets, type SavedRecoveryTargetAdmission, type SavedRecoveryTargetReload } from './project-recovery-targets';
import type { ProjectSaveDispatchResult } from './ports/project-application.port';
import { ProjectSaveReceipts, type ProjectSaveRequest, type ProjectSaveReceipt, type ProjectSaveReceiptResponse } from './project-save-receipts';
import { ProjectRecoveryRequests, sameRecoveryAttachment } from './project-recovery-request';
import { openProjectRecoveryBackup } from './project-recovery-backup';
import { withCurrentProjectRecoveryStatus } from './project-recovery-status';
import { normalizeBoardMcuDeclaration } from './board-mcu';
import { ProjectBlockFieldUpdates } from './project-block-field-updates';
import { readManagedLibraryEnvironment, type ManagedLibraryEnvironmentReference } from './project-managed-library-environment';
import { boardPublicationRequest } from './project-board-publication-request';
import { resolveVariantPaths } from '../../../utils/board-variant.utils';
import { resolvePlatformPackageDirOnDisk } from '../../../utils/platform-packages.utils';

import {
  canonicalCloudJson, cloudBoardProperties, getCloudBoardOptions,
  getCloudBuildSettings, selectCloudBoardProfile,
  type CloudBoardProfile,
} from '../../../utils/cloud-build-settings.utils';

import { isUnsupportedCloudBuild } from '../../../utils/cloud-build-progress.utils';

interface BuildBackendOperation {
  local: boolean;
  owners: number;
  support?: { key: string; promise: Promise<{ supported: boolean; reason?: string }> };
}

interface ProjectPackageData {
  name: string;
  nickname?: string;
  version?: string;
  author?: string;
  description?: string;
  path?: string;
  board?: string;
  type?: string;
  framework?: string;
  projectConfig?: Record<string, unknown>;

  cloudId?: string; // 云端项目ID
  blocklyToolboxOrder?: string[];
}

export type ProjectActivationReason =
  | 'new'
  | 'open'
  | 'reload'
  | 'chat-tool-create'
  | 'chat-tool-open'
  | 'chat-tool-reload'
  | 'abs-journal-reopen';

export interface ProjectActivationEvent {
  path: string;

  previousPath: string;
  reason: ProjectActivationReason;
  sessionResource?: string | null;
}

export interface CoderProjectOperation {
  projectPath: string;
  kind: 'build' | 'upload';
}

export interface CoderProjectTab {
  path: string;
  name: string;
}

export interface CoderWorkspaceContext {
  id: string;
  root: string;
  name: string;

  projects: CoderProjectTab[];

  activeProject: string;
}

interface ProjectRecoveryOwner {
  path: string;
  attachment?: ProjectStorageAttachment;
  stopped: boolean;
  task?: Promise<Record<string, any>>;
}

interface ProjectOpenOptions {
  reason?: ProjectActivationReason;
  saveBeforeReload?: boolean;
  sessionResource?: string | null;
  /** Automation must receive an actionable conflict, not wait for a UI choice. */
  interactive?: boolean;
  /** In-process ownership only; never accepted from IPC/Agent parameters. */
  lifecycleOwner?: symbol;

  onViewActivated?: (project: string | null, revision: number) => void | Promise<void>;
  /** Host-only exact journal authority. Never accepted from IPC/Agent options. */
  recoveryReopen?: { assertCurrent(): void };

  /** Recovery-copy navigation preserves the original source recovery view. */
  retainRecovery?: true;

  /** Internal create-only authority. The final activation checks before changing the view. */
  createActivation?: { signal: AbortSignal; assertCurrent(): void; beginHandoff(): void; recordActivation?(): Promise<boolean>; markActivated(): void };

  /** One-time Main claim, supplied only by the cold-start file receiver. */
  startupRestore?: string;
  navigation?: { requestId: string; transition: ProjectNavigationTransition };
  /** In-process constraint for activation of a copy that has already landed. */
  assertCopyCurrent?: () => void;
}

interface ProjectCreationOptions {
  activationReason?: ProjectActivationReason;
  sessionResource?: string | null;
  deferActivation?: boolean;
  /** Board package template directory. Blockly uses `template`; Coder uses `template_arduino`. */
  templateDirectory?: 'template' | typeof CODER_TEMPLATE_DIRECTORY;

  createAuthority?: { requestId: string; signal: AbortSignal; assertCurrent(): void; markCreated(project: string): void };
}

type ProjectCreationStage = 'validation' | 'board-install' | 'board-template' | 'project-files' | 'activation';

type ProjectCreationResult =
  | { ok: true; projectPath: string }
  | { ok: false; stage: ProjectCreationStage; error: string; npmExitCode?: number;
      projectPath?: string; partialMutation?: true };

export type ProjectState = 'default' | 'loading' | 'loaded' | 'closing' | 'saving' | 'saved' | 'error';

export interface BlocklyProjectLoadStatus {
  project: string;
  state: ProjectState;
  ready: boolean;
  error?: string;
}

/** A project load failure whose actionable notification is already visible. */
export function hasBlocklyProjectLoadNotice(error: unknown): boolean {
  return (error as { blocklyProjectLoadNotice?: unknown } | null)?.blocklyProjectLoadNotice === true;
}

@Injectable({
  providedIn: 'root',
})

export class ProjectService {
  private independentRepairNormalization?: { project: string; transitions: Record<string, any>[] };
  private recoveryTargets?: ProjectRecoveryTargets;
  private failedLoadRecoveries?: Map<string, ProjectRecoveryOwner>;
  private pendingRecoveryStops?: Map<string, { attachment: ProjectStorageAttachment; until: number }>;

  private get savedRecoveryTargets(): ProjectRecoveryTargets { return this.recoveryTargets ??= new ProjectRecoveryTargets(); }

  stateSubject = new BehaviorSubject<ProjectState>('default');
  private readonly projectSaveCompleted = new Subject<string>();
  readonly projectSaveCompleted$ = this.projectSaveCompleted.asObservable();

  // 开发板变更事件通知，只在变更时发出
  boardChangeSubject = new Subject<void>();
  boardConfigUpdatedSubject = new Subject<any>();
  readonly cloudBoardHydratedSubject = new Subject<any>();
  private cloudBoardProjectionRequest?: object;
  // 当前项目路径的订阅源
  private currentProjectPathSubject = new BehaviorSubject<string>('');

  currentProjectPath$ = this.currentProjectPathSubject.asObservable();
  private viewRevision = 0;
  private recoveredCreateSession?: { project: string; sessionId: string };
  private readonly coderOperations = new Map<symbol, CoderProjectOperation>();
  readonly coderOperationSubject = new BehaviorSubject<CoderProjectOperation | null>(null);
  readonly coderOperationsSubject = new BehaviorSubject<ReadonlyMap<string, CoderProjectOperation>>(new Map());
  readonly isCoderProjectContext = false;
  private readonly coderProjectContexts = new Map<string, ProjectService>();
  // Shared by the host and the per-tab service contexts. Never persist an open directory's identity.
  private coderDirectories = new Map<string, ProjectStorageAttachment>();

  private readonly libraryChanges = new Map<string, any>();
  readonly libraryChangesChanged = new Subject<void>();

  private disposeLibraryChanges?: () => void;

  private acceptLibraryStatus(projectPath: string, status: { dirty: boolean; manifest: any; dependencyConflict?: unknown }): any {
    if (status.dependencyConflict) throw Object.assign(new Error('Conflicting dependency edits were retained. Inspect dependency recovery before saving or installing.'),
      { code: 'LIBRARY_DEPENDENCY_CONFLICT', dependencyConflict: status.dependencyConflict });

    const key = this.normalizeProjectPath(projectPath);
    const wasDirty = this.libraryChanges.has(key);

    if (status.dirty) this.libraryChanges.set(key, status.manifest);
    else this.libraryChanges.delete(key);

    if (this.isSameProjectPath(projectPath, this.currentProjectPath)) {
      this.currentPackageData = status.manifest;
      window['packageJson'] = status.manifest;
    }

    const context = this.coderProjectContexts.get(key);

    if (context) context.currentPackageData = status.manifest;
    if (wasDirty !== status.dirty) this.libraryChangesChanged?.next();

    return status.manifest;
  }

  /** UI hint from acknowledged library operations; no IPC or filesystem reads.
   * Save/close checks still refresh the authoritative main-process status. */
  hasCachedLibraryChanges(projectPath = this.currentProjectPath): boolean {
    return this.libraryChanges.has(this.normalizeProjectPath(projectPath));
  }

  /** Disk remains the saved baseline; only an active library edit overlays it. */
  getEffectivePackageText(projectPath = this.currentProjectPath): string {
    const pending = this.libraryChanges.get(this.normalizeProjectPath(projectPath));

    return pending ? JSON.stringify(pending) : window['fs'].readFileSync(window['path'].join(projectPath, 'package.json'), 'utf8');
  }

  async hasUnsavedLibraryChanges(projectPath = this.currentProjectPath): Promise<boolean> {
    if (!projectPath || !window['libraryDependencies']) return false;

    const status = await window['libraryDependencies'].status(projectPath);

    if (status.dependencyConflict) return true;

    this.acceptLibraryStatus(projectPath, status);

    return status.dirty || status.busy;
  }

  async recoverLibraryDependencies(request: Record<string, unknown>): Promise<Record<string, any>> {
    const project = this.currentProjectPath, unchanged = this.captureCurrentProjectGuard();

    if (!project || !window['libraryDependencies']?.recover) throw new Error('Dependency recovery requires the current matching host.');

    if (request['action'] === 'resolve' && (this.isProjectOpening || this.isProjectTransitionInProgress(project)
      || this.application.hasActiveProjectMutation(project) || this.application.hasActiveBlocklyBuildOrUpload(project)
      || this.dependencyLifecycle.isBusy(project))) return { ok: false, code: 'LIBRARY_DEPENDENCY_RECOVERY_BUSY',
      message: 'An existing project operation owns these inputs; no dependency decision was applied.' };

    const result = await window['libraryDependencies'].recover(project, request);

    if (!unchanged()) throw Object.assign(new Error('Project activation changed while observing dependency recovery.'), { code: 'LIBRARY_DEPENDENCY_RECOVERY_STALE' });
    if (result.ok && !result.dependencyConflict) this.acceptLibraryStatus(project, result);

    if (request['action'] === 'resolve' && result.freshCompletion === true
      && result.dependencyRecovery?.status === 'completed') this.blocklyLibraryRuntimeSignatures.delete(project);

    return result;
  }

  /** A resolved decision changes no files. The original normal-save request
   * owns its one dependency reconciliation before native code preparation. */
  async prepareResolvedLibraryChangesForSave(projectPath = this.currentProjectPath): Promise<boolean> {
    if (!window['libraryDependencies']) return false;

    const unchanged = this.captureCurrentProjectGuard();
    const status = await window['libraryDependencies'].status(projectPath);

    if (!unchanged()) throw new Error('Project changed before dependency-save preparation.');

    this.acceptLibraryStatus(projectPath, status);

    if (!status.treeNeedsReconcile) return false;

    await this.saveLibraryChanges(projectPath);

    if (!unchanged()) throw new Error('Project changed while saving the resolved dependencies.');

    this.blocklyLibraryRuntimeSignatures.delete(projectPath);

    return true;
  }

  private pendingLibraryMutation?: {
    requestId?: string; projectPath: string; deadline: number; controller: AbortController;

    timer?: ReturnType<typeof setTimeout>; release: () => void;
  };

  private libraryRequestExpirations = new Map<string, number>();
  private blocklyLibraryRepair?: {
    projectPath: string;
    apply: (action: 'install' | 'remove', packageSpec: string) => Promise<boolean>;
  };
  private activeBlocklyLibraryRepair?: { projectPath: string };
  private libraryMutation?: {
    projectPath: string; token: string; before: unknown;
    packages: string[]; removedPackages: string[]; localImport?: boolean;
    edit: Awaited<ReturnType<NonNullable<ProjectApplicationPort['prepareBlocklyLibraryEdit']>>>;
    lease: ProjectLifecycleLease;
    timer?: ReturnType<typeof setTimeout>;
    requestId?: string; deadline?: number;
  };

  private claimLibraryRequest(projectPath: string, requestId: string, deadline: number): boolean {
    const requests = this.libraryRequestExpirations ??= new Map();
    const now = Date.now();

    for (const [id, expiry] of requests) if (expiry <= now) requests.delete(id);

    const key = JSON.stringify([this.normalizeProjectPath(projectPath), requestId]);

    if (requests.has(key)) return false;

    requests.set(key, deadline);

    return true;
  }

  isLibraryMutationInProgress(projectPath = this.currentProjectPath): boolean {
    return [this.pendingLibraryMutation, this.libraryMutation, this.libraryHistoryNavigation, this.activeBlocklyLibraryRepair]
      .some(operation => operation && this.isSameProjectPath(projectPath, operation.projectPath));
  }

  bindBlocklyLibraryRepair(projectPath: string,
    apply: (action: 'install' | 'remove', packageSpec: string) => Promise<boolean>): () => void {
    const repair = { projectPath, apply };
    this.blocklyLibraryRepair = repair;
    return () => { if (this.blocklyLibraryRepair === repair) this.blocklyLibraryRepair = undefined; };
  }

  /** An isolated load can repair its dependency environment without a live canvas edit. */
  async tryRepairBlocklyLibraries(action: 'install' | 'remove', packages: string[]): Promise<boolean> {
    const repair = this.blocklyLibraryRepair;
    const projectPath = this.currentProjectPath;
    if (!repair || !this.isSameProjectPath(projectPath, repair.projectPath)) return false;
    if (packages.length !== 1) throw new Error('请在工程恢复期间一次处理一个积木库。');
    if (this.isProjectOpening || this.isProjectTransitionInProgress(projectPath)
      || this.isLibraryMutationInProgress(projectPath) || this.application.hasActiveBlocklyBuildOrUpload(projectPath, true)) {
      throw new ProjectLifecycleError('PROJECT_OPERATION_BUSY', '请等待当前项目或积木库操作完成。');
    }
    const lease = this.acquireProjectLifecycle([projectPath], undefined, false);
    this.activeBlocklyLibraryRepair = { projectPath };
    try { return await repair.apply(action, packages[0]); }
    finally {
      this.activeBlocklyLibraryRepair = undefined;
      lease.release();
    }
  }

  async beginLibraryMutation(packages: string[], _legacySavedHashes?: Record<string, string>, removedPackages: string[] = [],
    request?: {requestId?: string; expiresAt?: number}): Promise<{ token: string }> {
    const projectPath = this.currentProjectPath;

    if (!Array.isArray(packages) || !packages.length || packages.some(spec => typeof spec !== 'string'
      || !isAilyLibraryPackageName(spec.indexOf('@', 1) < 0 ? spec : spec.slice(0, spec.indexOf('@', 1))))) {
      throw new Error('请提供有效的库包名。');
    }

    const packageName = (spec: string) => spec.indexOf('@', 1) < 0 ? spec : spec.slice(0, spec.indexOf('@', 1));

    if (!Array.isArray(removedPackages) || removedPackages.some(spec => typeof spec !== 'string'
      || !packages.map(packageName).includes(packageName(spec)))) throw new Error('待卸载库与事务包名不匹配。');

    const removedNames = removedPackages.map(packageName);

    if (!window['libraryDependencies']) throw new Error('库管理通道尚未就绪，请重新启动软件。');

    const requestId = request?.requestId;
    const now = Date.now(), deadline = Math.min(request?.expiresAt ?? Infinity, now + 300_000);
    const expired = () => Object.assign(new Error('The original library operation no longer owns this project.'), {code:'LIBRARY_OPERATION_EXPIRED'});

    if (request && (typeof requestId !== 'string' || !/^env1-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(requestId)
      || !Number.isSafeInteger(request.expiresAt) || deadline <= now || !this.claimLibraryRequest(projectPath, requestId, deadline))) throw expired();

    if (this.isLibraryMutationInProgress(projectPath) || this.application.hasActiveBlocklyBuildOrUpload(projectPath, true)) {
      throw new ProjectLifecycleError('PROJECT_OPERATION_BUSY', '请等待当前库操作或编译上传完成。');
    }

    const lease = this.acquireProjectLifecycle([projectPath], undefined, false), unchanged = this.captureCurrentProjectGuard();
    const controller = new AbortController();
    let edit: Awaited<ReturnType<NonNullable<ProjectApplicationPort['prepareBlocklyLibraryEdit']>>> | undefined;
    let historyToken: string | undefined, released = false;

    const release = () => {
      if (released) return;

      released = true;

      edit?.release();

      edit = undefined;

      lease.release();
    };

    const pending: NonNullable<ProjectService['pendingLibraryMutation']> = {projectPath, requestId, deadline, controller, release};
    this.pendingLibraryMutation = pending;

    const assertCurrent = () => {
      if (!unchanged() || this.pendingLibraryMutation !== pending || controller.signal.aborted || Date.now() >= deadline) throw expired();
    };

    let cancelPreparation!: () => void;

    const cancelled = new Promise<never>((_, reject) => {
      cancelPreparation = () => reject(expired());

      controller.signal.addEventListener('abort', cancelPreparation, { once: true });
    });

    void cancelled.catch(() => {});

    pending.timer = setTimeout(() => this.releasePendingLibraryMutation(pending), Math.max(0, deadline - Date.now()));

    try {
      // The live input fence belongs to the same request even before history returns a token.
      const editor = this.application.prepareBlocklyLibraryEdit!(projectPath, removedNames, controller.signal).then(value => {
        if (released) value.release();
        else edit = value;

        return value;
      });

      const preparedEdit = await Promise.race([editor, cancelled]);

      assertCurrent();

      if (!requestId) await this.saveLibraryChanges(projectPath);

      assertCurrent();

      const history = window['libraryDependencies'].historyBegin(projectPath, requestId
        ? { packages, requestId, expiresAt: deadline } : { packages }).then((value: {token: string}) => {
        if (released) this.discardLibraryMutationHistory(projectPath, value.token);
        else historyToken = value.token;

        return value;
      });

      const { token } = await Promise.race([history, cancelled]);

      assertCurrent();
      clearTimeout(pending.timer);

      this.pendingLibraryMutation = undefined;

      const mutation = { projectPath, token, requestId, deadline, before: preparedEdit.document, packages: packages.map(packageName), removedPackages: removedNames, edit: preparedEdit, lease };
      this.libraryMutation = mutation;
      this.libraryMutation.timer = setTimeout(() => { void this.abortLibraryMutation(token, requestId, projectPath); }, Math.max(0, deadline - Date.now()));

      return { token };
    } catch (error) {
      this.releasePendingLibraryMutation(pending);

      if (historyToken) this.discardLibraryMutationHistory(projectPath, historyToken);

      throw error;
    } finally {
      controller.signal.removeEventListener('abort', cancelPreparation);
    }
  }

  private releasePendingLibraryMutation(pending: NonNullable<ProjectService['pendingLibraryMutation']>): void {
    if (this.pendingLibraryMutation !== pending) return;

    this.pendingLibraryMutation = undefined;

    clearTimeout(pending.timer);
    pending.release();
    pending.controller.abort();
    this.libraryChangesChanged?.next();
  }

  private discardLibraryMutationHistory(projectPath: string, token: string): void {
    try { void window['libraryDependencies']?.historyDiscard(projectPath, { token })?.catch(() => {}); } catch {}
  }

  private releaseLibraryMutation(mutation: NonNullable<ProjectService['libraryMutation']>): void {
    if (this.libraryMutation !== mutation) return;

    this.libraryMutation = undefined;

    clearTimeout(mutation.timer);
    mutation.edit.release();
    mutation.lease.release();
    this.libraryChangesChanged?.next();
  }

  async abortLibraryMutation(token?: string, requestId?: string, projectPath = this.currentProjectPath): Promise<void> {
    if (typeof requestId === 'string' && /^env1-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(requestId) && projectPath) {
      this.claimLibraryRequest(projectPath, requestId, Date.now() + 300_000);

      const pending = this.pendingLibraryMutation;

      if (pending?.requestId === requestId && this.isSameProjectPath(projectPath, pending.projectPath)) this.releasePendingLibraryMutation(pending);
    }

    const mutation = this.libraryMutation;

    if (!mutation || !this.isSameProjectPath(projectPath, mutation.projectPath)
      || (requestId !== undefined ? mutation.requestId !== requestId || (token !== undefined && token !== mutation.token) : !token || mutation.token !== token)) return;

    this.releaseLibraryMutation(mutation);
    this.discardLibraryMutationHistory(mutation.projectPath, mutation.token);
  }
  async finishLibraryMutation(token: string, reconcile = false, managedEnvironment?: ManagedLibraryEnvironmentReference,
    assertOwner?: () => void): Promise<void> {
    const mutation = this.libraryMutation;

    if (!mutation || mutation.token !== token || mutation.projectPath !== this.currentProjectPath) {
      throw new Error('Library mutation expired or belongs to another project.');
    }

    try {
      const current = this.captureCurrentProjectGuard();

      const assertCurrent = () => {
        assertOwner?.();

        if (!current() || this.libraryMutation !== mutation || this.currentProjectPath !== mutation.projectPath
          || (mutation.deadline !== undefined && Date.now() >= mutation.deadline)) {
          throw new Error('Library runtime refresh no longer owns the original project mutation.');
        }
      };

      assertCurrent();

      if (managedEnvironment) {
        if (mutation.requestId && managedEnvironment.requestId !== mutation.requestId) throw new Error('The dependency result belongs to another request.');

        await readManagedLibraryEnvironment(mutation.projectPath, managedEnvironment, mutation, assertCurrent);

        // The original Main already reified and saved this exact dependency
        // environment. Refresh only the live runtime, never reify it again.
        const status = await window['libraryDependencies'].status(mutation.projectPath);

        assertCurrent();
        this.acceptLibraryStatus(mutation.projectPath, status);
      } else if (reconcile) {
        this.acceptLibraryStatus(mutation.projectPath,
          await window['libraryDependencies'].discard(mutation.projectPath, {reconcile:true,historyRestored:true}));
        await window['libraryDependencies'].prepare(mutation.projectPath);
      }
      // For a local import, bind the exact post-install tree *before* executing
      // library code. A subsequent external edit must cause a restore conflict.
      const installed = mutation.localImport ? await window['libraryDependencies'].historyCommit(mutation.projectPath, { token }) : undefined;
      assertCurrent();
      try {
        await this.ensureBlocklyLibraryRuntimeReady(mutation.projectPath, assertCurrent);
      } catch (error) {
        if (installed?.changed && (error as { code?: string })?.code === 'BLOCKLY_RUNTIME_RECOVERY_REQUIRED'
          && this.hasBlocklyRuntimeRecovery(mutation.projectPath)) {
          await this.revertFailedLibraryImport(mutation, error, assertCurrent);
        }
        throw error;
      }
      assertCurrent();

      if (managedEnvironment) await readManagedLibraryEnvironment(mutation.projectPath, managedEnvironment, mutation, assertCurrent);

      const after = await this.application.captureBlocklyLibraryDocument!();

      assertCurrent();
      const committed = installed ?? await window['libraryDependencies'].historyCommit(mutation.projectPath, { token });
      assertCurrent();

      if (committed.changed) {
        const documents = { before: mutation.before, after };

        mutation.edit.record(forward => this.restoreLibraryMutation(mutation, forward, documents));
      }
      else this.discardLibraryMutationHistory(mutation.projectPath, token);
    } catch (error) {
      // Do not change files in the generic failure path. The local import
      // rollback above is conditional on the exact committed tree.
      if (this.libraryMutation === mutation) this.discardLibraryMutationHistory(mutation.projectPath, token);

      throw error;
    } finally {
      this.releaseLibraryMutation(mutation);
    }
  }

  private async revertFailedLibraryImport(mutation: NonNullable<ProjectService['libraryMutation']>, cause: unknown,
    assertCurrent: () => void): Promise<never> {
    const { projectPath, token } = mutation;
    assertCurrent();
    try {
      // Main compares the whole dependency checkpoint, including lock files and
      // links. Never remove a directory by name or replay an install on conflict.
      const status = await window['libraryDependencies'].historyRestore(projectPath, { token, forward: false });
      assertCurrent();
      this.acceptLibraryStatus(projectPath, status);
      const result = await this.recoverBlocklyRuntimeInPlace(projectPath, undefined, 'dependencies-restored');
      assertCurrent();
      if (!result.ready || this.hasBlocklyRuntimeRecovery(projectPath)) {
        throw new Error(result.message || '原画布尚未通过恢复检查。');
      }
    } catch (error) {
      throw Object.assign(new AggregateError([cause, error], '库导入失败，自动恢复未完成。请保留当前工程并检查恢复状态。'),
        { code: 'BLOCKLY_RUNTIME_RECOVERY_REQUIRED', cause: error });
    }
    throw Object.assign(new Error(`库 ${mutation.packages.join('、')} 加载失败，已恢复原有依赖和画布。请检查库文件后重新导入。`),
      { code: 'BLOCKLY_LIBRARY_IMPORT_REVERTED', cause });
  }

  private async restoreLibraryMutation(mutation: NonNullable<ProjectService['libraryMutation']>, forward: boolean,
    documents: { before: unknown; after: unknown }): Promise<boolean> {
    if (this.currentProjectPath !== mutation.projectPath || this.libraryMutation) throw new Error('当前项目忙碌，库撤销未执行。');

    if (!this.application.confirmBlocklyLibraryRestore || !window['libraryDependencies']?.historyPreview) {
      throw new Error('库撤销确认通道尚未就绪，请重新启动软件。');
    }

    const offer = await window['libraryDependencies'].historyPreview(mutation.projectPath, { token: mutation.token, forward });

    return this.application.confirmBlocklyLibraryRestore({ ...offer, forward },
      () => this.applyLibraryMutationHistory(mutation, forward, documents));
  }

  private async applyLibraryMutationHistory(mutation: NonNullable<ProjectService['libraryMutation']>, forward: boolean,
    documents: { before: unknown; after: unknown }): Promise<void> {
    if (this.currentProjectPath !== mutation.projectPath || this.libraryMutation
      || this.application.hasActiveBlocklyBuildOrUpload(mutation.projectPath)) throw new Error('当前项目忙碌，库撤销未执行。');

    const lease = this.acquireProjectLifecycle([mutation.projectPath], undefined, false);
    const edit = await this.application.prepareBlocklyLibraryEdit!(mutation.projectPath).catch(error => { lease.release(); throw error; });

    this.libraryMutation = { ...mutation, lease, edit };

    let restored = false;

    try {
      this.acceptLibraryStatus(mutation.projectPath, await window['libraryDependencies'].historyRestore(mutation.projectPath, { token: mutation.token, forward }));

      restored = true;

      await this.getPackageJson(mutation.projectPath);
      await this.rebuildActiveBlocklyLibraryRuntime(mutation.projectPath, this.getEffectivePackageText(mutation.projectPath),
        this.getBlocklyLibraryRuntimeSignature(mutation.projectPath, this.getEffectivePackageText(mutation.projectPath)), forward ? documents.after : documents.before);
      this.markBlocklyLibraryRuntimeReady(mutation.projectPath);

      // ABS/AI edits after lib_add need not create a native Blockly event.
      // Capture the view we actually left only after successful restoration,
      // so redo returns to the full pre-undo canvas rather than install time.
      if (forward) documents.before = edit.document;
      else documents.after = edit.document;
    } catch (error) {
      if (restored) {
        try {
          this.acceptLibraryStatus(mutation.projectPath, await window['libraryDependencies'].historyRestore(mutation.projectPath,
            { token: mutation.token, forward: !forward }));

          // A failed runtime has a private recovery grant. Do not bypass it.
          if (!this.application.hasBlocklyRuntimeRecovery?.(mutation.projectPath)) {
            await this.getPackageJson(mutation.projectPath);
            await this.rebuildActiveBlocklyLibraryRuntime(mutation.projectPath, this.getEffectivePackageText(mutation.projectPath),
              this.getBlocklyLibraryRuntimeSignature(mutation.projectPath, this.getEffectivePackageText(mutation.projectPath)), edit.document);
          }
        } catch (rollback) { throw new AggregateError([error, rollback], '库撤销与恢复未完成，请保留当前项目并检查恢复状态。'); }
      }

      throw error;
    } finally { this.libraryMutation = undefined; edit.release(); lease.release(); this.libraryChangesChanged?.next(); }
  }

  private libraryHistoryNavigation?: {
    token: string; projectPath: string;
    edit: Awaited<ReturnType<NonNullable<ProjectApplicationPort['prepareBlocklyLibraryEdit']>>>;
    lease: ProjectLifecycleLease; files: Record<string, string | null>; packageText: string;
    timer: ReturnType<typeof setTimeout>;
  };

  /** AI history of dependency files keeps the current (possibly dirty) canvas
   * mounted. Ordinary code/history restoration still uses its ABS conflict gate. */
  async beginLibraryHistoryNavigation(changedPaths: string[]): Promise<{ token: string }> {
    if (!Array.isArray(changedPaths) || !changedPaths.includes('package.json')
      || changedPaths.some(file => !['package.json', 'package-lock.json', '.npmrc', 'npm-shrinkwrap.json', 'yarn.lock'].includes(file))) {
      throw new Error('库历史仅允许恢复依赖文件。');
    }

    const projectPath = this.currentProjectPath;

    if (this.isLibraryMutationInProgress(projectPath)
      || this.application.hasActiveBlocklyBuildOrUpload(projectPath, true)) throw new Error('当前项目忙碌，库撤销未执行。');

    const lease = this.acquireProjectLifecycle([projectPath], undefined, false);
    let edit: Awaited<ReturnType<NonNullable<ProjectApplicationPort['prepareBlocklyLibraryEdit']>>> | undefined;

    try {
      edit = await this.application.prepareBlocklyLibraryEdit!(projectPath);

      const status = await window['libraryDependencies'].status(projectPath);

      if (status.dirty || status.busy) throw new Error('请先处理待完成的库依赖变更。');

      const read = (file: string) => window['fs'].existsSync(`${projectPath}/${file}`)
        ? window['fs'].readFileSync(`${projectPath}/${file}`, 'utf8') : null;

      const token = crypto.randomUUID();

      this.libraryHistoryNavigation = { token, projectPath, edit, lease,
        files: Object.fromEntries(['project.abi', 'project.abs', 'project.abs.map.json'].map(file => [file, read(file)])),
        packageText: read('package.json')!, timer: setTimeout(() => this.releaseLibraryHistoryNavigation(token), 300_000) };

      return { token };
    } catch (error) { edit?.release(); lease.release(); throw error; }
  }

  ownsLibraryHistoryNavigation(token: string, projectPath: string): boolean {
    const operation = this.libraryHistoryNavigation;

    return !!operation && operation.token === token && this.isSameProjectPath(operation.projectPath, projectPath);
  }

  async synchronizeLibraryHistoryNavigation(token: string, changedPaths: string[]): Promise<void> {
    const operation = this.libraryHistoryNavigation;

    if (!operation || operation.token !== token || operation.projectPath !== this.currentProjectPath) throw new Error('库历史恢复已过期。');
    if (!Array.isArray(changedPaths) || changedPaths.some(file => !['package.json', 'package-lock.json', '.npmrc', 'npm-shrinkwrap.json', 'yarn.lock'].includes(file))) throw new Error('库历史包含其他项目文件，恢复未继续。');

    const path = operation.projectPath, fs = window['fs'];

    for (const [file, before] of Object.entries(operation.files)) {
      const current = fs.existsSync(`${path}/${file}`) ? fs.readFileSync(`${path}/${file}`, 'utf8') : null;

      if (current !== before) throw new Error('库历史恢复期间画布文件发生变化。');
    }

    const manifest = JSON.parse(fs.readFileSync(`${path}/package.json`, 'utf8'));
    const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'ailyLocalLibrarySources'];

    const metadata = (data: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.entries(data)
      .filter(([field]) => !dependencyFields.includes(field)).sort(([a], [b]) => a.localeCompare(b))));

    if (metadata(manifest) !== metadata(JSON.parse(operation.packageText))) throw new Error('所选历史还修改了项目设置，请先处理未保存的画布。');

    const dependencies = Object.assign({}, ...dependencyFields.slice(0, 4).map(field => manifest[field]));

    if (operation.edit.usedLibraries?.some(name => !dependencies[name])) {
      throw Object.assign(new Error('当前积木仍在使用历史操作将移除的库，请先删除或替换这些积木。'), { code: 'LIBRARY_IN_USE' });
    }

    this.acceptLibraryStatus(path, await window['libraryDependencies'].discard(path, { reconcile: true, historyRestored: true }));
    await window['libraryDependencies'].prepare(path);
    await this.ensureBlocklyLibraryRuntimeReady(path);
  }

  releaseLibraryHistoryNavigation(token: string): void {
    const operation = this.libraryHistoryNavigation;

    if (!operation || operation.token !== token) return;

    this.libraryHistoryNavigation = undefined;

    clearTimeout(operation.timer);
    operation.edit.release(); operation.lease.release(); this.libraryChangesChanged?.next();
  }

  async changeLibraries(action: 'install' | 'remove', packages: string[], localSources?: Record<string, string>): Promise<void> {
    const projectPath = this.currentProjectPath;
    const registry = this.configService.getNpmRegistryForProject(this.currentPackageData);
    const options = { installLinks: false, ...(registry ? { [AILY_LINUX_NPM_SCOPE + ':registry']: registry } : {}) };

    // Coder's editor session retains its own persistence contract.
    if (this.getProjectMode(projectPath) === 'coder') {
      this.acceptLibraryStatus(projectPath, await window['libraryDependencies'].mutate(projectPath, { action, packages, options, localSources }));

      return;
    }

    const { token } = await this.beginLibraryMutation(packages, undefined, action === 'remove' ? packages : []);
    if (this.libraryMutation?.token === token && action === 'install' && localSources && Object.keys(localSources).length) {
      this.libraryMutation.localImport = true;
    }
    try {
      this.acceptLibraryStatus(projectPath, await window['libraryDependencies'].mutate(projectPath, { action, packages, options, localSources }));
      await this.finishLibraryMutation(token);
    } catch (error) { await this.abortLibraryMutation(token); throw error; }
  }

  async saveLibraryChanges(projectPath = this.currentProjectPath): Promise<void> {
    if (!projectPath || !window['libraryDependencies']) return;
    this.assertActiveProjectDirectory(projectPath);
    this.acceptLibraryStatus(projectPath, await window['libraryDependencies'].save(projectPath));
    this.libraryChangesChanged?.next();
  }

  async discardLibraryChanges(projectPath = this.currentProjectPath, reconcile = false, historyRestored = false,
    allowInstallFailure = false): Promise<string | undefined> {
    if (!projectPath || !window['libraryDependencies']) return;
    if (projectPath === this.currentProjectPath && !this.projectDirectoryMatches(projectPath, this.activeProjectDirectory)) return;

    const restoreCoderSources = !reconcile && this.hasCachedLibraryChanges(projectPath)
      && this.getProjectMode(projectPath) === 'coder';

    const status = await window['libraryDependencies'].discard(projectPath, {
      reconcile, historyRestored, ...(allowInstallFailure ? { allowInstallFailure } : {}),
    });

    this.acceptLibraryStatus(projectPath, status);

    if (restoreCoderSources) await this.application.materializeCoderProjectLibraries(projectPath);

    this.libraryChangesChanged?.next();

    return status.installError;
  }

  /** Native quit has already been confirmed. It never rebuilds a departing editor. */
  async discardLibraryChangesBeforeQuit(): Promise<void> {
    const errors: unknown[] = [];

    for (const path of new Set([this.currentProjectPath, ...this.coderProjects.map(project => project.path)].filter(Boolean))) {
      try { await this.discardLibraryChanges(path); }
      catch (error) {
        // Still restore other open projects when one manifest is unavailable.
        errors.push(error);
      }
    }

    if (errors.length) throw new AggregateError(errors, '退出时部分项目的库依赖未能恢复');
  }

  /** Retire the complete editor session before changing the dependency tree it
   * owns. A refused navigation must leave both the canvas and libraries intact. */
  private async retireBlocklyEditor(projectPath: string): Promise<boolean> {
    if (!projectPath || !this.isSameProjectPath(projectPath, this.currentProjectPath)
      || !this.router.url.startsWith('/main/blockly-editor')) return true;

    const navigated = await this.router.navigate(['/main/guide'], { replaceUrl: true });

    if (!navigated || this.router.url.startsWith('/main/blockly-editor')) return false;

    // The old workspace is gone. Invalidate readiness without starting a load
    // transaction while its dependencies and native resources are being released.
    this.loadingBlocklyProjectPath = '';
    this.loadedBlocklyProjectPath = '';
    this.blocklyProjectLoadFailure = null;

    this.stateSubject.next('closing');

    return true;
  }

  private async discardDepartingBlocklyProject(projectPath: string, reconcile = false, recovery?: 'discard' | 'reload'): Promise<boolean> {
    // Startup can remember a project path on the guide before any editor is mounted.
    // It has no departing canvas or session changes to discard.
    if (this.router.url.startsWith('/main/guide') && !this.loadedBlocklyProjectPath && !this.loadingBlocklyProjectPath) return true;
    if (projectPath === this.currentProjectPath && !this.projectDirectoryMatches(projectPath, this.activeProjectDirectory))
      return this.retireBlocklyEditor(projectPath);

    const discard = recovery && await this.application.prepareBlocklyRecoveryDiscard?.(projectPath, recovery);

    try {
      if (!(await this.retireBlocklyEditor(projectPath))) return false;

      await discard?.commit();

      if (!discard?.preserveRecovery) await this.discardLibraryChanges(projectPath, reconcile);

      return true;
    } catch (error) {
      // Keep the main-process edit session for a subsequent close/reopen retry.
      // The retired canvas must never be revived against a partially restored tree.
      const detail = `项目库依赖恢复失败，请重试关闭或重新打开项目：${error instanceof Error ? error.message : String(error)}`;

      this.markBlocklyProjectLoadFailed(projectPath, detail);
      this.message.error(detail);

      return false;
    } finally { discard?.dispose(); }
  }

  /** Each open iframe and executor keeps a stable project context across tab changes. */
  getCoderProjectContext(path: string): ProjectService {
    const key = this.normalizeProjectPath(path);
    const existing = this.coderProjectContexts.get(key);

    if (existing) return existing;
    if (this.getProjectMode(path) !== 'coder') throw new Error('请选择 Coder 工程文件夹');

    // Initialize before cloning so every Coder context shares the path-scoped registry.
    void this.dependencyLifecycle;

    // 克隆的 Coder 工程上下文共享后端标记，统一识别设置切换后失效的依赖会话。
    this.dependencyBackendKeys ??= new WeakMap();
    this.boardCompileBackends ??= new Map();
    this.localBuildOperations ??= new Map();

    const context: ProjectService = Object.assign(Object.create(ProjectService.prototype), this);

    Object.assign(context, {
      isCoderProjectContext: true,
      activeProjectDirectory: this.coderDirectories?.get(key),
      boardMenuSnapshots: undefined,
      disposeLibraryChanges: undefined,
      currentProjectPathSubject: new BehaviorSubject(path),
      currentPackageData: JSON.parse(this.electronService.readFile(window['path'].join(path, 'package.json'))),
      currentBoardConfig: undefined,
      currentBoardMenuConfig: [],
      currentBoardMenuI18nDir: '',
      currentBoardPinConfig: { board: null, variant: null, variant_h: null },
      stateSubject: new BehaviorSubject('loaded'),
      boardChangeSubject: new Subject<void>(),
      boardConfigUpdatedSubject: new Subject<any>(),
      projectOpeningChangedSubject: new Subject<void>(),
      cloudBoardHydratedSubject: new Subject<any>(),
      cloudBoardProjectionRequest: undefined,
      projectOpenTask: null,
    });

    context.currentProjectPath$ = context.currentProjectPathSubject.asObservable();
    context.projectOpeningChanged$ = context.projectOpeningChangedSubject.asObservable();
    context.projectOpen = this.projectOpen.bind(this);
    context.beginCoderOperation = this.beginCoderOperation.bind(this);

    context.syncCurrentBoardConfig = async (session?: ProjectDependencySession) => {
      try {
        if (session) context.assertProjectDependencySession(session);

        const board = await context.resolveBoardConfigForRuntime(undefined, null);

        await context.loadBoardMenuConfig();

        if (session) context.assertProjectDependencySession(session);

        context.currentBoardConfig = board;

        context.boardConfigUpdatedSubject.next(context.currentBoardConfig);

        if (context.isCloudBuild()) void context.hydrateCloudBoardAfterOpen(board, () => {
          if (session) context.assertProjectDependencySession(session);
        });

        return true;
      } catch (error) {
        if (session) context.assertProjectDependencySession(session);

        context.currentBoardConfig = null;
        context.currentBoardMenuConfig = [];
        context.currentBoardMenuI18nDir = '';

        context.boardConfigUpdatedSubject.next(null);

        return false;
      }
    };

    const project = path;

    context.stateSubject.subscribe(() => {
      if (this.isSameProjectPath(this.currentProjectPath, project)) this.publishCoderProjectContext(context);
    });

    context.boardConfigUpdatedSubject.subscribe(() => {
      if (this.isSameProjectPath(this.currentProjectPath, project)) {
        this.publishCoderProjectContext(context);
        this.boardConfigUpdatedSubject.next(context.currentBoardConfig);
      }
    });

    this.coderProjectContexts.set(key, context);

    return context;
  }

  private publishCoderProjectContext(context: ProjectService): void {
    this.currentPackageData = context.currentPackageData;
    this.currentBoardConfig = context.currentBoardConfig;
    this.currentBoardPinConfig = context.currentBoardPinConfig;
    this.currentBoardMenuConfig = context.currentBoardMenuConfig;
    this.currentBoardMenuI18nDir = context.currentBoardMenuI18nDir;
    window['boardConfig'] = context.currentBoardConfig;

    this.stateSubject.next(context.stateSubject.value);
  }

  beginCoderOperation(kind: CoderProjectOperation['kind'], projectPath = this.currentProjectPath): () => void {
    if (!this.isAilyCodeProject(projectPath)) return () => {};

    const id = Symbol(kind);

    this.coderOperations.set(id, { kind, projectPath });
    this.publishCoderOperations();

    return () => {
      this.coderOperations.delete(id);
      this.publishCoderOperations();
    };
  }

  private publishCoderOperations(): void {
    const operations = new Map<string, CoderProjectOperation>();

    for (const operation of this.coderOperations.values()) operations.set(this.normalizeProjectPath(operation.projectPath), operation);

    this.coderOperationsSubject.next(operations);
    this.coderOperationSubject.next(operations.get(this.normalizeProjectPath(this.currentProjectPath)) || null);
  }

  getCoderOperation(path: string): CoderProjectOperation | null {
    return this.coderOperationsSubject.value.get(this.normalizeProjectPath(path)) || null;
  }

  private readonly coderProjectsSubject = new BehaviorSubject<readonly CoderProjectTab[]>([]);
  readonly coderProjects$ = this.coderProjectsSubject.asObservable();
  private readonly coderWorkspaceSubject = new BehaviorSubject<CoderWorkspaceContext | null>(null);
  readonly coderWorkspace$ = this.coderWorkspaceSubject.asObservable();

  get coderProjects(): readonly CoderProjectTab[] {
    return this.coderProjectsSubject.value;
  }

  get coderWorkspace(): CoderWorkspaceContext | null {
    return this.coderWorkspaceSubject.value;
  }

  private appendCoderTab(path: string, attachment?: ProjectStorageAttachment): void {
    const original = attachment ?? window['fs']?.captureProjectAttachment?.(path);
    if (original) (this.coderDirectories ??= new Map()).set(this.normalizeProjectPath(path), original);
    this.coderProjectsSubject.next([...this.coderProjects, this.coderProjectTab(path)]);
  }

  private registerCoderProject(path: string, explicitlyAdded = false, attachment?: ProjectStorageAttachment): void {
    if (!this.coderProjects.some(folder => this.isSameProjectPath(folder.path, path))) {
      this.appendCoderTab(path, attachment);
      this.publishCoderProjects();
    }
    if (!this.isCoderProjectContext) this.associateCoderProject(path, explicitlyAdded);
  }

  /** Open projects become host tabs. Each editor iframe receives only its own project root. */
  async addCoderProject(candidate: string): Promise<void> {
    if (this.getProjectMode(this.currentProjectPath) !== 'coder') throw new Error('请先打开 Coder 工程');

    const path = window['path'].resolve(candidate);

    if (!window['fs'].isDirectory(path)) throw new Error(`文件夹不存在: ${path}`);
    if (this.getProjectMode(path) !== 'coder') throw new Error('请选择 Coder 工程文件夹');
    if (this.coderProjects.some(folder => this.isSameProjectPath(folder.path, path))) {
      if (!this.isSameProjectPath(this.currentProjectPath, path)
        && !this.coderWorkspace?.projects.some(project => this.isSameProjectPath(project.path, path))) {
        this.associateCoderProject(path, true);
      }
      return;
    }
    let attachment: ProjectStorageAttachment | undefined;
    if (window['projectLock']) {
      const result = await window['projectLock'].tryAcquire(path, { auxiliary: true });

      if (!result.ok) throw new Error(`工程已被其他窗口占用: ${path}`);
      attachment = result.attachment;
      if (attachment) this.backfillProjectCloudIgnore(path, attachment);
    }
    this.registerCoderProject(path, true, attachment);
    await this.restoreCoderWorkspaceTabs(path);
  }

  private publishCoderProjects(): void {
    window['ipcRenderer']?.send?.('cli-bridge:coder-projects', this.coderProjects.map(project => project.path));
  }

  private coderProjectTab(path: string): CoderProjectTab {
    return { path, name: path.replace(/\\/g, '/').split('/').filter(Boolean).pop() || path };
  }

  private storedCoderWorkspaces(): CoderWorkspaceContext[] {
    const value = this.configService?.data?.coderWorkspaceGroups;

    if (!Array.isArray(value)) return [];

    return value.flatMap((candidate: unknown) => {
      if (!candidate || typeof candidate !== 'object') return [];

      const group = candidate as Partial<CoderWorkspaceContext>;

      const projects = Array.isArray(group.projects)
        ? group.projects.flatMap(project => typeof project?.path === 'string' && project.path
          ? [this.coderProjectTab(project.path)]
          : [])
        : [];

      if (typeof group.id !== 'string' || typeof group.root !== 'string' || projects.length < 2) return [];

      return [{
        id: group.id,
        root: group.root,
        name: typeof group.name === 'string' && group.name ? group.name : `${this.coderProjectTab(group.root).name} 工作区`,
        projects,
        activeProject: group.root,
      }];
    });
  }

  private storedCoderWorkspaceFor(path: string): CoderWorkspaceContext | null {
    return this.storedCoderWorkspaces().find(group =>
      group.projects.some(project => this.isSameProjectPath(project.path, path))) || null;
  }

  private associateCoderProject(path: string, explicitlyAdded: boolean): void {
    const current = this.currentProjectPath;
    const workspaces = this.storedCoderWorkspaces();
    const groupFor = (project: string) => workspaces.find(group =>
      group.projects.some(member => this.isSameProjectPath(member.path, project)));
    const currentGroup = groupFor(current);
    const candidateGroup = groupFor(path);
    const containsIndependentCopy = (project: string, group?: CoderWorkspaceContext) =>
      this.isIndependentCoderCopy(project) || !!group?.projects.some(member => this.isIndependentCoderCopy(member.path));
    const isolatedWorkspace = containsIndependentCopy(current, currentGroup) || containsIndependentCopy(path, candidateGroup);
    if (isolatedWorkspace && !explicitlyAdded) {
      this.publishCoderWorkspaceContext();
      return;
    }
    const currentStartsGroup = Boolean(
      current &&
      !currentGroup &&
      !this.isSameProjectPath(current, path) &&
      this.getProjectMode(current) === 'coder'
    );

    // Keep the current workspace identity stable so its active/legacy session
    // remains addressable when another persisted group is merged into it.
    const existing = currentGroup || candidateGroup;

    const shouldCreate = existing || (
      current &&
      !this.isSameProjectPath(current, path) &&
      this.getProjectMode(current) === 'coder'
    );

    if (!shouldCreate) {
      this.publishCoderWorkspaceContext();

      return;
    }

    const root = currentGroup?.root || (currentStartsGroup ? current : candidateGroup?.root || current);
    // A marked copy can join the selected workspace through Add Project.
    // Retained tabs from other workspaces stay outside that explicit choice.
    const retainedTabs = isolatedWorkspace ? [] : this.coderProjects.filter(project =>
      !containsIndependentCopy(project.path, groupFor(project.path)));
    const candidates = [
      this.coderProjectTab(root),
      ...(currentGroup?.projects || []),
      ...(candidateGroup?.projects || []),
      ...(existing?.projects || []),
      ...retainedTabs,
      this.coderProjectTab(path),
    ];

    const projects: CoderProjectTab[] = [];

    for (const project of candidates) {
      if (!projects.some(item => this.isSameProjectPath(item.path, project.path))) projects.push(this.coderProjectTab(project.path));
    }

    if (projects.length < 2) {
      this.publishCoderWorkspaceContext();

      return;
    }

    const inheritedIdentity = currentStartsGroup ? null : existing;

    const group: CoderWorkspaceContext = {
      id: inheritedIdentity?.id || `coder-workspace:${encodeURIComponent(this.normalizeProjectPath(root))}`,
      root,
      name: inheritedIdentity?.name || `${this.coderProjectTab(root).name} 工作区`,
      projects,
      activeProject: this.currentProjectPath || path,
    };

    const mergedProjectPaths = new Set(projects.map(project => this.normalizeProjectPath(project.path)));
    const groups = workspaces.filter(candidate =>
      candidate.id !== group.id &&
      !candidate.projects.some(project => mergedProjectPaths.has(this.normalizeProjectPath(project.path))));

    this.configService.data.coderWorkspaceGroups = [...groups, group];

    this.configService.save();
    this.persistCoderWorkspaceRecent(group);
    this.publishCoderWorkspaceContext(group);
  }

  private isIndependentCoderCopy(path: string): boolean {
    if (!path) return false;
    try { return window['fs']?.isIndependentCoderCopy?.(path) === true; }
    catch { return false; }
  }

  private clearPriorCoderWorkspaceMembership(path: string): void {
    const group = this.storedCoderWorkspaceFor(path);
    if (group) this.detachCoderProjectFromWorkspace(group, path);
  }

  private persistCoderWorkspaceRecent(group: CoderWorkspaceContext): void {
    const memberPaths = new Set(group.projects.map(project => this.normalizeProjectPath(project.path)));

    const recents = this.collapseCoderWorkspaceRecents(
      this.configService.data?.recentlyProjects || [],
    ).filter((project: RecentProject) =>
      !memberPaths.has(this.normalizeProjectPath(project.path)));

    this.configService.data.recentlyProjects = addRecentProject(recents, this.coderWorkspaceRecent(group));
    this.recentProjectsCache = null;

    this.configService.save();
  }

  private coderWorkspaceRecent(group: CoderWorkspaceContext): RecentProject {
    return {
      name: this.coderProjectTab(group.root).name,
      nickname: `${group.name} (${group.projects.length} 个工程)`,
      path: group.root,
      coderWorkspaceId: group.id,
      coderProjects: group.projects.map(project => ({ ...project })),
    };
  }

  /**
   * Async Coder iframe loads may write a plain member recent after the host has
   * already persisted its workspace group. Collapse those late writes back to
   * one workspace entry while preserving the newest member's list position.
   */
  private collapseCoderWorkspaceRecents(source: readonly RecentProject[]): RecentProject[] {
    let recents = [...source];

    for (const group of this.storedCoderWorkspaces()) {
      const memberPaths = new Set(group.projects.map(project => this.normalizeProjectPath(project.path)));

      const indexes = recents.flatMap((project, index) =>
        project.coderWorkspaceId === group.id || memberPaths.has(this.normalizeProjectPath(project.path))
          ? [index]
          : []);

      if (indexes.length === 0) continue;

      const insertAt = Math.min(...indexes);

      recents = recents.filter(project =>
        project.coderWorkspaceId !== group.id &&
        !memberPaths.has(this.normalizeProjectPath(project.path)));

      recents.splice(insertAt, 0, this.coderWorkspaceRecent(group));
    }

    return recents;
  }

  private recentProjectListsEqual(left: readonly RecentProject[], right: readonly RecentProject[]): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  private persistIndependentCoderProjects(
    projects: readonly CoderProjectTab[],
    workspaceId?: string,
  ): void {
    const memberPaths = new Set(projects.map(project => this.normalizeProjectPath(project.path)));

    let recents = this.collapseCoderWorkspaceRecents(
      this.configService.data?.recentlyProjects || [],
    ).filter((project: RecentProject) =>
      project.coderWorkspaceId !== workspaceId &&
      !memberPaths.has(this.normalizeProjectPath(project.path)));

    for (const project of [...projects].reverse()) {
      recents = addRecentProject(recents, {
        name: project.name || this.coderProjectTab(project.path).name,
        path: project.path,
      });
    }

    this.configService.data.recentlyProjects = recents;
    this.recentProjectsCache = null;

    this.configService.save();
  }

  /** Dissolve only the host-side workspace group. Existing AI session associations are append-only and remain intact. */
  unmergeCoderWorkspace(data: { workspaceId?: string; path?: string }): boolean {
    const workspaceId = String(data?.workspaceId || '').trim();
    const projectPath = String(data?.path || '').trim();

    const group = this.storedCoderWorkspaces().find(candidate =>
      (workspaceId && candidate.id === workspaceId) ||
      (projectPath && candidate.projects.some(project => this.isSameProjectPath(project.path, projectPath))));

    if (!group) return false;

    this.configService.data.coderWorkspaceGroups = this.storedCoderWorkspaces()
      .filter(candidate => candidate.id !== group.id);

    this.persistIndependentCoderProjects(group.projects, group.id);
    this.publishCoderWorkspaceContext();

    return true;
  }

  private detachCoderProjectFromWorkspace(group: CoderWorkspaceContext, path: string): void {
    const removed = group.projects.find(project => this.isSameProjectPath(project.path, path));

    if (!removed) return;

    const remaining = group.projects.filter(project => !this.isSameProjectPath(project.path, path));
    const otherGroups = this.storedCoderWorkspaces().filter(candidate => candidate.id !== group.id);

    this.configService.data.coderWorkspaceGroups = otherGroups;

    if (remaining.length < 2) {
      this.persistIndependentCoderProjects([...remaining, removed], group.id);
      this.publishCoderWorkspaceContext();

      return;
    }

    const root = remaining.some(project => this.isSameProjectPath(project.path, group.root))
      ? group.root
      : remaining[0].path;

    const updated: CoderWorkspaceContext = {
      ...group,
      root,
      name: this.isSameProjectPath(root, group.root)
        ? group.name
        : `${this.coderProjectTab(root).name} 工作区`,
      projects: remaining.map(project => ({ ...project })),
      activeProject: this.currentProjectPath,
    };

    this.configService.data.coderWorkspaceGroups = [...otherGroups, updated];

    this.persistIndependentCoderProjects([removed], group.id);
    this.persistCoderWorkspaceRecent(updated);
    this.publishCoderWorkspaceContext(updated);
  }

  private publishCoderWorkspaceContext(group = this.storedCoderWorkspaceFor(this.currentProjectPath)): void {
    if (!group || !this.currentProjectPath) {
      this.coderWorkspaceSubject?.next(null);

      return;
    }

    this.coderWorkspaceSubject?.next({
      ...group,
      projects: group.projects.map(project => ({ ...project })),
      activeProject: this.currentProjectPath,
    });
  }

  private async restoreCoderWorkspaceTabs(projectPath: string): Promise<void> {
    const group = this.storedCoderWorkspaceFor(projectPath);

    if (!group) return;

    for (const project of group.projects) {
      if (this.isSameProjectPath(project.path, projectPath)) continue;
      if (this.coderProjects.some(open => this.isSameProjectPath(open.path, project.path))) continue;
      if (!window['fs'].isDirectory(project.path) || this.getProjectMode(project.path) !== 'coder') continue;
      let attachment: ProjectStorageAttachment | undefined;
      if (window['projectLock']) {
        const lock = await window['projectLock'].tryAcquire(project.path, { auxiliary: true });

        if (!lock.ok) continue;
        attachment = lock.attachment;
        if (attachment) this.backfillProjectCloudIgnore(project.path, attachment);
      }
      this.appendCoderTab(project.path, attachment);
    }

    this.publishCoderProjects();
  }

  async removeCoderProject(path: string): Promise<void> {
    if (this.getCoderOperation(path)) throw new Error('工程正在编译或上传');
    if (this.isSameProjectPath(path, this.currentProjectPath)) throw new Error('请先切换到另一个 Coder 工程，再移除此工程');

    const folder = this.coderProjects.find(item => this.isSameProjectPath(item.path, path));

    if (!folder) return;

    // A previous unconfirmed stop must remain retryable from this close entry.
    if (this.application.hasActiveProjectMutation(path)) throw new ProjectLifecycleError('PROJECT_OPERATION_BUSY', '项目正在写入，请等待完成后关闭。');

    const lease = this.projectLifecycle.acquire([path]);

    try {
      await this.stopProjectCommands(folder.path);

      const group = this.storedCoderWorkspaceFor(folder.path);

      await window['projectLock']?.release(folder.path);
      this.coderProjectsSubject.next(this.coderProjects.filter(item => item !== folder));
      this.coderProjectContexts.delete(this.normalizeProjectPath(path));
      this.coderDirectories?.delete(this.normalizeProjectPath(path));
      this.publishCoderProjects();

      if (group) this.detachCoderProjectFromWorkspace(group, folder.path);
      else this.publishCoderWorkspaceContext();
    } finally { lease.release(); }
  }

  private projectActivationSubject = new Subject<ProjectActivationEvent>();

  projectActivation$ = this.projectActivationSubject.asObservable();

  private projectOpeningChangedSubject = new Subject<void>();
  projectOpeningChanged$ = this.projectOpeningChangedSubject.asObservable();

  private projectOpenTask: { path: string; paths: string[]; promise: Promise<boolean>; lease: ProjectLifecycleLease;
    startupRestore?: string; startupPreparation?: AbortController; navigation?: ProjectNavigationTransition } | null = null;
  private activeProjectViewReservation?: ProjectViewReservation;
  private activeProjectDirectory?: ProjectStorageAttachment;
  private projectNavigationIntentRevision = 0;
  private coderSaveClosePending = false;
  private closedRestartSession?: { project: string; sessionId: string };
  private readonly projectLifecycle = new ProjectLifecycleGate();
  private dependencyLifecycleState?: ProjectDependencyLifecycle;
  private projectCommandStopCloud?: WeakMap<ProjectDependencySession, Promise<void>>;
  private projectCommandStopObservation?: WeakMap<ProjectDependencySession, Promise<boolean>>;
  private boardSwitchLifecycle: { projectPath: string; token: symbol } | null = null;
  private boardSwitchNotice?: { projectPath: string; messageId: string };
  private loadingBlocklyProjectPath = '';
  private blocklyLoadProgress?: { at: number };
  private loadedBlocklyProjectPath = '';
  private blocklyProjectLoadFailure: { path: string; error: string; code?: string; blocklyProjectLoadNotice?: boolean } | null = null;
  private blocklyLibraryRuntimeRebuildTask: {
    path: string;
    runtimeSignature: string;
    promise: Promise<boolean>;
  } | null = null;

  private blocklyLibraryRuntimeSignatures = new Map<string, string>();

  private recentProjectsCache: {
    source: RecentProject[];
    groups: unknown;
    mode: ProjectMode;
    time: number;

    projects: RecentProject[];
  } | null = null;

  currentPackageData: ProjectPackageData = {
    // 产品名称由界面显示，不作为空项目的项目名。
    name: '',
  };

  projectRootPath: string;
  private projectRootPathInitPromise: Promise<void> | null = null;
  private projectRootPathSettingListenerRegistered = false;

  // 当前项目路径的 getter 和 setter
  get currentProjectPath(): string {
    return this.currentProjectPathSubject.value;
  }

  set currentProjectPath(path: string) {
    this.setActiveProjectPath(path, path === this.currentProjectPath ? this.activeProjectDirectory : undefined);
  }

  private setActiveProjectPath(path: string, attachment?: ProjectStorageAttachment): void {
    this.activeProjectDirectory = attachment;

    if (this.boardSwitchNotice && (this.boardSwitchNotice.projectPath !== path || !this.boardSwitchLifecycle)) {
      this.clearBoardSwitchMessage();

      this.boardSwitchNotice = undefined;
    }

    if (path && this.getProjectMode(path) === 'coder') {
      this.registerCoderProject(path, false, attachment);
      this.activeProjectDirectory = this.coderDirectories?.get(this.normalizeProjectPath(path)) ?? attachment;
    }

    if (this.recoveredCreateSession && !this.isSameProjectPath(path, this.recoveredCreateSession.project)) {
      this.recoveredCreateSession = undefined;
    }

    this.viewRevision += 1;

    this.currentProjectPathSubject.next(path);

    if (!this.isCoderProjectContext) this.publishCoderWorkspaceContext();
    if (!this.isCoderProjectContext) this.publishCoderOperations();
  }

  get projectViewRevision(): number {
    return this.viewRevision;
  }

  get closedRestartSessionHint(): { project: string; sessionId: string } | undefined {
    return this.currentProjectPath ? undefined : this.closedRestartSession;
  }

  getRecoveredCreateSessionId(project: string): string | undefined {
    const binding = this.recoveredCreateSession;

    return binding && this.isSameProjectPath(project, binding.project) && this.isSameProjectPath(project, this.currentProjectPath)
      ? binding.sessionId : undefined;
  }

  private clearRecoveredCreateSessionId(project: string, sessionId: string): void {
    if (sessionId && this.getRecoveredCreateSessionId(project) === sessionId) this.recoveredCreateSession = undefined;
  }

  get isProjectOpening(): boolean {
    return !!this.projectOpenTask || this.stateSubject.value === 'loading';
  }

  beginBlocklyProjectLoad(projectPath: string): void {
    if (
      this.stateSubject.value === 'loading'
      && this.isSameProjectPath(projectPath, this.loadingBlocklyProjectPath)
    ) {
      return;
    }

    this.loadingBlocklyProjectPath = projectPath;
    this.blocklyLoadProgress = { at: Date.now() };
    this.loadedBlocklyProjectPath = '';
    this.blocklyProjectLoadFailure = null;

    this.stateSubject.next('loading');
  }

  /** Called only at real loader checkpoints, after the edit and project leases pass. */
  markBlocklyLoadProgress(projectPath: string): void {
    if (this.blocklyLoadProgress && this.loadingBlocklyProjectPath === projectPath) {
      this.blocklyLoadProgress.at = Date.now();
    }
  }

  markBlocklyProjectLoaded(projectPath: string): void {
    if (!this.isSameProjectPath(projectPath, this.currentProjectPath)
      || this.dependencyLifecycleState?.get(projectPath)?.signal.aborted) {
      return;
    }

    this.loadingBlocklyProjectPath = '';
    this.loadedBlocklyProjectPath = projectPath;
    this.blocklyProjectLoadFailure = null;

    this.stateSubject.next('loaded');
  }

  markBlocklyProjectLoadFailed(projectPath: string, error: string, code?: string, blocklyProjectLoadNotice = false): void {
    if ((!this.isSameProjectPath(projectPath, this.currentProjectPath)
      && !this.isSameProjectPath(projectPath, this.loadingBlocklyProjectPath))
      || this.dependencyLifecycleState?.get(projectPath)?.signal.aborted) return;

    if (this.isSameProjectPath(projectPath, this.loadingBlocklyProjectPath)) {
      this.loadingBlocklyProjectPath = '';
    }

    this.loadedBlocklyProjectPath = '';

    this.blocklyProjectLoadFailure = {
      path: projectPath,
      error: String(error || '未知项目加载错误'),
      code,
      ...(blocklyProjectLoadNotice ? { blocklyProjectLoadNotice } : {}),
    };

    this.stateSubject.next('error');
  }

  getBlocklyProjectLoadStatus(projectPath = this.currentProjectPath): BlocklyProjectLoadStatus {
    const failure = this.blocklyProjectLoadFailure;
    const sameCurrentProject = this.isSameProjectPath(projectPath, this.currentProjectPath);

    const ready = sameCurrentProject
      && this.isSameProjectPath(projectPath, this.loadedBlocklyProjectPath)
      && !failure
      && projectDataRuntime.isConfigured();

    const error = failure && this.isSameProjectPath(projectPath, failure.path)
      ? failure.error
      : undefined;

    return {
      project: projectPath,
      state: this.stateSubject.value,
      ready,
      ...(error ? { error } : {}),
    };
  }

  /** 当前工程是否为 Coder（package.json.type === "coder"）。 */
  isAilyCodeProject(projectPath = this.currentProjectPath): boolean {
    if (!projectPath) {
      return false;
    }

    const packagePath = window['path'].join(projectPath, 'package.json');

    if (!window['path'].isExists(packagePath)) {
      return false;
    }

    try {
      return isCoderProjectPackage(JSON.parse(window['fs'].readFileSync(packagePath, 'utf8')));
    } catch {
      return false;
    }
  }

  /** 将主板版本规范化为 package.json 可用的依赖范围。 */
  private normalizeAilyCodeBoardDepRange(versionSpec: string): string {
    const v = String(versionSpec ?? '').trim();

    if (!v) {
      return '*';
    }

    if (/^[\^~]|^>=|^<=|^>|^</.test(v) || v === '*' || v === 'latest') {
      return v;
    }

    return `^${v}`;
  }

  /**
   * 切换后保留用户库；仅移除项目来源记录确认且用户未改版本的模板依赖。
   */
  private filterAilyCodeUserPreservedDeps(
    deps: Record<string, string> | undefined,
    previousTemplateDeps: Record<string, string> = {},
  ): Record<string, string> {
    return Object.fromEntries(
      Object.entries(deps || {}).filter(([key, version]) => {
        if (isAilyBoardPackageName(key) || key.startsWith('@aily-project/coder-')) {
          return false;
        }

        if (isAilyCoreLibraryPackageName(key)) {
          return false;
        }

        return previousTemplateDeps[key] !== version;
      }),
    );
  }

  /** Aily Code 切换开发板：保留 template_arduino 的板卡/库依赖，再合并用户自装库。 */
  private applyAilyCodeBoardToPackageManifest(
    packageJson: Record<string, unknown>,
    boardInfo: { name: string; version: string },
    currentPackageJson?: CoderProjectPackageManifest,
    previousBoardPackageName?: string,
  ): void {
    const boardRange = this.normalizeAilyCodeBoardDepRange(boardInfo.version);
    const previousTemplateDeps = readCoderBoardTemplateDependencies(currentPackageJson, previousBoardPackageName);
    const preserved = this.filterAilyCodeUserPreservedDeps(currentPackageJson?.dependencies, previousTemplateDeps);
    const templateDependencies = (packageJson['dependencies'] as Record<string, string> | undefined) || {};

    recordCoderBoardTemplateDependencies(packageJson, boardInfo.name, templateDependencies, preserved);

    packageJson['dependencies'] = {
      ...((packageJson['dependencies'] as Record<string, string> | undefined) || {}),
      ...preserved,
      [boardInfo.name]: boardRange,
    };

    packageJson['boardDependencies'] = {
      ...((packageJson['boardDependencies'] as Record<string, string> | undefined) || {}),
      [boardInfo.name]: boardRange,
    };
  }

  currentBoardConfig: any;

  private currentBoardMenuConfig: IMenuItem[] = [];
  private currentBoardMenuI18nDir = '';
  isBoardSwitchInProgress = false;
  isPackageJsonBoardWatcherActive = false;

  private boardSwitchReloadWaiter: {
    resolve: () => void;
    reject: (error: any) => void;

    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  private messageService: NzMessageService | null = null;
  private modalService: NzModalService | null = null;
  private routerService: Router | null = null;
  // 当前由 menu.json 声明需要同步的引脚配置。
  currentBoardPinConfig: { board: any, variant: any, variant_h: any } = { board: null, variant: null, variant_h: null };

  constructor(
    private electronService: ElectronService,
    private cmdService: CmdService,
    private configService: ConfigService,
    private platformService: PlatformService,
    private translate: TranslateService,
    private injector: Injector,
    private logService: LogService,
    private metrics: MetricsService,
  ) {
    this.disposeLibraryChanges = window['libraryDependencies']?.onChanged?.(status => {
      // Conflict broadcasts are observations, not a usable effective manifest.
      // Keep the prior view; ordinary get/save admission reports the diagnosis.
      if (!status.dependencyConflict) this.acceptLibraryStatus(status.projectPath, status);

      this.libraryChangesChanged.next();
    });

    this.translate.onLangChange.subscribe((event) => {
      void this.loadCurrentBoardMenuTranslations(event.lang);
    });
  }

  ngOnDestroy(): void {
    this.disposeLibraryChanges?.();
  }

  private get application(): ProjectApplicationPort {
    return this.injector.get(PROJECT_APPLICATION_PORT);
  }

  private get operationFailures(): ProjectApplicationPort['operationFailures'] {
    return this.injector?.get(PROJECT_APPLICATION_PORT, null)?.operationFailures;
  }

  captureProjectNavigationGuard(afterNextOpen = false): () => boolean {
    const current = this.captureCurrentProjectGuard();
    const revision = this.projectNavigationIntentRevision + (afterNextOpen ? 1 : 0);
    return () => current() && revision === this.projectNavigationIntentRevision;
  }

  private get dependencyLifecycle(): ProjectDependencyLifecycle {
    return this.dependencyLifecycleState ??= new ProjectDependencyLifecycle(path => {
      const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');

      return this.platformService?.isWindows?.() ? normalized.toLowerCase() : normalized;
    });
  }

  getProjectDependencySession(projectPath = this.currentProjectPath): ProjectDependencySession {
    const existing = this.dependencyLifecycle.get(projectPath);

    // 本地与云端的依赖准备条件不同，切换后必须重新准备，不能沿用之前的 ready 状态。
    if (existing && this.dependencyBackendKeys?.get(existing) !== undefined
      && this.dependencyBackendKeys.get(existing) !== this.getCompileBackendKey()) {
      this.dependencyLifecycle.cancel(projectPath);
      this.dependencyLifecycle.release(existing);
    }

    return this.rememberDependencyBackend(this.dependencyLifecycle.ensure(projectPath));
  }

  private dependencyBackendKeys?: WeakMap<ProjectDependencySession, string>;

  private getCompileBackendKey(): string {
    return this.configService.getCompileSettingsKey();
  }

  private rememberDependencyBackend(session: ProjectDependencySession): ProjectDependencySession {
    (this.dependencyBackendKeys ??= new WeakMap()).set(session, this.getCompileBackendKey());

    return session;
  }

  /** A delayed UI answer belongs to one activation, not just its reusable path. */
  captureCurrentProjectGuard(requireOriginalDirectory = true): () => boolean {
    const path = this.currentProjectPath;
    const attachment = this.activeProjectDirectory;
    const session = this.dependencyLifecycleState?.get(path);
    const aborted = session?.signal.aborted;

    return () => this.currentProjectPath === path
      && (!requireOriginalDirectory || this.projectDirectoryMatches(path, attachment))
      && this.dependencyLifecycleState?.get(path) === session
      && session?.signal.aborted === aborted;
  }

  private projectDirectoryMatches(path: string, attachment?: ProjectStorageAttachment): boolean {
    if (!attachment) return true;

    try { return sameRecoveryAttachment(attachment, window['fs']?.captureProjectAttachment?.(path)); }

    catch { return false; }
  }

  private assertProjectDirectory(path: string, attachment?: ProjectStorageAttachment): void {
    if (!this.projectDirectoryMatches(path, attachment))
      throw Object.assign(new Error(this.translate.instant('PROJECT.DIRECTORY_REPLACED')),
        { code: 'PROJECT_VIEW_ATTACHMENT_CHANGED' });
  }

  private backfillProjectCloudIgnore(projectPath: string, attachment: ProjectStorageAttachment): void {
    if (!this.projectDirectoryMatches(projectPath, attachment)) return;

    try { ensureAilyCloudIgnoreFile(projectPath); }
    catch (error) { console.warn('补齐项目云同步忽略规则失败:', error); }
  }

  assertActiveProjectDirectory(path = this.currentProjectPath): void {
    const directory = this.coderDirectories?.get(this.normalizeProjectPath(path))
      ?? (path === this.currentProjectPath ? this.activeProjectDirectory : undefined);
    this.assertProjectDirectory(path, directory);
  }

  /** Read an activation created by the normal project opening flow. Reading
   * this boundary must never create a dependency session for an arbitrary path. */
  captureCurrentProjectActivation(): Readonly<{
    path: string; projectSessionId: string; signal: AbortSignal; requireCurrent(): void;
  }> | null {
    const path = this.currentProjectPath;
    const session = path ? this.dependencyLifecycleState?.get(path) : undefined;

    if (!path || !session || session.signal.aborted || this.isProjectOpening) return null;

    this.assertActiveProjectDirectory(path);

    const current = this.captureCurrentProjectGuard();

    return Object.freeze({ path, projectSessionId: session.projectSessionId, signal: session.signal,
      requireCurrent: () => {
        session.signal.throwIfAborted();

        if (!current() || this.isProjectOpening || this.currentProjectPath !== path
          || this.dependencyLifecycleState?.get(path) !== session) {
          throw Object.assign(new Error('Selected project activation was cancelled or replaced.'),
            { code: 'PROJECT_DEPENDENCY_CANCELLED' });
        }

        this.assertActiveProjectDirectory(path);
      },
    });
  }

  assertProjectDependencySession(session: ProjectDependencySession): void {
    this.dependencyLifecycle.assertCurrent(session);

    const settingsKey = this.dependencyBackendKeys?.get(session);

    if (settingsKey !== undefined && settingsKey !== this.getCompileBackendKey()) {
      throw Object.assign(new Error('编译设置已变化，请重新加载项目。'), {
        code: 'PROJECT_DEPENDENCY_CANCELLED', reason: 'compile-settings-changed',
      });
    }
  }

  runProjectDependencyTask<T>(session: ProjectDependencySession, work: () => Promise<T>): Promise<T> {
    this.assertProjectDependencySession(session);

    return this.dependencyLifecycle.run(session, work);
  }

  finishProjectDependencyPreparation(session: ProjectDependencySession): void {
    this.dependencyLifecycle.finishPreparation(session);
  }

  isProjectDependencyPreparationInProgress(projectPath = this.currentProjectPath): boolean {
    return this.dependencyLifecycle.isBusy(projectPath);
  }

  setProjectDependencyResult(session: ProjectDependencySession, ready: boolean, cloudPreflightFailed = false,
    platformFailure?: PlatformDependencyFailure): void {
    this.assertProjectDependencySession(session);
    this.dependencyLifecycle.setResult(session, ready, cloudPreflightFailed, platformFailure);
  }

  hasCoderCloudPreflightFailure(projectPath: string): boolean {
    return this.configService.isCoderProduct() && this.isCloudBuild(projectPath)
      && this.getProjectDependencyStatus(projectPath) === 'error'
      && this.dependencyLifecycle.hasCloudPreflightFailure(projectPath);
  }

  getProjectDependencyStatus(projectPath = this.currentProjectPath) {
    const session = this.dependencyLifecycle.get(projectPath);

    if (session && this.dependencyBackendKeys?.get(session) !== undefined
      && this.dependencyBackendKeys.get(session) !== this.getCompileBackendKey()) return 'idle';

    return this.dependencyLifecycle.getStatus(projectPath);
  }

  getProjectPlatformDependencyFailure(projectPath = this.currentProjectPath): PlatformDependencyFailure | undefined {
    if (this.getProjectDependencyStatus(projectPath) !== 'error') return undefined;
    return this.dependencyLifecycle.getPlatformFailure(projectPath);
  }

  getProjectDependencyBlockMessage(projectPath = this.currentProjectPath): string | undefined {
    if (!this.configService.isCoderProduct()) return undefined;

    const status = this.getProjectDependencyStatus(projectPath);

    if (status === 'idle' || status === 'ready') return undefined;

    // Blockly retains its existing editor preparation and compile workflow.
    if (!this.isAilyCodeProject(projectPath)) return undefined;
    if (status === 'installing') return this.translate.instant('BLOCKLY_EDITOR.INSTALLING_DEPS');
    if (status === 'error') return this.translate.instant('NPM.DEPS_RETRY_REQUIRED');

    return undefined;
  }

  get projectDependencyChanges() {
    return this.dependencyLifecycle.changes;
  }

  isProjectTransitionInProgress(projectPath = this.currentProjectPath): boolean {
    return this.projectLifecycle.hasActive(projectPath) || this.dependencyLifecycle.isStopping(projectPath);
  }

  async withCoderBoardConfigMutation<T>(path: string, apply: () => Promise<T>): Promise<T> {
    if (this.getCoderOperation(path)) throw new Error('工程正在编译或上传，请完成后再修改主板配置。');

    const lease = this.acquireProjectLifecycle([path]);

    try { return await apply(); }
    finally { lease.release(); }
  }

  async withProjectLifecycleAdmission<T>(assertCurrent: () => void, operation: (owner: symbol) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const path = this.currentProjectPath;

    assertCurrent();

    if (this.dependencyLifecycle.isStopping(path)) await this.observeProjectCommandStop(path);

    assertCurrent();

    if (path !== this.currentProjectPath) throw new ProjectLifecycleError('PROJECT_OPERATION_BUSY', 'The selected project changed before lifecycle admission.');

    const lease = this.acquireProjectLifecycle([path, '*']);
    const release = () => lease.release();

    signal?.addEventListener('abort', release, { once: true });

    try { assertCurrent(); return await operation(lease.token); }
    finally { signal?.removeEventListener('abort', release); release(); }
  }

  private acquireProjectLifecycle(paths: string[], owner?: symbol, checkMutation = true): ProjectLifecycleLease {
    if (paths.some(path => this.dependencyLifecycle.isStopping(path))) {
      throw new ProjectLifecycleError('PROJECT_OPERATION_BUSY', '正在确认上一项项目任务已停止。');
    }

    if (checkMutation && paths.some(path => this.application.hasActiveProjectMutation(path))) {
      throw new ProjectLifecycleError('PROJECT_OPERATION_BUSY', '项目正在写入或执行宿主操作，请等待操作完成后再切换或关闭。会话思考和读取不会锁定项目。');
    }

    return this.projectLifecycle.acquire(paths, owner);
  }

  private warnConnectionGraphWindowCloseFailure(): void {
    this.message.warning('连线图窗口未能关闭，请手动关闭窗口后重试。');
  }

  private get message(): NzMessageService {
    if (!this.messageService) {
      this.messageService = this.injector.get(NzMessageService);
    }

    return this.messageService;
  }

  private get modal(): NzModalService {
    if (!this.modalService) {
      this.modalService = this.injector.get(NzModalService);
    }

    return this.modalService;
  }

  private get router(): Router {
    if (!this.routerService) {
      this.routerService = this.injector.get(Router);
    }

    return this.routerService;
  }

  // 初始化UI服务，这个init函数仅供main-window使用
  async init() {
    if (this.electronService.isElectron) {
      this.registerProjectRootPathSettingListener();

      window['ipcRenderer'].on('project-create-recovery-acknowledged', (_event, receipt) => {
        if (typeof receipt?.project === 'string' && typeof receipt.sessionId === 'string') {
          this.clearRecoveredCreateSessionId(receipt.project, receipt.sessionId);
        }
      });

      window['ipcRenderer'].on('window-receive', async (event, message) => {
        // console.log('window-receive', message);
        if (message.data.action == 'open-project' || message.data.action === 'open-project-in-coder') {
          let opened = false;

          try {
            opened = message.data.action === 'open-project-in-coder'
              ? await this.openProjectInCoder(message.data.path || this.currentProjectPath)
              : await this.projectOpen(message.data.path, {
              reason: this.parseProjectActivationReason(message.data.reason),
              sessionResource: typeof message.data.sessionResource === 'string' ? message.data.sessionResource : null,
            });
          } catch (error) {
            console.error('Project activation failed:', error);
          }

          if (message.messageId) {
            window['ipcRenderer'].send('main-window-response', {
              messageId: message.messageId,
              data: opened ? 'success' : 'failed',
            });
          }
        } else {
          return;
        }
      });

      // 监听来自文件关联的打开请求
      window['ipcRenderer'].on('open-project-from-file', async (_event, request) => {
        const projectPath = typeof request === 'string' ? request : request?.projectPath;
        const startupRestore = typeof request === 'object' ? request?.startupTicket : undefined;

        if (typeof projectPath !== 'string' || typeof request !== 'string' && typeof startupRestore !== 'string') return;

        console.log('Received open-project-from-file event:', projectPath);

        try {
          if (await this.projectOpen(projectPath, startupRestore ? { startupRestore } : {}))
            console.log('Successfully opened project from file association');
        } catch (error) {
          if (hasBlocklyProjectLoadNotice(error)) return;
          console.error('Error opening project from file association:', error);
          this.message.error(this.translate.instant('PROJECT.CANNOT_OPEN_PROJECT') + error.message);
        }
      });

      window['ipcRenderer'].send('project-open-ready');
      await this.ensureProjectRootPath();

      // if (!this.currentProjectPath) {
      //   this.currentProjectPath = this.projectRootPath;
      // }
    }
  }

  /** 解析 AILY_PROJECT_PATH，供主窗口与 chat execution-worker 等独立 renderer 复用。 */
  async ensureProjectRootPath(): Promise<void> {
    if (typeof this.projectRootPath === 'string' && this.projectRootPath.trim().length > 0) {
      return;
    }

    if (this.projectRootPathInitPromise) {
      return this.projectRootPathInitPromise;
    }

    this.projectRootPathInitPromise = this.loadProjectRootPathFromEnv();

    try {
      await this.projectRootPathInitPromise;
    } finally {
      this.projectRootPathInitPromise = null;
    }
  }

  private async loadProjectRootPathFromEnv(): Promise<void> {
    if (!this.electronService.isElectron) {
      return;
    }

    const rawAilyProjectPath = await window['env'].get("AILY_PROJECT_PATH");

    this.setProjectRootPath(rawAilyProjectPath);
  }

  setProjectRootPath(rawPath: unknown): void {
    const pathApi = window['path'];
    const separator = this.platformService.getPlatformSeparator();

    const projectRootPath = resolveConfiguredProjectRootPath(rawPath, {
      userDocuments: pathApi?.getUserDocuments?.() || '',
      userHome: pathApi?.getUserHome?.() || '',
      separator,
    });

    this.projectRootPath = projectRootPath
      || (pathApi?.getUserDocuments?.() ? pathApi.join(pathApi.getUserDocuments(), 'aily-project') : `.${separator}`);
  }

  private registerProjectRootPathSettingListener(): void {
    if (this.projectRootPathSettingListenerRegistered || !window['ipcRenderer']?.on) {
      return;
    }

    window['ipcRenderer'].on('setting-changed', (_event, message) => {
      if (message?.action !== PROJECT_ROOT_PATH_SETTING_CHANGED_ACTION) {
        return;
      }

      this.setProjectRootPath(message.data?.path ?? message.data);
    });

    this.projectRootPathSettingListenerRegistered = true;
  }

  async getDefaultProjectParentPath(): Promise<string> {
    const separator = this.platformService.getPlatformSeparator();

    await this.ensureProjectRootPath();

    const configuredPath = String(this.projectRootPath || '').trim();

    if (configuredPath) {
      return configuredPath.endsWith(separator) ? configuredPath : configuredPath + separator;
    }

    if (this.electronService.isElectron && window['path']?.getUserDocuments) {
      return window['path'].getUserDocuments() + `${separator}aily-project${separator}`;
    }

    return `.${separator}`;
  }

  async createDefaultNewProjectData(
    board: NewProjectData['board'],
    options: { name?: string; path?: string; prefix?: string; devmode?: string } = {}
  ): Promise<NewProjectData> {
    const path = String(options.path || '').trim() || await this.getDefaultProjectParentPath();
    const prefix = options.prefix || 'project_';
    const requestedName = String(options.name || '').trim();

    return {
      name: requestedName || this.generateUniqueProjectName(path, prefix),
      path,
      board,
      devmode: options.devmode,
    };
  }

  private normalizeAilyBoardPackageName(boardName: string): string {
    const normalized = String(boardName || '').trim();

    if (!normalized) {
      return normalized;
    }

    if (isAilyScopedPackageName(normalized)) {
      return normalized;
    }

    if (normalized.startsWith('board-')) {
      return `@aily-project/${normalized}`;
    }

    return `@aily-project/board-${normalized}`;
  }

  private buildNpmPackageSpec(packageName: string, version?: string): string {
    const normalizedName = String(packageName || '').trim();
    const normalizedVersion = String(version || '').trim();

    if (!normalizedVersion || /@[^/]+$/.test(normalizedName)) {
      return normalizedName;
    }

    return `${normalizedName}@${normalizedVersion}`;
  }

  private async buildNpmInstallCommand(
    packageSpec: string,
    options: string | { prefixPath?: string; noSave?: boolean; registry?: string } = {}
  ): Promise<string> {
    const installOptions = typeof options === 'string' ? { prefixPath: options } : options;
    const args = [`npm install ${packageSpec}`];

    if (installOptions.prefixPath) {
      args.push(`--prefix "${installOptions.prefixPath}"`);
    }

    // Keep cloud board installs from reifying shared AppData SDK/compiler dependencies.
    if (installOptions.prefixPath
      && this.configService?.getCompileBackend?.() === 'cloud'
      && window['platform']?.type === 'win32'
      && installOptions.prefixPath === window['path'].getAppDataPath()) {
      args.push('--global');
    }

    if (installOptions.noSave) {
      args.push('--no-save');
    }

    const userConfig = this.electronService.isElectron && window['env']?.get
      ? String(await window['env'].get('NPM_CONFIG_USERCONFIG') || '').trim()
      : '';

    // 调用方为 Python/Linux 显式传专用仓库；Arduino 未传时保持原 AILY_NPM_REGISTRY 行为。
    const isLinuxPackage = packageSpec.startsWith(`${AILY_LINUX_NPM_SCOPE}/`);
    const registryEnvName = isLinuxPackage ? 'AILY_NPM_REGISTRY_LINUX' : 'AILY_NPM_REGISTRY';

    const registry = String(installOptions.registry || '').trim() || (
      this.electronService.isElectron && window['env']?.get
        ? String(await window['env'].get(registryEnvName) || '').trim()
        : ''
    );

    if (userConfig) {
      args.push(`--userconfig "${userConfig}"`);
    }

    if (registry) {
      const registryScope = isLinuxPackage
        ? AILY_LINUX_NPM_SCOPE
        : AILY_NPM_SCOPE;

      args.push(`--${registryScope}:registry="${registry}"`);
    }

    return args.join(' ');
  }

  private buildProjectPath(newProjectData: NewProjectData): string {
    const inputName = String(newProjectData.name ?? '').trim();
    const projectPath = window['path'].join(newProjectData.path, inputName.replace(/\s/g, '_'));

    return projectPath;
  }

  private normalizeProjectPath(projectPath: string | null | undefined): string {
    return String(projectPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  private isSameProjectPath(leftPath: string | null | undefined, rightPath: string | null | undefined): boolean {
    return this.normalizeProjectPath(leftPath) === this.normalizeProjectPath(rightPath);
  }

  private parseProjectActivationReason(reason: unknown): ProjectActivationReason | undefined {
    return reason === 'new'
      || reason === 'open'
      || reason === 'reload'
      || reason === 'chat-tool-create'
      || reason === 'chat-tool-open'
      || reason === 'chat-tool-reload'
      ? reason
      : undefined;
  }

  private updateNewProjectPackageJson(
    projectPath: string,
    newProjectData: NewProjectData,
    options?: { removeCloudId?: boolean; coderEntry?: string; boardPackage?: { name: string; path: string } }
  ) {
    const inputName = String(newProjectData.name ?? '').trim();
    const packageJson = JSON.parse(window['fs'].readFileSync(`${projectPath}/package.json`));

    packageJson.name = deriveProjectPackageName(inputName);
    packageJson.nickname = inputName;
    if (options?.boardPackage) {
      correctLegacyNanoTemplateBoardName(packageJson, options.boardPackage, window['path'], window['fs']);
    }
    // Coder 使用 Arduino 模板；框架固定为 arduino，不沿用 Blockly 表单中的其他 devmode。
    if (!options?.coderEntry && newProjectData.devmode) {
      packageJson.devmode = newProjectData.devmode;
    }

    if (options?.coderEntry) {
      const boardPackageName = this.normalizeAilyBoardPackageName(newProjectData.board.name);
      const boardRange = this.normalizeAilyCodeBoardDepRange(newProjectData.board.version);

      recordCoderBoardTemplateDependencies(packageJson, boardPackageName, packageJson.dependencies || {});

      applyCoderProjectPackageConfig(packageJson, boardPackageName, boardRange, {
        entry: options.coderEntry,
        arduinoSketch: packageJson.arduinoSketch === true,
      });
    }

    window['fs'].writeFileSync(`${projectPath}/package.json`, JSON.stringify(packageJson, null, 2));
  }

  private async finishProjectCreation(projectPath: string, options: ProjectCreationOptions = {}): Promise<boolean> {
    this.application.updateFooterState({ state: 'done', text: this.translate.instant('PROJECT.PROJECT_CREATED') });

    const result = await window['iWindow'].send({
      to: 'main',
      timeout: 130000,
      data: {
        action: 'open-project',
        path: projectPath,
        reason: options.activationReason || 'new',
        sessionResource: options.sessionResource ?? null,
      }
    });

    return result === 'success';
  }

  // 新建项目
  async projectNew(newProjectData: NewProjectData, options: ProjectCreationOptions = {}): Promise<boolean> {
    return (await this.projectNewWithResult(newProjectData, options)).ok;
  }

  async projectNewWithResult(newProjectData: NewProjectData, options: ProjectCreationOptions = {}): Promise<ProjectCreationResult> {
    let stage: ProjectCreationStage = 'validation';
    let npmExitCode: number | undefined;
    let copiedProjectPath: string | undefined;
    const authority = options.createAuthority;
    const check = () => authority?.assertCurrent();

    try {
      const templateDirectory = options.templateDirectory || 'template';
      const isCoderTemplate = templateDirectory === CODER_TEMPLATE_DIRECTORY;

      await this.assertProjectCreationMode(isCoderTemplate ? 'coder' : 'blockly');
      check();

      const appDataPath = window['path'].getAppDataPath();
      const projectPath = this.buildProjectPath(newProjectData);
      const boardPackageName = this.normalizeAilyBoardPackageName(newProjectData.board.name);

      const boardPackagePath = window['path'].join(
        appDataPath,
        'node_modules',
        boardPackageName,
      );

      const selectedBoard = { name: boardPackageName, version: newProjectData.board.version };
      const canReuseBoardPackage = isAilyBoardPackageName(boardPackageName);

      const reusableCoderTemplate = canReuseBoardPackage && isCoderTemplate
        ? findReusableCoderBoardTemplate(boardPackagePath, selectedBoard, window['path'], window['fs'])
        : undefined;

      const reusableBlocklyTemplate = canReuseBoardPackage && templateDirectory === 'template'
        ? findReusableBlocklyBoardTemplate(boardPackagePath, selectedBoard, window['path'], window['fs'])
        : undefined;

      this.application.updateFooterState({ state: 'doing', text: this.translate.instant('PROJECT.CREATING_PROJECT') });

      if (!reusableCoderTemplate && !reusableBlocklyTemplate) {
        stage = 'board-install';
        const boardPackage = this.buildNpmPackageSpec(boardPackageName, newProjectData.board.version);

        // 创建前还没有 package.json，用向导选定的 devmode 决定板包仓库。
        const installCommand = await this.buildNpmInstallCommand(boardPackage, {
          prefixPath: appDataPath,
          registry: this.configService.getNpmRegistryForProject({ devmode: newProjectData.devmode }),
        });

        check();

        const npmInstallResult = authority
          ? await this.cmdService.runAsync(installCommand, undefined, true, false, {
            streamId: `cmd_create_board_${authority.requestId}`,
            projectPath, projectSessionId: authority.requestId, signal: authority.signal, observeExit: true,
          })

          : await this.cmdService.runAsync(installCommand, undefined, true, false);

        check();

        if (npmInstallResult.type === 'error' || npmInstallResult.code !== 0) {
          npmExitCode = npmInstallResult.code;

          throw new Error(npmInstallResult.error || npmInstallResult.stderr || npmInstallResult.stdout
            || `npm install failed with exit code ${npmExitCode ?? 'unknown'}`);
        }
      }

      stage = 'board-template';

      check();

      const coderTemplate = isCoderTemplate
        ? reusableCoderTemplate ?? resolveCoderProjectCreationTemplate(boardPackagePath, window['path'])
        : undefined;

      const blocklyTemplatePath = reusableBlocklyTemplate?.templatePath
        ?? window['path'].join(boardPackagePath, templateDirectory);

      const requiredTemplatePath = coderTemplate?.packagePath ?? blocklyTemplatePath;

      if (!window['fs'].existsSync(requiredTemplatePath)) {
        throw new Error(coderTemplate
          ? `Coder 板卡模板缺少 package.json: ${requiredTemplatePath}`
          : `板卡模板目录不存在，可能是板卡包安装失败或模板缺失: ${requiredTemplatePath}`);
      }

      stage = 'project-files';

      check();

      let coderEntry: string | undefined;

      if (coderTemplate) {
        window['fs'].mkdirSync(projectPath);

        copiedProjectPath = projectPath;

        authority?.markCreated(projectPath);

        coderEntry = copyCoderArduinoTemplate(coderTemplate, projectPath, window['path'], window['fs']);
      } else {
        // 复制 Blockly 模板文件到项目目录
        this.importProjectDirectory(blocklyTemplatePath, projectPath);

        // Only this completed copy proves a new partial project belongs to
        // this request. An existing target or a copy that throws does not.
        copiedProjectPath = projectPath;

        authority?.markCreated(projectPath);
      }

      if (templateDirectory === 'template') {
        await this.initializeProjectDataSchema(projectPath, authority ? check : undefined, undefined, { deferToLoad: true });
      }

      check();

      this.updateNewProjectPackageJson(projectPath, newProjectData, {
        coderEntry,
        boardPackage: { name: boardPackageName, path: boardPackagePath },
      });

      ensureAilyCloudIgnoreFile(projectPath);

      if (isCoderTemplate) ensureCoderProjectFile(projectPath);

      if (options.deferActivation) {
        this.application.updateFooterState({ state: 'done', text: this.translate.instant('PROJECT.PROJECT_CREATED') });
        this.metrics.record('project_created');

        return { ok: true, projectPath };
      }

      stage = 'activation';

      const created = await this.finishProjectCreation(projectPath, options);

      if (!created) return { ok: false, stage, error: '主软件未能激活新建的项目',
        ...(copiedProjectPath ? { projectPath: copiedProjectPath, partialMutation: true as const } : {}) };

      this.metrics.record('project_created');

      return { ok: true, projectPath };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      if (!authority?.signal.aborted) {
        this.message.error(`${this.translate.instant('PROJECT.CREATE_FAILED')}: ${message}`);
        this.application.updateFooterState({ state: 'error', text: this.translate.instant('PROJECT.CREATE_FAILED') });
      }

      return { ok: false, stage, error: message, ...(npmExitCode === undefined ? {} : { npmExitCode }),
        ...(copiedProjectPath ? { projectPath: copiedProjectPath, partialMutation: true as const } : {}) };
    }
  }

  async projectNewFromTemplate(newProjectData: NewProjectData, templatePath: string, options: ProjectCreationOptions = {}): Promise<boolean> {
    try {
      const mode = this.getProjectMode(templatePath);

      if (!mode) throw new Error(this.translate.instant('PROJECT.MODE_UNKNOWN'));

      await this.assertProjectCreationMode(mode);

      const projectPath = this.buildProjectPath(newProjectData);

      this.application.updateFooterState({ state: 'doing', text: this.translate.instant('PROJECT.CREATING_PROJECT') });
      this.importProjectDirectory(templatePath, projectPath);
      await this.initializeProjectDataSchema(projectPath, undefined, undefined, { deferToLoad: true });
      this.updateNewProjectPackageJson(projectPath, newProjectData, { removeCloudId: true });
      ensureAilyCloudIgnoreFile(projectPath);

      if (mode === 'coder') ensureCoderProjectFile(projectPath);

      const created = await this.finishProjectCreation(projectPath, options);

      if (created) this.metrics.record('project_created');

      return created;
    } catch (error) {
      this.message.error(this.translate.instant('PROJECT.CREATE_FAILED') + ": " + error.message);
      this.application.updateFooterState({ state: 'error', text: this.translate.instant('PROJECT.CREATE_FAILED') });

      return false;
    }
  }

  importProjectDirectory(source: string, destination: string, unwrapArchive = false, independentCoder = false): string {
    if (typeof window['fs']?.importProjectDirectory !== 'function') {
      throw new Error('项目导入需要更新后的 Electron 宿主，请完整重启应用');
    }
    if (independentCoder && typeof window['fs'].isIndependentCoderCopy !== 'function') {
      throw new Error('作为副本打开 Coder 工程需要更新后的 Electron 宿主，请完整重启应用');
    }
    return window['fs'].importProjectDirectory(source, destination, unwrapArchive, independentCoder);
  }

  /**
   * Board, example, and cloud templates are source material for a new local
   * project. Known legacy inline payloads are migrated once at this copy
   * boundary.
   */
  async initializeProjectDataSchema(projectPath: string, assertCurrent: () => void = () => {}, fieldUpdates?: ProjectBlockFieldUpdates,
    options: { deferToLoad?: true } = {}): Promise<void | { status: 'DEFERRED'; code: string; project: string }> {
    assertCurrent();

    const abiPath = window['path'].join(projectPath, 'project.abi');

    if (!window['fs'].existsSync(abiPath)) {
      if (fieldUpdates && Object.keys(fieldUpdates).length) throw new ProjectDataError('missing', 'Field updates require project.abi.');

      return;
    }

    const originalContent = window['fs'].readFileSync(abiPath, 'utf8');
    const abi = JSON.parse(originalContent);

    const result = await normalizeProjectDataDocument({ projectPath, document: abi, fieldUpdates, originalContent, materialize: false },
      this.createProjectDataStore(projectPath), assertCurrent);

    this.reportProjectDataNormalization(projectPath, result);

    if (result.deferredNormalization) {
      const deferred = { status: 'DEFERRED' as const, code: 'PROJECT_DATA_NORMALIZATION_DEFERRED', project: projectPath };

      // A creation/import caller may explicitly hand an unchanged saved source
      // to the real loader. Requested example field edits cannot be silently lost.
      if (options.deferToLoad && (!fieldUpdates || Object.keys(fieldUpdates).length === 0)) return deferred;

      throw Object.assign(new Error('Project Data was prepared but the original ABI/ABS generation was retained. '
        + 'Recover this exact project through its verified same-project load normalization or preserving repair. Recovery versions remain inside this project. '
        + 'Requested field changes were not saved; do not delete maps/locks or report initialization as committed.'), deferred,
        { recovery: { tool: 'project_recover', arguments: { action: 'inspect', project: projectPath }, retryInstallation: false } });
    }
  }

  /**
   * Normalizes Project Data on open. Markerless internal-test projects gain the
   * schema marker, while marked documents may externalize a remaining generic
   * oversized value. Every referenced resource is still strictly validated.
   */
  async ensureProjectDataSchemaForLoad(
    projectPath: string,
    document: unknown,
    originalContent?: string,
    assertCurrent: () => void = () => {},
    onPublished?: (text: string) => void,
    onDeferredNormalization?: (normalization: DeferredProjectDataNormalization) => void,
  ): Promise<Record<string, unknown>> {
    const session = projectDataRuntime.getSessionToken();
    const currentPath = this.currentProjectPath;

    const check = () => {
      assertCurrent();

      if (this.currentProjectPath !== currentPath || projectDataRuntime.getSessionToken() !== session) {
        throw new ProjectDataError('cancelled', 'Project Data normalization was cancelled because the project session changed.');
      }
    };

    check();

    // Bind one independent store to this path. Never reselect the global runtime after await.
    const budget = createBrowserFrameBudget({ budgetMs: 16 });
    const result = await normalizeProjectDataDocument({ projectPath, document, originalContent, materialize: true,
      checkpoint: () => budget.checkpoint('project.open.normalize') },
      this.createProjectDataStore(projectPath), check);

    this.reportProjectDataNormalization(projectPath, result);

    const repair = this.independentRepairNormalization;

    if (originalContent !== undefined && result.persistedText !== undefined && originalContent !== result.persistedText
      && (repair?.project === projectPath || this.savedRecoveryTargets.has(projectPath))) {
      const [beforeAbiHash, afterAbiHash] = await Promise.all([sha256Hex(originalContent), sha256Hex(result.persistedText)]);

      check();

      const transition = { version: 1, kind: 'project-data-normalization', beforeAbiHash: `sha256:${beforeAbiHash}`,
        afterAbiHash: `sha256:${afterAbiHash}`, publication: { status: result.publication?.status,
          hash: result.publication?.hash, backupHash: result.publication?.backupHash },
        changes: { schemaMarker: result.migration.upgradedLegacyDocument ? 1 : 0,
          inlinePayloads: result.migration.migration.migrated.length, genericValues: result.migration.genericExternalized.length,
          shadowIds: result.identityMigration.length, fieldValues: result.legacyFieldMigration.length,
          shapes: result.legacyShapeMigration.length, blockTypes: result.legacyTypeMigration.length } };

      await this.savedRecoveryTargets.advanceNormalization(projectPath, transition, check);
      check();

      if (repair?.project === projectPath) repair.transitions.push(transition);
    }

    if (result.persistedText !== undefined) onPublished?.(result.persistedText);
    if (result.deferredNormalization) onDeferredNormalization?.(result.deferredNormalization);

    return result.document;
  }

  private createProjectDataStore(projectPath: string): ProjectDataStore {
    const store = new ProjectDataStore();

    store.configure(projectPath);

    return store;
  }
  private reportProjectDataNormalization(projectPath: string,
    result: Awaited<ReturnType<typeof normalizeProjectDataDocument>>): void {
    if (result.publication && result.migration.documentChanged) this.logProjectDataMigration(projectPath, result.migration);

    if (result.publication && result.identityMigration.length) {
      console.info(`[ProjectImport] Migrated ${result.identityMigration.length} legacy hidden shadow identities; original ABI retained in Project Data backups.`, result.identityMigration);
    }

    for (const warning of result.publication?.warnings ?? []) console.warn('[ProjectData] Publication cleanup:', warning);
  }

  private logProjectDataMigration(
    projectPath: string,
    result: ExternalProjectDataImportResult,
  ): void {
    console.info(
      `[ProjectData] Normalized project.abi for ${projectPath}; `
      + `migrated ${result.migration.migrated.length} specialized payload(s) and `
      + `${result.genericExternalized.length} generic oversized value(s).`,
    );
  }

  /** Consume only host-verified journal recovery authority. Normal open/reload
   * keeps its existing policy; this path neither saves nor discards edits. */
  async reopenRecoveredBlocklyProject(path: string, assertCurrent: () => void): Promise<{ project: string; activated: boolean }> {
    const source = this.currentProjectPath;
    const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };

    const assertView = () => {
      assertCurrent();

      if (!source || path !== source || this.currentProjectPath !== source || this.getProjectMode(source) !== 'blockly') {
        fail('ABS_REOPEN_CONTEXT_STALE', 'Recovered project is not the exact active Blockly project.');
      }
    };

    const check = () => {
      assertView();

      if (this.isProjectOpening || this.dependencyLifecycle.isBusy(source)
        || this.getCoderOperation(source) || this.application.hasActiveProjectMutation(source)
        || this.application.hasActiveBlocklyBuildOrUpload(source)) {
        fail('ABS_REOPEN_BUSY', 'A project task is still active; recovery did not save, discard or stop it.');
      }
    };

    check();

    if (this.isProjectTransitionInProgress(source)) fail('ABS_REOPEN_BUSY', 'A project lifecycle operation is already active.');

    const lifecycle = this.acquireProjectLifecycle([source]);

    try {
      const libraries = await window['libraryDependencies']?.status(source);

      check();

      if (!libraries || typeof libraries.dirty !== 'boolean' || typeof libraries.busy !== 'boolean') {
        fail('ABS_REOPEN_LIBRARY_STATE_UNAVAILABLE', 'Recovery requires verified library-manager state.');
      }

      if (libraries.dirty || libraries.busy) fail('ABS_REOPEN_LIBRARY_CHANGES', 'Pending library edits are retained; reopen cannot discard them.');

      const activated = await this.projectOpen(source, { reason: 'abs-journal-reopen', lifecycleOwner: lifecycle.token,
        recoveryReopen: { assertCurrent: assertView } });

      // projectOpen already awaits normal editor load completion. Never call
      // the retired canvas guard after teardown; the coordinator verifies the
      // replacement activation and mirrors after this returns.
      return { project: source, activated: activated === true && this.currentProjectPath === source
        && this.getBlocklyProjectLoadStatus(source).ready };
    } finally { lifecycle.release(); }
  }

  async selectAndOpenProject({ defaultPath, beforeOpen }: {
    defaultPath?: string; beforeOpen?: () => Promise<boolean>;
  } = {}): Promise<boolean> {
    const current = this.captureCurrentProjectGuard();
    const revision = this.projectNavigationIntentRevision;
    const stillCurrent = () => current() && revision === this.projectNavigationIntentRevision;
    let selected: string | undefined;
    try {
      const selection = await window['ipcRenderer'].invoke('dialog-select-files', {
        defaultPath,
        title: this.translate.instant('MENU.PROJECT_OPEN'),
        properties: ['openDirectory'],
      });
      selected = selection?.filePaths?.[0];
      if (selection?.canceled || !selected || !stillCurrent()) return false;
      if ((beforeOpen && !await beforeOpen()) || !stillCurrent()) return false;
      return await this.projectOpen(selected);
    } catch (error) {
      if (hasBlocklyProjectLoadNotice(error)) return false;
      const title = this.translate.instant('PROJECT.CANNOT_OPEN_PROJECT').trim();
      const failures = this.operationFailures;
      if (failures?.report) failures.report({ operation: 'project_open', title, error,
        projectPath: selected, stage: selected ? 'open-directory' : 'select-directory' });
      else this.message.error(`${title} ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  async openImportedDirectory(path: string, assertCurrent: () => void): Promise<void> {
    assertCurrent();
    if (await this.projectOpen(path, { reason: 'open', interactive: false, assertCopyCurrent: assertCurrent })) return;
    const status = this.getBlocklyProjectLoadStatus(path);
    const failure = this.isSameProjectPath(this.blocklyProjectLoadFailure?.path, path) ? this.blocklyProjectLoadFailure : null;
    throw Object.assign(new Error(status.error || '宿主未能激活已经落盘的项目目录。'),
      { code: failure?.code || 'PROJECT_COPIED_DIRECTORY_OPEN_INCOMPLETE',
        ...(failure?.blocklyProjectLoadNotice ? { blocklyProjectLoadNotice: true } : {}) });
  }

  private async openProjectCopy(source: string, stillCurrent: () => boolean): Promise<boolean> {
    let imported: string | undefined;
    let destination: string | undefined;
    let stage = 'choose-destination';
    let retry: (() => Promise<void>) | undefined;
    try {
      const parent = await this.getDefaultProjectParentPath();

      if (!stillCurrent()) return false;

      const path = window['path'];

      const name = path.basename(source)
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 60) || 'project';
      destination = path.join(parent, `${name}_${crypto.randomUUID().slice(0, 8)}`);
      const independentCoder = this.getProjectMode(source) === 'coder';
      stage = 'copy-directory';
      imported = this.importProjectDirectory(source, destination, false, independentCoder);
      if (!imported) throw new Error('Project import did not produce a directory.');
      stage = 'prepare-copied-directory';
      if (independentCoder) this.clearPriorCoderWorkspaceMembership(imported);
      const created = imported;
      const attachment: ProjectStorageAttachment | undefined = window['fs']?.captureProjectAttachment?.(created);
      const assertCopy = () => {
        if (attachment) this.assertProjectDirectory(created, attachment);
      };
      if (!stillCurrent()) {
        this.message.info(this.translate.instant('PROJECT.IMPORT_PROJECT_CREATED', { path: created }));
        return false;
      }
      stage = 'open-copied-directory';
      const originalView = this.captureCurrentProjectGuard();
      const ownNavigation = this.projectNavigationIntentRevision + 1;
      try { await this.openImportedDirectory(created, assertCopy); }
      catch (error) {
        if (attachment && this.projectNavigationIntentRevision === ownNavigation
          && (originalView() || this.isSameProjectPath(this.currentProjectPath, created))) {
          const current = this.captureProjectNavigationGuard();
          retry = async () => {
            if (!current() || this.isProjectOpening) throw new Error('原导入操作的工程视图已切换。');
            return this.openImportedDirectory(created, assertCopy);
          };
        }
        throw error;
      }
      return true;
    } catch (error) {
      const failures = this.operationFailures;
      if (failures?.report) failures.report({ operation: 'project_import',
        title: imported ? '项目副本已创建，打开未完成' : '项目导入失败', error,
        projectPath: imported, stage, target: { source, ...(destination ? { destination } : {}), copyCreated: !!imported }, retry });
      else {
        if (imported) this.message.info(this.translate.instant('PROJECT.IMPORT_PROJECT_CREATED', { path: imported }));
        this.message.error(this.translate.instant('PROJECT.IMPORT_PROJECT_FAILED', { error: error instanceof Error ? error.message : String(error) }));
      }
      return false;
    }
  }

  async projectOpen(projectPath = this.currentProjectPath, options: ProjectOpenOptions = {}) {
    options.assertCopyCurrent?.();
    options.createActivation?.assertCurrent();
    options.recoveryReopen?.assertCurrent();
    options.navigation?.transition.assertCurrent();

    const selectedSketch = /\.ino$/i.test(projectPath) ? projectPath : undefined;

    projectPath = normalizeProjectOpenPath(projectPath);
    const startupRestore = options.startupRestore;
    const navigationRevision = startupRestore ? 0 : this.beginExplicitNavigation();

    if (startupRestore) {
      const available = () => !this.projectNavigationIntentRevision && !this.currentProjectPath && !this.projectOpenTask;

      if (!available()
        || !await window['projectLock']?.checkStartupRestore?.(projectPath, startupRestore)
        || !available()) return false;
    }

    if (selectedSketch && this.getProjectMode(projectPath) === 'blockly') {
      await this.configService.init();

      if (this.configService.getPreferredChatAgentRuntimeMode() === 'coder') {
        return this.openProjectInCoder(selectedSketch);
      }
    }

    const opening = this.projectOpenTask;

    if (opening?.startupRestore && !this.currentProjectPath) {
      await opening.promise.catch(() => false);
    } else if (opening) {
      if (options.interactive === false) throw projectViewOpenError(projectPath, { code: 'PROJECT_VIEW_BUSY',
        error: 'An existing project navigation is still in progress; no replacement was queued.' });

      if (this.isSameProjectPath(opening.path, projectPath)) {
        return opening.promise;
      }

      await opening.promise;
    }

    // Coder activation retains editors; only reload destroys the selected runtime.
    const reason = options.reason || (this.isSameProjectPath(this.currentProjectPath, projectPath) ? 'reload' : 'open');
    const targetMode = this.getProjectMode(projectPath);

    const coderActivation = targetMode === 'coder'
      && reason !== 'reload' && reason !== 'chat-tool-reload';

    const paths = coderActivation && !this.boardSwitchLifecycle
      ? [projectPath] : [this.currentProjectPath, projectPath];

    let lease: ProjectLifecycleLease;

    try {
      const stopping = paths.filter(path => this.dependencyLifecycle.isStopping(path));

      if (stopping.length) await Promise.all(stopping.map(path => this.observeProjectCommandStop(path)));

      options.createActivation?.assertCurrent();
      options.navigation?.transition.assertCurrent();

      if (navigationRevision !== this.projectNavigationIntentRevision) return false;

      lease = this.acquireProjectLifecycle(paths, options.lifecycleOwner, !coderActivation);
    }
    catch (error) {
      if (options.assertCopyCurrent) throw error;
      this.message.warning((error as Error).message);
      return false;
    }
    let session: ProjectDependencySession | undefined;
    const startupPreparation = startupRestore ? new AbortController() : undefined;

    const switchingBlocklyView = targetMode === 'blockly' && this.currentProjectPath
      && !this.isSameProjectPath(this.currentProjectPath, projectPath) && !options.createActivation && !options.recoveryReopen;

    if (!options.navigation && switchingBlocklyView) {
      options = { ...options, navigation: { requestId: crypto.randomUUID(), transition: new ProjectNavigationTransition() } };
    }

    let duplicateRequested = false;

    const requestCopy = options.interactive === false || startupRestore || options.createActivation || options.recoveryReopen
      ? undefined : () => { duplicateRequested = true; };

    const promise = this.projectOpenInternal(projectPath, options, current => { session = current; }, startupPreparation?.signal).catch(error => {
      if (startupRestore && (error as { code?: string })?.code === 'PROJECT_STARTUP_OPEN_SUPERSEDED') return false;
      if (startupPreparation?.signal.aborted && error === startupPreparation.signal.reason) return false;

      throw error;
    });

    const task = { path: projectPath, paths, promise, lease, startupRestore, startupPreparation,
      navigation: switchingBlocklyView ? options.navigation?.transition : undefined };

    this.projectOpenTask = task;

    this.projectOpeningChangedSubject.next();

    const release = () => {
      task.lease.release();

      if (this.projectOpenTask === task) {
        this.projectOpenTask = null;

        this.projectOpeningChangedSubject.next();
      }
    };

    const signal = options.createActivation?.signal;

    signal?.addEventListener('abort', release, { once: true });

    try {
      const opened = await promise;

      if (!opened) {
        if (session) this.dependencyLifecycle.finishPreparation(session);
      }

      if (!duplicateRequested) return opened;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (session) this.dependencyLifecycle.finishPreparation(session);

      const code = (error as { code?: string })?.code;

      if (code === 'PROJECT_DEPENDENCY_CANCELLED') return false;

      // Router/editor teardown can fail before the new Blockly component exists
      // to report a load failure. Close this load transaction here as well.
      if (this.isSameProjectPath(projectPath, this.loadingBlocklyProjectPath)) {
        this.markBlocklyProjectLoadFailed(projectPath, error instanceof Error ? error.message : String(error), code);
      }

      if (code !== 'ABS_OPERATION_LOCATION_UNPROVEN' || targetMode !== 'blockly' || !requestCopy) throw error;
      if (await this.promptProjectLockConflict(true, true, false) !== 'copy') return false;

      requestCopy();
    } finally {
      signal?.removeEventListener('abort', release);
      release();
    }

    return this.openProjectCopy(projectPath, () => navigationRevision === this.projectNavigationIntentRevision);
  }

  private beginExplicitNavigation(): number {
    if (!this.projectNavigationIntentRevision) window['projectLock']?.cancelStartupRestore?.();

    const revision = ++this.projectNavigationIntentRevision;

    this.projectOpenTask?.startupPreparation?.abort();

    return revision;
  }

  async rebuildBlocklyRuntimeAfterLibraryChange(projectPath = this.currentProjectPath, assertOwner?: () => void): Promise<void> {
    if (!projectPath) {
      return;
    }

    assertOwner?.();
    await this.getPackageJson(projectPath);
    assertOwner?.();

    const packageContent = this.getEffectivePackageText(projectPath);
    const runtimeSignature = this.getBlocklyLibraryRuntimeSignature(projectPath, packageContent);
    const activeTask = this.blocklyLibraryRuntimeRebuildTask;

    if (activeTask?.path === projectPath && activeTask.runtimeSignature === runtimeSignature) {
      await activeTask.promise;

      return;
    }

    // This is deliberately an in-place library-layer rebuild. It must not call
    // projectOpen(), Router navigation, location.reload(), or webContents.reload().
    const promise = this.rebuildActiveBlocklyLibraryRuntime(projectPath, packageContent, runtimeSignature, undefined, assertOwner);

    this.blocklyLibraryRuntimeRebuildTask = {
      path: projectPath,
      runtimeSignature,
      promise,
    };

    try {
      if (await promise) {
        this.blocklyLibraryRuntimeSignatures.set(projectPath, runtimeSignature);
      }
    } catch (error) {
      this.blocklyLibraryRuntimeSignatures.delete(projectPath);

      throw error;
    } finally {
      if (this.blocklyLibraryRuntimeRebuildTask?.promise === promise) {
        this.blocklyLibraryRuntimeRebuildTask = null;
      }
    }
  }

  /** Confines repair to rebuilding the already-selected environment in the same activation. */
  captureBlocklyLibraryRuntimeRetry(projectPath: string, current = this.captureCurrentProjectGuard()): (() => Promise<void>) | undefined {
    const host = window['libraryDependencies'];
    if (!host?.pendingEnvironment || !projectPath || projectPath !== this.currentProjectPath || !current()) return;
    let manifest: string;
    let signature: string;
    try {
      manifest = this.getEffectivePackageText(projectPath);
      signature = this.getBlocklyLibraryRuntimeSignature(projectPath, manifest);
    } catch {
      return;
    }

    const stale = () => Object.assign(new Error('项目或积木库环境已变化，请按当前项目重新核对。'), { code: 'LIBRARY_RUNTIME_RETRY_STALE' });
    const assertCurrent = () => {
      if (!current() || this.getEffectivePackageText(projectPath) !== manifest) throw stale();
    };
    const assertEnvironment = () => {
      assertCurrent();
      if (this.getBlocklyLibraryRuntimeSignature(projectPath, manifest) !== signature) {
        throw stale();
      }
    };
    return async () => {
      assertEnvironment();
      const assertIdle = () => {
        if (this.isProjectOpening || this.isLibraryMutationInProgress(projectPath)
          || this.hasBlocklyRuntimeRecovery(projectPath) || this.application.hasActiveBlocklyBuildOrUpload(projectPath)) {
          throw Object.assign(new Error('项目有其他操作或待处理的工作区恢复。'), { code: 'LIBRARY_RUNTIME_RETRY_BLOCKED' });
        }
      };
      assertIdle();
      const lease = this.acquireProjectLifecycle([projectPath]);
      try {
        const pending = await host.pendingEnvironment(projectPath);
        const status = await host.status(projectPath);
        assertEnvironment();
        assertIdle();
        if (!Array.isArray(pending) || pending.length || status.busy || status.dependencyConflict || status.treeNeedsReconcile) {
          throw Object.assign(new Error('请先处理当前项目待完成的环境或依赖操作。'), { code: 'LIBRARY_RUNTIME_RETRY_BLOCKED' });
        }
        await this.ensureBlocklyLibraryRuntimeReady(projectPath, assertCurrent);
        const fingerprint = await this.getBlocklyLibraryRuntimeFingerprint(projectPath);
        assertEnvironment();
        if (!fingerprint) throw Object.assign(new Error('积木库工作区尚未确认就绪。'), { code: 'LIBRARY_RUNTIME_NOT_READY' });
      } finally {
        lease.release();
      }
    };
  }

  /** Record the installed library files represented by the loaded Blockly runtime. */
  markBlocklyLibraryRuntimeReady(projectPath = this.currentProjectPath): void {
    if (!projectPath || !this.isSameProjectPath(projectPath, this.currentProjectPath)) {
      return;
    }

    try {
      const packageContent = this.getEffectivePackageText(projectPath);

      this.blocklyLibraryRuntimeSignatures.set(
        projectPath,
        this.getBlocklyLibraryRuntimeSignature(projectPath, packageContent),
      );
    } catch (error) {
      console.warn('[ProjectService] failed to snapshot the Blockly library runtime:', error);
    }
  }

  /** Read-only check for operations that must retain their validated runtime. */
  async getBlocklyLibraryRuntimeFingerprint(projectPath = this.currentProjectPath): Promise<string | null> {
    if (!projectPath || !this.isSameProjectPath(projectPath, this.currentProjectPath)
      || this.blocklyLibraryRuntimeRebuildTask?.path === projectPath
      || this.application.isBlocklyLibraryRuntimeReady?.(projectPath) === false) {
      return null;
    }

    await this.getPackageJson(projectPath);

    if (!this.isSameProjectPath(projectPath, this.currentProjectPath)
      || this.application.isBlocklyLibraryRuntimeReady?.(projectPath) === false) return null;

    const packageContent = this.getEffectivePackageText(projectPath);
    const signature = this.getBlocklyLibraryRuntimeSignature(projectPath, packageContent);

    return this.blocklyLibraryRuntimeSignatures.get(projectPath) === signature ? sha256Hex(signature) : null;
  }
  /** Synchronize installed library content before starting a new operation. */
  async ensureBlocklyLibraryRuntimeReady(projectPath = this.currentProjectPath, assertOwner?: () => void): Promise<void> {
    if (!projectPath || !this.isSameProjectPath(projectPath, this.currentProjectPath)) {
      return;
    }

    assertOwner?.();

    if (window['libraryDependencies']) {
      const state = await window['libraryDependencies'].status(projectPath);

      assertOwner?.();
      this.acceptLibraryStatus(projectPath, state);

      if (state.treeNeedsReconcile) throw Object.assign(new Error('The dependency choice is retained but not saved. Complete the normal project save before runtime or ABS operations.'),
        { code: 'LIBRARY_DEPENDENCY_SAVE_REQUIRED' });
    }

    await this.getPackageJson(projectPath);
    assertOwner?.();

    const packageContent = this.getEffectivePackageText(projectPath);
    const runtimeSignature = this.getBlocklyLibraryRuntimeSignature(projectPath, packageContent);
    const activeTask = this.blocklyLibraryRuntimeRebuildTask;

    if (activeTask?.path === projectPath && activeTask.runtimeSignature === runtimeSignature) {
      await activeTask.promise;

      return;
    }

    if (this.blocklyLibraryRuntimeSignatures.get(projectPath) === runtimeSignature
      && this.application.isBlocklyLibraryRuntimeReady?.(projectPath) !== false) {
      return;
    }

    await this.rebuildBlocklyRuntimeAfterLibraryChange(projectPath, assertOwner);
  }

  hasBlocklyRuntimeRecovery(projectPath = this.currentProjectPath): boolean {
    return !!projectPath && this.application?.hasBlocklyRuntimeRecovery?.(projectPath) === true;
  }

  async recoverBlocklyRuntimeInPlace(projectPath = this.currentProjectPath, signal?: AbortSignal, restoration?: 'dependencies-restored'): Promise<{
    ready: boolean; cancelled?: boolean; code?: string; message?: string;
  }> {
    const unchanged = this.captureCurrentProjectGuard();

    if (signal?.aborted) return { ready: false, cancelled: true, code: 'PROJECT_RECOVERY_CANCELLED' };

    if (!unchanged() || !this.isSameProjectPath(projectPath, this.currentProjectPath)) {
      return { ready: false, code: 'PROJECT_RECOVERY_CONTEXT_STALE' };
    }

    if (!this.hasBlocklyRuntimeRecovery(projectPath)) return { ready: this.getBlocklyProjectLoadStatus(projectPath).ready };

    const acknowledge = await this.captureBlocklyRuntimeRecoveryAcknowledgement(projectPath);
    const result = await this.application.recoverBlocklyRuntimeInPlace?.(projectPath, signal, restoration)
      ?? { ready: false, code: 'PROJECT_RECOVERY_HOST_UNAVAILABLE', message: 'The host cannot restore this retained runtime.' };

    if (signal?.aborted) return { ready: false, cancelled: true, code: 'PROJECT_RECOVERY_CANCELLED' };
    if (!unchanged()) return { ready: false, code: 'PROJECT_RECOVERY_CONTEXT_STALE' };
    if (result.ready) acknowledge();

    return result;
  }

  async acknowledgeBlocklyRecoveryDiscard(path = this.currentProjectPath): Promise<void> {
    if (!path || !this.isSameProjectPath(path, this.currentProjectPath) || this.getProjectMode(path) === 'coder') return;
    if (!this.projectDirectoryMatches(path, this.activeProjectDirectory)) return;

    await this.application.acknowledgeBlocklyRecoveryDiscard?.(path);
  }

  /** A host-private, single-use acknowledgement for one actual reconstruction.
   * Never certify the current disk from a historical completion receipt. */
  async captureBlocklyRuntimeRecoveryAcknowledgement(projectPath = this.currentProjectPath): Promise<() => boolean> {
    const current = this.captureCurrentProjectGuard();

    await this.getPackageJson(projectPath);

    if (!current() || !this.isSameProjectPath(projectPath, this.currentProjectPath)) throw new Error('Runtime recovery project changed.');

    const signature = this.getBlocklyLibraryRuntimeSignature(projectPath, this.getEffectivePackageText(projectPath));
    let consumed = false;

    return () => {
      if (consumed) return false;

      consumed = true;

      if (!current() || !this.isSameProjectPath(projectPath, this.currentProjectPath)
        || this.application.isBlocklyLibraryRuntimeReady?.(projectPath) !== true) return false;

      try {
        if (signature !== this.getBlocklyLibraryRuntimeSignature(projectPath, this.getEffectivePackageText(projectPath))) return false;

        this.blocklyLibraryRuntimeSignatures.set(projectPath, signature);

        return true;
      } catch { return false; }
    };
  }

  /** Read installed inputs without preparing code, saving defaults or touching
   * the canvas. The existing acknowledgement is consumed only after a real
   * reconstruction under the publisher's original edit lease. */
  async readBlocklyEnvironmentRuntime(projectPath: string) {
    const current = this.captureCurrentProjectGuard();

    if (!current() || !this.isSameProjectPath(projectPath, this.currentProjectPath)) throw new Error('Runtime environment belongs to another project.');

    const packageJson = await this.getPackageJson(projectPath);

    await this.loadBoardMenuConfig();

    if (!current()) throw new Error('Project changed while reading its new board menu.');

    const boardConfig = await this.resolveBoardConfigForRuntime(await this.getBoardJson());
    const signature = this.getBlocklyLibraryRuntimeSignature(projectPath, this.getEffectivePackageText(projectPath));
    const fingerprint = `sha256:${await sha256Hex(signature)}`;

    const assertCurrent = () => {
      if (!current() || !this.isSameProjectPath(projectPath, this.currentProjectPath)
        || this.getBlocklyLibraryRuntimeSignature(projectPath, this.getEffectivePackageText(projectPath)) !== signature) {
        throw new Error('Installed environment changed while reconstructing the target program.');
      }
    };

    assertCurrent();

    // The editor verifies the rebuilt generator under its exact publication
    // lease. Public readiness deliberately stays false while that lease is held.
    let consumed = false;

    return { packageJson, boardConfig, fingerprint, assertCurrent, acknowledge: () => {
      assertCurrent();

      if (consumed) return false;

      consumed = true;

      this.blocklyLibraryRuntimeSignatures.set(projectPath, signature);

      this.currentPackageData = packageJson;
      this.currentBoardConfig = boardConfig;

      return true;
    } };
  }

  private async rebuildActiveBlocklyLibraryRuntime(
    projectPath: string,
    packageContent: string,
    runtimeSignature: string,
    retainedDocument?: unknown,
    assertOwner?: () => void,
  ): Promise<boolean> {
    return this.application.rebuildActiveBlocklyLibraryRuntime({
      projectPath,
      packageContent,
      runtimeSignature,
      previousRuntimeSignature: this.blocklyLibraryRuntimeSignatures.get(projectPath),
      retainedDocument,
      assertOwner,
    });
  }

  // A file: dependency can keep the same spec and version while its Blockly
  // runtime files change, so dependency metadata alone is not a valid identity.
  private getBlocklyLibraryRuntimeSignature(projectPath: string, packageContent: string): string {
    const packageJson = JSON.parse(packageContent);

    const dependencyEntries = Object.entries({
      ...(packageJson?.dependencies || {}),
      ...(packageJson?.devDependencies || {}),
      ...(packageJson?.optionalDependencies || {}),
    })
      .filter(([name]) => isAilyLibraryPackageName(name))
      .map(([name, version]) => [name, String(version ?? '')] as const)
      .sort(([a], [b]) => a.localeCompare(b));

    const language = this.translate.currentLang || this.translate.defaultLang || 'en';

    const runtimeFileNames = [
      'package.json',
      'block.json',
      'toolbox.json',
      'generator.js',
      window['path'].join('i18n', `${language}.json`),
    ];

    const libraryFileSignatures: Array<[string, string, string]> = [];

    const boardEntries = Object.entries({ ...(packageJson?.dependencies || {}), ...(packageJson?.devDependencies || {}) })
      .filter(([name]) => isAilyBoardPackageName(name)).sort(([a], [b]) => a.localeCompare(b));

    const boardFiles = boardEntries.flatMap(([name]) => ['package.json', 'board.json', 'menu.json'].map(file => {
      const filename = window['path'].join(projectPath, 'node_modules', name, file);

      return [name, file, window['fs'].existsSync(filename) ? window['fs'].md5Buffer(window['fs'].readFileSync(filename)) : 'missing'];
    }));

    for (const scope of AILY_PACKAGE_SCOPES) {
      const scopePath = window['path'].join(projectPath, 'node_modules', scope);

      if (window['fs'].existsSync(scopePath)) {
        const libraryDirectoryNames = window['fs'].readdirSync(scopePath)
          .filter((name: string) => name.startsWith('lib-'))
          .sort((a: string, b: string) => a.localeCompare(b));

        for (const directoryName of libraryDirectoryNames) {
          for (const fileName of runtimeFileNames) {
            const filePath = window['path'].join(scopePath, directoryName, fileName);

            const fileSignature = window['fs'].existsSync(filePath)
              ? window['fs'].md5Buffer(window['fs'].readFileSync(filePath))
              : 'missing';

            libraryFileSignatures.push([`${scope}/${directoryName}`, fileName, fileSignature]);
          }
        }
      }
    }

    return JSON.stringify({
      dependencyEntries,
      toolboxOrder: packageJson?.blocklyToolboxOrder || [],
      language,
      libraryFileSignatures,
      boardEntries, boardFiles, projectConfig: packageJson?.projectConfig || {}, compileBackend: this.getCompileBackendKey(),
    });
  }
  private async projectOpenInternal(projectPath = this.currentProjectPath, options: ProjectOpenOptions = {},
    onPreparation?: (session: ProjectDependencySession) => void, startupSignal?: AbortSignal): Promise<boolean> {
    const previousProjectPath = this.currentProjectPath;
    const previousReservation = this.activeProjectViewReservation;
    const activationReason = options.reason || (this.isSameProjectPath(previousProjectPath, projectPath) ? 'reload' : 'open');

    const isSwitchingProject = !!previousProjectPath
      && !this.isSameProjectPath(previousProjectPath, projectPath);

    const creation = options.createActivation;
    const startup = options.startupRestore;

    const superseded = () => Object.assign(new Error('A newer project navigation superseded startup restoration.'), {
      code: 'PROJECT_STARTUP_OPEN_SUPERSEDED',
    });

    const assertStartup = () => {
      if (startup && (this.projectNavigationIntentRevision || this.currentProjectPath)) throw superseded();
    };

    const checkCreation = async () => {
      try {
        creation?.assertCurrent();
      }

      catch (error) {
        if (isSwitchingProject || !previousProjectPath) await window['projectLock']?.release(projectPath);

        throw error;
      }
    };

    // 判断路径是否存在
    if (!this.electronService.exists(projectPath)) {
      this.removeRecentlyProject({ path: projectPath })
      this.message.error(this.translate.instant('PROJECT.PATH_NOT_EXIST'));

      return false;
    }

    // Reject before acquiring locks, closing windows, changing routes or publishing activation.
    if (!(await this.ensureProjectModeAllowed(projectPath))) return false;
    options.assertCopyCurrent?.();
    creation?.assertCurrent();
    assertStartup();

    const recovery = activationReason === 'abs-journal-reopen' ? options.recoveryReopen : undefined;

    if (activationReason === 'abs-journal-reopen' && !recovery) throw new Error('Journal reopen requires in-process recovery authority.');

    options.recoveryReopen?.assertCurrent();

    // Coder tabs keep their iframe and in-flight operations. Activating another
    // project only changes the host projection; it does not save or recreate editors.
    if (this.getProjectMode(projectPath) === 'coder') {
      if (startup) return false;

      const reload = activationReason === 'reload' || activationReason === 'chat-tool-reload';
      const retained = this.coderProjects.some(project => this.isSameProjectPath(project.path, projectPath));
      if (retained) this.assertActiveProjectDirectory(projectPath);
      if (reload && retained) {
        if (this.getCoderOperation(projectPath)) throw new Error('工程正在编译或上传，请等待完成后重新加载');

        if (activationReason !== 'chat-tool-reload' && options.saveBeforeReload !== false) {
          const saved = await this.application.dispatchProjectSave(projectPath, 15_000);

          if (!saved.success) throw new Error(saved.error || '重新加载前保存工程失败');
        }
        options.assertCopyCurrent?.();
        await this.stopProjectCommands(projectPath);
      }

      const view = window['projectLock'];
      const leavingBlockly = isSwitchingProject && this.getProjectMode(previousProjectPath) === 'blockly';
      const pending = view ? await view.tryAcquire(projectPath, { provisional: true }) : undefined;
      if (pending && !pending.ok) {
        if (options.interactive === false) throw projectViewOpenError(projectPath, pending);
        await this.reportProjectLockConflict(projectPath, pending);
        return false;
      }

      let selected = false;
      let attachment: ProjectStorageAttachment | undefined;

      try {
        creation?.assertCurrent();
        options.assertCopyCurrent?.();
        if (!retained) {
          if (findArduinoSketchEntry(projectPath)) prepareArduinoSketchProject(projectPath);

          try {
            ensureCoderProjectFile(projectPath);
          } catch (error) {
            // A legacy project can still be opened from its folder if launch file creation fails.
            console.warn('补齐 Coder 项目入口失败:', error);
          }
        }

        creation?.beginHandoff();

        if (leavingBlockly) {
          await this.stopProjectCommands(previousProjectPath);
          creation?.assertCurrent();
          options.assertCopyCurrent?.();
          if (!(await this.discardDepartingBlocklyProject(previousProjectPath, false, options.retainRecovery ? undefined : 'discard'))) return false;
        }
        options.assertCopyCurrent?.();
        const activeView = view ? await view.tryAcquire(projectPath) : undefined;

        if (activeView && !activeView.ok) throw projectViewOpenError(projectPath, activeView);
        attachment = activeView?.attachment ?? pending?.attachment;
        if (retained) this.assertActiveProjectDirectory(projectPath);
        selected = true;

        if (leavingBlockly) await this.releaseProjectViewLock(previousProjectPath, previousReservation);
      } finally {
        if (pending && !pending.alreadyHeld && !selected) {
          try { await view.release(projectPath, pending.viewToken); }
          catch (error) { console.warn('project-lock release after Coder activation failed:', error); }
        }
      }
      options.assertCopyCurrent?.();
      if (!retained) {
        this.registerCoderProject(projectPath, false, attachment);
        await this.restoreCoderWorkspaceTabs(projectPath);
      }
      options.assertCopyCurrent?.();
      const session = !retained || reload
        ? this.rememberDependencyBackend(this.dependencyLifecycle.beginPreparation(projectPath))
        : this.dependencyLifecycle.get(projectPath);

      if (session && (!retained || reload)) onPreparation?.(session);

      const context = this.getCoderProjectContext(projectPath);

      creation?.markActivated();
      this.setActiveProjectPath(projectPath, attachment);
      this.publishCoderProjectContext(context);
      void window['ipcRenderer']?.invoke?.('logger-set-project-path', projectPath).catch(() => undefined);
      this.electronService.setTitle(`${this.configService.getApplicationName()} - ${context.currentPackageData.name}`);
      this.projectActivationSubject.next({ path: projectPath, previousPath: previousProjectPath, reason: activationReason, sessionResource: options.sessionResource ?? null });
      await context.syncCurrentBoardConfig(session);

      if (session) this.assertProjectDependencySession(session);

      // The retained Coder frame reloads from projectActivation$, independently
      // of navigation. Angular skips an already-active URL with `false`; that
      // is not a refused project reload. A different route must still navigate.
      const targetRoute = this.router.createUrlTree(['/main/code-editor-pro'], { queryParams: { path: projectPath } });

      const opened = this.router.isActive(targetRoute, { paths: 'exact', queryParams: 'exact', fragment: 'ignored', matrixParams: 'ignored' })
        || await this.router.navigate(['/main/code-editor-pro'], { queryParams: { path: projectPath }, replaceUrl: true });

      if (opened && attachment && this.isSameProjectPath(this.currentProjectPath, projectPath)) {
        this.backfillProjectCloudIgnore(projectPath, attachment);
      }

      return opened;
    }

    const originalOpen = this.projectOpenTask;
    const abiIsExist = this.getProjectMode(projectPath) === 'blockly';
    const prepareBeforeHandoff = abiIsExist && isSwitchingProject && !creation && !recovery;
    const navigation = prepareBeforeHandoff ? options.navigation?.transition : undefined;
    const rendererGeneration = this.electronService.currentRendererGeneration;
    // A Coder tab remains open while Blockly is selected. Its lease must not participate in the source retirement.
    const retainedCoderView = this.coderProjects.some(folder => this.isSameProjectPath(folder.path, previousProjectPath));

    const reservation: ProjectViewReservation | undefined = navigation && !retainedCoderView && rendererGeneration > 0 && window['projectLock']?.navigate
      ? { requestId: options.navigation!.requestId, rendererGeneration, sourceProject: previousProjectPath, projectPath }
      : undefined;

    let promoted = false;
    let targetDirectory: ProjectStorageAttachment | undefined;
    const sourceView = this.projectViewRevision;

    const assertSourceView = () => {
      options.assertCopyCurrent?.();
      navigation?.assertCurrent();

      if (prepareBeforeHandoff && (this.currentProjectPath !== previousProjectPath || this.projectViewRevision !== sourceView))
        throw Object.assign(new Error('The original view changed during target preparation.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
    };

    let ownsNewTargetLock = false;
    let targetViewToken: string | undefined;

    const releasePreparedTargetLock = async () => {
      if (reservation) {
        if (promoted) return;

        try { await window['projectLock'].navigate('release', reservation, { pendingOnly: true }); }
        catch (error) { console.warn('project-lock release after open preparation:', error); }

        return;
      }

      if (!ownsNewTargetLock) return;

      ownsNewTargetLock = false;

      // A stopped task can outlive its renderer lease. A newer open of the
      // same target now owns the shared native view lock.
      if (this.isSameProjectPath(projectPath, this.currentProjectPath)
        || this.projectOpenTask && this.projectOpenTask !== originalOpen
          && (!startup || this.projectOpenTask.startupRestore !== startup)
          && this.isSameProjectPath(projectPath, this.projectOpenTask.path)) return;

      try { await window['projectLock']?.release(projectPath, targetViewToken); }
      catch (error) { console.warn('project-lock release after open preparation:', error); }
    };

    const beginPreparation = () => {
      const session = this.rememberDependencyBackend(this.dependencyLifecycle.beginPreparation(projectPath));

      onPreparation?.(session);

      return session;
    };

    let preparedSession: ProjectDependencySession | undefined;

    try {
      if (this.electronService.isElectron && window['projectLock']) {
        const provisional = prepareBeforeHandoff ? { provisional: true } : undefined;
        assertSourceView();

        const work = reservation
          ? window['projectLock'].navigate('reserve', reservation)
          : window['projectLock'].tryAcquire(projectPath, provisional);
        const r = await (reservation ? navigation!.wait(work) : work);
        if (!r.ok && startup) return false;
        if (!r.ok && recovery) throw new Error('Recovered project ownership changed; no project lock was forced.');
        if (!r.ok && options.interactive === false) throw projectViewOpenError(projectPath, r);

        if (!r.ok) {
          await this.reportProjectLockConflict(projectPath, r);
          return false;
        }

        targetDirectory = r.attachment;
        if (creation || startup || prepareBeforeHandoff || options.assertCopyCurrent) {
          ownsNewTargetLock = !r.alreadyHeld;
          targetViewToken = r.viewToken;
          try { creation?.assertCurrent(); options.assertCopyCurrent?.(); assertStartup(); }
          catch (error) { if (!prepareBeforeHandoff) await releasePreparedTargetLock(); throw error; }
        }
      }

      if (creation || prepareBeforeHandoff) {
        const session = beginPreparation();

        const check = () => {
          creation?.assertCurrent();
          assertSourceView();
          this.assertProjectDirectory(projectPath, targetDirectory);
          this.assertProjectDependencySession(session);
        };

        const abort = () => {
          this.dependencyLifecycle.release(session);
          void releasePreparedTargetLock();
        };

        creation?.signal.addEventListener('abort', abort, { once: true });

        try {
          check();

          const preparing = this.application.settleEnvironmentBeforeOpen?.(projectPath, check, navigation?.signal);

          if (preparing) await (navigation ? navigation.wait(preparing) : preparing);

          check();

          preparedSession = session;

          if (creation && (previousProjectPath || this.router.url.startsWith('/main/blockly-editor'))) creation.beginHandoff();
        } catch (error) {
          if (creation) this.dependencyLifecycle.release(session);
          if (!prepareBeforeHandoff) await releasePreparedTargetLock();

          throw error;
        } finally {
          creation?.signal.removeEventListener('abort', abort);
        }
      }

      const closeGraph = () => this.application.closeConnectionGraphWindows();

      if (isSwitchingProject && !(await (navigation ? navigation.wait(closeGraph()) : closeGraph()))) {
        if (!prepareBeforeHandoff && this.electronService.isElectron && window['projectLock']
          && !this.coderProjects.some(project => this.isSameProjectPath(project.path, projectPath))) {
          try {
            await window['projectLock'].release(projectPath);
          } catch (e) {
            console.warn('project-lock release after window close failure:', e);
          }
        }

        this.warnConnectionGraphWindowCloseFailure();

        return false;
      }

      assertSourceView();
      navigation?.beginHandoff();

      if (creation && previousProjectPath) await checkCreation();

      if (recovery) {
        const libraries = await window['libraryDependencies']?.status(projectPath);

        recovery.assertCurrent();

        if (!libraries || libraries.dirty !== false || libraries.busy !== false) {
          throw new Error('Library state changed before recovered workspace activation; all edits were retained.');
        }

        // The lifecycle gate already excludes new project tasks. Retire only its
        // proven-idle dependency session; do not send process-stop/cancel commands.
        const idle = this.dependencyLifecycle.get(projectPath);

        if (idle) this.dependencyLifecycle.release(idle);
      } else if (previousProjectPath && !this.coderProjects.some(folder => this.isSameProjectPath(folder.path, previousProjectPath))) {
        try {
          await this.stopProjectCommands(previousProjectPath);
        } catch (error) {
          if (!prepareBeforeHandoff && isSwitchingProject) await window['projectLock']?.release(projectPath);

          this.message.warning((error as Error).message);

          return false;
        }
      }

      if (!recovery && previousProjectPath
        && !this.coderProjects.some(folder => this.isSameProjectPath(folder.path, previousProjectPath))) {
        const reconcilesHistory = activationReason === 'chat-tool-reload'
          && this.isSameProjectPath(previousProjectPath, projectPath);

        if (creation) await checkCreation();

        const recoveryMode = !isSwitchingProject ? 'reload' : options.retainRecovery ? undefined : 'discard';

        if (!(await this.discardDepartingBlocklyProject(previousProjectPath, reconcilesHistory, recoveryMode))) {
          if (!prepareBeforeHandoff && isSwitchingProject) await window['projectLock']?.release(projectPath);

          return false;
        }
      }

      if (activationReason === 'chat-tool-reload' && !this.isSameProjectPath(previousProjectPath, projectPath)) {
        await this.discardLibraryChanges(projectPath, true);
      }

      if (prepareBeforeHandoff && this.electronService.isElectron && window['projectLock']) {
        assertSourceView();
        this.assertProjectDependencySession(preparedSession!);

        const selected = reservation
          ? await this.observeProjectViewPromotion(reservation)
          : await window['projectLock'].tryAcquire(projectPath);

        if (!selected.ok || reservation && selected.selected !== true) throw projectViewOpenError(projectPath, selected);

        this.assertProjectDirectory(projectPath, targetDirectory);
        assertSourceView();

        if (reservation) this.activeProjectViewReservation = reservation;

        promoted = true;
      }

      if (!reservation && this.electronService.isElectron
        && previousProjectPath
        && !this.isSameProjectPath(previousProjectPath, projectPath)
        && window['projectLock']
        && !this.coderProjects.some(folder => this.isSameProjectPath(folder.path, previousProjectPath))) {
        try {
          await this.releaseProjectViewLock(previousProjectPath, previousReservation);
        } catch (e) {
          console.warn('project-lock release:', e);
        }
      }
    } finally {
      if (prepareBeforeHandoff && !promoted) await releasePreparedTargetLock();
    }

    const session = preparedSession ?? beginPreparation();
    let startupViewId: string | undefined;

    const recordNavigation = async () => {
      try {
        const navigation = await window['projectLock'].recordActive(projectPath, startup);

        if (startup) {
          if (navigation?.ok !== true) throw superseded();

          startupViewId = navigation.activationViewId;

          assertStartup();
        }

        if (navigation?.ok !== true) console.warn('Project crash navigation could not be recorded:', navigation);

        else if (typeof navigation.recoverySessionId === 'string') {
          this.recoveredCreateSession = { project: projectPath, sessionId: navigation.recoverySessionId };
        }
      } catch (error) {
        if (startup) throw error;

        console.warn('Project crash navigation could not be recorded:', error);
      }

      this.assertProjectDependencySession(session);
    };

    try {
      const guard = () => {
        options.assertCopyCurrent?.();
        this.assertProjectDirectory(projectPath, targetDirectory);
        this.assertProjectDependencySession(session);
        assertStartup();
      };

      const preparing = () => { guard(); recovery?.assertCurrent(); };

      if (!preparedSession && abiIsExist) {
        preparing();
        await this.application.settleEnvironmentBeforeOpen?.(projectPath, preparing, startupSignal);
        preparing();
      }

      if (!creation && !startup && !recovery) this.beginBlocklyProjectLoad(projectPath);
      if (!creation && abiIsExist && window['projectLock']?.recordActive) await recordNavigation();

      if (recovery) {
        // This is the last point before disposing the source editor. Its
        // session token changes on purpose when the accepted reopen proceeds.
        recovery.assertCurrent();
        this.beginBlocklyProjectLoad(projectPath);
      }

      if (abiIsExist && this.router.url.startsWith('/main/blockly-editor')) {
        // Dispose the reused editor before currentProjectPath changes.
        await this.router.navigate(['/main/guide'], { replaceUrl: true });
      }

      guard();
    } catch (error) {
      if (startup) {
        this.dependencyLifecycle.release(session);

        if (startupViewId) {
          try { await window['projectLock']?.clearActive?.(projectPath, { expectedViewId: startupViewId }); }
          catch (clearError) { console.warn('Project crash navigation could not be cleared:', clearError); }
        }

        await releasePreparedTargetLock();
      }
      else if (options.assertCopyCurrent && !promoted) await releasePreparedTargetLock();
      throw error;
    }

    let createNavigationRecorded = false;

    // 更新当前项目路径和包数据
    if (creation) {
      try {
        creation.assertCurrent();

        if (abiIsExist && creation.recordActivation) {
          // Once the exact handoff is durable, Stop must settle that request instead of revoking it.
          creation.beginHandoff();

          try { createNavigationRecorded = await creation.recordActivation(); }
          catch (error) { console.warn('Original create navigation could not be recorded:', error); }

          this.assertProjectDependencySession(session);
        }

        creation.markActivated();
      }

      catch (error) {
        this.dependencyLifecycle.release(session);
        await releasePreparedTargetLock();

        throw error;
      }
    }

    if (creation || startup) this.beginBlocklyProjectLoad(projectPath);

    this.closedRestartSession = undefined;

    this.assertProjectDirectory(projectPath, targetDirectory);
    this.setActiveProjectPath(projectPath, targetDirectory);
    await options.onViewActivated?.(projectPath, this.projectViewRevision);
    void window['ipcRenderer']?.invoke?.('logger-set-project-path', projectPath).catch(() => undefined);

    this.projectActivationSubject.next({
      path: projectPath,
      previousPath: previousProjectPath,
      reason: activationReason,
      sessionResource: options.sessionResource ?? null,
    });

    if (creation && abiIsExist && !createNavigationRecorded && window['projectLock']?.recordActive) await recordNavigation();

    if (activationReason === 'reload' || activationReason === 'chat-tool-reload') {
      // Angular ignores navigation to the exact same route and query params. Move off the
      // editor first so its services/workspace are destroyed and the project is really
      // rebuilt from disk instead of remaining in the loading state until the timeout.
      await this.router.navigate(['/main/guide'], { skipLocationChange: true });
      this.assertProjectDependencySession(session);
    }

    let navigationCompleted: boolean;

    if (abiIsExist) {
      // 打开blockly编辑器
      navigationCompleted = await this.router.navigate(['/main/blockly-editor'], {
        queryParams: {
          path: projectPath
        },
        replaceUrl: true
      });
    } else {
      // 打开代码编辑器
      navigationCompleted = await this.router.navigate(['/main/code-editor-pro'], {
        queryParams: {
          path: projectPath
        },
        replaceUrl: true
      });
    }

    this.assertProjectDependencySession(session);

    if (!navigationCompleted) {
      this.stateSubject.next('error');

      throw new Error(`Project editor navigation was not completed: ${projectPath}`);
    }

    await this.waitForProjectOpenCompletion(projectPath, session);

    if (abiIsExist && targetDirectory && this.isSameProjectPath(this.currentProjectPath, projectPath)) {
      this.backfillProjectCloudIgnore(projectPath, targetDirectory);
    }

    return true;
  }

  private waitForProjectOpenCompletion(projectPath: string, session?: ProjectDependencySession): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let subscription: { unsubscribe: () => void } | null = null;

      const finish = (error?: Error) => {
        if (settled) {
          return;
        }

        settled = true;

        clearTimeout(timeoutId);
        session?.signal.removeEventListener('abort', onAbort);
        subscription?.unsubscribe();

        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };

      const onAbort = () => finish(Object.assign(new Error('项目依赖准备已取消。'), { code: 'PROJECT_DEPENDENCY_CANCELLED' }));
      const started = Date.now();
      const progress = this.isSameProjectPath(projectPath, this.loadingBlocklyProjectPath)
        ? this.blocklyLoadProgress : undefined;
      const idleLimit = 120_000;
      const checkTimeout = () => {
        if (settled) return;
        // Loading a large graph can span several idle windows. Only the same
        // open may extend its wait, and never beyond the overall deadline.
        if (progress && progress === this.blocklyLoadProgress && this.stateSubject.value === 'loading') {
          const remaining = Math.min(started + 300_000, progress.at + idleLimit) - Date.now();
          if (remaining > 0) { timeoutId = setTimeout(checkTimeout, remaining); return; }
        }
        const error = new Error(`项目加载超时: ${projectPath}`);

        this.markBlocklyProjectLoadFailed(projectPath, error.message);
        finish(error);
        console.warn('[ProjectService] project open completion timed out:', projectPath);
      };
      let timeoutId = setTimeout(checkTimeout, idleLimit);

      if (session?.signal.aborted) { onAbort(); return; }

      session?.signal.addEventListener('abort', onAbort, { once: true });

      subscription = this.stateSubject.subscribe((state) => {
        const isBlocklyProject = this.getProjectMode(projectPath) === 'blockly';

        if (!isBlocklyProject && state === 'loaded') {
          finish();

          return;
        }

        const status = this.getBlocklyProjectLoadStatus(projectPath);

        if (state === 'error' && status.error) {
          const failure = this.blocklyProjectLoadFailure;
          finish(Object.assign(new Error(status.error), { code: failure?.code,
            ...(failure?.blocklyProjectLoadNotice ? { blocklyProjectLoadNotice: true } : {}) }));
          return;
        }

        if (!status.ready) {
          return;
        }

        finish();
      });

      if (settled) {
        subscription.unsubscribe();
      }
    });
  }

  private saveReceipts?: ProjectSaveReceipts;
  private saveRequestSequence = 0;

  private get projectSaveReceipts(): ProjectSaveReceipts {
    return this.saveReceipts ??= new ProjectSaveReceipts({
      durableOnly: project => window['fs']?.nativeSaveReceiptVersion === 2 && this.getProjectMode(project) !== 'coder',
      settledIdentities: window['fs']?.projectSaveIdentities,
      durableLookup: (path, request) => {
        const observe = this.application.observeProjectPublication;

        if (!observe) return Promise.reject(Object.assign(new Error('The document publication observer is unavailable.'),
          { code: 'PROJECT_SAVE_DURABILITY_UNAVAILABLE' }));

        return observe.call(this.application, path, request);
      },
    });
  }

  private saveContext(path: string): readonly unknown[] {
    const session = this.dependencyLifecycle.get(path);

    return [session, session?.signal.aborted, this.getProjectMode(path)];
  }

  /** The observer may disconnect; the admitted task still owns its real save. */
  startProjectSaveReceipt(path: string, request: ProjectSaveRequest,
    run: () => Promise<Record<string, any>>,
    rejectBeforeWriter?: (failure: { code: string; message: string }) => Promise<Record<string, any>>): Promise<ProjectSaveReceiptResponse> {
    const context = this.saveContext(path);

    return this.projectSaveReceipts.start(path, request, context, this.guardSaveContext(path, context, run, rejectBeforeWriter));
  }

  getProjectSaveReceipt(path: string, request: ProjectSaveRequest): Promise<ProjectSaveReceiptResponse> {
    return this.projectSaveReceipts.status(path, request);
  }

  /** A new host is only a reader of the original durable publication. */
  async observeProjectPublication(path: string, request: ProjectSaveRequest, originalTargetPid: number): Promise<ProjectSaveReceiptResponse> {
    if (request.version !== 2 || !Number.isSafeInteger(originalTargetPid) || originalTargetPid <= 0)
      throw Object.assign(new Error('A durable observation requires the original v2 request and executor.'),
        { code: 'PROJECT_SAVE_RECEIPT_INVALID' });

    return this.projectSaveReceipts.status(path, request, async (project, original) =>
      await this.application.observeProjectPublication?.(project, original, originalTargetPid) ?? null);
  }

  private guardSaveContext(path: string, context: readonly unknown[], run: () => Promise<Record<string, any>>,
    rejectBeforeWriter?: (failure: { code: string; message: string }) => Promise<Record<string, any>>) {
    return async () => {
      const current = this.saveContext(path);

      if (current[1] === true || context.some((value, i) => value !== current[i])) {
        const failure = { code: 'PROJECT_SAVE_RECEIPT_CONTEXT_STALE',
          message: 'The original save project session changed before execution. No save was started.' };

        if (rejectBeforeWriter) return rejectBeforeWriter(failure);

        throw Object.assign(new Error(failure.message), { code: failure.code });
      }

      return run();
    };
  }

  // Manual save and exit retain their original completion, not an Action timer.
  save(path = this.currentProjectPath, _feedbackTimeoutMs?: number, publicationRequest?: ProjectSaveRequest): Promise<ProjectSaveDispatchResult & { path?: string; saveReceipt?: ProjectSaveReceipt }> {
    return this.saveWithPresentation(path, publicationRequest, false);
  }

  /** Same durable publication as manual save, without foreground progress or success messages. */
  saveInBackground(path = this.currentProjectPath): ReturnType<ProjectService['save']> {
    return this.saveWithPresentation(path, undefined, true);
  }

  private async saveWithPresentation(path: string, publicationRequest: ProjectSaveRequest | undefined, background: boolean): ReturnType<ProjectService['save']> {
    if (!path) return { success: false, error: '没有可保存的项目', path };
    const coder = this.getProjectMode(path) === 'coder';
    try { this.assertActiveProjectDirectory(path); }
    catch (error) {
      if (coder) this.operationFailures?.report?.({ operation: 'project_save', title: 'Coder 工程保存失败',
        error, projectPath: path, stage: 'project-attachment' });
      return { success: false, path, code: (error as { code?: string }).code,
        error: error instanceof Error ? error.message : String(error) };
    }
    if (!coder) {
      try { requireProjectProgramPublication(); }
      catch (error) { return { success: false, path, code: (error as any)?.code,
        error: error instanceof Error ? error.message : String(error) }; }
    }

    const context = this.saveContext(path);

    this.saveRequestSequence = (this.saveRequestSequence ?? 0) + 1;
    const durable = window['fs']?.nativeSaveReceiptVersion === 2 && !coder;
    const request: ProjectSaveRequest = publicationRequest ?? { version: durable ? 2 : 1, operation: 'project_save',
      requestId: durable ? `pub2-${crypto.randomUUID()}` : `ui-save-${Date.now().toString(36)}-${this.saveRequestSequence}` };

    const response = await this.projectSaveReceipts.execute(path, request, context,
      this.guardSaveContext(path, context, () => this.saveProjectActual(path, durable ? request : undefined, background)));

    const result = response.result;
    if (!result) {
      const failure = { success: false, path, saveReceipt: response.saveReceipt,
        code: response.code ?? 'PROJECT_SAVE_PUBLICATION_PENDING',
        ...(response.diagnostic ? { diagnostic: response.diagnostic } : {}),
        error: 'The original save has not produced a durable terminal result. It was not started again.' };
      if (coder) this.operationFailures?.report?.({ operation: 'project_save', title: 'Coder 工程保存结果待确认', error: failure,
        projectPath: path, stage: 'observe-save', target: { requestId: request.requestId, state: response.saveReceipt.state } });
      return failure;
    }
    const success = result['success'] === true || request.version === 2 && result['ok'] === true
      && result['projectSaved'] === true && result['partial'] !== true;
    if (success && !background && result['partial'] !== true) this.projectSaveCompleted?.next(path);
    return { ...result, success, path, saveReceipt: response.saveReceipt };
  }

  private async saveProjectActual(path: string, request?: ProjectSaveRequest, background = false): Promise<ProjectSaveDispatchResult & { path?: string }> {
    if (!path) return { success: false, error: '没有可保存的项目', path };

    if (this.isProjectOpening && this.getProjectMode(path) !== 'coder') {
      return Promise.resolve({
        success: false,
        error: 'project is loading',
        path,
      });
    }

    if (this.getProjectMode(path) !== 'coder'
      && window['path']?.isExists?.(window['path'].join(path, 'project.abi'))) {
      const loadStatus = this.getBlocklyProjectLoadStatus(path);

      if (!loadStatus.ready) {
        return Promise.resolve({
          success: false,
          error: loadStatus.error
            ? `project load failed: ${loadStatus.error}`
            : `project is not ready for save (state=${loadStatus.state})`,
          path,
        });
      }
    }

    const session = this.dependencyLifecycle.get(path);
    const current = () => this.currentProjectPath === path && this.dependencyLifecycle.get(path) === session && !session?.signal.aborted;

    if (current() && !background) this.stateSubject.next('saving');

    let outcome: Partial<ProjectSaveOutcome> = {};
    let stage = 'prepare-save';
    let coderSave: ProjectSaveDispatchResult['coderSave'];
    const resolveAttachment = this.getProjectMode(path) === 'coder'
      ? this.operationFailures?.captureProjectResolution?.('project_save', 'project-attachment', path) : undefined;
    try {
      this.assertActiveProjectDirectory(path);

      if (await this.prepareResolvedLibraryChangesForSave(path) && this.getProjectMode(path) !== 'coder') await this.ensureBlocklyLibraryRuntimeReady(path);

      this.assertActiveProjectDirectory(path);
      stage = 'editor-dispatch';
      const result = background ? await this.application.dispatchProjectSave(path, 0, request, true)
        : request ? await this.application.dispatchProjectSave(path, 0, request)
        : await this.application.dispatchProjectSave(path, 0);
      coderSave = result?.coderSave;
      if (result?.projectSaved !== undefined) outcome = { ...result };

      if (result?.success !== true) throw Object.assign(new Error(result?.error || '编辑器未确认保存成功'),
        typeof result?.code === 'string' ? { code: result.code } : {});

      // Saving an inactive Coder tab is valid. Its acknowledgement must not
      // change a replacement project's status or read that project's manifest.
      if (current() && this.projectDirectoryMatches(path, this.activeProjectDirectory)) {
        stage = 'read-saved-manifest';
        const manifest = await this.getPackageJson();

        if (current()) {
          this.currentPackageData = manifest;

          if (!background) this.stateSubject.next('saved');
        }
      }
      if (result.partial !== true) resolveAttachment?.();
      return { ...outcome, success: true, path };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      console.warn('项目保存失败:', message);
      if (this.getProjectMode(path) === 'coder' && !coderSave?.failureReported) {
        this.operationFailures?.report?.({ operation: 'project_save', title: 'Coder 工程保存失败', error, projectPath: path,
          stage: coderSave?.stage ?? stage, target: { editorSaved: coderSave?.editorSaved ?? stage === 'read-saved-manifest' } });
      }
      if (current() && !background) this.stateSubject.next(outcome.projectSaved ? 'saved' : 'error');

      return { ...outcome, success: false, error: message, path,
        ...(coderSave ? { coderSave } : {}),
        ...(typeof (error as { code?: unknown })?.code === 'string' ? { code: (error as { code: string }).code } : {}) };
    }
  }

  /** UI and Agent callers share the same application-owned, token-bound resolver. */
  async inspectSaveConflict(path = this.currentProjectPath): Promise<ProjectConflictOffer | undefined> {
    const unchanged = this.captureCurrentProjectGuard();

    this.assertSaveConflictScope(path, unchanged);

    if (!this.application.inspectBlocklyConflict) return undefined;

    const offer = await this.application.inspectBlocklyConflict(path);

    this.assertSaveConflictScope(path, unchanged);

    if (!isProjectConflictOffer(offer, path)) throw Object.assign(new Error('保存冲突检查未返回当前项目的有效凭据。'),
      { code: 'PROJECT_CONFLICT_INVALID' });

    return Object.freeze({ project: offer.project, token: offer.token });
  }

  async resolveSaveConflict(path: string, choice: ProjectConflictChoice, token: string): Promise<ProjectConflictResolution> {
    const unchanged = this.captureCurrentProjectGuard();

    this.assertSaveConflictScope(path, unchanged);

    if (!isProjectConflictChoice(choice) || !isProjectConflictOffer({ project: path, token }, path)) {
      throw Object.assign(new Error('保存冲突选择或凭据无效，请重新检查当前项目。'), { code: 'PROJECT_CONFLICT_INVALID' });
    }

    if (!this.application.resolveBlocklyConflict) throw Object.assign(new Error('当前宿主不支持受保护的保存冲突处理。'),
      { code: 'PROJECT_CONFLICT_UNAVAILABLE' });

    this.stateSubject.next('saving');

    try {
      const result = await this.application.resolveBlocklyConflict(path, choice, token);

      this.assertSaveConflictScope(path, unchanged);

      if (!isProjectConflictResolution(result, path, choice)) throw Object.assign(new Error('保存冲突处理结果未经确认，原数据与恢复记录已保留。'),
        { code: 'PROJECT_CONFLICT_UNCONFIRMED' });

      if (!result.projectSaved || result.partial) throw projectSaveOutcomeError(result);

      this.stateSubject.next('saved');
      this.projectSaveCompleted?.next(path);
      return result;
    } catch (error) {
      if (unchanged() && path === this.currentProjectPath) this.stateSubject.next('error');

      throw error;
    }
  }

  private assertSaveConflictScope(path: string, unchanged: () => boolean): void {
    if (!path || path !== this.currentProjectPath || !unchanged() || this.getProjectMode(path) !== 'blockly'
      || this.isProjectOpening) throw Object.assign(new Error('项目或加载会话已变化，未执行保存冲突处理。'),
        { code: 'PROJECT_CONFLICT_CONTEXT_CHANGED' });
  }

  getSaveAsBlockMessage(): string | undefined {
    return this.application.hasRunningAi?.() ? this.translate.instant('PROJECT.SAVE_AS_AI_BUSY') : undefined;
  }

  private assertSaveAsAvailable(): void {
    const blocked = this.getSaveAsBlockMessage();

    if (blocked) throw new Error(blocked);
  }

  async saveAs(path: string): Promise<ProjectSaveAsOutcome | void> {
    this.assertSaveAsAvailable();

    const sourceProjectPath = this.currentProjectPath;

    if (this.getProjectMode(sourceProjectPath) === 'coder') {
      await this.saveCoderAs(sourceProjectPath, path);

      return;
    }

    return this.saveBlocklyCopy(path, 'save-as');
  }

  /** An explicit target-only recovery, never a bypass to save the source. */
  saveRecoveryAs(path: string, options?: ProjectRecoveryCopyOptions): Promise<ProjectSaveAsOutcome> {
    if (this.getProjectMode(this.currentProjectPath) !== 'blockly') {
      return Promise.reject(new Error('Recovery copies require the active Blockly project.'));
    }

    return this.saveBlocklyCopy(path, 'recovery', undefined, options);
  }

  /** Open-for-recovery never loads or migrates a closed source in place. Its
   * complete saved document is copied first; only the independent target opens. */
  saveClosedRecoveryAs(source: string, target: string): Promise<ProjectSaveAsOutcome> {
    if (!source || this.getProjectMode(source) !== 'blockly')
      return Promise.reject(new Error('Closed recovery requires a saved Blockly source.'));

    this.assertClosedRecoverySource(source);

    return this.saveBlocklyCopy(target, 'recovery', source);
  }

  private assertClosedRecoverySource(source: string): void {
    if (this.currentProjectPath || this.coderProjects.length || this.isProjectOpening
      || this.isProjectTransitionInProgress(source) || this.application.hasActiveProjectMutation(source)
      || this.application.hasActiveBlocklyBuildOrUpload(source) || this.dependencyLifecycle.isBusy(source))

      throw Object.assign(new Error('Recovery opening must not replace a live view or bypass an active source owner.'),
        { code: 'PROJECT_RECOVERY_OPEN_BUSY' });
  }

  hasSavedRecoveryTarget(path = this.currentProjectPath): boolean {
    return this.savedRecoveryTargets.has(path);
  }

  /** Same-project recovery owns its own exact request. A lost response can only
   * observe that request; it cannot replay navigation or apply an AI candidate. */
  recoverFailedBlocklyProject(requestId: string, observe = false,
    recoverReadyProject?: (assertCurrent: () => void) => Promise<Record<string, any>>,
    prepareRecovery?: (assertCurrent: () => void) => Promise<void>,
    originalProject?: string): Promise<Record<string, any>> {
    const path = observe && originalProject ? originalProject : this.currentProjectPath;

    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,96}$/.test(requestId) || !path)
      return Promise.resolve({ ok: false, operation: 'abs_recovery', code: 'ABS_REQUEST_INVALID', project: path });

    const currentResult = (task: Promise<Record<string, any>>) => task.then(result => {
      const sameProject = this.currentProjectPath === path;
      const status = this.getBlocklyProjectLoadStatus(path);
      const generation = this.electronService?.currentRendererGeneration;

      return withCurrentProjectRecoveryStatus(result, {
        version: 1, project: path, sameProject, ready: sameProject && status.ready,
        projectSessionId: sameProject ? projectDataRuntime.getSessionToken() : null,
        ...(Number.isSafeInteger(generation) ? { rendererGeneration: generation } : {}),
        loadStatus: { ...status, project: path, ready: sameProject && status.ready },
      });
    });

    const receipts = this.failedLoadRecoveries ??= new Map();
    const original = receipts.get(requestId);

    if (original?.task) return this.isSameProjectPath(original.path, path) ? currentResult(original.task) :
      Promise.resolve({ ok: false, operation: 'abs_recovery', code: 'PROJECT_RECOVERY_CONTEXT_STALE', project: path });

    const owner: ProjectRecoveryOwner = { path, stopped: false };
    const view = this.projectViewRevision, session = projectDataRuntime.getSessionToken(), generation = this.electronService?.currentRendererGeneration;

    const current = () => {
      const pendingStop = this.pendingRecoveryStops?.get(requestId);

      if (owner.stopped || pendingStop && pendingStop.until > Date.now() && sameRecoveryAttachment(owner.attachment, pendingStop.attachment))
        throw Object.assign(new Error('The original recovery was stopped.'), { code: 'PROJECT_RECOVERY_CANCELLED' });

      if (this.currentProjectPath !== path || this.projectViewRevision !== view
        || projectDataRuntime.getSessionToken() !== session || this.electronService?.currentRendererGeneration !== generation)
        throw Object.assign(new Error('The original recovery view is no longer current.'), { code: 'PROJECT_RECOVERY_CONTEXT_STALE' });

      const capture = window['fs']?.captureProjectAttachment;

      if (owner.attachment && capture) {
        let attached = false;

        try { attached = sameRecoveryAttachment(owner.attachment, capture(path)); }
        catch { /* A missing path cannot retain the original physical authority. */ }

        if (!attached) throw Object.assign(new Error('The original recovery attachment changed.'), { code: 'PROJECT_RECOVERY_CONTEXT_STALE' });
      }
    };

    if (!observe) receipts.set(requestId, owner);

    const task = (async () => {
      const receipt = { version: 2, requestId, action: 'recover_project', candidateApplied: false };
      const journal = new ProjectRecoveryRequests(path, observe ? () => {} : current);
      let owned = false;

      const unknown = () => ({ ok: false, operation: 'abs_recovery', project: path, receipt, recoveryState: 'unknown',
        code: 'PROJECT_RECOVERY_REQUEST_UNKNOWN', candidateApplied: false,
        loadStatus: this.getBlocklyProjectLoadStatus(path),
        message: 'The original recovery has no completed receipt. Inspect the current project; no recovery was replayed.' });

      try {
        if (!observe) owner.attachment = (await openProjectRecoveryBackup(path, current)).attachment;

        const previous = await journal.observe(requestId, observe && !this.isSameProjectPath(path, this.currentProjectPath));

        if (previous.result) return { ...previous.result, recoveryObservation: { durable: true, resultKnown: true } };

        if (observe || previous.started || !await journal.begin(requestId, attachment => {
          if (owner.attachment && !sameRecoveryAttachment(owner.attachment, attachment))
            throw Object.assign(new Error('The original recovery attachment changed.'), { code: 'PROJECT_RECOVERY_CONTEXT_STALE' });
        })) return unknown();

        owned = true;

        await prepareRecovery?.(current);
        current();

        const outcome = await (recoverReadyProject ? recoverReadyProject(current) : this.recoverSavedBlocklyView(path, current));

        const result = { ...outcome, operation: 'abs_recovery', project: path, receipt,
          recoveryState: outcome['ready'] ? 'completed' : 'failed', candidateApplied: false };

        try { await journal.complete(requestId, result); }
        catch { return { ...unknown(), code: 'PROJECT_RECOVERY_RECEIPT_UNCERTAIN' }; }

        return { ...result, recoveryObservation: { durable: true, resultKnown: true } };
      } catch (error) {
        const result = { ok: false, operation: 'abs_recovery', project: path, receipt, recoveryState: 'failed', candidateApplied: false,
          code: typeof (error as any)?.code === 'string' ? (error as any).code : 'PROJECT_RECOVERY_LOAD_FAILED',
          message: error instanceof Error ? error.message : String(error) };

        if (owned) {
          try { await journal.complete(requestId, result); }
          catch { return { ...unknown(), code: 'PROJECT_RECOVERY_RECEIPT_UNCERTAIN' }; }
        }

        return owned ? { ...result, recoveryObservation: { durable: true, resultKnown: true } } : result;
      }
    })();

    if (!observe) {
      owner.task = task;

      void task.then(() => { if (receipts.get(requestId) === owner) receipts.delete(requestId); });
    }

    return currentResult(task);
  }

  private async recoverSavedBlocklyView(path: string, assertCurrent: () => void): Promise<Record<string, any>> {
    const check = () => { assertCurrent(); this.assertSavedRecoveryContext(path); };

    check();

    // Fresh byte-bound repair admission belongs to this failed activation.
    let saved = await this.savedRecoveryTargets.inspect(path, check);

    if (!saved) {
      check();

      const fragment = await this.application.captureBlocklyRecoveryFragment?.(path) ?? { error: 'Partial view capture is unavailable.' };
      const snapshot = await captureProjectDiskRecovery(path, check, fragment);

      try {
        const outcome = await snapshot.publish(path);

        if (snapshot.activationBlocked) throw new Error(snapshot.activationBlocked.message);

        await this.savedRecoveryTargets.remember({ ...outcome, project: path, sourceProject: path, activated: false }, check);
      } finally { snapshot.dispose(); }

      saved = await this.savedRecoveryTargets.inspect(path, check);
    }

    if (!saved) throw new Error('No complete current saved document could be verified.');

    check();

    const result = await this.reloadSavedRecoveryTarget(path, assertCurrent);

    return result.ready ? { ...result } : { ...result, code: 'PROJECT_RECOVERY_LOAD_FAILED',
      message: result.loadStatus?.error ?? result.message ?? 'The same project is not ready.' };
  }

  async cancelFailedBlocklyProject(path: string, requestId: string): Promise<Record<string, any>> {
    const response = { operation: 'abs_recovery', project: path };
    const refused = { ...response, ok: false, code: 'PROJECT_RECOVERY_CONTEXT_STALE' };

    if (!path || typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,96}$/.test(requestId)) return refused;

    const eligible = () => {
      const original = this.failedLoadRecoveries?.get(requestId);

      return original ? this.isSameProjectPath(original.path, path) : this.isSameProjectPath(this.currentProjectPath, path);
    };

    if (!eligible()) return refused;

    const { attachment } = await openProjectRecoveryBackup(path, () => {});

    if (!attachment || !eligible()) return refused;

    let owner = this.failedLoadRecoveries?.get(requestId);

    if (!owner) {
      const original = await new ProjectRecoveryRequests(path, () => {}).observe(requestId);

      if (original.started) return { ...response, ok: true, recoveryCancellation: { requestId, accepted: false } };
      if (!eligible()) return refused;

      owner = this.failedLoadRecoveries?.get(requestId);
    }

    if (owner?.attachment && !sameRecoveryAttachment(owner.attachment, attachment)) return refused;

    const pending = this.pendingRecoveryStops ??= new Map();
    const now = Date.now();

    for (const [id, stop] of pending) if (stop.until <= now) pending.delete(id);

    const prior = pending.get(requestId);

    if (prior && !sameRecoveryAttachment(prior.attachment, attachment)) return refused;

    // Retain a short exact fence if Stop crossed the dispatch on its way to
    // this Host. It grants no write or terminal receipt authority.
    if (pending.size >= 128 && !pending.has(requestId) && !owner?.attachment) return refused;

    if (pending.size < 128 || pending.has(requestId))
      pending.set(requestId, { attachment, until: now + 30000 });

    if (owner?.attachment) owner.stopped = true;

    return { ...response, ok: true, recoveryCancellation: { requestId, accepted: true } };
  }

  /** Native bootstrap is available only in the exact same-build child created
   * for a completed fork. Register its saved-primary repair capability before
   * the first native load, without loading or tearing down the source view. */
  async openIndependentRepairTarget(): Promise<Record<string, any>> {
    const native = window['fs']?.projectRepairEnvironment;
    const outcome = await native?.admission();

    if (!outcome || this.currentProjectPath || this.coderProjects.length || this.isProjectOpening)
      throw new Error('Independent repair bootstrap cannot replace an existing view or invent a recovery capability.');

    const check = () => {
      if (this.currentProjectPath || this.coderProjects.length || this.isProjectOpening)
        throw new Error('The independent repair view changed before target admission.');
    };

    if (outcome.recoverySource?.kind === 'workspace') await this.savedRecoveryTargets.rememberNativePrimary(outcome, check);
    else await this.savedRecoveryTargets.remember(outcome, check);

    check();

    const rechecked = await native.admission();

    if (!rechecked || rechecked.project !== outcome.project || rechecked.targetAbiHash !== outcome.targetAbiHash)
      throw new Error('Completed recovery evidence changed before initial target loading.');

    const normalization = { project: outcome.project, transitions: [] as Record<string, any>[] };
    this.independentRepairNormalization = normalization;

    try {
      try { await this.projectOpen(outcome.project, { saveBeforeReload: false }); }
      catch (error) { if (!this.getBlocklyProjectLoadStatus(outcome.project).error) throw error; }

      return { ok: true, operation: 'project_repair_bootstrap', project: outcome.project,
        loadStatus: this.getBlocklyProjectLoadStatus(outcome.project), normalizationTransitions: normalization.transitions };
    } finally { if (this.independentRepairNormalization === normalization) this.independentRepairNormalization = undefined; }
  }

  canCloseIndependentRepairTarget(target: string): boolean {
    return !!target && !this.currentProjectPath && !this.coderProjects.length && !this.isProjectOpening
      && !this.isProjectTransitionInProgress(target) && !this.application.hasActiveProjectMutation(target)
      && !this.application.hasActiveBlocklyBuildOrUpload(target) && !this.dependencyLifecycle.isBusy(target);
  }

  canAdoptIndependentRepairTarget(target: string): boolean {
    return this.isSameProjectPath(target, this.currentProjectPath) && !this.isProjectOpening
      && !this.isProjectTransitionInProgress(target) && !this.application.hasActiveProjectMutation(target)
      && !this.application.hasActiveBlocklyBuildOrUpload(target) && !this.dependencyLifecycle.isBusy(target);
  }

  private assertSavedRecoveryContext(path: string): void {
    const load = this.getBlocklyProjectLoadStatus(path);

    if (!this.isSameProjectPath(path, this.currentProjectPath) || load.ready || !load.error
      || this.getProjectMode(path) !== 'blockly' || this.isProjectOpening
      || this.application.hasActiveProjectMutation(path) || this.application.hasActiveBlocklyBuildOrUpload(path)
      || this.dependencyLifecycle.isBusy(path)) {
      throw Object.assign(new Error('The saved recovery project changed or has an active operation. Observe its existing status before dependency repair.'),
        { code: 'PROJECT_RECOVERY_SOURCE_BUSY' });
    }
  }

  async inspectSavedRecoveryTarget(path = this.currentProjectPath): Promise<SavedRecoveryTargetAdmission | null> {
    if (!this.hasSavedRecoveryTarget(path)) return null;
    if (this.isProjectTransitionInProgress(path)) throw new Error('The recovery target is transitioning; no dependency mutation was admitted.');

    const current = () => this.assertSavedRecoveryContext(path);
    const saved = await this.savedRecoveryTargets.inspect(path, current);

    if (!saved) return null;

    const state = await window['libraryDependencies']?.status(path); current();

    if (!state || typeof state.dirty !== 'boolean' || typeof state.busy !== 'boolean') {
      throw new Error('Verified library-manager facts are unavailable for this recovery target.');
    }

    return { ok: true, operation: 'project_abi_check', project: path, scope: 'saved-recovery-project',
      abiHash: saved.abiHash, sourceProject: saved.sourceProject, recoverySource: saved.recoverySource,
      ...(saved.nativePrimaryProof ? { nativePrimaryProof: saved.nativePrimaryProof } : {}),
      recoveryArchive: saved.recoveryArchive, pendingMutation: false, loadStatus: this.getBlocklyProjectLoadStatus(path),
      unsavedLibraryChanges: state.dirty || state.busy, libraryState: { dirty: state.dirty, busy: state.busy } };
  }

  /** Reload the exact current saved source after fresh byte-bound admission;
   * persistent history never replaces this per-operation verification. */
  async reloadSavedRecoveryTarget(path = this.currentProjectPath, assertCurrent?: () => void): Promise<SavedRecoveryTargetReload> {
    assertCurrent?.();

    const before = await this.inspectSavedRecoveryTarget(path);

    assertCurrent?.();

    if (!before) throw Object.assign(new Error('No current saved-recovery admission exists; inspect and recover this same project from verified current content.'),
      { code: 'PROJECT_RECOVERY_TARGET_UNVERIFIED' });

    if (before.unsavedLibraryChanges) throw new Error('Pending library-manager edits remain; recovery does not discard or save them implicitly.');

    const lease = this.acquireProjectLifecycle([path]);
    let snapshot: Awaited<ReturnType<typeof captureProjectDiskRecovery>> | undefined, release: (() => void) | undefined;

    try {
      const primary = window['fs'].readFileSync(`${path}/project.abi`, 'utf8');

      if (`sha256:${await sha256Hex(primary)}` !== before.abiHash) throw new Error('Recovery target bytes changed before reload.');

      const check = () => {
        assertCurrent?.();
        this.assertSavedRecoveryContext(path);

        if (window['fs'].readFileSync(`${path}/project.abi`, 'utf8') !== primary) {
          throw Object.assign(new Error('The recovery primary changed during partial capture. Preserve the newer document and inspect again.'),
            { code: 'PROJECT_RECOVERY_SOURCE_CHANGED' });
        }
      };

      const marker = await this.savedRecoveryTargets.inspect(path, check);

      if (!marker || marker.abiHash !== before.abiHash) throw new Error('Recovery target bytes changed before reload.');

      const libraries = await window['libraryDependencies']?.status(path); check();

      if (!libraries || libraries.dirty !== false || libraries.busy !== false) throw new Error('Library manager changed before recovery reload.');

      const fragment = await this.application.captureBlocklyRecoveryFragment?.(path)
        ?? { error: 'The partial native capture API is unavailable.' };

      check(); snapshot = await captureProjectDiskRecovery(path, check, fragment);

      const archive = await snapshot.publish(path);

      check();

      if (snapshot.activationBlocked) return { ok: false, project: path, ready: false,
        activationBlocked: snapshot.activationBlocked, recoveryArchive: archive.recoveryArchive,
        message: snapshot.activationBlocked.message };

      release = snapshot.freezeForActivation?.();

      const activated = await this.projectOpen(path, { reason: assertCurrent ? 'abs-journal-reopen' : 'reload',
        saveBeforeReload: false, lifecycleOwner: lease.token,
        ...(assertCurrent ? { recoveryReopen: { assertCurrent } } : {}) });

      const ready = activated === true && this.isSameProjectPath(path, this.currentProjectPath)
        && this.getBlocklyProjectLoadStatus(path).ready;

      const afterAbi = window['fs'].readFileSync(`${path}/project.abi`, 'utf8');

      return { ok: ready, project: path, ready, loadStatus: this.getBlocklyProjectLoadStatus(path),
        recoveryReload: { version: 1, project: path, source: 'saved-document', beforeAbiHash: before.abiHash,
          afterAbiHash: `sha256:${await sha256Hex(afterAbi)}`, ready }, recoveryArchive: archive.recoveryArchive };
    } finally { release?.(); snapshot?.dispose(); lease.release(); }
  }

  private async saveBlocklyCopy(path: string, mode: 'save-as' | 'recovery', closedSource?: string, options?: ProjectRecoveryCopyOptions): Promise<ProjectSaveAsOutcome> {
    const sourceProjectPath = closedSource ?? this.currentProjectPath;
    const session = projectDataRuntime.getSessionToken();
    const loadStatus = mode === 'recovery' && !closedSource ? this.getBlocklyProjectLoadStatus(sourceProjectPath) : undefined;
    const failedLoad = !!loadStatus?.error && !loadStatus.ready;
    const runtimeSnapshot = mode === 'recovery' && !closedSource && this.hasBlocklyRuntimeRecovery(sourceProjectPath);

    if (mode === 'recovery' && !closedSource && !loadStatus!.ready && !failedLoad && !runtimeSnapshot) {
      throw Object.assign(new Error('The source is still loading; observe its existing load status before creating a recovery copy.'),
        { code: 'PROJECT_RECOVERY_NOT_READY' });
    }

    let assertNativeCopySource: (() => void) | undefined;

    const assertCurrent = () => {
      if (mode === 'save-as') this.assertSaveAsAvailable();
      if (closedSource) { this.assertClosedRecoverySource(closedSource); assertNativeCopySource?.(); return; }

      if (this.currentProjectPath !== sourceProjectPath || projectDataRuntime.getSessionToken() !== session) {
        throw new Error('当前项目会话已切换，请重新执行另存为');
      }

      this.assertActiveProjectDirectory(sourceProjectPath);

      if (runtimeSnapshot && !this.hasBlocklyRuntimeRecovery(sourceProjectPath)) {
        throw Object.assign(new Error('The retained full runtime snapshot changed; no partial-canvas fallback is allowed.'),
          { code: 'PROJECT_RECOVERY_SOURCE_CHANGED' });
      }

      if (failedLoad) {
        const current = this.getBlocklyProjectLoadStatus(sourceProjectPath);

        if (current.ready || current.error !== loadStatus!.error || this.isProjectOpening
          || this.isProjectTransitionInProgress(sourceProjectPath) || this.application.hasActiveProjectMutation(sourceProjectPath)
          || this.application.hasActiveBlocklyBuildOrUpload(sourceProjectPath) || this.dependencyLifecycle.isBusy(sourceProjectPath)) {
          throw Object.assign(new Error('The failed-load source changed or has an active owner; no recovery authority was bypassed.'),
            { code: 'PROJECT_RECOVERY_SOURCE_BUSY' });
        }
      }
    };

    path = await this.resolveSaveAsTarget(sourceProjectPath, path);

    assertCurrent();

    const libraries = await captureProjectCopyLibraries(sourceProjectPath);

    assertCurrent();

    const snapshot = await (closedSource
      ? captureProjectDiskRecovery(sourceProjectPath, assertCurrent, { notApplicable: true })
      : runtimeSnapshot ? this.application.captureBlocklyRecoveryCopySnapshot(sourceProjectPath)
      : failedLoad ? (async () => {
      let fragment: ProjectRecoveryFragment;

      try { fragment = await this.application.captureBlocklyRecoveryFragment?.(sourceProjectPath)
        ?? { error: 'The matching host does not expose partial native capture.' }; }
      catch (error) { fragment = { error: error instanceof Error ? error.message : String(error) }; }

      assertCurrent();

      return captureProjectDiskRecovery(sourceProjectPath, assertCurrent, fragment);
    })() : mode === 'recovery'
      ? this.application.captureBlocklyRecoveryCopySnapshot(sourceProjectPath)
      : this.application.captureBlocklySaveAsSnapshot(sourceProjectPath));

    let reserved = false;
    let saved: ProjectSaveOutcome | undefined;
    let copiedFiles: Record<string, string | null> | undefined;

    const observeTarget = () => Object.fromEntries(['package.json', 'project.abi', 'project.abs', 'project.abs.map.json'].map(name => {
      const file = `${path}/${name}`;

      return [name, window['fs'].existsSync(file) ? window['fs'].readFileSync(file, 'utf8') : null];
    }));

    try {
      const publish = async () => {
        assertCurrent();
        await libraries.assertCurrent(); assertCurrent();
        // Only the editor owns the unsaved document. A fork never saves the source
        // or treats its old project.abi as the current canvas.
        await window['fsp'].mkdir(path); reserved = true;
        assertCurrent();
        if (mode === 'recovery' || 'nativeProjectVersion' in snapshot && snapshot.nativeProjectVersion === 1) {
          if (typeof window['fs'].copyRecoveryProjectDirectory !== 'function') throw new Error('Recovery copy requires the matching Electron host.');

          window['fs'].copyRecoveryProjectDirectory(sourceProjectPath, path);
        } else window['fs'].copyProjectDirectory(sourceProjectPath, path);

        await libraries.assertCurrent(); assertCurrent();

        const packageJson = JSON.parse(libraries.manifestText);

        delete packageJson.cloudId;

        const name = window['path'].basename(path);

        packageJson.name = deriveProjectPackageName(name);
        packageJson.nickname = name;

        if (Object.hasOwn(packageJson, 'path')) packageJson.path = path;

        window['fs'].writeFileSync(`${path}/package.json`, JSON.stringify(packageJson, null, 2));

        copiedFiles = observeTarget();
        saved = await snapshot.publish(path);

        if (!saved.projectSaved) throw projectSaveOutcomeError(saved);

        if (mode === 'recovery' && !saved.recoverySource) saved.recoverySource = {
          version: 1, kind: 'workspace', complete: true, loadFailed: false, partialCanvas: 'not-applicable',
        };
      };

      if (closedSource) await withProjectCopySourceLock(sourceProjectPath, assertCurrent, async assertOwned => {
        assertNativeCopySource = assertOwned;

        try { await publish(); }

        finally { assertNativeCopySource = undefined; }
      });

      else await publish();
    } catch (error) {
      // An uncertain publication may already be committed. Keep its recovery
      // location, just as the ordinary publication path never rolls it back.
      const failure = error as { projectSaved?: boolean; abiSaved?: boolean; generatedCodePublished?: boolean;
        uncertain?: boolean; code?: string; publication?: { abiSaved?: boolean } };

      const projectSaved = saved?.projectSaved === true || failure?.projectSaved === true
        || failure?.abiSaved === true || failure?.publication?.abiSaved === true;

      let targetChanged = false;

      try { targetChanged = !!copiedFiles && JSON.stringify(observeTarget()) !== JSON.stringify(copiedFiles); }

      catch { targetChanged = true; }

      if (reserved && (projectSaved || failure?.uncertain === true || targetChanged)) {
        snapshot.dispose();

        const detail = error instanceof Error ? error.message : String(error);

        const warning = `另存为目标 ${path} 已保留：${projectSaved ? '项目文件已写入，但发布尚未完整确认'
          : failure.uncertain ? '发布结果未知，不能确认项目文件是否已写入' : '目标内容已变化，本次快照未确认提交，不能清理其他写入'}。未切换工作区，请先检查该目标的恢复状态。${detail}`;

        this.message.warning(warning);

        return { ...saved, sourceProject: sourceProjectPath, project: path, projectSaved,
          generatedCodePublished: saved?.generatedCodePublished === true || failure.generatedCodePublished === true,
          partial: true, activated: false,
          code: !projectSaved && failure.uncertain ? 'PROJECT_SAVE_AS_UNKNOWN'
            : !projectSaved && targetChanged ? 'PROJECT_SAVE_AS_TARGET_CONFLICT' : failure.code || 'PROJECT_SAVE_AS_PARTIAL',
          error: warning, warnings: [warning] };
      }

      if (reserved) {
        try { await window['fsp'].rm(path, { recursive: true, force: true }); }
        catch (cleanupError) { console.warn('清理未完成的 Blockly 另存为目录失败:', path, cleanupError); }
      }

      snapshot.dispose();

      throw error;
    }

    if (!saved) { snapshot.dispose(); throw new Error('Project copy publication was not confirmed.'); }

    const result: ProjectSaveAsOutcome = { ...saved, sourceProject: sourceProjectPath, project: path, activated: false };

    if (mode === 'recovery' && result.recoverySource?.kind === 'saved-document') {
      // The target was actually published, not inferred from a filename or an
      // arbitrary archive supplied by the caller. No source authority is reset.
      try { await this.savedRecoveryTargets.remember(result, assertCurrent); }

      catch (error) {
        snapshot.dispose();

        return { ...result, partial: true, activated: false,
          activationBlocked: { reason: 'source-changed', message: error instanceof Error ? error.message : String(error) },
          code: 'PROJECT_RECOVERY_SOURCE_CHANGED',
          error: 'The recovery project was saved, but its source changed before activation. The source view and saved target were retained.' };
      }
    }

    const warn = (detail: string) => {
      (result.warnings ??= []).push(detail);

      this.message.warning(detail);
    };

    let unfreeze: (() => void) | undefined;

    try {
      try {
        if (options?.activation === 'retain-source') {
          await libraries.assertCurrent(); assertCurrent();

          // Publication and navigation are different capabilities. A repair
          // child may save C, but must retain its exact native B view.
          result.activationDeferred = { reason: 'isolated-repair-host' };

          if (snapshot.activationBlocked) result.activationBlocked = snapshot.activationBlocked;
        } else if (snapshot.activationBlocked) {
          result.activationBlocked = snapshot.activationBlocked;

          warn(`恢复副本 ${path} 已保存，但未能归档原半初始化画布，因此保留原视图、不自动切换。${snapshot.activationBlocked.message}`);
        } else {
          unfreeze = snapshot.freezeForActivation?.();

          await libraries.assertCurrent(); assertCurrent();

          if (!snapshot.isCurrent() || this.currentProjectPath !== (closedSource ? '' : sourceProjectPath)) {
          if (failedLoad) result.activationBlocked = { reason: 'source-changed', message: 'The partial source view changed after it was archived.' };

          warn(`恢复目标 ${path} 已保存，但原工作区已有新修改；恢复激活未完成，当前工作区和目标均已保留。`);
          } else if (this.isProjectOpening || this.isProjectTransitionInProgress(sourceProjectPath)
          || this.application.hasActiveProjectMutation(sourceProjectPath)) {
          if (failedLoad) result.activationBlocked = { reason: 'source-busy', message: 'An operation now owns the original project; activation was not attempted.' };

          // Do not enqueue behind another navigation: projectOpen() waits for
          // its existing task and would otherwise replace that newer project.
          warn(`恢复目标 ${path} 已保存，但原项目仍有运行中的操作；恢复激活未完成，当前工作区和目标均已保留。`);
          } else {
          result.activated = await this.projectOpen(path, mode === 'recovery' ? { retainRecovery: true } : {});

          if (!result.activated) warn(`恢复目标 ${path} 已保存，但激活未完成；当前工作区和目标均已保留。`);
          }
        }
      } catch (error) {
        if (failedLoad && this.currentProjectPath === sourceProjectPath) result.activationBlocked = {
          reason: 'source-changed', message: error instanceof Error ? error.message : String(error),
        };

        warn(`项目已另存至 ${path}，但未切换：${error instanceof Error ? error.message : String(error)}`);
      }

      if (result.partial) warn(result.error || `项目已另存至 ${path}，但生成代码尚未完整发布。`);

      return result;
    } finally {
      unfreeze?.();
      snapshot.dispose();
    }
  }

  /** Coder copies dirty buffers to the destination without first saving them
   * back into the source. Recovery copies keep their separate Blockly path. */
  private async saveCoderAs(source: string, target: string): Promise<void> {
    if (typeof window['fs']?.isIndependentCoderCopy !== 'function') {
      throw new Error('另存为需要更新后的 Electron 宿主，请完整重启应用');
    }
    const unchanged = this.captureCurrentProjectGuard();

    const assertSource = () => {
      if (!unchanged()) throw new Error('当前项目会话已切换，请重新执行另存为');

      this.assertSaveAsAvailable();
    };

    target = await this.resolveSaveAsTarget(source, target);

    assertSource();

    const lease = this.acquireProjectLifecycle([source, target]);
    let snapshot: Awaited<ReturnType<ProjectApplicationPort['prepareProjectCopy']>> | undefined;

    try {
      if (window['libraryDependencies']) {
        const status = await window['libraryDependencies'].status(source);

        if (status.busy) throw new Error('项目依赖正在更新，请等待完成后再另存为。');

        this.acceptLibraryStatus(source, status);
      }

      assertSource();

      const manifest = this.getEffectivePackageText(source);
      const pendingLibraries = this.hasCachedLibraryChanges(source) ? JSON.parse(manifest) : null;
      const diskManifest = window['fs'].readFileSync(window['path'].join(source, 'package.json'), 'utf8');
      snapshot = await this.application.prepareProjectCopy(source);
      // Validate the same editor snapshot we will publish. Never write a raw dirty
      // manifest (including the original cloud identity) over the independent copy.
      let packageJson: Record<string, unknown>;
      try { packageJson = JSON.parse(snapshot.coderManifestText ?? manifest); }
      catch { throw new Error('项目 package.json 不是有效的 JSON，请修正后再另存为。'); }
      if (!packageJson || typeof packageJson !== 'object' || Array.isArray(packageJson)
        || (packageJson['type'] !== undefined && packageJson['type'] !== 'coder')) {
        throw new Error('项目 package.json 必须是 Coder 工程的配置对象。');
      }
      const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
      if (pendingLibraries) for (const field of [...dependencyFields, 'ailyLocalLibrarySources']) {
        if (pendingLibraries[field] === undefined) delete packageJson[field];
        else packageJson[field] = pendingLibraries[field];
      }
      for (const field of dependencyFields) {
        const deps = packageJson[field];
        if (deps !== undefined && (!deps || typeof deps !== 'object' || Array.isArray(deps)
          || Object.entries(deps).some(([key, spec]) => !key.trim() || typeof spec !== 'string'))) {
          throw new Error(`项目 package.json 中的 ${field} 必须是依赖名称与版本字符串的映射。`);
        }
      }
      const name = window['path'].basename(target);
      delete packageJson['cloudId'];
      packageJson['name'] = deriveProjectPackageName(name);
      if (!packageJson['name']) throw new Error('请选择有效的项目文件夹名称。');
      packageJson['nickname'] = name;
      if (Object.hasOwn(packageJson, 'path')) packageJson['path'] = target;
      const assertSnapshot = async () => {
        assertSource();
        await snapshot!.assertCurrent();
        assertSource();

        if (this.getEffectivePackageText(source) !== manifest
          || window['fs'].readFileSync(window['path'].join(source, 'package.json'), 'utf8') !== diskManifest) {
          throw new Error('项目配置在另存为期间发生变化，请重试。');
        }
      };

      await assertSnapshot();

      // Only a successful exclusive reservation grants permission to clean up.
      await window['fsp'].mkdir(target);

      let snapshotWriteStarted = false;

      try {
        await assertSnapshot();
        window['fs'].copyProjectDirectory(source, target, true);
        ensureCoderProjectFile(target);
        window['fs'].writeFileSync(window['path'].join(target, 'package.json'), JSON.stringify(packageJson, null, 2));
        this.clearPriorCoderWorkspaceMembership(target);
        snapshotWriteStarted = true;
        await snapshot.write(target);
        await assertSnapshot();
      } catch (error) {
        if (snapshotWriteStarted) {
          // Once editor publication begins its acknowledgement may be lost.
          // Never delete a complete or partially published independent copy.
          throw Object.assign(new Error(`另存为目标 ${target} 已保留，未切换项目：${error instanceof Error ? error.message : String(error)}`),
            { code: 'PROJECT_SAVE_AS_PARTIAL', project: target, sourceProject: source });
        }

        try { await window['fsp'].rm(target, { recursive: true, force: true }); }
        catch (cleanupError) { console.warn('清理未完成的 Coder 另存为目录失败:', target, cleanupError); }

        throw error;
      }

      snapshot.release();

      if (!(await this.projectOpen(target, { lifecycleOwner: lease.token }))) {
        throw new Error(`项目已另存至 ${target}，但未能切换，请手动打开该项目`);
      }

      // Transfer edits out of retained source tabs only after B was activated.
      await snapshot.complete?.();
    } finally { snapshot?.release(); lease.release(); }
  }

  private async resolveSaveAsTarget(sourceProjectPath: string, targetPath: string): Promise<string> {
    const pathApi = window['path'];
    const fs = window['fs'];

    if (typeof fs.copyProjectDirectory !== 'function') {
      throw new Error('另存为需要更新后的 Electron 宿主，请完整重启应用');
    }

    if (!targetPath || !pathApi.isAbsolute(targetPath)) {
      throw new Error('请选择有效的另存为路径');
    }

    // Preserve spaces in the selected path, including its parent directories.
    const targetProjectPath = pathApi.resolve(targetPath);

    if (fs.existsSync(targetProjectPath)) {
      throw new Error('目标文件或文件夹已存在，请选择新的项目文件夹名称');
    }

    // Resolve symlinked parents too, so copying into the source cannot recurse.
    const sourceRealPath = await fs.realpathAsync(sourceProjectPath);
    const targetParent = await fs.realpathAsync(pathApi.dirname(targetProjectPath));

    const relativeTarget = pathApi.relative(
      sourceRealPath,
      pathApi.join(targetParent, pathApi.basename(targetProjectPath)),
    );

    if (!relativeTarget || (!pathApi.isAbsolute(relativeTarget)
      && relativeTarget !== '..' && !/^\.\.[/\\]/.test(relativeTarget))) {
      throw new Error('另存为位置不能位于当前项目内部，请选择其他目录');
    }

    return targetProjectPath;
  }

  get isCoderSaveClosePending(): boolean {
    return this.coderSaveClosePending;
  }

  async close(options: { save?: boolean; lifecycleOwner?: symbol;
    onViewActivated?: (project: string | null, revision: number) => void | Promise<void> } = {}) {
    if (this.coderOperationsSubject.value.size) {
      this.message.warning('工程正在编译或上传');

      return false;
    }

    const paths = [this.currentProjectPath, ...this.coderProjects.map(project => project.path)].filter(Boolean);

    if (paths.some(path => this.application.hasActiveProjectMutation(path))) {
      this.message.warning('项目正在写入或执行宿主操作，请等待完成后再关闭。');

      return false;
    }

    const navigationRevision = this.beginExplicitNavigation();
    const pendingStartup = this.projectOpenTask;

    if (pendingStartup?.startupRestore && !this.currentProjectPath) await pendingStartup.promise.catch(() => false);
    if (pendingStartup?.navigation?.stop()) await pendingStartup.promise.catch(() => false);
    if (navigationRevision !== this.projectNavigationIntentRevision) return false;

    const opening = this.projectOpenTask;

    if (opening && !this.boardSwitchLifecycle && this.dependencyLifecycle.get(opening.path)) {
      // Transfer admission to close so it can cancel an opening that waits for editor readiness.
      opening.lease.release();
    }

    let lease: ProjectLifecycleLease;

    try { lease = this.projectLifecycle.acquire(['*'], options.lifecycleOwner); }

    catch (error) {
      if (opening && !this.boardSwitchLifecycle && this.dependencyLifecycle.get(opening.path)) {
        opening.lease = this.projectLifecycle.acquire(opening.paths);
      }

      this.message.warning((error as Error).message); return false;
    }

    try {
      const closingPaths = [...new Set([...paths, opening?.path].filter((path): path is string => !!path))];
      const path = this.currentProjectPath;
      const mode = options.save && path ? this.getProjectMode(path) : null;
      const saveCoder = options.save === true && !!path && (mode === 'coder'
        || this.coderProjects.some(project => this.isSameProjectPath(project.path, path)));
      const retainedCoderPaths = saveCoder ? this.coderProjects.map(project => project.path)
        .filter(project => !this.isSameProjectPath(project, path)) : [];
      if (saveCoder) {
        if (mode !== 'coder') throw new ProjectLifecycleError('PROJECT_SAVE_FAILED', '无法确认当前 Coder 项目类型，已保留编辑器。');
        // Returning home disposes the retained editors too. Saving the active
        // project grants no authority to write or discard the other buffers.
        await this.assertCoderProjectsSaved(retainedCoderPaths);
        // Keep the iframe mounted for save/status while blocking input until disposal.
        this.coderSaveClosePending = true;
      }
      // A child window may veto close. Keep the editor and dependency session
      // intact until all user-visible close decisions have succeeded.
      if (this.currentProjectPath && !(await this.application.closeConnectionGraphWindows())) {
        this.warnConnectionGraphWindowCloseFailure();

        return false;
      }

      // Once renderer work is aborted, native cleanup must run even if saving or closing a child window fails.
      const stopped = await Promise.allSettled(closingPaths.map(path => this.stopProjectCommands(path)));
      const failed = stopped.find((result): result is PromiseRejectedResult => result.status === 'rejected');

      if (failed) {
        this.message.warning(failed.reason?.message || '项目任务未确认停止，请重试关闭项目。');

        return false;
      }

      // Tool-triggered close must protect both the save and disposal, without
      // an await gap in which another project can become active.
      if (options.save && path && (saveCoder || this.getBlocklyProjectLoadStatus(path).ready)) {
        const saved = await this.save(path);

        if (!saved.success) throw new ProjectLifecycleError('PROJECT_SAVE_FAILED', `关闭项目前保存失败：${saved.error || '未知错误'}`);
      }
      if (saveCoder) {
        await this.assertCoderProjectsSaved([...retainedCoderPaths, path]);
      } else {
        for (const project of closingPaths) {
          if (this.isSameProjectPath(project, path) && this.getProjectMode(project) === 'blockly') {
            if (!(await this.discardDepartingBlocklyProject(project, false, options.save === true ? undefined : 'discard'))) return false;
          } else await this.discardLibraryChanges(project);
        }
      }

      return await this.closeInternal(closingPaths, options.onViewActivated);
    } finally {
      this.coderSaveClosePending = false;
      lease.release();
    }
  }

  private async assertCoderProjectsSaved(paths: readonly string[]): Promise<void> {
    for (const path of paths) {
      if (await this.application.hasSavedCoderProject(path).catch(() => false)) continue;
      throw new ProjectLifecycleError('PROJECT_CLOSE_UNSAVED_CHANGES', `无法确认 Coder 项目已保存，请处理后重试：${path}`);
    }
  }

  private async observeProjectCommandStop(
    projectPath: string,
    session = this.dependencyLifecycle.get(projectPath),
  ): Promise<boolean> {
    const lifecycle = this.dependencyLifecycle;

    if (!session?.signal.aborted || lifecycle.get(projectPath) !== session) return false;

    const pending = this.projectCommandStopObservation ??= new WeakMap();
    const existing = pending.get(session);

    if (existing) return existing;

    const scope = { projectPath: session.projectPath, projectSessionId: session.projectSessionId };

    const observe = async () => {
      const ipc = window['ipcRenderer'];

      const read = async () => {
        const result = await ipc.invoke('project-commands-stop-status', scope);

        return result?.ok && result.projectSessionId === scope.projectSessionId
          && typeof result.projectPath === 'string' && lifecycle.get(result.projectPath) === session
          && lifecycle.get(projectPath) === session ? result.state : undefined;
      };

      try {
        let state = await read();

        if (state === 'unknown') {
          // Main never registered this exact stop. Reconcile its idempotent
          // control, then verify the original scope before releasing it.
          if (lifecycle.get(projectPath) !== session) return false;

          try { await ipc.invoke('project-commands-stop', scope); } catch { /* Verify even when its acknowledgement is lost. */ }

          state = await read();
        }

        if (state !== 'stopped') return false;

        await this.invalidateProjectCommandCloud(session);
        await lifecycle.waitForIdle(session);
        lifecycle.release(session);

        return true;
      } catch { return false; }
    };

    const attempt = observe().finally(() => { pending.delete(session); });

    pending.set(session, attempt);

    return attempt;
  }

  private invalidateProjectCommandCloud(session: ProjectDependencySession): Promise<void> {
    const attempts = this.projectCommandStopCloud ??= new WeakMap();
    const existing = attempts.get(session);

    if (existing) return existing;

    const attempt = Promise.resolve().then(async () => {
      await window['cloudBuild']?.invalidate?.({ projectPath: session.projectPath, preserveCompleted: true });
    }).catch(error => { attempts.delete(session); throw error; });

    attempts.set(session, attempt);

    return attempt;
  }

  private async stopProjectCommands(projectPath: string): Promise<void> {
    const lifecycle = this.dependencyLifecycle;
    const interrupted = lifecycle.isBusy(projectPath);
    const session = lifecycle.get(projectPath) ?? lifecycle.ensure(projectPath);

    lifecycle.cancel(projectPath);

    this.cloudBoardProfileCache = undefined;

    // 首次等待前同时撤销旧工程的云端授权并停止本地命令；生命周期锁阻止新会话提前启动。
    const cloudInvalidation = this.invalidateProjectCommandCloud(session);

    const commandStop = this.electronService.isElectron
      ? window['ipcRenderer'].invoke('project-commands-stop', {
        projectPath: session.projectPath, projectSessionId: session.projectSessionId,
      }) : Promise.resolve({ ok: true });

    const [cloudStopped, commandsStopped] = await Promise.allSettled([cloudInvalidation, commandStop]);

    if ((cloudStopped.status === 'rejected' || commandsStopped.status === 'rejected' || !commandsStopped.value?.ok)
      && !(await this.observeProjectCommandStop(projectPath, session))) {
      throw new Error('正在确认上一项项目任务已停止。');
    }

    await lifecycle.waitForIdle(session);
    lifecycle.release(session);

    if (interrupted) {
      this.logService.update({
        title: this.translate.instant('PROJECT.DEPENDENCY_TASKS_STOPPED'),
        detail: projectPath,
        state: 'warn',
      });
    }
  }

  private async closeInternal(paths: string[], onViewActivated?: (project: string | null, revision: number) => void | Promise<void>) {
    const reservation = this.activeProjectViewReservation;
    let closedRestartSession: typeof this.closedRestartSession;

    if (this.currentProjectPath && window['projectLock']?.clearActive) {
      try {
        const cleared = await window['projectLock'].clearActive(this.currentProjectPath, { retainInterruptedSource: !onViewActivated });

        if (cleared?.ok && cleared.cleared) closedRestartSession = cleared.closedSession;
      }

      catch (error) { console.warn('Project crash navigation could not be cleared:', error); }
    }

    if (!this.electronService.isElectron) {
      // Revoke the original Browser source before clearing project/UI state.
      // A failed original close keeps the application owner available for retry.
      await this.application.closeBrowserProjectDocument?.();
    }

    if (this.electronService.isElectron && this.currentProjectPath && window['projectLock']) {
      try {
        for (const path of paths) {
          await this.releaseProjectViewLock(path, reservation);
        }
      } catch (e) {
        console.warn('project-lock release:', e);
      }
    }

    this.application.closeTerminal();
    this.coderProjectsSubject.next([]);
    this.coderWorkspaceSubject.next(null);
    this.coderProjectContexts.clear();
    this.coderDirectories?.clear();
    this.publishCoderProjects();

    this.closedRestartSession = closedRestartSession;
    this.currentProjectPath = '';

    await onViewActivated?.(null, this.projectViewRevision);

    this.loadingBlocklyProjectPath = '';
    this.loadedBlocklyProjectPath = '';
    this.blocklyProjectLoadFailure = null;

    void window['ipcRenderer']?.invoke?.('logger-set-project-path', '').catch(() => undefined);

    this.currentPackageData = {
      name: '',
    };

    this.stateSubject.next('default');
    // this.currentProjectPath = (await window['env'].get("AILY_PROJECT_PATH")).replace('%HOMEPATH%\\Documents', window['path'].getUserDocuments());
    await this.router.navigate(['/main/guide'], { replaceUrl: true });

    return true;
  }

  private async releaseProjectViewLock(projectPath: string, reservation?: ProjectViewReservation): Promise<void> {
    const lock = window['projectLock'];

    if (reservation && this.isSameProjectPath(projectPath, reservation.projectPath)) {
      const result = await lock?.navigate('release', reservation);

      if (result?.ok && this.activeProjectViewReservation === reservation) this.activeProjectViewReservation = undefined;
    } else await lock?.release(projectPath);
  }

  private async observeProjectViewPromotion(reservation: ProjectViewReservation) {
    const lock = window['projectLock'];
    const observe = () => lock.navigate('observe', reservation);
    let timer: ReturnType<typeof setTimeout>;
    // Acknowledgement loss after Main changed the view is resolved by a
    // read-only lookup. Never resubmit the transition.
    const observation = new Promise(resolve => { timer = setTimeout(() => resolve(observe()), 1_500); });

    try {
      return await Promise.race([lock.navigate('promote', reservation).catch(observe), observation]);
    } finally { clearTimeout(timer!); }
  }

  async activateCreatedProject(projectPath: string, options: ProjectCreationOptions = {}): Promise<boolean> {
    if (!projectPath || !window['fs'].existsSync(projectPath)) {
      return false;
    }

    return this.finishProjectCreation(projectPath, options);
  }

  private async reportProjectLockConflict(projectPath: string, result: ProjectViewLockFailure) {
    if (!isProjectViewConflict(result)) {
      this.message.error(this.translate.instant('PROJECT.LOCK_ACQUIRE_FAILED'));

      return;
    }

    if (result.ownership?.state !== 'active' && result.code !== 'PROJECT_VIEW_OCCUPIED') {
      this.message.warning(this.translate.instant('PROJECT.LOCK_UNKNOWN_CONTENT'));
      return;
    }

    const focus = result.focus?.viewToken;
    const action = await this.promptProjectLockConflict(false, false, !!focus);
    if (action === 'focus' && focus) {
      const focused = await window['projectLock'].focusProcess(projectPath, focus);

      if (!focused?.ok) this.message.info(this.translate.instant('PROJECT.LOCK_FOCUS_UNAVAILABLE'));
    }
  }

  private promptProjectLockConflict(unknown: boolean, canCopy: boolean, canFocus: boolean):
    Promise<'cancel' | 'focus' | 'copy'> {
    let modalRef: NzModalRef;

    modalRef = this.modal.create({
      nzTitle: this.translate.instant(unknown ? 'PROJECT.LOCK_UNKNOWN_TITLE' : 'PROJECT.LOCK_CONFLICT_TITLE'),
      nzContent: this.translate.instant(unknown
        ? canCopy ? 'PROJECT.LOCK_UNKNOWN_COPY_CONTENT' : 'PROJECT.LOCK_UNKNOWN_CONTENT'
        : 'PROJECT.LOCK_CONFLICT_MESSAGE'),
      nzMaskClosable: false,
      nzClosable: true,
      nzClassName: 'project-lock-conflict-modal',
      nzWidth: 480,
      nzStyle: {
        paddingBottom: '0',
      },
      nzFooter: [
        {
          label: this.translate.instant('PROJECT.LOCK_CANCEL'),
          onClick: () => modalRef.close('cancel'),
        },
        ...(canFocus ? [{
          label: this.translate.instant('PROJECT.LOCK_FOCUS_OTHER'),
          type: 'primary' as const,
          onClick: () => modalRef.close('focus'),
        }] : []),
        ...(canCopy ? [{
          label: this.translate.instant('PROJECT.LOCK_OPEN_COPY'),
          type: 'primary' as const,
          onClick: () => modalRef.close('copy'),
        }] : []),
      ],
    });

    return new Promise((resolve) => {
      modalRef.afterClose.subscribe((result) => {
        resolve((result as 'cancel' | 'focus' | 'copy') || 'cancel');
      });
    });
  }

  getProjectMode(projectPath: string): ProjectMode | null {
    if (!projectPath || !this.electronService.isElectron) return null;

    try {
      projectPath = normalizeProjectOpenPath(projectPath);
      const packagePath = window['path'].join(projectPath, 'package.json');

      const manifest = window['fs'].existsSync(packagePath)
        ? JSON.parse(window['fs'].readFileSync(packagePath, 'utf8')) : undefined;

      const hasAbi = window['fs'].existsSync(window['path'].join(projectPath, 'project.abi'));

      return detectProjectMode({
        manifest,
        hasAbi,
        hasCompleteAbs: !hasAbi && window['fs'].existsSync(window['path'].join(projectPath, 'project.abs'))
          && window['fs'].readFileSync(window['path'].join(projectPath, 'project.abs'), 'utf8').includes('\n# @project-state:'),
        hasAci: window['fs'].existsSync(window['path'].join(projectPath, 'project.aci')),
        hasArduinoSketch: !!findArduinoSketchEntry(projectPath),
      });
    } catch {
      return null;
    }
  }

  private coderConversionTask: Promise<boolean> | null = null;

  /** Shared by file associations and both Code Viewer surfaces. The original stays Blockly. */
  async openProjectInCoder(sourcePath = this.currentProjectPath): Promise<boolean> {
    if (this.coderConversionTask) return this.coderConversionTask;

    const task = this.requestOpenProjectInCoder(sourcePath);

    this.coderConversionTask = task;

    try { return await task; }
    finally { if (this.coderConversionTask === task) this.coderConversionTask = null; }
  }

  private async requestOpenProjectInCoder(sourcePath: string): Promise<boolean> {
    const projectPath = normalizeProjectOpenPath(sourcePath);

    await this.configService.init();

    const mode = this.getProjectMode(projectPath);

    if (mode === 'coder') return this.openCoderProject(projectPath);

    if (mode !== 'blockly') {
      this.message.error(this.translate.instant('PROJECT.MODE_UNKNOWN'));

      return false;
    }

    if (this.configService.getPreferredChatAgentRuntimeMode() !== 'coder') {
      const status = await window['ipcRenderer'].invoke('project-companion-status', { mode: 'coder' });

      if (status?.installed === false) {
        await this.downloadCompanionApplication('coder');

        return false;
      }
    }

    // File associations can arrive while the initial language bundle is loading.
    // TranslationService loads JSON itself before calling TranslateService.use,
    // so TranslateService.get alone may still return keys during that interval.
    const locale = this.injector.get(TranslationService);

    await locale.setLanguage(locale.getSelectedLanguage(), { persist: false });
    await firstValueFrom(this.translate.get('PROJECT.CONVERT_CODER_TITLE'));

    let compileWarning: string | undefined;

    try {
      if (!this.application.hasVerifiedBlocklyBuild) throw new Error('Compile evidence bridge unavailable.');
      if (!await this.application.hasVerifiedBlocklyBuild(projectPath)) compileWarning = 'PROJECT.CONVERT_CODER_UNVERIFIED';
    } catch { compileWarning = 'PROJECT.CONVERT_CODER_UNKNOWN'; }

    return new Promise<boolean>((resolve) => {
      const ref = this.modal.confirm({
        nzClassName: `project-coder-conversion-modal compile-${compileWarning === 'PROJECT.CONVERT_CODER_UNKNOWN'
          ? 'unknown' : compileWarning ? 'unverified' : 'verified'}`,
        nzCentered: true,
        nzWidth: 480,
        nzMaskClosable: false,
        nzTitle: this.translate.instant('PROJECT.CONVERT_CODER_TITLE'),
        nzContent: [this.translate.instant('PROJECT.CONVERT_CODER_CONTENT'),
          ...(compileWarning ? [this.translate.instant(compileWarning)] : [])].join('\n\n'),
        nzOkText: this.translate.instant('PROJECT.CONVERT_CODER_BUTTON'),
        nzCancelText: this.translate.instant('PROJECT.LOCK_CANCEL'),
        nzOnOk: async () => {
          ref.updateConfig({ nzCancelDisabled: true, nzKeyboard: false });

          try {
            const opened = await this.convertAndOpenCoderProject(projectPath,
              /\.ino$/i.test(sourcePath) ? sourcePath : undefined);

            return opened;
          } catch (error) {
            console.warn('Blockly to Coder conversion failed:', error);

            this.message.error(this.translate.instant('PROJECT.CONVERT_CODER_FAILED', {
              error: error instanceof Error ? error.message : String(error),
            }));

            return false;
          } finally {
            ref.updateConfig({ nzCancelDisabled: false, nzKeyboard: true });
          }
        },
      });

      ref.afterClose.subscribe(result => resolve(result === true));
    });
  }

  private async convertAndOpenCoderProject(projectPath: string, selectedSketch?: string): Promise<boolean> {
    let lease: ProjectLifecycleLease | undefined;
    let target: string | undefined;
    let prepared = false;

    try {
      lease = this.acquireProjectLifecycle([projectPath]);

      if (this.isSameProjectPath(projectPath, this.currentProjectPath)) {
        const saved = await this.save(projectPath);

        if (!saved.success) throw new Error(saved.error || this.translate.instant('PROJECT.SAVE_FAILED'));
        if (!this.isSameProjectPath(projectPath, this.currentProjectPath)) throw new Error('当前项目已切换，请重试');
      }

      if (typeof window['fs'].convertBlocklyProjectToCoder !== 'function') {
        throw new Error('请重启应用后再转换项目');
      }

      target = selectedSketch
        ? window['fs'].convertBlocklyProjectToCoder(projectPath, selectedSketch)
        : await this.application.createBlocklyCoderProject(projectPath);

      this.application.updateFooterState({ state: 'doing', text: this.translate.instant('PROJECT.CONVERT_CODER_INSTALLING') });

      if (!await this.application.reinstallAilyCodeDependencies(target)) {
        throw new Error(this.translate.instant('PROJECT.CONVERT_CODER_DEPENDENCIES_FAILED'));
      }

      prepared = true;
    } catch (error) {
      // Only this call's newly reserved, incomplete copy can be removed.
      if (target && !prepared) await window['fsp'].rm(target, { recursive: true, force: true });

      this.application.updateFooterState({ state: 'error', text: this.translate.instant('PROJECT.CONVERT_CODER_TITLE') });

      throw error;
    } finally { lease?.release(); }

    this.application.updateFooterState({ state: 'done', text: this.translate.instant('PROJECT.PROJECT_CREATED') });

    try {
      if (await this.openCoderProject(target!)) return true;
    } catch (error) {
      console.warn('Converted Coder project could not be opened:', target, error);
    }

    this.message.warning(this.translate.instant('PROJECT.CONVERT_CODER_OPEN_FAILED', { path: target }));

    // Conversion is complete. Close this dialog instead of offering another
    // conversion of the same source; the download/open prompt owns recovery.
    return true;
  }

  private async openCoderProject(projectPath: string): Promise<boolean> {
    if (this.configService.getPreferredChatAgentRuntimeMode() === 'coder') return this.projectOpen(projectPath);

    const result = await window['ipcRenderer'].invoke('project-companion-open', { mode: 'coder', projectPath });

    if (result?.ok === true) return true;
    if (result?.reason !== 'not_installed') throw new Error(result?.error || 'aily Coder 启动失败');

    // Coder may have been removed after the preflight check. Keep the prepared copy.
    await this.downloadCompanionApplication('coder');

    return false;
  }

  private async downloadCompanionApplication(mode: ProjectMode): Promise<void> {
    const result = await window['ipcRenderer'].invoke('project-companion-download', {
      mode,
      webUrl: this.configService.getWebUrl(),
    });

    if (result?.ok !== true) throw new Error(result?.error || 'Application download page could not be opened');
  }

  private async assertProjectCreationMode(mode: ProjectMode): Promise<void> {
    await this.configService.init();

    if (mode !== this.configService.getPreferredChatAgentRuntimeMode()) {
      throw new Error(this.translate.instant('PROJECT.MODE_CREATE_RESTRICTED', {
        application: getProjectApplicationName(this.configService.getPreferredChatAgentRuntimeMode()),
        targetApplication: getProjectApplicationName(mode),
      }));
    }
  }

  async ensureProjectModeAllowed(projectPath: string): Promise<boolean> {
    await this.configService.init();

    const mode = this.getProjectMode(projectPath);

    if (!mode) {
      this.message.error(this.translate.instant('PROJECT.MODE_UNKNOWN'));

      return false;
    }

    if (mode === this.configService.getPreferredChatAgentRuntimeMode()) {
      await this.configService.initializeProjectCompileBackend();

      return true;
    }

    const application = getProjectApplicationName(mode);
    let installed = false;

    try {
      const status = await window['ipcRenderer'].invoke('project-companion-status', { mode });

      installed = status?.installed === true;
    } catch (error) {
      console.warn('Companion application lookup failed:', error);
    }

    this.modal.confirm({
      nzClassName: 'project-mode-mismatch-modal',
      nzCentered: true,
      nzWidth: 480,
      nzMaskClosable: false,
      nzTitle: this.translate.instant('PROJECT.MODE_MISMATCH_TITLE'),
      nzContent: this.translate.instant(installed ? 'PROJECT.MODE_OPEN_OTHER' : 'PROJECT.MODE_DOWNLOAD_OTHER', { application }),
      nzOkText: this.translate.instant(installed ? 'PROJECT.MODE_OPEN_BUTTON' : 'PROJECT.MODE_DOWNLOAD_BUTTON', { application }),
      nzCancelText: this.translate.instant('PROJECT.LOCK_CANCEL'),
      nzOnOk: async () => {
        try {
          if (installed) {
            const result = await window['ipcRenderer'].invoke('project-companion-open', { mode, projectPath });

            if (result?.ok !== true) throw new Error(result?.error || 'Application launch failed');
          } else {
            await this.downloadCompanionApplication(mode);
          }

          return true;
        } catch (error) {
          console.warn('Companion application action failed:', error);
          this.message.error(this.translate.instant('PROJECT.MODE_LAUNCH_FAILED', { application }));

          return false;
        }
      },
    });

    return false;
  }
  // Filtering is a view: add/remove must always preserve the other mode's stored history.
  get recentlyProjects(): RecentProject[] {
    const persisted: RecentProject[] = this.configService.data?.recentlyProjects || [];
    const collapsed = this.collapseCoderWorkspaceRecents(persisted);
    const source = this.recentProjectListsEqual(persisted, collapsed) ? persisted : collapsed;

    if (source !== persisted) {
      // Repair legacy/raced state once so remove/unmerge and later launches see
      // the same single workspace entry as the current guide page.
      this.configService.data.recentlyProjects = source;
      this.recentProjectsCache = null;

      void this.configService.save();
    }

    const groups = this.configService.data?.coderWorkspaceGroups;
    const mode = this.configService.getPreferredChatAgentRuntimeMode();
    const cache = this.recentProjectsCache;

    if (
      cache?.source === source &&
      cache.groups === groups &&
      cache.mode === mode &&
      Date.now() - cache.time < 1000
    ) return cache.projects;

    const projects = source.filter((project) => this.getProjectMode(project.path) === mode);

    this.recentProjectsCache = { source, groups, mode, time: Date.now(), projects };

    return projects;
  }

  set recentlyProjects(data: RecentProject[]) {
    this.configService.data.recentlyProjects = data;
    this.recentProjectsCache = null;

    this.configService.save();
  }

  addRecentlyProject(data: RecentProject) {
    const group = this.storedCoderWorkspaceFor(data.path);

    if (group) {
      this.persistCoderWorkspaceRecent(group);

      return;
    }

    this.recentlyProjects = addRecentProject(
      this.collapseCoderWorkspaceRecents(this.configService.data?.recentlyProjects || []),
      data,
    );
  }

  removeRecentlyProject(data: { path: string }) {
    this.recentlyProjects = removeRecentProject(
      this.collapseCoderWorkspaceRecents(this.configService.data?.recentlyProjects || []),
      data.path,
    );
  }

  // 检查项目是否未保存
  async hasUnsavedChanges(): Promise<boolean> {
    // 如果项目尚未加载，则没有未保存的更改
    if (this.stateSubject.value === 'default' || this.stateSubject.value === 'closing' || !this.currentProjectPath) {
      return false;
    }

    // Loading/rejected opens have no admitted editable workspace. Identify
    // them from the activation, even when a broken manifest cannot report a mode.
    // A loaded workspace's serialization error still needs the user's decision.
    const path = this.currentProjectPath;

    this.assertActiveProjectDirectory(path);

    const status = this.getBlocklyProjectLoadStatus(path);

    if (!status.ready && (this.stateSubject.value === 'loading'
      && this.isSameProjectPath(path, this.loadingBlocklyProjectPath)
      || this.isSameProjectPath(path, this.blocklyProjectLoadFailure?.path))) return false;

    if (await this.hasUnsavedLibraryChanges(path)) return true;

    return this.application.hasUnsavedBlocklyChanges();
  }

  // 获取当前项目的package.json
  async getPackageJson(projectPath = this.currentProjectPath) {
    if (!projectPath) {
      return null;
    }

    if (window['libraryDependencies']) {
      return this.acceptLibraryStatus(projectPath, await window['libraryDependencies'].status(projectPath));
    }

    return JSON.parse(this.getEffectivePackageText(projectPath));
  }

  async setPackageJson(data: any) {
    const project = this.currentProjectPath, current = this.captureCurrentProjectGuard();

    if (!project) {
      throw new Error('当前项目路径未设置');
    }

    // set之前重新获取最新的package.json内容，然后进行合并
    const currentPackageJson = await this.getPackageJson(project);

    if (!current()) throw new Error('Project changed before publishing its configuration.');

    // 对比写入内容和当前内容是否相同，如果相同则不写入
    if (JSON.stringify(currentPackageJson) === JSON.stringify(data)) {
      // console.log('package.json内容未更改，跳过写入');
      return;
    }

    if (currentPackageJson) {
      data = { ...currentPackageJson, ...data };
    }

    if (this.libraryChanges.has(this.normalizeProjectPath(project))) {
      const staged = await window['libraryDependencies'].patch(project, data);

      this.acceptLibraryStatus(project, staged);
      this.libraryChangesChanged?.next();

      return staged;
    }

    const host = window['libraryDependencies'];

    if (host?.environmentVersion !== 2 || typeof host.configure !== 'function') {
      throw Object.assign(new Error('Project configuration requires the matching dependency publisher; no unchecked write was attempted.'),
        { code: 'LIBRARY_ENVIRONMENT_UNAVAILABLE' });
    }

    const packageJsonPath = `${project}/package.json`, before = window['fs'].readFileSync(packageJsonPath, 'utf8');
    const expectedHash = `sha256:${await sha256Hex(before)}`;

    if (!current()) throw new Error('Project changed before publishing its configuration.');

    const result = await host.configure(project, { operation: 'project-config',
      files: { 'package.json': { expectedHash, content: JSON.stringify(data, null, 2) } } });

    if (result.environment?.status !== 'completed' || result.environment.current !== true || result.candidateApplied !== false) {
      throw Object.assign(new Error('The original project environment is not verified complete; observe that request instead of publishing another change.'),
        { code: 'LIBRARY_ENVIRONMENT_UNCERTAIN', environment: result.environment, candidateApplied: false });
    }

    if (!current()) throw Object.assign(new Error('The original project configuration completed after navigation.'),
      { environment: result.environment, candidateApplied: false });

    this.acceptLibraryStatus(project, result);

    this.currentPackageData = data;

    return result;
  }

  /** Board menu and automation share the same native document owner. The
   * environment callback starts only after its complete Working S1 is durable. */
  async applyBoardConfiguration(selection: { key?: string; data?: unknown }, saveRequest?: ProjectSaveRequest): Promise<any> {
    if (!selection.key) return { changed: false };
    if (this.isCoderProjectContext) throw new Error('Coder board selections use their source transaction.');

    const project = this.currentProjectPath, current = this.captureCurrentProjectGuard();
    const packageJson = await this.getPackageJson();
    const changed = packageJson?.projectConfig?.[selection.key] !== selection.data;

    if (!changed && !saveRequest) return { changed: false };

    const request = boardPublicationRequest({ kind: 'board-config', configKey: selection.key, configValue: String(selection.data) }, saveRequest);

    if (!changed) {
      const saved = await this.save(project, undefined, request);

      if (!saved.success) throw Object.assign(new Error(saved.error || 'The original unchanged board publication is not complete.'), saved);

      return { ...saved, changed: false, candidateApplied: false };
    }

    const target = { ...packageJson, projectConfig: { ...packageJson?.projectConfig, [selection.key]: selection.data } };
    const outcome = await this.publishManifestEnvironment(target, 'board-config', request);

    if (!current()) throw new Error('Project changed after board source publication.');

    this.boardChangeSubject.next();

    return { ...outcome, changed: true };
  }

  private async publishManifestEnvironment(target: any | (() => Promise<any>), operation: string, request?: ProjectSaveRequest): Promise<any> {
    const project = this.currentProjectPath, current = this.captureCurrentProjectGuard(), host = window['libraryDependencies'];
    let environment: any;

    if (!this.application.publishBlocklyEnvironmentMutation || host?.environmentVersion !== 2) {
      throw Object.assign(new Error('Board configuration requires the native environment/document publisher.'), { code: 'LIBRARY_ENVIRONMENT_UNAVAILABLE' });
    }

    const outcome = await this.application.publishBlocklyEnvironmentMutation(project, async programRef => {
      if (!current()) throw new Error('Project changed before the board environment operation.');

      const planned = typeof target === 'function' ? await target() : target;

      if (!current()) throw new Error('Project changed while preparing the original board environment.');

      const raw = window['fs'].readFileSync(`${project}/package.json`, 'utf8');

      const result = await host.configure(project, { operation, programRef,
        files: { 'package.json': { expectedHash: `sha256:${await sha256Hex(raw)}`, content: JSON.stringify(planned, null, 2) } } });

      if (!current()) throw new Error('Project changed during the board environment operation.');

      this.acceptLibraryStatus(project, result);

      environment = result.environment;

      return result;
    }, request);

    if (!outcome.projectSaved || outcome.partial) throw Object.assign(new Error(outcome.error || 'Board environment/source publication is incomplete.'), outcome,
      { ...(outcome.environmentRolledBack ? {} : { environment }), candidateApplied: false });
    if (!current()) throw new Error('Project changed after board source publication.');
    // Publishing the document can also update ailyBlocklyUsedLibraries.
    // Re-read this exact environment after those writes so the caller can
    // verify the final manifest hash without relaxing dependency checks.
    if (environment?.requestId && environment.hashes && typeof host.observeEnvironment === 'function') {
      const observed = await host.observeEnvironment(project, { requestId: environment.requestId });
      const final = observed?.environment;
      if (!current() || final?.requestId !== environment.requestId || final.status !== 'completed'
        || final.current !== true || final.candidateApplied !== false || final.project !== environment.project
        || final.executor?.instanceId !== environment.executor?.instanceId || !final.hashes?.package) {
        throw Object.assign(new Error('The original board environment changed during document publication.'),
          { ...outcome, partial: true, environment, candidateApplied: false });
      }
      environment = final;
    }
    return { ...outcome, environment, candidateApplied: false };
  }

  /** An external manifest edit is reconciled against its current bytes. The
   * watcher never uninstalls packages or reloads/saves the canvas on its own. */

  async reconcileBlocklyEnvironment(removedBoards: string[] = []): Promise<void> {
    const project = this.currentProjectPath, current = this.captureCurrentProjectGuard();
    const target = await this.getPackageJson(project);

    for (const name of removedBoards) for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      if (target[field]) { target[field] = { ...target[field] }; delete target[field][name]; }
    }

    if (!current()) throw new Error('Project changed before its external board configuration could reconcile.');

    await this.publishManifestEnvironment(target, 'board-reconcile');
    this.boardChangeSubject.next();
  }

  /**
   * 添加或更新宏定义
   * @param macro 宏定义字符串，如 "BOARD_SCREEN_COMBO=501"
   */
  async addMacro(macro: string) {
    const pkg = await this.getPackageJson();

    if (!pkg.MACROS) {
      pkg.MACROS = [];
    }

    // 规范化为字符串数组（如果存储为 [[...], [...]] 则取首元素）
    const normalized: string[] = (pkg.MACROS || []).map((m: any) => {
      if (Array.isArray(m)) return String(m[0] || '').trim();

      return String(m || '').trim();
    }).filter((s: string) => s.length > 0);

    // 提取宏名称（等号前的部分），并支持无等号的宏定义
    const macroName = macro.split('=')[0];

    // 查找已有的同名项（以名称为准，不区分是否带赋值）
    const existingIndex = normalized.findIndex((entry) => {
      const entryName = entry.split('=')[0];

      return entryName === macroName;
    });

    if (existingIndex !== -1) {
      // 替换同名项
      normalized[existingIndex] = macro;
    } else {
      // 追加新宏
      normalized.push(macro);
    }

    // 在写入前再次读取最新的 package.json，防止并发写入覆盖
    const latestPkg = await this.getPackageJson();

    if (!latestPkg.MACROS) latestPkg.MACROS = [];

    // 规范化并写回到最新 pkg
    latestPkg.MACROS = normalized.map(s => [s]);

    console.log('addMacro -> normalized macros to write:', latestPkg.MACROS);
    await this.setPackageJson(latestPkg);
    console.log('✅ 添加宏定义:', macro, '当前宏列表:', latestPkg.MACROS);
  }

  /**
   * 删除宏定义
   * @param macroName 宏名称，如 "BOARD_SCREEN_COMBO"
   */
  async removeMacro(macroName: string) {
    const pkg = await this.getPackageJson();

    if (!pkg.MACROS || pkg.MACROS.length === 0) {
      return;
    }

    // 规范化为字符串数组（兼容 ['A'] 或 [['A=1']] 等存储形式）
    const normalized: string[] = (pkg.MACROS || []).map((m: any) => {
      if (Array.isArray(m)) return String(m[0] || '').trim();

      return String(m || '').trim();
    }).filter((s: string) => s.length > 0);

    // 过滤掉名称匹配的宏（既匹配 "NAME" 又匹配 "NAME=..."）
    const filtered = normalized.filter(entry => {
      const name = entry.split('=')[0];

      return name !== macroName;
    });

    // 在写入前再次读取最新的 package.json，防止并发写入覆盖
    const latestPkg = await this.getPackageJson();

    if (!latestPkg.MACROS) latestPkg.MACROS = [];

    latestPkg.MACROS = filtered.map(s => [s]);

    console.log('removeMacro -> normalized macros to write:', latestPkg.MACROS);
    await this.setPackageJson(latestPkg);
    console.log('🗑️ 删除宏定义:', macroName, '当前宏列表:', latestPkg.MACROS);
  }

  /**
   * 获取所有宏定义
   * @returns 宏定义数组，如 ["BOARD_SCREEN_COMBO=501", "BBXX"]
   */
  async getMacros(): Promise<string[]> {
    const pkg = await this.getPackageJson();

    if (!pkg.MACROS || pkg.MACROS.length === 0) {
      return [];
    }

    return (pkg.MACROS || []).map((m: any) => {
      if (Array.isArray(m)) return String(m[0] || '');

      return String(m || '');
    }).filter((s: string) => s.length > 0);
  }

  /**
   * 获取编译时的宏定义参数
   * @returns 如 "BOARD_SCREEN_COMBO=501,BBXX"
   */
  async getBuildMacrosString(): Promise<string> {
    const macros = await this.getMacros();

    return macros.join(',');
  }
  // 获取开发板名称（Blockly: @aily-project/board-*；Aily Code: @aily-project/coder-*）
  async getBoardModule() {
    const prjPackageJson = await this.getPackageJson();

    return this.boardModuleFromManifest(prjPackageJson, this.currentProjectPath);
  }

  private boardModuleFromManifest(prjPackageJson: any, projectPath: string): string | undefined {
    const deps = Object.keys(prjPackageJson.dependencies || {});

    const fromDeps =
      deps.find((dep) => isAilyBoardPackageName(dep))
      ?? deps.find((dep) => dep.startsWith('@aily-project/coder-'));

    if (fromDeps) {
      return fromDeps;
    }

    const boardDeps = Object.keys(prjPackageJson.boardDependencies || {});

    const fromBoardDeps =
      boardDeps.find((dep) => isAilyBoardPackageName(dep))
      ?? boardDeps.find((dep) => dep.startsWith('@aily-project/coder-'));

    if (fromBoardDeps) {
      return fromBoardDeps;
    }

    if (projectPath) {
      const aciPath = `${projectPath}/project.aci`;

      if (window['fs'].existsSync(aciPath)) {
        try {
          const aci = JSON.parse(this.electronService.readFile(aciPath));
          const boardPackage = String(aci?.target?.boardPackage ?? '').trim();

          if (boardPackage) {
            return boardPackage;
          }

          const board = String(aci?.target?.board ?? '').trim();

          if (isAilyScopedPackageName(board)) {
            return board;
          }
        } catch {
          /* ignore */
        }
      }
    }

    return undefined;
  }
  /** Coder execution must choose a target before dependency preparation or port selection. */
  async ensureCoderBoardSelected(projectPath = this.currentProjectPath): Promise<boolean> {
    if (!projectPath || !this.configService.isCoderProduct() || !this.isAilyCodeProject(projectPath)) return true;

    const project = projectPath === this.currentProjectPath ? this : this.getCoderProjectContext(projectPath);
    const current = project.captureCurrentProjectGuard();

    if (await project.getBoardModule()) return true;
    if (!current()) return false;

    this.message.warning(CODER_BOARD_REQUIRED_MESSAGE);
    await this.application.openCoderBoardSelector(projectPath);

    return false;
  }

  // 获取开发板模块的package.json
  async getBoardPackageJson(boardModule?: string) {
    boardModule ??= await this.getBoardModule();

    const boardPackageJsonPath = `${this.currentProjectPath}/node_modules/${boardModule}/package.json`;

    return JSON.parse(this.electronService.readFile(boardPackageJsonPath));
  }

  /** 主板包声明的 SDK、编译器和工具依赖，供配置、编辑器与构建使用。 */
  async getBoardDependencies(): Promise<Record<string, string>> {
    try {
      const boardPackageJson = await this.getBoardPackageJson();

      return { ...(boardPackageJson?.boardDependencies || {}) };
    } catch {
      return {};
    }
  }

  private boardCompileBackends?: Map<string, { settingsKey: string; boardModule: string; boardVersion: string; cloud: boolean }>;
  private localBuildOperations?: Map<ProjectDependencySession, BuildBackendOperation>;

  /** 编译和它的外层上传共享一次后端选择，最后一个调用退出后恢复用户偏好。 */
  beginBuildBackendOperation(projectPath = this.currentProjectPath) {
    const session = this.getProjectDependencySession(projectPath);
    const operations = this.localBuildOperations ??= new Map();
    let operation = operations.get(session);
    const isNested = !!operation;

    if (!operation) { operation = { local: false, owners: 0 }; operations.set(session, operation); }

    operation.owners++;

    let released = false;

    const guard = () => {
      if (released) throw new Error('Build operation has ended.');

      this.assertProjectDependencySession(session);
    };

    return {
      isNested,
      get local() { return operation.local; },
      useLocal: () => { guard(); operation.local = true; },
      useCloud: () => {
        guard();

        if (this.configService.getCompileBackend() !== 'cloud') throw new Error('Cloud compilation is no longer available.');

        operation.local = false;
      },
      release: () => {
        if (released) return;

        released = true;

        if (--operation.owners === 0 && operations.get(session) === operation) operations.delete(session);
      },
    };
  }

  private usesLocalBuildOperation(projectPath: string): boolean {
    const session = this.dependencyLifecycle.get(projectPath);

    return !!session && !session.signal.aborted && this.dependencyBackendKeys?.get(session) === this.getCompileBackendKey()
      && !!this.localBuildOperations?.get(session)?.local;
  }

  getPreferredCompileBackend(): 'cloud' | 'local' {
    return this.configService.data?.compile?.backend === 'cloud' ? 'cloud' : 'local';
  }

  async requireBoardBuildAccess(root: string, current: () => boolean, moduleName?: string): Promise<void> {
    const board = moduleName ?? await this.getBoardModule();
    if (!current() || !board) throw Object.assign(new Error('开发板不可用，请重新选择开发板。'), { buildOutcome: 'not-started' });
    const file = this.electronService.pathJoin(root, 'node_modules', board, 'package.json');
    const pkg = JSON.parse(this.electronService.readFile(file));
    await this.injector.get(BoardAuthPromptService).requireForBuild(pkg, current);
  }

  isCloudBuild(projectPath = this.currentProjectPath): boolean {
    if (this.configService?.getCompileBackend?.() !== 'cloud') return false;
    if (this.usesLocalBuildOperation(projectPath)) return false;

    // Availability must never silently replace the selected compile backend.
    // Only an explicit task-local switch may prepare local SDK/compiler packages.
    return true;
  }

  private unsupportedCloudBoard(boardModule: string, boardVersion: string): Error {
    const message = `${this.translate.instant('PROJECT.CLOUD_BOARD_UNSUPPORTED')} (${boardModule}@${boardVersion}) ${this.translate.instant('CLOUD_BUILD.SWITCH_TO_LOCAL')}`;

    return Object.assign(new Error(message), { code: 'CLOUD_BOARD_UNSUPPORTED' });
  }

  /** Unsupported cloud boards require an explicit local choice before SDK preparation. */
  async resolveCompileBackend(session?: ProjectDependencySession, refresh = false): Promise<'cloud' | 'local'> {
    if (this.configService.getCompileBackend() !== 'cloud') return 'local';
    if (this.usesLocalBuildOperation(this.currentProjectPath)) return 'local';

    const projectPath = this.currentProjectPath, settingsKey = this.getCompileBackendKey();

    const guard = () => {
      if (session) this.assertProjectDependencySession(session);

      if (projectPath !== this.currentProjectPath || settingsKey !== this.getCompileBackendKey()) {
        throw Object.assign(new Error('Board support lookup was replaced.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
      }
    };

    const boardModule = await this.getBoardModule();

    guard();

    if (!boardModule) return 'local';

    const boardPackage = await this.getBoardPackageJson(boardModule);
    const boardVersion = boardPackage.version;

    guard();

    // A successful full catalog already established support for this exact installed board.
    // The new job will still discover live targets before generating code.
    const known = this.cloudBoardProfileCache;

    if (refresh && known?.profile.boardModule === boardModule && known.profile.boardVersion === boardVersion) {
      const board = JSON.parse(this.electronService.readFile(`${projectPath}/node_modules/${boardModule}/board.json`));
      const digest = await sha256Hex(canonicalCloudJson({ package: boardPackage, board }));

      guard();

      const owner = this.dependencyLifecycle.get(projectPath);

      if (known === this.cloudBoardProfileCache && known.key === this.cloudBoardProfileKey(
        settingsKey, projectPath, owner, boardModule, boardVersion, digest)) return 'cloud';
    }

    const cached = this.boardCompileBackends?.get(projectPath);

    if (!refresh && cached?.settingsKey === settingsKey && cached.boardModule === boardModule && cached.boardVersion === boardVersion) {
      if (!cached.cloud) throw this.unsupportedCloudBoard(boardModule, boardVersion);

      return 'cloud';
    }

    const bridge = window['cloudBuild'];

    const restartRequired = () => Object.assign(new Error(this.translate.instant('PROJECT.CLOUD_BRIDGE_RESTART_REQUIRED')),
      { code: 'CLOUD_BRIDGE_UNAVAILABLE' });

    if (typeof bridge?.boardSupport !== 'function') throw restartRequired();
    // The dependency preflight and compile admission may ask about the same
    // board. Only a live build owns a shared request. Its last owner drops it,
    // so a later user action always gets a fresh check, including after failure.
    const operation = session && this.localBuildOperations?.get(session);
    const key = JSON.stringify([projectPath, settingsKey, boardModule, boardVersion]);
    const lookup = operation?.support?.key === key ? operation.support : {
      key, promise: bridge.boardSupport({ ...getCloudBuildSettings(this.configService.data), boardModule, boardVersion }),
    };
    if (operation) operation.support = lookup;
    const forget = () => { if (operation && operation.support === lookup) delete operation.support; };
    const support = await lookup.promise.catch(error => {
      forget();
      guard();
      // 开发时刷新页面会重载 preload，但不会更新已运行的主进程 IPC。
      if (error?.code === 'CLOUD_BUILD_ERROR' && error?.message === 'Unknown cloud build operation.') throw restartRequired();
      throw error;
    });
    guard();

    const currentModule = await this.getBoardModule();

    guard();

    if (currentModule !== boardModule) {
      throw Object.assign(new Error('Board changed during support lookup.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
    }

    const currentVersion = (await this.getBoardPackageJson(currentModule)).version;

    guard();

    if (currentVersion !== boardVersion) {
      throw Object.assign(new Error('Board changed during support lookup.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
    }

    // 以接口支持字段为准；HTTP、超时和协议错误由主进程保留，不作为不支持。
    const unsupported = support.supported === false;

    if (unsupported && support.reason === 'offline') {
      forget();
      this.boardCompileBackends?.delete(projectPath);

      throw Object.assign(new Error(`${this.translate.instant('PROJECT.CLOUD_BOARD_OFFLINE')} (${boardModule}@${boardVersion})`),
        { code: 'CLOUD_BOARD_OFFLINE' });
    }

    (this.boardCompileBackends ??= new Map()).set(projectPath, { settingsKey, boardModule, boardVersion, cloud: !unsupported });

    if (unsupported) throw this.unsupportedCloudBoard(boardModule, boardVersion);

    return 'cloud';
  }

  private cloudBoardProfileCache?: { key: string; profile: CloudBoardProfile };

  private cloudBoardProfileLookups?: Map<string, {
    promise: Promise<CloudBoardProfile>;
    refresh: boolean;

    followRefresh: (result: Promise<CloudBoardProfile>) => void;
  }>;
  private cloudBoardProfileKey(settings: string, path: string, session: ProjectDependencySession | undefined,
    module: string, version: string, digest: string): string {
    return JSON.stringify([settings, path, session?.projectSessionId, module, version, digest]);
  }

  /** 根据已安装开发板包和原始 board.json 的内容摘要，匹配 Gateway 已注册的精确编译目标。 */
  async getCloudBoardProfile(
    options: { refresh?: boolean; compileAction?: 'compile' | 'analysis'; projection?: Map<string, Promise<CloudBoardProfile>> } = {},
    session?: ProjectDependencySession,
  ): Promise<CloudBoardProfile> {
    if (!this.isCloudBuild()) throw new Error('Cloud compilation is not selected.');

    const settingsKey = this.getCompileBackendKey();
    const projectPath = this.currentProjectPath;
    const ownerSession = session ?? this.dependencyLifecycle.get(projectPath);

    // 请求返回后重新校验工程、会话和后端，防止迟到响应污染新工程或切换后的编译配置。
    const guard = () => {
      if (ownerSession) this.assertProjectDependencySession(ownerSession);

      if (this.dependencyLifecycle.get(projectPath) !== ownerSession) {
        throw Object.assign(new Error('Cloud target lookup session was replaced.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
      }

      if (settingsKey !== this.getCompileBackendKey() || projectPath !== this.currentProjectPath) {
        throw Object.assign(new Error('Cloud target lookup was replaced.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
      }
    };

    guard();

    const boardModule = await this.getBoardModule();

    guard();

    const boardPackage = await this.getBoardPackageJson(boardModule);

    guard();

    if (!boardModule || !boardPackage?.version) throw new Error(this.translate.instant('PROJECT.CLOUD_TARGET_LOOKUP_FAILED'));

    const boardVersion = boardPackage.version;
    const boardJsonPath = `${projectPath}/node_modules/${boardModule}/board.json`;
    const board = JSON.parse(this.electronService.readFile(boardJsonPath));
    // 摘要必须使用磁盘原始板包，不能改用会规范化 MCU 或附加运行态引脚的 getBoardJson。
    const originalBoardInput = canonicalCloudJson({ package: boardPackage, board });
    const boardDigest = await sha256Hex(originalBoardInput);

    guard();

    const key = this.cloudBoardProfileKey(settingsKey, projectPath, ownerSession, boardModule, boardVersion, boardDigest);
    const projection = options.projection;

    if (projection?.size && !projection.has(key)) {
      throw Object.assign(new Error('Board changed during runtime configuration.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
    }

    const cached = this.cloudBoardProfileCache?.key === key ? this.cloudBoardProfileCache.profile : undefined;

    if (!options.refresh && cached && !projection?.has(key)) {
      projection?.set(key, Promise.resolve(cached));

      return cached;
    }

    const pending = this.cloudBoardProfileLookups ??= new Map();
    // 菜单与工程后台预取共享同一目标。编译可以发起新的权威查询。
    const active = pending.get(key);
    const existing = projection?.get(key) ?? (active && (!options.refresh || active.refresh) ? active.promise : undefined);

    if (existing) {
      projection?.set(key, existing);

      try { return await existing; } finally { guard(); }
    }

    let catalogTicket: string | undefined;

    const lookupResult = (async () => {
      const gateway = window['cloudBuild'];

      if (!gateway?.targets) throw new Error(this.translate.instant('PROJECT.CLOUD_BRIDGE_RESTART_REQUIRED'));

      const settings = getCloudBuildSettings(this.configService?.data);

      const lookup = async (): Promise<CloudBoardProfile | undefined> => {
        const targets = await gateway.targets({ ...settings, boardModule, boardVersion, boardDigest,
          ...(options.refresh ? { forBuild: true, compileAction: options.compileAction ?? 'compile' } : {}) });

        if (options.refresh && typeof targets?.catalogTicket === 'string') catalogTicket = targets.catalogTicket;

        guard();

        const currentModule = await this.getBoardModule();

        guard();

        const currentPackage = await this.getBoardPackageJson(currentModule);

        guard();

        if (currentModule !== boardModule || canonicalCloudJson({ package: currentPackage,
          board: JSON.parse(this.electronService.readFile(boardJsonPath)) }) !== originalBoardInput) {
          throw Object.assign(new Error('Board changed during cloud target lookup.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
        }

        return selectCloudBoardProfile(targets?.profiles, { boardModule, boardVersion, boardDigest });
      };

      // 每次新编译刷新整板目标，重新按空闲状态和优先级选择，避免旧宿主机缓存固定后续任务。
      // 新任务会绑定新目标摘要；同任务重试和产物复用仍使用各自的严格编译契约校验。
      const profile = await lookup();

      if (!profile) {
        throw Object.assign(new Error(this.translate.instant('PROJECT.CLOUD_TARGET_UNAVAILABLE')),
          { code: 'CLOUD_TARGET_UNAVAILABLE' });
      }

      return profile;
    })().catch(error => {
      guard();

      if (['CLOUD_BOARD_NOT_ENABLED', 'CLOUD_BOARD_UNSUPPORTED', 'CLOUD_BOARD_OFFLINE'].includes(error?.code)) {
        throw Object.assign(new Error(`${this.translate.instant(`PROJECT.${error.code}`)} (${boardModule}@${boardVersion})`),
          { code: error.code });
      }

      throw error;
    });

    // If a build overtakes a slow menu lookup, existing readers follow the build's
    // result. A late response from the original lookup cannot restore stale options.
    let followRefresh!: (result: Promise<CloudBoardProfile>) => void;

    const promise = new Promise<CloudBoardProfile>((resolve, reject) => {
      followRefresh = resolve;

      lookupResult.then(resolve, reject);
    });

    const request = { promise, refresh: !!options.refresh, followRefresh };

    if (options.refresh && cached) this.cloudBoardProfileCache = undefined;

    pending.set(key, request);
    active?.followRefresh(promise);
    projection?.set(key, promise);

    try {
      const profile = await promise;

      guard();

      if (pending.get(key) !== request) return profile;

      this.cloudBoardProfileCache = { key, profile };

      // Only the foreground caller owns this single-use main-process catalog.
      return catalogTicket ? { ...profile, catalogTicket } : profile;
    } finally {
      if (pending.get(key) === request) pending.delete(key);
    }
  }

  /** 为分区管理等功能提供统一的构建属性：本地读取 SDK，云端使用已注册元数据。 */
  async getBoardBuildProperties(overrides: Record<string, unknown> = {}): Promise<Record<string, string>> {
    const boardJson = this.currentBoardConfig || await this.getBoardJson();
    const boardName = this.getBoardNameFromBoardJson(boardJson);

    if (!boardName) throw new Error('Board identifier is unavailable.');

    // 本次读取复用同一目标，避免属性与默认值分别触发板包读取和摘要计算。
    const cloudProfile = this.isCloudBuild() ? await this.getCloudBoardProfile() : undefined;
    const raw = cloudProfile ? cloudBoardProperties(cloudProfile, boardName) : await this.getRawBoardsTxtConfig(boardName);

    if (!raw) throw new Error(this.translate.instant('PROJECT.SDK_CONFIG_NOT_READY'));

    const pkg = await this.getPackageJson();
    const options = { ...pkg?.projectConfig, ...overrides };
    const selected = cloudProfile ? getCloudBoardOptions(cloudProfile, options) : options;
    const result: Record<string, string> = {};
    const prefix = boardName + '.';

    for (const [key, value] of Object.entries(raw)) if (key.startsWith(prefix) && !key.startsWith(prefix + 'menu.')) result[key.slice(prefix.length)] = value;

    for (const [menu, option] of Object.entries(selected)) {
      const optionPrefix = `${prefix}menu.${menu}.${option}.`;

      for (const [key, value] of Object.entries(raw)) if (key.startsWith(optionPrefix)) result[key.slice(optionPrefix.length)] = value;
    }

    return result;
  }

  /** Materialize custom partitions before either backend captures its build inputs. */
  async ensureCustomPartitionFile(projectPath = this.currentProjectPath, assertCurrent: () => void = () => {}) {
    const project = this.isAilyCodeProject(projectPath) && !this.isCoderProjectContext
      ? this.getCoderProjectContext(projectPath) : this;

    if (project.currentProjectPath !== projectPath) throw new Error('BUILD_SOURCE_STALE: Build project changed.');

    return ensureProjectPartitionFile(project, window['fs'], window['path'], assertCurrent);
  }

  async getCloudPartitionTemplate(name: string): Promise<string | null> {
    // 云编译不要求本地 SDK，通过目标元数据获取与服务器一致的分区模板。
    const templates = (await this.getCloudBoardProfile()).metadata.partitionTemplates;

    return templates?.[name] ?? templates?.[`${name}.csv`] ?? null;
  }

  // 获取开发板配置文件board.json
  private readonly runtimeBoardModules = new WeakMap<object, string>();

  /** Identity of the configuration actually loaded, not a mutable manifest lookup. */
  getRuntimeBoardModule(): string | undefined {
    return this.currentBoardConfig && this.runtimeBoardModules.get(this.currentBoardConfig);
  }

  async getBoardJson() {
    const boardModule = await this.getBoardModule();

    if (!boardModule) {
      throw new Error('未找到开发板模块');
    }

    const boardJsonPath = `${this.currentProjectPath}/node_modules/${boardModule}/board.json`;

    if (!window['fs'].existsSync(boardJsonPath)) {
      throw new Error('开发板配置文件不存在: ' + boardJsonPath);
    }

    const board = JSON.parse(this.electronService.readFile(boardJsonPath));

    normalizeBoardMcuDeclaration(board);
    this.runtimeBoardModules.set(board, boardModule);

    return board;
  }

  /**
   * 从工程 node_modules 主板包同步 board.json 到 currentBoardConfig。
   * Blockly 在 loadProject 内设置；Aily Code（code-editor-pro）在依赖就绪后调用。
   */
  async syncCurrentBoardConfig(session?: ProjectDependencySession): Promise<boolean> {
    try {
      if (session) this.assertProjectDependencySession(session);
      const coder = this.isAilyCodeProject();
      if (coder && !await this.getBoardModule()) {
        this.currentBoardConfig = null;
        window['boardConfig'] = null;

        this.boardConfigUpdatedSubject.next(null);

        return false;
      }
      let boardJson = await this.getBoardJson();
      if (session) this.assertProjectDependencySession(session);
      // 本地 SDK 可能在打开工程后才就绪。依赖同步时沿用打开工程的串口映射。
      if (!coder && boardJson.cdcSerialPort?.length && !this.isCloudBuild()) {
        boardJson = await this.resolveBoardConfigForRuntime(boardJson, null);
        if (session) this.assertProjectDependencySession(session);
      }
      this.currentBoardConfig = boardJson;
      window['boardConfig'] = boardJson;

      this.boardConfigUpdatedSubject.next(boardJson);

      return true;
    } catch (e) {
      if (session) this.assertProjectDependencySession(session);

      console.warn('同步开发板配置失败:', e);

      return false;
    }
  }

  /** A null profile restores package defaults and explicit project choices without network access. */
  async resolveBoardConfigForRuntime(rawBoardJson?: any, cloudProfile?: CloudBoardProfile | null): Promise<any> {
    const current = this.captureCurrentProjectGuard();
    const settingsKey = this.getCompileBackendKey();
    const boardJson = rawBoardJson ?? await this.getBoardJson();
    const resolvedBoardJson = JSON.parse(JSON.stringify(boardJson));

    normalizeBoardMcuDeclaration(resolvedBoardJson);

    const boardModule = this.runtimeBoardModules.get(boardJson);

    if (boardModule) this.runtimeBoardModules.set(resolvedBoardJson, boardModule);

    // One projection uses the same signed metadata for pins and CDC. A later
    // menu open or build can retry even if this projection's lookup failed.
    const projection = new Map<string, Promise<CloudBoardProfile>>();
    const readProfile = () => cloudProfile ? Promise.resolve(cloudProfile) : this.getCloudBoardProfile({ projection });

    if (!this.isCoderProjectContext) {
      const hasPinMenu = this.currentBoardMenuConfig?.some(item =>
        item.extra?.syncPinConfig || item.children?.some(child => child.extra?.syncPinConfig));

      if (hasPinMenu) {
        // Restore an explicitly selected variant from the installed SDK while offline.
        // A verified cloud profile may later supply different signed defaults.
        const pinProfile = cloudProfile === null ? null : readProfile;
        const menu = await this.getBoardConfigMenu({ persistDefaults: false }, resolvedBoardJson, pinProfile);
        const selected = menu.flatMap(item => item.children || []).find(item => item.check && item.extra?.syncPinConfig);

        if (selected) {
          const pins = await this.getVariantConfig(selected.extra?.build?.variant || null,
            selected.extra?.build?.variant_h || 'variant_generic.h', pinProfile);

          for (const [key, value] of Object.entries(pins || {})) if (Array.isArray(value)) resolvedBoardJson[key] = JSON.parse(JSON.stringify(value));
        }
      }

      const packageJson = await this.getPackageJson();

      for (const [key, value] of Object.entries(packageJson?.ailyBoardOverrides || {})) {
        if (Array.isArray(value)) resolvedBoardJson[key] = JSON.parse(JSON.stringify(value));
      }
    }
    const cdcEnabled = await this.isCdcOnBootEnabledForProject(
      resolvedBoardJson, undefined, cloudProfile === null ? null : readProfile, { optionalSdk: true },
    );
    if (!current() || settingsKey !== this.getCompileBackendKey()) {
      throw Object.assign(new Error('Board configuration was replaced.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
    }
    // SDK 或云目标暂未就绪时，保留板包原始运行端口。
    if (cdcEnabled !== undefined) this.application.applyCdcSerialPortOverrides(resolvedBoardJson, cdcEnabled);

    return resolvedBoardJson;
  }

  async hydrateCloudBoardAfterOpen(board: any, assertCurrent: () => void,
    publishWhenIdle?: (publish: () => void) => Promise<void>): Promise<CloudBoardProfile | undefined> {
    try { return await this.projectCloudBoardProfile(board, assertCurrent, true, publishWhenIdle); }

    catch {
      // Opening remains usable offline. The next cloud build reports its own fresh lookup.
      return undefined;
    }
  }

  prepareCloudBoardForBuild(board: any, assertCurrent: () => void): Promise<CloudBoardProfile> {
    return this.projectCloudBoardProfile(board, assertCurrent, false);
  }

  private async projectCloudBoardProfile(board: any, assertCurrent: () => void, background: boolean,
    publishWhenIdle?: (publish: () => void) => Promise<void>): Promise<CloudBoardProfile> {
    const request = this.cloudBoardProjectionRequest = {};
    const current = this.captureCurrentProjectGuard();
    const settings = this.getCompileBackendKey();

    const check = () => {
      assertCurrent();

      if (!current() || settings !== this.getCompileBackendKey() || !this.isCloudBuild()
        || this.cloudBoardProjectionRequest !== request || this.currentBoardConfig !== board) {
        throw Object.assign(new Error('Cloud board configuration was replaced.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
      }
    };

    check();

    const profile = await this.getCloudBoardProfile({ refresh: !background });

    check();

    const resolved = await this.resolveBoardConfigForRuntime(undefined, profile);

    check();

    if (canonicalCloudJson(resolved) !== canonicalCloudJson(board)) {
      const publish = () => {
        check();

        this.currentBoardConfig = resolved;

        if (this.isCoderProjectContext) this.boardConfigUpdatedSubject.next(resolved);
        else {
          window['boardConfig'] = resolved;

          this.cloudBoardHydratedSubject.next(resolved);
        }
      };

      if (publishWhenIdle) await publishWhenIdle(publish);
      else publish();
    }

    return profile;
  }

  async refreshRuntimeBoardConfig(): Promise<any> {
    const resolvedBoardJson = await this.resolveBoardConfigForRuntime();

    this.currentBoardConfig = resolvedBoardJson;

    if (!this.isCoderProjectContext) window['boardConfig'] = resolvedBoardJson;

    this.boardConfigUpdatedSubject.next(resolvedBoardJson);

    return resolvedBoardJson;
  }

  async isCdcOnBootEnabledForProject(
    rawBoardJson?: any,
    cdcOnBootOption?: string,
    readProfile: (() => Promise<CloudBoardProfile>) | null = () => this.getCloudBoardProfile(),
    { optionalSdk = false }: { optionalSdk?: boolean } = {},
  ): Promise<boolean | undefined> {
    try {
      const boardJson = rawBoardJson ?? await this.getBoardJson();

      if (!Array.isArray(boardJson?.cdcSerialPort) || boardJson.cdcSerialPort.length === 0) {
        return false;
      }

      const core = String(boardJson?.core || '');

      if (!core.includes('esp32')) {
        return false;
      }

      const boardName = this.getBoardNameFromBoardJson(boardJson);

      if (!boardName) {
        return false;
      }

      const packageJson = await this.getPackageJson();
      const selectedOption = cdcOnBootOption ?? packageJson?.projectConfig?.CDCOnBoot;

      // Espressif 的显式 CDC 选项可离线生效；完整目标与配置校验仍在编译预检执行。
      if (this.isCloudBuild()) {
        if (selectedOption === 'cdc') return true;
        if (selectedOption === 'default' || selectedOption === 'disabled') return false;
        if (!readProfile) return undefined;
      }

      const profile = this.isCloudBuild() && readProfile ? await readProfile() : undefined;
      const rawBoardConfig = profile ? cloudBoardProperties(profile, boardName) : await this.getRawBoardsTxtConfig(boardName, optionalSdk);
      if (!rawBoardConfig) {
        return optionalSdk ? undefined : false;
      }

      // 本地未保存选项时，菜单和 Builder 都采用 SDK 首项。开关取决于编译属性，不能猜选项 ID。
      const option = selectedOption ?? (profile
        ? getCloudBoardOptions(profile)['CDCOnBoot']
        : this.extractMenuOptions(rawBoardConfig, 'CDCOnBoot')[0]?.data);
      if (option !== undefined) {
        const key = `${boardName}.menu.CDCOnBoot.${option}`;
        const flag = rawBoardConfig[`${key}.build.cdc_on_boot`];
        if (flag !== undefined) return flag === '1';
        if (rawBoardConfig[key] === undefined) return false;
      }
      // 无菜单或有效选项没有覆盖基础属性时，沿用本地 SDK 的板级配置。
      return !profile && rawBoardConfig[`${boardName}.build.cdc_on_boot`] === '1';
    } catch (error) {
      if ((error as any)?.code === 'PROJECT_DEPENDENCY_CANCELLED') throw error;

      console.warn('[ProjectService] failed to resolve CDCOnBoot state:', error);

      return this.isCloudBuild() ? undefined : false;
    }
  }

  private getBoardNameFromBoardJson(boardJson: any): string | null {
    const type = boardJson?.type;

    if (typeof type !== 'string' || !type) {
      return null;
    }

    const parts = type.split(':');

    return parts[parts.length - 1] || null;
  }

  private async getRawBoardsTxtConfig(boardName: string, optionalSdk = false, installedOnly = false): Promise<Record<string, string> | null> {
    // 将云端注册属性转成现有 boards.txt 键格式，复用菜单和 CDC 的本地解析逻辑。
    if (!installedOnly && this.isCloudBuild()) return cloudBoardProperties(await this.getCloudBoardProfile(), boardName);

    try {
      const sdkPath = await this.getSdkPath({ optional: optionalSdk });

      if (!sdkPath) {
        return null;
      }

      const boardsFilePath = `${sdkPath}/boards.txt`;

      if (!window['fs'].existsSync(boardsFilePath)) {
        if (optionalSdk) console.warn('[ProjectService] SDK configuration is not ready:', boardsFilePath);

        return null;
      }

      const boardsContent = window['fs'].readFileSync(boardsFilePath, 'utf8');
      const lines = boardsContent.split('\n');

      return this.parseBoardsConfig(lines, boardName);
    } catch (error) {
      console.warn('[ProjectService] failed to read raw boards.txt config:', error);

      return null;
    }
  }

  // 获取开发板根目录路下得特殊配置文件，如 ESP32 需要的 partitions.csv
  async getBoardFile(fileName: string) {
    const boardModule = await this.getBoardModule();

    if (!boardModule) {
      throw new Error('未找到开发板模块');
    }

    const filePath = `${this.currentProjectPath}/node_modules/${boardModule}/${fileName}`;

    if (!window['fs'].existsSync(filePath)) {
      return null;
    }

    return filePath;
  }

  // 获取开发板特殊配置文件，如 STM32 需要的特殊配置
  async getJsonConfig(fileName: string) {
    const boardModule = await this.getBoardModule();

    if (!boardModule) {
      throw new Error('未找到开发板模块');
    }

    const configPath = `${this.currentProjectPath}/node_modules/${boardModule}/${fileName}`;

    if (!window['fs'].existsSync(configPath)) {
      throw new Error('配置文件不存在: ' + configPath);
    }

    return JSON.parse(this.electronService.readFile(configPath));
  }

  // 修改开发板配置文件board.json， 如 STM32需要，传入新的data
  async setBoardJson(data: any) {
    const boardModule = await this.getBoardModule();

    if (!boardModule) {
      throw new Error('未找到开发板模块');
    }

    const boardJsonPath = `${this.currentProjectPath}/node_modules/${boardModule}/board.json`;

    if (!window['fs'].existsSync(boardJsonPath)) {
      throw new Error('开发板配置文件不存在: ' + boardJsonPath);
    }

    // Coder owns persistent source files. Updating pins must not reopen its
    // iframe (or activate a background tab) while a menu transaction is running.
    if (this.isCoderProjectContext) {
      const boardJson = JSON.parse(this.electronService.readFile(boardJsonPath));

      window['fs'].writeFileSync(boardJsonPath, JSON.stringify({ ...boardJson, ...data }, null, 2));
      await this.syncCurrentBoardConfig();
      this.boardChangeSubject.next();

      return;
    }

    const packageJson = await this.getPackageJson();
    const pins = Object.fromEntries(Object.entries(data || {}).filter(([, value]) => Array.isArray(value)));

    await this.publishManifestEnvironment({ ...packageJson, ailyBoardOverrides: { ...packageJson.ailyBoardOverrides, ...pins } }, 'board-pins');
    this.boardChangeSubject.next();
  }

  // 获取开发板package路径
  async getBoardPackagePath() {
    const boardModule = await this.getBoardModule();

    if (!boardModule) {
      throw new Error('未找到开发板模块');
    }

    const boardPackagePath = `${this.currentProjectPath}/node_modules/${boardModule}`;

    return boardPackagePath;
  }

  /** Load the optional menu and translations shipped by the current board package. */
  async loadBoardMenuConfig(assertCurrent: () => void = () => {}): Promise<IMenuItem[]> {
    assertCurrent();
    this.currentBoardMenuConfig = [];
    this.currentBoardMenuI18nDir = '';

    try {
      const boardPackagePath = await this.getBoardPackagePath();
      assertCurrent();
      const menuPath = this.electronService.pathJoin(boardPackagePath, 'menu.json');

      if (!this.electronService.exists(menuPath)) {
        return [];
      }

      const menuConfig = JSON.parse(this.electronService.readFile(menuPath));

      if (!Array.isArray(menuConfig)) {
        throw new Error('menu.json must contain an array');
      }

      this.currentBoardMenuConfig = menuConfig as IMenuItem[];
      this.currentBoardMenuI18nDir = this.electronService.pathJoin(boardPackagePath, 'i18n');

      await this.loadCurrentBoardMenuTranslations();
      assertCurrent();
      return this.cloneCurrentBoardMenuConfig();
    } catch (error) {
      assertCurrent();
      console.warn('[ProjectService] failed to load board menu config:', error);

      this.currentBoardMenuConfig = [];
      this.currentBoardMenuI18nDir = '';

      return [];
    }
  }

  private cloneCurrentBoardMenuConfig(): IMenuItem[] {
    return JSON.parse(JSON.stringify(this.currentBoardMenuConfig)) as IMenuItem[];
  }

  private async loadCurrentBoardMenuTranslations(
    requestedLang = this.translate.currentLang || this.translate.defaultLang || 'en',
  ): Promise<void> {
    if (!this.currentBoardMenuI18nDir || !requestedLang) {
      return;
    }

    const candidates = requestedLang === 'en' ? ['en'] : [requestedLang, 'en'];

    for (const lang of candidates) {
      const i18nPath = this.electronService.pathJoin(this.currentBoardMenuI18nDir, `${lang}.json`);

      if (!this.electronService.exists(i18nPath)) {
        continue;
      }

      try {
        const translations = JSON.parse(this.electronService.readFile(i18nPath));

        if (!translations || typeof translations !== 'object' || Array.isArray(translations)) {
          throw new Error(`i18n/${lang}.json must contain an object`);
        }

        this.translate.setTranslation(requestedLang, translations, true);

        return;
      } catch (error) {
        console.warn(`[ProjectService] failed to load board menu translations (${lang}):`, error);
      }
    }
  }
  // 获取开发板 SDK 路径
  async getSdkPath(options: { optional?: boolean } = {}) {
    try {
      const boardDependencies = await this.getBoardDependencies();

      if (!boardDependencies || Object.keys(boardDependencies).length === 0) {
        throw new Error('未找到开发板 SDK 路径');
      }

      const sdkModule = Object.keys(boardDependencies).find(dep => dep.startsWith('@aily-project/sdk-'));

      if (!sdkModule) {
        throw new Error('未找到开发板 SDK 模块');
      }

      const sdkVersion = boardDependencies[sdkModule];

      const sdkBase = await window['env'].get('AILY_SDK_PATH')
        || window['path'].join(window['path'].getAppDataPath(), 'sdk');

      const sdkLibPath = resolvePlatformPackageDirOnDisk(sdkModule, sdkVersion, { sdkBase, compilersBase: '', toolsBase: '' });

      if (!sdkLibPath) {
        if (options.optional) {
          console.warn('[ProjectService] SDK is not ready:', sdkModule, sdkVersion);

          return '';
        }

        throw new Error(`SDK 库路径不存在: ${sdkModule}@${sdkVersion}`);
      }

      return sdkLibPath;
    } catch (error) {
      console.error('获取 SDK 路径失败:', error);

      return "";
    }
  }

  private parseBoardsConfig(lines: string[], boardName: string): { [key: string]: string } | null {
    const config: { [key: string]: string } = {};
    let foundBoard = false;
    let currentBoard = '';

    for (const line of lines) {
      const trimmedLine = line.trim();

      // 跳过空行和注释
      if (!trimmedLine || trimmedLine.startsWith('#')) {
        continue;
      }

      // 检查是否是开发板名称定义
      const nameMatch = trimmedLine.match(/^(\w+)\.name=(.+)$/);

      if (nameMatch) {
        currentBoard = nameMatch[1];
        foundBoard = (currentBoard === boardName);

        if (foundBoard) {
          config[`${currentBoard}.name`] = nameMatch[2];
        }

        continue;
      }

      // 以boardName.开头的行表示当前开发板的配置
      if (!foundBoard) {
        if (trimmedLine.startsWith(`${boardName}.`)) {
          foundBoard = true;
          currentBoard = boardName;
        }
      }

      // 如果找到了目标开发板，继续收集配置
      if (foundBoard && trimmedLine.startsWith(`${boardName}.`)) {
        const configMatch = trimmedLine.match(/^([^=]+)=(.*)$/);

        if (configMatch) {
          config[configMatch[1]] = configMatch[2];
        }
      }

      // 如果遇到了新的开发板定义且不是目标开发板，停止收集
      if (foundBoard && nameMatch && nameMatch[1] !== boardName) {
        break;
      }
    }

    return Object.keys(config).length > 0 ? config : null;
  }

  // 通用配置值比较。
  private compareConfigs(childData: any, currentData: any): boolean {
    return childData === currentData;
  }
  // 提取菜单选项
  private extractMenuOptions(boardConfig: { [key: string]: string }, menuType: string): any[] {
    const options: any[] = [];
    const boardName = Object.keys(boardConfig)[0].split('.')[0];
    const menuPrefix = `${boardName}.menu.${menuType}.`;

    const baseProperties = Object.fromEntries(Object.entries(boardConfig)
      .filter(([key]) => key.startsWith(boardName + '.') && !key.startsWith(boardName + '.menu.'))
      .map(([key, value]) => [key.slice(boardName.length + 1), value]));

    // 首先收集所有选项的基本信息
    const optionDatas = new Set<string>();

    for (const key in boardConfig) {
      if (key.startsWith(menuPrefix)) {
        const remainingPath = key.replace(menuPrefix, '');
        const optionData = remainingPath.split('.')[0];

        // 只处理主选项，不处理子属性
        if (!remainingPath.includes('.') || remainingPath.split('.').length === 2) {
          optionDatas.add(optionData);
        }
      }
    }

    // 构建选项列表，只包含key和data，key为menuType，data为optionData
    optionDatas.forEach(optionData => {
      const optionPrefix = `${menuPrefix}${optionData}.`;

      const properties = Object.fromEntries(Object.entries(boardConfig).filter(([key]) => key.startsWith(optionPrefix))
        .map(([key, value]) => [key.slice(optionPrefix.length), value]));

      const variant = properties['build.variant'] || properties['build.variant_h']
        ? resolveVariantPaths(baseProperties, properties) : { variant: '', header: '' };

      const option = {
        name: boardConfig[`${menuPrefix}${optionData}`] || optionData,
        key: menuType,
        data: optionData,
        check: false,
        // // 其他属性 如 build.variant
        extra: {
          sdkMenuProperties: properties,
          build: {
            variant: variant.variant,
            variant_h: variant.header
          }
        }
      }

      options.push(option);
    });

    return options;
  }

  private boardMenuSnapshots?: WeakMap<readonly IMenuItem[], () => boolean>;
  /** Checked synchronously before painting a previously opened menu. */
  isBoardConfigMenuSnapshotCurrent(rows: readonly IMenuItem[]): boolean {
    return this.boardMenuSnapshots?.get(rows)?.() ?? false;
  }

  /** Build the current board's configuration menu from its root menu.json. */
  async getBoardConfigMenu(options: { persistDefaults?: boolean; requireCloudTarget?: boolean } = {}, runtimeBoard?: any,
    readProfile: (() => Promise<CloudBoardProfile>) | null = () => this.getCloudBoardProfile()): Promise<IMenuItem[]> {
    if (!this.isCoderProjectContext && this.isAilyCodeProject()) {
      const path = this.currentProjectPath;
      const context = this.getCoderProjectContext(path);
      const menu = await context.getBoardConfigMenu(options);

      if (path === this.currentProjectPath) {
        this.currentPackageData = context.currentPackageData;

        const key = this.normalizeProjectPath(path);

        (this.boardMenuSnapshots ??= new WeakMap()).set(menu, () => this.currentProjectPath === path
          && this.coderProjectContexts.get(key) === context && context.isBoardConfigMenuSnapshotCurrent(menu));
      }

      return menu;
    }

    // Merely opening Coder's menu must not change its board/source outside the
    // saved-editor transaction. boards.txt's first option remains checked below.
    // Reading the menu may display boards.txt defaults, but it must not save a
    // configuration or start a pin-change save/reload transaction implicitly.
    let persistDefaults = options.persistDefaults === true && !this.isCoderProjectContext;
    // 菜单可能异步写入默认值和引脚，期间切换工程或后端时必须停止，避免污染新上下文。
    const projectCurrent = this.captureCurrentProjectGuard();
    const settingsKey = this.getCompileBackendKey();

    const assertCurrent = () => {
      if (!projectCurrent() || settingsKey !== this.getCompileBackendKey()) {
        throw Object.assign(new Error('Board menu session was replaced.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
      }
    };

    const board = this.currentBoardConfig;
    const declaration = this.currentBoardMenuConfig;
    const cloud = this.isCloudBuild();
    const language = this.translate.currentLang;
    const menu = this.cloneCurrentBoardMenuConfig();
    let cloudProfile: CloudBoardProfile | undefined;

    if (readProfile && cloud) {
      // 云端元数据补齐 SDK 原本提供的菜单；目标不可用时禁用选项，避免写入未经验证的默认值。
      try {
        cloudProfile = await readProfile();

        assertCurrent();

        for (const [key, declaration] of Object.entries(cloudProfile.metadata.boardOptions)) {
          if (!menu.some(item => item.key === key)) menu.push({
            key, name: declaration.label || key, children: [], extra: { selectFirstByDefault: true },
          });
        }
      } catch (error) {
        const code = (error as { code?: string })?.code;

        if (code === 'PROJECT_DEPENDENCY_CANCELLED' || options.requireCloudTarget) throw error;

        const label = isUnsupportedCloudBuild(error) ? 'PROJECT.CLOUD_TARGET_UNAVAILABLE'
          : code === 'CLOUD_BOARD_OFFLINE' ? 'PROJECT.CLOUD_BOARD_OFFLINE' : 'PROJECT.CLOUD_TARGET_LOOKUP_FAILED';

        return [{ name: label, type: 'board-config-unavailable', disabled: true,
          tooltip: this.translate.instant(label), icon: 'fa-light fa-triangle-exclamation' },
          ...menu.map(item => ({ ...item, disabled: true }))];
      }
    }

    const profileIsCurrent = () => {
      const live = this.cloudBoardProfileCache?.profile;

      return !cloud || !!live && !!cloudProfile
        && live.profileDigest === cloudProfile.profileDigest && live.boardDigest === cloudProfile.boardDigest;
    };

    const checkedProfile = cloud && profileIsCurrent();

    const remember = (selection: string) => {
      (this.boardMenuSnapshots ??= new WeakMap()).set(menu, () => projectCurrent()
        && settingsKey === this.getCompileBackendKey() && cloud === this.isCloudBuild()
        && board === this.currentBoardConfig && declaration === this.currentBoardMenuConfig
        && language === this.translate.currentLang && profileIsCurrent()
        && selection === canonicalCloudJson(this.currentPackageData?.projectConfig ?? {}));
    };

    if (menu.length === 0) {
      remember(canonicalCloudJson(this.currentPackageData?.projectConfig ?? {}));

      return menu;
    }

    let packageJson: any = {};
    let currentProjectConfig: Record<string, any> = {};

    try {
      packageJson = await this.getPackageJson();

      assertCurrent();

      currentProjectConfig = packageJson?.projectConfig || {};
    } catch (error) {
      if ((error as any)?.code === 'PROJECT_DEPENDENCY_CANCELLED') throw error;
      if (!persistDefaults) throw error;

      console.warn('[ProjectService] failed to read current project config:', error);
    }

    const boardName = this.getBoardNameFromBoardJson(runtimeBoard ?? this.currentBoardConfig) || cloudProfile?.fqbn.split(':')[2] || null;
    const boardDependencies = await this.getBoardDependencies();

    assertCurrent();

    const hasSdk = Object.keys(boardDependencies).some(name => name.startsWith('@aily-project/sdk-'));

    const boardConfig = boardName && cloudProfile ? cloudBoardProperties(cloudProfile, boardName)
      : boardName && hasSdk ? await this.getRawBoardsTxtConfig(boardName, true, readProfile === null) : null;

    assertCurrent();

    const sdkUnavailable = !cloudProfile && hasSdk && !boardConfig;
    persistDefaults = persistDefaults && !sdkUnavailable;

    const cloudDefaults = cloudProfile ? getCloudBoardOptions(cloudProfile) : {};
    const pinConfigDefaults: IMenuItem[] = [];
    let packageJsonChanged = false;

    for (const menuItem of menu) {
      if (!menuItem.key) {
        continue;
      }

      if (cloudProfile && !cloudProfile.metadata.boardOptions[menuItem.key]) {
        menuItem.disabled = true;
        menuItem.tooltip = this.translate.instant('PROJECT.CLOUD_OPTION_UNAVAILABLE');

        continue;
      }

      let children = Array.isArray(menuItem.children) ? menuItem.children : [];

      if (sdkUnavailable && children.length === 0) {
        menuItem.disabled = true;
        menuItem.tooltip = this.translate.instant('PROJECT.SDK_CONFIG_NOT_READY');
      }

      if (boardConfig) {
        const extractedOptions = this.extractMenuOptions(boardConfig, menuItem.key);

        if (extractedOptions.length > 0) {
          children = extractedOptions;
        }
      }

      if (cloudProfile) {
        const registeredDefault = cloudDefaults[menuItem.key];

        if (registeredDefault !== undefined) {
          const index = children.findIndex(child => child.data === registeredDefault);

          if (index > 0) children.unshift(children.splice(index, 1)[0]);
        }
      }

      const optionNameIncludes = menuItem.extra?.optionNameIncludes;
      const currentValue = currentProjectConfig[menuItem.key];

      if (optionNameIncludes) {
        // Keep the effective signed selection visible even when an older
        // project lacks a board-specific selection outside this UI filter.
        const effective = cloudProfile && children.find(child => this.compareConfigs(child.data,
          currentValue ?? cloudDefaults[menuItem.key]));

        children = children.filter(child => String(child.name || '').includes(optionNameIncludes));

        if (effective && !children.includes(effective)) children.unshift({ ...effective, disabled: true });
      }

      let hasSelectedChild = false;

      for (const child of children) {
        child.key = child.key || menuItem.key;

        child.extra = {
          ...(menuItem.extra || {}),
          ...(child.extra || {}),
        };

        child.check = currentValue !== undefined && this.compareConfigs(child.data, currentValue);
        hasSelectedChild ||= child.check;

        if (persistDefaults && child.check && child.extra?.syncPinConfig) {
          if (cloudProfile) {
            // 云模式保留原始 board.json；重开工程时需从已保存选项重新恢复运行态引脚。
            pinConfigDefaults.push(child);
          } else {
            this.currentBoardPinConfig.board = child.data;
            this.currentBoardPinConfig.variant = child.extra?.build?.variant || null;
            this.currentBoardPinConfig.variant_h = child.extra?.build?.variant_h || null;
          }
        }
      }

      // boards.txt treats the first option as the effective default. Keep the
      // menu aligned with that behavior when the project has no matching value.
      if (!sdkUnavailable && !hasSelectedChild && children.length > 0 && (!cloudProfile || currentValue === undefined)) {
        children[0].check = true;

        if (cloudProfile && persistDefaults && children[0].extra?.syncPinConfig) {
          pinConfigDefaults.push(children[0]);
        }
      }

      // Cloud defaults already belong to the signed build configuration. Merely
      // opening the port menu must not rewrite the project and stale its result.
      if (
        persistDefaults && !cloudProfile && currentValue === undefined &&
        menuItem.extra?.selectFirstByDefault &&
        children.length > 0 &&
        packageJson
      ) {
        const firstChild = children[0];

        firstChild.check = true;
        packageJson.projectConfig = packageJson.projectConfig || {};
        packageJson.projectConfig[menuItem.key] = firstChild.data;
        currentProjectConfig[menuItem.key] = firstChild.data;
        packageJsonChanged = true;

        if (firstChild.extra?.syncPinConfig) {
          pinConfigDefaults.push(firstChild);
        }
      }

      menuItem.children = children;
    }

    // Arduino's generic ESP32-S3 SDK ships opi_opi, but no opi_qspi variant.
    // Apply the dependency to the effective SDK selections, including defaults.
    if (!cloudProfile && boardName === 'esp32s3' && boardConfig) {
      const flash = menu.find(item => item.key === 'FlashMode')?.children;
      const psram = menu.find(item => item.key === 'PSRAM')?.children;
      const opiFlash = flash?.find(item => item.data === 'opi');
      const opiPsram = psram?.find(item => item.data === 'opi');

      if (opiFlash && opiPsram && psram) {
        if (!opiPsram.check) {
          opiFlash.disabled = true;
          opiFlash.tooltip = this.translate.instant('PROJECT.OPI_FLASH_REQUIRES_OPI_PSRAM');
        }

        if (opiFlash.check) {
          for (const item of psram.filter(option => option !== opiPsram)) {
            item.disabled = true;
            item.tooltip = this.translate.instant('PROJECT.CHANGE_OPI_FLASH_FIRST');
          }
        }
      }
    }

    if (packageJsonChanged) {
      await this.setPackageJson(packageJson);
      assertCurrent();
    }

    for (const pinConfig of pinConfigDefaults) {
      if (cloudProfile) await this.syncBoardPinConfig(pinConfig, { notifyChange: false });
      else await this.syncBoardPinConfig(pinConfig);

      assertCurrent();
    }

    if (sdkUnavailable) {
      menu.unshift({
        name: 'PROJECT.SDK_CONFIG_NOT_READY', type: 'board-config-unavailable',
        tooltip: this.translate.instant('PROJECT.SDK_CONFIG_NOT_READY'),
        icon: 'fa-light fa-triangle-exclamation',
        disabled: true,
      });
    }

    if (checkedProfile && !profileIsCurrent()) {
      throw Object.assign(new Error('Cloud board options changed while loading the menu.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
    }

    if (!sdkUnavailable) remember(canonicalCloudJson(currentProjectConfig));

    return menu;
  }

  /**
   * 获取 softdevice hex 文件路径
   * 路径格式: {appDataPath}/sdk/nrf5_{version}/cores/nRF5/SDK/components/softdevice/{softdevice}/hex/{softdevice}_nrf51_2.0.0_softdevice.hex
   * @param softdeviceName softdevice 名称，如 "s110" 或 "none"
   * @returns softdevice hex 文件路径，如果不存在则返回 null
   */
  async getSoftdeviceHexPath(softdeviceName: string): Promise<string | null> {
    try {
      // 获取 SDK 路径
      const sdkPath = await this.getSdkPath();

      if (!sdkPath) {
        console.error('未找到 SDK 路径');

        return null;
      }

      // 构建 softdevice 目录路径
      // 路径: sdk/nrf5_x.x.x/cores/nRF5/SDK/components/softdevice/{softdevice}/hex/
      const softdeviceDir = window['path'].join(
        sdkPath,
        'cores',
        'nRF5',
        'SDK',
        'components',
        'softdevice',
        softdeviceName,
        'hex'
      );

      console.log('Softdevice 目录路径:', softdeviceDir);

      if (!window['fs'].existsSync(softdeviceDir)) {
        console.error('Softdevice 目录不存在:', softdeviceDir);

        return null;
      }

      // 查找 hex 文件
      const files = window['fs'].readdirSync(softdeviceDir);
      const hexFile = files.find((file: string) => file.endsWith('.hex'));

      if (!hexFile) {
        console.error('未找到 hex 文件:', softdeviceDir);

        return null;
      }

      const hexPath = window['path'].join(softdeviceDir, hexFile);

      console.log('Softdevice hex 文件路径:', hexPath);

      return hexPath;
    } catch (error) {
      console.error('获取 softdevice hex 路径失败:', error);

      return null;
    }
  }

  // 同步 menu.json 选项声明的开发板引脚配置。
  async syncBoardPinConfig(pinConfig: any, options: { notifyChange?: boolean } = {}): Promise<boolean> {
    if (!this.isCoderProjectContext) {
      // Selection is persisted by applyBoardConfiguration. A read/hydration
      // never rewrites installed libraries or triggers an independent reload.
      await this.refreshRuntimeBoardConfig();

      this.currentBoardPinConfig = { board: pinConfig.data, variant: pinConfig.extra?.build?.variant || null,
        variant_h: pinConfig.extra?.build?.variant_h || 'variant_generic.h' };

      if (options.notifyChange !== false) this.boardChangeSubject.next();

      return true;
    }

    const cloud = this.isCloudBuild();

    // 本地模式已将变体写入板包，可沿用原有快捷路径；云模式必须核对当前运行态引脚。
    if (!cloud && pinConfig.data == this.currentBoardPinConfig.board) return true;

    if (!cloud && pinConfig.extra?.build?.variant == this.currentBoardPinConfig.variant
      && pinConfig.extra?.build?.variant_h == this.currentBoardPinConfig.variant_h) {
      this.currentBoardPinConfig.board = pinConfig.data;

      return true;
    }

    const projectCurrent = this.captureCurrentProjectGuard();
    const settingsKey = this.getCompileBackendKey();

    const assertCurrent = () => {
      if (!projectCurrent() || settingsKey !== this.getCompileBackendKey()) {
        throw Object.assign(new Error('Board pin configuration session was replaced.'), { code: 'PROJECT_DEPENDENCY_CANCELLED' });
      }
    };

    const variant = pinConfig.extra?.build?.variant || null;
    const variant_h = pinConfig.extra?.build?.variant_h || 'variant_generic.h';
    const setPinConfig = await this.getVariantConfig(variant, variant_h);

    assertCurrent();

    if (this.isCoderProjectContext && !setPinConfig) {
      throw new Error('无法读取目标型号的引脚配置，请等待 SDK 就绪后重试。');
    }

    const installedBoard = await this.getBoardJson();

    assertCurrent();

    const previous = cloud ? this.currentBoardConfig || installedBoard : installedBoard;
    const updatedBoard = cloud ? { ...previous } : installedBoard;
    let isChanged = false;

    // 合并差异检查与赋值，云端只创建运行态副本，不修改参与目标摘要的原始板包。
    for (const [key, value] of Object.entries(setPinConfig || {})) {
      if (Array.isArray(value) && JSON.stringify(previous[key]) !== JSON.stringify(value)) {
        updatedBoard[key] = cloud ? JSON.parse(JSON.stringify(value)) : value;
        isChanged = true;
      }
    }

    if (isChanged) {
      if (cloud) {
        const boardModule = this.runtimeBoardModules.get(previous) || this.runtimeBoardModules.get(installedBoard);

        if (boardModule) this.runtimeBoardModules.set(updatedBoard, boardModule);

        this.currentBoardConfig = updatedBoard;

        if (!this.isCoderProjectContext) window['boardConfig'] = updatedBoard;

        this.boardConfigUpdatedSubject.next(updatedBoard);

        // Restoring pins for an already selected cloud configuration is a
        // read-only hydration. User selections keep the normal invalidation.
        if (options.notifyChange !== false) this.boardChangeSubject.next();
      } else {
        await this.setBoardJson(updatedBoard);
      }
    }

    this.currentBoardPinConfig.board = pinConfig.data;
    this.currentBoardPinConfig.variant = variant;
    this.currentBoardPinConfig.variant_h = variant_h;

    return false;
  }

  // 根据传入的引脚信息解析引脚配置 如STM32F1xx/F100C(4-6)T
  async getVariantConfig(variant: string, variant_h: string,
    readProfile: (() => Promise<CloudBoardProfile>) | null = () => this.getCloudBoardProfile()) {
    if (readProfile && this.isCloudBuild()) {
      // 云端返回已注册的变体引脚，避免为了读取引脚定义而下载整个 SDK。
      const metadata = (await readProfile()).metadata;
      const pins = metadata.variants?.[`${variant}/${variant_h}`];

      if (!pins) throw Object.assign(new Error('Cloud target does not provide this board variant.'), { code: 'CLOUD_TARGET_UNAVAILABLE' });

      return JSON.parse(JSON.stringify(pins));
    }

    try {
      const sdkPath = await this.getSdkPath();

      if (!sdkPath) {
        throw new Error('未找到 SDK 路径');
      }

      const variantFilePath = `${sdkPath}/variants/${variant}/${variant_h}`;

      // console.log('variantFilePath:', variantFilePath);
      if (!window['fs'].existsSync(variantFilePath)) {
        throw new Error('引脚配置文件不存在: ' + variantFilePath);
      }

      const variantContent = window['fs'].readFileSync(variantFilePath, 'utf8');

      return this.parseVariantConfig(variantContent);
    } catch (error) {
      console.error('解析STM32引脚配置失败:', error);
    }
  }

  private parseVariantConfig(content: string): any {
    const analogPins: any[] = [];
    const digitalPins: any[] = [];
    const i2cPins: any = { Wire: [] };
    const spiPins: any = { SPI: [] };
    const lines = content.split(/\r?\n/);
    const digitalSet = new Set<string>();
    const i2cMap: any = {};
    const spiMap: any = {};
    // 宽松匹配多种 define 写法：PA0 PIN_A0 或 PIN_A0 PA0 等
    const analogRe1 = /^\s*#\s*define\s+([A-Z]{1,3}\d{1,3})\s+(PIN_A\d+)\b/; // PA0  PIN_A0
    const analogRe2 = /^\s*#\s*define\s+(PIN_A\d+)\s+([A-Z]{1,3}\d{1,3})\b/; // PIN_A0 PA0
    const digitalRe1 = /^\s*#\s*define\s+([A-Z]{1,3}\d{1,3})\s+(\d+|PIN_A\d+)\b/; // PA1  1  或 PA1 PIN_A0
    const digitalRe2 = /^\s*#\s*define\s+(PIN_[A-Z0-9_]+)\s+(\d+|[A-Z]{1,3}\d{1,3})\b/; // PIN_LED 13 或 PIN_A0 PA0
    const i2cRe = /^\s*#\s*define\s+PIN_WIRE_(SDA|SCL)\s+([A-Z]{1,3}\d{1,3})\b/;
    const i2cReAlt = /^\s*#\s*define\s+([A-Z]{1,3}\d{1,3})\s+PIN_WIRE_(SDA|SCL)\b/;
    const spiRe = /^\s*#\s*define\s+PIN_SPI_(SS\d*|MOSI|MISO|SCK)\s+([A-Z]{1,3}\d{1,3})\b/;
    const spiReAlt = /^\s*#\s*define\s+([A-Z]{1,3}\d{1,3})\s+PIN_SPI_(SS\d*|MOSI|MISO|SCK)\b/;

    for (const line of lines) {
      // 去掉行尾注释
      const pureLine = line.replace(/\/\/.*$/, '').replace(/\/\*.*\*\/\s*$/, '');
      // analog
      let m = analogRe1.exec(pureLine) || analogRe2.exec(pureLine);

      if (m) {
        // 统一为 [pinMacro, port]，优先保留 PIN_Ax 做第一个元素以兼容 gen_boards 输出
        if (m[1].startsWith('PIN_A')) {
          analogPins.push([m[1], m[2]]);
        } else {
          analogPins.push([m[2], m[1]]);
        }
      }

      // digital
      m = digitalRe1.exec(pureLine) || digitalRe2.exec(pureLine);

      if (m) {
        // m[1] 是名字或 PIN_ 前缀，根据捕获组位置不同处理
        let name = m[1];
        let val = m[2];

        // 如果捕获到 PIN_* 在第一位（digitalRe2），将 name 与 val 调换以保持一致
        if (name.startsWith('PIN_')) {
          // 如果包含SPI WIRE SERIAL等关键字，则跳过
          if (name.includes('PIN_SPI_') || name.includes('PIN_WIRE_') || name.includes('PIN_SERIAL_')) {
            continue;
          }

          // 保证唯一性，使用宏名或引脚名作为标识
          const display = name;

          if (!digitalSet.has(display)) {
            digitalSet.add(display);
            digitalPins.push([display, display]);
          }
        } else {
          const display = name;

          if (!digitalSet.has(display)) {
            digitalSet.add(display);
            digitalPins.push([display, display]);
          }
        }
      }

      // i2c
      m = i2cRe.exec(pureLine);

      if (m) {
        i2cMap[m[1]] = m[2];
      } else {
        m = i2cReAlt.exec(pureLine);

        if (m) {
          i2cMap[m[2]] = m[1]; // alt captures port then PIN_WIRE_x
        }
      }

      // spi
      m = spiRe.exec(pureLine);

      if (m) {
        let key = m[1];

        if (key.startsWith('SS')) key = 'SS';

        spiMap[key] = m[2];
      } else {
        m = spiReAlt.exec(pureLine);

        if (m) {
          let key = m[2];

          if (key.startsWith('SS')) key = 'SS';

          spiMap[key] = m[1];
        }
      }
    }

    // i2c 输出顺序 SDA, SCL
    if (i2cMap['SDA']) i2cPins.Wire.push(['SDA', i2cMap['SDA']]);
    if (i2cMap['SCL']) i2cPins.Wire.push(['SCL', i2cMap['SCL']]);

    // SPI 输出固定顺序 MOSI, MISO, SCK, SS
    const spiOrder = ['MOSI', 'MISO', 'SCK', 'SS'];

    for (const k of spiOrder) {
      if (spiMap[k]) spiPins.SPI.push([k, spiMap[k]]);
    }

    // 结果格式与 gen_boards.js 相同
    return {
      analogPins,
      digitalPins,
      pwmPins: digitalPins,
      servoPins: digitalPins,
      interruptPins: digitalPins,
      i2cPins,
      spiPins
    };
  }

  private parseGenericConfig(config: string): string {
    // 匹配 GENERIC_F100C4TX、GENERIC_F103CB、GENERIC_F407VG 等格式
    // 识别后 输出F1XXC、F4XXV等格式
    // const match = config.match(/GENERIC_([A-Z])(\d{1,2})\d*[A-Z]?([A-Z])/i);
    // const match = config.match(/GENERIC_([A-Z])(\d?)\d*[A-Z]?([A-Z])/i);
    const match = config.match(/GENERIC_([A-Z])(\d)\d*([A-Z])/i);

    if (match) {
      // match[1] 提取主系列（如 F）
      // match[2] 提取数字部分（如 1、4、7、0）
      // match[3] 提取主型号字母（如 C、V、Z、F）
      return `${match[1]}${match[2]}XX${match[3]}`.toUpperCase();
    }

    console.warn('无法解析 GENERIC 配置:', config);

    return config; // 如果无法解析，返回原始字符串
  }
  // 获取项目配置
  async getProjectConfig() {
    try {
      const packageJson = await this.getPackageJson();

      if (!packageJson || !packageJson.projectConfig) {
        return {};
      }

      return packageJson.projectConfig;
    } catch (error) {
      console.info('获取项目配置失败:', error);

      return {}
    }
  }

  private clearBoardSwitchMessage(): void {
    const notice = this.boardSwitchNotice;

    if (notice?.messageId) {
      this.message.remove(notice.messageId);

      notice.messageId = '';
    }
  }

  async changeBoard(boardInfo: {
    name: string;
    version: string;

    mode?: string[];

    selectedFramework?: string;
  }, saveRequest?: ProjectSaveRequest) {
    const projectPath = this.currentProjectPath;
    let coderAttachment: ProjectStorageAttachment | undefined;
    const reportFailure = (error: unknown, stage: string, retry?: () => Promise<void>) => {
      if (!projectPath || this.currentProjectPath !== projectPath) return;
      const restored = typeof error === 'object' && error !== null
        && 'environmentRolledBack' in error && error.environmentRolledBack === true;
      this.operationFailures?.report({
        operation: 'board-switch',
        title: this.translate.instant('PROJECT.BOARD_SWITCH_FAILED').replace(/[:：]\s*$/, ''),
        error, projectPath, stage,
        target: { boardName: boardInfo.name, boardVersion: boardInfo.version, ...(restored && { environmentRolledBack: true }) },
        ...(retry && { retry }),
      });
    };
    const assertCurrentProject = () => {
      if (!projectPath || this.currentProjectPath !== projectPath) throw new Error('切换开发板期间项目已改变，已停止后续写入');
      if (coderAttachment) this.assertProjectDirectory(projectPath, coderAttachment);
    };

    if (this.isBoardSwitchInProgress || this.boardSwitchReloadWaiter) throw new Error('开发板切换正在进行中');
    let lifecycle: ReturnType<ProjectService['acquireProjectLifecycle']>;
    try {
      lifecycle = this.acquireProjectLifecycle([projectPath]);
    } catch (error) {
      reportFailure(error, 'admission');
      throw error;
    }
    this.boardSwitchLifecycle = { projectPath, token: lifecycle.token };
    this.isBoardSwitchInProgress = true;

    this.clearBoardSwitchMessage();

    const notice = this.boardSwitchNotice = { projectPath, messageId: '' };
    let reloadPromise: Promise<void> | null = null;
    let nativePublication: Record<string, unknown> | undefined;
    let reloadTarget: { projectPath: string; attachment: ProjectStorageAttachment; manifest: string } | undefined;
    let stage = 'validation';
    try {
      if (!this.currentProjectPath) {
        throw new Error('当前项目路径未设置');
      }

      notice.messageId = this.message.loading(this.translate.instant('PROJECT.SWITCHING_BOARD'), { nzDuration: 0 }).messageId;
      const isAilyCode = this.isAilyCodeProject();
      if (isAilyCode) {
        try { coderAttachment = window['fs']?.captureProjectAttachment?.(projectPath); }
        catch { /* An unverified directory cannot authorize a later reload. */ }
      }
      const currentPackageJson = await this.getPackageJson();

      assertCurrentProject();

      const currentProjectMode = normalizeProjectMode(currentPackageJson) || 'arduino';
      const requestedBoardInfo = {
        ...boardInfo,
        name: this.normalizeAilyBoardPackageName(boardInfo.name),
      };

      let normalizedBoardInfo = requestedBoardInfo;

      if (!isAilyCode) {
        const catalogBoard = this.configService.boardDict[requestedBoardInfo.name];

        if (!catalogBoard) {
          throw new Error(`开发板 ${requestedBoardInfo.name} 不在当前开发板目录中`);
        }

        normalizedBoardInfo = { ...catalogBoard, ...requestedBoardInfo };

        if (!isBoardCompatibleWithProjectMode(normalizedBoardInfo, currentPackageJson)) {
          throw new Error(
            `当前 ${currentProjectMode} 项目不能切换到其他开发模式的开发板`,
          );
        }
      }

      // The board-switch notice also covers Coder's required pre-save.
      if (isAilyCode) {
        stage = 'pre-save';
        const saved = await this.saveInBackground(projectPath);
        if (!saved.success) throw Object.assign(new Error(`切换开发板前保存项目失败：${saved.error || '未确认保存完成'}`), saved);
      }
      assertCurrentProject();
      stage = 'board-preparation';

      assertCurrentProject();
      // 记录开发板使用次数
      this.configService.recordBoardUsage(normalizedBoardInfo.name);

      const currentBoardModule = await this.getBoardModule();

      assertCurrentProject();

      // The native publisher admits full Working S1 and the original request
      // before any target preparation. Re-observing an ID never reruns this factory.
      const prepareTarget = async (): Promise<Record<string, unknown>> => {
      stage = 'board-install';
      // 1. npm install 安装boardInfo.name@boardInfo.version 到 appDataPath（与 projectNew 一致）
      const appDataPath = window['path'].getAppDataPath();
      const newBoardPackage = this.buildNpmPackageSpec(normalizedBoardInfo.name, normalizedBoardInfo.version);
      // 切板先按目标 boards.json.mode 选择仓库，不能继续沿用旧项目的 devmode。
      const boardRegistry = this.configService.getNpmRegistryForBoard(normalizedBoardInfo);

      console.log('安装新开发板模块:', newBoardPackage);
      this.application.updateFooterState({ state: 'doing', text: this.translate.instant('PROJECT.INSTALLING_NEW_BOARD') });

      const appDataInstallCommand = await this.buildNpmInstallCommand(newBoardPackage, {
        prefixPath: appDataPath,
        registry: boardRegistry,
      });

      await this.cmdService.runAsyncChecked(appDataInstallCommand, undefined, true, false);
      assertCurrentProject();

      // 2. 预安装到当前项目的 node_modules，但不写 package.json；最终 package.json 变更交给 watcher 处理。
      if (isAilyCode) await this.cmdService.runAsyncChecked(
          await this.buildNpmInstallCommand(newBoardPackage, { noSave: true, registry: boardRegistry }), projectPath);

      assertCurrentProject();
      // 3. 获取新开发板的模板并更新package.json
      stage = 'board-template';
      console.log('更新项目配置文件...');
      this.application.updateFooterState({ state: 'doing', text: this.translate.instant('PROJECT.UPDATING_PROJECT_CONFIG') });

      // 读取当前package.json保留项目基本信息
      // 两种工程共用主板源，仅模板目录不同。
      const boardPackagePath = window['path'].join(
        appDataPath,
        'node_modules',
        normalizedBoardInfo.name,
      );

      // Coder switching follows the same compatibility rule as project creation:
      // prefer template_arduino (including its legacy spelling), but fall back to
      // the shared template when the Coder-specific manifest is missing.
      // Existing sketch sources are intentionally preserved during a board switch.
      const templatePackageJsonPath = isAilyCode
        ? resolveCoderProjectCreationTemplate(boardPackagePath, window['path']).packagePath
        : window['path'].join(boardPackagePath, 'template', 'package.json');

      if (window['fs'].existsSync(templatePackageJsonPath)) {
        // 读取模板package.json
        const templatePackageJson = JSON.parse(window['fs'].readFileSync(templatePackageJsonPath, 'utf8'));

        // 合并配置：保留当前项目的基本信息，使用新开发板的依赖和配置
        // Blockly 切板保留当前 devmode；Aily Code 继续使用 Arduino 模板语义。
        const newPackageJson: Record<string, unknown> = {
          ...templatePackageJson,
          name: currentPackageJson.name, // 保留项目名称
          nickname: currentPackageJson.nickname, // 保留昵称
          author: currentPackageJson.author, // 保留作者
          description: currentPackageJson.description, // 保留描述
          ...(currentPackageJson.cloudId && { cloudId: currentPackageJson.cloudId }), // 保留云端项目ID
          // 不保留其他自定义配置
          // ...(currentPackageJson.projectConfig && { projectConfig: currentPackageJson.projectConfig }),
        };
        correctLegacyNanoTemplateBoardName(newPackageJson,
          { name: normalizedBoardInfo.name, path: boardPackagePath }, window['path'], window['fs']);

        if (isAilyCode) {
          // template_arduino 决定基础库；用户自装库继续保留，源码不随开发板切换被覆盖。
          this.applyAilyCodeBoardToPackageManifest(newPackageJson, normalizedBoardInfo, currentPackageJson, currentBoardModule);

          applyCoderProjectPackageConfig(
            newPackageJson,
            normalizedBoardInfo.name,
            this.normalizeAilyCodeBoardDepRange(normalizedBoardInfo.version),
            currentPackageJson,
          );
        } else {
          // 同模式切板只替换板包和模板配置，不改变当前项目的开发模式。
          newPackageJson['devmode'] = currentProjectMode;

          newPackageJson['dependencies'] = {
            // 从模板获取新的开发板依赖和基础库
            ...templatePackageJson.dependencies,
            ...Object.fromEntries(
              Object.entries(currentPackageJson.dependencies || {})
                .filter(([key]) => !isAilyBoardPackageName(key)),
            ),
          };
        }

        stage = 'environment-publication';
        return newPackageJson;
      } else {
        throw new Error(isAilyCode
          ? '未找到新开发板可用的 template_arduino/package.json 或 template/package.json，无法更新 Coder 项目配置'
          : '未找到新开发板的 template/package.json，无法更新项目配置');
      }
      };

      if (!isAilyCode) {
        stage = 'environment-publication';
        const request = boardPublicationRequest({ kind: 'board-switch', boardName: normalizedBoardInfo.name }, saveRequest);

        nativePublication = await this.publishManifestEnvironment(prepareTarget, 'board-switch', request);

        assertCurrentProject();
        this.boardChangeSubject.next();
      } else {
        const newPackageJson = await prepareTarget();
        const shouldUsePackageJsonWatcher = this.isPackageJsonBoardWatcherActive && currentBoardModule !== normalizedBoardInfo.name;

        reloadPromise = shouldUsePackageJsonWatcher ? this.waitForBoardSwitchReload() : null;
        this.isBoardSwitchInProgress = !shouldUsePackageJsonWatcher;

        assertCurrentProject();
        const manifest = JSON.stringify(newPackageJson, null, 2);
        window['fs'].writeFileSync(`${projectPath}/package.json`, manifest);
        console.log('package.json 更新完成');

        stage = shouldUsePackageJsonWatcher ? 'watcher-reload' : 'dependency-reinstall';
        if (!shouldUsePackageJsonWatcher) {
          await this.finishBoardSwitchWithoutPackageWatcher(currentBoardModule, normalizedBoardInfo.name, projectPath, () => {
            stage = 'runtime-reload';
            if (coderAttachment) reloadTarget = { projectPath, attachment: coderAttachment, manifest };
          });
        }
      }

      if (reloadPromise) {
        await reloadPromise;
      }

      assertCurrentProject();
      this.application.updateFooterState({ state: 'done', text: this.translate.instant('PROJECT.BOARD_SWITCH_COMPLETE') });

      if (this.boardSwitchNotice === notice) {
        this.clearBoardSwitchMessage();

        notice.messageId = this.message.success(this.translate.instant('PROJECT.BOARD_SWITCH_SUCCESS'),
          { nzDuration: 4000, nzAnimate: false }).messageId;
      }

      return nativePublication;
    } catch (error) {
      this.rejectBoardSwitchReload(error);
      if (this.boardSwitchNotice === notice) {
        this.clearBoardSwitchMessage();
        reportFailure(error, stage, reloadTarget && this.captureCoderBoardReloadRetry(reloadTarget));
      }
      console.error('切换开发板失败:', error);
      throw error;
    } finally {
      this.isBoardSwitchInProgress = false;
      this.boardSwitchLifecycle = null;

      lifecycle.release();
    }
  }

  private captureCoderBoardReloadRetry({ projectPath, attachment, manifest }: {
    projectPath: string; attachment: ProjectStorageAttachment; manifest: string;
  }): (() => Promise<void>) | undefined {
    const current = this.captureCurrentProjectGuard();
    const viewRevision = this.projectViewRevision;
    const navigation = this.projectNavigationIntentRevision;
    const readManifest = () => window['fs'].readFileSync(`${projectPath}/package.json`, 'utf8');
    let publishedManifest: string;
    const assertTarget = () => {
      if (this.currentProjectPath !== projectPath || this.getProjectMode(projectPath) !== 'coder'
        || !this.coderProjects.some(project => this.isSameProjectPath(project.path, projectPath))
        || !this.projectDirectoryMatches(projectPath, attachment)
        || readManifest() !== publishedManifest) {
        throw Object.assign(new Error('换板后的工程目录或配置已变化，请核对当前项目。'), { code: 'BOARD_RELOAD_TARGET_STALE' });
      }
    };
    try {
      publishedManifest = readManifest();
      if (canonicalProjectJsonStringify(JSON.parse(publishedManifest)) !== canonicalProjectJsonStringify(JSON.parse(manifest))) return;
      assertTarget();
    } catch { return; }
    return async () => {
      assertTarget();
      if (!current() || this.projectViewRevision !== viewRevision || navigation !== this.projectNavigationIntentRevision) {
        throw Object.assign(new Error('发生换板错误的项目视图已变化，请重新核对。'), { code: 'BOARD_RELOAD_TARGET_STALE' });
      }
      if (this.isProjectOpening || this.isProjectTransitionInProgress(projectPath)
        || this.isLibraryMutationInProgress(projectPath) || this.getCoderOperation(projectPath)) {
        throw new ProjectLifecycleError('PROJECT_OPERATION_BUSY', '当前项目有其他操作，请完成后再重新加载。');
      }
      const opened = await this.projectOpen(projectPath, {
        reason: 'reload', interactive: false, assertCopyCurrent: assertTarget,
      });
      assertTarget();
      if (!opened) throw new ProjectLifecycleError('PROJECT_RELOAD_REJECTED', '宿主未确认重新加载该 Coder 工程。');
      this.boardChangeSubject.next();
      this.application.updateFooterState({ state: 'done', text: this.translate.instant('PROJECT.BOARD_SWITCH_COMPLETE') });
    };
  }

  /** 等待 Blockly 编辑器的 package.json watcher 完成开发板切换后的项目重载。 */
  waitForBoardSwitchReload(timeoutMs = 180000): Promise<void> {
    this.rejectBoardSwitchReload(new Error('新的开发板切换请求已开始'));

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rejectBoardSwitchReload(new Error('等待开发板切换重载超时'));
      }, timeoutMs);

      this.boardSwitchReloadWaiter = { resolve, reject, timer };
    });
  }

  /** The board operation may reload only its own project; no chat-name bypass. */
  async reloadAfterBoardSwitch(projectPath: string): Promise<void> {
    const owner = this.boardSwitchLifecycle;

    if (!this.isSameProjectPath(projectPath, this.currentProjectPath)) {
      throw new ProjectLifecycleError('PROJECT_RELOAD_REJECTED', '切板重载前活动项目已改变；已停止后续操作。');
    }

    // Installation leaves Blockly editable. Both watcher and direct switch
    // paths save the latest canvas after all package IO, immediately before reload.
    if (this.getProjectMode(projectPath) !== 'coder') {
      const saved = await this.save(projectPath);

      if (!saved.success) throw new ProjectLifecycleError('PROJECT_RELOAD_REJECTED', `切板重载前保存失败：${saved.error || '未确认保存完成'}`);

      if (!this.isSameProjectPath(projectPath, this.currentProjectPath)) {
        throw new ProjectLifecycleError('PROJECT_RELOAD_REJECTED', '切板保存期间活动项目已改变；已停止重载。');
      }
    }

    const opened = await this.projectOpen(projectPath, {
      reason: 'reload',
      ...(owner && this.isSameProjectPath(owner.projectPath, projectPath) ? { lifecycleOwner: owner.token } : {}),
    });

    if (!opened) throw new ProjectLifecycleError('PROJECT_RELOAD_REJECTED', '切板配置可能已保存，但宿主拒绝了项目重载。不是后台加载中；请检查宿主占用/加载错误，不要 sleep 或重复安装板包。');
  }

  /** 通知等待中的 changeBoard：watcher 驱动的项目重载已完成。 */
  resolveBoardSwitchReload(): void {
    const waiter = this.boardSwitchReloadWaiter;

    if (!waiter) {
      return;
    }

    clearTimeout(waiter.timer);

    this.boardSwitchReloadWaiter = null;

    waiter.resolve();
  }

  /** 通知等待中的 changeBoard：watcher 驱动的项目重载失败或被新的切换请求取代。 */
  rejectBoardSwitchReload(error: any): boolean {
    const waiter = this.boardSwitchReloadWaiter;

    if (!waiter) {
      return false;
    }

    clearTimeout(waiter.timer);

    this.boardSwitchReloadWaiter = null;

    waiter.reject(error);
    return true;
  }

  /**
   * Aily Code：切换开发板后重装工程与模板声明的依赖（与打开新 Coder 工程一致）。
   */
  private async reinstallAilyCodeDepsAfterBoardSwitch(): Promise<void> {
    const projectPath = this.currentProjectPath;

    if (!projectPath || !this.isAilyCodeProject()) {
      return;
    }

    const ok = await this.application.reinstallAilyCodeDependencies(projectPath);

    if (!ok) {
      throw new Error(this.translate.instant('NPM.BOARD_DEPS_INSTALL_FAILED'));
    }
  }

  /** package.json watcher 不活跃时，使用原流程完成旧开发板卸载和项目重载。 */
  private async finishBoardSwitchWithoutPackageWatcher(currentBoardModule: string | undefined, nextBoardModule: string,
    projectPath = this.currentProjectPath, beforeReload?: () => void): Promise<void> {
    if (currentBoardModule && currentBoardModule !== nextBoardModule) {
      console.log('卸载当前开发板模块:', currentBoardModule);
      this.application.updateFooterState({ state: 'doing', text: this.translate.instant('PROJECT.UNINSTALLING_CURRENT_BOARD') });
      await this.cmdService.runAsyncChecked(`npm uninstall ${currentBoardModule}`, projectPath);
    }

    if (this.currentProjectPath !== projectPath) throw new Error('切换开发板期间项目已改变');

    if (this.isAilyCodeProject()) {
      await this.reinstallAilyCodeDepsAfterBoardSwitch();
    }

    if (this.currentProjectPath !== projectPath) throw new Error('切换开发板期间项目已改变');

    console.log('重新加载项目...');
    beforeReload?.();
    await this.reloadAfterBoardSwitch(projectPath);
    this.boardChangeSubject.next();
  }

  generateUniqueProjectName(prjPath, prefix = 'project_'): string {
    const baseDateStr = generateDateString();

    prefix = prefix + baseDateStr;

    const pt = this.platformService.getPlatformSeparator();

    // 尝试使用字母后缀 a-z
    for (let charCode = 97; charCode <= 122; charCode++) {
      const suffix = String.fromCharCode(charCode);
      const projectName: string = prefix + suffix;
      const projectPath = prjPath + pt + projectName;

      if (!window['path'].isExists(projectPath)) {
        return projectName;
      }
    }

    // 如果所有字母都已使用，则使用数字后缀
    let numberSuffix = 0;

    while (true) {
      const projectName = prefix + 'a' + numberSuffix;
      const projectPath = prjPath + pt + projectName;

      if (!window['path'].isExists(projectPath)) {
        return projectName;
      }

      numberSuffix++;

      // 安全检查，防止无限循环
      if (numberSuffix > 1000) {
        return prefix + 'a' + Date.now(); // 极端情况下使用时间戳
      }
    }
  }

  /** 获取当前项目的构建路径。 */
  async getBuildPath(): Promise<string> {
    if (this.currentProjectPath) {
      if (this.isCloudBuild() && window['cloudBuild']?.artifactPath) {
        // 使用主进程已校验并激活的云端产物目录，确保后续本地烧录读取本次编译结果。
        const projectPath = this.currentProjectPath;
        const activePath = await window['cloudBuild'].artifactPath({ projectPath });

        if (projectPath !== this.currentProjectPath) throw new Error('Project changed during cloud artifact lookup.');
        if (typeof activePath === 'string' && activePath) return activePath;
      }

      if (window['builder']?.isolatedBuildExecutionVersion === 1 && this.getProjectMode(this.currentProjectPath) !== 'coder') {
        const projectPath = this.currentProjectPath;
        const execution = await window['builder'].resolveBuildExecution?.(projectPath);

        if (this.currentProjectPath !== projectPath) throw new Error('Project changed during isolated build lookup.');

        return execution?.logicalProjectPath === projectPath && typeof execution.buildPath === 'string' ? execution.buildPath : '';
      }

      return window['path'].join(this.currentProjectPath, '.build');
    }

    return '';
  }
}
