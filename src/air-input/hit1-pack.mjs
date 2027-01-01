/**
 * Production HIT1 packer: walks a live virtual document tree, reads layout
 * rects (clipRect), computed style (StyleRecord v2 128-word rows or plain
 * style objects) and transform inputs
 * (layout/node/extras localMatrix + transform + transform-origin, style
 * transforms, side tables), and emits the HIT1 u32-word blob consumed by the
 * unified core `air_hit_*` namespace (`crates/audit-hit-kernel`, core ABI v2).
 *
 * This module is the production counterpart of the M201 parity harness
 * (`test/air-hit-kernel/pack.mjs`). The legacy JS hit-test oracle module was
 * retired; the kernel is the production authority.
 *
 * Packing contract:
 * - Tree: roots follow the canonical document root rules (element doc,
 *   `doc.childNodes` array, `documentElement`, `body`); node types 1 element,
 *   3 text, 8 comment, 9/11 document/fragment (children traversed with the
 *   unchanged context); any other node type is ignored. Children are
 *   snapshotted from `node.childNodes` arrays; the ancestor path is
 *   cycle-guarded, depth-capped at 256 and budgeted at 1,000,000 visits.
 *   Shared nodes (same object under several parents) are emitted once per
 *   visit so each context evaluates independently, matching the oracle.
 * - Style: a live node's `styleRecordV2` (128-word StyleRecord v2 rev0..rev3;
 *   rev2/rev3 rows are downcast on a private copy to rev1 with words 126..127
 *   zeroed because the hit kernel decodes rev0/rev1 only) is authoritative
 *   when present; otherwise the style provider result is
 *   used. Plain style objects are mapped into a valid rev0 StyleRecord v2 hit
 *   row (display / position / overflow / z-index / opacity / visibility /
 *   pointer-events / border-radius / transform-ref). Computed visibility and
 *   pointer-events are baked into mapped rows (plain objects inherit through
 *   the ancestor context exactly like the oracle tri-state). Retired 80-word
 *   StyleRecord v1 rows are never read through the v1 slot table (S6-5d):
 *   such a typed row fails closed to CSS initial values (visible, auto
 *   pointer-events, block display, no overflow clip, no z-index, no transform)
 *   with visibility/pointer-events inherited through the ancestor context.
 * - Boxes: normalized with `normalizeLayoutBox` (multi-rect up to 64 boxes,
 *   first clipped box adopted as the node clip), packed as f32.
 * - Transforms: layout/node/extras localMatrix become scene-graph chain rows
 *   (ORIGIN_PRESENT clear, composesChildren); layout/node/extras/style
 *   per-node transforms become ORIGIN_PRESENT rows with token-encoded origin
 *   (units 0 unset, 1 px, 2 percent, 3 center, 4 start, 5 end; invalid
 *   tokens resolve to center like the oracle). Percent translation is folded
 *   against the primary box at pack time. Baked shifts are not emitted: the
 *   live layout boxes handed to hit testing are already in the pre-transform
 *   coordinate space (air-web-boot un-shifts resolvedTransform before the
 *   bridge sees the rect).
 * - Fail-closed: over-limit scenes throw `Hit1PackError` with a stable code
 *   instead of emitting a blob the kernel would reject. Geometry that does
 *   not survive f32 (non-finite / overflow) drops the affected box rather
 *   than poisoning the whole scene.
 *
 * Pure JS leaf for browser and WeChat mini-game bundles: no `node:` imports,
 * no host globals, no dynamic code generation, LF endings.
 */

import {
  DISPLAY, OVERFLOW, POINTER_EVENTS, VISIBILITY,
} from '../air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_REV1_WORD,
} from '../air-contracts/style-record-v2.mjs';
import {
  cornerRadiusPair, expandBorderRadiusValues,
} from '../air-contracts/border-radius-geom.mjs';
import { normalizeLayoutBox } from './geometry.mjs';
import {
  normalizeTransformMatrix, readStyleTransform,
} from './transform.mjs';

export const HIT1_MAGIC = 0x31544948;
export const HIT1_VERSION = 1;
export const HIT1_HEADER_WORDS = 16;
export const HIT1_NODE_STRIDE_U32 = 16;
export const HIT1_BOX_STRIDE_U32 = 16;
export const HIT1_STYLE_STRIDE_U32 = 128;
export const HIT1_TRANSFORM_STRIDE_U32 = 20;
export const HIT1_AUX_NONE = 0xffffffff;
export const HIT1_FLAG_HAS_TRANSFORMS = 1;

export const HIT1_NODE_FLAG_HIDDEN_ATTR = 1 << 0;
export const HIT1_NODE_FLAG_DISPLAY_NONE = 1 << 1;
export const HIT1_NODE_FLAG_POSITION_FIXED = 1 << 2;
export const HIT1_NODE_FLAG_POSITION_ABSOLUTE = 1 << 3;
export const HIT1_NODE_FLAG_STACKING_ISOLATION = 1 << 4;
export const HIT1_NODE_FLAG_STACKING_TRANSFORM = 1 << 5;
export const HIT1_NODE_FLAG_HIDDEN_INPUT = 1 << 6;
export const HIT1_NODE_FLAG_TEXT = 1 << 7;

export const HIT1_NODE_KIND_ELEMENT = 0;
export const HIT1_NODE_KIND_TEXT = 1;
export const HIT1_NODE_KIND_DOCUMENT = 2;
export const HIT1_NODE_KIND_COMMENT = 3;

export const HIT1_MAX_NODES = 1000000;
export const HIT1_MAX_WORDS = 16777216;
export const HIT1_MAX_BOXES = 64;
export const HIT1_MAX_VISITED = 1000000;
export const HIT1_MAX_CHAIN_DEPTH = 256;

export const HIT1_PACK_ERROR = Object.freeze({
  NODE_LIMIT: 'HIT1_PACK_NODE_LIMIT',
  WORD_LIMIT: 'HIT1_PACK_WORD_LIMIT',
  BOX_LIMIT: 'HIT1_PACK_BOX_LIMIT',
});

export class Hit1PackError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'Hit1PackError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

const NEVER_RENDERED_TAGS = new Set(['script', 'style', 'head', 'meta', 'link', 'title', 'base']);
const GLOBAL_CSS_KEYWORDS = new Set(['inherit', 'unset', 'revert', 'revert-layer']);
const CLIP_OVERFLOW_VALUES = new Set(['hidden', 'clip', 'scroll', 'auto', 'overlay']);

// Plain style `display` / `position` source values (live air-contracts
// `DISPLAY` 0..18 and `POSITION` 0..4 enums, or their CSS keywords) map to
// StyleRecord v2 word codes (`STYLE_V2_ENUM.display` 1..14 /
// `STYLE_V2_ENUM.position` 1..5). Table-internal displays map to the base
// `table` code (or `table-cell`), matching the kernel emitter which degrades
// table internals to `block` in word 1 and carries the exact keyword in rev1
// word 120.
const PLAIN_DISPLAY_CODE_TO_V2 = new Uint8Array([
  1, 2, 3, 4, 5, 6, 7, 8, 11, 9, 12, 9, 9, 9, 9, 13, 9, 9, 9,
]);

const PLAIN_DISPLAY_KEYWORD_TO_V2 = new Map(Object.entries({
  none: 1,
  block: 2,
  inline: 3,
  'inline-block': 4,
  flex: 5,
  'inline-flex': 6,
  grid: 7,
  'inline-grid': 8,
  table: 9,
  'list-item': 10,
  contents: 11,
  'inline-table': 12,
  'table-cell': 13,
  'flow-root': 14,
}));

const PLAIN_POSITION_CODE_TO_V2 = new Uint8Array([1, 2, 3, 4, 5]);
const PLAIN_POSITION_KEYWORD_TO_V2 = new Map(Object.entries({
  static: 1,
  relative: 2,
  absolute: 3,
  fixed: 4,
  sticky: 5,
}));

const ORIGIN_AXIS_NUMBER_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(px|em|rem|vw|vh|%)?$/i;

const TRANSFORM_STRING_CACHE_LIMIT = 256;
const transformStringCache = new Map();

function normalizeTransformMemo(raw, boxWidth, boxHeight) {
  const bw = typeof boxWidth === 'number' && Number.isFinite(boxWidth) ? boxWidth : 0;
  const bh = typeof boxHeight === 'number' && Number.isFinite(boxHeight) ? boxHeight : 0;
  if (typeof raw !== 'string') {
    return normalizeTransformMatrix(raw, { boxWidth: bw, boxHeight: bh });
  }
  const key = `${bw},${bh}:${raw}`;
  const cached = transformStringCache.get(key);
  if (cached !== undefined) return cached;
  const matrix = normalizeTransformMatrix(raw, { boxWidth: bw, boxHeight: bh });
  const value = matrix ? Object.freeze(matrix) : null;
  if (transformStringCache.size >= TRANSFORM_STRING_CACHE_LIMIT) {
    transformStringCache.delete(transformStringCache.keys().next().value);
  }
  transformStringCache.set(key, value);
  return value;
}

const scratchF32 = new Float32Array(1);
const scratchU32 = new Uint32Array(scratchF32.buffer);

function f32Bits(value) {
  scratchF32[0] = Math.fround(value);
  return scratchU32[0] >>> 0;
}

function safeF32(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.fround(value);
  return Number.isFinite(rounded) ? rounded : null;
}

