const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const esbuild = require('esbuild');

const processModulePromise = loadProcessModule();

test('child tool startup is single-flight for concurrent acquire calls', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  processModule.replaceChildToolConfigs([fixtureConfig(200)]);
  const service = createService(processModule);

  try {
    const [first, second] = await Promise.all([
      service.acquire('fixture'),
      service.acquire('fixture'),
    ]);

    assert.equal(harness.acquireCalls, 1);
    assert.equal(harness.runCalls.length, 1);
    assert.deepEqual(first, second);
    assert.equal(first.url, 'http://127.0.0.1:4100/');
    assert.equal(harness.registerCalls.length, 1);
  } finally {
    await service.stop('fixture');
    global.window = originalWindow;
  }
});

test('a running shared Runtime keeps its pinned package after an update activates', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  const oldConfig = { ...fixtureConfig(200), version: '1.0.0', packagePath: '/subapps/v1' };
  const newConfig = { ...fixtureConfig(200), version: '2.0.0', packagePath: '/subapps/v2' };
  processModule.replaceChildToolConfigs([newConfig]);
  harness.share('pinned-v1', { packagePath: oldConfig.packagePath, runtimeConfig: oldConfig });
  const service = createService(processModule);
  try {
    const host = await service.acquire('fixture');
    assert.equal(host.runtimeConfig.version, '1.0.0');
    assert.equal(harness.runCalls.length, 0);
    assert.equal(harness.restartCalls.length, 0);
  } finally { await service.stop('fixture'); global.window = originalWindow; }
});

test('reacquiring an idle Runtime replaces a relinked development generation once', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true, devSessionId: 'first-generation' });
  harness.window.fs.readFileSync = () => JSON.stringify({ devSessionId: harness.devSessionId });
  harness.window.childToolSession.release = async () => {
    harness.releaseCalls += 1;
    return { success: true }; // Main keeps the process alive during its own release grace period.
  };
  harness.window.childToolSession.restart = async payload => {
    harness.restartCalls.push(payload);
    return harness.window.childToolSession.unregister(payload);
  };
  global.window = harness.window;
  processModule.replaceChildToolConfigs([fixtureConfig(200)]);
  const service = createService(processModule);
  try {
    const first = await service.acquire('fixture');
    await service.release('fixture');
    assert.equal(await service.acquire('fixture'), first);
    assert.equal(harness.runCalls.length, 1);

    harness.devSessionId = 'second-generation';
    assert.equal(await service.acquire('fixture'), first, 'keep the active editor lease');
    await service.release('fixture');
    await service.release('fixture');
    const [second, concurrent] = await Promise.all([service.acquire('fixture'), service.acquire('fixture')]);
    assert.equal(second.devSessionId, 'second-generation');
    assert.equal(concurrent, second);
    assert.equal(harness.runCalls.length, 2);
    assert.equal(harness.releaseCalls, 1);
    assert.equal(harness.restartCalls.length, 1);
    assert.equal(harness.restartCalls[0].restartShared, undefined);
  } finally { await service.stop('fixture'); global.window = originalWindow; }
});

test('stopping a window with no lease does not stop another window Runtime', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  processModule.replaceChildToolConfigs([fixtureConfig(200)]);
  harness.share('other-window-stream');
  const service = createService(processModule);
  try {
    await service.stop('fixture');
    assert.equal(harness.stopCalls, 0);
    assert.equal(harness.runCalls.length, 0);
  } finally { global.window = originalWindow; }
});

test('a second owner prevents a stale shared Runtime from being restarted', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  processModule.replaceChildToolConfigs([{ ...fixtureConfig(200), packagePath: '/subapps/new-entry' }]);
  harness.share('old-entry', { packagePath: '/subapps/old-entry' }, 2);
  const service = createService(processModule);
  try {
    await assert.rejects(service.acquire('fixture'), /in use by another window/);
    assert.equal(harness.restartCalls.length, 0);
    assert.equal(harness.runCalls.length, 0);
    assert.equal(harness.releaseCalls, 1);
  } finally { await service.stop('fixture'); global.window = originalWindow; }
});

