import { PATCH_VALUE_TYPES } from '../../src/ir/slots.mjs';

export const VALUE_TYPE = Object.freeze({
  F32: PATCH_VALUE_TYPES.F32,
  U32: PATCH_VALUE_TYPES.U32,
  I32: PATCH_VALUE_TYPES.I32,
  U16: PATCH_VALUE_TYPES.U16,
  U8: PATCH_VALUE_TYPES.U8,
  I16: PATCH_VALUE_TYPES.I16,
});

export const POOL_FOR_VALUE_TYPE = Object.freeze({ 1: 'f32', 2: 'u32', 3: 'u32', 4: 'u16', 5: 'u8', 6: 'u16' });
export const BPE_FOR_VALUE_TYPE = Object.freeze({ 1: 4, 2: 4, 3: 4, 4: 2, 5: 1, 6: 2 });

export const VEC_INSTANCE_STRIDE = 208;
export const VEC_FIELDS = Object.freeze({
  V_RECT: 0,
  V_MAT_LINEAR: 16,
  V_CX: 32,
  V_CY: 36,
  V_OPACITY: 40,
  V_PRIM_PARAM: 44,
  V_COLOR: 48,
  V_R01: 64,
  V_R23: 80,
  V_INSETS: 96,
  V_HR01: 112,
  V_HR23: 128,
});

const L = 1;
const G = 2;
const F = 4;

export const FIELD_DESCRIPTORS = Object.freeze([
  { key: 'backgroundColor', css: ['background-color', 'backgroundColor'], kind: 'vecColor', dirty: F },
  { key: 'color', css: ['color'], kind: 'colorSlot', dirty: F },
  { key: 'borderTopColor', css: ['border-top-color', 'borderTopColor'], kind: 'colorSlot', dirty: F },
  { key: 'borderRightColor', css: ['border-right-color', 'borderRightColor'], kind: 'colorSlot', dirty: F },
  { key: 'borderBottomColor', css: ['border-bottom-color', 'borderBottomColor'], kind: 'colorSlot', dirty: F },
  { key: 'borderLeftColor', css: ['border-left-color', 'borderLeftColor'], kind: 'colorSlot', dirty: F },
  { key: 'outlineColor', css: ['outline-color', 'outlineColor'], kind: 'colorSlot', dirty: F },
  { key: 'opacity', css: ['opacity'], kind: 'opacity', dirty: F },
  { key: 'transform', css: ['transform'], kind: 'transform', dirty: F },
  { key: 'transformX', css: ['transformX'], kind: 'translateScalar', axis: 0, dirty: F },
  { key: 'transformY', css: ['transformY'], kind: 'translateScalar', axis: 1, dirty: F },
  { key: 'transformOrigin', css: ['transform-origin', 'transformOrigin'], kind: 'origin', dirty: F },
  { key: 'width', css: ['width'], kind: 'length', dirty: L },
  { key: 'height', css: ['height'], kind: 'length', dirty: L },
  { key: 'minWidth', css: ['min-width', 'minWidth'], kind: 'length', dirty: L },
  { key: 'maxWidth', css: ['max-width', 'maxWidth'], kind: 'length', dirty: L },
  { key: 'minHeight', css: ['min-height', 'minHeight'], kind: 'length', dirty: L },
  { key: 'maxHeight', css: ['max-height', 'maxHeight'], kind: 'length', dirty: L },
  { key: 'paddingTop', css: ['padding-top', 'paddingTop'], kind: 'length', dirty: L },
  { key: 'paddingRight', css: ['padding-right', 'paddingRight'], kind: 'length', dirty: L },
  { key: 'paddingBottom', css: ['padding-bottom', 'paddingBottom'], kind: 'length', dirty: L },
  { key: 'paddingLeft', css: ['padding-left', 'paddingLeft'], kind: 'length', dirty: L },
  { key: 'marginTop', css: ['margin-top', 'marginTop'], kind: 'length', dirty: L },
  { key: 'marginRight', css: ['margin-right', 'marginRight'], kind: 'length', dirty: L },
  { key: 'marginBottom', css: ['margin-bottom', 'marginBottom'], kind: 'length', dirty: L },
  { key: 'marginLeft', css: ['margin-left', 'marginLeft'], kind: 'length', dirty: L },
  { key: 'borderTopWidth', css: ['border-top-width', 'borderTopWidth'], kind: 'borderWidth', side: 0, dirty: L | G },
  { key: 'borderRightWidth', css: ['border-right-width', 'borderRightWidth'], kind: 'borderWidth', side: 1, dirty: L | G },
  { key: 'borderBottomWidth', css: ['border-bottom-width', 'borderBottomWidth'], kind: 'borderWidth', side: 2, dirty: L | G },
  { key: 'borderLeftWidth', css: ['border-left-width', 'borderLeftWidth'], kind: 'borderWidth', side: 3, dirty: L | G },
  { key: 'borderTopLeftRadius', css: ['border-top-left-radius', 'borderTopLeftRadius'], kind: 'radius', corner: 0, dirty: F },
  { key: 'borderTopRightRadius', css: ['border-top-right-radius', 'borderTopRightRadius'], kind: 'radius', corner: 1, dirty: F },
  { key: 'borderBottomRightRadius', css: ['border-bottom-right-radius', 'borderBottomRightRadius'], kind: 'radius', corner: 2, dirty: F },
  { key: 'borderBottomLeftRadius', css: ['border-bottom-left-radius', 'borderBottomLeftRadius'], kind: 'radius', corner: 3, dirty: F },
  { key: 'gap', css: ['gap'], kind: 'length', dirty: L },
  { key: 'rowGap', css: ['row-gap', 'rowGap'], kind: 'length', dirty: L },
  { key: 'columnGap', css: ['column-gap', 'columnGap'], kind: 'length', dirty: L },
  { key: 'top', css: ['top'], kind: 'length', dirty: L },
  { key: 'left', css: ['left'], kind: 'length', dirty: L },
  { key: 'right', css: ['right'], kind: 'length', dirty: L },
  { key: 'bottom', css: ['bottom'], kind: 'length', dirty: L },
  { key: 'fontSize', css: ['font-size', 'fontSize'], kind: 'length', dirty: L | G },
  { key: 'fontWeight', css: ['font-weight', 'fontWeight'], kind: 'fontWeight', dirty: L | G },
  { key: 'letterSpacing', css: ['letter-spacing', 'letterSpacing'], kind: 'length', dirty: L | G },
  { key: 'display', css: ['display'], kind: 'enum', enumMap: { none: 0, block: 1, flex: 2, grid: 3, 'inline-block': 4, 'inline-flex': 5, inline: 6, contents: 7 }, dirty: L | G },
  { key: 'visibility', css: ['visibility'], kind: 'enumU16', enumMap: { visible: 1, hidden: 0, collapse: 0 }, dirty: F },
  { key: 'zIndex', css: ['z-index', 'zIndex'], kind: 'intEnum', autoValue: -1, dirty: G },
  { key: 'borderTopStyle', css: ['border-top-style', 'borderTopStyle'], kind: 'enum', enumMap: { none: 0, hidden: 0, solid: 1, dashed: 2, dotted: 3 }, dirty: F },
  { key: 'borderRightStyle', css: ['border-right-style', 'borderRightStyle'], kind: 'enum', enumMap: { none: 0, hidden: 0, solid: 1, dashed: 2, dotted: 3 }, dirty: F },
  { key: 'borderBottomStyle', css: ['border-bottom-style', 'borderBottomStyle'], kind: 'enum', enumMap: { none: 0, hidden: 0, solid: 1, dashed: 2, dotted: 3 }, dirty: F },
  { key: 'borderLeftStyle', css: ['border-left-style', 'borderLeftStyle'], kind: 'enum', enumMap: { none: 0, hidden: 0, solid: 1, dashed: 2, dotted: 3 }, dirty: F },
]);

