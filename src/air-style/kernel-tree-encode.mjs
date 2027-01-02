/**
 * Production AST1 v2 tree encoder for the style-kernel resolver facade.
 *
 * Mirrors `crates/audit-style-kernel/src/tree.rs` and the M248/M249 test
 * harness encoder (`test/air-style-kernel/tree-encode.mjs`), and additionally
 * accepts the production VirtualDocument node shapes:
 *   - `VElement` (`nodeType === 1`, `_pseudo` Set state bits, Map-backed
 *     `attributes` view, `VStyleDeclaration` proxy `style`, IDL
 *     `disabled`/`checked` reflections);
 *   - `VText` / `VComment` / `VDocument` (`nodeType` 3/4/8/9);
 *   - test helper nodes (`el()` / `textNode()` / `doc()` from
 *     `test/air-style/helpers.mjs`, plain object attributes/style,
 *     `__pseudoStates` / `__pseudoElements`).
 *
 * Header blocks (flag bits in ascending order after the flags word):
 *   - bit0 UA defaults, bit1 schema rev1, bit2 safe-area insets (4 x f64),
 *     bit3 media context (6 x u32 + f64: pointer, hover, anyPointer, anyHover,
 *     prefersReducedMotion, global pseudo-state bits, aspect ratio), bit4
 *     schema rev2 (`schemaRev: 2` sets bit1 | bit4; the kernel's bit4 wins
 *     over bit1 and emits StyleRecord v2 rev2 extras words 126/127), bit5
 *     schema rev3 (`schemaRev: 3` sets bit1 | bit4 | bit5; the kernel's bit5
 *     wins and emits rev3 rows carrying word 126 bit 20 background-clip:text).
 *   - Pseudo-element nodes (`KIND_PSEUDO`) are appended after the normal
 *     nodes in pre-order: either from each element's `__pseudoElements`
 *     array (test harness convention) or from `options.pseudoElements`
 *     (rule-derived production set from `kernel-rules.mjs`).
 *
 * Pure ESM leaf: no host built-ins, no DOM, no host encoding globals, LF.
 */

import {
  ByteWriter,
  STYLE_KERNEL_PSEUDO_BITS,
} from './kernel-common.mjs';
import { getSafeAreaInsets } from '../viewport-env/safe-area.mjs';
import { resolvePseudoStates } from './selector.mjs';
import { VStyleDeclaration } from '../air-vnode/style.mjs';
import { resolveInlineCoreAdapter } from '../air-vnode/inline-core-adapter.mjs';
import { toCamelStyleProp } from '../air-vnode/helpers.mjs';

export const TREE_MAGIC = 'AST1';
export const TREE_VERSION = 1;
export const TREE_FLAG_UA_DEFAULTS = 1 << 0;
export const TREE_FLAG_SCHEMA_REV1 = 1 << 1;
export const TREE_FLAG_SAFE_AREA_INSETS = 1 << 2;
export const TREE_FLAG_MEDIA_CONTEXT = 1 << 3;
export const TREE_FLAG_SCHEMA_REV2 = 1 << 4;
export const TREE_FLAG_SCHEMA_REV3 = 1 << 5;

export const KIND_ELEMENT = 0;
export const KIND_TEXT = 1;
export const KIND_DOCUMENT = 2;
export const KIND_COMMENT = 3;
export const KIND_PSEUDO = 4;

const MEDIA_POINTER_CODES = Object.freeze({ unset: 0, fine: 1, coarse: 2, none: 3 });
const MEDIA_HOVER_CODES = Object.freeze({ unset: 0, hover: 1, none: 2 });

const POINTER_KEYWORDS = new Set(['coarse', 'fine', 'none']);
const HOVER_KEYWORDS = new Set(['hover', 'none']);

const PROPERTY_ALIASES = Object.freeze({ 'word-wrap': 'overflow-wrap' });

const SHARED_TREE_WRITER = new ByteWriter(1024);
let sharedTreeWriterBusy = false;

function acquireTreeWriter(minCapacity) {
  if (sharedTreeWriterBusy) return new ByteWriter(minCapacity);
  sharedTreeWriterBusy = true;
  const writer = SHARED_TREE_WRITER;
  writer.length = 0;
  if (minCapacity > writer.buffer.length) writer.ensure(minCapacity);
  return writer;
}

function releaseTreeWriter(writer) {
  if (writer === SHARED_TREE_WRITER) sharedTreeWriterBusy = false;
}

// Bounded UTF-16LE byte cache for repeated tree strings (tags, ids, classes,
// attribute names/values, inline declaration props/values, pseudo names).
// Values are internal payloads copied into the writer buffer on every write
// and are never handed out to callers. Entries longer than 128 UTF-16 units
// bypass the cache to keep dynamic text out of it; the whole cache is cleared
// once it reaches 4096 entries so memory stays bounded.
const STRING_BYTE_CACHE_LIMIT = 4096;
const STRING_BYTE_CACHE_MIN_UNITS = 12;
const STRING_BYTE_CACHE_MAX_UNITS = 128;
const stringByteCache = new Map();

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
let u16ViewSource = null;
let u16View = null;

function writeStringUnits(writer, text, units) {
  writer.u32(units);
  writer.ensure(units * 2);
  const buffer = writer.buffer;
  const o = writer.length;
  if (IS_LITTLE_ENDIAN && ((buffer.byteOffset + o) & 1) === 0) {
    const source = buffer.buffer;
    if (source !== u16ViewSource || u16View === null) {
      u16ViewSource = source;
      u16View = new Uint16Array(source, 0, source.byteLength >>> 1);
    }
    let index = (buffer.byteOffset + o) >>> 1;
    for (let i = 0; i < units; i += 1) {
      u16View[index] = text.charCodeAt(i);
      index += 1;
    }
  } else {
    for (let i = 0; i < units; i += 1) {
      const unit = text.charCodeAt(i);
      buffer[o + i * 2] = unit & 0xff;
      buffer[o + i * 2 + 1] = (unit >>> 8) & 0xff;
    }
  }
  writer.length = o + units * 2;
}

function writeString(writer, value) {
  const text = typeof value === 'string' ? value : String(value);
  const units = text.length;
  if (units === 0) {
    writer.u32(0);
    return;
  }
  if (units >= STRING_BYTE_CACHE_MIN_UNITS && units <= STRING_BYTE_CACHE_MAX_UNITS) {
    const cached = stringByteCache.get(text);
    if (cached !== undefined) {
      writer.u32(units);
      writer.ensure(cached.length);
      writer.buffer.set(cached, writer.length);
      writer.length += cached.length;
      return;
    }
    writeStringUnits(writer, text, units);
    if (stringByteCache.size >= STRING_BYTE_CACHE_LIMIT) stringByteCache.clear();
    stringByteCache.set(text, writer.buffer.slice(writer.length - units * 2, writer.length));
    return;
  }
  writeStringUnits(writer, text, units);
}

function treeError(message, details = {}) {
  const error = new RangeError(`kernel-tree-encode: ${message}`);
  error.details = Object.freeze({ ...details });
  return error;
}

// ---------------------------------------------------------------------------
// Resolver viewport / media normalization (mirrors resolver normalizeViewport)
// ---------------------------------------------------------------------------

function normalizePointerValue(raw) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && POINTER_KEYWORDS.has(raw)) return raw;
  const v = String(raw).trim().toLowerCase();
  return POINTER_KEYWORDS.has(v) ? v : null;
}