test('manual restart replaces a shared Runtime and retains the local lease count', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  processModule.replaceChildToolConfigs([fixtureConfig(200)]);
  harness.share('shared-before-restart', {}, 2);
  const service = createService(processModule);
  harness.window.childToolSession.restart = async payload => {
    harness.restartCalls.push(payload);
    if (payload.restartShared !== true) return { success: false, reason: 'shared-runtime-in-use' };
    assert.equal(payload.streamId, 'shared-before-restart');
    assert.equal(typeof payload.leaseId, 'string');
    await harness.window.childToolSession.unregister(payload);
    return { success: true };
  };
  try {
    await service.acquire('fixture');
    const restarted = await service.restart('fixture');
    assert.equal(restarted.port, 4100);
    assert.equal(harness.restartCalls.length, 1);
    assert.equal(harness.runCalls.length, 1);
    assert.equal(harness.killCalls.length, 0);
    assert.equal(service.getRuntimeSnapshot('fixture').refCount, 1);
    assert.equal(service.getRuntimeSnapshot('fixture').state, 'ready');
  } finally { await service.stop('fixture'); global.window = originalWindow; }
});

for (const reason of ['owner-not-authorized', 'stale-session']) {
  test(`restart authorization failure (${reason}) cannot enter the process kill fallback`, async () => {
    const processModule = await processModulePromise;
    const originalWindow = global.window;
    const harness = createHarness({ ready: true });
    global.window = harness.window;
    processModule.replaceChildToolConfigs([fixtureConfig(200)]);
    const service = createService(processModule);
    try {
      await service.acquire('fixture');
      harness.window.childToolSession.restart = async () => ({ success: false, reason });
      await assert.rejects(service.restart('fixture'), new RegExp(reason));
      assert.equal(harness.killCalls.length, 0);
    } finally { await service.stop('fixture'); global.window = originalWindow; }
  });
}

test('launch lock acquisition rechecks a Runtime registered by another renderer', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  const config = { ...fixtureConfig(200), catalogId: 'fixture' };
  let finished = false;
  harness.window.electronAPI = { subapps: {
    async prepareLaunch() {
      harness.share('registered-during-prepare');
      return { config, token: 'launch-token' };
    },
    async finishLaunch(token) { assert.equal(token, 'launch-token'); finished = true; },
  } };
  global.window = harness.window;
  processModule.replaceChildToolConfigs([config]);
  const service = createService(processModule);
  try {
    const host = await service.acquire('fixture');
    assert.equal(host.port, 4200);
    assert.equal(harness.runCalls.length, 0);
    assert.equal(finished, true);
  } finally { await service.stop('fixture'); global.window = originalWindow; }
});

for (const reportsReady of [false, true]) {
  test(`a missing spawn acknowledgement does not strand a managed launch (ready: ${reportsReady})`, async () => {
    const processModule = await processModulePromise;
    const originalWindow = global.window;
    const harness = createHarness({ ready: false });
    const config = { ...fixtureConfig(20), catalogId: 'fixture' };
    const finished = [];
    harness.window.electronAPI = { subapps: {
      async prepareLaunch() { return { config, token: 'launch-token' }; },
      async finishLaunch(token) { finished.push(token); },
    } };
    harness.window.cmd.run = (input) => {
      harness.runCalls.push(input);
      if (reportsReady) queueMicrotask(() => harness.emitCaptured(input.streamId, readyOutput(4100)));
      return new Promise(() => {});
    };
    global.window = harness.window;
    processModule.replaceChildToolConfigs([config]);
    const service = createService(processModule);
    try {
      await assert.rejects(service.acquire('fixture'), reportsReady ? /startup was not acknowledged/ : /did not report ready/);
      assert.equal(harness.runCalls[0].subappLaunchToken, 'launch-token');
      assert.deepEqual(harness.killCalls, [harness.runCalls[0].streamId]);
      assert.deepEqual(finished, ['launch-token']);
    } finally { await service.stop('fixture'); global.window = originalWindow; }
  });
}

