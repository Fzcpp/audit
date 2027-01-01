/**
 * Background layer geometry + conic procedural params (M854, follow-up to
 * M836 G10/G11).
 *
 * The style resolver parses `background-image` into layer metadata but does
 * not resolve the `background-size` / `background-position` /
 * `background-repeat` / `background-origin` / `background-clip` longhands,
 * and the frozen render-plan gradient record/shader only encode linear and
 * radial kinds, so a `conic-gradient` layer stays metadata-only (M709/M724
 * adapter). This module supplies the missing assembly-side consumption:
 *
 * - `resolveBackgroundGeometry(effective, ctx)` parses the five longhand
 *   comma lists from a resolver computed-style `effective` map into
 *   per-layer symbolic geometry (CSS list cycling: a shorter list repeats).
 *   Lengths stay symbolic (`{ value, unit, expression? }` from
 *   `parseLength`) so percentages resolve against the positioning area at
 *   tile time, not against the viewport.
 * - `resolveLayerTileRects(box, geom, insets, natural)` resolves one
 *   layer's background positioning/painting areas and tile rectangles
 *   (repeat / no-repeat / space / round on each axis, clipped to the
 *   painting area). Returns null when the geometry needs no tiling (the
 *   caller keeps the legacy full-box paint) or would exceed
 *   `MAX_BACKGROUND_TILES`.
 * - `conicProceduralParams(gradient)` normalizes a resolver conic gradient
 *   record into renderable procedural parameters (`from` angle, `at`
 *   center tokens, repeating flag, stop ramp with CSS fixup) for plan
 *   consumers. The frozen shader has no conic kind, so the plan keeps the
 *   layer metadata-only; the params are the renderable contract a future
 *   conic shader/tessellation consumes.
 * - `applyBackgroundGeometryToPlan(plan, infoByKey, opts)` rewrites a
 *   render plan at the assembly draw boundary: paintable single/image
 *   layers with explicit geometry become tile quads in the resolved
 *   rectangles, conic mirror layers gain `procedural` params, and
 *   conic-only nodes gain a mirror entry. Item indexes in boxes/images/
 *   textRuns/mirror are remapped; the caller repacks.
 * - `applyKernelBackgroundGeometryToPlan(plan, opts)` (M460) is the
 *   kernel-row consumer: when the draw view carries the render-plan
 *   `abi-v10` `plan.bgGeometry` rows (M452, stride 24 f32), it validates
 *   them fail-closed and rewrites tile items + mirror from the kernel
 *   tileRect / areaRect / imageRect / repeat / clip / origin rows instead
 *   of re-deriving geometry from the style resolver. Conic procedural
 *   params still come from `infoByKey.conic`; malformed or ambiguous rows
 *   return `invalid` / `fallback` so the caller keeps the JS oracle path.
 *
 * M935 (spec-math wave): exported pure helpers `resolveBackgroundSizePx`
 * (cover/contain aspect-preserving scale; single-value size means width
 * with auto height, which for gradients without an intrinsic ratio is the
 * positioning-area height; both-auto resolves to the natural size when
 * known), `resolveBackgroundPositionPx` (the CSS percentage formula
 * (area - image) * pct, keyword offsets included), and
 * `resolveLayerImageGeometry` (one layer's positioning area, image size,
 * and positioned origin rect). `applyBackgroundGeometryToPlan` also
 * stamps each emitted layer's `backgroundRepeat` ({x, y}) alongside
 * `backgroundGeometry`, so repeat flags survive onto plan mirror records
 * for paintable, conic, and synthesized conic-only layers alike.
 *
 * M1456 (geometry convergence wave): the `<bg-position>` / `<bg-size>`
 * grammar and conic `at <position>` center parsing delegate to the bound
 * value core adapter (`parseBackgroundPosition`, `parseBackgroundSize`,
 * `parseBackgroundImageLayers`, `parseLength`, `resolveLength`,
 * `resolveVars`). The entry parsers (`parseBackgroundSizeEntry`,
 * `parseBackgroundPositionEntry`, `parsePositionToken`) and the conic center
 * converter only translate the adapter return shapes into the symbolic
 * `{ size, position }` record shapes this module has always exported; no
 * independent keyword/offset/calc grammar lives here. `parseBackgroundRepeatEntry`
 * and `parseBackgroundBoxList` remain thin helpers because the value core
 * exposes no exported repeat/visual-box list parser. The CSS Backgrounds 3 §2.9
 * non-negative bound for `<bg-size>` lengths is enforced in the bridge
 * because kernel `parseBackgroundSize` currently accepts negative lengths.
 *
 * All helpers are fail-safe on hostile CSS input: unresolvable declarations
 * degrade to the documented defaults (auto size, 0% 0% position, repeat) or
 * to legacy full-box tiling, mirroring the hostile-input discipline of
 * `background-layers-adapter.mjs`. Exception: value parsing routes through
 * the bound value core adapter with no JS fallback (ADR-030/033) — an unbound
 * adapter fails closed with a typed `ValueCoreAdapterError`, and typed kernel
 * faults propagate out of the geometry and conic helpers instead of degrading
 * to defaults or empty conic maps.
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

import {
  splitTopLevel,
  splitValueTokens,
} from '../air-style/value-tokenize.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  resolveValueCoreAdapter,
} from '../air-style/value-core-adapter.mjs';
import {
  SIDE_V2_BG_CLIP,
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_BG_ORIGIN,
  SIDE_V2_BG_REPEAT,
  SIDE_V2_BG_SIZE_KIND,
} from '../air-contracts/style-side-tables-core.mjs';

export const MAX_BACKGROUND_TILES = 1024;

const BG_REPEAT_KEYWORDS = new Set(['repeat', 'no-repeat', 'space', 'round']);
const BG_BOX_KEYWORDS = new Set(['border-box', 'padding-box', 'content-box']);
// M43: hoisted out of `resolveBackgroundGeometry` (was rebuilt per call).
const BG_CLIP_KEYWORDS = new Set(['border-box', 'padding-box', 'content-box', 'text']);

// M580: bounded caches for pure keyword parsing and adapter length resolution.
// Canonical `parseBackgroundPosition` / `parseBackgroundSize` calls are never
// cached (M162/m548 pin that bound entry parses reach the kernel every call).
// Cached length records are stored as raw tuples/numbers and re-materialized
// into fresh objects per call so callers can never poison later results.
const PARSE_CACHE_LIMIT = 1024;
const REPEAT_ENTRY_CACHE = new Map();
const BG_ORIGIN_LIST_CACHE = new Map();
const BG_CLIP_LIST_CACHE = new Map();
const PARSE_LENGTH_ADAPTER_CACHE = new WeakMap();
const RESOLVE_LENGTH_ADAPTER_CACHE = new WeakMap();
const INSET_SIDES = ['top', 'right', 'bottom', 'left'];
const ZERO_PX_LENGTH = Object.freeze({ value: 0, unit: 'px' });
const DEFAULT_SIZE_ENTRY = Object.freeze({ kind: 'length', width: null, height: null });
const DEFAULT_REPEAT_ENTRY = Object.freeze({ x: 'repeat', y: 'repeat' });
const DEFAULT_INSETS = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });

function cacheGetOrCreateAdapterMap(store, adapter) {
  let cache = store.get(adapter);
  if (!cache) {
    cache = new Map();
    store.set(adapter, cache);
  }
  return cache;
}

function cacheSetBounded(cache, key, value) {
  if (cache.size >= PARSE_CACHE_LIMIT) cache.clear();
  cache.set(key, value);
}

function rethrowValueCoreAdapterError(error) {
  if (error instanceof ValueCoreAdapterError) throw error;
}

function requireValueCoreAdapter(operation) {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null || adapter === undefined) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} requires a bound value core adapter (no JS fallback)`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'adapter-unbound' },
    );
  }
  return adapter;
}

function parseBackgroundSizeViaValueCore(text, adapter) {
  return (adapter || requireValueCoreAdapter('parseBackgroundSize')).parseBackgroundSize(text);
}

function parseBackgroundPositionViaValueCore(text, adapter) {
  return (adapter || requireValueCoreAdapter('parseBackgroundPosition')).parseBackgroundPosition(text);
}

function parseLengthViaValueCore(text) {
  const adapter = requireValueCoreAdapter('parseLength');
  const cache = adapter && typeof adapter === 'object' && typeof text === 'string'
    ? cacheGetOrCreateAdapterMap(PARSE_LENGTH_ADAPTER_CACHE, adapter)
    : null;
  if (cache) {
    const hit = cache.get(text);
    if (hit !== undefined) {
      if (hit === null) return null;
      const cached = { value: hit[0], unit: hit[1] };
      if (hit[2]) cached.expression = hit[3];
      return cached;
    }
  }
  const parsed = adapter.parseLength(text);
  if (parsed === null || parsed === undefined) {
    if (cache) cacheSetBounded(cache, text, null);
    return null;
  }
  if (cache) {
    cacheSetBounded(cache, text, [
      parsed.value,
      parsed.unit,
      parsed.expression !== undefined,
      parsed.expression,
    ]);
  }
  const out = { value: parsed.value, unit: parsed.unit };
  if (parsed.expression !== undefined) out.expression = parsed.expression;
  return out;
}

// Resolve one parsed `{ value, unit[, expression] }` length through the bound
// value core kernel. The kernel length context carries finite font-size bases,
// viewport dims and the percentage base; the adapter returns null for
// `auto`/`none`/invalid units, and an unbound adapter fails closed with a
// typed ValueCoreAdapterError (no JS length resolver fallback).
function resolveLengthViaValueCore(len, ctx) {
  const adapter = requireValueCoreAdapter('resolveLength');
  if (!len || typeof len !== 'object' || Array.isArray(len)) return null;
  const unit = readSafe(len, 'unit');
  if (typeof unit !== 'string') return null;
  const unitCode = unit.toLowerCase();
  if (unitCode === 'auto' || unitCode === 'none') return null;
  const out = { unit: unitCode, value: 0 };
  let expressionKey = '';
  if (unitCode === 'calc') {
    const expression = readSafe(len, 'expression');
    if (typeof expression !== 'string') return null;
    out.expression = expression;
    expressionKey = expression;
  } else {
    const value = finiteNumber(readSafe(len, 'value'));
    if (value === null) return null;
    out.value = value;
  }
  const options = {
    parentFontSize: 16,
    rootFontSize: 16,
    viewport: { width: 0, height: 0 },
  };
  if (ctx && typeof ctx === 'object') {
    const parent = finiteNumber(readSafe(ctx, 'parentFontSize'));
    if (parent !== null && parent >= 0) options.parentFontSize = parent;
    const root = finiteNumber(readSafe(ctx, 'rootFontSize'));
    if (root !== null && root >= 0) options.rootFontSize = root;
    const viewport = readSafe(ctx, 'viewport');
    if (viewport && typeof viewport === 'object') {
      const width = finiteNumber(readSafe(viewport, 'width'));
      const height = finiteNumber(readSafe(viewport, 'height'));
      options.viewport = {
        width: width !== null && width >= 0 ? width : 0,
        height: height !== null && height >= 0 ? height : 0,
      };
    }
    const percentBase = finiteNumber(readSafe(ctx, 'percentBase'));
    if (percentBase !== null) options.percentBase = percentBase;
  }
  const cache = adapter && typeof adapter === 'object'
    ? cacheGetOrCreateAdapterMap(RESOLVE_LENGTH_ADAPTER_CACHE, adapter)
    : null;
  let cacheKey = null;
  if (cache) {
    const percentKey = options.percentBase === undefined ? 'u' : options.percentBase;
    cacheKey = `${unitCode}\u0000${out.value}\u0000${expressionKey}\u0000${options.parentFontSize}\u0000${options.rootFontSize}\u0000${options.viewport.width}\u0000${options.viewport.height}\u0000${percentKey}`;
    const hit = cache.get(cacheKey);
    if (hit !== undefined) return hit;
  }
  const px = adapter.resolveLength(out, options);
  const result = typeof px === 'number' && Number.isFinite(px) ? px : null;
  if (cache) cacheSetBounded(cache, cacheKey, result);
  return result;
}

function safeGet(obj, key) {
  try {
    return { ok: true, value: obj[key] };
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return { ok: false, value: undefined };
  }
}

function readSafe(obj, key) {
  try {
    return obj[key];
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return undefined;
  }
}

function safeCall(fn, thisArg, args) {
  try {
    return { ok: true, value: fn.apply(thisArg, args) };
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return { ok: false, value: undefined };
  }
}

function finiteNumber(value) {
  if (value === null || value === undefined) return null;
  // M62: numeric fast path before the string-trim probe — a finite number
  // returns itself; NaN/Infinity still degrade to null. Non-numbers keep
  // the historical coercion below exactly (blank strings -> null via the
  // trim probe, numeric strings/booleans/objects via Number()).
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeKeyword(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : null;
}

function lengthFromToken(token) {
  const len = parseLengthViaValueCore(token);
  if (!len) return null;
  return len;
}

function splitList(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  // M88: comma-free fast path — a single-entry list is the trimmed text
  // itself, skipping the top-level scan + per-part trim + allocation.
  // `indexOf` only short-circuits the no-comma outcome (the same outcome
  // the scan produces: one part, equal to the trimmed text when every
  // per-part trim is a no-op); any comma present runs the historical
  // scan verbatim, so quoted/escaped/nested commas stay protected.
  if (text.indexOf(',') < 0) return [text];
  const rawParts = splitTopLevel(text, ',');
  const parts = new Array(rawParts.length);
  for (let i = 0; i < rawParts.length; i += 1) {
    const part = rawParts[i].trim();
    if (part === '') return null;
    parts[i] = part;
  }
  return parts.length > 0 ? parts : null;
}

// ---------------------------------------------------------------------------
// Longhand list parsing (symbolic; percentages stay symbolic)
// ---------------------------------------------------------------------------

function fallbackSizeEntry() {
  return { kind: 'length', width: null, height: null };
}

function fallbackPositionEntry() {
  return { x: { type: 'length', length: { value: 0, unit: '%' } }, y: { type: 'length', length: { value: 0, unit: '%' } } };
}

function keywordToken(keyword) {
  return { type: 'keyword', keyword, offset: null };
}

// M162 (ADR-033): the entry parsers below route every canonical re-parse
// through the bound value core adapter (`parseBackgroundSize` /
// `parseBackgroundPosition`). There is no JS parser fallback and no canonical
// memo: an unbound adapter fails closed with a typed `ValueCoreAdapterError`,
// and a bound call always reflects the kernel's verdict (the adapter returns
// the canonical text or null; callers still receive fresh records per call).
function cachedCanonicalSize(text) {
  return parseBackgroundSizeViaValueCore(text, null);
}
function cachedCanonicalPosition(text) {
  return parseBackgroundPositionViaValueCore(text, null);
}

// M62: `parseConicCenter` reaches the same canonical position parser for
// every `conic-gradient(... at ...)` descriptor — per node, per frame —
// so it shares the position parser above. The returned value is the canonical
// string (or null), and `entryFromCanonicalPosition` re-derives FRESH axis
// records per call, so a caller mutating one center result cannot poison
// later ones.
// True for a single declaration entry (no top-level comma list); the
// canonical list parsers accept comma lists, but these entry-level exports
// contractually parse one layer only.
function isSingleEntryText(text) {
  // M88: a comma-free text is a single entry; only a present comma needs
  // the top-level scan to decide whether it separates entries or is
  // quoted/escaped/nested inside one entry. Probe outcome identical to
  // the scan's single-part verdict on comma-free input.
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (trimmed.indexOf(',') < 0) return true;
  return splitTopLevel(trimmed, ',').length === 1;
}

// One canonical position token -> axisToken shape. Canonical text only
// carries keywords or valid `<length-percentage>` tokens.
function axisTokenFromCanonical(token) {
  const len = parseLengthViaValueCore(token);
  if (len && len.unit !== 'auto' && len.unit !== 'none') return { type: 'length', length: len };
  return { type: 'keyword', keyword: token.trim().toLowerCase(), offset: null };
}

// Bridge canonical `parseBackgroundPosition` text (one layer, x before y)
// into this module's `{ x, y }` axis-token record. Two-token canonical text
// keeps CSS Backgrounds 3 §2.6 two-value semantics (`left 10px` is
// x=left, y=10px; keyword/length pairs cannot be reordered); 3/4-value
// text is an ordered list of edge-keyword [+ offset] axis pairs followed by
// the remaining axis (`center` never takes an offset).
function entryFromCanonicalPosition(canonical) {
  const tokens = splitValueTokens(canonical);
  if (tokens.length === 2) {
    return { x: axisTokenFromCanonical(tokens[0]), y: axisTokenFromCanonical(tokens[1]) };
  }
  if (tokens.length !== 3 && tokens.length !== 4) return null;
  const items = [];
  let i = 0;
  while (i < tokens.length && items.length < 2) {
    const token = axisTokenFromCanonical(tokens[i]);
    if (token.type === 'keyword' && token.keyword !== 'center' && i + 1 < tokens.length) {
      const next = parseLengthViaValueCore(tokens[i + 1]);
      if (next && next.unit !== 'auto' && next.unit !== 'none') {
        items.push({ type: 'keyword', keyword: token.keyword, offset: next });
        i += 2;
        continue;
      }
    }
    items.push(token);
    i += 1;
  }
  if (i !== tokens.length || items.length !== 2) return null;
  return { x: items[0], y: items[1] };
}

// One background-size entry -> { kind:'cover'|'contain' }
// | { kind:'length', width: lengthObj|null, height: lengthObj|null } where
// null axis means `auto`. Delegates the grammar to canonical
// `parseBackgroundSize` (single-entry slice); invalid entries degrade to
// auto/auto. A single length sets width, height auto. Negative literal
// lengths invalidate the entry per CSS Backgrounds 3 §2.9 — the bridge
// enforces the non-negative bound itself because canonical
// `parseBackgroundSize` currently accepts them.
function sizeAxis(token, allowKeyword) {
  const low = token.toLowerCase();
  if (low === 'auto') return null;
  if (allowKeyword && (low === 'cover' || low === 'contain')) return low;
  const len = parseLengthViaValueCore(token);
  if (!len || len.unit === 'auto' || len.unit === 'none' || len.value < 0) return undefined;
  return len;
}

export function parseBackgroundSizeEntry(text) {
  if (!isSingleEntryText(text)) return fallbackSizeEntry();
  const canonical = cachedCanonicalSize(text);
  if (canonical === null) return fallbackSizeEntry();
  const tokens = splitValueTokens(canonical);
  if (tokens.length === 1) {
    const single = sizeAxis(tokens[0], true);
    if (single === 'cover' || single === 'contain') return { kind: single };
    if (single === null || single === undefined) return fallbackSizeEntry();
    return { kind: 'length', width: single, height: null };
  }
  if (tokens.length === 2) {
    const width = sizeAxis(tokens[0], false);
    const height = sizeAxis(tokens[1], false);
    if (width === undefined || height === undefined) return fallbackSizeEntry();
    return { kind: 'length', width, height };
  }
  return fallbackSizeEntry();
}

// One position token -> { type:'keyword', keyword, offset:null }
// | { type:'length', length } | null. Classification is driven by canonical
// `parseBackgroundPosition` (a single token canonicalizes to two tokens:
// `left` -> `left center`, `50%` -> `50% center`), so auto/none and
// malformed math tokens are rejected exactly like the canonical grammar.
export function parsePositionToken(token) {
  if (typeof token !== 'string') return null;
  const trimmed = token.trim();
  if (!trimmed) return null;
  const canonical = cachedCanonicalPosition(trimmed);
  if (canonical === null) return null;
  const tokens = splitValueTokens(canonical);
  if (tokens.length !== 2) return null;
  const len = parseLengthViaValueCore(trimmed);
  if (len && len.unit !== 'auto' && len.unit !== 'none') {
    return { type: 'length', length: len };
  }
  const low = trimmed.toLowerCase();
  if (tokens[0].toLowerCase() === low || tokens[1].toLowerCase() === low) {
    return { type: 'keyword', keyword: low, offset: null };
  }
  return null;
}

// One background-position entry -> { x: axisToken, y: axisToken } where an
// axisToken is a keyword token (optionally carrying a 3/4-value length
// offset) or a bare length token. Delegates to canonical
// `parseBackgroundPosition` (single-entry slice); invalid entries degrade
// to 0% 0%.
export function parseBackgroundPositionEntry(text) {
  if (!isSingleEntryText(text)) return fallbackPositionEntry();
  const canonical = cachedCanonicalPosition(text);
  if (canonical === null) return fallbackPositionEntry();
  return entryFromCanonicalPosition(canonical) || fallbackPositionEntry();
}

// One background-repeat entry -> { x, y } axis keywords. Retained as a thin
// helper because the value core exposes no standalone repeat parser
// (its repeat handling is private to the `background` shorthand expander).
export function parseBackgroundRepeatEntry(text) {
  // M88: lowercase in place instead of allocating a second token array
  // (the tokenizer output is freshly built per call and never escapes
  // this function, so in-place folding is unobservable).
  const cacheable = typeof text === 'string';
  if (cacheable) {
    const hit = REPEAT_ENTRY_CACHE.get(text);
    if (hit !== undefined) return { x: hit[0], y: hit[1] };
  }
  const tokens = splitValueTokens(text);
  for (let i = 0; i < tokens.length; i += 1) tokens[i] = tokens[i].toLowerCase();
  let x = 'repeat';
  let y = 'repeat';
  if (tokens.length === 1) {
    const token = tokens[0];
    if (token === 'repeat-x') { x = 'repeat'; y = 'no-repeat'; }
    else if (token === 'repeat-y') { x = 'no-repeat'; y = 'repeat'; }
    else if (BG_REPEAT_KEYWORDS.has(token)) { x = token; y = token; }
  } else if (tokens.length === 2 && BG_REPEAT_KEYWORDS.has(tokens[0]) && BG_REPEAT_KEYWORDS.has(tokens[1])) {
    x = tokens[0];
    y = tokens[1];
  }
  if (cacheable) cacheSetBounded(REPEAT_ENTRY_CACHE, text, [x, y]);
  return { x, y };
}

// Retained as a thin helper: the value core has no exported
// `<visual-box>` list parser (box keywords are validated inside the private
// `background` shorthand expander).
function parseBackgroundBoxList(raw, allowed) {
  const cache = allowed === BG_BOX_KEYWORDS
    ? BG_ORIGIN_LIST_CACHE
    : (allowed === BG_CLIP_KEYWORDS ? BG_CLIP_LIST_CACHE : null);
  const cacheable = cache !== null && typeof raw === 'string';
  if (cacheable) {
    const hit = cache.get(raw);
    if (hit !== undefined) return hit.slice();
  }
  const parts = splitList(raw);
  if (!parts) return null;
  // M88: `splitList` already trimmed every part, so only the lowercase
  // fold remains (the previous per-part `.trim()` was a redundant scan).
  const out = new Array(parts.length);
  for (let i = 0; i < parts.length; i += 1) {
    const keyword = parts[i].toLowerCase();
    out[i] = allowed && allowed.has(keyword) ? keyword : null;
  }
  if (cacheable) {
    cacheSetBounded(cache, raw, out);
    return out.slice();
  }
  return out;
}

function cycleList(list, count, makeDefault) {
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = list && list.length > 0 ? list[i % list.length] : makeDefault(i);
  }
  return out;
}

function readEffective(effective, prop) {
  if (!effective || typeof effective.get !== 'function') return undefined;
  try {
    const value = effective.get(prop);
    return typeof value === 'string' ? value : undefined;
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return undefined;
  }
}

// Border/padding insets (px) from shorthand/longhands; unresolvable values
// count as 0 (the resolver already validated the declarations it modeled).
function resolveInsetSide(len, ctx, axisSize) {
  if (!len) return 0;
  const px = resolveLengthViaValueCore(len, {
    parentFontSize: ctx.fontSize,
    rootFontSize: ctx.rootFontSize,
    viewport: ctx.viewport,
    percentBase: axisSize,
  });
  return typeof px === 'number' && Number.isFinite(px) && px > 0 ? px : 0;
}

function resolveInsets(effective, prefix, ctx) {
  const values = [0, 0, 0, 0];
  const shorthand = readEffective(effective, prefix);
  if (shorthand !== undefined) {
    const tokens = splitValueTokens(shorthand);
    const lens = new Array(tokens.length);
    let allResolved = true;
    for (let i = 0; i < tokens.length; i += 1) {
      const len = lengthFromToken(tokens[i]);
      if (len === null) { allResolved = false; break; }
      lens[i] = len;
    }
    if (tokens.length >= 1 && tokens.length <= 4 && allResolved) {
      const [a, b, c, d] = lens;
      if (tokens.length === 1) values.fill(a);
      else if (tokens.length === 2) { values[0] = a; values[1] = b; values[2] = a; values[3] = b; }
      else if (tokens.length === 3) { values[0] = a; values[1] = b; values[2] = c; values[3] = b; }
      else { values[0] = a; values[1] = b; values[2] = c; values[3] = d; }
      for (let i = 0; i < 4; i += 1) values[i] = values[i] || ZERO_PX_LENGTH;
    }
  }
  for (let i = 0; i < 4; i += 1) {
    const raw = readEffective(effective, `${prefix}-${INSET_SIDES[i]}`);
    if (raw === undefined) continue;
    const len = lengthFromToken(splitValueTokens(raw)[0] || '');
    if (len) values[i] = len;
  }
  return {
    top: resolveInsetSide(values[0], ctx, ctx.viewportHeight || 0),
    right: resolveInsetSide(values[1], ctx, ctx.viewportWidth || 0),
    bottom: resolveInsetSide(values[2], ctx, ctx.viewportHeight || 0),
    left: resolveInsetSide(values[3], ctx, ctx.viewportWidth || 0),
  };
}

/**
 * Resolve the background longhands of one computed style into per-layer
 * symbolic geometry. `effective` is the resolver computed-style map (or any
 * Map-like with `.get(prop)` returning raw strings). Returns null when no
 * longhand is declared or the layer count is not positive; otherwise
 * `{ layers: [{ size, position, repeat, origin, clip }], borderInsets,
 * paddingInsets }` with `layers.length === layerCount` (shorter lists
 * cycle, per CSS Backgrounds 3 list repetition).
 *
 * @param {*} effective
 * @param {{layerCount:number, fontSize?:number, rootFontSize?:number, viewport?:{width:number,height:number}}} ctx
 * @returns {object|null}
 * Throws `ValueCoreAdapterError` when a bound value core kernel faults.
 */