function normalizeHoverValue(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'boolean') return raw ? 'hover' : 'none';
  if (typeof raw === 'string' && HOVER_KEYWORDS.has(raw)) return raw;
  const v = String(raw).trim().toLowerCase();
  return HOVER_KEYWORDS.has(v) ? v : null;
}

function normalizeReducedMotionValue(raw) {
  if (raw === undefined || raw === null) return 'no-preference';
  if (typeof raw === 'boolean') return raw ? 'reduce' : 'no-preference';
  if (raw === 'reduce') return 'reduce';
  const v = String(raw).trim().toLowerCase();
  return v === 'reduce' ? 'reduce' : 'no-preference';
}

function parseAspectRatioValue(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase();
  if (!text) return null;
  if (text.includes('/')) {
    const parts = text.split('/');
    if (parts.length !== 2) return null;
    const numText = parts[0].trim();
    const denText = parts[1].trim();
    if (!numText || !denText) return null;
    const num = Number(numText);
    const den = Number(denText);
    if (!Number.isFinite(num) || !Number.isFinite(den) || num < 0 || den <= 0) return null;
    return num / den;
  }
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Normalize resolve options (viewport + env/media duck-types) into the
 * media/safe-area inputs the AST1 header block needs, mirroring the JS
 * `StyleResolver` `normalizeViewport` semantics (viewport fields win over
 * `viewport.env` / `viewport.media` then resolve `options.env` / `media`).
 *
 * @param {{viewport?:object, env?:object, media?:object}} [options]
 * @returns {{width:number, height:number,
 *   safeArea:{top:number,right:number,bottom:number,left:number},
 *   pointer:'fine'|'coarse'|'none', hover:'hover'|'none',
 *   anyPointer:'fine'|'coarse'|'none', anyHover:'hover'|'none',
 *   prefersReducedMotion:'reduce'|'no-preference',
 *   aspectRatio:number|null,
 *   media:{pointer:string,hover:string,anyPointer:string,anyHover:string,
 *     prefersReducedMotion:string,aspectRatio:number}}}
 */
// Bounded memo for normalizeResolverViewport. All callers treat the result
// (and its nested safeArea/media) as read-only, so cached entries are frozen
// and shared. Per-viewport identity entries (WeakMap, no eviction leak) are
// checked first and verified slot-by-slot against raw fields read directly
// off the current sources without allocating any object/array. Fresh viewport
// objects fall back to a bounded value-indexed cache keyed by width/height/
// safe-area + all raw media fields. Hits still re-read width/height (single
// read per slot), safeArea, env/media references and every raw media field
// under the original try/catch guards, so in-place mutations and throwing or
// stateful getters never serve a stale result.
const VIEWPORT_NORM_CACHE_LIMIT = 64;
const VIEWPORT_RAW_FIELDS_PER_SOURCE = 7;
const VIEWPORT_RAW_FIELD_COUNT = 5 * VIEWPORT_RAW_FIELDS_PER_SOURCE;
const REDUCED_MOTION_THREW = Symbol('reducedMotionReadThrew');
const viewportByIdentity = new WeakMap();
const viewportValueCache = [];
const viewportProbePool = [];
let viewportProbeDepth = 0;

const DEFAULT_RESOLVER_VIEWPORT = Object.freeze({
  width: 0,
  height: 0,
  safeArea: Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 }),
  pointer: 'fine',
  hover: 'hover',
  anyPointer: 'fine',
  anyHover: 'hover',
  prefersReducedMotion: 'no-preference',
  aspectRatio: null,
  media: Object.freeze({
    pointer: 'fine',
    hover: 'hover',
    anyPointer: 'fine',
    anyHover: 'hover',
    prefersReducedMotion: 'no-preference',
    aspectRatio: 0,
  }),
});

function compareSource7(prevRaw, base, source) {
  if (!source || typeof source !== 'object') {
    return prevRaw[base] === undefined && prevRaw[base + 1] === undefined
      && prevRaw[base + 2] === undefined && prevRaw[base + 3] === undefined
      && prevRaw[base + 4] === undefined && prevRaw[base + 5] === undefined
      && prevRaw[base + 6] === undefined;
  }
  let v;
  let pv;
  try { v = source.pointer; } catch { v = undefined; }
  pv = prevRaw[base];
  if (v !== pv ? (v === v || pv === pv) : (pv !== null && (typeof pv === 'object' || typeof pv === 'function'))) return false;
  try {
    v = source.pointerCoarse;
    if (v === undefined) v = source['pointer-coarse'];
  } catch { v = undefined; }
  pv = prevRaw[base + 1];
  if (v !== pv ? (v === v || pv === pv) : (pv !== null && (typeof pv === 'object' || typeof pv === 'function'))) return false;
  try { v = source.hover; } catch { v = undefined; }
  pv = prevRaw[base + 2];
  if (v !== pv ? (v === v || pv === pv) : (pv !== null && (typeof pv === 'object' || typeof pv === 'function'))) return false;
  try {
    v = source.anyPointer;
    if (v === undefined) v = source['any-pointer'];
  } catch { v = undefined; }
  pv = prevRaw[base + 3];
  if (v !== pv ? (v === v || pv === pv) : (pv !== null && (typeof pv === 'object' || typeof pv === 'function'))) return false;
  try {
    v = source.anyHover;
    if (v === undefined) v = source['any-hover'];
  } catch { v = undefined; }
  pv = prevRaw[base + 4];
  if (v !== pv ? (v === v || pv === pv) : (pv !== null && (typeof pv === 'object' || typeof pv === 'function'))) return false;
  try {
    v = source.aspectRatio;
    if (v === undefined) v = source['aspect-ratio'];
  } catch { v = undefined; }
  pv = prevRaw[base + 5];
  if (v !== pv ? (v === v || pv === pv) : (pv !== null && (typeof pv === 'object' || typeof pv === 'function'))) return false;
  try {
    v = source.prefersReducedMotion;
    if (v === undefined) v = source['prefers-reduced-motion'];
    if (v === undefined) v = source.reducedMotion;
  } catch { v = REDUCED_MOTION_THREW; }
  pv = prevRaw[base + 6];
  if (v !== pv ? (v === v || pv === pv) : (pv !== null && (typeof pv === 'object' || typeof pv === 'function'))) return false;
  return true;
}

function compareRawFrom(prevRaw, viewport, nestedEnv, nestedMedia, envSource, mediaSource) {
  return compareSource7(prevRaw, 0, viewport)
    && compareSource7(prevRaw, VIEWPORT_RAW_FIELDS_PER_SOURCE, nestedEnv)
    && compareSource7(prevRaw, VIEWPORT_RAW_FIELDS_PER_SOURCE * 2, nestedMedia)
    && compareSource7(prevRaw, VIEWPORT_RAW_FIELDS_PER_SOURCE * 3, envSource)
    && compareSource7(prevRaw, VIEWPORT_RAW_FIELDS_PER_SOURCE * 4, mediaSource);
}

function isCacheableRawField(value) {
  const t = typeof value;
  return value === null || t === 'undefined' || t === 'string' || t === 'boolean' || t === 'number';
}

