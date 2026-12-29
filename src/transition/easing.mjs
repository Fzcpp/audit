// CSS Easing Functions Level 1 (https://drafts.csswg.org/css-easing-1/).
// Pure JS, browser-safe, allocation-free when evaluating compiled easings.

export const EASING_LINEAR = 1;
export const EASING_CUBIC_BEZIER = 2;
export const EASING_STEPS = 3;

export const EASE_CURVES = Object.freeze({
  linear: Object.freeze([0, 0, 1, 1]),
  ease: Object.freeze([0.25, 0.1, 0.25, 1]),
  'ease-in': Object.freeze([0.42, 0, 1, 1]),
  'ease-out': Object.freeze([0, 0, 0.58, 1]),
  'ease-in-out': Object.freeze([0.42, 0, 0.58, 1]),
});

export const STEP_POSITIONS = Object.freeze([
  'jump-start',
  'jump-end',
  'jump-none',
  'jump-both',
  'start',
  'end',
]);

const STEP_KIND = Object.freeze({
  'jump-start': 0,
  start: 0,
  'jump-end': 1,
  end: 1,
  'jump-none': 2,
  'jump-both': 3,
});

export const STEP_JUMP_START = 0;
export const STEP_JUMP_END = 1;
export const STEP_JUMP_NONE = 2;
export const STEP_JUMP_BOTH = 3;

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;

function linearEasing(t) {
  if (typeof t !== 'number' || Number.isNaN(t)) {
    throw new TypeError(`linear progress must be a finite number, got ${String(t)}`);
  }
  return t;
}

function assertFiniteNumber(value, label) {
  const number = typeof value === 'number' ? value : (typeof value === 'string' && NUMBER_RE.test(value.trim()) ? Number(value.trim()) : NaN);
  if (!Number.isFinite(number)) {
    throw new TypeError(`${label} must be a finite number, got ${String(value)}`);
  }
  return number;
}

/**
 * Create a CSS cubic-bezier easing function of one argument (input progress = x on the curve).
 * Solves Bx(u) = inputProgress for the parameter u in [0, 1], then returns By(u).
 * Endpoints x=0 -> 0 and x=1 -> 1 are exact for all x1,x2 in [0,1]. Outside
 * [0,1], CSS Easing 1 §2.2.1 extends along the endpoint tangents.
 */
