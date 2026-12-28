// Pure CSS value parsing helpers for the field mapper.
// No Node built-ins, no eval/Function. Colors are straight (non-premultiplied) RGBA in [0, 1].

export const NAMED_COLORS = Object.freeze({
  aliceblue: '#f0f8ff',
  antiquewhite: '#faebd7',
  aqua: '#00ffff',
  aquamarine: '#7fffd4',
  azure: '#f0ffff',
  beige: '#f5f5dc',
  bisque: '#ffe4c4',
  black: '#000000',
  blanchedalmond: '#ffebcd',
  blue: '#0000ff',
  blueviolet: '#8a2be2',
  brown: '#a52a2a',
  burlywood: '#deb887',
  cadetblue: '#5f9ea0',
  chartreuse: '#7fff00',
  chocolate: '#d2691e',
  coral: '#ff7f50',
  cornflowerblue: '#6495ed',
  cornsilk: '#fff8dc',
  crimson: '#dc143c',
  cyan: '#00ffff',
  darkblue: '#00008b',
  darkcyan: '#008b8b',
  darkgoldenrod: '#b8860b',
  darkgray: '#a9a9a9',
  darkgreen: '#006400',
  darkgrey: '#a9a9a9',
  darkkhaki: '#bdb76b',
  darkmagenta: '#8b008b',
  darkolivegreen: '#556b2f',
  darkorange: '#ff8c00',
  darkorchid: '#9932cc',
  darkred: '#8b0000',
  darksalmon: '#e9967a',
  darkseagreen: '#8fbc8f',
  darkslateblue: '#483d8b',
  darkslategray: '#2f4f4f',
  darkslategrey: '#2f4f4f',
  darkturquoise: '#00ced1',
  darkviolet: '#9400d3',
  deeppink: '#ff1493',
  deepskyblue: '#00bfff',
  dimgray: '#696969',
  dimgrey: '#696969',
  dodgerblue: '#1e90ff',
  firebrick: '#b22222',
  floralwhite: '#fffaf0',
  forestgreen: '#228b22',
  fuchsia: '#ff00ff',
  gainsboro: '#dcdcdc',
  ghostwhite: '#f8f8ff',
  gold: '#ffd700',
  goldenrod: '#daa520',
  gray: '#808080',
  green: '#008000',
  greenyellow: '#adff2f',
  grey: '#808080',
  honeydew: '#f0fff0',
  hotpink: '#ff69b4',
  indianred: '#cd5c5c',
  indigo: '#4b0082',
  ivory: '#fffff0',
  khaki: '#f0e68c',
  lavender: '#e6e6fa',
  lavenderblush: '#fff0f5',
  lawngreen: '#7cfc00',
  lemonchiffon: '#fffacd',
  lightblue: '#add8e6',
  lightcoral: '#f08080',
  lightcyan: '#e0ffff',
  lightgoldenrodyellow: '#fafad2',
  lightgray: '#d3d3d3',
  lightgreen: '#90ee90',
  lightgrey: '#d3d3d3',
  lightpink: '#ffb6c1',
  lightsalmon: '#ffa07a',
  lightseagreen: '#20b2aa',
  lightskyblue: '#87cefa',
  lightslategray: '#778899',
  lightslategrey: '#778899',
  lightsteelblue: '#b0c4de',
  lightyellow: '#ffffe0',
  lime: '#00ff00',
  limegreen: '#32cd32',
  linen: '#faf0e6',
  magenta: '#ff00ff',
  maroon: '#800000',
  mediumaquamarine: '#66cdaa',
  mediumblue: '#0000cd',
  mediumorchid: '#ba55d3',
  mediumpurple: '#9370db',
  mediumseagreen: '#3cb371',
  mediumslateblue: '#7b68ee',
  mediumspringgreen: '#00fa9a',
  mediumturquoise: '#48d1cc',
  mediumvioletred: '#c71585',
  midnightblue: '#191970',
  mintcream: '#f5fffa',
  mistyrose: '#ffe4e1',
  moccasin: '#ffe4b5',
  navajowhite: '#ffdead',
  navy: '#000080',
  oldlace: '#fdf5e6',
  olive: '#808000',
  olivedrab: '#6b8e23',
  orange: '#ffa500',
  orangered: '#ff4500',
  orchid: '#da70d6',
  palegoldenrod: '#eee8aa',
  palegreen: '#98fb98',
  paleturquoise: '#afeeee',
  palevioletred: '#db7093',
  papayawhip: '#ffefd5',
  peachpuff: '#ffdab9',
  peru: '#cd853f',
  pink: '#ffc0cb',
  plum: '#dda0dd',
  powderblue: '#b0e0e6',
  purple: '#800080',
  rebeccapurple: '#663399',
  red: '#ff0000',
  rosybrown: '#bc8f8f',
  royalblue: '#4169e1',
  saddlebrown: '#8b4513',
  salmon: '#fa8072',
  sandybrown: '#f4a460',
  seagreen: '#2e8b57',
  seashell: '#fff5ee',
  sienna: '#a0522d',
  silver: '#c0c0c0',
  skyblue: '#87ceeb',
  slateblue: '#6a5acd',
  slategray: '#708090',
  slategrey: '#708090',
  snow: '#fffafa',
  springgreen: '#00ff7f',
  steelblue: '#4682b4',
  tan: '#d2b48c',
  teal: '#008080',
  thistle: '#d8bfd8',
  tomato: '#ff6347',
  turquoise: '#40e0d0',
  violet: '#ee82ee',
  wheat: '#f5deb3',
  white: '#ffffff',
  whitesmoke: '#f5f5f5',
  yellow: '#ffff00',
  yellowgreen: '#9acd32',
});

const NUM_SRC = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?';
const NUM_RE = new RegExp(`^${NUM_SRC}$`, 'i');
const NUM_PREFIX_RE = new RegExp(`^(${NUM_SRC})([a-z%]*)$`, 'i');

function safeString(value) {
  try {
    return String(value);
  } catch {
    return null;
  }
}

function safePeek(obj, key) {
  try {
    if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

// Own enumerable string-keyed snapshot: each key is read through safePeek so
// a throwing getter is copied as undefined instead of leaking. Non-object
// sources (and Proxy traps that throw on ownKeys/getOwnPropertyDescriptor)
// yield an empty object.
function safeOwnCopy(source) {
  const out = {};
  if (source === null || (typeof source !== 'object' && typeof source !== 'function')) return out;
  let keys;
  try {
    keys = Object.keys(source);
  } catch {
    return out;
  }
  for (const key of keys) out[key] = safePeek(source, key);
  return out;
}

function safeCall(fn, receiver, arg) {
  try {
    return { ok: true, value: Reflect.apply(fn, receiver, [arg]) };
  } catch {
    return { ok: false, value: undefined };
  }
}

function describeValue(value) {
  const text = safeString(value);
  return text === null ? `<${typeof value}>` : JSON.stringify(text);
}

export function normalizeNewlines(text) {
  const str = safeString(text);
  return (str === null ? '' : str).replace(/\r\n?/g, '\n');
}

export function toFiniteNumber(value, label) {
  const labelText = safeString(label);
  const what = labelText === null ? 'value' : labelText;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RangeError(`${what}: expected a finite number, got ${String(value)}`);
    }
    return value === 0 ? 0 : value;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (text === '' || !NUM_RE.test(text)) {
      throw new RangeError(`${what}: expected a finite numeric literal, got ${JSON.stringify(value)}`);
    }
    const num = Number(text);
    if (!Number.isFinite(num)) throw new RangeError(`${what}: non-finite number ${text}`);
    return num === 0 ? 0 : num;
  }
  throw new RangeError(`${what}: expected a finite number, got ${describeValue(value)}`);
}

function clamp01(value) {
  if (!(value > 0)) return 0;
  return value > 1 ? 1 : value;
}

