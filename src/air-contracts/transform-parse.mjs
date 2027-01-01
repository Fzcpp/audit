/**
 * Canonical CSS transform parser and 2D affine matrix helpers.
 *
 * Pure JS leaf module in air-contracts: relative imports stay inside air-contracts,
 * zero node: imports, zero host globals; usable from air-input, air-vnode and Node tests.
 * Both air-input/transform.mjs and the production hit-test path (Rust `air_hit_*`
 * via hit-core-adapter.mjs) delegate to this single grammar and matrix
 * implementation so their hit-test matrices stay identical.
 *
 * Matrix convention (matches the repo's style contract):
 * 6-tuple `[a, b, c, d, tx, ty]` === CSS `matrix(a, b, c, d, e, f)`:
 *   x' = a*x + c*y + tx,  y' = b*x + d*y + ty.
 * Transform function lists compose left-to-right as M = M1 * M2 * ... (the leftmost
 * function is outermost); `multiplyCssTransformMatrices(m1, m2)` applies m2 then m1.
 *
 * Grammar follows resolver.mjs `parseTransform` conventions:
 * - 2D functions: translate/X/Y, scale/X/Y, rotate, skew/X/Y, matrix (comma or space args).
 * - Exact 2D projections: translate3d/translateZ (x/y projection; z validated and ignored
 *   without perspective), scale3d/scaleZ, rotateZ, rotate3d about Z, rotateX/Y at full
 *   turns (0deg / 360deg multiples), matrix3d only when off-plane terms are zero
 *   (column-major embed of a 2D affine matrix).
 * - True 3D (perspective, non-full-turn rotateX/Y, rotate3d off Z, non-2D matrix3d) and
 *   unresolved var() tokens return null (no approximation).
 * - calc()/clamp()/min()/max() evaluate unitless numbers and px/%/em/rem/vw/vh lengths
 *   with a self-contained evaluator (numbers are accepted for scale/matrix factors and
 *   as degrees for angles, matching resolver calc conventions; angle units inside calc
 *   and var() are rejected).
 * - Percentage lengths in translate functions are tracked as pctW/pctH coefficient
 *   vectors (percent units, like resolver `{ matrix, pctW, pctH }`) and folded against
 *   the box width/height by `computeCssTransformMatrix` or the wrappers.
 */

import { AUX_NONE } from './style-contract.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS, STYLE_V2_SIDE_REF,
} from './style-record-v2.mjs';

export const CSS_TRANSFORM_IDENTITY = Object.freeze([1, 0, 0, 1, 0, 0]);
export const CSS_TRANSFORM_DETERMINANT_EPSILON = 1e-12;
export const CSS_TRANSFORM_ZERO_EPSILON = 1e-12;

const DEFAULT_FONT_SIZE = 16;

const NUMERIC_TOKEN_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const ANGLE_TOKEN_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(deg|rad|grad|turn)?$/i;
const LENGTH_TOKEN_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(px|em|rem|vw|vh|%)?$/i;

function cleanZero(value) {
  return value === 0 ? 0 : value;
}

function cleanEpsilon(value) {
  if (!Number.isFinite(value)) return value;
  return Math.abs(value) < CSS_TRANSFORM_ZERO_EPSILON ? 0 : cleanZero(value);
}

function cleanMatrixEpsilon(matrix) {
  return matrix.map(cleanEpsilon);
}

function finiteNumberValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function isArrayLike(value) {
  return Array.isArray(value)
    || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value));
}

