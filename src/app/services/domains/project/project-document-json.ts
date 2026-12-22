import { ProjectDataError } from './project-data/project-data.types';
import { isPlainProjectJsonObject } from './project-json-object';

const MAX_DOCUMENT_DEPTH = 32_768;
const MAX_DOCUMENT_NODES = 2_000_000;

/** Stack-safe detached copies, without encoding and parsing a megabyte-sized
 * Blockly graph on every preview/snapshot. Strict copies retain canonical JSON
 * validation; legacy editor state retains JSON.stringify's normalization rules. */
export function cloneProjectJson<T>(value: T): T { return copyDocument(value, true); }
export function cloneBlocklyJson<T>(value: T, validate?: (member: unknown) => void): T { return copyDocument(value, false, validate); }

// Canonical copies visit properties lexically. The writer emits array indices
// first, as JSON.stringify would after those insertions into a plain object.
function arrayIndex(key: string): number {
  if (!key.length || key.length > 10 || key.charCodeAt(0) < 48 || key.charCodeAt(0) > 57) return -1;
  const index = Number(key) >>> 0;
  return index < 0xffffffff && String(index) === key ? index : -1;
}

function canonicalKeyOrder(a: string, b: string): number {
  const ai = arrayIndex(a), bi = arrayIndex(b);
  if (ai >= 0) return bi >= 0 ? ai - bi : -1;
  return bi >= 0 ? 1 : a < b ? -1 : a > b ? 1 : 0;
}

// Most Blockly records have only a few keys, frequently already in order.
// Sort just the local key list, without probing values or enumerating twice.
function orderKeys(keys: string[], indicesFirst: boolean): void {
  if (keys.length > 12) {
    keys.sort(indicesFirst ? canonicalKeyOrder : undefined);
    return;
  }
  for (let i = 1; i < keys.length; i++) {
    const key = keys[i];
    let j = i;
    while (j && (indicesFirst ? canonicalKeyOrder(keys[j - 1], key) > 0 : keys[j - 1] > key)) {
      keys[j] = keys[j - 1];
      j--;
    }
    if (j !== i) keys[j] = key;
  }
}

// Shallow documents already have the active path in the traversal stack.
// Switch once to indexed membership for long chains, retaining every ancestor.
function trackAncestors(stack: { source: object }[]) {
  let deep: Set<object> | undefined;
  return {
    has(value: object) {
      if (!deep && stack.length < 16) {
        for (let i = stack.length - 1; i >= 0; i--) if (stack[i].source === value) return true;
        return false;
      }
      deep ??= new Set(stack.map(frame => frame.source));
      return deep.has(value);
    },
    add(value: object) { deep?.add(value); },
    delete(value: object) { deep?.delete(value); },
  };
}

function copyDocument<T>(value: T, strict: boolean, validate?: (member: unknown) => void): T {
  type Frame = { source: any; target: any; keys: string[] | null; length: number; index: number; key: string };
  const stack: Frame[] = [], active = trackAncestors(stack);
  const omitted = Symbol('omitted');
  let nodes = 0;
  const reject = (message: string, key: string): never => {
    const location = ['$', ...stack.slice(1).map(frame => frame.key), key]
      .map((part, i) => i ? part.replace(/~/g, '~0').replace(/\//g, '~1') : part).join('/');
    throw new ProjectDataError('corrupt', `${message} at ${location}.`);
  };
  const visit = (source: any, key: string): any => {
    if (++nodes > MAX_DOCUMENT_NODES || stack.length > MAX_DOCUMENT_DEPTH) {
      throw new ProjectDataError('too-large', 'Project document JSON exceeds its complexity limit.', {
        maxNodes: MAX_DOCUMENT_NODES, maxDepth: MAX_DOCUMENT_DEPTH,
      });
    }
    const kind = typeof source;
    if (!strict && source !== null && (kind === 'object' || kind === 'function' || kind === 'bigint')
      && typeof source.toJSON === 'function') source = source.toJSON(key);
    validate?.(source);
    if (!strict && typeof source === 'object' && (source instanceof Number || source instanceof String || source instanceof Boolean)) source = source.valueOf();
    if (source === null || typeof source === 'string' || typeof source === 'boolean') return source;
    if (typeof source === 'number') {
      if (!Number.isFinite(source)) { if (strict) reject('Non-finite JSON number', key); return null; }
      return source === 0 ? 0 : source;
    }
    if (typeof source !== 'object') {
      if (!strict && ['undefined', 'function', 'symbol'].includes(typeof source)) return omitted;
      return reject('Unsupported JSON value', key);
    }
    if (active.has(source)) reject('Circular JSON object', key);
    const array = Array.isArray(source);
    if (strict && !array && !isPlainProjectJsonObject(source)) reject('Unsupported JSON object', key);
    const keys = array ? null : Object.keys(source);
    if (strict && keys && keys.length > 1) orderKeys(keys, false);
    const length = array ? source.length : keys!.length;
    if (length > MAX_DOCUMENT_NODES - nodes) throw new ProjectDataError('too-large', 'Project document JSON exceeds the node limit.');
    const target = array ? new Array(length) : {};
    if (length === 0) return target;
    active.add(source); stack.push({source, target, keys, length, index: 0, key});
    return target;
  };
  const result = visit(value, '');
  if (result === omitted) reject('Unsupported JSON value', '');
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.index === frame.length) { active.delete(frame.source); stack.pop(); continue; }
    const key = frame.keys?.[frame.index] ?? String(frame.index); frame.index++;
    const child = !frame.keys && !(key in frame.source) ? null : visit(frame.source[key], key);
    if (child === omitted && frame.keys) continue;
    // Define rather than assign: __proto__ is JSON data, never a prototype setter.
    const copied = child === omitted ? null : child;
    if (key === '__proto__') Object.defineProperty(frame.target, key, {value: copied, enumerable: true, writable: true, configurable: true});
    else frame.target[key] = copied;
  }
  return result;
}

