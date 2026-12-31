/**
 * CSS value parsing helpers for the air-style runtime engine.
 *
 * Pure JS, usable in both browser and Node hosts: no host builtin module imports, no host
 * global access. Unsupported constructs return `null` so the caller (StyleResolver /
 * cascade) can fall back to the inherited or default value; every exported parser states
 * its return shape in JSDoc.
 *
 * Math functions: `calc()`, `clamp(a,b,c)`, `min()` and `max()` support nested
 * expressions, `+ - * /` arithmetic and px/%/em/rem/vw/vh units (unitless numbers are
 * allowed as multiply/divide factors). `parseLength` classifies a math expression as
 * `{ value: 0, unit: 'calc', expression }`; `resolveLength` / `evaluateCalc` evaluate it
 * against a context `{ parentFontSize, rootFontSize, viewport, percentBase }`. Callers
 * resolve `var()` first with `resolveVars`. Malformed or unit-incompatible expressions
 * yield `null` (fail-safe).
 */

import { UNIT } from '../air-contracts/style-contract.mjs';
import { isEasingToken, resolveEasing } from '../transition/easing.mjs';
import { resolveSafeAreaLengthPx } from '../viewport-env/env-state.mjs';

export {
  CSS_TRANSFORM_DETERMINANT_EPSILON,
  CSS_TRANSFORM_IDENTITY,
  CSS_TRANSFORM_ZERO_EPSILON,
  applyCssTransformMatrix,
  applyCssTransformPercent,
  composeCssTransformMatrix,
  computeCssTransformMatrix,
  invertCssTransformMatrix,
  isIdentityCssTransformMatrix,
  multiplyCssTransformMatrices,
  normalizeCssTransformMatrix,
  parseCssTransformList,
  parseCssTransformOrigin,
  readCssStyleTransform,
  readCssTransformOriginField,
  readCssTransformPercentCoeffs,
  resolveCssTransformPercentMatrix,
  resolveCssTransformRef,
  transformCssRectAabb,
} from '../air-contracts/transform-parse.mjs';

