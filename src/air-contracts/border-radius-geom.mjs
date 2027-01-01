/**
 * Canonical border-radius geometry: pure numeric helpers shared by every
 * consumer that needs corner radii (hit testing today; painting/layout may
 * adopt the same helpers later). Single place for the three CSS Backgrounds
 * Level 3 mechanisms:
 *
 * - Section 5.1 corner overlap: the four corner ellipses are scaled by one
 *   global factor `f` (never clamped per corner), so adjacent radii keep
 *   their proportions when their sums exceed the box edges.
 * - Section 5.2/5.3 radius syntax: 1-4 values per axis with TRBL expansion,
 *   an optional `/` separating horizontal from vertical radii, lengths and
 *   percentages (horizontal percentages resolve against the box width,
 *   vertical percentages against the box height).
 * - Section 5.1 elliptical corner containment: a point inside a corner
 *   square is inside the rounded rect iff it lies on or inside that
 *   corner's ellipse.
 *
 * Layering: this module is dependency-free pure math. It imports nothing,
 * reads no style records and touches no host capability, so both the
 * input layer and the style layer may depend on it without a cycle.
 * `calc()`/`clamp()`/`var()` tokens are NOT evaluated here: callers must
 * resolve functional notation before passing tokens in. Unparseable or
 * negative length tokens make the shorthand expansion return `null`
 * (CSS drops the whole declaration); callers fall back to longhands or to
 * plain rectangle geometry.
 *
 * Radii arrays are always `[[rx, ry], [rx, ry], [rx, ry], [rx, ry]]` in
 * TL, TR, BR, BL order.
 */

const LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%|em|rem)?$/;

const TRBL_INDEX = Object.freeze([
  Object.freeze([0, 0, 0, 0]),
  Object.freeze([0, 1, 0, 1]),
  Object.freeze([0, 1, 2, 1]),
  Object.freeze([0, 1, 2, 3]),
]);

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function positiveFontSize(value, fallback) {
  const n = finiteOrNull(value);
  return n !== null && n > 0 ? n : fallback;
}

/**
 * Resolve one border-radius length token to CSS pixels.
 *
 * - number token: already pixels (must be finite and >= 0);
 * - string token: `<number>` optionally suffixed by `px`, `%`, `em` or
 *   `rem` (unitless means px); surrounding whitespace is trimmed and the
 *   unit is case-insensitive;
 * - `%` resolves against `base` (the box width for horizontal radii, the
 *   box height for vertical radii — the caller picks the base);
 * - `em` resolves against `options.fontSize`, `rem` against
 *   `options.rootFontSize` (defaulting to `fontSize`); both default to 16.
 *
 * Returns `null` for anything unparseable (including functional notation
 * such as `calc(...)`, which the caller must resolve first) and for
 * negative values, mirroring CSS where a negative radius invalidates the
 * declaration.
 *
 * @param {number|string} token
 * @param {number} base percentage basis in px
 * @param {{ fontSize?: number, rootFontSize?: number }} [options]
 * @returns {number|null}
 */
export function resolveRadiusLength(token, base, options) {
  if (typeof token === 'number') {
    return Number.isFinite(token) && token >= 0 ? token : null;
  }
  if (typeof token !== 'string') return null;
  const m = LENGTH_RE.exec(token.trim().toLowerCase());
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value) || value < 0) return null;
  const unit = m[2] || 'px';
  if (unit === 'px') return value;
  if (unit === '%') {
    const b = finiteOrNull(base);
    return b === null || b < 0 ? null : (value * b) / 100;
  }
  const opts = options && typeof options === 'object' ? options : null;
  const fontSize = positiveFontSize(opts ? opts.fontSize : undefined, 16);
  const rootFontSize = positiveFontSize(opts ? opts.rootFontSize : undefined, fontSize);
  return value * (unit === 'rem' ? rootFontSize : fontSize);
}

function splitTokenList(text) {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  return trimmed.split(/\s+/);
}