export function cubicBezier(x1, y1, x2, y2) {
  const p1x = assertFiniteNumber(x1, 'cubic-bezier x1');
  const p1y = assertFiniteNumber(y1, 'cubic-bezier y1');
  const p2x = assertFiniteNumber(x2, 'cubic-bezier x2');
  const p2y = assertFiniteNumber(y2, 'cubic-bezier y2');
  if (p1x < 0 || p1x > 1 || p2x < 0 || p2x > 1) {
    throw new RangeError(`cubic-bezier x1 and x2 must be in [0, 1], got (${p1x}, ${p1y}, ${p2x}, ${p2y})`);
  }

  const cx = 3 * p1x;
  const bx = 3 * (p2x - p1x) - cx;
  const ax = 1 - cx - bx;
  const mcx = 3 * (1 - p2x);
  const mbx = 3 * ((1 - p1x) - (1 - p2x)) - mcx;
  const max_ = 1 - mcx - mbx;
  // Mirrored slope coefficients, precomputed once so the hot loop needs no
  // per-iteration branch (value arithmetic is identical; slope in s-space is
  // (3 * max_ * t + 2 * mbx) * t + mcx exactly as before).
  const mSlopeA = 3 * max_;
  const mSlopeB = 2 * mbx;
  const dSlopeA = 3 * ax;
  const dSlopeB = 2 * bx;
  // Bernstein basis avoids Horner cancellation for large or steeply opposed y1,y2
  // (e.g. By(0.5) for (1e15, -1e15) must be 0.125, not 0 from lost t^3) and never
  // overflows 3*y when y approaches Number.MAX_VALUE.
  const sampleY = (t) => {
    const omt = 1 - t;
    return 3 * omt * omt * t * p1y + 3 * omt * t * t * p2y + t * t * t;
  };
  // By(1 - s) evaluated directly in s avoids 1 - s rounding when s < 1.1e-16.
  const sampleMirroredY = (s) => {
    const oms = 1 - s;
    return oms * oms * oms + 3 * oms * oms * s * p2y + 3 * oms * s * s * p1y;
  };

  // Endpoint tangent slopes for out-of-range input progress (CSS Easing 1 §2.2.1
  // with vertical-tangent saturation matching WebKit UnitBezier.h and WPT
  // css/css-easing/cubic-bezier-timing-functions-output.html).
  let negSlope = 0;
  if (p1x > 0) negSlope = p1y / p1x;
  else if (p1y === 0 && p2x > 0) negSlope = p2y / p2x;
  else if (p1y === 0 && p2y === 0) negSlope = 1;
  let posSlope = 0;
  if (p2x < 1) posSlope = (1 - p2y) / (1 - p2x);
  else if (p2y === 1 && p1x < 1) posSlope = (1 - p1y) / (1 - p1x);
  else if (p2y === 1 && p1y === 1) posSlope = 1;

  // Parameter bracket tolerance derived from the Lipschitz bound on By:
  // |dBy/dt| <= 3 * max(|y1|, |y2 - y1|, |1 - y2|), so |By(t) - By(t_root)| <= maxDyDt * bracketWidth.
  // Terminating on parameter width instead of |x(t) - progress| avoids premature exit
  // where x(t) is steep or flat relative to y(t).
  const maxDyDt = 3 * Math.max(Math.abs(p1y), Math.abs(p2y - p1y), Math.abs(1 - p2y));
  const bracketTol = Number.isFinite(maxDyDt) && maxDyDt > 0
    ? Math.max(1e-16, Math.min(1e-11, 1e-11 / maxDyDt))
    : 1e-12;

  const identity = p1x === p1y && p2x === p2y;

  function evaluate(progress) {
    if (typeof progress !== 'number' || Number.isNaN(progress)) {
      throw new TypeError(`cubic-bezier progress must be a finite number, got ${String(progress)}`);
    }
    if (progress === 0) return 0;
    if (progress === 1) return 1;
    if (identity) return progress;
    if (progress < 0) return negSlope === 0 ? 0 : negSlope * progress;
    if (progress > 1) return posSlope === 0 ? 1 : 1 + posSlope * (progress - 1);

    // Mirror u -> s = 1 - u for progress >= 0.5 so both endpoints are solved near 0
    // without 1 - t cancellation when x1 or 1 - x2 is tiny.
    const mirrored = progress >= 0.5;
    const target = mirrored ? 1 - progress : progress;
    let low = 0;
    let high = 1;
    let t = target;

    // Bracketed Newton-Raphson with bisection fallback whenever the tangent is
    // flat or the Newton step leaves [low, high]. The loop is split by
    // direction so the hot body carries no `mirrored` branch; both sides
    // execute the identical arithmetic sequence (same bracket updates, same
    // candidate acceptance, same bisection midpoint) in their own coefficients.
    if (mirrored) {
      for (let i = 0; i < 64; i += 1) {
        const value = ((max_ * t + mbx) * t + mcx) * t;
        if (value === target) return sampleMirroredY(t);
        if (value < target) low = t;
        else high = t;
        if (high - low <= bracketTol) {
          const mid = (low + high) * 0.5;
          return sampleMirroredY(mid);
        }
        const slope = (mSlopeA * t + mSlopeB) * t + mcx;
        let next = NaN;
        if (slope > 1e-14) {
          const candidate = t - (value - target) / slope;
          if (candidate > low && candidate < high) next = candidate;
        }
        if (!(next >= low && next <= high)) next = (low + high) * 0.5;
        t = next;
      }
      const mid = (low + high) * 0.5;
      return sampleMirroredY(mid);
    }
    for (let i = 0; i < 64; i += 1) {
      const value = ((ax * t + bx) * t + cx) * t;
      if (value === target) return sampleY(t);
      if (value < target) low = t;
      else high = t;
      if (high - low <= bracketTol) {
        const mid = (low + high) * 0.5;
        return sampleY(mid);
      }
      const slope = (dSlopeA * t + dSlopeB) * t + cx;
      let next = NaN;
      if (slope > 1e-14) {
        const candidate = t - (value - target) / slope;
        if (candidate > low && candidate < high) next = candidate;
      }
      if (!(next >= low && next <= high)) next = (low + high) * 0.5;
      t = next;
    }
    const mid = (low + high) * 0.5;
    return sampleY(mid);
  }

  return evaluate;
}