function safeGet(obj, key) {
  try {
    return obj ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function matrixFromSix(a, b, c, d, tx, ty) {
  if (a === null || b === null || c === null || d === null || tx === null || ty === null) return null;
  return [cleanZero(a), cleanZero(b), cleanZero(c), cleanZero(d), cleanZero(tx), cleanZero(ty)];
}

function readPlainMatrixSix(raw) {
  try {
    if (isArrayLike(raw)) {
      if (raw.length !== 6) return null;
      const vals = [];
      for (let i = 0; i < 6; i += 1) {
        const n = finiteNumberValue(safeGet(raw, i));
        if (n === null) return null;
        vals.push(n);
      }
      return matrixFromSix(vals[0], vals[1], vals[2], vals[3], vals[4], vals[5]);
    }
    if (raw && typeof raw === 'object') {
      const pick = (keyA, keyB, index) => {
        const va = safeGet(raw, keyA);
        if (va !== undefined) return va;
        if (keyB !== undefined) {
          const vb = safeGet(raw, keyB);
          if (vb !== undefined) return vb;
        }
        return safeGet(raw, index);
      };
      const a = finiteNumberValue(pick('a', undefined, 0));
      const b = finiteNumberValue(pick('b', undefined, 1));
      const c = finiteNumberValue(pick('c', undefined, 2));
      const d = finiteNumberValue(pick('d', undefined, 3));
      const tx = finiteNumberValue(pick('tx', 'e', 4));
      const ty = finiteNumberValue(pick('ty', 'f', 5));
      return matrixFromSix(a, b, c, d, tx, ty);
    }
  } catch {
    return null;
  }
  return null;
}

function multiplyRaw(m1, m2) {
  return [
    cleanZero(m1[0] * m2[0] + m1[2] * m2[1]),
    cleanZero(m1[1] * m2[0] + m1[3] * m2[1]),
    cleanZero(m1[0] * m2[2] + m1[2] * m2[3]),
    cleanZero(m1[1] * m2[2] + m1[3] * m2[3]),
    cleanZero(m1[0] * m2[4] + m1[2] * m2[5] + m1[4]),
    cleanZero(m1[1] * m2[4] + m1[3] * m2[5] + m1[5]),
  ];
}

// ---- options / context ----

function resolveParseOptions(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const fontSizeRaw = opts.fontSize !== undefined ? opts.fontSize : opts.parentFontSize;
  const fontSizeValue = finiteNumberValue(fontSizeRaw);
  const rootRaw = opts.rootFontSize !== undefined ? opts.rootFontSize : fontSizeRaw;
  const rootFontSizeValue = finiteNumberValue(rootRaw);
  const viewportRaw = opts.viewport;
  const viewport = viewportRaw && typeof viewportRaw === 'object' ? viewportRaw : null;
  const viewportWidth = viewport ? finiteNumberValue(viewport.width) : null;
  const viewportHeight = viewport ? finiteNumberValue(viewport.height) : null;
  const widthRaw = opts.percentBaseWidth !== undefined
    ? opts.percentBaseWidth
    : (opts.boxWidth !== undefined ? opts.boxWidth : opts.width);
  const heightRaw = opts.percentBaseHeight !== undefined
    ? opts.percentBaseHeight
    : (opts.boxHeight !== undefined ? opts.boxHeight : opts.height);
  const percentBaseWidthValue = finiteNumberValue(widthRaw);
  const percentBaseHeightValue = finiteNumberValue(heightRaw);
  const fontSize = fontSizeValue !== null ? fontSizeValue : DEFAULT_FONT_SIZE;
  const rootFontSize = rootFontSizeValue !== null
    ? rootFontSizeValue
    : (fontSizeValue !== null ? fontSizeValue : DEFAULT_FONT_SIZE);
  return {
    fontSize,
    rootFontSize,
    viewportWidth,
    viewportHeight,
    percentBaseWidth: percentBaseWidthValue !== null ? percentBaseWidthValue : 0,
    percentBaseHeight: percentBaseHeightValue !== null ? percentBaseHeightValue : 0,
  };
}

// ---- self-contained calc() evaluator (numeric + px/%/em/rem/vw/vh lengths) ----

function isMathExpression(text) {
  if (typeof text !== 'string') return false;
  const lower = text.toLowerCase();
  return lower.startsWith('calc(')
    || lower.startsWith('clamp(')
    || lower.startsWith('min(')
    || lower.startsWith('max(');
}

function percentBaseToPx(value, base) {
  if (!Number.isFinite(value) || !Number.isFinite(base)) return null;
  const product = value * base;
  const scaled = Number.isFinite(product) && product !== 0 ? product / 100 : (value / 100) * base;
  return Number.isFinite(scaled) ? cleanZero(scaled) : null;
}

function evaluateCssMath(text, ctx, percentBase) {
  if (typeof text !== 'string') return null;
  const source = text.trim();
  if (!source) return null;
  let pos = 0;
  const n = source.length;

  const makeTerm = (kind, value) => (
    typeof value === 'number' && Number.isFinite(value)
      ? { kind, value: cleanZero(value) }
      : null
  );

  const skipWs = () => {
    while (pos < n && /\s/.test(source[pos])) pos += 1;
  };
  const isDigitChar = (ch) => ch >= '0' && ch <= '9';
  const isAlphaChar = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');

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
      case 'em': return makeTerm('len', signed * ctx.fontSize);
      case 'rem': return makeTerm('len', signed * ctx.rootFontSize);
      case 'vw': {
        if (ctx.viewportWidth === null) return null;
        return makeTerm('len', percentBaseToPx(signed, ctx.viewportWidth));
      }
      case 'vh': {
        if (ctx.viewportHeight === null) return null;
        return makeTerm('len', percentBaseToPx(signed, ctx.viewportHeight));
      }
      case '%': return makeTerm('len', percentBaseToPx(signed, percentBase));
      default: return null;
    }
  };

  let parseSum;

  const parseFunction = () => {
    const nameStart = pos;
    while (pos < n && (isAlphaChar(source[pos]) || isDigitChar(source[pos]) || source[pos] === '_' || source[pos] === '-')) {
      pos += 1;
    }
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
      return makeTerm(kind, Math.max(args[0].value, Math.min(args[1].value, args[2].value)));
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

  parseSum = () => {
    let left = parseProduct();
    if (!left) return null;
    while (true) {
      skipWs();
      const ch = source[pos];
      if (ch !== '+' && ch !== '-') break;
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
  return result;
}

function evaluateLengthMath(text, ctx, percentBase) {
  const res = evaluateCssMath(text, ctx, percentBase);
  return res && res.kind === 'len' ? res.value : null;
}

function mathHasPercentUnderBranchDecision(expression) {
  if (typeof expression !== 'string') return false;
  const stack = [];
  for (let i = 0; i < expression.length; i += 1) {
    const ch = expression[i];
    if (ch === '(') {
      let start = i - 1;
      while (start >= 0 && /[A-Za-z0-9_-]/.test(expression[start])) start -= 1;
      const name = expression.slice(start + 1, i).toLowerCase();
      const inside = stack.length > 0 && stack[stack.length - 1];
      stack.push(inside || name === 'min' || name === 'max' || name === 'clamp');
    } else if (ch === ')') {
      stack.pop();
    } else if (ch === '%' && stack.length > 0 && stack[stack.length - 1]) {
      return true;
    }
  }
  return false;
}

// ---- token / length / angle / number parsing ----

function parsePlainLengthParts(token, ctx) {
  if (typeof token !== 'string') return null;
  const s = token.trim();
  if (!s) return null;
  const m = LENGTH_TOKEN_RE.exec(s);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = m[2] ? m[2].toLowerCase() : 'px';
  if (unit === '%') return { abs: 0, pct: value };
  if (unit === 'px') return { abs: value, pct: 0 };
  if (unit === 'em') return { abs: value * ctx.fontSize, pct: 0 };
  if (unit === 'rem') return { abs: value * ctx.rootFontSize, pct: 0 };
  if (unit === 'vw') {
    if (ctx.viewportWidth === null) return null;
    const px = percentBaseToPx(value, ctx.viewportWidth);
    return px === null ? null : { abs: px, pct: 0 };
  }
  if (unit === 'vh') {
    if (ctx.viewportHeight === null) return null;
    const px = percentBaseToPx(value, ctx.viewportHeight);
    return px === null ? null : { abs: px, pct: 0 };
  }
  return null;
}

function parseTranslateLengthParts(raw, ctx) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (s === '0') return { abs: 0, pct: 0 };
  if (isMathExpression(s)) {
    if (mathHasPercentUnderBranchDecision(s)) return null;
    const v0 = evaluateLengthMath(s, ctx, 0);
    if (v0 === null) return null;
    const v100 = evaluateLengthMath(s, ctx, 100);
    if (v100 === null) return null;
    const pct = v100 - v0;
    if (!Number.isFinite(pct)) return null;
    const v37 = evaluateLengthMath(s, ctx, 37);
    if (v37 === null) return null;
    if (Math.abs(v37 - (v0 + (pct * 37) / 100)) > 1e-6 * (1 + Math.abs(v37))) return null;
    return { abs: v0, pct };
  }
  return parsePlainLengthParts(s, ctx);
}

function isValidCssLengthToken(raw, ctx) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s) return false;
  if (s === '0') return true;
  if (isMathExpression(s)) {
    if (mathHasPercentUnderBranchDecision(s)) return false;
    return evaluateLengthMath(s, ctx, 0) !== null;
  }
  const parts = parsePlainLengthParts(s, ctx);
  return parts !== null && Number.isFinite(parts.abs) && Number.isFinite(parts.pct);
}

function parseNumberToken(raw, ctx, allowPercent) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (isMathExpression(s)) {
    const res = evaluateCssMath(s, ctx, 0);
    if (!res || res.kind !== 'num' || !Number.isFinite(res.value)) return null;
    return cleanZero(res.value);
  }
  if (allowPercent && s.endsWith('%')) {
    const numPart = s.slice(0, -1).trim();
    if (!NUMERIC_TOKEN_RE.test(numPart)) return null;
    const n = Number(numPart);
    return Number.isFinite(n) ? n / 100 : null;
  }
  if (!NUMERIC_TOKEN_RE.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? cleanZero(n) : null;
}

function parseAngleDegrees(raw, ctx) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (isMathExpression(s)) {
    const res = evaluateCssMath(s, ctx, 0);
    if (!res || res.kind !== 'num' || !Number.isFinite(res.value)) return null;
    return cleanZero(res.value);
  }
  const m = ANGLE_TOKEN_RE.exec(s);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = m[2] ? m[2].toLowerCase() : 'deg';
  if (unit === 'deg') return value;
  if (unit === 'rad') return (value * 180) / Math.PI;
  if (unit === 'grad') return value * 0.9;
  if (unit === 'turn') return value * 360;
  return null;
}