function hexPairToUnit(pair) {
  return Number.parseInt(pair, 16) / 255;
}

function parseHexColor(text, label) {
  const hex = text.slice(1);
  if (!/^[0-9a-f]+$/i.test(hex)) throw new RangeError(`${label}: invalid hex color ${text}`);
  if (hex.length === 3 || hex.length === 4) {
    const r = Number.parseInt(hex[0] + hex[0], 16) / 255;
    const g = Number.parseInt(hex[1] + hex[1], 16) / 255;
    const b = Number.parseInt(hex[2] + hex[2], 16) / 255;
    const a = hex.length === 4 ? Number.parseInt(hex[3] + hex[3], 16) / 255 : 1;
    return [r, g, b, a];
  }
  if (hex.length === 6 || hex.length === 8) {
    const r = hexPairToUnit(hex.slice(0, 2));
    const g = hexPairToUnit(hex.slice(2, 4));
    const b = hexPairToUnit(hex.slice(4, 6));
    const a = hex.length === 8 ? hexPairToUnit(hex.slice(6, 8)) : 1;
    return [r, g, b, a];
  }
  throw new RangeError(`${label}: hex color must have 3, 4, 6 or 8 digits, got #${hex}`);
}

function parseRgbChannel(token, label) {
  const match = NUM_PREFIX_RE.exec(token);
  if (!match) throw new RangeError(`${label}: invalid rgb channel ${token}`);
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(value)) throw new RangeError(`${label}: non-finite rgb channel ${token}`);
  if (unit === '') return clamp01(value / 255);
  if (unit === '%') return clamp01(value / 100);
  throw new RangeError(`${label}: unsupported rgb channel unit '${unit}' in ${token}`);
}

function parseAlphaChannel(token, label) {
  if (String(token).trim().toLowerCase() === 'none') return 1;
  const match = NUM_PREFIX_RE.exec(token);
  if (!match) throw new RangeError(`${label}: invalid alpha channel ${token}`);
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(value)) throw new RangeError(`${label}: non-finite alpha channel ${token}`);
  if (unit === '') return clamp01(value);
  if (unit === '%') return clamp01(value / 100);
  throw new RangeError(`${label}: unsupported alpha unit '${unit}' in ${token}`);
}

function parseFunctionalRgb(name, body, label) {
  const text = body.trim();
  if (!text) throw new RangeError(`${label}: empty ${name}() color`);
  if (text.includes(',')) {
    if (text.includes('/')) throw new RangeError(`${label}: cannot mix comma and slash syntax in ${name}()`);
    const parts = text.split(',').map((part) => part.trim());
    const expectAlpha = name === 'rgba';
    if (parts.length !== (expectAlpha ? 4 : 3)) {
      throw new RangeError(`${label}: ${name}() expects ${expectAlpha ? 4 : 3} comma-separated channels, got ${parts.length}`);
    }
    if (parts.some((part) => !part || /\s/.test(part))) {
      throw new RangeError(`${label}: malformed channel in ${name}(${body})`);
    }
    const alpha = parts.length === 4 ? parseAlphaChannel(parts[3], label) : 1;
    return [parseRgbChannel(parts[0], label), parseRgbChannel(parts[1], label), parseRgbChannel(parts[2], label), alpha];
  }
  const slashParts = text.split('/');
  if (slashParts.length > 2) throw new RangeError(`${label}: multiple '/' separators in ${name}()`);
  const channels = slashParts[0].trim().split(/\s+/).filter(Boolean);
  if (channels.length !== 3 || channels.some((part) => part.includes(','))) {
    throw new RangeError(`${label}: ${name}() space syntax requires exactly 3 channels, got ${channels.length}`);
  }
  let alpha = 1;
  if (slashParts.length === 2) {
    const alphaText = slashParts[1].trim();
    if (!alphaText || /\s/.test(alphaText)) throw new RangeError(`${label}: invalid alpha token in ${name}(${body})`);
    alpha = parseAlphaChannel(alphaText, label);
  }
  return [parseRgbChannel(channels[0], label), parseRgbChannel(channels[1], label), parseRgbChannel(channels[2], label), alpha];
}

function hueToRgbHue(angle, unit, label) {
  if (!Number.isFinite(angle)) throw new RangeError(`${label}: non-finite hue ${angle}`);
  let deg;
  if (unit === '' || unit === 'deg') deg = angle;
  else if (unit === 'turn') deg = angle * 360;
  else if (unit === 'rad') deg = (angle * 180) / Math.PI;
  else if (unit === 'grad') deg = angle * 0.9;
  else throw new RangeError(`${label}: unsupported hue unit '${unit}'`);
  if (!Number.isFinite(deg)) throw new RangeError(`${label}: non-finite hue ${angle}`);
  return ((deg % 360) + 360) % 360 / 360;
}

function hue2rgb(p, q, t) {
  let x = t;
  if (x < 0) x += 1;
  if (x > 1) x -= 1;
  if (x < 1 / 6) return p + (q - p) * 6 * x;
  if (x < 1 / 2) return q;
  if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
  return p;
}

function parseFunctionalHsl(name, body, label) {
  const text = body.trim();
  let hToken;
  let sToken;
  let lToken;
  let aToken;
  if (text.includes(',')) {
    // Legacy comma syntax: hsl()/hsla() are aliases (CSS Color 4) — a 4th
    // comma component is alpha and 3 components need no alpha, whichever
    // name is used. A slash alpha may not be mixed with comma channels.
    if (text.includes('/')) throw new RangeError(`${label}: cannot mix comma and slash in ${name}()`);
    const parts = text.split(',').map((part) => part.trim());
    if (parts.length !== 3 && parts.length !== 4) {
      throw new RangeError(`${label}: ${name}() expects 3 components, or 4 with alpha`);
    }
    [hToken, sToken, lToken, aToken] = parts;
  } else {
    const slash = text.split('/');
    if (slash.length > 2) throw new RangeError(`${label}: multiple '/' in ${name}()`);
    const channels = slash[0].trim().split(/\s+/).filter(Boolean);
    if (channels.length !== 3) throw new RangeError(`${label}: hsl space syntax requires 3 channels`);
    [hToken, sToken, lToken] = channels;
    if (slash.length === 2) {
      aToken = slash[1].trim();
      if (!aToken || /\s/.test(aToken)) throw new RangeError(`${label}: invalid alpha token in ${name}(${body})`);
    }
  }
  // `none` components take their initial value (hue 0, saturation/lightness
  // 0%, alpha 1), matching air-style. parseColor lowercases the input unless
  // a var() reference is present, so this also covers direct NONE tokens.
  const isNone = (token) => String(token || '').trim().toLowerCase() === 'none';
  let h = 0;
  if (!isNone(hToken)) {
    const hm = NUM_PREFIX_RE.exec(hToken || '');
    if (!hm) throw new RangeError(`${label}: invalid hue ${hToken}`);
    h = hueToRgbHue(Number(hm[1]), hm[2].toLowerCase(), label);
  }
  const parseHslPercent = (token) => {
    if (isNone(token)) return 0;
    const match = NUM_PREFIX_RE.exec(token || '');
    if (!match || match[2] !== '%') {
      throw new RangeError(`${label}: hsl saturation/lightness must be percentages`);
    }
    const percentValue = Number(match[1]);
    if (!Number.isFinite(percentValue)) throw new RangeError(`${label}: non-finite hsl saturation/lightness ${token}`);
    return clamp01(percentValue / 100);
  };
  const s = parseHslPercent(sToken);
  const l = parseHslPercent(lToken);
  const a = aToken !== undefined ? parseAlphaChannel(aToken, label) : 1;
  if (s === 0) return [l, l, l, a];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue2rgb(p, q, h + 1 / 3), hue2rgb(p, q, h), hue2rgb(p, q, h - 1 / 3), a];
}

