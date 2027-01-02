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

// ---------------------------------------------------------------------------
// Construction, defaults, clock, state machine
// ---------------------------------------------------------------------------

test('createAudioShim exposes AudioContext, webkitAudioContext, installOn, dispose, diagnostics', () => {
  const { shim } = makeShim();
  assert.equal(typeof shim.AudioContext, 'function');
  assert.equal(shim.webkitAudioContext, shim.AudioContext);
  assert.equal(typeof shim.installOn, 'function');
  assert.equal(typeof shim.dispose, 'function');
  assert.equal(typeof shim.diagnostics, 'function');
  assert.equal(shim.disposed, false);
  shim.dispose();
});

test('context defaults: running state, 48000 sample rate, destination node', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  assert.equal(ctx.state, 'running');
  assert.equal(ctx.sampleRate, 48000);
  assert.equal(ctx.currentTime, 0);
  assert.equal(ctx.destination.kind, 'destination');
  assert.equal(ctx.destination.context, ctx);
  shim.dispose();
});

test('custom sampleRate option is honored by context and buffers', () => {
  const { shim } = makeShim({ sampleRate: 44100 });
  const ctx = new shim.AudioContext();
  assert.equal(ctx.sampleRate, 44100);
  const buf = ctx.createBuffer(1, 44100, 44100);
  assert.equal(buf.duration, 1);
  assert.equal(buf.sampleRate, 44100);
  shim.dispose();
});

test('currentTime follows injected seconds clock and freezes while suspended', async () => {
  const { shim, setTime } = makeShim();
  const ctx = new shim.AudioContext();
  setTime(1.25);
  assert.equal(ctx.currentTime, 1.25);
  await ctx.suspend();
  assert.equal(ctx.state, 'suspended');
  setTime(9);
  assert.equal(ctx.currentTime, 1.25);
  await ctx.resume();
  assert.equal(ctx.state, 'running');
  setTime(10);
  assert.equal(ctx.currentTime, 2.25);
  shim.dispose();
});

test('resume and suspend on a closed context reject with the closed code', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  await ctx.close();
  assert.equal(ctx.state, 'closed');
  await assert.rejects(ctx.resume(), hasCode(CODES.CLOSED));
  await assert.rejects(ctx.suspend(), hasCode(CODES.CLOSED));
  shim.dispose();
});

test('env performance.now (milliseconds) drives the clock when no now is injected', () => {
  let ms = 0;
  const shim = createAudioShim({ env: { performance: { now: () => ms } } });
  const ctx = new shim.AudioContext();
  ms = 2500;
  assert.equal(ctx.currentTime, 2.5);
  shim.dispose();
});

test('invalid shim options fail closed with structured codes', () => {
  assert.throws(() => createAudioShim(null), hasCode(CODES.INVALID_OPTIONS));
  assert.throws(() => createAudioShim('nope'), hasCode(CODES.INVALID_OPTIONS));
  assert.throws(() => createAudioShim({ env: 42 }), hasCode(CODES.INVALID_ENV));
});

test('structured errors carry name, code and details', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  try {
    ctx.createBuffer(0, 10, 48000);
    assert.fail('expected throw');
  } catch (err) {
    assert.equal(err.name, 'AirAudioError');
    assert.equal(err.code, CODES.INVALID_ARGUMENT);
    assert.equal(typeof err.details, 'object');
    assert.ok(err instanceof RangeError);
  }
  shim.dispose();
});

// ---------------------------------------------------------------------------
// AudioParam automation
// ---------------------------------------------------------------------------

test('AudioParam value get/set, defaults and recorded set-value events', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  assert.equal(gain.gain.value, 1);
  assert.equal(gain.gain.defaultValue, 1);
  gain.gain.value = 0.75;
  assert.equal(gain.gain.value, 0.75);
  const events = gain.gain.getEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'set-value');
  assert.equal(events[0].value, 0.75);
  assert.equal(events[0].param, 'gain');
  assert.throws(() => { gain.gain.value = Number.NaN; }, hasCode(CODES.INVALID_ARGUMENT));
  shim.dispose();
});

