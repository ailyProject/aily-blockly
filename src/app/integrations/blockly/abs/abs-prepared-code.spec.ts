import * as Blockly from 'blockly';
import 'blockly/blocks';
import { projectDataRuntime } from '@domain/project/public-api';
import { BlocklyGeneratorRuntimeService, getActiveProjectGenerator, getActiveProjectGeneratorRevision } from '../../../editors/blockly-editor/services/blockly-generator-runtime.service';
import { BlocklyProjectCodePreparation } from '../../../editors/blockly-editor/services/prepared-project-code';
import { BlocklyProjectRevision } from '../../../editors/blockly-editor/services/blockly-project-revision';
import { captureArduinoGeneratedArtifacts, isBuildWorkspaceBusyError, writePreparedArduinoGeneratedArtifacts } from '../../../editors/blockly-editor/services/generated-code-artifacts';
import { BlocklyService } from '../../../editors/blockly-editor/services/blockly.service';
import { _BuilderService } from '../../../editors/blockly-editor/services/builder.service';
import { BlocklyWorkspaceEditGate } from '../../../editors/blockly-editor/services/blockly-workspace-edit-lease';
import { SerialOperationQueue } from '@shared/public-api';
import { publishProjectText } from '@core/platform/public-api';

describe('prepared project code boundary', () => {
  let runtime: BlocklyGeneratorRuntimeService;
  let workspace: Blockly.Workspace;
  let preparation: BlocklyProjectCodePreparation;
  let revision: BlocklyProjectRevision;
  let pageId: string;
  let dataSession: string;
  let generator: any;

  const capture = () => {
    const document = Blockly.serialization.workspaces.save(workspace);

    return { document, revision: revision.observe(document), workspace, generator: getActiveProjectGenerator(),
      runtimeRevision: getActiveProjectGeneratorRevision(), pageId, dataSession };
  };

  beforeEach(() => {
    runtime = new BlocklyGeneratorRuntimeService(); workspace = new Blockly.Workspace();
    preparation = new BlocklyProjectCodePreparation(); revision = new BlocklyProjectRevision();
    pageId = 'main'; dataSession = 'session-1';
    generator = runtime.activate({ mode: 'arduino', getWorkspace: () => workspace as any });

    spyOn(projectDataRuntime, 'flushPending').and.resolveTo();
    spyOn(projectDataRuntime, 'prepareValue').and.resolveTo();
    spyOn(generator, 'workspaceToCode').and.returnValue('prepared code');
  });

  afterEach(() => { workspace.dispose(); runtime.destroy(); });

  it('reuses canonical bytes from a full capture and refreshes them after event-free edits', async () => {
    const captureText = () => {
      const snapshot = capture();

      return {...snapshot, documentText: revision.documentText};
    };

    const before = await preparation.prepare(captureText);

    Blockly.Events.disable();

    try {workspace.getVariableMap().createVariable('event-free edit');}
    finally {Blockly.Events.enable();}

    const after = await preparation.prepare(captureText);

    expect(after!.revision).toBeGreaterThan(before!.revision);
    expect(after!.sourceWorkspace!.documentText).toContain('event-free edit');
    expect(after!.sourceWorkspace!.documentText).toBe(revision.documentText);
  });

  it('rejects edits during a cooperative yield before generating or publishing stale code', async () => {
    await expectAsync(preparation.prepare(capture, false, async () => {
      workspace.getVariableMap().createVariable('edited while yielding');
    })).toBeRejectedWithError(/Project changed before code preparation/);

    expect(generator.workspaceToCode).not.toHaveBeenCalled();
  });

  it('rejects changes after generation at a cooperative yield', async () => {
    let yields = 0;

    await expectAsync(preparation.prepare(capture, false, async () => {
      if (++yields === 2) workspace.getVariableMap().createVariable('edited after generation');
    })).toBeRejectedWithError(/Project changed after code preparation/);
  });

  const productEditor = () => {
    const editor = Object.create(BlocklyService.prototype) as BlocklyService;
    const gate = new BlocklyWorkspaceEditGate();

    Object.defineProperty(editor, 'workspace', { get: () => workspace });

    Object.assign(editor, { projectCodePreparation: preparation, projectOperations: new SerialOperationQueue(), workspaceEditGate: gate,
      getActivePageId: () => pageId, assertWorkspaceEditAvailable: owner => gate.assertAvailable(owner),
      acquireWorkspaceEditLease: () => gate.acquire(), isWorkspaceEditBlocked: () => gate.blocked,
      captureProjectSnapshot: owner => { gate.assertAvailable(owner); return capture(); } });

    return editor;
  };

  it('serializes product code consumers under edit ownership and shares one prepared result', async () => {
    const editor = productEditor();

    const consume = jasmine.createSpy('consume').and.callFake(async (prepared, assertCurrent) => {
      expect(editor.isWorkspaceEditBlocked()).toBeTrue(); assertCurrent(); return prepared.code;
    });

    expect(await Promise.all([editor.runWithPreparedProjectCode(consume), editor.runWithPreparedProjectCode(consume)])).toEqual(['prepared code', 'prepared code']);
    expect(generator.workspaceToCode).toHaveBeenCalledTimes(1);
    expect(consume).toHaveBeenCalledTimes(2); expect(editor.isWorkspaceEditBlocked()).toBeFalse();
  });

  it('rejects a stale queued code consumer before generation or publication', async () => {
    const editor = productEditor(); const consume = jasmine.createSpy();
    const pending = editor.runWithPreparedProjectCode(consume); pageId = 'other';

    await expectAsync(pending).toBeRejectedWithError(/context changed/);
    expect(consume).not.toHaveBeenCalled(); expect(generator.workspaceToCode).not.toHaveBeenCalled();
  });

  it('prepares background code without acquiring an exclusive edit lease', async () => {
    const editor = productEditor();
    const acquire = spyOn(editor, 'acquireWorkspaceEditLease').and.callThrough();

    const consume = jasmine.createSpy('consume').and.callFake((_prepared, assertCurrent) => {
      expect(editor.isWorkspaceEditBlocked()).toBeFalse(); assertCurrent();
    });

    expect(await editor.runWithBackgroundProjectCode(consume, () => false)).toBeTrue();
    expect(acquire).not.toHaveBeenCalled();
    expect(consume).toHaveBeenCalledTimes(1);
  });

  it('ignores view state across build publication without ignoring block edits or changing the project document', async () => {
    const editor = productEditor();
    const viewState = { scale: 1, scrollX: 0, scrollY: 0 };
    Object.assign(editor, {
      buildRevision: new BlocklyProjectRevision(),
      buildCodePreparation: new BlocklyProjectCodePreparation(),
      getProjectDocument: () => ({ pages: [{ id: pageId, content: capture().document, viewState }] }),
    });
    const initial = editor.captureBuildSnapshot();
    const ready = await editor.runWithBackgroundProjectCode((prepared, assertCurrent) => {
      expect(prepared.sourceWorkspace?.documentText).toBe(initial.documentText);
      Object.assign(viewState, { scale: 0.5, scrollX: 42, scrollY: -10 });
      assertCurrent();
    }, () => false, false, 'build');
    expect(ready).toBeTrue();
    expect(editor.captureBuildSnapshot().revision).toBe(initial.revision);
    expect(editor.getProjectDocument().pages[0].viewState).toBe(viewState);

    workspace.getVariableMap().createVariable('changed after capture');
    expect(editor.captureBuildSnapshot().revision).toBeGreaterThan(initial.revision);
  });

  it('waits to verify a build while a queued save holds the workspace', async () => {
    const editor = productEditor();
    let begin!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { begin = resolve; });
    const released = new Promise<void>(resolve => { finish = resolve; });
    const save = editor.runProjectOperation(async () => {
      const lease = editor.acquireWorkspaceEditLease();
      try { begin(); await released; }
      finally { lease.release(); }
    });
    await started;
    const read = jasmine.createSpy('source').and.callFake(() => editor.isWorkspaceEditInProgress());
    const after = editor.readAfterWorkspaceEdit(read);
    expect(read).not.toHaveBeenCalled();
    finish();
    await save;
    expect(await after).toBeFalse();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps an in-flight build current across layout moves but regenerates and rejects changed execution order', async () => {
    const editor = productEditor();
    const first = workspace.newBlock('math_number', 'first'), second = workspace.newBlock('math_number', 'second');
    second.moveBy(0, 200);
    generator.workspaceToCode.and.callThrough();
    generator.forBlock.math_number = (block: Blockly.Block) => {
      generator.addLoop(block.id, block.id + '(' + block.getFieldValue('NUM') + ');');
      return '';
    };
    Object.assign(editor, {
      buildRevision: new BlocklyProjectRevision(), buildCodePreparation: preparation,
      getProjectDocument: () => ({ pages: [{ id: pageId, content: Blockly.serialization.workspaces.save(workspace) }] }),
    });
    const builder = Object.assign(Object.create(_BuilderService.prototype), {
      blocklyService: editor, projectService: { currentProjectPath: '/project' },
    });
    const prepare = async () => {
      let code: string | undefined;
      expect(await editor.runWithBackgroundProjectCode(prepared => { code = prepared.code; }, () => false, false, 'build')).toBeTrue();
      return code!;
    };
    const original = await prepare();
    expect(original).toMatch(/first\(0\);[\s\S]*second\(0\);/);
    const initial = editor.captureBuildSnapshot();
    const guard = builder.captureBuildSourceGuard(workspace, '/project', initial.revision);
    first.moveBy(25, 30);
    expect(guard).not.toThrow();
    first.moveBy(90, -40); second.moveBy(90, -40);
    expect(guard).not.toThrow();
    expect(await prepare()).toBe(original);
    expect(generator.workspaceToCode).toHaveBeenCalledTimes(2);
    await prepare();
    expect(generator.workspaceToCode).toHaveBeenCalledTimes(2);
    first.moveBy(0, 300);
    expect(editor.captureBuildSnapshot().documentText).toBe(initial.documentText);
    expect(guard).toThrowError(/BUILD_SOURCE_STALE/);
    const reordered = await prepare();
    expect(reordered).toMatch(/second\(0\);[\s\S]*first\(0\);/);
    const fresh = builder.captureBuildSourceGuard(workspace, '/project', editor.captureBuildSnapshot().revision);
    first.setFieldValue('8', 'NUM');
    expect(fresh).toThrowError(/BUILD_SOURCE_STALE/);
    expect(await prepare()).toContain('first(8);');
  });

  it('defers background work when editing starts while waiting in the project queue', async () => {
    const editor = productEditor(); const consume = jasmine.createSpy('consume');
    let editing = false;
    const pending = editor.runWithBackgroundProjectCode(consume, () => editing);

    editing = true;

    expect(await pending).toBeFalse();
    expect(generator.workspaceToCode).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();

    editing = false;

    expect(await editor.runWithBackgroundProjectCode(consume, () => editing)).toBeTrue();
  });

  it('lets edits continue during resource preparation and discards stale background results', async () => {
    const editor = productEditor(); const consume = jasmine.createSpy('consume');

    (projectDataRuntime.prepareValue as jasmine.Spy).and.callFake(async () => {
      expect(editor.isWorkspaceEditBlocked()).toBeFalse();
      workspace.getVariableMap().createVariable('typed while preparing');
    });

    expect(await editor.runWithBackgroundProjectCode(consume, () => false)).toBeFalse();
    expect(generator.workspaceToCode).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    (projectDataRuntime.prepareValue as jasmine.Spy).and.resolveTo();

    expect(await editor.runWithBackgroundProjectCode(consume, () => false)).toBeTrue();
  });

  it('rechecks editor activity after resource awaits even when the document has not changed', async () => {
    const editor = productEditor(); const consume = jasmine.createSpy('consume');
    let editing = false;

    (projectDataRuntime.prepareValue as jasmine.Spy).and.callFake(async () => { editing = true; });

    expect(await editor.runWithBackgroundProjectCode(consume, () => editing)).toBeFalse();
    expect(generator.workspaceToCode).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
  });

  it('retries an intervening edit when the host serializes the guard failure as not committed', async () => {
    const editor = productEditor();

    expect(await editor.runWithBackgroundProjectCode(async (_prepared, assertCurrent) => {
      await publishProjectText('D:/project', 'package.json', 'after', 'before', assertCurrent, {
        replaceProjectText: async (_request, guard) => {
          await Promise.resolve();
          expect(editor.isWorkspaceEditBlocked()).toBeFalse();
          workspace.getVariableMap().createVariable('next edit');

          try { guard(); } catch (error) {
            return { status: 'NOT_COMMITTED', code: 'PROJECT_FILE_WRITE_FAILED', error: error.message };
          }

          throw new Error('Expected the captured revision to be stale');
        },
      });
    }, () => false)).toBeFalse();

    expect(await editor.runWithBackgroundProjectCode(() => {}, () => false)).toBeTrue();
  });

  it('drops background results after a runtime replacement without hiding real generator failures', async () => {
    const editor = productEditor(); const consume = jasmine.createSpy('consume');

    (projectDataRuntime.prepareValue as jasmine.Spy).and.callFake(async () => runtime.updateBoardConfig({changed: true}));

    expect(await editor.runWithBackgroundProjectCode(consume, () => false)).toBeFalse();
    expect(consume).not.toHaveBeenCalled();
    (projectDataRuntime.prepareValue as jasmine.Spy).and.resolveTo();

    generator.workspaceToCode.and.throwError('bad generator');
    await expectAsync(editor.runWithBackgroundProjectCode(consume, () => false)).toBeRejectedWithError('bad generator');
    expect(editor.isWorkspaceEditBlocked()).toBeFalse();
  });

  it('guards consumer continuations and releases the lease after state changes', async () => {
    const editor = productEditor();

    await expectAsync(editor.runWithPreparedProjectCode(async (_prepared, assertCurrent) => {
      await Promise.resolve(); workspace.getVariableMap().createVariable('intervening edit'); assertCurrent();
    })).toBeRejectedWithError(/changed before code publication/);

    expect(editor.isWorkspaceEditBlocked()).toBeFalse();
    expect(await editor.runWithPreparedProjectCode(prepared => prepared.code)).toBe('prepared code');
    expect(generator.workspaceToCode).toHaveBeenCalledTimes(2);
  });

  it('does not relabel cached code when state changes between preparation return and consumer continuation', async () => {
    const editor = productEditor();

    await editor.runWithPreparedProjectCode(prepared => prepared.code);

    const prepare = editor.prepareProjectCode.bind(editor);

    spyOn(editor, 'prepareProjectCode').and.callFake(async (...args) => {
      const result = await prepare(...args);

      queueMicrotask(() => workspace.getVariableMap().createVariable('late cache-hit edit'));

      return result;
    });

    const consume = jasmine.createSpy('consume');

    await expectAsync(editor.runWithPreparedProjectCode(consume)).toBeRejectedWithError(/changed before code publication/);
    expect(consume).not.toHaveBeenCalled(); expect(generator.workspaceToCode).toHaveBeenCalledTimes(1);
  });

  it('generates once, adopts synchronous model registration and reuses the resulting persisted revision', async () => {
    generator.workspaceToCode.and.callFake(() => { workspace.getVariableMap().createVariable('device', 'runtime-type'); return 'prepared code'; });

    const before = capture().revision;
    const result = await preparation.prepare(capture);

    expect(capture().revision).toBeGreaterThan(before);
    expect(workspace.getVariableMap().getAllVariables().length).toBe(1);
    expect(result.code).toBe('prepared code');
    expect(result.sourceWorkspace.revision).toBe(capture().revision);
    expect(result.sourceWorkspace.documentText).toContain('device');
    expect(await preparation.prepare(capture)).toBe(result);
    expect(generator.workspaceToCode).toHaveBeenCalledTimes(1);
  });

  it('captures detached artifacts and the map after workspaceToCode replaces mutable generator state', async () => {
    const artifact = { fileName: 'variables_data-12345678.h', content: 'original header', sourceTag: 'data' };
    const mapping = { blockId: 'b', codeSnippet: 'original' };

    spyOn(generator, 'getGeneratedArtifacts').and.returnValue([artifact]);
    generator.workspaceToCode.and.callFake(() => { generator.blockCodeMap = new Map([['b', mapping]]); return 'original code'; });

    const result = await preparation.prepare(capture);

    artifact.content = 'later header'; mapping.codeSnippet = 'later'; generator.blockCodeMap.clear();

    expect(result.artifacts[0].content).toBe('original header');
    expect(JSON.parse(result.blockCodeMapText)[0][1].codeSnippet).toBe('original');
    expect(Object.isFrozen(result)).toBeTrue(); expect(Object.isFrozen(result.artifacts[0])).toBeTrue();

    const capturedText = result.sourceWorkspace.documentText;

    workspace.getVariableMap().createVariable('later edit');
    expect(result.sourceWorkspace.documentText).toBe(capturedText);
    expect(result.sourceWorkspace.documentText).not.toContain('later edit');
  });

  it('rejects changes during the resource await before executing any generator', async () => {
    (projectDataRuntime.prepareValue as jasmine.Spy).and.callFake(async () => workspace.getVariableMap().createVariable('external edit'));

    await expectAsync(preparation.prepare(capture)).toBeRejectedWithError(/before code preparation/);
    expect(generator.workspaceToCode).not.toHaveBeenCalled();
  });

  it('rejects runtime replacement during resource preparation', async () => {
    (projectDataRuntime.prepareValue as jasmine.Spy).and.callFake(async () => runtime.rebuild());

    await expectAsync(preparation.prepare(capture)).toBeRejectedWithError(/runtime changed/);
    expect(generator.workspaceToCode).not.toHaveBeenCalled();
  });

  it('never reuses a result for a changed page, resource session or persisted state', async () => {
    await preparation.prepare(capture);

    pageId = 'other'; await preparation.prepare(capture);
    dataSession = 'session-2'; await preparation.prepare(capture);

    workspace.getVariableMap().createVariable('new model'); await preparation.prepare(capture);
    expect(generator.workspaceToCode).toHaveBeenCalledTimes(4);
    await preparation.prepare(capture, true);
    expect(generator.workspaceToCode).toHaveBeenCalledTimes(5);
  });

  it('invalidates code for board configuration and library registration without a workspace edit', async () => {
    await preparation.prepare(capture);

    const revisionBefore = capture().revision;

    runtime.updateBoardConfig({ pins: [1, 2] }); await preparation.prepare(capture);
    runtime.loadGenerator('prepared-code-test.js', 'window.preparedCodeLibrary = true;'); await preparation.prepare(capture);
    expect(capture().revision).toBe(revisionBefore);
    expect(generator.workspaceToCode).toHaveBeenCalledTimes(3);
  });

  it('rejects configuration changes while waiting for resources', async () => {
    (projectDataRuntime.prepareValue as jasmine.Spy).and.callFake(async () => runtime.updateBoardConfig({ changed: true }));

    await expectAsync(preparation.prepare(capture)).toBeRejectedWithError(/runtime changed/);
    expect(generator.workspaceToCode).not.toHaveBeenCalled();
  });

  it('does not adopt a late asynchronous generator mutation or cache its output', async () => {
    generator.workspaceToCode.and.callFake(() => { queueMicrotask(() => workspace.getVariableMap().createVariable('late model')); return 'stale code'; });
    await expectAsync(preparation.prepare(capture)).toBeRejectedWithError(/after code preparation/);
    generator.workspaceToCode.and.returnValue('latest code');
    expect((await preparation.prepare(capture)).code).toBe('latest code');
    expect(generator.workspaceToCode).toHaveBeenCalledTimes(2);
  });

  it('retains a generation failure for the same revision without replay or partial artifact publication', async () => {
    generator.workspaceToCode.and.callFake(() => { workspace.getVariableMap().createVariable('registered before failure'); throw new Error('unfinished code'); });

    const result = await preparation.prepare(capture);

    expect(result).toEqual({ code: null, artifacts: null, blockCodeMapText: null, error: 'unfinished code', revision: capture().revision });
    expect(await preparation.prepare(capture)).toBe(result);
    expect(generator.workspaceToCode).toHaveBeenCalledTimes(1);
    preparation.clear();
    await preparation.prepare(capture);
    expect(generator.workspaceToCode).toHaveBeenCalledTimes(2);
  });

  it('rejects compiling native functions without their library while keeping the document editable', async () => {
    generator.workspaceToCode.and.callThrough();

    const definition = workspace.newBlock('procedures_defnoreturn');
    const consume = jasmine.createSpy('compile');
    const editor = productEditor();
    const result = await preparation.prepare(capture);

    expect(result!.code).toBeNull(); expect(result!.artifacts).toBeNull();
    expect(result!.error).toContain('BLOCKLY_GENERATOR_MISSING');
    expect(result!.error).toContain('procedures_defnoreturn');
    await expectAsync(editor.runWithPreparedProjectCode(consume)).toBeRejectedWithError(/procedures_defnoreturn/);
    expect(consume).not.toHaveBeenCalled(); expect(editor.isWorkspaceEditBlocked()).toBeFalse();
    definition.setFieldValue('still editable', 'NAME');
    expect(JSON.stringify(Blockly.serialization.workspaces.save(workspace))).toContain('still editable');
    // Installing the library invalidates the failure without changing workspace bytes.
    runtime.loadGenerator('restored-functions/generator.js', 'Arduino.forBlock.procedures_defnoreturn = () => "";');
    expect((await preparation.prepare(capture))!.code).toContain('void setup()');
    await editor.runWithPreparedProjectCode(consume);
    expect(consume).toHaveBeenCalledTimes(1);
  });

  it('allows explicitly disabled blocks without generators to remain in the editable project', async () => {
    generator.workspaceToCode.and.callThrough();
    workspace.newBlock('procedures_defnoreturn').setDisabledReason(true, 'MANUALLY_DISABLED');

    const result = await preparation.prepare(capture);

    expect(result!.error).toBeUndefined(); expect(result!.code).toContain('void setup()');
  });

  it('does not publish an asynchronous generator return value as code', async () => {
    generator.workspaceToCode.and.returnValue(Promise.resolve('too late'));

    const result = await preparation.prepare(capture);

    expect(result.code).toBeNull(); expect(result.artifacts).toBeNull();
    expect(result.error).toContain('synchronous');
  });

  it('publishes the captured headers and sketch through one protected host call', async () => {
    const oldBuilder = window['builder'];
    const publish = jasmine.createSpy('publishArduinoGeneratedCode');

    window['builder'] = { publishArduinoGeneratedCode: publish };

    try {
      const artifact = { fileName: 'variables_data-12345678.h', content: 'prepared header', sourceTag: 'data' };
      const source = { getGeneratedArtifacts: jasmine.createSpy().and.returnValue([artifact]) };
      const captured = captureArduinoGeneratedArtifacts(source);

      artifact.content = 'later output'; source.getGeneratedArtifacts.and.throwError('runtime disposed');

      await writePreparedArduinoGeneratedArtifacts('D:/project', captured, 'prepared sketch');

      expect(publish).toHaveBeenCalledOnceWith('D:/project', {
        artifacts: [{ fileName: 'variables_data-12345678.h', content: 'prepared header', sourceTag: 'data' }],
        sketchCode: 'prepared sketch',
      });

      expect(source.getGeneratedArtifacts).toHaveBeenCalledTimes(1);
    } finally { window['builder'] = oldBuilder; }
  });

  it('does not silently bypass protection when the preload is old', async () => {
    const oldBuilder = window['builder']; window['builder'] = {};

    try {
      await expectAsync(writePreparedArduinoGeneratedArtifacts('D:/project', [])).toBeRejectedWithError(/host capability mismatch/);
      await expectAsync(writePreparedArduinoGeneratedArtifacts('D:/project', null)).toBeResolved();
    } finally { window['builder'] = oldBuilder; }
  });

  it('requires the source archive capability and returns its receipt for an explicit preserving publication', async () => {
    const oldBuilder = window['builder'], receipt = { changed: true, sourceArchive: { version: 1 as const,
      manifest: '.aily/generated-source-archives/id/manifest.json', hash: `sha256:${'a'.repeat(64)}`, fileCount: 1, bytes: 3 } };

    const publish = jasmine.createSpy('publish').and.returnValue(receipt);

    window['builder'] = { publishArduinoGeneratedCode: publish };

    try {
      await expectAsync(writePreparedArduinoGeneratedArtifacts('D:/project', [], 'prepared sketch', { preserveSuperseded: true }))
        .toBeRejectedWithError(/preservation bridge unavailable/);

      expect(publish).not.toHaveBeenCalled();

      window['builder'].generatedSourceArchiveVersion = 1;

      expect(await writePreparedArduinoGeneratedArtifacts('D:/project', [], 'prepared sketch', { preserveSuperseded: true })).toBe(receipt);
      expect(publish).toHaveBeenCalledOnceWith('D:/project', { artifacts: [], sketchCode: 'prepared sketch', preserveSuperseded: true });
    } finally { window['builder'] = oldBuilder; }
  });

  it('recognizes a busy build lease without treating other publication failures as retryable', () => {
    expect(isBuildWorkspaceBusyError(Object.assign(new Error('BUILD_WORKSPACE_BUSY: busy'), { code: 'BUILD_WORKSPACE_BUSY' }))).toBeTrue();
    expect(isBuildWorkspaceBusyError(new Error('BUILD_WORKSPACE_BUSY: Another host build/preprocess owns this project.'))).toBeTrue();
    expect(isBuildWorkspaceBusyError(new Error('BUILD_PUBLICATION_INVALID: Invalid generated code.'))).toBeFalse();
  });

  it('rejects artifact paths outside the generated header namespace and skips unsupported runtimes', () => {
    expect(() => captureArduinoGeneratedArtifacts({ getGeneratedArtifacts: () => [{ fileName: '../user.h', content: 'x' }] })).toThrowError(/Invalid/);
    expect(captureArduinoGeneratedArtifacts({})).toBeNull();
  });
});