// M700 (M685 G11 follow-up): hwb / lab / lch / oklab / oklch mirror
// air-style/values.mjs parseColor. Unlike the parsers above these throw
// RangeError on malformed input (the field-mapper parseColor contract) and
// accept `none` components at their initial values (0; alpha 1). Only the
// space/slash syntax is valid for these functions in CSS Color 4.
function splitSpaceSlashArgs(body, name, label) {
  const text = body.trim();
  if (!text) throw new RangeError(`${label}: empty ${name}() color`);
  if (text.includes(',')) throw new RangeError(`${label}: ${name}() does not accept comma syntax`);
  const slashParts = text.split('/');
  if (slashParts.length > 2) throw new RangeError(`${label}: multiple '/' separators in ${name}()`);
  const channels = slashParts[0].trim().split(/\s+/).filter(Boolean);
  let alpha = 1;
  if (slashParts.length === 2) {
    const alphaText = slashParts[1].trim();
    if (!alphaText || /\s/.test(alphaText)) throw new RangeError(`${label}: invalid alpha token in ${name}(${body})`);
    alpha = alphaText === 'none' ? 1 : parseAlphaChannel(alphaText, label);
  }
  return { channels, alpha };
}

function parseScaledChannel(token, percentScale, noneValue, label, what) {
  const t = String(token).trim().toLowerCase();
  if (t === 'none') return noneValue;
  const m = NUM_PREFIX_RE.exec(t);
  if (!m) throw new RangeError(`${label}: invalid ${what} channel ${token}`);
  const value = Number(m[1]);
  if (!Number.isFinite(value)) throw new RangeError(`${label}: non-finite ${what} channel ${token}`);
  const unit = m[2].toLowerCase();
  if (unit === '') return value;
  if (unit === '%') {
    const scaled = (value / 100) * percentScale;
    if (!Number.isFinite(scaled)) throw new RangeError(`${label}: non-finite ${what} channel ${token}`);
    return scaled;
  }
  throw new RangeError(`${label}: unsupported ${what} channel unit '${unit}' in ${token}`);
}

function parsePercentChannel(token, label, what) {
  const t = String(token).trim().toLowerCase();
  if (t === 'none') return 0;
  const m = NUM_PREFIX_RE.exec(t);
  if (!m || m[2].toLowerCase() !== '%') {
    throw new RangeError(`${label}: ${what} channel must be a percentage, got ${token}`);
  }
  const value = Number(m[1]);
  if (!Number.isFinite(value)) throw new RangeError(`${label}: non-finite ${what} channel ${token}`);
  return value / 100;
}

function parseHueDegrees(token, label) {
  const t = String(token).trim().toLowerCase();
  if (t === 'none') return 0;
  const m = NUM_PREFIX_RE.exec(t);
  if (!m) throw new RangeError(`${label}: invalid hue ${token}`);
  const value = Number(m[1]);
  if (!Number.isFinite(value)) throw new RangeError(`${label}: non-finite hue ${token}`);
  const unit = m[2].toLowerCase();
  let deg;
  if (unit === '' || unit === 'deg') deg = value;
  else if (unit === 'turn') deg = value * 360;
  else if (unit === 'grad') deg = value * 0.9;
  else if (unit === 'rad') deg = (value * 180) / Math.PI;
  else throw new RangeError(`${label}: unsupported hue unit '${unit}' in ${token}`);
  if (!Number.isFinite(deg)) throw new RangeError(`${label}: non-finite hue ${token}`);
  // Reduce to [0, 360) here: callers feed the result into Math.cos/sin
  // directly, and a huge-but-finite hue like 1e308 makes (h * PI / 180)
  // overflow to Infinity, whose cos/sin are NaN — the wide-gamut
  // converters then silently fall back to opaque black. A reduced angle
  // keeps every finite hue finite through the trig step (the hue wraps).
  return ((deg % 360) + 360) % 360;
}

function hslToRgbUnit(hDeg, s, l, a) {
  if (!Number.isFinite(hDeg)) return [0, 0, 0, clamp01(a)];
  const h = (((hDeg % 360) + 360) % 360) / 360;
  if (!Number.isFinite(h)) return [0, 0, 0, clamp01(a)];
  if (s === 0) return [l, l, l, a];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue2rgb(p, q, h + 1 / 3), hue2rgb(p, q, h), hue2rgb(p, q, h - 1 / 3), a];
}

function srgbFromLinearUnit(r, g, b, a) {
  const enc = (c) => {
    if (!Number.isFinite(c)) return c > 0 ? 1 : c < 0 ? 0 : 0;
    return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  };
  return [clamp01(enc(r)), clamp01(enc(g)), clamp01(enc(b)), clamp01(a)];
}

function linearizeSrgbChannel(c) {
  const v = clamp01(c);
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function srgbFromOklabUnit(l, aCh, bCh, alpha) {
  if (!Number.isFinite(l) || !Number.isFinite(aCh) || !Number.isFinite(bCh)) {
    return [0, 0, 0, clamp01(alpha)];
  }
  // Clamp to a range whose cubes stay finite; sRGB encoding clamps to
  // [0, 1] afterwards, so extreme-but-finite inputs saturate like CSS.
  const cl = Math.max(-10, Math.min(10, l));
  const ca = Math.max(-10, Math.min(10, aCh));
  const cb = Math.max(-10, Math.min(10, bCh));
  const l3 = (cl + 0.3963377774 * ca + 0.2158037573 * cb) ** 3;
  const m3 = (cl - 0.1055613458 * ca - 0.0638541728 * cb) ** 3;
  const s3 = (cl - 0.0894841775 * ca - 1.291485548 * cb) ** 3;
  const r = 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
  const g = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
  const b = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3;
  return srgbFromLinearUnit(r, g, b, alpha);
}

function srgbFromLabUnit(l100, aCh, bCh, alpha) {
  if (!Number.isFinite(l100) || !Number.isFinite(aCh) || !Number.isFinite(bCh)) {
    return [0, 0, 0, clamp01(alpha)];
  }
  const cl = Math.max(-1000, Math.min(1000, l100));
  const ca = Math.max(-1000, Math.min(1000, aCh));
  const cb = Math.max(-1000, Math.min(1000, bCh));
  const fy = (cl + 16) / 116;
  const fx = fy + ca / 500;
  const fz = fy - cb / 200;
  const eps = 216 / 24389;
  const kappa = 24389 / 27;
  const xr = fx ** 3 > eps ? fx ** 3 : (116 * fx - 16) / kappa;
  const yr = cl > kappa * eps ? fy ** 3 : cl / kappa;
  const zr = fz ** 3 > eps ? fz ** 3 : (116 * fz - 16) / kappa;
  const x = xr * 0.95047;
  const y = yr;
  const z = zr * 1.08883;
  const r = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
  const g = -0.969266 * x + 1.8760108 * y + 0.041556 * z;
  const b = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
  return srgbFromLinearUnit(r, g, b, alpha);
}

function parseFunctionalHwb(body, label) {
  const { channels, alpha } = splitSpaceSlashArgs(body, 'hwb', label);
  if (channels.length !== 3) throw new RangeError(`${label}: hwb() requires exactly 3 channels, got ${channels.length}`);
  const h = parseHueDegrees(channels[0], label);
  const w = clamp01(parsePercentChannel(channels[1], label, 'hwb whiteness'));
  const b = clamp01(parsePercentChannel(channels[2], label, 'hwb blackness'));
  if (w + b >= 1) {
    const gray = w / (w + b);
    return [gray, gray, gray, alpha];
  }
  const pure = hslToRgbUnit(h, 1, 0.5, 1);
  const f = 1 - w - b;
  return [pure[0] * f + w, pure[1] * f + w, pure[2] * f + w, alpha];
}

function parseFunctionalOklab(body, label) {
  const { channels, alpha } = splitSpaceSlashArgs(body, 'oklab', label);
  if (channels.length !== 3) throw new RangeError(`${label}: oklab() requires exactly 3 channels, got ${channels.length}`);
  const l = parseScaledChannel(channels[0], 1, 0, label, 'oklab lightness');
  const ca = parseScaledChannel(channels[1], 0.4, 0, label, 'oklab a');
  const cb = parseScaledChannel(channels[2], 0.4, 0, label, 'oklab b');
  return srgbFromOklabUnit(l, ca, cb, alpha);
}

function parseFunctionalOklch(body, label) {
  const { channels, alpha } = splitSpaceSlashArgs(body, 'oklch', label);
  if (channels.length !== 3) throw new RangeError(`${label}: oklch() requires exactly 3 channels, got ${channels.length}`);
  const l = parseScaledChannel(channels[0], 1, 0, label, 'oklch lightness');
  const c = Math.max(0, parseScaledChannel(channels[1], 0.4, 0, label, 'oklch chroma'));
  const h = parseHueDegrees(channels[2], label);
  const rad = (h * Math.PI) / 180;
  return srgbFromOklabUnit(l, c * Math.cos(rad), c * Math.sin(rad), alpha);
}

function parseFunctionalLab(body, label) {
  const { channels, alpha } = splitSpaceSlashArgs(body, 'lab', label);
  if (channels.length !== 3) throw new RangeError(`${label}: lab() requires exactly 3 channels, got ${channels.length}`);
  const l = parseScaledChannel(channels[0], 100, 0, label, 'lab lightness');
  const ca = parseScaledChannel(channels[1], 125, 0, label, 'lab a');
  const cb = parseScaledChannel(channels[2], 125, 0, label, 'lab b');
  return srgbFromLabUnit(l, ca, cb, alpha);
}

function parseFunctionalLch(body, label) {
  const { channels, alpha } = splitSpaceSlashArgs(body, 'lch', label);
  if (channels.length !== 3) throw new RangeError(`${label}: lch() requires exactly 3 channels, got ${channels.length}`);
  const l = parseScaledChannel(channels[0], 100, 0, label, 'lch lightness');
  const c = Math.max(0, parseScaledChannel(channels[1], 150, 0, label, 'lch chroma'));
  const h = parseHueDegrees(channels[2], label);
  const rad = (h * Math.PI) / 180;
  return srgbFromLabUnit(l, c * Math.cos(rad), c * Math.sin(rad), alpha);
}

export function extractFunctionCall(raw) {
  if (typeof raw !== 'string') return null;
  const text = normalizeNewlines(raw).trim();
  const nameMatch = /^(-?[a-zA-Z][\w-]*)\s*\(/.exec(text);
  if (!nameMatch) return null;
  const openIdx = nameMatch[0].length - 1;
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        const tail = text.slice(i + 1).trim();
        if (tail !== '') return null;
        return {
          name: nameMatch[1].toLowerCase(),
          args: text.slice(openIdx + 1, i),
          raw: text,
        };
      }
      if (depth < 0) return null;
    }
  }
  return null;
}

