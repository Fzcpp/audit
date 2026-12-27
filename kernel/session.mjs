import {
  Lk2EncodeError,
  STYLE_FIELD_KEYS,
  STYLE_SCHEMA_REV,
  STYLE_TYPED_MARKER,
  computeFontMetricsId,
  encodeNormalizedTextBundle,
  encodeStyleRecord,
  encodeTextBundle,
  normalizeFontMetrics,
  normalizeStyle,
  normalizeTextBundle,
  normalizeTextMetrics,
  normalizeViewport,
  styleContentKey,
  styleContentKeyNormalized,
  textBundleContentKey,
} from '../src/lk2/frame.mjs';

export const AUDIT_STATUS_OK = 0;
export const AUDIT_STATUS_RESYNC = 1;
export const AUDIT_STATUS_PROTOCOL_ERROR = 2;

export const AUDIT_STEP_FULL = 0;
export const AUDIT_STEP_DELTA = 1;

export const AUDIT_NODE_STRIDE = 64;
export const AUDIT_NODE_OFFSETS = Object.freeze({
  nodeId: 0,
  parentLocal: 4,
  styleId: 8,
  flags: 12,
  textIndex: 16,
  textByteOffset: 16,
  order: 20,
  auxOffset: 24,
  firstFontMetricsOffset: 24,
  firstStyleId: 28,
  intrinsicW: 32,
  intrinsicH: 36,
  colSpan: 40,
  rowSpan: 44,
  tagOff: 48,
  tagLen: 52,
  parentNodeId: 56,
  reserved60: 60,
});

export const AUDIT_NODE_FLAGS = Object.freeze({
  REMOVE: 1 << 0,
  REPLACE_CHILDREN: 1 << 1,
  HAS_TEXT: 1 << 2,
  IS_NEW: 1 << 3,
  MOVE: 1 << 4,
  SET_STYLE: 1 << 5,
  SET_TEXT: 1 << 6,
  HAS_INTRINSIC: 1 << 7,
  TRANSFORM_CB: 1 << 8,
  FIRST_LINE: 1 << 9,
  KEEP_PARENT: 1 << 10,
  HAS_FONT_METRICS: 1 << 11,
  HAS_FIRST_FONT_METRICS: 1 << 12,
  NO_TEXT_METRICS: 1 << 13,
  PARENT_BY_ID: 1 << 14,
  SET_TAG: 1 << 15,
  CLEAR_FIRST_LINE: 1 << 16,
  SET_SPAN: 1 << 17,
});

export const AUDIT_ROOT_LOCAL = -1;
export const AUDIT_PARENT_UNCHANGED = -2;
export const AUDIT_OUTPUT_STRIDE = 12;
export const AUDIT_OUT_COLUMNS = Object.freeze({
  nodeId: 0,
  x: 1,
  y: 2,
  w: 3,
  h: 4,
  contentX: 5,
  contentY: 6,
  contentW: 7,
  contentH: 8,
  baselineY: 9,
  boxFlags: 10,
  lineCount: 11,
});

// M522: per-line LineBox output surface (audit_line_output_ptr/count/stride).
// Each row is 8 f32: [node_id, line_index, start_char, end_char, x, width,
// baseline_y, flags]. Rows are emitted in box slot order, then line_index
// ascending; x/width/baseline_y are global CSS px matching the box rect and
// start_char/end_char are character offsets relative to node text. flags:
// bit0 = first line of the node, bit1 = last line of the node.
export const AUDIT_LINE_STRIDE = 8;
export const AUDIT_LINE_COLUMNS = Object.freeze({
  nodeId: 0,
  lineIndex: 1,
  startChar: 2,
  endChar: 3,
  x: 4,
  width: 5,
  baselineY: 6,
  flags: 7,
});
export const AUDIT_LINE_FLAGS = Object.freeze({
  FIRST: 1,
  LAST: 2,
});

const ROOT_SENTINEL = 0xffffffff;
const MAX_EXACT_F32_ID = 0x00ffffff;
// style field index lookup for the fast cursor encoder (STYLE_FIELD_KEYS order is the wire order)
const STYLE_FIELD_INDEX_FAST = new Map(STYLE_FIELD_KEYS.map((key, index) => [key, index]));
const STYLE_RECORD_SCRATCH = new Uint8Array(8);
const STYLE_RECORD_SCRATCH_F64 = new Float64Array(STYLE_RECORD_SCRATCH.buffer);
const EMPTY_TEXT_BUNDLE = Object.freeze({
  text: '',
  inline: null,
  textMetrics: null,
  fontMetrics: null,
  metricsRev: 0,
});
const EMPTY_TEXT_BUNDLE_KEY = textBundleContentKey(EMPTY_TEXT_BUNDLE);
const EMPTY_TEXT_BUNDLE_BYTES = encodeNormalizedTextBundle(EMPTY_TEXT_BUNDLE);
const MAX_TAG_BYTES_CACHE = 512;
const MAX_FONT_METRICS_ID_CACHE = 1024;
const MAX_STYLE_RAW_MEMO = 1024;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
// Same 19 keys, same order, as frame.mjs FONT_SIGNATURE_STYLE_KEYS used by
// styleFontMetricsCacheKey(). Kept local so the session can build an equivalent
// injective cache key without the temporary present[] array + JSON.stringify on
// every style record encode (cache partition is unchanged).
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

export const AUDIT_ABI = Object.freeze({
  status: Object.freeze({ ok: AUDIT_STATUS_OK, resync: AUDIT_STATUS_RESYNC, protocolError: AUDIT_STATUS_PROTOCOL_ERROR }),
  step: Object.freeze({ full: AUDIT_STEP_FULL, delta: AUDIT_STEP_DELTA }),
  nodeStride: AUDIT_NODE_STRIDE,
  nodeOffsets: AUDIT_NODE_OFFSETS,
  nodeFlags: AUDIT_NODE_FLAGS,
  rootLocal: AUDIT_ROOT_LOCAL,
  parentUnchanged: AUDIT_PARENT_UNCHANGED,
  outputStride: AUDIT_OUTPUT_STRIDE,
  outColumns: AUDIT_OUT_COLUMNS,
  lineStride: AUDIT_LINE_STRIDE,
  lineColumns: AUDIT_LINE_COLUMNS,
  lineFlags: AUDIT_LINE_FLAGS,
});

/**
 * Ref namespace contract for AuditKernelSession node references (refs):
 *
 * - 'externalKey' (DEFAULT everywhere):
 *   Caller's own node keys (strings, numbers, etc.), mapped 1:1 to internal u32 kernelNodeId via
 *   nodeIdByKey (external key -> kernelNodeId) and keyByNodeId (kernelNodeId -> external key).
 *   Fields in this namespace:
 *     mountTree: descriptor.nodes[i].key (also nodeKey/id/nodeId via extractExternalKey),
 *                parentKey/parentId/parent (plus explicit mount aliases id/nodeId of descriptor items).
 *     updateDelta: patch.remove / patch.removeKeys items, patch.nodes[i].remove refs,
 *                op target refs (op.key / op.nodeId / op.node_id / op.id) for SetStyle, SetText,
 *                MoveNode, RemoveSubtree, RemoveNode, Remove, Invalidate,
 *                parent refs (parentKey / parentId / parent / newParentId),
 *                child list refs in SetChildrenOrder / ReplaceChildren (childKeys / childIds / children / ids).
 *   External-key refs NEVER fall back to keyByNodeId (mountTree parent refs included; the one deliberate
 *   exception is TextBundle inline elements, which address the Rust ABI by kernelNodeId first — see below).
 *   When an external key is absent from live nodes, remove targets are ignored idempotently (not pushed
 *   to removedKeys; counted in ignoredMissingRemoveCount), while non-remove target refs (SetStyle/SetText/
 *   MoveNode/Invalidate/...) throw AuditKernelSessionError with code 'UNKNOWN_NODE_KEY'. A global Invalidate
 *   with no target ref is the exception: it forces a canonical Full.
 *   Node identity fields (patch.nodes[i].key and InsertNode record.key) are ALWAYS external keys.
 *   mountTree descriptor keys must be unique (duplicates throw TypeError) and a failed mount (build throw or
 *   non-OK Full) never registers/commits a tree: interns roll back, an existing tree keeps its committed model
 *   with live=false, and the result reports the real status with needsFull=true.
 *
 * - 'kernelNodeId' (EXPLICIT OPT-IN ONLY):
 *   Internal u32 kernelNodeId values (1..2^24-1), resolved through keyByNodeId restricted to live nodes
 *   (a kernelNodeId never resolves to a removed/dead node or falls back to external keys).
 *   Ways to opt in (never implicit):
 *     1. Call/batch option: session.updateDelta(treeKey, patch, { refSpace: 'kernelNodeId' })
 *        or patch.refSpace = 'kernelNodeId'. Bare numeric refs in reference fields above then mean kernelNodeId.
 *     2. Dedicated method: session.updateDeltaByKernelNodeId(treeKey, patch, options).
 *     3. Per-op / per-ref override: op.refSpace = 'kernelNodeId' (or 'externalKey'), op.kernelNodeId = <u32>,
 *        or wrapper ref { kernelNodeId: <u32> } (no external key fields). Explicit { key: <externalKey> } always
 *        selects externalKey space for that ref, and an explicit refSpace:'externalKey' on a wrapper/op makes
 *        its kernelNodeId field an external key (never kernel-space). Parent root sentinels
 *        null / undefined / -1 / 0xffffffff always mean root in either namespace.
 *
 * Result status honesty (M180): every non-OK result reports the real wasm status (RESYNC(1) stays 1,
 * PROTOCOL_ERROR(2) stays 2 — autoResync=false no longer rewrites 2 to 1) together with needsFull=true and
 * record.live=false; the next updateDelta rebuilds via canonical Full. Auto self-heal runs at most once and
 * `attempts` records the real first-attempt status. After disposeAll, soa/rawOutputView() throw DISPOSED.
 *
 * TextBundle inline element entries are encoded with kernelNodeId for the Rust ABI; structural ops reuse a
 * node's existing normalized bundle directly so inline kernelNodeIds are never remapped a second time. At
 * mount/delta build time, normalized-bundle inline entries resolve by kernelNodeId first (prefer flag), while
 * raw inline fields resolve external-key first and only then a live kernelNodeId match.
 */
export const AUDIT_REF_SPACE = Object.freeze({
  EXTERNAL_KEY: 'externalKey',
  KERNEL_NODE_ID: 'kernelNodeId',
});

export class AuditKernelSessionError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'AuditKernelSessionError';
    this.code = info.code || 'AUDIT_KERNEL_ERROR';
    if (info.treeKey !== undefined) this.treeKey = info.treeKey;
    if (info.status !== undefined) this.status = info.status;
    if (info.cause !== undefined) this.cause = info.cause;
  }
}

// M916: wrap a wasm call so a trap (Rust panic/abort on wasm32, host-side
// TypeError from a mock export, RangeError from a detached buffer, ...) never
// escapes as a raw engine error and never leaves a half-applied JS model: the
// caller rolls back its interns, marks the tree not-live, and the next delta
// rebuilds through a canonical Full. Memory views are always re-created from
// api.memory.buffer at each call site of _callWasm/_callWasmStep (never cached
// across a step/ensure_capacity call, which may grow memory and detach them).
function _wasmCallError(err, what) {
  const detail = err && err.message ? String(err.message) : String(err && err.name ? err.name : err);
  return new AuditKernelSessionError(`wasm ${what} trapped: ${detail}`, {
    code: 'WASM_TRAP',
    status: AUDIT_STATUS_PROTOCOL_ERROR,
    cause: err,
  });
}

function _callWasm(api, fn, args, what) {
  try {
    return fn.apply(api, args);
  } catch (err) {
    if (err instanceof AuditKernelSessionError) throw err;
    throw _wasmCallError(err, what);
  }
}

// Trap -> PROTOCOL_ERROR(2) result instead of a throw, so the existing
// non-OK result path (needsFull + rollback + next-delta Full heal) applies.
function _callWasmStepStatus(api, sessionId, kind, count, width, height) {
  try {
    return api.audit_step(sessionId, kind, count, width, height) | 0;
  } catch (err) {
    throw _wasmCallError(err, 'audit_step');
  }
}

const REQUIRED_EXPORTS = [
  'audit_session_new',
  'audit_session_free',
  'audit_input_ptr',
  'audit_input_capacity',
  'audit_input_ensure_capacity',
  'audit_style_ptr',
  'audit_style_capacity',
  'audit_style_ensure_capacity',
  'audit_aux_ptr',
  'audit_aux_capacity',
  'audit_aux_ensure_capacity',
  'audit_step',
  'audit_status',
  'audit_box_count',
  'audit_output_ptr',
  'audit_output_stride',
];

function isByteSource(value) {
  return value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || ArrayBuffer.isView(value);
}

function isExportsObject(value) {
  return Boolean(value && typeof value === 'object' && typeof value.audit_step === 'function');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !ArrayBuffer.isView(value);
}

function normalizeAuditRefSpace(space) {
  if (space === undefined || space === null) return AUDIT_REF_SPACE.EXTERNAL_KEY;
  if (space === AUDIT_REF_SPACE.EXTERNAL_KEY) return space;
  if (space === AUDIT_REF_SPACE.KERNEL_NODE_ID) return space;
  throw new TypeError(`unknown refSpace '${String(space)}'; expected 'externalKey' or 'kernelNodeId'`);
}

function hasExternalKeyField(obj) {
  return Boolean(obj) && (
    obj.key !== undefined || obj.nodeKey !== undefined || obj.node_key !== undefined
    || obj.externalKey !== undefined || obj.id !== undefined || obj.nodeId !== undefined || obj.node_id !== undefined
  );
}

function pickField(obj, keys, fallback) {
  if (!obj) return fallback;
  for (const key of keys) {
    if (obj[key] !== undefined) return obj[key];
  }
  return fallback;
}

// Same cache partition as frame.mjs styleFontMetricsCacheKey() (own enumerable
// string values of the 19 font-signature keys, read once each) with an injective
// length-prefixed encoding instead of present[] + JSON.stringify. Keys are walked
// once in lexicographic order (normalizeStyle's insertion order is already
// sorted, so the sortedness check avoids the sort; other objects sort keys), so
// equal field subsets always produce the same key. Accessors are read once.
const FONT_SIGNATURE_KEY_INDEX_FAST = new Map(FONT_SIGNATURE_STYLE_KEYS.map((key, index) => [key, index + 1]));
function styleFontMetricsCacheKeyFast(style) {
  if (style === null || typeof style !== 'object') return '';
  const keys = Object.keys(style);
  const keyCount = keys.length;
  let sorted = true;
  for (let i = 1; i < keyCount; i += 1) {
    if (!(keys[i - 1] < keys[i])) { sorted = false; break; }
  }
  if (!sorted) keys.sort();
  let out = '';
  for (let i = 0; i < keyCount; i += 1) {
    const key = keys[i];
    const index = FONT_SIGNATURE_KEY_INDEX_FAST.get(key);
    if (index === undefined) continue;
    const value = style[key];
    if (typeof value !== 'string') continue;
    out += index + ':' + value.length + ':' + value + ';';
  }
  return out;
}

// frame.mjs isPlainObject() semantics (used by normalizeStyle for the error contract).
function isPlainStyleObject(value) {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return false;
  return Object.prototype.toString.call(value) === '[object Object]';
}

// Same escaping as frame.mjs escapeContentToken().
function escapeStyleContentToken(value) {
  if (value.indexOf('|') === -1 && value.indexOf('%') === -1) return value;
  return value.replace(/%/g, '%25').replace(/\|/g, '%7C');
}

// Fused normalizeStyle() + styleContentKeyNormalized() for the _registerStyle cold path.
// Output style object and content key / error messages are identical to the frame.mjs
// pair: Object.keys enumeration, one value read per key in Object.keys order (filtering
// undefined), lexicographic key sort, then one value read per key in sorted order -- so
// accessor read counts/order match normalizeStyle(). Anything non-plain (or with a
// __proto__/empty key) delegates to the frame functions for the exact error behaviour.
function normalizeStyleWithContentKey(input, inputIsPlain) {
  if (!inputIsPlain) {
    const style = normalizeStyle(input);
    return { style, key: styleContentKeyNormalized(style), exotic: true, hasNegZero: false };
  }
  const keys = Object.keys(input);
  let keyCount = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (input[key] !== undefined) {
      keys[keyCount] = key;
      keyCount += 1;
    }
  }
  keys.length = keyCount;
  if (keyCount === 0) return { style: {}, key: '', exotic: false, hasNegZero: false };
  for (let i = 0; i < keyCount; i += 1) {
    const key = keys[i];
    if (key.length === 0 || key === '__proto__') {
      const style = normalizeStyle(input);
      return { style, key: styleContentKeyNormalized(style), exotic: true, hasNegZero: false };
    }
  }
  let sorted = true;
  for (let i = 1; i < keyCount; i += 1) {
    if (!(keys[i - 1] < keys[i])) { sorted = false; break; }
  }
  if (!sorted) keys.sort();
  const style = {};
  const chunkCount = ((keyCount + 24) / 25) | 0;
  const parts = new Array(chunkCount + keyCount * 2);
  let p = chunkCount;
  let c = 0;
  let bits = 1;
  let hasNegZero = false;
  for (let i = 0; i < keyCount; i += 1) {
    const key = keys[i];
    const rawValue = input[key];
    let value;
    let tag;
    let token;
    if (rawValue === null) {
      value = null;
      tag = 0;
      token = '';
    } else if (typeof rawValue === 'string') {
      value = rawValue;
      tag = 1;
      token = escapeStyleContentToken(rawValue);
    } else if (typeof rawValue === 'number') {
      if (!Number.isFinite(rawValue)) {
        throw new Lk2EncodeError(`style.${key}: non-finite number ${rawValue}`, 'INVALID_STYLE_VALUE');
      }
      if (Object.is(rawValue, -0)) {
        hasNegZero = true;
        value = 0;
      } else {
        value = rawValue;
      }
      tag = 2;
      token = value === 0 ? 0 : value;
    } else if (typeof rawValue === 'boolean') {
      value = rawValue;
      tag = 3;
      token = rawValue ? '1' : '0';
    } else {
      throw new Lk2EncodeError(`style.${key}: unsupported TaggedValue type ${typeof rawValue}`, 'INVALID_STYLE_VALUE');
    }
    style[key] = value;
    bits = bits * 4 + tag;
    parts[p] = escapeStyleContentToken(key);
    parts[p + 1] = token;
    p += 2;
    if ((i + 1) % 25 === 0 || i + 1 === keyCount) {
      parts[c] = bits;
      c += 1;
      bits = 1;
    }
  }
  return { style, key: parts.join('|'), exotic: false, hasNegZero };
}