export const DEFAULT_SUPPORTED_FIELD_KEYS = Object.freeze(FIELD_DESCRIPTORS.map((d) => d.key).sort());
export const CSS_PROPERTIES_SAMPLED = Object.freeze(
  Array.from(new Set(FIELD_DESCRIPTORS.map((d) => d.css[0]).filter((p) => !/[A-Z]/.test(p)))).sort(),
);

const KEY_TO_DESCRIPTOR = new Map(FIELD_DESCRIPTORS.map((d) => [d.key, d]));
const CSS_TO_KEY = new Map();

function kebabOf(key) {
  return String(key).replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
}

for (const d of FIELD_DESCRIPTORS) {
  CSS_TO_KEY.set(d.key, d.key);
  for (const c of d.css) {
    CSS_TO_KEY.set(c, d.key);
    CSS_TO_KEY.set(kebabOf(c), d.key);
  }
}

const SHORTHAND_SPECS = Object.freeze({
  'border-width': ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'],
  borderWidth: ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'],
  borderwidth: ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'],
  padding: ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'],
  margin: ['marginTop', 'marginRight', 'marginBottom', 'marginLeft'],
  'border-color': ['borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor'],
  borderColor: ['borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor'],
});

export function shorthandLonghands(name) {
  const s = String(name);
  return SHORTHAND_SPECS[s] || SHORTHAND_SPECS[kebabOf(s)] || null;
}

export function expandShorthandValue(value) {
  const list = Array.isArray(value) ? value.slice() : String(value).trim().split(/\s+/).filter(Boolean);
  if (list.length < 1 || list.length > 4) {
    throw new RangeError(`shorthand expansion expects 1..4 tokens, got ${list.length} from ${JSON.stringify(value)}`);
  }
  if (list.length === 1) return [list[0], list[0], list[0], list[0]];
  if (list.length === 2) return [list[0], list[1], list[0], list[1]];
  if (list.length === 3) return [list[0], list[1], list[2], list[1]];
  return [list[0], list[1], list[2], list[3]];
}

export function canonicalFieldKey(name, extraLookupMap = null) {
  const s = String(name);
  if (shorthandLonghands(s)) return null;
  if (extraLookupMap) {
    const hit = extraLookupMap.get(s);
    if (hit) return hit;
  }
  return KEY_TO_DESCRIPTOR.has(s) ? s : (CSS_TO_KEY.get(s) || null);
}

export function lookupFieldDescriptor(name, extraLookupMap = null, extraDescMap = null) {
  const k = canonicalFieldKey(name, extraLookupMap);
  if (!k) return null;
  if (extraDescMap && extraDescMap.get(k)) return extraDescMap.get(k);
  return KEY_TO_DESCRIPTOR.get(k) || (extraDescMap ? extraDescMap.get(k) : null) || null;
}

export function dirtyMaskFromSpec(spec) {
  if (spec === undefined || spec === null) return 0;
  if (typeof spec === 'number') {
    if (!Number.isInteger(spec) || spec < 0 || (spec & ~7) !== 0) {
      throw new RangeError(`dirtyMaskFromSpec: numeric dirty spec ${spec} must be an integer in 0..7 (LAYOUT|GEOM|FIELD bits only)`);
    }
    return spec;
  }
  const names = { L: 1, LAYOUT: 1, G: 2, GEOM: 2, F: 4, FIELD: 4 };
  let mask = 0;
  for (const tok of String(spec).split(/[|+,\s]+/).filter(Boolean)) {
    const bit = names[tok.toUpperCase()];
    if (bit === undefined) {
      throw new RangeError(`dirtyMaskFromSpec: unknown dirty token '${tok}' in spec '${spec}' (allowed: L/LAYOUT, G/GEOM, F/FIELD)`);
    }
    mask |= bit;
  }
  return mask;
}

export function pickCssValue(fields, cssNames) {
  if (!fields || typeof fields !== 'object') return undefined;
  for (const n of cssNames) {
    if (Object.prototype.hasOwnProperty.call(fields, n) && fields[n] !== undefined) return fields[n];
  }
  const kebabTargets = new Set(cssNames.map(kebabOf));
  for (const k of Object.keys(fields)) {
    if (kebabTargets.has(kebabOf(k)) && fields[k] !== undefined) return fields[k];
  }
  return undefined;
}

export const SHORTHAND_ALIAS_RANK = Object.freeze({
  'border-width': 0,
  borderWidth: 1,
  borderwidth: 2,
});

function shorthandRankOf(rawKey) {
  const key = String(rawKey);
  if (Object.prototype.hasOwnProperty.call(SHORTHAND_ALIAS_RANK, key)) return SHORTHAND_ALIAS_RANK[key];
  const kebab = kebabOf(key);
  if (Object.prototype.hasOwnProperty.call(SHORTHAND_ALIAS_RANK, kebab)) return 10 + SHORTHAND_ALIAS_RANK[kebab];
  return 100;
}