function splitTransformArgs(argsRaw) {
  const tokens = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < argsRaw.length; i += 1) {
    const ch = argsRaw[i];
    if (ch === '(') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth < 0) return null;
      cur += ch;
      continue;
    }
    if (depth === 0 && (ch === ',' || /\s/.test(ch))) {
      if (cur !== '') {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (depth !== 0) return null;
  if (cur !== '') tokens.push(cur);
  return tokens;
}

function isFullTurnDegrees(deg) {
  return Math.abs(deg % 360) < 1e-9;
}

function rotateMatrix(deg) {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [cos, sin, -sin, cos, 0, 0];
}

// Returns `{ matrix, txPct, tyPct, hasTranslatePercent }` or null.
function buildFunctionMatrix(fn, args, ctx) {
  if (fn === 'translate' || fn === 'translatex' || fn === 'translatey') {
    if (fn === 'translate') {
      if (args.length < 1 || args.length > 2) return null;
    } else if (args.length !== 1) {
      return null;
    }
    let txRaw = '0';
    let tyRaw = '0';
    if (fn === 'translate') {
      txRaw = args[0];
      tyRaw = args.length > 1 ? args[1] : '0';
    } else if (fn === 'translatex') {
      txRaw = args[0];
    } else {
      tyRaw = args[0];
    }
    const txParts = parseTranslateLengthParts(txRaw, ctx);
    if (!txParts) return null;
    const tyParts = parseTranslateLengthParts(tyRaw, ctx);
    if (!tyParts) return null;
    return {
      matrix: [1, 0, 0, 1, cleanZero(txParts.abs), cleanZero(tyParts.abs)],
      txPct: txParts.pct,
      tyPct: tyParts.pct,
      hasTranslatePercent: txParts.pct !== 0 || tyParts.pct !== 0,
    };
  }
  if (fn === 'translatez') {
    if (args.length !== 1) return null;
    if (!isValidCssLengthToken(args[0], ctx)) return null;
    return { matrix: CSS_TRANSFORM_IDENTITY.slice(), txPct: 0, tyPct: 0, hasTranslatePercent: false };
  }
  if (fn === 'translate3d') {
    if (args.length !== 3) return null;
    if (!isValidCssLengthToken(args[2], ctx)) return null;
    const txParts = parseTranslateLengthParts(args[0], ctx);
    if (!txParts) return null;
    const tyParts = parseTranslateLengthParts(args[1], ctx);
    if (!tyParts) return null;
    return {
      matrix: [1, 0, 0, 1, cleanZero(txParts.abs), cleanZero(tyParts.abs)],
      txPct: txParts.pct,
      tyPct: tyParts.pct,
      hasTranslatePercent: txParts.pct !== 0 || tyParts.pct !== 0,
    };
  }
  if (fn === 'scale' || fn === 'scalex' || fn === 'scaley') {
    if (fn === 'scale') {
      if (args.length < 1 || args.length > 2) return null;
    } else if (args.length !== 1) {
      return null;
    }
    const sx = parseNumberToken(fn === 'scaley' ? '1' : args[0], ctx, true);
    const sy = parseNumberToken(fn === 'scalex' ? '1' : (args.length > 1 ? args[1] : args[0]), ctx, true);
    if (sx === null || sy === null) return null;
    return { matrix: [sx, 0, 0, sy, 0, 0], txPct: 0, tyPct: 0, hasTranslatePercent: false };
  }
  if (fn === 'scalez') {
    if (args.length !== 1) return null;
    if (parseNumberToken(args[0], ctx, true) === null) return null;
    return { matrix: CSS_TRANSFORM_IDENTITY.slice(), txPct: 0, tyPct: 0, hasTranslatePercent: false };
  }
  if (fn === 'scale3d') {
    if (args.length !== 3) return null;
    const sx = parseNumberToken(args[0], ctx, true);
    const sy = parseNumberToken(args[1], ctx, true);
    const sz = parseNumberToken(args[2], ctx, true);
    if (sx === null || sy === null || sz === null) return null;
    return { matrix: [sx, 0, 0, sy, 0, 0], txPct: 0, tyPct: 0, hasTranslatePercent: false };
  }
  if (fn === 'rotate' || fn === 'rotatez' || fn === 'rotatex' || fn === 'rotatey' || fn === 'rotate3d') {
    if (fn === 'rotate3d') {
      if (args.length !== 4) return null;
      const ax = parseNumberToken(args[0], ctx, false);
      const ay = parseNumberToken(args[1], ctx, false);
      const az = parseNumberToken(args[2], ctx, false);
      if (ax === null || ay === null || az === null) return null;
      const deg = parseAngleDegrees(args[3], ctx);
      if (deg === null) return null;
      if (ax === 0 && ay === 0 && az !== 0) {
        const signedDeg = deg * Math.sign(az);
        return { matrix: rotateMatrix(signedDeg), txPct: 0, tyPct: 0, hasTranslatePercent: false };
      }
      if (isFullTurnDegrees(deg)) {
        return { matrix: CSS_TRANSFORM_IDENTITY.slice(), txPct: 0, tyPct: 0, hasTranslatePercent: false };
      }
      return null;
    }
    if (args.length !== 1) return null;
    const deg = parseAngleDegrees(args[0], ctx);
    if (deg === null) return null;
    if (fn === 'rotatex' || fn === 'rotatey') {
      if (!isFullTurnDegrees(deg)) return null;
      return { matrix: CSS_TRANSFORM_IDENTITY.slice(), txPct: 0, tyPct: 0, hasTranslatePercent: false };
    }
    return { matrix: rotateMatrix(deg), txPct: 0, tyPct: 0, hasTranslatePercent: false };
  }
  if (fn === 'matrix3d') {
    if (args.length !== 16) return null;
    const nums = [];
    for (let i = 0; i < 16; i += 1) {
      const n = parseNumberToken(args[i], ctx, false);
      if (n === null) return null;
      nums.push(n);
    }
    if (nums[2] !== 0 || nums[3] !== 0 || nums[6] !== 0 || nums[7] !== 0
      || nums[8] !== 0 || nums[9] !== 0 || nums[10] !== 1 || nums[11] !== 0
      || nums[14] !== 0 || nums[15] !== 1) {
      return null;
    }
    return {
      matrix: [nums[0], nums[1], nums[4], nums[5], nums[12], nums[13]],
      txPct: 0,
      tyPct: 0,
      hasTranslatePercent: false,
    };
  }
  if (fn === 'skew' || fn === 'skewx' || fn === 'skewy') {
    if (fn === 'skew') {
      if (args.length < 1 || args.length > 2) return null;
    } else if (args.length !== 1) {
      return null;
    }
    let ax = 0;
    let ay = 0;
    if (fn === 'skew') {
      const axParsed = parseAngleDegrees(args[0], ctx);
      if (axParsed === null) return null;
      ax = axParsed;
      if (args.length > 1) {
        const ayParsed = parseAngleDegrees(args[1], ctx);
        if (ayParsed === null) return null;
        ay = ayParsed;
      }
    } else if (fn === 'skewx') {
      const axParsed = parseAngleDegrees(args[0], ctx);
      if (axParsed === null) return null;
      ax = axParsed;
    } else {
      const ayParsed = parseAngleDegrees(args[0], ctx);
      if (ayParsed === null) return null;
      ay = ayParsed;
    }
    return {
      matrix: [1, Math.tan((ay * Math.PI) / 180), Math.tan((ax * Math.PI) / 180), 1, 0, 0],
      txPct: 0,
      tyPct: 0,
      hasTranslatePercent: false,
    };
  }
  if (fn === 'matrix') {
    if (args.length !== 6) return null;
    const nums = [];
    for (let i = 0; i < 6; i += 1) {
      const n = parseNumberToken(args[i], ctx, false);
      if (n === null) return null;
      nums.push(n);
    }
    return { matrix: nums, txPct: 0, tyPct: 0, hasTranslatePercent: false };
  }
  return null;
}

const TRANSFORM_PARSE_CACHE_LIMIT = 256;
const transformParseCache = new Map();

function transformParseCacheKey(text, resolved, collectFunctions) {
  return `${collectFunctions ? 1 : 0}:${text.length}:${text}:${resolved.fontSize},${resolved.rootFontSize},${resolved.viewportWidth},${resolved.viewportHeight},${resolved.percentBaseWidth},${resolved.percentBaseHeight}`;
}

function freezeTransformRecord(rec) {
  if (rec.functions) {
    for (let i = 0; i < rec.functions.length; i += 1) {
      const fn = rec.functions[i];
      fn.args = Object.freeze(fn.args);
      fn.matrix = Object.freeze(fn.matrix);
      Object.freeze(fn);
    }
    rec.functions = Object.freeze(rec.functions);
  }
  rec.matrix = Object.freeze(rec.matrix);
  rec.pctW = Object.freeze(rec.pctW);
  rec.pctH = Object.freeze(rec.pctH);
  return Object.freeze(rec);
}

function parseTransformRecordMemo(text, resolvedOptions, collectFunctions) {
  if (typeof text !== 'string') return parseTransformRecord(text, resolvedOptions, collectFunctions);
  const key = transformParseCacheKey(text, resolvedOptions, collectFunctions);
  const cached = transformParseCache.get(key);
  if (cached !== undefined) return cached;
  const rec = parseTransformRecord(text, resolvedOptions, collectFunctions);
  if (!rec) return null;
  if (transformParseCache.size >= TRANSFORM_PARSE_CACHE_LIMIT) {
    transformParseCache.delete(transformParseCache.keys().next().value);
  }
  const frozen = freezeTransformRecord(rec);
  transformParseCache.set(key, frozen);
  return frozen;
}

function parseTransformRecord(text, resolvedOptions, collectFunctions) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (s === '' || s.toLowerCase() === 'none') return null;
  let combined = CSS_TRANSFORM_IDENTITY.slice();
  let pctW = [0, 0];
  let pctH = [0, 0];
  let hasPercent = false;
  let pos = 0;
  let consumed = 0;
  const functions = collectFunctions ? [] : null;
  while (pos < s.length) {
    while (pos < s.length && /[\s,]/.test(s[pos])) pos += 1;
    if (pos >= s.length) break;
    const head = /^([a-zA-Z][a-zA-Z0-9]*)\s*\(/.exec(s.slice(pos));
    if (!head) return null;
    const fn = head[1].toLowerCase();
    const open = pos + head[0].length;
    let depth = 1;
    let i = open;
    while (i < s.length && depth > 0) {
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') depth -= 1;
      i += 1;
    }
    if (depth !== 0) return null;
    const argsRaw = s.slice(open, i - 1);
    pos = i;
    consumed += 1;
    const args = splitTransformArgs(argsRaw);
    if (!args) return null;
    const parsed = buildFunctionMatrix(fn, args, resolvedOptions);
    if (!parsed) return null;
    const fnMatrix = cleanMatrixEpsilon(parsed.matrix);
    if (functions) {
      functions.push({ name: fn, args: args.slice(), matrix: fnMatrix.slice() });
    }
    if (parsed.hasTranslatePercent) {
      hasPercent = true;
      pctW[0] += combined[0] * parsed.txPct;
      pctW[1] += combined[1] * parsed.txPct;
      pctH[0] += combined[2] * parsed.tyPct;
      pctH[1] += combined[3] * parsed.tyPct;
    }
    combined = multiplyRaw(combined, fnMatrix);
  }
  if (consumed === 0) return null;
  const matrix = cleanMatrixEpsilon(combined);
  pctW = pctW.map(cleanEpsilon);
  pctH = pctH.map(cleanEpsilon);
  return { functions, matrix, pctW, pctH, hasPercent };
}

function foldPercentTranslation(matrix, pctW, pctH, boxWidth, boxHeight) {
  const w = Number.isFinite(Number(boxWidth)) ? Number(boxWidth) : 0;
  const h = Number.isFinite(Number(boxHeight)) ? Number(boxHeight) : 0;
  const out = matrix.slice();
  out[4] += (pctW[0] * w + pctH[0] * h) / 100;
  out[5] += (pctW[1] * w + pctH[1] * h) / 100;
  return out.map(cleanEpsilon);
}

function computeMatrixForResolvedOptions(text, resolvedOptions) {
  const rec = parseTransformRecordMemo(text, resolvedOptions, false);
  if (!rec) return null;
  if (!rec.hasPercent) return rec.matrix.slice();
  return foldPercentTranslation(
    rec.matrix,
    rec.pctW,
    rec.pctH,
    resolvedOptions.percentBaseWidth,
    resolvedOptions.percentBaseHeight,
  );
}

/**
 * Parse a CSS transform function list into its canonical structure.
 * Returns null for empty input, `none`, unresolved var(), true 3D values and malformed
 * syntax. `matrix` is the composed 2D matrix with percentage translate terms zeroed;
 * `pctW`/`pctH` are percent-unit translation-column coefficient vectors ({matrix,pctW,pctH}
 * shape); `functions` lists each parsed function's name, split args and cleaned matrix.
 *
 * @param {string} text
 * @param {{ viewport?: {width:number,height:number}, fontSize?: number, rootFontSize?: number, percentBaseWidth?: number, percentBaseHeight?: number }} [options]
 * @returns {{ functions: Array<{name:string,args:string[],matrix:number[]}>, matrix: number[], pctW: number[], pctH: number[], hasPercent: boolean }|null}
 */
export function parseCssTransformList(text, options = {}) {
  try {
    const resolved = resolveParseOptions(options);
    const rec = parseTransformRecordMemo(text, resolved, true);
    if (!rec) return null;
    return {
      functions: rec.functions.map((fn) => ({ name: fn.name, args: fn.args.slice(), matrix: fn.matrix.slice() })),
      matrix: rec.matrix.slice(),
      pctW: rec.pctW.slice(),
      pctH: rec.pctH.slice(),
      hasPercent: rec.hasPercent,
    };
  } catch {
    return null;
  }
}

/**
 * Parse a CSS transform string and compose its 2D matrix, resolving percentage
 * translate lengths against `options.percentBaseWidth` / `options.percentBaseHeight`
 * (aliases: boxWidth/boxHeight/width/height; missing dimensions resolve to 0 like
 * the air-input string contract). Returns a cleaned 6-tuple or null.
 *
 * @param {string} text
 * @param {{ viewport?: {width:number,height:number}, fontSize?: number, rootFontSize?: number, percentBaseWidth?: number, percentBaseHeight?: number, boxWidth?: number, boxHeight?: number, width?: number, height?: number }} [options]
 * @returns {number[]|null}
 */
export function computeCssTransformMatrix(text, options = {}) {
  try {
    const resolved = resolveParseOptions(options);
    return computeMatrixForResolvedOptions(text, resolved);
  } catch {
    return null;
  }
}

// ---- percentage record resolution ----

function readPercentPair(value) {
  try {
    if (!value || typeof value !== 'object') return null;
    const a = Number(value[0]);
    const b = Number(value[1]);
    return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
  } catch {
    return null;
  }
}

/**
 * Read the `pctW`/`pctH` (or legacy `pctX`/`pctY`) translation percentage coefficients
 * from a matrix record into `[wx, wy, hx, hy]`. Returns null when a hostile getter throws.
 *
 * @param {any} source
 * @returns {number[]|null}
 */
export function readCssTransformPercentCoeffs(source) {
  let wx = 0;
  let wy = 0;
  let hx = 0;
  let hy = 0;
  try {
    if (!source || typeof source !== 'object') return [0, 0, 0, 0];
    const pw = readPercentPair(source.pctW);
    const ph = readPercentPair(source.pctH);
    if (pw) {
      wx = pw[0];
      wy = pw[1];
    }
    if (ph) {
      hx = ph[0];
      hy = ph[1];
    }
    if (!pw && typeof source.pctX === 'number' && Number.isFinite(source.pctX)) wx = source.pctX;
    if (!ph && typeof source.pctY === 'number' && Number.isFinite(source.pctY)) hy = source.pctY;
    return [wx, wy, hx, hy];
  } catch {
    return null;
  }
}

/**
 * Add a record's percentage translation coefficients to a base 6-tuple matrix:
 * `tx += (pctW[0]*W + pctH[0]*H)/100`, `ty += (pctW[1]*W + pctH[1]*H)/100`.
 * Non-finite dimensions count as 0; a throwing coefficient getter leaves the base matrix.
 *
 * @param {any} baseMatrix
 * @param {any} coeffSource record carrying pctW/pctH or pctX/pctY
 * @param {number} boxWidth
 * @param {number} boxHeight
 * @returns {number[]|null}
 */
export function applyCssTransformPercent(baseMatrix, coeffSource, boxWidth, boxHeight) {
  try {
    const base = readPlainMatrixSix(baseMatrix);
    if (!base) return null;
    const coeffs = readCssTransformPercentCoeffs(coeffSource);
    if (!coeffs) return base;
    const w = Number.isFinite(Number(boxWidth)) ? Number(boxWidth) : 0;
    const h = Number.isFinite(Number(boxHeight)) ? Number(boxHeight) : 0;
    return matrixFromSix(
      base[0], base[1], base[2], base[3],
      base[4] + (coeffs[0] * w + coeffs[2] * h) / 100,
      base[5] + (coeffs[1] * w + coeffs[3] * h) / 100,
    );
  } catch {
    return null;
  }
}

/**
 * Resolve a `{ matrix, pctW, pctH }` record (or 6-tuple carrying percentage coefficients)
 * against a concrete box width/height into a plain cleaned 6-tuple matrix.
 *
 * @param {any} record
 * @param {number} boxWidth
 * @param {number} boxHeight
 * @returns {number[]|null}
 */
export function resolveCssTransformPercentMatrix(record, boxWidth, boxHeight) {
  try {
    if (!record || typeof record !== 'object') return null;
    let base;
    if (isArrayLike(record)) {
      if (record.length !== 6) return null;
      base = readPlainMatrixSix(record);
    } else {
      const matrixRaw = record.matrix;
      if (matrixRaw === undefined || matrixRaw === null) return null;
      if (typeof matrixRaw === 'string') {
        base = computeCssTransformMatrix(matrixRaw, {
          percentBaseWidth: boxWidth,
          percentBaseHeight: boxHeight,
        });
      } else {
        base = readPlainMatrixSix(matrixRaw);
      }
    }
    if (!base) return null;
    const applied = applyCssTransformPercent(base, record, boxWidth, boxHeight);
    return applied ? applied.map(cleanEpsilon) : null;
  } catch {
    return null;
  }
}

// ---- matrix normalization ----

// A typed style row that is not a 128-word StyleRecord v2 row (a retired
// 80-word v1 record, or a short typed view) carries no transform side-table
// ref: v1 slot reads are retired (S6-5d) and must never run against these
// rows. Only direct `.transform` / `.transformRef` fields remain readable.
function isRetiredStyleRecordShape(style) {
  try {
    if (typeof ArrayBuffer !== 'undefined') {
      if (style instanceof ArrayBuffer) return true;
      if (ArrayBuffer.isView(style)) {
        return typeof style.length === 'number' && style.length < STYLE_RECORD_V2_STRIDE_WORDS;
      }
    }
    return !!(style.f32 && style.u32 && typeof style.u32.length === 'number'
      && style.u32.length < STYLE_RECORD_V2_STRIDE_WORDS);
  } catch {
    return false;
  }
}

// StyleRecord v2 (128-word) rows: the transform side-table id is word 110
// (`STYLE_V2_SIDE_REF.transformTableId`, 1-based, 0 = none). Reading the v1
// `TRANSFORM_REF` slot (word 76) off a v2 row hits FONT_SIZE_VALUE and
// resolves a bogus side-table handle.
function styleWordLengthOf(style) {
  try {
    if (style instanceof ArrayBuffer) return Math.floor(style.byteLength / 4);
    if (ArrayBuffer.isView(style)) {
      return typeof style.length === 'number' ? style.length : Math.floor(style.byteLength / 4);
    }
    if (style && typeof style === 'object' && style.u32 && typeof style.u32.length === 'number') {
      return style.u32.length;
    }
  } catch {
    return 0;
  }
  return 0;
}

function isV2StyleRecordLike(style) {
  return !!style && typeof style === 'object'
    && styleWordLengthOf(style) >= STYLE_RECORD_V2_STRIDE_WORDS;
}

function v2WordsOf(style) {
  try {
    if (style instanceof ArrayBuffer) {
      if (style.byteLength < STYLE_RECORD_V2_STRIDE_WORDS * 4) return null;
      return new Uint32Array(style, 0, STYLE_RECORD_V2_STRIDE_WORDS);
    }
    if (ArrayBuffer.isView(style)) {
      if (style instanceof Uint32Array) {
        return style.length >= STYLE_RECORD_V2_STRIDE_WORDS
          ? style.subarray(0, STYLE_RECORD_V2_STRIDE_WORDS) : null;
      }
      if (style.byteLength >= STYLE_RECORD_V2_STRIDE_WORDS * 4) {
        return new Uint32Array(style.buffer, style.byteOffset, STYLE_RECORD_V2_STRIDE_WORDS);
      }
      return null;
    }
    if (style && typeof style === 'object' && style.u32 && typeof style.u32.length === 'number'
      && style.u32.length >= STYLE_RECORD_V2_STRIDE_WORDS) {
      return style.u32;
    }
  } catch {
    return null;
  }
  return null;
}

// v2 transform rows (typed side tables) are objects
// `{ matrix, translatePercentX, translatePercentY, translatePercentCrossX,
//   translatePercentCrossY, ... }`; convert them to the parser's matrix
// input shape (`{ matrix, pctW, pctH }` when percent coefficients are
// non-zero), mirroring hit1-pack resolveV2StyleTransform.
function v2TransformRowInput(row) {
  if (!row || typeof row !== 'object') return null;
  if (Array.isArray(row) || ArrayBuffer.isView(row)) return row;
  if (row.matrix === undefined || row.matrix === null) return row;
  const tx = Number(row.translatePercentX) || 0;
  const ty = Number(row.translatePercentY) || 0;
  const cx = Number(row.translatePercentCrossX) || 0;
  const cy = Number(row.translatePercentCrossY) || 0;
  if (tx === 0 && ty === 0 && cx === 0 && cy === 0) return row.matrix;
  return { matrix: row.matrix, pctW: [tx, cy], pctH: [cx, ty] };
}

function resolveV2TransformRef(sideTables, ref, options) {
  if (!sideTables || typeof sideTables !== 'object') return null;
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref <= 0 || ref === AUX_NONE) return null;
  let table;
  try {
    table = safeGet(sideTables, 'transforms');
    if (table === undefined || table === null) table = safeGet(sideTables, 'transform');
  } catch {
    table = undefined;
  }
  const row = lookupSideTable(table, ref - 1);
  if (row === undefined || row === null) return null;
  const input = v2TransformRowInput(row);
  if (!input) return null;
  return normalizeCssTransformMatrix(input, options);
}