/**
 * CSS steps() easing with complete step-position semantics (CSS Easing 1 §2.3.1).
 * Pass (n, position, t, before=false) or construct steps(n, position)(t, before).
 */
export function steps(n, position = 'end') {
  const count = assertFiniteNumber(n, 'steps(n)');
  if (!Number.isInteger(count) || count < 1) {
    throw new RangeError(`steps(n) requires a positive integer n, got ${String(n)}`);
  }
  if (typeof position !== 'string' || !Object.prototype.hasOwnProperty.call(STEP_KIND, position.trim().toLowerCase())) {
    throw new RangeError(`steps() position must be start|end|jump-start|jump-end|jump-none|jump-both, got ${String(position)}`);
  }
  const pos = position.trim().toLowerCase();
  const kind = STEP_KIND[pos];
  if (kind === STEP_JUMP_NONE && count < 2) {
    throw new RangeError(`steps(n, jump-none) requires n > 1, got ${count}`);
  }
  const jumps = kind === STEP_JUMP_NONE ? count - 1 : (kind === STEP_JUMP_BOTH ? count + 1 : count);
  const incrementsOnStart = kind === STEP_JUMP_START || kind === STEP_JUMP_BOTH;

  // Specialized evaluators: the step position is a construction-time constant,
  // so each kind folds its `incrementsOnStart` branch and the integer-boundary
  // `before` probe into its own body. Arithmetic is identical to the generic
  // form for every input (same scaled value, same floor, same clamp order).
  function evaluateStepsStart(inputProgress, before) {
    if (typeof inputProgress !== 'number' || Number.isNaN(inputProgress)) {
      throw new TypeError(`steps progress must be a finite number, got ${String(inputProgress)}`);
    }
    if (!Number.isFinite(inputProgress)) return inputProgress > 0 ? 1 : 0;
    const scaled = inputProgress * count;
    let currentStep = Math.floor(scaled) + 1;
    if (before === true && scaled - currentStep + 1 === 0) currentStep -= 1;
    if (inputProgress >= 0 && currentStep < 0) currentStep = 0;
    if (inputProgress <= 1 && currentStep > jumps) currentStep = jumps;
    return currentStep / jumps;
  }
  function evaluateStepsEnd(inputProgress, before) {
    if (typeof inputProgress !== 'number' || Number.isNaN(inputProgress)) {
      throw new TypeError(`steps progress must be a finite number, got ${String(inputProgress)}`);
    }
    if (!Number.isFinite(inputProgress)) return inputProgress > 0 ? 1 : 0;
    const scaled = inputProgress * count;
    let currentStep = Math.floor(scaled);
    if (before === true && scaled - currentStep === 0) currentStep -= 1;
    if (inputProgress >= 0 && currentStep < 0) currentStep = 0;
    if (inputProgress <= 1 && currentStep > jumps) currentStep = jumps;
    return currentStep / jumps;
  }
  const evaluateSteps = incrementsOnStart ? evaluateStepsStart : evaluateStepsEnd;
  evaluateSteps.kind = EASING_STEPS;
  evaluateSteps.type = 'steps';
  evaluateSteps.count = count;
  evaluateSteps.position = pos;
  return evaluateSteps;
}

