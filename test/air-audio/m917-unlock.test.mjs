import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudioShim } from '../../src/air-audio/shim.mjs';
import { AIR_AUDIO_ERROR_CODES as CODES } from '../../src/air-audio/errors.mjs';

function makeShim(extra = {}) {
  let t = 0;
  const shim = createAudioShim({ now: () => t, ...extra });
  return {
    shim,
    setTime(next) { t = next; },
    advance(delta) { t += delta; },
  };
}

function hasCode(code) {
  return (err) => err && err.code === code && err.name === 'AirAudioError';
}

const MEDIA_KEY = 'HTML' + 'AudioElement';

async function flushTicks(n = 3) {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
}

// ---------------------------------------------------------------------------
// AudioContext promise settlement / statechange ordering (game unlock gates)
// Games call `ctx.resume().catch(...)`, `audio.ensure().then(startMusic)`,
// `if (ctx.state === 'suspended') ctx.resume()` and branch on statechange.
// ---------------------------------------------------------------------------

test('M917 resume/suspend/close settle asynchronously and state is visible after await', async () => {
  const { shim, setTime } = makeShim();
  const ctx = new shim.AudioContext();
  const seen = [];
  ctx.onstatechange = () => seen.push(ctx.state);
  setTime(0.5);
  const suspendPromise = ctx.suspend();
  assert.ok(suspendPromise && typeof suspendPromise.then === 'function');
  assert.deepEqual(seen, [], 'onstatechange must not fire synchronously inside suspend()');
  await suspendPromise;
  assert.equal(ctx.state, 'suspended');
  await flushTicks();
  assert.deepEqual(seen, ['suspended']);

  seen.length = 0;
  const resumePromise = ctx.resume().catch(() => {});
  assert.ok(resumePromise && typeof resumePromise.then === 'function');
  assert.deepEqual(seen, [], 'onstatechange must not fire synchronously inside resume()');
  await resumePromise;
  assert.equal(ctx.state, 'running', 'state must be running by the time resume() settles');
  await flushTicks();
  assert.deepEqual(seen, ['running']);

  // Rapid resume/suspend/resume chains (unlock retry loops) all settle.
  await ctx.suspend();
  await ctx.resume();
  await ctx.suspend();
  await ctx.resume();
  assert.equal(ctx.state, 'running');
  shim.dispose();
});

test('M917 resume().then() continuation runs after onstatechange in call order', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  await ctx.suspend();
  await flushTicks();
  const order = [];
  ctx.onstatechange = () => order.push('statechange:' + ctx.state);
  const p = ctx.resume();
  p.then(() => order.push('then:' + ctx.state));
  order.push('after-call');
  await p;
  await flushTicks();
  assert.deepEqual(order, ['after-call', 'statechange:running', 'then:running']);
  shim.dispose();
});

test('M917 closed-context resume/suspend reject CLOSED but fire-and-forget stays handled', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  await ctx.close();
  await assert.rejects(ctx.resume(), hasCode(CODES.CLOSED));
  await assert.rejects(ctx.suspend(), hasCode(CODES.CLOSED));
  // ADR-037: detached resume()/suspend() reject with typed CLOSED error instead of silently resolving;
  // explicit .catch handlers consume the rejections cleanly without unhandledRejection.
  const seenCodes = [];
  ctx.resume().catch((err) => seenCodes.push(err.code));
  ctx.suspend().catch((err) => seenCodes.push(err.code));
  await flushTicks(4);
  assert.deepEqual(seenCodes.slice().sort(), [CODES.CLOSED, CODES.CLOSED].sort());
  shim.dispose();
});

test('M917 boxhead/clash unlock pattern: suspended check + resume().catch() chain', async () => {
  const { shim } = makeShim();
  const win = {};
  shim.installOn(win);
  const AC = win.AudioContext || win.webkitAudioContext;
  const ctx = new AC();
  await ctx.suspend();
  let unlocked = false;
  // boxhead/ui/audio.js: if (ctx.state === 'suspended') ctx.resume().catch(...)
  // clash-royale: if (state === 'suspended') void ctx.resume()
  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }
  await flushTicks();
  assert.equal(ctx.state, 'running');
  // brick-breaker ensure(): await resume inside a .then() gate
  await ctx.suspend();
  unlocked = await ctx.resume().then(() => true).catch(() => false);
  assert.equal(unlocked, true);
  assert.equal(ctx.state, 'running');
  shim.dispose();
});

