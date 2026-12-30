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
 * M1453 convergence: `air-style/values.mjs` is the single owner of the
 * clip-path grammar (`parseClipPath`) and box resolution (`resolveClipPath`).
 * This module contains no tokenizer and no length/calc evaluator of its own:
 * it sanitizes legacy symbolic records into canonical records, delegates to
 * `resolveClipPath`, and maps the canonical result back to the assembly's
 * absolute-px legacy shapes/field names:
 *   - `%` resolves against the box width on the x axis and the box height on
 *     the y axis (CSS clip-path reference box = border box);
 *   - `em` resolves against the element font size, `rem` against the root
 *     font size, `vw`/`vh` against the viewport;
 *   - `calc()`/`clamp()`/`min()`/`max()` expressions evaluate through the
 *     canonical resolver with the same axis bases, so a mixed expression
 *     such as `calc(100% - 14px)` resolves per axis;
 *   - `circle()` with a percentage radius resolves against
 *     `sqrt(w^2 + h^2) / sqrt(2)` (CSS Shapes: percentages against that
 *     diagonal formula); `closest-side` / `farthest-side` /
 *     `closest-corner` / `farthest-corner` keywords resolve from the
 *     positioned center. Ellipse corner keywords are derived per axis here
 *     (rx = sqrt(2)*|dx|, ry = sqrt(2)*|dy|, so the ellipse passes through
 *     the chosen corner) instead of taking the canonical resolver's
 *     single hypot distance for both axes (CSS Shapes spec bug in values.mjs,
 *     filed as a finding; never silently regress to it).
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
 *     negative calc radii clamp to 0 per the M775 contract; a `closest-side`
 *     circle whose center lies outside the reference box fails closed to
 *     `null`).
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
 * `parseBasicClipPath(text)` is this layer's declaration parser for the
 * assembly boundary: classic shapes delegate verbatim to the canonical
 * `parseClipPath`, while `rect()` / `xywh()` are bridged through the
 * canonical `inset()` grammar (synthesized `calc(100% - ...)` offsets) so
 * token validation, round lists and non-negative constraints stay canonical;
 * geometry-box prefixes are stripped and stamped as non-enumerable `refBox`
 * so enumerating consumers (plan clones, contract validators) see exactly
 * the classic shape records. Assembly wiring uses it to recover declarations
 * the resolver's `getBoxExtras` drops (it returns null records for those
 * forms).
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
 * M400 GEOM-1 kernel adapter (render kernel Cargo feature `abi-v8`, default
 * off): the module also carries an adapter over the render kernel's `abi-v8`
 * clip-path resolution slice (`air_render_set_clip_refbox` /
 * `air_render_clip_refbox_stride_u32` + the `air_render_*` build session).
 * `configureClipPathKernel(source)` feature-detects the abi-v8 exports and
 * installs the kernel-backed resolver; `resolveClipPathForBox` then tries the
 * kernel first and falls back to the JS oracle body whenever the kernel
 * surface is unavailable, the record is outside the kernel's expressible
 * subset (inherit, calc the UST1 length row cannot carry, ellipse
 * corner-keyword radii whose per-axis contract differs from the kernel's
 * single-hypot oracle, ...), or the kernel returns a malformed / fail-closed
 * output (validated by `sanitizeKernelClipShape`). `clearClipPathKernel()`
 * restores the pure-JS path.
 *
 * M450: `src/air-assembly/assembly.mjs` calls `configureClipPathKernel` with
 * the validated unified core binding when the core exposes the abi-v8 clip
 * exports (dist-v5 / `CAP_RENDER_GEOM_CLIP`), so production clip resolution
 * routes through the kernel; cores without the abi-v8 surface keep the JS
 * oracle path, and the assembly clears the kernel it installed on dispose.
 * The module-level `activeClipPathKernel` remains the opt-in override for
 * callers that install an adapter directly.
 *
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

import {
  decomposeAffinePercentCalc,
  parseClipPath as parseStyleClipPath,
  resolveClipPath as resolveStyleClipPath,
  resolveVars,
  splitValueTokens,
} from '../air-style/values.mjs';
import { encodeUst1 } from '../air-contracts/ust1-codec.mjs';
import {
  SIDE_V2_AXIS_KIND,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_CLIP_RADIUS_KEYWORD,
  SIDE_V2_FILL_RULE,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_UNIT,
} from '../air-contracts/style-side-tables-core.mjs';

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
  // M62: numeric fast path — the overwhelmingly common caller shape is an
  // already-numeric length/coordinate. `typeof` is checked first so the
  // historical `Number(value)` coercion still sees every non-number input
  // exactly as before (numeric strings, booleans, null -> 0, objects with
  // valueOf, ...); only the `Number()` call itself is skipped for numbers,
  // which is the identity. NaN/Infinity still degrade to null.
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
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
  // M88: one trim/lowercase fold serves both verdicts (previously the
  // type string was folded twice per record probe).
  const typeKeyword = type.value.trim().toLowerCase();
  if (typeKeyword === 'inherit') return true;
  if (typeKeyword !== 'keyword') return false;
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

// ---------------------------------------------------------------------------
// Canonical bridge: symbolic record conversion + resolved geometry mapping
// ---------------------------------------------------------------------------
//
// `air-style/values.mjs` owns the clip-path grammar (`parseClipPath`) and the
// box resolution (`resolveClipPath`): ONE tokenizer and ONE resolver. This
// module only converts between the canonical records/results and the legacy
// assembly shapes:
//   - symbolic legacy records are sanitized into canonical records (length
//     records normalized to `{ type: 'length', ... }`, calc expressions with
//     var() substituted through `ctx.vars`, keywords lowercased, margin class
//     field names preserved so hostile getters fail closed);
//   - canonical resolved geometry is translated into absolute layout px and
//     legacy field names (`inset.rect`, `circle.center`, `ellipse.center`),
//     applying the assembly contract checks the canonical resolver does not
//     own (polygon vertex cap, magnitude ceiling, rect()/xywh() edge rules,
//     legacy `vertical: null` round shape, closest-side fail-closed outside
//     the reference box);
//   - ellipse `closest-corner`/`farthest-corner` radii are derived per axis
//     here (rx = sqrt(2)*|dx|, ry = sqrt(2)*|dy|) because the canonical
//     resolver currently returns a single hypot-based distance for both axes
//     (tracked CSS Shapes spec bug; do not copy it).

const LENGTH_LIMIT = 1e15;

function withinLengthLimit(value) {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= LENGTH_LIMIT;
}

function sanitizeLength(rawLength, ctx) {
  if (!rawLength || typeof rawLength !== 'object' || safeIsArray(rawLength)) return null;
  const typeRes = safeGet(rawLength, 'type');
  if (!typeRes.ok) return null;
  if (typeRes.value !== undefined && typeRes.value !== 'length') return null;
  const unitRes = safeGet(rawLength, 'unit');
  if (!unitRes.ok || typeof unitRes.value !== 'string') return null;
  const unit = unitRes.value;
  if (unit === 'calc') {
    const exprRes = safeGet(rawLength, 'expression');
    if (!exprRes.ok || typeof exprRes.value !== 'string') return null;
    const expression = substituteExpressionVars(exprRes.value, ctx);
    if (expression === null) return null;
    return { type: 'length', value: 0, unit: 'calc', expression };
  }
  const valueRes = safeGet(rawLength, 'value');
  if (!valueRes.ok) return null;
  const numeric = valueRes.value === undefined || valueRes.value === null ? 0 : finiteNumber(valueRes.value);
  if (numeric === null) return null;
  return { type: 'length', value: numeric, unit };
}

function sanitizeRadius(rawRadius, ctx) {
  if (!rawRadius || typeof rawRadius !== 'object' || safeIsArray(rawRadius)) return null;
  const typeRes = safeGet(rawRadius, 'type');
  if (!typeRes.ok) return null;
  if (typeRes.value === 'keyword') {
    const valRes = safeGet(rawRadius, 'value');
    if (!valRes.ok || typeof valRes.value !== 'string') return null;
    const low = valRes.value.trim().toLowerCase();
    if (low !== 'closest-side' && low !== 'farthest-side'
      && low !== 'closest-corner' && low !== 'farthest-corner') return null;
    return { type: 'keyword', value: low };
  }
  return sanitizeLength(rawRadius, ctx);
}

function centerPositionItem() {
  return { type: 'keyword', value: 'center' };
}

function positionItemKeyword(item) {
  if (!item || typeof item !== 'object' || safeIsArray(item)) return null;
  const typeRes = safeGet(item, 'type');
  if (!typeRes.ok || typeRes.value !== 'keyword') return null;
  const valRes = safeGet(item, 'value');
  if (!valRes.ok || typeof valRes.value !== 'string') return null;
  return valRes.value.trim().toLowerCase();
}

function sanitizePositionAxisItem(item, axis, ctx) {
  if (!item || typeof item !== 'object' || safeIsArray(item)) return null;
  const typeRes = safeGet(item, 'type');
  if (!typeRes.ok) return null;
  if (typeRes.value === 'offset') {
    const kwRes = safeGet(item, 'keyword');
    const offRes = safeGet(item, 'offset');
    if (!kwRes.ok || !offRes.ok || typeof kwRes.value !== 'string') return null;
    const low = kwRes.value.trim().toLowerCase();
    if (axis === 'x') {
      if (low !== 'left' && low !== 'right') return null;
    } else if (low !== 'top' && low !== 'bottom') {
      return null;
    }
    const offset = sanitizeLength(offRes.value, ctx);
    if (offset === null) return null;
    return { type: 'offset', keyword: low, offset };
  }
  if (typeRes.value === 'keyword') {
    const valRes = safeGet(item, 'value');
    if (!valRes.ok || typeof valRes.value !== 'string') return null;
    const low = valRes.value.trim().toLowerCase();
    if (axis === 'x') {
      if (low !== 'left' && low !== 'center' && low !== 'right') return null;
    } else if (low !== 'top' && low !== 'center' && low !== 'bottom') {
      return null;
    }
    return { type: 'keyword', value: low };
  }
  return sanitizeLength(item, ctx);
}

