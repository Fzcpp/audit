import { isEasingToken, parseEasing, splitTopLevelWhitespace } from './easing.mjs';

// Color & discrete interpolation for f32 instance fields.
// Pure JS, browser-safe, no Node built-ins, zero allocation on tick() hot path.
//
// Numeric channel convention: RGBA arrays/views hold straight (unpremultiplied)
// sRGB values in [0, 1] (same layout as parseColorAlpha / V_COLOR in typora).
// `mixRgba(a, b, t, out4, premul)` performs linear interpolation on the numeric
// sRGB channel values (CSS Color 4 legacy sRGB interpolation); when `premul` is
// truthy, RGB channels are multiplied by alpha before mixing and un-premultiplied
// afterwards (CSS Color 4 §13: changing to premultiplied form -> linearly
// interpolating each component -> undoing premultiplication).

export const INTERP_LINEAR = 'linear';
export const INTERP_DISCRETE = 'discrete';
export const INTERP_ENUM = 'enum';
export const INTERP_VISIBILITY = 'visibility';
export const INTERP_DISPLAY = 'display';
export const INTERP_INTEGER = 'integer';

/**
 * Linear sRGB numeric interpolation of RGBA into out4 (length >= 4).
 * t === 0 returns a's exact components and t === 1 returns b's exact components
 * (CSS Values 4 §3: p = 0 produces VA and p = 1 produces VB).
 * With premul=true, intermediate RGB is unpremultiplied by interpolated alpha;
 * when interpolated alpha is <= 0 the RGB of a fully transparent pixel is 0
 * (premultiplied zero -> straight zero), avoiding transparent-black fringes.
 */
export function mixRgba(a, b, t, out4, premul = false) {
  if (Number.isNaN(t)) throw new TypeError(`color progress must not be NaN (got ${String(t)})`);
  if (!out4 || out4.length < 4) {
    throw new RangeError('mixRgba: out4 must be an array or TypedArray of length >= 4');
  }
  if (t === 0) {
    out4[0] = a[0];
    out4[1] = a[1];
    out4[2] = a[2];
    out4[3] = a[3];
    return out4;
  }
  if (t === 1) {
    out4[0] = b[0];
    out4[1] = b[1];
    out4[2] = b[2];
    out4[3] = b[3];
    return out4;
  }
  const aA = a[3];
  const bA = b[3];
  const outA = aA + (bA - aA) * t;
  if (premul) {
    const pR = a[0] * aA + (b[0] * bA - a[0] * aA) * t;
    const pG = a[1] * aA + (b[1] * bA - a[1] * aA) * t;
    const pB = a[2] * aA + (b[2] * bA - a[2] * aA) * t;
    if (outA > 0) {
      out4[0] = pR / outA;
      out4[1] = pG / outA;
      out4[2] = pB / outA;
    } else {
      out4[0] = 0;
      out4[1] = 0;
      out4[2] = 0;
    }
  } else {
    out4[0] = a[0] + (b[0] - a[0]) * t;
    out4[1] = a[1] + (b[1] - a[1]) * t;
    out4[2] = a[2] + (b[2] - a[2]) * t;
  }
  out4[3] = outA;
  return out4;
}

