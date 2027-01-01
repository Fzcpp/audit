/**
 * Minimal Web Animations API (WAAPI) for VElement: `animate()` / `getAnimations()`.
 *
 * Games (random-dice floater/hud, sheep-sheep ghost) call
 * `el.getAnimations().forEach((a) => a.cancel())` and `el.animate(keyframes, options)`
 * without try/catch, so these must never throw for ordinary input and `cancel()`
 * must be idempotent. Semantics implemented (subset):
 * - keyframes: array of objects, a single object, or PropertyIndexedKeyframes
 *   (`{ prop: [v0, v1, ...], offset: [...] }`); `offset`/`easing`/`composite`
 *   keyframe fields are metadata, not style properties;
 * - options: number (duration ms) or object with duration (number ms or
 *   '1s'/'500ms' string), delay, iterations, direction, fill, composite, easing;
 * - Animation controllers expose playState/currentTime/startTime/playbackRate,
 *   play/pause/cancel/finish/reverse/updatePlaybackRate/commitStyles, an
 *   `effect` (target/keyframes/getTiming/getComputedTiming), `finished`
 *   promise, and onfinish/oncancel/onremove handlers plus addEventListener;
 * - while running, interpolated values are written through the element's
 *   style declaration (so dirty STYLE|ATTR notification and attribute sync
 *   flow through the existing path); the pre-animation values of animated
 *   properties are saved and restored on cancel / finish-without-fill;
 * - interpolation is numeric-token aware (unitless zero adopts the other
 *   side's unit, e.g. translateY(0) -> translateY(-12px)); non-interpolable
 *   pairs (colors, mismatched transform lists) use CSS discrete switching.
 *   Easing curves are stored but applied as linear (subset limitation).
 *
 * Clock: `ownerDocument._animationNow()` when injected (tests), else Date.now.
 * Ticking uses a 16ms setTimeout poll (unref'd where supported) so wx/host
 * environments without rAF still progress; environments without setTimeout
 * fall back to a single queueMicrotask step.
 *
 * Invariants (M1125 hardening): `animate()` and all controller methods never
 * throw for hostile inputs — throwing getters/proxies, Symbol values,
 * Symbol.toPrimitive-throwing objects, BigInt timing fields, NaN/Infinity
 * offsets/values, frozen elements, and hostile style declarations degrade
 * to documented fallbacks (duration 0, iterations 1, rate 1, reading 0)
 * instead of propagating. `effect.keyframes`/`getTiming()` always return
 * fresh copies, and `getComputedTiming().activeDuration` is null (not
 * Infinity) when the product overflows.
 */
import { toCamelStyleProp } from './helpers.mjs';
import { VEvent } from './events.mjs';

const NON_STYLE_KEYS = new Set(['offset', 'easing', 'composite', 'delay', 'endOffset']);
const FILL_MODES = new Set(['none', 'forwards', 'backwards', 'both']);
const DIRECTIONS = new Set(['normal', 'reverse', 'alternate', 'alternate-reverse']);

// ---- hardening helpers: animate() must never throw for ordinary input ----
function safeGet(obj, key) {
  try { return obj == null ? undefined : obj[key]; } catch { return undefined; }
}
function safeString(v) {
  try { return typeof v === 'symbol' ? '' : String(v); } catch { return ''; }
}
function safeNumber(v) {
  try { return typeof v === 'symbol' ? NaN : Number(v); } catch { return NaN; }
}
function entriesSafe(obj) {
  // Per-key reads: one throwing getter must not discard sibling properties.
  return keysSafe(obj).map((k) => [k, safeGet(obj, k)]);
}
function keysSafe(obj) {
  try { return Object.keys(obj); } catch { return []; }
}

const TIME_VALUE_RE = /^\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))(ms|s)\s*$/;
const TIMING_SHORTHAND_CACHE_MAX = 64;
const timingShorthandCache = new Map();

function parseTimeMs(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'bigint') {
    const bn = safeNumber(value);
    return Number.isFinite(bn) ? bn : fallback;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  const m = TIME_VALUE_RE.exec(safeString(value));
  if (!m) return fallback;
  const n = Number(m[1]);
  const ms = m[2] === 's' ? n * 1000 : n;
  return Number.isFinite(ms) ? ms : fallback;
}

