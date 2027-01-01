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

// M805-1: AudioBufferShim accepted channelData whose count disagreed with
// numberOfChannels, whose channels had mismatched lengths, or whose entries
// were plain JS arrays (probe: declared 1 channel but getChannelData(1)
// read back; 4-frame/8-frame channels gave length=4 while channel 1 read 8).
// Length/duration must agree with every channel, and explicit channelData is
// now normalized to a private Float32Array copy.
test('M805-1 AudioBuffer channelData count/length/type integrity', () => {
  // Count mismatch in both directions fails closed.
  assert.throws(() => new AudioBufferShim({
    numberOfChannels: 2, sampleRate: 48000, channelData: [new Float32Array(4)],
  }), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => new AudioBufferShim({
    numberOfChannels: 1, sampleRate: 48000,
    channelData: [new Float32Array(4), new Float32Array(4)],
  }), hasCode(CODES.INVALID_ARGUMENT));
  // Mismatched channel lengths fail closed.
  assert.throws(() => new AudioBufferShim({
    numberOfChannels: 2, sampleRate: 48000,
    channelData: [new Float32Array(4), new Float32Array(8)],
  }), hasCode(CODES.INVALID_ARGUMENT));
  // Plain JS arrays are not typed arrays.
  assert.throws(() => new AudioBufferShim({
    numberOfChannels: 1, sampleRate: 48000, channelData: [[1, 2, 3]],
  }), hasCode(CODES.INVALID_ARGUMENT));
  // Valid explicit channelData round-trips, and later host mutation of the
  // source arrays cannot rewrite the buffer (private copy).
  const src = new Float32Array([1, 2, 3, 4]);
  const buffer = new AudioBufferShim({
    numberOfChannels: 1, sampleRate: 48000, channelData: [src],
  });
  assert.equal(buffer.length, 4);
  assert.equal(buffer.duration, 4 / 48000);
  assert.deepEqual(Array.from(buffer.getChannelData(0)), [1, 2, 3, 4]);
  src[0] = 99;
  assert.equal(buffer.getChannelData(0)[0], 1);
  // createBuffer / default-constructed buffers are unaffected.
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const made = ctx.createBuffer(2, 8, 48000);
  assert.equal(made.length, 8);
  assert.equal(made.getChannelData(1).length, 8);
  shim.dispose();
});

