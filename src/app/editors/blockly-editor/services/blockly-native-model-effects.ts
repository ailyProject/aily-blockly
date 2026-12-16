import type * as Blockly from 'blockly';
import { AbsSyncError } from '../../../integrations/blockly/abs/abs-state';
import type { AbsNativeModelDeclaration } from '../../../integrations/blockly/abs/abs-native-model-declarations';
import { nativeLoopVariable } from './blockly-native-loop-model';
import { captureNativeInitializerContracts } from './blockly-native-model-initializers';

/** Libraries expose the same registration protocol globally or on Arduino. */
export function hasNativeModelRegistrationHelper(realm: any, generator: Blockly.Generator): boolean {
  return [realm, generator].some(target => typeof target.registerVariableToBlockly === 'function');
}

/** One synchronous capability boundary, independent of library names and generator
 * source text. Only a currently executing native block may call the registration
 * helper. Other workspace mutations remain subject to complete native readback. */
export function withNativeModelRegistrations<T>(realm: any, generator: Blockly.Generator,
  register: (block: Blockly.Block, name: string, type: string) => void, action: () => T,
  visit?: (block: Blockly.Block) => void): T {
  const helpers = [...new Set<any>([realm, generator])].map(target => ({ target, original: target.registerVariableToBlockly }));
  let owner: Blockly.Block | undefined;
  let failure: unknown;
  const functions = new Map(Object.entries(generator.forBlock));
  const installed = helpers.filter(entry => typeof entry.original === 'function').map(({ target, original }) => {
    const helper = function(this: unknown, name: string, type: string = '') {
      try {
        if (!owner) throw new AbsSyncError('ABS_MODEL_DECLARATION_UNOWNED', 'A native model registration has no executing initializer.');
        register(owner, name, type);
        // Preserve the original receiver and side effects after owning the model.
        return original.call(this, name, type);
      } catch (error) { failure = error; throw error; }
    };
    target.registerVariableToBlockly = helper;
    return { target, original, helper };
  });
  const wrapped = new Map<string, Blockly.Generator['forBlock'][string]>();
  for (const [type, callback] of functions) {
    const scoped: Blockly.Generator['forBlock'][string] = function(block, current) {
      const previous = owner; owner = block;
      try { visit?.(block); return callback.call(this, block, current); } finally { owner = previous; }
    };
    wrapped.set(type, scoped); generator.forBlock[type] = scoped;
  }
  try {
    const result = action();
    if (failure) throw failure;
    if (helpers.some(({ target, original }) => target.registerVariableToBlockly !==
      (installed.find(entry => entry.target === target)?.helper ?? original))) throw new Error('Native generator replaced the model registration boundary.');
    if (Object.keys(generator.forBlock).length !== wrapped.size || [...wrapped].some(([type, callback]) => generator.forBlock[type] !== callback)) {
      throw new Error('Native model preparation changed the generator registry.');
    }
    return result;
  } finally {
    for (const { target, original } of installed) target.registerVariableToBlockly = original;
    for (const [type, callback] of functions) generator.forBlock[type] = callback;
  }
}

type ExpectedModel = AbsNativeModelDeclaration & { ownerId: string };

function activeOwner(block: Blockly.Block): boolean {
  for (let current: Blockly.Block | null = block; current; current = current.getSurroundParent()) if (!current.isEnabled()) return false;
  return true;
}

/** Scope proof to one complete ABI in one disposable realm. A generator may
 * register its model once per block instance, then schedule a UI task that
 * requires a second workspaceToCode. Each fresh realm must still prove every
 * registration on its first generation, independently of model preparation. */