test('an owned pending dispatch can outlast startup timing and still receive its full ready window', { timeout: 5000 }, async () => {
  const processModule = await processModulePromise, originalWindow = global.window;
  const harness = createHarness({ ready: false });
  const config = { ...fixtureConfig(60), catalogId: 'fixture' };
  let checks = 0, acknowledge;
  harness.window.electronAPI = { subapps: {
    async prepareLaunch() { return { config, token: 'pending-publication' }; },
    async finishLaunch() {},
  } };
  harness.window.cmd.run = input => new Promise(resolve => {
    harness.runCalls.push(input);
    acknowledge = resolve;
  });
  harness.window.cmd.status = async streamId => {
    assert.equal(streamId, harness.runCalls[0].streamId);
    if (++checks === 2) {
      acknowledge({ success: true, streamId });
      setTimeout(() => harness.emitCaptured(streamId, readyOutput(4100)), 10);
    }
    return { streamId, state: 'starting', ownershipReleased: false };
  };
  global.window = harness.window;
  processModule.replaceChildToolConfigs([config]);
  const service = createService(processModule);
  try {
    assert.equal((await service.acquire('fixture')).port, 4100);
    assert.equal(checks, 2);
    assert.equal(harness.runCalls.length, 1);
    assert.deepEqual(harness.killCalls, []);
  } finally { await service.stop('fixture'); global.window = originalWindow; }
});

for (const state of ['lost', 'foreign', 'released']) {
  test(`a ${state} dispatch observation cannot keep a missing acknowledgement alive`, { timeout: 5000 }, async () => {
    const processModule = await processModulePromise, originalWindow = global.window;
    const harness = createHarness({ ready: false });
    const config = { ...fixtureConfig(20), catalogId: 'fixture' };
    harness.window.electronAPI = { subapps: {
      async prepareLaunch() { return { config, token: 'launch-token' }; },
      async finishLaunch() {},
    } };
    harness.window.cmd.run = input => { harness.runCalls.push(input); return new Promise(() => {}); };
    harness.window.cmd.status = async streamId => state === 'lost' ? new Promise(() => {}) : ({
      streamId: state === 'foreign' ? 'other' : streamId, state: 'starting', ownershipReleased: state === 'released',
    });
    global.window = harness.window;
    processModule.replaceChildToolConfigs([config]);
    const service = createService(processModule);
    try {
      await assert.rejects(service.acquire('fixture'), /server did not report ready/);
      assert.deepEqual(harness.killCalls, [harness.runCalls[0].streamId]);
      assert.equal(harness.registerCalls.length, 0);
    } finally { await service.stop('fixture'); global.window = originalWindow; }
  });
}

test('UI acquisition rejects headless packages before borrowing or spawning a runtime', async () => {
  const processModule = await processModulePromise, originalWindow = global.window;
  const harness = createHarness({ ready: true }); global.window = harness.window;
  processModule.replaceChildToolConfigs([{ ...fixtureConfig(200), runtime: { headless: true } }]);
  const service = createService(processModule);
  try {
    await assert.rejects(service.acquire('fixture'), /headless.*native runtime integration/);
    assert.equal(harness.acquireCalls, 0);
    assert.equal(harness.runCalls.length, 0);
    assert.equal(harness.registerCalls.length, 0);
  } finally { await service.stop('fixture'); global.window = originalWindow; }
});

test('timed out child tool startup kills its exact stream and ignores a late ready event', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: false });
  global.window = harness.window;
  processModule.replaceChildToolConfigs([fixtureConfig(20)]);
  const service = createService(processModule);

  try {
    await assert.rejects(
      service.acquire('fixture'),
      /server did not report ready/,
    );

    assert.equal(harness.runCalls.length, 1);
    const failedStreamId = harness.runCalls[0].streamId;
    assert.deepEqual(harness.killCalls, [failedStreamId]);
    assert.equal(harness.registerCalls.length, 0);

    harness.emitCaptured(failedStreamId, readyOutput(4199));
    await Promise.resolve();
    assert.equal(harness.registerCalls.length, 0);

    harness.ready = true;
    const recovered = await service.acquire('fixture');
    assert.equal(recovered.url, 'http://127.0.0.1:4100/');
    assert.equal(harness.runCalls.length, 2);
    assert.equal(harness.registerCalls.length, 1);
    assert.notEqual(harness.runCalls[1].streamId, failedStreamId);
  } finally {
    await service.stop('fixture');
    global.window = originalWindow;
  }
});

