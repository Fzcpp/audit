import {
  parseEasing,
  resolveEasing,
  isEasingToken,
  splitTopLevelList,
  splitTopLevelWhitespace,
} from './easing.mjs';
import { TransitionTrack as ScalarTransitionTrack, normalizeTimingSpec, DirtySpanCollector } from './color-tween.mjs';

// CSS Transitions Level 1 (https://www.w3.org/TR/css-transitions-1/) timeline & parser.
// Pure JS, browser-safe (no node:* imports). Parsing happens on cold paths;
// TransitionController.step() allocates zero objects/arrays on its hot path.

export const TRANSITION_INITIAL = Object.freeze({
  property: 'all',
  durationMs: 0,
  timingFunction: 'ease',
  delayMs: 0,
  transitionBehavior: 'normal',
});

const TIME_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(ms|s)$/i;
const CSS_WIDE_KEYWORDS = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);

/** Parse a CSS <time> token ('200ms', '.2s', '-50ms') into milliseconds. */
export function parseCssTimeToMs(token, { allowNegative = true, label = 'time' } = {}) {
  if (typeof token === 'number') {
    if (!Number.isFinite(token)) throw new RangeError(`${label} must be finite, got ${token}`);
    if (!allowNegative && token < 0) throw new RangeError(`${label} must be >= 0, got ${token}`);
    return token;
  }
  if (typeof token !== 'string') throw new TypeError(`${label} must be a CSS time string, got ${typeof token}`);
  const text = token.trim();
  if (text === '0') return 0; // tolerate unitless zero
  const m = TIME_RE.exec(text);
  if (!m) throw new SyntaxError(`Invalid CSS ${label} token "${token}" (expected ms or s)`);
  const ms = Number(m[1]) * (m[2].toLowerCase() === 's' ? 1000 : 1);
  if (!Number.isFinite(ms)) throw new RangeError(`${label} must be finite: "${token}"`);
  if (!allowNegative && ms < 0) {
    throw new RangeError(`${label} must be >= 0 per CSS Transitions 1, got ${ms}ms`);
  }
  return ms;
}

export function isTimeToken(token) {
  if (typeof token !== 'string') return false;
  const t = token.trim();
  return t === '0' || TIME_RE.test(t);
}

function formatTimeCss(ms) {
  if (Object.is(ms, -0) || ms === 0) return '0s';
  return `${ms}ms`;
}

function normalizePropertyName(prop) {
  return String(prop).trim().toLowerCase();
}

function makeItem(property, durationMs, easingTokenOrFn, delayMs, behavior = 'normal') {
  const easingFn = typeof easingTokenOrFn === 'function' ? easingTokenOrFn : parseEasing(easingTokenOrFn);
  const timingText = typeof easingTokenOrFn === 'function'
    ? (easingTokenOrFn.css || 'linear')
    : easingFn.css;
  const item = {
    property,
    duration: durationMs,
    delay: delayMs,
    durationMs,
    delayMs,
    timingFunction: timingText,
    easing: easingFn,
    easingFn,
    transitionBehavior: behavior,
    allowDiscrete: behavior === 'allow-discrete',
    cssText: `${property} ${formatTimeCss(durationMs)} ${timingText}${delayMs !== 0 ? ` ${formatTimeCss(delayMs)}` : ''}`,
  };
  return item;
}

function parseShorthandItem(itemText, strict = true) {
  const tokens = splitTopLevelWhitespace(itemText);
  if (tokens.length === 0) {
    if (strict) throw new SyntaxError('Empty transition item in shorthand list');
    return null;
  }
  let property = null;
  let durationMs = null;
  let delayMs = null;
  let timingToken = null;
  let behavior = null;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const lower = tok.toLowerCase();
    if (isTimeToken(tok)) {
      if (durationMs === null) durationMs = parseCssTimeToMs(tok, { allowNegative: !strict, label: 'transition-duration' });
      else if (delayMs === null) delayMs = parseCssTimeToMs(tok, { allowNegative: true, label: 'transition-delay' });
      else if (strict) throw new SyntaxError(`Too many time values in transition shorthand item "${itemText}"`);
      continue;
    }
    if (lower === 'allow-discrete' || lower === 'normal') {
      // 'normal' is transition-behavior; ambiguity with custom property named 'normal' resolved in favor of behavior keyword.
      if (behavior !== null && strict) throw new SyntaxError(`Duplicate transition-behavior in "${itemText}"`);
      behavior = lower;
      continue;
    }
    if (timingToken === null && isEasingToken(tok)) {
      timingToken = tok;
      continue;
    }
    if (CSS_WIDE_KEYWORDS.has(lower)) {
      // CSS-wide keywords apply to the whole declaration, not a single list item.
      if (strict) throw new SyntaxError(`CSS-wide keyword "${tok}" is not valid inside a transition item`);
      continue;
    }
    // Property candidate (custom-ident, 'all', 'none', custom property '--x').
    if (property === null) {
      property = tok;
    } else if (strict) {
      // Unknown extra ident: treat as syntax error (e.g. invalid timing function name like 'ease-inn').
      if (lower.includes('(')) throw new SyntaxError(`Unrecognized function token "${tok}" in transition item "${itemText}"`);
      throw new SyntaxError(`Multiple property names ("${property}", "${tok}") in transition item "${itemText}"`);
    }
  }

  if (property === null) property = TRANSITION_INITIAL.property;
  if (durationMs === null) durationMs = TRANSITION_INITIAL.durationMs;
  if (delayMs === null) delayMs = TRANSITION_INITIAL.delayMs;
  if (behavior === null) behavior = TRANSITION_INITIAL.transitionBehavior;
  return makeItem(property, durationMs, timingToken || TRANSITION_INITIAL.timingFunction, delayMs, behavior);
}

function pickOpt(opts, camel, kebab) {
  if (!opts) return undefined;
  if (opts[camel] !== undefined) return opts[camel];
  if (kebab && opts[kebab] !== undefined) return opts[kebab];
  return undefined;
}

function normalizeListInput(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim());
  const text = String(value == null ? '' : value).trim();
  if (!text) return [];
  return splitTopLevelList(text, ',');
}

