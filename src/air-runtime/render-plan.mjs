/**
 * AIR runtime RenderPlan builder (pure functions; browser and host agnostic).
 *
 * `buildRenderPlan({ root, styleOf, layoutOf, fontGlyphsOf?, textRunsProvider?, resourceMap, sideTables, viewport,
 *   gradTableBuilder? })`
 * walks the virtual node tree in paint order and emits an ordered item list plus summary tables:
 *   - each element emits (1) optional shadow box, (2) background (gradient / texture / box) and border box,
 *     then (3) its descendants;
 *   - text nodes emit GLYPH items in the position of the text node. Providers may return runs/glyph arrays,
 *     M514 `emitGlyphQuads` quads (`{ x, y, w, h, u0, v0, u1, v1, color, pageIndex }`), or an M514
 *     `layoutText(options)` result (`{ lines, rect }`) which is converted into positioned glyphs;
 *   - child paint order: negative zIndex children (ascending, stable), then zIndex 0 in tree order,
 *     then positive zIndex children (ascending, stable);
 *   - IMG `object-fit` / `object-position`: when the resolved style declares an `objectFit`, the IMG
 *     TEXTURE_QUAD is sized and cropped to the concrete object size inside the content box. `fill` stretches
 *     the full resource UV over the content box; `contain` / `scale-down` fit the whole image inside without
 *     cropping; `cover` scales to cover and crops the overflow; `none` keeps the natural size centered by
 *     position. The resource's own `uvRect` anchors the math: full UV means `[0,0,1,1]`, an atlas sub-rect
 *     crops within that sub-rect and the emitted UV is re-mapped into it, so `packRenderPlan` stays valid.
 *     Natural dimensions come from the resource entry (`naturalWidth`/`naturalHeight`, then `width`/`height`)
 *     or the IMG node's `naturalWidth`/`naturalHeight` host readback. When no positive natural dimensions are
 *     known, or no `objectFit` is declared, emission is byte-identical to the legacy full-image quad on the
 *     element rect with the resource UV. Explicit fit geometry is additionally clipped to the content box
 *     (the emitted `clipRect` becomes the intersection with the parent clip) and the item records
 *     `objectFit`, `objectPosition` and `contentRect`; `plan.images` mirrors the emitted rect/UV.
 *     `objectPosition` follows the CSS Values 4 §8.3 `<position>` grammar (1/2/4 values; the
 *     three-value `<bg-position>` form is invalid here): one value names one axis (a
 *     `top`/`bottom` keyword names Y, everything else names X) and the other axis centers. In the
 *     keyword-only two-value form `left`/`right` claim X and `top`/`bottom` claim Y wherever they
 *     appear, so `center left` means x=left, y=center just like `left center`; once a
 *     length/percentage is present the two-value form is positional
 *     (`[left|center|right|<lp>] [top|center|bottom|<lp>]`), so `40px top` and `right 40%` are
 *     valid while `top 20px`, `bottom 10%` and `15px left` are not. The four-value form is two
 *     `<keyword> <offset>` groups, one per axis in either order (`left 10px top 20px`,
 *     `right 10% bottom 5%`), where the offset moves inward from its keyword edge and `center`
 *     cannot head a group. An unknown/garbage token, a duplicated explicit axis, or any other
 *     value outside this grammar invalidates the whole value and falls back to centered 50%/50%;
 *     array forms take the same token grammar and the `{ x, y }` form must name its own axis or
 *     the whole value also falls back to centered;
 *   - `backdrop-filter: blur(...)` (`style.backdropBlur` > 0, plain styles and style records alike): one
 *     `RENDER_KIND.BACKDROP_BLUR` item (role `'backdrop-blur'`) per element, emitted after that element's
 *     shadow, background/border and IMG image items and before its descendants, in the same paint order.
 *     Item contract: `bounds`/`rect` = element screen rect `[x, y, w, h]` (`bounds` is the same array
 *     value as `rect`), `blur`/`backdropBlur` = blur px, `radius`/`matrix` = element radius/transform,
 *     `color` = `[1, 1, 1, accumulatedOpacity]`, `opacity` = accumulated opacity, `extra` = `[blurPx, 0, 0, 0]`,
 *     `uvRect` = `[0, 0, 1, 1]`, plus `backdrop` (`{ blur, radius }`) metadata mirroring the same fields.
 *     `plan.backdropBlurs` mirrors `{ nodeId, itemIndex, bounds, rect, radius, blur, opacity }` per item.
 *     `packRenderPlan` maps the item like any texture kind (`aParams = [BACKDROP_BLUR, page, -1, flags]`,
 *     `aExtra = [blurPx, 0, 0, 0]`) when packed directly; renderer draw input must use `createDrawRenderPlan`
 *     (runtime does) so `air-render` never draws a `BACKDROP_BLUR` instance. The M548 composite pass consumes
 *     the full `plan.items` / `plan.backdropBlurs` and samples/refines the backdrop on the framebuffer.
 *
 * Coordinates: `layoutOf(node)` and text providers report in layout logical pixels; every emitted rect is
 * converted to screen logical pixels with `viewport.scrollX/scrollY` subtracted. Rect arrays are [x, y, w, h].
 *
 * Style input: `styleOf(node)` may return either a frozen style contract record
 * (`{ f32, u32 }` shared view, an ArrayBuffer or a typed view of STYLE_STRIDE_U32 words) or a plain resolved
 * style object `{ bgColor, color, borderColor, borderWidth(s), radius, opacity, zIndex, display, visibility,
 * overflowX/overflowY, transform/transformRef, shadow/shadowRef, gradient/gradRef, bgImage/bgImageResId, ... }`.
 *
 * Font-family lists: `parseFontFamilyName` stays the single-name helper (first family). `parseFontFamilyList`
 * reuses the air-font-stack CSS parser (quoted names, CSS escapes) with a lenient fallback for malformed
 * input; `parseFontFamilyList` / `resolveFontFamilyList` / `resolveFontFamilyCss` preserve the complete CSS
 * family chain, and normalized styles carry `fontFamily` (first name), `fontFamilyList` (`string[] | null`)
 * and `fontFamilyCss` (canonical complete CSS list or null) so runtime layout/font descriptors can forward
 * multi-family chains.
 *
 * Side tables: `sideTables = { shadow | shadows, transform | transforms, gradient | gradients }`; each table may be
 * an array, a Map (or `{ get(handle) }`), a plain object keyed by handle, or a resolver function.
 * Handle refs that are already inline objects are used directly. `auxHandle` in packed instances is the numeric
 * handle index, or -1 when none / inline.
 *
 * Box extras (`resolver.getBoxExtras(node)` shape: `{ objectFit, objectPosition, clipPath, filter, backdropFilter,
 * fontVariantNumeric, animation, transition }`): `buildRenderPlan` accepts an optional `boxExtrasOf(node)` (alias
 * `getBoxExtras`) provider, called at most once per node per plan. The record feeds
 * `normalizeStyle(raw, sideTables, extras)`:
 *   - `objectFit` / `objectPosition`: extras supply normalized style fields when the raw style has no valid
 *     explicit `objectFit` AND the extras record carries a non-default fit declaration (`objectFit !== 'fill'`
 *     or `objectPosition !== '50% 50%'`). `getBoxExtras` returns a non-null record for any of the eight
 *     longhands (including inherited `font-variant-numeric`, `clip-path: none`, etc.) with the resolver
 *     default `objectFit: 'fill'`; that default-only form is never adopted, so unrelated extras leave legacy
 *     IMG sizing/clipping untouched. Non-default fit values (for example `object-fit: contain`) drive the M544
 *     object-fit geometry and content-box clipping as before.
 *   - `backdropFilter`: parsed `blur(...)` entries derive `style.backdropBlur` as the root sum of squares of the
 *     blur radii (`blur(8px)` = 8, `blur(3px) blur(4px)` = 5; non-blur chains or `[]` derive 0); a positive
 *     `backdropBlur` emits the M544 BACKDROP_BLUR item and `plan.backdropBlurs` mirror when no explicit raw
 *     `backdropBlur`/slot overrides an empty filter chain.
 *   - `clipPath` (structured object or null), `filter` / `backdropFilter` (cloned parsed function chains),
 *     `fontVariantNumeric` (keyword array or null), `animation` / `transition` (verbatim strings or null) are
 *     carried on every normalized style. Default-only metadata is dropped: an extras/raw `fontVariantNumeric`
 *     of exactly `['normal']` normalizes to null. Emitted element items expose the meaningful ones as metadata:
 *     `clipPath`, `filter`, `backdropFilter`, `fontVariantNumeric`. `clipPath` is the CSS clip-path value,
 *     distinct from the `clipRect` scissor rectangle. Absent/empty/default-only extras add no item fields.
 *
 * `normalizeStyle(raw, sideTables, extras)` accepts an optional pre-fetched extras record directly.
 * Family-list fields win on pre-normalized input: a non-empty `fontFamilyList` (or `fontFamilyCss` when
 * the list field is absent/empty) supplies the chain, `fontFamily` only supplies the list when both are
 * absent and its parsed first name otherwise derives from the preserved list, so normalizing an
 * already-normalized style keeps the complete chain.
 *
 * Renderer draw views: `RENDER_KIND.BACKDROP_BLUR` items are composite-pass inputs (`plan.items` /
 * `plan.backdropBlurs`), not textured draws. `createDrawRenderPlan(plan)` returns `plan` unchanged when no
 * backdrop-blur item exists and otherwise returns a draw view whose `items`, `boxes`, `textRuns`, `images`,
 * `itemCount` and `texturePages` exclude them (indices remapped) while keeping the full `backdropBlurs`
 * mirror; `air-runtime` packs and hands this view to the renderer while composite receives the full plan.
 *
 * Instance packing: `packRenderPlan(plan, { writeInstance? })` produces one 40-float instance per item, aligned to
 * `air-contracts/instance-layout.mjs` and the WebGL2 shader slot contract (ADR-026):
 *   aPosSize=[x,y,w,h] | aMatLoc1=[a,b,c,d] aMatLoc2=[tx,ty,0,0] | aRadius=[tl,tr,br,bl]
 *   aColor=non-premultiplied RGBA 0..1 | aParams=[kind, texOrAtlasPage, auxHandle, flags]
 *   aExtra=[slot0, slot1, slot2, slot3]:
 *     BOX / border: [borderWidth, 0, 0, 0];
 *     BOX + OUTER_SHADOW / INSET_SHADOW flag: [blur, spread, offsetX, offsetY] on the unexpanded element rect;
 *     LINEAR_GRAD: [angleDeg, stopBase, stopCount, borderWidth];
 *     RADIAL_GRAD: [rx, ry, centerX, centerY] with aUVRect=[stopBase, stopCount, 0, 0];
 *     BACKDROP_BLUR: [blurPx, 0, 0, 0] (aUVRect carries the backdrop UV, full-image by default);
 *     other texture kinds (TEXTURE_QUAD / GLYPH / ...): unused, zeros.
 *   aBorderColor=RGBA 0..1 | aClipRect=[x,y,w,h] or [0,0,-1,0] when unclipped | aUVRect=[u0,v0,u1,v1].
 * Gradient stops are laid out in `plan.gradTable` (packed into `packed.gradTable`): 2 texels (8 floats) per stop,
 * `[r,g,b,a]` followed by `[pos,0,0,0]`, matching the shader `uGradTable` contract. Stop alpha is scaled by the
 * element's accumulated opacity (the shader reads gradient color exclusively from `uGradTable`). Passing a
 * shared `gradTableBuilder` (see `createGradientTableBuilder`) reuses the backing `Float32Array` and descriptor
 * identity across frames and bumps `version` only when stop data changes; plans without gradients emit
 * `gradTable: null` so renderers bind their default table instead of allocating/uploads.
 */
import {
  AUX_NONE,
  BORDER_STYLE,
  DISPLAY,
  OVERFLOW,
  STYLE_STRIDE_U32,
  STYLE_U32,
  TEXT_ALIGN,
  TEXT_TRANSFORM,
  VISIBILITY,
  WHITE_SPACE,
  readStyleF32,
  readStyleI32,
  readStyleU32,
} from '../air-contracts/style-contract.mjs';
import { NODE_FLAGS } from '../air-contracts/abi.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
  writeInstance,
} from '../air-contracts/instance-layout.mjs';
import { parseFontFamilyList as parseCssFontFamilyList } from '../air-font-stack/index.mjs';

const IDENTITY_MATRIX = Object.freeze([1, 0, 0, 1, 0, 0]);
const DEFAULT_UV = Object.freeze([0, 0, 1, 1]);
const TRANSPARENT = Object.freeze([0, 0, 0, 0]);
const DEFAULT_COLOR = Object.freeze([0, 0, 0, 1]);
const ZERO4 = Object.freeze([0, 0, 0, 0]);
const NO_CLIP = Object.freeze([0, 0, -1, 0]);
const MAX_DEPTH = 512;

export const AIR_RUNTIME_GLYPHS_UNAVAILABLE = 'AIR_RUNTIME_GLYPHS_UNAVAILABLE';

export function createGlyphsUnavailableError(detail) {
  const error = new Error(`${AIR_RUNTIME_GLYPHS_UNAVAILABLE}: ${detail}`);
  error.code = AIR_RUNTIME_GLYPHS_UNAVAILABLE;
  return error;
}

export const INSTANCE_FLAGS = Object.freeze({
  NONE: 0,
  OUTER_SHADOW: 1,
  INSET_SHADOW: 2,
  ALPHA_FROM_R: 4,
  GRADIENT_REPEAT: 8,
  UV_FLIP_Y: 16,
});

const GRADIENT_TABLE_TEXELS_PER_STOP = 2;
const GRADIENT_TABLE_FLOATS_PER_STOP = 8;
const GRADIENT_TABLE_MAX_STOPS = 64;
const GRADIENT_TABLE_INITIAL_TEXELS = 16;

const OVERFLOW_BY_NAME = Object.freeze({
  visible: OVERFLOW.VISIBLE,
  hidden: OVERFLOW.HIDDEN,
  scroll: OVERFLOW.SCROLL,
  auto: OVERFLOW.AUTO,
  clip: OVERFLOW.CLIP,
});

const DISPLAY_BY_NAME = Object.freeze({
  none: DISPLAY.NONE,
  block: DISPLAY.BLOCK,
  inline: DISPLAY.INLINE,
  'inline-block': DISPLAY.INLINE_BLOCK,
  flex: DISPLAY.FLEX,
  'inline-flex': DISPLAY.INLINE_FLEX,
  grid: DISPLAY.GRID,
  'inline-grid': DISPLAY.INLINE_GRID,
  contents: DISPLAY.CONTENTS,
});

const VISIBILITY_BY_NAME = Object.freeze({
  visible: VISIBILITY.VISIBLE,
  hidden: VISIBILITY.HIDDEN,
  collapse: VISIBILITY.COLLAPSE,
});

const BORDER_STYLE_BY_NAME = Object.freeze({
  none: BORDER_STYLE.NONE,
  solid: BORDER_STYLE.SOLID,
  dashed: BORDER_STYLE.DASHED,
  dotted: BORDER_STYLE.DOTTED,
});

export const OBJECT_FIT = Object.freeze({
  FILL: 'fill',
  CONTAIN: 'contain',
  COVER: 'cover',
  NONE: 'none',
  SCALE_DOWN: 'scale-down',
});

const OBJECT_FIT_BY_NAME = Object.freeze({
  fill: OBJECT_FIT.FILL,
  contain: OBJECT_FIT.CONTAIN,
  cover: OBJECT_FIT.COVER,
  none: OBJECT_FIT.NONE,
  'scale-down': OBJECT_FIT.SCALE_DOWN,
  scaledown: OBJECT_FIT.SCALE_DOWN,
});