export function canonicalizeFieldDict(fields, extraLookupMap = null) {
  const out = {};
  if (!fields || typeof fields !== 'object') return out;
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined && v !== null);
  const shorthandBest = new Map();
  for (const [rawKey, val] of entries) {
    const longhands = shorthandLonghands(rawKey);
    if (!longhands) continue;
    const rank = shorthandRankOf(rawKey);
    const prev = shorthandBest.get(longhands[0]);
    if (prev === undefined || rank < prev) {
      shorthandBest.set(longhands[0], rank);
      const locked = shorthandLonghands(rawKey) === shorthandLonghands('border-width')
        ? ['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth']
        : longhands;
      const sides = expandShorthandValue(val);
      for (let i = 0; i < 4; i += 1) out[locked[i]] = sides[i];
    }
  }
  const plain = [];
  for (const [rawKey, val] of entries) {
    if (shorthandLonghands(rawKey)) continue;
    plain.push([rawKey, val]);
  }
  // Canonical key beats any css/kebab alias when both spellings appear in the
  // same dict, independent of key order; among non-canonical aliases the
  // descriptor css order decides, then first occurrence.
  const rankOf = (rawKey, k) => {
    if (rawKey === k) return 0;
    const desc = KEY_TO_DESCRIPTOR.get(k);
    if (desc) {
      const idx = desc.css.indexOf(rawKey);
      if (idx >= 0) return 1 + idx;
    }
    return 100;
  };
  const bestRank = new Map();
  for (const [rawKey, val] of plain) {
    const k = canonicalFieldKey(rawKey, extraLookupMap);
    if (!k) { out[rawKey] = val; continue; }
    const rank = rankOf(rawKey, k);
    const prev = bestRank.get(k);
    if (prev === undefined || rank < prev) {
      bestRank.set(k, rank);
      out[k] = val;
    }
  }
  return out;
}

export function expandMutableFieldNames(list, extraLookupMap = null) {
  const out = new Set();
  if (list === undefined || list === null) return out;
  if (!Array.isArray(list)) {
    throw new TypeError(`expandMutableFieldNames: expected an array of field names, got ${typeof list} (${JSON.stringify(list) ?? String(list)})`);
  }
  for (const item of list) {
    const s = String(item);
    const longhands = shorthandLonghands(s);
    if (longhands) {
      for (const k of longhands) out.add(k);
      continue;
    }
    const ck = canonicalFieldKey(s, extraLookupMap);
    out.add(ck || s);
  }
  return out;
}

export function roundF32(value) {
  const out = Math.fround(Number(value));
  if (!Number.isFinite(out) || Number.isNaN(out)) {
    throw new RangeError(`state-baker: f32 value must be finite and non-NaN, got ${value}`);
  }
  return out === 0 ? 0 : out;
}

export function normalizeTypedValue(valueType, value) {
  const code = Number(valueType);
  if (code === 1) return roundF32(value);
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new RangeError(`state-baker: valueType ${code} expects integer, got ${value}`);
  }
  const ranges = { 2: [0, 0xffffffff], 3: [-0x80000000, 0x7fffffff], 4: [0, 0xffff], 5: [0, 0xff], 6: [-0x8000, 0x7fff] };
  const r = ranges[code];
  if (!r || value < r[0] || value > r[1]) throw new RangeError(`state-baker: value ${value} out of range for valueType ${code}`);
  return value;
}

export function parseCssColor(input) {
  if (typeof input !== 'string') throw new TypeError(`parseCssColor: expected string, got ${typeof input}`);
  const s = input.trim().toLowerCase();
  const named = {
    transparent: [0, 0, 0, 0], black: [0, 0, 0, 1], white: [1, 1, 1, 1], red: [1, 0, 0, 1],
    green: [0, 0.5019607843137255, 0, 1], blue: [0, 0, 1, 1], none: [0, 0, 0, 0],
  };
  if (named[s]) return named[s].map(roundF32);

  const hex = /^#([0-9a-f]{3,8})$/i.exec(s);
  if (hex) {
    const h = hex[1];
    let r; let g; let b; let a = 255;
    if (h.length === 3 || h.length === 4) {
      r = parseInt(h[0] + h[0], 16);
      g = parseInt(h[1] + h[1], 16);
      b = parseInt(h[2] + h[2], 16);
      if (h.length === 4) a = parseInt(h[3] + h[3], 16);
    } else if (h.length === 6 || h.length === 8) {
      r = parseInt(h.slice(0, 2), 16);
      g = parseInt(h.slice(2, 4), 16);
      b = parseInt(h.slice(4, 6), 16);
      if (h.length === 8) a = parseInt(h.slice(6, 8), 16);
    } else {
      throw new Error(`parseCssColor: invalid hex '${input}'`);
    }
    return [roundF32(r / 255), roundF32(g / 255), roundF32(b / 255), roundF32(a / 255)];
  }

  const splitArgs = (body) => {
    const parts = [];
    let depth = 0;
    let cur = '';
    for (const ch of body) {
      if (ch === '(') depth += 1;
      if (ch === ')') depth -= 1;
      if ((ch === ',' || ch === '/') && depth === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts;
  };

  const parseAlpha = (raw) => {
    if (raw === undefined) return 1;
    const t = String(raw).trim();
    if (!t) return 1;
    return t.endsWith('%') ? Math.max(0, Math.min(1, parseFloat(t) / 100)) : Math.max(0, Math.min(1, parseFloat(t)));
  };

  if (s.startsWith('rgb(') || s.startsWith('rgba(')) {
    const open = s.indexOf('(');
    const args = splitArgs(s.slice(open + 1, s.lastIndexOf(')')));
    const chan = (t) => t.endsWith('%') ? parseFloat(t) * 2.55 / 255 : parseFloat(t) / 255;
    return [roundF32(chan(args[0])), roundF32(chan(args[1])), roundF32(chan(args[2])), roundF32(parseAlpha(args[3]))];
  }

  if (s.startsWith('hsl(') || s.startsWith('hsla(')) {
    const open = s.indexOf('(');
    const args = splitArgs(s.slice(open + 1, s.lastIndexOf(')')));
    const h = ((parseFloat(args[0]) % 360) + 360) % 360 / 360;
    const sl = parseFloat(args[1]) / 100;
    const l = parseFloat(args[2]) / 100;
    const hue2rgb = (p, q, t0) => {
      let t = t0;
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    if (sl === 0) return [roundF32(l), roundF32(l), roundF32(l), roundF32(parseAlpha(args[3]))];
    const q = l < 0.5 ? l * (1 + sl) : l + sl - l * sl;
    const p = 2 * l - q;
    return [roundF32(hue2rgb(p, q, h + 1 / 3)), roundF32(hue2rgb(p, q, h)), roundF32(hue2rgb(p, q, h - 1 / 3)), roundF32(parseAlpha(args[3]))];
  }

  const linearToSrgb = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(Math.max(0, v), 1 / 2.4) - 0.055);
  const clamp01 = (v) => Math.min(1, Math.max(0, v));

  if (s.startsWith('color(')) {
    const inner = s.slice(s.indexOf('(') + 1, s.lastIndexOf(')')).trim();
    const sp = inner.split(/\s+/);
    const space = sp[0];
    const rest = inner.slice(space.length).trim();
    const slashParts = rest.split('/');
    const nums = slashParts[0].trim().split(/\s+/).map((x) => (x.endsWith('%') ? parseFloat(x) / 100 : parseFloat(x)));
    const a = parseAlpha(slashParts[1]);
    if (space === 'srgb') return [roundF32(clamp01(nums[0])), roundF32(clamp01(nums[1])), roundF32(clamp01(nums[2])), roundF32(a)];
    if (space === 'srgb-linear') {
      return [roundF32(clamp01(linearToSrgb(nums[0]))), roundF32(clamp01(linearToSrgb(nums[1]))), roundF32(clamp01(linearToSrgb(nums[2]))), roundF32(a)];
    }
    if (space === 'display-p3') {
      const toLin = (v) => (Math.abs(v) <= 0.04045 ? v / 12.92 : Math.sign(v) * Math.pow((Math.abs(v) + 0.055) / 1.055, 2.4));
      const rLin = toLin(nums[0]); const gLin = toLin(nums[1]); const bLin = toLin(nums[2]);
      const r = 1.224940176 * rLin - 0.224940176 * gLin;
      const g = -0.0420569 * rLin + 1.0420569 * gLin;
      const b = -0.0196376 * rLin - 0.078636 * gLin + 1.0982735 * bLin;
      return [roundF32(clamp01(linearToSrgb(r))), roundF32(clamp01(linearToSrgb(g))), roundF32(clamp01(linearToSrgb(b))), roundF32(a)];
    }
  }

  if (s.startsWith('oklab(') || s.startsWith('oklch(')) {
    const isLch = s.startsWith('oklch(');
    const inner = s.slice(s.indexOf('(') + 1, s.lastIndexOf(')')).trim();
    const slashParts = inner.split('/');
    const toks = slashParts[0].trim().split(/\s+/);
    const Lv = parseFloat(toks[0]) * (toks[0].endsWith('%') ? 0.01 : 1);
    let a; let b;
    if (isLch) {
      const C = parseFloat(toks[1]) * (toks[1].endsWith('%') ? 0.004 : 1);
      const hRad = parseFloat(toks[2]) * Math.PI / 180;
      a = C * Math.cos(hRad);
      b = C * Math.sin(hRad);
    } else {
      a = parseFloat(toks[1]) * (toks[1].endsWith('%') ? 0.004 : 1);
      b = parseFloat(toks[2]) * (toks[2].endsWith('%') ? 0.004 : 1);
    }
    const alpha = parseAlpha(slashParts[1]);
    const l_ = Lv + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = Lv - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = Lv - 0.0894841775 * a - 1.291485548 * b;
    const l = l_ * l_ * l_;
    const m = m_ * m_ * m_;
    const s3 = s_ * s_ * s_;
    const rLin = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s3;
    const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s3;
    const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s3;
    return [roundF32(clamp01(linearToSrgb(rLin))), roundF32(clamp01(linearToSrgb(gLin))), roundF32(clamp01(linearToSrgb(bLin))), roundF32(alpha)];
  }

  throw new Error(`parseCssColor: unsupported color format '${input}'`);
}

export function parseLengthPx(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`parseLengthPx: non-finite number ${value}`);
    return value;
  }
  if (typeof value !== 'string') throw new TypeError(`parseLengthPx: expected string or number, got ${typeof value}`);
  const m = /^(-?(?:\d+\.?\d*|\.\d+))(px)?$/i.exec(value.trim());
  if (!m) throw new Error(`parseLengthPx: cannot parse '${value}' as px`);
  return Number(m[1]);
}

