import type * as Blockly from 'blockly';
import { cloneProjectJson } from '@domain/project/project-document/public-api';
import { collectProjectBlocks } from '@domain/project/project-data/public-api';
import { absJson } from '../../../integrations/blockly/abs/abs-json';
import { serializeRuntimeFieldContract } from './blockly-runtime-block-metadata';
import { NativeOwnedOperation, retireNativeInputDefault, withNativeBlockCreation } from './blockly-native-block-effects';
import { nativeFieldDependencies, withNativeFieldDependencies } from './blockly-native-field-dependencies';
import { AbsSyncError } from '../../../integrations/blockly/abs/abs-state';
import { indexAbsBlockActivity } from '../../../integrations/blockly/abs/abs-block-activity';
import { withPreservedDropdownValue, prepareInactiveDropdownDisplay } from './blockly-inactive-field-loading';
import { retainSavedBoardOption } from './blockly-board-dropdowns';
import { isBlocklyBlockActive } from './blockly-block-activity';
import type { AbsAbiBlock } from '../../../integrations/blockly/abs/abs-state';

type FieldOrder = (block: Blockly.Block) => readonly string[] | undefined;

/** Old plus/minus procedure definitions persisted parameter connection IDs.
 * Native Blockly keeps the same variable models but omits argId on save. Keep
 * that instance-local metadata for surviving parameters across save/reopen;
 * names, models, arity and connections still come from the live native block. */
function retainLegacyProcedureParameterIds(block: Blockly.Block, state: Record<string, unknown>): void {
  if (block.type !== 'procedures_defnoreturn' && block.type !== 'procedures_defreturn') return;
  const params = (state['extraState'] as { params?: unknown })?.params;
  if (!Array.isArray(params) || typeof block.saveExtraState !== 'function') return;
  const ids = new Map<string, string>();
  for (const param of params) {
    if (param && typeof param.id === 'string' && typeof param.argId === 'string') ids.set(param.id, param.argId);
  }
  if (!ids.size) return;
  const save = block.saveExtraState;
  block.saveExtraState = function (...args) {
    const result = Reflect.apply(save, this, args);
    if (Array.isArray(result?.params)) {
      for (const param of result.params) {
        if (!Object.hasOwn(param, 'argId') && ids.has(param.id)) param.argId = ids.get(param.id);
      }
    }
    return result;
  };
}

/** Keep the two observed legacy U8G2 symbols on their live field instances
 * when a published picker omits them. */
function retainLegacyU8g2Font(block: Blockly.Block, field: Blockly.Field, name: string, value: unknown): void {
  if (block.type !== 'u8g2_set_font' || name !== 'FONT') return;
  const oldPicker = !block.getField('SIZE') && !block.getField('FONT_TYPE');
  if (!(value === 'u8g2_font_wqy13_t_chinese2'
    && (oldPicker || block.getFieldValue('SIZE') === '14' && block.getFieldValue('FONT_TYPE') === 'CHINESE'))
    && !(oldPicker && value === 'u8g2_font_wqy12_t_chinese1')) return;
  const dropdown = field as Blockly.FieldDropdown;
  if (typeof dropdown.getOptions !== 'function') return;
  const options = dropdown.getOptions(false);
  if (options.some(option => option[1] === value)) return;
  // Blockly exposes no public method to append one option. This changes only
  // the live field instance, never the registered library definition.
  (dropdown as any).menuGenerator_ = [...options, ['旧项目字体', value]];
}

function retainLegacySscmaSerial(block: Blockly.Block, field: Blockly.Field, name: string, value: unknown): void {
  if (block.type !== 'sscma_begin_serial' || name !== 'SERIAL' || value !== 'SerialCustom') return;
  const dropdown = field as Blockly.FieldDropdown;
  if (typeof dropdown.getOptions !== 'function') return;
  const options = dropdown.getOptions(false);
  if (!options.some(option => option[1] === value)) {
    // The companion serial_begin_esp32_custom block declares this exact port.
    (dropdown as any).menuGenerator_ = [...options, ['SerialCustom（旧项目）', value]];
  }
}

