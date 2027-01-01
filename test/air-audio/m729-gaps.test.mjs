import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudioShim } from '../../src/air-audio/shim.mjs';
import { AIR_AUDIO_ERROR_CODES as CODES } from '../../src/air-audio/errors.mjs';

function makeShim(extra = {}) {
  let t = 0;
  const shim = createAudioShim({ now: () => t, ...extra });
  return { shim, setTime(next) { t = next; } };
}

function hasCode(code) {
  return (err) => err && err.code === code && err.name === 'AirAudioError';
}

// M729-1: copyFromChannel/copyToChannel ignored the bufferOffset argument
// (probe: copyToChannel(src, 0, 2) wrote at frame 0), accepted negative and
// past-end offsets silently, and leaked a raw TypeError for plain arrays.
// Spec semantics: offset defaults to 0, negative/non-finite throws, fractional
// truncates, past-end copies nothing.
test('M729-1 AudioBuffer copy offsets honored, validated, past-end is a no-op', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const buffer = ctx.createBuffer(1, 8, 48000);
  buffer.copyToChannel(new Float32Array([1, 2, 3]), 0, 2);
  assert.deepEqual(Array.from(buffer.getChannelData(0)), [0, 0, 1, 2, 3, 0, 0, 0]);
  const dest = new Float32Array(4);
  buffer.copyFromChannel(dest, 0, 3);
  assert.deepEqual(Array.from(dest), [2, 3, 0, 0]);
  // Fractional offsets truncate toward zero.
  buffer.copyToChannel(new Float32Array([7, 7]), 0, 1.5);
  assert.deepEqual(Array.from(buffer.getChannelData(0)).slice(0, 3), [0, 7, 7]);
  // Negative / non-finite offsets fail closed with the structured code.
  assert.throws(() => buffer.copyToChannel(new Float32Array([1]), 0, -1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => buffer.copyFromChannel(new Float32Array(1), 0, -0.5), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => buffer.copyToChannel(new Float32Array([1]), 0, Number.NaN), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => buffer.copyToChannel(new Float32Array([1]), 0, Infinity), hasCode(CODES.INVALID_ARGUMENT));
  // Past-end offsets copy nothing and do not throw.
  buffer.copyToChannel(new Float32Array([9, 9]), 0, 100);
  assert.deepEqual(Array.from(buffer.getChannelData(0)), [0, 7, 7, 2, 3, 0, 0, 0]);
  const tail = new Float32Array([5, 5]);
  buffer.copyFromChannel(tail, 0, 100);
  assert.deepEqual(Array.from(tail), [5, 5]);
  // Plain JS arrays are not typed arrays: structured TypeError, not a raw one.
  assert.throws(() => buffer.copyToChannel([1, 2], 0), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => buffer.copyFromChannel([0, 0], 0), hasCode(CODES.INVALID_ARGUMENT));
  shim.dispose();
});

