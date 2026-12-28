/**
 * Image resource integration for the AIR1 runtime assembly.
 *
 * `options.images` descriptors are decoded through `platform.decodeImage` (or an injected
 * `options.decodeImage` / descriptor `decodeImage` hook; `options.env.decodeImage` is the fallback
 * decoder when the platform decoder is unavailable, rejects, or returns an invalid decoded image —
 * explicit descriptor / `options.decodeImage` overrides are not masked by that fallback),
 * uploaded as RGBA8 textures through the assembly texture pipeline (`createImageTexture`), and
 * registered in a merged resource map that air-runtime's render plan uses for `<img src>` and
 * side-table image lookups.
 *
 * Descriptor shapes accepted by `options.images`:
 *   - array of entries; an entry may be a URL string, binary bytes considered encoded image data,
 *     or an object descriptor:
 *       { src, bytes? | image?+width?+height?, aliases?: string[],
 *         filter?: 'linear'|'nearest', wrap?: 'clamp'|'repeat', decodeImage?: function }
 *   - Map / plain object: keys are `src` values, values are descriptor objects, strings (the string
 *     value is the decode source input — URL / resolved against `options.baseUrl` — while the key
 *     stays the published `src` and an alias when different) or binary encoded bytes (the key
 *     supplies `src` when the value has none).
 *   - a single URL string is treated as a one-entry list.
 * Pre-decoded descriptors (`image` + explicit positive width/height) skip decoding and go straight
 * to texture creation. Relative string sources (`src` or keyed string values without a scheme) are
 * resolved against an absolute `options.baseUrl` before being handed to the decoder (sources are
 * otherwise passed trimmed); the declared `src` and alias keys stay verbatim for render-plan
 * lookups.
 *
 * Page id space: decoded image textures are bound under reserved page ids
 * `IMAGE_PAGE_BASE + index` (65536+), clear of the glyph atlas page ids allocated by air-font
 * (0..). Render-plan items carry this id as `textureRef` / `texOrAtlasPage`, and the assembly
 * texture pipeline resolves it to the texture-manager handle.
 *
 * Resource map merge: user-supplied `options.resourceMap` entries always win; decoded image
 * entries are added only for `src` keys (and aliases) the user map does not already resolve.
 * Plain object maps keep their prototype/own keys; Map maps are copied into a new Map.
 *
 * Failure semantics: decoding/upload errors resolve the load result as `{ ok: false, error }`;
 * the assembly keeps frames fail-closed (IMAGE_DECODE_FAILED) instead of drawing with missing
 * image textures. Pending loads hold scheduled frames (images-pending).
 *
 * Intrinsic dimension exposure (layout `aspect-ratio: auto` and render-plan `object-fit` read
 * `naturalWidth`/`naturalHeight`, and `{ width, height }` for `getIntrinsicSize` hooks):
 *   - Element-like handles (`createImageElementLike` / `loader.createImageElement`) expose
 *     integer `naturalWidth`/`naturalHeight`: both `0` before `src`, while pending, on empty
 *     reset and after a failed/broken load; both positive integers once loaded. Decoded
 *     dimensions must be positive on both axes after integer truncation (otherwise the load
 *     fails as broken with `0`/`0`, never partial `0xH` or NaN/negative values). `width`/`height`
 *     on these handles are authored attribute mirrors, not intrinsic dimensions.
 *   - Batch resource entries (`loader.resourceMap[src]`, aliases, `loader.getEntries()`) are
 *     published only after decode AND texture upload succeed, carrying positive integer
 *     `width`/`height` and `naturalWidth`/`naturalHeight`. Before decode completes or after a
 *     decode/upload failure the descriptor's keys are absent from `loader.resourceMap` (unless
 *     supplied by the caller's `resourceMap`, which always wins) — documented absent, never
 *     NaN/negative, and never a placeholder entry that would shadow node `naturalWidth` readback.
 *
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';
import { parseUrl, resolveUrl } from '../air-webhost/url.mjs';

/** Reserved page-id base for decoded image textures (glyph atlas pages start at 0). */
export const IMAGE_PAGE_BASE = 0x10000;

/**
 * Resolve a string image source against `baseUrl`. Absolute URLs (any scheme, including
 * `data:`) are returned trimmed as-is; relative sources resolve only when `baseUrl` is an
 * absolute URL, otherwise the trimmed source is used verbatim. Non-strings pass through.
 *
 * @param {*} src
 * @param {string|null|undefined} baseUrl
 * @returns {*}
 */