function safeGetProp(obj, key) {
  try {
    return obj && typeof obj === 'object' ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeCall(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function clampI32(value) {
  if (!Number.isFinite(value)) return 0;
  const t = Math.trunc(value);
  if (t > 2147483647) return 2147483647;
  if (t < -2147483648) return -2147483648;
  return t;
}

function clampOpacity(value) {
  if (!Number.isFinite(value)) return 1;
  if (value > 1) return 1;
  if (value < 0) return 0;
  return value;
}

// ---------------------------------------------------------------------------
// Live document readers (production copies of the default layout/style reads)
// ---------------------------------------------------------------------------

function queryLayoutProvider(provider, node) {
  if (!provider || (typeof provider !== 'object' && typeof provider !== 'function')) return null;
  try {
    if (typeof provider === 'function') {
      const hit = provider(node);
      return hit && typeof hit === 'object' ? hit : null;
    }
    const getRect = safeGetProp(provider, 'getRect');
    const query = safeGetProp(provider, 'query');
    const getBoundingClientRect = safeGetProp(provider, 'getBoundingClientRect');
    const fn = typeof getRect === 'function' ? getRect
      : typeof query === 'function' ? query
        : typeof getBoundingClientRect === 'function' ? getBoundingClientRect
          : null;
    if (fn) {
      const hit = fn.call(provider, node);
      return hit && typeof hit === 'object' ? hit : null;
    }
    const nid = safeGetProp(node, 'nodeId');
    for (const name of ['boxes', 'rects', 'layoutBoxes']) {
      const table = safeGetProp(provider, name);
      if (!table || typeof table !== 'object') continue;
      const tableGet = safeGetProp(table, 'get');
      if (typeof tableGet === 'function') {
        let hit = tableGet.call(table, node);
        if ((hit === undefined || hit === null) && nid !== undefined) hit = tableGet.call(table, nid);
        if (hit && typeof hit === 'object') return hit;
      } else if (nid !== undefined) {
        let hit = safeGetProp(table, nid);
        if (hit === undefined || hit === null) hit = safeGetProp(table, String(nid));
        if (hit && typeof hit === 'object') return hit;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Default production layout reader: node `_layoutRects()` (multi-rect),
 * `_layoutRect()`, `getBoundingClientRect()` with zero-stub fallthrough to
 * `doc._layoutProvider`.
 */
export function defaultHitLayoutOf(doc, node) {
  if (!node || typeof node !== 'object') return null;
  const layoutRectsFn = safeGetProp(node, '_layoutRects');
  if (typeof layoutRectsFn === 'function') {
    const list = safeCall(() => layoutRectsFn.call(node), null);
    if (Array.isArray(list) && list.length > 1) return list;
  }
  const layoutRectFn = safeGetProp(node, '_layoutRect');
  if (typeof layoutRectFn === 'function') {
    const raw = safeCall(() => layoutRectFn.call(node), null);
    if (raw && typeof raw === 'object') return raw;
  }
  const provider = doc && typeof doc === 'object' ? safeGetProp(doc, '_layoutProvider') : undefined;
  const boundingFn = safeGetProp(node, 'getBoundingClientRect');
  if (typeof boundingFn === 'function') {
    const raw = safeCall(() => boundingFn.call(node), null);
    if (raw && typeof raw === 'object') {
      const probe = normalizeLayoutBox(raw);
      if (probe && probe.width === 0 && probe.height === 0 && provider) {
        const provided = queryLayoutProvider(provider, node);
        if (provided) return provided;
      }
      return raw;
    }
  }
  if (provider) return queryLayoutProvider(provider, node);
  return null;
}

/**
 * Default production style source: StyleRecord v2 row, then inline style. A
 * retired 80-word v1 `styleRecord` is never a style source (S6-5d).
 */
export function defaultHitStyleOfNode(node) {
  if (!node || typeof node !== 'object') return null;
  const v2 = safeGetProp(node, 'styleRecordV2');
  if (v2 !== undefined && v2 !== null) return v2;
  const inline = safeGetProp(node, 'style');
  if (inline && typeof inline === 'object') return inline;
  return null;
}

function tagLowerOf(node) {
  let t = safeGetProp(node, '_tagLower');
  if (typeof t === 'string' && t !== '') {
    for (let i = 0; i < t.length; i += 1) {
      const c = t.charCodeAt(i);
      if (c >= 65 && c <= 90) return t.toLowerCase();
    }
    return t;
  }
  t = safeGetProp(node, 'tagName');
  if (typeof t !== 'string' || t === '') t = safeGetProp(node, 'nodeName');
  return typeof t === 'string' ? t.toLowerCase() : '';
}

function isHiddenNode(node, tag) {
  if (safeGetProp(node, '_hidden') === true) return true;
  const attrs = safeGetProp(node, '_attrs');
  let attrsHas = false;
  if (attrs && typeof attrs === 'object') {
    const has = safeGetProp(attrs, 'has');
    if (typeof has === 'function') {
      attrsHas = true;
      if (safeCall(() => attrs.has('hidden'), false) === true) return true;
    }
  }
  if (!attrsHas) {
    const hasAttribute = safeGetProp(node, 'hasAttribute');
    if (typeof hasAttribute === 'function' && safeCall(() => node.hasAttribute('hidden'), false) === true) return true;
  }
  if (tag === 'input') {
    const get = attrs && typeof attrs === 'object' ? safeGetProp(attrs, 'get') : undefined;
    const type = typeof get === 'function' ? safeCall(() => attrs.get('type'), undefined) : undefined;
    if (typeof type === 'string' && type.trim().toLowerCase() === 'hidden') return true;
  }
  return false;
}

function rootNodesOf(doc) {
  if (doc && typeof doc === 'object' && safeGetProp(doc, 'nodeType') === 1) return [doc];
  const children = safeGetProp(doc, 'childNodes');
  if (Array.isArray(children) && children.length > 0) return children.slice();
  const de = safeGetProp(doc, 'documentElement');
  if (de && typeof de === 'object') return [de];
  const body = safeGetProp(doc, 'body');
  if (body && typeof body === 'object') return [body];
  return null;
}

function snapshotChildNodes(node) {
  const children = safeGetProp(node, 'childNodes');
  if (!Array.isArray(children)) return null;
  const len = children.length;
  if (typeof len !== 'number' || !Number.isFinite(len) || len < 0) return null;
  const n = Math.floor(len);
  if (n === 0) return null;
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const child = safeCall(() => children[i], undefined);
    if (child !== null && child !== undefined && typeof child === 'object') out.push(child);
  }
  return out.length > 0 ? out : null;
}

// ---------------------------------------------------------------------------
// Style source classification and analysis
// ---------------------------------------------------------------------------

function styleWordLength(style) {
  try {
    if (style instanceof ArrayBuffer) return Math.floor(style.byteLength / 4);
    if (ArrayBuffer.isView(style)) {
      return typeof style.length === 'number' ? style.length : Math.floor(style.byteLength / 4);
    }
    if (style && typeof style === 'object' && style.u32 && typeof style.u32.length === 'number') {
      return style.u32.length;
    }
  } catch {
    return 0;
  }
  return 0;
}

function isV2StyleSource(style) {
  return !!style && typeof style === 'object' && styleWordLength(style) >= STYLE_RECORD_V2_STRIDE_WORDS;
}

// Any typed style row (ArrayBuffer / typed view / `{u32}` record). Retired
// 80-word v1 StyleRecords are typed rows without a v2 word view: their v1
// slots are never read (S6-5d), so they yield no declared hit semantics.
function isTypedStyleRow(style) {
  if (!style || typeof style !== 'object') return false;
  if (typeof ArrayBuffer !== 'undefined') {
    if (style instanceof ArrayBuffer) return true;
    if (ArrayBuffer.isView(style)) return true;
  }
  return !!(style.u32 && typeof style.u32.length === 'number');
}

function v2WordsOf(style) {
  try {
    if (style instanceof ArrayBuffer) return new Uint32Array(style, 0, STYLE_RECORD_V2_STRIDE_WORDS);
    if (ArrayBuffer.isView(style)) {
      if (style instanceof Uint32Array) return style.subarray(0, STYLE_RECORD_V2_STRIDE_WORDS);
      return new Uint32Array(style.buffer, style.byteOffset, STYLE_RECORD_V2_STRIDE_WORDS);
    }
    if (style && typeof style === 'object' && style.u32) return style.u32;
  } catch {
    return null;
  }
  return null;
}

function copyV2Row(words) {
  const row = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  for (let i = 0; i < STYLE_RECORD_V2_STRIDE_WORDS; i += 1) row[i] = words[i] >>> 0;
  return row;
}

function visibilityStateOfPlain(raw) {
  if (raw === undefined || raw === null) return null;
  if (raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return false;
    return raw === VISIBILITY.HIDDEN || raw === VISIBILITY.COLLAPSE;
  }
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (v === '') return false;
    if (GLOBAL_CSS_KEYWORDS.has(v)) return null;
    if (v === 'hidden' || v === 'collapse') return true;
    return false;
  }
  return false;
}

function pointerStateOfPlain(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return false;
    return raw === POINTER_EVENTS.NONE;
  }
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (v === '') return false;
    if (GLOBAL_CSS_KEYWORDS.has(v)) return null;
    if (v === 'none') return true;
    return false;
  }
  return false;
}

function overflowValueClips(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw)
      && (raw === OVERFLOW.HIDDEN || raw === OVERFLOW.CLIP
        || raw === OVERFLOW.SCROLL || raw === OVERFLOW.AUTO);
  }
  if (typeof raw === 'string') {
    if (raw === '') return false;
    const t = raw.trim().toLowerCase();
    if (t === '') return false;
    if (CLIP_OVERFLOW_VALUES.has(t)) return true;
    if (!/\s/.test(t)) return false;
    return t.split(/\s+/).some((tok) => CLIP_OVERFLOW_VALUES.has(tok));
  }
  return false;
}

function plainOverflowClips(style) {
  let rawX = safeGetProp(style, 'overflowX');
  let rawY = safeGetProp(style, 'overflowY');
  if (rawX === undefined || rawX === null || rawX === '') {
    const kx = safeGetProp(style, 'overflow-x');
    if (kx !== undefined && kx !== null && kx !== '') rawX = kx;
  }
  if (rawY === undefined || rawY === null || rawY === '') {
    const ky = safeGetProp(style, 'overflow-y');
    if (ky !== undefined && ky !== null && ky !== '') rawY = ky;
  }
  const xDeclared = rawX !== undefined && rawX !== null && rawX !== '';
  const yDeclared = rawY !== undefined && rawY !== null && rawY !== '';
  if (xDeclared && yDeclared) {
    return { overflowClipX: overflowValueClips(rawX), overflowClipY: overflowValueClips(rawY) };
  }
  const shorthand = safeGetProp(style, 'overflow');
  const shortClip = shorthand !== undefined ? overflowValueClips(shorthand) : false;
  return {
    overflowClipX: xDeclared ? overflowValueClips(rawX) : shortClip,
    overflowClipY: yDeclared ? overflowValueClips(rawY) : shortClip,
  };
}

function plainDisplay(rawDisplay) {
  if (typeof rawDisplay === 'number') {
    if (!Number.isFinite(rawDisplay)) {
      return { displayCode: 2, displaySpecified: true, displayNone: false, displayContents: false };
    }
    return {
      displayCode: plainDisplayCodeToV2(rawDisplay),
      displaySpecified: true,
      displayNone: rawDisplay === DISPLAY.NONE,
      displayContents: rawDisplay === DISPLAY.CONTENTS,
    };
  }
  if (typeof rawDisplay === 'string') {
    if (rawDisplay === '') {
      return { displayCode: 0, displaySpecified: false, displayNone: false, displayContents: false };
    }
    const t = rawDisplay.trim().toLowerCase();
    const mapped = PLAIN_DISPLAY_KEYWORD_TO_V2.get(t);
    return {
      displayCode: mapped !== undefined ? mapped : 2,
      displaySpecified: true,
      displayNone: t === 'none',
      displayContents: t === 'contents',
    };
  }
  if (rawDisplay === undefined || rawDisplay === null) {
    return { displayCode: 0, displaySpecified: false, displayNone: false, displayContents: false };
  }
  return { displayCode: 2, displaySpecified: true, displayNone: false, displayContents: false };
}

function plainDisplayCodeToV2(code) {
  if (Number.isInteger(code) && code >= 0 && code < PLAIN_DISPLAY_CODE_TO_V2.length) {
    return PLAIN_DISPLAY_CODE_TO_V2[code];
  }
  return 2;
}

function plainPositionCode(rawPos) {
  if (typeof rawPos === 'string') {
    const mapped = PLAIN_POSITION_KEYWORD_TO_V2.get(rawPos.trim().toLowerCase());
    return mapped !== undefined ? mapped : 0;
  }
  if (typeof rawPos === 'number' && Number.isInteger(rawPos)
    && rawPos >= 0 && rawPos < PLAIN_POSITION_CODE_TO_V2.length) {
    return PLAIN_POSITION_CODE_TO_V2[rawPos];
  }
  return 0;
}

function plainZIndex(style) {
  let rawZ = safeGetProp(style, 'zIndex');
  if (rawZ === undefined) rawZ = safeGetProp(style, 'z-index');
  if (typeof rawZ === 'number') {
    if (Number.isFinite(rawZ)) return Math.trunc(rawZ);
    return 0;
  }
  if (typeof rawZ === 'string') {
    const text = rawZ.trim();
    if (text !== '' && text.toLowerCase() !== 'auto') {
      const parsed = Number(text);
      if (Number.isFinite(parsed)) return Math.trunc(parsed);
    }
  }
  return 0;
}

function plainOpacity(style) {
  const raw = safeGetProp(style, 'opacity');
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 1;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return 1;
}

function plainTransformFormsContext(style) {
  const raw = safeGetProp(style, 'transform');
  if (raw === undefined || raw === null || raw === '') return false;
  if (typeof raw === 'string') {
    if (raw.trim().toLowerCase() === 'none' || raw.trim() === '') return false;
    const m = normalizeTransformMemo(raw);
    if (!m) return true;
    return !isIdentityMatrix6(m);
  }
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const m = normalizeTransformMatrix(raw);
    if (!m) return false;
    return !isIdentityMatrix6(m);
  }
  if (typeof raw === 'object' || typeof raw === 'number') return true;
  return false;
}

function isIdentityMatrix6(m) {
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}

function sanitizeRadius(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  const rounded = Math.fround(value);
  return Number.isFinite(rounded) && rounded > 0 ? rounded : 0;
}

