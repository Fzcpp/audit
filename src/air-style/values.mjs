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
const FILTER_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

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
  if (p === 'gap' || p === 'grid-gap') return ['row-gap', 'column-gap'];
  if (p === 'overflow') return ['overflow-x', 'overflow-y'];
  if (p === 'font') return ['font-style', 'font-weight', 'font-size', 'line-height', 'font-family'];
  if (p === 'background') return ['background-color', 'background-image'];
  if (p === 'text-stroke') return ['text-stroke-width', 'text-stroke-color'];
  if (p === 'place-items') return ['align-items', 'justify-items'];
  if (p === 'place-self') return ['align-self', 'justify-self'];
  if (p === 'grid-column') return ['grid-column-start', 'grid-column-end'];
  if (p === 'grid-row') return ['grid-row-start', 'grid-row-end'];
  if (p === 'grid-area') return ['grid-row-start', 'grid-column-start', 'grid-row-end', 'grid-column-end'];
  if (p === 'grid-template') return ['grid-template-rows', 'grid-template-columns'];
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
 *   - `{ unit: 'px'|'%'|'em'|'rem'|'vw'|'vh', value: number }` for a plain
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

const GRADIENT_FUNCTION_START_RE = /^(?:-(?:webkit|moz|ms)-)?(?:repeating-)?(?:linear|radial)-gradient\(/i;

function expandBackground(value) {
  const layerTexts = splitTopLevel(value, ',');
  if (layerTexts.length === 0) return null;
  let color = null;
  const images = [];
  let sawNone = false;
  for (const layerText of layerTexts) {
    const tokens = splitValueTokens(layerText.trim());
    if (tokens.length === 0) return null;
    for (const tok of tokens) {
      const low = tok.toLowerCase();
      if (low === 'none') {
        sawNone = true;
        continue;
      }
      if (/^url\(/i.test(tok) || GRADIENT_FUNCTION_START_RE.test(tok)) {
        images.push(tok);
        continue;
      }
      if (low === 'currentcolor' || parseColor(tok) !== null) {
        if (color === null) color = tok;
        continue;
      }
      // repeat / position / size / attachment / box keywords are ignored
    }
  }
  if (color === null && images.length === 0 && !sawNone) return null;
  return {
    'background-color': color !== null ? color : 'transparent',
    'background-image': images.length > 0 ? images.join(', ') : 'none',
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
 * gap (1-2), background (comma-separated image layers + color), text-stroke
 * (width + color), overflow (1-2).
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
 * Parse a `linear-gradient()` / `radial-gradient()` string (optionally prefixed
 * with `-webkit-` / `-moz-` / `-ms-`, and optionally `repeating-`).
 * Returns `{ type, angle?, descriptor?, stops: [{ color, position, length? }] }`
 * where `position` is a 0..1 fraction or null when omitted. Non-percentage length
 * positions (`0 1px`, `transparent 1px 3px`, ...) keep `position: null` and carry
 * `length: { value, unit }` so pixel-period repeating gradients stay representable.
 * Repeating functions add `repeating: true` (omitted for non-repeating input so
 * existing shapes stay unchanged).
 *
 * @param {string} text
 * @param {{currentColor?:{r:number,g:number,b:number,a:number}}} [opts]
 * @returns {object|null}
 */
export function parseGradient(text, opts = {}) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  const m = /^(?:-(?:webkit|moz|ms)-)?(repeating-)?(linear|radial)-gradient\((.*)\)$/is.exec(s);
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
        positions.push({ position: Number(tok.slice(0, -1)) / 100 });
        continue;
      }
      if (tok === '0') {
        positions.push({ position: 0 });
        continue;
      }
      const len = parseLength(tok);
      if (len && (len.unit === 'px' || len.unit === 'em' || len.unit === 'rem' || len.unit === 'vw' || len.unit === 'vh')) {
        positions.push({ position: null, length: { value: len.value, unit: len.unit } });
        continue;
      }
      return null;
    }
    if (!color) return null;
    if (positions.length === 0) stops.push({ color, position: null });
    else {
      for (const pos of positions) {
        const stop = { color: { ...color }, position: pos.position };
        if (pos.length) stop.length = { value: pos.length.value, unit: pos.length.unit };
        stops.push(stop);
      }
    }
  }
  if (stops.length < 2) return null;
  if (type === 'linear') {
    return repeating ? { type, repeating: true, angle, stops } : { type, angle, stops };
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
  if (!Array.isArray(tokens) || tokens.length < 1 || tokens.length > 2) return null;
  const items = [];
  for (const tok of tokens) {
    const low = tok.trim().toLowerCase();
    if (low === 'left' || low === 'right' || low === 'top' || low === 'bottom' || low === 'center') {
      items.push({ type: 'keyword', value: low });
      continue;
    }
    const len = parseClipLengthToken(tok, false);
    if (!len) return null;
    items.push(len);
  }
  const center = () => ({ type: 'keyword', value: 'center' });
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
 * Returns null for `none`, unsupported shapes (`url()`, `path()`, boxes),
 * fewer than three polygon points, negative radii, or malformed input.
 *
 * @param {string} text
 * @returns {object|null}
 */
export function parseClipPath(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!s) return null;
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
 * 0 for blur/hue-rotate). Length units other than px require `opts.lengthCtx`
 * (same shape as `resolveLength`). Non-px `drop-shadow`/`blur` lengths are
 * resolved to px through `resolveLength`. Negative values, percentages for
 * lengths, malformed functions and unknown functions yield null.
 *
 * @param {string} text
 * @param {{currentColor?:{r:number,g:number,b:number,a:number}, lengthCtx?:object}} [opts]
 * @returns {Array<object>|null}
 */
export function parseFilterList(text, opts = {}) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === 'none') return [];
  const tokens = splitFilterFunctionTokens(trimmed);
  if (!tokens || tokens.length === 0) return null;
  const options = opts && typeof opts === 'object' ? opts : {};
  const lengthCtx = options.lengthCtx || null;
  const fallbackColor = options.currentColor || { r: 0, g: 0, b: 0, a: 1 };
  const resolveFilterLength = (len, allowNegative) => {
    let px;
    if (len.unit === 'px') px = len.value;
    else {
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
          color = { r: fallbackColor.r, g: fallbackColor.g, b: fallbackColor.b, a: fallbackColor.a };
          continue;
        }
        const c = parseColor(tok, fallbackColor);
        if (c) {
          if (color !== null) return null;
          color = c;
          continue;
        }
        const len = parseLength(tok);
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
        color: color || { r: fallbackColor.r, g: fallbackColor.g, b: fallbackColor.b, a: fallbackColor.a },
      });
      continue;
    }
    if (name === 'blur') {
      const args = inner ? splitValueTokens(inner) : [];
      if (args.length > 1) return null;
      let radius = 0;
      if (args.length === 1) {
        const len = parseLength(args[0]);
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
