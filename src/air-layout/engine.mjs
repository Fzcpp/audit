/**
 * air-layout 引擎入口（Rust ABI v2）：`createLayoutEngine` / `createWasmLayoutAdapter` 在
 * `rust-layout.mjs`（`air_layout_*` ABI v2）之上提供适配器接口与结果缓存，`getCapabilities`
 * 透传 rust-layout 的能力报告。
 */

import { createRustLayout, RUST_LAYOUT_SOURCE } from './rust-layout.mjs';
import {
  STYLE_V2_REV2_BLEND_MAX,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_ISOLATION_MAX,
  STYLE_V2_REV2_OUTLINE_STYLE_MAX,
  STYLE_V2_REV3_FLAG,
} from '../air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_KIND } from '../air-contracts/style-side-tables-core.mjs';
import { VStyleDeclaration } from '../air-vnode/style.mjs';
import { resolveInlineCoreAdapter } from '../air-vnode/inline-core-adapter.mjs';

export const LAYOUT_ENGINE_SOURCE = RUST_LAYOUT_SOURCE;

export const LAYOUT_ENGINE_NAME = 'air-layout';

const V2_WORDS = 128;

function safeGet(obj, key) {
  try { return obj ? obj[key] : undefined; } catch (_e) { return undefined; }
}

function isStyleRecordLike(value) {
  if (!value || typeof value !== 'object') return false;
  if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]') return true;
  if (ArrayBuffer.isView(value)) return true;
  const bufIsAB = value.buffer instanceof ArrayBuffer
    || Object.prototype.toString.call(value.buffer) === '[object ArrayBuffer]';
  if (bufIsAB && (!value.u32 || !value.f32)) return true;
  return !!value.f32 && !!value.u32 && ArrayBuffer.isView(value.f32) && ArrayBuffer.isView(value.u32);
}

// Raw 128-word StyleRecord v2 view (null for 80-word v1 records). v1
// readers cannot index past word 79 and v2 layout/paint words do not line
// up with v1 slots, so v2 rows are fingerprinted/compared by raw u32 words.
function rawV2Words(record) {
  try {
    if (record instanceof ArrayBuffer || Object.prototype.toString.call(record) === '[object ArrayBuffer]') {
      if (record.byteLength >= V2_WORDS * 4) return new Uint32Array(record, 0, V2_WORDS);
      return null;
    }
    if (ArrayBuffer.isView(record)) {
      if (record.byteLength >= V2_WORDS * 4) {
        return new Uint32Array(record.buffer, record.byteOffset, V2_WORDS);
      }
      return null;
    }
    if (record.buffer instanceof ArrayBuffer && (!record.u32 || !record.f32)) {
      if (record.buffer.byteLength >= V2_WORDS * 4) return new Uint32Array(record.buffer, 0, V2_WORDS);
      return null;
    }
    if (record.u32 && typeof record.u32.length === 'number' && record.u32.length >= V2_WORDS) {
      return record.u32;
    }
  } catch (_e) { /* ignore */ }
  return null;
}

function recordBitsTextInto(record, out) {
  const v2 = rawV2Words(record);
  if (!v2) {
    out.push('rec-v1-unsupported');
    return;
  }
  for (let i = 0; i < V2_WORDS; i++) {
    out.push((v2[i] >>> 0).toString(36), '.');
  }
}

function scalarValue(v, depth) {
  if (v == null) return v === null ? null : undefined;
  const t = typeof v;
  if (t !== 'object') return t === 'string' || t === 'number' || t === 'boolean' ? v : String(v);
  return scalarText(v, depth);
}

function scalarText(v, depth) {
  if (v == null) return '';
  const t = typeof v;
  if (t === 'string') return v;
  if (t === 'number') return Number.isNaN(v) ? 'NaN' : String(v);
  if (t === 'boolean' || t === 'bigint') return String(v);
  if (t !== 'object') return '';
  const out = [];
  scalarTextInto(v, depth, out);
  return out.length === 0 ? '' : (out.length === 1 ? out[0] : out.join(''));
}

function scalarTextInto(v, depth, out) {
  if (v == null) return;
  const t = typeof v;
  if (t === 'string') { out.push(v); return; }
  if (t === 'number') { out.push(Number.isNaN(v) ? 'NaN' : String(v)); return; }
  if (t === 'boolean' || t === 'bigint') { out.push(String(v)); return; }
  if (t !== 'object') return;
  if (isStyleRecordLike(v)) {
    out.push('SR:');
    recordBitsTextInto(v, out);
    out.push('|', styleFieldsPartsText(v));
    return;
  }
  if (ArrayBuffer.isView(v)) {
    const len = Math.min(v.length, 64);
    out.push('TA:');
    for (let i = 0; i < len; i++) out.push(String(v[i]), ',');
    return;
  }
  if (v instanceof ArrayBuffer || Object.prototype.toString.call(v) === '[object ArrayBuffer]') {
    out.push('AB:', new Uint32Array(v, 0, Math.min(V2_WORDS, Math.floor(v.byteLength / 4))).join(','));
    return;
  }
  if (depth <= 0) { out.push('obj'); return; }
  if (Array.isArray(v)) {
    out.push('[');
    const n = v.length < 64 ? v.length : 64;
    for (let i = 0; i < n; i++) {
      scalarTextInto(v[i], depth - 1, out);
      out.push(',');
    }
    out.push(']');
    return;
  }
  out.push('{');
  try {
    const keys = Object.keys(v).sort();
    const n = keys.length < 64 ? keys.length : 64;
    for (let i = 0; i < n; i++) {
      out.push(keys[i], ':');
      scalarTextInto(safeGet(v, keys[i]), depth - 1, out);
      out.push(',');
    }
  } catch (_e) { out.push('err'); return; }
  out.push('}');
}

function styleFieldsPartsText(source) {
  const parts = [];
  styleFieldsParts(source, parts, 0);
  return parts.join('|');
}

const MARGIN_ALIAS_KEYS = Object.freeze([
  'top', 'mt', 'marginTop', 'margin-top',
  'right', 'mr', 'marginRight', 'margin-right',
  'bottom', 'mb', 'marginBottom', 'margin-bottom',
  'left', 'ml', 'marginLeft', 'margin-left',
  'block-start', 'block-end', 'inline-start', 'inline-end', 'marginAll', 'margins',
]);
const STYLE_DIRECT_KEYS = Object.freeze([
  'aspectRatio', 'aspect-ratio', 'verticalAlign', 'vertical-align',
  'textOverflow', 'text-overflow', 'alignSelf', 'align-self', 'alignContent', 'align-content',
  'order', 'tableLayout', 'table-layout', 'borderCollapse', 'border-collapse', 'borderSpacing',
  'border-spacing', 'captionSide', 'caption-side', 'emptyCells', 'empty-cells',
  'margin',
  ...MARGIN_ALIAS_KEYS,
]);
const MARGIN_LOWER_KEYS = new Set([
  'margin', 'marginall',
  'top', 'mt', 'margintop', 'margin-top',
  'right', 'mr', 'marginright', 'margin-right',
  'bottom', 'mb', 'marginbottom', 'margin-bottom',
  'left', 'ml', 'marginleft', 'margin-left',
  'block-start', 'block-end', 'inline-start', 'inline-end',
]);
// Canonical spellings of MARGIN_LOWER_KEYS: avoids trim().toLowerCase()
// allocations for the common keys. Arbitrary case/whitespace variants fall
// back to a bounded memo keyed by the raw key string (pure lookup).
const MARGIN_KEY_EXACT = new Set([
  'margin', 'marginAll',
  'top', 'mt', 'marginTop', 'margin-top',
  'right', 'mr', 'marginRight', 'margin-right',
  'bottom', 'mb', 'marginBottom', 'margin-bottom',
  'left', 'ml', 'marginLeft', 'margin-left',
  'block-start', 'block-end', 'inline-start', 'inline-end',
]);
const MARGIN_KEY_MEMO_LIMIT = 512;
// Single-lookup memo seeded with the canonical spellings: every common key
// resolves with one Map.get instead of Set.has + memo probe; arbitrary
// case/whitespace variants memoize their trim().toLowerCase() result.
const marginKeyMemo = new Map();
function seedMarginKeyMemo() {
  marginKeyMemo.clear();
  for (const key of MARGIN_KEY_EXACT) marginKeyMemo.set(key, true);
}
seedMarginKeyMemo();
function isMarginAliasKey(key) {
  let hit = marginKeyMemo.get(key);
  if (hit !== undefined) return hit;
  hit = MARGIN_LOWER_KEYS.has(key.trim().toLowerCase());
  if (marginKeyMemo.size >= MARGIN_KEY_MEMO_LIMIT) seedMarginKeyMemo();
  marginKeyMemo.set(key, hit);
  return hit;
}

const GP_PROPS = Object.freeze([
  'aspect-ratio', 'vertical-align', 'text-overflow', 'align-self', 'align-content', 'order',
  'table-layout', 'border-collapse', 'border-spacing', 'caption-side', 'empty-cells',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
]);
const GP_SINK_KEYS = Object.freeze(GP_PROPS.map((prop) => 'gp:' + prop));
const RE_HAS_NON_WS = /\S/;
const DEFAULT_RECORD_KEYS = Object.freeze(['styleRecord', 'record', 'style']);
// ASCII s/S v/V g/G tag test without a toLowerCase() allocation; non-ASCII
// 3-code-unit tags keep the exact String#toLowerCase() comparison.
function isSvgTag(tag) {
  if (typeof tag !== 'string' || tag.length !== 3) return false;
  const c0 = tag.charCodeAt(0);
  const c1 = tag.charCodeAt(1);
  const c2 = tag.charCodeAt(2);
  if (c0 <= 127 && c1 <= 127 && c2 <= 127) {
    return (c0 | 32) === 115 && (c1 | 32) === 118 && (c2 | 32) === 103;
  }
  return tag.toLowerCase() === 'svg';
}
function numEq(a, b) {
  return a === b || (Number.isNaN(a) && Number.isNaN(b));
}
function compareTypedRefPair(a, b) {
  return (a[0] - b[0]) || (a[1] - b[1]);
}
// Numeric (kindIndex * 2^32 + ref) key form of compareTypedRefPair: kind
// strings never subtract, so the effective order is by ref (stable for ties).
function compareTypedKeyRef(a, b) {
  return (a % 4294967296) - (b % 4294967296);
}

// Per-VStyleDeclaration style field snapshot memo block (M848, receiver-gated in M865).
// WeakMap<source, template> keyed by VStyleDeclaration identity only. Plain objects
// and other non-VStyleDeclaration receivers never read or write STYLE_FIELDS_CACHE:
// they serialize directly via styleFieldsPartsUncached, which avoids WeakMap churn,
// template allocations, Object.keys/dTrace sweeps and value-trace replay on fields a
// plain record leaves unset. Only VStyleDeclaration sources with the exact
// VStyleDeclaration.prototype brand and a live inline core adapter capable of
// serializeEntries enter the memo (entry.vs is required for storage); on a hit,
// matchVStyleDeclEntries + matchStyleFieldsTrace verify exact _entries triples,
// prototype method refs, inline adapter identity, direct values, own keys and
// margins identity so cssText serialization and gp sweeps are skipped only when
// nothing changed. Any in-place edit mismatches and recomputes through the walker.
// Templates never hold external sink/out references and are collected with their
// source keys (no global leak).
const STYLE_FIELDS_CACHE = new WeakMap();
const SF_DIRECT_COUNT = STYLE_DIRECT_KEYS.length;
const SF_GP_COUNT = GP_PROPS.length;
const SF_THROWN = {};

function styleFieldValOf(v) {
  if (v === undefined || v === null || v === '') return v;
  const t = typeof v;
  return t === 'string' || t === 'number' || t === 'boolean' ? v : scalarValue(v, 3);
}

function traceValEq(a, b) {
  return a === b || (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b));
}

function pushOwnParts(own, sink) {
  for (let i = 0, n = own.length; i < n; i += 2) sink.push(own[i], own[i + 1]);
}

function matchVStyleDeclEntries(source, entry) {
  const proto = VStyleDeclaration.prototype;
  if (Object.getPrototypeOf(source) !== proto) return false;
  if (proto.getPropertyValue !== entry.protoGp || proto._synthesizeShorthand !== entry.protoSynth) return false;
  const cssDesc = Object.getOwnPropertyDescriptor(proto, 'cssText');
  if (!cssDesc || cssDesc.get !== entry.protoCssGet) return false;
  if (source.getPropertyValue !== entry.gpRef) return false;
  let adapter;
  try { adapter = resolveInlineCoreAdapter(); } catch (_e) { return false; }
  if (!adapter || adapter !== entry.adapter || adapter.isDisposed || adapter.serializeEntries !== entry.serializeFn) return false;
  const entries = source._entries;
  const triples = entry.triples;
  if (!Array.isArray(entries) || entries.length * 3 !== triples.length) return false;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const j = i * 3;
    if (!e || e[0] !== triples[j] || e[1] !== triples[j + 1] || e[2] !== triples[j + 2]) return false;
  }
  return true;
}