function normalizeMatrixInner(raw, resolvedOptions, depth, seen) {
  if (raw === null || raw === undefined) return null;
  if (depth > 16 || seen.has(raw)) return null;
  if (typeof raw === 'string') {
    return computeMatrixForResolvedOptions(raw, resolvedOptions);
  }
  if (isArrayLike(raw)) {
    try {
      if (raw.length !== 6) return null;
      const vals = [];
      for (let i = 0; i < 6; i += 1) {
        const n = finiteNumberValue(safeGet(raw, i));
        if (n === null) return null;
        vals.push(n);
      }
      const out = matrixFromSix(vals[0], vals[1], vals[2], vals[3], vals[4], vals[5]);
      if (!out) return null;
      const coeffs = readCssTransformPercentCoeffs(raw);
      if (!coeffs || (coeffs[0] === 0 && coeffs[1] === 0 && coeffs[2] === 0 && coeffs[3] === 0)) return out;
      return applyCssTransformPercent(out, raw, resolvedOptions.percentBaseWidth, resolvedOptions.percentBaseHeight);
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object') {
    seen.add(raw);
    try {
      const matrixRaw = raw.matrix;
      if (matrixRaw !== undefined) {
        const base = normalizeMatrixInner(matrixRaw, resolvedOptions, depth + 1, seen);
        if (!base) return null;
        return applyCssTransformPercent(
          base,
          raw,
          resolvedOptions.percentBaseWidth,
          resolvedOptions.percentBaseHeight,
        );
      }
      const a = raw.a !== undefined ? raw.a : raw[0];
      const b = raw.b !== undefined ? raw.b : raw[1];
      const c = raw.c !== undefined ? raw.c : raw[2];
      const d = raw.d !== undefined ? raw.d : raw[3];
      const tx = raw.tx !== undefined ? raw.tx : (raw.e !== undefined ? raw.e : raw[4]);
      const ty = raw.ty !== undefined ? raw.ty : (raw.f !== undefined ? raw.f : raw[5]);
      return matrixFromSix(
        finiteNumberValue(a),
        finiteNumberValue(b),
        finiteNumberValue(c),
        finiteNumberValue(d),
        finiteNumberValue(tx),
        finiteNumberValue(ty),
      );
    } catch {
      return null;
    } finally {
      seen.delete(raw);
    }
  }
  return null;
}

/**
 * Normalize a 2D transform matrix input into a fresh 6-tuple `[a, b, c, d, tx, ty]`.
 * Accepts 6-length arrays/TypedArrays, `{ matrix, pctW, pctH }` percentage records
 * (legacy `pctX`/`pctY` included), `{ a,b,c,d,tx,ty }` / `{ a,b,c,d,e,f }` /
 * `{ matrix }` objects, numeric strings and CSS transform strings (see
 * `computeCssTransformMatrix`). Percentage translate terms resolve against
 * `percentBaseWidth`/`percentBaseHeight` (or boxWidth/boxHeight/width/height).
 * Invalid, cyclic, `none` or hostile inputs return null without throwing.
 *
 * @param {any} raw
 * @param {{ viewport?: {width:number,height:number}, fontSize?: number, rootFontSize?: number, percentBaseWidth?: number, percentBaseHeight?: number, boxWidth?: number, boxHeight?: number, width?: number, height?: number }} [options]
 * @returns {number[]|null}
 */
export function normalizeCssTransformMatrix(raw, options = {}) {
  try {
    const resolved = resolveParseOptions(options);
    return normalizeMatrixInner(raw, resolved, 0, new Set());
  } catch {
    return null;
  }
}

// ---- matrix math helpers ----

/**
 * Multiply two 2D affine matrices (`m1` applied after `m2`). Returns a cleaned
 * 6-tuple or null when an input is not a valid 6-number matrix.
 *
 * @param {any} m1
 * @param {any} m2
 * @returns {number[]|null}
 */
export function multiplyCssTransformMatrices(m1, m2) {
  try {
    const a = readPlainMatrixSix(m1);
    const b = readPlainMatrixSix(m2);
    if (!a || !b) return null;
    return multiplyRaw(a, b);
  } catch {
    return null;
  }
}

/**
 * Multiply two 2D affine matrices `[a, b, c, d, tx, ty]` (m1 applied after m2).
 * @param {number[]} m1
 * @param {number[]} m2
 * @returns {number[]}
 */
export function multiplyMatrices(m1, m2) {
  const a = m1[0] * m2[0] + m1[2] * m2[1];
  const b = m1[1] * m2[0] + m1[3] * m2[1];
  const c = m1[0] * m2[2] + m1[2] * m2[3];
  const d = m1[1] * m2[2] + m1[3] * m2[3];
  const tx = m1[0] * m2[4] + m1[2] * m2[5] + m1[4];
  const ty = m1[1] * m2[4] + m1[3] * m2[5] + m1[5];
  return [a, b, c, d, tx, ty];
}

/**
 * Whether a 6-number matrix is exactly the identity `[1, 0, 0, 1, 0, 0]`.
 *
 * @param {any} matrix
 * @returns {boolean}
 */
export function isIdentityCssTransformMatrix(matrix) {
  const m = readPlainMatrixSix(matrix);
  if (!m) return false;
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}

/**
 * Invert a 2D affine matrix. Singular/degenerate matrices (|det| <= 1e-12)
 * or invalid input return null.
 *
 * @param {any} matrix
 * @returns {number[]|null}
 */
export function invertCssTransformMatrix(matrix) {
  try {
    const m = readPlainMatrixSix(matrix);
    if (!m) return null;
    const [a, b, c, d, tx, ty] = m;
    const det = a * d - b * c;
    if (!Number.isFinite(det) || Math.abs(det) <= CSS_TRANSFORM_DETERMINANT_EPSILON) return null;
    const out = [
      d / det,
      -b / det,
      -c / det,
      a / det,
      (c * ty - d * tx) / det,
      (b * tx - a * ty) / det,
    ];
    for (let i = 0; i < out.length; i += 1) {
      if (!Number.isFinite(out[i])) return null;
    }
    return out.map(cleanZero);
  } catch {
    return null;
  }
}

/**
 * Apply a 2D affine matrix to a finite point; returns `{ x, y }` or null.
 *
 * @param {any} matrix
 * @param {number} x
 * @param {number} y
 * @returns {{x:number,y:number}|null}
 */
export function applyCssTransformMatrix(matrix, x, y) {
  try {
    if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) return null;
    const m = readPlainMatrixSix(matrix);
    if (!m) return null;
    const outX = m[0] * x + m[2] * y + m[4];
    const outY = m[1] * x + m[3] * y + m[5];
    if (!Number.isFinite(outX) || !Number.isFinite(outY)) return null;
    return { x: cleanZero(outX), y: cleanZero(outY) };
  } catch {
    return null;
  }
}

