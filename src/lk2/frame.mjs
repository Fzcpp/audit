import { ByteWriter, encodeUtf8, encodeVarint5, readVarint5, writeVarint5At } from '../ir/bytes.mjs';
import {
  FLAG_DISABLE_TEMPLATE,
  FLAG_TYPED_STYLE,
  FLAG_WARM_TEMPLATE,
  LK2_ALLOWED_FLAGS,
  LK2_HEADER_FIXED_SIZE,
  LK2_HEADER_OFFSETS,
  LK2_KIND_DELTA,
  LK2_KIND_FULL,
  LK2_MAGIC_BYTES,
  LK2_OPCODES,
  LK2_VERSION,
  ROOT_SENTINEL,
  STYLE_FIELD_COUNT,
  STYLE_FIELD_KEYS,
  STYLE_SCHEMA_REV,
  STYLE_TYPED_MARKER,
  VARINT_SLOT_BYTES,
  isValidLk2Header,
  isValidTypedStyleRecord,
  patchFrameAndViewport,
  patchNodeIds,
  validateLk2Header,
  validateTypedStyleRecord,
} from '../ir/lk2-patch.mjs';
import { computeFontMetricsId, computeFontMetricsKey, computeStyleFontMetricsId, filterFontSignatureInputs, fnv1a32Bytes } from './style-font-id.mjs';

export {
  FLAG_DISABLE_TEMPLATE,
  FLAG_TYPED_STYLE,
  FLAG_WARM_TEMPLATE,
  LK2_ALLOWED_FLAGS,
  LK2_HEADER_FIXED_SIZE,
  LK2_HEADER_OFFSETS,
  LK2_KIND_DELTA,
  LK2_KIND_FULL,
  LK2_MAGIC_BYTES,
  LK2_OPCODES,
  LK2_VERSION,
  ROOT_SENTINEL,
  STYLE_FIELD_COUNT,
  STYLE_FIELD_KEYS,
  STYLE_SCHEMA_REV,
  STYLE_TYPED_MARKER,
  VARINT_SLOT_BYTES,
  computeFontMetricsId,
  computeFontMetricsKey,
  computeStyleFontMetricsId,
  encodeVarint5,
  filterFontSignatureInputs,
  fnv1a32Bytes,
  isValidLk2Header,
  isValidTypedStyleRecord,
  patchFrameAndViewport,
  patchNodeIds,
  readVarint5,
  validateLk2Header,
  validateTypedStyleRecord,
  writeVarint5At,
};

export const LK2_DEFAULT_FLAGS = FLAG_TYPED_STYLE;
export const NODE_FLAG_INTRINSIC = 0x01;
export const NODE_FLAG_FIRST_LINE = 0x02;
export const NODE_FLAG_TRANSFORM_CB = 0x04;
export const NODE_FLAGS_ALLOWED = NODE_FLAG_INTRINSIC | NODE_FLAG_FIRST_LINE | NODE_FLAG_TRANSFORM_CB;
export const MAX_NODE_ID = ROOT_SENTINEL - 1;

const STYLE_FIELD_INDEX = new Map(STYLE_FIELD_KEYS.map((key, index) => [key, index]));

const OPCODE_BY_NAME = new Map(Object.entries(LK2_OPCODES).map(([name, code]) => [name.replace(/[_-]/g, '').toLowerCase(), code]));
const OPCODE_NAMES = new Map(Object.entries(LK2_OPCODES).map(([name, code]) => [code, name]));

function safeErrorText(value) {
  try {
    return typeof value === 'string' ? value : String(value);
  } catch {
    return '[unprintable]';
  }
}

function safeLabelText(value, fallback) {
  if (typeof value === 'string') return value;
  try {
    return String(value);
  } catch {
    return fallback;
  }
}

function safeJsonText(value) {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? typeof value : text;
  } catch {
    return typeof value;
  }
}

export class Lk2EncodeError extends Error {
  constructor(message, code = 'LK2_INVALID_INPUT', path = undefined) {
    super(safeErrorText(message));
    this.name = 'Lk2EncodeError';
    this.code = safeErrorText(code);
    if (path !== undefined) this.path = safeErrorText(path);
  }
}

function fail(code, message, path) {
  throw new Lk2EncodeError(message, code, path);
}

function guardedPublic(label, fn) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof Lk2EncodeError) throw error;
    fail('INVALID_TYPE', `${label}: input could not be processed safely: ${safeErrorText(error?.message ?? error)}`);
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return false;
    return Object.prototype.toString.call(value) === '[object Object]';
  } catch {
    return false;
  }
}

function guardedRead(source, key) {
  try {
    return source[key];
  } catch (error) {
    if (error instanceof Lk2EncodeError) throw error;
    fail('INVALID_TYPE', `value could not be read for key '${safeErrorText(key)}': ${safeErrorText(error?.message ?? error)}`);
  }
}

function pick(source, keys) {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      if (guardedRead(source, key) !== undefined) return guardedRead(source, key);
    }
  }
  return undefined;
}

function hasAny(source, keys) {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key) && guardedRead(source, key) !== undefined) return true;
  }
  return false;
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('INVALID_NUMBER', `${label}: expected finite number, got ${typeof value === 'number' ? String(value) : typeof value}`);
  }
  return value;
}

function assertF32(value, label) {
  assertFiniteNumber(value, label);
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) fail('OUT_OF_RANGE', `${label}: value ${value} overflows f32`);
  return rounded === 0 ? 0 : rounded;
}

function optF32(value, label) {
  if (value == null) return null;
  return assertF32(value, label);
}

function assertF32OrZero(value, label) {
  if (value == null) return 0;
  return assertF32(value, label);
}

function assertU32(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    fail('OUT_OF_RANGE', `${label}: expected u32 integer, got ${typeof value === 'number' ? value : typeof value}`);
  }
  return value >>> 0;
}

function assertOptU32(value, label) {
  if (value == null) return null;
  return assertU32(value, label);
}

function assertU8(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) {
    fail('OUT_OF_RANGE', `${label}: expected u8 integer, got ${typeof value === 'number' ? value : typeof value}`);
  }
  return value;
}

function assertNodeId(value, label) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_NODE_ID) {
    fail('OUT_OF_RANGE', `${label}: expected NodeId in [1, ${MAX_NODE_ID}], got ${typeof value === 'number' ? value : typeof value}`);
  }
  return value >>> 0;
}

function assertRefId(value, label) {
  if (!Number.isInteger(value) || value < 1 || value > 0xffffffff) {
    fail('OUT_OF_RANGE', `${label}: expected non-zero u32 id, got ${typeof value === 'number' ? value : typeof value}`);
  }
  return value >>> 0;
}

function assertString(value, label) {
  if (typeof value !== 'string') fail('INVALID_TYPE', `${label}: expected string, got ${typeof value}`);
  return value;
}

function assertBoolean(value, label) {
  if (typeof value !== 'boolean') fail('INVALID_TYPE', `${label}: expected boolean, got ${typeof value}`);
  return value;
}

function normalizeOpcode(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) fail('INVALID_OP', `delta op: opcode must be integer, got ${value}`);
    if (value === 0x0d) fail('UNSUPPORTED_OP', 'delta op 0x0D (Mark) is warm-only and unsupported by IR LK2 frames');
    if (!OPCODE_NAMES.has(value)) fail('INVALID_OP', `delta op: unknown opcode 0x${value.toString(16)}`);
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.replace(/[_\-\s]/g, '').toLowerCase();
    const code = OPCODE_BY_NAME.get(normalized);
    if (code === undefined) fail('INVALID_OP', `delta op: unknown op name '${value}'`);
    return code;
  }
  fail('INVALID_OP', `delta op: expected opcode number or name, got ${typeof value}`);
}

export function normalizeFrameFlags(flags) {
  return guardedPublic('normalizeFrameFlags', () => normalizeFrameFlagsImpl(flags));
}

function normalizeFrameFlagsImpl(flags) {
  const value = flags === undefined ? LK2_DEFAULT_FLAGS : flags;
  if (!Number.isInteger(value) || value < 0 || value > 0xff) {
    fail('OUT_OF_RANGE', `flags: expected u8, got ${typeof value === 'number' ? value : typeof value}`);
  }
  if ((value & ~LK2_ALLOWED_FLAGS) !== 0) {
    fail('INVALID_FLAGS', `flags: unknown bits in 0x${value.toString(16)}`);
  }
  if ((value & FLAG_WARM_TEMPLATE) !== 0) {
    fail('UNSUPPORTED_FLAGS', 'flags: warm template flag 0x01 is forbidden for IR LK2 frames');
  }
  if ((value & FLAG_TYPED_STYLE) === 0) {
    fail('INVALID_FLAGS', 'flags: typed_style flag 0x04 is required for IR StyleRecord');
  }
  return value;
}

export function normalizeViewport(input) {
  return guardedPublic('normalizeViewport', () => normalizeViewportImpl(input));
}

function normalizeViewportImpl(input) {
  if (!isPlainObject(input)) fail('INVALID_TYPE', 'viewport: expected object { width, height, dpr }');
  const widthRaw = pick(input, ['width', 'w']);
  const heightRaw = pick(input, ['height', 'h']);
  const dprRaw = pick(input, ['dpr']);
  if (widthRaw === undefined) fail('MISSING_FIELD', 'viewport.width is required');
  if (heightRaw === undefined) fail('MISSING_FIELD', 'viewport.height is required');
  if (dprRaw === undefined) fail('MISSING_FIELD', 'viewport.dpr is required');
  const width = assertF32(widthRaw, 'viewport.width');
  const height = assertF32(heightRaw, 'viewport.height');
  const dpr = assertF32(dprRaw, 'viewport.dpr');
  if (width < 0) fail('OUT_OF_RANGE', `viewport.width must be >= 0, got ${width}`);
  if (height < 0) fail('OUT_OF_RANGE', `viewport.height must be >= 0, got ${height}`);
  if (dpr <= 0) fail('OUT_OF_RANGE', `viewport.dpr must be > 0, got ${dpr}`);
  return { width, height, dpr };
}

function normalizeFrameKind(kind) {
  if (kind === undefined || kind === LK2_KIND_FULL || kind === 'full') return LK2_KIND_FULL;
  if (kind === LK2_KIND_DELTA || kind === 'delta') return LK2_KIND_DELTA;
  fail('INVALID_KIND', `frame kind: expected 'full', 'delta', 0 or 1, got ${safeJsonText(kind)}`);
}

function writeFrameHeader(w, kindCode, flags, frameId, viewport, treeKey) {
  for (let i = 0; i < LK2_MAGIC_BYTES.length; i += 1) w.u8(LK2_MAGIC_BYTES[i]);
  w.u16(LK2_VERSION);
  w.u8(kindCode);
  w.u8(flags);
  w.u32(frameId);
  w.f32(viewport.width);
  w.f32(viewport.height);
  w.f32(viewport.dpr);
  w.utf8(treeKey);
}

export function encodeLk2Header(options = {}) {
  return guardedPublic('encodeLk2Header', () => encodeLk2HeaderImpl(options));
}

function encodeLk2HeaderImpl(options = {}) {
  if (!isPlainObject(options)) fail('INVALID_TYPE', 'encodeLk2Header: expected options object');
  const kind = normalizeFrameKind(options.kind);
  const flags = normalizeFrameFlags(options.flags);
  const frameId = options.frameId === undefined ? 0 : assertU32(options.frameId, 'frameId');
  const viewport = normalizeViewport(options.viewport);
  const treeKey = assertString(options.treeKey, 'treeKey');
  const w = new ByteWriter(LK2_HEADER_FIXED_SIZE + 8 + encodeUtf8(treeKey).byteLength + 8);
  writeFrameHeader(w, kind, flags, frameId, viewport, treeKey);
  return w.finish().slice();
}

export function normalizeStyle(input = {}) {
  return guardedPublic('normalizeStyle', () => normalizeStyleImpl(input));
}