test('setValueAtTime, linearRamp, exponentialRamp and setTargetAtTime are recorded in order', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const osc = ctx.createOscillator();
  osc.frequency.setValueAtTime(440, 0);
  osc.frequency.exponentialRampToValueAtTime(620, 0.07);
  osc.frequency.linearRampToValueAtTime(330, 0.2);
  osc.frequency.setTargetAtTime(220, 0.3, 0.05);
  const types = osc.frequency.getEvents().map((e) => e.type);
  assert.deepEqual(types, ['setValueAtTime', 'exponentialRampToValueAtTime', 'linearRampToValueAtTime', 'setTargetAtTime']);
  const ramp = osc.frequency.getEvents()[1];
  assert.equal(ramp.value, 620);
  assert.equal(ramp.time, 0.07);
  const diag = shim.diagnostics();
  assert.ok(diag.automationCount >= 4);
  assert.ok(diag.automation.some((e) => e.nodeKind === 'oscillator' && e.param === 'frequency'));
  shim.dispose();
});

test('exponentialRamp rejects zero target and non-positive start value', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  gain.gain.value = 0;
  assert.throws(() => gain.gain.exponentialRampToValueAtTime(1, 1), hasCode(CODES.INVALID_STATE));
  gain.gain.value = 1;
  assert.throws(() => gain.gain.exponentialRampToValueAtTime(0, 1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => gain.gain.setTargetAtTime(1, 0, -1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => gain.gain.setValueAtTime(1, Number.POSITIVE_INFINITY), hasCode(CODES.INVALID_ARGUMENT));
  shim.dispose();
});

test('cancelScheduledValues drops events at or after the cancel time', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.1, 0);
  gain.gain.setValueAtTime(0.9, 10);
  gain.gain.cancelScheduledValues(5);
  const events = gain.gain.getEvents();
  assert.ok(events.some((e) => e.type === 'setValueAtTime' && e.value === 0.1));
  assert.ok(!events.some((e) => e.type === 'setValueAtTime' && e.value === 0.9));
  assert.ok(events.some((e) => e.type === 'cancelScheduledValues'));
  shim.dispose();
});

test('StereoPanner pan clamps to [-1, 1]', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const panner = ctx.createStereoPanner();
  assert.equal(panner.pan.value, 0);
  panner.pan.value = 2;
  assert.equal(panner.pan.value, 1);
  panner.pan.value = -3;
  assert.equal(panner.pan.value, -1);
  assert.equal(panner.pan.minValue, -1);
  assert.equal(panner.pan.maxValue, 1);
  shim.dispose();
});

// ---------------------------------------------------------------------------
// Graph wiring
// ---------------------------------------------------------------------------

test('connect returns the destination so chains work; disconnect variants behave', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  const master = ctx.createGain();
  assert.equal(osc.connect(gain), gain);
  assert.equal(gain.connect(master).connect(ctx.destination), ctx.destination);
  assert.deepEqual(osc.getConnections(), [gain]);
  assert.deepEqual(ctx.destination.getInputs(), [master]);
  assert.throws(() => osc.disconnect(master), hasCode(CODES.NOT_CONNECTED));
  osc.disconnect(gain);
  assert.deepEqual(osc.getConnections(), []);
  gain.disconnect();
  master.disconnect();
  assert.deepEqual(ctx.destination.getInputs(), []);
  const diag = shim.diagnostics();
  assert.equal(diag.nodesByKind.gain, 2);
  assert.equal(diag.nodesByKind.oscillator, 1);
  assert.equal(diag.nodesByKind.destination, 1);
  shim.dispose();
});

test('connect and disconnect reject non-node destinations', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  assert.throws(() => gain.connect({}), hasCode(CODES.INVALID_NODE));
  assert.throws(() => gain.connect(null), hasCode(CODES.INVALID_NODE));
  assert.throws(() => gain.disconnect(42), hasCode(CODES.INVALID_NODE));
  shim.dispose();
});

