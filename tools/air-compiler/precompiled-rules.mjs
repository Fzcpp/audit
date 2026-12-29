/**
 * Deterministic versioned binary codec for offline-precompiled CSS rule tables
 * (air-compiler rule-adapter output -> boot-time `StyleResolver.setRules`
 * input). Pure JS: zero `node:` imports, no `TextEncoder`/`TextDecoder`; all
 * strings are serialized as little-endian UTF-16 code units and all integers
 * and floats are written explicitly, so browser/wx and Node produce identical
 * bytes.
 *
 * Table shape:
 *   {
 *     version?: 1,                  // must be 1 (or omitted) on encode
 *     rules: Array<{
 *       selector: <resolver selector AST list node>,
 *       declarations: Array<{ prop: string, value: string, important: boolean }>,
 *       media: null | string | { minWidth?, maxWidth?, minHeight?, maxHeight? },
 *       specificity: [number, number, number],
 *       order: number,
 *     }>,
 *     diagnostics?: Array<{ selectorKey?: string|null, reason: string, order?: number|null }>,
 *     selectorBuckets?: Array<{ key: string, ruleIndices: number[] }>,
 *   }
 *
 * Binary layout (all multi-byte numbers little-endian):
 *   header:
 *     u8[4]  magic "APR1" (0x41 0x50 0x52 0x31)
 *     u32    version (1)
 *     u32    flags (bit0: diagnostics present, bit1: selectorBuckets present)
 *     u32    ruleCount
 *     [u32 diagnosticCount]  when flags bit0 set
 *     [u32 bucketCount]      when flags bit1 set
 *   ruleCount x rule:
 *     selector AST (list node, see tag table below)
 *     u32 declarationCount; per declaration: string prop, string value, u8 important
 *     media: u8 kind 0=null, 1=string (+string), 2=bounds object (u8 mask, present f64 minWidth/maxWidth/minHeight/maxHeight)
 *     specificity: 3 x u32
 *     order: f64
 *     metadata: 3 x nullable string slots (u8 mode 0=absent 1=null 2=string +string)
 *               for selectorKey, supports, container (resolver ignores them; kept as metadata)
 *   [diagnosticCount x diagnostic]:
 *     u8 selectorKey mode 0=absent 1=null 2=string (+string), string reason,
 *     u8 order mode 0=absent 1=null 2=f64 (+f64),
 *     u8 branchIndex mode 0=absent 1=u32 (+u32)
 *   [bucketCount x bucket]:
 *     string key, u32 indexCount, u32 ruleIndices...
 *
 * AST node tags (explicit schema; every node stores its 3-component specificity first):
 *   1 list:      string text, u32 complexCount, complex nodes (>=1)
 *   2 complex:   nullable string pseudoElement, u32 partCount, compound nodes (>=1),
 *                u32 combinatorCount, combinator codes (0=' ',1='>',2='+',3='~')
 *   3 compound:  nullable string pseudoElement, u32 simpleCount, simple nodes
 *   4 type:      string name
 *   5 universal: (no payload)
 *   6 id:        string name
 *   7 class:     string name
 *   8 attr:      string name, u8 op code, nullable string value, u8 caseInsensitive
 *   9 pseudo:    string name, u8 variant:
 *                  0 simple: no payload
 *                  1 selectors (is/where/not): u32 complexCount (>=1), complex nodes
 *                  2 has: u32 relativeCount (>=1), [u8 anchor code, complex node]
 *                  3 nth-*: f64 a, f64 b, string arg, u8 hasOf, [u32 complexCount (>=1), complex nodes]
 *
 * String encoding: u32 code-unit length followed by little-endian UTF-16 code
 * units (no surrogate normalization, so lone surrogates round-trip exactly).
 *
 * Decoding enforces: magic, version, known flags, known node tags / pseudo
 * variants / pseudo names, specificity/media/order finiteness, and bounds
 * checks every length against remaining bytes BEFORE allocating arrays or
 * building strings. Malformed input throws `RangeError` (truncation, bad
 * magic/version/flags, oversized length, depth/node limits, trailing bytes)
 * or `TypeError` (corrupt AST node kinds/fields).
 *
 * Decoded rules deliberately carry NO string `selector` field: `rule.selector`
 * is the resolver AST object, so `StyleResolver.setRules` bypasses selector
 * text tokenization entirely.
 */

export const PRECOMPILED_RULES_MAGIC = Object.freeze([0x41, 0x50, 0x52, 0x31]); // "APR1"
export const PRECOMPILED_RULES_VERSION = 1;

const FLAG_HAS_DIAGNOSTICS = 1;
const FLAG_HAS_BUCKETS = 2;
const KNOWN_FLAGS = FLAG_HAS_DIAGNOSTICS | FLAG_HAS_BUCKETS;

const TAG = Object.freeze({
  LIST: 1,
  COMPLEX: 2,
  COMPOUND: 3,
  TYPE: 4,
  UNIVERSAL: 5,
  ID: 6,
  CLASS: 7,
  ATTR: 8,
  PSEUDO: 9,
});

const PSEUDO_VARIANT_SIMPLE = 0;
const PSEUDO_VARIANT_SELECTORS = 1;
const PSEUDO_VARIANT_HAS = 2;
const PSEUDO_VARIANT_NTH = 3;

const SIMPLE_PSEUDO_NAMES = new Set([
  'hover',
  'active',
  'focus',
  'focus-visible',
  'focus-within',
  'disabled',
  'checked',
  'enabled',
  'first-child',
  'last-child',
  'only-child',
  'first-of-type',
  'last-of-type',
  'only-of-type',
  'empty',
  'root',
]);
const SELECTOR_LIST_PSEUDO_NAMES = new Set(['not', 'is', 'where']);
const HAS_PSEUDO_NAME = 'has';
const NTH_PSEUDO_NAMES = new Set([
  'nth-child',
  'nth-last-child',
  'nth-of-type',
  'nth-last-of-type',
]);

const COMBINATOR_VALUES = [' ', '>', '+', '~'];
const COMBINATOR_CODES = new Map(COMBINATOR_VALUES.map((value, index) => [value, index]));
const ANCHOR_VALUES = [' ', '>', '+', '~'];
const ANCHOR_CODES = new Map(ANCHOR_VALUES.map((value, index) => [value, index]));

const ATTR_OP_VALUES = [null, '=', '~=', '|=', '^=', '$=', '*='];
const ATTR_OP_CODES = new Map(ATTR_OP_VALUES.map((value, index) => [value, index]));

