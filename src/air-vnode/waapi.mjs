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
 */
import { toCamelStyleProp } from './helpers.mjs';
import { VEvent } from './events.mjs';

const NON_STYLE_KEYS = new Set(['offset', 'easing', 'composite', 'delay', 'endOffset']);
const FILL_MODES = new Set(['none', 'forwards', 'backwards', 'both']);
const DIRECTIONS = new Set(['normal', 'reverse', 'alternate', 'alternate-reverse']);

function parseTimeMs(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  const m = /^\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))(ms|s)\s*$/.exec(String(value));
  if (!m) return fallback;
  const n = Number(m[1]);
  return m[2] === 's' ? n * 1000 : n;
}

function normalizeTiming(options) {
  let opts = {};
  if (typeof options === 'number') opts = { duration: options };
  else if (options && typeof options === 'object') opts = options;
  // KeyframeAnimationOptions.playbackRate（M901-fix）：animate 的初始速率，
  // 负值从终点反向播放、0 冻结在起点语义；非法/缺省回退 1。
  const optRate = Number(opts.playbackRate);
  const playbackRate = opts.playbackRate !== undefined && Number.isFinite(optRate) ? optRate : 1;
  const duration = Math.max(0, parseTimeMs(opts.duration, 0));
  const delay = parseTimeMs(opts.delay, 0);
  let iterations = opts.iterations === undefined ? 1 : opts.iterations;
  if (iterations === 'Infinity') iterations = Infinity;
  else {
    const n = Number(iterations);
    iterations = Number.isFinite(n) && n > 0 ? n : (iterations === Infinity ? Infinity : 1);
    if (opts.iterations === Infinity) iterations = Infinity;
  }
  const direction = DIRECTIONS.has(opts.direction) ? opts.direction : 'normal';
  const fill = FILL_MODES.has(opts.fill) ? opts.fill : 'none';
  return {
    duration,
    delay,
    endDelay: Math.max(0, parseTimeMs(opts.endDelay, 0)),
    iterations,
    iterationStart: (() => { const n = Number(opts.iterationStart); return Number.isFinite(n) && n > 0 ? n : 0; })(),
    direction,
    easing: typeof opts.easing === 'string' && opts.easing ? opts.easing : 'linear',
    fill,
    composite: typeof opts.composite === 'string' && opts.composite ? opts.composite : 'replace',
    playbackRate,
  };
}

