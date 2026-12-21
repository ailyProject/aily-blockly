const assert = require('node:assert/strict');
const test = require('node:test');
const { AilyHostAuthRelay } = require('../../electron/aily-host-auth-relay');

function harness(options = {}) {
    const sent = [], replies = [];
    const relay = new AilyHostAuthRelay({ sendToRenderer: value => sent.push(value),
        sendToProcess: (stream, value) => replies.push({stream, ...value}), ...options });
    const request = (operation = 'access-token', id = 'request-1') => relay.handle('aily-chat', 'stream-1', {
        channel: 'aily-host-auth-v1', type: 'request', requestId: id, operation,
    });
    return {relay, sent, replies, request};
}

test('read requests wait for readiness; repeated readiness never duplicates delivery', () => {
    const h = harness();
    h.request();
    assert.equal(h.sent.length, 0);
    h.relay.rendererReady();
    h.relay.rendererReady();
    assert.equal(h.sent.length, 1);
    h.relay.complete(h.sent[0].relayId, {ok:true, authenticated:true, accessToken:'fixture', apiServer:'http://localhost'});
    assert.equal(h.replies.length, 1);
    assert.equal(h.relay.pending.size, 0);
});

test('refresh re-delivers only reads and rejects credentials from the old document', () => {
    const h = harness();
    h.relay.rendererReady();
    h.request();
    const stale = h.sent[0].relayId;
    h.relay.rendererUnavailable();
    assert.equal(h.relay.complete(stale, {ok:true, accessToken:'old'}), false);
    h.relay.rendererReady();
    assert.notEqual(h.sent[1].relayId, stale);
    h.relay.complete(h.sent[1].relayId, {ok:false, errorCode:'AUTH_SIGNED_OUT'});
    assert.equal(h.replies[0].result.errorCode, 'AUTH_SIGNED_OUT');
    assert.equal(h.replies[0].requestId, 'request-1');
});

test('refresh-token and logout are never automatically repeated after navigation', () => {
    for (const operation of ['refresh-access-token', 'logout']) {
        const h = harness();
        h.request(operation);
        assert.equal(h.sent.length, 0);
        assert.equal(h.replies[0].result.errorCode, 'HOST_AUTH_UNAVAILABLE');
        h.relay.rendererReady();
        h.request(operation, 'request-2');
        h.relay.rendererUnavailable();
        h.relay.rendererReady();
        assert.equal(h.sent.length, 1);
        assert.equal(h.replies.length, 2);
        assert.equal(h.relay.pending.size, 0);
    }
});

test('bounded queue and window close release all requests without retaining credentials', () => {
    const h = harness({maxPending:1});
    h.request();
    h.request('access-token', 'request-2');
    assert.equal(h.replies[0].result.errorCode, 'HOST_AUTH_BUSY');
    h.relay.close();
    assert.equal(h.replies[1].result.errorCode, 'HOST_AUTH_UNAVAILABLE');
    assert.equal(h.relay.pending.size, 0);
    h.request('access-token', 'after-close');
    assert.equal(h.replies.at(-1).result.errorCode, 'HOST_AUTH_UNAVAILABLE');
    h.relay.rendererReady();
    assert.equal(h.relay.ready, false);
});

test('original timeout remains bounded across renderer generations', async () => {
    const h = harness({timeoutMs:20});
    h.request();
    h.relay.rendererReady();
    h.relay.rendererUnavailable();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(h.replies.length, 1);
    assert.equal(h.replies[0].result.errorCode, 'HOST_AUTH_TIMEOUT');
    h.relay.rendererReady();
    assert.equal(h.sent.length, 1);
});

test('process exit and renderer send failure release only the affected request', () => {
    const h = harness();
    h.request();
    h.relay.releaseProcess('another-process');
    assert.equal(h.relay.pending.size, 1);
    h.relay.releaseProcess('stream-1');
    h.relay.rendererReady();
    assert.equal(h.sent.length, 0);
    const failed = harness({sendToRenderer:()=>{throw new Error('destroyed renderer');}});
    failed.relay.rendererReady();
    failed.request();
    assert.equal(failed.replies[0].result.errorCode, 'HOST_AUTH_UNAVAILABLE');
    assert.equal(failed.relay.pending.size, 0);
});