const MEDIA_BOUND_FIELDS = ['minWidth', 'maxWidth', 'minHeight', 'maxHeight'];
const MEDIA_BOUND_KEYS = new Set(MEDIA_BOUND_FIELDS);

const MAX_AST_DEPTH = 128;
const MAX_AST_NODES = 1000000;
const MAX_ARRAY_ITEMS = 1000000;
const MAX_STRING_UNITS = 0x3fffffff;
// Conservative minimum byte size per encoded rule used for pre-allocation
// bounds checks (a real encoded rule is > 64 bytes).
const MIN_RULE_BYTES = 64;
const MIN_DIAGNOSTIC_BYTES = 6;
const MIN_BUCKET_BYTES = 8;

function isUint32(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function requireFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`precompiled rules: expected finite number for ${label}`);
  }
  return value;
}

function requireString(value, label) {
  if (typeof value !== 'string') {
    throw new TypeError(`precompiled rules: expected string for ${label}`);
  }
  return value;
}

function requireSpecificity(value, label) {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new TypeError(`precompiled rules: expected [a, b, c] specificity for ${label}`);
  }
  for (let i = 0; i < 3; i += 1) {
    if (!isUint32(value[i])) {
      throw new TypeError(`precompiled rules: specificity[${i}] for ${label} must be a uint32`);
    }
  }
  return value;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

class Writer {
  constructor(initialCapacity = 256) {
    const capacity = Number.isInteger(initialCapacity) && initialCapacity > 0 ? initialCapacity : 256;
    this.bytes = new Uint8Array(capacity);
    this.view = new DataView(this.bytes.buffer);
    this.length = 0;
  }

  _ensure(extra) {
    const needed = this.length + extra;
    if (needed <= this.bytes.byteLength) return;
    let nextCapacity = Math.max(256, this.bytes.byteLength * 2);
    while (nextCapacity < needed) nextCapacity *= 2;
    const next = new Uint8Array(nextCapacity);
    next.set(this.bytes.subarray(0, this.length));
    this.bytes = next;
    this.view = new DataView(next.buffer);
  }

  // M78 hot writers: tag/specificity/count triples go through these unchecked
  // primitives. Callers have already validated the value (requireSpecificity /
  // isUint32 / finite checks at the node boundary), so the per-call validation
  // in u8/u32/f64 is skipped at these sites only. Capacity is still ensured.
  u8Raw(value) {
    this._ensure(1);
    this.bytes[this.length] = value;
    this.length += 1;
  }

  u32Raw(value) {
    this._ensure(4);
    this.view.setUint32(this.length, value, true);
    this.length += 4;
  }

  f64Raw(value) {
    this._ensure(8);
    this.view.setFloat64(this.length, value, true);
    this.length += 8;
  }

  u8(value) {
    if (!isUint32(value) || value > 0xff) {
      throw new TypeError(`precompiled rules: u8 out of range (${String(value)})`);
    }
    this.u8Raw(value);
  }

  u32(value) {
    if (!isUint32(value)) {
      throw new TypeError(`precompiled rules: u32 out of range (${String(value)})`);
    }
    this.u32Raw(value);
  }

  f64(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TypeError(`precompiled rules: f64 requires a finite number (${String(value)})`);
    }
    this.f64Raw(value);
  }

  string(value) {
    if (typeof value !== 'string') {
      throw new TypeError(`precompiled rules: expected string, got ${typeof value}`);
    }
    if (value.length > MAX_STRING_UNITS) {
      throw new RangeError(`precompiled rules: string length ${value.length} exceeds limit`);
    }
    this._ensure(4 + value.length * 2);
    this.view.setUint32(this.length, value.length, true);
    this.length += 4;
    // M57/M78: DataView uint16 writes beat the per-unit byte-split + mask
    // loop on V8. Identical little-endian UTF-16 code units, lone
    // surrogates included.
    for (let i = 0; i < value.length; i += 1) {
      this.view.setUint16(this.length, value.charCodeAt(i), true);
      this.length += 2;
    }
  }

  toUint8Array() {
    return this.bytes.slice(0, this.length);
  }
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.length = bytes.byteLength;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.offset = 0;
  }

  remaining() {
    return this.length - this.offset;
  }

  ensure(count, label) {
    if (!Number.isInteger(count) || count < 0 || count > this.length - this.offset) {
      throw new RangeError(
        `precompiled rules: unexpected end of data while reading ${label} at offset ${this.offset} (need ${count}, remaining ${this.length - this.offset})`,
      );
    }
  }

  u8(label = 'u8') {
    this.ensure(1, label);
    const value = this.bytes[this.offset];
    this.offset += 1;
    return value;
  }

  u32(label = 'u32') {
    this.ensure(4, label);
    const value = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }

  f64(label = 'f64') {
    this.ensure(8, label);
    const value = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return value;
  }

  count(minBytesPerItem, label) {
    const count = this.u32(`${label} count`);
    if (count > MAX_ARRAY_ITEMS) {
      throw new RangeError(`precompiled rules: ${label} count ${count} exceeds limit`);
    }
    const remaining = this.length - this.offset;
    if (minBytesPerItem > 0 && count > Math.floor(remaining / minBytesPerItem)) {
      throw new RangeError(
        `precompiled rules: ${label} count ${count} exceeds remaining data (${remaining} bytes at min ${minBytesPerItem} bytes each)`,
      );
    }
    return count;
  }

  string(label = 'string') {
    const units = this.u32(`${label} length`);
    if (units > MAX_STRING_UNITS) {
      throw new RangeError(`precompiled rules: ${label} length ${units} exceeds limit`);
    }
    const remaining = this.length - this.offset;
    if (units > Math.floor(remaining / 2)) {
      throw new RangeError(
        `precompiled rules: ${label} length ${units} exceeds remaining data (${remaining} bytes)`,
      );
    }
    // M57: one native pass over the UTF-16LE slice when the source is a whole
    // Uint8Array (the common decode path) — TextDecoder-free by design (the
    // codec is zero-dependency and browser/wx safe), but DataView reads beat
    // the byte-split loop. Subarray views fall back to the chunked path so
    // byteOffset is honored exactly (the LE swap makes a raw reinterpret
    // unsafe on big-endian hosts, hence the explicit getUint16).
    if (this.bytes.byteOffset === 0 && this.bytes.buffer.byteLength === this.length) {
      let out = '';
      const start = this.offset;
      for (let i = 0; i < units; i += 1) {
        out += String.fromCharCode(this.view.getUint16(start + i * 2, true));
      }
      this.offset += units * 2;
      return out;
    }
    const CHUNK = 4096;
    let out = '';
    let done = 0;
    while (done < units) {
      const chunkLength = Math.min(CHUNK, units - done);
      const codes = new Array(chunkLength);
      for (let i = 0; i < chunkLength; i += 1) {
        const low = this.bytes[this.offset];
        const high = this.bytes[this.offset + 1];
        this.offset += 2;
        codes[i] = String.fromCharCode(low | (high << 8));
      }
      out += codes.join('');
      done += chunkLength;
    }
    return out;
  }
}

