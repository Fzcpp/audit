// Minimal silent WebAudio graph shim for host audio.
//
// createAudioShim({ env, output?, decodeAudioData?, sampleRate?, now? }) returns
// { AudioContext, webkitAudioContext, installOn(win), dispose, diagnostics }.
//
// Without an injected output (or output.sink) every node is recorded only:
// graph connections, AudioParam automation events, oscillator / buffer-source
// start/stop lifecycles and decoded buffers live in shim diagnostics with zero
// audible output. With output.sink (a plain object carrying optional
// onConnect / onDisconnect / onOscillatorStart / onOscillatorStop /
// onBufferSourceStart / onBufferSourceStop / onParam / onParamEvent /
// onStateChange hooks, all invoked fail-safely) the same calls are
// additionally mirrored to the real host sink. Param events forwarded to the
// sink carry { node, nodeKind, param, type, value, time, ... } so a host sink
// can mirror gain/frequency automation ramps.
//
// Context clock: currentTime is derived from the injected now() (seconds)
// or env clock / performance.now, frozen while suspended/closed.
// decodeAudioData delegates to options.decodeAudioData (or env decode hook)
// when provided; otherwise it estimates a silent buffer from byte length and
// records a decode-diagnostic. Invalid arguments fail closed with structured
// AirAudioError codes (see errors.mjs); nothing touches bare host globals and
// no Node builtins are imported, so the module runs in browsers and Node.
//
// Lifecycle note: stop(when) schedules node end on the next microtask
// regardless of the requested time (the silent graph has no playback
// timeline); onended therefore fires while currentTime may still be earlier
// than `when`. Callers must not rely on timeline-accurate end timing.
//
// Localized gaps implemented (M592): connect() also accepts an AudioParam
// destination (recorded as a param edge, returns the param); disconnect(x)
// mirrors the edge kind — a param target removes only that param edge, a node
// target removes only that node edge, and no argument removes every edge —
// and each removed param edge notifies sink.onDisconnect exactly like a node
// edge, on disconnect(), close() and dispose() alike; osc/buffer-source
// start/stop reject negative times; BufferSource.start() rejects a non-buffer
// buffer shape; decodeAudioData rejects on a closed context through
// errorCallback as well as the promise, and rejects non-finite / negative
// byteLength views up front. Autoplay gating stays permissive by design:
// contexts start `running` and start() is accepted while `suspended` — games
// that gate playback on a user gesture call resume() themselves, and the shim
// records the scheduling either way (see report).
//
// Localized follow-ups (M602): re-connecting an already-recorded edge is a
// no-op for the sink (one edge, one onConnect), diagnostics count param edges
// alongside node edges, a throwing injected clock / decoder clock can no
// longer break currentTime, suspend(), resume() or close() (falling back to
// the last known time), and decoder results with non-finite or negative
// durations, a malformed wrap sampleRate, or an oversized wrap length fail
// closed as DECODE_FAILED instead of leaking a raw RangeError or silently
// wrapping to a zero-length buffer.
//
// Localized gaps (M617): DynamicsCompressor params clamp to their spec
// ranges; BufferSource loopStart/loopEnd clamp to [0, buffer.duration] and
// reject non-finite or (while looping) inverted ranges; setValueCurveAtTime
// rejects empty curves, zero durations and non-finite entries; channel
// merger/splitter expose the public numberOfInputs/numberOfOutputs counts.
// Natural end-of-buffer onended timing and suspended-state scheduling still
// have no playback timeline (see the lifecycle note above, and the report).
//
// Localized follow-ups (M651): AnalyserNode fftSize is a validated accessor
// (power of two in 32..32768) with frequencyBinCount derived as fftSize/2;
// enabling BufferSource loop over an inverted range throws like an inverted
// assignment while looping; decodeAudioData failures are counted per context
// (decodeFailures in diagnostics).
//
// Localized follow-ups (M729): AudioBuffer copyFromChannel/copyToChannel honor
// the bufferOffset argument (negative/non-finite offsets throw, fractional
// offsets truncate, past-end copies nothing) and reject plain arrays;
// AnalyserNode minDecibels/maxDecibels/smoothingTimeConstant are validated
// accessors (smoothing in [0,1], min < max) and byte time-domain silence is
// 128; DelayNode is a dedicated node class instead of a GainNode with its
// _kind overwritten (which leaked a gain param); BiquadFilter
// getFrequencyResponse requires equal-length arrays; createPeriodicWave and
// OscillatorNode.setPeriodicWave require equal-length non-empty real/imag.
//
// Localized follow-ups (M805): AudioBufferShim channelData must match
// numberOfChannels with equal-length typed-array channels (plain arrays /
// count or length mismatches fail closed, and the buffer is normalized to a
// private Float32Array copy so host mutation cannot alias it);
// AudioNode channelCount/channelCountMode/channelInterpretation and
// Destination maxChannelCount are validated accessors; connect/disconnect
// validate the output/input selectors; AnalyserNode get*Data require
// correctly-typed arrays and fail with a structured INVALID_ARGUMENT instead
// of a raw TypeError; BufferSource.buffer assignments fail closed on
// non-buffer-like shapes with INVALID_STATE, matching start().
//
// Localized follow-ups (M865): WaveShaperNode and ConvolverNode node
// families (M837 follow-up scopes) with validated curve/buffer accessors;
// port-arity guards now read numberOfInputs/numberOfOutputs for
// channel-merger/splitter (spec-valid channel ports are no longer rejected
// by the channelCount heuristic) and reject destination-sourced connects and
// output selectors beyond a node's output count; DelayNode exposes a
// read-only maxDelayTime synced to its delayTime cap; setPeriodicWave flips
// the oscillator type to 'custom' per spec; AudioBuffer honors the spec
// `length` init option and PeriodicWave copies are deep-frozen. Natural-end /
// onended timeline scheduling (M617 gap 5/6) still has no playback timeline.
//
// Localized follow-ups (M917): resume()/suspend()/close() settle on a later
// microtask and fire statechange handlers there (never synchronously inside
// the call, so a game gating a transition on resume().then() unlocks in
// order); decodeAudioData is fully async (callbacks and promise rejection
// land after the caller returns, hostile byteLength getters fail closed as a
// rejection, and a callback-only caller never leaves an unhandled rejection);
// ended one-shot sources/oscillators detach from the tracked node set so
// rapid retrigger loops stay bounded; HTMLAudioElementShim adds the silent
// HTMLAudio surface (play() always returns a Promise, currentTime advances
// on the injected clock, ended/canplaythrough/error events fire async).
//
// Localized follow-ups (M837): createPanner() is a dedicated PannerNodeShim
// (M617 gap 7, deferred by M729/M805) with spec-default position/orientation
// AudioParams, validated panningModel/distanceModel enums and finite
// refDistance/maxDistance/rolloff/cone fields, plus legacy
// setPosition/setOrientation setters; the AudioListener gains the legacy
// setPosition/setOrientation setters over its existing nine params; every
// node exposes numberOfInputs/numberOfOutputs and gain-destination channel
// counts (destination.numberOfChannels) for port-arity checks; connect/
// disconnect additionally reject output/input selectors at or beyond the
// node's channel count; AnalyserNode float get*Data now fill only the
// available samples instead of the whole oversized array. Natural-end /
// onended timeline scheduling (M617 gap 5/6) still has no playback timeline.
//
// Localized follow-ups (M1061): unlock/resume, decode and playback error
// resilience. Host/sink hooks and listeners returning Promises have rejections
// caught (including autoplay NotAllowedError) so fire-and-forget game calls
// never emit unhandledRejection; host play/start/stop/resume failures are
// recorded as bounded structured audio errors (getAudioErrors()). resume()
// dedupes concurrent in-flight calls in the same state epoch (suspend()/close()
// invalidate the slot so a post-suspend gesture starts a fresh host resume)
// and only flips suspended -> running once the host/native resume promise
// fulfills (state stays suspended on rejection or resumeTimeoutMs timeout,
// recorded via getAudioErrors(), and a later gesture can retry). Injected decodeAudioData hooks support both
// promise-style (data, context) and legacy callback-style (data, success,
// error) signatures with a settle-once guard so callback+promise doubles never
// double-settle, double-count or double-notify. HTMLAudioElementShim.play()
// catches host play() sync throws and Promise rejections, records them and
// still resolves quietly.

import { AIR_AUDIO_ERROR_CODES as CODES, createAirAudioError } from './errors.mjs';

const DEFAULT_SAMPLE_RATE = 48000;
// Upper bound on tracked one-shot nodes kept after they end. Ended
// oscillators / buffer sources detach themselves (M917); this cap only
// backstops callers that never stop() (a long pad oscillator stays tracked
// as live, so the cap is generous and only the oldest ended nodes drop).
const MAX_TRACKED_ENDED_NODES = 1024;
// Hard bound on the tracked-node registry per context. Ended one-shots and
// disconnect()ed nodes untrack immediately; everything else counts toward
// this cap and the oldest non-live nodes are evicted first (bounded-graph
// backstop for retrigger loops that never disconnect).
const MAX_TRACKED_NODES = 2048;
// Largest frame count the plain decoder-result wrap will allocate
// (about 12.4 hours at 48 kHz); larger results fail closed as DECODE_FAILED.
const MAX_DECODE_WRAP_FRAMES = 2 ** 31 - 1;
const MAX_AUDIO_ERRORS = 64;
const DEFAULT_CALLBACK_DECODE_TIMEOUT_MS = 5000;
const DEFAULT_RESUME_TIMEOUT_MS = 5000;
const NODE_KINDS = new Set([
  'destination', 'gain', 'oscillator', 'buffer-source', 'biquad-filter',
  'dynamics-compressor', 'stereo-panner', 'panner', 'wave-shaper', 'convolver',
]);
const PANNING_MODELS = new Set(['equalpower', 'HRTF']);
const DISTANCE_MODELS = new Set(['linear', 'inverse', 'exponential']);
const BIQUAD_TYPES = new Set([
  'lowpass', 'highpass', 'bandpass', 'lowshelf', 'highshelf', 'peaking', 'notch', 'allpass',
]);
const OSC_TYPES = new Set(['sine', 'square', 'sawtooth', 'triangle', 'custom']);

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function coerceFinite(value) {
  let n;
  try {
    n = Number(value);
  } catch {
    return null;
  }
  return Number.isFinite(n) ? n : null;
}

function clampParamValue(value, min, max, fallback) {
  const n = coerceFinite(value);
  if (n === null) return fallback;
  if (min !== undefined && n < min) return min;
  if (max !== undefined && n > max) return max;
  return n;
}

function assertContextOpen(context, method, kind) {
  if (context && context._state === 'closed') {
    throw createAirAudioError(Error, CODES.CLOSED,
      method + ' called on a closed context', { method, kind });
  }
}

function assertSameContext(owner, destination, method) {
  const ownerCtx = owner && owner._context;
  const destCtx = destination && destination._context;
  if (ownerCtx && destCtx && ownerCtx !== destCtx) {
    throw createAirAudioError(TypeError, CODES.INVALID_NODE,
      method + ' cannot connect nodes from different contexts',
      { kind: owner._kind, method });
  }
}

function detachEdge(source, destination) {
  source._connections.delete(destination);
  if (destination && Array.isArray(destination._inputs)) {
    destination._inputs = destination._inputs.filter((n) => n !== source);
  }
}

function notifyDisconnect(source, destination) {
  if (typeof source._onDisconnect === 'function') {
    invokeSafeAsync(source._onDisconnect, source, [source, destination || null]);
  }
}

function safeGet(value, key) {
  try { return value[key]; } catch { return undefined; }
}

function safeCall(fn, thisArg, args) {
  invokeSafeAsync(fn, thisArg, args);
}

// Invoke a host/sink hook or listener that may be sync, return a Promise, or
// return a thenable whose .then getter throws. Rejections are always absorbed
// on a branch promise so fire-and-forget calls never emit unhandledRejection.
// onError (when provided) receives structured error info; its own throws are
// swallowed so error recording can never break the caller.
function invokeSafeAsync(fn, thisArg, args, onError) {
  let result;
  try {
    result = fn.apply(thisArg, args);
  } catch (cause) {
    if (typeof onError === 'function') {
      try { onError(cause); } catch { /* error hook isolated */ }
    }
    return undefined;
  }
  if (result === null || result === undefined) return undefined;
  let then;
  try { then = result.then; } catch (cause) {
    if (typeof onError === 'function') {
      try { onError(cause); } catch { /* error hook isolated */ }
    }
    return undefined;
  }
  if (typeof then !== 'function') return result;
  try {
    Promise.resolve(result).then(
      (value) => value,
      (cause) => {
        if (typeof onError === 'function') {
          try { onError(cause); } catch { /* error hook isolated */ }
        }
        return undefined;
      },
    ).catch(() => {});
  } catch (cause) {
    if (typeof onError === 'function') {
      try { onError(cause); } catch { /* error hook isolated */ }
    }
  }
  return undefined;
}

function errorCauseName(cause) {
  if (!cause || (typeof cause !== 'object' && typeof cause !== 'function')) return null;
  const name = safeGet(cause, 'name');
  return typeof name === 'string' && name ? name : null;
}

function errorCauseCode(cause) {
  if (!cause || (typeof cause !== 'object' && typeof cause !== 'function')) return null;
  const code = safeGet(cause, 'code');
  if (typeof code === 'string' && code) return code;
  if (typeof code === 'number' && Number.isFinite(code)) return code;
  return null;
}

function errorCauseMessage(cause) {
  if (cause === undefined || cause === null) return 'unknown audio host error';
  const msg = safeGet(cause, 'message');
  if (typeof msg === 'string' && msg) return msg;
  try { return String(cause); } catch { return 'unprintable audio host error'; }
}

function toStructuredAudioError(cause, fallbackCode, operation, details) {
  if (cause && safeGet(cause, 'name') === 'AirAudioError'
    && typeof safeGet(cause, 'code') === 'string') {
    return cause;
  }
  return createAirAudioError(Error, fallbackCode,
    operation + ' failed: ' + errorCauseMessage(cause),
    { operation, causeName: errorCauseName(cause), ...(details || {}) },
    cause);
}



// Queue a zero-arg callback on a later microtask. Never runs synchronously:
// game code that chains `.then()` / callbacks off audio promises must observe
// the state as of after the initiating call returns.
function deferMicrotask(fn) {
  Promise.resolve().then(fn);
}