export function isLengthValue(value) {
  try { parseLengthPx(value); return true; } catch { return false; }
}

export function parseCssMatrix(transform) {
  if (transform == null) return [1, 0, 0, 1, 0, 0];
  if (Array.isArray(transform)) {
    if (transform.length === 6) return transform.map(Number);
    if (transform.length === 16) return [transform[0], transform[1], transform[4], transform[5], transform[12], transform[13]];
    throw new Error(`parseCssMatrix: array must have 6 or 16 elements, got ${transform.length}`);
  }
  const s = String(transform).trim().toLowerCase();
  if (!s || s === 'none') return [1, 0, 0, 1, 0, 0];
  let m = /^matrix\(([^)]+)\)$/.exec(s);
  if (m) {
    const v = m[1].split(',').map((x) => Number(x.trim()));
    if (v.length === 6 && v.every(Number.isFinite)) return v;
  }
  m = /^matrix3d\(([^)]+)\)$/.exec(s);
  if (m) {
    const v = m[1].split(',').map((x) => Number(x.trim()));
    if (v.length === 16 && v.every(Number.isFinite)) {
      if (Math.abs(v[2]) > 1e-6 || Math.abs(v[6]) > 1e-6 || Math.abs(v[8]) > 1e-6 || Math.abs(v[9]) > 1e-6 || Math.abs(v[14]) > 1e-6) {
        throw new Error(`parseCssMatrix: non-2D affine matrix3d is outside VecInstance 2D affine fields: '${transform}'`);
      }
      return [v[0], v[1], v[4], v[5], v[12], v[13]];
    }
  }
  throw new Error(`parseCssMatrix: unsupported computed transform '${transform}'`);
}

export function computeAboutOrigin2D(matrix, originX, originY) {
  const [m0, m1, m2, m3, m4, m5] = matrix;
  const ox = Number(originX);
  const oy = Number(originY);
  if (!Number.isFinite(ox) || !Number.isFinite(oy)) throw new RangeError('computeAboutOrigin2D: origin must be finite');
  return [m0, m1, m2, m3, m4 + ox - m0 * ox - m2 * oy, m5 + oy - m1 * ox - m3 * oy];
}

export function resolveTransformOrigin(fields, context = {}) {
  const raw = fields ? (fields.transformOrigin !== undefined ? fields.transformOrigin : fields['transform-origin']) : undefined;
  if (Array.isArray(raw) && raw.length >= 2) return [parseLengthPx(raw[0]), parseLengthPx(raw[1])];
  if (typeof raw === 'string') {
    const parts = raw.trim().split(/\s+/).map(parseLengthPx);
    if (parts.length >= 2 && parts.slice(0, 2).every(Number.isFinite)) return [parts[0], parts[1]];
  }
  if (context.originX !== undefined && context.originY !== undefined) return [Number(context.originX), Number(context.originY)];
  return [0, 0];
}

function alignUp(v, align) {
  return Math.ceil(v / align) * align;
}