export function resolveBackgroundGeometry(effective, ctx = {}) {
  try {
    const layerCount = Number.isInteger(ctx.layerCount) ? ctx.layerCount : 0;
    if (!effective || typeof effective.get !== 'function' || layerCount <= 0) return null;
    const sizeRaw = readEffective(effective, 'background-size');
    const positionRaw = readEffective(effective, 'background-position');
    const repeatRaw = readEffective(effective, 'background-repeat');
    const originRaw = readEffective(effective, 'background-origin');
    const clipRaw = readEffective(effective, 'background-clip');
    if (
      sizeRaw === undefined && positionRaw === undefined && repeatRaw === undefined
      && originRaw === undefined && clipRaw === undefined
    ) {
      return null;
    }
    const sizeCtx = {
      fontSize: finiteNumber(ctx.fontSize) ?? 16,
      rootFontSize: finiteNumber(ctx.rootFontSize) ?? 16,
      viewport: ctx.viewport && typeof ctx.viewport === 'object' ? ctx.viewport : { width: 0, height: 0 },
    };
    const sizeList = splitList(sizeRaw)?.map(parseBackgroundSizeEntry) || null;
    const positionList = splitList(positionRaw)?.map(parseBackgroundPositionEntry) || null;
    const repeatList = splitList(repeatRaw)?.map(parseBackgroundRepeatEntry) || null;
    const originList = parseBackgroundBoxList(originRaw, BG_BOX_KEYWORDS);
    const clipList = parseBackgroundBoxList(clipRaw, BG_CLIP_KEYWORDS);
    const sizes = cycleList(sizeList, layerCount, () => ({ ...DEFAULT_SIZE_ENTRY }));
    const positions = cycleList(positionList, layerCount, () => parseBackgroundPositionEntry('0% 0%'));
    const repeats = cycleList(repeatList, layerCount, () => ({ x: DEFAULT_REPEAT_ENTRY.x, y: DEFAULT_REPEAT_ENTRY.y }));
    // Omitted origin/clip stay null (the pre-M1006 record shape the M854
    // tests and plan consumers pin); `areaForBoxKeyword` already treats null
    // as the CSS initials — padding-box for origin, border-box for clip — so
    // consumers get concrete boxes without a record-shape change.
    const origins = cycleList(originList, layerCount, () => null);
    const clips = cycleList(clipList, layerCount, () => null);
    const layers = [];
    for (let i = 0; i < layerCount; i += 1) {
      layers.push({
        size: sizes[i],
        position: positions[i],
        repeat: repeats[i],
        origin: origins[i],
        clip: clips[i],
      });
    }
    const insetCtx = {
      ...sizeCtx,
      viewportWidth: sizeCtx.viewport.width,
      viewportHeight: sizeCtx.viewport.height,
    };
    return {
      layers,
      borderInsets: resolveInsets(effective, 'border-width', insetCtx),
      paddingInsets: resolveInsets(effective, 'padding', insetCtx),
    };
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return null;
  }
}

/**
 * Read one node's (or pseudo-element's) background geometry through the
 * style resolver's computed entry, mirroring the assembly layout bridge's
 * `_lookupSideEntry` + on-demand resolve discipline. Returns the
 * `resolveBackgroundGeometry` record or null. Never throws.
 *
 * @param {*} resolver style resolver (needs `_lookupSideEntry` and/or resolve fns)
 * @param {*} node element node
 * @param {string} [pseudoElement] e.g. '::before'
 * @param {{layerCount:number, viewport?:object}} ctx
 * @returns {object|null}
 */
