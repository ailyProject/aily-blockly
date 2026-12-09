import { InjectionToken } from '@angular/core';
import type { SceneEditorDocumentV2 } from '@aily-project/scene-model';
import type { BuildCheckpoint, BuildResultSnapshot } from '../build-result-snapshot';
import type { ProjectBuildLogReference } from '../project-build-log';
import type { BuildSnapshot } from '../build-snapshot';
import type { BuildLocalFallbackControl } from '../../../../utils/cloud-build-progress.utils';

export interface BlocklyBuildInput {
  projectPath: string;
  source?: BuildResultSnapshot['source'];
  graphSemanticRevision?: string;
  requestId?: string;
  preprocessOnly?: boolean;
  clearCache?: boolean;
  simulationDebug?: boolean;

  sourceDocumentSchemaVersion?: 1 | 2;

  sceneDocument?: SceneEditorDocumentV2;
  backend?: 'local';
  localFallback?: BuildLocalFallbackControl;
}

export interface BlocklyBuildOutcome {
  success: boolean;

  result: { state?: string; text?: string; message?: string; fullStdErr?: string; buildLog?: ProjectBuildLogReference;
    buildSource?: Record<string, unknown>; buildSnapshot?: BuildSnapshot };
  checkpoint: BuildCheckpoint;
}

/** Await the editor-owned task, not an independently expiring UI notification. */
export interface BlocklyBuildPort {
  isAvailable(): boolean;
  build(input: BlocklyBuildInput): Promise<BlocklyBuildOutcome>;
}

export const BLOCKLY_BUILD_PORT = new InjectionToken<BlocklyBuildPort>('BLOCKLY_BUILD_PORT');
