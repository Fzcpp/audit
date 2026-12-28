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
 *     corner order, resolved against width/height respectively. A single
 *     radius list (no `/` pair) re-resolves the same tokens on the height
 *     axis so percentage/calc radii resolve per axis (matching the
 *     air-style oracle: `inset(0 round 10%)` on 200x100 gives horizontal
 *     20px / vertical 10px); `vertical` stays `null` only for the degenerate
 *     case where the two axes coincide (square reference box, length-only
 *     radii, or zero radii).
 *   - `rect` / `xywh` (parser records from `parseBasicClipPath`) resolve to
 *     the same canonical `inset` output: `rect(top right bottom left)` values
 *     are distances from the reference box's top/left edges (`right`/`bottom`
 *     measure from the left/top edge, then clamp right >= left and
 *     bottom >= top; `auto` edges mean 0 for top/left and 100% for
 *     right/bottom), and `xywh(x y w h)` positions an explicit-size rect
 *     resolved arithmetically from its normalized length records. Both
 *     accept the same `round <border-radius>` tail as `inset()`.
 *   - `circle` -> `{ type: 'circle', center: { x, y }, radius }` (px;
 *     `radius < 0` after resolution fails closed to `null`).
 *   - `ellipse` -> `{ type: 'ellipse', center: { x, y }, radiusX, radiusY }`.
 *   - any other/missing `type` -> `null`. In particular `url(#svgclip)`,
 *     `path(...)` and `none` never resolve: `url()`/`path()` reference
 *     external clip geometry this pipeline does not tessellate, and `none`
 *     is the absence of a clip (the resolver already maps it to a null
 *     symbolic `clipPath`).
 *
 * Reference (geometry) boxes: a shape may carry a `refBox` keyword
 * (`border-box` default, `padding-box`, `content-box`, `fill-box`,
 * `stroke-box`). Percentages, keyword radii/corners and inset offsets then
 * resolve against that box instead of the border box. `padding-box` /
 * `content-box` need the element's border/padding insets, supplied through
 * `ctx.referenceInsets` (`{ border: {top,right,bottom,left}, padding: {...} }`
 * in px) or a non-enumerable `clipReferenceInsets` stamped on the extras
 * record by the assembly wiring; without insets resolution fails closed to
 * `null` rather than guessing the border box. `fill-box` / `stroke-box`
 * need fill geometry this pipeline does not compute, so they also resolve
 * to `null` (symbolic metadata is preserved; nothing paints from partial
 * geometry). `ctx.referenceBox` (`{x,y,w,h}`) overrides every keyword.
 * `clipBox` on attached records is the reference box actually used.
 *
 * Polygon vertex counts are capped at `MAX_RESOLVED_CLIP_POINTS` (4096,
 * matching the side-record contract limit): larger inputs fail closed so a
 * hostile declaration cannot force unbounded geometry allocation. Every
 * resolved coordinate must stay finite after the box origin is added;
 * overflow (e.g. `1e308%`) fails the whole shape closed to `null`.
 *
 * Positions (`circle`/`ellipse` `at ...`): keyword `left|center|right`
 * resolve to 0%/50%/100% of the width, `top|center|bottom` likewise for the
 * height; length/percentage forms resolve on their axis, and the 3/4-value
 * edge-offset form (`at right 10px bottom 20%`) resolves as
 * `rightEdge - offset` / `topEdge + offset` per axis. As in air-style's
 * parser normalization a single `top`/`bottom` keyword names the y axis and
 * any other single value names x.
 *
 * `parseBasicClipPath(text)` is this layer's declaration parser: it wraps
 * air-style's `parseClipPath` for the classic shapes and adds `rect()`,
 * `xywh()` and geometry-box prefixes on top, so assembly wiring can recover
 * declarations the resolver's `getBoxExtras` drops (it returns null
 * symbolic records for those forms). Records carry `refBox` as a
 * non-enumerable property when prefixed, so enumerating consumers (plan
 * clones, contract validators) see exactly the classic shape records.
 *
 * `attachResolvedClipPath(extras, box, ctx)` is the assembly wiring helper:
 * given a box-extras record it returns a shallow copy carrying
 * `resolvedClipPath` (and the `clipBox` it was resolved against) when the
 * record declares a `clipPath` that fully resolves, and the record unchanged
 * otherwise. The symbolic `clipPath` is always preserved verbatim so existing
 * consumers keep their metadata. Never throws and never mutates the input.
 *
 * Hit-test / scissor helpers for resolved shapes (pure, never throwing):
 *   - `clipShapeBounds(shape)` -> exact `{ x, y, w, h }` bounding rect or
 *     `null` for empty/invalid shapes. This is the correct rectangular
 *     scissor companion for rect-like shapes; the renderer itself consumes
 *     the full `resolvedClipPath` shape (polygon tessellation happens
 *     renderer-side in air-render's clip table), so no shape is degraded
 *     to its bounds here.
 *   - `clipShapeContainsPoint(shape, x, y)` -> boolean point-in-shape test
 *     honoring polygon fill rules (`nonzero` winding / `evenodd` ray cast),
 *     inset rects with elliptical rounded corners, circles and ellipses.
 *     Boundary points count as inside; invalid shapes/points return false.
 *   - `resolveClipPathString(text, box, ctx)` -> parse + resolve in one go.
 *   - `ctx.vars` (`{ '--cut': '12px' }` or a `Map`) substitutes `var()`
 *     references in the declaration before parsing/resolving, so a game
 *     declaration written against a custom property (boxhead
 *     `calc(100% - var(--cut))`, bare `var(--cut)` points) resolves against
 *     the named value, with `var(--x, fallback)` using the fallback when the
 *     property is absent. An unresolvable `var()` (absent without fallback,
 *     cyclic, non-length) fails closed to `null` — never guessed geometry.
 *   - `clip-path: inherit` (string form, `{ type: 'inherit' }` record, or
 *     `{ type: 'keyword', value: 'inherit' }`) resolves through parent clip
 *     metadata instead of collapsing to `none`: `ctx.parentClipPath` (a
 *     symbolic record, possibly itself an inherit chain) re-resolves against
 *     the child's own box, and `ctx.parentResolvedClipPath` (already-concrete
 *     px geometry) passes through cloned. Without parent metadata inherit
 *     fails closed to `null`. `attachResolvedClipPath` also reads
 *     non-enumerable `parentClipPath` / `parentResolvedClipPath` stamps on
 *     the extras record (mirroring `clipReferenceInsets`).
 *
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

import {
  evaluateCalc,
  parseClipPath as parseStyleClipPath,
  parseLength,
  resolveLength,
  resolveVars,
  splitTopLevel,
  splitValueTokens,
} from '../air-style/values.mjs';

export const MAX_RESOLVED_CLIP_POINTS = 4096;

export const CLIP_GEOMETRY_BOXES = Object.freeze([
  'border-box', 'padding-box', 'content-box', 'fill-box', 'stroke-box',
]);

const GEOMETRY_BOX_SET = new Set(CLIP_GEOMETRY_BOXES);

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