/** sRGB [0,1] -> gamma-linear light [0,1] (for callers doing linear-light color mixing). */
export function srgbToLinearLight(c) {
  if (!Number.isFinite(c)) return c;
  if (c < 0) return c / 12.92;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Gamma-linear light [0,1] -> sRGB [0,1]. */
export function linearLightToSrgb(c) {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/**
 * Ordinary CSS discrete interpolation (CSS Values / CSS Transitions 2):
 * `p` is the EASED progress (output of the transition timing function).
 * Returns `a` for p < 0.5 and `b` for p >= 0.5 (including overshoot p < 0 -> a,
 * p >= 1 -> b). Also covers 0/1 enum integer flags when they encode discrete
 * keywords rather than CSS <integer> numbers.
 */
export function mixDiscrete(a, b, p) {
  if (Number.isNaN(p)) throw new TypeError(`discrete progress must not be NaN (got ${String(p)})`);
  return p < 0.5 ? a : b;
}

export const mixEnum = mixDiscrete;

/**
 * CSS `visibility` interpolation (Web Animations 1 "Animation of visibility"):
 * If at least one endpoint is `visible` (encoded non-zero; `0` encodes a
 * non-visible keyword like `hidden`/`collapse`):
 *   - p <= 0 (exact start, or easing undershoot <= 0) -> closer endpoint `from`
 *   - p >= 1 (exact end, or easing overshoot >= 1) -> closer endpoint `to`
 *   - 0 < p < 1 -> the `visible` endpoint value (non-zero)
 * Consequences for 0/1 encoding:
 *   - hidden(0) -> visible(1): p === 0 is 0, then visible (1) for ALL 0 < p <= 1.
 *   - visible(1) -> hidden(0): visible (1) for ALL 0 <= p < 1, jumping to 0 at end.
 * If neither endpoint is `visible`, ordinary discrete animation applies (p < 0.5).
 * This matches WPT web-animations/animation-model/animation-types/property-types.js
 * `visibilityType` including easeInOutBack overshoot/undershoot checks.
 */
export function mixVisibility(fromVal, toVal, p) {
  if (Number.isNaN(p)) throw new TypeError(`visibility progress must not be NaN (got ${String(p)})`);
  const fromVisible = fromVal !== 0;
  const toVisible = toVal !== 0;
  if (fromVisible || toVisible) {
    if (p <= 0) return fromVal;
    if (p >= 1) return toVal;
    return fromVisible ? fromVal : toVal;
  }
  return p < 0.5 ? fromVal : toVal;
}

/**
 * CSS `display` interpolation (CSS Display 4 §2.9 "Animating and Interpolating display"):
 * Encoded as `0` = `none`, non-zero = non-none display code/keyword ID.
 * Between `none` (0) and a non-`none` value, `p` values strictly between 0 and 1
 * map to the non-`none` value; outside (0,1) map to the closer endpoint:
 *   - none(0) -> block(N): none at p <= 0, block for 0 < p <= 1 (immediately rendered on entry).
 *   - block(N) -> none(0): block for 0 <= p < 1 (stays rendered for exit fade-out),
 *     flips to none at p >= 1 (end of transition).
 * Between two non-`none` values (neither is `none`), ordinary discrete p >= 0.5 flip.
 */
export function mixDisplay(fromVal, toVal, p) {
  if (Number.isNaN(p)) throw new TypeError(`display progress must not be NaN (got ${String(p)})`);
  const fromNone = fromVal === 0;
  const toNone = toVal === 0;
  if (fromNone !== toNone) {
    if (p <= 0) return fromVal;
    if (p >= 1) return toVal;
    return fromNone ? toVal : fromVal;
  }
  return p < 0.5 ? fromVal : toVal;
}

/**
 * CSS <integer> interpolation (CSS Values 4 §5.2.1):
 * round((1 - p) * VA + p * VB), with CSS rounding rule "ties round toward +infinity"
 * (e.g. -1.5 -> -1, 1.5 -> 2). JS Math.round implements half toward +infinity.
 * Note: discrete CSS integer ENUM keywords (not numeric <integer> properties) use
 * mixDiscrete (p >= 0.5 flip) instead — pass mode='discrete'/'enum' to interpolateValueByKind.
 */
export function mixCssInteger(fromVal, toVal, p) {
  if (Number.isNaN(p)) throw new TypeError(`integer progress must not be NaN (got ${String(p)})`);
  return Math.round((1 - p) * fromVal + p * toVal);
}

/** Dispatch numeric interpolation by property/kind name. `p` must be eased progress. */
export function interpolateByKind(fromVal, toVal, p, kind = INTERP_LINEAR) {
  switch (kind) {
    case INTERP_LINEAR:
    case 'number':
    case 'float':
      if (Number.isNaN(p)) throw new TypeError(`linear progress must not be NaN (got ${String(p)})`);
      return fromVal + (toVal - fromVal) * p;
    case INTERP_DISCRETE:
    case INTERP_ENUM:
      return mixDiscrete(fromVal, toVal, p);
    case INTERP_VISIBILITY:
      return mixVisibility(fromVal, toVal, p);
    case INTERP_DISPLAY:
      return mixDisplay(fromVal, toVal, p);
    case INTERP_INTEGER:
    case 'css-integer':
      return mixCssInteger(fromVal, toVal, p);
    default:
      throw new RangeError(`Unknown interpolation kind: ${String(kind)}`);
  }
}

export const interpolateDiscrete = interpolateByKind;

/**
 * Kind inference from CSS property name (used when timingSpec does not state kind).
 */
export function inferInterpolationKind(property, fallback = INTERP_LINEAR) {
  if (!property || typeof property !== 'string') return fallback;
  const name = property.trim().toLowerCase();
  if (name === 'visibility') return INTERP_VISIBILITY;
  if (name === 'display') return INTERP_DISPLAY;
  if (name === 'z-index' || name === 'zindex' || name === 'order' || name === 'line-count') return INTERP_INTEGER;
  return fallback;
}

function isTypedArrayView(v) {
  return ArrayBuffer.isView(v) && !(v instanceof DataView);
}

function assertF32View(view) {
  if (!isTypedArrayView(view) || !(view instanceof Float32Array)) {
    throw new TypeError('targetF32View must be a Float32Array');
  }
}

function assertByteOffset(offset, byteLength) {
  if (!Number.isInteger(offset) || offset < 0 || (offset % 4) !== 0) {
    throw new RangeError(`Field byte offset must be a non-negative multiple of 4, got ${offset}`);
  }
  if (offset + 4 > byteLength) {
    throw new RangeError(`Field byte range [${offset}, ${offset + 4}) exceeds view byteLength ${byteLength}`);
  }
}

function readTimingField(spec, names, fallback) {
  for (let i = 0; i < names.length; i += 1) {
    const v = spec[names[i]];
    if (v !== undefined && v !== null) return v;
  }
  return fallback;
}

/**
 * Parse `timingSpec` accepted by startProperty/start into canonical fields.
 * Accepted forms:
 *  - number: duration in ms
 *  - string: easing spec ('ease-in-out', 'cubic-bezier(...)') OR shorthand fragment
 *    containing a time token ('200ms ease-in-out 50ms')
 *  - object / parsed transition item: { duration (ms or '200ms'), delay, easing |
 *    timingFunction | timing | timingSpec, kind | interpolation | property,
 *    transitionBehavior | behavior, allowDiscrete, premul }
 */
export function normalizeTimingSpec(timingSpec, defaults = null) {
  const defDuration = defaults && defaults.duration !== undefined ? defaults.duration : 0;
  const defDelay = defaults && defaults.delay !== undefined ? defaults.delay : 0;
  const defEasing = defaults && defaults.easing !== undefined ? defaults.easing : 'ease';
  let duration = defDuration;
  let delay = defDelay;
  let easingInput = defEasing;
  let kind = defaults && defaults.kind ? defaults.kind : null;
  let premul = defaults && defaults.premul !== undefined ? Boolean(defaults.premul) : true;
  let allowDiscrete = defaults && defaults.allowDiscrete !== undefined ? Boolean(defaults.allowDiscrete) : false;

  if (typeof timingSpec === 'number') {
    if (!Number.isFinite(timingSpec)) throw new RangeError(`duration must be finite, got ${timingSpec}`);
    duration = timingSpec;
  } else if (typeof timingSpec === 'string') {
    const trimmed = timingSpec.replace(/\r\n?/g, '\n').trim();
    if (trimmed === '') {
      easingInput = defEasing;
    } else if (isEasingToken(trimmed)) {
      easingInput = trimmed;
    } else {
      // Shorthand fragment such as 'opacity 200ms cubic-bezier(0.1, 0.2, 0.3, 0.4) -50ms' or '200ms ease-in'.
      const tokens = splitTopLevelWhitespace(trimmed);
      let foundTime = 0;
      let foundTiming = null;
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        const lower = tok.toLowerCase();
        if (parseTimeMsSafe(tok) !== null) {
          const ms = parseTimeMsSafe(tok);
          if (foundTime === 0) duration = ms;
          else if (foundTime === 1) delay = ms;
          foundTime += 1;
          continue;
        }
        if (lower === 'allow-discrete' || lower === 'normal') {
          allowDiscrete = lower === 'allow-discrete';
          continue;
        }
        if (foundTiming === null && isEasingToken(tok)) {
          foundTiming = tok;
          continue;
        }
        if (lower === 'all' || lower === 'none') continue;
        if (!kind) kind = inferInterpolationKind(tok, null);
      }
      if (foundTiming !== null) easingInput = foundTiming;
    }
  } else if (timingSpec && typeof timingSpec === 'object') {
    const d = readTimingField(timingSpec, ['durationMs', 'duration'], defDuration);
    const dl = readTimingField(timingSpec, ['delayMs', 'delay'], defDelay);
    duration = parseTimeMs(d, 'duration');
    delay = parseTimeMs(dl, 'delay');
    easingInput = readTimingField(timingSpec, ['easingFn', 'easing', 'timingFunction', 'timing', 'timingSpec'], defEasing);
    const prop = readTimingField(timingSpec, ['property'], null);
    const explicitKind = readTimingField(timingSpec, ['kind', 'interpolation', 'interpolate'], null);
    kind = explicitKind || (prop ? inferInterpolationKind(prop, null) : kind);
    if (timingSpec.premul !== undefined) premul = Boolean(timingSpec.premul);
    if (timingSpec.premultiplied !== undefined) premul = Boolean(timingSpec.premultiplied);
    const behavior = readTimingField(timingSpec, ['transitionBehavior', 'behavior'], null);
    allowDiscrete = behavior === 'allow-discrete'
      || timingSpec.allowDiscrete === true
      || allowDiscrete;
  } else if (timingSpec !== undefined && timingSpec !== null) {
    throw new TypeError(`Invalid timingSpec: ${String(timingSpec)}`);
  }

  duration = parseTimeMs(duration, 'duration');
  delay = parseTimeMs(delay, 'delay');
  if (duration < 0) {
    // CSS transition-duration negative is invalid; timeline parsing rejects it, direct API clamps to 0 or throws?
    // Spec §2.2: negative duration renders declaration invalid -> throw RangeError for explicit API misuse.
    throw new RangeError(`transition duration must be >= 0, got ${duration}`);
  }
  const easingFn = easingInput && typeof easingInput === 'function'
    ? easingInput
    : parseEasing(easingInput === undefined || easingInput === '' ? 'ease' : easingInput);
  return {
    duration,
    delay,
    easingFn,
    kind: kind || INTERP_LINEAR,
    premul,
    allowDiscrete,
  };
}

function parseTimeMsSafe(tok) {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(ms|s)$/i.exec(String(tok).trim());
  if (!m) return null;
  return Number(m[1]) * (m[2].toLowerCase() === 's' ? 1000 : 1);
}

export function parseTimeMs(value, label = 'time') {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(`${label} must be a finite number, got ${value}`);
    return value;
  }
  if (typeof value === 'string') {
    const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(ms|s)?\s*$/i.exec(value);
    if (m) {
      const n = Number(m[1]);
      const unit = (m[2] || 'ms').toLowerCase();
      const ms = unit === 's' ? n * 1000 : n;
      if (!Number.isFinite(ms)) throw new RangeError(`${label} must be a finite number, got ${value}`);
      return ms;
    }
  }
  throw new TypeError(`Invalid CSS ${label}: ${String(value)}`);
}