function matchStyleFieldsTrace(source, entry) {
  try {
    const tr = entry.trace;
    for (let i = 0; i < SF_DIRECT_COUNT; i++) {
      if (!traceValEq(styleFieldValOf(source[STYLE_DIRECT_KEYS[i]]), tr[i])) return false;
    }
    if (!entry.vs) {
      if (!traceValEq(source.cssText, tr[SF_DIRECT_COUNT])) return false;
      const gp = source.getPropertyValue;
      if (gp !== tr[SF_DIRECT_COUNT + 1]) return false;
      if (typeof gp === 'function') {
        for (let i = 0; i < SF_GP_COUNT; i++) {
          let v;
          try { v = gp.call(source, GP_PROPS[i]); } catch (_e) { v = SF_THROWN; }
          if (!traceValEq(v, tr[SF_DIRECT_COUNT + 2 + i])) return false;
        }
      }
    }
    if (!entry.keysOk) return false;
    const keys = Object.keys(source);
    const cachedKeys = entry.keys;
    if (keys.length !== cachedKeys.length) return false;
    for (let i = 0; i < keys.length; i++) if (keys[i] !== cachedKeys[i]) return false;
    const dTrace = entry.dTrace;
    let p = 0;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const c0 = key.charCodeAt(0);
      if (c0 >= 48 && c0 <= 57) continue;
      if (!isMarginAliasKey(key)) continue;
      if (dTrace[p] !== key || !traceValEq(styleFieldValOf(source[key]), dTrace[p + 1])) return false;
      p += 2;
    }
    if (p !== dTrace.length) return false;
    const margins = source.margins;
    const mObj = margins && typeof margins === 'object' && margins !== source ? margins : null;
    return mObj === entry.marginsObj;
  } catch (_e) { return false; }
}

function buildStyleFieldsEntry(source) {
  const entry = { own: [], trace: [], dTrace: [], marginsObj: null, keysOk: false, keys: null, vs: false };
  const tr = entry.trace;
  const own = entry.own;
  try {
    for (let i = 0; i < SF_DIRECT_COUNT; i++) {
      const key = STYLE_DIRECT_KEYS[i];
      const val = styleFieldValOf(source[key]);
      tr.push(val);
      if (val !== null && val !== undefined && val !== '') own.push(key, val);
    }
    const css = source.cssText;
    tr.push(css);
    if (typeof css === 'string' && css) own.push('#css', css);
    const gp = source.getPropertyValue;
    tr.push(gp);
    if (typeof gp === 'function') {
      for (let i = 0; i < SF_GP_COUNT; i++) {
        try {
          const v = gp.call(source, GP_PROPS[i]);
          tr.push(v);
          if (typeof v === 'string' && RE_HAS_NON_WS.test(v)) own.push(GP_SINK_KEYS[i], v);
        } catch (_e) {
          tr.push(SF_THROWN);
        }
      }
    } else {
      for (let i = 0; i < SF_GP_COUNT; i++) tr.push(undefined);
    }
    try {
      const keys = Object.keys(source);
      entry.keys = keys;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const c0 = key.charCodeAt(0);
        if (c0 >= 48 && c0 <= 57) continue;
        if (!isMarginAliasKey(key)) continue;
        const val = styleFieldValOf(source[key]);
        entry.dTrace.push(key, val);
        if (val !== null && val !== undefined && val !== '') own.push(key, val);
      }
      entry.keysOk = true;
    } catch (_e) { entry.keysOk = false; }
    if (!entry.keysOk) {
      STYLE_FIELDS_CACHE.delete(source);
      return null;
    }
    const margins = source.margins;
    entry.marginsObj = margins && typeof margins === 'object' && margins !== source ? margins : null;
  } catch (_e) {
    STYLE_FIELDS_CACHE.delete(source);
    return null;
  }
  if (source instanceof VStyleDeclaration && Object.getPrototypeOf(source) === VStyleDeclaration.prototype) {
    try {
      const adapter = resolveInlineCoreAdapter();
      const proto = VStyleDeclaration.prototype;
      const cssDesc = Object.getOwnPropertyDescriptor(proto, 'cssText');
      const entries = source._entries;
      if (adapter && !adapter.isDisposed && typeof adapter.serializeEntries === 'function'
        && cssDesc && typeof cssDesc.get === 'function' && Array.isArray(entries) && entry.keysOk) {
        const triples = new Array(entries.length * 3);
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          triples[i * 3] = e[0];
          triples[i * 3 + 1] = e[1];
          triples[i * 3 + 2] = e[2];
        }
        entry.vs = true;
        entry.triples = triples;
        entry.adapter = adapter;
        entry.serializeFn = adapter.serializeEntries;
        entry.protoGp = proto.getPropertyValue;
        entry.protoSynth = proto._synthesizeShorthand;
        entry.protoCssGet = cssDesc.get;
        entry.gpRef = tr[SF_DIRECT_COUNT + 1];
      }
    } catch (_e) { entry.vs = false; }
  }
  if (!entry.vs) {
    STYLE_FIELDS_CACHE.delete(source);
    return null;
  }
  STYLE_FIELDS_CACHE.set(source, entry);
  return entry;
}

function styleFieldsPartsUncached(source, sink, depth) {
  if (source == null || depth > 3) return;
  if (typeof source === 'string') {
    if (source) sink.push('#css', source);
    return;
  }
  if (typeof source !== 'object') return;
  try {
    for (let i = 0; i < STYLE_DIRECT_KEYS.length; i++) {
      const key = STYLE_DIRECT_KEYS[i];
      const v = source[key];
      if (v === undefined || v === null || v === '') continue;
      const t = typeof v;
      const val = t === 'string' || t === 'number' || t === 'boolean' ? v : scalarValue(v, 3);
      if (val !== null && val !== undefined && val !== '') sink.push(key, val);
    }
    const css = source.cssText;
    if (typeof css === 'string') {
      if (css) sink.push('#css', css);
    }
    if (typeof source.getPropertyValue === 'function') {
      const gp = source.getPropertyValue;
      for (let i = 0; i < GP_PROPS.length; i++) {
        try {
          const v = gp.call(source, GP_PROPS[i]);
          if (typeof v === 'string' && RE_HAS_NON_WS.test(v)) sink.push(GP_SINK_KEYS[i], v);
        } catch (_e) { /* ignore */ }
      }
    }
    try {
      const keys = Object.keys(source);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (!isMarginAliasKey(key)) continue;
        const v = source[key];
        if (v === undefined || v === null || v === '') continue;
        const t = typeof v;
        const val = t === 'string' || t === 'number' || t === 'boolean' ? v : scalarValue(v, 3);
        if (val !== null && val !== undefined && val !== '') sink.push(key, val);
      }
    } catch (_e) { /* ignore */ }
    const margins = source.margins;
    if (margins && typeof margins === 'object' && margins !== source) {
      styleFieldsParts(margins, sink, depth + 1);
    }
  } catch (_e) { sink.push('#err'); }
}

function isVStyleDeclarationMemoSource(source) {
  try {
    if (Object.getPrototypeOf(source) !== VStyleDeclaration.prototype) return false;
    if (!Array.isArray(source._entries)) return false;
    const adapter = resolveInlineCoreAdapter();
    return !!(adapter && !adapter.isDisposed && typeof adapter.serializeEntries === 'function');
  } catch (_e) {
    return false;
  }
}

function styleFieldsParts(source, sink, depth) {
  if (source == null || depth > 3) return;
  if (typeof source !== 'object') {
    if (typeof source === 'string' && source) sink.push('#css', source);
    return;
  }
  if (!isVStyleDeclarationMemoSource(source)) {
    styleFieldsPartsUncached(source, sink, depth);
    return;
  }
  const cached = STYLE_FIELDS_CACHE.get(source);
  if (cached !== undefined) {
    let ok = false;
    try { ok = matchVStyleDeclEntries(source, cached) && matchStyleFieldsTrace(source, cached); } catch (_e) { ok = false; }
    if (ok) {
      pushOwnParts(cached.own, sink);
      if (cached.marginsObj !== null) styleFieldsParts(cached.marginsObj, sink, depth + 1);
      return;
    }
  }
  const entry = buildStyleFieldsEntry(source);
  if (entry === null) {
    styleFieldsPartsUncached(source, sink, depth);
    return;
  }
  pushOwnParts(entry.own, sink);
  if (entry.marginsObj !== null) styleFieldsParts(entry.marginsObj, sink, depth + 1);
}

/** Read-only diagnostic snapshot of the style-fields cache fingerprint parts. */
export function styleFieldsPartsSnapshot(source) {
  const parts = [];
  styleFieldsParts(source, parts, 0);
  return parts;
}

// Per-node layout snapshot style-source memo (M878, r2 walked replay).
// Keys the WeakMap by layout node only (never by style/record/margins objects).
// Each node entry stores an immutable `parts` array plus one verifier segment
// per distinct source. A hit never skips style reads: every object source
// replays through an uncached fresh walker (styleFieldsPartsFresh, same push
// order and semantics as styleFieldsParts) into a per-segment comparison sink,
// and the node parts are reused only when the live push sequence matches the
// cached range element for element. Any outer Proxy wrapper (get/ownKeys/
// getOwnPropertyDescriptor), getter, closure state, nested margins, in-place
// entries edit, prototype patch or non-extensible target therefore
// invalidates exactly like an uncached walker; no VStyleDeclaration template
// cache entry can hide a changed cssText/getPropertyValue/ownKeys reading.
function cmpPush2(sink, a, b) {
  if (sink.bad) return;
  const arr = sink.arr;
  const i = sink.idx;
  if (i + 2 <= arr.length) {
    const x0 = arr[i];
    if (x0 === a || (x0 !== x0 && a !== a)) {
      const x1 = arr[i + 1];
      if (x1 === b || (x1 !== x1 && b !== b)) {
        sink.idx = i + 2;
        return;
      }
    }
  }
  sink.bad = true;
}

function cmpPush3(sink, a, b, c) {
  if (sink.bad) return;
  const arr = sink.arr;
  const i = sink.idx;
  if (i + 3 <= arr.length) {
    const x0 = arr[i];
    if (x0 === a || (x0 !== x0 && a !== a)) {
      const x1 = arr[i + 1];
      if (x1 === b || (x1 !== x1 && b !== b)) {
        const x2 = arr[i + 2];
        if (x2 === c || (x2 !== x2 && c !== c)) {
          sink.idx = i + 3;
          return;
        }
      }
    }
  }
  sink.bad = true;
}

function styleFieldsPartsFresh(source, sink, depth) {
  if (Array.isArray(sink)) styleFieldsPartsFreshArray(source, sink, depth);
  else styleFieldsPartsFreshCompare(source, sink, depth);
}

function styleFieldsPartsFreshArray(source, sink, depth) {
  if (source == null || depth > 3) return;
  if (typeof source === 'string') {
    if (source) sink.push('#css', source);
    return;
  }
  if (typeof source !== 'object') return;
  try {
    for (let i = 0; i < SF_DIRECT_COUNT; i++) {
      const key = STYLE_DIRECT_KEYS[i];
      const v = source[key];
      if (v == null || v === '') continue;
      const t = typeof v;
      if (t === 'string' || t === 'number' || t === 'boolean') {
        sink.push(key, v);
      } else {
        const val = scalarValue(v, 3);
        if (val !== null && val !== undefined && val !== '') sink.push(key, val);
      }
    }
    const css = source.cssText;
    if (typeof css === 'string') {
      if (css) sink.push('#css', css);
    }
    if (typeof source.getPropertyValue === 'function') {
      const gp = source.getPropertyValue;
      for (let i = 0; i < SF_GP_COUNT; i++) {
        try {
          const v = gp.call(source, GP_PROPS[i]);
          if (typeof v === 'string' && RE_HAS_NON_WS.test(v)) sink.push(GP_SINK_KEYS[i], v);
        } catch (_e) { /* ignore */ }
      }
    }
    try {
      const keys = Object.keys(source);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (!isMarginAliasKey(key)) continue;
        const v = source[key];
        if (v == null || v === '') continue;
        const t = typeof v;
        if (t === 'string' || t === 'number' || t === 'boolean') {
          sink.push(key, v);
        } else {
          const val = scalarValue(v, 3);
          if (val !== null && val !== undefined && val !== '') sink.push(key, val);
        }
      }
    } catch (_e) { /* ignore */ }
    const margins = source.margins;
    if (margins && typeof margins === 'object' && margins !== source) {
      styleFieldsPartsFreshArray(margins, sink, depth + 1);
    }
  } catch (_e) { sink.push('#err'); }
}

function styleFieldsPartsFreshCompare(source, sink, depth) {
  if (source == null || depth > 3) return;
  if (typeof source === 'string') {
    if (source) cmpPush2(sink, '#css', source);
    return;
  }
  if (typeof source !== 'object') return;
  const arr = sink.arr;
  let idx = sink.idx;
  let bad = sink.bad;
  try {
    for (let i = 0; i < SF_DIRECT_COUNT; i++) {
      const key = STYLE_DIRECT_KEYS[i];
      const v = source[key];
      if (v == null || v === '') continue;
      const t = typeof v;
      let val = v;
      if (t !== 'string' && t !== 'number' && t !== 'boolean') {
        val = scalarValue(v, 3);
        if (val === null || val === undefined || val === '') continue;
      }
      if (!bad) {
        if (idx + 2 <= arr.length && arr[idx] === key) {
          const x1 = arr[idx + 1];
          if (x1 === val || (x1 !== x1 && val !== val)) { idx += 2; continue; }
        }
        bad = true;
      }
    }
    const css = source.cssText;
    if (typeof css === 'string' && css && !bad) {
      if (idx + 2 <= arr.length && arr[idx] === '#css' && arr[idx + 1] === css) idx += 2;
      else bad = true;
    }
    if (typeof source.getPropertyValue === 'function') {
      const gp = source.getPropertyValue;
      for (let i = 0; i < SF_GP_COUNT; i++) {
        try {
          const v = gp.call(source, GP_PROPS[i]);
          if (typeof v === 'string' && RE_HAS_NON_WS.test(v) && !bad) {
            if (idx + 2 <= arr.length && arr[idx] === GP_SINK_KEYS[i] && arr[idx + 1] === v) idx += 2;
            else bad = true;
          }
        } catch (_e) { /* ignore */ }
      }
    }
    try {
      const keys = Object.keys(source);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (!isMarginAliasKey(key)) continue;
        const v = source[key];
        if (v == null || v === '') continue;
        const t = typeof v;
        let val = v;
        if (t !== 'string' && t !== 'number' && t !== 'boolean') {
          val = scalarValue(v, 3);
          if (val === null || val === undefined || val === '') continue;
        }
        if (!bad) {
          if (idx + 2 <= arr.length && arr[idx] === key) {
            const x1 = arr[idx + 1];
            if (x1 === val || (x1 !== x1 && val !== val)) { idx += 2; continue; }
          }
          bad = true;
        }
      }
    } catch (_e) { /* ignore */ }
    sink.idx = idx;
    sink.bad = bad;
    const margins = source.margins;
    if (margins && typeof margins === 'object' && margins !== source) {
      styleFieldsPartsFreshCompare(margins, sink, depth + 1);
    }
  } catch (_e) {
    sink.idx = idx;
    sink.bad = bad;
    sink.push('#err');
  }
}

