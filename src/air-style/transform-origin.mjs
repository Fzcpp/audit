/**
 * Pure CSS `transform-origin` token parser leaf.
 *
 * Self-contained ESM (browser / Node compatible, host-neutral): only imports
 * the zero-dependency value tokenizer. Keeps the exact token grammar of the
 * historical resolver implementation: keywords fold to 0%/50%/100%, length
 * tokens stay verbatim (px/em/rem/%/vw/vh plus calc/clamp/min/max math
 * expressions over those units and unitless numbers; a bare number must be
 * 0). Invalid tokens, conflicting axes, angle tokens and >3 tokens yield null.
 */

import { splitValueTokens } from './value-tokenize.mjs';

const ORIGIN_LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)([a-zA-Z%]*)$/;
const ENV_CALL_RE = /(?:^|[^A-Za-z0-9_-])env\s*\(/i;

const SAFE_AREA_ENV_EDGES = Object.freeze({
  'safe-area-inset-top': 'top',
  'safe-area-inset-right': 'right',
  'safe-area-inset-bottom': 'bottom',
  'safe-area-inset-left': 'left',
});

function isOriginMathExpression(text) {
  const lower = text.toLowerCase();
  return lower.startsWith('calc(')
    || lower.startsWith('clamp(')
    || lower.startsWith('min(')
    || lower.startsWith('max(');
}

// Equivalent of the shared CSS length token classifier restricted to the
// transform-origin contract: auto/none, px/em/rem/ch/%/vw/vh, unitless zero
// (only `0` maps to px; any other bare number is rejected), and math
// expressions (`calc`/`clamp`/`min`/`max`). `ch` classifies here but is not
// accepted by parseTransformOrigin (mirroring the historical allowlist).
function parseOriginLengthToken(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'auto') return { value: 0, unit: 'auto' };
  if (lower === 'none') return { value: 0, unit: 'none' };
  if (isOriginMathExpression(trimmed)) return { value: 0, unit: 'calc', expression: trimmed };
  const m = ORIGIN_LENGTH_RE.exec(trimmed);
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

function percentBaseToPx(value, base) {
  if (!Number.isFinite(value) || !Number.isFinite(base)) return null;
  const product = value * base;
  const scaled = Number.isFinite(product) && product !== 0 ? product / 100 : (value / 100) * base;
  return Number.isFinite(scaled) ? (Object.is(scaled, -0) ? 0 : scaled) : null;
}

// Self-contained port of the shared math evaluator for the fixed probe
// context used by transform-origin validation (zero font/viewport/percent
// bases): syntax and length-vs-number kind are what matter, all numeric
// bases are 0. Returns `{ kind: 'len'|'num', value }` or null.
function evaluateOriginMathPlain(text) {
  if (typeof text !== 'string') return null;
  const source = text.trim();
  if (!source) return null;
  const vwBase = 0;
  const vhBase = 0;
  const parentFontSize = 0;
  const rootFontSize = 0;
  const percentBase = 0;
  const chBase = 0;
  let pos = 0;
  const n = source.length;

  const makeTerm = (kind, value) => (
    typeof value === 'number' && Number.isFinite(value)
      ? { kind, value: Object.is(value, -0) ? 0 : value }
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
      case 'em': return makeTerm('len', signed * parentFontSize);
      case 'rem': return makeTerm('len', signed * rootFontSize);
      case 'ch': return makeTerm('len', signed * chBase);
      case 'vw': return makeTerm('len', percentBaseToPx(signed, vwBase));
      case 'vh': return makeTerm('len', percentBaseToPx(signed, vhBase));
      case '%': return makeTerm('len', percentBaseToPx(signed, percentBase));
      default: return null;
    }
  };

  let parseSum;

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

  parseSum = () => {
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

function camelToKebab(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

function originEnvEdge(name) {
  if (typeof name !== 'string') return null;
  const kebab = camelToKebab(name.trim()).replace(/_/g, '-').toLowerCase();
  return Object.prototype.hasOwnProperty.call(SAFE_AREA_ENV_EDGES, kebab) ? SAFE_AREA_ENV_EDGES[kebab] : null;
}

function resolveOriginEnvCall(callText) {
  const trimmed = callText.trim();
  const m = /^env\(([\s\S]*)\)$/i.exec(trimmed);
  if (!m) return null;
  const body = m[1];
  let comma = -1;
  let parenDepth = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth -= 1;
    else if (ch === ',' && parenDepth === 0) {
      comma = i;
      break;
    }
  }
  const nameText = (comma >= 0 ? body.slice(0, comma) : body).trim();
  const fallbackText = comma >= 0 ? body.slice(comma + 1).trim() : null;
  const fallback = fallbackText ? fallbackText : null;
  const edge = originEnvEdge(nameText);
  if (!edge) return { known: false, fallback };
  // Probe viewport carries no safe-area insets, so every known edge reads 0.
  return { known: true, value: 0, edge };
}

function substituteOriginEnvTerms(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n && text[i] !== quote) {
        if (text[i] === '\\' && i + 1 < n) {
          out += text[i] + text[i + 1];
          i += 2;
          continue;
        }
        out += text[i];
        i += 1;
      }
      if (i < n) {
        out += text[i];
        i += 1;
      }
      continue;
    }
    if ((ch === 'e' || ch === 'E')
      && text.slice(i, i + 4).toLowerCase() === 'env('
      && (i === 0 || !/[A-Za-z0-9_-]/.test(text[i - 1]))) {
      let depth = 0;
      let j = i;
      let bodyEnd = -1;
      for (; j < n; j += 1) {
        if (text[j] === '(') depth += 1;
        else if (text[j] === ')') {
          depth -= 1;
          if (depth === 0) {
            bodyEnd = j;
            break;
          }
        }
      }
      if (bodyEnd < 0) return null;
      const resolved = resolveOriginEnvCall(text.slice(i, bodyEnd + 1));
      if (!resolved) return null;
      if (!resolved.known) {
        if (resolved.fallback === null) return null;
        out += resolved.fallback;
      } else {
        out += `${resolved.value}px`;
      }
      i = bodyEnd + 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function resolveOriginEnvLengthPx(text) {
  let substituted = substituteOriginEnvTerms(text);
  if (substituted === null) return null;
  for (let round = 0; round < 8; round += 1) {
    if (!/env\(/i.test(substituted)) break;
    const next = substituteOriginEnvTerms(substituted);
    if (next === null) return null;
    if (next === substituted) break;
    substituted = next;
  }
  if (/env\(/i.test(substituted)) return null;
  if (substituted === text.trim()) return null;
  const res = evaluateOriginMathPlain(substituted);
  if (!res || res.kind !== 'len' || !Number.isFinite(res.value)) return null;
  return res.value;
}

function evaluateOriginMath(text) {
  if (typeof text !== 'string') return null;
  if (ENV_CALL_RE.test(text)) {
    const resolved = resolveOriginEnvLengthPx(text);
    if (resolved === null || !Number.isFinite(resolved)) return null;
    return { kind: 'len', value: resolved };
  }
  return evaluateOriginMathPlain(text);
}

function checkMathExpressionValid(expression) {
  const res = evaluateOriginMath(expression);
  return !!(res && Number.isFinite(res.value));
}

/**
 * Parse a CSS `transform-origin` value into a normalized `{ x, y, z }`
 * record of verbatim length tokens (`z` is null when no third value is
 * present). Keywords map to percentages (`left`/`top` -> `0%`,
 * `center` -> `50%`, `right`/`bottom` -> `100%`); a lone horizontal keyword
 * or length centers the y axis, a lone `top`/`bottom` centers the x axis.
 * Length tokens accept px/em/rem/%/vw/vh and `calc()`/`clamp()`/`min()`/
 * `max()` expressions containing only those units (a bare number must be
 * `0`). More than three tokens, conflicting same-axis keywords, angle
 * tokens and unknown keywords return null. Callers resolve the tokens
 * against a concrete box (see air-input `resolveTransformOrigin`).
 *
 * @param {string} text
 * @returns {{x:string, y:string, z:string|null}|null}
 */
export function parseTransformOrigin(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!s) return null;
  const tokens = splitValueTokens(s);
  if (tokens.length === 0 || tokens.length > 3) return null;
  const keywordAxis = (tok) => {
    const low = tok.toLowerCase();
    if (low === 'left' || low === 'right') return 'x';
    if (low === 'top' || low === 'bottom') return 'y';
    return null;
  };
  const keywordValue = (tok) => {
    const low = tok.toLowerCase();
    if (low === 'left' || low === 'top') return '0%';
    if (low === 'center') return '50%';
    if (low === 'right' || low === 'bottom') return '100%';
    return null;
  };
  const hasSpacedCalcOps = (tok) => {
    let depth = 0;
    for (let i = 0; i < tok.length; i += 1) {
      const ch = tok[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (depth >= 1 && (ch === '+' || ch === '-')) {
        let prevIdx = i - 1;
        while (prevIdx >= 0 && /\s/.test(tok[prevIdx])) prevIdx -= 1;
        if (prevIdx < 0) continue;
        const prevChar = tok[prevIdx];
        if (prevChar === '(' || prevChar === ',' || prevChar === '+' || prevChar === '-' || prevChar === '*' || prevChar === '/') continue;
        if ((prevChar === 'e' || prevChar === 'E') && prevIdx >= 1 && /[0-9.]/.test(tok[prevIdx - 1])) continue;
        if (!/\s/.test(tok[i - 1] || '') || !/\s/.test(tok[i + 1] || '')) return false;
      }
    }
    return true;
  };
  const isLengthToken = (tok) => {
    const len = parseOriginLengthToken(tok);
    if (!len) return false;
    if (len.unit === 'px' || len.unit === 'em' || len.unit === 'rem' || len.unit === '%' || len.unit === 'vw' || len.unit === 'vh') return true;
    if (len.unit === 'calc') return hasSpacedCalcOps(tok) && checkMathExpressionValid(len.expression);
    return false;
  };
  const classify = (tok) => {
    const kw = keywordValue(tok);
    if (kw !== null) return { kind: 'keyword', axis: keywordAxis(tok), value: kw };
    if (isLengthToken(tok)) return { kind: 'length', axis: null, value: tok };
    return null;
  };
  const parsed = tokens.map(classify);
  if (parsed.some((p) => p === null)) return null;
  let x = null;
  let y = null;
  let z = null;
  if (tokens.length === 1) {
    const only = parsed[0];
    if (only.kind === 'keyword' && only.axis === 'y') {
      x = '50%';
      y = only.value;
    } else if (only.kind === 'keyword') {
      x = only.value;
      y = '50%';
    } else {
      x = only.value;
      y = '50%';
    }
  } else {
    const positional = parsed.slice(0, 2);
    const firstAxis = positional[0].axis;
    const secondAxis = positional[1].axis;
    if (firstAxis === 'y' && secondAxis !== 'y') {
      y = positional[0].value;
      x = positional[1].value;
    } else if (secondAxis === 'x' && firstAxis !== 'x') {
      x = positional[1].value;
      y = positional[0].value;
    } else {
      const axes = positional.map((p) => p.axis);
      if (axes[0] && axes[1] && axes[0] === axes[1]) return null;
      if (axes[0] === 'y' || axes[1] === 'x') return null;
      x = positional[0].value;
      y = positional[1].value;
    }
    if (tokens.length === 3) {
      if (parsed[2].kind !== 'length') return null;
      z = parsed[2].value;
    }
  }
  return { x, y, z };
}