function buildPlanOffsets() {
  let vecBytes = VEC_INSTANCE_STRIDE;
  let colorSlotCount = 0;
  for (const d of FIELD_DESCRIPTORS) {
    if (d.kind === 'colorSlot') {
      d._colorSlotIndex = colorSlotCount;
      colorSlotCount += 1;
      d._rgbaBase = vecBytes;
      vecBytes += 16;
    }
  }
  let lenCursor = vecBytes;
  for (const d of FIELD_DESCRIPTORS) {
    if (d.kind === 'length' || d.kind === 'fontWeight') {
      d._lengthOffset = lenCursor;
      lenCursor += 4;
    }
  }
  const u32Start = alignUp(lenCursor, 4);
  let u32Cursor = u32Start;
  for (const d of FIELD_DESCRIPTORS) {
    if (d.kind === 'enum' || d.kind === 'intEnum') {
      d._u32Offset = u32Cursor;
      u32Cursor += 4;
    }
  }
  const u16Start = alignUp(u32Cursor, 2);
  let u16Cursor = u16Start;
  for (const d of FIELD_DESCRIPTORS) {
    if (d.kind === 'enumU16') {
      d._u16Offset = u16Cursor;
      u16Cursor += 2;
    }
  }
  const childColorBase = alignUp(Math.max(lenCursor, u16Cursor + 2), 16);
  // Reserve 4 child-color slots (64B) so translateScalar slots placed after
  // the child region can never collide with child indices 1..3.
  let tsCursor = childColorBase + 64;
  for (const d of FIELD_DESCRIPTORS) {
    if (d.kind === 'translateScalar') {
      d._lengthOffset = tsCursor;
      tsCursor += 4;
    }
  }
  return {
    childColorBase,
    baseF32ByteLength: childColorBase,
    f32ByteLength: alignUp(tsCursor, 4),
    u32ByteLength: Math.max(u32Cursor, 4),
    u16ByteLength: alignUp(Math.max(u16Cursor, 2), 4),
    u32BaseInF32: u32Start,
    u16BaseInF32: u16Start,
    colorSlotCount,
    layoutMetaStart: VEC_INSTANCE_STRIDE,
  };
}

const PLAN_OFFSETS = buildPlanOffsets();
export const FIELD_PLAN_OFFSETS = Object.freeze({
  f32ByteLength: PLAN_OFFSETS.baseF32ByteLength,
  u32ByteLength: PLAN_OFFSETS.u32ByteLength,
  u16ByteLength: PLAN_OFFSETS.u16ByteLength,
  u8ByteLength: 0,
});

export function defaultValueForField(desc) {
  if (!desc) return undefined;
  switch (desc.kind) {
    case 'vecColor':
    case 'colorSlot': return 'rgba(0, 0, 0, 0)';
    case 'opacity': return '1';
    case 'transform': return 'matrix(1, 0, 0, 1, 0, 0)';
    case 'origin': return '0px 0px';
    case 'radius': return '0px';
    case 'length': return '0px';
    case 'translateScalar': return 0;
    case 'borderWidth': return '0px';
    case 'fontWeight': return '400';
    case 'enum': return Object.keys(desc.enumMap).find((k) => desc.enumMap[k] === 0) || Object.keys(desc.enumMap)[0];
    case 'enumU16': return 'visible';
    case 'intEnum': return desc.autoValue ?? 0;
    case 'custom': return desc.defaultValue;
    default: return undefined;
  }
}

export function createEmptyInstanceBlock() {
  const f32 = new Float32Array(PLAN_OFFSETS.baseF32ByteLength / 4);
  f32[VEC_FIELDS.V_MAT_LINEAR / 4] = 1;
  f32[(VEC_FIELDS.V_MAT_LINEAR + 12) / 4] = 1;
  f32[VEC_FIELDS.V_OPACITY / 4] = 1;
  for (let i = 0; i < 4; i += 1) {
    f32[VEC_FIELDS.V_COLOR / 4 + i] = i === 3 ? 1 : 0;
  }
  return {
    f32,
    u32: new Uint32Array(PLAN_OFFSETS.u32ByteLength / 4),
    u16: new Uint16Array(PLAN_OFFSETS.u16ByteLength / 2),
    u8: new Uint8Array(0),
  };
}

export function normalizeBlockViews(block) {
  const src = block || {};
  const f32 = src.f32 instanceof Float32Array ? src.f32.slice() : Float32Array.from(src.f32 || []);
  const u32 = src.u32 instanceof Uint32Array ? src.u32.slice() : Uint32Array.from(src.u32 || []);
  const u16 = src.u16 instanceof Uint16Array ? src.u16.slice() : Uint16Array.from(src.u16 || []);
  const u8 = src.u8 instanceof Uint8Array ? src.u8.slice() : Uint8Array.from(src.u8 || []);
  return { f32, u32, u16, u8 };
}

function addEntry(map, pool, byteOffset, valueType, value, fieldKey, sourceProperty) {
  const normVal = normalizeTypedValue(valueType, value);
  const key = `${pool}:${byteOffset}`;
  const prev = map.get(key);
  if (prev && prev.fieldKey !== fieldKey) {
    throw new Error(`field-mapper: entry collision at ${key}: ${prev.fieldKey} and ${fieldKey} both write the same slot (valueType ${valueType}); field plan offsets overlap`);
  }
  map.set(key, {
    pool, byteOffset, valueType, value: normVal,
    fieldKey, sourceProperty,
  });
}

export function fieldLookupNames(desc) {
  const list = [desc.key, ...(desc.css || [])];
  return Array.from(new Set(list));
}