function teardownConnections(context) {
  if (!context || !(context._nodes instanceof Set)) return;
  const nodes = Array.from(context._nodes);
  for (const node of nodes) {
    for (const dest of Array.from(node._connections)) {
      detachEdge(node, dest);
      notifyDisconnect(node, dest);
    }
    node._connections.clear();
    for (const param of Array.from(node._paramConnections)) {
      notifyDisconnect(node, param);
    }
    node._paramConnections.clear();
  }
  for (const node of nodes) {
    if (Array.isArray(node._inputs)) node._inputs.length = 0;
  }
}

// ---------------------------------------------------------------------------
// AudioBuffer
// ---------------------------------------------------------------------------

export class AudioBufferShim {
  constructor(init) {
    // Explicitly provided init fields fail closed; omitted fields default.
    let count = 1;
    let rate = DEFAULT_SAMPLE_RATE;
    if (init && init.numberOfChannels !== undefined) {
      if (!Number.isInteger(init.numberOfChannels) || init.numberOfChannels < 1 || init.numberOfChannels > 32) {
        throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
          'AudioBuffer numberOfChannels must be an integer in 1..32',
          { numberOfChannels: init.numberOfChannels });
      }
      count = init.numberOfChannels;
    }
    if (init && init.sampleRate !== undefined) {
      if (!finiteNumber(init.sampleRate) || init.sampleRate <= 0) {
        throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
          'AudioBuffer sampleRate must be positive and finite',
          { sampleRate: init.sampleRate });
      }
      rate = init.sampleRate;
    }
    this._numberOfChannels = count;
    this._sampleRate = rate;
    // Spec `length` (frame count): real AudioBufferOptions carries length and
    // the buffer is sized to it (M865 probe: `{length: 10}` read back 0).
    // Explicit channelData wins over `length` below; both provided must agree
    // (validated after channelData normalization). A non-integer / negative
    // length fails closed, mirroring createBuffer.
    let explicitLength = null;
    if (init && init.length !== undefined) {
      if (!Number.isInteger(init.length) || init.length < 0) {
        throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
          'AudioBuffer length must be a non-negative integer',
          { length: init.length });
      }
      explicitLength = init.length;
    }
    if (init && init.channelData !== undefined) {
      if (!Array.isArray(init.channelData)
        || init.channelData.some((ch) => !ch || typeof ch.length !== 'number')) {
        throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
          'AudioBuffer channelData must be an array of typed arrays');
      }
      this._channelData = init.channelData;
    } else {
      const frames = explicitLength === null ? 0 : explicitLength;
      this._channelData = Array.from({ length: count }, () => new Float32Array(frames));
    }
    // Channel-data integrity (M805): the channel set must match
    // numberOfChannels exactly, every channel must be a typed array, and all
    // channels must share one length; otherwise length/duration/channels
    // contradict each other (probe: 1 channel declared with 2 arrays read
    // back, mismatched lengths gave duration from channel 0 only). Explicit
    // channelData is normalized to a private Float32Array copy per channel so
    // later host mutation of the source arrays cannot rewrite the buffer.
    if (init && init.channelData !== undefined) {
      if (this._channelData.length !== count) {
        throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
          'AudioBuffer channelData length must equal numberOfChannels',
          { numberOfChannels: count, channelDataLength: this._channelData.length });
      }
      const frameCount = this._channelData.length > 0 ? this._channelData[0].length : 0;
      for (const channel of this._channelData) {
        if (!ArrayBuffer.isView(channel) || channel instanceof DataView
          || channel.length !== frameCount) {
          throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
            'AudioBuffer channelData must be equal-length typed arrays',
            { numberOfChannels: count });
        }
      }
      this._channelData = this._channelData.map((channel) => Float32Array.from(channel));
      if (explicitLength !== null && explicitLength !== frameCount) {
        throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
          'AudioBuffer length must equal the channelData frame count',
          { length: explicitLength, channelDataLength: frameCount });
      }
    }
    this._length = this._channelData.length > 0 ? this._channelData[0].length : 0;
  }

  get numberOfChannels() { return this._numberOfChannels; }
  get length() { return this._length; }
  get sampleRate() { return this._sampleRate; }
  get duration() { return this._length / this._sampleRate; }

  getChannelData(channel) {
    const index = Number(channel);
    if (!Number.isInteger(index) || index < 0 || index >= this._channelData.length) {
      throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
        'getChannelData channel out of range', { channel: channel });
    }
    return this._channelData[index];
  }

  // copyFromChannel/copyToChannel take an optional bufferOffset (frame index,
  // default 0). Spec: a negative or non-finite offset throws; a non-negative
  // non-integer offset truncates toward zero; an offset past the end copies
  // nothing. Destinations/sources must be real typed arrays (plain JS arrays
  // throw a TypeError, matching the native surface).
  _copyOffset(offset) {
    if (offset === undefined) return 0;
    const n = coerceFinite(offset);
    if (n === null || n < 0) {
      throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
        'AudioBuffer copy offset must be finite and non-negative', { offset });
    }
    return Math.floor(n);
  }

  copyFromChannel(dest, channel, bufferOffset) {
    const src = this.getChannelData(channel);
    if (!dest || typeof dest.length !== 'number' || typeof dest.set !== 'function'
      || !ArrayBuffer.isView(dest)) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'copyFromChannel requires a typed-array destination');
    }
    const off = this._copyOffset(bufferOffset);
    if (off >= src.length) return;
    dest.set(src.subarray(off, off + dest.length));
  }

  copyToChannel(src, channel, bufferOffset) {
    const dest = this.getChannelData(channel);
    if (!src || typeof src.length !== 'number' || typeof src.subarray !== 'function'
      || !ArrayBuffer.isView(src)) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'copyToChannel requires a typed-array source');
    }
    const off = this._copyOffset(bufferOffset);
    if (off >= dest.length) return;
    dest.set(src.subarray(0, Math.min(src.length, dest.length - off)), off);
  }
}

// ---------------------------------------------------------------------------
// AudioParam with recorded automation
// ---------------------------------------------------------------------------

export class AudioParamShim {
  constructor(owner, name, intrinsic, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    this._owner = owner;
    this._name = name;
    this._intrinsic = intrinsic;
    this._minValue = o.minValue;
    this._maxValue = o.maxValue;
    this._value = intrinsic;
    this._events = [];
    this._onEvent = typeof o.onEvent === 'function' ? o.onEvent : null;
  }

  get value() { return this._value; }

  set value(next) {
    const n = coerceFinite(next);
    if (n === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'AudioParam value must be a finite number', { param: this._name, value: next });
    }
    this._value = clampParamValue(n, this._minValue, this._maxValue, this._value);
    this._record({ type: 'set-value', value: this._value });
  }

  get defaultValue() { return this._intrinsic; }
  get minValue() { return this._minValue === undefined ? -Infinity : this._minValue; }
  get maxValue() { return this._maxValue === undefined ? Infinity : this._maxValue; }

  _record(event) {
    const ownerKind = this._owner && this._owner._kind ? this._owner._kind : undefined;
    const rec = ownerKind === undefined
      ? { param: this._name, ...event }
      : { nodeKind: ownerKind, param: this._name, ...event };
    rec.node = this._owner || null;
    rec.paramObject = this;
    this._events.push(rec);
    if (this._onEvent) {
      invokeSafeAsync(this._onEvent, null, [rec]);
    }
    return this;
  }

  _clamp(value) {
    return clampParamValue(value, this._minValue, this._maxValue, value);
  }

  _requireTime(method, time) {
    const t = coerceFinite(time);
    if (t === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        method + ' requires a finite time', { param: this._name });
    }
    if (t < 0) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        method + ' time must be non-negative', { param: this._name, time: t });
    }
    return t;
  }

  setValueAtTime(value, time) {
    const v = coerceFinite(value);
    const t = this._requireTime('setValueAtTime', time);
    if (v === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'setValueAtTime value must be a finite number', { param: this._name });
    }
    this._value = this._clamp(v);
    return this._record({ type: 'setValueAtTime', value: this._value, time: t });
  }

  linearRampToValueAtTime(value, time) {
    const v = coerceFinite(value);
    const t = this._requireTime('linearRampToValueAtTime', time);
    if (v === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'linearRampToValueAtTime value must be a finite number', { param: this._name });
    }
    this._value = this._clamp(v);
    return this._record({ type: 'linearRampToValueAtTime', value: this._value, time: t });
  }

  exponentialRampToValueAtTime(value, time) {
    const v = coerceFinite(value);
    const t = this._requireTime('exponentialRampToValueAtTime', time);
    if (v === null || v <= 0) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'exponentialRampToValueAtTime requires a positive finite value', { param: this._name, value: value });
    }
    if (this._value <= 0) {
      throw createAirAudioError(Error, CODES.INVALID_STATE,
        'exponentialRampToValueAtTime requires a positive starting value', { param: this._name });
    }
    this._value = this._clamp(v);
    return this._record({ type: 'exponentialRampToValueAtTime', value: this._value, time: t });
  }

  setTargetAtTime(target, startTime, timeConstant) {
    const v = coerceFinite(target);
    const t = this._requireTime('setTargetAtTime', startTime);
    const tc = coerceFinite(timeConstant);
    if (v === null || tc === null || tc < 0) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'setTargetAtTime requires finite target/startTime and a non-negative timeConstant', { param: this._name });
    }
    this._value = this._clamp(v);
    return this._record({ type: 'setTargetAtTime', value: this._value, time: t, timeConstant: tc });
  }

  cancelScheduledValues(time) {
    if (time === undefined) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'cancelScheduledValues requires a finite non-negative time', { param: this._name });
    }
    const t = this._requireTime('cancelScheduledValues', time);
    this._events = this._events.filter((e) => !(typeof e.time === 'number' && e.time >= t));
    return this._record({ type: 'cancelScheduledValues', time: t });
  }

  cancelAndHoldAtTime(time) {
    const t = this._requireTime('cancelAndHoldAtTime', time);
    this._events = this._events.filter((e) => !(typeof e.time === 'number' && e.time > t));
    return this._record({ type: 'cancelAndHoldAtTime', time: t });
  }

  setValueCurveAtTime(values, startTime, duration) {
    const t = this._requireTime('setValueCurveAtTime', startTime);
    const d = coerceFinite(duration);
    if (!values || typeof values.length !== 'number' || d === null || d <= 0) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'setValueCurveAtTime requires curve values, startTime and a positive duration', { param: this._name });
    }
    const curve = Array.from(values);
    // An empty curve or a zero duration is a spec exception: fail closed
    // instead of silently recording a no-op automation event.
    if (curve.length === 0 || curve.some((entry) => coerceFinite(entry) === null)) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'setValueCurveAtTime requires a non-empty curve of finite numbers', { param: this._name });
    }
    const last = coerceFinite(curve[curve.length - 1]);
    if (last !== null) this._value = this._clamp(last);
    return this._record({ type: 'setValueCurveAtTime', values: curve, time: t, duration: d });
  }

  // Snapshot of recorded automation events (for tests / diagnostics).
  getEvents() {
    return this._events.map((e) => ({ ...e }));
  }

  _clearEvents() {
    this._events.length = 0;
  }
}

// ---------------------------------------------------------------------------
// Audio nodes
// ---------------------------------------------------------------------------

let nextNodeId = 1;

function validatePortSelector(value, label) {
  if (value === undefined) return;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
      label + ' must be a non-negative integer when provided', { selector: value });
  }
}

// Port-arity guard (M837, refined M865): a provided output/input selector
// must name an existing port on its side of the edge. For ordinary nodes the
// port count is the channelCount (M837 heuristic); for channel-merger /
// channel-splitter the spec port count is numberOfInputs / numberOfOutputs
// (a 4-input merger's channel 3 is a real port, not "beyond channelCount=2").
// channelCount=0 ('explicit' mono upmix in the spec) permits only the
// omitted-selector form, which is the port the M805 perf guard exercises;
// any explicit index >= 1 still fails, and index 0 on a 0-channel node is
// accepted as that omitted form. A 0-output node (the destination, per
// M837 numberOfOutputs=0) rejects every provided output selector, and any
// connect() sourced from it fails closed (a destination has no outputs).
function portLimit(node, side) {
  if (!node) return null;
  // Merger/splitter port counts are per-side spec surface (M865): a merger's
  // numbered ports are its inputs (in#3 is reached as the *input* selector of
  // an incoming connect, sanity-checked by probe), its single output is 0;
  // a splitter's numbered ports are its outputs, its single input is 0.
  if (node._kind === 'channel-merger' || node._kind === 'channel-splitter') {
    const count = side === 'output' ? node.numberOfOutputs : node.numberOfInputs;
    if (Number.isInteger(count) && count >= 1) return count;
  }
  if (side === 'output') {
    if (node._kind === 'destination') return 0;
    if (Number.isInteger(node.numberOfOutputs) && node.numberOfOutputs === 0) return 0;
  }
  return typeof node.channelCount === 'number' ? node.channelCount : null;
}

function assertPortWithinChannels(node, selector, label, kind) {
  if (selector === undefined || !node) return;
  const side = label.includes('output') ? 'output' : 'input';
  const limit = portLimit(node, side);
  if (limit === null) return;
  const n = Number(selector);
  // channelCount=0 keeps the M837 omitted-form allowance (selector 0 only),
  // except on a genuine 0-port side (destination outputs / splitter absent):
  // there even selector 0 names no port and must fail closed.
  const zeroPortSide = limit === 0 && node.channelCount !== 0;
  if (!(limit === 0 && !zeroPortSide && n === 0) && n >= limit) {
    throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
      label + ' ' + selector + ' is at or beyond the node port count ' + limit,
      { selector, portCount: limit, channelCount: node.channelCount, kind });
  }
}

function assertSourceHasOutputs(node, method) {
  if (node && node._kind === 'destination') {
    throw createAirAudioError(TypeError, CODES.INVALID_NODE,
      method + ' cannot connect from a destination node (it has no outputs)',
      { kind: node._kind, method });
  }
}

function brandNode(node) {
  Object.defineProperty(node, '__airAudio', {
    value: true, enumerable: false, configurable: true,
  });
  Object.defineProperty(node, '__airAudioId', {
    value: nextNodeId, enumerable: false, configurable: true,
  });
  nextNodeId += 1;
  return node;
}