function fillSource7(raw, base, source) {
  if (!source || typeof source !== 'object') {
    raw[base] = undefined;
    raw[base + 1] = undefined;
    raw[base + 2] = undefined;
    raw[base + 3] = undefined;
    raw[base + 4] = undefined;
    raw[base + 5] = undefined;
    raw[base + 6] = undefined;
    return true;
  }
  let ok = true;
  let v;
  try { v = source.pointer; } catch { v = undefined; }
  raw[base] = v;
  if (!isCacheableRawField(v)) ok = false;
  try {
    v = source.pointerCoarse;
    if (v === undefined) v = source['pointer-coarse'];
  } catch { v = undefined; }
  raw[base + 1] = v;
  if (!isCacheableRawField(v)) ok = false;
  try { v = source.hover; } catch { v = undefined; }
  raw[base + 2] = v;
  if (!isCacheableRawField(v)) ok = false;
  try {
    v = source.anyPointer;
    if (v === undefined) v = source['any-pointer'];
  } catch { v = undefined; }
  raw[base + 3] = v;
  if (!isCacheableRawField(v)) ok = false;
  try {
    v = source.anyHover;
    if (v === undefined) v = source['any-hover'];
  } catch { v = undefined; }
  raw[base + 4] = v;
  if (!isCacheableRawField(v)) ok = false;
  try {
    v = source.aspectRatio;
    if (v === undefined) v = source['aspect-ratio'];
  } catch { v = undefined; }
  raw[base + 5] = v;
  if (!isCacheableRawField(v)) ok = false;
  try {
    v = source.prefersReducedMotion;
    if (v === undefined) v = source['prefers-reduced-motion'];
    if (v === undefined) v = source.reducedMotion;
  } catch { v = REDUCED_MOTION_THREW; }
  raw[base + 6] = v;
  if (!isCacheableRawField(v)) ok = false;
  return ok;
}

function fillRawFields(raw, viewport, nestedEnv, nestedMedia, envSource, mediaSource) {
  let ok = fillSource7(raw, 0, viewport);
  if (!fillSource7(raw, VIEWPORT_RAW_FIELDS_PER_SOURCE, nestedEnv)) ok = false;
  if (!fillSource7(raw, VIEWPORT_RAW_FIELDS_PER_SOURCE * 2, nestedMedia)) ok = false;
  if (!fillSource7(raw, VIEWPORT_RAW_FIELDS_PER_SOURCE * 3, envSource)) ok = false;
  if (!fillSource7(raw, VIEWPORT_RAW_FIELDS_PER_SOURCE * 4, mediaSource)) ok = false;
  return ok;
}

function viewportScalarPrefixMatches(entry, width, height, saTop, saRight, saBottom, saLeft) {
  return Object.is(entry.width, width) && Object.is(entry.height, height)
    && Object.is(entry.saTop, saTop) && Object.is(entry.saRight, saRight)
    && Object.is(entry.saBottom, saBottom) && Object.is(entry.saLeft, saLeft);
}

function findValueCacheEntry(width, height, saTop, saRight, saBottom, saLeft, raw) {
  for (let e = 0; e < viewportValueCache.length; e += 1) {
    const entry = viewportValueCache[e];
    if (Object.is(entry.width, width) && Object.is(entry.height, height)
      && Object.is(entry.saTop, saTop) && Object.is(entry.saRight, saRight)
      && Object.is(entry.saBottom, saBottom) && Object.is(entry.saLeft, saLeft)) {
      const prev = entry.raw;
      let same = true;
      for (let i = 0; i < VIEWPORT_RAW_FIELD_COUNT; i += 1) {
        if (!Object.is(prev[i], raw[i])) {
          same = false;
          break;
        }
      }
      if (same) return entry;
    }
  }
  return null;
}

function addValueCacheEntry(entry) {
  if (viewportValueCache.length >= VIEWPORT_NORM_CACHE_LIMIT) viewportValueCache.length = 0;
  viewportValueCache.push(entry);
}

function firstSnapshotField(raw, fieldOffset) {
  for (let i = 0; i < 5; i += 1) {
    const v = raw[i * VIEWPORT_RAW_FIELDS_PER_SOURCE + fieldOffset];
    if (v !== undefined) return v;
  }
  return undefined;
}

function buildNormalizedViewportFromSnapshot(raw, width, height, saTop, saRight, saBottom, saLeft) {
  let pointer = normalizePointerValue(firstSnapshotField(raw, 0));
  if (pointer === null) {
    const coarse = firstSnapshotField(raw, 1);
    pointer = coarse === true ? 'coarse' : 'fine';
  }
  const hoverRaw = normalizeHoverValue(firstSnapshotField(raw, 2));
  const hover = hoverRaw !== null ? hoverRaw : 'hover';
  const anyPointerRaw = normalizePointerValue(firstSnapshotField(raw, 3));
  const anyHoverRaw = normalizeHoverValue(firstSnapshotField(raw, 4));
  const aspectRaw = parseAspectRatioValue(firstSnapshotField(raw, 5));
  const anyPointer = anyPointerRaw !== null ? anyPointerRaw : pointer;
  const anyHover = anyHoverRaw !== null ? anyHoverRaw : hover;
  let prefersReducedMotion = 'no-preference';
  for (let i = 0; i < 5; i += 1) {
    const rawMotion = raw[i * VIEWPORT_RAW_FIELDS_PER_SOURCE + 6];
    if (rawMotion === REDUCED_MOTION_THREW || rawMotion === undefined) continue;
    prefersReducedMotion = normalizeReducedMotionValue(rawMotion);
    break;
  }
  const aspectRatio = aspectRaw !== null && aspectRaw > 0 ? aspectRaw : (height > 0 ? width / height : null);
  const media = Object.freeze({
    pointer,
    hover,
    anyPointer,
    anyHover,
    prefersReducedMotion,
    aspectRatio: aspectRatio !== null && aspectRatio > 0 ? aspectRatio : 0,
  });
  return Object.freeze({
    width,
    height,
    safeArea: Object.freeze({ top: saTop, right: saRight, bottom: saBottom, left: saLeft }),
    pointer,
    hover,
    anyPointer,
    anyHover,
    prefersReducedMotion,
    aspectRatio,
    media,
  });
}

export function normalizeResolverViewport(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const viewport = opts.viewport;
  if (!viewport || typeof viewport !== 'object') return DEFAULT_RESOLVER_VIEWPORT;
  let width = 0;
  let height = 0;
  try {
    const rw = viewport.width;
    if (typeof rw === 'number') width = Number.isFinite(rw) ? rw : 0;
    else { const n = Number(rw); width = Number.isFinite(n) ? n : 0; }
  } catch { width = 0; }
  try {
    const rh = viewport.height;
    if (typeof rh === 'number') height = Number.isFinite(rh) ? rh : 0;
    else { const n = Number(rh); height = Number.isFinite(n) ? n : 0; }
  } catch { height = 0; }
  const insets = getSafeAreaInsets(viewport);
  const saTop = insets && Number.isFinite(insets.top) ? insets.top : 0;
  const saRight = insets && Number.isFinite(insets.right) ? insets.right : 0;
  const saBottom = insets && Number.isFinite(insets.bottom) ? insets.bottom : 0;
  const saLeft = insets && Number.isFinite(insets.left) ? insets.left : 0;
  let nestedEnv;
  let nestedMedia;
  try {
    nestedEnv = viewport.env;
    nestedMedia = viewport.media;
  } catch {
    nestedEnv = undefined;
    nestedMedia = undefined;
  }
  const envSource = opts.env;
  const mediaSource = opts.media;

  const identityEntry = viewportByIdentity.get(viewport);
  if (identityEntry && viewportScalarPrefixMatches(
    identityEntry, width, height, saTop, saRight, saBottom, saLeft,
  ) && compareRawFrom(identityEntry.raw, viewport, nestedEnv, nestedMedia, envSource, mediaSource)) {
    return identityEntry.result;
  }

  const probeDepth = viewportProbeDepth++;
  let probe = viewportProbePool[probeDepth];
  if (!probe) {
    probe = { raw: new Array(VIEWPORT_RAW_FIELD_COUNT) };
    viewportProbePool[probeDepth] = probe;
  }
  try {
    const raw = probe.raw;
    const cacheable = fillRawFields(raw, viewport, nestedEnv, nestedMedia, envSource, mediaSource);
    if (cacheable) {
      const hit = findValueCacheEntry(
        width, height, saTop, saRight, saBottom, saLeft, raw,
      );
      if (hit !== null) return hit.result;
    }
    const result = buildNormalizedViewportFromSnapshot(raw, width, height, saTop, saRight, saBottom, saLeft);
    const entry = {
      width,
      height,
      saTop,
      saRight,
      saBottom,
      saLeft,
      raw: raw.slice(),
      result,
    };
    if (cacheable) {
      addValueCacheEntry(entry);
      viewportByIdentity.set(viewport, entry);
    } else {
      viewportByIdentity.delete(viewport);
    }
    return result;
  } finally {
    viewportProbeDepth -= 1;
  }
}