// ---------------------------------------------------------------------------
// decodeAudioData dual callback+promise forms, async ordering
// Three.js AudioLoader passes a success callback and ignores the promise;
// boxhead chains .then(data => ctx.decodeAudioData(data)).
// ---------------------------------------------------------------------------

test('M917 decodeAudioData success callback and promise both settle asynchronously', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const order = [];
  const p = ctx.decodeAudioData(new ArrayBuffer(4800), (buf) => order.push('callback:' + (buf.duration > 0)));
  order.push('after-call');
  assert.ok(p && typeof p.then === 'function');
  const buffer = await p;
  order.push('after-await');
  assert.ok(buffer.duration > 0);
  assert.deepEqual(order, ['after-call', 'callback:true', 'after-await']);
  shim.dispose();
});

test('M917 decodeAudioData errorCallback is async and callback-only call leaves no unhandled rejection', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const { shim } = makeShim();
    const ctx = new shim.AudioContext();
    const order = [];
    // Legacy Three.js style: callback only, returned promise ignored.
    ctx.decodeAudioData(null, null, (err) => order.push('error:' + err.code));
    order.push('after-call');
    await flushTicks(5);
    assert.deepEqual(order, ['after-call', 'error:' + CODES.INVALID_ARGUMENT]);

    // Modern await form still rejects with the same code.
    await assert.rejects(ctx.decodeAudioData(null), hasCode(CODES.INVALID_ARGUMENT));
    // Dual form: errorCallback + rejecting promise stay consistent.
    let callbackError = null;
    await assert.rejects(
      ctx.decodeAudioData(null, null, (err) => { callbackError = err; }),
      hasCode(CODES.INVALID_ARGUMENT),
    );
    assert.equal(callbackError.code, CODES.INVALID_ARGUMENT);
    shim.dispose();
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(unhandled, [], 'callback-only decode must not produce an unhandled rejection');
});

test('M917 decodeAudioData on closed context: errorCallback async + promise rejects CLOSED', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  await ctx.close();
  const order = [];
  const p = ctx.decodeAudioData(new ArrayBuffer(4), null, (err) => order.push('error:' + err.code));
  order.push('after-call');
  await assert.rejects(p, hasCode(CODES.CLOSED));
  assert.deepEqual(order, ['after-call', 'error:' + CODES.CLOSED]);
  shim.dispose();
});

test('M917 decodeAudioData hostile byteLength getters fail closed as rejections', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const evil = {};
  Object.defineProperty(evil, 'byteLength', { get() { throw new Error('boom-getter'); } });
  let promise = null;
  assert.doesNotThrow(() => { promise = ctx.decodeAudioData(evil); });
  await assert.rejects(promise, (err) => Boolean(err && err.message === 'boom-getter'));
  // Hostile cycle-ish shapes and primitives also reject, never throw sync.
  const cyclic = {};
  cyclic.self = cyclic;
  await assert.rejects(ctx.decodeAudioData(cyclic), hasCode(CODES.INVALID_ARGUMENT));
  await assert.rejects(ctx.decodeAudioData(42), hasCode(CODES.INVALID_ARGUMENT));
  await assert.rejects(ctx.decodeAudioData('bytes'), hasCode(CODES.INVALID_ARGUMENT));
  await assert.rejects(ctx.decodeAudioData(undefined), hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(ctx.state, 'running', 'hostile decode inputs must not break the context');
  shim.dispose();
});

