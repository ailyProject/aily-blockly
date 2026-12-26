/** Facts about the executed request. They do not authorize reusing a build. */
export interface BuildProvenance {
  version: 1;
  buildRequestId: string;
  backend: 'local' | 'cloud';
  /** Last backend left by this same request, independent of the user's default. */
  backendSwitch?: { from: 'local' | 'cloud'; to: 'local' | 'cloud' };
  sourceSha256?: string;
}

/** The immutable private compiler input, independent of the current canvas. */
export interface BuildInput {
  version: 1;
  executionId: string;
  buildRequestId: string;
  inputDigest: string;
  abiHash: string;
}

export interface ResolvedBuildExecution {
  buildRequestId: string;
  inputDigest: string;
  logicalProjectPath: string;
  currentProjectPath: string;
  buildPath: string;
  preprocessPath: string;
  layout?: 'shared';
  isolatedRecovery?: true;
  storage?: 'cache';
  executionId?: string;
}

export interface SharedBuildExecution extends ResolvedBuildExecution {
  layout: 'shared';
  executionId: string;
}

export function isSharedBuildExecution(execution?: ResolvedBuildExecution): execution is SharedBuildExecution {
  return execution?.layout === 'shared';
}

export function readPreparedBuildInput(value: unknown): BuildInput {
  const input = value as BuildInput | null;
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).length !== 5 || input.version !== 1
    || typeof input.executionId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.executionId)
    || typeof input.buildRequestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.buildRequestId)
    || typeof input.inputDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.inputDigest)
    || typeof input.abiHash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(input.abiHash)) {
    throw Object.assign(new Error('Invalid prepared firmware reference.'), { code: 'PREPARED_FIRMWARE_INVALID' });
  }
  return { version: 1, executionId: input.executionId, buildRequestId: input.buildRequestId,
    inputDigest: input.inputDigest, abiHash: input.abiHash };
}

/** Keep AbortSignal in the renderer. A stop belongs only to this read, even if
 * another verification starts on the same project before its reply arrives. */
export async function runUploadVerification<T>(
  signal: AbortSignal | undefined, verify: (...id: [] | [string]) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const cancel = window['builder']?.cancelUploadVerification;
  if (!signal || !cancel) return verify();
  const id = crypto.randomUUID();
  const stop = () => cancel(id);
  signal.addEventListener('abort', stop, { once: true });
  try {
    const result = await verify(id);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export async function resolveCurrentBuildExecution(
  project: string, signal?: AbortSignal,
): Promise<ResolvedBuildExecution | null> {
  const builder = window['builder'];
  return builder.resolveBuildExecutionInWorker
    ? runUploadVerification(signal, (...id) => builder.resolveBuildExecutionInWorker(project, ...id))
    : builder.resolveBuildExecution(project);
}

export async function requirePreparedBuildExecution(
  project: string, input: BuildInput, signal?: AbortSignal,
): Promise<ResolvedBuildExecution> {
  const builder = window['builder'];
  const observed = builder?.inspectBuildExecutionInWorker
    ? await runUploadVerification<any>(signal, (...id) => builder.inspectBuildExecutionInWorker(project, input.buildRequestId, ...id))
    : builder?.inspectBuildExecution?.(project, input.buildRequestId);
  const execution = observed?.result;
  if (observed?.status !== 'completed' || observed.current !== true
    || observed.executionId !== input.executionId || observed.buildRequestId !== input.buildRequestId
    || observed.inputDigest !== input.inputDigest || observed.buildInput?.abiHash !== input.abiHash
    || execution?.buildRequestId !== input.buildRequestId || execution.inputDigest !== input.inputDigest) {
    throw Object.assign(new Error('Prepared firmware no longer matches the current completed build.'), { code: 'BUILD_ARTIFACT_STALE' });
  }
  return execution;
}

export function capturedBuildInput(execution: any, requestId: string): BuildInput | undefined {
  if (execution?.version !== 1 || execution.buildRequestId !== requestId
    || !/^[a-f0-9-]{36}$/.test(execution.id ?? '')
    || !/^[a-f0-9]{64}$/.test(execution.inputDigest ?? '')
    || !/^sha256:[a-f0-9]{64}$/.test(execution.abiHash ?? '')) return undefined;
  return { version: 1, executionId: execution.id, buildRequestId: requestId,
    inputDigest: execution.inputDigest, abiHash: execution.abiHash };
}