/**
 * Expand a `border-radius` shorthand into `[[rx, ry] x 4]` (TL, TR, BR, BL).
 *
 * Accepted inputs:
 * - a finite non-negative number (uniform square radius, px);
 * - a shorthand string: 1-4 whitespace-separated horizontal tokens,
 *   optionally followed by `/` and 1-4 vertical tokens (without the slash
 *   the horizontal list doubles as the vertical list);
 * - an array of 1-4 length tokens (strings and/or numbers), optionally
 *   containing a `'/'` separator token splitting horizontal from
 *   vertical tokens — the tokenized form a shorthand expander produces.
 *
 * Horizontal tokens resolve percentages against `options.width`, vertical
 * tokens against `options.height`. `calc()` and other functional notation
 * must be resolved by the caller beforehand.
 *
 * Returns `null` when the input is empty, has more than 4 tokens per axis,
 * more than one `/`, or any token fails to resolve — never a partial or
 * NaN-polluted result.
 *
 * @param {number|string|Array<number|string>} input
 * @param {{ width?: number, height?: number, fontSize?: number, rootFontSize?: number }} [options]
 * @returns {Array<[number, number]>|null}
 */
export function expandBorderRadiusValues(input, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const width = finiteOrNull(opts.width) ?? 0;
  const height = finiteOrNull(opts.height) ?? 0;

  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return null;
    return [[input, input], [input, input], [input, input], [input, input]];
  }

  let hTokens;
  let vTokens;
  if (typeof input === 'string') {
    const text = input.trim();
    if (text === '') return null;
    const slash = text.indexOf('/');
    if (slash < 0) {
      hTokens = splitTokenList(text);
      if (hTokens.length < 1 || hTokens.length > 4) return null;
      vTokens = hTokens;
    } else {
      if (text.indexOf('/', slash + 1) >= 0) return null;
      hTokens = splitTokenList(text.slice(0, slash));
      if (hTokens.length < 1 || hTokens.length > 4) return null;
      vTokens = splitTokenList(text.slice(slash + 1));
      if (vTokens.length < 1 || vTokens.length > 4) return null;
    }
  } else if (Array.isArray(input)) {
    const slashAt = input.indexOf('/');
    if (slashAt >= 0) {
      if (input.indexOf('/', slashAt + 1) >= 0) return null;
      hTokens = input.slice(0, slashAt);
      vTokens = input.slice(slashAt + 1);
    } else {
      hTokens = input;
      vTokens = input;
    }
    if (hTokens.length < 1 || hTokens.length > 4) return null;
    if (vTokens === input) {
      vTokens = hTokens;
    } else if (vTokens.length < 1 || vTokens.length > 4) {
      return null;
    }
  } else {
    return null;
  }

  const hIdx = TRBL_INDEX[hTokens.length - 1];
  const vIdx = TRBL_INDEX[vTokens.length - 1];
  const out = new Array(4);
  for (let i = 0; i < 4; i += 1) {
    const rx = resolveRadiusLength(hTokens[hIdx[i]], width, opts);
    const ry = resolveRadiusLength(vTokens[vIdx[i]], height, opts);
    if (rx === null || ry === null) return null;
    out[i] = [rx, ry];
  }
  return out;
}

/**
 * Resolve a single corner's raw value (`'10px'`, `'10px 20px'`, a number)
 * into an elliptical `[rx, ry]` pair for that corner: the first token is
 * the horizontal radius, the second (when present) the vertical radius;
 * a single token gives a circular corner. Missing/empty/unparseable
 * values yield the sharp-corner pair `[0, 0]`; an unparseable vertical
 * token falls back to the horizontal radius.
 *
 * @param {number|string|null|undefined} value
 * @param {number} width box width (horizontal percentage basis)
 * @param {number} height box height (vertical percentage basis)
 * @param {{ fontSize?: number, rootFontSize?: number }} [options]
 * @returns {[number, number]}
 */