export function createNativeModelVerifier(realm: any, generator: Blockly.Generator,
  expected: ExpectedModel[], workspace: Blockly.Workspace) {
  const active = workspace.getAllBlocks(false).filter(activeOwner);
  const contracts = captureNativeInitializerContracts(generator, active.map(block => block.type));
  const owners = expected.map(effect => ({
    effect, owner: workspace.getBlockById(effect.ownerId), handler: generator.forBlock[effect.blockType],
    model: workspace.getVariableMap().getVariableById(effect.id),
  }));
  let verified = false;
  return <T>(action: () => T) => {
    const { output, seen, visited, registered } = observeNativeGeneration(realm, generator, expected, workspace, contracts, action);
    contracts.assertCurrent();
    const reused: string[] = [];
    for (const { effect, owner, handler, model } of owners) {
      if (!owner || workspace.getBlockById(effect.ownerId) !== owner || owner.type !== effect.blockType || !activeOwner(owner)
        || handler !== generator.forBlock[effect.blockType] || !visited.has(owner)
        || !model || workspace.getVariableMap().getVariableById(effect.id) !== model
        || model.getName() !== effect.name || model.getType() !== effect.type) {
        throw new AbsSyncError('ABS_MODEL_DECLARATION_CHANGED', 'Complete generation changed a prepared initializer or its active model.');
      }
      if (seen.has(effect.id)) continue;
      // Never carry a partial, renamed or retyped registration forward. A loop
      // must bind its own counter on every visit, without using the helper.
      if (!verified || effect.kind === 'loop' || registered.has(owner)) {
        throw new AbsSyncError('ABS_MODEL_DECLARATION_CHANGED', 'Complete generation did not reproduce a prepared initializer. Keep its active, connected declaration in the candidate.');
      }
      reused.push(effect.id);
    }
    verified = true;
    return { output, reused };
  };
}

function observeNativeGeneration<T>(realm: any, generator: Blockly.Generator,
  expected: ExpectedModel[], workspace: Blockly.Workspace,
  contracts: ReturnType<typeof captureNativeInitializerContracts>, action: () => T) {
  const seen = new Set<string>(), visited = new Set<Blockly.Block>(), registered = new Set<Blockly.Block>();
  const output = withNativeModelRegistrations(realm, generator, (block, name, type) => {
    registered.add(block);
    const named = expected.filter(item => item.name.toLowerCase() === String(name).toLowerCase());
    const effect = named.find(item => item.type === type);
    if (!effect) {
      if (named.some(item => item.ownerId === block.id)) {
        throw new AbsSyncError('ABS_MODEL_DECLARATION_CHANGED', 'Complete generation changed a prepared initializer model type.');
      }
      return; // A different retained initializer may register its own existing typed model.
    }
    // An ordinary declaration can reuse a lexical counter. Its registration
    // must agree with the model; the loop visit below proves the owning identity.
    if (effect.kind === 'loop') {
      if (effect.name !== name || effect.type !== type) {
        throw new AbsSyncError('ABS_MODEL_DECLARATION_CHANGED', 'Complete generation changed a loop model registration name or type.');
      }
      return;
    }
    if (effect.ownerId !== block.id || effect.blockType !== block.type || effect.name !== name || effect.type !== type) {
      const owner = workspace.getBlockById(effect.ownerId);
      if (owner && effect.name === name && effect.type === type
        && contracts.shares(owner, name, type, effect.id) && contracts.shares(block, name, type, effect.id)) return;
      throw new AbsSyncError('ABS_MODEL_DECLARATION_CHANGED', 'Complete generation changed native model declaration ownership or type.');
    }
    seen.add(effect.id);
  }, action, block => {
    visited.add(block);
    const effect = expected.find(item => item.kind === 'loop' && item.ownerId === block.id);
    if (!effect) return;
    const variable = nativeLoopVariable(block)?.getVariable();
    if (effect.blockType !== block.type || !variable || variable.getId() !== effect.id
      || variable.getName() !== effect.name || variable.getType() !== effect.type) {
      throw new AbsSyncError('ABS_MODEL_DECLARATION_CHANGED', 'Complete generation changed the loop counter declaration.');
    }
    seen.add(effect.id);
  });
  return { output, seen, visited, registered };
}
