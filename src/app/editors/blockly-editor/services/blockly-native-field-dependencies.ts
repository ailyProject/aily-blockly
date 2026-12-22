import type * as Blockly from 'blockly';
import { absJson } from '../../../integrations/blockly/abs/abs-json';
import { NativeUiTasks, nativeUiSemanticSnapshot, nativeUiSemanticState } from './blockly-native-ui-tasks';
import { AbsSyncError } from '../../../integrations/blockly/abs/abs-state';
import { collectProjectBlocks } from '@domain/project/project-data/public-api';
import { nativeSemanticChange } from './blockly-native-semantic-diagnostic';
import { captureCustomFunctionRegistration } from './blockly-custom-function-contract';

const active = new WeakMap<Blockly.Workspace, NativeFieldDependencies>();
const initializers = new Set<{ workspace: () => Blockly.Workspace | null; initialize: (workspace: Blockly.Workspace) => void }>();
export const nativeFieldDependencies = (workspace: Blockly.Workspace) => active.get(workspace);

/** The live host notifies library listeners only, never save/code-generation UI
 * listeners while fields are incomplete. Candidate workspaces have no host UI. */
export function registerNativeFieldInitializer(workspace: () => Blockly.Workspace | null,
  initialize: (workspace: Blockly.Workspace) => void): () => void {
  const entry = { workspace, initialize };
  initializers.add(entry);
  return () => { initializers.delete(entry); };
}

/** Construction-only dependency boundary. A missing dropdown option is not a
 * missing variable. Keep the requested value outside Blockly until native
 * initialization supplies it; never insert a guessed option or accept a fallback.
 * Library one-shot tasks use the existing bounded virtual queue, not wall time. */
export class NativeFieldDependencies {
  private readonly pending = new Map<Blockly.Block, Map<string, () => void>>();
  private readonly timers = new Map<number, { callback: () => void; delay: number; cancel: () => void; release: () => void; virtual?: number }>();
  private sequence = 0;
  private loadingNotified = false;
  private settling = false;
  private preparation: 'pending' | 'preparing' | 'prepared' = 'pending';
  private readonly tasks: NativeUiTasks;
  private readonly initializationQueue: boolean;
  constructor(private readonly native: typeof Blockly, private readonly workspace: Blockly.Workspace,
    tasks?: NativeUiTasks, private readonly initializationPhase: 'before-ui' | 'settled' = 'settled',
    private readonly completeTopology = true) {
    // Only disposable candidates hand in their complete construction queue.
    // An ordinary live host keeps unrelated timers on its normal event loop.
    this.initializationQueue = tasks !== undefined;
    this.tasks = tasks ?? new NativeUiTasks();
  }

  get blocks(): ReadonlySet<Blockly.Block> { return new Set(this.pending.keys()); }
  defer(block: Blockly.Block, name: string, apply: () => void): void {
    let fields = this.pending.get(block);
    if (!fields) this.pending.set(block, fields = new Map());
    fields.set(name, apply);
  }
  /** Host timers still run normally when no dependency needs preparation. Only
   * timers scheduled inside this loading scope can be claimed for virtual work. */
  trackTimer(callback: () => void, delay: number, cancel: () => void, release: () => void): number {
    const id = ++this.sequence;
    const timer = { callback, delay, cancel, release, virtual: undefined as number | undefined };
    this.timers.set(id, timer);
    if (this.settling) { cancel(); timer.virtual = this.tasks.set(callback, delay); }
    return id;
  }
  cancelTimer(id: number): void {
    const timer = this.timers.get(id);
    if (timer?.virtual !== undefined) this.tasks.clear(timer.virtual);
    this.timers.delete(id);
  }