function normalizeStyleImpl(input = {}) {
  if (input == null) return {};
  if (!isPlainObject(input)) fail('INVALID_TYPE', 'style: expected plain object');
  let ownKeys;
  try {
    ownKeys = Object.keys(input);
  } catch {
    fail('INVALID_TYPE', 'style: expected plain object');
  }
  const keys = [];
  for (const key of ownKeys) {
    if (guardedRead(input, key) !== undefined) keys.push(key);
  }
  keys.sort();
  const out = {};
  for (const key of keys) {
    if (typeof key !== 'string' || key.length === 0) fail('INVALID_STYLE_KEY', `style: invalid key '${key}'`);
    const value = guardedRead(input, key);
    let normalized;
    if (value === null) {
      normalized = null;
    } else if (typeof value === 'string') {
      normalized = value;
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) fail('INVALID_STYLE_VALUE', `style.${key}: non-finite number ${value}`);
      normalized = Object.is(value, -0) ? 0 : value;
    } else if (typeof value === 'boolean') {
      normalized = value;
    } else {
      fail('INVALID_STYLE_VALUE', `style.${key}: unsupported TaggedValue type ${typeof value}`);
    }
    out[key] = normalized;
  }
  return out;
}

const contentKeyHasOwn = Object.prototype.hasOwnProperty;
const EMPTY_BUNDLE_INPUT = Object.freeze({});

function escapeContentToken(value) {
  if (value.indexOf('|') === -1 && value.indexOf('%') === -1) return value;
  return value.replace(/%/g, '%25').replace(/\|/g, '%7C');
}

function ownContentField(source, key) {
  if (!contentKeyHasOwn.call(source, key)) return undefined;
  return guardedRead(source, key) !== undefined ? guardedRead(source, key) : undefined;
}

function pickContentField2(source, keyA, keyB) {
  if (contentKeyHasOwn.call(source, keyA) && guardedRead(source, keyA) !== undefined) return guardedRead(source, keyA);
  if (contentKeyHasOwn.call(source, keyB) && guardedRead(source, keyB) !== undefined) return guardedRead(source, keyB);
  return undefined;
}

function pickContentField3(source, keyA, keyB, keyC) {
  if (contentKeyHasOwn.call(source, keyA) && guardedRead(source, keyA) !== undefined) return guardedRead(source, keyA);
  if (contentKeyHasOwn.call(source, keyB) && guardedRead(source, keyB) !== undefined) return guardedRead(source, keyB);
  if (contentKeyHasOwn.call(source, keyC) && guardedRead(source, keyC) !== undefined) return guardedRead(source, keyC);
  return undefined;
}

function sortContentKeys(keys, count) {
  if (count <= 64) {
    for (let i = 1; i < count; i++) {
      const value = keys[i];
      let j = i - 1;
      while (j >= 0 && keys[j] > value) {
        keys[j + 1] = keys[j];
        j -= 1;
      }
      keys[j + 1] = value;
    }
  } else {
    keys.sort();
  }
}

export function styleContentKeyNormalized(style) {
  return guardedPublic('styleContentKeyNormalized', () => styleContentKeyNormalizedImpl(style));
}

function styleContentKeyNormalizedImpl(style) {
  if (!isPlainObject(style)) return styleContentKey(style);
  let keys;
  try {
    keys = Object.keys(style);
  } catch {
    return styleContentKey(style);
  }
  const keyCount = keys.length;
  if (keyCount === 0) return '';
  let prevKey = '';
  for (let i = 0; i < keyCount; i += 1) {
    const key = keys[i];
    if (key.length === 0 || key === '__proto__') return styleContentKey(style);
    if (i > 0 && !(prevKey < key)) return styleContentKey(style);
    prevKey = key;
    const value = guardedRead(style, key);
    if (value === null || typeof value === 'string' || typeof value === 'boolean') continue;
    if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) continue;
    return styleContentKey(style);
  }
  const chunkCount = ((keyCount + 24) / 25) | 0;
  const parts = new Array(chunkCount + keyCount * 2);
  let p = chunkCount;
  let c = 0;
  let bits = 1;
  for (let i = 0; i < keyCount; i += 1) {
    const key = keys[i];
    const value = guardedRead(style, key);
    let tag;
    let token;
    if (value === null) {
      tag = 0;
      token = '';
    } else if (typeof value === 'string') {
      tag = 1;
      token = escapeContentToken(value);
    } else if (typeof value === 'number') {
      tag = 2;
      token = value === 0 ? 0 : value;
    } else {
      tag = 3;
      token = value ? '1' : '0';
    }
    bits = bits * 4 + tag;
    parts[p] = escapeContentToken(key);
    parts[p + 1] = token;
    p += 2;
    if ((i + 1) % 25 === 0 || i + 1 === keyCount) {
      parts[c] = bits;
      c += 1;
      bits = 1;
    }
  }
  return parts.join('|');
}

export function styleContentKey(styleInput = {}) {
  return guardedPublic('styleContentKey', () => styleContentKeyImpl(styleInput));
}

function styleContentKeyImpl(styleInput = {}) {
  if (styleInput == null) return '';
  if (!isPlainObject(styleInput)) fail('INVALID_TYPE', 'style: expected plain object');
  let keys;
  try {
    keys = Object.keys(styleInput);
  } catch {
    fail('INVALID_TYPE', 'style: expected plain object');
  }
  let keyCount = 0;
  let emitCount = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (guardedRead(styleInput, key) !== undefined) {
      if (key !== '__proto__') emitCount += 1;
      keys[keyCount] = key;
      keyCount += 1;
    }
  }
  keys.length = keyCount;
  if (keyCount === 0) return '';
  sortContentKeys(keys, keyCount);

  const chunkCount = emitCount === 0 ? 0 : ((emitCount + 24) / 25) | 0;
  const parts = new Array(chunkCount + emitCount * 2);
  let emitted = 0;
  let p = chunkCount;
  let c = 0;
  let bits = 1;
  for (let i = 0; i < keyCount; i += 1) {
    const key = keys[i];
    if (key.length === 0) fail('INVALID_STYLE_KEY', `style: invalid key '${key}'`);
    const value = guardedRead(styleInput, key);
    let tag;
    let token;
    if (value === null) {
      tag = 0;
      token = '';
    } else if (typeof value === 'string') {
      tag = 1;
      token = escapeContentToken(value);
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) fail('INVALID_STYLE_VALUE', `style.${key}: non-finite number ${value}`);
      tag = 2;
      token = value === 0 ? 0 : value;
    } else if (typeof value === 'boolean') {
      tag = 3;
      token = value ? '1' : '0';
    } else {
      fail('INVALID_STYLE_VALUE', `style.${key}: unsupported TaggedValue type ${typeof value}`);
    }
    if (key === '__proto__') continue;
    bits = bits * 4 + tag;
    parts[p] = escapeContentToken(key);
    parts[p + 1] = token;
    p += 2;
    emitted += 1;
    if (emitted % 25 === 0 || emitted === emitCount) {
      parts[c] = bits;
      c += 1;
      bits = 1;
    }
  }
  if (emitCount === 0) return '';
  return parts.join('|');
}

function writeTaggedValue(w, value, key) {
  if (value === null) {
    w.u8(0);
  } else if (typeof value === 'string') {
    w.u8(1);
    w.utf8(value);
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('INVALID_STYLE_VALUE', `style.${key}: non-finite number ${value}`);
    w.u8(2);
    w.f64(value);
  } else if (typeof value === 'boolean') {
    w.u8(3);
    w.u8(value ? 1 : 0);
  } else {
    fail('INVALID_STYLE_VALUE', `style.${key}: unsupported TaggedValue type ${typeof value}`);
  }
}

const FONT_SIGNATURE_STYLE_KEYS = Object.freeze([
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fontStretch',
  'letterSpacing',
  'wordSpacing',
  'textTransform',
  'fontVariantNumeric',
  'fontFeatureSettings',
  'fontKerning',
  'direction',
  'writingMode',
  'textOrientation',
  'unicodeBidi',
  'lang',
  'opticalSizing',
  'variationSettings',
  'synthesis',
]);

// Exact cache key for computeFontMetricsId(): computeFontMetricsKey() only consumes own enumerable
// string values of FONT_SIGNATURE_STYLE_KEYS (filterFontSignatureInputs drops non-strings). Equal keys
// therefore imply equal font metrics ids; differing keys may still hash-collide or normalize alike.
export function styleFontMetricsCacheKey(style = {}) {
  if (style === null || typeof style !== 'object') return '[]';
  const present = [];
  for (let i = 0; i < FONT_SIGNATURE_STYLE_KEYS.length; i += 1) {
    const key = FONT_SIGNATURE_STYLE_KEYS[i];
    let value;
    try {
      if (!contentKeyHasOwn.call(style, key) || !Object.prototype.propertyIsEnumerable.call(style, key)) continue;
      value = style[key];
    } catch {
      continue;
    }
    if (typeof value === 'string') present.push(key, value);
  }
  return JSON.stringify(present);
}

function encodeStyleRecordBytes(style, fontMetricsId) {
  const known = [];
  const extras = [];
  for (const key of Object.keys(style)) {
    const index = STYLE_FIELD_INDEX.get(key);
    if (index === undefined) extras.push([key, style[key]]);
    else known.push([index, key, style[key]]);
  }
  known.sort((a, b) => a[0] - b[0]);
  extras.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const w = new ByteWriter(32 + known.length * 12 + extras.length * 16);
  w.u8(STYLE_TYPED_MARKER);
  w.u8(STYLE_SCHEMA_REV);
  w.u32(fontMetricsId);
  w.varint(known.length);
  for (const [index, key, value] of known) {
    w.varint(index);
    writeTaggedValue(w, value, key);
  }
  w.varint(extras.length);
  for (const [key, value] of extras) {
    w.utf8(key);
    writeTaggedValue(w, value, key);
  }
  return w.finish().slice();
}

export function encodeStyleRecord(styleInput = {}, options = {}) {
  return guardedPublic('encodeStyleRecord', () => encodeStyleRecordImpl(styleInput, options));
}

function encodeStyleRecordImpl(styleInput = {}, options = {}) {
  const style = normalizeStyle(styleInput);
  const computed = computeFontMetricsId(style);
  let fontMetricsId;
  if (options == null || typeof options !== 'object') {
    fontMetricsId = computed;
    return encodeStyleRecordBytes(style, fontMetricsId);
  }
  let requestedFontMetricsId;
  try {
    requestedFontMetricsId = options.fontMetricsId;
  } catch {
    fail('INVALID_TYPE', 'style.fontMetricsId: options.fontMetricsId could not be read');
  }
  if (requestedFontMetricsId !== undefined) {
    fontMetricsId = assertU32(requestedFontMetricsId, 'style.fontMetricsId');
    const allowedEmptyZero = fontMetricsId === 0 && Object.keys(style).length === 0;
    if (fontMetricsId !== computed && !allowedEmptyZero) {
      fail(
        'FONT_METRICS_ID_MISMATCH',
        `style.fontMetricsId ${fontMetricsId} does not match computed canonical FontSignature FNV-1a32 ${computed}`,
      );
    }
  } else {
    fontMetricsId = computed;
  }
  return encodeStyleRecordBytes(style, fontMetricsId);
}

// Fast path for callers that already hold normalizeStyle() output: skips re-normalization and trusts
// a precomputed fontMetricsId (e.g. cached by styleFontMetricsCacheKey) when provided.
export function encodeNormalizedStyleRecord(style, fontMetricsId) {
  return guardedPublic('encodeNormalizedStyleRecord', () => encodeNormalizedStyleRecordImpl(style, fontMetricsId));
}

function encodeNormalizedStyleRecordImpl(style, fontMetricsId) {
  if (!isPlainObject(style)) fail('INVALID_TYPE', 'style: expected plain object');
  const resolved = fontMetricsId === undefined
    ? computeFontMetricsId(style)
    : assertU32(fontMetricsId, 'style.fontMetricsId');
  return encodeStyleRecordBytes(style, resolved);
}

export function normalizeFontMetrics(input, label = 'fontMetrics') {
  return guardedPublic('normalizeFontMetrics', () => normalizeFontMetricsImpl(input, label));
}

