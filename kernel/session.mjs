import {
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
  styleFontMetricsCacheKey,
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

function writeU32AtFast(buf, pos, value) {
  const v = value | 0;
  buf[pos] = v;
  buf[pos + 1] = v >> 8;
  buf[pos + 2] = v >> 16;
  buf[pos + 3] = v >> 24;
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

function writeTaggedValueAtFast(buf, pos, value, key) {
  if (value === null) {
    buf[pos] = 0;
    return pos + 1;
  }
  if (typeof value === 'string') {
    buf[pos] = 1;
    pos += 1;
    const byteLen = utf8ByteLengthFast(value);
    pos = writeVarintAtFast(buf, pos, byteLen);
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

function taggedValueByteLengthFast(value) {
  if (value === null) return 1;
  if (typeof value === 'string') return 1 + writeVarintSizeFast(utf8ByteLengthFast(value)) + utf8ByteLengthFast(value);
  if (typeof value === 'number') return 9;
  if (typeof value === 'boolean') return 2;
  return 1;
}

// M320 cold path: exact content key of a RAW style object for the
// _registerStyle mount memo. Returns null (memo miss -> canonical path) for
// anything that is not a plain object with only string/number/boolean/null
// values. undefined-valued fields are dropped (normalizeStyle semantics);
// entries are serialized as [key, value] pairs sorted by key so equal keys
// imply equal normalized styles (pairing is preserved -- swapping values
// between two keys never produces the same key). Never throws: exotic inputs
// (symbol keys, getters that throw, non-finite numbers, -0) simply miss.
function rawStyleMemoKey(styleObj) {
  try {
    if (styleObj === null || styleObj === undefined) return '';
    if (!isPlainObject(styleObj)) return null;
    const keys = Object.keys(styleObj);
    if (Object.getOwnPropertySymbols(styleObj).length > 0) return null;
    const entries = [];
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key.length === 0) return null;
      // Accessor properties cannot be keyed safely: normalizeStyle reads each
      // value twice (.filter + loop), so a non-idempotent getter can produce
      // a different normalized style than the single read used for the key.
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
    return JSON.stringify(entries);
  } catch {
    return null;
  }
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
    const key = pickField(raw, ['key', 'nodeKey', 'node_key', 'externalKey', 'id'], undefined);
    if (key !== undefined && key !== null) return key;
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

function copySharedOutputToSoa(soa, sharedFloats, boxCount, stride) {
  ensureSoaCapacity(soa, boxCount);
  soa.raw.set(sharedFloats.subarray(0, boxCount * stride));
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
  for (let i = 0, p = 0; i < boxCount; i += 1, p += stride) {
    const id = src[p] >>> 0;
    nodeIds[i] = id;
    boxIds[i] = id;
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
  soa.boxCount = boxCount;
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
    this._styleRecordsById = new Map();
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

  _registerStyle(styleObj) {
    // M320 cold path: identity fast path. _styleObjectIds holds only the
    // normalized style objects this session created and never hands out (the
    // registry object is private; callers always receive a fresh copy below),
    // so an identity hit cannot observe caller mutation. Re-registering one
    // skips normalizeStyle + styleContentKeyNormalized, which are pure
    // functions of the object. Content-key semantics and the error contract
    // are identical to the canonical path.
    if (styleObj !== null && typeof styleObj === 'object') {
      const knownId = this._styleObjectIds.get(styleObj);
      if (knownId !== undefined) {
        const liveStyle = this._stylesById.get(knownId);
        if (liveStyle !== undefined) return { id: knownId, style: { ...liveStyle }, isNew: false };
        this._styleObjectIds.delete(styleObj); // stale after rollback: fall through
      }
    }
    // M320 cold path (candidate 1): mount-scoped content memo. The bridge
    // builds a fresh style object per node (241 nodes, 65 distinct styles),
    // so identity alone never hits on the production cold mount. A raw style
    // object whose exact content (own enumerable string/number/boolean/null
    // fields, undefined-valued fields dropped -- normalizeStyle semantics)
    // was already registered this session reuses the canonical normalized
    // style + computed content key. The memo key is built from the RAW
    // fields only (never a normalized object), so a hit can only occur for
    // byte-identical raw input; anything unusual (non-plain object, symbol
    // keys, non-finite numbers, -0, getters that throw) misses to the
    // canonical path and keeps the exact error contract.
    const memoKey = rawStyleMemoKey(styleObj);
    if (memoKey !== null) {
      const hit = this._styleMemoByRawKey.get(memoKey);
      if (hit !== undefined) {
        const liveStyle = this._stylesById.get(hit.id);
        if (liveStyle !== undefined) return { id: hit.id, style: { ...liveStyle }, isNew: false };
        this._styleMemoByRawKey.delete(memoKey); // stale after rollback: fall through
      }
    }
    // Canonical style objects stay private to the registry: every branch
    // returns a shallow copy so caller mutation cannot corrupt _stylesById.
    const style = normalizeStyle(styleObj || {});
    const key = styleContentKeyNormalized(style);
    const existing = this._styleIds.get(key);
    if (existing !== undefined) {
      return { id: existing, style: { ...style }, isNew: false };
    }
    const id = this._nextStyleId++;
    if (id === 0 || id >= MAX_EXACT_F32_ID) {
      throw new AuditKernelSessionError('style_id space exhausted', { code: 'STYLE_ID_EXHAUSTED' });
    }
    this._styleIds.set(key, id);
    this._stylesById.set(id, style);
    this._styleKeysById.set(id, key);
    this._styleObjectIds.set(style, id);
    if (memoKey !== null && this._styleMemoByRawKey.size < MAX_STYLE_RAW_MEMO) {
      this._styleMemoByRawKey.set(memoKey, { id, style });
    }
    return { id, style: { ...style }, isNew: true };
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
    const key = styleFontMetricsCacheKey(style);
    let id = this._fontMetricsIdCache.get(key);
    if (id === undefined) {
      id = computeFontMetricsId(style);
      this._cacheStats.fontMetricsIdComputes += 1;
      if (this._fontMetricsIdCache.size < MAX_FONT_METRICS_ID_CACHE) this._fontMetricsIdCache.set(key, id);
    }
    return id;
  }

  _styleRecordBytes(id) {
    let bytes = this._styleRecordsById.get(id);
    if (bytes !== undefined) return bytes;
    const style = this._stylesById.get(id);
    if (style === undefined) return encodeStyleRecord(style);
    const fontMetricsId = this._styleFontMetricsId(style);
    const keys = Object.keys(style);
    const known = [];
    const extras = [];
    let knownBytes = 0;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const value = style[key];
      const index = STYLE_FIELD_INDEX_FAST.get(key);
      if (index !== undefined) {
        known.push([index, key, value]);
        knownBytes += writeVarintSizeFast(index) + taggedValueByteLengthFast(value);
      } else {
        extras.push([key, value]);
      }
    }
    known.sort((a, b) => a[0] - b[0]);
    extras.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    let extraBytes = 0;
    for (let i = 0; i < extras.length; i += 1) {
      const keyLen = utf8ByteLengthFast(extras[i][0]);
      extraBytes += writeVarintSizeFast(keyLen) + keyLen + taggedValueByteLengthFast(extras[i][1]);
    }
    const size = 2 + 4
      + writeVarintSizeFast(known.length) + knownBytes
      + writeVarintSizeFast(extras.length) + extraBytes;
    bytes = new Uint8Array(size);
    let pos = 0;
    bytes[pos] = STYLE_TYPED_MARKER;
    bytes[pos + 1] = STYLE_SCHEMA_REV;
    pos += 2;
    writeU32AtFast(bytes, pos, fontMetricsId >>> 0);
    pos += 4;
    pos = writeVarintAtFast(bytes, pos, known.length);
    for (let i = 0; i < known.length; i += 1) {
      pos = writeVarintAtFast(bytes, pos, known[i][0]);
      pos = writeTaggedValueAtFast(bytes, pos, known[i][2], known[i][1]);
    }
    pos = writeVarintAtFast(bytes, pos, extras.length);
    for (let i = 0; i < extras.length; i += 1) {
      const keyBytes = utf8ByteLengthFast(extras[i][0]);
      pos = writeVarintAtFast(bytes, pos, keyBytes);
      pos = writeUtf8AtFast(bytes, pos, extras[i][0]);
      pos = writeTaggedValueAtFast(bytes, pos, extras[i][1], extras[i][0]);
    }
    this._cacheStats.styleRecordEncodes += 1;
    this._styleRecordsById.set(id, bytes);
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
      }
    }
    for (const [key, id] of Array.from(this._textIds.entries())) {
      if (id >= mark.textId) {
        this._textIds.delete(key);
        this._encodedTextById.delete(id);
      }
    }
    // M320: raw-content memo entries pointing at rolled-back style ids must
    // not survive; a later mount must re-register instead of reusing a dead id.
    for (const [memoKey, hit] of Array.from(this._styleMemoByRawKey.entries())) {
      if (hit.id >= mark.styleId) this._styleMemoByRawKey.delete(memoKey);
    }
  }

  _resolveStyleId(raw, fallbackStyleId) {
    if (raw === undefined || raw === null) return fallbackStyleId || this._registerStyle({}).id;
    if (isPlainObject(raw)) return this._registerStyle(raw).id;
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
    if (count === 0) {
      this._styleScratch[0] = 0;
      this._styleScratch[1] = 0;
      this._styleScratch[2] = 0;
      this._styleScratch[3] = 0;
      return 4;
    }
    // M305 cold-path: single pass. Record bytes are cached after first encode,
    // so resolving them twice (size pass + copy pass) was pure overhead on the
    // cold mount. Collect once, size once, copy once; byte layout unchanged.
    const records = new Array(count);
    let total = 4;
    for (let i = 0; i < count; i += 1) {
      const bytes = this._styleRecordBytes(styleIdsToUpload[i]);
      records[i] = bytes;
      total += 8 + bytes.byteLength;
    }
    if (total > this._styleScratch.length) {
      let cap = this._styleScratch.length;
      while (cap < total) cap *= 2;
      this._styleScratch = new Uint8Array(cap);
    }
    const buf = this._styleScratch;
    writeU32AtFast(buf, 0, count);
    let pos = 4;
    for (let i = 0; i < count; i += 1) {
      const id = styleIdsToUpload[i];
      const bytes = records[i];
      writeU32AtFast(buf, pos, id >>> 0);
      writeU32AtFast(buf, pos + 4, bytes.byteLength);
      pos += 8;
      buf.set(bytes, pos);
      pos += bytes.byteLength;
    }
    return pos;
  }

  _ensureInputScratch(byteLength) {
    if (this._inputScratch.length < byteLength) {
      let cap = this._inputScratch.length;
      while (cap < byteLength) cap *= 2;
      this._inputScratch = new Uint8Array(cap);
    }
  }

  _writeNodeRecord(base, rec) {
    const view = new DataView(this._inputScratch.buffer);
    const p = base;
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
    api.audit_input_ensure_capacity(Math.max(64, inputByteLength));
    api.audit_style_ensure_capacity(Math.max(64, styleByteLength, 4));
    api.audit_aux_ensure_capacity(Math.max(64, this._auxLength));

    this._stats.maxInputCapacity = Math.max(this._stats.maxInputCapacity, api.audit_input_capacity() >>> 0);
    this._stats.maxStyleCapacity = Math.max(this._stats.maxStyleCapacity, api.audit_style_capacity() >>> 0);
    this._stats.maxAuxCapacity = Math.max(this._stats.maxAuxCapacity, api.audit_aux_capacity() >>> 0);

    const buffer = api.memory.buffer;
    if (inputByteLength > 0) {
      const inputPtr = api.audit_input_ptr() >>> 0;
      new Uint8Array(buffer, inputPtr, inputByteLength).set(this._inputScratch.subarray(0, inputByteLength));
    }
    const styleWriteLen = Math.max(4, styleByteLength);
    {
      const stylePtr = api.audit_style_ptr() >>> 0;
      new Uint8Array(buffer, stylePtr, styleWriteLen).set(this._styleScratch.subarray(0, styleWriteLen));
    }
    if (this._auxLength > 0) {
      const auxPtr = api.audit_aux_ptr() >>> 0;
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
        for (const prop of ['id', 'nodeId', 'node_id']) {
          if (raw[prop] !== undefined && !aliasToKey.has(raw[prop])) aliasToKey.set(raw[prop], key);
        }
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
        bundle = { ...EMPTY_TEXT_BUNDLE };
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
    this._resetAux();
    const ordered = model.orderedNodes;
    const count = ordered.length;
    const localIndexByKey = new Map();
    for (let i = 0; i < count; i += 1) {
      localIndexByKey.set(ordered[i].key, i);
    }
    const records = new Array(count);
    for (let i = 0; i < count; i += 1) {
      const node = ordered[i];
      const tagBytes = this._encodeTagBytes(node.tag);
      const tagOff = this._auxPushBytes(tagBytes);
      const textBundleOff = this._auxPushBytes(this._encodedTextBundleBytes(node.textRef, node.bundle));
      let flags = AUDIT_NODE_FLAGS.HAS_TEXT;
      let firstFontOff = 0;
      let firstStyleId = 0;
      if (node.firstLine) {
        flags |= AUDIT_NODE_FLAGS.FIRST_LINE;
        firstStyleId = node.firstLine.styleId;
        if (node.firstLine.fontMetrics) {
          flags |= AUDIT_NODE_FLAGS.HAS_FIRST_FONT_METRICS;
          firstFontOff = this._auxPushFontMetrics(node.firstLine.fontMetrics);
        }
      }
      if (node.intrinsic) flags |= AUDIT_NODE_FLAGS.HAS_INTRINSIC;
      if (node.transformContainingBlock) flags |= AUDIT_NODE_FLAGS.TRANSFORM_CB;
      const parentLocal = node.parentKey === null ? AUDIT_ROOT_LOCAL : localIndexByKey.get(node.parentKey);
      if (parentLocal === undefined && node.parentKey !== null) {
        throw new AuditKernelSessionError(`parent ${String(node.parentKey)} missing from Full snapshot`, { code: 'UNKNOWN_PARENT' });
      }
      records[i] = {
        kernelNodeId: node.kernelNodeId,
        parentLocal,
        parentKernelNodeId: node.parentKernelNodeId || 0,
        styleId: node.styleId,
        flags,
        order: node.order >>> 0,
        firstStyleId,
        intrinsicW: node.intrinsic ? node.intrinsic[0] : 0,
        intrinsicH: node.intrinsic ? node.intrinsic[1] : 0,
        colSpan: node.colSpan || 1,
        rowSpan: node.rowSpan || 1,
        textBundleOff,
        firstFontOff,
        tagOff,
        tagLen: tagBytes.length,
      };
    }
    return records;
  }

  _runCanonicalFull(record, model) {
    const api = this.exports;
    const viewport = model.viewport;
    api.audit_session_new(record.sessionId, viewport.width, viewport.height, viewport.dpr || 1);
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
    const status = api.audit_step(record.sessionId, AUDIT_STEP_FULL, count, viewport.width, viewport.height) | 0;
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
    record.liveKeyByNodeId = new Map(model.keyByNodeId);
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
    const status = this._runCanonicalFull(record, model);
    if (status === AUDIT_STATUS_OK) {
      this._trees.set(treeKey, record);
      this._commitModel(record, model);
    } else {
      this._rollbackUncommittedInterns(internMark);
      if (hadRecord) record.live = false;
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
          bundle = { ...EMPTY_TEXT_BUNDLE };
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

    const status = api.audit_step(
      record.sessionId,
      AUDIT_STEP_DELTA,
      records.length,
      model.viewport.width,
      model.viewport.height,
    ) | 0;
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

  _buildPublicSoa(boxCount, keyByNodeId) {
    const s = this._soa;
    const count = boxCount;
    const nodeKeys = new Array(count);
    for (let i = 0; i < count; i += 1) {
      const kernelId = s.nodeIds[i];
      nodeKeys[i] = keyByNodeId && keyByNodeId.has(kernelId) ? keyByNodeId.get(kernelId) : kernelId;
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
    const boxCount = status === AUDIT_STATUS_OK ? (api.audit_box_count() >>> 0) : 0;
    if (boxCount > 0) {
      const stride = api.audit_output_stride() >>> 0;
      const ptr = api.audit_output_ptr() >>> 0;
      const sharedFloats = new Float32Array(api.memory.buffer, ptr, boxCount * stride);
      copySharedOutputToSoa(this._soa, sharedFloats, boxCount, stride);
    } else {
      this._soa.boxCount = 0;
    }
    return {
      status,
      boxesSoA: this._buildPublicSoa(boxCount, meta.keyByNodeId || null),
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
    const count = api.audit_box_count() >>> 0;
    const stride = api.audit_output_stride() >>> 0;
    return new Float32Array(api.memory.buffer, api.audit_output_ptr() >>> 0, count * stride);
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
    this.exports.audit_session_free(record.sessionId);
    this._trees.delete(treeKey);
    this._stats.sessionFreeCount += 1;
    return true;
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