// ---------------------------------------------------------------------------
// Node shape helpers
// ---------------------------------------------------------------------------

function nodeKindOf(node) {
  const tagName = node.tagName;
  if (tagName === '#DOCUMENT' || node.nodeType === 9) return KIND_DOCUMENT;
  if (tagName === '#TEXT' || tagName === '#CDATA_SECTION_NODE' || node.nodeType === 3 || node.nodeType === 4) return KIND_TEXT;
  if (tagName === '#COMMENT' || node.nodeType === 8) return KIND_COMMENT;
  return KIND_ELEMENT;
}

function isElementNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 1) return true;
  return typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#';
}

function nodeTextOf(node) {
  const text = node.textContent;
  if (typeof text === 'string') return text;
  const data = node.data;
  if (typeof data === 'string') return data;
  return '';
}

function attributeValueText(value) {
  if (value === false || value === null || value === undefined) return null;
  if (value === true) return '';
  return String(value);
}

function readAttributeEntries(node) {
  const attrs = node.attributes;
  if (!attrs || typeof attrs !== 'object') return [];
  if (typeof attrs.forEach === 'function' && typeof attrs.get === 'function') {
    const out = [];
    attrs.forEach((value, key) => {
      if (value !== null && typeof value === 'object') return;
      if (typeof value === 'function') return;
      const text = attributeValueText(value);
      if (text === null) return;
      out.push([String(key), text]);
    });
    return out;
  }
  const out = [];
  const keys = Object.keys(attrs);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const text = attributeValueText(attrs[key]);
    if (text === null) continue;
    out.push([String(key), text]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Inline style extraction (mirrors resolver collectInlineDeclarations)
// ---------------------------------------------------------------------------

function normalizePropertyName(prop) {
  let p = String(prop).trim();
  if (!p) return '';
  if (p.startsWith('--')) return p;
  p = p.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2').toLowerCase();
  p = p.replace(/^-(webkit|moz|ms|o)-/, '').replace(/^(webkit|moz|ms|o)-/, '');
  return PROPERTY_ALIASES[p] || p;
}

const IMPORTANT_SUFFIX_RE = /^(.*?)\s*!\s*important\s*$/i;

function parseStyleText(text, push) {
  if (typeof text !== 'string') return;
  let depth = 0;
  let quote = null;
  let cur = '';
  const flush = () => {
    const entry = cur.trim();
    cur = '';
    if (!entry) return;
    let idx = -1;
    let d = 0;
    let q = null;
    for (let i = 0; i < entry.length; i += 1) {
      const ch = entry[i];
      if (q) {
        if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        q = ch;
        continue;
      }
      if (ch === '(') d += 1;
      else if (ch === ')') d = Math.max(0, d - 1);
      else if (ch === ':' && d === 0) {
        idx = i;
        break;
      }
    }
    if (idx <= 0) return;
    push(entry.slice(0, idx).trim(), entry.slice(idx + 1).trim());
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (ch === ';' && depth === 0) {
      flush();
      continue;
    }
    cur += ch;
  }
  flush();
}

const PROPERTY_NAME_CACHE_LIMIT = 2048;
const propertyNameCache = new Map();

function normalizePropertyNameCached(prop) {
  if (typeof prop !== 'string') return normalizePropertyName(prop);
  const hit = propertyNameCache.get(prop);
  if (hit !== undefined) return hit;
  const out = normalizePropertyName(prop);
  if (typeof out !== 'string') return out;
  if (propertyNameCache.size >= PROPERTY_NAME_CACHE_LIMIT) propertyNameCache.clear();
  propertyNameCache.set(prop, out);
  return out;
}

function writeUtf16BytesRaw(buffer, offset, text) {
  const units = text.length;
  for (let i = 0; i < units; i += 1) {
    const unit = text.charCodeAt(i);
    buffer[offset + i * 2] = unit & 0xff;
    buffer[offset + i * 2 + 1] = (unit >>> 8) & 0xff;
  }
  return offset + units * 2;
}

// Encodes `count(u32) + [(name: u32+UTF16LE, value: u32+UTF16LE, important: u8)]`
// into an exact-size Uint8Array. Cached segments are immutable by convention:
// they are only ever copied into the tree writer with `set`, never mutated.
// Mirrors the baseline `writeString` coercion (`typeof v === 'string' ? v : String(v)`).
// Kept verbatim with `normalizePropertyName`'s `PROPERTY_ALIASES[p] || p` lookup so
// prototype-chain hits such as `__proto__` / `constructor` stringify to the exact
// same bytes as the uncached baseline instead of being altered or dropped.
function asWriteString(value) {
  return typeof value === 'string' ? value : String(value);
}

function encodeInlineDeclarationSegment(decls) {
  const count = decls.length;
  let byteLength = 4;
  for (let d = 0; d < count; d += 1) {
    byteLength += 9 + asWriteString(decls[d][0]).length * 2 + asWriteString(decls[d][1]).length * 2;
  }
  const bytes = new Uint8Array(byteLength);
  bytes[0] = count & 0xff;
  bytes[1] = (count >>> 8) & 0xff;
  bytes[2] = (count >>> 16) & 0xff;
  bytes[3] = (count >>> 24) & 0xff;
  let o = 4;
  for (let d = 0; d < count; d += 1) {
    const name = asWriteString(decls[d][0]);
    const value = asWriteString(decls[d][1]);
    const nameUnits = name.length;
    bytes[o] = nameUnits & 0xff;
    bytes[o + 1] = (nameUnits >>> 8) & 0xff;
    bytes[o + 2] = (nameUnits >>> 16) & 0xff;
    bytes[o + 3] = (nameUnits >>> 24) & 0xff;
    o = writeUtf16BytesRaw(bytes, o + 4, name);
    const valueUnits = value.length;
    bytes[o] = valueUnits & 0xff;
    bytes[o + 1] = (valueUnits >>> 8) & 0xff;
    bytes[o + 2] = (valueUnits >>> 16) & 0xff;
    bytes[o + 3] = (valueUnits >>> 24) & 0xff;
    o = writeUtf16BytesRaw(bytes, o + 4, value);
    bytes[o] = decls[d][2] ? 1 : 0;
    o += 1;
  }
  return bytes;
}

function pushNormalizedDecl(out, prop, value, important) {
  const rawName = normalizePropertyNameCached(prop);
  if (!rawName) return;
  let text = value === null || value === undefined ? '' : String(value).trim();
  let imp = important === true || important === 'important';
  const m = IMPORTANT_SUFFIX_RE.exec(text);
  if (m) {
    text = m[1].trim();
    imp = true;
  }
  if (!text) return;
  out.push([asWriteString(rawName), asWriteString(text), imp]);
}

function parseStyleTextInto(text, out) {
  parseStyleText(text, (p, v) => {
    pushNormalizedDecl(out, p, v, undefined);
  });
}

const PARSED_STYLE_TEXT_CACHE_LIMIT = 512;
const parsedStyleTextCache = new Map();

function parsedStyleTextDecls(text) {
  const hit = parsedStyleTextCache.get(text);
  if (hit !== undefined) return hit;
  const out = [];
  parseStyleTextInto(text, out);
  for (let i = 0; i < out.length; i += 1) out[i] = Object.freeze(out[i]);
  const frozen = Object.freeze(out);
  if (parsedStyleTextCache.size >= PARSED_STYLE_TEXT_CACHE_LIMIT) parsedStyleTextCache.clear();
  parsedStyleTextCache.set(text, frozen);
  return frozen;
}

function collectInlineDeclarationsUncached(style) {
  if (!style) return [];
  const out = [];
  if (typeof style === 'string') {
    const parsed = parsedStyleTextDecls(style);
    for (let i = 0; i < parsed.length; i += 1) out.push(parsed[i]);
    return out;
  }
  if (typeof style !== 'object' || Array.isArray(style)) return out;
  let cssText = null;
  try {
    cssText = style.cssText;
  } catch {
    cssText = null;
  }
  if (typeof cssText === 'string' && cssText) {
    const parsed = parsedStyleTextDecls(cssText);
    for (let i = 0; i < parsed.length; i += 1) out.push(parsed[i]);
  }
  for (const key of Object.keys(style)) {
    if (key === 'cssText' || key === 'length') continue;
    const val = style[key];
    if (val === null || val === undefined || typeof val === 'function') continue;
    if (typeof val === 'object') {
      if (val.value !== undefined && val.value !== null) pushNormalizedDecl(out, key, val.value, val.important === true);
      continue;
    }
    pushNormalizedDecl(out, key, val, false);
  }
  return out;
}

const INLINE_SEGMENT_CACHE_LIMIT = 512;
const INLINE_SEGMENT_MAX_BYTES = 65536;
const inlineCssTextSegmentCache = new Map();
const inlineObjectSegmentCache = new WeakMap();
const EMPTY_INLINE_SEGMENT = encodeInlineDeclarationSegment([]);

function inlineSegmentCacheSet(map, key, segment) {
  if (segment.length > INLINE_SEGMENT_MAX_BYTES) return;
  if (map.size >= INLINE_SEGMENT_CACHE_LIMIT) map.clear();
  map.set(key, segment);
}

function inlineTextSegment(text) {
  let segment = inlineCssTextSegmentCache.get(text);
  if (segment !== undefined) return segment;
  segment = encodeInlineDeclarationSegment(parsedStyleTextDecls(text));
  inlineSegmentCacheSet(inlineCssTextSegmentCache, text, segment);
  return segment;
}

const VSTYLE_PROTO = VStyleDeclaration.prototype;
const VSTYLE_GP_REF = VStyleDeclaration.prototype.getPropertyValue;
const VSTYLE_ITEM_REF = VStyleDeclaration.prototype.item;
const VSTYLE_SYNTH_REF = VStyleDeclaration.prototype._synthesizeShorthand;
const VSTYLE_CSS_GET_REF = Object.getOwnPropertyDescriptor(VSTYLE_PROTO, 'cssText').get;

// Exact mirror of `canonicalStyleName` in `air-vnode/style.mjs` used only at
// cache-miss admission time. Fast-path hits only verify string equality with
// the admitted triples, so non-canonical entry names simply bypass the memo.
function canonicalVStyleNameForAdmission(raw) {
  const s = String(raw).trim();
  if (s.length === 0 || s.startsWith('--')) return s;
  const lower = s.toLowerCase();
  if (lower === 'cssfloat' || lower === 'css-float') return 'float';
  if (s.includes('-')) return toCamelStyleProp(lower);
  if (/^(?:webkit|moz|ms|o)[A-Z]/.test(s)) return s[0].toUpperCase() + s.slice(1);
  if (/^(?:[A-Z]+|[A-Z][a-z]+)$/.test(s)) return lower;
  return toCamelStyleProp(s);
}

function vStylePrototypeIntact() {
  return VSTYLE_PROTO.getPropertyValue === VSTYLE_GP_REF
    && VSTYLE_PROTO.item === VSTYLE_ITEM_REF
    && VSTYLE_PROTO._synthesizeShorthand === VSTYLE_SYNTH_REF
    && Object.getOwnPropertyDescriptor(VSTYLE_PROTO, 'cssText').get === VSTYLE_CSS_GET_REF;
}

// Admission gate (cache miss only): VStyleDeclaration identity, intact
// prototype, clean `[camelName, value, priority]` triples whose names are
// already canonical (so the Proxy `get` and `getOwnPropertyDescriptor` traps
// resolve them via `findEntryIndex` on `_entries` alone, never consulting
// target expandos, prototype fallbacks or shorthand synthesis).
function admitVStyleTriples(entries, keys) {
  if (!Array.isArray(entries)) return null;
  const triples = new Array(entries.length * 3);
  const names = new Set();
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (!Array.isArray(e) || e.length < 3) return null;
    if (typeof e[0] !== 'string' || typeof e[1] !== 'string' || typeof e[2] !== 'string') return null;
    if (canonicalVStyleNameForAdmission(e[0]) !== e[0]) return null;
    names.add(e[0]);
    triples[i * 3] = e[0];
    triples[i * 3 + 1] = e[1];
    triples[i * 3 + 2] = e[2];
  }
  for (let k = 0; k < keys.length; k += 1) {
    if (!names.has(keys[k])) return null;
  }
  return triples;
}

function matchVStyleEntry(entry, style, entries, adapterNow, currentKeys) {
  const adapter = entry.adapter;
  if (adapterNow !== adapter || !adapter || adapter.isDisposed || adapter.serializeEntries !== entry.serializeFn) {
    return false;
  }
  if (Object.getPrototypeOf(style) !== VSTYLE_PROTO || !vStylePrototypeIntact()) return false;
  const prevKeys = entry.keys;
  if (currentKeys.length !== prevKeys.length) return false;
  for (let i = 0; i < currentKeys.length; i += 1) {
    if (currentKeys[i] !== prevKeys[i]) return false;
  }
  if (!Array.isArray(entries) || entries.length * 3 !== entry.triples.length) return false;
  const prev = entry.triples;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (!Array.isArray(e)) return false;
    const j = i * 3;
    if (e[0] !== prev[j] || e[1] !== prev[j + 1] || e[2] !== prev[j + 2]) return false;
  }
  return true;
}