const BRACKET_CLOSE = { ')': '(', ']': '[', '}': '{' };

export function splitTopLevel(input, delimiter = ',') {
  if (typeof delimiter !== 'string' || delimiter.length !== 1) {
    throw new TypeError(`splitTopLevel: delimiter must be a single character, got ${describeValue(delimiter)}`);
  }
  const text = normalizeNewlines(input);
  const parts = [];
  let start = 0;
  const stack = [];
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') stack.push(ch);
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.length === 0 || stack[stack.length - 1] !== BRACKET_CLOSE[ch]) {
        throw new RangeError(`splitTopLevel: unbalanced brackets in ${JSON.stringify(text)}`);
      }
      stack.pop();
    } else if (stack.length === 0 && ch === delimiter) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quote || stack.length !== 0) throw new RangeError(`splitTopLevel: unbalanced brackets or quotes in ${JSON.stringify(text)}`);
  parts.push(text.slice(start).trim());
  return parts;
}

const VAR_OPEN_RE = /var\(/i;

export function splitTopLevelWords(input) {
  const text = normalizeNewlines(input).trim();
  if (!text) return [];
  const words = [];
  let start = 0;
  const stack = [];
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') stack.push(ch);
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.length === 0 || stack[stack.length - 1] !== BRACKET_CLOSE[ch]) {
        throw new RangeError(`splitTopLevelWords: unbalanced brackets in ${JSON.stringify(text)}`);
      }
      stack.pop();
    } else if (stack.length === 0 && /\s/.test(ch)) {
      if (i > start) words.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (quote || stack.length !== 0) throw new RangeError(`splitTopLevelWords: unbalanced brackets or quotes in ${JSON.stringify(text)}`);
  if (text.length > start) words.push(text.slice(start));
  return words;
}

export function splitWhitespaceTopLevel(input) {
  return splitTopLevelWords(input);
}

// --- calc()/clamp()/min()/max() evaluation (M802) ---
// Mirrors air-style evaluateCalc semantics (src/air-style/values.mjs):
// lengths carry a kind through + - * /, bare numbers stay unitless, and a
// wrong-kind mix (length + number, % + px in a pure-percentage context,
// division by a length) fails with null so callers apply their own
// throwing contract. Duplicated here because field-mapper is a standalone
// pure module (its only cross-module imports are ir/slots and the batch
// param table); the air-style evaluator takes an air-shaped ctx while
// field-mapper contexts carry fontSizePx/rootPx/percentBasePx/viewport*Px.
// `kind: 'len'` treats both px and % terms as lengths (percentBasePx
// converts % to px); `kind: 'percent'` requires every dimensioned term to
// be a percentage (unitless factors allowed) and reports the value in
// percent units (percentBasePx ignored for the dimension check but still
// used as the % scale, mirroring air-style's percentBase: 100 evaluation).
// Base handling deliberately diverges from air-style defaults (M802
// round 2, rev-m802-r1 p2-1/p2-2/p2-3): air-style invents 16px fonts,
// a 0 viewport and % falls back to vw, which is safe there because its
// callers gate on a lengthCtx and it returns null on failure.
// Field-mapper's bare-token contract instead throws when a required base
// is absent (`1em` needs ctx.fontSizePx, `5%` needs ctx.percentBasePx),
// so evaluateCalc keeps absent bases as null and fails (null) when any
// term needs an unsupplied base — including `%` without a percent base
// (no vw fallback). px-only expressions need no base and always evaluate.
// Nesting deeper than CALC_MAX_DEPTH also fails with null instead of
// overflowing the stack (p2-5; air-style has no cap and RangeErrors).
const CALC_MAX_DEPTH = 128;

function mathContextFrom(ctx) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? (v === 0 ? 0 : v) : null);
  const viewport = safePeek(ctx, 'viewport');
  return {
    parentFontSize: num(safePeek(ctx, 'parentFontSize')) ?? num(safePeek(ctx, 'fontSizePx')),
    rootFontSize: num(safePeek(ctx, 'rootFontSize')) ?? num(safePeek(ctx, 'rootPx')),
    vw: num(safePeek(ctx, 'viewportWidthPx')) ?? num(safePeek(ctx, 'viewportWidth')) ?? num(safePeek(viewport, 'width')),
    vh: num(safePeek(ctx, 'viewportHeightPx')) ?? num(safePeek(ctx, 'viewportHeight')) ?? num(safePeek(viewport, 'height')),
    percentBase: num(safePeek(ctx, 'percentBasePx')) ?? num(safePeek(ctx, 'percentBase')),
  };
}