function enterAstNode(state) {
  state.depth += 1;
  if (state.depth > MAX_AST_DEPTH) {
    throw new RangeError(`precompiled rules: selector AST nesting exceeds ${MAX_AST_DEPTH}`);
  }
  state.nodes += 1;
  if (state.nodes > MAX_AST_NODES) {
    throw new RangeError(`precompiled rules: selector AST node count exceeds ${MAX_AST_NODES}`);
  }
}

function leaveAstNode(state) {
  state.depth -= 1;
}

function writeNullableString(writer, value, label) {
  if (value === null || value === undefined) {
    writer.u8Raw(0);
    return;
  }
  if (typeof value !== 'string') {
    throw new TypeError(`precompiled rules: ${label} must be a string or null`);
  }
  writer.u8Raw(1);
  writer.string(value);
}

function readNullableString(reader, label) {
  const present = reader.u8(`${label} presence`);
  if (present === 0) return null;
  if (present !== 1) throw new TypeError(`precompiled rules: corrupt ${label} presence flag ${present}`);
  return reader.string(label);
}

function writeSpecificity(writer, value, label) {
  requireSpecificity(value, label);
  // M78: components are validated uint32s, so the raw writer is safe here.
  writer.u32Raw(value[0]);
  writer.u32Raw(value[1]);
  writer.u32Raw(value[2]);
}

function readSpecificity(reader, label) {
  return [reader.u32(`${label}[0]`), reader.u32(`${label}[1]`), reader.u32(`${label}[2]`)];
}

function encodeCombinator(value) {
  if (typeof value !== 'string' || !COMBINATOR_CODES.has(value)) {
    throw new TypeError(`precompiled rules: unknown combinator ${JSON.stringify(value)}`);
  }
  return COMBINATOR_CODES.get(value);
}

function decodeCombinator(code) {
  if (code >= COMBINATOR_VALUES.length) {
    throw new TypeError(`precompiled rules: corrupt combinator code ${code}`);
  }
  return COMBINATOR_VALUES[code];
}

function encodeAnchor(value) {
  if (typeof value !== 'string' || !ANCHOR_CODES.has(value)) {
    throw new TypeError(`precompiled rules: unknown :has() anchor ${JSON.stringify(value)}`);
  }
  return ANCHOR_CODES.get(value);
}

function decodeAnchor(code) {
  if (code >= ANCHOR_VALUES.length) {
    throw new TypeError(`precompiled rules: corrupt :has() anchor code ${code}`);
  }
  return ANCHOR_VALUES[code];
}

function writeComplexArray(writer, value, label, state, requireNonEmpty) {
  if (!Array.isArray(value)) {
    throw new TypeError(`precompiled rules: ${label} must be an array`);
  }
  if (value.length > MAX_ARRAY_ITEMS) {
    throw new RangeError(`precompiled rules: ${label} length ${value.length} exceeds limit`);
  }
  if (requireNonEmpty && value.length === 0) {
    throw new TypeError(`precompiled rules: ${label} must contain at least one selector`);
  }
  writer.u32Raw(value.length);
  for (const node of value) writeComplexNode(writer, node, state);
}

function readComplexArray(reader, label, state, requireNonEmpty) {
  const count = reader.count(1, label);
  if (requireNonEmpty && count === 0) {
    throw new TypeError(`precompiled rules: corrupt AST: ${label} must contain at least one selector`);
  }
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) out[i] = readComplexNode(reader, state);
  return out;
}

function writeAttrNode(writer, node, state, specificity) {
  const name = requireString(node.name, 'attr.name');
  if (!name) throw new TypeError('precompiled rules: attr.name must be non-empty');
  const op = node.op === undefined ? null : node.op;
  if (!ATTR_OP_CODES.has(op)) {
    throw new TypeError(`precompiled rules: unsupported attr operator ${String(op)}`);
  }
  const opCode = ATTR_OP_CODES.get(op);
  writer.u8Raw(TAG.ATTR);
  writeSpecificity(writer, specificity, 'attr.specificity');
  writer.string(name);
  writer.u8Raw(opCode);
  if (op === null) {
    if (node.value !== null && node.value !== undefined) {
      throw new TypeError('precompiled rules: attr without operator must have null value');
    }
    writer.u8Raw(0);
  } else {
    if (typeof node.value !== 'string') {
      throw new TypeError('precompiled rules: attr with operator requires a string value');
    }
    writer.u8Raw(1);
    writer.string(node.value);
  }
  const caseInsensitive = node.caseInsensitive === true;
  if (node.caseInsensitive !== undefined && typeof node.caseInsensitive !== 'boolean') {
    throw new TypeError('precompiled rules: attr.caseInsensitive must be a boolean');
  }
  writer.u8Raw(caseInsensitive ? 1 : 0);
}