function normalizeObjectFit(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(OBJECT_FIT_BY_NAME, key) ? OBJECT_FIT_BY_NAME[key] : null;
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp01(value) {
  if (!(typeof value === 'number') || Number.isNaN(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function enumFrom(value, map, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const key = value.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(map, key)) return map[key];
  }
  return fallback;
}

// Maps an enum value (number) or CSS keyword string back to its lowercase CSS keyword (`pre-wrap`, `center`, ...).
function enumKeyName(value, enumTable, fallback) {
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    for (const key of Object.keys(enumTable)) {
      const name = key.toLowerCase();
      if (name === t || name.replace(/_/g, '-') === t) return name.replace(/_/g, '-');
    }
    return fallback;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const n = Math.trunc(value);
    for (const key of Object.keys(enumTable)) {
      if (enumTable[key] === n) return key.toLowerCase().replace(/_/g, '-');
    }
  }
  return fallback;
}

function normalizeFontWeight(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    if (t === 'normal') return 400;
    if (t === 'bold' || t === 'bolder') return 700;
    if (t === 'lighter') return 300;
    const n = Number(t);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 400;
}

function parseLineHeightValue(value, fontSize) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    if (!t || t === 'normal') return 0;
    const px = /^([+-]?(?:\d+\.?\d*|\.\d+))px$/.exec(t);
    if (px) {
      const v = Number(px[1]);
      return Number.isFinite(v) && v > 0 ? v : 0;
    }
    const n = Number(t);
    if (Number.isFinite(n) && n > 0) return n <= 4 ? n * fontSize : n;
  }
  return 0;
}

function firstDefinedValue(values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return null;
}

function exactInt(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  return fallback;
}

/**
 * Pure: normalize [x, y, w, h] from an array, typed view, or `{x,y,width,height}` / `{left,top,w,h}` object.
 * Returns `{ x, y, w, h }` or null when any component is not finite.
 */
export function normalizeRect(raw) {
  if (!raw) return null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 4) return null;
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    const w = Number(raw[2]);
    const h = Number(raw[3]);
    if (![x, y, w, h].every(Number.isFinite)) return null;
    return { x, y, w, h };
  }
  if (typeof raw === 'object') {
    const x = raw.x !== undefined ? raw.x : (raw.left !== undefined ? raw.left : raw[0]);
    const y = raw.y !== undefined ? raw.y : (raw.top !== undefined ? raw.top : raw[1]);
    const w = raw.width !== undefined ? raw.width : (raw.w !== undefined ? raw.w : raw[2]);
    const h = raw.height !== undefined ? raw.height : (raw.h !== undefined ? raw.h : raw[3]);
    if (![x, y, w, h].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    return { x, y, w, h };
  }
  return null;
}

/** Pure: normalize an RGBA color (arrays/typed views of 3-4 numbers or `{r,g,b,a}`) into clamped [r,g,b,a]. */
export function normalizeColor4(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback ? fallback.slice() : null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 3) return fallback ? fallback.slice() : null;
    const r = Number(raw[0]);
    const g = Number(raw[1]);
    const b = Number(raw[2]);
    const a = raw.length >= 4 ? Number(raw[3]) : 1;
    if (![r, g, b, a].every(Number.isFinite)) return fallback ? fallback.slice() : null;
    return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
  }
  if (typeof raw === 'object') {
    const r = raw.r !== undefined ? raw.r : raw.R;
    const g = raw.g !== undefined ? raw.g : raw.G;
    const b = raw.b !== undefined ? raw.b : raw.B;
    const a = raw.a !== undefined ? raw.a : (raw.A !== undefined ? raw.A : (raw.alpha !== undefined ? raw.alpha : 1));
    if (![r, g, b, a].every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return fallback ? fallback.slice() : null;
    }
    return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
  }
  return fallback ? fallback.slice() : null;
}

function normalizeUv(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw) && !ArrayBuffer.isView(raw)) {
    const u0 = Number(raw.u0);
    const v0 = Number(raw.v0);
    const u1 = Number(raw.u1);
    const v1 = Number(raw.v1);
    if ([u0, v0, u1, v1].every(Number.isFinite)) return [u0, v0, u1, v1];
    return null;
  }
  if (!(Array.isArray(raw) || ArrayBuffer.isView(raw)) || raw.length < 4) return null;
  const out = [];
  for (let i = 0; i < 4; i++) {
    const v = Number(raw[i]);
    if (!Number.isFinite(v)) return null;
    out.push(v);
  }
  return out;
}

function normalizeSides4(value, fallback) {
  if (value === undefined || value === null) return fallback.slice();
  if (typeof value === 'number') {
    const v = finiteOr(value, fallback[0]);
    return [v, v, v, v];
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length >= 4) {
      return [finiteOr(Number(value[0]), fallback[0]), finiteOr(Number(value[1]), fallback[1]), finiteOr(Number(value[2]), fallback[2]), finiteOr(Number(value[3]), fallback[3])];
    }
    if (value.length === 2) {
      const a = finiteOr(Number(value[0]), fallback[0]);
      const b = finiteOr(Number(value[1]), fallback[1]);
      return [a, b, a, b];
    }
    if (value.length === 1) {
      const a = finiteOr(Number(value[0]), fallback[0]);
      return [a, a, a, a];
    }
  }
  return fallback.slice();
}

function normalizeRadius(value) {
  if (value === undefined || value === null) return ZERO4.slice();
  if (typeof value === 'number') {
    const v = Math.max(0, finiteOr(value, 0));
    return [v, v, v, v];
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length >= 4) {
      return [0, 1, 2, 3].map((i) => Math.max(0, finiteOr(Number(value[i]), 0)));
    }
    if (value.length === 2) {
      const a = Math.max(0, finiteOr(Number(value[0]), 0));
      const b = Math.max(0, finiteOr(Number(value[1]), 0));
      return [a, b, a, b];
    }
    if (value.length === 1) {
      const a = Math.max(0, finiteOr(Number(value[0]), 0));
      return [a, a, a, a];
    }
  }
  return ZERO4.slice();
}

function normalizeMatrix(raw) {
  if (!raw) return null;
  let vals = null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    vals = raw;
  } else if (typeof raw === 'string') {
    const match = /^matrix\(([^)]*)\)$/.exec(raw.trim());
    if (match) vals = match[1].split(',').map((s) => Number(s.trim()));
  } else if (typeof raw === 'object') {
    if (raw.matrix !== undefined) return normalizeMatrix(raw.matrix);
    vals = [raw.a !== undefined ? raw.a : raw[0], raw.b !== undefined ? raw.b : raw[1], raw.c !== undefined ? raw.c : raw[2], raw.d !== undefined ? raw.d : raw[3], raw.tx !== undefined ? raw.tx : (raw.e !== undefined ? raw.e : raw[4]), raw.ty !== undefined ? raw.ty : (raw.f !== undefined ? raw.f : raw[5])];
  }
  if (!vals || vals.length !== 6) return null;
  const out = [];
  for (let i = 0; i < 6; i++) {
    const v = Number(vals[i]);
    if (!Number.isFinite(v)) return null;
    out.push(v);
  }
  return out;
}

function isStyleRecord(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (raw instanceof ArrayBuffer) return raw.byteLength >= STYLE_STRIDE_U32 * 4;
  if (ArrayBuffer.isView(raw)) return raw.byteLength >= STYLE_STRIDE_U32 * 4;
  return Boolean(raw.f32 && raw.u32 && typeof raw.f32.length === 'number');
}

function refValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && (!Number.isFinite(value) || value < 0 || value === AUX_NONE)) return null;
  return value;
}

function defaultNormalizedStyle() {
  return {
    bgColor: [0, 0, 0, 0],
    color: [0, 0, 0, 1],
    borderColor: [0, 0, 0, 1],
    borderWidths: [0, 0, 0, 0],
    borderWidth: 0,
    borderStyle: BORDER_STYLE.NONE,
    radius: [0, 0, 0, 0],
    opacity: 1,
    zIndex: 0,
    display: DISPLAY.BLOCK,
    visibility: VISIBILITY.VISIBLE,
    visibilityExplicit: false,
    overflowX: OVERFLOW.VISIBLE,
    overflowY: OVERFLOW.VISIBLE,
    transform: null,
    transformRef: null,
    shadowRef: null,
    gradRef: null,
    bgImageResId: null,
    objectFit: null,
    objectPosition: null,
    backdropBlur: 0,
    flags: 0,
    fontSize: 16,
    letterSpacing: 0,
    fontFamilyStrId: null,
    lineHeight: 0,
    fontWeight: 400,
    fontStyle: 'normal',
    fontFamily: null,
    fontFamilyList: null,
    fontFamilyCss: null,
    clipPath: null,
    filter: [],
    backdropFilter: [],
    fontVariantNumeric: null,
    animation: null,
    transition: null,
    whiteSpace: 'normal',
    textAlign: 'left',
    textTransform: 'none',
  };
}

function normalizeStyleRecord(record, sideTables, extras) {
  const f = (i) => readStyleF32(record, i);
  const u = (i) => readStyleU32(record, i);
  const i32 = (i) => readStyleI32(record, i);
  const borderWidths = [
    Math.max(0, finiteOr(f(STYLE_U32.BT), 0)),
    Math.max(0, finiteOr(f(STYLE_U32.BR), 0)),
    Math.max(0, finiteOr(f(STYLE_U32.BB), 0)),
    Math.max(0, finiteOr(f(STYLE_U32.BL), 0)),
  ];
  const fontFamilyStrId = refValue(u(STYLE_U32.FONT_FAMILY_STR_ID));
  const fontFamilyInfo = resolveFontFamilyInfo(sideTables, fontFamilyStrId);
  const boxFields = mergeBoxExtrasFields({
    objectFit: null,
    objectPositionRaw: null,
    backdropBlur: Math.max(0, finiteOr(f(STYLE_U32.BACKDROP_BLUR), 0)),
    clipPath: null,
    filter: null,
    backdropFilter: null,
    fontVariantNumeric: null,
    animation: null,
    transition: null,
  }, extras);
  return {
    bgColor: [clamp01(f(STYLE_U32.BG_COLOR_R)), clamp01(f(STYLE_U32.BG_COLOR_G)), clamp01(f(STYLE_U32.BG_COLOR_B)), clamp01(f(STYLE_U32.BG_COLOR_A))],
    color: [clamp01(f(STYLE_U32.COLOR_R)), clamp01(f(STYLE_U32.COLOR_G)), clamp01(f(STYLE_U32.COLOR_B)), clamp01(f(STYLE_U32.COLOR_A))],
    borderColor: [clamp01(f(STYLE_U32.BORDER_COLOR_R)), clamp01(f(STYLE_U32.BORDER_COLOR_G)), clamp01(f(STYLE_U32.BORDER_COLOR_B)), clamp01(f(STYLE_U32.BORDER_COLOR_A))],
    borderWidths,
    borderWidth: Math.max(borderWidths[0], borderWidths[1], borderWidths[2], borderWidths[3]),
    borderStyle: u(STYLE_U32.BORDER_STYLE),
    radius: [
      Math.max(0, finiteOr(f(STYLE_U32.RADIUS_TL), 0)),
      Math.max(0, finiteOr(f(STYLE_U32.RADIUS_TR), 0)),
      Math.max(0, finiteOr(f(STYLE_U32.RADIUS_BR), 0)),
      Math.max(0, finiteOr(f(STYLE_U32.RADIUS_BL), 0)),
    ],
    opacity: clamp01(f(STYLE_U32.OPACITY)),
    zIndex: i32(STYLE_U32.Z_INDEX),
    display: u(STYLE_U32.DISPLAY),
    visibility: u(STYLE_U32.VISIBILITY),
    visibilityExplicit: true,
    overflowX: u(STYLE_U32.OVERFLOW_X),
    overflowY: u(STYLE_U32.OVERFLOW_Y),
    transform: normalizeMatrix(refValue(u(STYLE_U32.TRANSFORM_REF))),
    transformRef: refValue(u(STYLE_U32.TRANSFORM_REF)),
    shadowRef: refValue(u(STYLE_U32.AUX_SHADOW_REF)),
    gradRef: refValue(u(STYLE_U32.GRAD_REF)),
    bgImageResId: refValue(u(STYLE_U32.BG_IMAGE_RES_ID)),
    objectFit: boxFields.objectFit,
    objectPosition: boxFields.objectPosition,
    backdropBlur: boxFields.backdropBlur,
    flags: u(STYLE_U32.FLAGS),
    fontSize: Math.max(0, finiteOr(f(STYLE_U32.FONT_SIZE), 16)),
    letterSpacing: finiteOr(f(STYLE_U32.LETTER_SPACING), 0),
    fontFamilyStrId,
    lineHeight: Math.max(0, finiteOr(f(STYLE_U32.LINE_HEIGHT), 0)),
    fontWeight: normalizeFontWeight(f(STYLE_U32.FONT_WEIGHT)),
    fontStyle: 'normal',
    fontFamily: fontFamilyInfo.name,
    fontFamilyList: fontFamilyInfo.list,
    fontFamilyCss: fontFamilyInfo.css,
    clipPath: boxFields.clipPath,
    filter: boxFields.filter,
    backdropFilter: boxFields.backdropFilter,
    fontVariantNumeric: boxFields.fontVariantNumeric,
    animation: boxFields.animation,
    transition: boxFields.transition,
    whiteSpace: enumKeyName(u(STYLE_U32.WHITE_SPACE), WHITE_SPACE, 'normal'),
    textAlign: enumKeyName(u(STYLE_U32.TEXT_ALIGN), TEXT_ALIGN, 'left'),
    textTransform: enumKeyName(u(STYLE_U32.TEXT_TRANSFORM), TEXT_TRANSFORM, 'none'),
  };
}

/**
 * Pure: normalize a plain resolved style object or a style contract record into a uniform descriptor.
 */
/**
 * Extracts the first family from a CSS `font-family` value (`"Times New Roman", serif` -> `Times New Roman`).
 * Single-name helper kept compatible; use `parseFontFamilyList` for the complete chain.
 */
export function parseFontFamilyName(value) {
  const names = parseFontFamilyList(value);
  return names && names.length > 0 ? names[0] : null;
}

function parseFontFamilyListLenient(text) {
  const names = [];
  let out = '';
  let quote = null;
  let tokenQuoted = false;
  const push = () => {
    const name = tokenQuoted ? out.trim() : out.replace(/\s+/g, ' ').trim();
    if (name.length > 0) names.push(name);
    out = '';
    tokenQuoted = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenQuoted = true;
      continue;
    }
    if (ch === ',') {
      push();
      continue;
    }
    out += ch;
  }
  push();
  return names.length > 0 ? names : null;
}

/**
 * Pure: parse a CSS `font-family` list into ordered family names, handling quoted names (commas and
 * escapes inside quotes are preserved) and collapsing unquoted whitespace. Delegates to the air-font-stack
 * CSS parser (CSS escapes such as `\26` decode) and falls back to the lenient scanner for malformed
 * values so previously accepted inputs keep parsing. Returns null for non-strings or empty lists.
 */
export function parseFontFamilyList(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  try {
    const parsed = parseCssFontFamilyList(text);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed.slice();
  } catch (_parseError) {
    // Fall through to the lenient scanner for malformed CSS values.
  }
  return parseFontFamilyListLenient(text);
}

