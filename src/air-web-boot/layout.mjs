/**
 * Layout feedback provider for the boot VirtualDocument.
 *
 * air-input hit testing and VElement clientWidth/clientHeight/client rects read geometry
 * through `doc._layoutProvider` (and nodes' `_layoutRect()`). Boot attaches a provider that
 * returns AIR1 runtime layout boxes:
 *
 * - One shared VirtualDocument: the AIR1 runtime lays out the same nodes the boot `doc`
 *   exposes. When the assembly runtime exposes `getLayoutBox(node)` / `layoutBoxes()` (M547),
 *   box lookups query the runtime directly with the same node; otherwise `attachAssembly`
 *   wraps `assembly.layoutEngine.layoutTree` and captures the returned
 *   `{ nodes: Map<node, box> }` snapshot into a WeakMap keyed by that same node (the
 *   fallback when the runtime query is unavailable or throws).
 * - Every capture replaces the previous box snapshot so nodes omitted from a later layout
 *   pass (for example `display: none` subtrees) never keep stale geometry.
 * - `invalidateBoxes()` clears the snapshot (boot calls it on host resize before the
 *   synchronous layout refresh, so no stale pre-resize rectangles survive) and stamps a
 *   generation: runtime box queries are refused until a runtime layout pass captures fresh
 *   boxes or a flush succeeds, so pre-invalidate runtime boxes are never served (M1414).
 * - `options.flushGeometry(node)` (optional, boot wires the synchronous sync+layout path):
 *   M1414 — when a rect read sees a dirty live document (`doc.hasPendingDirty()`), a
 *   runtime layout map invalidated by `invalidateBoxes()`, or a connected non-`display:none`
 *   node with no box, the callback runs at most once per dirty generation (repeated reads
 *   in one batch are coalesced; a new mutation or `invalidateBoxes()` bumps the generation).
 *   Reentrant reads from inside an active flush/frame never recurse; a refused flush is not
 *   counted as flushed so a later read can retry once the frame finishes.
 * - Until a layout snapshot exists (or for script-created nodes outside the serialized
 *   assembly HTML), the provider falls back to an injected `fallback(node)` layout function
 *   and finally to a viewport-sized rect for the root elements (documentElement/body).
 * - Engine/runtime boxes are document coordinates at scroll 0; the rects handed
 *   to DOM geometry (`getBoundingClientRect`, hit testing) are viewport
 *   coordinates (M1271). `getRect` therefore maps every captured/runtime box
 *   through the live viewport scroll (`{scrollX,scrollY}` or
 *   `{scrollLeft,scrollTop}`): in-flow and absolute boxes shift by the scroll
 *   offset, `position:fixed` boxes (and fixed subtrees) pass through
 *   unchanged, and `position:sticky` boxes additionally apply their stuck
 *   displacement from the M845 `result.sticky` side band via the runtime
 *   sticky math. At scroll 0 (or with no scroll fields) rects are returned
 *   byte-identical to the captured boxes.
 * - `attachAssembly` also forwards the resolver-backed side-channel layout
 *   hooks (`getAspectRatio` / `getVerticalAlign` / `getFlexStyle` /
 *   `getAlignSelf` / `getAlignContent` / `getFlexOrder` / `getTableStyle` /
 *   `getTableSpan`, M926) into every direct `layoutTree` call it captures:
 *   boot's initial layout pass drives the raw engine with only
 *   `getStyleRecord`/`measureTextRun`, so without this forwarding the
 *   no-slot properties (`aspect-ratio`, `vertical-align`, flex
 *   align/order, table style/span) would be silently dropped on that path
 *   even though the assembly wrapper forwards them on frame renders.
 *   Explicit per-call hooks always win; the resolver hooks are read from
 *   `assembly.layoutHooks` when present, otherwise rebuilt from
 *   `assembly.styleResolver` via the layout-options adapter.
 *
 * Pure JS, no host globals, no Node imports.
 */

import { createResolverLayoutHooks } from '../air-assembly/layout-options.mjs';
import { DISPLAY } from '../air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_REV1_WORD,
  STYLE_V2_WORD,
} from '../air-contracts/style-record-v2.mjs';

// M926: side-channel layoutOption hooks that carry computed values with no
// StyleRecord slot. The assembly wrapper injects these per frame render;
// boot's direct engine pass (runInitialLayout) supplies only
// getStyleRecord/measureTextRun, so the capturing wrapper below forwards
// them here as well. Explicit per-call hooks always win.
const SIDE_CHANNEL_HOOKS = [
  'getAspectRatio',
  'getVerticalAlign',
  'getFlexStyle',
  'getAlignSelf',
  'getAlignContent',
  'getFlexOrder',
  'getTableStyle',
  'getTableSpan',
];

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveSideChannelHooks(assembly) {
  if (!assembly || typeof assembly !== 'object') return null;
  try {
    const supplied = assembly.layoutHooks;
    if (isPlainRecord(supplied)) {
      const present = SIDE_CHANNEL_HOOKS.some((name) => typeof supplied[name] === 'function');
      if (present) return supplied;
    }
  } catch {
    // Fall through to rebuilding from the resolver below.
  }
  try {
    const resolver = assembly.styleResolver;
    if (resolver && typeof resolver === 'object') {
      const hooks = createResolverLayoutHooks(resolver, {});
      if (SIDE_CHANNEL_HOOKS.some((name) => typeof hooks[name] === 'function')) return hooks;
    }
  } catch {
    // Hook resolution must never break layout capture.
  }
  return null;
}

function withSideChannelHooks(ctx, hooks) {
  if (!hooks || !isPlainRecord(ctx)) return ctx;
  let out = null;
  for (const name of SIDE_CHANNEL_HOOKS) {
    if (typeof hooks[name] !== 'function') continue;
    if (typeof ctx[name] === 'function') continue;
    if (!out) out = { ...ctx };
    const hook = hooks[name];
    // Resolver hooks accept (node, viewport); engine hooks take (node).
    // Bind the call viewport when the context carries one, mirroring
    // buildLayoutCallContext in layout-options.mjs.
    const viewport = out.viewport;
    out[name] = viewport !== undefined
      ? (node) => hook(node, viewport)
      : (node) => hook(node);
  }
  return out || ctx;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function tagOf(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node._tagLower === 'string' && node._tagLower) return node._tagLower.toLowerCase();
  return String(node.tagName || node.nodeName || '').toLowerCase();
}