function resolvePlainRadii(style, extras, rawFirst, box) {
  if (!box || !(box.width > 0) || !(box.height > 0)) return [0, 0, 0, 0];
  const w = box.width;
  const h = box.height;
  const fsRaw = safeGetProp(style, 'fontSize') ?? safeGetProp(extras, 'fontSize');
  const fontSize = typeof fsRaw === 'string' ? Number.parseFloat(fsRaw) : (Number(fsRaw) || 16);
  const opts = { width: w, height: h, fontSize };
  const sources = [style, extras, rawFirst];
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    if (isTypedStyleRow(src)) continue;
    const shorthand = safeGetProp(src, 'borderRadius') ?? safeGetProp(src, 'border-radius')
      ?? safeGetProp(src, 'radius');
    if (shorthand !== undefined && shorthand !== null && shorthand !== '') {
      const pairs = expandBorderRadiusValues(shorthand, opts);
      if (pairs && pairs.some(([rx, ry]) => rx > 0 && ry > 0)) {
        return pairs.map(([rx, ry]) => sanitizeRadius(rx > 0 ? rx : (ry > 0 ? ry : 0)));
      }
      if (src !== style || (safeGetProp(style, 'borderTopLeftRadius') === undefined
        && safeGetProp(style, 'border-top-left-radius') === undefined)) continue;
    }
    const tlRaw = safeGetProp(src, 'borderTopLeftRadius') ?? safeGetProp(src, 'border-top-left-radius');
    const trRaw = safeGetProp(src, 'borderTopRightRadius') ?? safeGetProp(src, 'border-top-right-radius');
    const brRaw = safeGetProp(src, 'borderBottomRightRadius') ?? safeGetProp(src, 'border-bottom-right-radius');
    const blRaw = safeGetProp(src, 'borderBottomLeftRadius') ?? safeGetProp(src, 'border-bottom-left-radius');
    if (tlRaw !== undefined || trRaw !== undefined || brRaw !== undefined || blRaw !== undefined) {
      const tl = cornerRadiusPair(tlRaw, w, h, { fontSize });
      const tr = cornerRadiusPair(trRaw, w, h, { fontSize });
      const br = cornerRadiusPair(brRaw, w, h, { fontSize });
      const bl = cornerRadiusPair(blRaw, w, h, { fontSize });
      const pairs = [tl, tr, br, bl];
      if (pairs.some(([rx, ry]) => rx > 0 && ry > 0)) {
        return pairs.map(([rx, ry]) => sanitizeRadius(rx > 0 ? rx : (ry > 0 ? ry : 0)));
      }
    }
  }
  return [0, 0, 0, 0];
}

function downcastV2Row(words) {
  const row = copyV2Row(words);
  row[0] = STYLE_RECORD_V2_SCHEMA_REV_V1;
  row[126] = 0;
  row[127] = 0;
  return row;
}

function analyzeV2Style(words) {
  const rev = words[0] >>> 0;
  // Hit decode_style accepts only rev0/rev1 (rev1 requires words 126..127 == 0
  // and validates rev1 words 120..125, which rev2/rev3 share verbatim). Live
  // kernel rows that carry the rev2/rev3 extras payload (words 126..127) are
  // therefore packed as a private rev1 copy with words 126..127 zeroed. The
  // copy is deferred to the first style-cache miss (`downcastV2Row`). Border
  // radii are read from f32 px words 101..104, never from word 126 extras
  // flags. Rev0/rev1 and unknown revs (which must still fail closed) copy
  // verbatim.
  const downcast = rev === STYLE_RECORD_V2_SCHEMA_REV_V2 || rev === STYLE_RECORD_V2_SCHEMA_REV_V3;
  const effectiveRev = downcast ? STYLE_RECORD_V2_SCHEMA_REV_V1 : rev;
  const base = words[1] >>> 0;
  const override = effectiveRev === STYLE_RECORD_V2_SCHEMA_REV_V1
    ? (words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] >>> 0)
    : 0;
  let displayNone;
  let displayContents;
  let displaySpecified;
  if (override !== 0) {
    displayNone = override === 1;
    displayContents = override === 12;
    displaySpecified = true;
  } else {
    displayNone = base === 1;
    displayContents = base === 11;
    displaySpecified = base !== 0;
  }
  const vis = words[87] >>> 0;
  const pointer = words[88] >>> 0;
  const visibilityHidden = vis === 1 || vis === 2;
  const pointerNone = pointer === 1;
  return {
    kind: 'v2',
    words,
    downcast,
    displayNone,
    displayContents,
    displaySpecified,
    explicitVisHidden: visibilityHidden,
    explicitPtrNone: pointerNone,
    visibilityHidden,
    pointerNone,
    isolation: false,
    transformCtxFlag: false,
    radius: [0, 0, 0, 0],
  };
}

// Retired 80-word v1 StyleRecords and any other typed row that is not a
// 128-word v2 row carry no readable style semantics here (S6-5d): the v1 slot
// table is never consulted, so the row fails closed to CSS initial values
// (visible, auto pointer-events, opacity 1, static position, block display,
// no overflow clip, no z-index, no transform).
function analyzeRetiredTypedRow() {
  return {
    kind: 'typed-unreadable',
    row: null,
    displayCode: 2,
    positionCode: 0,
    displayNone: false,
    displayContents: false,
    displaySpecified: false,
    overflowClipX: false,
    overflowClipY: false,
    zIndex: 0,
    opacity: 1,
    // No declared visibility / pointer-events: inherit from the ancestor
    // context exactly like an empty plain style object.
    explicitVisHidden: null,
    explicitPtrNone: null,
    visibilityWord: 0,
    visibilityHidden: false,
    pointerNone: false,
    radius: [0, 0, 0, 0],
    isolation: false,
    transformCtxFlag: false,
    transformRefWord: 0,
  };
}

function analyzePlainStyle(style) {
  const display = plainDisplay(safeGetProp(style, 'display'));
  const overflow = plainOverflowClips(style);
  const visState = visibilityStateOfPlain(safeGetProp(style, 'visibility'));
  let rawPe = safeGetProp(style, 'pointerEvents');
  if (rawPe === undefined || rawPe === null || rawPe === '') rawPe = safeGetProp(style, 'pointer-events');
  const ptrState = pointerStateOfPlain(rawPe);
  const isolation = (() => {
    const raw = safeGetProp(style, 'isolation');
    return typeof raw === 'string' && raw.trim().toLowerCase() === 'isolate';
  })();
  return {
    kind: 'plain',
    row: null,
    displayCode: display.displayCode,
    positionCode: plainPositionCode(safeGetProp(style, 'position')),
    displayNone: display.displayNone,
    displayContents: display.displayContents,
    displaySpecified: display.displaySpecified,
    overflowClipX: overflow.overflowClipX,
    overflowClipY: overflow.overflowClipY,
    zIndex: clampI32(plainZIndex(style)),
    opacity: plainOpacity(style),
    explicitVisHidden: visState,
    explicitPtrNone: ptrState,
    visibilityHidden: visState === true,
    pointerNone: ptrState === true,
    radius: [0, 0, 0, 0],
    isolation,
    transformCtxFlag: plainTransformFormsContext(style),
    transformRefWord: 0,
  };
}

function analyzeStyleSource(primary) {
  if (!primary || typeof primary !== 'object') return null;
  if (isV2StyleSource(primary)) {
    const words = v2WordsOf(primary);
    if (words) return analyzeV2Style(words);
    return analyzeRetiredTypedRow();
  }
  if (isTypedStyleRow(primary)) return analyzeRetiredTypedRow();
  return analyzePlainStyle(primary);
}

function encodeMappedStyleRow(desc, effVisHidden, effPtrNone) {
  const row = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  row[0] = 0;
  row[1] = desc.displayCode >>> 0;
  row[2] = desc.positionCode >>> 0;
  row[4] = 0;
  row[5] = desc.overflowClipX ? 2 : 1;
  row[6] = desc.overflowClipY ? 2 : 1;
  if (desc.zIndex !== 0) {
    row[81] = 1;
    row[82] = desc.zIndex >>> 0;
  }
  const op = clampOpacity(desc.opacity);
  if (op !== 1) {
    row[83] = 1;
    row[84] = f32Bits(op);
  }
  if (desc.kind === 'plain' || desc.kind === 'typed-unreadable') {
    row[87] = effVisHidden ? 1 : 0;
    row[88] = effPtrNone ? 1 : 0;
  } else {
    row[87] = desc.visibilityWord >>> 0;
    row[88] = desc.pointerNone ? 1 : 0;
  }
  for (let i = 0; i < 4; i += 1) row[101 + i] = f32Bits(desc.radius[i]);
  row[110] = (desc.transformRefWord ?? 0) >>> 0;
  return row;
}

/**
 * Read the display-none / visibility-hidden facts used by the input bridge's
 * focus exclusion checks (`isStyleExcluded`). Handles StyleRecord v2 rows and
 * plain style objects (including VStyleDeclaration). Retired 80-word v1
 * StyleRecords never contribute slots (S6-5d) and read as visible. Pure read,
 * never throws.
 */
export function readHitStyleExclusion(style) {
  try {
    if (!style || typeof style !== 'object') return { displayNone: false, visibilityHidden: false };
    if (isV2StyleSource(style)) {
      const words = v2WordsOf(style);
      if (words) {
        const desc = analyzeV2Style(words);
        return { displayNone: desc.displayNone, visibilityHidden: desc.visibilityHidden };
      }
      return { displayNone: false, visibilityHidden: false };
    }
    if (isTypedStyleRow(style)) return { displayNone: false, visibilityHidden: false };
    const rawDisplay = safeGetProp(style, 'display');
    const displayNone = rawDisplay === DISPLAY.NONE
      || (typeof rawDisplay === 'string' && rawDisplay.trim().toLowerCase() === 'none');
    const visHidden = visibilityStateOfPlain(safeGetProp(style, 'visibility')) === true;
    return { displayNone, visibilityHidden: visHidden };
  } catch {
    return { displayNone: false, visibilityHidden: false };
  }
}

// ---------------------------------------------------------------------------
// Layout boxes
// ---------------------------------------------------------------------------

function extractBoxes(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const isList = Array.isArray(raw)
    || (typeof raw.length === 'number' && typeof raw.width !== 'number' && typeof raw.w !== 'number');
  if (!isList) {
    const single = normalizeLayoutBox(raw);
    return single ? { boxes: [single], rawFirst: raw } : null;
  }
  const rawLen = Number(raw.length);
  const limit = Number.isFinite(rawLen) ? Math.min(Math.floor(rawLen), HIT1_MAX_BOXES) : 0;
  const boxes = [];
  let rawFirst = null;
  const seen = new Set();
  for (let i = 0; i < limit; i += 1) {
    let item = safeCall(() => raw[i], undefined);
    if ((item === undefined || item === null) && typeof raw.item === 'function') {
      item = safeCall(() => raw.item(i), undefined);
    }
    if (!item || typeof item !== 'object') continue;
    if (rawFirst === null) rawFirst = item;
    if (seen.has(item)) continue;
    seen.add(item);
    const box = normalizeLayoutBox(item);
    if (box) boxes.push(box);
  }
  if (boxes.length === 0) return null;
  const first = boxes[0];
  for (let i = 1; i < boxes.length; i += 1) {
    if (!first.clipRect && boxes[i].clipRect) {
      first.clipRect = boxes[i].clipRect;
      break;
    }
  }
  return { boxes, rawFirst };
}

function packBoxRow(nodeRow, boxIndex, box, out) {
  const x = safeF32(box.x);
  const y = safeF32(box.y);
  const w = safeF32(box.width);
  const h = safeF32(box.height);
  if (x === null || y === null || w === null || h === null || w < 0 || h < 0) return false;
  let clip = null;
  if (box.clipRect) {
    const cx = safeF32(box.clipRect.x);
    const cy = safeF32(box.clipRect.y);
    const cw = safeF32(box.clipRect.width);
    const ch = safeF32(box.clipRect.height);
    if (cx !== null && cy !== null && cw !== null && ch !== null && cw >= 0 && ch >= 0) {
      clip = [cx, cy, cw, ch];
    }
  }
  const row = new Uint32Array(HIT1_BOX_STRIDE_U32);
  row[0] = nodeRow >>> 0;
  row[1] = boxIndex >>> 0;
  row[2] = clip ? 1 : 0;
  row[4] = f32Bits(x);
  row[5] = f32Bits(y);
  row[6] = f32Bits(w);
  row[7] = f32Bits(h);
  if (clip) {
    row[8] = f32Bits(clip[0]);
    row[9] = f32Bits(clip[1]);
    row[10] = f32Bits(clip[2]);
    row[11] = f32Bits(clip[3]);
  }
  out.push(row);
  return true;
}

// ---------------------------------------------------------------------------
// Transform resolution
// ---------------------------------------------------------------------------

function originFieldOf(src) {
  if (!src || typeof src !== 'object') return undefined;
  const a = safeGetProp(src, 'transformOrigin');
  if (a !== undefined && a !== null && a !== '') return a;
  const b = safeGetProp(src, 'transform-origin');
  if (b !== undefined && b !== null && b !== '') return b;
  const c = safeGetProp(src, 'origin');
  if (c !== undefined && c !== null && c !== '') return c;
  return undefined;
}

function encodeOriginAxis(token, axis) {
  if (token === undefined) return { unit: 0, value: 0 };
  if (typeof token === 'number') {
    return Number.isFinite(token) ? { unit: 1, value: token } : { unit: 3, value: 0 };
  }
  if (typeof token !== 'string') return { unit: 3, value: 0 };
  const t = token.trim().toLowerCase();
  if (t === '') return { unit: 3, value: 0 };
  if (t === 'center') return { unit: 3, value: 0 };
  if (axis === 'x') {
    if (t === 'left') return { unit: 4, value: 0 };
    if (t === 'right') return { unit: 5, value: 0 };
  } else {
    if (t === 'top') return { unit: 4, value: 0 };
    if (t === 'bottom') return { unit: 5, value: 0 };
  }
  const m = ORIGIN_AXIS_NUMBER_RE.exec(t);
  if (!m) return { unit: 3, value: 0 };
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return { unit: 3, value: 0 };
  const unitText = m[2] ? m[2].toLowerCase() : 'px';
  if (unitText === 'px') return { unit: 1, value: v };
  if (unitText === '%') return { unit: 2, value: v };
  return { unit: 3, value: 0 };
}

