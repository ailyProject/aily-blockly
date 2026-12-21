import type { NativeCandidateOptions, NativeCandidateRequest, NativeCandidateResult } from './blockly-native-candidate-protocol';
import { cloneNativeCandidateRequest } from './blockly-native-transfer';
import { readAbsSyntax } from '../../../integrations/blockly/abs/abs-syntax';
import { walkAbsRawSyntax } from '../../../integrations/blockly/abs/abs-syntax-binding';
import { indexAbsAbi } from '../../../integrations/blockly/abs/abs-abi-index';

// Match the editor's chunked-load boundary. A complete graph at this scale
// already needs multiple render slices and full snapshots per UI callback.
const LARGE_WORKSPACE_BLOCKS = 1000;

function largeWorkspace(request: NativeCandidateRequest): boolean {
  if (request.abs !== undefined) {
    let count = 0;
    for (const _node of walkAbsRawSyntax(readAbsSyntax(request.abs))) {
      if (++count >= LARGE_WORKSPACE_BLOCKS) return true;
    }
    return false;
  }
  return request.verify !== undefined
    ? indexAbsAbi(request.verify.state).size >= LARGE_WORKSPACE_BLOCKS
    : request.blocks.length >= LARGE_WORKSPACE_BLOCKS;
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
    // A 30s timeout still ends preparation; it must not trigger another 30s run.
    const large = largeWorkspace(snapshot);
    if (large) recovered = true;
    try {
      // No spare copy is needed once the retry allowance is consumed.
      return await execute(recovered ? snapshot : cloneNativeCandidateRequest(snapshot), { assertCurrent, ...(large ? { timeoutMs: 30000 } : {}) });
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
