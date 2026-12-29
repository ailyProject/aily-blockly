import type { NativeCandidateOptions, NativeCandidateRequest, NativeCandidateResult } from './blockly-native-candidate-protocol';
import { cloneNativeCandidateRequest } from './blockly-native-transfer';
import { readAbsSyntax } from '../../../integrations/blockly/abs/abs-syntax';
import { walkAbsRawSyntax } from '../../../integrations/blockly/abs/abs-syntax-binding';
import { indexAbsAbi } from '../../../integrations/blockly/abs/abs-abi-index';

// Match the editor's chunked-load boundary. A complete graph at this scale
// already needs multiple render slices and full snapshots per UI callback.
const LARGE_WORKSPACE_BLOCKS = 1000;
const VERY_LARGE_WORKSPACE_BLOCKS = 4096;

function workspaceBudget(request: NativeCandidateRequest): number | undefined {
  let count = 0;
  if (request.abs !== undefined) {
    for (const _node of walkAbsRawSyntax(readAbsSyntax(request.abs))) {
      if (++count >= VERY_LARGE_WORKSPACE_BLOCKS) break;
    }
  } else count = request.verify ? indexAbsAbi(request.verify.state).size : request.blocks.length;
  // The upper tier covers large single-root chains too. Both independent
  // verification realms still share this one bounded execution deadline.
  return count >= VERY_LARGE_WORKSPACE_BLOCKS ? 60000 : count >= LARGE_WORKSPACE_BLOCKS ? 30000 : undefined;
}

/** One recovery allowance for an entire preparation, shared by binding and
 * verification. Only disposable executions may use this; never wrap apply/save.
 * execute must finish disposing its realm before rejecting. */
export function createNativeCandidateRecovery(
  execute: (request: NativeCandidateRequest, options: NativeCandidateOptions) => Promise<NativeCandidateResult>,
  assertCurrent: () => void,
  checkpoint?: () => Promise<void>,
) {
  let recovered = false;
  return async (request: NativeCandidateRequest): Promise<NativeCandidateResult> => {
    const snapshot = cloneNativeCandidateRequest(request);
    // Private snapshot first. The complete live-state guard still runs
    // immediately before dispatch, including after any scheduling boundary.
    if (checkpoint) await checkpoint();
    assertCurrent();
    // Large complete workspaces need the existing recovery allowance up front.
    // Avoid discarding a healthy 10s run and repeating its full preparation.
    // A timeout in either large tier must end preparation without a second run.
    const allowance = workspaceBudget(snapshot);
    if (allowance) recovered = true;
    // A deferred UI verification must replay the complete workspace in a
    // fresh realm. Reserve one bounded pass for it only if it is needed.
    // Binding and a single verification still get only the original budget.
    const budget = snapshot.verify && allowance
      ? { perPassTimeoutMs: allowance, timeoutMs: Math.min(allowance * 2, 60000) }
      : { timeoutMs: allowance };
    try {
      // No spare copy is needed once the retry allowance is consumed.
      return await execute(recovered ? snapshot : cloneNativeCandidateRequest(snapshot), { assertCurrent, ...budget });
    } catch (error) {
      if (error?.code !== 'ABS_NATIVE_TIMEOUT' || recovered) throw error;
      // A stale project, cancellation or changed program must not get another run.
      assertCurrent();
      recovered = true;
      // 30s bounds the complete retry, including both verification passes.
      // No text change, partial result, cached realm or transport replay is used.
      return execute(snapshot, { assertCurrent, timeoutMs: 30000 });
    }
  };
}