test('runtime observation is read-only and reports lifecycle snapshots', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  processModule.replaceChildToolConfigs([fixtureConfig(200)]);
  const service = createService(processModule);
  const snapshots = [];
  const subscription = service.observeRuntime('fixture').subscribe(snapshot => {
    snapshots.push(snapshot);
  });

  try {
    assert.equal(snapshots.at(-1).state, 'unknown');
    assert.equal(harness.acquireCalls, 0);
    assert.equal(harness.runCalls.length, 0);

    await service.acquire('fixture');
    assert.equal(snapshots.at(-1).state, 'ready');
    assert.equal(snapshots.at(-1).running, true);
    assert.equal(snapshots.at(-1).refCount, 1);

    await service.stop('fixture');
    assert.equal(snapshots.at(-1).state, 'stopped');
    assert.equal(snapshots.at(-1).running, false);
  } finally {
    subscription.unsubscribe();
    await service.stop('fixture');
    global.window = originalWindow;
  }
});

test('Agent and full UI leases share one Runtime while compact observation owns no lease', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  processModule.replaceChildToolConfigs([fixtureConfig(200)]);
  const service = createService(processModule);
  const subscription = service.observeRuntime('fixture').subscribe(() => undefined);

  try {
    await Promise.all([
      service.acquire('fixture'),
      service.acquire('fixture'),
    ]);
    assert.equal(harness.runCalls.length, 1);
    assert.equal(service.getRuntimeSnapshot('fixture').refCount, 2);

    await service.release('fixture');
    assert.equal(service.getRuntimeSnapshot('fixture').state, 'ready');
    assert.equal(service.getRuntimeSnapshot('fixture').refCount, 1);
    assert.equal(harness.releaseCalls, 0);

    subscription.unsubscribe();
    assert.equal(service.getRuntimeSnapshot('fixture').refCount, 1);

    await service.release('fixture');
    assert.equal(service.getRuntimeSnapshot('fixture').refCount, 0);
    assert.equal(harness.releaseCalls, 0);
  } finally {
    subscription.unsubscribe();
    await service.stop('fixture');
    global.window = originalWindow;
  }
});

test('declared process message port is direct, stream-bound and bidirectional', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  processModule.replaceChildToolConfigs([fixtureConfig(200)]);
  const service = createService(processModule);
  const received = [];
  const removeMessageListener = service.onMessage(
    'fixture',
    message => received.push(message),
  );

  try {
    await service.acquire('fixture');
    const streamId = harness.runCalls[0].streamId;
    assert.equal(harness.runCalls[0].shellProfile, false);
    assert.deepEqual(harness.runCalls[0].messagePort, {
      transport: 'node-ipc-v1',
      maxMessageBytes: 1048576,
    });

    harness.emitMessage({
      toolId: 'fixture',
      streamId,
      message: { type: 'fixture.request', requestId: 'request-1' },
    });
    harness.emitMessage({
      toolId: 'fixture',
      streamId: 'stale-stream',
      message: { type: 'stale' },
    });
    assert.deepEqual(received, [{
      type: 'fixture.request',
      requestId: 'request-1',
    }]);

    await service.sendMessage('fixture', {
      type: 'fixture.response',
      requestId: 'request-1',
    });
    assert.deepEqual(harness.sendMessageCalls, [{
      toolId: 'fixture',
      streamId,
      leaseId: harness.registerCalls[0].leaseId,
      message: {
        type: 'fixture.response',
        requestId: 'request-1',
      },
    }]);
  } finally {
    removeMessageListener();
    await service.stop('fixture');
    global.window = originalWindow;
  }
});