function linearIdentity(t) {
  return t;
}

function computeLinearOrDiscrete(track, p, localMs) {
  switch (track.kind) {
    case INTERP_LINEAR:
    case 'number':
    case 'float':
      if (Number.isNaN(p)) throw new TypeError(`linear progress must not be NaN (got ${String(p)})`);
      if (localMs < 0) return track.fromVal;
      if (localMs >= track.duration) return track.toVal;
      return track.fromVal + (track.toVal - track.fromVal) * p;
    case INTERP_VISIBILITY:
      return mixVisibility(track.fromVal, track.toVal, p);
    case INTERP_DISPLAY:
      return mixDisplay(track.fromVal, track.toVal, p);
    case INTERP_INTEGER:
    case 'css-integer':
      return mixCssInteger(track.fromVal, track.toVal, p);
    case INTERP_DISCRETE:
    case INTERP_ENUM:
    default:
      return mixDiscrete(track.fromVal, track.toVal, p);
  }
}

/**
 * Scalar f32 transition track: occupies 4 bytes [byteOffset, byteOffset + 4) in `view`.
 * Timeline (CSS Transitions 1 §4):
 *   local = nowMs - (startTime + delay)
 *   - duration <= 0: fromVal while local < 0 (positive delay respected), toVal once local >= 0.
 *   - local < 0 (strictly before start time, i.e. during positive delay): hold `fromVal`;
 *     at local == 0 the active phase begins, so jump-start/bump easings already read
 *     as their jumped easing(0) value (CSS Easing 1 §2.3.1).
 *     With negative delay, local = -delay > 0 at nowMs = startTime -> pre-advanced immediately.
 *   - local >= duration: exact `toVal` (no easing overshoot residue at completion).
 *   - else: ease(local / duration) -> property interpolation rule for `kind`.
 */
export class TransitionTrack {
  constructor() {
    this.active = false;
    this.isColor = false;
    this.view = null;
    this.byteOffset = 0;
    this.byteLength = 4;
    this.laneCount = 1;
    this.floatIndex = 0;
    this.fromVal = 0;
    this.toVal = 0;
    this.currentVal = 0;
    this.reportedValue = 0;
    this.startTime = 0;
    this.delay = 0;
    this.duration = 0;
    this.endTime = 0;
    this.easingFn = linearIdentity;
    this.kind = INTERP_LINEAR;
    this.premul = true;
    this.finished = false;
    this.dirtyRange = [0, 0];
  }

  valueAt(nowMs) {
    if (!Number.isFinite(nowMs)) throw new RangeError(`nowMs must be finite, got ${nowMs}`);
    const local = nowMs - (this.startTime + this.delay);
    if (this.duration <= 0) return local < 0 ? this.fromVal : this.toVal;
    if (local < 0) return this.fromVal;
    if (local >= this.duration) return this.toVal;
    return computeLinearOrDiscrete(this, this.easingFn(local / this.duration), local);
  }

  /**
   * Advance to `nowMs`; writes `view` and returns true when the value differs from
   * `reportedValue` (the value last reported through a dirty range). Tracking
   * `reportedValue` separately from `view` ensures that writes performed during
   * `configure` / interruption never mask a dirty report on the next `step`/`tick`.
   */
  advance(nowMs) {
    const value = this.valueAt(nowMs);
    this.currentVal = value;
    this.finished = nowMs - (this.startTime + this.delay) >= this.duration;
    this.view[this.floatIndex] = value;
    const changed = !sameFloat(this.reportedValue, value);
    this.reportedValue = value;
    this.dirtyRange[0] = this.byteOffset;
    this.dirtyRange[1] = this.byteOffset + 4;
    return changed;
  }

  /** Read current interpolated value at `nowMs` into `out` starting at `outIndex` (for overlapping retargets). */
  sampleInto(out, outIndex, nowMs) {
    out[outIndex] = this.valueAt(nowMs);
  }

  /**
   * Configure (or retarget) this track. Writes the initial value into `view` for
   * synchronous readers, but NEVER touches `reportedValue`: that field holds the
   * value last reported via a dirty range from `step()`/`tick()`, so the next
   * `step(nowMs)` / `tick(nowMs)` still detects the delta from the GPU mirror.
   */
  configure(view, byteOffset, fromVal, toVal, timing, nowMs) {
    if (typeof fromVal !== 'number' || !Number.isFinite(fromVal)) {
      throw new TypeError(`transition fromVal must be a finite number, got ${fromVal}`);
    }
    if (typeof toVal !== 'number' || !Number.isFinite(toVal)) {
      throw new TypeError(`transition toVal must be a finite number, got ${toVal}`);
    }
    if (!Number.isFinite(nowMs)) throw new RangeError(`nowMs must be finite, got ${nowMs}`);
    if (!Number.isFinite(timing.duration) || !Number.isFinite(timing.delay)) {
      throw new RangeError(`transition duration/delay must be finite, got duration=${timing.duration} delay=${timing.delay}`);
    }
    this.view = view;
    this.byteOffset = byteOffset;
    this.byteLength = 4;
    this.laneCount = 1;
    this.floatIndex = byteOffset >>> 2;
    this.fromVal = fromVal;
    this.toVal = toVal;
    this.duration = timing.duration;
    this.delay = timing.delay;
    this.startTime = nowMs;
    this.endTime = nowMs + timing.delay + timing.duration;
    this.easingFn = timing.easingFn || linearIdentity;
    this.kind = timing.kind || INTERP_LINEAR;
    this.premul = timing.premul !== false;
    this.dirtyRange[0] = byteOffset;
    this.dirtyRange[1] = byteOffset + 4;
    const initial = this.valueAt(nowMs);
    this.currentVal = initial;
    view[this.floatIndex] = initial;
    this.finished = nowMs - (nowMs + this.delay) >= this.duration;
    this.active = !this.finished;
    return this;
  }
}