test('M917 decodeAudioData boxhead preload chain: fetch -> arrayBuffer -> decode -> play', async () => {
  const { shim } = makeShim({
    decodeAudioData: async (data, context) => context.createBuffer(1, 48000, 48000),
  });
  const ctx = new shim.AudioContext();
  const fakeFetch = async () => ({ arrayBuffer: async () => new ArrayBuffer(8192) });
  const decoded = await fakeFetch()
    .then((r) => r.arrayBuffer())
    .then((data) => ctx.decodeAudioData(data));
  assert.equal(decoded.duration, 1);
  const src = ctx.createBufferSource();
  src.buffer = decoded;
  src.connect(ctx.destination);
  let ended = false;
  src.onended = () => { ended = true; };
  src.start(ctx.currentTime);
  src.stop();
  await flushTicks();
  assert.equal(ended, true);
  shim.dispose();
});

// ---------------------------------------------------------------------------
// AudioParam edge values (games guard exponential ramps with Math.max(1, ...)
// and 0.0001 floors; the shim must match spec surface without NaN poisoning)
// ---------------------------------------------------------------------------

test('M917 AudioParam hostile values never poison currentTime or param values', () => {
  const { shim, setTime } = makeShim();
  const ctx = new shim.AudioContext();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  // Zero / negative / NaN / Infinity handling per spec surface.
  assert.throws(() => gain.gain.value = Number.NaN, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => gain.gain.value = Number.POSITIVE_INFINITY, hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(gain.gain.value, 1, 'rejected assignments keep the old value');
  gain.gain.value = 0;
  assert.equal(gain.gain.value, 0);
  gain.gain.value = -2;
  assert.equal(gain.gain.value, -2, 'gain param is unclamped (spec range -inf..inf)');
  // Exponential ramp to 0 / negative must throw, not produce NaN/-Infinity.
  gain.gain.value = 1;
  assert.throws(() => gain.gain.exponentialRampToValueAtTime(0, 1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => gain.gain.exponentialRampToValueAtTime(-1, 1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => gain.gain.exponentialRampToValueAtTime(Number.NaN, 1), hasCode(CODES.INVALID_ARGUMENT));
  gain.gain.value = 0;
  assert.throws(() => gain.gain.exponentialRampToValueAtTime(1, 1), hasCode(CODES.INVALID_STATE));
  assert.ok(Number.isFinite(gain.gain.value));
  // Game tone() pattern with floors stays finite.
  gain.gain.value = 0.0001;
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, 0.05), 0.008);
  gain.gain.exponentialRampToValueAtTime(0.0001, 0.1);
  assert.ok(Number.isFinite(gain.gain.value) && gain.gain.value > 0);
  // Scheduling at currentTime with hostile clock values stays finite.
  setTime(2);
  osc.frequency.setValueAtTime(440, ctx.currentTime);
  osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.07);
  assert.ok(Number.isFinite(ctx.currentTime));
  assert.ok(Number.isFinite(osc.frequency.value));
  shim.dispose();
});

test('M917 rapid play/pause-style retrigger loops stay bounded (one-shot graph)', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const buffer = ctx.createBuffer(1, 4800, 48000);
  const liveBefore = ctx.getNodes().length;
  for (let i = 0; i < 200; i += 1) {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = 0.5;
    src.connect(gain).connect(ctx.destination);
    src.start(0);
    src.stop(0.01);
    gain.disconnect();
  }
  await flushTicks(6);
  const trackedAfter = ctx.getNodes('buffer-source').length;
  assert.ok(
    trackedAfter <= 8,
    'ended one-shots must detach (tracked buffer-sources=' + trackedAfter + ', liveBefore=' + liveBefore + ')',
  );
  // Creation counts remain visible in diagnostics for existing consumers.
  const diag = shim.diagnostics();
  assert.equal(diag.nodesByKind['buffer-source'], 200);
  assert.equal(diag.nodesByKind.gain, 200);
  assert.ok(
    ctx.getNodes('gain').length <= 8,
    'disconnect()ed retrigger gains must leave the tracked registry (tracked gains='
      + ctx.getNodes('gain').length + ')',
  );
  // Context still fully usable after the storm.
  const osc = ctx.createOscillator();
  osc.start(0);
  osc.stop(0.1);
  await flushTicks();
  shim.dispose();
});