export class AudioNodeShim {
  constructor(context, kind, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    this._context = context;
    this._kind = kind;
    this._connections = new Set();
    this._paramConnections = new Set();
    this._inputs = [];
    this._onConnect = typeof o.onConnect === 'function' ? o.onConnect : null;
    this._onDisconnect = typeof o.onDisconnect === 'function' ? o.onDisconnect : null;
    // Channel-shape surface (M805): these were plain fields, so
    // channelCount=0/NaN and bogus channelCountMode/channelInterpretation
    // values stuck verbatim (probe), diverging from the spec enums and
    // counts. They are now validated accessors; invalid assignments throw
    // and keep the old value, valid ones (including constructor opts) go
    // through the same checks.
    let channelCountValue = 2;
    let channelCountModeValue = 'max';
    let channelInterpretationValue = 'speakers';
    Object.defineProperty(this, 'channelCount', {
      enumerable: true, configurable: true,
      get() { return channelCountValue; },
      set(next) {
        const n = Number(next);
        if (!Number.isInteger(n) || n < 0 || n > 32) {
          throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
            'AudioNode channelCount must be an integer in 0..32', { channelCount: next });
        }
        channelCountValue = n;
      },
    });
    Object.defineProperty(this, 'channelCountMode', {
      enumerable: true, configurable: true,
      get() { return channelCountModeValue; },
      set(next) {
        const mode = String(next);
        if (mode !== 'max' && mode !== 'clamped-max' && mode !== 'explicit') {
          throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
            'unsupported channelCountMode: ' + mode, { channelCountMode: next });
        }
        channelCountModeValue = mode;
      },
    });
    Object.defineProperty(this, 'channelInterpretation', {
      enumerable: true, configurable: true,
      get() { return channelInterpretationValue; },
      set(next) {
        const interpretation = String(next);
        if (interpretation !== 'speakers' && interpretation !== 'discrete') {
          throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
            'unsupported channelInterpretation: ' + interpretation,
            { channelInterpretation: next });
        }
        channelInterpretationValue = interpretation;
      },
    });
    if (o.channelCount !== undefined) this.channelCount = o.channelCount;
    if (o.channelCountMode !== undefined) this.channelCountMode = o.channelCountMode;
    if (o.channelInterpretation !== undefined) {
      this.channelInterpretation = o.channelInterpretation;
    }
    // Port counts (M837): numberOfInputs/numberOfOutputs are part of the
    // public WebAudio surface. Merger/splitter already expose their element
    // counts; every other node here is 1-in/1-out except sources and the
    // destination. connect/disconnect port-arity checks read these.
    let inputs = 1;
    let outputs = 1;
    if (kind === 'buffer-source' || kind === 'oscillator') inputs = 0;
    if (kind === 'destination') outputs = 0;
    if (kind === 'channel-merger') {
      inputs = Number.isInteger(o.numberOfInputs) && o.numberOfInputs >= 1
        ? o.numberOfInputs : 1;
      outputs = 1;
    }
    if (kind === 'channel-splitter') {
      inputs = 1;
      outputs = Number.isInteger(o.numberOfOutputs) && o.numberOfOutputs >= 1
        ? o.numberOfOutputs : 1;
    }
    Object.defineProperty(this, 'numberOfInputs', {
      enumerable: true, configurable: true,
      value: inputs, writable: false,
    });
    Object.defineProperty(this, 'numberOfOutputs', {
      enumerable: true, configurable: true,
      value: outputs, writable: false,
    });
    brandNode(this);
  }

  get context() { return this._context; }
  get kind() { return this._kind; }

  connect(destination, output, input) {
    // output/input selectors are accepted for signature compatibility but the
    // silent graph records a single edge per (source, destination) pair.
    // Provided selectors must still be non-negative integers (M805): negative
    // or NaN selectors were silently ignored before. Selectors at or beyond
    // the port count are rejected too (M837, refined M865: merger/splitter
    // read their port counts, and a destination source fails closed).
    assertSourceHasOutputs(this, 'connect');
    validatePortSelector(output, 'connect output');
    validatePortSelector(input, 'connect input');
    assertPortWithinChannels(this, output, 'connect output', this._kind);
    // Real WebAudio also allows connecting a node output into an AudioParam
    // (e.g. an LFO oscillator -> gain.gain). The silent graph records that as
    // a param edge and returns the param, mirroring the node-chain return.
    if (destination instanceof AudioParamShim) {
      assertPortWithinChannels(this, input, 'connect input', this._kind);
      assertContextOpen(this._context, 'connect', this._kind);
      const owner = destination._owner;
      // Owner is usually a node (context via owner._context); listener params
      // are owned by the AudioContext itself (no _context hop).
      const destCtx = owner && (owner._context
        || (owner instanceof AudioContextShim ? owner : null));
      if (destCtx) assertContextOpen(destCtx, 'connect', this._kind);
      assertSameContext(this, destCtx
        ? { _context: destCtx, _kind: this._kind } : null, 'connect');
      this._reTrackIfDetached();
      // One recorded edge, one sink notification: re-connecting the same
      // param is a graph no-op and must not double-notify the host sink.
      if (!this._paramConnections.has(destination)) {
        this._paramConnections.add(destination);
        if (this._onConnect) {
          invokeSafeAsync(this._onConnect, this, [this, destination]);
        }
      }
      return destination;
    }
    if (!isObjectLike(destination) || destination.__airAudio !== true) {
      throw createAirAudioError(TypeError, CODES.INVALID_NODE,
        'connect requires an audio node destination', { kind: this._kind });
    }
    assertContextOpen(this._context, 'connect', this._kind);
    assertContextOpen(destination._context, 'connect', this._kind);
    assertPortWithinChannels(destination, input, 'connect input', this._kind);
    assertSameContext(this, destination, 'connect');
    this._reTrackIfDetached();
    if (destination._context && typeof destination._context._track === 'function') {
      try {
        if (!destination._context._nodes.has(destination)) {
          destination._context._track(destination, false);
        }
      } catch { /* fail-safe */ }
    }
    if (!this._connections.has(destination)) {
      this._connections.add(destination);
      if (!destination._inputs.includes(this)) destination._inputs.push(this);
      if (this._onConnect) {
        invokeSafeAsync(this._onConnect, this, [this, destination]);
      }
    }
    return destination;
  }

  _untrackIfIdle() {
    // Bounded registry: a non-one-shot node with no edges left is no longer
    // reachable through the graph, so drop it from context tracking (the
    // cumulative creation counts in diagnostics are preserved separately).
    // One-shots untrack only on ended, so a source between finish and
    // onended keeps its registry slot until the ended microtask runs.
    if (this._kind === 'oscillator' || this._kind === 'buffer-source') return;
    if (this._connections && this._connections.size > 0) return;
    if (this._paramConnections && this._paramConnections.size > 0) return;
    const ctx = this._context;
    if (ctx && typeof ctx._untrack === 'function') {
      try { ctx._untrack(this); } catch { /* fail-safe */ }
    }
  }

  _reTrackIfDetached() {
    const ctx = this._context;
    if (!ctx || !(ctx._nodes instanceof Set)) return;
    if (!ctx._nodes.has(this)) {
      try { ctx._track(this, false); } catch { /* fail-safe */ }
      return;
    }
    try { ctx._trimEndedNodes(); } catch { /* fail-safe */ }
  }

  disconnect(destination, output, input) {
    validatePortSelector(output, 'disconnect output');
    validatePortSelector(input, 'disconnect input');
    assertPortWithinChannels(this, output, 'disconnect output', this._kind);
    assertContextOpen(this._context, 'disconnect', this._kind);
    // Edge-kind symmetry: disconnect(param) removes only that param edge,
    // disconnect(node) removes only that node edge, disconnect() removes all
    // edges. A targeted disconnect against an absent edge throws
    // NOT_CONNECTED, mirroring the node-edge convention.
    if (destination instanceof AudioParamShim) {
      assertPortWithinChannels(this, input, 'disconnect input', this._kind);
      if (!this._paramConnections.has(destination)) {
        throw createAirAudioError(Error, CODES.NOT_CONNECTED,
          'node is not connected to the given destination', { kind: this._kind });
      }
      this._paramConnections.delete(destination);
      notifyDisconnect(this, destination);
      this._untrackIfIdle();
      return this;
    }
    if (destination !== undefined && destination !== null) {
      if (!isObjectLike(destination) || destination.__airAudio !== true) {
        throw createAirAudioError(TypeError, CODES.INVALID_NODE,
          'disconnect requires an audio node, AudioParam destination or no argument', { kind: this._kind });
      }
      if (!this._connections.has(destination)) {
        throw createAirAudioError(Error, CODES.NOT_CONNECTED,
          'node is not connected to the given destination', { kind: this._kind });
      }
      detachEdge(this, destination);
      notifyDisconnect(this, destination);
      this._untrackIfIdle();
    } else {
      for (const dest of Array.from(this._connections)) {
        detachEdge(this, dest);
        notifyDisconnect(this, dest);
      }
      this._connections.clear();
      for (const param of Array.from(this._paramConnections)) {
        notifyDisconnect(this, param);
      }
      this._paramConnections.clear();
      this._untrackIfIdle();
    }
    return this;
  }

  getConnections() {
    return Array.from(this._connections);
  }

  getInputs() {
    return Array.from(this._inputs);
  }
}

export class GainNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'gain', hooks);
    this.gain = new AudioParamShim(this, 'gain', 1, {
      minValue: -Infinity, maxValue: Infinity,
      onEvent: hooks && hooks.onParam,
    });
  }
}

export class OscillatorNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'oscillator', hooks);
    this._type = 'sine';
    this.frequency = new AudioParamShim(this, 'frequency', 440, {
      minValue: 0, maxValue: Infinity, onEvent: hooks && hooks.onParam,
    });
    this.detune = new AudioParamShim(this, 'detune', 0, {
      minValue: -Infinity, maxValue: Infinity, onEvent: hooks && hooks.onParam,
    });
    this._started = false;
    this._stopped = false;
    this._endedFired = false;
    this.onended = null;
    this._onStart = hooks && hooks.onOscillatorStart;
    this._onStop = hooks && hooks.onOscillatorStop;
  }

  get type() { return this._type; }
  set type(next) {
    const t = String(next);
    if (!OSC_TYPES.has(t)) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'unsupported oscillator type: ' + t, { type: t });
    }
    this._type = t;
  }

  start(when) {
    assertContextOpen(this._context, 'oscillator.start', this.kind);
    if (this._started) {
      throw createAirAudioError(Error, CODES.INVALID_LIFECYCLE,
        'oscillator start() called more than once', { kind: this.kind });
    }
    const t = when === undefined ? (this._context ? this._context.currentTime : 0)
      : coerceFinite(when);
    if (t === null || t < 0) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'oscillator start time must be finite and non-negative', { kind: this.kind });
    }
    this._started = true;
    this._startTime = t;
    if (typeof this._onStart === 'function') {
      invokeSafeAsync(this._onStart, null, [this, t], (cause) => {
        if (this._context && typeof this._context._recordAudioError === 'function') {
          this._context._recordAudioError('oscillator.start', cause, { kind: this.kind });
        }
      });
    }
    return this;
  }

  stop(when) {
    assertContextOpen(this._context, 'oscillator.stop', this.kind);
    if (!this._started) {
      throw createAirAudioError(Error, CODES.INVALID_LIFECYCLE,
        'oscillator stop() called before start()', { kind: this.kind });
    }
    if (this._stopped) {
      throw createAirAudioError(Error, CODES.INVALID_LIFECYCLE,
        'oscillator stop() called more than once', { kind: this.kind });
    }
    const t = when === undefined ? (this._context ? this._context.currentTime : 0)
      : coerceFinite(when);
    if (t === null || t < 0) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'oscillator stop time must be finite and non-negative', { kind: this.kind });
    }
    this._stopped = true;
    this._stopTime = t;
    if (typeof this._onStop === 'function') {
      invokeSafeAsync(this._onStop, null, [this, t], (cause) => {
        if (this._context && typeof this._context._recordAudioError === 'function') {
          this._context._recordAudioError(this._kind === 'buffer-source' ? 'bufferSource.stop' : 'oscillator.stop',
            cause, { kind: this.kind });
        }
      });
    }
    this._fireEndedSoon();
    return this;
  }

  _fireEndedSoon() {
    if (this._endedFired) return;
    this._endedFired = true;
    const fire = () => {
      if (typeof this.onended === 'function') {
        invokeSafeAsync(this.onended, this, [], (cause) => {
          if (this._context && typeof this._context._recordAudioError === 'function') {
            this._context._recordAudioError('onended', cause, { kind: this.kind });
          }
        });
      }
      // Bounded graph (M917): an ended one-shot detaches from the context's
      // tracked set after onended so rapid retrigger loops cannot grow the
      // node registry without bound. Live/long-running nodes stay tracked.
      if (this._context && typeof this._context._untrackEnded === 'function') {
        try { this._context._untrackEnded(this); } catch { /* fail-safe */ }
      }
    };
    Promise.resolve().then(fire);
  }

  setPeriodicWave(wave) {
    if (!wave || typeof wave !== 'object'
      || !wave.real || !wave.imag
      || typeof wave.real.length !== 'number' || typeof wave.imag.length !== 'number'
      || wave.real.length !== wave.imag.length || wave.real.length === 0) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'setPeriodicWave requires a PeriodicWave with equal-length non-empty real/imag arrays');
    }
    this._periodicWave = wave;
    // Spec: arming a periodic wave switches the oscillator to 'custom'
    // (M865 probe: type stayed 'sine' after setPeriodicWave, so game code
    // branching on osc.type diverged). The M729 test sets type after the
    // call; either order now ends at 'custom'.
    this._type = 'custom';
    return this;
  }
}

function isBufferLike(value) {
  if (!value || typeof value !== 'object') return false;
  const dur = safeGet(value, 'duration');
  const gcd = safeGet(value, 'getChannelData');
  return typeof dur === 'number' && Number.isFinite(dur) && dur >= 0
    && typeof gcd === 'function';
}