const CALC_TERM_UNIT_RE = /(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(%|px|em|rem|vw|vh)(?![a-z%])/gi;

// First calc() term whose base was not supplied in ctx, as
// { unit, ctxName } (field-mapper ctx spelling), or null when every
// dimensioned term has its base. px terms need no base.
export function missingCalcBase(text, ctx) {
  if (typeof text !== 'string' || !text) return null;
  const bases = mathContextFrom(ctx);
  const needed = {
    '%': [bases.percentBase, 'percentBasePx'],
    em: [bases.parentFontSize, 'fontSizePx'],
    rem: [bases.rootFontSize, 'rootPx'],
    vw: [bases.vw, 'viewportWidthPx'],
    vh: [bases.vh, 'viewportHeightPx'],
  };
  CALC_TERM_UNIT_RE.lastIndex = 0;
  let m;
  while ((m = CALC_TERM_UNIT_RE.exec(text)) !== null) {
    const unit = m[1].toLowerCase();
    if (unit === 'px') continue;
    const [base, ctxName] = needed[unit];
    if (base === null) return { unit, ctxName };
  }
  return null;
}

export function evaluateCalc(text, ctx = {}) {
  if (typeof text !== 'string') return null;
  const source = text.trim();
  if (!source) return null;
  // Per-term base gate (M802 round 2): fail rather than invent a base.
  if (missingCalcBase(source, ctx)) return null;
  const bases = mathContextFrom(ctx);
  const percentBase = bases.percentBase;
  let pos = 0;
  let depth = 0;
  const n = source.length;
  const isDigit = (ch) => ch >= '0' && ch <= '9';
  const isAlpha = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
  const skipWs = () => { while (pos < n && /\s/.test(source[pos])) pos += 1; };
  const parseNumber = () => {
    const start = pos;
    let sawDigit = false;
    while (pos < n && isDigit(source[pos])) { pos += 1; sawDigit = true; }
    if (source[pos] === '.') {
      pos += 1;
      while (pos < n && isDigit(source[pos])) { pos += 1; sawDigit = true; }
    }
    if (!sawDigit) { pos = start; return null; }
    if (source[pos] === 'e' || source[pos] === 'E') {
      const expStart = pos;
      pos += 1;
      if (source[pos] === '+' || source[pos] === '-') pos += 1;
      if (pos < n && isDigit(source[pos])) {
        while (pos < n && isDigit(source[pos])) pos += 1;
      } else pos = expStart;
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
    if (source[pos] === '%') { unit = '%'; pos += 1; }
    else {
      const uStart = pos;
      while (pos < n && isAlpha(source[pos])) pos += 1;
      unit = source.slice(uStart, pos).toLowerCase();
    }
    switch (unit) {
      case '': return { kind: 'num', value: signed };
      case 'px': return { kind: 'len', value: signed };
      case 'em': return { kind: 'len', value: signed * bases.parentFontSize };
      case 'rem': return { kind: 'len', value: signed * bases.rootFontSize };
      case 'vw': return { kind: 'len', value: (signed * bases.vw) / 100 };
      case 'vh': return { kind: 'len', value: (signed * bases.vh) / 100 };
      case '%': return { kind: 'len', value: (signed * percentBase) / 100 };
      default: return null;
    }
  };
  const parseFunction = () => {
    depth += 1;
    if (depth > CALC_MAX_DEPTH) return null;
    const nameStart = pos;
    while (pos < n && (isAlpha(source[pos]) || isDigit(source[pos]) || source[pos] === '_' || source[pos] === '-')) pos += 1;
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
      if (source[pos] === ',') { pos += 1; skipWs(); continue; }
      if (source[pos] === ')') { pos += 1; break; }
      return null;
    }
    depth -= 1;
    if (name === 'calc') return args.length === 1 ? args[0] : null;
    if (name === 'clamp') {
      if (args.length !== 3) return null;
      const kind = args[0].kind;
      if (args[1].kind !== kind || args[2].kind !== kind) return null;
      const value = Math.max(args[0].value, Math.min(args[1].value, args[2].value));
      return Number.isFinite(value) ? { kind, value } : null;
    }
    const kind = args[0].kind;
    for (let i = 1; i < args.length; i += 1) if (args[i].kind !== kind) return null;
    let value = args[0].value;
    for (let i = 1; i < args.length; i += 1) value = name === 'min' ? Math.min(value, args[i].value) : Math.max(value, args[i].value);
    return Number.isFinite(value) ? { kind, value } : null;
  };
  const parseValue = () => {
    skipWs();
    if (pos >= n) return null;
    const ch = source[pos];
    if (ch === '(') {
      depth += 1;
      if (depth > CALC_MAX_DEPTH) return null;
      pos += 1;
      const inner = parseSum();
      if (!inner) return null;
      skipWs();
      if (source[pos] !== ')') return null;
      pos += 1;
      depth -= 1;
      return inner;
    }
    if (ch === '+' || ch === '-') { pos += 1; return parseNumberWithUnit(ch === '-' ? -1 : 1); }
    if (isDigit(ch) || ch === '.') return parseNumberWithUnit(1);
    if (isAlpha(ch) || ch === '_' || ch === '-') return parseFunction();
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
    return Number.isFinite(value) ? { kind, value } : null;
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
      pos += 1;
      const right = parseProduct();
      if (!right) return null;
      if (left.kind !== right.kind) return null;
      const value = ch === '+' ? left.value + right.value : left.value - right.value;
      if (!Number.isFinite(value)) return null;
      left = { kind: left.kind, value };
    }
    return left;
  };
  const result = parseSum();
  if (!result) return null;
  skipWs();
  if (pos !== n || !Number.isFinite(result.value)) return null;
  return { value: result.value === 0 ? 0 : result.value, unit: result.kind === 'len' ? 'px' : 'number' };
}

