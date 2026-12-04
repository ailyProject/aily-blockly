'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const hash = value => createHash('sha256').update(value).digest('hex');
const fault = message => Object.assign(new Error(`BUILD_DELIVERY_UNVERIFIED: ${message}`), { code: 'BUILD_DELIVERY_UNVERIFIED' });
const key = value => process.platform === 'win32' ? value.toLowerCase() : value;

function readJson(filename, limit) {
    if (fs.lstatSync(filename).isSymbolicLink() || fs.statSync(filename).size > limit) throw fault('Unsafe or oversized input.');

    const bytes = fs.readFileSync(filename);

    if (bytes.length > limit) throw fault('Input exceeds budget.');

    return { value: JSON.parse(bytes), digest: hash(bytes) };
}

/** Ephemeral first-party provenance. Disk receipts alone can never enter this
 * registry. This proves an observed build/source boundary, not all SDK inputs,
 * Agent authorization, a sandbox against local code, or physical correctness.
 */
function createBuildDeliveryAuthority({ getOwner, querySource, childRoot, captureCompilationBinding }) {
    const captures = require(path.join(childRoot, 'scripts/build-source-capture.js'));
    const sources = require(path.join(childRoot, 'scripts/compile-delivery.js'));
    const records = new Map();
    const epoch = randomUUID();
    const { PROFILE, PROVIDER } = require('./simulator-compilation-profile');
    const profileQuery = 'aily.build.compilation-profile.query', profileResult = 'aily.build.compilation-profile.result';

    function compilationReply(entry, message) {
        assertOwner(entry);

        if (entry.state !== 'running' || entry.receipt
            || Object.keys(message).sort().join(',') !== 'phase,requestDigest,type'
            || message.requestDigest !== entry.requestDigest
            || !['before-compile', 'before-delivery'].includes(message.phase)
            || entry.profilePhases.has(message.phase)
            || message.phase === 'before-delivery' && !entry.profilePhases.has('before-compile')
            || entry.config.simulationDebug !== true && entry.config.graphSemanticRevision === undefined) {
            throw fault('Unexpected compilation profile query.');
        }

        entry.compilationBinding?.assertCurrent();
        entry.profilePhases.add(message.phase);

        return { type: profileResult, requestDigest: entry.requestDigest, phase: message.phase, ok: true,
            profile: entry.compilationBinding?.profile || null };
    }

    function ownerFor(sender) {
        const owner = getOwner();

        if (!owner || owner.sender !== sender || sender.isDestroyed() || !Number.isSafeInteger(owner.generation) || owner.generation <= 0) {
            throw fault('Current main renderer is unavailable.');
        }

        return owner;
    }

    function assertOwner(entry) {
        if (ownerFor(entry.sender).generation !== entry.generation || records.get(entry.key) !== entry) throw fault('Owner/build generation changed.');
    }

    async function live(entry) {
        assertOwner(entry);

        const result = await querySource(entry.logicalRoot);

        assertOwner(entry);

        const state = result?.source;

        if (result?.ok !== true || !state || key(fs.realpathSync(state.projectPath)) !== entry.key
            || state.mode !== entry.config.sourceCapture.mode || typeof state.activationId !== 'string'
            || !/^[a-f0-9-]{36}$/.test(state.activationId) || state.boardModule !== entry.config.boardModule) {
            throw fault('Active project/editor source is unavailable or changed.');
        }

        if (state.mode === 'blockly') {
            if (!['scope', 'documentSha256', 'revision', 'runtimeRevision', 'pageId'].every(name =>
                state.workspace?.[name] === entry.config.sourceCapture.workspace?.[name])) throw fault('Blockly workspace/runtime changed.');
        } else if (state.saved !== true) throw fault('Coder has unsaved files or its editor is not ready.');

        if (entry.activationId && entry.activationId !== state.activationId) throw fault('Project was switched or reloaded.');

        return state.activationId;
    }

    // A completed normal hardware build can survive a desktop restart. Validate
    // the selected native execution and the live saved canvas without minting an upload handle.
    async function savedSimulationArtifact(projectPath, graph, expectedArtifactId, sender) {
        const execution = require(path.join(childRoot, 'scripts/build-execution-workspace.js'));
        const selected = execution.resolveBuildExecution(projectPath);
        if (!selected || selected.layout !== 'shared') return { status: 'not-reusable' };
        const root = selected.currentProjectPath;
        const request = path.join(root, selected.storage === 'cache' ? '.build/requests' : '.aily/build-executions',
            selected.executionId, 'config.json');
        const captured = readJson(request, 160 * 1024 * 1024);
        const config = captured.value;
        if (config.sourceCapture?.mode !== 'blockly' || config.graphSemanticRevision !== graph) return { status: 'not-reusable' };

        const generation = ownerFor(sender).generation;
        const state = (await querySource(projectPath))?.source;
        const workspace = config.sourceCapture?.workspace;
        if (!state || state.mode !== 'blockly' || state.boardModule !== config.boardModule
            || !workspace || state.workspace?.documentSha256 !== workspace.documentSha256
            || key(fs.realpathSync(state.projectPath)) !== key(fs.realpathSync(projectPath))
            || ownerFor(sender).generation !== generation) return { status: 'not-reusable' };

        const filename = path.join(root, '.build', 'aily-artifact-manifest.json');
        const manifest = readJson(filename, 2 * 1024 * 1024);
        const artifactId = manifest.value.artifactId;
        if (expectedArtifactId !== undefined && expectedArtifactId !== artifactId
            || manifest.value.build?.graph?.graphSemanticRevision !== graph || manifest.value.build?.simulationProviders?.includes(PROVIDER)) {
            return { status: 'not-reusable' };
        }
        require(path.join(childRoot, 'scripts/verified-upload.js')).verifyUploadArtifact(root,
            { artifactId, manifestSha256: manifest.digest, buildRequestPath: request, requestDigest: captured.digest }, { simulation: true });
        if (execution.resolveBuildExecution(projectPath)?.executionId !== selected.executionId) return { status: 'not-reusable' };

        return { status: 'source-current', authority: 'verified-saved-simulation-firmware',
            artifactManifest: { path: filename, artifactId, sha256: manifest.digest, exists: true, readOnly: true } };
    }

    function files(entry) {
        const directory = path.join(entry.root, '.build');

        if (key(fs.realpathSync(directory)) !== key(directory)) throw fault('Build directory was redirected.');

        return { receipt: readJson(path.join(directory, 'aily-build-delivery.json'), 16384),
            artifact: readJson(path.join(directory, 'aily-artifact-manifest.json'), 2 * 1024 * 1024) };
    }

    function bindReceipt(entry, message) {
        assertOwner(entry);

        if (entry.state !== 'running' || entry.receipt || message?.type !== 'aily.build.delivery'
            || message.requestDigest !== entry.requestDigest || typeof message.buildId !== 'string'
            || !/^[a-f0-9-]{36}$/.test(message.buildId)) throw fault('Unexpected build receipt message.');

        const { receipt, artifact } = files(entry), value = receipt.value;
        const providers = artifact.value.build?.simulationProviders || [];

        if (providers.includes(PROVIDER) || entry.compilationBinding && entry.profilePhases.has('before-compile')) {
            entry.compilationBinding?.assertCurrent();

            if (!entry.compilationBinding || !entry.profilePhases.has('before-delivery')
                || providers.length !== 1 || providers[0] !== PROVIDER) throw fault('Artifact compilation profile was not authorized by its original execution.');
        }

        if (receipt.digest !== message.receiptSha256 || value?.kind !== 'aily-build-delivery' || value.schemaVersion !== 1
            || value.buildId !== message.buildId || value.currentProjectAcceptance !== false
            || value.manifestSha256 !== artifact.digest || value.artifactId !== artifact.value.artifactId
            || artifact.value.kind !== 'aily-build-artifact' || artifact.value.schemaVersion !== 1
            || (value.buildInputsDigest ?? value.preparedInputsDigest) !== artifact.value.build?.inputs?.digest
            || value.project?.digest !== sources.captureProjectSources(entry.config).digest
            || value.project?.sourceSha256 !== entry.config.sourceCapture.sourceSha256
            || value.project?.fqbn !== artifact.value.target?.fqbn
            || JSON.stringify(value.sourceCapture) !== JSON.stringify(entry.config.sourceCapture)) throw fault('Receipt does not belong to this request/process.');

        captures.confirmBuildSource(entry.config);

        const inputBinding = sources.readBuildDeliveryInputBinding(entry.root, artifact.value.build.inputs,
            entry.config.sourceCapture?.sketchInputs);

        if (!Object.entries(inputBinding).every(([name, digest]) => message[name] === digest)) {
            throw fault('Input evidence does not match the actual build report.');
        }

        entry.inputBinding = inputBinding;
        entry.receipt = receipt; entry.manifestDigest = artifact.digest;
    }

    function invalidate(projectPath) {
        if (!projectPath) return;

        try { records.delete(key(fs.realpathSync(projectPath))); } catch { /* No live project record. */ }
    }

    const api = {
        invalidate,
        async begin(sender, options) {
            const owner = ownerFor(sender);
            const root = fs.realpathSync(options.buildWorkspace), requestPath = options.buildDeliveryRequest;

            const exactLegacyRequest = /^compile-request-[a-f0-9-]{36}\.json$/.test(path.basename(requestPath))
                && key(fs.realpathSync(path.dirname(requestPath))) === key(path.join(root, '.temp'));

            const exactSharedRequest = path.basename(requestPath) === 'config.json'
                && /^[a-f0-9-]{36}$/.test(path.basename(path.dirname(requestPath)))
                && [path.join(root, '.build', 'requests'), path.join(root, '.aily', 'build-executions')]
                    .some(parent => key(path.dirname(path.dirname(requestPath))) === key(parent));

            if (options.shellProfile !== false || options.args?.length !== 2 || options.args[1] !== requestPath
                || !['node', process.execPath].includes(options.command)
                || key(fs.realpathSync(options.args[0])) !== key(fs.realpathSync(path.join(childRoot, 'scripts/compile.js')))
                || (!exactLegacyRequest && !exactSharedRequest)) throw fault('Not a supervised host compile request.');

            const config = exactSharedRequest
                ? require(path.join(childRoot, 'scripts/build-execution-workspace.js')).validateSharedBuildLaunch(requestPath, root, 'compile')
                : readJson(requestPath, 160 * 1024 * 1024).value;

            if (config.simulationTransportProfile !== undefined && config.simulationTransportProfile !== PROFILE) throw fault('Unsupported compilation profile request.');

            if (key(fs.realpathSync(config.currentProjectPath)) !== key(root) || config.recordProjectDelivery !== true
                || !config.sourceCapture) throw fault('Full delivery recording/source capture is required.');

            captures.confirmBuildSource(config);

            const logicalRoot = config.execution
                ? require(path.join(childRoot, 'scripts/build-execution-workspace.js')).recordFor(config).store.root : root;

            if (config.sourceCapture.mode === 'blockly' && !config.sourceCapture.workspace) throw fault('Blockly source capture is missing.');

            if (records.size >= 32) {
                const older = [...records.values()].find(item => item.state !== 'running');

                if (!older) throw fault('Too many pending delivery records.');

                records.delete(older.key);
            }

            const entry = { key: key(logicalRoot), root, logicalRoot, sender, generation: owner.generation, config,
                requestDigest: hash(JSON.stringify(config)), requestPath, requestFileDigest: readJson(requestPath, 160 * 1024 * 1024).digest,
                handle: `${epoch}:${randomUUID()}`, state: 'running' };

            entry.profilePhases = new Set();

            if (config.simulationDebug === true || config.graphSemanticRevision !== undefined) {
                entry.compilationBinding = captureCompilationBinding?.(sender) || null;
            }

            if (config.simulationTransportProfile !== undefined && !entry.compilationBinding) throw fault('Requested compilation profile has no current execution binding.');

            records.set(entry.key, entry);

            try { entry.activationId = await live(entry); }
            catch (error) { if (records.get(entry.key) === entry) records.delete(entry.key); throw error; }

            return {
                handle: entry.handle,
                onMessage(message) {
                    try {
                        if (message?.type === profileQuery) return compilationReply(entry, message);

                        bindReceipt(entry, message);
                    } catch (error) {
                        entry.state = 'failed'; entry.error = error.message;

                        if (message?.type === profileQuery) return { type: profileResult, requestDigest: entry.requestDigest,
                            phase: message.phase, ok: false, profile: null };
                    }
                },
                onExit(code, signal, cancelled) {
                    entry.state = code === 0 && !signal && !cancelled && entry.receipt && entry.state === 'running' ? 'completed' : 'failed';
                },
                abandon() { if (records.get(entry.key) === entry) records.delete(entry.key); },
            };
        },
        async query(sender, { projectPath, handle, expectedArtifactId, sceneBuildRequestId, simulationGraphRevision } = {}) {
            ownerFor(sender);

            const entry = records.get(key(fs.realpathSync(projectPath)));

            if (!entry && simulationGraphRevision !== undefined && handle === undefined && /^[a-f0-9]{64}$/.test(simulationGraphRevision)) {
                return savedSimulationArtifact(projectPath, simulationGraphRevision, expectedArtifactId, sender);
            }

            if (!entry || entry.sender !== sender || (handle !== undefined && handle !== entry.handle)) throw fault('No matching build in this host lifetime.');

            assertOwner(entry);

            if (sceneBuildRequestId !== undefined && (entry.config.sourceCapture.mode !== 'coder'
                || typeof sceneBuildRequestId !== 'string' || entry.config.buildRequestId !== sceneBuildRequestId
                || !entry.config.graphSemanticRevision)) throw fault('The current delivery belongs to a different scene build.');

            if (simulationGraphRevision !== undefined && (entry.config.sourceCapture.mode !== 'blockly'
                || !/^[a-f0-9]{64}$/.test(simulationGraphRevision)
                || entry.config.graphSemanticRevision !== simulationGraphRevision)) return { status: 'not-reusable' };

            if (expectedArtifactId !== undefined && (!/^[a-f0-9]{64}$/.test(expectedArtifactId)
                || entry.receipt?.value.artifactId !== expectedArtifactId)) {
                throw fault('The current Artifact differs from the verified simulation. Rebuild and rerun simulation.');
            }

            if (entry.state !== 'completed') return { status: entry.state, currentProjectAcceptance: false, message: entry.error };

            try {
                if (entry.profilePhases.has('before-compile')) entry.compilationBinding?.assertCurrent();

                const before = sources.captureProjectSources(entry.config);

                if (before.digest !== entry.receipt.value.project.digest) throw fault('Project source/configuration changed.');

                await live(entry);

                if (entry.profilePhases.has('before-compile')) entry.compilationBinding?.assertCurrent();

                if (entry.config.execution && !require(path.join(childRoot, 'scripts/build-execution-workspace.js'))
                    .canReuseBuildExecution({ ...entry.config, currentProjectPath: entry.logicalRoot })) throw fault('Logical project inputs or selected execution changed.');

                captures.confirmBuildSource(entry.config);
                sources.confirmProjectSources(before, entry.config);

                const current = files(entry);

                if (current.receipt.digest !== entry.receipt.digest || current.artifact.digest !== entry.manifestDigest) throw fault('Delivery files changed.');
                if (JSON.stringify(sources.readBuildDeliveryInputBinding(entry.root, current.artifact.value.build.inputs,
                    entry.config.sourceCapture?.sketchInputs)) !== JSON.stringify(entry.inputBinding)) throw fault('Input evidence changed.');

                if (simulationGraphRevision !== undefined && current.artifact.value.build?.graph?.graphSemanticRevision !== simulationGraphRevision) {
                    return { status: 'not-reusable' };
                }

                const verifiedBuild = expectedArtifactId === undefined && simulationGraphRevision === undefined ? undefined : {
                    artifactId: expectedArtifactId ?? current.artifact.value.artifactId, manifestSha256: entry.manifestDigest,
                    buildRequestPath: entry.requestPath, requestDigest: entry.requestFileDigest,
                };

                if (verifiedBuild) {
                    require(path.join(childRoot, 'scripts/verified-upload.js')).verifyUploadArtifact(entry.root, verifiedBuild, { simulation: simulationGraphRevision !== undefined });
                }

                const artifactManifest = sceneBuildRequestId === undefined && simulationGraphRevision === undefined ? undefined : {
                    path: path.join(entry.root, '.build', 'aily-artifact-manifest.json'), exists: true, readOnly: true,
                    artifactId: current.artifact.value.artifactId, sha256: current.artifact.digest,
                };

                if (artifactManifest && current.artifact.value.build?.graph?.graphSemanticRevision !== entry.config.graphSemanticRevision) {
                    throw fault('The firmware belongs to a different circuit revision.');
                }

                return { ...(artifactManifest ? { artifactManifest } : {}), status: 'source-current', authority: 'host-observed-build', handle: entry.handle,
                    buildId: entry.receipt.value.buildId, receiptSha256: entry.receipt.digest,
                    manifestSha256: entry.manifestDigest, sourceCaptureDigest: entry.config.sourceCapture.digest,
                    ...(simulationGraphRevision && current.artifact.value.build?.simulationProviders
                        ? { simulationProviders: current.artifact.value.build.simulationProviders } : {}),
                    ...(verifiedBuild ? { verifiedBuild } : {}),
                    scope: 'captured-source-and-project-boundary', currentProjectAcceptance: false };
            } catch (error) { entry.state = 'stale'; entry.error = error.message; throw error; }
        },
    };

    return api;
}

module.exports = { createBuildDeliveryAuthority };