function normalizeKeyframes(keyframes) {
  if (keyframes === null || keyframes === undefined) return [];
  let frames = [];
  if (Array.isArray(keyframes)) {
    frames = keyframes.filter((k) => k && typeof k === 'object');
  } else if (typeof keyframes === 'object') {
    // PropertyIndexedKeyframes: { transform: [...], opacity: [...], offset: [...] }
    const keys = Object.keys(keyframes).filter((k) => !NON_STYLE_KEYS.has(k) && typeof keyframes[k] !== 'string' && keyframes[k] !== null && typeof keyframes[k] === 'object' && typeof keyframes[k].length === 'number');
    if (keys.length && keys.every((k) => Array.isArray(keyframes[k]))) {
      const count = Math.max(...keys.map((k) => keyframes[k].length), 0);
      frames = [];
      for (let i = 0; i < count; i++) {
        const frame = {};
        for (const k of keys) frame[k] = keyframes[k][i];
        if (Array.isArray(keyframes.offset)) frame.offset = keyframes.offset[i];
        frames.push(frame);
      }
    } else {
      frames = [keyframes];
    }
  }
  return frames.map((frame) => {
    const out = {};
    for (const [k, v] of Object.entries(frame)) {
      if (k === 'offset') {
        const n = Number(v);
        out.offset = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : undefined;
      } else if (k === 'easing' || k === 'composite') {
        out[k] = v;
      } else if (v === null || v === undefined) {
        // skip null-valued properties
      } else {
        out[k] = typeof v === 'number' ? String(v) : String(v).trim();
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
function splitNumericTokens(value) {
  const out = [];
  const re = /([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)([a-z%]*)/gi;
  let last = 0;
  let m;
  while ((m = re.exec(value)) !== null) {
    out.push({ text: value.slice(last, m.index) });
    out.push({ num: Number(m[1]), unit: m[2].toLowerCase() });
    last = m.index + m[0].length;
  }
  out.push({ text: value.slice(last) });
  return out;
}
function formatNumber(n) {
  if (!Number.isFinite(n)) return String(n);
  const r = Math.round(n * 10000) / 10000;
  return String(Object.is(r, -0) ? 0 : r);
}
/** Numeric-token interpolation; null when structures are incompatible. */
function interpolateNumeric(a, b, t) {
  const ta = splitNumericTokens(a);
  const tb = splitNumericTokens(b);
  if (ta.length !== tb.length) return null;
  let out = '';
  for (let i = 0; i < ta.length; i++) {
    const xa = ta[i]; const xb = tb[i];
    if (xa.text !== undefined) {
      if (xb.text !== xa.text) return null;
      out += xa.text;
      continue;
    }
    let unitA = xa.unit; let unitB = xb.unit;
    if (unitA !== unitB) {
      if (xa.num === 0 && unitA === '') unitA = unitB;
      else if (xb.num === 0 && unitB === '') unitB = unitA;
      else return null;
    }
    out += formatNumber(xa.num + (xb.num - xa.num) * t) + unitA;
  }
  return out;
}
function interpolateValue(a, b, t) {
  if (a === b) return a;
  const numeric = interpolateNumeric(a, b, t);
  if (numeric !== null) return numeric;
  return t < 0.5 ? a : b;
}

export class VKeyframeEffect {
  constructor(target, keyframes, timing) {
    this.target = target;
    this._keyframes = keyframes;
    this._timing = timing;
  }
  get keyframes() { return this._keyframes.map((k) => ({ ...k })); }
  getTiming() { return { ...this._timing }; }
  getComputedTiming() {
    const endTime = this._timing.duration * this._timing.iterations + this._timing.delay + this._timing.endDelay;
    return {
      ...this._timing,
      endTime: Number.isFinite(endTime) ? endTime : null,
      activeDuration: this._timing.duration * this._timing.iterations,
      localTime: this._animation ? this._animation.currentTime : null,
      progress: this._animation ? this._animation._computedProgress() : null,
    };
  }
}

export class VAnimation {
  constructor(element, keyframes, options) {
    this._target = element;
    this.target = element;
    this._doc = element && element.ownerDocument ? element.ownerDocument : null;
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
    if (doc && typeof doc._animationNow === 'function') {
      const v = Number(doc._animationNow());
      if (Number.isFinite(v)) return v;
    }
    return Date.now();
  }
  _targetDoc() {
    const el = this._target;
    return el && el.ownerDocument ? el.ownerDocument : this._doc;
  }
  _register() {
    const el = this._target;
    if (el && typeof el === 'object') {
      if (!Array.isArray(el._animations)) el._animations = [];
      if (!el._animations.includes(this)) el._animations.push(this);
    }
    const doc = this._targetDoc();
    this._doc = doc;
    if (doc && typeof doc._registerAnimation === 'function') doc._registerAnimation(this);
  }
  _unregister() {
    const el = this._target;
    if (el && Array.isArray(el._animations)) {
      const i = el._animations.indexOf(this);
      if (i >= 0) el._animations.splice(i, 1);
    }
    const doc = this._targetDoc();
    if (doc && typeof doc._unregisterAnimation === 'function') doc._unregisterAnimation(this);
    else if (this._doc && typeof this._doc._unregisterAnimation === 'function') this._doc._unregisterAnimation(this);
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
    const n = Number(v);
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
    const n = Number(v);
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
  _phaseAt(localMs) {
    const { delay } = this._timing;
    const total = this._totalMs();
    const end = this._endTimeMs();
    if (localMs < delay) return { phase: 'before', progress: 0 };
    const active = localMs - delay;
    if (this._durationMs() === 0 || (Number.isFinite(total) && active >= total)) {
      return { phase: 'after', progress: this._endProgress() };
    }
    if (localMs >= end) return { phase: 'after', progress: this._endProgress() };
    const iterIndex = Math.floor(active / this._durationMs()) + this._timing.iterationStart;
    let p = (active - Math.floor(active / this._durationMs()) * this._durationMs()) / this._durationMs();
    const dir = this._timing.direction;
    if (dir === 'reverse') p = 1 - p;
    else if (dir === 'alternate' && iterIndex % 2 === 1) p = 1 - p;
    else if (dir === 'alternate-reverse' && iterIndex % 2 === 0) p = 1 - p;
    return { phase: 'active', progress: p };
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
    return this._phaseAt(ct).progress;
  }
  // ---- style application ----
  _style() {
    const el = this._target;
    return el && el.style && typeof el.style.setProperty === 'function' ? el.style : null;
  }
  _propTracks() {
    if (this._tracks) return this._tracks;
    const tracks = new Map();
    for (const frame of this._keyframes) {
      for (const [rawKey, value] of Object.entries(frame)) {
        if (NON_STYLE_KEYS.has(rawKey)) continue;
        const prop = toCamelStyleProp(rawKey);
        if (!tracks.has(prop)) tracks.set(prop, []);
        tracks.get(prop).push({ offset: frame.offset, value });
      }
    }
    for (const list of tracks.values()) list.sort((a, b) => a.offset - b.offset);
    this._tracks = tracks;
    return tracks;
  }
  _saveBase(prop) {
    if (this._saved.has(prop)) return;
    const style = this._style();
    if (!style) return;
    const value = typeof style.getPropertyValue === 'function' ? style.getPropertyValue(prop) : '';
    const priority = typeof style.getPropertyPriority === 'function' ? style.getPropertyPriority(prop) : '';
    this._saved.set(prop, { had: value !== '', value, priority });
  }
  _applyProgress(progress) {
    const style = this._style();
    if (!style || !this._keyframes.length) return;
    for (const [prop, track] of this._propTracks()) {
      this._saveBase(prop);
      let value;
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
      style.setProperty(prop, value);
    }
    this._applied = true;
  }
  _restoreBase() {
    const style = this._style();
    if (!style || !this._applied) return;
    for (const [prop, saved] of this._saved) {
      if (saved.had) style.setProperty(prop, saved.value, saved.priority);
      else if (typeof style.removeProperty === 'function') style.removeProperty(prop);
    }
    this._applied = false;
  }
  // ---- events ----
  addEventListener(type, listener) {
    if (typeof listener !== 'function' || !type) return;
    const key = String(type);
    if (!this._listeners.has(key)) this._listeners.set(key, []);
    this._listeners.get(key).push(listener);
  }
  removeEventListener(type, listener) {
    const list = this._listeners.get(String(type));
    if (!list) return;
    const i = list.indexOf(listener);
    if (i >= 0) list.splice(i, 1);
  }
  dispatchEvent(event) {
    if (!event || typeof event.type !== 'string') return true;
    this._fire(event.type, event, false);
    return !(event.cancelable && event.defaultPrevented);
  }
  _fire(type, event, callHandler) {
    const ev = event || new VEvent(type);
    ev.target = ev.target || this;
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
    const n = Number(rate);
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
    const ph = ct === null ? { phase: 'after', progress: this._endProgress() } : this._phaseAt(ct);
    this._applyProgress(ph.progress);
    // Bake applied values as the new baseline so cancel() restoration keeps them.
    const style = this._style();
    if (style) {
      for (const prop of this._saved.keys()) {
        const value = style.getPropertyValue(prop);
        this._saved.set(prop, { had: value !== '', value, priority: style.getPropertyPriority(prop) });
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
      this._timer = setTimeout(() => { this._timer = null; this._tick(); }, 16);
      if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
    } else if (typeof queueMicrotask === 'function') {
      this._timer = 'microtask';
      queueMicrotask(() => { this._timer = null; this._tick(); });
    }
  }
  _tick() {
    if (this.playState !== 'running') return;
    const ct = this.currentTime;
    if (ct === null) return;
    // M901-fix：负速率播到起点（currentTime<=delay 前相改为 before 且已越过起点）
    // 或正速率 seek 越过终点时，统一在 tick 收尾，避免悬挂 running。
    if (this._rate < 0 && ct <= 0 && this._hold === null && this._startStamp !== null) {
      const ph0 = this._phaseAt(ct);
      if (ph0.phase === 'before') {
        // 反向播完停在起点进度 0（M901-fix）：fill 保留时应用起点值而非终点值。
        this._complete(0);
        return;
      }
    }
    const ph = this._phaseAt(ct);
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
  if (!element || typeof element !== 'object') throw new TypeError('animate requires an element target');
  return new VAnimation(element, keyframes, options);
}
