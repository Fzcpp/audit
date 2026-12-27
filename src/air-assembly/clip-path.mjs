/**
 * Clip-path resolution for the AIR1 runtime assembly (M745).
 *
 * `StyleResolver#getBoxExtras` returns the parsed `clip-path` as a structured
 * record whose lengths stay symbolic: `{ type: 'length', value, unit }` with
 * `unit: 'calc'` carrying an `expression` instead (see air-style `values.mjs`
 * `parseClipPath`). The render plan copies that record onto the clipped
 * element's items as `clipPath` metadata, but nothing downstream evaluates it:
 * `air-render` only knows the rectangular `clipRect` scissor, so a
 * `clip-path: polygon(...)` cut corner paints as the full border box.
 *
 * This module resolves the symbolic lengths against the clipped element's own
 * laid-out border box so consumers get concrete pixel geometry:
 *   - `%` resolves against the box width on the x axis and the box height on
 *     the y axis (CSS clip-path reference box = border box);
 *   - `em` resolves against the element font size, `rem` against the root
 *     font size, `vw`/`vh` against the viewport;
 *   - `calc()`/`clamp()`/`min()`/`max()` expressions evaluate through
 *     air-style's `resolveLength` with the same axis bases, so a mixed
 *     expression such as `calc(100% - 14px)` resolves per axis;
 *   - `circle()` with a percentage radius resolves against
 *     `sqrt(w^2 + h^2) / sqrt(2)` (CSS Shapes: percentages against that
 *     diagonal formula); `closest-side` / `farthest-side` /
 *     `closest-corner` / `farthest-corner` keywords resolve from the
 *     positioned center (for a circle both radii, for an ellipse per axis).
 *
 * Radii follow the air-style `resolveClipPath` clamp contract (M775):
 * circle/ellipse radii and inset `round` radii that evaluate negative via
 * `calc()` clamp to 0 (never negative geometry, never a spurious null);
 * inset corner radii additionally scale down by the CSS Backgrounds
 * corner-overlap rule so adjacent radii never exceed the inset rect edge.
 *
 * Resolution is all-or-nothing: when any coordinate cannot be resolved to a
 * finite pixel value (missing/invalid box, unknown unit, malformed calc,
 * hostile record), the whole result is `null` so callers keep the symbolic
 * metadata and never paint from partially-resolved geometry. Resolved points
 * are absolute viewport-independent layout coordinates (box origin included;
 * scroll is applied by the render plan like every other rect).
 *
 * Shapes (`resolveClipPathForBox` accepts the `parseClipPath` records):
 *   - `polygon` -> `{ type: 'polygon', fillRule, points: [{ x, y }] }`
 *     (absolute px); `fillRule` passes through, defaulting to `'nonzero'`.
 *   - `inset` -> `{ type: 'inset', rect: { x, y, w, h }, round }` where the
 *     offsets resolve against height (top/bottom) and width (left/right);
 *     negative offsets enlarge the rect (CSS allows them). `round` is
 *     `null` or `{ horizontal: [px x4], vertical: [px x4] | null }` in CSS
 *     corner order, resolved against width/height respectively.
 *   - `circle` -> `{ type: 'circle', center: { x, y }, radius }` (px;
 *     `radius < 0` after resolution fails closed to `null`).
 *   - `ellipse` -> `{ type: 'ellipse', center: { x, y }, radiusX, radiusY }`.
 *   - any other/missing `type` -> `null`.
 *
 * Positions (`circle`/`ellipse` `at ...`): keyword `left|center|right`
 * resolve to 0%/50%/100% of the width, `top|center|bottom` likewise for the
 * height; length/percentage forms resolve on their axis. As in air-style's
 * parser normalization a single `top`/`bottom` keyword names the y axis and
 * any other single value names x.
 *
 * `attachResolvedClipPath(extras, box, ctx)` is the assembly wiring helper:
 * given a box-extras record it returns a shallow copy carrying
 * `resolvedClipPath` (and the `clipBox` it was resolved against) when the
 * record declares a `clipPath` that fully resolves, and the record unchanged
 * otherwise. The symbolic `clipPath` is always preserved verbatim so existing
 * consumers keep their metadata. Never throws and never mutates the input.
 *
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

import { resolveLength } from '../air-style/values.mjs';

function safeGet(obj, key) {
  try {
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeBox(box) {
  if (!box || typeof box !== 'object') return null;
  const read = (primary, fallback) => {
    const first = safeGet(box, primary);
    if (!first.ok) return null;
    if (first.value !== undefined && first.value !== null) return finiteNumber(first.value);
    if (fallback === null) return null;
    const second = safeGet(box, fallback);
    if (!second.ok) return null;
    return finiteNumber(second.value);
  };
  const x = read('x', 'left');
  const y = read('y', 'top');
  const w = read('w', 'width');
  const h = read('h', 'height');
  if (x === null || y === null || w === null || h === null) return null;
  if (!(w > 0) || !(h > 0)) return null;
  return { x, y, w, h };
}

// Resolve one structured clip length to px on one axis. `axisBase` is the
// percentage base for that axis (box width for x, box height for y, and for
// circle radii the CSS diagonal formula). Returns null when unresolvable.
function resolveClipLengthPx(length, axisBase, ctx) {
  if (!length || typeof length !== 'object' || Array.isArray(length)) return null;
  const type = safeGet(length, 'type');
  if (!type.ok || (type.value !== undefined && type.value !== 'length')) return null;
  const unit = safeGet(length, 'unit');
  if (!unit.ok || typeof unit.value !== 'string') return null;
  const value = safeGet(length, 'value');
  if (!value.ok) return null;
  const numeric = value.value === undefined || value.value === null ? 0 : finiteNumber(value.value);
  if (numeric === null) return null;
  // `parseClipPath` keeps calc()/clamp()/min()/max() symbolic: unit 'calc'
  // carries the source in `expression` (value stays 0), so forward it or
  // resolveLength would evaluate an empty expression and fail closed.
  const expression = unit.value === 'calc' ? safeGet(length, 'expression') : null;
  const resolved = resolveLength(
    {
      type: 'length',
      value: numeric,
      unit: unit.value,
      ...(expression && expression.ok && typeof expression.value === 'string'
        ? { expression: expression.value }
        : {}),
    },
    {
      parentFontSize: ctx.fontSize,
      rootFontSize: ctx.rootFontSize,
      viewport: ctx.viewport,
      percentBase: axisBase,
    },
  );
  if (typeof resolved !== 'number' || !Number.isFinite(resolved)) return null;
  return resolved;
}

function resolvePositionAxis(value, axis, box, ctx) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const safeType = safeGet(value, 'type');
  if (!safeType.ok) return null;
  const base = axis === 'x' ? box.w : box.h;
  const origin = axis === 'x' ? box.x : box.y;
  if (safeType.value === 'keyword') {
    const keyword = safeGet(value, 'value');
    if (!keyword.ok || typeof keyword.value !== 'string') return null;
    const low = keyword.value.trim().toLowerCase();
    if (axis === 'x') {
      if (low === 'left') return origin;
      if (low === 'center') return origin + base / 2;
      if (low === 'right') return origin + base;
      return null;
    }
    if (low === 'top') return origin;
    if (low === 'center') return origin + base / 2;
    if (low === 'bottom') return origin + base;
    return null;
  }
  const px = resolveClipLengthPx(value, base, ctx);
  return px === null ? null : origin + px;
}

function resolveCenter(position, box, ctx) {
  const center = { type: 'keyword', value: 'center' };
  const pos = position && typeof position === 'object' && !Array.isArray(position) ? position : {};
  const xValue = safeGet(pos, 'x');
  const yValue = safeGet(pos, 'y');
  if (!xValue.ok || !yValue.ok) return null;
  const xToken = xValue.value === undefined || xValue.value === null ? center : xValue.value;
  const yToken = yValue.value === undefined || yValue.value === null ? center : yValue.value;
  // A lone top/bottom keyword in x names the y axis (parser normalization).
  let x = xToken;
  let y = yToken;
  const xType = x && typeof x === 'object' ? safeGet(x, 'type') : { ok: false, value: undefined };
  const xKeyword = xType.ok && xType.value === 'keyword' && typeof safeGet(x, 'value').value === 'string'
    ? safeGet(x, 'value').value.trim().toLowerCase()
    : null;
  if (xKeyword === 'top' || xKeyword === 'bottom') {
    y = x;
    x = center;
  }
  const resolvedX = resolvePositionAxis(x, 'x', box, ctx);
  const resolvedY = resolvePositionAxis(y, 'y', box, ctx);
  if (resolvedX === null || resolvedY === null) return null;
  return { x: resolvedX, y: resolvedY };
}

function resolveRadiusKeyword(keyword, shape, center, box) {
  const dxLeft = center.x - box.x;
  const dxRight = box.x + box.w - center.x;
  const dyTop = center.y - box.y;
  const dyBottom = box.y + box.h - center.y;
  const closestSide = Math.min(dxLeft, dxRight, dyTop, dyBottom);
  const farthestSide = Math.max(dxLeft, dxRight, dyTop, dyBottom);
  const corner = (cx, cy) => Math.hypot(center.x - cx, center.y - cy);
  const corners = [
    corner(box.x, box.y),
    corner(box.x + box.w, box.y),
    corner(box.x, box.y + box.h),
    corner(box.x + box.w, box.y + box.h),
  ];
  if (shape === 'circle') {
    if (keyword === 'closest-side') return closestSide;
    if (keyword === 'farthest-side') return farthestSide;
    if (keyword === 'closest-corner') return Math.min(...corners);
    if (keyword === 'farthest-corner') return Math.max(...corners);
    return null;
  }
  // Ellipse radii resolve per axis.
  if (keyword === 'closest-side') return null; // handled by caller per axis
  return null;
}

function resolveEllipseKeywordRadius(keyword, axis, center, box) {
  const distances = axis === 'x'
    ? [center.x - box.x, box.x + box.w - center.x]
    : [center.y - box.y, box.y + box.h - center.y];
  if (keyword === 'closest-side') return Math.min(...distances);
  if (keyword === 'farthest-side') return Math.max(...distances);
  if (keyword === 'closest-corner' || keyword === 'farthest-corner') {
    // The ellipse must pass through the chosen corner: with (dx, dy) the
    // center-to-corner components, rx = sqrt(2)*|dx| and ry = sqrt(2)*|dy|
    // place that corner on the ellipse (dx^2/rx^2 + dy^2/ry^2 = 1). The
    // chosen corner is the Euclidean closest/farthest one, so each axis
    // resolves from its own component (typora radialCornerRadii rule).
    const corners = [
      [box.x, box.y],
      [box.x + box.w, box.y],
      [box.x, box.y + box.h],
      [box.x + box.w, box.y + box.h],
    ];
    let chosen = corners[0];
    let best = Math.hypot(center.x - chosen[0], center.y - chosen[1]);
    for (let i = 1; i < corners.length; i += 1) {
      const distance = Math.hypot(center.x - corners[i][0], center.y - corners[i][1]);
      if (keyword === 'closest-corner' ? distance < best : distance > best) {
        best = distance;
        chosen = corners[i];
      }
    }
    const component = axis === 'x'
      ? Math.abs(center.x - chosen[0])
      : Math.abs(center.y - chosen[1]);
    return component * Math.SQRT2;
  }
  return null;
}

function resolveRadius(radius, axis, box, ctx, center) {
  if (!radius || typeof radius !== 'object' || Array.isArray(radius)) return null;
  const type = safeGet(radius, 'type');
  if (!type.ok) return null;
  if (type.value === 'keyword') {
    const keyword = safeGet(radius, 'value');
    if (!keyword.ok || typeof keyword.value !== 'string') return null;
    const low = keyword.value.trim().toLowerCase();
    if (axis === 'ellipse-x') return resolveEllipseKeywordRadius(low, 'x', center, box);
    if (axis === 'ellipse-y') return resolveEllipseKeywordRadius(low, 'y', center, box);
    return resolveRadiusKeyword(low, 'circle', center, box);
  }
  let base;
  if (axis === 'x' || axis === 'ellipse-x') base = box.w;
  else if (axis === 'y' || axis === 'ellipse-y') base = box.h;
  else base = Math.sqrt(box.w * box.w + box.h * box.h) / Math.sqrt(2);
  const px = resolveClipLengthPx(radius, base, ctx);
  if (px === null) return null;
  // Clamp contract (M775): a calc() radius evaluating negative yields the
  // empty shape (radius 0), matching air-style resolveClipPath, instead of
  // failing the whole clip closed to null.
  return Math.max(0, px);
}

function resolvePolygon(clipPath, box, ctx) {
  const points = safeGet(clipPath, 'points');
  if (!points.ok || !Array.isArray(points.value) || points.value.length < 3) return null;
  const fillRuleRaw = safeGet(clipPath, 'fillRule');
  const fillRule = fillRuleRaw.ok && (fillRuleRaw.value === 'evenodd' || fillRuleRaw.value === 'nonzero')
    ? fillRuleRaw.value
    : 'nonzero';
  const resolved = [];
  for (let i = 0; i < points.value.length; i += 1) {
    const point = points.value[i];
    if (!point || typeof point !== 'object') return null;
    const xValue = safeGet(point, 'x');
    const yValue = safeGet(point, 'y');
    if (!xValue.ok || !yValue.ok) return null;
    const px = resolveClipLengthPx(xValue.value, box.w, ctx);
    const py = resolveClipLengthPx(yValue.value, box.h, ctx);
    if (px === null || py === null) return null;
    resolved.push({ x: box.x + px, y: box.y + py });
  }
  return { type: 'polygon', fillRule, points: resolved };
}

function resolveFixedFour(list, axisBase, ctx) {
  if (!Array.isArray(list) || list.length !== 4) return null;
  const out = [];
  for (const entry of list) {
    const px = resolveClipLengthPx(entry, axisBase, ctx);
    if (px === null) return null;
    // Corner-overlap clamp contract (M775): a calc() round radius that
    // evaluates negative clamps to 0 (the style oracle resolveClipPath
    // behaviour), never fails the whole inset closed.
    out.push(Math.max(0, px));
  }
  return out;
}

function scaleInsetRoundRadii(horizontal, vertical, rect) {
  // CSS Backgrounds corner-overlap rule (M775): adjacent elliptical corner
  // radii must not exceed the edge length; scale all radii down uniformly.
  // Mirrors air-style resolveClipPath (values.mjs) so assembly and oracle agree.
  const effV = vertical || horizontal;
  const innerW = Math.max(0, rect.w);
  const innerH = Math.max(0, rect.h);
  let scale = 1;
  const edgeChecks = [
    [horizontal[0] + horizontal[1], innerW],
    [horizontal[3] + horizontal[2], innerW],
    [effV[0] + effV[3], innerH],
    [effV[1] + effV[2], innerH],
  ];
  for (const [sum, edge] of edgeChecks) {
    if (sum > edge && sum > 0) scale = Math.min(scale, edge / sum);
  }
  if (scale >= 1) return { horizontal, vertical };
  return {
    horizontal: horizontal.map((v) => v * scale),
    vertical: vertical ? vertical.map((v) => v * scale) : null,
  };
}

function resolveInset(clipPath, box, ctx) {
  const offsets = {};
  for (const side of ['top', 'right', 'bottom', 'left']) {
    const entry = safeGet(clipPath, side);
    if (!entry.ok) return null;
    const base = side === 'top' || side === 'bottom' ? box.h : box.w;
    const px = resolveClipLengthPx(entry.value, base, ctx);
    if (px === null) return null;
    offsets[side] = px;
  }
  const roundRaw = safeGet(clipPath, 'round');
  if (!roundRaw.ok) return null;
  let round = null;
  if (roundRaw.value !== undefined && roundRaw.value !== null) {
    const roundRecord = roundRaw.value;
    if (typeof roundRecord !== 'object' || Array.isArray(roundRecord)) return null;
    const horizontalRaw = safeGet(roundRecord, 'horizontal');
    const verticalRaw = safeGet(roundRecord, 'vertical');
    if (!horizontalRaw.ok || !verticalRaw.ok) return null;
    const horizontal = resolveFixedFour(horizontalRaw.value, box.w, ctx);
    if (horizontal === null) return null;
    let vertical = null;
    if (verticalRaw.value !== undefined && verticalRaw.value !== null) {
      vertical = resolveFixedFour(verticalRaw.value, box.h, ctx);
      if (vertical === null) return null;
    }
    round = { horizontal, vertical };
  }
  const rect = {
    x: box.x + offsets.left,
    y: box.y + offsets.top,
    w: box.w - offsets.left - offsets.right,
    h: box.h - offsets.top - offsets.bottom,
  };
  if (round !== null) {
    const scaled = scaleInsetRoundRadii(round.horizontal, round.vertical, rect);
    round = { horizontal: scaled.horizontal, vertical: scaled.vertical };
  }
  return {
    type: 'inset',
    rect,
    round,
  };
}

function resolveCircle(clipPath, box, ctx) {
  const position = safeGet(clipPath, 'position');
  if (!position.ok) return null;
  const center = resolveCenter(position.value, box, ctx);
  if (center === null) return null;
  const radiusRaw = safeGet(clipPath, 'radius');
  if (!radiusRaw.ok) return null;
  const radius = radiusRaw.value === undefined || radiusRaw.value === null
    ? resolveRadiusKeyword('closest-side', 'circle', center, box)
    : resolveRadius(radiusRaw.value, 'circle', box, ctx, center);
  if (radius === null || radius < 0) return null;
  return { type: 'circle', center, radius };
}

function resolveEllipse(clipPath, box, ctx) {
  const position = safeGet(clipPath, 'position');
  if (!position.ok) return null;
  const center = resolveCenter(position.value, box, ctx);
  if (center === null) return null;
  const fallback = { type: 'keyword', value: 'closest-side' };
  const radiusXRaw = safeGet(clipPath, 'radiusX');
  const radiusYRaw = safeGet(clipPath, 'radiusY');
  if (!radiusXRaw.ok || !radiusYRaw.ok) return null;
  const radiusX = resolveRadius(
    radiusXRaw.value === undefined || radiusXRaw.value === null ? fallback : radiusXRaw.value,
    'ellipse-x', box, ctx, center,
  );
  const radiusY = resolveRadius(
    radiusYRaw.value === undefined || radiusYRaw.value === null ? fallback : radiusYRaw.value,
    'ellipse-y', box, ctx, center,
  );
  if (radiusX === null || radiusY === null || radiusX < 0 || radiusY < 0) return null;
  return { type: 'ellipse', center, radiusX, radiusY };
}

/**
 * Resolve a parsed `clip-path` record to concrete pixel geometry against the
 * clipped element's border box. All-or-nothing: any unresolvable coordinate
 * (or a missing/invalid box) yields `null`. Never throws.
 *
 * @param {*} clipPath parsed clip-path record (`parseClipPath` output) or null
 * @param {{x:number,y:number,w:number,h:number}|Array<number>|null} box laid-out border box
 * @param {{fontSize?:number, rootFontSize?:number, viewport?:{width:number,height:number}}} [ctx]
 * @returns {object|null} resolved shape (absolute layout px) or null
 */