/**
 * Split a CSS list on top-level commas, ignoring commas inside parentheses
 * (cubic-bezier, steps, rgba, var, calc) and inside quotes. Unbalanced input
 * throws SyntaxError.
 */
export function splitTopLevelList(value, separator = ',') {
  const text = String(value == null ? '' : value).replace(/\r\n?/g, '\n');
  const parts = [];
  let depth = 0;
  let quote = '';
  let escaped = false;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth < 0) throw new SyntaxError(`Unbalanced ')' in CSS list: ${text}`);
    } else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quote || depth !== 0) throw new SyntaxError(`Unbalanced quotes/parentheses in CSS list: ${text}`);
  parts.push(text.slice(start).trim());
  return parts;
}

/** Split a single CSS component value into whitespace-separated tokens (paren/quote aware). */
export function splitTopLevelWhitespace(value) {
  const text = String(value == null ? '' : value).trim();
  const tokens = [];
  let depth = 0;
  let quote = '';
  let escaped = false;
  let tokenStart = -1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (tokenStart < 0) tokenStart = i;
      quote = ch;
      continue;
    }
    if (ch === '(') {
      if (tokenStart < 0) tokenStart = i;
      depth += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth < 0) throw new SyntaxError(`Unbalanced ')' in token list: ${text}`);
      continue;
    }
    if (depth === 0 && (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\f')) {
      if (tokenStart >= 0) {
        tokens.push(text.slice(tokenStart, i));
        tokenStart = -1;
      }
    } else if (tokenStart < 0) {
      tokenStart = i;
    }
  }
  if (quote || depth !== 0) throw new SyntaxError(`Unbalanced quotes/parentheses in token list: ${text}`);
  if (tokenStart >= 0) tokens.push(text.slice(tokenStart));
  return tokens;
}

function normalizeStepPositionKeyword(pos) {
  return pos === 'end' ? 'jump-end' : (pos === 'start' ? 'jump-start' : pos);
}

function formatNumber(value) {
  if (Object.is(value, -0)) return '0';
  return String(value);
}

function makeLinearFn(canonicalCss) {
  const fn = linearEasing;
  fn.kind = EASING_LINEAR;
  fn.type = 'linear';
  fn.css = canonicalCss;
  fn.text = canonicalCss;
  return fn;
}

function makeBezierFn(x1, y1, x2, y2, canonicalCss) {
  const fn = cubicBezier(x1, y1, x2, y2);
  fn.kind = EASING_CUBIC_BEZIER;
  fn.type = 'cubic-bezier';
  fn.x1 = x1;
  fn.y1 = y1;
  fn.x2 = x2;
  fn.y2 = y2;
  fn.css = canonicalCss;
  fn.text = canonicalCss;
  return fn;
}

function makeStepsFn(count, position, canonicalCss) {
  const inner = steps(count, position);
  const fn = function stepsEasing(t, before) {
    return inner(t, before === undefined ? false : before);
  };
  fn.kind = EASING_STEPS;
  fn.type = 'steps';
  fn.count = count;
  fn.steps = count;
  fn.position = position;
  fn.canonicalPosition = normalizeStepPositionKeyword(position);
  fn.css = canonicalCss;
  fn.text = canonicalCss;
  return fn;
}

const LINEAR_FN = makeLinearFn('linear');
const KEYWORD_FNS = Object.freeze({
  linear: LINEAR_FN,
  ease: makeBezierFn(0.25, 0.1, 0.25, 1, 'ease'),
  'ease-in': makeBezierFn(0.42, 0, 1, 1, 'ease-in'),
  'ease-out': makeBezierFn(0, 0, 0.58, 1, 'ease-out'),
  'ease-in-out': makeBezierFn(0.42, 0, 0.58, 1, 'ease-in-out'),
  'step-start': makeStepsFn(1, 'start', 'step-start'),
  'step-end': makeStepsFn(1, 'end', 'step-end'),
});

