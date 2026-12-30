import { InjectionToken } from '@angular/core';
import type { BuildLocalFallbackControl } from '../../../../utils/cloud-build-progress.utils';

/** Project-addressed Coder execution; the active UI tab is never an execution target. */
export interface CoderExecutionPort {
  build(projectPath: string, options?: { preprocessOnly?: boolean; clearCache?: boolean; requestId?: string;
    backend?: 'local'; localFallback?: BuildLocalFallbackControl }): Promise<any>;
  upload(projectPath: string, port?: string, signal?: AbortSignal, serialRetryDevice?: unknown, manualTargetCurrent?: () => boolean): Promise<any>;
  cancel(projectPath: string, kind: 'build' | 'upload'): void;
}

export const CODER_EXECUTION_PORT = new InjectionToken<CoderExecutionPort>('CODER_EXECUTION_PORT');