function buildNormalizedTiming(opts) {
  // KeyframeAnimationOptions.playbackRate（M901-fix）：animate 的初始速率，
  // 负值从终点反向播放、0 冻结在起点语义；非法/缺省回退 1。
  const rawRate = safeGet(opts, 'playbackRate');
  const optRate = safeNumber(rawRate);
  const playbackRate = rawRate !== undefined && Number.isFinite(optRate) ? optRate : 1;
  const duration = Math.max(0, parseTimeMs(safeGet(opts, 'duration'), 0));
  const delay = parseTimeMs(safeGet(opts, 'delay'), 0);
  const rawIterations = safeGet(opts, 'iterations');
  let iterations;
  if (rawIterations === undefined) iterations = 1;
  else if (rawIterations === 'Infinity' || rawIterations === Infinity) iterations = Infinity;
  else {
    const n = safeNumber(rawIterations);
    iterations = Number.isFinite(n) && n > 0 ? n : 1;
  }
  const rawDirection = safeGet(opts, 'direction');
  const direction = DIRECTIONS.has(rawDirection) ? rawDirection : 'normal';
  const rawFill = safeGet(opts, 'fill');
  const fill = FILL_MODES.has(rawFill) ? rawFill : 'none';
  const rawEasing = safeGet(opts, 'easing');
  const rawComposite = safeGet(opts, 'composite');
  const iterStartRaw = safeGet(opts, 'iterationStart');
  const iterStartNum = safeNumber(iterStartRaw);
  return {
    duration,
    delay,
    endDelay: Math.max(0, parseTimeMs(safeGet(opts, 'endDelay'), 0)),
    iterations,
    iterationStart: Number.isFinite(iterStartNum) && iterStartNum > 0 ? iterStartNum : 0,
    direction,
    easing: typeof rawEasing === 'string' && rawEasing ? rawEasing : 'linear',
    fill,
    composite: typeof rawComposite === 'string' && rawComposite ? rawComposite : 'replace',
    playbackRate,
  };
}

function normalizeTiming(options) {
  if (typeof options === 'number') {
    // 纯数值简写是值输入（不可变），按值 memo 并冻结；getTiming() 只回副本，
    // 外部篡改返回值触达不到缓存条目。
    const cached = timingShorthandCache.get(options);
    if (cached !== undefined) return cached;
    const normalized = Object.freeze(buildNormalizedTiming({ duration: options }));
    if (timingShorthandCache.size >= TIMING_SHORTHAND_CACHE_MAX) timingShorthandCache.clear();
    timingShorthandCache.set(options, normalized);
    return normalized;
  }
  // 对象 options 不按身份缓存：调用方可能在两次 animate 之间改写同一对象。
  return buildNormalizedTiming(options && typeof options === 'object' ? options : {});
}

function normalizeKeyframes(keyframes) {
  if (keyframes === null || keyframes === undefined) return [];
  let frames = [];
  let isArrayInput = false;
  try { isArrayInput = Array.isArray(keyframes); } catch { isArrayInput = false; }
  if (isArrayInput) {
    try {
      const len = keyframes.length;
      const count = typeof len === 'number' && Number.isFinite(len) && len > 0 ? Math.floor(len) : 0;
      for (let i = 0; i < count; i++) {
        let k;
        try { k = keyframes[i]; } catch { continue; }
        if (k && typeof k === 'object') frames.push(k);
      }
    } catch { frames = []; }
  } else if (typeof keyframes === 'object') {
    // PropertyIndexedKeyframes: { transform: [...], opacity: [...], offset: [...] }
    const keys = keysSafe(keyframes).filter((k) => {
      if (NON_STYLE_KEYS.has(k)) return false;
      const v = safeGet(keyframes, k);
      if (typeof v === 'string' || v === null || typeof v !== 'object') return false;
      const len = safeGet(v, 'length');
      return typeof len === 'number';
    });
    const allArrays = keys.length > 0 && keys.every((k) => {
      const v = safeGet(keyframes, k);
      try { return Array.isArray(v); } catch { return false; }
    });
    if (allArrays) {
      let count = 0;
      for (const k of keys) {
        const v = safeGet(keyframes, k);
        const len = safeGet(v, 'length');
        if (typeof len === 'number' && Number.isFinite(len) && len > count) count = Math.floor(len);
      }
      const offsetArr = safeGet(keyframes, 'offset');
      let offsetIsArray = false;
      try { offsetIsArray = Array.isArray(offsetArr); } catch { offsetIsArray = false; }
      frames = [];
      for (let i = 0; i < count; i++) {
        const frame = {};
        for (const k of keys) frame[k] = safeGet(safeGet(keyframes, k), i);
        if (offsetIsArray) frame.offset = safeGet(offsetArr, i);
        frames.push(frame);
      }
    } else {
      frames = [keyframes];
    }
  }
  return frames.map((frame) => {
    const out = {};
    for (const k of keysSafe(frame)) {
      const v = safeGet(frame, k);
      if (k === 'offset') {
        const n = safeNumber(v);
        out.offset = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : undefined;
      } else if (k === 'easing' || k === 'composite') {
        out[k] = typeof v === 'string' ? v : safeString(v);
      } else if (v === null || v === undefined || typeof v === 'symbol') {
      } else if (typeof v === 'number') {
        out[k] = Number.isFinite(v) ? String(v) : '';
      } else {
        out[k] = safeString(v).trim();
      }
    }
    return out;
  });
}

