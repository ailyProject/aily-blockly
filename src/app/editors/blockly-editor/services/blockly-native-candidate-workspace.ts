import type * as Blockly from 'blockly';
import type { NativeCandidateBlock, NativeCandidateResult } from './blockly-native-candidate-protocol';
import type { createNativeStructureObserver } from './blockly-native-structure';
import { NativeCandidateModels } from './blockly-native-models';
import { retireNativeInputDefault, withNativeBlockCreation, type NativeOwnedOperation } from './blockly-native-block-effects';
import { NativeDefaultCreations } from './blockly-native-defaults';
import type { AbsNativeCreation } from '../../../integrations/blockly/abs/abs-native-binding';
import { NativeShadowEvidence, type NativeShadowSnapshot } from './blockly-native-shadows';
import { captureNativeBlock } from './blockly-native-instance';
import { normalizeAbsSerializedWorkspace } from '../../../integrations/blockly/abs/abs-serialized-workspace';
import { indexAbsAbi } from '../../../integrations/blockly/abs/abs-abi-index';
import { AbsSyncError, type AbsAbiBlock } from '../../../integrations/blockly/abs/abs-state';
import { absJson } from '../../../integrations/blockly/abs/abs-json';
import { declaredMediaImportFieldType } from '../../../integrations/blockly/project-media-target';
import { initializeNativeCandidateBlock } from './blockly-native-graphics';
import { assertNativeBudget } from './blockly-native-budget';
import { captureCustomFunctionRegistration } from './blockly-custom-function-contract';

const sameJsonValue = (actual: unknown, expected: unknown): boolean =>
  actual !== undefined && expected !== undefined && absJson(actual) === absJson(expected);

export class NativeFieldValueRejected extends Error {}

/** One strict native executor for explicit diagnostic fields and ABS-bound requests. */
export class NativeCandidateWorkspace {
  private readonly requested = new Map<string, NativeCandidateBlock>();
  private readonly connections = new Map<Blockly.Block, Map<string, string | null>>();
  private readonly createdBy = new Map<Blockly.Block, string | undefined>();
  private readonly writtenFields = new Map<Blockly.Block, Map<string, Blockly.Field>>();
  readonly creations: NativeDefaultCreations;
  readonly shadows: NativeShadowEvidence;
  private creationScope: NativeOwnedOperation | undefined;

  constructor(readonly native: typeof Blockly, readonly workspace: Blockly.Workspace,
    readonly observer: ReturnType<typeof createNativeStructureObserver>, readonly assertClean: () => void,
    readonly models = new NativeCandidateModels(workspace), replay?: AbsNativeCreation[],
    private readonly declarations = new Map<string, Record<string, any>>()) {
    this.creations = new NativeDefaultCreations(native, replay);
    this.shadows = new NativeShadowEvidence(native, workspace, block => this.createdBy.get(block), id => this.requested.has(id),
      (block, state) => captureNativeBlock(this, declarations, block, state),
      action => this.creationScope ? this.creationScope(undefined, action) : action());
  }

  private owned<T>(owner: string, operation: () => T): T {
    return this.shadows.run(owner, () => withNativeBlockCreation(this.workspace, run => {
      const previous = this.creationScope; this.creationScope = run;
      try { return run(owner, operation); } finally { this.creationScope = previous; }
    }, (block, _id, source) => {
      this.createdBy.set(block, source);
      this.shadows.observe(block);
      assertNativeBudget('createdBlocks', this.createdBy.size, 'creation');
      // Match native deserialization: disable tracking before attaching the
      // requested descendants. Doing this recursively at every finished block
      // traverses the same long statement chain once for each ancestor.
      if (block.workspace.rendered) (block as Blockly.BlockSvg).setConnectionTracking(false);
    }, (type, id, source) => {
      const definition = this.native.Blocks[type];
      if (definition) this.observer.observeNativeBlockDefinition(definition);
      const assigned = this.creations.allocate(type, id, source);
      if (assigned && this.workspace.getBlockById(assigned)) throw new Error('Native creation cannot reuse a live block identity.');
      return assigned;
    }));
  }

  create(operation: NativeCandidateBlock, start?: number): Blockly.Block {
    if (typeof operation.id !== 'string' || !operation.id || this.requested.has(operation.id)) throw new Error('Native candidate IDs must be unique and explicit.');
    assertNativeBudget('blocks', this.requested.size + 1, 'creation');
    const definition = this.native.Blocks[operation.type];
    if (!definition) throw new Error(`Native block is unavailable: ${operation.type}.`);
    this.observer.observeNativeBlockDefinition(definition);
    const request = { ...structuredClone(operation), fields: [] };
    this.requested.set(operation.id, request);
    if (start !== undefined) this.creations.owner(operation.id, start);
    const block = this.owned(operation.id, () => this.workspace.newBlock(operation.type, operation.id));
    this.assertClean();
    if (Object.hasOwn(operation, 'extraState')) {
      this.owned(block.id, () => {
        if (typeof block.loadExtraState === 'function') {
          block.loadExtraState(structuredClone(request.extraState));
        } else if (typeof block.domToMutation === 'function') {
          // Blockly serializes legacy mutators as XML strings in extraState.
          // Use the same native loader; never discard state or guess JSON-to-XML mappings.
          if (typeof request.extraState !== 'string') throw new Error(`Block ${operation.type} requires XML mutation state.`);
          block.domToMutation(this.native.utils.xml.textToDom(request.extraState));
        } else {
          throw new Error(`Block ${operation.type} does not support extraState.`);
        }
      });
      this.assertClean();
    }
    for (const field of operation.fields) this.field(block, field.name, field.value);
    return block;
  }