// ---- transform-origin / composition / rect AABB ----

function originBoxDims(box) {
  let width = 0;
  let height = 0;
  if (box && typeof box === 'object') {
    const rawW = finiteNumberValue(safeGet(box, 'width'));
    const fallbackW = rawW !== null ? rawW : finiteNumberValue(safeGet(box, 'w'));
    const rawH = finiteNumberValue(safeGet(box, 'height'));
    const fallbackH = rawH !== null ? rawH : finiteNumberValue(safeGet(box, 'h'));
    if (fallbackW !== null && fallbackW >= 0) width = fallbackW;
    if (fallbackH !== null && fallbackH >= 0) height = fallbackH;
  }
  return { width, height };
}

function parseOriginToken(token, axis, width, height) {
  if (typeof token === 'number') return Number.isFinite(token) ? token : null;
  if (typeof token !== 'string') return null;
  const t = token.trim().toLowerCase();
  if (t === '') return null;
  if (t === 'center') return axis === 'x' ? width / 2 : height / 2;
  if (axis === 'x') {
    if (t === 'left') return 0;
    if (t === 'right') return width;
  } else {
    if (t === 'top') return 0;
    if (t === 'bottom') return height;
  }
  const m = LENGTH_TOKEN_RE.exec(t);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = m[2] ? m[2].toLowerCase() : 'px';
  if (unit === 'px') return value;
  if (unit === '%') return axis === 'x' ? (value * width) / 100 : (value * height) / 100;
  return null;
}