/**
 * RGBA color transition track: occupies 4 consecutive f32 lanes (16 bytes)
 * [byteOffset, byteOffset + 16). Writes straight sRGB RGBA into `view`.
 * `premul = true` mixes in premultiplied-alpha space and un-premultiplies
 * (prevents dark/hue fringes when transitioning from/to transparent colors);
 * `premul = false` mixes RGBA channels directly (linear sRGB numeric interpolation).
 * Interruption samples the current straight RGBA at `nowMs` so there is no hue jump.
 */
export class ColorTransitionTrack {
  constructor() {
    this.active = false;
    this.isColor = true;
    this.view = null;
    this.byteOffset = 0;
    this.byteLength = 16;
    this.laneCount = 4;
    this.floatIndex = 0;
    this.from = new Float32Array(4);
    this.to = new Float32Array(4);
    this.current = new Float32Array(4);
    this.reported = new Float32Array(4);
    this.scratch = new Float32Array(4);
    this.startTime = 0;
    this.delay = 0;
    this.duration = 0;
    this.endTime = 0;
    this.easingFn = linearIdentity;
    this.premul = true;
    this.finished = false;
    this.dirtyRange = [0, 0];
  }

  sampleAt(nowMs, out4) {
    if (!Number.isFinite(nowMs)) throw new RangeError(`nowMs must be finite, got ${nowMs}`);
    const local = nowMs - (this.startTime + this.delay);
    if (this.duration <= 0) {
      return mixRgba(this.from, this.to, local < 0 ? 0 : 1, out4, this.premul);
    }
    if (local < 0) {
      out4[0] = this.from[0];
      out4[1] = this.from[1];
      out4[2] = this.from[2];
      out4[3] = this.from[3];
      return out4;
    }
    if (local >= this.duration) {
      out4[0] = this.to[0];
      out4[1] = this.to[1];
      out4[2] = this.to[2];
      out4[3] = this.to[3];
      return out4;
    }
    const t = this.easingFn(local / this.duration);
    return mixRgba(this.from, this.to, t, out4, this.premul);
  }

  sampleInto(out, outIndex, nowMs) {
    this.sampleAt(nowMs, this.scratch);
    out[outIndex] = this.scratch[0];
    out[outIndex + 1] = this.scratch[1];
    out[outIndex + 2] = this.scratch[2];
    out[outIndex + 3] = this.scratch[3];
  }

  advance(nowMs) {
    this.sampleAt(nowMs, this.current);
    this.finished = nowMs - (this.startTime + this.delay) >= this.duration;
    const idx = this.floatIndex;
    const v = this.view;
    const c0 = this.current[0];
    const c1 = this.current[1];
    const c2 = this.current[2];
    const c3 = this.current[3];
    v[idx] = c0;
    v[idx + 1] = c1;
    v[idx + 2] = c2;
    v[idx + 3] = c3;
    const r = this.reported;
    const changed = !(sameFloat(r[0], c0) && sameFloat(r[1], c1) && sameFloat(r[2], c2) && sameFloat(r[3], c3));
    r[0] = c0;
    r[1] = c1;
    r[2] = c2;
    r[3] = c3;
    this.dirtyRange[0] = this.byteOffset;
    this.dirtyRange[1] = this.byteOffset + 16;
    return changed;
  }

  configure(view, byteOffset, from4, to4, timing, nowMs) {
    if (!Number.isFinite(nowMs)) throw new RangeError(`nowMs must be finite, got ${nowMs}`);
    if (!Number.isFinite(timing.duration) || !Number.isFinite(timing.delay)) {
      throw new RangeError(`transition duration/delay must be finite, got duration=${timing.duration} delay=${timing.delay}`);
    }
    // Validate all eight channels before mutating any track state, so a rejected
    // retarget leaves the previous transition (and the target view) untouched.
    for (let i = 0; i < 4; i += 1) {
      const a = from4 ? from4[i] : undefined;
      const b = to4 ? to4[i] : undefined;
      if (typeof a !== 'number' || !Number.isFinite(a) || typeof b !== 'number' || !Number.isFinite(b)) {
        throw new TypeError('Color endpoints must be finite numbers');
      }
    }
    for (let i = 0; i < 4; i += 1) {
      this.from[i] = from4[i];
      this.to[i] = to4[i];
    }
    this.view = view;
    this.byteOffset = byteOffset;
    this.byteLength = 16;
    this.laneCount = 4;
    this.floatIndex = byteOffset >>> 2;
    this.duration = timing.duration;
    this.delay = timing.delay;
    this.startTime = nowMs;
    this.endTime = nowMs + timing.delay + timing.duration;
    this.easingFn = timing.easingFn || linearIdentity;
    this.premul = timing.premul !== false;
    this.dirtyRange[0] = byteOffset;
    this.dirtyRange[1] = byteOffset + 16;
    this.sampleAt(nowMs, this.current);
    const idx = this.floatIndex;
    view[idx] = this.current[0];
    view[idx + 1] = this.current[1];
    view[idx + 2] = this.current[2];
    view[idx + 3] = this.current[3];
    this.finished = nowMs - (nowMs + this.delay) >= this.duration;
    this.active = !this.finished;
    return this;
  }
}

function sameFloat(a, b) {
  return a === b || (a === 0 && b === 0);
}

/**
 * DirtySpanCollector: preallocated accumulator of (view, byteStart, byteEnd) dirty spans.
 * - Overlapping/adjacent spans on the same view merge automatically (100 duration:0 writes
 *   to one field collapse to a single [offset, offset+4) span).
 * - Stores primitive byte offsets + view references, NEVER track object references, so
 *   retiring/reusing a TransitionTrack back into a pool cannot corrupt queued dirty spans.
 * - Sorts and merges by (view, start, end) on emit using preallocated index/rank arrays.
 */
export class DirtySpanCollector {
  constructor(initialCapacity = 32) {
    const cap = Math.max(16, initialCapacity | 0);
    this._views = new Array(cap).fill(null);
    this._starts = new Array(cap).fill(0);
    this._ends = new Array(cap).fill(0);
    this._ranks = new Int32Array(cap);
    this._order = new Int32Array(cap);
    this._count = 0;
  }