  /** Like native deserialization, initialize views after fields/models are bound.
   * Initializing a FieldVariable sooner invents its default variable model. */
  initializeViews(): void {
    for (const block of this.workspace.getAllBlocks(false)) {
      const owner = this.createdBy.get(block);
      if (!owner) throw new Error('Native view initialization requires block ownership.');
      this.owned(owner, () => initializeNativeCandidateBlock(block));
      this.assertClean();
    }
  }

  /** Connection ownership, not block type, determines which defaults can survive. */
  defaultInputs(): Array<{ owner: number; input: string; blocks: Blockly.Block[] }> {
    const defaults: Array<{ owner: number; input: string; blocks: Blockly.Block[] }> = [];
    const admitted = new Set<string>(this.requested.keys());
    for (const id of this.requested.keys()) {
      const block = this.workspace.getBlockById(id), owner = this.creations.source(id);
      if (!block) throw new Error('Native candidate lost a requested block.');
      for (const input of block.inputList) {
        const child = input.connection?.targetBlock();
        if (!child || this.requested.has(child.id)) continue;
        const tree = child.getDescendants(false);
        if (owner === undefined || this.connections.get(block)?.has(input.name) || child.getParent() !== block
          || tree.some(item => this.createdBy.get(item) !== id || admitted.has(item.id))) {
          throw new Error('Native default subtree has unrequested blocks without unique connection ownership.');
        }
        tree.forEach(item => admitted.add(item.id));
        defaults.push({ owner, input: input.name, blocks: tree });
      }
    }
    const live = this.workspace.getAllBlocks(false);
    if (live.length !== admitted.size || live.some(block => !admitted.has(block.id))) {
      throw new Error('Native candidate created unrequested blocks or models; effect ownership is not prepared.');
    }
    return defaults;
  }

  field(block: Blockly.Block, name: string, value: unknown, restoreReplaced = false): void {
    const request = this.requested.get(block.id)!;
    const previous = request.fields.find(field => field.name === name);
    const field = block.getField(name);
    if (!field || field.SERIALIZABLE === false) throw new Error(`Native field is unavailable: ${name}.`);
    const written = this.writtenFields.get(block) ?? new Map<string, Blockly.Field>();
    if ((previous && (!restoreReplaced || written.get(name) === field))
      || (restoreReplaced && (!previous || !written.has(name)))) throw new Error(`Duplicate native field ${name}.`);
    const requestedValue = structuredClone(value);
    this.owned(block.id, () => field.loadState(structuredClone(requestedValue))); this.assertClean();
    if (!sameJsonValue(field.saveState(), requestedValue)) {
      const mediaType = declaredMediaImportFieldType(this.declarations.get(block.type), name);
      const registry = this.native.registry;
      const mediaClass = mediaType && registry.hasItem(registry.Type.FIELD, mediaType)
        ? registry.getClass(registry.Type.FIELD, mediaType, false) : undefined;
      const target = mediaClass && field instanceof mediaClass ? JSON.stringify({ blockType: block.type, fieldName: name }) : undefined;
      throw new NativeFieldValueRejected(`Native field did not retain requested value: ${name}.` + (target
        ? ` Use project_media_import with the original media as source and target ${target}, then use the returned absExpression or absArgument unchanged.`
        : ''));
    }
    if (previous) previous.value = requestedValue;
    else request.fields.push({ name, value: requestedValue });
    written.set(name, field); this.writtenFields.set(block, written);
  }

