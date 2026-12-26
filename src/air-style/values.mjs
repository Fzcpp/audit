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

export const VAR_MAX_DEPTH = 10;

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

function clamp01(n) {
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

function isNumberToken(text) {
  return typeof text === 'string' && NUMBER_RE.test(text.trim());
}

const NAMED_COLORS = Object.freeze({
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

/**
 * Parse a CSS color into normalized `{ r, g, b, a }` floats (0..1 each).
 * Supports #rgb/#rgba/#rrggbb/#rrggbbaa, rgb()/rgba() both comma and space/slash
 * syntax, `transparent`, common named colors and `currentColor` (resolved from
 * the optional `currentColor` argument; when absent `currentColor` yields null).
 * Returns null for anything unrecognized or unsupported.
 *
 * @param {string} text
 * @param {{r:number,g:number,b:number,a:number}|string|null} [currentColor]
 * @returns {{r:number,g:number,b:number,a:number}|null}
 */
export function parseColor(text, currentColor = null) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'currentcolor') {
    if (!currentColor) return null;
    if (typeof currentColor === 'string') return parseColor(currentColor, null);
    if (typeof currentColor === 'object' && Number.isFinite(currentColor.r)) {
      return rgba(currentColor.r, currentColor.g, currentColor.b, currentColor.a === undefined ? 1 : currentColor.a);
    }
    return null;
  }
  if (trimmed[0] === '#') return parseHex(trimmed);
  if (/^rgba?\(/i.test(trimmed)) return parseFunctionalColor(trimmed);
  const named = NAMED_COLORS[lower];
  if (named) return rgba(named[0] / 255, named[1] / 255, named[2] / 255, named[3]);
  return null;
}

const LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))([a-zA-Z%]*)$/;

function isMathExpression(text) {
  const lower = text.toLowerCase();
  return lower.startsWith('calc(') || lower.startsWith('clamp(') || lower.startsWith('min(') || lower.startsWith('max(');
}

/**
 * Parse a CSS length token.
 * Returns `{ value, unit }` where unit is one of: `'px' | 'em' | 'rem' | '%' | 'vw' | 'vh' | 'auto' | 'none'`,
 * or `{ value: 0, unit: 'calc', expression }` for `calc()/clamp()/min()/max()`
 * expressions (evaluated later by `resolveLength` / `evaluateCalc` with a context).
 * Unitless zero maps to `{ value: 0, unit: 'px' }`. Anything unsupported returns null.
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
  if (unit !== 'px' && unit !== 'em' && unit !== 'rem' && unit !== '%' && unit !== 'vw' && unit !== 'vh') return null;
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
 * parentheses, `+ - * /`, px/%/em/rem/vw/vh lengths and unitless numbers).
 * `var()` references are not resolved here; run `resolveVars` first.
 *
 * Context fields: `parentFontSize` (em base, default 16), `rootFontSize`
 * (rem base, default 16), `viewport` (`{width,height}`, default 0×0), `percentBase`
 * (% base, defaults to viewport width).
 *
 * @param {string} text
 * @param {{parentFontSize?:number, rootFontSize?:number, viewport?:{width:number,height:number}, percentBase?:number}} [ctx]
 * @returns {{value:number, unit:'px'|'number'}|null}
 */
export function evaluateCalc(text, ctx = {}) {
  if (typeof text !== 'string') return null;
  const source = text.trim();
  if (!source) return null;
  const context = ctx && typeof ctx === 'object' ? ctx : {};
  const vp = context.viewport && typeof context.viewport === 'object' ? context.viewport : {};
  const vwBase = Number.isFinite(Number(vp.width)) ? Number(vp.width) : 0;
  const vhBase = Number.isFinite(Number(vp.height)) ? Number(vp.height) : 0;
  const parentFontSize = Number.isFinite(Number(context.parentFontSize)) ? Number(context.parentFontSize) : 16;
  const rootFontSize = Number.isFinite(Number(context.rootFontSize)) ? Number(context.rootFontSize) : 16;
  const percentBase = Number.isFinite(Number(context.percentBase)) ? Number(context.percentBase) : vwBase;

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
      case '': return { kind: 'num', value: signed };
      case 'px': return { kind: 'len', value: signed };
      case 'em': return { kind: 'len', value: signed * parentFontSize };
      case 'rem': return { kind: 'len', value: signed * rootFontSize };
      case 'vw': return { kind: 'len', value: (signed * vwBase) / 100 };
      case 'vh': return { kind: 'len', value: (signed * vhBase) / 100 };
      case '%': return { kind: 'len', value: (signed * percentBase) / 100 };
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
      const value = Math.max(args[0].value, Math.min(args[1].value, args[2].value));
      return Number.isFinite(value) ? { kind, value } : null;
    }
    const kind = args[0].kind;
    for (let i = 1; i < args.length; i += 1) {
      if (args[i].kind !== kind) return null;
    }
    let value = args[0].value;
    for (let i = 1; i < args.length; i += 1) {
      value = name === 'min' ? Math.min(value, args[i].value) : Math.max(value, args[i].value);
    }
    return Number.isFinite(value) ? { kind, value } : null;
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