function formatFontFamilyToken(name) {
  const value = String(name).trim();
  if (/^[A-Za-z_\u00A0-\uFFFF][A-Za-z0-9_\u00A0-\uFFFF-]*(?: [A-Za-z0-9_\u00A0-\uFFFF-]+)*$/.test(value)) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// Canonical CSS font-family list string from a list of names (or a raw CSS string).
export function formatFontFamilyList(names) {
  if (Array.isArray(names)) {
    const list = names
      .filter((name) => typeof name === 'string' && name.trim() !== '')
      .map((name) => formatFontFamilyToken(name));
    return list.length > 0 ? list.join(', ') : null;
  }
  const parsed = parseFontFamilyList(names);
  if (!parsed || parsed.length === 0) return null;
  return parsed.map(formatFontFamilyToken).join(', ');
}

function lookupFontFamilyValue(sideTables, ref) {
  if (!sideTables || typeof sideTables !== 'object') return undefined;
  for (const key of ['fontFamilies', 'fontFamily', 'families']) {
    const table = sideTables[key];
    if (table === undefined || table === null) continue;
    let value;
    if (typeof table === 'function') value = table(ref);
    else if (Array.isArray(table) || ArrayBuffer.isView(table)) value = table[ref];
    else if (typeof table.get === 'function') value = table.get(ref);
    else if (typeof table === 'object') value = table[ref];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

// Resolves an M513 `FONT_FAMILY_STR_ID` handle through `sideTables.fontFamilies` (array/Map/get/function/object).
export function resolveFontFamilyName(sideTables, ref) {
  if (ref === undefined || ref === null) return null;
  if (typeof ref === 'string') return parseFontFamilyName(ref);
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return null;
  const value = lookupFontFamilyValue(sideTables, ref);
  if (value === undefined) return null;
  return parseFontFamilyName(value);
}

/**
 * Resolves an M513 `FONT_FAMILY_STR_ID` handle (or raw CSS string/name array) into the complete family
 * name list. Null when the handle cannot be resolved or the value has no family names.
 */
export function resolveFontFamilyList(sideTables, ref) {
  if (ref === undefined || ref === null) return null;
  if (Array.isArray(ref)) return ref.filter((name) => typeof name === 'string' && name.trim() !== '').map((name) => name.trim());
  if (typeof ref === 'string') return parseFontFamilyList(ref);
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return null;
  const value = lookupFontFamilyValue(sideTables, ref);
  if (value === undefined) return null;
  return parseFontFamilyList(typeof value === 'string' ? value : String(value));
}

/**
 * Resolves an M513 `FONT_FAMILY_STR_ID` handle (or raw CSS string/name array) into the canonical complete
 * CSS family list string (e.g. `Arial, sans-serif`). Null when unresolved/empty.
 */
export function resolveFontFamilyCss(sideTables, ref) {
  const names = resolveFontFamilyList(sideTables, ref);
  return names && names.length > 0 ? formatFontFamilyList(names) : null;
}

function resolveFontFamilyInfo(sideTables, ref) {
  const empty = { name: null, list: null, css: null };
  if (ref === undefined || ref === null) return empty;
  if (typeof ref === 'string' || Array.isArray(ref)) {
    const list = resolveFontFamilyList(null, ref);
    return {
      name: list && list.length > 0 ? list[0] : (typeof ref === 'string' ? parseFontFamilyName(ref) : null),
      list,
      css: list && list.length > 0 ? formatFontFamilyList(list) : null,
    };
  }
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return empty;
  const value = lookupFontFamilyValue(sideTables, ref);
  if (typeof value !== 'string') return empty;
  const list = parseFontFamilyList(value);
  return {
    name: parseFontFamilyName(value),
    list,
    css: list && list.length > 0 ? formatFontFamilyList(list) : null,
  };
}

function positiveFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

// Natural size for object-fit math: resource entry fields first, then the IMG host readback (`naturalWidth`).
function naturalSizeOf(resource, node) {
  const fromResource = resource && typeof resource === 'object'
    ? [
      positiveFinite(resource.naturalWidth) || positiveFinite(resource.width),
      positiveFinite(resource.naturalHeight) || positiveFinite(resource.height),
    ]
    : [null, null];
  const fromNode = node && typeof node === 'object'
    ? [positiveFinite(node.naturalWidth), positiveFinite(node.naturalHeight)]
    : [null, null];
  const width = fromResource[0] !== null ? fromResource[0] : fromNode[0];
  const height = fromResource[1] !== null ? fromResource[1] : fromNode[1];
  if (width === null || height === null || !(width > 0) || !(height > 0)) return null;
  return { width, height };
}

// One axis of CSS `object-position`: a percentage resolves against (content - concrete) so 50% centers and
// 100% aligns the far edge; a px length offsets from the content-box start. Keywords map to 0%/50%/100%.
function parseObjectPositionToken(token, axis) {
  const t = token.trim().toLowerCase();
  if (!t) return null;
  if (axis === 'x' && (t === 'left' || t === 'start')) return { percent: 0 };
  if (axis === 'x' && (t === 'right' || t === 'end')) return { percent: 1 };
  if (axis === 'y' && (t === 'top' || t === 'start')) return { percent: 0 };
  if (axis === 'y' && (t === 'bottom' || t === 'end')) return { percent: 1 };
  if (t === 'center') return { percent: 0.5 };
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(t);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return match[2] === '%' || match[2] === undefined ? { percent: value / 100 } : { px: value };
}

function classifyObjectPositionToken(token) {
  if (token === 'left' || token === 'right') return 'x';
  if (token === 'top' || token === 'bottom') return 'y';
  if (token === 'center' || token === 'start' || token === 'end') return 'flex';
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|%)?$/.test(token)) return 'len';
  return 'unknown';
}

function specToOffset(spec, free) {
  const percent = spec && spec.percent !== undefined && spec.percent !== null ? spec.percent : 0;
  const px = spec && spec.px !== undefined && spec.px !== null ? spec.px : 0;
  return percent * free + px;
}

function offsetsFromPositionSpecs(xSpec, ySpec, contentW, contentH, concreteW, concreteH) {
  return {
    x: xSpec ? specToOffset(xSpec, contentW - concreteW) : (contentW - concreteW) / 2,
    y: ySpec ? specToOffset(ySpec, contentH - concreteH) : (contentH - concreteH) / 2,
  };
}

// `<keyword> <offset>` group of the 3/4-value forms: the offset moves inward from the keyword edge,
// so `right 10px` leaves a 10px gap at the right edge and `right 10%` sits 10% of the free space from it.
function keywordOffsetSpec(keyword, axis, offsetToken) {
  const offset = parseObjectPositionToken(offsetToken, axis);
  if (!offset) return null;
  const base = parseObjectPositionToken(keyword, axis);
  const fromEnd = base !== null && base.percent === 1;
  if (offset.percent !== undefined) return { percent: fromEnd ? 1 - offset.percent : offset.percent };
  return fromEnd ? { percent: 1, px: -offset.px } : { px: offset.px };
}

// CSS Values 4 §8.3 `<position-two>`: with no length/percentage both values are keywords and
// `left`/`right` claim X while `top`/`bottom` claim Y in either order (`center left` is
// `left center`); `center`/`start`/`end` fill the remaining axis in order. As soon as a
// length/percentage appears the form is positional — `[left|center|right|<lp>] [top|center|bottom|<lp>]` —
// so `40px top` and `right 40%` are valid but `top 20px`, `bottom 10%` and `15px left` are not.
function positionTwoValueSpecs(tokens) {
  const classes = tokens.map((token) => classifyObjectPositionToken(token));
  if (classes[0] !== 'len' && classes[1] !== 'len') {
    let xSpec = null;
    let ySpec = null;
    for (let i = 0; i < tokens.length; i++) {
      if (classes[i] === 'x') {
        if (xSpec !== null) return null;
        xSpec = parseObjectPositionToken(tokens[i], 'x');
      } else if (classes[i] === 'y') {
        if (ySpec !== null) return null;
        ySpec = parseObjectPositionToken(tokens[i], 'y');
      }
    }
    for (let i = 0; i < tokens.length; i++) {
      if (classes[i] !== 'flex') continue;
      if (xSpec === null) xSpec = parseObjectPositionToken(tokens[i], 'x');
      else if (ySpec === null) ySpec = parseObjectPositionToken(tokens[i], 'y');
      else return null;
    }
    return { xSpec, ySpec };
  }
  if (classes[0] === 'y' || classes[1] === 'x') return null;
  return { xSpec: parseObjectPositionToken(tokens[0], 'x'), ySpec: parseObjectPositionToken(tokens[1], 'y') };
}

// CSS Values 4 §8.3 `<position-four>`: two `<edge keyword> <offset>` groups, one for each axis,
// in either order; the offset moves inward from its keyword edge. `center` takes no offset and
// cannot head a group. There is no three-value form in `<position>` (that is `<bg-position>`).
function positionFourValueSpecs(tokens) {
  const groups = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const keyword = tokens[i];
    const cls = classifyObjectPositionToken(keyword);
    if ((cls !== 'x' && cls !== 'y' && cls !== 'flex') || keyword === 'center') return null;
    if (classifyObjectPositionToken(tokens[i + 1]) !== 'len') return null;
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

// CSS Values 4 §8.3 `<position>` token grammar (1/2/4 values only; CSS Images 3 gives
// `object-position` the `<position>` type, not `<bg-position>`). An unknown token anywhere
// invalidates the whole value, as do a duplicated explicit axis and a three-value form;
// callers fall back to centered 50%/50% (the CSS initial value) on null specs.
function positionTokenSequenceSpecs(tokens) {
  if (tokens.length === 0) return null;
  if (tokens.some((token) => classifyObjectPositionToken(token) === 'unknown')) return null;
  if (tokens.length === 1) {
    const token = tokens[0];
    if (classifyObjectPositionToken(token) === 'y') return { xSpec: null, ySpec: parseObjectPositionToken(token, 'y') };
    return { xSpec: parseObjectPositionToken(token, 'x'), ySpec: null };
  }
  if (tokens.length === 2) return positionTwoValueSpecs(tokens);
  if (tokens.length === 4) return positionFourValueSpecs(tokens);
  return null;
}

function objectPositionOffsets(raw, contentW, contentH, concreteW, concreteH) {
  const fallback = { x: (contentW - concreteW) / 2, y: (contentH - concreteH) / 2 };
  if (raw === undefined || raw === null) return fallback;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const tokens = Array.from(raw, (value) => (value === undefined || value === null ? '' : String(value).trim().toLowerCase()));
    const specs = positionTokenSequenceSpecs(tokens);
    return specs ? offsetsFromPositionSpecs(specs.xSpec, specs.ySpec, contentW, contentH, concreteW, concreteH) : fallback;
  }
  if (typeof raw === 'object') {
    const xRaw = raw.x !== undefined ? raw.x : raw[0];
    const yRaw = raw.y !== undefined ? raw.y : raw[1];
    let xSpec = null;
    let ySpec = null;
    if (xRaw !== undefined && xRaw !== null) {
      xSpec = parseObjectPositionToken(String(xRaw), 'x');
      if (xSpec === null) return fallback;
    }
    if (yRaw !== undefined && yRaw !== null) {
      ySpec = parseObjectPositionToken(String(yRaw), 'y');
      if (ySpec === null) return fallback;
    }
    return offsetsFromPositionSpecs(xSpec, ySpec, contentW, contentH, concreteW, concreteH);
  }
  if (typeof raw !== 'string') return fallback;
  const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return fallback;
  const specs = positionTokenSequenceSpecs(tokens);
  return specs ? offsetsFromPositionSpecs(specs.xSpec, specs.ySpec, contentW, contentH, concreteW, concreteH) : fallback;
}

/**
 * Pure: resolve an IMG element's concrete object size, content-box offset and cropped UV for an
 * `object-fit` mode. `contentRect`/`rect` are layout `{x,y,w,h}` boxes; `resourceUv` anchors the math
 * (full image `[0,0,1,1]` or an atlas sub-rect). Returns null when dimensions are unknown so callers can
 * fall back to the legacy full-image quad. The emitted UV is always mapped back into `resourceUv`.
 */
export function resolveObjectFitGeometry(input = {}) {
  const fit = normalizeObjectFit(input.fit !== undefined ? input.fit : input.objectFit);
  if (fit === null) return null;
  const content = normalizeRect(input.contentRect);
  const natural = input.natural && typeof input.natural === 'object'
    ? { width: positiveFinite(input.natural.width), height: positiveFinite(input.natural.height) }
    : null;
  if (!content || !natural || natural.width === null || natural.height === null) return null;
  if (!(content.w > 0) || !(content.h > 0)) return null;
  const resourceUv = normalizeUv(input.resourceUv) || DEFAULT_UV.slice();
  const uSpan = resourceUv[2] - resourceUv[0];
  const vSpan = resourceUv[3] - resourceUv[1];
  let concreteW;
  let concreteH;
  if (fit === OBJECT_FIT.FILL) {
    concreteW = content.w;
    concreteH = content.h;
  } else if (fit === OBJECT_FIT.NONE) {
    concreteW = natural.width;
    concreteH = natural.height;
  } else if (fit === OBJECT_FIT.CONTAIN) {
    const scale = Math.min(content.w / natural.width, content.h / natural.height);
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  } else if (fit === OBJECT_FIT.SCALE_DOWN) {
    const scale = Math.min(1, Math.min(content.w / natural.width, content.h / natural.height));
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  } else {
    const scale = Math.max(content.w / natural.width, content.h / natural.height);
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  }
  const offsets = objectPositionOffsets(input.position, content.w, content.h, concreteW, concreteH);
  const x = content.x + offsets.x;
  const y = content.y + offsets.y;
  const cropLeft = Math.max(0, content.x - x);
  const cropTop = Math.max(0, content.y - y);
  const cropRight = Math.max(0, x + concreteW - (content.x + content.w));
  const cropBottom = Math.max(0, y + concreteH - (content.y + content.h));
  const visibleW = Math.max(0, concreteW - cropLeft - cropRight);
  const visibleH = Math.max(0, concreteH - cropTop - cropBottom);
  const fracX0 = concreteW > 0 ? cropLeft / concreteW : 0;
  const fracY0 = concreteH > 0 ? cropTop / concreteH : 0;
  const fracX1 = concreteW > 0 ? (cropLeft + visibleW) / concreteW : 1;
  const fracY1 = concreteH > 0 ? (cropTop + visibleH) / concreteH : 1;
  return {
    fit,
    rect: { x: x + cropLeft, y: y + cropTop, w: visibleW, h: visibleH },
    concreteRect: { x, y, w: concreteW, h: concreteH },
    contentRect: { x: content.x, y: content.y, w: content.w, h: content.h },
    uvRect: [
      resourceUv[0] + fracX0 * uSpan,
      resourceUv[1] + fracY0 * vSpan,
      resourceUv[0] + fracX1 * uSpan,
      resourceUv[1] + fracY1 * vSpan,
    ],
    naturalSize: { width: natural.width, height: natural.height },
  };
}

function cloneExtraValue(value) {
  if (Array.isArray(value)) return value.map(cloneExtraValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cloneExtraValue(value[key]);
    return out;
  }
  return value;
}

function normalizeFilterChain(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    out.push(cloneExtraValue(entry));
  }
  return out;
}

/**
 * Pure: derive a backdrop blur radius (px) from a parsed CSS filter/backdrop-filter function chain
 * (`{ type: 'blur', value }` entries from air-style). Successive Gaussian blurs compose in variance,
 * so the equivalent single radius is the root sum of squares of the blur radii; non-blur entries are
 * ignored and an absent/non-blur chain yields 0.
 */
export function backdropBlurFromFilterChain(chain) {
  if (!Array.isArray(chain)) return 0;
  let sumSquares = 0;
  for (const fn of chain) {
    if (!fn || typeof fn !== 'object') continue;
    const type = fn.type !== undefined ? fn.type : fn.name;
    if (typeof type !== 'string' || type.trim().toLowerCase() !== 'blur') continue;
    const raw = fn.value !== undefined ? fn.value : (fn.radius !== undefined ? fn.radius : fn.px);
    const radius = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
    sumSquares += radius * radius;
  }
  return sumSquares > 0 ? Math.sqrt(sumSquares) : 0;
}

/**
 * Pure: normalize one `resolver.getBoxExtras(node)` side record into cloned, defaulted fields
 * (`{ objectFit, objectPosition, clipPath, filter, backdropFilter, fontVariantNumeric, animation, transition }`).
 * Returns null for non-objects. Invalid object-fit values become null; non-array filter chains become [].
 */
export function normalizeBoxExtras(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const objectFitRaw = raw.objectFit !== undefined ? raw.objectFit : raw.object_fit;
  const objectPositionRaw = raw.objectPosition !== undefined ? raw.objectPosition : raw.object_position;
  const fontVariantNumericRaw = raw.fontVariantNumeric !== undefined ? raw.fontVariantNumeric : raw.font_variant_numeric;
  return {
    objectFit: normalizeObjectFit(objectFitRaw),
    objectPosition: objectPositionRaw !== undefined && objectPositionRaw !== null ? cloneExtraValue(objectPositionRaw) : null,
    clipPath: raw.clipPath && typeof raw.clipPath === 'object' && !Array.isArray(raw.clipPath) ? cloneExtraValue(raw.clipPath) : null,
    filter: normalizeFilterChain(raw.filter),
    backdropFilter: normalizeFilterChain(raw.backdropFilter !== undefined ? raw.backdropFilter : raw.backdrop_filter),
    fontVariantNumeric: Array.isArray(fontVariantNumericRaw)
      ? fontVariantNumericRaw.filter((keyword) => typeof keyword === 'string')
      : null,
    animation: typeof raw.animation === 'string' ? raw.animation : null,
    transition: typeof raw.transition === 'string' ? raw.transition : null,
  };
}