export function backgroundGeometryForNode(resolver, node, pseudoElement, ctx = {}) {
  try {
    if (!resolver || typeof resolver !== 'object' || !node || typeof node !== 'object') return null;
    const lookup = () => {
      if (typeof resolver._lookupSideEntry !== 'function') return null;
      const res = safeCall(resolver._lookupSideEntry, resolver, pseudoElement ? [node, pseudoElement] : [node]);
      return res.ok && res.value && typeof res.value === 'object' ? res.value : null;
    };
    let entry = lookup();
    if (!entry) {
      if (pseudoElement && typeof resolver.resolvePseudo === 'function') {
        safeCall(resolver.resolvePseudo, resolver, [node, pseudoElement, { viewport: ctx.viewport }]);
      } else if (!pseudoElement && typeof resolver.resolveNode === 'function') {
        safeCall(resolver.resolveNode, resolver, [node, { viewport: ctx.viewport }]);
      }
      entry = lookup();
    }
    if (!entry) return null;
    const effectiveRes = safeGet(entry, 'effective');
    if (!effectiveRes.ok) return null;
    // M43: one root-font-size read serves both slots. The previous code
    // called `resolver.getRootFontSize(node, { viewport })` twice per node
    // per frame (once as the fontSize fallback, once unconditionally for
    // rootFontSize). The stock resolver re-resolves the node on each call;
    // a single read is byte-identical because both slots received the same
    // value when the fallback fired. When the entry carries an already
    // finite-number `rootFontSizeForChildren` (the stock entry shape), that
    // field stands in for the unconditional root read — the stock resolver's
    // `getRootFontSize` returns exactly `entry.rootFontSizeForChildren` for
    // an already-resolved (side) entry, so skipping the call preserves the
    // value. Non-number fields (incl. numeric strings) are NOT preferred:
    // they fall through to the resolver read below, exactly as the base code.
    let fontSize = finiteNumber(safeGet(entry, 'fontSize').value);
    const rootField = safeGet(entry, 'rootFontSizeForChildren').value;
    let rootFontSize = (typeof rootField === 'number' && Number.isFinite(rootField)) ? rootField : null;
    if (rootFontSize === null && typeof resolver.getRootFontSize === 'function') {
      const root = safeCall(resolver.getRootFontSize, resolver, [node, { viewport: ctx.viewport }]);
      rootFontSize = root.ok ? finiteNumber(root.value) : null;
      if (fontSize === null) fontSize = rootFontSize;
    } else if (fontSize === null) {
      // Stock entry without a finite root-font-size field: keep the
      // historical fallback (one resolver read) rather than the field's
      // absence silently dropping to the 16px default below.
      if (typeof resolver.getRootFontSize === 'function') {
        const root = safeCall(resolver.getRootFontSize, resolver, [node, { viewport: ctx.viewport }]);
        fontSize = root.ok ? finiteNumber(root.value) : null;
      }
    }
    return resolveBackgroundGeometry(effectiveRes.value, {
      layerCount: ctx.layerCount,
      fontSize: fontSize ?? 16,
      rootFontSize: rootFontSize ?? 16,
      viewport: ctx.viewport,
    });
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Tile resolution (symbolic geometry -> concrete rectangles)
// ---------------------------------------------------------------------------

function insetArea(box, insets) {
  const top = insets?.top || 0;
  const right = insets?.right || 0;
  const bottom = insets?.bottom || 0;
  const left = insets?.left || 0;
  return {
    x: box.x + left,
    y: box.y + top,
    w: Math.max(0, box.w - left - right),
    h: Math.max(0, box.h - top - bottom),
  };
}

function areaForBoxKeyword(box, keyword, geometry) {
  if (keyword === 'padding-box') return insetArea(box, geometry?.borderInsets);
  if (keyword === 'content-box') {
    const border = geometry?.borderInsets || DEFAULT_INSETS;
    const padding = geometry?.paddingInsets || DEFAULT_INSETS;
    return insetArea(box, {
      top: border.top + padding.top,
      right: border.right + padding.right,
      bottom: border.bottom + padding.bottom,
      left: border.left + padding.left,
    });
  }
  return { x: box.x, y: box.y, w: box.w, h: box.h };
}

// An omitted/invalid origin defaults to padding-box (CSS Backgrounds 3
// §2.8 initial), distinct from clip's border-box initial.
function resolveOriginArea(box, origin, geometry) {
  const keyword = origin === 'content-box' || origin === 'border-box' ? origin : 'padding-box';
  return areaForBoxKeyword(box, keyword, geometry);
}

function resolveSizeLengthPx(len, areaSize, ctx) {
  if (!len) return null;
  const px = resolveLengthViaValueCore(len, {
    parentFontSize: ctx.fontSize,
    rootFontSize: ctx.rootFontSize,
    viewport: ctx.viewport,
    percentBase: areaSize,
  });
  return typeof px === 'number' && Number.isFinite(px) ? px : null;
}

// Concrete image size on one axis pair. `auto` follows the CSS rules for
// images without intrinsic dimensions in this model: an auto axis takes
// the positioning-area axis, unless a natural size with aspect is known
// and the other axis is fixed. cover/contain scale the natural size, or
// fall back to the area size for gradient-like layers.
function resolveImageSize(size, area, natural, ctx) {
  const natW = natural && finiteNumber(natural.width) && natural.width > 0 ? natural.width : null;
  const natH = natural && finiteNumber(natural.height) && natural.height > 0 ? natural.height : null;
  if (!size || size.kind === 'cover' || size.kind === 'contain') {
    if (size && (size.kind === 'cover' || size.kind === 'contain') && natW !== null && natH !== null) {
      const scale = size.kind === 'cover'
        ? Math.max(area.w / natW, area.h / natH)
        : Math.min(area.w / natW, area.h / natH);
      return { w: natW * scale, h: natH * scale };
    }
    return { w: area.w, h: area.h };
  }
  if (size.kind !== 'length') return { w: area.w, h: area.h };
  let w = resolveSizeLengthPx(size.width, area.w, ctx);
  let h = resolveSizeLengthPx(size.height, area.h, ctx);
  if (w !== null && w < 0) w = null;
  if (h !== null && h < 0) h = null;
  if (w === null && h === null) return { w: area.w, h: area.h };
  if (w === null) {
    w = natW !== null && natH !== null && h > 0 ? (h * natW) / natH : area.w;
  }
  if (h === null) {
    h = natW !== null && natH !== null && w > 0 ? (w * natH) / natW : area.h;
  }
  return { w, h };
}

function resolvePositionAxisPx(token, areaStart, areaSize, imageSize, ctx) {
  if (!token || typeof token !== 'object') return areaStart;
  const span = areaSize - imageSize;
  if (token.type === 'length') {
    const px = resolveLengthViaValueCore(token.length, {
      parentFontSize: ctx.fontSize,
      rootFontSize: ctx.rootFontSize,
      viewport: ctx.viewport,
      percentBase: span,
    });
    return typeof px === 'number' && Number.isFinite(px) ? areaStart + px : areaStart;
  }
  if (token.type === 'keyword') {
    const keyword = token.keyword;
    const offset = token.offset
      ? resolveLengthViaValueCore(token.offset, {
        parentFontSize: ctx.fontSize,
        rootFontSize: ctx.rootFontSize,
        viewport: ctx.viewport,
        percentBase: span,
      })
      : null;
    const off = typeof offset === 'number' && Number.isFinite(offset) ? offset : 0;
    if (keyword === 'left' || keyword === 'top') return areaStart + off;
    if (keyword === 'right' || keyword === 'bottom') return areaStart + span - off;
    return areaStart + span / 2;
  }
  return areaStart;
}

// Intervals [start, size] tiling one axis. `mode` is the repeat keyword
// for the axis; `origin` is the positioned image start on that axis.
function tileAxisIntervals(areaStart, areaSize, imageSize, origin, mode) {
  if (!(imageSize > 0) || !(areaSize > 0)) return [];
  if (mode === 'no-repeat') return [{ start: origin, size: imageSize }];
  if (mode === 'space') {
    const count = Math.floor(areaSize / imageSize);
    if (count < 2) return [{ start: origin, size: imageSize }];
    const gap = (areaSize - count * imageSize) / (count - 1);
    const out = [];
    for (let i = 0; i < count; i += 1) out.push({ start: areaStart + i * (imageSize + gap), size: imageSize });
    return out;
  }
  if (mode === 'round') {
    const count = Math.max(1, Math.round(areaSize / imageSize));
    const size = areaSize / count;
    const out = [];
    for (let i = 0; i < count; i += 1) out.push({ start: areaStart + i * size, size });
    return out;
  }
  // 'repeat': tiles anchored at the positioned origin, extending both ways.
  const first = origin - Math.ceil((origin - areaStart) / imageSize) * imageSize;
  const out = [];
  for (let start = first; start < areaStart + areaSize; start += imageSize) {
    out.push({ start, size: imageSize });
    if (out.length > MAX_BACKGROUND_TILES) return out;
  }
  return out;
}

function intersectsPositive(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  if (!(right > x) || !(bottom > y)) return null;
  return { x, y, w: right - x, h: bottom - y };
}

function sanitizeAreaDim(value) {
  const n = finiteNumber(value);
  return n !== null && n >= 0 ? n : 0;
}

function sanitizeAreaStart(value) {
  const n = finiteNumber(value);
  return n === null ? 0 : n;
}

function sanitizeArea(area) {
  // Hostile areas can throw on property access; read through readSafe so the
  // pure helpers never throw even for a throwing-getter area object.
  return {
    x: sanitizeAreaStart(readSafe(area, 'x')),
    y: sanitizeAreaStart(readSafe(area, 'y')),
    w: sanitizeAreaDim(readSafe(area, 'w')),
    h: sanitizeAreaDim(readSafe(area, 'h')),
  };
}

function sanitizeNaturalOne(value) {
  const n = finiteNumber(value);
  return n !== null && n > 0 ? n : null;
}

function sanitizeNatural(natural) {
  return {
    width: sanitizeNaturalOne(natural && natural.width),
    height: sanitizeNaturalOne(natural && natural.height),
  };
}

function sizeCtxOf(ctx) {
  const source = ctx && typeof ctx === 'object' ? ctx : {};
  return {
    fontSize: finiteNumber(source.fontSize) ?? 16,
    rootFontSize: finiteNumber(source.rootFontSize) ?? 16,
    viewport: source.viewport && typeof source.viewport === 'object' ? source.viewport : { width: 0, height: 0 },
  };
}

function coerceSizeEntry(size) {
  if (typeof size === 'string') return parseBackgroundSizeEntry(size);
  if (!size || typeof size !== 'object') return { kind: 'length', width: null, height: null };
  const kind = typeof size.kind === 'string' ? size.kind.trim().toLowerCase() : null;
  if (kind === 'cover' || kind === 'contain') return { kind };
  if (kind === 'length') return { kind: 'length', width: size.width || null, height: size.height || null };
  const width = safeGet(size, 'width').value;
  const height = safeGet(size, 'height').value;
  return { kind: 'length', width: width || null, height: height || null };
}

function coercePositionEntry(position) {
  if (typeof position === 'string') return parseBackgroundPositionEntry(position);
  if (!position || typeof position !== 'object') return parseBackgroundPositionEntry('0% 0%');
  const x = safeGet(position, 'x').value;
  const y = safeGet(position, 'y').value;
  if ((x && typeof x === 'object') || (y && typeof y === 'object')) {
    return {
      x: x && typeof x === 'object' ? x : keywordToken('center'),
      y: y && typeof y === 'object' ? y : keywordToken('center'),
    };
  }
  return parseBackgroundPositionEntry('0% 0%');
}

function coerceRepeatEntry(repeat) {
  if (typeof repeat === 'string') return parseBackgroundRepeatEntry(repeat);
  if (typeof repeat === 'boolean') return repeat ? { x: 'repeat', y: 'repeat' } : { x: 'no-repeat', y: 'no-repeat' };
  if (!repeat || typeof repeat !== 'object') return { x: 'repeat', y: 'repeat' };
  const axis = (value, fallback) => {
    const keyword = typeof value === 'string' ? value.trim().toLowerCase() : null;
    return keyword && BG_REPEAT_KEYWORDS.has(keyword) ? keyword : fallback;
  };
  const x = axis(safeGet(repeat, 'x').value, 'repeat');
  const y = axis(safeGet(repeat, 'y').value, x);
  return { x, y };
}

/**
 * M935: pure spec-correct `background-size` resolution. `size` is a size
 * entry (`{ kind:'cover'|'contain'|'length', width?, height? }` or the raw
 * CSS text form) — a single length sets the width with `height: auto`.
 * `area` is the background positioning area `{w, h}` (x/y ignored, kept
 * for callers passing a full rect); percentages resolve against the
 * corresponding area axis. `natural` is the intrinsic size
 * `{width, height}` or null for gradients, which have no intrinsic
 * dimensions: cover/contain then resolve to the area size, and an auto
 * axis resolves via the intrinsic aspect ratio when both natural axes
 * are known, else to the natural axis when only that axis is known, else
 * to the positioning-area axis (100%). Never throws; hostile/degenerate
 * dimensions (NaN, Infinity, zero, negative) degrade to 0.
 *
 * @param {object|string} size
 * @param {{w:number,h:number}} area
 * @param {{width:number,height:number}|null} natural
 * @param {{fontSize?:number,rootFontSize?:number,viewport?:object}} [ctx]
 * @returns {{w:number,h:number}}
 * Throws `ValueCoreAdapterError` when a bound value core kernel faults.
 */
export function resolveBackgroundSizePx(size, area, natural, ctx = {}) {
  try {
    const safeArea = sanitizeArea(area);
    const nat = sanitizeNatural(natural);
    const hasRatio = nat.width !== null && nat.height !== null;
    const entry = coerceSizeEntry(size);
    if (entry.kind === 'cover' || entry.kind === 'contain') {
      if (!hasRatio || !(safeArea.w > 0) || !(safeArea.h > 0)) return { w: safeArea.w, h: safeArea.h };
      const scale = entry.kind === 'cover'
        ? Math.max(safeArea.w / nat.width, safeArea.h / nat.height)
        : Math.min(safeArea.w / nat.width, safeArea.h / nat.height);
      return { w: nat.width * scale, h: nat.height * scale };
    }
    let w = resolveSizeLengthPx(entry.width, safeArea.w, sizeCtxOf(ctx));
    let h = resolveSizeLengthPx(entry.height, safeArea.h, sizeCtxOf(ctx));
    if (w !== null && w < 0) w = null;
    if (h !== null && h < 0) h = null;
    if (w === null && h === null) {
      return { w: nat.width !== null ? nat.width : safeArea.w, h: nat.height !== null ? nat.height : safeArea.h };
    }
    if (w === null) {
      w = hasRatio && h > 0 ? (h * nat.width) / nat.height : (nat.width !== null ? nat.width : safeArea.w);
    }
    if (h === null) {
      h = hasRatio && w > 0 ? (w * nat.height) / nat.width : (nat.height !== null ? nat.height : safeArea.h);
    }
    return {
      w: Number.isFinite(w) && w >= 0 ? w : 0,
      h: Number.isFinite(h) && h >= 0 ? h : 0,
    };
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return { w: 0, h: 0 };
  }
}

/**
 * M935: pure spec-correct `background-position` resolution (CSS Backgrounds
 * 3 § 2.6): a percentage offsets by `(areaSize - imageSize) * pct`, so 0%
 * aligns the start edges, 100% aligns the end edges, and 50% aligns the
 * centers. `left`/`top` = 0%, `center` = 50%, `right`/`bottom` = 100%;
 * an edge keyword with a length-percentage offset (3/4-value forms like
 * `right 10px bottom 5px`) offsets inward from that edge, the offset
 * percentage resolving against the same `(area - image)` span. `position`
 * is a parsed entry `{x, y}` or the raw CSS text. Returns the image
 * origin offset `{x, y}` relative to the positioning area's top-left
 * (area x/y are not added). Never throws; degenerate dimensions degrade
 * to a 0 offset (a non-finite image size counts as 0).
 *
 * @param {object|string} position
 * @param {{w:number,h:number}} area positioning-area size
 * @param {{w:number,h:number}} image resolved image size
 * @param {{fontSize?:number,rootFontSize?:number,viewport?:object}} [ctx]
 * @returns {{x:number,y:number}}
 */
export function resolveBackgroundPositionPx(position, area, image, ctx = {}) {
  try {
    const safeArea = sanitizeArea(area);
    const imgW = finiteNumber(image && image.w);
    const imgH = finiteNumber(image && image.h);
    const size = { w: imgW === null ? 0 : imgW, h: imgH === null ? 0 : imgH };
    const entry = coercePositionEntry(position);
    const sizeCtx = sizeCtxOf(ctx);
    const x = resolvePositionAxisPx(entry.x, 0, safeArea.w, size.w, sizeCtx);
    const y = resolvePositionAxisPx(entry.y, 0, safeArea.h, size.h, sizeCtx);
    return {
      x: Number.isFinite(x) ? x : 0,
      y: Number.isFinite(y) ? y : 0,
    };
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return { x: 0, y: 0 };
  }
}

/**
 * M935: compose `resolveBackgroundSizePx` + `resolveBackgroundPositionPx`
 * for one layer geometry record inside `box`: the positioning area
 * (per `geom.origin` + node insets), the concrete image size, and the
 * positioned image rect (unclipped, area-absolute `{x, y, w, h}`, same
 * shape as a tile rect). Returns null when the box/geometry is unusable
 * or the positioning area is empty. Never throws.
 *
 * @param {{x:number,y:number,w:number,h:number}} box border box
 * @param {object} geom one layer geometry entry
 * @param {object} geometry whole-node geometry record (for insets)
 * @param {{width:number,height:number}|null} natural
 * @param {{fontSize?:number,rootFontSize?:number,viewport?:object}} [ctx]
 * @returns {{area:object, imageSize:object, repeat:object, imageRect:object}|null}
 */
export function resolveLayerImageGeometry(box, geom, geometry, natural, ctx = {}) {
  try {
    if (!box || typeof box !== 'object' || !geom || typeof geom !== 'object') return null;
    const safeBox = sanitizeArea(box);
    if (!(safeBox.w > 0) || !(safeBox.h > 0)) return null;
    const sizeCtx = sizeCtxOf(ctx);
    const origin = typeof geom.origin === 'string' ? geom.origin : null;
    const area = sanitizeArea(resolveOriginArea(safeBox, origin, geometry));
    if (!(area.w > 0) || !(area.h > 0)) return null;
    const imageSize = resolveBackgroundSizePx(geom.size, area, natural, sizeCtx);
    if (!(imageSize.w > 0) || !(imageSize.h > 0)) return null;
    const offset = resolveBackgroundPositionPx(geom.position, area, imageSize, sizeCtx);
    return {
      area,
      imageSize,
      repeat: coerceRepeatEntry(geom.repeat),
      imageRect: { x: area.x + offset.x, y: area.y + offset.y, w: imageSize.w, h: imageSize.h },
    };
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return null;
  }
}

/**
 * Resolve concrete tile rectangles for one background layer inside `box`
 * (layout px `{x,y,w,h}`). Returns:
 * - null when the geometry is the default full-box paint (auto size,
 *   0%/0%-equivalent position, repeat) or would exceed the tile budget —
 *   the caller keeps the legacy paint;
 * - `[]` when the resolved image size is empty (paints nothing);
 * - otherwise clipped tile rectangles in layout px.
 *
 * @param {{x:number,y:number,w:number,h:number}} box element border box
 * @param {object} geom one layer geometry entry from `resolveBackgroundGeometry`
 * @param {object} geometry whole-node geometry record (for insets)
 * @param {{width:number,height:number}|null} natural intrinsic image size
 * @param {{fontSize?:number,rootFontSize?:number,viewport?:object}} [ctx]
 * @returns {Array<{x:number,y:number,w:number,h:number}>|null}
 */
export function resolveLayerTileRects(box, geom, geometry, natural, ctx = {}) {
  try {
    if (!box || !(box.w > 0) || !(box.h > 0) || !geom || typeof geom !== 'object') return null;
    const sizeCtx = {
      fontSize: finiteNumber(ctx.fontSize) ?? 16,
      rootFontSize: finiteNumber(ctx.rootFontSize) ?? 16,
      viewport: ctx.viewport && typeof ctx.viewport === 'object' ? ctx.viewport : { width: 0, height: 0 },
    };
    const area = resolveOriginArea(box, geom.origin, geometry);
    if (!(area.w > 0) || !(area.h > 0)) return [];
    const clipArea = geom.clip && geom.clip !== 'text'
      ? areaForBoxKeyword(box, geom.clip, geometry)
      : area;
    const image = resolveImageSize(geom.size, area, natural, sizeCtx);
    if (!(image.w > 0) || !(image.h > 0)) return [];
    const position = geom.position || parseBackgroundPositionEntry('0% 0%');
    const originX = resolvePositionAxisPx(position.x, area.x, area.w, image.w, sizeCtx);
    const originY = resolvePositionAxisPx(position.y, area.y, area.h, image.h, sizeCtx);
    const repeat = geom.repeat && typeof geom.repeat === 'object' ? geom.repeat : { x: 'repeat', y: 'repeat' };
    const xIntervals = tileAxisIntervals(area.x, area.w, image.w, originX, repeat.x);
    const yIntervals = tileAxisIntervals(area.y, area.h, image.h, originY, repeat.y);
    if (xIntervals.length === 0 || yIntervals.length === 0) return [];
    if (xIntervals.length * yIntervals.length > MAX_BACKGROUND_TILES) return null;
    const tiles = [];
    for (const yInterval of yIntervals) {
      for (const xInterval of xIntervals) {
        // 'round' rescaled the tile size on its axis; intervals carry it.
        const clipped = intersectsPositive(
          { x: xInterval.start, y: yInterval.start, w: xInterval.size, h: yInterval.size },
          clipArea,
        );
        if (clipped) tiles.push(clipped);
      }
    }
    if (tiles.length === 0) return [];
    if (tiles.length > MAX_BACKGROUND_TILES) return null;
    // Default full-box paint: a single tile covering the whole clip area
    // is exactly the legacy paint, so signal "keep legacy" with null.
    if (
      tiles.length === 1
      && Math.abs(tiles[0].x - clipArea.x) <= 1e-9
      && Math.abs(tiles[0].y - clipArea.y) <= 1e-9
      && Math.abs(tiles[0].w - clipArea.w) <= 1e-9
      && Math.abs(tiles[0].h - clipArea.h) <= 1e-9
      && Math.abs(clipArea.x - box.x) <= 1e-9
      && Math.abs(clipArea.y - box.y) <= 1e-9
      && Math.abs(clipArea.w - box.w) <= 1e-9
      && Math.abs(clipArea.h - box.h) <= 1e-9
    ) {
      return null;
    }
    return tiles;
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Conic procedural params
// ---------------------------------------------------------------------------

// Center tokens from a conic `at ...` descriptor. The `<position>` text is
// parsed by canonical `parseBackgroundPosition` (which also accepts the
// 3/4-value edge-offset forms) and bridged to the M854 center token shape:
// `{ type:'length', length }` or `{ type:'keyword', keyword[, offset] }`.
// Missing/invalid descriptors default to center.
function parseConicCenter(descriptor) {
  const fallback = {
    x: { type: 'keyword', keyword: 'center' },
    y: { type: 'keyword', keyword: 'center' },
  };
  if (typeof descriptor !== 'string') return fallback;
  const match = /^at\s+([\s\S]+)$/i.exec(descriptor.trim());
  if (!match) return fallback;
  const canonical = cachedCanonicalPosition(match[1].trim());
  if (canonical === null) return fallback;
  const entry = entryFromCanonicalPosition(canonical);
  if (!entry) return fallback;
  const toCenterToken = (axis) => {
    if (!axis || typeof axis !== 'object') return null;
    if (axis.type === 'length') return { type: 'length', length: axis.length };
    if (axis.type !== 'keyword' || typeof axis.keyword !== 'string') return null;
    return axis.offset
      ? { type: 'keyword', keyword: axis.keyword, offset: axis.offset }
      : { type: 'keyword', keyword: axis.keyword };
  };
  const x = toCenterToken(entry.x);
  const y = toCenterToken(entry.y);
  if (!x || !y) return fallback;
  return { x, y };
}

// Normalize a vars carrier (Map, plain object, or lookup function) into the
// Map the bound value core adapter's `resolveVars` consumes (it accepts
// Map / plain object / [k, v] entries, never a callback). Custom-property
// names are collected from the declaration text (and transitively from the
// resolved values, so nested `--a: var(--b)` chains resolve), each lookup is
// guarded so hostile getters/iterators degrade to the inline `var()`
// fallback, and the result is bounded by the CSS custom-property name set.
// Never throws on hostile input.
const VAR_NAME_RE = /--[A-Za-z0-9_-]+/g;
const VAR_MATERIALIZE_LIMIT = 256;

function materializeVarsForText(text, vars) {
  const entries = new Map();
  if (typeof text !== 'string' || text.indexOf('--') < 0) return entries;
  const pending = [];
  const seen = new Set();
  const enqueue = (source) => {
    VAR_NAME_RE.lastIndex = 0;
    let match;
    while ((match = VAR_NAME_RE.exec(source)) !== null) {
      const name = match[0];
      if (seen.has(name)) continue;
      seen.add(name);
      pending.push(name);
    }
  };
  enqueue(text);
  while (pending.length > 0 && entries.size < VAR_MATERIALIZE_LIMIT) {
    const name = pending.shift();
    let raw;
    try {
      if (typeof vars === 'function') raw = vars(name);
      else if (vars instanceof Map) raw = vars.has(name) ? vars.get(name) : undefined;
      else if (vars && typeof vars === 'object') raw = vars[name];
      else raw = undefined;
    } catch (_varLookupError) {
      raw = undefined;
    }
    if (raw === undefined || raw === null) continue;
    let value;
    try {
      value = String(raw);
    } catch (_varValueError) {
      continue;
    }
    entries.set(name, value);
    enqueue(value);
  }
  return entries;
}

// M899: resolve a raw `var(--name[, fallback])` stop-position token (string
// form, as produced when a gradient record reaches this module without the
// resolver's var() substitution) through the bound value core adapter's
// `resolveVars`. Returns the substituted token text, or null when it is not a
// bare var(), the variable is unset without a fallback, or substitution would
// recurse. Plain values pass through unchanged.
function substituteVarToken(token, vars) {
  if (typeof token !== 'string') return null;
  const text = token.trim();
  if (!VAR_PREFIX_RE.test(text)) return text;
  const resolved = requireValueCoreAdapter('resolveVars').resolveVars(text, materializeVarsForText(text, vars));
  return typeof resolved === 'string' ? resolved.trim() : null;
}

// M899: concrete numeric stop offset (fraction of the conic sweep) from one
// resolver stop. Accepts: numeric `position`/`offset`; a raw string position
// (`'40%'`, `'144deg'`, `'var(--charge, 0%)'`) resolved through `vars`;
// a `{value, unit}` length/angle object (percent -> /100, deg/rad/grad/
// turn -> degrees/360); or a length stop whose unit is '%'/'deg' etc.
// Returns null when nothing concrete can be derived (the CSS fixup then
// treats the stop as omitted, exactly like an unpositioned stop).
function conicStopOffset(stop, vars) {
  const numeric = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const fromLengthObject = (len) => {
    if (!len || typeof len !== 'object') return null;
    const value = numeric(len.value);
    if (value === null || typeof len.unit !== 'string') return null;
    const unit = len.unit.toLowerCase();
    if (unit === '%') return value / 100;
    if (unit === 'deg') return value / 360;
    if (unit === 'rad') return (value * 180) / Math.PI / 360;
    if (unit === 'grad') return value * 0.9 / 360;
    if (unit === 'turn') return value;
    return null;
  };
  const fromToken = (token) => {
    if (typeof token !== 'string') return null;
    const substituted = substituteVarToken(token, vars);
    if (substituted === null || substituted === '') return null;
    const text = substituted.trim().toLowerCase();
    if (text.endsWith('%')) {
      const n = numeric(Number(text.slice(0, -1)));
      return n === null ? null : n / 100;
    }
    const angle = CONIC_ANGLE_LOWER_RE.exec(text);
    if (angle) {
      const value = Number(angle[1]);
      if (!Number.isFinite(value)) return null;
      if (angle[2] === 'deg') return value / 360;
      if (angle[2] === 'rad') return (value * 180) / Math.PI / 360;
      if (angle[2] === 'grad') return value * 0.9 / 360;
      return value;
    }
    const bare = numeric(Number(text));
    return bare !== null && text !== '' ? bare : null;
  };
  const positionRes = safeGet(stop, 'position');
  const candidates = [
    positionRes.ok ? positionRes.value : undefined,
    safeGet(stop, 'offset').value,
    safeGet(stop, 'length').value,
    safeGet(stop, 'rawPosition').value,
    safeGet(stop, 'raw').value,
  ];
  for (const candidate of candidates) {
    const asNumber = numeric(candidate);
    if (asNumber !== null) return asNumber;
    const asLength = fromLengthObject(candidate);
    if (asLength !== null) return asLength;
    const asToken = fromToken(candidate);
    if (asToken !== null) return asToken;
  }
  return null;
}

function normalizeStopColor(raw) {
  if (!raw || typeof raw !== 'object') return [0, 0, 0, 1];
  const channel = (value) => {
    const n = finiteNumber(value);
    return n === null ? 0 : Math.min(1, Math.max(0, n));
  };
  const r = channel(raw.r);
  const g = channel(raw.g);
  const b = channel(raw.b);
  const aRaw = finiteNumber(raw.a);
  const a = aRaw === null ? 1 : Math.min(1, Math.max(0, aRaw));
  return [r, g, b, a];
}

// CSS Images stop fixup for offset-bearing stops: first/last default to
// 0/1, omitted runs spread evenly, then offsets clamp non-decreasing.
// Length stops (offset null with a raw length) stay unresolved.
function fixupConicStops(stops) {
  const out = stops.map((stop) => ({ ...stop }));
  const n = out.length;
  if (n === 0) return out;
  const resolvable = (stop) => stop.offset === null && !stop.length;
  if (n >= 2) {
    if (resolvable(out[0])) out[0].offset = 0;
    if (resolvable(out[n - 1])) out[n - 1].offset = 1;
  } else if (resolvable(out[0])) {
    out[0].offset = 0;
  }
  let i = 0;
  while (i < n) {
    if (!resolvable(out[i])) { i += 1; continue; }
    let end = i;
    while (end < n && resolvable(out[end])) end += 1;
    const before = i > 0 && typeof out[i - 1].offset === 'number' ? out[i - 1].offset : null;
    const after = end < n && typeof out[end].offset === 'number' ? out[end].offset : null;
    for (let k = i; k < end; k += 1) {
      if (before !== null && after !== null) {
        out[k].offset = before + ((after - before) * (k - i + 1)) / (end - i + 1);
      } else if (before !== null) {
        out[k].offset = before;
      } else if (after !== null) {
        out[k].offset = after;
      } else {
        out[k].offset = 0;
      }
    }
    i = end;
  }
  let prev = null;
  for (const stop of out) {
    if (typeof stop.offset === 'number') {
      if (prev !== null && stop.offset < prev) stop.offset = prev;
      prev = stop.offset;
    }
  }
  return out;
}

/**
 * Normalize a resolver conic gradient record (`{ type:'conic', angle,
 * descriptor, repeating?, stops }`) into renderable procedural parameters:
 * `{ kind:'conic', repeating, angleDeg, fromAngleDeg, center, stops }`.
 * `fromAngleDeg` is the authored `from` angle (null when omitted);
 * `angleDeg` is the same angle normalized to [0, 360) with default 0.
 * Stop colors become `[r,g,b,a]` arrays; offsets get the CSS fixup
 * (length stops keep `offset: null` plus their raw `length`).
 *
 * M899: stop positions are emitted as concrete fractions whenever they can
 * be derived. Besides the resolver's numeric `position`, raw string tokens
 * (`'40%'`, `'144deg'`) and `{value, unit}` length/angle objects resolve,
 * and a bare `var(--name[, fallback])` token resolves through the optional
 * second argument `vars` (a Map or plain object of custom-property values,
 * e.g. crossy-road's per-frame `--charge`): `%` -> /100, angles -> /360.
 * The `length` field is kept only for unit-bearing length stops (px/em/…)
 * whose offset is not a conic fraction; percent/angle length stops fold
 * into `offset` and drop `length` so consumers never see an unresolved
 * stop for the charge-orb pattern. Also accepts `fromAngleDeg`/`from`
 * (string angle token) as the angle carrier. Never throws on CSS input; typed
 * `ValueCoreAdapterError` kernel faults from the conic center parse propagate.
 *
 * @param {*} gradient
 * @param {Map<string,string>|object} [vars] custom-property values for var() stop tokens
 * @returns {object|null}
 */
const CONIC_FROM_ANGLE_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)$/i;
const CONIC_ANGLE_LOWER_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)$/;
const VAR_PREFIX_RE = /^var\(/i;
const CONIC_PARAMS_CACHE_LIMIT = 256;
const CONIC_PARAMS_MAX_STOPS = 64;
const conicParamsCache = new Map();

function cloneConicParamsValue(value) {
  if (Array.isArray(value)) {
    const arr = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) arr[i] = cloneConicParamsValue(value[i]);
    return arr;
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cloneConicParamsValue(value[key]);
    return out;
  }
  return value;
}

function pushConicSigToken(sig, v) {
  sig.push(v);
  if (v && typeof v === 'object') {
    if (Array.isArray(v)) {
      sig.push(v.length, v[0], v[1], v[2], v[3]);
    } else {
      sig.push(v.value, v.unit, v.r, v.g, v.b);
    }
  } else {
    sig.push(undefined, undefined, undefined, undefined, undefined);
  }
}

function readConicCacheSig(gradient) {
  const angle = safeGet(gradient, 'angle');
  const fromAngleDeg = safeGet(gradient, 'fromAngleDeg');
  const from = safeGet(gradient, 'from');
  const descriptor = safeGet(gradient, 'descriptor');
  const repeating = safeGet(gradient, 'repeating');
  const stopsRead = safeGet(gradient, 'stops');
  if (!angle.ok || !fromAngleDeg.ok || !from.ok || !descriptor.ok || !repeating.ok || !stopsRead.ok) return null;
  const stops = stopsRead.value;
  const sig = [];
  pushConicSigToken(sig, angle.value);
  pushConicSigToken(sig, fromAngleDeg.value);
  pushConicSigToken(sig, from.value);
  pushConicSigToken(sig, descriptor.value);
  pushConicSigToken(sig, repeating.value);
  if (!Array.isArray(stops)) {
    sig.push(null, -1);
    return sig;
  }
  if (stops.length > CONIC_PARAMS_MAX_STOPS) return null;
  const iterRead = safeGet(stops, Symbol.iterator);
  if (!iterRead.ok) return null;
  sig.push(stops, stops.length, iterRead.value);
  for (let i = 0; i < stops.length; i += 1) {
    const stopRead = safeGet(stops, i);
    if (!stopRead.ok) return null;
    const stop = stopRead.value;
    if (!stop || typeof stop !== 'object') {
      sig.push(stop);
      for (let k = 0; k < 24; k += 1) sig.push(undefined);
      continue;
    }
    const offset = safeGet(stop, 'offset');
    const position = safeGet(stop, 'position');
    const color = safeGet(stop, 'color');
    const length = safeGet(stop, 'length');
    if (!offset.ok || !position.ok || !color.ok || !length.ok) return null;
    sig.push(stop);
    pushConicSigToken(sig, offset.value);
    pushConicSigToken(sig, position.value);
    pushConicSigToken(sig, color.value);
    pushConicSigToken(sig, length.value);
  }
  return sig;
}

export function conicProceduralParams(gradient, vars) {
  if (!gradient || typeof gradient !== 'object' || (vars !== undefined && vars !== null)) {
    return computeConicProceduralParams(gradient, vars);
  }
  let adapter = null;
  try {
    adapter = resolveValueCoreAdapter();
  } catch {
    return computeConicProceduralParams(gradient, vars);
  }
  if (adapter === null || adapter === undefined) return computeConicProceduralParams(gradient, vars);
  const sig = readConicCacheSig(gradient);
  if (sig === null) return computeConicProceduralParams(gradient, vars);
  const cached = conicParamsCache.get(gradient);
  if (cached !== undefined && cached.adapter === adapter && cached.sig.length === sig.length) {
    let hit = true;
    for (let i = 0; i < cached.sig.length; i += 1) {
      if (!Object.is(cached.sig[i], sig[i])) { hit = false; break; }
    }
    if (hit) return cloneConicParamsValue(cached.params);
  }
  const params = computeConicProceduralParams(gradient, vars);
  if (params !== null && sig.length > 0) {
    if (conicParamsCache.size >= CONIC_PARAMS_CACHE_LIMIT) {
      conicParamsCache.delete(conicParamsCache.keys().next().value);
    }
    conicParamsCache.set(gradient, { adapter, sig: sig.slice(), params: cloneConicParamsValue(params) });
  }
  return params;
}

function computeConicProceduralParams(gradient, vars) {
  if (!gradient || typeof gradient !== 'object') return null;
  try {
    let angleRaw = finiteNumber(safeGet(gradient, 'angle').value);
    if (angleRaw === null) angleRaw = finiteNumber(safeGet(gradient, 'fromAngleDeg').value);
    if (angleRaw === null) {
      const fromRaw = safeGet(gradient, 'from').value;
      if (typeof fromRaw === 'string') {
        const substituted = substituteVarToken(fromRaw, vars);
        const match = substituted === null ? null : CONIC_FROM_ANGLE_RE.exec(substituted.trim());
        if (match) {
          const value = Number(match[1]);
          if (Number.isFinite(value)) {
            const unit = match[2].toLowerCase();
            angleRaw = unit === 'deg' ? value
              : unit === 'rad' ? (value * 180) / Math.PI
              : unit === 'grad' ? value * 0.9
              : value * 360;
          }
        }
      } else if (typeof fromRaw === 'number' && Number.isFinite(fromRaw)) {
        angleRaw = fromRaw;
      }
    }
    const angleDeg = angleRaw === null ? 0 : ((angleRaw % 360) + 360) % 360;
    const descriptorRes = safeGet(gradient, 'descriptor');
    const descriptor = descriptorRes.ok && typeof descriptorRes.value === 'string' ? descriptorRes.value : null;
    const repeatingRes = safeGet(gradient, 'repeating');
    const stopsRaw = safeGet(gradient, 'stops');
    const rawStops = stopsRaw.ok && Array.isArray(stopsRaw.value) ? stopsRaw.value : [];
    const stops = [];
    for (const stop of rawStops) {
      if (!stop || typeof stop !== 'object') continue;
      const offset = conicStopOffset(stop, vars);
      const lengthRes = safeGet(stop, 'length');
      let length = null;
      if (lengthRes.ok && lengthRes.value && typeof lengthRes.value === 'object') {
        const lv = finiteNumber(safeGet(lengthRes.value, 'value').value);
        const lu = safeGet(lengthRes.value, 'unit').value;
        // Percent/angle length stops are conic fractions: they already
        // folded into `offset` above, so keep `length` only for true
        // length units (px/em/rem/…) that stay symbolic.
        if (lv !== null && typeof lu === 'string' && offset === null) length = { value: lv, unit: lu };
      }
      stops.push({ offset, ...(length ? { length } : {}), color: normalizeStopColor(safeGet(stop, 'color').value) });
    }
    return {
      kind: 'conic',
      repeating: repeatingRes.ok && repeatingRes.value === true,
      angleDeg,
      fromAngleDeg: angleRaw,
      center: parseConicCenter(descriptor),
      stops: fixupConicStops(stops),
    };
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return null;
  }
}

/**
 * M899: build conic procedural params for every conic layer in a resolver
 * layer list (`[{ type:'gradient', gradient:{type:'conic',…} }]`), resolving
 * `var()` stop tokens (e.g. `--charge`) through `vars`. Returns a
 * `Map<layerIndex, procedural>` (empty when no conic layer is present).
 * Never throws on CSS input; typed `ValueCoreAdapterError` kernel faults
 * propagate; hostile layers are skipped.
 *
 * @param {*} layers
 * @param {Map<string,string>|object} [vars]
 * @returns {Map<number, object>}
 */
export function conicParamsForLayers(layers, vars) {
  const out = new Map();
  if (!Array.isArray(layers)) return out;
  try {
    for (let i = 0; i < layers.length; i += 1) {
      const layer = safeGet(layers, i);
      if (!layer.ok || !layer.value || typeof layer.value !== 'object') continue;
      if (safeGet(layer.value, 'type').value !== 'gradient') continue;
      const gradient = safeGet(layer.value, 'gradient').value;
      if (!gradient || typeof gradient !== 'object') continue;
      const kind = safeGet(gradient, 'type').value;
      const altKind = safeGet(gradient, 'kind').value;
      const typeKind = safeGet(gradient, 'gradientType').value;
      const isConic = [kind, altKind, typeKind].some(
        (value) => typeof value === 'string' && value.trim().toLowerCase() === 'conic',
      );
      if (!isConic) continue;
      const params = conicProceduralParams(gradient, vars);
      if (params) out.set(i, params);
    }
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return out;
  }
  return out;
}

/**
 * M899: re-derive concrete conic procedural params for a layer list from the
 * node's raw `background-image` text plus its custom-property values. This
 * is the `var(--charge)`-driven path: when the resolver already substituted
 * vars the re-parse is identical, and when it did not (or substituted a
 * stale frame value) the text + current `vars` win. `vars` may be a
 * Map/plain object or a lookup function `(name) => string|undefined`.
 * Returns `Map<layerIndex, procedural>`; empty when the text carries no
 * conic layer or cannot be parsed. Never throws on CSS input; typed
 * `ValueCoreAdapterError` kernel faults propagate.
 *
 * @param {*} backgroundImageText raw `background-image` declaration text
 * @param {Map<string,string>|object|function} [vars]
 * @param {{currentColor?:object}} [opts]
 * @returns {Map<number, object>}
 */
export function conicParamsFromBackgroundImage(backgroundImageText, vars, opts = {}) {
  const out = new Map();
  if (typeof backgroundImageText !== 'string' || !backgroundImageText.trim()) return out;
  try {
    // The kernel rejects raw var() tokens, so resolve var() first through the
    // bound value core adapter's `resolveVars` — including inside stop lists
    // (`color var(--charge, 0%)`). Unresolvable tokens (no value, no
    // fallback) fail closed to null and the re-parse yields an empty map
    // (CSS likewise invalidates the declaration at computed-value time).
    let text = backgroundImageText;
    // Strip a leading `background-image:` declaration wrapper if present.
    const declMatch = /background-image\s*:\s*([\s\S]+)$/i.exec(text.trim());
    if (declMatch) text = declMatch[1].trim().replace(/;\s*$/, '');
    const resolvedText = requireValueCoreAdapter('resolveVars')
      .resolveVars(text, materializeVarsForText(text, vars));
    if (typeof resolvedText !== 'string') return out;
    let layers = null;
    try {
      layers = requireValueCoreAdapter('parseBackgroundImageLayers').parseBackgroundImageLayers(resolvedText, opts);
    } catch (error) {
      rethrowValueCoreAdapterError(error);
      layers = null;
    }
    if (!layers) return out;
    for (let i = 0; i < layers.length; i += 1) {
      const layer = layers[i];
      if (!layer || layer.type !== 'gradient' || !layer.gradient) continue;
      if (layer.gradient.type !== 'conic') continue;
      const params = conicProceduralParams(layer.gradient, vars);
      if (params) out.set(i, params);
    }
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return out;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Plan application (assembly draw boundary)
// ---------------------------------------------------------------------------

function mirrorKey(nodeId, pseudo) {
  return `${nodeId}|${pseudo || ''}`;
}

// M1456: px length of a conic center axis component against one
// gradient-box axis. Resolves through the bound value core adapter with the
// axis as percentage base (the gradient box has no image-size span; the conic
// plan item carries no font context, so em/rem use 16px defaults).
function conicCenterLengthPx(length, axisSize) {
  if (!length || typeof length !== 'object') return null;
  const unit = safeGet(length, 'unit').value;
  if (unit === '') {
    return finiteNumber(safeGet(length, 'value').value);
  }
  const px = resolveLengthViaValueCore(length, {
    parentFontSize: 16,
    rootFontSize: 16,
    viewport: { width: 0, height: 0 },
    percentBase: axisSize,
  });
  return typeof px === 'number' && Number.isFinite(px) ? px : null;
}

// M974: numeric CSS-px value of one M854 conic center axis token (the
// `parseConicCenter` output shape) against one box axis. Length tokens
// resolve through canonical `resolveLength` (percentages against the axis);
// keywords map to the start/center/end fractions and an edge keyword's
// offset moves inward (`left 10px` = 10, `right 10px` = axisSize - 10;
// percentages are relative to the gradient-box axis). Returns null when
// the token cannot resolve (unknown keyword, unsupported unit, hostile
// shape) so the caller keeps the M900 box-center default for that axis
// only. Never throws.
function conicCenterAxisPx(token, axisSize) {
  try {
    if (!token || typeof token !== 'object') return null;
    const typeRes = safeGet(token, 'type');
    const type = typeRes.ok ? typeRes.value : null;
    if (type === 'keyword') {
      const kwRes = safeGet(token, 'keyword');
      if (!kwRes.ok || typeof kwRes.value !== 'string') return null;
      const keyword = kwRes.value.trim().toLowerCase();
      const offRes = safeGet(token, 'offset');
      const offsetPx = offRes.ok ? conicCenterLengthPx(offRes.value, axisSize) : null;
      if (keyword === 'left' || keyword === 'top') return offsetPx === null ? 0 : offsetPx;
      if (keyword === 'center') return axisSize * 0.5;
      if (keyword === 'right' || keyword === 'bottom') {
        return offsetPx === null ? axisSize : axisSize - offsetPx;
      }
      return null;
    }
    if (type === 'length') {
      const lenRes = safeGet(token, 'length');
      if (!lenRes.ok || !lenRes.value || typeof lenRes.value !== 'object') return null;
      return conicCenterLengthPx(lenRes.value, axisSize);
    }
    return null;
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return null;
  }
}

// M974: convert one runtime-emitted linear-gradient plan item that carries
// a conic gradient (the adapter's paintable conic layer, emitted by the
// runtime as LINEAR_GRAD because `air-runtime/render-plan` has no conic
// branch — out of M974 scope) into the exact M900 conic plan item shape
// `air-render/batch.createInstanceFields` already packs: numeric kind 10
// (`CONIC_GRAD`), `extra = [fromAngleDeg, centerX, centerY, borderWidth]`,
// `uvRect = [stopBase, stopCount, 0, 0]` (radial slot discipline), and
// `gradient = { kind: 'conic', angleDeg, fromAngleDeg, center, stops,
// repeating }` with NO pre-interned `stopBase`, so the renderer's
// `planItemHasConicGradient` repack interns the stops into the render
// gradient table and stamps the packed slots. The item's stops already
// carry the runtime's opacity scaling and CSS fixup (and the adapter's
// concrete var-resolved offsets), and its rect/radius/clip/matrix/colors
// pass through untouched, so the M900 shader sweep starts at the CSS
// `from` angle (shader angle 0 = 12 o'clock, clockwise positive — the
// authored `fromAngleDeg`, negative angles included, wraps in the shader's
// `fract`). Tile clones reuse this conversion (their gradient already
// carries the conic carrier). Returns null when the procedural params
// cannot produce a paintable conic gradient (no stops, hostile fields);
// the caller then keeps the metadata-only mirror and drops the item.
// Never throws.
function conicPlanItemFromLinear(item, procedural) {
  try {
    if (!item || typeof item !== 'object' || !procedural || typeof procedural !== 'object') return null;
    const kindRes = safeGet(procedural, 'kind');
    if (!kindRes.ok || kindRes.value !== 'conic') return null;
    const stopsRes = safeGet(item, 'gradient');
    const sourceGradient = stopsRes.ok ? stopsRes.value : null;
    const stopsRawRes = sourceGradient && typeof sourceGradient === 'object'
      ? safeGet(sourceGradient, 'stops') : { ok: false, value: null };
    const stopsRaw = stopsRawRes.ok && Array.isArray(stopsRawRes.value) ? stopsRawRes.value : null;
    if (!stopsRaw || stopsRaw.length === 0) return null;
    const stops = [];
    for (const stop of stopsRaw) {
      if (!stop || typeof stop !== 'object') return null;
      const offRes = safeGet(stop, 'offset');
      const offset = offRes.ok ? finiteNumber(offRes.value) : null;
      if (offset === null) return null;
      const colRes = safeGet(stop, 'color');
      const color = colRes.ok && Array.isArray(colRes.value) && colRes.value.length >= 4
        ? colRes.value.slice(0, 4) : null;
      if (!color || !color.every((n) => Number.isFinite(n))) return null;
      stops.push({ offset, color });
    }
    const rectRes = safeGet(item, 'rect');
    const rect = rectRes.ok && Array.isArray(rectRes.value) && rectRes.value.length >= 4 ? rectRes.value : null;
    if (!rect) return null;
    const w = finiteNumber(rect[2]);
    const h = finiteNumber(rect[3]);
    if (w === null || h === null || !(w > 0) || !(h > 0)) return null;
    const fromRes = safeGet(procedural, 'fromAngleDeg');
    const fromAngleDeg = fromRes.ok ? finiteNumber(fromRes.value) : null;
    const angleRes = safeGet(procedural, 'angleDeg');
    const angleDeg = angleRes.ok ? finiteNumber(angleRes.value) : null;
    const effectiveFrom = fromAngleDeg !== null ? fromAngleDeg : (angleDeg !== null ? angleDeg : 0);
    const centerRes = safeGet(procedural, 'center');
    const center = centerRes.ok && centerRes.value && typeof centerRes.value === 'object' ? centerRes.value : null;
    let cx = w * 0.5;
    let cy = h * 0.5;
    if (center) {
      const cxToken = safeGet(center, 'x').value;
      const cyToken = safeGet(center, 'y').value;
      const px = conicCenterAxisPx(cxToken, w);
      const py = conicCenterAxisPx(cyToken, h);
      if (px !== null) cx = px;
      if (py !== null) cy = py;
    }
    const repRes = safeGet(procedural, 'repeating');
    const repeating = repRes.ok && repRes.value === true;
    const gradient = {
      kind: 'conic',
      type: 'conic',
      angleDeg: effectiveFrom,
      fromAngleDeg: effectiveFrom,
      center: {
        x: cx,
        y: cy,
      },
      stops,
      repeating,
    };
    const extraRes = safeGet(item, 'extra');
    const bw = extraRes.ok && Array.isArray(extraRes.value) && extraRes.value.length >= 4
      ? Math.max(0, finiteNumber(extraRes.value[3]) ?? 0) : 0;
    return {
      ...item,
      kind: 10,
      gradient,
      extra: [effectiveFrom, cx, cy, bw],
      uvRect: [0, stops.length, 0, 0],
    };
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return null;
  }
}

function cloneGradientForTile(gradient) {
  if (!gradient || typeof gradient !== 'object') return gradient;
  const copy = { ...gradient };
  if (Array.isArray(gradient.stops)) {
    copy.stops = gradient.stops.map((stop) => (
      stop && typeof stop === 'object'
        ? { ...stop, ...(Array.isArray(stop.color) ? { color: stop.color.slice() } : {}) }
        : stop
    ));
  }
  return copy;
}

// Sub-rectangle of a url tile inside the positioned image, as fractions of
// the source item's uvRect span. `area`/`image` reuse the positioning-area
// math of `resolveLayerTileRects` (same box, same insets, same ctx), so the
// fractions line up with the tile's unclipped origin: a tile is the
// intersection of one image placement with the painting area. Returns null
// when the geometry has no concrete image size / positioning area to map
// against (the caller keeps the full uvRect, i.e. the legacy sample).
function cloneTileUv(uvRect, geom, box, tile, natural, geometry, ctx) {
  try {
    const sizeCtx = {
      fontSize: finiteNumber(ctx?.fontSize) ?? 16,
      rootFontSize: finiteNumber(ctx?.rootFontSize) ?? 16,
      viewport: ctx?.viewport && typeof ctx.viewport === 'object' ? ctx.viewport : { width: 0, height: 0 },
    };
    const area = resolveOriginArea(box, geom.origin, geometry);
    if (!(area.w > 0) || !(area.h > 0)) return null;
    const image = resolveImageSize(geom.size, area, natural, sizeCtx);
    if (!(image.w > 0) || !(image.h > 0)) return null;
    const position = geom.position || parseBackgroundPositionEntry('0% 0%');
    const originX = resolvePositionAxisPx(position.x, area.x, area.w, image.w, sizeCtx);
    const originY = resolvePositionAxisPx(position.y, area.y, area.h, image.h, sizeCtx);
    const repeat = geom.repeat && typeof geom.repeat === 'object' ? geom.repeat : { x: 'repeat', y: 'repeat' };
    const xIntervals = tileAxisIntervals(area.x, area.w, image.w, originX, repeat.x);
    const yIntervals = tileAxisIntervals(area.y, area.h, image.h, originY, repeat.y);
    // Tile rects are clipped placements; recover the placement origin by
    // walking the axis intervals for the one containing the tile edge.
    const placement = (tileStart, tileSize, intervals) => {
      for (const interval of intervals) {
        if (tileStart >= interval.start - 1e-9 && tileStart + tileSize <= interval.start + interval.size + 1e-9) {
          return interval;
        }
      }
      return null;
    };
    const xPlacement = placement(tile.x, tile.w, xIntervals);
    const yPlacement = placement(tile.y, tile.h, yIntervals);
    if (!xPlacement || !yPlacement) return null;
    const [u0, v0, u1, v1] = uvRect;
    if (![u0, v0, u1, v1].every((n) => Number.isFinite(n))) return null;
    const fx0 = (tile.x - xPlacement.start) / xPlacement.size;
    const fx1 = (tile.x + tile.w - xPlacement.start) / xPlacement.size;
    const fy0 = (tile.y - yPlacement.start) / yPlacement.size;
    const fy1 = (tile.y + tile.h - yPlacement.start) / yPlacement.size;
    const clamp01 = (n) => Math.min(1, Math.max(0, n));
    return [
      u0 + clamp01(fx0) * (u1 - u0),
      v0 + clamp01(fy0) * (v1 - v0),
      u0 + clamp01(fx1) * (u1 - u0),
      v0 + clamp01(fy1) * (v1 - v0),
    ];
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return null;
  }
}

function screenRectOfItems(items, indexes) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let found = false;
  for (const index of indexes) {
    const item = items[index];
    if (!item || !Array.isArray(item.rect) || item.rect.length < 4) continue;
    found = true;
    minX = Math.min(minX, item.rect[0]);
    minY = Math.min(minY, item.rect[1]);
    maxX = Math.max(maxX, item.rect[0] + item.rect[2]);
    maxY = Math.max(maxY, item.rect[1] + item.rect[3]);
  }
  if (!found) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/**
 * Apply resolved background geometry + conic procedural params to a render
 * plan (the draw view handed to the renderer). `infoByKey` maps
 * `"<nodeId>|<pseudo>"` to `{ geometry, conic: Map<index, procedural> }`
 * as collected by the assembly. Paintable `single` gradient and `image`
 * url layers are retiled into their resolved rectangles (cloned items at
 * the original paint position); repeating-gradient paints keep their
 * items and record the geometry symbolically; conic mirror layers gain
 * `procedural`, and conic-only nodes gain a metadata-only mirror entry.
 *
 * Returns `{ changed, plan }` where `plan` is a new plan object when
 * anything changed (input is never mutated), otherwise the input plan.
 * Never throws.
 *
 * @param {object} plan render plan / draw view
 * @param {Map<string, object>} infoByKey
 * @param {{naturalSizeOf?: function(string): ({width:number,height:number}|null), maxTiles?: number}} [opts]
 * @returns {{changed:boolean, plan:object}}
 */
export function applyBackgroundGeometryToPlan(plan, infoByKey, opts = {}) {
  try {
    if (!plan || typeof plan !== 'object' || !Array.isArray(plan.items)) return { changed: false, plan };
    if (!infoByKey || typeof infoByKey.get !== 'function') return { changed: false, plan };
    const naturalSizeOf = typeof opts.naturalSizeOf === 'function' ? opts.naturalSizeOf : () => null;
    const items = plan.items;
    const mirror = Array.isArray(plan.backgroundLayers) ? plan.backgroundLayers : [];
    const mirrorByKey = new Map();
    for (const entry of mirror) {
      if (entry && typeof entry === 'object') mirrorByKey.set(mirrorKey(entry.nodeId, entry.pseudo), entry);
    }
    // Per-layer replacements: old item index range -> tile clone items.
    const replacements = new Map();
    const mirrorUpdates = new Map(); // mirror entry -> Map<layerIndex, patch>
    let changed = false;
    const noteLayer = (entry, index, patch) => {
      if (!mirrorUpdates.has(entry)) mirrorUpdates.set(entry, new Map());
      mirrorUpdates.get(entry).set(index, { ...(mirrorUpdates.get(entry).get(index) || {}), ...patch });
      changed = true;
    };
    for (const entry of mirror) {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.layers)) continue;
      const info = infoByKey.get(mirrorKey(entry.nodeId, entry.pseudo));
      if (!info) continue;
      const entryIndexes = [];
      for (const layer of entry.layers) {
        if (layer && Number.isInteger(layer.itemIndex) && Number.isInteger(layer.itemCount) && layer.itemCount > 0) {
          for (let k = 0; k < layer.itemCount; k += 1) entryIndexes.push(layer.itemIndex + k);
        }
      }
      const entryBox = screenRectOfItems(items, entryIndexes);
      for (const layer of entry.layers) {
        if (!layer || typeof layer !== 'object') continue;
        const index = layer.index;
        const geom = info.geometry?.layers?.[index];
        if (layer.type === 'conic-gradient' && info.conic && info.conic.has(index)) {
          // M935: conic layers carry their repeat flags too — the resolved
          // geometry capture in `buildLayerGeometryStamp` reads it back, and
          // the synthesized conic-only entries below stamp the same fields.
          noteLayer(entry, index, {
            procedural: info.conic.get(index),
            ...(geom ? { backgroundGeometry: geom, backgroundRepeat: coerceRepeatEntry(geom.repeat) } : {}),
          });
          continue;
        }
        // M974: a paintable conic layer reached the runtime as a
        // LINEAR_GRAD item (`air-runtime/render-plan` coerces non-radial
        // kinds to linear). Convert its single item to the exact M900
        // conic item shape; sized conic layers fall through to the tiled
        // path below, whose clones keep the conic carrier (per-tile
        // center re-resolution). Without geometry the converted item is
        // the replacement itself.
        const conicProcedural = info.conic && info.conic.has(index)
          ? info.conic.get(index) : null;
        if (conicProcedural && layer.type === 'gradient' && layer.paint === 'single'
          && Number.isInteger(layer.itemIndex) && Number.isInteger(layer.itemCount)
          && layer.itemCount === 1 && !geom) {
          const sourceItem = items[layer.itemIndex];
          const converted = sourceItem ? conicPlanItemFromLinear(sourceItem, conicProcedural) : null;
          if (converted) {
            replacements.set(layer.itemIndex, { count: 1, items: [converted] });
            noteLayer(entry, index, {
              procedural: conicProcedural,
              paint: 'single',
            });
          } else {
            replacements.set(layer.itemIndex, { count: 1, items: [] });
            noteLayer(entry, index, {
              procedural: conicProcedural,
              paint: 'metadata-only',
              reason: 'conic-unresolved',
              itemCount: 0,
            });
          }
          continue;
        }
        if (!geom) continue;
        const paint = layer.paint;
        const tileable = (paint === 'single' && layer.type === 'gradient')
          || (paint === 'image' && layer.type === 'url');
        if (!tileable) {
          noteLayer(entry, index, { backgroundGeometry: geom, backgroundRepeat: coerceRepeatEntry(geom.repeat) });
          continue;
        }
        if (!Number.isInteger(layer.itemIndex) || !Number.isInteger(layer.itemCount) || layer.itemCount < 1) continue;
        if (!entryBox) continue;
        const source = items[layer.itemIndex];
        if (!source || !Array.isArray(source.rect)) continue;
        let natural = null;
        if (layer.type === 'url') {
          const url = typeof layer.url === 'string' ? layer.url : source.src;
          if (typeof url === 'string') {
            const found = naturalSizeOf(url);
            natural = found && typeof found === 'object' ? found : null;
          }
        }
        const tiles = resolveLayerTileRects(entryBox, geom, info.geometry, natural, {
          fontSize: info.fontSize,
          rootFontSize: info.rootFontSize,
          viewport: info.viewport,
        });
        if (tiles === null) {
          // M974: full-box geometry keeps the legacy paint rect, but a
          // conic layer still converts to its M900 item shape here.
          if (conicProcedural && layer.type === 'gradient' && layer.paint === 'single'
            && layer.itemCount === 1) {
            const converted = conicPlanItemFromLinear(source, conicProcedural);
            if (converted) {
              replacements.set(layer.itemIndex, { count: 1, items: [converted] });
              noteLayer(entry, index, {
                procedural: conicProcedural,
                paint: 'single',
                backgroundGeometry: geom,
                backgroundRepeat: coerceRepeatEntry(geom.repeat),
              });
              continue;
            }
            replacements.set(layer.itemIndex, { count: 1, items: [] });
            noteLayer(entry, index, {
              procedural: conicProcedural,
              paint: 'metadata-only',
              reason: 'conic-unresolved',
              itemCount: 0,
              backgroundGeometry: geom,
              backgroundRepeat: coerceRepeatEntry(geom.repeat),
            });
            continue;
          }
          noteLayer(entry, index, { backgroundGeometry: geom, backgroundRepeat: coerceRepeatEntry(geom.repeat) });
          continue;
        }
        if (tiles.length === 0) {
          replacements.set(layer.itemIndex, { count: layer.itemCount, items: [] });
          noteLayer(entry, index, {
            backgroundGeometry: geom,
            backgroundRepeat: coerceRepeatEntry(geom.repeat),
            paint: 'metadata-only',
            reason: 'background-empty',
            itemCount: 0,
          });
          continue;
        }
        const clones = tiles.map((tile) => {
          const clone = {
            ...source,
            rect: [tile.x, tile.y, tile.w, tile.h],
            ...(source.gradient ? { gradient: cloneGradientForTile(source.gradient) } : {}),
          };
          // M974: conic tile clones must keep the M900 conic carrier (kind
          // 10 + conic extra/uvRect) with per-tile center resolution.
          if (conicProcedural && layer.type === 'gradient') {
            const reConic = conicPlanItemFromLinear(clone, conicProcedural);
            if (reConic) {
              clone.kind = reConic.kind;
              clone.gradient = reConic.gradient;
              clone.extra = reConic.extra;
              clone.uvRect = reConic.uvRect;
            }
          }
          // Url tiles sample the sub-rectangle each tile covers of the
          // positioned image: the source item spans the whole entry box with
          // the full resource uvRect, so a tile at (tile - origin) inside a
          // (imageW x imageH) image maps to that fraction of the uv span.
          // The offsets reuse the entry-box-relative geometry the tile rects
          // were clipped from; see `resolveLayerTileRects` for the image size.
          if (layer.type === 'url' && Array.isArray(source.uvRect) && source.uvRect.length >= 4) {
            const uv = cloneTileUv(source.uvRect, geom, entryBox, tile, natural, info.geometry, {
              fontSize: info.fontSize,
              rootFontSize: info.rootFontSize,
              viewport: info.viewport,
            });
            if (uv) clone.uvRect = uv;
          }
          return clone;
        });
        replacements.set(layer.itemIndex, { count: layer.itemCount, items: clones });
        noteLayer(entry, index, {
          backgroundGeometry: geom,
          backgroundRepeat: coerceRepeatEntry(geom.repeat),
          ...(conicProcedural ? { procedural: conicProcedural } : {}),
          ...(paint === 'single' ? { paint: 'tiles' } : {}),
          tileCount: clones.length,
          itemCount: clones.length,
          backgroundTiles: clones.length,
        });
      }
    }
    // Conic-only nodes (no paintable gradient sibling) never entered the
    // plan mirror; synthesize their metadata-only entry so the procedural
    // params reach plan consumers.
    const synthesized = [];
    for (const [key, info] of infoByKey) {
      if (!info || !info.conic || info.conic.size === 0) continue;
      if (mirrorByKey.has(key)) continue;
      const sep = key.lastIndexOf('|');
      const nodeId = Number(key.slice(0, sep));
      if (!Number.isInteger(nodeId)) continue;
      const pseudo = key.slice(sep + 1) || undefined;
      let maxIndex = -1;
      for (const index of info.conic.keys()) maxIndex = Math.max(maxIndex, index);
      if (maxIndex < 0) continue;
      const layers = [];
      for (let i = 0; i <= maxIndex; i += 1) {
        if (info.conic.has(i)) {
          const synthGeom = info.geometry?.layers?.[i];
          layers.push({
            index: i,
            type: 'conic-gradient',
            paint: 'metadata-only',
            reason: 'unsupported-layer',
            procedural: info.conic.get(i),
            ...(synthGeom
              ? { backgroundGeometry: synthGeom, backgroundRepeat: coerceRepeatEntry(synthGeom.repeat) }
              : {}),
          });
        } else {
          layers.push({ index: i, type: 'invalid', paint: 'metadata-only', reason: 'invalid-layer' });
        }
      }
      synthesized.push({
        nodeId,
        ...(pseudo ? { pseudo } : {}),
        layerCount: maxIndex + 1,
        layers,
      });
      changed = true;
    }
    if (!changed && replacements.size === 0) return { changed: false, plan };
    // Rebuild items, remapping every old index to its replacement start.
    const newItems = [];
    const remap = new Array(items.length);
    let cursor = 0;
    while (cursor < items.length) {
      const replacement = replacements.get(cursor);
      if (replacement) {
        remap[cursor] = newItems.length;
        for (const clone of replacement.items) newItems.push(clone);
        cursor += replacement.count;
        continue;
      }
      remap[cursor] = newItems.length;
      newItems.push(items[cursor]);
      cursor += 1;
    }
    const remapIndex = (value) => (Number.isInteger(value) && remap[value] !== undefined ? remap[value] : value);
    const newBoxes = Array.isArray(plan.boxes)
      ? plan.boxes.map((box) => (box && Number.isInteger(box.itemIndex) ? { ...box, itemIndex: remapIndex(box.itemIndex) } : box))
      : plan.boxes;
    const newImages = Array.isArray(plan.images)
      ? plan.images.map((image) => (image && Number.isInteger(image.itemIndex) ? { ...image, itemIndex: remapIndex(image.itemIndex) } : image))
      : plan.images;
    const newTextRuns = Array.isArray(plan.textRuns)
      ? plan.textRuns.map((run) => (run && Number.isInteger(run.instanceIndex) ? { ...run, instanceIndex: remapIndex(run.instanceIndex) } : run))
      : plan.textRuns;
    const newMirror = mirror.map((entry) => {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.layers)) return entry;
      const patches = mirrorUpdates.get(entry);
      const layers = entry.layers.map((layer) => {
        if (!layer || typeof layer !== 'object') return layer;
        const patch = patches ? patches.get(layer.index) : null;
        const remapped = Number.isInteger(layer.itemIndex) ? { ...layer, itemIndex: remapIndex(layer.itemIndex) } : layer;
        return patch ? { ...remapped, ...patch } : remapped;
      });
      return layers === entry.layers && !patches ? entry : { ...entry, layers };
    });
    for (const entry of synthesized) newMirror.push(entry);
    const pageSet = new Set();
    for (const item of newItems) pageSet.add(item.texOrAtlasPage);
    return {
      changed: true,
      plan: {
        ...plan,
        items: newItems,
        boxes: newBoxes,
        images: newImages,
        textRuns: newTextRuns,
        backgroundLayers: newMirror,
        itemCount: newItems.length,
        texturePages: [...pageSet].sort((a, b) => a - b),
      },
    };
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return { changed: false, plan };
  }
}

