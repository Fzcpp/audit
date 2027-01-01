/**
 * Table style property parsers (M869): `table-layout`, `border-collapse`,
 * `border-spacing`, `caption-side` and `empty-cells`.
 *
 * These five longhands have no StyleRecord slot (the stride is frozen at 80
 * words), so the resolver computes them into a node-keyed side record exposed
 * as `StyleResolver#getTableStyle` — mirroring the grid / box-extras side
 * tables. This module owns the value grammar only; the cascade (specificity,
 * order, inline priority, `!important`, `var()` resolution and the wide
 * keywords `inherit` / `initial` / `unset`) lives in `resolver.mjs` and runs
 * before these parsers see a declaration, so invalid declarations never reach
 * the side record (a valid lower-priority declaration still wins).
 *
 * Grammar (CSS Tables 3), aligned with the air-vnode inline longhand grammar
 * (`inline-core-adapter.mjs`, Rust `inline_grammar.rs`) and the
 * `air-contracts/side-records.mjs` mirror (M856/M858):
 *   - `table-layout`: `auto` | `fixed` (initial `auto`)
 *   - `border-collapse`: `collapse` | `separate` (initial `separate`)
 *   - `border-spacing`: one or two non-negative lengths, horizontal then
 *     vertical; a single length feeds both axes. Percentages and `auto` are
 *     not lengths here and are rejected (initial `0px`)
 *   - `caption-side`: `top` | `bottom` | `left` | `right` | `block-start` |
 *     `block-end` | `inline` | `inline-start` | `inline-end` (initial `top`)
 *   - `empty-cells`: `show` | `hide` (initial `show`)
 *
 * Keyword values are ASCII case-insensitive (only A–Z fold; non-ASCII
 * lookalikes such as U+212A KELVIN SIGN never match) and normalize to
 * lowercase; only CSS whitespace (TAB/LF/FF/CR/SPACE) is trimmed.
 * `border-spacing` lengths keep the author token verbatim (unit case and all)
 * so downstream layout can resolve `em`/`rem`/`calc()` against its own
 * context, exactly like `parseObjectPosition`; a negative calc() that is
 * provably negative is rejected as invalid. Literal tokens use the M858
 * length grammar (`px`/`em`/`rem`/`vw`/`vh` or bare `0`, no `ch`/exponents)
 * and math tokens use `px`/`em`/`rem`/`vw`/`vh` terms only (no `%`/`env()`),
 * matching `air-contracts/side-records.mjs`.
 *
 * `border-collapse` and `border-spacing` are inherited properties;
 * `table-layout`, `caption-side` and `empty-cells` are not. Inheritance
 * itself is applied by the resolver's generic inherited-property pass — this
 * module only parses values and builds the record from the effective map.
 *
 * Pure JS (browser / Node compatible): no host builtin module imports, no
 * host global access.
 */

import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  resolveValueCoreAdapter,
} from './value-core-adapter.mjs';
import { splitValueTokens } from './value-tokenize.mjs';

function requireValueCoreAdapter(operation) {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null || adapter === undefined) {
    throw new ValueCoreAdapterError(
      `${operation} requires a bound value core adapter (no JS fallback)`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'adapter-unbound' },
    );
  }
  return adapter;
}

/** Cascade property names, kebab-case as normalized by the resolver. */
export const TABLE_STYLE_PROPS = Object.freeze([
  'table-layout',
  'border-collapse',
  'border-spacing',
  'caption-side',
  'empty-cells',
]);

/** Side-record field for each cascade property. */
export const TABLE_STYLE_FIELDS_BY_PROP = Object.freeze({
  'table-layout': 'tableLayout',
  'border-collapse': 'borderCollapse',
  'border-spacing': 'borderSpacing',
  'caption-side': 'captionSide',
  'empty-cells': 'emptyCells',
});

/** Initial keyword per property (all five are non-inherited at the source). */
export const TABLE_STYLE_INITIAL = Object.freeze({
  tableLayout: 'auto',
  borderCollapse: 'separate',
  borderSpacing: '0px',
  captionSide: 'top',
  emptyCells: 'show',
});

export const TABLE_LAYOUT_KEYWORDS = Object.freeze(['auto', 'fixed']);
export const BORDER_COLLAPSE_KEYWORDS = Object.freeze(['collapse', 'separate']);
export const CAPTION_SIDE_KEYWORDS = Object.freeze([
  'top', 'bottom', 'left', 'right',
  'block-start', 'block-end',
  'inline', 'inline-start', 'inline-end',
]);
export const EMPTY_CELLS_KEYWORDS = Object.freeze(['show', 'hide']);