/** A previous U8G2 release stored the buffer mode in RESOLUTION and had no
 * MODE/pin fields. Reverse only the exact default configuration for that live
 * definition; newer releases keep the normalized values unchanged. */
function adaptLegacyU8g2Begin(block: Blockly.Block, values: Record<string, any>): Record<string, any> {
  if (block.type !== 'u8g2_begin' || block.getField('MODE') || values['TYPE'] !== 'SSD1306'
    || values['MODE'] !== 'FULL_BUFFER' || values['RESOLUTION'] !== '128X64_NONAME') return values;
  const resolution = block.getField('RESOLUTION') as Blockly.FieldDropdown | null;
  if (!resolution || typeof resolution.getOptions !== 'function'
    || !resolution.getOptions(false).some(option => option[1] === '128X64_NONAME_F')) return values;
  const adapted = { ...values, RESOLUTION: '128X64_NONAME_F' };
  delete adapted['MODE'];
  for (const [name, value] of Object.entries({ SCL_PIN: 'SCL', SDA_PIN: 'SDA', RESET_PIN: 'U8X8_PIN_NONE' })) {
    if (!block.getField(name) && adapted[name] === value) delete adapted[name];
  }
  return adapted;
}

function adaptLegacyU8g2Font(block: Blockly.Block, values: Record<string, any>): Record<string, any> {
  if (block.type !== 'u8g2_set_font' || block.getField('SIZE') || block.getField('FONT_TYPE')
    || values['FONT_TYPE'] !== 'CHINESE'
    || !(values['SIZE'] === '14' && values['FONT'] === 'u8g2_font_wqy13_t_chinese2'
      || values['SIZE'] === '8' && values['FONT'] === 'u8g2_font_wqy12_t_chinese1')) return values;
  const font = block.getField('FONT') as Blockly.FieldDropdown | null;
  if (!font || typeof font.getOptions !== 'function') return values;
  const adapted = { ...values };
  delete adapted['SIZE']; delete adapted['FONT_TYPE'];
  return adapted;
}

const TFT_SPI_NUMBERS = ['WIDTH', 'HEIGHT', 'MISO', 'MOSI', 'SCLK', 'CS', 'DC', 'RST', 'BL'] as const;

/** The GC9A01 SPI generator does not consume QSPI pins. Its board initializer
 * mirrors the active SPI pins into previously unset QSPI defaults. Admit only
 * that exact initialization, not arbitrary changes to saved or active pins. */
function initializedTftDefaults(block: Blockly.Block, fields: Record<string, any>): Record<string, any> {
  if (block.type !== 'tftespi_setup' || fields['MODEL'] !== 'GC9A01_DRIVER'
    || block.getFieldValue('MODEL') !== fields['MODEL']) return fields;
  const view = { ...fields };
  for (const [inactive, active] of [['QSPI_CS', 'CS'], ['QSPI_SCLK', 'SCLK'], ['QSPI_RST', 'RST']]) {
    if (fields[inactive] === '-1' && typeof fields[active] === 'string'
      && block.getFieldValue(active) === fields[active]
      && block.getFieldValue(inactive) === fields[active]) view[inactive] = fields[active];
  }
  return view;
}

/** lib-tft-espi published both field-based and value-input-based setup blocks.
 * Adapt only scalar number children/fields to the shape actually installed for
 * this project. The saved ABI and library definition remain untouched. */