function splitOriginTokens(raw) {
  if (raw === null || raw === undefined) return { xToken: undefined, yToken: undefined };
  let xRaw;
  let yRaw;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length === 0) return { xToken: undefined, yToken: undefined };
    xRaw = safeGetProp(raw, 0);
    yRaw = raw.length > 1 ? safeGetProp(raw, 1) : undefined;
  } else if (typeof raw === 'string') {
    const tokens = raw.trim().split(/[\s,]+/).filter((t) => t !== '');
    if (tokens.length === 0) return { xToken: undefined, yToken: undefined };
    if (tokens.length === 1) {
      xRaw = tokens[0];
      yRaw = undefined;
    } else {
      const first = tokens[0].toLowerCase();
      const second = tokens[1].toLowerCase();
      const isH = (t) => t === 'left' || t === 'right';
      const isV = (t) => t === 'top' || t === 'bottom';
      if ((isV(first) && !isV(second)) || (isH(second) && !isH(first))) {
        xRaw = tokens[1];
        yRaw = tokens[0];
      } else {
        xRaw = tokens[0];
        yRaw = tokens[1];
      }
    }
  } else if (typeof raw === 'object') {
    const rx = safeGetProp(raw, 'x');
    const ry = safeGetProp(raw, 'y');
    if (rx === undefined && ry === undefined) return { xToken: undefined, yToken: undefined };
    xRaw = rx;
    yRaw = ry;
  } else {
    return { xToken: undefined, yToken: undefined };
  }
  if (yRaw === undefined && typeof xRaw === 'string') {
    const t = xRaw.trim().toLowerCase();
    if (t === 'top' || t === 'bottom') {
      yRaw = xRaw;
      xRaw = undefined;
    }
  }
  return { xToken: xRaw, yToken: yRaw };
}

function encodeTransformRow(spec) {
  const row = new Uint32Array(HIT1_TRANSFORM_STRIDE_U32);
  for (let i = 0; i < 6; i += 1) row[i] = f32Bits(spec.matrix[i]);
  if (!spec.composesChildren) {
    row[10] = 1;
    const { xToken, yToken } = splitOriginTokens(spec.originRaw);
    const ax = encodeOriginAxis(xToken, 'x');
    const ay = encodeOriginAxis(yToken, 'y');
    row[11] = ax.unit >>> 0;
    row[12] = f32Bits(ax.value);
    row[13] = ay.unit >>> 0;
    row[14] = f32Bits(ay.value);
  }
  return row;
}

function resolveV2StyleTransform(words, sideTables, box) {
  const ref = words[110] >>> 0;
  if (ref === 0 || ref === 0xffffffff) return null;
  if (!sideTables || typeof sideTables !== 'object') return null;
  const table = safeGetProp(sideTables, 'transforms');
  if (!table) return null;
  let row;
  if (Array.isArray(table)) row = table[ref - 1];
  else if (typeof table.get === 'function') row = table.get(ref - 1);
  if (!row || typeof row !== 'object') return null;
  let matrixInput = row;
  if (!Array.isArray(row) && !ArrayBuffer.isView(row) && row.matrix !== undefined) {
    const pctW = [Number(row.translatePercentX) || 0, Number(row.translatePercentCrossY) || 0];
    const pctH = [Number(row.translatePercentCrossX) || 0, Number(row.translatePercentY) || 0];
    matrixInput = { matrix: row.matrix, pctW, pctH };
  }
  const matrix = normalizeTransformMemo(matrixInput, box.width, box.height);
  if (!matrix || isIdentityMatrix6(matrix)) return null;
  return { matrix, origin: undefined };
}

function resolveNodeTransform(node, rawFirst, rawStyle, desc, fallbackStyle, box, extras, sideTables) {
  if (!box) return null;
  let srcV = null;
  let srcLM = false;
  let haveSrc = false;
  const pick = (src) => {
    if (!src || typeof src !== 'object') return false;
    const lm = safeGetProp(src, 'localMatrix');
    if (lm !== null && lm !== undefined) { srcV = lm; srcLM = true; return true; }
    const tr = safeGetProp(src, 'transform');
    if (tr !== null && tr !== undefined && tr !== '' && tr !== 'none') { srcV = tr; srcLM = false; return true; }
    const mx = safeGetProp(src, 'matrix');
    if (mx !== null && mx !== undefined) { srcV = mx; srcLM = false; return true; }
    return false;
  };
  if (pick(rawFirst)) haveSrc = true;
  else if (pick(node)) haveSrc = true;
  else if (extras && pick(extras)) haveSrc = true;
  if (haveSrc) {
    const m = normalizeTransformMemo(srcV, box.width, box.height);
    if (m && !isIdentityMatrix6(m)) {
      if (srcLM) return { composesChildren: true, matrix: m, originRaw: undefined };
      const extrasOrigin = extrasOriginOf(extras);
      const originRaw = originFieldOf(rawFirst) ?? originFieldOf(node)
        ?? (extrasOrigin !== undefined ? extrasOrigin : originFieldOf(rawStyle));
      return { composesChildren: false, matrix: m, originRaw };
    }
  }
  let info = null;
  if (desc && desc.kind === 'v2') {
    const v2Words = desc.words;
    if (fallbackStyle && typeof fallbackStyle === 'object' && !isV2StyleSource(fallbackStyle)) {
      info = readStyleTransform(fallbackStyle, sideTables, { boxWidth: box.width, boxHeight: box.height });
    }
    if (!info && v2Words) info = resolveV2StyleTransform(v2Words, sideTables, box);
  } else if (rawStyle && typeof rawStyle === 'object') {
    info = readStyleTransform(rawStyle, sideTables, { boxWidth: box.width, boxHeight: box.height });
  }
  if (!info || !info.matrix || isIdentityMatrix6(info.matrix)) return null;
  const extrasOrigin = extrasOriginOf(extras);
  const originRaw = info.origin !== undefined && info.origin !== null
    ? info.origin
    : (extrasOrigin !== undefined && extrasOrigin !== null
      ? extrasOrigin
      : (originFieldOf(rawFirst) ?? originFieldOf(node)));
  return { composesChildren: false, matrix: info.matrix, originRaw };
}

function extrasOriginOf(extras) {
  if (!extras || typeof extras !== 'object') return undefined;
  const origin = safeGetProp(extras, 'transformOrigin');
  return origin === null ? undefined : origin;
}

// ---------------------------------------------------------------------------
// Fingerprint
// ---------------------------------------------------------------------------

function fingerprintWords(words) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i] >>> 0;
    h1 ^= w;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (Math.imul(h2 ^ w, 0x85ebca6b) + 0x165667b1) >>> 0;
  }
  return `${words.length}:${h1.toString(16)}:${h2.toString(16)}`;
}

// ---------------------------------------------------------------------------
// Packer
// ---------------------------------------------------------------------------

// StyleRecord v2 side tables first (they address v2 ref words 108..119), then
// the legacy transform side tables that plain style objects still resolve
// through. A resolver's v1 `getSideTables()` never feeds v1 record slot math
// here: retired v1 records are not read at all (S6-5d).
function resolveV2SideTables(opts, doc) {
  try {
    if (typeof opts.getStyleRecordV2SideTables === 'function') {
      const tables = opts.getStyleRecordV2SideTables();
      if (tables && typeof tables === 'object') return tables;
    }
    if (typeof opts.styleRecordV2SideTables === 'function') {
      const tables = opts.styleRecordV2SideTables();
      if (tables && typeof tables === 'object') return tables;
    }
    if (opts.styleRecordV2SideTables && typeof opts.styleRecordV2SideTables === 'object') {
      return opts.styleRecordV2SideTables;
    }
  } catch {
    // fall through to the doc-level v2 stamp
  }
  try {
    const attached = safeGetProp(doc, '_styleRecordV2SideTables');
    if (typeof attached === 'function') {
      const tables = attached();
      if (tables && typeof tables === 'object') return tables;
    } else if (attached && typeof attached === 'object') {
      return attached;
    }
  } catch {
    // ignore
  }
  return null;
}

function resolveSideTables(opts, doc) {
  const v2 = resolveV2SideTables(opts, doc);
  if (v2) return v2;
  try {
    if (typeof opts.getSideTables === 'function') {
      const tables = opts.getSideTables();
      if (tables && typeof tables === 'object') return tables;
    }
    if (typeof opts.sideTables === 'function') {
      const tables = opts.sideTables();
      if (tables && typeof tables === 'object') return tables;
    }
    if (opts.sideTables && typeof opts.sideTables === 'object') return opts.sideTables;
  } catch {
    // fall through to the doc-level fallback
  }
  try {
    const attached = safeGetProp(doc, '_transformSideTables');
    if (typeof attached === 'function') {
      const tables = attached();
      if (tables && typeof tables === 'object') return tables;
    } else if (attached && typeof attached === 'object') {
      return attached;
    }
  } catch {
    // ignore
  }
  return null;
}

function resolveStyleSource(node, opts) {
  let provided = undefined;
  let usedProvider = false;
  if (typeof opts.styleOf === 'function') {
    usedProvider = true;
    provided = safeCall(() => opts.styleOf(node), null);
  }
  let nodeV2 = safeGetProp(node, 'styleRecordV2');
  if (!isV2StyleSource(nodeV2) && typeof opts.getStyleRecordV2 === 'function') {
    // Resolver v2 hook: the authoritative row for a node whose `styleRecordV2`
    // stamp has not landed yet. `null` / an error leaves the node unstyled.
    const hooked = safeCall(() => opts.getStyleRecordV2(node), null);
    if (isV2StyleSource(hooked)) nodeV2 = hooked;
  }
  if (isV2StyleSource(nodeV2)) {
    // A provider that returns the node's own v2 row (or nothing) is not an
    // override; the node's stamped v2 row stays authoritative. A retired v1
    // `styleRecord` is never paired as a fallback (S6-5d).
    if (!usedProvider || provided === nodeV2) return { primary: nodeV2, fallback: null };
  }
  if (!usedProvider) {
    const inline = safeGetProp(node, 'style');
    if (inline && typeof inline === 'object') return { primary: inline, fallback: null };
    return { primary: null, fallback: null };
  }
  return { primary: provided, fallback: null };
}

/**
 * Pack a live document tree into a HIT1 u32-word scene.
 *
 * @param {object} doc
 * @param {{
 *   getLayoutOf?: (node: object) => any,
 *   styleOf?: (node: object) => any,
 *   boxExtrasOf?: (node: object) => any,
 *   getBoxExtras?: (node: object) => any,
 *   sideTables?: object | (() => object),
 *   getSideTables?: () => object,
 * }} [options]
 * @returns {{ words: Uint32Array, nodes: Array<object>, nodeCount: number,
 *   styleCount: number, boxCount: number, transformCount: number,
 *   fingerprint: string }}
 */