function normalizeFontMetricsImpl(input, label = 'fontMetrics') {
  label = safeLabelText(label, 'fontMetrics');
  if (input == null) return null;
  if (!isPlainObject(input)) fail('INVALID_TYPE', `${label}: expected object or null`);
  return {
    ascent: assertF32OrZero(pick(input, ['ascent']), `${label}.ascent`),
    descent: assertF32OrZero(pick(input, ['descent']), `${label}.descent`),
    strutAscent: assertF32OrZero(pick(input, ['strutAscent', 'strut_ascent']), `${label}.strutAscent`),
    normalLineHeight: optF32(pick(input, ['normalLineHeight', 'normal_line_height']), `${label}.normalLineHeight`),
    lineAscent: assertF32OrZero(pick(input, ['lineAscent', 'line_ascent']), `${label}.lineAscent`),
    lineBoxHeight: assertF32OrZero(pick(input, ['lineBoxHeight', 'line_box_height']), `${label}.lineBoxHeight`),
    primaryNormalLineHeight: optF32(pick(input, ['primaryNormalLineHeight', 'primary_normal_line_height']), `${label}.primaryNormalLineHeight`),
    primaryLineAscent: optF32(pick(input, ['primaryLineAscent', 'primary_line_ascent']), `${label}.primaryLineAscent`),
  };
}

function writeFontMetrics(w, metrics) {
  if (metrics === null) {
    w.u8(0);
    return;
  }
  w.u8(1);
  w.f32(metrics.ascent);
  w.f32(metrics.descent);
  w.f32(metrics.strutAscent);
  if (metrics.normalLineHeight == null) w.u8(0);
  else { w.u8(1); w.f32(metrics.normalLineHeight); }
  w.f32(metrics.lineAscent);
  w.f32(metrics.lineBoxHeight);
  if (metrics.primaryNormalLineHeight == null) w.u8(0);
  else { w.u8(1); w.f32(metrics.primaryNormalLineHeight); }
  if (metrics.primaryLineAscent == null) w.u8(0);
  else { w.u8(1); w.f32(metrics.primaryLineAscent); }
}

export function normalizeTextMetrics(input, label = 'textMetrics') {
  return guardedPublic('normalizeTextMetrics', () => normalizeTextMetricsImpl(input, label));
}

function normalizeTextMetricsImpl(input, label = 'textMetrics') {
  label = safeLabelText(label, 'textMetrics');
  if (input == null) return null;
  if (!isPlainObject(input)) fail('INVALID_TYPE', `${label}: expected object or null`);
  return {
    width: assertF32OrZero(pick(input, ['width']), `${label}.width`),
    ascent: assertF32OrZero(pick(input, ['ascent']), `${label}.ascent`),
    descent: assertF32OrZero(pick(input, ['descent']), `${label}.descent`),
    normalLineHeight: optF32(pick(input, ['normalLineHeight', 'normal_line_height']), `${label}.normalLineHeight`),
    xHeight: assertF32OrZero(pick(input, ['xHeight', 'x_height']), `${label}.xHeight`),
    strutAscent: assertF32OrZero(pick(input, ['strutAscent', 'strut_ascent']), `${label}.strutAscent`),
    lineAscent: assertF32OrZero(pick(input, ['lineAscent', 'line_ascent']), `${label}.lineAscent`),
    lineBoxHeight: assertF32OrZero(pick(input, ['lineBoxHeight', 'line_box_height']), `${label}.lineBoxHeight`),
  };
}

function writeTextMetrics(w, metrics) {
  w.f32(metrics.width);
  w.f32(metrics.ascent);
  w.f32(metrics.descent);
  if (metrics.normalLineHeight == null) w.u8(0);
  else { w.u8(1); w.f32(metrics.normalLineHeight); }
  w.f32(metrics.xHeight);
  w.f32(metrics.strutAscent);
  w.f32(metrics.lineAscent);
  w.f32(metrics.lineBoxHeight);
}

function normalizeOptF32Array(input, label) {
  if (input == null) return null;
  if (!Array.isArray(input) && !(input instanceof Float32Array)) {
    fail('INVALID_TYPE', `${label}: expected array of finite numbers or null`);
  }
  const out = new Array(input.length);
  for (let i = 0; i < input.length; i += 1) out[i] = assertF32(input[i], `${label}[${i}]`);
  return out;
}

export function normalizeFirstLineText(input, label = 'firstLine') {
  return guardedPublic('normalizeFirstLineText', () => normalizeFirstLineTextImpl(input, label));
}

function normalizeFirstLineTextImpl(input, label = 'firstLine') {
  label = safeLabelText(label, 'firstLine');
  if (input == null) return null;
  if (!isPlainObject(input)) fail('INVALID_TYPE', `${label}: expected object or null`);
  return {
    width: assertF32OrZero(pick(input, ['width']), `${label}.width`),
    ascent: assertF32OrZero(pick(input, ['ascent']), `${label}.ascent`),
    descent: assertF32OrZero(pick(input, ['descent']), `${label}.descent`),
    normalLineHeight: optF32(pick(input, ['normalLineHeight', 'normal_line_height']), `${label}.normalLineHeight`),
    trimWidth: optF32(pick(input, ['trimWidth', 'trim_width']), `${label}.trimWidth`),
    strutAscent: assertF32OrZero(pick(input, ['strutAscent', 'strut_ascent']), `${label}.strutAscent`),
    naturalLineHeight: optF32(pick(input, ['naturalLineHeight', 'natural_line_height']), `${label}.naturalLineHeight`),
    lineAscent: assertF32OrZero(pick(input, ['lineAscent', 'line_ascent']), `${label}.lineAscent`),
    lineBoxHeight: assertF32OrZero(pick(input, ['lineBoxHeight', 'line_box_height']), `${label}.lineBoxHeight`),
    advances: normalizeOptF32Array(pick(input, ['advances']), `${label}.advances`),
  };
}

function writeFirstLineText(w, firstLine) {
  w.f32(firstLine.width);
  w.f32(firstLine.ascent);
  w.f32(firstLine.descent);
  if (firstLine.normalLineHeight == null) w.u8(0);
  else { w.u8(1); w.f32(firstLine.normalLineHeight); }
  if (firstLine.trimWidth == null) w.u8(0);
  else { w.u8(1); w.f32(firstLine.trimWidth); }
  w.f32(firstLine.strutAscent);
  if (firstLine.naturalLineHeight == null) w.u8(0);
  else { w.u8(1); w.f32(firstLine.naturalLineHeight); }
  w.f32(firstLine.lineAscent);
  w.f32(firstLine.lineBoxHeight);
  if (firstLine.advances == null) {
    w.u8(0);
  } else {
    w.u8(1);
    w.varint(firstLine.advances.length);
    for (const value of firstLine.advances) w.f32(value);
  }
}

// M320 cold path: exact sniff + rebuild for a bundle that is already the
// output of normalizeTextBundle() (buildTextBundleFromShaped shape). Returns
// a fresh canonical bundle (exactly the five normalized keys, nested objects
// rebuilt) or null, so bytes, content keys, output shape and error behaviour
// are unchanged and extra or inherited keys and shared references never leak
// through. True only when every field normalizeTextBundle would read is an OWN
// DATA property in canonical form: f32-stable numbers, no -0, canonical
// metrics objects with every field own (or null where allowed), inline entries
// with the full canonical field set, advances as dense arrays of f32-stable
// numbers. Anything else returns null and the caller takes the canonical
// normalizeTextBundle path.
//
// M327: fields are probed with getOwnPropertyDescriptor and the descriptor
// values feed the rebuild directly, so an accessor-backed field bails out with
// ZERO property reads in a single pass. A getter-backed input must take the
// legacy path untouched, otherwise the sniff's reads change getter read
// order/count relative to legacy normalizeTextBundle (which
// textBundleContentKey's read sequence is pinned against).
//
// M327 R3 (review P2-1/P2-2): the descriptor pass costs more than a plain
// read per advances element, and any pre-pass (size gate included) risks
// touching accessor fields — including an accessor `Symbol.toStringTag` via
// isPlainObject — before legacy runs. Measuring showed no bundle shape where
// gate+sniff reliably beats legacy, so normalizeTextBundle no longer calls
// the sniff at all: it always takes the canonical path below, which is
// getter-order-correct by construction (pinned by
// textBundleContentKey's read sequence) and at legacy baseline cost for
// every shape. isAlreadyNormalizedBundleForMount keeps its size-independent,
// zero-getter-read semantics for the M320 tests and explicit callers.
const SNIFF_ACCESSOR = Symbol('sniffAccessor');
const SNIFF_INVALID = Symbol('sniffInvalid');

function sniffOwnDataField(obj, key) {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (desc === undefined) return undefined;
  return 'value' in desc ? desc.value : SNIFF_ACCESSOR;
}

function isF32StableNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && Math.fround(v) === v;
}

function isCanonicalF32(v) {
  return isF32StableNumber(v) && !Object.is(v, -0);
}

function isSniffOptionalF32(v) {
  return v !== undefined && (v === null || isCanonicalF32(v));
}

function sniffCanonicalAdvancesArray(adv) {
  if (adv === null) return null;
  if (!Array.isArray(adv)) return SNIFF_INVALID;
  const len = adv.length;
  const out = new Array(len);
  for (let i = 0; i < len; i += 1) {
    const v = sniffOwnDataField(adv, i);
    if (!isCanonicalF32(v)) return SNIFF_INVALID;
    out[i] = v;
  }
  return out;
}

function sniffCanonicalFontMetrics(fm) {
  if (fm === null) return null;
  if (!isPlainObject(fm)) return SNIFF_INVALID;
  const ascent = sniffOwnDataField(fm, 'ascent');
  if (!isCanonicalF32(ascent)) return SNIFF_INVALID;
  const descent = sniffOwnDataField(fm, 'descent');
  if (!isCanonicalF32(descent)) return SNIFF_INVALID;
  const strutAscent = sniffOwnDataField(fm, 'strutAscent');
  if (!isCanonicalF32(strutAscent)) return SNIFF_INVALID;
  const normalLineHeight = sniffOwnDataField(fm, 'normalLineHeight');
  if (!isSniffOptionalF32(normalLineHeight)) return SNIFF_INVALID;
  const lineAscent = sniffOwnDataField(fm, 'lineAscent');
  if (!isCanonicalF32(lineAscent)) return SNIFF_INVALID;
  const lineBoxHeight = sniffOwnDataField(fm, 'lineBoxHeight');
  if (!isCanonicalF32(lineBoxHeight)) return SNIFF_INVALID;
  const primaryNormalLineHeight = sniffOwnDataField(fm, 'primaryNormalLineHeight');
  if (!isSniffOptionalF32(primaryNormalLineHeight)) return SNIFF_INVALID;
  const primaryLineAscent = sniffOwnDataField(fm, 'primaryLineAscent');
  if (!isSniffOptionalF32(primaryLineAscent)) return SNIFF_INVALID;
  return {
    ascent,
    descent,
    strutAscent,
    normalLineHeight,
    lineAscent,
    lineBoxHeight,
    primaryNormalLineHeight,
    primaryLineAscent,
  };
}

function sniffCanonicalTextMetrics(tm) {
  if (tm === null) return null;
  if (!isPlainObject(tm)) return SNIFF_INVALID;
  const width = sniffOwnDataField(tm, 'width');
  if (!isCanonicalF32(width)) return SNIFF_INVALID;
  const ascent = sniffOwnDataField(tm, 'ascent');
  if (!isCanonicalF32(ascent)) return SNIFF_INVALID;
  const descent = sniffOwnDataField(tm, 'descent');
  if (!isCanonicalF32(descent)) return SNIFF_INVALID;
  const normalLineHeight = sniffOwnDataField(tm, 'normalLineHeight');
  if (!isSniffOptionalF32(normalLineHeight)) return SNIFF_INVALID;
  const xHeight = sniffOwnDataField(tm, 'xHeight');
  if (!isCanonicalF32(xHeight)) return SNIFF_INVALID;
  const strutAscent = sniffOwnDataField(tm, 'strutAscent');
  if (!isCanonicalF32(strutAscent)) return SNIFF_INVALID;
  const lineAscent = sniffOwnDataField(tm, 'lineAscent');
  if (!isCanonicalF32(lineAscent)) return SNIFF_INVALID;
  const lineBoxHeight = sniffOwnDataField(tm, 'lineBoxHeight');
  if (!isCanonicalF32(lineBoxHeight)) return SNIFF_INVALID;
  return { width, ascent, descent, normalLineHeight, xHeight, strutAscent, lineAscent, lineBoxHeight };
}