export function resolveClipPathForBox(clipPath, box, ctx = {}) {
  try {
    if (!clipPath || typeof clipPath !== 'object' || Array.isArray(clipPath)) return null;
    const normalizedBox = normalizeBox(box);
    if (normalizedBox === null) return null;
    const context = ctx && typeof ctx === 'object' ? ctx : {};
    const fontSize = finiteNumber(context.fontSize) ?? 16;
    const rootFontSize = finiteNumber(context.rootFontSize) ?? 16;
    const viewportRaw = context.viewport && typeof context.viewport === 'object' ? context.viewport : {};
    const viewport = {
      width: finiteNumber(viewportRaw.width) ?? 0,
      height: finiteNumber(viewportRaw.height) ?? 0,
    };
    const resolvedCtx = { fontSize, rootFontSize, viewport };
    const type = safeGet(clipPath, 'type');
    if (!type.ok || typeof type.value !== 'string') return null;
    if (type.value === 'polygon') return resolvePolygon(clipPath, normalizedBox, resolvedCtx);
    if (type.value === 'inset') return resolveInset(clipPath, normalizedBox, resolvedCtx);
    if (type.value === 'circle') return resolveCircle(clipPath, normalizedBox, resolvedCtx);
    if (type.value === 'ellipse') return resolveEllipse(clipPath, normalizedBox, resolvedCtx);
    return null;
  } catch {
    return null;
  }
}