function resolveOriginInner(raw, width, height) {
  const centerResult = () => ({ x: cleanZero(width / 2), y: cleanZero(height / 2) });
  if (raw === null || raw === undefined) return centerResult();
  let xRaw;
  let yRaw;
  if (isArrayLike(raw)) {
    if (raw.length === 0) return centerResult();
    xRaw = safeGet(raw, 0);
    yRaw = raw.length > 1 ? safeGet(raw, 1) : undefined;
  } else if (typeof raw === 'string') {
    const tokens = raw.trim().split(/[\s,]+/).filter((t) => t !== '');
    if (tokens.length === 0) return centerResult();
    if (tokens.length === 1) {
      xRaw = tokens[0];
      yRaw = undefined;
    } else {
      const first = tokens[0].toLowerCase();
      const second = tokens[1].toLowerCase();
      const isH = (t) => t === 'left' || t === 'right';
      const isV = (t) => t === 'top' || t === 'bottom';
      if ((isV(first) && !isV(second)) || (isH(second) && !isH(first))) {
        xRaw = tokens[1];
        yRaw = tokens[0];
      } else {
        xRaw = tokens[0];
        yRaw = tokens[1];
      }
    }
  } else if (typeof raw === 'object') {
    const rx = safeGet(raw, 'x');
    const ry = safeGet(raw, 'y');
    if (rx === undefined && ry === undefined) return centerResult();
    xRaw = rx;
    yRaw = ry;
  } else {
    return centerResult();
  }
  if (yRaw === undefined && typeof xRaw === 'string') {
    const t = xRaw.trim().toLowerCase();
    if (t === 'top' || t === 'bottom') {
      yRaw = xRaw;
      xRaw = undefined;
    }
  }
  const rx = xRaw === undefined ? null : parseOriginToken(xRaw, 'x', width, height);
  const ry = yRaw === undefined ? null : parseOriginToken(yRaw, 'y', width, height);
  return {
    x: cleanZero(rx === null ? width / 2 : rx),
    y: cleanZero(ry === null ? height / 2 : ry),
  };
}