function sniffCanonicalFirstLine(fl) {
  if (fl === null) return null;
  if (!isPlainObject(fl)) return SNIFF_INVALID;
  const width = sniffOwnDataField(fl, 'width');
  if (!isCanonicalF32(width)) return SNIFF_INVALID;
  const ascent = sniffOwnDataField(fl, 'ascent');
  if (!isCanonicalF32(ascent)) return SNIFF_INVALID;
  const descent = sniffOwnDataField(fl, 'descent');
  if (!isCanonicalF32(descent)) return SNIFF_INVALID;
  const normalLineHeight = sniffOwnDataField(fl, 'normalLineHeight');
  if (!isSniffOptionalF32(normalLineHeight)) return SNIFF_INVALID;
  const trimWidth = sniffOwnDataField(fl, 'trimWidth');
  if (!isSniffOptionalF32(trimWidth)) return SNIFF_INVALID;
  const strutAscent = sniffOwnDataField(fl, 'strutAscent');
  if (!isCanonicalF32(strutAscent)) return SNIFF_INVALID;
  const naturalLineHeight = sniffOwnDataField(fl, 'naturalLineHeight');
  if (!isSniffOptionalF32(naturalLineHeight)) return SNIFF_INVALID;
  const lineAscent = sniffOwnDataField(fl, 'lineAscent');
  if (!isCanonicalF32(lineAscent)) return SNIFF_INVALID;
  const lineBoxHeight = sniffOwnDataField(fl, 'lineBoxHeight');
  if (!isCanonicalF32(lineBoxHeight)) return SNIFF_INVALID;
  const advancesField = sniffOwnDataField(fl, 'advances');
  if (advancesField === undefined) return SNIFF_INVALID;
  const advances = sniffCanonicalAdvancesArray(advancesField);
  if (advances === SNIFF_INVALID) return SNIFF_INVALID;
  return {
    width,
    ascent,
    descent,
    normalLineHeight,
    trimWidth,
    strutAscent,
    naturalLineHeight,
    lineAscent,
    lineBoxHeight,
    advances,
  };
}

function sniffCanonicalInlineEntry(entry) {
  if (!isPlainObject(entry)) return SNIFF_INVALID;
  const kind = sniffOwnDataField(entry, 'kind');
  if (kind === 'element') {
    const nodeId = sniffOwnDataField(entry, 'nodeId');
    if (!(Number.isInteger(nodeId) && nodeId >= 1 && nodeId <= MAX_NODE_ID)) return SNIFF_INVALID;
    return { kind: 'element', nodeId };
  }
  if (kind !== 'text') return SNIFF_INVALID;
  const width = sniffOwnDataField(entry, 'width');
  if (!isCanonicalF32(width)) return SNIFF_INVALID;
  const ascent = sniffOwnDataField(entry, 'ascent');
  if (!isCanonicalF32(ascent)) return SNIFF_INVALID;
  const descent = sniffOwnDataField(entry, 'descent');
  if (!isCanonicalF32(descent)) return SNIFF_INVALID;
  const normalLineHeight = sniffOwnDataField(entry, 'normalLineHeight');
  if (!isSniffOptionalF32(normalLineHeight)) return SNIFF_INVALID;
  const trimWidth = sniffOwnDataField(entry, 'trimWidth');
  if (!isSniffOptionalF32(trimWidth)) return SNIFF_INVALID;
  const strutAscent = sniffOwnDataField(entry, 'strutAscent');
  if (!isCanonicalF32(strutAscent)) return SNIFF_INVALID;
  const text = sniffOwnDataField(entry, 'text');
  if (text === undefined || (text !== null && typeof text !== 'string')) return SNIFF_INVALID;
  const textOffset = sniffOwnDataField(entry, 'textOffset');
  if (textOffset === undefined) return SNIFF_INVALID;
  if (textOffset !== null && !(Number.isInteger(textOffset) && textOffset >= 0 && textOffset <= 0xffffffff && !Object.is(textOffset, -0))) return SNIFF_INVALID;
  const advancesField = sniffOwnDataField(entry, 'advances');
  if (advancesField === undefined) return SNIFF_INVALID;
  const advances = sniffCanonicalAdvancesArray(advancesField);
  if (advances === SNIFF_INVALID) return SNIFF_INVALID;
  const lineAscent = sniffOwnDataField(entry, 'lineAscent');
  if (!isCanonicalF32(lineAscent)) return SNIFF_INVALID;
  const lineBoxHeight = sniffOwnDataField(entry, 'lineBoxHeight');
  if (!isCanonicalF32(lineBoxHeight)) return SNIFF_INVALID;
  const advanceOnly = sniffOwnDataField(entry, 'advanceOnly');
  if (advanceOnly !== true && advanceOnly !== false) return SNIFF_INVALID;
  const naturalLineHeight = sniffOwnDataField(entry, 'naturalLineHeight');
  if (!isSniffOptionalF32(naturalLineHeight)) return SNIFF_INVALID;
  // buildTextBundleFromShaped omits firstLine; normalize adds null. But
  // normalizeInlineEntry reads the snake_case first_line alias via pick, so
  // any defined own alias must take the canonical path instead.
  let firstLine = null;
  if (contentKeyHasOwn.call(entry, 'firstLine')) {
    const firstLineField = sniffOwnDataField(entry, 'firstLine');
    if (firstLineField === undefined) {
      if (contentKeyHasOwn.call(entry, 'first_line') && sniffOwnDataField(entry, 'first_line') !== undefined) return SNIFF_INVALID;
    } else {
      firstLine = sniffCanonicalFirstLine(firstLineField);
      if (firstLine === SNIFF_INVALID) return SNIFF_INVALID;
    }
  } else if (contentKeyHasOwn.call(entry, 'first_line') && sniffOwnDataField(entry, 'first_line') !== undefined) {
    return SNIFF_INVALID;
  }
  return {
    kind: 'text',
    width,
    ascent,
    descent,
    normalLineHeight,
    trimWidth,
    strutAscent,
    text,
    textOffset,
    advances,
    lineAscent,
    lineBoxHeight,
    advanceOnly,
    naturalLineHeight,
    firstLine,
  };
}

function sniffCanonicalBundle(input) {
  if (!isPlainObject(input)) return null;
  const text = sniffOwnDataField(input, 'text');
  if (typeof text !== 'string') return null;
  const textMetricsField = sniffOwnDataField(input, 'textMetrics');
  if (textMetricsField === undefined) return null;
  const textMetrics = sniffCanonicalTextMetrics(textMetricsField);
  if (textMetrics === SNIFF_INVALID) return null;
  const fontMetricsField = sniffOwnDataField(input, 'fontMetrics');
  if (fontMetricsField === undefined) return null;
  const fontMetrics = sniffCanonicalFontMetrics(fontMetricsField);
  if (fontMetrics === SNIFF_INVALID) return null;
  const metricsRev = sniffOwnDataField(input, 'metricsRev');
  if (!(Number.isInteger(metricsRev) && metricsRev >= 0 && metricsRev <= 0xffffffff && !Object.is(metricsRev, -0))) return null;
  const inlineField = sniffOwnDataField(input, 'inline');
  let inline = null;
  if (inlineField !== null) {
    if (!Array.isArray(inlineField)) return null;
    const len = inlineField.length;
    inline = new Array(len);
    for (let i = 0; i < len; i += 1) {
      const entry = sniffCanonicalInlineEntry(sniffOwnDataField(inlineField, i));
      if (entry === SNIFF_INVALID) return null;
      inline[i] = entry;
    }
  }
  return { text, inline, textMetrics, fontMetrics, metricsRev };
}

export function isAlreadyNormalizedBundleForMount(input) {
  try {
    return sniffCanonicalBundle(input) !== null;
  } catch {
    return false;
  }
}

function normalizeInlineAdvanceOnly(raw, label) {
  if (raw === undefined) return false;
  return assertBoolean(raw, label);
}

function normalizeInlineEntry(input, index) {
  const label = `inline[${index}]`;
  if (!isPlainObject(input)) fail('INVALID_TYPE', `${label}: expected object`);
  const rawKind = pick(input, ['kind', 'type']);
  let kind;
  if (rawKind === undefined) kind = pick(input, ['nodeId', 'node_id']) !== undefined ? 'element' : 'text';
  else if (rawKind === 0 || rawKind === 'text' || rawKind === 'Text') kind = 'text';
  else if (rawKind === 1 || rawKind === 'element' || rawKind === 'Element') kind = 'element';
  else fail('INVALID_ENUM', `${label}.kind: expected 'text'/'element' or 0/1, got ${safeJsonText(rawKind)}`);
  if (kind === 'element') {
    const nodeId = assertNodeId(pick(input, ['nodeId', 'node_id', 'id']), `${label}.nodeId`);
    return { kind: 'element', nodeId };
  }
  return {
    kind: 'text',
    width: assertF32OrZero(pick(input, ['width']), `${label}.width`),
    ascent: assertF32OrZero(pick(input, ['ascent']), `${label}.ascent`),
    descent: assertF32OrZero(pick(input, ['descent']), `${label}.descent`),
    normalLineHeight: optF32(pick(input, ['normalLineHeight', 'normal_line_height']), `${label}.normalLineHeight`),
    trimWidth: optF32(pick(input, ['trimWidth', 'trim_width']), `${label}.trimWidth`),
    strutAscent: assertF32OrZero(pick(input, ['strutAscent', 'strut_ascent']), `${label}.strutAscent`),
    text: normalizeOptString(pick(input, ['text']), `${label}.text`),
    textOffset: assertOptU32(pick(input, ['textOffset', 'text_offset']), `${label}.textOffset`),
    advances: normalizeOptF32Array(pick(input, ['advances']), `${label}.advances`),
    lineAscent: assertF32OrZero(pick(input, ['lineAscent', 'line_ascent']), `${label}.lineAscent`),
    lineBoxHeight: assertF32OrZero(pick(input, ['lineBoxHeight', 'line_box_height']), `${label}.lineBoxHeight`),
    advanceOnly: normalizeInlineAdvanceOnly(pick(input, ['advanceOnly', 'advance_only']), `${label}.advanceOnly`),
    naturalLineHeight: optF32(pick(input, ['naturalLineHeight', 'natural_line_height']), `${label}.naturalLineHeight`),
    firstLine: normalizeFirstLineText(pick(input, ['firstLine', 'first_line']), `${label}.firstLine`),
  };
}

function normalizeOptString(value, label) {
  if (value == null) return null;
  return assertString(value, label);
}

function writeInlineEntry(w, entry) {
  if (entry === null || entry === undefined || typeof entry !== 'object') {
    fail('INVALID_TYPE', 'textBundle.inline: sparse inline array hole is not a valid inline entry');
  }
  if (entry.kind === 'element') {
    w.u8(1);
    w.varint(entry.nodeId);
    return;
  }
  w.u8(0);
  w.f32(entry.width);
  w.f32(entry.ascent);
  w.f32(entry.descent);
  if (entry.normalLineHeight == null) w.u8(0);
  else { w.u8(1); w.f32(entry.normalLineHeight); }
  if (entry.trimWidth == null) w.u8(0);
  else { w.u8(1); w.f32(entry.trimWidth); }
  w.f32(entry.strutAscent);
  if (entry.text == null) w.u8(0);
  else { w.u8(1); w.utf8(entry.text); }
  if (entry.textOffset == null) w.u8(0);
  else { w.u8(1); w.varint(entry.textOffset); }
  if (entry.advances == null) {
    w.u8(0);
  } else {
    w.u8(1);
    w.varint(entry.advances.length);
    for (const value of entry.advances) w.f32(value);
  }
  w.f32(entry.lineAscent);
  w.f32(entry.lineBoxHeight);
  w.u8(entry.advanceOnly ? 1 : 0);
  if (entry.naturalLineHeight == null) w.u8(0);
  else { w.u8(1); w.f32(entry.naturalLineHeight); }
  if (entry.firstLine == null) {
    w.u8(0);
  } else {
    w.u8(1);
    writeFirstLineText(w, entry.firstLine);
  }
}

export function normalizeTextBundle(input = {}) {
  return guardedPublic('normalizeTextBundle', () => normalizeTextBundleImpl(input));
}