function writePseudoNode(writer, node, state, specificity) {
  const name = requireString(node.name, 'pseudo.name');
  if (!name) throw new TypeError('precompiled rules: pseudo.name must be non-empty');
  let variant;
  if (SELECTOR_LIST_PSEUDO_NAMES.has(name)) variant = PSEUDO_VARIANT_SELECTORS;
  else if (name === HAS_PSEUDO_NAME) variant = PSEUDO_VARIANT_HAS;
  else if (NTH_PSEUDO_NAMES.has(name)) variant = PSEUDO_VARIANT_NTH;
  else if (SIMPLE_PSEUDO_NAMES.has(name)) variant = PSEUDO_VARIANT_SIMPLE;
  else throw new TypeError(`precompiled rules: unsupported pseudo-class "${name}"`);
  writer.u8Raw(TAG.PSEUDO);
  writeSpecificity(writer, specificity, 'pseudo.specificity');
  writer.string(name);
  writer.u8Raw(variant);
  if (variant === PSEUDO_VARIANT_SIMPLE) {
    if (node.selectors !== undefined || node.relatives !== undefined
      || node.of !== undefined || node.a !== undefined || node.b !== undefined
      || node.arg !== undefined) {
      throw new TypeError(`precompiled rules: simple pseudo :${name} carries unexpected argument fields`);
    }
    return;
  }
  if (variant === PSEUDO_VARIANT_SELECTORS) {
    writeComplexArray(writer, node.selectors, `${name}.selectors`, state, true);
    return;
  }
  if (variant === PSEUDO_VARIANT_HAS) {
    if (!Array.isArray(node.relatives) || node.relatives.length === 0) {
      throw new TypeError('precompiled rules: :has() requires a non-empty relatives array');
    }
    if (node.relatives.length > MAX_ARRAY_ITEMS) {
      throw new RangeError('precompiled rules: :has() relatives length exceeds limit');
    }
    if (node.selectors !== undefined
      && (!Array.isArray(node.selectors) || node.selectors.length !== node.relatives.length)) {
      throw new TypeError('precompiled rules: :has() selectors must match relatives length');
    }
    writer.u32Raw(node.relatives.length);
    for (const relative of node.relatives) {
      if (!isPlainObject(relative) || !isPlainObject(relative.selector)) {
        throw new TypeError('precompiled rules: :has() relative entries must be { anchor, selector }');
      }
      writer.u8Raw(encodeAnchor(relative.anchor === undefined ? ' ' : relative.anchor));
      writeComplexNode(writer, relative.selector, state);
    }
    return;
  }
  // nth-* variant
  const a = requireFiniteNumber(node.a, `${name}.a`);
  const b = requireFiniteNumber(node.b, `${name}.b`);
  writer.f64Raw(a);
  writer.f64Raw(b);
  writer.string(requireString(node.arg, `${name}.arg`));
  if (node.of === undefined) {
    writer.u8Raw(0);
  } else {
    writer.u8Raw(1);
    writeComplexArray(writer, node.of, `${name}.of`, state, true);
  }
}

function writeSimpleNode(writer, node, state) {
  if (!isPlainObject(node)) {
    throw new TypeError('precompiled rules: simple selector node must be an object');
  }
  enterAstNode(state);
  const specificity = requireSpecificity(node.specificity, `simple ${String(node.kind)}`);
  switch (node.kind) {
    case 'type': {
      const name = requireString(node.name, 'type.name');
      if (!name) throw new TypeError('precompiled rules: type.name must be non-empty');
      writer.u8Raw(TAG.TYPE);
      writeSpecificity(writer, specificity, 'type.specificity');
      writer.string(name);
      break;
    }
    case 'universal':
      writer.u8Raw(TAG.UNIVERSAL);
      writeSpecificity(writer, specificity, 'universal.specificity');
      break;
    case 'id': {
      const name = requireString(node.name, 'id.name');
      if (!name) throw new TypeError('precompiled rules: id.name must be non-empty');
      writer.u8Raw(TAG.ID);
      writeSpecificity(writer, specificity, 'id.specificity');
      writer.string(name);
      break;
    }
    case 'class': {
      const name = requireString(node.name, 'class.name');
      if (!name) throw new TypeError('precompiled rules: class.name must be non-empty');
      writer.u8Raw(TAG.CLASS);
      writeSpecificity(writer, specificity, 'class.specificity');
      writer.string(name);
      break;
    }
    case 'attr':
      writeAttrNode(writer, node, state, specificity);
      break;
    case 'pseudo':
      writePseudoNode(writer, node, state, specificity);
      break;
    default:
      leaveAstNode(state);
      throw new TypeError(`precompiled rules: unknown simple selector kind ${JSON.stringify(node.kind)}`);
  }
  leaveAstNode(state);
}

function writeCompoundNode(writer, node, state) {
  if (!isPlainObject(node) || node.kind !== 'compound') {
    throw new TypeError('precompiled rules: expected compound AST node');
  }
  enterAstNode(state);
  const specificity = requireSpecificity(node.specificity, 'compound.specificity');
  if (!Array.isArray(node.simples)) {
    throw new TypeError('precompiled rules: compound.simples must be an array');
  }
  if (node.simples.length > MAX_ARRAY_ITEMS) {
    throw new RangeError(`precompiled rules: compound.simples length exceeds limit`);
  }
  const pseudoElement = node.pseudoElement === undefined ? null : node.pseudoElement;
  if (node.simples.length === 0 && pseudoElement === null) {
    throw new TypeError('precompiled rules: compound selector without simples requires a pseudo-element');
  }
  writer.u8Raw(TAG.COMPOUND);
  writeSpecificity(writer, specificity, 'compound.specificity');
  writeNullableString(writer, pseudoElement, 'compound.pseudoElement');
  writer.u32Raw(node.simples.length);
  for (const simple of node.simples) writeSimpleNode(writer, simple, state);
  leaveAstNode(state);
}

function writeComplexNode(writer, node, state) {
  if (!isPlainObject(node) || node.kind !== 'complex') {
    throw new TypeError('precompiled rules: expected complex AST node');
  }
  enterAstNode(state);
  const specificity = requireSpecificity(node.specificity, 'complex.specificity');
  if (!Array.isArray(node.parts) || node.parts.length === 0) {
    throw new TypeError('precompiled rules: complex.parts must be a non-empty array');
  }
  if (!Array.isArray(node.combinators)) {
    throw new TypeError('precompiled rules: complex.combinators must be an array');
  }
  if (node.combinators.length !== node.parts.length - 1) {
    throw new TypeError('precompiled rules: complex.combinators length must equal parts.length - 1');
  }
  writer.u8Raw(TAG.COMPLEX);
  writeSpecificity(writer, specificity, 'complex.specificity');
  writeNullableString(writer, node.pseudoElement === undefined ? null : node.pseudoElement, 'complex.pseudoElement');
  writer.u32Raw(node.parts.length);
  for (const part of node.parts) writeCompoundNode(writer, part, state);
  writer.u32Raw(node.combinators.length);
  for (const combinator of node.combinators) writer.u8Raw(encodeCombinator(combinator));
  leaveAstNode(state);
}

function writeListAst(writer, node) {
  if (!isPlainObject(node) || node.kind !== 'list') {
    throw new TypeError('precompiled rules: rule.selector must be a resolver list AST node');
  }
  const state = { depth: 0, nodes: 0 };
  enterAstNode(state);
  const specificity = requireSpecificity(node.specificity, 'list.specificity');
  writer.u8Raw(TAG.LIST);
  writeSpecificity(writer, specificity, 'list.specificity');
  writer.string(requireString(node.text === undefined ? '' : node.text, 'list.text'));
  writeComplexArray(writer, node.selectors, 'list.selectors', state, true);
  leaveAstNode(state);
}