const MATH_FN_RE = /^(?:calc|clamp|min|max)\(/i;
const NUM_TOKEN_RE = /(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?([a-z%]*)/gi;

export function hasOnlyPercentageMathTerms(text) {
  if (typeof text !== 'string') return false;
  NUM_TOKEN_RE.lastIndex = 0;
  let sawPercent = false;
  let m;
  while ((m = NUM_TOKEN_RE.exec(text)) !== null) {
    const unit = m[1].toLowerCase();
    if (unit === '%') sawPercent = true;
    else if (unit !== '') return false;
  }
  return sawPercent;
}

// Evaluate a color-mix() percentage token: a bare `N%` literal, or a
// calc()/clamp()/min()/max() expression whose dimensioned terms are all
// percentages (mirrors air-style parseColorMixPercentToken). Returns the
// percentage value (not a fraction) or null when the token is not a
// percentage. A caller-supplied ctx.resolveCalc may resolve the token
// first; its result must still be a bare percentage literal.
function parseColorMixPercentToken(token, context) {
  if (typeof token !== 'string') return null;
  let tok = token.trim();
  const resolveCalc = safePeek(context, 'resolveCalc');
  if (typeof resolveCalc === 'function' && MATH_FN_RE.test(tok)) {
    const resolved = safeCall(resolveCalc, context, tok);
    if (resolved.ok && typeof resolved.value === 'string') tok = resolved.value.trim();
  }
  const pct = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)%$/i.exec(tok);
  if (pct) {
    const value = Number(pct[1]);
    return Number.isFinite(value) ? value : null;
  }
  if (MATH_FN_RE.test(tok) && hasOnlyPercentageMathTerms(tok)) {
    const res = evaluateCalc(tok, { parentFontSize: 16, rootFontSize: 16, viewport: { width: 0, height: 0 }, percentBase: 100 });
    if (!res || res.unit !== 'px' || !Number.isFinite(res.value)) return null;
    return res.value;
  }
  return null;
}

function isRgbArrayLike(value) {
  // Throwing length accessors propagate; the parseColor caller contains them
  // as its RangeError channel instead of leaking the raw error.
  return (Array.isArray(value) || ArrayBuffer.isView(value)) && value.length === 4;
}

function srgbFromLinearChannel(c) {
  return srgbFromLinearUnit(c, c, c, 1)[0];
}

function parseColorMix(args, context, label, depth = 0) {
  // Mirrors air-style parseColorMix (src/air-style/values.mjs): only the
  // `in srgb` / `in srgb-linear` interpolation spaces are accepted, with the
  // same premultiplied-alpha blend and alpha multiplier. Field-mapper keeps
  // its throwing contract, so malformed input raises RangeError instead of
  // air-style's null. `var()` operands are resolved first (field-mapper
  // callers already resolve vars before parseColor, but nested forms such as
  // `color-mix(in srgb, var(--x) 50%, blue)` arrive unresolved here).
  const argsText = safeString(args);
  let text = argsText === null ? '' : argsText;
  if (VAR_OPEN_RE.test(text)) text = resolveCssVars(text, context, label);
  // `depth` is the nested color-mix() level of THIS call (0 at top level);
  // parseSide recurses into nested mixes through parseColor with depth + 1.
  if (!(Number.isFinite(depth) && depth >= 0 && depth <= 10)) throw new RangeError(`${label}: color-mix() nesting exceeds 10 levels`);
  const head = /^\s*in\s+(srgb(?:-linear|\s+linear|\s+gamma)?)\s*,([\s\S]*)$/i.exec(text);
  if (!head) throw new RangeError(`${label}: unsupported color-mix() form color-mix(${args})`);
  const space = head[1].trim().toLowerCase().replace(/\s+/g, ' ');
  const linear = space === 'srgb-linear' || space === 'srgb linear';
  const parts = splitTopLevel(head[2], ',').map((p) => p.trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new RangeError(`${label}: color-mix() expects exactly 2 comma-separated colors, got ${parts.length}`);
  }
  const parseSide = (side) => {
    const tokens = splitTopLevelWords(side);
    if (tokens.length < 1 || tokens.length > 2) {
      throw new RangeError(`${label}: color-mix() side must be a color with an optional percentage, got ${JSON.stringify(side)}`);
    }
    let colorToken = null;
    let percent = null;
    for (const tok of tokens) {
      const pct = parseColorMixPercentToken(tok, context);
      if (pct !== null) {
        if (percent !== null) throw new RangeError(`${label}: color-mix() side has two percentages in ${JSON.stringify(side)}`);
        percent = pct;
        continue;
      }
      if (colorToken !== null) throw new RangeError(`${label}: color-mix() side has two colors in ${JSON.stringify(side)}`);
      colorToken = tok;
    }
    if (colorToken === null) {
      throw new RangeError(`${label}: color-mix() side is missing a color in ${JSON.stringify(side)}`);
    }
    if (percent !== null && !(percent >= 0)) {
      throw new RangeError(`${label}: color-mix() percentage must be non-negative in ${JSON.stringify(side)}`);
    }
    if (!Number.isFinite(percent ?? 0)) {
      throw new RangeError(`${label}: color-mix() percentage must be finite in ${JSON.stringify(side)}`);
    }
    return { color: parseColor(colorToken, context, depth + 1), percent };
  };
  const a = parseSide(parts[0]);
  const b = parseSide(parts[1]);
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
  if (!(sum > 0) || !Number.isFinite(sum)) {
    throw new RangeError(`${label}: color-mix() percentages must sum to a positive value`);
  }
  const wa = pa / sum;
  const wb = pb / sum;
  // CSS Color 5: interpolate premultiplied colors on the renormalized
  // weights, then multiply the resulting alpha by the alpha multiplier
  // (sum/100 when sum < 100, else 1). Channels un-premultiply against the
  // pre-multiplier alpha so under-total mixes keep their hue instead of
  // darkening toward black (mirrors air-style parseColorMix).
  const premulA = a.color[3] * wa + b.color[3] * wb;
  const alphaMult = Math.min(1, sum / 100);
  const mixedA = premulA * alphaMult;
  const unpremultiply = (ca, cb) => {
    if (!(premulA > 0)) return 0;
    return (ca * a.color[3] * wa + cb * b.color[3] * wb) / premulA;
  };
  if (linear) {
    const mixChannel = (ca, cb) => {
      if (!(premulA > 0)) return 0;
      const la = linearizeSrgbChannel(ca);
      const lb = linearizeSrgbChannel(cb);
      return srgbFromLinearChannel((la * a.color[3] * wa + lb * b.color[3] * wb) / premulA);
    };
    return [
      mixChannel(a.color[0], b.color[0]),
      mixChannel(a.color[1], b.color[1]),
      mixChannel(a.color[2], b.color[2]),
      clamp01(mixedA),
    ];
  }
  return [
    clamp01(unpremultiply(a.color[0], b.color[0])),
    clamp01(unpremultiply(a.color[1], b.color[1])),
    clamp01(unpremultiply(a.color[2], b.color[2])),
    clamp01(mixedA),
  ];
}

// Internal third parameter threads the color-mix() nesting depth (air-style
// parseColor signature parity); public callers pass only (raw, ctx).
export function parseColor(raw, ctx, mixDepth = 0) {
  const context = ctx || {};
  const label = safePeek(context, 'label') || 'color';
  let rgbArrayLike;
  try {
    rgbArrayLike = isRgbArrayLike(raw);
  } catch {
    throw new RangeError(`${label}: expected a finite number, got a throwing accessor`);
  }
  if (rgbArrayLike) {
    const out = [];
    for (let i = 0; i < 4; i += 1) {
      let channel;
      try {
        channel = raw[i];
      } catch {
        throw new RangeError(`${label}: expected a finite number, got a throwing accessor`);
      }
      out.push(clamp01(toFiniteNumber(channel, label)));
    }
    return out;
  }
  if (typeof raw !== 'string') {
    throw new TypeError(`${label}: expected CSS color string or [r,g,b,a] array, got ${typeof raw}`);
  }
  // Custom property names are case-sensitive: keep original case when a var() reference is present.
  const rawText = normalizeNewlines(raw).trim();
  const text = VAR_OPEN_RE.test(rawText) ? rawText : rawText.toLowerCase();
  if (!text) throw new RangeError(`${label}: empty color string`);

  if (text === 'transparent') return [0, 0, 0, 0];
  if (text === 'currentcolor') {
    const currentColor = safePeek(context, 'currentColor');
    const currentColorRaw = safePeek(context, 'currentColorRaw');
    const current = currentColor !== undefined ? currentColor
      : (currentColorRaw !== undefined ? currentColorRaw : undefined);
    if (current === undefined || current === null || (typeof current === 'string' && current.trim() === '')) {
      throw new Error(`${label}: currentColor requires ctx.currentColor`);
    }
    const key = typeof current === 'string' ? current.trim().toLowerCase() : '';
    if (key === 'currentcolor') throw new Error(`${label}: cyclic currentColor reference`);
    // air-style parity: an { r, g, b, a? } object currentColor (the shape
    // air-style/gradient resolvers pass) converts clamped; its channels must
    // be finite numbers when present (alpha defaults to 1 when absent).
    if (current !== null && typeof current === 'object' && !ArrayBuffer.isView(current) && !Array.isArray(current)) {
      const channel = (keyName, fallback, what) => {
        let v;
        try {
          v = current[keyName];
        } catch {
          throw new RangeError(`${label}: currentColor ${what} is not readable`);
        }
        if (v === undefined) return fallback;
        return clamp01(toFiniteNumber(v, `${label}: currentColor ${what}`));
      };
      return [
        channel('r', 0, 'r'),
        channel('g', 0, 'g'),
        channel('b', 0, 'b'),
        channel('a', 1, 'a'),
      ];
    }
    if (typeof current !== 'string' && current !== null && typeof current !== 'object') {
      throw new TypeError(`${label}: expected CSS color string or [r,g,b,a] array, got ${typeof current}`);
    }
    const nextContext = safeOwnCopy(context);
    nextContext.currentColor = undefined;
    nextContext.currentColorRaw = undefined;
    return parseColor(current, nextContext, mixDepth);
  }
  if (text.startsWith('#')) return parseHexColor(text, label);

  const fn = extractFunctionCall(text);
  if (fn) {
    if (fn.name === 'rgb' || fn.name === 'rgba') return parseFunctionalRgb(fn.name, fn.args, label);
    if (fn.name === 'hsl' || fn.name === 'hsla') return parseFunctionalHsl(fn.name, fn.args, label);
    if (fn.name === 'hwb') return parseFunctionalHwb(fn.args, label);
    if (fn.name === 'lab') return parseFunctionalLab(fn.args, label);
    if (fn.name === 'lch') return parseFunctionalLch(fn.args, label);
    if (fn.name === 'oklab') return parseFunctionalOklab(fn.args, label);
    if (fn.name === 'oklch') return parseFunctionalOklch(fn.args, label);
    if (fn.name === 'color') {
      const slash = fn.args.trim().split('/');
      if (slash.length > 2) throw new RangeError(`${label}: invalid color() form color(${fn.args})`);
      const tokens = slash[0].trim().split(/\s+/).filter(Boolean);
      if (tokens[0]?.toLowerCase() !== 'srgb' || tokens.length !== 4) {
        throw new RangeError(`${label}: unsupported color() form color(${fn.args})`);
      }
      // `none` components take their initial value (0; alpha 1), matching
      // air-style. parseAlphaChannel already handles `none` for the alpha.
      const srgb = tokens.slice(1, 4).map((tok) => {
        if (tok.trim().toLowerCase() === 'none') return 0;
        if (tok.endsWith('%')) return clamp01(toFiniteNumber(tok.slice(0, -1), label) / 100);
        return clamp01(toFiniteNumber(tok, label));
      });
      const a = slash.length === 2 ? parseAlphaChannel(slash[1].trim(), label) : 1;
      return [srgb[0], srgb[1], srgb[2], a];
    }
    if (fn.name === 'color-mix') return parseColorMix(fn.args, context, label, mixDepth);
    if (fn.name === 'var') {
      const resolved = resolveCssVars(text, context, label);
      if (resolved !== text) return parseColor(resolved, context, mixDepth);
    }
  }
  if (Object.prototype.hasOwnProperty.call(NAMED_COLORS, text)) {
    return parseHexColor(NAMED_COLORS[text], label);
  }
  throw new RangeError(`${label}: unsupported or invalid CSS color ${describeValue(raw)}`);
}

export const parseColorRGBA = parseColor;
export const parseColorAlpha = parseColor;

const RESOLVE_VARS_MAX_LENGTH = 65536;

export function resolveCssVars(raw, ctx, label = 'value') {
  const context = ctx || {};
  const safeLabel = safeString(label) ?? 'value';
  let text = normalizeNewlines(raw).trim();
  if (text.length > RESOLVE_VARS_MAX_LENGTH) {
    throw new RangeError(`${safeLabel}: CSS value exceeds ${RESOLVE_VARS_MAX_LENGTH} characters`);
  }
  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false;
    let out = '';
    let i = 0;
    while (i < text.length) {
      // The var() function name is ASCII case-insensitive; the custom property name inside is case-sensitive.
      if (text.slice(i, i + 4).toLowerCase() === 'var(') {
        let depth = 1;
        let j = i + 4;
        for (; j < text.length && depth > 0; j += 1) {
          if (text[j] === '(') depth += 1;
          else if (text[j] === ')') depth -= 1;
        }
        if (depth !== 0) throw new RangeError(`${safeLabel}: unbalanced var() in ${text}`);
        const inner = text.slice(i + 4, j - 1);
        const commaParts = splitTopLevel(inner, ',');
        const varName = commaParts[0].trim();
        const fallback = commaParts.slice(1).join(',').trim();
        let replacement;
        const resolveVar = safePeek(context, 'resolveVar');
        if (typeof resolveVar === 'function') {
          const call = safeCall(resolveVar, context, varName);
          if (call.ok && call.value !== undefined && call.value !== null && call.value !== '') {
            const converted = safeString(call.value);
            if (converted !== null) replacement = converted;
          }
        } else {
          const vars = safePeek(context, 'vars');
          if (vars && typeof vars === 'object') {
            const getFn = safePeek(vars, 'get');
            let v;
            if (typeof getFn === 'function') {
              const call = safeCall(getFn, vars, varName);
              if (call.ok) v = call.value;
            } else if (Object.prototype.hasOwnProperty.call(vars, varName)) {
              v = safePeek(vars, varName);
            }
            if (v !== undefined && v !== null && v !== '') {
              const converted = safeString(v);
              if (converted !== null) replacement = converted;
            }
          }
        }
        if (replacement === undefined) {
          if (fallback) replacement = fallback;
          else throw new Error(`${safeLabel}: unresolved CSS variable var(${varName}) without fallback`);
        }
        if (out.length + replacement.length > RESOLVE_VARS_MAX_LENGTH) {
          throw new RangeError(`${safeLabel}: CSS value exceeds ${RESOLVE_VARS_MAX_LENGTH} characters`);
        }
        out += replacement;
        i = j;
        changed = true;
      } else {
        out += text[i];
        i += 1;
      }
    }
    text = out.trim();
    if (text.length > RESOLVE_VARS_MAX_LENGTH) {
      throw new RangeError(`${safeLabel}: CSS value exceeds ${RESOLVE_VARS_MAX_LENGTH} characters`);
    }
    if (!changed) return text;
    if (!VAR_OPEN_RE.test(text)) return text;
  }
  if (VAR_OPEN_RE.test(text)) throw new Error(`${safeLabel}: CSS variable recursion exceeds 8 levels`);
  return text;
}