  get count() {
    return this._count;
  }

  reset() {
    for (let i = 0; i < this._count; i += 1) this._views[i] = null;
    this._count = 0;
  }

  _grow() {
    const nextCap = this._views.length * 2;
    const nv = new Array(nextCap).fill(null);
    const ns = new Array(nextCap).fill(0);
    const ne = new Array(nextCap).fill(0);
    for (let i = 0; i < this._count; i += 1) {
      nv[i] = this._views[i];
      ns[i] = this._starts[i];
      ne[i] = this._ends[i];
    }
    this._views = nv;
    this._starts = ns;
    this._ends = ne;
    this._ranks = new Int32Array(nextCap);
    this._order = new Int32Array(nextCap);
  }

  /** Reserve capacity so subsequent adds do not allocate up to `needed` spans. */
  ensureCapacity(needed) {
    while (needed > this._views.length) this._grow();
  }

  add(view, start, end) {
    if (end <= start) return;
    // Fast-path tail merge when appending sequential/overlapping spans on the same view.
    if (this._count > 0) {
      const last = this._count - 1;
      if (this._views[last] === view) {
        const ls = this._starts[last];
        const le = this._ends[last];
        if (start <= le && end >= ls) {
          if (end > le) this._ends[last] = end;
          if (start < ls) this._starts[last] = start;
          return;
        }
      }
    }
    if (this._count >= this._views.length) this._grow();
    const i = this._count;
    this._views[i] = view;
    this._starts[i] = start;
    this._ends[i] = end;
    this._count = i + 1;
  }

  /**
   * Sort and merge accumulated spans by (view, start, end) into preallocated tuplePool
   * slots; returns the number of merged ranges and populates `outViews[0..mergedCount-1]`.
   * Tuples in `tuplePool[0..mergedCount-1]` are updated in place (reused, not allocated).
   */
  mergeInto(tuplePool, outViews) {
    const n = this._count;
    if (n === 0) {
      this._mergedCount = 0;
      return 0;
    }
    // Compact view-group rank assignment (ranks travel with spans during insertion sort).
    const views = this._views;
    const ranks = this._ranks;
    let groupCount = 0;
    for (let i = 0; i < n; i += 1) {
      const v = views[i];
      let found = -1;
      for (let g = 0; g < i; g += 1) {
        if (views[g] === v) { found = ranks[g]; break; }
      }
      if (found < 0) found = groupCount++;
      ranks[i] = found;
    }
    // Insertion sort indices by (rank, start, end) — stable, zero allocation.
    const order = this._order;
    const starts = this._starts;
    const ends = this._ends;
    for (let i = 0; i < n; i += 1) order[i] = i;
    for (let i = 1; i < n; i += 1) {
      const key = order[i];
      const kr = ranks[key];
      const ks = starts[key];
      const ke = ends[key];
      let j = i - 1;
      while (j >= 0) {
        const pj = order[j];
        const pr = ranks[pj];
        if (pr < kr || (pr === kr && (starts[pj] < ks || (starts[pj] === ks && ends[pj] <= ke)))) break;
        order[j + 1] = pj;
        j -= 1;
      }
      order[j + 1] = key;
    }

    let outCount = 0;
    let open = false;
    let curView = null;
    let curStart = 0;
    let curEnd = 0;
    for (let k = 0; k < n; k += 1) {
      const idx = order[k];
      const v = views[idx];
      const s = starts[idx];
      const e = ends[idx];
      if (!open) {
        curView = v;
        curStart = s;
        curEnd = e;
        open = true;
        continue;
      }
      if (v === curView && s <= curEnd) {
        if (e > curEnd) curEnd = e;
      } else {
        const t = tuplePool[outCount];
        t[0] = curStart;
        t[1] = curEnd;
        outViews[outCount] = curView;
        outCount += 1;
        curView = v;
        curStart = s;
        curEnd = e;
      }
    }
    if (open) {
      const t = tuplePool[outCount];
      t[0] = curStart;
      t[1] = curEnd;
      outViews[outCount] = curView;
      outCount += 1;
    }
    return outCount;
  }
}
function validateTarget(view, byteOffset, spanBytes = 4) {
  assertF32View(view);
  assertByteOffset(byteOffset, view.byteLength);
  if (!Number.isInteger(spanBytes) || spanBytes <= 0 || (spanBytes % 4) !== 0 || byteOffset + spanBytes > view.byteLength) {
    throw new RangeError(`Invalid target span [${byteOffset}, ${byteOffset + spanBytes}) for view byteLength ${view.byteLength}`);
  }
}

function isRgbaValue(v) {
  return v !== null && typeof v === 'object' && typeof v.length === 'number' && v.length >= 4;
}

/**
 * TransitionManager: manages active f32 field / RGBA color transitions keyed by
 * (targetF32View object identity, byteOffsetInF32).
 *
 *   startProperty(targetF32View, byteOffsetInF32, fromVal, toVal, timingSpec, nowMs, opts?)
 *   tick(nowMs, dirtySink?) -> Int32Array (SAME preallocated reference every call)
 *
 * `tick` returns `dirtyBuffer` (`Int32Array`) laid out as [start0, end0, start1, end1, ...].
 * Only the first `dirtyCount * 2` elements are meaningful; byte offsets are local to
 * each targetF32View (matching `byteOffsetInF32`) and half-open `[start, end)`.
 * Zero-allocation consumption options:
 *   - `const buf = mgr.tick(now)` + `mgr.dirtyCount` loop (zero allocations)
 *   - `mgr.dirtyList` (`length === mgr.dirtyCount`, each entry is a track-reused `[s,e]` array)
 *   - pass `dirtySink` to `tick(nowMs, dirtySink)`: a function `(start, end, track)`,
 *     a `DirtyTracker` (`addFieldRange(start, end)` — note DirtyTracker itself pushes
 *     new tuples, so for strict 0-allocation tests use the function/buffer modes), or an
 *     array receiving track-reused `[start, end]` tuples.
 */
export class TransitionManager {
  constructor(options = {}) {
    const capacity = Number.isInteger(options.capacity) && options.capacity > 0 ? options.capacity : 64;
    this._dirtyCapacity = Math.max(capacity, 16);
    this.dirtyBuffer = new Int32Array(this._dirtyCapacity * 2);
    this.dirtyList = new Array(this._dirtyCapacity).fill(null);
    this.dirtyViews = new Array(this._dirtyCapacity).fill(null);
    this._tuplePool = new Array(this._dirtyCapacity);
    for (let i = 0; i < this._dirtyCapacity; i += 1) this._tuplePool[i] = [0, 0];
    this._active = new Array(this._dirtyCapacity).fill(null);
    this._freeScalar = [];
    this._freeColor = [];
    this._byView = new Map();
    this._scratchStart = new Float32Array(16);
    this._activeCount = 0;
    this.dirtyCount = 0;
    this.lastNowMs = null;
    this.clock = typeof options.clock === 'function' ? options.clock : null;
    this._pendingSpans = new DirtySpanCollector(this._dirtyCapacity);
    this._collectSpans = new DirtySpanCollector(this._dirtyCapacity);
    this._retireScratch = [];
    this._scratchColor = new Float32Array(4);
  }