export function resolveImageSource(src, baseUrl) {
  if (typeof src !== 'string') return src;
  const trimmed = src.trim();
  if (trimmed === '') return src;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) return trimmed;
  const base = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  if (base === '' || parseUrl(base) === null) return trimmed;
  try {
    return resolveUrl(trimmed, base);
  } catch (_resolveError) {
    return trimmed;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// --- M912: pure image presentation helpers consumed by assembly / render-plan ---
// Never-throws: every read below is safeGet-guarded and every number is funnelled
// through finite checks, so hostile inputs (throwing getters, NaN, Infinity,
// negative box sizes, missing natural dims) degrade to the documented fallbacks
// (centered offsets, clipped-to-empty rects, 300x150 SVG default) instead of NaN
// leaking into plan rects.

function safeGetValue(obj, key) {
  try {
    return obj && (typeof obj === 'object' || typeof obj === 'function') ? obj[key] : undefined;
  } catch (_safelyIgnored) {
    return undefined;
  }
}

function finiteNumberOf(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function positiveFiniteValueOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Normalize an `object-fit` keyword. Unknown / non-string input degrades to
 * `'fill'` (the CSS initial value) when `fallback` is `'fill'`, otherwise null.
 */
export function normalizeObjectFitKeyword(value, fallback = 'fill') {
  if (typeof value !== 'string') return fallback;
  const key = value.trim().toLowerCase().replace(/_/g, '-');
  if (key === 'fill' || key === 'contain' || key === 'cover' || key === 'none' || key === 'scale-down' || key === 'scaledown') {
    return key === 'scaledown' ? 'scale-down' : key;
  }
  return fallback;
}

/**
 * Normalize an `image-rendering` keyword and derive its sampling hint for
 * texture upload / plan payloads: `pixelated` and `crisp-edges` map to
 * nearest-neighbour (`'nearest'`); `auto` / `smooth` and anything unknown map
 * to `'linear'` (the assembly texture default).
 */
export function normalizeImageRendering(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const keyword = raw === 'pixelated' || raw === 'crisp-edges' || raw === 'crisp_edges' || raw === 'smooth' || raw === 'auto'
    ? raw.replace(/_/g, '-')
    : 'auto';
  return Object.freeze({
    keyword,
    sampling: keyword === 'pixelated' || keyword === 'crisp-edges' ? 'nearest' : 'linear',
    filter: keyword === 'pixelated' || keyword === 'crisp-edges' ? 'nearest' : 'linear',
  });
}

function parsePositionLengthToken(token) {
  if (typeof token !== 'string') return null;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|%)?$/.exec(token.trim().toLowerCase());
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return match[2] === 'px' ? { px: value } : { percent: value / 100 };
}

function positionTokenAxis(token) {
  if (typeof token !== 'string') return 'unknown';
  const t = token.trim().toLowerCase();
  if (t === 'left' || t === 'right') return 'x';
  if (t === 'top' || t === 'bottom') return 'y';
  if (t === 'center' || t === 'start' || t === 'end') return 'flex';
  if (parsePositionLengthToken(t)) return 'len';
  return 'unknown';
}

function positionKeywordPercent(token, axis) {
  const t = String(token).trim().toLowerCase();
  if (t === 'center') return 0.5;
  if (axis === 'x') {
    if (t === 'left' || t === 'start') return 0;
    if (t === 'right' || t === 'end') return 1;
    return null;
  }
  if (t === 'top' || t === 'start') return 0;
  if (t === 'bottom' || t === 'end') return 1;
  return null;
}

function positionTokenSpec(token, axis) {
  const t = String(token).trim().toLowerCase();
  if (!t) return null;
  const len = parsePositionLengthToken(t);
  if (len) return len;
  const pct = positionKeywordPercent(t, axis);
  return pct === null ? null : { percent: pct };
}

function keywordOffsetSpec(keyword, axis, offsetToken) {
  const basePct = positionKeywordPercent(keyword, axis);
  if (basePct === null) return null;
  const offset = parsePositionLengthToken(offsetToken);
  if (!offset) return null;
  const fromEnd = basePct === 1;
  if (offset.percent !== undefined) return { percent: fromEnd ? 1 - offset.percent : offset.percent };
  return fromEnd ? { percent: 1, px: -offset.px } : { px: offset.px };
}

function positionTwoValueSpecs(tokens) {
  const classes = tokens.map((token) => positionTokenAxis(token));
  if (classes[0] !== 'len' && classes[1] !== 'len') {
    let xSpec = null;
    let ySpec = null;
    for (let i = 0; i < tokens.length; i += 1) {
      if (classes[i] === 'x') {
        if (xSpec !== null) return null;
        xSpec = positionTokenSpec(tokens[i], 'x');
      } else if (classes[i] === 'y') {
        if (ySpec !== null) return null;
        ySpec = positionTokenSpec(tokens[i], 'y');
      }
    }
    for (let i = 0; i < tokens.length; i += 1) {
      if (classes[i] !== 'flex') continue;
      if (xSpec === null) xSpec = positionTokenSpec(tokens[i], 'x');
      else if (ySpec === null) ySpec = positionTokenSpec(tokens[i], 'y');
      else return null;
    }
    if (xSpec === null && ySpec === null) return null;
    return { xSpec, ySpec };
  }
  if (classes[0] === 'y' || classes[1] === 'x') return null;
  return { xSpec: positionTokenSpec(tokens[0], 'x'), ySpec: positionTokenSpec(tokens[1], 'y') };
}

function positionFourValueSpecs(tokens) {
  const groups = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const keyword = String(tokens[i]).trim().toLowerCase();
    const cls = positionTokenAxis(keyword);
    if ((cls !== 'x' && cls !== 'y' && cls !== 'flex') || keyword === 'center') return null;
    if (positionTokenAxis(tokens[i + 1]) !== 'len') return null;
    groups.push({ keyword, cls, offsetToken: tokens[i + 1] });
  }
  let xSpec = null;
  let ySpec = null;
  const flexGroups = [];
  for (const group of groups) {
    if (group.cls === 'flex') {
      flexGroups.push(group);
      continue;
    }
    const spec = keywordOffsetSpec(group.keyword, group.cls, group.offsetToken);
    if (spec === null) return null;
    if (group.cls === 'x') {
      if (xSpec !== null) return null;
      xSpec = spec;
    } else {
      if (ySpec !== null) return null;
      ySpec = spec;
    }
  }
  for (const group of flexGroups) {
    const axis = xSpec === null ? 'x' : 'y';
    const spec = keywordOffsetSpec(group.keyword, axis, group.offsetToken);
    if (spec === null) return null;
    if (axis === 'x') xSpec = spec;
    else ySpec = spec;
  }
  if (xSpec === null || ySpec === null) return null;
  return { xSpec, ySpec };
}

function positionTokenSequenceSpecs(tokens) {
  if (!tokens || tokens.length === 0) return null;
  if (tokens.some((token) => positionTokenAxis(token) === 'unknown')) return null;
  if (tokens.length === 1) {
    const token = tokens[0];
    if (positionTokenAxis(token) === 'y') return { xSpec: null, ySpec: positionTokenSpec(token, 'y') };
    return { xSpec: positionTokenSpec(token, 'x'), ySpec: null };
  }
  if (tokens.length === 2) return positionTwoValueSpecs(tokens);
  if (tokens.length === 4) return positionFourValueSpecs(tokens);
  return null;
}

function specToOffset(spec, freeSpace) {
  const percent = spec && spec.percent !== undefined && spec.percent !== null ? Number(spec.percent) : 0;
  const px = spec && spec.px !== undefined && spec.px !== null ? Number(spec.px) : 0;
  const pct = Number.isFinite(percent) ? percent : 0;
  const len = Number.isFinite(px) ? px : 0;
  const free = Number.isFinite(freeSpace) ? freeSpace : 0;
  const result = pct * free + len;
  return Number.isFinite(result) ? result : 0;
}

function offsetsFromSpecs(xSpec, ySpec, contentW, contentH, concreteW, concreteH) {
  const freeX = contentW - concreteW;
  const freeY = contentH - concreteH;
  return {
    x: xSpec ? specToOffset(xSpec, freeX) : freeX / 2,
    y: ySpec ? specToOffset(ySpec, freeY) : freeY / 2,
  };
}

/**
 * Resolve `object-position` to `{ x, y }` offsets (relative to the content-box
 * origin) for a concrete object size inside a content box. Accepts the
 * 1/2/4-value string grammar (`left`, `top`, `40% 20%`, `10px 20px`,
 * `right 10px bottom 5%`), a token array, or `{ x, y }` / `[x, y]` specs.
 * Percentages resolve against `(content - concrete)` so 50% centers; any
 * invalid token or shape falls back to centered (the CSS initial 50% 50%).
 * Hostile content/concrete sizes degrade to 0 offsets — never NaN.
 */
export function resolveObjectPositionOffsets(position, contentWidth, contentHeight, concreteWidth, concreteHeight) {
  const contentW = finiteNumberOf(contentWidth) || 0;
  const contentH = finiteNumberOf(contentHeight) || 0;
  const concreteW = finiteNumberOf(concreteWidth) || 0;
  const concreteH = finiteNumberOf(concreteHeight) || 0;
  const fallback = { x: (contentW - concreteW) / 2, y: (contentH - concreteH) / 2 };
  try {
    if (position === undefined || position === null) return fallback;
    if (Array.isArray(position) || ArrayBuffer.isView(position)) {
      const tokens = [];
      for (let i = 0; i < position.length; i += 1) {
        let entry;
        try { entry = position[i]; } catch (_entryError) { entry = undefined; }
        tokens.push(entry === undefined || entry === null ? '' : String(entry).trim().toLowerCase());
      }
      if (tokens.length === 2 && !tokens.some((token) => token.includes(' '))) {
        const xSpec = positionTokenSpec(tokens[0], 'x');
        const ySpec = positionTokenSpec(tokens[1], 'y');
        if (xSpec && ySpec) return offsetsFromSpecs(xSpec, ySpec, contentW, contentH, concreteW, concreteH);
        return fallback;
      }
      const specs = positionTokenSequenceSpecs(tokens.filter(Boolean));
      return specs ? offsetsFromSpecs(specs.xSpec, specs.ySpec, contentW, contentH, concreteW, concreteH) : fallback;
    }
    if (typeof position === 'object') {
      const xRaw = safeGetValue(position, 'x') !== undefined ? safeGetValue(position, 'x') : safeGetValue(position, '0');
      const yRaw = safeGetValue(position, 'y') !== undefined ? safeGetValue(position, 'y') : safeGetValue(position, '1');
      let xSpec = null;
      let ySpec = null;
      if (xRaw !== undefined && xRaw !== null && String(xRaw).trim() !== '') {
        xSpec = positionTokenSpec(String(xRaw), 'x');
        if (xSpec === null) return fallback;
      }
      if (yRaw !== undefined && yRaw !== null && String(yRaw).trim() !== '') {
        ySpec = positionTokenSpec(String(yRaw), 'y');
        if (ySpec === null) return fallback;
      }
      return offsetsFromSpecs(xSpec, ySpec, contentW, contentH, concreteW, concreteH);
    }
    if (typeof position !== 'string') return fallback;
    const tokens = position.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return fallback;
    const specs = positionTokenSequenceSpecs(tokens);
    return specs ? offsetsFromSpecs(specs.xSpec, specs.ySpec, contentW, contentH, concreteW, concreteH) : fallback;
  } catch (_positionError) {
    return fallback;
  }
}

