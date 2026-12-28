'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { promisify } = require('node:util');
const gzip = promisify(require('node:zlib').gzip);
const protocol = require('./protocol');
const inputManifest = require('./input-manifest');
const { captureSnapshot, captureIdentity, SKETCH_SOURCES_INPUT } = require('./snapshot');
const ciResources = require('./ci-resource-preparation');
const { cloudArtifactWorkspace, collectCloudArtifacts, removeOwnedDirectory } = require('./artifact-store');
const { captureCloudBuildAbi, publishCloudBuildSource } = require('./build-source');
const { artifactUploadInfo: getArtifactUploadInfo } = require('./uploader');
const { cloudUploadRequirements } = require('./cloud-recipe-upload');
const { validateCloudRecipePlan } = require('./cloud-recipe-contract');
const childRoot = process.env.AILY_CHILD_PATH || path.resolve(__dirname, '..', '..', 'child');
const { confirmBuildSource } = require(path.join(childRoot, 'scripts/build-source-capture'));
const { buildSnapshotReceipt } = require(path.join(childRoot, 'scripts/build-snapshot-receipt'));
const { acquireBuildWorkspace } = require(path.join(childRoot, 'scripts/build-workspace-lease'));

// 默认部署仅由本代理使用，保留 provider 注入用于本地模拟；正式网关始终固定签名公钥。
function deploymentSettings(environment = process.env) {
  const defaultGatewayUrl = environment.AILY_API_SERVER || 'https://api.aily.pro';
  const defaultPublicKey = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA6cyEcuUSYKvLP261cICDWmV263f/qf56iUGnvuw1s18=\n-----END PUBLIC KEY-----\n';
  const configuredUrl = environment.AILY_CLOUD_BUILD_GATEWAY_URL || defaultGatewayUrl;
  let production = false;
  try { production = ['https://api.aily.pro', 'https://api.yiyu.pro'].includes(new URL(configuredUrl).toString().replace(/\/+$/u, '')); }
  catch { /* 无效部署地址由请求入口统一拒绝。 */ }
  return { gatewayUrl: configuredUrl, publicKey: environment.AILY_CLOUD_BUILD_PUBLIC_KEY || (production ? defaultPublicKey : undefined) };
}

function gatewayUrl(value) {
  let url;
  try { url = new URL(value || 'http://127.0.0.1:4318'); }
  catch { throw protocol.error('GATEWAY_INVALID', 'Invalid cloud gateway URL.'); }
  const local = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || !['https:', 'http:'].includes(url.protocol)
      || (!local && url.protocol !== 'https:')) throw protocol.error('GATEWAY_INVALID', 'Use HTTPS or a loopback development gateway.');
  url.pathname = url.pathname.replace(/\/+$/u, '');
  return { url: url.toString().replace(/\/$/u, ''), local };
}
const abortFault = () => protocol.error('CANCELLED', 'Cloud build cancelled.');
const terminalJobStates = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);
const staleSource = (sourceReason, message) => Object.assign(protocol.error('BUILD_SOURCE_STALE', message), { sourceReason });
const AUTH_USER = Symbol('cloud-build-user');
function buildCatalogScope(settings, board) {
  return JSON.stringify([gatewayUrl(settings.gatewayUrl).url, settings.publicKey, settings[AUTH_USER],
    board.boardModule, board.boardVersion, board.boardDigest]);
}
const CLIENT_INPUT_METRICS = ['captureMs', 'identityMs', 'manifestPrepareMs', 'manifestResolveMs', 'blobUploadMs', 'commitMs', 'encodingMs',
  'rawBytes', 'uniqueBytes', 'uploadedBytes', 'transferredBytes', 'reusedBytes', 'fileCount', 'blobCount', 'libraryCount', 'libraryHits', 'encodedFiles'];
function clientInputMetrics(value) {
  return Object.fromEntries(CLIENT_INPUT_METRICS.filter(key => Number.isFinite(value?.[key]) && value[key] >= 0 && value[key] <= Number.MAX_SAFE_INTEGER)
    .map(key => [key, value[key]]));
}
function negotiatedUploadPlan(capabilities, action = 'compile') {
  if (action === 'compile' && Array.isArray(capabilities?.uploadPlans) && capabilities.uploadPlans.includes('cloud-upload-v1')) return 'cloud-upload-v1';
  return undefined;
}
function matchesUploadPlan(uploadPlan, manifest) {
  if (manifest.action !== 'compile') return true;
  if (uploadPlan === 'cloud-upload-v1') return manifest.flashPlan?.schemaVersion === 1
    && manifest.flashPlan.protocol === 'cloud-recipe' && manifest.flashPlan.uploaderId === 'windows-sdk';
  return !['local-sdk','cloud-recipe'].includes(manifest.flashPlan?.protocol);
}
function targetProfileDigest(profile) {
  const value = profile?.digest || profile?.profileDigest;
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
    && (profile.digest === undefined || profile.profileDigest === undefined || profile.digest === profile.profileDigest) ? value : undefined;
}
// A digest covers the static Worker profile. Only the Gateway's capacity and priority
// are dynamic. If any live digest or metric is unknown, fetch the complete directory.
function profilesFromBoardSupport(support, boardDigest, known) {
  if (support.boardDigest !== boardDigest || !Array.isArray(support.profiles) || !support.profiles.length) return;
  const profiles = [], seen = new Set();
  for (const entry of support.profiles) {
    const digest = entry?.profileDigest, availability = entry?.availability, profile = known.get(digest);
    if (!profile || profile.capabilities?.compile !== true || seen.has(digest)
      || !['onlineNodes', 'freeSlots', 'idleNodes', 'priority'].every(key =>
        Number.isSafeInteger(availability?.[key]) && availability[key] >= 0)
      || availability.priority > 100 || availability.idleNodes > availability.onlineNodes) return;
    seen.add(digest);
    profiles.push({ ...profile, availability });
  }
  if (profiles.some(profile => profile.availability.freeSlots > 0) !== support.available) return;
  return profiles;
}
function targetSelectionCandidates(caps, catalog, reference, action) {
  const selection = caps?.targetSelection;
  if (selection?.version !== 1 || selection.policy !== 'priority-idle-v1'
      || !Number.isSafeInteger(selection.maxCandidates) || selection.maxCandidates < 1) return undefined;
  const candidates = new Map(), referenceDigest = targetProfileDigest(reference);
  if (!referenceDigest || typeof reference.fqbn !== 'string' || !reference.fqbn
      || !reference.metadata || typeof reference.metadata !== 'object' || Array.isArray(reference.metadata)) return undefined;
  const compatible = profile => targetProfileDigest(profile) && profile.runner === 'aily-builder'
    && profile.metadata?.fixture !== true && profile.capabilities?.[action] === true
    && ['boardModule', 'boardVersion', 'boardDigest', 'fqbn', 'runner'].every(key => profile[key] === reference[key])
    && protocol.canonicalJson(profile.metadata) === protocol.canonicalJson(reference.metadata);
  if (!compatible(reference)) return undefined;
  candidates.set(referenceDigest, reference);
  for (const profile of catalog.profiles || []) {
    if (candidates.size >= Math.min(64, selection.maxCandidates)) break;
    if (compatible(profile)) candidates.set(targetProfileDigest(profile), profile);
  }
  return candidates;
}
function acceptCreatedJob(record, created) {
  if (typeof created?.jobId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(created.jobId)) {
    throw protocol.error('PROTOCOL_UNSUPPORTED', 'Gateway returned an invalid task identity.');
  }
  if (record.jobId && record.jobId !== created.jobId) throw protocol.error('PROTOCOL_UNSUPPORTED', 'Gateway changed an idempotent task identity.');
  // Retain a valid task id even if its selected profile is invalid so cleanup can cancel it.
  record.jobId = created.jobId;
  if (record.postBody?.targetSelection === 'priority-idle-v1') {
    const profile = record.targetCandidates?.get(created.profileDigest);
    if (!profile || (record.selectedProfileDigest && record.selectedProfileDigest !== created.profileDigest)) {
      throw protocol.error('TARGET_UNSUPPORTED', 'Gateway selected an unverified compiler profile.');
    }
    record.selectedProfileDigest = created.profileDigest;
    record.profile = profile;
  }
}
function trustedGateway(settings, caps) {
  if (caps?.protocolVersion !== 1 || typeof caps.publicKey !== 'string' || !caps.publicKey.trim()) throw protocol.error('PROTOCOL_UNSUPPORTED', 'Gateway cloud build protocol is unsupported.');
  const connection = gatewayUrl(settings.gatewayUrl);
  if (!settings.publicKey && !connection.local) throw protocol.error('GATEWAY_UNTRUSTED', 'Pin the gateway signing public key before compiling remotely.');
  const publicKey = settings.publicKey || caps.publicKey;
  if (typeof publicKey !== 'string' || caps.publicKey.trim() !== publicKey.trim()) throw protocol.error('SIGNATURE_INVALID', 'Gateway signing key differs from the configured key.');
  try { if (crypto.createPublicKey(publicKey).asymmetricKeyType !== 'ed25519') throw new Error('Wrong key type.'); }
  catch { throw protocol.error('SIGNATURE_INVALID', 'Gateway requires a valid Ed25519 signing public key.'); }
  return publicKey;
}
const usesIsolatedArtifacts = config => config?.isolatedCloudBuild === true;
function sameBlocklyDocument(left, right) {
  if (!left || !right) return left === right;
  return left.scope === right.scope && left.pageId === right.pageId && left.documentSha256 === right.documentSha256;
}
function retainedBuildConfig(config) {
  const retained = Object.fromEntries(['currentProjectPath', 'boardModule', 'code', 'projectMacros', 'partitionFilePath', 'sourceCapture']
    .filter(key => config[key] !== undefined).map(key => [key, config[key]]));
  if (usesIsolatedArtifacts(config)) {
    retained.isolatedCloudBuild = true;
    if (config.generatedArtifacts !== undefined) retained.generatedArtifacts = config.generatedArtifacts?.map(({ fileName, content }) => ({ fileName, content })) ?? null;
  }
  return retained;
}
function retainedBuildBytes(config) {
  return Buffer.byteLength(config.code || '') + (config.generatedArtifacts || []).reduce((size, artifact) =>
    size + Buffer.byteLength(artifact.fileName) + Buffer.byteLength(artifact.content), 0);
}
function verifyArtifactFiles({ directory, manifest, signature, publicKey }) {
  protocol.verifyManifest(manifest, signature, publicKey);
  for (const artifact of manifest.artifacts) {
    const filename = path.join(directory, ...artifact.path.split('/'));
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(filename) !== filename
      || stat.size !== artifact.sizeBytes || protocol.sha256(fs.readFileSync(filename)) !== artifact.sha256) return false;
  }
  return true;
}
function supportedRequest(input) {
  if ((input.action && !['compile', 'analysis'].includes(input.action)) || (input.recordProjectDelivery !== undefined && input.recordProjectDelivery !== false)
      || (input.config?.recordProjectDelivery !== undefined && input.config.recordProjectDelivery !== false) || input.graph !== undefined || input.config?.graph !== undefined
      || (input.graphSemanticRevision !== undefined && input.graphSemanticRevision !== '')
      || (input.config?.graphSemanticRevision !== undefined && input.config.graphSemanticRevision !== '')) throw protocol.error('PROTOCOL_UNSUPPORTED', 'Cloud graph and project delivery are not supported.');
}
function closedInputObject(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function negotiatedInputChunkBytes(capabilities) {
  const chunked = capabilities.inputTransport?.chunkedBlobs;
  if (chunked === undefined) return undefined;
  if (chunked && Number.isSafeInteger(chunked.version) && chunked.version > 1) return undefined;
  if (!closedInputObject(chunked, ['version', 'maxChunkBytes']) || chunked.version !== 1
      || !Number.isSafeInteger(chunked.maxChunkBytes) || chunked.maxChunkBytes < 64 * 1024 || chunked.maxChunkBytes > 1024 * 1024) {
    throw protocol.error('PROTOCOL_UNSUPPORTED', 'Gateway returned an invalid chunked input capability.');
  }
  return chunked.maxChunkBytes;
}
function decodeInputBlob(file) {
  const bytes = Buffer.from(file.dataBase64, 'base64');
  if (bytes.length !== file.sizeBytes || protocol.sha256(bytes) !== file.sha256) {
    throw protocol.error('INPUT_HASH_MISMATCH', 'Input blob differs from its manifest.');
  }
  return bytes;
}
function inputBlobTimeoutMs(endpoint, wireBytes, ordinary) {
  if (!/^\/api\/v1\/build\/inputs\/uploads\/[A-Za-z0-9_-]{1,128}\/blobs$/u.test(endpoint)) return ordinary;
  // The receiver's ordinary body deadline is 120s. Allow the actual compressed
  // payload 256 KiB/s, while keeping a shorter 110s ceiling and no POST retries.
  return Math.min(110000, ordinary + Math.ceil(wireBytes / (256 * 1024)) * 1000);
}
function artifactDownloadTimeoutMs(sizeBytes, ordinary) {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > protocol.MAX_BYTES)
    throw protocol.error('ARTIFACT_INVALID', 'Artifact exceeds its byte budget.');
  // importResult verifies the signed inventory before this bounded download.
  return Math.min(600000, ordinary + Math.ceil(sizeBytes / (256 * 1024)) * 1000);
}
function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason || abortFault());
    const stop = () => { clearTimeout(timer); reject(signal.reason || abortFault()); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}
