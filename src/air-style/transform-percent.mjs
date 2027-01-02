/**
 * Percentage transform matrix resolution leaf: resolveTransformPercentMatrix
 * plus the transform length/translate-part parsers and shared matrix cleanup
 * used by both this leaf and the style cascade module. Self-contained pure ESM
 * (browser / Node compatible, host-neutral); parses lengths through the bound
 * value core adapter and never imports the style cascade module.
 */
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  resolveValueCoreAdapter,
} from './value-core-adapter.mjs';

const parsedLengthCache = new Map();
const PARSED_LENGTH_CACHE_LIMIT = 512;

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

// Call sites only read the normalized { value, unit, expression } fields, so
// parsed lengths are safe to share by raw source text. Non-string inputs return
// null without reaching the kernel; adapter/kernel errors propagate (ADR-037).
function parseLengthMemo(text) {
  if (typeof text !== 'string') return null;
  const hit = parsedLengthCache.get(text);
  if (hit !== undefined) return hit;
  const parsed = requireValueCoreAdapter('parseLength').parseLength(text);
  if (parsedLengthCache.size >= PARSED_LENGTH_CACHE_LIMIT) parsedLengthCache.clear();
  parsedLengthCache.set(text, parsed);
  return parsed;
}

function resolveLengthViaAdapter(len, ctx) {
  return requireValueCoreAdapter('resolveLength').resolveLength(len, ctx);
}

function parseTransformLength(raw, parentFontSize, rootFontSize, viewport, percentBase) {
  const s = String(raw).trim();
  if (s === '0') return 0;
  const len = parseLengthMemo(s);
  if (!len || len.unit === 'auto' || len.unit === 'none') return null;
  return resolveLengthViaAdapter(len, { parentFontSize, rootFontSize, viewport, percentBase });
}

const branchDecisionCache = new Map();
const BRANCH_DECISION_CACHE_LIMIT = 512;

function isIdentChar(code) {
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || code === 95
    || code === 45;
}

// True when a % term sits inside a min()/max()/clamp() branch (including
// nested spreads), where the result is not affine in the percent base.
// Pure string classification returning an immutable boolean, served from a
// bounded memo so repeated calc() expressions across nodes skip the scan.
function mathHasPercentUnderBranchDecision(expression) {
  if (typeof expression !== 'string') return false;
  const hit = branchDecisionCache.get(expression);
  if (hit !== undefined) return hit;
  let decision = false;
  const stack = [];
  for (let i = 0; i < expression.length; i += 1) {
    const ch = expression.charCodeAt(i);
    if (ch === 40) {
      let start = i - 1;
      while (start >= 0 && isIdentChar(expression.charCodeAt(start))) start -= 1;
      const name = expression.slice(start + 1, i).toLowerCase();
      const inside = stack.length > 0 && stack[stack.length - 1];
      stack.push(inside || name === 'min' || name === 'max' || name === 'clamp');
    } else if (ch === 41) {
      stack.pop();
    } else if (ch === 37 && stack.length > 0 && stack[stack.length - 1]) {
      decision = true;
      break;
    }
  }
  if (branchDecisionCache.size >= BRANCH_DECISION_CACHE_LIMIT) branchDecisionCache.clear();
  branchDecisionCache.set(expression, decision);
  return decision;
}

