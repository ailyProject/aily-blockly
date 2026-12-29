import { indexAbsAbi } from './abs-abi-index';
import { absJson } from './abs-json';
import type { AbsAbiBlock, AbsAbiWorkspace } from './abs-state';

type Block = AbsAbiBlock;
type Key = { exact: number; stack: number; owner?: number; literal?: number };

function variableId(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value['id'] === 'string' &&
    Object.keys(value).every(k => k === 'id' || k === 'name' || k === 'type')) return value['id'];
  return undefined;
}

function chain(head?: Block): Block[] {
  const blocks: Block[] = [];
  for (let next = head; next; next = next.next?.block) blocks.push(next);
  return blocks;
}

/** Intern subtree keys once across both documents. A sibling's identity does
 * not include its suffix, but an input's content includes its entire stack. */
function describe(workspace: AbsAbiWorkspace, blocks: Map<string, Block>, intern: (data: unknown) => number) {
  const models = new Map<string, number>();
  const variables = workspace['variables'];
  if (Array.isArray(variables)) for (const model of variables) {
    if (typeof model?.id === 'string' && typeof model.name === 'string' && typeof (model.type ?? '') === 'string')
      models.set(model.id, intern([model.name, model.type ?? '']));
  }
  // A stale, unused duplicate is harmless. Two distinct live IDs with the
  // same name and type cannot be collapsed into one reference by name.
  const used = new Map<number, string | null>();
  for (const block of blocks.values()) for (const value of Object.values(block.fields ?? {})) {
    const id = variableId(value);
    if (!id) continue;
    const key = models.get(id);
    if (key) used.set(key, used.has(key) && used.get(key) !== id ? null : id);
  }
  const keys = new Map<Block, Key>();
  // indexAbsAbi validates IDs, cycles and depth and visits parents before their descendants.
  for (const block of [...blocks.values()].reverse()) {
    const values = Object.entries(block.fields ?? {});
    let literal = values.length > 0;
    const fields = Object.fromEntries(values.map(([name, value]) => {
      const id = variableId(value), model = id ? models.get(id) : undefined;
      if (model || typeof value === 'object') literal = false;
      return [name, model && used.get(model) ? ['variable', model] : ['value', value]];
    }));
    const inputs = Object.entries(block.inputs ?? {});
    const children = Object.fromEntries(inputs.map(([name, input]) => [name, [
      input.block ? keys.get(input.block)!.stack : 0, input.shadow ? keys.get(input.shadow)!.stack : 0,
    ]]));
    const identity = intern([block.type, fields, block.extraState ?? null]);
    const exact = intern([identity, children]);
    const stack = intern([exact, block.next?.block ? keys.get(block.next.block)!.stack : 0]);
    // A changed body can keep a uniquely named owner. For fieldless calls,
    // require the same concrete input slots and kinds under a matched parent.
    const shape = Object.fromEntries(inputs.map(([name, input]) => [name, [
      input.block?.type ?? null, input.shadow?.type ?? null,
    ]]));
    const owner = values.length ? identity : inputs.length ? intern([identity, 'inputs', shape]) : undefined;
    keys.set(block, { exact, stack, owner, literal: literal && !inputs.length
      ? intern([block.type, 'literal', Object.keys(fields).sort(), block.extraState ?? null]) : undefined });
  }
  return keys;
}

/** Correspondence for restoring presentation on a rebuilt page, never
 * authority to change a protected identity. Unproven pairs stay unmatched. */