  connect(block: Blockly.Block, name: string, child: Blockly.Block | null, retainShadow?: (snapshot: NativeShadowSnapshot) => void): void {
    const connection = name === 'next' ? block.nextConnection : block.getInput(name)?.connection;
    if (!connection) throw new Error(`Native input is unavailable: ${name}.`);
    const targets = this.connections.get(block) ?? new Map();
    if (targets.has(name)) throw new Error(`Duplicate native input ${name}.`);
    targets.set(name, child?.id ?? null); this.connections.set(block, targets);
    const other = child && (connection.type === this.native.ConnectionType.INPUT_VALUE ? child.outputConnection : child.previousConnection);
    if (child && (!other || !this.workspace.connectionChecker.canConnect(connection, other, false))) {
      const valueInput = connection.type === this.native.ConnectionType.INPUT_VALUE;
      const topLevel = !child.previousConnection && !child.outputConnection;
      throw new AbsSyncError('ABS_CONNECTION_INCOMPATIBLE', `Incompatible native connection: ${block.type}.${name} cannot accept ${child.type}.`, undefined, [], {
        blockType: child.type, parentBlockType: block.type, field: name,
        expectedTypes: connection.getCheck() ?? [], actualTypes: other?.getCheck() ?? [],
        reason: !other ? (valueInput ? 'missing-output-connection' : 'missing-previous-connection') : 'connection-check-failed',
        hint: topLevel ? `${child.type} has no previous/output connection. Place this hat/root block at the top level, not inside a statement chain.`
          : `Use a compatible ${valueInput ? 'value block with an output connection' : 'statement block with a previous connection'} in ${block.type}.${name}. Changing variable models or the ABS baseline cannot repair a connection.`,
      });
    }
    const owns = (item: Blockly.Block) => this.createdBy.get(item) === block.id && !this.requested.has(item.id);
    const root = connection.targetBlock();
    let preserve = false;
    if (child && name !== 'next' && retainShadow) {
      if (root?.isShadow() && root.getParent() === block && root.getDescendants(false).every(owns)) {
        retainShadow(this.shadows.snapshot(root, block.id)); preserve = true;
      } else if (connection.getShadowState()) {
        retainShadow(this.shadows.read(connection.getShadowState() as AbsAbiBlock, block.id)); preserve = true;
      }
    }
    this.owned(block.id, () => retireNativeInputDefault(connection, owns, preserve));
    if (child) {
      this.owned(block.id, () => connection.connect(other!));
    }
    if ((connection.targetBlock()?.id ?? null) !== (child?.id ?? null)) throw new Error(`Native input did not retain requested connection: ${name}.`);
    this.assertClean();
  }

  result(): NativeCandidateResult {
    const blocks = this.workspace.getAllBlocks(false);
    const assertOwnership = () => {
      this.defaultInputs(); this.creations.assertComplete();
      this.models.assertCurrent();
    };
    const assertValues = () => {
      const overwritten: string[] = [];
      for (const block of blocks) {
        for (const { name, value } of this.requested.get(block.id)?.fields ?? []) {
          const configured = block.getField(name)?.saveState();
          if (!sameJsonValue(configured, value)) {
            const brief = (item: unknown) => String(JSON.stringify(item)).slice(0, 100);
            overwritten.push(`${block.type}.${name}: requested ${brief(value)}, configured ${brief(configured)}`);
          }
        }
        for (const [name, id] of this.connections.get(block) ?? []) {
          const target = name === 'next' ? block.getNextBlock() : block.getInputTargetBlock(name);
          if ((target?.id ?? null) !== id) throw new Error(`Native configuration overwrote connection: ${name}.`);
        }
      }
      if (overwritten.length) throw new AbsSyncError('ABS_NATIVE_CONFIGURATION_CONFLICT',
        `Native configuration overwrote field values (${overwritten.length}): ${overwritten.slice(0, 12).join('; ')}.`, undefined, [], {
          reason: 'native-initialization-overwrites-explicit-fields',
          hint: 'Board/library initialization conflicts with explicit ABS values. Check the listed configured values against the intended board, including hidden fields. Use matching values when intended; do not change generation or upgrade libraries to bypass this conflict.',
        });
      this.assertClean();
    };
    assertOwnership(); assertValues();
    captureCustomFunctionRegistration(this.native.Blocks)?.prepareSerialization(this.workspace);
    const state = this.native.serialization.workspaces.save(this.workspace);
    assertOwnership();
    if (Object.keys(state).some(key => !['blocks', 'variables'].includes(key))) throw new Error('Native serialization created unrequested models.');
    this.models.assertCurrent(state['variables'] ?? []);
    const normalized = normalizeAbsSerializedWorkspace(state), saved = indexAbsAbi(normalized);
    this.shadows.verify(normalized, blocks);
    for (const operation of this.requested.values()) {
      const block = saved.get(operation.id);
      if (block?.type !== operation.type) throw new Error('Native serialization changed block identity.');
      for (const field of operation.fields) {
        if (!sameJsonValue(block.fields?.[field.name], field.value)) throw new Error(`Native serialization changed requested field: ${field.name}.`);
      }
      if (Object.hasOwn(operation, 'extraState') && !sameJsonValue(block.extraState, operation.extraState)) {
        throw new Error('Native serialization did not retain requested extraState.');
      }
    }
    for (const [block, connections] of this.connections) {
      for (const [name, id] of connections) {
        const entry = saved.get(block.id);
        const target = name === 'next' ? entry.next?.block : entry.inputs?.[name]?.block;
        if ((target?.id ?? null) !== id) throw new Error(`Native serialization changed requested connection: ${name}.`);
      }
    }
    assertValues();
    const structures = blocks.map(block => {
      const trace = this.observer.readNativeBlockStructure(block);
      if (!trace) throw new Error('Native declaration trace is unavailable.');
      return { id: block.id, type: block.type, rows: trace.map(({ input, fields }) => ({
        input: { name: input.name, connection: input.connection ? { type: input.connection.type } : undefined },
        fields: fields.filter(field => !!field.name).map(field => ({ name: field.name!, SERIALIZABLE: field.SERIALIZABLE !== false })),
      })) };
    });
    this.assertClean();
    return { state, structures };
  }
}
