import { absJson } from './abs-json';
import {
  absConflictValues,
  maxMergeBatch,
  sensitiveAbsKey,
  type AbsConflictValues,
  type AbsMergeConflict,
} from './abs-conflict-values';
import {
  AbsSyncError,
  getAbsFieldDefinition,
  type AbsProjectionContracts,
} from './abs-state';
import { AbsSymbols } from './abs-symbols';
import { getAbsProcedureReferences } from './abs-procedures';

type RecordValue = Record<string, any>;
type Owner =
  | { root: string }
  | { parent: string; input?: string; kind: 'block' | 'shadow' };
interface Node {
  value: any;
  owner: Owner;
}
interface Graph {
  value: any;
  kind: 'document' | 'workspace' | 'value';
  nodes: Map<string, Node>;
}
type Role =
  | Graph['kind']
  | 'page'
  | 'shared'
  | 'blocks'
  | 'node'
  | 'payload'
  | 'icons'
  | 'fields'
  | 'field'
  | 'inputs'
  | 'slot'
  | 'model'
  | 'atom'
  | 'pages'
  | 'models'
  | 'records'
  | 'order';

export interface AbsStrictDocumentMergeOptions {
  /** Only native import review can return a batch of independent choices. */
  collectConflicts?: boolean;
  /** Native tracked edits may already include the same canvas insertion. */
  reuseMatchingInsertions?: boolean;
  /** Host-captured schema only. Opaque payloads never imply model references.
   * Complete-page coverage for shared changes remains a host admission. */
  referenceContracts?: Readonly<Record<string, AbsProjectionContracts>>;
  /** Bound to these three snapshots by the host. Never accepts new values. */
  resolutions?: readonly {
    field: string;
    reason: string;
    choice: 'current' | 'target';
  }[];
}
const object = (value: any): boolean =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const equal = (left: any, right: any) =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    absJson(left) === absJson(right));
const copy = <T>(value: T): T =>
  value === undefined ? value : JSON.parse(absJson(value));