export const WHITE_SPACE_KEYWORDS = Object.freeze(['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'break-spaces']);
export const WORD_BREAK_KEYWORDS = Object.freeze(['normal', 'break-all', 'keep-all', 'break-word']);
export const OVERFLOW_WRAP_KEYWORDS = Object.freeze(['normal', 'break-word', 'anywhere']);

export const VAR_MAX_DEPTH = 10;
const COLOR_MIX_MAX_DEPTH = VAR_MAX_DEPTH;

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const FILTER_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function clamp01(n) {
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

function isNumberToken(text) {
  return typeof text === 'string' && NUMBER_RE.test(text.trim());
}

function isPercentTokenText(text) {
  if (typeof text !== 'string' || !text.endsWith('%')) return false;
  return NUMERIC_TOKEN_RE.test(text.slice(0, -1).trim());
}

// A math percentage for color-mix must be percentage-dimensioned: every
// numeric term carries `%` or is unitless, and at least one term carries `%`.
// Pure length terms (`30px`, `1em`) and mixed `%`+length terms are lengths,
// not <percentage>s; evaluateCalc still validates the full expression shape.
function hasOnlyPercentageMathTerms(text) {
  const re = /(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?([a-z%]*)/gi;
  let sawPercent = false;
  let m;
  while ((m = re.exec(text)) !== null) {
    const unit = m[1].toLowerCase();
    if (unit === '%') sawPercent = true;
    else if (unit !== '') return false;
  }
  return sawPercent;
}

function parseColorMixPercentToken(token) {
  if (typeof token !== 'string') return null;
  const tok = token.trim();
  if (isPercentTokenText(tok)) {
    const n = Number(tok.slice(0, -1));
    return Number.isFinite(n) ? n : null;
  }
  if (/^(?:calc|clamp|min|max)\(/i.test(tok) && hasOnlyPercentageMathTerms(tok)) {
    const res = evaluateCalc(tok, { percentBase: 100, parentFontSize: 16, rootFontSize: 16, viewport: { width: 0, height: 0 } });
    if (!res || res.unit !== 'px' || !Number.isFinite(res.value)) return null;
    return res.value;
  }
  return null;
}

export const NAMED_COLORS = Object.freeze({
  transparent: [0, 0, 0, 0],
  black: [0, 0, 0, 1],
  white: [255, 255, 255, 1],
  red: [255, 0, 0, 1],
  green: [0, 128, 0, 1],
  lime: [0, 255, 0, 1],
  blue: [0, 0, 255, 1],
  yellow: [255, 255, 0, 1],
  cyan: [0, 255, 255, 1],
  aqua: [0, 255, 255, 1],
  magenta: [255, 0, 255, 1],
  fuchsia: [255, 0, 255, 1],
  gray: [128, 128, 128, 1],
  grey: [128, 128, 128, 1],
  silver: [192, 192, 192, 1],
  maroon: [128, 0, 0, 1],
  olive: [128, 128, 0, 1],
  teal: [0, 128, 128, 1],
  navy: [0, 0, 128, 1],
  purple: [128, 0, 128, 1],
  orange: [255, 165, 0, 1],
  gold: [255, 215, 0, 1],
  pink: [255, 192, 203, 1],
  brown: [165, 42, 42, 1],
  indigo: [75, 0, 130, 1],
  violet: [238, 130, 238, 1],
  coral: [255, 127, 80, 1],
  tomato: [255, 99, 71, 1],
  crimson: [220, 20, 60, 1],
  darkgray: [169, 169, 169, 1],
  darkgrey: [169, 169, 169, 1],
  lightgray: [211, 211, 211, 1],
  lightgrey: [211, 211, 211, 1],
  dimgray: [105, 105, 105, 1],
  whitesmoke: [245, 245, 245, 1],
  beige: [245, 245, 220, 1],
  ivory: [255, 255, 240, 1],
  khaki: [240, 230, 140, 1],
  skyblue: [135, 206, 235, 1],
  steelblue: [70, 130, 180, 1],
  slategray: [112, 128, 144, 1],
  midnightblue: [25, 25, 112, 1],
  darkblue: [0, 0, 139, 1],
  darkgreen: [0, 100, 0, 1],
  darkred: [139, 0, 0, 1],
  darkorange: [255, 140, 0, 1],
  rebeccapurple: [102, 51, 153, 1],
  aliceblue: [240, 248, 255, 1], antiquewhite: [250, 235, 215, 1], aquamarine: [127, 255, 212, 1], azure: [240, 255, 255, 1],
  bisque: [255, 228, 196, 1], blanchedalmond: [255, 235, 205, 1], blueviolet: [138, 43, 226, 1], burlywood: [222, 184, 135, 1],
  cadetblue: [95, 158, 160, 1], chartreuse: [127, 255, 0, 1], chocolate: [210, 105, 30, 1], cornflowerblue: [100, 149, 237, 1],
  cornsilk: [255, 248, 220, 1], darkcyan: [0, 139, 139, 1], darkgoldenrod: [184, 134, 11, 1], darkkhaki: [189, 183, 107, 1],
  darkmagenta: [139, 0, 139, 1], darkolivegreen: [85, 107, 47, 1], darkorchid: [153, 50, 204, 1], darksalmon: [233, 150, 122, 1],
  darkseagreen: [143, 188, 143, 1], darkslateblue: [72, 61, 139, 1], darkslategray: [47, 79, 79, 1], darkslategrey: [47, 79, 79, 1],
  darkturquoise: [0, 206, 209, 1], darkviolet: [148, 0, 211, 1], deeppink: [255, 20, 147, 1], deepskyblue: [0, 191, 255, 1],
  dimgrey: [105, 105, 105, 1], dodgerblue: [30, 144, 255, 1], firebrick: [178, 34, 34, 1], floralwhite: [255, 250, 240, 1],
  forestgreen: [34, 139, 34, 1], gainsboro: [220, 220, 220, 1], ghostwhite: [248, 248, 255, 1], goldenrod: [218, 165, 32, 1],
  greenyellow: [173, 255, 47, 1], honeydew: [240, 255, 240, 1], hotpink: [255, 105, 180, 1], indianred: [205, 92, 92, 1],
  lavender: [230, 230, 250, 1], lavenderblush: [255, 240, 245, 1], lawngreen: [124, 252, 0, 1], lemonchiffon: [255, 250, 205, 1],
  lightblue: [173, 216, 230, 1], lightcoral: [240, 128, 128, 1], lightcyan: [224, 255, 255, 1], lightgoldenrodyellow: [250, 250, 210, 1],
  lightgreen: [144, 238, 144, 1], lightpink: [255, 182, 193, 1], lightsalmon: [255, 160, 122, 1], lightseagreen: [32, 178, 170, 1],
  lightskyblue: [135, 206, 250, 1], lightslategray: [119, 136, 153, 1], lightslategrey: [119, 136, 153, 1], lightsteelblue: [176, 196, 222, 1],
  lightyellow: [255, 255, 224, 1], limegreen: [50, 205, 50, 1], linen: [250, 240, 230, 1], mediumaquamarine: [102, 205, 170, 1],
  mediumblue: [0, 0, 205, 1], mediumorchid: [186, 85, 211, 1], mediumpurple: [147, 112, 219, 1], mediumseagreen: [60, 179, 113, 1],
  mediumslateblue: [123, 104, 238, 1], mediumspringgreen: [0, 250, 154, 1], mediumturquoise: [72, 209, 204, 1], mediumvioletred: [199, 21, 133, 1],
  mintcream: [245, 255, 250, 1], mistyrose: [255, 228, 225, 1], moccasin: [255, 228, 181, 1], navajowhite: [255, 222, 173, 1],
  oldlace: [253, 245, 230, 1], olivedrab: [107, 142, 35, 1], orangered: [255, 69, 0, 1], orchid: [218, 112, 214, 1],
  palegoldenrod: [238, 232, 170, 1], palegreen: [152, 251, 152, 1], paleturquoise: [175, 238, 238, 1], palevioletred: [219, 112, 147, 1],
  papayawhip: [255, 239, 213, 1], peachpuff: [255, 218, 185, 1], peru: [205, 133, 63, 1], plum: [221, 160, 221, 1],
  powderblue: [176, 224, 230, 1], rosybrown: [188, 143, 143, 1], royalblue: [65, 105, 225, 1], saddlebrown: [139, 69, 19, 1],
  salmon: [250, 128, 114, 1], sandybrown: [244, 164, 96, 1], seagreen: [46, 139, 87, 1], seashell: [255, 245, 238, 1],
  sienna: [160, 82, 45, 1], slateblue: [106, 90, 205, 1], slategrey: [112, 128, 144, 1], snow: [255, 250, 250, 1],
  springgreen: [0, 255, 127, 1], tan: [210, 180, 140, 1], thistle: [216, 191, 216, 1], turquoise: [64, 224, 208, 1],
  wheat: [245, 222, 179, 1], yellowgreen: [154, 205, 50, 1],
});

function rgba(r, g, b, a) {
  return { r: clamp01(r), g: clamp01(g), b: clamp01(b), a: clamp01(a) };
}

function parseHex(text) {
  const hex = text.slice(1);
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
  let r;
  let g;
  let b;
  let a = 255;
  if (hex.length === 3 || hex.length === 4) {
    r = parseInt(hex[0] + hex[0], 16);
    g = parseInt(hex[1] + hex[1], 16);
    b = parseInt(hex[2] + hex[2], 16);
    if (hex.length === 4) a = parseInt(hex[3] + hex[3], 16);
  } else if (hex.length === 6 || hex.length === 8) {
    r = parseInt(hex.slice(0, 2), 16);
    g = parseInt(hex.slice(2, 4), 16);
    b = parseInt(hex.slice(4, 6), 16);
    if (hex.length === 8) a = parseInt(hex.slice(6, 8), 16);
  } else {
    return null;
  }
  return rgba(r / 255, g / 255, b / 255, a / 255);
}

function parseChannel(token) {
  const t = token.trim();
  if (!t) return null;
  if (t.endsWith('%')) {
    const n = parseFloat(t.slice(0, -1));
    if (!Number.isFinite(n)) return null;
    return clamp01(n / 100);
  }
  const n = parseFloat(t);
  if (!Number.isFinite(n)) return null;
  return clamp01(n / 255);
}

function parseAlpha(token) {
  const t = token.trim();
  if (!t) return null;
  if (t.endsWith('%')) {
    const n = parseFloat(t.slice(0, -1));
    if (!Number.isFinite(n)) return null;
    return clamp01(n / 100);
  }
  const n = parseFloat(t);
  if (!Number.isFinite(n)) return null;
  return clamp01(n);
}

function parseFunctionalColor(text) {
  const m = /^rgba?\((.*)\)$/i.exec(text);
  if (!m) return null;
  const inner = m[1].trim();
  if (!inner) return null;
  let rgbPart = inner;
  let alphaPart = null;
  const slashIdx = inner.indexOf('/');
  if (slashIdx >= 0) {
    rgbPart = inner.slice(0, slashIdx).trim();
    alphaPart = inner.slice(slashIdx + 1).trim();
  }
  let channels;
  if (rgbPart.includes(',')) {
    const parts = rgbPart.split(',').map((p) => p.trim());
    if (parts.length === 4 && alphaPart === null) {
      alphaPart = parts.pop();
    }
    channels = parts;
  } else {
    channels = rgbPart.split(/\s+/).filter(Boolean);
  }
  if (channels.length !== 3) return null;
  const r = parseChannel(channels[0]);
  const g = parseChannel(channels[1]);
  const b = parseChannel(channels[2]);
  if (r === null || g === null || b === null) return null;
  let a = 1;
  if (alphaPart !== null) {
    const parsed = parseAlpha(alphaPart);
    if (parsed === null) return null;
    a = parsed;
  }
  return rgba(r, g, b, a);
}

const NUMERIC_TOKEN_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

function parseAlphaToken(token) {
  const t = String(token).trim().toLowerCase();
  if (t === 'none') return 1;
  return parseAlpha(t);
}

function splitFunctionalArgs(inner) {
  const text = String(inner).trim();
  if (!text) return null;
  let rgbPart = text;
  let alphaPart = null;
  const slashIdx = text.indexOf('/');
  if (slashIdx >= 0) {
    rgbPart = text.slice(0, slashIdx).trim();
    alphaPart = text.slice(slashIdx + 1).trim();
    if (!alphaPart || alphaPart.includes('/')) return null;
  }
  let channels;
  if (rgbPart.includes(',')) {
    const parts = rgbPart.split(',').map((p) => p.trim());
    if (parts.length === 4 && alphaPart === null) alphaPart = parts.pop();
    channels = parts;
  } else {
    channels = rgbPart.split(/\s+/).filter(Boolean);
  }
  return { channels, alphaPart };
}

function colorAlpha(parsed) {
  if (parsed.alphaPart === null) return 1;
  return parseAlphaToken(parsed.alphaPart);
}

function parseScaledToken(token, percentScale, noneValue) {
  const t = String(token).trim().toLowerCase();
  if (t === 'none') return noneValue;
  if (t.endsWith('%')) {
    const numPart = t.slice(0, -1);
    if (!NUMERIC_TOKEN_RE.test(numPart)) return null;
    const n = Number(numPart);
    return Number.isFinite(n) ? (n / 100) * percentScale : null;
  }
  if (!NUMERIC_TOKEN_RE.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function parsePercentToken(token) {
  const t = String(token).trim().toLowerCase();
  if (t === 'none') return 0;
  if (!t.endsWith('%')) return null;
  const numPart = t.slice(0, -1);
  if (!NUMERIC_TOKEN_RE.test(numPart)) return null;
  const n = Number(numPart);
  return Number.isFinite(n) ? n / 100 : null;
}

function parseHueToken(token) {
  const t = String(token).trim().toLowerCase();
  if (t === 'none') return 0;
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|rad|grad|turn)?$/i.exec(t);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  const unit = (m[2] || '').toLowerCase();
  if (unit === '' || unit === 'deg') return v;
  if (unit === 'turn') return v * 360;
  if (unit === 'grad') return v * 0.9;
  if (unit === 'rad') return (v * 180) / Math.PI;
  return null;
}

function hueToRgbChannel(p, q, t) {
  let x = t;
  if (x < 0) x += 1;
  if (x > 1) x -= 1;
  if (x < 1 / 6) return p + (q - p) * 6 * x;
  if (x < 1 / 2) return q;
  if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
  return p;
}

function hslToRgb(hDeg, s, l, a) {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  if (s === 0) return rgba(l, l, l, a);
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return rgba(
    hueToRgbChannel(p, q, h + 1 / 3),
    hueToRgbChannel(p, q, h),
    hueToRgbChannel(p, q, h - 1 / 3),
    a,
  );
}

function parseHslColor(text) {
  const m = /^hsla?\((.*)\)$/i.exec(text);
  if (!m) return null;
  const parsed = splitFunctionalArgs(m[1]);
  if (!parsed || parsed.channels.length !== 3) return null;
  const h = parseHueToken(parsed.channels[0]);
  const s = parsePercentToken(parsed.channels[1]);
  const l = parsePercentToken(parsed.channels[2]);
  const a = colorAlpha(parsed);
  if (h === null || s === null || l === null || a === null) return null;
  return hslToRgb(h, clamp01(s), clamp01(l), a);
}

function parseHwbColor(text) {
  const m = /^hwb\((.*)\)$/i.exec(text);
  if (!m) return null;
  if (m[1].includes(',')) return null;
  const parsed = splitFunctionalArgs(m[1]);
  if (!parsed || parsed.channels.length !== 3) return null;
  const h = parseHueToken(parsed.channels[0]);
  const wRaw = parsePercentToken(parsed.channels[1]);
  const bRaw = parsePercentToken(parsed.channels[2]);
  const a = colorAlpha(parsed);
  if (h === null || wRaw === null || bRaw === null || a === null) return null;
  const w = clamp01(wRaw);
  const b = clamp01(bRaw);
  return rgbFromHwb(h, w, b, a);
}

function srgbFromLinear(r, g, b, a) {
  const enc = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
  return rgba(enc(r), enc(g), enc(b), a);
}

function srgbFromOklab(l, aCh, bCh, alpha) {
  const l3 = (l + 0.3963377774 * aCh + 0.2158037573 * bCh) ** 3;
  const m3 = (l - 0.1055613458 * aCh - 0.0638541728 * bCh) ** 3;
  const s3 = (l - 0.0894841775 * aCh - 1.291485548 * bCh) ** 3;
  const r = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
  const g = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
  const b = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3;
  return srgbFromLinear(r, g, b, alpha);
}

function srgbFromLab(l100, aCh, bCh, alpha) {
  const fy = (l100 + 16) / 116;
  const fx = fy + aCh / 500;
  const fz = fy - bCh / 200;
  const eps = 216 / 24389;
  const kappa = 24389 / 27;
  const xr = fx ** 3 > eps ? fx ** 3 : (116 * fx - 16) / kappa;
  const yr = l100 > kappa * eps ? fy ** 3 : l100 / kappa;
  const zr = fz ** 3 > eps ? fz ** 3 : (116 * fz - 16) / kappa;
  const x = xr * 0.95047;
  const y = yr;
  const z = zr * 1.08883;
  const r = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
  const g = -0.969266 * x + 1.8760108 * y + 0.041556 * z;
  const b = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
  return srgbFromLinear(r, g, b, alpha);
}

// CSS Color 4 forward conversions used by color-mix(): each is the inverse
// of the matching sRGB converter above/below (same matrices, white point and
// constants) so mixing in a space and converting back agrees with
// parseColor() of the functional colors.
// LINEAR_SRGB_TO_XYZ_D65 is the exact inverse of the XYZ -> linear sRGB
// matrix in srgbFromLab, with the same 0.95047 / 1 / 1.08883 white point.
const LINEAR_SRGB_TO_XYZ_D65 = [
  [0.41245643226823603, 0.3575760762800275, 0.18043748029445011],
  [0.21267284631836203, 0.715152167154881, 0.07217499957321263],
  [0.019333904103299025, 0.11919202824322098, 0.9503040736774041],
];

function oklabFromSrgb(r, g, b) {
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);
  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;
  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);
  return [
    0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  ];
}

function labFromSrgb(r, g, b) {
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);
  const xr = (LINEAR_SRGB_TO_XYZ_D65[0][0] * lr + LINEAR_SRGB_TO_XYZ_D65[0][1] * lg + LINEAR_SRGB_TO_XYZ_D65[0][2] * lb) / 0.95047;
  const yr = LINEAR_SRGB_TO_XYZ_D65[1][0] * lr + LINEAR_SRGB_TO_XYZ_D65[1][1] * lg + LINEAR_SRGB_TO_XYZ_D65[1][2] * lb;
  const zr = (LINEAR_SRGB_TO_XYZ_D65[2][0] * lr + LINEAR_SRGB_TO_XYZ_D65[2][1] * lg + LINEAR_SRGB_TO_XYZ_D65[2][2] * lb) / 1.08883;
  const eps = 216 / 24389;
  const kappa = 24389 / 27;
  const f = (t) => (t > eps ? Math.cbrt(t) : (kappa * t + 16) / 116);
  const fx = f(xr);
  const fy = f(yr);
  const fz = f(zr);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function normalizeHueDegrees(h) {
  return ((h % 360) + 360) % 360;
}

// CSS Color 4 §4.4.1 powerless color components: converting to a polar
// space treats the hue as missing (NaN) when chroma/saturation is at or
// below the space's epsilon, zeroes the colorfulness component, and a
// missing hue takes the other operand's hue during interpolation.
function polarCoordsFromCartesian(l, a, b, hueEpsilon) {
  const c = Math.hypot(a, b);
  if (c <= hueEpsilon) return [l, 0, NaN];
  return [l, c, normalizeHueDegrees((Math.atan2(b, a) * 180) / Math.PI)];
}

function oklchFromSrgb(r, g, b) {
  const [l, a, bCh] = oklabFromSrgb(r, g, b);
  return polarCoordsFromCartesian(l, a, bCh, 0.000004);
}

function lchFromSrgb(r, g, b) {
  const [l, a, bCh] = labFromSrgb(r, g, b);
  return polarCoordsFromCartesian(l, a, bCh, 0.0015);
}

function hslFromSrgb(r, g, b) {
  // CSS Color 4 §4.4.1 / §7.1 sample code: HSL saturation <= 0.001 (1e-5 on
  // the 0..1 scale) or near-black/near-white lightness makes hue powerless;
  // hue becomes missing (NaN) and saturation is zeroed.
  const eps = 1e-5;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0 || Math.min(l, 1 - l) <= eps) return [NaN, 0, l];
  const s = (max - l) / Math.min(l, 1 - l);
  if (s <= eps) return [NaN, 0, l];
  let h;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [normalizeHueDegrees(h * 60), s, l];
}

function hwbFromSrgb(r, g, b) {
  // CSS Color 4 §4.4.1 / §8.1 sample code: whiteness + blackness >= 99.999%
  // (1 - 1e-5 on the 0..1 scale) makes the HWB hue powerless (missing/NaN).
  const w = Math.min(r, g, b);
  const bl = 1 - Math.max(r, g, b);
  if (w + bl >= 1 - 1e-5) return [NaN, w, bl];
  const [h] = hslFromSrgb(r, g, b);
  return [h, w, bl];
}

function rgbFromHwb(h, w, b, a) {
  if (w + b >= 1) {
    const gray = w / (w + b);
    return rgba(gray, gray, gray, a);
  }
  const pure = hslToRgb(h, 1, 0.5, 1);
  const f = 1 - w - b;
  return rgba(pure.r * f + w, pure.g * f + w, pure.b * f + w, a);
}

function parseOklabColor(text) {
  const m = /^oklab\((.*)\)$/i.exec(text);
  if (!m) return null;
  if (m[1].includes(',')) return null;
  const parsed = splitFunctionalArgs(m[1]);
  if (!parsed || parsed.channels.length !== 3) return null;
  const l = parseScaledToken(parsed.channels[0], 1, 0);
  const ca = parseScaledToken(parsed.channels[1], 0.4, 0);
  const cb = parseScaledToken(parsed.channels[2], 0.4, 0);
  const a = colorAlpha(parsed);
  if (l === null || ca === null || cb === null || a === null) return null;
  return srgbFromOklab(l, ca, cb, a);
}

function parseOklchColor(text) {
  const m = /^oklch\((.*)\)$/i.exec(text);
  if (!m) return null;
  if (m[1].includes(',')) return null;
  const parsed = splitFunctionalArgs(m[1]);
  if (!parsed || parsed.channels.length !== 3) return null;
  const l = parseScaledToken(parsed.channels[0], 1, 0);
  const cRaw = parseScaledToken(parsed.channels[1], 0.4, 0);
  const h = parseHueToken(parsed.channels[2]);
  const a = colorAlpha(parsed);
  if (l === null || cRaw === null || h === null || a === null) return null;
  const c = Math.max(0, cRaw);
  const rad = (h * Math.PI) / 180;
  return srgbFromOklab(l, c * Math.cos(rad), c * Math.sin(rad), a);
}

function parseLabColor(text) {
  const m = /^lab\((.*)\)$/i.exec(text);
  if (!m) return null;
  if (m[1].includes(',')) return null;
  const parsed = splitFunctionalArgs(m[1]);
  if (!parsed || parsed.channels.length !== 3) return null;
  const l = parseScaledToken(parsed.channels[0], 100, 0);
  const ca = parseScaledToken(parsed.channels[1], 125, 0);
  const cb = parseScaledToken(parsed.channels[2], 125, 0);
  const a = colorAlpha(parsed);
  if (l === null || ca === null || cb === null || a === null) return null;
  return srgbFromLab(l, ca, cb, a);
}

function parseLchColor(text) {
  const m = /^lch\((.*)\)$/i.exec(text);
  if (!m) return null;
  if (m[1].includes(',')) return null;
  const parsed = splitFunctionalArgs(m[1]);
  if (!parsed || parsed.channels.length !== 3) return null;
  const l = parseScaledToken(parsed.channels[0], 100, 0);
  const cRaw = parseScaledToken(parsed.channels[1], 150, 0);
  const h = parseHueToken(parsed.channels[2]);
  const a = colorAlpha(parsed);
  if (l === null || cRaw === null || h === null || a === null) return null;
  const c = Math.max(0, cRaw);
  const rad = (h * Math.PI) / 180;
  return srgbFromLab(l, c * Math.cos(rad), c * Math.sin(rad), a);
}

function srgbLinearToGamma(clampedLinear) {
  const enc = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
  return enc(clampedLinear);
}

const COLOR_MIX_POLAR_SPACES = new Set(['hsl', 'hwb', 'lch', 'oklch']);
const COLOR_MIX_HUE_METHODS = new Set(['shorter', 'longer', 'increasing', 'decreasing']);

// CSS Color 4 §12.4 hue interpolation. Hue angles arrive normalized to
// [0, 360) (or NaN when the color is achromatic / the hue is powerless); a
// missing hue takes the other color's hue. Border cases follow the spec:
// |θ2-θ1| == 180 keeps the θ1 -> θ2 direction for `shorter`/`longer`, and
// `longer` with θ1 == θ2 sweeps the full 360° turn.
function interpolateHueAngle(hueA, hueB, weightA, weightB, method) {
  const aMissing = !Number.isFinite(hueA);
  const bMissing = !Number.isFinite(hueB);
  if (aMissing && bMissing) return 0;
  let h1 = normalizeHueDegrees(aMissing ? hueB : hueA);
  let h2 = normalizeHueDegrees(bMissing ? hueA : hueB);
  if (method === 'shorter') {
    if (h2 - h1 > 180) h1 += 360;
    else if (h2 - h1 < -180) h2 += 360;
  } else if (method === 'longer') {
    if (h2 - h1 > 0 && h2 - h1 < 180) h1 += 360;
    else if (h2 - h1 > -180 && h2 - h1 <= 0) h2 += 360;
  } else if (method === 'increasing') {
    if (h2 < h1) h2 += 360;
  } else if (method === 'decreasing') {
    if (h1 < h2) h1 += 360;
  }
  return normalizeHueDegrees(h1 * weightA + h2 * weightB);
}

const COLOR_MIX_SPACE_DEFS = Object.freeze({
  lab: Object.freeze({
    polar: false,
    fromSrgb: (c) => labFromSrgb(c.r, c.g, c.b),
    toSrgb: (coords, alpha) => srgbFromLab(coords[0], coords[1], coords[2], alpha),
  }),
  oklab: Object.freeze({
    polar: false,
    fromSrgb: (c) => oklabFromSrgb(c.r, c.g, c.b),
    toSrgb: (coords, alpha) => srgbFromOklab(coords[0], coords[1], coords[2], alpha),
  }),
  lch: Object.freeze({
    polar: true,
    hueIndex: 2,
    fromSrgb: (c) => lchFromSrgb(c.r, c.g, c.b),
    toSrgb: (coords, alpha) => {
      const chroma = Math.max(0, coords[1]);
      const rad = (coords[2] * Math.PI) / 180;
      return srgbFromLab(coords[0], chroma * Math.cos(rad), chroma * Math.sin(rad), alpha);
    },
  }),
  oklch: Object.freeze({
    polar: true,
    hueIndex: 2,
    fromSrgb: (c) => oklchFromSrgb(c.r, c.g, c.b),
    toSrgb: (coords, alpha) => {
      const chroma = Math.max(0, coords[1]);
      const rad = (coords[2] * Math.PI) / 180;
      return srgbFromOklab(coords[0], chroma * Math.cos(rad), chroma * Math.sin(rad), alpha);
    },
  }),
  hsl: Object.freeze({
    polar: true,
    hueIndex: 0,
    fromSrgb: (c) => hslFromSrgb(c.r, c.g, c.b),
    toSrgb: (coords, alpha) => hslToRgb(coords[0], clamp01(coords[1]), clamp01(coords[2]), alpha),
  }),
  hwb: Object.freeze({
    polar: true,
    hueIndex: 0,
    fromSrgb: (c) => hwbFromSrgb(c.r, c.g, c.b),
    toSrgb: (coords, alpha) => rgbFromHwb(coords[0], clamp01(coords[1]), clamp01(coords[2]), alpha),
  }),
});

function parseColorMixMethod(methodText) {
  const tokens = methodText.trim().toLowerCase().split(/\s+/);
  if (tokens.length === 0 || tokens.some((tok) => !/^[a-z][a-z0-9-]*$/.test(tok))) return null;
  if (tokens[0] !== 'in') return null;
  const spaceTokens = tokens.slice(1);
  if (spaceTokens.length === 1) {
    const space = spaceTokens[0];
    if (space === 'srgb') return { interpolation: 'gamma', hueMethod: null };
    if (space === 'srgb-linear') return { interpolation: 'linear', hueMethod: null };
    if (space === 'oklab' || space === 'lab') return { interpolation: space, hueMethod: null };
    if (COLOR_MIX_POLAR_SPACES.has(space)) return { interpolation: space, hueMethod: 'shorter' };
    return null;
  }
  if (spaceTokens.length === 2) {
    // Legacy gradient-path spellings (pre-M739): `in srgb linear` / `in srgb gamma`.
    if (spaceTokens[0] !== 'srgb') return null;
    if (spaceTokens[1] === 'linear') return { interpolation: 'linear', hueMethod: null };
    if (spaceTokens[1] === 'gamma') return { interpolation: 'gamma', hueMethod: null };
    return null;
  }
  if (spaceTokens.length === 3) {
    const [space, method, hue] = spaceTokens;
    if (hue !== 'hue' || !COLOR_MIX_HUE_METHODS.has(method)) return null;
    // Hue interpolation methods are only valid on polar color spaces.
    if (!COLOR_MIX_POLAR_SPACES.has(space)) return null;
    return { interpolation: space, hueMethod: method };
  }
  return null;
}

// CSS Color 4 §4.4 / §12.3 mixing for the non-sRGB interpolation spaces.
// Weights wa/wb come pre-normalized; alpha multiplies the result when the
// percentage sum is under 100%, non-hue channels are premultiplied by the
// operand alpha and unpremultiplied against the mixed alpha, and hue angles
// interpolate unpremultiplied through the selected hue method.
function mixColorInSpace(space, hueMethod, colorA, colorB, wa, wb, sum) {
  const def = COLOR_MIX_SPACE_DEFS[space];
  if (!def) return null;
  const premulA = colorA.a * wa + colorB.a * wb;
  const alphaMult = Math.min(1, sum / 100);
  const mixedA = premulA * alphaMult;
  if (!(premulA > 0)) return rgba(0, 0, 0, 0);
  const ca = def.fromSrgb(colorA);
  const cb = def.fromSrgb(colorB);
  const mixed = [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    if (def.polar && i === def.hueIndex) continue;
    mixed[i] = (ca[i] * colorA.a * wa + cb[i] * colorB.a * wb) / premulA;
  }
  if (def.polar) mixed[def.hueIndex] = interpolateHueAngle(ca[def.hueIndex], cb[def.hueIndex], wa, wb, hueMethod);
  return def.toSrgb(mixed, mixedA);
}

function parseColorMix(text, currentColor, depth = 0) {
  if (!(depth <= COLOR_MIX_MAX_DEPTH)) return null;
  const m = /^color-mix\(([\s\S]*)\)$/i.exec(String(text).trim());
  if (!m) return null;
  const inner = m[1].trim();
  if (!inner) return null;
  let rest = inner;
  const inMatch = /^in\b([^,]*),/i.exec(rest);
  if (!inMatch) return null;
  const method = parseColorMixMethod(`in${inMatch[1]}`);
  if (!method) return null;
  const { interpolation, hueMethod } = method;
  rest = rest.slice(inMatch[0].length);
  const parts = splitTopLevel(rest, ',').map((p) => p.trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const parseSide = (side) => {
    const tokens = splitValueTokens(side);
    if (tokens.length < 1 || tokens.length > 2) return null;
    let colorToken = null;
    let percent = null;
    for (const tok of tokens) {
      const pct = parseColorMixPercentToken(tok);
      if (pct !== null) {
        if (percent !== null) return null;
        percent = pct;
        continue;
      }
      if (colorToken !== null) return null;
      colorToken = tok;
    }
    if (colorToken === null) return null;
    const color = parseColor(colorToken, currentColor, depth + 1);
    if (!color) return null;
    if (percent !== null && !(percent >= 0)) return null;
    return { color, percent };
  };
  const a = parseSide(parts[0]);
  const b = parseSide(parts[1]);
  if (!a || !b) return null;
  let pa = a.percent;
  let pb = b.percent;
  if (pa === null && pb === null) {
    pa = 50;
    pb = 50;
  } else if (pa === null) {
    pa = Math.max(0, 100 - pb);
  } else if (pb === null) {
    pb = Math.max(0, 100 - pa);
  }
  const sum = pa + pb;
  if (!(sum > 0) || !Number.isFinite(sum)) return null;
  const wa = pa / sum;
  const wb = pb / sum;
  if (interpolation !== 'gamma' && interpolation !== 'linear') {
    return mixColorInSpace(interpolation, hueMethod, a.color, b.color, wa, wb, sum);
  }
  // CSS Color 5: interpolate premultiplied colors on the renormalized
  // weights, then multiply the resulting alpha by the alpha multiplier
  // (sum/100 when sum < 100, else 1). Channels un-premultiply against the
  // pre-multiplier alpha so under-total mixes keep their hue instead of
  // darkening toward black.
  const premulA = a.color.a * wa + b.color.a * wb;
  const alphaMult = Math.min(1, sum / 100);
  const mixedA = premulA * alphaMult;
  const unpremultiply = (ca, cb) => {
    if (!(premulA > 0)) return 0;
    return (ca * a.color.a * wa + cb * b.color.a * wb) / premulA;
  };
  if (interpolation === 'linear') {
    const lin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    const mixChannel = (ca, cb) => {
      const la = lin(Math.max(0, Math.min(1, ca)));
      const lb = lin(Math.max(0, Math.min(1, cb)));
      const preA = la * a.color.a * wa;
      const preB = lb * b.color.a * wb;
      if (!(premulA > 0)) return 0;
      const linearMixed = (preA + preB) / premulA;
      const clamped = Math.max(0, Math.min(1, linearMixed));
      return srgbLinearToGamma(clamped);
    };
    return rgba(
      mixChannel(a.color.r, b.color.r),
      mixChannel(a.color.g, b.color.g),
      mixChannel(a.color.b, b.color.b),
      mixedA,
    );
  }
  return rgba(
    unpremultiply(a.color.r, b.color.r),
    unpremultiply(a.color.g, b.color.g),
    unpremultiply(a.color.b, b.color.b),
    mixedA,
  );
}

// CSS Color 4 extended sRGB companding (linear-light sRGB -> gamma sRGB):
// the sign is preserved around the piecewise curve so negative linear
// values keep the curve's symmetry instead of following the linear
// segment's slope downward; callers still clamp the result to [0,1].
function srgbLinearChannelToGamma(c) {
  const abs = Math.abs(c);
  const mag = abs <= 0.0031308 ? 12.92 * abs : 1.055 * Math.pow(abs, 1 / 2.4) - 0.055;
  return c < 0 ? -mag : mag;
}

// CSS Color 4 extended sRGB EOTF (gamma sRGB -> linear-light sRGB), the
// inverse curve above, also sign-preserving. display-p3 shares the sRGB
// transfer function (spec sample code: lin_P3 = lin_sRGB), so its
// components must be decoded through this function before the P3 matrix.
function srgbChannelToLinear(c) {
  const abs = Math.abs(c);
  const mag = abs <= 0.04045 ? abs / 12.92 : Math.pow((abs + 0.055) / 1.055, 2.4);
  return c < 0 ? -mag : mag;
}

// CSS Color 4 reference matrices (row-major, out = M * [x, y, z]^T):
// linear Display P3 (D65) -> XYZ (D65) -> linear sRGB (D65).
const LINEAR_P3_TO_XYZ_D65 = [
  [0.4865709486482162, 0.26566769316909306, 0.1982172852343625],
  [0.2289745640697488, 0.6917385218365064, 0.079286914093745],
  [0.0, 0.04511338185890264, 1.043944368900976],
];
const XYZ_D65_TO_LINEAR_SRGB = [
  [3.240969941904521, -1.537383177570093, -0.498610760293],
  [-0.96924363628087, 1.87596750150772, 0.041555057407175],
  [0.055630079696993, -0.20397695888897, 1.056971514242878],
];

function applyMatrix3(m, x, y, z) {
  return [
    m[0][0] * x + m[0][1] * y + m[0][2] * z,
    m[1][0] * x + m[1][1] * y + m[1][2] * z,
    m[2][0] * x + m[2][1] * y + m[2][2] * z,
  ];
}

function parseColorFunction(text) {
  const m = /^color\((.*)\)$/is.exec(text);
  if (!m) return null;
  if (m[1].includes(',')) return null;
  const parsed = splitFunctionalArgs(m[1]);
  if (!parsed || parsed.channels.length !== 4) return null;
  const space = parsed.channels[0].trim().toLowerCase();
  const r = parseScaledToken(parsed.channels[1], 1, 0);
  const g = parseScaledToken(parsed.channels[2], 1, 0);
  const b = parseScaledToken(parsed.channels[3], 1, 0);
  const a = colorAlpha(parsed);
  if (r === null || g === null || b === null || a === null) return null;
  if (space === 'srgb') return rgba(r, g, b, a);
  if (space === 'srgb-linear') {
    return rgba(
      srgbLinearChannelToGamma(r),
      srgbLinearChannelToGamma(g),
      srgbLinearChannelToGamma(b),
      a,
    );
  }
  if (space === 'display-p3') {
    // color(display-p3 ...) components are sRGB-transfer-encoded P3
    // values (display-p3 shares the sRGB transfer function): decode
    // each component to linear light before the P3 -> XYZ matrix.
    const xyz = applyMatrix3(
      LINEAR_P3_TO_XYZ_D65,
      srgbChannelToLinear(r),
      srgbChannelToLinear(g),
      srgbChannelToLinear(b),
    );
    const lin = applyMatrix3(XYZ_D65_TO_LINEAR_SRGB, xyz[0], xyz[1], xyz[2]);
    return rgba(
      srgbLinearChannelToGamma(lin[0]),
      srgbLinearChannelToGamma(lin[1]),
      srgbLinearChannelToGamma(lin[2]),
      a,
    );
  }
  return null;
}

const parseColorCache = new Map();
const PARSE_COLOR_CACHE_LIMIT = 512;

/**
 * Parse a CSS color into normalized `{ r, g, b, a }` floats (0..1 each).
 * Supports #rgb/#rgba/#rrggbb/#rrggbbaa, rgb()/rgba() both comma and space/slash
 * syntax, hsl()/hsla(), hwb(), lab(), lch(), oklab(), oklch(),
 * color(srgb ...), color(srgb-linear ...) and color(display-p3 ...),
 * and color-mix() in every color context (nested mixes included). Supported
 * interpolation spaces are srgb, srgb-linear (plus the legacy `srgb linear` /
 * `srgb gamma` spellings), lab, oklab, lch, oklch, hsl and hwb, with the
 * optional CSS Color 4 hue interpolation method (`shorter hue` [default],
 * `longer hue`, `increasing hue`, `decreasing hue`) accepted only for the
 * polar spaces lch, oklch, hsl and hwb; rectangular spaces reject a hue
 * method and other interpolation spaces (display-p3, xyz, ...) yield null.
 * color-mix() follows CSS Color 4 §4.4: percentages normalize to weights
 * (omitted sides per CSS Color 5), alpha is multiplied by sum/100 when the
 * percentage sum is under 100%, non-hue channels are premultiplied by the
 * operand alpha (hues interpolate unpremultiplied, with a powerless hue
 * taking the other operand's hue) and the mixed coordinates convert back to
 * sRGB through the same converters and [0,1] clamping as the functional
 * colors above.
 * `transparent`, common named colors and `currentColor` (resolved from
 * the optional `currentColor` argument; when absent `currentColor` yields null).
 * Comma and space/slash forms are accepted where CSS defines them; `none`
 * components take their initial value (0, or 1 for alpha). Lab/LCH and
 * OKLab/OKLCH results are converted to sRGB with out-of-gamut channels
 * clamped. color(srgb-linear ...) applies the CSS Color 4 extended sRGB
 * companding curve (sign-preserving) to the linear-light components;
 * color(display-p3 ...) components are sRGB-transfer-encoded Display P3
 * values, decoded to linear light with the extended sRGB EOTF and
 * converted through XYZ (D65) to linear sRGB before the same companding;
 * both clamp the resulting channels to sRGB [0,1].
 * `calc()`/`var()` inside a color are not resolved here (callers
 * resolve `var()` first) and yield null. Returns null for anything
 * unrecognized or unsupported.
 *
 * @param {string} text
 * @param {{r:number,g:number,b:number,a:number}|string|null} [currentColor]
 * @returns {{r:number,g:number,b:number,a:number}|null}
 */
export function parseColor(text, currentColor = null, mixDepth = 0) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const hit = parseColorCache.get(trimmed);
  if (hit !== undefined) {
    return hit === null ? null : { r: hit.r, g: hit.g, b: hit.b, a: hit.a };
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'currentcolor' || mixDepth !== 0 || lower.includes('color-mix(')) {
    return parseColorUncached(trimmed, lower, currentColor, mixDepth);
  }
  const result = parseColorUncached(trimmed, lower, currentColor, mixDepth);
  if (parseColorCache.size >= PARSE_COLOR_CACHE_LIMIT) parseColorCache.clear();
  parseColorCache.set(trimmed, result === null ? null : { r: result.r, g: result.g, b: result.b, a: result.a });
  return result;
}

function parseColorUncached(trimmed, lower, currentColor, mixDepth) {
  if (lower === 'currentcolor') {
    if (!currentColor) return null;
    if (typeof currentColor === 'string') return parseColor(currentColor, null, mixDepth);
    if (typeof currentColor === 'object' && Number.isFinite(currentColor.r)) {
      return rgba(currentColor.r, currentColor.g, currentColor.b, currentColor.a === undefined ? 1 : currentColor.a);
    }
    return null;
  }
  if (trimmed[0] === '#') return parseHex(trimmed);
  if (/^rgba?\(/i.test(trimmed)) return parseFunctionalColor(trimmed);
  if (/^hsla?\(/i.test(trimmed)) return parseHslColor(trimmed);
  if (/^hwb\(/i.test(trimmed)) return parseHwbColor(trimmed);
  if (/^oklab\(/i.test(trimmed)) return parseOklabColor(trimmed);
  if (/^oklch\(/i.test(trimmed)) return parseOklchColor(trimmed);
  if (/^lab\(/i.test(trimmed)) return parseLabColor(trimmed);
  if (/^lch\(/i.test(trimmed)) return parseLchColor(trimmed);
  if (/^color-mix\(/i.test(trimmed)) return parseColorMix(trimmed, currentColor, mixDepth);
  if (/^color\(/i.test(trimmed)) return parseColorFunction(trimmed);
  const named = NAMED_COLORS[lower];
  if (named) return rgba(named[0] / 255, named[1] / 255, named[2] / 255, named[3]);
  return null;
}

/**
 * CSS system colors (CSS Color 4 current set + CSS2 legacy set), lowercase.
 * Canonical table for the single-parser color grammar: `parseColor` above
 * cannot resolve system colors to concrete rgba (they are host-dependent),
 * so validators that only need *recognition* (e.g. air-vnode longhand
 * grammar) share this set instead of duplicating it. Frozen array; callers
 * build their own Set if they need O(1) lookup.
 */
export const SYSTEM_COLORS = Object.freeze((
  'accentcolor accentcolortext activetext buttonborder buttonface buttontext canvas canvastext '
  + 'field fieldtext graytext highlight highlighttext linktext mark marktext selecteditem '
  + 'selecteditemtext visitedtext activeborder activecaption appworkspace background buttonhighlight '
  + 'buttonshadow captiontext inactiveborder inactivecaption inactivecaptiontext infobackground infotext '
  + 'menu menutext scrollbar threeddarkshadow threedface threedhighlight threedlightshadow threedshadow '
  + 'window windowframe windowtext'
).split(' '));

/**
 * Color function names recognized by the single-parser color grammar
 * (the `parseColorUncached` dispatch above: rgb/rgba, hsl/hsla, hwb, lab,
 * lch, oklab, oklch, color, color-mix), plus the CSS Color 5/6 functions
 * `light-dark()`, `device-cmyk()` and `contrast-color()` which this parser
 * recognizes grammatically but cannot yet resolve to rgba (they still
 * return null from `parseColor`). A validator that needs the *grammar*
 * (balanced single function call) shares this list instead of duplicating
 * it; `parseColor` remains the authority for resolvable values.
 */
export const COLOR_FUNCTION_NAMES = Object.freeze([
  'rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch',
  'color', 'color-mix', 'light-dark', 'device-cmyk', 'contrast-color',
]);

// Scientific notation is accepted (`1e2px`, `1.5e-1rem`); the exponent group
// requires digits after `e`, so unit-led tokens like `1em` still parse `em`
// as the unit instead of a malformed exponent.
const LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)([a-zA-Z%]*)$/;

function isMathExpression(text) {
  const lower = text.toLowerCase();
  return lower.startsWith('calc(') || lower.startsWith('clamp(') || lower.startsWith('min(') || lower.startsWith('max(');
}

function toFiniteNumberOrNull(raw) {
  try {
    const n = Number(raw);
    return Number.isFinite(n) ? (Object.is(n, -0) ? 0 : n) : null;
  } catch {
    return null;
  }
}

// Scale a percentage/viewport coefficient by its base in px: compute
// (value * base) / 100 so shared factors (e.g. 50% of 1e308) do not overflow
// or underflow an intermediate product when the final length is finite, and
// never leak NaN/Infinity.
function percentBaseToPx(value, base) {
  if (!Number.isFinite(value) || !Number.isFinite(base)) return null;
  const product = value * base;
  const scaled = Number.isFinite(product) && product !== 0 ? product / 100 : (value / 100) * base;
  return Number.isFinite(scaled) ? (Object.is(scaled, -0) ? 0 : scaled) : null;
}

// Font-size bases: a negative or non-finite computed font size is not a
// valid CSS value, so it resolves to the 16px default rather than
// propagating a negative length (0 stays 0; numeric strings coerce, as
// they always have through Number()). Viewport/percent bases are left
// alone — only em/rem/ch bases get this treatment, matching the >= 0
// guard resolveChBase already applied to its 0.5em fallback.
function fontSizeBaseOrDefault(raw) {
  const n = toFiniteNumberOrNull(raw);
  return n !== null && n >= 0 ? n : 16;
}

function safeCtxGet(ctx, key) {
  try {
    if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) return undefined;
    return ctx[key];
  } catch {
    return undefined;
  }
}

const CH_CONTEXT_KEYS = [
  'chAdvancePx', 'chPx', 'chBase', 'zeroAdvancePx', 'glyphAdvancePx', 'characterAdvancePx',
  'chAdvance', 'glyphAdvance', 'characterAdvance',
];

function pickDefinedProps(source, keys) {
  const out = {};
  if (!source || typeof source !== 'object') return out;
  for (const key of keys) {
    const value = safeCtxGet(source, key);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

// Plain-object copy of known length-context fields. Never spread an untrusted
// ctx/Proxy (`{ ...ctx }` invokes every own getter and ownKeys trap).
function snapshotLengthCtx(ctx, overrides) {
  const base = {
    ...pickDefinedProps(ctx, [...CH_CONTEXT_KEYS, 'font', 'metrics']),
  };
  if (overrides && typeof overrides === 'object') Object.assign(base, overrides);
  return base;
}

// Viewport dims usable for viewport-dependent lengths and env(): finite
// width >= 0 and height >= 0. Zero-sized viewports (hidden / pre-layout boxes)
// are legitimate and resolve 1vw to 0px; negative or non-finite dims are not.
function hasUsableViewportDims(vp) {
  if (!vp || typeof vp !== 'object') return false;
  const w = toFiniteNumberOrNull(safeCtxGet(vp, 'width'));
  const h = toFiniteNumberOrNull(safeCtxGet(vp, 'height'));
  return w !== null && w >= 0 && h !== null && h >= 0;
}

function safeViewportDims(ctx) {
  const vp = safeCtxGet(ctx, 'viewport');
  if (!vp || typeof vp !== 'object') return { width: 0, height: 0 };
  const w = toFiniteNumberOrNull(safeCtxGet(vp, 'width'));
  const h = toFiniteNumberOrNull(safeCtxGet(vp, 'height'));
  return { width: w !== null ? w : 0, height: h !== null ? h : 0 };
}

// Shared env() length resolver for evaluateCalc, resolveLength (calc/env) and
// parseFilterList (literal env() and calc(env())). Requires a usable viewport;
// known safe-area-inset-* names read viewport insets (defaulting to 0 when the
// viewport carries none), unknown env() names use their fallback or return null.
function resolveEnvLengthPxSafe(text, ctx) {
  try {
    if (typeof text !== 'string') return null;
    const rawVp = safeCtxGet(ctx, 'viewport');
    if (!hasUsableViewportDims(rawVp)) return null;
    const vpSnapshot = {
      width: toFiniteNumberOrNull(safeCtxGet(rawVp, 'width')),
      height: toFiniteNumberOrNull(safeCtxGet(rawVp, 'height')),
      ...pickDefinedProps(rawVp, [
        'safeAreaInsetTop', 'safeAreaInsetRight', 'safeAreaInsetBottom', 'safeAreaInsetLeft',
        'safe-area-inset-top', 'safe-area-inset-right', 'safe-area-inset-bottom', 'safe-area-inset-left',
      ]),
    };
    const sai = safeCtxGet(rawVp, 'safeAreaInsets');
    if (sai && typeof sai === 'object') {
      const picked = pickDefinedProps(sai, ['top', 'right', 'bottom', 'left']);
      if (Object.keys(picked).length > 0) vpSnapshot.safeAreaInsets = picked;
    }
    const sa = safeCtxGet(rawVp, 'safeArea');
    if (sa && typeof sa === 'object') {
      const picked = pickDefinedProps(sa, [
        'top', 'right', 'bottom', 'left',
        'safe-area-inset-top', 'safe-area-inset-right', 'safe-area-inset-bottom', 'safe-area-inset-left',
      ]);
      if (Object.keys(picked).length > 0) vpSnapshot.safeArea = picked;
    }
    const lengthCtx = snapshotLengthCtx(ctx, {
      viewport: vpSnapshot,
      parentFontSize: fontSizeBaseOrDefault(safeCtxGet(ctx, 'parentFontSize')),
      rootFontSize: fontSizeBaseOrDefault(safeCtxGet(ctx, 'rootFontSize')),
      percentBase: safeCtxFiniteNumber(ctx, 'percentBase', vpSnapshot.width),
    });
    const resolved = resolveSafeAreaLengthPx(text, vpSnapshot, {
      evaluateMath: evaluateCalc,
      lengthCtx,
      viewport: vpSnapshot,
    });
    return resolved !== null && Number.isFinite(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function probeMeasuredCh(ctx, depth = 0, seen = null) {
  try {
    // Hostile contexts can be self-referential (ctx.font === ctx) or chain
    // distinct nested objects; cap the recursion and never revisit an object
    // so a probe stays O(1)-ish instead of burning stack until RangeError.
    if (!ctx || typeof ctx !== 'object' || depth > 3) return null;
    const visited = seen || new Set();
    if (visited.has(ctx)) return null;
    visited.add(ctx);
    for (const key of ['chAdvancePx', 'chPx', 'chBase', 'zeroAdvancePx', 'glyphAdvancePx', 'characterAdvancePx']) {
      let raw;
      try {
        raw = ctx[key];
      } catch {
        continue;
      }
      const n = toFiniteNumberOrNull(raw);
      if (n !== null && n > 0) return n;
    }
    for (const fnKey of ['chAdvance', 'glyphAdvance', 'characterAdvance']) {
      let fn;
      try {
        fn = ctx[fnKey];
      } catch {
        continue;
      }
      if (typeof fn !== 'function') continue;
      try {
        const n = toFiniteNumberOrNull(Reflect.apply(fn, ctx, []));
        if (n !== null && n > 0) return n;
      } catch {
        // Fall through to the numeric fallback below.
      }
    }
    let font;
    let metrics;
    try {
      font = ctx.font;
    } catch {
      font = null;
    }
    try {
      metrics = ctx.metrics;
    } catch {
      metrics = null;
    }
    if (font && typeof font === 'object') {
      const fontBase = probeMeasuredCh(font, depth + 1, visited);
      if (fontBase !== null) return fontBase;
    }
    if (metrics && typeof metrics === 'object') {
      const metricsBase = probeMeasuredCh(metrics, depth + 1, visited);
      if (metricsBase !== null) return metricsBase;
    }
  } catch {
    return null;
  }
  return null;
}

function resolveChBase(ctx) {
  const measured = probeMeasuredCh(ctx);
  if (measured !== null) return measured;
  let parentFontSize = 16;
  try {
    const n = toFiniteNumberOrNull(ctx && ctx.parentFontSize);
    if (n !== null && n >= 0) parentFontSize = n;
  } catch {
    parentFontSize = 16;
  }
  const base = parentFontSize * 0.5;
  return Number.isFinite(base) && base >= 0 ? base : 8;
}

/**
 * Parse a CSS length token.
 * Returns `{ value, unit }` where unit is one of: `'px' | 'em' | 'rem' | 'ch' | '%' | 'vw' | 'vh' | 'auto' | 'none'`,
 * or `{ value: 0, unit: 'calc', expression }` for `calc()/clamp()/min()/max()`
 * expressions (evaluated later by `resolveLength` / `evaluateCalc` with a context).
 * Unitless zero maps to `{ value: 0, unit: 'px' }`. Anything unsupported returns null.
 * `ch` is the advance of the `0` glyph in the element's font; resolution uses a
 * measured advance from the context when supplied (`chAdvancePx`/`chPx`/`glyphAdvancePx`,
 * a `chAdvance()`/`glyphAdvance()` callback, or a nested `font`/`metrics` context),
 * falling back to `0.5em` (half the context font size, mirroring `em` handling).
 *
 * @param {string} text
 * @returns {{value:number, unit:string, expression?:string}|null}
 */
export function parseLength(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'auto') return { value: 0, unit: 'auto' };
  if (lower === 'none') return { value: 0, unit: 'none' };
  if (isMathExpression(trimmed)) return { value: 0, unit: 'calc', expression: trimmed };
  const m = LENGTH_RE.exec(trimmed);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = m[2].toLowerCase();
  if (unit === '') {
    if (value !== 0) return null;
    return { value: 0, unit: 'px' };
  }
  if (unit !== 'px' && unit !== 'em' && unit !== 'rem' && unit !== 'ch' && unit !== '%' && unit !== 'vw' && unit !== 'vh') return null;
  return { value, unit };
}

function isDigitChar(ch) {
  return ch >= '0' && ch <= '9';
}

function isAlphaChar(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

/**
 * Evaluate a CSS math expression (`calc()`, `clamp()`, `min()`, `max()`, nested
 * parentheses, `+ - * /`, px/%/em/rem/ch/vw/vh lengths and unitless numbers).
 * `var()` references are not resolved here; run `resolveVars` first.
 *
 * Context fields: `parentFontSize` (em base, default 16), `rootFontSize`
 * (rem base, default 16), `viewport` (`{width,height}`, default 0×0 for
 * `vw`/`vh` and `%` terms), `percentBase` (% base, defaults to viewport width),
 * and the optional measured `ch` advance (`chAdvancePx`/`chPx`/`glyphAdvancePx`/
 * `chAdvance()`; see `parseLength`). Without a measured advance, `ch` falls
 * back to `0.5em` of `parentFontSize`. Expressions containing `env(...)`
 * require a usable `ctx.viewport` (finite `width >= 0` and `height >= 0`);
 * known `safe-area-inset-*` names read viewport insets (default 0 when the
 * viewport carries none) and unknown env names without a fallback fail closed.
 * Never throws: hostile context getters/Proxies or invalid syntax yield null.
 *
 * @param {string} text
 * @param {{parentFontSize?:number, rootFontSize?:number, viewport?:{width:number,height:number}, percentBase?:number, chAdvancePx?:number, chPx?:number, chBase?:number, zeroAdvancePx?:number, glyphAdvancePx?:number, characterAdvancePx?:number, chAdvance?:Function, glyphAdvance?:Function, characterAdvance?:Function, font?:object, metrics?:object}} [ctx]
 * @returns {{value:number, unit:'px'|'number'}|null}
 */
export function evaluateCalc(text, ctx = {}) {
  try {
    return evaluateCalcInner(text, ctx);
  } catch {
    return null;
  }
}

function evaluateCalcInner(text, ctx = {}) {
  if (typeof text !== 'string') return null;
  if (/(?:^|[^A-Za-z0-9_-])env\s*\(/i.test(text)) {
    const resolved = resolveEnvLengthPxSafe(text, ctx);
    if (resolved === null || !Number.isFinite(resolved)) return null;
    return { value: resolved, unit: 'px' };
  }
  const source = text.trim();
  if (!source) return null;
  const context = ctx && (typeof ctx === 'object' || typeof ctx === 'function') ? ctx : {};
  const { width: vwBase, height: vhBase } = safeViewportDims(context);
  const parentFontSize = fontSizeBaseOrDefault(safeCtxGet(context, 'parentFontSize'));
  const rootFontSize = fontSizeBaseOrDefault(safeCtxGet(context, 'rootFontSize'));
  const percentRaw = toFiniteNumberOrNull(safeCtxGet(context, 'percentBase'));
  const percentBase = percentRaw !== null ? percentRaw : vwBase;
  const chBase = resolveChBase(context);

  const makeTerm = (kind, value) => (
    typeof value === 'number' && Number.isFinite(value)
      ? { kind, value: Object.is(value, -0) ? 0 : value }
      : null
  );

  let pos = 0;
  const n = source.length;

  const skipWs = () => {
    while (pos < n && /\s/.test(source[pos])) pos += 1;
  };

  const parseNumber = () => {
    const start = pos;
    let sawDigit = false;
    while (pos < n && isDigitChar(source[pos])) {
      pos += 1;
      sawDigit = true;
    }
    if (source[pos] === '.') {
      pos += 1;
      while (pos < n && isDigitChar(source[pos])) {
        pos += 1;
        sawDigit = true;
      }
    }
    if (!sawDigit) {
      pos = start;
      return null;
    }
    if (source[pos] === 'e' || source[pos] === 'E') {
      const expStart = pos;
      pos += 1;
      if (source[pos] === '+' || source[pos] === '-') pos += 1;
      if (pos < n && isDigitChar(source[pos])) {
        while (pos < n && isDigitChar(source[pos])) pos += 1;
      } else {
        pos = expStart;
      }
    }
    const value = Number(source.slice(start, pos));
    return Number.isFinite(value) ? value : null;
  };

  const parseNumberWithUnit = (sign) => {
    if (pos >= n) return null;
    const num = parseNumber();
    if (num === null) return null;
    const signed = sign * num;
    let unit = '';
    if (source[pos] === '%') {
      unit = '%';
      pos += 1;
    } else {
      const uStart = pos;
      while (pos < n && isAlphaChar(source[pos])) pos += 1;
      unit = source.slice(uStart, pos).toLowerCase();
    }
    switch (unit) {
      case '': return makeTerm('num', signed);
      case 'px': return makeTerm('len', signed);
      case 'em': return makeTerm('len', signed * parentFontSize);
      case 'rem': return makeTerm('len', signed * rootFontSize);
      case 'ch': return makeTerm('len', signed * chBase);
      case 'vw': return makeTerm('len', percentBaseToPx(signed, vwBase));
      case 'vh': return makeTerm('len', percentBaseToPx(signed, vhBase));
      case '%': return makeTerm('len', percentBaseToPx(signed, percentBase));
      default: return null;
    }
  };

  const parseFunction = () => {
    const nameStart = pos;
    while (pos < n && (isAlphaChar(source[pos]) || isDigitChar(source[pos]) || source[pos] === '_' || source[pos] === '-')) pos += 1;
    const name = source.slice(nameStart, pos).toLowerCase();
    if (!name || source[pos] !== '(') return null;
    if (name !== 'calc' && name !== 'clamp' && name !== 'min' && name !== 'max') return null;
    pos += 1;
    skipWs();
    if (pos >= n || source[pos] === ')') return null;
    const args = [];
    while (true) {
      const arg = parseSum();
      if (!arg) return null;
      args.push(arg);
      skipWs();
      if (source[pos] === ',') {
        pos += 1;
        skipWs();
        continue;
      }
      if (source[pos] === ')') {
        pos += 1;
        break;
      }
      return null;
    }
    if (name === 'calc') {
      return args.length === 1 ? args[0] : null;
    }
    if (name === 'clamp') {
      if (args.length !== 3) return null;
      const kind = args[0].kind;
      if (args[1].kind !== kind || args[2].kind !== kind) return null;
      return makeTerm(kind, Math.max(args[0].value, Math.min(args[1].value, args[2].value)));
    }
    const kind = args[0].kind;
    for (let i = 1; i < args.length; i += 1) {
      if (args[i].kind !== kind) return null;
    }
    let value = args[0].value;
    for (let i = 1; i < args.length; i += 1) {
      value = name === 'min' ? Math.min(value, args[i].value) : Math.max(value, args[i].value);
    }
    return makeTerm(kind, value);
  };

  const parseValue = () => {
    skipWs();
    if (pos >= n) return null;
    const ch = source[pos];
    if (ch === '(') {
      pos += 1;
      const inner = parseSum();
      if (!inner) return null;
      skipWs();
      if (source[pos] !== ')') return null;
      pos += 1;
      return inner;
    }
    if (ch === '+' || ch === '-') {
      pos += 1;
      return parseNumberWithUnit(ch === '-' ? -1 : 1);
    }
    if (isDigitChar(ch) || ch === '.') return parseNumberWithUnit(1);
    if (isAlphaChar(ch) || ch === '_' || ch === '-') return parseFunction();
    return null;
  };

  const applyProduct = (left, right, op) => {
    let kind;
    let value;
    if (op === '*') {
      if (left.kind === 'len' && right.kind === 'len') return null;
      kind = left.kind === 'len' || right.kind === 'len' ? 'len' : 'num';
      value = left.value * right.value;
    } else {
      if (right.kind !== 'num' || right.value === 0) return null;
      kind = left.kind;
      value = left.value / right.value;
    }
    return makeTerm(kind, value);
  };

  const parseProduct = () => {
    let left = parseValue();
    if (!left) return null;
    while (true) {
      skipWs();
      const ch = source[pos];
      if (ch !== '*' && ch !== '/') break;
      pos += 1;
      const right = parseValue();
      if (!right) return null;
      left = applyProduct(left, right, ch);
      if (!left) return null;
    }
    return left;
  };

  const parseSum = () => {
    let left = parseProduct();
    if (!left) return null;
    while (true) {
      skipWs();
      const ch = source[pos];
      if (ch !== '+' && ch !== '-') break;
      // CSS Values 4 §10.8: binary + and - require whitespace on both sides
      // (`calc(10px-5px)` tokenizes as two adjacent dimensions, not a sum).
      if (pos === 0 || !/\s/.test(source[pos - 1]) || pos + 1 >= n || !/\s/.test(source[pos + 1])) return null;
      pos += 1;
      const right = parseProduct();
      if (!right) return null;
      if (left.kind !== right.kind) return null;
      left = makeTerm(left.kind, ch === '+' ? left.value + right.value : left.value - right.value);
      if (!left) return null;
    }
    return left;
  };

  const result = parseSum();
  if (!result) return null;
  skipWs();
  if (pos !== n) return null;
  if (!Number.isFinite(result.value)) return null;
  return { value: result.value, unit: result.kind === 'len' ? 'px' : 'number' };
}

/**
 * Evaluate a math expression and require a length result, returning CSS pixels
 * or null when the expression is invalid or yields a bare number.
 * @param {string} text
 * @param {object} [ctx] see evaluateCalc
 * @returns {number|null}
 */
export function resolveCalcLength(text, ctx = {}) {
  const res = evaluateCalc(text, ctx);
  if (!res || res.unit !== 'px') return null;
  return res.value;
}

// ---------------------------------------------------------------------------
// Exact affine-in-percent decomposition for calc()/min()/max()/clamp()
// ---------------------------------------------------------------------------

const AFFINE_MAX_SEGMENTS = 32;
const AFFINE_EPS = 1e-12;

function affineCleanZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function affineFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? affineCleanZero(value) : null;
}

function affineClose(a, b) {
  return Math.abs(a - b) <= AFFINE_EPS * Math.max(1, Math.abs(a), Math.abs(b));
}

// A length as a function of the percentage base B (B >= 0) is stored as a
// sorted piecewise-affine list: on [start_i, start_{i+1}) the value is
// `p_i * B / 100 + c_i` (p in percent units, c in px). A single segment means
// the expression is affine in B over the whole non-negative base domain, so it
// can be carried as one typed v2 length. Two or more segments stay
// box-dependent and yield null (callers keep fail-closed semantics).
function affineLenTerm(segments) {
  if (!Array.isArray(segments) || segments.length === 0 || segments.length > AFFINE_MAX_SEGMENTS) return null;
  const out = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const start = affineFinite(seg.start);
    const p = affineFinite(seg.p);
    const c = affineFinite(seg.c);
    if (start === null || p === null || c === null) return null;
    if (i === 0 && start !== 0) return null;
    if (i > 0 && !(start > out[i - 1].start)) return null;
    out.push({ start, p, c });
  }
  return { kind: 'len', segs: out };
}

function affineConstLen(px) {
  const c = affineFinite(px);
  return c === null ? null : affineLenTerm([{ start: 0, p: 0, c }]);
}

function affinePercentLen(pct) {
  const p = affineFinite(pct);
  return p === null ? null : affineLenTerm([{ start: 0, p, c: 0 }]);
}

function affinePushSegment(out, start, p, c) {
  if (out.length > 0) {
    const prev = out[out.length - 1];
    if (prev.start === start) {
      out[out.length - 1] = { start, p, c };
      return true;
    }
    if (affineClose(prev.p, p) && affineClose(prev.c, c)) return true;
  }
  if (out.length >= AFFINE_MAX_SEGMENTS) return false;
  out.push({ start, p, c });
  return true;
}

function affineBreakpoints(a, b) {
  const points = new Set([0]);
  for (const seg of a.segs) points.add(seg.start);
  for (const seg of b.segs) points.add(seg.start);
  return Array.from(points).sort((x, y) => x - y);
}

function affineSegmentAt(segs, x) {
  let lo = 0;
  let hi = segs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (segs[mid].start <= x) lo = mid;
    else hi = mid - 1;
  }
  return segs[lo];
}

function affineLinearCombine(a, b, sign) {
  if (!a || !b) return null;
  const points = affineBreakpoints(a, b);
  const out = [];
  for (let i = 0; i < points.length; i += 1) {
    const start = points[i];
    const end = i + 1 < points.length ? points[i + 1] : Infinity;
    if (end <= start) continue;
    const sa = affineSegmentAt(a.segs, start);
    const sb = affineSegmentAt(b.segs, start);
    const p = affineFinite(sa.p + sign * sb.p);
    const c = affineFinite(sa.c + sign * sb.c);
    if (p === null || c === null) return null;
    if (!affinePushSegment(out, start, p, c)) return null;
  }
  return affineLenTerm(out);
}

function affineScale(a, factor, divide) {
  if (!a) return null;
  const k = affineFinite(factor);
  if (k === null || (divide && k === 0)) return null;
  const out = [];
  for (const seg of a.segs) {
    const p = affineFinite(divide ? seg.p / k : seg.p * k);
    const c = affineFinite(divide ? seg.c / k : seg.c * k);
    if (p === null || c === null) return null;
    if (!affinePushSegment(out, seg.start, p, c)) return null;
  }
  return affineLenTerm(out);
}

function affineMinMax(a, b, isMin) {
  if (!a || !b) return null;
  const points = affineBreakpoints(a, b);
  const out = [];
  for (let i = 0; i < points.length; i += 1) {
    const lo = points[i];
    const hi = i + 1 < points.length ? points[i + 1] : Infinity;
    if (hi <= lo) continue;
    const sa = affineSegmentAt(a.segs, lo);
    const sb = affineSegmentAt(b.segs, lo);
    const dp = sa.p - sb.p;
    const dc = sa.c - sb.c;
    const cuts = [lo];
    if (!affineClose(dp, 0)) {
      // Crossing of the two affine branches: (dp * B) / 100 + dc = 0.
      const root = (-dc * 100) / dp;
      const eps = AFFINE_EPS * Math.max(1, Math.abs(lo), Number.isFinite(hi) ? Math.abs(hi) : 0);
      if (Number.isFinite(root) && root > lo + eps && (!Number.isFinite(hi) || root < hi - eps)) {
        cuts.push(root);
      }
    }
    for (let k = 0; k < cuts.length; k += 1) {
      const start = cuts[k];
      const end = k + 1 < cuts.length ? cuts[k + 1] : hi;
      if (end <= start) continue;
      let pickA;
      if (affineClose(dp, 0) && affineClose(dc, 0)) {
        pickA = true;
      } else if (affineClose(dp, 0)) {
        pickA = isMin ? dc <= 0 : dc >= 0;
      } else {
        const finiteEnd = Number.isFinite(end);
        let probe = finiteEnd ? start + (end - start) / 2 : (start > 0 ? start * 2 : 1);
        let diff = (dp * probe) / 100 + dc;
        if (!Number.isFinite(diff) || affineClose(diff, 0)) {
          probe = finiteEnd ? start + (end - start) * 0.75 : (start > 0 ? start * 1.5 : 1.5);
          diff = (dp * probe) / 100 + dc;
          if (!Number.isFinite(diff) || affineClose(diff, 0)) diff = dp;
        }
        pickA = isMin ? diff <= 0 : diff >= 0;
      }
      const chosen = pickA ? sa : sb;
      if (!affinePushSegment(out, start, chosen.p, chosen.c)) return null;
    }
  }
  return affineLenTerm(out);
}

/**
 * Exact affine decomposition of a CSS math expression in its percentage base.
 *
 * Evaluates the expression symbolically over the non-negative percentage base
 * domain B >= 0 (every CSS reference box / span is non-negative) and returns
 * `{ pct, px }` when the result is affine in B: `pct% of B + px`. Plain calc()
 * arithmetic is affine by construction; min()/max()/clamp() stay affine when
 * all branches share one percentage slope (e.g. `min(10% + 5px, 10% + 20px)`)
 * or are pure percentages on a non-negative base (e.g. `clamp(10%, 20%, 30%)`
 * folds to 20%, `min(20%, 50%)` to 20%). Expressions that are genuinely
 * piecewise over B (e.g. `min(10%, 20px)`, `clamp(10%, 20px, 80%)`) return
 * null so callers keep fail-closed box-dependent semantics. Expressions
 * containing env() also return null (safe-area insets resolve through a
 * viewport-fixed path, not the percent base). Grammar, whitespace rules and
 * unit conversion match `evaluateCalc` exactly.
 *
 * @param {string} text
 * @param {{parentFontSize?:number, rootFontSize?:number, viewport?:{width:number,height:number}}} [ctx]
 * @returns {{pct:number, px:number}|null}
 */
export function decomposeAffinePercentCalc(text, ctx = {}) {
  try {
    return decomposeAffinePercentCalcInner(text, ctx);
  } catch {
    return null;
  }
}

function decomposeAffinePercentCalcInner(text, ctx = {}) {
  if (typeof text !== 'string') return null;
  if (/(?:^|[^A-Za-z0-9_-])env\s*\(/i.test(text)) return null;
  const source = text.trim();
  if (!source) return null;
  const context = ctx && (typeof ctx === 'object' || typeof ctx === 'function') ? ctx : {};
  const { width: vwBase, height: vhBase } = safeViewportDims(context);
  const parentFontSize = fontSizeBaseOrDefault(safeCtxGet(context, 'parentFontSize'));
  const rootFontSize = fontSizeBaseOrDefault(safeCtxGet(context, 'rootFontSize'));
  const chBase = resolveChBase(context);

  let pos = 0;
  const n = source.length;

  const skipWs = () => {
    while (pos < n && /\s/.test(source[pos])) pos += 1;
  };

  const makeNum = (value) => {
    const v = affineFinite(value);
    return v === null ? null : { kind: 'num', value: v };
  };

  const parseNumber = () => {
    const start = pos;
    let sawDigit = false;
    while (pos < n && isDigitChar(source[pos])) {
      pos += 1;
      sawDigit = true;
    }
    if (source[pos] === '.') {
      pos += 1;
      while (pos < n && isDigitChar(source[pos])) {
        pos += 1;
        sawDigit = true;
      }
    }
    if (!sawDigit) {
      pos = start;
      return null;
    }
    if (source[pos] === 'e' || source[pos] === 'E') {
      const expStart = pos;
      pos += 1;
      if (source[pos] === '+' || source[pos] === '-') pos += 1;
      if (pos < n && isDigitChar(source[pos])) {
        while (pos < n && isDigitChar(source[pos])) pos += 1;
      } else {
        pos = expStart;
      }
    }
    const value = Number(source.slice(start, pos));
    return Number.isFinite(value) ? value : null;
  };

  const parseNumberWithUnit = (sign) => {
    if (pos >= n) return null;
    const num = parseNumber();
    if (num === null) return null;
    const signed = sign * num;
    let unit = '';
    if (source[pos] === '%') {
      unit = '%';
      pos += 1;
    } else {
      const uStart = pos;
      while (pos < n && isAlphaChar(source[pos])) pos += 1;
      unit = source.slice(uStart, pos).toLowerCase();
    }
    switch (unit) {
      case '': return makeNum(signed);
      case 'px': return affineConstLen(signed);
      case 'em': return affineConstLen(signed * parentFontSize);
      case 'rem': return affineConstLen(signed * rootFontSize);
      case 'ch': return affineConstLen(signed * chBase);
      case 'vw': return affineConstLen(percentBaseToPx(signed, vwBase));
      case 'vh': return affineConstLen(percentBaseToPx(signed, vhBase));
      case '%': return affinePercentLen(signed);
      default: return null;
    }
  };

  const parseFunction = () => {
    const nameStart = pos;
    while (pos < n && (isAlphaChar(source[pos]) || isDigitChar(source[pos]) || source[pos] === '_' || source[pos] === '-')) pos += 1;
    const name = source.slice(nameStart, pos).toLowerCase();
    if (!name || source[pos] !== '(') return null;
    if (name !== 'calc' && name !== 'clamp' && name !== 'min' && name !== 'max') return null;
    pos += 1;
    skipWs();
    if (pos >= n || source[pos] === ')') return null;
    const args = [];
    while (true) {
      const arg = parseSum();
      if (!arg) return null;
      args.push(arg);
      skipWs();
      if (source[pos] === ',') {
        pos += 1;
        skipWs();
        continue;
      }
      if (source[pos] === ')') {
        pos += 1;
        break;
      }
      return null;
    }
    if (name === 'calc') return args.length === 1 ? args[0] : null;
    const kind = args[0].kind;
    for (let i = 1; i < args.length; i += 1) {
      if (args[i].kind !== kind) return null;
    }
    if (kind === 'num') {
      const values = args.map((a) => a.value);
      if (name === 'clamp') {
        if (values.length !== 3) return null;
        return makeNum(Math.max(values[0], Math.min(values[1], values[2])));
      }
      let value = values[0];
      for (let i = 1; i < values.length; i += 1) {
        value = name === 'min' ? Math.min(value, values[i]) : Math.max(value, values[i]);
      }
      return makeNum(value);
    }
    if (name === 'clamp') {
      if (args.length !== 3) return null;
      const inner = affineMinMax(args[1], args[2], true);
      if (!inner) return null;
      return affineMinMax(args[0], inner, false);
    }
    let value = args[0];
    for (let i = 1; i < args.length; i += 1) {
      value = affineMinMax(value, args[i], name === 'min');
      if (!value) return null;
    }
    return value;
  };

  const parseValue = () => {
    skipWs();
    if (pos >= n) return null;
    const ch = source[pos];
    if (ch === '(') {
      pos += 1;
      const inner = parseSum();
      if (!inner) return null;
      skipWs();
      if (source[pos] !== ')') return null;
      pos += 1;
      return inner;
    }
    if (ch === '+' || ch === '-') {
      pos += 1;
      return parseNumberWithUnit(ch === '-' ? -1 : 1);
    }
    if (isDigitChar(ch) || ch === '.') return parseNumberWithUnit(1);
    if (isAlphaChar(ch) || ch === '_' || ch === '-') return parseFunction();
    return null;
  };

  const parseProduct = () => {
    let left = parseValue();
    if (!left) return null;
    while (true) {
      skipWs();
      const ch = source[pos];
      if (ch !== '*' && ch !== '/') break;
      pos += 1;
      const right = parseValue();
      if (!right) return null;
      if (ch === '*') {
        if (left.kind === 'len' && right.kind === 'len') return null;
        if (left.kind === 'num' && right.kind === 'num') {
          left = makeNum(left.value * right.value);
        } else {
          const lenTerm = left.kind === 'len' ? left : right;
          const numTerm = left.kind === 'len' ? right : left;
          left = affineScale(lenTerm, numTerm.value, false);
        }
      } else {
        if (right.kind !== 'num' || right.value === 0) return null;
        if (left.kind === 'num') left = makeNum(left.value / right.value);
        else left = affineScale(left, right.value, true);
      }
      if (!left) return null;
    }
    return left;
  };

  const parseSum = () => {
    let left = parseProduct();
    if (!left) return null;
    while (true) {
      skipWs();
      const ch = source[pos];
      if (ch !== '+' && ch !== '-') break;
      // CSS Values 4 §10.8: binary + and - require whitespace on both sides.
      if (pos === 0 || !/\s/.test(source[pos - 1]) || pos + 1 >= n || !/\s/.test(source[pos + 1])) return null;
      pos += 1;
      const right = parseProduct();
      if (!right) return null;
      if (left.kind !== right.kind) return null;
      if (left.kind === 'num') {
        left = makeNum(ch === '+' ? left.value + right.value : left.value - right.value);
      } else {
        left = affineLinearCombine(left, right, ch === '+' ? 1 : -1);
      }
      if (!left) return null;
    }
    return left;
  };

  const result = parseSum();
  if (!result) return null;
  skipWs();
  if (pos !== n || result.kind !== 'len') return null;
  if (result.segs.length !== 1) return null;
  const seg = result.segs[0];
  const pct = affineFinite(seg.p);
  const px = affineFinite(seg.c);
  if (pct === null || px === null) return null;
  return { pct, px };
}

/**
 * Test whether a parsed math expression is provably negative for every
 * non-negative evaluation base (font sizes, viewport axes and percentage
 * base). The expression must already be validated by `evaluateCalc`; bounds
 * are conservative interval estimates and return false whenever the sign
 * cannot be proven from the expression alone.
 *
 * @param {string} expression
 * @returns {boolean}
 */
function isProvablyNegativeMathExpression(expression) {
  const source = expression.trim();
  if (!source) return false;
  let pos = 0;
  const n = source.length;
  const exact = (v) => ({ lo: v, hi: v });
  const zero = exact(0);
  const whole = () => ({ lo: -Infinity, hi: Infinity });
  const tidy = (lo, hi) => (Number.isNaN(lo) || Number.isNaN(hi) ? whole() : { lo, hi });
  const baseInterval = (coefficient) => {
    if (coefficient === 0) return zero;
    return coefficient > 0 ? { lo: 0, hi: Infinity } : { lo: -Infinity, hi: 0 };
  };
  const addI = (a, b) => tidy(a.lo + b.lo, a.hi + b.hi);
  const subI = (a, b) => tidy(a.lo - b.hi, a.hi - b.lo);
  const isZeroI = (a) => a.lo === 0 && a.hi === 0;
  const scaleI = (a, factor) => {
    if (factor === 0 || isZeroI(a)) return zero;
    return factor > 0
      ? tidy(a.lo * factor, a.hi * factor)
      : tidy(a.hi * factor, a.lo * factor);
  };
  const mulI = (a, b) => {
    if (isZeroI(a) || isZeroI(b)) return zero;
    const products = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of products) {
      if (Number.isNaN(p)) return whole();
      if (p < lo) lo = p;
      if (p > hi) hi = p;
    }
    return { lo, hi };
  };
  const divI = (a, b) => {
    if (b.lo === 0 && b.hi === 0) return null;
    if (isZeroI(a)) return zero;
    if (b.lo === b.hi) return scaleI(a, 1 / b.hi);
    return whole();
  };
  const minI = (a, b) => ({ lo: Math.min(a.lo, b.lo), hi: Math.min(a.hi, b.hi) });
  const maxI = (a, b) => ({ lo: Math.max(a.lo, b.lo), hi: Math.max(a.hi, b.hi) });

  const skipWs = () => {
    while (pos < n && /\s/.test(source[pos])) pos += 1;
  };

  const parseNumber = () => {
    const start = pos;
    let sawDigit = false;
    while (pos < n && isDigitChar(source[pos])) {
      pos += 1;
      sawDigit = true;
    }
    if (source[pos] === '.') {
      pos += 1;
      while (pos < n && isDigitChar(source[pos])) {
        pos += 1;
        sawDigit = true;
      }
    }
    if (!sawDigit) {
      pos = start;
      return null;
    }
    if (source[pos] === 'e' || source[pos] === 'E') {
      const expStart = pos;
      pos += 1;
      if (source[pos] === '+' || source[pos] === '-') pos += 1;
      if (pos < n && isDigitChar(source[pos])) {
        while (pos < n && isDigitChar(source[pos])) pos += 1;
      } else {
        pos = expStart;
      }
    }
    const value = Number(source.slice(start, pos));
    return Number.isFinite(value) ? value : null;
  };

  const parseNumberWithUnit = (sign) => {
    if (pos >= n) return null;
    const num = parseNumber();
    if (num === null) return null;
    const signed = sign * num;
    let unit = '';
    if (source[pos] === '%') {
      unit = '%';
      pos += 1;
    } else {
      const uStart = pos;
      while (pos < n && isAlphaChar(source[pos])) pos += 1;
      unit = source.slice(uStart, pos).toLowerCase();
    }
    switch (unit) {
      case '': return { kind: 'num', value: exact(signed) };
      case 'px': return { kind: 'len', value: exact(signed) };
      case 'em':
      case 'rem':
      case 'ch':
      case 'vw':
      case 'vh':
      case '%': return { kind: 'len', value: baseInterval(signed) };
      default: return null;
    }
  };

  let parseProduct;

  const parseSum = () => {
    let left = parseProduct();
    if (!left) return null;
    while (true) {
      skipWs();
      const ch = source[pos];
      if (ch !== '+' && ch !== '-') break;
      pos += 1;
      const right = parseProduct();
      if (!right) return null;
      if (left.kind !== right.kind) return null;
      left = { kind: left.kind, value: ch === '+' ? addI(left.value, right.value) : subI(left.value, right.value) };
    }
    return left;
  };

  const parseFunction = () => {
    const nameStart = pos;
    while (pos < n && (isAlphaChar(source[pos]) || isDigitChar(source[pos]) || source[pos] === '_' || source[pos] === '-')) pos += 1;
    const name = source.slice(nameStart, pos).toLowerCase();
    if (!name || source[pos] !== '(') return null;
    if (name !== 'calc' && name !== 'clamp' && name !== 'min' && name !== 'max') return null;
    pos += 1;
    skipWs();
    if (pos >= n || source[pos] === ')') return null;
    const args = [];
    while (true) {
      const arg = parseSum();
      if (!arg) return null;
      args.push(arg);
      skipWs();
      if (source[pos] === ',') {
        pos += 1;
        skipWs();
        continue;
      }
      if (source[pos] === ')') {
        pos += 1;
        break;
      }
      return null;
    }
    if (name === 'calc') return args.length === 1 ? args[0] : null;
    const kind = args[0].kind;
    for (let i = 1; i < args.length; i += 1) {
      if (args[i].kind !== kind) return null;
    }
    if (name === 'clamp') {
      if (args.length !== 3) return null;
      return { kind, value: maxI(args[0].value, minI(args[1].value, args[2].value)) };
    }
    let value = args[0].value;
    for (let i = 1; i < args.length; i += 1) {
      value = name === 'min' ? minI(value, args[i].value) : maxI(value, args[i].value);
    }
    return { kind, value };
  };

  const parseValue = () => {
    skipWs();
    if (pos >= n) return null;
    const ch = source[pos];
    if (ch === '(') {
      pos += 1;
      const inner = parseSum();
      if (!inner) return null;
      skipWs();
      if (source[pos] !== ')') return null;
      pos += 1;
      return inner;
    }
    if (ch === '+' || ch === '-') {
      pos += 1;
      return parseNumberWithUnit(ch === '-' ? -1 : 1);
    }
    if (isDigitChar(ch) || ch === '.') return parseNumberWithUnit(1);
    if (isAlphaChar(ch) || ch === '_' || ch === '-') return parseFunction();
    return null;
  };

  parseProduct = () => {
    let left = parseValue();
    if (!left) return null;
    while (true) {
      skipWs();
      const ch = source[pos];
      if (ch !== '*' && ch !== '/') break;
      pos += 1;
      const right = parseValue();
      if (!right) return null;
      if (ch === '*') {
        if (left.kind === 'len' && right.kind === 'len') return null;
        const kind = left.kind === 'len' || right.kind === 'len' ? 'len' : 'num';
        left = { kind, value: mulI(left.value, right.value) };
      } else {
        if (right.kind !== 'num') return null;
        const value = divI(left.value, right.value);
        if (!value) return null;
        left = { kind: left.kind, value };
      }
    }
    return left;
  };

  const result = parseSum();
  if (!result) return false;
  skipWs();
  if (pos !== n) return false;
  if (result.kind !== 'len') return false;
  return result.value.hi < 0;
}

/**
 * Syntax-check a math expression token and classify whether it is provably
 * negative in every valid evaluation context. Expressions are validated at
 * zero bases so percentage-bearing lengths such as `calc(100% - 1200px)` are
 * accepted regardless of the eventual viewport or reference-box size; only
 * expressions whose interval upper bound stays below zero for all non-negative
 * bases are flagged `provablyNegative`. Returns `{ valid, provablyNegative }`.
 *
 * @param {string} expression
 * @returns {{valid:boolean, provablyNegative:boolean}}
 */
function checkMathExpression(expression) {
  const res = evaluateCalc(expression, {
    parentFontSize: 0,
    rootFontSize: 0,
    viewport: { width: 0, height: 0 },
    percentBase: 0,
  });
  if (!res || res.unit !== 'px' || !Number.isFinite(res.value)) {
    return { valid: false, provablyNegative: false };
  }
  return { valid: true, provablyNegative: isProvablyNegativeMathExpression(expression) };
}

/**
 * Map a parseLength unit string to the frozen UNIT enum from style-contract.
 * `ch` has no UNIT slot (the 80-word record ABI is frozen); it maps to null
 * here and callers resolve it to px through `resolveLength` instead.
 * @param {string} unit
 * @returns {number|null}
 */
export function lengthUnitToEnum(unit) {
  switch (typeof unit === 'string' ? unit.toLowerCase() : unit) {
    case 'px': return UNIT.PX;
    case '%': return UNIT.PCT;
    case 'auto': return UNIT.AUTO;
    case 'em': return UNIT.EM;
    case 'rem': return UNIT.REM;
    case 'vw': return UNIT.VW;
    case 'vh': return UNIT.VH;
    case 'none': return UNIT.NONE;
    case 'ch': return null;
    default: return null;
  }
}

/**
 * Resolve a parsed length to CSS pixels using a computed context.
 * `em` uses `parentFontSize` (per module ruling), `rem` uses `rootFontSize`,
 * `ch` uses the measured advance when supplied (see `parseLength`) and
 * otherwise `0.5em`, `%` uses `percentBase` (defaults to viewport width),
 * `vw`/`vh` use viewport, `calc` evaluates its math expression against the
 * same context. `auto`/`none` resolve to null.
 *
 * @param {{value:number, unit:string, expression?:string}} len
 * @param {{parentFontSize?:number, rootFontSize?:number, percentBase?:number, viewport?:{width:number,height:number}, chAdvancePx?:number, chPx?:number, chBase?:number, zeroAdvancePx?:number, glyphAdvancePx?:number, characterAdvancePx?:number, chAdvance?:Function, glyphAdvance?:Function, characterAdvance?:Function, font?:object, metrics?:object}} [ctx]
 * @returns {number|null}
 */
function safeCtxFiniteNumber(ctx, key, fallback) {
  try {
    const raw = ctx && typeof ctx === 'object' ? ctx[key] : undefined;
    if (raw === undefined) return fallback;
    const n = toFiniteNumberOrNull(raw);
    return n !== null ? n : fallback;
  } catch {
    return fallback;
  }
}

export function resolveLength(len, ctx = {}) {
  try {
    return resolveLengthInner(len, ctx && typeof ctx === 'object' ? ctx : {});
  } catch {
    return null;
  }
}

function resolveLengthInner(len, ctx = {}) {
  if (len && typeof len === 'object' && len.unit === 'calc' && typeof len.expression === 'string' && /(?:^|[^A-Za-z0-9_-])env\s*\(/i.test(len.expression)) {
    return resolveEnvLengthPxSafe(len.expression, ctx);
  }
  if (!len || typeof len !== 'object') return null;
  const lenValue = toFiniteNumberOrNull(len.value);
  if (lenValue === null && len.unit !== 'calc') return null;
  const parentFontSize = fontSizeBaseOrDefault(safeCtxGet(ctx, 'parentFontSize'));
  const rootFontSize = fontSizeBaseOrDefault(safeCtxGet(ctx, 'rootFontSize'));
  const viewport = safeViewportDims(ctx);
  switch (len.unit) {
    case 'px': return lenValue;
    case 'em': {
      const px = lenValue * parentFontSize;
      return Number.isFinite(px) ? (Object.is(px, -0) ? 0 : px) : null;
    }
    case 'rem': {
      const px = lenValue * rootFontSize;
      return Number.isFinite(px) ? (Object.is(px, -0) ? 0 : px) : null;
    }
    case 'ch': {
      const px = lenValue * resolveChBase(ctx);
      return Number.isFinite(px) ? (Object.is(px, -0) ? 0 : px) : null;
    }
    case '%': {
      const base = safeCtxFiniteNumber(ctx, 'percentBase', viewport.width);
      return percentBaseToPx(lenValue, base);
    }
    case 'vw': return percentBaseToPx(lenValue, viewport.width);
    case 'vh': return percentBaseToPx(lenValue, viewport.height);
    case 'calc': {
      const res = evaluateCalc(len.expression, snapshotLengthCtx(ctx, {
        parentFontSize,
        rootFontSize,
        viewport,
        percentBase: safeCtxFiniteNumber(ctx, 'percentBase', viewport.width),
      }));
      return res && res.unit === 'px' ? res.value : null;
    }
    case 'auto':
    case 'none':
      return null;
    default:
      return null;
  }
}

/**
 * Split whitespace-separated tokens while respecting parentheses and quotes.
 * @param {string} text
 * @returns {string[]}
 */
export function splitValueTokens(text) {
  if (typeof text !== 'string') return [];
  const tokens = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/**
 * Split a string on a single-character separator at top level only.
 * @param {string} text
 * @param {string} sep
 * @returns {string[]}
 */
export function splitTopLevel(text, sep) {
  if (typeof text !== 'string') return [];
  const out = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

const TRBL_SHORTHANDS = Object.freeze({
  margin: ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'],
  padding: ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'],
  inset: ['top', 'right', 'bottom', 'left'],
  'border-width': ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'],
  'border-radius': ['border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'],
});

const BORDER_STYLE_KEYWORDS = new Set(['none', 'hidden', 'solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset']);
const BORDER_WIDTH_KEYWORDS = new Set(['thin', 'medium', 'thick']);

// Logical longhand/shorthand properties (CSS Logical Properties 1). The
// axis mapping itself depends on `writing-mode`/`direction`, which the
// resolver does not currently compute, so expansion is deferred to
// `expandLogicalShorthand` below with an explicit context.
export const LOGICAL_WROTE_SIDES = Object.freeze([
  'margin-inline', 'margin-inline-start', 'margin-inline-end',
  'margin-block', 'margin-block-start', 'margin-block-end',
  'padding-inline', 'padding-inline-start', 'padding-inline-end',
  'padding-block', 'padding-block-start', 'padding-block-end',
  'inset-inline', 'inset-inline-start', 'inset-inline-end',
  'inset-block', 'inset-block-start', 'inset-block-end',
  'inline-size', 'block-size',
  'min-inline-size', 'max-inline-size', 'min-block-size', 'max-block-size',
  'background-position-inline', 'background-position-block',
]);
export const LOGICAL_SHORTHAND_PROPS = Object.freeze([
  'margin-inline', 'margin-block',
  'padding-inline', 'padding-block',
  'inset-inline', 'inset-block',
]);
export const LOGICAL_LONGHAND_PROPS = Object.freeze([
  'margin-inline-start', 'margin-inline-end',
  'margin-block-start', 'margin-block-end',
  'padding-inline-start', 'padding-inline-end',
  'padding-block-start', 'padding-block-end',
  'inset-inline-start', 'inset-inline-end',
  'inset-block-start', 'inset-block-end',
  'inline-size', 'block-size',
  'min-inline-size', 'max-inline-size', 'min-block-size', 'max-block-size',
]);
export const LOGICAL_BACKGROUND_LONGHANDS = Object.freeze([
  'background-position-x', 'background-position-y',
  'background-position-block', 'background-position-inline',
]);

const LOGICAL_WRITING_MODES = new Set([
  'horizontal-tb', 'vertical-rl', 'vertical-lr', 'sideways-rl', 'sideways-lr',
]);

/**
 * Resolve a logical property to its physical counterpart under a writing
 * context `{ writingMode, direction }` (both optional; defaults
 * `horizontal-tb` / `ltr`). Axis mapping follows CSS Writing Modes 4:
 * the block axis comes solely from `writing-mode` (`horizontal-tb`
 * top-to-bottom; `vertical-rl` and `sideways-rl` right-to-left;
 * `vertical-lr` and `sideways-lr` left-to-right — sideways-* share the
 * vertical-* block flow per §3.2 and differ only in typographic mode)
 * and the inline axis flips with `direction`
 * (`horizontal-tb`: left/right; vertical lines: top/bottom, except
 * `sideways-lr` ltr which starts at the bottom). Unknown writing modes
 * and unknown properties (including already-physical ones) yield null.
 *
 * @param {string} prop kebab-case logical property name
 * @param {{writingMode?:string, direction?:string}} [ctx]
 * @returns {string|null}
 */

export function logicalToPhysical(prop, ctx = {}) {
  if (typeof prop !== 'string') return null;
  const p = prop.trim().toLowerCase();
  const writingModeRaw = String(ctx && ctx.writingMode ? ctx.writingMode : 'horizontal-tb').trim().toLowerCase();
  if (!LOGICAL_WRITING_MODES.has(writingModeRaw)) return null;
  const writingMode = writingModeRaw;
  const direction = String(ctx && ctx.direction ? ctx.direction : 'ltr').trim().toLowerCase();
  const rtl = direction === 'rtl';
  const vertical = writingMode !== 'horizontal-tb';
  // [inline-start, inline-end, block-start, block-end] physical sides.
  // Block axis comes solely from writing-mode (CSS Writing Modes 4 §3.2):
  // horizontal-tb top->bottom; vertical-rl and sideways-rl right->left;
  // vertical-lr and sideways-lr left->right. Sideways-* differs from
  // vertical-* only in inline direction: lines are vertical (top/bottom)
  // with sideways-lr ltr bottom-first. Inline start flips with direction;
  // its axis is horizontal for horizontal-tb, vertical otherwise.
  let sides;
  if (writingMode === 'horizontal-tb') {
    sides = rtl ? ['right', 'left', 'top', 'bottom'] : ['left', 'right', 'top', 'bottom'];
  } else if (writingMode === 'vertical-rl' || writingMode === 'sideways-rl') {
    sides = rtl ? ['bottom', 'top', 'right', 'left'] : ['top', 'bottom', 'right', 'left'];
  } else if (writingMode === 'vertical-lr') {
    sides = rtl ? ['bottom', 'top', 'left', 'right'] : ['top', 'bottom', 'left', 'right'];
  } else {
    // sideways-lr: same block axis as vertical-lr, inline flipped.
    sides = rtl ? ['top', 'bottom', 'left', 'right'] : ['bottom', 'top', 'left', 'right'];
  }
  const [is, ie, bs, be] = sides;
  switch (p) {
    case 'margin-inline-start': return `margin-${is}`;
    case 'margin-inline-end': return `margin-${ie}`;
    case 'margin-block-start': return `margin-${bs}`;
    case 'margin-block-end': return `margin-${be}`;
    case 'padding-inline-start': return `padding-${is}`;
    case 'padding-inline-end': return `padding-${ie}`;
    case 'padding-block-start': return `padding-${bs}`;
    case 'padding-block-end': return `padding-${be}`;
    case 'inset-inline-start': return is;
    case 'inset-inline-end': return ie;
    case 'inset-block-start': return bs;
    case 'inset-block-end': return be;
    case 'inline-size': return vertical ? 'height' : 'width';
    case 'block-size': return vertical ? 'width' : 'height';
    case 'min-inline-size': return vertical ? 'min-height' : 'min-width';
    case 'max-inline-size': return vertical ? 'max-height' : 'max-width';
    case 'min-block-size': return vertical ? 'min-width' : 'min-height';
    case 'max-block-size': return vertical ? 'max-width' : 'max-height';
    case 'background-position-inline': return vertical ? 'background-position-y' : 'background-position-x';
    case 'background-position-block': return vertical ? 'background-position-x' : 'background-position-y';
    default: return null;
  }
}

/**
 * Static longhand list produced by a logical shorthand (`margin-inline`,
 * `padding-block`, `inset-inline`, ...). The physical sides depend on the
 * writing context, so this returns the logical longhand names; callers map
 * each through `logicalToPhysical` with the element's context.
 * @param {string} prop kebab-case property name
 * @returns {string[]}
 */
export function logicalShorthandLonghands(prop) {
  const p = String(prop).trim().toLowerCase();
  switch (p) {
    case 'margin-inline': return ['margin-inline-start', 'margin-inline-end'];
    case 'margin-block': return ['margin-block-start', 'margin-block-end'];
    case 'padding-inline': return ['padding-inline-start', 'padding-inline-end'];
    case 'padding-block': return ['padding-block-start', 'padding-block-end'];
    case 'inset-inline': return ['inset-inline-start', 'inset-inline-end'];
    case 'inset-block': return ['inset-block-start', 'inset-block-end'];
    default: return [p];
  }
}

/**
 * Expand a logical shorthand (`margin-inline`, `padding-block`,
 * `inset-inline`, ...) to physical longhands under a writing context.
 * A single token fills both sides; two tokens map to start/end.
 * Logical longhand props (`margin-inline-start`, ...) map to their single
 * physical counterpart. Returns null for unsupported props, malformed
 * values (0 or >2 tokens, stray `/`), or unresolved `var()`.
 *
 * @param {string} prop kebab-case logical property name
 * @param {string} value declaration value (vars resolved by caller)
 * @param {{writingMode?:string, direction?:string}} [ctx]
 * @returns {Object<string,string>|null}
 */
export function expandLogicalShorthand(prop, value, ctx = {}) {
  if (typeof prop !== 'string' || typeof value !== 'string') return null;
  const p = prop.trim().toLowerCase();
  const v = value.trim();
  if (!v || /var\(/i.test(v)) return null;
  const tokens = splitValueTokens(v);
  if (tokens.length < 1 || tokens.length > 2 || tokens.includes('/')) return null;
  if (LOGICAL_SHORTHAND_PROPS.includes(p)) {
    const [startProp, endProp] = logicalShorthandLonghands(p);
    const startPhysical = logicalToPhysical(startProp, ctx);
    const endPhysical = logicalToPhysical(endProp, ctx);
    if (startPhysical === null || endPhysical === null) return null;
    return {
      [startPhysical]: tokens[0],
      [endPhysical]: tokens.length === 2 ? tokens[1] : tokens[0],
    };
  }
  if (LOGICAL_LONGHAND_PROPS.includes(p)) {
    if (tokens.length !== 1) return null;
    const physical = logicalToPhysical(p, ctx);
    return physical === null ? null : { [physical]: tokens[0] };
  }
  return null;
}

/**
 * Test whether a property name is a CSS logical property handled by
 * `logicalToPhysical` / `expandLogicalShorthand`.
 * @param {string} prop kebab-case property name
 * @returns {boolean}
 */
export function isLogicalProperty(prop) {
  return LOGICAL_WROTE_SIDES.includes(String(prop).trim().toLowerCase());
}

const shorthandLonghandsCache = new Map();
const SHORTHAND_LONGHANDS_CACHE_LIMIT = 512;

/**
 * Static list of longhand property names produced by a shorthand (or `[prop]`
 * for a longhand). Used for `initial` / `unset` resets.
 * @param {string} prop kebab-case property name
 * @returns {string[]}
 */
export function shorthandLonghands(prop) {
  const key = String(prop).toLowerCase();
  const hit = shorthandLonghandsCache.get(key);
  if (hit !== undefined) return hit.slice();
  const result = shorthandLonghandsUncached(key);
  if (shorthandLonghandsCache.size >= SHORTHAND_LONGHANDS_CACHE_LIMIT) shorthandLonghandsCache.clear();
  shorthandLonghandsCache.set(key, result);
  return result.slice();
}

function shorthandLonghandsUncached(p) {
  if (LOGICAL_SHORTHAND_PROPS.includes(p)) return logicalShorthandLonghands(p);
  if (TRBL_SHORTHANDS[p]) return TRBL_SHORTHANDS[p].slice();
  if (p === 'border' || p === 'border-top' || p === 'border-right' || p === 'border-bottom' || p === 'border-left') {
    const sides = p === 'border' ? ['top', 'right', 'bottom', 'left'] : [p.slice('border-'.length)];
    const out = [];
    for (const side of sides) out.push(`border-${side}-width`, `border-${side}-style`, `border-${side}-color`);
    return out;
  }
  if (p === 'flex') return ['flex-grow', 'flex-shrink', 'flex-basis'];
  if (p === 'gap' || p === 'grid-gap') return ['row-gap', 'column-gap'];
  if (p === 'overflow') return ['overflow-x', 'overflow-y'];
  if (p === 'font') return ['font-style', 'font-weight', 'font-size', 'line-height', 'font-family'];
  if (p === 'background') return [
    'background-image', 'background-position', 'background-size',
    'background-repeat', 'background-attachment', 'background-origin',
    'background-clip', 'background-color',
  ];
  if (p === 'text-stroke') return ['text-stroke-width', 'text-stroke-color'];
  if (p === 'place-items') return ['align-items', 'justify-items'];
  if (p === 'place-self') return ['align-self', 'justify-self'];
  if (p === 'grid-column') return ['grid-column-start', 'grid-column-end'];
  if (p === 'grid-row') return ['grid-row-start', 'grid-row-end'];
  if (p === 'grid-area') return ['grid-row-start', 'grid-column-start', 'grid-row-end', 'grid-column-end'];
  if (p === 'grid-template') return ['grid-template-rows', 'grid-template-columns'];
  if (p === 'animation') return ANIMATION_LONGHAND_PROPS.slice();
  if (p === 'transition') return TRANSITION_LONGHAND_PROPS.slice();
  return [p];
}

function expandTrbl(p, value) {
  const tokens = splitValueTokens(value);
  if (tokens.length < 1 || tokens.length > 4) return null;
  if (tokens.includes('/')) return null;
  let t;
  let r;
  let b;
  let l;
  if (tokens.length === 1) [t, r, b, l] = [tokens[0], tokens[0], tokens[0], tokens[0]];
  else if (tokens.length === 2) [t, r, b, l] = [tokens[0], tokens[1], tokens[0], tokens[1]];
  else if (tokens.length === 3) [t, r, b, l] = [tokens[0], tokens[1], tokens[2], tokens[1]];
  else [t, r, b, l] = tokens;
  const keys = TRBL_SHORTHANDS[p];
  return { [keys[0]]: t, [keys[1]]: r, [keys[2]]: b, [keys[3]]: l };
}

/**
 * Parse a CSS `flex-basis` value into a normalized form compatible with the
 * air-layout `options.getFlexBasis(node)` contract:
 *   - `'auto'` / `'content'` keyword strings (returned verbatim, lowercased);
 *   - `{ unit: 'px'|'%'|'em'|'rem'|'ch'|'vw'|'vh', value: number }` for a plain
 *     length (unitless zero maps to px);
 *   - `{ unit: 'calc', value: 0, expression }` for a `calc()/clamp()/min()/max()`
 *     expression (kept symbolic; resolve with `evaluateCalc` / `resolveLength`).
 * Negative lengths, `none`, malformed math and multi-token values yield null
 * so the cascade can ignore the declaration. Math expressions that are
 * provably negative in every context are rejected here; expressions whose
 * sign depends on the resolve context (`calc(50% - 2000px)`) are kept
 * symbolic for the caller to evaluate and reject before use (the resolver
 * ignores declarations that evaluate negative in the element's own context).
 * `var()` is not resolved here; callers run `resolveVars` first.
 *
 * @param {string} text
 * @returns {string|object|null}
 */
export function parseFlexBasis(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const low = trimmed.toLowerCase();
  if (low === 'auto' || low === 'content') return low;
  const len = parseLength(trimmed);
  if (!len || len.unit === 'auto' || len.unit === 'none') return null;
  if (len.unit === 'calc') {
    const check = checkMathExpression(len.expression);
    if (!check.valid || check.provablyNegative) return null;
    return { unit: 'calc', value: 0, expression: len.expression };
  }
  if (!(len.value >= 0)) return null;
  return { unit: len.unit, value: len.value };
}

function flexFactorValue(text) {
  const s = String(text).trim();
  if (!isNumberToken(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? s : null;
}

function expandFlex(value) {
  const lower = value.trim().toLowerCase();
  if (lower === 'none') return { 'flex-grow': '0', 'flex-shrink': '0', 'flex-basis': 'auto' };
  if (lower === 'auto') return { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': 'auto' };
  if (lower === 'initial') return { 'flex-grow': '0', 'flex-shrink': '1', 'flex-basis': 'auto' };
  const tokens = splitValueTokens(value);
  if (tokens.length === 1) {
    const grow = flexFactorValue(tokens[0]);
    if (grow !== null) return { 'flex-grow': grow, 'flex-shrink': '1', 'flex-basis': '0%' };
    if (parseFlexBasis(tokens[0]) !== null) return { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': tokens[0] };
    return null;
  }
  if (tokens.length === 2) {
    const grow = flexFactorValue(tokens[0]);
    if (grow === null) return null;
    const shrink = flexFactorValue(tokens[1]);
    if (shrink !== null) return { 'flex-grow': grow, 'flex-shrink': shrink, 'flex-basis': '0%' };
    if (parseFlexBasis(tokens[1]) !== null) return { 'flex-grow': grow, 'flex-shrink': '1', 'flex-basis': tokens[1] };
    return null;
  }
  if (tokens.length === 3) {
    const grow = flexFactorValue(tokens[0]);
    const shrink = flexFactorValue(tokens[1]);
    if (grow === null || shrink === null) return null;
    if (parseFlexBasis(tokens[2]) !== null) {
      return { 'flex-grow': grow, 'flex-shrink': shrink, 'flex-basis': tokens[2] };
    }
    return null;
  }
  return null;
}

function expandBorder(prop, value) {
  const tokens = splitValueTokens(value);
  if (tokens.length < 1 || tokens.length > 3) return null;
  let width = 'medium';
  let style = 'none';
  let color = 'currentcolor';
  let hasWidth = false;
  let hasStyle = false;
  let hasColor = false;
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (BORDER_STYLE_KEYWORDS.has(low)) {
      if (hasStyle) return null;
      style = tok;
      hasStyle = true;
      continue;
    }
    if (BORDER_WIDTH_KEYWORDS.has(low)) {
      if (hasWidth) return null;
      width = tok;
      hasWidth = true;
      continue;
    }
    const len = parseLength(tok);
    if (len && len.unit !== 'auto' && len.unit !== 'none') {
      if (hasWidth) return null;
      width = tok;
      hasWidth = true;
      continue;
    }
    if (low === 'currentcolor' || parseColor(tok) !== null) {
      if (hasColor) return null;
      color = tok;
      hasColor = true;
      continue;
    }
    return null;
  }
  const sideMatch = /^border(?:-(top|right|bottom|left))?$/.exec(prop);
  const sides = sideMatch && sideMatch[1] ? [sideMatch[1]] : ['top', 'right', 'bottom', 'left'];
  const out = {};
  for (const side of sides) {
    out[`border-${side}-width`] = width;
    out[`border-${side}-style`] = style;
    out[`border-${side}-color`] = color;
  }
  return out;
}

const FONT_SIZE_TOKEN_RE = /(?:^|\s)((?:[+-]?(?:\d+\.?\d*|\.\d+)(?:px|em|rem|ch|%|pt|vw|vh))|xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger)(?:\s*\/\s*(\S+))?/i;
const SYSTEM_FONT_RE = /^(caption|icon|menu|message-box|small-caption|status-bar)$/i;

function expandFont(value) {
  const s = value.trim();
  if (!s) return null;
  if (SYSTEM_FONT_RE.test(s)) return null;
  const m = FONT_SIZE_TOKEN_RE.exec(s);
  if (!m) return null;
  const prefix = s.slice(0, m.index).trim();
  const size = m[1];
  const lineHeight = m[2] || null;
  const family = s.slice(m.index + m[0].length).trim();
  if (!family) return null;
  const out = { 'font-style': 'normal', 'font-size': size };
  if (lineHeight) out['line-height'] = lineHeight;
  if (prefix) {
    const tokens = splitValueTokens(prefix);
    for (let ti = 0; ti < tokens.length; ti += 1) {
      const tok = tokens[ti];
      const low = tok.toLowerCase();
      if (low === 'italic' || low === 'oblique') {
        out['font-style'] = low;
        if (low === 'oblique' && ti + 1 < tokens.length && parseAngleDegrees(tokens[ti + 1]) !== null) ti += 1;
      } else if (low === 'bold' || low === 'bolder' || low === 'lighter') {
        out['font-weight'] = low;
      } else if (/^[1-9]00$/.test(low)) {
        out['font-weight'] = low;
      } else if (low === 'normal' || low === 'small-caps') {
        // accepted, no modeled slot
      } else {
        return null;
      }
    }
  }
  out['font-family'] = family;
  return out;
}

const GRADIENT_FUNCTION_START_RE = /^(?:-(?:webkit|moz|ms)-)?(?:repeating-)?(?:linear|radial|conic)-gradient\(/i;

const BG_REPEAT_KEYWORDS = new Set(['repeat', 'no-repeat', 'repeat-x', 'repeat-y', 'round', 'space']);
const BG_ATTACHMENT_KEYWORDS = new Set(['scroll', 'fixed', 'local']);
const BG_BOX_KEYWORDS = new Set(['padding-box', 'border-box', 'content-box', 'text']);
const BG_POSITION_KEYWORDS = new Set(['left', 'right', 'top', 'bottom', 'center']);

function isBackgroundPositionLengthToken(tok) {
  const len = parseLength(tok);
  if (!len || len.unit === 'auto' || len.unit === 'none') return false;
  if (len.unit === 'calc') return checkMathExpression(len.expression).valid;
  return true;
}

// Parse one <background-position> token sequence (1-4 tokens, CSS Backgrounds
// 3 § position). Returns the canonical position text (edge+offset pairs joined
// with single spaces, bare-edge 3-value forms normalized to `edge offset` per
// axis) or null. Lone `center` stays `center`; two-token forms collapse through
// the same keyword/length axis rules as parseObjectPosition.
function parseBackgroundPositionText(tokens) {
  if (!Array.isArray(tokens) || tokens.length < 1 || tokens.length > 4) return null;
  const classify = (tok) => {
    const low = tok.trim().toLowerCase();
    if (BG_POSITION_KEYWORDS.has(low)) {
      const axis = low === 'left' || low === 'right' ? 'h' : (low === 'top' || low === 'bottom' ? 'v' : 'both');
      return { kind: 'keyword', value: low, axis, text: low };
    }
    if (isBackgroundPositionLengthToken(tok)) return { kind: 'length', axis: 'both', text: tok.trim() };
    return null;
  };
  if (tokens.length <= 2) {
    const items = tokens.map(classify);
    if (items.some((it) => it === null)) return null;
    if (items.length === 1) {
      const it = items[0];
      return it.axis === 'v' ? `center ${it.text}` : `${it.text} center`;
    }
    let [a, b] = items;
    if (a.axis === 'v' && (b.axis === 'h' || (b.kind === 'keyword' && b.value === 'center'))) [a, b] = [b, a];
    else if (a.kind === 'keyword' && a.value === 'center' && b.axis === 'h') [a, b] = [b, a];
    if (a.axis === 'v' || b.axis === 'h') return null;
    if (a.axis === 'h' && b.axis === 'h') return null;
    if (a.axis === 'v' && b.axis === 'v') return null;
    return `${a.text} ${b.text}`;
  }
  // 3/4-value form: edge-keyword [+ offset] pairs; `center` never takes an
  // offset and fills the axis the paired edge keyword does not occupy.
  let x = null;
  let y = null;
  let centers = 0;
  let i = 0;
  while (i < tokens.length) {
    const kw = classify(tokens[i]);
    if (kw === null || kw.kind !== 'keyword') return null;
    if (kw.value === 'center') {
      centers += 1;
      i += 1;
      continue;
    }
    const isX = kw.axis === 'h';
    let itemText = kw.text;
    let consumed = 1;
    if (i + 1 < tokens.length) {
      const maybeOff = classify(tokens[i + 1]);
      if (maybeOff !== null && maybeOff.kind === 'length') {
        itemText = `${kw.text} ${maybeOff.text}`;
        consumed = 2;
      }
    }
    if (isX) {
      if (x !== null) return null;
      x = itemText;
    } else {
      if (y !== null) return null;
      y = itemText;
    }
    i += consumed;
  }
  if (centers > 0) {
    if (centers !== 1) return null;
    if (x === null && y !== null) x = 'center';
    else if (y === null && x !== null) y = 'center';
    else return null;
  }
  if (x === null || y === null) return null;
  return `${x} ${y}`;
}

// Parse one <background-size> token sequence: `auto`, `cover`, `contain`, or
// one/two length-percentage/`auto` values. Returns canonical text or null.
function parseBackgroundSizeText(tokens) {
  if (!Array.isArray(tokens) || tokens.length < 1 || tokens.length > 2) return null;
  const lows = tokens.map((t) => t.trim().toLowerCase());
  if (lows.length === 1 && (lows[0] === 'cover' || lows[0] === 'contain')) return lows[0];
  const ok = (tok, low) => {
    if (low === 'auto') return true;
    if (low === 'cover' || low === 'contain') return false;
    return isBackgroundPositionLengthToken(tok);
  };
  for (let idx = 0; idx < tokens.length; idx += 1) {
    if (!ok(tokens[idx], lows[idx])) return null;
  }
  return tokens.map((t, idx) => (lows[idx] === 'auto' ? 'auto' : t.trim())).join(' ');
}

/**
 * Parse a `background-position` value (comma-separated layers) into canonical
 * position text per layer (edge+offset pairs joined by single spaces; missing
 * axis defaults to `center`). Returns null for invalid tokens, malformed
 * math, same-axis conflicts, or >4 components per layer. Accepts
 * keyword/length-percentage forms including 3/4-value edge+offset syntax.
 *
 * @param {string} text
 * @returns {string|null}
 */
export function parseBackgroundPosition(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const layers = splitTopLevel(text.trim(), ',');
  if (layers.length === 0) return null;
  const out = [];
  for (const layer of layers) {
    const tokens = splitValueTokens(layer.trim());
    const parsed = parseBackgroundPositionText(tokens);
    if (parsed === null) return null;
    out.push(parsed);
  }
  return out.join(', ');
}

/**
 * Parse a `background-size` value (comma-separated layers) into canonical
 * size text per layer. Each layer is `auto`, `cover`, `contain`, or one/two
 * length-percentage/`auto` values. Returns null for invalid tokens or
 * malformed math.
 *
 * @param {string} text
 * @returns {string|null}
 */
export function parseBackgroundSize(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const layers = splitTopLevel(text.trim(), ',');
  if (layers.length === 0) return null;
  const out = [];
  for (const layer of layers) {
    const tokens = splitValueTokens(layer.trim());
    const parsed = parseBackgroundSizeText(tokens);
    if (parsed === null) return null;
    out.push(parsed);
  }
  return out.join(', ');
}

function splitBackgroundLayerSlash(layerText) {
  const cuts = [];
  let depth = 0;
  let quote = null;
  for (let idx = 0; idx < layerText.length; idx += 1) {
    const c = layerText[idx];
    if (quote) {
      if (c === '\\') idx += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === '/' && depth === 0) cuts.push(idx);
  }
  if (cuts.length === 0) return { head: layerText, sizeText: null };
  if (cuts.length > 1) return null;
  return {
    head: layerText.slice(0, cuts[0]),
    sizeText: layerText.slice(cuts[0] + 1),
  };
}

function expandBackground(value) {
  const layerTexts = splitTopLevel(value, ',');
  if (layerTexts.length === 0) return null;
  let color = null;
  const images = [];
  const positions = [];
  const sizes = [];
  const repeats = [];
  const attachments = [];
  const origins = [];
  const clips = [];
  let sawNone = false;
  for (let layerIndex = 0; layerIndex < layerTexts.length; layerIndex += 1) {
    const layerText = layerTexts[layerIndex].trim();
    if (!layerText) return null;
    const split = splitBackgroundLayerSlash(layerText);
    if (split === null) return null;
    const isFinalLayer = layerIndex === layerTexts.length - 1;
    let tokens = splitValueTokens(split.head);
    let sizeText = null;
    let positionTokens = [];
    let afterLeading = [];
    if (split.sizeText !== null) {
      const sizeTokensRaw = splitValueTokens(split.sizeText);
      // Size tokens are the first 1-2 tokens after `/`; the rest belongs to
      // the layer tail (repeat/attachment/box/color).
      let sizeCount = 0;
      if (sizeTokensRaw.length >= 1) {
        const firstLow = sizeTokensRaw[0].toLowerCase();
        if (firstLow === 'cover' || firstLow === 'contain') sizeCount = 1;
        else if (sizeTokensRaw.length >= 2) {
          const second = sizeTokensRaw[1];
          const secondLow = second.toLowerCase();
          if (secondLow === 'auto' || isBackgroundPositionLengthToken(second)) sizeCount = 2;
          else sizeCount = 1;
        } else sizeCount = 1;
      }
      if (sizeCount === 0) return null;
      sizeText = parseBackgroundSizeText(sizeTokensRaw.slice(0, sizeCount));
      if (sizeText === null) return null;
      afterLeading = sizeTokensRaw.slice(sizeCount);
      // Position tokens precede the slash; see the head scan below.
    }
    let layerImage = null;
    let layerColor = null;
    let layerRepeat = null;
    let layerAttachment = null;
    const layerBoxes = [];
    let tokensConsumed = false;
    const consumeOther = (tok) => {
      const low = tok.toLowerCase();
      if (low === 'none') {
        sawNone = true;
        return true;
      }
      if (/^url\(/i.test(tok) || GRADIENT_FUNCTION_START_RE.test(tok)) {
        if (layerImage !== null) return false;
        layerImage = tok;
        return true;
      }
      if (low === 'currentcolor' || parseColor(tok) !== null) {
        if (layerColor !== null) return false;
        if (!isFinalLayer) return false;
        layerColor = tok;
        return true;
      }
      if (BG_REPEAT_KEYWORDS.has(low)) {
        if (layerRepeat !== null) return false;
        layerRepeat = low;
        return true;
      }
      if (BG_ATTACHMENT_KEYWORDS.has(low)) {
        if (layerAttachment !== null) return false;
        layerAttachment = low;
        return true;
      }
      if (BG_BOX_KEYWORDS.has(low)) {
        layerBoxes.push(low);
        return true;
      }
      return false;
    };
    // Head tokens: image / color / repeat / attachment / box are consumed in
    // place; position keywords/lengths accumulate for the position parse.
    for (const tok of tokens) {
      const low = tok.toLowerCase();
      if (BG_POSITION_KEYWORDS.has(low) || isBackgroundPositionLengthToken(tok)) {
        if (consumeOther(tok)) continue;
        positionTokens.push(tok);
        tokensConsumed = true;
        continue;
      }
      if (!consumeOther(tok)) {
        // Unknown tokens keep the legacy lenient behavior only when they are
        // plain keywords (repeat/position/size/attachment/box text the old
        // expander ignored). Recognized background keywords that failed
        // consumeOther above (duplicates, non-final color) are invalid.
        if (BG_REPEAT_KEYWORDS.has(low) || BG_ATTACHMENT_KEYWORDS.has(low) || BG_BOX_KEYWORDS.has(low)
          || low === 'currentcolor' || parseColor(tok) !== null) return null;
        if (/^[a-z-]+$/i.test(tok)) continue;
        return null;
      }
      tokensConsumed = true;
    }
    // Tail tokens after the size: repeat/attachment/box/color (position is
    // not legal after the slash size).
    for (const tok of afterLeading) {
      if (!consumeOther(tok)) {
        const low = tok.toLowerCase();
        if (/^[a-z-]+$/i.test(tok) && !BG_POSITION_KEYWORDS.has(low)) continue;
        return null;
      }
    }
    if (layerBoxes.length > 2) return null;
    // A color-only final layer (or a color-only single layer) contributes
    // just the background color; its other longhands stay at their initial
    // values and do not add an image-layer entry.
    if (layerImage === null && layerColor !== null && !sawNone) {
      if (color === null) color = layerColor;
      continue;
    }
    let layerPosition = '0% 0%';
    if (positionTokens.length > 0) {
      layerPosition = parseBackgroundPositionText(positionTokens);
      if (layerPosition === null) return null;
    }
    if (split.sizeText !== null && positionTokens.length === 0) return null;
    images.push(layerImage !== null ? layerImage : 'none');
    positions.push(layerPosition);
    sizes.push(sizeText !== null ? sizeText : 'auto');
    repeats.push(layerRepeat !== null ? layerRepeat : 'repeat');
    attachments.push(layerAttachment !== null ? layerAttachment : 'scroll');
    origins.push(layerBoxes.length >= 1 ? layerBoxes[0] : 'padding-box');
    clips.push(layerBoxes.length >= 2 ? layerBoxes[1] : (layerBoxes.length >= 1 ? layerBoxes[0] : 'border-box'));
    if (layerColor !== null) color = layerColor;
    void tokensConsumed;
  }
  if (images.length === 0) {
    images.push('none');
    positions.push('0% 0%');
    sizes.push('auto');
    repeats.push('repeat');
    attachments.push('scroll');
    origins.push('padding-box');
    clips.push('border-box');
  }
  const hasImage = images.some((img) => img !== 'none');
  if (color === null && !hasImage && !sawNone) return null;
  return {
    'background-image': images.join(', '),
    'background-position': positions.join(', '),
    'background-size': sizes.join(', '),
    'background-repeat': repeats.join(', '),
    'background-attachment': attachments.join(', '),
    'background-origin': origins.join(', '),
    'background-clip': clips.join(', '),
    'background-color': color !== null ? color : 'transparent',
  };
}

function expandTextStroke(value) {
  const tokens = splitValueTokens(value);
  if (tokens.length < 1 || tokens.length > 2) return null;
  let width = null;
  let color = null;
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === 'currentcolor') {
      if (color !== null) return null;
      color = tok;
      continue;
    }
    const parsedColor = parseColor(tok, null);
    if (parsedColor !== null) {
      if (color !== null) return null;
      color = tok;
      continue;
    }
    if (width !== null) return null;
    const len = parseLength(tok);
    if (!len || len.unit === 'auto' || len.unit === 'none' || len.unit === '%') return null;
    if (len.unit === 'calc') {
      const check = checkMathExpression(len.expression);
      if (!check.valid || check.provablyNegative) return null;
    } else if (!(len.value >= 0)) {
      return null;
    }
    width = tok;
  }
  if (width === null && color === null) return null;
  return {
    'text-stroke-width': width !== null ? width : '0',
    'text-stroke-color': color !== null ? color : 'currentcolor',
  };
}

const expandShorthandCache = new Map();
const EXPAND_SHORTHAND_CACHE_LIMIT = 1024;

/**
 * Expand a supported CSS shorthand into a kebab-case longhand map.
 * Unsupported shorthands and unresolved `var()` return null so the
 * cascade can ignore the declaration (or resolve vars first and retry).
 * `calc()/clamp()/min()/max()` tokens are accepted and resolved later by the
 * resolver against the computed context.
 *
 * Supported: margin, padding, inset, border-width, border-radius (no `/`),
 * border + border-top/right/bottom/left (width style color), flex (none/auto/
 * single/two/three values), font (style weight size/line-height family),
 * gap (1-2), background (comma-separated layers: image position/size repeat
 * attachment origin/clip box + final color), text-stroke
 * (width + color), overflow (1-2), animation / transition (comma-separated
 * records serialized into per-longhand comma lists; see
 * `serializeAnimationShorthand` / `serializeTransitionShorthand`).
 * Logical `margin-inline`/`padding-block`/`inset-inline` (and their longhands)
 * are handled by `expandLogicalShorthand`, not here, because the physical
 * mapping needs the element's `writingMode`/`direction` context.
 *
 * @param {string} prop
 * @param {string} value
 * @returns {Object<string,string>|null}
 */
export function expandShorthand(prop, value) {
  if (typeof prop !== 'string' || typeof value !== 'string') return null;
  const key = prop + '\u0001' + value;
  const hit = expandShorthandCache.get(key);
  if (hit !== undefined) return hit === null ? null : { ...hit };
  const result = expandShorthandUncached(prop, value);
  if (expandShorthandCache.size >= EXPAND_SHORTHAND_CACHE_LIMIT) expandShorthandCache.clear();
  expandShorthandCache.set(key, result);
  return result === null ? null : { ...result };
}

function expandShorthandUncached(prop, value) {
  const p = prop.trim().toLowerCase();
  const v = value.trim();
  if (!v) return null;
  if (/var\(/i.test(v)) return null;
  if (LOGICAL_SHORTHAND_PROPS.includes(p)) {
    // Default writing context (horizontal-tb / ltr); resolve with the
    // element's actual `writing-mode`/`direction` via expandLogicalShorthand
    // when available (see the resolver wiring note in the module tests).
    return expandLogicalShorthand(p, v, {});
  }
  if (TRBL_SHORTHANDS[p]) return expandTrbl(p, v);
  if (p === 'flex') return expandFlex(v);
  if (p === 'gap' || p === 'grid-gap') return expandGap(v);
  if (p === 'overflow') {
    const tokens = splitValueTokens(v);
    if (tokens.length < 1 || tokens.length > 2) return null;
    return { 'overflow-x': tokens[0], 'overflow-y': tokens.length === 2 ? tokens[1] : tokens[0] };
  }
  if (p === 'border' || p === 'border-top' || p === 'border-right' || p === 'border-bottom' || p === 'border-left') {
    return expandBorder(p, v);
  }
  if (p === 'font') return expandFont(v);
  if (p === 'background') return expandBackground(v);
  if (p === 'text-stroke') return expandTextStroke(v);
  if (p === 'place-items' || p === 'place-self') return expandPlace(p, v);
  if (p === 'grid-column' || p === 'grid-row') return expandGridLineShorthand(p, v);
  if (p === 'grid-area') return expandGridArea(v);
  if (p === 'grid-template') return expandGridTemplate(v);
  if (p === 'animation') return expandAnimationShorthand(v);
  if (p === 'transition') return expandTransitionShorthand(v);
  return null;
}

export const SHORTHAND_PROPS = Object.freeze([
  'margin',
  'padding',
  'inset',
  'margin-inline',
  'margin-block',
  'padding-inline',
  'padding-block',
  'inset-inline',
  'inset-block',
  'border-width',
  'border-radius',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'flex',
  'font',
  'gap',
  'grid-gap',
  'background',
  'text-stroke',
  'overflow',
  'place-items',
  'place-self',
  'grid-column',
  'grid-row',
  'grid-area',
  'grid-template',
  'animation',
  'transition',
]);

const SHORTHAND_SET = new Set(SHORTHAND_PROPS);

/**
 * @param {string} prop kebab-case property name
 * @returns {boolean}
 */
export function isShorthand(prop) {
  if (typeof prop === 'string') {
    if (SHORTHAND_SET.has(prop)) return true;
    const lower = prop.toLowerCase();
    return lower !== prop && SHORTHAND_SET.has(lower);
  }
  return SHORTHAND_SET.has(String(prop).toLowerCase());
}

function findVarEnd(text, start) {
  // start points at the index right after `var(`
  let depth = 1;
  let quote = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Resolve CSS `var(--name, fallback)` references in a declaration value.
 *
 * `lookup(name)` receives the custom property name (including leading `--`)
 * and returns its raw value string (which may itself contain `var()`), or
 * undefined when the custom property is missing. Missing properties use the
 * inline fallback; nested `var()` in fallbacks and in custom property values
 * are resolved recursively. Cycles and resolution chains deeper than
 * `options.maxDepth` (default 10) yield null, signaling the declaration is
 * invalid so the caller falls back to inherited/default values.
 *
 * @param {string} text
 * @param {(name: string) => string|undefined|null} lookup
 * @param {{maxDepth?: number}} [options]
 * @returns {string|null}
 */
export function resolveVars(text, lookup, options = {}) {
  if (typeof text !== 'string' || typeof lookup !== 'function') return null;
  const maxDepth = options.maxDepth === undefined ? VAR_MAX_DEPTH : options.maxDepth;
  if (maxDepth < 0) return null;
  // No `var(` substring means the scan below would copy the input verbatim.
  if (text.indexOf('var(') < 0) return text;
  const resolveString = (input, depth, active) => {
    if (depth > maxDepth) return null;
    let out = '';
    let i = 0;
    while (i < input.length) {
      const idx = input.indexOf('var(', i);
      if (idx < 0) {
        out += input.slice(i);
        break;
      }
      const before = input[idx - 1];
      if (before && /[A-Za-z0-9_-]/.test(before)) {
        out += input.slice(i, idx + 4);
        i = idx + 4;
        continue;
      }
      out += input.slice(i, idx);
      const close = findVarEnd(input, idx + 4);
      if (close < 0) return null;
      const inner = input.slice(idx + 4, close);
      let name = inner;
      let fallback = null;
      let depthParen = 0;
      let quote = null;
      for (let k = 0; k < inner.length; k++) {
        const ch = inner[k];
        if (quote) {
          if (ch === '\\') {
            k += 1;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          continue;
        }
        if (ch === '(') depthParen += 1;
        else if (ch === ')') depthParen -= 1;
        else if (ch === ',' && depthParen === 0) {
          name = inner.slice(0, k);
          fallback = inner.slice(k + 1);
          break;
        }
      }
      name = name.trim();
      if (!/^--[A-Za-z0-9_-]+$/.test(name)) return null;
      const raw = lookup(name);
      let replacement;
      if (raw === undefined || raw === null) {
        if (fallback === null) return null;
        replacement = resolveString(fallback.trim(), depth + 1, active);
      } else {
        if (active.has(name)) return null;
        active.add(name);
        replacement = resolveString(String(raw), depth + 1, active);
        active.delete(name);
      }
      if (replacement === null) return null;
      out += replacement;
      i = close + 1;
    }
    return out;
  };
  return resolveString(text, 0, new Set());
}

/**
 * Parse a comma-separated box/text shadow list.
 * Each layer is `{ offsetX, offsetY, blur, spread, color, inset }` with numeric
 * px lengths and normalized color floats. `none` yields `[]`; malformed or
 * non-px lengths without `lengthCtx` yield null.
 *
 * @param {string} text
 * @param {{currentColor?:{r:number,g:number,b:number,a:number}, lengthCtx?:object}} [opts]
 * @returns {Array<object>|null}
 */
export function parseShadowList(text, opts = {}) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!s) return null;
  if (s.toLowerCase() === 'none') return [];
  const fallbackColor = opts.currentColor || { r: 0, g: 0, b: 0, a: 1 };
  const parts = splitTopLevel(s, ',');
  const layers = [];
  for (const part of parts) {
    const tokens = splitValueTokens(part.trim());
    if (tokens.length < 2) return null;
    const lengths = [];
    let color = null;
    let inset = false;
    for (const tok of tokens) {
      const low = tok.toLowerCase();
      if (low === 'inset') {
        if (inset) return null;
        inset = true;
        continue;
      }
      if (low === 'currentcolor') {
        if (color) return null;
        color = { ...fallbackColor };
        continue;
      }
      const c = parseColor(tok, fallbackColor);
      if (c) {
        if (color) return null;
        color = c;
        continue;
      }
      const len = parseLength(tok);
      if (len && len.unit !== 'auto' && len.unit !== 'none') {
        lengths.push(len);
        continue;
      }
      return null;
    }
    if (lengths.length < 2 || lengths.length > 4) return null;
    const numbers = [];
    for (const len of lengths) {
      if (len.unit === 'px') {
        numbers.push(len.value);
        continue;
      }
      if (!opts.lengthCtx) return null;
      const px = resolveLength(len, opts.lengthCtx);
      if (px === null) return null;
      numbers.push(px);
    }
    layers.push({
      offsetX: numbers[0],
      offsetY: numbers[1],
      blur: numbers.length > 2 ? numbers[2] : 0,
      spread: numbers.length > 3 ? numbers[3] : 0,
      color: color || { ...fallbackColor },
      inset,
    });
  }
  return layers;
}

function parseGradientColorStopToken(tok, fallbackColor) {
  if (tok.toLowerCase() === 'currentcolor') return { ...fallbackColor };
  return parseColor(tok, fallbackColor);
}

function isMathFunctionToken(tok) {
  return /^(?:calc|clamp|min|max)\(/i.test(tok);
}

function parseGradientPositionToken(tok, type) {
  if (tok.endsWith('%') && isNumberToken(tok.slice(0, -1))) {
    return { position: Number(tok.slice(0, -1)) / 100 };
  }
  if (tok === '0') return { position: 0 };
  if (type === 'conic') {
    const deg = parseAngleDegrees(tok);
    if (deg !== null) return { position: deg / 360 };
  }
  const len = parseLength(tok);
  if (len && (len.unit === 'px' || len.unit === 'em' || len.unit === 'rem' || len.unit === 'ch' || len.unit === 'vw' || len.unit === 'vh')) {
    return { position: null, length: { value: len.value, unit: len.unit } };
  }
  if (len && len.unit === 'calc' && isMathFunctionToken(tok) && checkMathExpression(len.expression).valid) {
    return { position: null, length: { value: 0, unit: 'calc', expression: len.expression } };
  }
  return null;
}

/**
 * Parse a `linear-gradient()` / `radial-gradient()` / `conic-gradient()` string
 * (optionally prefixed with `-webkit-` / `-moz-` / `-ms-`, and optionally
 * `repeating-`). Returns `{ type, angle?, descriptor?, stops: [{ color, position, length? }] }`
 * where `position` is a 0..1 fraction or null when omitted. Non-percentage length
 * positions (`0 1px`, `transparent 1px 3px`, ...) keep `position: null` and carry
 * `length: { value, unit }` so pixel-period repeating gradients stay representable.
 * Conic stops accept angle positions (`90deg`, `0.25turn`) normalized to fractions.
 * `calc()/clamp()/min()/max()` stop positions the evaluator can check keep
 * `position: null` and carry `length: { value: 0, unit: 'calc', expression }`.
 * `color-mix(...)` color stops (every interpolation space `parseColor`
 * supports, including polar spaces with a `shorter`/`longer`/`increasing`/
 * `decreasing` + `hue` method; display-p3/xyz mix spaces still yield null)
 * resolve through `parseColor`. Conic gradients return
 * `{ type: 'conic', angle, descriptor, stops }` where `angle` is the `from`
 * angle in degrees (or null) and `descriptor` is the `at ...` position text
 * (or null); the frozen GRAD_REF / shader path has no conic kind, so callers
 * keep conic gradients metadata-only. Repeating functions add `repeating: true`
 * (omitted for non-repeating input so existing shapes stay unchanged).
 *
 * @param {string} text
 * @param {{currentColor?:{r:number,g:number,b:number,a:number}}} [opts]
 * @returns {object|null}
 */
export function parseGradient(text, opts = {}) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  const m = /^(?:-(?:webkit|moz|ms)-)?(repeating-)?(linear|radial|conic)-gradient\((.*)\)$/is.exec(s);
  if (!m) return null;
  const repeating = m[1] !== undefined;
  const type = m[2].toLowerCase();
  const inner = m[3].trim();
  if (!inner) return null;
  const fallbackColor = opts.currentColor || { r: 0, g: 0, b: 0, a: 1 };
  const parts = splitTopLevel(inner, ',');
  let angle = null;
  let descriptor = null;
  let stopStart = 0;
  if (type === 'linear') {
    const first = parts[0].trim();
    const deg = parseAngleDegrees(first);
    const dir = parseDirectionDegrees(first);
    if (deg !== null) {
      angle = deg;
      stopStart = 1;
    } else if (dir !== null) {
      angle = dir;
      stopStart = 1;
    }
  } else if (type === 'radial') {
    const firstTokens = splitValueTokens(parts[0].trim());
    const firstLow = parts[0].trim().toLowerCase();
    const firstColor = firstTokens.length ? parseGradientColorStopToken(firstTokens[0], fallbackColor) : null;
    const firstIsColor = firstLow === 'currentcolor' || (firstTokens.length <= 2 && firstColor !== null && !/gradient|at|circle|ellipse|closest|farthest/.test(firstLow));
    if (!firstIsColor) {
      descriptor = firstLow;
      stopStart = 1;
    }
  } else {
    const first = parts[0].trim();
    const firstTokens = splitValueTokens(first);
    const firstColor = firstTokens.length ? parseGradientColorStopToken(firstTokens[0], fallbackColor) : null;
    const firstIsColor = first.toLowerCase() === 'currentcolor' || (firstColor !== null && !/^from\b/i.test(first) && !/^at\b/i.test(first));
    if (!firstIsColor) {
      const fromMatch = /^from\s+(\S+)\s*(?:\s+([\s\S]+))?$/i.exec(first);
      const atMatch = /^at\s+([\s\S]+)$/i.exec(first);
      let consumedPreamble = false;
      if (atMatch) {
        descriptor = `at ${atMatch[1].trim().toLowerCase().replace(/\s+/g, ' ')}`;
        consumedPreamble = true;
      } else if (fromMatch) {
        const deg = parseAngleDegrees(fromMatch[1]);
        if (deg === null) return null;
        angle = deg;
        consumedPreamble = true;
        if (fromMatch[2] !== undefined) {
          const rest = fromMatch[2].trim();
          const restAt = /^at\s+([\s\S]+)$/i.exec(rest);
          if (!restAt) return null;
          descriptor = `at ${restAt[1].trim().toLowerCase().replace(/\s+/g, ' ')}`;
        }
      }
      if (!consumedPreamble) return null;
      stopStart = 1;
    }
  }
  const stops = [];
  for (let i = stopStart; i < parts.length; i++) {
    const tokens = splitValueTokens(parts[i].trim());
    if (tokens.length === 0) return null;
    let color = null;
    const positions = [];
    for (const tok of tokens) {
      const c = parseGradientColorStopToken(tok, fallbackColor);
      if (c) {
        if (color) return null;
        color = c;
        continue;
      }
      const pos = parseGradientPositionToken(tok, type);
      if (pos) {
        if (positions.length >= 2) return null;
        positions.push(pos);
        continue;
      }
      return null;
    }
    if (!color) return null;
    if (positions.length === 0) stops.push({ color, position: null });
    else {
      for (const pos of positions) {
        const stop = { color: { ...color }, position: pos.position };
        if (pos.length) stop.length = { value: pos.length.value, unit: pos.length.unit, ...(pos.length.expression ? { expression: pos.length.expression } : {}) };
        stops.push(stop);
      }
    }
  }
  if (stops.length < 2) return null;
  if (type === 'linear') {
    return repeating ? { type, repeating: true, angle, stops } : { type, angle, stops };
  }
  if (type === 'conic') {
    return repeating ? { type, repeating: true, angle, descriptor, stops } : { type, angle, descriptor, stops };
  }
  return repeating ? { type, repeating: true, descriptor, stops } : { type, descriptor, stops };
}

function parseUrlFunction(text) {
  const m = /^url\(\s*(.*?)\s*\)$/i.exec(String(text).trim());
  if (!m) return null;
  let inner = m[1].trim();
  if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
    inner = inner.slice(1, -1);
  }
  return inner || null;
}

/**
 * Parse a comma-separated `background-image` layer list into structured metadata.
 * Order is preserved (CSS first layer is topmost). Each layer is either
 * `{ type: 'gradient', gradient }` (gradient shape from `parseGradient`) or
 * `{ type: 'url', url }`. `none` yields `[]`; an empty string, an unknown
 * function, or any invalid layer yields `null` (fail-safe: callers keep the
 * existing single-gradient / single-url behavior untouched).
 *
 * @param {string} text
 * @param {{currentColor?:{r:number,g:number,b:number,a:number}}} [opts]
 * @returns {Array<object>|null}
 */
export function parseBackgroundImageLayers(text, opts = {}) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!s) return null;
  if (s.toLowerCase() === 'none') return [];
  const parts = splitTopLevel(s, ',');
  const layers = [];
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return null;
    if (/^url\(/i.test(part)) {
      const url = parseUrlFunction(part);
      if (url === null) return null;
      layers.push({ type: 'url', url });
      continue;
    }
    if (GRADIENT_FUNCTION_START_RE.test(part)) {
      const gradient = parseGradient(part, opts);
      if (gradient === null) return null;
      layers.push({ type: 'gradient', gradient });
      continue;
    }
    return null;
  }
  return layers;
}

function parseAngleDegrees(text) {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)$/i.exec(String(text).trim());
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  switch (m[2].toLowerCase()) {
    case 'deg': return value;
    case 'rad': return (value * 180) / Math.PI;
    case 'grad': return value * 0.9;
    case 'turn': return value * 360;
    default: return null;
  }
}

function parseDirectionDegrees(text) {
  const norm = String(text).trim().toLowerCase().replace(/\s+/g, ' ');
  switch (norm) {
    case 'to top': return 0;
    case 'to right': return 90;
    case 'to bottom': return 180;
    case 'to left': return 270;
    case 'to top right':
    case 'to right top': return 45;
    case 'to bottom right':
    case 'to right bottom': return 135;
    case 'to bottom left':
    case 'to left bottom': return 225;
    case 'to top left':
    case 'to left top': return 315;
    default: return null;
  }
}

/**
 * Parse a CSS `font-style` value into 'normal' | 'italic' | 'oblique'.
 * `oblique <angle>` normalizes to 'oblique' (the angle has no slot yet);
 * an oblique angle range and any other value yield null.
 *
 * @param {string} text
 * @returns {string|null}
 */
export function parseFontStyle(text) {
  if (typeof text !== 'string') return null;
  const tokens = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 1) {
    return tokens[0] === 'normal' || tokens[0] === 'italic' || tokens[0] === 'oblique' ? tokens[0] : null;
  }
  if (tokens.length === 2 && tokens[0] === 'oblique' && parseAngleDegrees(tokens[1]) !== null) return 'oblique';
  return null;
}

/**
 * Parse a CSS `text-overflow` value (CSS Text 3 §5.2) into its normalized
 * keyword. Grammar (the supported subset):
 *   - exactly one keyword, `clip` or `ellipsis` (ASCII case-insensitive,
 *     surrounding whitespace ignored), optionally followed by a trailing
 *     `!important` flag (declaration-wide, stripped like the air-layout /
 *     air-assembly normalizers).
 *
 * The two-keyword form (end/start edges, e.g. `clip ellipsis`) and string
 * values are outside this subset and yield null, as do empty strings and
 * every non-string input. `clip` is the initial value
 * (`TEXT_OVERFLOW_INITIAL`); the property has no StyleRecord slot (the
 * stride is frozen at 80 words), so consumers carry the keyword in a side
 * record — air-layout reads it through `options.getTextOverflow(node)` /
 * `options.textOverflow` / node style fields and truncates only when the
 * chain declares `ellipsis`. The numeric mapping mirrors the field-mapper
 * `vec-layout` table (`clip: 0`, `ellipsis: 1`): `TEXT_OVERFLOW_CLIP` /
 * `TEXT_OVERFLOW_ELLIPSIS` with `textOverflowToEnum` / `textOverflowFromEnum`.
 *
 * Never throws: hostile getters, Symbols, NaN, huge strings and other
 * non-string inputs fail closed to null.
 *
 * @param {*} text
 * @returns {'clip'|'ellipsis'|null}
 */
export const TEXT_OVERFLOW_CLIP = 0;
export const TEXT_OVERFLOW_ELLIPSIS = 1;
export const TEXT_OVERFLOW_KEYWORDS = Object.freeze(['clip', 'ellipsis']);
export const TEXT_OVERFLOW_INITIAL = 'clip';
export const TEXT_OVERFLOW_PROPS = Object.freeze(['text-overflow']);

const TEXT_OVERFLOW_MAX_TEXT_LENGTH = 4096;

function normalizeTextOverflowToken(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length > TEXT_OVERFLOW_MAX_TEXT_LENGTH) return null;
  let token;
  try {
    token = raw.trim().toLowerCase();
  } catch {
    return null;
  }
  if (token.endsWith('!important')) {
    token = token.slice(0, -10).replace(/[\s\uFEFF]+$/, '');
  }
  return token === 'clip' ? 'clip' : (token === 'ellipsis' ? 'ellipsis' : null);
}

export function parseTextOverflow(text) {
  return normalizeTextOverflowToken(text);
}

/**
 * Map a `text-overflow` keyword to its numeric enum (`clip` 0, `ellipsis` 1),
 * mirroring the field-mapper `vec-layout` table. Case/whitespace/`!important`
 * handling matches `parseTextOverflow`; anything else yields null.
 *
 * @param {*} keyword
 * @returns {number|null}
 */
export function textOverflowToEnum(keyword) {
  const normalized = normalizeTextOverflowToken(keyword);
  if (normalized === 'ellipsis') return TEXT_OVERFLOW_ELLIPSIS;
  if (normalized === 'clip') return TEXT_OVERFLOW_CLIP;
  return null;
}

/**
 * Map a numeric `text-overflow` enum back to its keyword. Only the exact
 * numbers 0 and 1 are accepted (no string coercion); anything else,
 * including NaN, yields null.
 *
 * @param {*} value
 * @returns {'clip'|'ellipsis'|null}
 */
export function textOverflowFromEnum(value) {
  if (value === TEXT_OVERFLOW_CLIP) return 'clip';
  if (value === TEXT_OVERFLOW_ELLIPSIS) return 'ellipsis';
  return null;
}

/**
 * Serialize a parsed `text-overflow` keyword back to declaration text. This
 * is the parser's own normalizer, so serializing a parsed value is the
 * identity and re-parsing a serialized value round-trips.
 *
 * @param {*} keyword
 * @returns {'clip'|'ellipsis'|null}
 */
export function serializeTextOverflow(keyword) {
  return normalizeTextOverflowToken(keyword);
}

/**
 * Validate one `text-overflow` declaration value text (single keyword
 * grammar, same normalization as `parseTextOverflow`). CSS-wide keywords
 * (`inherit` / `initial` / `unset` / …) are the cascade's concern and are
 * not accepted here.
 *
 * @param {*} text
 * @returns {boolean}
 */
export function isValidTextOverflowValue(text) {
  return normalizeTextOverflowToken(text) !== null;
}

function normalizeTextOverflowPropName(prop) {
  if (typeof prop !== 'string') return null;
  let name;
  try {
    name = prop.trim().toLowerCase();
  } catch {
    return null;
  }
  return name === 'text-overflow' || name === 'textoverflow' ? 'text-overflow' : null;
}

/**
 * Validate one `text-overflow` longhand declaration for the resolver's
 * side-table cascade filter: `prop` must name `text-overflow` (kebab-case
 * or camelCase, any case/ surrounding whitespace) and `text` must satisfy
 * `isValidTextOverflowValue`. Never throws on hostile inputs.
 *
 * @param {*} prop
 * @param {*} text
 * @returns {boolean}
 */
export function isValidTextOverflow(prop, text) {
  if (normalizeTextOverflowPropName(prop) === null) return false;
  return isValidTextOverflowValue(text);
}

/**
 * Parse a `text-overflow` longhand declaration by property name (kebab-case
 * or camelCase). Returns the normalized keyword, or null for any other
 * property or an invalid value.
 *
 * @param {*} prop
 * @param {*} text
 * @returns {'clip'|'ellipsis'|null}
 */
export function parseTextOverflowValue(prop, text) {
  if (normalizeTextOverflowPropName(prop) === null) return null;
  return parseTextOverflow(text);
}

/**
 * Side-table validation alias for `text-overflow`, shaped like the table
 * module's `isValidTableStyleValue(prop, text)` so a filter can dispatch to
 * it by property name.
 *
 * @param {*} prop
 * @param {*} text
 * @returns {boolean}
 */
export function isValidSideTableTextOverflowValue(prop, text) {
  return isValidTextOverflow(prop, text);
}

/**
 * CSS `mix-blend-mode` keywords supported by air-composite (`LINEAR_BLEND_ID_BY_MODE`
 * in `src/air-composite/group-layer.mjs`, `normal` id 0 through `luminosity` id 15).
 * The normalized value is the canonical lowercase keyword string, which is exactly
 * what `classifyLayerBlendMode` / `normalizeLayerBlendMode` consume and what
 * `beginGroup` exposes as `mixBlendMode` / `cssBlendMode`. Values without a
 * StyleRecord slot ride the resolver's side-table `effective` map under
 * `'mix-blend-mode'` (kebab-case) and are also read as `mixBlendMode` on style-ish
 * objects by group consumers. Never throws on hostile inputs.
 */
export const MIX_BLEND_MODE_KEYWORDS = Object.freeze([
  'normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten',
  'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference',
  'exclusion', 'hue', 'saturation', 'color', 'luminosity',
]);
export const MIX_BLEND_MODE_INITIAL = 'normal';
export const MIX_BLEND_MODE_PROPS = Object.freeze(['mix-blend-mode']);

const MIX_BLEND_MODE_KEYWORD_SET = new Set(MIX_BLEND_MODE_KEYWORDS);
const SIDE_TABLE_VALUE_MAX_TEXT_LENGTH = 4096;

function stripTrailingImportant(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length > SIDE_TABLE_VALUE_MAX_TEXT_LENGTH) return null;
  let token;
  try {
    token = raw.trim().toLowerCase();
  } catch {
    return null;
  }
  if (!token) return null;
  if (token.endsWith('!important')) {
    token = token.slice(0, -10).replace(/[\s\uFEFF]+$/, '');
  }
  return token || null;
}

function normalizeMixBlendModeToken(raw) {
  const token = stripTrailingImportant(raw);
  if (token === null) return null;
  return MIX_BLEND_MODE_KEYWORD_SET.has(token) ? token : null;
}

export function parseMixBlendMode(text) {
  return normalizeMixBlendModeToken(text);
}

export function serializeMixBlendMode(value) {
  return normalizeMixBlendModeToken(value);
}

export function isValidMixBlendMode(text) {
  return normalizeMixBlendModeToken(text) !== null;
}

function normalizeMixBlendModePropName(prop) {
  if (typeof prop !== 'string') return null;
  let name;
  try {
    name = prop.trim().toLowerCase();
  } catch {
    return null;
  }
  return name === 'mix-blend-mode' || name === 'mixblendmode' ? 'mix-blend-mode' : null;
}

export function isValidSideTableMixBlendModeValue(prop, text) {
  if (normalizeMixBlendModePropName(prop) === null) return false;
  return isValidMixBlendMode(text);
}

/**
 * CSS `isolation` keywords (`auto` initial, `isolate`). Stored as the canonical
 * lowercase string: `air-input/hit-test.mjs` and `air-vnode/hit-test.mjs` read
 * `style.isolation === 'isolate'` to form a stacking context, and the side-table
 * `effective` map carries it under `'isolation'`. Never throws.
 */
export const ISOLATION_KEYWORDS = Object.freeze(['auto', 'isolate']);
export const ISOLATION_INITIAL = 'auto';
export const ISOLATION_PROPS = Object.freeze(['isolation']);

const ISOLATION_KEYWORD_SET = new Set(ISOLATION_KEYWORDS);

function normalizeIsolationToken(raw) {
  const token = stripTrailingImportant(raw);
  if (token === null) return null;
  return ISOLATION_KEYWORD_SET.has(token) ? token : null;
}

export function parseIsolation(text) {
  return normalizeIsolationToken(text);
}

export function serializeIsolation(value) {
  return normalizeIsolationToken(value);
}

export function isValidIsolation(text) {
  return normalizeIsolationToken(text) !== null;
}

function normalizeIsolationPropName(prop) {
  if (typeof prop !== 'string') return null;
  let name;
  try {
    name = prop.trim().toLowerCase();
  } catch {
    return null;
  }
  return name === 'isolation' ? 'isolation' : null;
}

export function isValidSideTableIsolationValue(prop, text) {
  if (normalizeIsolationPropName(prop) === null) return false;
  return isValidIsolation(text);
}

/**
 * CSS `text-decoration` line subset supported by this side-table wave:
 * `none` (alone) or a space-separated list of distinct `underline` / `line-through`
 * keywords (at most 2, any input order, normalized to `underline line-through`
 * order). `none` never combines with line keywords; duplicate keywords, style/color
 * tokens and CSS-wide keywords fail closed to null. `parseTextDecoration` returns
 * the pre-shaped decoration record `{ lines, style, color, thickness, offset }`
 * that `render-plan.mjs` consumes via `normalizeTextDecoration(record)` (and
 * unwraps via `textDecorationFromFields` on `source.textDecoration` when
 * `lines.length > 0`); `color: null` = currentColor, `thickness` / `offset` = null
 * for auto. `serializeTextDecoration` returns the canonical declaration string
 * (`'none'`, `'underline'`, `'line-through'`, `'underline line-through'`), which
 * `normalizeTextDecoration` also accepts verbatim from the side-table `effective`
 * map under `'text-decoration'`. Never throws on hostile inputs.
 */
export const TEXT_DECORATION_LINE_KEYWORDS = Object.freeze(['underline', 'line-through']);
export const TEXT_DECORATION_INITIAL = 'none';
export const TEXT_DECORATION_PROPS = Object.freeze(['text-decoration']);

function normalizeTextDecorationLines(raw) {
  const token = stripTrailingImportant(raw);
  if (token === null) return null;
  const parts = token.split(/\s+/);
  if (parts.length === 1 && parts[0] === 'none') return [];
  if (parts.length < 1 || parts.length > 2) return null;
  let hasUnderline = false;
  let hasLineThrough = false;
  for (const part of parts) {
    if (part === 'underline' && !hasUnderline) hasUnderline = true;
    else if (part === 'line-through' && !hasLineThrough) hasLineThrough = true;
    else return null;
  }
  const lines = [];
  if (hasUnderline) lines.push('underline');
  if (hasLineThrough) lines.push('line-through');
  return lines;
}

function parseTextDecorationRecordInput(raw) {
  if (!raw || typeof raw !== 'object') return null;
  try {
    let isArr;
    try { isArr = Array.isArray(raw.lines); } catch { return null; }
    if (!isArr) return null;
    const rawLines = raw.lines;
    if (rawLines.length === 0) return [];
    if (rawLines.length > 2) return null;
    return normalizeTextDecorationLines(rawLines.join(' '));
  } catch {
    return null;
  }
}

export function parseTextDecoration(text) {
  const lines = normalizeTextDecorationLines(text);
  if (lines === null) return null;
  return {
    lines: lines.slice(),
    style: 'solid',
    color: null,
    thickness: null,
    offset: null,
  };
}

export function serializeTextDecoration(value) {
  const lines = typeof value === 'string'
    ? normalizeTextDecorationLines(value)
    : parseTextDecorationRecordInput(value);
  if (lines === null) return null;
  return lines.length === 0 ? 'none' : lines.join(' ');
}

export function isValidTextDecoration(text) {
  return normalizeTextDecorationLines(text) !== null;
}

function normalizeTextDecorationPropName(prop) {
  if (typeof prop !== 'string') return null;
  let name;
  try {
    name = prop.trim().toLowerCase();
  } catch {
    return null;
  }
  return name === 'text-decoration' || name === 'textdecoration' ? 'text-decoration' : null;
}

export function isValidSideTableTextDecorationValue(prop, text) {
  if (normalizeTextDecorationPropName(prop) === null) return false;
  return isValidTextDecoration(text);
}

const GRID_MATH_FUNCTIONS = new Set(['calc', 'clamp', 'min', 'max']);
const GRID_IDENT_RE = /^-?[A-Za-z_][A-Za-z0-9_-]*$/;
const GRID_RESERVED_IDENTS = new Set(['none', 'inherit', 'initial', 'unset', 'revert', 'revert-layer', 'default']);

function isValidGridLineName(name) {
  if (typeof name !== 'string' || !GRID_IDENT_RE.test(name)) return false;
  const low = name.toLowerCase();
  return low !== 'auto' && low !== 'span' && !GRID_RESERVED_IDENTS.has(low);
}
const ALIGN_ITEMS_KEYWORDS = new Set([
  'normal', 'stretch', 'center', 'start', 'end', 'flex-start', 'flex-end',
  'self-start', 'self-end', 'baseline', 'first baseline', 'last baseline',
]);
const JUSTIFY_ITEMS_KEYWORDS = new Set([...ALIGN_ITEMS_KEYWORDS, 'left', 'right']);
const ALIGN_SELF_KEYWORDS = new Set(['auto', ...ALIGN_ITEMS_KEYWORDS]);
const JUSTIFY_SELF_KEYWORDS = new Set(['auto', ...JUSTIFY_ITEMS_KEYWORDS]);
const ALIGNMENT_KEYWORDS = Object.freeze({
  'align-items': ALIGN_ITEMS_KEYWORDS,
  'justify-items': JUSTIFY_ITEMS_KEYWORDS,
  'align-self': ALIGN_SELF_KEYWORDS,
  'justify-self': JUSTIFY_SELF_KEYWORDS,
});
const FONT_VARIANT_NUMERIC_KEYWORDS = new Set([
  'normal', 'lining-nums', 'oldstyle-nums', 'proportional-nums', 'tabular-nums',
  'diagonal-fractions', 'stacked-fractions', 'ordinal', 'slashed-zero',
]);
const FONT_VARIANT_NUMERIC_CONFLICTS = Object.freeze([
  ['lining-nums', 'oldstyle-nums'],
  ['proportional-nums', 'tabular-nums'],
  ['diagonal-fractions', 'stacked-fractions'],
]);
const FILTER_ADJUST_FUNCTIONS = new Set([
  'brightness', 'contrast', 'grayscale', 'invert', 'opacity', 'saturate', 'sepia',
]);
const FILTER_CLAMPED_FUNCTIONS = new Set(['grayscale', 'invert', 'opacity', 'sepia']);

/**
 * Parse a single CSS function token (`name(inner)`), verifying that the
 * opening parenthesis matches a closing parenthesis at the very end.
 *
 * @param {string} token
 * @returns {{name:string, inner:string}|null}
 */
function splitFunctionToken(token) {
  if (typeof token !== 'string') return null;
  const open = token.indexOf('(');
  if (open <= 0 || token[token.length - 1] !== ')') return null;
  const name = token.slice(0, open);
  if (!/^[a-zA-Z][a-zA-Z0-9-]*$/.test(name)) return null;
  let depth = 0;
  let quote = null;
  for (let i = open; i < token.length; i += 1) {
    const ch = token[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return null;
      if (depth === 0 && i !== token.length - 1) return null;
    }
  }
  if (depth !== 0 || quote !== null) return null;
  return { name, inner: token.slice(open + 1, -1) };
}

function expandFour(values) {
  if (values.length === 1) return [values[0], values[0], values[0], values[0]];
  if (values.length === 2) return [values[0], values[1], values[0], values[1]];
  if (values.length === 3) return [values[0], values[1], values[2], values[1]];
  return [values[0], values[1], values[2], values[3]];
}

function tokenizeGridTemplate(text) {
  const tokens = [];
  let pos = 0;
  const n = text.length;
  while (pos < n) {
    while (pos < n && /\s/.test(text[pos])) pos += 1;
    if (pos >= n) break;
    const ch = text[pos];
    if (ch === '[') {
      const end = text.indexOf(']', pos + 1);
      if (end < 0) return null;
      const inner = text.slice(pos + 1, end).trim();
      if (inner) {
        const names = inner.split(/\s+/);
        for (const name of names) if (!isValidGridLineName(name)) return null;
        tokens.push(`[${names.join(' ')}]`);
      } else {
        tokens.push('[]');
      }
      pos = end + 1;
      continue;
    }
    if (ch === ']' || ch === ',' || ch === '/') return null;
    let start = pos;
    let paren = 0;
    let quote = null;
    while (pos < n) {
      const c = text[pos];
      if (quote) {
        if (c === '\\') {
          pos += 2;
          continue;
        }
        if (c === quote) quote = null;
        pos += 1;
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        pos += 1;
        continue;
      }
      if (c === '(') {
        paren += 1;
        pos += 1;
        continue;
      }
      if (c === ')') {
        if (paren === 0) return null;
        paren -= 1;
        pos += 1;
        continue;
      }
      if (paren === 0 && (/\s/.test(c) || c === '[' || c === ']' || c === '/')) break;
      pos += 1;
    }
    if (paren !== 0 || quote !== null) return null;
    const tok = text.slice(start, pos);
    if (!tok) return null;
    tokens.push(tok);
  }
  return tokens;
}

function isFixedBreadthTrack(track) {
  return !!track && typeof track === 'object' && track.type === 'length';
}

function isInflexibleBreadthTrack(track) {
  if (!track || typeof track !== 'object') return false;
  return track.type === 'length' || track.type === 'auto' || track.type === 'min-content' || track.type === 'max-content';
}

function isTrackBreadthTrack(track) {
  return isInflexibleBreadthTrack(track) || (!!track && typeof track === 'object' && track.type === 'fr');
}

function isFixedSizeTrack(track) {
  if (!track || typeof track !== 'object') return false;
  if (isFixedBreadthTrack(track)) return true;
  if (track.type === 'minmax') {
    return (isFixedBreadthTrack(track.min) && isTrackBreadthTrack(track.max))
      || (isInflexibleBreadthTrack(track.min) && isFixedBreadthTrack(track.max));
  }
  return false;
}

function isFixedRepeatTrack(track) {
  if (!track || typeof track !== 'object' || track.type !== 'repeat') return false;
  if (track.count === 'auto-fill' || track.count === 'auto-fit') return false;
  if (!Number.isInteger(track.count) || track.count < 1) return false;
  let fixedTracks = 0;
  for (const t of track.tracks) {
    if (t.type === 'line-names') continue;
    fixedTracks += 1;
    if (!isFixedSizeTrack(t)) return false;
  }
  return fixedTracks > 0;
}

function parseSingleTrack(token, allowRepeat) {
  const low = token.toLowerCase();
  if (low === 'auto' || low === 'min-content' || low === 'max-content') return { type: low };
  const fn = splitFunctionToken(token);
  if (fn) {
    const name = fn.name.toLowerCase();
    if (GRID_MATH_FUNCTIONS.has(name)) {
      const len = parseLength(token);
      if (!len || len.unit === 'auto' || len.unit === 'none') return null;
      if (len.unit === 'calc') {
        const check = checkMathExpression(len.expression);
        if (!check.valid || check.provablyNegative) return null;
        return { type: 'length', unit: 'calc', value: 0, expression: len.expression };
      }
      if (!(len.value >= 0)) return null;
      return { type: 'length', unit: len.unit, value: len.value };
    }
    if (name === 'minmax') {
      const args = splitTopLevel(fn.inner, ',');
      if (args.length !== 2) return null;
      const minTok = args[0].trim();
      const maxTok = args[1].trim();
      if (!minTok || !maxTok) return null;
      const min = parseSingleTrack(minTok, false);
      const max = parseSingleTrack(maxTok, false);
      if (!min || !max) return null;
      if (min.type === 'minmax' || max.type === 'minmax' || min.type === 'fit-content' || max.type === 'fit-content') return null;
      if (min.type === 'fr') return null;
      return { type: 'minmax', min, max };
    }
    if (name === 'fit-content') {
      const inner = fn.inner.trim();
      if (!inner || inner.includes(',')) return null;
      const len = parseLength(inner);
      if (!len || len.unit === 'auto' || len.unit === 'none') return null;
      if (len.unit === 'calc') {
        const check = checkMathExpression(len.expression);
        if (!check.valid || check.provablyNegative) return null;
        return { type: 'fit-content', value: { type: 'length', unit: 'calc', value: 0, expression: len.expression } };
      }
      if (!(len.value >= 0)) return null;
      return { type: 'fit-content', value: { type: 'length', unit: len.unit, value: len.value } };
    }
    if (name === 'repeat') {
      if (!allowRepeat) return null;
      const args = splitTopLevel(fn.inner, ',');
      if (args.length !== 2) return null;
      const countRaw = args[0].trim().toLowerCase();
      let count;
      let autoRepeat = false;
      if (countRaw === 'auto-fill' || countRaw === 'auto-fit') {
        count = countRaw;
        autoRepeat = true;
      } else if (/^\+?\d+$/.test(countRaw) && Number(countRaw) >= 1) count = Number(countRaw);
      else return null;
      const bodyText = args[1].trim();
      if (!bodyText) return null;
      const bodyTokens = tokenizeGridTemplate(bodyText);
      if (!bodyTokens || bodyTokens.length === 0) return null;
      const tracks = parseGridTrackTokens(bodyTokens, false);
      if (!tracks) return null;
      if (autoRepeat) {
        for (const t of tracks) {
          if (t.type === 'line-names') continue;
          if (t.type === 'fr') return null;
          if (!isFixedSizeTrack(t)) return null;
        }
      }
      return { type: 'repeat', count, tracks };
    }
    return null;
  }
  const fr = /^([+]?(?:\d+\.?\d*|\.\d+))fr$/i.exec(token);
  if (fr) {
    const value = Number(fr[1]);
    if (!Number.isFinite(value) || value < 0) return null;
    return { type: 'fr', value };
  }
  const len = parseLength(token);
  if (!len || len.unit === 'auto' || len.unit === 'none') return null;
  if (len.unit === 'calc') {
    const check = checkMathExpression(len.expression);
    if (!check.valid || check.provablyNegative) return null;
    return { type: 'length', unit: 'calc', value: 0, expression: len.expression };
  }
  if (!(len.value >= 0)) return null;
  return { type: 'length', unit: len.unit, value: len.value };
}

function parseGridTrackTokens(tokens, allowRepeat) {
  if (!Array.isArray(tokens) || tokens.length === 0) return null;
  const tracks = [];
  let trackCount = 0;
  let autoRepeatIndex = -1;
  let prevBracket = false;
  for (const tok of tokens) {
    if (tok.startsWith('[') && tok.endsWith(']')) {
      if (prevBracket) return null;
      prevBracket = true;
      const inner = tok.slice(1, -1).trim();
      if (!inner) continue;
      const names = inner.split(/\s+/);
      for (const name of names) if (!isValidGridLineName(name)) return null;
      tracks.push({ type: 'line-names', names });
      continue;
    }
    prevBracket = false;
    const parsed = parseSingleTrack(tok, allowRepeat);
    if (!parsed) return null;
    if (parsed.type === 'repeat' && (parsed.count === 'auto-fill' || parsed.count === 'auto-fit')) {
      if (autoRepeatIndex !== -1) return null;
      autoRepeatIndex = tracks.length;
    }
    tracks.push(parsed);
    trackCount += 1;
  }
  if (trackCount === 0) return null;
  if (autoRepeatIndex !== -1) {
    for (let i = 0; i < tracks.length; i += 1) {
      if (i === autoRepeatIndex) continue;
      const t = tracks[i];
      if (t.type === 'line-names') continue;
      if (t.type === 'repeat') {
        if (!isFixedRepeatTrack(t)) return null;
      } else if (!isFixedSizeTrack(t)) {
        return null;
      }
    }
  }
  return tracks;
}

/**
 * Parse a CSS grid track list (`grid-template-columns`, `grid-template-rows`,
 * `grid-auto-columns`, `grid-auto-rows`) into a structured track array.
 *
 * Track shapes:
 *   `{ type: 'length', unit: 'px'|'%'|'em'|'rem'|'vw'|'vh', value }`
 *   `{ type: 'length', unit: 'calc', value: 0, expression }`
 *   `{ type: 'fr', value }` (non-negative flex factor)
 *   `{ type: 'auto' | 'min-content' | 'max-content' }`
 *   `{ type: 'minmax', min: track, max: track }` (min is not a flex factor)
 *   `{ type: 'fit-content', value: { type: 'length', ... } }`
 *   `{ type: 'repeat', count: number | 'auto-fill' | 'auto-fit', tracks: track[] }`
 *     (nested `repeat()` is rejected; `count` is an integer >= 1)
 *   `{ type: 'line-names', names: string[] }` for `[name ...]` line names
 *
 * `none` yields `[]` for template lists (`options.kind === 'template'`, the
 * default). With `options.kind === 'auto'` (for `grid-auto-rows` /
 * `grid-auto-columns`, whose grammar is `<track-size>+`) `none`, `repeat()`
 * and `[line-names]` are rejected. Empty line-name brackets `[]` are accepted
 * and contribute no track. Template auto-repeats obey `<auto-track-list>`: at
 * most one `auto-fill`/`auto-fit` repeat, its body must be `<fixed-size>+`
 * (`<fixed-breadth>`, or `minmax()` with a fixed breadth on either side), and
 * surrounding tracks must each be `<fixed-size>` or `<fixed-repeat>` (an
 * integer `repeat()` whose non-line-name tracks are all `<fixed-size>`).
 * Unsupported constructs (`subgrid`, `masonry`, negative track sizes,
 * malformed functions, unbalanced brackets/parentheses) yield `null` so
 * callers can fail safe to defaults.
 *
 * @param {string} text
 * @param {{kind?: 'template'|'auto'}} [options]
 * @returns {Array<object>|null}
 */
export function parseGridTrackList(text, options = {}) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const kind = options && options.kind === 'auto' ? 'auto' : 'template';
  if (trimmed.toLowerCase() === 'none') return kind === 'auto' ? null : [];
  const tokens = tokenizeGridTemplate(trimmed);
  if (!tokens) return null;
  if (kind === 'auto') {
    for (const tok of tokens) {
      if (tok.startsWith('[')) return null;
      const fn = splitFunctionToken(tok);
      if (fn && fn.name.toLowerCase() === 'repeat') return null;
    }
    return parseGridTrackTokens(tokens, false);
  }
  return parseGridTrackTokens(tokens, true);
}

/**
 * Parse a box alignment keyword for `align-items`, `justify-items`,
 * `align-self` or `justify-self` into a normalized lowercase keyword string,
 * or `null` when the keyword is not valid for that property.
 *
 * Allowed values: `normal`, `stretch`, `center`, `start`, `end`, `flex-start`,
 * `flex-end`, `self-start`, `self-end`, `baseline`, `first baseline`,
 * `last baseline`; `justify-items`/`justify-self` additionally accept `left`
 * and `right`; `align-self`/`justify-self` additionally accept `auto`.
 * Keywords are whitespace-collapsed and case-insensitive.
 *
 * @param {string} prop
 * @param {string} text
 * @returns {string|null}
 */
export function parseAlignmentKeyword(prop, text) {
  if (typeof prop !== 'string' || typeof text !== 'string') return null;
  const set = ALIGNMENT_KEYWORDS[prop.trim().toLowerCase()];
  if (!set) return null;
  const norm = text.trim().toLowerCase().replace(/\s+/g, ' ');
  return set.has(norm) ? norm : null;
}

/**
 * Parse a CSS grid line value (`auto`, integer, `span N`, or custom-ident
 * with optional integer) into a normalized string. Returns `null` for zero
 * integers, invalid `span` forms or unknown tokens.
 *
 * @param {string} text
 * @returns {string|null}
 */
export function normalizeGridLine(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === 'auto') return 'auto';
  if (/^[+-]?\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return n === 0 ? null : String(n);
  }
  const tokens = trimmed.split(' ');
  if (tokens.length > 3) return null;
  let span = false;
  let intVal = null;
  let ident = null;
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === 'span') {
      if (span) return null;
      span = true;
      continue;
    }
    if (/^[+-]?\d+$/.test(low)) {
      if (intVal !== null) return null;
      const n = Number(low);
      if (n === 0) return null;
      intVal = n;
      continue;
    }
    if (low === 'auto') return null;
    if (GRID_RESERVED_IDENTS.has(low)) return null;
    if (GRID_IDENT_RE.test(tok)) {
      if (ident !== null) return null;
      ident = tok;
      continue;
    }
    return null;
  }
  if (span) {
    if (intVal === null && ident === null) return null;
    if (intVal !== null && intVal < 1) return null;
    const parts = ['span'];
    if (intVal !== null) parts.push(String(intVal));
    if (ident !== null) parts.push(ident);
    return parts.join(' ');
  }
  if (intVal !== null) {
    if (ident !== null) return `${ident} ${intVal}`;
    return String(intVal);
  }
  return ident;
}

function isGridCustomIdent(normalized) {
  if (typeof normalized !== 'string') return false;
  const low = normalized.toLowerCase();
  if (low === 'auto' || low === 'span' || GRID_RESERVED_IDENTS.has(low)) return false;
  return GRID_IDENT_RE.test(normalized);
}

function expandGap(value) {
  const tokens = splitValueTokens(value);
  if (tokens.length < 1 || tokens.length > 2) return null;
  return { 'row-gap': tokens[0], 'column-gap': tokens.length === 2 ? tokens[1] : tokens[0] };
}

function expandPlace(prop, value) {
  const tokens = splitValueTokens(value).map((t) => t.toLowerCase());
  if (tokens.length < 1 || tokens.length > 4) return null;
  const alignProp = prop === 'place-items' ? 'align-items' : 'align-self';
  const justifyProp = prop === 'place-items' ? 'justify-items' : 'justify-self';
  // `<baseline-position>` (`first baseline` / `last baseline`) is a two-token
  // alignment value, so the shorthand holds 1 or 2 alignment values spread
  // over 1-4 space-separated tokens: consume a baseline pair as one unit.
  const values = [];
  let i = 0;
  while (i < tokens.length) {
    if ((tokens[i] === 'first' || tokens[i] === 'last') && tokens[i + 1] === 'baseline') {
      values.push(`${tokens[i]} baseline`);
      i += 2;
      continue;
    }
    values.push(tokens[i]);
    i += 1;
  }
  if (values.length < 1 || values.length > 2) return null;
  if (values.length === 1) {
    const kw = parseAlignmentKeyword(alignProp, values[0]);
    if (kw === null) return null;
    const justifyKw = parseAlignmentKeyword(justifyProp, values[0]);
    if (justifyKw === null) return null;
    return { [alignProp]: kw, [justifyProp]: justifyKw };
  }
  const align = parseAlignmentKeyword(alignProp, values[0]);
  const justify = parseAlignmentKeyword(justifyProp, values[1]);
  if (align === null || justify === null) return null;
  return { [alignProp]: align, [justifyProp]: justify };
}

function expandGridLineShorthand(prop, value) {
  const parts = splitTopLevel(value, '/').map((p) => p.trim());
  if (parts.length < 1 || parts.length > 2 || parts.some((p) => !p)) return null;
  const start = normalizeGridLine(parts[0]);
  if (start === null) return null;
  let end;
  if (parts.length === 2) {
    end = normalizeGridLine(parts[1]);
    if (end === null) return null;
  } else {
    end = isGridCustomIdent(start) ? start : 'auto';
  }
  if (prop === 'grid-column') return { 'grid-column-start': start, 'grid-column-end': end };
  return { 'grid-row-start': start, 'grid-row-end': end };
}

function expandGridArea(value) {
  const parts = splitTopLevel(value, '/').map((p) => p.trim());
  if (parts.length < 1 || parts.length > 4 || parts.some((p) => !p)) return null;
  const lines = parts.map(normalizeGridLine);
  if (lines.some((l) => l === null)) return null;
  const rowStart = lines[0];
  const columnStart = lines.length >= 2 ? lines[1] : (isGridCustomIdent(rowStart) ? rowStart : 'auto');
  const rowEnd = lines.length >= 3 ? lines[2] : (isGridCustomIdent(rowStart) ? rowStart : 'auto');
  const columnEnd = lines.length >= 4 ? lines[3] : (isGridCustomIdent(columnStart) ? columnStart : 'auto');
  return {
    'grid-row-start': rowStart,
    'grid-column-start': columnStart,
    'grid-row-end': rowEnd,
    'grid-column-end': columnEnd,
  };
}

function expandGridTemplate(value) {
  const s = value.trim();
  if (s.toLowerCase() === 'none') return { 'grid-template-rows': 'none', 'grid-template-columns': 'none' };
  if (/["']/.test(s)) return null;
  const parts = splitTopLevel(s, '/').map((p) => p.trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  if (parseGridTrackList(parts[0]) === null || parseGridTrackList(parts[1]) === null) return null;
  return { 'grid-template-rows': parts[0], 'grid-template-columns': parts[1] };
}

/**
 * Parse `grid-auto-flow` keywords (`row`, `column`, optional `dense`) into a
 * normalized string: `'row'`, `'column'`, `'row dense'` or `'column dense'`.
 * An omitted axis defaults to `row`; duplicates and unknown keywords yield null.
 *
 * @param {string} text
 * @returns {string|null}
 */
export function parseGridAutoFlow(text) {
  if (typeof text !== 'string') return null;
  const tokens = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 2) return null;
  let axis = null;
  let dense = false;
  for (const tok of tokens) {
    if (tok === 'row' || tok === 'column') {
      if (axis !== null) return null;
      axis = tok;
      continue;
    }
    if (tok === 'dense') {
      if (dense) return null;
      dense = true;
      continue;
    }
    return null;
  }
  const out = axis || 'row';
  return dense ? `${out} dense` : out;
}

function parseClipLengthToken(token, nonNegative) {
  if (typeof token !== 'string') return null;
  const len = parseLength(token.trim());
  if (!len || len.unit === 'auto' || len.unit === 'none') return null;
  if (len.unit === 'calc') {
    const check = checkMathExpression(len.expression);
    if (!check.valid) return null;
    if (nonNegative && check.provablyNegative) return null;
    return { type: 'length', value: 0, unit: 'calc', expression: len.expression };
  }
  if (nonNegative && len.value < 0) return null;
  return { type: 'length', value: len.value, unit: len.unit };
}

function parseClipRadius(token) {
  if (typeof token !== 'string') return null;
  const low = token.trim().toLowerCase();
  if (
    low === 'closest-side'
    || low === 'farthest-side'
    || low === 'closest-corner'
    || low === 'farthest-corner'
  ) return { type: 'keyword', value: low };
  return parseClipLengthToken(token, true);
}

function isClipVerticalKeyword(item) {
  return item.type === 'keyword' && (item.value === 'top' || item.value === 'bottom');
}

function isClipHorizontalKeyword(item) {
  return item.type === 'keyword' && (item.value === 'left' || item.value === 'right');
}

function isClipCenterKeyword(item) {
  return item.type === 'keyword' && item.value === 'center';
}

function parseClipPosition(tokens) {
  if (!Array.isArray(tokens) || tokens.length < 1 || tokens.length > 4) return null;
  const lenOf = (tok) => parseClipLengthToken(tok, false);
  const kwOf = (tok) => {
    const low = String(tok).trim().toLowerCase();
    return low === 'left' || low === 'right' || low === 'top' || low === 'bottom' || low === 'center'
      ? { type: 'keyword', value: low }
      : null;
  };
  const classify = (tok) => kwOf(tok) || lenOf(tok);
  const center = () => ({ type: 'keyword', value: 'center' });
  if (tokens.length <= 2) {
    const items = [];
    for (const tok of tokens) {
      const it = classify(tok);
      if (!it) return null;
      items.push(it);
    }
    if (items.length === 1) {
      const it = items[0];
      if (isClipVerticalKeyword(it)) return { x: center(), y: it };
      if (isClipHorizontalKeyword(it) || isClipCenterKeyword(it) || it.type === 'length') return { x: it, y: center() };
      return null;
    }
    let [a, b] = items;
    if (isClipVerticalKeyword(a) && (isClipHorizontalKeyword(b) || isClipCenterKeyword(b))) [a, b] = [b, a];
    else if (isClipCenterKeyword(a) && isClipHorizontalKeyword(b)) [a, b] = [b, a];
    if (isClipVerticalKeyword(a)) return null;
    if (isClipHorizontalKeyword(b)) return null;
    return { x: a, y: b };
  }
  // 3/4-value <position>: one or two edge-keyword + offset pairs, the remaining
  // axis bare (edge keyword or `center`). `center` never takes an offset, and
  // a bare `center` fills whichever axis the paired edge keyword does not
  // occupy — so it is deferred until both edge items are assigned
  // (`center left 10px` puts center on y, `center top 10px` on x).
  let x = null;
  let y = null;
  let centers = 0;
  let i = 0;
  while (i < tokens.length) {
    const kw = kwOf(tokens[i]);
    if (!kw) return null;
    if (kw.value === 'center') {
      centers += 1;
      i += 1;
      continue;
    }
    const isX = kw.value === 'left' || kw.value === 'right';
    const off = i + 1 < tokens.length ? lenOf(tokens[i + 1]) : null;
    const item = off ? { type: 'offset', keyword: kw.value, offset: off } : kw;
    if (isX) {
      if (x !== null) return null;
      x = item;
    } else {
      if (y !== null) return null;
      y = item;
    }
    i += off ? 2 : 1;
  }
  if (centers > 0) {
    if (centers !== 1) return null;
    if (x === null && y !== null) x = center();
    else if (y === null && x !== null) y = center();
    else return null;
  }
  if (x === null || y === null) return null;
  return { x, y };
}

/**
 * Parse a CSS `clip-path` basic shape into a structured object.
 *
 * Supported shapes:
 *   `{ type: 'polygon', fillRule: 'nonzero'|'evenodd', points: [{ x, y }, ...] }`
 *     (at least 3 points; each coordinate is `{ type: 'length', value, unit }`)
 *   `{ type: 'inset', top, right, bottom, left, round }` where each offset is a
 *     clip length and `round` is `null` or
 *     `{ horizontal: Length[4], vertical: Length[4]|null }` in CSS corner order
 *     (top-left, top-right, bottom-right, bottom-left)
 *   `{ type: 'circle', radius: ClipRadius, position: { x: ClipValue, y: ClipValue } }`
 *   `{ type: 'ellipse', radiusX: ClipRadius, radiusY: ClipRadius, position: { x, y } }`
 * `circle()` accepts at most one radius; `ellipse()` accepts either no radius
 * (both default `closest-side`) or exactly two radii.
 * ClipRadius/ClipValue are `{ type: 'length', value, unit, expression? }` or
 * `{ type: 'keyword', value }` (`closest-side`/`farthest-side`/`closest-corner`/
 * `farthest-corner` for radii; `left`/`right`/`top`/`bottom`/`center` for
 * positions). `calc()` lengths are syntax-checked (malformed math yields
 * null) and returned as `{ type: 'length', unit: 'calc', value: 0, expression }`;
 * `inset()` offsets may be negative, circle/ellipse radii and `round` radii
 * may not (calc expressions are rejected only when provably negative for every
 * non-negative base, so percentage-bearing expressions stay symbolic).
 *
 * Geometry boxes: the CSS `clip-path` `<geometry-box>` keywords (`border-box`,
 * `padding-box`, `content-box`, `margin-box`, `fill-box`, `stroke-box`,
 * `view-box`) are accepted as a prefix (`padding-box inset(0)`), a suffix
 * (`inset(0) padding-box`) or a bare keyword (`padding-box`, equivalent to
 * `padding-box inset(0)`). When a geometry box was specified the returned
 * shape carries a non-enumerable `refBox` keyword string (the BoxExtras strict
 * contract rejects unknown enumerable fields; see `parseBasicClipPath` which
 * stamps it the same way); plain shapes without a geometry box keep the exact
 * historical object shape (no `refBox` property at all).
 *
 * Returns null for `none`, unsupported shapes (`url()`, `path()`), fewer than
 * three polygon points, negative radii, or malformed input.
 * Symbolic `calc()` coordinates stay symbolic here (parse-time regex
 * lookahead cannot know the reference box); render consumers resolve them
 * through `resolveClipPath` (M739) against the element box, which applies
 * the per-axis clamp contract below before any stencil/shader use.
 *
 * @param {string} text
 * @returns {object|null}
 */
export function parseClipPath(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!s) return null;
  const tokens = splitValueTokens(s);
  if (tokens.length === 0) return null;
  if (tokens.length === 1) {
    const low = tokens[0].toLowerCase();
    if (CLIP_GEOMETRY_BOX_SET.has(low)) {
      return withClipRefBox({
        type: 'inset',
        top: { type: 'length', value: 0, unit: 'px' },
        right: { type: 'length', value: 0, unit: 'px' },
        bottom: { type: 'length', value: 0, unit: 'px' },
        left: { type: 'length', value: 0, unit: 'px' },
        round: null,
      }, low);
    }
    return parseClipPathShape(s);
  }
  if (tokens.length === 2) {
    const first = tokens[0].toLowerCase();
    const second = tokens[1].toLowerCase();
    if (CLIP_GEOMETRY_BOX_SET.has(first)) {
      const shape = parseClipPathShape(tokens[1]);
      return shape === null ? null : withClipRefBox(shape, first);
    }
    if (CLIP_GEOMETRY_BOX_SET.has(second)) {
      const shape = parseClipPathShape(tokens[0]);
      return shape === null ? null : withClipRefBox(shape, second);
    }
  }
  return parseClipPathShape(s);
}

const CLIP_GEOMETRY_BOX_KEYWORDS = Object.freeze([
  'border-box', 'padding-box', 'content-box', 'margin-box',
  'fill-box', 'stroke-box', 'view-box',
]);

const CLIP_GEOMETRY_BOX_SET = new Set(CLIP_GEOMETRY_BOX_KEYWORDS);

function withClipRefBox(shape, refBox) {
  if (!shape || typeof shape !== 'object' || typeof refBox !== 'string') return shape;
  try {
    Object.defineProperty(shape, 'refBox', {
      value: refBox,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch (_clipRefBoxError) {
    // Frozen shape records keep the plain shape.
  }
  return shape;
}

function parseClipPathShape(s) {
  const fn = splitFunctionToken(s);
  if (!fn) return null;
  const name = fn.name.toLowerCase();
  const inner = fn.inner.trim();
  if (name === 'polygon') {
    if (!inner) return null;
    const parts = splitTopLevel(inner, ',').map((p) => p.trim());
    if (parts.some((p) => !p)) return null;
    let fillRule = 'nonzero';
    let start = 0;
    const firstLow = parts[0].toLowerCase();
    if (firstLow === 'nonzero' || firstLow === 'evenodd') {
      fillRule = firstLow;
      start = 1;
    }
    const pointParts = parts.slice(start);
    if (pointParts.length < 3) return null;
    const points = [];
    for (const part of pointParts) {
      const toks = splitValueTokens(part);
      if (toks.length !== 2) return null;
      const x = parseClipLengthToken(toks[0], false);
      const y = parseClipLengthToken(toks[1], false);
      if (!x || !y) return null;
      points.push({ x, y });
    }
    return { type: 'polygon', fillRule, points };
  }
  if (name === 'inset') {
    if (!inner) return null;
    const tokens = splitValueTokens(inner);
    const lowerTokens = tokens.map((t) => t.toLowerCase());
    const roundIdx = lowerTokens.indexOf('round');
    if (roundIdx !== -1 && lowerTokens.indexOf('round', roundIdx + 1) !== -1) return null;
    const offsetTokens = roundIdx === -1 ? tokens : tokens.slice(0, roundIdx);
    if (offsetTokens.length < 1 || offsetTokens.length > 4) return null;
    const offsets = offsetTokens.map((t) => parseClipLengthToken(t, false));
    if (offsets.some((o) => !o)) return null;
    const [top, right, bottom, left] = expandFour(offsets);
    let round = null;
    if (roundIdx !== -1) {
      const roundText = tokens.slice(roundIdx + 1).join(' ');
      if (!roundText) return null;
      const groups = splitTopLevel(roundText, '/').map((g) => g.trim());
      if (groups.length < 1 || groups.length > 2 || groups.some((g) => !g)) return null;
      const expandRadii = (group) => {
        const toks = splitValueTokens(group);
        if (toks.length < 1 || toks.length > 4) return null;
        const vals = toks.map((t) => parseClipLengthToken(t, true));
        if (vals.some((v) => !v)) return null;
        return expandFour(vals);
      };
      const horizontal = expandRadii(groups[0]);
      if (!horizontal) return null;
      let vertical = null;
      if (groups.length === 2) {
        vertical = expandRadii(groups[1]);
        if (!vertical) return null;
      }
      round = { horizontal, vertical };
    }
    return { type: 'inset', top, right, bottom, left, round };
  }
  if (name === 'circle' || name === 'ellipse') {
    const tokens = inner ? splitValueTokens(inner) : [];
    const lowerTokens = tokens.map((t) => t.toLowerCase());
    const atIndexes = [];
    for (let i = 0; i < lowerTokens.length; i += 1) if (lowerTokens[i] === 'at') atIndexes.push(i);
    if (atIndexes.length > 1) return null;
    const atIdx = atIndexes.length === 1 ? atIndexes[0] : tokens.length;
    const radiusTokens = tokens.slice(0, atIdx);
    let position = {
      x: { type: 'keyword', value: 'center' },
      y: { type: 'keyword', value: 'center' },
    };
    if (atIdx !== tokens.length) {
      const posTokens = tokens.slice(atIdx + 1);
      if (posTokens.length === 0) return null;
      const parsedPosition = parseClipPosition(posTokens);
      if (!parsedPosition) return null;
      position = parsedPosition;
    }
    const defaultRadius = () => ({ type: 'keyword', value: 'closest-side' });
    if (name === 'circle') {
      if (radiusTokens.length > 1) return null;
      let radius = defaultRadius();
      if (radiusTokens.length === 1) {
        radius = parseClipRadius(radiusTokens[0]);
        if (!radius) return null;
      }
      return { type: 'circle', radius, position };
    }
    if (radiusTokens.length !== 0 && radiusTokens.length !== 2) return null;
    let radiusX = defaultRadius();
    let radiusY = defaultRadius();
    if (radiusTokens.length === 2) {
      radiusX = parseClipRadius(radiusTokens[0]);
      radiusY = parseClipRadius(radiusTokens[1]);
      if (!radiusX || !radiusY) return null;
    }
    return { type: 'ellipse', radiusX, radiusY, position };
  }
  return null;
}

function clipLengthValuePx(len, axisBase, ctx) {
  if (!len || len.type !== 'length') return null;
  if (len.unit === 'calc') {
    const res = evaluateCalc(len.expression, {
      parentFontSize: ctx.parentFontSize,
      rootFontSize: ctx.rootFontSize,
      viewport: ctx.viewport,
      percentBase: axisBase,
    });
    if (!res || res.unit !== 'px' || !Number.isFinite(res.value)) return null;
    return res.value;
  }
  const parsed = { value: len.value, unit: len.unit };
  const px = resolveLength(parsed, {
    parentFontSize: ctx.parentFontSize,
    rootFontSize: ctx.rootFontSize,
    viewport: ctx.viewport,
    percentBase: axisBase,
  });
  return px !== null && Number.isFinite(px) ? px : null;
}

function clipPositionPx(item, axisBase, ctx, isX) {
  if (!item) return null;
  if (item.type === 'offset') {
    const off = clipLengthValuePx(item.offset, axisBase, ctx);
    if (off === null) return null;
    if (item.keyword === 'left') return isX ? off : null;
    if (item.keyword === 'right') return isX ? axisBase - off : null;
    if (item.keyword === 'top') return isX ? null : off;
    if (item.keyword === 'bottom') return isX ? null : axisBase - off;
    return null;
  }
  if (item.type === 'length') return clipLengthValuePx(item, axisBase, ctx);
  if (item.type === 'keyword') {
    switch (item.value) {
      case 'left': return isX ? 0 : null;
      case 'right': return isX ? axisBase : null;
      case 'top': return isX ? null : 0;
      case 'bottom': return isX ? null : axisBase;
      case 'center': return axisBase / 2;
      default: return null;
    }
  }
  return null;
}

function clipSideDistancePx(item, cx, cy, isX, ctx) {
  if (!item || item.type !== 'keyword') return null;
  if (item.value === 'closest-side' || item.value === 'farthest-side') {
    if (isX === null) {
      const distances = [cx, ctx.width - cx, cy, ctx.height - cy];
      return item.value === 'closest-side' ? Math.min(...distances) : Math.max(...distances);
    }
    const base = isX ? ctx.width : ctx.height;
    const c = isX ? cx : cy;
    return item.value === 'closest-side' ? Math.min(c, base - c) : Math.max(c, base - c);
  }
  if (item.value === 'closest-corner') {
    return Math.min(
      Math.hypot(cx, cy),
      Math.hypot(ctx.width - cx, cy),
      Math.hypot(cx, ctx.height - cy),
      Math.hypot(ctx.width - cx, ctx.height - cy),
    );
  }
  if (item.value === 'farthest-corner') {
    return Math.max(
      Math.hypot(cx, cy),
      Math.hypot(ctx.width - cx, cy),
      Math.hypot(cx, ctx.height - cy),
      Math.hypot(ctx.width - cx, ctx.height - cy),
    );
  }
  return null;
}

function clipRadiusPx(item, cx, cy, isX, ctx) {
  if (!item) return null;
  if (item.type === 'length') {
    const base = isX ? ctx.width : ctx.height;
    const px = clipLengthValuePx(item, base, ctx);
    if (px === null) return null;
    return Math.max(0, px);
  }
  if (item.type === 'keyword') {
    if (item.value === 'closest-side' || item.value === 'farthest-side') {
      return clipSideDistancePx(item, cx, cy, isX, ctx);
    }
    return clipSideDistancePx(item, cx, cy, isX, ctx);
  }
  return null;
}

/**
 * Resolve a parsed `clip-path` shape (from `parseClipPath`) against a
 * concrete reference box into absolute px geometry (M739 consumption path).
 *
 * This is the render-consumption contract for symbolic coordinates:
 * `calc()/clamp()/min()/max()` expressions (polygon points, inset offsets,
 * round radii, circle/ellipse radii and `at` positions) are evaluated with
 * `evaluateCalc` against the axis percent base (x/width-axis values use box
 * width, y/height-axis values use box height; circle radius uses the
 * percentage formula `sqrt(w²+h²)/sqrt(2)`; `em`/`rem`/`vw`/`vh` use the
 * context font sizes / viewport). Plain px/%/em/rem/vw/vh lengths resolve
 * through `resolveLength` with the same axis base. Keywords resolve as
 * positions (`left/top=0`, `right/bottom=axis`, `center=axis/2`) or radii
 * (`closest-side`/`farthest-side`/`closest-corner`/`farthest-corner`).
 *
 * Clamp contract (applied here, before any stencil/shader use):
 *  - polygon coordinates: unclamped (CSS permits points outside the box;
 *    the rasterizer clips to the canvas/viewport).
 *  - inset offsets: unclamped (negative offsets expand the clip; CSS
 *    allows overflow beyond the box).
 *  - `inset() round` radii, circle radius, ellipse radii: clamped to >= 0
 *    (a calc() evaluating negative, e.g. `circle(calc(50% - 2000px))` on a
 *    small box, yields radius 0 — the empty shape — never a negative
 *    radius handed to the shader). Elliptical corner radii are additionally
 *    scaled down by the CSS Backgrounds corner-overlap rule so adjacent
 *    radii never exceed the edge length (mirrors the noted
 *    `roundedCoverage` behaviour in docs/03).
 *  - positions: unclamped (centers may sit outside the box).
 *
 * Returns null when the shape is null/unknown, the box is non-positive or
 * non-finite, or any coordinate cannot be evaluated. Inputs are not
 * mutated; the returned object carries only px numbers:
 *  - `{ type: 'polygon', fillRule, points: [{x, y}] }`
 *  - `{ type: 'inset', top, right, bottom, left, round: {horizontal: [tl,tr,br,bl], vertical: [..]|null}|null }`
 *  - `{ type: 'circle', radius, centerX, centerY }`
 *  - `{ type: 'ellipse', radiusX, radiusY, centerX, centerY }`
 *
 * @param {object|null} shape parsed clip-path from `parseClipPath`
 * @param {{width:number, height:number, viewport?:{width:number,height:number}, parentFontSize?:number, rootFontSize?:number}} box
 * @returns {object|null}
 */
export function resolveClipPath(shape, box) {
  if (!shape || typeof shape !== 'object') return null;
  if (!box || typeof box !== 'object') return null;
  const width = Number(box.width);
  const height = Number(box.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const ctx = {
    width,
    height,
    viewport: box.viewport && typeof box.viewport === 'object' ? box.viewport : { width, height },
    parentFontSize: box.parentFontSize === undefined ? 16 : box.parentFontSize,
    rootFontSize: box.rootFontSize === undefined ? 16 : box.rootFontSize,
  };
  if (!Number.isFinite(Number(ctx.parentFontSize)) || !Number.isFinite(Number(ctx.rootFontSize))) return null;
  ctx.parentFontSize = Number(ctx.parentFontSize);
  ctx.rootFontSize = Number(ctx.rootFontSize);
  if (shape.type === 'polygon') {
    if (!Array.isArray(shape.points) || shape.points.length < 3) return null;
    const points = [];
    for (const pt of shape.points) {
      const x = clipPositionPx(pt && pt.x, width, ctx, true);
      const y = clipPositionPx(pt && pt.y, height, ctx, false);
      if (x === null || y === null) return null;
      points.push({ x, y });
    }
    const fillRule = shape.fillRule === 'evenodd' ? 'evenodd' : 'nonzero';
    return { type: 'polygon', fillRule, points };
  }
  if (shape.type === 'inset') {
    const top = clipLengthValuePx(shape.top, height, ctx);
    const right = clipLengthValuePx(shape.right, width, ctx);
    const bottom = clipLengthValuePx(shape.bottom, height, ctx);
    const left = clipLengthValuePx(shape.left, width, ctx);
    if (top === null || right === null || bottom === null || left === null) return null;
    let round = null;
    if (shape.round !== null && shape.round !== undefined) {
      const horizItems = Array.isArray(shape.round.horizontal) ? shape.round.horizontal : [];
      const vertItems = Array.isArray(shape.round.vertical) ? shape.round.vertical : null;
      if (horizItems.length !== 4) return null;
      const horizontal = [];
      for (let i = 0; i < 4; i += 1) {
        const px = clipLengthValuePx(horizItems[i], width, ctx);
        if (px === null) return null;
        horizontal.push(Math.max(0, px));
      }
      let vertical = null;
      if (vertItems !== null) {
        if (vertItems.length !== 4) return null;
        vertical = [];
        for (let i = 0; i < 4; i += 1) {
          const px = clipLengthValuePx(vertItems[i], height, ctx);
          if (px === null) return null;
          vertical.push(Math.max(0, px));
        }
      } else {
        // Single radius list: vertical radii reuse the same lengths but
        // percentages resolve against the height axis (CSS Backgrounds).
        vertical = [];
        for (let i = 0; i < 4; i += 1) {
          const px = clipLengthValuePx(horizItems[i], height, ctx);
          if (px === null) return null;
          vertical.push(Math.max(0, px));
        }
      }
      const effH = vertical;
      const innerW = Math.max(0, width - left - right);
      const innerH = Math.max(0, height - top - bottom);
      let scale = 1;
      const edgeChecks = [
        [horizontal[0] + horizontal[1], innerW],
        [horizontal[3] + horizontal[2], innerW],
        [effH[0] + effH[3], innerH],
        [effH[1] + effH[2], innerH],
      ];
      for (const [sum, edge] of edgeChecks) {
        if (sum > edge && sum > 0) scale = Math.min(scale, edge / sum);
      }
      if (scale < 1) {
        for (let i = 0; i < 4; i += 1) horizontal[i] *= scale;
        for (let i = 0; i < 4; i += 1) vertical[i] *= scale;
      }
      round = { horizontal, vertical };
    }
    return { type: 'inset', top, right, bottom, left, round };
  }
  if (shape.type === 'circle' || shape.type === 'ellipse') {
    const cx = clipPositionPx(shape.position && shape.position.x, width, ctx, true);
    const cy = clipPositionPx(shape.position && shape.position.y, height, ctx, false);
    if (cx === null || cy === null) return null;
    if (shape.type === 'circle') {
      let radius;
      const item = shape.radius;
      if (item && item.type === 'length') {
        if (item.unit === '%' || item.unit === 'calc') {
          const pctBase = Math.sqrt(width * width + height * height) / Math.SQRT2;
          const px = clipLengthValuePx(item, pctBase, ctx);
          if (px === null) return null;
          radius = Math.max(0, px);
        } else {
          const px = clipLengthValuePx(item, width, ctx);
          if (px === null) return null;
          radius = Math.max(0, px);
        }
      } else if (item && item.type === 'keyword') {
        // Circle radii are axis-agnostic: closest/farthest-side measure to the
        // nearest/farthest edge in any dimension (isX null), unlike ellipse
        // per-axis radii. Corner keywords already use all four corners.
        const circleIsX = (item.value === 'closest-side' || item.value === 'farthest-side') ? null : true;
        radius = clipSideDistancePx(item, cx, cy, circleIsX, ctx);
        if (radius === null) return null;
        radius = Math.max(0, radius);
      } else return null;
      return { type: 'circle', radius, centerX: cx, centerY: cy };
    }
    const radiusX = clipRadiusPx(shape.radiusX, cx, cy, true, ctx);
    const radiusY = clipRadiusPx(shape.radiusY, cx, cy, false, ctx);
    if (radiusX === null || radiusY === null) return null;
    return { type: 'ellipse', radiusX, radiusY, centerX: cx, centerY: cy };
  }
  return null;
}

function splitFilterFunctionTokens(text) {
  const tokens = [];
  let pos = 0;
  const n = text.length;
  while (pos < n) {
    while (pos < n && /\s/.test(text[pos])) pos += 1;
    if (pos >= n) break;
    const start = pos;
    while (pos < n && /[A-Za-z0-9-]/.test(text[pos])) pos += 1;
    if (pos === start || text[pos] !== '(') return null;
    let depth = 0;
    let quote = null;
    while (pos < n) {
      const ch = text[pos];
      if (quote) {
        if (ch === '\\') {
          pos += 2;
          continue;
        }
        if (ch === quote) quote = null;
        pos += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        pos += 1;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          pos += 1;
          break;
        }
      }
      pos += 1;
    }
    if (depth !== 0 || quote !== null) return null;
    tokens.push(text.slice(start, pos));
  }
  return tokens;
}

function evaluateFilterMathArgument(tok, lengthCtx, wantUnit) {
  try {
    if (!isMathFunctionToken(tok)) return null;
    const res = evaluateCalc(tok, lengthCtx && typeof lengthCtx === 'object' ? lengthCtx : {});
    if (!res || res.unit !== wantUnit) return null;
    return Number.isFinite(res.value) ? res.value : null;
  } catch {
    return null;
  }
}

/**
 * Parse a `filter` / `backdrop-filter` function chain into a structured array.
 * `none` yields `[]`. Supported chain entries:
 *   `{ type: 'blur', value }`                         (px)
 *   `{ type: 'brightness'|'contrast'|'grayscale'|'invert'|'opacity'|'saturate'|'sepia', value }`
 *     (`%` arguments divide by 100; grayscale/invert/opacity/sepia clamp to <= 1)
 *   `{ type: 'hue-rotate', value }`                   (degrees; rad/grad/turn accepted)
 *   `{ type: 'drop-shadow', offsetX, offsetY, blur, color: {r,g,b,a} }` (px)
 *   `{ type: 'url', url }`
 * Omitted arguments use the CSS defaults (1 for the adjustment functions,
 * 0 for blur/hue-rotate). Font-relative lengths (`rem`/`em`/`ch`) resolve
 * through `resolveLength` with `opts.lengthCtx` when supplied, and with the
 * same 16px defaults `resolveLength`/`evaluateCalc` use otherwise, so a
 * missing `lengthCtx` never invalidates the whole filter for those units.
 * Viewport (`vw`/`vh`) lengths, `env(...)` lengths and `calc()` expressions
 * containing viewport (`vw`/`vh`/`env()`) terms require a usable `lengthCtx`
 * viewport (`hasUsableViewport`: finite `width >= 0` and `height >= 0` — a
 * 0×0 viewport is usable, negative or non-finite dimensions are not) and
 * fail closed (null) without one — whether `lengthCtx` is omitted, present
 * without a viewport, or carrying negative dimensions — matching the
 * literal-length gate. Percent terms in `calc()` need no viewport. Literal
 * `env(...)` and `calc(env(...))` share one resolution path: known
 * `safe-area-inset-*` names read `lengthCtx.viewport` safe-area insets
 * (defaulting to 0px when the viewport carries none) and unknown env names
 * without a fallback fail closed (null).
 * `color-mix(...)` in the `drop-shadow`
 * color slot resolves through `parseColor` to concrete rgba. Non-px
 * `drop-shadow`/`blur` lengths are resolved to px through `resolveLength`.
 * `calc()`/`clamp()`/`min()`/`max()` arguments are evaluated for the
 * adjustment functions (unitless or percent results; percent results through
 * `evaluateCalc` are lengths, so a percent literal remains the way to write
 * them) and for `hue-rotate()` angle results. `blur()`/`drop-shadow()`
 * lengths already accept math expressions whenever a length context is
 * supplied. Negative values, percentages for lengths, malformed functions
 * and unknown functions yield null.
 *
 * @param {string} text
 * @param {{currentColor?:{r:number,g:number,b:number,a:number}, lengthCtx?:object}} [opts]
 * @returns {Array<object>|null}
 */
export function parseFilterList(text, opts = {}) {
  try {
    return parseFilterListInner(text, opts);
  } catch {
    return null;
  }
}

function parseFilterListInner(text, opts = {}) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === 'none') return [];
  const tokens = splitFilterFunctionTokens(trimmed);
  if (!tokens || tokens.length === 0) return null;
  const options = opts && typeof opts === 'object' ? opts : {};
  let lengthCtx = null;
  try {
    lengthCtx = options.lengthCtx || null;
  } catch {
    lengthCtx = null;
  }
  let fallbackColor = { r: 0, g: 0, b: 0, a: 1 };
  try {
    fallbackColor = options.currentColor || fallbackColor;
  } catch {
    fallbackColor = { r: 0, g: 0, b: 0, a: 1 };
  }
  if (!fallbackColor || typeof fallbackColor !== 'object') fallbackColor = { r: 0, g: 0, b: 0, a: 1 };
  fallbackColor = (() => {
    const safe = (v, dflt) => {
      try {
        const n = toFiniteNumberOrNull(v);
        return n !== null ? n : dflt;
      } catch {
        return dflt;
      }
    };
    let r; let g; let b; let a;
    try { r = fallbackColor.r; } catch { r = undefined; }
    try { g = fallbackColor.g; } catch { g = undefined; }
    try { b = fallbackColor.b; } catch { b = undefined; }
    try { a = fallbackColor.a; } catch { a = undefined; }
    return { r: safe(r, 0), g: safe(g, 0), b: safe(b, 0), a: safe(a, 1) };
  })();
  const copyFallbackColor = () => ({ r: fallbackColor.r, g: fallbackColor.g, b: fallbackColor.b, a: fallbackColor.a });
  const rootFontSize = (() => {
    let raw;
    try {
      raw = lengthCtx && typeof lengthCtx === 'object' ? lengthCtx.rootFontSize : undefined;
    } catch {
      raw = undefined;
    }
    const n = toFiniteNumberOrNull(raw);
    return n !== null && n >= 0 ? n : 16;
  })();
  const hasUsableViewport = hasUsableViewportDims(
    lengthCtx && typeof lengthCtx === 'object' ? safeCtxGet(lengthCtx, 'viewport') : null,
  );
  // Bare env(...) is a function token rather than a calc() token, so
  // parseLength leaves it unclassified; route it through the same calc path
  // as calc(env(...)) so both share resolution and the viewport gate.
  const parseFilterLengthToken = (tok) => {
    const len = parseLength(tok);
    if (len) return len;
    if (/^env\s*\(/i.test(tok)) return { value: 0, unit: 'calc', expression: tok };
    return null;
  };
  // Without a caller-supplied lengthCtx, font-relative units still resolve
  // (rem/em/ch with the same 16px / 0.5em defaults as resolveLength and
  // evaluateCalc) instead of invalidating the whole filter. Viewport and
  // percent units genuinely need a context and stay fail-closed (null).
  const resolveFilterLength = (len, allowNegative) => {
    let px;
    if (len.unit === 'px') px = len.value;
    else if (len.unit === 'rem' || len.unit === 'em' || len.unit === 'ch') {
      px = resolveLength(len, lengthCtx && typeof lengthCtx === 'object'
        ? lengthCtx
        : { rootFontSize, parentFontSize: rootFontSize });
    } else if (len.unit === 'calc') {
      // Gate calc viewport terms on hasUsableViewport even when a lengthCtx
      // is present but carries no viewport, matching the literal vw/vh
      // path below: evaluateCalc would otherwise silently use a 0 base.
      // Percent terms need no viewport (filter lengths have no percent
      // base, so they evaluate against 0) and stay resolvable.
      const expr = typeof len.expression === 'string' ? len.expression : '';
      const hasViewportTerm = /(?:vw|vh|env\s*\()/i.test(expr);
      if (hasViewportTerm && (!lengthCtx || !hasUsableViewport)) return null;
      if (!lengthCtx) {
        // Font-only calc() resolves with the 16px defaults.
        if (/%/.test(expr)) return null;
        px = resolveLength(len, { rootFontSize, parentFontSize: rootFontSize });
        if (px === null) return null;
      } else {
        px = resolveLength(len, lengthCtx);
      }
    } else if (len.unit === 'vw' || len.unit === 'vh') {
      if (!lengthCtx || !hasUsableViewport) return null;
      px = resolveLength(len, lengthCtx);
    } else {
      if (!lengthCtx) return null;
      px = resolveLength(len, lengthCtx);
    }
    if (px === null || !Number.isFinite(px)) return null;
    if (!allowNegative && px < 0) return null;
    return px;
  };
  const out = [];
  for (const token of tokens) {
    const fn = splitFunctionToken(token);
    if (!fn) return null;
    const name = fn.name.toLowerCase();
    const inner = fn.inner.trim();
    if (name === 'url') {
      if (!inner) return null;
      const args = splitValueTokens(inner);
      if (args.length !== 1) return null;
      let url = args[0];
      if ((url.startsWith('"') && url.endsWith('"')) || (url.startsWith("'") && url.endsWith("'"))) {
        url = url.slice(1, -1);
      }
      if (!url) return null;
      out.push({ type: 'url', url });
      continue;
    }
    if (name === 'drop-shadow') {
      const args = inner ? splitValueTokens(inner) : [];
      if (args.length < 2 || args.length > 4) return null;
      const lengths = [];
      let color = null;
      for (const tok of args) {
        const low = tok.toLowerCase();
        if (low === 'inset') return null;
        if (low === 'currentcolor') {
          if (color !== null) return null;
          color = copyFallbackColor();
          continue;
        }
        let c = null;
        try {
          c = parseColor(tok, fallbackColor);
        } catch {
          c = null;
        }
        if (c) {
          if (color !== null) return null;
          color = c;
          continue;
        }
        // color-mix(...) in the color slot: parseColor already resolves valid
        // mixes to concrete rgba. A color-mix-looking token that failed to
        // parse is malformed input, never a length, so fail closed here
        // instead of falling through to parseLength.
        if (/^color-mix\s*\(/i.test(tok)) return null;
        const len = parseFilterLengthToken(tok);
        if (!len || len.unit === '%' || len.unit === 'auto' || len.unit === 'none') return null;
        const px = resolveFilterLength(len, lengths.length < 2);
        if (px === null) return null;
        lengths.push(px);
      }
      if (lengths.length < 2 || lengths.length > 3) return null;
      out.push({
        type: 'drop-shadow',
        offsetX: lengths[0],
        offsetY: lengths[1],
        blur: lengths.length === 3 ? lengths[2] : 0,
        color: color || copyFallbackColor(),
      });
      continue;
    }
    if (name === 'blur') {
      const args = inner ? splitValueTokens(inner) : [];
      if (args.length > 1) return null;
      let radius = 0;
      if (args.length === 1) {
        const len = parseFilterLengthToken(args[0]);
        if (!len || len.unit === '%' || len.unit === 'auto' || len.unit === 'none') return null;
        radius = resolveFilterLength(len, false);
        if (radius === null || radius < 0) return null;
      }
      out.push({ type: 'blur', value: radius });
      continue;
    }
    if (name === 'hue-rotate') {
      const args = inner ? splitValueTokens(inner) : [];
      if (args.length > 1) return null;
      let value = 0;
      if (args.length === 1) {
        let deg = parseAngleDegrees(args[0]);
        if (deg === null) deg = evaluateFilterMathArgument(args[0], lengthCtx, 'number');
        if (deg === null && FILTER_NUMBER_RE.test(args[0].trim())) {
          const n = Number(args[0].trim());
          if (n === 0) deg = 0;
        }
        if (deg === null) return null;
        value = deg;
      }
      out.push({ type: 'hue-rotate', value });
      continue;
    }
    if (FILTER_ADJUST_FUNCTIONS.has(name)) {
      const args = inner ? splitValueTokens(inner) : [];
      if (args.length > 1) return null;
      let value = 1;
      if (args.length === 1) {
        const tok = args[0];
        let parsed;
        if (tok.endsWith('%') && FILTER_NUMBER_RE.test(tok.slice(0, -1))) {
          const n = Number(tok.slice(0, -1));
          parsed = Number.isFinite(n) ? n / 100 : null;
        } else if (NUMBER_RE.test(tok) || FILTER_NUMBER_RE.test(tok)) {
          parsed = Number(tok);
        } else if (isMathFunctionToken(tok)) {
          parsed = evaluateFilterMathArgument(tok, lengthCtx, 'number');
        } else {
          parsed = null;
        }
        if (parsed === null || !Number.isFinite(parsed) || parsed < 0) return null;
        if (FILTER_CLAMPED_FUNCTIONS.has(name)) parsed = Math.min(1, parsed);
        value = parsed;
      }
      out.push({ type: name, value });
      continue;
    }
    return null;
  }
  return out;
}

/**
 * Parse `font-variant-numeric` keywords into a normalized token array.
 * `normal` is returned as `['normal']` and cannot be combined with other
 * keywords; duplicates, conflicting pairs (lining/oldstyle, proportional/
 * tabular, diagonal/stacked fractions) and unknown keywords yield null.
 *
 * @param {string} text
 * @returns {string[]|null}
 */
export function parseFontVariantNumeric(text) {
  if (typeof text !== 'string') return null;
  const tokens = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  if (tokens.includes('normal')) return tokens.length === 1 ? ['normal'] : null;
  const seen = new Set();
  for (const tok of tokens) {
    if (!FONT_VARIANT_NUMERIC_KEYWORDS.has(tok) || seen.has(tok)) return null;
    seen.add(tok);
  }
  for (const [a, b] of FONT_VARIANT_NUMERIC_CONFLICTS) {
    if (seen.has(a) && seen.has(b)) return null;
  }
  return tokens;
}

/**
 * Normalize `object-position` (1-2 keyword/length-percentage values) into a
 * canonical `"x y"` string (horizontal component first; keywords lowercased).
 * Missing components default to `center`. Returns null for invalid tokens,
 * malformed `calc()/min()/max()/clamp()` math, more than two components, or
 * two values on the same axis.
 *
 * @param {string} text
 * @returns {string|null}
 */
export function parseObjectPosition(text) {
  if (typeof text !== 'string') return null;
  const tokens = splitValueTokens(text.trim());
  if (tokens.length < 1 || tokens.length > 2) return null;
  const items = [];
  for (const tok of tokens) {
    const low = tok.trim().toLowerCase();
    if (low === 'left' || low === 'right' || low === 'top' || low === 'bottom' || low === 'center') {
      const axis = low === 'left' || low === 'right' ? 'h' : (low === 'top' || low === 'bottom' ? 'v' : 'both');
      items.push({ kind: 'keyword', value: low, axis, text: low });
      continue;
    }
    const len = parseLength(tok);
    if (!len || len.unit === 'auto' || len.unit === 'none') return null;
    if (len.unit === 'calc' && !checkMathExpression(len.expression).valid) return null;
    items.push({ kind: 'length', axis: 'both', text: tok.trim() });
  }
  const center = { kind: 'keyword', value: 'center', axis: 'both', text: 'center' };
  let x;
  let y;
  if (items.length === 1) {
    const it = items[0];
    if (it.axis === 'v') {
      x = center;
      y = it;
    } else {
      x = it;
      y = center;
    }
  } else {
    let [a, b] = items;
    if (a.axis === 'v' && (b.axis === 'h' || (b.kind === 'keyword' && b.value === 'center'))) [a, b] = [b, a];
    else if (a.kind === 'keyword' && a.value === 'center' && b.axis === 'h') [a, b] = [b, a];
    if (a.axis === 'h' && b.axis === 'h') return null;
    if (a.axis === 'v' && b.axis === 'v') return null;
    if (a.axis === 'v') return null;
    if (b.axis === 'h') return null;
    x = a;
    y = b;
  }
  if ((x.kind === 'keyword' && x.axis === 'v') || (y.kind === 'keyword' && y.axis === 'h')) return null;
  return `${x.text} ${y.text}`;
}

const CONTENT_UNSUPPORTED_FUNCTIONS = new Set(['attr', 'counter', 'counters', 'url']);
const CONTENT_QUOTE_KEYWORDS = new Set(['open-quote', 'close-quote', 'no-open-quote', 'no-close-quote']);

function isCssWhitespaceChar(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function isHexDigitChar(ch) {
  return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
}

// Decode one CSS string literal (`"..."` / `'...'`) starting at `start` (the opening quote).
// Returns `{ text, end }` where `end` is the index after the closing quote, or null when the
// literal is unterminated or contains an unescaped newline (a CSS bad-string token).
function decodeCssStringLiteral(source, start) {
  const quote = source[start];
  if (quote !== '"' && quote !== "'") return null;
  let i = start + 1;
  let out = '';
  while (i < source.length) {
    const ch = source[i];
    if (ch === quote) return { text: out, end: i + 1 };
    if (ch === '\\') {
      if (i + 1 >= source.length) return null;
      const next = source[i + 1];
      if (next === '\n' || next === '\f') {
        i += 2;
        continue;
      }
      if (next === '\r') {
        i += source[i + 2] === '\n' ? 3 : 2;
        continue;
      }
      if (isHexDigitChar(next)) {
        let j = i + 1;
        let hex = '';
        while (j < source.length && hex.length < 6 && isHexDigitChar(source[j])) {
          hex += source[j];
          j += 1;
        }
        if (j < source.length && isCssWhitespaceChar(source[j])) {
          if (source[j] === '\r' && source[j + 1] === '\n') j += 2;
          else j += 1;
        }
        const codePoint = parseInt(hex, 16);
        out += codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)
          ? '\ufffd'
          : String.fromCodePoint(codePoint);
        i = j;
        continue;
      }
      out += next;
      i += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === '\f') return null;
    out += ch;
    i += 1;
  }
  return null;
}

/**
 * Parse a CSS `content` declaration value into generated-text metadata.
 *
 * Supported grammar (after `var()` resolution and after CSS-wide keywords are
 * handled by the cascade):
 *   - `none` / `normal` keywords -> `kind: 'none' | 'normal'`, empty `text`;
 *   - one or more adjacent CSS string literals (`"a" 'b'`), decoded with CSS
 *     string escapes (hex escapes with optional trailing whitespace, escaped
 *     quotes/backslashes, line continuations) -> `kind: 'string'`, decoded
 *     concatenation in `text`;
 *   - `attr(...)`, `counter(...)`, `counters(...)`, `url(...)` functions and the
 *     quote keywords (`open-quote`, `close-quote`, `no-open-quote`,
 *     `no-close-quote`) are recognized but unsupported -> `kind: 'unsupported'`,
 *     empty `text`, and the encountered names in `unsupported` (the runtime
 *     treats unsupported content as no text; mixed values such as
 *     `"x" attr(data-y)` are unsupported as a whole).
 *
 * Malformed values (unterminated strings, unescaped newlines in strings,
 * unknown identifiers/functions, stray tokens, unbalanced parentheses, or
 * unsupported grammar such as alt-text `/` values) return null so the cascade
 * can ignore the declaration. `raw` is the trimmed declaration value verbatim
 * and `text` is the decoded plain string.
 *
 * @param {string} text
 * @returns {{kind:'string'|'none'|'normal'|'unsupported', raw:string, text:string, unsupported:string[]}|null}
 */
export function parseCssContent(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'none') return { kind: 'none', raw: trimmed, text: '', unsupported: [] };
  if (lower === 'normal') return { kind: 'normal', raw: trimmed, text: '', unsupported: [] };
  const unsupported = [];
  let decoded = '';
  let sawComponent = false;
  let i = 0;
  while (i < trimmed.length) {
    while (i < trimmed.length && isCssWhitespaceChar(trimmed[i])) i += 1;
    if (i >= trimmed.length) break;
    const ch = trimmed[i];
    if (ch === '"' || ch === "'") {
      const token = decodeCssStringLiteral(trimmed, i);
      if (token === null) return null;
      sawComponent = true;
      decoded += token.text;
      i = token.end;
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '-') {
      let j = i + 1;
      while (j < trimmed.length && /[A-Za-z0-9_-]/.test(trimmed[j])) j += 1;
      const name = trimmed.slice(i, j).toLowerCase();
      if (j < trimmed.length && trimmed[j] === '(') {
        let depth = 0;
        let k = j;
        while (k < trimmed.length) {
          const c = trimmed[k];
          if (c === '"' || c === "'") {
            const token = decodeCssStringLiteral(trimmed, k);
            if (token === null) return null;
            k = token.end;
            continue;
          }
          if (c === '\\') {
            k += 2;
            continue;
          }
          if (c === '(') depth += 1;
          else if (c === ')') {
            depth -= 1;
            if (depth === 0) {
              k += 1;
              break;
            }
          }
          k += 1;
        }
        if (depth !== 0) return null;
        if (!CONTENT_UNSUPPORTED_FUNCTIONS.has(name)) return null;
        sawComponent = true;
        if (!unsupported.includes(name)) unsupported.push(name);
        i = k;
        continue;
      }
      if (!CONTENT_QUOTE_KEYWORDS.has(name)) return null;
      sawComponent = true;
      if (!unsupported.includes(name)) unsupported.push(name);
      i = j;
      continue;
    }
    return null;
  }
  if (!sawComponent) return null;
  if (unsupported.length > 0) return { kind: 'unsupported', raw: trimmed, text: '', unsupported };
  return { kind: 'string', raw: trimmed, text: decoded, unsupported: [] };
}

function findMatchingBrace(text, openIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === String.fromCharCode(92) && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseKeyframeSelectorOffset(token) {
  const t = String(token).trim().toLowerCase();
  if (t === 'from') return 0;
  if (t === 'to') return 1;
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))%$/.exec(t);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  return value / 100;
}

/**
 * Parse `@keyframes` CSS text into structured frame records. Accepts one or
 * more `@keyframes <name> { ... }` blocks (vendor prefixes allowed). Each
 * block yields `{ name, frames: [{ offset, declarations }] }` where `offset`
 * is a 0..1 fraction (`from` -> 0, `to` -> 1, `<pct>%` -> pct/100) and
 * `declarations` maps kebab-case property names to trimmed string values
 * (`!important` is stripped). Property names are normalized like resolver
 * rule declarations (camelCase -> kebab-case, vendor prefix stripped, M656)
 * so the render-plan sampler's kebab lookups hit them. Duplicate offsets keep
 * every declaration in order. Names are returned verbatim. Returns null for
 * empty input or any malformed block so callers keep their fail-safe path.
 *
 * @param {string} text
 * @returns {Array<{name:string, frames:Array<{offset:number, declarations:Object<string,string>}>}>|null}
 */
export function parseKeyframes(text) {
  if (typeof text !== 'string') return null;
  const src = stripCssCommentsForKeyframes(text);
  const blocks = [];
  let pos = 0;
  while (pos < src.length) {
    while (pos < src.length && /[\s;]/.test(src[pos])) pos += 1;
    if (pos >= src.length) break;
    const head = /^@(?:-(?:webkit|moz|ms|o)-)?keyframes\s+([^\s{]+)\s*\{/i.exec(src.slice(pos));
    if (!head) return null;
    const name = head[1];
    if (!name || name === '{' || name === '}') return null;
    const open = pos + head[0].length - 1;
    const close = findMatchingBrace(src, open);
    if (close < 0) return null;
    const body = src.slice(open + 1, close);
    const frames = parseKeyframeBody(body);
    if (frames === null) return null;
    blocks.push({ name, frames });
    pos = close + 1;
  }
  return blocks.length > 0 ? blocks : null;
}

function stripCssCommentsForKeyframes(text) {
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      out += ch;
      if (ch === String.fromCharCode(92) && i + 1 < text.length) {
        out += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function parseKeyframeBody(body) {
  const frames = [];
  let pos = 0;
  while (pos < body.length) {
    while (pos < body.length && /[\s;]/.test(body[pos])) pos += 1;
    if (pos >= body.length) break;
    const open = body.indexOf('{', pos);
    if (open < 0) return null;
    const selectorRaw = body.slice(pos, open).trim();
    if (!selectorRaw) return null;
    const close = findMatchingBrace(body, open);
    if (close < 0) return null;
    const declarations = parseKeyframeDeclarations(body.slice(open + 1, close));
    if (declarations === null) return null;
    const selectors = selectorRaw.split(',').map((s) => s.trim()).filter(Boolean);
    if (selectors.length === 0) return null;
    for (const sel of selectors) {
      const offset = parseKeyframeSelectorOffset(sel);
      if (offset === null) return null;
      frames.push({ offset, declarations: { ...declarations } });
    }
    pos = close + 1;
  }
  return frames.length > 0 ? frames : null;
}

function normalizeKeyframePropertyName(prop) {
  let p = String(prop).trim();
  if (!p || p.startsWith('--')) return p;
  // Camel split only at real word boundaries (lower/digit -> upper, acronym -> word);
  // a dash per capital would mangle all-caps names like OPACITY into p-a-c-i-t-y.
  // Lowercase afterwards: CSS property names are ASCII case-insensitive.
  p = p.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2').toLowerCase();
  p = p.replace(/^-(webkit|moz|ms|o)-/, '').replace(/^(webkit|moz|ms|o)-/, '');
  return p;
}

function parseKeyframeDeclarations(text) {
  const declarations = {};
  const parts = splitTopLevel(text, ';');
  for (const part of parts) {
    const piece = part.trim();
    if (!piece) continue;
    const colon = piece.indexOf(':');
    if (colon <= 0) return null;
    const prop = normalizeKeyframePropertyName(piece.slice(0, colon));
    let value = piece.slice(colon + 1).trim();
    if (!prop || !value) return null;
    value = value.replace(/!important\s*$/i, '').trim();
    if (!value) return null;
    declarations[prop] = value;
  }
  return declarations;
}

const ANIMATION_TIMING_KEYWORDS = new Set(['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end']);
const ANIMATION_DIRECTION_KEYWORDS = new Set(['normal', 'reverse', 'alternate', 'alternate-reverse']);
const ANIMATION_FILL_MODE_KEYWORDS = new Set(['none', 'forwards', 'backwards', 'both']);
const ANIMATION_PLAY_STATE_KEYWORDS = new Set(['running', 'paused']);
const CSS_TIME_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(ms|s)$/i;
const CSS_IDENT_RE = /^-?[A-Za-z_][A-Za-z0-9_-]*$/;

function parseCssTimeSeconds(token) {
  if (typeof token !== 'string') return null;
  const m = CSS_TIME_RE.exec(token.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  return m[2].toLowerCase() === 'ms' ? n / 1000 : n;
}

/**
 * Parse one CSS `<time>` token (`1s`, `.2s`, `200ms`, `-50ms`) into seconds.
 * Returns null for anything else. Values are not rounded.
 *
 * @param {string} text
 * @returns {number|null}
 */
export function parseCssTime(text) {
  return parseCssTimeSeconds(text);
}

function isAnimationTimingToken(token) {
  if (typeof token !== 'string') return false;
  const t = token.trim();
  if (ANIMATION_TIMING_KEYWORDS.has(t.toLowerCase())) return true;
  const low = t.toLowerCase();
  if (low.startsWith('cubic-bezier(') && low.endsWith(')')) {
    const parts = t.slice(t.indexOf('(') + 1, -1).split(',').map((p) => p.trim());
    if (parts.length !== 4) return false;
    const nums = parts.map((p) => (NUMBER_RE.test(p) ? Number(p) : NaN));
    return nums.every((n) => Number.isFinite(n)) && nums[0] >= 0 && nums[0] <= 1 && nums[2] >= 0 && nums[2] <= 1;
  }
  if (low.startsWith('steps(') && low.endsWith(')')) {
    const parts = t.slice(t.indexOf('(') + 1, -1).split(',').map((p) => p.trim());
    if (parts.length < 1 || parts.length > 2) return false;
    if (!/^[+]?\d+$/.test(parts[0])) return false;
    const count = Number(parts[0]);
    if (!Number.isInteger(count) || count < 1) return false;
    if (parts.length === 2) {
      const pos = parts[1].toLowerCase();
      if (!['jump-start', 'jump-end', 'jump-none', 'jump-both', 'start', 'end'].includes(pos)) return false;
      if (pos === 'jump-none' && count < 2) return false;
    }
    return true;
  }
  return false;
}

function splitCommaList(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const parts = splitTopLevel(text, ',').map((p) => p.trim());
  if (parts.length === 0 || parts.some((p) => !p)) return null;
  return parts;
}

const ANIMATION_DEFAULTS = Object.freeze({
  name: null, duration: 0, delay: 0, timingFunction: 'ease',
  iterationCount: 1, direction: 'normal', fillMode: 'none', playState: 'running',
});
const TRANSITION_DEFAULTS = Object.freeze({
  property: 'all', duration: 0, delay: 0, timingFunction: 'ease',
});

/**
 * Parse a CSS `animation` shorthand into the structured record shape checked by
 * `validateAnimationRecord` in air-contracts/side-records.mjs (times in
 * seconds, `iterationCount` a positive number or `'infinite'`). Comma-separated
 * animations yield an array of records. A single animation without a comma
 * yields one record (not wrapped). Defaults follow CSS initial values
 * (duration/delay 0, timingFunction `ease`, iterationCount 1, direction
 * `normal`, fillMode `none`, playState `running`, name null). The first time
 * token is the duration, the second is the delay; a negative duration, a
 * second timing/direction/fill/play-state token, an unknown token, or a
 * second name yields null (CSS invalid-declaration semantics). `none` as
 * the only non-time token yields a record with `name: null`. `none` and the
 * other fill-mode keywords are ambiguous between fill-mode and name: the
 * first such token fills the fill-mode slot and a second one becomes the
 * name (matching Chrome), unless a name is already set, in which case a
 * second fill keyword invalidates the declaration.
 *
 * @param {string} text
 * @returns {object|object[]|null}
 */
export function parseAnimationShorthand(text) {
  if (typeof text !== 'string') return null;
  const items = splitCommaList(text);
  if (items === null) return null;
  const records = [];
  for (const item of items) {
    const tokens = splitValueTokens(item);
    if (tokens.length === 0) return null;
    const rec = { ...ANIMATION_DEFAULTS };
    let timeCount = 0;
    let seenTiming = false;
    let seenDirection = false;
    let seenFill = false;
    let seenPlay = false;
    let seenIteration = false;
    let seenName = false;
    for (const tok of tokens) {
      const low = tok.toLowerCase();
      const secs = parseCssTimeSeconds(tok);
      if (secs !== null) {
        if (timeCount === 0) {
          if (secs < 0) return null;
          rec.duration = secs;
        } else if (timeCount === 1) {
          rec.delay = secs;
        } else return null;
        timeCount += 1;
        continue;
      }
      if (isAnimationTimingToken(tok)) {
        if (seenTiming) return null;
        seenTiming = true;
        rec.timingFunction = tok;
        continue;
      }
      if (low === 'infinite') {
        if (seenIteration) return null;
        seenIteration = true;
        rec.iterationCount = 'infinite';
        continue;
      }
      if (/^\d+\.?\d*$/.test(tok) || /^\.\d+$/.test(tok)) {
        if (seenIteration) return null;
        const n = Number(tok);
        if (!Number.isFinite(n) || !(n > 0)) return null;
        seenIteration = true;
        rec.iterationCount = n;
        continue;
      }
      if (ANIMATION_DIRECTION_KEYWORDS.has(low)) {
        if (seenDirection) return null;
        seenDirection = true;
        rec.direction = low;
        continue;
      }
      if (ANIMATION_FILL_MODE_KEYWORDS.has(low)) {
        if (seenFill) {
          if (seenName) return null;
          seenName = true;
          rec.name = tok;
          continue;
        }
        seenFill = true;
        rec.fillMode = low;
        continue;
      }
      if (ANIMATION_PLAY_STATE_KEYWORDS.has(low)) {
        if (seenPlay) return null;
        seenPlay = true;
        rec.playState = low;
        continue;
      }
      if (low === 'none') {
        if (seenName) return null;
        seenName = true;
        rec.name = null;
        continue;
      }
      if (!CSS_IDENT_RE.test(tok)) return null;
      if (seenName) return null;
      seenName = true;
      rec.name = tok;
    }
    records.push(rec);
  }
  return records.length === 1 ? records[0] : records;
}

/**
 * Parse a CSS `transition` shorthand into the structured record shape checked
 * by `validateTransitionRecord` (times in seconds). Comma-separated
 * transitions yield an array; a single transition yields one record.
 * Defaults: property `all`, duration/delay 0, timingFunction `ease`.
 * The first time token is the duration, the second is the delay; a negative
 * duration, a second timing token, an unknown token, or a second property
 * yields null. `none` yields the default record with `property: 'none'`
 * (and any times/timing present are kept, matching CSS parse behavior for
 * `none` items only when it is the sole property token).
 *
 * @param {string} text
 * @returns {object|object[]|null}
 */
export function parseTransitionShorthand(text) {
  if (typeof text !== 'string') return null;
  const items = splitCommaList(text);
  if (items === null) return null;
  const records = [];
  for (const item of items) {
    const tokens = splitValueTokens(item);
    if (tokens.length === 0) return null;
    const rec = { ...TRANSITION_DEFAULTS };
    let timeCount = 0;
    let seenTiming = false;
    let seenProperty = false;
    for (const tok of tokens) {
      const low = tok.toLowerCase();
      const secs = parseCssTimeSeconds(tok);
      if (secs !== null) {
        if (timeCount === 0) {
          if (secs < 0) return null;
          rec.duration = secs;
        } else if (timeCount === 1) {
          rec.delay = secs;
        } else return null;
        timeCount += 1;
        continue;
      }
      if (isAnimationTimingToken(tok)) {
        if (seenTiming) return null;
        seenTiming = true;
        rec.timingFunction = tok;
        continue;
      }
      if (low === 'all' || low === 'none' || CSS_IDENT_RE.test(tok) || tok.startsWith('--')) {
        if (seenProperty) return null;
        seenProperty = true;
        rec.property = tok;
        continue;
      }
      return null;
    }
    records.push(rec);
  }
  return records.length === 1 ? records[0] : records;
}

function parseAnimationLonghandValue(prop, value) {
  const v = String(value).trim();
  const low = v.toLowerCase();
  switch (prop) {
    case 'animation-name': {
      if (low === 'none') return { name: null };
      return CSS_IDENT_RE.test(v) ? { name: v } : null;
    }
    case 'animation-duration': {
      const s = parseCssTimeSeconds(v);
      return s !== null && s >= 0 ? { duration: s } : null;
    }
    case 'animation-delay': {
      const s = parseCssTimeSeconds(v);
      return s !== null ? { delay: s } : null;
    }
    case 'animation-timing-function':
      return isAnimationTimingToken(v) ? { timingFunction: v } : null;
    case 'animation-iteration-count': {
      if (low === 'infinite') return { iterationCount: 'infinite' };
      if (!(/^\d+\.?\d*$/.test(v) || /^\.\d+$/.test(v))) return null;
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? { iterationCount: n } : null;
    }
    case 'animation-direction':
      return ANIMATION_DIRECTION_KEYWORDS.has(low) ? { direction: low } : null;
    case 'animation-fill-mode':
      return ANIMATION_FILL_MODE_KEYWORDS.has(low) ? { fillMode: low } : null;
    case 'animation-play-state':
      return ANIMATION_PLAY_STATE_KEYWORDS.has(low) ? { playState: low } : null;
    default:
      return null;
  }
}

function parseTransitionLonghandValue(prop, value) {
  const v = String(value).trim();
  const low = v.toLowerCase();
  switch (prop) {
    case 'transition-property': {
      if (low === 'all' || low === 'none') return { property: low };
      return CSS_IDENT_RE.test(v) || v.startsWith('--') ? { property: v } : null;
    }
    case 'transition-duration': {
      const s = parseCssTimeSeconds(v);
      return s !== null && s >= 0 ? { duration: s } : null;
    }
    case 'transition-delay': {
      const s = parseCssTimeSeconds(v);
      return s !== null ? { delay: s } : null;
    }
    case 'transition-timing-function':
      return isAnimationTimingToken(v) ? { timingFunction: v } : null;
    default:
      return null;
  }
}

function normalizeDeclKeys(decls) {
  const norm = {};
  for (const [k, v] of Object.entries(decls)) {
    norm[k.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()] = v;
  }
  return norm;
}

/**
 * Normalize animation longhand declarations (`animation-name`, `-duration`,
 * `-delay`, `-timing-function`, `-iteration-count`, `-direction`,
 * `-fill-mode`, `-play-state`) into one structured record (seconds,
 * validator-compatible shape). `decls` maps kebab-case or camelCase
 * longhand names to string values; list values cycle per CSS repetition
 * rules against the longest list length. A malformed item in any present
 * longhand yields null. Unknown keys are ignored. Absent longhands take
 * CSS initial values.
 *
 * @param {Object<string,string>} decls
 * @returns {object|null}
 */
export function parseAnimationLonghands(decls) {
  if (!decls || typeof decls !== 'object') return null;
  const norm = normalizeDeclKeys(decls);
  const props = ['animation-name', 'animation-duration', 'animation-delay',
    'animation-timing-function', 'animation-iteration-count', 'animation-direction',
    'animation-fill-mode', 'animation-play-state'];
  const lists = {};
  let maxLen = 1;
  for (const p of props) {
    if (!(p in norm)) continue;
    const parts = splitCommaList(String(norm[p]));
    if (parts === null) return null;
    lists[p] = parts;
    if (parts.length > maxLen) maxLen = parts.length;
  }
  const records = [];
  for (let i = 0; i < maxLen; i += 1) {
    const rec = { ...ANIMATION_DEFAULTS };
    for (const p of props) {
      if (!(p in lists)) continue;
      const raw = lists[p][i % lists[p].length];
      const partial = parseAnimationLonghandValue(p, raw);
      if (partial === null) return null;
      Object.assign(rec, partial);
    }
    records.push(rec);
  }
  return records.length === 1 ? records[0] : records;
}

/**
 * Normalize transition longhand declarations (`transition-property`,
 * `-duration`, `-delay`, `-timing-function`) into structured record(s)
 * (seconds, validator-compatible shape). List values cycle per CSS
 * repetition rules. A malformed item yields null. Unknown keys ignored.
 *
 * @param {Object<string,string>} decls
 * @returns {object|null}
 */
export function parseTransitionLonghands(decls) {
  if (!decls || typeof decls !== 'object') return null;
  const norm = normalizeDeclKeys(decls);
  const props = ['transition-property', 'transition-duration', 'transition-delay', 'transition-timing-function'];
  const lists = {};
  let maxLen = 1;
  for (const p of props) {
    if (!(p in norm)) continue;
    const parts = splitCommaList(String(norm[p]));
    if (parts === null) return null;
    lists[p] = parts;
    if (parts.length > maxLen) maxLen = parts.length;
  }
  const records = [];
  for (let i = 0; i < maxLen; i += 1) {
    const rec = { ...TRANSITION_DEFAULTS };
    for (const p of props) {
      if (!(p in lists)) continue;
      const raw = lists[p][i % lists[p].length];
      const partial = parseTransitionLonghandValue(p, raw);
      if (partial === null) return null;
      Object.assign(rec, partial);
    }
    records.push(rec);
  }
  return records.length === 1 ? records[0] : records;
}

export const ANIMATION_LONGHAND_PROPS = Object.freeze([
  'animation-name', 'animation-duration', 'animation-delay',
  'animation-timing-function', 'animation-iteration-count', 'animation-direction',
  'animation-fill-mode', 'animation-play-state',
]);

export const TRANSITION_LONGHAND_PROPS = Object.freeze([
  'transition-property', 'transition-duration', 'transition-delay', 'transition-timing-function',
]);

function formatCssSeconds(seconds) {
  const n = Number(seconds);
  return `${Object.is(n, -0) ? 0 : n}s`;
}

function formatIterationCount(value) {
  return value === 'infinite' ? 'infinite' : String(value);
}

/**
 * Serialize one structured animation record (or a list of them) back to CSS
 * `animation` shorthand text. Initial-value fields are elided (duration/delay
 * `0s`, timingFunction `ease`, iterationCount `1`, direction `normal`,
 * fillMode `none`, playState `running`); a null name serializes to `none`.
 * A record list whose items are all fully default serializes to `'none'`.
 * Returns null for malformed records. Round-trip stable:
 * `parseAnimationShorthand(serializeAnimationShorthand(r))` deep-equals `r`
 * for every record produced by the parsers.
 *
 * @param {object|object[]} record
 * @returns {string|null}
 */
export function serializeAnimationShorthand(record) {
  const records = Array.isArray(record) ? record : [record];
  if (records.length === 0) return null;
  const parts = [];
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') return null;
    const name = rec.name === undefined ? null : rec.name;
    const duration = rec.duration === undefined ? 0 : Number(rec.duration);
    const delay = rec.delay === undefined ? 0 : Number(rec.delay);
    const timingFunction = rec.timingFunction === undefined ? 'ease' : String(rec.timingFunction);
    const iterationCount = rec.iterationCount === undefined ? 1 : rec.iterationCount;
    const direction = rec.direction === undefined ? 'normal' : String(rec.direction).toLowerCase();
    const fillMode = rec.fillMode === undefined ? 'none' : String(rec.fillMode).toLowerCase();
    const playState = rec.playState === undefined ? 'running' : String(rec.playState).toLowerCase();
    if (!Number.isFinite(duration) || duration < 0 || !Number.isFinite(delay)) return null;
    if (!isAnimationTimingToken(timingFunction)) return null;
    if (!(iterationCount === 'infinite' || (Number.isFinite(Number(iterationCount)) && Number(iterationCount) > 0))) return null;
    if (!ANIMATION_DIRECTION_KEYWORDS.has(direction)) return null;
    if (!ANIMATION_FILL_MODE_KEYWORDS.has(fillMode)) return null;
    if (!ANIMATION_PLAY_STATE_KEYWORDS.has(playState)) return null;
    if (name !== null && !CSS_IDENT_RE.test(String(name))) return null;
    const tokens = [];
    // Ambiguous names (fill-mode keywords, incl. the string 'none') and the
    // null name with a non-none fill-mode need the fill-mode token first:
    // the parser assigns the first fill keyword to the fill-mode slot, so
    // the name token must come last to land in the name slot.
    const ambiguous = name === null
      ? fillMode !== 'none'
      : ANIMATION_FILL_MODE_KEYWORDS.has(String(name).toLowerCase());
    if (ambiguous) tokens.push(fillMode);
    else if (name !== null) tokens.push(String(name));
    if (duration !== 0 || delay !== 0) tokens.push(formatCssSeconds(duration));
    if (delay !== 0) tokens.push(formatCssSeconds(delay));
    if (String(timingFunction).toLowerCase() !== 'ease') tokens.push(timingFunction);
    if (iterationCount !== 1) tokens.push(formatIterationCount(iterationCount));
    if (direction !== 'normal') tokens.push(direction);
    if (ambiguous && name !== null) tokens.push(String(name));
    else if (ambiguous) tokens.push('none');
    else if (name === null) tokens.push('none');
    else if (fillMode !== 'none') tokens.push(fillMode);
    if (playState !== 'running') tokens.push(playState);
    parts.push(tokens.join(' '));
  }
  return parts.join(', ');
}

/**
 * Serialize one structured transition record (or a list of them) back to CSS
 * `transition` shorthand text. Initial-value fields are elided (duration/delay
 * `0s`, timingFunction `ease`); a missing property serializes to `all`.
 * Returns null for malformed records. Round-trip stable for records produced
 * by the parsers.
 *
 * @param {object|object[]} record
 * @returns {string|null}
 */
export function serializeTransitionShorthand(record) {
  const records = Array.isArray(record) ? record : [record];
  if (records.length === 0) return null;
  const parts = [];
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') return null;
    const property = rec.property === undefined ? 'all' : String(rec.property);
    const duration = rec.duration === undefined ? 0 : Number(rec.duration);
    const delay = rec.delay === undefined ? 0 : Number(rec.delay);
    const timingFunction = rec.timingFunction === undefined ? 'ease' : String(rec.timingFunction);
    if (!Number.isFinite(duration) || duration < 0 || !Number.isFinite(delay)) return null;
    if (!isAnimationTimingToken(timingFunction)) return null;
    if (!(property === 'all' || property === 'none' || CSS_IDENT_RE.test(property) || property.startsWith('--'))) return null;
    const tokens = [property];
    if (duration !== 0 || delay !== 0) tokens.push(formatCssSeconds(duration));
    if (delay !== 0) tokens.push(formatCssSeconds(delay));
    if (String(timingFunction).toLowerCase() !== 'ease') tokens.push(timingFunction);
    parts.push(tokens.join(' '));
  }
  return parts.join(', ');
}

function expandAnimationShorthand(value) {
  const parsed = parseAnimationShorthand(value);
  if (parsed === null) return null;
  const records = Array.isArray(parsed) ? parsed : [parsed];
  const join = (fn) => records.map(fn).join(', ');
  return {
    'animation-name': join((r) => (r.name === null ? 'none' : r.name)),
    'animation-duration': join((r) => formatCssSeconds(r.duration)),
    'animation-delay': join((r) => formatCssSeconds(r.delay)),
    'animation-timing-function': join((r) => r.timingFunction),
    'animation-iteration-count': join((r) => formatIterationCount(r.iterationCount)),
    'animation-direction': join((r) => r.direction),
    'animation-fill-mode': join((r) => r.fillMode),
    'animation-play-state': join((r) => r.playState),
  };
}

function expandTransitionShorthand(value) {
  const parsed = parseTransitionShorthand(value);
  if (parsed === null) return null;
  const records = Array.isArray(parsed) ? parsed : [parsed];
  const join = (fn) => records.map(fn).join(', ');
  return {
    'transition-property': join((r) => r.property),
    'transition-duration': join((r) => formatCssSeconds(r.duration)),
    'transition-delay': join((r) => formatCssSeconds(r.delay)),
    'transition-timing-function': join((r) => r.timingFunction),
  };
}

/**
 * Evaluate a CSS timing function (keyword, `cubic-bezier(...)` or `steps(...)`)
 * at `progress` by delegating to the shared easing engine in
 * `transition/easing.mjs`. Returns null for an unrecognized spec or a
 * non-finite progress instead of throwing. Missing/empty spec means `ease`.
 *
 * @param {string} [spec]
 * @param {number} progress
 * @returns {number|null}
 */
export function evaluateTimingFunction(spec, progress) {
  if (!Number.isFinite(progress)) return null;
  if (typeof spec !== 'string' || !spec.trim()) {
    try { return resolveEasing('ease')(progress); } catch { return null; }
  }
  if (!isEasingToken(spec.trim())) return null;
  try {
    const out = resolveEasing(spec.trim())(progress);
    return Number.isFinite(out) ? out : null;
  } catch {
    return null;
  }
}

function directedProgress(localProgress, iterationIndex, direction) {
  switch (direction) {
    case 'reverse': return 1 - localProgress;
    case 'alternate': return iterationIndex % 2 === 1 ? 1 - localProgress : localProgress;
    case 'alternate-reverse': return iterationIndex % 2 === 0 ? 1 - localProgress : localProgress;
    default: return localProgress;
  }
}

/**
 * Pure virtual-clock sampler for one structured animation record (as produced
 * by `parseAnimationShorthand`/`parseAnimationLonghands`; times in seconds).
 * `elapsedMs` is virtual time since the animation was scheduled. Returns
 * `{ phase, progress, iteration }` where phase is `'before' | 'active' |
 * 'after'`, progress is the direction-adjusted local progress in [0,1]
 * (easing not applied), and iteration is the zero-based iteration index.
 * Before the delay elapses, fill backwards/both yields phase `'before'`
 * with progress at local 0 of iteration 0 (direction applied); otherwise
 * null. After the final iteration, fill forwards/both yields phase
 * `'after'` with progress at the end of the last iteration (direction
 * applied); otherwise null. A zero-duration animation never enters the
 * active phase. Malformed records (missing name-independent fields are
 * defaulted; negative duration, non-positive iterationCount other than
 * `'infinite'`, unknown direction/fillMode) yield null. Boundary
 * comparisons snap float dust: an elapsed time within 1e-6 ms of the delay
 * or total boundary counts as exactly on it, so `2.007s` sampled at
 * `2007ms` (where `2.007 * 1000` is `2007.0000000000002` in float) reports
 * the final phase instead of a stale `active`/`before`.
 *
 * @param {object} spec
 * @param {number} elapsedMs
 * @returns {{phase:string, progress:number, iteration:number}|null}
 */
export function sampleAnimationProgress(spec, elapsedMs) {
  if (!spec || typeof spec !== 'object') return null;
  if (!Number.isFinite(elapsedMs)) return null;
  const duration = spec.duration === undefined ? 0 : Number(spec.duration);
  const delay = spec.delay === undefined ? 0 : Number(spec.delay);
  const iterationCount = spec.iterationCount === undefined ? 1 : spec.iterationCount;
  const direction = spec.direction === undefined ? 'normal' : String(spec.direction).toLowerCase();
  const fillMode = spec.fillMode === undefined ? 'none' : String(spec.fillMode).toLowerCase();
  if (!Number.isFinite(duration) || duration < 0) return null;
  if (!Number.isFinite(delay)) return null;
  if (!ANIMATION_DIRECTION_KEYWORDS.has(direction)) return null;
  if (!ANIMATION_FILL_MODE_KEYWORDS.has(fillMode)) return null;
  let infinite = false;
  let iterations = 1;
  if (iterationCount === 'infinite') {
    infinite = true;
  } else {
    iterations = Number(iterationCount);
    if (!Number.isFinite(iterations) || !(iterations > 0)) return null;
  }
  const localMs = elapsedMs - delay * 1000;
  const durationMs = duration * 1000;
  const totalMs = infinite ? Infinity : durationMs * iterations;
  if (localMs < 0 && localMs > -1e-6) {
    // Float dust at the delay boundary (e.g. delay 2.007s at 2007ms, where
    // 2.007 * 1000 is 2007.0000000000002): treat as exactly on the boundary.
    return sampleAtLocal(0, durationMs, totalMs, iterations, direction, fillMode);
  }
  if (localMs < 0) {
    if (fillMode === 'backwards' || fillMode === 'both') {
      return { phase: 'before', progress: directedProgress(0, 0, direction), iteration: 0 };
    }
    return null;
  }
  return sampleAtLocal(localMs, durationMs, totalMs, iterations, direction, fillMode, infinite);
}

function sampleAtLocal(localMs, durationMs, totalMs, iterations, direction, fillMode, infinite = false) {
  if (!(durationMs > 0)) {
    if (fillMode === 'forwards' || fillMode === 'both') {
      const lastIteration = infinite ? 0 : Math.ceil(iterations) - 1;
      return { phase: 'after', progress: directedProgress(1, Math.max(0, lastIteration), direction), iteration: Math.max(0, lastIteration) };
    }
    return null;
  }
  if (localMs >= totalMs || (Number.isFinite(totalMs) && totalMs - localMs >= 0 && totalMs - localMs < 1e-6)) {
    if (fillMode === 'forwards' || fillMode === 'both') {
      const lastIteration = Math.ceil(iterations) - 1;
      const frac = iterations - Math.floor(iterations);
      const endLocal = frac === 0 ? 1 : frac;
      return { phase: 'after', progress: directedProgress(endLocal, lastIteration, direction), iteration: lastIteration };
    }
    return null;
  }
  let iteration = Math.floor(localMs / durationMs);
  let localProgress = (localMs - iteration * durationMs) / durationMs;
  if (localProgress > 1 - 1e-9 && localProgress <= 1 && Number.isFinite(totalMs) && iteration === Math.ceil(iterations) - 1) {
    // Within float dust of the end of the final iteration: report `after`
    // so exact-boundary samples do not linger one ulp short of done.
    // Intermediate iteration boundaries fall through to the rollover below.
    if (fillMode === 'forwards' || fillMode === 'both') {
      const lastIteration = Math.ceil(iterations) - 1;
      const frac = iterations - Math.floor(iterations);
      const endLocal = frac === 0 ? 1 : frac;
      return { phase: 'after', progress: directedProgress(endLocal, lastIteration, direction), iteration: lastIteration };
    }
    return null;
  }
  if (localProgress > 1 - 1e-9 && localProgress <= 1) {
    iteration += 1;
    localProgress = 0;
  } else if (localProgress < 1e-9 && localProgress >= 0) localProgress = 0;
  return { phase: 'active', progress: directedProgress(localProgress, iteration, direction), iteration };
}