function assignOffsets(frames) {
  const n = frames.length;
  if (!n) return;
  if (frames[0].offset === undefined) frames[0].offset = 0;
  if (frames[n - 1].offset === undefined) frames[n - 1].offset = 1;
  let i = 0;
  while (i < n) {
    if (frames[i].offset !== undefined) { i++; continue; }
    let j = i;
    while (j < n && frames[j].offset === undefined) j++;
    const start = frames[i - 1].offset;
    const end = frames[j].offset;
    const span = j - i + 1;
    for (let k = i; k < j; k++) frames[k].offset = start + ((end - start) * (k - i + 1)) / span;
    i = j;
  }
}

const NUM_TOKEN_RE = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?[a-z%]*|[^0-9+\-.]+|./g;
const NUMERIC_TOKEN_RE = /([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)([a-z%]*)/gi;
const TOKEN_CACHE_MAX = 512;
// 按字符串值做键（字符串不可变）：同一文本的 token 化结果恒定；条目只在模块
// 内部读取、返回值不对外暴露，调用方无法借此污染后续查询。
const tokenCache = new Map();
function splitNumericTokens(value) {
  const cached = tokenCache.get(value);
  if (cached !== undefined) return cached;
  const out = [];
  const re = NUMERIC_TOKEN_RE;
  re.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = re.exec(value)) !== null) {
    out.push({ text: value.slice(last, m.index) });
    out.push({ num: Number(m[1]), unit: m[2].toLowerCase() });
    last = m.index + m[0].length;
  }
  out.push({ text: value.slice(last) });
  if (tokenCache.size >= TOKEN_CACHE_MAX) tokenCache.clear();
  tokenCache.set(value, out);
  return out;
}
function formatNumber(n) {
  if (!Number.isFinite(n)) return String(n);
  const r = Math.round(n * 10000) / 10000;
  return String(Object.is(r, -0) ? 0 : r);
}
// HOT2: per-(a, b) interpolation plans are keyed by the two immutable source
// strings and only hold derived numbers/text/units, so entries never go stale
// and are never exposed to callers. Per-frame sampling walks the plan instead
// of re-tokenizing and re-resolving unit compatibility every tick.
const INTERPOLATE_CACHE_MAX = 512;
let interpolationPlanCount = 0;
let interpolationPlans = new Map();
function interpolationPlanFor(a, b) {
  let inner = interpolationPlans.get(a);
  const plan = inner === undefined ? undefined : inner.get(b);
  if (plan !== undefined) return plan;
  const ta = splitNumericTokens(a);
  const tb = splitNumericTokens(b);
  let built = null;
  if (ta.length === tb.length) {
    const n = ta.length;
    const texts = new Array(n);
    const numsA = new Float64Array(n);
    const deltas = new Float64Array(n);
    const units = new Array(n);
    let ok = true;
    for (let i = 0; i < n; i++) {
      const xa = ta[i]; const xb = tb[i];
      if (xa.text !== undefined) {
        if (xb.text !== xa.text) { ok = false; break; }
        texts[i] = xa.text;
        continue;
      }
      if (xb.num === undefined) { ok = false; break; }
      let unitA = xa.unit; let unitB = xb.unit;
      if (unitA !== unitB) {
        if (xa.num === 0 && unitA === '') unitA = unitB;
        else if (xb.num === 0 && unitB === '') unitB = unitA;
        else { ok = false; break; }
      }
      texts[i] = null;
      numsA[i] = xa.num;
      deltas[i] = xb.num - xa.num;
      units[i] = unitA;
    }
    if (ok) built = { n, texts, numsA, deltas, units };
  }
  if (interpolationPlanCount >= INTERPOLATE_CACHE_MAX) {
    interpolationPlans = new Map();
    interpolationPlanCount = 0;
    inner = undefined;
  }
  if (inner === undefined) {
    inner = new Map();
    interpolationPlans.set(a, inner);
  }
  inner.set(b, built);
  interpolationPlanCount++;
  return built;
}
function interpolateValue(a, b, t) {
  if (a === b) return a;
  const plan = interpolationPlanFor(typeof a === 'string' ? a : safeString(a), typeof b === 'string' ? b : safeString(b));
  if (plan === null) return t < 0.5 ? a : b;
  const { n, texts, numsA, deltas, units } = plan;
  let out = '';
  for (let i = 0; i < n; i++) {
    const text = texts[i];
    if (text !== null) { out += text; continue; }
    out += formatNumber(numsA[i] + deltas[i] * t) + units[i];
  }
  return out;
}