const key = (value: string) => value.replace(/~/g, '~0').replace(/\//g, '~1');
const own = (value: RecordValue, property: string) =>
  Object.hasOwn(value, property) ? value[property] : undefined;
const conflict = (
  path: string,
  reason: string,
  conflictValues?: AbsConflictValues,
  choiceAvailable = false,
): never => {
  throw new AbsSyncError(
    'ABS_DOCUMENT_MERGE_CONFLICT',
    `The candidate overlaps current Working state at ${path || '/'}. Both versions are retained.`,
    undefined,
    [],
    {
      reason,
      field: path || '/',
      ...(conflictValues && { conflictValues }),
      ...(choiceAvailable && { choiceAvailable: true }),
    },
  );
};
function staleResolution(): never {
  throw new AbsSyncError(
    'ABS_MERGE_RESOLUTION_STALE',
    'The selected conflict no longer matches this merge.',
  );
}

function mergeChoices(
  input: AbsStrictDocumentMergeOptions['resolutions'],
  graphs: Graph[],
  collectConflicts: boolean,
) {
  const pending = new Map<string, NonNullable<typeof input>[number]>();
  if (input !== undefined && !Array.isArray(input)) staleResolution();
  for (const option of input ?? []) {
    if (
      !object(option) ||
      typeof option.field !== 'string' ||
      !option.field.startsWith('/') ||
      typeof option.reason !== 'string' ||
      !option.reason ||
      !['current', 'target'].includes(option.choice) ||
      !['field', 'reason', 'choice'].every((name) =>
        Object.hasOwn(option, name),
      ) ||
      Object.keys(option).length !== 3 ||
      pending.has(option.field)
    )
      staleResolution();
    pending.set(option.field, option);
  }

  const conflicts: AbsMergeConflict[] = [];
  function refuseUnresolved() {
    if (!conflicts.length) return;
    const first = conflicts[0];
    throw new AbsSyncError(
      'ABS_DOCUMENT_MERGE_CONFLICT',
      `The candidate overlaps current Working state at ${first.field}. Both versions are retained.`,
      undefined,
      [],
      { ...first, conflicts },
    );
  }
  // A generic text literal may supply e.g. a Wi-Fi PASSWORD input. Walk its
  // actual owners on every side, including before a move to a different slot.
  function sensitive(path: string) {
    if (sensitiveAbsKey(path)) return true;
    const segment = /^\/nodes\/([^/]+)/.exec(path)?.[1];
    if (!segment) return false;
    const id = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    return graphs.some((graph) => {
      let node = graph.nodes.get(id);
      while (node) {
        if (sensitiveAbsKey(node.value.type)) return true;
        if (!('parent' in node.owner)) break;
        if (node.owner.input && sensitiveAbsKey(node.owner.input)) return true;
        node = graph.nodes.get(node.owner.parent);
      }
      return false;
    });
  }
  return {
    choose(
      path: string,
      reason: string,
      old: unknown,
      now: unknown,
      next: unknown,
      safe = false,
    ) {
      const available = safe && path.length <= 256;
      const selected = pending.get(path);
      if (!selected && pending.size) staleResolution();
      if (!selected) {
        const values = absConflictValues(old, now, next, sensitive(path));
        if (!collectConflicts || !available) {
          refuseUnresolved();
          return conflict(path, reason, values, available);
        }
        conflicts.push({ field: path, reason, choiceAvailable: true, conflictValues: values });
        if (conflicts.length === maxMergeBatch) refuseUnresolved();
        // Traverse only the detached copies. Independent field values and
        // exclusive insertions do not affect the remaining conflict paths.
        // done() always rejects this speculative result before publication.
        return 'current';
      }
      if (collectConflicts && pending.keys().next().value !== path) staleResolution();
      if (!available || selected.reason !== reason) staleResolution();
      pending.delete(path);
      return selected.choice;
    },
    opaque(path: string): never {
      if (pending.size) staleResolution();
      refuseUnresolved();
      return conflict(path, 'different-value-or-delete-edit');
    },
    done() {
      if (pending.size) staleResolution();
      refuseUnresolved();
    },
  };
}
const define = (target: RecordValue, name: string, value: any) => {
  if (value !== undefined)
    Object.defineProperty(target, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
};
/** Only a native comment's text is an editable alternative. Preserve unrelated
 * icon data as one opaque value, without putting it in conflict diagnostics. */
function mergeCommentIcons(
  old: any,
  now: any,
  next: any,
  path: string,
  choices: ReturnType<typeof mergeChoices>,
) {
  const reject = () => choices.opaque(path);
  const pick = (a: any, b: any, c: any, overlap: () => any = reject) => {
    if (equal(a, c)) return b;
    if (equal(a, b) || equal(b, c)) return c;
    return overlap();
  };
  const icons = [old, now, next].map(value => {
    if (value !== undefined && !object(value)) return reject();
    const { comment, ...other } = value ?? {};
    return { comment, other };
  });
  const result = pick(icons[0].other, icons[1].other, icons[2].other);
  const [base, current, target] = icons.map(item => item.comment);
  const comment = pick(base, current, target, () => {
    const metadata = ['x', 'y', 'width', 'height', 'pinned'];
    for (const state of [base, current, target]) {
      if (state === undefined) continue;
      if (!object(state) || typeof state.text !== 'string' || !state.text) return reject();
      for (const name of Object.keys(state)) {
        if (name === 'text') continue;
        if (!metadata.includes(name) ||
          (name === 'pinned' ? typeof state[name] !== 'boolean' : !Number.isFinite(state[name]))) return reject();
      }
    }
    const bubble: RecordValue = {};
    if (!current || !target) {
      // A deletion overlapping only a move/resize is not a text decision.
      const kept = current ?? target;
      if (kept.text === base.text) return reject();
      for (const name of metadata) define(bubble, name, kept[name]);
    } else {
      for (const name of metadata)
        define(bubble, name, pick(base?.[name], current[name], target[name]));
    }
    const text = pick(base?.text, current?.text, target?.text, () => {
      const side = choices.choose(
        `${path}/comment/text`, 'different-value-or-delete-edit',
        base?.text, current?.text, target?.text, true,
      );
      return side === 'current' ? current?.text : target?.text;
    });
    return text === undefined ? undefined : { ...bubble, text };
  });
  define(result, 'comment', comment);
  return Object.keys(result).length ? result : undefined;
}

function identities(items: any, path: string): Map<string, any> {
  if (!Array.isArray(items)) return conflict(path, 'invalid-identity-table');
  const result = new Map<string, any>();
  for (const item of items) {
    if (
      !object(item) ||
      typeof item.id !== 'string' ||
      !item.id ||
      result.has(item.id)
    )
      return conflict(path, 'duplicate-or-missing-identity');
    result.set(item.id, item);
  }
  return result;
}

/** Detach once, then flatten known Blockly edges without copying each subtree.
 * IDs inside extension data are ordinary data, never implicitly graph nodes. */
function graph(source: any): Graph {
  let value: any;
  try {
    value = copy(source);
  } catch {
    return conflict('', 'invalid-json-document');
  }
  const kind =
    object(value) && Object.hasOwn(value, 'pages')
      ? 'document'
      : object(value) &&
          Object.hasOwn(value, 'blocks') &&
          !Array.isArray(value.blocks)
        ? 'workspace'
        : 'value';
  const nodes = new Map<string, Node>();
  const pending: Array<{ value: any; owner: Owner; depth: number }> = [];
  const roots = (items: any, path: string) => {
    if (!Array.isArray(items)) return conflict(path, 'invalid-root-list');
    for (let at = 0; at < items.length; at++) {
      const block = items[at];
      if (!object(block) || typeof block.id !== 'string' || !block.id)
        return conflict(path, 'missing-block-identity');
      pending.push({ value: block, owner: { root: path }, depth: 0 });
      items[at] = block.id;
    }
  };
  const workspace = (state: any, path: string) => {
    if (!object(state) || !object(state.blocks))
      return conflict(path, 'invalid-workspace');
    roots(state.blocks.blocks, `${path}/blocks/blocks`);
    if (state.variables !== undefined)
      identities(state.variables, `${path}/variables`);
  };
  if (kind === 'document') {
    const pages = identities(value.pages, '/pages');
    if (
      value.schemaVersion !== 3 ||
      !pages.size ||
      !pages.has(value.activePageId) ||
      !Array.isArray(value.openedPageIds) ||
      new Set(value.openedPageIds).size !== value.openedPageIds.length ||
      value.openedPageIds.some(
        (id: any) => typeof id !== 'string' || !pages.has(id),
      ) ||
      !object(value.sharedModel)
    ) {
      return conflict('', 'invalid-project-document');
    }
    for (const page of pages.values())
      workspace(page.content, `/pages/${key(page.id)}/content`);
    roots(value.sharedModel.procedureBlocks, '/sharedModel/procedureBlocks');
    if (value.sharedModel.variables !== undefined)
      identities(value.sharedModel.variables, '/sharedModel/variables');
  } else if (kind === 'workspace') workspace(value, '');
  // Preserve the generic History API's explicit root identity table. Nested
  // extension arrays are not guessed to be model or block tables.
  else if (object(value) && Array.isArray(value.blocks))
    identities(value.blocks, '/blocks');
  while (pending.length) {
    const item = pending.pop()!,
      block = item.value;
    if (
      !object(block) ||
      typeof block.id !== 'string' ||
      !block.id ||
      typeof block.type !== 'string' ||
      !block.type ||
      nodes.has(block.id) ||
      nodes.size >= 100000 ||
      item.depth > 128
    )
      return conflict('/blocks', 'invalid-or-duplicate-block-identity');
    nodes.set(block.id, { value: block, owner: item.owner });
    if (block.inputs !== undefined && !object(block.inputs))
      return conflict(`/nodes/${key(block.id)}/inputs`, 'invalid-inputs');
    const child = (slot: any, name: 'block' | 'shadow', input?: string) => {
      if (!Object.hasOwn(slot, name)) return;
      const nested = slot[name];
      if (!object(nested) || typeof nested.id !== 'string' || !nested.id)
        return conflict(`/nodes/${key(block.id)}`, 'invalid-child');
      pending.push({
        value: nested,
        owner: {
          parent: block.id,
          ...(input !== undefined ? { input } : {}),
          kind: name,
        },
        depth: input === undefined ? item.depth : item.depth + 1,
      });
      slot[name] = nested.id;
    };
    for (const [name, slot] of Object.entries(block.inputs ?? {})) {
      if (!object(slot))
        return conflict(
          `/nodes/${key(block.id)}/inputs/${key(name)}`,
          'invalid-input-slot',
        );
      child(slot, 'block', name);
      child(slot, 'shadow', name);
    }
    if (block.next !== undefined) {
      if (!object(block.next))
        return conflict(`/nodes/${key(block.id)}/next`, 'invalid-next-slot');
      child(block.next, 'block');
    }
  }
  return { value, kind, nodes };
}

/** A shared continuation is a boundary, never part of the discarded branch. */
function branch(
  graph: Graph,
  start: string,
  stop: string | undefined,
  accept: (id: string, node: Node) => boolean,
) {
  const ids: string[] = [],
    pending = [start];
  let reachesStop = false;
  while (pending.length) {
    const id = pending.pop()!;
    if (id === stop) {
      reachesStop = true;
      continue;
    }
    const node = graph.nodes.get(id);
    if (!node || node.value.deletable === false || !accept(id, node)) return;
    ids.push(id);
    if (node.value.next?.block) pending.push(node.value.next.block);
    for (const input of Object.values(node.value.inputs ?? {}) as any[]) {
      if (input.block) pending.push(input.block);
      if (input.shadow) pending.push(input.shadow);
    }
  }
  return { ids, reachesStop };
}

/** Competing inserts must be independently owned and entirely new. */
function exclusiveBranch(graph: Graph, start: string, other: Graph, prior?: Graph, stop?: string) {
  return branch(graph, start, stop, id => !other.nodes.has(id) && !prior?.nodes.has(id));
}

/** Only an unambiguous call within each changed segment can retain an input.
 * Never match beyond the shared continuation or across statement stacks. */
function uniqueStatements(graph: Graph, start?: string, stop?: string) {
  const calls = new Map<string, Node | undefined>();
  for (let id = start; id && id !== stop;) {
    const node = graph.nodes.get(id)!;
    calls.set(node.value.type, calls.has(node.value.type) ? undefined : node);
    id = node.value.next?.block;
  }
  return calls;
}

/** Equal slots and flattened values prove every descendant has the same
 * owner except for the root's new parent ID. */
function retainedInputs(before: Graph, anchor: string, desired: Graph, start?: string, stop?: string) {
  const retained = new Set<string>();
  if (!start || start === stop) return retained;
  const replacements = uniqueStatements(desired, start, stop);
  for (const [type, original] of uniqueStatements(before, anchor, stop)) {
    const replacement = replacements.get(type);
    if (!original || !replacement) continue;
    for (const [name, slot] of Object.entries<{ block?: string; shadow?: string }>(original.value.inputs ?? {})) {
      if (!equal(slot, own(replacement.value.inputs ?? {}, name))) continue;
      for (const child of [slot.block, slot.shadow]) {
        if (!child) continue;
        const subtree = branch(before, child, undefined, (id, node) =>
          equal(node.value, desired.nodes.get(id)?.value));
        if (subtree) for (const id of subtree.ids) retained.add(id);
      }
    }
  }
  return retained;
}

function manualToggle(original: Node, current: Node) {
  const state = ({ value, owner }: Node) => {
    const { enabled, disabled, disabledReasons = [], ...rest } = value;
    if (
      (enabled !== undefined && typeof enabled !== 'boolean') ||
      (disabled !== undefined && typeof disabled !== 'boolean') ||
      !Array.isArray(disabledReasons) ||
      disabledReasons.some(reason => typeof reason !== 'string')
    ) return;
    return {
      manualDisabled: enabled === false || disabled === true || disabledReasons.includes('MANUALLY_DISABLED'),
      retained: { owner, rest, reasons: disabledReasons.filter(reason => reason !== 'MANUALLY_DISABLED') },
    };
  };
  const a = state(original), b = state(current);
  return a && b && a.manualDisabled !== b.manualDisabled && equal(a.retained, b.retained)
    ? { before: a.manualDisabled, now: b.manualDisabled }
    : undefined;
}

/** An in-place edit retains the statement ID. Only review a complete, missing
 * statement with the same owner, inputs, next edge and scalar field schema.
 * A disconnect, block move or implicit deletion is never a replacement. */
function editedStatement(before: Graph, live: Graph, desired: Graph, anchor: string, tail?: string) {
  let changed = false;
  const removed = branch(before, anchor, tail, (id, node) => {
    const proposal = desired.nodes.get(id);
    if (!proposal || live.nodes.has(id) || node.value.editable === false || node.value.movable === false ||
        !equal(node.owner, proposal.owner)) return false;
    const { fields, ...rest } = node.value;
    const { fields: target, ...next } = proposal.value;
    if (!equal(rest, next)) return false;
    if (equal(fields, target)) return true;
    if (!object(fields) || !object(target) || Object.keys(fields).length !== Object.keys(target).length) return false;
    for (const [name, value] of Object.entries(fields)) {
      if (!Object.hasOwn(target, name)) return false;
      if (equal(value, target[name])) continue;
      if (!['string', 'number', 'boolean'].includes(typeof value) || typeof target[name] !== typeof value) return false;
      changed = true;
    }
    return true;
  });
  return changed ? removed : undefined;
}

/** Review a deleted segment as one edge. Both sides must agree where its
 * continuation begins. A moved ID, edited child or protected block precludes
 * dropping the segment, even if the parent slot looks empty. */
function reviewRemoval(
  before: Graph,
  live: Graph,
  desired: Graph,
  parentId: string,
  input: string | undefined,
  choices: ReturnType<typeof mergeChoices>,
) {
  const parent = before.nodes.get(parentId)!;
  const current = live.nodes.get(parentId)!;
  const target = desired.nodes.get(parentId)!;
  const slot = ({ value }: Node) => input === undefined ? value.next : own(value.inputs ?? {}, input);
  const base = slot(parent), now = slot(current), next = slot(target);
  const anchor = base?.block, a = now?.block, b = next?.block;
  if (!anchor || a === b || (a && !before.nodes.has(a))) return;
  const metadata = ({ block, ...rest }: RecordValue = {}) => rest;
  if (!equal(parent.owner, current.owner) || !equal(parent.owner, target.owner) ||
      !equal(metadata(base), metadata(now)) || !equal(metadata(base), metadata(next))) return;

  const edge = input === undefined ? 'next' : 'inputs/' + key(input);
  const path = `/nodes/${key(parentId)}/value/${edge}/block`;
  const restore = (dropped: Graph, ids: string[], tail?: string) => {
    for (const id of ids) dropped.nodes.set(id, copy(before.nodes.get(id)!));
    const owner = dropped.nodes.get(parentId)!.value;
    if (input === undefined) owner.next = copy(base);
    else define(owner.inputs ??= {}, input, copy(base));
    if (tail) dropped.nodes.get(tail)!.owner = copy(before.nodes.get(tail)!.owner);
  };
  if (b === anchor) {
    const tail = before.nodes.get(anchor)!.value.next?.block;
    if (a !== tail) return;
    const removed = editedStatement(before, live, desired, anchor, tail);
    if (!removed) return;
    const side = choices.choose(
      path, 'different-value-or-delete-edit', { block: anchor }, undefined,
      { block: anchor, editedFields: true }, true,
    );
    // On the target side the statement already occupies its original slot.
    // Neutralize only the discarded delta; keep the live suffix intact.
    restore(side === 'current' ? desired : live, removed.ids, tail);
    return true;
  }
  if (desired.nodes.has(anchor)) return;
  const toggle = a === anchor ? manualToggle(before.nodes.get(anchor)!, live.nodes.get(a)!) : undefined;
  if (!toggle && live.nodes.has(anchor)) return;
  // Only a next chain may converge. An input of a new block may not steal
  // the old continuation, even when it has the expected ID.
  let tail = anchor;
  while (tail && !desired.nodes.has(tail)) tail = before.nodes.get(tail)!.value.next?.block;
  let end = b;
  while (end && !before.nodes.has(end)) end = desired.nodes.get(end)!.value.next?.block;
  if (tail !== end || (!toggle && a !== tail)) return;

  const retained = retainedInputs(before, anchor, desired, b, tail);
  const unprotected = ({ value }: Node) => value.editable !== false && value.movable !== false;
  const removed = branch(before, anchor, tail, (id, node) =>
    unprotected(node) && (!desired.nodes.has(id) || retained.has(id)) &&
    (toggle ? id === anchor || equal(node, live.nodes.get(id)) : !live.nodes.has(id)));
  if (!removed) return;
  const added = b && b !== tail ? branch(desired, b, tail, (id, node) =>
    unprotected(node) && (retained.has(id) || (!live.nodes.has(id) && !before.nodes.has(id)))) : undefined;
  if (b !== tail && !added) return;
  const side = choices.choose(
    path,
    'different-value-or-delete-edit',
    toggle ? { block: anchor, manualDisabled: toggle.before } : { block: anchor },
    toggle ? { block: anchor, manualDisabled: toggle.now } : undefined,
    added ? { block: b } : undefined,
    true,
  );

  // Restore only the losing edge to its base on the detached copy. Ordinary
  // three-way merging then preserves independent parent and tail edits.
  const dropped = side === 'current' ? desired : live;
  if (dropped === desired && added)
    for (const id of added.ids) dropped.nodes.delete(id);
  restore(dropped, removed.ids, tail);
  return true;
}

/** Both branches are exclusive and newly allocated. Compare their exact
 * payloads and named edges, normalizing only structural IDs. A common tail
 * is a boundary: its concurrent edits still go through the ordinary merge.
 * Do not match calls across slots or collapse duplicates within a branch. */
function matchingInsertion(
  live: Graph, desired: Graph, a: string, b: string, tail?: string,
) {
  const pending: [string, string][] = [[a, b]];
  while (pending.length) {
    const [left, right] = pending.pop()!;
    if (left === tail || right === tail) {
      if (left !== right) return false;
      continue;
    }
    const current = live.nodes.get(left)!.value;
    const target = copy(desired.nodes.get(right)!.value);
    target.id = left;
    const pair = (x: any, y: any, edge: 'block' | 'shadow') => {
      if (!x?.[edge] || !y?.[edge]) return;
      pending.push([x[edge], y[edge]]);
      y[edge] = x[edge];
    };
    pair(current.next, target.next, 'block');
    for (const [name, slot] of Object.entries(target.inputs ?? {})) {
      const input = own(current.inputs ?? {}, name);
      pair(input, slot, 'block');
      pair(input, slot, 'shadow');
    }
    if (!equal(current, target)) return false;
  }
  return true;
}

/** Resolve competing inserts before merging nodes. Otherwise the new blocks
 * from the discarded edge would survive as orphans, or their common tail
 * would have two parents. Only detached graph copies are touched here. */
function resolveInsertions(
  before: Graph,
  live: Graph,
  desired: Graph,
  choices: ReturnType<typeof mergeChoices>,
  reuseMatchingInsertions: boolean,
) {
  for (const [id, original] of before.nodes) {
    const old = original.value,
      now = live.nodes.get(id)?.value,
      next = desired.nodes.get(id)?.value;
    if (old.type !== now?.type || old.type !== next?.type) continue;
    const edge = (input?: string) => {
      if (reviewRemoval(before, live, desired, id, input, choices)) return;
      const slot = (node: any) => input === undefined ? node.next : own(node.inputs ?? {}, input);
      const base = slot(old), current = slot(now), target = slot(next);
      const anchor = base?.block,
        a = current?.block,
        b = target?.block;
      if (!a || !b || a === b || a === anchor || b === anchor) return;
      const left = exclusiveBranch(live, a, desired, before, anchor);
      const right = exclusiveBranch(desired, b, live, before, anchor);
      if (!left || !right || left.reachesStop !== right.reachesStop) return;
      // Two replacements may remove an old subtree only when both branches
      // already removed every member. A disconnect or move requires a new edit.
      if (
        anchor &&
        !left.reachesStop &&
        !exclusiveBranch(before, anchor, live, desired)
      )
        return;
      const path = input === undefined ? 'next' : 'inputs/' + key(input);
      const reuse = reuseMatchingInsertions && (!anchor || left.reachesStop)
        && matchingInsertion(live, desired, a, b, anchor);
      const side = reuse ? 'current' : choices.choose(
        `/nodes/${key(id)}/value/${path}/block`,
        'different-value-or-delete-edit',
        anchor,
        a,
        b,
        true,
      );
      const [kept, dropped] =
        side === 'current' ? [live, desired] : [desired, live];
      const branch = side === 'current' ? right : left;
      for (const child of branch.ids) dropped.nodes.delete(child);
      if (side === 'current') target.block = a;
      else current.block = b;
      if (branch.reachesStop)
        dropped.nodes.get(anchor)!.owner = copy(kept.nodes.get(anchor)!.owner);
    };
    edge();
    for (const name of new Set([...Object.keys(now.inputs ?? {}), ...Object.keys(next.inputs ?? {})]))
      edge(name);
  }
}

/** Choose a genuine common-ID reorder, then keep both branches' insertions and
 * adjacent anchors. O(n) constraints and an O(n log n) stable topological sort. */
function order(
  base: string[],
  current: string[],
  target: string[],
  wanted: Set<string>,
  path: string,
): string[] {
  const filter = (items: string[]) => items.filter((id) => wanted.has(id));
  base = filter(base);
  current = filter(current);
  target = filter(target);
  const b = new Set(base),
    t = new Set(target),
    common = new Set(current.filter((id) => t.has(id)));
  const oldCommon = new Set([...common].filter((id) => b.has(id)));
  const old = base.filter((id) => oldCommon.has(id)),
    live = current.filter((id) => oldCommon.has(id)),
    next = target.filter((id) => oldCommon.has(id));
  const changed = !equal(old, next);
  if (changed && !equal(old, live) && !equal(live, next))
    return conflict(
      path,
      'different-order',
      absConflictValues(base, current, target),
    );
  const primary = changed ? target : current,
    secondary = changed ? current : target,
    core = primary.filter((id) => common.has(id));
  if (
    [...common].some((id) => !b.has(id)) &&
    !equal(
      core,
      secondary.filter((id) => common.has(id)),
    )
  )
    return conflict(
      path,
      'different-insertion-order',
      absConflictValues(base, current, target),
    );
  const edges = new Map<string, Set<string>>(),
    degree = new Map<string, number>(),
    rank = new Map<string, number>();
  for (const id of [...primary, ...secondary, ...base, ...wanted]) {
    if (!rank.has(id)) rank.set(id, rank.size);
    edges.set(id, new Set());
    degree.set(id, 0);
  }
  const edge = (left: string, right: string) => {
    if (left !== right && !edges.get(left)!.has(right)) {
      edges.get(left)!.add(right);
      degree.set(right, degree.get(right)! + 1);
    }
  };
  for (let at = 1; at < core.length; at++) edge(core[at - 1], core[at]);
  for (const sequence of [current, target])
    for (let at = 1; at < sequence.length; at++) {
      if (!common.has(sequence[at - 1]) || !common.has(sequence[at]))
        edge(sequence[at - 1], sequence[at]);
    }
  const heap: string[] = [];
  const push = (id: string) => {
    let at = heap.length;
    heap.push(id);
    while (at) {
      const parent = (at - 1) >> 1;
      if (rank.get(heap[parent])! <= rank.get(id)!) break;
      heap[at] = heap[parent];
      at = parent;
    }
    heap[at] = id;
  };
  const pop = () => {
    const first = heap[0],
      last = heap.pop()!;
    if (heap.length) {
      let at = 0;
      while (at * 2 + 1 < heap.length) {
        let child = at * 2 + 1;
        if (
          child + 1 < heap.length &&
          rank.get(heap[child + 1])! < rank.get(heap[child])!
        )
          child++;
        if (rank.get(last)! <= rank.get(heap[child])!) break;
        heap[at] = heap[child];
        at = child;
      }
      heap[at] = last;
    }
    return first;
  };
  for (const [id, count] of degree) if (!count) push(id);
  const result: string[] = [];
  while (heap.length) {
    const id = pop();
    result.push(id);
    for (const next of edges.get(id)!) {
      const count = degree.get(next)! - 1;
      degree.set(next, count);
      if (!count) push(next);
    }
  }
  if (result.length !== wanted.size)
    return conflict(
      path,
      'cyclic-order',
      absConflictValues(base, current, target),
    );
  return result;
}

/** Merge a fixed base/target delta into current complete Working state. No
 * unknown source identity is granted, no baseline rebound and no publication. */
export function mergeAbsStrictDocument<T>(
  base: T,
  current: T,
  target: T,
  options: AbsStrictDocumentMergeOptions = {},
): T {
  const before = graph(base),
    live = graph(current),
    desired = graph(target);
  if (before.kind !== live.kind || before.kind !== desired.kind)
    return conflict('', 'different-document-kind');
  const choices = mergeChoices(options.resolutions, [before, live, desired], options.collectConflicts === true);
  resolveInsertions(before, live, desired, choices, options.reuseMatchingInsertions === true);
  const nodes = new Map<string, Node>(),
    rootIds = new Map<string, Set<string>>();
  const childRole = (role: Role, property: string): Role => {
    if (role === 'document')
      return property === 'pages'
        ? 'pages'
        : property === 'sharedModel'
          ? 'shared'
          : 'atom';
    if (role === 'workspace')
      return property === 'blocks'
        ? 'blocks'
        : property === 'variables'
          ? 'models'
          : 'atom';
    if (role === 'value') return property === 'blocks' ? 'records' : 'atom';
    if (role === 'page') return property === 'content' ? 'workspace' : 'atom';
    if (role === 'shared')
      return property === 'procedureBlocks'
        ? 'order'
        : property === 'variables'
          ? 'models'
          : 'atom';
    if (role === 'blocks') return property === 'blocks' ? 'order' : 'atom';
    if (role === 'node') return property === 'value' ? 'payload' : 'atom';
    if (role === 'payload' && property === 'icons') return 'icons';
    if (role === 'payload')
      return property === 'fields'
        ? 'fields'
        : property === 'inputs'
          ? 'inputs'
          : property === 'next'
            ? 'slot'
            : 'atom';
    if (role === 'inputs') return 'slot';
    if (role === 'fields') return 'field';
    return 'atom';
  };
  const merge = (
    old: any,
    now: any,
    next: any,
    path: string,
    role: Role,
  ): any => {
    if (role === 'order') {
      if (
        ![old, now, next].every(
          (value) => value === undefined || Array.isArray(value),
        )
      )
        return conflict(path, 'invalid-root-order');
      return order(
        old ?? [],
        now ?? [],
        next ?? [],
        rootIds.get(path) ?? new Set(),
        path,
      );
    }
    if (
      ['pages', 'models', 'records'].includes(role) &&
      [old, now, next].every(
        (value) =>
          Array.isArray(value) || (role === 'models' && value === undefined),
      )
    ) {
      if (old === undefined && now === undefined && next === undefined)
        return undefined;
      const b = identities(old ?? [], path),
        c = identities(now ?? [], path),
        t = identities(next ?? [], path),
        merged = new Map<string, any>();
      for (const id of new Set([...b.keys(), ...c.keys(), ...t.keys()])) {
        const value = merge(
          b.get(id),
          c.get(id),
          t.get(id),
          `${path}/${key(id)}`,
          role === 'pages' ? 'page' : 'model',
        );
        if (value !== undefined) merged.set(id, value);
      }
      return order(
        [...b.keys()],
        [...c.keys()],
        [...t.keys()],
        new Set(merged.keys()),
        path,
      ).map((id) => merged.get(id));
    }
    if (equal(old, next)) return copy(now);
    if (equal(old, now) || equal(now, next)) return copy(next);
    if (role === 'icons') return mergeCommentIcons(old, now, next, path, choices);
    // These two schema dictionaries may be omitted when empty. Their entries,
    // not the existence of the container, are independent editable locations.
    if (
      (role === 'fields' || role === 'inputs') &&
      [old, now, next].every((value) => value === undefined || object(value))
    ) {
      old ??= {};
      now ??= {};
      next ??= {};
    }
    if (
      role === 'field' ||
      role === 'atom' ||
      !object(old) ||
      !object(now) ||
      !object(next)
    ) {
      const side = choices.choose(
        path,
        'different-value-or-delete-edit',
        old,
        now,
        next,
        role === 'field',
      );
      return copy(side === 'current' ? now : next);
    }
    if (role === 'payload' && (old.type !== now.type || old.type !== next.type))
      return conflict(
        path,
        'type-change-overlap',
        absConflictValues(old.type, now.type, next.type),
      );
    const result: RecordValue = {};
    for (const property of new Set([
      ...Object.keys(old),
      ...Object.keys(now),
      ...Object.keys(next),
    ])) {
      define(
        result,
        property,
        merge(
          own(old, property),
          own(now, property),
          own(next, property),
          `${path}/${key(property)}`,
          childRole(role, property),
        ),
      );
    }
    return result;
  };
  for (const id of new Set([
    ...before.nodes.keys(),
    ...live.nodes.keys(),
    ...desired.nodes.keys(),
  ])) {
    const value = merge(
      before.nodes.get(id),
      live.nodes.get(id),
      desired.nodes.get(id),
      `/nodes/${key(id)}`,
      'node',
    );
    if (value !== undefined) {
      nodes.set(id, value);
      if ('root' in value.owner) {
        let ids = rootIds.get(value.owner.root);
        if (!ids) rootIds.set(value.owner.root, (ids = new Set()));
        ids.add(id);
      }
    }
  }
  const value = merge(before.value, live.value, desired.value, '', before.kind);
  choices.done();
  restoreGraph(value, before.kind, nodes, rootIds);
  validateReferences(value, before.kind, options.referenceContracts);
  return value;
}

function restoreGraph(
  value: any,
  kind: Graph['kind'],
  nodes: Map<string, Node>,
  expectedRoots: Map<string, Set<string>>,
) {
  if (kind === 'value') return;
  const roots = new Map<string, string[]>(),
    containers: Array<{ parent: RecordValue; property: string; path: string }> =
      [];
  const workspace = (state: any, path: string) =>
    containers.push({
      parent: state.blocks,
      property: 'blocks',
      path: `${path}/blocks/blocks`,
    });
  if (kind === 'document') {
    const pages = identities(value.pages, '/pages');
    if (
      !pages.has(value.activePageId) ||
      !Array.isArray(value.openedPageIds) ||
      value.openedPageIds.some((id: string) => !pages.has(id))
    )
      return conflict('/pages', 'missing-selected-page');
    for (const page of pages.values())
      workspace(page.content, `/pages/${key(page.id)}/content`);
    containers.push({
      parent: value.sharedModel,
      property: 'procedureBlocks',
      path: '/sharedModel/procedureBlocks',
    });
  } else workspace(value, '');
  const seen = new Set<string>();
  for (const container of containers) {
    const ids = container.parent[container.property],
      wanted = expectedRoots.get(container.path) ?? new Set();
    if (
      !Array.isArray(ids) ||
      ids.length !== wanted.size ||
      ids.some((id) => typeof id !== 'string' || !wanted.has(id))
    )
      return conflict(container.path, 'root-membership-changed');
    roots.set(container.path, ids);
    for (const id of ids) {
      if (seen.has(id) || nodes.get(id)?.value.shadow === true)
        return conflict(container.path, 'invalid-or-multiple-root-owner');
      seen.add(id);
    }
  }
  for (const [path, ids] of expectedRoots)
    if (ids.size && !roots.has(path))
      return conflict(path, 'deleted-page-or-owner');
  const children = new Map<string, string[]>();
  const check = (parent: string, child: any, owner: Owner, path: string) => {
    const node = nodes.get(child);
    if (
      typeof child !== 'string' ||
      !node ||
      !equal(node.owner, owner) ||
      seen.has(child)
    )
      return conflict(path, 'missing-or-multiply-owned-child');
    seen.add(child);
    children.get(parent)!.push(child);
  };
  for (const [id, node] of nodes) {
    children.set(id, []);
    for (const [input, slot] of Object.entries(node.value.inputs ?? {}) as [
      string,
      RecordValue,
    ][]) {
      for (const kind of ['block', 'shadow'] as const)
        if (Object.hasOwn(slot, kind))
          check(
            id,
            slot[kind],
            { parent: id, input, kind },
            `/nodes/${key(id)}/inputs/${key(input)}/${kind}`,
          );
    }
    if (node.value.next && Object.hasOwn(node.value.next, 'block'))
      check(
        id,
        node.value.next.block,
        { parent: id, kind: 'block' },
        `/nodes/${key(id)}/next/block`,
      );
  }
  if (seen.size !== nodes.size) return conflict('/nodes', 'orphaned-block');
  const reachable = new Set<string>(),
    pending = [...roots.values()].flat();
  while (pending.length) {
    const id = pending.pop()!;
    if (reachable.has(id)) return conflict('/nodes', 'cyclic-block-graph');
    reachable.add(id);
    pending.push(...children.get(id)!);
  }
  if (reachable.size !== nodes.size)
    return conflict('/nodes', 'cyclic-block-graph');
  for (const node of nodes.values()) {
    for (const slot of Object.values(
      node.value.inputs ?? {},
    ) as RecordValue[]) {
      for (const kind of ['block', 'shadow'])
        if (Object.hasOwn(slot, kind))
          slot[kind] = nodes.get(slot[kind])!.value;
    }
    if (node.value.next && Object.hasOwn(node.value.next, 'block'))
      node.value.next.block = nodes.get(node.value.next.block)!.value;
  }
  for (const container of containers)
    container.parent[container.property] = roots
      .get(container.path)!
      .map((id) => nodes.get(id)!.value);
}

function validateReferences(
  value: any,
  kind: Graph['kind'],
  contracts?: Readonly<Record<string, AbsProjectionContracts>>,
) {
  if (kind === 'value') return;
  const states: Array<{ id: string; workspace: any }> = [];
  if (kind === 'document') {
    if (value.sharedModel.variables !== undefined)
      identities(value.sharedModel.variables, '/sharedModel/variables');
    for (const page of value.pages) {
      if (page.content.variables !== undefined)
        identities(page.content.variables, `/pages/${key(page.id)}/variables`);
      if (contracts && Object.hasOwn(contracts, page.id))
        states.push({
          id: page.id,
          workspace: {
            ...page.content,
            blocks: {
              ...page.content.blocks,
              blocks: [
                ...value.sharedModel.procedureBlocks,
                ...page.content.blocks.blocks,
              ],
            },
            ...(value.sharedModel.variables !== undefined
              ? { variables: value.sharedModel.variables }
              : {}),
          },
        });
    }
  } else states.push({ id: '$workspace', workspace: value });
  for (const state of states) {
    if (state.workspace.variables !== undefined)
      identities(
        state.workspace.variables,
        `/pages/${key(state.id)}/variables`,
      );
    const contract =
      contracts && Object.hasOwn(contracts, state.id)
        ? contracts[state.id]
        : undefined;
    if (!contract) continue;
    try {
      const symbols = new AbsSymbols(state.workspace, value, contract),
        pending = [...state.workspace.blocks.blocks];
      while (pending.length) {
        const block = pending.pop()!;
        for (const [name, stored] of Object.entries(block.fields ?? {})) {
          const symbol = getAbsFieldDefinition(
            contract,
            block.id,
            name,
          )?.symbol;
          if (symbol) symbols.project(stored, symbol);
        }
        for (const slot of Object.values(block.inputs ?? {}) as RecordValue[]) {
          if (slot['block']) pending.push(slot['block']);
          if (slot['shadow']) pending.push(slot['shadow']);
        }
        if (block.next?.block) pending.push(block.next.block);
      }
      getAbsProcedureReferences(state.workspace, contract.procedures);
    } catch {
      conflict(`/pages/${key(state.id)}/references`, 'invalid-model-reference');
    }
  }
}