test('close clears graph edges and factories fail closed afterwards', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  gain.connect(ctx.destination);
  await ctx.close();
  assert.deepEqual(gain.getConnections(), []);
  assert.throws(() => ctx.createGain(), hasCode(CODES.CLOSED));
  assert.throws(() => ctx.createOscillator(), hasCode(CODES.CLOSED));
  assert.throws(() => ctx.createBuffer(1, 1, 48000), hasCode(CODES.CLOSED));
  await assert.rejects(ctx.decodeAudioData(new ArrayBuffer(8)), hasCode(CODES.CLOSED));
  shim.dispose();
});

// ---------------------------------------------------------------------------
// Oscillator / buffer-source lifecycle
// ---------------------------------------------------------------------------

test('oscillator lifecycle: single start, stop requires start, onended fires once', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const osc = ctx.createOscillator();
  assert.throws(() => osc.stop(), hasCode(CODES.INVALID_LIFECYCLE));
  osc.start(0);
  assert.throws(() => osc.start(0), hasCode(CODES.INVALID_LIFECYCLE));
  let ended = 0;
  osc.onended = () => { ended += 1; };
  osc.stop(0.5);
  assert.throws(() => osc.stop(0.6), hasCode(CODES.INVALID_LIFECYCLE));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(ended, 1);
  shim.dispose();
});

test('oscillator type validation and frequency/detune params', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const osc = ctx.createOscillator();
  assert.equal(osc.type, 'sine');
  assert.equal(osc.frequency.value, 440);
  assert.equal(osc.frequency.minValue, 0);
  osc.type = 'triangle';
  assert.equal(osc.type, 'triangle');
  assert.throws(() => { osc.type = 'bogus'; }, hasCode(CODES.INVALID_ARGUMENT));
  osc.detune.value = 4;
  assert.equal(osc.detune.value, 4);
  shim.dispose();
});

test('buffer source requires a buffer, is one-shot, fires onended, exposes playbackRate', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const src = ctx.createBufferSource();
  assert.throws(() => src.start(), hasCode(CODES.INVALID_STATE));
  const buffer = ctx.createBuffer(1, 4800, 48000);
  src.buffer = buffer;
  src.playbackRate.value = 1.1;
  assert.equal(src.playbackRate.value, 1.1);
  let ended = 0;
  src.onended = () => { ended += 1; };
  src.start(0, 0.1);
  assert.throws(() => src.start(0), hasCode(CODES.INVALID_LIFECYCLE));
  src.stop(0.2);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(ended, 1);
  shim.dispose();
});

// ---------------------------------------------------------------------------
// AudioBuffer
// ---------------------------------------------------------------------------

test('createBuffer validates channels, length and sample rate', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  assert.throws(() => ctx.createBuffer(0, 10, 48000), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => ctx.createBuffer(1, -1, 48000), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => ctx.createBuffer(1, 10, 0), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => ctx.createBuffer(1.5, 10, 48000), hasCode(CODES.INVALID_ARGUMENT));
  shim.dispose();
});

test('AudioBuffer exposes duration/length/channels/sampleRate and writable channel data', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const buffer = ctx.createBuffer(2, 4800, 48000);
  assert.equal(buffer.numberOfChannels, 2);
  assert.equal(buffer.length, 4800);
  assert.equal(buffer.sampleRate, 48000);
  assert.equal(buffer.duration, 0.1);
  const data = buffer.getChannelData(1);
  assert.ok(data instanceof Float32Array);
  data[0] = 0.5;
  assert.equal(buffer.getChannelData(1)[0], 0.5);
  assert.throws(() => buffer.getChannelData(2), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => buffer.getChannelData(-1), hasCode(CODES.INVALID_ARGUMENT));
  shim.dispose();
});

// ---------------------------------------------------------------------------
// decodeAudioData
// ---------------------------------------------------------------------------

test('decodeAudioData without a decoder returns a silent-estimate buffer and records it', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const buffer = await ctx.decodeAudioData(new ArrayBuffer(4800));
  assert.equal(buffer.numberOfChannels, 2);
  assert.ok(buffer.duration > 0);
  assert.equal(buffer.sampleRate, 48000);
  const decodes = ctx.getDecodes();
  assert.equal(decodes.length, 1);
  assert.equal(decodes[0].via, 'silent-estimate');
  assert.equal(decodes[0].byteLength, 4800);
  shim.dispose();
});