function collectInlineSegment(node) {
  if (!node) return EMPTY_INLINE_SEGMENT;
  const style = node.style;
  if (!style) return EMPTY_INLINE_SEGMENT;
  if (typeof style === 'string') return inlineTextSegment(style);
  if (typeof style !== 'object' || Array.isArray(style)) return EMPTY_INLINE_SEGMENT;

  if (Object.getPrototypeOf(style) === VSTYLE_PROTO) {
    try {
      const entries = style._entries;
      if (Array.isArray(entries) && vStylePrototypeIntact()) {
        const cached = inlineObjectSegmentCache.get(style);
        if (cached !== undefined) {
          // Warm-hit fast path: `Reflect.ownKeys` runs only the Proxy `ownKeys`
          // trap, skipping the per-key `getOwnPropertyDescriptor` traps that
          // `Object.keys` fires (canonical name + entry scan per key). For
          // admitted canonical entries the trap returns exactly the cached
          // key list in the same order; any mismatch (entry or key-shape
          // change) falls through to the full `Object.keys` admission below.
          let hit = false;
          try {
            hit = matchVStyleEntry(cached, style, entries, resolveInlineCoreAdapter(), Reflect.ownKeys(style));
          } catch {
            hit = false;
          }
          if (hit) return cached.segment;
        }
        let keysNow;
        try { keysNow = Object.keys(style); } catch { keysNow = null; }
        if (keysNow !== null) {
          const triples = admitVStyleTriples(entries, keysNow);
          if (triples !== null) {
            let adapterNow = null;
            try { adapterNow = resolveInlineCoreAdapter(); } catch { adapterNow = null; }
            if (adapterNow && !adapterNow.isDisposed && typeof adapterNow.serializeEntries === 'function') {
              const decls = collectInlineDeclarationsUncached(style);
              const segment = decls.length === 0 ? EMPTY_INLINE_SEGMENT : encodeInlineDeclarationSegment(decls);
              if (segment.length <= INLINE_SEGMENT_MAX_BYTES) {
                inlineObjectSegmentCache.set(style, {
                  adapter: adapterNow,
                  serializeFn: adapterNow.serializeEntries,
                  keys: keysNow,
                  triples,
                  segment,
                });
              }
              return segment;
            }
          }
        }
      }
    } catch {
      // Fall through to the verbatim uncached collector.
    }
  }

  const decls = collectInlineDeclarationsUncached(style);
  if (decls.length === 0) return EMPTY_INLINE_SEGMENT;
  return encodeInlineDeclarationSegment(decls);
}

