import type * as Blockly from 'blockly';
import { cloneBlocklyJson } from '@domain/project/project-document/public-api';
import type { NativeCandidateRequest, NativeCandidateResult } from './blockly-native-candidate-protocol';
import { createAbsReadbackVerifier } from '../../../integrations/blockly/abs/abs-readback';
import { normalizeAbsSerializedWorkspace } from '../../../integrations/blockly/abs/abs-serialized-workspace';
import { orderAbsNativeFields } from '../../../integrations/blockly/abs/abs-native-field-order';
import { withNativeStateLoading } from './blockly-native-state-loading';
import { loadBlocklyWorkspace } from '../utils/blockly-performance';
import { prepareNativeProjectDataFields } from '@domain/project/project-data/public-api';
import type { PreparedDataReader } from '@domain/project/project-data/public-api';
import { NativeUiTasks, nativeUiSemanticSnapshot } from './blockly-native-ui-tasks';
import { captureArduinoGeneratedArtifacts } from './generated-code-artifacts';
import { createNativeModelVerifier } from './blockly-native-model-effects';
import { captureGeneratorProjectEffects } from './generator-project-effects';
import { retainAbsRootLayout } from '../../../integrations/blockly/abs/abs-program-state';
import type { NativeCandidateProgress } from './blockly-native-progress';
import { layoutAbsNewRoots } from '../../../integrations/blockly/abs/abs-new-root-layout';
import { beginNativeFieldDependencies } from './blockly-native-field-dependencies';
import { captureCustomFunctionRegistration } from './blockly-custom-function-contract';
import { assertNativeOutputStable, type NativeGenerationEvidence } from './blockly-native-generation-evidence';

/** Complete merged state, including dormant shadows and metadata, not the scratch tree. */
export async function verifyNativeAbi(native: typeof Blockly, workspace: Blockly.Workspace,
  request: NonNullable<NativeCandidateRequest['verify']>, generator: Blockly.Generator | undefined,
  assertClean: () => void, readPrepared: PreparedDataReader, uiTasks = new NativeUiTasks(), progress: NativeCandidateProgress = () => {},
  prepareComments: () => Promise<void> = async () => {}, yieldUi?: () => Promise<void>): Promise<NativeCandidateResult> {
  const expected = cloneBlocklyJson(request.state);
  const verify = createAbsReadbackVerifier(expected, { fieldDefinition: (_type, name, id) => request.contracts.fields[id]?.[name] });
  // Variable identities are explicit inputs; other serializers still need ownership.
  if (Object.keys(expected).some(key => !['blocks', 'variables', '$ailyProjectData'].includes(key))) throw new Error('Native ABI model/resource ownership is not prepared.');
  if (!generator) throw new Error('Native ABI verification requires the actual project generator.');
  const detached = cloneBlocklyJson(expected);
  const construction = beginNativeFieldDependencies(native, workspace, uiTasks, request.uiPhase, true);
  try {
    progress('load');
    orderAbsNativeFields(detached, request.contracts);
    // A normal Blockly append flushes layout for every root. Use the editor's
    // real batched serializer inside this realm, including native SVG and
    // custom serializer hooks. Keep headless/test workspaces on their loader.
    withNativeStateLoading(native, workspace, detached, () => workspace.rendered && detached.blocks.blocks.length > 1
      ? loadBlocklyWorkspace(workspace as Blockly.WorkspaceSvg, detached)
      : native.serialization.workspaces.load(detached, workspace));
    construction.prepare();
    const customFunctions = captureCustomFunctionRegistration(native.Blocks);
    await prepareComments();
    assertClean();
    const capture = () => uiTasks.withoutScheduling(() => {
      customFunctions?.prepareSerialization(workspace);
      const state = normalizeAbsSerializedWorkspace(native.serialization.workspaces.save(workspace));
      // Candidate graphics may settle their own layout. Only program semantics
      // are validated here; the host retains the latest editor layout at apply.
      // Normalize only this detached readback, never restore live positions here.
      retainAbsRootLayout(state, expected);
      assertClean();
      verify(state);
      return state;
    });
    capture();
    progress('resources');
    await prepareNativeProjectDataFields(workspace, readPrepared, assertClean);
    capture(); // Preparation cannot change serialized fields, blocks or models.
    // Match host placement BEFORE deferred callbacks. Never restore live positions
    // after UI settlement: that could hide a callback changing generation order.
    // Coordinates remain editor-owned; only the detached readback is normalized.
    if (request.newRootIds?.length) {
      const roots = new Set(expected.blocks.blocks.map(block => block.id));
      if (new Set(request.newRootIds).size !== request.newRootIds.length || request.newRootIds.some(id => !roots.has(id))) {
        throw new Error('Native new-root placement requires unique final root identities.');
      }
      layoutAbsNewRoots(cloneBlocklyJson(expected), request.newRootIds, workspace as Blockly.WorkspaceSvg, assertClean, native);
      capture(); // Moving a block must not change fields, connections or models.
    }
    if (yieldUi) await construction.finishCooperatively(yieldUi, assertClean);
    else construction.finish();
    const deferredUi = uiTasks.hasPending;
    progress('ui');
    const settleUi = async () => {
      const snapshot = () => nativeUiSemanticSnapshot(native, workspace);
      if (yieldUi) await uiTasks.drainCooperatively(snapshot, yieldUi, assertClean);
      else uiTasks.drain(snapshot);
    };
    if (request.uiPhase !== 'before-ui') await settleUi();
    let generatedState: ReturnType<typeof capture> | undefined;
    const readOutput = (code: string) => uiTasks.withoutScheduling(() => ({
      code, artifacts: captureArduinoGeneratedArtifacts(generator), projectMacros: captureGeneratorProjectEffects(generator, workspace),
    }));
    const verifyModels = createNativeModelVerifier(window, generator, request.modelDeclarations ?? [], workspace);
    const generate = () => verifyModels(() => {
      progress('generate');
      const code = generator.workspaceToCode(workspace);
      if (typeof code !== 'string') throw new Error('Native generator did not complete synchronously.');
      const output = readOutput(code);
      generatedState = capture();
      return output;
    });
    const scheduled = uiTasks.scheduledCount;
    const { output } = generate();
    const generatedUi = uiTasks.scheduledCount !== scheduled;
    const generationEvidence: NativeGenerationEvidence = { ...output, deferredUi: deferredUi || uiTasks.hasPending || generatedUi };
    progress('ui');
    let settlesAfterGeneration = request.uiPhase !== 'before-ui' && uiTasks.hasPending;
    if (request.uiPhase !== 'before-ui') await settleUi();
    if (generatedUi) {
      if (settlesAfterGeneration) assertNativeOutputStable(output, readOutput(output.code));
      // Compare the same invocation in independent realms, with and without
      // settlement. A callback can change future code through a closure alone.
      const replay = generate();
      generationEvidence.afterGenerationUi = { ...replay.output, reusedModels: replay.reused };
      settlesAfterGeneration = request.uiPhase !== 'before-ui' && uiTasks.hasPending;
      if (settlesAfterGeneration) {
        await settleUi();
        const second = generationEvidence.afterGenerationUi;
        assertNativeOutputStable(second, readOutput(second.code));
      }
    }
    assertClean();
    progress('readback');
    // Generation already captured a complete verified state. Only intervening
    // callbacks require another capture; retain the independent second read to
    // detect serializer/getter side effects even when no callbacks were queued.
    const state = settlesAfterGeneration ? capture() : generatedState!;
    // Serialization/getters must not hide a deferred synchronous change on the first read.
    capture();
    return { state, structures: [], generationEvidence };
  } finally { construction.dispose(); }
}