test('decodeAudioData uses the injected decoder and invokes the success callback', async () => {
  let seenBytes = null;
  const { shim } = makeShim({
    decodeAudioData: async (data, context) => {
      seenBytes = data.byteLength;
      assert.ok(context);
      return context.createBuffer(1, 2400, 48000);
    },
  });
  const ctx = new shim.AudioContext();
  let callbackBuffer = null;
  const buffer = await ctx.decodeAudioData(new ArrayBuffer(1234), (b) => { callbackBuffer = b; });
  assert.equal(seenBytes, 1234);
  assert.equal(callbackBuffer, buffer);
  assert.equal(buffer.duration, 0.05);
  assert.equal(ctx.getDecodes()[0].via, 'injected');
  assert.equal(shim.diagnostics().hasDecoder, true);
  shim.dispose();
});

test('decodeAudioData wraps plain decoder results and reports injected failures', async () => {
  const { shim } = makeShim({
    decodeAudioData: async () => ({ duration: 2, sampleRate: 22050, numberOfChannels: 1 }),
  });
  const ctx = new shim.AudioContext();
  const buffer = await ctx.decodeAudioData(new ArrayBuffer(16));
  assert.equal(buffer.duration, 2);
  assert.equal(buffer.length, 44100);
  shim.dispose();

  const failing = makeShim({
    decodeAudioData: async () => { throw new Error('bad mp3'); },
  });
  const ctx2 = new failing.shim.AudioContext();
  let callbackError = null;
  await assert.rejects(
    ctx2.decodeAudioData(new ArrayBuffer(16), null, (err) => { callbackError = err; }),
    hasCode(CODES.DECODE_FAILED),
  );
  assert.equal(callbackError.code, CODES.DECODE_FAILED);
  failing.shim.dispose();
});

test('decodeAudioData rejects non-buffer arguments', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  await assert.rejects(ctx.decodeAudioData(null), hasCode(CODES.INVALID_ARGUMENT));
  await assert.rejects(ctx.decodeAudioData({}), hasCode(CODES.INVALID_ARGUMENT));
  shim.dispose();
});

// ---------------------------------------------------------------------------
// Node-specific surface (brick-breaker imports)
// ---------------------------------------------------------------------------

test('biquad filter validates type, exposes freq/Q/detune/gain and frequency response', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const filter = ctx.createBiquadFilter();
  assert.equal(filter.type, 'lowpass');
  assert.equal(filter.frequency.value, 350);
  filter.type = 'bandpass';
  filter.Q.value = 0.9;
  filter.frequency.setValueAtTime(1900, 0);
  filter.frequency.exponentialRampToValueAtTime(900, 0.1);
  assert.throws(() => { filter.type = 'nope'; }, hasCode(CODES.INVALID_ARGUMENT));
  const mag = new Float32Array(4);
  const phase = new Float32Array(4);
  filter.getFrequencyResponse(new Float32Array(4), mag, phase);
  assert.deepEqual(Array.from(mag), [1, 1, 1, 1]);
  assert.deepEqual(Array.from(phase), [0, 0, 0, 0]);
  shim.dispose();
});

test('dynamics compressor exposes threshold/knee/ratio/attack/release params', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const comp = ctx.createDynamicsCompressor();
  assert.equal(comp.threshold.value, -24);
  assert.equal(comp.ratio.value, 12);
  comp.threshold.value = -16;
  comp.knee.value = 22;
  comp.ratio.value = 7;
  comp.attack.value = 0.004;
  comp.release.value = 0.22;
  assert.equal(comp.threshold.value, -16);
  assert.equal(comp.attack.value, 0.004);
  assert.equal(comp.reduction, 0);
  shim.dispose();
});