async function boundedBytes(response, limit, onBytes) {
  const announced = Number(response.headers.get('content-length'));
  if (announced > limit) throw protocol.error('ARTIFACT_INVALID', 'Cloud response exceeds its byte budget.');
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw protocol.error('ARTIFACT_INVALID', 'Cloud response exceeds its byte budget.');
    chunks.push(Buffer.from(chunk));
    onBytes?.(size);
  }
  return Buffer.concat(chunks);
}
// 云编译主进程代理：确认当前源码、按内容上传、提交和跟踪任务，再验签下载并发布产物。
// 页面代次、项目身份和源码摘要共同约束结果，避免切换项目后复用错误固件。
class CloudBuildBroker {
  constructor(options = {}) {
    this.fetch = options.fetch || globalThis.fetch;
    this.getOwner = options.getOwner || (() => ({ generation: 1 }));
    this.querySource = options.querySource;
    this.getBlocklyLibraryInstallFailures = options.getBlocklyLibraryInstallFailures;
    this.getAppDataPath = options.getAppDataPath || (() => process.env.AILY_APPDATA_PATH);
    this.acquirePowerSaveBlocker = options.acquirePowerSaveBlocker;
    this.pollIntervalMs = options.pollIntervalMs || 3000;
    // 优先使用网关长轮询及时更新；不支持时，运行任务每秒查询、排队任务每三秒查询。
    // 显式间隔用于统一覆盖普通轮询频率。
    this.activePollIntervalMs = options.activePollIntervalMs ?? (options.pollIntervalMs ? undefined : 1000);
    this.initialPollIntervalMs = options.initialPollIntervalMs ?? (options.pollIntervalMs ? undefined : 0);
    this.statusWaitMs = options.statusWaitMs ?? 15000;
    this.requestTimeoutMs = options.requestTimeoutMs || 20000;
    this.cancelTimeoutMs = Math.max(1, Math.min(this.requestTimeoutMs, options.cancelTimeoutMs ?? 3000));
    this.healthTimeoutMs = options.healthTimeoutMs || 5000;
    this.getGatewaySettings = options.getGatewaySettings || deploymentSettings;
    this.getAuth = options.getAuth;
    this.deadlineMs = options.deadlineMs || 20 * 60 * 1000;
    this.artifactRetryDelayMs = options.artifactRetryDelayMs ?? 250;
    this.retention = options.retention || {};
    this.requests = new Map(); this.active = new Map(); this.artifactUsers = new Map(); this.catalogCapabilities = new Map();
    this.inactive = new Map();
    this.buildCatalogs = new Map();
  }
  async authorization(settings, signal, refresh) {
    const destination = gatewayUrl(settings.gatewayUrl);
    // 显式回环覆盖用于直连开发构建服务；选中的本地 Aily API 仍执行用户鉴权。
    const override = process.env.AILY_CLOUD_BUILD_GATEWAY_URL;
    const localBuilder = destination.local && override && gatewayUrl(override).url === destination.url
      && new URL(destination.url).origin !== new URL(gatewayUrl(process.env.AILY_API_SERVER || 'https://api.aily.pro').url).origin;
    if (destination.local && (!this.getAuth || localBuilder)) return { headers: {} };
    if (!this.getAuth) throw protocol.error('AUTH_TOKEN_MISSING', 'Sign in before using cloud compilation.');
    const auth = await this.getAuth(refresh || { operation: 'access-token' }, signal);
    signal?.throwIfAborted();
    if (auth?.ok !== true || auth.authenticated !== true || !auth.accessToken) {
      throw protocol.error(auth?.errorCode || 'AUTH_TOKEN_MISSING', auth?.message || 'Sign in before using cloud compilation.');
    }
    if (new URL(destination.url).origin !== new URL(gatewayUrl(auth.apiServer).url).origin) {
      throw protocol.error('GATEWAY_UNTRUSTED', 'Cloud compilation must use the signed-in account API server.');
    }
    // sub 只用于本机任务绑定；Token 真伪和权限仍由 Aily Gateway 验证。
    let userId;
    try {
      const subject = JSON.parse(Buffer.from(auth.accessToken.split('.')[1], 'base64url').toString('utf8')).sub;
      userId = (typeof subject === 'string' ? JSON.parse(subject) : subject)?.id;
    }
    catch { /* 无法取得主体时不能把任务绑定到可能滞后的用户快照。 */ }
    if (typeof userId !== 'string' || !userId) throw protocol.error('AUTH_TOKEN_INVALID', 'The host access token has no user identity.');
    userId = userId.toLowerCase();
    if (settings[AUTH_USER] && settings[AUTH_USER] !== userId) throw protocol.error('AUTH_ACCOUNT_CHANGED', 'The cloud build account changed.');
    settings[AUTH_USER] = userId;
    return { headers: { Authorization: `Bearer ${auth.accessToken}` }, generation: auth.generation };
  }
  async fetchAuthorized(settings, url, options) {
    const auth = await this.authorization(settings, options.signal);
    let response = await this.fetch(url, { ...options, headers: { ...options.headers, ...auth.headers } });
    if (response.status === 401 && this.getAuth && auth.headers.Authorization) {
      const refreshed = await this.authorization(settings, options.signal, { operation: 'refresh-access-token', rejectedGeneration: auth.generation });
      await response.body?.cancel?.();
      response = await this.fetch(url, { ...options, headers: { ...options.headers, ...refreshed.headers } });
    }
    return response;
  }
  async request(settings, endpoint, body, signal, bodyOptions = {}) {
    // 登录凭据只发送给当前账号的 API 网关；任务身份在刷新 Token 时保持不变。
    const destination = gatewayUrl(settings.gatewayUrl);
    const resolved = new URL(`${destination.url}${endpoint}`);
    if (resolved.origin !== new URL(destination.url).origin) throw protocol.error('GATEWAY_INVALID', 'Cloud URL escaped its gateway.');
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let payload = body === undefined ? undefined : JSON.stringify(body);
    const uncompressedBytes = payload === undefined ? 0 : Buffer.byteLength(payload);
    if (/^\/api\/v1\/build\/inputs(?:\/|$)/u.test(endpoint) && bodyOptions.gzip === true && payload !== undefined && uncompressedBytes >= 64 * 1024) {
      signal?.throwIfAborted();
      const compressed = await gzip(payload, { level: 1 });
      if (compressed.length < Buffer.byteLength(payload)) { payload = compressed; headers['Content-Encoding'] = 'gzip'; }
    }
    signal?.throwIfAborted();
    const ordinaryTimeout = Math.min(this.requestTimeoutMs, bodyOptions.timeoutMs || this.requestTimeoutMs);
    const timeout = AbortSignal.timeout(body === undefined ? ordinaryTimeout
      : inputBlobTimeoutMs(endpoint, Buffer.byteLength(payload), ordinaryTimeout));
    let response;
    try { response = await this.fetchAuthorized(settings, resolved, { method: body === undefined ? 'GET' : 'POST', headers,
      body: payload, credentials: 'omit', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      bodyOptions.onPayload?.({ transferredBytes: payload === undefined ? 0 : Buffer.byteLength(payload), uncompressedBytes }); }
    catch (error) {
      if (signal?.aborted) throw signal.reason || abortFault();
      if (timeout.aborted) throw protocol.error('GATEWAY_TIMEOUT', 'Gateway request timed out.');
      if (/^(?:AUTH_|HOST_)/u.test(error.code || '') || error.code === 'GATEWAY_UNTRUSTED') throw error;
      throw Object.assign(protocol.error('GATEWAY_UNREACHABLE', 'Could not connect to the cloud gateway.'), { cause: error });
    }
    let bytes;
    try { bytes = await boundedBytes(response, bodyOptions.maxResponseBytes || 192 * 1024 * 1024); }
    catch (error) {
      if (signal?.aborted) throw signal.reason || abortFault();
      if (timeout.aborted) throw protocol.error('GATEWAY_TIMEOUT', 'Gateway response timed out.');
      if (error.code === 'ARTIFACT_INVALID') throw error;
      throw Object.assign(protocol.error('GATEWAY_UNREACHABLE', 'Gateway response was interrupted.'), { cause: error });
    }
    bodyOptions.onResponseSize?.(bytes.length);
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); }
    catch { throw Object.assign(protocol.error(response.ok ? 'PROTOCOL_UNSUPPORTED' : 'GATEWAY_HTTP_ERROR',
      response.ok ? 'Gateway returned an invalid JSON response.' : `Gateway request failed (${response.status}).`), { httpStatus: response.status }); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw Object.assign(protocol.error('PROTOCOL_UNSUPPORTED', 'Gateway returned an invalid JSON object.'), { httpStatus: response.status });
    }
    if (!response.ok) throw Object.assign(protocol.error(value.error?.code || value.errorCode || value.code || 'GATEWAY_ERROR', value.error?.message || value.errorMessage || value.message || `Gateway request failed (${response.status}).`), { httpStatus: response.status });
    return value;
  }
  capabilities(settings, signal) { return this.request(settings, '/api/v1/build/capabilities', undefined, signal); }
  async boardSupport(settings, selector, signal, exact = false) {
    const { boardModule, boardVersion } = selector;
    if (typeof boardModule !== 'string' || boardModule.length > 256
        || !/^@[^/\\]+\/(?:board|coder)-[A-Za-z0-9_.-]+$/u.test(boardModule) || /[\x00-\x1f]/u.test(boardModule)
        || typeof boardVersion !== 'string' || !boardVersion || boardVersion.length > 256 || /[\x00-\x1f]/u.test(boardVersion)) {
      throw protocol.error('TARGET_UNSUPPORTED', 'Invalid board support selector.');
    }
    const query = new URLSearchParams({ boardModule, boardVersion });
    if (exact) query.set('boardDigest', selector.boardDigest);
    const support = await this.request(settings, `/api/v1/build/board-support?${query}`, undefined, signal,
      { maxResponseBytes: 1024 * 1024 });
    if (support.boardModule !== boardModule || support.boardVersion !== boardVersion
        || typeof support.supported !== 'boolean' || typeof support.available !== 'boolean') {
      throw protocol.error('PROTOCOL_UNSUPPORTED', 'Gateway returned an invalid board support response.');
    }
    return support;
  }
  assertBoardSupported(support) {
    const { boardModule, boardVersion } = support;
    // 离线时接口也会返回 supported:false；保留原因，避免误报为永久不支持。
    // supported:true 时仍由精确目标和队列处理容量，不能把忙碌误判为不支持。
    if (!support.supported) {
      const [code, message] = support.reason === 'not_enabled'
        ? ['CLOUD_BOARD_NOT_ENABLED', 'Cloud compilation is not enabled for this board version.']
        : support.reason === 'offline'
          ? ['CLOUD_BOARD_OFFLINE', 'The cloud compiler for this board is offline. Please try again later.']
          : ['CLOUD_BOARD_UNSUPPORTED', 'This board version does not support cloud compilation.'];
      throw protocol.error(code, `${message} (${boardModule}@${boardVersion})`);
    }
  }
  async uploadSnapshot(record, caps) {
    // 新协议先按库内容键和文件哈希协商，只上传缺失字节；旧网关仍支持完整快照。
    const snapshot = record.snapshot, metrics = record.inputMetrics;
    const gzipSupported = Array.isArray(caps.inputContentEncodings) && caps.inputContentEncodings.includes('gzip');
    const bodyOptions = { gzip: gzipSupported, onPayload: value => {
      metrics.transferredBytes += value.transferredBytes;
    } };
    const unique = new Map(snapshot.files.map(file => [file.sha256, file.sizeBytes]));
    metrics.rawBytes = snapshot.files.reduce((sum, file) => sum + file.sizeBytes, 0);
    metrics.uniqueBytes = [...unique.values()].reduce((sum, value) => sum + value, 0);
    metrics.fileCount = snapshot.files.length; metrics.blobCount = unique.size; metrics.libraryCount = snapshot.libraries.length;
    const supported = caps.inputTransport?.version === 2 && caps.inputTransport.manifestFirst === true
      && caps.inputTransport.libraryContentKey === 'sha256-relative-tree-v1';
    const advertisedChunkBytes = negotiatedInputChunkBytes(caps);
    const chunkBytes = supported ? advertisedChunkBytes : undefined;
    record.inputTransportVersion = supported ? 2 : 1;
    if (!supported) {
      const started = performance.now();
      try {
        const uploaded = await this.request(record.settings, '/api/v1/build/inputs', snapshot, record.controller.signal, bodyOptions);
        metrics.uploadedBytes += metrics.rawBytes; metrics.reusedBytes = 0;
        return uploaded;
      } finally { metrics.blobUploadMs += performance.now() - started; }
    }
    const prepareStarted = performance.now();
    const manifest = inputManifest.toManifest(snapshot, record.inputLimits);
    metrics.manifestPrepareMs += performance.now() - prepareStarted;
    const uploadedHashes = record.uploadedInputHashes ||= new Set();
    const validateIdentity = value => {
      if (!value || value.inputDigest !== snapshot.inputDigest) throw protocol.error('INPUT_DIGEST_MISMATCH', 'Gateway sealed different build inputs.');
      return value;
    };
    const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
    for (let repair = 0; ; repair++) {
      let resolved; const resolveStarted = performance.now();
      try { resolved = validateIdentity(await this.request(record.settings, '/api/v1/build/inputs/resolve', manifest, record.controller.signal, bodyOptions)); }
      finally { metrics.manifestResolveMs += performance.now() - resolveStarted; }
      if (!Array.isArray(resolved.missing)) throw protocol.error('PROTOCOL_UNSUPPORTED', 'Gateway returned an invalid missing-content inventory.');
      const files = inputManifest.blobRecords(snapshot, resolved.missing);
      metrics.libraryHits = Array.isArray(resolved.libraryHits) ? new Set(resolved.libraryHits.filter(hit => hit?.hit === true
        && manifest.libraryKeys.some(library => library.name === hit.name && library.root === hit.root && library.key === hit.key)).map(hit => hit.root)).size : 0;
      if (resolved.snapshotId !== null && resolved.snapshotId !== undefined) {
        if (!safeId(resolved.snapshotId) || files.length || resolved.uploadId !== null) throw protocol.error('PROTOCOL_UNSUPPORTED', 'Gateway returned an invalid sealed input reference.');
        metrics.reusedBytes = Math.max(0, metrics.rawBytes - [...uploadedHashes].reduce((sum, hash) => sum + unique.get(hash), 0));
        this.progress(record, { stage: 'uploading', progress: 100 });
        return resolved;
      }
      if (!safeId(resolved.uploadId) || !files.length) throw protocol.error('PROTOCOL_UNSUPPORTED', 'Gateway returned an invalid input upload session.');
      const batches = []; let batch = [], batchBytes = 0;
      const batchLimit = chunkBytes || 8 * 1024 * 1024;
      for (const file of files) {
        if (batch.length && batchBytes + file.sizeBytes > batchLimit) { batches.push(batch); batch = []; batchBytes = 0; }
        batch.push(file); batchBytes += file.sizeBytes;
        if (batchBytes >= batchLimit) { batches.push(batch); batch = []; batchBytes = 0; }
      }
      if (batch.length) batches.push(batch);
      const group = new AbortController(), signal = AbortSignal.any([record.controller.signal, group.signal]);
      const missingBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
      let cursor = 0, completedBytes = 0, completedFiles = 0, failure;
      const uploadStarted = performance.now();
      const worker = async () => {
        while (cursor < batches.length && !signal.aborted) {
          const selected = batches[cursor++];
          try {
            const endpoint = `/api/v1/build/inputs/uploads/${resolved.uploadId}/blobs`;
            if (chunkBytes && selected.length === 1 && selected[0].sizeBytes > chunkBytes) {
              const file = selected[0], bytes = decodeInputBlob(file);
              for (let offset = 0; offset < bytes.length;) {
                signal.throwIfAborted();
                const end = Math.min(offset + chunkBytes, bytes.length);
                const answer = validateIdentity(await this.request(record.settings, endpoint, { chunk: {
                  sha256: file.sha256, sizeBytes: file.sizeBytes, offset, dataBase64: bytes.subarray(offset, end).toString('base64')
                } }, signal, bodyOptions));
                if (!closedInputObject(answer, ['inputDigest', 'chunk'])
                    || !closedInputObject(answer.chunk, ['sha256', 'sizeBytes', 'nextOffset', 'complete'])
                    || answer.chunk.sha256 !== file.sha256 || answer.chunk.sizeBytes !== file.sizeBytes
                    || answer.chunk.nextOffset !== end || answer.chunk.complete !== (end === bytes.length)) {
                  throw protocol.error('PROTOCOL_UNSUPPORTED', 'Gateway acknowledged a different input chunk.');
                }
                offset = end;
              }
            } else {
              if (chunkBytes) for (const file of selected) decodeInputBlob(file);
              await this.request(record.settings, endpoint, { files: selected }, signal, bodyOptions);
            }
            for (const file of selected) { uploadedHashes.add(file.sha256); metrics.uploadedBytes += file.sizeBytes; completedBytes += file.sizeBytes; completedFiles++; }
            this.progress(record, { stage: 'uploading', progress: Math.floor(100 * (missingBytes ? completedBytes / missingBytes : completedFiles / files.length)) });
          } catch (error) { failure ||= error; group.abort(failure); }
        }
      };
      try { await Promise.allSettled(Array.from({ length: Math.min(2, batches.length) }, worker)); }
      finally { metrics.blobUploadMs += performance.now() - uploadStarted; }
      if (failure) throw failure;
      record.controller.signal.throwIfAborted();
      metrics.reusedBytes = Math.max(0, metrics.rawBytes - [...uploadedHashes].reduce((sum, hash) => sum + unique.get(hash), 0));
      const commitStarted = performance.now();
      try {
        const committed = validateIdentity(await this.request(record.settings, `/api/v1/build/inputs/uploads/${resolved.uploadId}/commit`, { inputDigest: snapshot.inputDigest }, record.controller.signal, bodyOptions));
        if (!safeId(committed.snapshotId)) throw protocol.error('PROTOCOL_UNSUPPORTED', 'Gateway returned an invalid sealed input reference.');
        return committed;
      } catch (error) {
        if (repair !== 0 || error.code !== 'INPUT_BLOBS_MISSING' || error.httpStatus !== 409 || record.controller.signal.aborted) throw error;
      } finally { metrics.commitMs += performance.now() - commitStarted; }
    }
  }
  async configuration() {
    // 网关地址和签名公钥来自应用部署，设置页面不能自行指定服务器。
    const configured = await this.getGatewaySettings();
    if (typeof configured?.gatewayUrl !== 'string' || !configured.gatewayUrl.trim()) {
      throw protocol.error('GATEWAY_INVALID', 'Cloud gateway deployment is not configured.');
    }
    return { gatewayUrl: gatewayUrl(configured.gatewayUrl).url,
      publicKey: typeof configured.publicKey === 'string' ? configured.publicKey.trim() : undefined };
  }
  async health() {
    const settings = await this.configuration();
    const capabilities = await this.request(settings, '/api/v1/build/capabilities', undefined, undefined,
      { timeoutMs: this.healthTimeoutMs, maxResponseBytes: 64 * 1024 });
    const publicKey = trustedGateway(settings, capabilities);
    if (capabilities.schemaVersion !== 1 || capabilities.signatureAlgorithm !== 'Ed25519') {
      throw protocol.error('PROTOCOL_UNSUPPORTED', 'Gateway cloud build schema or signature algorithm is unsupported.');
    }
    // 网关可连接且签名身份可信即可启用，节点忙碌或离线不等于网关故障。
    return { healthy: true, settings: { gatewayUrl: settings.gatewayUrl, publicKey: publicKey.trim() } };
  }
  targets(settings, signal, profileDigest, selector = {}, owner) {
    if (profileDigest !== undefined && (typeof profileDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(profileDigest))) throw protocol.error('TARGET_UNSUPPORTED', 'Invalid target profile digest.');
    const params = new URLSearchParams();
    if (profileDigest !== undefined) params.set('profileDigest', profileDigest);
    const boardKeys = ['boardModule', 'boardVersion', 'boardDigest'];
    const selected = boardKeys.filter(key => selector[key] !== undefined);
    if (selected.length && selected.length !== boardKeys.length) throw protocol.error('TARGET_UNSUPPORTED', 'Board target selectors must include module, version and content digest.');
    for (const key of ['boardModule', 'boardVersion', 'boardDigest']) if (selector[key] !== undefined) {
      const value = selector[key];
      if (typeof value !== 'string' || !value || value.length > 256 || /[\x00-\x1f]/u.test(value)
          || (key === 'boardDigest' && !/^[a-f0-9]{64}$/u.test(value))
          || (key === 'boardModule' && !/^@[^/\\]+\/(?:board|coder)-[A-Za-z0-9_.-]+$/u.test(value))) throw protocol.error('TARGET_UNSUPPORTED', 'Invalid board target selector.');
      params.set(key, value);
    }
    const query = params.size ? `?${params}` : '';
    if (!Object.keys(selector).some(key => ['boardModule', 'boardVersion', 'boardDigest'].includes(key) && selector[key] !== undefined)) {
      return this.request(settings, '/api/v1/build/targets' + query, undefined, signal);
    }
    return (async () => {
      const forBuild = !!owner && selector.forBuild === true && profileDigest === undefined;
      const checkSupport = async () => this.assertBoardSupported(await this.boardSupport(settings, selector, signal));
      if (!forBuild) await checkSupport();
      // 旧网关可能拒绝未知筛选参数，先协商能力，再选择服务端或本地筛选。
      const key = gatewayUrl(settings.gatewayUrl).url;
      let cached = this.catalogCapabilities.get(key);
      if (!cached || cached.expiresAt <= Date.now()) {
        const promise = this.capabilities(settings);
        cached = { promise, expiresAt: Date.now() + 30000 }; this.catalogCapabilities.set(key, cached);
        promise.catch(() => { if (this.catalogCapabilities.get(key) === cached) this.catalogCapabilities.delete(key); });
        while (this.catalogCapabilities.size > 16) this.catalogCapabilities.delete(this.catalogCapabilities.keys().next().value);
      }
      const caps = await cached.promise;
      signal?.throwIfAborted();
      // The priority-idle gateway publishes only board-authorized profiles. Its exact
      // compile match already proves module support. Keep detailed reasons on a miss.
      const supportsExactAdmission = forBuild && caps.targetLookupByBoard === true
        && caps.targetSelection?.version === 1 && caps.targetSelection.policy === 'priority-idle-v1';
      if (forBuild && !supportsExactAdmission) await checkSupport();
      const ownerCurrent = () => owner && owner.isCurrent?.() !== false
        && this.getOwner(owner.sender)?.generation === owner.generation && !owner.sender.isDestroyed?.();
      const known = this.lastBoardCatalog;
      const action = selector.compileAction === 'analysis' ? 'analysis' : 'compile';
      let checkedExactSupport = false;
      if (supportsExactAdmission && action === 'compile'
          && known && known.sender === owner.sender && known.generation === owner.generation && known.publicKey === caps.publicKey) {
        if (this.getAuth) await this.authorization(settings, signal);
        if (known.scope === buildCatalogScope(settings, selector) && ownerCurrent()) {
          const support = await this.boardSupport(settings, selector, signal, true);
          checkedExactSupport = true;
          if (support.boardDigest === selector.boardDigest) {
            if (!support.supported && support.reason === 'identity_mismatch') {
              throw protocol.error('CLOUD_TARGET_UNAVAILABLE', 'No cloud compiler matches the installed board contents.');
            }
            this.assertBoardSupported(support);
            const profiles = profilesFromBoardSupport(support, selector.boardDigest, known.byDigest);
            if (profiles && ownerCurrent()) {
              return this.issueBuildCatalog(owner, known.scope, { ...known.catalog, profiles }, action, caps.publicKey);
            }
          }
        }
      }
      const endpoint = caps.targetLookupByBoard === true ? '/api/v1/build/targets' + query
        : '/api/v1/build/targets' + (profileDigest ? `?profileDigest=${profileDigest}` : '');
      let responseSize;
      const catalog = await this.request(settings, endpoint, undefined, signal,
        owner ? { onResponseSize: size => { responseSize = size; } } : undefined);
      if (!Array.isArray(catalog.profiles)) throw protocol.error('PROTOCOL_UNSUPPORTED', 'Gateway returned an invalid target catalog.');
      const result = { ...catalog, profiles: catalog.profiles.filter(profile => boardKeys.every(key => profile[key] === selector[key])) };
      delete result.catalogTicket;
      const hasCompiler = result.profiles.some(profile => targetProfileDigest(profile)
        && profile.runner === 'aily-builder' && profile.capabilities?.compile === true && profile.metadata?.fixture !== true);
      if (supportsExactAdmission && !hasCompiler && !checkedExactSupport) await checkSupport();
      if (!profileDigest && hasCompiler && responseSize <= 4 * 1024 * 1024 && ownerCurrent()) {
        const scope = buildCatalogScope(settings, selector);
        this.lastBoardCatalog = { sender: owner.sender, generation: owner.generation, scope, publicKey: caps.publicKey, catalog: result,
          byDigest: new Map(result.profiles.map(profile => [targetProfileDigest(profile), profile]).filter(([digest]) => digest)) };
        if (forBuild) return this.issueBuildCatalog(owner, scope, result, action, caps.publicKey);
      }
      return result;
    })();
  }
  issueBuildCatalog(owner, scope, catalog, action, publicKey) {
    const ticket = crypto.randomUUID(), ttl = 30000;
    if (this.buildCatalogs.size >= 4) this.discardBuildCatalog(this.buildCatalogs.keys().next().value);
    const timer = setTimeout(() => this.discardBuildCatalog(ticket), ttl);
    timer.unref?.();
    this.buildCatalogs.set(ticket, { sender: owner.sender, generation: owner.generation, scope, action, publicKey,
      expiresAt: Date.now() + ttl, timer, profiles: catalog.profiles });
    return { ...catalog, catalogTicket: ticket };
  }
  discardBuildCatalog(ticket) {
    clearTimeout(this.buildCatalogs.get(ticket)?.timer);
    this.buildCatalogs.delete(ticket);
  }
  consumeBuildCatalog(ticket, record, board, action = 'compile') {
    const saved = this.buildCatalogs.get(ticket);
    if (!saved || saved.sender !== record.sender || saved.generation !== record.generation) return;
    this.discardBuildCatalog(ticket);
    if (saved.expiresAt > Date.now() && saved.action === action && saved.scope === buildCatalogScope(record.settings, board)) {
      return { profiles: saved.profiles, publicKey: saved.publicKey };
    }
  }
  owner(sender) {
    const owner = this.getOwner(sender);
    if (!owner || sender?.isDestroyed?.()) throw protocol.error('BUILD_OWNER_EXPIRED', 'The current application owner is unavailable.');
    return owner;
  }
  async assertCurrent(record, config = record.config, workspace = record.config.sourceCapture?.workspace) {
    // 编译前后及烧录前复核页面、编辑器和实际文件，源码变化时禁止发布或复用旧产物。
    if (Number.isFinite(record.startedAt) && Date.now() - record.startedAt >= this.deadlineMs && !record.controller.signal.aborted) {
      record.controller.abort(protocol.error('BUILD_TIMEOUT', 'Cloud task exceeded its client deadline.'));
    }
    if (record.controller.signal.aborted) throw record.controller.signal.reason || abortFault();
    const owner = this.owner(record.sender);
    if (owner.generation !== record.generation || (this.requests.get(record.requestId) !== record && this.active.get(record.root) !== record)) throw protocol.error('BUILD_OWNER_EXPIRED', 'Build owner changed.');
    if (record.settings && this.getAuth) await this.authorization(record.settings, record.controller.signal);
    if (config.sourceCapture) confirmBuildSource(config);
    if (this.querySource) {
      const answer = await this.querySource(record.root, record.controller.signal);
      const source = answer?.source;
      if (answer?.ok !== true || !source) {
        throw staleSource(answer?.sourceReason || 'workspace', answer?.message || 'The active editor source is unavailable.');
      }
      if (fs.realpathSync(source.projectPath) !== record.root || (record.activationId && source.activationId !== record.activationId)) {
        throw staleSource('project', 'The active project changed during the cloud build.');
      }
      if (source.boardModule !== record.config.boardModule) throw staleSource('inputs', 'The active board changed during the cloud build.');
      if (record.reactivating && (!source.activationId || source.mode !== config.sourceCapture?.mode)) {
        throw staleSource('project', 'Cloud firmware requires the current editor activation.');
      }
      if (source.mode === 'coder' && source.saved !== true) {
        throw protocol.error('BUILD_SOURCE_STALE', 'The Coder editor is unavailable or has unsaved changes.');
      }
      const captured = workspace;
      if (captured) {
        const live = source.workspace;
        if (live?.scope !== captured.scope) throw staleSource('workspace', 'Blockly workspace source is unavailable.');
        if (live.pageId !== captured.pageId) throw staleSource('page', 'Active Blockly page changed.');
        if (live.runtimeRevision !== captured.runtimeRevision) throw staleSource('generator', 'Blockly generator changed.');
        if (live.documentSha256 !== captured.documentSha256 || live.revision !== captured.revision) {
          throw staleSource('blocks', 'Blockly source changed after code capture.');
        }
      }
      record.activationId ||= source.activationId;
    }
    if (record.snapshot) {
      const identityStarted = performance.now();
      let identity;
      try { identity = ciResources.overlaySnapshot(captureIdentity(config, record.profile, {
        getBlocklyLibraryInstallFailures: this.getBlocklyLibraryInstallFailures,
      }), record.ciPreparation, { identityOnly: true, limits: record.inputLimits }); }
      finally { if (record.inputMetrics) record.inputMetrics.identityMs += performance.now() - identityStarted; }
      if (identity.inputDigest !== record.snapshot.inputDigest) throw staleSource('inputs', 'Project source, libraries, macros or board options changed.');
    }
    if (Number.isFinite(record.startedAt) && Date.now() - record.startedAt >= this.deadlineMs && !record.controller.signal.aborted) {
      record.controller.abort(protocol.error('BUILD_TIMEOUT', 'Cloud task exceeded its client deadline.'));
    }
    if (record.controller.signal.aborted) throw record.controller.signal.reason || abortFault();
    if (this.owner(record.sender).generation !== record.generation
        || (this.requests.get(record.requestId) !== record && this.active.get(record.root) !== record)) throw protocol.error('BUILD_OWNER_EXPIRED', 'Build owner changed during source verification.');
  }
  progress(record, event) {
    if (!record.controller.signal.aborted && this.requests.get(record.requestId) === record) record.onProgress?.({ requestId: record.requestId, jobId: record.jobId,
      ...event });
  }
  completeCIToolPreparation(sender, input) {
    const record = this.requests.get(input.requestId), pending = record?.ciToolPreparation;
    if (!record || record.sender !== sender || !pending || pending.nonce !== input.nonce) return false;
    if (this.owner(sender).generation !== record.generation) return false;
    pending.settle(input.error ? protocol.error('CI_RESOURCE_PREPARATION_FAILED', String(input.error).slice(0, 4096)) : undefined);
    return true;
  }
  async ensureCITool(record) {
    const requirements = ciResources.requirements(record.config, this.getAppDataPath(), { linkedNumberPlayback: true });
    if (!requirements.some(tool => !tool.installed)) return;
    await new Promise((resolve, reject) => {
      const nonce = crypto.randomUUID(), signal = record.controller.signal;
      const finish = error => {
        signal.removeEventListener('abort', abort);
        if (record.ciToolPreparation?.nonce === nonce) delete record.ciToolPreparation;
        if (error) reject(error); else resolve();
      };
      const abort = () => finish(signal.reason || abortFault());
      record.ciToolPreparation = { nonce, settle: finish };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      else this.progress(record, { stage: 'ci-tools-required', nonce, requirements });
    });
    await this.assertCurrent(record);
    if (ciResources.requirements(record.config, this.getAppDataPath(), { linkedNumberPlayback: true }).some(tool => !tool.installed)) {
      throw protocol.error('CI_RESOURCE_PREPARATION_FAILED', 'The exact CI resource tool was not installed.');
    }
  }
  async run(sender, input, onProgress) {
    supportedRequest(input);
    const owner = this.owner(sender);
    // 请求 ID 由页面持有并用于取消；主进程不能生成页面不知道、销毁时也无法取消的备用 ID。
    const requestId = input.requestId;
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(requestId) || this.requests.has(requestId)) throw protocol.error('BUILD_BUSY', 'Cloud build request is invalid or already running.');
    const root = fs.realpathSync(input.config?.currentProjectPath);
    if (usesIsolatedArtifacts(input.config) && input.config.sourceCapture?.mode !== 'blockly') {
      throw protocol.error('INVALID_INPUT', 'Isolated cloud compilation requires a captured Blockly build.');
    }
    if ([...this.requests.values()].some(item => item.root === root)) throw protocol.error('BUILD_BUSY', 'This project already has a cloud task.');
    const record = { requestId, buildRequestId: input.buildRequestId || requestId, root, sender, generation: owner.generation, config: input.config,
      settings: { ...(input.settings || {}) }, controller: new AbortController(), logsController: new AbortController(), onProgress, startedAt: Date.now(),
      logComplete: false, logHistoryComplete: true,
      inputMetrics: { captureMs: 0, identityMs: 0, encodingMs: 0, encodedFiles: 0,
        manifestPrepareMs: 0, manifestResolveMs: 0, blobUploadMs: 0, commitMs: 0,
        rawBytes: 0, uniqueBytes: 0, transferredBytes: 0, uploadedBytes: 0, reusedBytes: 0, libraryHits: 0 } };
    const capturedBuildSnapshot = () => {
      const snapshot = buildSnapshotReceipt(record.config.sourceCapture, record.buildRequestId,
        record.snapshot?.inputDigest, record.config.savedBuildComparison, record.sourceAbiHash);
      return snapshot ? { buildSnapshot: snapshot } : {};
    };
    // Keep the previous directory alive while checking this request, but revoke
    // its upload authority immediately. Only fresh inputs and a live target can
    // restore it; a failed/cancelled request must not retain the old authority.
    const previous = this.active.get(root);
    const releasePrevious = previous ? this.protectArtifact(previous) : undefined;
    this.inactive.delete(root);
    this.requests.set(requestId, record); this.active.delete(root);
    const deadline = setTimeout(() => record.controller.abort(protocol.error('BUILD_TIMEOUT', 'Cloud task exceeded its client deadline.')), this.deadlineMs);
    deadline.unref?.();
    let releasePowerSaveBlocker;
    try {
      // 每个任务只持有自己申请的防休眠释放函数，不影响其他任务。
      try { releasePowerSaveBlocker = this.acquirePowerSaveBlocker?.(); }
      catch { /* 防休眠不可用时仍允许编译。 */ }
      this.progress(record, { stage: 'preparing', progress: 0 });
      await this.assertCurrent(record);
      const boardRoot = path.join(root, 'node_modules', record.config.boardModule);
      const boardPackage = JSON.parse(fs.readFileSync(path.join(boardRoot, 'package.json'), 'utf8'));
      const identity = protocol.boardDigest(boardPackage, JSON.parse(fs.readFileSync(path.join(boardRoot, 'board.json'), 'utf8')));
      const requiresCICapability = (input.action || 'compile') === 'compile' && ciResources.requiresPreparedCapability(boardPackage);
      const discovery = new AbortController(), discoverySignal = AbortSignal.any([record.controller.signal, discovery.signal]);
      let caps, catalog;
      try {
        const board = { boardModule: record.config.boardModule, boardVersion: boardPackage.version, boardDigest: identity };
        const handoff = this.consumeBuildCatalog(input.catalogTicket, record, board, input.action || 'compile');
        [caps, catalog] = await Promise.all([this.capabilities(record.settings, discoverySignal),
          handoff ?? this.targets(record.settings, discoverySignal, undefined, board)]);
        record.publicKey = trustedGateway(record.settings, caps);
        if (handoff && handoff.publicKey !== caps.publicKey) catalog = await this.targets(record.settings, discoverySignal, undefined, board);
      } catch (error) { discovery.abort(error); throw error; }
      // Respect a stricter advertised budget; older gateways retain their 128 MiB input default.
      const advertisedLimits = protocol.inputLimits(caps.limits === undefined ? { maxInputBytes: protocol.MAX_BYTES } : caps.limits);
      const largeInputs = caps.inputTransport?.version === 2 && caps.inputTransport.manifestFirst === true
        && caps.inputTransport.libraryContentKey === 'sha256-relative-tree-v1' && caps.inputTransport.binaryBlobs === true;
      record.inputLimits = { ...advertisedLimits,
        maxInputBytes: Math.min(advertisedLimits.maxInputBytes, largeInputs ? protocol.MAX_INPUT_BYTES : protocol.MAX_BYTES) };
      record.uploadPlan = negotiatedUploadPlan(caps, input.action || 'compile');
      record.profile = catalog.profiles?.find(profile => (profile.digest || profile.profileDigest) === input.profileDigest
        && profile.boardModule === record.config.boardModule && profile.boardVersion === boardPackage.version && profile.boardDigest === identity && profile.runner === 'aily-builder'
        && profile.metadata?.fixture !== true && (input.action === 'analysis' || profile.capabilities?.compile === true)
        && (!requiresCICapability || profile.capabilities?.ciPreparedResourcesV1 === true));
      if (!record.profile) throw protocol.error('TARGET_UNSUPPORTED', 'No matching verified Arduino compiler node is available.');
      if (input.action === 'analysis' && record.profile.capabilities?.analysis !== true) throw protocol.error('PROTOCOL_UNSUPPORTED', 'This compiler profile does not support cloud preprocessing yet.');
      record.targetCandidates = targetSelectionCandidates(caps, catalog, record.profile, input.action || 'compile');
      if (requiresCICapability && record.targetCandidates) record.targetCandidates = new Map(
        [...record.targetCandidates].filter(([, profile]) => profile.capabilities?.ciPreparedResourcesV1 === true));
      this.progress(record, { stage: 'capturing', progress: 0 });
      const captureStarted = performance.now();
      const sourceCandidates = record.targetCandidates && new Map([...record.targetCandidates]
        .filter(([, profile]) => profile.capabilities?.projectSketchSourcesV1 === true));
      const sourceProfile = [...(sourceCandidates?.values() || [])].find(
        profile => !record.uploadPlan || profile.capabilities.localSdkUpload === true);
      let captured;
      try { captured = captureSnapshot(record.config, record.profile, { limits: record.inputLimits,
        projectSketchSources: record.profile.capabilities?.projectSketchSourcesV1 === true || !!sourceProfile,
        onLegacySketchSources: () => this.progress(record, { stage: 'capturing', stream: 'stdout',
          log: '[WARN] 当前云节点未声明支持工程源码目录，已沿用原有编译方式。若缺少头文件或链接失败，可改用本地编译。' }),
        getBlocklyLibraryInstallFailures: this.getBlocklyLibraryInstallFailures, onEncode: metrics => {
        record.inputMetrics.encodingMs += metrics.durationMs; record.inputMetrics.encodedFiles++;
      } }); }
      finally { record.inputMetrics.captureMs += performance.now() - captureStarted; }
      // Only negotiated interchangeable targets may replace the selected
      // profile. Legacy snapshots keep their full scheduling pool.
      if (sourceCandidates?.size && captured.files.some(file => file.path === SKETCH_SOURCES_INPUT)) {
        record.targetCandidates = sourceCandidates;
        record.profile = sourceProfile || record.profile;
      }
      record.sourceAbiHash = captureCloudBuildAbi(record.root);
      if ((input.action || 'compile') === 'compile') {
        record.ciPreparation = await ciResources.prepare(record.config, captured, record.profile, {
          appDataPath: this.getAppDataPath(), signal: record.controller.signal, limits: record.inputLimits,
          assertCurrent: () => this.assertCurrent(record),
          onOutput: (log, stream) => this.progress(record, { stage: 'preparing', log, stream }),
        });
        if (record.ciPreparation && record.targetCandidates) record.targetCandidates = new Map(
          [...record.targetCandidates].filter(([, profile]) => profile.capabilities?.ciPreparedResourcesV1 === true));
      }
      record.snapshot = ciResources.overlaySnapshot(captured, record.ciPreparation, { limits: record.inputLimits });
      await this.assertCurrent(record);
      ciAttempt: for (let ciPass = 0; ciPass < 2; ciPass++) {
      if (previous) {
        const reused = await this.reuseCompletedResult(record, previous, input.action || 'compile');
        if (reused) return { ...reused, ...capturedBuildSnapshot(), logComplete: record.logHistoryComplete };
        await this.assertCurrent(record);
      }
      record.logComplete = false;
      this.progress(record, { stage: 'uploading', progress: 0 });
      const uploaded = await this.uploadSnapshot(record, caps);
      if (uploaded.inputDigest !== record.snapshot.inputDigest) throw protocol.error('INPUT_DIGEST_MISMATCH', 'Gateway sealed different build inputs.');
      record.postBody = { requestId: record.submissionRequestId || requestId, snapshotId: uploaded.snapshotId, profileDigest: record.profile.digest || record.profile.profileDigest,
        action: input.action || 'compile', clientInputMetrics: clientInputMetrics(record.inputMetrics),
        ...(record.uploadPlan ? { uploadPlan: record.uploadPlan } : {}),
        ...(record.targetCandidates ? { targetSelection: 'priority-idle-v1', candidateProfileDigests: [...record.targetCandidates.keys()] } : {}) };
      let created;
      for (let repair = 0; ; repair++) {
        record.posted = true;
        try {
          created = await this.request(record.settings, '/api/v1/build/jobs', record.postBody, record.controller.signal);
          break;
        }
        catch (error) {
          if (error.code !== 'INPUT_BLOBS_MISSING' || error.httpStatus !== 409 || record.inputTransportVersion !== 2) throw error;
          // 入队前确认缺少输入并未创建任务；补传失败时，取消逻辑不能反而重放出新任务。
          record.posted = false;
          if (repair !== 0 || record.controller.signal.aborted) throw error;
          await this.assertCurrent(record);
          const replenished = await this.uploadSnapshot(record, caps);
          if (replenished.snapshotId !== record.postBody.snapshotId) throw protocol.error('INPUT_DIGEST_MISMATCH', 'Gateway changed an idempotent input identity.');
        }
      }
      acceptCreatedJob(record, created);
      record.snapshot = { inputDigest: record.snapshot.inputDigest, boardDigest: record.snapshot.boardDigest, boardVersion: record.snapshot.boardVersion };
      this.progress(record, { stage: 'queued', progress: 0 });
      let lastSeq = 0;
      let logRequest;
      let logDeadline = Infinity;
      const pullLogs = advertisedLastSeq => {
        if (logRequest) return logRequest;
        if (Number.isSafeInteger(advertisedLastSeq) && advertisedLastSeq >= 0 && advertisedLastSeq <= lastSeq) return;
        // Optional log I/O must not exhaust the compilation/publication budget
        // and turn an already-known terminal result into a build timeout.
        const timeoutMs = Math.floor(Math.min(this.requestTimeoutMs, logDeadline - Date.now(),
          record.startedAt + this.deadlineMs - Date.now() - this.requestTimeoutMs));
        if (timeoutMs <= 0) return Promise.resolve(false);
        // 运行期间异步读取，不阻塞状态刷新；所有已知终态均补齐尾页。
        logRequest = this.request(record.settings, `/api/v1/build/jobs/${record.jobId}/logs?afterSeq=${lastSeq}`, undefined,
          AbortSignal.any([record.controller.signal, record.logsController.signal, AbortSignal.timeout(timeoutMs)])).then(logs => {
          if (record.controller.signal.aborted || record.logsController.signal.aborted) return false;
          const entries = logs.logs || logs.entries || [];
          if (!Array.isArray(entries)) return false;
          for (const line of [...entries].sort((a, b) => a.seq - b.seq)) {
            if (!Number.isSafeInteger(line.seq) || line.seq < 0) return false;
            if (line.seq > lastSeq) {
              this.progress(record, { log: line.message || line.text || line.data?.message || '', stream: line.stream || line.data?.stream || 'stdout' });
              lastSeq = line.seq;
            }
          }
          return true;
        }).catch(() => false) // 日志失败不改变编译终态或签名产物的可信性。
          .finally(() => { logRequest = undefined; });
        return logRequest;
      };
      const drainLogs = async terminalSeq => {
        // A running poll may have read an older snapshot. Wait for it, then
        // request the remaining cursor afresh; empty/error pages stop the drain.
        logDeadline = Math.min(Date.now() + this.requestTimeoutMs,
          record.startedAt + this.deadlineMs - this.requestTimeoutMs);
        if (logRequest) await logRequest;
        const known = Number.isSafeInteger(terminalSeq) && terminalSeq >= 0;
        while (!record.controller.signal.aborted && (!known || lastSeq < terminalSeq)) {
          const before = lastSeq;
          if (await pullLogs(terminalSeq) === false || lastSeq <= before) return false;
        }
        return !record.controller.signal.aborted && known && lastSeq >= terminalSeq;
      };
      const waitBudget = caps.statusWait?.version === 1 && Number.isSafeInteger(caps.statusWait.maxWaitMs)
        ? Math.min(Math.max(0, this.statusWaitMs), caps.statusWait.maxWaitMs, this.requestTimeoutMs - 2000) : 0;
      let statusWaiting = waitBudget > 0, observedVersion, observedSeq;
      let delay = this.initialPollIntervalMs ?? this.pollIntervalMs;
      for (;;) {
        if (delay > 0) await wait(delay, record.controller.signal);
        record.controller.signal.throwIfAborted();
        if (this.owner(record.sender).generation !== record.generation) throw protocol.error('BUILD_OWNER_EXPIRED', 'Build owner changed.');
        if (Date.now() - record.startedAt > this.deadlineMs) throw protocol.error('BUILD_TIMEOUT', 'Cloud task exceeded its client deadline.');
        let status;
        const canWait = statusWaiting && Number.isSafeInteger(observedVersion) && observedVersion >= 1
          && Number.isSafeInteger(observedSeq) && observedSeq >= 0;
        const cursor = canWait ? `?afterVersion=${observedVersion}&afterSeq=${observedSeq}&waitMs=${waitBudget}` : '';
        const statusStarted = performance.now();
        try {
          status = await this.request(record.settings, `/api/v1/build/jobs/${record.jobId}${cursor}`, undefined, record.controller.signal);
          record.lastStatusServerFailure = undefined;
          const unchanged = status.stateVersion === observedVersion && status.lastSeq === observedSeq;
          // 代理忽略等待参数或网关等待容量不足时，退回普通轮询，防止高频空转。
          if (canWait && unchanged && performance.now() - statusStarted < waitBudget / 2) statusWaiting = false;
          observedVersion = status.stateVersion; observedSeq = status.lastSeq;
          delay = statusWaiting && Number.isSafeInteger(observedVersion) && Number.isSafeInteger(observedSeq)
            ? Math.max(0, 150 - (performance.now() - statusStarted))
            : ['preparing', 'resources', 'analyzing', 'compiling', 'finalizing'].includes(status.stage || status.status)
            ? this.activePollIntervalMs ?? this.pollIntervalMs : this.pollIntervalMs;
        }
        catch (error) {
          if (canWait && !record.controller.signal.aborted && [400, 404, 405, 429, 501].includes(error.httpStatus)) {
            statusWaiting = false; delay = this.activePollIntervalMs ?? this.pollIntervalMs; continue;
          }
          if (record.controller.signal.aborted || (error.httpStatus && error.httpStatus < 500 && error.httpStatus !== 429)) throw error;
          record.lastStatusServerFailure = error.httpStatus >= 500 && error.httpStatus < 600 ? error : undefined;
          delay = Math.min(Math.max(delay, this.pollIntervalMs) * 2, 60000); this.progress(record, { stage: 'reconnecting' }); continue;
        }
        record.attempt = status.attempt;
        record.remoteTerminal = status.jobId === record.jobId && terminalJobStates.has(status.status);
        this.progress(record, { stage: status.stage || status.status, progress: status.progress ?? status.stageProgress ?? 0, status: status.status, attempt: status.attempt });
        pullLogs(status.lastSeq);
        if (['succeeded', 'failed', 'timed_out'].includes(status.status)) {
          record.logHistoryComplete = await drainLogs(status.lastSeq) && record.logHistoryComplete;
          record.logComplete = record.logHistoryComplete;
        }
        if (['failed', 'cancelled', 'timed_out'].includes(status.status)) {
          if (status.status === 'failed' && status.error?.code === 'CI_RESOURCES_REQUIRED' && ciPass === 0
              && !record.ciPreparation && (input.action || 'compile') === 'compile'
              && record.profile.capabilities?.ciPreparedResourcesV1 === true) {
            await this.assertCurrent(record);
            await this.ensureCITool(record);
            const raw = captureSnapshot(record.config, record.profile, { limits: record.inputLimits,
              getBlocklyLibraryInstallFailures: this.getBlocklyLibraryInstallFailures });
            const prepared = await ciResources.prepare(record.config, raw, record.profile, {
              appDataPath: this.getAppDataPath(), signal: record.controller.signal, limits: record.inputLimits,
              linkedNumberPlayback: true, assertCurrent: () => this.assertCurrent(record),
              onOutput: (log, stream) => this.progress(record, { stage: 'preparing', log, stream }),
            });
            if (!prepared) throw protocol.error('CI_RESOURCE_UNSUPPORTED', 'The linked CI resource request does not match this source and SDK.');
            record.ciPreparation = prepared;
            record.snapshot = ciResources.overlaySnapshot(raw, prepared, { limits: record.inputLimits });
            await this.assertCurrent(record);
            this.progress(record, { stage: 'preparing', previousJobId: record.jobId });
            record.previousCIJobId = record.jobId;
            record.jobId = undefined; record.posted = false; record.postBody = undefined; record.remoteTerminal = false;
            record.selectedProfileDigest = undefined;
            record.submissionRequestId = 'ci-' + crypto.randomUUID();
            if (record.targetCandidates) record.targetCandidates = new Map([...record.targetCandidates]
              .filter(([, profile]) => profile.capabilities?.ciPreparedResourcesV1 === true));
            continue ciAttempt;
          }
          throw protocol.error(status.error?.code || 'COMPILE_ERROR', status.error?.message || 'Cloud compilation failed.');
        }
        if (status.status === 'succeeded') break;
      }
      await this.assertCurrent(record);
      this.progress(record, { stage: 'downloading', progress: 0 });
      const result = await this.fetchCompletedResult(record);
      await this.importResult(record, result);
      this.progress(record, { stage: 'complete', progress: 100 });
      return { success: true, state: 'done', text: 'Cloud compilation complete.', jobId: record.jobId, inputDigest: record.snapshot.inputDigest,
        artifactPath: this.active.get(root)?.directory, buildSource: record.buildSource, ...capturedBuildSnapshot(), logComplete: record.logComplete };
      }
    } catch (error) {
      if (error.cleanupConfirmed === false) record.cleanupBlocked = true;
      const stopped = await this.cancelRemote(record).catch(() => undefined);
      let failure = error.cleanupConfirmed === false ? error
        : record.controller.signal.aborted ? record.controller.signal.reason || abortFault() : error;
      if (failure.code === 'BUILD_TIMEOUT' && record.lastStatusServerFailure) failure = record.lastStatusServerFailure;
      // A successful cancel HTTP response may only say "cancelling". Keep that
      // distinct from a confirmed terminal job when the renderer considers a fallback.
      const remoteCleanupConfirmed = !record.posted || record.remoteTerminal
        || (stopped?.jobId === record.jobId && terminalJobStates.has(stopped?.status));
      throw Object.assign(failure, capturedBuildSnapshot(), { logComplete: !record.controller.signal.aborted && record.logComplete,
        ...(remoteCleanupConfirmed ? {} : { remoteCleanupConfirmed: false }) });
    } finally {
      clearTimeout(deadline);
      try { if (typeof releasePowerSaveBlocker === 'function') releasePowerSaveBlocker(); }
      catch { /* 防休眠清理异常不能覆盖编译结果或原始错误。 */ }
      record.logsController.abort();
      if (this.requests.get(requestId) === record && !record.cleanupBlocked) this.requests.delete(requestId);
      releasePrevious?.();
      this.collectArtifacts(root, undefined, usesIsolatedArtifacts(record.config));
    }
  }
  async fetchCompletedResult(record) {
    // A lost result GET must not discard a successful task. Retry only its
    // transport, retaining source/owner/deadline checks and signed import below.
    for (let attempt = 0; ; attempt++) {
      await this.assertCurrent(record);
      let result;
      try {
        result = await this.request(record.settings, `/api/v1/build/jobs/${record.jobId}/result`, undefined, record.controller.signal);
      } catch (error) {
        if (record.controller.signal.aborted || attempt >= 2 || error.httpStatus !== undefined
            || !['GATEWAY_UNREACHABLE', 'GATEWAY_TIMEOUT'].includes(error.code)) throw error;
        await wait(this.artifactRetryDelayMs * 2 ** attempt, record.controller.signal);
        continue;
      }
      await this.assertCurrent(record);
      return result;
    }
  }
  async reuseCompletedResult(record, previous, action) {
    if (action !== 'compile' || !previous || previous.sender !== record.sender
        || previous.generation !== record.generation || previous.controller.signal.aborted
        || previous.activationId !== record.activationId
        || previous.settings?.[AUTH_USER] !== record.settings[AUTH_USER]
        || previous.gatewayUrl !== gatewayUrl(record.settings.gatewayUrl).url
        || previous.publicKey.trim() !== record.publicKey.trim()
        || previous.manifest.action !== action
        || usesIsolatedArtifacts(previous.config) !== usesIsolatedArtifacts(record.config)
        || previous.uploadPlan !== record.uploadPlan || !matchesUploadPlan(record.uploadPlan, previous.manifest)
        || previous.manifest.profileDigest !== (record.profile.digest || record.profile.profileDigest)
        || previous.snapshot.inputDigest !== record.snapshot.inputDigest) return null;
    let lease;
    try {
      lease = this.acquireArtifactLease(previous);
      if (fs.realpathSync(previous.directory) !== previous.directory || fs.lstatSync(previous.directory).isSymbolicLink()) return null;
      await this.assertCurrent(record); lease.assertOwned();
      if (!verifyArtifactFiles(previous)) return null;
      // No awaits after the byte checks: only the freshly checked request can
      // regain upload authority. A disk-only receipt never grants permission.
      lease.assertOwned();
      record.buildSource = publishCloudBuildSource(record, previous.directory, previous.manifest.jobId);
    } catch { return null; } // Missing/corrupt/unavailable output falls back to a real build.
    finally { lease?.release(); }
    this.active.set(record.root, { ...previous, requestId: record.requestId, config: retainedBuildConfig(record.config), settings: record.settings,
      activationId: record.activationId, controller: new AbortController(), profile: record.profile,
      ciPreparation: record.ciPreparation, inputLimits: record.inputLimits, uploadWorkspace: undefined });
    this.progress(record, { stage: 'complete', progress: 100, reused: true });
    // This is the original completed job, not a newly executed cloud task.
    return { success: true, state: 'done', reused: true, text: 'Reused verified cloud build result.',
      jobId: previous.manifest.jobId, inputDigest: record.snapshot.inputDigest, artifactPath: previous.directory,
      buildSource: record.buildSource };
  }
  async cancelRemote(record) {
    if (!record.jobId && !record.posted) return;
    if (!record.cancelPromise) record.cancelPromise = (async () => {
      // 提交结果不明确时，使用同一请求 ID 幂等找回任务再取消；整个过程共享有限等待预算。
      const controller = new AbortController();
      let stop;
      const aborted = new Promise((resolve, reject) => {
        stop = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', stop, { once: true });
      });
      const timer = setTimeout(() => controller.abort(protocol.error('GATEWAY_TIMEOUT', 'Remote cancellation timed out.')), this.cancelTimeoutMs);
      const cleanup = (async () => {
        if (!record.jobId && record.posted && record.postBody) {
          const created = await this.request(record.settings, '/api/v1/build/jobs', record.postBody, controller.signal);
          try { acceptCreatedJob(record, created); }
          catch (error) {
            if (record.jobId) await this.request(record.settings, `/api/v1/build/jobs/${record.jobId}/cancel`, {}, controller.signal);
            throw error;
          }
        }
        if (record.jobId) return this.request(record.settings, `/api/v1/build/jobs/${record.jobId}/cancel`, {}, controller.signal);
      })();
      try { return await Promise.race([cleanup, aborted]); }
      finally { clearTimeout(timer); controller.signal.removeEventListener('abort', stop); }
    })();
    return record.cancelPromise;
  }
  async cancel(sender, requestId, { discardCompletedArtifact = false } = {}) {
    // 手动转本地可能与云结果发布同时到达。只撤销原请求发布的烧录权限。
    const generation = discardCompletedArtifact ? this.owner(sender).generation : undefined;
    let discarded = false;
    if (generation !== undefined) {
      const sameOwner = item => item.sender === sender && item.generation === generation;
      for (const records of [this.active, this.inactive]) {
        const artifact = [...records.values()].find(item => item.requestId === requestId && sameOwner(item));
        if (!artifact) continue;
        artifact.controller.abort(abortFault());
        records.delete(artifact.root);
        this.collectArtifacts(artifact.root, undefined, usesIsolatedArtifacts(artifact.config));
        discarded = true;
      }
      for (const pending of this.requests.values()) {
        if (pending.reactivating === requestId && sameOwner(pending)) {
          pending.controller.abort(abortFault());
          discarded = true;
        }
      }
    }
    const record = this.requests.get(requestId);
    if (!record || record.sender !== sender || (discardCompletedArtifact && record.generation !== generation)) return discarded;
    record.controller.abort(abortFault());
    await this.cancelRemote(record).catch(() => {});
    return true;
  }
  async importResult(record, result) {
    const manifest = result.manifest;
    protocol.verifyManifest(manifest, result.signature, record.publicKey);
    if (manifest.kind !== 'aily-cloud-build-result' || manifest.schemaVersion !== 1 || manifest.jobId !== record.jobId
        || manifest.inputDigest !== record.snapshot.inputDigest || manifest.profileDigest !== (record.profile.digest || record.profile.profileDigest)
        || manifest.boardDigest !== record.snapshot.boardDigest || manifest.boardModule !== record.config.boardModule
        || manifest.boardVersion !== record.snapshot.boardVersion || manifest.action !== record.postBody.action || manifest.runner !== 'aily-builder'
        || !Number.isSafeInteger(manifest.attempt) || manifest.attempt < 1 || manifest.attempt !== record.attempt
        || manifest.fixture === true || !Array.isArray(manifest.artifacts) || !manifest.artifacts.length || manifest.artifacts.length > 128) {
      throw protocol.error('ARTIFACT_INVALID', 'Cloud result does not match this build request.');
    }
    if (!matchesUploadPlan(record.uploadPlan, manifest)) {
      throw protocol.error('ARTIFACT_INVALID', 'Cloud upload plan differs from the negotiated build request.');
    }
    if (record.uploadPlan === 'cloud-upload-v1') validateCloudRecipePlan(manifest.flashPlan,manifest.artifacts,{profileDigest:manifest.profileDigest,fqbn:record.profile.fqbn});
    // 下载前核验完整签名清单及引用，禁止冲突路径、额外文件和跨来源下载。
    if (!Array.isArray(result.artifacts) || result.artifacts.length !== manifest.artifacts.length) throw protocol.error('ARTIFACT_INVALID', 'Invalid artifact download inventory.');
    const references = new Map();
    for (const downloadable of result.artifacts) {
      if (!downloadable || typeof downloadable.artifactId !== 'string' || references.has(downloadable.artifactId)) throw protocol.error('ARTIFACT_INVALID', 'Duplicate or missing artifact download reference.');
      references.set(downloadable.artifactId, downloadable);
    }
    const seen = new Set(), ids = new Set(); let total = 0;
    const base = gatewayUrl(record.settings.gatewayUrl).url;
    const downloads = manifest.artifacts.map(artifact => {
      protocol.validateRelativePath(artifact?.path);
      const normalized = artifact.path.toLowerCase();
      if (seen.has(normalized) || ['aily-cloud-result.json', 'aily-cloud-import.json'].includes(normalized.split('/')[0])
          || typeof artifact.artifactId !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/u.test(artifact.artifactId) || ids.has(artifact.artifactId)
          || typeof artifact.role !== 'string' || !artifact.role.length || artifact.role.length > 256 || /[\x00-\x1f]/u.test(artifact.role)
          || !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 0 || (artifact.sizeBytes === 0 && artifact.role !== 'upload-resource') || (total += artifact.sizeBytes) > protocol.MAX_BYTES
          || !/^[a-f0-9]{64}$/u.test(artifact.sha256)) throw protocol.error('ARTIFACT_INVALID', 'Invalid cloud artifact inventory.');
      seen.add(normalized); ids.add(artifact.artifactId);
      const downloadable = references.get(artifact.artifactId);
      if (!downloadable || downloadable.path !== artifact.path || downloadable.sizeBytes !== artifact.sizeBytes
          || downloadable.sha256 !== artifact.sha256 || typeof downloadable.downloadUrl !== 'string') throw protocol.error('ARTIFACT_INVALID', 'Artifact download reference is missing or mismatched.');
      let url;
      try { url = new URL(downloadable.downloadUrl, base); } catch { throw protocol.error('ARTIFACT_INVALID', 'Invalid artifact download URL.'); }
      if (url.origin !== new URL(base).origin || url.username || url.password || !url.pathname.startsWith('/api/v1/build/artifacts/')) throw protocol.error('ARTIFACT_INVALID', 'Unapproved artifact download origin.');
      return { artifact, url };
    });
    for (const filename of seen) {
      const parts = filename.split('/'); parts.pop();
      while (parts.length) {
        if (seen.has(parts.join('/'))) throw protocol.error('ARTIFACT_INVALID', 'Artifact file paths overlap.');
        parts.pop();
      }
    }
    const isolated = usesIsolatedArtifacts(record.config);
    const workspaceRoot = cloudArtifactWorkspace(record.root, { isolated, create: true });
    const temporary = path.join(workspaceRoot, '.temp');
    fs.mkdirSync(temporary, { recursive: true });
    if (fs.realpathSync(temporary) !== temporary || fs.lstatSync(temporary).isSymbolicLink()) throw protocol.error('UNSAFE_PATH', 'Cloud import temporary directory is linked.');
    const staging = path.join(temporary, `cloud-import-${crypto.randomUUID()}`);
    fs.mkdirSync(staging);
    fs.writeFileSync(path.join(staging, 'aily-cloud-import.json'), JSON.stringify({ schemaVersion: 1, kind: 'aily-cloud-owned-directory', pid: process.pid }), { flag: 'wx' });
    record.staging = staging;
    let published;
    try {
      const group = new AbortController();
      const receivedByArtifact = new Map(); let receivedTotal = 0, lastPercent = -1, lastPublishedAt = 0;
      const downloadProgress = (artifact, bytes) => {
        const previous = receivedByArtifact.get(artifact.artifactId) || 0;
        // 重试收到的相同字节不能重复累计下载进度。
        const received = Math.max(previous, Math.min(bytes, artifact.sizeBytes));
        receivedByArtifact.set(artifact.artifactId, received); receivedTotal += received - previous;
        const percent = Math.floor(receivedTotal * 100 / total), now = Date.now();
        if (percent !== lastPercent && (lastPercent < 0 || percent === 100 || now - lastPublishedAt >= 100)) {
          lastPercent = percent; lastPublishedAt = now;
          this.progress(record, { stage: 'downloading', progress: percent });
        }
      };
      let cursor = 0, downloadFailure;
      const worker = async () => {
        while (cursor < downloads.length && !group.signal.aborted) {
          const { artifact, url } = downloads[cursor++];
          try {
            const bytes = await this.downloadArtifact(record, artifact, url, group.signal,
              received => downloadProgress(artifact, received));
            const filename = path.join(staging, ...artifact.path.split('/'));
            fs.mkdirSync(path.dirname(filename), { recursive: true }); fs.writeFileSync(filename, bytes, { flag: 'wx' });
          } catch (error) {
            downloadFailure ||= error;
            group.abort(downloadFailure);
            throw error;
          }
        }
      };
      // 等待所有并行下载结束后才能清理暂存区或发布文件，避免取消后的写入竞态。
      await Promise.allSettled(Array.from({ length: Math.min(4, downloads.length) }, worker));
      if (downloadFailure) throw downloadFailure;
      await this.assertCurrent(record);
      this.progress(record, { stage: 'verifying', progress: 100 });
      const lease = acquireBuildWorkspace(cloudArtifactWorkspace(record.root, { isolated }), 'publish');
      try {
        await this.assertCurrent(record); lease.assertOwned();
        const directory = path.join(workspaceRoot, '.build', 'cloud');
        fs.mkdirSync(directory, { recursive: true });
        if (fs.lstatSync(directory).isSymbolicLink() || fs.realpathSync(directory) !== directory) throw protocol.error('UNSAFE_PATH', 'Cloud artifact directory is linked.');
        published = path.join(directory, `${record.jobId}-${crypto.randomUUID()}`);
        fs.writeFileSync(path.join(staging, 'aily-cloud-result.json'), JSON.stringify({ manifest, signature: result.signature }));
        fs.renameSync(staging, published);
        record.buildSource = publishCloudBuildSource(record, published);
        // 已验证产物的复用和烧录权限只保存在当前进程内，不额外写入无读取方的磁盘指针。
        const config = retainedBuildConfig(record.config);
        this.active.set(record.root, { root: record.root, requestId: record.requestId,
          sender: record.sender, generation: record.generation, activationId: record.activationId,
          config, settings: record.settings, controller: new AbortController(), profile: record.profile, publicKey: record.publicKey,
          uploadPlan: record.uploadPlan, ciPreparation: record.ciPreparation, inputLimits: record.inputLimits,
          gatewayUrl: gatewayUrl(record.settings.gatewayUrl).url,
          snapshot: { inputDigest: record.snapshot.inputDigest, boardDigest: record.snapshot.boardDigest, boardVersion: record.snapshot.boardVersion },
          directory: published, manifest, signature: result.signature });
        this.trimCompletedRecords();
        this.collectArtifacts(record.root, lease, isolated);
      } finally { lease.release(); }
    } catch (error) { if (published) { try { removeOwnedDirectory(workspaceRoot, published); } catch { /* 不确定归属的路径保留现场。 */ } } throw error; }
    finally {
      try { if (fs.existsSync(staging)) removeOwnedDirectory(workspaceRoot, staging); } catch { /* 暂存路径被替换时不能跟随链接清理。 */ }
      delete record.staging;
    }
  }
  async downloadArtifact(record, artifact, url, groupSignal, onBytes) {
    const shared = AbortSignal.any([record.controller.signal, groupSignal]);
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(artifactDownloadTimeoutMs(artifact.sizeBytes, this.requestTimeoutMs)), signal = AbortSignal.any([shared, timeout]);
      try {
        signal.throwIfAborted();
        const response = await this.fetchAuthorized(record.settings, url, { credentials: 'omit', redirect: 'error', signal });
        if (!response.ok) throw Object.assign(protocol.error('ARTIFACT_DOWNLOAD_FAILED', 'Artifact download failed.'), { httpStatus: response.status });
        const bytes = await boundedBytes(response, artifact.sizeBytes, onBytes);
        signal.throwIfAborted();
        if (bytes.length !== artifact.sizeBytes || protocol.sha256(bytes) !== artifact.sha256) throw protocol.error('ARTIFACT_INVALID', 'Artifact bytes failed integrity verification.');
        return bytes;
      } catch (error) {
        if (shared.aborted) throw shared.reason || abortFault();
        const transient = timeout.aborted || error instanceof TypeError || ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_SOCKET'].includes(error.code)
          || error.httpStatus === 408 || error.httpStatus === 429 || error.httpStatus >= 500;
        if (!transient || attempt >= 2) throw error;
        await wait(this.artifactRetryDelayMs * 2 ** attempt, shared);
      }
    }
  }
  protectArtifact(record) {
    this.artifactUsers.set(record.directory, (this.artifactUsers.get(record.directory) || 0) + 1);
    let released = false;
    return () => {
      if (released) return; released = true;
      const count = this.artifactUsers.get(record.directory) - 1;
      if (count) this.artifactUsers.set(record.directory, count); else this.artifactUsers.delete(record.directory);
      this.collectArtifacts(record.root, undefined, usesIsolatedArtifacts(record.config));
    };
  }
  acquireArtifactLease(record) {
    const workspace = cloudArtifactWorkspace(record.root, { isolated: usesIsolatedArtifacts(record.config) });
    return acquireBuildWorkspace(workspace, 'verify');
  }
  collectArtifacts(root, lease, isolated) {
    const protectedDirectories = [...this.active.values()].filter(item => item.root === root).map(item => item.directory);
    for (const item of this.requests.values()) if (item.root === root && item.staging) protectedDirectories.push(item.staging);
    protectedDirectories.push(...this.artifactUsers.keys());
    const layouts = isolated === undefined ? [false, true] : [isolated];
    return layouts.flatMap(useIsolated => {
      try {
        const workspace = cloudArtifactWorkspace(root, { isolated: useIsolated });
        return collectCloudArtifacts(workspace, { protectedDirectories, retention: this.retention, lease });
      } catch { return []; } // 工作区忙碌或路径归属不明确时延后清理。
    });
  }
  trimCompletedRecords(records = this.active) {
    let bytes = [...records.values()].reduce((sum, item) => sum + retainedBuildBytes(item.config), 0);
    const newestRoot = [...records.keys()].at(-1);
    for (const [root, record] of records) {
      if (records.size <= 1 || (records.size <= 16 && bytes <= 32 * 1024 * 1024)) break;
      if (root === newestRoot || this.artifactUsers.has(record.directory)) continue;
      record.controller.abort(abortFault()); records.delete(root); bytes -= retainedBuildBytes(record.config);
      this.collectArtifacts(root, undefined, usesIsolatedArtifacts(record.config));
    }
  }
  hasArtifact(sender, projectPath) {
    const owner = this.owner(sender);
    const record = this.active.get(fs.realpathSync(projectPath));
    // A lookup hint only. Every consumer still verifies identity, inputs, signature and bytes.
    return record?.sender === sender && record.generation === owner.generation
      && record.manifest.action === 'compile' && !record.controller.signal.aborted;
  }
  hasUploadCandidate(sender, projectPath) {
    if (this.hasArtifact(sender, projectPath)) return true;
    const record = this.inactive.get(fs.realpathSync(projectPath));
    return record?.sender === sender && record.generation === this.owner(sender).generation;
  }
  async artifactPath(sender, projectPath, config) {
    this.owner(sender);
    const root = fs.realpathSync(projectPath), record = this.active.get(root);
    if (!record || record.sender !== sender) return null;
    // Only a verified record bound to this activation can authorize an upload.
    return this.checkedArtifactPath(record, config, record.uploadWorkspace);
  }
  async checkedArtifactPath(record, config, workspace) {
    await this.assertCurrent(record, config, workspace);
    if (fs.realpathSync(record.directory) !== record.directory || fs.lstatSync(record.directory).isSymbolicLink()) throw protocol.error('UNSAFE_PATH', 'Active artifact directory changed.');
    return record.directory;
  }
  async verifyUploadArtifact(record, config, workspace) {
    const capabilities = await this.capabilities(record.settings, record.controller.signal);
    if (trustedGateway(record.settings, capabilities).trim() !== record.publicKey.trim()
        || negotiatedUploadPlan(capabilities, record.manifest.action) !== record.uploadPlan
        || !matchesUploadPlan(record.uploadPlan, record.manifest)) return false;
    await this.checkedArtifactPath(record, config, workspace);
    return verifyArtifactFiles(record);
  }
  async reusable(sender, config, profileDigest, forUpload = false) {
    const root = fs.realpathSync(config.currentProjectPath), record = this.active.get(root);
    const candidate = record ?? (forUpload ? this.inactive.get(root) : undefined);
    if (!candidate || candidate.sender !== sender || candidate.manifest.action !== 'compile'
        || config.code !== candidate.config.code || config.boardModule !== candidate.config.boardModule
        || usesIsolatedArtifacts(config) !== usesIsolatedArtifacts(candidate.config)
        || (profileDigest !== undefined && profileDigest !== candidate.manifest.profileDigest)) return false;
    const original = candidate.config.sourceCapture?.workspace;
    const workspace = config === candidate.config ? candidate.uploadWorkspace ?? original : config.sourceCapture?.workspace;
    if (!sameBlocklyDocument(workspace, original)) return false;
    // A backend refresh can replace the generator with an equivalent runtime.
    // Verify the new live stamp and the complete build input before using it.
    if (!this.querySource && original && (workspace.revision !== original.revision
        || workspace.runtimeRevision !== original.runtimeRevision)) return false;
    if (!record) return this.reactivateUploadArtifact(candidate, config, workspace);
    try {
      if (!await this.verifyUploadArtifact(record, config, workspace)) return false;
      if (this.active.get(root) !== record) return false;
      if (workspace) record.uploadWorkspace = { ...workspace };
      return true;
    } catch (error) {
      if (forUpload && error.sourceReason === 'project') return this.reactivateUploadArtifact(record, config, workspace);
      return false;
    }
  }
  async reactivateUploadArtifact(candidate, config, workspace) {
    const { root, sender, generation } = candidate;
    if (!this.querySource || !config.sourceCapture?.mode || config.sourceCapture.mode !== candidate.config.sourceCapture?.mode
      || this.owner(sender).generation !== generation || [...this.requests.values()].some(request => request.root === root)) return false;
    const currentCandidate = () => this.active.get(root) ?? this.inactive.get(root);
    if (currentCandidate() !== candidate) return false;
    const requestId = crypto.randomUUID();
    const record = { ...candidate, requestId, config: retainedBuildConfig(config), activationId: undefined,
      controller: new AbortController(), uploadWorkspace: workspace, reactivating: candidate.requestId };
    this.requests.set(requestId, record);
    let lease;
    try {
      // Revalidate using the current deployment and the original signed-in account.
      const settings = await this.configuration();
      if (settings.gatewayUrl !== candidate.gatewayUrl) return false;
      record.settings = { ...settings, [AUTH_USER]: candidate.settings[AUTH_USER] };
      lease = this.acquireArtifactLease(record);
      if (!await this.verifyUploadArtifact(record, record.config, workspace)) return false;
      lease.assertOwned();
      if (record.controller.signal.aborted || !record.activationId || currentCandidate() !== candidate) return false;
      record.requestId = candidate.requestId;
      delete record.reactivating;
      candidate.controller.abort(abortFault());
      this.inactive.delete(root);
      this.active.delete(root);
      this.active.set(root, record);
      this.trimCompletedRecords();
      return true;
    } catch { return false; }
    finally {
      this.requests.delete(requestId);
      lease?.release();
    }
  }
  async artifactUploadInfo(sender, projectPath, portType) {
    this.owner(sender);
    const root = fs.realpathSync(projectPath), record = this.active.get(root);
    if (!record || record.sender !== sender || !await this.reusable(sender, record.config) || this.active.get(root) !== record) {
      throw protocol.error('BUILD_SOURCE_STALE', 'Cloud artifact is not current.');
    }
    if (record.manifest.flashPlan?.protocol === 'cloud-recipe') return cloudUploadRequirements(record, { portType });
    const info = getArtifactUploadInfo(record);
    const boardRoot = path.join(root, 'node_modules', ...record.manifest.boardModule.split('/'));
    const boardPackage = JSON.parse(fs.readFileSync(path.join(boardRoot, 'package.json'), 'utf8'));
    const board = JSON.parse(fs.readFileSync(path.join(boardRoot, 'board.json'), 'utf8'));
    if (protocol.boardDigest(boardPackage, board) !== record.manifest.boardDigest) {
      throw protocol.error('BUILD_SOURCE_STALE', 'Cloud artifact board dependencies changed.');
    }
    // Npm 包版本与实际工具目录版本可能不同（如 avrdude 6.3.0 / 6.3.0-arduino17）。
    // 仅从签名 boardDigest 绑定的板卡包提取精确安装版本，不猜测或使用目标缓存。
    const packageName = { avrdude: '@aily-project/tool-avrdude', esptool_py: '@aily-project/tool-esptool_py' }[info.toolId];
    const packageVersion = boardPackage.boardDependencies?.[packageName];
    if (typeof packageVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/u.test(packageVersion)) {
      throw protocol.error('UPLOAD_UNSUPPORTED', 'Cloud firmware board package does not pin its local uploader package. Compile the project again.');
    }
    // 只暴露已验签产物使用的固定工具身份；不向渲染层传递命令、路径或完整清单。
    return { ...info, packageVersion };
  }
  async withCurrentArtifact(sender, projectPath, consume) {
    const owner = this.owner(sender), root = fs.realpathSync(projectPath), record = this.active.get(root);
    if (!record || record.sender !== sender || record.generation !== owner.generation) {
      throw protocol.error('BUILD_SOURCE_STALE', 'Cloud artifact is not current.');
    }
    // 统一在任务层持有产物和工作区租约，控制器不读取或修改内部活动记录。
    const workspaceLease = this.acquireArtifactLease(record);
    let releaseArtifact;
    try {
      releaseArtifact = this.protectArtifact(record);
      if (!await this.reusable(sender, record.config)) throw protocol.error('BUILD_SOURCE_STALE', 'Cloud artifact is not current.');
      const workspace = record.uploadWorkspace;
      // consume launches the native uploader; a verify lease is not read-only here.
      workspaceLease.markDelegated();
      return await consume(record, () => this.assertCurrent(record, record.config, workspace));
    } finally {
      try { workspaceLease.release(); } finally { releaseArtifact?.(); }
    }
  }
  async acquireCurrentArtifact(sender, projectPath) {
    const owner = this.owner(sender), root = fs.realpathSync(projectPath), record = this.active.get(root);
    if (!record || record.sender !== sender || record.generation !== owner.generation) throw protocol.error('BUILD_SOURCE_STALE', 'Cloud artifact is not current.');
    const workspaceLease = this.acquireArtifactLease(record);
    let releaseArtifact;
    try {
      releaseArtifact = this.protectArtifact(record);
      if (!await this.reusable(sender, record.config)) throw protocol.error('BUILD_SOURCE_STALE', 'Cloud artifact is not current.');
      const workspace = record.uploadWorkspace;
      const identity = ciResources.overlaySnapshot(captureIdentity(record.config, record.profile, {
        getBlocklyLibraryInstallFailures: this.getBlocklyLibraryInstallFailures,
      }), record.ciPreparation, { identityOnly: true, limits: record.inputLimits });
      let released = false;
      return { record, identity, assertCurrent: () => this.assertCurrent(record, record.config, workspace), markDelegated: () => workspaceLease.markDelegated(), release: () => {
        if (released) return; released = true;
        try { workspaceLease.release(); } finally { releaseArtifact?.(); }
      } };
    } catch (error) {
      try { workspaceLease.release(); } finally { releaseArtifact?.(); }
      throw error;
    }
  }
  invalidate(projectPath, sender, preserveCompleted = false) {
    try {
      const root = fs.realpathSync(projectPath), generation = sender ? this.owner(sender).generation : undefined;
      const matches = record => record.root === root && (!sender || (record.sender === sender && record.generation === generation));
      const active = this.active.get(root);
      const inactive = this.inactive.get(root);
      if (!preserveCompleted && inactive && matches(inactive)) this.inactive.delete(root);
      if (active && matches(active)) {
        active.controller.abort(abortFault()); this.active.delete(root);
        if (preserveCompleted && active.manifest.action === 'compile' && !this.requests.has(active.requestId)) {
          // Navigation revokes the live grant. Keep only same-window, verified history as a candidate.
          this.inactive.delete(root); this.inactive.set(root, active);
          this.trimCompletedRecords(this.inactive);
        }
      }
      for (const record of this.requests.values()) if (matches(record)) {
        record.controller.abort(abortFault()); if (!record.cleanupBlocked) this.requests.delete(record.requestId); void this.cancelRemote(record).catch(() => {});
      }
      this.collectArtifacts(root);
    } catch { /* 项目已不存在或页面已失效，无需继续撤销。 */ }
  }
  invalidateOwner(sender, generation) {
    if (this.lastBoardCatalog?.sender === sender && this.lastBoardCatalog.generation === generation) this.lastBoardCatalog = undefined;
    for (const [ticket, saved] of this.buildCatalogs) {
      if (saved.sender === sender && saved.generation === generation) this.discardBuildCatalog(ticket);
    }
    const roots = new Set(), cancelled = [];
    for (const [root, record] of this.inactive) if (record.sender === sender && record.generation === generation) this.inactive.delete(root);
    for (const [root, record] of this.active) if (record.sender === sender && record.generation === generation) {
      roots.add(root); record.controller.abort(protocol.error('BUILD_OWNER_EXPIRED', 'Build owner changed.')); this.active.delete(root);
    }
    for (const record of this.requests.values()) if (record.sender === sender && record.generation === generation) {
      roots.add(record.root); record.controller.abort(protocol.error('BUILD_OWNER_EXPIRED', 'Build owner changed.'));
      if (!record.cleanupBlocked) this.requests.delete(record.requestId); cancelled.push(this.cancelRemote(record));
    }
    for (const root of roots) this.collectArtifacts(root);
    return Promise.allSettled(cancelled);
  }
  invalidateAll({ keepCompleted = false } = {}) {
    this.lastBoardCatalog = undefined;
    if (!keepCompleted) this.inactive.clear();
    for (const ticket of this.buildCatalogs.keys()) this.discardBuildCatalog(ticket);
    const roots = new Set([...this.requests.values()].map(record => record.root)), cancelled = [];
    for (const [root, record] of this.active) {
      // Results published by a still-pending request have not cleared its final checks yet.
      if (keepCompleted && !roots.has(root)) continue;
      record.controller.abort(abortFault()); this.active.delete(root); roots.add(root);
    }
    for (const record of this.requests.values()) {
      record.controller.abort(abortFault()); if (!record.cleanupBlocked) this.requests.delete(record.requestId); cancelled.push(this.cancelRemote(record));
    }
    for (const root of roots) this.collectArtifacts(root);
    return Promise.allSettled(cancelled);
  }
}
module.exports = { CloudBuildBroker, inputBlobTimeoutMs, artifactDownloadTimeoutMs };