function adaptLegacyTftSetup(block: Blockly.Block, savedFields: Record<string, any>, savedInputs: Record<string, any>) {
  if (block.type !== 'tftespi_setup') return { fields: savedFields, inputs: savedInputs };
  const fields = { ...savedFields }, inputs = { ...savedInputs };
  for (const name of TFT_SPI_NUMBERS) {
    const hasConnection = !!block.getInput(name)?.connection;
    if (hasConnection && !block.getField(name) && Object.hasOwn(fields, name) && !Object.hasOwn(inputs, name)) {
      const value = String(fields[name]);
      if (!/^-?\d+(?:\.\d+)?$/.test(value)) continue;
      inputs[name] = { shadow: { type: 'math_number', fields: { NUM: Number(value) } } };
      delete fields[name];
    } else if (block.getField(name) && !hasConnection && !Object.hasOwn(fields, name)) {
      const slot = inputs[name];
      if (!slot || typeof slot !== 'object' || Array.isArray(slot)
        || Object.keys(slot).length !== 1) continue;
      const child = slot.block ?? slot.shadow;
      if (!child || child.type !== 'math_number' || !child.fields
        || Object.keys(child.fields).length !== 1 || !Object.hasOwn(child.fields, 'NUM')
        || Object.keys(child).some(key => !['type', 'id', 'fields'].includes(key))) continue;
      const value = Number(child.fields.NUM);
      if (!Number.isFinite(value)) continue;
      fields[name] = String(value);
      delete inputs[name];
    }
  }
  // Older GC9A01 configurations also saved QSPI defaults, which the newer
  // SPI-only definition does not expose. Keep non-default or unknown values
  // strict instead of silently discarding an actual pin choice.
  if (fields['MODEL'] === 'GC9A01_DRIVER') {
    const defaults: Record<string, string> = {
      QSPI_CS: String(savedFields['CS']), QSPI_SCLK: String(savedFields['SCLK']),
      QSPI_RST: String(savedFields['RST']), D0: '-1', D1: '-1', D2: '-1', D3: '-1', TE: '-1',
    };
    for (const [name, value] of Object.entries(defaults)) {
      if (!block.getField(name) && !block.getInput(name) && fields[name] === value) delete fields[name];
    }
  }
  return { fields, inputs };
}

/** Read-only compatibility view for load admission. Reuses the same narrow
 * adapters as native loading; no replay, generators or persistent state edits.
 * Only adapter-created shadows obtain their assigned native IDs here. */
export function nativeLoadedStateView<T>(state: T, workspace: Blockly.Workspace): T {
  const view = cloneProjectJson(state);
  for (const { state: entry } of collectProjectBlocks(view)) {
    const block = typeof entry['id'] === 'string' ? workspace.getBlockById(entry['id']) : null;
    if (!block || block.type !== entry['type']) continue;
    // The old if/else mutator omitted the false default; the current serializer
    // writes it explicitly. Only admit the default when no ELSE input exists.
    const extra = entry['extraState'] as Record<string, unknown> | undefined;
    if (block.type === 'controls_ifelse' && extra && typeof extra === 'object' && !Array.isArray(extra)
      && !Object.hasOwn(extra, 'hasElse') && !block.getInput('ELSE')) {
      entry['extraState'] = { ...extra, hasElse: false };
    }
    const fields = entry['fields'] as Record<string, any> | undefined;
    const inputs = entry['inputs'] as Record<string, any> | undefined;
    const adapted = adaptLegacyTftSetup(block, fields ?? {}, inputs ?? {});
    const fieldView = initializedTftDefaults(block, adaptLegacyU8g2Font(block, adaptLegacyU8g2Begin(block, adapted.fields)));
    if (fields || Object.keys(fieldView).length) entry['fields'] = fieldView;
    for (const [name, slot] of Object.entries(adapted.inputs)) {
      if (inputs && Object.hasOwn(inputs, name) || !slot.shadow || slot.shadow.id) continue;
      const shadow = block.getInput(name)?.connection?.getShadowState();
      if (shadow?.id) slot.shadow.id = shadow.id;
    }
    if (inputs || Object.keys(adapted.inputs).length) entry['inputs'] = adapted.inputs;
  }
  return view;
}