test('delay, analyser and channel merger/splitter factories produce usable nodes', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const delay = ctx.createDelay(1);
  assert.equal(delay.kind, 'delay');
  assert.equal(delay.delayTime.maxValue, 1);
  const analyser = ctx.createAnalyser();
  assert.equal(analyser.kind, 'analyser');
  assert.equal(analyser.frequencyBinCount, 1024);
  const freq = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(freq);
  const merger = ctx.createChannelMerger(2);
  const splitter = ctx.createChannelSplitter(2);
  merger.connect(ctx.destination);
  splitter.connect(ctx.destination);
  assert.throws(() => splitter.disconnect(merger), hasCode(CODES.NOT_CONNECTED));
  shim.dispose();
});

// ---------------------------------------------------------------------------
// Game call-sequence simulations
// ---------------------------------------------------------------------------

test('boxhead sequence: fetch bytes -> decode -> bufferSource->gain->buses->destination, retrigger stop', async () => {
  const { shim } = makeShim({
    decodeAudioData: async (data, context) => context.createBuffer(1, 48000, 48000),
  });
  const win = {};
  shim.installOn(win);
  const AC = win.AudioContext || win.webkitAudioContext;
  assert.equal(AC, shim.AudioContext);
  const ctx = new AC();
  assert.equal(ctx.state, 'running');

  const master = ctx.createGain();
  const sfxBus = ctx.createGain();
  const musicBus = ctx.createGain();
  sfxBus.connect(master);
  musicBus.connect(master);
  master.connect(ctx.destination);
  master.gain.value = 0.8;
  sfxBus.gain.value = 0.8;
  musicBus.gain.value = 0.6;

  // preload pipeline: fetch(...).then(r => r.arrayBuffer()).then(decode)
  const fakeFetchBytes = async () => new ArrayBuffer(8192);
  const decoded = await fakeFetchBytes().then((data) => ctx.decodeAudioData(data));
  assert.equal(decoded.duration, 1);

  // play(): one-shot source per voice, same-name stop before replay.
  const active = new Map();
  function play(buffer, volume, offset) {
    const prev = active.get('pistol');
    if (prev) {
      try { prev.stop(); } catch { /* already ended */ }
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = volume;
    src.connect(gain);
    gain.connect(sfxBus);
    src.start(ctx.currentTime, offset || 0);
    active.set('pistol', src);
    src.onended = () => { if (active.get('pistol') === src) active.delete('pistol'); };
    return src;
  }
  const first = play(decoded, 0.7);
  const second = play(decoded, 0.7);
  assert.notEqual(first, second);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(active.get('pistol'), second);
  second.stop();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(active.has('pistol'), false);

  // pause path: stop() on an already-ended source is caught by game code.
  assert.throws(() => second.stop(), hasCode(CODES.INVALID_LIFECYCLE));

  const diag = shim.diagnostics();
  assert.equal(diag.nodesByKind['buffer-source'], 2);
  assert.ok(diag.edgeCount >= 5);
  assert.equal(diag.bufferCount >= 1, true);
  shim.dispose();
});

test('brick-breaker sequence: compressor chain, tone/noise automation, pad build and mute setTarget', async () => {
  const { shim, setTime } = makeShim();
  const ctx = new shim.AudioContext();

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -16;
  compressor.knee.value = 22;
  compressor.ratio.value = 7;
  compressor.attack.value = 0.004;
  compressor.release.value = 0.22;
  compressor.connect(ctx.destination);

  const master = ctx.createGain();
  master.gain.value = 0.75;
  master.connect(compressor);
  const sfxBus = ctx.createGain();
  sfxBus.gain.value = 0.9;
  sfxBus.connect(master);
  const musicBus = ctx.createGain();
  musicBus.gain.value = 0.34;
  musicBus.connect(master);

  // mute toggle exactly as AudioEngine.setMuted does.
  const now0 = ctx.currentTime;
  master.gain.cancelScheduledValues(now0);
  master.gain.setTargetAtTime(0, now0, 0.04);
  master.gain.setTargetAtTime(0.75, now0, 0.04);
  assert.ok(master.gain.getEvents().some((e) => e.type === 'setTargetAtTime' && e.value === 0));

  // noise buffer exactly as makeNoise does.
  const noiseLength = Math.floor(ctx.sampleRate * 1.5);
  const noise = ctx.createBuffer(1, noiseLength, ctx.sampleRate);
  const noiseData = noise.getChannelData(0);
  for (let i = 0; i < noiseLength; i += 1) noiseData[i] = (i % 7) / 7 - 0.5;
  assert.equal(noise.duration, 1.5);

  // tone() exactly as AudioEngine.tone does.
  function tone(startFreq, endFreq, duration, type, gainValue, when) {
    const start = when === undefined ? ctx.currentTime : when;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(1, startFreq), start);
    osc.frequency.exponentialRampToValueAtTime(Math.max(1, endFreq), start + duration);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, gainValue), start + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    osc.connect(gain).connect(sfxBus);
    osc.start(start);
    osc.stop(start + duration + 0.04);
    return osc;
  }
  tone(880, 1320, 0.1, 'sine', 0.05, 0);
  tone(440, 620, 0.07, 'triangle', 0.045);

  // noiseBurst() exactly as AudioEngine.noiseBurst does (through a biquad).
  const burstSrc = ctx.createBufferSource();
  burstSrc.buffer = noise;
  burstSrc.playbackRate.value = 1.05;
  const burstFilter = ctx.createBiquadFilter();
  burstFilter.type = 'highpass';
  burstFilter.Q.value = 1.4;
  burstFilter.frequency.setValueAtTime(5200, 0);
  burstFilter.frequency.exponentialRampToValueAtTime(3400, 0.045);
  const burstGain = ctx.createGain();
  burstGain.gain.setValueAtTime(0.0001, 0);
  burstGain.gain.exponentialRampToValueAtTime(0.0045, 0.006);
  burstGain.gain.exponentialRampToValueAtTime(0.0001, 0.045);
  burstSrc.connect(burstFilter).connect(burstGain).connect(sfxBus);
  burstSrc.start(0);
  burstSrc.stop(0.085);

  // buildPad(): long-running oscillators through a lowpass into music bus.
  const padFilter = ctx.createBiquadFilter();
  padFilter.type = 'lowpass';
  padFilter.frequency.value = 240 + 55 * 3;
  padFilter.Q.value = 0.7;
  const padGain = ctx.createGain();
  padGain.gain.value = 0.0001;
  padGain.connect(padFilter).connect(musicBus);
  const padA = ctx.createOscillator();
  padA.type = 'sine';
  padA.frequency.value = 55;
  padA.connect(padGain);
  const padB = ctx.createOscillator();
  padB.type = 'triangle';
  padB.frequency.value = 55 * 1.5;
  padB.detune.value = 4;
  padB.connect(padGain);
  padA.start(ctx.currentTime);
  padB.start(ctx.currentTime);
  padGain.gain.setTargetAtTime(0.024, ctx.currentTime, 0.6);
  // setWorld / setDanger retunes via setTargetAtTime.
  padFilter.frequency.setTargetAtTime(240 + 65.41 * 3, ctx.currentTime, 0.5);
  padA.frequency.setTargetAtTime(65.41, ctx.currentTime, 0.5);

  setTime(2);
  padA.stop();
  padB.stop();

  const diag = shim.diagnostics();
  assert.equal(diag.nodesByKind['dynamics-compressor'], 1);
  assert.ok(diag.nodesByKind.oscillator >= 4);
  assert.ok(diag.automation.some((e) => e.type === 'exponentialRampToValueAtTime' && e.param === 'frequency'));
  assert.ok(diag.automation.some((e) => e.type === 'setTargetAtTime' && e.param === 'gain'));
  shim.dispose();
});