const ORIGIN_PARSE_CACHE_LIMIT = 512;
const originParseCache = new Map();

function resolveOriginInnerMemo(raw, width, height) {
  if (typeof raw !== 'string') return resolveOriginInner(raw, width, height);
  const key = `${width}\u0000${height}\u0000${raw}`;
  const hit = originParseCache.get(key);
  if (hit !== undefined) {
    originParseCache.delete(key);
    originParseCache.set(key, hit);
    return { ...hit };
  }
  const resolved = resolveOriginInner(raw, width, height);
  if (resolved && typeof resolved === 'object') {
    if (originParseCache.size >= ORIGIN_PARSE_CACHE_LIMIT) {
      originParseCache.delete(originParseCache.keys().next().value);
    }
    originParseCache.set(key, { ...resolved });
  }
  return resolved;
}

/**
 * Resolve a CSS `transform-origin` value to local box pixel coordinates `{ x, y }`.
 * Default (null/undefined) is 50% 50% (box center); supports px/%/keywords
 * left|right|top|bottom|center (order-insensitive, third z ignored), `[ox, oy]` /
 * TypedArray and `{ x, y }`. Invalid tokens fall back to center.
 *
 * @param {any} raw
 * @param {{ x?: number, y?: number, width?: number, height?: number }|null} box
 * @returns {{x:number,y:number}}
 */
export function parseCssTransformOrigin(raw, box) {
  try {
    const dims = originBoxDims(box);
    return resolveOriginInnerMemo(raw, dims.width, dims.height);
  } catch {
    return { x: 0, y: 0 };
  }
}

/**
 * Bake a matrix and transform-origin into a coordinate-space matrix:
 * `D = T(box.x + origin.x, box.y + origin.y) * M * T(-(box.x + origin.x), -(box.y + origin.y))`.
 * Missing box coordinates default to 0 and missing dimensions to 0; invalid matrix returns null.
 *
 * @param {any} matrix
 * @param {any} origin null/undefined defaults to box center
 * @param {{ x?: number, y?: number, width?: number, height?: number }|null} box
 * @returns {number[]|null}
 */
export function composeCssTransformMatrix(matrix, origin, box) {
  try {
    const m = readPlainMatrixSix(matrix);
    if (!m) return null;
    const boxX = finiteNumberValue(safeGet(box, 'x'));
    const boxY = finiteNumberValue(safeGet(box, 'y'));
    const ox = boxX !== null ? boxX : 0;
    const oy = boxY !== null ? boxY : 0;
    const dims = originBoxDims(box);
    const o = resolveOriginInnerMemo(origin === undefined ? null : origin, dims.width, dims.height);
    const [a, b, c, d, tx, ty] = m;
    const cx = ox + o.x;
    const cy = oy + o.y;
    return [
      a, b, c, d,
      cleanZero(tx + cx - a * cx - c * cy),
      cleanZero(ty + cy - b * cx - d * cy),
    ];
  } catch {
    return null;
  }
}

function normalizeRectFields(rect) {
  if (!rect || typeof rect !== 'object') return null;
  try {
    if (Array.isArray(rect)) {
      if (rect.length < 4) return null;
      const x = finiteNumberValue(safeGet(rect, 0));
      const y = finiteNumberValue(safeGet(rect, 1));
      const w = finiteNumberValue(safeGet(rect, 2));
      const h = finiteNumberValue(safeGet(rect, 3));
      if (x === null || y === null || w === null || h === null || w < 0 || h < 0) return null;
      return { x, y, width: w, height: h };
    }
    const width = finiteNumberValue(safeGet(rect, 'width')) ?? finiteNumberValue(safeGet(rect, 'w'));
    const height = finiteNumberValue(safeGet(rect, 'height')) ?? finiteNumberValue(safeGet(rect, 'h'));
    if (width === null || height === null || width < 0 || height < 0) return null;
    const left = finiteNumberValue(safeGet(rect, 'left'));
    const top = finiteNumberValue(safeGet(rect, 'top'));
    const rawX = finiteNumberValue(safeGet(rect, 'x'));
    const rawY = finiteNumberValue(safeGet(rect, 'y'));
    const x = left !== null ? left : (rawX !== null ? rawX : null);
    const y = top !== null ? top : (rawY !== null ? rawY : null);
    if (x === null || y === null) return null;
    return { x, y, width, height };
  } catch {
    return null;
  }
}