// M1271: position classification for the document->viewport rect mapping.
// Engine boxes carry no position of their own, so the feeding node is
// classified from its style record (POSITION enum, mirrored from
// air-contracts), a plain `{ position }` style object, or a cssText string.
const POSITION_KEYWORDS = ['static', 'relative', 'absolute', 'fixed', 'sticky'];

function positionKeywordOfValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const index = Math.trunc(value);
    return index >= 0 && index < POSITION_KEYWORDS.length ? POSITION_KEYWORDS[index] : null;
  }
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (POSITION_KEYWORDS.includes(text)) return text;
    if (/^[0-4]$/.test(text)) return POSITION_KEYWORDS[Number(text)];
  }
  return null;
}

function isStyleRecordLikeForPosition(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) return true;
  return Boolean(raw.f32 && raw.u32 && typeof raw.f32.length === 'number');
}

// StyleRecord v2 (128-word) rows: position lives at v2 word 2 as a 1-based
// enum code (0 unset, static=1..sticky=5) and display at word 1 (rev1+ word
// 120 displayOverride). M492 (S6-5d): v1 slot reads were deleted; a legacy
// 80-word record has no v2 row, so position reads yield null (callers keep
// the default static shift) and the display check yields false (not hidden).
function styleRecordWordLength(raw) {
  try {
    if (raw instanceof ArrayBuffer) return Math.floor(raw.byteLength / 4);
    if (ArrayBuffer.isView(raw)) {
      return typeof raw.length === 'number' ? raw.length : Math.floor(raw.byteLength / 4);
    }
    if (raw && typeof raw === 'object' && raw.u32 && typeof raw.u32.length === 'number') {
      return raw.u32.length;
    }
  } catch { return 0; }
  return 0;
}

function isV2StyleRecord(raw) {
  return !!raw && typeof raw === 'object'
    && styleRecordWordLength(raw) >= STYLE_RECORD_V2_STRIDE_WORDS;
}

function v2WordsOf(raw) {
  try {
    if (raw instanceof ArrayBuffer) {
      if (raw.byteLength < STYLE_RECORD_V2_STRIDE_WORDS * 4) return null;
      return new Uint32Array(raw, 0, STYLE_RECORD_V2_STRIDE_WORDS);
    }
    if (ArrayBuffer.isView(raw)) {
      if (raw instanceof Uint32Array) {
        return raw.length >= STYLE_RECORD_V2_STRIDE_WORDS
          ? raw.subarray(0, STYLE_RECORD_V2_STRIDE_WORDS) : null;
      }
      if (raw.byteLength >= STYLE_RECORD_V2_STRIDE_WORDS * 4) {
        return new Uint32Array(raw.buffer, raw.byteOffset, STYLE_RECORD_V2_STRIDE_WORDS);
      }
      return null;
    }
    if (raw && typeof raw === 'object' && raw.u32 && typeof raw.u32.length === 'number'
      && raw.u32.length >= STYLE_RECORD_V2_STRIDE_WORDS) {
      return raw.u32;
    }
  } catch { return null; }
  return null;
}

function v2PositionKeyword(words) {
  const code = words[STYLE_V2_WORD.POSITION] >>> 0;
  if (code === 0) return 'static';
  if (code > 5) return null;
  return positionKeywordOfValue(code - 1);
}

function v2DisplayIsNone(words) {
  const rev = words[STYLE_V2_WORD.SCHEMA_REV] >>> 0;
  if (rev >= 1 && rev <= 3 && (words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] >>> 0) === 1) return true;
  return (words[STYLE_V2_WORD.DISPLAY] >>> 0) === 1;
}

function recordPositionKeyword(record) {
  if (!record || typeof record !== 'object') return null;
  if (isStyleRecordLikeForPosition(record)) {
    if (isV2StyleRecord(record)) {
      const words = v2WordsOf(record);
      if (words) return v2PositionKeyword(words);
    }
    // Legacy 80-word record without a v2 row: no position slot is read
    // (documented non-v1 default -> null, callers apply the static shift).
    return null;
  }
  if (record.position !== undefined) return positionKeywordOfValue(record.position);
  if (record.POSITION !== undefined) return positionKeywordOfValue(record.POSITION);
  return null;
}

function cssTextPositionKeyword(text) {
  if (typeof text !== 'string') return null;
  const match = /(?:^|;)\s*position\s*:\s*([a-z-]+)/i.exec(text);
  return match ? positionKeywordOfValue(match[1]) : null;
}