// Hostile-input discipline for array reads: `Array.isArray` throws on revoked
// proxies and indexed getters can throw per entry.
function safeIsArray(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeLength(value) {
  try {
    const n = value.length;
    return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
  } catch {
    return null;
  }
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

// Scale-normalized containment (P2 contract): raw `dx*dy` cross/dot products
// overflow to Infinity/NaN on huge-but-finite hand-built geometry, which made
// far-outside points report inside. Dividing every coordinate by one global
// max magnitude (points AND the test point) keeps all products in [-4, 4].
// The boundary tolerance is RELATIVE: a point whose perpendicular distance
// is within CONTAIN_RTOL of the segment length counts as on it; the old
// absolute 1e-9 tolerance would swallow a below-base point at the 1e200
// scale (its normalized offset 1e-200 is far inside 1e-9). For ordinary
// magnitudes the tolerance is also floored at 1e-9 * segment length so small
// shapes keep the old behavior bit-for-bit.
const CONTAIN_RTOL = 1e-9;

function containmentScale(points, px, py) {
  let scale = Math.max(Math.abs(px), Math.abs(py));
  for (const pt of points) {
    const m = Math.max(Math.abs(pt.x), Math.abs(pt.y));
    if (m > scale) scale = m;
  }
  if (!Number.isFinite(scale)) return null;
  return scale;
}

function normalizeContainment(points, px, py) {
  const scale = containmentScale(points, px, py);
  if (scale === null) return null;
  if (scale <= 1e150) return null;
  return {
    points: points.map((pt) => ({ x: pt.x / scale, y: pt.y / scale })),
    px: px / scale,
    py: py / scale,
  };
}

// One inset side from a px insets record; missing/invalid sides count as 0
// (a partially-known inset record degrades to the border box, never throws).
function insetSide(insets, side) {
  if (!insets || typeof insets !== 'object') return 0;
  const res = safeGet(insets, side);
  if (!res.ok) return 0;
  const n = finiteNumber(res.value);
  return n !== null && n > 0 ? n : 0;
}

function insetBox(box, insets) {
  if (!insets || typeof insets !== 'object') return null;
  const left = insetSide(insets, 'left');
  const right = insetSide(insets, 'right');
  const top = insetSide(insets, 'top');
  const bottom = insetSide(insets, 'bottom');
  const w = box.w - left - right;
  const h = box.h - top - bottom;
  if (!(w > 0) || !(h > 0)) return null;
  return { x: box.x + left, y: box.y + top, w, h };
}

// The reference box a shape resolves against: an explicit `ctx.referenceBox`
// override wins, then the shape's geometry-box keyword, then the border box.
// `padding-box`/`content-box` derive from `ctx.referenceInsets`; `fill-box`
// and `stroke-box` have no computable geometry here and fail closed (null)
// instead of silently falling back to the border box.
function resolveReferenceBox(clipPath, borderBox, ctx) {
  if (ctx.referenceBox) {
    const explicit = normalizeBox(ctx.referenceBox);
    if (explicit !== null) return explicit;
  }
  const refBox = safeGet(clipPath, 'refBox');
  if (!refBox.ok) return null;
  const keyword = typeof refBox.value === 'string' ? refBox.value.trim().toLowerCase() : '';
  if (keyword === '' || keyword === 'border-box') return borderBox;
  if (keyword !== 'padding-box' && keyword !== 'content-box'
    && keyword !== 'fill-box' && keyword !== 'stroke-box') {
    return borderBox;
  }
  if (keyword === 'fill-box' || keyword === 'stroke-box') return null;
  const insets = ctx.referenceInsets && typeof ctx.referenceInsets === 'object'
    ? ctx.referenceInsets
    : null;
  if (insets === null) return null;
  const border = safeGet(insets, 'border');
  const padding = safeGet(insets, 'padding');
  if (!border.ok || !padding.ok) return null;
  if (keyword === 'padding-box') return insetBox(borderBox, border.value);
  const combined = {
    top: insetSide(border.value, 'top') + insetSide(padding.value, 'top'),
    right: insetSide(border.value, 'right') + insetSide(padding.value, 'right'),
    bottom: insetSide(border.value, 'bottom') + insetSide(padding.value, 'bottom'),
    left: insetSide(border.value, 'left') + insetSide(padding.value, 'left'),
  };
  return insetBox(borderBox, combined);
}

// --- var() substitution + inherit resolution (M1259) -----------------------
//
// Game declarations routinely carry custom properties inside clip-path
// (boxhead: `calc(100% - var(--cut))` and bare `var(--cut)` points, with
// `--cut` declared on the same element). The style resolver substitutes
// var() before parsing its own records, but this layer's string entry points
// (`parseBasicClipPath` / `resolveClipPathString`) and hand-built symbolic
// records can still carry raw var() references. `ctx.vars` supplies the map:
// a plain object `{ '--cut': '12px' }` or a `Map`. Substitution goes through
// air-style's `resolveVars` (fallbacks, nesting depth cap, cycle detection);
// anything it cannot resolve fails closed to null rather than guessing.

function readVarsMap(ctx) {
  if (!ctx || typeof ctx !== 'object') return null;
  const res = safeGet(ctx, 'vars');
  if (!res.ok || res.value === undefined || res.value === null) return null;
  return res.value;
}

function varsLookup(vars) {
  if (!vars || typeof vars !== 'object') return null;
  const isMap = typeof vars.get === 'function'
    && typeof vars.has === 'function'
    && Object.prototype.toString.call(vars) === '[object Map]';
  if (isMap) {
    return (name) => {
      try {
        return vars.has(name) ? vars.get(name) : undefined;
      } catch {
        return undefined;
      }
    };
  }
  // Plain object (or record-like): only string values count as definitions;
  // a non-string value is simply undefined, so a var() with a fallback still
  // resolves and one without fails closed.
  return (name) => {
    const got = safeGet(vars, name);
    return got.ok && typeof got.value === 'string' ? got.value : undefined;
  };
}

// Substitute var() references in `text` per `ctx.vars`. Returns the
// substituted text, or null when a var() cannot resolve. Text without var()
// passes through untouched even when no vars map is supplied.
function substituteClipVars(text, ctx) {
  if (typeof text !== 'string') return null;
  if (!/(?:^|[^A-Za-z0-9_-])var\s*\(/i.test(text)) return text;
  const lookup = varsLookup(readVarsMap(ctx));
  // No vars map: fallbacks still resolve (an absent property uses its
  // fallback), a var() without one fails closed via resolveVars -> null.
  try {
    return resolveVars(text, lookup || (() => undefined));
  } catch {
    return null;
  }
}

// Substitute var() references inside a calc()/clamp()/min()/max() expression
// carried by a symbolic length record. Returns null when unresolvable (the
// caller then fails the whole shape closed).
function substituteExpressionVars(expression, ctx) {
  if (typeof expression !== 'string') return null;
  return substituteClipVars(expression, ctx);
}

// `clip-path: inherit` arrives in three shapes depending on the producer:
// the declaration string `'inherit'` (assembly recovery path), a structured
// `{ type: 'inherit' }` record, or a keyword record. All three mean "copy
// the parent clip" — never `none`. Returns 'inherit' for those, else null.
function clipPathKeyword(clipPath) {
  if (typeof clipPath !== 'string') return null;
  const low = clipPath.trim().toLowerCase();
  return low === 'inherit' || low === 'none' ? low : null;
}

function isInheritClipPath(clipPath) {
  if (typeof clipPath === 'string') return clipPathKeyword(clipPath) === 'inherit';
  if (!clipPath || typeof clipPath !== 'object' || Array.isArray(clipPath)) return false;
  const type = safeGet(clipPath, 'type');
  if (!type.ok || typeof type.value !== 'string') return false;
  if (type.value.trim().toLowerCase() === 'inherit') return true;
  if (type.value.trim().toLowerCase() !== 'keyword') return false;
  const value = safeGet(clipPath, 'value');
  return value.ok && typeof value.value === 'string' && value.value.trim().toLowerCase() === 'inherit';
}

// Clone already-resolved px geometry for the inherit pass-through. The shape
// is validated by re-reading its finite coordinates (polygon points / inset
// rect+round / circle / ellipse center+radii); anything malformed, hostile
// (throwing getters), or oversized fails closed to null. The clone is a plain
// record with only the canonical fields, so no caller mutation leaks back.
function cloneResolvedClipShape(shape) {
  try {
    if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return null;
    const typeRes = safeGet(shape, 'type');
    if (!typeRes.ok || typeof typeRes.value !== 'string') return null;
    if (typeRes.value === 'polygon') {
      const pointsRes = safeGet(shape, 'points');
      if (!pointsRes.ok || !safeIsArray(pointsRes.value)) return null;
      const count = safeLength(pointsRes.value);
      if (count === null || count < 3 || count > MAX_RESOLVED_CLIP_POINTS) return null;
      const fillRes = safeGet(shape, 'fillRule');
      const fillRule = fillRes.ok && fillRes.value === 'evenodd' ? 'evenodd' : 'nonzero';
      const points = [];
      for (let i = 0; i < count; i += 1) {
        const entry = safeGet(pointsRes.value, i);
        if (!entry.ok) return null;
        const pt = readFinitePoint(entry.value);
        if (pt === null) return null;
        points.push(pt);
      }
      return { type: 'polygon', fillRule, points };
    }
    if (typeRes.value === 'inset') {
      const rectRes = safeGet(shape, 'rect');
      if (!rectRes.ok) return null;
      const rect = readResolvedRect(rectRes.value);
      if (rect === null || !Number.isFinite(rect.x) || !Number.isFinite(rect.y)
        || !Number.isFinite(rect.w) || !Number.isFinite(rect.h)) return null;
      let round = null;
      const roundRes = safeGet(shape, 'round');
      if (!roundRes.ok) return null;
      if (roundRes.value !== undefined && roundRes.value !== null) {
        const horizontal = readRoundQuad(roundRes.value, 'horizontal');
        if (horizontal === null) return null;
        const vertical = readRoundQuad(roundRes.value, 'vertical');
        round = { horizontal, vertical };
      }
      return { type: 'inset', rect, round };
    }
    if (typeRes.value === 'circle') {
      const centerRes = safeGet(shape, 'center');
      const radiusRes = safeGet(shape, 'radius');
      if (!centerRes.ok || !radiusRes.ok) return null;
      const center = readFinitePoint(centerRes.value);
      const radius = finiteNumber(radiusRes.value);
      if (center === null || radius === null || radius < 0) return null;
      return { type: 'circle', center, radius };
    }
    if (typeRes.value === 'ellipse') {
      const centerRes = safeGet(shape, 'center');
      const rxRes = safeGet(shape, 'radiusX');
      const ryRes = safeGet(shape, 'radiusY');
      if (!centerRes.ok || !rxRes.ok || !ryRes.ok) return null;
      const center = readFinitePoint(centerRes.value);
      const radiusX = finiteNumber(rxRes.value);
      const radiusY = finiteNumber(ryRes.value);
      if (center === null || radiusX === null || radiusY === null || radiusX < 0 || radiusY < 0) return null;
      return { type: 'ellipse', center, radiusX, radiusY };
    }
    return null;
  } catch {
    return null;
  }
}

// Resolve an inherit clip through parent metadata. `parentClipPath` (symbolic)
// re-resolves against the child's box (percentages/calc use the child's
// reference box, per CSS: the shape is copied, lengths resolve locally);
// chains (`{ type: 'inherit', parentClipPath }` or a ctx-level parent that is
// itself inherit) walk down with a visited-set cycle guard. A
// `parentResolvedClipPath` (concrete px) passes through cloned when no
// symbolic parent is present. Returns null when no metadata resolves.
function resolveInheritedClipPath(ctx, box, depth, seen) {
  const visited = seen || new Set();
  let current = ctx;
  let hops = 0;
  while (current && typeof current === 'object') {
    if (visited.has(current)) return null;
    visited.add(current);
    hops += 1;
    if (hops > 16) return null;
    const parentRes = safeGet(current, 'parentClipPath');
    if (!parentRes.ok) return null;
    const parent = parentRes.value;
    if (parent !== undefined && parent !== null) {
      if (isInheritClipPath(parent) && typeof parent === 'object') {
        // Chain: follow the parent record's own parentClipPath target. A
        // bare inherit record with no target falls through to the
        // resolved-geometry metadata on this ctx, else fails closed.
        if (visited.has(parent)) return null;
        const inner = safeGet(parent, 'parentClipPath');
        if (!inner.ok) return null;
        if (inner.value !== undefined && inner.value !== null) {
          visited.add(parent);
          current = { ...current, parentClipPath: inner.value };
          continue;
        }
      } else if (typeof parent === 'string') {
        // String parent: 'none' or unparseable -> no clip; a shape string
        // parses (with var substitution) and resolves on the child box.
        if (clipPathKeyword(parent) === 'none') return null;
        const parsedParent = parseBasicClipPath(parent, current);
        if (parsedParent === null) return null;
        return resolveClipPathForBox(parsedParent, box, current);
      } else if (typeof parent === 'object' && !Array.isArray(parent)) {
        return resolveClipPathForBox(parent, box, current);
      } else {
        return null;
      }
    }
    const resolvedParent = safeGet(current, 'parentResolvedClipPath');
    if (!resolvedParent.ok) return null;
    if (resolvedParent.value !== undefined && resolvedParent.value !== null) {
      return cloneResolvedClipShape(resolvedParent.value);
    }
    return null;
  }
  return null;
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
  // A var() inside the expression (hand-built record, unresolved at parse
  // time) substitutes through ctx.vars here; unresolvable fails closed.
  let expressionText = null;
  if (unit.value === 'calc') {
    const expression = safeGet(length, 'expression');
    if (!expression.ok || typeof expression.value !== 'string') return null;
    expressionText = substituteExpressionVars(expression.value, ctx);
    if (expressionText === null) return null;
  }
  const expression = expressionText === null ? null : { ok: true, value: expressionText };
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
  // Magnitude ceiling: finite-but-astronomical lengths (1e308%) resolve to a
  // finite double here but overflow once the box origin or a corner distance
  // is added downstream. Reject beyond a generous page-space bound so every
  // consumer sees only usable geometry.
  if (Math.abs(resolved) > 1e15) return null;
  return resolved;
}

function resolvePositionAxis(value, axis, box, ctx) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const safeType = safeGet(value, 'type');
  if (!safeType.ok) return null;
  const base = axis === 'x' ? box.w : box.h;
  const origin = axis === 'x' ? box.x : box.y;
  if (safeType.value === 'offset') {
    // 3/4-value position form (`at right 10px bottom 20%`): the offset is
    // measured inward from the named edge on its own axis.
    const kwName = safeGet(value, 'keyword');
    const off = safeGet(value, 'offset');
    if (!kwName.ok || !off.ok || typeof kwName.value !== 'string') return null;
    const low = kwName.value.trim().toLowerCase();
    const offPx = resolveClipLengthPx(off.value, base, ctx);
    if (offPx === null) return null;
    if (axis === 'x') {
      if (low === 'left') return origin + offPx;
      if (low === 'right') return origin + base - offPx;
      return null;
    }
    if (low === 'top') return origin + offPx;
    if (low === 'bottom') return origin + base - offPx;
    return null;
  }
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

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function resolveRadiusKeyword(keyword, shape, center, box) {
  const dxLeft = center.x - box.x;
  const dxRight = box.x + box.w - center.x;
  const dyTop = center.y - box.y;
  const dyBottom = box.y + box.h - center.y;
  // A center outside the reference box has no closest side; the caller
  // clamps farthest-side/corner results like the style oracle.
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
    if (keyword === 'closest-side') return closestSide < 0 ? null : finiteOrNull(closestSide);
    if (keyword === 'farthest-side') return finiteOrNull(Math.max(0, farthestSide));
    if (keyword === 'closest-corner') return finiteOrNull(Math.min(...corners));
    if (keyword === 'farthest-corner') return finiteOrNull(Math.max(...corners));
    return null;
  }
  // Ellipse radii resolve per axis.
  return null;
}

function resolveEllipseKeywordRadius(keyword, axis, center, box) {
  const distances = axis === 'x'
    ? [center.x - box.x, box.x + box.w - center.x]
    : [center.y - box.y, box.y + box.h - center.y];
  if (keyword === 'closest-side') {
    const closest = Math.min(...distances);
    return closest < 0 ? null : finiteOrNull(closest);
  }
  if (keyword === 'farthest-side') return finiteOrNull(Math.max(0, Math.max(...distances)));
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
    // Rank corners by squared distance computed on scaled components so
    // huge boxes (1e200) do not square-overflow to Infinity for every
    // corner and freeze the choice at the first corner. Ties keep the
    // extreme corner (strict comparison would keep the first): with a
    // dominant axis the scaled minor component squares away, so an exact
    // tie means the corners are equidistant at this scale and the
    // extreme (largest per-axis component) is the CSS farthest corner.
    const scale = Math.max(
      Math.abs(center.x - box.x),
      Math.abs(box.x + box.w - center.x),
      Math.abs(center.y - box.y),
      Math.abs(box.y + box.h - center.y),
      1,
    );
    const rank = (corner) => {
      const dx = (center.x - corner[0]) / scale;
      const dy = (center.y - corner[1]) / scale;
      return dx * dx + dy * dy;
    };
    let chosen = corners[0];
    let best = rank(chosen);
    for (let i = 1; i < corners.length; i += 1) {
      const distance = rank(corners[i]);
      const better = keyword === 'closest-corner' ? distance < best : distance > best;
      const tied = distance === best;
      // Lexicographic extremeness on unscaled components: when the dominant
      // axis swamps the ranking scale, `(1e200, 40)` and `(1e200, 0)` tie on
      // rank and on their (absorbing) magnitude sum, but the corner with the
      // larger minor-axis component is still the true farthest corner.
      const moreExtreme = Math.abs(center.x - corners[i][0]) > Math.abs(center.x - chosen[0])
        || (Math.abs(center.x - corners[i][0]) === Math.abs(center.x - chosen[0])
          && Math.abs(center.y - corners[i][1]) > Math.abs(center.y - chosen[1]));
      if (better || (tied && keyword !== 'closest-corner' && moreExtreme)) {
        best = distance;
        chosen = corners[i];
      }
    }
    const component = axis === 'x'
      ? Math.abs(center.x - chosen[0])
      : Math.abs(center.y - chosen[1]);
    return finiteOrNull(component * Math.SQRT2);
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
  else {
    // CSS diagonal formula without overflow: hypot(w,h)/sqrt(2) stays
    // finite for boxes whose squared sides would overflow to Infinity.
    base = Math.hypot(box.w, box.h) / Math.SQRT2;
    if (!Number.isFinite(base)) return null;
  }
  const px = resolveClipLengthPx(radius, base, ctx);
  if (px === null) return null;
  // Clamp contract (M775): a calc() radius evaluating negative yields the
  // empty shape (radius 0), matching air-style resolveClipPath, instead of
  // failing the whole clip closed to null.
  return Math.max(0, px);
}

function resolvePolygon(clipPath, box, ctx) {
  const points = safeGet(clipPath, 'points');
  if (!points.ok || !safeIsArray(points.value)) return null;
  const count = safeLength(points.value);
  if (count === null || count < 3 || count > MAX_RESOLVED_CLIP_POINTS) return null;
  const fillRuleRaw = safeGet(clipPath, 'fillRule');
  const fillRule = fillRuleRaw.ok && (fillRuleRaw.value === 'evenodd' || fillRuleRaw.value === 'nonzero')
    ? fillRuleRaw.value
    : 'nonzero';
  const resolved = [];
  for (let i = 0; i < count; i += 1) {
    const pointRes = safeGet(points.value, i);
    if (!pointRes.ok) return null;
    const point = pointRes.value;
    if (!point || typeof point !== 'object') return null;
    const xValue = safeGet(point, 'x');
    const yValue = safeGet(point, 'y');
    if (!xValue.ok || !yValue.ok) return null;
    const px = resolveClipLengthPx(xValue.value, box.w, ctx);
    const py = resolveClipLengthPx(yValue.value, box.h, ctx);
    if (px === null || py === null) return null;
    const ax = box.x + px;
    const ay = box.y + py;
    if (!Number.isFinite(ax) || !Number.isFinite(ay)) return null;
    resolved.push({ x: ax, y: ay });
  }
  return { type: 'polygon', fillRule, points: resolved };
}

function resolveFixedFour(list, axisBase, ctx) {
  if (!safeIsArray(list) || safeLength(list) !== 4) return null;
  const out = [];
  for (let i = 0; i < 4; i += 1) {
    const entry = safeGet(list, i);
    if (!entry.ok) return null;
    const px = resolveClipLengthPx(entry.value, axisBase, ctx);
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
  const kindRes = safeGet(clipPath, 'type');
  if (kindRes.ok && kindRes.value === 'xywh') {
    // xywh w/h are non-negative by construction; a calc() spelling can still
    // resolve negative (literal negatives already fail at parse). Mirror the
    // literal spelling: fail closed instead of emitting a negative-size rect.
    const expectedW = box.w - offsets.left - offsets.right;
    const expectedH = box.h - offsets.top - offsets.bottom;
    if (!(expectedW >= 0) || !(expectedH >= 0)) return null;
  }
  if (kindRes.ok && kindRes.value === 'rect') {
    // rect() right/bottom are distances from the box's left/top edges, so a
    // right edge before the left edge (or bottom before top) clamps to zero
    // extent instead of passing negative size downstream (CSS Shapes rect():
    // right computed value is max(right, left), bottom is max(bottom, top)).
    if (offsets.right > box.w - offsets.left) offsets.right = box.w - offsets.left;
    if (offsets.bottom > box.h - offsets.top) offsets.bottom = box.h - offsets.top;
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
    } else {
      // Single radius list (no `/` pair): percentages resolve per axis
      // (horizontal against width, vertical against height), matching the
      // air-style resolveClipPath oracle (`inset(0 round 10%)` on 200x100 ->
      // horizontal 20, vertical 10). Keep `vertical: null` only when the
      // height-axis re-resolution is indistinguishable from horizontal:
      // square reference box, length-only radii (no %/calc expression), or
      // all-zero radii. Downstream render/batch code already treats
      // `vertical: null` as "reuse horizontal", so the legacy shape stays.
      const heightResolved = resolveFixedFour(horizontalRaw.value, box.h, ctx);
      if (heightResolved === null) return null;
      const axesDiffer = horizontal.some((v, i) => v !== heightResolved[i]);
      if (axesDiffer) vertical = heightResolved;
    }
    round = { horizontal, vertical };
  }
  const rect = {
    x: box.x + offsets.left,
    y: box.y + offsets.top,
    w: box.w - offsets.left - offsets.right,
    h: box.h - offsets.top - offsets.bottom,
  };
  if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y)
    || !Number.isFinite(rect.w) || !Number.isFinite(rect.h)) return null;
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

function finiteCenter(center) {
  if (center === null) return null;
  return Number.isFinite(center.x) && Number.isFinite(center.y) ? center : null;
}

function resolveCircle(clipPath, box, ctx) {
  const position = safeGet(clipPath, 'position');
  if (!position.ok) return null;
  const center = finiteCenter(resolveCenter(position.value, box, ctx));
  if (center === null) return null;
  const radiusRaw = safeGet(clipPath, 'radius');
  if (!radiusRaw.ok) return null;
  const radius = radiusRaw.value === undefined || radiusRaw.value === null
    ? resolveRadiusKeyword('closest-side', 'circle', center, box)
    : resolveRadius(radiusRaw.value, 'circle', box, ctx, center);
  if (radius === null || radius < 0 || !Number.isFinite(radius)) return null;
  return { type: 'circle', center, radius };
}

function resolveEllipse(clipPath, box, ctx) {
  const position = safeGet(clipPath, 'position');
  if (!position.ok) return null;
  const center = finiteCenter(resolveCenter(position.value, box, ctx));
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
  if (radiusX === null || radiusY === null || radiusX < 0 || radiusY < 0
    || !Number.isFinite(radiusX) || !Number.isFinite(radiusY)) return null;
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
    // `clip-path: inherit` (string form or inherit/keyword record) copies
    // the parent clip: resolve through ctx parent metadata against this
    // element's own box instead of collapsing to null (`none`).
    const keyword = typeof clipPath === 'string' ? clipPathKeyword(clipPath) : null;
    if (keyword === 'none') return null;
    if (keyword === 'inherit' || isInheritClipPath(clipPath)) {
      const normalizedForInherit = normalizeBox(box);
      if (normalizedForInherit === null) return null;
      const inheritCtx = ctx && typeof ctx === 'object' ? ctx : {};
      const inherited = resolveInheritedClipPath(inheritCtx, normalizedForInherit, 0, new Set());
      if (inherited !== null) {
        try { inheritCtx.refBoxUsed = normalizedForInherit; } catch { /* probe stays empty */ }
      }
      return inherited;
    }
    if (!clipPath || typeof clipPath !== 'object' || Array.isArray(clipPath)) return null;
    const normalizedBox = normalizeBox(box);
    if (normalizedBox === null) return null;
    const context = ctx && typeof ctx === 'object' ? ctx : {};
    const fontSize = finiteNumber(safeGet(context, 'fontSize').value) ?? 16;
    const rootFontSize = finiteNumber(safeGet(context, 'rootFontSize').value) ?? 16;
    const viewportRaw = safeGet(context, 'viewport');
    const viewportObj = viewportRaw.ok && viewportRaw.value && typeof viewportRaw.value === 'object'
      ? viewportRaw.value
      : {};
    const viewport = {
      width: finiteNumber(safeGet(viewportObj, 'width').value) ?? 0,
      height: finiteNumber(safeGet(viewportObj, 'height').value) ?? 0,
    };
    const refBoxRaw = safeGet(context, 'referenceBox');
    const insetsRaw = safeGet(context, 'referenceInsets');
    const resolvedCtx = {
      fontSize,
      rootFontSize,
      viewport,
      referenceBox: refBoxRaw.ok ? refBoxRaw.value : undefined,
      referenceInsets: insetsRaw.ok ? insetsRaw.value : undefined,
      // Copied through (not evaluated here) so nested resolve calls made by
      // the inherit/var helpers see the same caller context.
      vars: safeGet(context, 'vars').ok ? safeGet(context, 'vars').value : undefined,
      parentClipPath: safeGet(context, 'parentClipPath').ok
        ? safeGet(context, 'parentClipPath').value : undefined,
      parentResolvedClipPath: safeGet(context, 'parentResolvedClipPath').ok
        ? safeGet(context, 'parentResolvedClipPath').value : undefined,
      refBoxUsed: null,
    };
    const type = safeGet(clipPath, 'type');
    if (!type.ok || typeof type.value !== 'string') return null;
    const refBox = resolveReferenceBox(clipPath, normalizedBox, resolvedCtx);
    if (refBox === null) return null;
    resolvedCtx.refBoxUsed = refBox;
    let resolved = null;
    if (type.value === 'polygon') resolved = resolvePolygon(clipPath, refBox, resolvedCtx);
    else if (type.value === 'inset' || type.value === 'rect' || type.value === 'xywh') {
      resolved = resolveInset(clipPath, refBox, resolvedCtx);
    } else if (type.value === 'circle') resolved = resolveCircle(clipPath, refBox, resolvedCtx);
    else if (type.value === 'ellipse') resolved = resolveEllipse(clipPath, refBox, resolvedCtx);
    else return null;
    if (resolved !== null) {
      resolvedCtx.refBoxUsed = refBox;
      // Report the used reference box on the caller's ctx copy (probe pattern
      // in resolveClipPathWithRefBox); best-effort on hostile ctx objects.
      try { context.refBoxUsed = refBox; } catch { /* probe stays empty */ }
    }
    return resolved;
  } catch {
    return null;
  }
}