function fixtureConfig(startupTimeoutMs) {
  return {
    id: 'fixture',
    titleKey: 'FIXTURE.TITLE',
    namespace: 'FIXTURE',
    packagePath: '/subapps/fixture',
    entry: 'index.js',
    uiIndex: 'ui/index.html',
    startupTimeoutMs,
    runtime: {
      processMessagePort: {
        transport: 'node-ipc-v1',
        maxMessageBytes: 1048576,
      },
    },
  };
}

function createService(processModule) {
  return new processModule.ChildToolProcessService(
    { getCurrentApiServer: () => '' },
    { currentProjectPath: undefined },
    { initialize: async () => {}, state: { apps: [] } },
  );
}

for (const origin of ['initial', 'replacement']) {
  test(`shared ${origin} Runtime recovers repeated exits without a renderer-owned stdout listener`, async () => {
    const processModule = await processModulePromise;
    const originalWindow = global.window;
    const harness = createHarness({ ready: true });
    global.window = harness.window;
    processModule.replaceChildToolConfigs([fixtureConfig(200)]);
    const service = createService(processModule);
    service.recoveryBaseDelayMs = 1;
    try {
      if (origin === 'initial') harness.share('shared-1');
      await service.acquire('fixture');
      if (origin === 'replacement') {
        harness.share('shared-1');
        harness.publishState();
        await waitFor(() => service.getRuntimeSnapshot('fixture').hostInfo?.port === 4200);
      }
      const initialRuns = harness.runCalls.length;
      for (let index = 0; index < 3; index += 1) {
        harness.closeShared(false);
        await waitFor(() => harness.runCalls.length === initialRuns + index + 1
          && service.getRuntimeSnapshot('fixture').state === 'ready');
      }
      assert.equal(service.getRuntimeSnapshot('fixture').refCount, 1);
    } finally {
      await service.stop('fixture');
      global.window = originalWindow;
    }
  });
}

test('expected shared exit invalidates the renderer cache without restarting it', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  processModule.replaceChildToolConfigs([fixtureConfig(200)]);
  const service = createService(processModule);
  service.recoveryBaseDelayMs = 1;
  try {
    harness.share('shared-1');
    await service.acquire('fixture');
    harness.closeShared(true);
    assert.equal(service.getRuntimeSnapshot('fixture').state, 'stopped');
    assert.equal(service.getRuntimeSnapshot('fixture').running, false);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(harness.runCalls.length, 0);
  } finally {
    await service.stop('fixture');
    global.window = originalWindow;
  }
});

test('manual recovery checks process truth without adding leases or restarting a healthy Runtime', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  processModule.replaceChildToolConfigs([fixtureConfig(200)]);
  const service = createService(processModule);
  try {
    harness.share('shared-1');
    await service.acquire('fixture');
    await service.ensureRunning('fixture');
    assert.equal(harness.runCalls.length, 0);
    harness.closeShared(false, false);
    await Promise.all([service.ensureRunning('fixture'), service.ensureRunning('fixture')]);
    assert.equal(harness.runCalls.length, 1);
    assert.equal(service.getRuntimeSnapshot('fixture').refCount, 1);
  } finally {
    await service.stop('fixture');
    global.window = originalWindow;
  }
});

async function waitFor(predicate) {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Runtime transition timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('preload APIs mapped after service construction still establish exactly one lifecycle subscription', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  global.window = {};
  processModule.replaceChildToolConfigs([fixtureConfig(200)]);
  const service = createService(processModule);
  service.recoveryBaseDelayMs = 1;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  try {
    harness.share('shared-1');
    await service.acquire('fixture');
    await service.acquire('fixture');
    harness.closeShared(false);
    await waitFor(() => harness.runCalls.length === 1 && service.getRuntimeSnapshot('fixture').state === 'ready');
    assert.equal(harness.stateSubscriptions, 1);
    assert.equal(service.getRuntimeSnapshot('fixture').refCount, 2);
  } finally {
    await service.stop('fixture');
    global.window = originalWindow;
  }
});

