import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudioShim } from '../../src/air-audio/shim.mjs';
import { AudioBufferShim } from '../../src/air-audio/audio.mjs';
import { AIR_AUDIO_ERROR_CODES as CODES } from '../../src/air-audio/errors.mjs';

function makeShim(extra = {}) {
  let t = 0;
  const shim = createAudioShim({ now: () => t, ...extra });
  return { shim, setTime(next) { t = next; } };
}

function hasCode(code) {
  return (err) => err && err.code === code && err.name === 'AirAudioError';
}

// M865-1 (M837 follow-up scope feat/air-audio-waveshaper-convolver): there
// was no createWaveShaper()/createConvolver() factory at all (probe:
// typeof ctx.createWaveShaper === 'undefined'), so game code arming a
// distortion curve or an impulse response crashed. Both node families now
// exist with validated curve/buffer accessors and chain normally.
test('M865-1 createWaveShaper and createConvolver expose validated node families', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  assert.equal(typeof ctx.createWaveShaper, 'function');
  assert.equal(typeof ctx.createConvolver, 'function');

  const shaper = ctx.createWaveShaper();
  assert.equal(shaper.kind, 'wave-shaper');
  assert.equal(shaper.curve, null);
  assert.equal(shaper.oversample, 'none');
  assert.equal(shaper.numberOfInputs, 1);
  assert.equal(shaper.numberOfOutputs, 1);
  const curve = new Float32Array([-1, 0, 1]);
  shaper.curve = curve;
  assert.deepEqual(Array.from(shaper.curve), [-1, 0, 1]);
  curve[0] = 99;
  assert.equal(shaper.curve[0], -1);
  shaper.oversample = '4x';
  assert.equal(shaper.oversample, '4x');
  // Invalid curves / oversample throw and keep the old value.
  assert.throws(() => { shaper.curve = [0, 1]; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { shaper.curve = new Float32Array(0); }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { shaper.curve = new Uint8Array(2); }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { shaper.oversample = '3x'; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.deepEqual(Array.from(shaper.curve), [-1, 0, 1]);
  assert.equal(shaper.oversample, '4x');
  shaper.curve = null;
  assert.equal(shaper.curve, null);
  shaper.connect(ctx.destination);
  assert.equal(ctx.getNodes('wave-shaper').length, 1);

  const convolver = ctx.createConvolver();
  assert.equal(convolver.kind, 'convolver');
  assert.equal(convolver.buffer, null);
  assert.equal(convolver.normalized, true);
  assert.throws(() => { convolver.buffer = { x: 1 }; }, hasCode(CODES.INVALID_STATE));
  assert.throws(() => { convolver.buffer = new Uint8Array(4); }, hasCode(CODES.INVALID_STATE));
  assert.equal(convolver.buffer, null);
  const impulse = ctx.createBuffer(2, 128, 48000);
  convolver.buffer = impulse;
  assert.equal(convolver.buffer, impulse);
  convolver.buffer = null;
  assert.equal(convolver.buffer, null);
  convolver.connect(ctx.destination);
  assert.equal(ctx.getNodes('convolver').length, 1);
  assert.throws(() => { convolver.normalized = false; }, TypeError);
  assert.equal(convolver.normalized, true);
  shim.dispose();
});

// M865-2: port-arity guards keyed off channelCount rejected spec-valid
// channel ports (probe: connecting into a 4-input merger's channel 3 and
// out of a 4-output splitter's channel 3 both threw INVALID_ARGUMENT at
// channelCount=2) while destination.connect(gain) silently recorded an
// edge from a node with no outputs. Port limits now follow
// numberOfInputs/numberOfOutputs per side; a destination source and any
// provided output selector on a 0-output node fail closed.
test('M865-2 connect ports follow numberOfInputs/Outputs; destination cannot source', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const merger = ctx.createChannelMerger(4);
  const gain = ctx.createGain();
  // Merger: inputs are the numbered ports (input selector side); its single
  // output is port 0 only (output selector 1 is beyond the port count).
  const src = ctx.createGain();
  src.connect(merger, 0, 3);
  assert.equal(src.getConnections().length, 1);
  assert.throws(() => src.connect(merger, 0, 4), hasCode(CODES.INVALID_ARGUMENT));
  merger.connect(gain, 0, 0);
  assert.equal(merger.getConnections().length, 1);
  assert.throws(() => merger.connect(gain, 1, 0), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => merger.connect(gain, 3, 0), hasCode(CODES.INVALID_ARGUMENT));
  const splitter = ctx.createChannelSplitter(4);
  splitter.connect(gain, 3, 0);
  assert.equal(splitter.getConnections().length, 1);
  assert.throws(() => splitter.connect(gain, 4, 0), hasCode(CODES.INVALID_ARGUMENT));
  // Splitter input side is a single port (0) despite channelCount=2.
  assert.throws(() => src.connect(splitter, 0, 1), hasCode(CODES.INVALID_ARGUMENT));
  // Destination is a sink: sourced connects fail closed, recorded or not.
  assert.throws(() => ctx.destination.connect(gain), hasCode(CODES.INVALID_NODE));
  assert.throws(() => ctx.destination.connect(gain, 0), hasCode(CODES.INVALID_NODE));
  assert.equal(ctx.destination.getConnections().length, 0);
  assert.throws(() => ctx.destination.connect(gain.gain), hasCode(CODES.INVALID_NODE));
  // Ordinary nodes keep the M837 channelCount guard.
  assert.throws(() => gain.connect(ctx.destination, 2), hasCode(CODES.INVALID_ARGUMENT));
  gain.connect(ctx.destination, 1);
  gain.disconnect(ctx.destination);
  // disconnect on the destination source fails the same way via arity:
  // a provided output selector on a 0-output node rejects even at 0.
  const a = ctx.createGain();
  a.connect(ctx.destination, 0, 0);
  assert.throws(() => ctx.destination.disconnect(a, 0), hasCode(CODES.INVALID_ARGUMENT));
  shim.dispose();
});

// M865-3: DelayNode.maxDelayTime read undefined (probe: createDelay(2) ->
// maxDelayTime === undefined) and was writable-sticky garbage-free because
// the field simply did not exist; the delayTime cap existed but no spec
// surface to read it. The accessor is now read-only and mirrors the cap.
test('M865-3 delay node exposes read-only maxDelayTime synced to its cap', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const delay = ctx.createDelay(2);
  assert.equal(delay.maxDelayTime, 2);
  assert.equal(delay.delayTime.maxValue, 2);
  assert.equal(ctx.createDelay().maxDelayTime, 1);
  assert.throws(() => { delay.maxDelayTime = 5; }, TypeError);
  assert.equal(delay.maxDelayTime, 2);
  delay.delayTime.value = 99;
  assert.equal(delay.delayTime.value, 2);
  shim.dispose();
});