// Resolve plus report the reference box actually used (for `clipBox`).
function resolveClipPathWithRefBox(clipPath, box, ctx) {
  let probe = {};
  try {
    probe = ctx && typeof ctx === 'object' ? { ...ctx } : {};
  } catch {
    probe = {};
  }
  const resolved = resolveClipPathForBox(clipPath, box, probe);
  let refBoxUsed = null;
  try { refBoxUsed = probe.refBoxUsed || null; } catch { refBoxUsed = null; }
  return { resolved, refBoxUsed };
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
  // Object records and the string form (`clipPath: 'inherit'`,
  // `clipPath: 'polygon(...)'`) all resolve; a missing/empty declaration
  // (null, '', number, boolean) leaves the record unchanged.
  if (!clipPath.ok) return extras;
  if (!clipPath.value || (typeof clipPath.value !== 'object' && typeof clipPath.value !== 'string')) {
    return extras;
  }
  if (typeof clipPath.value === 'string' && clipPath.value.trim() === '') return extras;
  const context = ctx && typeof ctx === 'object' ? ctx : {};
  const effectiveCtx = { ...context };
  if (effectiveCtx.referenceInsets === undefined) {
    const stamped = safeGet(extras, 'clipReferenceInsets');
    if (stamped.ok && stamped.value && typeof stamped.value === 'object') {
      effectiveCtx.referenceInsets = stamped.value;
    }
  }
  // Parent clip metadata may ride on the extras record itself as
  // non-enumerable stamps (mirroring clipReferenceInsets); ctx wins.
  for (const stampKey of ['parentClipPath', 'parentResolvedClipPath']) {
    if (effectiveCtx[stampKey] === undefined) {
      const stamped = safeGet(extras, stampKey);
      if (stamped.ok && stamped.value !== undefined && stamped.value !== null) {
        effectiveCtx[stampKey] = stamped.value;
      }
    }
  }
  const { resolved, refBoxUsed } = resolveClipPathWithRefBox(clipPath.value, box, effectiveCtx);
  if (resolved === null) return extras;
  const clipBox = refBoxUsed || normalizeBox(box);
  if (clipBox === null) return extras;
  try {
    return { ...extras, resolvedClipPath: resolved, clipBox };
  } catch {
    return extras;
  }
}