export class BufferSourceNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'buffer-source', hooks);
    // buffer adopts the native assignment semantics (M805): assigning a
    // non-buffer-like value (including a negative-duration shape) fails
    // closed at the assignment with INVALID_STATE — the same code start()
    // uses — instead of being stored verbatim until start() (probe:
    // src.buffer = { x: 1 } stuck silently; a raw Uint8Array was stored).
    // Null clears the slot. isBufferLike is defined above this class.
    this._buffer = null;
    Object.defineProperty(this, 'buffer', {
      enumerable: true, configurable: true,
      get() { return this._buffer; },
      set(next) {
        if (next !== null && next !== undefined && !isBufferLike(next)) {
          throw createAirAudioError(Error, CODES.INVALID_STATE,
            'buffer source buffer must be buffer-like (finite non-negative duration, getChannelData)',
            { kind: this._kind });
        }
        this._buffer = next === undefined ? null : next;
      },
    });
    this._loop = false;
    this._loopStart = 0;
    this._loopEnd = 0;
    this.playbackRate = new AudioParamShim(this, 'playbackRate', 1, {
      minValue: 0, maxValue: Infinity, onEvent: hooks && hooks.onParam,
    });
    this.detune = new AudioParamShim(this, 'detune', 0, {
      minValue: -Infinity, maxValue: Infinity, onEvent: hooks && hooks.onParam,
    });
    this._started = false;
    this._stopped = false;
    this._endedFired = false;
    this.onended = null;
    this._onStart = hooks && hooks.onBufferSourceStart;
    this._onStop = hooks && hooks.onBufferSourceStop;
  }

  // Loop points clamp to [0, buffer.duration] (buffer duration 0 until a
  // buffer is assigned); non-finite assignments fail closed. While looping,
  // a range whose end is not after its start throws and keeps the old value.
  _loopDurationCap() {
    const buffer = this.buffer;
    return (buffer && typeof buffer.duration === 'number'
      && Number.isFinite(buffer.duration) && buffer.duration > 0)
      ? buffer.duration : 0;
  }

  get loop() { return this._loop; }
  set loop(next) {
    const enabled = Boolean(next);
    // Enabling loop over an inverted range must fail closed like an inverted
    // assignment while looping (previously loop=true after setting
    // loopStart > loopEnd was accepted silently); the flag keeps its old
    // value when the range is invalid.
    if (enabled && this._loopEnd > 0 && this._loopStart >= this._loopEnd) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'buffer source loopStart must be before loopEnd while looping', { kind: this.kind });
    }
    this._loop = enabled;
  }

  get loopStart() { return this._loopStart; }
  set loopStart(next) {
    const n = coerceFinite(next);
    if (n === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'buffer source loopStart must be a finite number', { kind: this.kind });
    }
    const value = Math.min(Math.max(n, 0), this._loopDurationCap());
    if (this.loop && this._loopEnd > 0 && value >= this._loopEnd) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'buffer source loopStart must be before loopEnd while looping', { kind: this.kind });
    }
    this._loopStart = value;
  }

  get loopEnd() { return this._loopEnd; }
  set loopEnd(next) {
    const n = coerceFinite(next);
    if (n === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'buffer source loopEnd must be a finite number', { kind: this.kind });
    }
    const value = Math.min(Math.max(n, 0), this._loopDurationCap());
    if (this.loop && value > 0 && value <= this._loopStart) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'buffer source loopEnd must be after loopStart while looping', { kind: this.kind });
    }
    this._loopEnd = value;
  }

  start(when, offset, duration) {
    assertContextOpen(this._context, 'bufferSource.start', this.kind);
    if (this._started) {
      throw createAirAudioError(Error, CODES.INVALID_LIFECYCLE,
        'buffer source start() called more than once (one-shot node)', { kind: this.kind });
    }
    if (this.buffer === null || this.buffer === undefined) {
      throw createAirAudioError(Error, CODES.INVALID_STATE,
        'buffer source start() requires a buffer', { kind: this.kind });
    }
    if (!isBufferLike(this.buffer)) {
      throw createAirAudioError(Error, CODES.INVALID_STATE,
        'buffer source start() requires a buffer with duration and getChannelData', { kind: this.kind });
    }
    const t = when === undefined ? (this._context ? this._context.currentTime : 0)
      : coerceFinite(when);
    const off = offset === undefined ? 0 : coerceFinite(offset);
    const dur = duration === undefined ? null : coerceFinite(duration);
    if (t === null || t < 0 || off === null || off < 0
      || (duration !== undefined && (dur === null || dur < 0))) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'buffer source start times must be finite and non-negative', { kind: this.kind });
    }
    this._started = true;
    this._startTime = t;
    this._startOffset = off;
    this._startDuration = dur;
    if (typeof this._onStart === 'function') {
      invokeSafeAsync(this._onStart, null, [this, { when: t, offset: off, duration: dur }], (cause) => {
        if (this._context && typeof this._context._recordAudioError === 'function') {
          this._context._recordAudioError('bufferSource.start', cause, { kind: this.kind });
        }
      });
    }
    return this;
  }

  stop(when) {
    assertContextOpen(this._context, 'bufferSource.stop', this.kind);
    if (!this._started) {
      throw createAirAudioError(Error, CODES.INVALID_LIFECYCLE,
        'buffer source stop() called before start()', { kind: this.kind });
    }
    if (this._stopped) {
      throw createAirAudioError(Error, CODES.INVALID_LIFECYCLE,
        'buffer source stop() called more than once', { kind: this.kind });
    }
    const t = when === undefined ? (this._context ? this._context.currentTime : 0)
      : coerceFinite(when);
    if (t === null || t < 0) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'buffer source stop time must be finite and non-negative', { kind: this.kind });
    }
    this._stopped = true;
    this._stopTime = t;
    if (typeof this._onStop === 'function') {
      invokeSafeAsync(this._onStop, null, [this, t], (cause) => {
        if (this._context && typeof this._context._recordAudioError === 'function') {
          this._context._recordAudioError(this._kind === 'buffer-source' ? 'bufferSource.stop' : 'oscillator.stop',
            cause, { kind: this.kind });
        }
      });
    }
    this._fireEndedSoon();
    return this;
  }

  _fireEndedSoon() {
    if (this._endedFired) return;
    this._endedFired = true;
    const fire = () => {
      if (typeof this.onended === 'function') {
        try { this.onended.call(this); } catch { /* isolated */ }
      }
      if (this._context && typeof this._context._untrackEnded === 'function') {
        try { this._context._untrackEnded(this); } catch { /* fail-safe */ }
      }
    };
    Promise.resolve().then(fire);
  }
}

export class BiquadFilterNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'biquad-filter', hooks);
    this._type = 'lowpass';
    const onParam = hooks && hooks.onParam;
    this.frequency = new AudioParamShim(this, 'frequency', 350, {
      minValue: 0, maxValue: Infinity, onEvent: onParam,
    });
    this.Q = new AudioParamShim(this, 'Q', 1, {
      minValue: -Infinity, maxValue: Infinity, onEvent: onParam,
    });
    this.detune = new AudioParamShim(this, 'detune', 0, {
      minValue: -Infinity, maxValue: Infinity, onEvent: onParam,
    });
    this.gain = new AudioParamShim(this, 'gain', 0, {
      minValue: -Infinity, maxValue: Infinity, onEvent: onParam,
    });
  }

  get type() { return this._type; }
  set type(next) {
    const t = String(next);
    if (!BIQUAD_TYPES.has(t)) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'unsupported biquad filter type: ' + t, { type: t });
    }
    this._type = t;
  }

  getFrequencyResponse(frequencyHz, magResponse, phaseResponse) {
    if (!frequencyHz || typeof frequencyHz.length !== 'number'
      || !magResponse || typeof magResponse.length !== 'number'
      || !phaseResponse || typeof phaseResponse.length !== 'number'
      || frequencyHz.length !== magResponse.length
      || magResponse.length !== phaseResponse.length) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'getFrequencyResponse requires frequency, magnitude and phase arrays of equal length');
    }
    for (let i = 0; i < magResponse.length; i += 1) magResponse[i] = 1;
    for (let i = 0; i < phaseResponse.length; i += 1) phaseResponse[i] = 0;
  }
}

export class DynamicsCompressorNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'dynamics-compressor', hooks);
    const onParam = hooks && hooks.onParam;
    // Spec ranges: threshold -100..0 dB, knee 0..40 dB, ratio 1..20,
    // attack/release 0..1 s. Automation and direct sets clamp alike.
    this.threshold = new AudioParamShim(this, 'threshold', -24, {
      minValue: -100, maxValue: 0, onEvent: onParam,
    });
    this.knee = new AudioParamShim(this, 'knee', 30, {
      minValue: 0, maxValue: 40, onEvent: onParam,
    });
    this.ratio = new AudioParamShim(this, 'ratio', 12, {
      minValue: 1, maxValue: 20, onEvent: onParam,
    });
    this.attack = new AudioParamShim(this, 'attack', 0.003, {
      minValue: 0, maxValue: 1, onEvent: onParam,
    });
    this.release = new AudioParamShim(this, 'release', 0.25, {
      minValue: 0, maxValue: 1, onEvent: onParam,
    });
    this._reduction = 0;
  }

  get reduction() { return this._reduction; }
}

// Dedicated DelayNode class: reusing a GainNodeShim with _kind overwritten
// leaked a gain AudioParam no real DelayNode has (delay.gain read 1).
export class DelayNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'delay', hooks);
  }
}

const WAVESHAPER_OVERSAMPLES = new Set(['none', '2x', '4x']);
const MAX_WAVESHAPER_CURVE_LENGTH = 65536;

// Dedicated WaveShaperNode class (M865, M837 follow-up scope
// feat/air-audio-waveshaper-convolver): shaping curve is a Float32Array (or
// null) with spec oversample enum; invalid assignments throw and keep the
// old value, mirroring the M651/M729 analyser accessor pattern. The curve
// is copied on assignment so later host mutation cannot alias the node.
export class WaveShaperNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'wave-shaper', hooks);
    let curveValue = null;
    let oversampleValue = 'none';
    Object.defineProperty(this, 'curve', {
      enumerable: true, configurable: true,
      get() { return curveValue; },
      set(next) {
        if (next === null || next === undefined) {
          curveValue = null;
          return;
        }
        if (!(next instanceof Float32Array) || next.length === 0
          || next.length > MAX_WAVESHAPER_CURVE_LENGTH) {
          throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
            'WaveShaperNode curve must be a non-empty Float32Array of at most '
              + MAX_WAVESHAPER_CURVE_LENGTH + ' samples or null',
            { kind: this._kind });
        }
        curveValue = Float32Array.from(next);
      },
    });
    Object.defineProperty(this, 'oversample', {
      enumerable: true, configurable: true,
      get() { return oversampleValue; },
      set(next) {
        const mode = String(next);
        if (!WAVESHAPER_OVERSAMPLES.has(mode)) {
          throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
            'WaveShaperNode oversample must be one of none/2x/4x: ' + mode,
            { kind: this._kind });
        }
        oversampleValue = mode;
      },
    });
  }
}

// Dedicated ConvolverNode class (M865, M837 follow-up scope): impulse
// response buffer slot; assignments accept a buffer-like value (the same
// shape BufferSource.buffer requires, M805) or null, mirroring the
// BufferSource accessor so a convolver armed with a bogus shape fails at
// assignment instead of being silently stored.
export class ConvolverNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'convolver', hooks);
    let bufferValue = null;
    Object.defineProperty(this, 'buffer', {
      enumerable: true, configurable: true,
      get() { return bufferValue; },
      set(next) {
        if (next !== null && next !== undefined && !isBufferLike(next)) {
          throw createAirAudioError(Error, CODES.INVALID_STATE,
            'ConvolverNode buffer must be buffer-like (finite non-negative duration, getChannelData) or null',
            { kind: this._kind });
        }
        bufferValue = next === undefined ? null : next;
      },
    });
    // ConvolverNode.normalized is read-only true in the spec (the response
    // is normalized); a writable field would accept flips silently.
    Object.defineProperty(this, 'normalized', {
      enumerable: true, configurable: true,
      get() { return true; },
    });
  }
}

export class StereoPannerNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'stereo-panner', hooks);
    this.pan = new AudioParamShim(this, 'pan', 0, {
      minValue: -1, maxValue: 1, onEvent: hooks && hooks.onParam,
    });
  }
}

export class DestinationNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'destination', hooks);
    // maxChannelCount is read-only in the spec (M805): a writable plain field
    // accepted maxChannelCount = 99 silently (probe). Getter-only accessor.
    // numberOfChannels mirrors the destination's playback channel count
    // (M837): games branch on it to pick mono/stereo assets.
    let maxChannelCountValue = 2;
    Object.defineProperty(this, 'maxChannelCount', {
      enumerable: true, configurable: true,
      get() { return maxChannelCountValue; },
    });
    Object.defineProperty(this, 'numberOfChannels', {
      enumerable: true, configurable: true,
      get() { return maxChannelCountValue; },
    });
    void maxChannelCountValue;
  }
}

// Dedicated PannerNode class (M837, M617 gap 7): position/orientation are
// AudioParams with spec defaults, panningModel/distanceModel are validated
// enums, and refDistance/maxDistance/rolloffFactor/cone* are finite validated
// fields. Legacy setPosition/setOrientation write the params.
export class PannerNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'panner', hooks);
    const onParam = hooks && hooks.onParam;
    const param = (name, intrinsic) => (new AudioParamShim(this, name, intrinsic, { onEvent: onParam }));
    this.positionX = param('positionX', 0);
    this.positionY = param('positionY', 0);
    this.positionZ = param('positionZ', 0);
    this.orientationX = param('orientationX', 1);
    this.orientationY = param('orientationY', 0);
    this.orientationZ = param('orientationZ', 0);
    let panningModelValue = 'equalpower';
    let distanceModelValue = 'inverse';
    let refDistanceValue = 1;
    let maxDistanceValue = 10000;
    let rolloffFactorValue = 1;
    let coneInnerAngleValue = 360;
    let coneOuterAngleValue = 360;
    let coneOuterGainValue = 0;
    const finiteField = (label, initial, assign) => {
      Object.defineProperty(this, label, {
        enumerable: true, configurable: true,
        get() { return assign.get(); },
        set(next) { assign.set(next); },
      });
      void initial;
    };
    Object.defineProperty(this, 'panningModel', {
      enumerable: true, configurable: true,
      get() { return panningModelValue; },
      set(next) {
        const model = String(next);
        if (!PANNING_MODELS.has(model)) {
          throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
            'unsupported panningModel: ' + model, { panningModel: next });
        }
        panningModelValue = model;
      },
    });
    Object.defineProperty(this, 'distanceModel', {
      enumerable: true, configurable: true,
      get() { return distanceModelValue; },
      set(next) {
        const model = String(next);
        if (!DISTANCE_MODELS.has(model)) {
          throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
            'unsupported distanceModel: ' + model, { distanceModel: next });
        }
        distanceModelValue = model;
      },
    });
    const numericField = (label, getValue, setValue, isValid, rule) => {
      finiteField(label, undefined, {
        get: getValue,
        set(next) {
          const n = coerceFinite(next);
          if (n === null || !isValid(n)) {
            throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
              'PannerNode ' + label + ' must be ' + rule, { [label]: next });
          }
          setValue(n);
        },
      });
    };
    numericField('refDistance', () => refDistanceValue, (n) => { refDistanceValue = n; },
      (n) => n > 0, 'positive and finite');
    numericField('maxDistance', () => maxDistanceValue, (n) => { maxDistanceValue = n; },
      (n) => n > 0, 'positive and finite');
    numericField('rolloffFactor', () => rolloffFactorValue, (n) => { rolloffFactorValue = n; },
      (n) => n >= 0, 'finite and non-negative');
    numericField('coneInnerAngle', () => coneInnerAngleValue, (n) => { coneInnerAngleValue = n; },
      (n) => n >= 0 && n <= 360, 'finite and in [0, 360]');
    numericField('coneOuterAngle', () => coneOuterAngleValue, (n) => { coneOuterAngleValue = n; },
      (n) => n >= 0 && n <= 360, 'finite and in [0, 360]');
    numericField('coneOuterGain', () => coneOuterGainValue, (n) => { coneOuterGainValue = n; },
      (n) => n >= 0 && n <= 1, 'finite and in [0, 1]');
  }

  setPosition(x, y, z) {
    const px = finiteNumber(x);
    const py = finiteNumber(y);
    const pz = finiteNumber(z);
    if (px === null || py === null || pz === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'PannerNode.setPosition requires finite x/y/z', { kind: this._kind });
    }
    this.positionX.value = px;
    this.positionY.value = py;
    this.positionZ.value = pz;
    return this;
  }

  setOrientation(x, y, z) {
    const ox = finiteNumber(x);
    const oy = finiteNumber(y);
    const oz = finiteNumber(z);
    if (ox === null || oy === null || oz === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'PannerNode.setOrientation requires finite x/y/z', { kind: this._kind });
    }
    this.orientationX.value = ox;
    this.orientationY.value = oy;
    this.orientationZ.value = oz;
    return this;
  }
}