function readCompoundNode(reader, state) {
  enterAstNode(state);
  const tag = reader.u8('compound tag');
  if (tag !== TAG.COMPOUND) {
    throw new TypeError(`precompiled rules: corrupt AST: expected compound node tag ${TAG.COMPOUND}, got ${tag}`);
  }
  const specificity = readSpecificity(reader, 'compound.specificity');
  const pseudoElement = readNullableString(reader, 'compound.pseudoElement');
  const simpleCount = reader.count(1, 'compound.simples');
  if (simpleCount === 0 && pseudoElement === null) {
    throw new TypeError('precompiled rules: corrupt AST: compound selector without simples requires a pseudo-element');
  }
  const simples = new Array(simpleCount);
  for (let i = 0; i < simpleCount; i += 1) simples[i] = readSimpleNode(reader, state);
  leaveAstNode(state);
  return { kind: 'compound', simples, pseudoElement, specificity };
}

function readComplexNode(reader, state) {
  enterAstNode(state);
  const tag = reader.u8('complex tag');
  if (tag !== TAG.COMPLEX) {
    throw new TypeError(`precompiled rules: corrupt AST: expected complex node tag ${TAG.COMPLEX}, got ${tag}`);
  }
  const specificity = readSpecificity(reader, 'complex.specificity');
  const pseudoElement = readNullableString(reader, 'complex.pseudoElement');
  const partCount = reader.count(1, 'complex.parts');
  if (partCount === 0) {
    throw new TypeError('precompiled rules: corrupt AST: complex selector requires at least one compound');
  }
  const parts = new Array(partCount);
  for (let i = 0; i < partCount; i += 1) parts[i] = readCompoundNode(reader, state);
  const combinatorCount = reader.count(1, 'complex.combinators');
  if (combinatorCount !== partCount - 1) {
    throw new TypeError('precompiled rules: corrupt AST: complex combinator count does not match parts');
  }
  const combinators = new Array(combinatorCount);
  for (let i = 0; i < combinatorCount; i += 1) {
    combinators[i] = decodeCombinator(reader.u8('combinator'));
  }
  leaveAstNode(state);
  return { kind: 'complex', parts, combinators, specificity, pseudoElement };
}

function readAttrNode(reader, state, specificity) {
  const name = reader.string('attr.name');
  if (!name) throw new TypeError('precompiled rules: corrupt AST: empty attr name');
  const opCode = reader.u8('attr.op');
  if (opCode >= ATTR_OP_VALUES.length) {
    throw new TypeError(`precompiled rules: corrupt AST: unknown attr operator code ${opCode}`);
  }
  const op = ATTR_OP_VALUES[opCode];
  const hasValue = reader.u8('attr.value presence');
  let value;
  if (op === null) {
    if (hasValue !== 0) throw new TypeError('precompiled rules: corrupt AST: attr without operator carries a value');
    value = null;
  } else {
    if (hasValue !== 1) throw new TypeError('precompiled rules: corrupt AST: attr with operator is missing value');
    value = reader.string('attr.value');
  }
  const caseInsensitiveFlag = reader.u8('attr.caseInsensitive');
  if (caseInsensitiveFlag !== 0 && caseInsensitiveFlag !== 1) {
    throw new TypeError(`precompiled rules: corrupt AST: attr caseInsensitive flag ${caseInsensitiveFlag}`);
  }
  return { kind: 'attr', name, op, value, caseInsensitive: caseInsensitiveFlag === 1, specificity };
}

function readPseudoNode(reader, state, specificity) {
  const name = reader.string('pseudo.name');
  if (!name) throw new TypeError('precompiled rules: corrupt AST: empty pseudo name');
  const variant = reader.u8('pseudo.variant');
  if (variant === PSEUDO_VARIANT_SIMPLE) {
    if (!SIMPLE_PSEUDO_NAMES.has(name)) {
      throw new TypeError(`precompiled rules: corrupt AST: pseudo-class :${name} is not a runtime simple pseudo`);
    }
    return { kind: 'pseudo', name, specificity };
  }
  if (variant === PSEUDO_VARIANT_SELECTORS) {
    if (!SELECTOR_LIST_PSEUDO_NAMES.has(name)) {
      throw new TypeError(`precompiled rules: corrupt AST: pseudo-class :${name} does not take a selector list`);
    }
    const selectors = readComplexArray(reader, `${name}.selectors`, state, true);
    return { kind: 'pseudo', name, selectors, specificity };
  }
  if (variant === PSEUDO_VARIANT_HAS) {
    if (name !== HAS_PSEUDO_NAME) {
      throw new TypeError(`precompiled rules: corrupt AST: pseudo-class :${name} is not :has()`);
    }
    const relativeCount = reader.count(2, 'has.relatives');
    if (relativeCount === 0) {
      throw new TypeError('precompiled rules: corrupt AST: :has() requires at least one relative selector');
    }
    const relatives = new Array(relativeCount);
    for (let i = 0; i < relativeCount; i += 1) {
      const anchor = decodeAnchor(reader.u8('has.anchor'));
      const selector = readComplexNode(reader, state);
      relatives[i] = { anchor, selector };
    }
    return {
      kind: 'pseudo',
      name: HAS_PSEUDO_NAME,
      relatives,
      selectors: relatives.map((relative) => relative.selector),
      specificity,
    };
  }
  if (variant === PSEUDO_VARIANT_NTH) {
    if (!NTH_PSEUDO_NAMES.has(name)) {
      throw new TypeError(`precompiled rules: corrupt AST: pseudo-class :${name} is not :nth-*()`);
    }
    const a = reader.f64(`${name}.a`);
    const b = reader.f64(`${name}.b`);
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      throw new RangeError(`precompiled rules: corrupt AST: non-finite :${name}() An+B coefficients`);
    }
    const arg = reader.string(`${name}.arg`);
    const hasOf = reader.u8(`${name}.of presence`);
    const node = { kind: 'pseudo', name, a, b, arg, specificity };
    if (hasOf === 1) {
      node.of = readComplexArray(reader, `${name}.of`, state, true);
    } else if (hasOf !== 0) {
      throw new TypeError(`precompiled rules: corrupt AST: :${name}() of-presence flag ${hasOf}`);
    }
    return node;
  }
  throw new TypeError(`precompiled rules: corrupt AST: unknown pseudo variant ${variant}`);
}