const TABLE_LAYOUT_SET = new Set(TABLE_LAYOUT_KEYWORDS);
const BORDER_COLLAPSE_SET = new Set(BORDER_COLLAPSE_KEYWORDS);
const CAPTION_SIDE_SET = new Set(CAPTION_SIDE_KEYWORDS);
const EMPTY_CELLS_SET = new Set(EMPTY_CELLS_KEYWORDS);

/**
 * Parse a `table-layout` value.
 * @param {*} text
 * @returns {string|null} `auto` | `fixed`, or null for anything else.
 */
export function parseTableLayout(text) {
  return parseTableKeyword(text, TABLE_LAYOUT_SET);
}

/**
 * Parse a `border-collapse` value.
 * @param {*} text
 * @returns {string|null} `collapse` | `separate`, or null for anything else.
 */
export function parseBorderCollapse(text) {
  return parseTableKeyword(text, BORDER_COLLAPSE_SET);
}

/**
 * Parse a `caption-side` value.
 * @param {*} text
 * @returns {string|null} one of `CAPTION_SIDE_KEYWORDS`, or null.
 */
export function parseCaptionSide(text) {
  return parseTableKeyword(text, CAPTION_SIDE_SET);
}

/**
 * Parse an `empty-cells` value.
 * @param {*} text
 * @returns {string|null} `show` | `hide`, or null for anything else.
 */
export function parseEmptyCells(text) {
  return parseTableKeyword(text, EMPTY_CELLS_SET);
}

/**
 * CSS keyword matching is ASCII case-insensitive and CSS whitespace is only
 * TAB / LF / FF / CR / SPACE, so `'BLOC\u212A-START'` (KELVIN SIGN, which
 * JavaScript folds to `k`) and NBSP/VT-padded values must not match. Fold
 * only A–Z and trim only CSS whitespace.
 */
function trimCssWhitespace(text) {
  return text.replace(/^[ \t\n\f\r]+/, '').replace(/[ \t\n\f\r]+$/, '');
}

function asciiLowerCase(text) {
  let out = '';
  let last = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      out += text.slice(last, i) + String.fromCharCode(code + 32);
      last = i + 1;
    }
  }
  return last === 0 ? text : out + text.slice(last);
}

const KEYWORD_NORMALIZE_MEMO = new Map();
const KEYWORD_NORMALIZE_MEMO_LIMIT = 256;

function normalizeKeyword(text) {
  const cached = KEYWORD_NORMALIZE_MEMO.get(text);
  if (cached !== undefined) return cached;
  const low = asciiLowerCase(trimCssWhitespace(text));
  if (KEYWORD_NORMALIZE_MEMO.size >= KEYWORD_NORMALIZE_MEMO_LIMIT) KEYWORD_NORMALIZE_MEMO.clear();
  KEYWORD_NORMALIZE_MEMO.set(text, low);
  return low;
}

function parseTableKeyword(text, keywords) {
  if (typeof text !== 'string') return null;
  const low = normalizeKeyword(text);
  return keywords.has(low) ? low : null;
}

/**
 * Parse a `border-spacing` value into one or two length tokens (horizontal,
 * then vertical; a single token feeds both axes at the call site). Each token
 * must be a non-negative length: unitless zero, `px`/`em`/`rem`/`vw`/`vh`, or
 * a `calc()`/`clamp()`/`min()`/`max()` length expression that is not provably
 * negative. Percentages, `auto`/`none`, negative lengths and bare non-zero
 * numbers are rejected. Tokens are returned verbatim (trimmed) in source
 * order: index 0 is horizontal (X) and index 1 is vertical (Y).
 *
 * @param {*} text
 * @param {{parentFontSize?:number, rootFontSize?:number, viewport?:{width:number,height:number}, percentBase?:number}} [lengthCtx]
 *   resolve context for `calc()` tokens; without one, only provably
 *   negative expressions are rejected
 * @returns {string[]|null} 1–2 author tokens, or null for anything else.
 */
export function parseBorderSpacing(text, lengthCtx) {
  if (typeof text !== 'string') return null;
  const tokens = splitValueTokens(text.trim());
  if (tokens.length < 1 || tokens.length > 2) return null;
  const ctx = lengthCtx && typeof lengthCtx === 'object' ? lengthCtx : null;
  for (const token of tokens) {
    if (!isBorderSpacingToken(token, ctx)) return null;
  }
  return tokens;
}

