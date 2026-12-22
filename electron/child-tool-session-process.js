'use strict';

const DEFAULT_GRACEFUL_SHUTDOWN_WAIT_MS = 5000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_SHUTDOWN_REQUEST_TIMEOUT_MS = 3000;

async function prepareIdleChatRestart(url, isCurrent, { fetchImpl = globalThis.fetch, timeoutMs = 2000 } = {}) {
  try {
    const base = new URL(url);
    if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || !Number(base.port)
      || base.username || base.password) return false;

    const read = async (pathname, options) => {
      const response = await fetchImpl(new URL(pathname, base), {
        ...options, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 200) return response.json();
      await response.body?.cancel();
      return null;
    };
    const request = async (pathname, options) => {
      const started = Date.now();
      const result = await withTimeout(read(pathname, options), timeoutMs);
      return Date.now() - started < timeoutMs ? result : null;
    };
    const health = await request('/health');
    if (health?.ok !== true || health.state !== 'ready' || health.agent?.streamingSessions !== 0) return false;

    // Older Chat releases expose only the health snapshot. A newer Runtime
    // must also reserve the idle interval before any process can be stopped.
    if (!Object.hasOwn(health, 'idleRestartVersion')) return true;
    const token = base.searchParams.get('token');
    if (health.idleRestartVersion !== 1 || !token || !isCurrent()) return false;
    const receipt = await request('/api/prepare-update', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    });
    return receipt?.ok === true && receipt.idleRestartVersion === 1;
  } catch {
    return false;
  }
}

async function stopChildToolSessionProcess(session, dependencies = {}) {
  if (!session) return false;

  const {
    fetchImpl = globalThis.fetch,
    getActiveProcesses = () => [],
    gracefulShutdownWaitMs = DEFAULT_GRACEFUL_SHUTDOWN_WAIT_MS,
    isPidAlive = () => false,
    killProcessTree = async () => undefined,
    killStream = () => false,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    shutdownRequestTimeoutMs = DEFAULT_SHUTDOWN_REQUEST_TIMEOUT_MS,
  } = dependencies;
  const streamId = String(session.streamId || '').trim();
  const hostPid = Number.isInteger(session?.hostInfo?.pid)
    ? session.hostInfo.pid
    : null;

  const shutdownAccepted = await tryShutdownChildToolByUrl(
    session,
    fetchImpl,
    shutdownRequestTimeoutMs,
  );
  if (shutdownAccepted) {
    const stoppedGracefully = await waitForChildToolProcessGone({
      getActiveProcesses,
      gracefulShutdownWaitMs,
      hostPid,
      isPidAlive,
      pollIntervalMs,
      streamId,
    });
    if (stoppedGracefully) return true;
  }

  if (streamId && isStreamActive(streamId, getActiveProcesses)) {
    await killStream(streamId);
  }
  if (hostPid && isPidAlive(hostPid)) {
    await killProcessTree(hostPid, `child-tool:${streamId || 'detached'}`);
  }
  return !hostPid || !isPidAlive(hostPid);
}

async function tryShutdownChildToolByUrl(
  session,
  fetchImpl = globalThis.fetch,
  requestTimeoutMs = DEFAULT_SHUTDOWN_REQUEST_TIMEOUT_MS,
) {
  const shutdownUrl = getSafeShutdownUrl(session);
  if (!shutdownUrl || typeof fetchImpl !== 'function') return false;

  try {
    const response = await withTimeout(
      fetchImpl(shutdownUrl, {
        method: 'POST',
        ...(typeof globalThis.AbortSignal?.timeout === 'function'
          ? { signal: globalThis.AbortSignal.timeout(requestTimeoutMs) }
          : {}),
      }),
      requestTimeoutMs,
    );
    return !!response?.ok;
  } catch (_) {
    return false;
  }
}

function getSafeShutdownUrl(session) {
  const rawBaseUrl = typeof session?.hostInfo?.url === 'string'
    ? session.hostInfo.url.trim()
    : '';
  const rawShutdownUrl = typeof session?.hostInfo?.shutdownUrl === 'string'
    ? session.hostInfo.shutdownUrl.trim()
    : '';
  if (!rawBaseUrl || !rawShutdownUrl) return '';

  try {
    const baseUrl = new URL(rawBaseUrl);
    const shutdownUrl = new URL(rawShutdownUrl);
    if (
      baseUrl.protocol !== 'http:'
      || shutdownUrl.protocol !== 'http:'
      || shutdownUrl.origin !== baseUrl.origin
      || !isLoopbackHostname(shutdownUrl.hostname)
    ) {
      return '';
    }
    return shutdownUrl.toString();
  } catch (_) {
    return '';
  }
}

async function waitForChildToolProcessGone(options) {
  const deadline = Date.now() + Math.max(0, options.gracefulShutdownWaitMs);
  while (Date.now() <= deadline) {
    const streamAlive = options.streamId
      ? isStreamActive(options.streamId, options.getActiveProcesses)
      : false;
    const hostAlive = options.hostPid
      ? options.isPidAlive(options.hostPid)
      : false;
    if (!streamAlive && !hostAlive) return true;
    await delay(options.pollIntervalMs);
  }
  return false;
}

function isStreamActive(streamId, getActiveProcesses) {
  return getActiveProcesses().some(
    (processInfo) => processInfo.streamId === streamId,
  );
}

function isLoopbackHostname(hostname) {
  const normalized = String(hostname || '').toLowerCase();
  return normalized === '127.0.0.1'
    || normalized === 'localhost'
    || normalized === '[::1]'
    || normalized === '::1';
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, milliseconds)));
}

function withTimeout(promise, milliseconds) {
  let timeout;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error('Child tool shutdown request timed out.')),
        Math.max(1, milliseconds),
      );
    }),
  ]).finally(() => clearTimeout(timeout));
}

module.exports = {
  getSafeShutdownUrl,
  prepareIdleChatRestart,
  stopChildToolSessionProcess,
  tryShutdownChildToolByUrl,
};