const DEFAULT_OBJECT_FIT = 'fill';
const DEFAULT_OBJECT_POSITION = '50% 50%';

// `getBoxExtras` returns a record whenever any of the eight box-extras longhands applies and always reports
// the resolver default `objectFit: 'fill'` / `objectPosition: '50% 50%'`. Adopt extras object-fit geometry
// only when the record carries a non-default fit declaration so inherited font-variant-numeric, clip-path:
// none or other unrelated extras never flip an undeclared IMG out of its legacy border-box quad.
function extrasDeclaresObjectFit(box) {
  if (!box) return false;
  if (box.objectFit !== null && box.objectFit !== DEFAULT_OBJECT_FIT) return true;
  return box.objectPosition !== null && box.objectPosition !== DEFAULT_OBJECT_POSITION;
}

// Default-only `font-variant-numeric: normal` is the resolver default, not a meaningful declaration.
function meaningfulFontVariantNumeric(value) {
  if (!Array.isArray(value)) return null;
  const keywords = [];
  for (const keyword of value) {
    if (typeof keyword !== 'string') continue;
    const trimmed = keyword.trim();
    if (trimmed !== '') keywords.push(trimmed);
  }
  if (keywords.length === 0) return null;
  if (keywords.length === 1 && keywords[0] === 'normal') return null;
  return keywords;
}

function mergeBoxExtrasFields(explicit, extras) {
  const box = normalizeBoxExtras(extras);
  let objectFit = explicit.objectFit !== undefined ? explicit.objectFit : null;
  if (objectFit === null && box && box.objectFit !== null && extrasDeclaresObjectFit(box)) objectFit = box.objectFit;
  let positionRaw = explicit.objectPositionRaw;
  if ((positionRaw === undefined || positionRaw === null) && box && box.objectPosition !== null) positionRaw = box.objectPosition;
  const objectPosition = objectFit !== null && positionRaw !== undefined && positionRaw !== null
    ? cloneExtraValue(positionRaw)
    : null;
  let backdropBlur = Math.max(0, finiteOr(explicit.backdropBlur, 0));
  if (box && box.backdropFilter.length > 0) backdropBlur = backdropBlurFromFilterChain(box.backdropFilter);
  let clipPath = explicit.clipPath !== undefined ? explicit.clipPath : null;
  if (clipPath === null && box && box.clipPath !== null) clipPath = box.clipPath;
  let filter = explicit.filter !== undefined ? explicit.filter : null;
  if (filter === null && box) filter = box.filter;
  let backdropFilter = explicit.backdropFilter !== undefined ? explicit.backdropFilter : null;
  if (backdropFilter === null && box) backdropFilter = box.backdropFilter;
  let fontVariantNumeric = explicit.fontVariantNumeric !== undefined ? explicit.fontVariantNumeric : null;
  if (fontVariantNumeric === null && box) fontVariantNumeric = box.fontVariantNumeric;
  const animation = explicit.animation !== undefined && explicit.animation !== null
    ? explicit.animation
    : (box ? box.animation : null);
  const transition = explicit.transition !== undefined && explicit.transition !== null
    ? explicit.transition
    : (box ? box.transition : null);
  return {
    objectFit,
    objectPosition,
    backdropBlur,
    clipPath,
    filter: Array.isArray(filter) ? filter : [],
    backdropFilter: Array.isArray(backdropFilter) ? backdropFilter : [],
    fontVariantNumeric: meaningfulFontVariantNumeric(fontVariantNumeric),
    animation,
    transition,
  };
}

function explicitBoxFieldsFromStyle(s) {
  const objectPositionRaw = s.objectPosition !== undefined ? s.objectPosition : s.object_position;
  const fontVariantRaw = s.fontVariantNumeric !== undefined ? s.fontVariantNumeric : s.font_variant_numeric;
  return {
    objectFit: normalizeObjectFit(s.objectFit !== undefined ? s.objectFit : s.object_fit),
    objectPositionRaw: objectPositionRaw !== undefined && objectPositionRaw !== null ? cloneExtraValue(objectPositionRaw) : null,
    backdropBlur: Math.max(0, finiteOr(s.backdropBlur, 0)),
    clipPath: s.clipPath && typeof s.clipPath === 'object' && !Array.isArray(s.clipPath) ? cloneExtraValue(s.clipPath) : null,
    filter: Array.isArray(s.filter) ? normalizeFilterChain(s.filter) : null,
    backdropFilter: Array.isArray(s.backdropFilter) ? normalizeFilterChain(s.backdropFilter) : null,
    fontVariantNumeric: Array.isArray(fontVariantRaw) ? fontVariantRaw.filter((keyword) => typeof keyword === 'string') : null,
    animation: typeof s.animation === 'string' ? s.animation : null,
    transition: typeof s.transition === 'string' ? s.transition : null,
  };
}

export function normalizeStyle(raw, sideTables, extras) {
  if (!raw || typeof raw !== 'object') {
    const base = defaultNormalizedStyle();
    if (extras === undefined || extras === null) return base;
    const fields = mergeBoxExtrasFields({
      objectFit: null,
      objectPositionRaw: null,
      backdropBlur: 0,
      clipPath: null,
      filter: null,
      backdropFilter: null,
      fontVariantNumeric: null,
      animation: null,
      transition: null,
    }, extras);
    return { ...base, ...fields };
  }
  if (isStyleRecord(raw)) return normalizeStyleRecord(raw, sideTables, extras);
  const s = raw;
  const borderWidths = normalizeSides4(
    s.borderWidths !== undefined ? s.borderWidths : (s.borderWidth !== undefined ? s.borderWidth : [s.borderWidthTop, s.borderWidthRight, s.borderWidthBottom, s.borderWidthLeft]),
    ZERO4,
  ).map((v) => Math.max(0, v));
  const borderWidth = Math.max(borderWidths[0], borderWidths[1], borderWidths[2], borderWidths[3]);
  const borderStyle = s.borderStyle !== undefined
    ? enumFrom(s.borderStyle, BORDER_STYLE_BY_NAME, BORDER_STYLE.NONE)
    : (borderWidth > 0 ? BORDER_STYLE.SOLID : BORDER_STYLE.NONE);
  let transform = null;
  let transformRef = null;
  if (s.transform !== undefined && s.transform !== null) {
    transform = normalizeMatrix(s.transform);
    if (!transform && typeof s.transform === 'number') transformRef = refValue(s.transform);
  }
  if (s.transformRef !== undefined && s.transformRef !== null) {
    transformRef = refValue(s.transformRef);
  }
  const shadowRef = s.shadowRef !== undefined ? refValue(s.shadowRef) : refValue(s.shadow);
  const gradRef = s.gradRef !== undefined
    ? refValue(s.gradRef)
    : (s.gradientRef !== undefined ? refValue(s.gradientRef) : (s.gradient !== undefined ? refValue(s.gradient) : refValue(s.backgroundGradient)));
  const bgImageResId = s.bgImageResId !== undefined
    ? refValue(s.bgImageResId)
    : (s.backgroundImage !== undefined ? refValue(s.backgroundImage) : refValue(s.bgImage));
  const boxFields = mergeBoxExtrasFields(explicitBoxFieldsFromStyle(s), extras);
  const fontSize = Math.max(0, finiteOr(s.fontSize, 16));
  const fontFamilyStrId = refValue(s.fontFamilyStrId);
  const sideInfo = fontFamilyStrId !== null ? resolveFontFamilyInfo(sideTables, fontFamilyStrId) : { name: null, list: null, css: null };
  let plainName = null;
  let plainList = null;
  let plainCss = null;
  // Prefer complete family-list fields over the single-name `fontFamily` compat field: pre-normalized
  // styles carry `fontFamily` (first name) together with `fontFamilyList` / `fontFamilyCss`, and a second
  // normalization pass must not truncate the list back to the first family.
  if (Array.isArray(s.fontFamilyList)) {
    const names = s.fontFamilyList.filter((name) => typeof name === 'string' && name.trim() !== '').map((name) => name.trim());
    if (names.length > 0) plainList = names;
  }
  if (plainList === null && typeof s.fontFamilyCss === 'string') {
    const names = parseFontFamilyList(s.fontFamilyCss);
    if (names && names.length > 0) plainList = names;
  }
  if (typeof s.fontFamily === 'string') {
    if (plainList === null) {
      const names = parseFontFamilyList(s.fontFamily);
      if (names && names.length > 0) plainList = names;
    }
    if (plainList === null) plainName = parseFontFamilyName(s.fontFamily);
  }
  if (plainList !== null) {
    plainCss = formatFontFamilyList(plainList);
    plainName = plainList[0];
  }
  return {
    bgColor: normalizeColor4(s.bgColor !== undefined ? s.bgColor : (s.backgroundColor !== undefined ? s.backgroundColor : s.background), [0, 0, 0, 0]),
    color: normalizeColor4(s.color !== undefined ? s.color : s.textColor, DEFAULT_COLOR),
    borderColor: normalizeColor4(s.borderColor, [0, 0, 0, 1]),
    borderWidths,
    borderWidth,
    borderStyle,
    radius: normalizeRadius(s.radius !== undefined ? s.radius : s.borderRadius),
    opacity: clamp01(finiteOr(s.opacity, 1)),
    zIndex: exactInt(s.zIndex, 0),
    display: enumFrom(s.display, DISPLAY_BY_NAME, DISPLAY.BLOCK),
    visibility: enumFrom(s.visibility, VISIBILITY_BY_NAME, VISIBILITY.VISIBLE),
    visibilityExplicit: s.visibility !== undefined && s.visibility !== null,
    overflowX: enumFrom(s.overflowX !== undefined ? s.overflowX : s.overflow, OVERFLOW_BY_NAME, OVERFLOW.VISIBLE),
    overflowY: enumFrom(s.overflowY !== undefined ? s.overflowY : s.overflow, OVERFLOW_BY_NAME, OVERFLOW.VISIBLE),
    transform,
    transformRef,
    shadowRef,
    gradRef,
    bgImageResId,
    objectFit: boxFields.objectFit,
    objectPosition: boxFields.objectPosition,
    backdropBlur: boxFields.backdropBlur,
    flags: exactInt(s.flags, 0),
    fontSize,
    letterSpacing: finiteOr(s.letterSpacing, 0),
    fontFamilyStrId,
    lineHeight: parseLineHeightValue(s.lineHeight, fontSize),
    fontWeight: normalizeFontWeight(s.fontWeight),
    fontStyle: typeof s.fontStyle === 'string' && s.fontStyle.length > 0 ? s.fontStyle : 'normal',
    fontFamily: sideInfo.name || plainName,
    fontFamilyList: sideInfo.list || plainList,
    fontFamilyCss: sideInfo.css || plainCss,
    clipPath: boxFields.clipPath,
    filter: boxFields.filter,
    backdropFilter: boxFields.backdropFilter,
    fontVariantNumeric: boxFields.fontVariantNumeric,
    animation: boxFields.animation,
    transition: boxFields.transition,
    whiteSpace: enumKeyName(s.whiteSpace, WHITE_SPACE, 'normal'),
    textAlign: enumKeyName(s.textAlign, TEXT_ALIGN, 'left'),
    textTransform: enumKeyName(s.textTransform, TEXT_TRANSFORM, 'none'),
  };
}

/** Pure: normalize a viewport descriptor; scroll offsets default to 0 and are subtracted from layout coords. */
export function normalizeViewport(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  return {
    width: Math.max(0, finiteOr(v.width, 0)),
    height: Math.max(0, finiteOr(v.height, 0)),
    scrollX: finiteOr(v.scrollX, 0),
    scrollY: finiteOr(v.scrollY, 0),
    dpr: finiteOr(v.dpr, 1),
  };
}

function resolveSideRef(sideTables, kind, ref) {
  if (ref === undefined || ref === null) return null;
  if (typeof ref === 'object') return ref;
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return null;
  if (!sideTables) return null;
  const keys = kind === 'gradient'
    ? ['gradient', 'gradients', 'grad']
    : (kind === 'shadow'
      ? ['shadow', 'shadows']
      : (kind === 'image' ? ['image', 'images', 'bgImage', 'bgImages'] : ['transform', 'transforms']));
  for (const key of keys) {
    const table = sideTables[key];
    if (table === undefined || table === null) continue;
    if (typeof table === 'function') {
      const value = table(ref);
      if (value !== undefined && value !== null) return value;
      continue;
    }
    if (Array.isArray(table) || ArrayBuffer.isView(table)) {
      const value = table[ref];
      if (value !== undefined && value !== null) return value;
      continue;
    }
    if (typeof table.get === 'function') {
      const value = table.get(ref);
      if (value !== undefined && value !== null) return value;
      continue;
    }
    if (typeof table === 'object' && Object.prototype.hasOwnProperty.call(table, ref)) {
      const value = table[ref];
      if (value !== undefined && value !== null) return value;
    }
  }
  return null;
}

function numericHandle(ref) {
  return typeof ref === 'number' && Number.isInteger(ref) && ref >= 0 && ref !== AUX_NONE ? ref : -1;
}

function normalizeShadowLayer(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const out = {
      x: finiteOr(Number(raw[0]), 0),
      y: finiteOr(Number(raw[1]), 0),
      blur: Math.max(0, finiteOr(Number(raw[2]), 0)),
      spread: finiteOr(Number(raw[3]), 0),
      color: normalizeColor4(raw[4], [0, 0, 0, 0.5]),
    };
    if (raw.inset === true) out.inset = true;
    return out;
  }
  const out = {
    x: finiteOr(raw.x !== undefined ? raw.x : raw.offsetX, 0),
    y: finiteOr(raw.y !== undefined ? raw.y : raw.offsetY, 0),
    blur: Math.max(0, finiteOr(raw.blur !== undefined ? raw.blur : raw.blurRadius, 0)),
    spread: finiteOr(raw.spread, 0),
    color: normalizeColor4(raw.color, [0, 0, 0, 0.5]),
  };
  if (raw.inset === true) out.inset = true;
  return out;
}

function normalizeShadowLayers(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const layer of list) {
    const shadow = normalizeShadowLayer(layer);
    if (shadow) out.push(shadow);
  }
  return out;
}

/**
 * Normalize a shadow side-table entry into a list of layers. Accepts:
 *   - a flat numeric tuple `[x, y, blur, spread, color]`;
 *   - an array of layer objects;
 *   - a flat layer object `{ x, y, blur, spread, color }` / `{ offsetX, offsetY, ... }`;
 *   - a grouped entry `{ boxShadow: [layer...], textShadow: [layer...] }`.
 */
function normalizeShadows(raw) {
  if (!raw || typeof raw !== 'object') return [];
  if (ArrayBuffer.isView(raw)) {
    const single = normalizeShadowLayer(raw);
    return single ? [single] : [];
  }
  if (Array.isArray(raw)) {
    if (raw.length > 0 && raw[0] && typeof raw[0] === 'object' && !Array.isArray(raw[0])) {
      return normalizeShadowLayers(raw);
    }
    const single = normalizeShadowLayer(raw);
    return single ? [single] : [];
  }
  if (Array.isArray(raw.boxShadow)) {
    const box = normalizeShadowLayers(raw.boxShadow);
    if (box.length > 0) return box;
  }
  if (Array.isArray(raw.textShadow)) {
    const text = normalizeShadowLayers(raw.textShadow);
    if (text.length > 0) return text;
  }
  if (raw.x === undefined && raw.y === undefined && raw.offsetX === undefined && raw.offsetY === undefined
    && raw.blur === undefined && raw.blurRadius === undefined && raw.spread === undefined && raw.color === undefined) {
    return [];
  }
  const single = normalizeShadowLayer(raw);
  return single ? [single] : [];
}