const SPACING_LITERAL_LENGTH_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|em|rem|vw|vh)?$/i;
const MATH_NUMBER_UNIT_RE = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?([a-zA-Z%]*)/g;
const SPACING_MATH_UNITS = new Set(['px', 'em', 'rem', 'vw', 'vh']);
const SPACING_MATH_TOKEN_RE = /^(?:calc|min|max|clamp)\(/i;
const MAX_SPACING_CALC_LENGTH = 4096;
const MAX_SPACING_CALC_DEPTH = 64;

function isBorderSpacingToken(token, lengthCtx) {
  const len = requireValueCoreAdapter('parseLength').parseLength(token);
  if (!len) return false;
  if (len.unit !== 'calc') {
    if (!SPACING_LITERAL_LENGTH_RE.test(token)) return false;
    return Number.isFinite(len.value) && len.value >= 0;
  }
  return isBorderSpacingMathToken(token, len.expression, lengthCtx);
}

function isSingleMathFunctionToken(token) {
  if (!SPACING_MATH_TOKEN_RE.test(token)) return false;
  const open = token.indexOf('(');
  let depth = 0;
  for (let i = open; i < token.length; i++) {
    const ch = token[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) return false;
      if (depth === 0) return i === token.length - 1;
    }
  }
  return false;
}