/**
 * Map a parseLength unit string to the frozen UNIT enum from style-contract.
 * @param {string} unit
 * @returns {number|null}
 */
export function lengthUnitToEnum(unit) {
  switch (unit) {
    case 'px': return UNIT.PX;
    case '%': return UNIT.PCT;
    case 'auto': return UNIT.AUTO;
    case 'em': return UNIT.EM;
    case 'rem': return UNIT.REM;
    case 'vw': return UNIT.VW;
    case 'vh': return UNIT.VH;
    case 'none': return UNIT.NONE;
    default: return null;
  }
}

/**
 * Resolve a parsed length to CSS pixels using a computed context.
 * `em` uses `parentFontSize` (per module ruling), `rem` uses `rootFontSize`,
 * `%` uses `percentBase` (defaults to viewport width), `vw`/`vh` use viewport,
 * `calc` evaluates its math expression against the same context.
 * `auto`/`none` resolve to null.
 *
 * @param {{value:number, unit:string, expression?:string}} len
 * @param {{parentFontSize?:number, rootFontSize?:number, percentBase?:number, viewport?:{width:number,height:number}}} [ctx]
 * @returns {number|null}
 */
export function resolveLength(len, ctx = {}) {
  if (!len || typeof len !== 'object') return null;
  const parentFontSize = ctx.parentFontSize === undefined ? 16 : ctx.parentFontSize;
  const rootFontSize = ctx.rootFontSize === undefined ? 16 : ctx.rootFontSize;
  const viewport = ctx.viewport || { width: 0, height: 0 };
  switch (len.unit) {
    case 'px': return len.value;
    case 'em': return len.value * parentFontSize;
    case 'rem': return len.value * rootFontSize;
    case '%': {
      const base = ctx.percentBase === undefined ? viewport.width : ctx.percentBase;
      return (len.value / 100) * base;
    }
    case 'vw': return (len.value / 100) * viewport.width;
    case 'vh': return (len.value / 100) * viewport.height;
    case 'calc': {
      const res = evaluateCalc(len.expression, {
        parentFontSize,
        rootFontSize,
        viewport,
        percentBase: ctx.percentBase === undefined ? viewport.width : ctx.percentBase,
      });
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

/**
 * Static list of longhand property names produced by a shorthand (or `[prop]`
 * for a longhand). Used for `initial` / `unset` resets.
 * @param {string} prop kebab-case property name
 * @returns {string[]}
 */
export function shorthandLonghands(prop) {
  const p = String(prop).toLowerCase();
  if (TRBL_SHORTHANDS[p]) return TRBL_SHORTHANDS[p].slice();
  if (p === 'border' || p === 'border-top' || p === 'border-right' || p === 'border-bottom' || p === 'border-left') {
    const sides = p === 'border' ? ['top', 'right', 'bottom', 'left'] : [p.slice('border-'.length)];
    const out = [];
    for (const side of sides) out.push(`border-${side}-width`, `border-${side}-style`, `border-${side}-color`);
    return out;
  }
  if (p === 'flex') return ['flex-grow', 'flex-shrink', 'flex-basis'];
  if (p === 'gap') return ['row-gap', 'column-gap'];
  if (p === 'overflow') return ['overflow-x', 'overflow-y'];
  if (p === 'font') return ['font-style', 'font-weight', 'font-size', 'line-height', 'font-family'];
  if (p === 'background') return ['background-color', 'background-image'];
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

function isFlexBasisToken(tok) {
  const low = tok.toLowerCase();
  if (low === 'auto' || low === 'content') return true;
  const len = parseLength(tok);
  return !!(len && len.unit !== 'auto' && len.unit !== 'none');
}

function expandFlex(value) {
  const lower = value.trim().toLowerCase();
  if (lower === 'none') return { 'flex-grow': '0', 'flex-shrink': '0', 'flex-basis': 'auto' };
  if (lower === 'auto') return { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': 'auto' };
  if (lower === 'initial') return { 'flex-grow': '0', 'flex-shrink': '1', 'flex-basis': 'auto' };
  const tokens = splitValueTokens(value);
  if (tokens.length === 1) {
    if (isNumberToken(tokens[0])) return { 'flex-grow': tokens[0].trim(), 'flex-shrink': '1', 'flex-basis': '0%' };
    if (isFlexBasisToken(tokens[0])) return { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': tokens[0] };
    return null;
  }
  if (tokens.length === 2) {
    if (isNumberToken(tokens[0]) && isNumberToken(tokens[1])) return { 'flex-grow': tokens[0].trim(), 'flex-shrink': tokens[1].trim(), 'flex-basis': '0%' };
    if (isNumberToken(tokens[0]) && isFlexBasisToken(tokens[1])) return { 'flex-grow': tokens[0].trim(), 'flex-shrink': '1', 'flex-basis': tokens[1] };
    return null;
  }
  if (tokens.length === 3) {
    if (isNumberToken(tokens[0]) && isNumberToken(tokens[1]) && isFlexBasisToken(tokens[2])) {
      return { 'flex-grow': tokens[0].trim(), 'flex-shrink': tokens[1].trim(), 'flex-basis': tokens[2] };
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

const FONT_SIZE_TOKEN_RE = /(?:^|\s)((?:[+-]?(?:\d+\.?\d*|\.\d+)(?:px|em|rem|%|pt|vw|vh))|xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger)(?:\s*\/\s*(\S+))?/i;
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
  const out = { 'font-size': size };
  if (lineHeight) out['line-height'] = lineHeight;
  if (prefix) {
    const tokens = splitValueTokens(prefix);
    for (const tok of tokens) {
      const low = tok.toLowerCase();
      if (low === 'italic' || low === 'oblique') {
        out['font-style'] = low;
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

function expandBackground(value) {
  const tokens = splitValueTokens(value);
  if (tokens.length === 0) return null;
  let color = null;
  let image = null;
  let sawNone = false;
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === 'none') {
      sawNone = true;
      continue;
    }
    if (/^url\(/i.test(tok) || /^(?:linear|radial)-gradient\(/i.test(tok)) {
      if (image === null) image = tok;
      continue;
    }
    if (low === 'currentcolor' || parseColor(tok) !== null) {
      if (color === null) color = tok;
      continue;
    }
    // repeat / position / size / attachment / box keywords are ignored
  }
  if (color === null && image === null && !sawNone) return null;
  return {
    'background-color': color !== null ? color : 'transparent',
    'background-image': image !== null ? image : 'none',
  };
}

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
 * gap (1-2), background (color + image part), overflow (1-2).
 *
 * @param {string} prop
 * @param {string} value
 * @returns {Object<string,string>|null}
 */
export function expandShorthand(prop, value) {
  if (typeof prop !== 'string' || typeof value !== 'string') return null;
  const p = prop.trim().toLowerCase();
  const v = value.trim();
  if (!v) return null;
  if (/var\(/i.test(v)) return null;
  if (TRBL_SHORTHANDS[p]) return expandTrbl(p, v);
  if (p === 'flex') return expandFlex(v);
  if (p === 'gap') {
    const tokens = splitValueTokens(v);
    if (tokens.length < 1 || tokens.length > 2) return null;
    return { 'row-gap': tokens[0], 'column-gap': tokens.length === 2 ? tokens[1] : tokens[0] };
  }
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
  return null;
}

export const SHORTHAND_PROPS = Object.freeze([
  'margin',
  'padding',
  'inset',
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
  'background',
  'overflow',
]);

/**
 * @param {string} prop kebab-case property name
 * @returns {boolean}
 */
export function isShorthand(prop) {
  return SHORTHAND_PROPS.includes(String(prop).toLowerCase());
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

/**
 * Parse a `linear-gradient()` / `radial-gradient()` string.
 * Returns `{ type, angle?, descriptor?, stops: [{ color, position }] }` where
 * `position` is a 0..1 fraction or null when omitted.
 *
 * @param {string} text
 * @param {{currentColor?:{r:number,g:number,b:number,a:number}}} [opts]
 * @returns {object|null}
 */
export function parseGradient(text, opts = {}) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  const m = /^(linear|radial)-gradient\((.*)\)$/is.exec(s);
  if (!m) return null;
  const type = m[1].toLowerCase();
  const inner = m[2].trim();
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
  } else {
    const firstTokens = splitValueTokens(parts[0].trim());
    const firstLow = parts[0].trim().toLowerCase();
    const firstIsColor = firstLow === 'currentcolor' || (firstTokens.length <= 2 && parseColor(firstTokens[0], fallbackColor) !== null && !/gradient|at|circle|ellipse|closest|farthest/.test(firstLow));
    if (!firstIsColor) {
      descriptor = firstLow;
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
      if (tok.toLowerCase() === 'currentcolor') {
        color = { ...fallbackColor };
        continue;
      }
      const c = parseColor(tok, fallbackColor);
      if (c) {
        if (color) return null;
        color = c;
        continue;
      }
      if (tok.endsWith('%') && isNumberToken(tok.slice(0, -1))) {
        positions.push(Number(tok.slice(0, -1)) / 100);
        continue;
      }
      if (tok === '0') {
        positions.push(0);
        continue;
      }
      return null;
    }
    if (!color) return null;
    if (positions.length === 0) stops.push({ color, position: null });
    else for (const pos of positions) stops.push({ color: { ...color }, position: pos });
  }
  if (stops.length < 2) return null;
  if (type === 'linear') return { type, angle, stops };
  return { type, descriptor, stops };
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