function nodeDirectPositionKeyword(node) {
  if (!node || typeof node !== 'object') return null;
  try {
    const direct = positionKeywordOfValue(node.computedPosition)
      || positionKeywordOfValue(node._position);
    if (direct) return direct;
    const fromRecord = recordPositionKeyword(node.styleRecordV2)
      || recordPositionKeyword(node.styleRecord)
      || recordPositionKeyword(node._styleRecord)
      || recordPositionKeyword(node.record);
    if (fromRecord) return fromRecord;
    const style = node.style;
    if (typeof style === 'string') {
      const parsed = cssTextPositionKeyword(style);
      if (parsed) return parsed;
    } else if (style && typeof style === 'object') {
      const fromStyle = positionKeywordOfValue(style.position);
      if (fromStyle) return fromStyle;
      if (typeof style.getPropertyValue === 'function') {
        try {
          const queried = positionKeywordOfValue(style.getPropertyValue('position'));
          if (queried) return queried;
        } catch { /* fall through to cssText */ }
      }
      if (typeof style.cssText === 'string') {
        const parsed = cssTextPositionKeyword(style.cssText);
        if (parsed) return parsed;
      }
    }
    const computed = node.computedStyle;
    if (computed && typeof computed === 'object') {
      const fromComputed = positionKeywordOfValue(computed.position);
      if (fromComputed) return fromComputed;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Normalize a raw layout box / DOMRect-like / array rect into
 * `{ x, y, width, height, left, top, right, bottom, clipRect }` (logical CSS px).
 * Returns null for invalid/negative dimensions.
 */
export function normalizeRectOutput(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let x = null; let y = null; let width = null; let height = null;
  if (Array.isArray(raw)) {
    if (raw.length < 4) return null;
    x = finite(raw[0]);
    y = finite(raw[1]);
    width = finite(raw[2]);
    height = finite(raw[3]);
  } else {
    const left = finite(raw.left);
    const top = finite(raw.top);
    const right = finite(raw.right);
    const bottom = finite(raw.bottom);
    const rawX = finite(raw.x);
    const rawY = finite(raw.y);
    const rawW = finite(raw.width) !== null ? finite(raw.width) : finite(raw.w);
    const rawH = finite(raw.height) !== null ? finite(raw.height) : finite(raw.h);
    width = rawW !== null ? rawW : (left !== null && right !== null ? right - left : null);
    height = rawH !== null ? rawH : (top !== null && bottom !== null ? bottom - top : null);
    x = left !== null ? left : (rawX !== null ? rawX : (right !== null && width !== null ? right - width : null));
    y = top !== null ? top : (rawY !== null ? rawY : (bottom !== null && height !== null ? bottom - height : null));
  }
  if (x === null || y === null || width === null || height === null) return null;
  if (width < 0 || height < 0) return null;
  const out = {
    x,
    y,
    width,
    height,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    clipRect: null,
  };
  if (!Array.isArray(raw)) {
    const clipRaw = raw.clipRect !== undefined && raw.clipRect !== null
      ? raw.clipRect
      : (raw.clip !== undefined && raw.clip !== null ? raw.clip : null);
    if (clipRaw !== null) {
      const clip = normalizeRectOutput(clipRaw);
      if (clip) out.clipRect = { x: clip.x, y: clip.y, width: clip.width, height: clip.height };
    }
  }
  return out;
}

function copyRect(rect) {
  if (!rect) return null;
  const out = {
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    clipRect: rect.clipRect ? { ...rect.clipRect } : null,
  };
  return out;
}

// M1271: window scroll offsets from the live viewport object. Accepts the
// runtime's `{ scrollX, scrollY }` spelling and the alias pair
// `{ scrollLeft, scrollTop }`; non-finite fields read as 0.
function viewportScrollOffsets(vp) {
  if (!vp || typeof vp !== 'object') return { x: 0, y: 0 };
  const pick = (...values) => {
    for (const value of values) {
      const num = typeof value === 'number' ? value : Number(value);
      if (Number.isFinite(num)) return num === 0 ? 0 : num;
    }
    return 0;
  };
  return {
    x: pick(vp.scrollX, vp.scrollLeft),
    y: pick(vp.scrollY, vp.scrollTop),
  };
}

// M1271: translate a document-space rect into viewport space by (dx, dy),
// refreshing the derived edges. The clipRect is document-space geometry
// (ancestor padding boxes) and moves with the same delta; a null clipRect
// (fixed boxes escape ancestor clipping) stays null.
function shiftRect(rect, dx, dy) {
  if (!rect || (dx === 0 && dy === 0)) return rect;
  const out = copyRect(rect);
  out.x = rect.x + dx;
  out.y = rect.y + dy;
  out.left = out.x;
  out.top = out.y;
  out.right = out.x + out.width;
  out.bottom = out.y + out.height;
  if (rect.clipRect) {
    out.clipRect = {
      x: rect.clipRect.x + dx,
      y: rect.clipRect.y + dy,
      width: rect.clipRect.width,
      height: rect.clipRect.height,
    };
  }
  return out;
}

function rectsFromProviderResult(result) {
  if (result === null || result === undefined) return null;
  if (Array.isArray(result)) {
    return result.length > 0 ? normalizeRectOutput(result[0]) : null;
  }
  if (typeof result === 'object') {
    if (Array.isArray(result.clientRects) || Array.isArray(result.rects)) {
      const list = result.clientRects || result.rects;
      return list.length > 0 ? normalizeRectOutput(list[0]) : null;
    }
    return normalizeRectOutput(result);
  }
  return null;
}

function callFallback(fallback, node, doc) {
  if (!fallback) return null;
  try {
    if (typeof fallback === 'function') {
      return rectsFromProviderResult(fallback(node, doc));
    }
    if (typeof fallback === 'object') {
      for (const method of ['getRect', 'query', 'getBoundingClientRect']) {
        if (typeof fallback[method] === 'function') {
          return rectsFromProviderResult(fallback[method].call(fallback, node));
        }
      }
      for (const method of ['getClientRects', 'clientRects', 'getRects', 'rects']) {
        if (typeof fallback[method] === 'function') {
          const list = fallback[method].call(fallback, node);
          if (Array.isArray(list) && list.length > 0) return normalizeRectOutput(list[0]);
          return null;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function iterableLayoutMap(result) {
  if (!result || typeof result !== 'object') return null;
  if (result instanceof Map) return result;
  if (result.nodes instanceof Map) return result.nodes;
  if (result.boxes instanceof Map) return result.boxes;
  if (result.layouts instanceof Map) return result.layouts;
  return null;
}

// M1414: runtime layout passes carry the runtime layout context (`styleOf` and the
// `dirtyNodes` hint array); direct engine passes (boot initial layout, test harnesses)
// carry only viewport/getStyleRecord. Only runtime passes prove the runtime's own
// layout map was refreshed alongside the captured snapshot.
function isRuntimeLayoutContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return false;
  return typeof ctx.styleOf === 'function' || Array.isArray(ctx.dirtyNodes);
}

function displayIsNoneValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value) === DISPLAY.NONE;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    return text === 'none' || text === '0';
  }
  return false;
}

function hasHiddenMarker(node) {
  try {
    if (node.hidden === true || node._hidden === true) return true;
    if (node._attrs && typeof node._attrs.has === 'function' && node._attrs.has('hidden')) return true;
    if (typeof node.getAttribute === 'function' && node.getAttribute('hidden') !== null) return true;
  } catch {
    // Attribute probes are best effort.
  }
  return false;
}

function nodeSelfDisplayNone(node) {
  if (hasHiddenMarker(node)) return true;
  for (const candidate of [node.styleRecordV2, node.styleRecord, node._styleRecord, node.record]) {
    if (!candidate || typeof candidate !== 'object') continue;
    if (isStyleRecordLikeForPosition(candidate)) {
      try {
        if (isV2StyleRecord(candidate)) {
          const words = v2WordsOf(candidate);
          if (words && v2DisplayIsNone(words)) return true;
        }
        // Legacy 80-word record without a v2 row: no display slot is read
        // (documented non-v1 default -> not display:none).
      } catch {
        // Ignore malformed records.
      }
    } else if (displayIsNoneValue(candidate.display) || displayIsNoneValue(candidate.DISPLAY)) {
      return true;
    }
  }
  const style = node.style;
  if (typeof style === 'string') {
    if (/(?:^|;)\s*display\s*:\s*none\b/i.test(style)) return true;
  } else if (style && typeof style === 'object') {
    if (displayIsNoneValue(style.display)) return true;
    try {
      if (typeof style.getPropertyValue === 'function' && displayIsNoneValue(style.getPropertyValue('display'))) return true;
    } catch {
      // Ignore getter failures.
    }
    if (typeof style.cssText === 'string' && /(?:^|;)\s*display\s*:\s*none\b/i.test(style.cssText)) return true;
  }
  const computed = node.computedStyle;
  if (computed && typeof computed === 'object' && displayIsNoneValue(computed.display)) return true;
  return false;
}

function nodeIsConnectedToDocument(node, doc) {
  let cur = node;
  let hops = 0;
  while (cur && typeof cur === 'object' && hops < 200000) {
    hops += 1;
    if (cur === doc) return true;
    if (cur.nodeType === 9) return true;
    const parent = cur.parentNode;
    if (!parent || typeof parent !== 'object' || parent === cur) return false;
    cur = parent;
  }
  return false;
}

function nodeIsDisplayNoneSubtree(node) {
  let cur = node;
  let hops = 0;
  while (cur && typeof cur === 'object' && hops < 200000) {
    hops += 1;
    if (cur.nodeType === 9) break;
    if (cur.nodeType === 1 || cur.nodeType === 11 || cur.nodeType === undefined) {
      if (nodeSelfDisplayNone(cur)) return true;
    }
    const parent = cur.parentNode;
    if (!parent || typeof parent !== 'object' || parent === cur) break;
    cur = parent;
  }
  return false;
}

// M1271: sticky displacement math (M846 two-sided stick lines + clamp CB),
// copied from the runtime paint path so this module keeps its allowed
// import surface (air-contracts only). Semantics mirror
// normalizeStickyMeta/computeStickyDisplacement in the runtime paint layer:
// margin-box insets, far-side lines against the scroller viewport size,
// lead-wins ordering, empty CB range cancels sticking on that axis.
function stickyFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stickyRectOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 4) return null;
    const x = stickyFinite(Number(raw[0]));
    const y = stickyFinite(Number(raw[1]));
    const w = stickyFinite(Number(raw[2]));
    const h = stickyFinite(Number(raw[3]));
    if (x === null || y === null || w === null || h === null) return null;
    return { x, y, w: Math.max(0, w), h: Math.max(0, h) };
  }
  const x = stickyFinite(Number(raw.x !== undefined ? raw.x : raw.left));
  const y = stickyFinite(Number(raw.y !== undefined ? raw.y : raw.top));
  const wRaw = raw.w !== undefined ? raw.w : raw.width;
  const hRaw = raw.h !== undefined ? raw.h : raw.height;
  const w = stickyFinite(Number(wRaw));
  const h = stickyFinite(Number(hRaw));
  if (x === null || y === null || w === null || h === null) return null;
  return { x, y, w: Math.max(0, w), h: Math.max(0, h) };
}

function normalizeStickyMetaLocal(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const box = stickyRectOf(raw.box || raw);
  if (!box) return null;
  const insetsRaw = raw.insets && typeof raw.insets === 'object' ? raw.insets : raw;
  const marginsRaw = raw.margins && typeof raw.margins === 'object' ? raw.margins : null;
  const cbContentBox = stickyRectOf(raw.cbContentBox || raw.clampCb || raw.cb || null);
  const insetNum = (value) => {
    if (value === undefined || value === null || value === false) return null;
    return stickyFinite(Number(value));
  };
  return {
    box,
    margins: {
      top: marginsRaw ? (stickyFinite(Number(marginsRaw.top)) ?? 0) : 0,
      right: marginsRaw ? (stickyFinite(Number(marginsRaw.right)) ?? 0) : 0,
      bottom: marginsRaw ? (stickyFinite(Number(marginsRaw.bottom)) ?? 0) : 0,
      left: marginsRaw ? (stickyFinite(Number(marginsRaw.left)) ?? 0) : 0,
    },
    insets: {
      top: insetNum(insetsRaw.top),
      right: insetNum(insetsRaw.right),
      bottom: insetNum(insetsRaw.bottom),
      left: insetNum(insetsRaw.left),
    },
    cbContentBox,
  };
}

function computeStickyDisplacementLocal(meta, scroll, viewportSize) {
  const m = meta && typeof meta === 'object' && meta.box ? meta : normalizeStickyMetaLocal(meta);
  if (!m) return { dx: 0, dy: 0 };
  const scrollX = stickyFinite(Number(scroll.scrollX !== undefined ? scroll.scrollX : scroll.scrollLeft)) ?? 0;
  const scrollY = stickyFinite(Number(scroll.scrollY !== undefined ? scroll.scrollY : scroll.scrollTop)) ?? 0;
  const vw = stickyFinite(Number(viewportSize.w !== undefined ? viewportSize.w : viewportSize.width)) ?? 0;
  const vh = stickyFinite(Number(viewportSize.h !== undefined ? viewportSize.h : viewportSize.height)) ?? 0;
  const box = m.box;
  const margins = m.margins || { top: 0, right: 0, bottom: 0, left: 0 };
  const insets = m.insets || { top: null, right: null, bottom: null, left: null };
  const hasX = insets.left !== null || insets.right !== null;
  const hasY = insets.top !== null || insets.bottom !== null;
  let stuckX = box.x;
  let stuckY = box.y;
  if (hasX) {
    const flowX = box.x - scrollX;
    let viewX = flowX;
    if (insets.left !== null) viewX = Math.max(viewX, insets.left + margins.left);
    if (insets.right !== null) {
      const rightLine = vw - insets.right - margins.right - box.w;
      viewX = Math.min(viewX, rightLine);
      if (insets.left !== null && viewX < insets.left + margins.left) viewX = Math.max(flowX, insets.left + margins.left);
    }
    const cb = m.cbContentBox;
    if (cb) {
      const cbMinX = cb.x - scrollX + margins.left;
      const cbMaxX = cb.x + cb.w - scrollX - margins.right - box.w;
      if (cbMinX > cbMaxX) viewX = flowX;
      else viewX = Math.min(Math.max(viewX, cbMinX), cbMaxX);
    }
    stuckX = viewX + scrollX;
  }
  if (hasY) {
    const flowY = box.y - scrollY;
    let viewY = flowY;
    if (insets.top !== null) viewY = Math.max(viewY, insets.top + margins.top);
    if (insets.bottom !== null) {
      const bottomLine = vh - insets.bottom - margins.bottom - box.h;
      viewY = Math.min(viewY, bottomLine);
      if (insets.top !== null && viewY < insets.top + margins.top) viewY = Math.max(flowY, insets.top + margins.top);
    }
    const cb = m.cbContentBox;
    if (cb) {
      const cbMinY = cb.y - scrollY + margins.top;
      const cbMaxY = cb.y + cb.h - scrollY - margins.bottom - box.h;
      if (cbMinY > cbMaxY) viewY = flowY;
      else viewY = Math.min(Math.max(viewY, cbMinY), cbMaxY);
    }
    stuckY = viewY + scrollY;
  }
  return {
    dx: stuckX - box.x === 0 ? 0 : stuckX - box.x,
    dy: stuckY - box.y === 0 ? 0 : stuckY - box.y,
  };
}

/**
 * Create the boot layout feedback manager.
 * @param {{ doc: object, getViewport: () => {width:number,height:number,dpr?:number,scrollX?:number,scrollY?:number,scrollLeft?:number,scrollTop?:number}, fallback?: any }} options
 */
export function createLayoutFeedback(options = {}) {
  const doc = options.doc || null;
  const getViewport = typeof options.getViewport === 'function'
    ? options.getViewport
    : () => ({ width: 800, height: 600, dpr: 1 });
  const fallback = options.fallback !== undefined && options.fallback !== null ? options.fallback : null;
  const flushGeometry = typeof options.flushGeometry === 'function' ? options.flushGeometry : null;

  let boxes = new WeakMap();
  const previousProvider = doc ? doc._layoutProvider : null;
  let attached = false;
  let engineBinding = null;
  let runtimeBinding = null;
  let runtimeBoxesCache = null;
  // M1414: invalidateBoxes() stamps runtime box queries stale until a runtime layout pass
  // captures fresh boxes or a flushGeometry call succeeds, so pre-invalidate runtime boxes
  // are never served. Dirty generation coalesces rect-read flushes; a new live-doc dirty
  // transition or invalidateBoxes() bumps it.
  let runtimeBoxesStale = false;
  let dirtyGeneration = 0;
  let lastFlushedGeneration = -1;
  let docDirtyTracked = false;
  let flushing = false;
  // M1271: M845 sticky side band from the latest captured layout result
  // (node -> raw meta). Keyed by the shared document node, like `boxes`;
  // cleared with every capture so stale sticky geometry never survives a
  // layout pass.
  let stickyMetas = new WeakMap();
  // M1271: position classifications cached per node and cleared with every
  // capture (records read directly from the same node's stamped styleRecord).
  let positionCache = new WeakMap();
  // M1271: viewport object captured at the last layout pass (see
  // safeViewport). Null until the first capture.
  let capturedViewport = null;
  const stats = { captures: 0, boxes: 0, providerCalls: 0, hits: 0, runtimeHits: 0, runtimeQueries: 0, fallbackHits: 0, rootFallback: 0, misses: 0, geometryFlushCalls: 0, geometryFlushes: 0, geometryFlushRejected: 0 };

  function captureLayoutResult(result, ctxViewport, captureOptions) {
    runtimeBoxesCache = null;
    if (captureOptions && captureOptions.runtimePass === true) runtimeBoxesStale = false;
    // M1271: pin the scroll offsets for this pass from the layout
    // context viewport when the caller supplies one (the wrapped
    // layoutTree forwards ctx.viewport). This module NEVER calls the
    // injected getViewport() during capture or rect queries: boot's
    // getViewport (readLiveViewport) re-reads the host size and
    // refreshes safe-area insets mid-frame, which collapses explicit
    // boot viewports to the host default (observed: root bg
    // 1000x900 -> 640x480, and a sync-dispose resize race swallowed).
    // Direct captures without a context viewport keep the previously
    // pinned offsets; until the first engine pass pins one, scroll
    // reads as 0 (safeViewport sentinel). invalidateBoxes() likewise
    // keeps the pin so a resize-driven invalidation does not force a
    // host re-read mid-dispatch.
    if (ctxViewport && typeof ctxViewport === 'object'
      && Number.isFinite(ctxViewport.width) && Number.isFinite(ctxViewport.height)) {
      capturedViewport = ctxViewport;
    }
    const nextBoxes = new WeakMap();
    const nextSticky = new WeakMap();
    if (result && typeof result === 'object' && result.sticky instanceof Map) {
      for (const [node, meta] of result.sticky.entries()) {
        if (node && typeof node === 'object' && meta && typeof meta === 'object') {
          nextSticky.set(node, meta);
        }
      }
    }
    stickyMetas = nextSticky;
    positionCache = new WeakMap();
    let map = iterableLayoutMap(result);
    let count = 0;
    if (map) {
      for (const [node, raw] of map.entries()) {
        if (!node || typeof node !== 'object') continue;
        const rect = normalizeRectOutput(raw);
        if (!rect) continue;
        nextBoxes.set(node, rect);
        count += 1;
      }
    } else if (Array.isArray(result)) {
      for (const entry of result) {
        if (!entry || typeof entry !== 'object') continue;
        const node = entry.node || entry.element || null;
        const raw = entry.box || entry.rect || entry;
        if (!node || typeof node !== 'object') continue;
        const rect = normalizeRectOutput(raw);
        if (!rect) continue;
        nextBoxes.set(node, rect);
        count += 1;
      }
    }
    boxes = nextBoxes;
    stats.captures += 1;
    stats.boxes += count;
    return count;
  }

  function invalidateBoxes() {
    boxes = new WeakMap();
    stickyMetas = new WeakMap();
    positionCache = new WeakMap();
    // capturedViewport deliberately kept (see captureLayoutResult): boot
    // invalidates on host resize immediately before the synchronous
    // layout refresh, and re-reading the host viewport there races the
    // resize itself. The next engine pass re-pins it from its context.
    runtimeBoxesCache = null;
    // M1414: pre-invalidate runtime layout boxes stay refused until a runtime pass
    // captures fresh boxes or flushGeometry succeeds.
    runtimeBoxesStale = runtimeBinding !== null;
    dirtyGeneration += 1;
    return true;
  }

  function observeDocDirty() {
    let dirty = false;
    if (doc && typeof doc.hasPendingDirty === 'function') {
      try {
        dirty = doc.hasPendingDirty() === true;
      } catch {
        dirty = false;
      }
    }
    if (dirty && !docDirtyTracked) {
      docDirtyTracked = true;
      dirtyGeneration += 1;
    } else if (!dirty) {
      docDirtyTracked = false;
    }
    return dirty;
  }

  function isConnectedRenderable(node) {
    if (!node || typeof node !== 'object') return false;
    const type = node.nodeType;
    if (type === 9 || type === 11) return false;
    if (!nodeIsConnectedToDocument(node, doc)) return false;
    return !nodeIsDisplayNoneSubtree(node);
  }

  // M1414: run the injected flush at most once per dirty generation. Successful flushes
  // are coalesced for the rest of the generation; a refused flush (reentrant frame) is
  // not stamped so a later read after the frame can retry once.
  function runGeometryFlush(node) {
    if (!flushGeometry || flushing) return false;
    if (lastFlushedGeneration === dirtyGeneration) return false;
    flushing = true;
    let outcome;
    try {
      stats.geometryFlushCalls += 1;
      outcome = flushGeometry(node);
    } catch {
      outcome = false;
    } finally {
      flushing = false;
    }
    if (outcome === false) {
      stats.geometryFlushRejected += 1;
      return false;
    }
    stats.geometryFlushes += 1;
    lastFlushedGeneration = dirtyGeneration;
    runtimeBoxesStale = false;
    runtimeBoxesCache = null;
    // Re-sample live dirty state: when the flush cleared the document, a later mutation
    // starts a new dirty generation even without an intervening clean read. When dirty
    // state survives the flush (refused/partial), keep it tracked so reads do not loop.
    let stillDirty = false;
    if (doc && typeof doc.hasPendingDirty === 'function') {
      try {
        stillDirty = doc.hasPendingDirty() === true;
      } catch {
        stillDirty = false;
      }
    }
    docDirtyTracked = stillDirty;
    return true;
  }

  function rootFallback(node) {
    if (!doc) return null;
    if (node === doc || node === doc.documentElement || node === doc.body) {
      // Baseline behavior for the miss path only: root rects size from the
      // live viewport (stub engines without a capture context rely on
      // this). Captured hits never reach here, so the mid-frame
      // readLiveViewport side effects cannot fire during a layout pass.
      const vp = getViewport();
      const width = vp && Number.isFinite(vp.width) && vp.width > 0 ? vp.width : 0;
      const height = vp && Number.isFinite(vp.height) && vp.height > 0 ? vp.height : 0;
      stats.rootFallback += 1;
      return {
        x: 0, y: 0, width, height, left: 0, top: 0, right: width, bottom: height, clipRect: null,
      };
    }
    return null;
  }

  function queryRuntimeBox(target) {
    if (!runtimeBinding || !target || typeof target !== 'object') return { available: false, rect: null };
    if (runtimeBoxesStale) return { available: false, rect: null };
    if (runtimeBinding.getLayoutBox) {
      try {
        return { available: true, rect: normalizeRectOutput(runtimeBinding.getLayoutBox(target)) };
      } catch {
        return { available: false, rect: null };
      }
    }
    if (runtimeBinding.layoutBoxes) {
      try {
        if (runtimeBoxesCache === null) runtimeBoxesCache = runtimeBinding.layoutBoxes();
        const map = runtimeBoxesCache;
        if (!map || typeof map.get !== 'function') return { available: false, rect: null };
        return { available: true, rect: normalizeRectOutput(map.get(target)) };
      } catch {
        runtimeBoxesCache = null;
        return { available: false, rect: null };
      }
    }
    return { available: false, rect: null };
  }

  // M1271: classify a (live, target) node pair for the rect mapping. The
  // node's own position wins; an assembly counterpart with no record falls
  // back to the retained resolver record. Ancestor walk only answers the
  // fixed question (fixed subtrees ride the viewport); sticky displacement
  // is applied only to the sticky node itself and its subtree via the side
  // band, composed outer-first like the runtime paint path.
  function positionKeywordOf(node, target) {
    const direct = nodeDirectPositionKeyword(node);
    if (direct) return direct;
    if (target && target !== node) {
      const fromTarget = nodeDirectPositionKeyword(target);
      if (fromTarget) return fromTarget;
    }
    const fromResolver = resolverPositionKeywordOf(target, node);
    if (fromResolver) return fromResolver;
    return null;
  }

  // M1271: cached position classifications (node -> keyword). The resolver
  // stamps `styleRecord` directly on the shared document nodes, so this reads
  // only records already computed by boot's own passes (styleRecord /
  // _styleRecord / record) or an inline style declaration — no resolver cache
  // peek and no on-demand resolve at a foreign viewport. Classification is
  // only consulted when the window scroll is non-zero, and only `fixed` (or
  // an ancestor's) changes the mapping — a miss lands on the plain shift.
  function resolverPositionKeywordOf(target, node) {
    try {
      for (const candidate of [target, node]) {
        if (!candidate || typeof candidate !== 'object') continue;
        if (positionCache.has(candidate)) {
          const hit = positionCache.get(candidate);
          if (hit) return hit;
          continue;
        }
        const keyword = recordPositionKeyword(candidate.styleRecord)
          || recordPositionKeyword(candidate._styleRecord)
          || recordPositionKeyword(candidate.record);
        positionCache.set(candidate, keyword);
        if (keyword) return keyword;
      }
    } catch {
      return null;
    }
    return null;
  }

  // M1271: the viewport pinned at the last layout pass, used ONLY for
  // scroll offsets. This module never calls the injected getViewport():
  // boot's getViewport (readLiveViewport) re-reads the host size and
  // refreshes safe-area insets (invalidating the resolver cache) on
  // every call, which must never happen from a capture or a rect query
  // (observed: explicit 1000x900 boot viewport collapsing to the
  // 640x480 host default mid-frame, and a sync-dispose-during-init
  // resize race being swallowed). Before the first engine pass pins a
  // viewport, scroll reads as 0 — the pre-M1271 behavior. Dimensions
  // are only trusted from the pinned context viewport (positive size);
  // the sticky far-side lines degenerate safely without one (see
  // stickyDisplacementOf).
  function safeViewport() {
    return capturedViewport;
  }

  // M1271: does this node live inside a position:fixed subtree rooted at or
  // above itself? Fixed boxes are laid out against the viewport by the
  // engine, so neither they nor their descendants move with window scroll.
  // The walk stops at the document root and is hop-bounded.
  function isInFixedSubtree(node, target) {
    let hops = 0;
    for (const start of [node, target]) {
      if (!start || typeof start !== 'object') continue;
      let cur = start;
      while (cur && typeof cur === 'object' && hops <= 200000) {
        hops += 1;
        if (positionKeywordOf(cur, cur) === 'fixed') return true;
        const parent = cur.parentNode;
        if (!parent || typeof parent !== 'object' || parent === cur) break;
        if (parent.nodeType === 9) break;
        cur = parent;
      }
    }
    return false;
  }

  // M1271: sticky displacement (document space) for a node, summed
  // outer-first over every sticky ancestor-or-self with side-band meta —
  // the same composition the runtime paint path applies. Returns null when
  // nothing sticks so the common path stays a plain scroll shift.
  function stickyDisplacementOf(node, target, scroll, vp) {
    const metaOf = (candidate) => {
      if (!candidate || typeof candidate !== 'object') return null;
      const hit = stickyMetas.get(candidate);
      if (hit) return hit;
      if (target && target !== candidate && candidate === node) return stickyMetas.get(target) || null;
      return null;
    };
    // Far-side (bottom/right) stick lines size against the scroller
    // viewport. The captured viewport dimensions are only trusted when a
    // real context viewport was pinned (positive size); otherwise the
    // stick lines degenerate to the flow position (0 size keeps the
    // far line at/below the flow edge for in-flow boxes) — lead-side
    // (top/left) sticking, the common case, is size-independent.
    const viewportSize = {
      w: vp && Number.isFinite(vp.width) && vp.width > 0 ? vp.width : 0,
      h: vp && Number.isFinite(vp.height) && vp.height > 0 ? vp.height : 0,
    };
    let dx = 0;
    let dy = 0;
    let found = false;
    let hops = 0;
    let cur = node;
    while (cur && typeof cur === 'object' && hops <= 200000) {
      hops += 1;
      const meta = metaOf(cur);
      if (meta) {
        try {
          const normalized = normalizeStickyMetaLocal(meta);
          if (normalized) {
            const disp = computeStickyDisplacementLocal(normalized, { scrollX: scroll.x, scrollY: scroll.y }, viewportSize);
            if (disp.dx !== 0 || disp.dy !== 0) {
              dx += disp.dx;
              dy += disp.dy;
              found = true;
            }
          }
        } catch {
          // One malformed sticky record never breaks rect queries.
        }
      }
      const parent = cur.parentNode;
      if (!parent || typeof parent !== 'object' || parent === cur) break;
      if (parent.nodeType === 9) break;
      cur = parent;
    }
    return found ? { dx, dy } : null;
  }

  // M1271: map a document-space rect into viewport space for one node.
  // Fixed subtrees pass through; sticky subtrees shift by -scroll plus
  // their stuck displacement (net effect inside computeStickyDisplacement:
  // stuck document position minus scroll); everything else shifts by the
  // scroll offset only. Zero scroll short-circuits to the captured rect.
  //
  // Fixed classification channels, in order: the sticky side band (a
  // captured result.sticky entry proves `position: sticky`, never fixed),
  // the node's own/ancestor attached records or inline style, and — for
  // serialized assembly nodes with neither — the absence of a side-band
  // entry cannot prove fixedness, so those nodes take the plain shift.
  // That is exact whenever getViewport() reports no scroll (boot's
  // viewport objects today), and correct for fixed boxes under scroll
  // whenever the fixed node carries an attached record/inline style or a
  // fixed ancestor does.
  function toViewportRect(node, target, rect) {
    if (!rect) return null;
    const vp = safeViewport();
    const scroll = viewportScrollOffsets(vp);
    if (scroll.x === 0 && scroll.y === 0) return copyRect(rect);
    if (isInFixedSubtree(node, target)) return copyRect(rect);
    const disp = stickyDisplacementOf(node, target, scroll, vp);
    if (disp) return shiftRect(rect, disp.dx - scroll.x, disp.dy - scroll.y);
    return shiftRect(rect, -scroll.x, -scroll.y);
  }

  function getRect(node) {
    stats.providerCalls += 1;
    if (!node || typeof node !== 'object') return null;
    const target = node;
    const docDirty = observeDocDirty();
    const runtimeStale = runtimeBinding !== null && runtimeBoxesStale;
    let geometryFlushTried = false;
    if (flushGeometry && (docDirty || runtimeStale)) {
      geometryFlushTried = true;
      runGeometryFlush(node);
    }
    let captured = boxes.get(target);
    if (runtimeBinding && !runtimeBoxesStale) {
      const queried = queryRuntimeBox(target);
      if (queried.available) {
        stats.runtimeQueries += 1;
        if (queried.rect) {
          stats.hits += 1;
          stats.runtimeHits += 1;
          const rect = copyRect(queried.rect);
          if (!rect.clipRect && captured && captured.clipRect) {
            rect.clipRect = { ...captured.clipRect };
          }
          return toViewportRect(node, target, rect);
        }
      }
    }
    if (captured) {
      stats.hits += 1;
      return toViewportRect(node, target, copyRect(captured));
    }
    // M1414: no box found for a connected, rendered node — run one bounded flush
    // (newly appended nodes / late style changes) and re-read before falling back.
    if (flushGeometry && !geometryFlushTried && !flushing && isConnectedRenderable(node) && runGeometryFlush(node)) {
      captured = boxes.get(target);
      if (runtimeBinding && !runtimeBoxesStale) {
        const queried = queryRuntimeBox(target);
        if (queried.available) {
          stats.runtimeQueries += 1;
          if (queried.rect) {
            stats.hits += 1;
            stats.runtimeHits += 1;
            const rect = copyRect(queried.rect);
            if (!rect.clipRect && captured && captured.clipRect) {
              rect.clipRect = { ...captured.clipRect };
            }
            return toViewportRect(node, target, rect);
          }
        }
      }
      if (captured) {
        stats.hits += 1;
        return toViewportRect(node, target, copyRect(captured));
      }
    }
    const fb = callFallback(fallback, node, doc);
    if (fb) {
      stats.fallbackHits += 1;
      return copyRect(fb);
    }
    const root = rootFallback(node);
    if (root) return root;
    stats.misses += 1;
    return null;
  }

  function provider(node) {
    return getRect(node);
  }

  function attach() {
    if (attached || !doc) return false;
    doc._layoutProvider = provider;
    attached = true;
    return true;
  }

  function attachAssembly(assembly) {
    if (!assembly || typeof assembly !== 'object') return 0;
    const runtime = assembly.runtime;
    if (runtime && typeof runtime === 'object'
      && (typeof runtime.getLayoutBox === 'function' || typeof runtime.layoutBoxes === 'function')) {
      runtimeBinding = {
        getLayoutBox: typeof runtime.getLayoutBox === 'function' ? (node) => runtime.getLayoutBox(node) : null,
        layoutBoxes: typeof runtime.layoutBoxes === 'function' ? () => runtime.layoutBoxes() : null,
      };
    } else {
      runtimeBinding = null;
    }
    runtimeBoxesCache = null;
    runtimeBoxesStale = false;
    // M1271: a host describe runtime may carry the sticky side band on the
    // assembly itself (same shape as the engine result); adopt it until the
    // next captured layout pass replaces it.
    const assemblySticky = assembly.sticky;
    if (assemblySticky instanceof Map && assemblySticky.size > 0) {
      const nextSticky = new WeakMap();
      for (const [node, meta] of assemblySticky.entries()) {
        if (node && typeof node === 'object' && meta && typeof meta === 'object') {
          nextSticky.set(node, meta);
        }
      }
      stickyMetas = nextSticky;
    }
    const engine = assembly.layoutEngine;
    const sideChannelHooks = resolveSideChannelHooks(assembly);
    if (!engineBinding && engine && typeof engine.layoutTree === 'function') {
      const original = engine.layoutTree;
      const wrapped = function layoutTreeCapturing(rootNode, ctx) {
        let effectiveCtx = ctx;
        try {
          effectiveCtx = withSideChannelHooks(ctx, sideChannelHooks);
        } catch {
          effectiveCtx = ctx;
        }
        const result = original.call(engine, rootNode, effectiveCtx);
        try {
          // M1271: pin scroll offsets from the viewport this layout pass
          // actually used (ctx.viewport, already normalized by the
          // caller). Never read the injected getViewport() here — see
          // captureLayoutResult.
          captureLayoutResult(
            result,
            effectiveCtx && typeof effectiveCtx === 'object' ? effectiveCtx.viewport : null,
            { runtimePass: isRuntimeLayoutContext(effectiveCtx) },
          );
        } catch {
          // Capture failures never break layout.
        }
        return result;
      };
      try {
        engine.layoutTree = wrapped;
        engineBinding = { engine, original, wrapped };
      } catch {
        engineBinding = null;
      }
    }
    return 0;
  }

  function detach() {
    runtimeBinding = null;
    runtimeBoxesCache = null;
    runtimeBoxesStale = false;
    flushing = false;
    docDirtyTracked = false;
    stickyMetas = new WeakMap();
    positionCache = new WeakMap();
    capturedViewport = null;
    if (engineBinding) {
      try {
        if (engineBinding.engine.layoutTree === engineBinding.wrapped) {
          engineBinding.engine.layoutTree = engineBinding.original;
        }
      } catch {
        // Best-effort restore.
      }
      engineBinding = null;
    }
    if (attached && doc) {
      if (doc._layoutProvider === provider) {
        doc._layoutProvider = previousProvider === undefined ? null : previousProvider;
      }
      attached = false;
    }
  }

  return {
    provider,
    getRect,
    captureLayoutResult,
    invalidateBoxes,
    attach,
    attachAssembly,
    detach,
    isAttached: () => attached,
    getStats() {
      return { ...stats, attached, runtimeQuery: runtimeBinding !== null };
    },
  };
}
