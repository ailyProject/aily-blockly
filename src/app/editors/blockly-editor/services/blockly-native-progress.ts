import { AbsSyncError } from '../../../integrations/blockly/abs/abs-state';
import type { AbsNativeTiming } from '../../../integrations/blockly/abs/abs-diagnostics';

/** Bounded execution stages, never library source, field values or filesystem paths. */
export const NATIVE_CANDIDATE_PHASES = ['asset', 'realm', 'replay', 'binding', 'models', 'views', 'ui', 'load', 'resources', 'generate', 'readback', 'cleanup'] as const;
export type NativeCandidatePhase = typeof NATIVE_CANDIDATE_PHASES[number];
export type NativeCandidateProgress = (phase: NativeCandidatePhase, pass?: 'before-ui' | 'settled') => void;

/** One bounded execution per fresh realm. A caller-supplied deadline still
 * bounds the complete evaluation; it is never multiplied by the pass count. */
export function nativeCandidateBudget(timeoutMs: number | undefined, passes: 1 | 2, perPassTimeoutMs?: number) {
  const limit = perPassTimeoutMs ?? timeoutMs ?? 10000;
  const totalMs = timeoutMs ?? Math.min(limit * passes, 60000);
  for (const value of [limit, totalMs]) {
    if (!Number.isFinite(value) || value <= 0 || value > 60000) throw new Error('Invalid native candidate timeout.');
  }
  return { perPassMs: Math.min(limit, totalMs), totalMs };
}

export function nativeCandidateTimeout(phase: NativeCandidatePhase, timeoutMs: number, nativeTiming?: AbsNativeTiming): AbsSyncError {
  return new AbsSyncError('ABS_NATIVE_TIMEOUT', `Native candidate timed out during ${phase} (${Math.round(timeoutMs)}ms budget).`, undefined, [], {
    reason: `native-timeout-${phase}`,
    ...(nativeTiming ? { nativeTiming } : {}),
    hint: 'Preparation timed out before apply. Retain the ABS draft and intent generation. Call project_recover(action="inspect") once and follow only offered recovery. Do not retry unchanged or bypass protection; unsupported effects still require a host fix.',
  });
}