function readStopOffset(stop) {
  const raw = stop.offset !== undefined && stop.offset !== null
    ? stop.offset
    : (stop.position !== undefined && stop.position !== null
      ? stop.position
      : (stop.pos !== undefined && stop.pos !== null ? stop.pos : null));
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const pct = /^([+-]?(?:\d+\.?\d*|\.\d+))%$/.exec(trimmed);
    if (pct) {
      const v = Number(pct[1]) / 100;
      return Number.isFinite(v) ? v : null;
    }
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// CSS Images 3 §3.4.1: fill omitted stop positions by even distribution between the nearest
// specified neighbors (first -> 0, last -> 1), then clamp non-decreasing into [0, 1].
function resolveGradientStopOffsets(entries) {
  const n = entries.length;
  if (n === 0) return [];
  const pos = entries.map((e) => e.offset);
  if (n >= 2) {
    if (pos[0] === null || pos[0] === undefined) pos[0] = 0;
    if (pos[n - 1] === null || pos[n - 1] === undefined) pos[n - 1] = 1;
  } else if (pos[0] === null || pos[0] === undefined) {
    pos[0] = 0;
  }
  let last = null;
  for (let i = 0; i < n; i++) {
    if (pos[i] === null || pos[i] === undefined) continue;
    if (last !== null && pos[i] < last) pos[i] = last;
    last = pos[i];
  }
  let i = 0;
  while (i < n) {
    if (pos[i] !== null && pos[i] !== undefined) {
      i += 1;
      continue;
    }
    const start = i - 1;
    let end = i;
    while (end < n && (pos[end] === null || pos[end] === undefined)) end += 1;
    if (end >= n || start < 0) break;
    const p0 = pos[start];
    const p1 = pos[end];
    const span = end - start;
    for (let k = i; k < end; k++) pos[k] = p0 + ((p1 - p0) * (k - start)) / span;
    i = end;
  }
  let prev = 0;
  return entries.map((entry, index) => {
    let offset = clamp01(finiteOr(pos[index], 0));
    if (offset < prev) offset = prev;
    prev = offset;
    return { offset, color: entry.color };
  });
}

function optionalNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeGradient(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kindRaw = raw.kind !== undefined ? raw.kind : raw.type;
  const kind = kindRaw === 'radial' ? 'radial' : 'linear';
  const stopsRaw = Array.isArray(raw.stops) ? raw.stops : [];
  const entries = [];
  for (const stop of stopsRaw) {
    if (Array.isArray(stop) && stop.length >= 2) {
      const rawOffset = stop[0] === null || stop[0] === undefined ? null : Number(stop[0]);
      entries.push({ offset: Number.isFinite(rawOffset) ? rawOffset : null, color: normalizeColor4(stop[1], [0, 0, 0, 1]) });
    } else if (stop && typeof stop === 'object') {
      entries.push({ offset: readStopOffset(stop), color: normalizeColor4(stop.color, [0, 0, 0, 1]) });
    }
  }
  const stops = resolveGradientStopOffsets(entries);
  if (stops.length === 0) return null;
  const explicitRadius = typeof raw.radius === 'number' && Number.isFinite(raw.radius) && raw.radius > 0 ? raw.radius : null;
  return {
    kind,
    stops,
    angle: finiteOr(raw.angle !== null ? raw.angle : raw.angleDeg, finiteOr(raw.angleDeg, 180)),
    descriptor: typeof raw.descriptor === 'string' ? raw.descriptor : null,
    radius: explicitRadius,
    rx: optionalNumber(raw.rx),
    ry: optionalNumber(raw.ry),
    centerX: optionalNumber(raw.centerX !== undefined ? raw.centerX : raw.cx),
    centerY: optionalNumber(raw.centerY !== undefined ? raw.centerY : raw.cy),
    repeating: raw.repeating === true,
  };
}

// Parses a radial size/position length token (`50px`, `25%`, bare `0`); returns null for keywords/other units.
function parseRadialLength(token) {
  if (typeof token !== 'string') return null;
  const t = token.trim().toLowerCase();
  if (!t) return null;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(t);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return { value, percent: match[2] === '%' };
}

function radialAxisOffset(edge, offsetPx, size) {
  if (edge === 'right' || edge === 'bottom') return size / 2 - offsetPx;
  return offsetPx - size / 2;
}

// CSS Images 3 <position> for the `at ...` part: 1-4 tokens combining edge keywords, `center`, lengths and
// percentages, including the 4-token `<edge> <offset> <edge> <offset>` form (right/bottom measured from the far edge).
function parseRadialPosition(parts, w, h) {
  let horizontal = null;
  let vertical = null;
  let index = 0;
  const setHorizontal = (edge, spec) => {
    if (horizontal === null) horizontal = { edge, value: spec ? spec.value : 0, percent: spec ? spec.percent : false };
  };
  const setVertical = (edge, spec) => {
    if (vertical === null) vertical = { edge, value: spec ? spec.value : 0, percent: spec ? spec.percent : false };
  };
  const takeOffset = (edgeIndex) => {
    if (edgeIndex + 1 >= parts.length) return { spec: null, next: edgeIndex + 1 };
    const spec = parseRadialLength(parts[edgeIndex + 1]);
    if (!spec) return { spec: null, next: edgeIndex + 1 };
    return { spec, next: edgeIndex + 2 };
  };
  while (index < parts.length) {
    const token = parts[index];
    if (token === 'center') {
      index += 1;
      continue;
    }
    if (token === 'left' || token === 'right') {
      const took = takeOffset(index);
      setHorizontal(token, took.spec);
      index = took.next;
      continue;
    }
    if (token === 'top' || token === 'bottom') {
      const took = takeOffset(index);
      setVertical(token, took.spec);
      index = took.next;
      continue;
    }
    const spec = parseRadialLength(token);
    if (spec) {
      if (vertical === null && (horizontal !== null || index > 0)) setVertical('top', spec);
      else if (horizontal === null) setHorizontal('left', spec);
      else if (vertical === null) setVertical('top', spec);
    }
    index += 1;
  }
  let cx = 0;
  let cy = 0;
  if (horizontal) {
    const offsetPx = horizontal.percent ? (horizontal.value / 100) * w : horizontal.value;
    cx = radialAxisOffset(horizontal.edge, offsetPx, w);
  }
  if (vertical) {
    const offsetPx = vertical.percent ? (vertical.value / 100) * h : vertical.value;
    cy = radialAxisOffset(vertical.edge, offsetPx, h);
  }
  return { cx, cy };
}

// CSS Images 3 radial ending-shape geometry. Returns center offset from box center and ellipse radii (CSS px).
function radialGeometryOf(gradient, rect) {
  const w = Math.max(0, finiteOr(rect && rect.w, 0));
  const h = Math.max(0, finiteOr(rect && rect.h, 0));
  let centerX = gradient.centerX;
  let centerY = gradient.centerY;
  let shape = 'ellipse';
  let extent = 'farthest-corner';
  let descriptorRx = null;
  let descriptorRy = null;
  const descriptor = typeof gradient.descriptor === 'string' ? gradient.descriptor.trim().toLowerCase() : '';
  if (descriptor) {
    const atIndex = descriptor.search(/\bat\b/);
    const shapePart = atIndex >= 0 ? descriptor.slice(0, atIndex).trim() : descriptor;
    const positionPart = atIndex >= 0 ? descriptor.slice(atIndex + 2).trim() : '';
    const sizes = [];
    for (const tok of shapePart.split(/\s+/).filter(Boolean)) {
      if (tok === 'circle' || tok === 'ellipse') shape = tok;
      else if (tok === 'closest-side' || tok === 'farthest-side' || tok === 'closest-corner' || tok === 'farthest-corner') extent = tok;
      else {
        const spec = parseRadialLength(tok);
        if (spec) sizes.push(spec);
      }
    }
    if (sizes.length === 1) {
      const only = sizes[0];
      if (only.percent) {
        descriptorRx = (only.value / 100) * w;
        descriptorRy = (only.value / 100) * h;
      } else {
        descriptorRx = only.value;
        descriptorRy = only.value;
      }
    } else if (sizes.length >= 2) {
      const rxSpec = sizes[0];
      const rySpec = sizes[1];
      descriptorRx = rxSpec.percent ? (rxSpec.value / 100) * w : rxSpec.value;
      descriptorRy = rySpec.percent ? (rySpec.value / 100) * h : rySpec.value;
    }
    if (positionPart) {
      const position = parseRadialPosition(positionPart.split(/\s+/).filter(Boolean), w, h);
      if (centerX === null || centerX === undefined) centerX = position.cx;
      if (centerY === null || centerY === undefined) centerY = position.cy;
    }
  }
  const cx = centerX !== null && centerX !== undefined ? finiteOr(centerX, 0) : 0;
  const cy = centerY !== null && centerY !== undefined ? finiteOr(centerY, 0) : 0;
  const dxLeft = Math.max(0, w / 2 + cx);
  const dxRight = Math.max(0, w / 2 - cx);
  const dyTop = Math.max(0, h / 2 + cy);
  const dyBottom = Math.max(0, h / 2 - cy);
  let rx = gradient.rx;
  let ry = gradient.ry;
  if ((rx === null || rx === undefined) && (ry === null || ry === undefined) && gradient.radius !== null && gradient.radius !== undefined) {
    rx = gradient.radius;
    ry = gradient.radius;
  }
  if (rx === null || rx === undefined) rx = descriptorRx;
  if (ry === null || ry === undefined) ry = descriptorRy;
  if (rx === null || ry === null) {
    let computedX;
    let computedY;
    if (shape === 'circle') {
      let r;
      if (extent === 'closest-side') {
        r = Math.min(dxLeft, dxRight, dyTop, dyBottom);
      } else if (extent === 'farthest-side') {
        r = Math.max(dxLeft, dxRight, dyTop, dyBottom);
      } else {
        const corners = [Math.hypot(dxLeft, dyTop), Math.hypot(dxLeft, dyBottom), Math.hypot(dxRight, dyTop), Math.hypot(dxRight, dyBottom)];
        r = extent === 'closest-corner' ? Math.min.apply(null, corners) : Math.max.apply(null, corners);
      }
      computedX = r;
      computedY = r;
    } else if (extent === 'closest-side') {
      computedX = Math.min(dxLeft, dxRight);
      computedY = Math.min(dyTop, dyBottom);
    } else if (extent === 'farthest-side') {
      computedX = Math.max(dxLeft, dxRight);
      computedY = Math.max(dyTop, dyBottom);
    } else {
      const baseRx = extent === 'closest-corner' ? Math.min(dxLeft, dxRight) : Math.max(dxLeft, dxRight);
      const baseRy = extent === 'closest-corner' ? Math.min(dyTop, dyBottom) : Math.max(dyTop, dyBottom);
      const sRx = baseRx > 0 ? baseRx : 1;
      const sRy = baseRy > 0 ? baseRy : 1;
      const scales = [[dxLeft, dyTop], [dxLeft, dyBottom], [dxRight, dyTop], [dxRight, dyBottom]]
        .map((pair) => Math.hypot(pair[0] / sRx, pair[1] / sRy));
      const k = extent === 'closest-corner' ? Math.min.apply(null, scales) : Math.max.apply(null, scales);
      computedX = baseRx * k;
      computedY = baseRy * k;
    }
    if (rx === null) rx = computedX;
    if (ry === null) ry = computedY;
  }
  return {
    rx: Math.max(finiteOr(rx, 0), 0.0001),
    ry: Math.max(finiteOr(ry, 0), 0.0001),
    cx,
    cy,
  };
}

function gradientStopsKey(stops) {
  const parts = new Array(stops.length);
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i];
    parts[i] = `${s.offset}:${s.color[0]},${s.color[1]},${s.color[2]},${s.color[3]}`;
  }
  return parts.join('|');
}

function nextPowerOfTwo(value) {
  let p = 1;
  const n = Math.max(1, Math.ceil(Number(value) || 1));
  while (p < n && p < 0x40000000) p *= 2;
  return p;
}

// Builds the shader `uGradTable` data texture descriptor: 2 texels (8 floats) per stop, colors unpremultiplied.
// The builder is reusable across frames: `begin()` resets the per-frame stop list while the backing
// Float32Array and returned descriptor object stay stable; `version` increments only when stop data changes.
// `build()` returns null when the frame has no gradient stops so renderers bind their default table.
export function createGradientTableBuilder() {
  let data = null;
  let stopCount = 0;
  let version = 0;
  let frameChanged = false;
  const seen = new Map();
  const descriptor = {
    data: null,
    width: 0,
    height: 1,
    usedTexels: 0,
    texelCount: 0,
    stopCount: 0,
    version: 0,
    texelsPerStop: GRADIENT_TABLE_TEXELS_PER_STOP,
    floatsPerStop: GRADIENT_TABLE_FLOATS_PER_STOP,
  };

  function begin() {
    seen.clear();
    stopCount = 0;
    frameChanged = false;
    return builder;
  }

  function ensureCapacity(neededTexels) {
    if (data === null) {
      data = new Float32Array(nextPowerOfTwo(Math.max(GRADIENT_TABLE_INITIAL_TEXELS, neededTexels)) * 4);
      frameChanged = true;
      return;
    }
    const capacityTexels = data.length / 4;
    if (neededTexels > capacityTexels) {
      const grown = new Float32Array(nextPowerOfTwo(Math.max(neededTexels, capacityTexels * 2)) * 4);
      grown.set(data);
      data = grown;
      frameChanged = true;
    }
  }

  function addStops(stops) {
    const list = Array.isArray(stops) ? stops.slice(0, GRADIENT_TABLE_MAX_STOPS) : [];
    if (list.length === 0) return { stopBase: 0, stopCount: 0 };
    const key = gradientStopsKey(list);
    const cached = seen.get(key);
    if (cached !== undefined) return { stopBase: cached, stopCount: list.length };
    const neededTexels = (stopCount + list.length) * GRADIENT_TABLE_TEXELS_PER_STOP;
    ensureCapacity(neededTexels);
    const stopBase = stopCount;
    for (let j = 0; j < list.length; j++) {
      const base = (stopBase + j) * GRADIENT_TABLE_FLOATS_PER_STOP;
      const color = list[j].color;
      const values = [color[0], color[1], color[2], color[3], list[j].offset, 0, 0, 0];
      for (let k = 0; k < values.length; k++) {
        // Float32Array stores single-precision values; compare against the float32-rounded input so
        // non-binary stop alphas (e.g. 0.8) do not look changed on every identical frame.
        const stored = Math.fround(values[k]);
        if (data[base + k] !== stored) frameChanged = true;
        data[base + k] = stored;
      }
    }
    stopCount += list.length;
    seen.set(key, stopBase);
    return { stopBase, stopCount: list.length };
  }

  function build() {
    if (stopCount === 0) return null;
    if (frameChanged || descriptor.version === 0 || descriptor.data !== data || descriptor.stopCount !== stopCount) {
      version += 1;
    }
    const usedTexels = stopCount * GRADIENT_TABLE_TEXELS_PER_STOP;
    descriptor.data = data;
    descriptor.width = data.length / 4;
    descriptor.height = 1;
    descriptor.usedTexels = usedTexels;
    descriptor.texelCount = usedTexels;
    descriptor.stopCount = stopCount;
    descriptor.version = version;
    return descriptor;
  }

  const builder = { begin, addStops, build };
  return builder;
}

function resolveBackgroundImage(ref, resourceMap, sideTables) {
  if (ref === null || ref === undefined) return null;
  const direct = resolveResource(resourceMap, ref);
  if (direct) return direct;
  if (typeof ref === 'object') return normalizeResource(ref, ref.resourceId !== undefined ? ref.resourceId : (ref.id !== undefined ? ref.id : null));
  const fromTable = resolveSideRef(sideTables, 'image', ref);
  if (fromTable === null || fromTable === undefined) return null;
  if (typeof fromTable === 'string') {
    const mapped = resolveResource(resourceMap, fromTable);
    if (mapped) return mapped;
    return { resourceId: fromTable, textureRef: 0, page: 0, uvRect: null, src: fromTable };
  }
  if (typeof fromTable === 'number' && Number.isFinite(fromTable)) {
    return { resourceId: ref, textureRef: Math.trunc(fromTable), page: Math.trunc(fromTable), uvRect: null, src: null };
  }
  if (typeof fromTable === 'object') {
    const resourceId = fromTable.src !== undefined ? fromTable.src : (fromTable.href !== undefined ? fromTable.href : (fromTable.url !== undefined ? fromTable.url : ref));
    return normalizeResource(fromTable, resourceId);
  }
  return null;
}