// ---------------------------------------------------------------------------
// M460: kernel abi-v10 bg-geometry rows consumer (assembly draw boundary)
// ---------------------------------------------------------------------------
//
// `plan.bgGeometry` carries the kernel-decoded rows of the render-plan
// `abi-v10` table (M452, stride 24 f32, one row per concrete tile or one
// summary row per layer with `tileCount = 0` and the `BG_GEOMETRY_FLAG`
// outcome bits). `applyKernelBackgroundGeometryToPlan` is the assembly-side
// consumer: it validates the rows fail-closed, matches each layer group to
// the plan's `backgroundLayers` mirror, and rewrites tile items + mirror from
// the kernel's tileRect / areaRect / imageRect / repeat / clip / origin rows
// instead of re-deriving `resolveLayerTileRects` / `resolveLayerImageGeometry`
// from the style resolver. Conic procedural params (not carried by the rows)
// still come from the resolver-backed `infoByKey.conic`; the JS oracle path
// (`applyBackgroundGeometryToPlan`) stays the fallback when rows are absent,
// malformed, or ambiguous (e.g. element + pseudo rows sharing one node id).

export const KERNEL_BG_GEOMETRY_SOURCE = 'kernel-bg-geometry';

const KERNEL_BG_LAYER_KIND_BY_CODE = Object.freeze({
  [SIDE_V2_BG_LAYER_KIND.color]: 'color',
  [SIDE_V2_BG_LAYER_KIND.gradient]: 'gradient',
  [SIDE_V2_BG_LAYER_KIND.image]: 'image',
  [SIDE_V2_BG_LAYER_KIND.text]: 'text',
});
const KERNEL_BG_SIZE_KIND_BY_CODE = Object.freeze({
  [SIDE_V2_BG_SIZE_KIND.unset]: 'unset',
  [SIDE_V2_BG_SIZE_KIND.auto]: 'auto',
  [SIDE_V2_BG_SIZE_KIND.cover]: 'cover',
  [SIDE_V2_BG_SIZE_KIND.contain]: 'contain',
  [SIDE_V2_BG_SIZE_KIND.explicit]: 'explicit',
});
const KERNEL_BG_REPEAT_BY_CODE = Object.freeze({
  [SIDE_V2_BG_REPEAT.unset]: 'unset',
  [SIDE_V2_BG_REPEAT.repeat]: 'repeat',
  [SIDE_V2_BG_REPEAT.noRepeat]: 'no-repeat',
  [SIDE_V2_BG_REPEAT.space]: 'space',
  [SIDE_V2_BG_REPEAT.round]: 'round',
});
const KERNEL_BG_CLIP_BY_CODE = Object.freeze({
  [SIDE_V2_BG_CLIP.unset]: 'unset',
  [SIDE_V2_BG_CLIP.borderBox]: 'border-box',
  [SIDE_V2_BG_CLIP.paddingBox]: 'padding-box',
  [SIDE_V2_BG_CLIP.contentBox]: 'content-box',
  [SIDE_V2_BG_CLIP.text]: 'text',
});
const KERNEL_BG_ORIGIN_BY_CODE = Object.freeze({
  [SIDE_V2_BG_ORIGIN.unset]: 'unset',
  [SIDE_V2_BG_ORIGIN.borderBox]: 'border-box',
  [SIDE_V2_BG_ORIGIN.paddingBox]: 'padding-box',
  [SIDE_V2_BG_ORIGIN.contentBox]: 'content-box',
});
const KERNEL_BG_FLAG = Object.freeze({
  KEEP_LEGACY: 1 << 0,
  EMPTY: 1 << 1,
  TILE_BUDGET: 1 << 2,
  CLIP_TEXT: 1 << 3,
});
const KERNEL_BG_FLAG_KNOWN_MASK = 0xf;
const KERNEL_BG_GROUP_FIELDS = Object.freeze([
  'nodeId', 'layerIndex', 'layerCount', 'tileCount',
  'layerKind', 'layerKindName', 'sizeKind', 'sizeKindName',
  'repeatX', 'repeatXName', 'repeatY', 'repeatYName',
  'clip', 'clipName', 'origin', 'originName', 'flags',
]);