// M729-2: AnalyserNode minDecibels/maxDecibels/smoothingTimeConstant were
// plain fields (probe: minDecibels=-9999, maxDecibels below min, smoothing=5
// and NaN all accepted). Spec: smoothing in [0, 1]; minDecibels must stay
// below maxDecibels and vice versa. Byte time-domain silence is 128, not 0.
test('M729-2 analyser dB/smoothing validated, byte time-domain silence is 128', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const analyser = ctx.createAnalyser();
  assert.equal(analyser.minDecibels, -100);
  assert.equal(analyser.maxDecibels, -30);
  assert.equal(analyser.smoothingTimeConstant, 0.8);
  analyser.minDecibels = -80;
  analyser.maxDecibels = -20;
  analyser.smoothingTimeConstant = 0;
  assert.equal(analyser.minDecibels, -80);
  assert.equal(analyser.maxDecibels, -20);
  assert.equal(analyser.smoothingTimeConstant, 0);
  analyser.smoothingTimeConstant = 1;
  // Inverted dB ranges, non-finite values and out-of-range smoothing throw
  // and keep the old value.
  assert.throws(() => { analyser.maxDecibels = -80; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { analyser.maxDecibels = -90; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { analyser.minDecibels = -20; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { analyser.minDecibels = Number.NaN; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { analyser.smoothingTimeConstant = 5; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { analyser.smoothingTimeConstant = -0.1; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { analyser.smoothingTimeConstant = Number.NaN; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(analyser.minDecibels, -80);
  assert.equal(analyser.maxDecibels, -20);
  assert.equal(analyser.smoothingTimeConstant, 1);
  // Silence reads back as the byte midpoint 128 in the time domain.
  const time = new Uint8Array(4).fill(9);
  analyser.getByteTimeDomainData(time);
  assert.deepEqual(Array.from(time), [128, 128, 128, 128]);
  const freq = new Uint8Array(4).fill(9);
  analyser.getByteFrequencyData(freq);
  assert.deepEqual(Array.from(freq), [0, 0, 0, 0]);
  shim.dispose();
});

// M729-3: createDelay reused a GainNodeShim with _kind overwritten, leaking a
// gain AudioParam (probe: delay.gain === 1) that no real DelayNode has, so
// game code branching on `node.gain` diverged. DelayNode is now its own class.
test('M729-3 delay node is a dedicated class without a gain param', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const delay = ctx.createDelay(2);
  assert.equal(delay.kind, 'delay');
  assert.equal(delay.delayTime.value, 0);
  assert.equal(delay.delayTime.maxValue, 2);
  assert.equal(delay.gain, undefined);
  delay.delayTime.value = 0.5;
  assert.equal(delay.delayTime.value, 0.5);
  delay.delayTime.value = 99;
  assert.equal(delay.delayTime.value, 2);
  delay.connect(ctx.destination);
  assert.equal(ctx.getNodes('delay').length, 1);
  assert.equal(ctx.getNodes('gain').length, 0);
  shim.dispose();
});

// M729-4: getFrequencyResponse filled magnitude/phase arrays of any length
// regardless of the frequency array (probe: lengths 2/4/4 accepted, 4/2/3
// accepted). Spec requires all three arrays to have equal length.
test('M729-4 biquad getFrequencyResponse requires equal-length arrays', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const filter = ctx.createBiquadFilter();
  const mag = new Float32Array(4);
  const phase = new Float32Array(4);
  filter.getFrequencyResponse(new Float32Array(4), mag, phase);
  assert.deepEqual(Array.from(mag), [1, 1, 1, 1]);
  assert.deepEqual(Array.from(phase), [0, 0, 0, 0]);
  assert.throws(
    () => filter.getFrequencyResponse(new Float32Array(2), new Float32Array(4), new Float32Array(4)),
    hasCode(CODES.INVALID_ARGUMENT),
  );
  assert.throws(
    () => filter.getFrequencyResponse(new Float32Array(4), new Float32Array(2), new Float32Array(3)),
    hasCode(CODES.INVALID_ARGUMENT),
  );
  assert.throws(
    () => filter.getFrequencyResponse(null, new Float32Array(4), new Float32Array(4)),
    hasCode(CODES.INVALID_ARGUMENT),
  );
  shim.dispose();
});

// M729-5: createPeriodicWave and OscillatorNode.setPeriodicWave accepted
// mismatched-length and empty real/imag arrays (probe: 2/3 and 0/0 accepted),
// so a custom oscillator could be armed with a wave a real context rejects.
test('M729-5 periodic waves require equal-length non-empty real/imag', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const wave = ctx.createPeriodicWave(new Float32Array([0, 1]), new Float32Array([0, 0]));
  assert.equal(wave.real.length, 2);
  assert.throws(
    () => ctx.createPeriodicWave(new Float32Array(2), new Float32Array(3)),
    hasCode(CODES.INVALID_ARGUMENT),
  );
  assert.throws(
    () => ctx.createPeriodicWave(new Float32Array(0), new Float32Array(0)),
    hasCode(CODES.INVALID_ARGUMENT),
  );
  const osc = ctx.createOscillator();
  osc.setPeriodicWave(wave);
  osc.type = 'custom';
  osc.start(0);
  assert.throws(() => osc.setPeriodicWave({ real: [1, 2], imag: [1] }), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => osc.setPeriodicWave({ real: [], imag: [] }), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => osc.setPeriodicWave(null), hasCode(CODES.INVALID_ARGUMENT));
  shim.dispose();
});

// M729 perf guard: the new accessors and copy offset checks stay O(1) per call.
test('M729 perf: 2000 analyser sets and copy offsets stay linear', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const analyser = ctx.createAnalyser();
  const buffer = ctx.createBuffer(1, 4800, 48000);
  const src = new Float32Array(16);
  const started = process.cpuUsage();
  for (let i = 0; i < 2000; i += 1) {
    analyser.smoothingTimeConstant = i % 2 === 0 ? 0.5 : 0.8;
    buffer.copyToChannel(src, 0, i % 100);
  }
  const used = process.cpuUsage(started);
  const ms = (used.user + used.system) / 1000;
  assert.ok(ms < 500, 'guard loop took ' + ms + 'ms for 2000 iterations');
  shim.dispose();
});