function normalizeContentRectOf(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const x = finiteNumberOf(safeGetValue(rect, 'x'));
  const y = finiteNumberOf(safeGetValue(rect, 'y'));
  const wRaw = safeGetValue(rect, 'w') !== undefined ? safeGetValue(rect, 'w') : safeGetValue(rect, 'width');
  const hRaw = safeGetValue(rect, 'h') !== undefined ? safeGetValue(rect, 'h') : safeGetValue(rect, 'height');
  const w = finiteNumberOf(wRaw);
  const h = finiteNumberOf(hRaw);
  if (x === null || y === null || w === null || h === null) return null;
  return { x, y, w: Math.max(0, w), h: Math.max(0, h) };
}

function normalizeNaturalSizeOf(natural) {
  if (!natural || typeof natural !== 'object') return null;
  const wRaw = safeGetValue(natural, 'width') !== undefined && safeGetValue(natural, 'width') !== null
    ? safeGetValue(natural, 'width')
    : safeGetValue(natural, 'naturalWidth');
  const hRaw = safeGetValue(natural, 'height') !== undefined && safeGetValue(natural, 'height') !== null
    ? safeGetValue(natural, 'height')
    : safeGetValue(natural, 'naturalHeight');
  const width = positiveFiniteValueOf(wRaw);
  const height = positiveFiniteValueOf(hRaw);
  if (width === null || height === null) return null;
  return { width, height };
}

/**
 * Intersect two `{ x, y, w, h }` rects. Returns a zero-size rect anchored at
 * the clamped corner when disjoint or hostile — never NaN.
 */
export function intersectImageRects(a, b) {
  const ra = normalizeContentRectOf(a);
  const rb = normalizeContentRectOf(b);
  if (!ra || !rb) return { x: 0, y: 0, w: 0, h: 0 };
  const x = Math.max(ra.x, rb.x);
  const y = Math.max(ra.y, rb.y);
  const right = Math.min(ra.x + ra.w, rb.x + rb.w);
  const bottom = Math.min(ra.y + ra.h, rb.y + rb.h);
  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    w: Number.isFinite(right - x) ? Math.max(0, right - x) : 0,
    h: Number.isFinite(bottom - y) ? Math.max(0, bottom - y) : 0,
  };
}

function clamp01Unit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/**
 * Pure concrete-object geometry for `object-fit` (fill/contain/cover/none/
 * scale-down) inside a replaced content box. Returns the concrete rect
 * (unclipped, may overflow the content box), the visible rect clipped to the
 * content box, the clip rect (content box unless a padding-box / explicit
 * clip rect is supplied), UV fractions of the visible portion, and crop
 * amounts per edge. Broken/zero natural sizes and hostile box sizes degrade
 * to a finite zero-size fallback at the content origin — no NaN, no throw.
 * `options.clipRect` wins over the content-box clip; `options.paddingBox`
 * and `options.borderRadius` are echoed as hook data for plan clipping
 * (callers may intersect the returned clip with the parent clip themselves).
 */
export function resolveObjectFitConcrete(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const fitRaw = safeGetValue(source, 'fit');
  const fit = normalizeObjectFitKeyword(fitRaw !== undefined ? fitRaw : safeGetValue(source, 'objectFit'), 'fill');
  const content = normalizeContentRectOf(safeGetValue(source, 'contentRect'));
  const natural = normalizeNaturalSizeOf(safeGetValue(source, 'natural'));
  const rendering = normalizeImageRendering(
    safeGetValue(source, 'imageRendering') !== undefined ? safeGetValue(source, 'imageRendering') : safeGetValue(source, 'image-rendering'),
  );
  const samplingHint = safeGetValue(source, 'sampling') !== undefined
    ? String(safeGetValue(source, 'sampling')).trim().toLowerCase()
    : rendering.sampling;
  const clipSource = safeGetValue(source, 'clipRect') !== undefined
    ? safeGetValue(source, 'clipRect')
    : safeGetValue(source, 'paddingBox');
  const clip = normalizeContentRectOf(clipSource) || content || { x: 0, y: 0, w: 0, h: 0 };
  const borderRadius = safeGetValue(source, 'borderRadius');
  const paddingBox = normalizeContentRectOf(safeGetValue(source, 'paddingBox'));
  if (!content || !natural || !(content.w > 0) || !(content.h > 0)) {
    const broken = content ? { x: content.x, y: content.y, w: 0, h: 0 } : { x: 0, y: 0, w: 0, h: 0 };
    return {
      fit,
      broken: true,
      concreteRect: { ...broken },
      rect: { ...broken },
      visibleRect: { ...broken },
      clipRect: content ? { ...content } : { ...broken },
      contentRect: content,
      naturalSize: natural,
      uvFractions: [0, 0, 1, 1],
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
      imageRendering: rendering.keyword,
      sampling: samplingHint === 'nearest' || samplingHint === 'linear' ? samplingHint : 'linear',
      filter: samplingHint === 'nearest' || samplingHint === 'linear' ? samplingHint : 'linear',
      paddingBox,
      borderRadius: borderRadius !== undefined ? borderRadius : null,
    };
  }
  let concreteW;
  let concreteH;
  if (fit === 'fill') {
    concreteW = content.w;
    concreteH = content.h;
  } else if (fit === 'none') {
    concreteW = natural.width;
    concreteH = natural.height;
  } else if (fit === 'contain') {
    const scale = Math.min(content.w / natural.width, content.h / natural.height);
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  } else if (fit === 'scale-down') {
    const scale = Math.min(1, Math.min(content.w / natural.width, content.h / natural.height));
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  } else {
    const scale = Math.max(content.w / natural.width, content.h / natural.height);
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  }
  if (!Number.isFinite(concreteW) || concreteW < 0) concreteW = 0;
  if (!Number.isFinite(concreteH) || concreteH < 0) concreteH = 0;
  const positionRaw = safeGetValue(source, 'position') !== undefined
    ? safeGetValue(source, 'position')
    : safeGetValue(source, 'objectPosition');
  const offsets = resolveObjectPositionOffsets(positionRaw, content.w, content.h, concreteW, concreteH);
  const x = content.x + (Number.isFinite(offsets.x) ? offsets.x : 0);
  const y = content.y + (Number.isFinite(offsets.y) ? offsets.y : 0);
  const concreteRect = { x, y, w: concreteW, h: concreteH };
  const visibleRect = intersectImageRects(concreteRect, clip);
  const cropLeft = Math.max(0, clip.x - x);
  const cropTop = Math.max(0, clip.y - y);
  const cropRight = Math.max(0, x + concreteW - (clip.x + clip.w));
  const cropBottom = Math.max(0, y + concreteH - (clip.y + clip.h));
  const fracX0 = concreteW > 0 ? clamp01Unit(cropLeft / concreteW) : 0;
  const fracY0 = concreteH > 0 ? clamp01Unit(cropTop / concreteH) : 0;
  const fracX1 = concreteW > 0 ? clamp01Unit((cropLeft + visibleRect.w) / concreteW) : 1;
  const fracY1 = concreteH > 0 ? clamp01Unit((cropTop + visibleRect.h) / concreteH) : 1;
  const resolvedFilter = samplingHint === 'nearest' || samplingHint === 'linear' ? samplingHint : rendering.filter;
  return {
    fit,
    broken: false,
    concreteRect,
    rect: visibleRect,
    visibleRect,
    clipRect: { ...clip },
    contentRect: { ...content },
    naturalSize: { width: natural.width, height: natural.height },
    uvFractions: [fracX0, fracY0, fracX1, fracY1],
    crop: { left: cropLeft, top: cropTop, right: cropRight, bottom: cropBottom },
    imageRendering: rendering.keyword,
    sampling: resolvedFilter,
    filter: resolvedFilter,
    paddingBox,
    borderRadius: borderRadius !== undefined ? borderRadius : null,
  };
}