function attributeOf(node, name) {
  const attrs = node.attributes;
  if (!attrs) return null;
  if (typeof attrs.get === 'function') {
    const direct = attrs.get(name);
    if (direct !== undefined && direct !== null) return direct;
    const upper = attrs.get(name.toUpperCase());
    if (upper !== undefined && upper !== null) return upper;
    return null;
  }
  if (typeof attrs === 'object') {
    if (attrs[name] !== undefined && attrs[name] !== null) return attrs[name];
    if (attrs[name.toUpperCase()] !== undefined && attrs[name.toUpperCase()] !== null) return attrs[name.toUpperCase()];
  }
  return null;
}

function normalizeResource(raw, key) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const page = Math.trunc(raw);
    return { resourceId: key, textureRef: page, page, uvRect: null, src: typeof key === 'string' ? key : null };
  }
  if (typeof raw === 'string') {
    return { resourceId: key, textureRef: 0, page: 0, uvRect: null, src: raw };
  }
  if (!raw || typeof raw !== 'object') return null;
  const textureRef = raw.textureRef !== undefined ? raw.textureRef : (raw.page !== undefined ? raw.page : (raw.atlasPage !== undefined ? raw.atlasPage : (raw.texPage !== undefined ? raw.texPage : (raw.texture !== undefined ? raw.texture : null))));
  const src = raw.src !== undefined ? raw.src : (raw.href !== undefined ? raw.href : (typeof key === 'string' ? key : null));
  if (textureRef === null && src === null) return null;
  const page = raw.page !== undefined ? exactInt(raw.page, 0) : (typeof textureRef === 'number' ? exactInt(textureRef, 0) : 0);
  return {
    resourceId: key,
    textureRef: textureRef === null ? 0 : textureRef,
    page,
    uvRect: normalizeUv(raw.uvRect !== undefined ? raw.uvRect : (raw.uvs !== undefined ? raw.uvs : raw.uv)),
    src,
    width: finiteOr(raw.width, null),
    height: finiteOr(raw.height, null),
    naturalWidth: finiteOr(raw.naturalWidth, null),
    naturalHeight: finiteOr(raw.naturalHeight, null),
  };
}

function resolveResource(resourceMap, key) {
  if (!resourceMap || key === null || key === undefined) return null;
  if (key && typeof key === 'object') {
    const inner = key.resourceId !== undefined ? key.resourceId : (key.id !== undefined ? key.id : key.res);
    if (inner !== undefined) return resolveResource(resourceMap, inner);
    return normalizeResource(key, inner === undefined ? null : inner);
  }
  let raw;
  if (resourceMap instanceof Map) {
    if (resourceMap.has(key)) raw = resourceMap.get(key);
  } else if (Array.isArray(resourceMap) || ArrayBuffer.isView(resourceMap)) {
    if (typeof key === 'number' && Number.isInteger(key) && key >= 0) raw = resourceMap[key];
    else if (typeof key === 'string' && /^\d+$/.test(key)) raw = resourceMap[Number(key)];
  } else if (typeof resourceMap === 'object') {
    if (Object.prototype.hasOwnProperty.call(resourceMap, key)) raw = resourceMap[key];
    else if (typeof resourceMap.get === 'function') raw = resourceMap.get(key);
    else if (typeof key === 'string' && resourceMap.bySrc && Object.prototype.hasOwnProperty.call(resourceMap.bySrc, key)) raw = resourceMap.bySrc[key];
  }
  if (raw === undefined || raw === null) return null;
  return normalizeResource(raw, key);
}

function intersectRect(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
}

function rectIntersectsClip(screenRect, clip) {
  if (!clip) return true;
  if (screenRect[2] <= 0 || screenRect[3] <= 0) return false;
  if (clip[2] <= 0 || clip[3] <= 0) return false;
  return screenRect[0] < clip[0] + clip[2] && screenRect[0] + screenRect[2] > clip[0]
    && screenRect[1] < clip[1] + clip[3] && screenRect[1] + screenRect[3] > clip[1];
}

function toScreenRect(rect, viewport) {
  return [rect.x - viewport.scrollX, rect.y - viewport.scrollY, rect.w, rect.h];
}

function contentClipRect(rect, style, parentClip) {
  const clips = style.overflowX !== OVERFLOW.VISIBLE || style.overflowY !== OVERFLOW.VISIBLE;
  if (!clips) return parentClip;
  const [top, right, bottom, left] = style.borderWidths;
  const own = {
    x: rect.x + left,
    y: rect.y + top,
    w: Math.max(0, rect.w - left - right),
    h: Math.max(0, rect.h - top - bottom),
  };
  return parentClip ? intersectRect(own, parentClip) : own;
}

function isTextNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 3) return true;
  return node.tagName === '#TEXT' || node.tagName === '#TEXT_NODE';
}

function nodeIdOf(node) {
  if (!node || typeof node !== 'object') return -1;
  if (Number.isInteger(node.nodeId) && node.nodeId >= 0) return node.nodeId;
  if (Number.isInteger(node.id) && node.id >= 0) return node.id;
  return -1;
}

function childrenOf(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node.childNodes)) return node.childNodes;
  if (Array.isArray(node.children)) return node.children;
  return [];
}

function codePointLength(text) {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

function normalizeGlyph(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let rect = normalizeRect(raw.rect);
  if (!rect) {
    const x = raw.x !== undefined ? raw.x : raw.left;
    const y = raw.y !== undefined ? raw.y : raw.top;
    const w = raw.width !== undefined ? raw.width : raw.w;
    const h = raw.height !== undefined ? raw.height : raw.h;
    rect = normalizeRect([x, y, w, h]);
  }
  if (!rect || rect.w <= 0 || rect.h <= 0) return null;
  // M514 emitGlyphQuads quads expose { u0, v0, u1, v1, pageIndex } (pageIndex non-enumerable) with no `uvs`/`rect`.
  const uvRaw = firstDefinedValue([raw.uvs, raw.glyphUvs, raw.uvRect, raw.uv]);
  let uvs = uvRaw !== null ? normalizeUv(uvRaw) : null;
  if (!uvs && raw.u0 !== undefined) uvs = normalizeUv([raw.u0, raw.v0, raw.u1, raw.v1]);
  const textureRef = firstDefinedValue([raw.textureRef, raw.page, raw.atlasPage, raw.texPage, raw.pageIndex]);
  return {
    rect,
    uvs,
    textureRef,
    color: normalizeColor4(raw.color, null),
  };
}

function boundsOfGlyphs(glyphs) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const g of glyphs) {
    minX = Math.min(minX, g.rect.x);
    minY = Math.min(minY, g.rect.y);
    maxX = Math.max(maxX, g.rect.x + g.rect.w);
    maxY = Math.max(maxY, g.rect.y + g.rect.h);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || maxX <= minX || maxY <= minY) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function looksLikeGlyphEntry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.text !== undefined || value.glyphs !== undefined || value.runs !== undefined) return false;
  if (value.textContent !== undefined) return false;
  return value.rect !== undefined || value.x !== undefined || value.uvs !== undefined || value.glyphUvs !== undefined
    || value.uv !== undefined || value.u0 !== undefined || value.page !== undefined || value.pageIndex !== undefined;
}

// Converts an M514 `layoutText(options)` result (`{ lines: [{ y, height, glyphs: [{ x, advancePx }] }], rect }`)
// into normalized runs positioned relative to the layout box origin. Only glyphs carrying explicit atlas UVs
// plus a texture page become paintable GLYPH items; visible glyphs without them fail closed.
function glyphCodePointOf(g) {
  if (g.codePoint !== undefined && g.codePoint !== null) return g.codePoint;
  if (typeof g.char === 'string' && g.char.length > 0) return g.char.codePointAt(0);
  return undefined;
}

function isWhitespaceCodePoint(cp) {
  return cp === 9 || cp === 10 || cp === 13 || cp === 32 || cp === 0xa0;
}

function textRunsFromLayoutLines(node, raw, fallbackRect) {
  const lines = raw.lines;
  const originX = fallbackRect ? fallbackRect.x : 0;
  const originY = fallbackRect ? fallbackRect.y : 0;
  const rawRect = raw.rect && typeof raw.rect === 'object' ? raw.rect : null;
  const rawWidth = finiteOr(raw.width, rawRect ? finiteOr(rawRect.width, 0) : 0);
  const rawHeight = finiteOr(raw.height, rawRect ? finiteOr(rawRect.height, 0) : 0);
  const boxWidth = fallbackRect && fallbackRect.w > 0 ? fallbackRect.w : rawWidth;
  const boxHeight = fallbackRect && fallbackRect.h > 0 ? fallbackRect.h : rawHeight;
  const rawPageRef = firstDefinedValue([raw.textureRef, raw.page, raw.atlasPage, raw.texPage, raw.pageIndex]);
  const glyphs = [];
  let unpaintable = 0;
  for (const line of lines) {
    if (!line || typeof line !== 'object' || !Array.isArray(line.glyphs)) continue;
    const lineY = finiteOr(line.y, finiteOr(line.lineTop, 0));
    const lineHeight = Math.max(0, finiteOr(line.height, boxHeight));
    const linePageRef = firstDefinedValue([line.textureRef, line.page, line.atlasPage, line.texPage, line.pageIndex, rawPageRef]);
    for (const g of line.glyphs) {
      if (!g || typeof g !== 'object') continue;
      if (g.hidden === true || g.collapsed === true) continue;
      const cp = glyphCodePointOf(g);
      if (cp === 10 || cp === 13) continue;
      const gx = finiteOr(g.x !== undefined ? g.x : g.penX, 0);
      const advance = g.advancePx !== undefined ? g.advancePx : (g.advance !== undefined ? g.advance : g.w);
      const w = finiteOr(advance, 0);
      if (!(w > 0) || !(lineHeight > 0)) continue;
      const explicitUvs = firstDefinedValue([g.uvs, g.glyphUvs, g.uvRect, g.uv])
        ?? (g.u0 !== undefined ? [g.u0, g.v0, g.u1, g.v1] : undefined);
      const pageRef = firstDefinedValue([g.textureRef, g.page, g.atlasPage, g.texPage, g.pageIndex, linePageRef]);
      const normalized = normalizeGlyph({
        rect: [originX + gx, originY + lineY, w, lineHeight],
        uvs: explicitUvs,
        textureRef: pageRef,
        color: g.color,
      });
      if (!normalized) continue;
      const hasUvs = Array.isArray(normalized.uvs) && normalized.uvs.length === 4;
      const hasPage = typeof normalized.textureRef === 'number' && Number.isFinite(normalized.textureRef) && normalized.textureRef >= 0;
      if (hasUvs && hasPage) {
        glyphs.push(normalized);
      } else if (cp === undefined || !isWhitespaceCodePoint(cp)) {
        unpaintable += 1;
      }
    }
  }
  if (unpaintable > 0) {
    throw createGlyphsUnavailableError(`${unpaintable} visible text glyph(s) have no explicit atlas UVs/texture page; supply emitGlyphQuads with a glyph atlas or explicit UV/page glyphs`);
  }
  if (glyphs.length === 0) return [];
  const text = typeof raw.visualText === 'string'
    ? raw.visualText
    : (typeof raw.text === 'string' ? raw.text : (typeof node.textContent === 'string' ? node.textContent : ''));
  const bounds = boundsOfGlyphs(glyphs);
  const width = boxWidth > 0 ? boxWidth : (bounds ? bounds.w : 1);
  const height = boxHeight > 0 ? boxHeight : (bounds ? bounds.h : 1);
  return [{
    text,
    rect: { x: originX, y: originY, w: width, h: height },
    glyphs,
    glyphCount: glyphs.length,
    color: normalizeColor4(raw.color, null),
    textureRef: rawPageRef,
  }];
}

function normalizeTextRuns(node, raw, fallbackRect) {
  if (raw === null || raw === undefined) return [];
  if (typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.lines)) {
    return textRunsFromLayoutLines(node, raw, fallbackRect);
  }
  let container;
  if (Array.isArray(raw)) {
    if (raw.length > 0 && raw.every((entry) => looksLikeGlyphEntry(entry))) {
      container = { runs: [{ glyphs: raw }] };
    } else {
      container = { runs: raw };
    }
  } else if (typeof raw === 'string') {
    container = { runs: [{ text: raw }] };
  } else if (typeof raw === 'object') {
    if (Array.isArray(raw.runs)) container = raw;
    else if (Array.isArray(raw.glyphs)) container = { runs: [raw] };
    else container = { runs: [raw] };
  } else {
    return [];
  }
  const runs = [];
  for (const rawRun of container.runs) {
    let run = rawRun;
    if (typeof rawRun === 'string') run = { text: rawRun };
    if (!run || typeof run !== 'object') continue;
    const glyphs = [];
    if (Array.isArray(run.glyphs)) {
      for (const rawGlyph of run.glyphs) {
        const g = normalizeGlyph(rawGlyph);
        if (g) glyphs.push(g);
      }
    }
    const text = typeof run.text === 'string' ? run.text : (typeof node.textContent === 'string' ? node.textContent : '');
    const rect = normalizeRect(run.rect) || boundsOfGlyphs(glyphs) || fallbackRect;
    if (!rect) continue;
    if (rect.w <= 0 || rect.h <= 0) continue;
    if (!text && glyphs.length === 0) continue;
    let glyphCount;
    if (Number.isInteger(run.glyphCount) && run.glyphCount >= 0) glyphCount = run.glyphCount;
    else if (glyphs.length > 0) glyphCount = glyphs.length;
    else glyphCount = codePointLength(text);
    const textureRef = firstDefinedValue([run.textureRef, run.page, run.atlasPage, run.texPage, run.pageIndex]);
    runs.push({
      text,
      rect,
      glyphs,
      glyphCount,
      color: normalizeColor4(run.color, null),
      textureRef,
    });
  }
  return runs;
}

function classifyChildren(children, getStyle) {
  const negative = [];
  const zero = [];
  const positive = [];
  for (let order = 0; order < children.length; order++) {
    const child = children[order];
    const style = child && typeof child === 'object' ? getStyle(child) : null;
    const z = style && Number.isFinite(style.zIndex) ? style.zIndex : 0;
    const entry = { child, order, z };
    if (z < 0) negative.push(entry);
    else if (z > 0) positive.push(entry);
    else zero.push(entry);
  }
  negative.sort((a, b) => a.z - b.z || a.order - b.order);
  positive.sort((a, b) => a.z - b.z || a.order - b.order);
  const ordered = [];
  for (const e of negative) ordered.push(e.child);
  for (const e of zero) ordered.push(e.child);
  for (const e of positive) ordered.push(e.child);
  return ordered;
}

function defaultTextRunProvider() {
  return null;
}

/**
 * Pure: build the ordered RenderPlan from the virtual tree. `backdropBlurs` mirrors every
 * `RENDER_KIND.BACKDROP_BLUR` item as `{ nodeId, itemIndex, bounds, rect, radius, blur, opacity }`,
 * where `bounds` is the element screen rect `[x, y, w, h]` (the same value as the item's `rect`/`bounds`)
 * and `blur` is the blur radius in px (the same value as the item's `blur`/`backdropBlur`).
 * @returns {{ items: object[], boxes: object[], textRuns: object[], images: object[], backdropBlurs: object[], itemCount: number, texturePages: number[], viewport: object }}
 */