function normalizeTextBundleImpl(input = {}) {
  if (input == null) input = {};
  if (!isPlainObject(input)) fail('INVALID_TYPE', 'textBundle: expected plain object');
  // M327 R3: no descriptor sniff pre-pass on this path (see the sniff block
  // above). The canonical path below reads fields in legacy order, so getter
  // read order/counts and cost stay at the pre-M320 baseline for every shape.
  const textRaw = pick(input, ['text']);
  const text = textRaw === undefined ? '' : assertString(textRaw, 'textBundle.text');
  const inlineRaw = pick(input, ['inline']);
  let inline = null;
  if (inlineRaw != null) {
    if (!Array.isArray(inlineRaw)) fail('INVALID_TYPE', 'textBundle.inline: expected array or null');
    inline = new Array(inlineRaw.length);
    for (let index = 0; index < inlineRaw.length; index += 1) {
      if (!(index in inlineRaw)) continue;
      inline[index] = normalizeInlineEntry(inlineRaw[index], index);
    }
  }
  const metricsRevRaw = pick(input, ['metricsRev', 'metrics_rev']);
  return {
    text,
    inline,
    textMetrics: normalizeTextMetrics(pick(input, ['textMetrics', 'text_metrics']), 'textBundle.textMetrics'),
    fontMetrics: normalizeFontMetrics(pick(input, ['fontMetrics', 'font_metrics']), 'textBundle.fontMetrics'),
    metricsRev: metricsRevRaw === undefined ? 0 : assertU32(metricsRevRaw, 'textBundle.metricsRev'),
  };
}

function contentF32(value, label, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('INVALID_NUMBER', `${label}.${field}: expected finite number, got ${typeof value === 'number' ? String(value) : typeof value}`);
  }
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) fail('OUT_OF_RANGE', `${label}.${field}: value ${value} overflows f32`);
  return rounded === 0 ? 0 : rounded;
}

function contentF32OrZero(value, label, field) {
  return value == null ? 0 : contentF32(value, label, field);
}

function writeContentOptF32(parts, p, value, label, field) {
  parts[p] = value == null ? 'n' : contentF32(value, label, field);
}

function writeContentAdvances(parts, p, input, label, field) {
  if (input == null) {
    parts[p] = 'n';
    return p + 1;
  }
  if (!Array.isArray(input) && !(input instanceof Float32Array)) {
    fail('INVALID_TYPE', `${label}.${field}: expected array of finite numbers or null`);
  }
  parts[p] = 'a';
  parts[p + 1] = input.length;
  p += 2;
  for (let i = 0; i < input.length; i += 1) {
    const value = input[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      fail('INVALID_NUMBER', `${label}.${field}[${i}]: expected finite number, got ${typeof value === 'number' ? String(value) : typeof value}`);
    }
    const rounded = Math.fround(value);
    if (!Number.isFinite(rounded)) fail('OUT_OF_RANGE', `${label}.${field}[${i}]: value ${value} overflows f32`);
    parts[p] = rounded === 0 ? 0 : rounded;
    p += 1;
  }
  return p;
}

function writeContentFirstLineHead(parts, p, input, label) {
  if (input == null) {
    parts[p] = 'n';
    return p + 1;
  }
  if (!isPlainObject(input)) fail('INVALID_TYPE', `${label}.firstLine: expected object or null`);
  parts[p] = 'f';
  parts[p + 1] = contentF32OrZero(ownContentField(input, 'width'), label, 'firstLine.width');
  parts[p + 2] = contentF32OrZero(ownContentField(input, 'ascent'), label, 'firstLine.ascent');
  parts[p + 3] = contentF32OrZero(ownContentField(input, 'descent'), label, 'firstLine.descent');
  p += 4;
  writeContentOptF32(parts, p, pickContentField2(input, 'normalLineHeight', 'normal_line_height'), label, 'firstLine.normalLineHeight');
  writeContentOptF32(parts, p + 1, pickContentField2(input, 'trimWidth', 'trim_width'), label, 'firstLine.trimWidth');
  parts[p + 2] = contentF32OrZero(pickContentField2(input, 'strutAscent', 'strut_ascent'), label, 'firstLine.strutAscent');
  p += 3;
  writeContentOptF32(parts, p, pickContentField2(input, 'naturalLineHeight', 'natural_line_height'), label, 'firstLine.naturalLineHeight');
  parts[p + 1] = contentF32OrZero(pickContentField2(input, 'lineAscent', 'line_ascent'), label, 'firstLine.lineAscent');
  parts[p + 2] = contentF32OrZero(pickContentField2(input, 'lineBoxHeight', 'line_box_height'), label, 'firstLine.lineBoxHeight');
  return p + 3;
}

function growContentParts(parts, p, extra) {
  let nextCap = parts.length * 2 + 16;
  while (nextCap < p + extra) nextCap *= 2;
  const next = new Array(nextCap);
  for (let i = 0; i < p; i += 1) next[i] = parts[i];
  return next;
}

export function textBundleContentKey(input = {}) {
  return guardedPublic('textBundleContentKey', () => textBundleContentKeyImpl(input));
}

function textBundleContentKeyImpl(input = {}) {
  if (input == null) input = EMPTY_BUNDLE_INPUT;
  if (!isPlainObject(input)) fail('INVALID_TYPE', 'textBundle: expected plain object');
  const textRaw = ownContentField(input, 'text');
  const text = textRaw === undefined ? '' : assertString(textRaw, 'textBundle.text');
  const inlineRaw = ownContentField(input, 'inline');
  const inlineLen = inlineRaw == null ? 0 : (Array.isArray(inlineRaw) ? inlineRaw.length : -1);
  if (inlineRaw != null && inlineLen < 0) fail('INVALID_TYPE', 'textBundle.inline: expected array or null');

  const tmPossible = contentKeyHasOwn.call(input, 'textMetrics') || contentKeyHasOwn.call(input, 'text_metrics');
  const fmPossible = contentKeyHasOwn.call(input, 'fontMetrics') || contentKeyHasOwn.call(input, 'font_metrics');
  const tailCap = (tmPossible ? 9 : 1) + (fmPossible ? 9 : 1) + 1;
  const inlineCapLen = inlineLen > 0 && inlineLen < 100000 ? inlineLen : 0;
  const cap = inlineRaw == null ? 2 + tailCap + 1 : 4 + tailCap + inlineCapLen * 26 + 8;

  let parts = new Array(cap);
  let p = 0;
  parts[p] = escapeContentToken(text);
  p += 1;
  if (inlineRaw == null) {
    parts[p] = 'n';
    p += 1;
  } else {
    parts[p] = 'a';
    parts[p + 1] = inlineLen;
    p += 2;
    for (let i = 0; i < inlineLen; i += 1) {
      if (!(i in inlineRaw)) {
        parts[p] = 'h';
        p += 1;
        continue;
      }
      const entry = inlineRaw[i];
      const label = `inline[${i}]`;
      if (!isPlainObject(entry)) fail('INVALID_TYPE', `${label}: expected object`);
      const rawKind = pickContentField2(entry, 'kind', 'type');
      let kind;
      if (rawKind === undefined) kind = pickContentField2(entry, 'nodeId', 'node_id') !== undefined ? 'element' : 'text';
      else if (rawKind === 0 || rawKind === 'text' || rawKind === 'Text') kind = 'text';
      else if (rawKind === 1 || rawKind === 'element' || rawKind === 'Element') kind = 'element';
      else fail('INVALID_ENUM', `${label}.kind: expected 'text'/'element' or 0/1, got ${safeJsonText(rawKind)}`);
      if (kind === 'element') {
        parts[p] = 'e';
        parts[p + 1] = assertNodeId(pickContentField3(entry, 'nodeId', 'node_id', 'id'), `${label}.nodeId`);
        p += 2;
        continue;
      }
      parts[p] = 't';
      parts[p + 1] = contentF32OrZero(ownContentField(entry, 'width'), label, 'width');
      parts[p + 2] = contentF32OrZero(ownContentField(entry, 'ascent'), label, 'ascent');
      parts[p + 3] = contentF32OrZero(ownContentField(entry, 'descent'), label, 'descent');
      p += 4;
      writeContentOptF32(parts, p, pickContentField2(entry, 'normalLineHeight', 'normal_line_height'), label, 'normalLineHeight');
      writeContentOptF32(parts, p + 1, pickContentField2(entry, 'trimWidth', 'trim_width'), label, 'trimWidth');
      parts[p + 2] = contentF32OrZero(pickContentField2(entry, 'strutAscent', 'strut_ascent'), label, 'strutAscent');
      p += 3;
      const entryText = ownContentField(entry, 'text');
      if (entryText == null) {
        parts[p] = 'n';
        p += 1;
      } else {
        parts[p] = 's';
        parts[p + 1] = escapeContentToken(assertString(entryText, `${label}.text`));
        p += 2;
      }
      const textOffset = pickContentField2(entry, 'textOffset', 'text_offset');
      parts[p] = textOffset == null ? 'n' : assertU32(textOffset, `${label}.textOffset`);
      p += 1;
      const adv = ownContentField(entry, 'advances');
      const advLen = adv != null && (Array.isArray(adv) || adv instanceof Float32Array) ? adv.length : 0;
      if (p + advLen + 8 > parts.length) parts = growContentParts(parts, p, advLen + 8);
      p = writeContentAdvances(parts, p, adv, label, 'advances');
      parts[p] = contentF32OrZero(pickContentField2(entry, 'lineAscent', 'line_ascent'), label, 'lineAscent');
      parts[p + 1] = contentF32OrZero(pickContentField2(entry, 'lineBoxHeight', 'line_box_height'), label, 'lineBoxHeight');
      p += 2;
      const aoRaw = pickContentField2(entry, 'advanceOnly', 'advance_only');
      parts[p] = aoRaw === undefined ? '0' : assertBoolean(aoRaw, `${label}.advanceOnly`) ? '1' : '0';
      p += 1;
      writeContentOptF32(parts, p, pickContentField2(entry, 'naturalLineHeight', 'natural_line_height'), label, 'naturalLineHeight');
      p += 1;
      const fl = pickContentField2(entry, 'firstLine', 'first_line');
      if (p + 12 > parts.length) parts = growContentParts(parts, p, 12);
      p = writeContentFirstLineHead(parts, p, fl, label);
      if (fl !== null && fl !== undefined) {
        const flAdv = ownContentField(fl, 'advances');
        const flAdvLen = Array.isArray(flAdv) || flAdv instanceof Float32Array ? flAdv.length : 0;
        if (p + flAdvLen + 4 > parts.length) parts = growContentParts(parts, p, flAdvLen + 4);
        p = writeContentAdvances(parts, p, flAdv, label, 'firstLine.advances');
      }
    }
  }

  if (p + tailCap + 1 > parts.length) parts = growContentParts(parts, p, tailCap + 1);
  const metricsRevRaw = pickContentField2(input, 'metricsRev', 'metrics_rev');
  const tm = pickContentField2(input, 'textMetrics', 'text_metrics');
  if (tm == null) {
    parts[p] = 'n';
    p += 1;
  } else {
    const tmLabel = 'textBundle.textMetrics';
    if (!isPlainObject(tm)) fail('INVALID_TYPE', `${tmLabel}: expected object or null`);
    parts[p] = 'm';
    parts[p + 1] = contentF32OrZero(ownContentField(tm, 'width'), tmLabel, 'width');
    parts[p + 2] = contentF32OrZero(ownContentField(tm, 'ascent'), tmLabel, 'ascent');
    parts[p + 3] = contentF32OrZero(ownContentField(tm, 'descent'), tmLabel, 'descent');
    p += 4;
    writeContentOptF32(parts, p, pickContentField2(tm, 'normalLineHeight', 'normal_line_height'), tmLabel, 'normalLineHeight');
    parts[p + 1] = contentF32OrZero(pickContentField2(tm, 'xHeight', 'x_height'), tmLabel, 'xHeight');
    parts[p + 2] = contentF32OrZero(pickContentField2(tm, 'strutAscent', 'strut_ascent'), tmLabel, 'strutAscent');
    parts[p + 3] = contentF32OrZero(pickContentField2(tm, 'lineAscent', 'line_ascent'), tmLabel, 'lineAscent');
    parts[p + 4] = contentF32OrZero(pickContentField2(tm, 'lineBoxHeight', 'line_box_height'), tmLabel, 'lineBoxHeight');
    p += 5;
  }

  const fm = pickContentField2(input, 'fontMetrics', 'font_metrics');
  if (fm == null) {
    parts[p] = 'n';
    p += 1;
  } else {
    const fmLabel = 'textBundle.fontMetrics';
    if (!isPlainObject(fm)) fail('INVALID_TYPE', `${fmLabel}: expected object or null`);
    parts[p] = 'm';
    parts[p + 1] = contentF32OrZero(ownContentField(fm, 'ascent'), fmLabel, 'ascent');
    parts[p + 2] = contentF32OrZero(ownContentField(fm, 'descent'), fmLabel, 'descent');
    parts[p + 3] = contentF32OrZero(pickContentField2(fm, 'strutAscent', 'strut_ascent'), fmLabel, 'strutAscent');
    p += 4;
    writeContentOptF32(parts, p, pickContentField2(fm, 'normalLineHeight', 'normal_line_height'), fmLabel, 'normalLineHeight');
    parts[p + 1] = contentF32OrZero(pickContentField2(fm, 'lineAscent', 'line_ascent'), fmLabel, 'lineAscent');
    parts[p + 2] = contentF32OrZero(pickContentField2(fm, 'lineBoxHeight', 'line_box_height'), fmLabel, 'lineBoxHeight');
    p += 3;
    writeContentOptF32(parts, p, pickContentField2(fm, 'primaryNormalLineHeight', 'primary_normal_line_height'), fmLabel, 'primaryNormalLineHeight');
    writeContentOptF32(parts, p + 1, pickContentField2(fm, 'primaryLineAscent', 'primary_line_ascent'), fmLabel, 'primaryLineAscent');
    p += 2;
  }

  parts[p] = metricsRevRaw === undefined ? 0 : assertU32(metricsRevRaw, 'textBundle.metricsRev');
  p += 1;
  parts.length = p;
  return parts.join('|');
}