// ---------------------------------------------------------------------------
// installOn / dispose / diagnostics / sink
// ---------------------------------------------------------------------------

test('installOn wires both constructors and uninstall restores previous values', () => {
  const { shim } = makeShim();
  const sentinel = function PreviousContext() {};
  const win = { AudioContext: sentinel };
  const handle = shim.installOn(win);
  assert.equal(win.AudioContext, shim.AudioContext);
  assert.equal(win.webkitAudioContext, shim.AudioContext);
  assert.equal(handle.window, win);
  handle.uninstall();
  assert.equal(win.AudioContext, sentinel);
  assert.equal('webkitAudioContext' in win, false);

  const bare = {};
  shim.installOn(bare);
  assert.equal(bare.AudioContext, shim.AudioContext);
  shim.uninstall();
  assert.equal('AudioContext' in bare, false);
  assert.throws(() => shim.installOn(null), hasCode(CODES.INVALID_WINDOW));
  shim.dispose();
});

test('installOn fails closed and rolls back atomically when any target global cannot be wired', () => {
  const { shim } = makeShim();
  const prevAC = function PrevAC() {};
  const win = { AudioContext: prevAC };
  Object.defineProperty(win, 'Audio', {
    value: function LockedAudio() {}, writable: false, configurable: false,
  });
  assert.throws(() => shim.installOn(win), hasCode(CODES.INVALID_WINDOW));
  assert.equal(win.AudioContext, prevAC);
  assert.equal('webkitAudioContext' in win, false);
  assert.equal(shim.diagnostics().installed, false);
  shim.dispose();
});