// ---------------------------------------------------------------------------
// Declaration parsing (rect/xywh + geometry-box prefixes)
// ---------------------------------------------------------------------------

function stampRefBox(record, refBox) {
  if (!record || typeof record !== 'object' || !refBox) return record;
  try {
    Object.defineProperty(record, 'refBox', {
      value: refBox,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch {
    // Frozen records keep the plain shape; resolution then uses border-box.
  }
  return record;
}

function parseClipLengthToken(text, nonNegative) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const len = parseLength(trimmed);
  if (!len || len.unit === 'auto' || len.unit === 'none') return null;
  if (len.unit === 'calc') {
    if (nonNegative) {
      const expected = evaluateCalc(len.expression, {
        parentFontSize: 16, rootFontSize: 16, viewport: { width: 0, height: 0 }, percentBase: 0,
      });
      if (expected === null) return null;
    }
    return { type: 'length', value: 0, unit: 'calc', expression: len.expression };
  }
  if (!Number.isFinite(len.value)) return null;
  if (nonNegative && len.value < 0) return null;
  return { type: 'length', value: len.value, unit: len.unit };
}

function expandFour(values) {
  if (values.length === 1) return [values[0], values[0], values[0], values[0]];
  if (values.length === 2) return [values[0], values[1], values[0], values[1]];
  if (values.length === 3) return [values[0], values[1], values[2], values[1]];
  return [values[0], values[1], values[2], values[3]];
}

function splitRoundTail(tokens) {
  const lower = tokens.map((t) => t.toLowerCase());
  const roundIdx = lower.indexOf('round');
  if (roundIdx === -1) return { head: tokens, round: null, ok: true };
  if (lower.indexOf('round', roundIdx + 1) !== -1) return { head: tokens, round: null, ok: false };
  const roundText = tokens.slice(roundIdx + 1).join(' ');
  if (!roundText) return { head: tokens, round: null, ok: false };
  const groups = splitTopLevel(roundText, '/').map((g) => g.trim());
  if (groups.length < 1 || groups.length > 2 || groups.some((g) => !g)) {
    return { head: tokens, round: null, ok: false };
  }
  const expandRadii = (group) => {
    const toks = splitValueTokens(group);
    if (toks.length < 1 || toks.length > 4) return null;
    const vals = toks.map((t) => parseClipLengthToken(t, true));
    if (vals.some((v) => !v)) return null;
    return expandFour(vals);
  };
  const horizontal = expandRadii(groups[0]);
  if (!horizontal) return { head: tokens, round: null, ok: false };
  let vertical = null;
  if (groups.length === 2) {
    vertical = expandRadii(groups[1]);
    if (!vertical) return { head: tokens, round: null, ok: false };
  }
  return { head: tokens.slice(0, roundIdx), round: { horizontal, vertical }, ok: true };
}

// Normalized calc term for a parsed length record, with an explicit unit so
// synthesized expressions never embed a bare unitless token (`calc(100% -
// (0) - ...)` is rejected by evaluateCalc). `calc(...)` records unwrap their
// outer wrapper so they nest inside the synthesized expression.
function lengthToCalcTerm(length) {
  if (!length || typeof length !== 'object') return null;
  if (length.unit === 'calc') {
    const expr = typeof length.expression === 'string' ? length.expression.trim() : '';
    if (!expr) return null;
    const fn = parseFunctionToken(expr);
    if (fn && fn.name === 'calc') return `(${fn.inner})`;
    return `(${expr})`;
  }
  const value = Number(length.value);
  if (!Number.isFinite(value) || typeof length.unit !== 'string' || !length.unit) return null;
  return `(${Object.is(value, -0) ? 0 : value}${length.unit})`;
}

function edgeLengthCalc(...parts) {
  const terms = parts.filter((part) => part !== null && part !== undefined);
  const text = terms.map((part) => lengthToCalcTerm(part));
  if (text.some((part) => part === null)) return null;
  return { type: 'length', value: 0, unit: 'calc', expression: `calc(100% - ${text.join(' - ')})` };
}

// rect() edge token: `auto` means the reference edge itself (0 for top/left,
// 100% for right/bottom); anything else is a normal length.
function parseRectEdgeToken(text, isFarEdge) {
  if (typeof text !== 'string') return null;
  if (text.trim().toLowerCase() === 'auto') {
    return isFarEdge
      ? { type: 'length', value: 100, unit: '%' }
      : { type: 'length', value: 0, unit: 'px' };
  }
  return parseClipLengthToken(text, false);
}

function parseRectLike(name, inner) {
  if (typeof inner !== 'string' || !inner.trim()) return null;
  const slashParts = splitTopLevel(inner, '/').map((p) => p.trim());
  const hasRoundSlash = slashParts.length === 2;
  let tokens;
  let round = null;
  if (hasRoundSlash) {
    // `rect(... round a / b)`: the slash separates radius groups, so tokenize
    // the head (before `round`) and the radius list (after it) separately.
    const before = slashParts[0];
    const after = slashParts[1];
    const beforeTokens = splitValueTokens(before);
    const lowerBefore = beforeTokens.map((t) => t.toLowerCase());
    const roundIdx = lowerBefore.indexOf('round');
    if (roundIdx === -1) return null;
    tokens = beforeTokens.slice(0, roundIdx);
    const horiz = splitValueTokens(beforeTokens.slice(roundIdx + 1).join(' '));
    const vert = splitValueTokens(after);
    const expandRadii = (toks) => {
      if (toks.length < 1 || toks.length > 4) return null;
      const vals = toks.map((t) => parseClipLengthToken(t, true));
      if (vals.some((v) => !v)) return null;
      return expandFour(vals);
    };
    const horizontal = expandRadii(horiz);
    const vertical = expandRadii(vert);
    if (!horizontal || !vertical) return null;
    round = { horizontal, vertical };
  } else {
    if (slashParts.length !== 1) return null;
    const split = splitRoundTail(splitValueTokens(slashParts[0]));
    if (!split.ok) return null;
    tokens = split.head;
    round = split.round;
  }
  if (name === 'rect') {
    if (tokens.length !== 4) return null;
    const top = parseRectEdgeToken(tokens[0], false);
    const rightDist = parseRectEdgeToken(tokens[1], true);
    const bottomDist = parseRectEdgeToken(tokens[2], true);
    const left = parseRectEdgeToken(tokens[3], false);
    if (!top || !rightDist || !bottomDist || !left) return null;
    // Canonical inset offsets: right/bottom edges are distances from the
    // reference box's left/top edges, so the inset-side offsets are
    // `100% - distance` (built from normalized terms — see lengthToCalcTerm).
    const right = edgeLengthCalc(rightDist, null);
    const bottom = edgeLengthCalc(bottomDist, null);
    if (right === null || bottom === null) return null;
    return { type: 'rect', top, right, bottom, left, round };
  }
  // xywh(x y w h): x/y may be negative; w/h must be non-negative literals.
  if (tokens.length !== 4) return null;
  const x = parseClipLengthToken(tokens[0], false);
  const y = parseClipLengthToken(tokens[1], false);
  const wLen = parseClipLengthToken(tokens[2], true);
  const hLen = parseClipLengthToken(tokens[3], true);
  if (!x || !y || !wLen || !hLen) return null;
  // Canonical inset form: offsets from the reference edges, built from the
  // normalized records (unitless-zero / calc width tokens stay valid).
  const right = edgeLengthCalc(x, wLen);
  const bottom = edgeLengthCalc(y, hLen);
  if (right === null || bottom === null) return null;
  return {
    type: 'xywh', x, y, w: wLen, h: hLen,
    top: y, left: x, right, bottom,
    round,
  };
}

function parseFunctionToken(text) {
  const open = text.indexOf('(');
  if (open <= 0 || text[text.length - 1] !== ')') return null;
  const name = text.slice(0, open).trim();
  if (!/^[a-zA-Z][a-zA-Z0-9-]*$/.test(name)) return null;
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return null;
      if (depth === 0 && i !== text.length - 1) return null;
    }
  }
  if (depth !== 0 || quote !== null) return null;
  return { name: name.toLowerCase(), inner: text.slice(open + 1, -1) };
}