// M320 raw-content memo compatibility (tower-base behavior): base ran
// rawStyleMemoKey() with the session's loose isPlainObject() BEFORE
// normalizeStyle(). Loose-plain exotic objects (Map, Date, ArrayBuffer, ...)
// with primitive own data fields therefore hit an earlier raw-key memo entry
// (e.g. [] -> the default style) instead of failing normalizeStyle()'s strict
// plain-object check. rawStyleMemoEntries() reproduces that raw key check;
// isBaseRawMemoEligible() tells whether a style newly registered through the
// fused path would have stored such a raw-key entry in base (a getter, symbol
// key or -0 value makes rawStyleMemoKey() return null, so no entry existed).
function rawStyleMemoEntries(styleObj) {
  try {
    if (!isPlainObject(styleObj)) return null;
    const keys = Object.keys(styleObj);
    if (Object.getOwnPropertySymbols(styleObj).length > 0) return null;
    const entries = [];
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key.length === 0) return null;
      const desc = Object.getOwnPropertyDescriptor(styleObj, key);
      if (desc !== undefined && (desc.get !== undefined || desc.set !== undefined)) return null;
      const value = styleObj[key];
      if (value === undefined) continue;
      if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        entries.push([key, value]);
      } else if (typeof value === 'number') {
        if (!Number.isFinite(value) || Object.is(value, -0)) return null;
        entries.push([key, value]);
      } else {
        return null;
      }
    }
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return entries;
  } catch {
    return null;
  }
}

function isBaseRawMemoEligible(styleObj) {
  if (Object.getOwnPropertySymbols(styleObj).length > 0) return false;
  const keys = Object.keys(styleObj);
  for (let i = 0; i < keys.length; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(styleObj, keys[i]);
    if (desc !== undefined && (desc.get !== undefined || desc.set !== undefined)) return false;
  }
  return true;
}

// M305 cold-path: direct field reads for the fixed alias slots used on every
// node. Semantics identical to pickField (first defined alias wins; prototype
// chain reads included because pickField uses plain property access too).
// The parent alias chain is inlined in _buildModelFromDescriptor (5 slots),
// so there is deliberately no pickParentRef helper here.

function pickOrderRef(raw) {
  let v = raw.order;
  if (v !== undefined) return v;
  v = raw.orderIndex;
  if (v !== undefined) return v;
  v = raw.order_index;
  return v === undefined ? undefined : v;
}

function pickFirstLineRef(raw) {
  let v = raw.firstLine;
  if (v !== undefined) return v;
  v = raw.first_line;
  return v === undefined ? undefined : v;
}

function pickColSpanRef(raw) {
  let v = raw.colSpan;
  if (v !== undefined) return v;
  v = raw.col_span;
  return v === undefined ? undefined : v;
}

function pickRowSpanRef(raw) {
  let v = raw.rowSpan;
  if (v !== undefined) return v;
  v = raw.row_span;
  return v === undefined ? undefined : v;
}

function pickTransformCbRef(raw) {
  let v = raw.transformContainingBlock;
  if (v !== undefined) return v;
  v = raw.transform_containing_block;
  return v === undefined ? undefined : v;
}

function assertFinite(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new TypeError(`${label}: expected finite number, got ${value}`);
  return n;
}

function buildFontMetrics(input) {
  return input ? normalizeFontMetrics(input, 'fontMetrics') : null;
}

function buildTextMetrics(input) {
  return input ? normalizeTextMetrics(input, 'textMetrics') : null;
}

function sumF32(values) {
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) sum += values[i];
  return sum;
}

function writeVarintAtFast(buf, pos, value) {
  let v = value >>> 0;
  while (v >= 0x80) {
    buf[pos] = (v & 0x7f) | 0x80;
    pos += 1;
    v = v >>> 7;
  }
  buf[pos] = v;
  return pos + 1;
}

function writeVarintSizeFast(value) {
  let v = value >>> 0;
  let size = 1;
  while (v >= 0x80) {
    v = v >>> 7;
    size += 1;
  }
  return size;
}

function writeUtf8AtFast(buf, pos, str) {
  const s = String(str);
  for (let i = 0; i < s.length; i += 1) {
    let code = s.charCodeAt(i);
    if (code < 0x80) {
      buf[pos] = code;
      pos += 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x800) {
      buf[pos] = 0xc0 | (code >> 6);
      buf[pos + 1] = 0x80 | (code & 0x3f);
      pos += 2;
    } else if (code < 0x10000) {
      buf[pos] = 0xe0 | (code >> 12);
      buf[pos + 1] = 0x80 | ((code >> 6) & 0x3f);
      pos += 2;
      buf[pos] = 0x80 | (code & 0x3f);
      pos += 1;
    } else {
      buf[pos] = 0xf0 | (code >> 18);
      buf[pos + 1] = 0x80 | ((code >> 12) & 0x3f);
      buf[pos + 2] = 0x80 | ((code >> 6) & 0x3f);
      buf[pos + 3] = 0x80 | (code & 0x3f);
      pos += 4;
    }
  }
  return pos;
}

function utf8ByteLengthFast(str) {
  const s = String(str);
  let len = 0;
  for (let i = 0; i < s.length; i += 1) {
    let code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        len += 4;
        i += 1;
        continue;
      }
      code = 0xfffd;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) len += 1;
    else if (code < 0x800) len += 2;
    else len += 3;
  }
  return len;
}

// TaggedValue writer with the string UTF-8 length precomputed during the size
// pass (avoids the repeated byteLength scan); same bytes/errors as frame.mjs.
function writeTaggedValueKnownLen(buf, pos, value, key, strByteLen) {
  if (value === null) {
    buf[pos] = 0;
    return pos + 1;
  }
  if (typeof value === 'string') {
    buf[pos] = 1;
    pos += 1;
    pos = writeVarintAtFast(buf, pos, strByteLen);
    return writeUtf8AtFast(buf, pos, value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`style.${key}: non-finite number ${value}`);
    buf[pos] = 2;
    STYLE_RECORD_SCRATCH_F64[0] = value;
    buf.set(STYLE_RECORD_SCRATCH, pos + 1);
    return pos + 9;
  }
  if (typeof value === 'boolean') {
    buf[pos] = 3;
    buf[pos + 1] = value ? 1 : 0;
    return pos + 2;
  }
  throw new TypeError(`style.${key}: unsupported TaggedValue type ${typeof value}`);
}

function mapInlineEntries(bundle, resolveExternalKeyToKernelId) {
  if (!bundle.inline) return bundle;
  const inline = bundle.inline.map((entry) => {
    if (entry.kind !== 'element') return entry;
    const kernelId = resolveExternalKeyToKernelId(entry.nodeId, true);
    return { kind: 'element', nodeId: kernelId };
  });
  return { ...bundle, inline };
}

function normalizeBundleForNode(node, resolveExternalKeyToKernelId) {
  // M305 cold-path: most descriptor nodes carry none of the bundle inputs.
  // Probe the same fields with direct reads first; only when any input is
  // present fall through to the full normalization below (identical results).
  // Explicit-bundle aliases keep their order textBundle > text_bundle > bundle.
  let explicitBundle = node.textBundle;
  if (explicitBundle === undefined) explicitBundle = node.text_bundle;
  if (explicitBundle === undefined) explicitBundle = node.bundle;
  if (explicitBundle !== undefined && explicitBundle !== null) {
    // normalizeTextBundle has its own already-canonical fast path (strict
    // own-property sniff + canonical reconstruction); calling it keeps the
    // exact canonical 5-field object shape and error contract.
    const normalized = normalizeTextBundle(explicitBundle);
    return mapInlineEntries(normalized, resolveExternalKeyToKernelId);
  }
  const rawText = node.text;
  const rawInline = node.inline;
  let textMetricsInput = node.textMetrics;
  if (textMetricsInput === undefined) textMetricsInput = node.text_metrics;
  let fontMetricsInput = node.fontMetrics;
  if (fontMetricsInput === undefined) fontMetricsInput = node.font_metrics;
  if (rawInline == null
    && !(rawText !== undefined && rawText !== null && String(rawText).length > 0)
    && !fontMetricsInput && !textMetricsInput) {
    return null;
  }
  const textMetrics = buildTextMetrics(textMetricsInput);
  const fontMetrics = buildFontMetrics(fontMetricsInput);

  if (rawInline !== undefined && rawInline !== null) {
    const normalizedInline = rawInline.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const kind = pickField(entry, ['kind', 'type'], undefined);
      const isElement = kind === 'element' || kind === 1
        || (entry.nodeKey !== undefined)
        || (entry.nodeId !== undefined && kind !== 'text' && kind !== 0);
      if (isElement) {
        const refKey = pickField(entry, ['nodeKey', 'nodeId', 'id', 'key'], undefined);
        return { kind: 'element', nodeId: resolveExternalKeyToKernelId(refKey) };
      }
      return entry;
    });
    return normalizeTextBundle({
      text: rawText === undefined ? '' : String(rawText),
      inline: normalizedInline,
      textMetrics,
      fontMetrics,
      metricsRev: pickField(node, ['metricsRev', 'metrics_rev'], 0),
    });
  }

  if (rawText !== undefined && rawText !== null && String(rawText).length > 0) {
    const text = String(rawText);
    const advances = node.advances != null
      ? Array.from(node.advances, (v) => assertFinite(v, 'advance'))
      : null;
    const advSum = advances ? sumF32(advances) : 0;
    const baseAscent = fontMetrics ? fontMetrics.ascent : 14;
    const baseDescent = fontMetrics ? fontMetrics.descent : 4;
    const ta = textMetrics && textMetrics.ascent > 0 ? textMetrics.ascent : baseAscent;
    const td = textMetrics && textMetrics.descent > 0 ? textMetrics.descent : baseDescent;
    const width = textMetrics && textMetrics.width > 0 ? textMetrics.width : (advSum > 0 ? advSum : text.length * ta);
    const lineHeight = (textMetrics && textMetrics.lineBoxHeight) || (fontMetrics && fontMetrics.lineBoxHeight) || 20;
    const tm = textMetrics || {
      width,
      ascent: ta,
      descent: td,
      normalLineHeight: lineHeight,
      xHeight: ta * 0.5,
      strutAscent: ta,
      lineAscent: ta,
      lineBoxHeight: lineHeight,
    };
    const fm = fontMetrics || {
      ascent: ta,
      descent: td,
      strutAscent: ta,
      normalLineHeight: tm.normalLineHeight || lineHeight,
      lineAscent: ta,
      lineBoxHeight: lineHeight,
      primaryNormalLineHeight: tm.normalLineHeight || lineHeight,
      primaryLineAscent: ta,
    };
    const inline = [{
      kind: 'text',
      width,
      ascent: ta,
      descent: td,
      normalLineHeight: tm.normalLineHeight || fm.normalLineHeight || null,
      trimWidth: width,
      strutAscent: tm.strutAscent || ta,
      text,
      textOffset: 0,
      advances,
      lineAscent: tm.lineAscent || ta,
      lineBoxHeight: tm.lineBoxHeight || lineHeight,
      advanceOnly: false,
      naturalLineHeight: tm.normalLineHeight || fm.normalLineHeight || null,
      firstLine: null,
    }];
    return normalizeTextBundle({ text, inline, textMetrics: tm, fontMetrics: fm, metricsRev: node.metricsRev || 0 });
  }

  if (fontMetrics || textMetrics) {
    return normalizeTextBundle({ text: '', inline: null, textMetrics, fontMetrics, metricsRev: node.metricsRev || 0 });
  }
  // null = no bundle inputs: callers use the cached empty-bundle key, textRef and encoded bytes.
  return null;
}

function normalizeFirstLineInput(firstLineRaw, fallbackStyleId, resolveStyleId) {
  if (firstLineRaw == null) return null;
  const hasStyleKey = firstLineRaw.fontSize !== undefined || firstLineRaw.lineHeight !== undefined
    || firstLineRaw.fontWeight !== undefined || firstLineRaw.fontFamily !== undefined;
  const styleObj = firstLineRaw.style !== undefined
    ? firstLineRaw.style
    : (hasStyleKey ? (() => {
      const out = {};
      for (const [k, v] of Object.entries(firstLineRaw)) {
        if (k !== 'fontMetrics' && k !== 'font_metrics' && k !== 'styleId' && k !== 'style_id') out[k] = v;
      }
      return out;
    })() : undefined);
  const rawStyleId = firstLineRaw.styleId || firstLineRaw.style_id;
  let styleId;
  if (styleObj !== undefined) styleId = resolveStyleId(styleObj, undefined);
  else styleId = resolveStyleId(rawStyleId, fallbackStyleId);
  return {
    styleId,
    fontMetrics: buildFontMetrics(firstLineRaw.fontMetrics || firstLineRaw.font_metrics),
  };
}

function extractExternalKey(raw) {
  if (raw !== null && typeof raw === 'object') {
    let v = raw.key;
    if (v === undefined) v = raw.nodeKey;
    if (v === undefined) v = raw.node_key;
    if (v === undefined) v = raw.externalKey;
    if (v === undefined) v = raw.id;
    if (v !== undefined && v !== null) return v;
    if (raw.nodeId !== undefined && raw.nodeId !== null) return raw.nodeId;
    return raw;
  }
  return raw;
}

function encodeUtf8Local(str) {
  const s = String(str);
  const out = new Uint8Array(s.length * 3);
  let p = 0;
  for (let i = 0; i < s.length; i += 1) {
    let code = s.charCodeAt(i);
    if (code < 0x80) {
      out[p] = code;
      p += 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x800) {
      out[p] = 0xc0 | (code >> 6);
      out[p + 1] = 0x80 | (code & 0x3f);
      p += 2;
    } else if (code < 0x10000) {
      out[p] = 0xe0 | (code >> 12);
      out[p + 1] = 0x80 | ((code >> 6) & 0x3f);
      out[p + 2] = 0x80 | (code & 0x3f);
      p += 3;
    } else {
      out[p] = 0xf0 | (code >> 18);
      out[p + 1] = 0x80 | ((code >> 12) & 0x3f);
      out[p + 2] = 0x80 | ((code >> 6) & 0x3f);
      out[p + 3] = 0x80 | (code & 0x3f);
      p += 4;
    }
  }
  return p === out.length ? out : out.subarray(0, p);
}

function createSoaBuffers(capacity) {
  const cap = Math.max(16, capacity | 0);
  return {
    capacity: cap,
    boxCount: 0,
    stride: AUDIT_OUTPUT_STRIDE,
    nodeIds: new Uint32Array(cap),
    x: new Float32Array(cap),
    y: new Float32Array(cap),
    w: new Float32Array(cap),
    h: new Float32Array(cap),
    contentX: new Float32Array(cap),
    contentY: new Float32Array(cap),
    contentW: new Float32Array(cap),
    contentH: new Float32Array(cap),
    baselineY: new Float32Array(cap),
    flags: new Uint32Array(cap),
    lineCount: new Uint32Array(cap),
    boxIds: new Uint32Array(cap),
    boxRect: new Float32Array(cap * 4),
    boxContent: new Float32Array(cap * 4),
    raw: new Float32Array(cap * AUDIT_OUTPUT_STRIDE),
    nodeKeys: [],
  };
}

function ensureSoaCapacity(soa, needed) {
  if (needed <= soa.capacity) return;
  let nextCap = soa.capacity;
  while (nextCap < needed) nextCap *= 2;
  const grow = (old, scale = 1) => {
    const next = new old.constructor(nextCap * scale);
    next.set(old);
    return next;
  };
  soa.nodeIds = grow(soa.nodeIds);
  soa.flags = grow(soa.flags);
  soa.lineCount = grow(soa.lineCount);
  soa.boxIds = grow(soa.boxIds);
  soa.x = grow(soa.x);
  soa.y = grow(soa.y);
  soa.w = grow(soa.w);
  soa.h = grow(soa.h);
  soa.contentX = grow(soa.contentX);
  soa.contentY = grow(soa.contentY);
  soa.contentW = grow(soa.contentW);
  soa.contentH = grow(soa.contentH);
  soa.baselineY = grow(soa.baselineY);
  soa.boxRect = grow(soa.boxRect, 4);
  soa.boxContent = grow(soa.boxContent, 4);
  soa.raw = grow(soa.raw, AUDIT_OUTPUT_STRIDE);
  soa.capacity = nextCap;
}