/** Restore requested fields against the live shape, never a probe or a guessed slot.
 * A field is loaded once per actual Field instance. A selector may replace an
 * earlier field; that new instance must receive its saved value too.
 */
export function restoreNativeFields(block: Blockly.Block, values: Record<string, any>, order?: FieldOrder,
  loadState: (field: Blockly.Field, value: unknown) => void = (field, value) => field.loadState(value),
  options: { preserveDropdownValue?: boolean } = {}): string[] {
  values = adaptLegacyU8g2Font(block, adaptLegacyU8g2Begin(block, values));
  const names = Object.keys(values);
  const applied = new Map<string, { field: Blockly.Field; value: string }>();
  let remaining = names.length * (names.length + 1);
  while (true) {
    const sequence = [...new Set([...(order?.(block) ?? []), ...names])];
    const name = sequence.find(name => {
      if (!Object.hasOwn(values, name)) return false;
      const field = block.getField(name);
      if (!field || applied.get(name)?.field === field) return false;
      if (!options.preserveDropdownValue) {
        retainSavedBoardOption(block, field, name, values[name]);
        retainLegacyU8g2Font(block, field, name, values[name]);
        retainLegacySscmaSerial(block, field, name, values[name]);
      }
      const contract = serializeRuntimeFieldContract(field, values[name], options);
      // An existing dropdown can depend on a later selector without being
      // replaced. Wait for its requested option instead of accepting a default.
      return contract.type !== 'field_dropdown' || !!contract.preservedValue || contract.options!.some(option => option[1] === values[name]);
    });
    if (name === undefined) break;
    if (remaining-- <= 0) throw new Error(`Native field restoration did not stabilize: ${block.type}/${block.id}.`);
    const field = block.getField(name)!;
    const load = () => loadState(field, structuredClone(values[name]));
    if (options.preserveDropdownValue) withPreservedDropdownValue(field, values[name], load);
    else load();
    const value = absJson(field.saveState());
    if (serializeRuntimeFieldContract(field, values[name], options).type === 'field_dropdown' && value !== absJson(values[name])) {
      throw new Error(`Native dropdown rejected saved value: ${block.type}/${block.id}/${name}.`);
    }
    applied.delete(name);
    applied.set(name, { field, value });
  }
  for (const name of names) {
    const field = block.getField(name), saved = applied.get(name);
    if (field && !saved) {
      const contract = serializeRuntimeFieldContract(field, values[name], options);
      const dependencies = nativeFieldDependencies(block.workspace);
      if (dependencies && contract.type === 'field_dropdown') {
        dependencies.defer(block, name, () => {
          const current = block.getField(name);
          const options = current && serializeRuntimeFieldContract(current, values[name]).options;
          if (!options?.some(option => option[1] === values[name])) {
            const received = JSON.stringify(values[name]);
            const allowed = options?.slice(0, 24).map(option => option[1]);
            throw new AbsSyncError('ABS_FIELD_OPTION_INVALID', `Cannot restore native field: ${block.type}/${block.id}/${name}; requested option ${received} is unavailable after initialization. Available values: ${JSON.stringify(allowed ?? [])}.`, undefined, [block.id], {
              blockType: block.type, field: name, received: values[name], allowedValues: options?.map(option => option[1]) ?? [],
              hint: 'Keep the matching initializer in this workspace and use an exact option it provides. Do not retry unchanged input.',
            });
          }
          loadState(current!, structuredClone(values[name]));
          if (absJson(current!.saveState()) !== absJson(values[name])) throw new Error(`Native dropdown rejected saved value: ${block.type}/${block.id}/${name}.`);
        });
        continue;
      }
    }
    if (!field || !saved) throw new Error(`Cannot restore native field: ${block.type}/${block.id}/${name}.`);
    if (saved.field !== field || saved.value !== absJson(field.saveState())) {
      throw new Error(`Native field changed during restoration: ${block.type}/${block.id}/${name}.`);
    }
  }
  return [...applied.keys()];
}

