import { isEasingToken, parseEasing, splitTopLevelWhitespace } from './easing.mjs';
import { parseColor as parseCanonicalColor } from '../air-style/values.mjs';

// Color & discrete interpolation for f32 instance fields.
// Pure JS, browser-safe, no Node built-ins, zero allocation on tick() hot path.
//
// Numeric channel convention: RGBA arrays/views hold straight (unpremultiplied)
// sRGB values in [0, 1] (same layout as parseColorAlpha / V_COLOR in typora).
// `mixRgba(a, b, t, out4, premul)` performs linear interpolation on the numeric
// sRGB channel values (CSS Color 4 legacy sRGB interpolation); when `premul` is
// truthy, RGB channels are multiplied by alpha before mixing and un-premultiplied
// afterwards (CSS Color 4 §13: changing to premultiplied form -> linearly
// interpolating each component -> undoing premultiplication).

export const INTERP_LINEAR = 'linear';
export const INTERP_DISCRETE = 'discrete';
export const INTERP_ENUM = 'enum';
export const INTERP_VISIBILITY = 'visibility';
export const INTERP_DISPLAY = 'display';
export const INTERP_INTEGER = 'integer';

/**
 * Linear sRGB numeric interpolation of RGBA into out4 (length >= 4).
 * t === 0 returns a's exact components and t === 1 returns b's exact components
 * (CSS Values 4 §3: p = 0 produces VA and p = 1 produces VB).
 * With premul=true, intermediate RGB is unpremultiplied by interpolated alpha;
 * when interpolated alpha is <= 0 the RGB of a fully transparent pixel is 0
 * (premultiplied zero -> straight zero), avoiding transparent-black fringes.
 */
export function mixRgba(a, b, t, out4, premul = false) {
  if (Number.isNaN(t)) throw new TypeError(`color progress must not be NaN (got ${String(t)})`);
  if (!out4 || out4.length < 4) {
    throw new RangeError('mixRgba: out4 must be an array or TypedArray of length >= 4');
  }
  if (t === 0) {
    out4[0] = a[0];
    out4[1] = a[1];
    out4[2] = a[2];
    out4[3] = a[3];
    return out4;
  }
  if (t === 1) {
    out4[0] = b[0];
    out4[1] = b[1];
    out4[2] = b[2];
    out4[3] = b[3];
    return out4;
  }
  const aA = a[3];
  const bA = b[3];
  const outA = aA + (bA - aA) * t;
  // Interior opaque fast path (premul with both alpha === 1 === outA and a
  // finite t): the premultiplied detour divides by exactly 1 and multiplies
  // by exactly 1, so straight mixing is bit-identical
  // (a*1 + (b*1 - a*1) * t === a + (b - a) * t for finite a, b). Non-finite t
  // keeps the premul detour so outA becomes NaN and RGB is forced to 0,
  // bit-identical to the pre-round2 formula.
  if (premul && (aA !== 1 || bA !== 1 || !Number.isFinite(t))) {
    // Factored form: each premultiplied product is computed once instead of
    // twice; (bP - aP) is the identical subtraction as (b*bA - a*aA), so every
    // intermediate double is bit-identical to the unfactored formula.
    const aPr = a[0] * aA;
    const aPg = a[1] * aA;
    const aPb = a[2] * aA;
    const pR = aPr + (b[0] * bA - aPr) * t;
    const pG = aPg + (b[1] * bA - aPg) * t;
    const pB = aPb + (b[2] * bA - aPb) * t;
    if (outA > 0) {
      out4[0] = pR / outA;
      out4[1] = pG / outA;
      out4[2] = pB / outA;
    } else {
      out4[0] = 0;
      out4[1] = 0;
      out4[2] = 0;
    }
  } else {
    out4[0] = a[0] + (b[0] - a[0]) * t;
    out4[1] = a[1] + (b[1] - a[1]) * t;
    out4[2] = a[2] + (b[2] - a[2]) * t;
  }
  out4[3] = outA;
  return out4;
}