test('dispose closes contexts, is idempotent, and blocks new contexts', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  gain.connect(ctx.destination);
  shim.dispose();
  assert.equal(shim.disposed, true);
  assert.equal(ctx.state, 'closed');
  assert.deepEqual(gain.getConnections(), []);
  assert.throws(() => new shim.AudioContext(), hasCode(CODES.DISPOSED));
  assert.throws(() => shim.installOn({}), hasCode(CODES.DISPOSED));
  shim.dispose();
  const diag = shim.diagnostics();
  assert.equal(diag.disposed, true);
  assert.equal(diag.contextCount, 0);
});

test('diagnostics snapshots counts, kinds, automation and flags', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  gain.gain.value = 0.5;
  gain.connect(ctx.destination);
  ctx.createBuffer(1, 480, 48000);
  await ctx.decodeAudioData(new ArrayBuffer(100));
  const diag = shim.diagnostics();
  assert.equal(diag.sampleRate, 48000);
  assert.equal(diag.hasSink, false);
  assert.equal(diag.hasDecoder, false);
  assert.equal(diag.contextCount, 1);
  assert.equal(diag.contexts[0].state, 'running');
  assert.ok(diag.nodeCount >= 2);
  assert.equal(diag.edgeCount, 1);
  assert.equal(diag.bufferCount, 2);
  assert.equal(diag.automationCount, 1);
  assert.equal(diag.installed, false);
  shim.dispose();
});

test('injected output sink mirrors connect/start/stop and sink throws never break the graph', () => {
  const calls = { connect: 0, oscStart: 0, oscStop: 0, bufStart: 0 };
  const sink = {
    onConnect() { calls.connect += 1; },
    onOscillatorStart() { calls.oscStart += 1; throw new Error('sink boom'); },
    onOscillatorStop() { calls.oscStop += 1; },
    onBufferSourceStart() { calls.bufStart += 1; },
  };
  const { shim } = makeShim({ output: { sink } });
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  gain.connect(ctx.destination);
  const osc = ctx.createOscillator();
  osc.connect(gain);
  osc.start(0);
  osc.stop(1);
  const src = ctx.createBufferSource();
  src.buffer = ctx.createBuffer(1, 10, 48000);
  src.connect(gain);
  src.start(0);
  assert.equal(calls.connect, 3);
  assert.equal(calls.oscStart, 1);
  assert.equal(calls.oscStop, 1);
  assert.equal(calls.bufStart, 1);
  assert.equal(shim.diagnostics().hasSink, true);
  shim.dispose();
});

test('multiple contexts from one shim are tracked independently', async () => {
  const { shim } = makeShim();
  const a = new shim.AudioContext();
  const b = new shim.AudioContext({ latencyHint: 'interactive' });
  a.createGain();
  assert.equal(shim.diagnostics().contextCount, 2);
  await a.close();
  assert.equal(a.state, 'closed');
  assert.equal(b.state, 'running');
  b.createGain().connect(b.destination);
  assert.equal(b.getNodes('gain').length, 1);
  shim.dispose();
  assert.equal(b.state, 'closed');
});