// M865-4: OscillatorNode.setPeriodicWave left type at 'sine' (probe), so
// code branching on osc.type (or started as 'custom' then re-armed) read a
// stale wave kind. Per spec the call switches the type to 'custom'; the
// M729 sequence (setPeriodicWave then set type='custom') still works.
test('M865-4 setPeriodicWave switches oscillator type to custom', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const osc = ctx.createOscillator();
  assert.equal(osc.type, 'sine');
  const wave = ctx.createPeriodicWave(new Float32Array([0, 1]), new Float32Array([0, 0]));
  osc.setPeriodicWave(wave);
  assert.equal(osc.type, 'custom');
  osc.type = 'square';
  assert.equal(osc.type, 'square');
  osc.setPeriodicWave(wave);
  assert.equal(osc.type, 'custom');
  // A rejected wave must not flip the type.
  assert.throws(() => osc.setPeriodicWave({ real: [1, 2], imag: [1] }), hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(osc.type, 'custom');
  shim.dispose();
});

// M865-5: AudioBufferShim ignored the spec `length` init option entirely
// (probe: {length: 10} read back length 0, duration 0), and
// createPeriodicWave returned copies whose arrays stayed mutable (probe:
// wave.real[0] = 99 stuck), letting one consumer rewrite another's wave.
// length now sizes zero-filled channels and must agree with explicit
// channelData; PeriodicWave components are deep-frozen.
test('M865-5 AudioBuffer honors length option; PeriodicWave copies are frozen', () => {
  const buffer = new AudioBufferShim({
    numberOfChannels: 2, sampleRate: 48000, length: 10,
  });
  assert.equal(buffer.length, 10);
  assert.equal(buffer.duration, 10 / 48000);
  assert.equal(buffer.getChannelData(1).length, 10);
  // Invalid lengths fail closed like createBuffer.
  assert.throws(() => new AudioBufferShim({ length: -1 }), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => new AudioBufferShim({ length: 1.5 }), hasCode(CODES.INVALID_ARGUMENT));
  // length + explicit channelData must agree.
  assert.throws(() => new AudioBufferShim({
    numberOfChannels: 1, sampleRate: 48000, length: 3,
    channelData: [new Float32Array(4)],
  }), hasCode(CODES.INVALID_ARGUMENT));
  const agrees = new AudioBufferShim({
    numberOfChannels: 1, sampleRate: 48000, length: 4,
    channelData: [new Float32Array([1, 2, 3, 4])],
  });
  assert.equal(agrees.length, 4);
  // Omitted length keeps the zero-frame default.
  assert.equal(new AudioBufferShim({}).length, 0);

  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const wave = ctx.createPeriodicWave(new Float32Array([0, 1]), new Float32Array([0, 0]));
  assert.ok(Object.isFrozen(wave));
  assert.ok(Object.isFrozen(wave.real));
  assert.ok(Object.isFrozen(wave.imag));
  assert.throws(() => { wave.real[0] = 99; }, TypeError);
  assert.equal(wave.real[0], 0);
  shim.dispose();
});

// M865 perf guard: the new factories, port-limit lookups and frozen-wave
// copies stay O(1) per call (the curve copy is O(curve length) by design).
test('M865 perf: 2000 shaper/convolver/port operations stay linear', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const shaper = ctx.createWaveShaper();
  const convolver = ctx.createConvolver();
  const impulse = ctx.createBuffer(1, 64, 48000);
  const merger = ctx.createChannelMerger(4);
  const gain = ctx.createGain();
  const started = process.cpuUsage();
  for (let i = 0; i < 2000; i += 1) {
    shaper.curve = new Float32Array([-1, 0, 1]);
    shaper.oversample = i % 2 === 0 ? '2x' : 'none';
    convolver.buffer = impulse;
    gain.connect(merger, 0, i % 4);
    gain.disconnect(merger, 0, i % 4);
  }
  const used = process.cpuUsage(started);
  const ms = (used.user + used.system) / 1000;
  assert.ok(ms < 500, 'guard loop took ' + ms + 'ms for 2000 iterations');
  shim.dispose();
});