/** Blockly reserializes shadow defaults during loading. Keep the proven execution
 * order in those in-memory defaults too, so a later native respawn needs no hook.
 * This is not persistent metadata: canonical ABI bytes remain order-independent.
 */
function orderShadowDefaults(blocks: Iterable<Blockly.Block>, orders: ReadonlyMap<string, readonly string[]>): void {
  const owners = new Set<Blockly.Block>();
  for (const block of blocks) {
    if (block.isDisposed()) continue;
    owners.add(block);
    const parent = block.getParent();
    if (parent) owners.add(parent);
  }
  for (const block of owners) {
    for (const connection of [...block.inputList.map(input => input.connection), block.nextConnection]) {
      const shadow = connection?.getShadowState();
      if (!shadow) continue;
      for (const { state } of collectProjectBlocks(shadow)) {
        const order = orders.get(state['id'] as string), fields = state['fields'];
        if (!order || !fields || typeof fields !== 'object' || Array.isArray(fields)) continue;
        state['fields'] = Object.fromEntries([...new Set([...order, ...Object.keys(fields)])]
          .filter(name => Object.hasOwn(fields, name)).map(name => [name, fields[name]]));
      }
    }
  }
}

/** Synchronous adapter for the bundled native serializer's field/topology boundary.
 *
 * Native Blockly reads state.fields AFTER extraState/parent attachment and BEFORE
 * child inputs. A temporary accessor on the detached loading view restores fields
 * at that exact boundary, then returns an empty record to prevent double loading.
 * The native serializer still owns creation, models, shadows, connections and UI.
 * The shared creation scope associates requested IDs with actual instances and
 * attributes defaults from init/extraState/fields. No registry/prototype is patched.
 * All accessors and the workspace method are restored in finally, including errors.
 */
export function withNativeStateLoading<T>(native: typeof Blockly, workspace: Blockly.Workspace,
  state: unknown, load: () => T, order?: FieldOrder, single?: (type: string) => void): T {
  return withNativeFieldDependencies(native, workspace, () => loadNativeState(native, workspace, state, load, order, single));
}

/** A native variable validates against the live variable map, then its dropdown
 * asks for all menu entries just to look up the selected label. Supply only
 * that lookup during the synchronous restore. Never cache a partial menu. */
function loadSingleField(native: typeof Blockly, block: Blockly.Block, field: Blockly.Field, state: any): void {
  if (!(field instanceof native.FieldVariable) || field.constructor !== native.FieldVariable ||
      !state || typeof state.id !== 'string' || block.workspace.isFlyout || !Object.isExtensible(field) ||
      Object.hasOwn(field, 'getOptions') || field.getOptions !== native.FieldDropdown.prototype.getOptions ||
      field.getVariable !== native.FieldVariable.prototype.getVariable ||
      (field as any).menuGenerator_ !== native.FieldVariable.dropdownCreate || (field as any).generatedOptions) {
    field.loadState(state);
    return;
  }
  const variable = block.workspace.getVariableMap().getVariableById(state.id);
  if (!variable || field.getSourceBlock() !== block) {
    field.loadState(state);
    return;
  }
  const options = field.getOptions;
  const selected: typeof options = function(this: Blockly.FieldVariable, useCache) {
    if (this === field && useCache === true && this.getVariable() === variable &&
        (this as any).menuGenerator_ === native.FieldVariable.dropdownCreate) {
      return [[variable.getName(), variable.getId()]];
    }
    return options.call(this, useCache);
  };
  field.getOptions = selected;
  try { field.loadState(state); }
  finally {
    if (Object.getOwnPropertyDescriptor(field, 'getOptions')?.value === selected) Reflect.deleteProperty(field, 'getOptions');
  }
}