export function packHit1(doc, options = {}) {
  if (!doc || typeof doc !== 'object') throw new TypeError('packHit1 requires a document object');
  const opts = options && typeof options === 'object' ? options : {};
  const customLayoutOf = typeof opts.getLayoutOf === 'function' ? opts.getLayoutOf : null;
  const boxExtrasFn = typeof opts.boxExtrasOf === 'function'
    ? opts.boxExtrasOf
    : (typeof opts.getBoxExtras === 'function' ? opts.getBoxExtras : null);
  const sideTables = resolveSideTables(opts, doc);

  const layoutFn = (node) => (customLayoutOf ? safeCall(() => customLayoutOf(node), null) : defaultHitLayoutOf(doc, node));
  const styleFn = (node) => resolveStyleSource(node, opts);

  const rows = [];
  const nodesOut = [];
  const childrenList = [];
  const styleRows = [];
  const styleCache = new Map();
  const boxRows = [];
  const transformRows = [];
  let visited = 0;
  const onPath = new Set();

  const visit = (node, parentRow, depth, ctx, siblings) => {
    if (!node || typeof node !== 'object') return;
    if (depth > HIT1_MAX_CHAIN_DEPTH) return;
    if (visited >= HIT1_MAX_VISITED) return;
    visited += 1;
    if (onPath.has(node)) return;
    if (rows.length >= HIT1_MAX_NODES) {
      throw new Hit1PackError(`hit1 pack: node limit ${HIT1_MAX_NODES} exceeded`, HIT1_PACK_ERROR.NODE_LIMIT, { limit: HIT1_MAX_NODES });
    }
    const nt = safeGetProp(node, 'nodeType');
    if (nt === 9 || nt === 11) {
      const rowIndex = addRow(node, parentRow, HIT1_NODE_KIND_DOCUMENT, 0, HIT1_AUX_NONE, 0, 0, HIT1_AUX_NONE);
      siblings.push(rowIndex);
      visitChildren(node, rowIndex, depth, ctx);
      return;
    }
    if (nt === 8) {
      const rowIndex = addRow(node, parentRow, HIT1_NODE_KIND_COMMENT, 0, HIT1_AUX_NONE, 0, 0, HIT1_AUX_NONE);
      siblings.push(rowIndex);
      return;
    }
    if (nt === 3) {
      visitText(node, parentRow, depth, ctx, siblings);
      return;
    }
    if (nt === 1) {
      visitElement(node, parentRow, depth, ctx, siblings);
    }
  };

  const visitChildren = (node, parentRow, depth, ctx) => {
    const snapshot = snapshotChildNodes(node);
    if (!snapshot) return;
    if (onPath.has(node)) return;
    onPath.add(node);
    try {
      const childRows = [];
      for (let i = 0; i < snapshot.length; i += 1) {
        visit(snapshot[i], parentRow, depth + 1, ctx, childRows);
      }
      const start = childrenList.length;
      for (let i = 0; i < childRows.length; i += 1) childrenList.push(childRows[i]);
      const row = rows[parentRow];
      row.childStart = start;
      row.childCount = childRows.length;
    } finally {
      onPath.delete(node);
    }
  };

  const addRow = (node, parentRow, kind, flags, styleRow, boxStart, boxCount, transformRow) => {
    const index = rows.length;
    rows.push({
      parent: parentRow,
      childStart: 0,
      childCount: 0,
      nodeId: index,
      kind,
      flags: flags >>> 0,
      styleRow,
      boxStart,
      boxCount,
      transformRow,
    });
    nodesOut.push(node);
    return index;
  };

  const appendStyleRow = (styleRaw, desc, ctx, effVisHidden, effPtrNone) => {
    const key = (effVisHidden ? 1 : 0) | (effPtrNone ? 2 : 0);
    let perStyle = styleCache.get(styleRaw);
    if (!perStyle) {
      perStyle = new Map();
      styleCache.set(styleRaw, perStyle);
    }
    const cached = perStyle.get(key);
    if (cached !== undefined) return cached;
    const row = desc.kind === 'v2'
      ? (desc.downcast ? downcastV2Row(desc.words) : copyV2Row(desc.words))
      : encodeMappedStyleRow(desc, effVisHidden, effPtrNone);
    const index = styleRows.length;
    styleRows.push(row);
    perStyle.set(key, index);
    return index;
  };

  const visitElement = (node, parentRow, depth, ctx, siblings) => {
    const tag = tagLowerOf(node);
    if (tag === 'template') {
      const rowIndex = addRow(node, parentRow, HIT1_NODE_KIND_ELEMENT, HIT1_NODE_FLAG_DISPLAY_NONE, HIT1_AUX_NONE, 0, 0, HIT1_AUX_NONE);
      siblings.push(rowIndex);
      return;
    }
    const styleRawResult = styleFn(node);
    const styleRaw = styleRawResult.primary;
    const styleFallback = styleRawResult.fallback;
    const desc = analyzeStyleSource(styleRaw);
    const effVisHidden = desc && desc.explicitVisHidden !== null ? desc.explicitVisHidden : ctx.effVisHidden;
    const effPtrNone = desc && desc.explicitPtrNone !== null ? desc.explicitPtrNone : ctx.effPtrNone;

    if (desc && desc.displayNone) {
      const styleRow = desc ? appendStyleRow(styleRaw, desc, ctx, effVisHidden, effPtrNone) : HIT1_AUX_NONE;
      const rowIndex = addRow(node, parentRow, HIT1_NODE_KIND_ELEMENT, 0, styleRow, 0, 0, HIT1_AUX_NONE);
      siblings.push(rowIndex);
      return;
    }

    const rawLayout = layoutFn(node);
    const extracted = extractBoxes(rawLayout);
    const boxes = extracted ? extracted.boxes : null;
    const rawFirst = extracted ? extracted.rawFirst : null;
    const extras = boxExtrasFn ? safeCall(() => boxExtrasFn(node), null) : null;
    const extrasObj = extras && typeof extras === 'object' ? extras : null;

    if (desc && desc.displayContents) {
      const styleRow = appendStyleRow(styleRaw, desc, ctx, effVisHidden, effPtrNone);
      const rowIndex = addRow(node, parentRow, HIT1_NODE_KIND_ELEMENT, 0, styleRow, 0, 0, HIT1_AUX_NONE);
      siblings.push(rowIndex);
      visitChildren(node, rowIndex, depth, ctx);
      return;
    }

    let flags = 0;
    if (isHiddenNode(node, tag)) {
      flags |= HIT1_NODE_FLAG_HIDDEN_ATTR;
      if (tag === 'input') flags |= HIT1_NODE_FLAG_HIDDEN_INPUT;
    }
    if (NEVER_RENDERED_TAGS.has(tag)) flags |= HIT1_NODE_FLAG_DISPLAY_NONE;
    if (desc) {
      if (desc.isolation) flags |= HIT1_NODE_FLAG_STACKING_ISOLATION;
      if (desc.kind === 'plain' && desc.transformCtxFlag) flags |= HIT1_NODE_FLAG_STACKING_TRANSFORM;
    }

    const firstBox = boxes ? boxes[0] : null;
    let radii = [0, 0, 0, 0];
    if (firstBox && styleRaw && typeof styleRaw === 'object') {
      if (desc && (desc.kind === 'v2' || desc.kind === 'typed-unreadable')) {
        radii = [0, 0, 0, 0];
      } else {
        radii = resolvePlainRadii(styleRaw, extrasObj, rawFirst, firstBox);
      }
    } else if (firstBox && !styleRaw) {
      radii = resolvePlainRadii(null, extrasObj, rawFirst, firstBox);
    }

    let styleRow = HIT1_AUX_NONE;
    if (desc) {
      if (desc.kind === 'plain') desc.radius = radii;
      styleRow = appendStyleRow(styleRaw, desc, ctx, effVisHidden, effPtrNone);
    } else if (radii.some((r) => r > 0)) {
      const synthetic = analyzePlainStyle({});
      synthetic.radius = radii;
      styleRow = appendStyleRow(node, synthetic, ctx, effVisHidden, effPtrNone);
    }

    const boxStart = boxRows.length;
    let boxCount = 0;
    if (boxes) {
      for (let i = 0; i < boxes.length; i += 1) {
        if (packBoxRow(rows.length, boxCount, boxes[i], boxRows)) boxCount += 1;
      }
    }

    let transformRow = HIT1_AUX_NONE;
    if (firstBox) {
      const transformSpec = resolveNodeTransform(node, rawFirst, styleRaw, desc, styleFallback, firstBox, extrasObj, sideTables);
      if (transformSpec) {
        transformRow = transformRows.length;
        transformRows.push(encodeTransformRow(transformSpec));
      }
    }

    const rowIndex = addRow(node, parentRow, HIT1_NODE_KIND_ELEMENT, flags, styleRow, boxStart, boxCount, transformRow);
    siblings.push(rowIndex);

    const childCtx = {
      effVisHidden,
      effPtrNone,
      parentRawStyle: styleRaw,
    };
    visitChildren(node, rowIndex, depth, childCtx);
  };

  const visitText = (node, parentRow, depth, ctx, siblings) => {
    const styleRawResult = styleFn(node);
    const styleRaw = styleRawResult.primary;
    const styleFallback = styleRawResult.fallback;
    const desc = analyzeStyleSource(styleRaw);
    if (desc && desc.displayNone) {
      const effVisHidden = desc.explicitVisHidden !== null ? desc.explicitVisHidden : ctx.effVisHidden;
      const effPtrNone = desc.explicitPtrNone !== null ? desc.explicitPtrNone : ctx.effPtrNone;
      const styleRow = appendStyleRow(styleRaw, desc, ctx, effVisHidden, effPtrNone);
      const rowIndex = addRow(node, parentRow, HIT1_NODE_KIND_TEXT, HIT1_NODE_FLAG_TEXT, styleRow, 0, 0, HIT1_AUX_NONE);
      siblings.push(rowIndex);
      return;
    }
    const rawLayout = layoutFn(node);
    const extracted = extractBoxes(rawLayout);
    if (!extracted || extracted.boxes.length === 0) return;
    const boxes = extracted.boxes;
    const rawFirst = extracted.rawFirst;
    const firstBox = boxes[0];
    const boxStart = boxRows.length;
    let boxCount = 0;
    for (let i = 0; i < boxes.length; i += 1) {
      if (packBoxRow(rows.length, boxCount, boxes[i], boxRows)) boxCount += 1;
    }
    if (boxCount === 0) {
      boxRows.length = boxStart;
      return;
    }
    const effVisHidden = desc && desc.explicitVisHidden !== null ? desc.explicitVisHidden : ctx.effVisHidden;
    const effPtrNone = desc && desc.explicitPtrNone !== null ? desc.explicitPtrNone : ctx.effPtrNone;
    const ownStyle = styleRaw;
    const distinctFromParent = ownStyle !== null && ownStyle !== undefined && ownStyle !== ctx.parentRawStyle;

    let radii = [0, 0, 0, 0];
    if (ownStyle && typeof ownStyle === 'object') {
      if (desc && (desc.kind === 'v2' || desc.kind === 'typed-unreadable')) {
        radii = [0, 0, 0, 0];
      } else {
        radii = resolvePlainRadii(ownStyle, null, rawFirst, firstBox);
      }
    } else if (!ownStyle) {
      radii = resolvePlainRadii(null, null, rawFirst, firstBox);
    }

    let styleRow = HIT1_AUX_NONE;
    if (desc) {
      if (desc.kind === 'plain') desc.radius = radii;
      styleRow = appendStyleRow(styleRaw, desc, ctx, effVisHidden, effPtrNone);
    } else if (radii.some((r) => r > 0)) {
      const synthetic = analyzePlainStyle({});
      synthetic.radius = radii;
      styleRow = appendStyleRow(node, synthetic, ctx, effVisHidden, effPtrNone);
    }

    let transformRow = HIT1_AUX_NONE;
    if (distinctFromParent) {
      const transformSpec = resolveNodeTransform(node, rawFirst, ownStyle, desc, styleFallback, firstBox, null, sideTables);
      if (transformSpec) {
        transformRow = transformRows.length;
        transformRows.push(encodeTransformRow(transformSpec));
      }
    }

    const rowIndex = addRow(node, parentRow, HIT1_NODE_KIND_TEXT, HIT1_NODE_FLAG_TEXT, styleRow, boxStart, boxCount, transformRow);
    siblings.push(rowIndex);
  };

  const roots = rootNodesOf(doc);
  const rootCtx = { effVisHidden: false, effPtrNone: false, parentRawStyle: null };
  if (roots) {
    const rootRows = [];
    for (let i = 0; i < roots.length; i += 1) visit(roots[i], -1, 0, rootCtx, rootRows);
  }

  const n = rows.length;
  const childCount = childrenList.length;
  const styleCount = styleRows.length;
  const boxCount = boxRows.length;
  const transformCount = transformRows.length;
  const nodeOffset = HIT1_HEADER_WORDS;
  const childOffsetRaw = nodeOffset + n * HIT1_NODE_STRIDE_U32;
  const styleOffsetRaw = childOffsetRaw + childCount;
  const boxOffsetRaw = styleOffsetRaw + styleCount * HIT1_STYLE_STRIDE_U32;
  const transformOffsetRaw = boxOffsetRaw + boxCount * HIT1_BOX_STRIDE_U32;
  const total = transformOffsetRaw + transformCount * HIT1_TRANSFORM_STRIDE_U32;
  if (total > HIT1_MAX_WORDS) {
    throw new Hit1PackError(`hit1 pack: word limit ${HIT1_MAX_WORDS} exceeded (${total})`, HIT1_PACK_ERROR.WORD_LIMIT, { limit: HIT1_MAX_WORDS, total });
  }
  const childOffset = childCount === 0 ? 0 : childOffsetRaw;
  const styleOffset = styleCount === 0 ? 0 : styleOffsetRaw;
  const boxOffset = boxCount === 0 ? 0 : boxOffsetRaw;
  const transformOffset = transformCount === 0 ? 0 : transformOffsetRaw;

  const words = new Uint32Array(total);
  words[0] = HIT1_MAGIC;
  words[1] = HIT1_VERSION;
  words[2] = transformCount > 0 ? HIT1_FLAG_HAS_TRANSFORMS : 0;
  words[3] = total >>> 0;
  words[4] = n >>> 0;
  words[5] = nodeOffset;
  words[6] = childCount >>> 0;
  words[7] = childOffset;
  words[8] = styleCount >>> 0;
  words[9] = styleOffset;
  words[10] = boxCount >>> 0;
  words[11] = boxOffset;
  words[12] = transformCount >>> 0;
  words[13] = transformOffset;
  words[14] = 0;
  words[15] = 0;

  let nodeCursor = nodeOffset;
  for (let i = 0; i < n; i += 1) {
    const row = rows[i];
    words[nodeCursor] = row.parent >= 0 ? row.parent >>> 0 : HIT1_AUX_NONE;
    words[nodeCursor + 1] = row.childStart >>> 0;
    words[nodeCursor + 2] = row.childCount >>> 0;
    words[nodeCursor + 3] = row.nodeId >>> 0;
    words[nodeCursor + 4] = row.styleRow >>> 0;
    words[nodeCursor + 5] = row.boxStart >>> 0;
    words[nodeCursor + 6] = row.boxCount >>> 0;
    words[nodeCursor + 7] = row.kind >>> 0;
    words[nodeCursor + 8] = row.flags >>> 0;
    words[nodeCursor + 9] = row.transformRow >>> 0;
    nodeCursor += HIT1_NODE_STRIDE_U32;
  }
  if (childCount > 0) words.set(childrenList, childOffsetRaw);
  let styleCursor = styleOffsetRaw;
  for (let i = 0; i < styleCount; i += 1) {
    words.set(styleRows[i], styleCursor);
    styleCursor += HIT1_STYLE_STRIDE_U32;
  }
  let boxCursor = boxOffsetRaw;
  for (let i = 0; i < boxCount; i += 1) {
    words.set(boxRows[i], boxCursor);
    boxCursor += HIT1_BOX_STRIDE_U32;
  }
  let transformCursor = transformOffsetRaw;
  for (let i = 0; i < transformCount; i += 1) {
    words.set(transformRows[i], transformCursor);
    transformCursor += HIT1_TRANSFORM_STRIDE_U32;
  }

  return {
    words,
    nodes: nodesOut,
    nodeCount: n,
    styleCount,
    boxCount,
    transformCount,
    fingerprint: fingerprintWords(words),
  };
}