/**
 * Parse `transition` shorthand OR explicit longhands into an aligned list of items:
 *   [{ property, duration (ms), delay (ms), durationMs, delayMs, timingFunction,
 *      easing (fn), easingFn, transitionBehavior, allowDiscrete, cssText }]
 *
 * Accepted inputs:
 *   - shorthand string: `parseTransitionList('opacity 200ms ease-in-out 50ms, background-color 150ms linear')`
 *   - `transition-property` value (string/array) with other longhands in `opts`:
 *       `parseTransitionList('opacity, transform', { duration: '200ms', timingFunction: 'ease', delay: '50ms, 10ms' })`
 *   - computed-style-like object:
 *       `parseTransitionList({ transitionProperty, transitionDuration, transitionTimingFunction, transitionDelay, transitionBehavior })`
 *       or `{ transition: '...' }`
 *   - longhand object `{ property: '...', duration: ..., timingFunction: ..., delay: ... }` via opts.
 *
 * CSS Transitions 1 list rules:
 *   - `transition-property` length determines item count N; other lists repeat cyclically (i % len);
 *     excess entries beyond N in other lists are unused.
 *   - `none` means no property transitions (returns []); `none` mixed with other items is invalid per §2.1/§2.5.
 *   - `all` matches every property; if a property matches multiple entries (explicitly or via `all`),
 *     the LAST matching entry in `transition-property` wins (use `matchTransitionForProperty(list, prop)`).
 */
export function parseTransitionList(input, opts = undefined) {
  const strict = !(opts && opts.strict === false);
  const options = opts || {};

  // Case A: computed-style / config object.
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    const obj = input;
    const mergedOpts = {
      property: pickOpt(obj, 'transitionProperty', 'transition-property') ?? pickOpt(obj, 'property', 'property'),
      properties: obj.properties,
      duration: pickOpt(obj, 'transitionDuration', 'transition-duration') ?? pickOpt(obj, 'duration', 'duration'),
      timingFunction: pickOpt(obj, 'transitionTimingFunction', 'transition-timing-function') ?? pickOpt(obj, 'timingFunction', 'timing-function') ?? obj.easing,
      delay: pickOpt(obj, 'transitionDelay', 'transition-delay') ?? pickOpt(obj, 'delay', 'delay'),
      transitionBehavior: pickOpt(obj, 'transitionBehavior', 'transition-behavior') ?? obj.behavior,
    };
    for (const k of Object.keys(options)) {
      if (mergedOpts[k] === undefined) mergedOpts[k] = options[k];
    }
    if (obj.transition !== undefined && mergedOpts.property === undefined) {
      return parseTransitionList(String(obj.transition), { ...mergedOpts, ...options, _fromShorthand: true });
    }
    return parseLonghandLists(mergedOpts, strict, options);
  }

  // Case B: explicit longhand options supplied -> first arg is property list (or opts.propertyList).
  const optDuration = pickOpt(options, 'duration', 'transitionDuration') ?? options.transitionDuration ?? (options['transition-duration']);
  const hasLonghandOpts = optDuration !== undefined
    || pickOpt(options, 'delay', 'transitionDelay') !== undefined
    || pickOpt(options, 'timingFunction', 'transitionTimingFunction') !== undefined
    || options['transition-duration'] !== undefined
    || options['transition-delay'] !== undefined
    || options['transition-timing-function'] !== undefined
    || options.propertyList !== undefined
    || options.transitionProperty !== undefined
    || options['transition-property'] !== undefined;

  if (hasLonghandOpts && options._fromShorthand !== true && options.forceShorthand !== true) {
    const propInput = input !== undefined && input !== null && !(typeof input === 'string' && input.trim() === '')
      ? input
      : (options.property ?? options.properties ?? options.propertyList ?? options.transitionProperty ?? options['transition-property']);
    return parseLonghandLists({
      property: propInput,
      duration: optDuration ?? pickOpt(options, 'duration', 'transition-duration'),
      timingFunction: pickOpt(options, 'timingFunction', 'transitionTimingFunction') ?? options['transition-timing-function'],
      delay: pickOpt(options, 'delay', 'transitionDelay') ?? options['transition-delay'],
      transitionBehavior: pickOpt(options, 'transitionBehavior', 'transition-behavior') ?? options.behavior,
    }, strict, options);
  }

  // Case C: shorthand string.
  const text = String(input == null ? '' : input).replace(/\r\n?/g, '\n').trim();
  if (!text) return [];

  // CSS-wide keywords apply as a whole and produce default `all 0s ease 0s` or `none`.
  const lowerWhole = text.toLowerCase();
  if (lowerWhole === 'none') return [];
  if (CSS_WIDE_KEYWORDS.has(lowerWhole)) {
    // e.g. `transition: initial` -> all 0s ease 0s; `unset`/`inherit` non-inherited initial too.
    return [makeItem('all', 0, 'ease', 0, 'normal')];
  }

  const rawItems = splitTopLevelList(text, ',');
  const parsedItems = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const item = parseShorthandItem(rawItems[i], strict);
    if (item) parsedItems.push(item);
  }
  if (parsedItems.length === 0) return [];

  // `none` in multi-item shorthand is invalid per CSS Transitions 1 §2.5; single `none` item yields [].
  const noneIndices = [];
  for (let i = 0; i < parsedItems.length; i += 1) {
    if (parsedItems[i].property.toLowerCase() === 'none') noneIndices.push(i);
  }
  if (noneIndices.length > 0) {
    if (parsedItems.length > 1) {
      if (strict) throw new SyntaxError('CSS Transitions 1 §2.5: "none" cannot be combined with other transition items');
      return parsedItems.filter((it) => it.property.toLowerCase() !== 'none');
    }
    return [];
  }

  return parsedItems;
}