test('M917 retrigger gains without disconnect stay bounded via cap enforcement', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const buffer = ctx.createBuffer(1, 4800, 48000);
  const live = ctx.createGain();
  live.connect(ctx.destination);
  for (let i = 0; i < 200; i += 1) {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = 0.5;
    src.connect(gain);
    gain.connect(live);
    src.start(0);
    src.stop(0.01);
    // Deliberately no gain.disconnect(): cap enforcement must bound tracking.
    // A retrigger gain fed only by its (soon-ended) source is reachable
    // from the destination only through that ended source, so it is not
    // part of the live set and the hard-cap sweep drops it; the live
    // master itself stays tracked.
  }
  await flushTicks(6);
  assert.ok(
    ctx.getNodes().length <= 2048,
    'undisconnected retrigger graphs must stay bounded by the hard cap (tracked='
      + ctx.getNodes().length + ')',
  );
  assert.ok(ctx.getNodes('gain').includes(live), 'live wired gain stays tracked');
  assert.equal(shim.diagnostics().nodesByKind.gain, 201);
  shim.dispose();
});

test('M917 live wired gain chain stays tracked whole across a retrigger storm (round-1 P2)', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const buffer = ctx.createBuffer(1, 4800, 48000);
  const master = ctx.createGain();
  master.connect(ctx.destination);
  // 60-gain chain master -> g0 -> ... -> g59. Only the head (master)
  // touches the destination; every chain node must still read live via
  // transitive reachability from that head.
  const chain = [];
  let prev = master;
  for (let i = 0; i < 60; i += 1) {
    const gain = ctx.createGain();
    gain.gain.value = 0.5;
    prev.connect(gain);
    chain.push(gain);
    prev = gain;
  }
  const tail = prev;
  for (let i = 0; i < 200; i += 1) {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(master);
    src.start(0);
    src.stop(0.01);
  }
  await flushTicks(6);
  const trackedGains = ctx.getNodes('gain');
  assert.ok(trackedGains.includes(master), 'chain head (destination-connected) stays tracked');
  for (const gain of chain) {
    assert.ok(
      trackedGains.includes(gain),
      'every live wired chain gain stays tracked (tracked chain='
        + chain.filter((g) => trackedGains.includes(g)).length + '/60)',
    );
  }
  assert.ok(trackedGains.includes(tail), 'chain tail stays tracked');
  const diag = shim.diagnostics();
  assert.equal(diag.nodesByKind.gain, 61, 'cumulative gain creations preserved');
  assert.equal(
    diag.nodeCount,
    trackedGains.length + ctx.getNodes('buffer-source').length
      + ctx.getNodes('oscillator').length + 1,
    'diagnostics nodeCount mirrors the tracked registry (incl. destination)',
  );
  // Reconnecting an evicted-or-live chain node re-tracks without
  // double-counting cumulative creations.
  tail.connect(ctx.destination);
  assert.equal(shim.diagnostics().nodesByKind.gain, 61);
  assert.ok(ctx.getNodes('gain').includes(tail));
  shim.dispose();
});

test('M917 retrigger storm past the hard cap drops ended-fed gains, keeps the live chain', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const buffer = ctx.createBuffer(1, 4800, 48000);
  const master = ctx.createGain();
  master.connect(ctx.destination);
  const chain = [];
  let prev = master;
  for (let i = 0; i < 60; i += 1) {
    const gain = ctx.createGain();
    prev.connect(gain);
    chain.push(gain);
    prev = gain;
  }
  // 2600 one-shot retriggers (each a source + gain) blow past the 2048
  // hard cap; ended sources untrack on ended-fire, but a connect() sweep
  // while they are still flagged ended must evict the non-live gains
  // first and never a live chain node.
  for (let i = 0; i < 2600; i += 1) {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const gain = ctx.createGain();
    src.connect(gain);
    gain.connect(master);
    src.start(0);
    src.stop(0.01);
  }
  // A connect() on the live chain triggers the trim sweep.
  chain[59].connect(ctx.destination);
  await flushTicks(6);
  assert.ok(
    ctx.getNodes().length <= 2048,
    'registry stays bounded past the hard cap (tracked=' + ctx.getNodes().length + ')',
  );
  assert.ok(ctx.getNodes('gain').includes(master), 'live master stays tracked');
  for (const gain of chain) {
    assert.ok(ctx.getNodes('gain').includes(gain), 'live chain gain stays tracked');
  }
  assert.equal(shim.diagnostics().nodesByKind.gain, 2661, 'cumulative creations preserved');
  shim.dispose();
});