export function cornerRadiusPair(value, width, height, options) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? [value, value] : [0, 0];
  }
  if (typeof value !== 'string') return [0, 0];
  const trimmed = value.trim();
  if (trimmed === '') return [0, 0];
  if (!/[\s/]/.test(trimmed)) {
    const rx = resolveRadiusLength(trimmed, width, options);
    return rx === null ? [0, 0] : [rx, rx];
  }
  const tokens = trimmed.split(/[\s/]+/).filter(Boolean);
  if (tokens.length === 0) return [0, 0];
  const rx = resolveRadiusLength(tokens[0], width, options);
  if (rx === null) return [0, 0];
  if (tokens.length === 1) return [rx, rx];
  const ry = resolveRadiusLength(tokens[1], height, options);
  return [rx, ry === null ? rx : ry];
}

function hasPairShape(pair) {
  return !!pair && typeof pair.length === 'number' && pair.length >= 2;
}

function clampedComponent(value) {
  const n = finiteOrNull(value);
  return n === null ? NaN : n > 0 ? n : 0;
}

/**
 * CSS Backgrounds 3 section 5.1 global overlap factor for a radii array:
 * `f = min(1, width / (TLx + TRx), width / (BLx + BRx),
 * height / (TLy + BLy), height / (TRy + BRy))`, skipping zero sums.
 * Negative components clamp to 0 before summing. Returns `null` for
 * malformed radii or a negative/non-finite box size.
 *
 * @param {Array<[number, number]>} radii TL, TR, BR, BL corner pairs
 * @param {number} width
 * @param {number} height
 * @returns {number|null}
 */
export function overlapScaleFactor(radii, width, height) {
  if (!Array.isArray(radii) || radii.length !== 4) return null;
  const w = finiteOrNull(width);
  const h = finiteOrNull(height);
  if (w === null || h === null || w < 0 || h < 0) return null;
  const tl = radii[0];
  const tr = radii[1];
  const br = radii[2];
  const bl = radii[3];
  if (!hasPairShape(tl) || !hasPairShape(tr) || !hasPairShape(br) || !hasPairShape(bl)) return null;
  const topX = clampedComponent(tl[0]) + clampedComponent(tr[0]);
  const bottomX = clampedComponent(bl[0]) + clampedComponent(br[0]);
  const leftY = clampedComponent(tl[1]) + clampedComponent(bl[1]);
  const rightY = clampedComponent(tr[1]) + clampedComponent(br[1]);
  if (Number.isNaN(topX) || Number.isNaN(bottomX) || Number.isNaN(leftY) || Number.isNaN(rightY)) {
    return null;
  }
  let f = 1;
  if (topX > 0) {
    const ratio = w / topX;
    if (ratio < f) f = ratio;
  }
  if (bottomX > 0) {
    const ratio = w / bottomX;
    if (ratio < f) f = ratio;
  }
  if (leftY > 0) {
    const ratio = h / leftY;
    if (ratio < f) f = ratio;
  }
  if (rightY > 0) {
    const ratio = h / rightY;
    if (ratio < f) f = ratio;
  }
  return f;
}

/**
 * Apply the CSS global overlap scaling to all four corners uniformly:
 * every one of the eight radii is multiplied by the same factor `f`, so
 * corner proportions are preserved (per-corner clamping would distort
 * them). Negative components clamp to 0 first. The input is never
 * mutated; a fresh `[[rx, ry] x 4]` array is returned, or `null` when
 * the radii are malformed or the box size is negative/non-finite.
 *
 * @param {Array<[number, number]>} radii TL, TR, BR, BL corner pairs
 * @param {number} width
 * @param {number} height
 * @returns {Array<[number, number]>|null}
 */
export function scaleCornerRadiiForOverlap(radii, width, height) {
  const f = overlapScaleFactor(radii, width, height);
  if (f === null) return null;
  const out = new Array(4);
  for (let i = 0; i < 4; i += 1) {
    const pair = radii[i];
    out[i] = [clampedComponent(pair[0]) * f, clampedComponent(pair[1]) * f];
  }
  return out;
}