// ---------------------------------------------------------------------------
// AudioContext
// ---------------------------------------------------------------------------

export class AudioContextShim {
  constructor(deps) {
    const d = deps && typeof deps === 'object' ? deps : {};
    if (d.sampleRate !== undefined
      && (!finiteNumber(d.sampleRate) || d.sampleRate <= 0)) {
      throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
        'AudioContext sampleRate must be positive and finite',
        { sampleRate: d.sampleRate });
    }
    if (d.decodeAudioData !== undefined && d.decodeAudioData !== null
      && typeof d.decodeAudioData !== 'function') {
      throw createAirAudioError(TypeError, CODES.INVALID_OPTIONS,
        'AudioContext decodeAudioData must be a function when provided');
    }
    if (d.sink !== undefined && d.sink !== null && !isObjectLike(d.sink)) {
      throw createAirAudioError(TypeError, CODES.INVALID_OPTIONS,
        'AudioContext sink must be an object when provided');
    }
    this._deps = d;
    this._sampleRate = finiteNumber(d.sampleRate) ? d.sampleRate : DEFAULT_SAMPLE_RATE;
    this._state = 'running';
    this._closed = false;
    this._baseTime = 0;
    this._baseNow = this._rawNow();
    this._nodes = new Set();
    this._createdByKind = {};
    this._buffers = [];
    this._decodes = [];
    this._decodeFailures = 0;
    this._onStateChange = typeof d.onStateChange === 'function' ? d.onStateChange : null;
    this._onParam = typeof d.onParam === 'function' ? d.onParam : undefined;
    this._onConnect = typeof d.onConnect === 'function' ? d.onConnect : null;
    this._onDisconnect = typeof d.onDisconnect === 'function' ? d.onDisconnect : null;
    this._sink = d.sink && isObjectLike(d.sink) ? d.sink : null;
    this._audioErrors = [];
    this._resumeInFlight = null;
    this._stateEpoch = 0;
    const hostForState = this._resolveHostContext();
    const hostState = hostForState ? safeGet(hostForState, 'state') : null;
    const sinkState = this._sink ? safeGet(this._sink, 'state') : null;
    const requestedInitial = typeof d.initialState === 'string' ? d.initialState
      : (typeof d.state === 'string' ? d.state : null);
    const initialState = requestedInitial || hostState || sinkState;
    if (initialState === 'suspended' || initialState === 'interrupted') {
      this._state = initialState;
      this._baseTime = 0;
      this._baseNow = this._rawNow();
    }
    this._paramHook = (event) => {
      if (this._onParam) { invokeSafeAsync(this._onParam, this, [event]); }
      const sink = this._sink;
      if (sink) {
        if (typeof sink.onParam === 'function') {
          invokeSafeAsync(sink.onParam, sink, [event], (cause) => this._recordAudioError('param', cause));
        }
        if (typeof sink.onParamEvent === 'function') {
          invokeSafeAsync(sink.onParamEvent, sink, [event], (cause) => this._recordAudioError('param', cause));
        }
      }
    };
    this.destination = new DestinationNodeShim(this, {
      onConnect: (src, dest) => this._noteConnect(src, dest),
      onDisconnect: (src, dest) => this._noteDisconnect(src, dest),
    });
    this._track(this.destination);
    this._listener = null;
    this.onstatechange = null;
    this._onParam = typeof d.onParam === 'function' ? d.onParam : null;
    this._hooks = {
      onParam: (event) => this._paramHook(event),
      onConnect: (src, dest) => this._noteConnect(src, dest),
      onDisconnect: (src, dest) => this._noteDisconnect(src, dest),
      onOscillatorStart: (node, when) => {
        if (this._sink) {
          if (typeof this._sink.onOscillatorStart === 'function') {
            invokeSafeAsync(this._sink.onOscillatorStart, this._sink, [node, when],
              (cause) => this._recordAudioError('oscillator.start', cause, { kind: 'oscillator' }));
          } else if (typeof this._sink.play === 'function') {
            invokeSafeAsync(this._sink.play, this._sink, [node, when],
              (cause) => this._recordAudioError('play', cause, { kind: 'oscillator' }));
          }
        }
      },
      onOscillatorStop: (node, when) => {
        if (this._sink && typeof this._sink.onOscillatorStop === 'function') {
          invokeSafeAsync(this._sink.onOscillatorStop, this._sink, [node, when],
            (cause) => this._recordAudioError('oscillator.stop', cause, { kind: 'oscillator' }));
        }
      },
      onBufferSourceStart: (node, info) => {
        if (this._sink) {
          if (typeof this._sink.onBufferSourceStart === 'function') {
            invokeSafeAsync(this._sink.onBufferSourceStart, this._sink, [node, info],
              (cause) => this._recordAudioError('bufferSource.start', cause, { kind: 'buffer-source' }));
          } else if (typeof this._sink.play === 'function') {
            invokeSafeAsync(this._sink.play, this._sink, [node, info],
              (cause) => this._recordAudioError('play', cause, { kind: 'buffer-source' }));
          }
        }
      },
      onBufferSourceStop: (node, when) => {
        if (this._sink && typeof this._sink.onBufferSourceStop === 'function') {
          invokeSafeAsync(this._sink.onBufferSourceStop, this._sink, [node, when],
            (cause) => this._recordAudioError('bufferSource.stop', cause, { kind: 'buffer-source' }));
        }
      },
    };
  }

  _rawNow() {
    // Fail-safe clock reads: a throwing injected now()/clock/env hook must
    // not break currentTime or the state transitions that read it
    // (suspend/resume/close). Fall back through the remaining sources,
    // finally to the last successfully read time.
    const fallback = typeof this._lastNow === 'number' && Number.isFinite(this._lastNow)
      ? this._lastNow : 0;
    const sources = [];
    try {
      const deps = this._deps || {};
      if (typeof deps.now === 'function') {
        // Injected now() returns seconds (the AudioContext time base).
        sources.push(() => coerceFinite(deps.now()));
      }
      if (deps.clock && typeof deps.clock.now === 'function') {
        sources.push(() => coerceFinite(deps.clock.now()));
      }
      const env = deps.env && typeof deps.env === 'object' ? deps.env : null;
      if (env && env.performance && typeof env.performance.now === 'function') {
        sources.push(() => {
          const v = coerceFinite(env.performance.now());
          return v === null ? null : v / 1000;
        });
      }
      if (env && typeof env.now === 'function') {
        sources.push(() => coerceFinite(env.now()));
      }
    } catch {
      return fallback;
    }
    for (const read of sources) {
      let v = null;
      try { v = read(); } catch { v = null; }
      if (v !== null) {
        this._lastNow = v;
        return v;
      }
    }
    return fallback;
  }

  _track(node, countCreation = true) {
    this._nodes.add(node);
    const kind = node && node._kind;
    if (countCreation && typeof kind === 'string') {
      this._createdByKind[kind] = (this._createdByKind[kind] || 0) + 1;
    }
    return node;
  }

  _untrackEnded(node) {
    if (!node || !(this._nodes instanceof Set)) return;
    this._nodes.delete(node);
  }

  _untrack(node) {
    if (!node || !(this._nodes instanceof Set)) return;
    this._nodes.delete(node);
  }

  // Live set (M917 round-2): transitive reachability from seeds —
  // the destination, nodes wired straight into it, started-not-ended
  // one-shots, and nodes with a param-automation edge out. From a live
  // node, reachability runs forward to its non-ended outputs (so a
  // wired chain master->...->tail stays fully live even though only
  // its head touches the destination) and backward to its inputs, but
  // a backward step only crosses to an input that could still carry
  // signal: one with no inputs, or with at least one non-ended input.
  // A retrigger gain fed only by its ended source therefore never
  // becomes live through the live master it feeds, and the hard-cap
  // sweep evicts it, while an unstarted oscillator wired toward the
  // destination stays live. Computed over the whole tracked registry
  // once per sweep (not per node) so the sweep stays linear.
  _liveNodeSet() {
    const live = new Set();
    const queue = [];
    const mark = (node) => {
      if (node && !live.has(node)) {
        live.add(node);
        queue.push(node);
      }
    };
    const feedsDestination = (node) => node._connections
      && Array.from(node._connections).some((d) => d && d._kind === 'destination');
    for (const node of this._nodes) {
      if (!node) continue;
      if (node._kind === 'destination' || feedsDestination(node)) mark(node);
      else if (node._started && !node._endedFired) mark(node);
      else if (node._paramConnections && node._paramConnections.size > 0) mark(node);
    }
    for (let head = 0; head < queue.length; head += 1) {
      const node = queue[head];
      if (node._connections) {
        for (const dest of node._connections) {
          if (dest && !dest._endedFired) mark(dest);
        }
      }
      if (Array.isArray(node._inputs)) {
        for (const src of node._inputs) {
          if (!src || src._endedFired || live.has(src)) continue;
          const canCarry = !Array.isArray(src._inputs) || src._inputs.length === 0
            || src._inputs.some((up) => up && !up._endedFired);
          if (canCarry) mark(src);
        }
      }
    }
    return live;
  }

  _isLiveEdgeNode(node) {
    if (!node) return false;
    if (node._kind === 'destination') return true;
    return this._liveNodeSet().has(node);
  }

  _trimEndedNodes() {
    if (!(this._nodes instanceof Set)) return;
    let ended = 0;
    for (const node of this._nodes) {
      if (node && node._endedFired) ended += 1;
    }
    if (ended > MAX_TRACKED_ENDED_NODES) {
      for (const node of Array.from(this._nodes)) {
        if (ended <= MAX_TRACKED_ENDED_NODES) break;
        if (node && node._endedFired) {
          this._nodes.delete(node);
          ended -= 1;
        }
      }
    }
    // Second pass (M917): only the hard cap drives eviction of non-live
    // nodes. A live wired chain must stay tracked whole
    // (getNodes()/diagnostics mirror the graph), so there is no small
    // window evicting live nodes; retrigger gains fed only by ended
    // sources are unreachable in the live set and drop here whenever
    // the registry actually breaches the cap.
    if (this._nodes.size <= MAX_TRACKED_NODES) return;
    const live = this._liveNodeSet();
    let excess = this._nodes.size - MAX_TRACKED_NODES;
    for (const node of Array.from(this._nodes)) {
      if (excess <= 0) break;
      if (node && node._kind !== 'destination' && !live.has(node)) {
        this._nodes.delete(node);
        excess -= 1;
      }
    }
    if (this._nodes.size > MAX_TRACKED_NODES) {
      // Last-resort backstop: even a registry full of live nodes must
      // stay bounded (oldest non-destination first).
      let over = this._nodes.size - MAX_TRACKED_NODES;
      for (const node of Array.from(this._nodes)) {
        if (over <= 0) break;
        if (node && node._kind !== 'destination') {
          this._nodes.delete(node);
          over -= 1;
        }
      }
    }
  }

  _recordAudioError(operation, cause, details) {
    try {
      const fallbackCode = operation.indexOf('resume') !== -1
        ? CODES.INVALID_STATE : CODES.INVALID_LIFECYCLE;
      const err = toStructuredAudioError(cause, fallbackCode, operation, details);
      const name = errorCauseName(cause);
      if (name) {
        try { err.causeName = name; } catch { /* ignore frozen */ }
      }
      const entry = {
        operation,
        code: safeGet(err, 'code') || CODES.INVALID_STATE,
        name: name || safeGet(err, 'name') || 'Error',
        causeName: name || safeGet(err, 'name') || 'Error',
        message: safeGet(err, 'message') || String(err),
        cause,
        error: err,
        time: (() => { try { return this.currentTime; } catch { return 0; } })(),
        ...(details && typeof details === 'object' ? details : {}),
      };
      if (!Array.isArray(this._audioErrors)) this._audioErrors = [];
      this._audioErrors.push(entry);
      if (this._audioErrors.length > MAX_AUDIO_ERRORS) {
        this._audioErrors.splice(0, this._audioErrors.length - MAX_AUDIO_ERRORS);
      }
    } catch { /* error recording never throws into game loop */ }
  }

  getAudioErrors() {
    return Array.isArray(this._audioErrors) ? this._audioErrors.slice() : [];
  }

  _noteConnect(src, dest) {
    if (this._sink && typeof this._sink.onConnect === 'function') {
      invokeSafeAsync(this._sink.onConnect, this._sink, [src, dest],
        (cause) => this._recordAudioError('connect', cause));
    }
    if (this._onConnect) { invokeSafeAsync(this._onConnect, this, [src, dest]); }
  }

  _noteDisconnect(src, dest) {
    if (this._sink && typeof this._sink.onDisconnect === 'function') {
      invokeSafeAsync(this._sink.onDisconnect, this._sink, [src, dest],
        (cause) => this._recordAudioError('disconnect', cause));
    }
    if (this._onDisconnect) { invokeSafeAsync(this._onDisconnect, this, [src, dest]); }
  }

  _setState(next) {
    if (this._state === next) return;
    const prev = this._state;
    // Freeze the clock at the transition instant, then rebase on resume.
    this._baseTime = this.currentTime;
    this._baseNow = this._rawNow();
    this._state = next;
    // State-change handlers fire on a later microtask, never synchronously
    // inside resume()/suspend()/close(): game unlock handlers that re-enter
    // audio (or read ctx.state right after the call) must not observe a
    // half-transitioned context, and `.then()` continuations queued by the
    // caller run after the handler in call order. The transition itself is
    // already visible via `state` by the time the returned promise settles.
    deferMicrotask(() => {
      if (this._onStateChange) { invokeSafeAsync(this._onStateChange, this, [next, prev]); }
      if (this._sink && typeof this._sink.onStateChange === 'function') {
        invokeSafeAsync(this._sink.onStateChange, this._sink, [next, prev],
          (cause) => this._recordAudioError('statechange', cause));
      }
      if (typeof this.onstatechange === 'function') {
        invokeSafeAsync(this.onstatechange, this, []);
      }
    });
  }

  get state() { return this._state; }
  get sampleRate() { return this._sampleRate; }
  get listener() {
    if (!this._listener) {
      const onParam = this._hooks.onParam;
      const listener = {
        positionX: new AudioParamShim(this, 'positionX', 0, { onEvent: onParam }),
        positionY: new AudioParamShim(this, 'positionY', 0, { onEvent: onParam }),
        positionZ: new AudioParamShim(this, 'positionZ', 0, { onEvent: onParam }),
        forwardX: new AudioParamShim(this, 'forwardX', 0, { onEvent: onParam }),
        forwardY: new AudioParamShim(this, 'forwardY', 0, { onEvent: onParam }),
        forwardZ: new AudioParamShim(this, 'forwardZ', -1, { onEvent: onParam }),
        upX: new AudioParamShim(this, 'upX', 0, { onEvent: onParam }),
        upY: new AudioParamShim(this, 'upY', 0, { onEvent: onParam }),
        upZ: new AudioParamShim(this, 'upZ', 1, { onEvent: onParam }),
        // Legacy setters (M837): older WebAudio game code calls
        // listener.setPosition/setOrientation instead of writing params.
        setPosition(x, y, z) {
          const px = finiteNumber(x);
          const py = finiteNumber(y);
          const pz = finiteNumber(z);
          if (px === null || py === null || pz === null) {
            throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
              'AudioListener.setPosition requires finite x/y/z');
          }
          this.positionX.value = px;
          this.positionY.value = py;
          this.positionZ.value = pz;
        },
        setOrientation(x, y, z) {
          const ox = finiteNumber(x);
          const oy = finiteNumber(y);
          const oz = finiteNumber(z);
          if (ox === null || oy === null || oz === null) {
            throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
              'AudioListener.setOrientation requires finite x/y/z');
          }
          this.forwardX.value = ox;
          this.forwardY.value = oy;
          this.forwardZ.value = oz;
        },
      };
      this._listener = listener;
    }
    return this._listener;
  }

  get currentTime() {
    if (this._state !== 'running') return this._baseTime;
    const delta = this._rawNow() - this._baseNow;
    return this._baseTime + (delta > 0 ? delta : 0);
  }

  get baseLatency() { return 0; }
  get outputLatency() { return 0; }

  _resolveHostContext() {
    const d = this._deps || {};
    const env = isObjectLike(d.env) ? d.env : null;
    const candidates = [
      d.nativeContext,
      d.audioContext,
      env ? env.nativeAudioContext : null,
      env ? env.audioContext : null,
      this._sink && typeof safeGet(this._sink, 'resume') === 'function' ? this._sink : null,
    ];
    for (const candidate of candidates) {
      if (isObjectLike(candidate) && candidate !== this && !(candidate instanceof AudioContextShim)) {
        return candidate;
      }
    }
    return null;
  }

  _resolveHostControl(method) {
    const sink = this._sink;
    if (sink && typeof sink[method] === 'function') {
      return { fn: sink[method], owner: sink };
    }
    const hostCtx = this._resolveHostContext();
    if (hostCtx && typeof hostCtx[method] === 'function') {
      return { fn: hostCtx[method], owner: hostCtx };
    }
    const deps = this._deps || {};
    if (typeof deps[method] === 'function') {
      return { fn: deps[method], owner: deps };
    }
    const hookName = 'on' + method.charAt(0).toUpperCase() + method.slice(1);
    if (typeof deps[hookName] === 'function') {
      return { fn: deps[hookName], owner: deps };
    }
    return null;
  }

  _runHostControl(method) {
    const hook = this._resolveHostControl(method);
    if (!hook) return null;
    try {
      const ret = hook.fn.call(hook.owner);
      if (ret && (typeof ret === 'object' || typeof ret === 'function')) {
        const then = safeGet(ret, 'then');
        if (typeof then === 'function') return Promise.resolve(ret);
      }
      return null;
    } catch (cause) {
      return Promise.reject(cause);
    }
  }

  resume() {
    if (this._state === 'closed') {
      const err = createAirAudioError(Error, CODES.CLOSED,
        'cannot resume a closed AudioContext');
      const p = Promise.reject(err);
      // A fire-and-forget `ctx.resume()` (clash/flippy detach the promise)
      // must not surface as an unhandled rejection once the context closed.
      p.catch(() => {});
      return p;
    }
    const epochNow = this._stateEpoch || 0;
    if (this._resumeInFlight && this._resumeInFlight.epoch === epochNow) {
      this._resumeInFlight.promise.catch(() => {});
      return this._resumeInFlight.promise;
    }
    if (this._state === 'suspended' || this._state === 'interrupted') {
      const epochAtCall = epochNow;
      let hostCall;
      try {
        hostCall = this._runHostControl('resume');
      } catch (cause) {
        hostCall = Promise.reject(cause);
      }
      if (hostCall) {
        const timeoutRaw = this._deps.resumeTimeoutMs !== undefined
          ? this._deps.resumeTimeoutMs
          : (this._deps.env && isObjectLike(this._deps.env)
            ? safeGet(this._deps.env, 'resumeTimeoutMs') : undefined);
        const timeoutMs = typeof timeoutRaw === 'number' && Number.isFinite(timeoutRaw) && timeoutRaw > 0
          ? timeoutRaw : DEFAULT_RESUME_TIMEOUT_MS;
        const record = { promise: null, epoch: epochAtCall, timer: null };
        let settled = false;
        const clearTimer = () => {
          if (record.timer !== null) {
            try { clearTimeout(record.timer); } catch { /* ignore */ }
            record.timer = null;
          }
        };
        // State updates ONLY when the host resume promise fulfills in the
        // same state epoch. On autoplay rejection or timeout the context
        // stays suspended so the next user gesture can retry; fire-and-forget
        // callers are protected from unhandledRejection via .catch branch.
        const p = new Promise((resolve, reject) => {
          const settleResolve = () => {
            if (settled) return;
            settled = true;
            clearTimer();
            if (this._resumeInFlight === record) this._resumeInFlight = null;
            if (this._state !== 'closed'
              && (this._stateEpoch || 0) === epochAtCall
              && (this._state === 'suspended' || this._state === 'interrupted')) {
              this._setState('running');
            }
            resolve(undefined);
          };
          const settleReject = (cause) => {
            if (settled) return;
            settled = true;
            clearTimer();
            if (this._resumeInFlight === record) this._resumeInFlight = null;
            this._recordAudioError('resume', cause);
            if (cause && safeGet(cause, 'name') === 'AirAudioError') {
              reject(cause);
              return;
            }
            const wrapped = toStructuredAudioError(cause, CODES.INVALID_STATE, 'resume');
            try { wrapped.causeName = errorCauseName(cause) || 'Error'; } catch { /* ignore */ }
            reject(wrapped);
          };
          try {
            record.timer = setTimeout(() => {
              const timeoutCause = new Error('resume timed out after ' + timeoutMs + 'ms without host settlement');
              try { timeoutCause.name = 'TimeoutError'; } catch { /* ignore */ }
              settleReject(timeoutCause);
            }, timeoutMs);
            if (record.timer && typeof record.timer.unref === 'function') record.timer.unref();
          } catch { record.timer = null; }
          Promise.resolve(hostCall).then(settleResolve, settleReject);
        });
        record.promise = p;
        this._resumeInFlight = record;
        p.catch(() => {});
        return p;
      }
    }
    if (this._state === 'suspended' || this._state === 'interrupted') {
      this._setState('running');
    }
    const done = Promise.resolve();
    done.catch(() => {});
    return done;
  }

  suspend() {
    if (this._state === 'closed') {
      const err = createAirAudioError(Error, CODES.CLOSED,
        'cannot suspend a closed AudioContext');
      const p = Promise.reject(err);
      p.catch(() => {});
      return p;
    }
    let hostCall = null;
    try {
      hostCall = this._runHostControl('suspend');
    } catch (cause) {
      hostCall = Promise.reject(cause);
    }
    this._stateEpoch = (this._stateEpoch || 0) + 1;
    this._resumeInFlight = null;
    if (!hostCall) {
      if (this._state === 'running') this._setState('suspended');
      return Promise.resolve();
    }
    const p = hostCall.then(() => {
      if (this._state === 'running') this._setState('suspended');
    }, (cause) => {
      this._recordAudioError('suspend', cause);
      throw toStructuredAudioError(cause, CODES.INVALID_STATE, 'suspend');
    });
    p.catch(() => {});
    return p;
  }

  close() {
    if (this._state === 'closed') return Promise.resolve();
    this._stateEpoch = (this._stateEpoch || 0) + 1;
    this._resumeInFlight = null;
    let hostCall = null;
    try {
      hostCall = this._runHostControl('close');
    } catch (cause) {
      hostCall = Promise.reject(cause);
    }
    this._setState('closed');
    this._closed = true;
    teardownConnections(this);
    if (hostCall) hostCall.catch((cause) => { this._recordAudioError('close', cause); });
    const p = Promise.resolve();
    p.catch(() => {});
    return p;
  }

  _assertOpen(method) {
    if (this._state === 'closed') {
      throw createAirAudioError(Error, CODES.CLOSED,
        'AudioContext.' + method + ' called on a closed context', { method });
    }
  }

  createGain() {
    this._assertOpen('createGain');
    return this._track(new GainNodeShim(this, this._hooks));
  }

  createOscillator() {
    this._assertOpen('createOscillator');
    return this._track(new OscillatorNodeShim(this, this._hooks));
  }

  createBufferSource() {
    this._assertOpen('createBufferSource');
    return this._track(new BufferSourceNodeShim(this, this._hooks));
  }

  createBiquadFilter() {
    this._assertOpen('createBiquadFilter');
    return this._track(new BiquadFilterNodeShim(this, this._hooks));
  }

  createDynamicsCompressor() {
    this._assertOpen('createDynamicsCompressor');
    return this._track(new DynamicsCompressorNodeShim(this, this._hooks));
  }

  createStereoPanner() {
    this._assertOpen('createStereoPanner');
    return this._track(new StereoPannerNodeShim(this, this._hooks));
  }

  createPanner() {
    this._assertOpen('createPanner');
    return this._track(new PannerNodeShim(this, this._hooks));
  }

  createDelay(maxDelayTime) {
    this._assertOpen('createDelay');
    if (maxDelayTime !== undefined) {
      const cap = coerceFinite(maxDelayTime);
      if (cap === null || cap <= 0) {
        throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
          'createDelay maxDelayTime must be positive and finite',
          { maxDelayTime });
      }
    }
    const node = new DelayNodeShim(this, this._hooks);
    const cap = maxDelayTime === undefined ? 1 : coerceFinite(maxDelayTime);
    const effectiveCap = cap !== null && cap > 0 ? cap : 1;
    node.delayTime = new AudioParamShim(node, 'delayTime', 0, {
      minValue: 0,
      maxValue: effectiveCap,
      onEvent: this._hooks.onParam,
    });
    // Spec surface (M865 probe: delay.maxDelayTime read undefined): a
    // read-only accessor mirroring the delayTime cap this node was built
    // with. Assignments fail in strict mode instead of silently sticking.
    Object.defineProperty(node, 'maxDelayTime', {
      enumerable: true, configurable: true,
      get() { return effectiveCap; },
    });
    return this._track(node);
  }

  createWaveShaper() {
    this._assertOpen('createWaveShaper');
    return this._track(new WaveShaperNodeShim(this, this._hooks));
  }

  createConvolver() {
    this._assertOpen('createConvolver');
    return this._track(new ConvolverNodeShim(this, this._hooks));
  }

  createChannelMerger(numberOfInputs) {
    this._assertOpen('createChannelMerger');
    const node = new AudioNodeShim(this, 'channel-merger', this._hooks);
    if (numberOfInputs === undefined) {
      node._numberOfInputs = 1;
    } else {
      const n = Number(numberOfInputs);
      if (!Number.isInteger(n) || n < 1 || n > 32) {
        throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
          'createChannelMerger numberOfInputs must be an integer in 1..32',
          { numberOfInputs });
      }
      node._numberOfInputs = n;
    }
    // Public readonly count (WebAudio surface); the private field above is
    // kept for existing diagnostics/tests that read it.
    Object.defineProperty(node, 'numberOfInputs', {
      value: node._numberOfInputs, writable: false, enumerable: true, configurable: false,
    });
    return this._track(node);
  }

  createChannelSplitter(numberOfOutputs) {
    this._assertOpen('createChannelSplitter');
    const node = new AudioNodeShim(this, 'channel-splitter', this._hooks);
    if (numberOfOutputs === undefined) {
      node._numberOfOutputs = 1;
    } else {
      const n = Number(numberOfOutputs);
      if (!Number.isInteger(n) || n < 1 || n > 32) {
        throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
          'createChannelSplitter numberOfOutputs must be an integer in 1..32',
          { numberOfOutputs });
      }
      node._numberOfOutputs = n;
    }
    Object.defineProperty(node, 'numberOfOutputs', {
      value: node._numberOfOutputs, writable: false, enumerable: true, configurable: false,
    });
    return this._track(node);
  }

  createAnalyser() {
    this._assertOpen('createAnalyser');
    const node = new AudioNodeShim(this, 'analyser', this._hooks);
    const onParam = this._hooks.onParam;
    // fftSize is a validated accessor (power of two in 32..32768, as in the
    // spec): invalid assignments throw and keep the old value, valid ones
    // resize the backing stores and the derived frequencyBinCount (fftSize/2,
    // read-only). Previously both were plain fields, so fftSize=9999 was
    // accepted with a stale bin count.
    let fftSizeValue = 2048;
    Object.defineProperty(node, 'fftSize', {
      enumerable: true, configurable: true,
      get() { return fftSizeValue; },
      set(next) {
        const n = Number(next);
        if (!Number.isInteger(n) || n < 32 || n > 32768 || (n & (n - 1)) !== 0) {
          throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
            'AnalyserNode fftSize must be a power of two in 32..32768', { fftSize: next });
        }
        if (n === fftSizeValue) return;
        fftSizeValue = n;
        node._freqData = new Uint8Array(n / 2);
        node._timeData = new Uint8Array(n).fill(128);
      },
    });
    Object.defineProperty(node, 'frequencyBinCount', {
      enumerable: true, configurable: true,
      get() { return fftSizeValue / 2; },
    });
    // minDecibels/maxDecibels/smoothingTimeConstant were plain fields, so
    // NaN, out-of-range smoothing and inverted dB ranges (min >= max) were
    // recorded verbatim. Spec: smoothing in [0,1]; minDecibels must stay
    // below maxDecibels and vice versa — violations throw and keep the old
    // value.
    let minDecibelsValue = -100;
    let maxDecibelsValue = -30;
    let smoothingValue = 0.8;
    Object.defineProperty(node, 'minDecibels', {
      enumerable: true, configurable: true,
      get() { return minDecibelsValue; },
      set(next) {
        const n = coerceFinite(next);
        if (n === null || n >= maxDecibelsValue) {
          throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
            'AnalyserNode minDecibels must be finite and below maxDecibels', { minDecibels: next });
        }
        minDecibelsValue = n;
      },
    });
    Object.defineProperty(node, 'maxDecibels', {
      enumerable: true, configurable: true,
      get() { return maxDecibelsValue; },
      set(next) {
        const n = coerceFinite(next);
        if (n === null || n <= minDecibelsValue) {
          throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
            'AnalyserNode maxDecibels must be finite and above minDecibels', { maxDecibels: next });
        }
        maxDecibelsValue = n;
      },
    });
    Object.defineProperty(node, 'smoothingTimeConstant', {
      enumerable: true, configurable: true,
      get() { return smoothingValue; },
      set(next) {
        const n = coerceFinite(next);
        if (n === null || n < 0 || n > 1) {
          throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
            'AnalyserNode smoothingTimeConstant must be finite and in [0, 1]', { smoothingTimeConstant: next });
        }
        smoothingValue = n;
      },
    });
    node._freqData = new Uint8Array(node.frequencyBinCount);
    // Silence in the byte time-domain is 128 (midpoint), not 0: games test
    // `getByteTimeDomainData(...).some((v) => v !== 128)` for silence.
    node._timeData = new Uint8Array(node.fftSize).fill(128);
    // Typed-array contract (M805): real AnalyserNode get*Data methods require
    // a Float32Array (float variants) or Uint8Array (byte variants). Plain
    // arrays leaked a raw TypeError from the byte copies and were silently
    // accepted by the float fills (probe). Null/undefined stays a no-op for
    // backward compatibility with games that probe with no argument.
    const requireAnalyserArray = (arr, ctor, method) => {
      if (arr === null || arr === undefined) return false;
      if (!(arr instanceof ctor)) {
        throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
          method + ' requires a ' + ctor.name + ' argument');
      }
      return true;
    };
    node.getFloatFrequencyData = (arr) => {
      if (requireAnalyserArray(arr, Float32Array, 'getFloatFrequencyData')) {
        // Fill only the available bins (M837): an oversized array keeps its
        // tail, matching the byte variants' subarray copy above.
        arr.subarray(0, node.frequencyBinCount).fill(-100);
      }
    };
    node.getFloatTimeDomainData = (arr) => {
      if (requireAnalyserArray(arr, Float32Array, 'getFloatTimeDomainData')) {
        arr.subarray(0, node.fftSize).fill(0);
      }
    };
    node.getByteFrequencyData = (arr) => {
      if (requireAnalyserArray(arr, Uint8Array, 'getByteFrequencyData')) {
        arr.set(node._freqData.subarray(0, arr.length));
      }
    };
    node.getByteTimeDomainData = (arr) => {
      if (requireAnalyserArray(arr, Uint8Array, 'getByteTimeDomainData')) {
        arr.set(node._timeData.subarray(0, arr.length));
      }
    };
    void onParam;
    return this._track(node);
  }

  createBuffer(numberOfChannels, length, sampleRate) {
    this._assertOpen('createBuffer');
    const channels = Number(numberOfChannels);
    const len = Number(length);
    const rate = sampleRate === undefined ? this._sampleRate : Number(sampleRate);
    if (!Number.isInteger(channels) || channels < 1 || channels > 32) {
      throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
        'createBuffer numberOfChannels must be an integer in 1..32', { numberOfChannels });
    }
    if (!Number.isInteger(len) || len < 0) {
      throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
        'createBuffer length must be a non-negative integer', { length });
    }
    if (!Number.isFinite(rate) || rate <= 0) {
      throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
        'createBuffer sampleRate must be positive', { sampleRate });
    }
    const channelData = Array.from({ length: channels }, () => new Float32Array(len));
    const buffer = new AudioBufferShim({ numberOfChannels: channels, sampleRate: rate, channelData });
    if (!this._buffers.includes(buffer)) this._buffers.push(buffer);
    return buffer;
  }

  decodeAudioData(data, successCallback, errorCallback) {
    // Fully async (M917): the body runs in a microtask so callbacks and the
    // returned promise always settle after the caller returns — never
    // synchronously inside the call. Settle-once guards ensure the pair of
    // (successCallback | errorCallback) and the returned promise can never
    // double-notify, even if an underlying decoder fires callbacks AND settles
    // a promise. A legacy caller that ignores the returned promise never leaves
    // an unhandled rejection; modern await/.catch() callers still observe it.
    const hasCallback = typeof successCallback === 'function'
      || typeof errorCallback === 'function';
    let notified = false;
    const notifySuccess = (buffer) => {
      if (notified) return;
      notified = true;
      if (typeof successCallback === 'function') {
        invokeSafeAsync(successCallback, undefined, [buffer]);
      }
    };
    const notifyError = (err) => {
      if (notified) return;
      notified = true;
      if (typeof errorCallback === 'function') {
        invokeSafeAsync(errorCallback, undefined, [err]);
      }
    };
    const promise = Promise.resolve()
      .then(() => this._decodeAudioDataAsync(data))
      .then(
        (buffer) => {
          notifySuccess(buffer);
          return buffer;
        },
        (err) => {
          notifyError(err);
          throw err;
        },
      );
    if (hasCallback) promise.catch(() => {});
    return promise;
  }

  _runInjectedDecoder(decoder, decoderOwner, data, nativeStyle) {
    const self = this;
    const timeoutRaw = this._deps.decodeTimeoutMs !== undefined
      ? this._deps.decodeTimeoutMs
      : (this._deps.env && isObjectLike(this._deps.env)
        ? safeGet(this._deps.env, 'decodeTimeoutMs') : undefined);
    const timeoutMs = typeof timeoutRaw === 'number' && Number.isFinite(timeoutRaw) && timeoutRaw > 0
      ? timeoutRaw : DEFAULT_CALLBACK_DECODE_TIMEOUT_MS;

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const clearTimer = () => {
        if (timer !== null) {
          try { clearTimeout(timer); } catch { /* ignore */ }
          timer = null;
        }
      };
      const settleResolve = (value) => {
        if (settled) return;
        settled = true;
        clearTimer();
        resolve(value);
      };
      const settleReject = (cause) => {
        if (settled) return;
        settled = true;
        clearTimer();
        reject(cause);
      };

      // Argument 2 for shim-style hooks must remain usable as `context`
      // (context.createBuffer / context.sampleRate) for existing hooks, while
      // legacy WebAudio callbacks expect a callable success callback in slot 2
      // and error callback in slot 3. A callable Proxy bridges both shapes.
      let successArg = (value) => settleResolve(value);
      const errorArg = (cause) => settleReject(cause);
      if (!nativeStyle) {
        try {
          successArg = new Proxy(successArg, {
            get(target, prop, receiver) {
              if (typeof prop === 'symbol' || prop in target || prop === 'then') {
                return Reflect.get(target, prop, receiver);
              }
              const v = safeGet(self, prop);
              return typeof v === 'function' ? v.bind(self) : v;
            },
            has(target, prop) {
              return prop in target || (typeof prop !== 'symbol' && safeGet(self, prop) !== undefined);
            },
          });
        } catch {
          successArg = (value) => settleResolve(value);
        }
      }

      let ret;
      try {
        ret = decoder.call(decoderOwner, data, successArg, errorArg);
      } catch (cause) {
        settleReject(cause);
        return;
      }
      const armCallbackTimeout = () => {
        if (settled || timer !== null) return;
        try {
          timer = setTimeout(() => {
            settleReject(createAirAudioError(Error, CODES.DECODE_FAILED,
              'decodeAudioData callback-only decoder did not settle'));
          }, timeoutMs);
          if (timer && typeof timer.unref === 'function') timer.unref();
        } catch { timer = null; }
      };
      const declaresCallbackParam = nativeStyle || decoder.length >= 3;

      if (isObjectLike(ret)) {
        let then = null;
        try { then = ret.then; } catch (cause) {
          settleReject(cause);
          return;
        }
        if (typeof then === 'function') {
          // Absorb any rejection on the returned promise via .then(_, reject)
          // so callback-style callers never see unhandledRejection.
          Promise.resolve(ret).then(
            (value) => {
              if (settled) return;
              if (value === undefined && declaresCallbackParam) {
                // Callback-style async function returned a Promise<void>:
                // keep waiting for its callback rather than treating undefined
                // as the decoded buffer.
                armCallbackTimeout();
                return;
              }
              settleResolve(value);
            },
            settleReject,
          );
          return;
        }
        settleResolve(ret);
        return;
      }
      if (ret !== undefined) {
        settleResolve(ret);
        return;
      }
      // Callback-only legacy implementation returned undefined (and non-
      // promise-style hook with declared callbacks). Callbacks settle the
      // promise above; guard against one that never calls back.
      armCallbackTimeout();
    });
  }

  async _decodeAudioDataAsync(data) {
    // byteLength is read through safeGet so a throwing getter fails closed as
    // a rejection instead of escaping synchronously.
    const byteLength = (!data || (typeof data !== 'object' && typeof data !== 'function'))
      ? undefined : safeGet(data, 'byteLength');
    if (this._state === 'closed') {
      this._decodeFailures += 1;
      throw createAirAudioError(Error, CODES.CLOSED,
        'AudioContext.decodeAudioData called on a closed context', { method: 'decodeAudioData' });
    }
    if (typeof byteLength !== 'number'
      || !Number.isFinite(byteLength) || byteLength < 0) {
      this._decodeFailures += 1;
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'decodeAudioData requires an ArrayBuffer-like value with byteLength');
    }
    const env = this._deps.env && isObjectLike(this._deps.env) ? this._deps.env : null;
    let decoder = null;
    let decoderOwner = null;
    let nativeStyle = false;
    if (typeof this._deps.decodeAudioData === 'function') {
      decoder = this._deps.decodeAudioData;
      decoderOwner = this._deps;
      // Hooks explicitly injected via options.decodeAudioData follow the shim
      // (data, context) contract unless they declare >=3 args (legacy callbacks).
      nativeStyle = decoder.length >= 3 && this._deps.decodeAudioDataIsNative === true;
    } else if (env && typeof env.decodeAudioData === 'function') {
      decoder = env.decodeAudioData;
      decoderOwner = env;
    } else if (env && typeof env.audioDecode === 'function') {
      decoder = env.audioDecode;
      decoderOwner = env;
    } else if (this._sink && typeof this._sink.decodeAudioData === 'function') {
      decoder = this._sink.decodeAudioData;
      decoderOwner = this._sink;
      nativeStyle = true;
    } else {
      const hostCtx = this._resolveHostContext();
      if (hostCtx && typeof hostCtx.decodeAudioData === 'function') {
        decoder = hostCtx.decodeAudioData;
        decoderOwner = hostCtx;
        nativeStyle = true;
      }
    }
    let buffer;
    if (typeof decoder === 'function') {
      try {
        buffer = await this._runInjectedDecoder(decoder, decoderOwner, data, nativeStyle);
      } catch (cause) {
        this._decodeFailures += 1;
        this._recordAudioError('decodeAudioData', cause, { byteLength: Number(byteLength) || 0 });
        const causeMsg = (() => {
          try { return cause && cause.message ? cause.message : String(cause); } catch { return 'decode error'; }
        })();
        throw createAirAudioError(Error, CODES.DECODE_FAILED,
          'injected decodeAudioData failed: ' + causeMsg, { causeName: errorCauseName(cause) }, cause);
      }
      // A decoder result must carry a finite, non-negative duration. An
      // infinite/negative/NaN duration fails closed as DECODE_FAILED below
      // instead of leaking a raw RangeError from the wrap allocation or
      // silently wrapping to a zero-length buffer. The wrap rate and the
      // derived frame count are validated before allocating: a present but
      // non-positive/non-finite sampleRate, or a duration*rate beyond the
      // maximum wrap length, takes the same DECODE_FAILED branch (an absent
      // sampleRate still falls back to the context rate, as before).
      const durationValid = Boolean(buffer) && typeof buffer === 'object'
        && typeof safeGet(buffer, 'duration') === 'number'
        && Number.isFinite(safeGet(buffer, 'duration'))
        && safeGet(buffer, 'duration') >= 0;
      let wrapFailed = !durationValid;
      if (durationValid && typeof safeGet(buffer, 'getChannelData') !== 'function') {
        // Tolerate plain { duration, sampleRate, ... } shapes by wrapping.
        const rawRate = safeGet(buffer, 'sampleRate');
        const rate = rawRate === undefined || rawRate === null ? this._sampleRate : rawRate;
        const rateValid = typeof rate === 'number' && Number.isFinite(rate) && rate > 0;
        const len = rateValid ? Math.floor(buffer.duration * rate) : -1;
        const lenValid = Number.isInteger(len) && len >= 0 && len <= MAX_DECODE_WRAP_FRAMES;
        if (rateValid && lenValid) {
          const channels = Number.isInteger(buffer.numberOfChannels) && buffer.numberOfChannels > 0
            ? buffer.numberOfChannels : 1;
          try {
            buffer = new AudioBufferShim({
              numberOfChannels: channels,
              sampleRate: rate,
              channelData: Array.from({ length: channels }, () => new Float32Array(len)),
            });
          } catch {
            wrapFailed = true;
          }
        } else {
          wrapFailed = true;
        }
      }
      if (wrapFailed) {
        this._decodeFailures += 1;
        const err = createAirAudioError(Error, CODES.DECODE_FAILED,
          'injected decodeAudioData returned an invalid buffer');
        this._recordAudioError('decodeAudioData', err, { byteLength: Number(byteLength) || 0 });
        throw err;
      }
    } else {
      // No decoder injected: estimate a silent buffer. Duration derives from
      // byte length at ~16 bytes per frame (stereo 16-bit heuristic) so game
      // code reading buffer.duration still gets a positive, stable value.
      const bytes = Number(byteLength) || 0;
      const frames = Math.max(1, Math.floor(bytes / 4));
      buffer = new AudioBufferShim({
        numberOfChannels: 2,
        sampleRate: this._sampleRate,
        channelData: [new Float32Array(frames), new Float32Array(frames)],
      });
      this._decodes.push({ byteLength: bytes, duration: buffer.duration, via: 'silent-estimate' });
    }
    if (typeof decoder === 'function') {
      this._decodes.push({ byteLength: Number(byteLength) || 0, duration: buffer.duration, via: 'injected' });
    }
    if (!this._buffers.includes(buffer)) this._buffers.push(buffer);
    return buffer;
  }

  createPeriodicWave(real, imag, constraints) {
    this._assertOpen('createPeriodicWave');
    if (!real || !imag || typeof real.length !== 'number' || typeof imag.length !== 'number'
      || real.length !== imag.length || real.length === 0) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'createPeriodicWave requires equal-length non-empty real and imag arrays');
    }
    void constraints;
    // Deep-freeze the copies (M865 probe: mutating the returned wave's real
    // array succeeded, so one consumer could rewrite another oscillator's
    // wave). Spec PeriodicWave components are read-only Float32Arrays.
    return Object.freeze({
      real: Object.freeze(Array.from(real)),
      imag: Object.freeze(Array.from(imag)),
    });
  }

  getNodes(kind) {
    if (kind === undefined || kind === null) return Array.from(this._nodes);
    return Array.from(this._nodes).filter((n) => n.kind === kind);
  }

  getDecodes() {
    return this._decodes.map((d) => ({ ...d }));
  }

  // Silent media-element clock source for HTMLAudioElementShim (M917).
  _mediaNow() {
    return this.currentTime;
  }

  // Internal teardown helper used by shim.dispose(). Bypasses the public
  // disconnect() closed-context guard so close/dispose always notify sinks
  // and clean peer graph state even after close() already ran.
  _dispose() {
    this._stateEpoch = (this._stateEpoch || 0) + 1;
    this._resumeInFlight = null;
    teardownConnections(this);
    this._nodes.clear();
    this._buffers.length = 0;
  }
}

