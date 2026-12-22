import { absMapJson } from './abs-map-json';
import { decodeAbsState, splitAbsState } from './abs-full-state';
import * as Blockly from 'blockly';
import { NgZone } from '@angular/core';
import 'blockly/blocks';
import '../../../editors/blockly-editor/components/blockly/plugins/block-plus-minus/src/index.js';
import { AbsWorkspaceSyncService } from './abs-workspace-sync.service';
import { AbsBaselineStore, AbsSyncStoragePort, AbsSyncStorageAccess, absBaselineKey } from './abs-baseline-store';
import { AbsOperationJournal } from './abs-operation-journal';
import { AbsApplicationJournal } from './abs-application-journal';
import { OriginalRequestAdmissions } from './original-request-admission';
import { observeWorkspaceCommit } from './abs-workspace-commit-proof';
import { readWorkingCandidate } from './abs-working-candidate';
import { acceptedInputEditProof } from './abs-accepted-input-edits';
import type { AbsSourceEdit } from './abs-edit-provenance';
import { absJson, createAbsProjection, hashAbsText, indexAbsSyntax } from './abs-identity-map';
import { parseAbsSyntax } from './abs-syntax';
import { normalizeAbsSerializedWorkspace } from './abs-serialized-workspace';
import { BlocklyProjectModelError, composeBlocklyPage, replaceBlocklyPageWorkspace } from '../../../editors/blockly-editor/services/blockly-project-model';
import { BlocklyProjectRevision } from '../../../editors/blockly-editor/services/blockly-project-revision';
import { BlocklyWorkspaceEditGate } from '../../../editors/blockly-editor/services/blockly-workspace-edit-lease';
import { _ProjectService } from '../../../editors/blockly-editor/services/project.service';
import { createAilyProjectDataValue, createProjectDataMarker, materializeGenericProjectDataValues, normalizeProjectDataDocument, projectDataRuntime } from '@domain/project/public-api';
import { bindAbsLoadNormalizationReadback, prepareAbsLoadNormalization } from './abs-load-normalization';
import { SerialOperationQueue } from '@shared/public-api';
import { BlocklyDeclarativeBlockCatalog } from '../../../editors/blockly-editor/services/blockly-declarative-block-catalog';
import { NATIVE_CANDIDATE_LIMITS } from '../../../editors/blockly-editor/services/blockly-native-budget';
import { AbsGenerationToolsService } from './abs-generation-tools.service';
import { absWorkspaceProtocol } from './abs-workspace-protocol';
import { mergeAbsHistoryDocument } from './abs-history-document';
import { inspectEnvironmentSuccessor } from '../environment-settlement';
import { BlocklyEditorAutomationAdapter } from '../blockly-editor-automation.adapter';
import { BlocklyGeneratorRuntimeService } from '../../../editors/blockly-editor/services/blockly-generator-runtime.service';
import { nativeReconciliationDefinition, nativeReconciliationSteps } from './abs-native-reconciliation.fixture';
import { nativeFieldOrder } from './abs-native-field-order';
import { withNativeStateLoading } from '../../../editors/blockly-editor/services/blockly-native-state-loading';
import { observeNativeBlockDefinition } from '../../../editors/blockly-editor/services/blockly-native-structure';
import { AbsBlockContextIndex } from './abs-block-context';
import { nativeDefaultSource } from './abs-native-defaults.fixture';
import { nativeDormantSource } from './abs-native-shadows.fixture';
import { modelDefinitions, modelSource } from './abs-native-models.fixture';
import { FieldBitmapU8g2 } from '../../../editors/blockly-editor/components/blockly/custom-field/field-u8g2-bitmap';

describe('v2 actual workspace generation coordinator', () => {
  let originalTimeout: number;
  beforeAll(() => {
    originalTimeout = jasmine.DEFAULT_TIMEOUT_INTERVAL;
    // One coordinator case may validate, apply, reshape and reopen through
    // several isolated candidates. Keep each product deadline unchanged.
    jasmine.DEFAULT_TIMEOUT_INTERVAL = 20000;
  });
  afterAll(() => { jasmine.DEFAULT_TIMEOUT_INTERVAL = originalTimeout; });
  let service: AbsWorkspaceSyncService, project: _ProjectService, editor: any;
  let disk: Map<string, string>, values: Map<string, any>;
  let unreadableMirrors: Map<string, Uint8Array>, rawArchives: Map<string, Uint8Array>;
  let port: AbsSyncStoragePort, gate: BlocklyWorkspaceEditGate;
  let catalog: BlocklyDeclarativeBlockCatalog;
  let failWrite: string | undefined, loseCommitReply: boolean, held: boolean;
  let originalMathNumber: any;
  let oldBlockly: unknown, oldFs: unknown, container: HTMLDivElement | undefined;
  const registeredTypes: string[] = [];
  const expectProgramFilesUnchanged = (before: Array<[string, string]>) => {
    const program = (entries: Array<[string, string]>) => entries.filter(([key]) => key !== 'operation.json'
      && !/^recoveries\/(operation-|request-|application-)/.test(key));
    expect(program([...disk])).toEqual(program(before));
  };
  const declare = (definition: any) => {
    Blockly.defineBlocksWithJsonArray([definition]); catalog.record(definition, Blockly.Blocks[definition.type]);
    registeredTypes.push(definition.type);
  };
  const scope = { projectKey: 'D:/project', pageId: 'main' };
  const nativeState = () => normalizeAbsSerializedWorkspace(Blockly.serialization.workspaces.save(editor.workspace));
  const seed = () => ({ blocks: { languageVersion: 0, blocks: [{ type: 'abs_sync_root', id: 'protected', x: 30, y: 60,
    deletable: false, movable: false, data: 'opaque', fields: { TEXT: 'before' }, inputs: { VALUE: {
      shadow: { type: 'math_number', id: 'dormant', fields: { NUM: 2 } },
      block: { type: 'math_number', id: 'child', fields: { NUM: 1 } },
    } } }] } });
  const baseline = async () => {
    expect((await service.exportGeneration()).publication.status).toBe('COMMITTED');
    editor.prepareProjectCode.calls.reset();
    (project.publishPreparedSaveOutputs as jasmine.Spy).calls.reset();
    return { source: disk.get('project.abs')!, generation: JSON.parse(disk.get('project.abs.map.json')!).generation };
  };
  const apply = (base: Awaited<ReturnType<typeof baseline>>, options = {}) => service.applyGeneration(
    base.source.replace('TEXT="before"', 'TEXT="after"'), base.generation, options);
  const roots = () => editor.workspace.getBlockById('protected');
  const renderWorkspace = () => {
    editor.workspace.dispose(); container = document.createElement('div'); container.style.cssText = 'width:600px;height:400px';
    document.body.appendChild(container); editor.workspace = Blockly.inject(container, {});
    Blockly.serialization.workspaces.load(seed(), editor.workspace);
  };

  beforeEach(() => {
    oldBlockly = window['Blockly']; oldFs = window['fs']; window['Blockly'] = Blockly;
    Blockly.Blocks['abs_sync_root'] = { init() {
      this.appendDummyInput().appendField(new Blockly.FieldTextInput(''), 'TEXT');
      this.appendValueInput('VALUE').setCheck('Number');
    } };
    disk = new Map(); values = new Map(); failWrite = undefined; loseCommitReply = false; held = false;
    unreadableMirrors = new Map(); rawArchives = new Map();
    const read = async key => {
      if (unreadableMirrors.has(key)) throw Object.assign(new Error('Unreadable UTF-8 mirror'), { code: 'ABS_STORAGE_ENCODING_INVALID' });
      return disk.get(key) ?? null;
    };
    const access: AbsSyncStorageAccess = {
      read, replace: async (key, expected, content) => {
        expect(held).toBeTrue();
        if (key === failWrite || failWrite === 'recoveries/*' && key.startsWith('recoveries/')) throw new Error('injected write failure');
        const before = await read(key);
        if ((before === null ? null : await hashAbsText(before)) !== expected) return false;
        if (content === null) disk.delete(key); else disk.set(key, content);
        return true;
      },
      retireInvalidAbsMirror: async ({ key, abiHash, committedHash, operationHash, absHash, replacement }) => {
        expect(held).toBeTrue();
        const bytes = unreadableMirrors.get(key);
        if (!bytes || disk.has('prepared.json')) return false;
        const hash = (path: string) => disk.has(path) ? hashAbsText(disk.get(path)!) : null;
        if (await hash('project.abi') !== abiHash || await hash('committed.json') !== committedHash
          || await hash('operation.json') !== operationHash || absHash !== undefined && await hash('project.abs') !== absHash) return false;
        rawArchives.set(key, bytes.slice()); unreadableMirrors.delete(key);
        if (replacement === null) disk.delete(key); else disk.set(key, replacement);
        return true;
      },
    };
    const locks = new SerialOperationQueue();
    const attachment = { version: 1 as const, root: scope.projectKey,
      identity: { dev: '1', ino: '2', birthtimeNs: '3' } };
    const executor = { version: 1 as const, hostPid: 101, storagePid: 102,
      instanceId: 'coordinator-test', processIdentity: 'test-process', bootId: 'test-boot' };
    port = { attachment, executor, read, withLock: operation => locks.run(async () => {
      held = true;
      try {
        const result = await operation(access);
        if (loseCommitReply && (result as any)?.status === 'COMMITTED') throw new Error('lost commit acknowledgement');
        return result;
      } finally { held = false; }
    }) };
    window['fs'] = { projectProgramPublicationVersion: 1, nativeSaveReceiptVersion: 2,
      projectSyncStorageVersion: 2, openProjectSyncStorage: async (_path, assertCurrent) => {
      expect(assertCurrent()).withContext('Native storage callbacks must be synchronous and return void').toBeUndefined();
      const guardedRead = async key => { assertCurrent(); const value = await port.read(key); assertCurrent(); return value; };
      return { attachment, executor, read: guardedRead, withLock: operation => port.withLock(locked => new Promise((resolve, reject) => {
        assertCurrent();
        operation({ attachment, executor,
          read: async key => { assertCurrent(); const value = await locked.read(key); assertCurrent(); return value; },
          replace: async (key, expected, content) => {
            assertCurrent(); const value = await locked.replace(key, expected, content); assertCurrent(); return value;
          },
          retireInvalidAbsMirror: async request => {
            assertCurrent(); const result = await locked.retireInvalidAbsMirror!(request); assertCurrent(); return result;
          },
        }, result => result.ok ? resolve(result.value) : reject(Object.assign(new Error(result.error.message), { code: result.error.code })));
      })) };
    } };
    gate = new BlocklyWorkspaceEditGate(); const queue = new SerialOperationQueue(); const revisions = new BlocklyProjectRevision();
    let document: any = { schemaVersion: 3, activePageId: 'main', openedPageIds: ['main'],
      pages: [{ id: 'main', title: 'Main', content: { blocks: { blocks: [] } } },
        { id: 'other', title: 'Other', content: { blocks: { blocks: [] } }, custom: { preserved: true } }],
      sharedModel: { procedureBlocks: [] }, metadata: 'retained' };
    editor = {
      blockTypeToLibMap: new Map(),
      captureDeclarativeBlockDefinitions: () => catalog.capture(Blockly.Blocks),
      workspace: new Blockly.Workspace(),
      getActivePageId: () => document.activePageId,
      runProjectOperation: operation => queue.run(() => { gate.assertAvailable(); return operation(); }),
      acquireWorkspaceEditLease: () => gate.acquire(),
      assertWorkspaceEditAvailable: owner => gate.assertAvailable(owner),
      captureProjectSnapshot: owner => {
        gate.assertAvailable(owner);
        const current = replaceBlocklyPageWorkspace(document, document.activePageId, nativeState(), () => undefined);
        return { document: current, revision: revisions.observe(current) };
      },
      getProjectAbiForSave: snapshot => snapshot,
      normalizeProjectAbi: snapshot => snapshot,
      normalizeProjectAbiForLoad: snapshot => snapshot,
      getWorkspaceLoadReadbackView: state => state,
      loadProjectDocumentSettled: async (snapshot, owner, check) => { check(); editor.loadProjectDocument(snapshot, true, owner); check(); },
      restoreProjectWorkspaceSnapshotSettled: async (snapshot, owner, check, rootOrder) => {
        check(); editor.restoreProjectWorkspaceSnapshot(snapshot, owner, rootOrder); check();
      },
      loadProjectDocument: (snapshot, _clone, owner) => {
        gate.assertAvailable(owner); document = JSON.parse(absJson(snapshot));
        const state = composeBlocklyPage(document, document.activePageId);
        const definitions = editor.captureDeclarativeBlockDefinitions();
        withNativeStateLoading(Blockly, editor.workspace, state,
          () => Blockly.serialization.workspaces.load(state, editor.workspace), block => nativeFieldOrder(block, definitions));
      },
      setViewState: viewState => { document.pages[0].viewState = viewState; },
      mutateOtherPage: () => { document.pages[1].custom.preserved = false; },
      switchPage: id => {
        document = replaceBlocklyPageWorkspace(document, document.activePageId, nativeState(), () => undefined);
        document.activePageId = id;
        Blockly.serialization.workspaces.load(composeBlocklyPage(document, id), editor.workspace);
      },
      assertWorkspaceSharedChange: jasmine.createSpy('shared'),
      restoreProjectWorkspaceSnapshot: jasmine.createSpy('restore').and.callFake((snapshot, owner) => {
        gate.assertAvailable(owner); document = JSON.parse(absJson(snapshot));
        const state = composeBlocklyPage(document, document.activePageId);
        const definitions = editor.captureDeclarativeBlockDefinitions();
        withNativeStateLoading(Blockly, editor.workspace, state,
          () => Blockly.serialization.workspaces.load(state, editor.workspace), block => nativeFieldOrder(block, definitions));
      }),
      prepareProjectCode: jasmine.createSpy('prepareCode').and.callFake(async (_assertCurrent, owner) => ({
        revision: editor.captureProjectSnapshot(owner).revision, code: '', artifacts: null, blockCodeMapText: null,
      })),
      markWorkspaceCodeDirty: jasmine.createSpy('dirty'),
      requestWorkspaceVisualRefresh: jasmine.createSpy('visualRefresh'),
      publishAbsContext: jasmine.createSpy('publishAbsContext'),
      describeCommittedAbsSyntax: jasmine.createSpy('describeCommittedAbsSyntax').and.returnValue(undefined),
    };
    Blockly.serialization.workspaces.load(seed(), editor.workspace);
    project = new _ProjectService(editor, {} as any, {} as any); project.currentProjectPath = scope.projectKey;
    spyOn(project, 'publishPreparedSaveOutputs').and.callFake(async (_path, _prepared, _generated, guard) => {
      expect(guard()).toBeUndefined();
    });
    spyOn(projectDataRuntime, 'flushPending').and.resolveTo();
    spyOn(projectDataRuntime, 'prepareValue').and.resolveTo();
    spyOn(projectDataRuntime, 'getStore').and.returnValue({ collectReferences: () => [], validateReferences: async () => ({ valid: true, issues: [] }),
      flushPending: async () => {}, put: request => projectDataRuntime.put(request), resolve: ref => projectDataRuntime.resolve(ref) } as any);
    spyOn(projectDataRuntime, 'put').and.callFake(async request => {
      const id = await hashAbsText(request.codec + ':' + absJson(request.value));
      const size = new TextEncoder().encode(typeof request.value === 'string' ? request.value : absJson(request.value)).length;
      const ref: any = { $ailyData: { schemaVersion: 1, id, codec: request.codec, logicalType: request.codec === 'utf8-v1' ? 'text' : 'json',
        storage: 'raw-v1', rawLength: size, storedLength: size } };
      values.set(id, request.value); return ref;
    });
    spyOn(projectDataRuntime, 'resolve').and.callFake(async ref => {
      if (!values.has(ref.$ailyData.id)) throw new Error('missing resource');
      return values.get(ref.$ailyData.id);
    });
    service = new AbsWorkspaceSyncService(editor, project);
    catalog = new BlocklyDeclarativeBlockCatalog();
    const definition = { type: 'abs_declared_text', message0: '%1 %2', args0: [
      { type: 'field_input', name: 'TEXT', text: 'default' }, { type: 'field_checkbox', name: 'FLAG', checked: true },
    ], output: 'String' };
    declare(definition);
  });
  afterEach(() => {
    editor.workspace.dispose(); container?.remove(); container = undefined;
    if (originalMathNumber) { Blockly.Blocks['math_number'] = originalMathNumber; originalMathNumber = undefined; }
    delete Blockly.Blocks['abs_sync_root']; window['Blockly'] = oldBlockly; window['fs'] = oldFs;
    for (const type of registeredTypes.splice(0)) delete Blockly.Blocks[type];
    if (Blockly.Extensions.isRegistered('native_commit_extension')) Blockly.Extensions.unregister('native_commit_extension');
  });

  const retainWorkingCandidate = async (capture: any, source: string,
    authored?: { source: string; edits: AbsSourceEdit[]; replacements?: string[]; trackedAuthorRestore?: boolean }) => {
    const put = async (text: string) => {
      const hash = (await hashAbsText(text)).slice(7); disk.set(`history-objects/${hash}`, text);
      return { hash, bytes: new TextEncoder().encode(text).byteLength };
    };
    const id = crypto.randomUUID();
    const base = { document: await put(capture.document), abs: await put(capture.abs), map: await put(capture.map),
      contracts: await put(capture.contracts), published: capture.published };
    const original: any = { version: 1, kind: 'agent', id, owner: { sessionId: 'actual-pi-session', intentAnchorId: 'user-entry-1' },
      project: { logicalId: (await hashAbsText(capture.attachment.root)).slice(7), attachment: capture.attachment },
      scope: capture.scope, base, source: base.abs, derivation: { kind: 'capture' }, intent: { anchorId: 'user-entry-1' } };
    let origin = { version: 1 as const, id, revisionHash: (await put(absJson(original))).hash };
    if (authored && (authored.source !== capture.abs || authored.replacements?.length)) {
      for (const replacement of authored.replacements ?? []) {
        const revision = absJson({ ...original, parent: origin, source: await put(replacement),
          derivation: { kind: 'replace', mapping: 'unresolved' } });
        origin = { ...origin, revisionHash: (await put(revision)).hash };
      }
      const previous = authored.replacements?.at(-1) ?? capture.abs;
      const derivation = authored.trackedAuthorRestore
        ? { kind: 'splices', edits: await put(absJson([{ start: 0, end: previous.length, text: authored.source }])) }
        : { kind: 'replace', mapping: 'unresolved' };
      const revision = absJson({ ...original, parent: origin, source: await put(authored.source), derivation });
      origin = { ...origin, revisionHash: (await put(revision)).hash };
    }
    const initial = authored?.source ?? capture.abs;
    const start = initial.indexOf('TEXT="before"');
    expect(start).toBeGreaterThanOrEqual(0);
    const edits = authored?.edits ?? [{ start, end: start + 'TEXT="before"'.length, text: 'TEXT="candidate A"' }];
    let replay = initial;
    for (const edit of [...edits].reverse()) replay = replay.slice(0, edit.start) + edit.text + replay.slice(edit.end);
    expect(source).toBe(replay);
    const revision = { ...original, parent: origin, source: await put(source),
      derivation: { kind: 'splices', edits: await put(absJson(edits)) } };
    return { version: 1 as const, id, revisionHash: (await put(absJson(revision))).hash };
  };

  describe('explicit full replacement', () => {
    const omitRoot = (source: string) => splitAbsState(source).program.replace(/^math_number\((?:NUM=)?91\)[^\S\r\n]*$/m, '');
    const addRoot = () => editor.workspace.newBlock('math_number', 'omitted-root').setFieldValue(91, 'NUM');
    const retainFullReplacement = async () => {
      const capture = await service.captureWorkingCandidate([], true, true);
      const source = omitRoot(capture.abs);
      expect(source).not.toContain('91');
      const workingCandidate = await retainWorkingCandidate(capture, source, { source, edits: [] });
      const request = { version: 2 as const, requestId: crypto.randomUUID(), workingCandidate, abs: source,
        candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength },
        replacement: { version: 1 as const, workingVersion: capture.working.replacementVersion! } };
      return { capture, source, request };
    };

    it('binds the replacement receipt and deletes an omitted ordinary block without edit provenance', async () => {
      addRoot(); await baseline();
      const { source, request } = await retainFullReplacement(), tools = new AbsGenerationToolsService(service);
      const { replacement, ...ordinary } = request;
      const before = [...disk], original = editor.captureProjectSnapshot().document;
      const refused = await tools.execute('abs_validate', ordinary, source);
      expect(refused).toEqual(jasmine.objectContaining({ ok: false, code: 'ABS_DELETION_INTENT_REQUIRED' }));
      const prepared: any = await tools.execute('abs_validate', request, source);
      expect(prepared.ok).withContext(JSON.stringify(prepared)).toBeTrue();
      expect(prepared.receipt.replacement).toEqual(replacement);
      expect(editor.captureProjectSnapshot().document).toEqual(original);
      expect([...disk]).toEqual(before);
      const input = { version: 2, requestId: request.requestId, abs: source,
        validation: { ...prepared.receipt, libraryRuntimeFingerprint: 'a'.repeat(64) } };
      const downgrade = await tools.execute('abs_apply', input, source);
      expect(downgrade).toEqual(jasmine.objectContaining({ ok: false, code: 'ABS_REQUEST_INVALID' }));
      const changed = await tools.execute('abs_apply', { ...input, replacement: { ...replacement, workingVersion: `sha256:${'b'.repeat(64)}` } }, source);
      expect(changed).toEqual(jasmine.objectContaining({ ok: false, code: 'ABS_REQUEST_INVALID' }));
      expect([...disk]).toEqual(before);
      const applied: any = await tools.execute('abs_apply', { ...input, replacement }, source);
      expect(applied).withContext(JSON.stringify(applied)).toEqual(jasmine.objectContaining({ ok: true,
        publication: jasmine.objectContaining({ status: 'COMMITTED' }), receipt: jasmine.objectContaining({ replacement }) }));
      expect(editor.workspace.getBlockById('omitted-root')).toBeNull();
      expect(roots().isDeletable()).toBeFalse();
      expect(editor.captureProjectSnapshot().document.pages[1].custom).toEqual({ preserved: true });
      expect(JSON.parse(disk.get('project.abi')!).pages[0].content.blocks.blocks.map(block => block.id)).toEqual(['protected']);
      const originalReceipt: any = await service.observeApplication(request.requestId);
      expect(originalReceipt.receipt.replacement).toEqual(replacement);
    });

    it('rejects a new canvas edit after validation before writing', async () => {
      addRoot(); await baseline();
      const { source, request } = await retainFullReplacement(), tools = new AbsGenerationToolsService(service);
      const prepared: any = await tools.execute('abs_validate', request, source);
      expect(prepared.ok).withContext(JSON.stringify(prepared)).toBeTrue();
      editor.workspace.newBlock('math_number', 'new-user-root').setFieldValue(76, 'NUM');
      const before = [...disk], original = editor.captureProjectSnapshot().document;
      const refused = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, abs: source,
        replacement: request.replacement, validation: { ...prepared.receipt, libraryRuntimeFingerprint: 'a'.repeat(64) } }, source);
      expect(refused).toEqual(jasmine.objectContaining({ ok: false, code: 'ABS_REPLACEMENT_STALE',
        application: { status: 'NOT_STARTED' }, publication: { status: 'NOT_COMMITTED' } }));
      expect(editor.captureProjectSnapshot().document).toEqual(original);
      expect([...disk]).toEqual(before);
    });

    it('rejects a stale saved source and refuses to discard an independent draft', async () => {
      addRoot(); await baseline();
      const first = await service.captureFullReplacementFromUi();
      disk.set('project.abs', `${disk.get('project.abs')}\n# independent author draft`);
      const before = [...disk], original = editor.captureProjectSnapshot().document;
      await expectAsync(service.replaceFromUi(omitRoot(first.source), first.workingVersion))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_REPLACEMENT_STALE' }));
      const second = await service.captureFullReplacementFromUi();
      await expectAsync(service.replaceFromUi(omitRoot(second.source), second.workingVersion))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_SOURCE_CONFLICT' }));
      expect(editor.captureProjectSnapshot().document).toEqual(original);
      expect([...disk]).toEqual(before);
    });

    it('requires a fresh replacement version after an observed edit is reverted', async () => {
      addRoot(); await baseline();
      const first = await service.captureFullReplacementFromUi();
      expect((await service.captureFullReplacementFromUi()).workingVersion).toBe(first.workingVersion);
      roots().setFieldValue('temporary edit', 'TEXT');
      editor.captureProjectSnapshot();
      roots().setFieldValue('before', 'TEXT');
      const second = await service.captureFullReplacementFromUi();
      expect(second.source).toBe(first.source);
      expect(second.workingVersion).not.toBe(first.workingVersion);
      const before = [...disk];
      await expectAsync(service.replaceFromUi(omitRoot(first.source), first.workingVersion))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_REPLACEMENT_STALE' }));
      expect([...disk]).toEqual(before);
    });

    it('preserves protected blocks and other pages in the native dialog path', async () => {
      addRoot(); await baseline();
      const preview = await service.captureFullReplacementFromUi(), before = [...disk];
      expect(splitAbsState(preview.source).state).toBeNull();
      await expectAsync(service.replaceFromUi('# ABS Schema: 2\nmath_number(NUM=91)\n', preview.workingVersion))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_PROTECTED_BLOCK_MISSING' }));
      expect([...disk]).toEqual(before);
      const result = await service.replaceFromUi(omitRoot(preview.source), preview.workingVersion);
      expect(result.publication.status).toBe('COMMITTED');
      expect(editor.workspace.getBlockById('omitted-root')).toBeNull();
      expect(roots().isDeletable()).toBeFalse();
      expect(editor.captureProjectSnapshot().document.pages[1].custom).toEqual({ preserved: true });
    });
  });

  it('R3 captures actual dirty Working without saving, publishing, or repairing a missing Published head', async () => {
    editor.workspace.getBlockById('child').setFieldValue('51', 'NUM');
    const before = [...disk];
    const capture = await service.captureWorkingCandidate();
    expect(capture.abs).toContain('51'); expect(capture.published).toBeNull();
    expect(capture.publishedObservation.status).toBe('none'); expect([...disk]).toEqual(before);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
    expect(JSON.parse(capture.document).pages[1].custom).toEqual({ preserved: true }); expect(gate.busy).toBeFalse();
  });

  describe('staged ABS checks', () => {
    const tools = () => new AbsGenerationToolsService(service);
    const read = (onCheckProgress: (stage: string) => void) => tools().execute('abs_recovery',
      { version: 2, action: 'candidate_capture', view: 'canvas', requestId: crypto.randomUUID() },
      undefined, undefined, undefined, scope.projectKey, { onCheckProgress });

    it('bounds full snapshots on a canvas-only read and detects changes at the final boundary', async () => {
      const snapshots = spyOn(editor, 'captureProjectSnapshot').and.callThrough(), stages: string[] = [];
      const result: any = await read(stage => stages.push(stage));
      expect(result.ok).toBeTrue();
      expect(stages).toEqual(['queue', 'snapshot', 'baseline', 'finalize']);
      expect(snapshots.calls.count()).toBeLessThanOrEqual(4);
      const stale: any = await read(stage => { if (stage === 'finalize') editor.mutateOtherPage(); });
      expect(stale.code).toBe('ABS_REVISION_STALE');
      expect(stale.capture).toBeUndefined();
      expect(gate.busy).toBeFalse();
    });

    const edit = async (suffix = '') => {
      const { document, abs, map, contracts, scope: pages, attachment, published } = await service.captureWorkingCandidate([], true);
      const start = abs.indexOf('before'), source = abs.replace('before', 'stage edit') + suffix;
      const edits = [{ start, end: start + 6, text: 'stage edit' }];
      if (suffix) edits.push({ start: abs.length, end: abs.length, text: suffix });
      const changeEvidence = { version: 1, base: { document, abs, map, contracts, scope: pages, attachment, published },
        steps: [{ kind: 'splices', edits }] };
      const candidate = { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength };
      const request = { version: 2, requestId: crypto.randomUUID(), abs: source, candidate,
        workingCandidate: { version: 1, id: crypto.randomUUID(), revisionHash: 'e'.repeat(64) } };
      return (onCheckProgress: (stage: string) => void, checkSignal?: AbortSignal) =>
        tools().execute('abs_validate', request, source, undefined, undefined, scope.projectKey,
          { changeEvidence, onCheckProgress, checkSignal, checkChunk: true });
    };

    for (const stop of ['binding', 'queue', 'snapshot', 'merge', 'verify', 'finalize']) {
      it('cancels at ' + stop + ' without publishing or poisoning the next check', async () => {
        const controller = new AbortController(), check = await edit(), before = [...disk];
        const result: any = await check(stage => { if (stage === stop) controller.abort(); }, controller.signal);
        expect(result.code).withContext(JSON.stringify(result)).toBe('ABS_CHECK_CANCELLED');
        expect(result.receipt).toBeUndefined();
        expect(gate.busy).toBeFalse();
        const stages: string[] = [];
        const retry: any = await check(stage => stages.push(stage));
        expect(retry.ok).withContext(JSON.stringify(retry)).toBeTrue();
        expect(stages).toEqual(['binding', 'queue', 'baseline', 'snapshot', 'precheck', 'reconcile', 'merge', 'verify', 'finalize']);
        expect(retry.receipt.checkSignal).toBeUndefined();
        expect(retry.receipt.checkChunk).toBeUndefined();
        expect([...disk]).toEqual(before);
        expect(roots().getFieldValue('TEXT')).toBe('before');
        expect(gate.busy).toBeFalse();
      });
    }

    it('checks for silent concurrent edits after yielding and before returning a receipt', async () => {
      const check = await edit(), before = [...disk];
      const stale: any = await check(stage => { if (stage === 'finalize') roots().setFieldValue('user', 'TEXT'); });
      expect(stale.code).toBe('ABS_REVISION_STALE');
      expect(stale.receipt).toBeUndefined();
      expect(roots().getFieldValue('TEXT')).toBe('user');
      expect([...disk]).toEqual(before);
      expect(gate.busy).toBeFalse();
    });

    it('stops native preparation inside the isolated realm and releases the canvas', async () => {
      enableNative();
      const check = await edit(), controller = new AbortController();
      const Channel = window.MessageChannel;
      spyOn(window, 'MessageChannel').and.callFake(function () {
        const channel = new Channel();
        channel.port1.addEventListener('message', () => controller.abort(), { once: true });
        return channel;
      });
      const result: any = await check(() => {}, controller.signal);
      expect(result.code).withContext(JSON.stringify(result)).toBe('ABS_CHECK_CANCELLED');
      expect(document.querySelectorAll('[data-blockly-native-candidate]').length).toBe(0);
      expect(gate.busy).toBeFalse();
      expect(roots().getFieldValue('TEXT')).toBe('before');
    });

    it('reports only named phases of this isolated evaluation once across both native passes', async () => {
      enableNative();
      const check = await edit(), phases: string[] = [];
      const result: any = await check(stage => phases.push(stage));
      expect(result.ok).toBeTrue();
      const native = phases.slice(phases.lastIndexOf('verify') + 1, -1);
      expect(native).toEqual(['replay', 'load', 'resources', 'ui', 'generate', 'readback']);
    });

    for (const concurrent of [false, true]) it('reuses only identical native verification input, concurrent=' + concurrent, async () => {
      enableNative();
      const check = await edit('\nmath_number(NUM=998)\n');
      if (concurrent) editor.workspace.getBlockById('child').setFieldValue('51', 'NUM');
      const channels = spyOn(window, 'MessageChannel').and.callThrough();
      const result: any = await check(() => {});
      expect(result.ok).withContext(JSON.stringify(result).slice(0, 512)).toBeTrue();
      // Two identity bindings, then two independent generator realms for
      // each distinct ABI. A merged edit must run both verification passes again.
      expect(channels.calls.count()).toBe(concurrent ? 6 : 4);
      expect(gate.busy).toBeFalse();
    });

    it('reads, checks and applies a 5591-block project with 166 variables and thousands of SVG root timers', async () => {
      enableNative();
      Blockly.Events.disable();
      try {
        for (let i = editor.workspace.getAllBlocks(false).length; i < 5591; i++) {
          const block = editor.workspace.newBlock('math_number', 'scale-' + i);
          block.setFieldValue(i, 'NUM');
          block.moveBy((i % 60) * 100, (1 + Math.floor(i / 60)) * 64);
        }
        for (let i = 0; i < 166; i++) editor.workspace.getVariableMap().createVariable('scaleVariable' + i, '', 'var-' + i);
      } finally { Blockly.Events.enable(); }
      await baseline();
      disk.set('workspace-mode.json', absJson({ version: 1, mode: 'project-v1' }));
      const snapshots = spyOn(editor, 'captureProjectSnapshot').and.callThrough();
      const capture = await service.captureWorkingCandidate();
      expect(snapshots.calls.count()).toBeLessThan(10);
      const { document, abs, map, contracts, attachment, published } = capture;
      const start = abs.indexOf('before'), source = abs.replace('before', 'large change');
      const changeEvidence = { version: 1, base: { document, abs, map, contracts, scope: capture.scope, attachment, published },
        steps: [{ kind: 'splices', edits: [{ start, end: start + 6, text: 'large change' }] }] };
      const requestId = crypto.randomUUID(), candidate = { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength };
      const request = { version: 2, requestId, abs: source, candidate,
        workingCandidate: { version: 1, id: crypto.randomUUID(), revisionHash: 'e'.repeat(64) } };
      const check: any = await tools().execute('abs_validate', request, source, undefined, undefined, scope.projectKey, { changeEvidence });
      expect(check.ok).withContext(JSON.stringify(check).slice(0, 512)).toBeTrue();
      expect(roots().getFieldValue('TEXT')).toBe('before');
      const validation = { ...check.receipt, libraryRuntimeFingerprint: 'a'.repeat(64) };
      await new OriginalRequestAdmissions(port, scope.projectKey).reserveApplication(requestId, candidate.hash, () => {}, validation);
      const applied: any = await tools().execute('abs_apply', { version: 2, requestId, abs: source, validation },
        source, undefined, undefined, scope.projectKey, { changeEvidence });
      expect(applied.ok).withContext(JSON.stringify(applied).slice(0, 512)).toBeTrue();
      expect(roots().getFieldValue('TEXT')).toBe('large change');
      expect(editor.workspace.getAllBlocks(false).length).toBe(5591);
      expect(editor.workspace.getVariableMap().getAllVariables().length).toBe(166);
      expect((await service.captureWorkingCandidate()).abs).toContain('large change');
      expect(gate.busy).toBeFalse();
    }, 90000);
  });

  const enableNativeStorage = () => {
    enableNative();
    const open = window['fs'].openProjectSyncStorage;
    window['fs'].openProjectSyncStorage = async (path, guard) => ({ ...await open(path, guard), nativeProjectVersion: 1 });
    const original = editor.captureProjectSnapshot().document, abi = absJson(original);
    disk.set('project.abi', abi);
    return { original, abi };
  };

  describe('native storage with an unmarked workspace', () => {
    beforeEach(async () => {
      const { original, abi } = enableNativeStorage();
      window['fs'].readFileSync = () => disk.get('project.abi');
      editor.getProjectAbiForSave = (document = editor.captureProjectSnapshot().document) => document;
      project.rememberLoadedProject(scope.projectKey, abi, original);
      const before = [...disk];
      const reply = await service.prepareWorkspaceModeMigration();
      expect(reply).toEqual(jasmine.objectContaining({ ok: true, protocol: jasmine.objectContaining({
        workspaceMode: 'overlay-v1', supportedWorkspaceModes: jasmine.arrayContaining(['project-v1']),
      }), migrationDeferred: { version: 1, reason: 'saved-program-unavailable' } }));
      expect('migration' in reply).toBeFalse();
      expect([...disk]).toEqual(before);
    });

    const change = async (version: 1 | 2) => {
      const { document, abs, map, contracts, attachment, published, scope: pages } =
        await service.captureWorkingCandidate([], version === 2);
      const start = abs.indexOf('before'), source = abs.replace('before', 'after');
      const changeEvidence = { version, base: { document, abs, map, contracts, scope: pages, attachment, published },
        steps: [{ kind: 'splices', edits: [{ start, end: start + 6, text: 'after' }] }] };
      const requestId = crypto.randomUUID(), tools = new AbsGenerationToolsService(service);
      const candidate = { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength };
      const request = { version: 2, requestId, abs: source, candidate,
        workingCandidate: { version: 1, id: crypto.randomUUID(), revisionHash: 'e'.repeat(64) } };
      const check: any = await tools.execute('abs_validate', request, source, undefined, undefined, scope.projectKey, { changeEvidence });
      if (!check.ok) return check;
      const validation = { ...check.receipt, libraryRuntimeFingerprint: 'a'.repeat(64) };
      await new OriginalRequestAdmissions(port, scope.projectKey).reserveApplication(requestId, candidate.hash, () => {}, validation);
      return tools.execute('abs_apply', { version: 2, requestId, abs: source, validation },
        source, undefined, undefined, scope.projectKey, { changeEvidence });
    };

    for (const version of [1, 2] as const) {
      it('commits and reopens the first change using the v' + version + ' evidence format', async () => {
        const applied = await change(version);
        expect(applied.ok).withContext(JSON.stringify(applied).slice(0, 700)).toBeTrue();
        expect(roots().getFieldValue('TEXT')).toBe('after');
        expect(disk.get('project.abi')).toContain('after');
        expect(disk.has('native-project.json')).toBe(version === 2);
        for (const key of ['project.abs', 'project.abs.map.json', 'committed.json']) expect(disk.has(key)).toBe(version === 1);
        if (version === 1) {
          const saved = await new AbsBaselineStore(port, scope).readCommittedSnapshot();
          expect(saved?.abi).toBe(disk.get('project.abi'));
          expect(saved?.projection.abs).toBe(disk.get('project.abs'));
          expect(absMapJson(saved!.projection.map)).toBe(disk.get('project.abs.map.json'));
        }
        const { restoreAbsProjectCaches } = await import('./abs-project-open');
        const reopened = await restoreAbsProjectCaches({ ...port, nativeProjectVersion: 1 }, scope.projectKey, () => {},
          { preferSavedAbi: true });
        expect(reopened).toBe(disk.get('project.abi'));
        editor.loadProjectDocument(JSON.parse(reopened!));
        expect((await service.captureWorkingCandidate([], version === 2)).abs).toContain('after');
      });
    }

    const inspect = (options = {}): Promise<any> => new AbsGenerationToolsService(service).execute('abs_recovery', {
      version: 2, requestId: crypto.randomUUID(), action: 'history_inspect', ...options,
    });
    const restore = async (base: string, source: string, expected: any) => ({
      version: 2, requestId: `pub2-${crypto.randomUUID()}`, action: 'history_publish',
      history: { id: crypto.randomUUID(), expected,
        base: { source: base, hash: await hashAbsText(base), bytes: new TextEncoder().encode(base).byteLength },
        candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength }, source },
    });
    it('round trips pre-native History through inspection, undo, duplicate observation and redo', async () => {
      const before = (await service.captureWorkingCandidate()).abs;
      expect((await change(1)).ok).toBeTrue();
      const after = disk.get('project.abs')!, tools = new AbsGenerationToolsService(service);
      const snapshot = await inspect({ checkWorking: true });
      expect(snapshot.workingProgramChecked).toBeTrue();
      expect(snapshot.abs).toBe(after);
      const undo = await restore(after, before, snapshot.evidence.binding);
      const restored: any = await tools.execute('abs_recovery', undo);
      expect(restored.result.publication.status).toBe('COMMITTED');
      expect(roots().getFieldValue('TEXT')).toBe('before');
      expect(disk.get('project.abi')).toContain('before');
      const persisted = [...disk];
      await tools.execute('abs_recovery', undo);
      expect([...disk]).toEqual(persisted);
      const current = await inspect();
      expect(current.abs).toBe(disk.get('project.abs'));
      expect(current.evidence.binding).toEqual(restored.result.evidence.binding);
      const redone: any = await tools.execute('abs_recovery', await restore(before, after, current.evidence.binding));
      expect(redone.result.publication.status).toBe('COMMITTED');
      expect(roots().getFieldValue('TEXT')).toBe('after');
      expect(disk.get('project.abi')).toContain('after');
      expect(disk.get('project.abs')).toContain('TEXT="after"');
      expect(disk.has('native-project.json')).toBeFalse();
    });

    it('keeps native History independent of legacy mirrors and rejects an unknown reader version', async () => {
      expect((await change(1)).ok).toBeTrue();
      const persisted = [...disk];
      for (const key of ['project.abs', 'project.abs.map.json', 'committed.json']) unreadableMirrors.set(key, Uint8Array.of(0xff));
      for (const options of [{ nativeProjectVersion: 1 }, { verifyNativeCanvas: true }]) {
        const snapshot = await inspect(options);
        expect(snapshot.abi).toBe(disk.get('project.abi'));
        expect(snapshot.evidence.binding.kind).toBe('native-project');
        expect(snapshot.abs).toBeUndefined();
      }
      expect((await inspect({ nativeProjectVersion: '1' })).code).toBe('ABS_REQUEST_INVALID');
      expect([...disk]).toEqual(persisted);
    });

    it('refuses inspection and admission over a pending ABS writer without consuming the History request', async () => {
      const before = (await service.captureWorkingCandidate()).abs;
      expect((await change(1)).ok).toBeTrue();
      const snapshot = await inspect(), undo = await restore(snapshot.abs, before, snapshot.evidence.binding);
      const tools = new AbsGenerationToolsService(service);
      disk.set('prepared.json', 'earlier writer');
      const persisted = [...disk];
      expect((await inspect()).code).toBe('ABS_TRANSACTION_PENDING');
      const blocked: any = await tools.execute('abs_recovery', undo);
      expect(blocked.code).toBe('ABS_TRANSACTION_PENDING');
      expect([...disk]).toEqual(persisted);
      expect(roots().getFieldValue('TEXT')).toBe('after');
      disk.delete('prepared.json');
      const retry: any = await tools.execute('abs_recovery', undo);
      expect(retry.result.publication.status).toBe('COMMITTED');
      expect(roots().getFieldValue('TEXT')).toBe('before');
    });

    it('keeps the completed legacy History receipt but clears current after native takeover', async () => {
      const before = (await service.captureWorkingCandidate()).abs;
      expect((await change(1)).ok).toBeTrue();
      const snapshot = await inspect(), undo = await restore(snapshot.abs, before, snapshot.evidence.binding);
      const tools = new AbsGenerationToolsService(service);
      const saved: any = await tools.execute('abs_recovery', undo);
      expect(saved.publicationObservation.current).toBeTrue();
      for (const marker of ['native-prepared.json', 'native-project.json']) {
        disk.set(marker, 'newer writer');
        const persisted = [...disk];
        for (const action of ['history_observe', 'history_publish']) {
          const reply: any = await tools.execute('abs_recovery', { ...undo, action });
          expect(reply.saveReceipt.state).toBe('completed');
          expect(reply.result.publication.status).toBe('COMMITTED');
          expect(reply.result.evidence).toEqual(saved.result.evidence);
          expect(reply.publicationObservation.current).toBeFalse();
          expect(reply.result.absPersistence.verified).toBeFalse();
          expect(reply.result.absPersistence.originalPublicationVerified).toBeTrue();
        }
        expect([...disk]).toEqual(persisted);
        disk.delete(marker);
      }
    });

    for (const marker of ['native-project.json', 'native-prepared.json']) {
      it('rejects the legacy History request when the native writer takes ownership via ' + marker, async () => {
        const before = (await service.captureWorkingCandidate()).abs;
        expect((await change(1)).ok).toBeTrue();
        const snapshot = await inspect(), undo = await restore(snapshot.abs, before, snapshot.evidence.binding);
        disk.set(marker, 'competing writer');
        const persisted = [...disk];
        const result: any = await new AbsGenerationToolsService(service).execute('abs_recovery', undo);
        expect(result.code).toBe('ABS_HISTORY_BASELINE_STALE');
        expect([...disk]).toEqual(persisted);
        expect(roots().getFieldValue('TEXT')).toBe('after');
      });
    }

    it('keeps ordinary saves native and refuses a legacy edit after the first native save', async () => {
      const request = { version: 2 as const, requestId: `pub2-${crypto.randomUUID()}`, operation: 'project_save' as const };
      expect((await project.save(scope.projectKey, request)).projectSaved).toBeTrue();
      expect(disk.has('native-project.json')).toBeTrue();
      for (const key of ['project.abs', 'project.abs.map.json', 'committed.json']) expect(disk.has(key)).toBeFalse();
      const before = [...disk];
      expect(await change(1)).toEqual(jasmine.objectContaining({ ok: false, code: 'ABS_NATIVE_IMPORT_REQUIRED' }));
      expect([...disk]).toEqual(before);
      expect(roots().getFieldValue('TEXT')).toBe('before');
    });
  });

  describe('NativeOwnership cold canvas', () => {
    beforeEach(async () => {
      const { original, abi } = enableNativeStorage();
      disk.set('workspace-mode.json', absJson({ version: 1, mode: 'project-v1' }));
      for (const key of ['project.abs', 'project.abs.map.json', 'committed.json'])
        unreadableMirrors.set(key, Uint8Array.of(0xff, 0xc3, 0x28));
      const { restoreAbsProjectCaches } = await import('./abs-project-open');
      expect(await restoreAbsProjectCaches({ ...port, nativeProjectVersion: 1 }, scope.projectKey, () => {},
        { preferSavedAbi: true })).toBe(abi);
      window['fs'].readFileSync = () => disk.get('project.abi');
      editor.getProjectAbiForSave = (document = editor.captureProjectSnapshot().document) => document;
      project.rememberLoadedProject(scope.projectKey, abi, original);
      expect(disk.has('native-project.json')).toBeFalse();
    });

    afterEach(() => {
      expect(unreadableMirrors.size).toBe(3);
      expect(rawArchives.size).toBe(0);
      expect(gate.busy).toBeFalse();
    });

    it('inspects the saved native ABI without initializing mirrors or settling a pending save', async () => {
      const before = [...disk];
      const result = await service.inspectGeneration();
      expect(result.diagnostics).toEqual(jasmine.objectContaining({ nativeProjectVersion: 1, status: 'ready', issues: [] }));
      expect([...disk]).toEqual(before);
      disk.set('native-prepared.json', 'pending');
      const pending = [...disk];
      expect((await service.inspectGeneration()).diagnostics.issues).toEqual(['ABS_TRANSACTION_PENDING']);
      expect([...disk]).toEqual(pending);
    });

    for (const mode of ['current', 'target', 'stale', 'late', 'tampered', 'viewport']) {
      it('reviews only the overlapping native field and protects the rest of the canvas: ' + mode, async () => {
        const capture = await service.captureWorkingCandidate([], true);
        const { document, abs, map, contracts, attachment } = capture;
        const start = abs.indexOf('before'), source = abs.replace('before', 'from AI');
        const evidence = { version: 2, base: { document, abs, map, contracts, scope: capture.scope, attachment, published: null },
          steps: [{ kind: 'splices', edits: [{ start, end: start + 6, text: 'from AI' }] }] };
        const requestId = crypto.randomUUID(), tools = new AbsGenerationToolsService(service);
        const candidate = { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength };
        const request = { version: 2, requestId, abs: source, candidate,
          workingCandidate: { version: 1, id: crypto.randomUUID(), revisionHash: 'e'.repeat(64) } };
        const check = (changeEvidence: any): Promise<any> => tools.execute('abs_validate', request, source,
          undefined, undefined, scope.projectKey, { changeEvidence });
        const saved = disk.get('project.abi');
        roots().setFieldValue('manual', 'TEXT');
        editor.workspace.getBlockById('child').setFieldValue('51', 'NUM');
        const failure = await check(evidence);
        expect(failure.code).withContext(JSON.stringify(failure).slice(0, 700)).toBe('ABS_DOCUMENT_MERGE_CONFLICT');
        const { field, reason, workingVersion, resolutionKey, conflictValues, choiceAvailable } = failure.diagnostic;
        expect(conflictValues).toEqual({ base: { present: true, value: 'before' }, current: { present: true, value: 'manual' },
          target: { present: true, value: 'from AI' } });
        expect(choiceAvailable).toBeTrue();
        if (mode === 'viewport') editor.setViewState({ scale: 0.63, scrollX: 100, scrollY: 42 });
        const live = await service.captureWorkingCandidate([], true, 'review');
        expect(workingVersion).toBe(live.working.reviewVersion);
        expect(live.working.replacementVersion).toBeUndefined();
        expect(live.abs).toContain('manual');
        expect(disk.get('project.abi')).toBe(saved);
        const selected = { field, reason, choice: mode === 'current' ? 'current' : 'target',
          resolutionKey: mode === 'tampered' ? 'sha256:' + '0'.repeat(64) : resolutionKey };
        const changeEvidence = { ...evidence, review: { workingVersion, choices: [selected] } };
        if (mode === 'stale') roots().setFieldValue('newer', 'TEXT');
        request.requestId = crypto.randomUUID();
        const validated = await check(changeEvidence);
        if (mode === 'stale' || mode === 'tampered') {
          expect(validated.code).withContext(JSON.stringify(validated).slice(0, 700)).toBe('ABS_MERGE_RESOLUTION_STALE');
          expect(roots().getFieldValue('TEXT')).toBe(mode === 'stale' ? 'newer' : 'manual');
          expect(disk.get('project.abi')).toBe(saved);
          return;
        }
        expect(validated.ok).withContext(JSON.stringify(validated).slice(0, 700)).toBeTrue();
        const validation = { ...validated.receipt, libraryRuntimeFingerprint: 'a'.repeat(64) };
        await new OriginalRequestAdmissions(port, scope.projectKey).reserveApplication(request.requestId, candidate.hash, () => {}, validation);
        if (mode === 'late') roots().setFieldValue('newer', 'TEXT');
        const applied: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, abs: source, validation },
          source, undefined, undefined, scope.projectKey, { changeEvidence });
        if (mode === 'late') {
          expect(applied.code).toBe('ABS_MERGE_RESOLUTION_STALE');
          expect(applied.publication.status).toBe('NOT_COMMITTED');
          expect(roots().getFieldValue('TEXT')).toBe('newer');
          expect(disk.get('project.abi')).toBe(saved);
          return;
        }
        expect(applied.ok).withContext(JSON.stringify(applied).slice(0, 700)).toBeTrue();
        expect(roots().getFieldValue('TEXT')).toBe(selected.choice === 'target' ? 'from AI' : 'manual');
        expect(editor.workspace.getBlockById('child').getFieldValue('NUM')).toBe(51);
        expect(disk.get('project.abi')).toContain(selected.choice === 'target' ? 'from AI' : 'manual');
      });
    }

    it('accepts one v2 change against a saved ABI before the first manual save and rejects replay chains', async () => {
      const capture = await service.captureWorkingCandidate([], true);
      const { document, abs, map, contracts, attachment } = capture;
      const start = abs.indexOf('before'), source = abs.replace('before', 'native import');
      const changeEvidence = { version: 2, base: { document, abs, map, contracts, scope: capture.scope, attachment, published: null },
        steps: [{ kind: 'splices', edits: [{ start, end: start + 6, text: 'native import' }] }] };
      const requestId = crypto.randomUUID(), tools = new AbsGenerationToolsService(service);
      const candidate = { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength };
      const request = { version: 2, requestId, abs: source, candidate,
        workingCandidate: { version: 1, id: crypto.randomUUID(), revisionHash: 'e'.repeat(64) } };
      const before = [...disk];
      const rejected = await tools.execute('abs_validate', request, source, undefined, undefined, scope.projectKey,
        { changeEvidence: { ...changeEvidence, steps: [...changeEvidence.steps, ...changeEvidence.steps] } });
      expect(rejected).toEqual(jasmine.objectContaining({ ok: false, code: 'ABS_REQUEST_INVALID' }));
      expect([...disk]).toEqual(before);
      const check: any = await tools.execute('abs_validate', request, source, undefined, undefined, scope.projectKey, { changeEvidence });
      expect(check.ok).withContext(JSON.stringify(check).slice(0, 1000)).toBeTrue();
      const validation = { ...check.receipt, libraryRuntimeFingerprint: 'a'.repeat(64) };
      const admissions = new OriginalRequestAdmissions(port, scope.projectKey);
      await admissions.reserveApplication(requestId, candidate.hash, () => {}, validation);
      editor.workspace.getBlockById('child').setFieldValue('51', 'NUM');
      const applied: any = await tools.execute('abs_apply', { version: 2, requestId, abs: source, validation },
        source, undefined, undefined, scope.projectKey, { changeEvidence });
      expect(applied.ok).withContext(JSON.stringify(applied).slice(0, 1000)).toBeTrue();
      expect(roots().getFieldValue('TEXT')).toBe('native import');
      expect(editor.workspace.getBlockById('child').getFieldValue('NUM')).toBe(51);
      expect(JSON.parse(disk.get('project.abi')!).pages[1].custom.preserved).toBeTrue();
      expect(disk.has('native-project.json')).toBeTrue();
      const observed = await service.observeApplication(requestId);
      expect(observed.receipt.changeEvidenceHash).toBe(await hashAbsText(absJson(changeEvidence)));
      expect(observed.receipt).toEqual(applied.receipt);
    });

    it('negotiates and previews a native replacement without bootstrapping a legacy projection', async () => {
      const before = [...disk];
      const protocol = await service.prepareWorkspaceModeMigration();
      expect(protocol).toEqual(jasmine.objectContaining({ ok: true, protocol: jasmine.objectContaining({
        workspaceModeBinding: { version: 2, attachment: port.attachment },
      }) }));
      const preview = await service.captureFullReplacementFromUi();
      expect([...disk]).toEqual(before);
      const result = await service.replaceFromUi(preview.source.replace('before', 'after'), preview.workingVersion);
      expect(result.publication.status).toBe('COMMITTED');
      expect(roots().getFieldValue('TEXT')).toBe('after');
      expect(disk.has('native-project.json')).toBeTrue();
      await expectAsync(service.replaceFromUi(preview.source, preview.workingVersion))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_REPLACEMENT_STALE' }));
      expect(roots().getFieldValue('TEXT')).toBe('after');
    });

    it('leaves a pending native publication untouched while refusing a new preview', async () => {
      disk.set('native-prepared.json', 'existing writer');
      const before = [...disk];
      await expectAsync(service.captureFullReplacementFromUi())
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_TRANSACTION_PENDING' }));
      expect([...disk]).toEqual(before);
      expect(roots().getFieldValue('TEXT')).toBe('before');
    });

    it('publishes native save outputs and observes the saved canvas without ABS history', async () => {
      const request = { version: 2 as const, requestId: `pub2-${crypto.randomUUID()}`, operation: 'project_save' as const };
      const saved = await project.save(scope.projectKey, request);
      expect(saved.projectSaved).toBeTrue();
      expect(project.publishPreparedSaveOutputs).toHaveBeenCalledTimes(1);
      const observed = await service.observeNativeSave(scope.projectKey, request);
      expect(observed?.saveReceipt.state).toBe('completed');
      expect(observed?.result?.['nativePersistence']).toEqual(jasmine.objectContaining({ verified: true }));
      expect(await service.inspectHistoryProgram(false, true)).toEqual(jasmine.objectContaining({ canvasSaved: true }));
    });
  });

  for (const mode of ['project-v1', 'overlay-v1']) {
    it(`workspace v1 replays changes, commits and verifies the result without Agent history (${mode})`, async () => {
      enableNative(); await baseline();
      disk.set('workspace-mode.json', absJson({ version: 1, mode }));
      const capture = await service.captureWorkingCandidate();
      const { document, abs, map, contracts, attachment, published } = capture;
      const start = abs.indexOf('before'), source = abs.replace('before', 'test change');
      const changeEvidence = { version: 1, base: { document, abs, map, contracts, scope: capture.scope, attachment, published },
        steps: [{ kind: 'splices', edits: [{ start, end: start + 6, text: '😀' }] },
          { kind: 'splices', edits: [{ start, end: start + 2, text: 'test change' }] }] };
      const requestId = crypto.randomUUID(), tools = new AbsGenerationToolsService(service);
      const candidate = { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength };
      const request = { version: 2, requestId, abs: source, candidate,
        workingCandidate: { version: 1, id: crypto.randomUUID(), revisionHash: 'e'.repeat(64) } };
      const read = spyOn(port, 'read').and.callThrough();
      const check: any = await tools.execute('abs_validate', request, source, undefined, undefined, scope.projectKey, { changeEvidence });
      expect(check.ok).withContext(JSON.stringify(check)).toBeTrue();
      const validation = { ...check.receipt, libraryRuntimeFingerprint: 'a'.repeat(64) };
      const guard = () => {}, admissions = new OriginalRequestAdmissions(port, scope.projectKey);
      await admissions.reserveApplication(requestId, candidate.hash, guard, validation);
      await expectAsync(admissions.assertApplicationWriter(requestId, candidate.hash, port)).toBeRejected();
      // Discard the prepared cache and force a fresh merge over an unrelated user edit.
      editor.workspace.getBlockById('child').setFieldValue('51', 'NUM');
      const applied: any = await tools.execute('abs_apply', { version: 2, requestId, abs: source, validation },
        source, undefined, undefined, scope.projectKey, { changeEvidence });
      expect(applied.ok).withContext(JSON.stringify(applied)).toBeTrue();
      expect(roots().getFieldValue('TEXT')).toBe('test change');
      expect(editor.workspace.getBlockById('child').getFieldValue('NUM')).toBe(51);
      const observed = await service.observeApplication(requestId);
      expect(observed.receipt.changeEvidenceHash).toBe(await hashAbsText(absJson(changeEvidence)));
      const current = await new AbsBaselineStore(port, scope).readCommittedSnapshot();
      const saved = [...disk], lock = spyOn(port, 'withLock').and.callThrough();
      const reopened = new AbsApplicationJournal({ ...port,
        executor: { ...port.executor!, hostPid: 301, storagePid: 302, instanceId: 'new-reader' } }, scope.projectKey);
      const cold = await reopened.observe(requestId, guard, port.executor!.hostPid);
      expect(cold.result.receipt).toEqual(applied.receipt);
      expect(cold.result.applicationObservation.current).toBeFalse();
      for (const result of [applied, observed, cold.result]) {
        expect(await observeWorkspaceCommit(result, scope.projectKey, guard))
          .toEqual({ current: 'matches', acceptedSource: current!.projection.abs });
      }
      expect(lock).not.toHaveBeenCalled(); expect([...disk]).toEqual(saved);
      expect(read.calls.allArgs().some(([key]) => key.startsWith('history-objects/'))).toBeFalse();
      expect(saved.some(([key, text]) => key.startsWith('recoveries/') && text.includes('"changeEvidence":'))).toBeFalse();
      const unknown = { current: 'unknown' as const };
      expect(await observeWorkspaceCommit(applied, scope.projectKey, () => { throw Error('project moved'); })).toEqual(unknown);
      disk.set('prepared.json', '{}');
      expect(await observeWorkspaceCommit(applied, scope.projectKey, guard)).toEqual(unknown);
      disk.delete('prepared.json');
      const oldMap = disk.get('project.abs.map.json')!;
      disk.set('project.abs.map.json', '{}');
      expect(await observeWorkspaceCommit(applied, scope.projectKey, guard)).toEqual(unknown);
      disk.set('project.abs.map.json', oldMap);
      editor.workspace.getBlockById('child').setFieldValue('77', 'NUM');
      expect((await service.exportGeneration({ save: true })).publication.status).toBe('COMMITTED');
      expect(await observeWorkspaceCommit(applied, scope.projectKey, guard)).toEqual({ current: 'changed' });
    });
  }

  it('workspace v1 replacement carries no implicit deletion authority', async () => {
    editor.workspace.newBlock('math_number', 'retained-root').setFieldValue(91, 'NUM');
    await baseline();
    const capture = await service.captureWorkingCandidate([], true);
    const { document, abs, map, contracts, attachment, published } = capture;
    const source = splitAbsState(abs).program.replace(/^math_number\((?:NUM=)?91\)[^\S\r\n]*$/m, '');
    const changeEvidence = { version: 1, base: { document, abs, map, contracts, scope: capture.scope, attachment, published },
      steps: [{ kind: 'replace', source }] };
    const before = [...disk], tools = new AbsGenerationToolsService(service);
    const rejected = await tools.execute('abs_validate', { version: 2, requestId: crypto.randomUUID(), abs: source,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength },
      workingCandidate: { version: 1, id: crypto.randomUUID(), revisionHash: 'e'.repeat(64) } },
      source, undefined, undefined, scope.projectKey, { changeEvidence });
    expect(rejected).toEqual(jasmine.objectContaining({ ok: false, code: 'ABS_DELETION_INTENT_REQUIRED' }));
    expect([...disk]).toEqual(before);
    expect(editor.workspace.getBlockById('retained-root')).not.toBeNull();
  });

  it('R3 frozen Working candidate survives an independent save and merges later unrelated Working edits', async () => {
    enableNative();
    await baseline();
    editor.workspace.getBlockById('child').setFieldValue('51', 'NUM');
    const capture = await service.captureWorkingCandidate(), source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
    const workingCandidate = await retainWorkingCandidate(capture, source);
    editor.workspace.newBlock('math_number', 'later-user-C').setFieldValue('73', 'NUM');
    expect((await service.exportGeneration({ save: true })).publication.status).toBe('COMMITTED');
    const request: any = { version: 2, requestId: crypto.randomUUID(), workingCandidate,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const bound = await service.bindWorkingCandidate(source, request);
    const validation = await service.validateGeneration(source, bound);
    expect(validation.workingCandidate).toEqual(workingCandidate);
    const result = await service.applyGeneration(source, validation.base.generation, {}, validation);
    expect(result.publication.status).toBe('COMMITTED'); expect(roots().getFieldValue('TEXT')).toBe('candidate A');
    expect(editor.workspace.getBlockById('child').getFieldValue('NUM')).toBe(51);
    expect(editor.workspace.getBlockById('later-user-C').getFieldValue('NUM')).toBe(73);
    expect(JSON.parse(capture.document).pages[1].custom).toEqual({ preserved: true });
  });

  it('R3 applies the exact candidate after a user moves its edited stack to another page and selects that page', async () => {
    await baseline();
    const capture = await service.captureWorkingCandidate(), source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
    const workingCandidate = await retainWorkingCandidate(capture, source);
    const moved = editor.captureProjectSnapshot().document;
    moved.pages[1].content.blocks.blocks.push(moved.pages[0].content.blocks.blocks.shift());
    moved.activePageId = 'other'; moved.openedPageIds.push('other'); editor.loadProjectDocument(moved);
    const bound = await service.bindWorkingCandidate(source, { version: 2, requestId: crypto.randomUUID(), workingCandidate,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } } as any);
    const validation = await service.validateGeneration(source, bound);
    const result = await service.applyGeneration(source, validation.base.generation, {}, validation);
    expect(result.publication.status).toBe('COMMITTED');
    const actual = editor.captureProjectSnapshot().document;
    expect(actual.activePageId).toBe('other'); expect(actual.pages[0].content.blocks.blocks.length).toBe(0);
    expect(actual.pages[1].content.blocks.blocks[0].id).toBe('protected');
    expect(actual.pages[1].content.blocks.blocks[0].fields.TEXT).toBe('candidate A');
  });

  it('R3 edits its original inactive page without changing the selected page or requiring a Published head', async () => {
    enableNative();
    const capture = await service.captureWorkingCandidate(), source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
    expect(capture.published).toBeNull();
    const workingCandidate = await retainWorkingCandidate(capture, source);
    editor.switchPage('other');
    const bound = await service.bindWorkingCandidate(source, { version: 2, requestId: crypto.randomUUID(), workingCandidate,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } } as any);
    const validation = await service.validateGeneration(source, bound);
    const result = await service.applyGeneration(source, validation.base.generation, {}, validation);
    expect(result.publication.status).toBe('COMMITTED');
    const actual = editor.captureProjectSnapshot().document;
    expect(actual.activePageId).toBe('other'); expect(actual.pages[1].content.blocks.blocks.length).toBe(0);
    expect(actual.pages[0].content.blocks.blocks[0].fields.TEXT).toBe('candidate A');
    expect(JSON.parse(disk.get('project.abi')!).pages[0].content.blocks.blocks[0].fields.TEXT).toBe('candidate A');
  });

  it('R3 preserves an external ABI-only program change instead of accepting its newly observed bytes as overwrite permission', async () => {
    await baseline();
    const capture = await service.captureWorkingCandidate(), source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
    const workingCandidate = await retainWorkingCandidate(capture, source);
    const external = JSON.parse(disk.get('project.abi')!); external.pages[0].content.blocks.blocks[0].fields.TEXT = 'external edit';
    disk.set('project.abi', absJson(external)); const before = [...disk];
    const bound = await service.bindWorkingCandidate(source, { version: 2, requestId: crypto.randomUUID(), workingCandidate,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } } as any);
    await expectAsync(service.validateGeneration(source, bound)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DISK_CONFLICT' }));
    expect([...disk]).toEqual(before); expect(roots().getFieldValue('TEXT')).toBe('before');
    expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(gate.busy).toBeFalse();
  });

  it('R3 first-publication admits verified loaded S0 while Working C is dirty and Published does not exist', async () => {
    enableNative();
    const saved = absJson(editor.captureProjectSnapshot().document);
    disk.set('project.abi', saved);
    (project as any).readSavedAbiRecipe = (path: string) => path === scope.projectKey ? saved : undefined;
    editor.workspace.getBlockById('child').setFieldValue(51, 'NUM');
    const capture = await service.captureWorkingCandidate(), source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
    expect(capture.published).toBeNull(); expect(disk.has('committed.json')).toBeFalse();
    const workingCandidate = await retainWorkingCandidate(capture, source);
    const bound = await service.bindWorkingCandidate(source, { version: 2, requestId: crypto.randomUUID(), workingCandidate,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } } as any);
    const validation = await service.validateGeneration(source, bound);
    expect(disk.get('project.abi')).toBe(saved); expect(disk.has('committed.json')).toBeFalse();
    const result = await service.applyGeneration(source, validation.base.generation, {}, validation);
    expect(result.publication.status).toBe('COMMITTED');
    expect(roots().getFieldValue('TEXT')).toBe('candidate A');
    expect(editor.workspace.getBlockById('child').getFieldValue('NUM')).toBe(51);
  });

  it('R3 first-publication rejects an external disk program despite an older verified loaded S0', async () => {
    const saved = absJson(editor.captureProjectSnapshot().document);
    disk.set('project.abi', saved);
    (project as any).readSavedAbiRecipe = () => saved;
    editor.workspace.getBlockById('child').setFieldValue(51, 'NUM');
    const capture = await service.captureWorkingCandidate(), source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
    const workingCandidate = await retainWorkingCandidate(capture, source);
    const external = JSON.parse(saved); external.pages[0].content.blocks.blocks[0].fields.TEXT = 'external';
    disk.set('project.abi', absJson(external)); const before = [...disk];
    const bound = await service.bindWorkingCandidate(source, { version: 2, requestId: crypto.randomUUID(), workingCandidate,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } } as any);
    await expectAsync(service.validateGeneration(source, bound)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DISK_CONFLICT' }));
    expect([...disk]).toEqual(before); expect(editor.workspace.getBlockById('child').getFieldValue('NUM')).toBe(51);
  });

  it('R3 first-publication refuses newly observed disk authority when the loaded recipe is missing', async () => {
    disk.set('project.abi', absJson(editor.captureProjectSnapshot().document));
    (project as any).readSavedAbiRecipe = () => undefined;
    editor.workspace.getBlockById('child').setFieldValue(51, 'NUM');
    const capture = await service.captureWorkingCandidate(), source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
    const workingCandidate = await retainWorkingCandidate(capture, source), before = [...disk];
    const bound = await service.bindWorkingCandidate(source, { version: 2, requestId: crypto.randomUUID(), workingCandidate,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } } as any);
    await expectAsync(service.validateGeneration(source, bound)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DISK_CONFLICT' }));
    expect([...disk]).toEqual(before);
  });

  it('R3 reads an exact legacy G0 without rebinding it to newer Published or Working content', async () => {
    const saved = await baseline();
    const original = { generation: saved.generation, absHash: await hashAbsText(saved.source),
      mapHash: (await hashAbsText(disk.get('project.abs.map.json')!)).slice(7) };
    editor.workspace.getBlockById('child').setFieldValue(72, 'NUM'); await service.exportGeneration({ save: true });
    roots().setFieldValue('dirty current', 'TEXT'); editor.switchPage('other'); const before = [...disk];
    const restored = await service.captureLegacyCandidate(original);
    expect(restored.abs).toBe(saved.source); expect(JSON.parse(restored.map).generation).toBe(saved.generation);
    expect(restored.scope.pageIds).toEqual(['main']); expect(editor.getActivePageId()).toBe('other');
    expect([...disk]).toEqual(before);
    await expectAsync(service.captureLegacyCandidate({ ...original, mapHash: 'b'.repeat(64) }))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_LEGACY_CANDIDATE_UNPROVEN' }));
    expect([...disk]).toEqual(before);
  });

  it('R3 advances its own materialized A to B without treating its earlier revision as a competing user draft', async () => {
    await baseline();
    const capture = await service.captureWorkingCandidate(), sourceA = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
    const refA = await retainWorkingCandidate(capture, sourceA), original = JSON.parse(disk.get(`history-objects/${refA.revisionHash}`)!);
    const put = async (text: string) => {
      const hash = (await hashAbsText(text)).slice(7); disk.set(`history-objects/${hash}`, text);
      return { hash, bytes: new TextEncoder().encode(text).length };
    };
    const start = sourceA.indexOf('candidate A'), sourceB = sourceA.slice(0, start) + 'candidate B' + sourceA.slice(start + 'candidate A'.length);
    const revision = { ...original, parent: refA, source: await put(sourceB),
      derivation: { kind: 'splices', edits: await put(absJson([{ start, end: start + 'candidate A'.length, text: 'candidate B' }])) } };
    const workingCandidate = { version: 1 as const, id: refA.id, revisionHash: (await put(absJson(revision))).hash };
    disk.set('project.abs', sourceA);
    const bound = await service.bindWorkingCandidate(sourceB, { version: 2, requestId: crypto.randomUUID(), workingCandidate,
      candidate: { hash: await hashAbsText(sourceB), bytes: new TextEncoder().encode(sourceB).length } } as any);
    const validation = await service.validateGeneration(sourceB, bound);
    const result = await service.applyGeneration(sourceB, validation.base.generation, {}, validation);
    expect(result.publication.status).toBe('COMMITTED'); expect(roots().getFieldValue('TEXT')).toBe('candidate B');
    const operation = [...disk].filter(([key]) => /^recoveries\/operation-/.test(key)).map(([, text]) => JSON.parse(text))
      .find(value => value.application?.requestId === validation.requestId);
    expect(operation.disk.abs).toBe(sourceA); expect(operation.application.validation.workingCandidate).toEqual(workingCandidate);
  });

  it('R3 treats the public map as a derived cache while preserving damaged bytes in the original publication journal', async () => {
    await baseline();
    const capture = await service.captureWorkingCandidate(), source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
    const workingCandidate = await retainWorkingCandidate(capture, source), damaged = '{"damaged-derived-map":true}';
    disk.set('project.abs.map.json', damaged);
    const bound = await service.bindWorkingCandidate(source, { version: 2, requestId: crypto.randomUUID(), workingCandidate,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).length } } as any);
    const validation = await service.validateGeneration(source, bound);
    const result = await service.applyGeneration(source, validation.base.generation, {}, validation);
    expect(result.publication.status).toBe('COMMITTED'); expect(roots().getFieldValue('TEXT')).toBe('candidate A');
    const operation = [...disk].filter(([key]) => /^recoveries\/operation-/.test(key)).map(([, text]) => JSON.parse(text))
      .find(value => value.application?.requestId === validation.requestId);
    expect(operation.disk.map).toBe(damaged); expect(JSON.parse(disk.get('project.abs.map.json')!).generation).toBe(result.evidence!.binding.generation);
  });

  it('R2 checkpoints the complete pre-state Working document before the first native setter', async () => {
    const base = await baseline();
    const before = editor.captureProjectSnapshot().document;
    const root = roots(), original = root.setDisabledReason.bind(root);
    let admitted = 0;
    spyOn(root, 'setDisabledReason').and.callFake((disabled, reason) => {
      if (disabled && reason === 'MANUALLY_DISABLED') {
        admitted++;
        const text = disk.get('operation.json');
        expect(text).withContext('A native transform must not precede durable Working preservation').toBeDefined();
        if (text) {
          const pointer = JSON.parse(text!);
          const snapshot = JSON.parse(disk.get(`recoveries/operation-${pointer.id}.json`)!);
          expect(pointer.state).toBe('pending');
          expect(snapshot.document).toEqual(before);
          expect(snapshot.nativeSave.operation).toBe('blocks_set_state');
        }
      }
      return original(disabled, reason);
    });
    const result = await service.setBlockState({ version: 2, requestId: 'state-r2-request-0001', action: 'update',
      expectedGeneration: base.generation, changes: [{ blockId: 'protected', disabled: true }] });
    expect(result.ok).toBeTrue(); expect(admitted).toBe(1);
    expect(result.publication.status).toBe('COMMITTED');
  });

  it('R2 does not invoke any native state setter when the operation pointer cannot be preserved', async () => {
    const base = await baseline(), root = roots();
    const setter = spyOn(root, 'setDisabledReason').and.callThrough();
    failWrite = 'operation.json';
    const result = await service.setBlockState({ version: 2, requestId: 'state-r2-request-0002', action: 'update',
      expectedGeneration: base.generation, changes: [{ blockId: 'protected', disabled: true }] });
    expect(result.ok).toBeFalse(); expect(setter).not.toHaveBeenCalled();
    expect(root.getDisabledReasons().has('MANUALLY_DISABLED')).toBeFalse();
    expect(gate.blocked).toBeFalse();
  });

  it('R2 observes a state publication and consumes its original request without running the setter twice', async () => {
    const base = await baseline(), root = roots();
    const setter = spyOn(root, 'setDisabledReason').and.callThrough();
    const request = { version: 2, requestId: 'state-r2-repeat-0001', action: 'update',
      expectedGeneration: base.generation, changes: [{ blockId: 'protected', disabled: true }] };
    const original = await service.setBlockState(request), saved = [...disk];
    expect(original.ok).toBeTrue(); expect(setter).toHaveBeenCalledTimes(1);
    expect(original['projectionReceipt'].output.binding).toEqual(original.receipt.output.binding);
    expect(original['absPersistence'].verified).toBeTrue(); expect(original['finalValidation'].ok).toBeTrue();
    const repeated = await service.setBlockState(request), observed = await service.observeBlockState(request);
    expect(repeated.ok).toBeTrue(); expect(repeated.receipt).toEqual(original.receipt);
    expect(observed.saveReceipt.state).toBe('completed'); expect(observed.result!['receipt']).toEqual(original.receipt);
    expect(observed.saveReceipt.operation).toBe('blocks_set_state');
    expect(observed.result!['projectionReceipt']).toEqual(original['projectionReceipt']);
    expect(setter).toHaveBeenCalledTimes(1); expect([...disk]).toEqual(saved);
    await expectAsync(service.setBlockState({ ...request, changes: [{ blockId: 'protected', collapsed: true }] }))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_NATIVE_SAVE_REQUEST_CONFLICT' }));
    expect(setter).toHaveBeenCalledTimes(1); expect([...disk]).toEqual(saved);
  });

  it('settles the original linked board environment before ordinary dependency save', async () => {
    await service.exportGeneration({ save: true });
    const previous = window['libraryDependencies'];
    const request = { version: 2 as const, requestId: `pub2-${crypto.randomUUID()}`, operation: 'project_save' as const,
      input: { kind: 'board-config' as const, configKey: 'PartitionScheme', configValue: 'no_ota' } };
    let original: any;
    const events: string[] = [];
    const environment = {
      environmentVersion: 2,
      pendingEnvironment: async () => [
        { requestId: 'unrelated-environment', programRef: { request: { requestId: 'pub2-unrelated' } } }, original,
      ],
      settleLinkedEnvironment: jasmine.createSpy('settle').and.callFake(async (path, value) => {
        expect(path).toBe(scope.projectKey);
        expect(value.requestId).toBe(original.requestId);
        expect(value.programRef).toEqual(original.programRef);
        expect(value.observation).toEqual(jasmine.objectContaining({ state: 'completed', ref: original.programRef, current: true }));
        expect(value.observation.result.publication.status).toBe('COMMITTED');
        events.push('settled');
      }),
      save: jasmine.createSpy('save').and.callFake(async () => {
        if (events.at(-1) !== 'settled') throw new Error('The original program publication must be observed before choosing its environment.');
        events.push('dependencies');
      }),
    };
    const mutate = jasmine.createSpy('configure').and.callFake(async (_lease, _guard, programRef) => {
      events.push('configured'); original = { requestId: 'original-environment', programRef };
    });
    window['libraryDependencies'] = environment;
    try {
      const result: any = await project.publishRuntimeMutation(scope.projectKey, mutate, request);
      expect(result.ok).toBeTrue(); expect(result.publication.status).toBe('COMMITTED');
      expect(events).toEqual(['configured', 'settled', 'dependencies']);
      const observed = await service.observeNativeSave(scope.projectKey, request, port.executor!.hostPid!);
      expect(observed?.saveReceipt.state).toBe('completed'); expect(observed?.result?.['ok']).toBeTrue();
      await project.publishRuntimeMutation(scope.projectKey, mutate, request);
      expect(mutate).toHaveBeenCalledTimes(1); expect(environment.settleLinkedEnvironment).toHaveBeenCalledTimes(1);
      expect(environment.save).toHaveBeenCalledTimes(1); expect(gate.blocked).toBeFalse();
    } finally { window['libraryDependencies'] = previous; }
  });

  it('restores the linked environment before reconstructing an incompatible board switch', async () => {
    await service.exportGeneration({ save: true });
    roots().setFieldValue('unsaved edit', 'TEXT');
    const working = editor.captureProjectSnapshot().document;
    const abi = disk.get('project.abi');
    const previous = window['libraryDependencies'];
    const events: string[] = [];
    let pending: any[] = [];
    window['libraryDependencies'] = {
      environmentVersion: 2,
      pendingEnvironment: async () => pending,
      settleLinkedEnvironment: async (_path, original) => {
        expect(original.programRef).toEqual(pending[0].programRef);
        expect(original.observation.result.publication.status).toBe('NOT_COMMITTED');
        expect(JSON.parse(disk.get('operation.json')!).state).toBe('pending');
        expect(disk.get('project.abi')).toBe(abi);
        events.push('environment');
        pending = [];
      },
    };
    const restoreOldRuntime = spyOn(project, 'restoreRolledBackEnvironmentRuntime')
      .and.callFake(async (document, lease, guard, requestId) => {
        expect(events).toEqual(['environment']);
        expect(requestId).toBe('rejected-board-environment');
        lease.assertCurrent(); guard();
        await editor.loadProjectDocumentSettled(document, lease, guard);
        events.push('working');
      });
    const request = { version: 2 as const, requestId: `pub2-${crypto.randomUUID()}`, operation: 'project_save' as const,
      input: { kind: 'board-switch' as const, boardName: '@aily-project/board-test' } };
    try {
      const result = await project.publishRuntimeMutation(scope.projectKey, async (_lease, _guard, programRef) => {
        pending = [{ requestId: 'rejected-board-environment', programRef }];
        roots().setFieldValue('new-board-runtime', 'TEXT');
        throw Object.assign(new Error('Unsupported board field'), { code: 'ABS_FIELD_OPTION_INVALID' });
      }, request);
      expect(result.environmentRolledBack).toBeTrue();
      expect(result.code).toBe('ABS_FIELD_OPTION_INVALID');
      expect(result.projectSaved).toBeFalse();
      expect(restoreOldRuntime).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['environment', 'working']);
      expect(editor.captureProjectSnapshot().document).toEqual(working);
      expect(disk.get('project.abi')).toBe(abi);
      expect(JSON.parse(disk.get('operation.json')!).state).toBe('restored');
      const nextSave = await project.save(scope.projectKey);
      expect(nextSave.projectSaved).toBeTrue();
      expect(disk.get('project.abi')).toContain('unsaved edit');
    } finally { window['libraryDependencies'] = previous; }
  });

  it('R2 History object transport allows viewport changes through undo redo and observes completed IDs without reading objects', async () => {
    const savedA = await service.exportGeneration({ save: true }), sourceA = disk.get('project.abs')!;
    roots().setFieldValue('after', 'TEXT');
    const savedB = await service.exportGeneration({ save: true }), sourceB = disk.get('project.abs')!;
    editor.setViewState({ scale: 1.25, scrollX: 75, scrollY: 0 });
    const working = editor.captureProjectSnapshot().document;
    const makeRequest = async (base: string, target: string, expected: any) => {
      const baseHash = await hashAbsText(base), targetHash = await hashAbsText(target);
      disk.set(`history-objects/${baseHash.slice(7)}`, base); disk.set(`history-objects/${targetHash.slice(7)}`, target);
      return { version: 2, requestId: `pub2-${crypto.randomUUID()}`,
        history: { id: 'original-history-transition', expected,
          base: { hash: baseHash, bytes: new TextEncoder().encode(base).byteLength },
          candidate: { hash: targetHash, bytes: new TextEncoder().encode(target).byteLength } } };
    };
    const load = spyOn(editor, 'loadProjectDocumentSettled').and.callThrough();
    const undo = await makeRequest(sourceB, sourceA, savedB.evidence!.binding);
    const restored = await service.publishHistoryProgram(undo);
    expect(restored.saveReceipt.state).toBe('completed'); expect(restored.result!['publication'].status).toBe('COMMITTED');
    expect(restored.saveReceipt.operation).toBe('history_restore');
    expect(roots().getFieldValue('TEXT')).toBe('before');
    expect(editor.captureProjectSnapshot().document.pages[1]).toEqual(working.pages[1]);
    disk.delete(`history-objects/${undo.history.base.hash.slice(7)}`);
    disk.delete(`history-objects/${undo.history.candidate.hash.slice(7)}`);
    const afterUndo = [...disk];
    await service.publishHistoryProgram(undo);
    expect(load).toHaveBeenCalledTimes(1); expect([...disk]).toEqual(afterUndo);
    const redo = await makeRequest(sourceA, sourceB, restored.result!['evidence'].binding);
    const reapplied = await service.publishHistoryProgram(redo);
    expect(reapplied.result!['publication'].status).toBe('COMMITTED'); expect(roots().getFieldValue('TEXT')).toBe('after');
    expect(editor.captureProjectSnapshot().document.pages[1]).toEqual(working.pages[1]);
    expect(savedA.evidence!.binding.generation).not.toBe(reapplied.result!['evidence'].binding.generation);
    expect(gate.blocked).toBeFalse();
  });

  it('R2 imports a full ABI History target on another page from the original program', async () => {
    const saved = await service.exportGeneration({ save: true });
    const base = absJson(JSON.parse(disk.get('project.abi')!));
    const target = JSON.parse(base);
    target.activePageId = 'other'; target.openedPageIds = ['main', 'other'];
    const working = editor.captureProjectSnapshot().document;
    const source = absJson(target);
    const result = await service.publishHistoryProgram({ version: 2, requestId: `pub2-${crypto.randomUUID()}`,
      history: { id: 'original-page-transition', expected: saved.evidence!.binding,
        base: { format: 'abi', source: base, hash: await hashAbsText(base), bytes: new TextEncoder().encode(base).byteLength },
        candidate: { format: 'abi', hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength }, source } });
    expect(result.result!['publication'].status).toBe('COMMITTED');
    const actual = editor.captureProjectSnapshot().document;
    expect(actual.activePageId).toBe('other'); expect(actual.pages[1]).toEqual(working.pages[1]);
    expect(actual.pages[0]).toEqual(working.pages[0]);
    expect(JSON.parse(disk.get('project.abi')!)).toEqual(actual);
    expect(result.result!['evidence'].binding.scope.pageId).toBe('other');
    expect(gate.blocked).toBeFalse();
  });

  for (const change of ['working', 'saved', 'author'] as const) {
    it('R2 blocks History before changing the program when the original ' + change + ' source changed', async () => {
      await service.exportGeneration({ save: true });
      const source = disk.get('project.abs')!;
      roots().setFieldValue('after', 'TEXT');
      let saved = await service.exportGeneration({ save: true });
      const base = disk.get('project.abs')!;
      if (change === 'author') {
        disk.set('project.abs', base.replace('TEXT="after"', 'TEXT="manual"'));
        expect(disk.get('project.abs')).not.toBe(base);
      } else {
        editor.mutateOtherPage();
        if (change === 'saved') saved = await service.exportGeneration({ save: true });
      }
      const before = [...disk], working = editor.captureProjectSnapshot().document;
      const load = spyOn(editor, 'loadProjectDocumentSettled').and.callThrough();
      const result = await service.publishHistoryProgram({ version: 2, requestId: 'pub2-' + crypto.randomUUID(),
        history: { id: 'guarded-history-transition', expected: saved.evidence!.binding,
          base: { source: base, hash: await hashAbsText(base), bytes: new TextEncoder().encode(base).byteLength },
          candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength }, source } });
      expect(result.saveReceipt.state).toBe('completed');
      expect(result.result!['publication'].status).toBe('NOT_COMMITTED');
      expect(result.result!['code']).toBe('ABS_HISTORY_PROGRAM_CHANGED');
      expect(load).not.toHaveBeenCalled();
      expectProgramFilesUnchanged(before);
      expect(editor.captureProjectSnapshot().document).toEqual(working);
    });
  }

  it('History keeps Working root positions and zoom without blocking removal of a moved root', () => {
    const base = editor.captureProjectSnapshot().document;
    base.pages[0].content.blocks.blocks.push({ id: 'standalone', type: 'math_number', x: 70, y: 80 });
    const working = structuredClone(base), target = structuredClone(base);
    working.pages[0].content.blocks.blocks[0].x = 95;
    working.pages[0].content.blocks.blocks[1].x = 155;
    working.pages[0].viewState = { scale: 1.5, scrollX: 20, scrollY: 10 };
    const roots = target.pages[0].content.blocks.blocks;
    roots[0].x = 120;
    roots.pop();
    const result = mergeAbsHistoryDocument(base, working, target);
    expect(result.pages[0].content.blocks.blocks).toEqual([{ ...roots[0], x: 95 }]);
    expect(result.pages[0].viewState).toEqual(working.pages[0].viewState);
  });

  for (const scanned of [false, true]) it(`rejects History when a required local library was ${scanned ? 'not registered' : 'not discovered'}`, async () => {
    const saved = await service.exportGeneration({ save: true }), source = disk.get('project.abs')!;
    const reference = { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength };
    const name = '@aily-project/lib-local', requestId = 'pub2-' + crypto.randomUUID();
    const manifest = { dependencies: { [name]: 'file:local-libraries/' + name } };
    const request = { version: 2, requestId, history: { id: 'local-library-history', expected: saved.evidence!.binding,
      base: { ...reference, source }, candidate: reference, source,
      environment: { version: 1, requestId, files: { 'package.json': { expectedHash: null, content: JSON.stringify(manifest) } } },
    } };
    const previous = window['libraryDependencies'], previousPackage = window['packageJson'], previousBoard = window['boardConfig'];
    let pending: any[] = [];
    const events: string[] = [];
    window['libraryDependencies'] = {
      environmentVersion: 2,
      pendingEnvironment: async () => pending,
      configure: async (_path, input) => {
        pending = [{ requestId, programRef: input.programRef }];
        return { environment: { status: 'completed', current: true }, candidateApplied: false, historyRuntimeLibraries: [name] };
      },
      settleLinkedEnvironment: async (_path, input) => {
        expect(input.observation.result.publication.status).toBe('NOT_COMMITTED');
        events.push('rollback'); pending = [];
      },
      observeEnvironment: async () => ({ environment: { status: pending.length ? 'completed' : 'restored', current: true } }),
    };
    editor.loadedLibraryInfos = new Map();
    editor.isLibraryRuntimeReady = () => true;
    editor.setToolboxSortOrder = () => {};
    editor.rebuildLibraryRuntimeInPlace = async () => { events.push(pending.length ? 'target' : 'original'); };
    project.setEnvironmentRuntimeReader(async () => ({
      packageJson: pending.length ? manifest : {}, boardConfig: {}, fingerprint: 'test',
      libraryNames: pending.length && scanned ? [name] : [],
      assertCurrent: () => {}, acknowledge: () => { events.push('acknowledged'); return true; },
    }));
    try {
      const result = await service.publishHistoryProgram(request);
      expect(result.saveReceipt.state).toBe('completed');
      expect(result.result!['publication'].status).toBe('NOT_COMMITTED');
      expect(result.result!['code']).toBe('LIBRARY_HISTORY_RUNTIME_INCOMPLETE');
      expect(events).toEqual([...(scanned ? ['target'] : []), 'rollback', 'original', 'acknowledged']);
      expect(pending).toEqual([]);
      expect(disk.get('project.abs')).toBe(source);
      expect(JSON.parse(disk.get('operation.json')!).state).toBe('restored');
    } finally {
      window['libraryDependencies'] = previous; window['packageJson'] = previousPackage; window['boardConfig'] = previousBoard;
    }
  });

  it('settles a failed local library History request before restoring its previous runtime', async () => {
    await service.exportGeneration({ save: true });
    const source = disk.get('project.abs')!;
    roots().setFieldValue('after', 'TEXT');
    const saved = await service.exportGeneration({ save: true }), base = disk.get('project.abs')!;
    const requestId = 'pub2-' + crypto.randomUUID(), events: string[] = [];
    const sourceReference = async (text: string) => ({ hash: await hashAbsText(text), bytes: new TextEncoder().encode(text).byteLength });
    const request = { version: 2, requestId, history: { id: 'local-library-history', expected: saved.evidence!.binding,
      base: { ...await sourceReference(base), source: base }, candidate: await sourceReference(source), source,
      environment: { version: 1, requestId, files: { 'package.json': { expectedHash: null, content: '{}' } },
        localSources: { 'local-libraries/@aily-project/lib-test/blocks.js': {
          expectedHash: null, expectedMode: null, contentHash: await hashAbsText('library'), mode: 0o644,
        } } },
    } };
    let pending: any[] = [];
    const previous = window['libraryDependencies'];
    window['libraryDependencies'] = {
      environmentVersion: 2,
      pendingEnvironment: async () => pending,
      settleLinkedEnvironment: async (_path, value) => {
        expect(value.programRef).toEqual(pending[0].programRef);
        expect(value.observation.result.publication.status).toBe('NOT_COMMITTED');
        expect(roots().getFieldValue('TEXT')).toBe('after');
        events.push('rolled back'); pending = [];
      },
    };
    const applyEnvironment = spyOn(project, 'restoreHistoryEnvironment').and.callFake(async (_input, target, lease, guard, ref) => {
      expect(ref.request.historyEnvironmentDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
      pending = [{ requestId, programRef: ref }];
      await editor.loadProjectDocumentSettled(target, lease, guard);
      expect(roots().getFieldValue('TEXT')).toBe('before');
      throw Object.assign(new Error('runtime readback failed'), { code: 'LIBRARY_ENVIRONMENT_UNCERTAIN' });
    });
    spyOn(project, 'restoreRolledBackEnvironmentRuntime').and.callFake(async (_document, lease, guard, original) => {
      lease.assertCurrent(); guard();
      expect(original).toBe(requestId);
      expect(pending).toEqual([]);
      events.push('runtime restored');
    });
    try {
      const result = await service.publishHistoryProgram(request);
      expect(result.saveReceipt.state).toBe('completed');
      expect(result.result!['publication'].status).toBe('NOT_COMMITTED');
      expect(result.result!['code']).withContext(JSON.stringify(result.result)).toBe('LIBRARY_ENVIRONMENT_UNCERTAIN');
      expect(events).toEqual(['rolled back', 'runtime restored']);
      expect(disk.get('project.abs')).toBe(base);
      await service.publishHistoryProgram(request);
      expect(applyEnvironment).toHaveBeenCalledTimes(1);
    } finally { window['libraryDependencies'] = previous; }
  });

  it('R2 retains a committed state result when only the terminal append fails, without quarantining the verified canvas', async () => {
    const base = await baseline(), root = roots(), original = root.setDisabledReason.bind(root);
    spyOn(root, 'setDisabledReason').and.callFake((disabled, reason) => {
      if (disabled && reason === 'MANUALLY_DISABLED') {
        const pointer = JSON.parse(disk.get('operation.json')!);
        failWrite = `recoveries/application-result-${pointer.id}.json`;
      }
      return original(disabled, reason);
    });
    const request = { version: 2, requestId: 'state-r2-terminal-0001', action: 'update',
      expectedGeneration: base.generation, changes: [{ blockId: 'protected', disabled: true }] };
    const result = await service.setBlockState(request);
    expect(result.ok).toBeFalse();
    const observed = await service.observeBlockState(request);
    expect(observed.saveReceipt.state).toBe('completed');
    expect(observed.result!['publication'].status).toBe('COMMITTED');
    expect(observed.result!['partial']).toBeTrue();
    expect(observed.result!['receipt'].requestId).toBe(request.requestId);
    expect(observed.result!['receipt'].states[0].manualDisabled).toBeTrue();
    expect(root.getDisabledReasons().has('MANUALLY_DISABLED')).toBeTrue();
    expect(gate.blocked).withContext('A missing post-save result is not an unknown source publication').toBeFalse();
  });

  const priorityApply = async (base: Awaited<ReturnType<typeof baseline>>, source: string) => {
    const store = new AbsBaselineStore(port, scope), committed = (await store.loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(),
      base: (await generationEvidence(committed, disk.get('project.abi')!)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength },
      concurrentEdits: 'request-priority' as const, intentGeneration: base.generation };
    const validation = await service.validateGeneration(source, request);
    return service.applyGeneration(source, request.base.generation, {}, validation);
  };

  for (const choice of ['keep_view', 'replace_view'] as const) {
    it(`resolves a true disk/view conflict using ${choice}, archiving both versions before replacement`, async () => {
      await baseline();
      const source = JSON.parse(disk.get('project.abi')!);
      source.pages[0].content.blocks.blocks[0].fields.TEXT = 'external';
      const external = JSON.stringify(source); disk.set('project.abi', external);
      roots().setFieldValue('local', 'TEXT');
      const before = editor.captureProjectSnapshot().document;
      const originalMap = disk.get('project.abs.map.json'), originalAbs = disk.get('project.abs');
      const offer = await service.inspectViewConflict();
      const result = await service.resolveViewConflict(choice, offer.token);
      expect(result.publication.status).toBe('COMMITTED'); expect(result.requiresReload).toBeFalse();
      expect(result.refreshed).toBe(choice === 'replace_view');
      expect(roots().getFieldValue('TEXT')).toBe(choice === 'replace_view' ? 'external' : 'local');
      const saved = JSON.parse(disk.get('project.abi')!);
      expect(saved.pages[0].content.blocks.blocks[0].fields.TEXT).toBe(choice === 'replace_view' ? 'external' : 'local');
      expect(saved.pages[1]).toEqual(source.pages[1]); expect(roots().isDeletable()).toBeFalse();
      const archive = JSON.parse(disk.get(result.recoveryArchive!.key)!);
      expect(archive.disk.abi).toBe(external); expect(archive.disk.abs).toBe(originalAbs);
      expect(archive.disk.map).toBe(originalMap); expect(JSON.parse(archive.workspace)).toEqual(before);
      expect(project.publishPreparedSaveOutputs).toHaveBeenCalledWith(scope.projectKey, jasmine.anything(), jasmine.anything(),
        jasmine.any(Function), { preserveSuperseded: true });
    });
  }

  for (const change of ['disk', 'field', 'viewport', 'pointer']) it(`rejects a stale view choice after ${change} changes`, async () => {
    await baseline();
    const source = JSON.parse(disk.get('project.abi')!); source.metadata = 'external';
    disk.set('project.abi', JSON.stringify(source));
    const offer = await service.inspectViewConflict();
    if (change === 'disk') disk.set('project.abi', disk.get('project.abi')! + ' ');
    if (change === 'field') roots().setFieldValue('new edit', 'TEXT');
    if (change === 'viewport') editor.setViewState({ scale: 2, scrollX: 9, scrollY: 3 });
    if (change === 'pointer') disk.set('committed.json', disk.get('committed.json')! + ' ');
    const files = [...disk], view = editor.captureProjectSnapshot().document;
    await expectAsync(service.resolveViewConflict('replace_view', offer.token)).toBeRejected();
    expect([...disk]).toEqual(files); expect(editor.captureProjectSnapshot().document).toEqual(view);
  });

  for (const choice of ['keep_view', 'replace_view'] as const) it(`preserves a viewport change during ${choice} archival instead of consuming the old offer`, async () => {
    await baseline(); const source = JSON.parse(disk.get('project.abi')!); source.metadata = 'external';
    disk.set('project.abi', JSON.stringify(source)); const offer = await service.inspectViewConflict(), files = [...disk];
    const archive = AbsBaselineStore.prototype.archiveRepair;
    spyOn(AbsBaselineStore.prototype, 'archiveRepair').and.callFake(function (...args) {
      editor.setViewState({ scale: 1.8, scrollX: 26, scrollY: 44 });
      return archive.apply(this, args);
    });
    await expectAsync(service.resolveViewConflict(choice, offer.token)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_VIEW_CONFLICT_STALE' }));
    expect([...disk]).toEqual(files);
    expect(editor.captureProjectSnapshot().document.pages[0].viewState).toEqual({ scale: 1.8, scrollX: 26, scrollY: 44 });
  });

  it('does not change either version when conflict archival fails', async () => {
    await baseline(); const source = JSON.parse(disk.get('project.abi')!); source.metadata = 'external';
    disk.set('project.abi', JSON.stringify(source)); roots().setFieldValue('local', 'TEXT');
    const offer = await service.inspectViewConflict(), files = [...disk], view = editor.captureProjectSnapshot().document;
    failWrite = 'recoveries/*';
    await expectAsync(service.resolveViewConflict('replace_view', offer.token)).toBeRejected();
    expect([...disk]).toEqual(files); expect(editor.captureProjectSnapshot().document).toEqual(view);
  });

  it('restores the whole previous view if accepting the saved source fails before commit', async () => {
    await baseline(); const source = JSON.parse(disk.get('project.abi')!); source.metadata = 'external';
    disk.set('project.abi', JSON.stringify(source)); roots().setFieldValue('local', 'TEXT');
    const offer = await service.inspectViewConflict(), files = { abi: disk.get('project.abi'), abs: disk.get('project.abs'), map: disk.get('project.abs.map.json') };
    const view = editor.captureProjectSnapshot().document;
    editor.prepareProjectCode.and.rejectWith(new Error('generation failed'));
    await expectAsync(service.resolveViewConflict('replace_view', offer.token)).toBeRejectedWith(jasmine.objectContaining({
      message: 'generation failed', applicationStatus: 'ROLLED_BACK',
    }));
    expect(editor.captureProjectSnapshot().document).toEqual(view);
    expect(disk.get('project.abi')).toBe(files.abi); expect(disk.get('project.abs')).toBe(files.abs); expect(disk.get('project.abs.map.json')).toBe(files.map);
    expect(() => gate.assertAvailable()).not.toThrow();
  });

  it('can explicitly accept the saved project active page without rebinding an old candidate', async () => {
    await baseline(); const source = JSON.parse(disk.get('project.abi')!);
    source.activePageId = 'other'; source.openedPageIds = ['main', 'other'];
    disk.set('project.abi', JSON.stringify(source));
    const offer = await service.inspectViewConflict();
    const result = await service.resolveViewConflict('replace_view', offer.token);
    expect(result.publication.status).toBe('COMMITTED');
    expect(editor.getActivePageId()).toBe('other'); expect(result.evidence!.binding.scope.pageId).toBe('other');
    expect(JSON.parse(disk.get('project.abi')!).pages[0]).toEqual(source.pages[0]);
  });

  for (const choice of ['keep_view', 'replace_view'] as const) it(`observes completed ${choice} after lost reply/restart without replaying native work`, async () => {
    await baseline(); const source = JSON.parse(disk.get('project.abi')!); source.metadata = 'external';
    disk.set('project.abi', JSON.stringify(source)); roots().setFieldValue('local', 'TEXT');
    const offer = await service.inspectViewConflict(); loseCommitReply = true;
    await expectAsync(service.resolveViewConflict(choice, offer.token)).toBeRejected();
    loseCommitReply = false;
    expect(() => gate.assertAvailable()).not.toThrow();
    service = new AbsWorkspaceSyncService(editor, project);
    const known = await service.inspectGeneration();
    expect((known as any).completedResolution.token).toBe(offer.token);
    const files = [...disk], before = editor.captureProjectSnapshot().document;
    const remember = spyOn(project, 'rememberLoadedProject').and.stub();
    editor.prepareProjectCode.and.throwError('Observation must not generate');
    const result = await service.resolveViewConflict(choice, offer.token, true);
    expect(result.publication.status).toBe('COMMITTED'); expect(result.refreshed).toBe(choice === 'replace_view');
    expect(result.derivedOutputs?.published).toBeFalse(); // New host cannot invent the old output observation.
    expect([...disk]).toEqual(files); expect(editor.captureProjectSnapshot().document).toEqual(before);
    expect(remember).toHaveBeenCalledTimes(1);
    editor.setViewState({ scale: 2, scrollX: 10, scrollY: 5 });
    await expectAsync(service.resolveViewConflict(choice, offer.token, true)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_VIEW_RESOLUTION_UNOBSERVED' }));
    expect(remember).toHaveBeenCalledTimes(1); expect([...disk]).toEqual(files);
  });

  it('never uses observation mode to execute a not-yet-committed conflict choice', async () => {
    await baseline(); const source = JSON.parse(disk.get('project.abi')!); source.metadata = 'external';
    disk.set('project.abi', JSON.stringify(source)); const offer = await service.inspectViewConflict(), files = [...disk];
    await expectAsync(service.resolveViewConflict('keep_view', offer.token, true)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_VIEW_RESOLUTION_UNOBSERVED' }));
    expect([...disk]).toEqual(files);
  });

  it('does not acknowledge a viewport settling after the full completed-state comparison', async () => {
    await baseline(); const source = JSON.parse(disk.get('project.abi')!); source.metadata = 'external';
    disk.set('project.abi', JSON.stringify(source));
    const offer = await service.inspectViewConflict(); await service.resolveViewConflict('keep_view', offer.token);
    const files = [...disk], remember = spyOn(project, 'rememberLoadedProject').and.stub();
    const read = port.read; let abiReads = 0;
    spyOn(port, 'read').and.callFake(async key => {
      const result = await read(key);
      // inspectAbsGeneration reads the input and verifies it a second time.
      // The next ABI observation is assertDisk, after full saved-state equality.
      if (key === 'project.abi' && ++abiReads === 3) editor.setViewState({ scale: 1.7, scrollX: 22, scrollY: 33 });
      return result;
    });
    await expectAsync(service.resolveViewConflict('keep_view', offer.token, true)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_VIEW_RESOLUTION_OBSERVATION_STALE' }));
    expect(remember).not.toHaveBeenCalled(); expect([...disk]).toEqual(files);
  });

  it('Save As commits a new destination generation without saving or acknowledging the source', async () => {
    await baseline();
    roots().setFieldValue('copy-edit', 'TEXT');
    editor.publishAbsContext.calls.reset();
    const originalDisk = [...disk];
    const copy = new Map(disk);
    const oldPath = window['path'];
    const sourceOpen = window['fs'].openProjectSyncStorage;
    window['path'] = { resolve: value => value, join: (...parts) => parts.join('/') };
    window['fs'].openProjectSyncStorage = async (path, guard) => {
      expect(guard()).toBeUndefined();
      if (path !== 'D:/copy') return sourceOpen(path, guard);
      return {
        read: async key => copy.get(key) ?? null,
        withLock: operation => new Promise((resolve, reject) => operation({
          read: async key => copy.get(key) ?? null,
          replace: async (key, expected, content) => {
            guard();
            const value = copy.get(key) ?? null;
            if ((value === null ? null : await hashAbsText(value)) !== expected) return false;
            if (content === null) copy.delete(key); else copy.set(key, content);
            return true;
          },
        }, result => result.ok ? resolve(result.value) : reject(new Error(result.error.message)))),
      };
    };
    spyOn(project, 'publishCopyOutputs').and.resolveTo();
    let snapshot;
    try {
      snapshot = await service.prepareCopy();
      expect(gate.busy).toBeTrue();
      await snapshot.write('D:/copy');
      await snapshot.assertCurrent();
      expect([...disk]).toEqual(originalDisk);
      expect(copy.get('project.abi')).toContain('copy-edit');
      expect(copy.get('project.abs')).toContain('copy-edit');
      const map = JSON.parse(copy.get('project.abs.map.json')!);
      expect(map.scope.projectKey).toBe('D:/copy');
      expect(JSON.parse(copy.get('committed.json')!).generation).toBe(map.generation);
      expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
      expect(editor.publishAbsContext).not.toHaveBeenCalled();
    } finally { snapshot?.release(); window['path'] = oldPath; }
    expect(gate.busy).toBeFalse();
  });

  it('R3 retains both versions when the AI and user change the same field differently', async () => {
    renderWorkspace();
    const base = await baseline();
    roots().setFieldValue('user overlaps', 'TEXT');
    editor.workspace.getBlockById('child').setFieldValue('1337', 'NUM');
    roots().setCommentText('user unrelated comment');
    const before = [...disk];
    await expectAsync(priorityApply(base, base.source.replace('TEXT="before"', 'TEXT="AI result"')))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DOCUMENT_MERGE_CONFLICT' }));
    expect([...disk]).toEqual(before); expect(roots().getFieldValue('TEXT')).toBe('user overlaps');
    expect(editor.workspace.getBlockById('child').getFieldValue('NUM')).toBe(1337);
    expect(roots().getCommentText()).toBe('user unrelated comment');
    expect(await decodeAbsState(disk.get('project.abs')!)).toBeTruthy();
  });

  it('keeps an unrelated user root when applying the request delta', async () => {
    const base = await baseline();
    editor.workspace.newBlock('math_number', 'user-added').setFieldValue('99', 'NUM');
    const result = await priorityApply(base, base.source.replace('TEXT="before"', 'TEXT="AI result"'));
    expect(result.publication.status).toBe('COMMITTED');
    expect(editor.workspace.getBlockById('user-added').getFieldValue('NUM')).toBe(99);
    expect(roots().getFieldValue('TEXT')).toBe('AI result');
  });

  it('R3 merges an AI field edit while preserving the user disconnect of that block', async () => {
    const base = await baseline();
    editor.workspace.getBlockById('child').outputConnection.disconnect();
    const source = base.source.replace(/math_number\((?:NUM=)?1\)/, 'math_number(NUM=7)');
    expect(source).not.toBe(base.source);
    const result = await priorityApply(base, source);
    expect(result.publication.status).toBe('COMMITTED');
    expect(roots().getInputTargetBlock('VALUE').id).toBe('dormant');
    expect(editor.workspace.getBlockById('child').getParent()).toBeNull();
    expect(editor.workspace.getBlockById('child').getFieldValue('NUM')).toBe(7);
  });

  it('R3 rejects delete versus edit without resurrecting the user-deleted stack', async () => {
    originalMathNumber = Blockly.Blocks['math_number'];
    Blockly.Blocks['math_number'] = { ...originalMathNumber };
    catalog.record({ type: 'math_number', message0: '%1', args0: [{ type: 'field_number', name: 'NUM', value: 0 }], output: 'Number' }, Blockly.Blocks['math_number']);
    declare({ type: 'abs_sync_root', message0: '%1 %2', args0: [
      { type: 'field_input', name: 'TEXT', text: '' }, { type: 'input_value', name: 'VALUE', check: 'Number' } ] });
    const base = await baseline();
    roots().dispose(false);
    editor.workspace.newBlock('math_number', 'user-added').setFieldValue('99', 'NUM');
    const before = [...disk];
    await expectAsync(priorityApply(base, base.source.replace('"before"', '"AI result"')))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DOCUMENT_MERGE_CONFLICT' }));
    expect([...disk]).toEqual(before); expect(roots()).toBeNull();
    expect(editor.workspace.getBlockById('user-added').getFieldValue('NUM')).toBe(99);
  });

  it('R3 preserves a user replacement connection while editing the independently moved original block', async () => {
    const base = await baseline();
    editor.workspace.getBlockById('child').outputConnection.disconnect();
    const added = editor.workspace.newBlock('math_number', 'user-replacement');
    added.setFieldValue('99', 'NUM');
    roots().getInput('VALUE').connection.connect(added.outputConnection);
    const source = base.source.replace(/math_number\((?:NUM=)?1\)/, 'math_number(NUM=7)');
    const result = await priorityApply(base, source);
    expect(result.publication.status).toBe('COMMITTED');
    expect(roots().getInputTargetBlock('VALUE').id).toBe('user-replacement');
    const retained = editor.workspace.getBlockById('user-replacement');
    expect(retained.getFieldValue('NUM')).toBe(99);
    expect(retained.getParent()).toBe(roots());
    expect(editor.workspace.getBlockById('child').getParent()).toBeNull();
    expect(editor.workspace.getBlockById('child').getFieldValue('NUM')).toBe(7);
  });

  it('R3 retains a concurrent disk draft and live edits on a real same-field candidate conflict', async () => {
    const base = await baseline();
    disk.set('project.abs', base.source.replace('TEXT="before"', 'TEXT="user disk"'));
    editor.workspace.getBlockById('child').setFieldValue('2337', 'NUM');
    const before = [...disk];
    await expectAsync(priorityApply(base, base.source.replace('TEXT="before"', 'TEXT="AI result"')))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DOCUMENT_MERGE_CONFLICT' }));
    expect([...disk]).toEqual(before); expect(roots().getFieldValue('TEXT')).toBe('before');
    expect(editor.workspace.getBlockById('child').getFieldValue('NUM')).toBe(2337);
    expect(disk.get('project.abs')).toContain('TEXT="user disk"');
  });

  it('retains unrelated saved edits when the original intent generation is older than the current commit', async () => {
    const base = await baseline();
    editor.workspace.getBlockById('child').setFieldValue('7337', 'NUM');
    await service.exportGeneration({ save: true });
    const result = await priorityApply(base, base.source.replace('TEXT="before"', 'TEXT="AI result"'));
    expect(result.publication.status).toBe('COMMITTED');
    expect(editor.workspace.getBlockById('child').getFieldValue('NUM')).toBe(7337);
    expect(roots().getFieldValue('TEXT')).toBe('AI result');
  });

  const enableNative = () => {
    Blockly.Extensions.register('native_commit_extension', function() {
      this.getField('MODE').setValidator(mode => {
        if (this.getInput('DETAIL')) this.removeInput('DETAIL');
        if (mode === 'B') this.appendDummyInput('DETAIL').appendField(new Blockly.FieldTextInput('default'), 'DETAIL');
        return mode;
      });
      this.data = 'native:' + this.id;
    });
    declare(nativeReconciliationDefinition);
    const replay = { steps: structuredClone(nativeReconciliationSteps), assertCurrent: jasmine.createSpy('nativeCurrent') };
    editor.captureNativeReplay = jasmine.createSpy('captureNativeReplay').and.returnValue(replay);
    return replay;
  };

  it('requires proven deletion for a bound replacement while a normal tracked deletion commits without user intervention', async () => {
    const extra = editor.workspace.newBlock('math_number', 'standalone-delete'); extra.setFieldValue('9', 'NUM');
    const base = await baseline(), store = new AbsBaselineStore(port, scope), committed = (await store.loadCommitted())!;
    const removed = committed.map.nodes.find(node => node.blockId === 'standalone-delete')!;
    expect(removed).toBeDefined();
    const source = base.source.slice(0, removed.start) + base.source.slice(removed.end);
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request: any = { version: 2, requestId: crypto.randomUUID(),
      base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength },
      requireDeletionEvidence: false, replace: true };
    const before = [...disk];
    await expectAsync(service.validateGeneration(source, request))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DELETION_INTENT_REQUIRED' }));
    expect([...disk]).toEqual(before); expect(editor.workspace.getBlockById('standalone-delete')).not.toBeNull();
    const validation = await service.validateGeneration(source, { ...request,
      sourceEdits: [[{ start: removed.start, end: removed.end, text: '' }]] });
    const applied = await service.applyGeneration(source, base.generation, {}, validation);
    expect(applied.publication.status).toBe('COMMITTED'); expect(editor.workspace.getBlockById('standalone-delete')).toBeNull();
    expect(editor.workspace.getBlockById('protected')).not.toBeNull(); expect(editor.workspace.getBlockById('child')).not.toBeNull();
  });

  for (const changed of [undefined, 'canvas', 'disk', 'inactive-page']) it(`records an exact native failure and guards recovery; changed=${changed ?? 'none'}`, async () => {
    enableNative();
    const runtime = new BlocklyGeneratorRuntimeService();
    runtime.activate({ mode: 'arduino', getWorkspace: () => editor.workspace });
    try {
      const base = await baseline(), source = base.source + '\nnative_commit_shape(A, math_number(7))\n';
      const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
      const { generationEvidence } = await import('./abs-generation-protocol');
      const request = { version: 2 as const, requestId: crypto.randomUUID(),
        base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
        candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
      disk.set('project.abs', source);
      const originalFiles = [...disk], originalView = absJson(editor.captureProjectSnapshot().document);
      const initialInspection: any = await service.inspectGeneration();
      const tools = new AbsGenerationToolsService(service);
      const Channel = window.MessageChannel, schedule = window.setTimeout.bind(window);
      const timers = spyOn(window, 'setTimeout').and.callThrough();
      let broken = true, realms = 0;
      spyOn(window, 'MessageChannel').and.callFake(function () {
        const channel = new Channel(); realms++;
        let fired = false;
        channel.port1.addEventListener('message', event => {
          if (!broken || fired || event.data.replay?.event !== 'drain-start') return;
          fired = true;
          const timer = timers.calls.allArgs().filter(args => args[1] === 10000 || args[1] === 30000).at(-1)?.[0];
          if (typeof timer !== 'function') throw Error('missing candidate watchdog');
          schedule(() => timer(), 0);
        });
        return channel;
      });
      const rebuild = spyOn(project, 'rebuildNativeCandidateRuntime').and.callFake(async admit => {
        // The real runtime epoch changes. The complete rebuild/data preservation
        // implementation is covered separately by abs-project-runtime-rebuild.
        admit(); broken = false; runtime.rebuild();
      });
      const failed: any = await tools.execute('abs_validate', request, source);
      expect(failed.code).withContext(JSON.stringify(failed)).toBe('ABS_NATIVE_TIMEOUT');
      expect(failed.nativeCandidateFailure.candidate).toEqual(request.candidate);
      const offer = failed.nativeCandidateFailure.recovery;
      expect(offer.action).toBe('prepare_native');
      const stoppedAt = realms;
      const again: any = await tools.execute('abs_validate', { ...request, requestId: crypto.randomUUID() }, source);
      expect(again.nativeCandidateFailure.recovery.token).toBe(offer.token);
      expect(realms).toBe(stoppedAt);
      const inspected: any = await service.inspectGeneration();
      expect(inspected.diagnostics.draft?.canValidate).toBeFalse();
      expect(inspected.diagnostics.nativeCandidateFailure?.code).toBe('ABS_NATIVE_TIMEOUT');
      expect(inspected.diagnostics.repair).toEqual(initialInspection.diagnostics.repair);
      const recovery = { version: 2, action: 'prepare_native', token: offer.token, requestId: offer.requestId };
      if (changed) {
        if (changed === 'canvas') roots().setFieldValue('new manual edit', 'TEXT');
        else if (changed === 'disk') disk.set('project.abs', source + '\n# newer candidate');
        else editor.mutateOtherPage();
        const files = [...disk], canvas = absJson(editor.captureProjectSnapshot().document);
        const refused: any = await tools.execute('abs_recovery', recovery);
        expect(refused.ok).toBeFalse(); expect(refused.code).toBe('ABS_NATIVE_RECOVERY_STALE');
        expect((await tools.execute('abs_recovery', { ...recovery, observe: true })).ok).toBeFalse();
        expect(rebuild).not.toHaveBeenCalled(); expect(realms).toBe(stoppedAt);
        expect([...disk]).toEqual(files); expect(absJson(editor.captureProjectSnapshot().document)).toBe(canvas);
        return;
      }
      const recovered: any = await tools.execute('abs_recovery', recovery);
      expect(recovered.ok).withContext(JSON.stringify(recovered)).toBeTrue();
      expect(recovered.receipt.candidateApplied).toBeFalse();
      expect(recovered.receipt.prepared.candidate).toEqual(request.candidate);
      expect(recovered.receipt.prepared.requestId).toBe(request.requestId);
      expect(rebuild).toHaveBeenCalledTimes(1);
      expect([...disk]).toEqual(originalFiles); expect(absJson(editor.captureProjectSnapshot().document)).toBe(originalView);
      expect(editor.prepareProjectCode).not.toHaveBeenCalled();
      const preparedRealms = realms;
      const observed: any = await tools.execute('abs_recovery', { ...recovery, observe: true });
      expect(observed.receipt.prepared).toEqual(recovered.receipt.prepared);
      expect((await tools.execute('abs_recovery', recovery)).ok).toBeTrue();
      expect(rebuild).toHaveBeenCalledTimes(1); expect(realms).toBe(preparedRealms);
      const applied: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId,
        validation: recovered.receipt.prepared }, source);
      expect(applied.ok).withContext(JSON.stringify(applied)).toBeTrue();
      expect(editor.workspace.getBlocksByType('native_commit_shape', false).length).toBe(1);
      expect(roots().isDeletable()).toBeFalse();
      expect(project.publishPreparedSaveOutputs).toHaveBeenCalledTimes(1);
    } finally { runtime.destroy(); }
  });

  it('externalizes only the authoritative native draft when a declarative new block needs native preparation', async () => {
    const replay = enableNative();
    replay.steps.push({ kind: 'definitions', definitions: [catalog.capture(Blockly.Blocks).get('abs_declared_text')!] });
    replay.steps.push({ kind: 'script', label: 'text-generator', source: 'Arduino.forBlock.abs_declared_text = () => ["text", 0];' });
    const base = await baseline(), large = 'payload'.repeat(6000);
    const source = base.source + `\nabs_declared_text(${JSON.stringify(large)}, true)\n`;
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const before = absJson(nativeState()), files = [...disk];
    (projectDataRuntime.put as jasmine.Spy).calls.reset();
    const validation = await service.validateGeneration(source, request);
    expect((projectDataRuntime.put as jasmine.Spy).calls.allArgs().filter(([request]) => request.value === large).length).toBe(1);
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    expect((await service.applyGeneration(source, base.generation, {}, validation)).publication.status).toBe('COMMITTED');
    expect(editor.workspace.getBlocksByType('abs_declared_text', false)[0].getFieldValue('TEXT')).toBe(large);
    expect(disk.get('project.abs')).not.toContain(large);
  });

  it('retains resource failure before workspace mutation after deferring the provisional resource pass', async () => {
    const replay = enableNative();
    replay.steps.push({ kind: 'definitions', definitions: [catalog.capture(Blockly.Blocks).get('abs_declared_text')!] });
    replay.steps.push({ kind: 'script', label: 'text-generator', source: 'Arduino.forBlock.abs_declared_text = () => ["text", 0];' });
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    (projectDataRuntime.put as jasmine.Spy).and.rejectWith(new Error('injected resource failure'));
    await expectAsync(service.applyGeneration(base.source + `\nabs_declared_text(${JSON.stringify('x'.repeat(40000))}, true)\n`, base.generation))
      .toBeRejectedWithError('injected resource failure');
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled(); expect(gate.blocked).toBeFalse();
  });

  /** Use the real post-commit acknowledgement rather than the coordinator's
   * usual output spy, so the UI baseline is exercised across the transaction. */
  const trackCleanState = () => {
    window['fs'].readFileSync = path => {
      if (path !== `${scope.projectKey}/project.abi`) throw new Error(`Unexpected read: ${path}`);
      return disk.get('project.abi');
    };
    editor.normalizeProjectAbi = value => value;
    editor.getWorkspaceLoadReadbackView = value => value;
    editor.getProjectAbiForSave = (snapshot = editor.captureProjectSnapshot().document) => snapshot;
    const document = editor.captureProjectSnapshot().document;
    disk.set('project.abi', JSON.stringify(document));
    project.rememberLoadedProject(scope.projectKey, disk.get('project.abi')!, document);
    (project.publishPreparedSaveOutputs as jasmine.Spy).and.callThrough();
    spyOn(project, 'syncUsedLibraryManifest').and.returnValue(false);
  };

  it('routes normal project Save through the complete ABS snapshot transaction', async () => {
    await baseline(); roots().setFieldValue('saved through UI', 'TEXT');
    await project.save(scope.projectKey);
    expect(disk.get('project.abs')).toContain('saved through UI');
    const decoded = await decodeAbsState(disk.get('project.abs')!);
    expect(absJson(decoded.document)).toBe(absJson(JSON.parse(disk.get('project.abi')!)));
    expect(JSON.parse(disk.get(`baselines/${JSON.parse(disk.get('project.abs.map.json')!).generation}.json`)!).abi).toBeUndefined();
  });

  it('reuses an unchanged saved generation while checking and publishing derived outputs again', async () => {
    await baseline();
    const before = [...disk];
    const prepare = spyOn(project, 'prepareSave').and.callThrough();
    const result = await service.exportGeneration({ save: true });
    expect(result.reused).toBeTrue();
    expectProgramFilesUnchanged(before);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1);
    expect(project.publishPreparedSaveOutputs).toHaveBeenCalledTimes(1);
    expect(gate.blocked).toBeFalse();
  });

  it('saves the current canvas while durably retaining an unapplied canonical draft and its original intent', async () => {
    const base = await baseline(), draft = base.source.replace('TEXT="before"', 'TEXT="pending agent edit"');
    disk.set('project.abs', draft);
    const result = await service.exportGeneration({ save: true });
    expect(result.publication.status).toBe('COMMITTED'); expect(result.reused).not.toBeTrue();
    expect(roots().getFieldValue('TEXT')).toBe('before');
    expect(disk.get('project.abi')).toContain('before'); expect(disk.get('project.abs')).not.toContain('pending agent edit');
    const retained = await service.readArchivedDraft(result.draftArchive!.generation);
    expect(retained.abs).toBe(draft); expect(retained.baseGeneration).toBe(base.generation);
    const applied = await priorityApply(base, retained.abs);
    expect(applied.publication.status).toBe('COMMITTED'); expect(roots().getFieldValue('TEXT')).toBe('pending agent edit');
  });

  it('reads a fresh current-canvas projection without overwriting an existing canonical draft', async () => {
    const base = await baseline(), draft = base.source.replace('TEXT="before"', 'TEXT="pending agent edit"');
    disk.set('project.abs', draft); roots().setFieldValue('current canvas', 'TEXT');
    const before = [...disk], state = absJson(nativeState());
    const result = await service.exportGeneration({ publish: false });
    expect(result.publication.status).toBe('NOT_COMMITTED'); expect(result.abs).toContain('current canvas');
    expect([...disk]).toEqual(before); expect(absJson(nativeState())).toBe(state);
  });

  it('still refuses a generic publishing export over an unaccepted canonical draft', async () => {
    const base = await baseline(), draft = base.source + '\n# unapplied candidate'; disk.set('project.abs', draft);
    const before = [...disk];
    await expectAsync(service.exportGeneration()).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_SOURCE_CONFLICT' }));
    expect([...disk]).toEqual(before);
  });

  it('publishes layout and inactive-page edits even when the active program is unchanged', async () => {
    for (const edit of [() => editor.setViewState({ scale: 0.5, scrollX: 20, scrollY: 30 }),
      () => editor.mutateOtherPage()]) {
      const base = await baseline();
      edit();
      const result = await service.exportGeneration({ save: true });
      expect(result.reused).not.toBeTrue();
      expect(result.publication.generation).not.toBe(base.generation);
      expect(JSON.parse(disk.get('project.abi')!)).toEqual(editor.captureProjectSnapshot().document);
    }
  });

  it('does not reuse a save after model preparation changes the document or a canonical draft needs archival', async () => {
    await baseline();
    editor.prepareProjectCode.and.callFake(async (_assertCurrent, owner) => {
      editor.mutateOtherPage();
      return { revision: editor.captureProjectSnapshot(owner).revision, code: '', artifacts: null, blockCodeMapText: null };
    });
    const result = await service.exportGeneration({ save: true });
    expect(result.reused).not.toBeTrue();
    expect(JSON.parse(disk.get('project.abi')!).pages[1].custom.preserved).toBeFalse();
    disk.set('project.abs', disk.get('project.abs')! + '\n# external candidate');
    const draft = disk.get('project.abs')!;
    const saved = await service.exportGeneration({ save: true });
    expect(saved.reused).not.toBeTrue(); expect(saved.publication.status).toBe('COMMITTED');
    expect((await service.readArchivedDraft(saved.draftArchive!.generation)).abs).toBe(draft);
  });

  it('rejects the retired History begin protocol before taking ownership or writing mirrors', async () => {
    await baseline(); const before = [...disk];
    await expectAsync(service.beginHistoryNavigation()).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_HISTORY_PROTOCOL_UPGRADE_REQUIRED' }));
    expect([...disk]).toEqual(before); expect(gate.busy).toBeFalse(); expect(gate.blocked).toBeFalse();
  });

  it('accepts layout-only cache changes before history while retaining exact seal checks', async () => {
    await baseline();
    const abi = JSON.parse(disk.get('project.abi')!);
    abi.pages[0].viewState = { scale: 0.5, scrollX: 17, scrollY: 23 };
    abi.pages[0].content.blocks.blocks[0].x += 12;
    disk.set('project.abi', JSON.stringify(abi));
    const before = [...disk];
    await expectAsync(service.beginHistoryNavigation()).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_HISTORY_PROTOCOL_UPGRADE_REQUIRED' }));
    expect([...disk]).toEqual(before); expect(gate.busy).toBeFalse();
  });

  it('refuses history before file mutation when the canvas contains unsaved changes', async () => {
    await baseline(); roots().setFieldValue('unsaved user edit', 'TEXT'); const before = [...disk];
    await expectAsync(service.beginHistoryNavigation()).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_HISTORY_PROTOCOL_UPGRADE_REQUIRED' }));
    expect([...disk]).toEqual(before); expect(roots().getFieldValue('TEXT')).toBe('unsaved user edit'); expect(gate.busy).toBeFalse();
  });

  it('refuses history sealing after a competing cache edit and releases only its own token', async () => {
    await baseline();
    service.releaseHistoryNavigation('wrong'); expect(gate.busy).toBeFalse();
    disk.set('project.abi', '{"external":true}'); const before = [...disk];
    await expectAsync(service.sealHistoryNavigation('legacy')).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_HISTORY_PROTOCOL_UPGRADE_REQUIRED' }));
    expect([...disk]).toEqual(before); service.releaseHistoryNavigation('legacy'); expect(gate.blocked).toBeFalse();
  });

  it('validation retains the loaded clean state; a complete ABS commit acknowledges only the committed snapshot', async () => {
    trackCleanState();
    const base = await baseline(), source = base.source.replace('TEXT="before"', 'TEXT="after"');
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(committed, disk.get('project.abi')!)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const validation = await service.validateGeneration(source, request);
    expect(await project.hasUnsavedChanges()).toBeFalse();
    expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
    expect((await service.applyGeneration(source, base.generation, {}, validation)).publication.status).toBe('COMMITTED');
    expect(project.publishPreparedSaveOutputs).toHaveBeenCalledTimes(1);
    expect(await project.hasUnsavedChanges()).toBeFalse();
    roots().setFieldValue('later edit', 'TEXT'); expect(await project.hasUnsavedChanges()).toBeTrue();
    roots().setFieldValue('after', 'TEXT'); expect(await project.hasUnsavedChanges()).toBeFalse();
  });

  it('pre-ABI failure retains the state saved by complete export without acknowledging the failed candidate', async () => {
    trackCleanState();
    roots().setFieldValue('unsaved', 'TEXT');
    const base = await baseline(); failWrite = 'project.abi';
    const result = await service.applyGeneration(base.source.replace('TEXT="unsaved"', 'TEXT="candidate"'), base.generation);
    expect(result.publication.status).toBe('NOT_COMMITTED');
    expect(roots().getFieldValue('TEXT')).toBe('unsaved');
    expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
    expect(await project.hasUnsavedChanges()).toBeFalse();
  });

  it('partial ABS publication cannot acknowledge a clean UI or bypass quarantine', async () => {
    trackCleanState();
    const base = await baseline(); failWrite = 'project.abs';
    expect((await apply(base)).publication.status).toBe('MIRROR_PENDING');
    expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
    await expectAsync(project.hasUnsavedChanges()).toBeRejected();
  });

  it('keeps the saved ABI fact when ordinary save leaves ABS mirrors pending', async () => {
    await baseline(); roots().setFieldValue('saved before mirror failure', 'TEXT'); failWrite = 'project.abs';
    await expectAsync((project as any).absSaveHandler(scope.projectKey)).toBeRejectedWith(jasmine.objectContaining({
      code: 'ABS_SAVE_INCOMPLETE', projectSaved: true, generatedCodePublished: false, partial: true,
    }));
    expect(disk.get('project.abi')).toContain('saved before mirror failure');
    expect(gate.blocked).toBeTrue();
  });

  const enableDefaults = (extra = '') => {
    const replay = enableNative(), source = nativeDefaultSource + extra;
    new Function('Blockly', 'Arduino', source)(Blockly, { forBlock: {} });
    for (const type of ['native_default_owner', 'native_default_leaf']) {
      registeredTypes.push(type); observeNativeBlockDefinition(Blockly.Blocks[type]);
    }
    replay.steps.push({ kind: 'script', label: 'owned-default', source });
  };

  for (const { rendered, chunk } of [{ rendered: false, chunk: false }, { rendered: true, chunk: false }, { rendered: true, chunk: true }]) it(`replaces owned default children through validate/apply/edit/disconnect/reopen (${rendered ? 'rendered' : 'headless'}, chunk=${chunk})`, async () => {
    enableDefaults();
    if (rendered) renderWorkspace();
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    const source = base.source + '\nnative_default_owner(B, math_number(7))\n';
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const validation = await service.validateGeneration(source, request);
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    expect((await service.applyGeneration(source, base.generation, { chunk }, validation)).publication.status).toBe('COMMITTED');
    const owner = editor.workspace.getBlocksByType('native_default_owner', false)[0], id = owner.id;
    const childId = owner.getInputTargetBlock('VALUE').id;
    expect(owner.getInputTargetBlock('VALUE').getFieldValue('NUM')).toBe(7);
    expect(editor.workspace.getBlocksByType('native_default_leaf', false).length).toBe(0);
    const edit = disk.get('project.abs')!.replace(/native_default_owner\(B, math_number\((?:NUM=)?7\)\)/, 'native_default_owner(B, math_number(9))');
    expect(edit).not.toBe(disk.get('project.abs'));
    expect((await service.applyGeneration(edit, JSON.parse(disk.get('project.abs.map.json')!).generation, { chunk })).publication.status).toBe('COMMITTED');
    expect(editor.workspace.getBlockById(childId).getFieldValue('NUM')).toBe(9);
    const empty = disk.get('project.abs')!.replace(/native_default_owner\(B, math_number\((?:NUM=)?9\)\)/, 'native_default_owner(B, null)');
    expect((await service.applyGeneration(empty, JSON.parse(disk.get('project.abs.map.json')!).generation, { chunk })).publication.status).toBe('COMMITTED');
    const saved = disk.get('project.abi')!;
    editor.restoreProjectWorkspaceSnapshot(JSON.parse(saved));
    expect(editor.workspace.getBlockById(id).getInputTargetBlock('VALUE')).toBeNull();
    expect(editor.workspace.getBlocksByType('native_default_leaf', false).length).toBe(0);
    expect(editor.workspace.getBlockById(childId)).toBeNull();
    expect(roots().isDeletable()).toBeFalse(); expect(disk.get('project.abi')).toBe(saved);
  });

  for (const shadow of [false, true]) it(`adopts new omitted defaults, publishes normal ABS, edits and reopens stable IDs (shadow=${shadow})`, async () => {
    enableDefaults(shadow ? `
      Blockly.Blocks.native_default_owner.makeDefault = function() {
        this.getInput('VALUE').connection.setShadowState({ type: 'math_number', fields: { NUM: 5 } });
      };` : '');
    renderWorkspace();
    const base = await baseline();
    expect((await service.applyGeneration(base.source + '\nnative_default_owner(A)\n', base.generation, { chunk: true })).publication.status).toBe('COMMITTED');
    const owner = editor.workspace.getBlocksByType('native_default_owner', false)[0], ownerId = owner.id;
    const child = shadow ? owner.getInputTargetBlock('VALUE') : owner.getInputTargetBlock('VALUE').getInputTargetBlock('CHILD');
    const childId = child.id;
    expect(child.getFieldValue('NUM')).toBe(5); expect(child.isShadow()).toBe(shadow);
    const published = disk.get('project.abs')!;
    expect(published).toContain('math_number'); expect(splitAbsState(published).program).not.toContain(childId);
    const edited = published.replace(/math_number\((?:NUM=)?5\)/, 'math_number(8)');
    expect(edited).not.toBe(published);
    expect((await service.applyGeneration(edited, JSON.parse(disk.get('project.abs.map.json')!).generation, { chunk: false })).publication.status).toBe('COMMITTED');
    expect(editor.workspace.getBlockById(childId).getFieldValue('NUM')).toBe(8);
    const saved = disk.get('project.abi')!;
    editor.restoreProjectWorkspaceSnapshot(JSON.parse(saved));
    expect(editor.workspace.getBlockById(childId).getFieldValue('NUM')).toBe(8);
    expect(editor.workspace.getBlockById(childId).isShadow()).toBe(shadow);
    expect(editor.workspace.getBlockById(ownerId)).not.toBeNull(); expect(roots().isDeletable()).toBeFalse();
    if (!shadow) {
      const latest = disk.get('project.abs')!;
      const empty = latest.replace(/native_default_owner\(A, native_default_leaf\(math_number\((?:NUM=)?8\)\)\)/, 'native_default_owner(A)');
      expect(empty).not.toBe(latest);
      expect((await service.applyGeneration(empty, JSON.parse(disk.get('project.abs.map.json')!).generation)).publication.status).toBe('COMMITTED');
      expect(editor.workspace.getBlockById(ownerId).getInputTargetBlock('VALUE')).toBeNull();
      expect(editor.workspace.getBlockById(childId)).toBeNull();
    }
  });

  it('persists a covered default shadow and respawns its original identity after save/reopen', async () => {
    enableDefaults(`Blockly.Blocks.native_default_owner.makeDefault = function() {
      this.getInput('VALUE').connection.setShadowState({ type: 'math_number', fields: { NUM: 13 } });
    };`);
    renderWorkspace();
    const base = await baseline();
    expect((await service.applyGeneration(base.source + '\nnative_default_owner(A, math_number(7))\n', base.generation)).publication.status).toBe('COMMITTED');
    const owner = editor.workspace.getBlocksByType('native_default_owner', false)[0], ownerId = owner.id;
    const fallbackId = owner.getInput('VALUE').connection.getShadowState().id;
    expect(fallbackId).toBeTruthy();
    editor.restoreProjectWorkspaceSnapshot(JSON.parse(disk.get('project.abi')!));
    const reopened = editor.workspace.getBlockById(ownerId);
    reopened.getInputTargetBlock('VALUE').dispose(false);
    const fallback = reopened.getInputTargetBlock('VALUE');
    expect(fallback.id).toBe(fallbackId); expect(fallback.isShadow()).toBeTrue(); expect(fallback.getFieldValue('NUM')).toBe(13);
    expect(roots().isDeletable()).toBeFalse();
  });

  it('externalizes large data in an adopted default through the existing Project Data pipeline', async () => {
    enableDefaults(`const init = Blockly.Blocks.native_default_leaf.init;
      Blockly.Blocks.native_default_leaf.init = function() {
        init.call(this); this.appendDummyInput().appendField(new Blockly.FieldTextInput('x'.repeat(40000)), 'TEXT');
        this.payload = { numbers: Array(12000).fill(42) };
        this.saveExtraState = () => this.payload;
        this.loadExtraState = state => { this.payload = state; };
      };`);
    const base = await baseline();
    expect((await service.applyGeneration(base.source + '\nnative_default_owner(A)\n', base.generation)).publication.status).toBe('COMMITTED');
    const leaf = editor.workspace.getBlocksByType('native_default_leaf', false)[0], id = leaf.id;
    expect(leaf.getFieldValue('TEXT')).toBe('x'.repeat(40000));
    expect(leaf.saveExtraState().numbers.length).toBe(12000);
    expect(values.size).toBe(2);
    expect(disk.get('project.abs')).not.toContain('x'.repeat(100));
    expect(disk.get('project.abi')).not.toContain('x'.repeat(100));
    const source = disk.get('project.abs')!.replace(/math_number\((?:NUM=)?5\)/, 'math_number(9)');
    expect((await service.applyGeneration(source, JSON.parse(disk.get('project.abs.map.json')!).generation)).publication.status).toBe('COMMITTED');
    expect(editor.workspace.getBlockById(id).getFieldValue('TEXT')).toBe('x'.repeat(40000));
    expect(editor.workspace.getBlockById(id).saveExtraState().numbers).toEqual(Array(12000).fill(42));
  });

  for (const chunk of [false, true]) it(`validates, commits, edits and reopens nested dormant shadows without exposing hidden data in ABS (chunk=${chunk})`, async () => {
    enableDefaults(nativeDormantSource + `
      const init = Blockly.Blocks.native_default_leaf.init;
      Blockly.Blocks.native_default_leaf.init = function() { init.call(this);
        this.payload = { text: 'h'.repeat(40000), numbers: Array(12000).fill(42) };
        this.saveExtraState = () => this.isShadow() ? this.payload : null;
        this.loadExtraState = state => { if(state) this.payload = state; };
      };
    `);
    renderWorkspace();
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    const source = base.source + '\nnative_default_owner(A)\n';
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const validation = await service.validateGeneration(source, request);
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    expect((await service.applyGeneration(source, base.generation, { chunk }, validation)).publication.status).toBe('COMMITTED');
    const owner = editor.workspace.getBlocksByType('native_default_owner', false)[0], ownerId = owner.id;
    const fallback = owner.getInput('VALUE').connection.getShadowState(), fallbackId = fallback.id;
    const real = owner.getInputTargetBlock('VALUE'), realId = real.id;
    const nestedFallbackId = real.getInput('CHILD').connection.getShadowState().id;
    expect(fallback.extraState.text.length).toBe(40000); expect(values.size).toBe(1);
    expect(disk.get('project.abs')).not.toContain('h'.repeat(100));
    expect(splitAbsState(disk.get('project.abs')!).program).not.toContain('$ailyProjectDataValue');
    expect(disk.get('project.abi')).toContain('$ailyProjectDataValue');
    const edited = disk.get('project.abs')!.replace(/math_number\((?:NUM=)?5\)/, 'math_number(7)');
    expect(edited).not.toBe(disk.get('project.abs'));
    expect((await service.applyGeneration(edited, JSON.parse(disk.get('project.abs.map.json')!).generation, { chunk })).publication.status).toBe('COMMITTED');
    // The normal open pipeline materializes payloads before the synchronous loader.
    editor.restoreProjectWorkspaceSnapshot(await materializeGenericProjectDataValues(JSON.parse(disk.get('project.abi')!), {
      resolve: ref => projectDataRuntime.resolve(ref),
    }));
    const loadedOwner = editor.workspace.getBlockById(ownerId), loadedReal = editor.workspace.getBlockById(realId);
    loadedReal.getInputTargetBlock('CHILD').dispose(false);
    expect(loadedReal.getInputTargetBlock('CHILD').id).toBe(nestedFallbackId);
    expect(loadedReal.getInputTargetBlock('CHILD').getFieldValue('NUM')).toBe(11);
    loadedReal.dispose(false);
    const visibleFallback = loadedOwner.getInputTargetBlock('VALUE');
    expect(visibleFallback.id).toBe(fallbackId); expect(visibleFallback.isShadow()).toBeTrue();
    expect(visibleFallback.getInputTargetBlock('CHILD').getFieldValue('NUM')).toBe(13);
    expect(visibleFallback.saveExtraState()).toEqual({ text: 'h'.repeat(40000), numbers: Array(12000).fill(42) });
    expect(roots().isDeletable()).toBeFalse();
  });

  it('creates a JS-only dynamic block, commits canonical ABI, and reopens without prior instance evidence', async () => {
    const replay = enableNative();
    const source = `Blockly.Blocks.native_js_reopen = { init() {
      this.appendDummyInput('mode').appendField(new Blockly.FieldDropdown([['A', 'A'], ['B', 'B']], mode => {
        if (this.getInput('detail')) this.removeInput('detail');
        if (mode === 'B') this.appendDummyInput('detail').appendField(new Blockly.FieldTextInput('default'), 'A_DETAIL');
        return mode;
      }), 'Z_MODE');
    } };
    Arduino.forBlock.native_js_reopen = block => '// ' + block.getFieldValue('A_DETAIL') + '\\n';`;
    const register = () => {
      new Function('Blockly', 'Arduino', source)(Blockly, { forBlock: {} });
      observeNativeBlockDefinition(Blockly.Blocks['native_js_reopen']);
    };
    register(); registeredTypes.push('native_js_reopen');
    replay.steps.push({ kind: 'script', label: 'js-only-reopen', source });
    const base = await baseline(), before = absJson(nativeState());
    const candidate = base.source + '\nnative_js_reopen(B, "preserved")\n';
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
      candidate: { hash: await hashAbsText(candidate), bytes: new TextEncoder().encode(candidate).byteLength } };
    await service.validateGeneration(candidate, request);
    expect(absJson(nativeState())).toBe(before);
    expect((await service.applyGeneration(candidate, base.generation)).publication.status).toBe('COMMITTED');
    const added = editor.workspace.getBlocksByType('native_js_reopen', false)[0], id = added.id;
    expect(added.getFieldValue('A_DETAIL')).toBe('preserved');
    const saved = disk.get('project.abi')!;
    editor.workspace.clear(); catalog.clear(); register();
    expect(catalog.capture(Blockly.Blocks).get('native_js_reopen')).toBeUndefined();
    editor.restoreProjectWorkspaceSnapshot(JSON.parse(saved));
    expect(editor.workspace.getBlockById(id).getFieldValue('A_DETAIL')).toBe('preserved');
    expect(roots().isDeletable()).toBeFalse();
    expect(disk.get('project.abi')).toBe(saved);
  });

  it('creates and reshapes an unknown native extension through the unique validate/apply transaction', async () => {
    enableNative();
    const base = await baseline(), before = absJson(nativeState()), diskBefore = [...disk];
    let source = base.source + '\nnative_commit_shape(B, math_number(7), "detail")\n';
    const evidence = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(evidence, disk.get('project.abi') ?? null)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const validated = await service.validateGeneration(source, request);
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(diskBefore);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    expect((await service.applyGeneration(source, base.generation, {}, validated)).publication.status).toBe('COMMITTED');
    const added = editor.workspace.getBlocksByType('native_commit_shape', false)[0];
    const id = added.id;
    expect(id).not.toContain('abs-candidate-'); expect(added.data).toBe('native:' + id);
    expect(added.getFieldValue('DETAIL')).toBe('detail');
    expect(roots().id).toBe('protected'); expect(roots().isDeletable()).toBeFalse();
    expect(roots().isMovable()).toBeFalse(); expect(roots().data).toBe('opaque');
    expect(nativeState().blocks.blocks[0].inputs!['VALUE'].shadow!.id).toBe('dormant');
    expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1);
    source = disk.get('project.abs')!.replace(/native_commit_shape\(B, math_number\((?:NUM=)?7\), "detail"\)/, 'native_commit_shape(A, math_number(8))');
    expect(source).not.toBe(disk.get('project.abs')!);
    const generation = JSON.parse(disk.get('project.abs.map.json')!).generation;
    expect((await service.applyGeneration(source, generation)).publication.status).toBe('COMMITTED');
    const changed = editor.workspace.getBlockById(id);
    expect(changed.getField('DETAIL')).toBeNull(); expect(changed.data).toBe('native:' + id);
    expect(changed.getInputTargetBlock('VALUE').getFieldValue('NUM')).toBe(8);
    const persisted = disk.get('project.abi')!;
    editor.restoreProjectWorkspaceSnapshot(JSON.parse(persisted));
    expect(editor.workspace.getBlockById(id).getFieldValue('MODE')).toBe('A');
    expect(roots().isDeletable()).toBeFalse();
  });

  for (const effect of [
    `block.workspace.createVariable('unrequested');`,
    `try { setTimeout(() => {}, 1); } catch {}`,
    `block.setFieldValue('A', 'MODE');`,
    `throw Error('generator failed');`,
  ]) it(`rejects native generator effects before host mutation: ${effect}`, async () => {
    const replay = enableNative();
    replay.steps.push({ kind: 'script', label: 'generator-effect', source:
      `Arduino.forBlock.native_commit_shape = block => { ${effect} return ''; };` });
    const base = await baseline(), before = absJson(nativeState()), originalDisk = [...disk];
    const source = base.source + '\nnative_commit_shape(B, math_number(7), "detail")\n';
    await expectAsync(service.applyGeneration(source, base.generation)).toBeRejected();
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(originalDisk);
    expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  const validateNativeEdit = async () => {
    const replay = enableNative(), base = await baseline();
    const source = base.source + '\nnative_commit_shape(B, math_number(7), "detail")\n';
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const validation = await service.validateGeneration(source, request);
    return { replay, base, source, request, validation };
  };

  it('prepares the isolated native candidate outside Angular without changing publication ownership', async () => {
    renderWorkspace();
    const zone = new NgZone({ enableLongStackTrace: false });
    const outside = jasmine.createSpy('isolatedPreparation').and.callFake(action => zone.runOutsideAngular(() => {
      expect(NgZone.isInAngularZone()).toBeFalse();
      return action();
    }));
    // NgZone itself also calls runOutsideAngular to schedule its own bookkeeping;
    // observe only the explicit preparation boundary, not Angular internals.
    service = new AbsWorkspaceSyncService(editor, project, { runOutsideAngular: outside, run: zone.run.bind(zone) } as unknown as NgZone);
    editor.publishAbsContext.and.callFake(() => expect(NgZone.isInAngularZone()).toBeTrue());
    await zone.run(async () => {
      const { base, source, validation } = await validateNativeEdit();
      expect(outside.calls.count()).toBeGreaterThanOrEqual(2); // Metadata reads and preparation both stay outside Angular.
      expect(NgZone.isInAngularZone()).toBeTrue();
      const progress = jasmine.createSpy('progress').and.callFake(() => expect(NgZone.isInAngularZone()).toBeTrue());
      expect((await service.applyGeneration(source, base.generation, { chunk: true, onProgress: progress }, validation)).publication.status).toBe('COMMITTED');
      expect(outside.calls.count()).toBeGreaterThanOrEqual(4); // Publication stays in the caller regardless of cache checks.
      expect(progress).toHaveBeenCalled();
      expect(NgZone.isInAngularZone()).toBeTrue();
      expect(editor.publishAbsContext).toHaveBeenCalled();
    });
  });

  for (const mode of ['export', 'save', 'reuse', 'read-only'] as const)
  it(`keeps ${mode} storage/digests outside Angular and publishes editor state inside`, async () => {
    await baseline();
    if (mode === 'save') roots().setFieldValue('saved edit', 'TEXT');
    const zone = new NgZone({ enableLongStackTrace: false });
    service = new AbsWorkspaceSyncService(editor, project, zone);
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let digests = 0;
    spyOn(crypto.subtle, 'digest').and.callFake((algorithm, data) => {
      digests++; expect(NgZone.isInAngularZone()).toBeFalse();
      return digest(algorithm, data);
    });
    const read = port.read;
    spyOn(port, 'read').and.callFake(key => { expect(NgZone.isInAngularZone()).toBeFalse(); return read(key); });
    editor.prepareProjectCode.and.callFake(async () => { expect(NgZone.isInAngularZone()).toBeTrue(); return null; });
    editor.publishAbsContext.calls.reset();
    editor.publishAbsContext.and.callFake(() => expect(NgZone.isInAngularZone()).toBeTrue());
    (project.publishPreparedSaveOutputs as jasmine.Spy).and.callFake(async (_path, _prepared, _generated, guard) => {
      expect(NgZone.isInAngularZone()).toBeTrue(); guard();
    });
    await zone.run(async () => {
      const result = await service.exportGeneration({ save: mode === 'save', reuseCurrent: mode === 'reuse', publish: mode !== 'read-only' });
      expect(result.publication.status).toBe(mode === 'read-only' ? 'NOT_COMMITTED' : 'COMMITTED');
      if (mode === 'reuse') expect(result.reused).toBeTrue();
      expect(NgZone.isInAngularZone()).toBeTrue();
    });
    expect(digests).toBeGreaterThan(0);
    if (mode === 'save') expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1);
    expect(editor.publishAbsContext.calls.count()).toBe(mode === 'read-only' ? 0 : 1);
    expect(gate.blocked).toBeFalse();
  });

  it('returns an isolated save error to the caller and releases its workspace lease', async () => {
    await baseline();
    const before = [...disk], zone = new NgZone({ enableLongStackTrace: false });
    service = new AbsWorkspaceSyncService(editor, project, zone);
    spyOn(project, 'prepareSave').and.callFake(async () => {
      expect(NgZone.isInAngularZone()).toBeFalse(); throw new Error('save preparation failed');
    });
    editor.publishAbsContext.calls.reset();
    await zone.run(async () => {
      await expectAsync(service.exportGeneration({ save: true })).toBeRejectedWithError('save preparation failed');
      expect(NgZone.isInAngularZone()).toBeTrue();
    });
    expectProgramFilesUnchanged(before); expect(editor.publishAbsContext).not.toHaveBeenCalled();
    expect(gate.blocked).toBeFalse();
  });

  it('keeps pure candidate digests outside Angular and resumes the caller for publication', async () => {
    const base = await baseline(), zone = new NgZone({ enableLongStackTrace: false });
    service = new AbsWorkspaceSyncService(editor, project, zone);
    const prepare = (service as any).prepareGeneration;
    let preparing = false, digests = 0;
    spyOn<any>(service, 'prepareGeneration').and.callFake(async (...args: any[]) => {
      expect(NgZone.isInAngularZone()).toBeFalse(); preparing = true;
      try { return await prepare.apply(service, args); } finally { preparing = false; }
    });
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    spyOn(crypto.subtle, 'digest').and.callFake((algorithm, data) => {
      if (preparing) { digests++; expect(NgZone.isInAngularZone()).toBeFalse(); }
      return digest(algorithm, data);
    });
    editor.prepareProjectCode.and.callFake(async () => { expect(NgZone.isInAngularZone()).toBeTrue(); return null; });
    editor.publishAbsContext.and.callFake(() => expect(NgZone.isInAngularZone()).toBeTrue());
    await zone.run(async () => {
      expect((await apply(base)).publication.status).toBe('COMMITTED');
      expect(NgZone.isInAngularZone()).toBeTrue();
    });
    expect(digests).toBeGreaterThan(0);
    expect(roots().getFieldValue('TEXT')).toBe('after');
    expect(editor.prepareProjectCode).toHaveBeenCalled();
    expect(editor.publishAbsContext).toHaveBeenCalled();
  });

  it('returns preparation errors to the caller zone without applying or publishing', async () => {
    const base = await baseline(), zone = new NgZone({ enableLongStackTrace: false });
    service = new AbsWorkspaceSyncService(editor, project, zone);
    const before = absJson(nativeState()), files = [...disk];
    editor.publishAbsContext.calls.reset();
    await zone.run(async () => {
      await expectAsync(service.applyGeneration(base.source + '\nunfinished(', base.generation)).toBeRejected();
      expect(NgZone.isInAngularZone()).toBeTrue();
    });
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
    expect(editor.publishAbsContext).not.toHaveBeenCalled(); expect(gate.blocked).toBeFalse();
  });

  it('restores the whole workspace when an Angular progress consumer fails during isolated loading', async () => {
    renderWorkspace();
    const zone = new NgZone({ enableLongStackTrace: false });
    service = new AbsWorkspaceSyncService(editor, project, zone);
    await zone.run(async () => {
      const base = await baseline(), before = absJson(nativeState()), files = [...disk];
      editor.publishAbsContext.calls.reset();
      await expectAsync(apply(base, { chunk: true, onProgress: () => {
        expect(NgZone.isInAngularZone()).toBeTrue();
        throw new Error('progress consumer failed');
      } })).toBeRejectedWithError('progress consumer failed');
      expect(absJson(nativeState())).toBe(before); expectProgramFilesUnchanged(files);
      expect(editor.restoreProjectWorkspaceSnapshot).toHaveBeenCalledTimes(1);
      expect(editor.publishAbsContext).not.toHaveBeenCalled();
      expect(editor.requestWorkspaceVisualRefresh).toHaveBeenCalledTimes(1);
      expect(gate.blocked).toBeFalse();
    });
  });

  it('hands off one validated native candidate to apply without repeating isolated preparation', async () => {
    const prepare = spyOn<any>(service, 'prepareGeneration').and.callThrough();
    const { base, source, validation } = await validateNativeEdit();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect((await service.applyGeneration(source, base.generation, {}, validation)).publication.status).toBe('COMMITTED');
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(editor.workspace.getBlocksByType('native_commit_shape', false)[0].getFieldValue('MODE')).toBe('B');
    expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1);
    await expectAsync(service.applyGeneration(source, base.generation, {}, validation)).toBeRejected();
  });

  it('prepares again when a library operation invalidates a cached dry-run without changing its source', async () => {
    const { source, request } = await validateNativeEdit();
    const prepare = spyOn<any>(service, 'prepareGeneration').and.callThrough();
    declare({ type: 'abs_added_library_block', message0: 'added library block' });
    const validation = await service.validateGeneration(source, request);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(validation.base).toEqual(request.base); expect(validation.candidate).toEqual(request.candidate);
    expect((await service.applyGeneration(source, request.base.generation, {}, validation)).publication.status).toBe('COMMITTED');
  });

  for (const chunk of [false, true])
  it(`preserves actual instances for an exact zero-delta formatting edit (chunk=${chunk})`, async () => {
    const base = await baseline(), blocks = editor.workspace.getAllBlocks(false);
    const state = absJson(nativeState());
    const code = editor.prepareProjectCode;
    code.calls.reset();
    const result = await service.applyGeneration(base.source + '\n# formatting only\n', base.generation, { chunk });
    expect(result.publication.status).toBe('COMMITTED');
    expect(absJson(nativeState())).toBe(state);
    for (const block of blocks) expect(editor.workspace.getBlockById(block.id)).toBe(block);
    expect(disk.get('project.abs')).toBe(base.source);
    expect(code).toHaveBeenCalledTimes(1); // Same existing preparation boundary, not another generator call.
    expect(project.publishPreparedSaveOutputs).toHaveBeenCalled();
  });

  it('keeps a zero-delta edit independent of block construction side effects', async () => {
    let initialized = 0;
    const init = Blockly.Blocks['abs_sync_root'].init;
    Blockly.Blocks['abs_sync_root'].init = function() { initialized++; init.call(this); };
    const base = await baseline(), block = roots();
    const before = initialized;
    await service.applyGeneration(base.source + '\n# no new semantics', base.generation);
    expect(initialized).toBe(before); expect(roots()).toBe(block);
  });

  it('still reloads for a real field delta, even when block IDs/types/counts are identical', async () => {
    const base = await baseline(), before = roots();
    await apply(base);
    expect(roots()).not.toBe(before); expect(roots().getFieldValue('TEXT')).toBe('after');
    expect(editor.workspace.getAllBlocks(false).length).toBe(2);
  });

  it('does not compare zero delta against an old projection layout', async () => {
    const base = await baseline(), block = roots();
    block.moveBy(200, 150);
    const position = block.getRelativeToSurfaceXY();
    await service.applyGeneration(base.source + '\n# keep current layout', base.generation);
    expect(roots()).toBe(block); expect(block.getRelativeToSurfaceXY()).toEqual(position);
    expect(JSON.parse(disk.get('project.abi')!).pages[0].content.blocks.blocks[0].x).toBe(position.x);
  });

  it('still restores a zero-delta application when generation mutates serialized state', async () => {
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    editor.prepareProjectCode.and.callFake(async () => { roots().setFieldValue('unexpected', 'TEXT'); return null; });
    await expectAsync(service.applyGeneration(base.source + '\n# no edit', base.generation))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_READBACK_MISMATCH' }));
    expect(absJson(nativeState())).toBe(before); expectProgramFilesUnchanged(files);
    expect(editor.restoreProjectWorkspaceSnapshot).toHaveBeenCalledTimes(1);
    expect(gate.blocked).toBeFalse();
  });

  it('restores a zero-delta application when save preparation fails before commit', async () => {
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    spyOn(project, 'prepareSave').and.rejectWith(new Error('save preparation failed'));
    await expectAsync(service.applyGeneration(base.source + '\n# no edit', base.generation)).toBeRejected();
    expect(absJson(nativeState())).toBe(before); expectProgramFilesUnchanged(files);
    expect(editor.restoreProjectWorkspaceSnapshot).toHaveBeenCalledTimes(1);
    expect(gate.blocked).toBeFalse();
  });

  it('preserves commit-failure quarantine after skipping a zero-delta load', async () => {
    const base = await baseline(), before = absJson(nativeState()), abi = disk.get('project.abi');
    failWrite = 'prepared.json';
    await expectAsync(service.applyGeneration(base.source + '\n# no edit', base.generation)).toBeRejected();
    expect(absJson(nativeState())).toBe(before); expect(disk.get('project.abi')).toBe(abi);
    expect(disk.get('project.abs')).toBe(base.source);
    expect(gate.blocked).toBeTrue();
  });

  it('reuses only pure analysis between different candidates and commits the selected native result', async () => {
    const { base, source, request, replay } = await validateNativeEdit();
    const prepare = spyOn<any>(service, 'prepareGeneration').and.callThrough();
    const files = [...disk], before = absJson(nativeState());
    // Both sources must exercise different native field state, not a transport retry.
    const candidate = source.replace('"detail"', '"second detail"');
    expect(candidate).not.toBe(source);
    const nextRequest = { ...request, requestId: crypto.randomUUID(),
      candidate: { hash: await hashAbsText(candidate), bytes: new TextEncoder().encode(candidate).byteLength } };
    replay.assertCurrent.calls.reset();
    const validation = await service.validateGeneration(candidate, nextRequest);
    expect(prepare).toHaveBeenCalledTimes(1); expect(replay.assertCurrent).toHaveBeenCalled();
    expect([...disk]).toEqual(files); expect(absJson(nativeState())).toBe(before);
    expect((await service.applyGeneration(candidate, base.generation, {}, validation)).publication.status).toBe('COMMITTED');
    expect(prepare).toHaveBeenCalledTimes(1);
    // This fixture does not declare math_number's positional contract; export
    // canonically names NUM and omits the input's trailing newline.
    expect(splitAbsState(disk.get('project.abs')!).program).toBe(splitAbsState(candidate).program.trimEnd().replace('math_number(7)', 'math_number(NUM=7)'));
    expect(editor.workspace.getBlocksByType('native_commit_shape', false)[0].getFieldValue('DETAIL'))
      .toBe('second detail');
  });

  it('rejects direct host changes during a detached native realm before accepting its result', async () => {
    let changed = false;
    const observer = new MutationObserver(records => {
      if (changed || !records.some(record => [...record.addedNodes].some(node =>
        node instanceof HTMLIFrameElement && node.hasAttribute('data-blockly-native-candidate')))) return;
      changed = true; observer.disconnect();
      roots().setFieldValue('changed during isolated execution', 'TEXT');
    });
    observer.observe(document.body, { childList: true });
    try {
      await expectAsync(validateNativeEdit()).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_REVISION_STALE' }));
      expect(changed).toBeTrue();
      expect(roots().getFieldValue('TEXT')).toBe('changed during isolated execution');
      expect(editor.workspace.getBlocksByType('native_commit_shape', false).length).toBe(0);
      expect(disk.get('project.abs')).not.toContain('native_commit_shape');
      expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
      expect(gate.blocked).toBeFalse();
    } finally { observer.disconnect(); }
  });

  it('reuses a dry-run for apply validation with a fresh transport nonce, then consumes it once', async () => {
    const prepare = spyOn<any>(service, 'prepareGeneration').and.callThrough();
    const { base, source, request, validation } = await validateNativeEdit();
    const nextRequest = { ...request, requestId: crypto.randomUUID() }, files = [...disk];
    const next = await service.validateGeneration(source, nextRequest);
    expect(next.requestId).toBe(nextRequest.requestId); expect(next.requestId).not.toBe(validation.requestId);
    expect(prepare).toHaveBeenCalledTimes(1); expect([...disk]).toEqual(files);
    expect((await service.applyGeneration(source, base.generation, {}, next)).publication.status).toBe('COMMITTED');
    expect(prepare).toHaveBeenCalledTimes(1);
    await expectAsync(service.applyGeneration(source, base.generation, {}, next)).toBeRejected();
  });

  for (const change of ['program', 'disk', 'replay'])
  it('rechecks ' + change + ' before reusing a dry-run for another validation request', async () => {
    const { replay, source, request } = await validateNativeEdit();
    if (change === 'program') roots().setFieldValue('user edit', 'TEXT');
    if (change === 'disk') disk.set('project.abs', 'external draft');
    if (change === 'replay') replay.assertCurrent.and.throwError('stale replay');
    const state = absJson(nativeState()), files = [...disk];
    await expectAsync(service.validateGeneration(source, { ...request, requestId: crypto.randomUUID() })).toBeRejected();
    expect(absJson(nativeState())).toBe(state); expect([...disk]).toEqual(files);
  });

  it('reprepares an expired dry-run without renewing its lifetime on repeated validation', async () => {
    const prepare = spyOn<any>(service, 'prepareGeneration').and.callThrough();
    const { source, request } = await validateNativeEdit();
    const now = Date.now(), clock = spyOn(Date, 'now').and.returnValue(now + 20000);
    await service.validateGeneration(source, { ...request, requestId: crypto.randomUUID() });
    expect(prepare).toHaveBeenCalledTimes(1);
    clock.and.returnValue(now + 31000);
    await service.validateGeneration(source, { ...request, requestId: crypto.randomUUID() });
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('never shares request-bound explicit parameter identities between validation requests', async () => {
    const prepare = spyOn<any>(service, 'prepareGeneration').and.callThrough();
    const base = await wireBase();
    const source = base.source + '\nprocedures_defnoreturn(NAME="work") @extra:{"params":[{"name":"counter"}]}';
    const request = { ...base.request, version: 2 as const, createVariables: [{ name: 'counter' }],
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const first = await service.validateGeneration(source, request);
    const second = await service.validateGeneration(source, { ...request, requestId: crypto.randomUUID() });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(first.preparedVariables![0].id).not.toBe(second.preparedVariables![0].id);
  });

  it('checks whole-project snapshots at handoff boundaries rather than once per field', async () => {
    for (let i = 0; i < 100; i++) editor.workspace.newBlock('abs_declared_text');
    const base = await baseline(), source = base.source.replace('TEXT="before"', 'TEXT="after"');
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const validation = await service.validateGeneration(source, request);
    const snapshots = spyOn(editor, 'captureProjectSnapshot').and.callThrough();
    expect((await service.applyGeneration(source, base.generation, {}, validation)).publication.status).toBe('COMMITTED');
    expect(snapshots.calls.count()).toBeLessThan(80);
    expect(editor.workspace.getBlocksByType('abs_declared_text', false).length).toBe(100);
    expect(roots().getFieldValue('TEXT')).toBe('after');
  });

  for (const change of ['program', 'disk', 'declarations', 'replay'])
  it('rejects a prepared handoff after ' + change + ' changes without modifying the project', async () => {
    const { replay, base, source, validation } = await validateNativeEdit();
    if (change === 'program') roots().setFieldValue('user edit', 'TEXT');
    if (change === 'disk') disk.set('project.abs', 'external draft');
    if (change === 'declarations') catalog.clear();
    if (change === 'replay') replay.assertCurrent.and.throwError('stale native replay');
    const before = absJson(nativeState()), files = [...disk];
    await expectAsync(service.applyGeneration(source, base.generation, {}, validation)).toBeRejected();
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  it('retains a root move made while the prepared handoff rechecks disk state', async () => {
    const { base, source, validation } = await validateNativeEdit();
    const read = port.read;
    let moved = false;
    spyOn(port, 'read').and.callFake(async key => {
      const text = await read(key);
      if (key === 'project.abs' && !moved) { moved = true; roots().moveBy(123, 45); }
      return text;
    });
    expect((await service.applyGeneration(source, base.generation, {}, validation)).publication.status).toBe('COMMITTED');
    expect(moved).toBeTrue();
    expect(roots().getRelativeToSurfaceXY()).toEqual(new Blockly.utils.Coordinate(153, 105));
    expect(composeBlocklyPage(JSON.parse(disk.get('project.abi')!), 'main').blocks.blocks.find(block => block.id === 'protected'))
      .toEqual(jasmine.objectContaining({ x: 153, y: 105 }));
  });

  for (const reason of ['expired', 'another-request'])
  it('performs full preparation when the handoff is ' + reason, async () => {
    const prepare = spyOn<any>(service, 'prepareGeneration').and.callThrough();
    const { base, source, validation } = await validateNativeEdit();
    if (reason === 'expired') {
      const later = Date.now() + 31000;
      spyOn(Date, 'now').and.returnValue(later);
    }
    else validation.requestId = crypto.randomUUID();
    expect((await service.applyGeneration(source, base.generation, {}, validation)).publication.status).toBe('COMMITTED');
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('rejects a replay becoming stale and a disk CAS conflict during native preparation', async () => {
    const replay = enableNative();
    const base = await baseline(), before = absJson(nativeState());
    const source = base.source + '\nnative_commit_shape(B, math_number(7), "detail")\n';
    let calls = 0;
    replay.assertCurrent.and.callFake(() => { if (++calls > 8) throw Error('stale native replay'); });
    await expectAsync(service.applyGeneration(source, base.generation)).toBeRejectedWithError(/stale native replay/);
    expect(absJson(nativeState())).toBe(before);
    replay.assertCurrent.and.callFake(() => { disk.set('project.abs', 'external edit'); });
    await expectAsync(service.applyGeneration(source, base.generation)).toBeRejected();
    expect(disk.get('project.abs')).toBe('external edit'); expect(absJson(nativeState())).toBe(before);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  it('retains disabled reasons and rejects protected deletion before native execution', async () => {
    enableNative();
    roots().setDisabledReason(true, 'HOST_POLICY');
    const base = await baseline();
    expect(base.source).toContain('@disabled');
    const source = base.source + '\nnative_commit_shape(A, math_number(7))\n';
    expect((await service.applyGeneration(source, base.generation)).publication.status).toBe('COMMITTED');
    expect([...roots().getDisabledReasons()]).toEqual(['HOST_POLICY']);
    const generation = JSON.parse(disk.get('project.abs.map.json')!).generation;
    const oldState = absJson(nativeState()), oldDisk = [...disk];
    editor.captureNativeReplay.calls.reset();
    await expectAsync(service.applyGeneration('# ABS Schema: 2\n', generation)).toBeRejected();
    expect(editor.captureNativeReplay).not.toHaveBeenCalled();
    expect(absJson(nativeState())).toBe(oldState); expect([...disk]).toEqual(oldDisk);
  });

  it('exports protection and retains it when an edited candidate omits the annotation', async () => {
    roots().setEditable(false);
    const base = await baseline();
    expect(base.source).toContain('@protect:{"deletable":false,"editable":false,"movable":false}');
    const source = base.source.replace(/ @protect:\{[^}]*\}/g, '').replace('TEXT="before"', 'TEXT="after"');
    expect((await service.applyGeneration(source, base.generation)).publication.status).toBe('COMMITTED');
    expect(roots().isDeletable()).toBeFalse();
    expect(roots().isMovable()).toBeFalse();
    expect(roots().isEditable()).toBeFalse();
    expect(roots().getFieldValue('TEXT')).toBe('after');
    expect(disk.get('project.abs')).toContain('@protect:');
  });

  it('adds explicit protection to new native blocks and rejects subsequent deletion atomically', async () => {
    enableNative();
    const base = await baseline();
    const source = base.source + '\nnative_commit_shape(A, math_number(7)) @protect:{"deletable":false,"movable":false,"editable":false}\n';
    expect((await service.applyGeneration(source, base.generation)).publication.status).toBe('COMMITTED');
    const added = editor.workspace.getBlocksByType('native_commit_shape', false)[0];
    expect(added.isDeletable()).toBeFalse(); expect(added.isMovable()).toBeFalse(); expect(added.isEditable()).toBeFalse();
    const generation = JSON.parse(disk.get('project.abs.map.json')!).generation;
    const before = absJson(nativeState()), files = [...disk];
    await expectAsync(service.applyGeneration(splitAbsState(base.source).program, generation))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_PROTECTED_BLOCK_MISSING' }));
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
  });

  it('reshapes a protected native instance without replacing its metadata, child or dormant shadow', async () => {
    enableNative();
    const block = editor.workspace.newBlock('native_commit_shape', 'native-protected');
    block.setFieldValue('B', 'MODE'); block.setFieldValue('old', 'DETAIL');
    block.setDeletable(false); block.setMovable(false); block.data = 'user-owned metadata';
    const child = editor.workspace.newBlock('math_number', 'native-value'); child.setFieldValue(9, 'NUM');
    block.getInput('VALUE').connection.connect(child.outputConnection);
    block.getInput('VALUE').connection.setShadowState({ type: 'math_number', id: 'native-shadow', fields: { NUM: 4 } });
    const base = await baseline();
    const source = base.source.replace(/native_commit_shape\(B, math_number\((?:NUM=)?9\), "old"\)/, 'native_commit_shape(A, math_number(9))');
    expect(source).not.toBe(base.source);
    expect((await service.applyGeneration(source, base.generation)).publication.status).toBe('COMMITTED');
    const changed = editor.workspace.getBlockById('native-protected');
    expect(changed.isDeletable()).toBeFalse(); expect(changed.isMovable()).toBeFalse();
    expect(changed.data).toBe('user-owned metadata'); expect(changed.getField('DETAIL')).toBeNull();
    expect(changed.getInputTargetBlock('VALUE').id).toBe('native-value');
    expect(changed.getInput('VALUE').connection.getShadowState()).toEqual({ type: 'math_number', id: 'native-shadow', fields: { NUM: 4 } });
  });

  it('does not promote one prepared native instance to all configurations of the same type', async () => {
    enableNative();
    const base = await baseline();
    const source = base.source + '\nnative_commit_shape(A, math_number(1))\nnative_commit_shape(B, math_number(2), "only B")\n';
    expect((await service.applyGeneration(source, base.generation)).publication.status).toBe('COMMITTED');
    const variants = editor.workspace.getBlocksByType('native_commit_shape', false);
    expect(variants.length).toBe(2);
    expect(variants.find(block => block.getFieldValue('MODE') === 'A').getField('DETAIL')).toBeNull();
    expect(variants.find(block => block.getFieldValue('MODE') === 'B').getFieldValue('DETAIL')).toBe('only B');
    expect(new Set(variants.map(block => block.id)).size).toBe(2);
    expect(variants.every(block => block.data === 'native:' + block.id)).toBeTrue();
  });

  const enableNativeVariables = () => {
    const replay = enableNative();
    const variable = { type: 'variables_get', message0: '%1', args0: [{ type: 'field_variable', name: 'VAR', variable: 'unused-default' }], output: null };
    replay.steps.push({ kind: 'definitions', definitions: [variable] });
    replay.steps.push({ kind: 'script', label: 'variable-generator', source: `
      Arduino.forBlock.variables_get = block => [block.getField('VAR').getVariable().name, 0];
    ` });
    return replay;
  };

  const enableObjectModels = () => {
    const replay = enableNative();
    modelDefinitions.forEach(declare);
    replay.steps.push({ kind: 'definitions', definitions: modelDefinitions }, { kind: 'script', source: modelSource, label: 'generic-object-models' });
    return replay;
  };

  it('keeps explicit initializer evidence identical across reconciliation binds and reuses only committed model IDs', async () => {
    const replay = enableNative();
    const definition = { type: 'native_selected_init', message0: '%1 %2', args0: [
      { type: 'field_variable', name: 'OWNER', variableTypes: ['Sensor'], defaultType: 'Sensor' },
      { type: 'field_variable', name: 'INPUT', variableTypes: ['Sample'], defaultType: 'Sample' },
    ], previousStatement: null, nextStatement: null };
    declare(definition);
    replay.steps.push({ kind: 'definitions', definitions: [definition] }, { kind: 'script', label: 'explicit-selected-models', source: `
      ${modelSource}
      Arduino.modelDeclarations = { native_selected_init: { version: 1, scope: 'workspace', fields: { OWNER: 'Sensor', INPUT: 'Sample' } } };
      Arduino.forBlock.native_selected_init = block => {
        registerVariableToBlockly(block.getField('OWNER').getVariable().name, 'Sensor');
        registerVariableToBlockly(block.getField('INPUT').getVariable().name, 'Sample');
        return '';
      };
    ` });
    const validate = async (source: string) => {
      const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
      const { generationEvidence } = await import('./abs-generation-protocol');
      return service.validateGeneration(source, { version: 2, requestId: crypto.randomUUID(),
        base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
        candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } });
    };
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    const source = base.source + '\nnative_selected_init($sensor, $reading)';
    const validation = await validate(source);
    expect(validation.preparedModels!.map(model => model.name).sort()).toEqual(['reading', 'sensor']);
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    expect((await service.applyGeneration(source, base.generation, {}, validation)).publication.status).toBe('COMMITTED');
    const committedModels = nativeState()['variables'] as Array<{ id: string; name: string; type: string }>;
    expect(new Set(committedModels.map(model => model.id)))
      .toEqual(new Set(validation.preparedModels!.map(model => model.id)));
    editor.restoreProjectWorkspaceSnapshot(JSON.parse(disk.get('project.abi')!));
    expect(nativeState()['variables']).toEqual(committedModels);
    const second = await baseline(), next = second.source + '\nnative_selected_init($second, $reading)';
    const more = await validate(next);
    expect(more.preparedModels!.map(model => model.name)).toEqual(['second']);
    expect((await service.applyGeneration(next, second.generation, {}, more)).publication.status).toBe('COMMITTED');
    for (const model of committedModels) expect(nativeState()['variables']).toContain(jasmine.objectContaining(model));
    expect(roots().isDeletable()).toBeFalse(); expect(roots().data).toBe('opaque');
  });

  for (const reverse of [false, true]) it('reuses typed identities internally without presenting them as fresh receipt allocations: ' + reverse, async () => {
    enableObjectModels();
    const variables = [{ id: 'existing-func', name: 'sensor', type: 'FUNC' },
      { id: 'existing-sensor', name: 'sensor', type: 'Sensor' },
      { id: 'existing-other', name: 'sensor', type: 'Other' },
      { id: 'shared-page-model', name: 'shared', type: 'Shared' }];
    if (reverse) variables.reverse();
    for (const model of variables) editor.workspace.getVariableMap().createVariable(model.name, model.type, model.id);
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    const source = base.source + '\ntest_object_read($sensor)\ntest_object_init("sensor", Sensor)\ntest_object_init("sensor", Other)';
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const validation = await service.validateGeneration(source, request);
    expect(validation.preparedModels).toBeUndefined(); expect(validation.preparedVariables).toBeUndefined();
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    const forged = { ...validation, preparedModels: [{ start: source.indexOf('test_object_init'), blockType: 'test_object_init',
      id: 'existing-sensor', name: 'sensor', type: 'Sensor' }] };
    await expectAsync(service.applyGeneration(source, base.generation, {}, forged))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_MODEL_DECLARATION_CHANGED' }));
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    expect((await service.applyGeneration(source, base.generation, {}, validation)).publication.status).toBe('COMMITTED');
    expect(nativeState()['variables']).toEqual(variables);
    expect(JSON.parse(disk.get('project.abi')!).sharedModel.variables).toEqual(variables);
    expect(roots().isDeletable()).toBeFalse(); expect(roots().data).toBe('opaque');
    expect(JSON.parse(disk.get('project.abi')!).pages.find(page => page.id === 'other').custom).toEqual({ preserved: true });
  });

  it('validates/applies native initializer models atomically, verifies receipt replay and preserves identities after reopen', async () => {
    enableObjectModels(); const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    const source = base.source + '\ntest_object_read($sensor)\ntest_object_init("sensor", Sensor)';
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const validation = await service.validateGeneration(source, request);
    expect(validation.preparedVariables).toBeUndefined();
    expect(validation.preparedModels!.length).toBe(1);
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    const changed = structuredClone(validation); changed.preparedModels![0].id = 'forged';
    await expectAsync(service.applyGeneration(source, base.generation, {}, changed)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_MODEL_DECLARATION_CHANGED' }));
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    await service.applyGeneration(source, base.generation, {}, validation);
    const model = editor.workspace.getAllVariables()[0];
    expect(model.getId()).toBe(validation.preparedModels![0].id); expect(model.type).toBe('Sensor');
    const ids = editor.workspace.getAllBlocks(false).map(block => block.id).sort();
    editor.restoreProjectWorkspaceSnapshot(JSON.parse(disk.get('project.abi')!));
    expect(editor.workspace.getAllBlocks(false).map(block => block.id).sort()).toEqual(ids);
    expect(editor.workspace.getAllVariables()[0].getId()).toBe(model.getId());
    const saved = [...disk], stateBeforeRename = absJson(nativeState());
    await expectAsync(service.applyGeneration(splitAbsState(disk.get('project.abs')!).program.replaceAll('sensor', 'renamed'),
      JSON.parse(disk.get('project.abs.map.json')!).generation)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_MODEL_DECLARATION_RENAME_UNSUPPORTED' }));
    expect([...disk]).toEqual(saved); expect(absJson(nativeState())).toBe(stateBeforeRename);
    // Models are shared state: removing all uses/producers does not implicitly garbage collect them.
    await service.applyGeneration(splitAbsState(base.source).program, JSON.parse(disk.get('project.abs.map.json')!).generation);
    expect(editor.workspace.getAllVariables()[0].getId()).toBe(model.getId());
  });

  it('rolls back derived models and blocks when code generation fails before save', async () => {
    enableObjectModels(); const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    editor.prepareProjectCode.and.rejectWith(new Error('injected generation failure'));
    await expectAsync(service.applyGeneration(base.source + '\ntest_object_read($sensor)\ntest_object_init("sensor", Sensor)', base.generation)).toBeRejectedWithError(/injected generation failure/);
    expect(absJson(nativeState())).toBe(before); expectProgramFilesUnchanged(files);
    expect(editor.restoreProjectWorkspaceSnapshot).toHaveBeenCalled();
  });

  it('prepares an initializer-only candidate even though its JSON shape is statically known', async () => {
    enableObjectModels(); const base = await baseline();
    await service.applyGeneration(base.source + '\ntest_object_init("sensor", Sensor)', base.generation);
    expect(editor.workspace.getAllVariables().map(model => [model.name, model.type])).toEqual([['sensor', 'Sensor']]);
  });

  it('never accepts caller-provided model preparation evidence as validation authority', async () => {
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    for (const key of ['preparedModels', 'preparedVariables', 'retiredModels', 'workspaceRevision']) {
      await expectAsync(service.validateGeneration(base.source, { [key]: [] } as any)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_REQUEST_INVALID' }));
    }
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  const enableNativeProcedures = () => {
    const replay = enableNativeVariables();
    replay.steps.push({ kind: 'script', label: 'procedure-generators', source: `
      Arduino.forBlock.procedures_defnoreturn = block => {
        Arduino.addFunction(block.getFieldValue('NAME'), 'void ' + block.getFieldValue('NAME') + '() {\\n' + Arduino.statementToCode(block, 'STACK') + '}');
        return '';
      };
      Arduino.forBlock.procedures_defreturn = block => {
        Arduino.addFunction(block.getFieldValue('NAME'), 'int ' + block.getFieldValue('NAME') + '() { return ' + Arduino.valueToCode(block, 'RETURN', 0) + '; }');
        return '';
      };
      // Actual older library handlers use INPUT<n>; the shared adapter must also
      // run in the independent candidate, without changing its ARG<n> blocks.
      Arduino.forBlock.procedures_callnoreturn = block => block.getProcedureCall() + '(' + (block.arguments_ || []).map((_, index) => Arduino.valueToCode(block, 'INPUT' + index, 0)).join(',') + ');\\n';
      Arduino.forBlock.procedures_callreturn = block => [block.getProcedureCall() + '()', 0];
    ` });
    return replay;
  };

  it('prepares procedure parameter identities alongside unknown native blocks, then edits and reopens without new models', async () => {
    enableNativeProcedures(); editor.workspace.createVariable('amount', '', 'amount-id');
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    const source = base.source + '\nprocedures_defnoreturn(NAME="work") @extra:{"params":[{"name":"amount"}]}\n'
      + '    @STACK:\n        native_commit_shape(B, $amount, "inside")\n'
      + 'procedures_callnoreturn() @extra:{"name":"work","params":["amount"]}\n    @ARG0:\n        math_number(5)\n';
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const validation = await service.validateGeneration(source, request);
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    await service.applyGeneration(source, base.generation, {}, validation);
    const definition = editor.workspace.getBlocksByType('procedures_defnoreturn', false)[0];
    const state = nativeState(), parameter = definition.saveExtraState().params[0];
    expect(state.blocks.blocks[0].id).toBe(definition.id); // Same shared-first order as project save/reopen.
    expect(parameter).toEqual({ name: 'amount', id: 'amount-id', argId: 'abs_arg_0' });
    expect(definition.getInputTargetBlock('STACK').getInputTargetBlock('VALUE').getFieldValue('VAR')).toBe('amount-id');
    expect(state['variables']).toEqual([{ name: 'amount', id: 'amount-id' }]);
    const ids = editor.workspace.getAllBlocks(false).map(block => block.id).sort();
    const next = disk.get('project.abs')!.replace('"inside"', '"edited"');
    await service.applyGeneration(next, JSON.parse(disk.get('project.abs.map.json')!).generation);
    expect(editor.workspace.getAllBlocks(false).map(block => block.id).sort()).toEqual(ids);
    expect(editor.workspace.getBlockById(definition.id).saveExtraState().params[0]).toEqual(parameter);
    editor.restoreProjectWorkspaceSnapshot(JSON.parse(disk.get('project.abi')!));
    expect(nativeState()['variables']).toEqual(state['variables']);
    expect(editor.workspace.getBlockById(definition.id).getInputTargetBlock('STACK').getFieldValue('DETAIL')).toBe('edited');
    const withoutParam = splitAbsState(base.source).program + '\nprocedures_defnoreturn(NAME="work") @extra:{"params":[]}\n'
      + '    @STACK:\n        native_commit_shape(B, $amount, "edited")\nprocedures_callnoreturn() @extra:{"name":"work"}\n';
    await service.applyGeneration(withoutParam, JSON.parse(disk.get('project.abs.map.json')!).generation);
    expect(editor.workspace.getBlockById(definition.id).getField('abs_arg_0')).toBeNull();
    expect(nativeState()['variables']).toEqual(state['variables']);
  });

  it('verifies a host-prepared value call connected to a native parent even when the definition follows the call', async () => {
    enableNativeProcedures(); const base = await baseline();
    const source = base.source + '\nnative_commit_shape(B, procedures_callreturn() @extra:{"name":"read"}, "caller")\n'
      + 'procedures_defreturn(NAME="read")\n    @RETURN:\n        math_number(7)\n';
    await service.applyGeneration(source, base.generation);
    const parent = editor.workspace.getBlocksByType('native_commit_shape', false)[0];
    expect(parent.getInputTargetBlock('VALUE').type).toBe('procedures_callreturn');
    expect(editor.workspace.getAllVariables()).toEqual([]);
    expect(editor.workspace.getBlocksByType('procedures_defreturn', false).length).toBe(1);
  });

  for (const signature of [
    '{"params":[{"name":"missing"}]}', '{"params":[{"name":"amount","id":"forged"}]}', '{"hidden":true}',
  ]) it(`rejects invalid prepared procedure intent in a mixed candidate: ${signature}`, async () => {
    enableNativeProcedures(); editor.workspace.createVariable('amount', '', 'amount-id');
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    const source = base.source + '\nnative_commit_shape(B, math_number(1), "native")\nprocedures_defnoreturn(NAME="work") @extra:' + signature;
    await expectAsync(service.applyGeneration(source, base.generation)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_PROCEDURE_INVALID' }));
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
  });

  it('still executes hosted generators and rejects their unowned child blocks before any host mutation', async () => {
    const replay = enableNativeProcedures();
    replay.steps.push({ kind: 'script', label: 'unowned-procedure-child', source: `
      Arduino.forBlock.procedures_defnoreturn = block => { block.workspace.newBlock('math_number'); return ''; };
    ` });
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    const source = base.source + '\nnative_commit_shape(B, math_number(1), "native")\nprocedures_defnoreturn(NAME="work")';
    await expectAsync(service.applyGeneration(source, base.generation)).toBeRejected();
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
  });

  for (const call of ['procedures_callnoreturn() @extra:{"name":"work"}', 'procedures_callreturn() @extra:{"name":"missing"}']) {
    it(`does not accept an invalid cross-boundary procedure edge: ${call}`, async () => {
      enableNativeProcedures(); const base = await baseline(), before = absJson(nativeState()), files = [...disk];
      const source = base.source + '\nnative_commit_shape(B, ' + call + ', "native")\nprocedures_defnoreturn(NAME="work")';
      await expectAsync(service.applyGeneration(source, base.generation)).toBeRejected();
      expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
      expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
    });
  }

  it('creates native dynamic blocks using existing variables without changing model identity', async () => {
    enableNativeVariables();
    editor.workspace.createVariable('counter', '', 'counter-id');
    const base = await baseline();
    const source = base.source + '\nnative_commit_shape(A, $counter)\n';
    expect((await service.applyGeneration(source, base.generation)).publication.status).toBe('COMMITTED');
    const created = editor.workspace.getBlocksByType('native_commit_shape', false)[0];
    expect(created.getInputTargetBlock('VALUE').getFieldValue('VAR')).toBe('counter-id');
    expect(nativeState()['variables']).toEqual([{ id: 'counter-id', name: 'counter' }]);
  });

  it('rejects ownerless explicit allocation before native binding without changing the workspace or files', async () => {
    enableNativeVariables();
    const base = await baseline();
    const source = base.source + '\nnative_commit_shape(A, variables_get($counter))\n';
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
      createVariables: [{ name: 'counter' }], candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const files = [...disk];
    await expectAsync(service.validateGeneration(source, request)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_MODEL_INTENT_UNOWNED' }));
    expect(editor.workspace.getAllVariables().length).toBe(0);
    expect([...disk]).toEqual(files);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  const enableNativeDeclarations = () => {
    const replay = enableNativeVariables();
    const definitions = [
      { type: 'native_model_owner', message0: '%1', args0: [{ type: 'input_statement', name: 'BODY' }] },
      // Deliberately value-before-type, not a hardcoded variable_define argument order.
      { type: 'native_model_declare', message0: '%1 %2 %3', args0: [
        { type: 'field_input', name: 'NAME', text: 'unused' }, { type: 'input_value', name: 'VALUE' },
        { type: 'field_dropdown', name: 'TYPE', options: [['int', 'int'], ['float', 'float']] },
      ], previousStatement: null, nextStatement: null },
    ];
    definitions.forEach(declare);
    replay.steps.push({ kind: 'definitions', definitions });
    replay.steps.push({ kind: 'script', label: 'declaration-generator', source: `
      Arduino.forBlock.native_model_owner = block => Arduino.statementToCode(block, 'BODY');
      Arduino.forBlock.native_model_declare = block => {
        block.workspace.createVariable(block.getFieldValue('NAME'), '');
        return block.getFieldValue('TYPE') + ' ' + block.getFieldValue('NAME') + ' = ' + Arduino.valueToCode(block, 'VALUE', 0) + ';\\n';
      };
    ` });
    // Test-only attestation. Production still verifies loaded source/handler/shape provenance.
    editor.captureDeclarativeBlockDefinitions = () => ({ ...catalog.capture(Blockly.Blocks), variableDeclarations: {
      assertCurrent() {}, get: type => type === 'native_model_declare'
        ? { nameField: 'NAME', nativeType: '', owner: { type: 'native_model_owner', input: 'BODY' } } : undefined,
    } });
    return replay;
  };
  const nativeDeclaration = 'native_model_declare("counter", math_number(7), int)';

  for (const forward of [true, false]) it(`prepares declaration models before native binding (${forward ? 'forward' : 'backward'} reference), then applies/reopens once`, async () => {
    enableNativeDeclarations();
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    const consumer = 'native_commit_shape(B, $counter, "detail")';
    const body = forward ? [consumer, nativeDeclaration] : [nativeDeclaration, consumer];
    const source = base.source + '\nnative_model_owner()\n    ' + body.join('\n    ') + '\n';
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const validation = await service.validateGeneration(source, request);
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    expect((await service.applyGeneration(source, base.generation, {}, validation)).publication.status).toBe('COMMITTED');
    const model = editor.workspace.getAllVariables()[0], models = nativeState()['variables'];
    expect(editor.workspace.getAllVariables().length).toBe(1); expect(model.name).toBe('counter');
    const block = editor.workspace.getBlocksByType('native_commit_shape', false)[0];
    expect(block.getInputTargetBlock('VALUE').getFieldValue('VAR')).toBe(model.getId());
    const ids = editor.workspace.getAllBlocks(false).map(block => block.id).sort();
    const second = disk.get('project.abs')!.replace('"detail"', '"changed"');
    expect((await service.applyGeneration(second, JSON.parse(disk.get('project.abs.map.json')!).generation)).publication.status).toBe('COMMITTED');
    expect(nativeState()['variables']).toEqual(models);
    expect(editor.workspace.getAllBlocks(false).map(block => block.id).sort()).toEqual(ids);
    editor.restoreProjectWorkspaceSnapshot(JSON.parse(disk.get('project.abi')!));
    expect(nativeState()['variables']).toEqual(models);
    expect(editor.workspace.getBlockById(block.id).getInputTargetBlock('VALUE').getFieldValue('VAR')).toBe(model.getId());
    expect(roots().isDeletable()).toBeFalse();
  });

  for (const invalid of [
    { source: 'native_model_owner()\n    ' + nativeDeclaration + '\n    ' + nativeDeclaration, code: 'ABS_DECLARATION_DUPLICATE' },
    { source: nativeDeclaration, code: 'ABS_DECLARATION_SCOPE_UNSUPPORTED' },
  ]) it(`never commits tentative models when authoritative planning rejects ${invalid.code}`, async () => {
    enableNativeDeclarations();
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    const source = base.source + '\nnative_commit_shape(A, $counter)\n' + invalid.source;
    await expectAsync(service.applyGeneration(source, base.generation)).toBeRejectedWith(jasmine.objectContaining({ code: invalid.code }));
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
  });

  it('does not turn a declaration rename or a misspelled reference into model creation in a mixed native edit', async () => {
    enableNativeDeclarations();
    const base = await baseline();
    const source = base.source + '\nnative_model_owner()\n    ' + nativeDeclaration + '\n    native_commit_shape(B, $counter, "detail")';
    await service.applyGeneration(source, base.generation);
    const before = absJson(nativeState()), files = [...disk], saved = disk.get('project.abs')!;
    const generation = JSON.parse(disk.get('project.abs.map.json')!).generation;
    for (const bad of [splitAbsState(saved).program.replaceAll('counter', 'renamed'), saved.replace('$counter', '$typo')]) {
      await expectAsync(service.applyGeneration(bad, generation)).toBeRejected();
      expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    }
  });

  it('requires ordinary declaration preparation instead of a redundant explicit model intent', async () => {
    enableNativeDeclarations();
    const base = await baseline();
    const source = base.source + '\nnative_commit_shape(B, variables_get($counter), "detail")\nnative_model_owner()\n    ' + nativeDeclaration;
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(), base: (await generationEvidence(committed, disk.get('project.abi') ?? null)).binding,
      createVariables: [{ name: 'counter' }], candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    await expectAsync(service.validateGeneration(source, request)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_MODEL_INTENT_UNOWNED' }));
    expect(editor.workspace.getAllVariables()).toEqual([]);
  });

  it('does not bootstrap declarations without provenance or adopt an incompatible existing model', async () => {
    enableNativeDeclarations();
    const base = await baseline(), before = absJson(nativeState()), files = [...disk];
    const source = base.source + '\nnative_commit_shape(B, $counter, "detail")\nnative_model_owner()\n    ' + nativeDeclaration;
    const capture = editor.captureDeclarativeBlockDefinitions;
    editor.captureDeclarativeBlockDefinitions = () => catalog.capture(Blockly.Blocks);
    await expectAsync(service.applyGeneration(source, base.generation)).toBeRejected();
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    editor.captureDeclarativeBlockDefinitions = capture;
    editor.workspace.createVariable('counter', 'typed', 'existing-typed');
    const typed = await baseline(), typedBefore = absJson(nativeState()), typedFiles = [...disk];
    const next = typed.source + '\nnative_commit_shape(B, $counter, "detail")\nnative_model_owner()\n    ' + nativeDeclaration;
    await expectAsync(service.applyGeneration(next, typed.generation)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DECLARATION_MODEL_CONFLICT' }));
    expect(absJson(nativeState())).toBe(typedBefore); expect([...disk]).toEqual(typedFiles);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  it('hydrates compact large values for native binding and preserves external-only storage through apply/reload', async () => {
    enableNative();
    const text = 'native resource payload '.repeat(2200);
    const ref = await projectDataRuntime.put({ codec: 'utf8-v1', storage: 'raw-v1', value: text });
    const base = await baseline(), compact = JSON.stringify(createAilyProjectDataValue(ref));
    const source = base.source + `\nnative_commit_shape(B, math_number(7), ${compact})\n`;
    expect((await service.applyGeneration(source, base.generation)).publication.status).toBe('COMMITTED');
    const id = editor.workspace.getBlocksByType('native_commit_shape', false)[0].id;
    expect(editor.workspace.getBlockById(id).getFieldValue('DETAIL')).toBe(text);
    expect(disk.get('project.abs')).toContain('$ailyProjectDataValue');
    expect(disk.get('project.abs')).not.toContain(text); expect(disk.get('project.abi')).not.toContain(text);
    const generation = JSON.parse(disk.get('project.abs.map.json')!).generation;
    const next = disk.get('project.abs')!.replace(/math_number\((?:NUM=)?7\)/, 'math_number(8)');
    expect((await service.applyGeneration(next, generation)).publication.status).toBe('COMMITTED');
    expect(editor.workspace.getBlockById(id).getFieldValue('DETAIL')).toBe(text);
    expect(editor.workspace.getBlockById(id).getInputTargetBlock('VALUE').getFieldValue('NUM')).toBe(8);
    expect(values.get(ref.$ailyData.id)).toBe(text);
  });

  it('fails native preparation on a missing resource without saving or loading the host workspace', async () => {
    enableNative();
    const ref = await projectDataRuntime.put({ codec: 'utf8-v1', storage: 'raw-v1', value: 'missing'.repeat(6000) });
    values.delete(ref.$ailyData.id);
    const base = await baseline(), before = absJson(nativeState()), originalDisk = [...disk];
    const source = base.source + `\nnative_commit_shape(B, null, ${JSON.stringify(createAilyProjectDataValue(ref))})\n`;
    await expectAsync(service.applyGeneration(source, base.generation)).toBeRejectedWithError(/missing resource/);
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(originalDisk);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  for (const chunk of [false, true]) it(`preserves a portrait bitmap through native create/edit/save/reopen (chunk=${chunk})`, async () => {
    const replay = enableNative();
    if (chunk) renderWorkspace();
    const width = 104, height = 212;
    const blank = FieldBitmapU8g2.fromJson({ width, height });
    expect(blank.getValue()).toEqual(jasmine.objectContaining({ width, height, bitmap: null }));
    const bytes = new Uint8Array(Math.ceil(width / 8) * height);
    bytes[0] = 1;
    bytes[bytes.length - 1] = 128;
    expect(bytes.length).toBe(2756);
    const definition = { type: 'native_commit_media', message0: '%1', args0: [
      { type: 'field_bitmap_u8g2', name: 'DATA', width, height },
    ], output: 'Bitmap' };
    declare(definition);
    replay.steps.push({ kind: 'definitions', definitions: [definition] }, { kind: 'script', label: 'media-codegen', source: `
      Arduino.forBlock.native_commit_media = block => {
        const pixels = block.getFieldValue('DATA');
        if (pixels.length !== ${height} || pixels[0].length !== ${width}
            || pixels[0][0] !== 1 || pixels[${height - 1}][${width - 1}] !== 1) throw Error('Portrait bitmap pixels lost');
        return ['0', 0];
      };` });
    const ref: any = { $ailyData: { schemaVersion: 1, id: 'sha256:' + 'c'.repeat(64), codec: 'u8g2-xbm-v1',
      logicalType: 'binary', storage: 'raw-v1', rawLength: bytes.length, storedLength: bytes.length } };
    values.set(ref.$ailyData.id, bytes);
    const field = { schemaVersion: 1, encoding: 'xbm-lsb-row-v1', width, height, bitmap: ref };
    const base = await baseline(), source = base.source + `\nnative_commit_shape(B, math_number(7), "detail")\nnative_commit_media(${JSON.stringify(field)})\n`;
    expect((await service.applyGeneration(source, base.generation, { chunk })).publication.status).toBe('COMMITTED');
    const id = editor.workspace.getBlocksByType('native_commit_media', false)[0].id;
    expect(editor.workspace.getBlockById(id).getFieldValue('DATA')).toEqual(field);
    const next = await baseline();
    expect((await service.applyGeneration(next.source.replace('"detail"', '"edited"'), next.generation, { chunk })).publication.status).toBe('COMMITTED');
    const state = nativeState(), persisted = JSON.parse(disk.get('project.abi')!);
    editor.restoreProjectWorkspaceSnapshot(persisted);
    expect(nativeState()).toEqual(state); expect(roots().isDeletable()).toBeFalse();
    expect(editor.workspace.getBlockById(id).getFieldValue('DATA')).toEqual(field);
    const bitmap = await (editor.workspace.getBlockById(id).getField('DATA') as FieldBitmapU8g2).ensureBitmapLoaded();
    expect(bitmap.length).toBe(height);
    expect(bitmap[height - 1][width - 1]).toBe(1);
    expect(values.get(ref.$ailyData.id)).toEqual(bytes);
    const again = await baseline(), files = [...disk], before = absJson(nativeState());
    values.delete(ref.$ailyData.id);
    // Force native shape discovery; the fixture's fast-path resource port is a stub.
    const missing = again.source.replace(/native_commit_shape\([^\n]+/, 'native_commit_shape(A, math_number(7))');
    expect(missing).not.toBe(again.source);
    await expectAsync(service.applyGeneration(missing, again.generation, { chunk })).toBeRejectedWithError(/missing resource/);
    expect([...disk]).toEqual(files); expect(absJson(nativeState())).toBe(before);
  });

  it('discovers scoped capabilities without storage, generation, block creation or mutation', () => {
    const before = absJson(nativeState()), probe = spyOn(Blockly.Workspace.prototype, 'newBlock').and.callThrough();
    const report = new AbsGenerationToolsService(service).capabilities({ version: 1, type: 'abs_declared_text' });
    expect(report.scope).toEqual(scope); expect(report.blocks.length).toBe(1); expect(report.blocks[0].level).toBe('create');
    expect(report.runtimeRevision).toBeGreaterThanOrEqual(0); expect(absJson(nativeState())).toBe(before);
    expect(disk.size).toBe(0); expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(probe).not.toHaveBeenCalled();
    editor.blockTypeToLibMap.set('abs_declared_text', { name: 'unique-library' });
    expect(service.describeCapabilities({ version: 1, filter: 'unique-library' }).blocks.map(block => block.type)).toEqual(['abs_declared_text']);
    editor.switchPage('other');
    expect(service.describeCapabilities({ version: 1, type: 'abs_declared_text' }).scope.pageId).toBe('other');
  });

  it('reads only the selected live instance, its menu and direct connections without publishing', () => {
    const w = editor.workspace;
    const first = w.newBlock('math_arithmetic', 'first');
    const second = w.newBlock('math_arithmetic', 'second');
    second.setFieldValue('MINUS', 'OP');
    const child = w.newBlock('math_number', 'number');
    first.getInput('A').connection.connect(child.outputConnection);
    const before = Blockly.serialization.workspaces.save(w);
    const inspect = (blockId: string) => service.describeBlockInstance({ version: 1, blockId }).instance;
    const op = (id: string) => inspect(id)!.inputs.flatMap(i => i.fields).find(f => f.name === 'OP')!;
    expect(op('first').value).toBe('ADD');
    expect(op('second').value).toBe('MINUS');
    expect((op('first') as any).options.map(o => o[1])).toContain('MULTIPLY');
    expect(inspect('first')!.inputs.find(i => i.name === 'A')!.targetId).toBe('number');
    expect(inspect('number')!.parentId).toBe('first');
    expect(Blockly.serialization.workspaces.save(w)).toEqual(before);
    expect(disk.size).toBe(0);
    second.dispose(false);
    expect(inspect('second')).toBeNull();
    expect(() => service.describeBlockInstance({ version: 1, blockId: 'first', type: 'math_arithmetic' })).toThrow();
    expect(() => service.describeBlockInstance({ version: 1, blockId: ' ' })).toThrow();
  });

  it('offers native validation only with a current complete replay, without probing blocks', () => {
    const replay = enableNative(), probe = spyOn(Blockly.Workspace.prototype, 'newBlock').and.callThrough();
    const describe = () => service.describeCapabilities({ version: 1, type: 'native_commit_shape' }).blocks[0];
    expect(describe().level).toBe('validate');
    expect((describe() as any).contract).toBe('native-sync-v1');
    expect(probe).not.toHaveBeenCalled(); expect(disk.size).toBe(0);
    replay.steps.push({ kind: 'script', label: 'unsupported', source: 'async function later() {}' });
    expect(describe().level).toBe('preserve-only');
    replay.steps.pop(); replay.assertCurrent.and.throwError('stale');
    expect(describe().level).toBe('preserve-only');
    expect(service.describeCapabilities({ version: 1, type: 'missing' }).blocks[0].level).toBe('unavailable');
  });

  it('answers a fixed configured query without a native block, storage or code generation', async () => {
    const before = absJson(nativeState()), probe = spyOn(Blockly.Workspace.prototype, 'newBlock').and.callThrough();
    const report = await service.describeConfiguredCapabilities({ version: 1, type: 'abs_declared_text', fields: { TEXT: '汉字' } });
    expect(report.scope).toEqual(scope);
    expect(report.configuration).toEqual({ status: 'supported', type: 'abs_declared_text', shape: jasmine.objectContaining({
      fields: jasmine.objectContaining({ TEXT: { type: 'field_input' } }),
    }) });
    expect(probe).not.toHaveBeenCalled(); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    expect(absJson(nativeState())).toBe(before); expect(disk.size).toBe(0);
  });

  it('routes a configured dynamic query through isolation and verifies the active page on return', async () => {
    enableNative();
    const before = absJson(nativeState());
    const probe = spyOn(Blockly.Workspace.prototype, 'newBlock').and.callThrough();
    const tools = new AbsGenerationToolsService(service);
    const input = { version: 1, type: 'native_commit_shape', fields: { DETAIL: 'configured', MODE: 'B' } };
    const report = await tools.configuredCapabilities(input);
    expect(report.configuration).toEqual({ status: 'supported', type: 'native_commit_shape', shape: jasmine.objectContaining({
      fields: jasmine.objectContaining({ DETAIL: { type: 'field_input' } }),
      argumentOrder: [{ name: 'MODE', kind: 'field' }, { name: 'VALUE', kind: 'valueInput' }, { name: 'DETAIL', kind: 'field' }],
    }) });
    expect(report.instanceSyntax).toEqual({ scope: 'unavailable', reason: 'no-current-committed-snapshot' });
    expect(probe).not.toHaveBeenCalled(); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    expect(absJson(nativeState())).toBe(before); expect(disk.size).toBe(0);
    const pending = tools.configuredCapabilities(input);
    editor.switchPage('other');
    await expectAsync(pending).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_CONTEXT_STALE' }));
  });

  it('batches current instance advice without constructing blocks or granting creation authority', async () => {
    enableNative();
    editor.workspace.newBlock('native_commit_shape').setFieldValue('A', 'MODE');
    editor.workspace.newBlock('native_commit_shape').setFieldValue('B', 'MODE');
    const base = await baseline();
    const committed = await new AbsBaselineStore(port, scope).loadCommitted();
    const index = new AbsBlockContextIndex(committed!);
    editor.describeCommittedAbsSyntax.and.callFake(types => index.describeSyntax(types));
    const probe = spyOn(Blockly.Workspace.prototype, 'newBlock').and.callThrough();
    const before = absJson(nativeState()), files = [...disk];
    const report = service.describeCapabilities({ version: 1, types: ['native_commit_shape', 'missing'] });
    expect(report.blocks.map(block => block.type)).toEqual(['native_commit_shape', 'missing']);
    expect(report.blocks[0].level).toBe('validate');
    expect((report.instanceSyntax as any).generation).toBe(base.generation);
    expect((report.instanceSyntax as any).authority).toBeFalse();
    const variants = (report.instanceSyntax as any).variants;
    expect(variants.length).toBe(2);
    expect(variants.find(item => item.selectors.MODE === 'B').argsOrder.map(arg => arg.name)).toEqual(['MODE', 'VALUE', 'DETAIL']);
    expect(editor.describeCommittedAbsSyntax).toHaveBeenCalledOnceWith(['native_commit_shape', 'missing']);
    expect(probe).not.toHaveBeenCalled(); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    expect(absJson(nativeState())).toBe(before); expect([...disk]).toEqual(files);
    editor.describeCommittedAbsSyntax.and.returnValue(undefined);
    expect(service.describeCapabilities({ version: 1, type: 'abs_sync_root' }).instanceSyntax).toEqual({
      scope: 'unavailable', reason: 'no-current-committed-snapshot' });
  });

  it('rejects malformed capability requests and missing runtime context', () => {
    for (const query of [{}, { version: 2 }, { version: 1, type: '' }, { version: 1, filter: [] },
      { version: 1, type: 'x', filter: 'y' }, { version: 1, execute: true }, { version: 1, types: [] },
      { version: 1, types: ['x', 'x'] }, { version: 1, types: [1] }, { version: 1, types: ['x'], type: 'x' },
      { version: 1, types: Array.from({ length: 17 }, (_, i) => 't' + i) }]) expect(() => service.describeCapabilities(query)).toThrow();
    project.currentProjectPath = '';
    expect(() => service.describeCapabilities({ version: 1 })).toThrow();
  });

  it('exports protection and opaque state in one complete ABS snapshot with a derived ABI', async () => {
    const original = absJson(nativeState()); const base = await baseline();
    expect(disk.has('project.abi')).toBeTrue(); expect(absJson(nativeState())).toBe(original);
    expect(splitAbsState(base.source).program).not.toContain('opaque');
    expect((await decodeAbsState(base.source)).workspace.blocks.blocks[0]['data']).toBe('opaque');
    expect(base.source).toContain('@protect:{"deletable":false,"movable":false}');
    const stored = await new AbsBaselineStore(port, scope).loadCommitted();
    expect(stored!.workspace.blocks.blocks[0]['deletable']).toBeFalse();
    expect((stored!.document as any).pages[1].custom).toEqual({ preserved: true });
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  it('records hidden fallback changes in complete ABS while keeping the readable program unchanged', async () => {
    const original = await baseline(), originalDocument = absJson(editor.captureProjectSnapshot().document);
    const connection = roots().getInput('VALUE').connection;
    const shadow = connection.getShadowState();
    expect(shadow.fields.NUM).toBe(2);
    connection.setShadowState({ ...shadow, fields: { NUM: 99 } });
    const current = await baseline();
    expect(current.source).not.toBe(original.source);
    expect(splitAbsState(current.source).program).toBe(splitAbsState(original.source).program);
    expect((await decodeAbsState(original.source)).workspace.blocks.blocks[0].inputs!['VALUE'].shadow!.fields!['NUM']).toBe(2);
    expect((await decodeAbsState(current.source)).workspace.blocks.blocks[0].inputs!['VALUE'].shadow!.fields!['NUM']).toBe(99);
    expect(absJson(editor.captureProjectSnapshot().document)).not.toBe(originalDocument);
    // Applying a candidate uses its current baseline; full history restoration uses the complete snapshot.
    expect((await service.applyGeneration(current.source, current.generation)).publication.status).toBe('COMMITTED');
    editor.restoreProjectWorkspaceSnapshot(JSON.parse(disk.get('project.abi')!));
    roots().getInputTargetBlock('VALUE').dispose(false);
    const fallback = roots().getInputTargetBlock('VALUE');
    expect(fallback.id).toBe('dormant');
    expect(fallback.isShadow()).toBeTrue();
    expect(fallback.getFieldValue('NUM')).toBe(99);
  });

  const wireBase = async () => {
    disk.set('project.abi', absJson(editor.captureProjectSnapshot().document));
    const tools = new AbsGenerationToolsService(service);
    const exported: any = await tools.execute('abs_projection', { version: 2, requestId: crypto.randomUUID(), expectedAbiHash: await hashAbsText(disk.get('project.abi')!) });
    expect(exported.ok).withContext(JSON.stringify(exported)).toBeTrue();
    const source = exported.abs.replace('TEXT="before"', 'TEXT="wire edit"');
    const request = { version: 2, requestId: crypto.randomUUID(), base: exported.receipt.base,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    editor.prepareProjectCode.calls.reset();
    (project.publishPreparedSaveOutputs as jasmine.Spy).calls.reset();
    return { tools, exported, source, request };
  };

  it('observes the original apply receipt read-only and distinguishes later unsaved native edits', async () => {
    const { tools, request, source } = await wireBase();
    const prepared: any = await tools.execute('abs_validate', request, source);
    const applied: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: prepared.receipt }, source);
    expect(applied.ok).withContext(JSON.stringify(applied)).toBeTrue();
    const files = [...disk], count = editor.prepareProjectCode.calls.count();
    const observed = await service.observeApplication(request.requestId);
    expect(observed.ok).withContext(JSON.stringify(observed)).toBeTrue();
    expect(observed.receipt).toEqual(applied.receipt); expect(observed.applicationObservation.current).toBeTrue();
    expect([...disk]).toEqual(files); expect(editor.prepareProjectCode.calls.count()).toBe(count);
    roots().setFieldValue('later unsaved user edit', 'TEXT');
    const later = await service.observeApplication(request.requestId);
    expect(later.ok).toBeTrue(); expect(later.applicationObservation.current).toBeFalse();
    expect(roots().getFieldValue('TEXT')).toBe('later unsaved user edit'); expect([...disk]).toEqual(files);
  });

  for (const failureAt of ['preparation', 'generation', 'rollback', 'commit'] as const)
    it(`reports the proven application boundary after ${failureAt} failure, without guessing from an error code`, async () => {
      const { tools, request, source } = await wireBase();
      const validated: any = await tools.execute('abs_validate', request, source);
      expect(validated.ok).toBeTrue();
      const before = absJson(nativeState()), abi = disk.get('project.abi');
      if (failureAt === 'preparation') {
        spyOn<any>(service, 'prepareApplication').and.rejectWith(Object.assign(new Error('injected preparation timeout'), { code: 'ABS_NATIVE_TIMEOUT' }));
      } else if (failureAt === 'commit') {
        const lock = port.withLock;
        spyOn(port, 'withLock').and.callFake(async operation => {
          const result = await lock(operation);
          if (disk.get('project.abi') !== abi) throw Error('lost commit acknowledgement');
          return result;
        });
      } else {
        // Even a generator reusing the native timeout code cannot claim that no apply occurred.
        editor.prepareProjectCode.and.rejectWith(Object.assign(new Error('injected generator failure'), { code: 'ABS_NATIVE_TIMEOUT' }));
        if (failureAt === 'rollback') editor.restoreProjectWorkspaceSnapshot.and.throwError('rollback failed');
      }
      const result: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validated.receipt }, source);
      expect(result.ok).toBeFalse();
      const known = failureAt === 'preparation' || failureAt === 'generation';
      expect(result.publication.status).toBe(known ? 'NOT_COMMITTED' : 'UNKNOWN');
      expect(result.application.status).toBe(failureAt === 'preparation' ? 'NOT_STARTED' : failureAt === 'generation' ? 'ROLLED_BACK' : 'UNKNOWN');
      if (known) {
        expect(absJson(nativeState())).toBe(before); expect(disk.get('project.abi')).toBe(abi);
        expect(gate.blocked).toBeFalse();
      } else expect(gate.blocked).toBeTrue();
      expect(editor.restoreProjectWorkspaceSnapshot.calls.count()).toBe(failureAt === 'generation' || failureAt === 'rollback' ? 1 : 0);
    });

  it('rejects an over-budget whole ABS candidate without partially applying or rewriting its draft', async () => {
    enableNative();
    editor.workspace.getVariableMap().createVariable('retained model', '', 'retained-model');
    const { tools, exported } = await wireBase();
    const source = exported.abs + '\n' + Array(NATIVE_CANDIDATE_LIMITS.blocks + 1).fill('math_number(7)').join('\n');
    disk.set('project.abs', source);
    const request = { version: 2, requestId: crypto.randomUUID(), base: exported.receipt.base,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const files = [...disk], state = absJson(editor.captureProjectSnapshot().document), resources = [...values];
    const result: any = await tools.execute('abs_validate', request, source);
    expect(result.code).withContext(JSON.stringify(result)).toBe('ABS_LIMIT');
    expect(result.diagnostic.capacity.actual).toBeGreaterThan(NATIVE_CANDIDATE_LIMITS.blocks);
    expect(result.diagnostic.capacity.limit).toBe(NATIVE_CANDIDATE_LIMITS.blocks);
    expect(result.recovery).toContain('local Blockly library'); expect(result.receipt).toBeUndefined();
    expect([...disk]).toEqual(files); expect([...values]).toEqual(resources);
    expect(absJson(editor.captureProjectSnapshot().document)).toBe(state);
    expect(roots().isDeletable()).toBeFalse(); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    expect(gate.blocked).toBeFalse(); expect(await service.inspectRecovery()).toBeNull();
    expect(document.querySelectorAll('[data-blockly-native-candidate]').length).toBe(0);
  });

  it('keeps candidate, mirrors and live blocks intact when native asset loading fails', async () => {
    // A cold renderer origin: another test may already have verified its build.
    spyOnProperty(document, 'baseURI', 'get').and.returnValue('http://cold-native-coordinator.invalid/');
    enableNative();
    const { tools, exported } = await wireBase();
    const source = exported.abs + '\nnative_commit_shape(B, math_number(7), "detail")';
    const request = { version: 2, requestId: crypto.randomUUID(), base: exported.receipt.base,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const files = [...disk], state = absJson(nativeState());
    const fetch = spyOn(window, 'fetch').and.rejectWith(new TypeError('Failed to fetch'));
    const result: any = await tools.execute('abs_validate', request, source);
    expect(result.code).withContext(JSON.stringify(result)).toBe('ABS_NATIVE_ASSET_UNAVAILABLE');
    expect(result.diagnostic.resource.url).toContain('/blockly/runtime/native-candidate.js');
    expect(result.receipt).toBeUndefined(); expect(fetch).toHaveBeenCalledTimes(1);
    expect([...disk]).toEqual(files); expect(absJson(nativeState())).toBe(state);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    expect(await service.inspectRecovery()).toBeNull(); expect(gate.blocked).toBeFalse();
  });

  const prepareTurn = async (tools: AbsGenerationToolsService, extra = {}) => tools.execute('abs_projection', {
    version: 2, requestId: crypto.randomUUID(), expectedAbiHash: await hashAbsText(disk.get('project.abi')!),
    publish: true, reuseCurrent: true, synchronize: true, ...extra,
  }) as Promise<any>;

  it('wire receipts bind blank-project retirement through native validation, apply and saved readback', async () => {
    const replay = enableObjectModels();
    const definitions = ['arduino_global', 'arduino_setup', 'arduino_loop'].map(type => ({ type, message0: type }));
    definitions.forEach(declare);
    replay.steps.push({ kind: 'definitions', definitions }, { kind: 'script', label: 'empty-roots',
      source: definitions.map(({ type }) => `Arduino.forBlock.${type} = () => '';`).join('\n') });
    editor.restoreProjectWorkspaceSnapshot({ schemaVersion: 3, activePageId: 'main', openedPageIds: ['main'],
      pages: [{ id: 'main', title: 'Main', content: { blocks: { blocks: definitions.map(({ type }) => ({ type, id: type, deletable: false })) } } }],
      sharedModel: { procedureBlocks: [], variables: [{ id: 'old-sensor', name: 'sensor', type: 'OldDriver' }] } });
    const { tools, exported } = await wireBase();
    const source = exported.abs + '\ntest_object_init("sensor", Sensor)\ntest_object_read($sensor)';
    const request = { version: 2, requestId: crypto.randomUUID(), base: exported.receipt.base,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const files = [...disk], original = absJson(nativeState());
    const validated: any = await tools.execute('abs_validate', request, source);
    expect(validated.ok).withContext(JSON.stringify(validated)).toBeTrue();
    expect(validated.receipt.retiredModels).toEqual(['old-sensor']);
    expect(validated.receipt.preparedModels[0].name).toBe('sensor');
    expect(validated.receipt.preparedModels[0].id).not.toBe('old-sensor');
    expect([...disk]).toEqual(files); expect(absJson(nativeState())).toBe(original);
    for (const retired of [undefined, ['forged']]) {
      const validation = { ...validated.receipt, retiredModels: retired };
      if (retired === undefined) delete validation.retiredModels;
      const failed: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation }, source);
      expect(failed.code).withContext(JSON.stringify(failed)).toBe('ABS_MODEL_DECLARATION_CHANGED');
      expect([...disk]).toEqual(files); expect(absJson(nativeState())).toBe(original);
    }
    const applied: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validated.receipt }, source);
    expect(applied.ok).withContext(JSON.stringify(applied)).toBeTrue();
    expect(applied.receipt.retiredModels).toEqual(['old-sensor']);
    const saved = JSON.parse(disk.get('project.abi')!);
    expect(saved.sharedModel.variables).toEqual([jasmine.objectContaining({ id: validated.receipt.preparedModels[0].id, name: 'sensor', type: 'Sensor' })]);
    editor.restoreProjectWorkspaceSnapshot(saved);
    expect(editor.workspace.getAllVariables().map(model => model.getId())).toEqual([validated.receipt.preparedModels[0].id]);
  });

  for (const draft of [false, true]) it(`does not mistake load normalization for an external disk edit; draft=${draft}`, async () => {
    const saved = structuredClone(editor.captureProjectSnapshot().document);
    delete saved.sharedModel;
    disk.set('project.abi', absJson(saved));
    const tools = new AbsGenerationToolsService(service);
    const exported: any = await tools.execute('abs_projection', { version: 2, requestId: crypto.randomUUID(),
      expectedAbiHash: await hashAbsText(disk.get('project.abi')!) });
    expect(exported.ok).withContext(JSON.stringify(exported)).toBeTrue();
    editor.prepareProjectCode.calls.reset();
    if (draft) disk.set('project.abs', exported.abs + '\n# unfinished intent');
    const files = [...disk], state = absJson(nativeState());
    const result = await inspect(tools);
    expect(result.ok).toBeTrue();
    expect(result.diagnostics.workspace).toEqual({ changedFromBaseline: false, savedChangedFromBaseline: false, matchesSaved: true });
    expect(result.diagnostics.issues).toEqual(draft ? ['ABS_SOURCE_CONFLICT'] : []);
    if (draft) expect(result.diagnostics.draft.canValidate).toBeTrue();
    else expect(result.diagnostics.status).toBe('ready');
    expect([...disk]).toEqual(files); expect(absJson(nativeState())).toBe(state);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  it('inspects a damaged map without acquiring a writer lock or running the repair', async () => {
    await baseline();
    const tools = new AbsGenerationToolsService(service);
    disk.set('project.abs.map.json', '{broken sidecar');
    const before = [...disk];
    const lock = spyOn(port, 'withLock').and.rejectWith(Object.assign(new Error('new writer owns the lock'), { code: 'PROJECT_FILE_BUSY' }));
    const result = await inspect(tools);
    expect(result.ok).toBeTrue();
    expect(result.diagnostics.issues).toContain('ABS_MAP_INVALID');
    expect(lock).not.toHaveBeenCalled();
    expect([...disk]).toEqual(before);
  });

  it('does not mistake ABI JSON formatting for an external program edit', async () => {
    const { tools } = await wireBase();
    disk.set('project.abi', JSON.stringify(JSON.parse(disk.get('project.abi')!), null, 2));
    const files = [...disk], result = await inspect(tools);
    expect(result.diagnostics.status).toBe('ready');
    expect(result.diagnostics.workspace.savedChangedFromBaseline).toBeFalse();
    expect([...disk]).toEqual(files);
  });

  for (const canvasChanged of [false, true]) it(`diagnoses external disk edits without guessing authority; canvasChanged=${canvasChanged}`, async () => {
    const { tools } = await wireBase();
    const saved = JSON.parse(disk.get('project.abi')!);
    saved.pages[0].content.blocks.blocks[0].fields.TEXT = 'external edit';
    disk.set('project.abi', absJson(saved));
    if (canvasChanged) roots().setFieldValue('unsaved canvas edit', 'TEXT');
    const files = [...disk], state = absJson(nativeState());
    const result = await inspect(tools);
    expect(result.ok).toBeTrue();
    expect(result.diagnostics.workspace).toEqual({ changedFromBaseline: canvasChanged, savedChangedFromBaseline: true, matchesSaved: false });
    expect(result.diagnostics.issues).toContain('ABS_DUAL_EDIT_CONFLICT');
    expect(result.diagnostics.refresh).toBeUndefined();
    expect([...disk]).toEqual(files); expect(absJson(nativeState())).toBe(state);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  for (const synchronize of [false, true]) it(`exports a changed canvas with input and output receipts; turn synchronization=${synchronize}`, async () => {
    const { tools, exported, request, source } = await wireBase();
    roots().setFieldValue('manual user change', 'TEXT');
    const diagnosis = await inspect(tools);
    expect(diagnosis.diagnostics.status).toBe('blocked');
    expect(diagnosis.diagnostics.issues).toContain('ABS_BASELINE_STALE');
    const oldHash = await hashAbsText(disk.get('project.abi')!);
    const result = await prepareTurn(tools, { synchronize });
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(result.receipt.synchronized === true).toBe(synchronize); expect(result.receipt.inputAbiHash).toBe(oldHash);
    expect(result.publication.abiSaved).toBeTrue(); expect(result.requiresReload).toBeFalse();
    expect(result.receipt.base.abiHash).toBe(await hashAbsText(disk.get('project.abi')!));
    expect(result.receipt.base.generation).not.toBe(exported.receipt.base.generation);
    expect(result.abs).toContain('manual user change');
    expect(roots().isDeletable()).toBeFalse();
    expect(project.publishPreparedSaveOutputs).toHaveBeenCalledTimes(1);
    expect((await tools.execute('abs_validate', request, source) as any).code).toBe('ABS_BASELINE_STALE');
    const candidate = result.abs.replace('manual user change', 'manual user change plus requested fix');
    const validation: any = await tools.execute('abs_validate', { version: 2, requestId: crypto.randomUUID(),
      base: result.receipt.base, candidate: { hash: await hashAbsText(candidate), bytes: new TextEncoder().encode(candidate).byteLength } }, candidate);
    expect(validation.ok).withContext(JSON.stringify(validation)).toBeTrue();
    const before = [...disk], next = await prepareTurn(tools);
    expect(next.reused).toBeTrue(); expect([...disk]).toEqual(before);
    expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1);
  });

  it('reproduces 67 old blocks becoming 3 empty protected roots without a recovery prerequisite', async () => {
    editor.workspace.clear();
    declare({ type: 'abs_turn_root', message0: 'root %1', args0: [{ type: 'input_statement', name: 'BODY' }] });
    declare({ type: 'abs_turn_statement', message0: 'run', previousStatement: null, nextStatement: null });
    let chain: any;
    for (let n = 0; n < 64; n++) chain = { type: 'abs_turn_statement', id: `statement-${n}`, ...(chain ? { next: { block: chain } } : {}) };
    const empty = [0, 1, 2].map(n => ({ type: 'abs_turn_root', id: `root-${n}`, deletable: false }));
    Blockly.serialization.workspaces.load({ blocks: { blocks: empty.map((root, n) => n ? root : { ...root, inputs: { BODY: { block: chain } } }) } }, editor.workspace);
    expect(editor.workspace.getAllBlocks(false).length).toBe(67);
    const { tools } = await wireBase();
    Blockly.serialization.workspaces.load({ blocks: { blocks: empty } }, editor.workspace);
    const diagnosis = await inspect(tools);
    expect(diagnosis.diagnostics.issues).toContain('ABS_RUNTIME_CONTRACT_STALE');
    const result = await prepareTurn(tools);
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(result.abs.match(/abs_turn_root\(/g)?.length).toBe(3);
    expect(result.abs).not.toContain('abs_turn_statement');
    const saved = composeBlocklyPage(JSON.parse(disk.get('project.abi')!), 'main');
    expect(saved.blocks.blocks.length).toBe(3);
    expect(saved.blocks.blocks.every(block => block.deletable === false)).toBeTrue();
    expect((await inspect(tools)).diagnostics.status).toBe('ready');
  });

  it('reuses unchanged or viewport-only snapshots without regenerating user-visible C++', async () => {
    const { tools, exported } = await wireBase();
    editor.setViewState({ scale: 0.5, scrollX: 20, scrollY: 30 });
    const before = [...disk], result = await prepareTurn(tools);
    expect(result.ok).toBeTrue(); expect(result.reused).toBeTrue();
    expect(result.receipt.base).toEqual(exported.receipt.base); expect([...disk]).toEqual(before);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
  });

  it('allows viewport settling after turn synchronization prepares code', async () => {
    const { tools } = await wireBase(); roots().setFieldValue('manual change', 'TEXT');
    const prepare = project.prepareSave.bind(project);
    let count = 0;
    spyOn(project, 'prepareSave').and.callFake(async (...args) => {
      if (++count === 2) editor.setViewState({ scale: 0.5, scrollX: 20, scrollY: 30 });
      return prepare(...args);
    });
    const result = await prepareTurn(tools);
    expect(count).toBe(2); expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(result.publication.abiSaved).toBeTrue(); expect(result.abs).toContain('manual change');
    expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1);
    expect(editor.publishAbsContext.calls.mostRecent().args[1]).toBe(editor.captureProjectSnapshot().revision);
    expect(gate.blocked).toBeFalse(); expect(await service.inspectRecovery()).toBeNull();
  });

  it('refreshes changed runtime contracts without treating a clean projection as a stale draft', async () => {
    const { tools, exported } = await wireBase(), abi = disk.get('project.abi');
    (editor.workspace.getBlockById('child').getField('NUM') as Blockly.FieldNumber).setMax(10);
    expect((await inspect(tools)).diagnostics.issues).toContain('ABS_RUNTIME_CONTRACT_STALE');
    const result = await prepareTurn(tools);
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(result.receipt.base.generation).not.toBe(exported.receipt.base.generation);
    expect(disk.get('project.abi')).toBe(abi); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    expect((await inspect(tools)).diagnostics.status).toBe('ready');
  });

  it('accepts an already saved manual change when saved ABI and current canvas agree', async () => {
    const { tools } = await wireBase(); roots().setFieldValue('manually saved change', 'TEXT');
    disk.set('project.abi', absJson(editor.captureProjectSnapshot().document));
    const abi = disk.get('project.abi'), result = await prepareTurn(tools);
    expect(result.ok).toBeTrue(); expect(result.abs).toContain('manually saved change');
    expect(result.publication.abiSaved).toBeTrue(); expect(JSON.parse(disk.get('project.abi')!)).toEqual(JSON.parse(abi!));
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  for (const conflict of ['draft', 'external-abi']) it(`preserves genuine ${conflict} conflicts before turn save`, async () => {
    const { tools } = await wireBase();
    roots().setFieldValue('manual change', 'TEXT');
    if (conflict === 'draft') disk.set('project.abs', disk.get('project.abs')! + '\n# unfinished intent');
    if (conflict === 'external-abi') disk.set('project.abi', '{"external":true}');
    const before = [...disk], result = await prepareTurn(tools);
    expect(result.ok).toBeFalse();
    expect(result.code).toBe({ draft: 'ABS_SOURCE_CONFLICT', map: 'ABS_MAP_INVALID', scope: 'ABS_SCOPE_INVALID', 'external-abi': 'ABS_DUAL_EDIT_CONFLICT' }[conflict]);
    expect([...disk]).toEqual(before); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  for (const metadata of ['map', 'location']) it(`automatically repairs ${metadata} metadata before saving a trusted current view`, async () => {
    const { tools } = await wireBase(); roots().setFieldValue('manual change', 'TEXT');
    if (metadata === 'map') disk.set('project.abs.map.json', 'damaged');
    else project.currentProjectPath = 'D:/other-project';
    const result = await prepareTurn(tools);
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(result.abs).toContain('manual change');
    expect(JSON.parse(disk.get('project.abi')!).pages[0].content.blocks.blocks[0].fields.TEXT).toBe('manual change');
    expect([...disk.keys()].some(key => key.startsWith(metadata === 'map' ? 'recoveries/map-' : 'recoveries/baseline-'))).toBeTrue();
  });

  it('initializes absent mirrors from current canvas without legacy replacement authority', async () => {
    disk.set('project.abi', absJson(editor.captureProjectSnapshot().document));
    roots().setFieldValue('first turn canvas', 'TEXT');
    const result = await prepareTurn(new AbsGenerationToolsService(service));
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue(); expect(result.abs).toContain('first turn canvas');
  });

  it('keeps concurrent disk edits instead of saving over them during turn preparation', async () => {
    const { tools } = await wireBase(), original = disk.get('project.abs');
    roots().setFieldValue('canvas edit', 'TEXT');
    editor.prepareProjectCode.and.callFake(async () => { disk.set('project.abi', '{"external":true}'); return null; });
    const result = await prepareTurn(tools);
    expect(result.ok).toBeFalse(); expect(disk.get('project.abi')).toBe('{"external":true}');
    expect(disk.get('project.abs')).toBe(original); expect(disk.has('prepared.json')).toBeFalse();
  });

  it('captures legitimate synchronous generator model changes before sealing the saved revision', async () => {
    const { tools } = await wireBase(); roots().setFieldValue('manual change', 'TEXT');
    editor.prepareProjectCode.and.callFake(async (assertCurrent, lease) => {
      assertCurrent(); editor.mutateOtherPage(); assertCurrent();
      return { revision: editor.captureProjectSnapshot(lease).revision, code: null, artifacts: null, blockCodeMapText: null,
        error: 'diagnostic retained without discarding editable blocks' };
    });
    const result = await prepareTurn(tools);
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(result.warnings[0]).toContain('diagnostic retained');
    expect(JSON.parse(disk.get('project.abi')!).pages[1].custom.preserved).toBeFalse();
  });

  it('keeps a partial turn publication recoverable and blocks a second preparation', async () => {
    const { tools } = await wireBase();
    roots().setFieldValue('manual change', 'TEXT'); failWrite = 'project.abs.map.json';
    const result = await prepareTurn(tools);
    expect(result.ok).toBeFalse(); expect(result.requiresReload).toBeTrue();
    expect(result.publication.abiSaved).toBeTrue(); expect(disk.has('prepared.json')).toBeTrue();
    const before = [...disk]; expect((await prepareTurn(tools)).ok).toBeFalse(); expect([...disk]).toEqual(before);
    failWrite = undefined;
    expect((await service.recoverGeneration())?.status).toBe('COMMITTED');
  });

  for (const extra of [{ initialize: true }, { publish: false }, { rebind: 'sha256:' + '0'.repeat(64) }, { synchronize: 'yes' }])
    it(`rejects ambiguous turn synchronization authority ${JSON.stringify(extra)}`, async () => {
      const { tools } = await wireBase(), before = [...disk];
      expect((await prepareTurn(tools, extra)).code).toBe('ABS_REQUEST_INVALID'); expect([...disk]).toEqual(before);
    });

  it('reuses a verified unchanged projection without publishing another baseline or saving ABI', async () => {
    const { tools, exported } = await wireBase(), files = [...disk];
    const result: any = await tools.execute('abs_projection', { version: 2, requestId: crypto.randomUUID(),
      expectedAbiHash: await hashAbsText(disk.get('project.abi')!), reuseCurrent: true });
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(result.reused).toBeTrue(); expect(result.receipt.base).toEqual(exported.receipt.base);
    expect([...disk]).toEqual(files); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  it('refreshes reuse requests after a workspace change and rejects drafts or stale ABI bytes', async () => {
    const { exported } = await wireBase();
    roots().setFieldValue('canvas edit', 'TEXT');
    disk.set('project.abi', absJson(editor.captureProjectSnapshot().document));
    const next = await service.exportGeneration({ reuseCurrent: true });
    expect(next.reused).not.toBeTrue(); expect(next.evidence!.binding.generation).not.toBe(exported.receipt.base.generation);
    expect(next.abs).toContain('canvas edit');
    disk.set('project.abs', next.abs! + '\n# unapplied draft');
    const files = [...disk];
    await expectAsync(service.exportGeneration({ reuseCurrent: true }))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_SOURCE_CONFLICT' }));
    await expectAsync(service.exportGeneration({ reuseCurrent: true, expectedAbiHash: exported.receipt.base.abiHash }))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_BASELINE_STALE' }));
    expect([...disk]).toEqual(files);
  });

  it('wraps a whole rendered statement sequence in one candidate and retains IDs after native save/reopen', async () => {
    renderWorkspace();
    const definitions = [
      { type: 'abs_move_root', message0: '%1', args0: [{ type: 'input_statement', name: 'BODY' }] },
      { type: 'abs_move_step', message0: '%1 %2', args0: [{ type: 'field_input', name: 'NAME', text: '' },
        { type: 'input_value', name: 'VALUE' }], previousStatement: null, nextStatement: null },
      { type: 'abs_move_if', message0: '%1 %2', args0: [{ type: 'input_value', name: 'IF0' },
        { type: 'input_statement', name: 'DO0' }], previousStatement: null, nextStatement: null },
      { type: 'abs_move_number', message0: '%1', args0: [{ type: 'field_number', name: 'NUM', value: 0 }], output: 'Number' },
    ];
    definitions.forEach(declare);
    const owner = editor.workspace.newBlock('abs_move_root', 'move-root'); owner.setDeletable(false);
    let connection = owner.getInput('BODY').connection;
    for (const name of ['sample', 'draw', 'delay']) {
      const block = editor.workspace.newBlock('abs_move_step', name); block.setFieldValue(name, 'NAME'); block.data = name + ':metadata';
      const number = editor.workspace.newBlock('abs_move_number', name + '-value'); number.setFieldValue(name === 'delay' ? 2000 : 0, 'NUM');
      block.getInput('VALUE').connection.connect(number.outputConnection);
      connection.connect(block.previousConnection); connection = block.nextConnection;
    }
    const base = await wireBase(), start = base.exported.abs.indexOf('abs_move_root(');
    expect(start).toBeGreaterThan(-1);
    const source = base.exported.abs.slice(0, start) + 'abs_move_root()\n    abs_move_if(abs_move_number(2000))\n'
      + '        abs_move_step("sample", abs_move_number(0))\n        abs_move_step("draw", abs_move_number(0))\n'
      + 'abs_move_number(0)\n';
    const request = { ...base.request, candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength },
      sourceEdits: [[{ start, end: base.exported.abs.length, text: source.slice(start) }]] };
    const files = [...disk], before = nativeState();
    const validation: any = await base.tools.execute('abs_validate', request, source);
    expect(validation.ok).withContext(JSON.stringify(validation)).toBeTrue();
    expect([...disk]).toEqual(files); expect(nativeState()).toEqual(before);
    const result: any = await base.tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validation.receipt }, source);
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    editor.restoreProjectWorkspaceSnapshot(JSON.parse(disk.get('project.abi')!));
    for (const name of ['sample', 'draw']) {
      const block = editor.workspace.getBlockById(name);
      expect(block.data).toBe(name + ':metadata'); expect(block.getInputTargetBlock('VALUE').id).toBe(name + '-value');
    }
    expect(editor.workspace.getBlockById('delay')).toBeNull();
    expect(editor.workspace.getBlockById('delay-value').getParent().type).toBe('abs_move_if');
    expect(editor.workspace.getBlockById('move-root').isDeletable()).toBeFalse();
    expect(roots().isDeletable()).toBeFalse();
  });

  it('production wire validates without publishing and applies through the one generation save', async () => {
    const { tools, source, request } = await wireBase(); const original = [...disk];
    const validated: any = await tools.execute('abs_validate', { ...request, abs: source }, source);
    expect(validated.ok).toBeTrue(); expect(validated.receipt.abs).toBeUndefined(); expect([...disk]).toEqual(original);
    expect(roots().getFieldValue('TEXT')).toBe('before'); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    const applied: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validated.receipt }, source);
    expect(applied.ok).withContext(JSON.stringify(applied)).toBeTrue(); expect(applied.receipt.validation.scope).toBe('complete-generation');
    expect(applied.receipt.output.binding.abiHash).toBe(await hashAbsText(disk.get('project.abi')!));
    expect(applied.receipt.output.binding.mapHash).toBe(await hashAbsText(disk.get('project.abs.map.json')!));
    expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1); expect(project.publishPreparedSaveOutputs).toHaveBeenCalledTimes(1);
    expect(roots().id).toBe('protected'); expect(roots().isDeletable()).toBeFalse();
  });

  it('production wire applies repeated same-type edits as one identity-preserving batch', async () => {
    declare({ type: 'abs_batch_text', message0: '%1', args0: [{ type: 'field_input', name: 'TEXT', text: '' }], output: null });
    for (const [id, value] of [['batch-a', 'first'], ['batch-b', 'second']]) {
      const block = editor.workspace.newBlock('abs_batch_text', id);
      block.setFieldValue(value, 'TEXT'); block.data = id + ':metadata';
    }
    const base = await wireBase(), original = base.exported.abs as string;
    const edits = ['first', 'second'].map(value => {
      const start = original.indexOf(JSON.stringify(value));
      return { start, end: start + JSON.stringify(value).length, text: JSON.stringify(value + ' changed') };
    }).sort((a, b) => a.start - b.start);
    const source = [...edits].reverse().reduce((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), original);
    const request = { ...base.request, sourceEdits: [edits], candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const before = nativeState(), files = [...disk];
    const validation: any = await base.tools.execute('abs_validate', request, source);
    expect(validation.ok).withContext(JSON.stringify(validation)).toBeTrue();
    expect(nativeState()).toEqual(before); expect([...disk]).toEqual(files);
    const applied: any = await base.tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validation.receipt }, source);
    expect(applied.ok).withContext(JSON.stringify(applied)).toBeTrue();
    expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1);
    for (const [id, value] of [['batch-a', 'first'], ['batch-b', 'second']]) {
      const block = editor.workspace.getBlockById(id);
      expect(block.getFieldValue('TEXT')).toBe(value + ' changed'); expect(block.data).toBe(id + ':metadata');
    }
    expect(roots().isDeletable()).toBeFalse();
    const saved = nativeState(); editor.restoreProjectWorkspaceSnapshot(JSON.parse(disk.get('project.abi')!));
    expect(nativeState()).toEqual(saved);
  });

  it('creates and reshapes common branch mutators through validate/apply, preserving generation and protected roots', async () => {
    declare({ type: 'abs_dynamic_number', message0: '%1', args0: [{ type: 'field_number', name: 'NUM', value: 0 }], output: 'Number' });
    declare({ type: 'abs_dynamic_if', message0: '%1 %2', args0: [{ type: 'input_value', name: 'IF0' },
      { type: 'input_statement', name: 'DO0' }], mutator: 'controls_if_mutator', previousStatement: null, nextStatement: null });
    const run = async (base: Awaited<ReturnType<typeof wireBase>>, candidate: string) => {
      const before = nativeState(), files = [...disk];
      const binding = { ...base.request, candidate: { hash: await hashAbsText(candidate), bytes: new TextEncoder().encode(candidate).byteLength } };
      const validation: any = await base.tools.execute('abs_validate', binding, candidate);
      expect(validation.ok).withContext(JSON.stringify(validation)).toBeTrue();
      expect(nativeState()).toEqual(before); expect([...disk]).toEqual(files);
      const result: any = await base.tools.execute('abs_apply', { version: 2, requestId: base.request.requestId, validation: validation.receipt }, candidate);
      expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    };
    const first = await wireBase();
    await run(first, first.source + '\nabs_dynamic_if(abs_dynamic_number(1), abs_dynamic_number(2)) @extra:{"elseIfCount":1,"hasElse":true}');
    const id = editor.workspace.getBlocksByType('abs_dynamic_if')[0].id;
    const second = await wireBase();
    await run(second, second.source.replace('"elseIfCount":1', '"elseIfCount":2'));
    expect(editor.workspace.getBlockById(id).getInput('IF2')).toBeTruthy();
    expect(roots().id).toBe('protected'); expect(roots().isDeletable()).toBeFalse();
    const committed = await new AbsBaselineStore(port, scope).loadCommitted();
    expect(committed!.abs).toBe(disk.get('project.abs'));
    expect((committed!.document as any).pages[1].custom).toEqual({ preserved: true });
  });

  it('prepares and commits bundled procedure parameters through the normal generation transaction', async () => {
    renderWorkspace();
    const { tools, source, request } = await wireBase();
    const candidate = source + '\nprocedures_defnoreturn(NAME="work") @extra:{"params":[{"name":"amount"}]}\nprocedures_callnoreturn() @extra:{"name":"work","params":["amount"]}';
    const binding = { ...request, createVariables: [{ name: 'amount' }], candidate: { hash: await hashAbsText(candidate), bytes: new TextEncoder().encode(candidate).byteLength } };
    const before = nativeState(), files = [...disk];
    const validation: any = await tools.execute('abs_validate', binding, candidate);
    expect(validation.ok).withContext(JSON.stringify(validation)).toBeTrue();
    expect(nativeState()).toEqual(before); expect([...disk]).toEqual(files);
    const result: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validation.receipt, chunk: true }, candidate);
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(editor.workspace.getAllVariables().map(model => model.name)).toEqual(['amount']);
    expect(editor.workspace.getAllBlocks(false).filter(block => block.type.startsWith('procedures_')).length).toBe(2);
    expect(roots().isDeletable()).toBeFalse(); expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1);
  });

  it('rolls back prepared procedure blocks and models when a generator introduces an extra model', async () => {
    const { tools, source, request } = await wireBase();
    const candidate = source + '\nprocedures_defnoreturn(NAME="work")';
    const binding = { ...request, candidate: { hash: await hashAbsText(candidate), bytes: new TextEncoder().encode(candidate).byteLength } };
    const validation: any = await tools.execute('abs_validate', binding, candidate);
    expect(validation.ok).toBeTrue(); const before = nativeState(), files = [...disk];
    editor.prepareProjectCode.and.callFake(async () => { editor.workspace.createVariable('unexpected'); return null; });
    const result: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validation.receipt }, candidate);
    expect(result.ok).toBeFalse(); expect(nativeState()).toEqual(before); expectProgramFilesUnchanged(files);
    expect(editor.restoreProjectWorkspaceSnapshot).toHaveBeenCalledTimes(1);
  });

  for (const chunk of [false, true]) it(`creates owned parameter models and resolves real variable fields atomically (chunk=${chunk})`, async () => {
    if (chunk) renderWorkspace();
    declare({ type: 'abs_native_get', message0: '%1', args0: [{ type: 'field_variable', name: 'VAR', variable: 'default' }],
      extensions: ['contextMenu_variableSetterGetter'], output: null });
    const { tools, request, source } = await wireBase();
    const candidate = source + '\nprocedures_defnoreturn(NAME="work") @extra:{"params":[{"name":"counter"}]}\nabs_native_get(VAR="counter")';
    const creation = { ...request, candidate: { hash: await hashAbsText(candidate), bytes: new TextEncoder().encode(candidate).byteLength },
      createVariables: [{ name: 'counter' }] };
    const original = [...disk];
    const validated: any = await tools.execute('abs_validate', creation, candidate);
    expect(validated.ok).withContext(JSON.stringify(validated)).toBeTrue();
    expect(editor.workspace.getAllVariables()).toEqual([]); expect([...disk]).toEqual(original);
    // Same-name generator registration must reuse the prepared model, not manufacture an extra model.
    editor.prepareProjectCode.and.callFake(async () => { editor.workspace.createVariable('counter', ''); return null; });
    const applied: any = await tools.execute('abs_apply', { version: 2, requestId: creation.requestId, validation: validated.receipt, chunk }, candidate);
    expect(applied.ok).withContext(JSON.stringify(applied)).toBeTrue();
    const model = editor.workspace.getVariable('counter', '');
    expect(model.getId()).toBe(`abs-variable:${request.requestId}:0`);
    expect(editor.workspace.getBlocksByType('abs_native_get')[0].getFieldValue('VAR')).toBe(model.getId());
    expect(editor.workspace.getAllVariables().length).toBe(1);
    const committed = await new AbsBaselineStore(port, scope).loadCommitted();
    expect(committed!.workspace['variables']).toEqual(nativeState()['variables']);
    expect(JSON.parse(disk.get('project.abi')!).sharedModel.variables).toEqual(nativeState()['variables']);
    expect(disk.get('project.abs')).not.toContain('@var'); expect(roots().isDeletable()).toBeFalse();
    editor.switchPage('other'); editor.switchPage('main');
    expect(editor.workspace.getVariable('counter').getId()).toBe(model.getId());
    const next = await wireBase();
    const duplicate: any = await next.tools.execute('abs_validate', { ...next.request, createVariables: [{ name: 'COUNTER', type: 'Number' }] }, next.source);
    expect(duplicate.code).toBe('ABS_MODEL_INTENT_UNOWNED');
  });

  it('rolls back both new models and blocks when the generator introduces unprepared state', async () => {
    const base = await wireBase(), { tools, request } = base; const original = nativeState(); const mirrors = [...disk];
    const source = base.source + '\nprocedures_defnoreturn(NAME="work") @extra:{"params":[{"name":"counter"}]}';
    const validated: any = await tools.execute('abs_validate', { ...request,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength }, createVariables: [{ name: 'counter' }] }, source);
    expect(validated.ok).toBeTrue();
    editor.prepareProjectCode.and.callFake(async () => { editor.workspace.createVariable('unprepared'); return null; });
    const applied: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validated.receipt }, source);
    expect(applied.ok).toBeFalse(); expect(nativeState()).toEqual(original); expectProgramFilesUnchanged(mirrors);
    expect(editor.restoreProjectWorkspaceSnapshot).toHaveBeenCalledTimes(1);
  });

  it('uses definition-order syntax through production validate/apply/export and preserves IDs on the second edit', async () => {
    declare({ type: 'abs_tx_order', message0: '%1 %2 %3', args0: [
      { type: 'field_input', name: 'NAME', text: 'counter' }, { type: 'input_value', name: 'VALUE' },
      { type: 'field_dropdown', name: 'TYPE', options: [['int', 'int']] },
    ], previousStatement: null, nextStatement: null });
    declare({ type: 'abs_tx_number', message0: '%1', args0: [{ type: 'field_number', name: 'NUM', value: 0 }], output: 'Number' });
    const { tools, request, source } = await wireBase();
    const text = source + '\nabs_tx_order("counter", abs_tx_number(7), int)';
    const input = { ...request, candidate: { hash: await hashAbsText(text), bytes: new TextEncoder().encode(text).length } };
    const validated: any = await tools.execute('abs_validate', input, text);
    expect(validated.ok).withContext(JSON.stringify(validated)).toBeTrue();
    const applied: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validated.receipt }, text);
    expect(applied.ok).withContext(JSON.stringify(applied)).toBeTrue();
    const parent = editor.workspace.getBlocksByType('abs_tx_order', false)[0];
    const number = parent.getInputTargetBlock('VALUE');
    const ids = [parent.id, number.id];
    expect(parent.getFieldValue('TYPE')).toBe('int'); expect(number.getFieldValue('NUM')).toBe(7);
    const next = await baseline();
    expect(next.source).toContain('abs_tx_order("counter", abs_tx_number(7), int)');
    expect((await service.applyGeneration(next.source.replace('abs_tx_number(7)', 'abs_tx_number(9)'), next.generation)).publication.status).toBe('COMMITTED');
    expect(editor.workspace.getBlockById(ids[0]).getInputTargetBlock('VALUE').id).toBe(ids[1]);
    expect(editor.workspace.getBlockById(ids[1]).getFieldValue('NUM')).toBe(9);
    expect(roots().isDeletable()).toBeFalse();
    expect((await new AbsBaselineStore(port, scope).loadCommitted())!.map.nodes.some(node => node.blockId === ids[1])).toBeTrue();
  });

  it('rejects malformed model intents before preparing or publishing anything', async () => {
    const { tools, request, source } = await wireBase(); const original = [...disk];
    for (const createVariables of [[], [{ name: 'counter', id: 'supplied' }], [{ name: 'counter' }, { name: 'COUNTER' }]]) {
      expect((await tools.execute('abs_validate', { ...request, createVariables }, source)).ok).toBeFalse();
    }
    expect([...disk]).toEqual(original); expect(editor.workspace.getAllVariables()).toEqual([]);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  it('requires the exact prepared model IDs before apply and never trusts an intent echo alone', async () => {
    const base = await wireBase(), { tools, request } = base; const mirrors = [...disk];
    const source = base.source + '\nprocedures_defnoreturn(NAME="work") @extra:{"params":[{"name":"counter"}]}';
    const validated: any = await tools.execute('abs_validate', { ...request,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength }, createVariables: [{ name: 'counter' }] }, source);
    expect(validated.ok).toBeTrue();
    expect(validated.receipt.preparedVariables).toEqual([{ id: `abs-variable:${request.requestId}:0`, name: 'counter', type: '' }]);
    for (const mutate of [receipt => delete receipt.preparedVariables, receipt => receipt.preparedVariables[0].id = 'changed',
      receipt => receipt.createVariables[0].name = 'changed']) {
      const receipt = structuredClone(validated.receipt); mutate(receipt);
      const result: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: receipt }, source);
      expect(result.code).toBe('ABS_REQUEST_INVALID');
    }
    expect([...disk]).toEqual(mirrors); expect(editor.workspace.getAllVariables()).toEqual([]);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  it('rejects legacy wire requests and stale export bytes without writing', async () => {
    const tools = new AbsGenerationToolsService(service);
    expect((await tools.execute('abs_projection', { version: 1, requestId: crypto.randomUUID() })).ok).toBeFalse();
    const result: any = await tools.execute('abs_projection', { version: 2, requestId: crypto.randomUUID(), expectedAbiHash: await hashAbsText('stale') });
    expect(result.code).toBe('ABS_BASELINE_STALE'); expect(disk.size).toBe(0);
  });

  it('requires explicit initialization and retains the exact old ABS recovery input', async () => {
    disk.set('project.abi', absJson(editor.captureProjectSnapshot().document)); disk.set('project.abs', 'old unversioned candidate');
    const tools = new AbsGenerationToolsService(service);
    const request = { version: 2, requestId: crypto.randomUUID(), expectedAbiHash: await hashAbsText(disk.get('project.abi')!) };
    expect((await tools.execute('abs_projection', request) as any).code).toBe('ABS_INITIALIZATION_REQUIRED');
    const initialized: any = await tools.execute('abs_projection', { ...request, initialize: true });
    expect(initialized.ok).toBeTrue();
    expect([...disk.entries()].filter(([key]) => key.startsWith('baselines/')).some(([, text]) => JSON.parse(text).inputAbs === 'old unversioned candidate')).toBeTrue();
  });

  it('custom readonly projection does not advance any generation or mirror', async () => {
    const { tools } = await wireBase(); const original = [...disk];
    const result: any = await tools.execute('abs_projection', { version: 2, requestId: crypto.randomUUID(), expectedAbiHash: await hashAbsText(disk.get('project.abi')!), publish: false });
    expect(result.ok).toBeTrue(); expect(result.receipt.persisted).toBeFalse(); expect([...disk]).toEqual(original);
  });

  it('invalid or changed candidate bindings fail before touching blocks', async () => {
    const { tools, request, source } = await wireBase(); const original = [...disk];
    for (const change of [r => r.base.generation = 'stale', r => r.base.mapHash = 'sha256:' + '0'.repeat(64), r => r.base.scope.pageId = 'other', r => r.candidate.bytes++]) {
      const changed = structuredClone(request); change(changed);
      expect((await tools.execute('abs_validate', changed, source)).ok).toBeFalse();
    }
    expect([...disk]).toEqual(original); expect(roots().getFieldValue('TEXT')).toBe('before');
  });

  for (const timing of ['before-validation', 'after-validation', 'after-eviction']) {
    it(`preserves a concurrent ABS draft ${timing}`, async () => {
      const { tools, request, source, exported } = await wireBase();
      let validation: any;
      if (timing !== 'before-validation') {
        validation = await tools.execute('abs_validate', request, source);
        expect(validation.ok).toBeTrue();
        if (timing === 'after-eviction') {
          const another = source.replace('wire edit', 'another candidate');
          const other: any = await tools.execute('abs_validate', { ...request, requestId: crypto.randomUUID(),
            candidate: { hash: await hashAbsText(another), bytes: new TextEncoder().encode(another).byteLength } }, another);
          expect(other.ok).toBeTrue();
        }
      }
      const draft = exported.abs.replace('TEXT="before"', 'TEXT="user draft"');
      disk.set('project.abs', draft);
      const files = [...disk], canvas = nativeState();
      if (timing === 'before-validation') {
        validation = await tools.execute('abs_validate', request, source);
        expect(validation.ok).toBeTrue(); // Read-only diagnostics remain available.
        expect([...disk]).toEqual(files);
      }
      const result: any = await tools.execute('abs_apply', {
        version: 2, requestId: request.requestId, validation: validation.receipt,
      }, source);
      expect(result.ok).withContext(JSON.stringify(result)).toBeFalse();
      expect(['ABS_SOURCE_CONFLICT', 'ABS_DISK_CONFLICT']).toContain(result.code);
      expect([...disk]).toEqual(files); expect(nativeState()).toEqual(canvas);
      expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    });
  }

  it('an edit after validation cannot be saved away by apply', async () => {
    await baseline();
    const tools = new AbsGenerationToolsService(service);
    const capture = await service.captureWorkingCandidate();
    const source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
    const workingCandidate = await retainWorkingCandidate(capture, source);
    const request = { version: 2, requestId: crypto.randomUUID(), workingCandidate, abs: source,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
    const validated: any = await tools.execute('abs_validate', request, source);
    expect(validated.ok).withContext(JSON.stringify(validated)).toBeTrue();
    const saved = disk.get('project.abi');
    editor.prepareProjectCode.calls.reset();
    roots().setFieldValue('user edit after validation', 'TEXT');
    // The live bridge adds its checked library fingerprint to the preparation receipt.
    const validation = { ...validated.receipt, libraryRuntimeFingerprint: 'a'.repeat(64) };
    const result: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, abs: source, validation }, source);
    expect(result).toEqual(jasmine.objectContaining({
      ok: false, code: 'ABS_DOCUMENT_MERGE_CONFLICT',
      diagnostic: jasmine.objectContaining({ field: '/nodes/protected/value/fields/TEXT' }),
      application: { status: 'NOT_STARTED' }, publication: { status: 'NOT_COMMITTED' },
    }));
    expect(roots().getFieldValue('TEXT')).toBe('user edit after validation');
    expect(disk.get('project.abi')).toBe(saved);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  it('keeps one generation through viewport changes and atomically applies the complete candidate', async () => {
    const { tools, request, source } = await wireBase();
    editor.setViewState({ scale: 0.608742884389289, scrollX: 111.590044, scrollY: 22.41985 });
    const reused = await service.exportGeneration({ reuseCurrent: true });
    expect(reused.reused).toBeTrue(); expect(reused.evidence!.binding.generation).toBe(request.base.generation);
    const validated: any = await tools.execute('abs_validate', request, source);
    expect(validated.ok).withContext(JSON.stringify(validated)).toBeTrue();
    const view = { scale: 0.5004881397671546, scrollX: 122.726067, scrollY: 60.691987 };
    editor.setViewState(view);
    disk.set('project.abs', source);
    const diagnosis = await inspect(tools);
    expect(diagnosis.diagnostics.issues).toEqual(['ABS_SOURCE_CONFLICT']);
    expect(diagnosis.diagnostics.draft.canValidate).toBeTrue();
    const result: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validated.receipt }, source);
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(roots().getFieldValue('TEXT')).toBe('wire edit');
    expect(JSON.parse(disk.get('project.abi')!).pages[0].viewState).toEqual(view);
  });

  for (const phase of ['save', 'commit', 'outputs']) it(`allows viewport settling during ${phase} after applying blocks`, async () => {
    renderWorkspace();
    const base = await baseline();
    const view = { scale: 0.5, scrollX: 123, scrollY: 45 };
    const settleView = () => editor.setViewState(view);
    if (phase === 'save') {
      const prepare = project.prepareSave.bind(project);
      spyOn(project, 'prepareSave').and.callFake(async (...args) => {
        settleView(); return prepare(...args);
      });
    } else if (phase === 'commit') {
      const withLock = port.withLock;
      port.withLock = operation => withLock(async storage => {
        const result = await operation(storage);
        if (disk.has('project.abi')) settleView();
        return result;
      });
    } else (project.publishPreparedSaveOutputs as jasmine.Spy).and.callFake(async () => settleView());
    const result = await apply(base);
    expect(result.publication.status).toBe('COMMITTED');
    expect(result.requiresReload).toBeFalse(); expect(result.warnings).toEqual([]);
    expect(roots().getFieldValue('TEXT')).toBe('after');
    expect(editor.captureProjectSnapshot().document.pages[0].viewState).toEqual(view);
    expect(disk.get('project.abs')).toContain('TEXT="after"');
    expect(result.appliedRevision).toBe(editor.captureProjectSnapshot().revision);
    expect(editor.publishAbsContext.calls.mostRecent().args[1]).toBe(result.appliedRevision);
    const committed = (await new AbsBaselineStore(port, scope).loadCommitted())!;
    expect(committed.map.savedAbiHash).toBe(await hashAbsText(absJson(JSON.parse(disk.get('project.abi')!))));
    expect(await service.inspectRecovery()).toBeNull(); expect(gate.blocked).toBeFalse();
  });

  for (const chunk of [false, true]) it(`keeps native repaint bumps out of the applied save seal, chunk=${chunk}`, async () => {
    renderWorkspace();
    const stray = editor.workspace.newBlock('math_number');
    stray.initSvg(); stray.render(); stray.moveBy(400, 300);
    const strayId = stray.id, base = await baseline();
    const before = nativeState().blocks.blocks.find(block => block.id === strayId)!;
    const prepare = project.prepareSave.bind(project);
    spyOn(project, 'prepareSave').and.callFake(async (...args) => {
      // The native serializer re-enables tracking asynchronously; library UI
      // refreshes can then ask the native renderer to bump an existing root.
      await new Promise(resolve => setTimeout(resolve, 0));
      editor.workspace.getBlockById(strayId).outputConnection.bumpAwayFrom(roots().getInput('VALUE').connection);
      return prepare(...args);
    });
    const result = await apply(base, { chunk });
    expect(result.publication.status).toBe('COMMITTED');
    expect(result.warnings).toEqual([]);
    expect(nativeState().blocks.blocks.find(block => block.id === strayId)).toEqual(before);
    const saved = composeBlocklyPage(JSON.parse(disk.get('project.abi')!), 'main');
    expect(saved.blocks.blocks.find(block => block.id === strayId)).toEqual(before);
    expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
    expect(gate.blocked).toBeFalse();
    expect(await service.inspectRecovery()).toBeNull();
    // The fence must not leak into normal interactive editing.
    editor.workspace.getBlockById(strayId).outputConnection.bumpAwayFrom(roots().getInput('VALUE').connection);
    expect(nativeState().blocks.blocks.find(block => block.id === strayId)).not.toEqual(before);
  });

  for (const afterValidation of [false, true]) it(`accepts root moves without overwriting the current layout, afterValidation=${afterValidation}`, async () => {
    const { tools, request, source } = await wireBase();
    editor.assertWorkspaceSharedChange.and.callFake((document, candidate) => {
      const current = composeBlocklyPage(document, 'main').blocks.blocks.find(block => block.id === 'protected');
      const retained = candidate.blocks.blocks.find(block => block.id === 'protected');
      expect(retained.x).toBe(current.x); expect(retained.y).toBe(current.y);
    });
    if (!afterValidation) roots().moveBy(123, 45);
    const validation: any = await tools.execute('abs_validate', request, source);
    expect(validation.ok).withContext(JSON.stringify(validation)).toBeTrue();
    if (afterValidation) roots().moveBy(123, 45);
    const reused = await service.exportGeneration({ reuseCurrent: true });
    expect(reused.reused).toBeTrue(); expect(reused.evidence!.binding.generation).toBe(request.base.generation);
    const result: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validation.receipt }, source);
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(roots().getRelativeToSurfaceXY()).toEqual(new Blockly.utils.Coordinate(153, 105));
    expect(roots().getFieldValue('TEXT')).toBe('wire edit');
    const saved = composeBlocklyPage(JSON.parse(disk.get('project.abi')!), 'main');
    expect(saved.blocks.blocks[0].x).toBe(153); expect(saved.blocks.blocks[0].y).toBe(105);
    editor.restoreProjectWorkspaceSnapshot(JSON.parse(disk.get('project.abi')!));
    expect(roots().getRelativeToSurfaceXY()).toEqual(new Blockly.utils.Coordinate(153, 105));
    expect(roots().getFieldValue('TEXT')).toBe('wire edit');
  });

  it('does not classify a changed connection as a layout-only edit', async () => {
    const { tools, request, source } = await wireBase();
    const validated: any = await tools.execute('abs_validate', request, source);
    roots().getInput('VALUE').connection.disconnect();
    const result: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validated.receipt }, source);
    expect(result.code).toBe('ABS_REVISION_STALE');
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  it('does not invalidate a sealed program for a late layout-only move', async () => {
    renderWorkspace(); const base = await baseline();
    const prepare = project.prepareSave.bind(project);
    spyOn(project, 'prepareSave').and.callFake(async (...args) => {
      roots().moveBy(20, 30); return prepare(...args);
    });
    const result = await apply(base);
    expect(result.publication.status).toBe('COMMITTED');
    expect(roots().getFieldValue('TEXT')).toBe('after');
    expect(roots().getRelativeToSurfaceXY()).toEqual(new Blockly.utils.Coordinate(50, 90));
    expect(await service.inspectRecovery()).toBeNull();
  });

  for (const change of ['field', 'other-page', 'view-extension']) it(`rejects ${change} changes during applied save preparation`, async () => {
    const base = await baseline(), files = [...disk];
    const prepare = project.prepareSave.bind(project);
    spyOn(project, 'prepareSave').and.callFake(async (...args) => {
      if (change === 'field') roots().setFieldValue('unexpected callback edit', 'TEXT');
      else if (change === 'other-page') editor.mutateOtherPage();
      else editor.setViewState({ scale: 0.5, pluginState: 'unexpected callback edit' });
      return prepare(...args);
    });
    await expectAsync(apply(base)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_REVISION_STALE' }));
    expect(roots().getFieldValue('TEXT')).toBe('before'); expectProgramFilesUnchanged(files);
    expect(editor.restoreProjectWorkspaceSnapshot).toHaveBeenCalledTimes(1); expect(gate.blocked).toBeFalse();
    expect(Object.hasOwn(editor.workspace, 'newBlock')).toBeFalse();
    expect(Object.hasOwn(roots(), 'moveBy')).toBeFalse();
  });

  for (const failGeneration of [false, true]) it(`rebuilds repeated calls in one real SVG workspace transaction, failure=${failGeneration}`, async () => {
    renderWorkspace();
    declare({ type: 'abs_test_program', message0: '%1', args0: [{ type: 'input_statement', name: 'BODY' }] });
    declare({ type: 'abs_test_draw', message0: 'draw %1', args0: [{ type: 'input_value', name: 'X', check: 'Number' }],
      previousStatement: null, nextStatement: null });
    declare({ type: 'abs_test_number', message0: '%1', args0: [{ type: 'field_number', name: 'NUM', value: 0 }], output: 'Number' });
    const draw = (id, value, next?) => ({ type: 'abs_test_draw', id, inputs: {
      X: { block: { type: 'abs_test_number', id: id + '-x', fields: { NUM: value } } },
    }, ...(next ? { next: { block: next } } : {}) });
    Blockly.serialization.workspaces.load({ blocks: { blocks: [{ type: 'abs_test_program', id: 'protected',
      deletable: false, inputs: { BODY: { block: draw('one', 1, draw('two', 2)) } } }] } }, editor.workspace);
    const { tools, exported } = await wireBase();
    const source = '# ABS Schema: 2\nabs_test_program()\n'
      + [3, 4, 5].map(n => `    abs_test_draw(abs_test_number(${n}))`).join('\n');
    const request = { version: 2, requestId: crypto.randomUUID(), base: exported.receipt.base,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength },
      sourceEdits: [[{ start: 0, end: exported.abs.length, text: source }]] };
    const original = absJson(nativeState()), files = [...disk];
    const validation: any = await tools.execute('abs_validate', request, source);
    expect(validation.ok).withContext(JSON.stringify(validation)).toBeTrue();
    expect(absJson(nativeState())).toBe(original); expect([...disk]).toEqual(files);
    if (failGeneration) editor.prepareProjectCode.and.rejectWith(new Error('injected generation failure'));
    const result: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validation.receipt }, source);
    if (failGeneration) {
      expect(result.ok).toBeFalse(); expect(absJson(nativeState())).toBe(original); expectProgramFilesUnchanged(files);
    } else {
      expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
      expect(result.publication.status).toBe('COMMITTED');
      const values = () => editor.workspace.getBlocksByType('abs_test_draw', false)
        .map(block => Number(block.getInputTargetBlock('X').getFieldValue('NUM'))).sort();
      expect(values()).toEqual([3, 4, 5]); expect(roots().isDeletable()).toBeFalse();
      expect(editor.workspace.getBlockById('one')).toBeNull(); expect(editor.workspace.getBlockById('two')).toBeNull();
      const saved = JSON.parse(disk.get('project.abi')!);
      Blockly.serialization.workspaces.load(composeBlocklyPage(saved, 'main'), editor.workspace);
      expect(values()).toEqual([3, 4, 5]); expect(roots().isDeletable()).toBeFalse();
    }
  });

  it('clean disk inspection reports actual canvas changes instead of false ready', async () => {
    const { tools } = await wireBase();
    editor.setViewState({ scale: 0.5, scrollX: 20, scrollY: 30 });
    expect((await inspect(tools)).diagnostics.status).toBe('ready');
    roots().setFieldValue('real program edit', 'TEXT');
    const diagnosis = await inspect(tools);
    expect(diagnosis.diagnostics.issues).toContain('ABS_BASELINE_STALE');
    expect(diagnosis.diagnostics.status).toBe('blocked');
    expect(diagnosis.diagnostics.refresh).toBeUndefined();
  });

  it('recovery wire inspects and repairs disk without loading or generating blocks', async () => {
    const { tools, request, source } = await wireBase();
    const validated: any = await tools.execute('abs_validate', request, source); failWrite = 'project.abs';
    const applied: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validated.receipt }, source);
    expect(applied.ok).toBeFalse(); expect(applied.publication.status).toBe('MIRROR_PENDING');
    const base = { version: 2, requestId: crypto.randomUUID() };
    const abi = disk.get('project.abi'), current = absJson(nativeState());
    const inspected: any = await tools.execute('abs_recovery', { ...base, action: 'inspect' });
    expect(inspected.pending.abiSaved).toBeTrue(); expect(inspected.receipt.requestId).toBe(base.requestId);
    expect(inspected.requestId).toBeUndefined(); // Top-level requestId belongs to the enclosing IPC transport.
    expect((await tools.execute('abs_recovery', { ...base, action: 'abandon' })).ok).toBeFalse();
    failWrite = undefined;
    const recovered: any = await tools.execute('abs_recovery', { ...base, action: 'recover' });
    expect(recovered.ok).toBeTrue(); expect(recovered.requiresReload).toBeTrue(); expect(disk.get('project.abi')).toBe(abi);
    expect(absJson(nativeState())).toBe(current); expect(editor.prepareProjectCode).toHaveBeenCalledTimes(1); expect(gate.blocked).toBeTrue();
  });

  const inspect = (tools: AbsGenerationToolsService) => tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(), action: 'inspect' }) as Promise<any>;
  const refreshDraft = (tools: AbsGenerationToolsService, token: string) => tools.execute('abs_recovery', {
    version: 2, requestId: crypto.randomUUID(), action: 'refresh', token,
  }) as Promise<any>;

  it('validates an existing draft with a shrinking unused dropdown domain using current options', async () => {
    let options: [string, string][] = [['first', 'A'], ['unused', 'B']];
    Blockly.Blocks['abs_dynamic_domain'] = { init() {
      this.appendDummyInput().appendField(new Blockly.FieldDropdown(() => options), 'PORT');
    } };
    registeredTypes.push('abs_dynamic_domain');
    editor.workspace.newBlock('abs_dynamic_domain', 'port');
    const { tools, source, request } = await wireBase(); disk.set('project.abs', source);
    options = [['first', 'A'], ['new', 'C']];
    const before = [...disk], state = absJson(nativeState());
    (projectDataRuntime.flushPending as jasmine.Spy).calls.reset();
    const diagnosis = await inspect(tools);
    expect(diagnosis.diagnostics.runtime.status).toBe('compatible');
    expect(diagnosis.diagnostics.draft.canValidate).toBeTrue();
    expect(projectDataRuntime.flushPending).not.toHaveBeenCalled(); expect([...disk]).toEqual(before);
    expect((await tools.execute('abs_validate', request, source) as any).ok).toBeTrue();
    expect(absJson(nativeState())).toBe(state); expect([...disk]).toEqual(before);
    const removed = source.replace('PORT=A', 'PORT=B'); expect(removed).not.toBe(source);
    const invalid: any = await tools.execute('abs_validate', { ...request,
      candidate: { hash: await hashAbsText(removed), bytes: new TextEncoder().encode(removed).byteLength } }, removed);
    expect(invalid.ok).toBeFalse(); expect(invalid.code).toBe('ABS_FIELD_OPTION_INVALID');
    expect((await tools.execute('abs_apply', { version: 2, requestId: request.requestId,
      validation: (await tools.execute('abs_validate', request, source) as any).receipt }, source) as any).ok).toBeTrue();
    expect(editor.workspace.getBlockById('port').getFieldValue('PORT')).toBe('A');
  });

  it('explicitly archives the draft and commits the inspected live canvas after a user merge decision', async () => {
    const { tools, source } = await wireBase(); disk.set('project.abs', source);
    roots().setFieldValue('user 1337', 'TEXT');
    const draft = disk.get('project.abs'), inputAbi = disk.get('project.abi')!, state = absJson(nativeState());
    const before = [...disk], diagnosis = await inspect(tools);
    expect([...disk]).toEqual(before);
    expect(diagnosis.diagnostics.draft.canValidate).toBeFalse();
    expect(diagnosis.diagnostics.refresh?.savesCanvas).toBeTrue();
    const result = await refreshDraft(tools, diagnosis.diagnostics.refresh?.token);
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    if (!result.ok) return;
    expect(result.receipt.inputAbiHash).toBe(await hashAbsText(inputAbi));
    expect(result.publication.abiSaved).toBeTrue();
    expect(result.abs).toContain('TEXT="user 1337"');
    expect(absJson(nativeState())).toBe(state);
    const read: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(),
      action: 'read_draft', generation: result.draftArchive.generation });
    expect(read.draft.abs).toBe(draft);
    expect((await inspect(tools)).diagnostics.status).toBe('ready');
  });

  it('inspects and explicitly refreshes a draft with a durable readable archive and unchanged ABI/blocks', async () => {
    const { tools, source, exported } = await wireBase(); disk.set('project.abs', source + '\n# 中文😀\r\n');
    const draft = disk.get('project.abs')!, abi = disk.get('project.abi'), state = absJson(nativeState()), before = [...disk];
    const diagnosis = await inspect(tools);
    expect(diagnosis.diagnostics.draft.canValidate).toBeTrue(); expect([...disk]).toEqual(before);
    const result = await refreshDraft(tools, diagnosis.diagnostics.refresh.token);
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(result.abs).toBe(exported.abs); expect(disk.get('project.abs')).toBe(exported.abs);
    expect(disk.get('project.abi')).toBe(abi); expect(absJson(nativeState())).toBe(state);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    const read: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(),
      action: 'read_draft', generation: result.draftArchive.generation });
    expect(read.ok).toBeTrue(); expect(read.draft.abs).toBe(draft);
    expect(read.draft.baseGeneration).toBe(exported.receipt.base.generation);
    expect(read.draft.hash).toBe(await hashAbsText(draft)); expect(read.draft.bytes).toBe(new TextEncoder().encode(draft).byteLength);
    const key = `baselines/${result.draftArchive.generation}.json`, record = JSON.parse(disk.get(key)!);
    record.inputAbs += 'corrupt'; disk.set(key, absJson(record));
    expect((await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(),
      action: 'read_draft', generation: result.draftArchive.generation }) as any).code).toBe('ABS_BASELINE_CORRUPT');
  });

  for (const presentation of ['viewport', 'root layout'] as const)
    it(`refreshes a draft after saved ${presentation} changes while retaining the different live presentation`, async () => {
      const { tools, source, exported } = await wireBase();
      disk.set('project.abs', source);
      const move = (step: number) => presentation === 'viewport'
        ? editor.setViewState({ scale: step, scrollX: step * 100, scrollY: -step * 100 })
        : roots().moveBy(step * 100, step * 100);
      move(1);
      disk.set('project.abi', absJson(editor.captureProjectSnapshot().document));
      move(2);
      const abi = disk.get('project.abi'), document = absJson(editor.captureProjectSnapshot().document);
      const diagnosis = await inspect(tools);
      expect(diagnosis.diagnostics.workspace).toEqual({ changedFromBaseline: false, savedChangedFromBaseline: true, matchesSaved: true });
      expect(diagnosis.diagnostics.refresh).toBeDefined();
      const result = await refreshDraft(tools, diagnosis.diagnostics.refresh.token);
      expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
      if (!result.ok) return;
      expect(splitAbsState(result.abs).program).toBe(splitAbsState(exported.abs).program);
      expect(absJson((await decodeAbsState(result.abs)).document)).toBe(document);
      expect(absJson(JSON.parse(disk.get('project.abi')!))).toBe(document);
      expect(absJson(editor.captureProjectSnapshot().document)).toBe(document);
      expect((await service.readArchivedDraft(result.draftArchive.generation)).abs).toBe(source);
      expect(editor.prepareProjectCode).not.toHaveBeenCalled();
      expect(project.publishPreparedSaveOutputs).toHaveBeenCalledTimes(1);
    });

  for (const edit of ['field', 'other page'] as const)
    it(`blocks actual saved/canvas ${edit} divergence despite presentation-only differences`, async () => {
      const { tools, source } = await wireBase();
      disk.set('project.abs', source);
      editor.setViewState({ scale: 0.5, scrollX: 283, scrollY: 274 });
      roots().setFieldValue('saved program edit', 'TEXT');
      disk.set('project.abi', absJson(editor.captureProjectSnapshot().document));
      const token = (await inspect(tools)).diagnostics.refresh.token;
      editor.setViewState({ scale: 1.185, scrollX: -309, scrollY: 362 });
      if (edit === 'field') roots().setFieldValue('independent canvas edit', 'TEXT');
      else editor.mutateOtherPage();
      const before = [...disk], document = absJson(editor.captureProjectSnapshot().document);
      const diagnosis = await inspect(tools);
      expect(diagnosis.diagnostics.workspace.matchesSaved).toBeFalse();
      expect(diagnosis.diagnostics.issues).toContain('ABS_DUAL_EDIT_CONFLICT');
      expect(diagnosis.diagnostics.refresh).toBeUndefined();
      expect((await refreshDraft(tools, token)).code).toBe('ABS_DUAL_EDIT_CONFLICT');
      expect([...disk]).toEqual(before);
      expect(absJson(editor.captureProjectSnapshot().document)).toBe(document);
      expect(editor.prepareProjectCode).not.toHaveBeenCalled();
      expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
    });

  it('bounds whole-project snapshots during synchronous field capture and still rejects getter mutations', async () => {
    for (let i = 0; i < 40; i++) editor.workspace.newBlock('math_number', `capture_${i}`);
    const snapshots = spyOn(editor, 'captureProjectSnapshot').and.callThrough();
    await baseline();
    expect(snapshots.calls.count()).toBeLessThan(40);
    const field = editor.workspace.getBlockById('capture_0').getField('NUM');
    const getMin = field.getMin.bind(field);
    spyOn(field, 'getMin').and.callFake(() => {
      roots().setFieldValue('changed by getter', 'TEXT');
      return getMin();
    });
    await expectAsync(service.exportGeneration()).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_REVISION_STALE' }));
  });

  it('archives a copied project draft before refreshing its scope without changing ABI or blocks', async () => {
    const { tools, source, request, exported } = await wireBase();
    disk.set('project.abs', source + '\n# copied draft 中文\n');
    project.currentProjectPath = 'D:/copied-project';
    const draft = disk.get('project.abs')!, abi = disk.get('project.abi'), state = absJson(nativeState()), before = [...disk];
    const diagnosis = await inspect(tools);
    expect(diagnosis.diagnostics.issues).toEqual([]);
    expect(diagnosis.diagnostics.rebind).toBeUndefined();
    expect(diagnosis.diagnostics.refresh).toBeUndefined();
    expect(diagnosis.diagnostics.scope.projectKey).toBe(project.currentProjectPath);
    expect(diagnosis.diagnostics.generation).not.toBe(exported.receipt.base.generation);
    expect(disk.get('project.abi')).toBe(abi); expect(absJson(nativeState())).toBe(state);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
    for (const [key, value] of before.filter(([key]) => key.startsWith('baselines/'))) expect(disk.get(key)).toBe(value);
    const archived = await service.readArchivedDraft(diagnosis.diagnostics.generation);
    expect(archived.abs).toBe(draft); expect(archived.baseGeneration).toBe(exported.receipt.base.generation);
    expect((await tools.execute('abs_validate', request, source) as any).code).toBe('ABS_BASELINE_STALE');
    expect((await inspect(tools)).diagnostics.status).toBe('ready');
  });

  it('archives an old copied draft when the current workspace exactly matches a newer saved ABI', async () => {
    const { tools, source, request } = await wireBase();
    disk.set('project.abs', source);
    roots().setFieldValue('newer saved content', 'TEXT');
    disk.set('project.abi', absJson(editor.captureProjectSnapshot().document));
    project.currentProjectPath = 'D:/copied-project';
    const abi = disk.get('project.abi'), state = absJson(nativeState());
    const diagnosis = await inspect(tools);
    expect(diagnosis.diagnostics.workspace).toEqual({ changedFromBaseline: true, savedChangedFromBaseline: true, matchesSaved: true });
    expect(diagnosis.diagnostics.draft.canValidate).toBeFalse();
    expect(diagnosis.diagnostics.baseline).toBeUndefined();
    expect(diagnosis.diagnostics.refresh).toBeDefined();
    const result = await refreshDraft(tools, diagnosis.diagnostics.refresh.token);
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(result.abs).toContain('newer saved content');
    expect((await service.readArchivedDraft(result.draftArchive.generation)).abs).toBe(source);
    expect(JSON.parse(disk.get('project.abi')!)).toEqual(JSON.parse(abi!)); expect(absJson(nativeState())).toBe(state);
    expect((await tools.execute('abs_validate', request, source) as any).code).toBe('ABS_BASELINE_STALE');
  });

  it('keeps different-page drafts blocked and rejects a stale token after canvas or draft changes', async () => {
    const { tools, source } = await wireBase();
    disk.set('project.abs', source);
    const token = (await inspect(tools)).diagnostics.refresh.token;
    editor.switchPage('other');
    expect((await inspect(tools)).diagnostics.refresh).toBeUndefined();
    expect((await refreshDraft(tools, token)).code).toBe('ABS_REFRESH_STALE');
    editor.switchPage('main');
    roots().setFieldValue('new unsaved edit', 'TEXT');
    expect((await inspect(tools)).diagnostics.refresh?.savesCanvas).toBeTrue();
    expect((await refreshDraft(tools, token)).code).toBe('ABS_REFRESH_STALE');
    roots().setFieldValue('before', 'TEXT');
    disk.set('project.abs', source + '\n# newer draft');
    const before = [...disk];
    expect((await refreshDraft(tools, token)).code).toBe('ABS_REFRESH_STALE');
    expect([...disk]).toEqual(before);
  });

  it('reports runtime staleness alongside the source conflict and pins refresh to current runtime', async () => {
    const { tools, source } = await wireBase(); disk.set('project.abs', source);
    const field = editor.workspace.getBlockById('child').getField('NUM') as Blockly.FieldNumber;
    field.setMax(10);
    const diagnosis = await inspect(tools);
    expect(diagnosis.diagnostics.issues).toContain('ABS_RUNTIME_CONTRACT_STALE');
    expect(diagnosis.diagnostics.draft.canValidate).toBeFalse();
    expect(diagnosis.diagnostics.refresh).toBeDefined();
    const before = [...disk]; field.setMax(20);
    expect((await refreshDraft(tools, diagnosis.diagnostics.refresh.token)).code).toBe('ABS_REFRESH_STALE');
    expect([...disk]).toEqual(before);
    expect((await refreshDraft(tools, (await inspect(tools)).diagnostics.refresh.token)).ok).toBeTrue();
  });

  it('rejects stale refresh tokens after draft edits and concurrent canvas edits without writes', async () => {
    const { tools, source } = await wireBase(); disk.set('project.abs', source);
    const diagnosis = await inspect(tools), token = diagnosis.diagnostics.refresh.token;
    disk.set('project.abs', source + '\n# newer'); let before = [...disk];
    expect((await refreshDraft(tools, token)).code).toBe('ABS_REFRESH_STALE'); expect([...disk]).toEqual(before);
    disk.set('project.abs', source); roots().setFieldValue('canvas edit', 'TEXT'); before = [...disk];
    const changed = await inspect(tools);
    expect(changed.diagnostics.draft.canValidate).toBeFalse();
    expect(changed.diagnostics.refresh.savesCanvas).toBeTrue();
    expect(changed.diagnostics.refresh.token).not.toBe(token);
    expect((await refreshDraft(tools, token)).code).toBe('ABS_REFRESH_STALE'); expect([...disk]).toEqual(before);
  });

  it('retains the draft archive when refresh publication is interrupted, then recovers without ABI save', async () => {
    const { tools, source } = await wireBase(); disk.set('project.abs', source);
    const diagnosis = await inspect(tools), abi = disk.get('project.abi'); failWrite = 'project.abs.map.json';
    const result = await refreshDraft(tools, diagnosis.diagnostics.refresh.token);
    expect(result.ok).toBeFalse(); expect(result.publication.status).toBe('MIRROR_PENDING');
    expect((await service.readArchivedDraft(result.draftArchive.generation)).abs).toBe(source);
    expect((await inspect(tools)).diagnostics.refresh).toBeUndefined(); failWrite = undefined;
    expect((await service.recoverGeneration()).status).toBe('COMMITTED'); expect(disk.get('project.abi')).toBe(abi);
    expect((await service.readArchivedDraft(result.draftArchive.generation)).abs).toBe(source);
  });

  it('never replaces mirrors if durable archive staging or readback fails', async () => {
    const { tools, source } = await wireBase(); disk.set('project.abs', source);
    const diagnosis = await inspect(tools), before = [...disk];
    const stage = spyOn(AbsBaselineStore.prototype, 'stage').and.rejectWith(new Error('archive write failed'));
    expect((await refreshDraft(tools, diagnosis.diagnostics.refresh.token)).ok).toBeFalse(); expect([...disk]).toEqual(before);
    stage.and.callThrough();
    spyOn(AbsBaselineStore.prototype, 'readArchivedDraft').and.rejectWith(new Error('archive readback failed'));
    expect((await refreshDraft(tools, diagnosis.diagnostics.refresh.token)).ok).toBeFalse();
    for (const [key, value] of before) expect(disk.get(key)).toBe(value);
    expect(disk.has('prepared.json')).toBeFalse();
  });
  const rebind = async (tools: AbsGenerationToolsService, token: string, options = {}) => tools.execute('abs_projection', {
    version: 2, requestId: crypto.randomUUID(), expectedAbiHash: await hashAbsText(disk.get('project.abi')!), rebind: token, ...options,
  }) as Promise<any>;

  it('automatically rebinds a copied project without saving ABI, changing IDs or accepting an old preparation receipt', async () => {
    const { tools, request, source, exported } = await wireBase();
    const before = [...disk], abi = disk.get('project.abi'), state = absJson(nativeState());
    project.currentProjectPath = 'D:/copied-project';
    const diagnosis = await inspect(tools);
    expect(diagnosis.ok).withContext(JSON.stringify(diagnosis)).toBeTrue();
    expect(diagnosis.diagnostics.scope.projectKey).toBe(project.currentProjectPath);
    expect(diagnosis.diagnostics.generation).not.toBe(exported.receipt.base.generation);
    expect(diagnosis.diagnostics.issues).toEqual([]); expect(diagnosis.diagnostics.rebind).toBeUndefined();
    expect(disk.get('project.abi')).toBe(abi); expect(absJson(nativeState())).toBe(state);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
    for (const [key, value] of before.filter(([key]) => key.startsWith('baselines/'))) expect(disk.get(key)).toBe(value);
    expect((await tools.execute('abs_validate', request, source) as any).code).toBe('ABS_BASELINE_STALE');
    expect((await inspect(tools)).diagnostics.status).toBe('ready');
  });

  it('automatically rebinds a copied source with its own pending draft and applies that original intent', async () => {
    const { tools, source, exported } = await wireBase(); disk.set('project.abs', source);
    const saved = disk.get('project.abi'), originalState = absJson(nativeState());
    project.currentProjectPath = 'D:/copied-project-with-draft';
    const inspected = await inspect(tools);
    expect(inspected.ok).withContext(JSON.stringify(inspected)).toBeTrue(); expect(inspected.diagnostics.status).toBe('ready');
    expect(disk.get('project.abi')).toBe(saved); expect(absJson(nativeState())).toBe(originalState);
    const moved = new AbsBaselineStore(port, { ...scope, projectKey: project.currentProjectPath });
    const committed = (await moved.loadCommitted())!;
    const archive = await moved.readArchivedDraft(committed.map.generation);
    expect(archive.abs).toBe(source); expect(archive.baseGeneration).toBe(exported.receipt.base.generation);
    const { generationEvidence } = await import('./abs-generation-protocol');
    const request = { version: 2 as const, requestId: crypto.randomUUID(),
      base: (await generationEvidence(committed, disk.get('project.abi')!)).binding,
      candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength },
      concurrentEdits: 'request-priority' as const, intentGeneration: archive.baseGeneration! };
    const validation = await service.validateGeneration(source, request);
    const applied = await service.applyGeneration(source, request.base.generation, {}, validation);
    expect(applied.publication.status).toBe('COMMITTED'); expect(roots().getFieldValue('TEXT')).toBe('wire edit');
  });

  it('never substitutes an older copied source for a genuinely newer saved primary while preserving a draft', async () => {
    const { source } = await wireBase(); disk.set('project.abs', source);
    const newer = JSON.parse(disk.get('project.abi')!); newer.pages[0].content.blocks.blocks[0].fields.TEXT = 'newer saved edit';
    disk.set('project.abi', JSON.stringify(newer)); project.currentProjectPath = 'D:/copied-project-with-newer-primary';
    const before = [...disk];
    await expectAsync(service.exportGeneration()).toBeRejected(); expect([...disk]).toEqual(before);
  });

  it('switches page scope in both directions through explicit exports without merging either page', async () => {
    const { tools, request, source, exported } = await wireBase(); const abi = disk.get('project.abi');
    editor.switchPage('other');
    const first = await inspect(tools);
    expect(first.diagnostics.rebind.to.pageId).toBe('other');
    const other = await rebind(tools, first.diagnostics.rebind.token);
    expect(other.ok).withContext(JSON.stringify(other)).toBeTrue(); expect(other.receipt.base.scope.pageId).toBe('other');
    expect(editor.workspace.getAllBlocks(false).length).toBe(0);
    expect(JSON.parse(disk.get('project.abi')!).activePageId).toBe('other');
    expect(JSON.parse(disk.get('project.abi')!).pages).toEqual(JSON.parse(abi!).pages);
    expect((await tools.execute('abs_validate', request, source) as any).code).toBe('ABS_BASELINE_STALE');
    editor.switchPage('main');
    expect((await rebind(tools, first.diagnostics.rebind.token)).code).toBe('ABS_REBIND_STALE');
    const second = await inspect(tools), main = await rebind(tools, second.diagnostics.rebind.token);
    expect(main.ok).toBeTrue(); expect(main.abs).toBe(exported.abs); expect(roots().isDeletable()).toBeFalse();
    expect(JSON.parse(disk.get('project.abi')!)).toEqual(JSON.parse(abi!)); expect(editor.prepareProjectCode).toHaveBeenCalled();
  });

  for (const badMap of [null, '{broken map 中文😀']) it(`repairs a ${badMap === null ? 'missing' : 'corrupt'} public map and preserves replaced bytes`, async () => {
    const { tools } = await wireBase();
    if (badMap === null) disk.delete('project.abs.map.json'); else disk.set('project.abs.map.json', badMap);
    const before = [...disk], diagnosis = await inspect(tools);
    expect(diagnosis.ok).withContext(JSON.stringify(diagnosis)).toBeTrue();
    expect(diagnosis.diagnostics.issues).toEqual([]); expect(diagnosis.diagnostics.rebind).toBeUndefined();
    const archive = [...disk].find(([key]) => key.startsWith('recoveries/map-'))!;
    expect(JSON.parse(archive[1]).map).toBe(badMap);
    expect(disk.get('project.abs')).toBe(before.find(([key]) => key === 'project.abs')![1]);
    expect(disk.get('committed.json')).toBe(before.find(([key]) => key === 'committed.json')![1]);
    expect((await inspect(tools)).diagnostics.status).toBe('ready');
  });

  const programDriftInput = async () => {
    const capture = await service.captureWorkingCandidate();
    const keys = ['project.abi', 'project.abs', 'project.abs.map.json', 'committed.json', 'prepared.json'];
    const hashes = await Promise.all(keys.map(key => disk.has(key) ? hashAbsText(disk.get(key)!) : null));
    return { version: 1, attachment: capture.attachment, workingRevision: capture.working.revision,
      expected: Object.fromEntries(['abiHash', 'absHash', 'mapHash', 'committedHash', 'preparedHash'].map((key, i) => [key, hashes[i]])) };
  };
  const seedProgramDrift = async () => {
    disk.set('project.abi', absJson(editor.captureProjectSnapshot().document));
    const original = await baseline();
    disk.set('project.abs', original.source.replace('TEXT="before"', 'TEXT="preserved external intent"'));
    const abi = JSON.parse(disk.get('project.abi')!); abi.externalWriter = 'must not enter Working';
    disk.set('project.abi', absJson(abi));
    return { tools: new AbsGenerationToolsService(service), observation: await programDriftInput(), original };
  };
  for (const removed of ['project.abs', 'project.abi', 'project.abs.map.json']) {
    it(`Native entry removal restores ${removed} from actual Working without loading raw siblings`, async () => {
      const { tools } = await seedProgramDrift();
      disk.delete(removed);
      if (removed === 'project.abi') {
        const diagnosis = await inspect(tools);
        expect(diagnosis.diagnostics.repair).toBeUndefined();
      }
      const observation = await programDriftInput();
      const before = { abi: disk.get('project.abi') ?? null, abs: disk.get('project.abs') ?? null,
        map: disk.get('project.abs.map.json') ?? null };
      const result: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(),
        action: 'reconcile_program', observation });
      expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
      expect(result.publication.status).toBe('COMMITTED');
      expect(result.candidateApplied).toBeFalse();
      expect(result.requiresReload).toBeFalse();
      expect(roots().getFieldValue('TEXT')).toBe('before');
      expect(disk.get('project.abs')).toContain('TEXT="before"');
      expect(disk.get('project.abi')).not.toContain('must not enter Working');
      const archive = JSON.parse(disk.get(result.recoveryArchive.key)!);
      expect(archive.disk).toEqual(before);
      expect(archive.programDrift).toEqual(observation);
      expect(result.receipt.output.binding.absHash).toBe(await hashAbsText(disk.get('project.abs')!));
    });
  }
  it('Native program drift repairs actual Working through tools admission and preserves every original mirror', async () => {
    const { tools, observation } = await seedProgramDrift();
    const before = { abi: disk.get('project.abi'), abs: disk.get('project.abs'), map: disk.get('project.abs.map.json') };
    const result: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(), action: 'reconcile_program', observation });
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(result.candidateApplied).toBeFalse(); expect(result.receipt.appliedRevision).toBeUndefined();
    expect(roots().getFieldValue('TEXT')).toBe('before');
    expect(disk.get('project.abs')).toContain('TEXT="before"');
    expect(disk.get('project.abi')).not.toContain('must not enter Working');
    const archive = JSON.parse(disk.get(result.recoveryArchive.key)!);
    expect(archive.disk).toEqual(before); expect(archive.programDrift).toEqual(observation);
    expect(result.receipt.output.binding.absHash).toBe(await hashAbsText(disk.get('project.abs')!));
    const retired: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(), action: 'repair', authority: 'workspace', token: 'sha256:' + 'a'.repeat(64) });
    expect(retired.code).toBe('ABS_PROTOCOL_REQUIRED');
  });
  it('Native program drift rejects stale Working revision or physical attachment without any program writes', async () => {
    const { tools, observation: original } = await seedProgramDrift();
    for (const changed of ['attachment', 'working']) {
      const observation = JSON.parse(absJson(original));
      if (changed === 'working') roots().setFieldValue('new native owner', 'TEXT');
      else observation.attachment = { ...observation.attachment, identity: { ...observation.attachment.identity, ino: '999' } };
      const before = [...disk];
      const result: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(), action: 'reconcile_program', observation });
      expect(result.ok).toBeFalse(); expect(result.code).toBe('ABS_PROGRAM_DRIFT_STALE');
      expect([...disk]).toEqual(before);
    }
  });
  it('Native program drift rejects a later canonical writer and malformed witnesses before source replacement', async () => {
    const { tools, observation } = await seedProgramDrift();
    disk.set('project.abs', disk.get('project.abs')! + '\n# current independent writer');
    let before = [...disk];
    const stale: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(), action: 'reconcile_program', observation });
    expect(stale.code).toBe('ABS_PROGRAM_DRIFT_STALE'); expect([...disk]).toEqual(before);
    before = [...disk];
    const invalid: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(), action: 'reconcile_program' });
    expect(invalid.ok).toBeFalse(); expect(invalid.code).toBe('ABS_PROGRAM_DRIFT_STALE'); expect([...disk]).toEqual(before);
  });
  it('Native program drift interrupted after archival never replaces source or applies the external draft', async () => {
    const { tools, observation } = await seedProgramDrift();
    const before = ['project.abi', 'project.abs', 'project.abs.map.json', 'committed.json'].map(key => [key, disk.get(key)]);
    editor.prepareProjectCode.and.callFake(async () => { gate.reset(); throw new Error('user_stop'); });
    const result: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(), action: 'reconcile_program', observation });
    expect(result.ok).toBeFalse(); expect(result.candidateApplied).not.toBeTrue();
    expect(['project.abi', 'project.abs', 'project.abs.map.json', 'committed.json'].map(key => [key, disk.get(key)])).toEqual(before);
    const archive = [...disk].filter(([key]) => /^recoveries\/[A-Za-z0-9_-]+\.json$/.test(key)).map(([, text]) => JSON.parse(text)).find(value => value.programDrift);
    expect(archive.disk.abs).toContain('preserved external intent'); expect(roots().getFieldValue('TEXT')).toBe('before');
  });
  it('Native program drift resumes the exact committed Working request without replaying its application', async () => {
    enableNative();
    disk.set('project.abi', absJson(editor.captureProjectSnapshot().document));
    await baseline();
    const capture = await service.captureWorkingCandidate(),
      source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"'),
      ref = await retainWorkingCandidate(capture, source),
      request: any = { version: 2, requestId: crypto.randomUUID(), workingCandidate: ref,
        candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } },
      validation = await service.validateGeneration(source, await service.bindWorkingCandidate(source, request)),
      applied = await service.applyGeneration(source, validation.base.generation, {}, validation);
    expect(applied.publication.status).toBe('COMMITTED');
    const original = await service.observeApplication(request.requestId);
    const rawDraft = disk.get('project.abs')!.replace('TEXT="candidate A"', 'TEXT="preserved later requested edit"');
    disk.set('project.abs', rawDraft);
    const observation = { ...await programDriftInput(), sourceRef: ref, originalRequestId: request.requestId },
      tools = new AbsGenerationToolsService(service),
      result: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(), action: 'reconcile_program', observation });
    expect(result.ok).withContext(JSON.stringify(result)).toBeTrue();
    expect(result.candidateApplied).toBeFalse();
    const settled = await service.observeApplication(request.requestId);
    expect(settled.receipt).toEqual(original.receipt);
    expect(settled.applicationObservation.current).toBeFalse();
    expect(roots().getFieldValue('TEXT')).toBe('candidate A');
    const archive = JSON.parse(disk.get(result.recoveryArchive.key)!);
    expect(archive.disk.abs).toBe(rawDraft); expect(archive.programDrift.originalRequestId).toBe(request.requestId);
    expect(archive.programDrift.sourceRef).toEqual(ref);
  });

  it('R2 reuses a completed repair after a lost reply without rewriting the original archive', async () => {
    const { tools, source: originalSource } = await wireBase(); const source = originalSource + '\n# retained exact draft';
    disk.set('project.abs', source); disk.set('project.abs.map.json', 'broken');
    const diagnosis = await inspect(tools); expect(diagnosis.ok).withContext(JSON.stringify(diagnosis)).toBeTrue();
    const token = diagnosis.diagnostics.repair.token;
    const request = () => ({ version: 2, requestId: crypto.randomUUID(), action: 'repair', authority: 'workspace', token });
    const first: any = await tools.execute('abs_recovery', request());
    expect(first.ok).withContext(JSON.stringify(first)).toBeTrue();
    const before = [...disk], again: any = await tools.execute('abs_recovery', request());
    expect(again.ok).withContext(JSON.stringify(again)).toBeTrue(); expect(again.reused).toBeTrue();
    expect(again.publication.generation).toBe(first.publication.generation); expect([...disk]).toEqual(before);
    expect(again.appliedRevision).toBeUndefined(); expect(again.receipt?.appliedRevision).toBeUndefined();
    expect(again.candidateApplied).not.toBeTrue(); expect(again.receipt?.candidateApplied).not.toBeTrue();
    const candidate: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(),
      action: 'read_repair', generation: again.publication.generation });
    expect(candidate.draft.abs).toBe(source); expect(roots().getFieldValue('TEXT')).toBe('before');
  });

  it('R2 classifies an internally lost repair acknowledgement as unknown and permits verified observation', async () => {
    const { tools, source: originalSource } = await wireBase(); const source = originalSource + '\n# retained exact draft';
    disk.set('project.abs', source); disk.set('project.abs.map.json', 'broken');
    const diagnosis = await inspect(tools); expect(diagnosis.ok).withContext(JSON.stringify(diagnosis)).toBeTrue();
    const token = diagnosis.diagnostics.repair.token;
    const request = () => ({ version: 2, requestId: crypto.randomUUID(), action: 'repair', authority: 'workspace', token });
    loseCommitReply = true;
    const unknown: any = await tools.execute('abs_recovery', request());
    expect(unknown.ok).toBeFalse(); expect(unknown.code).toBe('ABS_REPAIR_OUTCOME_UNKNOWN');
    expect(unknown.publication.status).toBe('UNKNOWN'); expect(gate.blocked).toBeFalse();
    loseCommitReply = false;
    expect((await inspect(tools)).diagnostics.status).toBe('ready');
    const before = [...disk], observed: any = await tools.execute('abs_recovery', request());
    expect(observed.ok).withContext(JSON.stringify(observed)).toBeTrue(); expect(observed.reused).toBeTrue();
    expect([...disk]).toEqual(before);
    expect(observed.appliedRevision).toBeUndefined(); expect(observed.candidateApplied).not.toBeTrue();
    expect(roots().getFieldValue('TEXT')).toBe('before');
  });

  it('R2 does not replace any mirror if original-input archival fails', async () => {
    const { tools, source: originalSource } = await wireBase(); const source = originalSource + '\n# retained exact draft';
    disk.set('project.abs', source); disk.set('project.abs.map.json', 'broken');
    const diagnosis = await inspect(tools); expect(diagnosis.ok).withContext(JSON.stringify(diagnosis)).toBeTrue();
    const before = [...disk]; failWrite = 'recoveries/*';
    const result: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(), action: 'repair',
      authority: 'workspace', token: diagnosis.diagnostics.repair.token });
    expect(result.ok).toBeFalse(); expect([...disk]).toEqual(before); expect(gate.blocked).toBeFalse();
  });

  for (const changed of ['disk', 'canvas']) it(`R2 rejects a repair token after the inspected ${changed} changes`, async () => {
    const { tools, source: originalSource } = await wireBase(); const source = originalSource + '\n# retained exact draft';
    disk.set('project.abs', source); disk.set('project.abs.map.json', 'broken');
    const diagnosis = await inspect(tools); expect(diagnosis.ok).withContext(JSON.stringify(diagnosis)).toBeTrue();
    if (changed === 'disk') disk.set('project.abs', source + '\n'); else roots().setFieldValue('new user edit', 'TEXT');
    const before = [...disk];
    const result: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(), action: 'repair',
      authority: 'workspace', token: diagnosis.diagnostics.repair.token });
    expect(result.ok).toBeFalse(); expect(result.code).toBe('ABS_REPAIR_STALE'); expect([...disk]).toEqual(before);
  });

  it('upgrades a verified previous projection through inspect/rebind without loading or saving ABI', async () => {
    const { tools, exported } = await wireBase();
    const key = `baselines/${exported.receipt.base.generation}.json`;
    const currentStore = new AbsBaselineStore(port, scope);
    const stored = JSON.parse(disk.get(key)!);
    const { snapshot, context, abiRecipe, ...journal } = stored;
    const record = { ...journal, schemaVersion: 1, projection: await currentStore.load(exported.receipt.base.generation), abi: await currentStore.readDerivedAbi(exported.receipt.base.generation) };
    record.projection.abs = splitAbsState(record.projection.abs).program;
    // Recreate historical bytes/offsets: protection was still retained only in ABI.
    record.projection.abs = record.projection.abs.replace(/ @protect:\{[^}]*\}/g, '');
    record.projection.map.baseAbsHash = await hashAbsText(record.projection.abs);
    const entries = indexAbsSyntax(parseAbsSyntax(record.projection.abs));
    record.projection.map.nodes.forEach((binding, index) => {
      binding.start = entries[index].node.start; binding.end = entries[index].node.end;
    });
    record.projection.map.projectionVersion = 'abs-v2.preview.3';
    disk.set('project.abs', record.projection.abs);
    disk.set(key, absJson(record)); disk.set('project.abs.map.json', absMapJson(record.projection.map));
    const pointer = JSON.parse(disk.get('committed.json')!); pointer.hash = await hashAbsText(disk.get(key)!);
    disk.set('committed.json', absJson(pointer));
    const originalAbi = disk.get('project.abi'), originalState = absJson(nativeState()), originalRecord = disk.get(key);
    const diagnosis = await inspect(tools);
    expect(diagnosis.diagnostics.issues).toEqual(['ABS_PROJECTION_UPGRADE_REQUIRED']);
    const plain: any = await tools.execute('abs_projection', { version: 2, requestId: crypto.randomUUID(), expectedAbiHash: await hashAbsText(originalAbi!) });
    expect(plain.code).toBe('ABS_PROJECTION_UPGRADE_REQUIRED');
    const upgraded = await rebind(tools, diagnosis.diagnostics.rebind.token);
    expect(upgraded.ok).withContext(JSON.stringify(upgraded)).toBeTrue();
    expect(JSON.parse(disk.get('project.abs.map.json')!).projectionVersion).toBe('abs-v2.preview.8');
    expect(disk.get(key)).toBe(originalRecord); expect(disk.get('project.abi')).toBe(originalAbi);
    expect(absJson(nativeState())).toBe(originalState); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    expect((await inspect(tools)).diagnostics.status).toBe('ready');
  });

  it('rejects stale inspection tokens after any mirror or target page changes', async () => {
    const { tools } = await wireBase(); editor.switchPage('other');
    const diagnosis = await inspect(tools);
    for (const key of ['project.abi', 'project.abs', 'project.abs.map.json']) {
      const previous = disk.get(key)!; disk.set(key, previous + ' '); const before = [...disk];
      expect((await rebind(tools, diagnosis.diagnostics.rebind.token)).code).toBe('ABS_REBIND_STALE');
      expect([...disk]).toEqual(before); disk.set(key, previous);
    }
    editor.switchPage('main'); const before = [...disk];
    expect((await rebind(tools, diagnosis.diagnostics.rebind.token)).code).toBe('ABS_REBIND_STALE'); expect([...disk]).toEqual(before);
  });

  it('refuses rebind initialization/custom outputs and corrupt authoritative baselines without writes', async () => {
    const { tools } = await wireBase(); editor.switchPage('other');
    const diagnosis = await inspect(tools), token = diagnosis.diagnostics.rebind.token, before = [...disk];
    for (const options of [{ initialize: true }, { publish: false }]) {
      expect((await rebind(tools, token, options)).code).toBe('ABS_REBIND_STALE'); expect([...disk]).toEqual(before);
    }
    const pointer = JSON.parse(disk.get('committed.json')!); disk.set(`baselines/${pointer.generation}.json`, '{}');
    const corrupted = [...disk]; expect((await inspect(tools)).code).toBe('ABS_BASELINE_CORRUPT');
    expect((await rebind(tools, token)).code).toBe('ABS_BASELINE_CORRUPT'); expect([...disk]).toEqual(corrupted);
  });

  it('recovers interrupted automatic metadata publication with unchanged source and retained recovery map', async () => {
    const { tools } = await wireBase(); disk.set('project.abs.map.json', 'damaged');
    const abi = disk.get('project.abi'), state = absJson(nativeState());
    failWrite = 'project.abs.map.json';
    const result = await inspect(tools);
    expect(result.ok).toBeFalse();
    expect(disk.get('project.abs.map.json')).toBe('damaged'); expect(disk.has('prepared.json')).toBeFalse();
    failWrite = undefined;
    const recovered: any = await inspect(tools);
    expect(recovered.ok).toBeTrue(); expect(disk.get('project.abi')).toBe(abi); expect(absJson(nativeState())).toBe(state);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(await service.inspectRecovery()).toBeNull(); expect(gate.blocked).toBeFalse();
  });

  for (const chunk of [false, true]) it(`adds a declaration-backed block with sealed defaults and large data (${chunk ? 'chunk' : 'native'})`, async () => {
    if (chunk) renderWorkspace();
    const base = await baseline(), value = '通用新块文本😀'.repeat(6000);
    const result = await service.applyGeneration(base.source + `\nabs_declared_text(TEXT=${JSON.stringify(value)})`, base.generation, { chunk });
    expect(result.publication.status).toBe('COMMITTED');
    const added = editor.workspace.getBlocksByType('abs_declared_text')[0];
    expect(added.getFieldValue('TEXT')).toBe(value); expect(added.getFieldValue('FLAG')).toBe('TRUE');
    expect(roots().id).toBe('protected'); expect(roots().isDeletable()).toBeFalse();
    if (chunk) expect(added.getBoundingRectangle().top).toBeGreaterThan(roots().getBoundingRectangle().bottom);
    expect(disk.get('project.abi')!.length).toBeLessThan(6000);
    const committed = await new AbsBaselineStore(port, scope).loadCommitted();
    expect(committed!.contracts.fields[added.id]['FLAG'].type).toBe('field_checkbox');
  });

  it('validates new fields before native load and never accepts unknown declared fields', async () => {
    const base = await baseline();
    for (const code of ['abs_declared_text(FLAG="invalid")', 'abs_declared_text(UNKNOWN=1)']) {
      await expectAsync(service.applyGeneration(base.source + '\n' + code, base.generation)).toBeRejected();
    }
    expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled(); expect(disk.has('project.abi')).toBeTrue();
  });

  it('binds a new declared variable field to an existing model without adding or renaming models', async () => {
    declare({ type: 'abs_declared_variable', message0: '%1', args0: [{ type: 'field_variable', name: 'VAR', variable: 'kept' }], output: null });
    editor.workspace.getVariableMap().createVariable('kept', '', 'model-keep');
    const base = await baseline();
    await expectAsync(service.applyGeneration(base.source + '\nabs_declared_variable(VAR="missing")', base.generation)).toBeRejected();
    expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
    const result = await service.applyGeneration(base.source + '\nabs_declared_variable(VAR="kept")', base.generation);
    expect(result.publication.status).toBe('COMMITTED');
    expect(editor.workspace.getBlocksByType('abs_declared_variable')[0].getFieldValue('VAR')).toBe('model-keep');
    expect(editor.workspace.getAllVariables().map(variable => variable.getId())).toEqual(['model-keep']);
  });

  it('rejects replaced declaration provenance during a resource await before clearing', async () => {
    const base = await baseline();
    (projectDataRuntime.prepareValue as jasmine.Spy).and.callFake(async () => {
      Blockly.Blocks['abs_declared_text'].init = () => {};
    });
    await expectAsync(service.applyGeneration(base.source + '\nabs_declared_text(TEXT="new")', base.generation)).toBeRejected();
    expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled(); expect(roots()).not.toBeNull();
  });

  it('still rejects library-added defaults on a new block instead of relaxing complete readback', async () => {
    const base = await baseline();
    editor.prepareProjectCode.and.callFake(async () => {
      editor.workspace.getBlocksByType('abs_declared_text')[0].setFieldValue('library changed', 'TEXT'); return null;
    });
    await expectAsync(service.applyGeneration(base.source + '\nabs_declared_text()', base.generation))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_READBACK_MISMATCH' }));
    expect(editor.workspace.getBlocksByType('abs_declared_text')).toEqual([]); expect(roots()).not.toBeNull();
  });

  for (const chunk of [false, true]) it(`preserves real IDs/protection/dormant shadow through ${chunk ? 'chunk' : 'native'} load and same-lock ABI/ABS/map commit`, async () => {
    if (chunk) renderWorkspace();
    const base = await baseline(); const result = await apply(base, { chunk });
    expect(result.publication.status).toBe('COMMITTED'); expect(result.appliedRevision).toBeDefined();
    expect(roots().getFieldValue('TEXT')).toBe('after'); expect(roots().isDeletable()).toBeFalse();
    expect(roots().isMovable()).toBeFalse(); expect(roots().data).toBe('opaque');
    expect(nativeState().blocks.blocks[0].inputs!['VALUE'].shadow!.id).toBe('dormant');
    expect(editor.workspace.getBlockById('child')).not.toBeNull();
    expect(JSON.parse(disk.get('project.abi')!).metadata).toBe('retained');
    expect(project.publishPreparedSaveOutputs).toHaveBeenCalledTimes(1); expect(gate.blocked).toBeFalse();
    expect(await service.inspectRecovery()).toBeNull();
  });

  it('requires explicit initialization and preserves an unversioned source in the immutable record', async () => {
    disk.set('project.abs', 'legacy exact input\r\n');
    await expectAsync(service.exportGeneration()).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_INITIALIZATION_REQUIRED' }));
    const result = await service.exportGeneration({ initialize: true });
    const record = JSON.parse(disk.get(`baselines/${result.publication.generation}.json`)!);
    expect(record.inputAbs).toBe('legacy exact input\r\n'); expect(disk.has('project.abi')).toBeTrue();
  });

  it('R2 repairs only a derived map while preserving original candidate admission and refusing stale generations', async () => {
    const base = await baseline(); const original = absJson(nativeState());
    await expectAsync(service.applyGeneration(base.source, 'old-generation')).toBeRejected();
    disk.set('project.abs.map.json', '{}');
    const inspection = await service.inspectGeneration();
    expect(inspection.diagnostics.generation).toBe(base.generation);
    const result = await apply(base); expect(result.publication.status).toBe('COMMITTED');
    expect(absJson(nativeState())).toBe(original.replace('"TEXT":"before"', '"TEXT":"after"'));
    expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
  });

  it('will not export over an unapplied ABS edit', async () => {
    await baseline(); disk.set('project.abs', 'external edit');
    await expectAsync(service.exportGeneration()).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_SOURCE_CONFLICT' }));
    expect(disk.get('project.abs')).toBe('external edit');
  });

  it('does not rebaseline a saved ABI that diverges from the live document', async () => {
    const base = await baseline(); disk.set('project.abi', '{"external":true}');
    await expectAsync(service.exportGeneration()).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DUAL_EDIT_CONFLICT' }));
    expect(disk.get('project.abs')).toBe(base.source); expect(await service.inspectRecovery()).toBeNull();
    expect(disk.get('project.abi')).toBe('{"external":true}');
  });

  it('allows a normal save of the current document to become the next baseline', async () => {
    const base = await baseline(); roots().setFieldValue('normally saved', 'TEXT');
    const prepared = await project.prepareSave(editor.captureProjectSnapshot().document, () => {});
    disk.set('project.abi', prepared.abiText);
    const result = await service.exportGeneration();
    expect(result.publication.status).toBe('COMMITTED'); expect(result.publication.generation).not.toBe(base.generation);
    expect(disk.get('project.abi')).toBe(prepared.abiText); expect(disk.get('project.abs')).toContain('normally saved');
  });

  for (const drift of ['viewport', 'root-layout']) it(`saves local code after ${drift}-only disk drift against the saved recipe`, async () => {
    const base = await baseline(), original = JSON.parse(disk.get('project.abi')!);
    const before = absJson(original.pages[0].content.blocks.blocks[0]);
    if (drift === 'viewport') original.pages[0].viewState = { scale: 1.25, scrollX: 100, scrollY: -30 };
    else original.pages[0].content.blocks.blocks[0].x += 200;
    disk.set('project.abi', JSON.stringify(original, null, 2));
    roots().setFieldValue('saved local edit', 'TEXT');
    const result = await service.exportGeneration({ save: true });
    expect(result.publication.status).toBe('COMMITTED');
    expect(result.publication.generation).not.toBe(base.generation);
    const after = JSON.parse(disk.get('project.abi')!);
    const retained = after.pages[0].content.blocks.blocks[0];
    const old = JSON.parse(before);
    expect(retained.id).toBe(old.id); expect(retained.data).toBe(old.data);
    expect(retained.deletable).toBeFalse(); expect(retained.movable).toBeFalse();
    expect(retained.inputs).toEqual(old.inputs); expect(retained.fields.TEXT).toBe('saved local edit');
    expect((await new AbsBaselineStore(port, scope).readDerivedAbi(result.publication.generation))).toBe(disk.get('project.abi'));
    expect(project.publishPreparedSaveOutputs).toHaveBeenCalledTimes(1);
  });

  it('retains a true external ABI edit and local edit without publishing any save acknowledgement', async () => {
    await baseline();
    const external = JSON.parse(disk.get('project.abi')!);
    external.pages[0].content.blocks.blocks[0].fields.TEXT = 'external edit';
    disk.set('project.abi', JSON.stringify(external));
    roots().setFieldValue('local edit', 'TEXT');
    const before = [...disk];
    await expectAsync(service.exportGeneration({ save: true })).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DUAL_EDIT_CONFLICT' }));
    expectProgramFilesUnchanged(before); expect(roots().getFieldValue('TEXT')).toBe('local edit');
    expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
  });

  it('compares against the saved recipe marker rather than substituting compact ABS state', async () => {
    editor.getProjectAbiForSave = document => ({ ...document, $ailyProjectData: { schemaVersion: 1, retained: 'recipe' } });
    const base = await baseline(), store = new AbsBaselineStore(port, scope);
    expect((await store.loadCommitted())!.document['$ailyProjectData']).toBeUndefined();
    const saved = JSON.parse((await store.readDerivedAbi(base.generation))!);
    expect(saved.$ailyProjectData.retained).toBe('recipe');
    saved.pages[0].viewState = { scale: 1, scrollX: 50, scrollY: -20 };
    disk.set('project.abi', JSON.stringify(saved)); roots().setFieldValue('local edit', 'TEXT');
    expect((await service.exportGeneration({ save: true })).publication.status).toBe('COMMITTED');
    expect(JSON.parse(disk.get('project.abi')!).$ailyProjectData).toEqual(saved.$ailyProjectData);
  });

  it('saves an existing old bare-writer marker upgrade without treating it as competing code', async () => {
    await baseline();
    const upgraded = { ...JSON.parse(disk.get('project.abi')!), $ailyProjectData: createProjectDataMarker() };
    disk.set('project.abi', JSON.stringify(upgraded));
    editor.getProjectAbiForSave = document => ({ ...document, $ailyProjectData: createProjectDataMarker() });
    roots().setFieldValue('local edit after upgrade', 'TEXT');
    expect((await service.exportGeneration({ save: true })).publication.status).toBe('COMMITTED');
    expect(JSON.parse(disk.get('project.abi')!).$ailyProjectData).toEqual(createProjectDataMarker());
    expect(disk.get('project.abs')).toContain('local edit after upgrade');
  });

  it('does not accept a missing resource while comparing an external representation change', async () => {
    await baseline(); const changed = JSON.parse(disk.get('project.abi')!);
    changed.pages[0].content.blocks.blocks[0].fields.TEXT = createAilyProjectDataValue({ $ailyData: {
      schemaVersion: 1, id: `sha256:${'0'.repeat(64)}`, codec: 'utf8-v1', logicalType: 'text',
      storage: 'raw-v1', rawLength: 6, storedLength: 6 } });
    disk.set('project.abi', JSON.stringify(changed)); roots().setFieldValue('local edit', 'TEXT');
    const before = [...disk];
    await expectAsync(service.exportGeneration({ save: true })).toBeRejectedWithError('missing resource');
    expectProgramFilesUnchanged(before); expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
  });

  it('retains byte CAS when disk changes after the layout-only comparison', async () => {
    await baseline();
    const layout = JSON.parse(disk.get('project.abi')!); layout.pages[0].viewState = { scale: 2, scrollX: 0, scrollY: 0 };
    disk.set('project.abi', JSON.stringify(layout)); roots().setFieldValue('local edit', 'TEXT');
    editor.prepareProjectCode.and.callFake(async (_guard, owner) => {
      disk.set('project.abi', '{"newExternalWriter":true}');
      return { revision: editor.captureProjectSnapshot(owner).revision, code: '', artifacts: null, blockCodeMapText: null };
    });
    await expectAsync(service.exportGeneration({ save: true })).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DISK_CONFLICT' }));
    expect(disk.get('project.abi')).toBe('{"newExternalWriter":true}');
    expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
  });

  it('does not adopt a changed committed pointer during an otherwise safe normal save', async () => {
    await baseline(); roots().setFieldValue('local edit', 'TEXT');
    const oldPointer = disk.get('committed.json')!;
    editor.prepareProjectCode.and.callFake(async (_guard, owner) => {
      disk.set('committed.json', JSON.stringify(JSON.parse(oldPointer), null, 2));
      return { revision: editor.captureProjectSnapshot(owner).revision, code: '', artifacts: null, blockCodeMapText: null };
    });
    await expectAsync(service.exportGeneration({ save: true })).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_BASELINE_STALE' }));
    expect(disk.get('committed.json')).toBe(JSON.stringify(JSON.parse(oldPointer), null, 2));
    expect(disk.has('prepared.json')).toBeFalse(); expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
  });

  const prepareLoadedNormalization = async () => {
    const originalContent = disk.get('project.abi')!;
    const normalized = await normalizeProjectDataDocument({ projectPath: scope.projectKey,
      document: JSON.parse(originalContent), originalContent, materialize: true }, {
      put: request => projectDataRuntime.put(request), flushPending: () => projectDataRuntime.flushPending(),
      collectReferences: () => [], validateReferences: async () => ({ valid: true, issues: [] }),
      resolve: ref => projectDataRuntime.resolve(ref),
    }, () => undefined, { existsSync: () => true } as any);
    expect(normalized.deferredNormalization).toBeDefined();
    expect(disk.get('project.abi')).toBe(originalContent);
    const preparation = await prepareAbsLoadNormalization(scope.projectKey, normalized.deferredNormalization!, port, () => undefined);
    expect(preparation.input).toBeDefined();
    editor.restoreProjectWorkspaceSnapshot(normalized.document);
    expect(bindAbsLoadNormalizationReadback(preparation.input!, editor.captureProjectSnapshot())).toBeTrue();
    spyOn(project, 'rememberLoadedProject');
    editor.prepareProjectCode.calls.reset(); editor.publishAbsContext.calls.reset();
    return { input: preparation.input!, document: normalized.document, originalContent };
  };

  it('publishes a native-readback load normalization through the journal and retains every original source', async () => {
    roots().setDisabledReason(true, 'MANUALLY_DISABLED'); roots().setCollapsed(true);
    const base = await baseline(), before = [...disk];
    const normalized = await prepareLoadedNormalization();
    const result = await project.publishLoadedNormalization(normalized.input);
    expect(result.status).toBe('COMMITTED');
    if (result.status !== 'COMMITTED') return;
    expect(result.generation).not.toBe(base.generation); expect(result.abiText).toBe(disk.get('project.abi'));
    const store = new AbsBaselineStore(port, scope), archive = await store.inspectRepair(result.generation);
    expect(archive.archive.disk).toEqual(normalized.input.expected.disk);
    expect(archive.archive.disk.abi).toBe(normalized.originalContent);
    expect(archive.archive.committed.pointer).toBe(new Map(before).get('committed.json'));
    expect(archive.archive.committed.baseline).toBe(new Map(before).get(absBaselineKey(base.generation)));
    expect(disk.get(absBaselineKey(base.generation))).toBe(new Map(before).get(absBaselineKey(base.generation)));
    expect(await store.readDerivedAbi(result.generation)).toBe(result.abiText);
    const root = JSON.parse(result.abiText).pages[0].content.blocks.blocks[0];
    const original = JSON.parse(normalized.originalContent).pages[0].content.blocks.blocks[0];
    expect(root).toEqual(original); expect(root.collapsed).toBeTrue(); expect(root.deletable).toBeFalse();
    expect(project.rememberLoadedProject).toHaveBeenCalledTimes(1);
    expect(editor.publishAbsContext).toHaveBeenCalledTimes(1);
    expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(project.publishPreparedSaveOutputs).not.toHaveBeenCalled();
    expect(await store.inspectPending()).toBeNull(); expect(gate.blocked).toBeFalse();
    roots().setFieldValue('after migrated load', 'TEXT');
    expect((await service.exportGeneration({ save: true })).publication.status).toBe('COMMITTED');
    expect(disk.get('project.abs')).toContain('after migrated load');
  });

  for (const conflict of ['draft', 'pending', 'disk', 'canvas', 'layout', 'viewport']) it(`retains ${conflict} appearing after normalization preparation`, async () => {
    await baseline(); const normalized = await prepareLoadedNormalization();
    if (conflict === 'draft') disk.set('project.abs', disk.get('project.abs')! + '\n# unapplied intent\n');
    if (conflict === 'pending') disk.set('prepared.json', disk.get('committed.json')!);
    if (conflict === 'disk') disk.set('project.abi', '{"newExternalWriter":true}');
    if (conflict === 'canvas') roots().setFieldValue('new local edit', 'TEXT');
    if (conflict === 'layout') roots().moveBy(25, 10);
    if (conflict === 'viewport') editor.setViewState({ scale: 1.5, scrollX: 25, scrollY: 0 });
    const before = [...disk];
    const result = await project.publishLoadedNormalization(normalized.input);
    expect(result.status).toBe('DEFERRED');
    if (result.status === 'DEFERRED') expect(result.recovery).toEqual(jasmine.objectContaining({
      tool: 'project_recover', arguments: { action: 'inspect', project: scope.projectKey } }));
    expect([...disk]).toEqual(before); expect(project.rememberLoadedProject).not.toHaveBeenCalled();
    expect(editor.publishAbsContext).not.toHaveBeenCalled(); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    if (conflict === 'canvas') expect(roots().getFieldValue('TEXT')).toBe('new local edit');
  });

  it('defers a viewport edit during asynchronous normalization preparation instead of acknowledging it as saved', async () => {
    await baseline(); const normalized = await prepareLoadedNormalization(), before = [...disk];
    const prepare = project.prepareSave.bind(project);
    spyOn(project, 'prepareSave').and.callFake(async (...args) => {
      const result = await prepare(...args); editor.setViewState({ scale: 1.25, scrollX: 150, scrollY: 0 }); return result;
    });
    expect((await project.publishLoadedNormalization(normalized.input)).status).toBe('DEFERRED');
    expect([...disk]).toEqual(before); expect(project.rememberLoadedProject).not.toHaveBeenCalled();
    expect(editor.captureProjectSnapshot().document.pages[0].viewState.scrollX).toBe(150);
    expect(gate.blocked).toBeFalse();
  });

  it('defers a viewport change between staging and the real pre-journal commit guard', async () => {
    await baseline(); const normalized = await prepareLoadedNormalization();
    const originalMirrors = { abi: disk.get('project.abi'), abs: disk.get('project.abs'),
      map: disk.get('project.abs.map.json'), pointer: disk.get('committed.json') };
    const withLock: AbsSyncStoragePort['withLock'] = port.withLock.bind(port);
    let archived = false, changed = false;
    spyOn(port, 'withLock').and.callFake(async <T>(operation: (storage: AbsSyncStorageAccess) => Promise<T>): Promise<T> => {
      const result = await withLock(operation);
      if ((result as any)?.key?.startsWith('recoveries/')) archived = true;
      else if (archived && !changed && result === undefined) {
        // The actual stage lock has exited. Commit still performs its real
        // async baseline/archive/disk reads before asserting native state.
        changed = true; editor.setViewState({ scale: 1.25, scrollX: 175, scrollY: 0 });
      }
      return result;
    });
    const result = await project.publishLoadedNormalization(normalized.input);
    expect(changed).toBeTrue(); expect(result.status).toBe('DEFERRED');
    if (result.status === 'DEFERRED') expect(result.code).toBe('ABS_LOAD_NORMALIZATION_READBACK_CHANGED');
    expect({ abi: disk.get('project.abi'), abs: disk.get('project.abs'),
      map: disk.get('project.abs.map.json'), pointer: disk.get('committed.json') }).toEqual(originalMirrors);
    expect(disk.has('prepared.json')).toBeFalse();
    expect(editor.captureProjectSnapshot().document.pages[0].viewState.scrollX).toBe(175);
    expect(project.rememberLoadedProject).not.toHaveBeenCalled(); expect(editor.publishAbsContext).not.toHaveBeenCalled();
    expect(gate.blocked).toBeFalse();
  });

  it('retains the source and journal when load normalization commits ABI but its ABS mirror fails', async () => {
    await baseline(); const normalized = await prepareLoadedNormalization(); failWrite = 'project.abs';
    const result = await project.publishLoadedNormalization(normalized.input);
    expect(result.status).toBe('DEFERRED'); expect(gate.blocked).toBeTrue();
    expect(project.rememberLoadedProject).not.toHaveBeenCalled(); expect(editor.publishAbsContext).not.toHaveBeenCalled();
    const store = new AbsBaselineStore(port, scope), pending = (await store.inspectPending())!;
    expect(pending.abiSaved).toBeTrue();
    expect((await store.inspectRepair(pending.generation)).archive.disk.abi).toBe(normalized.originalContent);
    failWrite = undefined;
    expect((await store.recover(() => undefined))!.status).toBe('COMMITTED');
    expect(gate.blocked).toBeTrue(); // Disk repair is not a forged native reload acknowledgement.
  });

  it('does not quarantine a confirmed pre-ABI normalization failure', async () => {
    await baseline(); const normalized = await prepareLoadedNormalization(); failWrite = 'project.abi';
    expect((await project.publishLoadedNormalization(normalized.input)).status).toBe('DEFERRED');
    expect(disk.get('project.abi')).toBe(normalized.originalContent); expect(gate.blocked).toBeFalse();
    expect((await new AbsBaselineStore(port, scope).inspectPending())!.status).toBe('NOT_COMMITTED');
    expect(project.rememberLoadedProject).not.toHaveBeenCalled();
  });

  it('reports a lost normalization commit receipt without repeating the load or fabricating clean state', async () => {
    await baseline(); const normalized = await prepareLoadedNormalization(); loseCommitReply = true;
    await expectAsync(project.publishLoadedNormalization(normalized.input))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_LOAD_NORMALIZATION_OUTCOME_UNKNOWN' }));
    expect(project.rememberLoadedProject).not.toHaveBeenCalled(); expect(editor.publishAbsContext).not.toHaveBeenCalled();
    const store = new AbsBaselineStore(port, scope), committed = (await store.loadCommitted())!;
    expect(committed.map.generation).not.toBe(normalized.input.expected.generation);
    expect((await store.inspectRepair(committed.map.generation)).archive.disk.abi).toBe(normalized.originalContent);
    expect(await store.inspectPending()).toBeNull(); expect(gate.blocked).toBeTrue();
    expect(editor.prepareProjectCode).not.toHaveBeenCalled();
  });

  it('rejects deletion of any protected type and new/dynamic shapes before native load', async () => {
    const base = await baseline(); const original = absJson(nativeState());
    for (const source of ['# ABS Schema: 2\n', base.source + '\ntext(TEXT="new")']) {
      await expectAsync(service.applyGeneration(source, base.generation)).toBeRejected();
    }
    await expectAsync(service.applyGeneration(base.source.replace('abs_sync_root(', 'other_root('), base.generation)).toBeRejected();
    await expectAsync(service.applyGeneration(splitAbsState(base.source).program.trimEnd() + ' @extra:{"shape":2}\n', base.generation))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_RUNTIME_SHAPE_UNSUPPORTED' }));
    expect(absJson(nativeState())).toBe(original); expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
  });

  it('externalizes an edited large text and validates native readback against its full materialized value', async () => {
    const base = await baseline(); const large = '通用文本😀'.repeat(8000);
    const result = await service.applyGeneration(base.source.replace('TEXT="before"', `TEXT=${JSON.stringify(large)}`), base.generation);
    expect(result.publication.status).toBe('COMMITTED'); expect(roots().getFieldValue('TEXT')).toBe(large);
    expect(disk.get('project.abs')).toContain('$ailyProjectDataValue'); expect(disk.get('project.abi')!.length).toBeLessThan(5000);
  });

  it('a missing resource fails before clearing the existing workspace', async () => {
    const base = await baseline();
    const ref = createAilyProjectDataValue({ $ailyData: { schemaVersion: 1, id: ('sha256:' + '0'.repeat(64)) as `sha256:${string}`,
      codec: 'utf8-v1', logicalType: 'text', storage: 'raw-v1', rawLength: 50000, storedLength: 50000 } });
    await expectAsync(service.applyGeneration(base.source.replace('TEXT="before"', `TEXT=${JSON.stringify(ref)}`), base.generation)).toBeRejected();
    expect(roots().getFieldValue('TEXT')).toBe('before'); expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
  });

  it('complete readback rejects a library changing requested fields and restores the full original state', async () => {
    const base = await baseline(); const original = absJson(nativeState());
    editor.prepareProjectCode.and.callFake(async () => { roots().setFieldValue('library changed', 'TEXT'); return null; });
    await expectAsync(apply(base)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_READBACK_MISMATCH' }));
    expect(absJson(nativeState())).toBe(original); expect(disk.has('project.abi')).toBeTrue(); expect(gate.blocked).toBeFalse();
    expect(editor.restoreProjectWorkspaceSnapshot.calls.mostRecent().args[2]).toEqual(JSON.parse(original).blocks.blocks.map(block => block.id));
    expect(editor.requestWorkspaceVisualRefresh).toHaveBeenCalledTimes(1);
  });

  it('does not allow Generator model additions to bypass complete state verification', async () => {
    const base = await baseline();
    editor.prepareProjectCode.and.callFake(async () => { editor.workspace.getVariableMap().createVariable('unexpected'); return null; });
    await expectAsync(apply(base)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_READBACK_MISMATCH' }));
    expect(editor.workspace.getAllVariables()).toEqual([]); expect(roots().getFieldValue('TEXT')).toBe('before');
  });

  it('does not let complete active-workspace readback hide changes to an inactive page', async () => {
    const base = await baseline();
    editor.prepareProjectCode.and.callFake(async () => { editor.mutateOtherPage(); return null; });
    await expectAsync(apply(base)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_PROJECT_ENVELOPE_CHANGED' }));
    expect(disk.has('project.abi')).toBeTrue();
  });

  it('external ABI conflict before commit restores memory but never overwrites external bytes', async () => {
    const base = await baseline(); const originalPrepare = project.prepareSave.bind(project);
    spyOn(project, 'prepareSave').and.callFake(async (...args) => { const prepared = await originalPrepare(...args); disk.set('project.abi', '{"external":true}'); return prepared; });
    expect((await apply(base)).publication.status).toBe('CONFLICT');
    expect(roots().getFieldValue('TEXT')).toBe('before'); expect(disk.get('project.abi')).toBe('{"external":true}');
  });

  it('post-ABI mirror failure keeps the applied state, permits disk-only inspection/recovery, and never clears quarantine', async () => {
    const base = await baseline(); failWrite = 'project.abs';
    const result = await apply(base); expect(result.publication.status).toBe('MIRROR_PENDING'); expect(result.requiresReload).toBeTrue();
    expect(roots().getFieldValue('TEXT')).toBe('after'); expect(gate.blocked).toBeTrue();
    const abi = disk.get('project.abi'); expect((await service.inspectRecovery())!.abiSaved).toBeTrue();
    failWrite = undefined;
    expect((await service.recoverGeneration())!.status).toBe('COMMITTED'); expect(disk.get('project.abi')).toBe(abi);
    expect(await service.recoverGeneration()).toBeNull(); expect(gate.blocked).toBeTrue();
    expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
  });

  it('an unknown commit acknowledgement never triggers workspace rollback', async () => {
    const base = await baseline(); loseCommitReply = true;
    await expectAsync(apply(base)).toBeRejectedWithError('lost commit acknowledgement');
    expect(roots().getFieldValue('TEXT')).toBe('after'); expect(gate.blocked).toBeTrue();
    expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
  });

  it('a definite pre-ABI failure restores memory and can be explicitly abandoned without deleting its baseline', async () => {
    const base = await baseline(); failWrite = 'project.abi';
    const result = await apply(base); expect(result.publication.status).toBe('NOT_COMMITTED');
    expect(roots().getFieldValue('TEXT')).toBe('before'); expect(gate.blocked).toBeFalse();
    expect((await service.inspectRecovery())!.abiSaved).toBeFalse();
    expect((await service.recoverGeneration())!.status).toBe('NOT_COMMITTED');
    await service.abandonGeneration(result.publication.generation);
    expect(await service.inspectRecovery()).toBeNull();
    expect(disk.has(`baselines/${result.publication.generation}.json`)).toBeTrue(); expect(disk.has('project.abi')).toBeTrue();
  });

  it('a failed rollback is reported and quarantined, never automatically retried', async () => {
    const base = await baseline();
    editor.prepareProjectCode.and.callFake(async () => { roots().setFieldValue('changed', 'TEXT'); return null; });
    editor.restoreProjectWorkspaceSnapshot.and.throwError('restore failed');
    await expectAsync(apply(base)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_ROLLBACK_FAILED' }));
    expect(gate.blocked).toBeTrue(); expect(editor.restoreProjectWorkspaceSnapshot).toHaveBeenCalledTimes(1);
  });

  it('restores event grouping/undo policy without manufacturing serialized block flags', async () => {
    const base = await baseline(); const oldGroup = Blockly.Events.getGroup(), oldUndo = Blockly.Events.getRecordUndo();
    Blockly.Events.setGroup('caller-group'); Blockly.Events.setRecordUndo(false);
    try {
      await apply(base);
      expect(Blockly.Events.getGroup()).toBe('caller-group'); expect(Blockly.Events.getRecordUndo()).toBeFalse();
      expect(roots().isDeletable()).toBeFalse(); expect(Blockly.Events.isEnabled()).toBeTrue();
    } finally { Blockly.Events.setGroup(oldGroup); Blockly.Events.setRecordUndo(oldUndo); }
  });

  it('post-commit derived output failure is a warning, not a source rollback', async () => {
    const base = await baseline(); (project.publishPreparedSaveOutputs as jasmine.Spy).and.rejectWith(new Error('header disk full'));
    const result = await apply(base);
    expect(result.publication.status).toBe('COMMITTED'); expect(result.warnings.length).toBe(1);
    expect(result.derivedOutputs).toEqual(jasmine.objectContaining({ published: false, code: 'PROJECT_DERIVED_OUTPUT_PENDING', error: 'header disk full' }));
    expect(roots().getFieldValue('TEXT')).toBe('after'); expect(gate.blocked).toBeFalse();
    expect(editor.requestWorkspaceVisualRefresh).toHaveBeenCalledTimes(1);
  });

  for (const publicationFailure of [false, true]) it('reports a caught generator failure after committed apply, publication failure=' + publicationFailure, async () => {
    const { tools, request, source } = await wireBase();
    const validated: any = await tools.execute('abs_validate', request, source);
    expect(validated.ok).toBeTrue();
    editor.prepareProjectCode.and.callFake(async (_assertCurrent, lease) => ({
      revision: editor.captureProjectSnapshot(lease).revision, code: null, artifacts: null, blockCodeMapText: null,
      error: '[BLOCKLY_GENERATOR_MISSING] missing generator fixture',
    }));
    if (publicationFailure) (project.publishPreparedSaveOutputs as jasmine.Spy).and.rejectWith(new Error('header write failed'));
    const result: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validated.receipt }, source);
    expect(result.ok).toBeTrue(); expect(result.publication.status).toBe('COMMITTED');
    expect(result.receipt.validation.scope).toBe('complete-generation');
    expect(result.derivedOutputs.published).toBeFalse(); expect(result.derivedOutputs.code).toBe('PROJECT_CODE_GENERATION_FAILED');
    expect(result.derivedOutputs.error).toContain('missing generator fixture');
    expect(result.warnings.length).toBe(publicationFailure ? 2 : 1);
    if (publicationFailure) expect(result.derivedOutputs.error).toContain('header write failed');
    expect(disk.get('project.abs')).toBeDefined(); expect(roots().getFieldValue('TEXT')).toBe('wire edit');
    expect(gate.blocked).toBeFalse(); expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
  });

  for (const missing of ['null', 'empty-error']) it('does not certify generated artifacts for a missing preparation: ' + missing, async () => {
    const { tools, request, source } = await wireBase();
    const validated: any = await tools.execute('abs_validate', request, source);
    editor.prepareProjectCode.and.callFake(async (_assertCurrent, lease) => missing === 'null' ? null : {
      revision: editor.captureProjectSnapshot(lease).revision, code: null, artifacts: null, blockCodeMapText: null, error: '',
    });
    const result: any = await tools.execute('abs_apply', { version: 2, requestId: request.requestId, validation: validated.receipt }, source);
    expect(result.ok).toBeTrue(); expect(result.publication.status).toBe('COMMITTED');
    expect(result.derivedOutputs).toEqual(jasmine.objectContaining({ published: false, code: 'PROJECT_CODE_GENERATION_FAILED' }));
    expect(result.derivedOutputs.error).toContain('did not produce code'); expect(result.warnings.length).toBe(1);
    expect(roots().getFieldValue('TEXT')).toBe('wire edit'); expect(gate.blocked).toBeFalse();
  });

  it('keeps an attempted generator failure visible when an unchanged ABS baseline is reused', async () => {
    const base = await baseline(), before = [...disk];
    editor.prepareProjectCode.and.resolveTo(null);
    const result = await service.exportGeneration({ save: true, reuseCurrent: true });
    expect(result.reused).toBeTrue(); expect(result.publication.generation).toBe(base.generation);
    expect(result.derivedOutputs).toEqual(jasmine.objectContaining({ published: false, code: 'PROJECT_CODE_GENERATION_FAILED' }));
    expect(result.warnings.length).toBe(1); expectProgramFilesUnchanged(before);
  });

  it('queued work is bound to its original page/project/runtime, not a later activation', async () => {
    const pending = service.exportGeneration(); project.currentProjectPath = 'D:/new-project';
    await expectAsync(pending).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_CONTEXT_STALE' }));
    expect(disk.size).toBe(0);
  });

  it('an asynchronous preparation edit is retained rather than rolled back as an import', async () => {
    const base = await baseline();
    (projectDataRuntime.prepareValue as jasmine.Spy).and.callFake(async () => { roots().setFieldValue('later edit', 'TEXT'); });
    await expectAsync(apply(base)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_REVISION_STALE' }));
    expect(roots().getFieldValue('TEXT')).toBe('later edit'); expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
  });

  it('publishes selection context only for committed generations, not preview or uncertain saves', async () => {
    await service.exportGeneration({ publish: false });
    expect(editor.publishAbsContext).not.toHaveBeenCalled();
    const base = await baseline();
    expect(editor.publishAbsContext).toHaveBeenCalledTimes(1);
    failWrite = 'project.abs';
    expect((await apply(base)).requiresReload).toBeTrue();
    expect(editor.publishAbsContext).toHaveBeenCalledTimes(1);
  });

  it('queues direct Agent mutations behind export and rejects stale queued owners', async () => {
    const adapter = new BlocklyEditorAutomationAdapter(project as any, editor);
    let release!: () => void;
    (projectDataRuntime.flushPending as jasmine.Spy).and.returnValue(new Promise<void>(resolve => release = resolve));
    const exporting = service.exportGeneration();
    const mutate = jasmine.createSpy('mutation').and.resolveTo('done');
    const pending = adapter.runWorkspaceOperation(mutate);
    await Promise.resolve(); expect(mutate).not.toHaveBeenCalled();
    release(); await exporting; expect(await pending).toBe('done');
    const stale = adapter.runWorkspaceOperation(mutate); project.currentProjectPath = 'D:/other';
    await expectAsync(stale).toBeRejectedWithError(/stale/);
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it('blocks direct workspace access during a lease and invalidates queued board reconfiguration', async () => {
    const adapter = new BlocklyEditorAutomationAdapter(project as any, editor);
    const lease = editor.acquireWorkspaceEditLease();
    expect(() => adapter.getWorkspace()).toThrow();
    lease.release(); expect(adapter.getWorkspace()).toBe(editor.workspace);
    const runtime = new BlocklyGeneratorRuntimeService();
    runtime.activate({ mode: 'arduino', getWorkspace: () => editor.workspace });
    try {
      const mutate = jasmine.createSpy('mutate').and.resolveTo();
      const pending = adapter.runWorkspaceOperation(mutate); runtime.updateBoardConfig({ pins: [99] });
      await expectAsync(pending).toBeRejectedWithError(/stale/); expect(mutate).not.toHaveBeenCalled();
    } finally { runtime.destroy(); }
  });

  for (const mode of ['export', 'apply']) it(`rejects inactive-page edits during ${mode} preparation before loading`, async () => {
    const base = await baseline(), clear = spyOn(editor.workspace, 'clear').and.callThrough();
    (projectDataRuntime.prepareValue as jasmine.Spy).and.callFake(async () => editor.mutateOtherPage());
    await expectAsync(mode === 'export' ? service.exportGeneration() : apply(base))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_REVISION_STALE' }));
    expect(clear).not.toHaveBeenCalled(); expect(disk.get('project.abs')).toBe(base.source);
    expect(gate.blocked).toBeFalse();
  });

  it('holds queued saves through chunk loading, readback and committed publication', async () => {
    renderWorkspace(); const base = await baseline();
    let queued: Promise<void> | undefined;
    const saving = jasmine.createSpy('queuedSave').and.callFake(async () => {
      expect(roots().getFieldValue('TEXT')).toBe('after');
      expect(disk.get('project.abs')).toContain('TEXT="after"');
    });
    const result = await apply(base, { chunk: true, onProgress: () => {
      queued ??= editor.runProjectOperation(saving);
      expect(saving).not.toHaveBeenCalled();
    } });
    expect(result.publication.status).toBe('COMMITTED');
    expect(queued).toBeDefined(); await queued; expect(saving).toHaveBeenCalledTimes(1);
  });

  describe('explicit existing block state coordinator', () => {
    for (const id of ['x'.repeat(300), 'x'.repeat(512), '😀'.repeat(256)]) {
      it('saves an exact inspected native ID without truncation, preserving state and protection: ' + id.length + ' UTF-16 units', async () => {
        const state = nativeState(); state.blocks.blocks[0].id = id;
        Blockly.serialization.workspaces.load(state, editor.workspace);
        const live = editor.workspace.getBlockById(id)!;
        live.setDisabledReason(true, 'LIBRARY_RULE');
        const original = editor.captureProjectSnapshot().document;
        const base = await baseline();
        const inspection = await service.setBlockState({ version: 2, requestId: 'state-id-request-0001',
          action: 'inspect', blockTypes: ['abs_sync_root'] });
        expect(inspection.instances[0].blockId).toBe(id); expect(inspection.expectedGeneration).toBe(base.generation);
        const result = await service.setBlockState({ version: 2, requestId: 'state-id-request-0002', action: 'update',
          expectedGeneration: inspection.expectedGeneration,
          changes: [{ blockId: inspection.instances[0].blockId, disabled: true, collapsed: true }] });
        expect(result.ok).toBeTrue(); expect(result.publication.status).toBe('COMMITTED');
        expect(result.receipt.states[0].blockId).toBe(id);
        expect(editor.workspace.getBlockById(id)).toBe(live); expect(live.isDeletable()).toBeFalse();
        expect([...live.getDisabledReasons()]).toEqual(['LIBRARY_RULE', 'MANUALLY_DISABLED']);
        const savedDocument = JSON.parse(disk.get('project.abi')!), saved = composeBlocklyPage(savedDocument, 'main');
        expect(saved.blocks.blocks[0].id).toBe(id); expect(saved.blocks.blocks[0].data).toBe('opaque');
        expect(saved.blocks.blocks[0].fields.TEXT).toBe('before');
        expect(saved.blocks.blocks[0].deletable).toBeFalse(); expect(saved.blocks.blocks[0].movable).toBeFalse();
        expect(saved.blocks.blocks[0].collapsed).toBeTrue(); expect(saved.blocks.blocks[0].disabledReasons).toEqual(['LIBRARY_RULE', 'MANUALLY_DISABLED']);
        expect(savedDocument.sharedModel).toEqual(original.sharedModel); expect(savedDocument.pages[1]).toEqual(original.pages[1]);
        expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled(); expect(gate.blocked).toBeFalse();
      });
    }

    it('rejects a mixed over-limit batch before native setters, persistence or generation work', async () => {
      const base = await baseline(), before = [...disk], live = roots();
      const setter = spyOn(live, 'setDisabledReason').and.callThrough();
      await expectAsync(Promise.resolve().then(() => service.setBlockState({ version: 2, requestId: 'state-id-request-0001', action: 'update',
        expectedGeneration: base.generation, changes: [{ blockId: 'protected', disabled: true },
          { blockId: 'x'.repeat(513), collapsed: true }] })))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_BLOCK_STATE_ID_LIMIT', publication: { status: 'NOT_COMMITTED' } }));
      expect(setter).not.toHaveBeenCalled(); expect([...disk]).toEqual(before);
      expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(gate.blocked).toBeFalse();
    });

    const stateRequest = (generation: string, changes = [{ blockId: 'protected', disabled: true, collapsed: true }]) => ({
      version: 2, requestId: 'state-request-000001', action: 'update', expectedGeneration: generation, changes,
    });
    const inspectState = () => service.setBlockState({ version: 2, requestId: 'state-request-000001',
      action: 'inspect', blockIds: ['protected'] });
    const firstState = (expectedCanvas: string) => service.setBlockState({ version: 2, requestId: 'state-request-000002',
      action: 'update', expectedCanvas, changes: [{ blockId: 'protected', disabled: true }] });

    it('discovers live IDs before a first export without probing broken providers, flushing or writing', async () => {
      const root = roots(), field = new Blockly.FieldDropdown(() => [['Alpha', 'A']]);
      root.appendDummyInput('DYNAMIC_OPTIONS').appendField(field, 'MODE');
      const provider = spyOn(field, 'getOptions').and.throwError('first export provider failure');
      const before = [...disk], result = await inspectState();
      expect(result.ok).toBeTrue(); expect(result.baseline.status).toBe('missing');
      expect(result.expectedGeneration).toBeUndefined(); expect(result.expectedCanvas).toEqual(jasmine.any(String));
      expect(result.receipt.expectedCanvas).toBe(result.expectedCanvas);
      expect(result.instances[0].blockId).toBe('protected'); expect(result.instances[0].sourceRange).toBeUndefined();
      expect(provider).not.toHaveBeenCalled(); expect(projectDataRuntime.flushPending).not.toHaveBeenCalled();
      expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect([...disk]).toEqual(before);
    });

    for (const existingAbi of [false, true]) it('bootstraps the first generation only after explicit inspected disable, existing ABI=' + existingAbi, async () => {
      const root = roots(), field = new Blockly.FieldDropdown(() => [['Alpha', 'A']]);
      root.appendDummyInput('DYNAMIC_OPTIONS').appendField(field, 'MODE');
      const provider = spyOn(field, 'getOptions').and.throwError('first export provider failure');
      if (existingAbi) disk.set('project.abi', absJson(editor.captureProjectSnapshot().document));
      const oldAbi = disk.get('project.abi') ?? null;
      disk.set('project.abs', 'old unapplied user draft');
      const inspection = await inspectState(), result = await firstState(inspection.expectedCanvas);
      expect(result.ok).toBeTrue(); expect(result.publication.status).toBe('COMMITTED');
      expect(result.receipt.expectedCanvas).toBe(inspection.expectedCanvas); expect(result.receipt.expectedGeneration).toBeUndefined();
      expect(result.receipt.inputAbiHash).toBe(oldAbi === null ? null : await hashAbsText(oldAbi));
      expect(result.receipt.output.binding.generation).toEqual(jasmine.any(String));
      expect(provider).not.toHaveBeenCalled(); expect(root.isEnabled()).toBeFalse(); expect(root.isDeletable()).toBeFalse();
      expect(roots()).toBe(root); expect(disk.get('project.abs')).toContain('@disabled');
      const baselineRecord = JSON.parse(disk.get(absBaselineKey(result.receipt.output.binding.generation))!);
      expect(baselineRecord.inputAbs).toBe('old unapplied user draft');
      expect(result.draftArchive).toEqual(jasmine.objectContaining({ generation: result.receipt.output.binding.generation,
        baseGeneration: null, origin: 'initial-baseline' }));
      const recoveredDraft = await service.readArchivedDraft(result.draftArchive.generation);
      expect(recoveredDraft.abs).toBe('old unapplied user draft'); expect(recoveredDraft.baseGeneration).toBeNull();
      expect(recoveredDraft.hash).toBe(await hashAbsText('old unapplied user draft'));
      expect((await new AbsBaselineStore(port, scope).loadCommitted())!.map.generation).toBe(result.receipt.output.binding.generation);
      expect(gate.blocked).toBeFalse();
    });

    for (const changed of ['canvas', 'disk', 'inactive-page']) it('rejects a stale first-baseline inspection before native mutation: ' + changed, async () => {
      const inspection = await inspectState(), root = roots();
      if (changed === 'canvas') root.setFieldValue('later user edit', 'TEXT');
      if (changed === 'disk') disk.set('project.abs', 'later external draft');
      if (changed === 'inactive-page') editor.mutateOtherPage();
      const before = [...disk];
      await expectAsync(firstState(inspection.expectedCanvas)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_BLOCK_STATE_INSPECTION_STALE' }));
      expect(root.isEnabled()).toBeTrue(); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
      expect([...disk]).toEqual(before); expect(gate.blocked).toBeFalse();
    });

    it('returns states from the same canvas boundary as its token after asynchronous disk inspection', async () => {
      const read = port.read.bind(port);
      spyOn(port, 'read').and.callFake(async key => {
        if (key === 'project.abs') roots().setCollapsed(true);
        return read(key);
      });
      const result = await inspectState();
      expect(result.instances[0].collapsed).toBeTrue(); expect(result.expectedCanvas).toEqual(jasmine.any(String));
    });

    it('rejects a token after the declarative catalog changes even when the canvas and runtime epoch do not', async () => {
      const result = await inspectState();
      declare({ type: 'state_later_catalog', message0: 'new definition', previousStatement: null });
      await expectAsync(firstState(result.expectedCanvas)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_BLOCK_STATE_INSPECTION_STALE' }));
      expect(roots().isEnabled()).toBeTrue(); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    });

    for (const bad of ['orphan-map', 'invalid-pointer']) it('still inspects live state but never grants bootstrap authority for ' + bad, async () => {
      disk.set(bad === 'orphan-map' ? 'project.abs.map.json' : 'committed.json', '{}');
      const before = [...disk], result = await inspectState();
      expect(result.ok).toBeTrue(); expect(result.instances[0].blockId).toBe('protected');
      expect(result.baseline.status).toBe('unavailable'); expect(result.expectedCanvas).toBeUndefined();
      expect(result.expectedGeneration).toBeUndefined(); expect([...disk]).toEqual(before);
    });

    it('restores a definitely uncommitted first state change and exposes its journal without granting another token', async () => {
      const inspection = await inspectState(), root = roots(); failWrite = 'project.abi';
      const result = await firstState(inspection.expectedCanvas);
      expect(result.ok).toBeFalse(); expect(result.publication.status).toBe('NOT_COMMITTED');
      expect(result.application).toBe('ROLLED_BACK'); expect(root.isEnabled()).toBeTrue();
      expect(disk.has('project.abi')).toBeFalse(); expect(gate.blocked).toBeFalse();
      failWrite = undefined;
      const next = await inspectState();
      expect(next.ok).toBeTrue(); expect(next.expectedCanvas).toBeDefined();
      expect(next.expectedCanvas).not.toBe(inspection.expectedCanvas); expect(next.instances[0].blockId).toBe('protected');
      expect(result.saveReceipt.state).toBe('completed'); expect(result.publication.status).toBe('NOT_COMMITTED');
      expect(await service.inspectRecovery()).toBeNull();
    });

    it('does not advertise ordinary generated sources as first-baseline draft archives', async () => {
      const base = await baseline();
      await expectAsync(service.readArchivedDraft(base.generation)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DRAFT_ARCHIVE_MISSING' }));
      const result = await service.setBlockState(stateRequest(base.generation));
      expect(result.draftArchive).toBeUndefined();
      await expectAsync(service.readArchivedDraft(result.receipt.output.binding.generation))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DRAFT_ARCHIVE_MISSING' }));
    });
    it('inspects exact live IDs and committed locations without publishing or generating', async () => {
      const base = await baseline(), before = [...disk];
      const result = await service.setBlockState({ version: 2, requestId: 'state-request-000001', action: 'inspect', blockIds: ['protected'], limit: 1 });
      expect(result.ok).toBeTrue(); expect(result.expectedGeneration).toBe(base.generation);
      expect(result.instances).toEqual([jasmine.objectContaining({ blockId: 'protected', type: 'abs_sync_root', manualDisabled: false, collapsed: false })]);
      expect(result.instances[0].sourceRange.start).toBeGreaterThanOrEqual(0);
      expect([...disk]).toEqual(before); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    });
    it('commits manual/collapse changes, keeps library reasons and preserves native instances and protection', async () => {
      roots().setDisabledReason(true, 'LIBRARY_RULE');
      const base = await baseline(), root = roots();
      const result = await service.setBlockState(stateRequest(base.generation));
      expect(result.ok).toBeTrue(); expect(result.projectSaved).toBeTrue(); expect(result.partial).toBeFalse();
      expect(result.publication.status).toBe('COMMITTED'); expect(result.receipt.output.binding.generation).not.toBe(base.generation);
      expect(result.receipt.beforeStates[0].disabledReasons).toEqual(['LIBRARY_RULE']);
      expect(result.receipt.states[0]).toEqual(jasmine.objectContaining({ manualDisabled: true, collapsed: true, disabledReasons: ['LIBRARY_RULE', 'MANUALLY_DISABLED'] }));
      expect(result.receipt.output.binding.abiHash).toBe(await hashAbsText(disk.get('project.abi')!));
      expect(result.receipt.output.binding.mapHash).toBe(await hashAbsText(disk.get('project.abs.map.json')!));
      expect(result.abs).toBe(disk.get('project.abs')); expect(result.abs).toContain('@disabled');
      expect(roots()).toBe(root); expect(roots().isDeletable()).toBeFalse();
      expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled(); expect(gate.blocked).toBeFalse();
      const saved = composeBlocklyPage(JSON.parse(disk.get('project.abi')!), 'main');
      expect(saved.blocks.blocks[0]['collapsed']).toBeTrue(); expect(saved.blocks.blocks[0]['disabledReasons']).toEqual(['LIBRARY_RULE', 'MANUALLY_DISABLED']);
    });
    it('persists clearing only the manual reason without claiming the library-disabled block is enabled', async () => {
      roots().setDisabledReason(true, 'LIBRARY_RULE'); roots().setDisabledReason(true, 'MANUALLY_DISABLED');
      const base = await baseline();
      const result = await service.setBlockState(stateRequest(base.generation, [{ blockId: 'protected', disabled: false, collapsed: false }]));
      expect(result.ok).toBeTrue(); expect(result.receipt.states[0]).toEqual(jasmine.objectContaining({ manualDisabled: false, disabled: true, disabledReasons: ['LIBRARY_RULE'] }));
      expect(roots().isEnabled()).toBeFalse(); expect(gate.blocked).toBeFalse();
    });
    it('lets an explicit disable bypass a broken active dropdown provider without executing or retaining its side effects', async () => {
      const root = roots(), field = new Blockly.FieldDropdown(() => [['Alpha', 'A'], ['Beta', 'B']]);
      root.appendDummyInput('DYNAMIC_OPTIONS').appendField(field, 'MODE'); root.setCollapsed(true);
      const base = await baseline(), beforeText = root.getFieldValue('TEXT');
      expect(root.isEnabled()).toBeTrue(); expect(root.getDisabledReasons().size).toBe(0);
      const provider = spyOn(field, 'getOptions').and.callFake(() => {
        root.setFieldValue('unowned option-provider mutation', 'TEXT');
        throw new Error('active dropdown provider fixture');
      });
      const result = await service.setBlockState({ version: 2, requestId: 'state-request-000001', action: 'update',
        expectedGeneration: base.generation, changes: [{ blockId: 'protected', disabled: true }] });
      expect(result.ok).toBeTrue(); expect(result.publication.status).toBe('COMMITTED'); expect(result.projectSaved).toBeTrue();
      expect(provider).not.toHaveBeenCalled(); expect(root.getFieldValue('TEXT')).toBe(beforeText); expect(root.isCollapsed()).toBeTrue();
      expect([...root.getDisabledReasons()]).toEqual(['MANUALLY_DISABLED']);
      expect(result.receipt.beforeStates[0]).toEqual(jasmine.objectContaining({ disabledReasons: [], collapsed: true }));
      expect(result.receipt.states[0]).toEqual(jasmine.objectContaining({ disabledReasons: ['MANUALLY_DISABLED'], collapsed: true }));
      expect(composeBlocklyPage(JSON.parse(disk.get('project.abi')!), 'main').blocks.blocks[0].fields.TEXT).toBe(beforeText);
      expect(roots()).toBe(root); expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled(); expect(gate.blocked).toBeFalse();
    });
    it('preserves committed evidence when only derived output publication fails', async () => {
      const base = await baseline(); (project.publishPreparedSaveOutputs as jasmine.Spy).and.rejectWith(new Error('derived header fixture'));
      const result = await service.setBlockState(stateRequest(base.generation));
      expect(result.ok).toBeFalse(); expect(result.partial).toBeTrue(); expect(result.projectSaved).toBeTrue();
      expect(result.publication.status).toBe('COMMITTED'); expect(result.requiresReload).toBeFalse();
      expect(result.receipt.output.binding.abiHash).toBe(await hashAbsText(disk.get('project.abi')!));
      expect(result.abs).toBe(disk.get('project.abs')); expect(result.receipt.states[0].manualDisabled).toBeTrue();
      expect(roots().getDisabledReasons().has('MANUALLY_DISABLED')).toBeTrue(); expect(gate.blocked).toBeFalse();
    });
    it('does not start when the requested generation is stale', async () => {
      const base = await baseline(), before = [...disk];
      await expectAsync(service.setBlockState(stateRequest('old-generation'))).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_BASELINE_STALE' }));
      expect([...disk]).toEqual(before); expect(roots().isCollapsed()).toBeFalse(); expect(roots().isEnabled()).toBeTrue();
      expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(gate.blocked).toBeFalse();
    });
    it('does not overwrite an unapplied ABS candidate to change block state', async () => {
      const base = await baseline(); disk.set('project.abs', base.source + '\n# unapplied old candidate');
      const before = [...disk];
      await expectAsync(service.setBlockState(stateRequest(base.generation))).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_SOURCE_CONFLICT' }));
      expect([...disk]).toEqual(before); expect(roots().isCollapsed()).toBeFalse(); expect(roots().isEnabled()).toBeTrue();
      expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(gate.blocked).toBeFalse();
    });
    it('preflights every protected target before touching an earlier editable target', async () => {
      editor.workspace.getBlockById('child').setEditable(false);
      const base = await baseline(), before = [...disk];
      await expectAsync(service.setBlockState(stateRequest(base.generation, [
        { blockId: 'protected', disabled: true, collapsed: false }, { blockId: 'child', disabled: true, collapsed: false },
      ]))).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_STATE_EDIT_FORBIDDEN' }));
      expect([...disk]).toEqual(before); expect(roots().isEnabled()).toBeTrue(); expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    });
    it('restores only tracked state after native setter failure, without rebuilding the canvas', async () => {
      const base = await baseline(), before = [...disk], root = roots();
      spyOn(root, 'setCollapsed').and.callFake(value => { if (value) throw new Error('native setter fixture'); });
      const result = await service.setBlockState(stateRequest(base.generation));
      expect(result.ok).toBeFalse(); expect(result.application).toBe('ROLLED_BACK');
      for (const [key, value] of before) expect(disk.get(key)).toBe(value);
      expect([...disk.keys()].filter(key => !before.some(([old]) => old === key)).every(key => key === 'operation.json' || key.startsWith('recoveries/'))).toBeTrue();
      expect(result.saveReceipt.state).toBe('completed'); expect(result.publication.status).toBe('NOT_COMMITTED');
      expect(roots()).toBe(root); expect(root.isEnabled()).toBeTrue(); expect(root.isCollapsed()).toBeFalse();
      expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled(); expect(gate.blocked).toBeFalse();
    });
    it('quarantines an unowned setter callback instead of claiming complete rollback or discarding its edit', async () => {
      const base = await baseline(), before = [...disk], root = roots(), child = editor.workspace.getBlockById('child');
      const setCollapsed = root.setCollapsed.bind(root);
      spyOn(root, 'setCollapsed').and.callFake(value => {
        setCollapsed(value);
        if (value) { child.setFieldValue(99, 'NUM'); throw new Error('unowned callback fixture'); }
      });
      const result = await service.setBlockState(stateRequest(base.generation));
      expect(result.ok).toBeFalse(); expect(result.application).toBe('UNKNOWN');
      expect(result.requiresReload).toBeTrue(); expect(result.partial).toBeTrue(); expect(result.rollbackError).toBeDefined();
      for (const [key, value] of before) expect(disk.get(key)).toBe(value);
      expect([...disk.keys()].filter(key => !before.some(([old]) => old === key)).every(key => key === 'operation.json' || key.startsWith('recoveries/'))).toBeTrue();
      expect(JSON.parse(disk.get('operation.json')!).state).toBe('pending');
      expect(roots()).toBe(root); expect(root.isEnabled()).toBeTrue(); expect(root.isCollapsed()).toBeFalse();
      expect(child.getFieldValue('NUM')).toBe(99); expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
      expect(gate.blocked).toBeTrue();
    });
    it('does not adopt a foreign committed generation as the state operation save baseline across its CAS boundary', async () => {
      const base = await baseline(), store = new AbsBaselineStore(port, scope), committed = (await store.loadCommitted())!;
      const foreignWorkspace = composeBlocklyPage(JSON.parse(disk.get('project.abi')!), 'main');
      foreignWorkspace.blocks.blocks[0].fields.TEXT = 'foreign saved program';
      const document = replaceBlocklyPageWorkspace(JSON.parse(disk.get('project.abi')!), 'main', foreignWorkspace, () => undefined);
      const abi = absJson(document), generation = 'foreign-state-generation';
      const projection = await createAbsProjection(foreignWorkspace, { document, scope, generation,
        baselineRef: absBaselineKey(generation), savedAbiHash: await hashAbsText(abi), contracts: committed.contracts });
      const exportInContext = (service as any).exportInContext.bind(service);
      spyOn(service as any, 'exportInContext').and.callFake(async (...args: any[]) => {
        const expected = await store.captureDisk();
        await store.stage({ projection, mode: 'import', inputAbs: expected.abs!, abi, expected });
        const foreign = await store.commit(generation, () => {}, async (text, hash, storage) => {
          expect(await storage.replace('project.abi', hash, text)).toBeTrue();
        });
        expect(foreign.status).toBe('COMMITTED');
        return exportInContext(...args);
      });
      const result = await service.setBlockState(stateRequest(base.generation));
      expect(result.ok).toBeFalse(); expect(result.code).toBe('ABS_DISK_CONFLICT'); expect(result.application).toBe('UNKNOWN');
      expect(result.requiresReload).toBeTrue(); expect(gate.blocked).toBeTrue();
      expect(disk.get('project.abi')).toBe(abi); expect(disk.get('project.abs')).toBe(projection.abs);
      expect(JSON.parse(disk.get('project.abs.map.json')!).generation).toBe(generation);
      expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled();
    });
    it('rolls back tracked state after a definite pre-ABI publication failure while preserving its journal', async () => {
      const base = await baseline(), root = roots(), abi = disk.get('project.abi'); failWrite = 'project.abi';
      const result = await service.setBlockState(stateRequest(base.generation));
      expect(result.ok).toBeFalse(); expect(result.publication.status).toBe('NOT_COMMITTED');
      expect(roots()).toBe(root); expect(root.isEnabled()).toBeTrue(); expect(root.isCollapsed()).toBeFalse();
      expect(disk.get('project.abi')).toBe(abi); expect(await service.inspectRecovery()).toBeNull();
      expect(result.saveReceipt.state).toBe('completed'); expect(result.publication.status).toBe('NOT_COMMITTED');
      expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled(); expect(gate.blocked).toBeFalse();
    });
    it('does not undo an unknown commit acknowledgement or claim that the state change was cancelled', async () => {
      const base = await baseline(), root = roots(); loseCommitReply = true;
      const result = await service.setBlockState(stateRequest(base.generation));
      expect(result.ok).toBeFalse(); expect(result.application).toBe('UNKNOWN'); expect(result.requiresReload).toBeTrue();
      expect(root.getDisabledReasons().has('MANUALLY_DISABLED')).toBeTrue(); expect(root.isCollapsed()).toBeTrue();
      expect(roots()).toBe(root); expect(editor.restoreProjectWorkspaceSnapshot).not.toHaveBeenCalled(); expect(gate.blocked).toBeTrue();
    });
  });

  describe('S4 default project authoring readiness', () => {
    const savedCanvas = () => disk.set('project.abi', absJson(editor.captureProjectSnapshot().document));
    const foreignBaseline = async () => {
      const foreign = { ...scope, projectKey: 'D:/original' }, store = new AbsBaselineStore(port, foreign);
      const document = editor.captureProjectSnapshot().document, abi = absJson(document), generation = 's4-foreign';
      const projection = await createAbsProjection(composeBlocklyPage(document, foreign.pageId), { document,
        scope: foreign, generation, baselineRef: absBaselineKey(generation), savedAbiHash: await hashAbsText(abi) });
      await store.stage({ projection, mode: 'import', abi, inputAbs: projection.abs, expected: await store.captureDisk() });
      await store.commit(generation, () => {}, async (text, hash, storage) => {
        expect(await storage.replace('project.abi', hash, text)).toBeTrue();
      });
      return { document, abi, generation, source: projection.abs };
    };
    it('bootstraps only a pristine saved canvas through the existing publisher before preparing migration', async () => {
      savedCanvas(); const originalAbi = disk.get('project.abi'), root = roots();
      const prepared = await service.prepareWorkspaceModeMigration();
      expect(prepared.ok).toBeTrue(); expect('migration' in prepared).toBeTrue();
      expect('migrationDeferred' in prepared).toBeFalse();
      const committed = await new AbsBaselineStore(port, scope).readCommittedSnapshot();
      expect(committed).not.toBeNull(); expect(committed!.abi).toBe(disk.get('project.abi'));
      expect(absJson(JSON.parse(disk.get('project.abi')!))).toBe(originalAbi); expect(disk.get('project.abs')).toContain('TEXT="before"');
      expect(disk.has('workspace-mode.json')).toBeFalse();
      expect(roots()).toBe(root); expect(root.isDeletable()).toBeFalse(); expect(root.data).toBe('opaque');
      expect(gate.busy).toBeFalse();
    });
    it('binds block identity recovery to the current unchecked snapshot and refuses pending writers', async () => {
      const tools = new AbsGenerationToolsService(service);
      const apply = jasmine.createSpy('identity repair').and.callFake(() => {
        expect(held).toBeTrue();
        expect(gate.busy).toBeTrue();
        return 1;
      });
      const issue = { kind: 'duplicate', blockId: 'dormant', locations: [] };
      let snapshot = 'original';
      editor.inspectBlockIdentityRecovery = owner => {
        gate.assertAvailable(owner);
        return { snapshot, issues: [issue], apply };
      };
      const inspect = async () => await tools.blockIdentityRecovery(scope.projectKey, { action: 'inspect' }) as any;
      const repair = async (token: string) => tools.blockIdentityRecovery(scope.projectKey, { action: 'repair', token });
      const original = await inspect();
      expect(original.status).toBe('repairable');
      expect(original.token).toMatch(/^[a-f0-9]{64}$/);
      expect(original.issues).toEqual([issue]);
      snapshot = 'newer';
      const stale = jasmine.objectContaining({ ok: false, code: 'BLOCKLY_IDENTITY_REPAIR_STALE' });
      expect(await repair(original.token)).toEqual(stale);
      const current = await inspect();
      disk.set('prepared.json', 'existing writer');
      expect(await repair(current.token)).toEqual(stale);
      expect(apply).not.toHaveBeenCalled();
      expect(disk.get('prepared.json')).toBe('existing writer');
      disk.delete('prepared.json');
      expect(await repair(current.token)).toEqual(stale);
      const fresh = await inspect();
      expect(await repair(fresh.token)).toEqual(jasmine.objectContaining({ ok: true, status: 'repaired', changed: 1 }));
      expect(await repair(fresh.token)).toEqual(stale);
      expect(apply).toHaveBeenCalledTimes(1);
      expect(disk.size).toBe(0);
      expect(gate.blocked).toBeFalse();
    });
    it('refreshes only clean companions when the saved canvas advances before overlay migration', async () => {
      savedCanvas();
      const first: any = await service.prepareWorkspaceModeMigration();
      const oldMap = disk.get('project.abs.map.json');
      roots().setFieldValue('new saved text', 'TEXT');
      savedCanvas();
      const saved = disk.get('project.abi');
      roots().setFieldValue('unsaved edit', 'TEXT');
      const deferred: any = await service.prepareWorkspaceModeMigration();
      expect(deferred.migrationDeferred.reason).toBe('saved-working-differs');
      expect(disk.get('project.abs.map.json')).toBe(oldMap);
      roots().setFieldValue('new saved text', 'TEXT');
      const refreshed: any = await service.prepareWorkspaceModeMigration();
      expect(refreshed.migration.accepted.accepted.generation).not.toBe(first.migration.accepted.accepted.generation);
      expect(disk.get('project.abi')).toBe(saved);
      expect(disk.get('project.abs')).toContain('new saved text');
    });
    it('edits and saves from the live canvas while overlay migration is deferred', async () => {
      roots().setFieldValue('old baseline', 'TEXT');
      savedCanvas(); await service.prepareWorkspaceModeMigration();
      roots().setFieldValue('disk version', 'TEXT');
      savedCanvas();
      disk.set('project.abi', disk.get('project.abi')! + '  \n');
      rememberSavedCanvas();
      const clean: any = await service.prepareWorkspaceModeMigration();
      expect(clean.migrationDeferred.reason).toBe('source-projection-present');
      expect(disk.get('project.abi')!.endsWith('  \n')).toBeTrue();
      roots().setFieldValue('before', 'TEXT');
      const prepared: any = await service.prepareWorkspaceModeMigration();
      expect(prepared.migrationDeferred.reason).toBe('saved-working-differs');
      const capture = await service.captureWorkingCandidate([], true);
      expect(capture.abs).toContain('TEXT="before"');
      expect(disk.get('project.abi')).toContain('disk version');
      const source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
      const workingCandidate = await retainWorkingCandidate(capture, source);
      disk.set('project.abs', source);
      const request = await service.bindWorkingCandidate(source, { version: 2, requestId: crypto.randomUUID(),
        workingCandidate, candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } } as any);
      const validation = await service.validateGeneration(source, request);
      const result = await service.applyGeneration(source, validation.base.generation, {}, validation);
      expect(result.publication.status).toBe('COMMITTED');
      expect(roots().getFieldValue('TEXT')).toBe('candidate A');
      expect(disk.get('project.abi')).toContain('candidate A');
    });

    it('regenerates a stale public map before the first verified workspace migration', async () => {
      savedCanvas();
      const original: any = await service.prepareWorkspaceModeMigration();
      const map = disk.get('project.abs.map.json')!;
      const oldMap = absJson({ ...JSON.parse(map), projectionVersion: 'abs-v2.preview.4' });
      disk.set('project.abs.map.json', oldMap);
      editor.prepareProjectCode.calls.reset();
      const prepared: any = await service.prepareWorkspaceModeMigration();

      expect(prepared.migration).toEqual(original.migration);
      expect(disk.get('project.abs.map.json')).toBe(map);
      const retained = [...disk].find(([key]) => key.startsWith('recoveries/map-'));
      expect(JSON.parse(retained![1]).map).toBe(oldMap);
      expect(editor.prepareProjectCode).not.toHaveBeenCalled();
    });
    it('repairs a stale map without applying an independent local ABS draft', async () => {
      savedCanvas();
      await service.prepareWorkspaceModeMigration();
      const originalMap = disk.get('project.abs.map.json'), abi = disk.get('project.abi');
      const badMap = '{"olderMap":true}', draft = disk.get('project.abs')! + '\r\n# pending draft';
      disk.set('project.abs.map.json', badMap); disk.set('project.abs', draft);
      const prepared: any = await new AbsGenerationToolsService(service).workspaceMigration('prepare', { version: 1, action: 'prepare_workspace_migration' });
      expect(prepared.ok).withContext(JSON.stringify(prepared)).toBeTrue();
      expect(prepared.migration.host.author.hash).toBe(await hashAbsText(draft));
      expect(disk.get('project.abs.map.json')).toBe(originalMap);
      expect(disk.get('project.abs')).toBe(draft); expect(disk.get('project.abi')).toBe(abi);
      expect([...disk].some(([key, value]) => key.startsWith('recoveries/map-') && JSON.parse(value).map === badMap)).toBeTrue();
      expect(roots().getFieldValue('TEXT')).toBe('before');
    });
    for (const badMap of ['missing', 'invalid JSON', 'invalid UTF-8'] as const) {
      it(`automatically prepares a copied project with a retained draft and ${badMap} map`, async () => {
        const original = await foreignBaseline(), expected = disk.get(absBaselineKey(original.generation));
        // An independently edited source need not parse to be preserved.
        const draft = '\uFEFF' + original.source + '\r\ntext_print(\r\n';
        disk.set('project.abs', draft);
        const bytes = Uint8Array.of(0xc3, 0x28, 0xff);
        if (badMap === 'missing') disk.delete('project.abs.map.json');
        if (badMap === 'invalid JSON') disk.set('project.abs.map.json', '{broken copied map');
        if (badMap === 'invalid UTF-8') unreadableMirrors.set('project.abs.map.json', bytes);
        const tools = new AbsGenerationToolsService(service);
        const prepared: any = await tools.workspaceMigration('prepare', { version: 1, action: 'prepare_workspace_migration' });
        expect(prepared.ok).withContext(JSON.stringify(prepared)).toBeTrue();
        const binding = prepared.migration.accepted.accepted;
        expect(binding.scope).toEqual(scope); expect(binding.generation).not.toBe(original.generation);
        const restored: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(),
          action: 'read_draft', generation: binding.generation });
        expect(restored.ok).toBeTrue(); expect(restored.draft.abs).toBe(draft);
        expect(restored.draft.hash).toBe(await hashAbsText(draft));
        expect(restored.draft.baseGeneration).toBe(original.generation);
        expect(disk.get(absBaselineKey(original.generation))).toBe(expected);
        expect(disk.get('project.abi')).toBe(original.abi); expect(disk.get('project.abs')).toBe(original.source);
        if (badMap === 'invalid UTF-8') expect(rawArchives.get('project.abs.map.json')).toEqual(bytes);
        else expect([...disk].some(([key, value]) => key.startsWith('recoveries/map-')
          && JSON.parse(value).map === (badMap === 'missing' ? null : '{broken copied map'))).toBeTrue();
        const capture = await service.captureWorkingCandidate();
        expect(capture.published?.scope).toEqual(scope); expect(capture.published?.absHash).toBe(await hashAbsText(original.source));
        expect(roots().getFieldValue('TEXT')).toBe('before');
      });
    }
    const rememberSavedCanvas = () => {
      window['fs'].readFileSync = () => disk.get('project.abi');
      editor.getProjectAbiForSave = (document = editor.captureProjectSnapshot().document) => document;
      project.rememberLoadedProject(scope.projectKey, disk.get('project.abi')!, editor.captureProjectSnapshot().document);
    };
    for (const mode of ['manual', 'background', 'ambiguous', 'pending', 'still invalid'] as const) {
      it(`checks duplicate ID recovery before publication (${mode})`, async () => {
        savedCanvas(); await service.prepareWorkspaceModeMigration(); rememberSavedCanvas();
        roots().setFieldValue('latest edit', 'TEXT');
        if (mode === 'pending') disk.set('prepared.json', 'other writer');
        const before = [...disk];
        const capture = editor.captureProjectSnapshot;
        let invalid = true;
        editor.captureProjectSnapshot = owner => {
          if (invalid) throw new BlocklyProjectModelError('BLOCKLY_DUPLICATE_ID', 'duplicate', ['conflict']);
          return capture(owner);
        };
        const apply = jasmine.createSpy('repair').and.callFake(() => {
          expect(held).toBeTrue(); expect(gate.busy).toBeTrue();
          invalid = mode === 'still invalid';
          return 1;
        });
        editor.inspectBlockIdentityRecovery = owner => {
          gate.assertAvailable(owner);
          return { issues: [], snapshot: '', apply: mode === 'ambiguous' ? undefined : apply };
        };
        const request = { version: 2 as const, requestId: `pub2-${crypto.randomUUID()}`, operation: 'project_save' as const };
        expect(await project.hasUnsavedChanges()).toBeTrue();
        expect(apply).not.toHaveBeenCalled();
        const saving = project.save(scope.projectKey, request, mode === 'background');
        if (mode === 'manual' || mode === 'background') {
          expect((await saving).projectSaved).toBeTrue();
          const receipt = (await service.observeNativeSave(scope.projectKey, request))!.saveReceipt;
          expect(receipt.requestId).toBe(request.requestId);
          expect(receipt.state).toBe('completed');
          expect(JSON.parse(disk.get('project.abi')!).pages[0].content.blocks.blocks[0].fields.TEXT).toBe('latest edit');
        } else {
          await expectAsync(saving).toBeRejectedWith(jasmine.objectContaining({ code: 'BLOCKLY_DUPLICATE_ID' }));
          expect([...disk]).toEqual(before);
        }
        expect(apply).toHaveBeenCalledTimes(mode === 'ambiguous' || mode === 'pending' ? 0 : 1);
      });
    }
    for (const [key, background] of [['project.abs', false], ['project.abs.map.json', false], ['project.abs.map.json', true]] as const) {
      it(`saves unsaved Working and retains invalid ${key} bytes (${background ? 'background' : 'foreground'})`, async () => {
        savedCanvas(); await service.prepareWorkspaceModeMigration(); rememberSavedCanvas();
        const bytes = Uint8Array.of(0xff, 0xc3, 0x28);
        const draft = key === 'project.abs.map.json' && !background && disk.get('project.abs')! + '\r\n# unsaved ABS author';
        if (draft) disk.set('project.abs', draft);
        unreadableMirrors.set(key, bytes);
        roots().setFieldValue('unsaved authorship', 'TEXT');
        const request = { version: 2 as const, requestId: `pub2-${crypto.randomUUID()}`, operation: 'project_save' as const };
        const saved = await project.save(scope.projectKey, request, background);
        expect(saved.projectSaved).toBeTrue();
        expect(rawArchives.get(key)).toEqual(bytes);
        expect(JSON.parse(disk.get('project.abi')!).pages[0].content.blocks.blocks[0].fields.TEXT).toBe('unsaved authorship');
        const receipt = await service.observeNativeSave(scope.projectKey, request);
        expect(receipt?.saveReceipt.requestId).toBe(request.requestId);
        expect(receipt?.saveReceipt.state).toBe('completed');
        expect(receipt?.result?.['projectSaved']).toBeTrue();
        if (draft) {
          const generation = JSON.parse(disk.get('project.abs.map.json')!).generation;
          expect((await service.readArchivedDraft(generation)).abs).toBe(draft);
        }
      });
    }
    for (const blocker of ['external ABI', 'prepared writer'] as const) {
      it(`does not repair unreadable mirrors against a ${blocker}`, async () => {
        savedCanvas(); await service.prepareWorkspaceModeMigration(); rememberSavedCanvas();
        const key = 'project.abs.map.json', bytes = Uint8Array.of(0xff, 0xc3, 0x28);
        unreadableMirrors.set(key, bytes);
        if (blocker === 'external ABI') {
          const outside = JSON.parse(disk.get('project.abi')!);
          outside.pages[0].content.blocks.blocks[0].fields.TEXT = 'external change';
          disk.set('project.abi', absJson(outside));
        } else disk.set('prepared.json', 'original writer marker');
        roots().setFieldValue('unsaved authorship', 'TEXT');
        const before = [...disk];
        const request = { version: 2 as const, requestId: `pub2-${crypto.randomUUID()}`, operation: 'project_save' as const };
        await expectAsync(project.save(scope.projectKey, request)).toBeRejectedWith(jasmine.objectContaining({
          code: blocker === 'external ABI' ? 'ABS_DUAL_EDIT_CONFLICT' : 'ABS_TRANSACTION_PENDING',
        }));
        expect([...disk]).toEqual(before); expect(unreadableMirrors.get(key)).toBe(bytes);
        expect(rawArchives.size).toBe(0); expect(roots().getFieldValue('TEXT')).toBe('unsaved authorship');
      });
    }
    it('uses the acknowledged native load when first migration sees the same legacy ABI bytes', async () => {
      const loaded = editor.captureProjectSnapshot().document;
      const legacy = absJson({ ...loaded, metadata: 'legacy normalized during load' });
      disk.set('project.abi', legacy);
      window['fs'].readFileSync = () => disk.get('project.abi');
      editor.getProjectAbiForSave = (document = editor.captureProjectSnapshot().document) => document;
      project.rememberLoadedProject(scope.projectKey, legacy, loaded);
      spyOn(editor, 'normalizeProjectAbi').and.callFake(input => {
        if (input.metadata === 'legacy normalized during load') throw new Error('Legacy disk identities require load conversion.');
        return input;
      });

      const ready = await service.prepareWorkspaceModeMigration();
      expect(ready.ok).toBeTrue();
      expect('migration' in ready).toBeTrue();
      const accepted = await new AbsBaselineStore(port, scope).readCommittedSnapshot();
      expect(absJson(JSON.parse(accepted!.abi!))).toBe(absJson(loaded));
      expect(disk.get('project.abi')).toBe(accepted!.abi!);
      expect(disk.has('workspace-mode.json')).toBeFalse();
    });
    it('does not bootstrap a different Working view from an acknowledged legacy load', async () => {
      const loaded = editor.captureProjectSnapshot().document, legacy = absJson({ ...loaded, metadata: 'legacy' });
      disk.set('project.abi', legacy);
      window['fs'].readFileSync = () => disk.get('project.abi');
      editor.getProjectAbiForSave = (document = editor.captureProjectSnapshot().document) => document;
      project.rememberLoadedProject(scope.projectKey, legacy, loaded);
      roots().setFieldValue('unsaved after opening', 'TEXT');
      const before = [...disk];
      const reply: any = await service.prepareWorkspaceModeMigration();
      expect(reply.migrationDeferred).toEqual({ version: 1, reason: 'saved-working-differs' });
      expect([...disk]).toEqual(before);
    });
    it('defers a dirty canvas without changing an unbound ABS companion', async () => {
      savedCanvas();
      disk.set('project.abs', '# preserved original draft');
      disk.set('project.abs.map.json', '{"old":"map"}');
      roots().setFieldValue('unsaved current view', 'TEXT'); const before = [...disk];
      const dirty = await service.prepareWorkspaceModeMigration();
      expect((dirty as any).migrationDeferred).toEqual({ version: 1, reason: 'saved-working-differs' });
      expect([...disk]).toEqual(before); expect(roots().getFieldValue('TEXT')).toBe('unsaved current view');
      expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(gate.busy).toBeFalse();
    });
    for (const variant of ['known mirror', 'old ABI hash', 'edited legacy ABS', 'only ABS', 'unknown companions'] as const) {
      it(`establishes the first accepted generation from saved ABI with ${variant} retained as needed`, async () => {
        savedCanvas();
        const legacy = '# ABS Schema: 2\nroot(TEXT="before")\n';
        const original = variant === 'known mirror' || variant === 'old ABI hash' ? legacy : legacy.replace('before', 'unsubmitted');
        const map = variant === 'only ABS' ? null : variant === 'unknown companions' ? '{"unrecognized":"author map"}' : absJson({
          schemaVersion: 1, absSchemaVersion: 2, projectionVersion: 'abs-v2.preview.4', generation: 'legacy',
          baselineRef: absBaselineKey('legacy'), scope, baseAbsHash: await hashAbsText(legacy), nodes: [], symbols: [],
          savedAbiHash: variant === 'old ABI hash' ? await hashAbsText('other ABI') : await hashAbsText(absJson(JSON.parse(disk.get('project.abi')!))),
        });
        disk.set('project.abs', original);
        if (map !== null) disk.set('project.abs.map.json', map);
        const prepared: any = await service.prepareWorkspaceModeMigration();
        expect(prepared.ok).toBeTrue();
        expect(prepared.migration).toBeDefined();
        const store = new AbsBaselineStore(port, scope);
        const accepted = await store.readCommittedSnapshot();
        const generation = accepted!.projection.map.generation;
        expect(disk.get('project.abs')).toContain('TEXT="before"');
        expect(disk.get('project.abs')).not.toContain('unsubmitted');
        expect(roots().getFieldValue('TEXT')).toBe('before');
        if (variant === 'known mirror') {
          await expectAsync(store.readArchivedDraft(generation)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DRAFT_ARCHIVE_MISSING' }));
        } else {
          const draft = await store.readArchivedDraft(generation);
          expect(draft).toEqual(jasmine.objectContaining({ origin: 'legacy-mirrors', baseGeneration: null, abs: original }));
          expect(prepared.draftArchive).toEqual(jasmine.objectContaining({ generation, hash: draft.hash, bytes: draft.bytes }));
          expect(await service.inspectGeneration()).toEqual(jasmine.objectContaining({ draftArchive: prepared.draftArchive }));
          expect(JSON.parse(disk.get(absBaselineKey(generation))!).inputMap).toBe(map);
        }
      });
    }
    it('rejects a legacy companion refresh against independently changed saved ABI', async () => {
      savedCanvas();
      const loaded = editor.captureProjectSnapshot().document;
      const original = disk.get('project.abi')!;
      window['fs'].readFileSync = () => disk.get('project.abi');
      editor.getProjectAbiForSave = (document = editor.captureProjectSnapshot().document) => document;
      project.rememberLoadedProject(scope.projectKey, original, loaded);
      const changed = JSON.parse(original);
      changed.pages[0].content.blocks.blocks[0].fields.TEXT = 'different on disk';
      disk.set('project.abi', absJson(changed));
      disk.set('project.abs', 'unknown companion bytes');
      const before = [...disk];
      await expectAsync(service.exportGeneration()).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DUAL_EDIT_CONFLICT' }));
      expectProgramFilesUnchanged(before);
      expect(roots().getFieldValue('TEXT')).toBe('before');
    });
    it('keeps verified readiness deferrals distinct from corrupt metadata and failed publications', async () => {
      savedCanvas(); await baseline();
      const store = new AbsBaselineStore(port, scope), current = (await store.readCommittedSnapshot())!;
      const projection = await createAbsProjection(current.projection.workspace, { document: current.projection.document,
        contracts: current.projection.contracts, generation: 's4-export-only', baselineRef: absBaselineKey('s4-export-only'),
        scope, savedAbiHash: current.projection.map.savedAbiHash });
      await store.stage({ projection, mode: 'export', abi: null, inputAbs: current.projection.abs, expected: await store.captureDisk() });
      await store.commit('s4-export-only', () => {}, async () => { throw Error('An export must not write ABI'); });
      const before = [...disk];
      const unavailable = await service.prepareWorkspaceModeMigration();
      expect((unavailable as any).migrationDeferred).toEqual({ version: 1, reason: 'saved-program-unavailable' });
      expect([...disk]).toEqual(before);
      disk.set('committed.json', '{"broken":true}'); const corrupt = [...disk];
      await expectAsync(service.prepareWorkspaceModeMigration()).toBeRejected(); expect([...disk]).toEqual(corrupt);
      disk.clear(); savedCanvas(); failWrite = 'prepared.json';
      await expectAsync(service.prepareWorkspaceModeMigration()).toBeRejectedWithError('injected write failure');
      expect(disk.has('workspace-mode.json')).toBeFalse(); expect(disk.has('project.abs')).toBeFalse();
      expect(gate.busy).toBeFalse();
    });
    it('rebinds a verified moved project before its first proof and keeps the exact original draft', async () => {
      const original = await foreignBaseline(), draft = '\uFEFF' + original.source + '\r\n# retained draft\r\n';
      const originalGeneration = disk.get(absBaselineKey(original.generation));
      disk.set('project.abs', draft);
      const prepared: any = await service.prepareWorkspaceModeMigration();
      expect(prepared.ok).toBeTrue(); expect(prepared.migrationDeferred).toBeUndefined();
      const binding = prepared.migration.accepted.accepted;
      expect(binding.scope).toEqual(scope); expect(binding.generation).not.toBe(original.generation);
      expect(prepared.migration.host.expected.committedHash).toBe(await hashAbsText(disk.get('committed.json')!));
      expect(prepared.migration.host.workingDocumentHash).toBe(await hashAbsText(absJson(original.document)));
      const store = new AbsBaselineStore(port, scope), retained = await store.readArchivedDraft(binding.generation);
      expect(retained.baseGeneration).toBe(original.generation); expect(retained.abs).toBe(draft);
      expect(retained.hash).toBe(await hashAbsText(draft));
      expect(disk.get(absBaselineKey(original.generation))).toBe(originalGeneration);
      expect(disk.get('project.abi')).toBe(original.abi); expect(disk.has('workspace-mode.json')).toBeFalse();
      expect(editor.prepareProjectCode).not.toHaveBeenCalled();

      const after = [...disk];
      expect(await service.prepareWorkspaceModeMigration()).toEqual(prepared);
      expect([...disk]).toEqual(after);
    });
    it('restores an outdated public map in a copied project before rebinding the original generation', async () => {
      const original = await foreignBaseline(), oldMap = absJson({ projectionVersion: 'abs-v2.preview.4', generation: 'overwritten' });
      disk.set('project.abs.map.json', oldMap);
      expect(await service.inspectGeneration()).toEqual(jasmine.objectContaining({
        diagnostics: jasmine.objectContaining({ status: 'rebind-required' }),
      }));
      const prepared: any = await service.prepareWorkspaceModeMigration();
      expect(prepared.ok).toBeTrue();
      expect(prepared.migration.accepted.accepted.scope).toEqual(scope);
      expect(prepared.migration.accepted.accepted.generation).not.toBe(original.generation);
      expect(disk.get('project.abs')).toBe(original.source);
      expect(disk.get('project.abi')).toBe(original.abi);
      expect([...disk].filter(([key]) => key.startsWith('recoveries/map-')).some(([, value]) => JSON.parse(value).map === oldMap)).toBeTrue();
    });
    it('prepares a copied project-v1 without replaying engine selection or replacing its author draft', async () => {
      const original = await foreignBaseline(), draft = '\uFEFF' + original.source + '\r\n# copied author draft\r\n';
      const mode = absJson({ version: 1, mode: 'project-v1' });
      disk.set('workspace-mode.json', mode); disk.set('project.abs', draft);
      const unresolved = await absWorkspaceProtocol(scope.projectKey, { version: 1 }, () => {}, port);
      expect((unresolved as any).code).toBe('ABS_WORKSPACE_MODE_UNINITIALIZED');

      const prepared: any = await service.prepareWorkspaceModeMigration();
      expect(prepared.ok).toBeTrue();
      expect(prepared.protocol.workspaceModeBinding.accepted.scope).toEqual(scope);
      expect(prepared.migration).toBeUndefined();
      expect(disk.get('workspace-mode.json')).toBe(mode);
      expect(disk.get('project.abi')).toBe(original.abi);
      expect(disk.get('project.abs')).toBe(draft);
      expect(editor.prepareProjectCode).not.toHaveBeenCalled();

      const after = [...disk];
      const fromAlias = await absWorkspaceProtocol('D:/original-alias', { version: 1 }, () => {}, port);
      expect(fromAlias).toEqual(prepared);
      expect([...disk]).toEqual(after);
    });
    it('does not rebind a moved project with an unverified saved program or a prepared History migration', async () => {
      const original = await foreignBaseline();
      disk.set('project.abi', original.abi.replace('"TEXT":"before"', '"TEXT":"elsewhere"'));
      const competing = [...disk];
      await expectAsync(service.prepareWorkspaceModeMigration())
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_WORKSPACE_MIGRATION_CONFLICT' }));
      expect([...disk]).toEqual(competing);

      disk.set('project.abi', original.abi);
      disk.set('history-workspace.json', absJson({ executionMigration: { phase: 'prepared' } }));
      const pending = [...disk];
      await expectAsync(service.prepareWorkspaceModeMigration())
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_WORKSPACE_MIGRATION_PENDING' }));
      expect([...disk]).toEqual(pending);
    });
    it('leaves a newer author draft untouched when the migration observation changes before recovery', async () => {
      const original = await foreignBaseline(), competing = original.source + '\n# concurrent author draft';
      const expected = [...disk];
      const fs = window['fs'], open = fs.openProjectSyncStorage.bind(fs);
      let locks = 0;
      fs.openProjectSyncStorage = async (path, check) => {
        const access = await open(path, check);
        return { ...access, withLock: operation => {
          if (++locks === 2) disk.set('project.abs', competing);
          return access.withLock(operation);
        } };
      };
      await expectAsync(service.prepareWorkspaceModeMigration())
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_WORKSPACE_MIGRATION_OBSERVATION_STALE' }));
      expect([...disk]).toEqual(expected.map(([key, text]) => [key, key === 'project.abs' ? competing : text]));
    });
  });

  describe('project-v1 author tree', () => {
    const select = () => disk.set('workspace-mode.json', absJson({ version: 1, mode: 'project-v1' }));
    const validateTrackedAuthorEdits = async (capture: Awaited<ReturnType<typeof service.captureWorkingCandidate>>, author: string,
      edits: AbsSourceEdit[], trackedAuthorRestore?: boolean) => {
      let source = author;
      for (const edit of [...edits].reverse()) source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
      const workingCandidate = await retainWorkingCandidate(capture, source, { source: author, edits, trackedAuthorRestore });
      disk.set('project.abs', source);
      const bound = await service.bindWorkingCandidate(source, { version: 2, requestId: crypto.randomUUID(), workingCandidate,
        candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength },
      } as any);
      return { source, validation: await service.validateGeneration(source, bound) };
    };
    const applyTrackedAuthorEdit = async (capture: Awaited<ReturnType<typeof service.captureWorkingCandidate>>, author: string,
      edit: AbsSourceEdit, trackedAuthorRestore?: boolean) => {
      const { source, validation } = await validateTrackedAuthorEdits(capture, author, [edit], trackedAuthorRestore);
      const result = await service.applyGeneration(source, validation.base.generation, {}, validation);
      expect(result.publication.status).toBe('COMMITTED');
      return source;
    };
    for (const checkpoint of ['clean restored', 'dirty restored', 'pending'] as const) {
      it(`saves the latest canvas with a missing projection only when its runtime checkpoint is safe (${checkpoint})`, async () => {
        select();
        const saved = editor.captureProjectSnapshot().document;
        const abi = absJson(saved);
        const draft = '# Keep the independently authored draft';
        disk.set('project.abi', abi);
        disk.set('project.abs', draft);
        window['fs'].readFileSync = () => disk.get('project.abi');
        editor.getProjectAbiForSave = (document = editor.captureProjectSnapshot().document) => document;
        project.rememberLoadedProject(scope.projectKey, abi, saved);
        const journal = new AbsOperationJournal(port, scope.projectKey);
        const check = () => {};
        if (checkpoint === 'dirty restored') roots().setFieldValue('unsaved before runtime rebuild', 'TEXT');
        const id = await journal.begin({ kind: 'runtime-rebuild', document: editor.captureProjectSnapshot().document,
          disk: { abi, abs: draft, map: null } }, check);
        if (checkpoint !== 'pending') await journal.restored(id, check);
        const retained = [...disk];
        roots().setFieldValue('edited while compiling', 'TEXT');
        const request = { version: 2 as const, requestId: `pub2-${crypto.randomUUID()}`, operation: 'project_save' as const };

        if (checkpoint !== 'clean restored') {
          await expectAsync(project.save(scope.projectKey, request))
            .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_TRANSACTION_PENDING' }));
          expect([...disk]).toEqual(retained);
          expect(roots().getFieldValue('TEXT')).toBe('edited while compiling');
          return;
        }

        const result = await project.save(scope.projectKey, request);
        expect(result.projectSaved).toBeTrue();
        expect(disk.get('project.abi')).toContain('edited while compiling');
        expect(disk.get('project.abs')).toBe(draft);
        expect(disk.get('project.abs.map.json')).toBeDefined();
        const receipt = await service.observeNativeSave(scope.projectKey, request, port.executor!.hostPid!);
        expect(receipt?.saveReceipt.state).toBe('completed');
        expect(receipt?.result?.['projectSaved']).toBeTrue();
        expect(disk.get(`recoveries/operation-${id}.json`)).toBeDefined();
      });
    }

    it('acknowledges an unchanged author-tree save without creating another immutable generation', async () => {
      await baseline(); select();
      const first = await service.exportGeneration({ save: true });
      const before = [...disk.keys()].filter(key => key.startsWith('baselines/'));
      const next = await service.exportGeneration({ save: true });
      expect(next.reused).toBeTrue();
      expect(next.publication.generation).toBe(first.publication.generation);
      expect(next.publication.abiSaved).toBeFalse();
      expect(next.publication.acceptedSource?.authorSource.pending).toBeFalse();
      expect([...disk.keys()].filter(key => key.startsWith('baselines/'))).toEqual(before);
    });
    it('acknowledges an unchanged author-tree save with a separately retained draft', async () => {
      await baseline(); select();
      const draft = disk.get('project.abs')! + '\n# pending edit';
      disk.set('project.abs', draft);
      const saved = await service.exportGeneration({ save: true });
      const next = await service.exportGeneration({ save: true });
      expect(next.reused).toBeTrue();
      expect(next.publication.generation).toBe(saved.publication.generation);
      expect(next.publication.absMirrored).toBeFalse();
      expect(next.publication.acceptedSource?.authorSource.pending).toBeTrue();
      expect(disk.get('project.abs')).toBe(draft);
      disk.set('project.abs', draft + ' after saving');
      expect((await service.exportGeneration({ save: true })).reused).toBeFalsy();
    });

    it('publishes a merged canvas edit to the submitted primary ABS without consuming a later draft', async () => {
      const base = await baseline(); select();
      editor.workspace.getBlockById('child').setFieldValue('720', 'NUM');
      await service.exportGeneration({ save: true });
      const source = base.source.replace('TEXT="before"', 'TEXT="candidate"');
      disk.set('project.abs', source);
      const result = await priorityApply(base, source);
      expect(result.publication.status).toBe('COMMITTED');
      const merged = (await service.captureWorkingCandidate()).authorSource!.text!;
      expect(merged).toContain('720');
      expect(merged).toContain('TEXT="candidate"');
      const later = merged.replace('720', '721');
      disk.set('project.abs', later);
      const read = await service.captureWorkingCandidate();
      expect(read.authorSource!.text).toBe(later);
      expect(read.abs).toContain('720');
      expect(editor.workspace.getBlockById('child').getFieldValue('NUM')).toBe(720);
    });
    const captureWithUnchangedAuthorState = async (repeated = 0) => {
      const replay = enableNative();
      let options: [string, string][] = [['Port A', 'A'], ['Port B', 'B']];
      Blockly.Blocks['abs_origin_port'] = { init() {
        this.appendDummyInput().appendField(new Blockly.FieldDropdown(() => options), 'PORT');
      } };
      registeredTypes.push('abs_origin_port'); editor.workspace.newBlock('abs_origin_port', 'origin-port');
      for (let index = 0; index < repeated; index++) {
        const print = editor.workspace.newBlock('text_print', `repeat-print-${index}`);
        const text = editor.workspace.newBlock('text', `repeat-text-${index}`); text.setFieldValue('same repeated message', 'TEXT');
        print.getInput('TEXT').connection.connect(text.outputConnection);
      }
      const old = await baseline(); select();
      options = [['Port A with pins', 'A'], ['Port B with pins', 'B']];
      replay.steps.push({ kind: 'definitions', definitions: [
        { type: 'abs_origin_port', message0: '%1', args0: [{ type: 'field_dropdown', name: 'PORT', options }] },
        { type: 'text_print', message0: '%1', args0: [{ type: 'input_value', name: 'TEXT' }], previousStatement: null, nextStatement: null },
        { type: 'text', message0: '%1', args0: [{ type: 'field_input', name: 'TEXT', text: '' }], output: 'String' },
      ] }, { kind: 'script', label: 'state-origin-current-runtime', source: `
        Arduino.forBlock.abs_origin_port = () => '';
        Arduino.forBlock.text = block => [JSON.stringify(block.getFieldValue('TEXT')), 0];
        Arduino.forBlock.text_print = block => 'print(' + Arduino.valueToCode(block, 'TEXT', 0) + ');\\n';
      ` });
      const capture = await service.captureWorkingCandidate(), author = old.source;
      expect(capture.authorSource?.text).toBe(author);
      expect(splitAbsState(capture.abs).program).toBe(splitAbsState(author).program);
      expect(splitAbsState(capture.abs).state).not.toBe(splitAbsState(author).state);
      const start = author.indexOf('\n# @project-state:'), text = '\ntext_print(TEXT=text(TEXT="verified state origin"))\n';
      expect(start).toBeGreaterThan(0);
      const source = author.slice(0, start) + text + author.slice(start);
      const ref = await retainWorkingCandidate(capture, source, { source: author, edits: [{ start, end: start, text }] });
      const request = async (candidate = ref, bytes = source) => service.bindWorkingCandidate(bytes, {
        version: 2, requestId: crypto.randomUUID(), workingCandidate: candidate,
        candidate: { hash: await hashAbsText(bytes), bytes: new TextEncoder().encode(bytes).byteLength },
      } as any);
      return { capture, author, source, ref, request };
    };
    it('S3 readonly state origin retains the exact accepted author through fresh dropdown labels and first print validate apply save', async () => {
      const f = await captureWithUnchangedAuthorState();
      // The project-v1 Pi editor publishes its authored bytes before apply.
      disk.set('project.abs', f.source); const before = [...disk];
      const validation = await service.validateGeneration(f.source, await f.request());
      expect(validation.candidate.hash).toBe(await hashAbsText(f.source)); expect([...disk]).toEqual(before);
      const applied = await service.applyGeneration(f.source, validation.base.generation, {}, validation);
      expect(applied.publication.status).toBe('COMMITTED'); expect(applied.acceptedSource?.authorSource.pending).toBeFalse();
      expect(disk.get('project.abs')).toBe(f.source);
      const prints = editor.workspace.getAllBlocks(false).filter(block => block.type === 'text_print');
      expect(prints.length).toBe(1); expect(prints[0].getInputTargetBlock('TEXT').getFieldValue('TEXT')).toBe('verified state origin');
      expect(editor.workspace.getBlockById('origin-port').getFieldValue('PORT')).toBe('A');
      expect(roots().isDeletable()).toBeFalse(); expect(roots().data).toBe('opaque');
      const saved: any = await project.save(scope.projectKey); expect(saved.publication.status).toBe('COMMITTED');
      const state = JSON.parse(splitAbsState((await service.inspectHistoryProgram()).abs).state!);
      expect(state.contracts.fields['origin-port'].PORT.options[0]).toEqual(['Port A with pins', 'A']);
      expect(validation.candidate.hash).toBe(await hashAbsText(f.source)); expect(gate.busy).toBeFalse();
    });
    it('S3 readonly state origin refuses altered state or unverifiable identity instead of trusting a replacement parent', async () => {
      const f = await captureWithUnchangedAuthorState(), sourceState = splitAbsState(f.source).state!;
      const changes = [
        (state: any) => { state.contracts.fields['origin-port'].PORT.options[0][1] = 'forged-value'; },
        (state: any) => { state.nodes[0].attributes.deletable = true; },
      ];
      for (const change of changes) {
        const state = JSON.parse(sourceState); change(state);
        const source = f.source.replace(sourceState, absJson(state));
        const ref = await retainWorkingCandidate(f.capture, source, { source: f.author,
          edits: [{ start: 0, end: f.author.length, text: source }] });
        await expectAsync(service.validateGeneration(source, await f.request(ref, source)))
          .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_STATE_EDIT_FORBIDDEN' }));
      }
      for (const published of [null, { ...f.capture.published, absHash: `sha256:${'f'.repeat(64)}` },
        { ...f.capture.published, generation: 'missing-accepted-origin' }]) {
        const ref = await retainWorkingCandidate({ ...f.capture, published }, f.source, { source: f.author,
          edits: [{ start: 0, end: f.author.length, text: f.source }] });
        await expectAsync(service.validateGeneration(f.source, await f.request(ref)))
          .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_STATE_EDIT_FORBIDDEN' }));
      }
      const record = JSON.parse(disk.get(`history-objects/${f.ref.revisionHash}`)!), sourceKey = `history-objects/${record.source.hash}`;
      const original = disk.get(sourceKey)!; disk.set(sourceKey, original + ' ');
      await expectAsync(f.request()).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_CANDIDATE_OBJECT_INVALID' }));
      disk.set(sourceKey, original);
      await expectAsync(f.request({ ...f.ref, revisionHash: 'f'.repeat(64) }))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_CANDIDATE_OBJECT_INVALID' }));
      const request = await f.request(); request.candidate.hash = `sha256:${'e'.repeat(64)}`;
      await expectAsync(service.validateGeneration(f.source, request)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_BASELINE_STALE' }));
      expect(disk.get('project.abs')).toBe(f.author); expect(roots().getFieldValue('TEXT')).toBe('before'); expect(gate.busy).toBeFalse();
    });
    it('S3 source continuation bridges only verified state replacements before tracked edits with repeated calls', async () => {
      const f = await captureWithUnchangedAuthorState(14), store = new AbsBaselineStore(port, scope);
      const fixed = await readWorkingCandidate(f.ref, port, scope, f.source, store);
      expect(fixed.sourceEdits).toBeDefined(); expect(fixed.readonlyStateOrigin).toBe(f.author);
      const publishReplacement = async (source: string) => {
        const record = JSON.parse(disk.get(`history-objects/${f.ref.revisionHash}`)!);
        const sourceHash = (await hashAbsText(source)).slice(7); disk.set(`history-objects/${sourceHash}`, source);
        const next = absJson({ ...record, parent: f.ref,
          source: { hash: sourceHash, bytes: new TextEncoder().encode(source).byteLength }, derivation: { kind: 'replace', mapping: 'unresolved' } });
        const revisionHash = (await hashAbsText(next)).slice(7); disk.set(`history-objects/${revisionHash}`, next);
        return { ...f.ref, revisionHash };
      };
      const rewritten = f.source.replace('TEXT="before"', 'TEXT="untracked rewrite"'), rewrittenRef = await publishReplacement(rewritten);
      expect((await readWorkingCandidate(rewrittenRef, port, scope, rewritten, store)).sourceEdits).toBeUndefined();
      const omitted = f.source.replace('text_print(TEXT=text(TEXT="same repeated message"))', ''), omittedRef = await publishReplacement(omitted);
      expect(omitted).not.toBe(f.source);
      expect((await readWorkingCandidate(omittedRef, port, scope, omitted, store)).sourceEdits).toBeUndefined();
      await expectAsync(service.validateGeneration(omitted, await f.request(omittedRef, omitted)))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DELETION_INTENT_REQUIRED' }));
      disk.set('project.abs', f.source);
      const validation = await service.validateGeneration(f.source, await f.request());
      const applied = await service.applyGeneration(f.source, validation.base.generation, {}, validation);
      expect(applied.publication.status).toBe('COMMITTED');
      for (let index = 0; index < 14; index++) {
        expect(editor.workspace.getBlockById(`repeat-print-${index}`)).not.toBeNull();
        expect(editor.workspace.getBlockById(`repeat-text-${index}`).getFieldValue('TEXT')).toBe('same repeated message');
      }
      expect(editor.workspace.getAllBlocks(false).filter(block => block.type === 'text_print').length).toBe(15);
      expect(disk.get('project.abs')).toBe(f.source); expect(gate.busy).toBeFalse();
    });
    it('imports program-only source after a separately accepted author input without merging it again', async () => {
      const f = await captureWithUnchangedAuthorState(), store = new AbsBaselineStore(port, scope);
      disk.set('project.abs', f.source);
      const original = await service.validateGeneration(f.source, await f.request());
      const first = await service.applyGeneration(f.source, original.base.generation, {}, original);
      expect(first.publication.status).toBe('COMMITTED');
      expect(await store.readAcceptedAuthorInput(first.evidence!.binding.generation)).toBe(f.source);
      const capture = await service.captureWorkingCandidate();
      expect(splitAbsState(capture.abs).state).not.toBe(splitAbsState(f.source).state);
      const portable = splitAbsState(capture.abs).program.replace('verified state origin', 'new portable import');
      expect(portable).toContain('new portable import');
      const framed = await retainWorkingCandidate(capture, portable, { source: capture.abs,
        edits: [{ start: 0, end: capture.abs.length, text: portable }] });
      const record = JSON.parse(disk.get(`history-objects/${framed.revisionHash}`)!);
      const replacement = absJson({ ...record, derivation: { kind: 'replace', mapping: 'unresolved' } });
      const ref = { ...framed, revisionHash: (await hashAbsText(replacement)).slice(7) };
      disk.set(`history-objects/${ref.revisionHash}`, replacement);

      disk.set('project.abs', f.source.replace('verified state origin', 'another unapplied source'));
      await expectAsync(service.validateGeneration(portable, await f.request(ref, portable)))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_STATE_EDIT_FORBIDDEN' }));
      expect(disk.get('project.abs')).toContain('another unapplied source');

      disk.set('project.abs', f.source);
      const validation = await service.validateGeneration(portable, await f.request(ref, portable));
      const imported = await service.applyGeneration(portable, validation.base.generation, {}, validation);
      expect(imported.publication.status).toBe('COMMITTED');
      const print = editor.workspace.getAllBlocks(false).find(block => block.type === 'text_print');
      expect(print?.getInputTargetBlock('TEXT').getFieldValue('TEXT')).toBe('new portable import');
    });
    it('S3 source continuation accepts two consecutive authored inputs while each normalized output stays the only Working base', async () => {
      const f = await captureWithUnchangedAuthorState(), store = new AbsBaselineStore(port, scope);
      disk.set('project.abs', f.source);
      const firstValidation = await service.validateGeneration(f.source, await f.request());
      const first = await service.applyGeneration(f.source, firstValidation.base.generation, {}, firstValidation);
      expect(first.publication.status).toBe('COMMITTED'); expect(await store.readAcceptedAuthorInput(first.evidence!.binding.generation)).toBe(f.source);
      const firstPrint = editor.workspace.getAllBlocks(false).find(block => block.type === 'text_print')!.id;
      const capture = await service.captureWorkingCandidate(), start = f.source.indexOf('\n# @project-state:');
      expect(capture.published?.generation).toBe(first.evidence!.binding.generation);
      expect(splitAbsState(capture.abs).state).not.toBe(splitAbsState(f.source).state);
      const label = f.source.indexOf('verified state origin'), edits = [
        { start: label, end: label + 'verified state origin'.length, text: 'first print edited' },
        { start, end: start, text: '\ntext_print(TEXT=text(TEXT="second authored print"))\n' },
      ];
      let source = f.source; for (const edit of [...edits].reverse()) source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
      const stateStart = start + '\n# @project-state:'.length, lineEnd = f.source.indexOf('\n', stateStart), stateEnd = lineEnd < 0 ? f.source.length : lineEnd;
      const variants = [
        [...edits, { start: stateStart, end: stateEnd, text: splitAbsState(capture.abs).state! }],
        [edits[0], { start, end: stateEnd, text: edits[1].text }],
      ];
      for (const trace of variants) {
        let candidate = f.source; for (const edit of [...trace].reverse()) candidate = candidate.slice(0, edit.start) + edit.text + candidate.slice(edit.end);
        const candidateRef = await retainWorkingCandidate(capture, candidate, { source: f.source, edits: trace });
        expect((await readWorkingCandidate(candidateRef, port, scope, candidate, store)).sourceEdits).toBeDefined();
      }
      const ref = await retainWorkingCandidate(capture, source, { source: f.source, edits });
      disk.set('project.abs', source);
      const validation = await service.validateGeneration(source, await f.request(ref, source));
      expect(validation.candidate.hash).toBe(await hashAbsText(source));
      const second = await service.applyGeneration(source, validation.base.generation, {}, validation);
      expect(second.publication.status).toBe('COMMITTED'); expect(second.evidence!.binding.generation).not.toBe(first.evidence!.binding.generation);
      expect(editor.workspace.getBlockById(firstPrint).getInputTargetBlock('TEXT').getFieldValue('TEXT')).toBe('first print edited');
      expect(editor.workspace.getAllBlocks(false).filter(block => block.type === 'text_print').length).toBe(2);
      expect(await store.readAcceptedAuthorInput(second.evidence!.binding.generation)).toBe(source);
      expect(disk.get('project.abs')).toBe(source);
      const saved: any = await project.save(scope.projectKey); expect(saved.publication.status).toBe('COMMITTED');
      const frozen = JSON.parse(disk.get(`history-objects/${ref.revisionHash}`)!);
      expect(disk.get(`history-objects/${frozen.source.hash}`)).toBe(source);
      expect(validation.workingCandidate).toEqual(ref); expect(validation.candidate.hash).toBe(await hashAbsText(source));
      expect(gate.busy).toBeFalse();
    });
    it('continues tracked edits after structural and dropdown source normalization', async () => {
      const replay = enableNative(), type = 'abs_author_conditional';
      const conditional = { type, message0: '%1 %2', args0: [
        { type: 'input_value', name: 'IF0' }, { type: 'input_statement', name: 'DO0' },
      ], mutator: 'controls_if_mutator', previousStatement: null, nextStatement: null };
      const settings = { type: 'abs_author_settings', message0: '%1', args0: [
        { type: 'field_dropdown', name: 'RATE', options: [['Base', '115200'], ['Faster', '230400']] },
      ] };
      const reporter = { type: 'abs_author_value', message0: '', output: 'Number' };
      for (const definition of [conditional, settings, reporter]) declare(definition);
      replay.steps.push({ kind: 'definitions', definitions: [conditional, settings, reporter] }, {
        kind: 'script', label: 'inferred structural provenance', source: `
          Arduino.forBlock.abs_author_conditional = () => '';
          Arduino.forBlock.abs_author_settings = () => '';
          Arduino.forBlock.abs_author_value = () => ['7', 0];
        `,
      });
      await baseline(); select();
      const initial = await service.captureWorkingCandidate(), state = initial.abs.indexOf('\n# @project-state:');
      const author = await applyTrackedAuthorEdit(initial, initial.abs, { start: state, end: state, text: '\nabs_author_conditional()\n    @ELSE:\nabs_author_settings(115200)\n' });
      const established = editor.workspace.getBlocksByType(type, false)[0];
      expect(established.saveExtraState()).toEqual({ hasElse: true });
      const successor = await service.captureWorkingCandidate();
      expect(successor.abs).toContain('abs_author_conditional(null) @extra:{"hasElse":true}');
      expect(successor.abs).toMatch(/abs_author_settings\((RATE=)?"115200"\)/);
      const committed = (await new AbsBaselineStore(port, scope).inspectCommittedAncestor(successor.published!.generation))!.projection;
      for (const changed of [
        successor.abs.replace('@extra:{"hasElse":true}', '@extra:{"hasElse":false}'),
        successor.abs.replace('abs_author_settings("115200")', 'abs_author_settings(230400)'),
        successor.abs.replace('abs_author_conditional(null)', 'abs_author_conditional(UNKNOWN=null)'),
      ]) {
        expect(changed).not.toBe(successor.abs);
        expect(acceptedInputEditProof(committed, changed)).toBeUndefined();
      }
      const replaced = /math_number\([^)]*\)/.exec(author)!;
      const edited = await applyTrackedAuthorEdit(successor, author, {
        start: replaced.index, end: replaced.index + replaced[0].length, text: 'abs_author_value()',
      });
      expect(disk.get('project.abs')).toBe(edited);
      expect(roots().getInputTargetBlock('VALUE').type).toBe('abs_author_value');
      expect(editor.workspace.getBlockById(established.id)?.saveExtraState()).toEqual({ hasElse: true });
      expect(gate.busy).toBeFalse();
    });
    it('isolates a diagnostic probe from a broken full draft without preparing it for application', async () => {
      enableNative(); await baseline(); select();
      const tools = new AbsGenerationToolsService(service), capture = await service.captureWorkingCandidate();
      const source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
      const workingCandidate = await retainWorkingCandidate(capture, source);
      const request = { version: 2, requestId: crypto.randomUUID(), workingCandidate, abs: source,
        candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } };
      disk.set('project.abs', '# ABS Schema: 2\nabs_sync_root(\n');
      const before = [...disk], state = nativeState();
      const result: any = await tools.execute('abs_validate', { ...request, probeOnly: true }, source);
      expect(result.ok).toBeTrue();
      expect(result.probe).toEqual({ version: 1, scope: 'isolated-candidate', ok: true,
        requestId: request.requestId, workingCandidate, candidate: request.candidate });
      expect(result.candidateApplied).toBeFalse();
      expect(result.receipt).toBeUndefined();
      const refused: any = await tools.execute('abs_apply', { ...request, validation: result.probe }, source);
      expect(refused.code).toBe('ABS_REQUEST_INVALID');
      // The same candidate must still account for the pending disk draft on its normal path.
      const normal: any = await tools.execute('abs_validate', request, source);
      expect(normal.ok).toBeFalse();
      expect(normal.code).toBe('ABS_SYNTAX_INVALID');
      expect(nativeState()).toEqual(state);
      expect([...disk]).toEqual(before);
      expect(gate.busy).toBeFalse();
    });
    it('continues a verified SPI probe with an unquoted text pin, without trusting an unrelated rewrite', async () => {
      const replay = enableNative();
      const spi = { type: 'abs_author_spi', message0: '%1 %2', args0: [
        { type: 'field_dropdown', name: 'MOSI', options: [['Pin 9', '9']] },
        { type: 'field_input', name: 'MISO', text: '' },
      ] };
      declare(spi);
      replay.steps.push({ kind: 'definitions', definitions: [spi] },
        { kind: 'script', label: 'SPI probe', source: "Arduino.forBlock.abs_author_spi = () => '';" });
      await baseline(); select();
      const initial = await service.captureWorkingCandidate();
      const state = initial.abs.indexOf('\n# @project-state:');
      const probe = 'math_number(NUM=91)';
      const author = await applyTrackedAuthorEdit(initial, initial.abs, {
        start: state, end: initial.abs.length, text: '\nabs_author_spi(9, 8)\n' + probe + '\n',
      });
      const capture = await service.captureWorkingCandidate(), store = new AbsBaselineStore(port, scope);
      const committed = (await store.inspectCommittedAncestor(capture.published!.generation))!.projection;
      const pin = editor.workspace.getBlocksByType(spi.type, false)[0];
      expect(pin.getFieldValue('MISO')).toBe('8');
      expect(capture.authorSource?.text).toBe(author);
      expect(acceptedInputEditProof(committed, author)).toBeDefined();
      for (const literal of ['8.0', '8e0', '"08"', '"8 "', '9', '$pin']) {
        expect(acceptedInputEditProof(committed, author.replace('9, 8)', '9, ' + literal + ')'))).toBeUndefined();
      }
      const start = author.indexOf(probe), edit = { start, end: start + probe.length, text: 'math_number(NUM=92)\nmath_number(NUM=93)' };
      const next = author.replace(probe, edit.text);
      // Even semantically equivalent text cannot select a different author revision.
      const other = author.replace('9, 8)', '9, "8")');
      const untrusted = await retainWorkingCandidate(capture, next, { source: other,
        edits: [{ start: 0, end: other.length, text: next }] });
      expect((await readWorkingCandidate(untrusted, port, scope, next, store)).sourceEdits).toBeUndefined();
      const request = await service.bindWorkingCandidate(next, { version: 2, requestId: crypto.randomUUID(), workingCandidate: untrusted,
        candidate: { hash: await hashAbsText(next), bytes: new TextEncoder().encode(next).byteLength } } as any);
      await expectAsync(service.validateGeneration(next, request))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DELETION_INTENT_REQUIRED' }));
      const source = await applyTrackedAuthorEdit(capture, author, edit);
      expect(source).toBe(next);
      expect(editor.workspace.getBlockById(pin.id)?.getFieldValue('MISO')).toBe('8');
      expect(roots().isDeletable()).toBeFalse();
      expect(disk.get('project.abs')).toBe(next);
    });
    it('continues a saved author edit after restoring equivalent comments and checkbox syntax with a full splice', async () => {
      renderWorkspace();
      const replay = enableNative();
      const settings = { type: 'abs_author_checkbox', message0: '%1', args0: [
        { type: 'field_checkbox', name: 'FLAG', checked: true },
      ] };
      const repeated = { type: 'abs_author_close', message0: 'close', previousStatement: null, nextStatement: null };
      for (const definition of [settings, repeated]) declare(definition);
      replay.steps.push({ kind: 'definitions', definitions: [settings, repeated] }, {
        kind: 'script', label: 'accepted author comments and checkbox', source: `
          Arduino.forBlock.abs_author_checkbox = () => '';
          Arduino.forBlock.abs_author_close = () => '';
        `,
      });
      await baseline(); select();
      const initial = await service.captureWorkingCandidate();
      const state = initial.abs.indexOf('\n# @project-state:');
      const comment = 'Close storage in the SET branch';
      const text = `\nabs_author_checkbox("TRUE")\nabs_author_close() @comment:${JSON.stringify(comment)}\nabs_author_close()\n`;
      const author = await applyTrackedAuthorEdit(initial, initial.abs, { start: state, end: state, text });
      const capture = await service.captureWorkingCandidate();
      const store = new AbsBaselineStore(port, scope);
      const committed = (await store.inspectCommittedAncestor(capture.published!.generation))!.projection;
      expect(capture.authorSource?.text).toBe(author);
      expect(splitAbsState(capture.abs).program).not.toContain('@comment:');
      expect(splitAbsState(capture.abs).program).toMatch(/abs_author_checkbox\((FLAG=)?true\)/);
      expect(acceptedInputEditProof(committed, author)).toBeDefined();
      for (const changed of [author.replace(comment, 'Changed note'),
        author.replace('abs_author_close()\n', 'abs_author_close() @comment:"New note"\n'),
        author.replace('"TRUE"', '"FALSE"')]) {
        expect(changed).not.toBe(author);
        expect(acceptedInputEditProof(committed, changed)).toBeUndefined();
      }
      const blocks = editor.workspace.getBlocksByType(repeated.type, false);
      expect(blocks.length).toBe(2);
      const notes = blocks.map(block => ({ id: block.id, comment: block.getCommentText() }));
      expect(notes.map(entry => entry.comment ?? '').sort()).toEqual(['', comment]);
      const old = 'TEXT="before"', start = author.indexOf(old);
      const edited = await applyTrackedAuthorEdit(capture, author,
        { start, end: start + old.length, text: 'TEXT="a longer name"' }, true);
      expect(disk.get('project.abs')).toBe(edited);
      expect(disk.get('project.abi')).toContain('a longer name');
      expect(roots().getFieldValue('TEXT')).toBe('a longer name');
      for (const note of notes) expect(editor.workspace.getBlockById(note.id)?.getCommentText()).toBe(note.comment);
    });
    it('keeps model and block IDs when a saved ordinary declaration and all of its references are renamed together', async () => {
      enableNativeDeclarations();
      const original = editor.captureProjectSnapshot().document;
      editor.loadProjectDocument({ ...original, openedPageIds: ['main'], pages: original.pages.slice(0, 1) });
      await baseline(); select();
      const initial = await service.captureWorkingCandidate();
      const start = initial.abs.indexOf('\n# @project-state:');
      const text = [
        '', 'native_model_owner()',
        '    native_commit_shape(B, variables_get($counter), "first")',
        '    ' + nativeDeclaration,
        '    native_commit_shape(B, variables_get($counter), "second")',
        '    native_model_declare("spare", math_number(8), int)', '',
      ].join('\n');
      const firstAuthor = await applyTrackedAuthorEdit(initial, initial.abs, { start, end: start, text });
      const capture = await service.captureWorkingCandidate();
      expect(capture.authorSource?.text).toBe(firstAuthor);
      const author = capture.abs;
      const oldModelId = editor.workspace.getVariableMap().getVariable('counter', '').getId();
      const spareModelId = editor.workspace.getVariableMap().getVariable('spare', '').getId();
      const blockIds = () => editor.workspace.getAllBlocks(false).map(block => block.id).sort();
      const references = editor.workspace.getBlocksByType('variables_get', false).map(block => block.id);
      expect(references.length).toBe(2);
      const ids = blockIds(), savedAbi = disk.get('project.abi')!, before = absJson(nativeState());
      const program = splitAbsState(author).program;
      const edits = (name: string) => [...program.matchAll(/\bcounter\b/g)]
        .map(match => ({ start: match.index!, end: match.index! + match[0].length, text: name }));
      expect(edits('counterValue').length).toBe(3);
      await expectAsync(service.applyGeneration(program.replaceAll('counter', 'counterValue'),
        capture.published!.generation)).toBeRejected();
      for (const invalid of [edits('spare'), edits('counterValue').slice(0, -1)]) {
        await expectAsync(validateTrackedAuthorEdits(capture, author, invalid))
          .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DECLARATION_RENAME_REQUIRES_HOST' }));
        expect(disk.get('project.abi')).toBe(savedAbi);
        expect(absJson(nativeState())).toBe(before);
      }
      const { source, validation } = await validateTrackedAuthorEdits(capture, author, edits('counterValue'));
      expect(disk.get('project.abi')).toBe(savedAbi);
      expect(absJson(nativeState())).toBe(before);
      const result = await service.applyGeneration(source, validation.base.generation, {}, validation);
      expect(result.publication.status).toBe('COMMITTED');
      expect(disk.get('project.abs')).toBe(source);
      editor.restoreProjectWorkspaceSnapshot(JSON.parse(disk.get('project.abi')!));
      const variables = editor.workspace.getVariableMap();
      expect(variables.getVariableById(oldModelId)).toEqual(jasmine.objectContaining({ name: 'counterValue', type: '' }));
      expect(variables.getVariableById(spareModelId)).toEqual(jasmine.objectContaining({ name: 'spare', type: '' }));
      expect(variables.getVariable('counter', '')).toBeNull();
      expect(blockIds()).toEqual(ids);
      for (const id of references) expect(editor.workspace.getBlockById(id)?.getFieldValue('VAR')).toBe(oldModelId);
    });
    it('tracks deletions across accepted aliases, inherited protection and restored author source', async () => {
      const replay = enableNative(), type = 'abs_alias_owner';
      const definition = { type, message0: '%1', args0: [{ type: 'input_value', name: 'VALUE', check: 'Number' }] };
      const number = { type: 'math_number', message0: '%1', args0: [{ type: 'field_number', name: 'NUM', value: 0 }], output: 'Number' };
      declare(definition);
      catalog.record(number, Blockly.Blocks['math_number']);
      replay.steps.push({ kind: 'definitions', definitions: [definition, number] }, {
        kind: 'script', label: 'shorthand owner', source: "Arduino.forBlock.abs_alias_owner = () => '';",
      });
      const store = new AbsBaselineStore(port, scope);
      const request = async (source: string, workingCandidate: Awaited<ReturnType<typeof retainWorkingCandidate>>) =>
        service.bindWorkingCandidate(source, { version: 2, requestId: crypto.randomUUID(), workingCandidate,
          candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength } } as any);
      const apply = async (source: string, ref: Awaited<ReturnType<typeof retainWorkingCandidate>>) => {
        disk.set('project.abs', source);
        const validation = await service.validateGeneration(source, await request(source, ref));
        const result = await service.applyGeneration(source, validation.base.generation, {}, validation);
        expect(result.publication.status).toBe('COMMITTED');
      };
      await baseline(); select();
      const initial = await service.captureWorkingCandidate(), state = initial.abs.indexOf('\n# @project-state:');
      const alias = 'abs_alias_owner(number(7))', literal = 'abs_alias_owner(7)';
      const text = `\n${alias}\n${literal}\n`;
      const protection = / @protect:\{[^}]+\}/.exec(initial.abs)!;
      const afterProtection = initial.abs.slice(protection.index + protection[0].length, state) + text;
      const author = initial.abs.slice(0, protection.index) + afterProtection;
      await apply(author, await retainWorkingCandidate(initial, author, {
        source: initial.abs, edits: [{ start: protection.index, end: initial.abs.length, text: afterProtection }],
      }));
      const capture = await service.captureWorkingCandidate();
      const committed = (await store.inspectCommittedAncestor(capture.published!.generation))!.projection;
      expect(committed.abs).toContain(protection[0]);
      expect(author).not.toContain('@protect:');
      expect(acceptedInputEditProof(committed, author.replace(literal, `${literal} @protect:{"deletable":false}`))).toBeUndefined();
      const byPath = committed.map.nodes.filter(node => node.blockType === type);
      expect(byPath.length).toBe(2);
      const retained = byPath[1].blockId;
      const child = editor.workspace.getBlockById(retained)!.getInputTargetBlock('VALUE')!.id;
      const changed = author.replace(alias, 'abs_alias_owner(number(9))');
      expect(acceptedInputEditProof(committed, changed)).toBeUndefined();
      const removeAlias = (source: string) => {
        const start = source.indexOf('abs_alias_owner('), end = source.indexOf('\n', start) + 1;
        const edit = { start, end, text: '' };
        return { source: source.slice(0, start) + source.slice(end), trace: { source, edits: [edit] } };
      };
      const deletion = removeAlias(author), changedDeletion = removeAlias(changed);
      expect(deletion.source).toBe(changedDeletion.source);
      const changedRef = await retainWorkingCandidate(capture, changedDeletion.source, changedDeletion.trace);
      expect((await readWorkingCandidate(changedRef, port, scope, changedDeletion.source, store)).sourceEditOrigin).toBeUndefined();
      await expectAsync(service.validateGeneration(changedDeletion.source, await request(changedDeletion.source, changedRef)))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_DELETION_INTENT_REQUIRED' }));
      const ref = await retainWorkingCandidate(capture, deletion.source, deletion.trace);
      const fixed = await readWorkingCandidate(ref, port, scope, deletion.source, store);
      expect(fixed.sourceEditOrigin?.source).toBe(author);
      expect(fixed.sourceEdits).toBeDefined();
      const canvasCapture = await service.captureWorkingCandidate([], true);
      expect(canvasCapture.published).toBeNull();
      const canvasRef = await retainWorkingCandidate(canvasCapture, deletion.source, { ...deletion.trace, trackedAuthorRestore: true });
      const pending = disk.get('committed.json')!;
      disk.set('prepared.json', pending);
      expect(await store.inspectPending()).not.toBeNull();
      expect((await readWorkingCandidate(canvasRef, port, scope, deletion.source, store)).sourceEditOrigin).toBeUndefined();
      expect(disk.get('prepared.json')).toBe(pending);
      disk.delete('prepared.json');
      const recovered = await readWorkingCandidate(canvasRef, port, scope, deletion.source, store);
      expect(recovered.sourceEditOrigin).toEqual(fixed.sourceEditOrigin);
      expect(recovered.sourceEdits).toEqual(fixed.sourceEdits);
      const restoredRef = await retainWorkingCandidate(capture, deletion.source, { ...deletion.trace, replacements: [deletion.source] });
      const restored = await readWorkingCandidate(restoredRef, port, scope, deletion.source, store);
      expect(restored.sourceEditOrigin).toEqual(fixed.sourceEditOrigin);
      expect(restored.sourceEdits).toEqual(fixed.sourceEdits);
      const probe: any = await new AbsGenerationToolsService(service).execute('abs_validate', {
        version: 2, requestId: crypto.randomUUID(), workingCandidate: canvasRef, abs: deletion.source, probeOnly: true,
        candidate: { hash: await hashAbsText(deletion.source), bytes: new TextEncoder().encode(deletion.source).byteLength },
      }, deletion.source);
      expect(probe.code).toBe('ABS_DELETION_INTENT_REQUIRED');
      expect(editor.workspace.getBlockById(byPath[0].blockId)).not.toBeNull();
      await apply(deletion.source, canvasRef);
      expect(editor.workspace.getBlockById(byPath[0].blockId)).toBeNull();
      expect(editor.workspace.getBlockById(retained)?.getInputTargetBlock('VALUE')?.id).toBe(child);
      expect(roots().isDeletable()).toBeFalse();
      expect(disk.get('project.abs')).toBe(deletion.source); expect(gate.busy).toBeFalse();
    });
    it('S3 source continuation rejects uncommitted or noncandidate input and corrupted accepted author hashes', async () => {
      const f = await captureWithUnchangedAuthorState(), store = new AbsBaselineStore(port, scope);
      disk.set('project.abs', f.source);
      const validation = await service.validateGeneration(f.source, await f.request());
      const applied = await service.applyGeneration(f.source, validation.base.generation, {}, validation), generation = applied.evidence!.binding.generation;
      expect(await store.readAcceptedAuthorInput(generation)).toBe(f.source);
      const accepted = (await store.inspectCommittedAncestor(generation))!.projection;
      expect(acceptedInputEditProof(accepted, f.source)).toBeDefined();
      const program = splitAbsState(f.source).program, lines = program.split('\n'), root = lines.findIndex(line => line.startsWith('abs_sync_root(')),
        portLine = lines.findIndex(line => line.startsWith('abs_origin_port('));
      [lines[root], lines[portLine]] = [lines[portLine], lines[root]];
      for (const changed of [f.source.replace('verified state origin', 'different value'),
        f.source.replace('abs_origin_port(PORT=A)', 'abs_origin_port(PORT=B)'),
        f.source.replace('\nabs_origin_port(PORT=A)', '\n    abs_origin_port(PORT=A)'),
        f.source.replace(program, lines.join('\n'))]) {
        expect(changed).not.toBe(f.source); expect(acceptedInputEditProof(accepted, changed)).toBeUndefined();
      }
      const key = absBaselineKey(generation), recordText = disk.get(key)!, record = JSON.parse(recordText), pointer = disk.get('committed.json')!;
      disk.set('committed.json', record.previousPointer);
      expect(await store.readAcceptedAuthorInput(generation)).toBeNull(); disk.set('committed.json', pointer);
      const saved: any = await project.save(scope.projectKey);
      expect(await store.readAcceptedAuthorInput(saved.evidence.binding.generation)).toBeNull();
      record.authorSource.hash = `sha256:${'f'.repeat(64)}`; disk.set(key, absJson(record));
      await expectAsync(store.readAcceptedAuthorInput(generation)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_BASELINE_CORRUPT' }));
      disk.set(key, recordText); expect(await store.readAcceptedAuthorInput(generation)).toBe(f.source);
      expect(gate.busy).toBeFalse();
    });
    it('S3 History preserves a verified author and blocks redo after a later manual draft change', async () => {
      await baseline(); select();
      const first: any = await project.save(scope.projectKey), sourceA = (await service.inspectHistoryProgram()).abs;
      roots().setFieldValue('clean author C', 'TEXT');
      const current: any = await project.save(scope.projectKey), sourceC = disk.get('project.abs')!;
      expect(sourceC).toBe((await service.inspectHistoryProgram()).abs);
      const tools = new AbsGenerationToolsService(service);
      const request = async (base: string, source: string, expected: any) => ({
        version: 2, requestId: `pub2-${crypto.randomUUID()}`, action: 'history_publish',
        history: { id: crypto.randomUUID(), expected,
          base: { source: base, hash: await hashAbsText(base), bytes: new TextEncoder().encode(base).byteLength },
          candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength }, source },
      });
      const undo = await request(sourceC, sourceA, current.evidence.binding);
      const restored: any = await tools.execute('abs_recovery', undo);
      expect(restored.ok).toBeTrue(); expect(restored.result.publication.status).toBe('COMMITTED');
      expect(roots().getFieldValue('TEXT')).toBe('before');
      expect(disk.get('project.abs')).toBe(sourceC);
      expect(restored.result.publication.absMirrored).toBeFalse();
      expect(restored.result.acceptedSource.authorSource.hash).toBe(await hashAbsText(sourceC));
      const acceptedA = (await service.inspectHistoryProgram()).abs;
      expect(acceptedA).toContain('TEXT="before"'); expect(acceptedA).not.toBe(sourceC);
      const authorD = sourceC + '\n# later independent dirty D'; disk.set('project.abs', authorD);
      const rejected = await tools.execute('abs_recovery', await request(sourceA, sourceC, restored.result.evidence.binding)) as any;
      expect(rejected.result.publication.status).toBe('NOT_COMMITTED');
      expect(rejected.result.code).toBe('ABS_HISTORY_PROGRAM_CHANGED');
      expect(roots().getFieldValue('TEXT')).toBe('before');
      expect(disk.get('project.abs')).toBe(authorD);
      expect((await service.inspectHistoryProgram()).evidence.binding).toEqual(restored.result.evidence.binding);

      disk.set('project.abs', sourceC);
      const redo = await request(sourceA, sourceC, restored.result.evidence.binding);
      const reapplied: any = await tools.execute('abs_recovery', redo);
      expect(reapplied.ok).toBeTrue(); expect(roots().getFieldValue('TEXT')).toBe('clean author C');
      expect(disk.get('project.abs')).toBe(sourceC); expect(reapplied.result.publication.absMirrored).toBeTrue();
      expect(reapplied.result.acceptedSource.authorSource.hash).toBe(await hashAbsText(sourceC));
      expect(reapplied.result.evidence.binding.generation).not.toBe(first.evidence.binding.generation);
      expect(gate.busy).toBeFalse();
    });
    for (const direction of ['restore', 'redo'] as const) {
      it(`S3 History ${direction} preserves the accepted author origin for the next tracked deletion`, async () => {
        const f = await captureWithUnchangedAuthorState(), store = new AbsBaselineStore(port, scope);
        const applyCandidate = async (source: string, capture: typeof f.capture,
          edits: Array<{ start: number; end: number; text: string }>) => {
          const workingCandidate = await retainWorkingCandidate(capture, source, { source: capture.authorSource!.text!, edits });
          disk.set('project.abs', source);
          const bound = await f.request(workingCandidate, source);
          const validation = await service.validateGeneration(source, bound);
          const result = await service.applyGeneration(source, validation.base.generation, {}, validation);
          expect(result.publication.status).toBe('COMMITTED');
          return result.evidence!.binding;
        };
        disk.set('project.abs', f.source);
        const firstValidation = await service.validateGeneration(f.source, await f.request());
        const first = await service.applyGeneration(f.source, firstValidation.base.generation, {}, firstValidation);
        const firstProgram = (await service.inspectHistoryProgram()).abs;
        // History's before snapshot is captured from Working and can have different native layout.
        roots().moveBy(20, 30);
        const beforeSecond = await service.captureWorkingCandidate(), firstLabel = 'verified state origin';
        expect(beforeSecond.abs).not.toBe(firstProgram);
        const labelStart = f.source.indexOf(firstLabel), secondLabel = 'second accepted author';
        expect(labelStart).toBeGreaterThan(0);
        const secondAuthor = f.source.replace(firstLabel, secondLabel);
        const second = await applyCandidate(secondAuthor, beforeSecond,
          [{ start: labelStart, end: labelStart + firstLabel.length, text: secondLabel }]);
        const secondProgram = (await service.inspectHistoryProgram()).abs;
        const navigate = async (base: string, target: string, expected: typeof second) => {
          const reference = async (source: string) => ({ hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).length });
          const result = await service.publishHistoryProgram({ version: 2, requestId: `pub2-${crypto.randomUUID()}`,
            history: { id: crypto.randomUUID(), expected, base: { source: base, ...await reference(base) },
              candidate: await reference(target), source: target } });
          expect(result.result!['publication'].status).toBe('COMMITTED');
          return result.result!['evidence'].binding;
        };

        const restored = await navigate(secondProgram, beforeSecond.abs, second);
        expect(disk.get('project.abs')).toBe(secondAuthor);
        // Lex applies the separately fenced author transition after the native History receipt.
        disk.set('project.abs', f.source);
        const head = direction === 'restore' ? restored : await navigate(beforeSecond.abs, secondProgram, restored);
        const author = direction === 'restore' ? f.source : secondAuthor;
        if (direction === 'redo') disk.set('project.abs', secondAuthor);
        expect(head.generation).not.toBe(first.evidence!.binding.generation);
        expect(await store.readAcceptedAuthorInput(head.generation)).toBe(author);

        const capture = await service.captureWorkingCandidate();
        expect(capture.authorSource?.text).toBe(author);
        expect(splitAbsState(capture.abs).state).not.toBe(splitAbsState(author).state);
        const start = author.indexOf('text_print('), end = author.indexOf('\n', start) + 1;
        expect(start).toBeGreaterThan(0);
        const deletion = { start, end, text: '' };
        const source = author.slice(0, start) + author.slice(end);
        const stateStart = author.indexOf('\n# @project-state:') + '\n# @project-state:'.length;
        const forgedState = JSON.parse(splitAbsState(author).state!);
        forgedState.nodes.find(node => node.attributes?.id === 'protected').attributes.deletable = true;
        const forgedText = absJson(forgedState);
        const forged = source.slice(0, stateStart - (end - start)) + forgedText;
        const forgedRef = await retainWorkingCandidate(capture, forged, { source: author,
          edits: [deletion, { start: stateStart, end: author.length, text: forgedText }] });
        await expectAsync(service.validateGeneration(forged, await f.request(forgedRef, forged)))
          .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_STATE_EDIT_FORBIDDEN' }));
        await applyCandidate(source, capture, [deletion]);
        expect(editor.workspace.getAllBlocks(false).some(block => block.type === 'text_print')).toBeFalse();
        expect(roots().isDeletable()).toBeFalse();
      });
    }
    it('S3 prepares migration without writes and selects only the same accepted program and Working document under its original lease', async () => {
      await baseline();
      const draft = disk.get('project.abs')! + '\n# pending author before migration'; disk.set('project.abs', draft);
      const tools = new AbsGenerationToolsService(service), before = [...disk];
      const prepared: any = await tools.workspaceMigration('prepare', { version: 1, action: 'prepare_workspace_migration' });
      expect(prepared.ok).toBeTrue(); expect(prepared.protocol.workspaceMode).toBe('overlay-v1'); expect([...disk]).toEqual(before);
      expect(prepared.migration.host.author.hash).toBe(await hashAbsText(draft));
      expect(prepared.migration.accepted.accepted.generation).toBe(JSON.parse(disk.get('committed.json')!).generation);
      const record = { ...prepared.migration, from: 'overlay-v1', to: 'project-v1', authorSnapshotId: 'a'.repeat(64),
        overlaySnapshots: [], candidateRefs: {}, draftObjects: [], authorPlan: [], retiredTurns: [] };
      const text = absJson(record), recordHash = (await hashAbsText(text)).slice(7); disk.set(`history-objects/${recordHash}`, text);
      const selector = jasmine.createSpy('select').and.callFake(async (_path, input, guard) => {
        expect(gate.busy).toBeTrue(); expect(guard()).toBeUndefined(); expect(input.recordHash).toBe(recordHash);
        select(); return { ok: true, value: { version: 1, recordHash, from: 'overlay-v1', to: 'project-v1', selected: true, reused: false } };
      });
      window['fs'].selectProjectWorkspaceMode = selector;
      roots().setFieldValue('new unsaved Working', 'TEXT');
      const stale: any = await tools.workspaceMigration('select', { version: 1, recordHash });
      expect(stale.ok).toBeFalse(); expect(stale.code).toBe('ABS_WORKSPACE_MIGRATION_OBSERVATION_STALE'); expect(selector).not.toHaveBeenCalled();
      expect(disk.has('workspace-mode.json')).toBeFalse(); expect(disk.get('project.abs')).toBe(draft);
      roots().setFieldValue('before', 'TEXT');
      const migrated: any = await tools.workspaceMigration('select', { version: 1, recordHash });
      expect(migrated.ok).toBeTrue(); expect(migrated.protocol.workspaceMode).toBe('project-v1');
      expect(migrated.protocol.workspaceModeBinding.accepted).toEqual(record.accepted.accepted);
      expect(migrated.migrationReceipt.recordHash).toBe(recordHash); expect(selector).toHaveBeenCalledTimes(1);
      expect(disk.get('project.abs')).toBe(draft); expect(gate.busy).toBeFalse();
    });
    it('S3 recognizes a committed environment successor independently of an unapplied author draft', async () => {
      await baseline(); select();
      await project.save(scope.projectKey);
      const draft = disk.get('project.abs')! + '\n# this author is not the saved program'; disk.set('project.abs', draft);
      const before = [...disk], successor = await inspectEnvironmentSuccessor(port, scope.projectKey, () => {});
      expect(successor?.kind).toBe('complete-published-successor'); expect(successor?.attachment).toEqual(port.attachment);
      expect(successor?.saved.absHash).toBe(await hashAbsText(draft)); expect([...disk]).toEqual(before);
    });
    it('S3 serializes an environment runtime change and background save through one lease while preserving a dirty author', async () => {
      await baseline(); select();
      const draft = disk.get('project.abs')! + '\n# pending during environment and background save'; disk.set('project.abs', draft);
      let entered: () => void, release: () => void;
      const waiting = new Promise<void>(resolve => { entered = resolve; }), proceed = new Promise<void>(resolve => { release = resolve; });
      const mutation = project.publishRuntimeMutation(scope.projectKey, async (lease, guard) => {
        expect(gate.busy).toBeTrue(); expect(guard()).toBeUndefined(); entered(); await proceed;
        guard(); lease.assertCurrent(); roots().setFieldValue('environment rebuilt Working', 'TEXT');
      }, { version: 2, requestId: `pub2-${crypto.randomUUID()}`, operation: 'project_save' });
      await waiting;
      const background = project.save(scope.projectKey, { version: 2, requestId: `pub2-${crypto.randomUUID()}`, operation: 'project_save' }, true);
      expect(editor.prepareProjectCode).not.toHaveBeenCalled(); expect(disk.get('project.abs')).toBe(draft);
      release();
      const [environment, saved]: any[] = await Promise.all([mutation, background]);
      expect(environment.publication.status).toBe('COMMITTED'); expect(saved.publication.status).toBe('COMMITTED');
      expect(environment.acceptedSource.authorSource.pending).toBeTrue(); expect(saved.acceptedSource.authorSource.pending).toBeTrue();
      expect(disk.get('project.abs')).toBe(draft); expect(roots().getFieldValue('TEXT')).toBe('environment rebuilt Working');
      const accepted = (await service.inspectHistoryProgram()).abs;
      expect(accepted).toContain('environment rebuilt Working'); expect(accepted).not.toBe(draft); expect(gate.busy).toBeFalse();
    });
    it('saves the current canvas even when the optional History index is damaged', async () => {
      await baseline(); select();
      disk.set('history-workspace.json', '{');
      roots().setFieldValue('saved independently of History', 'TEXT');
      const saved: any = await project.save(scope.projectKey,
        { version: 2, requestId: `pub2-${crypto.randomUUID()}`, operation: 'project_save' }, true);
      expect(saved.publication.status).toBe('COMMITTED');
      expect(disk.get('project.abi')).toContain('saved independently of History');
      expect(disk.get('history-workspace.json')).toBe('{');
      expect(gate.busy).toBeFalse();
    });
    it('checks the live program for draft-only History without writing any native state', async () => {
      await baseline(); select(); await project.save(scope.projectKey);
      const tools = new AbsGenerationToolsService(service);
      const request = { version: 2, requestId: crypto.randomUUID(), action: 'history_inspect' };
      const before = [...disk];

      roots().moveBy(20, 30);
      const moved = roots().getRelativeToSurfaceXY();
      const layout: any = await tools.execute('abs_recovery', { ...request, checkWorking: true });
      expect(layout).toEqual(jasmine.objectContaining({ ok: true, workingProgramChecked: true }));
      expect(layout.acceptedSource.binding).toEqual(layout.evidence.binding);

      roots().setFieldValue('unsaved program', 'TEXT');
      const ordinary: any = await tools.execute('abs_recovery', request);
      expect(ordinary.ok).toBeTrue();
      expect(ordinary.workingProgramChecked).toBeUndefined();
      const checked: any = await tools.execute('abs_recovery', { ...request, checkWorking: true });
      expect(checked).toEqual(jasmine.objectContaining({ ok: false, code: 'ABS_HISTORY_PROGRAM_CHANGED' }));
      expect(checked.workingProgramChecked).toBeUndefined();
      const malformed: any = await tools.execute('abs_recovery', { ...request, checkWorking: 'true' });
      expect(malformed.code).toBe('ABS_REQUEST_INVALID');
      expect(roots().getFieldValue('TEXT')).toBe('unsaved program');
      expect(roots().getRelativeToSurfaceXY()).toEqual(moved);
      expect([...disk]).toEqual(before);
      expect(gate.busy).toBeFalse();
    });
    it('refuses draft-only History inspection if the canvas program changes during a read', async () => {
      await baseline(); select(); await project.save(scope.projectKey);
      const before = [...disk], read = port.read;
      let changed = false;
      spyOn(port, 'read').and.callFake(async key => {
        const result = await read(key);
        if (!changed && key === 'committed.json') {
          changed = true;
          roots().setFieldValue('concurrent program edit', 'TEXT');
        }
        return result;
      });
      const tools = new AbsGenerationToolsService(service);
      const checked: any = await tools.execute('abs_recovery', {
        version: 2, requestId: crypto.randomUUID(), action: 'history_inspect', checkWorking: true,
      });
      expect(checked).toEqual(jasmine.objectContaining({ ok: false, code: 'ABS_HISTORY_PROGRAM_CHANGED' }));
      expect(checked.workingProgramChecked).toBeUndefined();
      expect(roots().getFieldValue('TEXT')).toBe('concurrent program edit');
      expect([...disk]).toEqual(before);
      expect(gate.busy).toBeFalse();
    });
    it('S3 rejects an edited author, then publishes full History undo redo once the original source is restored', async () => {
      await baseline(); select();
      const previousRecord = [...disk].find(([key]) => key.startsWith('baselines/'))!;
      const migrated = await service.inspectHistoryProgram();
      if ('abi' in migrated) throw new Error('This fixture requires a legacy ABS history projection.');
      expect(migrated.acceptedSource?.binding).toEqual(migrated.evidence.binding);
      expect(migrated.acceptedSource?.authorSource.pending).toBeFalse();
      expect(disk.get(previousRecord[0])).toBe(previousRecord[1]);
      const first: any = await project.save(scope.projectKey), sourceA = (await service.inspectHistoryProgram()).abs;
      roots().setFieldValue('after history edit', 'TEXT');
      const second: any = await project.save(scope.projectKey), sourceB = (await service.inspectHistoryProgram()).abs;
      const draft = sourceB.replace('after history edit', 'unapplied author'); disk.set('project.abs', draft);
      const tools = new AbsGenerationToolsService(service);
      const inspect: any = await tools.execute('abs_recovery', { version: 2, requestId: crypto.randomUUID(), action: 'history_inspect' });
      expect(inspect.ok).toBeTrue(); expect(inspect.abs).toBe(sourceB); expect(inspect.abs).not.toBe(draft);
      expect(inspect.acceptedSource?.binding).toEqual(second.evidence.binding);
      expect(inspect.acceptedSource?.authorSource.hash).toBe(await hashAbsText(draft));
      expect(inspect.acceptedSource?.authorSource.pending).toBeTrue();
      const request = async (base: string, target: string, expected: any) => ({
        version: 2, requestId: `pub2-${crypto.randomUUID()}`, action: 'history_publish',
        history: { id: crypto.randomUUID(), expected,
          base: { source: base, hash: await hashAbsText(base), bytes: new TextEncoder().encode(base).byteLength },
          candidate: { hash: await hashAbsText(target), bytes: new TextEncoder().encode(target).byteLength }, source: target },
      });
      const load = spyOn(editor, 'loadProjectDocumentSettled').and.callThrough();
      const blocked = await request(sourceB, sourceA, second.evidence.binding);
      const rejected: any = await tools.execute('abs_recovery', blocked);
      expect(rejected.result.publication.status).toBe('NOT_COMMITTED');
      expect(rejected.result.code).toBe('ABS_HISTORY_PROGRAM_CHANGED');
      expect(disk.get('project.abs')).toBe(draft);
      expect(roots().getFieldValue('TEXT')).toBe('after history edit');
      expect(load).not.toHaveBeenCalled();

      disk.set('project.abs', sourceB);
      const undo = await request(sourceB, sourceA, second.evidence.binding);
      const restored: any = await tools.execute('abs_recovery', undo);
      expect(restored.ok).toBeTrue(); expect(restored.saveReceipt.state).toBe('completed');
      expect(restored.result.publication.status).toBe('COMMITTED'); expect(roots().getFieldValue('TEXT')).toBe('before');
      expect(disk.get('project.abs')).toBe(sourceB); expect(restored.result.acceptedSource.authorSource.pending).toBeTrue();
      expect(restored.result.acceptedSource.binding).toEqual(restored.result.evidence.binding);
      expect(restored.result.publication.absMirrored).toBeFalse();
      const before = [...disk], generation = restored.result.evidence.binding.generation;
      const observed: any = await tools.execute('abs_recovery', { ...undo, action: 'history_observe' });
      const reused: any = await tools.execute('abs_recovery', undo);
      expect(observed.saveReceipt.state).toBe('completed'); expect(reused.saveReceipt.state).toBe('completed');
      expect(observed.result.evidence.binding.generation).toBe(generation); expect(reused.result.evidence.binding.generation).toBe(generation);
      expect([...disk]).toEqual(before); expect(load).toHaveBeenCalledTimes(1);
      const redo = await request(sourceA, sourceB, restored.result.evidence.binding);
      const reapplied: any = await tools.execute('abs_recovery', redo);
      expect(reapplied.ok).toBeTrue(); expect(roots().getFieldValue('TEXT')).toBe('after history edit');
      expect(reapplied.result.publication.status).toBe('COMMITTED'); expect(disk.get('project.abs')).toBe(sourceB);
      expect(reapplied.result.acceptedSource.authorSource.pending).toBeTrue();
      expect(first.evidence.binding.generation).not.toBe(reapplied.result.evidence.binding.generation);
      expect(gate.busy).toBeFalse();
    });
    it('leaves an unselected overlay project on its existing dirty-export protection', async () => {
      await baseline();
      const draft = disk.get('project.abs')! + '\n# original overlay draft'; disk.set('project.abs', draft);
      await expectAsync(service.exportGeneration()).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_SOURCE_CONFLICT' }));
      expect(disk.get('project.abs')).toBe(draft); expect(disk.has('workspace-mode.json')).toBeFalse();
    });
    it('reads the active canvas and negotiates its physical project without consulting the damaged commit', async () => {
      await baseline(); select();
      disk.set('committed.json', '{"schemaVersion":1,');
      const prior = [...disk];
      const readModeOnly = { ...port, read: async (key: string) => {
        expect(key).toBe('workspace-mode.json');
        return port.read(key);
      } };
      const reply: any = await absWorkspaceProtocol(scope.projectKey, { version: 1, binding: 'project' }, () => {}, readModeOnly);
      expect(reply.protocol.workspaceModeBinding).toEqual({ version: 2, attachment: port.attachment });
      const canvas = await service.captureWorkingCandidate([], true);
      expect(canvas.abs).toContain('before'); expect(canvas.published).toBeNull();
      expect([...disk]).toEqual(prior);
    });

    it('regenerates the saved projection from ABI after losing both the index and the old snapshot', async () => {
      await baseline(); select();
      const abi = disk.get('project.abi')!, pointer = disk.get('committed.json')!;
      const draft = disk.get('project.abs')! + '\n# unapplied'; disk.set('project.abs', draft);
      disk.delete(absBaselineKey(JSON.parse(pointer).generation));
      disk.set('project.abs.map.json', '{'); disk.set('committed.json', '{');
      roots().setFieldValue('unsaved change', 'TEXT');
      const capture = await service.captureWorkingCandidate();
      expect(capture.abs).toContain('unsaved change');
      const saved = await new AbsBaselineStore(port, scope).readCommittedSnapshot();
      expect(saved!.abi).toBe(abi); expect(saved!.projection.abs).toContain('before');
      expect(disk.get('project.abs')).toBe(draft); expect(disk.get('project.abi')).toBe(abi);
      expect(capture.published!.generation).not.toBe(JSON.parse(pointer).generation);
      expect(disk.get('project.abs.map.json')).toBe(absMapJson(saved!.projection.map));
      expect((await service.captureWorkingCandidate()).published).toEqual(capture.published);
    });

    it('refreshes only an obsolete host trailer when regenerating the saved projection', async () => {
      await baseline(); select();
      const current = disk.get('project.abs')!;
      const old = current.replace(/# @project-state:[^\n]+/, '# @project-state:{"obsolete":true}');
      expect(old).not.toBe(current);
      disk.set('project.abs', old); disk.set('committed.json', '{');
      const capture = await service.captureWorkingCandidate();
      const saved = await new AbsBaselineStore(port, scope).readCommittedSnapshot();
      expect(disk.get('project.abs')).toBe(saved!.projection.abs);
      expect(capture.authorSource!.text).toBe(saved!.projection.abs);
      expect(JSON.parse(disk.get(absBaselineKey(capture.published!.generation))!).inputAbs).toBe(old);
    });

    it('preserves an active publication during projection regeneration', async () => {
      await baseline(); select();
      const pointer = disk.get('committed.json')!; disk.set('prepared.json', pointer);
      disk.delete('committed.json'); const before = [...disk];
      await expectAsync(service.captureWorkingCandidate()).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_TRANSACTION_PENDING' }));
      expect([...disk]).toEqual(before); expect((await service.captureWorkingCandidate([], true)).abs).toContain('before');
      disk.delete('prepared.json');
      expect((await service.captureWorkingCandidate()).published).toBeTruthy();
    });
    it('negotiates only a physically bound accepted generation and refuses a marker without initialization', async () => {
      select();
      const before = [...disk], missing = await absWorkspaceProtocol(scope.projectKey, { version: 1 }, () => {}, port);
      expect(missing.ok).toBeFalse(); expect((missing as any).code).toBe('ABS_WORKSPACE_MODE_UNINITIALIZED'); expect([...disk]).toEqual(before);
      disk.delete('workspace-mode.json'); await baseline(); select();
      const result = await absWorkspaceProtocol(scope.projectKey, { version: 1 }, () => {}, port);
      expect(result.ok).toBeTrue();
      const protocol = (result as any).protocol;
      expect(protocol.workspaceMode).toBe('project-v1'); expect(protocol.supportedWorkspaceModes).toEqual(['overlay-v1', 'project-v1']);
      expect(protocol.workspaceModeBinding.attachment).toEqual(port.attachment);
      expect(protocol.workspaceModeBinding.accepted.generation).toBe(JSON.parse(disk.get('committed.json')!).generation);
      expect(protocol.workspaceModeBinding.committedHash).toBe(await hashAbsText(disk.get('committed.json')!));
    });
    it('preserves an actual dirty author through candidate apply and then saves its accepted Working normally', async () => {
      enableNative(); await baseline(); select();
      const capture = await service.captureWorkingCandidate();
      const source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
      const workingCandidate = await retainWorkingCandidate(capture, source);
      disk.set('project.abs', source);
      const validation = await service.validateGeneration(source, await service.bindWorkingCandidate(source, {
        version: 2, requestId: crypto.randomUUID(), workingCandidate,
        candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength },
      } as any));
      const result = await service.applyGeneration(source, validation.base.generation, {}, validation);
      expect(result.publication.status).toBe('COMMITTED'); expect(roots().getFieldValue('TEXT')).toBe('candidate A');
      expect(disk.get('project.abs')).toBe(source);
      expect(result.acceptedSource?.binding).toEqual(result.evidence!.binding);
      expect(result.acceptedSource?.authorSource.pending).toBeFalse();
      expect(result.publication.absMirrored).toBe(disk.get('project.abs') === (await new AbsBaselineStore(port, scope).loadCommitted())!.abs);
      const observed = await service.observeApplication(validation.requestId);
      expect(observed.receipt.requestId).toBe(validation.requestId);
      expect(observed.applicationObservation.current).toBeTrue();
      expect(observed.acceptedSource.binding).toEqual(result.evidence!.binding);
      const saved: any = await project.save(scope.projectKey);
      expect(saved.projectSaved).toBeTrue(); expect(saved.publication.status).toBe('COMMITTED');
      expect(disk.get('project.abs')).toContain('TEXT="candidate A"'); expect(gate.busy).toBeFalse();
    });
    it('keeps the original History observation attached when the project switches during request validation', async () => {
      const tools = new AbsGenerationToolsService(service), open = spyOn(window['fs'], 'openProjectSyncStorage').and.callThrough();
      const hash = `sha256:${'a'.repeat(64)}`;
      const request = { version: 2, requestId: `pub2-${crypto.randomUUID()}`, action: 'history_observe', originalTargetPid: 101,
        history: { id: 'original-history-step', expected: { generation: 'original-base', scope, abiHash: hash, absHash: hash, mapHash: hash },
          base: { hash, bytes: 21 }, candidate: { hash, bytes: 21 } } };
      const observing = tools.execute('abs_recovery', request, undefined, undefined, undefined, scope.projectKey);
      project.currentProjectPath = 'D:/competing-project';
      expect(await observing).toEqual(jasmine.objectContaining({ ok: false, code: 'ABS_CONTEXT_STALE' }));
      expect(open).not.toHaveBeenCalled();
    });
    it('S3 observes the one History commit after a lost reply with a dirty author and rejects changed accepted files', async () => {
      await baseline(); select();
      const savedA: any = await project.save(scope.projectKey), sourceA = (await service.inspectHistoryProgram()).abs;
      roots().setFieldValue('History C before lost reply', 'TEXT');
      const savedC: any = await project.save(scope.projectKey), sourceC = disk.get('project.abs')!;
      const tools = new AbsGenerationToolsService(service), request = {
        version: 2, requestId: `pub2-${crypto.randomUUID()}`, action: 'history_publish',
        history: { id: crypto.randomUUID(), expected: savedC.evidence.binding,
          base: { source: sourceC, hash: await hashAbsText(sourceC), bytes: new TextEncoder().encode(sourceC).byteLength },
          candidate: { hash: await hashAbsText(sourceA), bytes: new TextEncoder().encode(sourceA).byteLength }, source: sourceA },
      };
      const stage = spyOn(AbsBaselineStore.prototype, 'stage').and.callThrough();
      await expectAsync((async () => {
        const published: any = await tools.execute('abs_recovery', request);
        expect(published.saveReceipt.state).toBe('completed'); expect(published.result.publication.status).toBe('COMMITTED');
        throw new Error('lost History reply');
      })())
        .toBeRejectedWithError('lost History reply');
      expect(roots().getFieldValue('TEXT')).toBe('before'); expect(disk.get('project.abs')).toBe(sourceC);
      const dirty = sourceC + '\n# newer independent author after the lost reply'; disk.set('project.abs', dirty);
      const before = [...disk], stageCount = stage.calls.count(), observe = () => tools.execute('abs_recovery', { ...request, action: 'history_observe' });
      const observed: any = await observe();
      expect(observed.saveReceipt.state).toBe('completed'); expect(observed.saveReceipt.requestId).toBe(request.requestId);
      expect(observed.publicationObservation.current).toBeTrue(); expect(observed.result.absPersistence.verified).toBeTrue();
      expect(observed.result.publication.status).toBe('COMMITTED'); expect(observed.result.publication.absMirrored).toBeFalse();
      expect(observed.result.acceptedSource.authorSource.pending).toBeTrue();
      expect(observed.result.acceptedSource.authorSource.hash).toBe(await hashAbsText(dirty));
      expect(observed.result.acceptedSource.binding).toEqual(observed.result.evidence.binding);
      expect(observed.result.evidence.binding.generation).not.toBe(savedA.evidence.binding.generation);
      for (const key of ['project.abi', 'project.abs.map.json', 'committed.json']) {
        const original = disk.get(key)!; disk.set(key, original + ' ');
        const changed: any = await observe(); expect(changed.publicationObservation?.current === true).withContext(key).toBeFalse();
        disk.set(key, original);
      }
      expect((await observe() as any).publicationObservation.current).toBeTrue();
      expect([...disk]).toEqual(before); expect(stage.calls.count()).toBe(stageCount); expect(gate.busy).toBeFalse();
    });
    it('S3 observes the one apply commit after a lost reply with a later author and rejects changed accepted files', async () => {
      enableNative(); await baseline(); select();
      const capture = await service.captureWorkingCandidate(), source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
      const workingCandidate = await retainWorkingCandidate(capture, source); disk.set('project.abs', source);
      const validation = await service.validateGeneration(source, await service.bindWorkingCandidate(source, {
        version: 2, requestId: crypto.randomUUID(), workingCandidate,
        candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength },
      } as any));
      const stage = spyOn(AbsBaselineStore.prototype, 'stage').and.callThrough();
      await expectAsync((async () => {
        const published = await service.applyGeneration(source, validation.base.generation, {}, validation);
        expect(published.publication?.status).toBe('COMMITTED');
        throw new Error('lost apply reply');
      })())
        .toBeRejectedWithError('lost apply reply');
      expect(roots().getFieldValue('TEXT')).toBe('candidate A');
      const dirty = source + '\n# later author remains editable'; disk.set('project.abs', dirty);
      const before = [...disk], stageCount = stage.calls.count(), observe = () => service.observeApplication(validation.requestId);
      const observed: any = await observe();
      expect(observed.receipt.requestId).toBe(validation.requestId); expect(observed.applicationObservation.current).toBeTrue();
      expect(observed.acceptedSource?.binding).toEqual(observed.evidence.binding);
      expect(observed.acceptedSource.authorSource.pending).toBeTrue();
      expect(observed.acceptedSource.authorSource.hash).toBe(await hashAbsText(dirty));
      expect(observed.receipt.candidate.hash).toBe(await hashAbsText(source));
      expect(observed.publication.status).toBe('COMMITTED');
      for (const key of ['project.abi', 'project.abs.map.json', 'committed.json']) {
        const original = disk.get(key)!; disk.set(key, original + ' ');
        let current = false;
        try { current = (await observe() as any).applicationObservation?.current === true; } catch { /* Corrupt accepted bytes grant no current authority. */ }
        expect(current).withContext(key).toBeFalse(); disk.set(key, original);
      }
      expect((await observe() as any).applicationObservation.current).toBeTrue();
      expect([...disk]).toEqual(before); expect(stage.calls.count()).toBe(stageCount); expect(gate.busy).toBeFalse();
    });
    it('native save and export retain an unapplied author draft while accepted generation follows the canvas', async () => {
      await baseline(); select();
      const draft = disk.get('project.abs')!.replace('TEXT="before"', 'TEXT="pending author"');
      disk.set('project.abs', draft);
      roots().setFieldValue('new UI Working', 'TEXT');
      const saved: any = await project.save(scope.projectKey);
      expect(saved.projectSaved).toBeTrue(); expect(saved.publication.status).toBe('COMMITTED');
      expect(saved.publication.absMirrored).toBeFalse(); expect(disk.get('project.abs')).toBe(draft);
      const exported = await service.exportGeneration();
      expect(exported.publication.status).toBe('COMMITTED'); expect(disk.get('project.abs')).toBe(draft);
      expect(exported.publication.acceptedSource?.authorSource.pending).toBeTrue();
      const accepted = (await new AbsBaselineStore(port, scope).readCommittedSnapshot())!;
      expect(accepted.projection.abs).toContain('new UI Working'); expect(accepted.projection.abs).not.toBe(draft);
      const capture = await service.captureWorkingCandidate();
      expect(capture.abs).toContain('new UI Working'); expect(capture.authorSource?.text).toBe(draft);
      expect(capture.authorSource?.hash).toBe(await hashAbsText(draft)); expect(capture.accepted).toBeDefined();
      const inspected = await service.inspectGeneration();
      expect(inspected.diagnostics.issues).not.toContain('ABS_SOURCE_CONFLICT');
      expect('authorSource' in inspected.diagnostics && inspected.diagnostics.authorSource?.pending).toBeTrue();
    });
    it('refreshes a clean author after UI changes without treating normalized and submitted source hashes as interchangeable', async () => {
      await baseline(); select();
      roots().setFieldValue('UI clean save', 'TEXT');
      const saved: any = await project.save(scope.projectKey);
      expect(saved.publication.status).toBe('COMMITTED'); expect(disk.get('project.abs')).toContain('UI clean save');
      const snapshot = (await new AbsBaselineStore(port, scope).readCommittedSnapshot())!;
      expect(snapshot.authorSource?.disposition).toBe('refreshed'); expect(disk.get('project.abs')).toBe(snapshot.projection.abs);
      expect((saved as any).acceptedSource.authorSource.pending).toBeFalse();
    });
    it('retains a competing author write and rolls back the precommit Working change', async () => {
      enableNative(); await baseline(); select();
      const capture = await service.captureWorkingCandidate(), source = capture.abs.replace('TEXT="before"', 'TEXT="candidate A"');
      const workingCandidate = await retainWorkingCandidate(capture, source); disk.set('project.abs', source);
      const validation = await service.validateGeneration(source, await service.bindWorkingCandidate(source, {
        version: 2, requestId: crypto.randomUUID(), workingCandidate,
        candidate: { hash: await hashAbsText(source), bytes: new TextEncoder().encode(source).byteLength },
      } as any));
      const competing = source + '\n# competing author survives';
      const lock = port.withLock.bind(port); let injected = false;
      port.withLock = operation => lock(access => operation({ ...access, replace: async (key, expected, content) => {
        const result = await access.replace(key, expected, content);
        if (!injected && key.startsWith('baselines/') && content?.includes('project-v1')) {
          injected = true; disk.set('project.abs', competing);
        }
        return result;
      } }));
      const result = await service.applyGeneration(source, validation.base.generation, {}, validation);
      expect(injected).toBeTrue(); expect(result.publication.status).toBe('CONFLICT');
      expect(result.publication.abiSaved).toBeFalse(); expect(disk.get('project.abs')).toBe(competing);
      expect(roots().getFieldValue('TEXT')).toBe('before'); expect(gate.busy).toBeFalse();
    });
    it('repairs damaged ABI and map through the full wire result and observes its exact original request without another writer', async () => {
      await baseline(); select();
      const draft = disk.get('project.abs')!.replace('TEXT="before"', 'TEXT="pending author"');
      disk.set('project.abs', draft); disk.set('project.abi', '{"damaged":true}'); disk.set('project.abs.map.json', '{"damagedMap":true}');
      const capture = await service.captureWorkingCandidate();
      const keys = ['project.abi', 'project.abs', 'project.abs.map.json', 'committed.json', 'prepared.json'];
      const names = ['abiHash', 'absHash', 'mapHash', 'committedHash', 'preparedHash'];
      const expected = Object.fromEntries(await Promise.all(keys.map(async (key, i) => [names[i], disk.has(key) ? await hashAbsText(disk.get(key)!) : null])));
      const observation = { version: 1, attachment: port.attachment, workingRevision: capture.working.revision, expected };
      const tools = new AbsGenerationToolsService(service), requestId = crypto.randomUUID();
      const input = { version: 2, requestId, action: 'reconcile_program', observation };
      const stage = spyOn(AbsBaselineStore.prototype, 'stage').and.callThrough();
      const save = spyOn(project, 'prepareSave').and.callThrough();
      const apply = spyOn(service, 'applyGeneration').and.callThrough();
      const result: any = await tools.execute('abs_recovery', input);
      expect(result.ok).toBeTrue(); expect(result.publication.status).toBe('COMMITTED'); expect(disk.get('project.abs')).toBe(draft);
      expect(result.receipt.requestId).toBe(requestId); expect(result.receipt.action).toBe('reconcile_program');
      expect(result.acceptedSource).toEqual(result.publication.acceptedSource);
      expect(result.acceptedSource?.binding).toEqual(result.receipt.output.binding);
      expect(result.publication.absMirrored).toBeFalse(); expect(result.acceptedSource?.authorSource.pending).toBeTrue();
      const accepted = (await new AbsBaselineStore(port, scope).readCommittedSnapshot())!;
      expect(disk.get('project.abi')).toBe(accepted.abi); expect(disk.get('project.abs.map.json')).toBe(absMapJson(accepted.projection.map));
      expect(result.recoveryArchive).toBeDefined(); expect(roots().getFieldValue('TEXT')).toBe('before');
      const stageCount = stage.calls.count(), saveCount = save.calls.count(), codeCount = editor.prepareProjectCode.calls.count();
      const laterDraft = draft + '\n# later author remains pending';
      disk.set('project.abs', laterDraft);
      const beforeObserve = [...disk];
      const observed: any = await tools.execute('abs_recovery', input);
      expect(observed.ok).toBeTrue(); expect(observed.reused).toBeTrue(); expect(observed.receipt.requestId).toBe(requestId);
      expect(observed.publication.generation).toBe(result.publication.generation);
      expect(observed.acceptedSource).toEqual(observed.publication.acceptedSource);
      expect(observed.acceptedSource.binding).toEqual(result.receipt.output.binding);
      expect(observed.acceptedSource.authorSource.hash).toBe(await hashAbsText(laterDraft));
      expect(observed.acceptedSource.authorSource.pending).toBeTrue(); expect(observed.publication.absMirrored).toBeFalse();
      expect([...disk]).toEqual(beforeObserve); expect(stage.calls.count()).toBe(stageCount); expect(save.calls.count()).toBe(saveCount);
      expect(editor.prepareProjectCode.calls.count()).toBe(codeCount); expect(apply).not.toHaveBeenCalled();
      expect(gate.busy).toBeFalse();
    });
  });
});