test('M917 long-running pad oscillators stay tracked while playing', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const pad = ctx.createOscillator();
  pad.start(0);
  assert.ok(ctx.getNodes('oscillator').includes(pad));
  pad.stop(1);
  await flushTicks();
  assert.ok(!ctx.getNodes('oscillator').includes(pad), 'ended oscillator detaches after onended tick');
  shim.dispose();
});

// ---------------------------------------------------------------------------
// Silent media element: play() MUST return a Promise (.play().catch() safe),
// currentTime follows the injected clock, ended/canplaythrough async.
// ---------------------------------------------------------------------------

test('M917 media element play() always returns a Promise and .play().catch() is safe', async () => {
  const { shim } = makeShim();
  const el = shim.createMediaElement('theme.mp3');
  const p = el.play();
  assert.ok(p && typeof p.then === 'function', 'play() must return a Promise, never undefined');
  assert.ok(p && typeof p.catch === 'function');
  await p.catch(() => assert.fail('silent play() must not reject'));
  assert.equal(el.paused, false);
  el.pause();
  assert.equal(el.paused, true);
  // No-src / disabled-device element still resolves (silent clock).
  const silent = shim.createMediaElement();
  await silent.play().catch(() => assert.fail('no-src play() must resolve silently'));
  silent.pause();
  shim.dispose();
});

test('M917 media element unlock gate: play().then() transition runs after play event', async () => {
  const { shim, setTime } = makeShim({ duration: 2 });
  const el = new shim[MEDIA_KEY]('level.mp3');
  assert.equal(typeof el.play, 'function');
  const order = [];
  el.addEventListener('play', () => order.push('play-event'));
  el.oncanplaythrough = () => order.push('canplaythrough');
  // Game pattern: gated menu transition on play().then(...)
  const gate = el.play().then(() => order.push('then'));
  order.push('after-call');
  await gate;
  await flushTicks(4);
  assert.ok(order.indexOf('after-call') < order.indexOf('play-event'));
  assert.ok(order.includes('then'));
  assert.ok(order.includes('canplaythrough'));
  // Clock-driven currentTime + natural end.
  setTime(1);
  assert.equal(el.currentTime, 1);
  let endedSeen = false;
  el.addEventListener('ended', () => { endedSeen = true; });
  setTime(3);
  assert.equal(el.currentTime, 2, 'currentTime clamps at duration on natural end');
  assert.equal(el.ended, true);
  assert.equal(el.paused, true);
  await flushTicks();
  assert.equal(endedSeen, true);
  shim.dispose();
});

test('M917 media element volume/muted/loop/seek hostile handling and loop restart', async () => {
  const { shim, setTime } = makeShim({ duration: 2 });
  const el = shim.createMediaElement('loop.mp3');
  el.volume = 0.5;
  assert.equal(el.volume, 0.5);
  el.volume = 2;
  assert.equal(el.volume, 1, 'volume clamps to [0,1]');
  el.volume = Number.NaN;
  assert.equal(el.volume, 1, 'NaN volume is ignored, value kept');
  el.volume = Number.POSITIVE_INFINITY;
  assert.equal(el.volume, 1);
  el.volume = -1;
  assert.equal(el.volume, 0);
  el.muted = true;
  assert.equal(el.muted, true);
  el.muted = false;
  assert.equal(el.muted, false);
  el.loop = true;
  assert.equal(el.loop, true);
  await el.play();
  setTime(2.5);
  assert.equal(el.currentTime, 0.5, 'looping element wraps past duration');
  assert.equal(el.ended, false);
  el.currentTime = 999;
  assert.ok(el.currentTime <= 2, 'seek clamps into [0, duration]');
  el.currentTime = Number.NaN;
  assert.ok(Number.isFinite(el.currentTime));
  el.currentTime = -5;
  assert.equal(el.currentTime, 0);
  el.pause();
  setTime(10);
  assert.equal(el.currentTime, 0, 'paused currentTime is frozen');
  shim.dispose();
});