/**
 * Derive an SVG intrinsic size from authored width/height attributes and/or
 * a viewBox. Both-axes authored lengths win; a single authored axis rescales
 * through the viewBox ratio; viewBox alone supplies its own dimensions.
 * When nothing is determinable the CSS default replaced size for SVG is
 * 300x150 (SVG2 / CSS Sizing: width 100%=300 behaviour for auto) — returned
 * with `source: 'default'` so callers can distinguish it from authored size.
 * Never throws; hostile attribute strings (%, NaN, Infinity, negatives) are
 * treated as missing.
 */
export function resolveSvgIntrinsicSize(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const parseLength = (value) => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return positiveFiniteValueOf(value);
    if (typeof value !== 'string') return null;
    const match = /^([+-]?(?:\d+\.?\d*|\.\d+))([a-z%]*)$/.exec(value.trim());
    if (!match) return null;
    const unit = match[2].toLowerCase();
    if (unit === '%' || unit === 'em' || unit === 'rem' || unit === 'vw' || unit === 'vh' || unit === 'auto') return null;
    return positiveFiniteValueOf(Number(match[1]));
  };
  const attrW = parseLength(safeGetValue(source, 'width'));
  const attrH = parseLength(safeGetValue(source, 'height'));
  let viewBox = null;
  const vbRaw = safeGetValue(source, 'viewBox');
  if (typeof vbRaw === 'string') {
    const parts = vbRaw.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2] > 0 && parts[3] > 0) {
      viewBox = { width: parts[2], height: parts[3] };
    }
  } else if (vbRaw && typeof vbRaw === 'object') {
    const vbW = positiveFiniteValueOf(safeGetValue(vbRaw, 'width'));
    const vbH = positiveFiniteValueOf(safeGetValue(vbRaw, 'height'));
    if (vbW !== null && vbH !== null) viewBox = { width: vbW, height: vbH };
  }
  if (attrW !== null && attrH !== null) {
    return Object.freeze({ width: attrW, height: attrH, source: 'attributes' });
  }
  if (viewBox) {
    if (attrW !== null) return Object.freeze({ width: attrW, height: (attrW * viewBox.height) / viewBox.width, source: 'viewBox-ratio' });
    if (attrH !== null) return Object.freeze({ width: (attrH * viewBox.width) / viewBox.height, height: attrH, source: 'viewBox-ratio' });
    return Object.freeze({ width: viewBox.width, height: viewBox.height, source: 'viewBox' });
  }
  if (attrW !== null || attrH !== null) {
    const fallbackW = attrW !== null ? attrW : 300;
    const fallbackH = attrH !== null ? attrH : 150;
    return Object.freeze({ width: fallbackW, height: fallbackH, source: 'partial-default' });
  }
  return Object.freeze({ width: 300, height: 150, source: 'default' });
}

function binaryBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function invalid(message, details) {
  return airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, `createAir1RuntimeAssembly: ${message}`, details);
}

function normalizeFilter(value, label) {
  if (value === undefined || value === null) return 'linear';
  const text = String(value).trim().toLowerCase();
  if (text === 'linear' || text === 'nearest') return text;
  throw invalid(`${label}.filter must be 'linear' or 'nearest', got ${JSON.stringify(value)}`);
}

// M912: `imageRendering` descriptor field ('pixelated'/'crisp-edges' ->
// nearest-neighbour sampling hint). Invalid values throw like `filter`.
function normalizeImageRenderingField(value, label) {
  if (value === undefined || value === null) return 'auto';
  const text = String(value).trim().toLowerCase().replace(/_/g, '-');
  if (text === 'auto' || text === 'smooth' || text === 'pixelated' || text === 'crisp-edges') return text;
  throw invalid(`${label}.imageRendering must be 'auto', 'smooth', 'pixelated' or 'crisp-edges', got ${JSON.stringify(value)}`);
}

function normalizeWrap(value, label) {
  if (value === undefined || value === null) return 'clamp';
  const text = String(value).trim().toLowerCase();
  if (text === 'clamp' || text === 'repeat') return text;
  throw invalid(`${label}.wrap must be 'clamp' or 'repeat', got ${JSON.stringify(value)}`);
}

function normalizePositiveSize(value, label) {
  if (value === undefined || value === null) return null;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw invalid(`${label} must be a positive integer, got ${String(value)}`);
  }
  return numeric;
}

function normalizeImageEntry(raw, index, keySrc = null) {
  const label = keySrc !== null ? `options.images[${JSON.stringify(keySrc)}]` : `options.images[${index}]`;
  if (typeof raw === 'string') {
    const src = raw.trim();
    if (!src) throw invalid(`${label} must be a non-empty src string`);
    const published = keySrc !== null ? keySrc : src;
    return Object.freeze({
      index,
      src: published,
      sourceInput: src,
      bytes: null,
      image: null,
      width: null,
      height: null,
      aliases: Object.freeze(keySrc !== null && src !== keySrc ? [src] : []),
      filter: 'linear',
      wrap: 'clamp',
      imageRendering: 'auto',
      sampling: 'linear',
      decodeImage: null,
    });
  }
  const rawBytesDirect = binaryBytes(raw);
  if (rawBytesDirect) {
    if (keySrc === null) {
      throw invalid(`${label} is binary image data without a src; use { src, bytes } or a Map/object keyed by src`);
    }
    if (rawBytesDirect.byteLength === 0) throw invalid(`${label} image bytes must not be empty`);
    return Object.freeze({
      index,
      src: keySrc,
      sourceInput: null,
      bytes: rawBytesDirect,
      image: null,
      width: null,
      height: null,
      aliases: Object.freeze([]),
      filter: 'linear',
      wrap: 'clamp',
      imageRendering: 'auto',
      sampling: 'linear',
      decodeImage: null,
    });
  }
  if (!isPlainObject(raw)) {
    throw invalid(`${label} must be a URL string, image bytes or a descriptor object`);
  }
  const rawSrc = raw.src !== undefined ? raw.src : (raw.url !== undefined ? raw.url : (raw.href !== undefined ? raw.href : keySrc));
  if (typeof rawSrc !== 'string' || rawSrc.trim() === '') {
    throw invalid(`${label}.src must be a non-empty string`);
  }
  const src = rawSrc;
  const aliases = [];
  if (Array.isArray(raw.aliases)) {
    for (let i = 0; i < raw.aliases.length; i += 1) {
      const alias = raw.aliases[i];
      if (typeof alias !== 'string' || alias.trim() === '') {
        throw invalid(`${label}.aliases[${i}] must be a non-empty string`);
      }
      if (alias !== src && !aliases.includes(alias)) aliases.push(alias);
    }
  }
  if (keySrc !== null && keySrc !== src && !aliases.includes(keySrc)) aliases.push(keySrc);
  const rawBytes = raw.bytes !== undefined ? raw.bytes : (raw.sourceBytes !== undefined ? raw.sourceBytes : null);
  const bytes = rawBytes !== null && rawBytes !== undefined ? binaryBytes(rawBytes) : null;
  if (rawBytes !== null && rawBytes !== undefined && !bytes) {
    throw invalid(`${label}.bytes must be binary encoded image data (Uint8Array, ArrayBuffer or view)`);
  }
  if (bytes && bytes.byteLength === 0) throw invalid(`${label}.bytes must not be empty`);
  const predecoded = raw.image !== undefined && raw.image !== null;
  const width = normalizePositiveSize(raw.width, `${label}.width`);
  const height = normalizePositiveSize(raw.height, `${label}.height`);
  if (predecoded && (width === null || height === null)) {
    throw invalid(`${label} with a pre-decoded image requires positive integer width and height`);
  }
  if (raw.decodeImage !== undefined && raw.decodeImage !== null && typeof raw.decodeImage !== 'function') {
    throw invalid(`${label}.decodeImage must be a function`);
  }
  const imageRendering = normalizeImageRenderingField(raw.imageRendering, label);
  return Object.freeze({
    index,
    src,
    sourceInput: null,
    bytes: predecoded ? null : bytes,
    image: predecoded ? raw.image : null,
    width,
    height,
    aliases: Object.freeze(aliases),
    filter: normalizeFilter(raw.filter, label),
    wrap: normalizeWrap(raw.wrap, label),
    imageRendering,
    sampling: imageRendering === 'pixelated' || imageRendering === 'crisp-edges' ? 'nearest' : 'linear',
    decodeImage: typeof raw.decodeImage === 'function' ? raw.decodeImage : null,
  });
}

