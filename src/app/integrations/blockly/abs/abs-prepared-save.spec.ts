import { AbsWorkspaceSyncService } from './abs-workspace-sync.service';
import { prepareBlocklySave, commitPreparedBlocklySave, PreparedBlocklySave } from '../../../editors/blockly-editor/services/prepared-project-save';
import { _ProjectService } from '../../../editors/blockly-editor/services/project.service';
import { projectDataRuntime, ProjectDataStore, materializeGenericProjectDataValues } from '@domain/project/public-api';
import { SerialOperationQueue } from '@shared/public-api';
import { BlocklyProjectRevision } from '../../../editors/blockly-editor/services/blockly-project-revision';
import { hashAbsText } from './abs-identity-map';
import { BlocklyWorkspaceEditGate } from '../../../editors/blockly-editor/services/blockly-workspace-edit-lease';

describe('prepared Blockly save boundary', () => {
  const document = () => ({ schemaVersion: 1, activePageId: 'main', openedPageIds: ['main'],
    pages: [{ id: 'main', title: 'Main', content: { blocks: { blocks: [] } } }, { id: 'other', title: 'Other', content: {} }],
    sharedModel: { procedureBlocks: [] } });
  let disk: Map<string, string>;
  let files: any;
  const prepared: PreparedBlocklySave = { abiText: '{"saved":true}', documentText: '{}' };
  beforeEach(() => {
    disk = new Map([['D:/project/project.abi', 'original']]);
    files = {
      projectProgramPublicationVersion: 1, nativeSaveReceiptVersion: 2, projectSyncStorageVersion: 2,
      openProjectSyncStorage: jasmine.createSpy('openStorage').and.throwError('Unexpected native storage call'),
      existsSync: path => disk.has(path), readFileSync: path => disk.get(path),
      writeFileSync: jasmine.createSpy('write').and.callFake((path, content) => disk.set(path, content)),
      replaceProjectText: jasmine.createSpy('publish').and.callFake(async (request, assertCurrent) => {
        const path = `${request.projectPath}/${request.fileName}`;
        const hash = await hashAbsText(request.content);
        const previous = disk.get(path) ?? null;
        const expected = previous === null ? null : await hashAbsText(previous);
        try {
          assertCurrent();
          if (expected !== request.expectedHash) return { status: 'CONFLICT', error: 'external edit' };
          files.writeFileSync(path, request.content);
          return { status: 'COMMITTED', hash };
        } catch (error) { return { status: 'NOT_COMMITTED', error: error.message }; }
      }),
    };
  });
  it('captures a detached document once and returns immutable prepared bytes', async () => {
    const source = document();
    const store = { collectReferences: () => [], validateReferences: async () => ({ valid: true, issues: [] }) };
    const runtime = { flushPending: async () => { source.pages[1].title = 'later edit'; }, getStore: () => store } as any;
    const result = await prepareBlocklySave(source, value => value, () => undefined, runtime);
    expect(JSON.parse(result.abiText).pages[1].title).toBe('Other');
    expect(JSON.parse(result.documentText).pages[1].title).toBe('Other');
    expect(Object.isFrozen(result)).toBeTrue();
  });
  it('stops after asynchronous validation when the source revision changes', async () => {
    let current = true;
    const runtime = { flushPending: async () => undefined, getStore: () => ({ collectReferences: () => [],
      validateReferences: async () => { current = false; return { valid: true, issues: [] }; } }) } as any;
    await expectAsync(prepareBlocklySave(document(), value => value, () => { if (!current) throw new Error('stale'); }, runtime)).toBeRejectedWithError('stale');
  });
  it('saves inactive-page serializer resources and restores them for loading/dirty comparison', async () => {
    const source = document();
    const payload = { modelId: 'opaque', records: ['😀'.repeat(10000)] };
    source.pages[1].content = { serializer: payload } as any;
    const ref = { $ailyData: { schemaVersion: 1, id: `sha256:${'a'.repeat(64)}`, codec: 'canonical-json-v1',
      logicalType: 'json', storage: 'raw-v1', rawLength: 40000, storedLength: 40000 } };
    const store = { collectReferences: ProjectDataStore.prototype.collectReferences,
      validateReferences: jasmine.createSpy('validate').and.resolveTo({ valid: true, issues: [] }) };
    const runtime = { put: jasmine.createSpy('put').and.resolveTo(ref), flushPending: async () => undefined, getStore: () => store } as any;
    const result = await prepareBlocklySave(source, value => value, () => undefined, runtime);
    expect(result.abiText.length).toBeLessThan(2000);
    expect(store.validateReferences).toHaveBeenCalledOnceWith([ref]);
    await commitPreparedBlocklySave('D:/project', result, 'original', files, () => undefined);
    const saved = JSON.parse(disk.get('D:/project/project.abi')!);
    expect(await materializeGenericProjectDataValues(saved, { resolve: async <T>() => payload as T })).toEqual(source);
    expect(JSON.parse(result.documentText)).toEqual(source);
  });
  it('stops before another resource write if the source changes between oversized payloads', async () => {
    let current = true;
    const source = document();
    source.pages[1].content = { first: 'x'.repeat(40000), second: 'y'.repeat(40000) } as any;
    const put = jasmine.createSpy('put').and.callFake(async () => { current = false; return {}; });
    const runtime = { put } as any;
    await expectAsync(prepareBlocklySave(source, value => value, () => { if (!current) throw new Error('stale'); }, runtime)).toBeRejectedWithError('stale');
    expect(put).toHaveBeenCalledTimes(1);
  });
  it('commits exact prepared bytes without calling a workspace serializer', async () => {
    await commitPreparedBlocklySave('D:/project', prepared, 'original', files, () => undefined);
    expect(disk.get('D:/project/project.abi')).toBe(prepared.abiText);
    expect(disk.size).toBe(1);
  });
  it('retains concurrent ABI edits when the host rejects the expected hash', async () => {
    await expectAsync(commitPreparedBlocklySave('D:/project', prepared, 'older', files, () => undefined)).toBeRejected();
    expect(files.writeFileSync).not.toHaveBeenCalled();
    files.replaceProjectText.and.callFake(async () => { disk.set('D:/project/project.abi', 'external edit'); return { status: 'CONFLICT' }; });
    await expectAsync(commitPreparedBlocklySave('D:/project', prepared, 'original', files, () => undefined)).toBeRejected();
    expect(disk.get('D:/project/project.abi')).toBe('external edit');
    expect(disk.size).toBe(1);
  });
  it('leaves filesystem cleanup to the host when publication fails', async () => {
    disk.set('D:/project/project.abi.another.tmp', 'another operation');
    files.replaceProjectText.and.resolveTo({ status: 'NOT_COMMITTED', error: 'disk failure' });
    await expectAsync(commitPreparedBlocklySave('D:/project', prepared, 'original', files, () => undefined)).toBeRejectedWithError('disk failure');
    expect(disk.get('D:/project/project.abi')).toBe('original');
    expect(disk.get('D:/project/project.abi.another.tmp')).toBe('another operation');
    expect(disk.size).toBe(2);
  });
  it('accepts an exact host commit acknowledgement with cleanup warnings', async () => {
    files.replaceProjectText.and.callFake(async () => {
      disk.set('D:/project/project.abi', prepared.abiText);
      return { status: 'COMMITTED', hash: await hashAbsText(prepared.abiText), warnings: ['cleanup pending'] };
    });
    expect((await commitPreparedBlocklySave('D:/project', prepared, 'original', files, () => undefined)).warnings).toEqual(['cleanup pending']);
    expect(disk.get('D:/project/project.abi')).toBe(prepared.abiText);
    expect(disk.size).toBe(1);
  });

  describe('current product save entry', () => {
    let service: _ProjectService;
    let editor: any;
    let records: Map<string, string>;
    let source: ReturnType<typeof document>;
    let oldFiles: unknown;
    let oldBuilder: unknown;
    let oldDependencies: unknown;
    let oldPackage: unknown;
    beforeEach(() => {
      oldFiles = window['fs']; window['fs'] = files;
      oldBuilder = window['builder']; oldDependencies = window['libraryDependencies']; oldPackage = window['packageJson'];
      source = document();
      const operations = new SerialOperationQueue();
      const gate = new BlocklyWorkspaceEditGate();
      const revision = new BlocklyProjectRevision();
      records = new Map<string, string>();
      disk.set('D:/project/project.abi', JSON.stringify(source));
      files.openProjectSyncStorage.and.callFake(async (project: string, guard: () => void) => {
        const read = async (key: string) => key === 'project.abi' ? disk.get(project + '/' + key) ?? null : records.get(key) ?? null;
        const replace = async (key: string, expected: string | null, content: string | null) => {
          guard();
          if (key === 'project.abi') {
            const response = await files.replaceProjectText({ projectPath: project, fileName: key, expectedHash: expected, content }, guard);
            if (response.status === 'UNKNOWN') throw Object.assign(new Error(response.error), { uncertain: true });
            return response.status === 'COMMITTED';
          }
          const old = await read(key);
          if ((old === null ? null : await hashAbsText(old)) !== expected) return false;
          if (content === null) records.delete(key); else records.set(key, content);
          return true;
        };
        return { nativeProjectVersion: 1,
          attachment: { version: 1, root: project, identity: { dev: '1', ino: '2', birthtimeNs: '3' } },
          executor: { version: 1, hostPid: 101, storagePid: 102, instanceId: 'test', processIdentity: 'test-process', bootId: 'test-boot' },
          read, withLock: (operation: any) => new Promise((resolve, reject) =>
          operation({ read, replace }, (result: any) => result.ok ? resolve(result.value) :
            reject(Object.assign(new Error(result.error.message), result.error)))) };
      });
      editor = { workspace: {}, captureDeclarativeBlockDefinitions: () => ({ assertCurrent() {} }), getActivePageId: () => source.activePageId,
        prepareProjectCode: jasmine.createSpy('prepareCode').and.resolveTo(null),
        runProjectOperation: operation => operations.run(() => { gate.assertAvailable(); return operation(); }),
        acquireWorkspaceEditLease: () => gate.acquire(), isWorkspaceEditBlocked: () => gate.blocked,
        captureProjectSnapshot: () => ({ document: editor.getProjectDocument(), revision: revision.observe(editor.getProjectDocument()) }),
        getProjectDocument: () => JSON.parse(JSON.stringify(source)), getProjectAbiForSave: value => value,
        normalizeProjectAbi: value => value };
      service = new _ProjectService(editor, {} as any, {} as any);
      service.currentProjectPath = 'D:/project';
      new AbsWorkspaceSyncService(editor, service);
      spyOn(projectDataRuntime, 'flushPending').and.resolveTo();
      spyOn(service, 'prepareSave').and.callFake(async value => ({ abiText: JSON.stringify(value), documentText: JSON.stringify(value) }));
      spyOn(service, 'syncUsedLibraryManifest').and.returnValue(false);
      spyOn(service as any, 'publishPreparedCode').and.resolveTo();
    });
    afterEach(() => {
      (service as any).cancelDeferredSaveOutputs(); window['fs'] = oldFiles;
      window['builder'] = oldBuilder; window['libraryDependencies'] = oldDependencies; window['packageJson'] = oldPackage;
    });
    it('detects edits to other pages even without a generated-code revision change', async () => {
      (service.prepareSave as jasmine.Spy).and.callFake(async value => {
        source.pages[1].title = 'changed';
        return { abiText: JSON.stringify(value), documentText: JSON.stringify(value) };
      });
      await expectAsync(service.save('D:/project')).toBeRejected();
      expect(files.writeFileSync).not.toHaveBeenCalled();
    });
    it('prepares models under edit ownership before sealing ABI, then publishes only that result', async () => {
      let generated;
      editor.prepareProjectCode.and.callFake(async (assertCurrent, lease) => {
        assertCurrent(); lease.assertCurrent(); expect(editor.isWorkspaceEditBlocked()).toBeTrue();
        source.sharedModel['variables'] = [{ name: 'device', type: 'runtime-type', id: 'model' }];
        generated = Object.freeze({ code: 'prepared code', artifacts: null, blockCodeMapText: null, revision: editor.captureProjectSnapshot().revision });
        return generated;
      });
      await service.save('D:/project');
      expect(JSON.parse(disk.get('D:/project/project.abi')!).sharedModel.variables).toEqual(source.sharedModel['variables']);
      expect((service as any).publishPreparedCode).toHaveBeenCalledOnceWith('D:/project', generated, jasmine.any(Function), jasmine.objectContaining({ publishPreview: jasmine.any(Function) }));
      expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1);
      expect(editor.isWorkspaceEditBlocked()).toBeFalse();
    });
    it('stops before ABI publication and releases ownership after a preparation conflict', async () => {
      editor.prepareProjectCode.and.rejectWith(new Error('stale generation'));
      expect(await service.save('D:/project')).toEqual(jasmine.objectContaining({ projectSaved: false, error: 'stale generation' }));
      expect(files.replaceProjectText).not.toHaveBeenCalled();
      expect(editor.isWorkspaceEditBlocked()).toBeFalse();
    });
    it('retains an external ABI edit made during code preparation', async () => {
      editor.prepareProjectCode.and.callFake(async () => { disk.set('D:/project/project.abi', 'external edit'); return null; });
      await expectAsync(service.save('D:/project')).toBeRejected();
      expect(disk.get('D:/project/project.abi')).toBe('external edit');
      expect(files.writeFileSync).not.toHaveBeenCalled();
      expect(editor.isWorkspaceEditBlocked()).toBeFalse();
    });
    it('rejects source changes between a prepared result and the save continuation', async () => {
      editor.prepareProjectCode.and.callFake(async () => {
        const revision = editor.captureProjectSnapshot().revision;
        queueMicrotask(() => { source.pages[1].title = 'late edit'; });
        return { code: 'old code', artifacts: null, blockCodeMapText: null, revision };
      });
      await expectAsync(service.save('D:/project')).toBeRejectedWithError(/Prepared code no longer belongs/);
      expect(files.replaceProjectText).not.toHaveBeenCalled();
      expect(editor.isWorkspaceEditBlocked()).toBeFalse();
    });
    it('still saves editable ABI when generation fails, without attempting a second generation', async () => {
      editor.prepareProjectCode.and.resolveTo({ code: null, artifacts: null, blockCodeMapText: null, error: 'unfinished code', revision: editor.captureProjectSnapshot().revision });
      (service as any).publishPreparedCode.and.callThrough();
      expect(await service.save('D:/project')).toEqual(jasmine.objectContaining({ projectSaved: true,
        generatedCodePublished: false, partial: true, error: 'unfinished code' }));
      expect(files.replaceProjectText).toHaveBeenCalledTimes(1);
      expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1);
    });
    it('retains a genuine generator failure after saving with isolated build publication', async () => {
      window['builder'] = { isolatedBuildExecutionVersion: 1 };
      disk.set('D:/project/package.json', '{"ailyBlocklyUsedLibraries":{}}');
      editor.getProjectUsedLibraryManifest = () => ({});
      editor.prepareProjectCode.and.resolveTo({ code: null, artifacts: null, blockCodeMapText: null,
        error: 'unfinished code', revision: editor.captureProjectSnapshot().revision });
      (service as any).publishPreparedCode.and.callThrough();
      expect(await service.save('D:/project')).toEqual(jasmine.objectContaining({ projectSaved: true,
        generatedCodePublished: false, partial: true, code: 'PROJECT_CODE_GENERATION_FAILED', error: 'unfinished code' }));
      expect(JSON.parse(disk.get('D:/project/project.abi')!)).toEqual(source);
      expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1);
    });
    it('reports genuine dependency persistence failure after saving with isolated builds', async () => {
      window['builder'] = { isolatedBuildExecutionVersion: 1 };
      window['libraryDependencies'] = { save: jasmine.createSpy('saveDependencies').and.rejectWith(new Error('dependency manifest read-only')) };
      editor.prepareProjectCode.and.resolveTo({ code: 'valid code', artifacts: [], blockCodeMapText: null,
        revision: editor.captureProjectSnapshot().revision });
      expect(await service.save('D:/project')).toEqual(jasmine.objectContaining({ projectSaved: true,
        generatedCodePublished: false, partial: true, error: jasmine.stringMatching(/dependency manifest read-only/) }));
      expect(JSON.parse(disk.get('D:/project/project.abi')!)).toEqual(source);
      expect((service as any).publishPreparedCode).not.toHaveBeenCalled();
    });
    it('reports required build recovery after saving ABI, without losing the committed document', async () => {
      editor.prepareProjectCode.and.resolveTo({ code: 'prepared', revision: editor.captureProjectSnapshot().revision });
      (service as any).publishPreparedCode.and.rejectWith(new Error('BUILD_WORKSPACE_RECOVERY_REQUIRED: Restart the computer, then reopen.'));
      expect(await service.save('D:/project')).toEqual(jasmine.objectContaining({ projectSaved: true,
        generatedCodePublished: false, partial: true, code: 'PROJECT_DERIVED_OUTPUT_PENDING',
        error: jasmine.stringMatching(/BUILD_WORKSPACE_RECOVERY_REQUIRED: Restart the computer/) }));
      expect(JSON.parse(disk.get('D:/project/project.abi')!)).toEqual(source);
      expect(files.replaceProjectText).toHaveBeenCalledTimes(1);
      expect(editor.isWorkspaceEditBlocked()).toBeFalse();
    });
    it('reports ordinary build contention as partial without denying the ABI commit', async () => {
      editor.prepareProjectCode.and.resolveTo({ code: 'prepared', revision: editor.captureProjectSnapshot().revision });
      (service as any).publishPreparedCode.and.rejectWith(new Error('BUILD_WORKSPACE_BUSY: compilation in progress'));
      expect(await service.save('D:/project')).toEqual(jasmine.objectContaining({ projectSaved: true,
        generatedCodePublished: false, partial: true, code: 'BUILD_WORKSPACE_BUSY' }));
      expect(JSON.parse(disk.get('D:/project/project.abi')!)).toEqual(source);
      expect(editor.isWorkspaceEditBlocked()).toBeFalse();
    });

    describe('deferred derived outputs', () => {
      let notice: any;
      beforeEach(() => {
        jasmine.clock().install();
        notice = { update: jasmine.createSpy('notice') };
        (service as any).noticeService = notice;
        editor.publishPreparedCodeView = jasmine.createSpy('codeView');
        editor.prepareProjectCode.and.callFake(async () => ({ code: 'saved code', artifacts: null,
          blockCodeMapText: null, revision: editor.captureProjectSnapshot().revision }));
      });
      afterEach(() => jasmine.clock().uninstall());
      const retry = async (delay = 250) => {
        jasmine.clock().tick(delay);
        for (let i = 0; i < 20; i++) await Promise.resolve();
      };
      it('waits outside the input lease and publishes the exact capture without re-saving or regenerating', async () => {
        const publish = (service as any).publishPreparedCode as jasmine.Spy;
        publish.and.callFake(async (_path, _generated, guard) => {
          guard();
          if (publish.calls.count() < 3) throw new Error('BUILD_WORKSPACE_BUSY: preprocessing');
        });
        const result = await service.save('D:/project');
        expect(result.projectSaved).toBeTrue(); expect(result.generatedCodePublished).toBeFalse();
        expect(editor.isWorkspaceEditBlocked()).toBeFalse();
        await retry(); expect(publish).toHaveBeenCalledTimes(2);
        await retry(500); expect(publish).toHaveBeenCalledTimes(3);
        expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1);
        expect(files.replaceProjectText).toHaveBeenCalledTimes(1);
        expect((service as any).deferredSaveOutputs).toBeUndefined();
        expect(notice.update).not.toHaveBeenCalled();
      });
      it('replaces an older pending save rather than replaying both captures', async () => {
        const publish = (service as any).publishPreparedCode as jasmine.Spy;
        publish.and.rejectWith(new Error('BUILD_WORKSPACE_BUSY: preprocessing'));
        await service.save('D:/project');
        source.pages[1].title = 'new saved document';
        await service.save('D:/project');
        const latestCapture = publish.calls.mostRecent().args[1];
        publish.and.resolveTo();
        await retry();
        expect(publish).toHaveBeenCalledTimes(3);
        expect(publish.calls.mostRecent().args[1]).toBe(latestCapture);
        expect(files.replaceProjectText).toHaveBeenCalledTimes(2);
        expect(editor.prepareProjectCode).toHaveBeenCalledTimes(2);
      });
      for (const change of ['canvas', 'disk', 'project', 'destroy', 'isolated-host'] as const) {
        it(`cancels the pending capture after ${change} changes`, async () => {
          const publish = (service as any).publishPreparedCode as jasmine.Spy;
          publish.and.rejectWith(new Error('BUILD_WORKSPACE_BUSY: preprocessing'));
          await service.save('D:/project');
          if (change === 'canvas') source.pages[1].title = 'newer unsaved edit';
          if (change === 'disk') disk.set('D:/project/project.abi', 'external document');
          if (change === 'project') service.currentProjectPath = 'D:/other';
          if (change === 'isolated-host') window['builder'] = { isolatedBuildExecutionVersion: 1 };
          if (change === 'destroy') {
            (service as any).actionService = { unlisten: () => {} };
            service.destroy();
          }
          await retry();
          expect(publish).toHaveBeenCalledTimes(1);
          expect(files.replaceProjectText).toHaveBeenCalledTimes(1);
          expect(notice.update).not.toHaveBeenCalled();
        });
      }
      it('reports genuine errors from a deferred write while keeping the saved document', async () => {
        const publish = (service as any).publishPreparedCode as jasmine.Spy;
        publish.and.rejectWith(new Error('BUILD_WORKSPACE_BUSY: preprocessing'));
        await service.save('D:/project');
        publish.and.rejectWith(new Error('disk full'));
        await retry();
        expect(notice.update).toHaveBeenCalledOnceWith(jasmine.objectContaining({ state: 'error', detail: 'disk full' }));
        expect(JSON.parse(disk.get('D:/project/project.abi')!)).toEqual(source);
        expect(files.replaceProjectText).toHaveBeenCalledTimes(1);
      });
    });
    it('rejects stale queued saves after switching project/page', async () => {
      const pending = service.save('D:/project');
      source.activePageId = 'other';
      await expectAsync(pending).toBeRejected();
      expect(files.writeFileSync).not.toHaveBeenCalled();
    });
    it('serializes normal saves and continues after a failed preparation', async () => {
      (service.prepareSave as jasmine.Spy).and.rejectWith(new Error('preflight failed'));
      expect(await service.save('D:/project')).toEqual(jasmine.objectContaining({ projectSaved: false, error: 'preflight failed' }));
      (service.prepareSave as jasmine.Spy).and.callFake(async value => ({ abiText: JSON.stringify(value), documentText: JSON.stringify(value) }));
      await Promise.all([service.save('D:/project'), service.save('D:/project')]);
      expect(files.replaceProjectText).toHaveBeenCalledTimes(2);
      expect(service.syncUsedLibraryManifest).toHaveBeenCalledTimes(2);
    });
    it('rejects a Project Data session change during preparation', async () => {
      let session = 'first';
      spyOn(projectDataRuntime, 'getSessionToken').and.callFake(() => session);
      (service.prepareSave as jasmine.Spy).and.callFake(async value => {
        session = 'second'; return { abiText: JSON.stringify(value), documentText: JSON.stringify(value) };
      });
      await expectAsync(service.save('D:/project')).toBeRejected();
      expect(files.writeFileSync).not.toHaveBeenCalled();
    });
    it('does not report the committed ABI as rolled back when context changes immediately after commit', async () => {
      files.writeFileSync.and.callFake((path, content) => { disk.set(path, content); source.activePageId = 'other'; });
      await expectAsync(service.save('D:/project')).toBeRejectedWithError(/stale project/);
      expect(JSON.parse(disk.get('D:/project/project.abi')!).activePageId).toBe('main');
      expect(service.syncUsedLibraryManifest).not.toHaveBeenCalled();
    });
    it('keeps the original recovery journal and blocks another save after an uncertain ABI publication', async () => {
      files.replaceProjectText.and.resolveTo({ status: 'UNKNOWN', error: 'lost acknowledgement' });
      await expectAsync(service.save('D:/project')).toBeRejectedWithError('lost acknowledgement');
      expect(files.replaceProjectText).toHaveBeenCalledTimes(1);
      const pending = records.get('native-prepared.json');
      expect(pending).toBeDefined();
      expect(JSON.parse(records.get('operation.json')!).state).toBe('pending');
      expect(service.syncUsedLibraryManifest).not.toHaveBeenCalled();
      await expectAsync(service.save('D:/project')).toBeRejected();
      expect(files.replaceProjectText).toHaveBeenCalledTimes(1);
      // A writer may finish the inner preparation from the unchanged input.
      // The outer operation must still prevent a second publication.
      expect(records.has('native-prepared.json')).toBeFalse();
      expect(JSON.parse(records.get('operation.json')!).state).toBe('pending');
    });
    it('retains the uncertain result without quarantining a new page', async () => {
      files.replaceProjectText.and.callFake(async () => {
        source.activePageId = 'other'; return { status: 'UNKNOWN', error: 'lost acknowledgement' };
      });
      await expectAsync(service.save('D:/project')).toBeRejectedWithError(/stale project/);
      expect(files.replaceProjectText).toHaveBeenCalledTimes(1);
      expect(editor.isWorkspaceEditBlocked()).toBeFalse();
      expect(service.syncUsedLibraryManifest).not.toHaveBeenCalled();
    });
  });

  describe('shared post-commit code publication', () => {
    let oldBuilder: unknown;
    let oldFs: unknown;
    let oldPackage: unknown;
    let service: _ProjectService;
    let editor: any;
    let publishArtifacts: jasmine.Spy;
    const generated = { code: 'prepared code', artifacts: [],
      blockCodeMapText: '[["original-id",{"codeSnippet":"prepared code"}]]', revision: 1 } as any;
    beforeEach(() => {
      oldBuilder = window['builder'];
      oldPackage = window['packageJson'];
      oldFs = window['fs']; window['fs'] = files;
      publishArtifacts = jasmine.createSpy('artifacts');
      window['builder'] = { publishArduinoGeneratedCode: publishArtifacts };
      editor = { publishPreparedCodeView: jasmine.createSpy('view'), prepareProjectCode: jasmine.createSpy('mustNotRegenerate'),
        getProjectAbiForSave: value => value, normalizeProjectAbi: value => value };
      service = new _ProjectService(editor, {} as any, {} as any);
      service.currentProjectPath = 'D:/project';
      disk.set('D:/project/project.abi', prepared.abiText);
      spyOn(service, 'syncUsedLibraryManifest').and.returnValue(false);
    });
    afterEach(() => { window['builder'] = oldBuilder; window['fs'] = oldFs; window['packageJson'] = oldPackage; });
    it('publishes code and its captured block map before disk outputs without regenerating', async () => {
      publishArtifacts.and.callFake(() => {
        expect(editor.publishPreparedCodeView).toHaveBeenCalledOnceWith(generated.code, generated.blockCodeMapText);
      });
      await service.publishPreparedSaveOutputs('D:/project', prepared, generated, () => undefined);
      expect(publishArtifacts).toHaveBeenCalledOnceWith('D:/project', { artifacts: [], sketchCode: generated.code });
      expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    });
    it('propagates the explicit preservation flag and the actual source archive receipt after an ABI commit', async () => {
      const receipt = { changed: true, sourceArchive: { version: 1 as const, manifest: '.aily/generated-source-archives/id/manifest.json',
        hash: `sha256:${'a'.repeat(64)}`, fileCount: 1, bytes: 12 } };
      window['builder'].generatedSourceArchiveVersion = 1; publishArtifacts.and.returnValue(receipt);
      expect(await service.publishPreparedSaveOutputs('D:/project', prepared, generated, () => undefined, { preserveSuperseded: true })).toBe(receipt);
      expect(publishArtifacts).toHaveBeenCalledOnceWith('D:/project', { artifacts: [], sketchCode: generated.code, preserveSuperseded: true });
      expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    });
    it('publishes the same prepared sketch and headers together, including an empty sketch', async () => {
      const artifacts = [{ fileName: 'variables_test-12345678.h', content: 'const int data[] = {1};', sourceTag: 'test' }];
      publishArtifacts.and.callFake((path, request) => {
        disk.set(`${path}/.temp/sketch/sketch.ino`, request.sketchCode);
        for (const artifact of request.artifacts) disk.set(`${path}/src/${artifact.fileName}`, artifact.content);
      });
      disk.set('D:/project/.temp/sketch/sketch.ino', 'old code');
      await service.publishPreparedSaveOutputs('D:/project', prepared, { ...generated, artifacts }, () => undefined);
      expect(disk.get('D:/project/.temp/sketch/sketch.ino')).toBe(generated.code);
      expect(disk.get('D:/project/src/variables_test-12345678.h')).toBe(artifacts[0].content);
      await service.publishPreparedSaveOutputs('D:/project', prepared, { ...generated, code: '' }, () => undefined);
      expect(disk.get('D:/project/.temp/sketch/sketch.ino')).toBe('');
      expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    });
    it('does not publish another generator language to an Arduino sketch', async () => {
      disk.set('D:/project/.temp/sketch/sketch.ino', 'old Arduino code');
      await service.publishPreparedSaveOutputs('D:/project', prepared, { ...generated, code: 'print(1)', artifacts: null }, () => undefined);
      expect(publishArtifacts).not.toHaveBeenCalled();
      expect(editor.publishPreparedCodeView).toHaveBeenCalledOnceWith('print(1)', generated.blockCodeMapText);
      expect(disk.get('D:/project/.temp/sketch/sketch.ino')).toBe('old Arduino code');
    });
    it('does not overwrite the last sketch with an unsuccessful generation', async () => {
      disk.set('D:/project/.temp/sketch/sketch.ino', 'last complete code');
      await service.publishPreparedSaveOutputs('D:/project', prepared, { ...generated, code: null, artifacts: null }, () => undefined);
      expect(publishArtifacts).not.toHaveBeenCalled(); expect(editor.publishPreparedCodeView).not.toHaveBeenCalled();
      expect(disk.get('D:/project/.temp/sketch/sketch.ino')).toBe('last complete code');
    });
    it('keeps the committed view current even if artifact publication is busy', async () => {
      spyOn(service as any, 'deferSaveOutputs').and.stub();
      publishArtifacts.and.throwError('BUILD_WORKSPACE_BUSY: preprocessing');
      await expectAsync(service.publishPreparedSaveOutputs('D:/project', prepared, generated, () => undefined))
        .toBeRejectedWithError('BUILD_WORKSPACE_BUSY: preprocessing');
      expect(editor.publishPreparedCodeView).toHaveBeenCalledOnceWith(generated.code, generated.blockCodeMapText);
      expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    });
    it('publishes only the captured preview and canonical used libraries with isolated builds under a legacy root lock', async () => {
      window['builder'].isolatedBuildExecutionVersion = 1;
      publishArtifacts.and.throwError('BUILD_WORKSPACE_RECOVERY_REQUIRED: previous delegated owner exited');
      const patchMetadata = jasmine.createSpy('patchMetadata').and.throwError('legacy metadata lease');
      window['builder'].patchBuildMetadata = patchMetadata;
      const calculateHash = jasmine.createSpy('calculateHash').and.rejectWith(new Error('must not publish metadata'));
      (service as any).electronService = { calculateHash };
      spyOn(service as any, 'deferSaveOutputs').and.stub();
      const manifest = { dependencies: { '@aily-project/lib-mqtt': '1.0.0' },
        MACROS: [['USER_FLAG=1'], ['OLD_GENERATED=1']], ailyGeneratorMacros: { OLD_GENERATED: 'OLD_GENERATED=1' },
        ailyBlocklyUsedLibraries: { stale: true } };
      const usage = { '@aily-project/lib-mqtt': { version: '1.0.0', blocks: ['mqtt_create'] } };
      editor.getProjectUsedLibraryManifest = jasmine.createSpy('usedLibraries').and.callFake((pkg, document) => {
        expect(pkg).toEqual(manifest); expect(document).toEqual(JSON.parse(prepared.documentText)); return usage;
      });
      disk.set('D:/project/package.json', JSON.stringify(manifest));
      const protectedFiles = new Map([
        ['D:/project/.aily/build-workspace/owner.json', '{"pid":23432,"state":"delegated"}'],
        ['D:/project/.temp/sketch/sketch.ino', 'old compiler source'],
        ['D:/project/src/variables_old-12345678.h', 'old compiler declarations'],
        ['D:/project/.build/build.json', '{"codeHash":"old"}'],
      ]);
      for (const [path, bytes] of protectedFiles) disk.set(path, bytes);
      const receipt = await service.publishPreparedSaveOutputs('D:/project', prepared,
        { ...generated, projectMacros: [{ name: 'NEW_GENERATED', value: 'NEW_GENERATED=2' }],
          artifacts: [{ fileName: 'variables_new-12345678.h', content: 'new declarations', sourceTag: 'new' }] }, () => undefined,
        { preserveSuperseded: true });
      expect(receipt).toEqual({ changed: false, target: 'preview', previewPublished: true, diskPublished: false });
      expect(editor.publishPreparedCodeView).toHaveBeenCalledOnceWith(generated.code, generated.blockCodeMapText);
      expect(editor.getProjectUsedLibraryManifest).toHaveBeenCalledTimes(1);
      expect(JSON.parse(disk.get('D:/project/package.json')!)).toEqual({ ...manifest, ailyBlocklyUsedLibraries: usage });
      expect(files.replaceProjectText).toHaveBeenCalledTimes(1);
      expect(files.replaceProjectText.calls.mostRecent().args[0].fileName).toBe('package.json');
      for (const [path, bytes] of protectedFiles) expect(disk.get(path)).withContext(path).toBe(bytes);
      expect(disk.has('D:/project/src/variables_new-12345678.h')).toBeFalse();
      expect(publishArtifacts).not.toHaveBeenCalled(); expect(patchMetadata).not.toHaveBeenCalled();
      expect(calculateHash).not.toHaveBeenCalled(); expect((service as any).deferSaveOutputs).not.toHaveBeenCalled();
      expect(service.syncUsedLibraryManifest).not.toHaveBeenCalled();
    });
    it('reports a used-library persistence failure instead of declaring the isolated save outputs complete', async () => {
      window['builder'].isolatedBuildExecutionVersion = 1;
      disk.set('D:/project/package.json', '{"ailyBlocklyUsedLibraries":{}}');
      editor.getProjectUsedLibraryManifest = jasmine.createSpy('usedLibraries').and.returnValue({ required: true });
      files.replaceProjectText.and.resolveTo({ status: 'NOT_COMMITTED', error: 'permission denied' });
      await expectAsync(service.publishPreparedSaveOutputs('D:/project', prepared, generated, () => undefined))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_FILE_NOT_COMMITTED', message: 'permission denied' }));
      expect(editor.publishPreparedCodeView).not.toHaveBeenCalled();
      expect(publishArtifacts).not.toHaveBeenCalled();
      expect(disk.get('D:/project/package.json')).toBe('{"ailyBlocklyUsedLibraries":{}}');
    });
    it('preserves concurrent manifest changes when publishing isolated used-library data', async () => {
      window['builder'].isolatedBuildExecutionVersion = 1;
      disk.set('D:/project/package.json', '{"ailyBlocklyUsedLibraries":{}}');
      editor.getProjectUsedLibraryManifest = jasmine.createSpy('usedLibraries').and.returnValue({ required: true });
      files.replaceProjectText.and.callFake(async (request, guard) => {
        disk.set('D:/project/package.json', '{"dependencies":{"newer":"2"}}');
        guard();
        expect(request.expectedHash).toBe(await hashAbsText('{"ailyBlocklyUsedLibraries":{}}'));
        return { status: 'CONFLICT', error: 'external edit' };
      });
      await expectAsync(service.publishPreparedSaveOutputs('D:/project', prepared, generated, () => undefined))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'PROJECT_FILE_CONFLICT' }));
      expect(disk.get('D:/project/package.json')).toBe('{"dependencies":{"newer":"2"}}');
      expect(editor.publishPreparedCodeView).not.toHaveBeenCalled(); expect(publishArtifacts).not.toHaveBeenCalled();
    });
    it('publishes neither view nor artifacts after the context changes', async () => {
      await expectAsync(service.publishPreparedSaveOutputs('D:/project', prepared, generated, () => { throw new Error('stale context'); }))
        .toBeRejectedWithError('stale context');
      expect(editor.publishPreparedCodeView).not.toHaveBeenCalled();
      expect(publishArtifacts).not.toHaveBeenCalled();
    });
  });
});