function writeDescriptorEntries(desc, fields, map, context) {
  const rawVal = pickCssValue(fields, fieldLookupNames(desc));
  if (rawVal === undefined || rawVal === null || rawVal === '') return;

  if (desc.kind === 'origin') return;

  if (desc.kind === 'custom') {
    const byteOffset = desc.byteOffset;
    const valueType = desc.valueType !== undefined ? Number(desc.valueType) : 1;
    const pool = desc.pool || POOL_FOR_VALUE_TYPE[valueType];
    if (!Number.isInteger(byteOffset) || byteOffset < 0) {
      throw new RangeError(`field-mapper custom field '${desc.key}': byteOffset must be a non-negative integer, got ${byteOffset}`);
    }
    const expectedPool = POOL_FOR_VALUE_TYPE[valueType];
    if (expectedPool === undefined) {
      throw new RangeError(`field-mapper custom field '${desc.key}': unsupported valueType ${valueType}`);
    }
    if (pool !== expectedPool) {
      throw new RangeError(`field-mapper custom field '${desc.key}': pool '${pool}' does not match valueType ${valueType} pool '${expectedPool}'`);
    }
    if (byteOffset % BPE_FOR_VALUE_TYPE[valueType] !== 0) {
      throw new RangeError(`field-mapper custom field '${desc.key}': byteOffset ${byteOffset} is not ${BPE_FOR_VALUE_TYPE[valueType]}-byte aligned for valueType ${valueType}`);
    }
    if (typeof desc.encode === 'function') {
      const sub = desc.encode(rawVal, { context });
      if (!sub || typeof sub[Symbol.iterator] !== 'function') {
        throw new TypeError(`field-mapper custom field '${desc.key}': encode() must return an iterable of entry objects`);
      }
      for (const s of sub) {
        if (!s || typeof s !== 'object') {
          throw new TypeError(`field-mapper custom field '${desc.key}': encode() returned a non-object entry ${s === null ? 'null' : typeof s}`);
        }
        const sPool = s.pool !== undefined && s.pool !== null && s.pool !== '' ? String(s.pool) : pool;
        const sVt = s.valueType !== undefined && s.valueType !== null ? Number(s.valueType) : valueType;
        const sExpected = POOL_FOR_VALUE_TYPE[sVt];
        if (sExpected === undefined) {
          throw new RangeError(`field-mapper custom field '${desc.key}': encode() returned unsupported valueType ${s.valueType}`);
        }
        if (sPool !== sExpected) {
          throw new RangeError(`field-mapper custom field '${desc.key}': encode() returned pool '${sPool}' which does not match valueType ${sVt} pool '${sExpected}'`);
        }
        const sOff = s.byteOffset !== undefined ? s.byteOffset : byteOffset;
        const sBpe = BPE_FOR_VALUE_TYPE[sVt];
        if (!Number.isInteger(sOff) || sOff < 0 || sOff % sBpe !== 0) {
          throw new RangeError(`field-mapper custom field '${desc.key}': encode() returned byteOffset ${sOff} which is not ${sBpe}-byte aligned for valueType ${sVt}`);
        }
        addEntry(map, sPool, sOff, sVt, s.value, `${desc.key}:${s.suffix || 0}`, desc.key);
      }
    } else {
      let value = rawVal;
      if (valueType === 1 && typeof value !== 'number') {
        value = desc.parse ? desc.parse(value) : parseFloat(String(value));
      } else if (desc.parse) {
        value = desc.parse(value);
      }
      addEntry(map, pool, byteOffset, valueType, value, desc.key, desc.key);
    }
    return;
  }

  if (desc.kind === 'translateScalar') {
    const n = parseLengthPx(rawVal);
    addEntry(map, 'f32', desc._lengthOffset, 1, n, `translate:${desc.key}`, desc.key);
    return;
  }

  if (desc.kind === 'vecColor') {
    const rgba = Array.isArray(rawVal) && rawVal.length === 4 ? rawVal.map(roundF32) : parseCssColor(String(rawVal));
    for (let i = 0; i < 4; i += 1) addEntry(map, 'f32', VEC_FIELDS.V_COLOR + i * 4, 1, rgba[i], `${desc.key}:rgba[${i}]`, desc.key);
    return;
  }

  if (desc.kind === 'colorSlot') {
    const rgba = Array.isArray(rawVal) && rawVal.length === 4 ? rawVal.map(roundF32) : parseCssColor(String(rawVal));
    for (let i = 0; i < 4; i += 1) addEntry(map, 'f32', desc._rgbaBase + i * 4, 1, rgba[i], `${desc.key}:rgba[${i}]`, desc.key);
    return;
  }

  if (desc.kind === 'opacity') {
    const n = typeof rawVal === 'number' ? rawVal : Number(rawVal);
    if (!Number.isFinite(n)) throw new Error(`field-mapper: invalid opacity '${rawVal}'`);
    addEntry(map, 'f32', VEC_FIELDS.V_OPACITY, 1, n, 'opacity', desc.key);
    return;
  }

  if (desc.kind === 'transform') {
    const m = parseCssMatrix(rawVal);
    const [ox, oy] = resolveTransformOrigin(fields, context);
    const aff = computeAboutOrigin2D(m, ox, oy);
    for (let i = 0; i < 4; i += 1) addEntry(map, 'f32', VEC_FIELDS.V_MAT_LINEAR + i * 4, 1, aff[i], `transform:m${i}`, desc.key);
    addEntry(map, 'f32', VEC_FIELDS.V_CX, 1, aff[4], 'transform:cx', desc.key);
    addEntry(map, 'f32', VEC_FIELDS.V_CY, 1, aff[5], 'transform:cy', desc.key);
    return;
  }

  if (desc.kind === 'length') {
    let px;
    try { px = parseLengthPx(rawVal); } catch (err) { throw new Error(`field-mapper length '${desc.key}' (${desc.css[0]}) failed on value '${rawVal}': ${err.message}`); }
    addEntry(map, 'f32', desc._lengthOffset, 1, px, `length:${desc.key}`, desc.key);
    return;
  }

  if (desc.kind === 'fontWeight') {
    const s = String(rawVal).trim().toLowerCase();
    const n = s === 'normal' ? 400 : s === 'bold' ? 700 : Number(s);
    if (!Number.isFinite(n)) throw new Error(`field-mapper: invalid fontWeight '${rawVal}'`);
    addEntry(map, 'f32', desc._lengthOffset, 1, n, 'fontWeight', desc.key);
    return;
  }

  if (desc.kind === 'borderWidth') {
    const px = parseLengthPx(rawVal);
    addEntry(map, 'f32', VEC_FIELDS.V_INSETS + desc.side * 4, 1, px, `insets[${desc.side}]`, desc.key);
    return;
  }

  if (desc.kind === 'radius') {
    const [rx, ry] = parseBorderRadiusCorner(rawVal);
    const base = desc.corner < 2 ? VEC_FIELDS.V_R01 + desc.corner * 8 : VEC_FIELDS.V_R23 + (desc.corner - 2) * 8;
    addEntry(map, 'f32', base, 1, rx, `${desc.key}:rx`, desc.key);
    addEntry(map, 'f32', base + 4, 1, ry, `${desc.key}:ry`, desc.key);
    return;
  }

  if (desc.kind === 'enum') {
    const code = desc.enumMap[String(rawVal).trim().toLowerCase()];
    if (code === undefined) throw new Error(`field-mapper: unsupported enum value '${rawVal}' for ${desc.key}`);
    addEntry(map, 'u32', desc._u32Offset, 2, code, `enum:${desc.key}`, desc.key);
    return;
  }

  if (desc.kind === 'enumU16') {
    const code = desc.enumMap[String(rawVal).trim().toLowerCase()];
    if (code === undefined) throw new Error(`field-mapper: unsupported enum value '${rawVal}' for ${desc.key}`);
    addEntry(map, 'u16', desc._u16Offset, 4, code, `enum:${desc.key}`, desc.key);
    return;
  }

  if (desc.kind === 'intEnum') {
    const n = String(rawVal).trim() === 'auto' ? (desc.autoValue ?? 0) : Number(rawVal);
    if (!Number.isInteger(n)) throw new Error(`field-mapper: expected integer for ${desc.key}, got ${rawVal}`);
    addEntry(map, 'u32', desc._u32Offset, 3, n, `int:${desc.key}`, desc.key);
  }
}

function parseBorderRadiusCorner(value) {
  if (Array.isArray(value)) return [Number(value[0]), Number(value[1])];
  const raw = String(value).trim();
  const parts = raw.split('/').map((s) => s.trim());
  const h = parseLengthPx(parts[0].split(/\s+/)[0]);
  const v = parts[1] ? parseLengthPx(parts[1].split(/\s+/)[0]) : h;
  return [roundF32(h), roundF32(v)];
}

