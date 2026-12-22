import { createBrowserFrameBudget } from '@shared/public-api';
import type { NativeCandidateProgress } from '../../../editors/blockly-editor/services/blockly-native-progress';
import { AbsSyncError } from './abs-state';

export interface AbsCheckExecution {
  onCheckProgress?: (stage: string) => void;
  checkSignal?: AbortSignal;
  checkChunk?: boolean;
}

type Stage = 'binding' | 'runtime' | 'queue' | 'baseline' | 'snapshot' | 'precheck'
  | 'reconcile' | 'native' | 'merge' | 'verify' | 'finalize' | 'reuse';

/** Local to one read/preparation. Neither a request field nor a publication capability. */
export class AbsCheckRun {
  private readonly budget: ReturnType<typeof createBrowserFrameBudget>;
  readonly signal?: AbortSignal;
  private readonly report?: (stage: string) => void;

  constructor(execution?: AbsCheckExecution) {
    this.budget = createBrowserFrameBudget({ budgetMs: execution?.checkChunk ? 4 : 16 });
    this.signal = execution?.checkSignal;
    this.report = execution?.onCheckProgress;
  }

  assertActive() {
    if (this.signal?.aborted) throw new AbsSyncError('ABS_CHECK_CANCELLED', 'The original candidate check was cancelled before application.');
  }

  /** The host chooses each independent verification pass. A second realm
   * makes real progress, while duplicate diagnostics within one cannot renew a job. */
  nativeReporter(): NativeCandidateProgress | undefined {
    if (!this.report) return undefined;
    const phases = ['replay', 'binding', 'models', 'views', 'load', 'resources', 'ui', 'generate', 'readback'];
    const first = new Set(phases), settled = new Set(phases);
    return (phase, pass) => {
      const remaining = pass === 'settled' ? settled : first;
      if (!this.signal?.aborted && remaining.delete(phase)) this.report?.(phase);
    };
  }

  async stage(stage: Stage, assertCurrent?: () => void) {
    this.assertActive();
    this.report?.(stage);
    await this.checkpoint(assertCurrent);
  }

  /** Scheduling is separate from progress. A yield cannot reset a deadline. */
  async checkpoint(assertCurrent?: () => void) {
    this.assertActive();
    await this.budget.checkpoint();
    this.assertActive();
    assertCurrent?.();
  }
}