const PACKED_SCENE_MEMO_KEY = Symbol.for('audit.hit1-pack.memo');
const MEMO_MISS = { memoMiss: true };
const SCENE_MEMO_MAX_ENTRIES_PER_DOC = 8;
const nodeContribCache = new WeakMap();
const scenePackMemo = new WeakMap();

const PLAIN_STYLE_FIELDS = [
  'display', 'position', 'overflowX', 'overflowY', 'overflow-x', 'overflow-y', 'overflow',
  'zIndex', 'z-index', 'opacity', 'visibility', 'pointerEvents', 'pointer-events', 'isolation',
  'fontSize', 'borderRadius', 'border-radius', 'radius',
  'borderTopLeftRadius', 'border-top-left-radius',
  'borderTopRightRadius', 'border-top-right-radius',
  'borderBottomRightRadius', 'border-bottom-right-radius',
  'borderBottomLeftRadius', 'border-bottom-left-radius',
];
const RECT_FIELDS = ['x', 'y', 'width', 'w', 'height', 'h', 'left', 'top', 'right', 'bottom'];
const CLIP_FIELDS = ['clipRect', 'clip', 'overflowClip'];

const memoScratchNums = new Float64Array(8192);
const memoScratchTags = new Uint8Array(8192);
const memoScratchStr = new Array(2048).fill('');

function pushNum(buf, idx, tag, value) {
  buf.nums[idx] = value;
  buf.tags[idx] = tag;
  return idx + 1;
}

function pushValBuf(buf, v) {
  let idx = buf.pos;
  if (v === undefined || v === null) {
    if (idx + 1 >= 8192) throw MEMO_MISS;
    idx = pushNum(buf, idx, 0, 0);
  } else {
    const t = typeof v;
    if (t === 'number') {
      if (idx + 1 >= 8192) throw MEMO_MISS;
      idx = pushNum(buf, idx, 1, v);
    } else if (t === 'string') {
      if (idx + 3 >= 8192 || buf.strN >= 2048) throw MEMO_MISS;
      buf.tags[idx] = 2;
      buf.nums[idx] = 0;
      buf.str[buf.strN] = v;
      buf.tags[idx + 1] = 20;
      buf.nums[idx + 1] = buf.strN;
      buf.strN += 1;
      idx += 2;
    } else if (t === 'boolean') {
      if (idx + 1 >= 8192) throw MEMO_MISS;
      idx = pushNum(buf, idx, v ? 3 : 4, 0);
    } else {
      throw MEMO_MISS;
    }
  }
  buf.pos = idx;
}

function pushOriginBuf(buf, v) {
  if (v === undefined || v === null) return;
  if (typeof v === 'string' || typeof v === 'number') {
    pushValBuf(buf, v);
    return;
  }
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    if (v.length > 4) throw MEMO_MISS;
    if (buf.pos + 1 >= 8192) throw MEMO_MISS;
    buf.pos = pushNum(buf, buf.pos, 101, v.length >>> 0);
    for (let i = 0; i < v.length; i += 1) pushValBuf(buf, v[i]);
    return;
  }
  if (typeof v === 'object') {
    const x = v.x;
    const y = v.y;
    if (x !== undefined || y !== undefined) {
      if (buf.pos + 1 >= 8192) throw MEMO_MISS;
      buf.pos = pushNum(buf, buf.pos, 102, 0);
      pushValBuf(buf, x);
      pushValBuf(buf, y);
      return;
    }
  }
  throw MEMO_MISS;
}

function pushBoxValsBuf(buf, item) {
  if (!item || typeof item !== 'object') throw MEMO_MISS;
  pushValBuf(buf, item.x);
  pushValBuf(buf, item.y);
  pushValBuf(buf, item.width);
  pushValBuf(buf, item.w);
  pushValBuf(buf, item.height);
  pushValBuf(buf, item.h);
  pushValBuf(buf, item.left);
  pushValBuf(buf, item.top);
  pushValBuf(buf, item.right);
  pushValBuf(buf, item.bottom);
  const c0 = item.clipRect;
  const c1 = c0 !== undefined && c0 !== null ? c0 : item.clip;
  const clip = c1 !== undefined && c1 !== null ? c1 : item.overflowClip;
  if (clip !== undefined && clip !== null) {
    if (buf.pos + 1 >= 8192) throw MEMO_MISS;
    buf.pos = pushNum(buf, buf.pos, 110, 0);
    pushValBuf(buf, clip.x);
    pushValBuf(buf, clip.y);
    pushValBuf(buf, clip.width);
    pushValBuf(buf, clip.w);
    pushValBuf(buf, clip.height);
    pushValBuf(buf, clip.h);
    pushValBuf(buf, clip.left);
    pushValBuf(buf, clip.top);
    pushValBuf(buf, clip.right);
    pushValBuf(buf, clip.bottom);
  }
  pushValBuf(buf, item.localMatrix);
  pushValBuf(buf, item.transform);
  pushValBuf(buf, item.matrix);
  pushOriginBuf(buf, item.transformOrigin);
  pushOriginBuf(buf, item['transform-origin']);
  pushOriginBuf(buf, item.origin);
  for (let i = 14; i < PLAIN_STYLE_FIELDS.length; i += 1) pushValBuf(buf, item[PLAIN_STYLE_FIELDS[i]]);
  pushSideTableRowVals(buf, item, undefined);
}

function pushLayoutValsBuf(buf, raw) {
  if (!raw || typeof raw !== 'object') {
    if (buf.pos + 2 >= 8192) throw MEMO_MISS;
    buf.pos = pushNum(buf, buf.pos, 200, 0);
    return;
  }
  const lenProp = raw.length;
  const isList = Array.isArray(raw)
    || (typeof lenProp === 'number' && typeof raw.width !== 'number' && typeof raw.w !== 'number');
  if (!isList) {
    if (buf.pos + 1 >= 8192) throw MEMO_MISS;
    buf.pos = pushNum(buf, buf.pos, 201, 0);
    pushBoxValsBuf(buf, raw);
    return;
  }
  if (typeof raw.item === 'function') throw MEMO_MISS;
  const rawLen = Number(lenProp);
  const limit = Number.isFinite(rawLen) ? Math.min(Math.floor(rawLen), HIT1_MAX_BOXES) : 0;
  if (buf.pos + 2 >= 8192) throw MEMO_MISS;
  buf.pos = pushNum(buf, buf.pos, 202, limit);
  for (let i = 0; i < limit; i += 1) {
    const item = raw[i];
    if (item && typeof item === 'object') {
      if (buf.pos + 1 >= 8192) throw MEMO_MISS;
      buf.pos = pushNum(buf, buf.pos, 1, 1);
      pushBoxValsBuf(buf, item);
    } else {
      if (buf.pos + 1 >= 8192) throw MEMO_MISS;
      buf.pos = pushNum(buf, buf.pos, 0, 0);
    }
  }
}

function pushOneSideTableRow(buf, sideTables, ref, preferV2Table) {
  if (!Number.isFinite(ref) || ref < 0 || ref === 0xffffffff) return;
  if (!sideTables || typeof sideTables !== 'object') {
    buf.pos = pushNum(buf, buf.pos, 4, 0);
    return;
  }
  const lookup = (table, idx) => {
    if (!table) return undefined;
    if (Array.isArray(table) || ArrayBuffer.isView(table)) return table[idx];
    if (typeof table === 'function' || typeof table.get === 'function') throw MEMO_MISS;
    if (typeof table === 'object' && Object.prototype.hasOwnProperty.call(table, idx)) return table[idx];
    return undefined;
  };
  let row;
  if (preferV2Table) {
    row = lookup(sideTables.transforms, ref - 1);
    if (row === undefined || row === null) row = lookup(sideTables.transform, ref - 1);
  } else {
    row = lookup(sideTables.transform, ref);
    if (row === undefined || row === null) row = lookup(sideTables.transforms, ref);
  }
  if (row === undefined || row === null) {
    buf.pos = pushNum(buf, buf.pos, 4, 0);
    return;
  }
  buf.pos = pushNum(buf, buf.pos, 4, 1);
  if (typeof row === 'string' || typeof row === 'number') {
    pushValBuf(buf, row);
    return;
  }
  if (typeof row !== 'object') throw MEMO_MISS;
  if (Array.isArray(row) || ArrayBuffer.isView(row)) {
    if (row.length < 6) throw MEMO_MISS;
    for (let i = 0; i < 6; i += 1) pushValBuf(buf, row[i]);
    return;
  }
  const m = row.matrix !== undefined && row.matrix !== null ? row.matrix : row;
  if (Array.isArray(m) || ArrayBuffer.isView(m)) {
    for (let i = 0; i < 6; i += 1) pushValBuf(buf, m[i]);
    pushValBuf(buf, row.translatePercentX);
    pushValBuf(buf, row.translatePercentY);
    pushValBuf(buf, row.translatePercentCrossX);
    pushValBuf(buf, row.translatePercentCrossY);
    return;
  }
  pushValBuf(buf, m.a);
  pushValBuf(buf, m.b);
  pushValBuf(buf, m.c);
  pushValBuf(buf, m.d);
  pushValBuf(buf, m.tx !== undefined ? m.tx : m.e);
  pushValBuf(buf, m.ty !== undefined ? m.ty : m.f);
  pushValBuf(buf, row.translatePercentX);
  pushValBuf(buf, row.translatePercentY);
  pushValBuf(buf, row.translatePercentCrossX);
  pushValBuf(buf, row.translatePercentCrossY);
}

function pushSideTableRowVals(buf, styleRaw, sideTables) {
  if (typeof styleRaw.transform === 'number') pushOneSideTableRow(buf, sideTables, styleRaw.transform, false);
  if (typeof styleRaw.transformRef === 'number') pushOneSideTableRow(buf, sideTables, styleRaw.transformRef, false);
}

