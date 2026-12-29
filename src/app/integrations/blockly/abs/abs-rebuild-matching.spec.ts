import { preserveRebuiltState } from './abs-rebuild';
import { matchRebuiltBlocks } from './abs-rebuild-matching';
import type { AbsAbiBlock, AbsAbiWorkspace } from './abs-state';

describe('matching rebuilt blocks to preserved state', () => {
  const workspace = (...blocks: AbsAbiBlock[]): AbsAbiWorkspace => ({ blocks: { blocks } });
  const call = (id: string, value = 'same'): AbsAbiBlock => ({ id, type: 'call', fields: { MODE: value } });
  const body = (...list: AbsAbiBlock[]) => {
    for (let i = 1; i < list.length; i++) list[i - 1].next = { block: list[i] };
    return { block: list[0] };
  };
  const handler = (id: string, event: string, ...list: AbsAbiBlock[]): AbsAbiBlock =>
    ({ id, type: 'event', fields: { EVENT: event }, inputs: { DO: body(...list) } });
  const pairs = (a: AbsAbiWorkspace, b: AbsAbiWorkspace) => Object.fromEntries(matchRebuiltBlocks(a, b));

  it('anchors a manually edited sibling by its exact current value without granting a new live identity', () => {
    const base = workspace(handler('entry', 'open', call('gone', 'first'), call('kept', 'second'), call('removed', 'third'), call('silent', 'end')));
    const live = workspace(handler('entry', 'open', call('kept', 'latest'), call('silent', 'end')));
    const after = workspace(handler('entry', 'open', call('a', 'replacement'), call('b', 'latest'), call('z', 'end')));
    const align = (working: AbsAbiWorkspace) => Object.fromEntries(matchRebuiltBlocks(base, after, working));
    expect(align(live)).toEqual({ entry: 'entry', kept: 'b', silent: 'z' });
    expect(align(workspace(handler('entry', 'open', call('fresh', 'latest'))))['kept']).toBeUndefined();
    expect(align(workspace(handler('entry', 'open', call('kept', 'latest'), call('gone', 'latest'))))['kept']).toBeUndefined();
    expect(align(workspace(handler('entry', 'open', call('kept', 'other'))))['kept']).toBeUndefined();
    expect(align(workspace(handler('entry', 'open', call('kept', 'latest'), call('added', 'latest'))))['kept']).toBeUndefined();
    expect(align(workspace(handler('elsewhere', 'other', call('kept', 'latest'))))['kept']).toBeUndefined();
  });

  it('reserves surviving IDs even when the contents move, never reusing a changed type', () => {
    const before = workspace(call('a', 'A'), call('b', 'B'), call('c'));
    const after = workspace(call('a', 'B'), call('b', 'A'), { id: 'c', type: 'other' });
    expect(pairs(before, after)).toEqual({ a: 'a', b: 'b' });
  });

  it('follows owner fields through event reordering and insertion, without crossing handlers', () => {
    const before = workspace(handler('a', 'start', call('left')), handler('b', 'stop', call('right')));
    const after = workspace(handler('new', 'extra', call('copy')), handler('B', 'stop', call('R')),
      handler('A', 'start', call('inserted', 'special'), call('L')));
    expect(pairs(before, after)).toEqual({ a: 'A', left: 'L', b: 'B', right: 'R' });
  });

  it('pairs equal ordered runs only between matching anchors', () => {
    const before = workspace(handler('r', 'go', call('x'), call('y'), call('anchor', 'A'), call('z')));
    const after = workspace(handler('R', 'go', call('X'), call('Y'), call('mark', 'A'), call('extra', 'new'), call('Z')));
    expect(pairs(before, after)).toEqual({ r: 'R', x: 'X', y: 'Y', anchor: 'mark', z: 'Z' });
    const ambiguous = workspace(handler('R', 'go', call('X'), call('Y'), call('third'), call('mark', 'A'), call('Z')));
    expect(pairs(before, ambiguous)).toEqual({ r: 'R', anchor: 'mark', z: 'Z' });
  });

  it('does not pair identical event roots by layout, or match their descendants globally', () => {
    const before = workspace(handler('a', 'run', call('left')), handler('b', 'run', call('right')));
    const after = workspace(handler('A', 'run', call('L')), handler('B', 'run', call('R')));
    expect(pairs(before, after)).toEqual({});
    expect(pairs(before, workspace(handler('A', 'different', call('L'))))).toEqual({});
    const named = (id: string, event: string) => workspace({
      id, type: 'on', inputs: { NAME: { block: { id: id + 'n', type: 'text', fields: { TEXT: event } } } },
    });
    expect(pairs(named('a', 'one'), named('b', 'two'))).toEqual({});
  });

  it('distinguishes repeated calls by input subtree and transfers no presentation into the signatures', () => {
    const say = (id: string, text: string): AbsAbiBlock => ({
      type: 'send', id, inputs: { VALUE: { block: { type: 'text', id: id + 'v', fields: { TEXT: text } } } },
    });
    const a = say('a', 'one');
    Object.assign(a, { icons: { comment: { text: 'user comment' } }, x: 38, collapsed: true, disabled: true });
    const before = workspace(handler('r', 'go', a, say('b', 'two')));
    const after = workspace(handler('R', 'go', say('B', 'two'), say('C', 'three'), say('A', 'one')));
    const captured = JSON.stringify([before, after]);
    expect(pairs(before, after)).toEqual({ r: 'R', a: 'A', av: 'Av', b: 'B', bv: 'Bv' });
    expect(JSON.stringify([before, after])).toBe(captured);
  });

  it('keeps a changed literal in its named input and never swaps live and shadow blocks', () => {
    const field = (id: string, num: number): AbsAbiBlock => ({ type: 'number', id, fields: { NUM: num } });
    const root = (id: string, n: number) => workspace({ id: 'root', type: 'root', inputs: {
      VALUE: { block: field(id + 'v', n), shadow: field(id + 's', 5) }, OTHER: { block: field(id + 'o', 5) },
    } });
    expect(pairs(root('a', 5), root('b', 9))).toEqual({ root: 'root', av: 'bv', as: 'bs', ao: 'bo' });
  });

  it('matches fresh model IDs by both name and native type, ignoring unused duplicates', () => {
    const model = (id: string, type = '') => ({ id, type, name: 'level' });
    const ref = (id: string, variable: string): AbsAbiBlock => ({ id, type: 'read', fields: { VAR: { id: variable } } });
    const before = { ...workspace(ref('a', 'old'), ref('b', 'typed')),
      variables: [model('old'), model('unused'), model('typed', 'device')] };
    const after = { ...workspace(ref('B', 'newTyped'), ref('A', 'new')),
      variables: [model('newTyped', 'device'), model('new')] };
    expect(pairs(before, after)).toEqual({ a: 'A', b: 'B' });
    after.variables[0].type = 'other';
    expect(pairs(before, after)).toEqual({ a: 'A' });
    before.blocks.blocks.push(ref('c', 'unused'));
    expect(pairs(before, after)).toEqual({});
  });

  it('does not recursively traverse long statement stacks', () => {
    const stack = (prefix: string) => workspace(handler(prefix, 'run',
      ...Array.from({ length: 2000 }, (_, index) => call(prefix + index))));
    const matches = matchRebuiltBlocks(stack('a'), stack('b'));
    expect(matches.size).toBe(2001);
    expect(matches.get('a1999')).toBe('b1999');
  });
});