function parseLonghandLists(raw, strict, options) {
  const propRaw = raw.property !== undefined ? raw.property : (raw.properties !== undefined ? raw.properties : 'all');
  const properties = normalizeListInput(propRaw);
  if (properties.length === 0) return [];
  if (properties.some((p) => p === '')) throw new SyntaxError('Empty entry in transition-property list');

  // CSS-wide keyword as whole transition-property value.
  const singleLower = properties.length === 1 ? properties[0].toLowerCase() : null;
  if (singleLower === 'none') return [];
  if (singleLower && CSS_WIDE_KEYWORDS.has(singleLower)) {
    return [makeItem('all', 0, 'ease', 0, 'normal')];
  }
  for (let i = 0; i < properties.length; i += 1) {
    const lower = properties[i].toLowerCase();
    if (lower === 'none' || CSS_WIDE_KEYWORDS.has(lower)) {
      if (strict) throw new SyntaxError(`"${properties[i]}" cannot appear inside a multi-value transition-property list`);
    }
  }

  const n = properties.length; // transition-property length governs N
  const durations = normalizeListInput(raw.duration !== undefined ? raw.duration : '0s');
  const delays = normalizeListInput(raw.delay !== undefined ? raw.delay : '0s');
  const timings = normalizeListInput(raw.timingFunction !== undefined ? raw.timingFunction : 'ease');
  const behaviors = normalizeListInput(raw.transitionBehavior !== undefined ? raw.transitionBehavior : 'normal');

  if (durations.length === 0 || delays.length === 0 || timings.length === 0 || behaviors.length === 0) {
    throw new SyntaxError('transition longhand lists must not be empty');
  }

  const durationMsList = durations.map((d) => parseCssTimeToMs(d, { allowNegative: !strict, label: 'transition-duration' }));
  const delayMsList = delays.map((d) => parseCssTimeToMs(d, { allowNegative: true, label: 'transition-delay' }));
  const easingFnList = timings.map((t) => {
    const fn = parseEasing(t);
    return fn;
  });
  for (let i = 0; i < behaviors.length; i += 1) {
    const b = behaviors[i].toLowerCase();
    if (b !== 'normal' && b !== 'allow-discrete') {
      throw new RangeError(`Invalid transition-behavior "${behaviors[i]}"`);
    }
    behaviors[i] = b;
  }

  const out = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const prop = properties[i].toLowerCase() === 'all' ? 'all' : properties[i];
    out[i] = makeItem(prop, durationMsList[i % durationMsList.length], easingFnList[i % easingFnList.length], delayMsList[i % delayMsList.length], behaviors[i % behaviors.length]);
  }
  return out;
}

/**
 * Match a parsed transition list against a CSS property name per CSS Transitions 1 §3:
 * "last value in transition-property that matches the property" (`all` matches any property).
 * Returns the matching item (or null if property does not match / duration+delay <= 0 handled by caller).
 */
export function matchTransitionForProperty(parsedList, propertyName) {
  if (!Array.isArray(parsedList) || parsedList.length === 0 || propertyName == null) return null;
  const target = normalizePropertyName(propertyName);
  let matched = null;
  for (let i = 0; i < parsedList.length; i += 1) {
    const p = normalizePropertyName(parsedList[i].property);
    if (p === 'all' || p === target) matched = parsedList[i];
  }
  return matched;
}

export { ScalarTransitionTrack as TransitionTrack };

function resolveFieldOffset(fieldMap, propertyOrOffset) {
  if (typeof propertyOrOffset === 'number') return propertyOrOffset;
  if (!fieldMap) throw new Error(`TransitionController: no fieldMap configured to resolve property "${propertyOrOffset}"`);
  const key = typeof propertyOrOffset === 'string' ? propertyOrOffset : String(propertyOrOffset);
  let entry = fieldMap.get ? fieldMap.get(key) : fieldMap[key];
  if (entry === undefined && typeof key === 'string') {
    const lower = key.toLowerCase();
    entry = fieldMap.get ? fieldMap.get(lower) : fieldMap[lower];
    if (entry === undefined) {
      // camelCase fallback (e.g. backgroundColor <-> background-color)
      const kebab = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      entry = fieldMap.get ? fieldMap.get(kebab) : fieldMap[kebab];
    }
  }
  if (entry === undefined) throw new RangeError(`TransitionController: unknown property "${key}" in fieldMap`);
  if (typeof entry === 'number') return entry;
  if (entry && typeof entry.byteOffset === 'number') return entry.byteOffset;
  if (entry && typeof entry.offset === 'number') return entry.offset;
  throw new TypeError(`Invalid fieldMap entry for "${key}"`);
}

/**
 * TransitionController: manages f32 field transitions by target byte offset.
 *
 * Modes:
 *   - Bound to one Float32Array: `new TransitionController({ target: f32View, fieldMap?, clock? })`
 *       `ctrl.start(byteOffset, fromVal, toVal, timing, nowMs)` or `ctrl.start(byteOffset, toVal, timing, nowMs)`
 *       `ctrl.setProperty('opacity', toVal, timing, nowMs)` (via fieldMap)
 *   - Multi-target view: pass target Float32Array per call:
 *       `ctrl.start(targetF32View, byteOffset, fromVal, toVal, timing, nowMs)`
 *
 *   - `step(nowMs?)` advances all active tracks, writes f32 values into target views, and
 *     returns a REUSED Array of REUSED `[byteOffsetStart, byteOffsetEnd]` tuples (merged for
 *     overlapping/adjacent ranges on the same target view). 0 object/array allocations per step().
 */
export class TransitionController {
  constructor(options = {}) {
    const opts = typeof options === 'object' && options !== null && !ArrayBuffer.isView(options)
      ? options
      : { target: options };
    this.target = opts.target || opts.f32View || opts.targetF32View || null;
    if (this.target !== null && !(this.target instanceof Float32Array)) {
      throw new TypeError('TransitionController: target must be a Float32Array');
    }
    this.fieldMap = opts.fieldMap || opts.fields || opts.byteOffsets || null;
    this.clock = typeof opts.clock === 'function' ? opts.clock : null;
    this.transitions = opts.transitions || opts.cssTransition || null; // parsed list or CSS string for property-based start

    const cap = Number.isInteger(opts.capacity) && opts.capacity > 0 ? opts.capacity : 64;
    this._cap = cap;
    this._active = new Array(cap).fill(null); // dense active track list
    this._activeCount = 0;
    this._free = [];
    this._pool = []; // all created tracks (for step index dedup without allocation)
    this._byTarget = new Map(); // Float32Array -> Map(byteOffset -> track)

    // Preallocated result containers for step() — never allocated in step() once warm.
    this._stepResult = []; // Array of [start, end] tuples (length set per frame)
    this._tuplePool = new Array(cap);
    for (let i = 0; i < cap; i += 1) this._tuplePool[i] = [0, 0];
    this._dirtyInt32 = new Int32Array(cap * 2);
    this._emitViews = new Array(cap).fill(null);
    this.dirtyViews = this._emitViews; // public alias: dirtyViews[k] is target Float32Array for step() result[k]
    // Pending immediate-write dirty spans (pure numeric, never track refs -> immune to pool reuse).
    this._pendingSpans = new DirtySpanCollector(cap);
    this._collectSpans = new DirtySpanCollector(cap);
    this.dirtyCount = 0;
    this.lastNowMs = null;
  }