function pushStyleOriginAndSideBuf(buf, styleRaw, sideTables) {
  pushValBuf(buf, styleRaw.transform);
  pushValBuf(buf, styleRaw.transformRef);
  if (typeof styleRaw.transform === 'number' || typeof styleRaw.transformRef === 'number') {
    pushSideTableRowVals(buf, styleRaw, sideTables);
  }
  pushOriginBuf(buf, styleRaw.transformOrigin);
  pushOriginBuf(buf, styleRaw['transform-origin']);
  pushOriginBuf(buf, styleRaw.origin);
  const be = styleRaw.boxExtras;
  if (be && typeof be === 'object') {
    buf.pos = pushNum(buf, buf.pos, 1, 0);
    pushOriginBuf(buf, be.transformOrigin);
  } else {
    buf.pos = pushNum(buf, buf.pos, 0, 0);
  }
}

function pushStyleValsBuf(buf, styleRaw, sideTables) {
  if (!styleRaw || typeof styleRaw !== 'object') {
    buf.pos = pushNum(buf, buf.pos, 0, 0);
    return;
  }
  if (isV2StyleSource(styleRaw)) {
    const words = v2WordsOf(styleRaw);
    if (!words) throw MEMO_MISS;
    const ref = words[110] >>> 0;
    if (ref !== 0 && ref !== HIT1_AUX_NONE) {
      if (!sideTables || typeof sideTables !== 'object') {
        buf.pos = pushNum(buf, buf.pos, 4, 0);
      } else {
        const table = sideTables.transforms;
        if (table && (typeof table.get === 'function' || typeof table === 'function')) throw MEMO_MISS;
        pushOneSideTableRow(buf, { transforms: table }, ref, true);
      }
    }
    if (buf.pos + 130 >= 8192) throw MEMO_MISS;
    buf.pos = pushNum(buf, buf.pos, 1, 0);
    for (let i = 0; i < STYLE_RECORD_V2_STRIDE_WORDS; i += 1) {
      buf.nums[buf.pos] = words[i] >>> 0;
      buf.tags[buf.pos] = 30;
      buf.pos += 1;
    }
    pushValBuf(buf, styleRaw.fontSize);
    pushStyleOriginAndSideBuf(buf, styleRaw, sideTables);
    return;
  }
  if (isTypedStyleRow(styleRaw)) {
    buf.pos = pushNum(buf, buf.pos, 2, 0);
    pushValBuf(buf, styleRaw.fontSize);
    pushStyleOriginAndSideBuf(buf, styleRaw, sideTables);
    return;
  }
  buf.pos = pushNum(buf, buf.pos, 3, 0);
  for (let i = 0; i < PLAIN_STYLE_FIELDS.length; i += 1) pushValBuf(buf, styleRaw[PLAIN_STYLE_FIELDS[i]]);
  pushStyleOriginAndSideBuf(buf, styleRaw, sideTables);
}

function sameValList(buf, entry) {
  const n = buf.pos;
  if (entry.numLen !== n) return false;
  const en = entry.nums;
  const et = entry.tags;
  const enStr = entry.strIds;
  let sIdx = 0;
  for (let i = 0; i < n; i += 1) {
    if (et[i] !== buf.tags[i] || en[i] !== buf.nums[i]) return false;
    if (buf.tags[i] === 20) {
      if (enStr[sIdx] !== buf.nums[i]) return false;
      sIdx += 1;
    }
  }
  return entry.strIdsLen === buf.strN && sameStringRefs(entry.strs, buf.str, buf.strN);
}