function sanitizePosition(rawPosition, ctx) {
  const pos = rawPosition && typeof rawPosition === 'object' && !safeIsArray(rawPosition)
    ? rawPosition
    : {};
  const xRes = safeGet(pos, 'x');
  const yRes = safeGet(pos, 'y');
  if (!xRes.ok || !yRes.ok) return null;
  let xRaw = xRes.value === undefined || xRes.value === null ? centerPositionItem() : xRes.value;
  let yRaw = yRes.value === undefined || yRes.value === null ? centerPositionItem() : yRes.value;
  // A lone top/bottom keyword in x names the y axis (legacy parser
  // normalization; canonical parseClipPosition already folds this).
  const xKeyword = positionItemKeyword(xRaw);
  if (xKeyword === 'top' || xKeyword === 'bottom') {
    yRaw = xRaw;
    xRaw = centerPositionItem();
  }
  const x = sanitizePositionAxisItem(xRaw, 'x', ctx);
  const y = sanitizePositionAxisItem(yRaw, 'y', ctx);
  if (x === null || y === null) return null;
  return { x, y };
}

function sanitizeRadiusList(list, ctx) {
  if (!safeIsArray(list) || safeLength(list) !== 4) return null;
  const out = [];
  for (let i = 0; i < 4; i += 1) {
    const entry = safeGet(list, i);
    if (!entry.ok) return null;
    const len = sanitizeLength(entry.value, ctx);
    if (len === null) return null;
    out.push(len);
  }
  return out;
}

// Returns null for an absent round, `undefined` for a malformed round (which
// fails the whole shape closed), or `{ horizontal, vertical }`.
function sanitizeRound(rawRound, ctx) {
  if (rawRound === undefined || rawRound === null) return null;
  if (typeof rawRound !== 'object' || safeIsArray(rawRound)) return undefined;
  const horizRes = safeGet(rawRound, 'horizontal');
  const vertRes = safeGet(rawRound, 'vertical');
  if (!horizRes.ok || !vertRes.ok) return undefined;
  const horizontal = sanitizeRadiusList(horizRes.value, ctx);
  if (horizontal === null) return undefined;
  let vertical = null;
  if (vertRes.value !== undefined && vertRes.value !== null) {
    vertical = sanitizeRadiusList(vertRes.value, ctx);
    if (vertical === null) return undefined;
  }
  return { horizontal, vertical };
}

// Convert a legacy symbolic record into a canonical air-style record.
// Returns `{ kind, canonical }` or null. Pure shape conversion: no tokenizing,
// no math evaluation, no resolution.
function prepareSymbolicShape(clipPath, ctx) {
  const typeRes = safeGet(clipPath, 'type');
  if (!typeRes.ok || typeof typeRes.value !== 'string') return null;
  const kind = typeRes.value;
  if (kind === 'polygon') {
    const pointsRes = safeGet(clipPath, 'points');
    if (!pointsRes.ok || !safeIsArray(pointsRes.value)) return null;
    const count = safeLength(pointsRes.value);
    if (count === null || count < 3 || count > MAX_RESOLVED_CLIP_POINTS) return null;
    const fillRes = safeGet(clipPath, 'fillRule');
    const fillRule = fillRes.ok && fillRes.value === 'evenodd' ? 'evenodd' : 'nonzero';
    const points = [];
    for (let i = 0; i < count; i += 1) {
      const entry = safeGet(pointsRes.value, i);
      if (!entry.ok) return null;
      const point = entry.value;
      if (!point || typeof point !== 'object' || safeIsArray(point)) return null;
      const xRes = safeGet(point, 'x');
      const yRes = safeGet(point, 'y');
      if (!xRes.ok || !yRes.ok) return null;
      const x = sanitizeLength(xRes.value, ctx);
      const y = sanitizeLength(yRes.value, ctx);
      if (x === null || y === null) return null;
      points.push({ x, y });
    }
    return { kind, canonical: { type: 'polygon', fillRule, points } };
  }
  if (kind === 'inset' || kind === 'rect' || kind === 'xywh') {
    const sides = {};
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const res = safeGet(clipPath, side);
      if (!res.ok) return null;
      const len = sanitizeLength(res.value, ctx);
      if (len === null) return null;
      sides[side] = len;
    }
    const roundRes = safeGet(clipPath, 'round');
    if (!roundRes.ok) return null;
    const round = sanitizeRound(roundRes.value, ctx);
    if (round === undefined) return null;
    return {
      kind,
      canonical: {
        type: 'inset',
        top: sides.top,
        right: sides.right,
        bottom: sides.bottom,
        left: sides.left,
        round,
      },
    };
  }
  if (kind === 'circle') {
    const radiusRes = safeGet(clipPath, 'radius');
    if (!radiusRes.ok) return null;
    const defaultRadius = { type: 'keyword', value: 'closest-side' };
    const rawRadius = radiusRes.value === undefined || radiusRes.value === null
      ? defaultRadius
      : radiusRes.value;
    const radius = sanitizeRadius(rawRadius, ctx);
    if (radius === null) return null;
    const posRes = safeGet(clipPath, 'position');
    if (!posRes.ok) return null;
    const position = sanitizePosition(posRes.value, ctx);
    if (position === null) return null;
    return { kind, canonical: { type: 'circle', radius, position } };
  }
  if (kind === 'ellipse') {
    const rxRes = safeGet(clipPath, 'radiusX');
    const ryRes = safeGet(clipPath, 'radiusY');
    if (!rxRes.ok || !ryRes.ok) return null;
    const rxRaw = rxRes.value === undefined || rxRes.value === null
      ? { type: 'keyword', value: 'closest-side' }
      : rxRes.value;
    const ryRaw = ryRes.value === undefined || ryRes.value === null
      ? { type: 'keyword', value: 'closest-side' }
      : ryRes.value;
    const radiusX = sanitizeRadius(rxRaw, ctx);
    const radiusY = sanitizeRadius(ryRaw, ctx);
    if (radiusX === null || radiusY === null) return null;
    const posRes = safeGet(clipPath, 'position');
    if (!posRes.ok) return null;
    const position = sanitizePosition(posRes.value, ctx);
    if (position === null) return null;
    return { kind, canonical: { type: 'ellipse', radiusX, radiusY, position } };
  }
  return null;
}

function positionItemWithinLimit(item, value, base) {
  if (!item || typeof item !== 'object') return false;
  if (item.type === 'length') return withinLengthLimit(value);
  if (item.type === 'offset') {
    const offset = item.keyword === 'left' || item.keyword === 'top' ? value : base - value;
    return withinLengthLimit(offset);
  }
  return true;
}

function circleKeywordRadius(keyword, cx, cy, width, height) {
  const dxLeft = cx;
  const dxRight = width - cx;
  const dyTop = cy;
  const dyBottom = height - cy;
  if (keyword === 'closest-side') {
    const closest = Math.min(dxLeft, dxRight, dyTop, dyBottom);
    return closest < 0 ? null : closest;
  }
  if (keyword === 'farthest-side') {
    return Math.max(0, Math.max(dxLeft, dxRight, dyTop, dyBottom));
  }
  const corners = [[0, 0], [width, 0], [0, height], [width, height]];
  let best = keyword === 'closest-corner' ? Infinity : -Infinity;
  for (const corner of corners) {
    const distance = Math.hypot(cx - corner[0], cy - corner[1]);
    if (!Number.isFinite(distance)) return null;
    if (keyword === 'closest-corner' ? distance < best : distance > best) best = distance;
  }
  return Number.isFinite(best) ? best : null;
}

// CSS Shapes ellipse corner keywords: the ellipse passes through the chosen
// corner with rx = sqrt(2)*|dx| and ry = sqrt(2)*|dy| (per-axis components of
// the centre-to-corner vector). Corner ranking is computed on scaled
// components so huge boxes (1e200) never square-overflow; ties keep the
// extreme corner (largest per-axis component) for farthest-corner.
function ellipseCornerRadii(keyword, cx, cy, width, height) {
  const corners = [[0, 0], [width, 0], [0, height], [width, height]];
  const scale = Math.max(
    Math.abs(cx),
    Math.abs(width - cx),
    Math.abs(cy),
    Math.abs(height - cy),
    1,
  );
  const rank = (corner) => {
    const dx = (cx - corner[0]) / scale;
    const dy = (cy - corner[1]) / scale;
    return dx * dx + dy * dy;
  };
  let chosen = corners[0];
  let best = rank(chosen);
  for (let i = 1; i < corners.length; i += 1) {
    const distance = rank(corners[i]);
    const better = keyword === 'closest-corner' ? distance < best : distance > best;
    const tied = distance === best;
    const moreExtreme = Math.abs(cx - corners[i][0]) > Math.abs(cx - chosen[0])
      || (Math.abs(cx - corners[i][0]) === Math.abs(cx - chosen[0])
        && Math.abs(cy - corners[i][1]) > Math.abs(cy - chosen[1]));
    if (better || (tied && keyword !== 'closest-corner' && moreExtreme)) {
      best = distance;
      chosen = corners[i];
    }
  }
  const rx = Math.abs(cx - chosen[0]) * Math.SQRT2;
  const ry = Math.abs(cy - chosen[1]) * Math.SQRT2;
  if (!Number.isFinite(rx) || !Number.isFinite(ry)) return null;
  return { x: rx, y: ry };
}

function ellipseAxisRadius(symbolicItem, canonicalValue, axis, cx, cy, refBox) {
  const base = axis === 'x' ? refBox.w : refBox.h;
  if (symbolicItem.type === 'keyword') {
    const keyword = symbolicItem.value;
    if (keyword === 'closest-side') {
      const distance = Math.min(axis === 'x' ? cx : cy, base - (axis === 'x' ? cx : cy));
      return distance < 0 ? null : distance;
    }
    if (keyword === 'farthest-side') {
      const c = axis === 'x' ? cx : cy;
      return Math.max(0, Math.max(c, base - c));
    }
    const pair = ellipseCornerRadii(keyword, cx, cy, refBox.w, refBox.h);
    if (pair === null) return null;
    return axis === 'x' ? pair.x : pair.y;
  }
  if (!withinLengthLimit(canonicalValue) || canonicalValue < 0) return null;
  return canonicalValue;
}

