import { AbsBackgroundComputation } from './abs-background';
import type { AbsSyncStoragePort } from './abs-baseline-store';

it('retains the native publication lock until dispatched I/O settles after worker failure', async () => {
  let locked = false, finish!: (value: boolean) => void;
  const replies: any[] = [];
  const worker: any = { terminate: jasmine.createSpy('terminate'), postMessage: message => {
    if (message.type === 'call') queueMicrotask(() => worker.onmessage({ data: { type: 'result', id: message.id } }));
    else replies.push(message);
  } };
  const port: AbsSyncStoragePort = { read: async () => null, withLock: async operation => {
    locked = true;
    try { return await operation({ read: async () => null, replace: () => new Promise(resolve => { finish = resolve; }) }); }
    finally { locked = false; }
  } };
  const computation = new AbsBackgroundComputation(port, { projectKey: 'project', pageId: 'main' }, () => {}, worker);
  const flush = async () => { for (let index = 0; index < 12; index++) await Promise.resolve(); };
  await flush();
  worker.onmessage({ data: { type: 'io', id: 100, method: 'lock', args: [] } }); await flush();
  const lock = replies.find(message => message.id === 100).value;
  worker.onmessage({ data: { type: 'io', id: 101, method: 'replace', args: ['baselines/g1.json', null, 'candidate', lock] } });
  await flush(); computation.dispose();
  expect(worker.terminate).toHaveBeenCalled(); expect(locked).toBeTrue();
  finish(true); await flush();
  expect(locked).toBeFalse(); expect(replies.some(message => message.id === 101)).toBeFalse();
});

describe('detached import computation', () => {
  const scope = { projectKey: 'project', pageId: 'main' };
  it('returns a bounded, redacted batch through the detached merge worker', async () => {
    const computation = new AbsBackgroundComputation(null, scope, () => {});
    const workspace = (n: number) => ({ blocks: { blocks: [
      { type: 'custom', id: 'root', fields: { VALUE: n, PASSWORD: 'secret-' + n } },
    ] } });
    try {
      const error = await computation.merge(workspace(0), workspace(1), workspace(2), { collectConflicts: true })
        .then(() => fail('Unreviewed fields were merged'), reason => reason);
      expect(error.code).toBe('ABS_DOCUMENT_MERGE_CONFLICT');
      const { conflicts } = error.diagnostic;
      expect(conflicts.length).toBe(2);
      expect(conflicts[0].field).toBe(error.diagnostic.field);
      expect(conflicts.every(item => item.choiceAvailable && !item.resolutionKey)).toBeTrue();
      expect(JSON.stringify(conflicts)).not.toContain('secret-');
      expect(conflicts.find(item => item.field.endsWith('/VALUE')).conflictValues.current.value).toBe(1);
    } finally { computation.dispose(); }
  });

  it('gives an import worker no storage bridge and preserves merge diagnostics', async () => {
    const replies: any[] = [];
    const diagnostic = { field: '/fields/VALUE', reason: 'concurrent-edit', choiceAvailable: true,
      conflictValues: { base: { present: false }, current: { present: true, value: null }, target: { present: true, value: 3 } } };
    const worker: any = { terminate() {}, postMessage: message => {
      if (message.type !== 'call') { replies.push(message); return; }
      expect(message.method).toBe('merge');
      worker.onmessage({ data: { type: 'io', id: 100, method: 'lock', args: [] } });
      worker.onmessage({ data: { type: 'result', id: message.id, error: {
        name: 'AbsSyncError', code: 'ABS_DOCUMENT_MERGE_CONFLICT', message: 'conflict',
        blockIds: ['one'], diagnostic: structuredClone(diagnostic),
      } } });
    } };
    const computation = new AbsBackgroundComputation(null, scope, () => {}, worker);
    try {
      await expectAsync(computation.merge({}, {}, {}, {})).toBeRejectedWith(jasmine.objectContaining({
        name: 'AbsSyncError', code: 'ABS_DOCUMENT_MERGE_CONFLICT', blockIds: ['one'],
        diagnostic,
      }));
      expect(replies[0].error.message).toContain('no project storage access');
    } finally { computation.dispose(); }
  });

  it('does not publish a detached result returned after switching projects', async () => {
    let current = true;
    const worker: any = { terminate() {}, postMessage: message => {
      current = false;
      worker.onmessage({ data: { type: 'result', id: message.id, json: '{}' } });
    } };
    const computation = new AbsBackgroundComputation(null, scope, () => {
      if (!current) throw Error('stale project');
    }, worker);
    try { await expectAsync(computation.merge({}, {}, {}, {})).toBeRejectedWithError('stale project'); }
    finally { computation.dispose(); }
  });
});
