import { InjectionToken } from '@angular/core';
import type { BlocklySaveAsSnapshot, ProjectSaveOutcome } from '../project-save-outcome';
import type { ProjectRecoveryFragment } from '../project-disk-recovery';
import type { ProjectConflictChoice, ProjectConflictOffer, ProjectConflictResolution } from '../project-conflict';
import type { ProjectSaveRequest, ProjectSaveReceiptResponse } from '../project-save-receipts';

export interface ProjectFooterState {
  state: string;
  text: string;
  timeout?: number;
}

export interface ProjectSaveDispatchResult extends Partial<ProjectSaveOutcome> {
  success: boolean;
  error?: string;
  coderSave?: { stage: string; editorSaved: boolean; failureReported: boolean };
}

export interface ProjectOperationFailure {
  operation: string;
  title: string;
  error: unknown;
  projectPath?: string;
  target?: Record<string, string | number | boolean>;
  stage?: string;
  retry?: () => Promise<unknown>;
}

/** A retained editor revision. Writing a copy must never acknowledge/save the source. */
export interface ProjectCopySnapshot {
  /** Root Coder manifest is merged by Save As before reserving the destination. */
  readonly coderManifestText?: string;
  write(targetPath: string): Promise<void>;
  assertCurrent(): Promise<void>;
  complete?(): Promise<void>;
  release(): void;
}

export interface BlocklyLibraryRuntimeRebuildInput {
  projectPath: string;
  packageContent: string;
  runtimeSignature: string;
  previousRuntimeSignature?: string;
  retainedDocument?: unknown;
  assertOwner?: () => void;
}

/**
 * Application-owned behavior needed by the project domain.
 *
 * Implementations may coordinate UI, editor runtime, automation, and dependency
 * services. Keeping those details behind this port prevents ProjectService from
 * depending on application presentation or sibling domains.
 */
export interface ProjectApplicationPort {
  readonly operationFailures?: {
    report(failure: ProjectOperationFailure): void;
    captureProjectResolution?(operation: string, stage: string, projectPath: string): (() => void) | undefined;
  };
  openCoderBoardSelector(projectPath: string): Promise<void>;
  updateFooterState(state: ProjectFooterState): void;
  closeTerminal(): void;
  closeConnectionGraphWindows(): Promise<boolean>;
  /** Browser application source owner; absent in Native-only adapters. */
  closeBrowserProjectDocument?(): Promise<void>;
  hasActiveProjectMutation(projectPath: string): boolean;
  /** Only the selected Blockly runtime; does not inspect or stop other projects. */
  hasActiveBlocklyBuildOrUpload(projectPath: string, libraryOperation?: boolean): boolean;
  hasRunningAi(): boolean;
  prepareProjectCopy(projectPath: string): Promise<ProjectCopySnapshot>;
  /** A zero feedback budget retains the original editor completion. Transport
   * observers use the domain receipt, never cancel or replay this save. */
  dispatchProjectSave(path: string, timeoutMs: number, request?: ProjectSaveRequest, background?: boolean): Promise<ProjectSaveDispatchResult>;
  hasSavedCoderProject(path: string): Promise<boolean>;
  observeProjectPublication?(path: string, request: ProjectSaveRequest, originalTargetPid?: number): Promise<ProjectSaveReceiptResponse | null>;
  inspectBlocklyConflict?(path: string): Promise<ProjectConflictOffer>;
  resolveBlocklyConflict?(path: string, choice: ProjectConflictChoice, token: string): Promise<ProjectConflictResolution>;
  captureBlocklySaveAsSnapshot(sourcePath: string): Promise<BlocklySaveAsSnapshot>;
  /** Capture the active editor revision and materialize its generated inputs in a new Coder project. */
  createBlocklyCoderProject(sourcePath: string): Promise<string>;
  /** Read existing matching build evidence only; never compile as a conversion prerequisite. */
  hasVerifiedBlocklyBuild?(sourcePath: string): Promise<boolean>;
  captureBlocklyRecoveryCopySnapshot(sourcePath: string): Promise<BlocklySaveAsSnapshot>;
  /** Only a non-authoritative native fragment; failed-load copies use disk as primary. */
  captureBlocklyRecoveryFragment?(sourcePath: string): Promise<ProjectRecoveryFragment>;
  hasUnsavedBlocklyChanges(): Promise<boolean>;
  prepareBlocklyLibraryEdit?(projectPath: string, removedPackages?: string[], signal?: AbortSignal): Promise<{
    document: unknown;
    usedLibraries?: string[];
    release(): void;
    record(restore: (forward: boolean) => Promise<void | boolean>): void;
  }>;
  confirmBlocklyLibraryRestore?(offer: { forward: boolean; packages: string[];
    changes: { name: string; before: string | null; after: string | null }[] }, apply: () => Promise<void>): Promise<boolean>;
  captureBlocklyLibraryDocument?(): Promise<unknown>;
  /** File equality alone is not evidence that a failed Realm became ready. */
  isBlocklyLibraryRuntimeReady?(projectPath: string): boolean;
  hasBlocklyRuntimeRecovery?(projectPath: string): boolean;
  recoverBlocklyRuntimeInPlace?(projectPath: string, signal?: AbortSignal, restoration?: 'dependencies-restored'): Promise<{ ready: boolean; cancelled?: boolean; code?: string; message?: string }>;
  acknowledgeBlocklyRecoveryDiscard?(projectPath: string): Promise<void>;
  prepareBlocklyRecoveryDiscard?(projectPath: string, mode?: 'discard' | 'reload'): Promise<{
    commit(): Promise<void>; dispose(): void; preserveRecovery?: true;
  }>;
  applyCdcSerialPortOverrides(boardConfig: any, cdcEnabled: boolean): any;
  rebuildActiveBlocklyLibraryRuntime(input: BlocklyLibraryRuntimeRebuildInput): Promise<boolean>;
  /** Host-owned callback only, admitted by the existing durable document publisher. */
  publishBlocklyEnvironmentMutation?(projectPath: string, mutate: (publication: unknown) => Promise<any>, request?: ProjectSaveRequest): Promise<ProjectSaveOutcome>;
  settleEnvironmentBeforeOpen?(projectPath: string, assertCurrent: () => void, startupSignal?: AbortSignal): Promise<void>;
  reinstallAilyCodeDependencies(projectPath: string): Promise<boolean>;
  materializeCoderProjectLibraries(projectPath: string): Promise<void>;
}

export const PROJECT_APPLICATION_PORT = new InjectionToken<ProjectApplicationPort>(
  'PROJECT_APPLICATION_PORT',
);
