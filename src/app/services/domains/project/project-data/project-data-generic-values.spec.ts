import { externalizeGenericProjectDataValues, materializeGenericProjectDataValues, materializePreparedProjectDataPayload } from './project-data-generic-values';
import { assertNoOversizedInlineValues, findOversizedInlineValues } from './project-data-policy';
import { AilyDataRef, createAilyProjectDataValue } from './project-data.types';
import { canonicalJsonStringify } from './project-data-codec.registry';
import * as Blockly from 'blockly';
import { ProjectDataStore } from './project-data-store';
import { cloneProjectDataJson, collectProjectBlockLocations, collectProjectBlocks, collectProjectDataPayloads } from './project-data-payloads';

describe('generic Project Data payload boundaries', () => {
  it('keeps block order, escaped paths and shadow ownership independent of payload collection', () => {
    const shadow = { id: 'fallback', next: { block: { id: 'nested' } } };
    const root = { id: 'root', fields: { 'a/~': 1 }, inputs: { 'A~/': { shadow, block: { id: 'real' } } },
      next: { block: { id: 'next' } } };
    const document = { pages: [{ content: { blocks: { blocks: [root] } } }],
      sharedModel: { procedureBlocks: [{ id: 'shared' }] } };
    const path = '/pages/0/content/blocks/blocks/0', slot = path + '/inputs/A~0~1';
    const locations = collectProjectBlockLocations(document);
    expect(locations.map(({ state, jsonPointer, hiddenOwner }) => [state['id'], jsonPointer, hiddenOwner])).toEqual([
      ['root', path, undefined], ['real', slot + '/block', undefined], ['fallback', slot + '/shadow', slot],
      ['nested', slot + '/shadow/next/block', slot], ['next', path + '/next/block', undefined],
      ['shared', '/sharedModel/procedureBlocks/0', undefined],
    ]);
    expect(collectProjectBlocks(document)).toEqual(locations.map(({ state, jsonPointer }) => ({ state, jsonPointer })));
    expect(collectProjectDataPayloads(document).map(item => item.jsonPointer)).toEqual([path + '/fields/a~1~0']);
    root.next.block = { id: 'edited' };
    expect(collectProjectBlocks(document)[4].state['id']).toBe('edited');
  });

  it('checks cycles and shared field maps, connections and variable models on every traversal', () => {
    const shared = {};
    const cyclic: any = { type: 'statement' };
    cyclic.next = { block: cyclic };
    for (const collect of [collectProjectBlocks, collectProjectBlockLocations, collectProjectDataPayloads]) {
      for (const document of [cyclic, { blocks: { blocks: [{ fields: shared }, { fields: shared }] } },
        { type: 'statement', inputs: { A: shared, B: shared } }, { variables: [shared, shared] }]) {
        expect(() => collect(document)).toThrowError(/cycle or shared object/);
      }
    }
  });

  it('copies project payloads through long statement chains without changing JSON semantics', () => {
    let block: any = { type: 'text', fields: { TEXT: '界' }, data: [undefined, Infinity] };
    for (let index = 0; index < 3000; index++) block = { type: 'text', next: { block } };
    const copy = cloneProjectDataJson({ blocks: { blocks: [block] } });
    let copied = copy.blocks.blocks[0];
    for (let index = 0; index < 3000; index++) {
      expect(copied).not.toBe(block);
      copied = copied.next.block;
      block = block.next.block;
    }
    expect(copied).not.toBe(block);
    expect(copied.data).toEqual([null, null]);
    expect(copied.fields).toEqual({ TEXT: '界' });
  });
  it('preserves canonical bytes, repeated references, sparse arrays and numeric key ordering', () => {
    const shared = { z: '界😀', a: -0 };
    const value = { z: [shared, shared], a: { 10: true, 2: false }, b: new Array(2) };
    expect(canonicalJsonStringify(value)).toBe('{"a":{"2":false,"10":true},"b":[null,null],"z":[{"a":0,"z":"界😀"},{"a":0,"z":"界😀"}]}');
  });
  it('retains precise escaped paths for invalid values and cycles with lazy error locations', () => {
    for (const value of [undefined, Symbol('x'), BigInt(1), () => {}]) {
      expect(() => canonicalJsonStringify({ valid: 1, 'a/~': [value] })).toThrowError(/Unsupported JSON member at \$\/a~1~0\/0\./);
    }
    expect(() => canonicalJsonStringify({ x: [Infinity] })).toThrowError(/Non-finite JSON number at \$\/x\/0\./);
    const cyclic: any = { ok: { x: 1 } }; cyclic['a/~'] = cyclic;
    expect(() => canonicalJsonStringify(cyclic)).toThrowError(/Circular JSON object at \$\/a~1~0\./);
    let deep: unknown = 0;
    for (let i = 0; i < 513; i++) deep = [deep];
    expect(() => canonicalJsonStringify(deep)).toThrowError(/Canonical JSON exceeds the depth limit/);
  });
  it('canonicalizes null-prototype serializer dictionaries without accepting class instances', () => {
    const data = Object.assign(Object.create(null), JSON.parse('{"z":1,"__proto__":{"safe":true}}'));
    expect(canonicalJsonStringify(data)).toBe('{"__proto__":{"safe":true},"z":1}');
    for (const value of [new Date(), new Map(), new (class Payload { value = 1; })()]) {
      expect(() => canonicalJsonStringify(value)).toThrow();
    }
  });
  it('canonicalizes long Blockly next-block chains within the bounded depth', () => {
    let block: Record<string, unknown> = { type: 'text' };
    for (let index = 0; index < 190; index++) {
      block = { type: 'text', next: { block } };
    }
    const document = { pages: [{ content: { blocks: { blocks: [block] } } }] };
    const canonical = canonicalJsonStringify(document);
    expect(JSON.parse(canonical).pages[0].content.blocks.blocks[0].type).toBe('text');
  });
  let values: Map<string, unknown>;
  let put: jasmine.Spy;
  const read = (ref: AilyDataRef) => values.get(ref.$ailyData.id);
  const reader = { resolve: async <T>(ref: AilyDataRef) => read(ref) as T };
  beforeEach(() => {
    values = new Map();
    put = jasmine.createSpy('put').and.callFake(async ({ value, codec }) => {
      const id = `sha256:${String(values.size + 1).padStart(64, '0')}` as const;
      values.set(id, value);
      return { $ailyData: { schemaVersion: 1, id, codec, logicalType: codec === 'utf8-v1' ? 'text' : 'json',
        storage: 'raw-v1', rawLength: 40000, storedLength: 40000 } } satisfies AilyDataRef;
    });
  });
  const workspace = (state: object) => ({ blocks: { blocks: [{ type: 'unknown_library_block', id: 'a', ...state }] } });

  it('round trips fields, extraState, data, icons and fallback shadows without library changes', async () => {
    const large = '😀'.repeat(10000);
    const document = workspace({ fields: { X: large }, extraState: [large], data: large,
      icons: { comment: { text: large } }, inputs: { X: { shadow: { type: 'custom_shadow', id: 's', fields: { X: large } } } } });
    expect(findOversizedInlineValues(document).length).toBe(5);
    const prepared = await externalizeGenericProjectDataValues(document, { put });
    expect(prepared.externalized.length).toBe(5);
    expect(() => assertNoOversizedInlineValues(prepared.document)).not.toThrow();
    expect(await materializeGenericProjectDataValues(prepared.document, reader)).toEqual(document);
    expect(document.blocks.blocks[0]['data']).toBe(large);
    expect(prepared.document.blocks.blocks[0].id).toBe('a');
  });

  it('keeps existing refs discoverable while externalizing their oversized siblings', async () => {
    const ref = await put({ codec: 'utf8-v1', value: 'existing' });
    const document = workspace({ fields: { MIXED: { ref, data: 'x'.repeat(40000), nested: [ref, 'y'.repeat(40000)] } } });
    expect(findOversizedInlineValues(document).length).toBe(2);
    const prepared = await externalizeGenericProjectDataValues(document, { put });
    expect(prepared.externalized.map(entry => entry.jsonPointer)).toEqual([
      '/blocks/blocks/0/fields/MIXED/data', '/blocks/blocks/0/fields/MIXED/nested/1',
    ]);
    expect(() => assertNoOversizedInlineValues(prepared.document)).not.toThrow();
    expect(await materializeGenericProjectDataValues(prepared.document, reader)).toEqual(document);
    const count = put.calls.count();
    expect((await externalizeGenericProjectDataValues(prepared.document, { put })).document).toEqual(prepared.document);
    expect(put.calls.count()).toBe(count);
  });

  it('uses UTF-8 bytes and only externalizes above the threshold', async () => {
    const prepared = await externalizeGenericProjectDataValues(workspace({ fields: { A: 'x'.repeat(32768), B: '界'.repeat(11000) } }), { put });
    expect(prepared.externalized.length).toBe(1);
    expect(prepared.externalized[0].fieldName).toBe('B');
    expect(prepared.externalized[0].canonicalLength).toBe(33000);
  });

  it('keeps simple records independent, validates reserved keys and still resolves nested resources in order', async () => {
    const first = await put({ codec: 'utf8-v1', value: 'A' }), last = await put({ codec: 'utf8-v1', value: 'B' });
    const fields = { A: createAilyProjectDataValue(first), VAR: { id: 'a' }, TEXT: 'inline', NUM: 42,
      ARRAY: [null, 0, 'inline'], B: { nested: [createAilyProjectDataValue(last)] } };
    const seen: string[] = [];
    const result: any = await materializeGenericProjectDataValues(workspace({ fields }), {
      resolve: async <T>(ref: AilyDataRef) => { seen.push(ref.$ailyData.id); return read(ref) as T; },
    });
    const loaded = result.blocks.blocks[0].fields;
    expect(seen).toEqual([first.$ailyData.id, last.$ailyData.id]);
    expect(loaded).toEqual({ ...fields, A: 'A', B: { nested: ['B'] } });
    expect(loaded.VAR).not.toBe(fields.VAR);
    expect(loaded.ARRAY).not.toBe(fields.ARRAY);
    for (const invalid of [{ $ailyData: false }, { $ailyProjectDataValue: 'broken' }]) {
      const document = workspace({ fields: { X: invalid } });
      await expectAsync(materializeGenericProjectDataValues(document, reader))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'invalid-ref' }));
      await expectAsync(externalizeGenericProjectDataValues(document, { put }))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'invalid-ref' }));
    }
  });

  it('externalizes opaque workspace serializers even with no blocks, not duck-typed fields within them', async () => {
    const document = { 'custom/serializer~1': { type: 'not_a_block', id: 'opaque', fields: { TEXT: '界'.repeat(20000) } } };
    const prepared = await externalizeGenericProjectDataValues(document, { put });
    expect(prepared.externalized.map(entry => entry.jsonPointer)).toEqual(['/custom~1serializer~01']);
    expect(prepared.externalized[0].blockId).toBeUndefined();
    expect(prepared.externalized[0].codec).toBe('canonical-json-v1');
    expect(await materializeGenericProjectDataValues(prepared.document, reader)).toEqual(document);
  });

  it('handles inactive pages/shared block payloads while leaving page and document metadata alone', async () => {
    const large = 'x'.repeat(40000);
    const document = { schemaVersion: 3, metadata: { fields: { TITLE: large } },
      pages: [{ id: 'main', content: workspace({ fields: { TEXT: large } }) },
        { id: 'other', viewState: { fields: { TITLE: large } }, content: { models: [large] } }],
      sharedModel: { procedureBlocks: [{ type: 'definition', extraState: { params: [large] } }],
        variables: [{ id: 'variable', name: 'Name', type: '', extension: large }] } };
    const prepared = await externalizeGenericProjectDataValues(document, { put });
    expect(prepared.externalized.map(entry => entry.jsonPointer)).toEqual([
      '/pages/0/content/blocks/blocks/0/fields/TEXT', '/pages/1/content/models',
      '/sharedModel/procedureBlocks/0/extraState', '/sharedModel/variables/0/extension',
    ]);
    expect(prepared.document.metadata).toEqual(document.metadata);
    expect(prepared.document.sharedModel.variables[0].id).toBe('variable');
    expect(await materializeGenericProjectDataValues(prepared.document, reader)).toEqual(document);
    expect(findOversizedInlineValues(prepared.document)).toEqual([]);
  });

  it('never externalizes a large block graph or official variable identity table as a payload', async () => {
    const document = { variables: Array.from({ length: 2000 }, (_, i) => ({ id: `v${i}`, name: `Variable ${i}`, type: '' })),
      blocks: { blocks: Array.from({ length: 2000 }, (_, i) => ({ type: 'plain', id: `b${i}`, fields: { TEXT: 'small' } })) } };
    expect(JSON.stringify(document).length).toBeGreaterThan(32768);
    const prepared = await externalizeGenericProjectDataValues(document, { put });
    expect(prepared.document).toEqual(document);
    expect(put).not.toHaveBeenCalled();
  });

  it('keeps resource roots visible in mixed serializers and rejects malformed serializer envelopes', async () => {
    const existing = await put({ codec: 'utf8-v1', value: 'existing' });
    const document = { custom: { existing, nested: ['x'.repeat(40000)] } };
    const prepared = await externalizeGenericProjectDataValues(document, { put });
    expect(prepared.externalized.map(entry => entry.jsonPointer)).toEqual(['/custom/nested']);
    expect(ProjectDataStore.prototype.collectReferences(prepared.document).length).toBe(2);
    expect(await materializeGenericProjectDataValues(prepared.document, reader)).toEqual(document);
    await expectAsync(externalizeGenericProjectDataValues({ custom: { $ailyProjectDataValue: {} } }, { put })).toBeRejected();
    expect(() => assertNoOversizedInlineValues({ custom: { $ailyProjectDataValue: {} } })).toThrow();
  });

  it('restores real Blockly workspace serializers before native load for three rounds', async () => {
    const name = 'abs_test_project_data_serializer';
    const payload = { records: [{ id: 'model', fields: { TEXT: '😀'.repeat(10000) } }] };
    let state = JSON.parse(JSON.stringify(payload));
    const native = new Blockly.Workspace();
    Blockly.serialization.registry.register(name, {
      priority: 10, save: () => state, clear: () => { state = {}; }, load: value => { state = value; },
    });
    try {
      for (let round = 0; round < 3; round++) {
        const saved = Blockly.serialization.workspaces.save(native);
        const prepared = await externalizeGenericProjectDataValues(saved, { put });
        expect(prepared.externalized[0].jsonPointer).toBe(`/${name}`);
        const restored = await materializeGenericProjectDataValues(JSON.parse(JSON.stringify(prepared.document)), reader);
        Blockly.serialization.workspaces.load(restored, native);
        expect(state).toEqual(payload);
        expect(Blockly.serialization.workspaces.save(native)).toEqual(saved);
      }
    } finally { native.dispose(); Blockly.serialization.registry.unregister(name); }
  });

  it('handles standalone clipboard blocks and diagnoses cycles without interpreting payload contents as blocks', async () => {
    const block: any = { type: 'clipboard', fields: { TEXT: 'x'.repeat(40000) } };
    const prepared = await externalizeGenericProjectDataValues(block, { put });
    expect(prepared.externalized[0].jsonPointer).toBe('/fields/TEXT');
    block.next = { block };
    expect(() => assertNoOversizedInlineValues(block)).toThrow();
  });

  it('does not leak mutable prepared objects into field loadState', async () => {
    const ref = await put({ codec: 'canonical-json-v1', value: { frames: [1, 2] } });
    const restored = materializePreparedProjectDataPayload(createAilyProjectDataValue(ref), read) as any;
    restored.frames[0] = 999;
    expect(read(ref)).toEqual({ frames: [1, 2] });
  });

  it('preserves special object keys during nested materialization', async () => {
    const ref = await put({ codec: 'utf8-v1', value: 'large text' });
    const payload = JSON.parse(`{"__proto__":${JSON.stringify(createAilyProjectDataValue(ref))}}`);
    const restored = await materializeGenericProjectDataValues(workspace({ extraState: payload }), reader) as any;
    expect(Object.hasOwn(restored.blocks.blocks[0].extraState, '__proto__')).toBeTrue();
    expect(restored.blocks.blocks[0].extraState['__proto__']).toBe('large text');
  });

  it('rejects nested malformed envelopes before writing any enclosing resource', async () => {
    const document = workspace({ extraState: { bad: { $ailyProjectDataValue: {} }, text: 'x'.repeat(40000) } });
    await expectAsync(externalizeGenericProjectDataValues(document, { put })).toBeRejected();
    expect(put).not.toHaveBeenCalled();
    expect(() => assertNoOversizedInlineValues(document)).toThrow();
  });

  it('rejects missing values, invalid codec results and hidden resource roots', async () => {
    const text = await put({ codec: 'utf8-v1', value: 42 });
    await expectAsync(materializeGenericProjectDataValues(workspace({ data: createAilyProjectDataValue(text) }), reader)).toBeRejected();
    const nested = await put({ codec: 'canonical-json-v1', value: { ref: text } });
    expect(() => materializePreparedProjectDataPayload(createAilyProjectDataValue(nested), read)).toThrow();
    values.clear();
    await expectAsync(materializeGenericProjectDataValues(workspace({ data: createAilyProjectDataValue(text) }), reader)).toBeRejected();
  });
});
