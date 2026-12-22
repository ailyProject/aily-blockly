import type * as Blockly from 'blockly';
import type { NativeVariableState } from './blockly-native-candidate-protocol';
import { assertAbsReadback } from '../../../integrations/blockly/abs/abs-readback';
import { AbsSymbols } from '../../../integrations/blockly/abs/abs-symbols';
import type { AbsFieldDefinition, AbsFieldToken } from '../../../integrations/blockly/abs/abs-field-values';
import { adoptAbsNativeModels, assertAbsNativeModelDeclarations, type AbsNativeModelDeclaration } from '../../../integrations/blockly/abs/abs-native-model-declarations';
import { AbsSyncError } from '../../../integrations/blockly/abs/abs-state';

/** Exact owned inputs, extended only by an observed initializer registration. */
export class NativeCandidateModels {
  private readonly expected: NativeVariableState[];
  private symbols?: AbsSymbols;
  private expectedById?: Map<string, { name: string; type: string; seen: number }>;
  private observation = 0;

  constructor(readonly workspace: Blockly.Workspace, variables: readonly NativeVariableState[] = []) {
    this.expected = structuredClone([...variables]);
  }

  load(): void {
    for (const variable of this.expected) this.workspace.getVariableMap().createVariable(variable.name, variable.type ?? '', variable.id);
    this.assertCurrent();
  }

  resolve(token: AbsFieldToken, definition: AbsFieldDefinition): unknown {
    this.symbols ??= new AbsSymbols({ blocks: { blocks: [] }, variables: this.expected }, null, { fields: {} });
    return this.symbols.resolve(token, definition.symbol!);
  }

  declare(start: number, blockType: string, name: string, type: string, requestId: string): AbsNativeModelDeclaration {
    this.assertCurrent();
    assertAbsNativeModelDeclarations([{ start, blockType, name, type, id: `abs-model:${requestId}:${start}:${this.expected.length}` }]);
    const matches = this.expected.filter(model => model.name.toLowerCase() === String(name).toLowerCase() && (model.type ?? '') === type);
    if (matches.length > 1) {
      throw new AbsSyncError('ABS_MODEL_DECLARATION_CONFLICT', 'Initializer name and type match multiple existing identities. Preserve the existing model identities.');
    }
    const existing = matches[0];
    const declaration = { start, blockType, name, type, id: existing?.id ?? `abs-model:${requestId}:${start}:${this.expected.length}` };
    const state = { blocks: { blocks: [] }, variables: this.expected };
    adoptAbsNativeModels(state, [declaration]);
    if (!existing) {
      this.workspace.getVariableMap().createVariable(name, type, declaration.id);
      this.expected.push({ id: declaration.id, name, type });
      this.symbols = this.expectedById = undefined;
    }
    this.assertCurrent();
    return declaration;
  }

  assertCurrent(serialized?: unknown): void {
    const live = serialized == null ? this.workspace.getVariableMap().getAllVariables() : undefined;
    // Every generator callback must still read and verify the entire live table.
    // Index only the owned side after a full comparison has proved it contains
    // exactly these three fields. Serialized snapshots always use full readback.
    try {
      if (live && this.expectedById && live.length === this.expected.length) {
        // A per-observation stamp detects duplicates without allocating a
        // model object and a Set entry for every variable on every callback.
        const stamp = ++this.observation;
        for (const model of live) {
          const id = model.getId(), expected = this.expectedById.get(id);
          if (!expected || expected.seen === stamp || expected.name !== model.getName() || expected.type !== (model.getType() ?? '')) {
            throw new AbsSyncError('ABS_READBACK_MISMATCH', 'Blockly changed or discarded persisted state at /variables.', undefined, [id]);
          }
          expected.seen = stamp;
        }
        return;
      }
      const actual = live?.map(model => ({ id: model.getId(), name: model.getName(), type: model.getType() })) ?? serialized;
      assertAbsReadback({ blocks: { blocks: [] }, variables: this.expected }, { blocks: { blocks: [] }, variables: actual });
      if (live) this.expectedById = new Map(this.expected.map(model => [model.id, { name: model.name, type: model.type ?? '', seen: 0 }]));
    } catch (error) {
      throw new Error(`Native candidate changed unrequested blocks or models (variable ownership): ${String(error)}`);
    }
  }
}