export function matchRebuiltBlocks(before: AbsAbiWorkspace, after: AbsAbiWorkspace, working?: AbsAbiWorkspace): Map<string, string> {
  const left = indexAbsAbi(before), right = indexAbsAbi(after);
  const table = new Map<string, number>();
  const intern = (data: unknown) => {
    const key = absJson(data);
    if (!table.has(key)) table.set(key, table.size + 1);
    return table.get(key)!;
  };
  const previous = describe(before, left, intern), current = describe(after, right, intern);
  const live = working && indexAbsAbi(working);
  const observed = working && live && describe(working, live, intern);
  const pairs: [Block, Block][] = [];
  const forward = new Map<string, string>(), reverse = new Map<string, string>();
  const bind = (a: Block, b: Block) => {
    if (a.type !== b.type || forward.has(a.id) || reverse.has(b.id)) return;
    forward.set(a.id, b.id);
    reverse.set(b.id, a.id);
    pairs.push([a, b]);
  };
  for (const a of left.values()) {
    const b = right.get(a.id);
    if (b) bind(a, b);
  }
  function unique(list: Block[], keys: Map<Block, Key>, field: keyof Key, used: Map<string, string>, roots: boolean) {
    const result = new Map<number, Block | null>();
    for (const block of list) {
      if (used.has(block.id)) continue;
      if (roots && field === 'owner' && !Object.keys(block.fields ?? {}).length) continue;
      const key = keys.get(block)![field];
      if (key !== undefined) result.set(key, result.has(key) ? null : block);
    }
    return result;
  }
  function match(a: Block[], b: Block[], roots = false, liveHead?: Block) {
    if (!a.length || !b.length) return;
    const by = (field: keyof Key, from = a, to = b) => {
      const old = unique(from, previous, field, forward, roots), fresh = unique(to, current, field, reverse, roots);
      for (const [key, first] of old) {
        const second = fresh.get(key);
        if (first && second) bind(first, second);
      }
    };
    by(roots ? 'stack' : 'exact');
    // A full rewrite can already contain a manual field edit. Match only
    // exact, unique subtrees still under the same parent and slot. Include
    // new live siblings when checking ambiguity, never grant them old IDs.
    if (liveHead && observed) {
      const original = new Map(a.map(block => [block.id, block]));
      const latest = unique(chain(liveHead), observed, 'exact', forward, false);
      const fresh = unique(b, current, 'exact', reverse, false);
      for (const [key, actual] of latest) {
        const first = actual && original.get(actual.id), second = fresh.get(key);
        if (first && second) bind(first, second);
      }
    }
    by('owner');
    // Root order is layout, not a way to tell identical events apart.
    if (roots) return;
    if (a.length === 1 && b.length === 1) {
      const key = previous.get(a[0])!.literal;
      if (key !== undefined && key === current.get(b[0])!.literal) bind(a[0], b[0]);
      return;
    }
    // Only compare gaps bounded by the same two anchors, even if whole
    // sections moved. Never align duplicates in a changed run by position.
    const offsets = new Map<string, number>(), gaps = new Map<number, number>();
    let gap = 0;
    for (const [i, block] of b.entries()) if (reverse.has(block.id)) {
      offsets.set(block.id, i);
      gaps.set(gap, i);
      gap = i + 1;
    }
    gaps.set(gap, b.length);
    let start = 0, target = 0;
    for (let end = 0; end <= a.length; end++) {
      const anchor = end < a.length ? forward.get(a[end].id) : undefined;
      if (end < a.length && !anchor) continue;
      const stop = anchor ? offsets.get(anchor) : b.length;
      if (end > start && stop !== undefined && stop > target && gaps.get(target) === stop) {
        const run = a.slice(start, end), other = b.slice(target, stop);
        if (run.length === other.length && run.every((block, i) => previous.get(block)!.exact === current.get(other[i])!.exact))
          run.forEach((block, i) => bind(block, other[i]));
        else by('exact', run, other);
      }
      start = end + 1;
      target = stop === undefined ? -1 : stop + 1;
    }
  }

  const oldRoots = before.blocks.blocks, newRoots = after.blocks.blocks;
  const oldHeads = new Set(oldRoots), newHeads = new Set(newRoots);
  match(oldRoots, newRoots, true);
  // Newly bound parent pairs extend this queue. Do not match descendants
  // globally: two otherwise identical handlers may have different meanings.
  for (const [a, b] of pairs) {
    const owner = live?.get(a.id);
    const actual = owner?.type === a.type ? owner : undefined;
    if (oldHeads.has(a) && newHeads.has(b)) match(chain(a.next?.block), chain(b.next?.block), false, actual?.next?.block);
    for (const [name, from] of Object.entries(a.inputs ?? {})) {
      const to = b.inputs?.[name];
      if (from.block && to?.block) match(chain(from.block), chain(to.block), false, actual?.inputs?.[name]?.block);
      if (from.shadow && to?.shadow) match(chain(from.shadow), chain(to.shadow), false, actual?.inputs?.[name]?.shadow);
    }
  }
  return forward;
}