function encodeTextBundleBytes(bundle) {
  const w = new ByteWriter(128);
  w.utf8(bundle.text);
  if (bundle.inline == null) {
    w.u8(0);
  } else {
    w.u8(1);
    w.varint(bundle.inline.length);
    for (const entry of bundle.inline) writeInlineEntry(w, entry);
  }
  if (bundle.textMetrics == null) {
    w.u8(0);
  } else {
    w.u8(1);
    writeTextMetrics(w, bundle.textMetrics);
  }
  writeFontMetrics(w, bundle.fontMetrics);
  w.u32(bundle.metricsRev);
  return w.finish().slice();
}

export function encodeTextBundle(bundleInput = {}) {
  return guardedPublic('encodeTextBundle', () => encodeTextBundleImpl(bundleInput));
}

function encodeTextBundleImpl(bundleInput = {}) {
  return encodeTextBundleBytes(normalizeTextBundle(bundleInput));
}

// Fast path for callers that already hold normalizeTextBundle() output (skips re-normalization).
export function encodeNormalizedTextBundle(bundle) {
  return guardedPublic('encodeNormalizedTextBundle', () => encodeNormalizedTextBundleImpl(bundle));
}

function encodeNormalizedTextBundleImpl(bundle) {
  if (!isPlainObject(bundle)) fail('INVALID_TYPE', 'textBundle: expected plain object');
  return encodeTextBundleBytes(bundle);
}

export function normalizeNodeRecord(input, path = 'node') {
  return guardedPublic('normalizeNodeRecord', () => normalizeNodeRecordImpl(input, path));
}

function normalizeNodeRecordImpl(input, path = 'node') {
  path = safeLabelText(path, 'node');
  if (!isPlainObject(input)) fail('INVALID_TYPE', `${path}: expected NodeRecord object`);
  const id = assertNodeId(pick(input, ['id', 'nodeId', 'node_id']), `${path}.id`);
  const parentRaw = pick(input, ['parentId', 'parent_id', 'parent']);
  let parentId = null;
  if (parentRaw !== undefined && parentRaw !== null && parentRaw !== ROOT_SENTINEL) {
    parentId = assertNodeId(parentRaw, `${path}.parentId`);
    if (parentId === id) fail('INVALID_NODE', `${path}: node ${id} cannot be its own parent`);
  }
  const orderRaw = pick(input, ['order']);
  const order = orderRaw === undefined ? 0 : assertU32(orderRaw, `${path}.order`);
  const styleId = assertRefId(pick(input, ['styleId', 'style_id']), `${path}.styleId`);
  const textRef = assertRefId(pick(input, ['textRef', 'textId', 'text_ref', 'text_id']), `${path}.textRef`);
  const tag = assertString(pick(input, ['tag']), `${path}.tag`);
  const colSpanRaw = pick(input, ['colSpan', 'col_span']);
  const rowSpanRaw = pick(input, ['rowSpan', 'row_span']);
  const colSpan = colSpanRaw === undefined ? 1 : assertU32(colSpanRaw, `${path}.colSpan`);
  const rowSpan = rowSpanRaw === undefined ? 1 : assertU32(rowSpanRaw, `${path}.rowSpan`);
  const intrinsicRaw = pick(input, ['intrinsic']);
  let intrinsic = null;
  if (intrinsicRaw != null) {
    if (!Array.isArray(intrinsicRaw) && !(intrinsicRaw instanceof Float32Array)) {
      fail('INVALID_TYPE', `${path}.intrinsic: expected [width, height] pair`);
    }
    if (intrinsicRaw.length !== 2) fail('INVALID_TYPE', `${path}.intrinsic: expected [width, height] pair`);
    intrinsic = [assertF32(intrinsicRaw[0], `${path}.intrinsic[0]`), assertF32(intrinsicRaw[1], `${path}.intrinsic[1]`)];
  }
  const firstLineRaw = pick(input, ['firstLine', 'first_line']);
  let firstLine = null;
  if (firstLineRaw != null) {
    if (!isPlainObject(firstLineRaw)) fail('INVALID_TYPE', `${path}.firstLine: expected object or null`);
    firstLine = {
      styleId: assertRefId(pick(firstLineRaw, ['styleId', 'style_id']), `${path}.firstLine.styleId`),
      fontMetrics: normalizeFontMetrics(pick(firstLineRaw, ['fontMetrics', 'font_metrics']), `${path}.firstLine.fontMetrics`),
    };
  }
  const tcbRaw = pick(input, ['transformContainingBlock', 'transform_containing_block']);
  const tcbGiven = tcbRaw !== undefined;
  if (tcbGiven && typeof tcbRaw !== 'boolean') {
    fail('INVALID_TYPE', `${path}.transformContainingBlock: expected boolean, got ${typeof tcbRaw}`);
  }
  let tcb = tcbRaw === true;
  const flagsRaw = pick(input, ['flags']);
  let flags;
  if (flagsRaw === undefined) {
    flags = (intrinsic ? NODE_FLAG_INTRINSIC : 0) | (firstLine ? NODE_FLAG_FIRST_LINE : 0) | (tcb ? NODE_FLAG_TRANSFORM_CB : 0);
  } else {
    flags = assertU8(flagsRaw, `${path}.flags`);
    if ((flags & ~NODE_FLAGS_ALLOWED) !== 0) fail('INVALID_FLAGS', `${path}.flags: reserved bits set in 0x${flags.toString(16)}`);
    const hasIntrinsicBit = (flags & NODE_FLAG_INTRINSIC) !== 0;
    const hasFirstLineBit = (flags & NODE_FLAG_FIRST_LINE) !== 0;
    const hasTcbBit = (flags & NODE_FLAG_TRANSFORM_CB) !== 0;
    if (hasIntrinsicBit !== Boolean(intrinsic)) fail('INVALID_NODE', `${path}: flags intrinsic bit and intrinsic payload disagree`);
    if (hasFirstLineBit !== Boolean(firstLine)) fail('INVALID_NODE', `${path}: flags first_line bit and firstLine payload disagree`);
    if (tcbGiven && hasTcbBit !== tcb) fail('INVALID_NODE', `${path}: flags transform_containing_block bit and field disagree`);
    tcb = hasTcbBit;
  }
  return { id, parentId, order, styleId, textRef, tag, colSpan, rowSpan, flags, intrinsic, firstLine, transformContainingBlock: tcb };
}

function writeNodeRecordTail(w, record) {
  w.varint(record.order);
  w.varint(record.styleId);
  w.varint(record.textRef);
  w.utf8(record.tag);
  w.varint(record.colSpan);
  w.varint(record.rowSpan);
  w.u8(record.flags);
  if (record.intrinsic) {
    w.f32(record.intrinsic[0]);
    w.f32(record.intrinsic[1]);
  }
  if (record.firstLine) {
    w.varint(record.firstLine.styleId);
    writeFontMetrics(w, record.firstLine.fontMetrics);
  }
}

export function encodeNodeRecord(input) {
  return guardedPublic('encodeNodeRecord', () => encodeNodeRecordImpl(input));
}

function encodeNodeRecordImpl(input) {
  const record = normalizeNodeRecord(input);
  const w = new ByteWriter(64);
  w.varint(record.id);
  w.varint(record.parentId === null ? ROOT_SENTINEL : record.parentId);
  writeNodeRecordTail(w, record);
  return w.finish().slice();
}

function normalizeIdEntries(input, label) {
  if (input == null) return [];
  const entries = [];
  if (input instanceof Map) {
    for (const [id, value] of input) entries.push([id, value]);
    return entries;
  }
  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i += 1) {
      const item = input[i];
      if (Array.isArray(item) && item.length === 2) {
        entries.push([item[0], item[1]]);
      } else if (isPlainObject(item)) {
        const id = pick(item, ['id', 'styleId', 'style_id', 'textId', 'text_id']);
        if (id === undefined) fail('MISSING_FIELD', `${label}[${i}]: entry missing id`);
        const value = pick(item, ['style', 'bundle', 'textBundle', 'text_bundle', 'value']);
        if (value === undefined) fail('MISSING_FIELD', `${label}[${i}]: entry missing value`);
        entries.push([id, value]);
      } else {
        fail('INVALID_TYPE', `${label}[${i}]: expected { id, ... } or [id, value]`);
      }
    }
    return entries;
  }
  if (isPlainObject(input)) {
    for (const key of Object.keys(input)) {
      if (input[key] === undefined) continue;
      const id = Number(key);
      if (!Number.isInteger(id) || id < 0 || String(id) !== key) {
        fail('INVALID_ID', `${label}: object key '${key}' is not a valid numeric id`);
      }
      entries.push([id, input[key]]);
    }
    return entries;
  }
  fail('INVALID_TYPE', `${label}: expected array, Map, or plain object keyed by id`);
}

export function normalizeFullPayload(payload = {}) {
  return guardedPublic('normalizeFullPayload', () => normalizeFullPayloadImpl(payload));
}