function copySharedOutputToSoa(soa, sharedFloats, boxCount, stride, keyByNodeId) {
  ensureSoaCapacity(soa, boxCount);
  soa.raw.set(sharedFloats);
  const src = soa.raw;
  const nodeIds = soa.nodeIds;
  const xs = soa.x;
  const ys = soa.y;
  const ws = soa.w;
  const hs = soa.h;
  const cxs = soa.contentX;
  const cys = soa.contentY;
  const cws = soa.contentW;
  const chs = soa.contentH;
  const bls = soa.baselineY;
  const flags = soa.flags;
  const lineCounts = soa.lineCount;
  const boxIds = soa.boxIds;
  const rects = soa.boxRect;
  const contents = soa.boxContent;
  const nodeKeys = new Array(boxCount);
  const mapKeys = keyByNodeId !== null && keyByNodeId !== undefined;
  for (let i = 0, p = 0; i < boxCount; i += 1, p += stride) {
    const id = src[p] >>> 0;
    nodeIds[i] = id;
    boxIds[i] = id;
    if (mapKeys) {
      const key = keyByNodeId.get(id);
      nodeKeys[i] = key !== undefined ? key : id;
    } else {
      nodeKeys[i] = id;
    }
    const x = src[p + 1];
    const y = src[p + 2];
    const w = src[p + 3];
    const h = src[p + 4];
    const cx = src[p + 5];
    const cy = src[p + 6];
    const cw = src[p + 7];
    const ch = src[p + 8];
    xs[i] = x;
    ys[i] = y;
    ws[i] = w;
    hs[i] = h;
    cxs[i] = cx;
    cys[i] = cy;
    cws[i] = cw;
    chs[i] = ch;
    bls[i] = src[p + 9];
    flags[i] = src[p + 10] >>> 0;
    lineCounts[i] = src[p + 11] >>> 0;
    const q = i * 4;
    rects[q] = x;
    rects[q + 1] = y;
    rects[q + 2] = w;
    rects[q + 3] = h;
    contents[q] = cx;
    contents[q + 1] = cy;
    contents[q + 2] = cw;
    contents[q + 3] = ch;
  }
  soa.nodeKeys = nodeKeys;
  soa.boxCount = boxCount;
  return nodeKeys;
}

function hasLineOutputExports(api) {
  return Boolean(api)
    && typeof api.audit_line_output_ptr === 'function'
    && typeof api.audit_line_output_count === 'function'
    && typeof api.audit_line_output_stride === 'function';
}

function emptyLineSoa(available) {
  return {
    available,
    lineCount: 0,
    stride: AUDIT_LINE_STRIDE,
    nodeIds: new Uint32Array(0),
    nodeKeys: [],
    lineIndex: new Uint32Array(0),
    startChar: new Uint32Array(0),
    endChar: new Uint32Array(0),
    x: new Float32Array(0),
    width: new Float32Array(0),
    baselineY: new Float32Array(0),
    flags: new Uint32Array(0),
    raw: new Float32Array(0),
  };
}

// M522: read the kernel's per-line LineBox side buffer into a detached result
// snapshot. Legacy/mock export sets without the three audit_line_output_*
// exports degrade to an empty, available:false object instead of failing.
function readLineOutputSoa(api, status, keyByNodeId) {
  if (!hasLineOutputExports(api)) return emptyLineSoa(false);
  if (status !== AUDIT_STATUS_OK) return emptyLineSoa(true);
  const stride = _callWasm(api, api.audit_line_output_stride, [], 'audit_line_output_stride') >>> 0;
  const lineCount = _callWasm(api, api.audit_line_output_count, [], 'audit_line_output_count') >>> 0;
  if (lineCount === 0) return emptyLineSoa(true);
  if (stride !== AUDIT_LINE_STRIDE) {
    throw new AuditKernelSessionError(`audit_line_output_stride() must be ${AUDIT_LINE_STRIDE}, got ${stride}`, { code: 'WASM_ABI', status });
  }
  const ptr = _callWasm(api, api.audit_line_output_ptr, [], 'audit_line_output_ptr') >>> 0;
  const byteLength = lineCount * stride * 4;
  const buffer = api.memory && api.memory.buffer;
  if (!buffer || ptr % 4 !== 0 || ptr + byteLength > buffer.byteLength) {
    throw new AuditKernelSessionError(
      `audit_line_output_ptr()/${lineCount} rows out of bounds (ptr=${ptr}, bytes=${byteLength}, memory=${buffer ? buffer.byteLength : 0})`,
      { code: 'WASM_ABI', status },
    );
  }
  // Copy out immediately: the shared wasm line buffer is overwritten by the next audit_step.
  const raw = new Float32Array(new Float32Array(buffer, ptr, lineCount * stride));
  const nodeIds = new Uint32Array(lineCount);
  const lineIndex = new Uint32Array(lineCount);
  const startChar = new Uint32Array(lineCount);
  const endChar = new Uint32Array(lineCount);
  const xs = new Float32Array(lineCount);
  const widths = new Float32Array(lineCount);
  const baselines = new Float32Array(lineCount);
  const flags = new Uint32Array(lineCount);
  const mapKeys = keyByNodeId instanceof Map;
  const nodeKeys = new Array(lineCount);
  for (let i = 0, base = 0; i < lineCount; i += 1, base += stride) {
    const id = raw[base + AUDIT_LINE_COLUMNS.nodeId] >>> 0;
    nodeIds[i] = id;
    lineIndex[i] = raw[base + AUDIT_LINE_COLUMNS.lineIndex] >>> 0;
    startChar[i] = raw[base + AUDIT_LINE_COLUMNS.startChar] >>> 0;
    endChar[i] = raw[base + AUDIT_LINE_COLUMNS.endChar] >>> 0;
    xs[i] = raw[base + AUDIT_LINE_COLUMNS.x];
    widths[i] = raw[base + AUDIT_LINE_COLUMNS.width];
    baselines[i] = raw[base + AUDIT_LINE_COLUMNS.baselineY];
    flags[i] = raw[base + AUDIT_LINE_COLUMNS.flags] >>> 0;
    if (mapKeys) {
      const key = keyByNodeId.get(id);
      nodeKeys[i] = key !== undefined ? key : id;
    } else {
      nodeKeys[i] = id;
    }
  }
  return {
    available: true,
    lineCount,
    stride,
    nodeIds,
    nodeKeys,
    lineIndex,
    startChar,
    endChar,
    x: xs,
    width: widths,
    baselineY: baselines,
    flags,
    raw,
  };
}

export function validateAuditWasmExports(candidate) {
  const api = candidate && candidate.exports && !isExportsObject(candidate)
    ? candidate.exports
    : candidate;
  if (!api || typeof api !== 'object') {
    throw new AuditKernelSessionError('audit wasm exports object is required', { code: 'WASM_ABI' });
  }
  for (const name of REQUIRED_EXPORTS) {
    if (typeof api[name] !== 'function') {
      throw new AuditKernelSessionError(`audit wasm export ${name} is missing or not a function`, { code: 'WASM_ABI' });
    }
  }
  if (!api.memory || !api.memory.buffer) {
    throw new AuditKernelSessionError('audit wasm exports.memory must expose an ArrayBuffer buffer', { code: 'WASM_ABI' });
  }
  return api;
}

export async function instantiateAuditWasm(source, imports = {}) {
  if (typeof WebAssembly === 'undefined') {
    throw new AuditKernelSessionError('WebAssembly API is unavailable in this host', { code: 'WASM_UNAVAILABLE' });
  }
  if (source instanceof WebAssembly.Instance) return validateAuditWasmExports(source.exports);
  if (isExportsObject(source)) return validateAuditWasmExports(source);
  if (source && isExportsObject(source.exports)) return validateAuditWasmExports(source.exports);
  if (typeof WebAssembly.Module !== 'undefined' && source instanceof WebAssembly.Module) {
    return validateAuditWasmExports(new WebAssembly.Instance(source, imports || {}).exports);
  }
  if (isByteSource(source)) {
    const result = await WebAssembly.instantiate(source, imports || {});
    return validateAuditWasmExports(result.instance ? result.instance.exports : result);
  }
  throw new AuditKernelSessionError('unsupported wasm source: expected bytes, ArrayBuffer, Module, Instance, or exports', {
    code: 'WASM_SOURCE',
  });
}

export class AuditKernelSession {
  constructor(api, options = {}) {
    this.exports = validateAuditWasmExports(api);
    this.options = options || {};
    this._disposed = false;
    this._nextSessionId = 1;
    this._trees = new Map();

    this._styleIds = new Map();
    this._stylesById = new Map();
    this._styleKeysById = new Map();
    this._styleObjectIds = new WeakMap();
    this._styleMemoByRawKey = new Map();
    this._styleRawMemoEligibleIds = new Set();
    this._styleRecordsById = new Map();
    this._styleRecordList = null;
    this._styleStringBytesCache = new Map();
    this._fontMetricsIdCache = new Map();
    this._nextStyleId = 1;
    this._registerStyle({});

    this._textIds = new Map();
    this._encodedTextById = new Map();
    this._nextTextId = 1;

    this._tagBytesCache = new Map();
    this._cacheStats = {
      styleRecordEncodes: 0,
      fontMetricsIdComputes: 0,
      textBundleEncodes: 0,
      emptyBundleSkips: 0,
      tagEncodes: 0,
    };

    this._inputScratch = new Uint8Array(8192);
    this._inputU32 = new Uint32Array(this._inputScratch.buffer, this._inputScratch.byteOffset, this._inputScratch.length >>> 2);
    this._inputF32 = new Float32Array(this._inputScratch.buffer, this._inputScratch.byteOffset, this._inputScratch.length >>> 2);
    this._inputDataView = IS_LITTLE_ENDIAN ? null : new DataView(this._inputScratch.buffer, this._inputScratch.byteOffset, this._inputScratch.byteLength);
    this._styleScratch = new Uint8Array(16384);
    this._auxScratch = new Uint8Array(16384);
    this._auxLength = 0;
    this._soa = createSoaBuffers(this.options.capacity || 256);
    this._stats = {
      fullCount: 0,
      deltaCount: 0,
      resyncCount: 0,
      resyncRecoveredCount: 0,
      sessionFreeCount: 0,
      maxInputCapacity: 0,
      maxStyleCapacity: 0,
      maxAuxCapacity: 0,
      ignoredMissingRemoveCount: 0,
    };
  }

  get stats() {
    return { ...this._stats };
  }

  get soa() {
    this._assertAlive();
    return this._buildPublicSoa(0, null);
  }

  _assertAlive() {
    if (this._disposed) throw new AuditKernelSessionError('session binding is disposed', { code: 'DISPOSED' });
  }

  _allocSessionId() {
    for (let attempt = 0; attempt < 100000; attempt += 1) {
      const id = this._nextSessionId >>> 0 || 1;
      this._nextSessionId = (id + 1) >>> 0 || 1;
      let used = false;
      for (const rec of this._trees.values()) {
        if (rec.sessionId === id) {
          used = true;
          break;
        }
      }
      if (!used) return id;
    }
    throw new AuditKernelSessionError('no free u32 session id', { code: 'SESSION_ID_EXHAUSTED' });
  }

  _registerStyleResolved(styleObj) {
    // Identity fast path: _styleObjectIds holds only normalized style objects this
    // session created and never hands out (the registry object is private; callers
    // always receive a fresh copy), so an identity hit cannot observe caller mutation.
    const isObject = styleObj !== null && typeof styleObj === 'object';
    if (isObject) {
      const knownId = this._styleObjectIds.get(styleObj);
      if (knownId !== undefined) {
        const liveStyle = this._stylesById.get(knownId);
        if (liveStyle !== undefined) return { id: knownId, style: liveStyle, isNew: false };
        this._styleObjectIds.delete(styleObj);
      }
    }
    const input = styleObj || {};
    const inputIsPlain = isPlainStyleObject(input);
    // Base raw-content memo ran before normalizeStyle() and used the loose
    // isPlainObject(): non-strict-plain loose objects (Map/Date/ArrayBuffer...)
    // could hit a previously stored raw entry instead of throwing. Reconstruct
    // that lookup only for those exotic inputs; strict-plain inputs stay on the
    // fused canonical path below.
    if (!inputIsPlain && isObject) {
      const baseMemoHit = this._lookupBaseRawStyleMemo(styleObj);
      if (baseMemoHit !== undefined) return baseMemoHit;
    }
    // Mount-scoped content memo: the bridge builds a fresh style object per node
    // (241 nodes, 66 distinct styles), so identity alone never hits on the
    // production cold mount. normalizeStyleWithContentKey() computes the
    // canonical normalized style + frame.mjs content key in a single sorted pass
    // (same object/key/error/accessor-read semantics as normalizeStyle() +
    // styleContentKeyNormalized()), so the memo key preserves exact key/value
    // pairing and type tags. A hit reuses the canonical registered style.
    const normalized = normalizeStyleWithContentKey(input, inputIsPlain);
    const style = normalized.style;
    const key = normalized.key;
    if (!normalized.exotic) {
      const memoHit = this._styleMemoByRawKey.get(key);
      if (memoHit !== undefined) {
        const liveStyle = this._stylesById.get(memoHit.id);
        if (liveStyle !== undefined) return { id: memoHit.id, style: liveStyle, isNew: false };
        this._styleMemoByRawKey.delete(key);
      }
    }
    const existing = this._styleIds.get(key);
    if (existing !== undefined) {
      if (!normalized.exotic && this._styleMemoByRawKey.size < MAX_STYLE_RAW_MEMO) {
        const liveStyle = this._stylesById.get(existing);
        if (liveStyle !== undefined) this._styleMemoByRawKey.set(key, { id: existing, style: liveStyle });
      }
      // Canonical style objects stay private to the registry: callers receive a copy
      // (the fresh normalized style on this path already is one; _registerStyle copies).
      return { id: existing, style, isNew: false };
    }
    const id = this._nextStyleId++;
    if (id === 0 || id >= MAX_EXACT_F32_ID) {
      throw new AuditKernelSessionError('style_id space exhausted', { code: 'STYLE_ID_EXHAUSTED' });
    }
    const rawMemoEligible = !normalized.exotic && isObject
      && !normalized.hasNegZero && isBaseRawMemoEligible(styleObj);
    this._styleIds.set(key, id);
    this._stylesById.set(id, style);
    this._styleKeysById.set(id, key);
    this._styleObjectIds.set(style, id);
    if (rawMemoEligible && this._styleRawMemoEligibleIds.size < MAX_STYLE_RAW_MEMO) {
      this._styleRawMemoEligibleIds.add(id);
    }
    if (!normalized.exotic && this._styleMemoByRawKey.size < MAX_STYLE_RAW_MEMO) {
      this._styleMemoByRawKey.set(key, { id, style });
    }
    return { id, style, isNew: true };
  }

  _lookupBaseRawStyleMemo(styleObj) {
    const entries = rawStyleMemoEntries(styleObj);
    if (entries === null) return undefined;
    const style = {};
    for (let i = 0; i < entries.length; i += 1) {
      const entryKey = entries[i][0];
      if (entryKey === '__proto__') return undefined;
      style[entryKey] = entries[i][1];
    }
    const key = styleContentKeyNormalized(style);
    const existing = this._styleIds.get(key);
    if (existing === undefined || !this._styleRawMemoEligibleIds.has(existing)) return undefined;
    const liveStyle = this._stylesById.get(existing);
    if (liveStyle === undefined) return undefined;
    return { id: existing, style: liveStyle, isNew: false };
  }

  _registerStyle(styleObj) {
    const resolved = this._registerStyleResolved(styleObj);
    return { id: resolved.id, style: { ...resolved.style }, isNew: resolved.isNew };
  }

  _registerStyleId(styleObj) {
    return this._registerStyleResolved(styleObj).id;
  }

  _internTextBundle(bundle, key) {
    const resolvedKey = key === undefined ? textBundleContentKey(bundle) : key;
    let id = this._textIds.get(resolvedKey);
    if (id === undefined) {
      id = this._nextTextId++;
      this._textIds.set(resolvedKey, id);
    }
    return id;
  }

  _internEmptyTextBundle() {
    let id = this._textIds.get(EMPTY_TEXT_BUNDLE_KEY);
    if (id === undefined) {
      id = this._nextTextId++;
      this._textIds.set(EMPTY_TEXT_BUNDLE_KEY, id);
    }
    this._cacheStats.emptyBundleSkips += 1;
    return id;
  }

  _styleFontMetricsId(style) {
    const key = styleFontMetricsCacheKeyFast(style);
    let id = this._fontMetricsIdCache.get(key);
    if (id === undefined) {
      id = computeFontMetricsId(style);
      this._cacheStats.fontMetricsIdComputes += 1;
      if (this._fontMetricsIdCache.size < MAX_FONT_METRICS_ID_CACHE) this._fontMetricsIdCache.set(key, id);
    }
    return id;
  }