export function buildRenderPlan(input = {}) {
  const { root, styleOf } = input || {};
  if (!root || typeof root !== 'object') throw new TypeError('buildRenderPlan: root is required');
  if (typeof styleOf !== 'function') throw new TypeError('buildRenderPlan: styleOf(node) is required');
  const layoutOf = typeof input.layoutOf === 'function' ? input.layoutOf : () => null;
  const fontGlyphsOf = typeof input.fontGlyphsOf === 'function' ? input.fontGlyphsOf : null;
  const textRunsProvider = typeof input.textRunsProvider === 'function' ? input.textRunsProvider : null;
  const provider = textRunsProvider || fontGlyphsOf || defaultTextRunProvider();
  const sideTables = input.sideTables || null;
  const resourceMap = input.resourceMap || null;
  const viewport = normalizeViewport(input.viewport);
  const rawBoxExtrasOf = typeof input.boxExtrasOf === 'function'
    ? input.boxExtrasOf
    : (typeof input.getBoxExtras === 'function' ? input.getBoxExtras : null);

  const items = [];
  const boxes = [];
  const textRuns = [];
  const images = [];
  const backdropBlurs = [];
  const providedGradientBuilder = input.gradTableBuilder;
  const gradientTable = providedGradientBuilder
    && typeof providedGradientBuilder.begin === 'function'
    && typeof providedGradientBuilder.addStops === 'function'
    && typeof providedGradientBuilder.build === 'function'
    ? providedGradientBuilder
    : createGradientTableBuilder();
  gradientTable.begin();
  const styleCache = new Map();
  const rawStyleCache = new Map();
  const layoutCache = new Map();
  const boxExtrasCache = new Map();

  function getBoxExtrasOptional(node) {
    if (!rawBoxExtrasOf || !node || typeof node !== 'object') return null;
    if (boxExtrasCache.has(node)) return boxExtrasCache.get(node);
    let value = null;
    try {
      const raw = rawBoxExtrasOf(node);
      value = raw && typeof raw === 'object' ? raw : null;
    } catch (_boxExtrasError) {
      value = null;
    }
    boxExtrasCache.set(node, value);
    return value;
  }

  function getRawStyle(node) {
    if (node && typeof node === 'object') {
      if (rawStyleCache.has(node)) return rawStyleCache.get(node);
      const raw = styleOf(node);
      const value = raw === undefined ? null : raw;
      rawStyleCache.set(node, value);
      return value;
    }
    const raw = styleOf(node);
    return raw === undefined ? null : raw;
  }

  function getStyleOptional(node) {
    if (node && typeof node === 'object') {
      if (styleCache.has(node)) return styleCache.get(node);
      const raw = getRawStyle(node);
      const extras = getBoxExtrasOptional(node);
      const normalized = raw && typeof raw === 'object' ? normalizeStyle(raw, sideTables, extras) : null;
      styleCache.set(node, normalized);
      return normalized;
    }
    const raw = getRawStyle(node);
    const extras = getBoxExtrasOptional(node);
    return raw && typeof raw === 'object' ? normalizeStyle(raw, sideTables, extras) : null;
  }

  function getStyle(node) {
    return getStyleOptional(node) || defaultNormalizedStyle();
  }

  function getLayoutRect(node) {
    if (node && typeof node === 'object') {
      if (layoutCache.has(node)) return layoutCache.get(node);
      const normalized = normalizeRect(layoutOf(node));
      layoutCache.set(node, normalized);
      return normalized;
    }
    return normalizeRect(layoutOf(node));
  }

  function emitItem(fields) {
    const rawTexture = fields.textureRef !== undefined ? fields.textureRef : null;
    const pageSource = fields.texOrAtlasPage !== undefined
      ? fields.texOrAtlasPage
      : (typeof rawTexture === 'number' ? rawTexture : 0);
    const item = {
      kind: fields.kind,
      role: fields.role || 'box',
      nodeId: fields.nodeId !== undefined ? fields.nodeId : -1,
      rect: fields.rect.slice(),
      radius: (fields.radius || ZERO4).slice(),
      color: (fields.color || TRANSPARENT).slice(),
      borderColor: (fields.borderColor || TRANSPARENT).slice(),
      borderWidth: Math.max(0, finiteOr(fields.borderWidth, 0)),
      matrix: (fields.matrix || IDENTITY_MATRIX).slice(),
      clipRect: fields.clipRect ? fields.clipRect.slice() : null,
      textureRef: rawTexture,
      texOrAtlasPage: Math.max(0, exactInt(pageSource, 0)),
      glyphUvs: fields.glyphUvs ? fields.glyphUvs.slice() : null,
      uvRect: fields.uvRect ? fields.uvRect.slice() : null,
      auxHandle: exactInt(fields.auxHandle !== undefined ? fields.auxHandle : -1, -1),
      flags: exactInt(fields.flags, 0),
      opacity: clamp01(finiteOr(fields.opacity, 1)),
      extra: (fields.extra || ZERO4).slice(),
    };
    if (fields.text !== undefined) item.text = fields.text;
    if (fields.fontSize !== undefined) item.fontSize = fields.fontSize;
    if (fields.letterSpacing !== undefined) item.letterSpacing = fields.letterSpacing;
    if (fields.shadow) item.shadow = fields.shadow;
    if (fields.gradient) item.gradient = fields.gradient;
    if (fields.resourceId !== undefined) item.resourceId = fields.resourceId;
    if (fields.src !== undefined) item.src = fields.src;
    if (fields.objectFit !== undefined) item.objectFit = fields.objectFit;
    if (fields.objectPosition !== undefined) item.objectPosition = fields.objectPosition;
    if (fields.contentRect !== undefined) item.contentRect = fields.contentRect;
    if (fields.bounds !== undefined) item.bounds = fields.bounds.slice();
    if (fields.blur !== undefined) item.blur = fields.blur;
    if (fields.backdropBlur !== undefined) item.backdropBlur = fields.backdropBlur;
    if (fields.backdrop !== undefined) item.backdrop = fields.backdrop;
    if (fields.clipPath !== undefined && fields.clipPath !== null) item.clipPath = cloneExtraValue(fields.clipPath);
    if (fields.filter !== undefined && Array.isArray(fields.filter) && fields.filter.length > 0) {
      item.filter = normalizeFilterChain(fields.filter);
    }
    if (fields.backdropFilter !== undefined && Array.isArray(fields.backdropFilter) && fields.backdropFilter.length > 0) {
      item.backdropFilter = normalizeFilterChain(fields.backdropFilter);
    }
    if (fields.fontVariantNumeric !== undefined && Array.isArray(fields.fontVariantNumeric)) {
      item.fontVariantNumeric = fields.fontVariantNumeric.slice();
    }
    const index = items.length;
    items.push(item);
    return index;
  }

  // Metadata fields derived from parsed box extras; absent/empty/default-only extras contribute nothing so
  // legacy item shapes stay byte-compatible when no meaningful box extras are present.
  function extrasItemFields(style) {
    if (!style || typeof style !== 'object') return null;
    const clipPath = style.clipPath !== undefined && style.clipPath !== null ? style.clipPath : null;
    const filter = Array.isArray(style.filter) && style.filter.length > 0 ? style.filter : null;
    const backdropFilter = Array.isArray(style.backdropFilter) && style.backdropFilter.length > 0 ? style.backdropFilter : null;
    const fontVariantNumeric = meaningfulFontVariantNumeric(style.fontVariantNumeric);
    if (clipPath === null && filter === null && backdropFilter === null && fontVariantNumeric === null) return null;
    const out = {};
    if (clipPath !== null) out.clipPath = clipPath;
    if (filter !== null) out.filter = filter;
    if (backdropFilter !== null) out.backdropFilter = backdropFilter;
    if (fontVariantNumeric !== null) out.fontVariantNumeric = fontVariantNumeric;
    return out;
  }

  function visitTextNode(node, ctx) {
    const rawOwn = getRawStyle(node);
    const ownStyle = getStyleOptional(node);
    // A style resolver may hand text nodes their ancestor's computed record; that record's opacity and
    // visibility are already applied by the element walk, so do not apply them a second time. The
    // parent's normalized style also carries its box extras (e.g. inherited font-variant-numeric).
    const distinctOwn = ownStyle !== null && rawOwn !== ctx.parentRawStyle;
    const effectiveStyle = ownStyle
      ? (rawOwn === ctx.parentRawStyle && ctx.parentStyle ? ctx.parentStyle : ownStyle)
      : (ctx.parentStyle || defaultNormalizedStyle());
    const visible = distinctOwn
      ? (ownStyle.visibilityExplicit ? ownStyle.visibility === VISIBILITY.VISIBLE : ctx.visible !== false)
      : ctx.visible !== false;
    if (!visible) return;
    if (!provider) return;
    const layoutRect = getLayoutRect(node) || ctx.parentLayoutRect || null;
    const providerCtx = { node, style: effectiveStyle, rawStyle: rawOwn, rect: layoutRect, viewport: { width: viewport.width, height: viewport.height } };
    const raw = provider(node, providerCtx);
    const runs = normalizeTextRuns(node, raw, layoutRect);
    const opacity = clamp01(ctx.opacity * (distinctOwn ? ownStyle.opacity : 1));
    const textExtras = extrasItemFields(effectiveStyle);
    for (const run of runs) {
      const runRectScreen = toScreenRect(run.rect, viewport);
      if (!rectIntersectsClip(runRectScreen, ctx.clipScreen)) continue;
      const baseColor = run.color ? run.color.slice() : effectiveStyle.color.slice();
      let firstGlyphIndex = -1;
      for (const glyph of run.glyphs) {
        const glyphScreen = toScreenRect(glyph.rect, viewport);
        if (!rectIntersectsClip(glyphScreen, ctx.clipScreen)) continue;
        const glyphBase = glyph.color ? glyph.color : baseColor;
        const color = glyphBase.slice();
        color[3] = clamp01(color[3] * opacity);
        const textureRef = glyph.textureRef !== null && glyph.textureRef !== undefined ? glyph.textureRef : (run.textureRef !== null && run.textureRef !== undefined ? run.textureRef : 0);
        const index = emitItem({
          kind: RENDER_KIND.GLYPH,
          role: 'glyph',
          nodeId: nodeIdOf(node),
          rect: glyphScreen,
          radius: ZERO4,
          color,
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: IDENTITY_MATRIX,
          clipRect: ctx.clipScreen,
          textureRef,
          texOrAtlasPage: textureRef,
          glyphUvs: glyph.uvs || DEFAULT_UV,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: ZERO4,
          fontSize: effectiveStyle.fontSize,
          letterSpacing: effectiveStyle.letterSpacing,
          text: run.text,
          ...(textExtras || {}),
        });
        if (firstGlyphIndex < 0) firstGlyphIndex = index;
      }
      if (firstGlyphIndex >= 0) {
        textRuns.push({
          text: run.text,
          rect: runRectScreen,
          glyphCount: run.glyphCount,
          source: 'air',
          instanceIndex: firstGlyphIndex,
        });
      }
    }
  }

  function visit(node, ctx) {
    if (!node || typeof node !== 'object') return;
    if (ctx.depth > MAX_DEPTH) return;
    if (isTextNode(node)) {
      visitTextNode(node, ctx);
      return;
    }
    const rawStyle = getRawStyle(node);
    const style = getStyle(node);
    if (style.display === DISPLAY.NONE) return;
    const rect = getLayoutRect(node);
    const visible = style.visibilityExplicit ? style.visibility === VISIBILITY.VISIBLE : ctx.visible !== false;
    const opacity = clamp01(ctx.opacity * style.opacity);
    const nodeId = nodeIdOf(node);
    const localMatrix = style.transform || normalizeMatrix(resolveSideRef(sideTables, 'transform', style.transformRef)) || IDENTITY_MATRIX;
    const styleExtras = extrasItemFields(style);

    if (visible && rect && rect.w > 0 && rect.h > 0) {
      const screen = toScreenRect(rect, viewport);
      const clipScreen = ctx.clipScreen;
      const inClip = rectIntersectsClip(screen, clipScreen);

      if (inClip) {
        const shadowRaw = resolveSideRef(sideTables, 'shadow', style.shadowRef);
        const shadows = shadowRaw ? normalizeShadows(shadowRaw) : [];
        for (const shadow of shadows) {
          // Shader contract: shadow draws on the unexpanded element rect; flags select outer/inset mode and
          // aExtra carries [blur, spread, offsetX, offsetY].
          const reach = Math.max(shadow.blur, 0) + Math.abs(shadow.spread) + Math.hypot(shadow.x, shadow.y) + 1;
          const cullRect = {
            x: rect.x + shadow.x - shadow.spread - reach,
            y: rect.y + shadow.y - shadow.spread - reach,
            w: rect.w + shadow.spread * 2 + reach * 2,
            h: rect.h + shadow.spread * 2 + reach * 2,
          };
          if (!rectIntersectsClip(toScreenRect(cullRect, viewport), clipScreen)) continue;
          const shadowColor = shadow.color.slice();
          shadowColor[3] = clamp01(shadowColor[3] * opacity);
          emitItem({
            kind: RENDER_KIND.BOX,
            role: 'shadow',
            nodeId,
            rect: screen,
            radius: style.radius,
            color: shadowColor,
            borderColor: TRANSPARENT,
            borderWidth: 0,
            matrix: localMatrix,
            clipRect: clipScreen,
            textureRef: null,
            auxHandle: numericHandle(style.shadowRef),
            flags: shadow.inset ? INSTANCE_FLAGS.INSET_SHADOW : INSTANCE_FLAGS.OUTER_SHADOW,
            opacity,
            extra: [shadow.blur, shadow.spread, shadow.x, shadow.y],
            shadow,
            ...(styleExtras || {}),
          });
        }
      }

      const borderVisible = style.borderWidth > 0 && style.borderStyle !== BORDER_STYLE.NONE && style.borderColor[3] > 0;
      const bgColor = style.bgColor;
      const bgVisible = bgColor[3] > 0;

      const gradientRaw = resolveSideRef(sideTables, 'gradient', style.gradRef);
      const gradient = gradientRaw ? normalizeGradient(gradientRaw) : null;
      const imageResource = resolveBackgroundImage(style.bgImageResId, resourceMap, sideTables);

      let backgroundEmitted = false;
      if (inClip && gradient) {
        const firstColor = gradient.stops.length > 0 ? gradient.stops[0].color.slice() : [0, 0, 0, 0];
        firstColor[3] = clamp01(firstColor[3] * opacity);
        const kind = gradient.kind === 'radial' ? RENDER_KIND.RADIAL_GRAD : RENDER_KIND.LINEAR_GRAD;
        // M516 gradient shaders read color/alpha exclusively from uGradTable (aColor is ignored), so the
        // element's accumulated opacity must scale every stop alpha before interning into the table.
        const tableStops = gradient.stops.map((stop) => ({
          offset: stop.offset,
          color: [stop.color[0], stop.color[1], stop.color[2], clamp01(stop.color[3] * opacity)],
        }));
        const placed = gradientTable.addStops(tableStops);
        let extra;
        let uvRect = null;
        if (kind === RENDER_KIND.RADIAL_GRAD) {
          const geom = radialGeometryOf(gradient, rect);
          extra = [geom.rx, geom.ry, geom.cx, geom.cy];
          uvRect = [placed.stopBase, placed.stopCount, 0, 0];
        } else {
          extra = [gradient.angle, placed.stopBase, placed.stopCount, 0];
        }
        const gradientItem = gradient;
        gradientItem.stopBase = placed.stopBase;
        gradientItem.stopCount = placed.stopCount;
        emitItem({
          kind,
          role: 'gradient',
          nodeId,
          rect: screen,
          radius: style.radius,
          color: firstColor,
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: localMatrix,
          clipRect: clipScreen,
          textureRef: null,
          auxHandle: numericHandle(style.gradRef),
          flags: gradient.repeating ? INSTANCE_FLAGS.GRADIENT_REPEAT : 0,
          opacity,
          uvRect,
          extra,
          gradient,
          ...(styleExtras || {}),
        });
        backgroundEmitted = true;
      } else if (inClip && imageResource) {
        const uv = imageResource.uvRect || DEFAULT_UV;
        const bgResourceId = imageResource.resourceId !== undefined && imageResource.resourceId !== null ? imageResource.resourceId : style.bgImageResId;
        const index = emitItem({
          kind: RENDER_KIND.TEXTURE_QUAD,
          role: 'background-image',
          nodeId,
          rect: screen,
          radius: style.radius,
          color: [1, 1, 1, opacity],
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: localMatrix,
          clipRect: clipScreen,
          textureRef: imageResource.textureRef,
          texOrAtlasPage: imageResource.page,
          uvRect: uv,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: ZERO4,
          resourceId: bgResourceId,
          src: imageResource.src,
          ...(styleExtras || {}),
        });
        backgroundEmitted = true;
        images.push({
          nodeId,
          itemIndex: index,
          rect: screen.slice(),
          resourceId: bgResourceId,
          textureRef: imageResource.textureRef,
          src: imageResource.src,
          uvRect: uv.slice(),
        });
      }

      if (inClip && !backgroundEmitted && (bgVisible || borderVisible)) {
        const fill = bgVisible ? bgColor.slice() : TRANSPARENT.slice();
        fill[3] = clamp01(fill[3] * opacity);
        const borderColor = borderVisible ? style.borderColor.slice() : TRANSPARENT.slice();
        borderColor[3] = clamp01(borderColor[3] * opacity);
        const borderWidth = borderVisible ? style.borderWidth : 0;
        const role = bgVisible ? 'background' : 'border';
        const index = emitItem({
          kind: RENDER_KIND.BOX,
          role,
          nodeId,
          rect: screen,
          radius: style.radius,
          color: fill,
          borderColor,
          borderWidth,
          matrix: localMatrix,
          clipRect: clipScreen,
          textureRef: null,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: [borderWidth, 0, 0, 0],
          ...(styleExtras || {}),
        });
        boxes.push({
          nodeId,
          itemIndex: index,
          role,
          rect: screen.slice(),
          radius: style.radius.slice(),
          color: fill.slice(),
          borderColor: borderColor.slice(),
          borderWidth,
        });
      } else if (inClip && backgroundEmitted && borderVisible) {
        const borderColor = style.borderColor.slice();
        borderColor[3] = clamp01(borderColor[3] * opacity);
        const index = emitItem({
          kind: RENDER_KIND.BOX,
          role: 'border',
          nodeId,
          rect: screen,
          radius: style.radius,
          color: TRANSPARENT,
          borderColor,
          borderWidth: style.borderWidth,
          matrix: localMatrix,
          clipRect: clipScreen,
          textureRef: null,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: [style.borderWidth, 0, 0, 0],
          ...(styleExtras || {}),
        });
        boxes.push({
          nodeId,
          itemIndex: index,
          role: 'border',
          rect: screen.slice(),
          radius: style.radius.slice(),
          color: TRANSPARENT.slice(),
          borderColor: borderColor.slice(),
          borderWidth: style.borderWidth,
        });
      }

      const isImageNode = node.tagName === 'IMG' || (Number.isInteger(node.flags) && (node.flags & NODE_FLAGS.IS_IMAGE) !== 0);
      if (inClip && isImageNode) {
        const src = attributeOf(node, 'src');
        const imageRes = src !== null ? resolveResource(resourceMap, src) : null;
        if (imageRes) {
          const resourceUv = imageRes.uvRect || DEFAULT_UV;
          const [borderTop, borderRight, borderBottom, borderLeft] = style.borderWidths;
          const contentRect = {
            x: rect.x + borderLeft,
            y: rect.y + borderTop,
            w: Math.max(0, rect.w - borderLeft - borderRight),
            h: Math.max(0, rect.h - borderTop - borderBottom),
          };
          const natural = naturalSizeOf(imageRes, node);
          const geometry = style.objectFit !== null && natural !== null
            ? resolveObjectFitGeometry({
              fit: style.objectFit,
              position: style.objectPosition,
              contentRect,
              natural,
              resourceUv,
            })
            : null;
          const imageRectScreen = geometry ? toScreenRect(geometry.rect, viewport) : screen;
          const uv = geometry ? geometry.uvRect : (imageRes.uvRect || DEFAULT_UV);
          let imageClipScreen = clipScreen;
          if (geometry) {
            const contentScreen = toScreenRect(geometry.contentRect, viewport);
            imageClipScreen = clipScreen
              ? intersectRect({ x: contentScreen[0], y: contentScreen[1], w: contentScreen[2], h: contentScreen[3] }, { x: clipScreen[0], y: clipScreen[1], w: clipScreen[2], h: clipScreen[3] })
              : { x: contentScreen[0], y: contentScreen[1], w: contentScreen[2], h: contentScreen[3] };
          }
          const imageClipRect = geometry
            ? [imageClipScreen.x, imageClipScreen.y, imageClipScreen.w, imageClipScreen.h]
            : clipScreen;
          const index = emitItem({
            kind: RENDER_KIND.TEXTURE_QUAD,
            role: 'image',
            nodeId,
            rect: imageRectScreen,
            radius: style.radius,
            color: [1, 1, 1, opacity],
            borderColor: TRANSPARENT,
            borderWidth: 0,
            matrix: localMatrix,
            clipRect: imageClipRect,
            textureRef: imageRes.textureRef,
            texOrAtlasPage: imageRes.page,
            uvRect: uv,
            auxHandle: -1,
            flags: 0,
            opacity,
            extra: ZERO4,
            resourceId: src,
            src: imageRes.src,
            ...(geometry ? {
              objectFit: geometry.fit,
              objectPosition: style.objectPosition,
              contentRect: toScreenRect(geometry.contentRect, viewport),
            } : {}),
            ...(styleExtras || {}),
          });
          images.push({
            nodeId,
            itemIndex: index,
            rect: imageRectScreen.slice(),
            resourceId: src,
            textureRef: imageRes.textureRef,
            src: imageRes.src,
            uvRect: uv.slice(),
            ...(geometry ? { objectFit: geometry.fit, objectPosition: style.objectPosition } : {}),
          });
        }
      }

      if (inClip && style.backdropBlur > 0) {
        const blurPx = style.backdropBlur;
        const backdropIndex = emitItem({
          kind: RENDER_KIND.BACKDROP_BLUR,
          role: 'backdrop-blur',
          nodeId,
          rect: screen,
          radius: style.radius,
          color: [1, 1, 1, opacity],
          borderColor: TRANSPARENT,
          borderWidth: 0,
          matrix: localMatrix,
          clipRect: clipScreen,
          textureRef: null,
          texOrAtlasPage: 0,
          uvRect: DEFAULT_UV,
          auxHandle: -1,
          flags: 0,
          opacity,
          extra: [blurPx, 0, 0, 0],
          bounds: screen,
          blur: blurPx,
          backdropBlur: blurPx,
          backdrop: { blur: blurPx, radius: style.radius.slice() },
          ...(styleExtras || {}),
        });
        backdropBlurs.push({
          nodeId,
          itemIndex: backdropIndex,
          bounds: screen.slice(),
          rect: screen.slice(),
          radius: style.radius.slice(),
          blur: blurPx,
          opacity,
        });
      }
    }

    let childClip = ctx.clip;
    let childClipScreen = ctx.clipScreen;
    if (rect) {
      const ownClip = contentClipRect(rect, style, ctx.clip);
      if (ownClip !== ctx.clip) {
        childClip = ownClip;
        childClipScreen = [ownClip.x - viewport.scrollX, ownClip.y - viewport.scrollY, ownClip.w, ownClip.h];
      }
    }
    const children = childrenOf(node);
    if (children.length === 0) return;
    const ordered = classifyChildren(children, getStyle);
    const childCtx = {
      clip: childClip,
      clipScreen: childClipScreen,
      opacity,
      visible,
      parentStyle: style,
      parentRawStyle: rawStyle,
      parentLayoutRect: rect,
      depth: ctx.depth + 1,
    };
    for (const child of ordered) visit(child, childCtx);
  }

  visit(root, {
    clip: null,
    clipScreen: null,
    opacity: 1,
    visible: true,
    parentStyle: null,
    parentRawStyle: null,
    parentLayoutRect: null,
    depth: 0,
  });

  const pageSet = new Set();
  for (const item of items) pageSet.add(item.texOrAtlasPage);
  const texturePages = [...pageSet].sort((a, b) => a - b);

  return {
    items,
    boxes,
    textRuns,
    images,
    backdropBlurs,
    itemCount: items.length,
    texturePages,
    gradTable: gradientTable.build(),
    viewport,
  };
}