function convertResolvedPolygon(result, refBox) {
  const pointsRes = safeGet(result, 'points');
  if (!pointsRes.ok || !safeIsArray(pointsRes.value)) return null;
  const count = safeLength(pointsRes.value);
  if (count === null || count < 3) return null;
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const entry = safeGet(pointsRes.value, i);
    if (!entry.ok) return null;
    const point = entry.value;
    if (!point || typeof point !== 'object') return null;
    const xRes = safeGet(point, 'x');
    const yRes = safeGet(point, 'y');
    if (!xRes.ok || !yRes.ok) return null;
    const px = xRes.value;
    const py = yRes.value;
    if (!withinLengthLimit(px) || !withinLengthLimit(py)) return null;
    const ax = refBox.x + px;
    const ay = refBox.y + py;
    if (!Number.isFinite(ax) || !Number.isFinite(ay)) return null;
    points.push({ x: ax, y: ay });
  }
  const fillRes = safeGet(result, 'fillRule');
  const fillRule = fillRes.ok && fillRes.value === 'evenodd' ? 'evenodd' : 'nonzero';
  return { type: 'polygon', fillRule, points };
}

function readResolvedRadiusQuad(values) {
  if (!safeIsArray(values) || safeLength(values) !== 4) return null;
  const out = [];
  for (let i = 0; i < 4; i += 1) {
    const entry = safeGet(values, i);
    if (!entry.ok) return null;
    const value = entry.value;
    if (!withinLengthLimit(value) || value < 0) return null;
    out.push(Object.is(value, -0) ? 0 : value);
  }
  return out;
}

function convertResolvedInset(result, prepared, refBox) {
  const topRes = safeGet(result, 'top');
  const rightRes = safeGet(result, 'right');
  const bottomRes = safeGet(result, 'bottom');
  const leftRes = safeGet(result, 'left');
  if (!topRes.ok || !rightRes.ok || !bottomRes.ok || !leftRes.ok) return null;
  const top = topRes.value;
  const rightRaw = rightRes.value;
  const bottomRaw = bottomRes.value;
  const left = leftRes.value;
  if (!withinLengthLimit(top) || !withinLengthLimit(rightRaw)
    || !withinLengthLimit(bottomRaw) || !withinLengthLimit(left)) return null;
  let right = rightRaw;
  let bottom = bottomRaw;
  if (prepared.kind === 'xywh') {
    // xywh w/h are non-negative by construction; a calc() spelling can still
    // resolve negative. Mirror the literal spelling: fail closed instead of
    // emitting a negative-size rect.
    const expectedW = refBox.w - left - right;
    const expectedH = refBox.h - top - bottom;
    if (!(expectedW >= 0) || !(expectedH >= 0)) return null;
  } else if (prepared.kind === 'rect') {
    // rect() right/bottom are distances from the box's left/top edges; clamp
    // crossed edges to zero extent (CSS Shapes rect(): right computed value
    // is max(right, left), bottom is max(bottom, top)).
    if (right > refBox.w - left) right = refBox.w - left;
    if (bottom > refBox.h - top) bottom = refBox.h - top;
  }
  const rect = {
    x: refBox.x + left,
    y: refBox.y + top,
    w: refBox.w - left - right,
    h: refBox.h - top - bottom,
  };
  if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y)
    || !Number.isFinite(rect.w) || !Number.isFinite(rect.h)) return null;
  let round = null;
  const symbolicRound = prepared.canonical.round;
  if (symbolicRound !== null && symbolicRound !== undefined) {
    const roundRes = safeGet(result, 'round');
    if (!roundRes.ok || !roundRes.value || typeof roundRes.value !== 'object') return null;
    const horizRes = safeGet(roundRes.value, 'horizontal');
    const vertRes = safeGet(roundRes.value, 'vertical');
    if (!horizRes.ok || !vertRes.ok) return null;
    const horizontal = readResolvedRadiusQuad(horizRes.value);
    const verticalFull = readResolvedRadiusQuad(vertRes.value);
    if (horizontal === null || verticalFull === null) return null;
    let vertical = verticalFull;
    // Single authored radius list (no `/` pair): the canonical resolver
    // always returns both axes; the legacy contract keeps `vertical: null`
    // when the two axes coincide (downstream treats null as reuse-horizontal).
    if (symbolicRound.vertical === null || symbolicRound.vertical === undefined) {
      const coincide = horizontal.every((value, index) => value === verticalFull[index]);
      if (coincide) vertical = null;
    }
    round = { horizontal, vertical };
  }
  return { type: 'inset', rect, round };
}

function convertResolvedCircle(result, prepared, refBox) {
  const cxRes = safeGet(result, 'centerX');
  const cyRes = safeGet(result, 'centerY');
  const radiusRes = safeGet(result, 'radius');
  if (!cxRes.ok || !cyRes.ok || !radiusRes.ok) return null;
  const centerX = cxRes.value;
  const centerY = cyRes.value;
  if (typeof centerX !== 'number' || !Number.isFinite(centerX)
    || typeof centerY !== 'number' || !Number.isFinite(centerY)) return null;
  const position = prepared.canonical.position;
  if (!positionItemWithinLimit(position.x, centerX, refBox.w)) return null;
  if (!positionItemWithinLimit(position.y, centerY, refBox.h)) return null;
  const symbolicRadius = prepared.canonical.radius;
  let radius;
  if (symbolicRadius.type === 'keyword') {
    radius = circleKeywordRadius(symbolicRadius.value, centerX, centerY, refBox.w, refBox.h);
    if (radius === null) return null;
  } else {
    radius = radiusRes.value;
    if (!withinLengthLimit(radius) || radius < 0) return null;
  }
  if (typeof radius !== 'number' || !Number.isFinite(radius) || radius < 0) return null;
  const center = { x: refBox.x + centerX, y: refBox.y + centerY };
  if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) return null;
  return { type: 'circle', center, radius };
}

function convertResolvedEllipse(result, prepared, refBox) {
  const cxRes = safeGet(result, 'centerX');
  const cyRes = safeGet(result, 'centerY');
  const rxRes = safeGet(result, 'radiusX');
  const ryRes = safeGet(result, 'radiusY');
  if (!cxRes.ok || !cyRes.ok || !rxRes.ok || !ryRes.ok) return null;
  const centerX = cxRes.value;
  const centerY = cyRes.value;
  if (typeof centerX !== 'number' || !Number.isFinite(centerX)
    || typeof centerY !== 'number' || !Number.isFinite(centerY)) return null;
  const position = prepared.canonical.position;
  if (!positionItemWithinLimit(position.x, centerX, refBox.w)) return null;
  if (!positionItemWithinLimit(position.y, centerY, refBox.h)) return null;
  const radiusX = ellipseAxisRadius(
    prepared.canonical.radiusX, rxRes.value, 'x', centerX, centerY, refBox,
  );
  const radiusY = ellipseAxisRadius(
    prepared.canonical.radiusY, ryRes.value, 'y', centerX, centerY, refBox,
  );
  if (radiusX === null || radiusY === null) return null;
  if (!Number.isFinite(radiusX) || !Number.isFinite(radiusY)) return null;
  const center = { x: refBox.x + centerX, y: refBox.y + centerY };
  if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) return null;
  return { type: 'ellipse', center, radiusX, radiusY };
}

function finiteKernelNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// Fail-closed validation of a kernel-produced resolved shape before it is
// returned to callers. The built-in adapter already decodes validated rows;
// this also guards prebuilt adapters and any malformed shape object so the
// JS oracle body stays authoritative.
function sanitizeKernelClipShape(shape) {
  if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return null;
  const typeRes = safeGet(shape, 'type');
  if (!typeRes.ok) return null;
  const type = typeRes.value;
  if (type === 'polygon') {
    const fillRuleRes = safeGet(shape, 'fillRule');
    if (!fillRuleRes.ok || (fillRuleRes.value !== 'nonzero' && fillRuleRes.value !== 'evenodd')) {
      return null;
    }
    const pointsRes = safeGet(shape, 'points');
    if (!pointsRes.ok || !safeIsArray(pointsRes.value)) return null;
    const points = pointsRes.value;
    const pointCount = safeLength(points);
    if (pointCount === null || pointCount === 0 || pointCount > MAX_RESOLVED_CLIP_POINTS) return null;
    for (let i = 0; i < pointCount; i += 1) {
      const point = safeGet(points, i);
      if (!point.ok || !point.value || typeof point.value !== 'object') return null;
      const xRes = safeGet(point.value, 'x');
      const yRes = safeGet(point.value, 'y');
      if (!xRes.ok || !yRes.ok || !finiteKernelNumber(xRes.value) || !finiteKernelNumber(yRes.value)) {
        return null;
      }
    }
    return shape;
  }
  if (type === 'inset') {
    const rectRes = safeGet(shape, 'rect');
    if (!rectRes.ok || !rectRes.value || typeof rectRes.value !== 'object') return null;
    for (const key of ['x', 'y', 'w', 'h']) {
      const valueRes = safeGet(rectRes.value, key);
      if (!valueRes.ok || !finiteKernelNumber(valueRes.value)) return null;
    }
    const roundRes = safeGet(shape, 'round');
    if (!roundRes.ok) return null;
    if (roundRes.value !== null && roundRes.value !== undefined) {
      const round = roundRes.value;
      if (typeof round !== 'object' || Array.isArray(round)) return null;
      const horizontalRes = safeGet(round, 'horizontal');
      if (!horizontalRes.ok || !safeIsArray(horizontalRes.value) || safeLength(horizontalRes.value) !== 4) {
        return null;
      }
      for (let i = 0; i < 4; i += 1) {
        const valueRes = safeGet(horizontalRes.value, i);
        if (!valueRes.ok || !finiteKernelNumber(valueRes.value) || valueRes.value < 0) return null;
      }
      const verticalRes = safeGet(round, 'vertical');
      if (!verticalRes.ok) return null;
      if (verticalRes.value !== null && verticalRes.value !== undefined) {
        if (!safeIsArray(verticalRes.value) || safeLength(verticalRes.value) !== 4) return null;
        for (let i = 0; i < 4; i += 1) {
          const valueRes = safeGet(verticalRes.value, i);
          if (!valueRes.ok || !finiteKernelNumber(valueRes.value) || valueRes.value < 0) return null;
        }
      }
    }
    return shape;
  }
  if (type === 'circle' || type === 'ellipse') {
    const centerRes = safeGet(shape, 'center');
    if (!centerRes.ok || !centerRes.value || typeof centerRes.value !== 'object') return null;
    const cxRes = safeGet(centerRes.value, 'x');
    const cyRes = safeGet(centerRes.value, 'y');
    if (!cxRes.ok || !cyRes.ok || !finiteKernelNumber(cxRes.value) || !finiteKernelNumber(cyRes.value)) {
      return null;
    }
    if (type === 'circle') {
      const radiusRes = safeGet(shape, 'radius');
      if (!radiusRes.ok || !finiteKernelNumber(radiusRes.value) || radiusRes.value < 0) return null;
      return shape;
    }
    const rxRes = safeGet(shape, 'radiusX');
    const ryRes = safeGet(shape, 'radiusY');
    if (!rxRes.ok || !ryRes.ok || !finiteKernelNumber(rxRes.value) || !finiteKernelNumber(ryRes.value)) {
      return null;
    }
    if (rxRes.value < 0 || ryRes.value < 0) return null;
    return shape;
  }
  return null;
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
    // M400 GEOM-1: opt-in kernel path (render kernel abi-v8). A null result
    // means the kernel surface is absent or cannot express this record; the
    // JS oracle body below stays authoritative and runs as the fallback.
    if (activeClipPathKernel !== null) {
      let kernelShape = null;
      try {
        kernelShape = activeClipPathKernel.resolveClipPath(clipPath, normalizedBox, context);
      } catch {
        kernelShape = null;
      }
      const safeShape = sanitizeKernelClipShape(kernelShape);
      if (safeShape !== null) return safeShape;
    }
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
    const prepared = prepareSymbolicShape(clipPath, resolvedCtx);
    if (prepared === null) return null;
    const refBox = resolveReferenceBox(clipPath, normalizedBox, resolvedCtx);
    if (refBox === null) return null;
    resolvedCtx.refBoxUsed = refBox;
    // Canonical single resolver (air-style values.mjs): box is the reference
    // box; results are relative to its origin and mapped to absolute layout
    // px inside the converters above.
    const canonicalResult = resolveStyleClipPath(prepared.canonical, {
      width: refBox.w,
      height: refBox.h,
      viewport: { width: viewport.width, height: viewport.height },
      parentFontSize: fontSize,
      rootFontSize,
    });
    if (!canonicalResult || typeof canonicalResult !== 'object') return null;
    let resolved = null;
    if (prepared.kind === 'polygon') resolved = convertResolvedPolygon(canonicalResult, refBox);
    else if (prepared.kind === 'inset' || prepared.kind === 'rect' || prepared.kind === 'xywh') {
      resolved = convertResolvedInset(canonicalResult, prepared, refBox);
    } else if (prepared.kind === 'circle') resolved = convertResolvedCircle(canonicalResult, prepared, refBox);
    else if (prepared.kind === 'ellipse') resolved = convertResolvedEllipse(canonicalResult, prepared, refBox);
    if (resolved === null) return null;
    resolvedCtx.refBoxUsed = refBox;
    // Report the used reference box on the caller's ctx copy (probe pattern
    // in resolveClipPathWithRefBox); best-effort on hostile ctx objects.
    try { context.refBoxUsed = refBox; } catch { /* probe stays empty */ }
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
 * M240: resolvedClipPath/clipBox are the explicit clip geometry computed
 * channel (validateClipGeometryRecord), not BoxExtras contract fields; the
 * runtime provider still stamps them onto the provider record, and
 * render-plan reads them from explicit style fields / raw extras.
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
// Declaration parsing (canonical parser + rect()/xywh()/geometry-box bridge)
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

const RECT_XYWH_FN_RE = /^(rect|xywh)\s*\(([\s\S]*)\)\s*$/i;
const CALC_UNWRAP_RE = /^calc\s*\(([\s\S]*)\)$/i;
const ZERO_NUMBER_RE = /^[+-]?(?:0+(?:\.0*)?|\.0+)$/;

// Parenthesized calc term for a raw token; calc(...) unwraps its outer
// wrapper and unitless zero gets an explicit px unit so the synthesized
// canonical expression always evaluates (evaluateCalc rejects bare numbers
// in length sums).
function normalizeCalcTerm(token) {
  const text = String(token).trim();
  const unwrapped = CALC_UNWRAP_RE.exec(text);
  if (unwrapped) return `(${unwrapped[1]})`;
  if (ZERO_NUMBER_RE.test(text)) return '(0px)';
  return `(${text})`;
}

// rect()/xywh() are canonicalized through the canonical inset grammar: every
// length token, round list, calc expression and non-negative constraint is
// validated by values.mjs `parseClipPath('inset(...)')`. The returned record
// keeps the legacy `type: 'rect' | 'xywh'` discriminator and fields.
function parseRectOrXywh(name, inner) {
  const tokens = splitValueTokens(inner);
  const lower = tokens.map((token) => token.toLowerCase());
  const roundIdx = lower.indexOf('round');
  const argCount = roundIdx === -1 ? tokens.length : roundIdx;
  if (argCount !== 4) return null;
  const args = tokens.slice(0, 4);
  let roundTail = '';
  if (roundIdx !== -1) {
    const tail = tokens.slice(roundIdx + 1);
    roundTail = tail.length === 0 ? ' round' : ` round ${tail.join(' ')}`;
  }
  if (name === 'rect') {
    const edge = (token, isFarEdge) => {
      if (token.trim().toLowerCase() === 'auto') return '0px';
      if (!isFarEdge) return token;
      return `calc(100% - ${normalizeCalcTerm(token)})`;
    };
    const top = edge(args[0], false);
    const right = edge(args[1], true);
    const bottom = edge(args[2], true);
    const left = edge(args[3], false);
    const record = parseStyleClipPath(`inset(${top} ${right} ${bottom} ${left}${roundTail})`);
    if (!record || record.type !== 'inset') return null;
    return {
      type: 'rect',
      top: record.top,
      right: record.right,
      bottom: record.bottom,
      left: record.left,
      round: record.round,
    };
  }
  const [xTok, yTok, wTok, hTok] = args;
  // x/y accept any length (negative origins legal); w/h must be valid
  // non-negative lengths, which the canonical round-radius grammar enforces
  // (nonNegative flag, provably-negative calc rejection, keyword rejection).
  const xParsed = parseStyleClipPath(`inset(${xTok})`);
  const yParsed = parseStyleClipPath(`inset(${yTok})`);
  const wParsed = parseStyleClipPath(`inset(0px round ${wTok})`);
  const hParsed = parseStyleClipPath(`inset(0px round ${hTok})`);
  if (!xParsed || xParsed.type !== 'inset' || !xParsed.top) return null;
  if (!yParsed || yParsed.type !== 'inset' || !yParsed.top) return null;
  if (!wParsed || wParsed.type !== 'inset' || !wParsed.round) return null;
  if (!hParsed || hParsed.type !== 'inset' || !hParsed.round) return null;
  const x = xParsed.top;
  const y = yParsed.top;
  const w = wParsed.round.horizontal[0];
  const h = hParsed.round.horizontal[0];
  if (!x || !y || !w || !h) return null;
  const xTerm = normalizeCalcTerm(xTok);
  const yTerm = normalizeCalcTerm(yTok);
  const wTerm = normalizeCalcTerm(wTok);
  const hTerm = normalizeCalcTerm(hTok);
  const record = parseStyleClipPath(
    `inset(${yTok} calc(100% - ${xTerm} - ${wTerm}) calc(100% - ${yTerm} - ${hTerm}) ${xTok}${roundTail})`,
  );
  if (!record || record.type !== 'inset') return null;
  return {
    type: 'xywh',
    x, y, w, h,
    top: record.top,
    right: record.right,
    bottom: record.bottom,
    left: record.left,
    round: record.round,
  };
}

/**
 * Parse a `clip-path` declaration into a symbolic record, covering the full
 * basic-shape surface: classic `polygon()/inset()/circle()/ellipse()` via the
 * canonical `values.mjs` `parseClipPath`, `rect()`/`xywh()` bridged through
 * the canonical inset grammar (canonicalized to inset offsets), and an
 * optional geometry-box prefix (`border-box`/`padding-box`/`content-box`/
 * `fill-box`/`stroke-box`, stamped non-enumerably as `refBox`). Returns
 * `null` for `none`, `url(...)`, `path(...)` and any malformed declaration.
 * Never throws.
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
    const classic = parseStyleClipPath(rest);
    if (classic !== null) return stampRefBox(classic, refBox);
    const fnMatch = RECT_XYWH_FN_RE.exec(rest);
    if (fnMatch) {
      const record = parseRectOrXywh(fnMatch[1].toLowerCase(), fnMatch[2]);
      return record ? stampRefBox(record, refBox) : null;
    }
    return null;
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

// ---------------------------------------------------------------------------
// M400 GEOM-1: render kernel `abi-v8` clip-path resolution adapter
// ---------------------------------------------------------------------------
//
// The render kernel (`crates/audit-render-plan-kernel`) resolves clip shapes
// inside `air_render_build` from UST1 clipShapes rows (table 3) plus a
// per-node reference-box row table staged through `air_render_set_clip_refbox`
// (Cargo feature `abi-v8`, default off; the committed feature-off dist does
// not export either symbol, and `crates/audit-core` does not carry abi-v8).
//
// This adapter feature-detects the abi-v8 surface on an injected kernel
// source and, when present, resolves one clip-path record through a minimal
// two-node kernel session:
//   - node 0 is an unpainted root element, node 1 the clipped element
//     (border box staged as its node rect, style row word 111 = clipShapes
//     ref 1, element font size in words 75/76, opaque background so the
//     element emits an item that receives the resolved clip shape);
//   - the symbolic record is encoded as one UST1 clipShapes row
//     (polygon 1 / inset 2 / circle 3 / ellipse 4 / rect 5 / xywh 6) with
//     px/%/em/rem/vw/vh/ch units and affine percent+px `calc()`s decomposed
//     to the UST1 `linear` length form; the row's stored refBox is the
//     border box;
//   - the reference box is staged as a refbox row (kind 1 border-box, 2
//     padding-box, 3 content-box) so the kernel computes padding-box /
//     content-box geometry from the staged border / padding insets exactly
//     like JS `resolveReferenceBox` + `insetBox`;
//   - `air_render_build` runs and the single clip-table row is decoded back
//     into the assembly's absolute-px shape contract.
//
// Parity / fail-closed contract:
//   - the adapter never throws: any missing export, session error, protocol
//     status, unsupported record form or malformed output yields `null`, and
//     `resolveClipPathForBox` falls back to the JS oracle body (which stays
//     the single source of truth for the resolved shape contract);
//   - records the kernel cannot express (inherit, `fill-box` / `stroke-box`,
//     missing padding/content insets, unknown length units, non-affine
//     `calc()`, ellipse corner-keyword radii whose per-axis sqrt(2)*|dx|
//     contract differs from the kernel's single-hypot oracle) return `null`
//     and run on the JS path;
//   - the kernel's empty-clip sentinel (zero-radius circle at [-1e9, -1e9],
//     emitted for zero-radius circles / negative-extent insets) also returns
//     `null` so the JS oracle produces its exact result for those edge
//     cases;
//   - the reference box the kernel resolved against is reported on the
//     caller's ctx as `refBoxUsed`, mirroring the JS probe pattern.

/** `air_render_abi_version()` under Cargo feature `abi-v8` (stays 3). */
export const CLIP_PATH_KERNEL_ABI_VERSION = 3;
/** `air_render_clip_refbox_stride_u32()` under `abi-v8` (16 u32 words). */
export const CLIP_PATH_KERNEL_REFBOX_STRIDE_U32 = 16;
/** The two exports added by the abi-v8 GEOM-1 clip-path resolution slice. */
export const CLIP_PATH_KERNEL_V8_EXPORTS = Object.freeze([
  'air_render_clip_refbox_stride_u32',
  'air_render_set_clip_refbox',
]);
/** Every `air_render_*` function the adapter calls for one resolution. */
export const CLIP_PATH_KERNEL_REQUIRED_FUNCTIONS = Object.freeze([
  'air_render_abi_version',
  'air_render_build',
  'air_render_clip_refbox_stride_u32',
  'air_render_clip_table_height',
  'air_render_clip_table_len',
  'air_render_clip_table_ptr',
  'air_render_clip_table_width',
  'air_render_input_ensure_capacity',
  'air_render_session_free',
  'air_render_session_new',
  'air_render_set_clip_refbox',
  'air_render_set_context',
  'air_render_set_side_tables',
  'air_render_set_styles',
  'air_render_set_text',
  'air_render_set_tree',
  'air_render_set_viewport',
]);
/** Clip reference box row `kind` codes (ABI v8 refbox row word 0). */
export const CLIP_PATH_KERNEL_REFBOX_KIND = Object.freeze({
  NONE: 0,
  BORDER_BOX: 1,
  PADDING_BOX: 2,
  CONTENT_BOX: 3,
  FILL_BOX: 4,
  STROKE_BOX: 5,
});

const CLIP_KERNEL_UNIT_BY_NAME = Object.freeze({
  px: SIDE_V2_UNIT.px,
  '%': SIDE_V2_UNIT.percent,
  em: SIDE_V2_UNIT.em,
  rem: SIDE_V2_UNIT.rem,
  vw: SIDE_V2_UNIT.vw,
  vh: SIDE_V2_UNIT.vh,
  ch: SIDE_V2_UNIT.ch,
});

const CLIP_KERNEL_RADIUS_KEYWORD_CODE = Object.freeze({
  'closest-side': SIDE_V2_CLIP_RADIUS_KEYWORD.closestSide,
  'farthest-side': SIDE_V2_CLIP_RADIUS_KEYWORD.farthestSide,
  'closest-corner': SIDE_V2_CLIP_RADIUS_KEYWORD.closestCorner,
  'farthest-corner': SIDE_V2_CLIP_RADIUS_KEYWORD.farthestCorner,
});

const CLIP_KERNEL_CORNER_KEYWORDS = new Set(['closest-corner', 'farthest-corner']);

const CLIP_KERNEL_SOURCE_ALIAS_KEYS = Object.freeze([
  'kernel', 'renderKernel', 'renderPlanKernel', 'wasmExports', 'exports',
  'coreExports', 'core', 'unifiedCore', 'instance', 'wasmInstance',
]);

const CLIP_KERNEL_EMPTY_CENTER = -1e9;
const CLIP_KERNEL_UST1_TABLES = Object.freeze([
  'gradients', 'shadows', 'transforms', 'clipShapes', 'filters',
  'backdropFilters', 'backgroundLayers', 'gridTracks', 'animations',
  'textExtras', 'tableStyles', 'images',
]);

const CLIP_KERNEL_F32 = new Float32Array(1);
const CLIP_KERNEL_U32 = new Uint32Array(CLIP_KERNEL_F32.buffer);

function clipKernelF32Bits(value) {
  CLIP_KERNEL_F32[0] = value;
  return CLIP_KERNEL_U32[0] >>> 0;
}

function cleanZeroNumber(value) {
  return Object.is(value, -0) ? 0 : value;
}

function isClipKernelMemoryLike(value) {
  if (!value || typeof value !== 'object') return false;
  const buffer = safeGet(value, 'buffer');
  if (!buffer.ok || !buffer.value || typeof buffer.value !== 'object') return false;
  const byteLength = safeGet(buffer.value, 'byteLength');
  return byteLength.ok && typeof byteLength.value === 'number' && byteLength.value >= 0;
}

function isClipKernelExportsLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

// Normalize every accepted kernel injection shape (wasm exports table, wasm
// Instance, `{ exports, memory }` wrapper, or alias wrappers such as
// `{ kernel }` / `{ unifiedCore }`) to one exports table + one shared memory.
function normalizeClipPathKernelSource(source) {
  if (!isClipKernelExportsLike(source)) return null;
  const seen = new Set();
  const candidates = [];
  let memory = null;
  const visit = (value, depth) => {
    if (depth > 4 || !isClipKernelExportsLike(value) || seen.has(value)) return;
    seen.add(value);
    const exportsRes = safeGet(value, 'exports');
    if (exportsRes.ok && isClipKernelExportsLike(exportsRes.value)) {
      candidates.push(exportsRes.value);
      const memRes = safeGet(value, 'memory');
      if (memory === null && memRes.ok && isClipKernelMemoryLike(memRes.value)) {
        memory = memRes.value;
      }
      if (exportsRes.value !== value) visit(exportsRes.value, depth + 1);
      return;
    }
    candidates.push(value);
    const memRes = safeGet(value, 'memory');
    if (memory === null && memRes.ok && isClipKernelMemoryLike(memRes.value)) {
      memory = memRes.value;
    }
    for (const key of CLIP_KERNEL_SOURCE_ALIAS_KEYS) {
      const alias = safeGet(value, key);
      if (alias.ok && alias.value !== undefined && alias.value !== null && alias.value !== value) {
        visit(alias.value, depth + 1);
      }
    }
  };
  try {
    visit(source, 0);
  } catch {
    return null;
  }
  // Prefer the first candidate that carries the render ABI probe: alias
  // wrappers (e.g. `{ unifiedCore: { exports } }`) sit before the real
  // exports table in the candidate list.
  let exportsObj = null;
  for (const candidate of candidates) {
    const probe = safeGet(candidate, 'air_render_abi_version');
    if (probe.ok && typeof probe.value === 'function') {
      exportsObj = candidate;
      break;
    }
  }
  if (exportsObj === null && candidates.length > 0) exportsObj = candidates[0];
  if (exportsObj === null) return null;
  if (memory === null) {
    const memRes = safeGet(exportsObj, 'memory');
    if (memRes.ok && isClipKernelMemoryLike(memRes.value)) memory = memRes.value;
  }
  return { exports: exportsObj, memory };
}

/**
 * Feature-detect the render kernel `abi-v8` clip-path resolution surface on
 * an injected kernel source. Never throws.
 *
 * @param {*} source wasm exports table, wasm Instance, `{ exports, memory }`
 *   wrapper, or an alias wrapper (`kernel` / `unifiedCore` / ...)
 * @returns {Readonly<{available:boolean, abiV8:boolean, abiVersion:number|null,
 *   clipRefboxStrideU32:number|null, missing:ReadonlyArray<string>,
 *   reason:string|null}>}
 *   `abiV8` reports whether both abi-v8 exports are callable; `available`
 *   additionally requires the full `air_render_*` session surface, a live
 *   memory, `air_render_abi_version() === 3` and the stride probe reporting
 *   16.
 */
export function detectClipPathKernelAbiV8(source) {
  const missing = [];
  let abiV8 = false;
  let abiVersion = null;
  let clipRefboxStrideU32 = null;
  let reason = null;
  let normalized = null;
  try {
    normalized = normalizeClipPathKernelSource(source);
  } catch {
    normalized = null;
  }
  if (normalized === null) {
    reason = 'kernel-source-invalid';
    return Object.freeze({
      available: false,
      abiV8: false,
      abiVersion: null,
      clipRefboxStrideU32: null,
      missing: Object.freeze([]),
      reason,
    });
  }
  const exportsObj = normalized.exports;
  for (const name of CLIP_PATH_KERNEL_REQUIRED_FUNCTIONS) {
    const res = safeGet(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') missing.push(name);
  }
  abiV8 = CLIP_PATH_KERNEL_V8_EXPORTS.every((name) => !missing.includes(name));
  const memoryOk = normalized.memory !== null;
  if (missing.length > 0) {
    reason = 'missing-exports';
  } else if (!memoryOk) {
    reason = 'memory-missing';
  } else {
    try {
      const abi = exportsObj.air_render_abi_version();
      abiVersion = typeof abi === 'number' ? abi : null;
      if (abiVersion !== CLIP_PATH_KERNEL_ABI_VERSION) reason = 'abi-version-mismatch';
    } catch {
      reason = 'abi-probe-failed';
    }
    if (reason === null) {
      try {
        const stride = exportsObj.air_render_clip_refbox_stride_u32();
        clipRefboxStrideU32 = typeof stride === 'number' ? stride : null;
        if (clipRefboxStrideU32 !== CLIP_PATH_KERNEL_REFBOX_STRIDE_U32) {
          reason = 'clip-refbox-stride-mismatch';
        }
      } catch {
        reason = 'stride-probe-failed';
      }
    }
  }
  if (reason === null && !abiV8) reason = 'abi-v8-exports-missing';
  return Object.freeze({
    available: reason === null,
    abiV8,
    abiVersion,
    clipRefboxStrideU32,
    missing: Object.freeze(missing.slice()),
    reason,
  });
}

/**
 * Build a fail-closed clip-path kernel adapter over an abi-v8 kernel source.
 * Throws a `TypeError` (code `CLIP_PATH_KERNEL_UNAVAILABLE`) when the source
 * does not expose the abi-v8 clip surface; use `detectClipPathKernelAbiV8`
 * or `configureClipPathKernel` when a JS fallback is wanted instead.
 *
 * @param {*} source kernel source accepted by `detectClipPathKernelAbiV8`
 * @returns {{abiVersion:number, abiV8:boolean, clipRefboxStrideU32:number,
 *   resolveClipPath:Function, resolveClipPathString:Function, report:Function}}
 */
export function createClipPathKernelAdapter(source) {
  const report = detectClipPathKernelAbiV8(source);
  const normalized = normalizeClipPathKernelSource(source);
  if (!report.available || normalized === null) {
    const error = new TypeError(
      `createClipPathKernelAdapter: render kernel abi-v8 clip surface unavailable (${String(report.reason || 'unavailable')})`,
    );
    error.code = 'CLIP_PATH_KERNEL_UNAVAILABLE';
    error.report = report;
    throw error;
  }
  const exportsObj = normalized.exports;
  const memory = normalized.memory;

  function f32Length(unit, value, pxTerm) {
    if (!Number.isFinite(value) || !Number.isFinite(pxTerm)) return null;
    const roundedValue = Math.fround(value);
    const roundedTerm = pxTerm === 0 ? 0 : Math.fround(pxTerm);
    if (!Number.isFinite(roundedValue) || !Number.isFinite(roundedTerm)) return null;
    if (unit !== SIDE_V2_UNIT.linear && roundedTerm !== 0) return null;
    if (unit === 0 && roundedValue !== 0) return null;
    return {
      unit,
      value: cleanZeroNumber(roundedValue),
      pxTerm: cleanZeroNumber(roundedTerm),
    };
  }

  // Sanitized symbolic length (`prepareSymbolicShape` output) -> UST1 length
  // row. Affine percent+px `calc()` expressions decompose to `linear`; em /
  // rem / vw / vh / ch inside calc resolve through the same font-size /
  // root-font-size / viewport context the kernel session stages.
  function kernelLength(len, calcCtx) {
    if (!len || typeof len !== 'object' || len.type !== 'length') return null;
    if (len.unit === 'calc') {
      const decomp = decomposeAffinePercentCalc(len.expression, calcCtx);
      if (decomp === null || decomp === undefined) return null;
      const pct = decomp.pct;
      const px = decomp.px;
      if (!Number.isFinite(pct) || !Number.isFinite(px)) return null;
      if (pct !== 0 && px !== 0) return f32Length(SIDE_V2_UNIT.linear, pct, px);
      if (pct !== 0) return f32Length(SIDE_V2_UNIT.percent, pct, 0);
      return f32Length(SIDE_V2_UNIT.px, px, 0);
    }
    const unit = CLIP_KERNEL_UNIT_BY_NAME[len.unit];
    if (unit === undefined) return null;
    if (typeof len.value !== 'number' || !Number.isFinite(len.value)) return null;
    return f32Length(unit, len.value, 0);
  }

  function kernelRoundLength(len, calcCtx) {
    const encoded = kernelLength(len, calcCtx);
    if (encoded === null) return null;
    if (encoded.unit !== SIDE_V2_UNIT.linear && encoded.value < 0) return null;
    return encoded;
  }

  function kernelPositionAxis(item, calcCtx) {
    if (!item || typeof item !== 'object') return null;
    if (item.type === 'keyword') {
      const code = SIDE_V2_POSITION_KEYWORD[item.value];
      if (code === undefined) return null;
      return {
        kind: SIDE_V2_AXIS_KIND.keyword, keyword: code, unit: 0, value: 0, pxTerm: 0,
      };
    }
    if (item.type === 'length') {
      const len = kernelLength(item, calcCtx);
      if (len === null) return null;
      return {
        kind: SIDE_V2_AXIS_KIND.length, keyword: 0, unit: len.unit, value: len.value, pxTerm: len.pxTerm,
      };
    }
    if (item.type === 'offset') {
      const code = SIDE_V2_POSITION_KEYWORD[item.keyword];
      const len = kernelLength(item.offset, calcCtx);
      if (code === undefined || len === null) return null;
      return {
        kind: SIDE_V2_AXIS_KIND.edgeOffset, keyword: code, unit: len.unit, value: len.value, pxTerm: len.pxTerm,
      };
    }
    return null;
  }

  function kernelRadiusAxis(item, calcCtx) {
    if (!item || typeof item !== 'object') return null;
    if (item.type === 'keyword') {
      const code = CLIP_KERNEL_RADIUS_KEYWORD_CODE[item.value];
      if (code === undefined) return null;
      return { kind: 2, keyword: code, unit: 0, value: 0, pxTerm: 0 };
    }
    if (item.type === 'length') {
      const len = kernelLength(item, calcCtx);
      if (len === null) return null;
      if (len.unit !== SIDE_V2_UNIT.linear && len.value < 0) return null;
      return { kind: 1, keyword: 0, unit: len.unit, value: len.value, pxTerm: len.pxTerm };
    }
    return null;
  }

  function unsetKernelLength() {
    return { unit: 0, value: 0, pxTerm: 0 };
  }

  function unsetKernelAxis() {
    return { kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 };
  }

  // Symbolic record (`prepareSymbolicShape` output) -> one UST1 clipShapes
  // row, or null when the kernel cannot express the record.
  function encodeKernelClipRow(prepared, refBox, calcCtx) {
    const canonical = prepared.canonical;
    const row = {
      kind: 0,
      fillRule: SIDE_V2_FILL_RULE.unset,
      points: [],
      insetTop: unsetKernelLength(),
      insetRight: unsetKernelLength(),
      insetBottom: unsetKernelLength(),
      insetLeft: unsetKernelLength(),
      roundHorizontal: [],
      roundVertical: [],
      radius: unsetKernelAxis(),
      radiusX: unsetKernelAxis(),
      radiusY: unsetKernelAxis(),
      positionX: unsetKernelAxis(),
      positionY: unsetKernelAxis(),
      refBoxX: refBox.x,
      refBoxY: refBox.y,
      refBoxW: refBox.w,
      refBoxH: refBox.h,
    };
    if (prepared.kind === 'polygon') {
      row.kind = SIDE_V2_CLIP_KIND.polygon;
      row.fillRule = canonical.fillRule === 'evenodd'
        ? SIDE_V2_FILL_RULE.evenodd
        : SIDE_V2_FILL_RULE.nonzero;
      const points = [];
      for (const point of canonical.points) {
        const x = kernelLength(point.x, calcCtx);
        const y = kernelLength(point.y, calcCtx);
        if (x === null || y === null) return null;
        points.push({ x, y });
      }
      row.points = points;
      return row;
    }
    if (prepared.kind === 'inset' || prepared.kind === 'rect' || prepared.kind === 'xywh') {
      row.kind = prepared.kind === 'rect'
        ? SIDE_V2_CLIP_KIND.rect
        : prepared.kind === 'xywh' ? SIDE_V2_CLIP_KIND.xywh : SIDE_V2_CLIP_KIND.inset;
      const top = kernelLength(canonical.top, calcCtx);
      const right = kernelLength(canonical.right, calcCtx);
      const bottom = kernelLength(canonical.bottom, calcCtx);
      const left = kernelLength(canonical.left, calcCtx);
      if (top === null || right === null || bottom === null || left === null) return null;
      row.insetTop = top;
      row.insetRight = right;
      row.insetBottom = bottom;
      row.insetLeft = left;
      const round = canonical.round;
      if (round !== null && round !== undefined) {
        const horizontal = [];
        for (const item of round.horizontal) {
          const len = kernelRoundLength(item, calcCtx);
          if (len === null) return null;
          horizontal.push(len);
        }
        row.roundHorizontal = horizontal;
        if (round.vertical !== null && round.vertical !== undefined) {
          const vertical = [];
          for (const item of round.vertical) {
            const len = kernelRoundLength(item, calcCtx);
            if (len === null) return null;
            vertical.push(len);
          }
          row.roundVertical = vertical;
        }
      }
      return row;
    }
    if (prepared.kind === 'circle') {
      row.kind = SIDE_V2_CLIP_KIND.circle;
      const radius = kernelRadiusAxis(canonical.radius, calcCtx);
      const positionX = kernelPositionAxis(canonical.position.x, calcCtx);
      const positionY = kernelPositionAxis(canonical.position.y, calcCtx);
      if (radius === null || positionX === null || positionY === null) return null;
      row.radius = radius;
      row.positionX = positionX;
      row.positionY = positionY;
      return row;
    }
    if (prepared.kind === 'ellipse') {
      // Kernel ellipse corner-keyword radii follow the canonical resolver's
      // single hypot distance for both axes; this module's contract derives
      // them per axis (rx = sqrt(2)*|dx|, ry = sqrt(2)*|dy|). Never route
      // those through the kernel so the per-axis oracle stays authoritative.
      if (canonical.radiusX.type === 'keyword' && CLIP_KERNEL_CORNER_KEYWORDS.has(canonical.radiusX.value)) return null;
      if (canonical.radiusY.type === 'keyword' && CLIP_KERNEL_CORNER_KEYWORDS.has(canonical.radiusY.value)) return null;
      row.kind = SIDE_V2_CLIP_KIND.ellipse;
      const radiusX = kernelRadiusAxis(canonical.radiusX, calcCtx);
      const radiusY = kernelRadiusAxis(canonical.radiusY, calcCtx);
      const positionX = kernelPositionAxis(canonical.position.x, calcCtx);
      const positionY = kernelPositionAxis(canonical.position.y, calcCtx);
      if (radiusX === null || radiusY === null || positionX === null || positionY === null) return null;
      row.radiusX = radiusX;
      row.radiusY = radiusY;
      row.positionX = positionX;
      row.positionY = positionY;
      return row;
    }
    return null;
  }

  // Reference-box plan mirroring `resolveReferenceBox`: which refbox row kind
  // to stage, the border box + insets the kernel computes it from, and the
  // effective reference box for `ctx.refBoxUsed`. Returns null when the JS
  // oracle would fail closed (fill-box / stroke-box, missing insets, empty
  // computed box) so the JS path runs instead.
  function kernelRefBoxPlan(clipPath, borderBox, context) {
    const overrideRes = safeGet(context, 'referenceBox');
    if (overrideRes.ok && overrideRes.value) {
      const explicit = normalizeBox(overrideRes.value);
      if (explicit !== null) {
        return {
          kind: CLIP_PATH_KERNEL_REFBOX_KIND.BORDER_BOX,
          borderBox: explicit,
          border: null,
          padding: null,
          effective: explicit,
        };
      }
    }
    const refRes = safeGet(clipPath, 'refBox');
    if (!refRes.ok) return null;
    const keyword = typeof refRes.value === 'string' ? refRes.value.trim().toLowerCase() : '';
    if (keyword === '' || keyword === 'border-box'
      || (keyword !== 'padding-box' && keyword !== 'content-box'
        && keyword !== 'fill-box' && keyword !== 'stroke-box')) {
      return {
        kind: CLIP_PATH_KERNEL_REFBOX_KIND.BORDER_BOX,
        borderBox,
        border: null,
        padding: null,
        effective: borderBox,
      };
    }
    if (keyword === 'fill-box' || keyword === 'stroke-box') return null;
    const insetsRes = safeGet(context, 'referenceInsets');
    const insets = insetsRes.ok && insetsRes.value && typeof insetsRes.value === 'object'
      ? insetsRes.value
      : null;
    if (insets === null) return null;
    const borderRes = safeGet(insets, 'border');
    const paddingRes = safeGet(insets, 'padding');
    if (!borderRes.ok || !paddingRes.ok) return null;
    if (keyword === 'padding-box') {
      const effective = insetBox(borderBox, borderRes.value);
      if (effective === null) return null;
      const border = {
        top: insetSide(borderRes.value, 'top'),
        right: insetSide(borderRes.value, 'right'),
        bottom: insetSide(borderRes.value, 'bottom'),
        left: insetSide(borderRes.value, 'left'),
      };
      return {
        kind: CLIP_PATH_KERNEL_REFBOX_KIND.PADDING_BOX,
        borderBox,
        border,
        padding: null,
        effective,
      };
    }
    const border = {
      top: insetSide(borderRes.value, 'top'),
      right: insetSide(borderRes.value, 'right'),
      bottom: insetSide(borderRes.value, 'bottom'),
      left: insetSide(borderRes.value, 'left'),
    };
    const padding = {
      top: insetSide(paddingRes.value, 'top'),
      right: insetSide(paddingRes.value, 'right'),
      bottom: insetSide(paddingRes.value, 'bottom'),
      left: insetSide(paddingRes.value, 'left'),
    };
    const combined = {
      top: border.top + padding.top,
      right: border.right + padding.right,
      bottom: border.bottom + padding.bottom,
      left: border.left + padding.left,
    };
    const effective = insetBox(borderBox, combined);
    if (effective === null) return null;
    return {
      kind: CLIP_PATH_KERNEL_REFBOX_KIND.CONTENT_BOX,
      borderBox,
      border,
      padding,
      effective,
    };
  }

  function encodeClipUst1Words(clipRow) {
    const tables = {};
    for (const name of CLIP_KERNEL_UST1_TABLES) tables[name] = [];
    tables.clipShapes = [clipRow];
    const bytes = encodeUst1({ tables, strings: [] });
    const wordCount = bytes.length >>> 2;
    const words = new Uint32Array(wordCount);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < wordCount; i += 1) {
      words[i] = view.getUint32(i * 4, true);
    }
    return words;
  }

  // Decode the single kernel clip-table row back into the assembly's legacy
  // shape contract. Returns null for any malformed / degenerate output so
  // the JS oracle produces the authoritative result.
  function decodeKernelClipShapeRow(data, prepared) {
    if (!data || data.length < 16) return null;
    const kind = data[0];
    if (!Number.isInteger(kind)) return null;
    if (kind === 1) {
      const fillRule = data[1];
      if (fillRule !== 0 && fillRule !== 1) return null;
      const evenOdd = fillRule === 1;
      const count = data[2];
      if (!Number.isInteger(count) || count < 3 || count > MAX_RESOLVED_CLIP_POINTS) return null;
      if (data.length < 2 * count + 4) return null;
      const points = [];
      for (let i = 0; i < count; i += 1) {
        const base = (1 + i * 2) * 4;
        const x = data[base];
        const y = data[base + 1];
        if (!withinLengthLimit(x) || !withinLengthLimit(y)) return null;
        points.push({ x: cleanZeroNumber(x), y: cleanZeroNumber(y) });
      }
      return { type: 'polygon', fillRule: evenOdd ? 'evenodd' : 'nonzero', points };
    }
    if (kind === 2) {
      const rect = { x: data[4], y: data[5], w: data[6], h: data[7] };
      if (!withinLengthLimit(rect.x) || !withinLengthLimit(rect.y)
        || !withinLengthLimit(rect.w) || !withinLengthLimit(rect.h)) return null;
      const horizontal = [];
      const verticalFull = [];
      for (let i = 0; i < 4; i += 1) {
        const h = data[8 + i];
        const v = data[12 + i];
        if (!withinLengthLimit(h) || h < 0 || !withinLengthLimit(v) || v < 0) return null;
        horizontal.push(cleanZeroNumber(h));
        verticalFull.push(cleanZeroNumber(v));
      }
      let round = null;
      const symbolicRound = prepared.canonical.round;
      if (symbolicRound !== null && symbolicRound !== undefined) {
        const singleAxis = symbolicRound.vertical === null || symbolicRound.vertical === undefined;
        const coincide = horizontal.every((value, index) => value === verticalFull[index]);
        round = {
          horizontal,
          vertical: singleAxis && coincide ? null : verticalFull,
        };
      }
      return {
        type: 'inset',
        rect: {
          x: cleanZeroNumber(rect.x),
          y: cleanZeroNumber(rect.y),
          w: cleanZeroNumber(rect.w),
          h: cleanZeroNumber(rect.h),
        },
        round,
      };
    }
    if (kind === 3) {
      const centerX = data[4];
      const centerY = data[5];
      const radius = data[6];
      // Kernel empty-clip sentinel (`emptyClipShape()`): fall back to JS so a
      // zero-radius circle / negative-extent inset yields its exact oracle
      // result instead of the sentinel geometry.
      if (centerX === CLIP_KERNEL_EMPTY_CENTER && centerY === CLIP_KERNEL_EMPTY_CENTER && radius === 0) {
        return null;
      }
      if (!withinLengthLimit(centerX) || !withinLengthLimit(centerY)
        || !withinLengthLimit(radius) || radius < 0) return null;
      return {
        type: 'circle',
        center: { x: cleanZeroNumber(centerX), y: cleanZeroNumber(centerY) },
        radius: cleanZeroNumber(radius),
      };
    }
    if (kind === 4) {
      const centerX = data[4];
      const centerY = data[5];
      const radiusX = data[6];
      const radiusY = data[7];
      if (!withinLengthLimit(centerX) || !withinLengthLimit(centerY)
        || !withinLengthLimit(radiusX) || !withinLengthLimit(radiusY)
        || radiusX < 0 || radiusY < 0) return null;
      return {
        type: 'ellipse',
        center: { x: cleanZeroNumber(centerX), y: cleanZeroNumber(centerY) },
        radiusX: cleanZeroNumber(radiusX),
        radiusY: cleanZeroNumber(radiusY),
      };
    }
    return null;
  }

  function readKernelClipTable(handle, prepared) {
    let len = 0;
    let width = 0;
    let height = 0;
    let ptr = 0;
    try {
      len = exportsObj.air_render_clip_table_len(handle) >>> 0;
      if (len === 0) return null;
      height = exportsObj.air_render_clip_table_height(handle) >>> 0;
      width = exportsObj.air_render_clip_table_width(handle) >>> 0;
      ptr = exportsObj.air_render_clip_table_ptr(handle) >>> 0;
    } catch {
      return null;
    }
    if (height !== 1 || width === 0 || ptr === 0 || (ptr % 4) !== 0) return null;
    if (len < width * 4) return null;
    const buffer = safeGet(memory, 'buffer');
    if (!buffer.ok || !buffer.value || typeof buffer.value.byteLength !== 'number') return null;
    if (ptr + len * 4 > buffer.value.byteLength) return null;
    let data;
    try {
      data = new Float32Array(buffer.value, ptr, len).slice();
    } catch {
      return null;
    }
    return decodeKernelClipShapeRow(data, prepared);
  }

  function runKernelClipBuild(clipRow, refPlan, fontSize, rootFontSize, viewport, prepared) {
    let ust1Words;
    try {
      ust1Words = encodeClipUst1Words(clipRow);
    } catch {
      return null;
    }
    const nodes = new Uint32Array(2 * 12);
    // Node 0: unpainted root element (display block, transparent background).
    nodes[0] = 0xffffffff;
    nodes[1] = 0;
    nodes[2] = 1;
    nodes[3] = 1;
    nodes[4] = 0;
    nodes[5] = 0xffffffff;
    nodes[6] = 0;
    nodes[7] = 1;
    nodes[8] = clipKernelF32Bits(0);
    nodes[9] = clipKernelF32Bits(0);
    nodes[10] = clipKernelF32Bits(1);
    nodes[11] = clipKernelF32Bits(1);
    // Node 1: the clipped element (its node rect is the staged border box).
    const nb = 12;
    nodes[nb + 0] = 0;
    nodes[nb + 1] = 0;
    nodes[nb + 2] = 0;
    nodes[nb + 3] = 2;
    nodes[nb + 4] = 1;
    nodes[nb + 5] = 0xffffffff;
    nodes[nb + 6] = 0;
    nodes[nb + 7] = 1;
    nodes[nb + 8] = clipKernelF32Bits(refPlan.borderBox.x);
    nodes[nb + 9] = clipKernelF32Bits(refPlan.borderBox.y);
    nodes[nb + 10] = clipKernelF32Bits(refPlan.borderBox.w);
    nodes[nb + 11] = clipKernelF32Bits(refPlan.borderBox.h);
    const children = Uint32Array.from([1]);

    const styles = new Uint32Array(2 * 128);
    styles[1] = 2; // display: block
    const sb = 128;
    styles[sb + 1] = 2; // display: block
    styles[sb + 75] = 1; // font-size scalar kind = value
    styles[sb + 76] = clipKernelF32Bits(fontSize);
    styles[sb + 89] = clipKernelF32Bits(1); // opaque background -> item emitted
    styles[sb + 90] = clipKernelF32Bits(0);
    styles[sb + 91] = clipKernelF32Bits(0);
    styles[sb + 92] = clipKernelF32Bits(1);
    styles[sb + 111] = 1; // clipShapes ref (1-based) -> UST1 row 0

    const refbox = new Uint32Array(2 * 16);
    const rb = 16;
    refbox[rb] = refPlan.kind >>> 0;
    refbox[rb + 1] = clipKernelF32Bits(refPlan.borderBox.x);
    refbox[rb + 2] = clipKernelF32Bits(refPlan.borderBox.y);
    refbox[rb + 3] = clipKernelF32Bits(refPlan.borderBox.w);
    refbox[rb + 4] = clipKernelF32Bits(refPlan.borderBox.h);
    const border = refPlan.border;
    const padding = refPlan.padding;
    if (border !== null) {
      refbox[rb + 5] = clipKernelF32Bits(border.top);
      refbox[rb + 6] = clipKernelF32Bits(border.right);
      refbox[rb + 7] = clipKernelF32Bits(border.bottom);
      refbox[rb + 8] = clipKernelF32Bits(border.left);
    }
    if (padding !== null) {
      refbox[rb + 9] = clipKernelF32Bits(padding.top);
      refbox[rb + 10] = clipKernelF32Bits(padding.right);
      refbox[rb + 11] = clipKernelF32Bits(padding.bottom);
      refbox[rb + 12] = clipKernelF32Bits(padding.left);
    }

    const tables = [nodes, children, styles, ust1Words, refbox];
    let totalWords = 0;
    for (const words of tables) totalWords += words.length;
    let basePtr = 0;
    try {
      basePtr = exportsObj.air_render_input_ensure_capacity(totalWords * 4) >>> 0;
    } catch {
      return null;
    }
    if (basePtr === 0) return null;
    const bufferRes = safeGet(memory, 'buffer');
    if (!bufferRes.ok || !bufferRes.value || typeof bufferRes.value.byteLength !== 'number') return null;
    if (basePtr + totalWords * 4 > bufferRes.value.byteLength) return null;
    let ptrs;
    try {
      const view = new Uint32Array(bufferRes.value, basePtr, totalWords);
      ptrs = [];
      let offset = 0;
      for (const words of tables) {
        view.set(words, offset);
        ptrs.push(basePtr + offset * 4);
        offset += words.length;
      }
    } catch {
      return null;
    }
    const [nodesPtr, childrenPtr, stylesPtr, ust1Ptr, refboxPtr] = ptrs;
    let handle = 0;
    try {
      handle = exportsObj.air_render_session_new() >>> 0;
      if (handle === 0) return null;
      if ((exportsObj.air_render_set_viewport(
        handle, viewport.width, viewport.height, 1, 0, 0,
      ) >>> 0) !== 0) return null;
      if ((exportsObj.air_render_set_tree(
        handle, nodesPtr, nodes.length, childrenPtr, children.length,
      ) >>> 0) !== 0) return null;
      if ((exportsObj.air_render_set_styles(handle, stylesPtr, styles.length) >>> 0) !== 0) return null;
      if ((exportsObj.air_render_set_text(handle, 0, 0, 0, 0) >>> 0) !== 0) return null;
      if ((exportsObj.air_render_set_side_tables(handle, ust1Ptr, ust1Words.length) >>> 0) !== 0) return null;
      if ((exportsObj.air_render_set_context(handle, rootFontSize, 0) >>> 0) !== 0) return null;
      if ((exportsObj.air_render_set_clip_refbox(handle, refboxPtr, 2) >>> 0) !== 0) return null;
      if ((exportsObj.air_render_build(handle) >>> 0) !== 0) return null;
      return readKernelClipTable(handle, prepared);
    } catch {
      return null;
    } finally {
      if (handle !== 0) {
        try {
          exportsObj.air_render_session_free(handle);
        } catch {
          /* session release is best-effort */
        }
      }
    }
  }

  function resolveViaKernel(clipPath, box, ctx) {
    if (!clipPath || typeof clipPath !== 'object' || Array.isArray(clipPath)) return null;
    const normalizedBox = normalizeBox(box);
    if (normalizedBox === null) return null;
    const context = ctx && typeof ctx === 'object' ? ctx : {};
    const fontSize = finiteNumber(safeGet(context, 'fontSize').value) ?? 16;
    const rootFontSize = finiteNumber(safeGet(context, 'rootFontSize').value) ?? 16;
    if (!(fontSize > 0) || !Number.isFinite(Math.fround(fontSize))) return null;
    if (!(rootFontSize >= 0) || !Number.isFinite(Math.fround(rootFontSize))) return null;
    const viewportRes = safeGet(context, 'viewport');
    const viewportObj = viewportRes.ok && viewportRes.value && typeof viewportRes.value === 'object'
      ? viewportRes.value
      : {};
    const viewport = {
      width: finiteNumber(safeGet(viewportObj, 'width').value) ?? 0,
      height: finiteNumber(safeGet(viewportObj, 'height').value) ?? 0,
    };
    if (!Number.isFinite(Math.fround(viewport.width)) || !Number.isFinite(Math.fround(viewport.height))) {
      return null;
    }
    const referenceBoxRes = safeGet(context, 'referenceBox');
    const referenceInsetsRes = safeGet(context, 'referenceInsets');
    const varsRes = safeGet(context, 'vars');
    const resolvedCtx = {
      fontSize,
      rootFontSize,
      viewport,
      referenceBox: referenceBoxRes.ok ? referenceBoxRes.value : undefined,
      referenceInsets: referenceInsetsRes.ok ? referenceInsetsRes.value : undefined,
      vars: varsRes.ok ? varsRes.value : undefined,
    };
    const prepared = prepareSymbolicShape(clipPath, resolvedCtx);
    if (prepared === null) return null;
    const refPlan = kernelRefBoxPlan(clipPath, normalizedBox, context);
    if (refPlan === null) return null;
    const calcCtx = {
      parentFontSize: fontSize,
      rootFontSize,
      viewport: { width: viewport.width, height: viewport.height },
    };
    const clipRow = encodeKernelClipRow(prepared, refPlan.borderBox, calcCtx);
    if (clipRow === null) return null;
    const shape = runKernelClipBuild(clipRow, refPlan, fontSize, rootFontSize, viewport, prepared);
    if (shape === null) return null;
    try { context.refBoxUsed = refPlan.effective; } catch { /* probe stays empty */ }
    return shape;
  }

  return Object.freeze({
    abiVersion: CLIP_PATH_KERNEL_ABI_VERSION,
    abiV8: true,
    clipRefboxStrideU32: CLIP_PATH_KERNEL_REFBOX_STRIDE_U32,
    resolveClipPath(clipPath, box, ctx = {}) {
      try {
        return resolveViaKernel(clipPath, box, ctx);
      } catch {
        return null;
      }
    },
    resolveClipPathString(text, box, ctx = {}) {
      try {
        if (typeof text !== 'string') return null;
        const low = text.trim().toLowerCase();
        if (low === 'inherit' || low === 'none' || low === '') return null;
        const record = parseBasicClipPath(text, ctx);
        if (record === null) return null;
        return resolveViaKernel(record, box, ctx);
      } catch {
        return null;
      }
    },
    report() {
      return detectClipPathKernelAbiV8(source);
    },
  });
}

let activeClipPathKernel = null;

/**
 * Install an opt-in clip-path kernel adapter (see `createClipPathKernelAdapter`).
 * Passing null/undefined clears it. A prebuilt adapter object (callable
 * `resolveClipPath`) is installed as-is; any other value is treated as a raw
 * kernel source, feature-detected with `detectClipPathKernelAbiV8`, and when
 * the abi-v8 surface is unavailable the JS path stays active (`null`).
 * Returns the installed adapter or `null`.
 */
export function configureClipPathKernel(kernel) {
  if (kernel === null || kernel === undefined) {
    activeClipPathKernel = null;
    return null;
  }
  if (typeof kernel !== 'object' && typeof kernel !== 'function') {
    throw new TypeError('configureClipPathKernel: kernel must be an object');
  }
  if (typeof kernel.resolveClipPath === 'function') {
    activeClipPathKernel = kernel;
    return kernel;
  }
  const report = detectClipPathKernelAbiV8(kernel);
  if (!report.available) {
    activeClipPathKernel = null;
    return null;
  }
  const adapter = createClipPathKernelAdapter(kernel);
  activeClipPathKernel = adapter;
  return adapter;
}

/** Restore the JS oracle paths for every clip-path helper. */
export function clearClipPathKernel() {
  activeClipPathKernel = null;
}

/** The currently installed clip-path kernel adapter, or null (default). */
export function getClipPathKernel() {
  return activeClipPathKernel;
}