function kernelBgInt(value) {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function kernelBgRect(value) {
  if (!Array.isArray(value) || value.length !== 4) return null;
  for (let i = 0; i < 4; i += 1) {
    if (typeof value[i] !== 'number' || !Number.isFinite(value[i])) return null;
  }
  return value;
}

function kernelBgRectsEqual(a, b) {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

// Fail-closed validator mirroring the render-plan-core decode contract
// (M452): integer fields, enum codes/names, flag bits and booleans, finite
// rects, per-layer group contiguity (`tileIndex` 0..tileCount-1, identical
// group metadata) and per-node layer sets 0..layerCount-1. Returns
// `{ ok: true, setsByNode }` or `{ ok: false, reason, row, field }`.
function validateKernelBgGeometryRows(rows) {
  if (!Array.isArray(rows)) return { ok: false, reason: 'rows-not-array', row: -1, field: null };
  const fail = (reason, row, field) => ({ ok: false, reason, row, field });
  const groups = [];
  let group = null;
  const closeGroup = () => {
    if (!group) return null;
    const expected = group.tileCount > 0 ? group.tileCount : 1;
    if (group.rows !== expected) return fail('layer-group-row-count', group.startRow, 'tileCount');
    groups.push(group);
    group = null;
    return null;
  };
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || typeof row !== 'object' || Array.isArray(row)) return fail('row-not-object', i, null);
    const nodeId = kernelBgInt(row.nodeId);
    const layerIndex = kernelBgInt(row.layerIndex);
    const layerCount = kernelBgInt(row.layerCount);
    const tileIndex = kernelBgInt(row.tileIndex);
    const tileCount = kernelBgInt(row.tileCount);
    const layerKind = kernelBgInt(row.layerKind);
    const sizeKind = kernelBgInt(row.sizeKind);
    const repeatX = kernelBgInt(row.repeatX);
    const repeatY = kernelBgInt(row.repeatY);
    const clip = kernelBgInt(row.clip);
    const origin = kernelBgInt(row.origin);
    const flags = kernelBgInt(row.flags);
    if (nodeId === null || layerIndex === null || layerCount === null
      || tileIndex === null || tileCount === null || layerKind === null
      || sizeKind === null || repeatX === null || repeatY === null
      || clip === null || origin === null || flags === null) {
      return fail('integer-field-invalid', i, null);
    }
    if (layerIndex < 0 || layerCount < 1 || layerIndex >= layerCount) return fail('layer-index-invalid', i, 'layerIndex');
    if (tileIndex < 0 || tileCount < 0) return fail('tile-count-invalid', i, 'tileCount');
    if (KERNEL_BG_LAYER_KIND_BY_CODE[layerKind] !== row.layerKindName) return fail('layer-kind-invalid', i, 'layerKind');
    if (KERNEL_BG_SIZE_KIND_BY_CODE[sizeKind] !== row.sizeKindName) return fail('size-kind-invalid', i, 'sizeKind');
    if (KERNEL_BG_REPEAT_BY_CODE[repeatX] !== row.repeatXName) return fail('repeat-x-invalid', i, 'repeatX');
    if (KERNEL_BG_REPEAT_BY_CODE[repeatY] !== row.repeatYName) return fail('repeat-y-invalid', i, 'repeatY');
    if (KERNEL_BG_CLIP_BY_CODE[clip] !== row.clipName) return fail('clip-invalid', i, 'clip');
    if (KERNEL_BG_ORIGIN_BY_CODE[origin] !== row.originName) return fail('origin-invalid', i, 'origin');
    if ((flags & ~KERNEL_BG_FLAG_KNOWN_MASK) !== 0) return fail('flags-invalid', i, 'flags');
    const keepLegacy = (flags & KERNEL_BG_FLAG.KEEP_LEGACY) !== 0;
    const empty = (flags & KERNEL_BG_FLAG.EMPTY) !== 0;
    const tileBudget = (flags & KERNEL_BG_FLAG.TILE_BUDGET) !== 0;
    const clipText = (flags & KERNEL_BG_FLAG.CLIP_TEXT) !== 0;
    if (row.keepLegacy !== keepLegacy || row.empty !== empty
      || row.tileBudget !== tileBudget || row.clipText !== clipText) {
      return fail('flags-boolean-mismatch', i, 'flags');
    }
    if (keepLegacy && empty) return fail('keep-legacy-and-empty', i, 'flags');
    if (tileBudget && !keepLegacy) return fail('tile-budget-without-keep-legacy', i, 'flags');
    if (clipText !== (clip === SIDE_V2_BG_CLIP.text)) return fail('clip-text-flag-mismatch', i, 'flags');
    const tileRect = kernelBgRect(row.tileRect);
    const areaRect = kernelBgRect(row.areaRect);
    const imageRect = kernelBgRect(row.imageRect);
    if (!tileRect) return fail('tile-rect-invalid', i, 'tileRect');
    if (!areaRect) return fail('area-rect-invalid', i, 'areaRect');
    if (!imageRect) return fail('image-rect-invalid', i, 'imageRect');
    if (tileCount === 0) {
      if (tileIndex !== 0) return fail('summary-tile-index', i, 'tileIndex');
      if (!keepLegacy && !empty) return fail('summary-without-outcome', i, 'flags');
      if (tileRect[0] !== 0 || tileRect[1] !== 0 || tileRect[2] !== 0 || tileRect[3] !== 0) {
        return fail('summary-tile-rect-nonzero', i, 'tileRect');
      }
    } else {
      if (keepLegacy || empty || tileBudget) return fail('tile-row-with-outcome-flag', i, 'flags');
      if (tileIndex >= tileCount) return fail('tile-index-out-of-range', i, 'tileIndex');
    }
    if (group && (group.nodeId !== nodeId || group.layerIndex !== layerIndex)) {
      const groupError = closeGroup();
      if (groupError) return groupError;
    }
    if (!group) {
      group = {
        nodeId,
        layerIndex,
        layerCount,
        tileCount,
        layerKind,
        layerKindName: row.layerKindName,
        sizeKind,
        sizeKindName: row.sizeKindName,
        repeatX,
        repeatXName: row.repeatXName,
        repeatY,
        repeatYName: row.repeatYName,
        clip,
        clipName: row.clipName,
        origin,
        originName: row.originName,
        flags,
        keepLegacy,
        empty,
        tileBudget,
        clipText,
        areaRect: [areaRect[0], areaRect[1], areaRect[2], areaRect[3]],
        imageRect: [imageRect[0], imageRect[1], imageRect[2], imageRect[3]],
        startRow: i,
        rows: 0,
        tileRects: [],
      };
    } else {
      for (const field of KERNEL_BG_GROUP_FIELDS) {
        if (row[field] !== group[field]) return fail('layer-group-metadata-mismatch', i, field);
      }
      if (!kernelBgRectsEqual(areaRect, group.areaRect)) return fail('layer-group-metadata-mismatch', i, 'areaRect');
      if (!kernelBgRectsEqual(imageRect, group.imageRect)) return fail('layer-group-metadata-mismatch', i, 'imageRect');
      if (tileIndex !== group.rows) return fail('layer-group-tile-index-gap', i, 'tileIndex');
    }
    group.rows += 1;
    if (tileCount > 0) group.tileRects.push([tileRect[0], tileRect[1], tileRect[2], tileRect[3]]);
  }
  const lastGroupError = closeGroup();
  if (lastGroupError) return lastGroupError;
  // Kernel rows are emitted per painted node/pseudo in walk order; a node id
  // reused by a pseudo restarts at layerIndex 0 (two sets -> caller falls back
  // to the JS oracle rather than guessing which entry owns the rows).
  const setsByNode = new Map();
  let set = null;
  const closeSet = () => {
    if (!set) return null;
    if (set.layers.length !== set.layerCount) return fail('layer-set-incomplete', set.startRow, 'layerIndex');
    let list = setsByNode.get(set.nodeId);
    if (!list) {
      list = [];
      setsByNode.set(set.nodeId, list);
    }
    list.push(set);
    set = null;
    return null;
  };
  for (const g of groups) {
    if (set && (set.nodeId !== g.nodeId || g.layerIndex === 0)) {
      const setError = closeSet();
      if (setError) return setError;
    }
    if (!set) set = { nodeId: g.nodeId, layerCount: g.layerCount, startRow: g.startRow, layers: [] };
    if (g.layerCount !== set.layerCount) return fail('layer-count-mismatch', g.startRow, 'layerCount');
    if (g.layerIndex !== set.layers.length) return fail('layer-index-sequence', g.startRow, 'layerIndex');
    set.layers.push(g);
  }
  const lastSetError = closeSet();
  if (lastSetError) return lastSetError;
  return { ok: true, setsByNode };
}

