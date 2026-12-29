const { childScriptPath } = require('./child-script-path');
const { sharedBlocklyBuildEnabled } = require('./shared-blockly-build');
const sharedBuildExecutionVersion = process.versions.electron && sharedBlocklyBuildEnabled() ? 1 : undefined;

function publisher() {
  return require(childScriptPath('build-workspace-publication.js'));
}

function runExecutionWorker(request, signal) {
  return new Promise((resolve, reject) => {
    // Source/library IO must not block the editor's renderer event loop.
    // Electron preload cannot create Node worker_threads. Use the same managed
    // Node distributed with the external build scripts, without a PATH lookup.
    signal?.throwIfAborted();
    const entry = childScriptPath('build-execution-worker.js');
    const path = require('node:path');
    const executable = process.versions.electron
      ? require('./tools/managed-npm-cli').getChildNodeExecutable(path.dirname(path.dirname(entry)))
      : process.execPath;
    if (!path.isAbsolute(executable)) throw new Error('The managed build Node runtime is unavailable.');
    const env = { ...process.env };
    for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH']) delete env[key];
    const worker = require('node:child_process').fork(entry, [], { execPath: executable, execArgv: [],
      env, signal, windowsHide: true, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    let settled = false;
    worker.once('message', value => {
      settled = true;
      if (value.ok) resolve(value);
      else reject(Object.assign(new Error(value.error), { code: value.code }));
    });
    worker.on('error', reject);
    // The process can exit while its final IPC message is still in transit.
    // Only close confirms that the parent's IPC channel has drained.
    worker.once('close', code => { if (!settled) reject(new Error(`Build execution worker exited before its receipt (${code}).`)); });
    // An unserializable request must not leave an idle worker waiting for IPC.
    try { worker.send(request, error => { if (error) { worker.kill(); reject(error); } }); }
    catch (error) { worker.kill(); reject(error); }
  });
}

async function resolveBuildExecutionInWorker(projectPath, config, signal) {
  const result = await runExecutionWorker({ action: 'resolve-build-execution', projectPath, config }, signal);
  // Older external workers accepted this action but ignored unsaved editor inputs.
  if (config && result.checkedLiveInputs !== true) throw new Error('The build worker cannot verify live Blockly inputs.');
  return result.execution;
}

function resolveBuildExecution(projectPath) {
  return require(childScriptPath('build-execution-workspace.js')).resolveBuildExecution(projectPath);
}

// Keep cancellation local to one preload. Only the read-only lookup for the
// requested ID can be interrupted, never the compiler or a workspace lease.
function createUploadVerificationBridge(prepareInputs) {
  const pending = new Map();
  async function verify(id, run) {
    if (id === undefined) return run();
    if (typeof id !== 'string' || !id || id.length > 128 || pending.has(id)) {
      throw new Error('Invalid or duplicate upload verification ID.');
    }
    const controller = new AbortController();
    const { signal } = controller;
    pending.set(id, controller);
    try {
      // The dependency lookup may still be pending when the editor cancels.
      const cancelled = new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('Upload verification cancelled.'), { name: 'AbortError' })), { once: true });
      });
      return await Promise.race([run(signal), cancelled]);
    } finally { pending.delete(id); }
  }
  const verifyLive = (project, input, id) => verify(id, async signal => {
    const config = await prepareInputs({ ...input, currentProjectPath: project });
    return resolveBuildExecutionInWorker(project, config, signal);
  });
  return {
    cancelUploadVerification: id => pending.get(id)?.abort(),
    canReuseBlocklyUpload: async (config, id) => !!await verifyLive(config.currentProjectPath, config, id),
    // Keep the synchronous historical API for existing non-upload consumers.
    resolveBuildExecution: (project, config, id) => config
      ? verifyLive(project, config, id) : resolveBuildExecution(project),
    resolveBuildExecutionInWorker: (project, id) => verify(id, signal => resolveBuildExecutionInWorker(project, undefined, signal)),
    inspectBuildExecutionInWorker: (projectPath, buildRequestId, id) => verify(id, async signal => {
      const result = await runExecutionWorker({ action: 'inspect-build-execution', projectPath, buildRequestId }, signal);
      return result.inspection;
    }),
  };
}

module.exports = {
  ISOLATED_BUILD_EXECUTION_VERSION: 1,
  sharedBuildExecutionVersion,
  inspectBlocklyCompileProof: config => runExecutionWorker({ action: 'inspect-compile-proof', config }).then(value => value.proof),
  prepareBuildExecution: (config, workspace, operation) => runExecutionWorker({
    config, workspace, operation, shared: sharedBuildExecutionVersion === 1,
  }).then(value => value.config),
  requiresIsolatedBuildRecovery: projectPath => sharedBuildExecutionVersion === 1
    && runExecutionWorker({ action: 'check-isolated-recovery', projectPath, shared: true }).then(value => value.required),
  clearAcceptedSharedBuildCache: (projectPath, { preserveSketch } = {}) => runExecutionWorker({
    action: 'clear-shared-build-cache', projectPath, preserveSketch,
  }).then(value => {
    if (value.result?.cleared !== true) throw new Error('The current build worker did not confirm cache cleanup.');
    return value.result;
  }),
  abandonPreparedPreprocess: ({ currentProjectPath, execution, sourceCapture }) => runExecutionWorker({
    action: 'abandon-preprocess', config: { currentProjectPath, execution, sourceCapture },
  }).then(value => value.abandoned),
  createUploadVerificationBridge,
  resolveBuildExecutionInWorker,
  // This read holds a native workspace lease. Always let the worker release it.
  readSharedBuildFirmware: async (reference, filename) => {
    const result = await runExecutionWorker({ action: 'read-shared-firmware', reference, filename });
    return new Uint8Array(result.bytes);
  },
  resolveBuildProjectPath: project => require(childScriptPath('build-execution-workspace.js')).resolveBuildProjectPath(project),
  inspectBuildExecution: (project, requestId) => require(childScriptPath('build-execution-workspace.js')).inspectBuildExecution(project, requestId),
  cancelBuildExecution: config => require(childScriptPath('build-execution-workspace.js')).cancelBuildExecution(config),
  canReuseCoderUpload: config => runExecutionWorker({ action: 'check-coder-upload', config }).then(value => value.reusable),
  captureBuildSource: (config, workspace) => {
    return require(childScriptPath('build-source-capture.js')).captureBuildSource(config, workspace);
  },
  GENERATED_SOURCE_ARCHIVE_VERSION: 1,
  publishArduinoGeneratedCode: (projectPath, request) => {
    const implementation = publisher();
    if (request?.preserveSuperseded === true && implementation.generatedSourceArchiveVersion !== 1) {
      throw new Error('Generated source preservation bridge unavailable; restart the host to load matching scripts.');
    }
    return implementation.publishArduinoGeneratedCode(projectPath, request);
  },
  patchBuildMetadata: (projectPath, patch) => publisher().patchBuildMetadata(projectPath, patch),
};