function readSimpleNode(reader, state) {
  enterAstNode(state);
  const tag = reader.u8('simple tag');
  let node;
  switch (tag) {
    case TAG.TYPE: {
      const specificity = readSpecificity(reader, 'type.specificity');
      const name = reader.string('type.name');
      if (!name) throw new TypeError('precompiled rules: corrupt AST: empty type name');
      node = { kind: 'type', name, specificity };
      break;
    }
    case TAG.UNIVERSAL: {
      const specificity = readSpecificity(reader, 'universal.specificity');
      node = { kind: 'universal', specificity };
      break;
    }
    case TAG.ID: {
      const specificity = readSpecificity(reader, 'id.specificity');
      const name = reader.string('id.name');
      if (!name) throw new TypeError('precompiled rules: corrupt AST: empty id name');
      node = { kind: 'id', name, specificity };
      break;
    }
    case TAG.CLASS: {
      const specificity = readSpecificity(reader, 'class.specificity');
      const name = reader.string('class.name');
      if (!name) throw new TypeError('precompiled rules: corrupt AST: empty class name');
      node = { kind: 'class', name, specificity };
      break;
    }
    case TAG.ATTR: {
      const specificity = readSpecificity(reader, 'attr.specificity');
      node = readAttrNode(reader, state, specificity);
      break;
    }
    case TAG.PSEUDO: {
      const specificity = readSpecificity(reader, 'pseudo.specificity');
      node = readPseudoNode(reader, state, specificity);
      break;
    }
    default:
      throw new TypeError(`precompiled rules: corrupt AST: unknown simple node tag ${tag}`);
  }
  leaveAstNode(state);
  return node;
}

function readListAst(reader) {
  const state = { depth: 0, nodes: 0 };
  enterAstNode(state);
  const tag = reader.u8('list tag');
  if (tag !== TAG.LIST) {
    throw new TypeError(`precompiled rules: corrupt AST: expected list node tag ${TAG.LIST}, got ${tag}`);
  }
  const specificity = readSpecificity(reader, 'list.specificity');
  const text = reader.string('list.text');
  const selectors = readComplexArray(reader, 'list.selectors', state, true);
  leaveAstNode(state);
  return { kind: 'list', selectors, specificity, text };
}

function writeMedia(writer, media) {
  if (media === null || media === undefined) {
    writer.u8Raw(0);
    return;
  }
  if (typeof media === 'string') {
    writer.u8Raw(1);
    writer.string(media);
    return;
  }
  if (!isPlainObject(media)) {
    throw new TypeError('precompiled rules: media must be null, a string, or a bounds object');
  }
  for (const key of Object.keys(media)) {
    if (!MEDIA_BOUND_KEYS.has(key)) {
      throw new TypeError(`precompiled rules: unsupported media field "${key}"`);
    }
  }
  let mask = 0;
  const values = [];
  for (let i = 0; i < MEDIA_BOUND_FIELDS.length; i += 1) {
    const field = MEDIA_BOUND_FIELDS[i];
    if (media[field] === undefined) continue;
    values.push(requireFiniteNumber(media[field], `media.${field}`));
    mask |= (1 << i);
  }
  writer.u8Raw(2);
  writer.u8Raw(mask);
  for (const value of values) writer.f64Raw(value);
}

function readMedia(reader) {
  const kind = reader.u8('media kind');
  if (kind === 0) return null;
  if (kind === 1) return reader.string('media string');
  if (kind !== 2) throw new TypeError(`precompiled rules: corrupt media kind ${kind}`);
  const mask = reader.u8('media mask');
  if ((mask & ~0x0f) !== 0) throw new TypeError(`precompiled rules: corrupt media mask ${mask}`);
  const media = {};
  for (let i = 0; i < MEDIA_BOUND_FIELDS.length; i += 1) {
    if ((mask & (1 << i)) === 0) continue;
    const value = reader.f64(`media.${MEDIA_BOUND_FIELDS[i]}`);
    if (!Number.isFinite(value)) {
      throw new RangeError(`precompiled rules: corrupt media.${MEDIA_BOUND_FIELDS[i]} value`);
    }
    media[MEDIA_BOUND_FIELDS[i]] = value;
  }
  return media;
}

function writeRule(writer, rule, index) {
  if (!isPlainObject(rule)) {
    throw new TypeError(`precompiled rules: rule ${index} must be an object`);
  }
  if (!isPlainObject(rule.selector)) {
    throw new TypeError(`precompiled rules: rule ${index} requires an AST selector object (no selector strings)`);
  }
  writeListAst(writer, rule.selector);
  if (!Array.isArray(rule.declarations)) {
    throw new TypeError(`precompiled rules: rule ${index} declarations must be an array`);
  }
  if (rule.declarations.length > MAX_ARRAY_ITEMS) {
    throw new RangeError(`precompiled rules: rule ${index} declaration count exceeds limit`);
  }
  writer.u32Raw(rule.declarations.length);
  for (const decl of rule.declarations) {
    if (!isPlainObject(decl)) {
      throw new TypeError(`precompiled rules: rule ${index} declaration must be an object`);
    }
    writer.string(requireString(decl.prop, `rule ${index} declaration prop`));
    writer.string(requireString(decl.value, `rule ${index} declaration value`));
    if (typeof decl.important !== 'boolean') {
      throw new TypeError(`precompiled rules: rule ${index} declaration important must be a boolean`);
    }
    writer.u8Raw(decl.important ? 1 : 0);
  }
  writeMedia(writer, rule.media);
  const specificity = rule.specificity === undefined
    ? (isPlainObject(rule.selector) ? rule.selector.specificity : undefined)
    : rule.specificity;
  writeSpecificity(writer, specificity, `rule ${index} specificity`);
  writer.f64Raw(requireFiniteNumber(rule.order, `rule ${index} order`));
  for (const field of ['selectorKey', 'supports', 'container']) {
    const value = rule[field];
    if (value === undefined) {
      writer.u8Raw(0);
    } else if (value === null) {
      writer.u8Raw(1);
    } else if (typeof value === 'string') {
      writer.u8Raw(2);
      writer.string(value);
    } else {
      throw new TypeError(`precompiled rules: rule ${index} ${field} must be string, null, or absent`);
    }
  }
}