function isBorderSpacingMathToken(token, expression, lengthCtx) {
  if (token.length > MAX_SPACING_CALC_LENGTH || token.includes('%')) return false;
  if (/(?:^|[^A-Za-z0-9_-])env\s*\(/i.test(token)) return false;
  if (!isSingleMathFunctionToken(token)) return false;
  const re = new RegExp(MATH_NUMBER_UNIT_RE.source, MATH_NUMBER_UNIT_RE.flags);
  let match = re.exec(token);
  while (match !== null) {
    const unit = match[1].toLowerCase();
    if (unit !== '' && !SPACING_MATH_UNITS.has(unit)) return false;
    match = re.exec(token);
  }
  return isNonNegativeCalc(expression, lengthCtx);
}

// A math token is invalid without a resolve context only when it is provably
// negative in every non-negative font/viewport basis (or syntactically invalid
// as a length expression). With a length context it is evaluated directly.
function isNonNegativeCalc(expression, lengthCtx) {
  const adapter = requireValueCoreAdapter('evaluateCalc');
  if (lengthCtx) {
    const res = adapter.evaluateCalc(expression, lengthCtx);
    return !!(res && res.unit === 'px' && Number.isFinite(res.value) && res.value >= 0);
  }
  const zeroRes = adapter.evaluateCalc(expression, {
    parentFontSize: 0,
    rootFontSize: 0,
    viewport: { width: 0, height: 0 },
    percentBase: 0,
  });
  if (!zeroRes || zeroRes.unit !== 'px' || !Number.isFinite(zeroRes.value)) return false;
  const interval = mathInterval(expression);
  return interval !== null && !(interval.hi < 0);
}

function mathInterval(source) {
  if (typeof source !== 'string') return null;
  const text = source.trim();
  if (!text || text.length > MAX_SPACING_CALC_LENGTH) return null;
  const n = text.length;
  let pos = 0;

  const tidy = (lo, hi) => (Number.isNaN(lo) || Number.isNaN(hi) ? { lo: -Infinity, hi: Infinity } : { lo, hi });
  const baseInterval = (c) => (c === 0 ? { lo: 0, hi: 0 } : c > 0 ? { lo: 0, hi: Infinity } : { lo: -Infinity, hi: 0 });
  const isZeroInterval = (a) => a.lo === 0 && a.hi === 0;
  const scaleInterval = (a, f) => (
    f === 0 || isZeroInterval(a)
      ? { lo: 0, hi: 0 }
      : f > 0 ? tidy(a.lo * f, a.hi * f) : tidy(a.hi * f, a.lo * f)
  );
  const mulInterval = (a, b) => {
    if (isZeroInterval(a) || isZeroInterval(b)) return { lo: 0, hi: 0 };
    const products = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of products) {
      if (Number.isNaN(p)) return { lo: -Infinity, hi: Infinity };
      if (p < lo) lo = p;
      if (p > hi) hi = p;
    }
    return { lo, hi };
  };
  const divInterval = (a, b) => {
    if (b.lo === 0 && b.hi === 0) return null;
    if (isZeroInterval(a)) return { lo: 0, hi: 0 };
    if (b.lo === b.hi) return scaleInterval(a, 1 / b.hi);
    return { lo: -Infinity, hi: Infinity };
  };
  const minInterval = (a, b) => ({ lo: Math.min(a.lo, b.lo), hi: Math.min(a.hi, b.hi) });
  const maxInterval = (a, b) => ({ lo: Math.max(a.lo, b.lo), hi: Math.max(a.hi, b.hi) });

  const skipWs = () => {
    while (pos < n && /\s/.test(text[pos])) pos++;
  };
  const isDigit = (ch) => ch >= '0' && ch <= '9';
  const isAlpha = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');

  function parseNumber() {
    const start = pos;
    let sawDigit = false;
    while (pos < n && isDigit(text[pos])) { pos++; sawDigit = true; }
    if (text[pos] === '.') {
      pos++;
      while (pos < n && isDigit(text[pos])) { pos++; sawDigit = true; }
    }
    if (!sawDigit) { pos = start; return null; }
    if (text[pos] === 'e' || text[pos] === 'E') {
      const expStart = pos;
      pos++;
      if (text[pos] === '+' || text[pos] === '-') pos++;
      if (pos < n && isDigit(text[pos])) {
        while (pos < n && isDigit(text[pos])) pos++;
      } else {
        pos = expStart;
      }
    }
    const value = Number(text.slice(start, pos));
    return Number.isFinite(value) ? value : null;
  }

  function parseNumberWithUnit(sign) {
    if (pos >= n) return null;
    const num = parseNumber();
    if (num === null) return null;
    const signed = sign * num;
    let unit = '';
    if (text[pos] === '%') {
      unit = '%';
      pos++;
    } else {
      const uStart = pos;
      while (pos < n && isAlpha(text[pos])) pos++;
      unit = text.slice(uStart, pos).toLowerCase();
    }
    if (unit === '') return { kind: 'num', exact: signed, lo: signed, hi: signed };
    if (unit === 'px') return { kind: 'len', exact: signed, lo: signed, hi: signed };
    if (unit === 'em' || unit === 'rem' || unit === 'vw' || unit === 'vh') {
      return { kind: 'len', exact: 0, ...baseInterval(signed) };
    }
    return null;
  }

  function parseFunction(depth) {
    const nameStart = pos;
    while (pos < n && (isAlpha(text[pos]) || isDigit(text[pos]) || text[pos] === '_' || text[pos] === '-')) pos++;
    const name = text.slice(nameStart, pos).toLowerCase();
    if (!name || text[pos] !== '(') return null;
    if (name !== 'calc' && name !== 'clamp' && name !== 'min' && name !== 'max') return null;
    pos++;
    skipWs();
    if (pos >= n || text[pos] === ')') return null;
    const args = [];
    for (;;) {
      const arg = parseSum(depth + 1);
      if (!arg) return null;
      args.push(arg);
      skipWs();
      if (text[pos] === ',') { pos++; skipWs(); continue; }
      if (text[pos] === ')') { pos++; break; }
      return null;
    }
    if (name === 'calc') return args.length === 1 ? args[0] : null;
    const kind = args[0].kind;
    for (let i = 1; i < args.length; i++) {
      if (args[i].kind !== kind) return null;
    }
    if (name === 'clamp') {
      if (args.length !== 3) return null;
      const exact = Math.max(args[0].exact, Math.min(args[1].exact, args[2].exact));
      if (!Number.isFinite(exact)) return null;
      return { kind, exact, ...maxInterval(args[0], minInterval(args[1], args[2])) };
    }
    let exact = args[0].exact;
    let iv = args[0];
    for (let i = 1; i < args.length; i++) {
      exact = name === 'min' ? Math.min(exact, args[i].exact) : Math.max(exact, args[i].exact);
      iv = name === 'min' ? minInterval(iv, args[i]) : maxInterval(iv, args[i]);
    }
    if (!Number.isFinite(exact)) return null;
    return { kind, exact, lo: iv.lo, hi: iv.hi };
  }

  function parseValue(depth) {
    if (depth > MAX_SPACING_CALC_DEPTH) return null;
    skipWs();
    if (pos >= n) return null;
    const ch = text[pos];
    if (ch === '(') {
      pos++;
      const inner = parseSum(depth + 1);
      if (!inner) return null;
      skipWs();
      if (text[pos] !== ')') return null;
      pos++;
      return inner;
    }
    if (ch === '+' || ch === '-') { pos++; return parseNumberWithUnit(ch === '-' ? -1 : 1); }
    if (isDigit(ch) || ch === '.') return parseNumberWithUnit(1);
    if (isAlpha(ch) || ch === '_') return parseFunction(depth);
    return null;
  }

  function parseProduct(depth) {
    let left = parseValue(depth);
    if (!left) return null;
    for (;;) {
      skipWs();
      const ch = text[pos];
      if (ch !== '*' && ch !== '/') break;
      pos++;
      const right = parseValue(depth);
      if (!right) return null;
      if (ch === '*') {
        if (left.kind === 'len' && right.kind === 'len') return null;
        const kind = left.kind === 'len' || right.kind === 'len' ? 'len' : 'num';
        const exact = left.exact * right.exact;
        if (!Number.isFinite(exact)) return null;
        left = { kind, exact, ...mulInterval(left, right) };
      } else {
        if (right.kind !== 'num' || right.exact === 0) return null;
        const exact = left.exact / right.exact;
        if (!Number.isFinite(exact)) return null;
        left = { kind: left.kind, exact, ...divInterval(left, right) };
      }
    }
    return left;
  }

  function parseSum(depth) {
    let left = parseProduct(depth);
    if (!left) return null;
    for (;;) {
      skipWs();
      const ch = text[pos];
      if (ch !== '+' && ch !== '-') break;
      pos++;
      const right = parseProduct(depth);
      if (!right || left.kind !== right.kind) return null;
      const exact = ch === '+' ? left.exact + right.exact : left.exact - right.exact;
      if (!Number.isFinite(exact)) return null;
      const iv = ch === '+' ? tidy(left.lo + right.lo, left.hi + right.hi) : tidy(left.lo - right.hi, left.hi - right.lo);
      left = { kind: left.kind, exact, lo: iv.lo, hi: iv.hi };
    }
    return left;
  }

  const result = parseSum(0);
  skipWs();
  if (!result || pos !== n || result.kind !== 'len' || !Number.isFinite(result.exact)) return null;
  return result;
}