/**
 * Parse a `clip-path` declaration into a symbolic record, covering the full
 * basic-shape surface: classic `polygon()/inset()/circle()/ellipse()` (via
 * air-style's parser), `rect()`/`xywh()` (canonicalized to inset offsets),
 * and an optional geometry-box prefix (`border-box`/`padding-box`/
 * `content-box`/`fill-box`/`stroke-box`, stamped non-enumerably as
 * `refBox`). Returns `null` for `none`, `url(...)`, `path(...)` and any
 * malformed declaration. Never throws.
 *
 * `var()` references substitute through `ctx.vars` before parsing (see the
 * module header): with no vars context a var()-bearing declaration stays
 * unparseable, exactly as before.
 *
 * @param {*} text declaration string
 * @param {object} [ctx] `{ vars }` custom-property map for var() substitution
 * @returns {object|null} symbolic record for `resolveClipPathForBox`
 */
export function parseBasicClipPath(text, ctx = {}) {
  try {
    if (typeof text !== 'string') return null;
    const substituted = substituteClipVars(text, ctx && typeof ctx === 'object' ? ctx : {});
    if (substituted === null) return null;
    let rest = substituted.trim();
    if (!rest) return null;
    let refBox = null;
    const tokens = splitValueTokens(rest);
    if (tokens.length >= 2 && GEOMETRY_BOX_SET.has(tokens[0].toLowerCase())) {
      refBox = tokens[0].toLowerCase();
      rest = tokens.slice(1).join(' ');
      if (!rest) return null;
    }
    const low = rest.trim().toLowerCase();
    if (low === 'none') return null;
    const fn = parseFunctionToken(rest.trim());
    if (!fn) return null;
    if (fn.name === 'rect' || fn.name === 'xywh') {
      const record = parseRectLike(fn.name, fn.inner);
      return record ? stampRefBox(record, refBox) : null;
    }
    if (fn.name === 'url' || fn.name === 'path') return null;
    const classic = parseStyleClipPath(rest);
    if (classic === null) return null;
    return stampRefBox(classic, refBox);
  } catch {
    return null;
  }
}