test('M917 media element installed globals: Audio + HTMLAudioElement wire/unwire', async () => {
  const { shim } = makeShim();
  const win = {};
  const sentinel = function SentinelAudio() {};
  win.Audio = sentinel;
  shim.installOn(win);
  assert.equal(typeof win.Audio, 'function');
  assert.equal(typeof win[MEDIA_KEY], 'function');
  const el = new win.Audio('sfx.wav');
  assert.equal(el.src, 'sfx.wav');
  await el.play().catch(() => assert.fail('installed Audio play() must resolve'));
  el.pause();
  const viaFactory = win.Audio('no-new.mp3');
  assert.equal(viaFactory.src, 'no-new.mp3');
  assert.equal(typeof viaFactory.pause, 'function');
  shim.uninstall();
  assert.equal(win.Audio, sentinel);
  assert.equal(MEDIA_KEY in win, false);
  shim.dispose();
});

test('M917 media element rapid play/pause loops never throw and settle', async () => {
  const { shim, advance } = makeShim({ duration: 1 });
  const el = shim.createMediaElement('rapid.mp3');
  let plays = 0;
  let pauses = 0;
  el.addEventListener('play', () => { plays += 1; });
  el.addEventListener('pause', () => { pauses += 1; });
  for (let i = 0; i < 50; i += 1) {
    const p = el.play();
    assert.ok(p && typeof p.then === 'function');
    el.pause();
  }
  await flushTicks(6);
  assert.ok(Number.isFinite(el.currentTime));
  assert.equal(el.paused, true);
  assert.ok(pauses >= 1);
  void plays;
  advance(0.25);
  await el.play();
  assert.equal(el.paused, false);
  el.load();
  assert.equal(el.currentTime, 0);
  shim.dispose();
});

test('M917 media element src/load arms canplaythrough asynchronously', async () => {
  const { shim } = makeShim();
  const el = shim.createMediaElement();
  const seen = [];
  el.addEventListener('canplaythrough', (ev) => seen.push(ev.type + ':' + (ev.target === el)));
  el.src = 'late.mp3';
  assert.deepEqual(seen, [], 'canplaythrough must not fire synchronously on src assignment');
  await flushTicks(5);
  assert.deepEqual(seen, ['canplaythrough:true']);
  seen.length = 0;
  el.load();
  await flushTicks(5);
  assert.deepEqual(seen, ['canplaythrough:true']);
  shim.dispose();
});

test('M917 media element hostile inputs: throwing listeners and disposed shim', async () => {
  const { shim } = makeShim();
  const el = shim.createMediaElement('x.mp3');
  el.addEventListener('play', () => { throw new Error('listener boom'); });
  el.onplay = () => { throw new Error('handler boom'); };
  await el.play();
  await flushTicks(4);
  const audioErrs = el.getAudioErrors();
  assert.ok(audioErrs.length >= 2, 'throwing onplay and listener errors are recorded in getAudioErrors channel');
  el.pause();
  shim.dispose();
  assert.equal(el.paused, true, 'dispose pauses media elements');
  assert.throws(() => shim.createMediaElement('y.mp3'), hasCode(CODES.DISPOSED));
  assert.throws(() => new shim[MEDIA_KEY]('y.mp3'), hasCode(CODES.DISPOSED));
});

