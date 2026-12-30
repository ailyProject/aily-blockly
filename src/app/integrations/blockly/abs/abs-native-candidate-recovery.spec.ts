import { createNativeCandidateRecovery } from '../../../editors/blockly-editor/services/blockly-native-candidate-recovery';
import { evaluateNativeCandidate } from '../../../editors/blockly-editor/services/blockly-native-candidate';
import { nativeCandidateTimeout } from '../../../editors/blockly-editor/services/blockly-native-progress';

describe('bounded disposable candidate recovery', () => {
  const request = () => ({ blocks: [], steps: [] });
  const result = { state: {}, structures: [] };

  it('adds no execution or explicit budget on success', async () => {
    const execute = jasmine.createSpy().and.resolveTo(result);
    expect(await createNativeCandidateRecovery(execute, () => {})(request())).toBe(result);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.calls.first().args[1].timeoutMs).toBeUndefined();
  });

  it('gives each required large verification pass 30s without repeating timed-out work', async () => {
    const execute = jasmine.createSpy().and.resolveTo(result);
    const run = createNativeCandidateRecovery(execute, () => {});
    await run({ ...request(), abs: '# ABS Schema: 2\n' + 'probe()\n'.repeat(2000) });
    expect(execute.calls.first().args[1].timeoutMs).toBe(30000);
    await run({ ...request(), verify: { state: { blocks: { blocks: Array.from({ length: 2000 }, (_, i) => ({ type: 'probe', id: String(i) })) } }, contracts: { fields: {} }, newRootIds: [] } });
    expect(execute.calls.mostRecent().args[1].timeoutMs).toBe(60000);
    expect(execute.calls.mostRecent().args[1].perPassTimeoutMs).toBe(30000);
    const timeout = nativeCandidateTimeout('ui', 30000);
    execute.and.rejectWith(timeout);
    await expectAsync(run(request())).toBeRejectedWith(timeout);
    expect(execute).toHaveBeenCalledTimes(3);
    execute.calls.reset();
    await expectAsync(createNativeCandidateRecovery(execute, () => {})({ ...request(), abs: '# ABS Schema: 2\n' + 'probe()\n'.repeat(2000) }))
      .toBeRejectedWith(timeout);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('recovers exact input once after cleanup, with a complete 30s retry budget', async () => {
    let active = false;
    const input = request(), budgets: Array<number | undefined> = [];
    const execute = jasmine.createSpy().and.callFake(async (snapshot, options) => {
      expect(active).toBeFalse(); active = true; budgets.push(options.timeoutMs);
      try {
        expect(snapshot).toEqual(request());
        if (budgets.length === 1) {
          snapshot.blocks.push({ type: 'ignored' }); input.blocks.push({ type: 'external' } as never);
          throw nativeCandidateTimeout('replay', 10000);
        }
        return result;
      } finally { active = false; }
    });
    expect(await createNativeCandidateRecovery(execute, () => { expect(active).toBeFalse(); })(input)).toBe(result);
    expect(budgets).toEqual([undefined, 30000]);
  });

  it('uses one bounded allowance at the rendered-load boundary, including explicit native construction', async () => {
    for (const size of [999, 1000, 1243, 4095, 4096, 16106]) {
      const expected = size >= 4096 ? 60000 : size >= 1000 ? 30000 : undefined;
      for (const input of [
        { ...request(), abs: '# ABS Schema: 2\n' + 'probe()\n'.repeat(size) },
        { ...request(), verify: { state: { blocks: { blocks: Array.from({ length: size }, (_, n) => ({ type: 'probe', id: String(n) })) } }, contracts: { fields: {} } } },
        { ...request(), blocks: Array.from({ length: size }, (_, n) => ({ type: 'probe', id: String(n), fields: [] })) },
      ]) {
        const execute = jasmine.createSpy().and.resolveTo(result);
        expect(await createNativeCandidateRecovery(execute, () => {})(input)).toBe(result);
        expect(execute).toHaveBeenCalledTimes(1);
        const verify = 'verify' in input && expected !== undefined;
        expect(execute.calls.first().args[1].timeoutMs).toBe(verify ? 60000 : expected);
        expect(execute.calls.first().args[1].perPassTimeoutMs).toBe(verify ? expected : undefined);
      }
    }
  });

  it('does not repeat a very large timed out binding even if the previous execution was fast', async () => {
    const timeout = nativeCandidateTimeout('models', 60000);
    const execute = jasmine.createSpy().and.resolveTo(result);
    const run = createNativeCandidateRecovery(execute, () => {});
    await run(request());
    execute.and.rejectWith(timeout);
    await expectAsync(run({ ...request(), abs: '# ABS Schema: 2\n' + 'probe()\n'.repeat(4096) })).toBeRejectedWith(timeout);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.calls.mostRecent().args[1].timeoutMs).toBe(60000);
  });

  it('shares the single allowance across binding and verification; never loops', async () => {
    let calls = 0;
    const error = nativeCandidateTimeout('ui', 10000);
    const execute = jasmine.createSpy().and.callFake(async () => { if (++calls !== 2) throw error; return result; });
    const run = createNativeCandidateRecovery(execute, () => {});
    expect(await run(request())).toBe(result);
    await expectAsync(run(request())).toBeRejectedWith(error);
    expect(calls).toBe(3);
    const fail = jasmine.createSpy().and.rejectWith(error);
    await expectAsync(createNativeCandidateRecovery(fail, () => {})(request())).toBeRejectedWith(error);
    expect(fail).toHaveBeenCalledTimes(2);
  });

  for (const code of ['ABS_SYNTAX_INVALID', 'ABS_NATIVE_EFFECT_UNSUPPORTED', 'ABS_RUNTIME_CONTRACT_STALE', 'AbortError'])
    it('never retries ' + code, async () => {
      const error = Object.assign(new Error(code), { code });
      const execute = jasmine.createSpy().and.rejectWith(error);
      await expectAsync(createNativeCandidateRecovery(execute, () => {})(request())).toBeRejectedWith(error);
      expect(execute).toHaveBeenCalledTimes(1);
    });

  it('owns the input before yielding and rejects a stale scope before any dispatch', async () => {
    const input = { ...request(), abs: '# ABS Schema: 2\nprobe()' };
    const original = input.abs, execute = jasmine.createSpy().and.resolveTo(result);
    await createNativeCandidateRecovery(execute, () => {}, async () => { input.abs = 'different'; })(input);
    expect(execute.calls.first().args[0].abs).toBe(original);
    let current = true;
    const run = createNativeCandidateRecovery(execute, () => {
      if (!current) throw Error('scope changed');
    }, async () => { current = false; });
    await expectAsync(run(request())).toBeRejectedWithError('scope changed');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('rechecks the full host scope after timeout and refuses recovery when it changed', async () => {
    let valid = true;
    const execute = jasmine.createSpy().and.callFake(async () => { valid = false; throw nativeCandidateTimeout('load', 10000); });
    await expectAsync(createNativeCandidateRecovery(execute, () => { if (!valid) throw Error('scope changed'); })(request()))
      .toBeRejectedWithError('scope changed');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('cleans up the timed-out real realm before recovering in a fresh realm', async () => {
    const Channel = window.MessageChannel, schedule = window.setTimeout.bind(window);
    const timers = spyOn(window, 'setTimeout').and.callThrough();
    let realms = 0, fired = false;
    spyOn(window, 'MessageChannel').and.callFake(function () {
      expect(document.querySelector('[data-blockly-native-candidate]')).toBeNull();
      const channel = new Channel(), first = ++realms === 1;
      channel.port1.addEventListener('message', event => {
        if (!first || fired || event.data.replay?.event !== 'drain-start') return;
        fired = true;
        const watchdog = timers.calls.allArgs().find(args => args[1] === 10000)?.[0];
        if (typeof watchdog !== 'function') throw Error('missing watchdog');
        schedule(() => watchdog(), 0);
      });
      return channel;
    });
    const run = createNativeCandidateRecovery(evaluateNativeCandidate, () => {});
    const recovered = await run({ blocks: [{ type: 'recovery_probe', id: 'probe', fields: [] }], steps: [{ kind: 'script', label: 'recovery/generator.js',
      source: 'setTimeout(() => { Blockly.Blocks.recovery_probe = { init() { this.appendDummyInput(); } }; }, 50);' }] });
    expect(recovered.state['blocks'].blocks[0].type).toBe('recovery_probe');
    expect(realms).toBe(2); expect(fired).toBeTrue();
    expect(document.querySelector('[data-blockly-native-candidate]')).toBeNull();
  });
});