/**
 * Axis-aligned bounding box of a rectangle's four corners after applying a 2D matrix.
 * `matrix` null/undefined returns a copy; invalid input returns null.
 *
 * @param {any} rect
 * @param {any} matrix
 * @returns {{x:number,y:number,width:number,height:number}|null}
 */
export function transformCssRectAabb(rect, matrix) {
  try {
    const r = normalizeRectFields(rect);
    if (!r) return null;
    if (matrix === null || matrix === undefined) {
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    }
    const m = readPlainMatrixSix(matrix);
    if (!m) return null;
    const [a, b, c, d, tx, ty] = m;
    const x0 = r.x;
    const y0 = r.y;
    const x1 = r.x + r.width;
    const y1 = r.y + r.height;
    const xs = [
      a * x0 + c * y0 + tx,
      a * x1 + c * y0 + tx,
      a * x0 + c * y1 + tx,
      a * x1 + c * y1 + tx,
    ];
    const ys = [
      b * x0 + d * y0 + ty,
      b * x1 + d * y0 + ty,
      b * x0 + d * y1 + ty,
      b * x1 + d * y1 + ty,
    ];
    const minX = Math.min(xs[0], xs[1], xs[2], xs[3]);
    const maxX = Math.max(xs[0], xs[1], xs[2], xs[3]);
    const minY = Math.min(ys[0], ys[1], ys[2], ys[3]);
    const maxY = Math.max(ys[0], ys[1], ys[2], ys[3]);
    return {
      x: cleanZero(minX),
      y: cleanZero(minY),
      width: cleanZero(maxX - minX),
      height: cleanZero(maxY - minY),
    };
  } catch {
    return null;
  }
}

// ---- side-table refs and style transform reading ----

function lookupSideTable(table, ref) {
  if (table === undefined || table === null) return undefined;
  try {
    if (typeof table === 'function') return table(ref);
    if (isArrayLike(table)) return table[ref];
    if (typeof table.get === 'function') return table.get(ref);
    if (typeof table === 'object' && Object.prototype.hasOwnProperty.call(table, ref)) return table[ref];
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Resolve a transform side-table ref (number handle, direct matrix value, or record)
 * through `sideTables.transform` / `sideTables.transforms` (array, TypedArray, Map,
 * plain object or `(ref)=>value` function) into a normalized 6-tuple matrix.
 *
 * @param {any} sideTables
 * @param {any} ref
 * @param {object} [options] canonical parser options (viewport/fontSize/percent bases/aliases)
 * @returns {number[]|null}
 */
export function resolveCssTransformRef(sideTables, ref, options = {}) {
  try {
    if (ref === null || ref === undefined) return null;
    let value;
    if (typeof ref === 'object') {
      value = ref;
    } else if (typeof ref === 'number') {
      if (!Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return null;
      if (!sideTables || typeof sideTables !== 'object') return null;
      value = lookupSideTable(safeGet(sideTables, 'transform'), ref);
      if (value === undefined || value === null) {
        value = lookupSideTable(safeGet(sideTables, 'transforms'), ref);
      }
    } else {
      return null;
    }
    if (value === undefined || value === null) return null;
    return normalizeCssTransformMatrix(value, options);
  } catch {
    return null;
  }
}

/**
 * Read the raw transform-origin style field: `transformOrigin`, then `'transform-origin'`,
 * then nested `boxExtras.transformOrigin`; empty strings count as absent.
 *
 * @param {any} style
 * @returns {any}
 */
export function readCssTransformOriginField(style) {
  if (!style || typeof style !== 'object') return undefined;
  const usable = (v) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
  try {
    const direct = safeGet(style, 'transformOrigin');
    if (usable(direct)) return direct;
  } catch { /* ignore */ }
  try {
    const kebab = safeGet(style, 'transform-origin');
    if (usable(kebab)) return kebab;
  } catch { /* ignore */ }
  try {
    const extras = safeGet(style, 'boxExtras');
    if (extras && typeof extras === 'object') {
      const extraOrigin = safeGet(extras, 'transformOrigin');
      if (usable(extraOrigin)) return extraOrigin;
    }
  } catch { /* ignore */ }
  return undefined;
}

function readStyleTransformValue(value, sideTables, options) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return resolveCssTransformRef(sideTables, value, options);
  return normalizeCssTransformMatrix(value, options);
}

/**
 * Read a node style's transform: StyleRecord v2 row side-ref word
 * `STYLE_V2_SIDE_REF.transformTableId` (via v2 side tables) with direct
 * `.transform` / `.transformRef` fallback, or plain style object
 * `.transform` (matrix array/object/record/CSS string/numeric handle) and
 * `.transformRef`. Retired 80-word v1 records never have their v1
 * `TRANSFORM_REF` slot read (S6-5d). Returns `{ matrix, origin }` (origin raw
 * style value, may be undefined) or null. Never throws.
 *
 * @param {any} style
 * @param {any} [sideTables]
 * @param {object} [options] canonical parser options
 * @returns {{matrix: number[], origin: any}|null}
 */
export function readCssStyleTransform(style, sideTables, options = {}) {
  if (!style || typeof style !== 'object') return null;
  const opts = options && typeof options === 'object' ? options : {};
  try {
    if (isV2StyleRecordLike(style)) {
      const words = v2WordsOf(style);
      let matrix = null;
      if (words) {
        const ref = words[STYLE_V2_SIDE_REF.transformTableId] >>> 0;
        if (ref !== 0 && ref !== AUX_NONE) {
          matrix = resolveV2TransformRef(sideTables, ref, opts);
        }
      }
      if (!matrix && style.transform !== undefined && style.transform !== null) {
        matrix = readStyleTransformValue(style.transform, sideTables, opts);
      }
      if (!matrix && style.transformRef !== undefined && style.transformRef !== null) {
        matrix = resolveCssTransformRef(sideTables, style.transformRef, opts);
      }
      if (!matrix) return null;
      return { matrix, origin: readCssTransformOriginField(style) };
    }
    if (isRetiredStyleRecordShape(style)) {
      // Retired 80-word v1 records (S6-5d) carry no v2 transform side-table ref
      // and their v1 TRANSFORM_REF slot is never read. Only explicit fields on
      // the object itself remain readable; otherwise there is no transform.
      let matrix = null;
      if (style.transform !== undefined && style.transform !== null) {
        matrix = readStyleTransformValue(style.transform, sideTables, opts);
      }
      if (!matrix && style.transformRef !== undefined && style.transformRef !== null) {
        matrix = resolveCssTransformRef(sideTables, style.transformRef, opts);
      }
      if (!matrix) return null;
      return { matrix, origin: readCssTransformOriginField(style) };
    }
    let matrix = null;
    if (style.transform !== undefined && style.transform !== null) {
      matrix = readStyleTransformValue(style.transform, sideTables, opts);
    }
    if (!matrix && style.transformRef !== undefined && style.transformRef !== null) {
      matrix = resolveCssTransformRef(sideTables, style.transformRef, opts);
    }
    if (!matrix) return null;
    return { matrix, origin: readCssTransformOriginField(style) };
  } catch {
    return null;
  }
}