function normalizeFullPayloadImpl(payload = {}) {
  if (!isPlainObject(payload)) fail('INVALID_TYPE', 'full frame: expected payload object');
  const flags = normalizeFrameFlags(payload.flags);
  const frameId = payload.frameId === undefined ? 0 : assertU32(payload.frameId, 'frameId');
  const viewportRaw = payload.viewport !== undefined ? payload.viewport : (
    hasAny(payload, ['width', 'height', 'dpr', 'w', 'h']) ? { width: payload.width, w: payload.w, height: payload.height, h: payload.h, dpr: payload.dpr } : undefined
  );
  if (viewportRaw === undefined) fail('MISSING_FIELD', 'full frame: viewport is required');
  const viewport = normalizeViewport(viewportRaw);
  const treeKey = assertString(payload.treeKey, 'treeKey');

  const styles = new Map();
  for (const [rawId, rawStyle] of normalizeIdEntries(payload.styles, 'styles')) {
    const id = assertRefId(rawId, 'styles[].id');
    if (styles.has(id)) fail('DUPLICATE_ID', `full styles: duplicate style_id ${id}`);
    styles.set(id, normalizeStyle(rawStyle));
  }

  const texts = new Map();
  for (const [rawId, rawBundle] of normalizeIdEntries(payload.texts, 'texts')) {
    const id = assertRefId(rawId, 'texts[].id');
    if (texts.has(id)) fail('DUPLICATE_ID', `full texts: duplicate text_id ${id}`);
    texts.set(id, normalizeTextBundle(rawBundle));
  }

  if (!Array.isArray(payload.nodes)) fail('INVALID_TYPE', 'full frame: nodes must be an array');
  const nodes = new Map();
  for (let i = 0; i < payload.nodes.length; i += 1) {
    const record = normalizeNodeRecord(payload.nodes[i], `nodes[${i}]`);
    if (nodes.has(record.id)) fail('DUPLICATE_ID', `full nodes: duplicate node_id ${record.id}`);
    nodes.set(record.id, record);
  }

  let roots;
  const rootsRaw = pick(payload, ['roots', 'rootIds', 'root_ids']);
  if (rootsRaw !== undefined) {
    if (!Array.isArray(rootsRaw)) fail('INVALID_TYPE', 'full frame: roots must be an array of node ids');
    roots = [];
    const seenRoots = new Set();
    for (let i = 0; i < rootsRaw.length; i += 1) {
      const id = assertNodeId(rootsRaw[i], `roots[${i}]`);
      if (seenRoots.has(id)) fail('DUPLICATE_ID', `full roots: duplicate root id ${id}`);
      seenRoots.add(id);
      roots.push(id);
    }
  } else {
    roots = Array.from(nodes.values())
      .filter((node) => node.parentId === null)
      .sort((a, b) => (a.order - b.order) || (a.id - b.id))
      .map((node) => node.id);
  }

  for (const node of nodes.values()) {
    if (!styles.has(node.styleId)) fail('UNKNOWN_STYLE', `full nodes: node ${node.id} references missing style_id ${node.styleId}`);
    if (!texts.has(node.textRef)) fail('UNKNOWN_TEXT', `full nodes: node ${node.id} references missing text_ref ${node.textRef}`);
    if (node.firstLine && !styles.has(node.firstLine.styleId)) {
      fail('UNKNOWN_STYLE', `full nodes: node ${node.id} firstLine references missing style_id ${node.firstLine.styleId}`);
    }
    if (node.parentId !== null && !nodes.has(node.parentId)) {
      fail('UNKNOWN_PARENT', `full nodes: node ${node.id} references missing parent_id ${node.parentId}`);
    }
  }

  const rootSet = new Set(roots);
  for (const rootId of roots) {
    const node = nodes.get(rootId);
    if (!node) fail('UNKNOWN_NODE', `full roots: root id ${rootId} is not present in nodes`);
    if (node.parentId !== null) fail('INVALID_NODE', `full roots: root id ${rootId} has parent_id ${node.parentId}`);
  }
  for (const node of nodes.values()) {
    if (node.parentId === null && !rootSet.has(node.id)) {
      fail('INVALID_NODE', `full nodes: parentless node ${node.id} is missing from roots`);
    }
  }

  const children = new Map();
  for (const node of nodes.values()) {
    if (node.parentId === null) continue;
    let list = children.get(node.parentId);
    if (!list) { list = []; children.set(node.parentId, list); }
    list.push(node.id);
  }
  for (const list of children.values()) list.sort((a, b) => a - b);
  const seen = new Set();
  const stack = roots.slice().reverse();
  while (stack.length > 0) {
    const id = stack.pop();
    if (seen.has(id)) fail('INVALID_NODE', `full nodes: cycle or duplicate traversal at node ${id}`);
    seen.add(id);
    const kids = children.get(id);
    if (kids) for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  if (seen.size !== nodes.size) {
    fail('INVALID_NODE', `full nodes: ${nodes.size - seen.size} node(s) are unreachable from roots (cycle or orphan)`);
  }

  // Rust build_session_from_full 将 root 节点的 order 覆写为 root_ids 位置序。
  for (let position = 0; position < roots.length; position += 1) {
    const id = roots[position];
    const node = nodes.get(id);
    if (node.order !== position) nodes.set(id, { ...node, order: position });
  }

  let highWater = 0;
  for (const id of nodes.keys()) if (id > highWater) highWater = id;

  const state = {
    roots: roots.slice(),
    styles,
    texts,
    nodes,
    highWater,
  };
  return { flags, frameId, viewport, treeKey, roots: state.roots, styles, texts, nodes, state };
}

export function encodeFullFrameFromState(state, header = {}) {
  return guardedPublic('encodeFullFrameFromState', () => encodeFullFrameFromStateImpl(state, header));
}

function encodeFullFrameFromStateImpl(state, header = {}) {
  if (header == null || typeof header !== 'object') fail('INVALID_TYPE', 'encodeFullFrameFromState: expected header object');
  if (!isPlainObject(state) || !Array.isArray(state.roots) || !(state.styles instanceof Map)
    || !(state.texts instanceof Map) || !(state.nodes instanceof Map)) {
    fail('INVALID_STATE', 'encodeFullFrameFromState: expected normalized state maps');
  }
  const flags = normalizeFrameFlags(header.flags);
  const frameId = header.frameId === undefined ? 0 : assertU32(header.frameId, 'frameId');
  const viewport = normalizeViewport(header.viewport);
  const treeKey = assertString(header.treeKey, 'treeKey');
  const w = new ByteWriter(256);
  writeFrameHeader(w, LK2_KIND_FULL, flags, frameId, viewport, treeKey);
  w.varint(state.roots.length);
  for (const rootId of state.roots) w.varint(rootId);
  w.varint(state.styles.size);
  for (const [styleId, style] of state.styles) {
    w.varint(styleId);
    w.raw(encodeStyleRecord(style));
  }
  w.varint(state.texts.size);
  for (const [textId, bundle] of state.texts) {
    w.varint(textId);
    w.raw(encodeTextBundle(bundle));
  }
  w.varint(state.nodes.size);
  for (const node of state.nodes.values()) w.raw(encodeNodeRecord(node));
  return w.finish().slice();
}

export function compileFullFrame(payload = {}) {
  return guardedPublic('compileFullFrame', () => compileFullFrameImpl(payload));
}

function compileFullFrameImpl(payload = {}) {
  const normalized = normalizeFullPayload(payload);
  const bytes = encodeFullFrameFromState(normalized.state, {
    frameId: normalized.frameId,
    flags: normalized.flags,
    viewport: normalized.viewport,
    treeKey: normalized.treeKey,
  });
  return {
    bytes,
    state: normalized.state,
    frameId: normalized.frameId,
    flags: normalized.flags,
    viewport: normalized.viewport,
    treeKey: normalized.treeKey,
  };
}

export function buildFullFrame(payload = {}) {
  return guardedPublic('buildFullFrame', () => buildFullFrameImpl(payload));
}

function buildFullFrameImpl(payload = {}) {
  return compileFullFrame(payload).bytes;
}

export function normalizeDeltaOp(input, index = 0) {
  return guardedPublic('normalizeDeltaOp', () => normalizeDeltaOpImpl(input, index));
}

function normalizeDeltaOpImpl(input, index = 0) {
  const path = `ops[${safeErrorText(index)}]`;
  if (!isPlainObject(input)) fail('INVALID_TYPE', `${path}: expected delta op object`);
  const rawCode = pick(input, ['op', 'opcode', 'type']);
  if (rawCode === undefined) fail('MISSING_FIELD', `${path}.op is required`);
  const op = normalizeOpcode(rawCode);
  switch (op) {
    case LK2_OPCODES.SET_VIEWPORT: {
      const vpRaw = pick(input, ['viewport']);
      const viewport = normalizeViewport(vpRaw !== undefined ? vpRaw : {
        width: pick(input, ['width', 'w']),
        height: pick(input, ['height', 'h']),
        dpr: pick(input, ['dpr']),
      });
      return { op, viewport };
    }
    case LK2_OPCODES.INSERT_NODE: {
      const recordRaw = pick(input, ['record', 'node']);
      return { op, record: normalizeNodeRecord(recordRaw !== undefined ? recordRaw : input, `${path}.record`) };
    }
    case LK2_OPCODES.REMOVE_SUBTREE: {
      const nodeId = assertNodeId(pick(input, ['nodeId', 'node_id', 'id']), `${path}.nodeId`);
      return { op, nodeId };
    }
    case LK2_OPCODES.MOVE_NODE: {
      const nodeId = assertNodeId(pick(input, ['nodeId', 'node_id', 'id']), `${path}.nodeId`);
      if (!hasAny(input, ['parentId', 'parent_id', 'newParent', 'new_parent', 'parent'])) {
        fail('MISSING_FIELD', `${path}.parentId is required (use null for root)`);
      }
      const parentRaw = pick(input, ['parentId', 'parent_id', 'newParent', 'new_parent', 'parent']);
      let parentId = null;
      if (parentRaw !== null && parentRaw !== undefined && parentRaw !== ROOT_SENTINEL) {
        parentId = assertNodeId(parentRaw, `${path}.parentId`);
      }
      const orderRaw = pick(input, ['order', 'newOrder', 'new_order']);
      const order = orderRaw === undefined ? 0 : assertU32(orderRaw, `${path}.order`);
      return { op, nodeId, parentId, order };
    }
    case LK2_OPCODES.SET_STYLE: {
      const nodeId = assertNodeId(pick(input, ['nodeId', 'node_id', 'id']), `${path}.nodeId`);
      const styleId = assertRefId(pick(input, ['styleId', 'style_id']), `${path}.styleId`);
      return { op, nodeId, styleId };
    }
    case LK2_OPCODES.SET_TEXT: {
      const nodeId = assertNodeId(pick(input, ['nodeId', 'node_id', 'id']), `${path}.nodeId`);
      const textRef = assertRefId(pick(input, ['textRef', 'textId', 'text_ref', 'text_id']), `${path}.textRef`);
      return { op, nodeId, textRef };
    }
    case LK2_OPCODES.SET_CHILDREN_ORDER: {
      if (!hasAny(input, ['parentId', 'parent_id', 'parent'])) {
        fail('MISSING_FIELD', `${path}.parentId is required (use null for roots)`);
      }
      const parentRaw = pick(input, ['parentId', 'parent_id', 'parent']);
      let parentId = null;
      if (parentRaw !== null && parentRaw !== undefined && parentRaw !== ROOT_SENTINEL) {
        parentId = assertNodeId(parentRaw, `${path}.parentId`);
      }
      const childRaw = pick(input, ['childIds', 'child_ids', 'ids', 'children']);
      if (!Array.isArray(childRaw)) fail('INVALID_TYPE', `${path}.childIds: expected array of node ids`);
      const childIds = [];
      const seen = new Set();
      for (let i = 0; i < childRaw.length; i += 1) {
        const id = assertNodeId(childRaw[i], `${path}.childIds[${i}]`);
        if (id === parentId) fail('INVALID_OP', `${path}.childIds: parent ${parentId} cannot be its own child`);
        if (seen.has(id)) fail('DUPLICATE_ID', `${path}.childIds: duplicate child id ${id}`);
        seen.add(id);
        childIds.push(id);
      }
      return { op, parentId, childIds };
    }
    case LK2_OPCODES.INVALIDATE: {
      const kind = assertU8(pick(input, ['kind', 'invalidateKind', 'invalidate_kind']), `${path}.kind`);
      const hasNodeRaw = pick(input, ['hasNode', 'has_node']);
      if (hasNodeRaw !== undefined && typeof hasNodeRaw !== 'boolean') {
        fail('INVALID_TYPE', `${path}.hasNode: expected boolean`);
      }
      const nodeRaw = pick(input, ['nodeId', 'node_id', 'id']);
      let nodeId = null;
      if (nodeRaw !== null && nodeRaw !== undefined) nodeId = assertNodeId(nodeRaw, `${path}.nodeId`);
      if (hasNodeRaw === true && nodeId === null) fail('MISSING_FIELD', `${path}.nodeId is required when hasNode is true`);
      if (hasNodeRaw === false && nodeId !== null) fail('INVALID_OP', `${path}.nodeId conflicts with hasNode=false`);
      return { op, kind, nodeId };
    }
    case LK2_OPCODES.UPSERT_STYLE: {
      const styleId = assertRefId(pick(input, ['styleId', 'style_id', 'id']), `${path}.styleId`);
      const styleRaw = pick(input, ['style', 'record']);
      if (styleRaw === undefined) fail('MISSING_FIELD', `${path}.style is required`);
      return { op, styleId, style: normalizeStyle(styleRaw) };
    }
    case LK2_OPCODES.UPSERT_TEXT: {
      const textId = assertRefId(pick(input, ['textId', 'text_id', 'id']), `${path}.textId`);
      const bundleRaw = pick(input, ['bundle', 'textBundle', 'text_bundle']);
      if (bundleRaw === undefined) fail('MISSING_FIELD', `${path}.bundle is required`);
      return { op, textId, bundle: normalizeTextBundle(bundleRaw) };
    }
    case LK2_OPCODES.RESET:
      return { op };
    default:
      fail('INVALID_OP', `${path}: unsupported opcode 0x${op.toString(16)}`);
  }
}

function deltaOpRank(op) {
  switch (op.op) {
    case LK2_OPCODES.SET_VIEWPORT: return 0;
    case LK2_OPCODES.UPSERT_STYLE: return 1;
    case LK2_OPCODES.UPSERT_TEXT: return 2;
    case LK2_OPCODES.REMOVE_SUBTREE: return 3;
    case LK2_OPCODES.MOVE_NODE: return 4;
    case LK2_OPCODES.SET_CHILDREN_ORDER: return 5;
    case LK2_OPCODES.INSERT_NODE: return 6;
    case LK2_OPCODES.SET_STYLE: return 7;
    case LK2_OPCODES.SET_TEXT: return 8;
    case LK2_OPCODES.INVALIDATE: return 9;
    default: return 10;
  }
}

export function normalizeDeltaOps(rawOps, options = {}) {
  return guardedPublic('normalizeDeltaOps', () => normalizeDeltaOpsImpl(rawOps, options));
}

function normalizeDeltaOpsImpl(rawOps, options = {}) {
  if (!Array.isArray(rawOps)) fail('INVALID_TYPE', 'delta frame: ops must be an array');
  const ops = new Array(rawOps.length);
  for (let index = 0; index < rawOps.length; index += 1) {
    ops[index] = normalizeDeltaOp(rawOps[index], index);
  }
  if (ops.length === 0) return ops;
  const resetCount = ops.filter((op) => op.op === LK2_OPCODES.RESET).length;
  if (resetCount > 0) {
    if (ops.length !== 1) fail('INVALID_OP', 'Reset must be the only op in a delta frame');
    return ops;
  }
  const indexed = ops.map((op, index) => ({ op, index, rank: deltaOpRank(op) }));
  indexed.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.op.op === LK2_OPCODES.INSERT_NODE && b.op.op === LK2_OPCODES.INSERT_NODE) {
      if (a.op.record.id !== b.op.record.id) return a.op.record.id - b.op.record.id;
    }
    return a.index - b.index;
  });
  const sorted = indexed.map((item) => item.op);

  const upsertStyles = new Map();
  const upsertTexts = new Map();
  const insertIds = new Set();
  for (const op of sorted) if (op.op === LK2_OPCODES.INSERT_NODE) insertIds.add(op.record.id);

  let lastInsertId = -1;
  for (const op of sorted) {
    if (op.op === LK2_OPCODES.UPSERT_STYLE) {
      const contentKey = JSON.stringify(op.style);
      if (upsertStyles.has(op.styleId)) {
        if (upsertStyles.get(op.styleId) !== contentKey) {
          fail('UPSERT_IMMUTABLE', `UpsertStyle ${op.styleId}: same style_id with different content in one frame`);
        }
      } else {
        upsertStyles.set(op.styleId, contentKey);
      }
    } else if (op.op === LK2_OPCODES.UPSERT_TEXT) {
      const contentKey = JSON.stringify(op.bundle);
      if (upsertTexts.has(op.textId)) {
        if (upsertTexts.get(op.textId) !== contentKey) {
          fail('UPSERT_IMMUTABLE', `UpsertText ${op.textId}: same text_id with different content in one frame`);
        }
      } else {
        upsertTexts.set(op.textId, contentKey);
      }
    } else if (op.op === LK2_OPCODES.INSERT_NODE) {
      const record = op.record;
      if (record.id <= lastInsertId) {
        fail('INSERT_ORDER', `InsertNode ids must be strictly ascending (got ${record.id} after ${lastInsertId})`);
      }
      lastInsertId = record.id;
      if (record.parentId !== null && insertIds.has(record.parentId)) {
        if (record.parentId >= record.id) {
          fail('INSERT_ORDER', `InsertNode ${record.id}: parent ${record.parentId} must have a smaller id and be inserted first`);
        }
      }
    }
  }
  return sorted;
}