// M922: percentage lengths inside translate functions reference the
// element's OWN border-box size (CSS Transforms L1 §5.2), which is unknown
// at style-resolve time. A translate length is therefore split into an
// absolute px part (every non-% term, evaluated now) and a percentage
// coefficient part (`pct`, in percent units: px = abs + pct/100 * box).
// `calc()`/`clamp()`/`min()`/`max()` expressions are affine in the percent
// base only when no % term sits under a division or a min/max/clamp branch
// decision, so the coefficient is recovered by evaluating the expression
// twice (percentBase 0 and 100) and requiring linearity at a third probe
// (percentBase 37): a nonlinear result yields null parts (treated as an
// invalid transform, exactly like an unparsable length today). Plain `%`
// tokens resolve algebraically the same way (abs 0, pct = the number).
function parseTransformTranslateParts(raw, parentFontSize, rootFontSize, viewport) {
  const s = String(raw).trim();
  if (s === '0') return { abs: 0, pct: 0 };
  const len = parseLengthMemo(s);
  if (!len || len.unit === 'auto' || len.unit === 'none') return null;
  if (len.unit === 'calc' && mathHasPercentUnderBranchDecision(len.expression)) return null;
  const at = (percentBase) => resolveLengthViaAdapter(len, { parentFontSize, rootFontSize, viewport, percentBase });
  const v0 = at(0);
  if (v0 === null || !Number.isFinite(v0)) return null;
  const v100 = at(100);
  if (v100 === null || !Number.isFinite(v100)) return null;
  const pct = v100 - v0;
  const v37 = at(37);
  if (v37 === null || !Number.isFinite(v37)) return null;
  if (Math.abs(v37 - (v0 + (pct * 37) / 100)) > 1e-6 * (1 + Math.abs(v37))) return null;
  return { abs: v0, pct };
}

// M922: resolve a `{ matrix, pctW, pctH }` record (or a plain 6-number
// matrix, optionally carrying non-enumerable `pctW`/`pctH` coefficient
// vectors) against a concrete border-box size. The translation column of
// `matrix` holds only the absolute px parts; the percentage parts enter
// through the same column weighted by the linear prefix preceding each
// translate function, pre-accumulated by parseTransform into `pctW`
// (coefficient vector per unit box width) and `pctH` (per unit box
// height), both in percent units: tx += (pctW[0]*W + pctH[0]*H)/100,
// ty += (pctW[1]*W + pctH[1]*H)/100. A legacy `{ pctX, pctY }` pair is
// accepted as pctW=[pctX,0], pctH=[0,pctY]. Non-finite box sizes and
// coefficients count as 0. Non-object/malformed shapes return null; throwing
// getters or Proxy traps propagate instead of defaulting to identity (ADR-037).
export function resolveTransformPercentMatrix(record, boxWidth, boxHeight) {
  if (!record || typeof record !== 'object') return null;
  let matrix = null;
  let wx = 0;
  let wy = 0;
  let hx = 0;
  let hy = 0;
  const pair = (value) => {
    if (!value || typeof value !== 'object') return null;
    const a = Number(value[0]);
    const b = Number(value[1]);
    return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
  };
  if (Array.isArray(record) || ArrayBuffer.isView(record)) {
    if (record.length !== 6) return null;
    matrix = record;
  } else {
    matrix = record.matrix;
  }
  const pw = pair(record.pctW);
  const ph = pair(record.pctH);
  if (pw) { wx = pw[0]; wy = pw[1]; }
  if (ph) { hx = ph[0]; hy = ph[1]; }
  if (!pw && typeof record.pctX === 'number' && Number.isFinite(record.pctX)) wx = record.pctX;
  if (!ph && typeof record.pctY === 'number' && Number.isFinite(record.pctY)) hy = record.pctY;
  if (!matrix || matrix.length !== 6) return null;
  const out = new Array(6);
  for (let i = 0; i < 6; i += 1) {
    const v = Number(matrix[i]);
    if (!Number.isFinite(v)) return null;
    out[i] = v;
  }
  const w = Number.isFinite(Number(boxWidth)) ? Number(boxWidth) : 0;
  const h = Number.isFinite(Number(boxHeight)) ? Number(boxHeight) : 0;
  out[4] += (wx * w + hx * h) / 100;
  out[5] += (wy * w + hy * h) / 100;
  return cleanMatrix(out);
}

function cleanMatrix(m) {
  return m.map((v) => {
    if (Math.abs(v) < 1e-12) return 0;
    return v;
  });
}

// Module-internal named exports for the style cascade module (shares the
// parsed-length memo cache, transform length parsers and matrix cleanup).
// Not public entry points of this leaf.
export {
  cleanMatrix,
  parseLengthMemo,
  parseTransformLength,
  parseTransformTranslateParts,
};
