import { canonicalProjectJsonStringify, cloneBlocklyJson, cloneProjectJson, stringifyProjectJson } from './project-document-json';
import { canonicalJsonStringify, createDefaultProjectDataCodecRegistry } from './project-data/project-data-codec.registry';

describe('deep Blockly document canonical snapshots', () => {
  it('preserves existing canonical bytes for object keys, arrays, primitives and null-prototype dictionaries', () => {
    const shared = {b: 2, a: -0};
    for (const value of [null, '字符😀', [true, 12.3, shared], {z: shared, a: shared},
      JSON.parse('{"10":1,"2":2,"01":3,"4294967295":4,"__proto__":{"ok":true},"a/b~":0}'),
      Object.assign(Object.create(null), {z: 2, a: 1}), new Array(4)]) {
      expect(canonicalProjectJsonStringify(value)).toBe(canonicalJsonStringify(value));
      expect(cloneProjectJson(value)).toEqual(JSON.parse(canonicalProjectJsonStringify(value)));
    }
  });
  it('serializes 12000 next-connected blocks iteratively while retaining the resource codec depth limit', async () => {
    let block: any = {type: 'text', id: 'tail'};
    for (let index = 0; index < 12000; index++) block = {type: 'statement', id: `b${index}`, next: {block}};
    const document = {pages: [{content: {blocks: {blocks: [block]}}}]};
    const text = canonicalProjectJsonStringify(document);
    expect(text.match(/"type":/g)!.length).toBe(12001);
    expect(text).toContain('"id":"tail"');
    const clone = cloneProjectJson(document);
    expect(clone).not.toBe(document);
    expect(canonicalProjectJsonStringify(clone)).toBe(text);
    expect(() => canonicalJsonStringify(document)).toThrow();
    await expectAsync(createDefaultProjectDataCodecRegistry().get('canonical-json-v1').encode(document)).toBeRejected();
  });
  it('rejects cycles, unsupported values and excess depth without losing the cycle location', () => {
    const cycle: any = {}; cycle['loop/~'] = cycle;
    expect(() => canonicalProjectJsonStringify(cycle)).toThrowError(/\$\/loop~1~0/);
    expect(() => cloneProjectJson(cycle)).toThrowError(/\$\/loop~1~0/);
    for (const value of [undefined, {x: undefined}, [NaN], Infinity, new Date(), {x: 1n}, {x: () => 1}]) {
      expect(() => canonicalProjectJsonStringify(value)).toThrow();
      expect(() => cloneProjectJson(value)).toThrow();
    }
    let deep: any = 0; for (let i = 0; i < 32770; i++) deep = [deep];
    expect(() => canonicalProjectJsonStringify(deep)).toThrowError(/complexity limit/);
    expect(() => cloneProjectJson(deep)).toThrowError(/complexity limit/);
  });
  it('retains legacy JSON state normalization, detachment and prototype-key data', () => {
    const shared = {value: 7};
    const value = {a: shared, b: shared, absent: undefined, callback: () => 1,
      numbers: [-0, NaN, Infinity], sparse: new Array(3), date: new Date(0),
      boxed: new Number(2), custom: {toJSON: () => ({converted: true})},
      data: JSON.parse('{"__proto__":{"polluted":true}}')};
    const clone = cloneBlocklyJson(value);
    expect(JSON.stringify(clone)).toBe(JSON.stringify(value));
    expect(clone.a).not.toBe(value.a); expect(clone.a).not.toBe(clone.b);
    expect(Object.getPrototypeOf(clone.data)).toBe(Object.prototype);
    expect(Object.hasOwn(clone.data, '__proto__')).toBeTrue();
    expect(({} as any).polluted).toBeUndefined();
  });
  it('retains native ABI key order, escaping and indentation exactly', () => {
    const document = JSON.parse('{"z":[],"10":{},"2":[1,null,"中文\\n"],"a":{"__proto__":false,"a/b~":true}}');
    for (const space of [0, 1, 2, 4, 10, '\t'] as const)
      expect(stringifyProjectJson(document, space)).toBe(JSON.stringify(document, null, space));
  });
  it('writes deeply connected ABI in captured order without native stringify recursion', () => {
    let block: any = { id: 'tail', type: 'tail' };
    for (let i = 0; i < 6000; i++) block = { type: 'statement', id: String(i), next: { block } };
    const text = stringifyProjectJson(block);
    expect(text.startsWith('{"type":"statement"')).toBeTrue();
    expect(text.match(/"type":/g)!.length).toBe(6001);
  });

  it('keeps index order, escaped keys and native spacing across large dictionaries and output chunks', () => {
    const data: Record<string, unknown> = Object.create(null);
    for (let i = 700; i > 0; i--) data['key"\n' + i] = { b: -0, a: [i, true, {}, [], null, '中文😀'] };
    for (const key of ['2', '10', '00', '01', '-0', '1e2', '4294967294', '4294967295', '4294967296', '__proto__']) {
      data[key] = key;
    }
    expect(canonicalProjectJsonStringify(data)).toBe(canonicalJsonStringify(data));
    expect(JSON.stringify(cloneProjectJson(data))).toBe(canonicalJsonStringify(data));
    expect(stringifyProjectJson(data)).toBe(JSON.stringify(data));
    expect(stringifyProjectJson(data, 2)).toBe(JSON.stringify(data, null, 2));
  });

  it('visits a proxy once per occurrence and preserves the distinct property read orders', () => {
    const trace: string[] = [];
    const source = new Proxy({ z: 0, '2': 2, '10': 10, a: 1 }, {
      ownKeys() { trace.push('keys'); return ['z', '2', '10', 'a']; },
      get(target, key) { trace.push(String(key)); return Reflect.get(target, key); },
    });
    expect(canonicalProjectJsonStringify(source)).toBe('{"2":2,"10":10,"a":1,"z":0}');
    expect(trace.splice(0)).toEqual(['keys', '2', '10', 'a', 'z']);
    cloneProjectJson(source);
    expect(trace.splice(0)).toEqual(['keys', '10', '2', 'a', 'z']);
    expect(stringifyProjectJson(source)).toBe('{"z":0,"2":2,"10":10,"a":1}');
    expect(trace.splice(0)).toEqual(['keys', 'z', '2', '10', 'a']);
    const clone = cloneBlocklyJson([source, source]);
    expect(clone[0]).not.toBe(clone[1]);
    expect(trace).toEqual([...Array(2)].flatMap(() => ['toJSON', 'keys', 'z', '2', '10', 'a']));
    source.a = 4;
    expect(canonicalProjectJsonStringify(source)).toContain('"a":4');
  });

  it('checks each ancestor of a long chain and forgets completed siblings', () => {
    for (const depth of [3, 15, 16, 17, 100]) {
      const root: any = {}, shared = { n: 1 };
      let node = root;
      for (let i = 0; i < depth; i++) node = node.n = {};
      node['cycle~/'] = root;
      for (const visit of [cloneProjectJson, cloneBlocklyJson, canonicalProjectJsonStringify, stringifyProjectJson]) {
        expect(() => visit(root)).toThrowError(/Circular JSON object.*cycle~0~1/);
      }
      node['cycle~/'] = shared;
      root.z = shared;
      expect(canonicalProjectJsonStringify(root)).toBe(canonicalJsonStringify(root));
      const result = cloneProjectJson(root);
      let tail = result;
      for (let i = 0; i < depth; i++) tail = tail.n;
      expect(tail['cycle~/']).not.toBe(result.z);
    }
  });

  it('rejects excess array length before any element probes and checks even empty containers', () => {
    const large = new Proxy([], {
      get(target, key) { return key === 'length' ? 2_000_000 : Reflect.get(target, key); },
      has() { throw Error('unexpected element probe'); },
    });
    const empty = Object.create({ inherited: true });
    for (const visit of [cloneProjectJson, canonicalProjectJsonStringify, stringifyProjectJson]) {
      expect(() => visit(large)).toThrowError(/node limit/);
      expect(() => visit({ bad: empty })).toThrowError(/Unsupported JSON object at \$\/bad/);
    }
    const seen: unknown[] = [];
    const data = [{}, [], undefined];
    expect(cloneBlocklyJson(data, value => seen.push(value))).toEqual([{}, [], null]);
    expect(seen).toEqual([data, {}, [], undefined]);
  });

  it('accepts ordinary dictionaries from an iframe while refusing fabricated prototypes', () => {
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    try {
      const other = iframe.contentWindow as any;
      const data = other.JSON.parse('{"z":[],"a":{"b":1}}');
      expect(canonicalProjectJsonStringify(data)).toBe('{"a":{"b":1},"z":[]}');
      expect(cloneProjectJson(data)).toEqual({a: {b: 1}, z: []});
      const fake = Object.create(Object.create(null, {constructor: {value: other.Object}}));
      expect(() => cloneProjectJson(fake)).toThrowError(/Unsupported JSON object/);
      expect(() => canonicalProjectJsonStringify(fake)).toThrowError(/Unsupported JSON object/);
    } finally { iframe.remove(); }
  });
});