/**
 * Attach concrete clip geometry to a box-extras record: when `extras`
 * declares a resolvable `clipPath`, returns a shallow copy with
 * `resolvedClipPath` (absolute px) and `clipBox` (the normalized box the
 * geometry was resolved against). The symbolic `clipPath` is preserved
 * verbatim. Records without a clip-path, or whose clip-path cannot fully
 * resolve against `box`, are returned unchanged (by reference). Never
 * throws and never mutates the input.
 *
 * @param {*} extras box-extras record (or null / non-object)
 * @param {*} box laid-out border box of the clipped element
 * @param {object} [ctx] `{ fontSize, rootFontSize, viewport }`
 * @returns {*} the record, a copy carrying the resolved geometry, or null
 */
export function attachResolvedClipPath(extras, box, ctx = {}) {
  if (!extras || typeof extras !== 'object' || Array.isArray(extras)) return extras;
  const clipPath = safeGet(extras, 'clipPath');
  if (!clipPath.ok || !clipPath.value || typeof clipPath.value !== 'object') return extras;
  const resolved = resolveClipPathForBox(clipPath.value, box, ctx);
  if (resolved === null) return extras;
  const normalizedBox = normalizeBox(box);
  if (normalizedBox === null) return extras;
  try {
    return { ...extras, resolvedClipPath: resolved, clipBox: normalizedBox };
  } catch {
    return extras;
  }
}