const TABLE_FIELD_PARSERS = Object.freeze({
  tableLayout: parseTableLayout,
  borderCollapse: parseBorderCollapse,
  captionSide: parseCaptionSide,
  emptyCells: parseEmptyCells,
});

/**
 * Build the table style side record from the resolver's effective longhand
 * map. Returns null when none of the five properties is declared (explicit
 * `initial`/`inherit` resets count as declarations); otherwise every field
 * is present, with undeclared fields at their initial value and invalid
 * effective values (only reachable through an explicit `inherit` copy that
 * failed to re-parse) falling back to the initial value as well.
 *
 * @param {Map<string, string>} effective post-cascade effective values
 * @param {Set<string>} declared longhands with an accepted declaration
 * @param {{parentFontSize?:number, rootFontSize?:number, viewport?:{width:number,height:number}, percentBase?:number}} [lengthCtx]
 * @returns {{tableLayout:string, borderCollapse:string, borderSpacing:string, captionSide:string, emptyCells:string}|null}
 */
export function buildTableStyle(effective, declared, lengthCtx) {
  let relevant = false;
  for (const prop of TABLE_STYLE_PROPS) {
    if (declared.has(prop) || effective.has(prop)) {
      relevant = true;
      break;
    }
  }
  if (!relevant) return null;
  const readKeyword = (prop, field) => {
    const raw = effective.get(prop);
    if (raw === undefined) return TABLE_STYLE_INITIAL[field];
    const parsed = TABLE_FIELD_PARSERS[field](raw);
    return parsed === null ? TABLE_STYLE_INITIAL[field] : parsed;
  };
  const spacingRaw = effective.get('border-spacing');
  let borderSpacing = TABLE_STYLE_INITIAL.borderSpacing;
  if (spacingRaw !== undefined) {
    const parsed = parseBorderSpacing(spacingRaw, lengthCtx);
    if (parsed !== null) borderSpacing = parsed.join(' ');
  }
  return {
    tableLayout: readKeyword('table-layout', 'tableLayout'),
    borderCollapse: readKeyword('border-collapse', 'borderCollapse'),
    borderSpacing,
    captionSide: readKeyword('caption-side', 'captionSide'),
    emptyCells: readKeyword('empty-cells', 'emptyCells'),
  };
}

/**
 * Validate one table style longhand value (used by the resolver's
 * side-table cascade filter so an invalid declaration is ignored before it
 * can win). CSS-wide keywords count as valid — the caller handles them.
 *
 * @param {string} prop kebab-case longhand name
 * @param {*} text
 * @param {{parentFontSize?:number, rootFontSize?:number, viewport?:{width:number,height:number}, percentBase?:number}} [lengthCtx]
 * @returns {boolean}
 */
export function isValidTableStyleValue(prop, text, lengthCtx) {
  switch (prop) {
    case 'table-layout': return parseTableLayout(text) !== null;
    case 'border-collapse': return parseBorderCollapse(text) !== null;
    case 'border-spacing': return parseBorderSpacing(text, lengthCtx) !== null;
    case 'caption-side': return parseCaptionSide(text) !== null;
    case 'empty-cells': return parseEmptyCells(text) !== null;
    default: return false;
  }
}