/** Canonical snapshots of Blockly documents, whose next/block links add two
 * levels per statement. Keep the external canonical-json-v1 payload codec's
 * 512-level contract separate. This writer never recurses or calls toJSON.
 * Output ordering matches canonicalJsonStringify, including integer keys.
 */
export function canonicalProjectJsonStringify(value: unknown): string { return writeProjectJson(value, true, ''); }

/** Preserve captured ABI ordering/formatting without the native writer's stack limit. */
export function stringifyProjectJson(value: unknown, space: number | '\t' = 0): string {
  return writeProjectJson(value, false, space === '\t' ? space : ' '.repeat(Math.min(10, Math.max(0, Math.trunc(space)))));
}

function writeProjectJson(value: unknown, canonical: boolean, indent: string): string {
  type Frame = { source: any; keys: string[] | null; length: number; index: number; key: string };
  const stack: Frame[] = [], active = trackAncestors(stack);
  const parts: string[] = [], chunks: string[] = [];
  // Cache only property names in this observation. Unique block IDs in large
  // dictionaries must not retain a second unbounded copy of their encoding.
  const encodedKeys = new Map<string, string>();
  let nodes = 0;
  const reject = (message: string, key: string): never => {
    const pointer = ['$', ...stack.slice(1).map(frame => frame.key), key]
      .map((part, i) => i ? part.replace(/~/g, '~0').replace(/\//g, '~1') : part).join('/');
    throw new ProjectDataError('corrupt', `${message} at ${pointer}.`);
  };
  const visit = (current: unknown, key: string) => {
    if (++nodes > MAX_DOCUMENT_NODES || stack.length > MAX_DOCUMENT_DEPTH) {
      throw new ProjectDataError('too-large', 'Project document JSON exceeds its complexity limit.', {
        maxNodes: MAX_DOCUMENT_NODES, maxDepth: MAX_DOCUMENT_DEPTH,
      });
    }
    if (current === null || typeof current === 'string' || typeof current === 'boolean' || typeof current === 'number') {
      if (typeof current === 'number' && !Number.isFinite(current)) reject('Non-finite JSON number', key);
      parts.push(typeof current === 'string' ? JSON.stringify(current) : String(current)); return;
    }
    if (!current || typeof current !== 'object') reject('Unsupported JSON value', key);
    const object = current as object;
    if (active.has(object)) reject('Circular JSON object', key);
    const array = Array.isArray(object);
    if (!array && !isPlainProjectJsonObject(object)) reject('Unsupported JSON object', key);
    const keys = array ? null : Object.keys(object);
    if (canonical && keys && keys.length > 1) orderKeys(keys, true);
    const length = array ? (object as unknown[]).length : keys!.length;
    if (length > MAX_DOCUMENT_NODES - nodes) throw new ProjectDataError('too-large', 'Project document JSON exceeds the node limit.');
    if (length === 0) { parts.push(array ? '[]' : '{}'); return; }
    active.add(object); parts.push(array ? '[' : '{');
    stack.push({source: object, keys, length, index: 0, key});
  };
  visit(value, '');
  while (stack.length) {
    // Bound the number of tiny tokens retained for a compact snapshot. Keep
    // deep indentation lazy until validation has succeeded.
    if (!indent && parts.length >= 1024) { chunks.push(parts.join('')); parts.length = 0; }
    const frame = stack[stack.length - 1];
    if (frame.index === frame.length) {
      if (indent && frame.length) parts.push('\n', indent.repeat(stack.length - 1));
      parts.push(frame.keys ? '}' : ']'); active.delete(frame.source); stack.pop(); continue;
    }
    if (frame.index) parts.push(',');
    if (indent) parts.push('\n', indent.repeat(stack.length));
    const key = frame.keys?.[frame.index] ?? String(frame.index);
    frame.index++;
    if (frame.keys) {
      let encoded = encodedKeys.get(key);
      if (encoded === undefined) {
        encoded = JSON.stringify(key) + (indent ? ': ' : ':');
        if (encodedKeys.size < 512) encodedKeys.set(key, encoded);
      }
      parts.push(encoded);
    }
    // Preserve the existing codec's JSON representation of sparse arrays.
    if (!frame.keys && !(key in frame.source)) {parts.push('null'); continue;}
    visit(frame.source[key], key);
  }
  if (!chunks.length) return parts.join('');
  chunks.push(parts.join(''));
  return chunks.join('');
}