/**
 * Point-in-rounded-rectangle test in the rectangle's own coordinate
 * space (callers inverse-transform the point into local space first).
 *
 * Boundary convention mirrors the input layer's half-open rectangle
 * contract by default: left/top edges closed, right/bottom edges open,
 * so an unrounded corner behaves exactly like the plain rectangle test
 * and no off-by-one appears on straight edges. Pass
 * `options.boundary === 'inclusive'` for a fully closed boundary
 * (e.g. geometric queries where the far edges count as inside).
 * Zero/negative-size rectangles never contain a point in either mode.
 *
 * Corner handling: a point inside a corner square must satisfy that
 * corner's ellipse equation `((px - cx) / rx)^2 + ((py - cy) / ry)^2 <= 1`
 * (points exactly on the curve count as inside); points in the inner
 * cross region are accepted immediately. Degenerate corners
 * (`rx === 0` or `ry === 0`, including negative components clamped to
 * 0) are sharp corners and never divide by zero. Pass radii already
 * scaled by {@link scaleCornerRadiiForOverlap} for CSS-exact overlap
 * behaviour; with unscaled overlapping radii the first matching corner
 * in TL, TR, BR, BL order decides.
 *
 * @param {number} px
 * @param {number} py
 * @param {{ x?: number, y?: number, width?: number, height?: number, left?: number, top?: number }} rect
 * @param {Array<[number, number]>|null} radii TL, TR, BR, BL pairs, or null for a plain rectangle
 * @param {{ boundary?: string }} [options]
 * @returns {boolean}
 */
export function pointInRoundedRect(px, py, rect, radii, options) {
  const x = finiteOrNull(rect && typeof rect === 'object' ? (rect.x ?? rect.left) : undefined);
  const y = finiteOrNull(rect && typeof rect === 'object' ? (rect.y ?? rect.top) : undefined);
  const w = finiteOrNull(rect && typeof rect === 'object' ? (rect.width ?? rect.w) : undefined);
  const h = finiteOrNull(rect && typeof rect === 'object' ? (rect.height ?? rect.h) : undefined);
  if (x === null || y === null || w === null || h === null) return false;
  if (typeof px !== 'number' || !Number.isFinite(px)) return false;
  if (typeof py !== 'number' || !Number.isFinite(py)) return false;
  if (!(w > 0) || !(h > 0)) return false;

  const inclusive = !!options && typeof options === 'object' && options.boundary === 'inclusive';
  const x1 = x + w;
  const y1 = y + h;
  if (inclusive) {
    if (px < x || px > x1 || py < y || py > y1) return false;
  } else if (px < x || px >= x1 || py < y || py >= y1) {
    return false;
  }
  if (!Array.isArray(radii) || radii.length !== 4) return true;

  // Corner squares anchored at edge point (ex, ey) with ellipse center
  // offset inward by (rx, ry): TL (x, y), TR (x1, y), BR (x1, y1), BL (x, y1).
  for (let i = 0; i < 4; i += 1) {
    const pair = radii[i];
    if (!hasPairShape(pair)) continue;
    const rx = finiteOrNull(pair[0]);
    const ry = finiteOrNull(pair[1]);
    if (rx === null || ry === null || !(rx > 0) || !(ry > 0)) continue;
    const right = i === 1 || i === 2;
    const bottom = i === 2 || i === 3;
    const ex = right ? x1 : x;
    const ey = bottom ? y1 : y;
    const inX = right ? px > ex - rx : px < ex + rx;
    const inY = bottom ? py > ey - ry : py < ey + ry;
    if (!inX || !inY) continue;
    const dx = (px - (right ? ex - rx : ex + rx)) / rx;
    const dy = (py - (bottom ? ey - ry : ey + ry)) / ry;
    return dx * dx + dy * dy <= 1;
  }
  return true;
}