function readRule(reader, index) {
  const selector = readListAst(reader);
  const declarationCount = reader.count(9, `rule ${index} declarations`);
  const declarations = new Array(declarationCount);
  for (let i = 0; i < declarationCount; i += 1) {
    const prop = reader.string('declaration.prop');
    const value = reader.string('declaration.value');
    const importantFlag = reader.u8('declaration.important');
    if (importantFlag !== 0 && importantFlag !== 1) {
      throw new TypeError(`precompiled rules: corrupt important flag ${importantFlag}`);
    }
    if (!prop) throw new TypeError('precompiled rules: corrupt declaration: empty prop');
    declarations[i] = { prop, value, important: importantFlag === 1 };
  }
  const media = readMedia(reader);
  const specificity = readSpecificity(reader, `rule ${index} specificity`);
  const order = reader.f64(`rule ${index} order`);
  if (!Number.isFinite(order)) {
    throw new RangeError(`precompiled rules: corrupt rule ${index} order`);
  }
  const rule = { selector, declarations, media, specificity, order };
  for (const field of ['selectorKey', 'supports', 'container']) {
    const mode = reader.u8(`rule ${index} ${field} mode`);
    if (mode === 0) continue;
    if (mode === 1) rule[field] = null;
    else if (mode === 2) rule[field] = reader.string(`rule ${index} ${field}`);
    else throw new TypeError(`precompiled rules: corrupt rule ${index} ${field} mode ${mode}`);
  }
  return rule;
}

function writeDiagnostic(writer, diagnostic, index) {
  if (!isPlainObject(diagnostic)) {
    throw new TypeError(`precompiled rules: diagnostic ${index} must be an object`);
  }
  const selectorKey = diagnostic.selectorKey;
  if (selectorKey === undefined) {
    writer.u8Raw(0);
  } else if (selectorKey === null) {
    writer.u8Raw(1);
  } else if (typeof selectorKey === 'string') {
    writer.u8Raw(2);
    writer.string(selectorKey);
  } else {
    throw new TypeError(`precompiled rules: diagnostic ${index} selectorKey must be string, null, or absent`);
  }
  writer.string(requireString(diagnostic.reason, `diagnostic ${index} reason`));
  const order = diagnostic.order;
  if (order === undefined) {
    writer.u8Raw(0);
  } else if (order === null) {
    writer.u8Raw(1);
  } else if (typeof order === 'number' && Number.isFinite(order)) {
    writer.u8Raw(2);
    writer.f64Raw(order);
  } else {
    throw new TypeError(`precompiled rules: diagnostic ${index} order must be finite number, null, or absent`);
  }
  const branchIndex = diagnostic.branchIndex;
  if (branchIndex === undefined) {
    writer.u8Raw(0);
  } else if (isUint32(branchIndex)) {
    writer.u8Raw(1);
    writer.u32Raw(branchIndex);
  } else {
    throw new TypeError(`precompiled rules: diagnostic ${index} branchIndex must be a uint32 or absent`);
  }
}

function readDiagnostic(reader) {
  const keyMode = reader.u8('diagnostic selectorKey mode');
  let selectorKey;
  if (keyMode === 0) selectorKey = undefined;
  else if (keyMode === 1) selectorKey = null;
  else if (keyMode === 2) selectorKey = reader.string('diagnostic selectorKey');
  else throw new TypeError(`precompiled rules: corrupt diagnostic selectorKey mode ${keyMode}`);
  const reason = reader.string('diagnostic reason');
  const orderMode = reader.u8('diagnostic order mode');
  let order;
  if (orderMode === 0) order = undefined;
  else if (orderMode === 1) order = null;
  else if (orderMode === 2) {
    order = reader.f64('diagnostic order');
    if (!Number.isFinite(order)) {
      throw new RangeError('precompiled rules: corrupt diagnostic order');
    }
  } else {
    throw new TypeError(`precompiled rules: corrupt diagnostic order mode ${orderMode}`);
  }
  const branchMode = reader.u8('diagnostic branchIndex mode');
  let branchIndex;
  if (branchMode === 0) branchIndex = undefined;
  else if (branchMode === 1) branchIndex = reader.u32('diagnostic branchIndex');
  else throw new TypeError(`precompiled rules: corrupt diagnostic branchIndex mode ${branchMode}`);
  const diagnostic = {};
  if (selectorKey !== undefined) diagnostic.selectorKey = selectorKey;
  diagnostic.reason = reason;
  if (order !== undefined) diagnostic.order = order;
  if (branchIndex !== undefined) diagnostic.branchIndex = branchIndex;
  return diagnostic;
}

function writeBucket(writer, bucket, index, ruleCount) {
  if (!isPlainObject(bucket)) {
    throw new TypeError(`precompiled rules: selectorBuckets[${index}] must be an object`);
  }
  writer.string(requireString(bucket.key, `selectorBuckets[${index}].key`));
  if (!Array.isArray(bucket.ruleIndices)) {
    throw new TypeError(`precompiled rules: selectorBuckets[${index}].ruleIndices must be an array`);
  }
  if (bucket.ruleIndices.length > MAX_ARRAY_ITEMS) {
    throw new RangeError(`precompiled rules: selectorBuckets[${index}] index count exceeds limit`);
  }
  writer.u32Raw(bucket.ruleIndices.length);
  for (const ruleIndex of bucket.ruleIndices) {
    if (!isUint32(ruleIndex) || ruleIndex >= ruleCount) {
      throw new RangeError(`precompiled rules: selectorBuckets[${index}] rule index ${String(ruleIndex)} out of range`);
    }
    writer.u32Raw(ruleIndex);
  }
}

function readBucket(reader, ruleCount) {
  const key = reader.string('selectorBucket.key');
  const indexCount = reader.count(4, 'selectorBucket.ruleIndices');
  const ruleIndices = new Array(indexCount);
  for (let i = 0; i < indexCount; i += 1) {
    const ruleIndex = reader.u32('selectorBucket.ruleIndex');
    if (ruleIndex >= ruleCount) {
      throw new RangeError(`precompiled rules: corrupt selectorBucket rule index ${ruleIndex} (ruleCount ${ruleCount})`);
    }
    ruleIndices[i] = ruleIndex;
  }
  return { key, ruleIndices };
}

/**
 * Encode a precompiled rule table into deterministic bytes.
 * @param {object} table
 * @returns {Uint8Array}
 */
