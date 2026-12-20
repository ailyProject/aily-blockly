const { createHash, randomUUID } = require('node:crypto');
const {
    AILY_HOST_AUTH_CHANNEL,
    normalizeAilyHostAuthResult,
    parseAilyHostAuthRequest,
} = require('./aily-host-auth-process-bridge');

// The main process owns pending requests; renderer refresh cannot own their lifetime.
class AilyHostAuthRelay {
    constructor({ sendToRenderer, sendToProcess, readAccessToken, timeoutMs = 15000, maxPending = 128,
        reportFailure = event => console.warn('[DAILY_HOST_AUTH_FAILURE]', event) }) {
        this.sendToRenderer = sendToRenderer;
        this.sendToProcess = sendToProcess;
        this.readAccessToken = readAccessToken;
        this.timeoutMs = timeoutMs;
        this.maxPending = maxPending;
        this.reportFailure = reportFailure;
        this.pending = new Map();
        this.ready = false;
        this.closed = false;
    }

    // Only the signed-in main frame can establish this binding. Keep no
    // bearer token in the relay, and never reuse a previous renderer's grant.
    setAccount(accountId) {
        if (!this.readAccessToken || this.closed) return;
        const id = typeof accountId === 'string' && accountId ? accountId : undefined;
        if (id !== this.account?.id || !id) {
            this.invalidateBinding();
            this.account = id ? { id } : undefined;
        }
        if (!id || !this.ready || this.warm || this.binding) return;
        const relayId = randomUUID();
        this.warm = { relayId, timer: setTimeout(() => { this.warm = undefined; }, this.timeoutMs) };
        try { this.sendToRenderer({ relayId, operation: 'access-token' }); }
        catch { this.invalidateBinding(); }
    }

    invalidateBinding() {
        clearTimeout(this.warm?.timer);
        this.warm = this.binding = undefined;
    }

    bind(result) {
        const lease = normalizeAilyHostAuthResult(result);
        if (!this.account || !this.ready || !lease.ok || !lease.authenticated || !lease.accessToken
            || !lease.apiServer || !Number.isSafeInteger(lease.generation) || lease.accountId !== this.account.id) return;
        this.invalidateBinding();
        this.binding = { accountId: lease.accountId, apiServer: lease.apiServer, generation: lease.generation,
            digest: createHash('sha256').update(lease.accessToken).digest('hex') };
    }

    async readBoundToken(request, relayId, binding) {
        // Use the same locked store as AuthService.getToken2 on every read.
        // Never consume the refresh token or continue across an account change.
        let token;
        try { token = (await this.readAccessToken())?.trim(); } catch { /* normal renderer path below */ }
        if (this.pending.get(relayId) !== request) return;
        if (!this.ready || binding !== this.binding || request.account !== this.account) {
            this.complete(relayId, { ok: false, errorCode: 'HOST_AUTH_UNAVAILABLE' });
            return;
        }
        if (!token || createHash('sha256').update(token).digest('hex') !== binding.digest) {
            this.invalidateBinding();
            this.deliver(request);
            return;
        }
        const { accountId, apiServer, generation } = binding;
        this.complete(relayId, { ok: true, authenticated: true, accessToken: token, accountId, apiServer, generation });
    }

    reply(request, result) {
        const normalized = normalizeAilyHostAuthResult(result);
        const evidence = { operation: request.operation, correlationId: request.correlationId,
            durationMs: Math.max(0, Math.round(performance.now() - request.startedAt)) };
        if (!normalized.ok) {
            Object.assign(normalized, evidence);
            if (normalized.errorCode !== 'AUTH_SIGNED_OUT') this.reportFailure({
                code: normalized.errorCode, phase: normalized.phase, ...evidence,
            });
        }
        const failedDelivery = () => this.reportFailure({
            code: 'HOST_AUTH_PROCESS_UNAVAILABLE', phase: 'process-ipc', ...evidence,
        });
        try { void Promise.resolve(this.sendToProcess(request.streamId, {
            channel: AILY_HOST_AUTH_CHANNEL, type: 'response', requestId: request.requestId,
            result: normalized,
        })).catch(failedDelivery); }
        catch { failedDelivery(); }
    }

