import { createAbsProjection, absJson, indexAbsAbi } from './abs-identity-map';
import { splitAbsState } from './abs-full-state';
import { assertAbsReadback } from './abs-readback';
import { reconcileAbsDraft } from './abs-reconciler';
import { compileAbsDeclarativeContract } from './abs-declarative-contracts';
import { captureAbsVariableDeclarations } from './abs-declaration-intents';
import { AbsAbiWorkspace } from './abs-state';

describe('ordinary declarations prepare native models once', () => {
  const owner = { type: 'global', message0: '%1', args0: [{ type: 'input_statement', name: 'BODY' }] };
  const definitions = [owner, { type: 'declare', args0: [{ type: 'field_input', name: 'VAR' },
    { type: 'field_dropdown', name: 'TYPE', options: [['int', 'int'], ['float', 'float']] }, { type: 'input_value', name: 'VALUE' }],
    previousStatement: null, nextStatement: null },
    { type: 'variables_get', args0: [{ type: 'field_variable', name: 'VAR' }], output: null },
    { type: 'assign', args0: [{ type: 'field_variable', name: 'VAR' }, { type: 'input_value', name: 'VALUE' }], previousStatement: null, nextStatement: null },
    { type: 'number', args0: [{ type: 'field_number', name: 'NUM' }], output: 'Number' }];
  const shapes = new Map(definitions.map(json => [json.type, compileAbsDeclarativeContract(json)!]));
  const effect = { nameField: 'VAR', nativeType: '', owner: { type: 'global', input: 'BODY' } };
  const options = { argumentOrder: type => shapes.get(type)?.argumentOrder, fieldDefinition: (type, name) => shapes.get(type)?.fields[name],
    blockContract: type => shapes.get(type), declaration: type => type === 'declare' ? effect : undefined };
  const source = '# ABS Schema: 2\nglobal()\n    declare("counter", int, number(7))\n    assign($counter, $counter)';
  const project = (workspace: AbsAbiWorkspace = { blocks: { blocks: [] } }, contracts: any = { fields: {} }) => createAbsProjection(workspace, {
    document: workspace, contracts, generation: 'base', baselineRef: 'base', scope: { projectKey: 'p', pageId: 'main' }, savedAbiHash: null,
  });
  const reject = async (base: Awaited<ReturnType<typeof project>>, text: string, code: string, extra = {}) => {
    const before = absJson(base);
    await expectAsync(reconcileAbsDraft(base, text, { ...options, ...extra })).toBeRejectedWith(jasmine.objectContaining({ code }));
    expect(absJson(base)).toBe(before);
  };
  it('requires both attested generator effect and trusted declaration/owner shapes', () => {
    const snapshot: any = { assertCurrent() {}, variableDeclarations: { get: type => type === 'declare' ? effect : undefined } };
    expect(captureAbsVariableDeclarations(snapshot, type => shapes.get(type))('declare')).toEqual(effect);
    expect(captureAbsVariableDeclarations({ ...snapshot, variableDeclarations: undefined }, type => shapes.get(type))('declare')).toBeUndefined();
    expect(captureAbsVariableDeclarations(snapshot, () => undefined)('declare')).toBeUndefined();
    expect(captureAbsVariableDeclarations(snapshot, type => type === 'declare' ? { ...shapes.get(type)!, fields: {} } : shapes.get(type))('declare')).toBeUndefined();
  });
  it('supports new Chinese identifiers and direct variable references without changing the ABS syntax', async () => {
    const base = await project(), before = absJson(base);
    const text = source.replaceAll('counter', '当前温度');
    const result = await reconcileAbsDraft(base, text, options);
    expect(result.workspace['variables']).toEqual([jasmine.objectContaining({ name: '当前温度', type: '' })]);
    expect(absJson(base)).toBe(before);
  });
  it('rejects new language keywords and invalid identifiers without creating models', async () => {
    for (const name of ['while', 'class', 'nullptr', '2counter', 'counter-name', 'counter name', 'temperature🔥']) {
      await reject(await project(), source.split('\n    assign')[0].replaceAll('counter', name), 'ABS_DECLARATION_INVALID');
    }
  });
  it('prepares stable empty-type models before forward references, without mutating the baseline', async () => {
    const base = await project(), before = absJson(base);
    const text = '# ABS Schema: 2\nglobal()\n    assign($counter, $counter)\n    declare("counter", int, number(7))';
    const first = await reconcileAbsDraft(base, text, options), second = await reconcileAbsDraft(base, text, options);
    const models = first.workspace['variables'] as any[];
    expect(models.length).toBe(1); expect(models[0].name).toBe('counter'); expect(models[0].type).toBe('');
    expect(second.workspace['variables']).toEqual(models);
    const assign = first.workspace.blocks.blocks[0].inputs!['BODY'].block!;
    expect(assign.fields!['VAR']).toEqual({ id: models[0].id });
    expect(assign.inputs!['VALUE'].block!.fields!['VAR']).toEqual({ id: models[0].id });
    expect(absJson(base)).toBe(before);
  });
  it('keeps declaration/getter/model identities after canonical export and a second edit', async () => {
    const draft = await reconcileAbsDraft(await project(), source, options);
    const base = await project(draft.workspace, draft.contracts);
    const changed = await reconcileAbsDraft(base, base.abs.replace('number(7)', 'number(9)'), options);
    expect(changed.workspace['variables']).toEqual(draft.workspace['variables']);
    expect(changed.added).toEqual([]); expect(changed.removed).toEqual([]);
    expect(changed.retained.length).toBe(5);
  });
  it('refreshes a full variable field state after a tracked rename without dropping other members', async () => {
    const draft = await reconcileAbsDraft(await project(), source, options);
    const assign = draft.workspace.blocks.blocks[0].inputs!['BODY'].block!.next!.block;
    const getter = assign.inputs!['VALUE'].block!;
    const compact = assign.fields!['VAR'] as { id: string };
    const full = { ...compact, name: 'counter', type: '', opaque: { keep: true } };
    assign.fields!['VAR'] = full;
    const base = await project(draft.workspace, draft.contracts), before = absJson(base);
    const name = 'counterValue';
    const edits = [...splitAbsState(base.abs).program.matchAll(/\bcounter\b/g)]
      .map(match => ({ start: match.index!, end: match.index! + match[0].length, text: name }));
    expect(edits.length).toBe(3);
    const candidate = edits.reduceRight((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), base.abs);
    const renamed = await reconcileAbsDraft(base, candidate, { ...options, sourceEdits: [edits] });
    const blocks = indexAbsAbi(renamed.workspace);
    expect(renamed.workspace['variables']).toEqual([{ id: full.id, name, type: '' }]);
    expect(blocks.get(assign.id)?.fields?.['VAR']).toEqual({ ...full, name });
    expect(blocks.get(getter.id)?.fields?.['VAR']).toEqual(compact);
    expect(renamed.added).toEqual([]); expect(renamed.removed).toEqual([]);
    expect(absJson(base)).toBe(before);

    const actual = structuredClone(renamed.workspace);
    indexAbsAbi(actual).get(assign.id)!.fields!['VAR'] = { ...compact, opaque: full.opaque };
    expect(() => assertAbsReadback(renamed.workspace, actual, {
      fieldDefinition: (_type, field, id) => renamed.contracts.fields[id]?.[field],
    })).not.toThrow();
  });
  it('deduplicates an agreeing explicit transition intent and refuses a different native type', async () => {
    const base = await project(), requestId = 'declaration-request-0001';
    const result = await reconcileAbsDraft(base, source, { ...options, variableCreation: { requestId, variables: [{ name: 'counter' }] } });
    expect(result.workspace['variables']).toEqual([{ name: 'counter', type: '', id: `abs-variable:${requestId}:0` }]);
    await reject(base, source, 'ABS_DECLARATION_MODEL_CONFLICT', { variableCreation: { requestId, variables: [{ name: 'counter', type: 'int' }] } });
  });
  it('preserves an existing unambiguous model including opaque data', async () => {
    const workspace = { blocks: { blocks: [] }, variables: [{ id: 'model', name: 'counter', type: '', opaque: true }] };
    const result = await reconcileAbsDraft(await project(workspace), source, options);
    expect(result.workspace['variables']).toEqual(workspace.variables);
  });
  for (const reverse of [false, true]) it('reuses an existing ordinary identity beside a same-name function: ' + reverse, async () => {
    const variables = [{ id: 'function', name: 'counter', type: 'FUNC', sharedPage: 'other' },
      { id: 'ordinary', name: 'counter', type: '', opaque: true }];
    if (reverse) variables.reverse();
    const workspace = { blocks: { blocks: [] }, variables };
    const declared = await reconcileAbsDraft(await project(workspace), source.split('\n    assign')[0], options);
    expect(declared.workspace['variables']).toEqual(variables);
    const base = await project(declared.workspace, declared.contracts);
    const changed = await reconcileAbsDraft(base, base.abs.replace('number(7)', 'number(9)'), options);
    expect(changed.workspace['variables']).toEqual(variables);
    expect(changed.added).toEqual([]); expect(changed.removed).toEqual([]);
  });
  it('preserves an existing special declaration name during an unrelated value edit', async () => {
    const draft = await reconcileAbsDraft(await project(), source.split('\n    assign')[0], options);
    draft.workspace.blocks.blocks[0].inputs!['BODY'].block!.fields!['VAR'] = '已有变量';
    (draft.workspace['variables'] as any[])[0].name = '已有变量';
    const base = await project(draft.workspace, draft.contracts);
    const changed = await reconcileAbsDraft(base, base.abs.replace('number(7)', 'number(9)'), options);
    expect(changed.workspace['variables']).toEqual(draft.workspace['variables']);
    expect(changed.added).toEqual([]);
  });
  it('rejects duplicates, case/type ambiguity, implicit renames and missing retained models', async () => {
    await reject(await project(), source + '\n    declare("counter", int, number(8))', 'ABS_DECLARATION_DUPLICATE');
    for (const models of [[{ name: 'Counter', type: '', id: 'one' }], [{ name: 'counter', type: 'Number', id: 'one' }],
      [{ name: 'counter', type: '', id: 'one' }, { name: 'Counter', type: '', id: 'two' }]]) {
      await reject(await project({ blocks: { blocks: [] }, variables: models }), source, 'ABS_DECLARATION_MODEL_CONFLICT');
    }
    const draft = await reconcileAbsDraft(await project(), source, options), base = await project(draft.workspace, draft.contracts);
    await reject(base, base.abs.replace('"counter"', '"renamed"'), 'ABS_DECLARATION_RENAME_REQUIRES_HOST');
    const onlyDeclaration = await reconcileAbsDraft(await project(), source.split('\n    assign')[0], options);
    delete onlyDeclaration.workspace['variables'];
    const lost = await project(onlyDeclaration.workspace, onlyDeclaration.contracts);
    await reject(lost, lost.abs.replace('number(7)', 'number(9)'), 'ABS_DECLARATION_MODEL_MISSING');
  });
  it('rejects undeclared typos, unproved scopes, missing/text-reference names and reference-only model creation', async () => {
    const base = await project();
    await reject(base, source.replace('assign($counter', 'assign($counetr'), 'ABS_SYMBOL_MISSING');
    await reject(base, '# ABS Schema: 2\ndeclare("counter", int, number(7))', 'ABS_DECLARATION_SCOPE_UNSUPPORTED');
    await reject(base, source.replace('"counter"', '$counter'), 'ABS_DECLARATION_INVALID');
    await reject(base, '# ABS Schema: 2\nglobal()\n    declare(TYPE=int)', 'ABS_DECLARATION_INVALID');
    await reject(base, '# ABS Schema: 2\nglobal()\n    assign($counter, number(7))', 'ABS_SYMBOL_MISSING');
  });
});