export function parseLengthPx(raw, ctx, opts = {}) {
  const context = ctx || {};
  const options = opts && typeof opts === 'object' ? opts : {};
  const label = safePeek(options, 'label') || safePeek(context, 'label') || 'length';
  const allowNegative = safePeek(options, 'allowNegative');
  if (raw === undefined || raw === null) throw new TypeError(`${label}: missing length value`);
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new RangeError(`${label}: length must be finite, got ${raw}`);
    if (allowNegative === false && raw < 0) throw new RangeError(`${label}: negative length ${raw} is not allowed`);
    return raw === 0 ? 0 : raw;
  }
  if (typeof raw !== 'string') throw new TypeError(`${label}: expected string or number length, got ${typeof raw}`);
  let text = normalizeNewlines(raw).trim();
  if (!text) throw new RangeError(`${label}: empty length string`);

  if (/^calc\(/i.test(text) || /^min\(/i.test(text) || /^max\(/i.test(text) || /^clamp\(/i.test(text) || /var\(/i.test(text)) {
    if (text.includes('var(')) text = resolveCssVars(text, context, label);
    if (/^(calc|min|max|clamp)\(/i.test(text)) {
      const resolveCalc = safePeek(context, 'resolveCalc');
      if (typeof resolveCalc === 'function') {
        const call = safeCall(resolveCalc, context, text);
        if (!call.ok || call.value === undefined || call.value === null) {
          throw new Error(`${label}: unresolved ${text.split('(')[0]}() expression requires pre-resolved computed px (no eval): ${text}`);
        }
        return parseLengthPx(call.value, context, options);
      }
      // Opt-in evaluation (M802 round 2): px-only expressions evaluate
      // without any base; a term needing an unsupplied base (%, em, rem,
      // vw, vh) keeps the historical throwing contract, mirroring the
      // bare-token errors below. Any-base gating that zero-filled the
      // remaining bases is gone (rev-m802-r1 p2-1/p2-3).
      const mergedCtx = { ...safeOwnCopy(context), ...safeOwnCopy(options) };
      const missing = missingCalcBase(text, mergedCtx);
      if (!missing) {
        const res = evaluateCalc(text, mergedCtx);
        if (res && res.unit === 'px' && Number.isFinite(res.value)) {
          if (allowNegative === false && res.value < 0) {
            throw new RangeError(`${label}: negative length '${text}' is not allowed here`);
          }
          return res.value === 0 ? 0 : res.value;
        }
      } else if (missing.unit === '%' || missing.unit === 'em' || missing.unit === 'rem' || missing.unit === 'vw' || missing.unit === 'vh') {
        throw new Error(`${label}: ${missing.unit} length in '${text}' requires ctx.${missing.ctxName}`);
      }
      throw new Error(`${label}: unresolved ${text.split('(')[0]}() expression requires pre-resolved computed px (no eval): ${text}`);
    }
    text = text.trim();
  }
  const lower = text.toLowerCase();
  if (lower === 'auto') throw new Error(`${label}: 'auto' is not a resolved px length`);
  if (/^(thin|medium|thick)$/.test(lower) && safePeek(options, 'keywordWidths')) {
    const map = { thin: 1, medium: 3, thick: 5 };
    return map[lower];
  }

  const match = NUM_PREFIX_RE.exec(text);
  if (!match) throw new RangeError(`${label}: invalid length ${JSON.stringify(String(raw))}`);
  const num = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(num)) throw new RangeError(`${label}: non-finite length ${text}`);

  const pickBase = (ctxValue, optsValue) => (ctxValue !== undefined ? ctxValue : optsValue);
  let px;
  if (unit === 'px' || unit === '') {
    px = num;
  } else if (unit === '%') {
    const base = pickBase(safePeek(context, 'percentBasePx'), safePeek(options, 'percentBasePx'));
    if (base === undefined || base === null || typeof base !== 'number' || !Number.isFinite(base)) {
      throw new Error(`${label}: percentage length '${text}' requires ctx.percentBasePx`);
    }
    px = (num / 100) * base;
  } else if (unit === 'em') {
    const fontSize = pickBase(safePeek(context, 'fontSizePx'), safePeek(options, 'fontSizePx'));
    if (fontSize === undefined || fontSize === null || typeof fontSize !== 'number' || !Number.isFinite(fontSize)) {
      throw new Error(`${label}: em length '${text}' requires ctx.fontSizePx`);
    }
    px = num * fontSize;
  } else if (unit === 'rem') {
    const rootPx = pickBase(safePeek(context, 'rootPx'), safePeek(options, 'rootPx'));
    if (rootPx === undefined || rootPx === null || typeof rootPx !== 'number' || !Number.isFinite(rootPx)) {
      throw new Error(`${label}: rem length '${text}' requires ctx.rootPx`);
    }
    px = num * rootPx;
  } else if (unit === 'vw') {
    // Same ctx-then-opts precedence as the %/em/rem bases above: the opts
    // spellings are honored too, so a caller that merged its bases into
    // opts (the shape the calc() path merges) resolves instead of throwing.
    const vw = pickBase(
      pickBase(safePeek(context, 'viewportWidthPx'), safePeek(context, 'viewportWidth')),
      pickBase(safePeek(options, 'viewportWidthPx'), safePeek(options, 'viewportWidth')),
    );
    if (typeof vw !== 'number' || !Number.isFinite(vw)) throw new Error(`${label}: vw length requires ctx.viewportWidthPx`);
    px = (num / 100) * vw;
  } else if (unit === 'vh') {
    const vh = pickBase(
      pickBase(safePeek(context, 'viewportHeightPx'), safePeek(context, 'viewportHeight')),
      pickBase(safePeek(options, 'viewportHeightPx'), safePeek(options, 'viewportHeight')),
    );
    if (typeof vh !== 'number' || !Number.isFinite(vh)) throw new Error(`${label}: vh length requires ctx.viewportHeightPx`);
    px = (num / 100) * vh;
  } else {
    throw new RangeError(`${label}: unsupported length unit '${unit}' in ${text}`);
  }

  if (!Number.isFinite(px)) throw new RangeError(`${label}: length resolved to non-finite value ${px}`);
  if (allowNegative === false && px < 0) {
    throw new RangeError(`${label}: negative length '${text}' is not allowed here`);
  }
  return px === 0 ? 0 : px;
}

export function parseOpacity(raw, ctx) {
  const context = ctx || {};
  const label = safePeek(context, 'label') || 'opacity';
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new RangeError(`${label}: opacity must be finite, got ${raw}`);
    return clamp01(raw);
  }
  if (typeof raw !== 'string') throw new TypeError(`${label}: opacity must be string or number`);
  let text = normalizeNewlines(raw).trim();
  if (text.includes('var(')) return parseOpacity(resolveCssVars(text, context, label), context);
  if (MATH_FN_RE.test(text) || /^calc\(/i.test(text)) {
    const resolveCalc = safePeek(context, 'resolveCalc');
    if (typeof resolveCalc === 'function') {
      const call = safeCall(resolveCalc, context, text);
      if (!call.ok || call.value === undefined || call.value === null) {
        throw new RangeError(`${label}: invalid calc() opacity '${text}' (expected a unitless number)`);
      }
      return parseOpacity(call.value, context);
    }
    // M831: air-style parseNumberOrPercent only accepts a 'number'-kind
    // math result (`res.unit !== 'number'` -> null); a percentage-dimensioned
    // expression evaluates as 'px' in this module's evaluator and is NOT an
    // opacity, so it rejects through the same per-term base gate.
    const missing = missingCalcBase(text, context);
    if (missing) {
      throw new RangeError(`${label}: calc() opacity '${text}' ${missing.unit} term requires ctx.${missing.ctxName}`);
    }
    const res = evaluateCalc(text, context);
    if (res && res.unit === 'number' && Number.isFinite(res.value)) return clamp01(res.value);
    throw new RangeError(`${label}: invalid calc() opacity '${text}' (expected a unitless number)`);
  }
  if (/%$/.test(text)) {
    const pct = toFiniteNumber(text.slice(0, -1), label);
    return clamp01(pct / 100);
  }
  return clamp01(toFiniteNumber(text, label));
}

export function normalizeCssPropertyName(property) {
  if (typeof property !== 'string') throw new TypeError(`property name must be a string, got ${typeof property}`);
  const trimmed = property.trim();
  if (trimmed.startsWith('--')) return trimmed;
  const kebab = trimmed
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .toLowerCase()
    .replace(/^-?(webkit|moz|ms)-/, '-$1-')
    .replace(/-{2,}/g, '-');
  return kebab;
}

export function stripImportant(value) {
  if (typeof value !== 'string') return { value, important: false };
  const text = normalizeNewlines(value).trim();
  const match = /!\s*important\s*$/i.exec(text);
  if (!match) return { value: text, important: false };
  return { value: text.slice(0, match.index).trim(), important: true };
}

export function parseQuadTokens(raw) {
  if (typeof raw === 'string' || Array.isArray(raw)) {
    if (Array.isArray(raw)) {
      if (raw.length < 1 || raw.length > 4) throw new RangeError(`quad value expects 1..4 entries, got ${raw.length}`);
      return raw.slice();
    }
    const tokens = splitTopLevelWords(raw);
    if (tokens.length < 1 || tokens.length > 4) {
      throw new RangeError(`quad shorthand expects 1..4 tokens, got ${tokens.length} in ${JSON.stringify(raw)}`);
    }
    return tokens;
  }
  throw new TypeError(`quad value must be a string or an array, got ${typeof raw}`);
}

export function expandQuadTokens(tokens) {
  if (!Array.isArray(tokens) || tokens.length < 1 || tokens.length > 4) {
    const got = Array.isArray(tokens) ? tokens.length : typeof tokens;
    throw new RangeError(`expandQuadTokens: expects 1..4 tokens, got ${got}`);
  }
  const [a, b = a, c = a, d = b] = tokens;
  return { top: a, right: b, bottom: c, left: d };
}

export const CSS_WIDE_KEYWORDS = Object.freeze(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);