/**
 * Pure: map one RenderPlan item into named contract instance fields (`aPosSize` ... `aUVRect`).
 * `item.extra` / `item.flags` / `item.uvRect` already carry the shader slot values (see module header).
 */
export function renderPlanItemToInstanceFields(item) {
  if (!item || typeof item !== 'object') throw new TypeError('renderPlanItemToInstanceFields: item is required');
  const rect = Array.isArray(item.rect) && item.rect.length >= 4 ? item.rect : [0, 0, 0, 0];
  const values = [0, 1, 2, 3].map((i) => finiteOr(Number(rect[i]), 0));
  const matrix = Array.isArray(item.matrix) && item.matrix.length === 6
    ? item.matrix.map((v) => finiteOr(Number(v), 0))
    : IDENTITY_MATRIX;
  if (!Array.isArray(item.matrix) || item.matrix.length !== 6) {
    matrix[0] = 1;
    matrix[1] = 0;
    matrix[2] = 0;
    matrix[3] = 1;
    matrix[4] = 0;
    matrix[5] = 0;
  }
  const radius = Array.isArray(item.radius) && item.radius.length >= 4
    ? [0, 1, 2, 3].map((i) => Math.max(0, finiteOr(Number(item.radius[i]), 0)))
    : [0, 0, 0, 0];
  const color = normalizeColor4(item.color, DEFAULT_COLOR);
  const borderColor = normalizeColor4(item.borderColor, TRANSPARENT);
  const extra = Array.isArray(item.extra) && item.extra.length >= 4
    ? [0, 1, 2, 3].map((i) => finiteOr(Number(item.extra[i]), 0))
    : [0, 0, 0, 0];
  const clip = Array.isArray(item.clipRect) && item.clipRect.length >= 4
    ? [0, 1, 2, 3].map((i) => finiteOr(Number(item.clipRect[i]), 0))
    : NO_CLIP.slice();
  const uvSource = item.glyphUvs || item.uvRect || DEFAULT_UV;
  const uv = Array.isArray(uvSource) && uvSource.length >= 4
    ? [0, 1, 2, 3].map((i) => finiteOr(Number(uvSource[i]), i === 2 || i === 3 ? 1 : 0))
    : DEFAULT_UV.slice();
  const kind = finiteOr(Number(item.kind), RENDER_KIND.BOX);
  const texPage = exactInt(item.texOrAtlasPage !== undefined ? item.texOrAtlasPage : (typeof item.textureRef === 'number' ? item.textureRef : 0), 0);
  const aux = exactInt(item.auxHandle !== undefined ? item.auxHandle : -1, -1);
  const flags = exactInt(item.flags, 0);
  return {
    aPosSize: values,
    aMatLoc1: [matrix[0], matrix[1], matrix[2], matrix[3]],
    aMatLoc2: [matrix[4], matrix[5], 0, 0],
    aRadius: radius,
    aColor: color,
    aParams: [kind, Math.max(0, texPage), aux, flags],
    aExtra: extra,
    aBorderColor: borderColor,
    aClipRect: clip,
    aUVRect: uv,
  };
}

function isBackdropBlurRenderItem(item) {
  if (!item || typeof item !== 'object') return false;
  const kind = item.kind;
  if (kind === RENDER_KIND.BACKDROP_BLUR || kind === 'BACKDROP_BLUR' || kind === 'backdrop-blur') return true;
  return (kind === undefined || kind === null) && (item.role === 'backdrop-blur' || item.blur !== undefined || item.backdropBlur !== undefined);
}

/**
 * Pure: derive the renderer draw view of a RenderPlan. `RENDER_KIND.BACKDROP_BLUR` items are consumed by
 * the composite pass (`plan.items` / `plan.backdropBlurs`), never drawn as textured quads by `air-render`:
 * they are removed from the draw items and instance pack, and `boxes` / `textRuns` / `images` indices are
 * remapped to the remaining draw items. Plans without backdrop-blur items are returned unchanged (same
 * reference), keeping legacy draw inputs byte-compatible.
 */
export function createDrawRenderPlan(plan) {
  if (!plan || typeof plan !== 'object') return plan;
  const items = Array.isArray(plan.items) ? plan.items : [];
  let excludedCount = 0;
  for (let i = 0; i < items.length; i++) {
    if (isBackdropBlurRenderItem(items[i])) excludedCount += 1;
  }
  if (excludedCount === 0) return plan;
  const indexMap = new Int32Array(items.length).fill(-1);
  const drawItems = [];
  const pageSet = new Set();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (isBackdropBlurRenderItem(item)) continue;
    indexMap[i] = drawItems.length;
    drawItems.push(item);
    pageSet.add(item && Number.isFinite(item.texOrAtlasPage) ? Math.max(0, Math.trunc(item.texOrAtlasPage)) : 0);
  }
  const remap = (index) => (Number.isInteger(index) && index >= 0 && index < indexMap.length && indexMap[index] >= 0
    ? indexMap[index]
    : index);
  const boxes = Array.isArray(plan.boxes)
    ? plan.boxes.map((box) => (box && Number.isInteger(box.itemIndex) ? { ...box, itemIndex: remap(box.itemIndex) } : box))
    : plan.boxes;
  const textRuns = Array.isArray(plan.textRuns)
    ? plan.textRuns.map((run) => (run && Number.isInteger(run.instanceIndex) ? { ...run, instanceIndex: remap(run.instanceIndex) } : run))
    : plan.textRuns;
  const images = Array.isArray(plan.images)
    ? plan.images.map((image) => (image && Number.isInteger(image.itemIndex) ? { ...image, itemIndex: remap(image.itemIndex) } : image))
    : plan.images;
  return {
    ...plan,
    items: drawItems,
    boxes,
    textRuns,
    images,
    itemCount: drawItems.length,
    texturePages: [...pageSet].sort((a, b) => a - b),
  };
}

/**
 * Pure: pack a RenderPlan into a contiguous Float32Array instance buffer (40 floats per item) using contract
 * field names/offsets. Returns `{ buffer, instanceCount, strideFloats, byteLength, floatLength }`.
 */
export function packRenderPlan(plan, options = {}) {
  const items = plan && Array.isArray(plan.items) ? plan.items : [];
  const count = items.length;
  const customWriter = options && typeof options.writeInstance === 'function' ? options.writeInstance : null;
  const target = options && options.target instanceof Float32Array ? options.target : null;
  const floatLength = count * INSTANCE_STRIDE_FLOATS;
  if (target && target.length < floatLength) {
    throw new RangeError(`packRenderPlan: target Float32Array length ${target.length} < required ${floatLength}`);
  }
  const buffer = target || new Float32Array(floatLength);
  const writer = customWriter || writeInstance;
  for (let i = 0; i < count; i++) {
    const fields = renderPlanItemToInstanceFields(items[i]);
    writer(buffer, i, fields);
  }
  return {
    buffer,
    instanceCount: count,
    strideFloats: INSTANCE_STRIDE_FLOATS,
    byteLength: floatLength * 4,
    floatLength,
    gradTable: plan && plan.gradTable ? plan.gradTable : null,
  };
}

export const RENDER_PLAN_EXPORTS = Object.freeze({
  buildRenderPlan,
  createGradientTableBuilder,
  createDrawRenderPlan,
  isBackdropBlurRenderItem,
  packRenderPlan,
  renderPlanItemToInstanceFields,
  resolveObjectFitGeometry,
  normalizeStyle,
  normalizeBoxExtras,
  backdropBlurFromFilterChain,
  normalizeRect,
  normalizeColor4,
  normalizeViewport,
  parseFontFamilyName,
  parseFontFamilyList,
  formatFontFamilyList,
  resolveFontFamilyName,
  resolveFontFamilyList,
  resolveFontFamilyCss,
  OBJECT_FIT,
  AIR_RUNTIME_GLYPHS_UNAVAILABLE,
  INSTANCE_FLAGS,
});