function loadNativeState<T>(native: typeof Blockly, workspace: Blockly.Workspace,
  state: unknown, load: () => T, order?: FieldOrder, single?: (type: string) => void): T {
  const simple = new Set<Function>([native.FieldNumber, native.FieldTextInput, native.FieldVariable]);
  const entries = collectProjectBlocks(state).map(({ state }) => state);
  const ids = new Set<string>();
  for (const entry of entries) {
    const id = entry['id'];
    if (typeof id === 'string' && id) {
      if (ids.has(id)) throw new Error(`Duplicate block identity during native loading: ${id}.`);
      ids.add(id);
    }
  }
  const restore: Array<() => void> = [];
  const created = new Map<string, Blockly.Block>();
  const createdBy = new Map<Blockly.Block, string | undefined>();
  const claimed = new WeakSet<Blockly.Block>();
  const prepared = new WeakSet<Blockly.Block>();
  const loaded = new WeakSet<Blockly.Block>();
  const orders = new Map<string, readonly string[]>();
  let owned: NativeOwnedOperation;
  let loading = true;
  let activity: ReadonlyMap<string, boolean>;
  try {
    // Normal native import permits absent IDs. Allocate only in this detached
    // loading view before applying the strict ABS identity/activity reader.
    for (const entry of entries) if (!entry['id']) {
      const descriptor = Object.getOwnPropertyDescriptor(entry, 'id');
      let id: string;
      do { id = native.utils.idGenerator.genUid(); } while (ids.has(id));
      ids.add(id); entry['id'] = id;
      restore.push(() => { if (descriptor) Object.defineProperty(entry, 'id', descriptor); else delete entry['id']; });
    }
    const children = new Set<unknown>();
    for (const entry of entries) {
      for (const input of Object.values(entry['inputs'] as AbsAbiBlock['inputs'] ?? {})) {
        if (input.block) children.add(input.block);
        if (input.shadow) children.add(input.shadow);
      }
      if ((entry['next'] as AbsAbiBlock['next'])?.block) children.add((entry['next'] as AbsAbiBlock['next']).block);
    }
    activity = indexAbsBlockActivity({ blocks: { blocks: entries.filter(entry => !children.has(entry)) as unknown as AbsAbiBlock[] } });
    for (const entry of entries) {
      const fields = entry['fields'];
      const savedInputs = entry['inputs'];
      let tftView: ReturnType<typeof adaptLegacyTftSetup> | undefined;
      const current = () => {
        const block = created.get(entry['id'] as string);
        if (!block || block.isDisposed()) return undefined;
        if (block.type !== entry['type']) throw new Error('Invalid native loading boundary.');
        claimed.add(block);
        return block;
      };
      const loadingView = (block: Blockly.Block) => tftView ??= adaptLegacyTftSetup(
        block, fields && typeof fields === 'object' && !Array.isArray(fields) ? fields : {},
        savedInputs && typeof savedInputs === 'object' && !Array.isArray(savedInputs) ? savedInputs : {});
      // An ABI is complete topology, not a new-block template: an absent slot is
      // empty. Discard only new, unclaimed defaults before native child loading.
      for (const key of ['inputs', 'next']) {
        const descriptor = Object.getOwnPropertyDescriptor(entry, key), value = entry[key];
        Object.defineProperty(entry, key, { configurable: true, enumerable: !!descriptor?.enumerable, get() {
          const block = current();
          if (block && !prepared.has(block)) {
            owned(entry['id'] as string, () => {
              for (const connection of [...block.inputList.map(input => input.connection), block.nextConnection]) {
                if (connection) retireNativeInputDefault(connection,
                  item => createdBy.get(item) === entry['id'] && !claimed.has(item), true);
              }
            });
            prepared.add(block);
          }
          return key === 'inputs' && block && entry['type'] === 'tftespi_setup'
            ? loadingView(block).inputs : value;
        } });
        restore.push(() => { if (descriptor) Object.defineProperty(entry, key, descriptor); else delete entry[key]; });
      }
      if (!fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.keys(fields).length) continue;
      const descriptor = Object.getOwnPropertyDescriptor(entry, 'fields')!;
      const keys = single ? Object.keys(fields) : [];
      const only = keys.length === 1 ? keys[0] : undefined;
      let loading = false;
      Object.defineProperty(entry, 'fields', { configurable: true, enumerable: true, get() {
        const block = current();
        // Reads of dormant shadow state before construction are just data reads.
        if (!block) return fields;
        if (loading) throw new Error('Invalid native field loading boundary.');
        if (!loaded.has(block)) {
          loading = true;
          try {
            // Contract/saveState getters do not gain creation ownership.
            // A standard number, text or variable field has no selector
            // order to resolve and no dormant dropdown domain. Still run its
            // actual validator, require the same field and stable readback,
            // and use the normal dependency path for any dynamic replacement.
            const values = entry['type'] === 'tftespi_setup' ? loadingView(block).fields : fields as Record<string, any>;
            const field = only !== undefined && values === fields ? block.getField(only) : null;
            if (single && only !== undefined && field &&
                simple.has(field.constructor) && field.loadState === field.constructor.prototype.loadState &&
                field.saveState === field.constructor.prototype.saveState && field.setValue === field.constructor.prototype.setValue &&
                !Object.hasOwn(field, 'doValueUpdate_') && !Object.hasOwn(field, 'doClassValidation_') &&
                !Object.hasOwn(field, 'doValueInvalid_') && !field.getValidator()) {
              single(block.type);
              owned(entry['id'] as string, () => loadSingleField(native, block, field, structuredClone(values[only])));
              const result = absJson(field.saveState());
              if (block.getField(only) === field) {
                if (result !== absJson(field.saveState())) {
                  throw new Error(`Native field changed during restoration: ${block.type}/${block.id}/${only}.`);
                }
                orders.set(block.id, keys);
                loaded.add(block);
              }
            }
            if (!loaded.has(block)) {
              orders.set(block.id, restoreNativeFields(block, values, order,
                (field, value) => owned(entry['id'] as string, () => field.loadState(value)),
                { preserveDropdownValue: activity.get(entry['id'] as string) === false || !isBlocklyBlockActive(block) }));
            }
            loaded.add(block);
          }
          finally { loading = false; }
        }
        return {};
      } });
      restore.push(() => Object.defineProperty(entry, 'fields', descriptor));
    }
    return withNativeBlockCreation(workspace, run => {
      owned = run;
      const result = load();
      for (const entry of entries) {
        const block = created.get(entry['id'] as string);
        if (block && !block.isDisposed()) retainLegacyProcedureParameterIds(block, entry);
      }
      orderShadowDefaults(created.values(), orders);
      return result;
    }, (block, id, owner) => {
      createdBy.set(block, owner);
      if (id) created.set(id, block);
      // Blockly restores collapse before disabled reasons and input attachment.
      // Its ARIA label can therefore read a dormant field before loadState. The
      // detached topology owns this construction-only inactive fact; afterwards
      // the same wrapper follows actual live activity, including later enabling.
      if (id && activity.get(id) === false) for (const input of block.inputList) for (const field of input.fieldRow) {
        prepareInactiveDropdownDisplay(field, () => loading || !isBlocklyBlockActive(block));
      }
      if (typeof block.loadExtraState === 'function') {
        const descriptor = Object.getOwnPropertyDescriptor(block, 'loadExtraState'), original = block.loadExtraState;
        Object.defineProperty(block, 'loadExtraState', { configurable: true, writable: true,
          value: function(this: Blockly.Block, ...args: unknown[]) {
            return owned(owner, () => Reflect.apply(original, this, args));
          },
        });
        restore.push(() => { if (descriptor) Object.defineProperty(block, 'loadExtraState', descriptor); else delete block.loadExtraState; });
      }
    });
  } finally {
    loading = false;
    for (const undo of restore.reverse()) undo();
  }
}