// ---------------------------------------------------------------------------
// Pseudo-state sources
// ---------------------------------------------------------------------------

function isGlobalPseudoShape(value) {
  if (typeof value === 'string') return true;
  if (value instanceof Set || Array.isArray(value)) return true;
  if (value !== null && typeof value === 'object'
    && !(value instanceof Map) && !(typeof WeakMap !== 'undefined' && value instanceof WeakMap)) {
    const keys = Object.keys(value);
    return keys.every((k) => typeof value[k] === 'boolean');
  }
  return false;
}

function pseudoBitsFromNames(names, strict, label) {
  let bits = 0;
  for (const token of names) {
    if (typeof token !== 'string') {
      if (strict) throw treeError(`encodeTree: ${label} entries must be strings, got ${String(token)}`);
      continue;
    }
    const name = token.trim().toLowerCase();
    const bit = STYLE_KERNEL_PSEUDO_BITS[name];
    if (!bit) {
      if (strict) throw treeError(`encodeTree: unknown pseudo state ${JSON.stringify(token)}`);
      continue;
    }
    bits |= bit;
  }
  return bits;
}

function globalPseudoBitsOf(raw, label) {
  if (raw === undefined || raw === null) return 0;
  if (raw instanceof Set || Array.isArray(raw)) {
    let bits = 0;
    for (const token of raw) {
      if (typeof token !== 'string') {
        throw treeError(`encodeTree: ${label} entries must be strings, got ${String(token)}`);
      }
      const bit = STYLE_KERNEL_PSEUDO_BITS[token.trim().toLowerCase()];
      if (!bit) throw treeError(`encodeTree: unknown pseudo state ${JSON.stringify(token)}`);
      bits |= bit;
    }
    return bits;
  }
  if (typeof raw === 'string') {
    const bit = STYLE_KERNEL_PSEUDO_BITS[raw.trim().toLowerCase()];
    if (!bit) throw treeError(`encodeTree: unknown pseudo state ${JSON.stringify(raw)}`);
    return bit;
  }
  if (typeof raw === 'object') {
    const keys = Object.keys(raw);
    for (let i = 0; i < keys.length; i += 1) {
      if (typeof raw[keys[i]] !== 'boolean') {
        throw treeError(`encodeTree: ${label} object must map state names to booleans`);
      }
    }
    let bits = 0;
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (!raw[k]) continue;
      const bit = STYLE_KERNEL_PSEUDO_BITS[k.trim().toLowerCase()];
      if (!bit) throw treeError(`encodeTree: unknown pseudo state ${JSON.stringify(k)}`);
      bits |= bit;
    }
    return bits;
  }
  throw treeError(`encodeTree: ${label} must be an array, Set, string, or boolean object`);
}

function pseudoBitsOfToken(token, bits) {
  if (typeof token !== 'string') return bits;
  const bit = STYLE_KERNEL_PSEUDO_BITS[token.trim().toLowerCase()];
  return bit ? (bits | bit) : bits;
}

// Non-strict bit computation equivalent to
// `pseudoBitsFromNames(defaultNodePseudoNames(node), false, 'pseudoStates')`
// without allocating the wrapper array for string states, and returning 0
// directly when the node has no pseudo store (the common case).
function defaultNodePseudoBits(node) {
  if (node.__pseudoStates) {
    const states = node.__pseudoStates;
    if (states instanceof Set || Array.isArray(states)) {
      let bits = 0;
      for (const token of states) bits = pseudoBitsOfToken(token, bits);
      return bits;
    }
    if (typeof states === 'string') return pseudoBitsOfToken(states, 0);
    return 0;
  }
  if (node._pseudo instanceof Set) {
    let bits = 0;
    for (const token of node._pseudo) bits = pseudoBitsOfToken(token, bits);
    return bits;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Media-context block encoding (mirrors test harness tree-encode.mjs)
// ---------------------------------------------------------------------------

function mediaPointerCode(raw, label) {
  if (raw === undefined || raw === null) return MEDIA_POINTER_CODES.unset;
  if (typeof raw !== 'string') {
    throw treeError(`encodeTree: media.${label} must be fine/coarse/none, got ${String(raw)}`);
  }
  const v = raw.trim().toLowerCase();
  if (v === 'fine' || v === 'coarse' || v === 'none') return MEDIA_POINTER_CODES[v];
  throw treeError(`encodeTree: media.${label} must be fine/coarse/none, got ${String(raw)}`);
}

function mediaHoverCode(raw, label) {
  if (raw === undefined || raw === null) return MEDIA_HOVER_CODES.unset;
  if (typeof raw === 'boolean') return raw ? MEDIA_HOVER_CODES.hover : MEDIA_HOVER_CODES.none;
  if (typeof raw !== 'string') {
    throw treeError(`encodeTree: media.${label} must be hover/none, got ${String(raw)}`);
  }
  const v = raw.trim().toLowerCase();
  if (v === 'hover' || v === 'none') return MEDIA_HOVER_CODES[v];
  throw treeError(`encodeTree: media.${label} must be hover/none, got ${String(raw)}`);
}

function mediaReducedMotionCode(raw) {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  if (typeof raw !== 'string') {
    throw treeError(`encodeTree: media.prefersReducedMotion must be reduce/no-preference, got ${String(raw)}`);
  }
  const v = raw.trim().toLowerCase();
  if (v === 'reduce') return 1;
  if (v === 'no-preference') return 0;
  throw treeError(`encodeTree: media.prefersReducedMotion must be reduce/no-preference, got ${String(raw)}`);
}

function parseAspectRatioInput(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) {
      throw treeError(`encodeTree: media.aspectRatio must be a finite non-negative number, got ${String(raw)}`);
    }
    return raw;
  }
  if (typeof raw !== 'string') {
    throw treeError(`encodeTree: media.aspectRatio must be a number or ratio string, got ${String(raw)}`);
  }
  const text = raw.trim().toLowerCase();
  if (!text) throw treeError('encodeTree: media.aspectRatio must not be empty');
  if (text.includes('/')) {
    const parts = text.split('/');
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
      throw treeError(`encodeTree: media.aspectRatio invalid ratio ${String(raw)}`);
    }
    const num = Number(parts[0].trim());
    const den = Number(parts[1].trim());
    if (!Number.isFinite(num) || !Number.isFinite(den) || num < 0 || den <= 0) {
      throw treeError(`encodeTree: media.aspectRatio invalid ratio ${String(raw)}`);
    }
    return num / den;
  }
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) {
    throw treeError(`encodeTree: media.aspectRatio invalid number ${String(raw)}`);
  }
  return n;
}