export function mergeDescriptorsByKey(extraDescriptors) {
  const map = new Map();
  for (const d of FIELD_DESCRIPTORS) map.set(d.key, d);
  if (extraDescriptors) {
    for (const d of extraDescriptors) {
      if (d && d.key) map.set(d.key, d);
    }
  }
  return Array.from(map.values());
}

export function encodeFieldsToEntries(fieldsDict, keysOrAll, context = {}, extraDescriptors = null) {
  const map = new Map();
  const onlySet = keysOrAll ? new Set(keysOrAll.map((k) => canonicalFieldKey(k) || k)) : null;
  const descriptors = mergeDescriptorsByKey(extraDescriptors);
  for (const desc of descriptors) {
    if (onlySet && !onlySet.has(desc.key)) continue;
    writeDescriptorEntries(desc, fieldsDict, map, context);
  }
  return Array.from(map.values()).sort((a, b) => {
    if (a.pool !== b.pool) return a.pool < b.pool ? -1 : 1;
    return a.byteOffset - b.byteOffset;
  });
}

const ENTRY_INT_RANGES = Object.freeze({
  2: [0, 0xffffffff],
  3: [-0x80000000, 0x7fffffff],
  4: [0, 0xffff],
  5: [0, 0xff],
  6: [-0x8000, 0x7fff],
});

export function validatePatchEntry(entry, index, blockByteLengths) {
  const label = `entries[${index}]`;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new TypeError(`writeEntriesIntoBlock: ${label} must be a patch entry object, got ${entry === null ? 'null' : typeof entry}`);
  }
  const valueType = entry.valueType;
  if (!Number.isInteger(valueType) || BPE_FOR_VALUE_TYPE[valueType] === undefined) {
    throw new RangeError(`writeEntriesIntoBlock: ${label} has unsupported valueType ${valueType}`);
  }
  const expectedPool = POOL_FOR_VALUE_TYPE[valueType];
  const pool = entry.pool !== undefined ? entry.pool : expectedPool;
  if (pool !== expectedPool) {
    throw new RangeError(`writeEntriesIntoBlock: ${label} pool '${pool}' does not match valueType ${valueType} pool '${expectedPool}'`);
  }
  const bpe = BPE_FOR_VALUE_TYPE[valueType];
  const byteOffset = entry.byteOffset;
  if (!Number.isInteger(byteOffset) || byteOffset < 0) {
    throw new RangeError(`writeEntriesIntoBlock: ${label} byteOffset must be a non-negative integer, got ${byteOffset}`);
  }
  if (byteOffset % bpe !== 0) {
    throw new RangeError(`writeEntriesIntoBlock: ${label} byteOffset ${byteOffset} is not ${bpe}-byte aligned for valueType ${valueType}`);
  }
  if (blockByteLengths !== undefined) {
    const span = blockByteLengths[pool];
    if (span === undefined || byteOffset + bpe > span) {
      throw new RangeError(`writeEntriesIntoBlock: ${label} entry ${pool}@${byteOffset} (type ${valueType}) out of bounds of ${span} bytes`);
    }
  }
  if (valueType === 1) {
    if (typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
      throw new RangeError(`writeEntriesIntoBlock: ${label} f32 value must be a finite number, got ${entry.value}`);
    }
  } else {
    const range = ENTRY_INT_RANGES[valueType];
    if (!Number.isInteger(entry.value) || entry.value < range[0] || entry.value > range[1]) {
      throw new RangeError(`writeEntriesIntoBlock: ${label} value ${entry.value} out of range for valueType ${valueType}`);
    }
  }
  return { pool, byteOffset, bpe, valueType, value: entry.value };
}

export function validatePatchEntries(entries, block) {
  if (!Array.isArray(entries)) {
    throw new TypeError(`writeEntriesIntoBlock: entries must be an array, got ${entries === null ? 'null' : typeof entries}`);
  }
  const spans = block
    ? {
      f32: block.f32 ? block.f32.byteLength : 0,
      u32: block.u32 ? block.u32.byteLength : 0,
      u16: block.u16 ? block.u16.byteLength : 0,
      u8: block.u8 ? block.u8.byteLength : 0,
    }
    : undefined;
  const checked = entries.map((e, i) => validatePatchEntry(e, i, spans));
  const seen = new Map();
  for (let i = 0; i < checked.length; i += 1) {
    const c = checked[i];
    const key = `${c.pool}:${c.byteOffset}`;
    const prev = seen.get(key);
    if (prev !== undefined && !Object.is(prev.value, c.value)) {
      throw new RangeError(`writeEntriesIntoBlock: entries[${i}] and entries[${prev.index}] both write ${key} with different values (${prev.value} vs ${c.value}); conflicting duplicate writes must be resolved before applying`);
    }
    if (prev === undefined) seen.set(key, { index: i, value: c.value });
  }
  return checked;
}

export function writeEntriesIntoBlock(block, entries) {
  const norm = normalizeBlockViews(block);
  const checked = validatePatchEntries(entries, norm);
  for (const c of checked) {
    norm[c.pool][c.byteOffset / c.bpe] = c.value;
  }
  return norm;
}

export function decodeEntriesToFieldValues(entries) {
  const readMap = new Map();
  for (const e of entries) readMap.set(`${e.pool}:${e.byteOffset}`, e.value);

  const readF = (byteOffset) => {
    const v = readMap.get(`f32:${byteOffset}`);
    return v === undefined ? 0 : v;
  };
  const readU = (byteOffset) => readMap.get(`u32:${byteOffset}`) || 0;
  const readU16 = (byteOffset) => readMap.get(`u16:${byteOffset}`) || 0;

  const out = {};
  for (const desc of FIELD_DESCRIPTORS) {
    if (desc.kind === 'origin') continue;
    if (desc.kind === 'vecColor') {
      out[desc.key] = [0, 1, 2, 3].map((i) => readF(VEC_FIELDS.V_COLOR + i * 4));
    } else if (desc.kind === 'colorSlot') {
      out[desc.key] = [0, 1, 2, 3].map((i) => readF(desc._rgbaBase + i * 4));
    } else if (desc.kind === 'opacity') {
      out.opacity = readF(VEC_FIELDS.V_OPACITY);
    } else if (desc.kind === 'transform') {
      out.transform = [
        readF(VEC_FIELDS.V_MAT_LINEAR), readF(VEC_FIELDS.V_MAT_LINEAR + 4),
        readF(VEC_FIELDS.V_MAT_LINEAR + 8), readF(VEC_FIELDS.V_MAT_LINEAR + 12),
        readF(VEC_FIELDS.V_CX), readF(VEC_FIELDS.V_CY),
      ];
    } else if (desc.kind === 'length' || desc.kind === 'translateScalar') {
      out[desc.key] = readF(desc._lengthOffset);
    } else if (desc.kind === 'fontWeight') {
      out.fontWeight = readF(desc._lengthOffset);
    } else if (desc.kind === 'borderWidth') {
      out[desc.key] = readF(VEC_FIELDS.V_INSETS + desc.side * 4);
    } else if (desc.kind === 'radius') {
      const base = desc.corner < 2 ? VEC_FIELDS.V_R01 + desc.corner * 8 : VEC_FIELDS.V_R23 + (desc.corner - 2) * 8;
      out[desc.key] = [readF(base), readF(base + 4)];
    } else if (desc.kind === 'enum') {
      out[desc.key] = readU(desc._u32Offset);
    } else if (desc.kind === 'enumU16') {
      out[desc.key] = readU16(desc._u16Offset);
    } else if (desc.kind === 'intEnum') {
      out[desc.key] = readU(desc._u32Offset) | 0;
    }
  }
  return out;
}