    handle(toolId, streamId, message) {
        const parsed = parseAilyHostAuthRequest(toolId, message);
        if (!parsed.handled) return false;
        const correlationId = randomUUID();
        const request = { ...parsed, toolId, streamId, relayId: correlationId, correlationId, startedAt: performance.now() };
        if (!parsed.valid) {
            this.reply(request, parsed.result);
            return true;
        }
        if (this.closed || (!this.ready && parsed.operation !== 'access-token')) {
            this.reply(request, { ok: false, errorCode: 'HOST_AUTH_UNAVAILABLE' });
            return true;
        }
        while (this.pending.size >= this.maxPending) {
            this.complete(this.pending.keys().next().value, { ok: false, errorCode: 'HOST_AUTH_BUSY' });
        }
        request.timer = setTimeout(() => this.complete(request.relayId, {
            ok: false, errorCode: 'HOST_AUTH_TIMEOUT', message: 'The host authentication request timed out',
        }), this.timeoutMs);
        this.pending.set(request.relayId, request);
        if (parsed.operation !== 'access-token') {
            this.invalidateBinding();
            // Do not allow an older, in-flight lease read to undo a sign-out
            // or re-establish the rejected credential during refresh.
            if (this.account) this.account = { id: this.account.id };
        }
        if (this.ready && toolId === 'aily-chat' && parsed.operation === 'access-token' && this.binding) {
            request.account = this.account;
            void this.readBoundToken(request, request.relayId, this.binding);
        } else if (this.ready) this.deliver(request);
        return true;
    }

    deliver(request) {
        request.account = this.account;
        try {
            this.sendToRenderer({ relayId: request.relayId, operation: request.operation,
                ...(request.rejectedGeneration !== undefined ? { rejectedGeneration: request.rejectedGeneration } : {}),
            });
        } catch {
            this.complete(request.relayId, { ok: false, errorCode: 'HOST_AUTH_UNAVAILABLE' });
        }
    }

    rendererReady() {
        if (this.ready || this.closed) return;
        this.ready = true;
        this.setAccount(this.account?.id);
        for (const request of this.pending.values()) this.deliver(request);
    }

    rendererUnavailable() {
        this.ready = false;
        this.setAccount(undefined);
        for (const [relayId, request] of [...this.pending]) {
            if (request.operation !== 'access-token') {
                this.complete(relayId, { ok: false, errorCode: 'HOST_AUTH_UNAVAILABLE' });
                continue;
            }
            // Rotate the delivery identity so an old document cannot return a stale credential.
            this.pending.delete(relayId);
            request.relayId = randomUUID();
            this.pending.set(request.relayId, request);
        }
    }

    complete(relayId, result) {
        if (relayId && relayId === this.warm?.relayId) {
            this.invalidateBinding();
            this.bind(result);
            return true;
        }
        const request = this.pending.get(relayId);
        if (!request) return false;
        clearTimeout(request.timer);
        this.pending.delete(relayId);
        if (request.account && request.account !== this.account && result?.authenticated === true)
            result = { ok: false, errorCode: 'HOST_AUTH_UNAVAILABLE' };
        if (request.toolId === 'aily-chat' && request.operation !== 'logout' && request.account === this.account) {
            if (result?.errorCode === 'AUTH_SIGNED_OUT') this.invalidateBinding();
            else if (!this.binding) this.bind(result);
        }
        this.reply(request, result);
        return true;
    }

    close() {
        this.invalidateBinding();
        this.account = undefined;
        this.closed = true;
        this.ready = false;
        for (const id of this.pending.keys()) {
            this.complete(id, { ok: false, errorCode: 'HOST_AUTH_UNAVAILABLE' });
        }
    }

    releaseProcess(streamId) {
        for (const [id, request] of this.pending) {
            if (request.streamId !== streamId) continue;
            clearTimeout(request.timer);
            this.pending.delete(id);
        }
    }
}

module.exports = { AilyHostAuthRelay };