function mediaFieldOf(media, keys) {
  if (!media || typeof media !== 'object') return undefined;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(media, key) && media[key] !== undefined) {
      return media[key];
    }
  }
  return undefined;
}

function encodeMediaContext(media) {
  const raw = media && typeof media === 'object' ? media : {};
  let pointerCode;
  const pointerRaw = mediaFieldOf(raw, ['pointer']);
  if (pointerRaw === undefined) {
    const coarse = mediaFieldOf(raw, ['pointerCoarse', 'pointer-coarse']);
    if (coarse === true) pointerCode = MEDIA_POINTER_CODES.coarse;
    else if (coarse === false) pointerCode = MEDIA_POINTER_CODES.fine;
    else if (coarse === undefined) pointerCode = MEDIA_POINTER_CODES.unset;
    else throw treeError(`encodeTree: media.pointerCoarse must be boolean, got ${String(coarse)}`);
  } else {
    pointerCode = mediaPointerCode(pointerRaw, 'pointer');
  }
  const hoverCode = mediaHoverCode(mediaFieldOf(raw, ['hover']), 'hover');
  const anyPointerCode = mediaPointerCode(mediaFieldOf(raw, ['anyPointer', 'any-pointer']), 'anyPointer');
  const anyHoverCode = mediaHoverCode(mediaFieldOf(raw, ['anyHover', 'any-hover']), 'anyHover');
  const reducedRaw = mediaFieldOf(raw, [
    'prefersReducedMotion',
    'prefers-reduced-motion',
    'reducedMotion',
    'reduced-motion',
    'preferReducedMotion',
    'prefer-reduced-motion',
  ]);
  const reducedCode = mediaReducedMotionCode(reducedRaw);
  const aspectRaw = mediaFieldOf(raw, ['aspectRatio', 'aspect-ratio']);
  const aspectRatio = aspectRaw === undefined ? 0 : parseAspectRatioInput(aspectRaw);
  return {
    pointer: pointerCode,
    hover: hoverCode,
    anyPointer: anyPointerCode,
    anyHover: anyHoverCode,
    reducedMotion: reducedCode,
    aspectRatio,
  };
}

// ---------------------------------------------------------------------------
// Tree collection (shared by the encoder and the facade row mapping)
// ---------------------------------------------------------------------------

/**
 * Collect the AST1 node entries (pre-order, matching encodeTreeV2's byte
 * layout) plus the appended pseudo-element node entries.
 *
 * @param {object} root
 * @param {{pseudoElements?:string[]}} [options]
 * @returns {{entries:Array<{node,parentIndex:number,index:number,kind:number,isElement:boolean}>,
 *   pseudoEntries:Array<{node,originIndex:number,pseudo:string,normalizedPseudo:string,index:number}>}}
 */
export function collectTreeEntries(root, options = {}) {
  if (!root || typeof root !== 'object') {
    throw treeError('root must be an object node');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const globalPseudos = Array.isArray(opts.pseudoElements) && opts.pseudoElements.length > 0
    ? opts.pseudoElements
    : null;
  if (globalPseudos !== null) {
    for (const pseudo of globalPseudos) {
      if (typeof pseudo !== 'string' || pseudo.trim() === '') {
        throw treeError('pseudoElements entries must be non-empty strings');
      }
    }
  }
  const entries = [];
  const visit = (node, parentIndex) => {
    if (!node || typeof node !== 'object') {
      throw treeError('tree nodes must be objects', { parentIndex });
    }
    const index = entries.length;
    const kind = nodeKindOf(node);
    const element = kind === KIND_ELEMENT && isElementNode(node);
    entries.push({ node, parentIndex, index, kind, isElement: element });
    const children = node.childNodes || [];
    for (const child of children) visit(child, index);
  };
  visit(root, -1);
  const pseudoEntries = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry.isElement) continue;
    const node = entry.node;
    let pseudos = null;
    if (Array.isArray(node.__pseudoElements)) {
      pseudos = node.__pseudoElements;
      for (const pseudo of pseudos) {
        if (typeof pseudo !== 'string' || pseudo.trim() === '') {
          throw treeError('encodeTree: __pseudoElements entries must be non-empty strings');
        }
      }
    } else if (globalPseudos !== null) {
      pseudos = globalPseudos;
    }
    if (pseudos === null) continue;
    for (const pseudo of pseudos) {
      const index = entries.length + pseudoEntries.length;
      pseudoEntries.push({
        node,
        originIndex: i,
        pseudo,
        normalizedPseudo: normalizePseudoName(pseudo),
        index,
      });
    }
  }
  return { entries, pseudoEntries };
}

function normalizePseudoName(pseudo) {
  let s = String(pseudo).trim();
  if (!s) return null;
  if (s.startsWith('::')) s = s.slice(2);
  else if (s.startsWith(':')) s = s.slice(1);
  const m = /^([A-Za-z_-][A-Za-z0-9_-]*)(?:\(([\s\S]*)\))?$/.exec(s);
  if (!m) return null;
  if (m[2] !== undefined && m[2].trim() === '') return null;
  const args = m[2] !== undefined ? `(${m[2].trim()})` : '';
  return `::${m[1].toLowerCase()}${args}`;
}

/** Number of AST1 nodes (normal + pseudo) encoded for `root`. */
export function treeNodeCount(root, options = {}) {
  const { entries, pseudoEntries } = collectTreeEntries(root, options);
  return entries.length + pseudoEntries.length;
}

// ---------------------------------------------------------------------------
// Encoder
// ---------------------------------------------------------------------------

/**
 * Encode a resolver virtual tree into AST1 bytes (header v2 blocks + nodes).
 *
 * @param {object} root
 * @param {object} [options]
 * @param {{width?:number,height?:number}} [options.viewport]
 * @param {number} [options.defaultFontSize]
 * @param {boolean} [options.uaDefaults]
 * @param {0|1|2|3} [options.schemaRev]
 * @param {{top?:number,right?:number,bottom?:number,left?:number}|number[]} [options.safeAreaInsets]
 * @param {object} [options.media] media-context input (M248 grammar)
 * @param {*} [options.pseudoStates] global or per-node pseudo-state source
 * @param {*} [options.globalPseudoStates] alias for a global pseudo-state source
 * @param {*} [options.nodePseudoStates] per-node pseudo-state source
 * @param {string[]} [options.pseudoElements] rule-derived pseudo-element names
 * @returns {Uint8Array}
 */