function writeDeltaOp(w, op) {
  switch (op.op) {
    case LK2_OPCODES.SET_VIEWPORT:
      w.u8(LK2_OPCODES.SET_VIEWPORT);
      w.f32(op.viewport.width);
      w.f32(op.viewport.height);
      w.f32(op.viewport.dpr);
      return;
    case LK2_OPCODES.INSERT_NODE:
      w.u8(LK2_OPCODES.INSERT_NODE);
      w.raw(encodeNodeRecord(op.record));
      return;
    case LK2_OPCODES.REMOVE_SUBTREE:
      w.u8(LK2_OPCODES.REMOVE_SUBTREE);
      w.varint(op.nodeId);
      return;
    case LK2_OPCODES.MOVE_NODE:
      w.u8(LK2_OPCODES.MOVE_NODE);
      w.varint(op.nodeId);
      w.varint(op.parentId === null ? ROOT_SENTINEL : op.parentId);
      w.varint(op.order);
      return;
    case LK2_OPCODES.SET_STYLE:
      w.u8(LK2_OPCODES.SET_STYLE);
      w.varint(op.nodeId);
      w.varint(op.styleId);
      return;
    case LK2_OPCODES.SET_TEXT:
      w.u8(LK2_OPCODES.SET_TEXT);
      w.varint(op.nodeId);
      w.varint(op.textRef);
      return;
    case LK2_OPCODES.SET_CHILDREN_ORDER:
      w.u8(LK2_OPCODES.SET_CHILDREN_ORDER);
      w.varint(op.parentId === null ? ROOT_SENTINEL : op.parentId);
      w.varint(op.childIds.length);
      for (const id of op.childIds) w.varint(id);
      return;
    case LK2_OPCODES.INVALIDATE:
      w.u8(LK2_OPCODES.INVALIDATE);
      w.u8(op.kind);
      if (op.nodeId === null) {
        w.u8(0);
      } else {
        w.u8(1);
        w.varint(op.nodeId);
      }
      return;
    case LK2_OPCODES.UPSERT_STYLE:
      w.u8(LK2_OPCODES.UPSERT_STYLE);
      w.varint(op.styleId);
      w.raw(encodeStyleRecord(op.style));
      return;
    case LK2_OPCODES.UPSERT_TEXT:
      w.u8(LK2_OPCODES.UPSERT_TEXT);
      w.varint(op.textId);
      w.raw(encodeTextBundle(op.bundle));
      return;
    case LK2_OPCODES.RESET:
      w.u8(LK2_OPCODES.RESET);
      return;
    default:
      fail('INVALID_OP', `unsupported opcode 0x${op.op.toString(16)}`);
  }
}

export function compileDeltaFrame(payload = {}) {
  return guardedPublic('compileDeltaFrame', () => compileDeltaFrameImpl(payload));
}

function compileDeltaFrameImpl(payload = {}) {
  if (!isPlainObject(payload)) fail('INVALID_TYPE', 'delta frame: expected payload object');
  const flags = normalizeFrameFlags(payload.flags);
  const frameId = payload.frameId === undefined ? 0 : assertU32(payload.frameId, 'frameId');
  const viewportRaw = payload.viewport !== undefined ? payload.viewport : (
    hasAny(payload, ['width', 'height', 'dpr', 'w', 'h']) ? { width: payload.width, w: payload.w, height: payload.height, h: payload.h, dpr: payload.dpr } : undefined
  );
  if (viewportRaw === undefined) fail('MISSING_FIELD', 'delta frame: viewport is required');
  const viewport = normalizeViewport(viewportRaw);
  const treeKey = assertString(payload.treeKey, 'treeKey');
  const ops = normalizeDeltaOps(payload.ops, payload);
  const w = new ByteWriter(128);
  writeFrameHeader(w, LK2_KIND_DELTA, flags, frameId, viewport, treeKey);
  w.varint(ops.length);
  for (const op of ops) writeDeltaOp(w, op);
  return { bytes: w.finish().slice(), ops, frameId, flags, viewport, treeKey };
}

export function buildDeltaFrame(payload = {}) {
  return guardedPublic('buildDeltaFrame', () => buildDeltaFrameImpl(payload));
}

function buildDeltaFrameImpl(payload = {}) {
  return compileDeltaFrame(payload).bytes;
}

export function buildDeltaInsertTemplate(payload = {}) {
  return guardedPublic('buildDeltaInsertTemplate', () => buildDeltaInsertTemplateImpl(payload));
}

function buildDeltaInsertTemplateImpl(payload = {}) {
  if (!isPlainObject(payload)) fail('INVALID_TYPE', 'buildDeltaInsertTemplate: expected payload object');
  if (!Array.isArray(payload.nodes)) fail('INVALID_TYPE', 'buildDeltaInsertTemplate: nodes must be an array');
  const flags = normalizeFrameFlags(payload.flags);
  const frameId = payload.frameId === undefined ? 0 : assertU32(payload.frameId, 'frameId');
  const viewport = normalizeViewport(payload.viewport);
  const treeKey = assertString(payload.treeKey, 'treeKey');
  const w = new ByteWriter(256);
  writeFrameHeader(w, LK2_KIND_DELTA, flags, frameId, viewport, treeKey);
  w.varint(payload.nodes.length);
  const slots = [];
  const nodeIdOffsets = [];
  const parentIdOffsets = [];
  const templateNodes = payload.nodes.map((node, index) => {
    if (!isPlainObject(node)) fail('INVALID_TYPE', `nodes[${index}]: expected object`);
    const parentLocalRaw = Object.prototype.hasOwnProperty.call(node, 'parentLocalIndex') ? node.parentLocalIndex
      : (Object.prototype.hasOwnProperty.call(node, 'parent_local_index') ? node.parent_local_index : undefined);
    const literalParentRaw = pick(node, ['parentId', 'parent_id']);
    const hasLocalParent = parentLocalRaw !== undefined;
    if (hasLocalParent && literalParentRaw !== undefined && literalParentRaw !== null) {
      fail('INVALID_TYPE', `nodes[${index}]: parentLocalIndex and concrete parentId are mutually exclusive`);
    }
    let normalizedParent = null;
    if (hasLocalParent && parentLocalRaw !== null) {
      if (!Number.isInteger(parentLocalRaw) || parentLocalRaw < 0 || parentLocalRaw >= index) {
        fail('OUT_OF_RANGE', `nodes[${index}].parentLocalIndex: must be null or integer in [0, ${index - 1}]`);
      }
      normalizedParent = null;
    } else if (!hasLocalParent && literalParentRaw !== undefined && literalParentRaw !== null && literalParentRaw !== ROOT_SENTINEL) {
      normalizedParent = assertNodeId(literalParentRaw, `nodes[${index}].parentId`);
    }
    const record = normalizeNodeRecord({
      ...node,
      id: index + 1,
      parentId: null,
    }, `nodes[${index}]`);
    return { record, hasLocalParent, parentLocalRaw: hasLocalParent ? parentLocalRaw : undefined, literalParent: normalizedParent };
  });

  for (let index = 0; index < templateNodes.length; index += 1) {
    const item = templateNodes[index];
    const opStart = w.length;
    w.u8(LK2_OPCODES.INSERT_NODE);
    const nodeIdOffset = w.length;
    w.varint5(0);
    nodeIdOffsets.push(nodeIdOffset);
    let parentIdOffset = null;
    let parentSlotDescriptor = null;
    if (item.hasLocalParent) {
      parentIdOffset = w.length;
      w.varint5(0);
      parentIdOffsets.push(parentIdOffset);
      const localParentIndex = item.parentLocalRaw === null ? null : item.parentLocalRaw;
      parentSlotDescriptor = { localParentIndex };
    } else if (item.literalParent !== null) {
      w.varint(item.literalParent);
    } else {
      parentIdOffset = w.length;
      w.varint5(0);
      parentIdOffsets.push(parentIdOffset);
      parentSlotDescriptor = { localParentIndex: null };
    }
    writeNodeRecordTail(w, item.record);
    const slot = { localIndex: index, nodeIdOffset };
    if (parentSlotDescriptor) {
      slot.parentIdOffset = parentIdOffset;
      if ('localParentIndex' in parentSlotDescriptor) slot.localParentIndex = parentSlotDescriptor.localParentIndex;
    }
    slots.push(slot);
    if (w.length <= opStart) fail('INVALID_STATE', `buildDeltaInsertTemplate: op ${index} produced no bytes`);
  }
  return {
    bytes: w.finish().slice(),
    frameId,
    flags,
    viewport,
    treeKey,
    slots,
    nodeIdOffsets,
    parentIdOffsets,
  };
}