// ---------------------------------------------------------------------------
// Silent media element (M917)
// ---------------------------------------------------------------------------
//
// Real games that do not use WebAudio reach for `new Audio(src)` /
// `document.createElement('audio')` and gate menu transitions on
// `el.play().then(...)`, `oncanplaythrough`, or `addEventListener('ended')`.
// The shim's media element mirrors that surface without producing sound:
//   - play() ALWAYS returns a (settled-on-microtask) Promise — never
//     undefined, never a synchronous throw — so `.play().catch()` chains and
//     `audio.play().then(unlock)` transitions cannot stall on a TypeError.
//     With no/empty src it resolves silently (a disabled/no-device element
//     still behaves like a working silent clock); `load()`/`src=` (re)arms
//     the element and fires canplaythrough (oncanplaythrough + listeners)
//     asynchronously.
//   - currentTime advances on the injected platform clock (the env clock or
//     performance.now supplied via createAudioShim options) while playing
//     and freezes while paused/ended; duration is a positive silent estimate
//     (Infinity for live streams src === '') unless the host injects
//     `duration` via options/env. Seeking clamps into [0, duration].
//   - volume clamps to [0,1] (non-finite input ignored, value kept); muted
//     is a plain boolean; loop restarts at the end instead of firing ended
//     (the `ended` event fires once per non-looping end, async).
//   - addEventListener/removeEventListener support 'play' | 'pause' |
//     'ended' | 'canplay' | 'canplaythrough' | 'error' | 'timeupdate';
//     handlers run isolated (a throwing listener never breaks play()).
//     Property handlers (onplay/onpause/onended/oncanplaythrough/onerror)
//     fire alongside listeners. A tiny event object {type, target} is passed.
//   - pause() is synchronous and idempotent; currentTime/volume/muted/loop
//     assignments never throw on hostile values (NaN/Infinity ignored or
//     clamped, throwing-setter hostile objects contained by safeGet).
// Nothing touches bare host globals: the clock comes from the injected
// options (now/clock/env) captured by createAudioShim, so the element runs
// identically in browsers, Node tests, and wx-style hosts.
// Field initialization shared by the class constructor and the factory
// constructor in index.mjs (which must initialize `this` directly: deferred
// event closures capture the element, so copying state from a temporary
// would leave on* handlers reading the wrong object).
export function initMediaElementState(self, deps, src) {
    const d = deps && typeof deps === 'object' ? deps : {};
    self._deps = d;
    self._src = typeof src === 'string' ? src : '';
    self._duration = (typeof d.duration === 'number' && Number.isFinite(d.duration) && d.duration > 0)
      ? d.duration : Infinity;
    self._currentTime = 0;
    self._baseTime = 0;
    self._baseNow = null;
    self._playing = false;
    self._ended = false;
    self._volume = 1;
    self._muted = false;
    self._loop = false;
    self._listeners = new Map();
    self._playGeneration = 0;
    self._audioErrors = [];
    self._lastError = null;
    self._hostMedia = isObjectLike(d.hostMedia) ? d.hostMedia
      : (isObjectLike(d.nativeMedia) ? d.nativeMedia : null);
    self.onplay = null;
    self.onpause = null;
    self.onended = null;
    self.oncanplay = null;
    self.oncanplaythrough = null;
    self.onerror = null;
    self.ontimeupdate = null;
    if (self._src) self._arm();
    return self;
}

