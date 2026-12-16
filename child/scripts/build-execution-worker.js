'use strict';
const { prepareBuildExecution, pruneTerminalPreprocessInputs, abandonPreparedPreprocess, inspectBlocklyCompileProof,
    clearSharedBuildCache, resolveBuildExecution, inspectBuildExecution } = require('./build-execution-workspace');
const { requiresIsolatedBuildRecovery } = require('./build-workspace-lease');
process.once('message', ({ config, workspace, operation, action, shared, projectPath, buildRequestId, reference, filename, preserveSketch }) => {
    const abandoning = action === 'abandon-preprocess';
    const inspecting = action === 'inspect-compile-proof';
    const checkingCoderUpload = action === 'check-coder-upload';
    const clearing = action === 'clear-shared-build-cache';
    const resolving = action === 'resolve-build-execution';
    const checkingRecovery = action === 'check-isolated-recovery';
    const needsRecovery = project => shared && process.platform === 'darwin' && requiresIsolatedBuildRecovery(project);
    let sharedExecution = shared;
    let result;
    try {
        if (checkingCoderUpload) result = { ok: true, reusable: require('./coder-upload-state').canReuseCoderUpload(config) };
        else if (inspecting) result = { ok: true, proof: inspectBlocklyCompileProof(config) };
        else if (abandoning) result = { ok: true, abandoned: abandonPreparedPreprocess(config) };
        else if (clearing) result = { ok: true, result: clearSharedBuildCache(projectPath, { preserveSketch }) };
        else if (resolving) result = { ok: true, execution: resolveBuildExecution(projectPath, config), checkedLiveInputs: !!config };
        else if (action === 'inspect-build-execution') result = { ok: true, inspection: inspectBuildExecution(projectPath, buildRequestId) };
        else if (action === 'read-shared-firmware') {
            const { readSharedBuildFirmware } = require('./shared-build-firmware');
            result = { ok: true, bytes: readSharedBuildFirmware(reference, filename) };
        }
        else if (checkingRecovery) result = { ok: true, required: !!needsRecovery(projectPath) };
        else {
            const isolatedRecovery = !!needsRecovery(config?.currentProjectPath);
            sharedExecution = shared && !isolatedRecovery;
            result = { ok: true, config: prepareBuildExecution(config, workspace, operation, { shared: sharedExecution, isolatedRecovery }) };
        }
    }
    catch (error) { result = { ok: false, error: error.message, code: error.code }; }
    process.send(result, () => {
        process.disconnect();
        // Reclaim older terminal preprocess inputs off the editor's critical path.
        if (!action) {
            pruneTerminalPreprocessInputs(config?.currentProjectPath, sharedExecution === true);
        }
    });
});