  get activeCount() {
    return this._activeCount;
  }

  _ensureDirtyCapacity(needed) {
    if (needed <= this._dirtyCapacity) return;
    let nextCap = this._dirtyCapacity * 2;
    while (nextCap < needed) nextCap *= 2;
    const nextBuf = new Int32Array(nextCap * 2);
    nextBuf.set(this.dirtyBuffer);
    this.dirtyBuffer = nextBuf;
    const nextList = new Array(nextCap).fill(null);
    for (let i = 0; i < this._dirtyCapacity; i += 1) nextList[i] = this.dirtyList[i];
    this.dirtyList = nextList;
    const nextViews = new Array(nextCap).fill(null);
    this.dirtyViews = nextViews;
    const nextPool = new Array(nextCap);
    for (let i = 0; i < nextCap; i += 1) nextPool[i] = i < this._dirtyCapacity ? this._tuplePool[i] : [0, 0];
    this._tuplePool = nextPool;
    this._dirtyCapacity = nextCap;
  }

  _ensureCapacity(neededActive) {
    if (neededActive > this._active.length) {
      const nextCap = Math.max(neededActive, this._active.length * 2, 16);
      const nextActive = new Array(nextCap).fill(null);
      for (let i = 0; i < this._activeCount; i += 1) nextActive[i] = this._active[i];
      this._active = nextActive;
    }
    // Ensure dirty output buffers can hold all active tracks plus all pending immediate-write spans.
    this._ensureDirtyCapacity(this._activeCount + this._pendingSpans.count + Math.max(1, neededActive - this._activeCount));
  }

  _lookupTrack(view, byteOffset) {
    const inner = this._byView.get(view);
    return inner ? (inner.get(byteOffset) || null) : null;
  }

  _indexTrack(track) {
    let inner = this._byView.get(track.view);
    if (!inner) {
      inner = new Map();
      this._byView.set(track.view, inner);
    }
    inner.set(track.byteOffset, track);
  }

  _unindexTrack(track) {
    const inner = this._byView.get(track.view);
    if (inner && inner.get(track.byteOffset) === track) {
      inner.delete(track.byteOffset);
      if (inner.size === 0) this._byView.delete(track.view);
    }
  }

  getTrack(targetF32View, byteOffsetInF32) {
    return this._lookupTrack(targetF32View, byteOffsetInF32);
  }

  /** Current interpolated value for a scalar f32 lane at `nowMs`. */
  currentValue(targetF32View, byteOffsetInF32, nowMs) {
    validateTarget(targetF32View, byteOffsetInF32, 4);
    const time = nowMs !== undefined ? nowMs : this._resolveNow(undefined);
    const track = this._lookupTrack(targetF32View, byteOffsetInF32);
    if (track && track.active && !track.isColor) return track.valueAt(time);
    return targetF32View[byteOffsetInF32 >>> 2];
  }

  /** Sample current interpolated RGBA of a color track into out4. */
  sampleColor(targetF32View, byteOffsetInF32, nowMs, out4) {
    const track = this._lookupTrack(targetF32View, byteOffsetInF32);
    const time = nowMs !== undefined ? nowMs : this._resolveNow(undefined);
    if (track && track.active && track.isColor) {
      track.sampleAt(time, out4);
      return out4;
    }
    const idx = byteOffsetInF32 >>> 2;
    out4[0] = targetF32View[idx];
    out4[1] = targetF32View[idx + 1];
    out4[2] = targetF32View[idx + 2];
    out4[3] = targetF32View[idx + 3];
    return out4;
  }

  _resolveNow(nowMs) {
    if (nowMs !== undefined && nowMs !== null) {
      if (!Number.isFinite(nowMs)) throw new RangeError(`nowMs must be finite, got ${nowMs}`);
      this.lastNowMs = nowMs;
      return nowMs;
    }
    if (this.clock) {
      const t = this.clock();
      if (!Number.isFinite(t)) throw new RangeError(`clock() must return a finite number, got ${t}`);
      this.lastNowMs = t;
      return t;
    }
    return this.lastNowMs !== null ? this.lastNowMs : 0;
  }

  _defaultsFrom(options) {
    if (!options) return null;
    return {
      duration: options.duration,
      delay: options.delay,
      easing: options.easing || options.timingFunction,
      kind: options.kind || options.interpolation,
      premul: options.premul !== undefined ? options.premul : options.premultiplied,
      allowDiscrete: options.allowDiscrete,
    };
  }

  /**
   * Start or retarget a transition on `(targetF32View, byteOffsetInF32)`.
   * Overloads:
   *   startProperty(view, byteOffset, fromVal, toVal, timingSpec, nowMs, opts?)
   *   startProperty(view, byteOffset, toVal, timingSpec, nowMs, opts?)        (fromVal = current lane)
   * `fromVal`/`toVal` may each be a 4-channel array/TypedArray (RGBA color mode).
   */
  startProperty(targetF32View, byteOffsetInF32, fromVal, toVal, timingSpec, nowMs, opts) {
    let spec = timingSpec;
    let targetVal = toVal;
    let startVal = fromVal;
    let timeArg = nowMs;
    let options = opts;

    // 5-arg overload: startProperty(view, offset, toVal, timingSpec, nowMs[, opts]).
    // Standard 6-arg signature is (view, offset, fromVal, toVal, timingSpec, nowMs).
    const toValIsSpec = typeof toVal === 'string'
      || typeof toVal === 'function'
      || (toVal !== null && typeof toVal === 'object' && !isRgbaValue(toVal));
    const nowMsIsOptsObj = nowMs !== null && typeof nowMs === 'object';
    if (toValIsSpec || nowMsIsOptsObj || (arguments.length === 5 && typeof timingSpec === 'number')) {
      if (nowMsIsOptsObj) {
        options = nowMs;
        timeArg = timingSpec;
      } else {
        options = opts;
        timeArg = typeof nowMs === 'number' ? nowMs : timingSpec;
      }
      spec = toVal;
      targetVal = fromVal;
      startVal = undefined;
    }

    const colorMode = isRgbaValue(targetVal) || isRgbaValue(startVal);
    validateTarget(targetF32View, byteOffsetInF32, colorMode ? 16 : 4);
    if (colorMode) {
      return this._startColor(targetF32View, byteOffsetInF32, startVal, targetVal, spec, timeArg, options);
    }
    return this._startScalar(targetF32View, byteOffsetInF32, startVal, targetVal, spec, timeArg, options);
  }