export class VKeyframeEffect {
  constructor(target, keyframes, timing) {
    this.target = target;
    // Defensive (M1125 P2-1): Array.isArray on a revoked proxy throws, so
    // guard the whole normalization — hostile keyframes degrade to [].
    try { this._keyframes = Array.isArray(keyframes) ? keyframes : []; }
    catch { this._keyframes = []; }
    try { this._timing = timing && typeof timing === 'object' ? timing : normalizeTiming({}); }
    catch { this._timing = normalizeTiming({}); }
  }
  get keyframes() {
    try { return this._keyframes.map((k) => (k && typeof k === 'object' ? { ...k } : {})); }
    catch { return []; }
  }
  getTiming() {
    try { return { ...this._timing }; } catch { return normalizeTiming({}); }
  }
  getComputedTiming() {
    const timing = this._timing && typeof this._timing === 'object' ? this._timing : {};
    const dur = safeNumber(safeGet(timing, 'duration'));
    const iters = safeGet(timing, 'iterations');
    const activeRaw = dur * (typeof iters === 'number' ? iters : safeNumber(iters));
    const endTime = activeRaw + safeNumber(safeGet(timing, 'delay')) + safeNumber(safeGet(timing, 'endDelay'));
    let localTime = null;
    let progress = null;
    try {
      localTime = this._animation ? this._animation.currentTime : null;
    } catch { localTime = null; }
    try {
      progress = this._animation ? this._animation._computedProgress() : null;
    } catch { progress = null; }
    // Defensive (M1125 P2-2): never spread/enumerate the raw caller timing
    // (hostile ownKeys/getters throw) — build via per-key safe reads so a
    // throwing field degrades alone and siblings survive.
    const base = {};
    for (const [k, v] of entriesSafe(timing)) base[k] = v;
    return {
      ...base,
      endTime: Number.isFinite(endTime) ? endTime : null,
      activeDuration: Number.isFinite(activeRaw) ? activeRaw : null,
      localTime: localTime === undefined ? null : localTime,
      progress: progress === undefined ? null : progress,
    };
  }
}