/** Parse a single easing function token into a callable with `.kind`/`.type`/`.css` metadata. */
export function parseEasing(input) {
  if (typeof input === 'function') return input;
  if (input && typeof input === 'object' && typeof input.easingFn === 'function') return input.easingFn;
  if (typeof input !== 'string') throw new TypeError(`Easing must be a string or function, got ${typeof input}`);
  const text = input.replace(/\r\n?/g, '\n').trim();
  const lower = text.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(KEYWORD_FNS, lower)) return KEYWORD_FNS[lower];

  const open = text.indexOf('(');
  if (open < 0 || !text.endsWith(')')) {
    throw new SyntaxError(`Invalid easing function: "${input}"`);
  }
  const name = text.slice(0, open).trim().toLowerCase();
  const body = text.slice(open + 1, -1);
  // Reject trailing tokens after the closing paren (already guarded by endsWith, check no nested stray).
  if (name === 'cubic-bezier') {
    const args = splitTopLevelList(body, ',');
    if (args.length !== 4) throw new SyntaxError(`cubic-bezier() expects 4 arguments, got ${args.length}`);
    const nums = args.map((arg) => assertFiniteNumber(arg, 'cubic-bezier argument'));
    const [x1, y1, x2, y2] = nums;
    if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) {
      throw new RangeError(`cubic-bezier x1 and x2 must be in [0, 1], got (${x1}, ${y1}, ${x2}, ${y2})`);
    }
    return makeBezierFn(x1, y1, x2, y2, `cubic-bezier(${formatNumber(x1)}, ${formatNumber(y1)}, ${formatNumber(x2)}, ${formatNumber(y2)})`);
  }
  if (name === 'steps') {
    const args = splitTopLevelList(body, ',');
    if (args.length < 1 || args.length > 2 || args[0] === '' || (args.length === 2 && args[1] === '')) {
      throw new SyntaxError(`steps() expects (n[, step-position]), got ${args.length} args`);
    }
    if (!/^[+-]?\d+$/.test(args[0])) throw new SyntaxError(`steps() first argument must be an integer, got "${args[0]}"`);
    const count = Number(args[0]);
    const position = args.length === 2 ? args[1].toLowerCase() : 'end';
    if (!Object.prototype.hasOwnProperty.call(STEP_KIND, position)) {
      throw new RangeError(`Invalid steps() position "${position}"`);
    }
    if (!Number.isInteger(count) || count < 1) throw new RangeError(`steps() n must be a positive integer, got ${count}`);
    if (position === 'jump-none' && count < 2) throw new RangeError(`steps(n, jump-none) requires n > 1, got ${count}`);
    const canonical = position === 'end'
      ? `steps(${count})`
      : `steps(${count}, ${position})`;
    return makeStepsFn(count, position, canonical);
  }
  throw new SyntaxError(`Unsupported easing function "${name}"`);
}

/** Non-throwing predicate used by shorthand parser to classify tokens. */
export function isEasingToken(token) {
  try {
    parseEasing(token);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a string/function easing spec to a callable `(progress) => number` (with optional before flag). */
export function resolveEasing(spec) {
  if (spec === undefined || spec === null || spec === '') return LINEAR_FN;
  return parseEasing(spec);
}

/** Parse `transition-timing-function` comma-separated list (paren-aware). */
export function parseTimingFunctionList(css) {
  if (Array.isArray(css)) {
    const out = new Array(css.length);
    for (let i = 0; i < css.length; i += 1) out[i] = parseEasing(css[i]);
    return out;
  }
  const text = String(css == null ? '' : css).replace(/\r\n?/g, '\n').trim();
  if (!text) return [];
  const parts = splitTopLevelList(text, ',');
  for (let i = 0; i < parts.length; i += 1) {
    if (!parts[i]) throw new SyntaxError(`Empty item in timing-function list: "${css}"`);
  }
  return parts.map(parseEasing);
}

export const parseTimingFunctions = parseTimingFunctionList;
export const parseEasingList = parseTimingFunctionList;
export const parseEasingFunction = parseEasing;
export const createEasing = parseEasing;