  private retry(): unknown {
    if (!this.pending.size) return;

    // Freeze the allowed field set for the entire retry phase. Removing a
    // successful field early would make the final snapshot use another mask.
    const allowed = new Map([...this.pending].map(([block, fields]) => [block, new Map(fields)]));
    const before = this.snapshot(allowed);
    const completed: Array<[Blockly.Block, string]> = [];
    let failure: unknown;

    for (const [block, fields] of allowed) for (const [name, apply] of fields) {
      try {
        apply();
        completed.push([block, name]);
      } catch (error) {
        if (!(error instanceof AbsSyncError) || error.code !== 'ABS_FIELD_OPTION_INVALID') throw error;
        failure = error;
      }
    }

    const after = this.snapshot(allowed);
    if (after !== before) throw nativeSemanticChange(before, after, 'initialization',
      'Native deferred fields changed other persisted state or structure');

    for (const [block, name] of completed) {
      const fields = this.pending.get(block)!;
      fields.delete(name);
      if (!fields.size) this.pending.delete(block);
    }

    return failure;
  }
  private snapshot(allowed = this.pending): string {
    // A bound core workspace only normalizes dropdown options on fresh shape
    // objects. Avoid serializing and reparsing its complete graph twice. When
    // retrying fields we still need detached state before removing any values.
    const value = !this.workspace.rendered && this.initializationQueue && !allowed.size
      ? nativeUiSemanticState(this.native, this.workspace)
      : JSON.parse(nativeUiSemanticSnapshot(this.native, this.workspace));
    const blocks = collectProjectBlocks(value.state);
    const states = new Map(blocks.map(({ state }) => [state['id'], state]));
    // Option discovery is allowed only during construction. All other shape,
    // model, topology and already-bound field state remains immutable.
    for (const shape of value.shapes) for (const input of shape.inputs) for (const field of input.fields) {
      if (field.type !== 'field_dropdown') continue;
      const pending = allowed.get(this.workspace.getBlockById(shape.id)!);
      const fields = states.get(shape.id)?.['fields'] as Record<string, unknown> | undefined;
      const selected = fields?.[field.name];
      // Discovery may expand/reorder candidates, never invalidate an already
      // bound selection. Retaining options in that case exposes the change to
      // the same complete-phase semantic comparison instead of hiding it.
      if (field.preservedValue || pending?.has(field.name) || field.options?.includes(selected)) delete field.options;
    }
    if (allowed.size) for (const { state } of blocks) {
      const pending = allowed.get(this.workspace.getBlockById(state['id'] as string)!);
      for (const name of pending?.keys() ?? []) if (state['fields']) delete state['fields'][name];
    }
    return absJson(value);
  }
  private beginSettlement(required: boolean): boolean {
    // The first settlement, including model binding's early settle(false),
    // follows restored fields rather than the still-default name checkpoint.
    // Commit once before comparing complete-phase semantics; later settlement and
    // ordinary editor snapshots must not advance an uncommitted rename.
    if (this.preparation === 'preparing') throw new Error('Native construction metadata preparation must not reenter initialization.');
    if (this.preparation === 'pending') {
      this.preparation = 'preparing';
      try {
        captureCustomFunctionRegistration(this.native.Blocks)?.prepareSerialization(this.workspace, true);
        this.preparation = 'prepared';
      } catch (error) { this.preparation = 'pending'; throw error; }
    }
    if (!this.pending.size && (!this.initializationQueue || !required)) return false;
    if (!this.pending.size && this.loadingNotified && !this.tasks.hasPending && !this.timers.size) return false;
    this.settling = true;
    try {
      for (const timer of this.timers.values()) {
        timer.cancel();
        if (timer.virtual === undefined) timer.virtual = this.tasks.set(timer.callback, timer.delay);
      }
      if (!this.loadingNotified && this.completeTopology) {
        this.loadingNotified = true;
        // Events are disabled during candidate loading. Deliver the normal
        // completed-topology notification directly, without undo/UI event queues.
        this.tasks.set(() => {
          const initializer = [...initializers].find(entry => entry.workspace() === this.workspace);
          if (initializer) initializer.initialize(this.workspace);
          else this.workspace.fireChangeListener(new this.native.Events.FinishedLoading(this.workspace));
        });
      }
      // A complete bound document can generate before initialization in the
      // first fresh realm. Keep the queued notification as deferred evidence:
      // the independent settled realm must reproduce its code/artifacts/macros.
      // Missing requested options still require the original recovery worklist.
      return this.pending.size > 0 || this.initializationPhase !== 'before-ui';
    } catch (error) { this.settling = false; throw error; }
  }
  private finishSettlement(required: boolean): void {
    const failure = this.retry();
    if (required && this.pending.size) throw failure;
  }
  settle(required = true): void {
    const previous = this.settling;
    try {
      if (!this.beginSettlement(required)) return;
      this.tasks.drain(() => this.snapshot(), 'initialization');
      this.finishSettlement(required);
    } finally { this.settling = previous; }
  }
  /** Only the outer completed-topology boundary may yield. The completed ABS
   * graph's synchronous model dependency worklist still settles inline. */
  async settleCooperatively(yieldToHost: () => Promise<void>, assertCurrent: () => void): Promise<void> {
    const previous = this.settling;
    try {
      if (!this.beginSettlement(true)) return;
      await this.tasks.drainCooperatively(() => this.snapshot(), yieldToHost, assertCurrent, 'initialization');
      assertCurrent();
      this.finishSettlement(true);
    } finally { this.settling = previous; }
  }
  dispose(): void {
    for (const timer of this.timers.values()) if (timer.virtual !== undefined) {
      this.tasks.clear(timer.virtual); timer.release();
    }
    this.pending.clear(); this.timers.clear();
  }
}

export function withNativeFieldDependencies<T>(native: typeof Blockly, workspace: Blockly.Workspace,
  action: () => T, tasks?: NativeUiTasks, phase: 'before-ui' | 'settled' = 'settled', completeTopology = true): T {
  const scope = beginNativeFieldDependencies(native, workspace, tasks, phase, completeTopology);
  try { const result = action(); scope.finish(); return result; }
  finally { scope.dispose(); }
}

/** A chunked load owns one scope across every fragment, not one per block. */
export function beginNativeFieldDependencies(native: typeof Blockly, workspace: Blockly.Workspace, tasks?: NativeUiTasks,
  phase: 'before-ui' | 'settled' = 'settled', completeTopology = true) {
  if (active.has(workspace)) return { prepare() {}, finish() {}, dispose() {},
    async finishCooperatively(_yieldToHost: () => Promise<void>, _assertCurrent: () => void) {} };
  const scope = new NativeFieldDependencies(native, workspace, tasks, phase, completeTopology);
  active.set(workspace, scope);
  return { prepare: () => scope.settle(false), finish: () => scope.settle(),
    finishCooperatively: (yieldToHost: () => Promise<void>, assertCurrent: () => void) => scope.settleCooperatively(yieldToHost, assertCurrent),
    dispose: () => { active.delete(workspace); scope.dispose(); } };
}