// M805-2: AudioNode channelCount / channelCountMode / channelInterpretation
// were plain fields (probe: channelCount=0, NaN, mode 'bogus', interpretation
// 'bogus' all stuck verbatim). They are validated accessors now; invalid
// assignments throw and keep the old value, spec values round-trip.
test('M805-2 node channel shape accessors are validated', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  assert.equal(gain.channelCount, 2);
  assert.equal(gain.channelCountMode, 'max');
  assert.equal(gain.channelInterpretation, 'speakers');
  gain.channelCount = 0;
  gain.channelCountMode = 'clamped-max';
  gain.channelInterpretation = 'discrete';
  assert.equal(gain.channelCount, 0);
  assert.equal(gain.channelCountMode, 'clamped-max');
  assert.equal(gain.channelInterpretation, 'discrete');
  gain.channelCount = 32;
  gain.channelCountMode = 'explicit';
  gain.channelInterpretation = 'speakers';
  assert.throws(() => { gain.channelCount = -1; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { gain.channelCount = 33; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { gain.channelCount = 1.5; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { gain.channelCount = Number.NaN; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { gain.channelCountMode = 'bogus'; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { gain.channelCountMode = 'MAX'; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { gain.channelInterpretation = 'bogus'; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(gain.channelCount, 32);
  assert.equal(gain.channelCountMode, 'explicit');
  assert.equal(gain.channelInterpretation, 'speakers');
  // Destination maxChannelCount is read-only in the spec.
  assert.equal(ctx.destination.maxChannelCount, 2);
  assert.throws(() => { ctx.destination.maxChannelCount = 99; }, TypeError);
  assert.equal(ctx.destination.maxChannelCount, 2);
  shim.dispose();
});

// M805-3: connect()/disconnect() silently ignored invalid output/input
// selectors (probe: connect(b, -1), connect(b, NaN), connect(b, 0, -1) all
// recorded an edge). Provided selectors must be non-negative integers;
// omitted selectors and valid ones keep working.
test('M805-3 connect/disconnect validate port selectors', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const a = ctx.createGain();
  const b = ctx.createGain();
  assert.throws(() => a.connect(b, -1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => a.connect(b, Number.NaN), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => a.connect(b, 0, -1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => a.connect(b, 1.5), hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(a.getConnections().length, 0);
  a.connect(b, 0, 0);
  assert.equal(a.getConnections().length, 1);
  assert.throws(() => a.disconnect(b, -1), hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(a.getConnections().length, 1);
  a.disconnect(b, 0);
  assert.equal(a.getConnections().length, 0);
  shim.dispose();
});

// M805-4: AnalyserNode get*Data leaked a raw TypeError for plain arrays in
// the byte variants and silently accepted wrong-typed arrays in the float
// variants (probe). Real get*Data requires Float32Array (float) or
// Uint8Array (byte); wrong types fail with structured INVALID_ARGUMENT,
// null/undefined stays a no-op, correct types keep filling silence bins.
test('M805-4 analyser get*Data require correctly-typed arrays', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const analyser = ctx.createAnalyser();
  assert.throws(() => analyser.getByteFrequencyData([9, 9, 9]), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => analyser.getByteTimeDomainData(new Float32Array(4)), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => analyser.getFloatFrequencyData([9, 9, 9]), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => analyser.getFloatFrequencyData(new Uint8Array(4)), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => analyser.getFloatTimeDomainData(new Uint8Array(4)), hasCode(CODES.INVALID_ARGUMENT));
  assert.doesNotThrow(() => analyser.getByteFrequencyData(null));
  assert.doesNotThrow(() => analyser.getByteTimeDomainData());
  assert.doesNotThrow(() => analyser.getFloatFrequencyData(undefined));
  const freq = new Float32Array(4).fill(9);
  analyser.getFloatFrequencyData(freq);
  assert.deepEqual(Array.from(freq), [-100, -100, -100, -100]);
  const wave = new Float32Array(4).fill(9);
  analyser.getFloatTimeDomainData(wave);
  assert.deepEqual(Array.from(wave), [0, 0, 0, 0]);
  const bytes = new Uint8Array(4).fill(9);
  analyser.getByteTimeDomainData(bytes);
  assert.deepEqual(Array.from(bytes), [128, 128, 128, 128]);
  shim.dispose();
});

// M805-5: BufferSource.buffer was a plain field, so non-buffer-like shapes
// stuck silently until start() (probe: src.buffer = { x: 1 } read back,
// Uint8Array stored verbatim). Assignments now fail closed at the assignment
// with INVALID_STATE — the same code start() reports — while null clears
// the slot and real buffers keep the existing start/stop lifecycle.
test('M805-5 buffer source rejects non-buffer shapes at assignment', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const src = ctx.createBufferSource();
  assert.throws(() => { src.buffer = { x: 1 }; }, hasCode(CODES.INVALID_STATE));
  assert.throws(() => { src.buffer = new Uint8Array(4); }, hasCode(CODES.INVALID_STATE));
  assert.throws(() => { src.buffer = 'nope'; }, hasCode(CODES.INVALID_STATE));
  assert.equal(src.buffer, null);
  src.buffer = null;
  assert.equal(src.buffer, null);
  const buffer = ctx.createBuffer(1, 10, 48000);
  src.buffer = buffer;
  assert.equal(src.buffer, buffer);
  src.start(0);
  src.stop(0);
  shim.dispose();
});

// M805 perf guard: the validated accessors, channel-data copy and selector
// checks stay linear/O(1) per call.
test('M805 perf: 2000 accessor sets and selector checks stay linear', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  const analyser = ctx.createAnalyser();
  const started = process.cpuUsage();
  for (let i = 0; i < 2000; i += 1) {
    gain.channelCount = i % 3;
    gain.channelCountMode = i % 2 === 0 ? 'max' : 'explicit';
    analyser.getByteTimeDomainData(new Uint8Array(4));
    gain.connect(ctx.destination, 0);
    gain.disconnect(ctx.destination, 0);
  }
  const used = process.cpuUsage(started);
  const ms = (used.user + used.system) / 1000;
  assert.ok(ms < 500, 'guard loop took ' + ms + 'ms for 2000 iterations');
  shim.dispose();
});