export function valuesClose(a, b, tol = 1e-4) {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!valuesClose(a[i], b[i], tol)) return false;
    return true;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) <= tol;
  }
  return a === b;
}

export function canonicalizeCssFieldsForComparison(rawFields, keys) {
  const out = {};
  for (const key of keys) {
    const desc = KEY_TO_DESCRIPTOR.get(key);
    if (!desc) continue;
    const v = pickCssValue(rawFields, desc.css);
    if (v === undefined) continue;
    out[key] = normalizeFieldValueForCompare(desc, v);
  }
  return out;
}

export function normalizeFieldValueForCompare(desc, value) {
  if (desc.kind === 'origin') return undefined;
  if (desc.kind === 'vecColor' || desc.kind === 'colorSlot') {
    return Array.isArray(value) ? value.map(roundF32) : parseCssColor(String(value));
  }
  if (desc.kind === 'opacity') return roundF32(typeof value === 'number' ? value : Number(value));
  if (desc.kind === 'transform') return parseCssMatrix(value).map(roundF32);
  if (desc.kind === 'length' || desc.kind === 'borderWidth' || desc.kind === 'translateScalar') return roundF32(parseLengthPx(value));
  if (desc.kind === 'custom') {
    if (desc.valueType !== undefined && Number(desc.valueType) !== 1) return value;
    return roundF32(desc.parse && typeof value !== 'number' ? desc.parse(value) : parseFloat(String(value)));
  }
  if (desc.kind === 'fontWeight') {
    const s = String(value).trim().toLowerCase();
    return roundF32(s === 'normal' ? 400 : s === 'bold' ? 700 : Number(s));
  }
  if (desc.kind === 'radius') {
    const [rx, ry] = parseBorderRadiusCorner(value);
    return [rx, ry];
  }
  if (desc.kind === 'enum') {
    const c = desc.enumMap[String(value).trim().toLowerCase()];
    if (c === undefined) throw new Error(`unsupported enum value '${value}' for ${desc.key}`);
    return c;
  }
  if (desc.kind === 'enumU16') {
    const c = desc.enumMap[String(value).trim().toLowerCase()];
    if (c === undefined) throw new Error(`unsupported enum value '${value}' for ${desc.key}`);
    return c;
  }
  if (desc.kind === 'intEnum') {
    return String(value).trim() === 'auto' ? (desc.autoValue ?? 0) : Number(value);
  }
  return value;
}

export function readbackDecodedFieldsToComputedStyle(decoded, keys) {
  const out = {};
  for (const key of keys) {
    const desc = KEY_TO_DESCRIPTOR.get(key);
    if (!desc || desc.kind === 'origin') continue;
    const v = decoded[key];
    if (v === undefined) continue;
    if (desc.kind === 'length' || desc.kind === 'borderWidth' || desc.kind === 'fontWeight') out[key] = v;
    else out[key] = v;
  }
  return out;
}

export function decodeBlockToFieldValues(block) {
  const norm = normalizeBlockViews(block);
  const readF = (off) => (off / 4 < norm.f32.length ? norm.f32[off / 4] : 0);
  const readU = (off) => (off / 4 < norm.u32.length ? norm.u32[off / 4] : 0);
  const readU16 = (off) => (off / 2 < norm.u16.length ? norm.u16[off / 2] : 0);
  const out = {};
  for (const desc of FIELD_DESCRIPTORS) {
    if (desc.kind === 'origin') continue;
    if (desc.kind === 'vecColor') out[desc.key] = [0, 1, 2, 3].map((i) => readF(VEC_FIELDS.V_COLOR + i * 4));
    else if (desc.kind === 'colorSlot') out[desc.key] = [0, 1, 2, 3].map((i) => readF(desc._rgbaBase + i * 4));
    else if (desc.kind === 'opacity') out.opacity = readF(VEC_FIELDS.V_OPACITY);
    else if (desc.kind === 'transform') {
      out.transform = [
        readF(VEC_FIELDS.V_MAT_LINEAR), readF(VEC_FIELDS.V_MAT_LINEAR + 4),
        readF(VEC_FIELDS.V_MAT_LINEAR + 8), readF(VEC_FIELDS.V_MAT_LINEAR + 12),
        readF(VEC_FIELDS.V_CX), readF(VEC_FIELDS.V_CY),
      ];
    } else if (desc.kind === 'length' || desc.kind === 'fontWeight' || desc.kind === 'translateScalar') out[desc.key] = readF(desc._lengthOffset);
    else if (desc.kind === 'borderWidth') out[desc.key] = readF(VEC_FIELDS.V_INSETS + desc.side * 4);
    else if (desc.kind === 'radius') {
      const base = desc.corner < 2 ? VEC_FIELDS.V_R01 + desc.corner * 8 : VEC_FIELDS.V_R23 + (desc.corner - 2) * 8;
      out[desc.key] = [readF(base), readF(base + 4)];
    } else if (desc.kind === 'enum') out[desc.key] = readU(desc._u32Offset);
    else if (desc.kind === 'enumU16') out[desc.key] = readU16(desc._u16Offset);
    else if (desc.kind === 'intEnum') out[desc.key] = readU(desc._u32Offset) | 0;
  }
  return out;
}

export const CHILD_COLOR_SLOT_BASE_OFFSET = PLAN_OFFSETS.childColorBase;

export function childColorByteOffset(childIndex) {
  return CHILD_COLOR_SLOT_BASE_OFFSET + childIndex * 16;
}

export function encodeChildColorEntries(childIndex, rgbaArray, sourceProperty) {
  const base = childColorByteOffset(childIndex);
  return [0, 1, 2, 3].map((i) => ({
    pool: 'f32',
    byteOffset: base + i * 4,
    valueType: 1,
    value: roundF32(rgbaArray[i]),
    fieldKey: `${sourceProperty}:rgba[${i}]`,
    sourceProperty,
  }));
}

export function readChildColorFromBlock(block, childIndex) {
  const norm = normalizeBlockViews(block);
  const base = childColorByteOffset(childIndex);
  return [0, 1, 2, 3].map((i) => norm.f32[(base + i * 4) / 4]);
}