function kernelBgRepeatEntry(group) {
  const axis = (name) => (name === 'unset' ? 'repeat' : name);
  return { x: axis(group.repeatXName), y: axis(group.repeatYName) };
}

function kernelBgGeometryStamp(group) {
  return {
    source: KERNEL_BG_GEOMETRY_SOURCE,
    layerKind: group.layerKindName,
    sizeKind: group.sizeKindName,
    repeat: kernelBgRepeatEntry(group),
    clip: group.clipName === 'unset' ? null : group.clipName,
    origin: group.originName === 'unset' ? null : group.originName,
    areaRect: group.areaRect.slice(),
    imageRect: group.imageRect.slice(),
  };
}

function kernelBgRepeatMode(name) {
  if (name === 'no-repeat') return 'no-repeat';
  if (name === 'space') return 'space';
  if (name === 'round') return 'round';
  return 'repeat';
}

// Sub-rectangle of a url tile inside the positioned image, derived from the
// kernel row's areaRect / imageRect (positioned origin + image size) and
// repeat axis modes. Mirrors `cloneTileUv` without re-resolving CSS.
function kernelBgTileUv(uvRect, group, tile) {
  try {
    const [u0, v0, u1, v1] = uvRect;
    if (![u0, v0, u1, v1].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    const areaX = group.areaRect[0];
    const areaY = group.areaRect[1];
    const areaW = group.areaRect[2];
    const areaH = group.areaRect[3];
    const imageX = group.imageRect[0];
    const imageY = group.imageRect[1];
    const imageW = group.imageRect[2];
    const imageH = group.imageRect[3];
    if (!(areaW > 0) || !(areaH > 0) || !(imageW > 0) || !(imageH > 0)) return null;
    const xIntervals = tileAxisIntervals(areaX, areaW, imageW, imageX, kernelBgRepeatMode(group.repeatXName));
    const yIntervals = tileAxisIntervals(areaY, areaH, imageH, imageY, kernelBgRepeatMode(group.repeatYName));
    const placement = (intervals, start, size) => {
      for (const interval of intervals) {
        if (start >= interval.start - 1e-9 && start + size <= interval.start + interval.size + 1e-9) return interval;
      }
      return null;
    };
    const xPlacement = placement(xIntervals, tile[0], tile[2]);
    const yPlacement = placement(yIntervals, tile[1], tile[3]);
    if (!xPlacement || !yPlacement) return null;
    const fx0 = (tile[0] - xPlacement.start) / xPlacement.size;
    const fx1 = (tile[0] + tile[2] - xPlacement.start) / xPlacement.size;
    const fy0 = (tile[1] - yPlacement.start) / yPlacement.size;
    const fy1 = (tile[1] + tile[3] - yPlacement.start) / yPlacement.size;
    const clamp01 = (n) => Math.min(1, Math.max(0, n));
    return [
      u0 + clamp01(fx0) * (u1 - u0),
      v0 + clamp01(fy0) * (v1 - v0),
      u0 + clamp01(fx1) * (u1 - u0),
      v0 + clamp01(fy1) * (v1 - v0),
    ];
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return null;
  }
}

// Conic item for one rect: delegates to the JS converter for items that
// carry a gradient stop list, and rebuilds the per-tile center `extra` for
// kernel-emitted kind-10 items (which carry `extra`/`uvRect` but no stop
// list). Returns null when the item cannot be converted.
function kernelBgConicItemForRect(item, procedural, rect) {
  try {
    if (!item || typeof item !== 'object' || !procedural || typeof procedural !== 'object') return null;
    const converted = conicPlanItemFromLinear({ ...item, rect: [rect[0], rect[1], rect[2], rect[3]] }, procedural);
    if (converted) return converted;
    const kindRes = safeGet(item, 'kind');
    if (!kindRes.ok || kindRes.value !== 10) return null;
    const w = finiteNumber(rect[2]);
    const h = finiteNumber(rect[3]);
    if (w === null || h === null || !(w > 0) || !(h > 0)) return null;
    const fromRes = safeGet(procedural, 'fromAngleDeg');
    const fromAngleDeg = fromRes.ok ? finiteNumber(fromRes.value) : null;
    const angleRes = safeGet(procedural, 'angleDeg');
    const angleDeg = angleRes.ok ? finiteNumber(angleRes.value) : null;
    const effectiveFrom = fromAngleDeg !== null ? fromAngleDeg : (angleDeg !== null ? angleDeg : 0);
    const centerRes = safeGet(procedural, 'center');
    const center = centerRes.ok && centerRes.value && typeof centerRes.value === 'object' ? centerRes.value : null;
    let cx = w * 0.5;
    let cy = h * 0.5;
    if (center) {
      const px = conicCenterAxisPx(safeGet(center, 'x').value, w);
      const py = conicCenterAxisPx(safeGet(center, 'y').value, h);
      if (px !== null) cx = px;
      if (py !== null) cy = py;
    }
    const extraRes = safeGet(item, 'extra');
    const bw = extraRes.ok && Array.isArray(extraRes.value) && extraRes.value.length >= 4
      ? Math.max(0, finiteNumber(extraRes.value[3]) ?? 0) : 0;
    return { ...item, kind: 10, extra: [effectiveFrom, cx, cy, bw] };
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return null;
  }
}

/**
 * Consume the kernel-decoded `plan.bgGeometry` rows (render-plan abi-v10,
 * M452) at the assembly draw boundary. Rewrites tile items and the
 * `backgroundLayers` mirror from the kernel row tile/area/image rects and
 * repeat/clip/origin outcome flags; never re-resolves CSS geometry. Falls
 * back to the caller when the rows are absent, malformed (`invalid: true`)
 * or cannot be matched unambiguously to the mirror (`fallback: true`).
 *
 * Returns `{ changed, plan, applied, invalid?, fallback?, reason? }`.
 * Never throws; the input plan is never mutated.
 *
 * @param {object} plan render plan / draw view with `bgGeometry` rows
 * @param {{infoByKey?: Map<string, {geometry?: object|null, conic?: Map<number, object>|null}>}} [opts]
 * @returns {{changed:boolean, plan:object, applied:boolean, invalid?:boolean, fallback?:boolean, reason?:string}}
 */
export function applyKernelBackgroundGeometryToPlan(plan, opts = {}) {
  try {
    if (!plan || typeof plan !== 'object' || !Array.isArray(plan.items)) {
      return { changed: false, plan, applied: false };
    }
    const rows = plan.bgGeometry;
    if (!Array.isArray(rows) || rows.length === 0) {
      return { changed: false, plan, applied: false };
    }
    const validated = validateKernelBgGeometryRows(rows);
    if (!validated.ok) {
      return {
        changed: false,
        plan,
        applied: false,
        invalid: true,
        reason: validated.reason,
        row: validated.row,
        field: validated.field,
      };
    }
    const infoByKey = opts && opts.infoByKey && typeof opts.infoByKey.get === 'function' ? opts.infoByKey : null;
    const mirror = Array.isArray(plan.backgroundLayers) ? plan.backgroundLayers : [];
    const mirrorByKey = new Map();
    const entriesByNode = new Map();
    for (const entry of mirror) {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.layers)) continue;
      mirrorByKey.set(mirrorKey(entry.nodeId, entry.pseudo), entry);
      let list = entriesByNode.get(entry.nodeId);
      if (!list) {
        list = [];
        entriesByNode.set(entry.nodeId, list);
      }
      list.push(entry);
    }
    // JS apply synthesizes conic-only mirror entries; keep the JS oracle for
    // that case instead of partially applying kernel rows.
    if (infoByKey) {
      for (const [key, info] of infoByKey) {
        if (info && info.conic && typeof info.conic.size === 'number' && info.conic.size > 0 && !mirrorByKey.has(key)) {
          return { changed: false, plan, applied: false, fallback: true, reason: 'conic-only-mirror-unsupported' };
        }
      }
    }
    const setsByNode = validated.setsByNode;
    const nodeIds = new Set();
    for (const nodeId of entriesByNode.keys()) nodeIds.add(nodeId);
    for (const nodeId of setsByNode.keys()) nodeIds.add(nodeId);
    for (const nodeId of nodeIds) {
      const entries = entriesByNode.get(nodeId) || [];
      const sets = setsByNode.get(nodeId) || [];
      if (sets.length > 0 && (entries.length > 1 || sets.length > 1)) {
        return { changed: false, plan, applied: false, fallback: true, reason: 'ambiguous-node-rows' };
      }
      if (sets.length === 0) {
        for (const entry of entries) {
          if (entry.layers.some((l) => l && Number.isInteger(l.itemIndex) && Number.isInteger(l.itemCount) && l.itemCount > 0)) {
            return { changed: false, plan, applied: false, fallback: true, reason: 'missing-node-rows' };
          }
        }
        continue;
      }
      if (entries.length === 0) {
        if (sets[0].layers.some((g) => g.tileCount > 0)) {
          return { changed: false, plan, applied: false, fallback: true, reason: 'rows-without-mirror' };
        }
        continue;
      }
      const entry = entries[0];
      const set = sets[0];
      if (entry.layerCount !== set.layerCount) {
        return { changed: false, plan, applied: false, fallback: true, reason: 'layer-count-mismatch' };
      }
      for (const layer of entry.layers) {
        if (!layer || typeof layer !== 'object') continue;
        const group = Number.isInteger(layer.index) ? set.layers[layer.index] : undefined;
        if (!group) {
          if (Number.isInteger(layer.itemIndex) && Number.isInteger(layer.itemCount) && layer.itemCount > 0) {
            return { changed: false, plan, applied: false, fallback: true, reason: 'missing-layer-rows' };
          }
          continue;
        }
        const expectedKind = layer.type === 'url' ? 'image'
          : (layer.type === 'gradient' || layer.type === 'conic-gradient') ? 'gradient' : null;
        if (expectedKind !== null && group.layerKindName !== expectedKind) {
          return { changed: false, plan, applied: false, fallback: true, reason: 'layer-kind-mismatch' };
        }
      }
    }
    const items = plan.items;
    const replacements = new Map();
    const mirrorUpdates = new Map();
    let changed = false;
    const noteLayer = (entry, index, patch) => {
      if (!mirrorUpdates.has(entry)) mirrorUpdates.set(entry, new Map());
      mirrorUpdates.get(entry).set(index, { ...(mirrorUpdates.get(entry).get(index) || {}), ...patch });
      changed = true;
    };
    for (const entry of mirror) {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.layers)) continue;
      const sets = setsByNode.get(entry.nodeId);
      if (!sets || sets.length !== 1) continue;
      const set = sets[0];
      if (entry.layerCount !== set.layerCount) continue;
      const info = infoByKey ? infoByKey.get(mirrorKey(entry.nodeId, entry.pseudo)) : null;
      const conic = info && info.conic && typeof info.conic.get === 'function' ? info.conic : null;
      const geometryDeclared = Boolean(info && info.geometry);
      for (const layer of entry.layers) {
        if (!layer || typeof layer !== 'object') continue;
        const index = layer.index;
        const group = Number.isInteger(index) ? set.layers[index] : undefined;
        if (!group) continue;
        const concrete = group.tileCount > 0 || group.empty;
        const declared = concrete || geometryDeclared;
        const stamp = declared ? kernelBgGeometryStamp(group) : null;
        const repeatEntry = kernelBgRepeatEntry(group);
        const conicProcedural = conic && conic.has(index) ? conic.get(index) : null;
        if (layer.type === 'conic-gradient' && conicProcedural) {
          noteLayer(entry, index, {
            procedural: conicProcedural,
            ...(stamp ? { backgroundGeometry: stamp, backgroundRepeat: repeatEntry } : {}),
          });
          continue;
        }
        if (conicProcedural && layer.type === 'gradient' && layer.paint === 'single'
          && Number.isInteger(layer.itemIndex) && Number.isInteger(layer.itemCount)
          && layer.itemCount === 1 && !declared) {
          const sourceItem = items[layer.itemIndex];
          const converted = sourceItem && Array.isArray(sourceItem.rect)
            ? kernelBgConicItemForRect(sourceItem, conicProcedural, sourceItem.rect) : null;
          if (converted) {
            replacements.set(layer.itemIndex, { count: 1, items: [converted] });
            noteLayer(entry, index, { procedural: conicProcedural, paint: 'single' });
          } else {
            replacements.set(layer.itemIndex, { count: 1, items: [] });
            noteLayer(entry, index, {
              procedural: conicProcedural,
              paint: 'metadata-only',
              reason: 'conic-unresolved',
              itemCount: 0,
            });
          }
          continue;
        }
        if (!declared) continue;
        const paint = layer.paint;
        const tileable = (paint === 'single' && layer.type === 'gradient')
          || (paint === 'image' && layer.type === 'url');
        if (!tileable) {
          noteLayer(entry, index, { backgroundGeometry: stamp, backgroundRepeat: repeatEntry });
          continue;
        }
        if (!Number.isInteger(layer.itemIndex) || !Number.isInteger(layer.itemCount) || layer.itemCount < 1) continue;
        const source = items[layer.itemIndex];
        if (!source || !Array.isArray(source.rect)) continue;
        if (group.tileCount > 0) {
          const clones = group.tileRects.map((tile) => {
            const clone = { ...source, rect: [tile[0], tile[1], tile[2], tile[3]] };
            if (source.gradient) clone.gradient = cloneGradientForTile(source.gradient);
            if (conicProcedural && layer.type === 'gradient') {
              const reConic = kernelBgConicItemForRect(clone, conicProcedural, tile);
              if (reConic) {
                clone.kind = reConic.kind;
                if (reConic.gradient !== undefined) clone.gradient = reConic.gradient;
                clone.extra = reConic.extra;
                if (reConic.uvRect !== undefined) clone.uvRect = reConic.uvRect;
              }
            }
            if (layer.type === 'url' && Array.isArray(source.uvRect) && source.uvRect.length >= 4) {
              const uv = kernelBgTileUv(source.uvRect, group, tile);
              if (uv) clone.uvRect = uv;
            }
            return clone;
          });
          replacements.set(layer.itemIndex, { count: layer.itemCount, items: clones });
          noteLayer(entry, index, {
            backgroundGeometry: stamp,
            backgroundRepeat: repeatEntry,
            ...(conicProcedural ? { procedural: conicProcedural } : {}),
            ...(paint === 'single' ? { paint: 'tiles' } : {}),
            tileCount: clones.length,
            itemCount: clones.length,
            backgroundTiles: clones.length,
          });
          continue;
        }
        if (group.empty) {
          replacements.set(layer.itemIndex, { count: layer.itemCount, items: [] });
          noteLayer(entry, index, {
            backgroundGeometry: stamp,
            backgroundRepeat: repeatEntry,
            paint: 'metadata-only',
            reason: 'background-empty',
            itemCount: 0,
          });
          continue;
        }
        // Keep-legacy summary row: the legacy full-box paint is already the
        // resolved outcome; a conic layer still converts to its exact M900
        // item shape.
        if (conicProcedural && layer.type === 'gradient' && layer.paint === 'single' && layer.itemCount === 1) {
          const converted = kernelBgConicItemForRect(source, conicProcedural, source.rect);
          if (converted) {
            replacements.set(layer.itemIndex, { count: 1, items: [converted] });
            noteLayer(entry, index, {
              procedural: conicProcedural,
              paint: 'single',
              backgroundGeometry: stamp,
              backgroundRepeat: repeatEntry,
            });
            continue;
          }
          replacements.set(layer.itemIndex, { count: 1, items: [] });
          noteLayer(entry, index, {
            procedural: conicProcedural,
            paint: 'metadata-only',
            reason: 'conic-unresolved',
            itemCount: 0,
            backgroundGeometry: stamp,
            backgroundRepeat: repeatEntry,
          });
          continue;
        }
        noteLayer(entry, index, { backgroundGeometry: stamp, backgroundRepeat: repeatEntry });
      }
    }
    if (!changed && replacements.size === 0) {
      return { changed: false, plan, applied: true };
    }
    const newItems = [];
    const remap = new Array(items.length);
    let cursor = 0;
    while (cursor < items.length) {
      const replacement = replacements.get(cursor);
      if (replacement) {
        remap[cursor] = newItems.length;
        for (const clone of replacement.items) newItems.push(clone);
        cursor += replacement.count;
        continue;
      }
      remap[cursor] = newItems.length;
      newItems.push(items[cursor]);
      cursor += 1;
    }
    const remapIndex = (value) => (Number.isInteger(value) && remap[value] !== undefined ? remap[value] : value);
    const newBoxes = Array.isArray(plan.boxes)
      ? plan.boxes.map((box) => (box && Number.isInteger(box.itemIndex) ? { ...box, itemIndex: remapIndex(box.itemIndex) } : box))
      : plan.boxes;
    const newImages = Array.isArray(plan.images)
      ? plan.images.map((image) => (image && Number.isInteger(image.itemIndex) ? { ...image, itemIndex: remapIndex(image.itemIndex) } : image))
      : plan.images;
    const newTextRuns = Array.isArray(plan.textRuns)
      ? plan.textRuns.map((run) => (run && Number.isInteger(run.instanceIndex) ? { ...run, instanceIndex: remapIndex(run.instanceIndex) } : run))
      : plan.textRuns;
    const newMirror = mirror.map((entry) => {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.layers)) return entry;
      const patches = mirrorUpdates.get(entry);
      const layers = entry.layers.map((layer) => {
        if (!layer || typeof layer !== 'object') return layer;
        const patch = patches ? patches.get(layer.index) : null;
        const remapped = Number.isInteger(layer.itemIndex) ? { ...layer, itemIndex: remapIndex(layer.itemIndex) } : layer;
        return patch ? { ...remapped, ...patch } : remapped;
      });
      return layers === entry.layers && !patches ? entry : { ...entry, layers };
    });
    const pageSet = new Set();
    for (const item of newItems) pageSet.add(item.texOrAtlasPage);
    return {
      changed: true,
      applied: true,
      plan: {
        ...plan,
        items: newItems,
        boxes: newBoxes,
        images: newImages,
        textRuns: newTextRuns,
        backgroundLayers: newMirror,
        itemCount: newItems.length,
        texturePages: [...pageSet].sort((a, b) => a - b),
      },
    };
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return { changed: false, plan, applied: false, invalid: true, reason: 'exception' };
  }
}
