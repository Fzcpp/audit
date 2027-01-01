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

// M651-1 (M617 gap 8 follow-up): AnalyserNode.fftSize was a plain field, so
// fftSize=9999 was accepted with a stale frequencyBinCount. The spec requires
// a power of two in 32..32768 and derives frequencyBinCount = fftSize / 2.
test('M651-1 analyser fftSize validated, frequencyBinCount derived', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const analyser = ctx.createAnalyser();
  assert.equal(analyser.fftSize, 2048);
  assert.equal(analyser.frequencyBinCount, 1024);
  analyser.fftSize = 4096;
  assert.equal(analyser.fftSize, 4096);
  assert.equal(analyser.frequencyBinCount, 2048);
  assert.equal(analyser._freqData.length, 2048);
  assert.equal(analyser._timeData.length, 4096);
  const freq = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(freq);
  analyser.fftSize = 32;
  assert.equal(analyser.frequencyBinCount, 16);
  analyser.fftSize = 32768;
  assert.equal(analyser.frequencyBinCount, 16384);
  analyser.fftSize = 2048;
  for (const bad of [9999, 1000, 31, 16, 65536, 0, -2048, Number.NaN, 'x']) {
    assert.throws(() => { analyser.fftSize = bad; }, hasCode(CODES.INVALID_ARGUMENT), 'fftSize=' + bad);
    assert.equal(analyser.fftSize, 2048);
    assert.equal(analyser.frequencyBinCount, 1024);
  }
  // frequencyBinCount is read-only in the spec; strict-mode assignment throws.
  assert.throws(() => { analyser.frequencyBinCount = 7; }, TypeError);
  assert.equal(analyser.frequencyBinCount, 1024);
  shim.dispose();
});

// M651-2: enabling loop over an already-inverted range was accepted silently
// when loop was toggled after assigning loopStart/loopEnd (the M617 guard
// only fired while loop was already true).
test('M651-2 enabling loop over an inverted range throws and keeps loop false', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const src = ctx.createBufferSource();
  src.buffer = ctx.createBuffer(1, 48000, 48000);
  src.loopStart = 0.8;
  src.loopEnd = 0.2;
  assert.throws(() => { src.loop = true; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(src.loop, false);
  // Fixing the range, then enabling loop, is accepted.
  src.loopEnd = 0.9;
  src.loop = true;
  assert.equal(src.loop, true);
  // While looping, an inverted assignment still throws and keeps the value.
  assert.throws(() => { src.loopStart = 0.95; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(src.loopStart, 0.8);
  // Disabling loop over the (currently valid) range works; an open-ended
  // range (loopEnd 0) may enable loop.
  src.loop = false;
  const open = ctx.createBufferSource();
  open.buffer = ctx.createBuffer(1, 48000, 48000);
  open.loopStart = 0.5;
  open.loop = true;
  assert.equal(open.loop, true);
  shim.dispose();
});

// M651-3: decode failures were invisible in diagnostics (decodes only counted
// successes). Every decodeAudioData rejection path now increments a
// per-context decodeFailures counter, surfaced in diagnostics() both
// per-context and as an aggregate.
test('M651-3 diagnostics count decode failures per context and in aggregate', async () => {
  const { shim } = makeShim({
    decodeAudioData: async (data, context) => {
      if (data && data.__boom) throw new Error('boom');
      if (data && data.__bad) return { duration: Number.NaN };
      return context.createBuffer(1, 4800, 48000);
    },
  });
  const ctx = new shim.AudioContext();
  const other = new shim.AudioContext();
  assert.equal(shim.diagnostics().decodeFailures, 0);
  // Invalid input (null has no byteLength): INVALID_ARGUMENT + counter.
  await assert.rejects(ctx.decodeAudioData(null), hasCode(CODES.INVALID_ARGUMENT));
  // Injected decoder throws: DECODE_FAILED + counter, no success recorded.
  await assert.rejects(ctx.decodeAudioData({ byteLength: 4, __boom: true }), hasCode(CODES.DECODE_FAILED));
  // Injected decoder returns an invalid buffer: DECODE_FAILED + counter.
  await assert.rejects(ctx.decodeAudioData({ byteLength: 4, __bad: true }), hasCode(CODES.DECODE_FAILED));
  // A successful decode must not increment the failure counter.
  await ctx.decodeAudioData({ byteLength: 4 });
  let diag = shim.diagnostics();
  assert.equal(diag.decodeFailures, 3);
  assert.equal(diag.contexts[0].decodeFailures, 3);
  assert.equal(diag.contexts[0].decodes, 1);
  assert.equal(diag.contexts[1].decodeFailures, 0);
  // Closed-context decode counts too, and errorCallback still fires.
  await other.close();
  let callbackErr = null;
  await assert.rejects(
    other.decodeAudioData(new ArrayBuffer(4), null, (err) => { callbackErr = err; }),
    hasCode(CODES.CLOSED),
  );
  assert.ok(callbackErr && callbackErr.code === CODES.CLOSED);
  diag = shim.diagnostics();
  assert.equal(diag.decodeFailures, 4);
  assert.equal(diag.contexts[1].decodeFailures, 1);
  shim.dispose();
});

// M651 perf guard: the fftSize accessor and loop guard stay O(1) per call.
test('M651 perf: 2000 fftSize sets and loop toggles stay linear', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const analyser = ctx.createAnalyser();
  const src = ctx.createBufferSource();
  src.buffer = ctx.createBuffer(1, 48000, 48000);
  const started = process.cpuUsage();
  for (let i = 0; i < 2000; i += 1) {
    analyser.fftSize = i % 2 === 0 ? 2048 : 1024;
    src.loop = i % 2 === 0;
  }
  const used = process.cpuUsage(started);
  const ms = (used.user + used.system) / 1000;
  assert.ok(ms < 500, 'guard loop took ' + ms + 'ms for 2000 iterations');
  shim.dispose();
});