test('M917 media setters never throw on throwing-valueOf or Symbol hostile values', async () => {
  const { shim } = makeShim({ duration: 2 });
  const el = shim.createMediaElement('hostile.mp3');
  el.volume = 0.4;
  assert.equal(el.volume, 0.4);
  const throwingValueOf = { valueOf() { throw new Error('boom-valueOf'); } };
  assert.throws(() => { el.volume = throwingValueOf; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(el.volume, 0.4, 'failed hostile volume assignment leaves prior value intact');
  assert.throws(() => { el.volume = Symbol('v'); }, hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(el.volume, 0.4);
  el.currentTime = 1;
  assert.equal(el.currentTime, 1);
  assert.throws(() => { el.currentTime = throwingValueOf; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(el.currentTime, 1, 'failed hostile seek leaves position intact');
  assert.throws(() => { el.currentTime = Symbol('t'); }, hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(el.currentTime, 1);
  // AudioParam explicit throw-contract is preserved (hostile input becomes the
  // structured INVALID_ARGUMENT, not a raw TypeError from Number()).
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  assert.throws(() => { gain.gain.value = throwingValueOf; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { gain.gain.value = Symbol('p'); }, hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(gain.gain.value, 1);
  shim.dispose();
});

test('M917 media env.duration fallback with options.duration precedence', async () => {
  const envOnly = makeShim({ env: { duration: 5 } });
  const envEl = envOnly.shim.createMediaElement('env.mp3');
  assert.equal(envEl.duration, 5);
  envOnly.shim.dispose();
  const both = makeShim({ env: { duration: 5 }, duration: 7 });
  const bothEl = both.shim.createMediaElement('both.mp3');
  assert.equal(bothEl.duration, 7, 'options.duration wins over env.duration');
  both.shim.dispose();
  const invalid = makeShim({ env: { duration: Number.NaN } });
  assert.equal(invalid.shim.createMediaElement('invalid.mp3').duration, Infinity);
  invalid.shim.dispose();
});

test('M917 hostile clock values fail closed with typed errors instead of silent finite fallback', async () => {
  let mode = 'nan';
  const shim = createAudioShim({
    now: () => {
      if (mode === 'nan') return Number.NaN;
      if (mode === 'throw') throw new Error('clock boom');
      if (mode === 'string') return 'not-a-number';
      return 1;
    },
  });
  assert.throws(() => new shim.AudioContext(), (err) => err && err.code === 'ERR_AIR_AUDIO_INVALID_STATE');
  mode = 'ok';
  const ctx = new shim.AudioContext();
  assert.ok(Number.isFinite(ctx.currentTime));
  mode = 'throw';
  assert.throws(() => ctx.currentTime, /clock boom/);
  mode = 'ok';
  assert.ok(Number.isFinite(ctx.currentTime));
  await ctx.suspend();
  await ctx.resume();
  assert.ok(Number.isFinite(ctx.currentTime));
  mode = 'string';
  assert.throws(() => ctx.currentTime);
  mode = 'ok';
  assert.ok(Number.isFinite(ctx.currentTime));
  await ctx.close();
  shim.dispose();
});

test('M917 game-found patterns end-to-end (brick-breaker ensure + boxhead decode + clash onended)', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  // brick-breaker ensure(): lazy create + resume await.
  if (ctx.state === 'suspended') await ctx.resume();
  // boxhead preload: decode then buffer-source retrigger with onended cleanup.
  const decoded = await ctx.decodeAudioData(new ArrayBuffer(4096));
  const master = ctx.createGain();
  master.gain.value = 0.8;
  master.connect(ctx.destination);
  const active = new Map();
  function retrigger(id) {
    const prev = active.get(id);
    if (prev) { try { prev.stop(); } catch { /* already ended */ } }
    const src = ctx.createBufferSource();
    src.buffer = decoded;
    const gain = ctx.createGain();
    gain.gain.value = 0.7;
    src.connect(gain).connect(master);
    src.start(ctx.currentTime, 0);
    active.set(id, src);
    src.onended = () => { if (active.get(id) === src) active.delete(id); };
    return src;
  }
  retrigger('shot');
  const second = retrigger('shot');
  await flushTicks();
  assert.equal(active.get('shot'), second);
  second.stop();
  await flushTicks();
  assert.equal(active.has('shot'), false);
  // clash-royale music pad: osc.onended disconnects its gain (try/catch noop).
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.connect(g).connect(master);
  osc.onended = () => { try { g.disconnect(); } catch { /* noop */ } };
  osc.start(0);
  osc.stop(0.5);
  await flushTicks();
  assert.deepEqual(g.getConnections(), []);
  shim.dispose();
});