  get activeCount() {
    return this._activeCount;
  }

  get dirtyRanges() {
    return this._stepResult;
  }

  _now(nowMs) {
    if (typeof nowMs === 'number') {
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
    if (this.lastNowMs !== null) return this.lastNowMs;
    // First-ever resolution only: seed the frozen baseline from the wall
    // clock (performance.now() when available, else 0) so a caller that
    // never supplies any time still gets a finite anchor — and, once seeded,
    // omitted-time calls stay at that virtual instant instead of drifting
    // with real wall time (frozen screenshot captures, step-clock runners).
    const p = typeof globalThis !== 'undefined' ? globalThis.performance : null;
    const t = p && typeof p.now === 'function' ? p.now() : 0;
    if (!Number.isFinite(t)) throw new RangeError(`performance.now() must return a finite number, got ${t}`);
    this.lastNowMs = t;
    return t;
  }

  _ensureCapacity(extraActive) {
    const needed = this._activeCount + extraActive;
    if (needed > this._cap) {
      let nextCap = this._cap * 2;
      while (nextCap < needed) nextCap *= 2;
      const nextActive = new Array(nextCap).fill(null);
      for (let i = 0; i < this._activeCount; i += 1) nextActive[i] = this._active[i];
      this._active = nextActive;
      const nextTuples = new Array(nextCap);
      for (let i = 0; i < nextCap; i += 1) nextTuples[i] = i < this._cap ? this._tuplePool[i] : [0, 0];
      this._tuplePool = nextTuples;
      this._dirtyInt32 = new Int32Array(nextCap * 2);
      this._emitViews = new Array(nextCap).fill(null);
      this.dirtyViews = this._emitViews;
      this._cap = nextCap;
    }
    // Ensure tuple pool and int32 buffer cover all pending immediate-write spans plus active tracks.
    const worstSpans = this._pendingSpans.count + needed;
    if (worstSpans > this._tuplePool.length) {
      const nextPool = new Array(worstSpans * 2);
      for (let i = 0; i < nextPool.length; i += 1) nextPool[i] = i < this._tuplePool.length ? this._tuplePool[i] : [0, 0];
      this._tuplePool = nextPool;
    }
    if (this._dirtyInt32.length < this._tuplePool.length * 2) {
      this._dirtyInt32 = new Int32Array(this._tuplePool.length * 2);
    }
    if (this._emitViews.length < this._tuplePool.length) {
      this._emitViews = new Array(this._tuplePool.length).fill(null);
      this.dirtyViews = this._emitViews;
    }
  }

  _getInnerMap(target, create) {
    let m = this._byTarget.get(target);
    if (!m && create) {
      m = new Map();
      this._byTarget.set(target, m);
    }
    return m || null;
  }

  /** Find active track for (target, byteOffset). `target` defaults to bound target. */
  getTrack(targetOrOffset, maybeOffset) {
    const target = typeof targetOrOffset === 'number' ? this.target : targetOrOffset;
    const offset = typeof targetOrOffset === 'number' ? targetOrOffset : maybeOffset;
    if (!(target instanceof Float32Array)) return null;
    const m = this._getInnerMap(target, false);
    return m ? (m.get(offset) || null) : null;
  }

  /** Current value at time (from active track interpolation or view lane). */
  currentValue(targetOrOffset, maybeOffsetOrTime, maybeTime) {
    let target;
    let offset;
    let time;
    if (typeof targetOrOffset === 'number') {
      target = this.target;
      offset = targetOrOffset;
      time = maybeOffsetOrTime;
    } else {
      target = targetOrOffset;
      offset = maybeOffsetOrTime;
      time = maybeTime;
    }
    if (!(target instanceof Float32Array)) throw new TypeError('currentValue: target Float32Array required');
    const track = this.getTrack(target, offset);
    const nowMs = this._now(time);
    if (track && track.active) return track.valueAt(nowMs);
    return target[offset >>> 2];
  }

  /**
   * Start (or interrupt) a transition. Supported signatures:
   *   start(byteOffset, fromVal, toVal, spec, nowMs)
   *   start(byteOffset, toVal, spec, nowMs)                          (starts from current interpolated value)
   *   start(targetF32View, byteOffset, fromVal, toVal, spec, nowMs)
   *   start(targetF32View, byteOffset, toVal, spec, nowMs)
   *   start('propertyName', fromVal, toVal, spec, nowMs)            (uses fieldMap, bound target)
   * `spec` may be a timing object `{ duration, delay, easing|timingFunction, kind|interpolation }`,
   * a number (duration ms), an easing string ('ease-in-out'), or a parsed transition item from
   * `parseTransitionList` (or a shorthand string like '200ms ease-in-out 50ms').
   */
  start(a, b, c, d, e, f) {
    let target;
    let byteOffset;
    let fromVal;
    let toVal;
    let spec;
    let nowMs;

    if (typeof a === 'string') {
      target = this.target;
      byteOffset = resolveFieldOffset(this.fieldMap, a);
      if (arguments.length >= 5) {
        fromVal = b;
        toVal = c;
        spec = d;
        nowMs = e;
      } else {
        fromVal = undefined;
        toVal = b;
        spec = c;
        nowMs = d;
      }
    } else if (a instanceof Float32Array) {
      target = a;
      byteOffset = b;
      if (arguments.length >= 6) {
        fromVal = c;
        toVal = d;
        spec = e;
        nowMs = f;
      } else {
        fromVal = undefined;
        toVal = c;
        spec = d;
        nowMs = e;
      }
    } else {
      target = this.target;
      byteOffset = typeof a === 'number' ? a : resolveFieldOffset(this.fieldMap, a);
      // 5+ args: (offset, fromVal, toVal, spec, nowMs) — explicit fromVal.
      // 4 args:   (offset, toVal, spec, nowMs)           — fromVal read from target view.
      // 3 args:   (offset, toVal, spec)                  — fromVal from view, nowMs from clock.
      if (arguments.length >= 5) {
        fromVal = b;
        toVal = c;
        spec = d;
        nowMs = e;
      } else {
        fromVal = undefined;
        toVal = b;
        spec = c;
        nowMs = d;
      }
    }

    if (!(target instanceof Float32Array)) {
      throw new TypeError('TransitionController.start: no target Float32Array (pass one or bind in constructor)');
    }
    if (!Number.isInteger(byteOffset) || byteOffset < 0 || (byteOffset % 4) !== 0 || byteOffset + 4 > target.byteLength) {
      throw new RangeError(`TransitionController.start: byteOffset must be 4-aligned within target view, got ${byteOffset}`);
    }
    if (typeof toVal !== 'number' || !Number.isFinite(toVal)) {
      throw new TypeError(`TransitionController.start: toVal must be a finite number, got ${toVal}`);
    }
    // Reject a non-finite explicit fromVal up front (interrupt path ignores it and
    // resumes from the current interpolation, so it is not validated there).
    const _existingForFromCheck = this.getTrack(target, byteOffset);
    const _interruptPath = _existingForFromCheck !== null && _existingForFromCheck.active;
    if (!_interruptPath && fromVal !== undefined && fromVal !== null
      && (typeof fromVal !== 'number' || !Number.isFinite(fromVal))) {
      throw new TypeError(`TransitionController.start: fromVal must be a finite number, got ${fromVal}`);
    }

    const now = this._now(nowMs);
    const timing = normalizeControllerTiming(spec);

    // CSS Transitions 1 §3: combined duration = max(duration, 0) + delay must be > 0 to start.
    const combinedDuration = Math.max(timing.duration, 0) + timing.delay;
    const existing = this.getTrack(target, byteOffset);
    const useExplicitFrom = timing.useFromVal === true;

    if (combinedDuration <= 0) {
      // CSS Transitions 1 §3: combined duration <= 0 -> no transition starts; write toVal immediately
      // AND record a dirty span so the next step() emits it to GPU upload consumers.
      if (existing && existing.active) this._retire(existing);
      if (!sameLaneValue(target[byteOffset >>> 2], toVal)) {
        target[byteOffset >>> 2] = toVal;
        this._pendingSpans.add(target, byteOffset, byteOffset + 4);
        this._ensureCapacity(0);
      } else {
        target[byteOffset >>> 2] = toVal;
      }
      return null;
    }

    if (existing && existing.active) {
      if (existing.toVal === toVal && timing.restart !== true) {
        // Same target value as running transition: do not restart (CSS §3 rule 4).
        return existing;
      }
      // Compute exact current interpolated position BEFORE reconfiguring (no jump from old target).
      const startVal = useExplicitFrom && fromVal !== undefined && fromVal !== null ? fromVal : existing.valueAt(now);
      // Reuse the exact same track slot in place -> zero allocation, zero list churn.
      // If `configure` changes the view value right now (e.g. interruption jumps to a new
      // starting point, or duration rounds to immediate completion), record a dirty span
      // immediately so step() always reports it even if track then finishes on the spot.
      const before = target[byteOffset >>> 2];
      existing.configure(target, byteOffset, startVal, toVal, timing, now);
      if (!sameLaneValue(target[byteOffset >>> 2], before)) {
        this._pendingSpans.add(target, byteOffset, byteOffset + 4);
        this._ensureCapacity(0);
      }
      if (existing.finished) {
        // Also guarantee the terminal span is emitted next step even if view already equals it.
        this._pendingSpans.add(target, byteOffset, byteOffset + 4);
        this._ensureCapacity(0);
        this._retire(existing);
      } else {
        this._keepActiveIndex(existing);
      }
      return existing;
    }

    this._ensureCapacity(1);
    const track = this._acquireTrack();
    const startVal = useExplicitFrom && fromVal !== undefined && fromVal !== null
      ? fromVal
      : (fromVal !== undefined && fromVal !== null ? fromVal : target[byteOffset >>> 2]);
    try {
      track.configure(target, byteOffset, startVal, toVal, timing, now);
    } catch (err) {
      // Rejected fresh start (e.g. non-finite explicit fromVal): return the slot to
      // the pool instead of orphaning it outside both the active set and _free.
      track._inPool = true;
      this._free.push(track);
      throw err;
    }
    if (track.finished) {
      // Reached end immediately (e.g. negative delay pre-advance past end): emit dirty span on next step.
      this._pendingSpans.add(target, byteOffset, byteOffset + 4);
      this._retire(track);
      this._ensureCapacity(0);
      return track;
    }
    track._activeIndex = this._activeCount;
    this._active[this._activeCount] = track;
    this._activeCount += 1;
    const m = this._getInnerMap(target, true);
    m.set(byteOffset, track);
    return track;
  }

  _keepActiveIndex(track) {
    if (track._activeIndex >= 0 && track._activeIndex < this._activeCount && this._active[track._activeIndex] === track) return;
    track._activeIndex = this._activeCount;
    this._active[this._activeCount] = track;
    this._activeCount += 1;
  }

  _acquireTrack() {
    if (this._free.length > 0) {
      const t = this._free.pop();
      t._inPool = false;
      return t;
    }
    const track = new ScalarTransitionTrack();
    track._activeIndex = -1;
    track._inPool = false;
    this._pool.push(track);
    return track;
  }

  _retire(track) {
    if (track.view === null) return;
    const target = track.view;
    const m = this._getInnerMap(target, false);
    if (m && m.get(track.byteOffset) === track) m.delete(track.byteOffset);
    const idx = track._activeIndex;
    if (idx !== undefined && idx >= 0 && idx < this._activeCount && this._active[idx] === track) {
      const last = this._activeCount - 1;
      const moved = this._active[last];
      this._active[idx] = moved;
      if (moved) moved._activeIndex = idx;
      this._active[last] = null;
      this._activeCount = last;
    }
    track._activeIndex = -1;
    track.active = false;
    if (!track._inPool) {
      track._inPool = true;
      this._free.push(track);
    }
  }

  cancel(targetOrOffset, maybeOffset) {
    const track = this.getTrack(targetOrOffset, maybeOffset);
    if (!track) return false;
    this._retire(track);
    return true;
  }

  /**
   * Start a transition on a named CSS property using a parsed transition list (or CSS shorthand string)
   * and a fieldMap mapping property names to byte offsets. Honors `none`/`all`, matching rules, and
   * duration+delay > 0.
   */
  setProperty(propertyName, toVal, specOrParsedList, nowMs, targetView) {
    const target = targetView || this.target;
    if (!(target instanceof Float32Array)) throw new TypeError('setProperty: target Float32Array required');
    const byteOffset = resolveFieldOffset(this.fieldMap, propertyName);
    let item = null;
    if (specOrParsedList === null || specOrParsedList === undefined) {
      if (this.transitions) {
        const list = typeof this.transitions === 'string' ? parseTransitionList(this.transitions) : this.transitions;
        item = matchTransitionForProperty(list, propertyName);
      }
    } else if (typeof specOrParsedList === 'string') {
      // String can be a shorthand ('opacity 200ms ...') OR an easing ('ease-in-out') OR shorthand fragment ('200ms ease').
      const trimmed = specOrParsedList.trim();
      const hasPropToken = /[a-zA-Z-]+\s+\d/i.test(trimmed) || /,\s*[a-zA-Z-]+/.test(trimmed) || /^\s*[a-zA-Z-]+\s+(?:[\d.]+m?s|ease|linear|cubic|step)/i.test(trimmed);
      if (hasPropToken || trimmed.toLowerCase() === 'none') {
        const list = parseTransitionList(trimmed);
        item = matchTransitionForProperty(list, propertyName);
      } else {
        const list = parseTransitionList(`${propertyName} ${trimmed}`);
        item = matchTransitionForProperty(list, propertyName);
      }
    } else if (Array.isArray(specOrParsedList)) {
      item = matchTransitionForProperty(specOrParsedList, propertyName);
    } else {
      item = specOrParsedList; // already an item/timing object
    }

    if (!item) {
      // Not matched by transition-property: no transition; caller decides direct write via writeImmediate.
      return null;
    }
    const behavior = item.transitionBehavior || item.behavior;
    if (behavior !== 'allow-discrete' && !item.allowDiscrete && (item.kind === 'discrete' || item.kind === 'enum')) {
      return null;
    }
    return this.start(target, byteOffset, toVal, item, nowMs);
  }

  /**
   * Apply state patch entries with optional transition list.
   * `entries`: iterable of `{ byteOffset, value, property?, kind?, interpolation? }` or `[byteOffset, value]` tuples.
   * `specOrList`: parsed transition list, CSS `transition` shorthand string, or single timing spec applied to all entries.
   * Returns number of transitions started/continued (non-transitioned entries are written immediately when `writeImmediate=true`).
   */
  applyPatch(entries, specOrList, nowMs, writeImmediate = true) {
    let count = 0;
    const parsed = typeof specOrList === 'string' && (specOrList.includes('ms') || specOrList.includes('s ') || specOrList.includes(',') || /^[a-zA-Z-]+\s/.test(specOrList.trim()) && !isEasingToken(specOrList.trim()))
      ? parseTransitionList(specOrList)
      : specOrList;
    for (const entry of entries) {
      let byteOffset;
      let value;
      let property;
      let kind;
      if (Array.isArray(entry)) {
        byteOffset = entry[0];
        value = entry[1];
      } else {
        byteOffset = entry.byteOffset !== undefined ? entry.byteOffset : entry.offset;
        value = entry.value !== undefined ? entry.value : entry.to;
        property = entry.property;
        kind = entry.kind || entry.interpolation;
      }
      const item = Array.isArray(parsed)
        ? (property ? matchTransitionForProperty(parsed, property) : matchTransitionForProperty(parsed, 'all'))
        : parsed;
      if (!item) {
        if (writeImmediate) this._writeImmediateField(byteOffset, value);
        continue;
      }
      if (item.property === 'none') {
        if (writeImmediate) this._writeImmediateField(byteOffset, value);
        continue;
      }
      const specObj = (kind && !item.kind && typeof item === 'object') ? Object.assign({}, item, { kind }) : item;
      const tr = this.start(this.target, byteOffset, undefined, value, specObj, nowMs);
      if (tr && tr.active) {
        // Only count real running transitions (0s / non-transitioning entries do not count).
        count += 1;
      } else if (tr && tr.finished) {
        // Transition finished immediately (negative delay beyond duration); value already written + queued dirty.
        if (writeImmediate) this._writeImmediateField(byteOffset, value);
      } else if (writeImmediate) {
        // start() with combinedDuration <= 0 already wrote toVal; writeImmediate fallback covers null cases.
        if (this.target[byteOffset >>> 2] !== value) this._writeImmediateField(byteOffset, value);
      }
    }
    return count;
  }

  /**
   * Advance all active tracks to `nowMs` (or injected `clock()`), write current f32 values
   * into target views, and return the REUSED array of REUSED `[byteOffsetStart, byteOffsetEnd]`
   * tuples covering all changed byte ranges (merged when adjacent/overlapping on the same view).
   * Performs **0 object/array allocations** inside step().
   */
  _writeImmediateField(byteOffset, value) {
    const target = this.target;
    if (target[byteOffset >>> 2] !== value) {
      target[byteOffset >>> 2] = value;
      this._pendingSpans.add(target, byteOffset, byteOffset + 4);
      this._ensureCapacity(0);
    }
  }

  step(nowMs) {
    const time = this._now(nowMs);
    const result = this._stepResult;
    result.length = 0;

    const collect = this._collectSpans;
    const pending = this._pendingSpans;
    collect.reset();
    const worst = pending.count + this._activeCount;
    this._ensureCapacity(this._activeCount);
    collect.ensureCapacity(Math.max(1, worst));

    // 1. Drain pending immediate-write / finishAll dirty spans.
    for (let p = 0; p < pending.count; p += 1) {
      collect.add(pending._views[p], pending._starts[p], pending._ends[p]);
    }
    pending.reset();

    // 2. Advance active tracks in place (swap-remove finished tracks).
    let i = 0;
    while (i < this._activeCount) {
      const track = this._active[i];
      const changed = track.advance(time);
      if (changed) collect.add(track.view, track.byteOffset, track.byteOffset + 4);
      if (track.finished) {
        // Ensure final value is always reported once on the tick it completes, even if view matched.
        collect.add(track.view, track.byteOffset, track.byteOffset + 4);
        this._retire(track);
      } else {
        i += 1;
      }
    }

    // 3. Sort & merge spans per target view into preallocated tuple pool.
    const merged = collect.mergeInto(this._tuplePool, this._emitViews);
    for (let k = 0; k < merged; k += 1) result.push(this._tuplePool[k]);
    result.length = merged;
    this.dirtyCount = merged;
    return result;
  }

  /** Same as step() but also exposes flat Int32Array [s0,e0,s1,e1,...] via `dirtyInt32`. */
  stepTyped(nowMs) {
    this.step(nowMs);
    const n = this._stepResult.length;
    for (let i = 0; i < n; i += 1) {
      this._dirtyInt32[i * 2] = this._stepResult[i][0];
      this._dirtyInt32[i * 2 + 1] = this._stepResult[i][1];
    }
    return this._dirtyInt32;
  }

  get dirtyInt32() {
    return this._dirtyInt32;
  }

  clear() {
    for (let i = this._activeCount - 1; i >= 0; i -= 1) {
      const track = this._active[i];
      if (track) this._retire(track);
    }
    this._activeCount = 0;
    this._byTarget.clear();
    this._pendingSpans.reset();
    this._collectSpans.reset();
    this._stepResult.length = 0;
    this.dirtyCount = 0;
  }

  finishAll() {
    for (let i = this._activeCount - 1; i >= 0; i -= 1) {
      const track = this._active[i];
      track.view[track.byteOffset >>> 2] = track.toVal;
      track.currentVal = track.toVal;
      track.reportedValue = track.toVal;
      this._pendingSpans.add(track.view, track.byteOffset, track.byteOffset + 4);
      this._retire(track);
    }
    this._ensureCapacity(0);
  }
}

function sameLaneValue(a, b) {
  return a === b || (a === 0 && b === 0);
}

function normalizeControllerTiming(spec) {
  const timing = normalizeTimingSpec(spec);
  if (spec && typeof spec === 'object') {
    timing.restart = spec.restart === true || spec.forceRestart === true;
    timing.useFromVal = spec.useFromVal === true || spec.fromCurrent === false;
  } else {
    timing.restart = false;
    timing.useFromVal = false;
  }
  return timing;
}

export function createTransitionController(options) {
  return new TransitionController(options);
}

/* ------------------------------------------------------------------ */
/* CSS Animations 1 iteration / direction progress (pure maths).       */
/*                                                                     */
/* Transitions above are a single from->to run with no iteration      */
/* count or direction. Animations add delay + duration * iterations   */
/* with normal/reverse/alternate/alternate-reverse and fill modes.    */
/* `sampleAnimationTimeline` mirrors the phase model of the air-style */
/* sampler (`sampleAnimationProgress`, seconds in/out) but takes      */
/* milliseconds, returns null instead of throwing on malformed       */
/* specs, and additionally applies the timing function so callers    */
/* get the eased progress directly. Omitted easing means linear.     */
/* ------------------------------------------------------------------ */

export const ANIMATION_DIRECTIONS = Object.freeze([
  'normal', 'reverse', 'alternate', 'alternate-reverse',
]);
export const ANIMATION_FILL_MODES = Object.freeze([
  'none', 'forwards', 'backwards', 'both',
]);

const ANIMATION_DIRECTION_SET = new Set(ANIMATION_DIRECTIONS);
const ANIMATION_FILL_SET = new Set(ANIMATION_FILL_MODES);

/** Direction-adjust a local (per-iteration) progress per CSS Animations 1 §4. */
export function directedAnimationProgress(localProgress, iterationIndex, direction = 'normal') {
  // Tiny fixed tables keyed by a validated direction code supplied by
  // sampleAnimationTimeline (the only hot caller); the public switch below
  // is kept for direct/external calls with arbitrary direction strings.
  switch (direction) {
    case 'reverse': return 1 - localProgress;
    case 'alternate': return (iterationIndex % 2 === 1) ? 1 - localProgress : localProgress;
    case 'alternate-reverse': return (iterationIndex % 2 === 0) ? 1 - localProgress : localProgress;
    default: return localProgress;
  }
}

function directedProgressByCode(localProgress, iterationIndex, code) {
  // code: 0 normal, 1 reverse, 2 alternate, 3 alternate-reverse (validated).
  if (code === 1) return 1 - localProgress;
  const odd = (iterationIndex % 2) !== 0;
  if (code === 2) return odd ? 1 - localProgress : localProgress;
  if (code === 3) return odd ? localProgress : 1 - localProgress;
  return localProgress;
}

/**
 * Sample the iteration/direction/fill timeline of one animation.
 *
 * `spec`: `{ durationMs|duration, delayMs|delay, iterations|iterationCount,
 *            direction, fillMode|fill, easing|timingFunction }` with times in
 * ms (seconds only if the key ends in `Ms` is absent and value <= typical
 * second-scale? No: bare `duration`/`delay` numbers are ms here).
 * `elapsedMs` is virtual time since the animation was scheduled; the active
 * time is `elapsedMs - delay` (a negative delay therefore starts the
 * animation part-way through, possibly mid-cycle).
 *
 * Boundary rule (CSS Animations 1 §4 / Web Animations "current iteration"):
 * an active time that is an exact multiple of `durationMs` belongs to the
 * NEXT iteration at local progress 0 — except at the very end of the active
 * interval, where it belongs to the END of the last iteration:
 *   - duration 1000ms, iterations 2, normal: t=1000 -> iteration 1, local 0;
 *     t=2000 -> phase 'after' with fill, else null.
 *   - fractional iteration counts (e.g. 2.5) end mid-iteration: the 'after'
 *     progress is the direction-adjusted 0.5 of iteration 2.
 *   - zero duration never enters 'active' (forwards/both fill yields the
 *     directed end of the last iteration only), matching the air-style
 *     sampler; unbounded `iterations: 'infinite'` never reaches 'after'.
 *
 * Before start (active time < 0): `backwards`/`both` fill yields
 * `{ phase: 'before', iteration: 0, progress: <directed 0 of iteration 0> }`
 * (so `reverse`/`alternate-reverse` fill with progress 1); otherwise null.
 *
 * Returns `{ phase, iteration, localProgress, progress, easedProgress }`
 * where `progress` is the direction-adjusted local progress in [0, 1] and
 * `easedProgress` is `easingFn(progress)` (linear when easing is omitted).
 * Returns null for malformed specs (negative/non-finite duration, non-finite
 * delay, iteration count that is not positive / `'infinite'`, unknown
 * direction/fillMode, or an unparseable easing token).
 */
export function sampleAnimationTimeline(spec, elapsedMs) {
  if (!spec || typeof spec !== 'object') return null;
  if (!Number.isFinite(elapsedMs)) return null;

  const rawDuration = spec.durationMs !== undefined ? spec.durationMs
    : (spec.duration !== undefined ? spec.duration : 0);
  const rawDelay = spec.delayMs !== undefined ? spec.delayMs
    : (spec.delay !== undefined ? spec.delay : 0);
  let durationMs;
  let delayMs;
  try {
    durationMs = parseTimeMsForAnimation(rawDuration, 'animation-duration');
    delayMs = parseTimeMsForAnimation(rawDelay, 'animation-delay');
  } catch {
    return null;
  }
  // Sign check at intake (not only late): CSS animation-duration must be
  // >= 0 on every path (numeric and string alike).
  if (!Number.isFinite(durationMs) || durationMs < 0) return null;
  if (!Number.isFinite(delayMs)) return null;

  const direction = spec.direction === undefined ? 'normal' : String(spec.direction).toLowerCase();
  const directionCode = direction === 'normal' ? 0
    : direction === 'reverse' ? 1
      : direction === 'alternate' ? 2
        : direction === 'alternate-reverse' ? 3 : -1;
  if (directionCode < 0) return null;
  const fillMode = (spec.fillMode !== undefined ? spec.fillMode
    : (spec.fill !== undefined ? spec.fill : 'none'));
  const fill = String(fillMode).toLowerCase();
  const fillFwd = fill === 'forwards' || fill === 'both';
  const fillBwd = fill === 'backwards' || fill === 'both';
  if (!fillFwd && !fillBwd && fill !== 'none') return null;

  const rawIterations = spec.iterations !== undefined ? spec.iterations
    : (spec.iterationCount !== undefined ? spec.iterationCount : 1);
  let infinite = false;
  let iterations = 1;
  if (typeof rawIterations === 'string' && rawIterations.toLowerCase() === 'infinite') {
    infinite = true;
  } else {
    iterations = Number(rawIterations);
    if (!Number.isFinite(iterations) || !(iterations > 0)) return null;
  }

  const easingInput = spec.easing !== undefined ? spec.easing
    : (spec.timingFunction !== undefined ? spec.timingFunction : undefined);
  let easingFn;
  try {
    easingFn = resolveEasing(easingInput);
  } catch {
    return null;
  }

  const finish = (phase, iteration, localProgress) => {
    const progress = directedProgressByCode(localProgress, iteration, directionCode);
    return { phase, iteration, localProgress, progress, easedProgress: easingFn(progress) };
  };

  let localMs = elapsedMs - delayMs;
  // Float-dust guards mirroring air-style sampleAnimationProgress: a CSS
  // seconds delay can convert to a hair past the nominal instant
  // (2.007 * 1000 = 2007.0000000000002). Snap to the boundary when within
  // 1e-6 ms so boundary samples do not report a stale before/active phase.
  if (localMs < 0 && localMs > -1e-6) localMs = 0;
  if (localMs < 0) {
    if (fillBwd) return finish('before', 0, 0);
    return null;
  }

  const totalMs = infinite ? Infinity : durationMs * iterations;
  if (!(durationMs > 0)) {
    // Zero-duration: never active; forwards fill pins the directed end.
    if (fillFwd) {
      const lastIteration = infinite ? 0 : Math.max(0, Math.ceil(iterations) - 1);
      const frac = infinite ? 1 : (iterations - Math.floor(iterations) || 1);
      return finish('after', lastIteration, frac);
    }
    return null;
  }

  if (localMs >= totalMs || (Number.isFinite(totalMs) && totalMs - localMs >= 0 && totalMs - localMs < 1e-6)) {
    if (fillFwd) {
      const lastIteration = Math.ceil(iterations) - 1;
      const frac = iterations - Math.floor(iterations);
      return finish('after', lastIteration, frac === 0 ? 1 : frac);
    }
    return null;
  }

  // Active: exact multiples roll into the next iteration at local 0.
  let iteration = Math.floor(localMs / durationMs);
  let localProgress = (localMs - iteration * durationMs) / durationMs;
  if (localProgress > 1 - 1e-9 && localProgress <= 1 && Number.isFinite(totalMs) && iteration === Math.ceil(iterations) - 1) {
    // Within dust of the end of the final iteration: report `after` so an
    // exact-boundary sample converted through seconds does not linger an
    // ulp short of done (same guard as the air-style sampler).
    if (fillFwd) {
      const lastIteration = Math.ceil(iterations) - 1;
      const frac = iterations - Math.floor(iterations);
      return finish('after', lastIteration, frac === 0 ? 1 : frac);
    }
    return null;
  }
  if (localProgress > 1 - 1e-9 && localProgress <= 1) {
    iteration += 1;
    localProgress = 0;
  } else if (localProgress < 1e-9 && localProgress >= 0) localProgress = 0;
  return finish('active', iteration, localProgress);
}

function parseTimeMsForAnimation(value, label) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(`${label} must be finite, got ${value}`);
    // Explicit intake sign check for duration (CSS duration >= 0); delay may
    // be negative (mid-cycle seek). Same outcome as the string path.
    if (label === 'animation-duration' && value < 0) {
      throw new RangeError(`${label} must be >= 0 per CSS Animations 1, got ${value}ms`);
    }
    return value;
  }
  if (typeof value === 'string') {
    return parseCssTimeToMs(value, { allowNegative: label === 'animation-delay', label });
  }
  throw new TypeError(`${label} must be a number (ms) or CSS time string, got ${typeof value}`);
}