export class VAnimation {
  constructor(element, keyframes, options) {
    this._target = element;
    this.target = element;
    this._doc = safeGet(element, 'ownerDocument') || null;
    this._keyframes = normalizeKeyframes(keyframes);
    assignOffsets(this._keyframes);
    this._timing = normalizeTiming(options);
    this.effect = new VKeyframeEffect(element, this._keyframes, this._timing);
    this.effect._animation = this;
    this.id = '';
    this.onfinish = null;
    this.oncancel = null;
    this.onremove = null;
    this._listeners = new Map();
    this._saved = new Map();
    this._applied = false;
    this._timer = null;
    this._hold = null;
    this._finishedAt = null;
    // HOT2: per-animation scratch reused by per-frame phase sampling plus a
    // single timer callback, so ticking does not allocate fresh closures or
    // { phase, progress } objects every frame.
    this._phaseScratch = { phase: 'idle', progress: 0 };
    this._timerCallback = () => { this._timer = null; this._tick(); };
    this._rate = this._timing.playbackRate;
    this._startStamp = this._now();
    // 负速率从终点反向起播、零速率冻结在起点（M901-fix）。
    if (this._rate < 0) this._startStamp = this._now() - this._endTimeMs() / this._rate;
    else if (this._rate === 0) this._hold = 0;
    this.playState = 'running';
    this._makeFinishedPromise();
    this._register();
    this._tick();
  }
  // ---- clock / registry ----
  _now() {
    const doc = this._doc;
    try {
      const fn = doc ? safeGet(doc, '_animationNow') : null;
      if (typeof fn === 'function') {
        const v = safeNumber(fn.call(doc));
        if (Number.isFinite(v)) return v;
      }
    } catch { /* fall through to Date.now */ }
    return Date.now();
  }
  _targetDoc() {
    const el = this._target;
    const od = safeGet(el, 'ownerDocument');
    return od || this._doc;
  }
  _register() {
    const el = this._target;
    if (el && (typeof el === 'object' || typeof el === 'function')) {
      try {
        let list = safeGet(el, '_animations');
        if (!Array.isArray(list)) {
          try { el._animations = []; list = el._animations; } catch { list = null; }
        }
        if (Array.isArray(list) && !list.includes(this)) list.push(this);
      } catch { /* frozen/hostile element: doc registry still tracks */ }
    }
    const doc = this._targetDoc();
    this._doc = doc;
    try {
      const fn = doc ? safeGet(doc, '_registerAnimation') : null;
      if (typeof fn === 'function') fn.call(doc, this);
    } catch { /* registration failure must not break animate() */ }
  }
  _unregister() {
    const el = this._target;
    try {
      const list = safeGet(el, '_animations');
      if (Array.isArray(list)) {
        const i = list.indexOf(this);
        if (i >= 0) list.splice(i, 1);
      }
    } catch { /* ignore */ }
    const doc = this._targetDoc();
    try {
      const fn = doc ? safeGet(doc, '_unregisterAnimation') : null;
      if (typeof fn === 'function') fn.call(doc, this);
      else if (this._doc) {
        const fn2 = safeGet(this._doc, '_unregisterAnimation');
        if (typeof fn2 === 'function') fn2.call(this._doc, this);
      }
    } catch { /* ignore */ }
  }
  _makeFinishedPromise() {
    let resolve; let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    // Games cancel animations without ever reading `finished`; attach a sink
    // handler so the rejection on cancel never surfaces as unhandled.
    promise.catch(() => {});
    this.finished = promise;
    this._resolveFinished = resolve;
    this._rejectFinished = reject;
  }
  // ---- timing ----
  get currentTime() {
    if (this.playState === 'idle') return null;
    if (this._hold !== null) return this._hold;
    if (this._finishedAt !== null && this._finishedAt !== undefined) return this._finishedAt;
    return (this._now() - this._startStamp) * this._rate;
  }
  set currentTime(v) {
    if (v === null || v === undefined) { this.pause(); return; }
    const n = safeNumber(v);
    if (!Number.isFinite(n)) return;
    if (this.playState === 'idle') return;
    this._seek(n);
    // paused 时 seek 到终点之后保持 paused（Spec：currentTime setter 不改变
    // playState）；下一次 play() 的 tick 会立即收尾（见 play()）。
    if (this.playState === 'running') this._tick();
  }
  get startTime() {
    if (this.playState === 'idle') return null;
    return this._startStamp - 0;
  }
  set startTime(v) {
    const n = safeNumber(v);
    if (!Number.isFinite(n)) return;
    if (this._hold !== null) this._hold = 0;
    this._startStamp = n;
    if (this.playState === 'idle') this.playState = 'paused';
  }
  get playbackRate() { return this._rate; }
  set playbackRate(v) { this.updatePlaybackRate(v); }
  _durationMs() { return this._timing.duration; }
  _totalMs() { return this._timing.duration * this._timing.iterations; }
  _endTimeMs() { return this._timing.delay + this._totalMs() + this._timing.endDelay; }
  _seek(localMs) {
    // M901-fix：paused 时 seek 必须保留冻结位（currentTime getter 优先读 _hold），
    // 否则 play() 的 _seek(_hold||0) 会把 seek 位置清零。paused seek 只改 _hold；
    // running seek 改 _startStamp 并清 _hold（playing 时无 hold）。
    if (this.playState === 'paused') { this._hold = localMs; return; }
    if (this._rate === 0) { this._hold = localMs; return; }
    this._startStamp = this._now() - localMs / this._rate;
    this._hold = null;
  }
  // HOT2: per-frame phase evaluation writes into the per-animation scratch
  // object so ticking does not allocate a fresh { phase, progress } each
  // frame; `_phaseAt` still returns a fresh copy for any other caller.
  _phaseInto(localMs, out) {
    const timing = this._timing;
    const delay = timing.delay;
    const dur = timing.duration;
    const total = dur * timing.iterations;
    const end = delay + total + timing.endDelay;
    if (localMs < delay) { out.phase = 'before'; out.progress = 0; return out; }
    const active = localMs - delay;
    if (dur === 0 || (Number.isFinite(total) && active >= total)) {
      out.phase = 'after'; out.progress = this._endProgress(); return out;
    }
    if (localMs >= end) { out.phase = 'after'; out.progress = this._endProgress(); return out; }
    const iterIndex = Math.floor(active / dur) + timing.iterationStart;
    let p = (active - Math.floor(active / dur) * dur) / dur;
    const dir = timing.direction;
    if (dir === 'reverse') p = 1 - p;
    else if (dir === 'alternate' && iterIndex % 2 === 1) p = 1 - p;
    else if (dir === 'alternate-reverse' && iterIndex % 2 === 0) p = 1 - p;
    out.phase = 'active'; out.progress = p;
    return out;
  }
  _phaseAt(localMs) {
    const ph = this._phaseInto(localMs, this._phaseScratch);
    return { phase: ph.phase, progress: ph.progress };
  }
  _endProgress() {
    const totalIters = this._timing.iterations;
    const lastIndex = Number.isFinite(totalIters) ? Math.max(0, Math.floor(totalIters) - 1) + this._timing.iterationStart : 0;
    const dir = this._timing.direction;
    if (dir === 'reverse') return 0;
    if (dir === 'alternate') return lastIndex % 2 === 1 ? 0 : 1;
    if (dir === 'alternate-reverse') return lastIndex % 2 === 0 ? 0 : 1;
    return 1;
  }
  _computedProgress() {
    const ct = this.currentTime;
    if (ct === null) return null;
    return this._phaseInto(ct, this._phaseScratch).progress;
  }
  // ---- style application ----
  _style() {
    const el = this._target;
    const style = safeGet(el, 'style');
    if (!style) return null;
    const setFn = safeGet(style, 'setProperty');
    return typeof setFn === 'function' ? style : null;
  }
  _propTracks() {
    if (this._tracks) return this._tracks;
    const tracks = new Map();
    const frames = this._keyframes;
    for (let fi = 0; fi < frames.length; fi++) {
      const frame = frames[fi];
      const pairs = entriesSafe(frame);
      for (let pi = 0; pi < pairs.length; pi++) {
        const rawKey = pairs[pi][0];
        if (NON_STYLE_KEYS.has(rawKey)) continue;
        const prop = toCamelStyleProp(rawKey);
        let list = tracks.get(prop);
        if (list === undefined) { list = []; tracks.set(prop, list); }
        list.push({ offset: frame.offset, value: pairs[pi][1] });
      }
    }
    // HOT2: keep prop/list arrays so per-frame sampling iterates indices
    // instead of allocating a Map entry pair per property per tick.
    const propNames = [];
    const trackLists = [];
    for (const [prop, list] of tracks) {
      list.sort((a, b) => a.offset - b.offset);
      propNames.push(prop);
      trackLists.push(list);
    }
    this._trackProps = propNames;
    this._trackLists = trackLists;
    this._tracks = tracks;
    return tracks;
  }
  _saveBase(prop) {
    if (this._saved.has(prop)) return;
    const style = this._style();
    if (!style) return;
    let value = '';
    let priority = '';
    try {
      const gv = safeGet(style, 'getPropertyValue');
      if (typeof gv === 'function') value = gv.call(style, prop) ?? '';
    } catch { value = ''; }
    try {
      const gp = safeGet(style, 'getPropertyPriority');
      if (typeof gp === 'function') priority = gp.call(style, prop) ?? '';
    } catch { priority = ''; }
    if (typeof value !== 'string') value = safeString(value);
    if (typeof priority !== 'string') priority = safeString(priority);
    this._saved.set(prop, { had: value !== '', value, priority });
  }
  _applyProgress(progress) {
    const style = this._style();
    if (!style || !this._keyframes.length) return;
    this._propTracks();
    const propNames = this._trackProps;
    const trackLists = this._trackLists;
    for (let ti = 0; ti < propNames.length; ti++) {
      const prop = propNames[ti];
      const track = trackLists[ti];
      this._saveBase(prop);
      let value;
      if (!track.length) continue;
      if (progress <= track[0].offset) value = track[0].value;
      else if (progress >= track[track.length - 1].offset) value = track[track.length - 1].value;
      else {
        let i = 0;
        while (i < track.length - 2 && progress > track[i + 1].offset) i++;
        const a = track[i]; const b = track[i + 1];
        const span = b.offset - a.offset;
        const local = span > 0 ? (progress - a.offset) / span : 0;
        value = interpolateValue(a.value, b.value, local);
      }
      try { style.setProperty(prop, value); } catch { /* hostile style must not break playback */ }
    }
    this._applied = true;
  }
  _restoreBase() {
    const style = this._style();
    if (!style || !this._applied) return;
    for (const [prop, saved] of this._saved) {
      try {
        if (saved.had) style.setProperty(prop, saved.value, saved.priority);
        else {
          const rp = safeGet(style, 'removeProperty');
          if (typeof rp === 'function') rp.call(style, prop);
        }
      } catch { /* ignore per-prop restore failure */ }
    }
    this._applied = false;
  }
  // ---- events ----
  addEventListener(type, listener) {
    if (typeof listener !== 'function' || !type) return;
    if (typeof type === 'symbol') return;
    const key = safeString(type);
    if (!key) return;
    if (!this._listeners.has(key)) this._listeners.set(key, []);
    this._listeners.get(key).push(listener);
  }
  removeEventListener(type, listener) {
    if (typeof type === 'symbol') return;
    const list = this._listeners.get(safeString(type));
    if (!list) return;
    const i = list.indexOf(listener);
    if (i >= 0) list.splice(i, 1);
  }
  dispatchEvent(event) {
    const type = event ? safeGet(event, 'type') : undefined;
    if (typeof type !== 'string' || !type) return true;
    this._fire(type, event, false);
    return !(safeGet(event, 'cancelable') && safeGet(event, 'defaultPrevented'));
  }
  _fire(type, event, callHandler) {
    const ev = event || new VEvent(type);
    try { if (!safeGet(ev, 'target')) ev.target = this; } catch { /* frozen event */ }
    if (callHandler) {
      const handler = type === 'finish' ? this.onfinish : type === 'cancel' ? this.oncancel : type === 'remove' ? this.onremove : null;
      if (typeof handler === 'function') {
        try { handler.call(this, ev); } catch { /* handler errors never break playback */ }
      }
    }
    const list = this._listeners.get(type);
    if (list) {
      for (const fn of [...list]) {
        try { fn.call(this, ev); } catch { /* listener errors never break playback */ }
      }
    }
  }
  // ---- lifecycle ----
  play() {
    if (this.playState === 'running') return;
    if (this.playState === 'paused') {
      const hold = this._hold === null ? 0 : this._hold;
      this.playState = 'running';
      this._seek(hold);
      this._schedule();
      this._tick();
      return;
    }
    this._finishedAt = null;
    // idle / finished: restart
    this._makeFinishedPromise();
    this._register();
    this.playState = 'running';
    this._seek(this._rate < 0 ? this._endTimeMs() : 0);
    this._schedule();
    this._tick();
    // M901-fix：负速率 restart 停在终点等推进（与 reverse-from-idle 一致），
    // 不在 play() 内瞬间 finish；tick 已应用终点进度，后续 tick 自然收尾。
  }
  pause() {
    if (this.playState !== 'running') return;
    this._hold = this.currentTime;
    this.playState = 'paused';
    this._clearTimer();
  }
  cancel() {
    if (this.playState === 'idle') return;
    this._clearTimer();
    this._restoreBase();
    this.playState = 'idle';
    this._hold = null;
    this._finishedAt = null;
    this._unregister();
    const err = new Error('Animation cancelled');
    err.name = 'AbortError';
    this._rejectFinished(err);
    this._fire('cancel', null, true);
  }
  finish() {
    if (this.playState === 'idle') return;
    if (!Number.isFinite(this._totalMs())) return;
    this._clearTimer();
    this._hold = this._endTimeMs();
    this._complete();
  }
  reverse() {
    const ct = this.currentTime;
    this._rate = this._rate === 0 ? -1 : -this._rate;
    if (this.playState === 'idle') {
      this._makeFinishedPromise();
      this._register();
      this.playState = 'running';
      this._finishedAt = null;
      this._seek(this._rate < 0 ? this._endTimeMs() : 0);
      // M901-fix：seek 到端点后 tick 的 after 相由负速率分支停留在终点进度
      // （不立即 finish），等待后续推进播到起点收尾；无需额外 stamp 修正。
    } else if (this.playState === 'finished') {
      this._finishedAt = null;
      this._makeFinishedPromise();
      this._register();
      this.playState = 'running';
      this._seek(this._rate < 0 ? this._endTimeMs() : 0);
    } else if (ct !== null) {
      this._seek(ct);
    }
    this._schedule();
    // M901-fix：from-idle reverse 不立即 tick 收尾端点（Spec: reverse 从 idle
    // 以新速率在端点启动并保持 running）；其余状态保持同步 tick 语义。
    if (!(ct === null && this._rate < 0)) this._tick();
  }
  updatePlaybackRate(rate) {
    const n = safeNumber(rate);
    if (!Number.isFinite(n)) return;
    const ct = this.currentTime;
    this._rate = n;
    if (this.playState === 'running' && ct !== null) this._seek(ct);
    else if (this._hold !== null) { /* frozen value unchanged */ }
    if (n === 0 && this.playState === 'running') this.pause();
  }
  commitStyles() {
    if (this.playState === 'idle') return;
    const ct = this.currentTime;
    let ph;
    if (ct === null) {
      ph = this._phaseScratch;
      ph.phase = 'after';
      ph.progress = this._endProgress();
    } else {
      ph = this._phaseInto(ct, this._phaseScratch);
    }
    this._applyProgress(ph.progress);
    // Bake applied values as the new baseline so cancel() restoration keeps them.
    const style = this._style();
    if (style) {
      for (const prop of this._saved.keys()) {
        let value = '';
        let priority = '';
        try {
          const gv = safeGet(style, 'getPropertyValue');
          if (typeof gv === 'function') value = gv.call(style, prop) ?? '';
        } catch { value = ''; }
        try {
          const gp = safeGet(style, 'getPropertyPriority');
          if (typeof gp === 'function') priority = gp.call(style, prop) ?? '';
        } catch { priority = ''; }
        this._saved.set(prop, { had: value !== '', value, priority });
      }
    }
    this._applied = true;
    this.cancel();
  }
  _complete(endProgressOverride) {
    this._clearTimer();
    const fill = this._timing.fill;
    const endProgress = endProgressOverride !== undefined ? endProgressOverride : this._endProgress();
    if (fill === 'forwards' || fill === 'both') this._applyProgress(endProgress);
    else this._restoreBase();
    // M901-fix：finished 后 currentTime 冻结在收尾端（负速率收尾为 0 而非终点）。
    this._finishedAt = endProgressOverride !== undefined ? 0 : this._endTimeMs();
    this.playState = 'finished';
    this._resolveFinished(this);
    this._fire('finish', null, true);
  }
  _clearTimer() {
    if (this._timer !== null && typeof this._timer === 'object' && typeof this._timer.ref === 'function') {
      // noop: only clearTimeout below matters
    }
    if (this._timer !== null && typeof clearTimeout === 'function') clearTimeout(this._timer);
    this._timer = null;
  }
  _schedule() {
    if (this._timer !== null || this.playState !== 'running') return;
    if (typeof setTimeout === 'function') {
      this._timer = setTimeout(this._timerCallback, 16);
      if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
    } else if (typeof queueMicrotask === 'function') {
      this._timer = 'microtask';
      queueMicrotask(this._timerCallback);
    }
  }
  _tick() {
    if (this.playState !== 'running') return;
    const ct = this.currentTime;
    if (ct === null) return;
    // M901-fix：负速率播到起点（currentTime<=delay 前相改为 before 且已越过起点）
    // 或正速率 seek 越过终点时，统一在 tick 收尾，避免悬挂 running。
    if (this._rate < 0 && ct <= 0 && this._hold === null && this._startStamp !== null) {
      const ph0 = this._phaseInto(ct, this._phaseScratch);
      if (ph0.phase === 'before') {
        // 反向播完停在起点进度 0（M901-fix）：fill 保留时应用起点值而非终点值。
        this._complete(0);
        return;
      }
    }
    const ph = this._phaseInto(ct, this._phaseScratch);
    if (this._totalMs() === 0 && this._durationMs() === 0) {
      const fill = this._timing.fill;
      if (fill === 'forwards' || fill === 'both') this._applyProgress(this._endProgress());
      else this._restoreBase();
      if (!this._zeroQueued) {
        this._zeroQueued = true;
        const done = () => { this._zeroQueued = false; if (this.playState === 'running') this._complete(); };
        if (typeof queueMicrotask === 'function') queueMicrotask(done);
        else done();
      }
      return;
    }
    if (ph.phase === 'before') {
      if (this._timing.fill === 'backwards' || this._timing.fill === 'both') this._applyProgress(0);
      else this._restoreBase();
    } else if (ph.phase === 'after') {
      // M901-fix：负速率时 currentTime==终点是起播点而非终点（构造 / reverse /
      // play 从终点反向启动），停留在终点进度等待推进；负速率仅在播到起点时收尾。
      if (this._rate < 0) {
        this._applyProgress(this._endProgress());
      } else {
        this._complete();
        return;
      }
    } else {
      this._applyProgress(ph.progress);
    }
    this._schedule();
  }
}
export const Animation = VAnimation;

/** Create and start an animation on an element (Element.animate body). */
export function createVAnimation(element, keyframes, options) {
  if (!element || (typeof element !== 'object' && typeof element !== 'function')) throw new TypeError('animate requires an element target');
  return new VAnimation(element, keyframes, options);
}