export class HTMLAudioElementShim {
  constructor(deps, src) {
    initMediaElementState(this, deps, src);
  }

  _rawNow() {
    const fallback = typeof this._lastNow === 'number' && Number.isFinite(this._lastNow)
      ? this._lastNow : 0;
    const deps = this._deps || {};
    const sources = [];
    try {
      if (typeof deps.now === 'function') sources.push(() => coerceFinite(deps.now()));
      if (deps.clock && typeof deps.clock.now === 'function') {
        sources.push(() => coerceFinite(deps.clock.now()));
      }
      const env = deps.env && typeof deps.env === 'object' ? deps.env : null;
      if (env && env.performance && typeof env.performance.now === 'function') {
        sources.push(() => {
          const v = coerceFinite(env.performance.now());
          return v === null ? null : v / 1000;
        });
      }
      if (env && typeof env.now === 'function') sources.push(() => coerceFinite(env.now()));
      if (deps.context && typeof deps.context._mediaNow === 'function') {
        sources.push(() => coerceFinite(deps.context._mediaNow()));
      }
    } catch {
      return fallback;
    }
    for (const read of sources) {
      let v = null;
      try { v = read(); } catch { v = null; }
      if (v !== null && Number.isFinite(v)) {
        this._lastNow = v;
        return v;
      }
    }
    return fallback;
  }