describe('preserving rebuilt state', () => {
  const source = '# ABS Schema: 2\nowner()';
  const block = (id: string): AbsAbiBlock => ({ id, type: 'owner' });
  const previous = () => ({ ...block('old'), x: 45, y: 88, data: 'native', inline: false, collapsed: true,
    icons: { comment: { text: 'mine', width: 250, height: 90, pinned: true, x: 210, y: 230 } } });
  const candidate = () => ({
    workspace: { blocks: { blocks: [block('new')] } }, contracts: { fields: { new: {} } },
    identities: [{ start: source.indexOf('owner'), id: 'new' }], added: ['new'], removed: [], retained: [],
  } as unknown as Parameters<typeof preserveRebuiltState>[1]);

  for (const text of [undefined, 'edited', null]) it('respects an explicit comment edit ' + String(text), () => {
    const before = previous(), result = candidate();
    const input = source + (text === undefined ? '' : ' @comment:' + JSON.stringify(text));
    preserveRebuiltState({ blocks: { blocks: [before] } }, result, input);
    const after = result.workspace.blocks.blocks[0];
    const { icons, ...metadata } = before;
    expect(after).toEqual(text === null ? metadata : { ...metadata,
      icons: { comment: { ...icons.comment, text: text ?? 'mine' } } });
    expect(before.icons.comment.text).toBe('mine');
    expect(result.identities[0].id).toBe('old');
    expect(result.retained).toEqual(['old']);
    expect(result.added).toEqual([]);
    expect(result.contracts.fields).toEqual({ old: {} });
  });

  it('requires a destination for a manually configured block only while its ID survives anywhere on the live document', () => {
    const removed = { ...block('manual'), type: 'debug', disabledReasons: ['MANUALLY_DISABLED'] };
    const before = { blocks: { blocks: [previous(), removed] } };
    const current = (other: AbsAbiBlock[] = [], shared: AbsAbiBlock[] = []) => ({
      schemaVersion: 3, activePageId: 'one', openedPageIds: ['one'],
      pages: [
        { id: 'one', title: 'One', content: { blocks: { blocks: [previous()] } } },
        { id: 'two', title: 'Two', content: { blocks: { blocks: other } } },
      ],
      sharedModel: { variables: [], procedureBlocks: shared },
    } as NonNullable<Parameters<typeof preserveRebuiltState>[5]>);
    const result = candidate();
    preserveRebuiltState(before, result, source, undefined, undefined, current());
    expect(result.removed).toEqual(['manual']);
    expect(result.workspace.blocks.blocks[0]).toEqual(previous());
    const hidden = { ...block('host'), inputs: { IN: { block: block('shown'), shadow: removed } } };
    for (const doc of [undefined, current([removed]), current([], [removed]), current([hidden])]) {
      expect(() => preserveRebuiltState(before, candidate(), source, undefined, undefined, doc))
        .toThrowMatching(error => error.code === 'ABS_REBUILD_STATE_UNRESOLVED');
    }
  });

  it('refuses to place a note by guessing between identical root events', () => {
    const before = { blocks: { blocks: [previous(), block('twin')] } };
    const captured = structuredClone(before);
    expect(() => preserveRebuiltState(before, candidate(), source)).toThrowMatching(error =>
      error.code === 'ABS_REBUILD_STATE_UNRESOLVED');
    expect(before).toEqual(captured);
  });
});