export function encodeTreeV2(root, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const viewport = opts.viewport || { width: 0, height: 0 };
  const defaultFontSize = opts.defaultFontSize === undefined ? 16 : opts.defaultFontSize;
  const schemaRev = opts.schemaRev === undefined ? 0 : opts.schemaRev;
  if (schemaRev !== 0 && schemaRev !== 1 && schemaRev !== 2 && schemaRev !== 3) {
    throw treeError('schemaRev must be 0, 1, 2 or 3', { schemaRev: opts.schemaRev });
  }
  let safeArea = null;
  if (opts.safeAreaInsets !== undefined && opts.safeAreaInsets !== null) {
    const raw = opts.safeAreaInsets;
    const readInset = (key, index) => {
      const value = Array.isArray(raw) ? raw[index] : raw[key];
      if (value === undefined) return 0;
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) {
        throw treeError(`safeAreaInsets.${key} must be finite`, { key, value });
      }
      return numeric > 0 ? numeric : 0;
    };
    safeArea = [readInset('top', 0), readInset('right', 1), readInset('bottom', 2), readInset('left', 3)];
  }
  const hasMediaOption = opts.media !== undefined && opts.media !== null;
  const pseudoRaw = opts.pseudoStates !== undefined ? opts.pseudoStates : opts.globalPseudoStates;
  let globalPseudoRaw = null;
  let nodePseudoSource = null;
  if (pseudoRaw !== undefined && pseudoRaw !== null) {
    if (isGlobalPseudoShape(pseudoRaw)) globalPseudoRaw = pseudoRaw;
    else nodePseudoSource = pseudoRaw;
  }
  if (opts.nodePseudoStates !== undefined && opts.nodePseudoStates !== null) {
    nodePseudoSource = opts.nodePseudoStates;
  }
  const hasGlobalPseudoOption = globalPseudoRaw !== null;
  // An explicit pseudoStates source replaces the per-node default store
  // (`__pseudoStates` / `_pseudo`) exactly like the JS resolver's
  // `_prepareContext`: a global source applies to every node, a node-aware
  // source is queried per node, and `_pseudo` is never OR-ed on top.
  const hasExplicitPseudoSource = hasGlobalPseudoOption || nodePseudoSource !== null;
  let mediaBlock = null;
  if (hasMediaOption || hasGlobalPseudoOption) {
    if (hasMediaOption && (typeof opts.media !== 'object' || Array.isArray(opts.media))) {
      throw treeError('encodeTree: media must be a plain object');
    }
    const encoded = encodeMediaContext(opts.media);
    const pseudoBits = hasGlobalPseudoOption
      ? globalPseudoBitsOf(globalPseudoRaw, opts.pseudoStates !== undefined ? 'pseudoStates' : 'globalPseudoStates')
      : 0;
    mediaBlock = {
      pointer: encoded.pointer,
      hover: encoded.hover,
      anyPointer: encoded.anyPointer,
      anyHover: encoded.anyHover,
      reducedMotion: encoded.reducedMotion,
      pseudoBits,
      aspectRatio: encoded.aspectRatio,
    };
  }
  const flags = (opts.uaDefaults === false ? 0 : TREE_FLAG_UA_DEFAULTS)
    | (schemaRev === 3
      ? TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 | TREE_FLAG_SCHEMA_REV3
      : (schemaRev === 2
        ? TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2
        : (schemaRev === 1 ? TREE_FLAG_SCHEMA_REV1 : 0)))
    | (safeArea !== null ? TREE_FLAG_SAFE_AREA_INSETS : 0)
    | (mediaBlock !== null ? TREE_FLAG_MEDIA_CONTEXT : 0);
  const { entries, pseudoEntries } = collectTreeEntries(root, opts);
  const writer = acquireTreeWriter(64 + (entries.length + pseudoEntries.length) * 64);
  try {
    writer.ascii(TREE_MAGIC);
    writer.u32(TREE_VERSION);
    writer.u32(entries.length + pseudoEntries.length);
    writer.f64(viewport.width || 0);
    writer.f64(viewport.height || 0);
    writer.f64(defaultFontSize);
    writer.u32(flags);
    if (safeArea !== null) {
      for (const inset of safeArea) writer.f64(inset);
    }
    if (mediaBlock !== null) {
      writer.u32(mediaBlock.pointer);
      writer.u32(mediaBlock.hover);
      writer.u32(mediaBlock.anyPointer);
      writer.u32(mediaBlock.anyHover);
      writer.u32(mediaBlock.reducedMotion);
      writer.u32(mediaBlock.pseudoBits);
      writer.f64(mediaBlock.aspectRatio);
    }
    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
      const entry = entries[entryIndex];
      const node = entry.node;
      const kind = entry.kind;
      const isElement = entry.isElement;
      writer.i32(entry.parentIndex);
      writer.u8(kind);
      let nodeFlags = 0;
      if (isElement) {
        if (node.disabled === true) nodeFlags |= 1;
        if (node.checked === true) nodeFlags |= 2;
      }
      const text = nodeTextOf(node);
      const childNodes = node.childNodes;
      const hasChildren = Array.isArray(childNodes) && childNodes.length > 0;
      if (kind === KIND_TEXT) {
        if (text.length > 0) nodeFlags |= 4;
      } else if (!hasChildren && text.length > 0) {
        nodeFlags |= 4;
      }
      writer.u32(nodeFlags);
      let pseudoBits = 0;
      if (nodePseudoSource !== null) {
        pseudoBits = pseudoBitsFromNames(resolvePseudoStates(nodePseudoSource, node), false, 'nodePseudoStates');
      } else if (isElement && !hasExplicitPseudoSource) {
        // Default per-node source: test-harness `__pseudoStates` fixtures or the
        // production VirtualDocument `_pseudo` Set. An explicit pseudoStates
        // source replaces the node-level store, matching the JS resolver.
        pseudoBits = defaultNodePseudoBits(node);
      }
      writer.u32(pseudoBits);
      const tagName = node.tagName;
      const nodeId = node.id;
      const className = node.className;
      writeString(writer, typeof tagName === 'string' ? tagName : '');
      writeString(writer, typeof nodeId === 'string' ? nodeId : '');
      writeString(writer, typeof className === 'string' ? className : '');
      const attrEntries = readAttributeEntries(node);
      writer.u32(attrEntries.length);
      for (let a = 0; a < attrEntries.length; a += 1) {
        const attrEntry = attrEntries[a];
        writeString(writer, attrEntry[0]);
        writeString(writer, attrEntry[1]);
      }
      const inlineSegment = collectInlineSegment(node);
      writer.ensure(inlineSegment.length);
      writer.buffer.set(inlineSegment, writer.length);
      writer.length += inlineSegment.length;
    }
    for (let pseudoIndex = 0; pseudoIndex < pseudoEntries.length; pseudoIndex += 1) {
      const pseudo = pseudoEntries[pseudoIndex];
      writer.i32(pseudo.originIndex);
      writer.u8(KIND_PSEUDO);
      writer.u32(0);
      writer.u32(0);
      writeString(writer, '');
      writeString(writer, '');
      writeString(writer, '');
      writer.u32(0);
      writer.u32(0);
      writeString(writer, pseudo.pseudo);
    }
    return writer.toUint8Array();
  } finally {
    releaseTreeWriter(writer);
  }
}