export function encodePrecompiledRules(table) {
  if (!isPlainObject(table)) {
    throw new TypeError('encodePrecompiledRules requires a table object');
  }
  const version = table.version === undefined ? PRECOMPILED_RULES_VERSION : table.version;
  if (version !== PRECOMPILED_RULES_VERSION) {
    throw new RangeError(`encodePrecompiledRules: unsupported table version ${String(version)}`);
  }
  if (!Array.isArray(table.rules)) {
    throw new TypeError('encodePrecompiledRules: table.rules must be an array');
  }
  if (table.rules.length > MAX_ARRAY_ITEMS) {
    throw new RangeError('encodePrecompiledRules: rule count exceeds limit');
  }
  const diagnostics = table.diagnostics;
  if (diagnostics !== undefined && !Array.isArray(diagnostics)) {
    throw new TypeError('encodePrecompiledRules: table.diagnostics must be an array when present');
  }
  const buckets = table.selectorBuckets;
  if (buckets !== undefined && !Array.isArray(buckets)) {
    throw new TypeError('encodePrecompiledRules: table.selectorBuckets must be an array when present');
  }
  const flags = (diagnostics !== undefined ? FLAG_HAS_DIAGNOSTICS : 0)
    | (buckets !== undefined ? FLAG_HAS_BUCKETS : 0);
  // M57: pre-size the growable buffer from the table's rule count so a large
  // bake pays one allocation instead of repeated doubling copies. The hint
  // only sizes capacity; emitted bytes are identical either way (the writer
  // still grows on demand for exotic tables).
  const hintedCapacity = Math.min(64 * 1024 * 1024, Math.max(256, table.rules.length * 256));
  const writer = new Writer(hintedCapacity);
  for (const byte of PRECOMPILED_RULES_MAGIC) writer.u8Raw(byte);
  writer.u32Raw(PRECOMPILED_RULES_VERSION);
  writer.u32Raw(flags);
  writer.u32Raw(table.rules.length);
  if (diagnostics !== undefined) {
    if (diagnostics.length > MAX_ARRAY_ITEMS) {
      throw new RangeError('encodePrecompiledRules: diagnostic count exceeds limit');
    }
    writer.u32Raw(diagnostics.length);
  }
  if (buckets !== undefined) {
    if (buckets.length > MAX_ARRAY_ITEMS) {
      throw new RangeError('encodePrecompiledRules: selectorBuckets count exceeds limit');
    }
    writer.u32Raw(buckets.length);
  }
  for (let i = 0; i < table.rules.length; i += 1) writeRule(writer, table.rules[i], i);
  if (diagnostics !== undefined) {
    for (let i = 0; i < diagnostics.length; i += 1) writeDiagnostic(writer, diagnostics[i], i);
  }
  if (buckets !== undefined) {
    for (let i = 0; i < buckets.length; i += 1) writeBucket(writer, buckets[i], i, table.rules.length);
  }
  return writer.toUint8Array();
}

/**
 * Decode bytes produced by `encodePrecompiledRules` back into a rule table.
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {{ version: number, rules: Array<object>, diagnostics?: Array<object>, selectorBuckets?: Array<object> }}
 */
export function decodePrecompiledRules(bytes) {
  let view;
  if (bytes instanceof Uint8Array) {
    view = bytes;
  } else if (typeof ArrayBuffer !== 'undefined' && bytes instanceof ArrayBuffer) {
    view = new Uint8Array(bytes);
  } else {
    throw new TypeError('decodePrecompiledRules requires a Uint8Array or ArrayBuffer');
  }
  if (view.byteLength < 16) {
    throw new RangeError(`precompiled rules: truncated header (${view.byteLength} bytes)`);
  }
  const reader = new Reader(view);
  for (let i = 0; i < PRECOMPILED_RULES_MAGIC.length; i += 1) {
    const byte = reader.u8('magic');
    if (byte !== PRECOMPILED_RULES_MAGIC[i]) {
      throw new RangeError(`precompiled rules: bad magic byte ${byte} at offset ${i}`);
    }
  }
  const version = reader.u32('version');
  if (version !== PRECOMPILED_RULES_VERSION) {
    throw new RangeError(`precompiled rules: unsupported version ${version}`);
  }
  const flags = reader.u32('flags');
  if ((flags & ~KNOWN_FLAGS) !== 0) {
    throw new RangeError(`precompiled rules: unknown header flags 0x${flags.toString(16)}`);
  }
  const hasDiagnostics = (flags & FLAG_HAS_DIAGNOSTICS) !== 0;
  const hasBuckets = (flags & FLAG_HAS_BUCKETS) !== 0;
  const ruleCount = reader.u32('ruleCount');
  if (ruleCount > MAX_ARRAY_ITEMS) {
    throw new RangeError(`precompiled rules: rule count ${ruleCount} exceeds limit`);
  }
  if (ruleCount > Math.floor(reader.remaining() / MIN_RULE_BYTES)) {
    throw new RangeError(`precompiled rules: rule count ${ruleCount} exceeds remaining data (${reader.remaining()} bytes)`);
  }
  let diagnosticCount = 0;
  if (hasDiagnostics) {
    diagnosticCount = reader.u32('diagnosticCount');
    if (diagnosticCount > MAX_ARRAY_ITEMS) {
      throw new RangeError(`precompiled rules: diagnostic count ${diagnosticCount} exceeds limit`);
    }
    if (diagnosticCount > Math.floor(reader.remaining() / MIN_DIAGNOSTIC_BYTES)) {
      throw new RangeError(`precompiled rules: diagnostic count ${diagnosticCount} exceeds remaining data`);
    }
  }
  let bucketCount = 0;
  if (hasBuckets) {
    bucketCount = reader.u32('bucketCount');
    if (bucketCount > MAX_ARRAY_ITEMS) {
      throw new RangeError(`precompiled rules: selectorBuckets count ${bucketCount} exceeds limit`);
    }
    if (bucketCount > Math.floor(reader.remaining() / MIN_BUCKET_BYTES)) {
      throw new RangeError(`precompiled rules: selectorBuckets count ${bucketCount} exceeds remaining data`);
    }
  }
  const rules = new Array(ruleCount);
  for (let i = 0; i < ruleCount; i += 1) rules[i] = readRule(reader, i);
  const table = { version, rules };
  if (hasDiagnostics) {
    const diagnostics = new Array(diagnosticCount);
    for (let i = 0; i < diagnosticCount; i += 1) diagnostics[i] = readDiagnostic(reader);
    table.diagnostics = diagnostics;
  }
  if (hasBuckets) {
    const selectorBuckets = new Array(bucketCount);
    for (let i = 0; i < bucketCount; i += 1) selectorBuckets[i] = readBucket(reader, ruleCount);
    table.selectorBuckets = selectorBuckets;
  }
  if (reader.remaining() !== 0) {
    throw new RangeError(`precompiled rules: ${reader.remaining()} trailing byte(s) after table`);
  }
  return table;
}