/**
 * Normalize `options.images` into a frozen descriptor list. Throws AirAssemblyError(INVALID_OPTIONS)
 * on malformed input; returns [] when no images are configured.
 *
 * @param {*} images
 * @returns {Array<object>}
 */
export function normalizeImageDescriptors(images) {
  if (images === undefined || images === null) return [];
  const out = [];
  if (typeof images === 'string') {
    out.push(normalizeImageEntry(images, 0, null));
    return out;
  }
  if (Array.isArray(images)) {
    for (let i = 0; i < images.length; i += 1) out.push(normalizeImageEntry(images[i], i, null));
    return out;
  }
  if (images instanceof Map) {
    let i = 0;
    for (const [key, value] of images) {
      if (typeof key !== 'string' || key.trim() === '') {
        throw invalid(`options.images Map key at position ${i} must be a non-empty src string`);
      }
      out.push(normalizeImageEntry(value, i, key));
      i += 1;
    }
    return out;
  }
  if (isPlainObject(images)) {
    const keys = Object.keys(images);
    for (let i = 0; i < keys.length; i += 1) {
      out.push(normalizeImageEntry(images[keys[i]], i, keys[i]));
    }
    return out;
  }
  throw invalid('options.images must be an array, Map, plain object or URL string of image descriptors');
}

// --- M984: image-element lifecycle (decode() promise + async load events) ---
// Ownership map (checked M984): the real `<img>` element surface in virtual
// documents lives in `air-vnode/nodes.mjs` (`installImageSurface` /
// `requestImageLoad`, driven by `document._imageLoader`); this module owns the
// assembly-side decode pipeline (`createImageResourceLoader`) and, with M984,
// a standalone element-like object (`createImageElementLike`) for hosts that
// load images outside a virtual document (game loaders awaiting `img.decode()`
// or attaching `onload`/`onerror`). The element-like never fires load/error
// synchronously from the `src` setter, `decode()` always returns a Promise
// that settles asynchronously, stale loads are generation-guarded, and every
// public entry is never-throws on hostile input (throwing getters, Proxies,
// Symbols, NaN dimensions degrade to an async `EncodingError` settle).

/**
 * DOMException-like decode failure (`name === 'EncodingError'`, the failure
 * browsers reject `HTMLImageElement.decode()` with). Carries the assembly
 * `IMAGE_DECODE_FAILED` code and preserves the underlying cause.
 */
export function createImageEncodingError(message, cause) {
  let err;
  try {
    err = new Error(typeof message === 'string' && message !== '' ? message : 'image decode failed');
  } catch (_ctorError) {
    err = new Error('image decode failed');
  }
  try { err.name = 'EncodingError'; } catch (_nameError) { /* keep the default name */ }
  try { err.code = AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED; } catch (_codeError) { /* advisory only */ }
  if (cause !== undefined) {
    try { err.cause = cause; } catch (_causeError) { /* advisory only */ }
  }
  return err;
}

function toEncodingError(err, fallbackMessage) {
  try {
    if (err && typeof err === 'object' && err.name === 'EncodingError') return err;
  } catch (_readError) { /* fall through to wrapping */ }
  let message = fallbackMessage;
  try {
    const text = errorMessage(err);
    if (typeof text === 'string' && text !== '') message = text;
  } catch (_messageError) { /* keep the fallback message */ }
  return createImageEncodingError(message, err);
}

function readOptionValue(obj, key) {
  try {
    return obj && (typeof obj === 'object' || typeof obj === 'function') ? obj[key] : undefined;
  } catch (_readError) {
    return undefined;
  }
}

/** Accept a loader function or `{ load }` / `{ decodeImage }` / `{ loadImage }` shapes. */
function resolveElementLoader(candidate) {
  if (typeof candidate === 'function') return candidate;
  if (!candidate || (typeof candidate !== 'object' && typeof candidate !== 'function')) return null;
  try {
    if (typeof candidate.load === 'function') return (src, el) => candidate.load(src, el);
  } catch (_loadReadError) { /* try the next shape */ }
  try {
    if (typeof candidate.loadImage === 'function') return (src, el) => candidate.loadImage(src, el);
  } catch (_loadImageReadError) { /* try the next shape */ }
  try {
    if (typeof candidate.decodeImage === 'function') return (src, el) => candidate.decodeImage(src, el);
  } catch (_decodeReadError) { /* no usable loader */ }
  return null;
}

function elementLoaderFromOptions(options) {
  if (!options || (typeof options !== 'object' && typeof options !== 'function')) return null;
  return resolveElementLoader(readOptionValue(options, 'loadImage'))
    || resolveElementLoader(readOptionValue(options, 'decodeImage'))
    || resolveElementLoader(readOptionValue(options, 'loader'));
}

function elementDimensionOf(value) {
  try {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
  } catch (_numberError) {
    return null;
  }
}

/**
 * Create a standalone image-element-like object with spec-shaped lifecycle
 * semantics, backed by an injected loader (fakeable in pure Node tests — no
 * network): `options.loadImage` / `options.decodeImage` / `options.loader`
 * (function `(src, el) => decoded | Promise<decoded>`, or `{ load }` /
 * `{ decodeImage }` objects). `decoded` is `{ image?, width, height }`
 * (`naturalWidth`/`naturalHeight` also accepted; a bare `{ width, height }` object
 * is itself the image handle when `image`/`source` is omitted). Both axes must
 * be positive after integer truncation. An optional string
 * `options.src` starts loading immediately (still asynchronously).
 *
 * Surface: `src` (get/set), `currentSrc`, `complete`, `naturalWidth`,
 * `naturalHeight`, `decodedImage`, `onload`/`onerror`,
 * `addEventListener`/`removeEventListener` for `load`/`error`, `decode()`,
 * writable `width`/`height` attribute mirrors (unused by loading).
 *
 * Semantics:
 * - The `src` setter NEVER fires `load`/`error` synchronously (not even for
 *   a synchronous loader or a same-tick resolution): completion is deferred
 *   through microtasks, so `img.src = u; img.onload = fn;` always catches it.
 * - `decode()` ALWAYS returns a Promise and never throws synchronously: it
 *   resolves `undefined` after a microtask when loaded, rejects with an
 *   `EncodingError` when broken/empty/superseded. A pending `decode()` tracks
 *   the in-flight load; reassigning `src` rejects superseded waiters.
 * - Exactly one of `load`/`error` fires per load generation; late completions
 *   from a superseded `src` are ignored (generation token).
 * - `complete` is false only while pending (true when loaded, broken-settled
 *   or empty); `naturalWidth`/`naturalHeight` are >0 only when loaded with
 *   known dimensions, 0 while pending or broken. Re-setting the same `src`
 *   while loaded/pending is a no-op; after a failure it retries. Setting an
 *   empty `src` resets to the empty state without firing events.
 */