/** sRGB [0,1] -> gamma-linear light [0,1] (for callers doing linear-light color mixing). */
export function srgbToLinearLight(c) {
  if (!Number.isFinite(c)) return c;
  if (c < 0) return c / 12.92;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Gamma-linear light [0,1] -> sRGB [0,1]. */
export function linearLightToSrgb(c) {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

// ---------------------------------------------------------------------------
// CSS <color> parsing and interpolation (CSS Color 4, CSS Transitions 1).
//
// Coordinate conventions (audited and fixed by existing module + WPT contracts):
// - Numeric arrays `[r, g, b, a]` in this module and its consumers are STRAIGHT
//   (unpremultiplied) gamma-encoded sRGB in [0, 1] (same layout as
//   air-style/values.mjs parseColor, and ColorTransitionTrack's view lanes).
// - CSS transitions interpolate in premultiplied sRGB by default (CSS Color 4 §13.5,
//   WPT color-transition-premultiplied.html and Web Animations `colorType`:
//   `transparent` -> `green` midpoint is `rgba(0, 128, 0, 0.5)`, and
//   `#ff000066` -> `#0000ffcc` midpoint is `rgba(85, 0, 170, 0.6)`). Premultiplied
//   interpolation multiplies RGB by alpha BEFORE mixing and divides by interpolated
//   alpha AFTER mixing, so hidden RGB of an `alpha = 0` endpoint (e.g. `transparent`
//   black `[0,0,0,0]` or `rgba(255,0,0,0)`) never bleeds hue/darkness into visible
//   interior frames. When interpolated alpha <= 0 (only reachable with zero-alpha
//   endpoints for t in [0,1]), premultiplied RGB is 0 so straight RGB is [0,0,0]
//   (never NaN, never garbage hue). `premul: false` selects straight (non-premultiplied)
//   component-wise sRGB mixing (note: CSS Color 4 §13.5 premultiplies in sRGB; the
//   non-premultiplied model is offered for explicit callers only).
// - Interpolation space defaults to `'srgb'` (CSS Color 4 §13.3 compatibility rule for
//   hex/named/rgb()/hsl() without missing components and WPT `colorType`, which
//   interpolates `hsl(0,100%,50%)` -> `hsl(240,100%,50%)` as `rgb(128,0,128)` at t=0.5).
//   Passing `space: 'hsl'` interpolates explicitly in polar HSL (CSS Color 4 §13.5 polar
//   premultiplication: hue is NOT premultiplied, S and L ARE premultiplied; powerless
//   hue at S=0 takes the other endpoint's hue; hue arc defaults to `'shorter'`).
// - `mixRgba(a, b, t, out4, premul)` below/above remains the low-level UNCLAMPED numeric
//   mixer used by ColorTransitionTrack (easing overshoot extrapolates; callers own gamut).
//   The CSS-level helpers (`interpolateCssColor`, `mixCssColor`) clamp progress `t` to
//   [0, 1] and output channels to [0, 1] and never return NaN for finite inputs.

// Named-color table (M1464 cleanup): self-contained 148-entry CSS named
// color table. This module must NOT import field-mapper (D1 legacy,
// scheduled for deletion per ARCHITECTURE-NO-COMPROMISE S6.3/S6.6), and
// air-style/values.mjs exports no named-colors map (its NAMED_COLORS subset
// is private), so the table lives here. Values are the CSS Color 4 named
// color hex values (verified identical to the former field-mapper alias).
// `transparent` is a keyword handled separately in parseCssColorInternal
// (it is not one of the 148 named colors and existing consumers pin the
// table size at exactly 148).
export const NAMED_COLORS = Object.freeze({
  aliceblue: '#f0f8ff', antiquewhite: '#faebd7', aqua: '#00ffff', aquamarine: '#7fffd4',
  azure: '#f0ffff', beige: '#f5f5dc', bisque: '#ffe4c4', black: '#000000',
  blanchedalmond: '#ffebcd', blue: '#0000ff', blueviolet: '#8a2be2', brown: '#a52a2a',
  burlywood: '#deb887', cadetblue: '#5f9ea0', chartreuse: '#7fff00', chocolate: '#d2691e',
  coral: '#ff7f50', cornflowerblue: '#6495ed', cornsilk: '#fff8dc', crimson: '#dc143c',
  cyan: '#00ffff', darkblue: '#00008b', darkcyan: '#008b8b', darkgoldenrod: '#b8860b',
  darkgray: '#a9a9a9', darkgreen: '#006400', darkgrey: '#a9a9a9', darkkhaki: '#bdb76b',
  darkmagenta: '#8b008b', darkolivegreen: '#556b2f', darkorange: '#ff8c00', darkorchid: '#9932cc',
  darkred: '#8b0000', darksalmon: '#e9967a', darkseagreen: '#8fbc8f', darkslateblue: '#483d8b',
  darkslategray: '#2f4f4f', darkslategrey: '#2f4f4f', darkturquoise: '#00ced1', darkviolet: '#9400d3',
  deeppink: '#ff1493', deepskyblue: '#00bfff', dimgray: '#696969', dimgrey: '#696969',
  dodgerblue: '#1e90ff', firebrick: '#b22222', floralwhite: '#fffaf0', forestgreen: '#228b22',
  fuchsia: '#ff00ff', gainsboro: '#dcdcdc', ghostwhite: '#f8f8ff', gold: '#ffd700',
  goldenrod: '#daa520', gray: '#808080', green: '#008000', greenyellow: '#adff2f',
  grey: '#808080', honeydew: '#f0fff0', hotpink: '#ff69b4', indianred: '#cd5c5c',
  indigo: '#4b0082', ivory: '#fffff0', khaki: '#f0e68c', lavender: '#e6e6fa',
  lavenderblush: '#fff0f5', lawngreen: '#7cfc00', lemonchiffon: '#fffacd', lightblue: '#add8e6',
  lightcoral: '#f08080', lightcyan: '#e0ffff', lightgoldenrodyellow: '#fafad2', lightgray: '#d3d3d3',
  lightgreen: '#90ee90', lightgrey: '#d3d3d3', lightpink: '#ffb6c1', lightsalmon: '#ffa07a',
  lightseagreen: '#20b2aa', lightskyblue: '#87cefa', lightslategray: '#778899', lightslategrey: '#778899',
  lightsteelblue: '#b0c4de', lightyellow: '#ffffe0', lime: '#00ff00', limegreen: '#32cd32',
  linen: '#faf0e6', magenta: '#ff00ff', maroon: '#800000', mediumaquamarine: '#66cdaa',
  mediumblue: '#0000cd', mediumorchid: '#ba55d3', mediumpurple: '#9370db', mediumseagreen: '#3cb371',
  mediumslateblue: '#7b68ee', mediumspringgreen: '#00fa9a', mediumturquoise: '#48d1cc', mediumvioletred: '#c71585',
  midnightblue: '#191970', mintcream: '#f5fffa', mistyrose: '#ffe4e1', moccasin: '#ffe4b5',
  navajowhite: '#ffdead', navy: '#000080', oldlace: '#fdf5e6', olive: '#808000',
  olivedrab: '#6b8e23', orange: '#ffa500', orangered: '#ff4500', orchid: '#da70d6',
  palegoldenrod: '#eee8aa', palegreen: '#98fb98', paleturquoise: '#afeeee', palevioletred: '#db7093',
  papayawhip: '#ffefd5', peachpuff: '#ffdab9', peru: '#cd853f', pink: '#ffc0cb',
  plum: '#dda0dd', powderblue: '#b0e0e6', purple: '#800080', rebeccapurple: '#663399',
  red: '#ff0000', rosybrown: '#bc8f8f', royalblue: '#4169e1', saddlebrown: '#8b4513',
  salmon: '#fa8072', sandybrown: '#f4a460', seagreen: '#2e8b57', seashell: '#fff5ee',
  sienna: '#a0522d', silver: '#c0c0c0', skyblue: '#87ceeb', slateblue: '#6a5acd',
  slategray: '#708090', slategrey: '#708090', snow: '#fffafa', springgreen: '#00ff7f',
  steelblue: '#4682b4', tan: '#d2b48c', teal: '#008080', thistle: '#d8bfd8',
  tomato: '#ff6347', turquoise: '#40e0d0', violet: '#ee82ee', wheat: '#f5deb3',
  white: '#ffffff', whitesmoke: '#f5f5f5', yellow: '#ffff00', yellowgreen: '#9acd32',
});

const CSS_CURRENT_COLOR_MAX_DEPTH = 16;

// Shared "currentColor seen" marker set for interpolateCssColor endpoint
// parses. resolveCurrentColor adds object-wrapper keys and string keys (string
// keys are only deleted after a successful recursive parse) while walking a
// currentColor chain, so a parse can leave entries both on success (wrappers)
// and on a thrown parse (string key still present). The set is cleared in
// `finally` after every endpoint parse and reentrant interpolations get a
// fresh Set, so idle state is always empty and FROM/TO parses stay isolated
// (matching the former per-parse `new Set()` while keeping the hot path
// allocation-free).
const EMPTY_SEEN = new Set();
let _emptySeenInUse = false;

function parseCssColorEndpoint(input, currentColor, label) {
  if (_emptySeenInUse) return parseCssColorInternal(input, currentColor, new Set(), label);
  _emptySeenInUse = true;
  try {
    return parseCssColorInternal(input, currentColor, EMPTY_SEEN, label);
  } finally {
    EMPTY_SEEN.clear();
    _emptySeenInUse = false;
  }
}

// Bounded read-only endpoint cache for the string hot path. Only plain color
// strings with no currentColor context (and no `currentcolor` token, whose
// resolution depends on the context) are cached; parse results are a pure
// function of the raw string in that case. Cached arrays are module-internal
// and read-only (interpolate/format paths never mutate or return them), so
// repeat interpolations of the same endpoint strings skip the full CSS parse
// while every value stays bit-identical. Failures are never cached.
const _COLOR_ENDPOINT_CACHE_MAX = 256;
const _COLOR_ENDPOINT_CACHE = new Map();
const _CURRENT_COLOR_RE = /currentcolor/i;
const _CURRENT_COLOR_EMBEDDED_RE = /currentcolor\s*\(/i;

function parseCssColorEndpointCached(input, currentColor, label) {
  if (typeof input === 'string' && currentColor === undefined && input.length <= 256 && !_CURRENT_COLOR_RE.test(input)
    && !_CURRENT_COLOR_EMBEDDED_RE.test(input)) {
    const hit = _COLOR_ENDPOINT_CACHE.get(input);
    if (hit !== undefined) return hit;
    const parsed = parseCssColorEndpoint(input, undefined, label);
    if (_COLOR_ENDPOINT_CACHE.size >= _COLOR_ENDPOINT_CACHE_MAX) _COLOR_ENDPOINT_CACHE.clear();
    _COLOR_ENDPOINT_CACHE.set(input, parsed);
    return parsed;
  }
  return parseCssColorEndpoint(input, currentColor, label);
}

function clamp01(n) {
  if (!(n > 0)) return 0;
  return n >= 1 ? 1 : n;
}

function normalizeHueDeg(deg) {
  if (!Number.isFinite(deg)) return 0;
  const r = deg % 360;
  if (r === 0) return 0;
  return r < 0 ? r + 360 : r;
}

function stripCssComments(text) {
  return text.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ');
}

function isPlainObjectLike(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
}

function colorComponentFromRgbaLike(input, label) {
  const out = new Array(4);
  if (input !== null && typeof input === 'object' && typeof input.length === 'number' && input.length >= 3) {
    out[0] = input[0];
    out[1] = input[1];
    out[2] = input[2];
    out[3] = input.length >= 4 ? input[3] : 1;
  } else if (isPlainObjectLike(input) && ('r' in input || 'R' in input || 'g' in input || 'G' in input || 'b' in input || 'B' in input)) {
    out[0] = input.r !== undefined ? input.r : input.R;
    out[1] = input.g !== undefined ? input.g : input.G;
    out[2] = input.b !== undefined ? input.b : input.B;
    out[3] = input.a !== undefined ? input.a : (input.alpha !== undefined ? input.alpha : (input.A !== undefined ? input.A : 1));
  } else {
    throw new TypeError(`${label}: expected CSS color string or [r,g,b,a] array/object, got ${typeof input}`);
  }
  for (let i = 0; i < 4; i += 1) {
    if (typeof out[i] !== 'number' || !Number.isFinite(out[i])) {
      throw new RangeError(`${label}: color channel ${i} must be a finite number, got ${String(out[i])}`);
    }
    out[i] = clamp01(out[i]);
  }
  return out;
}

function resolveCurrentColor(currentColor, label, seen) {
  // Unwrap object-form context wrappers iteratively (not recursively) so cyclic
  // or arbitrarily deep `{ currentColor: ... }` chains hit the same documented
  // depth/cycle RangeErrors as the string path instead of overflowing the stack.
  while (isPlainObjectLike(currentColor) && !('r' in currentColor) && !('g' in currentColor) && !('b' in currentColor)
    && ('currentColor' in currentColor || 'currentColorRaw' in currentColor || 'color' in currentColor)) {
    if (seen.has(currentColor)) {
      throw new RangeError(`${label}: cyclic or unresolved currentColor reference`);
    }
    if (seen.size >= CSS_CURRENT_COLOR_MAX_DEPTH) {
      throw new RangeError(`${label}: currentColor resolution depth exceeded`);
    }
    seen.add(currentColor);
    currentColor = currentColor.currentColor !== undefined ? currentColor.currentColor
      : (currentColor.currentColorRaw !== undefined ? currentColor.currentColorRaw : currentColor.color);
  }
  if (currentColor === undefined || currentColor === null) {
    throw new RangeError(`${label}: currentColor requires a currentColor context value`);
  }
  if (typeof currentColor === 'string') {
    const t = stripCssComments(currentColor.replace(/\r\n?/g, '\n')).trim();
    const key = t.toLowerCase();
    if (!key || key === 'currentcolor' || seen.has(key)) {
      throw new RangeError(`${label}: cyclic or unresolved currentColor reference`);
    }
    if (seen.size >= CSS_CURRENT_COLOR_MAX_DEPTH) {
      throw new RangeError(`${label}: currentColor resolution depth exceeded`);
    }
    seen.add(key);
    const out = parseCssColorInternal(t, undefined, seen, label);
    seen.delete(key);
    return out;
  }
  return colorComponentFromRgbaLike(currentColor, label);
}


const LEGACY_CHANNEL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?%?$/i;

/**
 * Strict-grammar gate (M1464): the canonical air-style/values.mjs parseColor
 * accepts a few strings leniently that this module's WPT-derived contract
 * rejects with RangeError (legacy mixed number/% rgb channels, legacy unit
 * suffix channels, comma+slash mixes, legacy none, legacy unitless HSL S/L).
 * Runs only on inputs the canonical parser already accepted, so it can only
 * narrow acceptance; everything else defers to the canonical grammar.
 */
function assertCanonicalStringStrict(text, label) {
  const head = /^([a-z][a-z0-9-]*)\s*\(/.exec(text.toLowerCase());
  if (!head) return;
  const name = head[1];
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close <= open) return;
  const body = text.slice(open + 1, close);
  const hasComma = body.includes(',');
  const hasSlash = body.includes('/');
  const fail = (why) => { throw new RangeError(`${label}: ${why} ("${text}")`); };
  if (name === 'rgb' || name === 'rgba') {
    if (hasComma && hasSlash) fail('cannot mix comma and slash syntax');
    if (hasComma && /\bnone\b/i.test(body)) fail('none is not allowed in legacy comma syntax');
    if (hasComma) {
      const parts = body.split(',').map((x) => x.trim());
      if (parts.length !== 3 && parts.length !== 4) fail('legacy comma syntax expects 3 or 4 arguments');
      const kinds = parts.slice(0, 3).map((tok) => (tok.endsWith('%') ? '%' : 'n'));
      if (!(kinds[0] === kinds[1] && kinds[1] === kinds[2])) {
        fail('legacy rgb()/rgba() channels must be all numbers or all percentages');
      }
      for (const tok of parts) {
        if (!LEGACY_CHANNEL_RE.test(tok)) fail(`invalid channel "${tok}"`);
      }
    } else {
      const slashParts = body.split('/');
      const chans = slashParts[0].trim().split(/\s+/).filter(Boolean);
      if (chans.length === 3) {
        for (const tok of chans) {
          if (tok.toLowerCase() !== 'none' && !LEGACY_CHANNEL_RE.test(tok)) fail(`invalid rgb channel "${tok}"`);
        }
      }
    }
  } else if (name === 'hsl' || name === 'hsla') {
    if (hasComma && /\bnone\b/i.test(body)) fail('none is not allowed in legacy comma syntax');
    if (hasComma) {
      const parts = body.split(',').map((x) => x.trim());
      if (parts.length !== 3 && parts.length !== 4) fail('legacy comma syntax expects 3 or 4 arguments');
      if (parts[1] && !parts[1].endsWith('%')) fail('legacy hsl() saturation/lightness must be percentages');
      if (parts[2] && !parts[2].endsWith('%')) fail('legacy hsl() saturation/lightness must be percentages');
    }
  } else if (name === 'color') {
    if (hasComma) fail('color() does not accept comma syntax');
  }
}

function rewriteModernNoneComponents(text) {
  const head = /^([a-z][a-z0-9-]*)\s*\(/.exec(text.toLowerCase());
  if (!head) return text;
  const name = head[1];
  if (name !== 'rgb' && name !== 'rgba' && name !== 'hsl' && name !== 'hsla' && name !== 'color') return text;
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close <= open) return text;
  let body = text.slice(open + 1, close);
  if (body.includes(',')) return text;
  const slashParts = body.split('/');
  let chanPart = slashParts[0];
  const toks = chanPart.trim().split(/\s+/).filter(Boolean);
  // color(srgb ...) carries a leading space keyword; channels follow it.
  const isColorFn = name === 'color';
  const chanToks = isColorFn ? toks.slice(1) : toks;
  if (name === 'rgb' || name === 'rgba') {
    if (chanToks.length === 3) {
      const mapped = chanToks.map((tok) => (tok.toLowerCase() === 'none' ? '0' : tok));
      const joined = mapped.join(' ');
      chanPart = isColorFn ? chanPart : (' ' + joined + ' ');
      body = joined + (slashParts.length > 1 ? '/' + slashParts.slice(1).join('/') : '');
      if (isColorFn) body = toks[0] + ' ' + mapped.join(' ') + (slashParts.length > 1 ? ' / ' + slashParts.slice(1).join('/') : '');
      return text.slice(0, open + 1) + body + text.slice(close);
    }
  } else if (name === 'hsl' || name === 'hsla') {
    if (chanToks.length === 3) {
      const mapped = chanToks.map((tok, i) => {
        if (i === 0) return tok;
        if (tok.toLowerCase() === 'none') return '0%';
        if (!tok.endsWith('%') && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(tok)) return tok + '%';
        return tok;
      });
      body = mapped.join(' ') + (slashParts.length > 1 ? ' / ' + slashParts.slice(1).join('/') : '');
      return text.slice(0, open + 1) + body + text.slice(close);
    }
  } else if (isColorFn) {
    if (chanToks.length === 3) {
      const mapped = chanToks.map((tok) => (tok.toLowerCase() === 'none' ? '0' : tok));
      body = toks[0] + ' ' + mapped.join(' ') + (slashParts.length > 1 ? ' / ' + slashParts.slice(1).join('/') : '');
      return text.slice(0, open + 1) + body + text.slice(close);
    }
  }
  return text;
}
function rewriteNoneAlphaTokens(text) {
  return text.replace(/\/\s*none(?=[\s),]|$)/gi, '/ 0');
}

function parseCssColorInternal(input, currentColor, seen, label) {
  if (input !== null && typeof input === 'object') {
    return colorComponentFromRgbaLike(input, label);
  }
  if (typeof input !== 'string') {
    throw new TypeError(`${label}: expected a CSS color string, got ${typeof input}`);
  }
  const text = stripCssComments(input.replace(/\r\n?/g, '\n')).trim();
  if (!text) throw new RangeError(`${label}: empty CSS color string`);
  const lower = text.toLowerCase();

  if (lower === 'transparent') return [0, 0, 0, 0];
  if (lower === 'currentcolor') {
    return resolveCurrentColor(currentColor, label, seen);
  }

  // Canonical sRGB resolution (M1464): air-style/values.mjs parseColor is
  // the single owner of CSS Color 4 string grammar (hex, rgb/rgba,
  // hsl/hsla, hwb, lab/lch, oklab/oklch, color(srgb), color-mix in
  // srgb/srgb-linear, transparent, the canonical named subset) and returns
  // straight {r,g,b,a} floats in [0,1] or null. Interpolation spaces here
  // (srgb / hsl) consume only these sRGB coordinates, so no non-sRGB
  // coordinate extraction is needed. The none-alpha pre-pass preserves
  // this module's CSS Color 4 S4.4 reading (missing alpha = 0), which the
  // canonical parser maps to 1.
  // Legacy-none / missing-component pre-pass (M1464): canonical parseColor
  // maps modern rgb `none` channels and unitless hsl S/L to null, and maps
  // `none` alpha to 1. This module's CSS Color 4 S4.4 contract treats
  // missing components as 0 (channels and alpha; unitless S/L as %). Rewrite
  // those tokens to explicit zeros/percentages before delegation so the
  // canonical parser resolves them; legacy comma forms are untouched here
  // (the strict gate below rejects them, and canonical null also falls
  // through to RangeError).
  const healed = rewriteModernNoneComponents(rewriteNoneAlphaTokens(text));
  // currentColor embedded in a larger expression (e.g. color-mix sides):
  // resolve it through this module's context resolver first, then let the
  // canonical parser resolve the rewritten sRGB string. Only the bare
  // `currentColor` whole-string form takes the resolveCurrentColor branch
  // above; embedded forms substitute the resolved context color as an
  // rgb() token whose canonical parseColor then owns the outer grammar.
  let toParse = healed;
  const _hasCurrentColorToken = /currentcolor/i.test(toParse);
  if (_hasCurrentColorToken && _CURRENT_COLOR_EMBEDDED_RE.test(toParse)
    && (currentColor === undefined || currentColor === null)) {
    throw new RangeError(`${label}: currentColor requires a currentColor context value`);
  }
  if (_hasCurrentColorToken && currentColor !== undefined && currentColor !== null) {
    const resolved = resolveCurrentColor(currentColor, label, seen);
    const rgbTok = `rgb(${Math.round(resolved[0] * 255)} ${Math.round(resolved[1] * 255)} ${Math.round(resolved[2] * 255)} / ${resolved[3]})`;
    toParse = toParse.replace(/currentcolor/gi, rgbTok);
  }
  const canonical = parseCanonicalColor(toParse, null);
  if (canonical) {
    assertCanonicalStringStrict(text, label);
    return [clamp01(canonical.r), clamp01(canonical.g), clamp01(canonical.b), clamp01(canonical.a)];
  }
  if (_CURRENT_COLOR_EMBEDDED_RE.test(toParse)) {
    // Embedded `currentColor(ctx)` without a context: the canonical parser
    // resolves the function form on its own. Such strings are never cached
    // (the endpoint-cache predicate skips them), so behavior is unchanged.
  }
  // The canonical named subset misses most of the 148 CSS named colors
  // this module has always accepted; resolve those through the canonical
  // local table below (hex strings the canonical parser accepts verbatim).
  // transparent is handled above and never reaches this branch.
  if (Object.prototype.hasOwnProperty.call(NAMED_COLORS, lower)) {
    const byName = parseCanonicalColor(NAMED_COLORS[lower], null);
    if (byName) {
      return [clamp01(byName.r), clamp01(byName.g), clamp01(byName.b), clamp01(byName.a)];
    }
  }
  throw new RangeError(`${label}: unsupported or invalid CSS color "${input}"`);
}


const _HSL_SCRATCH = [0, 0, 0];
const _HSL_A = [0, 0, 0];
const _HSL_B = [0, 0, 0];
const _HUE_FIXED = [0, 0];
const _HUE_PAIR_SCRATCH = [0, 0];
// Out-param variants: the interpolation hot path fills a caller scratch triple
// instead of allocating two [h,s,l] arrays plus the [r,g,b] result per call.
// Arithmetic is identical to the allocating helpers they replace.
function hslToSrgbUnitInto(hDeg, s, l, out) {
  const hue = normalizeHueDeg(hDeg);
  const a = s * Math.min(l, 1 - l);
  const h30 = hue / 30;
  // Inlined f(0/8/4): k = (n + h30) % 12 with n = 0/8/4; arithmetic identical
  // to the closure form for every finite hDeg (normalizeHueDeg keeps hue in
  // [0, 360), so h30 in [0, 12) and n + h30 in [0, 16) — the % 12 wraps once).
  let k = h30;
  out[0] = clamp01(l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  k = 8 + h30;
  if (k >= 12) k -= 12;
  out[1] = clamp01(l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  k = 4 + h30;
  if (k >= 12) k -= 12;
  out[2] = clamp01(l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  return out;
}

function hslToSrgbUnit(hDeg, s, l) {
  return hslToSrgbUnitInto(hDeg, s, l, [0, 0, 0]);
}

function srgbUnitToHslInto(r, g, b, out) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d <= 0 || l <= 0 || l >= 1) {
    out[0] = 0;
    out[1] = 0;
    out[2] = l;
    return out;
  }
  const s = d / (1 - Math.abs(2 * l - 1));
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  out[0] = normalizeHueDeg(h * 60);
  out[1] = clamp01(s);
  out[2] = clamp01(l);
  return out;
}

function srgbUnitToHsl(r, g, b) {
  return srgbUnitToHslInto(r, g, b, [0, 0, 0]);
}

// Hue fixup writes [t1, t2] into a 2-slot out instead of allocating the pair.
// Returns `out` so callers read fixed[0] / fixed[1] exactly as before.
function fixupHueAnglesInto(theta1, theta2, method, out) {
  if (typeof theta1 !== 'number' || !Number.isFinite(theta1) || typeof theta2 !== 'number' || !Number.isFinite(theta2)) {
    throw new TypeError(`fixupHueAngles: hue angles must be finite numbers, got (${String(theta1)}, ${String(theta2)})`);
  }
  let t1 = normalizeHueDeg(theta1);
  let t2 = normalizeHueDeg(theta2);
  const m = typeof method === 'string' && (method === 'shorter' || method === 'longer' || method === 'increasing' || method === 'decreasing')
    ? method
    : normalizeHueMethod(method);
  const d = t2 - t1;
  if (m === 'shorter') {
    if (d > 180) t1 += 360;
    else if (d < -180) t2 += 360;
  } else if (m === 'longer') {
    if (d > 0 && d < 180) t1 += 360;
    else if (d > -180 && d <= 0) t2 += 360;
  } else if (m === 'increasing') {
    if (t2 < t1) t2 += 360;
  } else if (m === 'decreasing') {
    if (t1 < t2) t1 += 360;
  }
  out[0] = t1;
  out[1] = t2;
  return out;
}

/**
 * Parse a CSS `<color>` into straight (unpremultiplied) gamma-encoded sRGB `[r, g, b, a]`
 * with every channel clamped to `[0, 1]`.
 *
 * Supported:
 * - Hex `#rgb`, `#rgba` (each nibble duplicated: `#f00a` -> r=1, g=0, b=0, a=0xaa/255),
 *   `#rrggbb`, `#rrggbbaa` (case-insensitive).
 * - `rgb()` / `rgba()` (full CSS Color 4 aliases in both comma and space/slash forms):
 *   numbers (`100` -> 100/255) and percentages (`100%` -> 1), alpha as number or `%`
 *   (`50%` -> 0.5), out-of-range values clamped to [0, 1]. Legacy comma syntax follows
 *   CSS Color 4 / WPT rules: all-number or all-% RGB channels (no mixing in legacy),
 *   S/L only % in legacy hsl, and no `none` keyword or slash in legacy syntax.
 * - `hsl()` / `hsla()` (aliases): hue in unitless degrees, `deg`, `turn`, `rad`, `grad`
 *   normalized into `[0, 360)` (e.g. `120deg`, `0.5turn`, `2rad` -> 114.591559...deg,
 *   `-120` -> 240, `780` -> 60); S/L percentages or (modern syntax) numbers.
 * - `color(srgb r g b [/ a])`, `transparent` (`[0,0,0,0]`), all 148 CSS named colors
 *   (including `rebeccapurple`, `gray`/`grey` aliases), and `currentcolor` resolved from
 *   `currentColor` (a CSS color string, `[r,g,b,a]` array, `{r,g,b,a}` object, or a
 *   `{ currentColor: ... }` context object). Unresolved `currentcolor` throws RangeError.
 * - `none` components in modern syntax behave as `0` per CSS Color 4 §4.4 / WPT
 *   (`none-components-treated-as-zero.html`); omitted alpha defaults to `1`.
 *
 * Invalid/malformed colors throw `RangeError` (wrong input type throws `TypeError`).
 * If `out` is supplied (Array or TypedArray of length >= 4), writes into `out[0..3]`
 * and returns that exact reference; otherwise returns a fresh plain Array `[r,g,b,a]`.
 *
 * @param {string|ArrayLike<number>|{r:number,g:number,b:number,a?:number}} input
 * @param {*} [currentColor]
 * @param {Array<number>|TypedArray} [out]
 * @returns {Array<number>|TypedArray}
 */
export function parseCssColor(input, currentColor = undefined, out = undefined) {
  if (out !== undefined && out !== null) {
    if ((typeof out !== 'object' && typeof out !== 'function') || typeof out.length !== 'number' || out.length < 4) {
      throw new RangeError('parseCssColor: out must be an Array or TypedArray of length >= 4');
    }
  }
  const rgba = parseCssColorEndpoint(input, currentColor, 'parseCssColor');
  if (out !== undefined && out !== null) {
    out[0] = rgba[0];
    out[1] = rgba[1];
    out[2] = rgba[2];
    out[3] = rgba[3];
    return out;
  }
  return rgba;
}

export const parseCssColorRGBA = parseCssColor;
export const parseColorString = parseCssColor;

/**
 * CSS Color 4 §13.6 hue angle fixup (angles in degrees; both angles are first
 * normalized modulo 360 into [0, 360)). Returns `[adjustedTheta1, adjustedTheta2]`
 * such that linear interpolation `theta1' + (theta2' - theta1') * p` follows the
 * selected hue arc:
 *  - `'shorter'` (default): θ₂ - θ₁ ∈ [-180, 180]. At exact ±180° the raw sign is
 *    preserved per spec pseudo-code (`> 180` / `< -180`).
 *  - `'longer'`: θ₂ - θ₁ ∈ (-360, -180] ∪ [180, 360); equal-modulo-360 hues take a
 *    +360° full turn (θ₂' = θ₁' + 360, midpoint θ₁' + 180°).
 *  - `'increasing'`: θ₂ - θ₁ ∈ [0, 360).
 *  - `'decreasing'`: θ₂ - θ₁ ∈ (-360, 0].
 */
export function fixupHueAngles(theta1, theta2, method = 'shorter') {
  return fixupHueAnglesInto(theta1, theta2, method, [0, 0]);
}

function normalizeHueMethod(method) {
  if (method === undefined || method === null) return 'shorter';
  const m = String(method).trim().toLowerCase().replace(/\s+hue$/, '');
  if (m === 'shorter' || m === 'longer' || m === 'increasing' || m === 'decreasing') return m;
  throw new RangeError(`Unknown CSS hue interpolation method: ${String(method)}`);
}

/**
 * Interpolate two hue angles (in degrees) with CSS Color 4 §13.6 hue fixing, returning
 * a hue normalized to [0, 360). `method` defaults to `'shorter'` (shorter arc, with
 * angles adjusted so θ₂ - θ₁ ∈ [-180, 180] before linear interpolation).
 */
export function interpolateHue(h1, h2, t, method = 'shorter') {
  if (typeof t !== 'number' || Number.isNaN(t)) {
    throw new TypeError(`hue progress must be a non-NaN number (got ${String(t)})`);
  }
  const pair = fixupHueAnglesInto(h1, h2, method, _HUE_PAIR_SCRATCH);
  return normalizeHueDeg(pair[0] + (pair[1] - pair[0]) * t);
}

function normalizeColorSpace(space) {
  if (space === undefined || space === null) return 'srgb';
  const s = String(space).trim().toLowerCase();
  if (s === 'srgb' || s === 'rgb' || s === 'in srgb') return 'srgb';
  if (s === 'hsl' || s === 'in hsl') return 'hsl';
  throw new RangeError(`Unsupported CSS color interpolation space: ${String(space)} (expected 'srgb' or 'hsl')`);
}

const EMPTY_INTERP_OPTS = Object.freeze({});

function normalizeCssInterpolationOptions(options) {
  if (typeof options === 'boolean') return { premul: options };
  if (Array.isArray(options) || ArrayBuffer.isView(options)) return { out: options };
  return options && typeof options === 'object' ? options : EMPTY_INTERP_OPTS;
}

/**
 * Interpolate between two CSS `<color>` endpoints (strings, or straight `[r,g,b,a]`
 * arrays / `{r,g,b,a}` objects) and return a straight `[r, g, b, a]` Array (or `opts.out`).
 *
 * Contract (documented at top of CSS color section):
 * - `t` must be a non-NaN number (NaN / non-number throws `TypeError`); progress `t` is
 *   clamped to `[0, 1]` (`t <= 0` -> exact `from`, `t >= 1` -> exact `to`, including
 *   `±Infinity`). `opts.clamp === false` disables t clamping for callers wanting numeric
 *   extrapolation, while still keeping channels finite.
 * - Default space is `'srgb'` with `premul = true` (CSS Color 4 §13.5 premultiplied sRGB,
 *   matching `TransitionManager`/`ColorTransitionTrack` and downstream `render-plan.mjs`
 *   `mixAnimatedColors`). Hidden RGB of `alpha = 0` endpoints never bleeds: from
 *   `rgba(255,0,0,0)` to `rgba(0,0,255,1)` at `t = 0.5` yields `[0, 0, 1, 0.5]`.
 * - Pass `premul: false` for straight (non-premultiplied) RGBA channel interpolation.
 * - Pass `space: 'hsl'` (and optional `hue: 'shorter' | 'longer' | 'increasing' | 'decreasing'`,
 *   default `'shorter'`) for CSS polar HSL interpolation with §13.5 polar premultiplication
 *   and §13.6 hue arc fixing.
 * - Output channels are clamped to `[0, 1]` (unless `opts.clamp === false`, in which case
 *   only non-finite values are guarded to 0 so output is never NaN).
 * - `opts.currentColor` supplies the `currentColor` resolution context (a single endpoint
 *   override can be given via `opts.fromCurrentColor` / `opts.toCurrentColor`).
 *
 * @param {string|ArrayLike<number>|{r:number,g:number,b:number,a?:number}} from
 * @param {string|ArrayLike<number>|{r:number,g:number,b:number,a?:number}} to
 * @param {number} t
 * @param {object|boolean} [options]
 * @returns {Array<number>|TypedArray} straight sRGB `[r, g, b, a]` in [0, 1]
 */
export function interpolateCssColor(from, to, t, options = undefined) {
  if (typeof t !== 'number' || Number.isNaN(t)) {
    throw new TypeError(`color progress must be a non-NaN number (got ${String(t)})`);
  }
  const opts = (options === undefined || options === null) ? EMPTY_INTERP_OPTS : normalizeCssInterpolationOptions(options);
  const clamp = opts.clamp !== false;
  const tc = clamp ? (t < 0 ? 0 : (t > 1 ? 1 : t)) : t;
  if (!Number.isFinite(tc)) throw new RangeError(`color progress must be finite when clamp is false (got ${String(t)})`);
  const space = normalizeColorSpace(opts.space !== undefined ? opts.space : opts.colorSpace);
  const premul = opts.premul !== undefined ? Boolean(opts.premul)
    : (opts.premultiplied !== undefined ? Boolean(opts.premultiplied) : true);
  const hueMethod = normalizeHueMethod(opts.hue !== undefined ? opts.hue : opts.hueInterpolation);

  let target = opts.out !== undefined ? opts.out : opts.out4;
  if (target !== undefined && target !== null) {
    if ((typeof target !== 'object' && typeof target !== 'function') || typeof target.length !== 'number' || target.length < 4) {
      throw new RangeError('interpolateCssColor: out must be an Array or TypedArray of length >= 4');
    }
  } else {
    target = [0, 0, 0, 1];
  }

  const curCtx = opts.currentColor;
  const fromCtx = opts.fromCurrentColor !== undefined ? opts.fromCurrentColor : curCtx;
  const toCtx = opts.toCurrentColor !== undefined ? opts.toCurrentColor : curCtx;
  return interpolateCssColorCore(from, to, tc, target, clamp, space, premul, hueMethod, fromCtx, toCtx);
}

// Shared interpolation core: `t`/`tc`, space/premul/hue and the target buffer
// are already validated by the public entry points, so both
// `interpolateCssColor` and the `mixCssColor` out-param form run this exact
// body (same validation order, same arithmetic) without an options copy.
function interpolateCssColorCore(from, to, tc, target, clamp, space, premul, hueMethod, fromCtx, toCtx) {
  // Each endpoint parse starts and ends with an empty EMPTY_SEEN (cleared in
  // finally), so FROM and TO are isolated from each other exactly like the
  // former per-parse `new Set()`, with zero Set allocations on this hot path.
  const a = parseCssColorEndpointCached(from, fromCtx, 'interpolateCssColor(from)');
  const b = parseCssColorEndpointCached(to, toCtx, 'interpolateCssColor(to)');

  if (tc === 0) {
    target[0] = a[0]; target[1] = a[1]; target[2] = a[2]; target[3] = a[3];
    return target;
  }
  if (tc === 1) {
    target[0] = b[0]; target[1] = b[1]; target[2] = b[2]; target[3] = b[3];
    return target;
  }

  if (space === 'hsl') {
    const ha = srgbUnitToHslInto(a[0], a[1], a[2], _HSL_A);
    const hb = srgbUnitToHslInto(b[0], b[1], b[2], _HSL_B);
    // Powerless hue (S = 0) acts as a missing hue component: fill from the other endpoint.
    if (ha[1] === 0 && hb[1] !== 0) ha[0] = hb[0];
    else if (hb[1] === 0 && ha[1] !== 0) hb[0] = ha[0];
    const fixed = fixupHueAnglesInto(ha[0], hb[0], hueMethod, _HUE_FIXED);
    const h = fixed[0] + (fixed[1] - fixed[0]) * tc;
    const aA = a[3];
    const aB = b[3];
    const outA = aA + (aB - aA) * tc;
    let s;
    let l;
    if (premul) {
      const pSa = ha[1] * aA;
      const pLa = ha[2] * aA;
      const pSb = hb[1] * aB;
      const pLb = hb[2] * aB;
      const pS = pSa + (pSb - pSa) * tc;
      const pL = pLa + (pLb - pLa) * tc;
      if (outA <= 0) {
        target[0] = 0; target[1] = 0; target[2] = 0; target[3] = 0;
        return target;
      }
      s = pS / outA;
      l = pL / outA;
    } else {
      s = ha[1] + (hb[1] - ha[1]) * tc;
      l = ha[2] + (hb[2] - ha[2]) * tc;
    }
    if (outA <= 0) {
      target[0] = 0; target[1] = 0; target[2] = 0; target[3] = 0;
      return target;
    }
    const rgb = hslToSrgbUnitInto(h, clamp01(s), clamp01(l), _HSL_SCRATCH);
    target[0] = rgb[0];
    target[1] = rgb[1];
    target[2] = rgb[2];
    target[3] = clamp01(outA);
    return target;
  }

  mixRgba(a, b, tc, target, premul);
  for (let i = 0; i < 4; i += 1) {
    const v = target[i];
    if (!Number.isFinite(v)) target[i] = 0;
    else if (clamp) target[i] = clamp01(v);
  }
  return target;
}

/**
 * Alias-friendly CSS color mixer supporting both `mixCssColor(from, to, t, opts)` and
 * `mixCssColor(from, to, t, out4[, opts])` (writes and returns `out4` when supplied).
 * Delegates to `interpolateCssColor` (same defaults: premultiplied sRGB, `t` clamped to
 * [0, 1], straight `[r, g, b, a]` output in [0, 1]).
 */
export function mixCssColor(from, to, t, outOrOptions = undefined, maybeOptions = undefined) {
  if (outOrOptions !== null && typeof outOrOptions === 'object'
    && (Array.isArray(outOrOptions) || ArrayBuffer.isView(outOrOptions))
    && typeof outOrOptions.length === 'number' && outOrOptions.length >= 4) {
    // Out-param form: resolve options inline and enter the shared core
    // directly (no merged-options copy, no second normalize pass). The
    // validation order and defaults mirror interpolateCssColor exactly;
    // the branch condition above already guarantees the out length contract.
    if (typeof t !== 'number' || Number.isNaN(t)) {
      throw new TypeError(`color progress must be a non-NaN number (got ${String(t)})`);
    }
    const opts = (maybeOptions === undefined || maybeOptions === null)
      ? EMPTY_INTERP_OPTS
      : normalizeCssInterpolationOptions(maybeOptions);
    const clamp = opts.clamp !== false;
    const tc = clamp ? (t < 0 ? 0 : (t > 1 ? 1 : t)) : t;
    if (!Number.isFinite(tc)) throw new RangeError(`color progress must be finite when clamp is false (got ${String(t)})`);
    const space = normalizeColorSpace(opts.space !== undefined ? opts.space : opts.colorSpace);
    const premul = opts.premul !== undefined ? Boolean(opts.premul)
      : (opts.premultiplied !== undefined ? Boolean(opts.premultiplied) : true);
    const hueMethod = normalizeHueMethod(opts.hue !== undefined ? opts.hue : opts.hueInterpolation);
    const curCtx = opts.currentColor;
    const fromCtx = opts.fromCurrentColor !== undefined ? opts.fromCurrentColor : curCtx;
    const toCtx = opts.toCurrentColor !== undefined ? opts.toCurrentColor : curCtx;
    return interpolateCssColorCore(from, to, tc, outOrOptions, clamp, space, premul, hueMethod, fromCtx, toCtx);
  }
  return interpolateCssColor(from, to, t, outOrOptions);
}

export const interpolateColor = interpolateCssColor;
export const tweenColor = interpolateCssColor;

/**
 * Serialize a CSS color (string, `[r,g,b,a]` array, or `{r,g,b,a}` object) into a CSS
 * string. Default format is computed-style style `rgb(r, g, b)` / `rgba(r, g, b, a)`
 * (8-bit rounded RGB, alpha rounded to 6 decimals). `format: 'hex'` emits `#rrggbb`
 * (or `#rrggbbaa` when alpha < 1 or `includeAlpha: true`).
 */
export function formatCssColor(color, options = undefined) {
  const opts = options && typeof options === 'object' ? options : {};
  const rgba = parseCssColorEndpointCached(color, opts.currentColor, 'formatCssColor');
  const fmt = String(opts.format || opts.syntax || (opts.hex ? 'hex' : 'rgba')).trim().toLowerCase();
  if (fmt === 'hex' || fmt === 'hexadecimal') {
    const toHex = (v) => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0');
    const includeAlpha = opts.includeAlpha === true || opts.alpha === true || rgba[3] < 1;
    return `#${toHex(rgba[0])}${toHex(rgba[1])}${toHex(rgba[2])}${includeAlpha ? toHex(rgba[3]) : ''}`;
  }
  const r = Math.round(clamp01(rgba[0]) * 255);
  const g = Math.round(clamp01(rgba[1]) * 255);
  const b = Math.round(clamp01(rgba[2]) * 255);
  const a = clamp01(rgba[3]);
  if (a >= 1) return `rgb(${r}, ${g}, ${b})`;
  const aStr = String(Number(a.toFixed(6)));
  return `rgba(${r}, ${g}, ${b}, ${aStr})`;
}

/**
 * True when a string argument in `TransitionManager.startProperty` is a CSS `<color>`
 * string (and therefore a color endpoint rather than a timing/easing specification).
 * Timing strings such as `'200ms linear'`, `'ease-in-out'`, `'opacity 200ms ease'` are false.
 */
export function isCssColorString(value) {
  if (typeof value !== 'string') return false;
  const t = stripCssComments(value).trim();
  if (!t) return false;
  const lower = t.toLowerCase();
  if (lower === 'transparent' || lower === 'currentcolor') return true;
  if (t[0] === '#') return true;
  if (/^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix|color)\s*\(/i.test(t)) return true;
  return Object.prototype.hasOwnProperty.call(NAMED_COLORS, lower);
}

/**
 * Ordinary CSS discrete interpolation (CSS Values / CSS Transitions 2):
 * `p` is the EASED progress (output of the transition timing function).
 * Returns `a` for p < 0.5 and `b` for p >= 0.5 (including overshoot p < 0 -> a,
 * p >= 1 -> b). Also covers 0/1 enum integer flags when they encode discrete
 * keywords rather than CSS <integer> numbers.
 */
export function mixDiscrete(a, b, p) {
  if (Number.isNaN(p)) throw new TypeError(`discrete progress must not be NaN (got ${String(p)})`);
  return p < 0.5 ? a : b;
}

export const mixEnum = mixDiscrete;

/**
 * CSS `visibility` interpolation (Web Animations 1 "Animation of visibility"):
 * If at least one endpoint is `visible` (encoded non-zero; `0` encodes a
 * non-visible keyword like `hidden`/`collapse`):
 *   - p <= 0 (exact start, or easing undershoot <= 0) -> closer endpoint `from`
 *   - p >= 1 (exact end, or easing overshoot >= 1) -> closer endpoint `to`
 *   - 0 < p < 1 -> the `visible` endpoint value (non-zero)
 * Consequences for 0/1 encoding:
 *   - hidden(0) -> visible(1): p === 0 is 0, then visible (1) for ALL 0 < p <= 1.
 *   - visible(1) -> hidden(0): visible (1) for ALL 0 <= p < 1, jumping to 0 at end.
 * If neither endpoint is `visible`, ordinary discrete animation applies (p < 0.5).
 * This matches WPT web-animations/animation-model/animation-types/property-types.js
 * `visibilityType` including easeInOutBack overshoot/undershoot checks.
 */
export function mixVisibility(fromVal, toVal, p) {
  if (Number.isNaN(p)) throw new TypeError(`visibility progress must not be NaN (got ${String(p)})`);
  const fromVisible = fromVal !== 0;
  const toVisible = toVal !== 0;
  if (fromVisible || toVisible) {
    if (p <= 0) return fromVal;
    if (p >= 1) return toVal;
    return fromVisible ? fromVal : toVal;
  }
  return p < 0.5 ? fromVal : toVal;
}

/**
 * CSS `display` interpolation (CSS Display 4 §2.9 "Animating and Interpolating display"):
 * Encoded as `0` = `none`, non-zero = non-none display code/keyword ID.
 * Between `none` (0) and a non-`none` value, `p` values strictly between 0 and 1
 * map to the non-`none` value; outside (0,1) map to the closer endpoint:
 *   - none(0) -> block(N): none at p <= 0, block for 0 < p <= 1 (immediately rendered on entry).
 *   - block(N) -> none(0): block for 0 <= p < 1 (stays rendered for exit fade-out),
 *     flips to none at p >= 1 (end of transition).
 * Between two non-`none` values (neither is `none`), ordinary discrete p >= 0.5 flip.
 */
export function mixDisplay(fromVal, toVal, p) {
  if (Number.isNaN(p)) throw new TypeError(`display progress must not be NaN (got ${String(p)})`);
  const fromNone = fromVal === 0;
  const toNone = toVal === 0;
  if (fromNone !== toNone) {
    if (p <= 0) return fromVal;
    if (p >= 1) return toVal;
    return fromNone ? toVal : fromVal;
  }
  return p < 0.5 ? fromVal : toVal;
}

/**
 * CSS <integer> interpolation (CSS Values 4 §5.2.1):
 * round((1 - p) * VA + p * VB), with CSS rounding rule "ties round toward +infinity"
 * (e.g. -1.5 -> -1, 1.5 -> 2). JS Math.round implements half toward +infinity.
 * Note: discrete CSS integer ENUM keywords (not numeric <integer> properties) use
 * mixDiscrete (p >= 0.5 flip) instead — pass mode='discrete'/'enum' to interpolateValueByKind.
 */
export function mixCssInteger(fromVal, toVal, p) {
  if (Number.isNaN(p)) throw new TypeError(`integer progress must not be NaN (got ${String(p)})`);
  return Math.round((1 - p) * fromVal + p * toVal);
}

/** Dispatch numeric interpolation by property/kind name. `p` must be eased progress. */
export function interpolateByKind(fromVal, toVal, p, kind = INTERP_LINEAR) {
  switch (kind) {
    case INTERP_LINEAR:
    case 'number':
    case 'float':
      if (Number.isNaN(p)) throw new TypeError(`linear progress must not be NaN (got ${String(p)})`);
      return fromVal + (toVal - fromVal) * p;
    case INTERP_DISCRETE:
    case INTERP_ENUM:
      return mixDiscrete(fromVal, toVal, p);
    case INTERP_VISIBILITY:
      return mixVisibility(fromVal, toVal, p);
    case INTERP_DISPLAY:
      return mixDisplay(fromVal, toVal, p);
    case INTERP_INTEGER:
    case 'css-integer':
      return mixCssInteger(fromVal, toVal, p);
    default:
      throw new RangeError(`Unknown interpolation kind: ${String(kind)}`);
  }
}

export const interpolateDiscrete = interpolateByKind;

/**
 * Kind inference from CSS property name (used when timingSpec does not state kind).
 */
export function inferInterpolationKind(property, fallback = INTERP_LINEAR) {
  if (!property || typeof property !== 'string') return fallback;
  const name = property.trim().toLowerCase();
  if (name === 'visibility') return INTERP_VISIBILITY;
  if (name === 'display') return INTERP_DISPLAY;
  if (name === 'z-index' || name === 'zindex' || name === 'order' || name === 'line-count') return INTERP_INTEGER;
  return fallback;
}

function isTypedArrayView(v) {
  return ArrayBuffer.isView(v) && !(v instanceof DataView);
}

function assertF32View(view) {
  if (!isTypedArrayView(view) || !(view instanceof Float32Array)) {
    throw new TypeError('targetF32View must be a Float32Array');
  }
}

function assertByteOffset(offset, byteLength) {
  if (!Number.isInteger(offset) || offset < 0 || (offset % 4) !== 0) {
    throw new RangeError(`Field byte offset must be a non-negative multiple of 4, got ${offset}`);
  }
  if (offset + 4 > byteLength) {
    throw new RangeError(`Field byte range [${offset}, ${offset + 4}) exceeds view byteLength ${byteLength}`);
  }
}

function readTimingField(spec, names, fallback) {
  for (let i = 0; i < names.length; i += 1) {
    const v = spec[names[i]];
    if (v !== undefined && v !== null) return v;
  }
  return fallback;
}

/**
 * Parse `timingSpec` accepted by startProperty/start into canonical fields.
 * Accepted forms:
 *  - number: duration in ms
 *  - string: easing spec ('ease-in-out', 'cubic-bezier(...)') OR shorthand fragment
 *    containing a time token ('200ms ease-in-out 50ms')
 *  - object / parsed transition item: { duration (ms or '200ms'), delay, easing |
 *    timingFunction | timing | timingSpec, kind | interpolation | property,
 *    transitionBehavior | behavior, allowDiscrete, premul }
 */
export function normalizeTimingSpec(timingSpec, defaults = null) {
  const defDuration = defaults && defaults.duration !== undefined ? defaults.duration : 0;
  const defDelay = defaults && defaults.delay !== undefined ? defaults.delay : 0;
  const defEasing = defaults && defaults.easing !== undefined ? defaults.easing : 'ease';
  let duration = defDuration;
  let delay = defDelay;
  let easingInput = defEasing;
  let kind = defaults && defaults.kind ? defaults.kind : null;
  let premul = defaults && defaults.premul !== undefined ? Boolean(defaults.premul) : true;
  let allowDiscrete = defaults && defaults.allowDiscrete !== undefined ? Boolean(defaults.allowDiscrete) : false;

  if (typeof timingSpec === 'number') {
    if (!Number.isFinite(timingSpec)) throw new RangeError(`duration must be finite, got ${timingSpec}`);
    duration = timingSpec;
  } else if (typeof timingSpec === 'string') {
    const trimmed = timingSpec.replace(/\r\n?/g, '\n').trim();
    if (trimmed === '') {
      easingInput = defEasing;
    } else if (isEasingToken(trimmed)) {
      easingInput = trimmed;
    } else {
      // Shorthand fragment such as 'opacity 200ms cubic-bezier(0.1, 0.2, 0.3, 0.4) -50ms' or '200ms ease-in'.
      const tokens = splitTopLevelWhitespace(trimmed);
      let foundTime = 0;
      let foundTiming = null;
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        const lower = tok.toLowerCase();
        const ms = parseTimeMsSafe(tok);
        if (ms !== null) {
          if (foundTime === 0) duration = ms;
          else if (foundTime === 1) delay = ms;
          foundTime += 1;
          continue;
        }
        if (lower === 'allow-discrete' || lower === 'normal') {
          allowDiscrete = lower === 'allow-discrete';
          continue;
        }
        if (foundTiming === null && isEasingToken(tok)) {
          foundTiming = tok;
          continue;
        }
        if (lower === 'all' || lower === 'none') continue;
        if (!kind) kind = inferInterpolationKind(tok, null);
      }
      if (foundTiming !== null) easingInput = foundTiming;
    }
  } else if (timingSpec && typeof timingSpec === 'object') {
    const d = readTimingField(timingSpec, ['durationMs', 'duration'], defDuration);
    const dl = readTimingField(timingSpec, ['delayMs', 'delay'], defDelay);
    duration = parseTimeMs(d, 'duration');
    delay = parseTimeMs(dl, 'delay');
    easingInput = readTimingField(timingSpec, ['easingFn', 'easing', 'timingFunction', 'timing', 'timingSpec'], defEasing);
    const prop = readTimingField(timingSpec, ['property'], null);
    const explicitKind = readTimingField(timingSpec, ['kind', 'interpolation', 'interpolate'], null);
    kind = explicitKind || (prop ? inferInterpolationKind(prop, null) : kind);
    if (timingSpec.premul !== undefined) premul = Boolean(timingSpec.premul);
    if (timingSpec.premultiplied !== undefined) premul = Boolean(timingSpec.premultiplied);
    const behavior = readTimingField(timingSpec, ['transitionBehavior', 'behavior'], null);
    allowDiscrete = behavior === 'allow-discrete'
      || timingSpec.allowDiscrete === true
      || allowDiscrete;
  } else if (timingSpec !== undefined && timingSpec !== null) {
    throw new TypeError(`Invalid timingSpec: ${String(timingSpec)}`);
  }

  duration = parseTimeMs(duration, 'duration');
  delay = parseTimeMs(delay, 'delay');
  if (duration < 0) {
    // CSS transition-duration negative is invalid; timeline parsing rejects it, direct API clamps to 0 or throws?
    // Spec §2.2: negative duration renders declaration invalid -> throw RangeError for explicit API misuse.
    throw new RangeError(`transition duration must be >= 0, got ${duration}`);
  }
  const easingFn = easingInput && typeof easingInput === 'function'
    ? easingInput
    : parseEasing(easingInput === undefined || easingInput === '' ? 'ease' : easingInput);
  return {
    duration,
    delay,
    easingFn,
    kind: kind || INTERP_LINEAR,
    premul,
    allowDiscrete,
  };
}

function parseTimeMsSafe(tok) {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(ms|s)$/i.exec(String(tok).trim());
  if (!m) return null;
  return Number(m[1]) * (m[2].toLowerCase() === 's' ? 1000 : 1);
}

export function parseTimeMs(value, label = 'time') {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(`${label} must be a finite number, got ${value}`);
    return value;
  }
  if (typeof value === 'string') {
    const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(ms|s)?\s*$/i.exec(value);
    if (m) {
      const n = Number(m[1]);
      const unit = (m[2] || 'ms').toLowerCase();
      const ms = unit === 's' ? n * 1000 : n;
      if (!Number.isFinite(ms)) throw new RangeError(`${label} must be a finite number, got ${value}`);
      return ms;
    }
  }
  throw new TypeError(`Invalid CSS ${label}: ${String(value)}`);
}

function linearIdentity(t) {
  return t;
}

function computeLinearOrDiscrete(track, p, _localMs) {
  switch (track.kind) {
    case INTERP_LINEAR:
    case 'number':
    case 'float':
      if (Number.isNaN(p)) throw new TypeError(`linear progress must not be NaN (got ${String(p)})`);
      return track.fromVal + (track.toVal - track.fromVal) * p;
    case INTERP_VISIBILITY:
      return mixVisibility(track.fromVal, track.toVal, p);
    case INTERP_DISPLAY:
      return mixDisplay(track.fromVal, track.toVal, p);
    case INTERP_INTEGER:
    case 'css-integer':
      return mixCssInteger(track.fromVal, track.toVal, p);
    case INTERP_DISCRETE:
    case INTERP_ENUM:
    default:
      return mixDiscrete(track.fromVal, track.toVal, p);
  }
}

/**
 * Scalar f32 transition track: occupies 4 bytes [byteOffset, byteOffset + 4) in `view`.
 * Timeline (CSS Transitions 1 §4):
 *   local = nowMs - (startTime + delay)
 *   - duration <= 0: fromVal while local < 0 (positive delay respected), toVal once local >= 0.
 *   - local < 0 (strictly before start time, i.e. during positive delay): hold `fromVal`;
 *     at local == 0 the active phase begins, so jump-start/bump easings already read
 *     as their jumped easing(0) value (CSS Easing 1 §2.3.1).
 *     With negative delay, local = -delay > 0 at nowMs = startTime -> pre-advanced immediately.
 *   - local >= duration: exact `toVal` (no easing overshoot residue at completion).
 *   - else: ease(local / duration) -> property interpolation rule for `kind`.
 */
export class TransitionTrack {
  constructor() {
    this.active = false;
    this.isColor = false;
    this.view = null;
    this.byteOffset = 0;
    this.byteLength = 4;
    this.laneCount = 1;
    this.floatIndex = 0;
    this.fromVal = 0;
    this.toVal = 0;
    this.currentVal = 0;
    this.reportedValue = 0;
    this.startTime = 0;
    this.delay = 0;
    this.duration = 0;
    this.endTime = 0;
    this.easingFn = linearIdentity;
    this.kind = INTERP_LINEAR;
    this.premul = true;
    this.finished = false;
    this.dirtyRange = [0, 0];
  }

  valueAt(nowMs) {
    if (!Number.isFinite(nowMs)) throw new RangeError(`nowMs must be finite, got ${nowMs}`);
    const local = nowMs - (this.startTime + this.delay);
    if (this.duration <= 0) return local < 0 ? this.fromVal : this.toVal;
    if (local < 0) return this.fromVal;
    if (local >= this.duration) return this.toVal;
    const p = this.easingFn(local / this.duration);
    switch (this.kind) {
      case INTERP_LINEAR:
      case 'number':
      case 'float':
        if (Number.isNaN(p)) throw new TypeError(`linear progress must not be NaN (got ${String(p)})`);
        return this.fromVal + (this.toVal - this.fromVal) * p;
      case INTERP_VISIBILITY:
        return mixVisibility(this.fromVal, this.toVal, p);
      case INTERP_DISPLAY:
        return mixDisplay(this.fromVal, this.toVal, p);
      case INTERP_INTEGER:
      case 'css-integer':
        return mixCssInteger(this.fromVal, this.toVal, p);
      case INTERP_DISCRETE:
      case INTERP_ENUM:
      default:
        return mixDiscrete(this.fromVal, this.toVal, p);
    }
  }

  /**
   * Advance to `nowMs`; writes `view` and returns true when the value differs from
   * `reportedValue` (the value last reported through a dirty range). Tracking
   * `reportedValue` separately from `view` ensures that writes performed during
   * `configure` / interruption never mask a dirty report on the next `step`/`tick`.
   */
  advance(nowMs) {
    if (!Number.isFinite(nowMs)) throw new RangeError(`nowMs must be finite, got ${nowMs}`);
    // Single-local fast path: compute `local` once, use eager endpoints
    // outside the active window, and the inlined linear evaluator inside.
    const local = nowMs - (this.startTime + this.delay);
    let value;
    if (this.duration <= 0) {
      value = local < 0 ? this.fromVal : this.toVal;
    } else if (local < 0) {
      value = this.fromVal;
    } else if (local >= this.duration) {
      value = this.toVal;
    } else {
      // Direct evaluation for every kind (same switch as valueAt): the value
      // is fully computed before any field/view write below, so a NaN easing
      // result still rejects before touching the view.
      const p = this.easingFn(local / this.duration);
      switch (this.kind) {
        case INTERP_LINEAR:
        case 'number':
        case 'float':
          if (Number.isNaN(p)) throw new TypeError(`linear progress must not be NaN (got ${String(p)})`);
          value = this.fromVal + (this.toVal - this.fromVal) * p;
          break;
        case INTERP_VISIBILITY:
          value = mixVisibility(this.fromVal, this.toVal, p);
          break;
        case INTERP_DISPLAY:
          value = mixDisplay(this.fromVal, this.toVal, p);
          break;
        case INTERP_INTEGER:
        case 'css-integer':
          value = mixCssInteger(this.fromVal, this.toVal, p);
          break;
        case INTERP_DISCRETE:
        case INTERP_ENUM:
        default:
          value = mixDiscrete(this.fromVal, this.toVal, p);
          break;
      }
    }
    this.currentVal = value;
    this.finished = local >= this.duration;
    this.view[this.floatIndex] = value;
    const changed = !(this.reportedValue === value || (this.reportedValue === 0 && value === 0));
    this.reportedValue = value;
    this.dirtyRange[0] = this.byteOffset;
    this.dirtyRange[1] = this.byteOffset + 4;
    return changed;
  }

  /** Read current interpolated value at `nowMs` into `out` starting at `outIndex` (for overlapping retargets). */
  sampleInto(out, outIndex, nowMs) {
    out[outIndex] = this.valueAt(nowMs);
  }

  /**
   * Configure (or retarget) this track. Writes the initial value into `view` for
   * synchronous readers, but NEVER touches `reportedValue`: that field holds the
   * value last reported via a dirty range from `step()`/`tick()`, so the next
   * `step(nowMs)` / `tick(nowMs)` still detects the delta from the GPU mirror.
   */
  configure(view, byteOffset, fromVal, toVal, timing, nowMs) {
    if (typeof fromVal !== 'number' || !Number.isFinite(fromVal)) {
      throw new TypeError(`transition fromVal must be a finite number, got ${fromVal}`);
    }
    if (typeof toVal !== 'number' || !Number.isFinite(toVal)) {
      throw new TypeError(`transition toVal must be a finite number, got ${toVal}`);
    }
    if (!Number.isFinite(nowMs)) throw new RangeError(`nowMs must be finite, got ${nowMs}`);
    if (!Number.isFinite(timing.duration) || !Number.isFinite(timing.delay)) {
      throw new RangeError(`transition duration/delay must be finite, got duration=${timing.duration} delay=${timing.delay}`);
    }
    this.view = view;
    this.byteOffset = byteOffset;
    this.byteLength = 4;
    this.laneCount = 1;
    this.floatIndex = byteOffset >>> 2;
    this.fromVal = fromVal;
    this.toVal = toVal;
    this.duration = timing.duration;
    this.delay = timing.delay;
    this.startTime = nowMs;
    this.endTime = nowMs + timing.delay + timing.duration;
    this.easingFn = timing.easingFn || linearIdentity;
    this.kind = timing.kind || INTERP_LINEAR;
    this.premul = timing.premul !== false;
    this.dirtyRange[0] = byteOffset;
    this.dirtyRange[1] = byteOffset + 4;
    const initial = this.valueAt(nowMs);
    this.currentVal = initial;
    view[this.floatIndex] = initial;
    this.finished = nowMs - (nowMs + this.delay) >= this.duration;
    this.active = !this.finished;
    return this;
  }
}

/**
 * RGBA color transition track: occupies 4 consecutive f32 lanes (16 bytes)
 * [byteOffset, byteOffset + 16). Writes straight sRGB RGBA into `view`.
 * `premul = true` mixes in premultiplied-alpha space and un-premultiplies
 * (prevents dark/hue fringes when transitioning from/to transparent colors);
 * `premul = false` mixes RGBA channels directly (linear sRGB numeric interpolation).
 * Interruption samples the current straight RGBA at `nowMs` so there is no hue jump.
 */
export class ColorTransitionTrack {
  constructor() {
    this.active = false;
    this.isColor = true;
    this.view = null;
    this.byteOffset = 0;
    this.byteLength = 16;
    this.laneCount = 4;
    this.floatIndex = 0;
    this.from = new Float32Array(4);
    this.to = new Float32Array(4);
    this.current = new Float32Array(4);
    this.reported = new Float32Array(4);
    this.scratch = new Float32Array(4);
    this.startTime = 0;
    this.delay = 0;
    this.duration = 0;
    this.endTime = 0;
    this.easingFn = linearIdentity;
    this.premul = true;
    this.finished = false;
    this.dirtyRange = [0, 0];
  }

  sampleAt(nowMs, out4) {
    if (!Number.isFinite(nowMs)) throw new RangeError(`nowMs must be finite, got ${nowMs}`);
    return this.sampleAtLocal(nowMs - (this.startTime + this.delay), out4);
  }

  // Local-time core shared by sampleAt/advance: writes into out4 and returns
  // it. `local` must already be the validated finite `nowMs - (start+delay)`.
  sampleAtLocal(local, out4) {
    if (this.duration <= 0) {
      return mixRgba(this.from, this.to, local < 0 ? 0 : 1, out4, this.premul);
    }
    if (local < 0) {
      out4[0] = this.from[0];
      out4[1] = this.from[1];
      out4[2] = this.from[2];
      out4[3] = this.from[3];
      return out4;
    }
    if (local >= this.duration) {
      out4[0] = this.to[0];
      out4[1] = this.to[1];
      out4[2] = this.to[2];
      out4[3] = this.to[3];
      return out4;
    }
    const t = this.easingFn(local / this.duration);
    return mixRgba(this.from, this.to, t, out4, this.premul);
  }

  sampleInto(out, outIndex, nowMs) {
    this.sampleAt(nowMs, this.scratch);
    out[outIndex] = this.scratch[0];
    out[outIndex + 1] = this.scratch[1];
    out[outIndex + 2] = this.scratch[2];
    out[outIndex + 3] = this.scratch[3];
  }

  advance(nowMs) {
    if (!Number.isFinite(nowMs)) throw new RangeError(`nowMs must be finite, got ${nowMs}`);
    const local = nowMs - (this.startTime + this.delay);
    this.sampleAtLocal(local, this.current);
    this.finished = local >= this.duration;
    const idx = this.floatIndex;
    const v = this.view;
    const c0 = this.current[0];
    const c1 = this.current[1];
    const c2 = this.current[2];
    const c3 = this.current[3];
    v[idx] = c0;
    v[idx + 1] = c1;
    v[idx + 2] = c2;
    v[idx + 3] = c3;
    const r = this.reported;
    const changed = !(sameFloat(r[0], c0) && sameFloat(r[1], c1) && sameFloat(r[2], c2) && sameFloat(r[3], c3));
    r[0] = c0;
    r[1] = c1;
    r[2] = c2;
    r[3] = c3;
    this.dirtyRange[0] = this.byteOffset;
    this.dirtyRange[1] = this.byteOffset + 16;
    return changed;
  }

  configure(view, byteOffset, from4, to4, timing, nowMs) {
    if (!Number.isFinite(nowMs)) throw new RangeError(`nowMs must be finite, got ${nowMs}`);
    if (!Number.isFinite(timing.duration) || !Number.isFinite(timing.delay)) {
      throw new RangeError(`transition duration/delay must be finite, got duration=${timing.duration} delay=${timing.delay}`);
    }
    // Validate all eight channels before mutating any track state, so a rejected
    // retarget leaves the previous transition (and the target view) untouched.
    for (let i = 0; i < 4; i += 1) {
      const a = from4 ? from4[i] : undefined;
      const b = to4 ? to4[i] : undefined;
      if (typeof a !== 'number' || !Number.isFinite(a) || typeof b !== 'number' || !Number.isFinite(b)) {
        throw new TypeError('Color endpoints must be finite numbers');
      }
    }
    for (let i = 0; i < 4; i += 1) {
      this.from[i] = from4[i];
      this.to[i] = to4[i];
    }
    this.view = view;
    this.byteOffset = byteOffset;
    this.byteLength = 16;
    this.laneCount = 4;
    this.floatIndex = byteOffset >>> 2;
    this.duration = timing.duration;
    this.delay = timing.delay;
    this.startTime = nowMs;
    this.endTime = nowMs + timing.delay + timing.duration;
    this.easingFn = timing.easingFn || linearIdentity;
    this.premul = timing.premul !== false;
    this.dirtyRange[0] = byteOffset;
    this.dirtyRange[1] = byteOffset + 16;
    this.sampleAt(nowMs, this.current);
    const idx = this.floatIndex;
    view[idx] = this.current[0];
    view[idx + 1] = this.current[1];
    view[idx + 2] = this.current[2];
    view[idx + 3] = this.current[3];
    this.finished = nowMs - (nowMs + this.delay) >= this.duration;
    this.active = !this.finished;
    return this;
  }
}

function sameFloat(a, b) {
  return a === b || (a === 0 && b === 0);
}

/**
 * DirtySpanCollector: preallocated accumulator of (view, byteStart, byteEnd) dirty spans.
 * - Overlapping/adjacent spans on the same view merge automatically (100 duration:0 writes
 *   to one field collapse to a single [offset, offset+4) span).
 * - Stores primitive byte offsets + view references, NEVER track object references, so
 *   retiring/reusing a TransitionTrack back into a pool cannot corrupt queued dirty spans.
 * - Sorts and merges by (view, start, end) on emit using preallocated index/rank arrays.
 */
export class DirtySpanCollector {
  constructor(initialCapacity = 32) {
    const cap = Math.max(16, initialCapacity | 0);
    this._views = new Array(cap).fill(null);
    this._starts = new Array(cap).fill(0);
    this._ends = new Array(cap).fill(0);
    this._ranks = new Int32Array(cap);
    this._order = new Int32Array(cap);
    this._count = 0;
  }

  get count() {
    return this._count;
  }

  reset() {
    for (let i = 0; i < this._count; i += 1) this._views[i] = null;
    this._count = 0;
  }

  _grow() {
    const nextCap = this._views.length * 2;
    const nv = new Array(nextCap).fill(null);
    const ns = new Array(nextCap).fill(0);
    const ne = new Array(nextCap).fill(0);
    for (let i = 0; i < this._count; i += 1) {
      nv[i] = this._views[i];
      ns[i] = this._starts[i];
      ne[i] = this._ends[i];
    }
    this._views = nv;
    this._starts = ns;
    this._ends = ne;
    this._ranks = new Int32Array(nextCap);
    this._order = new Int32Array(nextCap);
  }

  /** Reserve capacity so subsequent adds do not allocate up to `needed` spans. */
  ensureCapacity(needed) {
    while (needed > this._views.length) this._grow();
  }

  add(view, start, end) {
    if (end <= start) return;
    // Fast-path tail merge when appending sequential/overlapping spans on the same view.
    if (this._count > 0) {
      const last = this._count - 1;
      if (this._views[last] === view) {
        const ls = this._starts[last];
        const le = this._ends[last];
        if (start <= le && end >= ls) {
          if (end > le) this._ends[last] = end;
          if (start < ls) this._starts[last] = start;
          return;
        }
      }
    }
    if (this._count >= this._views.length) this._grow();
    const i = this._count;
    this._views[i] = view;
    this._starts[i] = start;
    this._ends[i] = end;
    this._count = i + 1;
  }

  /**
   * Sort and merge accumulated spans by (view, start, end) into preallocated tuplePool
   * slots; returns the number of merged ranges and populates `outViews[0..mergedCount-1]`.
   * Tuples in `tuplePool[0..mergedCount-1]` are updated in place (reused, not allocated).
   */
  mergeInto(tuplePool, outViews) {
    const n = this._count;
    if (n === 0) {
      this._mergedCount = 0;
      return 0;
    }
    // Compact view-group rank assignment (ranks travel with spans during insertion sort).
    // Hash-join: first-seen order is preserved (groupCount increments in scan
    // order), so ranks — and therefore the merged order — match the former
    // O(n^2) nested-scan exactly. Single-view fast path skips the Map entirely.
    const views = this._views;
    const ranks = this._ranks;
    let singleView = true;
    const firstView = views[0];
    for (let i = 1; i < n; i += 1) {
      if (views[i] !== firstView) { singleView = false; break; }
    }
    if (singleView) {
      ranks.fill(0, 0, n);
    } else {
      const rankOfView = this._viewRankMap || (this._viewRankMap = new Map());
      rankOfView.clear();
      let groupCount = 0;
      for (let i = 0; i < n; i += 1) {
        const v = views[i];
        let found = rankOfView.get(v);
        if (found === undefined) {
          found = groupCount++;
          rankOfView.set(v, found);
        }
        ranks[i] = found;
      }
    }
    // Insertion sort indices by (rank, start, end) — stable, zero allocation.
    const order = this._order;
    const starts = this._starts;
    const ends = this._ends;
    for (let i = 0; i < n; i += 1) order[i] = i;
    for (let i = 1; i < n; i += 1) {
      const key = order[i];
      const kr = ranks[key];
      const ks = starts[key];
      const ke = ends[key];
      let j = i - 1;
      while (j >= 0) {
        const pj = order[j];
        const pr = ranks[pj];
        if (pr < kr || (pr === kr && (starts[pj] < ks || (starts[pj] === ks && ends[pj] <= ke)))) break;
        order[j + 1] = pj;
        j -= 1;
      }
      order[j + 1] = key;
    }

    let outCount = 0;
    let open = false;
    let curView = null;
    let curStart = 0;
    let curEnd = 0;
    for (let k = 0; k < n; k += 1) {
      const idx = order[k];
      const v = views[idx];
      const s = starts[idx];
      const e = ends[idx];
      if (!open) {
        curView = v;
        curStart = s;
        curEnd = e;
        open = true;
        continue;
      }
      if (v === curView && s <= curEnd) {
        if (e > curEnd) curEnd = e;
      } else {
        const t = tuplePool[outCount];
        t[0] = curStart;
        t[1] = curEnd;
        outViews[outCount] = curView;
        outCount += 1;
        curView = v;
        curStart = s;
        curEnd = e;
      }
    }
    if (open) {
      const t = tuplePool[outCount];
      t[0] = curStart;
      t[1] = curEnd;
      outViews[outCount] = curView;
      outCount += 1;
    }
    return outCount;
  }
}
function validateTarget(view, byteOffset, spanBytes = 4) {
  assertF32View(view);
  assertByteOffset(byteOffset, view.byteLength);
  if (!Number.isInteger(spanBytes) || spanBytes <= 0 || (spanBytes % 4) !== 0 || byteOffset + spanBytes > view.byteLength) {
    throw new RangeError(`Invalid target span [${byteOffset}, ${byteOffset + spanBytes}) for view byteLength ${view.byteLength}`);
  }
}

function isRgbaValue(v) {
  return v !== null && typeof v === 'object' && typeof v.length === 'number' && v.length >= 4;
}

/**
 * TransitionManager: manages active f32 field / RGBA color transitions keyed by
 * (targetF32View object identity, byteOffsetInF32).
 *
 *   startProperty(targetF32View, byteOffsetInF32, fromVal, toVal, timingSpec, nowMs, opts?)
 *   tick(nowMs, dirtySink?) -> Int32Array (SAME preallocated reference every call)
 *
 * `tick` returns `dirtyBuffer` (`Int32Array`) laid out as [start0, end0, start1, end1, ...].
 * Only the first `dirtyCount * 2` elements are meaningful; byte offsets are local to
 * each targetF32View (matching `byteOffsetInF32`) and half-open `[start, end)`.
 * Zero-allocation consumption options:
 *   - `const buf = mgr.tick(now)` + `mgr.dirtyCount` loop (zero allocations)
 *   - `mgr.dirtyList` (`length === mgr.dirtyCount`, each entry is a track-reused `[s,e]` array)
 *   - pass `dirtySink` to `tick(nowMs, dirtySink)`: a function `(start, end, track)`,
 *     a `DirtyTracker` (`addFieldRange(start, end)` — note DirtyTracker itself pushes
 *     new tuples, so for strict 0-allocation tests use the function/buffer modes), or an
 *     array receiving track-reused `[start, end]` tuples.
 */
export class TransitionManager {
  constructor(options = {}) {
    const capacity = Number.isInteger(options.capacity) && options.capacity > 0 ? options.capacity : 64;
    this._dirtyCapacity = Math.max(capacity, 16);
    this.dirtyBuffer = new Int32Array(this._dirtyCapacity * 2);
    this.dirtyList = new Array(this._dirtyCapacity).fill(null);
    this.dirtyViews = new Array(this._dirtyCapacity).fill(null);
    this._tuplePool = new Array(this._dirtyCapacity);
    for (let i = 0; i < this._dirtyCapacity; i += 1) this._tuplePool[i] = [0, 0];
    this._active = new Array(this._dirtyCapacity).fill(null);
    this._freeScalar = [];
    this._freeColor = [];
    this._byView = new Map();
    this._scratchStart = new Float32Array(16);
    this._activeCount = 0;
    this.dirtyCount = 0;
    this.lastNowMs = null;
    this.clock = typeof options.clock === 'function' ? options.clock : null;
    this._pendingSpans = new DirtySpanCollector(this._dirtyCapacity);
    this._collectSpans = new DirtySpanCollector(this._dirtyCapacity);
    this._retireScratch = [];
    this._scratchColor = new Float32Array(4);
  }

  get activeCount() {
    return this._activeCount;
  }

  _ensureDirtyCapacity(needed) {
    if (needed <= this._dirtyCapacity) return;
    let nextCap = this._dirtyCapacity * 2;
    while (nextCap < needed) nextCap *= 2;
    const nextBuf = new Int32Array(nextCap * 2);
    nextBuf.set(this.dirtyBuffer);
    this.dirtyBuffer = nextBuf;
    const nextList = new Array(nextCap).fill(null);
    for (let i = 0; i < this._dirtyCapacity; i += 1) nextList[i] = this.dirtyList[i];
    this.dirtyList = nextList;
    const nextViews = new Array(nextCap).fill(null);
    this.dirtyViews = nextViews;
    const nextPool = new Array(nextCap);
    for (let i = 0; i < nextCap; i += 1) nextPool[i] = i < this._dirtyCapacity ? this._tuplePool[i] : [0, 0];
    this._tuplePool = nextPool;
    this._dirtyCapacity = nextCap;
  }

  _ensureCapacity(neededActive) {
    if (neededActive > this._active.length) {
      const nextCap = Math.max(neededActive, this._active.length * 2, 16);
      const nextActive = new Array(nextCap).fill(null);
      for (let i = 0; i < this._activeCount; i += 1) nextActive[i] = this._active[i];
      this._active = nextActive;
    }
    // Ensure dirty output buffers can hold all active tracks plus all pending immediate-write spans.
    this._ensureDirtyCapacity(this._activeCount + this._pendingSpans.count + Math.max(1, neededActive - this._activeCount));
  }

  _lookupTrack(view, byteOffset) {
    const inner = this._byView.get(view);
    return inner ? (inner.get(byteOffset) || null) : null;
  }

  _indexTrack(track) {
    let inner = this._byView.get(track.view);
    if (!inner) {
      inner = new Map();
      this._byView.set(track.view, inner);
    }
    inner.set(track.byteOffset, track);
  }

  _unindexTrack(track) {
    const inner = this._byView.get(track.view);
    if (inner && inner.get(track.byteOffset) === track) {
      inner.delete(track.byteOffset);
      if (inner.size === 0) this._byView.delete(track.view);
    }
  }

  getTrack(targetF32View, byteOffsetInF32) {
    return this._lookupTrack(targetF32View, byteOffsetInF32);
  }

  /** Current interpolated value for a scalar f32 lane at `nowMs`. */
  currentValue(targetF32View, byteOffsetInF32, nowMs) {
    validateTarget(targetF32View, byteOffsetInF32, 4);
    const time = nowMs !== undefined ? nowMs : this._resolveNow(undefined);
    const track = this._lookupTrack(targetF32View, byteOffsetInF32);
    if (track && track.active && !track.isColor) return track.valueAt(time);
    return targetF32View[byteOffsetInF32 >>> 2];
  }

  /** Sample current interpolated RGBA of a color track into out4. */
  sampleColor(targetF32View, byteOffsetInF32, nowMs, out4) {
    const track = this._lookupTrack(targetF32View, byteOffsetInF32);
    const time = nowMs !== undefined ? nowMs : this._resolveNow(undefined);
    if (track && track.active && track.isColor) {
      track.sampleAt(time, out4);
      return out4;
    }
    const idx = byteOffsetInF32 >>> 2;
    out4[0] = targetF32View[idx];
    out4[1] = targetF32View[idx + 1];
    out4[2] = targetF32View[idx + 2];
    out4[3] = targetF32View[idx + 3];
    return out4;
  }

  _resolveNow(nowMs) {
    if (nowMs !== undefined && nowMs !== null) {
      if (!Number.isFinite(nowMs)) throw new RangeError(`nowMs must be finite, got ${nowMs}`);
      this.lastNowMs = nowMs;
      return nowMs;
    }
    if (this.clock) {
      const t = this.clock();
      if (!Number.isFinite(t)) throw new RangeError(`clock() must return a finite number, got ${t}`);
      this.lastNowMs = t;
      return t;
    }
    return this.lastNowMs !== null ? this.lastNowMs : 0;
  }

  _defaultsFrom(options) {
    if (!options) return null;
    return {
      duration: options.duration,
      delay: options.delay,
      easing: options.easing || options.timingFunction,
      kind: options.kind || options.interpolation,
      premul: options.premul !== undefined ? options.premul : options.premultiplied,
      allowDiscrete: options.allowDiscrete,
    };
  }

  /**
   * Start or retarget a transition on `(targetF32View, byteOffsetInF32)`.
   * Overloads:
   *   startProperty(view, byteOffset, fromVal, toVal, timingSpec, nowMs, opts?)
   *   startProperty(view, byteOffset, toVal, timingSpec, nowMs, opts?)        (fromVal = current lane)
   * `fromVal`/`toVal` may each be a 4-channel array/TypedArray OR a CSS `<color>` string
   * (`'#f00'`, `'rgba(0,0,255,0.5)'`, `'hsl(120deg 100% 50%)'`, `'red'`, `'transparent'`,
   * `'currentColor'` with `opts.currentColor`) in RGBA color mode. CSS color strings are
   * parsed to straight `[r,g,b,a]` arrays on this cold configure path; the track tick
   * path stays numeric and zero-allocation.
   */
  startProperty(targetF32View, byteOffsetInF32, fromVal, toVal, timingSpec, nowMs, opts) {
    let spec = timingSpec;
    let targetVal = toVal;
    let startVal = fromVal;
    let timeArg = nowMs;
    let options = opts;

    // 5-arg overload: startProperty(view, offset, toVal, timingSpec, nowMs[, opts]).
    // Standard 6-arg signature is (view, offset, fromVal, toVal, timingSpec, nowMs).
    // A CSS <color> string is an endpoint value, never a timing specification.
    const toValIsSpec = (typeof toVal === 'string' && !isCssColorString(toVal))
      || typeof toVal === 'function'
      || (toVal !== null && typeof toVal === 'object' && !isRgbaValue(toVal));
    const nowMsIsOptsObj = nowMs !== null && typeof nowMs === 'object';
    if (toValIsSpec || nowMsIsOptsObj || (arguments.length === 5 && typeof timingSpec === 'number')) {
      if (nowMsIsOptsObj) {
        options = nowMs;
        timeArg = timingSpec;
      } else {
        options = opts;
        timeArg = typeof nowMs === 'number' ? nowMs : timingSpec;
      }
      spec = toVal;
      targetVal = fromVal;
      startVal = undefined;
    }

    const colorMode = isRgbaValue(targetVal) || isRgbaValue(startVal)
      || (typeof targetVal === 'string' && isCssColorString(targetVal))
      || (typeof startVal === 'string' && isCssColorString(startVal));
    validateTarget(targetF32View, byteOffsetInF32, colorMode ? 16 : 4);
    if (colorMode) {
      return this._startColor(targetF32View, byteOffsetInF32, startVal, targetVal, spec, timeArg, options);
    }
    return this._startScalar(targetF32View, byteOffsetInF32, startVal, targetVal, spec, timeArg, options);
  }

  _materializeCurrentRange(view, byteOffset, bytes, time) {
    const laneCount = bytes >>> 2;
    for (let l = 0; l < laneCount; l += 1) this._scratchStart[l] = view[(byteOffset >>> 2) + l];
    const inner = this._byView.get(view);
    if (inner) {
      const endByte = byteOffset + bytes;
      for (const tr of inner.values()) {
        if (!tr || !tr.active) continue;
        if (tr.byteOffset >= endByte || tr.byteOffset + tr.byteLength <= byteOffset) continue;
        if (tr.isColor) {
          tr.sampleAt(time, this._scratchColor);
          for (let k = 0; k < 4; k += 1) {
            const dstByte = tr.byteOffset + k * 4 - byteOffset;
            if (dstByte >= 0 && dstByte < bytes) this._scratchStart[dstByte >>> 2] = this._scratchColor[k];
          }
        } else {
          const dstByte = tr.byteOffset - byteOffset;
          if (dstByte >= 0 && dstByte < bytes) this._scratchStart[dstByte >>> 2] = tr.valueAt(time);
        }
      }
    }
    let touched = false;
    for (let l = 0; l < laneCount; l += 1) {
      const pos = (byteOffset >>> 2) + l;
      const next = this._scratchStart[l];
      if (!sameFloat(view[pos], next)) touched = true;
      view[pos] = next;
    }
    if (touched) {
      this._pendingSpans.add(view, byteOffset, byteOffset + bytes);
      this._ensureCapacity(this._activeCount);
    }
  }

  _retireRange(view, byteOffset, bytes) {
    const inner = this._byView.get(view);
    if (!inner || inner.size === 0) return;
    this._retireScratch.length = 0;
    for (const tr of inner.values()) {
      if (!tr || !tr.active) continue;
      if (tr.byteOffset < byteOffset + bytes && tr.byteOffset + tr.byteLength > byteOffset) {
        this._retireScratch.push(tr);
      }
    }
    for (let i = 0; i < this._retireScratch.length; i += 1) {
      this._retireActive(this._retireScratch[i]);
    }
    this._retireScratch.length = 0;
  }

  _startScalar(view, byteOffset, fromVal, toVal, timingSpec, nowMs, options) {
    if (typeof toVal !== 'number' || !Number.isFinite(toVal)) {
      throw new TypeError(`transition toVal must be a finite number, got ${toVal}`);
    }
    const time = this._resolveNow(nowMs);
    const timing = normalizeTimingSpec(timingSpec, this._defaultsFrom(options));
    const forceRestart = Boolean(options && (options.forceRestart === true || options.restart === true))
      || Boolean(timingSpec && typeof timingSpec === 'object' && timingSpec.restart === true);
    const forceUseFromVal = Boolean(options && (options.useFromVal === true || options.fromCurrent === false));
    const restartIfSame = Boolean(options && options.restartIfSame === true);

    const existing = this._lookupTrack(view, byteOffset);
    if (existing && existing.active && !existing.isColor && !forceRestart && !restartIfSame && existing.toVal === toVal) {
      // CSS Transitions 1 §3: writing the same end value does not restart a running transition.
      return existing;
    }

    const hadActive = existing !== null && existing.active && !existing.isColor;
    // Validate the effective fromVal before retiring the running transition, so a
    // rejected (re)start cannot kill it or leak a pooled track. On the interrupt
    // path the fromVal argument is ignored by design (resume from current
    // interpolation), so it is only validated on fresh starts — and when forced
    // via useFromVal, where it becomes the effective start even mid-flight.
    if ((forceUseFromVal || !hadActive) && fromVal !== undefined && fromVal !== null
      && (typeof fromVal !== 'number' || !Number.isFinite(fromVal))) {
      throw new TypeError(`transition fromVal must be a finite number, got ${fromVal}`);
    }

    this._materializeCurrentRange(view, byteOffset, 4, time);
    const currentAtTime = view[byteOffset >>> 2];
    this._retireRange(view, byteOffset, 4);

    let startFrom;
    if (forceUseFromVal) {
      startFrom = fromVal === undefined || fromVal === null ? currentAtTime : fromVal;
    } else if (hadActive) {
      // Interrupted transition always continues from current interpolated value.
      startFrom = currentAtTime;
    } else {
      startFrom = fromVal === undefined || fromVal === null ? currentAtTime : fromVal;
    }

    const track = this._acquireScalarTrack();
    track.reportedValue = view[byteOffset >>> 2];
    try {
      track.configure(view, byteOffset, startFrom, toVal, timing, time);
    } catch (err) {
      this._releaseToPool(track);
      throw err;
    }
    return this._commitNewTrack(track);
  }

  _startColor(view, byteOffset, fromVal, toVal, timingSpec, nowMs, options) {
    const currentColorCtx = options && options.currentColor !== undefined ? options.currentColor : undefined;
    if (typeof toVal === 'string') {
      toVal = parseCssColor(toVal, currentColorCtx);
    }
    if (!isRgbaValue(toVal)) {
      throw new TypeError('RGBA color transition requires toVal to be a 4-channel array/TypedArray or CSS color string');
    }
    const time = this._resolveNow(nowMs);
    const timing = normalizeTimingSpec(timingSpec, this._defaultsFrom(options));
    if (options && options.premultiplied !== undefined) timing.premul = Boolean(options.premultiplied);
    if (options && options.premul !== undefined) timing.premul = Boolean(options.premul);
    const forceRestart = Boolean(options && (options.forceRestart === true || options.restart === true));
    const restartIfSame = Boolean(options && options.restartIfSame === true);
    const forceUseFromVal = Boolean(options && (options.useFromVal === true || options.fromCurrent === false));

    const existing = this._lookupTrack(view, byteOffset);
    if ((forceUseFromVal || (!existing || !existing.active)) && typeof fromVal === 'string') {
      fromVal = parseCssColor(fromVal, currentColorCtx);
    }
    if (existing && existing.active && existing.isColor && !forceRestart && !restartIfSame) {
      let same = true;
      for (let i = 0; i < 4; i += 1) {
        if (existing.to[i] !== toVal[i]) { same = false; break; }
      }
      if (same) return existing;
    }
    // Validate endpoints before materializing/retiring the running transition, so a
    // rejected retarget (NaN/Infinity channel, invalid explicit fromVal) cannot kill it.
    for (let i = 0; i < 4; i += 1) {
      const b = toVal[i];
      if (typeof b !== 'number' || !Number.isFinite(b)) {
        throw new TypeError('Color endpoints must be finite numbers');
      }
    }
    if ((forceUseFromVal || (!existing || !existing.active)) && isRgbaValue(fromVal)) {
      for (let i = 0; i < 4; i += 1) {
        const a = fromVal[i];
        if (typeof a !== 'number' || !Number.isFinite(a)) {
          throw new TypeError('Color endpoints must be finite numbers');
        }
      }
    }

    this._materializeCurrentRange(view, byteOffset, 16, time);
    if ((forceUseFromVal || (!existing || !existing.active)) && isRgbaValue(fromVal)) {
      for (let i = 0; i < 4; i += 1) this._scratchColor[i] = fromVal[i];
    } else {
      for (let i = 0; i < 4; i += 1) this._scratchColor[i] = view[(byteOffset >>> 2) + i];
    }
    this._retireRange(view, byteOffset, 16);

    const track = this._acquireColorTrack();
    for (let i = 0; i < 4; i += 1) track.reported[i] = view[(byteOffset >>> 2) + i];
    try {
      track.configure(view, byteOffset, this._scratchColor, toVal, timing, time);
    } catch (err) {
      this._releaseToPool(track);
      throw err;
    }
    return this._commitNewTrack(track);
  }

  _commitNewTrack(track) {
    this._ensureCapacity(this._activeCount + 1);
    if (track.finished) {
      // Already at exact end value: record its span in pending dirty collector and
      // return the track to its pool IMMEDIATELY (never holds up slots, never leaks pool objects).
      this._pendingSpans.add(track.view, track.byteOffset, track.byteOffset + track.byteLength);
      this._releaseToPool(track);
      return track;
    }
    track._activeSlot = this._activeCount;
    this._active[this._activeCount] = track;
    this._activeCount += 1;
    this._indexTrack(track);
    return track;
  }

  _acquireScalarTrack() {
    if (this._freeScalar.length > 0) {
      const t = this._freeScalar.pop();
      t._inPool = false;
      return t;
    }
    const t = new TransitionTrack();
    t._inPool = false;
    t._activeSlot = -1;
    return t;
  }

  _acquireColorTrack() {
    if (this._freeColor.length > 0) {
      const t = this._freeColor.pop();
      t._inPool = false;
      return t;
    }
    const t = new ColorTransitionTrack();
    t._inPool = false;
    t._activeSlot = -1;
    return t;
  }

  _releaseToPool(track) {
    track.active = false;
    track.view = null;
    track.finished = false;
    track._activeSlot = -1;
    if (track._inPool) return;
    track._inPool = true;
    if (track.isColor) this._freeColor.push(track);
    else this._freeScalar.push(track);
  }

  _retireActive(track) {
    this._unindexTrack(track);
    this._removeActive(track);
    this._releaseToPool(track);
  }

  _removeActive(track) {
    const slot = track._activeSlot;
    if (slot !== undefined && slot >= 0 && slot < this._activeCount && this._active[slot] === track) {
      const last = this._activeCount - 1;
      const moved = this._active[last];
      this._active[slot] = moved;
      if (moved) moved._activeSlot = slot;
      this._active[last] = null;
      this._activeCount = last;
      track._activeSlot = -1;
    }
  }

  cancelProperty(targetF32View, byteOffsetInF32) {
    const track = this._lookupTrack(targetF32View, byteOffsetInF32);
    if (!track || !track.active) return false;
    this._retireActive(track);
    return true;
  }

  cancelView(targetF32View) {
    let cancelled = 0;
    for (let i = this._activeCount - 1; i >= 0; i -= 1) {
      const track = this._active[i];
      if (track.view === targetF32View) {
        this._retireActive(track);
        cancelled += 1;
      }
    }
    return cancelled;
  }

  finishAll() {
    // Advance all active tracks to their exact end values and record dirty spans so the
    // next tick() emits them to GPU upload consumers (never writes silently).
    for (let i = this._activeCount - 1; i >= 0; i -= 1) {
      const track = this._active[i];
      const endAt = track.startTime + track.delay + Math.max(0, track.duration) + 1;
      track.advance(endAt);
      track.view[track.floatIndex] = track.toVal;
      if (track.isColor) track.view.set(track.to, track.floatIndex);
      track.currentVal = track.toVal;
      if (track.isColor) track.current.set(track.to);
      this._pendingSpans.add(track.view, track.byteOffset, track.byteOffset + track.byteLength);
      this._retireActive(track);
    }
    this._ensureDirtyCapacity(Math.max(1, this._activeCount + this._pendingSpans.count));
  }

  clear() {
    for (let i = this._activeCount - 1; i >= 0; i -= 1) {
      const track = this._active[i];
      this._active[i] = null;
      if (track) this._releaseToPool(track);
    }
    this._activeCount = 0;
    this._byView.clear();
    // Pending immediate-write spans are cancelled without dropping track references
    // (all tracks already returned to pool above -> no pool leak).
    this._pendingSpans.reset();
    this._collectSpans.reset();
    for (let i = 0; i < this._dirtyCapacity; i += 1) this.dirtyViews[i] = null;
    this.dirtyCount = 0;
  }

  /**
   * Advance active tracks and flush pending immediate writes into `dirtyBuffer` (`Int32Array`).
   * Merges overlapping/adjacent byte ranges per target view; never throws for capacity
   * (grows buffers outside the dirty-emit loop before emitting).
   * Also populates `dirtyList` (reused `[start,end)` tuples) and `dirtyViews` (matching target views).
   */
  tick(nowMs, dirtySink) {
    const time = this._resolveNow(nowMs);
    const collect = this._collectSpans;
    const pending = this._pendingSpans;
    collect.reset();
    const prevDirtyCount = this.dirtyCount;
    this.dirtyCount = 0;

    // Reserve worst-case span slots before emitting; cold-path _ensureCapacity already
    // sized buffers in steady state so dirtyBuffer reference identity stays constant.
    const worstSpans = pending.count + this._activeCount;
    this._ensureDirtyCapacity(Math.max(1, worstSpans));
    collect.ensureCapacity(Math.max(1, worstSpans));

    // 1. Drain pending immediate-write spans (pure numeric spans -> no track refs to invalidate).
    for (let p = 0; p < pending.count; p += 1) {
      collect.add(pending._views[p], pending._starts[p], pending._ends[p]);
    }
    pending.reset();

    // 2. Advance active tracks (O(1) removal via _activeSlot, swap-remove).
    let i = 0;
    while (i < this._activeCount) {
      const track = this._active[i];
      const changed = track.advance(time);
      if (changed) collect.add(track.view, track.byteOffset, track.byteOffset + track.byteLength);
      if (track.finished) {
        this._retireActive(track);
      } else {
        i += 1;
      }
    }

    // 3. Sort & merge overlapping/adjacent ranges per view into preallocated tuple pool.
    const mergedCount = collect.mergeInto(this._tuplePool, this.dirtyViews);
    for (let k = 0; k < mergedCount; k += 1) {
      const tuple = this._tuplePool[k];
      this.dirtyList[k] = tuple;
      this.dirtyBuffer[k * 2] = tuple[0];
      this.dirtyBuffer[k * 2 + 1] = tuple[1];
      if (dirtySink !== undefined && dirtySink !== null) {
        if (typeof dirtySink === 'function') dirtySink(tuple[0], tuple[1], this.dirtyViews[k]);
        else if (typeof dirtySink.addFieldRange === 'function') dirtySink.addFieldRange(tuple[0], tuple[1]);
        else if (typeof dirtySink.push === 'function') dirtySink.push(tuple);
        else throw new TypeError('dirtySink must be a function, DirtyTracker, or array');
      }
    }
    // Clear only the slots the previous tick left live-but-stale; slots beyond
    // prevDirtyCount are already null (clear()/growth invariant) and slots
    // below mergedCount were just rewritten above.
    for (let k = mergedCount; k < prevDirtyCount; k += 1) this.dirtyViews[k] = null;
    if (this.dirtyList.length !== mergedCount) this.dirtyList.length = mergedCount;
    this.dirtyCount = mergedCount;
    return this.dirtyBuffer;
  }
}

export function createTransitionManager(options) {
  return new TransitionManager(options);
}
