/** Only the disputed values cross the tool boundary. A deleted property is
 * distinct from a stored null. A preview is never a replacement value. */
type ConflictValue =
  | { present: false }
  | { present: true; value: unknown }
  | { present: true; preview: string; truncated: true };
export type AbsConflictValues = Record<
  'base' | 'current' | 'target',
  ConflictValue
>;

const limit = 384;
const redacted = '[redacted]';
const omitted = '[omitted]';
const preview = (text: string): ConflictValue => ({
  present: true,
  preview: text.slice(0, limit),
  truncated: true,
});

export function sensitiveAbsKey(name: string): boolean {
  return /password|passwd|passphrase|pwd|secret|token|credential|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie|密钥|口令|密码|(?:^|[/_-])(?:auth|key|psk|pass)(?:$|[/_-])/i.test(
    name,
  );
}

function sensitiveText(text: string): boolean {
  return /(?:bearer\s+|-----BEGIN [^\n]*PRIVATE KEY|(?:password|token|key|secret|pwd|psk|authorization)\s*["']?\s*[:=]|:\/\/[^/\s]+:[^/\s]+@|\bsk-[\w-]{12,})/i.test(
    text.slice(0, limit + 64),
  );
}

// Validate size and depth before serialization. Short strings inside whole
// documents, opaque state or extension callbacks are not diagnostic sources.
function capture(value: unknown, hide: boolean): ConflictValue {
  if (value === undefined) return { present: false };
  if (hide) return preview(redacted);
  if (typeof value === 'string') {
    if (sensitiveText(value)) return preview(redacted);
    if (value.length > limit) return preview(value);
  }
  let remaining = 48;
  function small(item: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 4) return;
    if (item === null || typeof item === 'boolean') return item;
    if (typeof item === 'number')
      return Number.isFinite(item) ? item : undefined;
    if (typeof item === 'string')
      return item.length <= limit && !sensitiveText(item) ? item : undefined;
    if (typeof item !== 'object') return;
    const array = Array.isArray(item);
    if (
      array
        ? item.length > remaining
        : ![Object.prototype, null].includes(Object.getPrototypeOf(item))
    )
      return;
    const keys = Object.keys(item);
    if (keys.length > remaining || (array && keys.length !== item.length))
      return;
    const result = array ? [] : {};
    for (const [index, key] of keys.entries()) {
      if (
        (array && String(index) !== key) ||
        key.length > 96 ||
        sensitiveAbsKey(key) ||
        /^(pages|sharedModel|blocks|extraState|toJSON)$/.test(key)
      )
        return;
      const entry = Object.getOwnPropertyDescriptor(item, key);
      if (!entry || !('value' in entry)) return;
      const child = small(entry.value, depth + 1);
      if (child === undefined) return;
      Object.defineProperty(result, key, { value: child, enumerable: true });
    }
    return result;
  }
  const clean = small(value, 0);
  if (clean === undefined) return preview(omitted);
  const text = JSON.stringify(clean);
  return text.length > limit
    ? preview(omitted)
    : { present: true, value: JSON.parse(text) };
}

export function absConflictValues(
  base: unknown,
  current: unknown,
  target: unknown,
  hide = false,
): AbsConflictValues {
  return {
    base: capture(base, hide),
    current: capture(current, hide),
    target: capture(target, hide),
  };
}

/** Worker and library errors are untrusted. Rebuild the three alternatives
 * instead of copying their properties or serializing a third-party error. */
export function boundedConflictValues(
  input: unknown,
  field: string,
): AbsConflictValues | undefined {
  const own = (data: object, name: string): unknown =>
    Object.getOwnPropertyDescriptor(data, name)?.value;
  function read(entry: unknown): ConflictValue | undefined {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    const present = own(entry, 'present');
    if (present === false) return { present: false };
    if (present !== true) return;
    const hide = sensitiveAbsKey(field);
    const text = own(entry, 'preview'),
      value = own(entry, 'value');
    if (own(entry, 'truncated') === true && typeof text === 'string')
      return preview(hide || sensitiveText(text) ? redacted : text);
    if (value !== undefined) return capture(value, hide);
  }
  try {
    if (!input || typeof input !== 'object') return;
    const base = read(own(input, 'base')),
      current = read(own(input, 'current')),
      target = read(own(input, 'target'));
    return base && current && target ? { base, current, target } : undefined;
  } catch {
    return;
  }
}