  _materializeCurrentRange(view, byteOffset, bytes, time) {
    const laneCount = bytes >>> 2;
    for (let l = 0; l < laneCount; l += 1) this._scratchStart[l] = view[(byteOffset >>> 2) + l];
    const inner = this._byView.get(view);
    if (inner) {
      const endByte = byteOffset + bytes;
      for (const tr of inner.values()) {
        if (!tr || !tr.active) continue;
        if (tr.byteOffset >= endByte || tr.byteOffset + tr.byteLength <= byteOffset) continue;
        if (tr.isColor) {
          tr.sampleAt(time, this._scratchColor);
          for (let k = 0; k < 4; k += 1) {
            const dstByte = tr.byteOffset + k * 4 - byteOffset;
            if (dstByte >= 0 && dstByte < bytes) this._scratchStart[dstByte >>> 2] = this._scratchColor[k];
          }
        } else {
          const dstByte = tr.byteOffset - byteOffset;
          if (dstByte >= 0 && dstByte < bytes) this._scratchStart[dstByte >>> 2] = tr.valueAt(time);
        }
      }
    }
    let touched = false;
    for (let l = 0; l < laneCount; l += 1) {
      const pos = (byteOffset >>> 2) + l;
      const next = this._scratchStart[l];
      if (!sameFloat(view[pos], next)) touched = true;
      view[pos] = next;
    }
    if (touched) {
      this._pendingSpans.add(view, byteOffset, byteOffset + bytes);
      this._ensureCapacity(this._activeCount);
    }
  }

  _retireRange(view, byteOffset, bytes) {
    const inner = this._byView.get(view);
    if (!inner || inner.size === 0) return;
    this._retireScratch.length = 0;
    for (const tr of inner.values()) {
      if (!tr || !tr.active) continue;
      if (tr.byteOffset < byteOffset + bytes && tr.byteOffset + tr.byteLength > byteOffset) {
        this._retireScratch.push(tr);
      }
    }
    for (let i = 0; i < this._retireScratch.length; i += 1) {
      this._retireActive(this._retireScratch[i]);
    }
    this._retireScratch.length = 0;
  }

  _startScalar(view, byteOffset, fromVal, toVal, timingSpec, nowMs, options) {
    if (typeof toVal !== 'number' || !Number.isFinite(toVal)) {
      throw new TypeError(`transition toVal must be a finite number, got ${toVal}`);
    }
    const time = this._resolveNow(nowMs);
    const timing = normalizeTimingSpec(timingSpec, this._defaultsFrom(options));
    const forceRestart = Boolean(options && (options.forceRestart === true || options.restart === true))
      || Boolean(timingSpec && typeof timingSpec === 'object' && timingSpec.restart === true);
    const forceUseFromVal = Boolean(options && (options.useFromVal === true || options.fromCurrent === false));
    const restartIfSame = Boolean(options && options.restartIfSame === true);

    const existing = this._lookupTrack(view, byteOffset);
    if (existing && existing.active && !existing.isColor && !forceRestart && !restartIfSame && existing.toVal === toVal) {
      // CSS Transitions 1 §3: writing the same end value does not restart a running transition.
      return existing;
    }

    const hadActive = existing !== null && existing.active && !existing.isColor;
    // Validate the effective fromVal before retiring the running transition, so a
    // rejected (re)start cannot kill it or leak a pooled track. On the interrupt
    // path the fromVal argument is ignored by design (resume from current
    // interpolation), so it is only validated on fresh starts — and when forced
    // via useFromVal, where it becomes the effective start even mid-flight.
    if ((forceUseFromVal || !hadActive) && fromVal !== undefined && fromVal !== null
      && (typeof fromVal !== 'number' || !Number.isFinite(fromVal))) {
      throw new TypeError(`transition fromVal must be a finite number, got ${fromVal}`);
    }

    this._materializeCurrentRange(view, byteOffset, 4, time);
    const currentAtTime = view[byteOffset >>> 2];
    this._retireRange(view, byteOffset, 4);

    let startFrom;
    if (forceUseFromVal) {
      startFrom = fromVal === undefined || fromVal === null ? currentAtTime : fromVal;
    } else if (hadActive) {
      // Interrupted transition always continues from current interpolated value.
      startFrom = currentAtTime;
    } else {
      startFrom = fromVal === undefined || fromVal === null ? currentAtTime : fromVal;
    }

    const track = this._acquireScalarTrack();
    track.reportedValue = view[byteOffset >>> 2];
    try {
      track.configure(view, byteOffset, startFrom, toVal, timing, time);
    } catch (err) {
      this._releaseToPool(track);
      throw err;
    }
    return this._commitNewTrack(track);
  }

  _startColor(view, byteOffset, fromVal, toVal, timingSpec, nowMs, options) {
    if (!isRgbaValue(toVal)) {
      throw new TypeError('RGBA color transition requires toVal to be a 4-channel array/TypedArray');
    }
    const time = this._resolveNow(nowMs);
    const timing = normalizeTimingSpec(timingSpec, this._defaultsFrom(options));
    if (options && options.premultiplied !== undefined) timing.premul = Boolean(options.premultiplied);
    if (options && options.premul !== undefined) timing.premul = Boolean(options.premul);
    const forceRestart = Boolean(options && (options.forceRestart === true || options.restart === true));
    const restartIfSame = Boolean(options && options.restartIfSame === true);
    const forceUseFromVal = Boolean(options && (options.useFromVal === true || options.fromCurrent === false));

    const existing = this._lookupTrack(view, byteOffset);
    if (existing && existing.active && existing.isColor && !forceRestart && !restartIfSame) {
      let same = true;
      for (let i = 0; i < 4; i += 1) {
        if (existing.to[i] !== toVal[i]) { same = false; break; }
      }
      if (same) return existing;
    }
    // Validate endpoints before materializing/retiring the running transition, so a
    // rejected retarget (NaN/Infinity channel, invalid explicit fromVal) cannot kill it.
    for (let i = 0; i < 4; i += 1) {
      const b = toVal[i];
      if (typeof b !== 'number' || !Number.isFinite(b)) {
        throw new TypeError('Color endpoints must be finite numbers');
      }
    }
    if ((forceUseFromVal || (!existing || !existing.active)) && isRgbaValue(fromVal)) {
      for (let i = 0; i < 4; i += 1) {
        const a = fromVal[i];
        if (typeof a !== 'number' || !Number.isFinite(a)) {
          throw new TypeError('Color endpoints must be finite numbers');
        }
      }
    }

    this._materializeCurrentRange(view, byteOffset, 16, time);
    if ((forceUseFromVal || (!existing || !existing.active)) && isRgbaValue(fromVal)) {
      for (let i = 0; i < 4; i += 1) this._scratchColor[i] = fromVal[i];
    } else {
      for (let i = 0; i < 4; i += 1) this._scratchColor[i] = view[(byteOffset >>> 2) + i];
    }
    this._retireRange(view, byteOffset, 16);

    const track = this._acquireColorTrack();
    for (let i = 0; i < 4; i += 1) track.reported[i] = view[(byteOffset >>> 2) + i];
    try {
      track.configure(view, byteOffset, this._scratchColor, toVal, timing, time);
    } catch (err) {
      this._releaseToPool(track);
      throw err;
    }
    return this._commitNewTrack(track);
  }