test('duplicate close notifications and late old-stream exits do not restart a replacement twice', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  processModule.replaceChildToolConfigs([fixtureConfig(200)]);
  const service = createService(processModule);
  service.recoveryBaseDelayMs = 1;
  try {
    await service.acquire('fixture');
    const streamId = harness.runCalls[0].streamId;
    harness.closeShared(false);
    harness.emitCaptured(streamId, { type: 'close', code: 1 });
    await waitFor(() => harness.runCalls.length === 2 && service.getRuntimeSnapshot('fixture').state === 'ready');
    harness.publishState([{ toolId: 'fixture', streamId, running: false, exit: { code: 1, expected: false } }]);
    harness.emitCaptured(streamId, { type: 'close', code: 1 });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(harness.runCalls.length, 2);
    assert.equal(service.getRuntimeSnapshot('fixture').state, 'ready');
  } finally {
    await service.stop('fixture');
    global.window = originalWindow;
  }
});

test('an unleased shared Runtime is invalidated but not automatically restarted', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  processModule.replaceChildToolConfigs([fixtureConfig(200)]);
  const service = createService(processModule);
  try {
    harness.share('shared-1');
    await service.acquire('fixture');
    await service.release('fixture');
    harness.closeShared(false);
    await assert.rejects(service.ensureRunning('fixture'), /no active lease/);
    assert.equal(service.getRuntimeSnapshot('fixture').running, false);
    assert.equal(harness.runCalls.length, 0);
  } finally {
    await service.stop('fixture');
    global.window = originalWindow;
  }
});

test('a delayed original close preserves explicit stop intent even after main removed the shared registration', async () => {
  const processModule = await processModulePromise;
  const originalWindow = global.window;
  const harness = createHarness({ ready: true });
  global.window = harness.window;
  processModule.replaceChildToolConfigs([fixtureConfig(200)]);
  const service = createService(processModule);
  service.recoveryBaseDelayMs = 1;
  try {
    await service.acquire('fixture');
    const streamId = harness.runCalls[0].streamId;
    await harness.window.childToolSession.unregister({ toolId: 'fixture', streamId });
    harness.emitCaptured(streamId, { type: 'close', code: 1, expected: true });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(service.getRuntimeSnapshot('fixture').state, 'stopped');
    assert.equal(harness.runCalls.length, 1);
    await service.ensureRunning('fixture');
    assert.equal(harness.runCalls.length, 2);
    assert.equal(service.getRuntimeSnapshot('fixture').refCount, 1);
  } finally {
    await service.stop('fixture');
    global.window = originalWindow;
  }
});

