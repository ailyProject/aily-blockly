import { AbsBaselineStore, absBaselineKey, type AbsSyncStoragePort } from './abs-baseline-store';
import { AbsOperationJournal } from './abs-operation-journal';
import { recoverAbsProjectOperation, settleAbsProjectTransaction } from './abs-project-restart';
import { readAbsRecoveryLineage, rememberAbsRecoveryLineage } from './abs-recovery-lineage';
import { absJson, createAbsProjection, hashAbsText } from './abs-identity-map';
import { SerialOperationQueue } from '@shared/public-api';
import { AbsApplicationJournal } from './abs-application-journal';
import { generationEvidence } from './abs-generation-protocol';
import { inspectAbsBaselineRecovery, recoverAbsBaseline } from './abs-baseline-recovery';
import { OriginalRequestAdmissions } from './original-request-admission';

describe('same-project durable operation recovery', () => {
  const project = 'same-project', scope = { projectKey: project, pageId: 'main' };
  let files: Map<string, string>, port: AbsSyncStoragePort, fail: string | undefined;
  const document = (value: string) => ({ schemaVersion: 3, activePageId: 'main', openedPageIds: ['main'],
    pages: [{ id: 'main', title: 'main', content: { blocks: { blocks: [{ id: 'keep', type: 'text',
      fields: { TEXT: value }, icons: { comment: { text: 'retained comment' } } }] } } },
    { id: 'inactive', title: 'inactive', content: { blocks: { blocks: [{ id: 'other', type: 'text', fields: { TEXT: 'other' } }] } } }],
    sharedModel: { procedureBlocks: [] } });
  const connect = (): AbsSyncStoragePort => {
    const queue = new SerialOperationQueue();
    const read = async (key: string) => files.get(key) ?? null;
    return { read, withLock: operation => queue.run(() => operation({ read, replace: async (key, expected, value) => {
      if (key === fail) throw new Error(`injected ${key}`);
      const old = await read(key);
      if ((old === null ? null : await hashAbsText(old)) !== expected) return false;
      if (value === null) files.delete(key); else files.set(key, value);
      return true;
    } })) };
  };
  beforeEach(() => { files = new Map(); fail = undefined; port = connect(); });
  async function save(value: string) {
    const store = new AbsBaselineStore(port, scope), doc = document(value), abi = JSON.stringify(doc), generation = crypto.randomUUID();
    const projection = await createAbsProjection(doc.pages[0].content, { document: doc, scope, generation,
      baselineRef: absBaselineKey(generation), savedAbiHash: await hashAbsText(absJson(doc)) });
    await store.stage({ projection, mode: 'import', inputAbs: projection.abs, abi, expected: await store.captureDisk() });
    return { store, generation, abi, projection, commit: () => store.commit(generation, () => {}, async (text, hash, storage) => {
      if (!await storage.replace('project.abi', hash, text)) throw new Error('CAS');
    }) };
  }
  async function operation(kind: 'runtime-rebuild' | 'abs-apply' = 'runtime-rebuild') {
    const journal = new AbsOperationJournal(port, project);
    const complete = document('unsaved last edit');
    const disk = await new AbsBaselineStore(port, scope).captureDisk();
    const candidate = { source: 'retained unapplied candidate', generation: 'original-generation', hash: await hashAbsText('retained unapplied candidate') };
    const id = await journal.begin({ kind, document: complete, disk, candidate }, () => {});
    return { journal, complete, disk, candidate, id };
  }
  it('discovers the exact complete unsaved pre-rebuild view after a cold reconnect without saving/applying it', async () => {
    await (await save('saved')).commit();
    const old = await operation(); port = connect();
    const recovered = await recoverAbsProjectOperation(port, project, () => {});
    expect(recovered).toEqual(jasmine.objectContaining({ operationId: old.id, document: old.complete, candidateApplied: false }));
    expect(JSON.parse(files.get('project.abi')!).pages[0].content.blocks.blocks[0].fields.TEXT).toBe('saved');
    expect((await new AbsOperationJournal(port, project).inspect())!.candidate).toEqual(old.candidate);
    await new AbsOperationJournal(port, project).restored(old.id, () => {});
    expect((await recoverAbsProjectOperation(connect(), project, () => {}))!.document).toEqual(old.complete);
    await (await save('explicitly saved recovered view')).commit();
    expect(await recoverAbsProjectOperation(connect(), project, () => {})).toBeNull();
  });
  it('recovers a complete retained operation after moving its unchanged project directory without treating its old path as corruption', async () => {
    const saved = await save('saved'); await saved.commit(); const retained = await operation();
    const moved = 'moved-same-project';
    const recovered = await recoverAbsProjectOperation(connect(), moved, () => {});
    expect(recovered!.document).toEqual(retained.complete); expect(recovered!.candidateApplied).toBeFalse();
    expect(files.get('project.abi')).toBe(saved.abi);
    expect((await new AbsOperationJournal(connect(), moved).inspect())!.candidate).toEqual(retained.candidate);
  });
  it('resumes a moved-view handoff after a crash following metadata commit without losing the old operation bytes', async () => {
    const saved = await save('saved'); await saved.commit(); const retained = await operation();
    const oldSnapshot = files.get(`recoveries/operation-${retained.id}.json`)!, oldPointer = files.get('operation.json');
    const moved = 'moved-same-project'; fail = 'operation.json';
    await expectAsync(recoverAbsProjectOperation(connect(), moved, () => {})).toBeRejected(); fail = undefined;
    expect(files.get('operation.json')).toBe(oldPointer); expect(files.get(`recoveries/operation-${retained.id}.json`)).toBe(oldSnapshot);
    expect((await new AbsBaselineStore(connect(), { projectKey: moved, pageId: 'main' }).loadCommitted())!.map.scope.projectKey).toBe(moved);
    const restored = await recoverAbsProjectOperation(connect(), moved, () => {});
    expect(restored!.document).toEqual(retained.complete); expect(restored!.candidateApplied).toBeFalse();
    const archive = [...files].find(([key]) => key.startsWith('recoveries/location-'))!;
    expect(JSON.parse(archive[1]).snapshot).toBe(oldSnapshot); expect(JSON.parse(archive[1]).pointer).toBe(oldPointer);
    expect(files.get('project.abi')).toBe(saved.abi);
  });
  it('keeps a newer complete commit after its cleanup gap followed by a directory move instead of restoring or gating on the old view', async () => {
    for (const value of ['latest committed program', 'previous saved']) {
      files = new Map(); port = connect();
      await (await save('previous saved')).commit(); const retained = await operation('abs-apply');
      const latest = await save(value); await latest.commit(); const original = files.get(`recoveries/operation-${retained.id}.json`);
      const moved = 'moved-same-project';
      expect(await recoverAbsProjectOperation(connect(), moved, () => {})).toBeNull();
      expect(files.get('project.abi')).toBe(latest.abi); expect(await new AbsOperationJournal(connect(), moved).inspect()).toBeNull();
      expect(files.get(`recoveries/operation-${retained.id}.json`)).toBe(original);
      expect((await new AbsBaselineStore(connect(), { projectKey: moved, pageId: 'main' }).loadCommitted())!.document).toEqual(document(value));
      expect(JSON.parse(files.get('operation.json')!).recovery).toEqual({ version: 1, project: moved,
        viewRetired: true, candidateApplied: false, originalApplicationResult: 'unknown' });
    }
  });
  it('does not accept a fabricated foreign-project label without a matching checksum-verified original scope', async () => {
    await (await save('saved')).commit(); const retained = await operation();
    const key = `recoveries/operation-${retained.id}.json`, record = JSON.parse(files.get(key)!);
    record.project = 'unrelated-source'; const text = absJson(record), pointer = JSON.parse(files.get('operation.json')!);
    pointer.hash = await hashAbsText(text); files.set(key, text); files.set('operation.json', absJson(pointer));
    const before = [...files];
    await expectAsync(recoverAbsProjectOperation(connect(), 'moved-same-project', () => {}))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_OPERATION_LOCATION_UNPROVEN' }));
    expect([...files]).toEqual(before);
  });
  it('does not migrate a retained view across a competing saved source or a new unapplied disk edit', async () => {
    for (const key of ['project.abi', 'project.abs']) {
      files = new Map(); port = connect(); await (await save('saved')).commit(); await operation();
      files.set(key, key === 'project.abi' ? JSON.stringify(document('new external primary')) : files.get(key)! + '\n# another pending writer');
      const before = [...files];
      await expectAsync(recoverAbsProjectOperation(connect(), 'moved-same-project', () => {}))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_OPERATION_LOCATION_UNPROVEN' }));
      expect([...files]).toEqual(before);
    }
  });
  it('does not relocate an unknown pending transaction or clear its old scope', async () => {
    await (await save('saved')).commit(); await operation(); files.set('prepared.json', '{unknown original transaction}');
    const before = [...files];
    await expectAsync(recoverAbsProjectOperation(connect(), 'moved-same-project', () => {}))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_BASELINE_CORRUPT' }));
    expect([...files]).toEqual(before);
  });
  it('keeps a competing writer before the moved-view archive instead of adopting it as the migration source', async () => {
    await (await save('saved')).commit(); await operation();
    const external = JSON.stringify(document('concurrent complete source')), before = [...files];
    let inspectedSource = false, raced = false;
    const racing: AbsSyncStoragePort = {
      read: key => {
        if (key === 'committed.json') inspectedSource = true;
        return port.read(key);
      },
      withLock: operation => {
        if (inspectedSource && !raced) { raced = true; files.set('project.abi', external); }
        return port.withLock(operation);
      },
    };
    await expectAsync(recoverAbsProjectOperation(racing, 'moved-same-project', () => {}))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_OPERATION_CONFLICT' }));
    expect(raced).toBeTrue();
    expect(files.get('project.abi')).toBe(external);
    expect([...files].filter(([key]) => key !== 'project.abi')).toEqual(before.filter(([key]) => key !== 'project.abi'));
  });
  for (const stage of ['project.abi', 'project.abs', 'project.abs.map.json', 'committed.json', 'prepared.json']) {
    it(`converges a save interrupted at ${stage} without replaying the candidate`, async () => {
      await (await save('old')).commit();
      const next = await save('new');
      // prepared.json failure here occurs at creation; all other failures occur after the journal exists.
      fail = stage; await next.commit().catch(() => undefined); fail = undefined;
      port = connect();
      await settleAbsProjectTransaction(port, project, () => {});
      expect(files.has('prepared.json')).toBeFalse();
      const expected = ['project.abi', 'prepared.json'].includes(stage) ? 'old' : 'new';
      expect(JSON.parse(files.get('project.abi')!).pages[0].content.blocks.blocks[0].fields.TEXT).toBe(expected);
      expect((await new AbsBaselineStore(port, scope).loadCommitted())!.document).toEqual(document(expected));
    });
  }
  it('does not restore a pre-operation view over an applied commit whose response was lost', async () => {
    await (await save('saved')).commit(); await operation('abs-apply'); await (await save('applied')).commit();
    port = connect(); expect(await recoverAbsProjectOperation(port, project, () => {})).toBeNull();
    expect(JSON.parse(files.get('project.abi')!).pages[0].content.blocks.blocks[0].fields.TEXT).toBe('applied');
  });
  it('preserves damaged primary bytes and recovers only the exact retained saved source', async () => {
    const first = await save('saved'); await first.commit(); await operation();
    files.set('project.abi', '{truncated');
    const result = await recoverAbsProjectOperation(connect(), project, () => {});
    expect(result!.document).toEqual(document('unsaved last edit')); expect(files.get('project.abi')).toBe(first.abi);
    const archive = [...files].find(([key]) => key.startsWith('recoveries/damaged-') || key.startsWith('recoveries/primary-'))!;
    expect(JSON.parse(archive[1]).disk.abi).toBe('{truncated');
  });
  it('never overwrites a newer valid primary or silently discards a corrupt journal', async () => {
    await (await save('saved')).commit(); await operation(); files.set('project.abi', JSON.stringify(document('external newer')));
    const before = [...files];
    await expectAsync(recoverAbsProjectOperation(connect(), project, () => {})).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_OPERATION_SOURCE_CHANGED' }));
    expect([...files]).toEqual(before);
    files.set('prepared.json', '{damaged'); const corrupt = [...files];
    await expectAsync(settleAbsProjectTransaction(connect(), project, () => {})).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_BASELINE_CORRUPT' }));
    expect([...files]).toEqual(corrupt);
  });
  it('cancellation before ABI commit abandons only that transaction and keeps the full candidate snapshot', async () => {
    await (await save('saved')).commit(); const retained = await operation('abs-apply');
    const pending = await save('candidate'); fail = 'project.abi'; await pending.commit(); fail = undefined;
    await settleAbsProjectTransaction(connect(), project, () => {});
    expect((await new AbsOperationJournal(connect(), project).inspect())!.candidate).toEqual(retained.candidate);
    expect(JSON.parse(files.get('project.abi')!).pages[0].content.blocks.blocks[0].fields.TEXT).toBe('saved');
  });
  it('retains lineage through ordinary edits/restarts without granting any document mutation capability', async () => {
    const lineage = { version: 1 as const, project, sourceProject: 'source', operationId: crypto.randomUUID() };
    await rememberAbsRecoveryLineage(port, lineage, () => {});
    files.set('project.abi', JSON.stringify(document('normal edit')));
    expect(await readAbsRecoveryLineage(connect(), project)).toEqual(lineage);
    expect((await readAbsRecoveryLineage(connect(), project) as any).abiHash).toBeUndefined();
    const before = [...files];
    await expectAsync(rememberAbsRecoveryLineage(connect(), { ...lineage, sourceProject: 'unrelated' }, () => {})).toBeRejected();
    expect([...files]).toEqual(before);
  });

  async function prepareApplication(reservations?: OriginalRequestAdmissions) {
    const previous = await save('previous'); await previous.commit();
    const source = 'exact complete candidate', requestId = 'original-apply-request-001';
    const validation = { version: 2, requestId, base: (await generationEvidence(previous.projection, previous.abi)).binding,
      candidate: { hash: await hashAbsText(source), bytes: source.length }, workspaceRevision: 1,
      sourceEdits: { exact: 'full original source edit payload is retained' } };
    const journal = new AbsOperationJournal(port, project);
    await reservations?.reserveApplication(requestId, validation.candidate.hash, () => {});
    const id = await journal.begin({ kind: 'abs-apply', document: document('unsaved before'), disk: await previous.store.captureDisk(),
      candidate: { source, generation: previous.generation, hash: validation.candidate.hash }, application: { requestId, validation } }, () => {});
    const next = await save('requested candidate');
    const outcome = { publication: { status: 'COMMITTED', generation: next.generation, abiSaved: true, absMirrored: true, mapPublished: true },
      appliedRevision: 2, requiresReload: false, evidence: await generationEvidence(next.projection, next.abi), abs: next.projection.abs,
      historyBase: { hash: 'original history hash', inputAbsHash: 'original input hash', completeSnapshot: document('unsaved before') } };
    await new AbsApplicationJournal(port, project).stage(id, validation, outcome, () => {});
    return { id, requestId, next, validation, outcome };
  }
  it('restores a moved unsaved view while its old unknown apply request remains pending and never becomes a new-root success', async () => {
    const original = await prepareApplication(), key = `recoveries/request-${(await hashAbsText(original.requestId)).slice(7)}.json`;
    const oldIndex = files.get(key), saved = files.get('project.abi'), moved = 'moved-same-project';
    const restored = await recoverAbsProjectOperation(connect(), moved, () => {});
    expect(restored!.document).toEqual(document('unsaved before')); expect(restored!.candidateApplied).toBeFalse();
    const current = (await new AbsOperationJournal(connect(), moved).inspect())!;
    expect(current.candidate!.source).toBe('exact complete candidate'); expect(current.application).toBeUndefined();
    expect(files.get(key)).toBe(oldIndex); expect(files.get('project.abi')).toBe(saved);
    expect(files.has(`recoveries/application-commit-${original.id}.json`)).toBeFalse();
    expect((await new AbsApplicationJournal(connect(), project).observe(original.requestId, () => {})).result.code)
      .toBe('ABS_APPLY_OBSERVATION_PENDING');
  });
  it('observes an exact COMMITTED application after reply loss without writing or applying again', async () => {
    const original = await prepareApplication(); await original.next.commit();
    const before = [...files], observed = await new AbsApplicationJournal(connect(), project).observe(original.requestId, () => {});
    expect(observed.result.ok).toBeTrue(); expect(observed.result.receipt.sourceEdits).toEqual(original.validation.sourceEdits);
    expect(observed.result.historyBase).toEqual(original.outcome.historyBase);
    expect(observed.result.applicationObservation.current).toBeTrue(); expect([...files]).toEqual(before);
  });
  it('never withdraws an indexed ABS application whose committed response was lost', async () => {
    port = { ...port, attachment: { version: 1, root: project, identity: { dev: '1', ino: '2', birthtimeNs: '3' } },
      executor: { version: 1, hostPid: 101, storagePid: 102, instanceId: 'test', processIdentity: 'test-process', bootId: 'test-boot' } };
    const admissions = new OriginalRequestAdmissions(port, project);
    const original = await prepareApplication(admissions);
    await original.next.commit();
    const before = [...files];
    expect(await admissions.cancelUnstartedApplication(original.requestId, original.validation.candidate.hash, 101, () => {}))
      .toBe('pending');
    const observed = await new AbsApplicationJournal(port, project).observe(original.requestId, () => {}, 101);
    expect(observed.result).toEqual(jasmine.objectContaining({ ok: true,
      publication: jasmine.objectContaining({ status: 'COMMITTED', generation: original.next.generation }),
      applicationObservation: jasmine.objectContaining({ requestId: original.requestId, resultKnown: true }),
    }));
    expect([...files]).toEqual(before);
  });
  it('recovers the commit-to-receipt crash gap and keeps historical proof through later editing', async () => {
    const original = await prepareApplication(); fail = 'project.abs.map.json'; await original.next.commit(); fail = undefined;
    const before = [...files], pending = await new AbsApplicationJournal(connect(), project).observe(original.requestId, () => {});
    expect(pending.result.code).toBe('ABS_APPLY_OBSERVATION_PENDING'); expect([...files]).toEqual(before);
    expect(await recoverAbsProjectOperation(connect(), project, () => {})).toBeNull();
    await (await save('newer user edit')).commit();
    const changed = [...files], observed = await new AbsApplicationJournal(connect(), project).observe(original.requestId, () => {});
    expect(observed.result.ok).toBeTrue(); expect(observed.result.applicationObservation.current).toBeFalse();
    expect(observed.result.receipt.output).toEqual(original.outcome.evidence); expect([...files]).toEqual(changed);
  });
  it('does not equate staged metadata or current readiness with a committed application', async () => {
    const original = await prepareApplication(), before = [...files];
    const observed = await new AbsApplicationJournal(connect(), project).observe(original.requestId, () => {});
    expect(observed.result.code).toBe('ABS_APPLY_OBSERVATION_PENDING'); expect([...files]).toEqual(before);
    expect((await new AbsApplicationJournal(connect(), project).observe('different-original-request', () => {})).result.code).toBe('ABS_APPLY_OBSERVATION_UNKNOWN');
    await expectAsync(new AbsOperationJournal(port, project).begin({ kind: 'abs-apply', document: document('another'),
      disk: await original.next.store.captureDisk(), application: { requestId: original.requestId, validation: original.validation } }, () => {})).toBeRejected();
  });
  async function interruptedHistorySave() {
    const guard = () => {};
    const attachment = { version: 1 as const, root: project, identity: { dev: '1', ino: '2', birthtimeNs: '3' } };
    const executor = { version: 1 as const, hostPid: 101, storagePid: 102, instanceId: 'old', processIdentity: 'old', bootId: 'boot' };
    port = { ...port, attachment, executor };
    const saved = await save('previous saved'); await saved.commit();
    const disk = await saved.store.captureDisk();
    const request = { version: 2 as const, operation: 'history_restore' as const, requestId: 'pub2-cold-history-restore',
      inputDigest: await hashAbsText('exact original history request') };
    const original = await new AbsOperationJournal(port, project).beginDocumentSave({ request,
      document: document('pre-navigation view'), disk }, guard);
    expect(original.created).toBeTrue();
    const reconnect = (exited: boolean) => ({ ...connect(), attachment,
      executor: { ...executor, hostPid: 201, storagePid: 202, instanceId: 'new', processIdentity: 'new' },
      observeExecutor: async (owner: typeof executor) => {
        expect(owner).toEqual(executor);
        return exited ? { version: 1 as const, state: 'exited' as const, reason: 'process-exited' as const }
          : { version: 1 as const, state: 'active' as const, reason: 'process-matched' as const };
      },
    });
    return { request, ref: original.ref, disk, guard, reconnect };
  }
  it('seals the original cold History request after view restoration without publishing its target', async () => {
    const { request, ref, disk, guard, reconnect } = await interruptedHistorySave();
    const observer = reconnect(true), journal = new AbsOperationJournal(observer, project);
    const applications = new AbsApplicationJournal(observer, project);
    expect(await journal.settleRestoredHistorySave(ref, guard)).toBeFalse();
    expect((await recoverAbsProjectOperation(observer, project, guard))?.document).toEqual(document('pre-navigation view'));
    await journal.restored(ref.operationId, guard);
    expect((await applications.observeNativeSave(request, guard)).state).toBe('pending');

    expect(await journal.settleRestoredHistorySave(ref, guard)).toBeTrue();
    const terminal = { state: 'completed' as const, ref, current: false, result: jasmine.objectContaining({
      publication: { status: 'NOT_COMMITTED' as const }, code: 'ABS_HISTORY_COLD_ROLLBACK', projectSaved: false,
    }) };
    expect(await applications.observeNativeSave(request, guard)).toEqual(terminal);
    expect(await journal.settleRestoredHistorySave(ref, guard)).toBeFalse();
    expect(await new AbsBaselineStore(observer, scope).captureDisk()).toEqual(disk);
    expect(files.has(`recoveries/application-commit-${ref.operationId}.json`)).toBeFalse();

    port = observer;
    await (await save('later user edit')).commit();
    expect(await applications.observeNativeSave(request, guard)).toEqual(terminal);
  });
  it('keeps a recovered History result pending for a live writer or changed original source', async () => {
    const { request, ref, disk, guard, reconnect } = await interruptedHistorySave();
    const observer = reconnect(false), journal = new AbsOperationJournal(observer, project);
    await journal.restored(ref.operationId, guard);
    expect(await journal.settleRestoredHistorySave(ref, guard)).toBeFalse();

    const cold = reconnect(true), coldJournal = new AbsOperationJournal(cold, project);
    files.set('project.abs', 'independent author draft');
    expect(await coldJournal.settleRestoredHistorySave(ref, guard)).toBeFalse();
    expect((await new AbsApplicationJournal(cold, project).observeNativeSave(request, guard)).state).toBe('pending');
    expect(files.get('project.abs')).toBe('independent author draft');
    files.set('project.abs', disk.abs!);
    expect(await coldJournal.settleRestoredHistorySave(ref, guard)).toBeTrue();
  });
  it('seals restored History before advancing to the next save, without observing it first', async () => {
    const { request, ref, disk, guard, reconnect } = await interruptedHistorySave();
    const observer = reconnect(true), journal = new AbsOperationJournal(observer, project);
    await journal.restored(ref.operationId, guard);
    await journal.begin({ kind: 'document-save', document: document('next user save'), disk }, guard);
    expect(await new AbsApplicationJournal(observer, project).observeNativeSave(request, guard)).toEqual({
      state: 'completed', ref, current: false, result: jasmine.objectContaining({
        publication: { status: 'NOT_COMMITTED' }, code: 'ABS_HISTORY_COLD_ROLLBACK',
      }),
    });
  });
  it('seals the exact staged preimage only after cold native readback and original writer exit', async () => {
    const guard = () => {};
    const attachment = { version: 1 as const, root: project, identity: { dev: '1', ino: '2', birthtimeNs: '3' } };
    const executor = { version: 1 as const, hostPid: 101, storagePid: 102, instanceId: 'old', processIdentity: 'old', bootId: 'boot' };
    port = { ...port, attachment, executor };
    const previous = await save('previous'); await previous.commit();
    const next = await save('requested candidate'), disk = await previous.store.captureDisk(), committed = files.get('committed.json');
    const source = next.projection.abs, requestId = 'cold-staged-application-001', complete = document('unsafe to lose');
    const validation = { version: 2, requestId,
      base: { ...(await generationEvidence(previous.projection, previous.abi)).binding, generation: 'unsaved-working-base' },
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).length }, workspaceRevision: 1,
      workingCandidate: { version: 1, id: crypto.randomUUID(), revisionHash: 'a'.repeat(64) } };
    await new OriginalRequestAdmissions(port, project).reserveApplication(requestId, validation.candidate.hash, guard);
    const input = { kind: 'abs-apply' as const, document: complete, disk,
      candidate: { source, hash: validation.candidate.hash, generation: validation.base.generation }, application: { requestId, validation } };
    const id = await new AbsOperationJournal(port, project).begin(input, guard);
    const outcome = {
      evidence: await generationEvidence(next.projection, next.abi), publication: { status: 'COMMITTED', generation: next.generation },
    };
    await port.withLock(storage => new AbsApplicationJournal(port, project).stage(id, validation, outcome, guard, storage));
    const ancestry = spyOn(AbsBaselineStore.prototype, 'inspectCommittedAncestor').and.callThrough();
    let exited = false;
    port = { ...connect(), attachment, executor: { ...executor, hostPid: 201, storagePid: 202, instanceId: 'new', processIdentity: 'new' },
      observeExecutor: async original => {
        expect(original).toEqual(executor);
        return exited ? { version: 1, state: 'exited', reason: 'process-exited' } : { version: 1, state: 'active', reason: 'process-matched' };
      } };
    const journal = new AbsOperationJournal(port, project), application = new AbsApplicationJournal(port, project);
    expect((await recoverAbsProjectOperation(port, project, guard))!.document).toEqual(complete);
    await journal.restored(id, guard);
    await journal.recordRestoredApplication(id, guard, async () => { throw new Error('live writer must not readback'); });
    expect((await application.observe(requestId, guard)).result.publication.status).toBe('UNKNOWN');
    exited = true;
    await expectAsync(journal.recordRestoredApplication(id, guard, async () => { throw new Error('different document'); })).toBeRejected();
    expect((await application.observe(requestId, guard)).result.publication.status).toBe('UNKNOWN');
    await journal.recordRestoredApplication(id, guard, async () => { files.set('project.abs', 'external edit during readback'); });
    expect(files.has(`recoveries/application-result-${id}.json`)).toBeFalse();
    files.set('project.abs', disk.abs!);
    await journal.recordRestoredApplication(id, guard, async recovered => expect(recovered).toEqual(complete));
    const original = (await application.observe(requestId, guard, executor.hostPid)).result;
    expect(original).toEqual(jasmine.objectContaining({ code: 'ABS_APPLICATION_COLD_ROLLBACK', publication: { status: 'NOT_COMMITTED' },
      application: { status: 'ROLLED_BACK', requestId }, candidateApplied: false,
      applicationObservation: jasmine.objectContaining({ requestId, resultKnown: true, current: false }),
      publicationObservation: jasmine.objectContaining({ executor, observer: { hostPid: 201 }, current: false, durable: true }),
    }));
    expect(ancestry).not.toHaveBeenCalled();
    expect(files.get('committed.json')).toBe(committed);
    expect(await previous.store.captureDisk()).toEqual(disk);
    expect(files.has(`recoveries/application-commit-${id}.json`)).toBeFalse();
    await expectAsync(journal.begin(input, guard)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_APPLY_REQUEST_ALREADY_RECORDED' }));
    await (await save('newer user edit')).commit();
    const later = [...files];
    expect((await application.observe(requestId, guard, executor.hostPid)).result).toEqual(original);
    expect([...files]).toEqual(later);
  });
  it('proves an unacknowledged historical commit from verified successor pointer lineage', async () => {
    const original = await prepareApplication(); await original.next.commit();
    // Another cooperative writer advances the source before the response is sealed.
    await (await save('newer concurrent source')).commit();
    const before = [...files], observed = await new AbsApplicationJournal(connect(), project).observe(original.requestId, () => {});
    expect(observed.result.ok).toBeTrue(); expect(observed.result.applicationObservation.current).toBeFalse();
    expect(observed.result.receipt.output).toEqual(original.outcome.evidence); expect([...files]).toEqual(before);
  });
  it('observes the original unacknowledged apply after 258 later normal saves without replay or current-state claims', async () => {
    const original = await prepareApplication(); await original.next.commit();
    for (let index = 0; index < 258; index++) await (await save(`later user edit ${index}`)).commit();
    const before = [...files], observed = await new AbsApplicationJournal(connect(), project).observe(original.requestId, () => {});
    expect(observed.result.ok).toBeTrue(); expect(observed.result.applicationObservation.current).toBeFalse();
    expect(observed.result.receipt.output).toEqual(original.outcome.evidence); expect([...files]).toEqual(before);
    expect(files.has(`recoveries/application-commit-${original.id}.json`)).toBeFalse();
  }, 30000);
  it('reconstructs missing private baseline metadata from matching complete public source without changing the saved ABI', async () => {
    const original = await save('complete'); await original.commit();
    files.delete(absBaselineKey(original.generation)); const abi = files.get('project.abi');
    expect((await inspectAbsBaselineRecovery(connect(), project))!.source).toBe('public-generation');
    const repaired = await recoverAbsBaseline(connect(), project, () => {});
    expect(repaired.changed).toBeTrue(); expect(files.get('project.abi')).toBe(abi);
    expect((await new AbsBaselineStore(connect(), scope).loadCommitted())!.document).toEqual(document('complete'));
    expect([...files.keys()].some(key => key.startsWith('recoveries/baseline-'))).toBeTrue();
  });
  it('restores a corrupt primary only from verified committed content and preserves damaged bytes', async () => {
    const original = await save('complete'); await original.commit(); files.set('project.abi', '{interrupted');
    expect((await inspectAbsBaselineRecovery(connect(), project))!.source).toBe('saved-document');
    await recoverAbsBaseline(connect(), project, () => {});
    expect(files.get('project.abi')).toBe(original.abi);
    const archive = [...files].find(([key]) => key.startsWith('recoveries/primary-'))!;
    expect(JSON.parse(archive[1]).disk.abi).toBe('{interrupted');
  });
  it('never repairs a missing baseline by consuming a competing public draft', async () => {
    const original = await save('complete'); await original.commit(); files.delete(absBaselineKey(original.generation));
    files.set('project.abs', original.projection.abs.replace('TEXT="complete"', 'TEXT="unapplied draft"'));
    const before = [...files]; expect(await inspectAbsBaselineRecovery(connect(), project)).toBeNull();
    await expectAsync(recoverAbsBaseline(connect(), project, () => {})).toBeRejected(); expect([...files]).toEqual(before);
  });
  it('keeps the unsaved complete view across a metadata-only baseline repair and another restart', async () => {
    const original = await save('saved'); await original.commit(); const retained = await operation();
    files.delete(absBaselineKey(original.generation));
    const recovered = await recoverAbsProjectOperation(connect(), project, () => {});
    expect(recovered!.document).toEqual(retained.complete);
    expect(files.get('project.abi')).toBe(original.abi);
    await new AbsOperationJournal(connect(), project).restored(retained.id, () => {});
    expect((await recoverAbsProjectOperation(connect(), project, () => {}))!.document).toEqual(retained.complete);
    await (await save('user explicitly saved')).commit();
    expect(await recoverAbsProjectOperation(connect(), project, () => {})).toBeNull();
  });
  it('recovers a kill exactly after metadata commit and before operation source re-anchor', async () => {
    const original = await save('saved B'); await original.commit(); const retained = await operation();
    files.delete(absBaselineKey(original.generation));
    await recoverAbsBaseline(connect(), project, () => {});
    // No reanchorSource call: the host exits at this exact boundary.
    const recovered = await recoverAbsProjectOperation(connect(), project, () => {});
    expect(recovered!.document).toEqual(retained.complete); expect(files.get('project.abi')).toBe(original.abi);
    await new AbsOperationJournal(connect(), project).restored(retained.id, () => {});
    expect((await recoverAbsProjectOperation(connect(), project, () => {}))!.document).toEqual(retained.complete);
  });
  it('retains this save input rather than an older recovery view when a byte-identical save is interrupted', async () => {
    const saved = await save('saved B'); await saved.commit(); const older = await operation();
    await older.journal.restored(older.id, () => {});
    const saveJournal = new AbsOperationJournal(connect(), project);
    const id = await saveJournal.begin({ kind: 'document-save', document: document('saved B'), disk: await saved.store.captureDisk() }, () => {});
    expect((await recoverAbsProjectOperation(connect(), project, () => {}))!.document).toEqual(document('saved B'));
    // No ABI/pointer mutation is necessary; the verified acknowledgement CAS
    // itself is the no-op save point.
    await saveJournal.finishUnchangedSave(id, await saved.store.captureDisk(), () => {});
    expect(await recoverAbsProjectOperation(connect(), project, () => {})).toBeNull();
  });
  it('rejects a forged metadata-only marker when the saved source would change', async () => {
    await (await save('saved')).commit(); const next = await save('changed');
    const store = new AbsBaselineStore(connect(), scope), expected = await store.captureDisk();
    const generation = crypto.randomUUID(), projection = await createAbsProjection(next.projection.workspace, {
      document: next.projection.document, scope, generation, baselineRef: absBaselineKey(generation),
      savedAbiHash: next.projection.map.savedAbiHash });
    const before = [...files];
    await expectAsync(store.stage({ projection, mode: 'import', inputAbs: projection.abs, abi: next.abi, expected, metadataOnly: true }))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_GENERATION_INVALID' }));
    expect([...files]).toEqual(before);
  });
  it('never reanchors an obsolete unsaved view across a real save merely because ABI bytes equal its old source again', async () => {
    await (await save('saved B')).commit(); const retained = await operation();
    await (await save('different real save')).commit(); await (await save('saved B')).commit();
    expect(await retained.journal.reanchorSource(retained.id, () => {})).toBeFalse();
    expect(await recoverAbsProjectOperation(connect(), project, () => {})).toBeNull();
  });
  it('retains conflict evidence when a real intervening commit is missing and metadata recovery cannot prove the old view lineage', async () => {
    await (await save('saved B')).commit(); const retained = await operation();
    const later = await save('saved B'); await later.commit(); files.delete(absBaselineKey(later.generation));
    await recoverAbsBaseline(connect(), project, () => {});
    const before = files.get('operation.json');
    await expectAsync(retained.journal.reanchorSource(retained.id, () => {})).toBeRejected();
    expect(files.get('operation.json')).toBe(before);
    expect((await retained.journal.inspect())!.document).toEqual(retained.complete);
  });
  it('does not acknowledge a byte-identical save when another source writer wins before its save point', async () => {
    const old = await save('saved B'); await old.commit();
    const journal = new AbsOperationJournal(connect(), project), expected = await old.store.captureDisk();
    const id = await journal.begin({ kind: 'document-save', document: document('saved B'), disk: expected }, () => {});
    await (await save('concurrent C')).commit(); const before = files.get('operation.json');
    await expectAsync(journal.finishUnchangedSave(id, expected, () => {})).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DISK_CONFLICT' }));
    expect(files.get('operation.json')).toBe(before);
    expect(JSON.parse(files.get('project.abi')!).pages[0].content.blocks.blocks[0].fields.TEXT).toBe('concurrent C');
  });
  it('loads a committed apply after reply loss and metadata repair instead of restoring its older pre-apply view', async () => {
    const original = await prepareApplication(); await original.next.commit(); files.delete(absBaselineKey(original.next.generation));
    expect(await recoverAbsProjectOperation(connect(), project, () => {})).toBeNull();
    expect(JSON.parse(files.get('project.abi')!).pages[0].content.blocks.blocks[0].fields.TEXT).toBe('requested candidate');
  });
});