/**
 * Parse and resolve a `clip-path` declaration string in one call:
 * `parseBasicClipPath(text)` against `box`. Returns the resolved shape or
 * `null` (none/url()/malformed/unresolvable). Never throws.
 *
 * @param {*} text declaration string
 * @param {*} box laid-out border box
 * @param {object} [ctx] `{ fontSize, rootFontSize, viewport, referenceBox, referenceInsets }`
 * @returns {object|null}
 */
export function resolveClipPathString(text, box, ctx = {}) {
  try {
    // `inherit` has no shape of its own: resolve through parent metadata.
    if (typeof text === 'string' && clipPathKeyword(text) === 'inherit') {
      return resolveClipPathForBox({ type: 'inherit' }, box, ctx);
    }
    const record = parseBasicClipPath(text, ctx);
    if (record === null) return null;
    return resolveClipPathForBox(record, box, ctx);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Resolved-shape bounds + containment (pure helpers)
// ---------------------------------------------------------------------------

function readFinitePoint(point) {
  if (!point || typeof point !== 'object') return null;
  const x = safeGet(point, 'x');
  const y = safeGet(point, 'y');
  if (!x.ok || !y.ok) return null;
  const fx = finiteNumber(x.value);
  const fy = finiteNumber(y.value);
  return fx === null || fy === null ? null : { x: fx, y: fy };
}

function readResolvedRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const read = (keys) => {
    for (const key of keys) {
      const res = safeGet(rect, key);
      if (!res.ok) return null;
      if (res.value !== undefined && res.value !== null) return finiteNumber(res.value);
    }
    return null;
  };
  const x = read(['x', 'left']);
  const y = read(['y', 'top']);
  const w = read(['w', 'width']);
  const h = read(['h', 'height']);
  if (x === null || y === null || w === null || h === null) return null;
  return { x, y, w, h };
}

function readRadiusQuad(values) {
  if (!safeIsArray(values) || safeLength(values) !== 4) return null;
  const out = [];
  for (let i = 0; i < 4; i += 1) {
    const res = safeGet(values, i);
    if (!res.ok) return null;
    const n = finiteNumber(res.value);
    if (n === null) return null;
    out.push(Math.max(0, n));
  }
  return out;
}

function readRoundQuad(round, field) {
  if (!round || typeof round !== 'object') return null;
  const res = safeGet(round, field);
  if (!res.ok) return null;
  return readRadiusQuad(res.value);
}

// Exact bounding rect of a resolved clip shape, or null when the shape is
// empty/invalid. Rect-like shapes (inset) return their rect; polygons the
// vertex extremes; circles/ellipses the diameter box.
export function clipShapeBounds(shape) {
  try {
    if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return null;
    const typeRes = safeGet(shape, 'type');
    if (!typeRes.ok || typeof typeRes.value !== 'string') return null;
    if (typeRes.value === 'polygon') {
      const pointsRes = safeGet(shape, 'points');
      if (!pointsRes.ok || !safeIsArray(pointsRes.value)) return null;
      const count = safeLength(pointsRes.value);
      if (count === null || count < 3 || count > MAX_RESOLVED_CLIP_POINTS) return null;
      let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
      for (let i = 0; i < count; i += 1) {
        const entry = safeGet(pointsRes.value, i);
        if (!entry.ok) return null;
        const pt = readFinitePoint(entry.value);
        if (pt === null) return null;
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
      const w = maxX - minX;
      const h = maxY - minY;
      if (!Number.isFinite(w) || !Number.isFinite(h) || !(w > 0) || !(h > 0)) return null;
      return { x: minX, y: minY, w, h };
    }
    if (typeRes.value === 'inset') {
      const rectRes = safeGet(shape, 'rect');
      if (!rectRes.ok) return null;
      const rect = readResolvedRect(rectRes.value);
      if (rect === null || !(rect.w > 0) || !(rect.h > 0)) return null;
      if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y)
        || !Number.isFinite(rect.w) || !Number.isFinite(rect.h)) return null;
      return rect;
    }
    if (typeRes.value === 'circle') {
      const centerRes = safeGet(shape, 'center');
      const radiusRes = safeGet(shape, 'radius');
      if (!centerRes.ok || !radiusRes.ok) return null;
      const center = readFinitePoint(centerRes.value);
      const radius = finiteNumber(radiusRes.value);
      if (center === null || radius === null || !(radius > 0)) return null;
      const bounds = { x: center.x - radius, y: center.y - radius, w: radius * 2, h: radius * 2 };
      if (!Number.isFinite(bounds.x) || !Number.isFinite(bounds.y)
        || !Number.isFinite(bounds.w) || !Number.isFinite(bounds.h)) return null;
      return bounds;
    }
    if (typeRes.value === 'ellipse') {
      const centerRes = safeGet(shape, 'center');
      const rxRes = safeGet(shape, 'radiusX');
      const ryRes = safeGet(shape, 'radiusY');
      if (!centerRes.ok || !rxRes.ok || !ryRes.ok) return null;
      const center = readFinitePoint(centerRes.value);
      const rx = finiteNumber(rxRes.value);
      const ry = finiteNumber(ryRes.value);
      if (center === null || rx === null || ry === null || !(rx > 0) || !(ry > 0)) return null;
      const bounds = { x: center.x - rx, y: center.y - ry, w: rx * 2, h: ry * 2 };
      if (!Number.isFinite(bounds.x) || !Number.isFinite(bounds.y)
        || !Number.isFinite(bounds.w) || !Number.isFinite(bounds.h)) return null;
      return bounds;
    }
    return null;
  } catch {
    return null;
  }
}

function pointOnSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (!Number.isFinite(len2)) return false;
  if (!(len2 > 0)) return px === ax && py === ay;
  const cross = (px - ax) * dy - (py - ay) * dx;
  const dot = (px - ax) * dx + (py - ay) * dy;
  if (!Number.isFinite(cross) || !Number.isFinite(dot)) return false;
  if (Math.abs(cross) > CONTAIN_RTOL * len2) return false;
  return dot >= 0 && dot <= len2;
}

function polygonContainsRaw(points, fillRule, px, py) {
  let inside = false;
  let winding = 0;
  const n = points.length;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = points[i].x;
    const yi = points[i].y;
    const xj = points[j].x;
    const yj = points[j].y;
    if (pointOnSegment(px, py, xj, yj, xi, yi)) return true;
    if (fillRule === 'evenodd') {
      if ((yj > py) !== (yi > py) && px < ((xi - xj) * (py - yj)) / (yi - yj) + xj) inside = !inside;
    } else {
      const cross = (px - xj) * (yi - yj) - (py - yj) * (xi - xj);
      if (!Number.isFinite(cross)) return false;
      if (yj <= py) {
        if (yi > py && cross > 0) winding += 1;
      } else if (yi <= py && cross < 0) {
        winding -= 1;
      }
    }
  }
  return fillRule === 'evenodd' ? inside : winding !== 0;
}