  _styleRecordBytes(id) {
    const cached = this._styleRecordsById.get(id);
    if (cached !== undefined) return cached;
    const style = this._stylesById.get(id);
    if (style === undefined) return encodeStyleRecord(style);
    const fontMetricsId = this._styleFontMetricsId(style);
    const simple = this._encodeSimpleStyleRecord(style, fontMetricsId);
    if (simple !== null) {
      this._cacheStats.styleRecordEncodes += 1;
      this._styleRecordsById.set(id, simple);
      return simple;
    }
    const keys = Object.keys(style);
    const knownIndex = [];
    const knownKey = [];
    const knownVal = [];
    const knownLen = [];
    const knownStrLen = [];
    const extraKey = [];
    const extraVal = [];
    const extraLen = [];
    const extraStrLen = [];
    const extraKeyLen = [];
    let knownBytes = 0;
    let extraBytes = 0;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const value = style[key];
      let valueLen;
      let strLen = 0;
      if (value === null) valueLen = 1;
      else if (typeof value === 'string') {
        strLen = utf8ByteLengthFast(value);
        valueLen = 1 + writeVarintSizeFast(strLen) + strLen;
      } else if (typeof value === 'number') valueLen = 9;
      else if (typeof value === 'boolean') valueLen = 2;
      else valueLen = 1;
      const index = STYLE_FIELD_INDEX_FAST.get(key);
      if (index !== undefined) {
        knownIndex.push(index);
        knownKey.push(key);
        knownVal.push(value);
        knownLen.push(valueLen);
        knownStrLen.push(strLen);
        knownBytes += writeVarintSizeFast(index) + valueLen;
      } else {
        const keyLen = utf8ByteLengthFast(key);
        extraKey.push(key);
        extraVal.push(value);
        extraLen.push(valueLen);
        extraStrLen.push(strLen);
        extraKeyLen.push(keyLen);
        extraBytes += writeVarintSizeFast(keyLen) + keyLen + valueLen;
      }
    }
    // Stable insertion sorts: known by wire field index, extras by key.
    for (let i = 1; i < knownIndex.length; i += 1) {
      const index = knownIndex[i];
      let j = i - 1;
      while (j >= 0 && knownIndex[j] > index) j -= 1;
      if (j !== i - 1) {
        const k = knownKey[i];
        const v = knownVal[i];
        const l = knownLen[i];
        const sl = knownStrLen[i];
        for (let m = i; m > j + 1; m -= 1) {
          knownIndex[m] = knownIndex[m - 1];
          knownKey[m] = knownKey[m - 1];
          knownVal[m] = knownVal[m - 1];
          knownLen[m] = knownLen[m - 1];
          knownStrLen[m] = knownStrLen[m - 1];
        }
        knownIndex[j + 1] = index;
        knownKey[j + 1] = k;
        knownVal[j + 1] = v;
        knownLen[j + 1] = l;
        knownStrLen[j + 1] = sl;
      }
    }
    let extrasSorted = true;
    for (let i = 1; i < extraKey.length; i += 1) {
      if (!(extraKey[i - 1] < extraKey[i])) { extrasSorted = false; break; }
    }
    if (!extrasSorted) {
      for (let i = 1; i < extraKey.length; i += 1) {
        const key = extraKey[i];
        let j = i - 1;
        while (j >= 0 && !(extraKey[j] < key)) j -= 1;
        if (j !== i - 1) {
          const v = extraVal[i];
          const l = extraLen[i];
          const sl = extraStrLen[i];
          const kl = extraKeyLen[i];
          for (let m = i; m > j + 1; m -= 1) {
            extraKey[m] = extraKey[m - 1];
            extraVal[m] = extraVal[m - 1];
            extraLen[m] = extraLen[m - 1];
            extraStrLen[m] = extraStrLen[m - 1];
            extraKeyLen[m] = extraKeyLen[m - 1];
          }
          extraKey[j + 1] = key;
          extraVal[j + 1] = v;
          extraLen[j + 1] = l;
          extraStrLen[j + 1] = sl;
          extraKeyLen[j + 1] = kl;
        }
      }
    }
    const knownCount = knownIndex.length;
    const extraCount = extraKey.length;
    const size = 2 + 4
      + writeVarintSizeFast(knownCount) + knownBytes
      + writeVarintSizeFast(extraCount) + extraBytes;
    const bytes = new Uint8Array(size);
    let pos = 0;
    bytes[pos] = STYLE_TYPED_MARKER;
    bytes[pos + 1] = STYLE_SCHEMA_REV;
    pos += 2;
    const fontMetricsBits = fontMetricsId >>> 0;
    bytes[pos] = fontMetricsBits & 0xff;
    bytes[pos + 1] = (fontMetricsBits >>> 8) & 0xff;
    bytes[pos + 2] = (fontMetricsBits >>> 16) & 0xff;
    bytes[pos + 3] = (fontMetricsBits >>> 24) & 0xff;
    pos += 4;
    pos = writeVarintAtFast(bytes, pos, knownCount);
    for (let i = 0; i < knownCount; i += 1) {
      pos = writeVarintAtFast(bytes, pos, knownIndex[i]);
      pos = writeTaggedValueKnownLen(bytes, pos, knownVal[i], knownKey[i], knownStrLen[i]);
    }
    pos = writeVarintAtFast(bytes, pos, extraCount);
    for (let i = 0; i < extraCount; i += 1) {
      const keyLen = extraKeyLen[i];
      pos = writeVarintAtFast(bytes, pos, keyLen);
      pos = writeUtf8AtFast(bytes, pos, extraKey[i]);
      pos = writeTaggedValueKnownLen(bytes, pos, extraVal[i], extraKey[i], extraStrLen[i]);
    }
    this._cacheStats.styleRecordEncodes += 1;
    this._styleRecordsById.set(id, bytes);
    return bytes;
  }

  // Fast path for the bridge's canonical cold-mount style shape: every field is
  // a known wire field (index < 128) holding a short (<128 byte) pure-ASCII
  // string. Emits the exact canonical StyleRecord bytes directly; any other
  // shape (numeric/bool/null values, extras, non-ASCII, long values) returns
  // null and takes the general encoder below with the same bytes/errors.
  _encodeSimpleStyleRecord(style, fontMetricsId) {
    const keys = Object.keys(style);
    const keyCount = keys.length;
    if (keyCount > 127) return null;
    const idx = new Array(keyCount);
    const vals = new Array(keyCount);
    const cache = this._styleStringBytesCache;
    for (let i = 0; i < keyCount; i += 1) {
      const key = keys[i];
      const index = STYLE_FIELD_INDEX_FAST.get(key);
      if (index === undefined || index > 127) return null;
      const value = style[key];
      if (typeof value !== 'string') return null;
      const len = value.length;
      if (len > 127) return null;
      let encoded = cache.get(value);
      if (encoded === undefined) {
        const bytes = new Uint8Array(len);
        for (let j = 0; j < len; j += 1) {
          const code = value.charCodeAt(j);
          if (code > 0x7f) return null;
          bytes[j] = code;
        }
        encoded = bytes;
        if (cache.size < 512) cache.set(value, encoded);
      }
      idx[i] = index;
      vals[i] = encoded;
    }
    for (let i = 1; i < keyCount; i += 1) {
      const index = idx[i];
      let j = i - 1;
      while (j >= 0 && idx[j] > index) j -= 1;
      if (j !== i - 1) {
        const v = vals[i];
        for (let m = i; m > j + 1; m -= 1) {
          idx[m] = idx[m - 1];
          vals[m] = vals[m - 1];
        }
        idx[j + 1] = index;
        vals[j + 1] = v;
      }
    }
    let size = 8;
    for (let i = 0; i < keyCount; i += 1) size += 3 + vals[i].length;
    const bytes = new Uint8Array(size);
    bytes[0] = STYLE_TYPED_MARKER;
    bytes[1] = STYLE_SCHEMA_REV;
    const fm = fontMetricsId >>> 0;
    bytes[2] = fm & 0xff;
    bytes[3] = (fm >>> 8) & 0xff;
    bytes[4] = (fm >>> 16) & 0xff;
    bytes[5] = (fm >>> 24) & 0xff;
    bytes[6] = keyCount;
    let pos = 7;
    for (let i = 0; i < keyCount; i += 1) {
      const valueBytes = vals[i];
      bytes[pos] = idx[i];
      bytes[pos + 1] = 1;
      bytes[pos + 2] = valueBytes.length;
      pos += 3;
      bytes.set(valueBytes, pos);
      pos += valueBytes.length;
    }
    bytes[pos] = 0;
    return bytes;
  }

  _encodeTagBytes(tag) {
    const text = String(tag || '');
    let bytes = this._tagBytesCache.get(text);
    if (bytes === undefined) {
      bytes = encodeUtf8Local(text);
      this._cacheStats.tagEncodes += 1;
      if (this._tagBytesCache.size < MAX_TAG_BYTES_CACHE) this._tagBytesCache.set(text, bytes);
    }
    return bytes;
  }

  _encodedTextBundleBytes(textRef, bundle) {
    if (bundle === undefined || bundle === null || bundle === EMPTY_TEXT_BUNDLE) return EMPTY_TEXT_BUNDLE_BYTES;
    const normalized = typeof bundle.text === 'string'
      && typeof bundle.metricsRev === 'number'
      && 'inline' in bundle
      && 'textMetrics' in bundle
      && 'fontMetrics' in bundle;
    if (!normalized) return encodeTextBundle(bundle);
    if (bundle.text === '' && bundle.inline === null && bundle.textMetrics === null
      && bundle.fontMetrics === null && bundle.metricsRev === 0) return EMPTY_TEXT_BUNDLE_BYTES;
    if (Number.isInteger(textRef) && textRef > 0) {
      const cached = this._encodedTextById.get(textRef);
      if (cached !== undefined) return cached;
      const bytes = encodeNormalizedTextBundle(bundle);
      this._cacheStats.textBundleEncodes += 1;
      this._encodedTextById.set(textRef, bytes);
      return bytes;
    }
    return encodeNormalizedTextBundle(bundle);
  }

  _internWatermarks() {
    return { styleId: this._nextStyleId, textId: this._nextTextId };
  }

  _rollbackUncommittedInterns(mark) {
    if (!mark) return;
    for (const [id, style] of Array.from(this._stylesById.entries())) {
      if (id >= mark.styleId) {
        this._stylesById.delete(id);
        const key = this._styleKeysById.get(id);
        this._styleKeysById.delete(id);
        this._styleIds.delete(key !== undefined ? key : styleContentKey(style));
        this._styleRecordsById.delete(id);
        this._styleObjectIds.delete(style);
        this._styleRawMemoEligibleIds.delete(id);
      }
    }
    for (const [key, id] of Array.from(this._textIds.entries())) {
      if (id >= mark.textId) {
        this._textIds.delete(key);
        this._encodedTextById.delete(id);
      }
    }
    // Raw-content memo entries pointing at rolled-back style ids must not survive;
    // a later mount must re-register instead of reusing a dead id.
    for (const [memoKey, hit] of Array.from(this._styleMemoByRawKey.entries())) {
      if (hit.id >= mark.styleId) this._styleMemoByRawKey.delete(memoKey);
    }
  }

  _resolveStyleId(raw, fallbackStyleId) {
    if (raw === undefined || raw === null) return fallbackStyleId || this._registerStyleId({});
    if (isPlainObject(raw)) return this._registerStyleId(raw);
    if (typeof raw === 'number' && this._stylesById.has(raw)) return raw;
    throw new TypeError(`cannot resolve styleId from ${String(raw)}`);
  }

  _resetAux() {
    this._auxLength = 0;
  }

  _auxReserve(extra) {
    if (this._auxLength + extra <= this._auxScratch.length) return;
    let next = this._auxScratch.length;
    while (next < this._auxLength + extra) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this._auxScratch.subarray(0, this._auxLength));
    this._auxScratch = grown;
  }

  _auxPushBytes(bytes) {
    this._auxReserve(bytes.byteLength);
    this._auxScratch.set(bytes, this._auxLength);
    const offset = this._auxLength;
    this._auxLength += bytes.byteLength;
    return offset;
  }

  _auxPushFontMetrics(fm) {
    this._auxReserve(35);
    const view = new DataView(this._auxScratch.buffer);
    let p = this._auxLength;
    view.setFloat32(p, fm.ascent || 0, true); p += 4;
    view.setFloat32(p, fm.descent || 0, true); p += 4;
    view.setFloat32(p, fm.strutAscent || 0, true); p += 4;
    if (fm.normalLineHeight == null) { this._auxScratch[p] = 0; p += 1; }
    else { this._auxScratch[p] = 1; view.setFloat32(p + 1, fm.normalLineHeight, true); p += 5; }
    view.setFloat32(p, fm.lineAscent || 0, true); p += 4;
    view.setFloat32(p, fm.lineBoxHeight || 0, true); p += 4;
    if (fm.primaryNormalLineHeight == null) { this._auxScratch[p] = 0; p += 1; }
    else { this._auxScratch[p] = 1; view.setFloat32(p + 1, fm.primaryNormalLineHeight, true); p += 5; }
    if (fm.primaryLineAscent == null) { this._auxScratch[p] = 0; p += 1; }
    else { this._auxScratch[p] = 1; view.setFloat32(p + 1, fm.primaryLineAscent, true); p += 5; }
    const offset = this._auxLength;
    this._auxLength = p;
    return offset;
  }

  _writeStyleBuffer(styleIdsToUpload) {
    const count = styleIdsToUpload.length;
    const scratch = this._styleScratch;
    if (count === 0) {
      scratch[0] = 0;
      scratch[1] = 0;
      scratch[2] = 0;
      scratch[3] = 0;
      return 4;
    }
    // M305 cold-path: single pass. Record bytes are cached after first encode,
    // so resolving them twice (size pass + copy pass) was pure overhead on the
    // cold mount. Collect once, size once, copy once; byte layout unchanged.
    let records = this._styleRecordList;
    if (records === null || records.length < count) {
      records = new Array(count);
      this._styleRecordList = records;
    }
    let total = 4;
    for (let i = 0; i < count; i += 1) {
      const bytes = this._styleRecordBytes(styleIdsToUpload[i]);
      records[i] = bytes;
      total += 8 + bytes.byteLength;
    }
    let buf = scratch;
    if (total > buf.length) {
      let cap = buf.length;
      while (cap < total) cap *= 2;
      buf = new Uint8Array(cap);
      this._styleScratch = buf;
    }
    buf[0] = count & 0xff;
    buf[1] = (count >>> 8) & 0xff;
    buf[2] = (count >>> 16) & 0xff;
    buf[3] = (count >>> 24) & 0xff;
    let pos = 4;
    for (let i = 0; i < count; i += 1) {
      const id = styleIdsToUpload[i] >>> 0;
      const bytes = records[i];
      const byteLength = bytes.byteLength >>> 0;
      buf[pos] = id & 0xff;
      buf[pos + 1] = (id >>> 8) & 0xff;
      buf[pos + 2] = (id >>> 16) & 0xff;
      buf[pos + 3] = (id >>> 24) & 0xff;
      buf[pos + 4] = byteLength & 0xff;
      buf[pos + 5] = (byteLength >>> 8) & 0xff;
      buf[pos + 6] = (byteLength >>> 16) & 0xff;
      buf[pos + 7] = (byteLength >>> 24) & 0xff;
      pos += 8;
      buf.set(bytes, pos);
      pos += byteLength;
    }
    return pos;
  }

  _ensureInputScratch(byteLength) {
    if (this._inputScratch.length < byteLength) {
      let cap = this._inputScratch.length;
      while (cap < byteLength) cap *= 2;
      this._inputScratch = new Uint8Array(cap);
      this._inputU32 = new Uint32Array(this._inputScratch.buffer, this._inputScratch.byteOffset, cap >>> 2);
      this._inputF32 = new Float32Array(this._inputScratch.buffer, this._inputScratch.byteOffset, cap >>> 2);
      this._inputDataView = IS_LITTLE_ENDIAN ? null : new DataView(this._inputScratch.buffer, this._inputScratch.byteOffset, this._inputScratch.byteLength);
    }
  }

  _writeNodeRecord(base, rec) {
    if (IS_LITTLE_ENDIAN && (base & 3) === 0) {
      const i = base >>> 2;
      const u32 = this._inputU32;
      const f32 = this._inputF32;
      u32[i] = rec.kernelNodeId >>> 0;
      u32[i + 1] = rec.parentLocal | 0;
      u32[i + 2] = rec.styleId >>> 0;
      u32[i + 3] = rec.flags >>> 0;
      u32[i + 4] = (rec.textBundleOff || 0) >>> 0;
      u32[i + 5] = rec.order >>> 0;
      u32[i + 6] = (rec.firstFontOff || 0) >>> 0;
      u32[i + 7] = (rec.firstStyleId || 0) >>> 0;
      f32[i + 8] = rec.intrinsicW || 0;
      f32[i + 9] = rec.intrinsicH || 0;
      u32[i + 10] = (rec.colSpan || 1) >>> 0;
      u32[i + 11] = (rec.rowSpan || 1) >>> 0;
      u32[i + 12] = (rec.tagOff || 0) >>> 0;
      u32[i + 13] = (rec.tagLen || 0) >>> 0;
      u32[i + 14] = (rec.parentKernelNodeId || 0) >>> 0;
      u32[i + 15] = 0;
      return;
    }
    const p = base;
    let view = this._inputDataView;
    if (view === null || view === undefined) {
      view = new DataView(this._inputScratch.buffer, this._inputScratch.byteOffset, this._inputScratch.byteLength);
      this._inputDataView = view;
    }
    view.setUint32(p + 0, rec.kernelNodeId >>> 0, true);
    view.setInt32(p + 4, rec.parentLocal | 0, true);
    view.setUint32(p + 8, rec.styleId >>> 0, true);
    view.setUint32(p + 12, rec.flags >>> 0, true);
    view.setUint32(p + 16, (rec.textBundleOff || 0) >>> 0, true);
    view.setUint32(p + 20, rec.order >>> 0, true);
    view.setUint32(p + 24, (rec.firstFontOff || 0) >>> 0, true);
    view.setUint32(p + 28, (rec.firstStyleId || 0) >>> 0, true);
    view.setFloat32(p + 32, rec.intrinsicW || 0, true);
    view.setFloat32(p + 36, rec.intrinsicH || 0, true);
    view.setUint32(p + 40, (rec.colSpan || 1) >>> 0, true);
    view.setUint32(p + 44, (rec.rowSpan || 1) >>> 0, true);
    view.setUint32(p + 48, (rec.tagOff || 0) >>> 0, true);
    view.setUint32(p + 52, (rec.tagLen || 0) >>> 0, true);
    view.setUint32(p + 56, (rec.parentKernelNodeId || 0) >>> 0, true);
    view.setUint32(p + 60, 0, true);
  }

  _writeBuffersToWasm(inputByteLength, styleByteLength) {
    const api = this.exports;
    // M916: ensure_capacity may grow wasm memory (detaching any view created
    // before it). Re-read api.memory.buffer only AFTER all three calls, and
    // never cache a Uint8Array/Float32Array across them.
    _callWasm(api, api.audit_input_ensure_capacity, [Math.max(64, inputByteLength)], 'audit_input_ensure_capacity');
    _callWasm(api, api.audit_style_ensure_capacity, [Math.max(64, styleByteLength, 4)], 'audit_style_ensure_capacity');
    _callWasm(api, api.audit_aux_ensure_capacity, [Math.max(64, this._auxLength)], 'audit_aux_ensure_capacity');

    this._stats.maxInputCapacity = Math.max(this._stats.maxInputCapacity, _callWasm(api, api.audit_input_capacity, [], 'audit_input_capacity') >>> 0);
    this._stats.maxStyleCapacity = Math.max(this._stats.maxStyleCapacity, _callWasm(api, api.audit_style_capacity, [], 'audit_style_capacity') >>> 0);
    this._stats.maxAuxCapacity = Math.max(this._stats.maxAuxCapacity, _callWasm(api, api.audit_aux_capacity, [], 'audit_aux_capacity') >>> 0);

    const buffer = api.memory.buffer;
    if (inputByteLength > 0) {
      const inputPtr = _callWasm(api, api.audit_input_ptr, [], 'audit_input_ptr') >>> 0;
      new Uint8Array(buffer, inputPtr, inputByteLength).set(this._inputScratch.subarray(0, inputByteLength));
    }
    const styleWriteLen = Math.max(4, styleByteLength);
    {
      const stylePtr = _callWasm(api, api.audit_style_ptr, [], 'audit_style_ptr') >>> 0;
      new Uint8Array(buffer, stylePtr, styleWriteLen).set(this._styleScratch.subarray(0, styleWriteLen));
    }
    if (this._auxLength > 0) {
      const auxPtr = _callWasm(api, api.audit_aux_ptr, [], 'audit_aux_ptr') >>> 0;
      new Uint8Array(buffer, auxPtr, this._auxLength).set(this._auxScratch.subarray(0, this._auxLength));
    }
  }

  _resolveTree(treeKey, required = true) {
    const record = this._trees.get(treeKey);
    if (!record && required) {
      throw new AuditKernelSessionError(`treeKey '${String(treeKey)}' is not mounted; call mountTree first`, {
        code: 'TREE_NOT_MOUNTED',
        treeKey,
      });
    }
    return record;
  }

  _emptyModel(viewport) {
    return {
      viewport,
      nodes: new Map(),
      roots: [],
      orderedNodes: [],
      nodeIdByKey: new Map(),
      keyByNodeId: new Map(),
      nextKernelNodeId: 1,
    };
  }

  _buildModelFromDescriptor(record, descriptor) {
    const vpRaw = descriptor.viewport || (descriptor.width !== undefined ? {
      width: descriptor.width,
      height: descriptor.height,
      dpr: descriptor.dpr === undefined ? 1 : descriptor.dpr,
    } : (record ? record.viewport : { width: 800, height: 600, dpr: 1 }));
    const viewport = normalizeViewport({
      width: vpRaw.width,
      height: vpRaw.height,
      dpr: vpRaw.dpr === undefined ? 1 : vpRaw.dpr,
    });

    const model = this._emptyModel(viewport);
    if (record) {
      model.nodeIdByKey = new Map(record.nodeIdByKey);
      model.keyByNodeId = new Map(record.keyByNodeId);
      model.nextKernelNodeId = record.nextKernelNodeId || 1;
    }

    const inputNodes = Array.isArray(descriptor.nodes)
      ? descriptor.nodes
      : descriptor.nodes instanceof Map
        ? Array.from(descriptor.nodes.values())
        : isPlainObject(descriptor.nodes)
          ? Object.values(descriptor.nodes)
          : [];

    const explicitRoots = Array.isArray(descriptor.roots)
      ? descriptor.roots.map((k) => extractExternalKey(k))
      : null;

    const aliasToKey = new Map();
    const seenKeys = new Set();
    const keys = new Array(inputNodes.length);
    for (let i = 0; i < inputNodes.length; i += 1) {
      const raw = inputNodes[i];
      const key = extractExternalKey(raw);
      if (key === undefined || key === null) throw new TypeError('mountTree: node key must not be null/undefined');
      if (seenKeys.has(key)) throw new TypeError(`mountTree: duplicate node key ${String(key)} in descriptor`);
      seenKeys.add(key);
      keys[i] = key;
      if (!model.nodeIdByKey.has(key)) {
        if (model.nextKernelNodeId >= MAX_EXACT_F32_ID) {
          throw new AuditKernelSessionError('kernel node_id exhausted', { code: 'NODE_ID_EXHAUSTED' });
        }
        const id = model.nextKernelNodeId++;
        model.nodeIdByKey.set(key, id);
        model.keyByNodeId.set(id, key);
      }
      aliasToKey.set(key, key);
      if (raw && typeof raw === 'object') {
        let alias = raw.id;
        if (alias !== undefined && !aliasToKey.has(alias)) aliasToKey.set(alias, key);
        alias = raw.nodeId;
        if (alias !== undefined && !aliasToKey.has(alias)) aliasToKey.set(alias, key);
        alias = raw.node_id;
        if (alias !== undefined && !aliasToKey.has(alias)) aliasToKey.set(alias, key);
      }
    }

    const resolveRefKey = (ref) => {
      if (ref === undefined || ref === null || ref === ROOT_SENTINEL || ref === -1) return null;
      const target = extractExternalKey(ref);
      if (aliasToKey.has(target)) return aliasToKey.get(target);
      if (model.nodes.has(target) || model.nodeIdByKey.has(target)) return target;
      return target;
    };

    const resolveExternalKeyToKernelId = (refKey, preferKernelNodeId = false) => {
      if (preferKernelNodeId && typeof refKey === 'number' && Number.isInteger(refKey)) {
        const byKidKey = model.keyByNodeId.get(refKey);
        if (byKidKey !== undefined && seenKeys.has(byKidKey)) return model.nodeIdByKey.get(byKidKey);
      }
      const mappedKey = resolveRefKey(refKey);
      if (mappedKey === null || mappedKey === undefined) {
        throw new AuditKernelSessionError(`unresolved node reference ${String(refKey)}`, { code: 'UNKNOWN_NODE_KEY' });
      }
      if (!model.nodeIdByKey.has(mappedKey)) {
        if (!preferKernelNodeId && typeof mappedKey === 'number' && Number.isInteger(mappedKey)) {
          const byKidKey = model.keyByNodeId.get(mappedKey);
          if (byKidKey !== undefined && seenKeys.has(byKidKey)) return model.nodeIdByKey.get(byKidKey);
        }
        const id = model.nextKernelNodeId++;
        model.nodeIdByKey.set(mappedKey, id);
        model.keyByNodeId.set(id, mappedKey);
      }
      return model.nodeIdByKey.get(mappedKey);
    };

    for (let idx = 0; idx < inputNodes.length; idx += 1) {
      const raw = inputNodes[idx];
      const extKey = keys[idx];
      const kernelNodeId = model.nodeIdByKey.get(extKey);
      // M305 cold-path: direct alias reads (no per-node keys-array allocation),
      // keeping the full alias order parentKey > parent_key > parentId >
      // parent_id > parent, identical to the old pickField call. First
      // defined alias wins, so an explicit null parentKey shadows parent_key.
      let parentRef = raw.parentKey;
      if (parentRef === undefined) parentRef = raw.parent_key;
      if (parentRef === undefined) parentRef = raw.parentId;
      if (parentRef === undefined) parentRef = raw.parent_id;
      if (parentRef === undefined) parentRef = raw.parent;
      const parentKey = resolveRefKey(parentRef);

      const styleRaw = raw.style !== undefined ? raw.style : (raw.computedStyle !== undefined ? raw.computedStyle : raw.styleId);
      const styleId = this._resolveStyleId(styleRaw, undefined);
      let bundle;
      let bundleKey;
      let textRef;
      const normalizedBundle = normalizeBundleForNode(raw, resolveExternalKeyToKernelId);
      if (normalizedBundle === null) {
        bundle = EMPTY_TEXT_BUNDLE;
        bundleKey = EMPTY_TEXT_BUNDLE_KEY;
        textRef = this._internEmptyTextBundle();
      } else {
        bundle = normalizedBundle;
        bundleKey = textBundleContentKey(bundle);
        textRef = this._internTextBundle(bundle, bundleKey);
      }

      let firstLine = null;
      const firstLineRaw = pickFirstLineRef(raw);
      if (firstLineRaw != null) {
        firstLine = normalizeFirstLineInput(firstLineRaw, undefined, (s, fb) => this._resolveStyleId(s, fb));
      }

      const intrinsicRaw = raw.intrinsic;
      const orderRaw = pickOrderRef(raw);
      const node = {
        key: extKey,
        kernelNodeId,
        id: kernelNodeId,
        parentKey: model.nodes.has(extKey) && parentKey === null ? null : (parentKey === extKey ? null : parentKey),
        parentKernelNodeId: null,
        order: orderRaw === undefined ? idx : (Number(orderRaw) >>> 0),
        styleId,
        textRef,
        bundle,
        bundleKey,
        tag: String(raw.tag || ''),
        colSpan: (pickColSpanRef(raw) || 1) >>> 0,
        rowSpan: (pickRowSpanRef(raw) || 1) >>> 0,
        intrinsic: intrinsicRaw != null ? [assertFinite(intrinsicRaw[0], 'intrinsic[0]'), assertFinite(intrinsicRaw[1], 'intrinsic[1]')] : null,
        firstLine,
        transformContainingBlock: Boolean(pickTransformCbRef(raw)),
      };
      model.nodes.set(extKey, node);
    }
    const childrenMap = new Map();
    for (const [key, node] of model.nodes) {
      if (node.parentKey === null || !model.nodes.has(node.parentKey) || node.parentKey === key) {
        node.parentKey = null;
        model.roots.push(key);
      } else {
        if (!childrenMap.has(node.parentKey)) childrenMap.set(node.parentKey, []);
        childrenMap.get(node.parentKey).push(key);
      }
    }

    if (explicitRoots) {
      const rootSet = new Set(explicitRoots);
      for (const key of explicitRoots) {
        if (!model.nodes.has(key)) throw new TypeError(`roots entry ${String(key)} not found in nodes`);
        model.nodes.get(key).parentKey = null;
      }
      model.roots = model.roots.filter((key) => rootSet.has(key));
      for (const key of explicitRoots) if (!model.roots.includes(key)) model.roots.push(key);
      for (const [pKey, list] of childrenMap) {
        childrenMap.set(pKey, list.filter((k) => model.nodes.get(k).parentKey === pKey));
      }
    }

    const cmp = (a, b) => {
      const na = model.nodes.get(a);
      const nb = model.nodes.get(b);
      return (na.order - nb.order) || (na.kernelNodeId - nb.kernelNodeId);
    };
    model.roots.sort(cmp);
    for (const list of childrenMap.values()) list.sort(cmp);
    for (let pos = 0; pos < model.roots.length; pos += 1) model.nodes.get(model.roots[pos]).order = pos;

    const seen = new Set();
    const stack = model.roots.slice().reverse();
    while (stack.length > 0) {
      const key = stack.pop();
      if (seen.has(key)) throw new AuditKernelSessionError(`cycle detected at node ${String(key)}`, { code: 'CYCLE' });
      seen.add(key);
      const node = model.nodes.get(key);
      model.orderedNodes.push(node);
      const kids = childrenMap.get(key);
      if (kids) for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
    if (model.orderedNodes.length !== model.nodes.size) {
      throw new AuditKernelSessionError('descriptor has unreachable/cyclic nodes', { code: 'CYCLE' });
    }
    for (const node of model.orderedNodes) {
      node.parentKernelNodeId = node.parentKey !== null && model.nodes.has(node.parentKey)
        ? model.nodes.get(node.parentKey).kernelNodeId
        : null;
    }
    return model;
  }

  _buildFullRecords(model) {
    this._auxLength = 0;
    const ordered = model.orderedNodes;
    const count = ordered.length;
    const localIndexByKey = new Map();
    for (let i = 0; i < count; i += 1) {
      localIndexByKey.set(ordered[i].key, i);
    }
    const records = new Array(count);
    const F = AUDIT_NODE_FLAGS;
    const FLAG_HAS_TEXT = F.HAS_TEXT;
    const FLAG_FIRST_LINE = F.FIRST_LINE;
    const FLAG_HAS_FIRST_FONT_METRICS = F.HAS_FIRST_FONT_METRICS;
    const FLAG_HAS_INTRINSIC = F.HAS_INTRINSIC;
    const FLAG_TRANSFORM_CB = F.TRANSFORM_CB;
    let auxLen = 0;
    let auxBuf = this._auxScratch;
    let prevTagText = null;
    let prevTagBytes = null;
    for (let i = 0; i < count; i += 1) {
      const node = ordered[i];
      const tagText = node.tag;
      let tagBytes;
      if (tagText === prevTagText) {
        tagBytes = prevTagBytes;
      } else {
        tagBytes = this._encodeTagBytes(tagText);
        prevTagText = tagText;
        prevTagBytes = tagBytes;
      }
      const tagBytesLen = tagBytes.length;
      if (auxLen + tagBytesLen > auxBuf.length) {
        this._auxLength = auxLen;
        this._auxReserve(tagBytesLen);
        auxBuf = this._auxScratch;
      }
      const tagOff = auxLen;
      auxBuf.set(tagBytes, auxLen);
      auxLen += tagBytesLen;
      const bundleForNode = node.bundle;
      const bundleBytes = bundleForNode === EMPTY_TEXT_BUNDLE
        ? EMPTY_TEXT_BUNDLE_BYTES
        : this._encodedTextBundleBytes(node.textRef, bundleForNode);
      const bundleLen = bundleBytes.length;
      if (auxLen + bundleLen > auxBuf.length) {
        this._auxLength = auxLen;
        this._auxReserve(bundleLen);
        auxBuf = this._auxScratch;
      }
      const textBundleOff = auxLen;
      auxBuf.set(bundleBytes, auxLen);
      auxLen += bundleLen;
      let flags = FLAG_HAS_TEXT;
      let firstFontOff = 0;
      let firstStyleId = 0;
      const firstLine = node.firstLine;
      if (firstLine) {
        flags |= FLAG_FIRST_LINE;
        firstStyleId = firstLine.styleId;
        const firstFont = firstLine.fontMetrics;
        if (firstFont) {
          flags |= FLAG_HAS_FIRST_FONT_METRICS;
          this._auxLength = auxLen;
          firstFontOff = this._auxPushFontMetrics(firstFont);
          auxLen = this._auxLength;
          auxBuf = this._auxScratch;
        }
      }
      let intrinsicW = 0;
      let intrinsicH = 0;
      const intrinsic = node.intrinsic;
      if (intrinsic) {
        flags |= FLAG_HAS_INTRINSIC;
        intrinsicW = intrinsic[0];
        intrinsicH = intrinsic[1];
      }
      if (node.transformContainingBlock) flags |= FLAG_TRANSFORM_CB;
      const parentKey = node.parentKey;
      let parentLocal;
      if (parentKey === null) {
        parentLocal = AUDIT_ROOT_LOCAL;
      } else {
        parentLocal = localIndexByKey.get(parentKey);
        if (parentLocal === undefined) {
          throw new AuditKernelSessionError(`parent ${String(parentKey)} missing from Full snapshot`, { code: 'UNKNOWN_PARENT' });
        }
      }
      records[i] = {
        kernelNodeId: node.kernelNodeId,
        parentLocal,
        parentKernelNodeId: node.parentKernelNodeId || 0,
        styleId: node.styleId,
        flags,
        order: node.order >>> 0,
        firstStyleId,
        intrinsicW,
        intrinsicH,
        colSpan: node.colSpan || 1,
        rowSpan: node.rowSpan || 1,
        textBundleOff,
        firstFontOff,
        tagOff,
        tagLen: tagBytesLen,
      };
    }
    this._auxLength = auxLen;
    return records;
  }

  _runCanonicalFull(record, model) {
    const api = this.exports;
    const viewport = model.viewport;
    // M916: audit_session_new returns 2 on a non-positive/non-finite viewport
    // (it does not register the session). normalizeViewport allows 0 width /
    // height, so check the return: a rejected new must surface as a non-OK
    // Full (needsFull + rollback in the caller), never as a silently-lost
    // session whose following step could be misread as OK.
    const newStatus = _callWasm(api, api.audit_session_new, [record.sessionId, viewport.width, viewport.height, viewport.dpr || 1], 'audit_session_new') | 0;
    if (newStatus !== AUDIT_STATUS_OK) {
      this._stats.fullCount += 1;
      return newStatus;
    }
    const records = this._buildFullRecords(model);
    const count = records.length;
    const byteLength = count * AUDIT_NODE_STRIDE;
    this._ensureInputScratch(byteLength);
    // M305 cold-path: _buildFullRecords already materialized the ordered
    // records (aux/tag/text offsets resolved, one loop over orderedNodes);
    // this loop only serializes them into the input scratch in record order.
    for (let i = 0; i < count; i += 1) {
      const rec = records[i];
      this._writeNodeRecord(i * AUDIT_NODE_STRIDE, rec);
    }
    const allStyleIds = Array.from(this._stylesById.keys());
    const styleByteLength = this._writeStyleBuffer(allStyleIds);
    this._writeBuffersToWasm(byteLength, styleByteLength);
    const status = _callWasmStepStatus(api, record.sessionId, AUDIT_STEP_FULL, count, viewport.width, viewport.height);
    this._stats.fullCount += 1;
    if (status === AUDIT_STATUS_OK) {
      record.knownStyleIds = new Set(allStyleIds);
      record.live = true;
    }
    return status;
  }

  _commitModel(record, model) {
    record.nodes = model.nodes;
    record.roots = model.roots;
    record.orderedNodes = model.orderedNodes;
    record.viewport = model.viewport;
    record.nodeIdByKey = model.nodeIdByKey;
    record.keyByNodeId = model.keyByNodeId;
    record.nextKernelNodeId = model.nextKernelNodeId;
    record.liveKeyByNodeId = model.keyByNodeId;
    record.lastRemovedKeys = Array.isArray(model.removedKeys) ? model.removedKeys.slice() : [];
    record.lastIgnoredMissingRemoveCount = model.ignoredMissingRemoveCount || 0;
    this._stats.ignoredMissingRemoveCount = (this._stats.ignoredMissingRemoveCount || 0) + (model.ignoredMissingRemoveCount || 0);
    record.live = true;
    record.hasMountedOnce = true;
  }

  mountTree(treeKey, descriptor = {}) {
    this._assertAlive();
    if (treeKey === undefined || treeKey === null) throw new TypeError('mountTree: treeKey is required');
    if (!isPlainObject(descriptor)) throw new TypeError('mountTree: descriptor must be an object');

    const hadRecord = this._trees.has(treeKey);
    let record = this._trees.get(treeKey);
    if (!record) {
      record = {
        treeKey,
        sessionId: this._allocSessionId(),
        nodes: new Map(),
        roots: [],
        orderedNodes: [],
        nodeIdByKey: new Map(),
        keyByNodeId: new Map(),
        liveKeyByNodeId: new Map(),
        nextKernelNodeId: 1,
        viewport: { width: 800, height: 600, dpr: 1 },
        live: false,
        hasMountedOnce: false,
        knownStyleIds: new Set(),
      };
    }

    const internMark = this._internWatermarks();
    let model;
    try {
      model = this._buildModelFromDescriptor(record, descriptor);
    } catch (err) {
      this._rollbackUncommittedInterns(internMark);
      throw err;
    }
    let status;
    try {
      status = this._runCanonicalFull(record, model);
    } catch (err) {
      // M916: a wasm trap must not leave a phantom committed tree behind.
      this._rollbackUncommittedInterns(internMark);
      record.live = false;
      // A brand-new treeKey never committed: drop the uncommitted record so
      // hasTree/sessionInfo stay false (mirrors the non-OK path below).
      if (!hadRecord) this._trees.delete(treeKey);
      throw err;
    }
    if (status === AUDIT_STATUS_OK) {
      this._trees.set(treeKey, record);
      this._commitModel(record, model);
    } else {
      this._rollbackUncommittedInterns(internMark);
      if (hadRecord) record.live = false;
      // M916: a fresh treeKey whose Full failed (incl. rejected
      // audit_session_new) must not linger as a mounted-but-empty record.
      if (!hadRecord) this._trees.delete(treeKey);
    }
    return this._makeResult(status, model.viewport, {
      kind: 'full',
      treeKey,
      keyByNodeId: status === AUDIT_STATUS_OK ? record.liveKeyByNodeId : model.keyByNodeId,
      resyncRecovered: false,
      needsFull: status !== AUDIT_STATUS_OK,
    });
  }

  _publicNodeToRaw(node) {
    return {
      key: node.key,
      parentKey: node.parentKey,
      order: node.order,
      style: this._stylesById.get(node.styleId) || {},
      textBundle: node.bundle,
      tag: node.tag,
      colSpan: node.colSpan,
      rowSpan: node.rowSpan,
      intrinsic: node.intrinsic,
      firstLine: node.firstLine,
      transformContainingBlock: node.transformContainingBlock,
    };
  }

  /**
   * Applies an external-key patch to shadow model Maps and commits nothing on throw.
   * options.refSpace defaults to 'externalKey' (see AUDIT_REF_SPACE contract at top of file).
   * Returns a model descriptor consumed by _runCanonicalFull / _runDeltaBatch and _commitModel.
   */
  _applyPatchToModel(record, patch, options = {}) {
    const internMark = this._internWatermarks();
    try {
      return this._applyPatchToModelInner(record, patch, options);
    } catch (err) {
      this._rollbackUncommittedInterns(internMark);
      throw err;
    }
  }

  _applyPatchToModelInner(record, patch, options = {}) {
    const patchOptions = isPlainObject(options) ? options : {};
    const committedNodes = record.nodes;
    const nodes = new Map();
    for (const [k, n] of committedNodes) {
      const copy = { ...n };
      delete copy._meta;
      nodes.set(k, copy);
    }
    const nodeIdByKey = new Map(record.nodeIdByKey);
    const keyByNodeId = new Map(record.keyByNodeId);
    let nextKernelNodeId = record.nextKernelNodeId || 1;
    let viewport = record.viewport;
    let forceFull = !record.live || !record.hasMountedOnce;
    const touchedKeys = new Set();
    const removedKeys = [];
    const removedKeySet = new Set();
    const explicitParentByNodeKey = new Map();
    let ignoredMissingRemoveCount = 0;

    const defaultRefSpace = normalizeAuditRefSpace(
      patchOptions.refSpace !== undefined
        ? patchOptions.refSpace
        : (patch.refSpace !== undefined ? patch.refSpace : AUDIT_REF_SPACE.EXTERNAL_KEY),
    );

    const childrenByParent = new Map();
    const detachFromParent = (k, pk) => {
      if (pk === null || pk === undefined || pk === k) return;
      const sibs = childrenByParent.get(pk);
      if (sibs) {
        sibs.delete(k);
        if (sibs.size === 0) childrenByParent.delete(pk);
      }
    };
    const attachToParent = (k, pk) => {
      if (pk === null || pk === undefined || pk === k) return;
      let sibs = childrenByParent.get(pk);
      if (!sibs) {
        sibs = new Set();
        childrenByParent.set(pk, sibs);
      }
      sibs.add(k);
    };
    for (const [k, n] of nodes) attachToParent(k, n.parentKey);

    const vpPatch = patch.viewport;
    if (vpPatch || patch.width !== undefined || patch.height !== undefined) {
      const w = vpPatch && vpPatch.width !== undefined ? vpPatch.width : (patch.width !== undefined ? patch.width : viewport.width);
      const h = vpPatch && vpPatch.height !== undefined ? vpPatch.height : (patch.height !== undefined ? patch.height : viewport.height);
      const d = vpPatch && vpPatch.dpr !== undefined ? vpPatch.dpr : (patch.dpr !== undefined ? patch.dpr : (viewport.dpr || 1));
      viewport = normalizeViewport({ width: w, height: h, dpr: d });
    }

    const keyForKernelNodeId = (rawId) => {
      const id = typeof rawId === 'number' ? rawId : Number(rawId);
      if (!Number.isInteger(id) || id <= 0) return undefined;
      const mappedKey = keyByNodeId.get(id);
      if (mappedKey === undefined || !nodes.has(mappedKey)) return undefined;
      return nodes.get(mappedKey).kernelNodeId === id ? mappedKey : undefined;
    };

    // Returns an external key (or null for root sentinels). In 'externalKey' space keyByNodeId is NEVER consulted.
    const mapExternalFromRef = (ref, refSpace = defaultRefSpace) => {
      if (ref === undefined || ref === null || ref === ROOT_SENTINEL || ref === -1) return null;
      const space = normalizeAuditRefSpace(refSpace);
      if (ref !== null && typeof ref === 'object') {
        if (ref.refSpace !== undefined) {
          if (normalizeAuditRefSpace(ref.refSpace) === AUDIT_REF_SPACE.KERNEL_NODE_ID) {
            return keyForKernelNodeId(ref.kernelNodeId !== undefined ? ref.kernelNodeId : ref.nodeId);
          }
          return ref.kernelNodeId !== undefined && ref.kernelNodeId !== null
            ? ref.kernelNodeId
            : extractExternalKey(ref);
        }
        if (!hasExternalKeyField(ref) && ref.kernelNodeId !== undefined && ref.kernelNodeId !== null) {
          return keyForKernelNodeId(ref.kernelNodeId);
        }
        return extractExternalKey(ref);
      }
      if (space === AUDIT_REF_SPACE.KERNEL_NODE_ID) return keyForKernelNodeId(ref);
      return extractExternalKey(ref);
    };

    const opTargetRef = (op) => {
      const hasKernelField = op.kernelNodeId !== undefined && op.kernelNodeId !== null;
      const hasExternalField = op.key !== undefined || op.nodeId !== undefined || op.node_id !== undefined || op.id !== undefined;
      if (hasKernelField && !hasExternalField) {
        return { kernelNodeId: op.kernelNodeId, ...(op.refSpace !== undefined ? { refSpace: op.refSpace } : {}) };
      }
      return pickField(op, ['key', 'nodeId', 'node_id', 'id'], undefined);
    };

    // TextBundle inline element entries carry kernelNodeIds for the Rust ABI.
    // Normalized textBundle entries pass preferKernelNodeId=true (already numeric node_id); raw inline fields
    // (nodeKey/key/nodeId) default to external key first and only then a live numeric kernelNodeId match.
    const resolveInlineElementKernelId = (refKey, preferKernelNodeId = false) => {
      if (refKey !== undefined && refKey !== null && refKey !== ROOT_SENTINEL) {
        if (refKey !== null && typeof refKey === 'object' && !hasExternalKeyField(refKey) && refKey.kernelNodeId !== undefined) {
          const byId = keyForKernelNodeId(refKey.kernelNodeId);
          if (byId !== undefined) return nodes.get(byId).kernelNodeId;
        } else {
          const extKey = extractExternalKey(refKey);
          if (preferKernelNodeId && typeof extKey === 'number' && Number.isInteger(extKey)) {
            const byId = keyForKernelNodeId(extKey);
            if (byId !== undefined) return nodes.get(byId).kernelNodeId;
          }
          if (extKey !== null && extKey !== undefined && nodes.has(extKey)) return nodes.get(extKey).kernelNodeId;
          if (typeof extKey === 'number' && Number.isInteger(extKey)) {
            const byId = keyForKernelNodeId(extKey);
            if (byId !== undefined) return nodes.get(byId).kernelNodeId;
          }
        }
      }
      throw new AuditKernelSessionError(`unknown inline element node reference ${String(refKey)} in patch`, { code: 'UNKNOWN_NODE_KEY' });
    };

    // Reuses an existing node's already-normalized bundle and working parent without re-mapping kernelNodeIds.
    const rawForExisting = (node) => {
      const raw = this._publicNodeToRaw(node);
      delete raw.textBundle;
      delete raw.parentKey;
      return raw;
    };

    const applyNodeUpsert = (raw, defaultIncludeParent = false, upsertRefSpace = defaultRefSpace) => {
      let extKey;
      if (raw && typeof raw === 'object' && !hasExternalKeyField(raw) && raw.kernelNodeId !== undefined && raw.kernelNodeId !== null) {
        extKey = keyForKernelNodeId(raw.kernelNodeId);
        if (extKey === undefined) {
          throw new AuditKernelSessionError(`unknown kernelNodeId ${String(raw.kernelNodeId)} in upsert`, { code: 'UNKNOWN_NODE_KEY' });
        }
      } else {
        extKey = extractExternalKey(raw);
      }
      if (extKey === undefined || extKey === null) throw new TypeError('patch node entry requires key or id');
      const committed = committedNodes.get(extKey) || null;
      const prevNode = nodes.get(extKey) || null;

      if (!prevNode && removedKeySet.has(extKey)) {
        // Same-batch remove then re-insert of the same external key: rebuild via Full for clean slot mapping.
        forceFull = true;
      }

      let kernelNodeId = prevNode ? prevNode.kernelNodeId : 0;
      if (!kernelNodeId) {
        if (nextKernelNodeId >= MAX_EXACT_F32_ID) throw new RangeError('kernel node_id exhausted');
        kernelNodeId = nextKernelNodeId++;
        nodeIdByKey.set(extKey, kernelNodeId);
        keyByNodeId.set(kernelNodeId, extKey);
      }

      // Compute current values by inheriting omitted fields from the current working node, then
      // diff against the pre-batch committed snapshot (committed) to derive dirty/change flags.
      let styleId = prevNode ? prevNode.styleId : (committed ? committed.styleId : this._registerStyle({}).id);
      const styleRaw = raw.style !== undefined ? raw.style : (raw.computedStyle !== undefined ? raw.computedStyle : raw.styleId);
      if (styleRaw !== undefined) styleId = this._resolveStyleId(styleRaw, styleId);
      const styleChanged = !committed || committed.styleId !== styleId;

      const bundleInputPresent = raw.text !== undefined || raw.textBundle !== undefined || raw.text_bundle !== undefined
        || raw.bundle !== undefined || raw.inline !== undefined || raw.textMetrics !== undefined || raw.fontMetrics !== undefined;
      let bundle;
      let bundleKey;
      let textRef;
      if (!bundleInputPresent && prevNode) {
        bundle = prevNode.bundle;
        bundleKey = prevNode.bundleKey;
        textRef = prevNode.textRef;
      } else if (!bundleInputPresent && committed) {
        bundle = committed.bundle;
        bundleKey = committed.bundleKey;
        textRef = committed.textRef;
      } else {
        const normalizedBundle = normalizeBundleForNode(raw, resolveInlineElementKernelId);
        if (normalizedBundle === null) {
          bundle = EMPTY_TEXT_BUNDLE;
          bundleKey = EMPTY_TEXT_BUNDLE_KEY;
          textRef = this._internEmptyTextBundle();
        } else {
          bundle = normalizedBundle;
          bundleKey = textBundleContentKey(bundle);
          textRef = this._internTextBundle(bundle, bundleKey);
        }
      }
      const textChanged = !committed || committed.bundleKey !== bundleKey;

      let parentKey = prevNode ? prevNode.parentKey : (committed ? committed.parentKey : null);
      let includeParent = defaultIncludeParent || !committed;
      const hasParentField = Object.prototype.hasOwnProperty.call(raw, 'parentKey')
        || Object.prototype.hasOwnProperty.call(raw, 'parentId')
        || Object.prototype.hasOwnProperty.call(raw, 'parent')
        || Object.prototype.hasOwnProperty.call(raw, 'newParentId');
      if (hasParentField) {
        const rawParent = raw.parentKey !== undefined ? raw.parentKey
          : raw.parentId !== undefined ? raw.parentId
          : raw.newParentId !== undefined ? raw.newParentId : raw.parent;
        const mapped = mapExternalFromRef(rawParent, upsertRefSpace);
        if (mapped !== parentKey) includeParent = true;
        parentKey = mapped;
        if (parentKey === null || parentKey === undefined) explicitParentByNodeKey.delete(extKey);
        else explicitParentByNodeKey.set(extKey, parentKey);
      }

      const orderRaw = pickField(raw, ['order', 'orderIndex'], undefined);
      const order = orderRaw !== undefined ? (Number(orderRaw) >>> 0) : (prevNode ? prevNode.order : (committed ? committed.order : 0));
      const orderChangedVsWorking = prevNode && orderRaw !== undefined && (Number(orderRaw) >>> 0) !== prevNode.order;
      const orderChanged = orderRaw !== undefined && (!committed || (Number(orderRaw) >>> 0) !== committed.order || orderChangedVsWorking);
      if (orderChanged) includeParent = true;

      const tag = pickField(raw, ['tag'], prevNode ? prevNode.tag : (committed ? committed.tag : ''));
      const tagChanged = Boolean(committed) && String(tag || '') !== String(committed.tag || '');

      const intrinsicRaw = raw.intrinsic !== undefined ? raw.intrinsic : (prevNode ? prevNode.intrinsic : (committed ? committed.intrinsic : null));
      const intrinsic = intrinsicRaw != null ? [assertFinite(intrinsicRaw[0], 'intrinsic[0]'), assertFinite(intrinsicRaw[1], 'intrinsic[1]')] : null;

      const hasFirstLineField = Object.prototype.hasOwnProperty.call(raw, 'firstLine') || Object.prototype.hasOwnProperty.call(raw, 'first_line');
      const firstLineRaw = raw.firstLine !== undefined ? raw.firstLine : (raw.first_line !== undefined ? raw.first_line : (prevNode ? prevNode.firstLine : (committed ? committed.firstLine : null)));
      let firstLine = null;
      if (firstLineRaw != null) {
        firstLine = hasFirstLineField || !prevNode
          ? normalizeFirstLineInput(firstLineRaw, prevNode && prevNode.firstLine ? prevNode.firstLine.styleId : undefined, (s, fb) => this._resolveStyleId(s, fb))
          : prevNode.firstLine;
      }
      const firstLineChanged = Boolean(committed) && (JSON.stringify(committed.firstLine || null) !== JSON.stringify(firstLine || null));

      const colSpan = (pickField(raw, ['colSpan', 'col_span'], prevNode ? prevNode.colSpan : (committed ? committed.colSpan : 1)) || 1) >>> 0;
      const rowSpan = (pickField(raw, ['rowSpan', 'row_span'], prevNode ? prevNode.rowSpan : (committed ? committed.rowSpan : 1)) || 1) >>> 0;
      const spanChanged = Boolean(committed) && (committed.colSpan !== colSpan || committed.rowSpan !== rowSpan);
      const transformContainingBlock = raw.transformContainingBlock !== undefined
        ? Boolean(raw.transformContainingBlock)
        : Boolean(prevNode ? prevNode.transformContainingBlock : (committed ? committed.transformContainingBlock : false));

      let opFlags = 0;
      if (committed && tagChanged) opFlags |= AUDIT_NODE_FLAGS.SET_TAG;
      if (committed && spanChanged) opFlags |= AUDIT_NODE_FLAGS.SET_SPAN;
      if (committed && hasFirstLineField && !firstLine) opFlags |= AUDIT_NODE_FLAGS.CLEAR_FIRST_LINE;
      if (hasFirstLineField && firstLine) opFlags &= ~AUDIT_NODE_FLAGS.CLEAR_FIRST_LINE;
      if (styleChanged) opFlags |= AUDIT_NODE_FLAGS.SET_STYLE;
      if (!committed) opFlags |= AUDIT_NODE_FLAGS.IS_NEW;
      const parentChanged = !committed || parentKey !== committed.parentKey;
      if (parentChanged || orderChanged) opFlags |= AUDIT_NODE_FLAGS.MOVE;
      if (raw.replaceChildren) opFlags |= AUDIT_NODE_FLAGS.REPLACE_CHILDREN;

      const prevMeta = prevNode && prevNode._meta
        ? prevNode._meta
        : { includeText: false, includeParent: false, includeFirstLine: false, extraFlags: 0 };
      const mergedMeta = {
        includeText: Boolean(prevMeta.includeText) || !committed || textChanged || bundleInputPresent,
        includeParent: Boolean(prevMeta.includeParent) || includeParent,
        includeFirstLine: Boolean(prevMeta.includeFirstLine) || !committed || (hasFirstLineField && (firstLine !== null || firstLineChanged)),
        extraFlags: (prevMeta.extraFlags | opFlags) & ~(
          (hasFirstLineField && firstLine) ? AUDIT_NODE_FLAGS.CLEAR_FIRST_LINE : 0
        ),
      };

      const node = {
        key: extKey,
        kernelNodeId,
        id: kernelNodeId,
        parentKey,
        parentId: null,
        order,
        styleId,
        textRef,
        bundle,
        bundleKey,
        tag: String(tag || ''),
        colSpan,
        rowSpan,
        intrinsic,
        firstLine,
        transformContainingBlock,
        _meta: mergedMeta,
      };
      if (prevNode) detachFromParent(extKey, prevNode.parentKey);
      nodes.set(extKey, node);
      attachToParent(extKey, parentKey);
      touchedKeys.add(extKey);
    };

    // Iterative BFS over childrenByParent: O(subtree size), no recursion, deterministic root-first order.
    // Missing external keys are ignored idempotently and never fall back to keyByNodeId.
    const removeRef = (ref, refSpace = defaultRefSpace, countIgnored = true) => {
      const key = mapExternalFromRef(ref, refSpace);
      if (key === null || key === undefined || !nodes.has(key)) {
        if (countIgnored) ignoredMissingRemoveCount += 1;
        return false;
      }
      const queue = [key];
      const inSubtree = new Set(queue);
      for (let qi = 0; qi < queue.length; qi += 1) {
        const cur = queue[qi];
        const kids = childrenByParent.get(cur);
        if (!kids) continue;
        for (const childKey of kids) {
          if (inSubtree.has(childKey) || !nodes.has(childKey)) continue;
          inSubtree.add(childKey);
          queue.push(childKey);
        }
      }
      for (const k of queue) {
        const node = nodes.get(k);
        if (!node) continue;
        detachFromParent(k, node.parentKey);
        childrenByParent.delete(k);
        nodes.delete(k);
        removedKeys.push(k);
        removedKeySet.add(k);
        explicitParentByNodeKey.delete(k);
        touchedKeys.delete(k);
        if (nodeIdByKey.get(k) === node.kernelNodeId) nodeIdByKey.delete(k);
        if (keyByNodeId.get(node.kernelNodeId) === k) keyByNodeId.delete(node.kernelNodeId);
      }
      return true;
    };

    for (const ref of patch.remove || patch.removeKeys || []) removeRef(ref, defaultRefSpace, true);

    const rawNodes = Array.isArray(patch.nodes)
      ? patch.nodes
      : patch.nodes instanceof Map
        ? Array.from(patch.nodes.values())
        : (patch.node ? [patch.node] : []);
    for (const raw of rawNodes) {
      const rawSpace = raw && raw.refSpace !== undefined ? raw.refSpace : defaultRefSpace;
      if (raw && raw.remove === true) removeRef(raw, rawSpace, true);
      else applyNodeUpsert(raw, raw && raw.parentKey !== undefined, rawSpace);
    }

    const ops = Array.isArray(patch.ops) ? patch.ops : [];
    for (const op of ops) {
      if (!isPlainObject(op)) throw new TypeError('patch op must be an object');
      const opSpace = op.refSpace !== undefined ? op.refSpace : defaultRefSpace;
      const opName = String(pickField(op, ['op', 'type', 'kind'], '')).toLowerCase().replace(/_/g, '');
      switch (opName) {
        case 'setviewport': {
          const vpRaw = op.viewport || op;
          viewport = normalizeViewport({
            width: vpRaw.width === undefined ? viewport.width : vpRaw.width,
            height: vpRaw.height === undefined ? viewport.height : vpRaw.height,
            dpr: vpRaw.dpr === undefined ? (viewport.dpr || 1) : vpRaw.dpr,
          });
          break;
        }
        case 'setstyle': {
          const key = mapExternalFromRef(opTargetRef(op), opSpace);
          const prev = nodes.get(key);
          if (!prev) throw new AuditKernelSessionError(`SetStyle on unknown node ${String(key)}`, { code: 'UNKNOWN_NODE_KEY' });
          let st = {};
          if (op.style !== undefined) st = op.style;
          else if (op.styleId !== undefined && op.styleId !== null) {
            st = this._stylesById.get(this._resolveStyleId(op.styleId, undefined));
          }
          applyNodeUpsert({ key, style: st }, false, opSpace);
          break;
        }
        case 'settext': {
          const key = mapExternalFromRef(opTargetRef(op), opSpace);
          const prev = nodes.get(key);
          if (!prev) throw new AuditKernelSessionError(`SetText on unknown node ${String(key)}`, { code: 'UNKNOWN_NODE_KEY' });
          const textInput = op.bundle || op.textBundle || (op.text !== undefined ? op.text : '');
          if (typeof textInput === 'string') {
            applyNodeUpsert({
              key,
              text: textInput,
              advances: op.advances,
              fontMetrics: op.fontMetrics || (prev.bundle && prev.bundle.fontMetrics),
              textMetrics: op.textMetrics,
            }, false, opSpace);
          } else {
            applyNodeUpsert({ key, textBundle: textInput }, false, opSpace);
          }
          break;
        }
        case 'insertnode':
        case 'insert': {
          const rec = op.record || op.node || op;
          applyNodeUpsert(rec, true, rec && rec.refSpace !== undefined ? rec.refSpace : opSpace);
          break;
        }
        case 'removesubtree':
        case 'remove':
        case 'removenode': {
          removeRef(opTargetRef(op), opSpace, true);
          break;
        }
        case 'movenode':
        case 'move': {
          const key = mapExternalFromRef(opTargetRef(op), opSpace);
          const prev = nodes.get(key);
          if (!prev) throw new AuditKernelSessionError(`Move on unknown node ${String(key)}`, { code: 'UNKNOWN_NODE_KEY' });
          const newParentRaw = op.parentKey !== undefined ? op.parentKey : (op.parentId !== undefined ? op.parentId : op.parent);
          const order = op.order === undefined ? prev.order : (Number(op.order) >>> 0);
          applyNodeUpsert({
            ...rawForExisting(prev),
            parentKey: newParentRaw === undefined ? null : newParentRaw,
            order,
          }, true, opSpace);
          break;
        }
        case 'setchildrenorder': {
          const parentRef = pickField(op, ['parentKey', 'parentId', 'parent'], null);
          const parentKey = parentRef === null ? null : mapExternalFromRef(parentRef, opSpace);
          if (parentKey !== null && parentKey !== undefined && !nodes.has(parentKey)) {
            throw new AuditKernelSessionError(`SetChildrenOrder on unknown parent ${String(parentKey)}`, { code: 'UNKNOWN_NODE_KEY' });
          }
          const childRefs = op.childKeys || op.childIds || op.children || op.ids || [];
          for (let i = 0; i < childRefs.length; i += 1) {
            const ck = mapExternalFromRef(childRefs[i], opSpace);
            const childNode = nodes.get(ck);
            if (!childNode) throw new AuditKernelSessionError(`child ${String(ck)} not found`, { code: 'UNKNOWN_NODE_KEY' });
            applyNodeUpsert({ ...rawForExisting(childNode), parentKey: parentRef, order: i }, true, opSpace);
          }
          break;
        }
        case 'replacechildren': {
          const parentRef = pickField(op, ['parentKey', 'parentId', 'parent'], null);
          const parentKey = parentRef === null ? null : mapExternalFromRef(parentRef, opSpace);
          if (parentKey !== null && parentKey !== undefined && !nodes.has(parentKey)) {
            throw new AuditKernelSessionError(`ReplaceChildren on unknown parent ${String(parentKey)}`, { code: 'UNKNOWN_NODE_KEY' });
          }
          const childRefs = op.childKeys || op.childIds || op.children || op.ids || [];
          // Snapshot child descriptors BEFORE removing any subtree so cross-level descendants never fail lookup.
          const collected = [];
          for (let i = 0; i < childRefs.length; i += 1) {
            const ck = mapExternalFromRef(childRefs[i], opSpace);
            const found = nodes.get(ck) || committedNodes.get(ck) || null;
            if (!found) throw new AuditKernelSessionError(`child ${String(ck)} not found`, { code: 'UNKNOWN_NODE_KEY' });
            collected.push({ key: ck, node: { ...found } });
          }
          const keepKeys = new Set(collected.map((entry) => entry.key));
          const toRemove = [];
          for (const [k, n] of nodes) {
            if (n.parentKey === parentKey && !keepKeys.has(k)) toRemove.push(k);
          }
          for (const k of toRemove) removeRef(k, AUDIT_REF_SPACE.EXTERNAL_KEY, false);
          for (let i = 0; i < collected.length; i += 1) {
            const { key: ck, node: saved } = collected[i];
            applyNodeUpsert({
              ...rawForExisting(saved),
              key: ck,
              parentKey: parentRef,
              order: i,
            }, true, opSpace);
          }
          forceFull = true;
          break;
        }
        case 'reset': {
          for (const key of Array.from(nodes.keys())) removeRef(key, AUDIT_REF_SPACE.EXTERNAL_KEY, false);
          forceFull = true;
          break;
        }
        case 'invalidate': {
          const nodeRef = opTargetRef(op);
          if (nodeRef !== null && nodeRef !== undefined) {
            const key = mapExternalFromRef(nodeRef, opSpace);
            if (!nodes.has(key)) {
              throw new AuditKernelSessionError(`Invalidate on unknown node ${String(key)}`, { code: 'UNKNOWN_NODE_KEY' });
            }
            const prev = nodes.get(key);
            applyNodeUpsert(rawForExisting(prev), false, opSpace);
            const n = nodes.get(key);
            if (!n._meta) n._meta = { includeText: false, includeParent: false, includeFirstLine: false, extraFlags: 0 };
            n._meta = {
              includeText: Boolean(n._meta.includeText),
              includeParent: Boolean(n._meta.includeParent),
              includeFirstLine: Boolean(n._meta.includeFirstLine),
              extraFlags: (n._meta.extraFlags || 0) | AUDIT_NODE_FLAGS.REPLACE_CHILDREN,
            };
          } else {
            forceFull = true;
          }
          break;
        }
        default:
          throw new TypeError(`unsupported delta op '${op.op || op.type || op.kind}'`);
      }
    }

    // Validate explicitly supplied parent refs after all upserts/ops so same-batch forward refs resolve,
    // while nonexistent parents (including removed external keys colliding with kernelNodeIds) fail atomically.
    for (const [nodeKey, parentKey] of explicitParentByNodeKey) {
      if (!nodes.has(nodeKey)) continue;
      if (parentKey !== null && parentKey !== undefined && parentKey !== nodeKey && !nodes.has(parentKey)) {
        throw new AuditKernelSessionError(`parent ${String(parentKey)} not found for node ${String(nodeKey)} in patch`, {
          code: 'UNKNOWN_NODE_KEY',
        });
      }
    }

    const childrenMap = new Map();
    const roots = [];
    for (const [key, n] of nodes) {
      if (n.parentKey === null || n.parentKey === undefined || !nodes.has(n.parentKey) || n.parentKey === key) {
        n.parentKey = null;
        roots.push(key);
      } else {
        if (!childrenMap.has(n.parentKey)) childrenMap.set(n.parentKey, []);
        childrenMap.get(n.parentKey).push(key);
      }
    }
    const cmp = (a, b) => {
      const na = nodes.get(a);
      const nb = nodes.get(b);
      return (na.order - nb.order) || (na.kernelNodeId - nb.kernelNodeId);
    };
    roots.sort(cmp);
    for (const list of childrenMap.values()) list.sort(cmp);
    for (let pos = 0; pos < roots.length; pos += 1) {
      nodes.get(roots[pos]).order = pos;
    }

    const seen = new Set();
    const orderedNodes = [];
    const stack = roots.slice().reverse();
    while (stack.length > 0) {
      const key = stack.pop();
      if (seen.has(key)) {
        throw new AuditKernelSessionError(`cycle detected at node ${String(key)}`, { code: 'CYCLE' });
      }
      seen.add(key);
      orderedNodes.push(nodes.get(key));
      const kids = childrenMap.get(key);
      if (kids) for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
    if (orderedNodes.length !== nodes.size) {
      throw new AuditKernelSessionError('patch produces unreachable/cyclic nodes', { code: 'CYCLE' });
    }

    for (const n of orderedNodes) {
      n.parentKernelNodeId = n.parentKey !== null ? (nodes.get(n.parentKey) ? nodes.get(n.parentKey).kernelNodeId : null) : null;
      n.parentId = n.parentKernelNodeId;
    }

    const localIndexByKey = new Map();
    for (let i = 0; i < orderedNodes.length; i += 1) localIndexByKey.set(orderedNodes[i].key, i);

    const touchedEntries = [];
    for (const key of touchedKeys) {
      const n = nodes.get(key);
      if (!n) continue;
      const meta = n._meta || { includeText: false, includeParent: false, includeFirstLine: false, extraFlags: 0 };
      delete n._meta;
      touchedEntries.push({
        key,
        kernelNodeId: n.kernelNodeId,
        parentKey: n.parentKey,
        parentKernelNodeId: n.parentKernelNodeId,
        styleId: n.styleId,
        order: n.order,
        tag: n.tag,
        colSpan: n.colSpan,
        rowSpan: n.rowSpan,
        intrinsic: n.intrinsic,
        firstLine: n.firstLine,
        transformContainingBlock: n.transformContainingBlock,
        bundle: n.bundle,
        textRef: n.textRef,
        includeText: Boolean(meta.includeText),
        includeParent: Boolean(meta.includeParent),
        includeFirstLine: Boolean(meta.includeFirstLine),
        extraFlags: meta.extraFlags || 0,
      });
    }

    // Emit REMOVE records only for kernelNodeIds that existed in the committed Rust tree and are gone now.
    // Insert-then-remove inside one batch never sends unknown node_ids (which Rust rejects with status 2).
    const removedKernelIds = [];
    const cleanedRemovedKernelIds = new Set();
    for (const key of removedKeys) {
      const committedNode = committedNodes.get(key);
      if (!committedNode || nodes.has(key)) continue;
      const id = committedNode.kernelNodeId;
      if (id !== undefined && !cleanedRemovedKernelIds.has(id)) {
        removedKernelIds.push(id);
        cleanedRemovedKernelIds.add(id);
      }
    }

    // Committed key <-> kernelNodeId bijection covers live nodes only (no ghost or stale entries).
    const liveNodeIdByKey = new Map();
    const liveKeyByNodeId = new Map();
    for (const [key, n] of nodes) {
      liveNodeIdByKey.set(key, n.kernelNodeId);
      liveKeyByNodeId.set(n.kernelNodeId, key);
    }

    return {
      viewport,
      nodes,
      roots,
      orderedNodes,
      localIndexByKey,
      touchedEntries,
      removedKernelIds,
      removedKeys,
      ignoredMissingRemoveCount,
      nodeIdByKey: liveNodeIdByKey,
      keyByNodeId: liveKeyByNodeId,
      nextKernelNodeId,
      forceFull,
      liveFlag: true,
    };
  }

  _runDeltaBatch(record, model) {
    const api = this.exports;
    this._resetAux();
    const batchIndexByKey = new Map();
    for (let i = 0; i < model.touchedEntries.length; i += 1) {
      batchIndexByKey.set(model.touchedEntries[i].key, i);
    }
    const records = [];

    for (let i = 0; i < model.touchedEntries.length; i += 1) {
      const entry = model.touchedEntries[i];
      const tagBytes = this._encodeTagBytes(entry.tag);
      const tagOff = this._auxPushBytes(tagBytes);
      let textBundleOff = 0;
      let flags = entry.extraFlags || 0;
      if (entry.includeText) {
        textBundleOff = this._auxPushBytes(this._encodedTextBundleBytes(entry.textRef, entry.bundle));
        flags |= AUDIT_NODE_FLAGS.HAS_TEXT;
      }
      let firstFontOff = 0;
      if (entry.firstLine && entry.includeFirstLine !== false) {
        flags |= AUDIT_NODE_FLAGS.FIRST_LINE;
        if (entry.firstLine.fontMetrics) {
          flags |= AUDIT_NODE_FLAGS.HAS_FIRST_FONT_METRICS;
          firstFontOff = this._auxPushFontMetrics(entry.firstLine.fontMetrics);
        }
      }
      if (entry.intrinsic) flags |= AUDIT_NODE_FLAGS.HAS_INTRINSIC;
      if (entry.transformContainingBlock) flags |= AUDIT_NODE_FLAGS.TRANSFORM_CB;

      let parentLocal = AUDIT_PARENT_UNCHANGED;
      let parentKernelNodeId = entry.parentKernelNodeId || 0;
      if (entry.includeParent) {
        flags &= ~AUDIT_NODE_FLAGS.KEEP_PARENT;
        if (entry.parentKey === null || entry.parentKey === undefined) {
          parentLocal = AUDIT_ROOT_LOCAL;
          parentKernelNodeId = 0;
        } else {
          const inBatch = batchIndexByKey.get(entry.parentKey);
          if (inBatch !== undefined) {
            parentLocal = inBatch;
            parentKernelNodeId = entry.parentKernelNodeId || 0;
          } else {
            const parentModelNode = model.nodes.get(entry.parentKey);
            if (!parentModelNode) {
              throw new AuditKernelSessionError(`Delta parent ${String(entry.parentKey)} is missing from model`, {
                code: 'UNKNOWN_PARENT',
              });
            }
            flags |= AUDIT_NODE_FLAGS.PARENT_BY_ID;
            parentKernelNodeId = parentModelNode.kernelNodeId;
            parentLocal = AUDIT_PARENT_UNCHANGED;
          }
        }
      } else {
        flags |= AUDIT_NODE_FLAGS.KEEP_PARENT;
      }

      records.push({
        kernelNodeId: entry.kernelNodeId,
        parentLocal,
        parentKernelNodeId,
        styleId: entry.styleId,
        flags,
        order: entry.order >>> 0,
        firstStyleId: entry.firstLine ? entry.firstLine.styleId : 0,
        intrinsicW: entry.intrinsic ? entry.intrinsic[0] : 0,
        intrinsicH: entry.intrinsic ? entry.intrinsic[1] : 0,
        colSpan: entry.colSpan || 1,
        rowSpan: entry.rowSpan || 1,
        textBundleOff,
        firstFontOff,
        tagOff,
        tagLen: tagBytes.length,
      });
    }

    for (const removedKernelId of model.removedKernelIds) {
      records.push({
        kernelNodeId: removedKernelId,
        parentLocal: AUDIT_PARENT_UNCHANGED,
        parentKernelNodeId: 0,
        styleId: 0,
        flags: AUDIT_NODE_FLAGS.REMOVE | AUDIT_NODE_FLAGS.KEEP_PARENT,
        order: 0,
        firstStyleId: 0,
        intrinsicW: 0,
        intrinsicH: 0,
        colSpan: 1,
        rowSpan: 1,
        textBundleOff: 0,
        firstFontOff: 0,
        tagOff: 0,
        tagLen: 0,
      });
    }

    const byteLength = records.length * AUDIT_NODE_STRIDE;
    this._ensureInputScratch(byteLength);
    for (let i = 0; i < records.length; i += 1) {
      this._writeNodeRecord(i * AUDIT_NODE_STRIDE, records[i]);
    }

    const newStyles = [];
    for (const id of this._stylesById.keys()) {
      if (!record.knownStyleIds.has(id)) newStyles.push(id);
    }
    const styleByteLength = this._writeStyleBuffer(newStyles);
    this._writeBuffersToWasm(byteLength, styleByteLength);

    const status = _callWasmStepStatus(api,
      record.sessionId,
      AUDIT_STEP_DELTA,
      records.length,
      model.viewport.width,
      model.viewport.height,
    );
    if (status === AUDIT_STATUS_OK) {
      for (const id of newStyles) record.knownStyleIds.add(id);
    }
    return status;
  }

  /**
   * Applies a delta patch atomically. All node refs default to external keys ('externalKey' refSpace) and never
   * fall back to keyByNodeId. Pass options.refSpace='kernelNodeId' (or patch.refSpace, or explicit { kernelNodeId }
   * wrappers / op.refSpace) for explicit internal kernelNodeId addressing — see AUDIT_REF_SPACE.
   * On JS throw or uncommitted non-OK result, record.nodes / nodeIdByKey / keyByNodeId / viewport and uncommitted
   * style/text intern entries stay at their pre-patch state (kernelNodeId/style id counters may keep monotonic holes).
   */
  updateDelta(treeKey, patch = {}, options = {}) {
    this._assertAlive();
    const record = this._resolveTree(treeKey, true);
    const opts = isPlainObject(options) ? options : {};
    const patchObj = Array.isArray(patch) ? { ops: patch } : (isPlainObject(patch) ? patch : {});
    const internMark = this._internWatermarks();
    try {
      const model = this._applyPatchToModel(record, patchObj, opts);
      const viewport = model.viewport;

      if (!record.live || model.forceFull) {
        const status = this._runCanonicalFull(record, model);
        if (status === AUDIT_STATUS_OK) {
          this._commitModel(record, model);
          return this._makeResult(AUDIT_STATUS_OK, viewport, {
            kind: 'full',
            treeKey,
            keyByNodeId: record.liveKeyByNodeId,
            resyncRecovered: false,
          });
        }
        record.live = false;
        this._rollbackUncommittedInterns(internMark);
        return this._makeResult(status, viewport, {
          kind: 'full',
          treeKey,
          keyByNodeId: record.liveKeyByNodeId,
          resyncRecovered: false,
          needsFull: true,
        });
      }

      this._stats.deltaCount += 1;
      const status = this._runDeltaBatch(record, model);

      if (status === AUDIT_STATUS_RESYNC || status === AUDIT_STATUS_PROTOCOL_ERROR) {
        if (status === AUDIT_STATUS_RESYNC) this._stats.resyncCount += 1;
        if (opts.autoResync !== false) {
          const retryStatus = this._runCanonicalFull(record, model);
          if (retryStatus === AUDIT_STATUS_OK) {
            this._stats.resyncRecoveredCount += 1;
            this._commitModel(record, model);
            return this._makeResult(AUDIT_STATUS_OK, viewport, {
              kind: 'delta',
              treeKey,
              keyByNodeId: record.liveKeyByNodeId,
              resyncRecovered: true,
              firstAttemptStatus: status,
            });
          }
          record.live = false;
          this._rollbackUncommittedInterns(internMark);
          return this._makeResult(retryStatus, viewport, {
            kind: 'delta',
            treeKey,
            keyByNodeId: record.liveKeyByNodeId,
            resyncRecovered: false,
            needsFull: true,
            firstAttemptStatus: status,
          });
        }
        record.live = false;
        this._rollbackUncommittedInterns(internMark);
        return this._makeResult(status, viewport, {
          kind: 'delta',
          treeKey,
          keyByNodeId: record.keyByNodeId,
          resyncRecovered: false,
          needsFull: true,
        });
      }

      if (status === AUDIT_STATUS_OK) {
        this._commitModel(record, model);
        return this._makeResult(AUDIT_STATUS_OK, viewport, {
          kind: 'delta',
          treeKey,
          keyByNodeId: record.liveKeyByNodeId,
          resyncRecovered: false,
        });
      }

      record.live = false;
      this._rollbackUncommittedInterns(internMark);
      return this._makeResult(status, viewport, {
        kind: 'delta',
        treeKey,
        keyByNodeId: record.liveKeyByNodeId,
        resyncRecovered: false,
        needsFull: true,
      });
    } catch (err) {
      this._rollbackUncommittedInterns(internMark);
      // M916: a trap out of _runDeltaBatch/_runCanonicalFull (or any other
      // wasm call) must not leave the tree marked live on a model that was
      // never committed. Force the next delta through a canonical Full,
      // matching the non-OK status path. Non-wasm JS errors keep prior live
      // state (they never reached the kernel).
      if (err && err.code === 'WASM_TRAP') record.live = false;
      throw err;
    }
  }

  /**
   * Explicit internal kernelNodeId refSpace entry: same semantics and return shape as updateDelta, with
   * options.refSpace forced to 'kernelNodeId' (bare numeric refs resolve via keyByNodeId to live nodes only).
   */
  updateDeltaByKernelNodeId(treeKey, patch = {}, options = {}) {
    const opts = isPlainObject(options) ? options : {};
    return this.updateDelta(treeKey, patch, { ...opts, refSpace: AUDIT_REF_SPACE.KERNEL_NODE_ID });
  }

  _buildPublicSoa(boxCount, keyByNodeId, nodeKeysPreset) {
    const s = this._soa;
    const count = boxCount;
    let nodeKeys = nodeKeysPreset;
    if (nodeKeys === undefined) {
      nodeKeys = new Array(count);
      for (let i = 0; i < count; i += 1) {
        const kernelId = s.nodeIds[i];
        const key = keyByNodeId !== null ? keyByNodeId.get(kernelId) : undefined;
        nodeKeys[i] = key !== undefined ? key : kernelId;
      }
    }
    s.nodeKeys = nodeKeys;
    return {
      boxCount: count,
      stride: s.stride,
      nodeIds: s.nodeIds.subarray(0, count),
      x: s.x.subarray(0, count),
      y: s.y.subarray(0, count),
      w: s.w.subarray(0, count),
      h: s.h.subarray(0, count),
      contentX: s.contentX.subarray(0, count),
      contentY: s.contentY.subarray(0, count),
      contentW: s.contentW.subarray(0, count),
      contentH: s.contentH.subarray(0, count),
      baselineY: s.baselineY.subarray(0, count),
      flags: s.flags.subarray(0, count),
      lineCount: s.lineCount.subarray(0, count),
      boxIds: s.boxIds.subarray(0, count),
      boxRect: s.boxRect.subarray(0, count * 4),
      boxContent: s.boxContent.subarray(0, count * 4),
      nodeKeys,
      keys: nodeKeys,
      raw: s.raw.subarray(0, count * s.stride),
      rawFloat32: s.raw.subarray(0, count * s.stride),
    };
  }

  _makeResult(status, viewport, meta = {}) {
    const api = this.exports;
    const boxCount = status === AUDIT_STATUS_OK ? (_callWasm(api, api.audit_box_count, [], 'audit_box_count') >>> 0) : 0;
    let nodeKeysPreset;
    if (boxCount > 0) {
      const stride = _callWasm(api, api.audit_output_stride, [], 'audit_output_stride') >>> 0;
      if (stride !== AUDIT_OUTPUT_STRIDE || boxCount > Math.floor(Number.MAX_SAFE_INTEGER / 4 / stride)) {
        throw new AuditKernelSessionError(`audit output geometry out of bounds (boxCount=${boxCount}, stride=${stride})`, { code: 'WASM_ABI', status });
      }
      const ptr = _callWasm(api, api.audit_output_ptr, [], 'audit_output_ptr') >>> 0;
      const byteLength = boxCount * stride * 4;
      // Re-read memory.buffer at this call (a prior ensure_capacity may have
      // grown/detached it) and bounds-check before constructing the view.
      const buffer = api.memory && api.memory.buffer;
      if (!buffer || ptr % 4 !== 0 || ptr + byteLength > buffer.byteLength) {
        throw new AuditKernelSessionError(
          `audit_output_ptr()/${boxCount} rows out of bounds (ptr=${ptr}, bytes=${byteLength}, memory=${buffer ? buffer.byteLength : 0})`,
          { code: 'WASM_ABI', status },
        );
      }
      const sharedFloats = new Float32Array(buffer, ptr, boxCount * stride);
      nodeKeysPreset = copySharedOutputToSoa(this._soa, sharedFloats, boxCount, stride, meta.keyByNodeId || null);
    } else {
      this._soa.boxCount = 0;
    }
    return {
      status,
      boxesSoA: this._buildPublicSoa(boxCount, meta.keyByNodeId || null, nodeKeysPreset),
      linesSoA: readLineOutputSoa(api, status, meta.keyByNodeId || null),
      boxCount,
      needsFull: meta.needsFull !== undefined ? Boolean(meta.needsFull) : status === AUDIT_STATUS_RESYNC,
      resyncRecovered: Boolean(meta.resyncRecovered),
      kind: meta.kind || 'delta',
      viewport,
      attempts: meta.resyncRecovered
        ? [{ kind: 'delta', status: meta.firstAttemptStatus !== undefined ? meta.firstAttemptStatus : AUDIT_STATUS_RESYNC }, { kind: 'full', status }]
        : undefined,
    };
  }

  rawOutputView() {
    this._assertAlive();
    const api = this.exports;
    const count = _callWasm(api, api.audit_box_count, [], 'audit_box_count') >>> 0;
    const stride = _callWasm(api, api.audit_output_stride, [], 'audit_output_stride') >>> 0;
    if (count === 0) return new Float32Array(0);
    // M916: a lying stride (mock/corrupt wasm) previously fed copySharedOutputToSoa
    // wrong columns silently. The ABI stride is frozen at 12; reject anything else.
    if (stride !== AUDIT_OUTPUT_STRIDE || count > Math.floor(Number.MAX_SAFE_INTEGER / 4 / stride)) {
      throw new AuditKernelSessionError(`audit output geometry out of bounds (boxCount=${count}, stride=${stride})`, { code: 'WASM_ABI' });
    }
    const ptr = _callWasm(api, api.audit_output_ptr, [], 'audit_output_ptr') >>> 0;
    const byteLength = count * stride * 4;
    const buffer = api.memory && api.memory.buffer;
    if (!buffer || ptr % 4 !== 0 || ptr + byteLength > buffer.byteLength) {
      throw new AuditKernelSessionError(
        `audit_output_ptr()/${count} rows out of bounds (ptr=${ptr}, bytes=${byteLength}, memory=${buffer ? buffer.byteLength : 0})`,
        { code: 'WASM_ABI' },
      );
    }
    return new Float32Array(buffer, ptr, count * stride);
  }

  // Zero-copy live view over the kernel line buffer (valid until the next audit_step).
  // Returns an empty view when the loaded wasm predates the M522 line-output exports.
  // The returned view is detached by any later memory.grow (ensure_capacity /
  // kernel allocation): re-call this method after the next step instead of
  // caching the view across steps.
  rawLineOutputView() {
    this._assertAlive();
    const api = this.exports;
    if (!hasLineOutputExports(api)) return new Float32Array(0);
    const count = _callWasm(api, api.audit_line_output_count, [], 'audit_line_output_count') >>> 0;
    const stride = _callWasm(api, api.audit_line_output_stride, [], 'audit_line_output_stride') >>> 0;
    if (count === 0) return new Float32Array(0);
    if (stride === 0 || count > Math.floor(Number.MAX_SAFE_INTEGER / 4 / stride)) {
      throw new AuditKernelSessionError(`audit line output geometry out of bounds (lineCount=${count}, stride=${stride})`, { code: 'WASM_ABI' });
    }
    const ptr = _callWasm(api, api.audit_line_output_ptr, [], 'audit_line_output_ptr') >>> 0;
    const byteLength = count * stride * 4;
    const buffer = api.memory && api.memory.buffer;
    if (!buffer || ptr % 4 !== 0 || ptr + byteLength > buffer.byteLength) {
      throw new AuditKernelSessionError(
        `audit_line_output_ptr()/${count} rows out of bounds (ptr=${ptr}, bytes=${byteLength}, memory=${buffer ? buffer.byteLength : 0})`,
        { code: 'WASM_ABI' },
      );
    }
    return new Float32Array(buffer, ptr, count * stride);
  }

  sessionInfo(treeKey) {
    const record = this._resolveTree(treeKey, false);
    if (!record) return null;
    return {
      sessionId: record.sessionId,
      live: record.live,
      nodeCount: record.nodes.size,
      internedStyleCount: this._stylesById.size,
    };
  }

  hasTree(treeKey) {
    return this._trees.has(treeKey);
  }

  dispose(treeKey) {
    this._assertAlive();
    if (treeKey === undefined) {
      for (const key of Array.from(this._trees.keys())) this.dispose(key);
      return true;
    }
    const record = this._trees.get(treeKey);
    if (!record) return false;
    // M916: free is best-effort — a trapping audit_session_free must not
    // strand the JS record (leaked sessionId) or abort disposeAll partway.
    // The wasm-side session is dropped by the next audit_session_new on
    // reuse of the id, and the JS registry entry is always removed.
    let freed = true;
    try {
      this.exports.audit_session_free(record.sessionId);
    } catch {
      freed = false;
    }
    this._trees.delete(treeKey);
    this._stats.sessionFreeCount += 1;
    return freed;
  }

  disposeAll() {
    if (this._disposed) return;
    this.dispose();
    this._disposed = true;
  }
}

export async function createAuditKernelSession(wasmSourceOrExports, options = {}) {
  const api = await instantiateAuditWasm(wasmSourceOrExports, options.imports || {});
  return new AuditKernelSession(api, options);
}

export function createAuditKernelSessionSync(exportsOrInstance, options = {}) {
  const raw = exportsOrInstance && exportsOrInstance.instance
    ? exportsOrInstance.instance
    : exportsOrInstance;
  const api = raw && raw.exports
    ? validateAuditWasmExports(raw.exports)
    : validateAuditWasmExports(raw);
  return new AuditKernelSession(api, options);
}