export function createImageElementLike(options) {
  const loader = elementLoaderFromOptions(options);
  let currentSrc = '';
  let status = 'empty'; // 'empty' | 'pending' | 'loaded' | 'broken'
  let naturalW = 0;
  let naturalH = 0;
  let generation = 0;
  let decodedImage = null;
  let loadError = null;
  let pending = null; // { promise, resolve, reject, settled }
  const listeners = { load: [], error: [] };

  function newPending() {
    let resolveFn = null;
    let rejectFn = null;
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    // A failed load nobody awaited through decode() must not surface as an
    // unhandled rejection; callers awaiting this promise still see the
    // rejection (the catch below only marks this branch handled).
    try { promise.catch(() => {}); } catch (_catchError) { /* advisory */ }
    return { promise, resolve: resolveFn, reject: rejectFn, settled: false };
  }

  function settlePendingReject(err) {
    if (pending && !pending.settled) {
      pending.settled = true;
      try { pending.reject(err); } catch (_rejectError) { /* advisory */ }
    }
  }

  function fire(kind, error) {
    const event = { type: kind, target: element };
    if (kind === 'error') {
      try { event.error = error; } catch (_eventError) { /* advisory */ }
    }
    let fns = [];
    try { fns = listeners[kind].slice(); } catch (_listenersError) { fns = []; }
    for (const fn of fns) {
      try { fn.call(element, event); } catch (_listenerError) { /* consumer errors are isolated */ }
    }
    let handler;
    try {
      handler = kind === 'load' ? element.onload : element.onerror;
    } catch (_handlerReadError) {
      handler = undefined;
    }
    if (typeof handler === 'function') {
      try { handler.call(element, event); } catch (_handlerError) { /* consumer errors are isolated */ }
    }
  }

  function finishError(gen, pend, err) {
    try {
      if (gen !== generation) return;
      const enc = toEncodingError(err, `image load failed: ${currentSrc}`);
      status = 'broken';
      naturalW = 0;
      naturalH = 0;
      decodedImage = null;
      loadError = enc;
      const toSettle = pend && !pend.settled ? pend : null;
      if (toSettle) toSettle.settled = true;
      // Defense-in-depth (M1050): settle this generation's decode() waiter
      // BEFORE dispatching, so a handler that reassigns `src` (list
      // recycling) can never retroactively reject this load's settled
      // outcome as superseded. The invariant already held on the base code
      // via startLoad's `status === 'pending'` guard (status is set to
      // 'broken' above before dispatch), so the reorder is behavioral
      // defense-in-depth rather than a fix for an observable rejection.
      if (toSettle) {
        try { toSettle.reject(enc); } catch (_rejectError) { /* advisory */ }
      }
      fire('error', enc);
    } catch (_ignored) {
      // Never-throws discipline: load settlement must not leak into callers.
    }
  }

  function finishLoad(gen, pend, rawDecoded) {
    try {
      if (gen !== generation) return;
      if (!rawDecoded || typeof rawDecoded !== 'object') {
        finishError(gen, pend, createImageEncodingError(`image decode returned no decoded image for ${currentSrc}`));
        return;
      }
      const widthRaw = safeGetValue(rawDecoded, 'width') !== undefined && safeGetValue(rawDecoded, 'width') !== null
        ? safeGetValue(rawDecoded, 'width')
        : safeGetValue(rawDecoded, 'naturalWidth');
      const heightRaw = safeGetValue(rawDecoded, 'height') !== undefined && safeGetValue(rawDecoded, 'height') !== null
        ? safeGetValue(rawDecoded, 'height')
        : safeGetValue(rawDecoded, 'naturalHeight');
      const width = elementDimensionOf(widthRaw);
      const height = elementDimensionOf(heightRaw);
      if (width === null || height === null || width <= 0 || height <= 0) {
        finishError(gen, pend, createImageEncodingError(
          `image decode returned invalid dimensions for ${currentSrc}`,
        ));
        return;
      }
      let image = safeGetValue(rawDecoded, 'image');
      if (image === undefined || image === null) image = safeGetValue(rawDecoded, 'source');
      if (image === undefined || image === null) image = rawDecoded;
      status = 'loaded';
      naturalW = width;
      naturalH = height;
      loadError = null;
      decodedImage = { image, width, height, naturalWidth: width, naturalHeight: height, src: currentSrc };
      const toSettle = pend && !pend.settled ? pend : null;
      if (toSettle) toSettle.settled = true;
      // Defense-in-depth (see finishError): settle before dispatch so a
      // load handler swapping `src` can never retroactively reject this
      // successful load's decode() waiter (already guaranteed on base by
      // the status==='pending' supersede guard; kept as belt-and-braces).
      if (toSettle) {
        try { toSettle.resolve(undefined); } catch (_resolveError) { /* advisory */ }
      }
      fire('load');
    } catch (err) {
      try { finishError(gen, pend, err); } catch (_ignored) { /* never-throws */ }
    }
  }

  function startLoad(srcValue, previousSrc) {
    if (status === 'pending') {
      settlePendingReject(createImageEncodingError(`image load superseded: ${previousSrc}`));
    }
    generation += 1;
    const gen = generation;
    status = 'pending';
    naturalW = 0;
    naturalH = 0;
    decodedImage = null;
    loadError = null;
    const pend = newPending();
    pending = pend;
    const runLoader = () => {
      if (gen !== generation) return;
      if (!loader) {
        finishError(gen, pend, createImageEncodingError(`no image decoder available for ${srcValue}`));
        return;
      }
      let result;
      try {
        result = loader(srcValue, element);
      } catch (err) {
        finishError(gen, pend, err);
        return;
      }
      let wrapped;
      try {
        wrapped = Promise.resolve(result);
      } catch (err) {
        finishError(gen, pend, err);
        return;
      }
      wrapped.then(
        (decoded) => { if (gen === generation) finishLoad(gen, pend, decoded); },
        (err) => { if (gen === generation) finishError(gen, pend, err); },
      );
    };
    // Microtask deferral: neither the setter nor a synchronous loader may
    // fire load/error inside the `src = ...` assignment itself, so a handler
    // attached on the next line always catches the completion.
    Promise.resolve().then(() => {
      try {
        runLoader();
      } catch (err) {
        if (gen === generation) finishError(gen, pend, err);
      }
    });
  }

  function setSrcValue(value) {
    let next = '';
    try {
      next = value === null || value === undefined ? '' : String(value);
    } catch (_stringError) {
      next = '';
    }
    if (next === currentSrc && (status === 'loaded' || status === 'pending')) return;
    const previousSrc = currentSrc;
    currentSrc = next;
    if (next === '') {
      if (status === 'pending') {
        settlePendingReject(createImageEncodingError(`image load superseded: ${previousSrc}`));
      }
      generation += 1;
      status = 'empty';
      naturalW = 0;
      naturalH = 0;
      decodedImage = null;
      loadError = null;
      pending = null;
      return;
    }
    startLoad(next, previousSrc);
  }

  function decode() {
    try {
      if (status === 'loaded') {
        return Promise.resolve().then(() => undefined);
      }
      if (status === 'empty') {
        return Promise.resolve().then(() => {
          throw createImageEncodingError('image decode failed: no src');
        });
      }
      if (status === 'broken') {
        const enc = loadError || createImageEncodingError(`image decode failed: ${currentSrc}`);
        return Promise.resolve().then(() => { throw enc; });
      }
      if (pending && !pending.settled) return pending.promise;
      return Promise.resolve().then(() => {
        throw createImageEncodingError('image decode failed: load not settled');
      });
    } catch (err) {
      const enc = toEncodingError(err, 'image decode failed');
      return Promise.resolve().then(() => { throw enc; });
    }
  }

  function addElementListener(kind, fn) {
    try {
      const key = typeof kind === 'string' ? kind : String(kind);
      if (key !== 'load' && key !== 'error') return;
      if (typeof fn !== 'function') return;
      if (!listeners[key].includes(fn)) listeners[key].push(fn);
    } catch (_listenerError) { /* never-throws */ }
  }

  function removeElementListener(kind, fn) {
    try {
      const key = typeof kind === 'string' ? kind : String(kind);
      if (key !== 'load' && key !== 'error') return;
      const index = listeners[key].indexOf(fn);
      if (index >= 0) listeners[key].splice(index, 1);
    } catch (_listenerError) { /* never-throws */ }
  }

  const element = {
    onload: null,
    onerror: null,
    width: 0,
    height: 0,
    addEventListener(kind, fn) { addElementListener(kind, fn); },
    removeEventListener(kind, fn) { removeElementListener(kind, fn); },
    decode() { return decode(); },
  };
  Object.defineProperties(element, {
    src: {
      configurable: true,
      enumerable: false,
      get() { return currentSrc; },
      set(v) { setSrcValue(v); },
    },
    currentSrc: {
      configurable: true,
      enumerable: false,
      get() { return currentSrc; },
    },
    complete: {
      configurable: true,
      enumerable: false,
      get() { return status !== 'pending'; },
    },
    naturalWidth: {
      configurable: true,
      enumerable: false,
      get() { return status === 'loaded' ? naturalW : 0; },
      set(v) {
        const dim = elementDimensionOf(v);
        if (dim !== null) naturalW = dim;
      },
    },
    naturalHeight: {
      configurable: true,
      enumerable: false,
      get() { return status === 'loaded' ? naturalH : 0; },
      set(v) {
        const dim = elementDimensionOf(v);
        if (dim !== null) naturalH = dim;
      },
    },
    decodedImage: {
      configurable: true,
      enumerable: false,
      get() { return status === 'loaded' ? decodedImage : null; },
    },
  });

  const initialSrc = readOptionValue(options, 'src');
  if (initialSrc !== undefined && initialSrc !== null) setSrcValue(initialSrc);
  return element;
}