function createHarness(options) {
  const activeListeners = new Map();
  const capturedListeners = new Map();
  const registered = new Map();
  let messageListener = null;
  let stateListener = null;
  const harness = {
    ready: options.ready,
    devSessionId: options.devSessionId,
    acquireCalls: 0,
    runCalls: [],
    killCalls: [],
    registerCalls: [],
    releaseCalls: 0,
    sendMessageCalls: [],
    stateSubscriptions: 0,
    restartCalls: [],
    stopCalls: 0,
    share(streamId, hostOverrides = {}, refCount = 1) {
      registered.set('fixture', {
        toolId: 'fixture', streamId, running: true, refCount,
        hostInfo: { ...JSON.parse(readyOutput(4200).data).data, entry: 'index.js', packagePath: '/subapps/fixture', ...hostOverrides },
      });
    },
    publishState(rows = [...registered.values()]) { stateListener?.(rows); },
    closeShared(expected, publish = true) {
      const current = registered.get('fixture');
      current.running = false;
      current.exit = { code: 1, signal: null, expected };
      if (publish) harness.publishState();
    },
    emitCaptured(streamId, output) {
      capturedListeners.get(streamId)?.(output);
    },
    emitMessage(event) {
      messageListener?.(event);
    },
  };

  harness.window = {
    path: {
      getAilyChildPath: () => '/child',
      join: (...parts) => path.posix.join(...parts),
    },
    fs: {
      existsSync: () => true,
    },
    childToolSession: {
      async acquire() {
        harness.acquireCalls += 1;
        await Promise.resolve();
        const current = registered.get('fixture');
        return current?.running ? current : null;
      },
      async register(payload) {
        harness.registerCalls.push(payload);
        registered.set(payload.toolId, { ...payload, running: true });
        return { success: true };
      },
      async release(payload) {
        harness.releaseCalls += 1;
        const current = registered.get(payload.toolId);
        if (!current || current.streamId !== payload.streamId) {
          return { success: false, reason: 'not-found' };
        }
        registered.delete(payload.toolId);
        return { success: true };
      },
      async unregister(payload) {
        const current = registered.get(payload.toolId);
        if (current?.streamId === payload.streamId) {
          registered.delete(payload.toolId);
          return { success: true };
        }
        return { success: false, reason: 'not-found' };
      },
      async restart(payload) {
        harness.restartCalls.push(payload);
        return { success: true };
      },
      async stop() {
        harness.stopCalls += 1;
        return { success: true };
      },
      async sendMessage(payload) {
        harness.sendMessageCalls.push(payload);
        return { success: true };
      },
      onMessage(listener) {
        messageListener = listener;
        return () => {
          if (messageListener === listener) messageListener = null;
        };
      },
      async list() { return [...registered.values()]; },
      onStateChanged(listener) {
        harness.stateSubscriptions += 1;
        stateListener = listener;
        return () => { if (stateListener === listener) stateListener = null; };
      },
    },
    cmd: {
      onData(streamId, listener) {
        activeListeners.set(streamId, listener);
        capturedListeners.set(streamId, listener);
        return () => activeListeners.delete(streamId);
      },
      async run(input) {
        harness.runCalls.push(input);
        if (harness.ready) {
          queueMicrotask(() => {
            activeListeners.get(input.streamId)?.(readyOutput(4100, harness.devSessionId));
          });
        }
        return { success: true, streamId: input.streamId, pid: 1000 + harness.runCalls.length };
      },
      async kill(streamId) {
        harness.killCalls.push(streamId);
        activeListeners.delete(streamId);
        return { success: true, streamId };
      },
    },
  };

  return harness;
}

function readyOutput(port, devSessionId) {
  return {
    type: 'stdout',
    data: `${JSON.stringify({
      event: 'ready',
      data: {
        url: `http://127.0.0.1:${port}/`,
        origin: `http://127.0.0.1:${port}`,
        wsUrl: `ws://127.0.0.1:${port}/ws`,
        port,
        pid: 5000 + port,
        devSessionId,
      },
    })}\n`,
  };
}

async function loadProcessModule() {
  const result = await esbuild.build({
    stdin: {
      contents: [
        "export { ChildToolProcessService } from './src/app/services/integrations/subapps/child-tool-process.service.ts';",
        "export { replaceChildToolConfigs } from './src/app/configs/tool.config.ts';",
      ].join('\n'),
      resolveDir: process.cwd(),
      sourcefile: 'child-tool-process-test-entry.ts',
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    plugins: [{
      name: 'child-tool-process-stubs',
      setup(build) {
        build.onResolve({ filter: /^@angular\/core$/ }, () => ({
          path: 'angular-core',
          namespace: 'stub',
        }));
        build.onResolve({ filter: /\/(?:config|project|subapp-manager)\.service$/ }, args => ({
          path: args.path,
          namespace: 'stub',
        }));
        build.onResolve({ filter: /project-log\.utils$/ }, () => ({
          path: 'project-log',
          namespace: 'stub',
        }));
        build.onLoad({ filter: /.*/, namespace: 'stub' }, args => {
          if (args.path === 'angular-core') {
            return {
              contents: 'export function Injectable() { return target => target; }',
              loader: 'js',
            };
          }
          if (args.path === 'project-log') {
            return {
              contents: 'export function appendProjectLog() { return null; }',
              loader: 'js',
            };
          }
          return {
            contents: 'export class ConfigService {} export class ProjectService {} export class SubappManagerService {}',
            loader: 'js',
          };
        });
      },
    }],
  });
  const moduleRecord = { exports: {} };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(
    require,
    moduleRecord,
    moduleRecord.exports,
  );
  return moduleRecord.exports;
}