function sameStringRefs(a, b, n) {
  for (let i = 0; i < n; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function snapshotValBuf(buf) {
  const strIds = [];
  for (let i = 0; i < buf.pos; i += 1) if (buf.tags[i] === 20) strIds.push(buf.nums[i]);
  return {
    nums: buf.nums.slice(0, buf.pos),
    tags: buf.tags.slice(0, buf.pos),
    numLen: buf.pos,
    strs: buf.str.slice(0, buf.strN),
    strIds: Int32Array.from(strIds),
    strIdsLen: strIds.length,
  };
}

function memoSideTablesSame(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return a.transform === b.transform && a.transforms === b.transforms;
}

function copyV2WordsSnapshot(styleRaw) {
  const words = v2WordsOf(styleRaw);
  if (!words) return null;
  const out = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  for (let i = 0; i < STYLE_RECORD_V2_STRIDE_WORDS; i += 1) out[i] = words[i] >>> 0;
  return out;
}

function memoV2WordsEqual(saved, current) {
  if (!saved) return true;
  if (!current) return false;
  for (let i = 0; i < STYLE_RECORD_V2_STRIDE_WORDS; i += 1) {
    if (saved[i] !== (current[i] >>> 0)) return false;
  }
  return true;
}

function packHit1Memo(doc, options = {}) {
  if (!doc || typeof doc !== 'object') return packHit1(doc, options);
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.getStyleRecordV2 !== undefined
    || opts.styleRecordV2SideTables !== undefined
    || opts.getStyleRecordV2SideTables !== undefined) {
    return packHit1(doc, opts);
  }
  try {
    return packHit1MemoInner(doc, opts);
  } catch (err) {
    if (err === MEMO_MISS) return packHit1(doc, opts);
    throw err;
  }
}

function packHit1MemoInner(doc, opts) {
  const customLayoutOf = typeof opts.getLayoutOf === 'function' ? opts.getLayoutOf : null;
  const styleOf = typeof opts.styleOf === 'function' ? opts.styleOf : null;
  const boxExtrasFn = typeof opts.boxExtrasOf === 'function'
    ? opts.boxExtrasOf
    : (typeof opts.getBoxExtras === 'function' ? opts.getBoxExtras : null);
  const sideTables = resolveSideTables(opts, doc);

  let docList = scenePackMemo.get(doc);
  if (!docList) {
    docList = [];
    scenePackMemo.set(doc, docList);
  }
  let entry = null;
  for (let i = 0; i < docList.length; i += 1) {
    const e = docList[i];
    if (e.getLayoutOf === customLayoutOf
      && e.styleOf === styleOf
      && e.boxExtrasOf === boxExtrasFn
      && memoSideTablesSame(e.sideTables, sideTables)) {
      entry = e;
      break;
    }
  }

  const fullPack = () => {
    const packed = packHit1(doc, opts);
    const fresh = {
      packed,
      getLayoutOf: customLayoutOf,
      styleOf,
      boxExtrasOf: boxExtrasFn,
      sideTables,
    };
    const oldIdx = entry ? docList.indexOf(entry) : -1;
    if (oldIdx >= 0) docList.splice(oldIdx, 1);
    docList.push(fresh);
    if (docList.length > SCENE_MEMO_MAX_ENTRIES_PER_DOC) docList.shift();
    entry = fresh;
    return packed;
  };

  if (!entry) return fullPack();

  const cached = entry.packed;
  const cw = cached.words;
  const nodeOffset = cw[5] >>> 0;
  const styleOffset = cw[9] >>> 0;
  const boxOffset = cw[11] >>> 0;
  const transformOffset = cw[13] >>> 0;

  const layoutFn = (node) => (customLayoutOf ? safeCall(() => customLayoutOf(node), null) : defaultHitLayoutOf(doc, node));
  const styleFn = (node) => {
    let provided;
    let usedProvider = false;
    if (styleOf) {
      usedProvider = true;
      provided = safeCall(() => styleOf(node), null);
    }
    const nodeV2 = safeGetProp(node, 'styleRecordV2');
    if (isV2StyleSource(nodeV2) && (!usedProvider || provided === nodeV2)) return nodeV2;
    if (!usedProvider) {
      const inline = safeGetProp(node, 'style');
      if (inline && typeof inline === 'object') return inline;
      return null;
    }
    return provided;
  };

  const memoScratch = { nums: memoScratchNums, tags: memoScratchTags, str: memoScratchStr, pos: 0, strN: 0 };
  const styleCache = new Map();
  const styleParts = [];
  const boxParts = [];
  const transformParts = [];
  const nodeParts = [];
  const childRowsOut = [];
  const onPath = new Set();
  let visited = 0;
  let ok = true;

  const pushStyle = (styleRaw, effVisHidden, effPtrNone, rowOverride, synthetic) => {
    const cacheOwner = synthetic ? null : styleRaw;
    const key = (effVisHidden ? 1 : 0) | (effPtrNone ? 2 : 0);
    let perStyle = styleCache.get(cacheOwner);
    if (!perStyle) {
      perStyle = new Map();
      styleCache.set(cacheOwner, perStyle);
    }
    const hit = perStyle.get(key);
    if (hit !== undefined) return hit;
    const row = rowOverride || (desc.kind === 'v2'
      ? (desc.downcast ? downcastV2Row(desc.words) : copyV2Row(desc.words))
      : encodeMappedStyleRow(desc, effVisHidden, effPtrNone));
    const idx = styleParts.length;
    styleParts.push(row);
    perStyle.set(key, idx);
    return idx;
  };

  const computeSelf = (node, kind, ctx, styleRaw, desc, rawLayout) => {
    const isText = kind === 'text';
    const tag = isText ? '' : tagLowerOf(node);
    const effVisHidden = desc && desc.explicitVisHidden !== null ? desc.explicitVisHidden : ctx.effVisHidden;
    const effPtrNone = desc && desc.explicitPtrNone !== null ? desc.explicitPtrNone : ctx.effPtrNone;
    const childCtx = { effVisHidden, effPtrNone, parentRawStyle: styleRaw };

    if (desc && desc.displayNone) {
      const row = desc.kind === 'v2' ? (desc.downcast ? downcastV2Row(desc.words) : copyV2Row(desc.words)) : encodeMappedStyleRow(desc, effVisHidden, effPtrNone);
      return { mode: 1, kind: isText ? HIT1_NODE_KIND_TEXT : HIT1_NODE_KIND_ELEMENT, flags: isText ? HIT1_NODE_FLAG_TEXT : 0, styleRaw, row, effVisHidden, effPtrNone, synthetic: false, prebuiltBoxes: null, tRow: null, ctx };
    }
    if (!isText && desc && desc.displayContents) {
      const row = desc.kind === 'v2' ? (desc.downcast ? downcastV2Row(desc.words) : copyV2Row(desc.words)) : encodeMappedStyleRow(desc, effVisHidden, effPtrNone);
      return { mode: 2, kind: HIT1_NODE_KIND_ELEMENT, flags: 0, styleRaw, row, effVisHidden, effPtrNone, synthetic: false, prebuiltBoxes: null, tRow: null, ctx: childCtx };
    }

    const extracted = extractBoxes(rawLayout);
    if (isText && (!extracted || extracted.boxes.length === 0)) return { mode: 0 };
    const boxes = extracted ? extracted.boxes : null;
    const rawFirst = extracted ? extracted.rawFirst : null;
    const extras = !isText && boxExtrasFn ? safeCall(() => boxExtrasFn(node), null) : null;
    const extrasObj = extras && typeof extras === 'object' ? extras : null;

    let flags = isText ? HIT1_NODE_FLAG_TEXT : 0;
    if (!isText) {
      if (isHiddenNode(node, tag)) {
        flags |= HIT1_NODE_FLAG_HIDDEN_ATTR;
        if (tag === 'input') flags |= HIT1_NODE_FLAG_HIDDEN_INPUT;
      }
      if (NEVER_RENDERED_TAGS.has(tag)) flags |= HIT1_NODE_FLAG_DISPLAY_NONE;
      if (desc) {
        if (desc.isolation) flags |= HIT1_NODE_FLAG_STACKING_ISOLATION;
        if (desc.kind === 'plain' && desc.transformCtxFlag) flags |= HIT1_NODE_FLAG_STACKING_TRANSFORM;
      }
    }

    const firstBox = boxes ? boxes[0] : null;
    let radii = [0, 0, 0, 0];
    if (firstBox && styleRaw && typeof styleRaw === 'object') {
      if (!(desc && (desc.kind === 'v2' || desc.kind === 'typed-unreadable'))) {
        radii = resolvePlainRadii(styleRaw, isText ? null : extrasObj, rawFirst, firstBox);
      }
    } else if (firstBox && !styleRaw) {
      radii = resolvePlainRadii(null, isText ? null : extrasObj, rawFirst, firstBox);
    }

    const prebuiltBoxes = [];
    if (boxes) {
      let accepted = 0;
      for (let i = 0; i < boxes.length; i += 1) {
        const tmp = [];
        if (packBoxRow(0, accepted, boxes[i], tmp)) {
          tmp[0][1] = accepted >>> 0;
          prebuiltBoxes.push(tmp[0]);
          accepted += 1;
        }
      }
    }
    if (isText && prebuiltBoxes.length === 0) return { mode: 0 };

    let row = null;
    let synthetic = false;
    if (desc) {
      if (desc.kind === 'plain') desc.radius = radii;
      row = desc.kind === 'v2' ? (desc.downcast ? downcastV2Row(desc.words) : copyV2Row(desc.words)) : encodeMappedStyleRow(desc, effVisHidden, effPtrNone);
    } else if (radii.some((r) => r > 0)) {
      synthetic = true;
      const syn = analyzePlainStyle({});
      syn.radius = radii;
      row = encodeMappedStyleRow(syn, effVisHidden, effPtrNone);
    }

    let tRow = null;
    const distinct = !isText || (styleRaw !== null && styleRaw !== undefined && styleRaw !== ctx.parentRawStyle);
    if (firstBox && distinct) {
      const spec = resolveNodeTransform(node, rawFirst, styleRaw, desc, null, firstBox, extrasObj, sideTables);
      if (spec) tRow = encodeTransformRow(spec);
    }

    return {
      mode: 3,
      kind: isText ? HIT1_NODE_KIND_TEXT : HIT1_NODE_KIND_ELEMENT,
      flags,
      styleRaw,
      row,
      synthetic,
      effVisHidden,
      effPtrNone,
      prebuiltBoxes,
      tRow,
      ctx: isText ? ctx : childCtx,
    };
  };

  const visit = (node, parentRow, depth, ctx, siblings) => {
    if (!ok || !node || typeof node !== 'object') return;
    if (depth > HIT1_MAX_CHAIN_DEPTH || visited >= HIT1_MAX_VISITED || onPath.has(node)) return;
    visited += 1;
    if (nodeParts.length >= HIT1_MAX_NODES) { ok = false; return; }
    const nt = safeGetProp(node, 'nodeType');
    if (nt === 9 || nt === 11) {
      const idx = emitNodeRow(node, parentRow, HIT1_NODE_KIND_DOCUMENT, 0, HIT1_AUX_NONE, 0, 0, HIT1_AUX_NONE);
      if (idx < 0) return;
      siblings.push(idx);
      visitChildren(node, idx, depth, ctx);
    } else if (nt === 8) {
      const idx = emitNodeRow(node, parentRow, HIT1_NODE_KIND_COMMENT, 0, HIT1_AUX_NONE, 0, 0, HIT1_AUX_NONE);
      if (idx < 0) return;
      siblings.push(idx);
    } else if (nt === 3) {
      visitMemoElement(node, parentRow, depth, ctx, siblings, 'text');
    } else if (nt === 1) {
      const tag = tagLowerOf(node);
      if (tag === 'template') {
        const idx = emitNodeRow(node, parentRow, HIT1_NODE_KIND_ELEMENT, HIT1_NODE_FLAG_DISPLAY_NONE, HIT1_AUX_NONE, 0, 0, HIT1_AUX_NONE);
        if (idx < 0) return;
        siblings.push(idx);
        return;
      }
      visitMemoElement(node, parentRow, depth, ctx, siblings, 'element');
    }
  };

  const emitNodeRow = (node, parentRow, kind, flags, styleRow, boxStart, bCount, transformRow) => {
    const index = nodeParts.length;
    if (index >= cached.nodeCount || cached.nodes[index] !== node) { ok = false; return -1; }
    const row = [parentRow, 0, 0, index, styleRow, boxStart, bCount, kind, flags, transformRow];
    nodeParts.push(row);
    return index;
  };

  const visitMemoElement = (node, parentRow, depth, ctx, siblings, kind) => {
    const styleRaw = styleFn(node);
    const preDesc = analyzeStyleSource(styleRaw);
    const displayNone = !!(preDesc && preDesc.displayNone);
    const rawLayout = displayNone ? null : layoutFn(node);
    memoScratch.pos = 0;
    memoScratch.strN = 0;
    if (kind === 'element') {
      const tag = tagLowerOf(node);
      memoScratch.pos = pushNum(memoScratch, memoScratch.pos, 400, 0);
      pushValBuf(memoScratch, tag);
      memoScratch.pos = pushNum(memoScratch, memoScratch.pos, 401, isHiddenNode(node, tag) ? 1 : 0);
    }
    pushStyleValsBuf(memoScratch, styleRaw, sideTables);
    pushValBuf(memoScratch, node.localMatrix);
    pushValBuf(memoScratch, node.transform);
    pushValBuf(memoScratch, node.matrix);
    pushOriginBuf(memoScratch, node.transformOrigin);
    pushOriginBuf(memoScratch, node['transform-origin']);
    pushOriginBuf(memoScratch, node.origin);
    pushLayoutValsBuf(memoScratch, rawLayout);
    if (kind === 'element') {
      const extras = !displayNone && boxExtrasFn ? safeCall(() => boxExtrasFn(node), null) : null;
      if (extras && typeof extras === 'object') {
        memoScratch.pos = pushNum(memoScratch, memoScratch.pos, 1, 1);
        pushBoxValsBuf(memoScratch, extras);
      } else {
        memoScratch.pos = pushNum(memoScratch, memoScratch.pos, 0, 0);
      }
    }
    const ctxKey = (ctx.effVisHidden ? 1 : 0) | (ctx.effPtrNone ? 2 : 0) | (kind === 'text' ? (ctx.parentRawStyle === styleRaw ? 4 : 8) : 0);

    let variants = nodeContribCache.get(node);
    if (!variants) {
      variants = [];
      nodeContribCache.set(node, variants);
    }
    let found = null;
    for (let i = 0; i < variants.length; i += 1) {
      const v = variants[i];
      if (v.kind === kind
        && v.styleRaw === styleRaw
        && v.ctxKey === ctxKey
        && v.layoutOf === customLayoutOf
        && v.boxExtrasFn === boxExtrasFn
        && sameValList(memoScratch, v.snap)) {
        found = v;
        break;
      }
    }

    let self;
    if (found && memoV2WordsEqual(found.v2Words, isV2StyleSource(styleRaw) ? v2WordsOf(styleRaw) : null)) {
      self = found.self;
    } else {
      self = computeSelf(node, kind, ctx, styleRaw, preDesc, rawLayout);
      const nextV = {
        kind,
        styleRaw,
        ctxKey,
        layoutOf: customLayoutOf,
        boxExtrasFn,
        snap: snapshotValBuf(memoScratch),
        v2Words: isV2StyleSource(styleRaw) ? copyV2WordsSnapshot(styleRaw) : null,
        self,
      };
      variants[0] = nextV;
    }

    if (self.mode === 0) return;
    let styleRow = HIT1_AUX_NONE;
    if (self.row) {
      const owner = self.synthetic ? node : self.styleRaw;
      styleRow = pushStyle(owner, self.effVisHidden, self.effPtrNone, self.row, self.synthetic);
    }

    const nodeRowIndex = nodeParts.length;
    const boxStart = boxParts.length;
    let bCount = 0;
    if (self.prebuiltBoxes) {
      for (let i = 0; i < self.prebuiltBoxes.length; i += 1) {
        const copy = new Uint32Array(HIT1_BOX_STRIDE_U32);
        copy.set(self.prebuiltBoxes[i]);
        copy[0] = nodeRowIndex >>> 0;
        boxParts.push(copy);
        bCount += 1;
      }
    }

    let transformRow = HIT1_AUX_NONE;
    if (self.tRow) {
      transformRow = transformParts.length;
      transformParts.push(self.tRow);
    }

    const rowIndex = emitNodeRow(node, parentRow, self.kind, self.flags, styleRow, boxStart, bCount, transformRow);
    if (rowIndex < 0) return;
    siblings.push(rowIndex);
    if (self.mode === 2 || self.mode === 3) visitChildren(node, rowIndex, depth, self.ctx);
  };

  const visitChildren = (node, parentRow, depth, ctx) => {
    if (!ok) return;
    const snapshot = snapshotChildNodes(node);
    if (!snapshot || onPath.has(node)) return;
    onPath.add(node);
    try {
      const childRows = [];
      for (let i = 0; i < snapshot.length && ok; i += 1) visit(snapshot[i], parentRow, depth + 1, ctx, childRows);
      if (!ok) return;
      const start = childRowsOut.length;
      for (let i = 0; i < childRows.length; i += 1) childRowsOut.push(childRows[i]);
      nodeParts[parentRow][1] = start;
      nodeParts[parentRow][2] = childRows.length;
    } finally {
      onPath.delete(node);
    }
  };

  const roots = rootNodesOf(doc);
  const rootRows = [];
  if (roots) {
    for (let i = 0; i < roots.length && ok; i += 1) {
      visit(roots[i], -1, 0, { effVisHidden: false, effPtrNone: false, parentRawStyle: null }, rootRows);
    }
  }

  if (!ok
    || nodeParts.length !== cached.nodeCount
    || styleParts.length !== cached.styleCount
    || boxParts.length !== cached.boxCount
    || transformParts.length !== cached.transformCount
    || childRowsOut.length !== (cw[6] >>> 0)) {
    return fullPack();
  }

  // Exact packHit1 layout math: zero-section offsets collapse to 0 in the header.
  const n = nodeParts.length;
  const childCount = childRowsOut.length;
  const styleCount = styleParts.length;
  const boxCount = boxParts.length;
  const transformCount = transformParts.length;
  const childOffsetRaw = nodeOffset + n * HIT1_NODE_STRIDE_U32;
  const styleOffsetRaw = childOffsetRaw + childCount;
  const boxOffsetRaw = styleOffsetRaw + styleCount * HIT1_STYLE_STRIDE_U32;
  const transformOffsetRaw = boxOffsetRaw + boxCount * HIT1_BOX_STRIDE_U32;
  const total = transformOffsetRaw + transformCount * HIT1_TRANSFORM_STRIDE_U32;
  if (total !== cw.length) return fullPack();
  const childOff = childCount === 0 ? 0 : childOffsetRaw;
  const styleOff = styleCount === 0 ? 0 : styleOffsetRaw;
  const boxOff = boxCount === 0 ? 0 : boxOffsetRaw;
  const transformOff = transformCount === 0 ? 0 : transformOffsetRaw;

  const candidate = new Uint32Array(total);
  candidate[0] = HIT1_MAGIC;
  candidate[1] = HIT1_VERSION;
  candidate[2] = transformCount > 0 ? HIT1_FLAG_HAS_TRANSFORMS : 0;
  candidate[3] = total >>> 0;
  candidate[4] = n >>> 0;
  candidate[5] = nodeOffset;
  candidate[6] = childCount >>> 0;
  candidate[7] = childOff;
  candidate[8] = styleCount >>> 0;
  candidate[9] = styleOff;
  candidate[10] = boxCount >>> 0;
  candidate[11] = boxOff;
  candidate[12] = transformCount >>> 0;
  candidate[13] = transformOff;
  candidate[14] = 0;
  candidate[15] = 0;

  let cur = nodeOffset;
  for (let i = 0; i < n; i += 1) {
    const r = nodeParts[i];
    candidate[cur] = r[0] >= 0 ? r[0] >>> 0 : HIT1_AUX_NONE;
    candidate[cur + 1] = r[1] >>> 0;
    candidate[cur + 2] = r[2] >>> 0;
    candidate[cur + 3] = r[3] >>> 0;
    candidate[cur + 4] = r[4] >>> 0;
    candidate[cur + 5] = r[5] >>> 0;
    candidate[cur + 6] = r[6] >>> 0;
    candidate[cur + 7] = r[7] >>> 0;
    candidate[cur + 8] = r[8] >>> 0;
    candidate[cur + 9] = r[9] >>> 0;
    cur += HIT1_NODE_STRIDE_U32;
  }
  if (childCount > 0) candidate.set(childRowsOut, childOffsetRaw);
  cur = styleOffsetRaw;
  for (let i = 0; i < styleCount; i += 1) {
    candidate.set(styleParts[i], cur);
    cur += HIT1_STYLE_STRIDE_U32;
  }
  cur = boxOffsetRaw;
  for (let i = 0; i < boxCount; i += 1) {
    candidate.set(boxParts[i], cur);
    cur += HIT1_BOX_STRIDE_U32;
  }
  cur = transformOffsetRaw;
  for (let i = 0; i < transformCount; i += 1) {
    candidate.set(transformParts[i], cur);
    cur += HIT1_TRANSFORM_STRIDE_U32;
  }

  for (let i = 0; i < total; i += 1) {
    if (candidate[i] !== cw[i]) return fullPack();
  }
  return cached;
}

Object.defineProperty(packHit1, PACKED_SCENE_MEMO_KEY, {
  value: packHit1Memo,
  enumerable: false,
  configurable: false,
  writable: false,
});