function createMergedContainer(userResourceMap) {
  if (userResourceMap instanceof Map) {
    return { container: new Map(userResourceMap), isMap: true };
  }
  if (Array.isArray(userResourceMap) || ArrayBuffer.isView(userResourceMap)) {
    const container = {};
    for (let i = 0; i < userResourceMap.length; i += 1) container[String(i)] = userResourceMap[i];
    return { container, isMap: false };
  }
  if (userResourceMap && typeof userResourceMap === 'object') {
    const proto = Object.getPrototypeOf(userResourceMap);
    const container = Object.create(proto && (proto === Object.prototype || typeof proto === 'object') ? proto : Object.prototype);
    Object.assign(container, userResourceMap);
    return { container, isMap: false };
  }
  return { container: {}, isMap: false };
}

function containerHasKey(container, isMap, key) {
  if (isMap) return container.has(key);
  if (Object.prototype.hasOwnProperty.call(container, key)) return true;
  const bySrc = container.bySrc;
  if (bySrc && typeof bySrc === 'object' && Object.prototype.hasOwnProperty.call(bySrc, key)) return true;
  return false;
}

/**
 * Create the image resource loader for the assembly.
 *
 * @param {object} options
 * @param {object} options.platform effective AirHostPlatform
 * @param {object} options.texturePipeline assembly texture pipeline adapter
 * @param {Array<object>} options.descriptors normalized descriptors (from normalizeImageDescriptors)
 * @param {*} [options.resourceMap] user resourceMap to merge with
 * @param {function} [options.decodeImage] assembly-level decode override (input, descriptor?) => Promise<{image,width,height}>
 * @param {string} [options.baseUrl] base URL for resolving relative string image sources
 * @param {object} [options.env] injected host env; `env.decodeImage(input)` is the fallback decoder
 * @param {function} [options.envDecodeImage] direct fallback decoder alias for `env.decodeImage`
 * @returns {object} loader facade
 */
