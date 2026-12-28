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
 * All helpers are fail-safe and never throw: unresolvable declarations
 * degrade to the documented defaults (auto size, 0% 0% position, repeat)
 * or to legacy full-box tiling, mirroring the hostile-input discipline of
 * `background-layers-adapter.mjs`. Pure JS, browser-safe: no Node builtins,
 * no host globals.
 */

import { parseBackgroundImageLayers, parseLength, resolveLength, splitTopLevel, splitValueTokens } from '../air-style/values.mjs';

export const MAX_BACKGROUND_TILES = 1024;

const BG_SIZE_KEYWORDS = new Set(['cover', 'contain']);
const BG_REPEAT_KEYWORDS = new Set(['repeat', 'no-repeat', 'space', 'round']);
const BG_BOX_KEYWORDS = new Set(['border-box', 'padding-box', 'content-box']);
const POSITION_KEYWORDS = new Set(['left', 'right', 'top', 'bottom', 'center']);

function safeGet(obj, key) {
  try {
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function safeCall(fn, thisArg, args) {
  try {
    return { ok: true, value: fn.apply(thisArg, args) };
  } catch {
    return { ok: false, value: undefined };
  }
}

function finiteNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeKeyword(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : null;
}

function lengthFromToken(token) {
  const len = parseLength(token);
  if (!len) return null;
  return len;
}

function splitList(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  const parts = splitTopLevel(text, ',').map((part) => part.trim());
  return parts.length > 0 && parts.every((part) => part !== '') ? parts : null;
}

// ---------------------------------------------------------------------------
// Longhand list parsing (symbolic; percentages stay symbolic)
// ---------------------------------------------------------------------------

// One background-size entry -> { kind:'auto' } | { kind:'cover'|'contain' }
// | { kind:'length', width: lengthObj|null, height: lengthObj|null } where
// null axis means `auto`. A single length sets width, height auto; a single
// `auto` is auto/auto. Negative literal lengths invalidate the entry
// (CSS makes the declaration invalid); the entry degrades to auto.
export function parseBackgroundSizeEntry(text) {
  const tokens = splitValueTokens(text);
  if (tokens.length === 1) {
    const low = tokens[0].toLowerCase();
    if (low === 'auto') return { kind: 'length', width: null, height: null };
    if (BG_SIZE_KEYWORDS.has(low)) return { kind: low };
    const len = lengthFromToken(tokens[0]);
    if (len && len.value >= 0) return { kind: 'length', width: len, height: null };
    return { kind: 'length', width: null, height: null };
  }
  if (tokens.length === 2) {
    const axis = (token) => {
      if (token.toLowerCase() === 'auto') return null;
      const len = lengthFromToken(token);
      return len && len.value >= 0 ? len : undefined;
    };
    const width = axis(tokens[0]);
    const height = axis(tokens[1]);
    if (width === undefined || height === undefined) return { kind: 'length', width: null, height: null };
    return { kind: 'length', width, height };
  }
  return { kind: 'length', width: null, height: null };
}

// One position token -> { type:'keyword', keyword } | { type:'length', length }
export function parsePositionToken(token) {
  const low = token.toLowerCase();
  if (POSITION_KEYWORDS.has(low)) return { type: 'keyword', keyword: low, offset: null };
  const len = lengthFromToken(token);
  if (len) return { type: 'length', length: len };
  return null;
}

function keywordToken(keyword) {
  return { type: 'keyword', keyword, offset: null };
}

// One background-position entry -> { x: axisToken, y: axisToken } where an
// axisToken is a keyword token (optionally carrying a 3/4-value length
// offset) or a bare length token. Invalid entries degrade to 0% 0%.
export function parseBackgroundPositionEntry(text) {
  const fallback = { x: { type: 'length', length: { value: 0, unit: '%' } }, y: { type: 'length', length: { value: 0, unit: '%' } } };
  const tokens = splitValueTokens(text);
  if (tokens.length === 1) {
    const token = parsePositionToken(tokens[0]);
    if (!token) return fallback;
    if (token.type === 'length') return { x: token, y: keywordToken('center') };
    if (token.keyword === 'left' || token.keyword === 'right') return { x: token, y: keywordToken('center') };
    if (token.keyword === 'top' || token.keyword === 'bottom') {
      return { x: keywordToken('center'), y: token };
    }
    return { x: keywordToken('center'), y: keywordToken('center') };
  }
  if (tokens.length === 2) {
    // A keyword followed by a bare length is the 3-value edge+offset form
    // (`left 10px` == `left 10px center`, `top 10px` == `center top 10px`):
    // the offset belongs to the keyword's axis and the other axis centers.
    // Two bare lengths are plain (x, y); two keywords may appear in either
    // axis order ('bottom right' == 'right bottom'). `center`+length has no
    // valid reading (a center offset would need the 3/4-value form), and a
    // length-first pair whose second token is a keyword (`10px top`,
    // `10% center`) is an invalid keyword/length mix per CSS Backgrounds 3
    // §2.6 (50% left / 10px top is invalid) — both degrade to 0% 0%.
    const first = parsePositionToken(tokens[0]);
    const second = parsePositionToken(tokens[1]);
    if (!first || !second) return fallback;
    if (first.type === 'length' && second.type === 'keyword') return fallback;
    if (first.type === 'keyword' && second.type === 'length') {
      if (first.keyword === 'center') return fallback;
      const axisToken = { type: 'keyword', keyword: first.keyword, offset: second.length };
      return first.keyword === 'left' || first.keyword === 'right'
        ? { x: axisToken, y: keywordToken('center') }
        : { x: keywordToken('center'), y: axisToken };
    }
    if (first.type === 'keyword' && second.type === 'keyword') {
      // Two edge keywords on one axis (`left right`, `top bottom`) and any
      // `center` beside an edge of the same axis are invalid (CSS
      // Backgrounds 3 §2.6); `center center` is the one valid pair.
      const firstIsVertical = first.keyword === 'top' || first.keyword === 'bottom';
      const secondIsHorizontal = second.keyword === 'left' || second.keyword === 'right';
      if (firstIsVertical && secondIsHorizontal) return { x: second, y: first };
      const firstIsHorizontal = first.keyword === 'left' || first.keyword === 'right';
      const secondIsVertical = second.keyword === 'top' || second.keyword === 'bottom';
      if (firstIsHorizontal && secondIsVertical) return { x: first, y: second };
      if (first.keyword === 'center' && second.keyword === 'center') return { x: first, y: second };
      if (first.keyword === 'center' && secondIsVertical) return { x: first, y: second };
      if (firstIsHorizontal && second.keyword === 'center') return { x: first, y: second };
      if (firstIsVertical && second.keyword === 'center') return { x: second, y: first };
      if (secondIsHorizontal && first.keyword === 'center') return { x: second, y: first };
      return fallback;
    }
    return { x: first, y: second };
  }
  if (tokens.length === 3 || tokens.length === 4) {
    // Edge+offset forms: 'right 10px bottom 20px' (4) or one axis carrying
    // the offset ('right 10px bottom', 'left top 10px' is invalid CSS and
    // degrades). Walk keyword/length pairs. M935: a `center` component
    // ('center right 10px') fills the axis the edge keyword does not occupy
    // and never takes an offset (CSS Backgrounds 3 <bg-position>).
    const axes = { x: null, y: null };
    let centers = 0;
    let i = 0;
    while (i < tokens.length) {
      const token = parsePositionToken(tokens[i]);
      if (!token || token.type !== 'keyword') return fallback;
      // A bare length here (e.g. a trailing token after the edge+offset
      // pairs, or the `10px` in `left top 10px`) has no valid reading:
      // every length in a 3/4-value form must follow its edge keyword.
      // parsePositionToken classifies it as `length`, so the check above
      // rejects it; the offset lookahead below is the only length read.
      if (token.keyword === 'center') {
        // `center` never takes an offset here and may appear once; two
        // centers (`center center right`, 3 tokens) or a center beside an
        // already-claimed axis are invalid per CSS Backgrounds 3 §2.6
        // (`[center | [left|right] offset?] && [center | [top|bottom] offset?]`).
        centers += 1;
        if (centers > 1) return fallback;
        if (axes.x !== null && axes.y !== null) return fallback;
        i += 1;
        continue;
      }
      let offset = null;
      if (i + 1 < tokens.length) {
        const next = parsePositionToken(tokens[i + 1]);
        // A `center` immediately after an edge keyword is that keyword's
        // paired axis token, not an offset (`right center 10px`): leave it
        // so the next iteration counts it as the other axis's center.
        if (next && next.type === 'length') {
          offset = next.length;
          i += 1;
        }
      }
      const axis = token.keyword === 'left' || token.keyword === 'right' ? 'x' : 'y';
      if (axes[axis] !== null) return fallback;
      axes[axis] = { type: 'keyword', keyword: token.keyword, offset };
      i += 1;
    }
    if (centers > 0) {
      if (centers !== 1) return fallback;
      if (axes.x !== null && axes.y !== null) return fallback;
      if (axes.x === null && axes.y === null) return fallback;
    }
    if (axes.x === null && axes.y === null) return fallback;
    return {
      x: axes.x || keywordToken('center'),
      y: axes.y || keywordToken('center'),
    };
  }
  return fallback;
}

// One background-repeat entry -> { x, y } axis keywords.
export function parseBackgroundRepeatEntry(text) {
  const tokens = splitValueTokens(text).map((token) => token.toLowerCase());
  if (tokens.length === 1) {
    const token = tokens[0];
    if (token === 'repeat-x') return { x: 'repeat', y: 'no-repeat' };
    if (token === 'repeat-y') return { x: 'no-repeat', y: 'repeat' };
    if (BG_REPEAT_KEYWORDS.has(token)) return { x: token, y: token };
    return { x: 'repeat', y: 'repeat' };
  }
  if (tokens.length === 2 && BG_REPEAT_KEYWORDS.has(tokens[0]) && BG_REPEAT_KEYWORDS.has(tokens[1])) {
    return { x: tokens[0], y: tokens[1] };
  }
  return { x: 'repeat', y: 'repeat' };
}

function parseBackgroundBoxList(raw, allowed) {
  const parts = splitList(raw);
  if (!parts) return null;
  return parts.map((part) => {
    const keyword = part.trim().toLowerCase();
    return allowed && allowed.has(keyword) ? keyword : null;
  });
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
  const res = safeCall(effective.get, effective, [prop]);
  return res.ok && typeof res.value === 'string' ? res.value : undefined;
}

// Border/padding insets (px) from shorthand/longhands; unresolvable values
// count as 0 (the resolver already validated the declarations it modeled).
function resolveInsets(effective, prefix, ctx) {
  const sides = ['top', 'right', 'bottom', 'left'];
  const values = [0, 0, 0, 0];
  const shorthand = readEffective(effective, prefix);
  if (shorthand !== undefined) {
    const tokens = splitValueTokens(shorthand);
    const lens = tokens.map((token) => lengthFromToken(token));
    if (tokens.length >= 1 && tokens.length <= 4 && lens.every((len) => len !== null)) {
      const [a, b, c, d] = lens;
      if (tokens.length === 1) values.fill(a);
      else if (tokens.length === 2) { values[0] = a; values[1] = b; values[2] = a; values[3] = b; }
      else if (tokens.length === 3) { values[0] = a; values[1] = b; values[2] = c; values[3] = b; }
      else { values[0] = a; values[1] = b; values[2] = c; values[3] = d; }
      for (let i = 0; i < 4; i += 1) values[i] = values[i] || { value: 0, unit: 'px' };
    }
  }
  for (let i = 0; i < 4; i += 1) {
    const raw = readEffective(effective, `${prefix}-${sides[i]}`);
    if (raw === undefined) continue;
    const len = lengthFromToken(splitValueTokens(raw)[0] || '');
    if (len) values[i] = len;
  }
  const resolveOne = (len, axisSize) => {
    if (!len) return 0;
    const px = resolveLength(len, {
      parentFontSize: ctx.fontSize,
      rootFontSize: ctx.rootFontSize,
      viewport: ctx.viewport,
      percentBase: axisSize,
    });
    return typeof px === 'number' && Number.isFinite(px) && px > 0 ? px : 0;
  };
  return {
    top: resolveOne(values[0], ctx.viewportHeight || 0),
    right: resolveOne(values[1], ctx.viewportWidth || 0),
    bottom: resolveOne(values[2], ctx.viewportHeight || 0),
    left: resolveOne(values[3], ctx.viewportWidth || 0),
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
    const clipAllowed = new Set([...BG_BOX_KEYWORDS, 'text']);
    const clipList = parseBackgroundBoxList(clipRaw, clipAllowed);
    const sizes = cycleList(sizeList, layerCount, () => ({ kind: 'length', width: null, height: null }));
    const positions = cycleList(positionList, layerCount, () => parseBackgroundPositionEntry('0% 0%'));
    const repeats = cycleList(repeatList, layerCount, () => ({ x: 'repeat', y: 'repeat' }));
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
  } catch {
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
    let fontSize = finiteNumber(safeGet(entry, 'fontSize').value);
    if (fontSize === null && typeof resolver.getRootFontSize === 'function') {
      const root = safeCall(resolver.getRootFontSize, resolver, [node, { viewport: ctx.viewport }]);
      fontSize = root.ok ? finiteNumber(root.value) : null;
    }
    let rootFontSize = null;
    if (typeof resolver.getRootFontSize === 'function') {
      const root = safeCall(resolver.getRootFontSize, resolver, [node, { viewport: ctx.viewport }]);
      rootFontSize = root.ok ? finiteNumber(root.value) : null;
    }
    return resolveBackgroundGeometry(effectiveRes.value, {
      layerCount: ctx.layerCount,
      fontSize: fontSize ?? 16,
      rootFontSize: rootFontSize ?? 16,
      viewport: ctx.viewport,
    });
  } catch {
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
    const border = geometry?.borderInsets || { top: 0, right: 0, bottom: 0, left: 0 };
    const padding = geometry?.paddingInsets || { top: 0, right: 0, bottom: 0, left: 0 };
    return insetArea(box, {
      top: border.top + padding.top,
      right: border.right + padding.right,
      bottom: border.bottom + padding.bottom,
      left: border.left + padding.left,
    });
  }
  return { ...box };
}

// An omitted/invalid origin defaults to padding-box (CSS Backgrounds 3
// §2.8 initial), distinct from clip's border-box initial.
function resolveOriginArea(box, origin, geometry) {
  const keyword = origin === 'content-box' || origin === 'border-box' ? origin : 'padding-box';
  return areaForBoxKeyword(box, keyword, geometry);
}

function resolveSizeLengthPx(len, areaSize, ctx) {
  if (!len) return null;
  const px = resolveLength(len, {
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
    const px = resolveLength(token.length, {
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
      ? resolveLength(token.offset, {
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

function sanitizeArea(area) {
  const dim = (value) => {
    const n = finiteNumber(value);
    return n !== null && n >= 0 ? n : 0;
  };
  const start = (value) => {
    const n = finiteNumber(value);
    return n === null ? 0 : n;
  };
  // Hostile areas can throw on property access; read through safeGet so the
  // pure helpers never throw even for a throwing-getter area object.
  const read = (key) => safeGet(area, key).value;
  return {
    x: start(read('x')),
    y: start(read('y')),
    w: dim(read('w')),
    h: dim(read('h')),
  };
}

function sanitizeNatural(natural) {
  const one = (value) => {
    const n = finiteNumber(value);
    return n !== null && n > 0 ? n : null;
  };
  return {
    width: one(natural && natural.width),
    height: one(natural && natural.height),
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
  } catch {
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
  } catch {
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
  } catch {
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
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Conic procedural params
// ---------------------------------------------------------------------------

function parseConicCenterToken(token) {
  const parsed = parsePositionToken(token);
  if (!parsed) return null;
  if (parsed.type === 'length') return { type: 'length', length: parsed.length };
  if (parsed.keyword === 'center') return { type: 'keyword', keyword: 'center' };
  return { type: 'keyword', keyword: parsed.keyword };
}

// Center tokens from a conic `at ...` descriptor. Defaults to center.
function parseConicCenter(descriptor) {
  const fallback = {
    x: { type: 'keyword', keyword: 'center' },
    y: { type: 'keyword', keyword: 'center' },
  };
  if (typeof descriptor !== 'string') return fallback;
  const match = /^at\s+([\s\S]+)$/i.exec(descriptor.trim());
  if (!match) return fallback;
  const tokens = splitValueTokens(match[1].trim());
  if (tokens.length === 0 || tokens.length > 2) return fallback;
  const parsed = tokens.map(parseConicCenterToken);
  if (parsed.some((token) => token === null)) return fallback;
  if (parsed.length === 1) {
    const token = parsed[0];
    if (token.type === 'keyword' && (token.keyword === 'top' || token.keyword === 'bottom')) {
      return { x: fallback.x, y: token };
    }
    return { x: token, y: fallback.y };
  }
  const [first, second] = parsed;
  const firstIsVertical = first.type === 'keyword' && (first.keyword === 'top' || first.keyword === 'bottom');
  const secondIsHorizontal = second.type === 'keyword' && (second.keyword === 'left' || second.keyword === 'right');
  if (firstIsVertical && secondIsHorizontal) return { x: second, y: first };
  return { x: first, y: second };
}

// M899: resolve a raw `var(--name[, fallback])` stop-position token (string
// form, as produced when a gradient record reaches this module without the
// resolver's var() substitution) against `vars` (a Map or plain object).
// Returns the substituted token text, or null when it is not a bare var(),
// the variable is unset without a fallback, or substitution would recurse.
// Nested var() fallbacks resolve recursively (depth-capped). Plain values
// pass through unchanged. Never throws.
function substituteVarToken(token, vars) {
  if (typeof token !== 'string') return null;
  const text = token.trim();
  if (!/^var\(/i.test(text)) return text;
  const lookup = (name) => {
    try {
      if (vars instanceof Map) return vars.has(name) ? vars.get(name) : undefined;
      if (vars && typeof vars === 'object') return vars[name];
    } catch {
      return undefined;
    }
    return undefined;
  };
  const parseVar = (value, depth) => {
    if (depth > 8 || typeof value !== 'string') return null;
    const trimmed = value.trim();
    const match = /^var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([\s\S]*?))?\s*\)$/i.exec(trimmed);
    if (!match) return null;
    const raw = lookup(match[1]);
    if (raw === undefined || raw === null) {
      if (match[2] === undefined) return null;
      const fallback = match[2].trim();
      return /^var\(/i.test(fallback) ? parseVar(fallback, depth + 1) : fallback;
    }
    const substituted = String(raw).trim();
    return /^var\(/i.test(substituted) ? parseVar(substituted, depth + 1) : substituted;
  };
  return parseVar(text, 0);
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
    const angle = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)$/.exec(text);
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
 * (string angle token) as the angle carrier. Never throws.
 *
 * @param {*} gradient
 * @param {Map<string,string>|object} [vars] custom-property values for var() stop tokens
 * @returns {object|null}
 */
export function conicProceduralParams(gradient, vars) {
  try {
    if (!gradient || typeof gradient !== 'object') return null;
    let angleRaw = finiteNumber(safeGet(gradient, 'angle').value);
    if (angleRaw === null) angleRaw = finiteNumber(safeGet(gradient, 'fromAngleDeg').value);
    if (angleRaw === null) {
      const fromRaw = safeGet(gradient, 'from').value;
      if (typeof fromRaw === 'string') {
        const substituted = substituteVarToken(fromRaw, vars);
        const match = substituted === null ? null : /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)$/i.exec(substituted.trim());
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
  } catch {
    return null;
  }
}

/**
 * M899: build conic procedural params for every conic layer in a resolver
 * layer list (`[{ type:'gradient', gradient:{type:'conic',…} }]`), resolving
 * `var()` stop tokens (e.g. `--charge`) through `vars`. Returns a
 * `Map<layerIndex, procedural>` (empty when no conic layer is present).
 * Never throws; hostile layers are skipped.
 *
 * @param {*} layers
 * @param {Map<string,string>|object} [vars]
 * @returns {Map<number, object>}
 */
export function conicParamsForLayers(layers, vars) {
  const out = new Map();
  try {
    if (!Array.isArray(layers)) return out;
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
  } catch {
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
 * conic layer or cannot be parsed. Never throws.
 *
 * @param {*} backgroundImageText raw `background-image` declaration text
 * @param {Map<string,string>|object|function} [vars]
 * @param {{currentColor?:object}} [opts]
 * @returns {Map<number, object>}
 */
export function conicParamsFromBackgroundImage(backgroundImageText, vars, opts = {}) {
  const out = new Map();
  try {
    if (typeof backgroundImageText !== 'string' || !backgroundImageText.trim()) return out;
    const lookup = typeof vars === 'function'
      ? vars
      : (name) => {
        try {
          if (vars instanceof Map) return vars.has(name) ? vars.get(name) : undefined;
          if (vars && typeof vars === 'object') return vars[name];
        } catch {
          return undefined;
        }
        return undefined;
      };
    // parseGradient rejects raw var() tokens, so substitute var() first —
    // including inside stop lists (`color var(--charge, 0%)`). Unresolvable
    // tokens (no value, no fallback) are left in place, which makes the
    // re-parse fail closed to an empty map (CSS likewise invalidates the
    // declaration at computed-value time); conicProceduralParams then
    // re-resolves any survivor token against the same lookup.
    let text = backgroundImageText;
    // Strip a leading `background-image:` declaration wrapper if present.
    const declMatch = /background-image\s*:\s*([\s\S]+)$/i.exec(text.trim());
    if (declMatch) text = declMatch[1].trim().replace(/;\s*$/, '');
    const substituteVars = (input) => {
      let current = input;
      for (let pass = 0; pass < 8; pass += 1) {
        let changed = false;
        const next = current.replace(/var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([^()]*(?:\([^()]*\))?[^()]*))?\)/gi, (whole, name, fallback) => {
          const raw = lookup(name);
          if (raw !== undefined && raw !== null) {
            changed = true;
            return String(raw);
          }
          if (fallback !== undefined && fallback !== null && fallback.trim() !== '') {
            changed = true;
            return fallback.trim();
          }
          return whole;
        });
        current = next;
        if (!changed) break;
      }
      return current;
    };
    let layers = null;
    try {
      layers = parseBackgroundImageLayers(substituteVars(text), opts);
    } catch {
      layers = null;
    }
    if (!layers) return out;
    for (let i = 0; i < layers.length; i += 1) {
      const layer = layers[i];
      if (!layer || layer.type !== 'gradient' || !layer.gradient) continue;
      if (layer.gradient.type !== 'conic') continue;
      const params = conicProceduralParams(layer.gradient, lookup);
      if (params) out.set(i, params);
    }
  } catch {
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

// M974: numeric CSS-px value of one M854 conic center axis token (the
// `parseConicCenter` output shape) against one box axis. Percent lengths
// resolve against that axis; px lengths are raw; keywords map to the
// start/center/end fractions. Returns null when the token cannot resolve
// (unknown keyword, unsupported unit, hostile shape) so the caller keeps
// the M900 box-center default for that axis only. Never throws.
function conicCenterAxisPx(token, axisSize) {
  try {
    if (!token || typeof token !== 'object') return null;
    const typeRes = safeGet(token, 'type');
    const type = typeRes.ok ? typeRes.value : null;
    if (type === 'keyword') {
      const kwRes = safeGet(token, 'keyword');
      if (!kwRes.ok || typeof kwRes.value !== 'string') return null;
      const keyword = kwRes.value.trim().toLowerCase();
      if (keyword === 'left' || keyword === 'top') return 0;
      if (keyword === 'center') return axisSize * 0.5;
      if (keyword === 'right' || keyword === 'bottom') {
        const offRes = safeGet(token, 'offset');
        const off = offRes.ok ? offRes.value : null;
        if (off && typeof off === 'object') {
          const v = finiteNumber(safeGet(off, 'value').value);
          const u = safeGet(off, 'unit').value;
          if (v !== null && typeof u === 'string' && u.trim().toLowerCase() === 'px') return axisSize - v;
        }
        return axisSize;
      }
      return null;
    }
    if (type === 'length') {
      const lenRes = safeGet(token, 'length');
      if (!lenRes.ok || !lenRes.value || typeof lenRes.value !== 'object') return null;
      const v = finiteNumber(safeGet(lenRes.value, 'value').value);
      const u = safeGet(lenRes.value, 'unit').value;
      if (v === null || typeof u !== 'string') return null;
      const unit = u.trim().toLowerCase();
      if (unit === '%') return (v / 100) * axisSize;
      if (unit === 'px' || unit === '') return v;
      return null;
    }
    return null;
  } catch {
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
  } catch {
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
  } catch {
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
  } catch {
    return { changed: false, plan };
  }
}