function polygonContains(points, fillRule, px, py) {
  // A point outside the vertex extremes is outside the polygon — compare on
  // RAW coordinates first (no products, no division): the below-base point
  // at the 1e200 scale is simply below minY, however tiny the gap is.
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const pt of points) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  if (px < minX || px > maxX || py < minY || py > maxY) return false;
  const normalized = normalizeContainment(points, px, py);
  if (normalized === null) return polygonContainsRaw(points, fillRule, px, py);
  return polygonContainsRaw(normalized.points, fillRule, normalized.px, normalized.py);
}

function insetContains(shape, px, py) {
  const rectRes = safeGet(shape, 'rect');
  if (!rectRes.ok) return false;
  const rect = readResolvedRect(rectRes.value);
  if (rect === null || !(rect.w > 0) || !(rect.h > 0)) return false;
  if (px < rect.x || px > rect.x + rect.w || py < rect.y || py > rect.y + rect.h) return false;
  const roundRes = safeGet(shape, 'round');
  if (!roundRes.ok || roundRes.value === undefined || roundRes.value === null) return true;
  let horizontal = readRoundQuad(roundRes.value, 'horizontal');
  let vertical = readRoundQuad(roundRes.value, 'vertical');
  if (horizontal === null && vertical === null) return true;
  if (horizontal === null) horizontal = vertical.slice();
  if (vertical === null) vertical = horizontal.slice();
  // Corner-overlap scale (mirrors resolution) so containment matches paint.
  let scale = 1;
  const checks = [
    [horizontal[0] + horizontal[1], rect.w],
    [horizontal[3] + horizontal[2], rect.w],
    [vertical[0] + vertical[3], rect.h],
    [vertical[1] + vertical[2], rect.h],
  ];
  for (const [sum, edge] of checks) {
    if (sum > edge && sum > 0) scale = Math.min(scale, edge / sum);
  }
  if (scale < 1) {
    horizontal = horizontal.map((v) => v * scale);
    vertical = vertical.map((v) => v * scale);
  }
  const corners = [
    { rx: horizontal[0], ry: vertical[0], cx: rect.x + horizontal[0], cy: rect.y + vertical[0], inX: px < rect.x + horizontal[0], inY: py < rect.y + vertical[0] },
    { rx: horizontal[1], ry: vertical[1], cx: rect.x + rect.w - horizontal[1], cy: rect.y + vertical[1], inX: px > rect.x + rect.w - horizontal[1], inY: py < rect.y + vertical[1] },
    { rx: horizontal[2], ry: vertical[2], cx: rect.x + rect.w - horizontal[2], cy: rect.y + rect.h - vertical[2], inX: px > rect.x + rect.w - horizontal[2], inY: py > rect.y + rect.h - vertical[2] },
    { rx: horizontal[3], ry: vertical[3], cx: rect.x + horizontal[3], cy: rect.y + rect.h - vertical[3], inX: px < rect.x + horizontal[3], inY: py > rect.y + rect.h - vertical[3] },
  ];
  for (const corner of corners) {
    if (!corner.inX || !corner.inY) continue;
    if (!(corner.rx > 0) || !(corner.ry > 0)) continue;
    const dx = (px - corner.cx) / corner.rx;
    const dy = (py - corner.cy) / corner.ry;
    if (dx * dx + dy * dy > 1) return false;
  }
  return true;
}

/**
 * Point-in-shape test for a resolved clip shape. Boundary points count as
 * inside. Invalid shapes or non-finite points return `false` (fail closed:
 * a point is never reported inside geometry that did not resolve). Never
 * throws.
 *
 * @param {*} shape resolved shape from `resolveClipPathForBox`
 * @param {*} x point x (absolute layout px)
 * @param {*} y point y (absolute layout px)
 * @returns {boolean}
 */
export function clipShapeContainsPoint(shape, x, y) {
  try {
    const px = finiteNumber(x);
    const py = finiteNumber(y);
    if (px === null || py === null) return false;
    if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return false;
    const typeRes = safeGet(shape, 'type');
    if (!typeRes.ok || typeof typeRes.value !== 'string') return false;
    if (typeRes.value === 'polygon') {
      const pointsRes = safeGet(shape, 'points');
      if (!pointsRes.ok || !safeIsArray(pointsRes.value)) return false;
      const count = safeLength(pointsRes.value);
      if (count === null || count < 3 || count > MAX_RESOLVED_CLIP_POINTS) return false;
      const points = [];
      for (let i = 0; i < count; i += 1) {
        const entry = safeGet(pointsRes.value, i);
        if (!entry.ok) return false;
        const pt = readFinitePoint(entry.value);
        if (pt === null) return false;
        points.push(pt);
      }
      const fillRes = safeGet(shape, 'fillRule');
      const fillRule = fillRes.ok && fillRes.value === 'evenodd' ? 'evenodd' : 'nonzero';
      return polygonContains(points, fillRule, px, py);
    }
    if (typeRes.value === 'inset') return insetContains(shape, px, py);
    if (typeRes.value === 'circle') {
      const centerRes = safeGet(shape, 'center');
      const radiusRes = safeGet(shape, 'radius');
      if (!centerRes.ok || !radiusRes.ok) return false;
      const center = readFinitePoint(centerRes.value);
      const radius = finiteNumber(radiusRes.value);
      if (center === null || radius === null || !(radius > 0)) return false;
      // hypot avoids dx*dx overflow (Infinity <= Infinity) for huge
      // hand-built shapes; a non-finite distance fails closed.
      const dist = Math.hypot(px - center.x, py - center.y);
      return Number.isFinite(dist) && dist <= radius;
    }
    if (typeRes.value === 'ellipse') {
      const centerRes = safeGet(shape, 'center');
      const rxRes = safeGet(shape, 'radiusX');
      const ryRes = safeGet(shape, 'radiusY');
      if (!centerRes.ok || !rxRes.ok || !ryRes.ok) return false;
      const center = readFinitePoint(centerRes.value);
      const rx = finiteNumber(rxRes.value);
      const ry = finiteNumber(ryRes.value);
      if (center === null || rx === null || ry === null || !(rx > 0) || !(ry > 0)) return false;
      // Scaled comparison: normalize ex/Ey into [-1, 1] without squaring
      // huge distances; hypot keeps the sum finite-checkable.
      const ex = (px - center.x) / rx;
      const ey = (py - center.y) / ry;
      if (!Number.isFinite(ex) || !Number.isFinite(ey)) return false;
      const norm = Math.hypot(ex, ey);
      return Number.isFinite(norm) && norm <= 1;
    }
    return false;
  } catch {
    return false;
  }
}
