import { createAbsProjection, indexAbsAbi } from './abs-identity-map';
import { reconcileAbs } from './abs-reconciler';
import { assertAbsSourceEdits, inspectAbsSourceEdits, type AbsSourceEdits } from './abs-edit-provenance';
import type { AbsAbiWorkspace, AbsProjectionContracts } from './abs-state';
import { serializeAbsFailure } from './abs-diagnostics';
import { parseAbsSyntax } from './abs-syntax';

describe('batch ABS text-edit identity', () => {
  const project = (workspace: AbsAbiWorkspace, contracts?: AbsProjectionContracts) => createAbsProjection(workspace, { document: workspace,
    generation: 'batch', baselineRef: 'batch', scope: { projectKey: 'test', pageId: 'main' }, savedAbiHash: null, contracts });
  const setup = async () => project({ blocks: { blocks: [{ type: 'container', id: 'root', deletable: false,
    inputs: { BODY: { block: { type: 'thing', id: 'first', deletable: false, data: 'first metadata', fields: { VALUE: 'one' },
      next: { block: { type: 'thing', id: 'second', data: 'second metadata', fields: { VALUE: 'two' } } } } } } }] } });
  const edit = (source: string, old: string, text: string) => {
    const start = source.indexOf(old);
    if (start < 0) throw new Error('Fixture edit target is absent: ' + old);
    return { start, end: start + old.length, text };
  };
  const apply = (source: string, edits: AbsSourceEdits) => edits.reduce((value, batch) => [...batch].reverse()
    .reduce((value, e) => value.slice(0, e.start) + e.text + value.slice(e.end), value), source);

  it('recovery of native owners keeps unique names through body changes but never guesses for twins', async () => {
    const handler = (id: string, event: string, value: string) => ({ type: 'handler', id,
      fields: { EVENT: event }, icons: { comment: { text: id } },
      inputs: { BODY: { block: { type: 'call', id: id + '-body', fields: { ARG: value } } } } });
    for (const twin of [false, true]) {
      const base = await project({ blocks: { blocks: [
        handler('first', 'begin', 'one'), handler('second', twin ? 'begin' : 'end', 'two'),
      ] } });
      const source = base.abs.replace('"one"', '"changed first"').replace('"two"', '"changed second"');
      const result = reconcileAbs(base, source, { recoverOwners: true, requireDeletionEvidence: true });
      if (twin) {
        await expectAsync(result).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_IDENTITY_AMBIGUOUS' }));
        continue;
      }
      const merged = await result;
      expect(merged.added).toEqual([]); expect(merged.removed).toEqual([]);
      for (const id of ['first', 'second']) {
        const nodes = indexAbsAbi(merged.workspace);
        expect(nodes.get(id)!['icons']).toEqual({ comment: { text: id } });
        expect(nodes.get(id + '-body')!.fields!['ARG']).toBe('changed ' + id);
      }
    }
  });

  it('updates repeated calls in one reconciliation without leaking IDs into ABS', async () => {
    const base = await setup();
    const sourceEdits = [[edit(base.abs, '"one"', '"first changed 😀"'), edit(base.abs, '"two"', '"second changed"')]];
    const source = apply(base.abs, sourceEdits);
    await expectAsync(reconcileAbs(base, source)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_IDENTITY_AMBIGUOUS' }));
    const result = await reconcileAbs(base, source, { sourceEdits });
    const blocks = indexAbsAbi(result.workspace);
    expect(result.added).toEqual([]); expect(result.removed).toEqual([]);
    expect(blocks.get('first')!.fields!['VALUE']).toBe('first changed 😀');
    expect(blocks.get('second')!.fields!['VALUE']).toBe('second changed');
    expect(blocks.get('first')!['deletable']).toBeFalse();
    expect(blocks.get('second')!['data']).toBe('second metadata');
    expect(source).not.toContain('@meta');
  });

  it('tracks repeated identical calls through multiple batches and offset shifts', async () => {
    const base = await project({ blocks: { blocks: [
      { type: 'thing', id: 'a', fields: { N: 1 }, data: 'a' }, { type: 'thing', id: 'b', fields: { N: 1 }, data: 'b' },
    ] } });
    const a = base.abs.indexOf('N=1') + 2, b = base.abs.lastIndexOf('N=1') + 2;
    const sourceEdits = [[{ start: a, end: a + 1, text: '100' }, { start: b, end: b + 1, text: '200' }]];
    const intermediate = apply(base.abs, sourceEdits);
    sourceEdits.push([edit(intermediate, '100', '300'), edit(intermediate, '200', '400')]);
    const result = await reconcileAbs(base, apply(base.abs, sourceEdits), { sourceEdits });
    expect(result.workspace.blocks.blocks.map(block => [block.id, block.fields!['N'], block['data']])).toEqual([['a', 300, 'a'], ['b', 400, 'b']]);
  });

  it('retains unaffected tokens when inserting a distinct new call', async () => {
    const base = await setup();
    const at = base.abs.indexOf('thing(');
    const indent = base.abs.slice(base.abs.lastIndexOf('\n', at) + 1, at);
    const sourceEdits = [[{ start: at, end: at, text: 'new_kind()\n' + indent }, edit(base.abs, '"one"', '"new one"'), edit(base.abs, '"two"', '"new two"')]];
    const result = await reconcileAbs(base, apply(base.abs, sourceEdits), { sourceEdits, newId: () => 'new' });
    expect(result.added).toEqual(['new']); expect(result.retained).toContain('first'); expect(result.retained).toContain('second');
  });

  it('deletes the first identical comment, edits the second and creates a fresh comment in one owner', async () => {
    const base = await project({ blocks: { blocks: [{ type: 'container', id: 'root', inputs: { BODY: { block: {
      type: 'cpp_comment', id: 'first', fields: { TEXT: '相同😀' }, next: { block: {
        type: 'cpp_comment', id: 'second', fields: { TEXT: '相同😀' }, next: { block: {
          type: 'serial_begin', id: 'serial', fields: { BAUD: '9600' },
        } },
      } },
    } } } }] } }, { fields: {
      root: {}, first: { TEXT: { type: 'field_input' } }, second: { TEXT: { type: 'field_input' } },
      serial: { BAUD: { type: 'field_input' } },
    }, syntax: {
      root: [{ kind: 'statementInput', name: 'BODY' }],
      first: [{ kind: 'field', name: 'TEXT' }],
      second: [{ kind: 'field', name: 'TEXT' }],
      serial: [{ kind: 'field', name: 'BAUD' }],
    } });
    const first = base.abs.indexOf('cpp_comment(');
    const lineStart = base.abs.lastIndexOf('\n', first) + 1;
    const nextLine = base.abs.indexOf('\n', first) + 1;
    const second = base.abs.indexOf('"相同😀"', nextLine);
    const serial = base.abs.indexOf('serial_begin(');
    const lineEnd = base.abs.indexOf('\n', serial);
    const insertion = lineEnd < 0 ? base.abs.length : lineEnd;
    const newComment = base.abs.slice(lineStart, nextLine - 1).replace('相同😀', '新说明');
    const sourceEdits = [[{ start: lineStart, end: nextLine, text: '' },
      { start: second, end: second + '"相同😀"'.length, text: '"保留并修改"' },
      { start: insertion, end: insertion, text: '\n' + newComment }]];
    const result = await reconcileAbs(base, apply(base.abs, sourceEdits), { sourceEdits, newId: () => 'new' });
    const blocks = indexAbsAbi(result.workspace);
    expect(result.removed).toEqual(['first']);
    expect(result.added).toEqual(['new']);
    expect(blocks.get('root')!.inputs!['BODY'].block!.id).toBe('second');
    expect(blocks.get('second')!.fields!['TEXT']).toBe('保留并修改');
    expect(blocks.get('second')!.next!.block.id).toBe('serial');
    expect(blocks.get('serial')!.next!.block.id).toBe('new');
    expect(blocks.get('new')!.fields!['TEXT']).toBe('新说明');
  });

  for (const protectedCall of [false, true]) it(`separates a deleted branch from a new sibling, protected=${protectedCall}`, async () => {
    const branch = (id: string, text: string) => ({ type: 'when', id, fields: { KEY: id }, icons: { comment: { text } },
      inputs: { DO: { block: { type: 'emit', id: 'emit-' + id, fields: { VALUE: text } } } } });
    const first = { ...branch('b', 'BOOT'), ...(protectedCall ? { deletable: false } : {}), next: { block: branch('r', 'RESET') } };
    const base = await project({ blocks: { blocks: [{ type: 'container', id: 'root', inputs: { BODY: { block: first } } }] } }, {
      fields: { root: {}, b: { KEY: { type: 'field_input' } }, r: { KEY: { type: 'field_input' } },
        'emit-b': { VALUE: { type: 'field_input' } }, 'emit-r': { VALUE: { type: 'field_input' } } },
      syntax: { root: [{ kind: 'statementInput', name: 'BODY' }],
        b: [{ kind: 'field', name: 'KEY' }, { kind: 'statementInput', name: 'DO' }],
        r: [{ kind: 'field', name: 'KEY' }, { kind: 'statementInput', name: 'DO' }],
        'emit-b': [{ kind: 'field', name: 'VALUE' }], 'emit-r': [{ kind: 'field', name: 'VALUE' }] },
    });
    const start = base.abs.indexOf('    when("b")'), end = base.abs.indexOf('    when("r")');
    const at = base.abs.indexOf('\n# @project-state:');
    const sourceEdits = [[{ start, end, text: '' }, { start: at, end: at, text: '\n    when("h")\n        emit("HELP")' }]];
    const result = reconcileAbs(base, apply(base.abs, sourceEdits), { sourceEdits, requireDeletionEvidence: true, newId: n => 'new-' + n.type });
    if (protectedCall) {
      await expectAsync(result).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_PROTECTED_BLOCK_MISSING' }));
      return;
    }
    const saved = await result, blocks = indexAbsAbi(saved.workspace);
    expect(saved.removed).toEqual(['b', 'emit-b']);
    expect(saved.added).toEqual(['new-when', 'new-emit']);
    expect(blocks.get('root')!.inputs!['BODY'].block!.id).toBe('r');
    expect(blocks.get('r')!['icons']).toEqual({ comment: { text: 'RESET' } });
    expect(blocks.get('r')!.next!.block.id).toBe('new-when');
    expect(blocks.get('new-when')!['icons']).toBeUndefined();
  });

  for (const eol of ['\n', '\r\n']) it('requires an exact standalone multiline deletion with ' + JSON.stringify(eol), () => {
    const header = '# ABS Schema: 2' + eol;
    const body = ['when(KEY="b")', '    @DO:', '        emit(VALUE="BOOT")', ''].join(eol);
    const sibling = 'when(KEY="r")';
    const source = header + body + sibling;
    const original = parseAbsSyntax(source);
    const inspect = (start: number, end: number, text = '') => {
      const edits = [[{ start, end, text }]];
      return inspectAbsSourceEdits(source, apply(source, edits), original, [], edits).deleted;
    };
    const start = header.length, end = start + body.length;
    expect([...inspect(start, end)]).toEqual([original[0]]);
    expect(inspect(start, source.indexOf('    @DO:')).size).toBe(0);
    expect(inspect(start, end - eol.length - 1).size).toBe(0);
    expect(inspect(start, end + 1).size).toBe(0);
    expect(inspect(start, end, 'when(KEY="h")' + eol).size).toBe(0);
    expect(inspect(0, end).size).toBe(0);
  });

  for (const eol of ['\n', '\r\n']) it('recognizes a complete run of deleted statements on one chain with ' + JSON.stringify(eol), () => {
    const header = ['# ABS Schema: 2', 'owner()', '    @DO:', ''].join(eol);
    const group = ['        first()', '        style(SIZE=num(NUM=2))', '        emit(X=num(NUM=10))', ''].join(eol);
    const source = header + group + '        tail()' + eol;
    const original = parseAbsSyntax(source);
    const first = original[0].inputs['DO']!, style = first.next!, emit = style.next!;
    const inspect = (start: number, end: number, text = '') => {
      const batches = [[{ start, end, text }]];
      return [...inspectAbsSourceEdits(source, apply(source, batches), original, [], batches).deleted];
    };
    const start = header.length, end = start + group.length;
    expect(inspect(start, end)).toEqual([first, style, emit]);
    expect(inspect(start, end + 1)).toEqual([]);
    expect(inspect(start + 1, end)).toEqual([]);
    expect(inspect(start, end - 1)).toEqual([]);
    expect(inspect(start, end, '        changed()' + eol)).toEqual([]);
    expect(inspect(source.indexOf('    @DO:'), end)).toEqual([]);
    const roots = '# ABS Schema: 2' + eol + 'a()' + eol + 'b()' + eol;
    const remove = [[{ start: roots.indexOf('a()'), end: roots.length, text: '' }]];
    expect(inspectAbsSourceEdits(roots, apply(roots, remove), parseAbsSyntax(roots), [], remove).deleted.size).toBe(0);
  });

  it('retains an exact moved call across a tracked line deletion and insertion', async () => {
    const base = await project({ blocks: { blocks: [
      { type: 'thing', id: 'moved', fields: { VALUE: 'move' }, data: 'retained metadata' },
      { type: 'other', id: 'untouched' },
    ] } });
    const text = base.abs.split('\n').find(line => line.startsWith('thing('))!;
    const deletion = edit(base.abs, text + '\n', '');
    const other = base.abs.indexOf('other(');
    const end = base.abs.indexOf('\n', other);
    const insertion = end < 0 ? base.abs.length : end;
    const sourceEdits = [[deletion, { start: insertion, end: insertion, text: '\n' + text }]];
    const result = await reconcileAbs(base, apply(base.abs, sourceEdits), { sourceEdits });
    expect(result.removed).toEqual([]);
    expect(result.added).toEqual([]);
    expect(result.workspace.blocks.blocks.map(block => block.id)).toEqual(['untouched', 'moved']);
    expect(result.workspace.blocks.blocks[1]['data']).toBe('retained metadata');
  });

  it('never accepts stale or out-of-range provenance, even for unchanged source', async () => {
    const base = await setup();
    for (const sourceEdits of [[[{ start: 0, end: 0, text: 'wrong' }]], [[{ start: 0, end: base.abs.length + 1, text: '' }]]]) {
      await expectAsync(reconcileAbs(base, base.abs, { sourceEdits })).toBeRejected();
    }
  });

  it('does not use full replacements as positional identity evidence', async () => {
    const base = await setup(), source = base.abs.replace('"one"', '"a"').replace('"two"', '"b"');
    await expectAsync(reconcileAbs(base, source, { sourceEdits: [[{ start: 0, end: base.abs.length, text: source }]] }))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_IDENTITY_AMBIGUOUS' }));
  });

  it('distinguishes missing proof from overwritten tokens with bounded source ranges', async () => {
    const base = await setup(), source = base.abs.replace('"one"', '"a"').replace('"two"', '"b"');
    for (const tracked of [false, true]) {
      try {
        await reconcileAbs(base, source, tracked ? { sourceEdits: [[{ start: 0, end: base.abs.length, text: source }]] } : {});
        fail('accepted ambiguous calls');
      } catch (error) {
        const wire = serializeAbsFailure(error), identity = wire.diagnostic!.identity!;
        expect(wire.code).toBe('ABS_IDENTITY_AMBIGUOUS');
        expect(identity.evidence).toBe(tracked ? 'tracked' : 'missing');
        expect(identity.batches).toBe(tracked ? 1 : 0);
        expect(identity.edits).toBe(tracked ? 1 : 0);
        expect(identity.baselineCount).toBe(2); expect(identity.candidateCount).toBe(2);
        expect(identity.baselineRanges.map(r => base.abs.slice(r.start, r.end))).toEqual(['thing', 'thing']);
        expect(identity.candidateRanges.map(r => source.slice(r.start, r.end))).toEqual(['thing', 'thing']);
        expect(identity.replacedBaselineRanges.length).toBe(tracked ? 2 : 0);
        expect(wire.diagnostic!.hint).toContain(tracked ? 'replaced baseline call-name' : 'No hash-bound');
        expect(wire.diagnostic!.hint).toContain('Do not change literals');
        expect(wire.diagnostic!.hint).toContain('before retrying');
      }
    }
  });

  it('accepts refined batch edits plus a same-type insertion without changing old identities or protection', async () => {
    const base = await setup();
    const sourceEdits = [[edit(base.abs, '"one"', '"first changed"'), edit(base.abs, '"two"', '"second changed"'),
      { start: base.abs.length, end: base.abs.length, text: '\nthing(VALUE="third new")' }]];
    const result = await reconcileAbs(base, apply(base.abs, sourceEdits), { sourceEdits, newId: () => 'third' });
    expect(result.added).toEqual(['third']); expect(result.removed).toEqual([]);
    const blocks = indexAbsAbi(result.workspace);
    expect(blocks.get('first')!['deletable']).toBeFalse();
    expect(blocks.get('first')!['data']).toBe('first metadata');
    expect(blocks.get('second')!['data']).toBe('second metadata');
    expect(blocks.get('first')!.fields!['VALUE']).toBe('first changed');
    expect(blocks.get('second')!.fields!['VALUE']).toBe('second changed');
  });

  it('keeps protected deletion forbidden with valid text provenance', async () => {
    const base = await setup(), source = '# ABS Schema: 2\ncontainer()';
    await expectAsync(reconcileAbs(base, source, { sourceEdits: [[{ start: 0, end: base.abs.length, text: source }]] }))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_PROTECTED_BLOCK_MISSING' }));
  });

  it('bounds malformed, overlapping and excessive histories', () => {
    for (const value of [null, [], [[{ start: -1, end: 0, text: '' }]], [[{ start: 2, end: 1, text: '' }]],
      [[{ start: 0, end: 3, text: '' }, { start: 2, end: 4, text: '' }]],
      Array.from({ length: 129 }, () => [{ start: 0, end: 0, text: 'x' }]), [[{ start: 0, end: 0, text: 'x'.repeat(512 * 1024 + 1) }]]]) {
      expect(() => assertAbsSourceEdits(value)).toThrow();
    }
  });

  it('retains proven call identity when an edit changes its input owner', async () => {
    const base = await project({ blocks: { blocks: [{ type: 'container', id: 'root', inputs: {
      BODY: { block: { type: 'thing', id: 'child', fields: { N: 1 } } },
    } }] } });
    const sourceEdits = [[edit(base.abs, 'BODY=', 'OTHER=')]];
    const result = await reconcileAbs(base, apply(base.abs, sourceEdits), { sourceEdits });
    expect(result.workspace.blocks.blocks[0].inputs!['OTHER'].block!.id).toBe('child');
    expect(result.added).toEqual([]);
    expect(result.removed).toEqual([]);
  });

  it('keeps repeated unchanged function-owner tokens and their hidden state through ordinary body edits', async () => {
    const owner = (id: string, valueId: string) => ({ type: 'custom_function_def', id,
      fields: { NAME: 'same-name', TYPE: 'void' }, deletable: false, collapsed: true,
      data: { owner: id, keep: 'opaque owner state' }, extraState: { preserved: ['same', { value: 1 }] },
      inputs: { BODY: { block: { type: 'math_number', id: valueId, fields: { NUM: 1 } } } } });
    const dormant = { type: 'dormant', id: 'disabled-keep', disabledReasons: ['MANUALLY_DISABLED'], collapsed: true,
      deletable: false, data: 'unrelated dormant state', extraState: { bytes: [1, 2, 3] } };
    const base = await project({ blocks: { blocks: [owner('owner-a', 'number-a'), owner('owner-b', 'number-b'), dormant] } });
    const first = base.abs.indexOf('NUM=1') + 4, second = base.abs.lastIndexOf('NUM=1') + 4;
    expect(first).toBeGreaterThan(3); expect(second).toBeGreaterThan(first);
    const batches: AbsSourceEdits = [[{ start: first, end: first + 1, text: '100' },
      { start: second, end: second + 1, text: '200' }]];
    const intermediate = apply(base.abs, batches);
    batches.push([edit(intermediate, 'NUM=100', 'NUM=300')]);
    const source = apply(base.abs, batches);
    for (const batch of batches) for (const e of batch) expect(e.text).not.toContain('custom_function_def');
    await expectAsync(reconcileAbs(base, source)).toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_IDENTITY_AMBIGUOUS' }));
    const result = await reconcileAbs(base, source, { sourceEdits: batches });
    const before = indexAbsAbi(base.workspace), after = indexAbsAbi(result.workspace);
    expect(result.added).toEqual([]); expect(result.removed).toEqual([]);
    for (const id of ['owner-a', 'owner-b', 'disabled-keep']) {
      const { inputs: _beforeInputs, ...saved } = before.get(id)!;
      const { inputs: _afterInputs, ...retained } = after.get(id)!;
      expect(retained).toEqual(saved);
    }
    expect(after.get('number-a')!.fields!['NUM']).toBe(300);
    expect(after.get('number-b')!.fields!['NUM']).toBe(200);
    expect(source).not.toContain('@meta');
    // A whole-source rewrite cannot manufacture evidence for the same change.
    await expectAsync(reconcileAbs(base, source, { sourceEdits: [[{ start: 0, end: base.abs.length, text: source }]] }))
      .toBeRejectedWith(jasmine.objectContaining({ code: 'ABS_IDENTITY_AMBIGUOUS' }));
  });
});