export function createImageResourceLoader(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const descriptors = Array.isArray(opts.descriptors) ? opts.descriptors : [];
  const platform = opts.platform || null;
  const texturePipeline = opts.texturePipeline || null;
  const decodeOverride = typeof opts.decodeImage === 'function' ? opts.decodeImage : null;
  const baseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl.trim() !== '' ? opts.baseUrl.trim() : null;
  const envOption = opts.env && typeof opts.env === 'object' ? opts.env : null;
  const envDecode = envOption && typeof envOption.decodeImage === 'function'
    ? (input) => envOption.decodeImage(input)
    : (typeof opts.envDecodeImage === 'function' ? (input) => opts.envDecodeImage(input) : null);

  const elementLoader = (src, el) => decodeDescriptorForElement(src, el);

  // An explicit per-element loader in any supported shape (`loadImage`,
  // `decodeImage` or `loader`, function or {load}/{decodeImage} object)
  // wins over the assembly decoder; otherwise elements route through it.
  const createElement = (imageOptions) => {
    let base = {};
    try {
      base = imageOptions && typeof imageOptions === 'object' ? { ...imageOptions } : {};
    } catch (_spreadError) {
      base = {};
    }
    const explicitLoader = elementLoaderFromOptions(imageOptions);
    return createImageElementLike({
      ...base,
      loadImage: explicitLoader || elementLoader,
    });
  };

  if (descriptors.length === 0) {
    return {
      active: false,
      count: 0,
      resourceMap: opts.resourceMap,
      descriptors: Object.freeze([]),
      load: () => Promise.resolve({ ok: true, entries: [] }),
      getEntries: () => [],
      getStats: () => ({ requested: 0, loaded: 0, pages: [] }),
      createImageElement: createElement,
      dispose: () => ({ disposed: true, alreadyDisposed: false }),
    };
  }

  const merged = createMergedContainer(opts.resourceMap);
  // M821: mark the live merged container so the assembly svg loader can
  // reuse it by identity (its descriptor entries publish asynchronously).
  try {
    Object.defineProperty(merged.container, '__airAssemblyImageMap', {
      value: true,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch (_markError) {
    // A frozen container simply keeps the pre-M821 copy behaviour.
  }
  let disposed = false;
  let loadStarted = false;
  let loadedCount = 0;
  const entries = [];

  function publishResourceEntry(descriptor, entry) {
    const keys = [descriptor.src, ...descriptor.aliases];
    for (const key of keys) {
      if (containerHasKey(merged.container, merged.isMap, key)) continue;
      if (merged.isMap) merged.container.set(key, entry);
      else merged.container[key] = entry;
    }
  }

  function primaryDecoderFor(descriptor) {
    if (descriptor.decodeImage) {
      return { decode: (input) => descriptor.decodeImage(input, descriptor), source: 'descriptor' };
    }
    if (decodeOverride) {
      return { decode: (input) => decodeOverride(input, descriptor), source: 'options' };
    }
    if (platform && typeof platform.decodeImage === 'function') {
      return { decode: (input) => platform.decodeImage(input), source: 'platform' };
    }
    return null;
  }

  function decodeInputOf(descriptor) {
    if (descriptor.bytes !== null) return descriptor.bytes;
    if (typeof descriptor.sourceInput === 'string' && descriptor.sourceInput.trim() !== '') {
      return resolveImageSource(descriptor.sourceInput, baseUrl);
    }
    return resolveImageSource(descriptor.src, baseUrl);
  }

  function normalizeDecoded(decoded, descriptor) {
    if (!decoded || typeof decoded !== 'object') {
      throw new Error('decodeImage returned no decoded image object');
    }
    const explicitImage = decoded.image !== undefined && decoded.image !== null
      ? decoded.image
      : (decoded.source !== undefined && decoded.source !== null ? decoded.source : null);
    const hasRawData = decoded.data !== undefined && decoded.data !== null;
    const data = hasRawData ? binaryBytes(decoded.data) : null;
    const image = explicitImage !== null ? explicitImage : (hasRawData ? null : decoded);
    const widthRaw = decoded.width !== undefined && decoded.width !== null
      ? decoded.width
      : (decoded.naturalWidth !== undefined && decoded.naturalWidth !== null ? decoded.naturalWidth : descriptor.width);
    const heightRaw = decoded.height !== undefined && decoded.height !== null
      ? decoded.height
      : (decoded.naturalHeight !== undefined && decoded.naturalHeight !== null ? decoded.naturalHeight : descriptor.height);
    const width = Math.trunc(Number(widthRaw));
    const height = Math.trunc(Number(heightRaw));
    if (!image && !data) throw new Error('decoded image has neither image handle nor pixel data');
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
      throw new Error(`decoded image has invalid dimensions ${String(widthRaw)}x${String(heightRaw)}`);
    }
    return { image, data, width, height };
  }

  async function decodeDescriptorForElement(src, el) {
    let srcText = '';
    try { srcText = src === null || src === undefined ? '' : String(src); } catch (_srcError) { srcText = ''; }
    const pseudo = {
      src: srcText,
      sourceInput: srcText,
      bytes: null,
      image: null,
      width: null,
      height: null,
      aliases: [],
      filter: 'linear',
      wrap: 'clamp',
      imageRendering: 'auto',
      sampling: 'linear',
      decodeImage: null,
    };
    void el;
    const decoded = await decodeDescriptor(pseudo);
    return { image: decoded.image, width: decoded.width, height: decoded.height, src: srcText };
  }

  async function decodeDescriptor(descriptor) {
    if (descriptor.image !== null) {
      return { image: descriptor.image, data: null, width: descriptor.width, height: descriptor.height };
    }
    const primary = primaryDecoderFor(descriptor);
    const envFallbackAllowed = !primary || primary.source === 'platform';
    const fallback = envDecode && envFallbackAllowed ? envDecode : null;
    if (!primary && !fallback) throw new Error('platform.decodeImage is not available');
    const input = decodeInputOf(descriptor);
    let decoded = null;
    let primaryError = null;
    if (primary) {
      try {
        decoded = normalizeDecoded(await primary.decode(input), descriptor);
      } catch (err) {
        primaryError = err;
      }
    }
    if (decoded === null && fallback) {
      try {
        decoded = normalizeDecoded(await fallback(input), descriptor);
      } catch (fallbackError) {
        if (primaryError) {
          const combined = new Error(`${errorMessage(primaryError)}; env.decodeImage fallback failed: ${errorMessage(fallbackError)}`);
          combined.cause = fallbackError;
          throw combined;
        }
        throw fallbackError;
      }
    }
    if (decoded === null) throw primaryError || new Error('platform.decodeImage is not available');
    return decoded;
  }

  async function run() {
    if (loadStarted) return { ok: false, message: 'image resource load already started' };
    loadStarted = true;
    const created = [];
    for (let i = 0; i < descriptors.length; i += 1) {
      if (disposed) return { ok: false, disposed: true, entries: created };
      const descriptor = descriptors[i];
      const page = IMAGE_PAGE_BASE + i;
      let decoded;
      try {
        decoded = await decodeDescriptor(descriptor);
      } catch (err) {
        return {
          ok: false,
          failedSrc: descriptor.src,
          entries: created,
          message: `image descriptor #${i} (${descriptor.src}) decode failed: ${errorMessage(err)}`,
          cause: err,
        };
      }
      if (disposed) return { ok: false, disposed: true, entries: created };
      try {
        if (!texturePipeline || typeof texturePipeline.createImageTexture !== 'function') {
          throw new Error('texture pipeline cannot create image textures');
        }
        texturePipeline.createImageTexture({
          page,
          width: decoded.width,
          height: decoded.height,
          src: descriptor.src,
          ...(decoded.image !== null ? { source: decoded.image } : {}),
          ...(decoded.image === null && decoded.data !== null ? { data: decoded.data } : {}),
          filter: descriptor.imageRendering === 'pixelated' || descriptor.imageRendering === 'crisp-edges' ? 'nearest' : descriptor.filter,
          imageRendering: descriptor.imageRendering || 'auto',
          sampling: descriptor.imageRendering === 'pixelated' || descriptor.imageRendering === 'crisp-edges' ? 'nearest' : (descriptor.sampling || descriptor.filter || 'linear'),
          wrap: descriptor.wrap,
        });
      } catch (err) {
        return {
          ok: false,
          failedSrc: descriptor.src,
          entries: created,
          message: `image descriptor #${i} (${descriptor.src}) texture upload failed: ${errorMessage(err)}`,
          cause: err,
        };
      }
      if (disposed) return { ok: false, disposed: true, entries: created };
      const entry = Object.freeze({
        resourceId: descriptor.src,
        textureRef: page,
        page,
        src: descriptor.src,
        uvRect: null,
        width: decoded.width,
        height: decoded.height,
        naturalWidth: decoded.width,
        naturalHeight: decoded.height,
        imageRendering: descriptor.imageRendering || 'auto',
        sampling: descriptor.imageRendering === 'pixelated' || descriptor.imageRendering === 'crisp-edges' ? 'nearest' : (descriptor.sampling || descriptor.filter || 'linear'),
        filter: descriptor.imageRendering === 'pixelated' || descriptor.imageRendering === 'crisp-edges' ? 'nearest' : descriptor.filter,
      });
      publishResourceEntry(descriptor, entry);
      entries.push({
        src: descriptor.src,
        page,
        width: decoded.width,
        height: decoded.height,
        naturalWidth: decoded.width,
        naturalHeight: decoded.height,
      });
      created.push({ src: descriptor.src, page, width: decoded.width, height: decoded.height });
      loadedCount = created.length;
    }
    return { ok: true, entries: created };
  }

  return {
    active: true,
    count: descriptors.length,
    resourceMap: merged.container,
    descriptors: Object.freeze(descriptors.slice()),
    load: () => run(),
    /**
     * Create an element-like image (`src`/`complete`/`naturalWidth`/`onload`/
     * `onerror`/`decode()` per `createImageElementLike`) backed by this
     * loader's decoder chain (descriptor hooks do not apply; the descriptor
     * pipeline above remains the batch path). An explicit per-element
     * `loadImage`/`decodeImage`/`loader` in `imageOptions` wins over the
     * assembly decoder. The `src` setter never fires synchronously.
     */
    createImageElement: createElement,
    getEntries: () => entries.map((entry) => ({ ...entry })),
    getStats: () => ({
      requested: descriptors.length,
      loaded: loadedCount,
      pages: entries.map((entry) => entry.page),
    }),
    dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      return { disposed: true, alreadyDisposed: false };
    },
  };
}

export default createImageResourceLoader;