function makeSegCompareSink() {
  return {
    arr: null,
    idx: 0,
    bad: false,
    push() {
      if (this.bad) return;
      const arr = this.arr;
      const i = this.idx;
      const count = arguments.length;
      if (i + count > arr.length) { this.bad = true; return; }
      for (let k = 0; k < count; k++) {
        const a = arguments[k];
        const x = arr[i + k];
        if (x !== a && !(typeof x === 'number' && typeof a === 'number' && Number.isNaN(x) && Number.isNaN(a))) {
          this.bad = true;
          return;
        }
      }
      this.idx = i + count;
    },
  };
}

// Style-kernel resolver faults must fail the layout pass instead of degrading
// to a missing side-table snapshot. Name/code check keeps this module free of
// air-style kernel imports.
function isStyleKernelResolverError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.name === 'StyleKernelResolverError') return true;
  return typeof error.code === 'string' && error.code.startsWith('STYLE_KERNEL_');
}

/**
 * wasm 适配器接口（保留）。返回对接 Rust ABI v2 的布局引擎。
 * @param {{ wasmBytes?: any, WebAssemblyModule?: object, getStyleRecord?: Function, styleOf?: Function, measureTextRun?: Function, getFlexBasis?: Function, getGridStyle?: Function, getRootFontSize?: Function, rootFontSize?: number, getMarginAuto?: Function, getVerticalAlign?: Function, getAspectRatio?: Function, getIntrinsicSize?: Function, getPseudoStyle?: Function, getPseudoBox?: Function, getPseudoContent?: Function, getTableStyle?: Function, getTableSpan?: Function }} [options]
 */
export function createWasmLayoutAdapter(options = {}) {
  return createLayoutEngine(options);
}

/**
 * 创建布局引擎。返回对象：
 *   - `layoutTree(rootNode, { getStyleRecord, viewport, measureTextRun?, getFlexBasis?, getGridStyle?, getRootFontSize?, rootFontSize?, getMarginAuto?, getVerticalAlign?, getAspectRatio?, getIntrinsicSize?, getPseudoStyle?, getPseudoBox?, getPseudoContent?, getTableStyle?, getTableSpan? })`
 *     → `{ nodes: Map<node, LayoutBox>, pseudos: Map<originNode, Map<'::before'|'::after', LayoutBox>>, sticky: Map<node, StickyMeta>, source: 'wasm', stats }`（`sticky` 为 M845 Phase A 旁带元数据：sticky 盒按流内静态位置布局、inset 不平移 `LayoutBox`，元数据含静态边框盒 / margin 盒 / 解析后 inset（px 或 null）/ 父 content-box 钳制 CB / inset 解析 CB / 子树 `[start,end)` 记录区间；滚动期位移由宿主 scroll 层计算）
 *   - `layoutPseudos(rootNode, options)` → 仅返回本次布局的 `pseudos` Map（等价于 `layoutTree(...).pseudos`）
 *   - `layoutSticky(rootNode, options)` → 仅返回本次布局的 `sticky` Map（等价于 `layoutTree(...).sticky`，M845）
 *   - `getLayoutBox(node)` / `layoutOf(node)` → 最近一次成功布局的盒（未布局返回 `null`）；`layoutBoxes()` → 新鲜 `Map<node, LayoutBox>` 快照（key 集合与最近一次 `result.nodes` 完全一致）。查找顺序：先按对象身份直接命中 `result.nodes`（两个活对象共享同一 `nodeId` 也绝不混淆）；若实参是节点形态对象（带 `nodeType`/`tag`/`children`/`record`/`style` 等）但未在 `result.nodes` 中，返回 `null`（已脱离当前树或从未参与本趟布局的节点绝不顶替同 `nodeId` 的其他节点）；纯 `nodeId` 标识（整数实参或裸 `{ nodeId }` 对象）在当前 pass 内 `nodeId` 唯一时解析到对应节点（`nodeId` 重复时返回 `null`）。别名对象与历史节点不会混入 `layoutBoxes()` 的 key。
 *   - `invalidateCache()`：清缓存并回退到「未布局」状态（`getLayoutBox` 返回 `null`、`layoutBoxes()` 为空 Map），下次 `layoutTree` 必定重跑。
 *   - 结果缓存（M1044，S6-5d v2-only）：同根、同 viewport 尺寸、同 `rootFontSize`/`textOverflow` 默认值、相同节点拓扑且全部输入快照未变时，`layoutTree` 直接返回缓存结果（同一 `result`/`nodes`/`box` 引用稳定，`layoutPasses` 不增长，`cacheHits` 计数）。快照覆盖每个节点的有效 `scrollLeft`/`scrollTop`（公共 getter 优先、`_scrollLeft`/`_scrollTop` 兜底，M831：元素滚动平移后盒子与 sticky 结果，故滚动变更必须 miss 缓存）、全部 128 字 StyleRecord v2 行（`getStyleRecordV2` hook / 节点 `styleRecordV2` 戳记，`ArrayBuffer`/`{buffer}`/TypedArray/`{buffer,f32,u32}` 统一视图读取；80 字 v1 记录不参与布局输入，也不被转换）、文本（`text`/`textContent`/`data`/`nodeValue`）、布局引擎读取的 style 字符串/简写/数组字段（含 `marginLeft` 等 camelCase 与数组简写）、`pseudoMarginAuto` 等旁路字段、SVG viewBox/尺寸与表格 span 属性、v2 ref 字（108..119）引用的类型化侧表条目值快照（`getStyleRecordV2SideTables` / `sideTablesV2`）。各 hook 在 miss 布局时按 `rust` 引擎**实际发起的调用**录制参数与返回值：effective hook 函数引用不变时不重放（同函数闭包内部状态变化请传 `dirtyNodes`）；函数引用变化（如 assembly/runtime 每趟新建的包装闭包）时只重放已录制调用，返回值一致才命中（因此不会多调用原本不会触发的 hook，也不改变伪元素启用门等契约）。非空 `dirtyNodes`（数组/Set/Map 等）或 `invalidateCache()` 强制重跑。注意：`measureTextRun` 内部闭包状态变化无法被缓存感知——宿主应传 `dirtyNodes` 强制失效。
 *   - `getStats()` → `{ nodeCount, measuredTextNodes, layoutPasses, cacheHits, cacheMisses, dirtyForced }`（`layoutPasses` 为底层 Rust 引擎真实布局趟数，缓存命中不增长）
 *   - `resetStats()`（清零统计计数，不清布局缓存；`invalidateCache()` 才清缓存）
 *   - `getCapabilities()` → 转发 `rust-layout` 的 `{ engine, source, wasm }` 能力报告
 *   - `source`（'wasm'）
 *
 * `getStyleRecord(node)` 优先于同义别名 `styleOf(node)`（runtime 注入名），两者都可作为
 * 引擎级默认或单次调用参数；都缺省时默认样式源探查节点字段 `styleRecord`>`record`>`style`
 * 的真实 StyleRecord（M794）。
 * `measureTextRun({ text, style, record, maxWidth?, availableWidth? })` 在行内格式化时收到包含块
 * content 宽度（`maxWidth` 与 `availableWidth` 同值）；返回 `{ width, height, lines? }`。
 * `getMarginAuto(node)` 可返回对象 / 数组 / 字符串（CSS 简写或边名列表）/ 布尔 `true` 以标记
 * auto margin；也可由 StyleRecord 的 NaN margin 槽位或 style 字符串字段提供（见 rust-layout.mjs）。
 * 伪元素回调 `getPseudoStyle(originNode, '::before'|'::after')` 返回伪元素 StyleRecord（或
 * `{ style, content?, marginAuto? }` 描述对象）；`getPseudoBox` 为同一契约别名（优先于 getPseudoStyle）；
 * `getPseudoContent(originNode, pseudo)` 返回 CSS content / 原始文本 / `{ content | text }`。伪元素盒
 * 以源元素首（::before）/尾（::after）子项参与布局并写入 `pseudos`；未提供伪元素回调时 `pseudos` 为空
 * Map 且节点布局与旧行为一致。`measureTextRun`、`getMarginAuto`、`getVerticalAlign`、`getPseudoStyle`、`getPseudoBox`、
 * `getPseudoContent` 均可作为引擎级默认，被单次 `layoutTree` 调用参数覆盖。
 * `getVerticalAlign(node)` 返回 `baseline|top|middle|bottom|text-top|text-bottom`
 * 字符串（M658 旁路通道，未声明/空串偏移为 0，显式 `baseline` 对齐行基线），也可由 style 字符串字段给出（见 rust-layout.mjs）。
 * `getAspectRatio(node)` 返回 CSS `aspect-ratio` 声明（M813 旁路通道，`16 / 9` / `2` / 数字 /
 * 描述对象，或 style 字符串字段 `aspectRatio`/`aspect-ratio`）；`getIntrinsicSize(node)` 返回替换元素
 * 固有尺寸 `{ width, height }`（或节点 `naturalWidth`/`naturalHeight`）。两者均可作为引擎级默认。
 * `getTableStyle(node)` 返回表格五属性（M868 旁路通道，`{ tableLayout, borderCollapse,
 * borderSpacing, captionSide, emptyCells }`，M858 side-record 契约）；`getTableSpan(node)`
 * 返回 `{ colspan|colSpan, rowspan|rowSpan }` 或 `[colspan, rowspan]`；两者也可经 style
 * 字符串字段给出（见 rust-layout.mjs）。两者均可作为引擎级默认，被单次调用参数覆盖。
 */