  _commitNewTrack(track) {
    this._ensureCapacity(this._activeCount + 1);
    if (track.finished) {
      // Already at exact end value: record its span in pending dirty collector and
      // return the track to its pool IMMEDIATELY (never holds up slots, never leaks pool objects).
      this._pendingSpans.add(track.view, track.byteOffset, track.byteOffset + track.byteLength);
      this._releaseToPool(track);
      return track;
    }
    track._activeSlot = this._activeCount;
    this._active[this._activeCount] = track;
    this._activeCount += 1;
    this._indexTrack(track);
    return track;
  }

  _acquireScalarTrack() {
    if (this._freeScalar.length > 0) {
      const t = this._freeScalar.pop();
      t._inPool = false;
      return t;
    }
    const t = new TransitionTrack();
    t._inPool = false;
    t._activeSlot = -1;
    return t;
  }

  _acquireColorTrack() {
    if (this._freeColor.length > 0) {
      const t = this._freeColor.pop();
      t._inPool = false;
      return t;
    }
    const t = new ColorTransitionTrack();
    t._inPool = false;
    t._activeSlot = -1;
    return t;
  }

  _releaseToPool(track) {
    track.active = false;
    track.view = null;
    track.finished = false;
    track._activeSlot = -1;
    if (track._inPool) return;
    track._inPool = true;
    if (track.isColor) this._freeColor.push(track);
    else this._freeScalar.push(track);
  }

  _retireActive(track) {
    this._unindexTrack(track);
    this._removeActive(track);
    this._releaseToPool(track);
  }

  _removeActive(track) {
    const slot = track._activeSlot;
    if (slot !== undefined && slot >= 0 && slot < this._activeCount && this._active[slot] === track) {
      const last = this._activeCount - 1;
      const moved = this._active[last];
      this._active[slot] = moved;
      if (moved) moved._activeSlot = slot;
      this._active[last] = null;
      this._activeCount = last;
      track._activeSlot = -1;
    }
  }

  cancelProperty(targetF32View, byteOffsetInF32) {
    const track = this._lookupTrack(targetF32View, byteOffsetInF32);
    if (!track || !track.active) return false;
    this._retireActive(track);
    return true;
  }

  cancelView(targetF32View) {
    let cancelled = 0;
    for (let i = this._activeCount - 1; i >= 0; i -= 1) {
      const track = this._active[i];
      if (track.view === targetF32View) {
        this._retireActive(track);
        cancelled += 1;
      }
    }
    return cancelled;
  }

  finishAll() {
    // Advance all active tracks to their exact end values and record dirty spans so the
    // next tick() emits them to GPU upload consumers (never writes silently).
    for (let i = this._activeCount - 1; i >= 0; i -= 1) {
      const track = this._active[i];
      const endAt = track.startTime + track.delay + Math.max(0, track.duration) + 1;
      track.advance(endAt);
      track.view[track.floatIndex] = track.toVal;
      if (track.isColor) track.view.set(track.to, track.floatIndex);
      track.currentVal = track.toVal;
      if (track.isColor) track.current.set(track.to);
      this._pendingSpans.add(track.view, track.byteOffset, track.byteOffset + track.byteLength);
      this._retireActive(track);
    }
    this._ensureDirtyCapacity(Math.max(1, this._activeCount + this._pendingSpans.count));
  }

  clear() {
    for (let i = this._activeCount - 1; i >= 0; i -= 1) {
      const track = this._active[i];
      this._active[i] = null;
      if (track) this._releaseToPool(track);
    }
    this._activeCount = 0;
    this._byView.clear();
    // Pending immediate-write spans are cancelled without dropping track references
    // (all tracks already returned to pool above -> no pool leak).
    this._pendingSpans.reset();
    this._collectSpans.reset();
    for (let i = 0; i < this._dirtyCapacity; i += 1) this.dirtyViews[i] = null;
    this.dirtyCount = 0;
  }

  /**
   * Advance active tracks and flush pending immediate writes into `dirtyBuffer` (`Int32Array`).
   * Merges overlapping/adjacent byte ranges per target view; never throws for capacity
   * (grows buffers outside the dirty-emit loop before emitting).
   * Also populates `dirtyList` (reused `[start,end)` tuples) and `dirtyViews` (matching target views).
   */
  tick(nowMs, dirtySink) {
    const time = this._resolveNow(nowMs);
    const collect = this._collectSpans;
    const pending = this._pendingSpans;
    collect.reset();
    this.dirtyCount = 0;

    // Reserve worst-case span slots before emitting; cold-path _ensureCapacity already
    // sized buffers in steady state so dirtyBuffer reference identity stays constant.
    const worstSpans = pending.count + this._activeCount;
    this._ensureDirtyCapacity(Math.max(1, worstSpans));
    collect.ensureCapacity(Math.max(1, worstSpans));

    // 1. Drain pending immediate-write spans (pure numeric spans -> no track refs to invalidate).
    for (let p = 0; p < pending.count; p += 1) {
      collect.add(pending._views[p], pending._starts[p], pending._ends[p]);
    }
    pending.reset();

    // 2. Advance active tracks (O(1) removal via _activeSlot).
    let i = 0;
    while (i < this._activeCount) {
      const track = this._active[i];
      const changed = track.advance(time);
      if (changed) collect.add(track.view, track.byteOffset, track.byteOffset + track.byteLength);
      if (track.finished) {
        this._retireActive(track);
      } else {
        i += 1;
      }
    }

    // 3. Sort & merge overlapping/adjacent ranges per view into preallocated tuple pool.
    const mergedCount = collect.mergeInto(this._tuplePool, this.dirtyViews);
    for (let k = 0; k < mergedCount; k += 1) {
      const tuple = this._tuplePool[k];
      this.dirtyList[k] = tuple;
      this.dirtyBuffer[k * 2] = tuple[0];
      this.dirtyBuffer[k * 2 + 1] = tuple[1];
      if (dirtySink !== undefined && dirtySink !== null) {
        if (typeof dirtySink === 'function') dirtySink(tuple[0], tuple[1], this.dirtyViews[k]);
        else if (typeof dirtySink.addFieldRange === 'function') dirtySink.addFieldRange(tuple[0], tuple[1]);
        else if (typeof dirtySink.push === 'function') dirtySink.push(tuple);
        else throw new TypeError('dirtySink must be a function, DirtyTracker, or array');
      }
    }
    for (let k = mergedCount; k < this._dirtyCapacity; k += 1) this.dirtyViews[k] = null;
    if (this.dirtyList.length !== mergedCount) this.dirtyList.length = mergedCount;
    this.dirtyCount = mergedCount;
    return this.dirtyBuffer;
  }
}

export function createTransitionManager(options) {
  return new TransitionManager(options);
}