test('the original relay keeps sanitized host failure evidence over renderer replacement', () => {
    const failures = [], h = harness({ reportFailure: failure => failures.push(failure) });
    h.relay.rendererReady();
    h.request();
    const original = h.sent[0].relayId;
    h.relay.rendererUnavailable();
    h.relay.rendererReady();
    const current = h.sent[1].relayId;
    assert.equal(h.relay.complete(original, {ok:true, accessToken:'superseded'}), false);
    h.relay.complete(current, {ok:false, errorCode:'AUTH_CREDENTIALS_LOCK_UNVERIFIED',
        phase: 'credential-lock', message:'secret (some private path)', accessToken:'secret'});
    const { result } = h.replies[0];
    assert.equal(result.errorCode, 'AUTH_CREDENTIALS_LOCK_UNVERIFIED');
    assert.equal(result.phase, 'credential-lock');
    assert.match(result.correlationId, /^[a-f0-9-]{36}$/);
    assert.equal(result.correlationId, original);
    assert.doesNotMatch(JSON.stringify(result), /secret|private path/);
    assert.deepEqual(failures, [{
        code: result.errorCode,
        phase: result.phase,
        operation: 'access-token',
        correlationId: result.correlationId,
        durationMs: result.durationMs,
    }]);
});

const verified = { ok:true, authenticated:true, accountId:'one', generation:2, accessToken:'fixture-secret', apiServer:'https://example.com' };
const settle = () => new Promise(resolve => setImmediate(resolve));

function signedIn(t, readAccessToken) {
    const h = harness({ readAccessToken });
    t.after(() => h.relay.close());
    h.relay.setAccount('one');
    h.relay.rendererReady();
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].operation, 'access-token');
    h.relay.complete(h.sent[0].relayId, verified);
    assert.equal(h.replies.length, 0);
    return h;
}

test('a verified Chat reads current shared credentials even while the main frame cannot answer', async t => {
    let reads = 0;
    const h = signedIn(t, async () => { reads++; return verified.accessToken; });
    h.request();
    h.request('access-token', 'next');
    await settle();
    assert.equal(reads, 2);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.replies.map(item => item.result), [verified, verified]);
    assert.doesNotMatch(JSON.stringify(h.relay), /fixture-secret/);
    h.relay.handle('device-manager', 'other', {
        channel:'aily-host-auth-v1', type:'request', operation:'access-token', requestId:'original-policy'
    });
    assert.equal(h.sent.length, 2);
    assert.equal(reads, 2);
});

test('cleared, rotated and locked credentials never fall back to a stored token', async t => {
    for (const read of [async () => undefined, async () => 'other', async () => { throw new Error('locked'); }]) {
        const h = signedIn(t, read);
        h.request();
        await settle();
        assert.equal(h.sent.length, 2);
        assert.equal(h.replies.length, 0);
        assert.equal(h.relay.binding, undefined);
        h.relay.complete(h.sent.at(-1).relayId, { ok:false, errorCode:'AUTH_SIGNED_OUT' });
        assert.equal(h.replies[0].result.errorCode, 'AUTH_SIGNED_OUT');
    }
});

test('logout, refresh, account switch, navigation or process exit invalidates an in-flight read', async t => {
    for (const action of ['logout', 'refresh-access-token', 'switch', 'signout', 'navigate', 'exit']) {
        const read = Promise.withResolvers();
        const h = signedIn(t, () => read.promise);
        h.request();
        if (action === 'navigate') h.relay.rendererUnavailable();
        else if (action === 'exit') h.relay.releaseProcess('stream-1');
        else if (action === 'switch') h.relay.setAccount('two');
        else if (action === 'signout') h.relay.setAccount(undefined);
        else h.request(action, 'change');
        read.resolve(verified.accessToken);
        await settle();
        assert.ok(h.replies.every(reply => !reply.result.accessToken && !reply.result.ok), action);
        if (action !== 'exit') assert.equal(h.relay.binding, undefined);
    }
});

test('late or mismatched main-frame replies cannot grant access to a different account', async t => {
    const h = harness({ readAccessToken: async () => verified.accessToken });
    t.after(() => h.relay.close());
    h.relay.rendererReady();
    h.relay.setAccount('one');
    h.request();
    h.relay.setAccount('two');
    assert.equal(h.relay.complete(h.sent[0].relayId, verified), false);
    assert.equal(h.relay.complete(h.sent[1].relayId, verified), true);
    assert.equal(h.replies[0].result.errorCode, 'HOST_AUTH_UNAVAILABLE');
    h.relay.complete(h.sent[2].relayId, verified);
    assert.equal(h.relay.binding, undefined);
});