export function createLayoutEngine(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rust = createRustLayout({
    getStyleRecord: opts.getStyleRecord,
    styleOf: opts.styleOf,
    getStyleRecordV2: opts.getStyleRecordV2,
    getStyleRecordV2SideTables: opts.getStyleRecordV2SideTables,
    sideTablesV2: opts.sideTablesV2,
    measureTextRun: opts.measureTextRun,
    fontAsset: opts.fontAsset,
    fontAssets: opts.fontAssets,
    getFontAssets: opts.getFontAssets,
    resolveFontFamilyList: opts.resolveFontFamilyList,
    getFlexBasis: opts.getFlexBasis,
    getGridStyle: opts.getGridStyle,
    getRootFontSize: opts.getRootFontSize,
    rootFontSize: opts.rootFontSize,
    getMarginAuto: opts.getMarginAuto,
    getVerticalAlign: opts.getVerticalAlign,
    getAspectRatio: opts.getAspectRatio,
    getIntrinsicSize: opts.getIntrinsicSize,
    getPseudoStyle: opts.getPseudoStyle,
    getPseudoBox: opts.getPseudoBox,
    getPseudoContent: opts.getPseudoContent,
    getFlexStyle: opts.getFlexStyle,
    getAlignSelf: opts.getAlignSelf,
    getAlignContent: opts.getAlignContent,
    getFlexOrder: opts.getFlexOrder,
    getTableStyle: opts.getTableStyle,
    getTableSpan: opts.getTableSpan,
    getMathLengthDecomps: opts.getMathLengthDecomps,
    mathLengthDecomps: opts.mathLengthDecomps,
    layoutWasmBytes: opts.layoutWasmBytes,
    layoutWasmExports: opts.layoutWasmExports,
    layoutExports: opts.layoutExports,
    layoutCore: opts.layoutCore,
    core: opts.core,
    unifiedCore: opts.unifiedCore,
    coreExports: opts.coreExports,
    wasmExports: opts.wasmExports,
    exports: opts.exports,
    layoutInstance: opts.layoutInstance,
    layoutWasmInstance: opts.layoutWasmInstance,
    wasmInstance: opts.wasmInstance,
    instance: opts.instance,
    layoutWasmModule: opts.layoutWasmModule,
    wasmBytes: opts.wasmBytes,
    wasmModule: opts.wasmModule,
    memory: opts.memory,
    sharedMemory: opts.sharedMemory,
    wasmMemory: opts.wasmMemory,
    layoutMemory: opts.layoutMemory,
    coreMemory: opts.coreMemory,
    WebAssemblyModule: opts.WebAssemblyModule,
    webAssemblyModule: opts.webAssemblyModule,
    viewport: opts.viewport,
  });
  // -- M1044: result cache + per-result box lookup --------------------------
  let cache = null;
  let lastResult = null;
  let lastById = null;
  let cacheHits = 0;
  let cacheMisses = 0;
  let dirtyForced = 0;
  const HOOK_NAMES = [
    'getFlexBasis', 'getGridStyle', 'getMarginAuto', 'getVerticalAlign', 'getAspectRatio',
    'getIntrinsicSize', 'getFlexStyle', 'getAlignSelf', 'getAlignContent', 'getFlexOrder',
    'getTableStyle', 'getTableSpan', 'getTextOverflow', 'getPseudoStyle', 'getPseudoBox',
    'getPseudoContent', 'getRootFontSize', 'getStyleRecordV2',
    'getMathLengthDecomps', 'getTextStyle',
  ];
  const hookSources = HOOK_NAMES;
  const PSEUDO_STYLE_IDX = HOOK_NAMES.indexOf('getPseudoStyle');
  const PSEUDO_BOX_IDX = HOOK_NAMES.indexOf('getPseudoBox');
  const V2_GETTER_IDX = HOOK_NAMES.indexOf('getStyleRecordV2');
  // Hit-preflight scratch reused across clean per-frame comparisons so a
  // cache hit allocates no per-node probe/pair/part arrays.
  const V2_PROBE = new Uint32Array(V2_WORDS);
  const hitPair = [null, null];
  const hitHookFns = new Array(hookSources.length);
  const hitStack = [];
  const hitSeen = new Set();
  const hitNodes = [];
  const hitTypedKeys = [];
  const hitTypedSeen = new Set();
  let hitBusy = false;
  // Sink that compares styleFieldsParts pushes against a cached parts array
  // element by element (same NaN-equal number semantics as fieldsEqual).
  // push takes 1, 2 or 3 arguments (#err / key+val / #sm|#m1|#m2 tag+key+val).
  const fieldCompareSink = {
    arr: null,
    idx: 0,
    bad: false,
    push() {
      if (this.bad) return;
      const arr = this.arr;
      const i = this.idx;
      const count = arguments.length;
      if (i + count > arr.length) { this.bad = true; return; }
      for (let k = 0; k < count; k++) {
        const a = arguments[k];
        const x = arr[i + k];
        if (x !== a && !(typeof x === 'number' && typeof a === 'number' && Number.isNaN(x) && Number.isNaN(a))) {
          this.bad = true;
          return;
        }
      }
      this.idx = i + count;
    },
  };

  function isTextLike(node) {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.nodeType === 'number') return node.nodeType === 3;
    if (node.type === 'text' || node.type === '#text') return true;
    if (typeof node.text === 'string') {
      const kids = node.childNodes !== undefined ? node.childNodes : node.children;
      return !(kids && typeof kids.length === 'number' && kids.length > 0);
    }
    return false;
  }
  function childListOf(node) {
    if (!node || typeof node !== 'object') return null;
    const list = node.childNodes !== undefined ? node.childNodes : node.children;
    return list && typeof list.length === 'number' ? list : null;
  }
  function nodeTextOf(node) {
    if (!node || typeof node !== 'object') return '';
    if (typeof node.text === 'string') return node.text;
    if (typeof node.textContent === 'string') return node.textContent;
    if (typeof node.data === 'string') return node.data;
    if (typeof node.nodeValue === 'string') return node.nodeValue;
    return '';
  }
  function collectNodes(root) {
    const out = [];
    const seen = new Set();
    const stack = [root];
    let guard = 0;
    while (stack.length > 0 && guard <= 200000) {
      guard += 1;
      const node = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      out.push(node);
      if (isTextLike(node)) continue;
      const kids = childListOf(node);
      if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return out;
  }
  const nodeStylePartsMemo = new WeakMap();

  function buildNodeSourceSeg(src, start, end) {
    const isObj = src !== null && typeof src === 'object';
    return { start, end, checking: false, sink: isObj ? makeSegCompareSink() : null };
  }

  function matchWalkSeg(src, seg, entParts) {
    if (seg.checking) return false;
    const sink = seg.sink;
    seg.checking = true;
    try {
      sink.arr = entParts;
      sink.idx = seg.start;
      sink.bad = false;
      styleFieldsPartsFreshCompare(src, sink, 0);
      return !sink.bad && sink.idx === seg.end;
    } catch (_e) {
      return false;
    } finally {
      seg.checking = false;
      sink.arr = null;
    }
  }

  function buildNodeStyleSlice(a0, a1, a2, a3, n) {
    const sliceParts = [];
    const segs = new Array(n);
    for (let i = 0; i < n; i++) {
      const src = i === 0 ? a0 : (i === 1 ? a1 : (i === 2 ? a2 : a3));
      const start = sliceParts.length;
      styleFieldsPartsFresh(src, sliceParts, 0);
      segs[i] = buildNodeSourceSeg(src, start, sliceParts.length);
    }
    return { n, a0, a1, a2, a3, segs, parts: sliceParts };
  }

  function matchNodeStyleSlice(ent, a0, a1, a2, a3, n) {
    if (ent === undefined || ent.n !== n || ent.a0 !== a0 || ent.a1 !== a1 || ent.a2 !== a2 || ent.a3 !== a3) return false;
    const entParts = ent.parts;
    try {
      for (let i = 0; i < n; i++) {
        const src = i === 0 ? a0 : (i === 1 ? a1 : (i === 2 ? a2 : a3));
        const seg = ent.segs[i];
        if (src !== null && typeof src === 'object') {
          if (!matchWalkSeg(src, seg, entParts)) return false;
        }
      }
      return true;
    } catch (_e) { return false; }
  }

  // Reusable scratch tuple [n, a0, a1, a2, a3] for the distinct style source
  // list of a node (record, node.style, node.styleRecord, node.record in the
  // same order as the pre-memo walker). Synchronous use only.
  const nodeStyleSrcScratch = [0, undefined, undefined, undefined, undefined];
  function collectNodeStyleSources(node, record) {
    const style = node.style;
    const styleRecord = node.styleRecord;
    const recordField = node.record;
    let n = 0;
    let a0;
    let a1;
    let a2;
    let a3;
    if (record !== null && record !== undefined) { a0 = record; n = 1; }
    if (style !== record && style !== null && style !== undefined) {
      if (n === 0) a0 = style; else a1 = style;
      n += 1;
    }
    if (styleRecord !== record && styleRecord !== style && styleRecord !== null && styleRecord !== undefined) {
      if (n === 0) a0 = styleRecord; else if (n === 1) a1 = styleRecord; else a2 = styleRecord;
      n += 1;
    }
    if (recordField !== record && recordField !== style && recordField !== styleRecord && recordField !== null && recordField !== undefined) {
      if (n === 0) a0 = recordField; else if (n === 1) a1 = recordField; else if (n === 2) a2 = recordField; else a3 = recordField;
      n += 1;
    }
    nodeStyleSrcScratch[0] = n;
    nodeStyleSrcScratch[1] = a0;
    nodeStyleSrcScratch[2] = a1;
    nodeStyleSrcScratch[3] = a2;
    nodeStyleSrcScratch[4] = a3;
    return nodeStyleSrcScratch;
  }

  function pushMemoNodeStyleSlice(node, record, sink) {
    const srcs = collectNodeStyleSources(node, record);
    const n = srcs[0];
    const a0 = srcs[1];
    const a1 = srcs[2];
    const a2 = srcs[3];
    const a3 = srcs[4];
    const ent = nodeStylePartsMemo.get(node);
    if (matchNodeStyleSlice(ent, a0, a1, a2, a3, n)) {
      const sliceParts = ent.parts;
      for (let i = 0; i < sliceParts.length; i++) sink.push(sliceParts[i]);
      return;
    }
    const built = buildNodeStyleSlice(a0, a1, a2, a3, n);
    nodeStylePartsMemo.set(node, built);
    const sliceParts = built.parts;
    for (let i = 0; i < sliceParts.length; i++) sink.push(sliceParts[i]);
  }

  function matchMemoNodeStyleSlice(node, record, cachedFields) {
    const srcs = collectNodeStyleSources(node, record);
    const n = srcs[0];
    const a0 = srcs[1];
    const a1 = srcs[2];
    const a2 = srcs[3];
    const a3 = srcs[4];
    const ent = nodeStylePartsMemo.get(node);
    if (!matchNodeStyleSlice(ent, a0, a1, a2, a3, n)) return -1;
    const sliceParts = ent.parts;
    const len = sliceParts.length;
    if (len > cachedFields.length) return -1;
    for (let i = 0; i < len; i++) {
      const a = sliceParts[i];
      const b = cachedFields[i];
      if (a !== b && !(typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b))) return -1;
    }
    return len;
  }

  function pushSvgExtraMap(sink, map) {
    if (!map || typeof map !== 'object') return;
    const arrSink = Array.isArray(sink);
    try {
      if (map instanceof Map || typeof map.keys === 'function') {
        for (const k of map.keys()) {
          const lk = String(k).toLowerCase();
          if (lk === 'viewbox' || lk === 'width' || lk === 'height') {
            const val = map.get(k);
            if (arrSink) sink.push('#sm', lk, val);
            else cmpPush3(sink, '#sm', lk, val);
          }
        }
      } else {
        const oks = Object.keys(map);
        for (let oi = 0; oi < oks.length; oi++) {
          const lk = String(oks[oi]).toLowerCase();
          if (lk === 'viewbox' || lk === 'width' || lk === 'height') {
            const val = map[oks[oi]];
            if (arrSink) sink.push('#sm', lk, val);
            else cmpPush3(sink, '#sm', lk, val);
          }
        }
      }
    } catch (_e) { /* ignore */ }
  }

  function styleFieldsOfNodeExtras(node, parts) {
    const arrSink = Array.isArray(parts);
    let raw, v, s;
    raw = node.pseudoAspectRatio;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@pseudoAspectRatio', v);
        else cmpPush2(parts, '@pseudoAspectRatio', v);
      }
    }
    raw = node.aspectRatio;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@aspectRatio', v);
        else cmpPush2(parts, '@aspectRatio', v);
      }
    }
    raw = node.pseudoVerticalAlign;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@pseudoVerticalAlign', v);
        else cmpPush2(parts, '@pseudoVerticalAlign', v);
      }
    }
    raw = node.verticalAlign;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@verticalAlign', v);
        else cmpPush2(parts, '@verticalAlign', v);
      }
    }
    raw = node.pseudoMarginAuto;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@pseudoMarginAuto', v);
        else cmpPush2(parts, '@pseudoMarginAuto', v);
      }
    }
    raw = node.textOverflow;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@textOverflow', v);
        else cmpPush2(parts, '@textOverflow', v);
      }
    }
    raw = node['text-overflow'];
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@text-overflow', v);
        else cmpPush2(parts, '@text-overflow', v);
      }
    }
    raw = node.alignSelf;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@alignSelf', v);
        else cmpPush2(parts, '@alignSelf', v);
      }
    }
    raw = node.alignContent;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@alignContent', v);
        else cmpPush2(parts, '@alignContent', v);
      }
    }
    raw = node.order;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@order', v);
        else cmpPush2(parts, '@order', v);
      }
    }
    raw = node.tableStyle;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@tableStyle', v);
        else cmpPush2(parts, '@tableStyle', v);
      }
    }
    raw = node.tableLayout;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@tableLayout', v);
        else cmpPush2(parts, '@tableLayout', v);
      }
    }
    raw = node['table-layout'];
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@table-layout', v);
        else cmpPush2(parts, '@table-layout', v);
      }
    }
    raw = node.borderCollapse;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@borderCollapse', v);
        else cmpPush2(parts, '@borderCollapse', v);
      }
    }
    raw = node['border-collapse'];
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@border-collapse', v);
        else cmpPush2(parts, '@border-collapse', v);
      }
    }
    raw = node.borderSpacing;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@borderSpacing', v);
        else cmpPush2(parts, '@borderSpacing', v);
      }
    }
    raw = node['border-spacing'];
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@border-spacing', v);
        else cmpPush2(parts, '@border-spacing', v);
      }
    }
    raw = node.captionSide;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@captionSide', v);
        else cmpPush2(parts, '@captionSide', v);
      }
    }
    raw = node['caption-side'];
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@caption-side', v);
        else cmpPush2(parts, '@caption-side', v);
      }
    }
    raw = node.emptyCells;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@emptyCells', v);
        else cmpPush2(parts, '@emptyCells', v);
      }
    }
    raw = node['empty-cells'];
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@empty-cells', v);
        else cmpPush2(parts, '@empty-cells', v);
      }
    }
    raw = node.naturalWidth;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@naturalWidth', v);
        else cmpPush2(parts, '@naturalWidth', v);
      }
    }
    raw = node.naturalHeight;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@naturalHeight', v);
        else cmpPush2(parts, '@naturalHeight', v);
      }
    }
    raw = node.colSpan;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@colSpan', v);
        else cmpPush2(parts, '@colSpan', v);
      }
    }
    raw = node.colspan;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@colspan', v);
        else cmpPush2(parts, '@colspan', v);
      }
    }
    raw = node.columnSpan;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@columnSpan', v);
        else cmpPush2(parts, '@columnSpan', v);
      }
    }
    raw = node.COLSPAN;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@COLSPAN', v);
        else cmpPush2(parts, '@COLSPAN', v);
      }
    }
    raw = node.rowSpan;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@rowSpan', v);
        else cmpPush2(parts, '@rowSpan', v);
      }
    }
    raw = node.rowspan;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@rowspan', v);
        else cmpPush2(parts, '@rowspan', v);
      }
    }
    raw = node.ROWSPAN;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@ROWSPAN', v);
        else cmpPush2(parts, '@ROWSPAN', v);
      }
    }
    raw = node.span;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@span', v);
        else cmpPush2(parts, '@span', v);
      }
    }
    raw = node.SPAN;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@SPAN', v);
        else cmpPush2(parts, '@SPAN', v);
      }
    }
    raw = node.viewBox;
    if (raw != null && raw !== '') {
      v = (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') ? raw : scalarValue(raw, 3);
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('@viewBox', v);
        else cmpPush2(parts, '@viewBox', v);
      }
    }
    const tag = node._tagLower || node.tagName || node.tag || node.localName || node.nodeName;
    const isSvg = isSvgTag(tag);
    const hasGetAttr = typeof node.getAttribute === 'function';
    if (isSvg && hasGetAttr) {
      v = node.getAttribute('viewbox');
      s = v == null ? '' : String(v);
      if (arrSink) parts.push('viewbox', s);
      else cmpPush2(parts, 'viewbox', s);
      v = node.getAttribute('width');
      s = v == null ? '' : String(v);
      if (arrSink) parts.push('width', s);
      else cmpPush2(parts, 'width', s);
      v = node.getAttribute('height');
      s = v == null ? '' : String(v);
      if (arrSink) parts.push('height', s);
      else cmpPush2(parts, 'height', s);
    }
    if (hasGetAttr) {
      v = node.getAttribute('colspan');
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('colspan', v);
        else cmpPush2(parts, 'colspan', v);
      }
      v = node.getAttribute('rowspan');
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('rowspan', v);
        else cmpPush2(parts, 'rowspan', v);
      }
      v = node.getAttribute('colSpan');
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('colSpan', v);
        else cmpPush2(parts, 'colSpan', v);
      }
      v = node.getAttribute('rowSpan');
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('rowSpan', v);
        else cmpPush2(parts, 'rowSpan', v);
      }
      v = node.getAttribute('span');
      if (v !== null && v !== undefined && v !== '') {
        if (arrSink) parts.push('span', v);
        else cmpPush2(parts, 'span', v);
      }
    }
    if (isSvg) {
      const map0 = node._attrs;
      const map1 = node.attributes;
      pushSvgExtraMap(parts, map0);
      pushSvgExtraMap(parts, map1);
    }
    const am = node.attributes;
    const am2 = node._attrs;
    const amIsMap = am instanceof Map;
    const amIsObj = !amIsMap && am !== null && typeof am === 'object';
    const am2IsMap = am2 instanceof Map;
    const am2IsObj = !am2IsMap && am2 !== null && typeof am2 === 'object';
    {
      const v1 = amIsMap ? am.get('colspan') : amIsObj ? am['colspan'] : undefined;
      const v2 = am2IsMap ? am2.get('colspan') : am2IsObj ? am2['colspan'] : undefined;
      if (v1 !== undefined && v1 !== null && v1 !== '') {
        if (arrSink) parts.push('#m1', 'colspan', v1);
        else cmpPush3(parts, '#m1', 'colspan', v1);
      }
      if (v2 !== undefined && v2 !== null && v2 !== '') {
        if (arrSink) parts.push('#m2', 'colspan', v2);
        else cmpPush3(parts, '#m2', 'colspan', v2);
      }
    }
    {
      const v1 = amIsMap ? am.get('colSpan') : amIsObj ? am['colSpan'] : undefined;
      const v2 = am2IsMap ? am2.get('colSpan') : am2IsObj ? am2['colSpan'] : undefined;
      if (v1 !== undefined && v1 !== null && v1 !== '') {
        if (arrSink) parts.push('#m1', 'colSpan', v1);
        else cmpPush3(parts, '#m1', 'colSpan', v1);
      }
      if (v2 !== undefined && v2 !== null && v2 !== '') {
        if (arrSink) parts.push('#m2', 'colSpan', v2);
        else cmpPush3(parts, '#m2', 'colSpan', v2);
      }
    }
    {
      const v1 = amIsMap ? am.get('rowspan') : amIsObj ? am['rowspan'] : undefined;
      const v2 = am2IsMap ? am2.get('rowspan') : am2IsObj ? am2['rowspan'] : undefined;
      if (v1 !== undefined && v1 !== null && v1 !== '') {
        if (arrSink) parts.push('#m1', 'rowspan', v1);
        else cmpPush3(parts, '#m1', 'rowspan', v1);
      }
      if (v2 !== undefined && v2 !== null && v2 !== '') {
        if (arrSink) parts.push('#m2', 'rowspan', v2);
        else cmpPush3(parts, '#m2', 'rowspan', v2);
      }
    }
    {
      const v1 = amIsMap ? am.get('rowSpan') : amIsObj ? am['rowSpan'] : undefined;
      const v2 = am2IsMap ? am2.get('rowSpan') : am2IsObj ? am2['rowSpan'] : undefined;
      if (v1 !== undefined && v1 !== null && v1 !== '') {
        if (arrSink) parts.push('#m1', 'rowSpan', v1);
        else cmpPush3(parts, '#m1', 'rowSpan', v1);
      }
      if (v2 !== undefined && v2 !== null && v2 !== '') {
        if (arrSink) parts.push('#m2', 'rowSpan', v2);
        else cmpPush3(parts, '#m2', 'rowSpan', v2);
      }
    }
    {
      const v1 = amIsMap ? am.get('span') : amIsObj ? am['span'] : undefined;
      const v2 = am2IsMap ? am2.get('span') : am2IsObj ? am2['span'] : undefined;
      if (v1 !== undefined && v1 !== null && v1 !== '') {
        if (arrSink) parts.push('#m1', 'span', v1);
        else cmpPush3(parts, '#m1', 'span', v1);
      }
      if (v2 !== undefined && v2 !== null && v2 !== '') {
        if (arrSink) parts.push('#m2', 'span', v2);
        else cmpPush3(parts, '#m2', 'span', v2);
      }
    }
    return parts;
  }

  function styleFieldsOfNode(node, record, sink) {
    try {
      pushMemoNodeStyleSlice(node, record, sink);
      styleFieldsOfNodeExtras(node, sink);
    } catch (_e) { sink.push('#node-err'); }
    return sink;
  }
  function fieldsEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      const y = b[i];
      if (x !== y && !(typeof x === 'number' && typeof y === 'number' && Number.isNaN(x) && Number.isNaN(y))) return false;
    }
    return true;
  }

  function styleGetterOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    if (typeof co.getStyleRecord === 'function') return co.getStyleRecord;
    if (typeof co.styleOf === 'function') return co.styleOf;
    if (typeof opts.getStyleRecord === 'function') return opts.getStyleRecord;
    if (typeof opts.styleOf === 'function') return opts.styleOf;
    return null;
  }
  function defaultRecordOf(node) {
    for (let i = 0; i < DEFAULT_RECORD_KEYS.length; i++) {
      const cand = safeGet(node, DEFAULT_RECORD_KEYS[i]);
      if (isStyleRecordLike(cand)) return cand;
    }
    return null;
  }
  function recordFor(node, getter) {
    if (getter) {
      try { return getter(node); } catch (_e) { return undefined; }
    }
    return defaultRecordOf(node);
  }

  function effectiveHook(callOptions, name) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const v = safeGet(co, name);
    if (typeof v === 'function') return v;
    const dv = safeGet(opts, name);
    return typeof dv === 'function' ? dv : null;
  }
  function viewportOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    let vp = safeGet(co, 'viewport');
    if (!vp || typeof vp !== 'object') vp = safeGet(opts, 'viewport');
    if (!vp || typeof vp !== 'object') return null;
    // M1308: normalize the whole viewport surface that can influence layout
    // or cache reuse: scroll aliases {scrollLeft, scrollTop} fold into
    // scrollX/scrollY with the canonical field winning when present, and
    // dpr participates in the reuse key (assembly's sameViewport compares
    // width/height/dpr) so a pure dpr change cannot serve stale boxes.
    const scrollX = vp.scrollX !== undefined && vp.scrollX !== null ? Number(vp.scrollX) : Number(safeGet(vp, 'scrollLeft'));
    const scrollY = vp.scrollY !== undefined && vp.scrollY !== null ? Number(vp.scrollY) : Number(safeGet(vp, 'scrollTop'));
    const dpr = vp.dpr !== undefined && vp.dpr !== null ? Number(vp.dpr) : undefined;
    return { width: Number(vp.width), height: Number(vp.height), scrollX, scrollY, dpr };
  }
  function rootFontSizeOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const v = safeGet(co, 'rootFontSize');
    if (v !== undefined && v !== null) return Number(v);
    const dv = safeGet(opts, 'rootFontSize');
    if (dv !== undefined && dv !== null) return Number(dv);
    return undefined;
  }
  function textOverflowDefaultOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const v = safeGet(co, 'textOverflow');
    return v !== undefined ? v : safeGet(opts, 'textOverflow');
  }

  // FontAsset sources drive text-run metrics (`fontAssetId` selection and the
  // kernel FontChain advances), so a change to the bound FAF1 bytes or asset
  // objects must miss the result cache even when the tree is untouched.
  const fontAssetBytesSigCache = new WeakMap();
  const fontAssetObjectIds = new WeakMap();
  let nextFontAssetObjectId = 1;
  function fontAssetObjectId(value) {
    let id = fontAssetObjectIds.get(value);
    if (id === undefined) {
      id = nextFontAssetObjectId;
      nextFontAssetObjectId += 1;
      fontAssetObjectIds.set(value, id);
    }
    return id;
  }
  function fontAssetBytesSig(value) {
    let view = null;
    if (ArrayBuffer.isView(value)) view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    else if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]') view = new Uint8Array(value);
    if (view === null) return null;
    const cached = fontAssetBytesSigCache.get(value);
    if (cached !== undefined && cached.len === view.byteLength) return cached.sig;
    let hash = 0x811c9dc5;
    for (let i = 0; i < view.byteLength; i += 1) {
      hash ^= view[i];
      hash = Math.imul(hash, 0x01000193);
    }
    const sig = `${view.byteLength}:${hash >>> 0}`;
    fontAssetBytesSigCache.set(value, { len: view.byteLength, sig });
    return sig;
  }
  function fontAssetSourceSig(raw, depth = 0) {
    if (raw === undefined || raw === null || depth > 4) return '';
    const bytesSig = fontAssetBytesSig(raw);
    if (bytesSig !== null) return `b:${bytesSig}`;
    if (Array.isArray(raw)) {
      let out = '[';
      for (let i = 0; i < raw.length; i += 1) out += `${fontAssetSourceSig(raw[i], depth + 1)};`;
      return `${out}]`;
    }
    if (typeof Map !== 'undefined' && raw instanceof Map) {
      let out = 'M{';
      for (const [family, value] of raw) out += `${String(family)}=${fontAssetSourceSig(value, depth + 1)};`;
      return `${out}}`;
    }
    if (typeof raw !== 'object') return String(raw);
    const family = raw.family !== undefined ? raw.family : raw.fontFamily;
    const inner = raw.bytes !== undefined ? raw.bytes
      : (raw.asset !== undefined ? raw.asset : raw.fontAsset);
    if (inner !== undefined) {
      return `d:${typeof family === 'string' ? family : ''}=${fontAssetSourceSig(inner, depth + 1)}`;
    }
    const codePoints = raw.codePoints;
    if (Array.isArray(codePoints) || ArrayBuffer.isView(codePoints)) {
      const adv = raw.advancesUnits !== undefined ? raw.advancesUnits : raw.advances;
      let cpHash = 0x811c9dc5;
      for (let i = 0; i < codePoints.length; i += 1) {
        cpHash ^= codePoints[i] >>> 0;
        cpHash = Math.imul(cpHash, 0x01000193);
      }
      let advHash = 0x811c9dc5;
      if (adv && typeof adv.length === 'number') {
        for (let i = 0; i < adv.length; i += 1) {
          advHash ^= Math.round((Number(adv[i]) || 0) * 1000) >>> 0;
          advHash = Math.imul(advHash, 0x01000193);
        }
      }
      return `a:${raw.fontHash !== undefined ? raw.fontHash : ''}:${raw.unitsPerEm !== undefined ? raw.unitsPerEm : ''}:${raw.fontSizePx !== undefined ? raw.fontSizePx : ''}:${codePoints.length}:${cpHash >>> 0}:${adv ? adv.length : 0}:${advHash >>> 0}`;
    }
    return `o:${fontAssetObjectId(raw)}`;
  }
  function fontAssetSigOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    let multiRaw = safeGet(co, 'fontAssets');
    if (multiRaw === undefined || multiRaw === null) multiRaw = safeGet(opts, 'fontAssets');
    if (multiRaw === undefined || multiRaw === null) {
      const getter = typeof safeGet(co, 'getFontAssets') === 'function'
        ? safeGet(co, 'getFontAssets')
        : (typeof safeGet(opts, 'getFontAssets') === 'function' ? safeGet(opts, 'getFontAssets') : null);
      if (getter) {
        try { multiRaw = getter(); } catch (_getterError) { multiRaw = null; }
      }
    }
    let primaryRaw = safeGet(co, 'fontAsset');
    if (primaryRaw === undefined || primaryRaw === null) primaryRaw = safeGet(opts, 'fontAsset');
    // Primary and fallback slots are merged by rust-layout, so both must
    // participate in the cache fingerprint.
    return `${fontAssetSourceSig(primaryRaw)}#${fontAssetSourceSig(multiRaw)}`;
  }

  // StyleRecord v2: 128-word rows; ref words 108..119 address the typed
  // side tables (SIDE_TABLE_KIND order). rust-layout reads all 128 words,
  // so the cache fingerprint must cover every word, not just v1's 80.
  const V2_REF_FIRST = 108;
  const V2_REF_COUNT = SIDE_TABLE_KIND.length;
  // Schema rev 1/2/3 acceptance mirrors rust-layout readV2Words exactly
  // (M112/M136/M369/M441 grammar): word 0 rev 0 requires words 120..127 zero;
  // rev 1 requires words 126..127 zero, displayOverride <= 21, textOverflow
  // <= 2, verticalAlign unit <= 6 with a zero value word at unit 0 and a finite
  // f32 value otherwise, and transformPctFlags within mask 0xf. Rev 2 keeps
  // the rev 1 payload and validates the word 126/127 extras pack against the
  // canonical STYLE_V2_REV2_FLAG layout (bits 20..31 reserved zero, blend /
  // isolation / outlineStyle ranges, textGradient presence bit == word 127 != 0).
  // Rev 3 reuses the rev 2 payload and allows word 126 bit 20
  // (`background-clip: text`, known mask 0x1fffff; bits 21..31 reserved zero).
  // fontChainId (word 124) is an unbounded u32 here. Any other rev is invalid.
  const V2_F32_SCRATCH = new Float32Array(1);
  const V2_U32_SCRATCH = new Uint32Array(V2_F32_SCRATCH.buffer);
  function v2Rev1PayloadAcceptable(w) {
    if ((w[120] >>> 0) > 21) return false;
    if ((w[121] >>> 0) > 2) return false;
    const vaUnit = w[122] >>> 0;
    if (vaUnit > 6) return false;
    const vaBits = w[123] >>> 0;
    if (vaUnit === 0) {
      if (vaBits !== 0) return false;
    } else {
      V2_U32_SCRATCH[0] = vaBits;
      if (!Number.isFinite(V2_F32_SCRATCH[0])) return false;
    }
    if (((w[125] >>> 0) & ~0xf) !== 0) return false;
    return true;
  }
  function v2Rev2ExtrasAcceptable(w, knownMask) {
    const flags = w[126] >>> 0;
    if ((flags & ~knownMask) !== 0) return false;
    const mixBlend = (flags >>> STYLE_V2_REV2_FLAG.MIX_BLEND_SHIFT) & STYLE_V2_REV2_FLAG.MIX_BLEND_MASK;
    if (mixBlend > STYLE_V2_REV2_BLEND_MAX) return false;
    const isolation = (flags >>> STYLE_V2_REV2_FLAG.ISOLATION_SHIFT) & STYLE_V2_REV2_FLAG.ISOLATION_MASK;
    if (isolation > STYLE_V2_REV2_ISOLATION_MAX) return false;
    const outlineStyle = (flags >>> STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT) & STYLE_V2_REV2_FLAG.OUTLINE_STYLE_MASK;
    if (outlineStyle > STYLE_V2_REV2_OUTLINE_STYLE_MAX) return false;
    const gradientPresent = (flags & STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT) !== 0;
    if (gradientPresent !== ((w[127] >>> 0) !== 0)) return false;
    return true;
  }
  function v2SchemaAcceptable(w) {
    const rev = w[0] >>> 0;
    if (rev === 0) {
      for (let i = 120; i < 128; i++) if ((w[i] >>> 0) !== 0) return false;
      return true;
    }
    if (rev === 1) {
      if ((w[126] >>> 0) !== 0 || (w[127] >>> 0) !== 0) return false;
      return v2Rev1PayloadAcceptable(w);
    }
    if (rev === 2) {
      return v2Rev1PayloadAcceptable(w) && v2Rev2ExtrasAcceptable(w, STYLE_V2_REV2_FLAG.KNOWN_MASK);
    }
    if (rev === 3) {
      return v2Rev1PayloadAcceptable(w) && v2Rev2ExtrasAcceptable(w, STYLE_V2_REV3_FLAG.KNOWN_MASK);
    }
    return false;
  }
  // M848 fillV2Words memo: caches the resolved 128-word input snapshot (srcWords)
  // and its expanded output template (outWords) per record identity in a WeakMap.
  // Never stores external out/offset; hits verify all 128 (w[i] >>> 0) words before
  // writing outWords sequentially into out[offset..offset+127].
  const v2WordsFillCache = new WeakMap();
  function fillV2Words(out, offset, record) {
    // Mirrors rust-layout readV2Words acceptance: Uint32Array / {u32} /
    // ArrayBuffer / other integer views passing the rev 0 / 1 / 2 / 3 schema
    // grammar above. Returns false (zero-filled with 0xffffffff cells)
    // otherwise so a v2-only mutation that flips validity still misses
    // the cache.
    const bulkOut = out instanceof Uint32Array
      && offset >= 0 && offset + V2_WORDS <= out.length;
    if (!record || typeof record !== 'object') {
      if (bulkOut) out.fill(0xffffffff, offset, offset + V2_WORDS);
      else for (let i = 0; i < V2_WORDS; i++) out[offset + i] = 0xffffffff;
      return false;
    }
    try {
      let w = null;
      if (record instanceof Uint32Array && record.length >= V2_WORDS) w = record;
      else if (record.u32 && typeof record.u32.length === 'number' && record.u32.length >= V2_WORDS) w = record.u32;
      else if (record instanceof ArrayBuffer && record.byteLength >= V2_WORDS * 4) w = new Uint32Array(record, 0, V2_WORDS);
      else if (ArrayBuffer.isView(record) && record.byteLength >= V2_WORDS * 4 && !(record instanceof Float32Array)) {
        w = new Uint32Array(record.buffer, record.byteOffset, V2_WORDS);
      }
      if (!w || w.length < V2_WORDS) {
        if (bulkOut) out.fill(0xffffffff, offset, offset + V2_WORDS);
        else for (let i = 0; i < V2_WORDS; i++) out[offset + i] = 0xffffffff;
        return false;
      }
      const genuineW = w instanceof Uint32Array;
      const cached = v2WordsFillCache.get(record);
      if (cached !== undefined) {
        const src = cached.srcWords;
        let same = true;
        if (genuineW) {
          let i = 0;
          for (; i <= V2_WORDS - 4; i += 4) {
            if (w[i] !== src[i]) { same = false; break; }
            if (w[i + 1] !== src[i + 1]) { same = false; break; }
            if (w[i + 2] !== src[i + 2]) { same = false; break; }
            if (w[i + 3] !== src[i + 3]) { same = false; break; }
          }
          if (same) {
            for (; i < V2_WORDS; i++) {
              if (w[i] !== src[i]) { same = false; break; }
            }
          }
        } else {
          for (let i = 0; i < V2_WORDS; i++) {
            if ((w[i] >>> 0) !== src[i]) { same = false; break; }
          }
        }
        if (same) {
          if (bulkOut) out.set(cached.outWords, offset);
          else {
            const vals = cached.outWords;
            for (let i = 0; i < V2_WORDS; i++) out[offset + i] = vals[i];
          }
          return cached.ok;
        }
      }
      const ok = v2SchemaAcceptable(w);
      const entry = cached || { srcWords: new Uint32Array(V2_WORDS), outWords: new Uint32Array(V2_WORDS), ok: false };
      if (genuineW) {
        const src = entry.srcWords;
        const dst = entry.outWords;
        if (ok) {
          for (let i = 0; i < V2_WORDS; i++) {
            const wi = w[i];
            src[i] = wi;
            dst[i] = wi;
          }
          if (bulkOut) out.set(dst, offset);
          else for (let i = 0; i < V2_WORDS; i++) out[offset + i] = dst[i];
        } else {
          for (let i = 0; i < V2_WORDS; i++) src[i] = w[i];
          dst.fill(0xffffffff);
          if (bulkOut) out.fill(0xffffffff, offset, offset + V2_WORDS);
          else for (let i = 0; i < V2_WORDS; i++) out[offset + i] = 0xffffffff;
        }
      } else if (ok) {
        const src = entry.srcWords;
        const dst = entry.outWords;
        for (let i = 0; i < V2_WORDS; i++) {
          const word = w[i] >>> 0;
          out[offset + i] = word;
          src[i] = w[i] >>> 0;
          dst[i] = word;
        }
      } else {
        const src = entry.srcWords;
        const dst = entry.outWords;
        for (let i = 0; i < V2_WORDS; i++) {
          out[offset + i] = 0xffffffff;
          src[i] = w[i] >>> 0;
          dst[i] = 0xffffffff;
        }
      }
      entry.ok = ok;
      if (cached === undefined) v2WordsFillCache.set(record, entry);
      return ok;
    } catch (_e) {
      if (bulkOut) out.fill(0xffffffff, offset, offset + V2_WORDS);
      else for (let i = 0; i < V2_WORDS; i++) out[offset + i] = 0xffffffff;
      return false;
    }
  }
  function v2GetterOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const v = effectiveHook(co, 'getStyleRecordV2');
    return v;
  }
  function v2RecordFor(node, getter, carriedRecord, out, probe) {
    // Mirror rust-layout resolveStyleFor precedence (S6-5d v2-only):
    // 1) the carried record (getStyleRecord / node field) wins when it is a
    //    valid 128-word StyleRecord v2 row;
    // 2) else the hooked `getStyleRecordV2` row wins;
    // 3) else the stamped `node.styleRecordV2` row is accepted only when the
    //    node has no separate `styleRecord` source (or it is the carried
    //    record itself). A v1 80-word record is never converted.
    const carried = carriedRecord == null ? defaultRecordOf(node) : carriedRecord;
    if (carried != null && typeof carried === 'object') {
      if (fillV2Words(probe, 0, carried)) { out[0] = carried; out[1] = null; return; }
    }
    let hooked = null;
    if (getter) {
      try { hooked = getter(node, null); } catch (_e) { hooked = null; }
    }
    if (hooked) { out[0] = hooked; out[1] = null; return; }
    const stamped = safeGet(node, 'styleRecordV2');
    if (!stamped) { out[0] = null; out[1] = null; return; }
    const stampedSource = safeGet(node, 'styleRecord');
    if (!stampedSource || stampedSource === carried) { out[0] = null; out[1] = stamped; return; }
    out[0] = null;
    out[1] = null;
  }
  function sideTablesV2Of(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    if (typeof safeGet(co, 'getStyleRecordV2SideTables') === 'function') {
      try { return co.getStyleRecordV2SideTables() || null; } catch (_e) {
        if (isStyleKernelResolverError(_e)) throw _e;
        return null;
      }
    }
    if (safeGet(co, 'sideTablesV2') !== undefined) return safeGet(co, 'sideTablesV2') || null;
    if (typeof safeGet(opts, 'getStyleRecordV2SideTables') === 'function') {
      try { return opts.getStyleRecordV2SideTables() || null; } catch (_e) {
        if (isStyleKernelResolverError(_e)) throw _e;
        return null;
      }
    }
    return safeGet(opts, 'sideTablesV2') || null;
  }
  function typedRowIsArrayForm(table) {
    return Array.isArray(table);
  }
  function typedEntryDesc(tables, kind, ref) {
    // 1-based ids into SIDE_TABLE_KIND arrays. Descriptor is a canonical
    // scalarText serialization (depth-bounded, sorted keys) so in-place
    // row mutations miss. Returns 'none'/'missing'/'err' sentinels.
    if (!tables || typeof tables !== 'object') return 'none';
    let table;
    try { table = tables[kind]; } catch (_e) { return 'err'; }
    if (!table || typeof table !== 'object') return 'none';
    let entry;
    try {
      if (typedRowIsArrayForm(table)) {
        if (!(ref >= 1 && ref <= table.length)) return 'missing';
        entry = table[ref - 1];
      } else if (ArrayBuffer.isView(table)) {
        entry = table[ref - 1];
      } else if (typeof table.get === 'function') {
        entry = table.get(ref);
      } else if (Object.prototype.hasOwnProperty.call(table, ref)) {
        entry = table[ref];
      } else if (Object.prototype.hasOwnProperty.call(table, ref - 1)) {
        entry = table[ref - 1];
      } else return 'missing';
    } catch (_e) { return 'err'; }
    if (entry == null) return 'none';
    return scalarText(entry, 4);
  }
  function typedSideEntries(tables, refsByKind) {
    // refsByKind: array of [kind, ref] (unique, sorted by kind then ref).
    const out = new Array(refsByKind.length);
    for (let i = 0; i < refsByKind.length; i++) {
      out[i] = typedEntryDesc(tables, refsByKind[i][0], refsByKind[i][1]);
    }
    return out;
  }

  // M918: double-buffered snapshot scratch pool. Snapshot buffers never escape
  // the engine (only cache.parts retains a snapshot), so misses alternate two
  // slots and never overwrite the slot backing cache.parts. Buffers grow only.
  // Re-entrant captures (during tryReuse/capture) bypass the pool with fresh
  // buffers so an ancestor comparison's snapshot cannot be clobbered.
  const snapshotSlots = [
    { v2Words: null, scrolls: null, texts: null, childShapes: null, v2Ok: null, fields: null },
    { v2Words: null, scrolls: null, texts: null, childShapes: null, v2Ok: null, fields: null },
  ];
  let snapshotSlotCursor = 0;
  let snapshotGuardDepth = 0;
  let snapshotCaptureDepth = 0;
  function acquireSnapshotSlot() {
    const cachedSlot = cache && cache.parts ? cache.parts.poolSlot : null;
    for (let k = 0; k < 2; k++) {
      const idx = (snapshotSlotCursor + k) & 1;
      const candidate = snapshotSlots[idx];
      if (candidate === cachedSlot) continue;
      snapshotSlotCursor = (idx + 1) & 1;
      return candidate;
    }
    return null;
  }
  function captureSnapshot(rootNode, callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const usePool = snapshotGuardDepth === 0 && snapshotCaptureDepth === 0;
    const poolSlot = usePool ? acquireSnapshotSlot() : null;
    if (usePool) snapshotCaptureDepth += 1;
    try {
      const getter = styleGetterOf(co);
      const v2Getter = v2GetterOf(co);
      const nodes = collectNodes(rootNode);
      const n = nodes.length;
      const vp = viewportOf(co);
      const meas = typeof safeGet(co, 'measureTextRun') === 'function' ? co.measureTextRun : (typeof opts.measureTextRun === 'function' ? opts.measureTextRun : null);
      const rfs = rootFontSizeOf(co);
      const tod = textOverflowDefaultOf(co);
      const fontAssetSig = fontAssetSigOf(co);
      const hookFns = new Array(hookSources.length);
      for (let h = 0; h < hookSources.length; h++) hookFns[h] = effectiveHook(co, hookSources[h]);

      // Capture live values into immutable snapshots (numbers/strings/arrays)
      // so later in-place mutations never mutate the cached snapshot itself.
      let texts;
      let fields;
      let childShapes;
      let scrolls;
      let v2Words;
      let v2Ok;
      if (poolSlot) {
        texts = poolSlot.texts || (poolSlot.texts = []);
        texts.length = n;
        fields = poolSlot.fields || (poolSlot.fields = []);
        fields.length = n;
        childShapes = poolSlot.childShapes || (poolSlot.childShapes = []);
        childShapes.length = n;
        v2Ok = poolSlot.v2Ok || (poolSlot.v2Ok = []);
        v2Ok.length = n * 2;
        scrolls = poolSlot.scrolls;
        if (!scrolls || scrolls.length < n * 2) {
          scrolls = new Float64Array(n * 2);
          poolSlot.scrolls = scrolls;
        }
        // StyleRecord v2 fingerprints: [carried/hooked, stamped] per node, 128
        // words each; plus the set of referenced typed side-table rows (kind, ref).
        v2Words = poolSlot.v2Words;
        if (!v2Words || v2Words.length < n * 2 * V2_WORDS) {
          v2Words = new Uint32Array(n * 2 * V2_WORDS);
          poolSlot.v2Words = v2Words;
        }
      } else {
        texts = new Array(n);
        fields = new Array(n);
        childShapes = new Array(n);
        scrolls = new Float64Array(n * 2);
        v2Words = new Uint32Array(n * 2 * V2_WORDS);
        v2Ok = new Array(n * 2);
      }
      const refSeen = new Set();
      const typedRefs = [];
      const probe = new Uint32Array(V2_WORDS);
      const pair = [null, null];
      for (let i = 0; i < n; i++) {
        const node = nodes[i];
        const rec = recordFor(node, getter);
        texts[i] = isTextLike(node) ? nodeTextOf(node) : '';
        let parts = fields[i];
        if (!parts) parts = fields[i] = [];
        else parts.length = 0;
        styleFieldsOfNode(node, rec, parts);
        const kids = childListOf(node);
        childShapes[i] = kids ? kids.length : -1;
        scrolls[i * 2] = elementScrollOffsetOf(node, 'scrollLeft', '_scrollLeft');
        scrolls[i * 2 + 1] = elementScrollOffsetOf(node, 'scrollTop', '_scrollTop');
        v2RecordFor(node, v2Getter, rec, pair, probe);
        for (let s = 0; s < 2; s++) {
          const slot = i * 2 + s;
          v2Ok[slot] = fillV2Words(v2Words, slot * V2_WORDS, pair[s]);
          if (v2Ok[slot]) {
            for (let k = 0; k < V2_REF_COUNT; k++) {
              const r = v2Words[slot * V2_WORDS + V2_REF_FIRST + k] >>> 0;
              if (r !== 0) {
                const key = k * 4294967296 + r;
                if (!refSeen.has(key)) { refSeen.add(key); typedRefs.push([SIDE_TABLE_KIND[k], r]); }
              }
            }
          }
        }
      }
      typedRefs.sort(compareTypedRefPair);
      const sideTablesV2 = sideTablesV2Of(co);
      const typedVals = typedSideEntries(sideTablesV2, typedRefs);

      // Hook identities + pseudoEnabled gate (hook outputs are captured by
      // recording during a real pass and replayed lazily on identity change).
      const pseudoEnabled = typeof hookFns[PSEUDO_STYLE_IDX] === 'function'
        || typeof hookFns[PSEUDO_BOX_IDX] === 'function';

      const snapshot = { rootNode, vp, meas, rfs, tod, fontAssetSig, pseudoEnabled, nodes, texts, fields, childShapes, scrolls, hookFnIds: hookFns, v2Words, v2Ok, typedRefs, typedVals, sideTablesV2Fn: effectiveHook(co, 'getStyleRecordV2SideTables'), sideTablesV2Ref: sideTablesV2 };
      if (poolSlot) snapshot.poolSlot = poolSlot;
      return snapshot;
    } finally {
      if (usePool) snapshotCaptureDepth -= 1;
    }
  }

  function dirtyHinted(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const d = safeGet(co, 'dirtyNodes');
    if (!d || (typeof d !== 'object' && typeof d !== 'function')) return false;
    if (typeof d.size === 'number') return d.size > 0;
    if (typeof d.length === 'number') return d.length > 0;
    return false;
  }

  function canReuse(cached, fresh) {
    if (!cached || !fresh || cached.rootNode !== fresh.rootNode) return false;
    if (!cached.vp || !fresh.vp) return false;
    if (!numEq(cached.vp.width, fresh.vp.width) || !numEq(cached.vp.height, fresh.vp.height)) return false;
    if (!numEq(cached.vp.scrollX, fresh.vp.scrollX) || !numEq(cached.vp.scrollY, fresh.vp.scrollY)) return false;
    if (!numEq(cached.vp.dpr, fresh.vp.dpr)) return false;
    if (cached.meas !== fresh.meas || !numEq(cached.rfs, fresh.rfs) || cached.tod !== fresh.tod) return false;
    if (cached.fontAssetSig !== fresh.fontAssetSig) return false;
    const n = cached.nodes.length;
    if (n !== fresh.nodes.length) return false;

    // Fast node-identity pass first (cheapest rejection for structural and
    // text edits); StyleRecord v2 words are compared below.
    for (let i = 0; i < n; i++) {
      if (cached.nodes[i] !== fresh.nodes[i]) return false;
      if (cached.scrolls[i * 2] !== fresh.scrolls[i * 2]) return false;
      if (cached.scrolls[i * 2 + 1] !== fresh.scrolls[i * 2 + 1]) return false;
      if (cached.childShapes[i] !== fresh.childShapes[i]) return false;
      if (cached.texts[i] !== fresh.texts[i]) return false;
    }
    for (let i = 0; i < n; i++) {
      if (!fieldsEqual(cached.fields[i], fresh.fields[i])) return false;
    }

    // StyleRecord v2 (128 words, hooked + stamped per node): pure-v2
    // mutations (no v1 record change) must miss. Validity flips miss too.
    // Pooled snapshot buffers carry spare capacity beyond n*2*V2_WORDS, so
    // compare the logical prefix (n is identical on both snapshots here).
    if (cached.v2Words && fresh.v2Words) {
      const v2WordsLen = n * 2 * V2_WORDS;
      if (cached.v2Words.length < v2WordsLen || fresh.v2Words.length < v2WordsLen) return false;
      if (cached.v2Ok.length !== n * 2 || fresh.v2Ok.length !== n * 2) return false;
      for (let i = 0; i < cached.v2Ok.length; i++) {
        if (cached.v2Ok[i] !== fresh.v2Ok[i]) return false;
      }
      const cv = cached.v2Words;
      const fv = fresh.v2Words;
      for (let i = 0; i < v2WordsLen; i++) {
        if (cv[i] !== fv[i]) return false;
      }
    } else if ((cached.v2Words != null) !== (fresh.v2Words != null)) return false;
    // Typed side tables: referenced rows (by kind, 1-based ref) must be
    // value-identical; a new table container or row content misses.
    if (cached.typedRefs && fresh.typedRefs) {
      if (cached.typedRefs.length !== fresh.typedRefs.length) return false;
      for (let i = 0; i < cached.typedRefs.length; i++) {
        if (cached.typedRefs[i][0] !== fresh.typedRefs[i][0]) return false;
        if (cached.typedRefs[i][1] !== fresh.typedRefs[i][1]) return false;
        if (cached.typedVals[i] !== fresh.typedVals[i]) return false;
      }
    }
    // Side-table provider identity: same fn + same container may still
    // hit via the row descriptors above; a changed provider with an
    // empty referenced-row set cannot affect layout (no refs), so only
    // the row comparison gates reuse. Container identity alone never hits
    // when rows changed (descriptors compare by value).

    // Hook comparison via recorded calls (only what the layout engine actually asked):
    // - same fn reference → skip replay (caller uses dirtyNodes for closure state);
    // - different fn reference (assembly/runtime per-call wrapper closures) →
    //   replay the exact recorded argument tuples and compare return values.
    // No hook is ever invoked here that the layout engine did not invoke in the pass.
    if (cached.pseudoEnabled !== fresh.pseudoEnabled) return false;
    const recorded = cached.hookCalls;
    if (recorded) {
      for (let h = 0; h < hookSources.length; h++) {
        const oldFn = cached.hookFnIds[h];
        const newFn = fresh.hookFnIds[h];
        if (oldFn === newFn) continue;
        if (!oldFn || !newFn) return false;
        const log = recorded[h];
        if (!log) return false;
        if (log.size === 0) {
          continue;
        }
        if (!replayLogMatches(newFn, log)) return false;
      }
    }
    return true;
  }

  // Element scroll offsets are layout inputs (rust-layout's element-scroll
  // post-pass shifts descendant boxes and re-solves sticky children against
  // the scroller padding box), so a programmatic or wheel scrollTop/scrollLeft
  // write must miss the result cache. Reads the public DOM getter first and
  // falls back to the backing `_scrollTop`/`_scrollLeft` fields.
  function elementScrollOffsetOf(node, prop, fallback) {
    let v = safeGet(node, prop);
    if (v === undefined || v === null) v = safeGet(node, fallback);
    const num = Number(v);
    return Number.isFinite(num) ? num : 0;
  }

  // Allocation-free cache-hit preflight: mirrors captureSnapshot + canReuse
  // field for field, but compares the live tree straight against the cached
  // snapshot using reusable scratch instead of building fresh per-node
  // arrays/buffers for a result that is discarded on every hit.
  function snapshotMatchesCache(cached, rootNode, co) {
    if (!cached || cached.rootNode !== rootNode || !cached.vp) return false;
    let vp = safeGet(co, 'viewport');
    if (!vp || typeof vp !== 'object') vp = safeGet(opts, 'viewport');
    if (!vp || typeof vp !== 'object') return false;
    const vpWidth = Number(vp.width);
    const vpHeight = Number(vp.height);
    const scrollX = vp.scrollX !== undefined && vp.scrollX !== null ? Number(vp.scrollX) : Number(safeGet(vp, 'scrollLeft'));
    const scrollY = vp.scrollY !== undefined && vp.scrollY !== null ? Number(vp.scrollY) : Number(safeGet(vp, 'scrollTop'));
    const dpr = vp.dpr !== undefined && vp.dpr !== null ? Number(vp.dpr) : undefined;
    if (!numEq(cached.vp.width, vpWidth) || !numEq(cached.vp.height, vpHeight)) return false;
    if (!numEq(cached.vp.scrollX, scrollX) || !numEq(cached.vp.scrollY, scrollY)) return false;
    if (!numEq(cached.vp.dpr, dpr)) return false;
    const meas = typeof safeGet(co, 'measureTextRun') === 'function' ? co.measureTextRun : (typeof opts.measureTextRun === 'function' ? opts.measureTextRun : null);
    if (cached.meas !== meas) return false;
    if (!numEq(cached.rfs, rootFontSizeOf(co))) return false;
    if (cached.tod !== textOverflowDefaultOf(co)) return false;
    if (cached.fontAssetSig !== fontAssetSigOf(co)) return false;
    for (let h = 0; h < hookSources.length; h++) hitHookFns[h] = effectiveHook(co, hookSources[h]);
    const pseudoEnabled = typeof hitHookFns[PSEUDO_STYLE_IDX] === 'function'
      || typeof hitHookFns[PSEUDO_BOX_IDX] === 'function';
    if (cached.pseudoEnabled !== pseudoEnabled) return false;

    // Same pre-order walk as collectNodes, into the reusable hitNodes list.
    hitStack.length = 0;
    hitSeen.clear();
    hitNodes.length = 0;
    hitStack.push(rootNode);
    let guard = 0;
    while (hitStack.length > 0 && guard <= 200000) {
      guard += 1;
      const node = hitStack.pop();
      if (!node || typeof node !== 'object' || hitSeen.has(node)) continue;
      hitSeen.add(node);
      hitNodes.push(node);
      if (isTextLike(node)) continue;
      const kids = childListOf(node);
      if (kids) for (let i = kids.length - 1; i >= 0; i--) hitStack.push(kids[i]);
    }
    const cachedNodes = cached.nodes;
    const cachedScrolls = cached.scrolls;
    const n = cachedNodes.length;
    if (hitNodes.length !== n) return false;
    if (!cachedScrolls || cachedScrolls.length < n * 2) return false;
    for (let i = 0; i < n; i++) {
      const node = hitNodes[i];
      if (cachedNodes[i] !== node) return false;
      if (cachedScrolls[i * 2] !== elementScrollOffsetOf(node, 'scrollLeft', '_scrollLeft')) return false;
      if (cachedScrolls[i * 2 + 1] !== elementScrollOffsetOf(node, 'scrollTop', '_scrollTop')) return false;
      const kids = childListOf(node);
      if (cached.childShapes[i] !== (kids ? kids.length : -1)) return false;
      const text = isTextLike(node) ? nodeTextOf(node) : '';
      if (cached.texts[i] !== text) return false;
    }
    const cv = cached.v2Words;
    const cOk = cached.v2Ok;
    // Pooled snapshot buffers carry spare capacity beyond n*2*V2_WORDS.
    if (!cv || !cOk || cv.length < n * 2 * V2_WORDS || cOk.length !== n * 2) return false;
    const getter = styleGetterOf(co);
    const v2Getter = hitHookFns[V2_GETTER_IDX];
    hitTypedKeys.length = 0;
    hitTypedSeen.clear();
    for (let i = 0; i < n; i++) {
      const node = hitNodes[i];
      const rec = recordFor(node, getter);
      const cachedFields = cached.fields[i];
      if (!cachedFields) return false;
      const sliceLen = matchMemoNodeStyleSlice(node, rec, cachedFields);
      if (sliceLen < 0) {
        fieldCompareSink.arr = cachedFields;
        fieldCompareSink.idx = 0;
        fieldCompareSink.bad = false;
        styleFieldsOfNode(node, rec, fieldCompareSink);
        if (fieldCompareSink.bad || fieldCompareSink.idx !== cachedFields.length) return false;
      } else {
        fieldCompareSink.arr = cachedFields;
        fieldCompareSink.idx = sliceLen;
        fieldCompareSink.bad = false;
        try { styleFieldsOfNodeExtras(node, fieldCompareSink); } catch (_e) { fieldCompareSink.push('#node-err'); }
        if (fieldCompareSink.bad || fieldCompareSink.idx !== cachedFields.length) return false;
      }
      v2RecordFor(node, v2Getter, rec, hitPair, V2_PROBE);
      for (let s = 0; s < 2; s++) {
        const slot = i * 2 + s;
        const ok = fillV2Words(V2_PROBE, 0, hitPair[s]);
        if (cOk[slot] !== ok) return false;
        const base = slot * V2_WORDS;
        for (let k = 0; k < V2_WORDS; k++) {
          if (cv[base + k] !== V2_PROBE[k]) return false;
        }
        if (ok) {
          for (let k = 0; k < V2_REF_COUNT; k++) {
            const r = V2_PROBE[V2_REF_FIRST + k] >>> 0;
            if (r !== 0) {
              const key = k * 4294967296 + r;
              if (!hitTypedSeen.has(key)) { hitTypedSeen.add(key); hitTypedKeys.push(key); }
            }
          }
        }
      }
    }
    hitTypedKeys.sort(compareTypedKeyRef);
    const cachedRefs = cached.typedRefs;
    const cachedVals = cached.typedVals;
    if (!cachedRefs || !cachedVals || cachedRefs.length !== hitTypedKeys.length || cachedVals.length !== hitTypedKeys.length) return false;
    const sideTablesV2 = sideTablesV2Of(co);
    for (let i = 0; i < hitTypedKeys.length; i++) {
      const key = hitTypedKeys[i];
      const kind = Math.floor(key / 4294967296);
      const ref = key - kind * 4294967296;
      const pair = cachedRefs[i];
      if (pair[0] !== SIDE_TABLE_KIND[kind] || pair[1] !== ref) return false;
      if (typedEntryDesc(sideTablesV2, SIDE_TABLE_KIND[kind], ref) !== cachedVals[i]) return false;
    }
    const recorded = cached.hookCalls;
    if (recorded) {
      for (let h = 0; h < hookSources.length; h++) {
        const oldFn = cached.hookFnIds[h];
        const newFn = hitHookFns[h];
        if (oldFn === newFn) continue;
        if (!oldFn || !newFn) return false;
        const log = recorded[h];
        if (!log) return false;
        if (log.size === 0) continue;
        if (!replayLogMatches(newFn, log)) return false;
      }
    }
    return true;
  }

  function tryReuse(cached, rootNode, co) {
    snapshotGuardDepth += 1;
    try {
      if (hitBusy) return canReuse(cached, captureSnapshot(rootNode, co));
      hitBusy = true;
      try {
        return snapshotMatchesCache(cached, rootNode, co);
      } finally {
        hitBusy = false;
      }
    } finally {
      snapshotGuardDepth -= 1;
    }
  }

  function valueEq(a, b, depth) {
    if (a === b) return true;
    if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (isStyleRecordLike(a) && isStyleRecordLike(b)) {
      const a2 = rawV2Words(a);
      const b2 = rawV2Words(b);
      if (!a2 || !b2) return a2 === b2;
      for (let i = 0; i < V2_WORDS; i++) {
        if ((a2[i] >>> 0) !== (b2[i] >>> 0)) return false;
      }
      const pa = [];
      const pb = [];
      styleFieldsParts(a, pa, 0);
      styleFieldsParts(b, pb, 0);
      return fieldsEqual(pa, pb);
    }
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!valueEq(a[i], b[i], depth - 1)) return false;
      return true;
    }
    if (depth <= 0) return false;
    try {
      const ka = Object.keys(a);
      const kb = Object.keys(b);
      if (ka.length !== kb.length) return false;
      for (let i = 0; i < ka.length; i++) {
        const k = ka[i];
        if (!Object.prototype.hasOwnProperty.call(b, k) || !valueEq(a[k], b[k], depth - 1)) return false;
      }
      return true;
    } catch (_e) { return false; }
  }

  function replayLogMatches(fn, log) {
    for (const [node, entries] of log) {
      if (Array.isArray(entries)) {
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          const args = e.args;
          let v;
          try {
            v = args.length >= 2 ? fn(args[0], args[1]) : fn(args[0]);
          } catch (_e) { return false; }
          if (!valueEq(e.val, v, 5)) return false;
        }
      } else {
        for (const [pseudo, e] of entries) {
          let v;
          try { v = fn(node, pseudo); } catch (_e) { return false; }
          if (!valueEq(e.val, v, 5)) return false;
        }
      }
    }
    return true;
  }

  // Wrap only the hooks that exist (never introduce a hook that the engine
  // would treat as present when it was absent — e.g. getGridStyle / pseudoEnabled).
  function buildRecordingOptions(co, recordedHooks) {
    const passOpts = Object.assign({}, co);
    for (let h = 0; h < hookSources.length; h++) {
      const name = hookSources[h];
      const fn = effectiveHook(co, name);
      if (!fn) continue;
      const log = new Map();
      recordedHooks[h] = log;
      const isPseudo = name === 'getPseudoStyle' || name === 'getPseudoBox' || name === 'getPseudoContent';
      if (isPseudo) {
        passOpts[name] = function recordedPseudoHookCall(a0, a1) {
          const v = arguments.length >= 2 ? fn.call(this, a0, a1) : fn.call(this, a0);
          try {
            let inner = log.get(a0);
            if (inner === undefined) { inner = new Map(); log.set(a0, inner); }
            if (inner.get(a1) === undefined) inner.set(a1, { args: [a0, a1], val: v });
          } catch (_recErr) { /* recording must never break layout */ }
          return v;
        };
      } else {
        passOpts[name] = function recordedHookCall(a0, a1) {
          const v = arguments.length >= 2 ? fn.call(this, a0, a1) : fn.call(this, a0);
          try {
            if (log.get(a0) === undefined) log.set(a0, [{ args: [a0], val: v }]);
          } catch (_recErr) { /* recording must never break layout */ }
          return v;
        };
      }
    }
    return passOpts;
  }

  function buildById(result) {
    const byId = new Map();
    if (!result || !result.nodes) return byId;
    for (const key of result.nodes.keys()) {
      const node = key && typeof key === 'object' ? key : null;
      const id = node ? safeGet(node, 'nodeId') : (typeof key === 'number' && Number.isInteger(key) ? key : undefined);
      if (typeof id !== 'number' || !Number.isInteger(id)) continue;
      if (byId.has(id)) byId.set(id, null);
      else byId.set(id, node || key);
    }
    return byId;
  }
  const NODE_SHAPE_KEYS = ['nodeType', 'tag', 'tagName', 'childNodes', 'children', 'record', 'styleRecord', 'style', 'type'];
  function isNodeLike(obj) {
    for (let i = 0; i < NODE_SHAPE_KEYS.length; i++) {
      if (safeGet(obj, NODE_SHAPE_KEYS[i]) !== undefined) return true;
    }
    return false;
  }
  function getLayoutBox(node) {
    if (!lastResult || !lastResult.nodes) return null;
    const map = lastResult.nodes;
    if (node !== null && (typeof node === 'object' || typeof node === 'function')) {
      const direct = map.get(node);
      if (direct !== undefined) return direct;
      // A node-like object that is not a key of the current result was never
      // laid out in this pass (detached old-tree node or stranger). Never
      // substitute a different live node's box just because nodeId matches.
      if (isNodeLike(node)) return null;
    }
    // Pure id lookup (integer primitive or bare `{ nodeId }` token): resolve
    // only when `nodeId` uniquely identifies a key in the CURRENT result.
    // Duplicate nodeIds map to `null` (ambiguous); stale roots and
    // invalidateCache() leave `lastById` empty for old nodes.
    let id;
    if (typeof node === 'number' && Number.isInteger(node)) id = node;
    else if (node && typeof node === 'object') {
      const v = safeGet(node, 'nodeId');
      if (typeof v === 'number' && Number.isInteger(v)) id = v;
    }
    if (id !== undefined && lastById && lastById.has(id)) {
      const target = lastById.get(id);
      if (target !== null && target !== undefined) return map.get(target) ?? null;
    }
    return null;
  }
  function layoutBoxes() {
    if (!lastResult || !lastResult.nodes) return new Map();
    return new Map(lastResult.nodes);
  }
  function invalidateCache() {
    cache = null;
    lastResult = null;
    lastById = null;
  }

  function runLayout(rootNode, callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    if (!rootNode || typeof rootNode !== 'object') {
      const res = rust.layoutTree(rootNode, co);
      lastResult = null;
      lastById = null;
      cache = null;
      return res;
    }
    const forced = dirtyHinted(co);
    // Hit preflight compares the live tree against the cached snapshot with
    // reusable scratch; a miss re-fingerprints fresh after the pass.
    if (cache && !forced && cache.root === rootNode && tryReuse(cache.parts, rootNode, co)) {
      cacheHits += 1;
      return cache.result;
    }
    if (forced) dirtyForced += 1;
    cacheMisses += 1;
    const recordedHooks = new Array(hookSources.length).fill(null);
    const passOpts = buildRecordingOptions(co, recordedHooks);
    // M1308: backfill an engine-level viewport default so per-call omissions
    // lay out (and fingerprint) against the live engine viewport instead of
    // throwing on a missing viewport. Per-call viewport always wins.
    if (!passOpts.viewport || typeof passOpts.viewport !== 'object') {
      const engineVp = safeGet(opts, 'viewport');
      if (engineVp && typeof engineVp === 'object') passOpts.viewport = engineVp;
    }
    // Forward engine-level v2 side-table providers when the call did not
    // supply one (rust-layout reads getStyleRecordV2SideTables from its
    // per-call/engine opts; the engine opts already carry the engine-level
    // hook, but an explicit call-level pass keeps call-wins semantics).
    if (passOpts.getStyleRecordV2SideTables === undefined && typeof safeGet(opts, 'getStyleRecordV2SideTables') === 'function') {
      passOpts.getStyleRecordV2SideTables = opts.getStyleRecordV2SideTables;
    }
    if (passOpts.sideTablesV2 === undefined && safeGet(opts, 'sideTablesV2') !== undefined) {
      passOpts.sideTablesV2 = opts.sideTablesV2;
    }
    const res = rust.layoutTree(rootNode, passOpts);
    // The pass itself can mutate stamped v2 records (resolver re-resolve
    // during layout); re-fingerprint so the cached snapshot describes the
    // inputs the pass actually consumed, not a pre-pass transient.
    const wrapped = {
      nodes: res.nodes,
      pseudos: res.pseudos,
      sticky: res.sticky,
      source: LAYOUT_ENGINE_SOURCE,
      stats: res.stats,
    };
    lastResult = wrapped;
    lastById = buildById(wrapped);
    const fresh = captureSnapshot(rootNode, co);
    fresh.hookCalls = recordedHooks;
    cache = { root: rootNode, parts: fresh, result: wrapped };
    return wrapped;
  }
  function layoutTree(rootNode, callOptions = {}) {
    return runLayout(rootNode, callOptions);
  }

  function layoutPseudos(rootNode, callOptions = {}) {
    return layoutTree(rootNode, callOptions).pseudos;
  }

  function layoutSticky(rootNode, callOptions = {}) {
    return layoutTree(rootNode, callOptions).sticky;
  }

  return {
    name: LAYOUT_ENGINE_NAME,
    source: LAYOUT_ENGINE_SOURCE,
    layoutTree,
    layoutPseudos,
    layoutSticky,
    getLayoutBox,
    layoutBoxes,
    layoutOf: getLayoutBox,
    invalidateCache,
    getStats() {
      const s = rust.getStats();
      return {
        nodeCount: s.nodeCount,
        measuredTextNodes: s.measuredTextNodes,
        layoutPasses: s.layoutPasses,
        cacheHits,
        cacheMisses,
        dirtyForced,
      };
    },
    resetStats() {
      rust.resetStats();
      cacheHits = 0;
      cacheMisses = 0;
      dirtyForced = 0;
    },
    getCapabilities() {
      if (typeof rust.getCapabilities === 'function') return rust.getCapabilities();
      return { engine: LAYOUT_ENGINE_NAME, source: LAYOUT_ENGINE_SOURCE, wasm: { available: false } };
    },
    dispose() {
      if (typeof rust.dispose === 'function') rust.dispose();
      cache = null;
      lastResult = null;
      lastById = null;
    },
  };
}