  _nowSeconds() {
    return this._rawNow();
  }

  _emit(type) {
    const event = { type, target: this };
    const handler = safeGet(this, 'on' + type);
    if (typeof handler === 'function') safeCall(handler, this, [event]);
    const list = this._listeners.get(type);
    if (list) {
      for (const fn of Array.from(list)) safeCall(fn, this, [event]);
    }
  }

  _arm() {
    this._baseTime = 0;
    this._currentTime = 0;
    this._ended = false;
    this._baseNow = this._playing ? this._nowSeconds() : null;
    deferMicrotask(() => {
      this._emit('canplay');
      deferMicrotask(() => this._emit('canplaythrough'));
    });
  }

  get src() { return this._src; }
  set src(next) {
    this._src = typeof next === 'string' ? next : String(next == null ? '' : next);
    this._arm();
  }

  get duration() { return this._duration; }
  get paused() { return !this._playing; }
  get ended() { return this._ended; }
  get readyState() { return 4; }
  get networkState() { return 1; }
  get error() { return this._lastError || null; }

  getAudioErrors() {
    return Array.isArray(this._audioErrors) ? this._audioErrors.slice() : [];
  }

  _recordMediaError(operation, cause) {
    try {
      const err = toStructuredAudioError(cause, CODES.INVALID_STATE, operation);
      const entry = {
        operation,
        code: safeGet(err, 'code') || CODES.INVALID_STATE,
        name: errorCauseName(cause) || safeGet(err, 'name') || 'Error',
        causeName: errorCauseName(cause) || safeGet(err, 'name') || 'Error',
        message: safeGet(err, 'message') || String(err),
        cause,
        error: err,
      };
      if (!Array.isArray(this._audioErrors)) this._audioErrors = [];
      this._audioErrors.push(entry);
      if (this._audioErrors.length > MAX_AUDIO_ERRORS) {
        this._audioErrors.splice(0, this._audioErrors.length - MAX_AUDIO_ERRORS);
      }
      this._lastError = err;
    } catch { /* error recording never throws */ }
  }

  _resolveHostPlay() {
    const deps = this._deps || {};
    const env = isObjectLike(deps.env) ? deps.env : null;
    const hostMedia = this._hostMedia
      || (env && isObjectLike(env.hostMedia) ? env.hostMedia : null);
    if (hostMedia && typeof hostMedia.play === 'function') {
      return { fn: hostMedia.play, owner: hostMedia };
    }
    const hook = typeof deps.play === 'function' ? deps.play
      : (typeof deps.onPlay === 'function' ? deps.onPlay : null)
      || (env && typeof env.mediaPlay === 'function' ? env.mediaPlay : null);
    if (hook) return { fn: hook, owner: deps };
    const sink = isObjectLike(deps.sink) ? deps.sink
      : (env && isObjectLike(env.sink) ? env.sink : null);
    if (sink && typeof sink.onMediaPlay === 'function') {
      return { fn: sink.onMediaPlay, owner: sink };
    }
    return null;
  }
  get playbackRate() { return 1; }
  set playbackRate(_v) { /* silent clock: rate is accepted and ignored */ }
  get loop() { return this._loop; }
  set loop(next) { this._loop = Boolean(next); }
  get muted() { return this._muted; }
  set muted(next) { this._muted = Boolean(next); }

  get volume() { return this._volume; }
  set volume(next) {
    const n = coerceFinite(next);
    if (n === null) return;
    this._volume = Math.min(1, Math.max(0, n));
  }

  get currentTime() {
    if (!this._playing) return this._currentTime;
    const now = this._nowSeconds();
    const base = this._baseNow === null ? now : this._baseNow;
    const elapsed = Math.max(0, now - base);
    let t = this._baseTime + elapsed;
    if (Number.isFinite(this._duration) && this._duration > 0) {
      if (t >= this._duration) {
        if (this._loop) {
          t = this._duration > 0 ? t % this._duration : 0;
          this._baseTime = t;
          this._baseNow = now;
        } else {
          t = this._duration;
          this._finishEnded();
        }
      }
    }
    this._currentTime = t;
    return t;
  }

  set currentTime(next) {
    const n = coerceFinite(next);
    if (n === null) return;
    let t = Math.max(0, n);
    if (Number.isFinite(this._duration) && this._duration > 0) {
      t = Math.min(t, this._duration);
    }
    this._currentTime = t;
    this._baseTime = t;
    if (this._playing) this._baseNow = this._nowSeconds();
    if (t < this._duration) this._ended = false;
  }

  _finishEnded() {
    if (this._ended) return;
    this._ended = true;
    this._playing = false;
    const generation = this._playGeneration;
    deferMicrotask(() => {
      if (this._ended && generation === this._playGeneration) this._emit('ended');
    });
  }

  load() {
    this._arm();
  }

  play() {
    let playResult;
    try {
      const generation = ++this._playGeneration;
      if (this._ended || (Number.isFinite(this._duration) && this._currentTime >= this._duration && this._duration > 0)) {
        this._currentTime = 0;
        this._baseTime = 0;
        this._ended = false;
      }
      this._playing = true;
      this._baseNow = this._nowSeconds();
      this._baseTime = this._currentTime;
      deferMicrotask(() => {
        if (generation !== this._playGeneration) return;
        this._emit('play');
      });

      // Optional host media bridge: if a host play() implementation exists,
      // invoke it inside try/catch and absorb any Promise rejection (autoplay
      // NotAllowedError) without emitting unhandledRejection or rejecting
      // el.play(). play() ALWAYS resolves quietly.
      const hostPlay = this._resolveHostPlay();
      if (hostPlay) {
        let hostRet;
        try {
          hostRet = hostPlay.fn.call(hostPlay.owner, this);
        } catch (cause) {
          this._recordMediaError('play', cause);
          hostRet = null;
        }
        if (isObjectLike(hostRet)) {
          let then;
          try { then = hostRet.then; } catch (cause) {
            then = null;
            this._recordMediaError('play', cause);
          }
          if (typeof then === 'function') {
            playResult = Promise.resolve(hostRet).then(
              () => undefined,
              (cause) => {
                this._recordMediaError('play', cause);
                return undefined;
              },
            );
          }
        }
      }
    } catch (cause) {
      try { this._recordMediaError('play', cause); } catch { /* ignore */ }
      playResult = null;
    }
    const p = playResult
      ? playResult.then(() => undefined, (cause) => {
        try { this._recordMediaError('play', cause); } catch { /* ignore */ }
        return undefined;
      })
      : Promise.resolve();
    p.catch(() => {});
    return p;
  }

  pause() {
    if (!this._playing) return;
    this._currentTime = this.currentTime;
    this._playing = false;
    if (!this._ended) deferMicrotask(() => this._emit('pause'));
  }

  addEventListener(type, fn) {
    if (typeof fn !== 'function') return;
    const key = String(type);
    let list = this._listeners.get(key);
    if (!list) {
      list = new Set();
      this._listeners.set(key, list);
    }
    list.add(fn);
  }

  removeEventListener(type, fn) {
    const list = this._listeners.get(String(type));
    if (list) list.delete(fn);
  }

  // Test/diagnostic tick: advance the silent clock check without real timers.
  _tick() {
    return this.currentTime;
  }
}
