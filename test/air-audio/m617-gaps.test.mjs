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

// M617-1: ChannelMerger/ChannelSplitter counts are part of the public WebAudio
// surface (numberOfInputs / numberOfOutputs readonly). The factories recorded
// them only as private fields, so game code reading the count got undefined.
test('M617-1 channel merger/splitter expose numberOfInputs/numberOfOutputs', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const merger = ctx.createChannelMerger(2);
  const splitter = ctx.createChannelSplitter(3);
  assert.equal(merger.numberOfInputs, 2);
  assert.equal(splitter.numberOfOutputs, 3);
  assert.equal(merger.kind, 'channel-merger');
  assert.equal(splitter.kind, 'channel-splitter');
  // Defaults mirror the existing private-field behavior (1 input/output).
  assert.equal(ctx.createChannelMerger().numberOfInputs, 1);
  assert.equal(ctx.createChannelSplitter().numberOfOutputs, 1);
  shim.dispose();
});

// M617-2: DynamicsCompressor params carry spec ranges (threshold -100..0 dB,
// knee 0..40 dB, ratio 1..20, attack 0..1 s, release 0..1 s). Without ranges
// the shim accepted out-of-range values (ratio 100, attack -1, threshold +10)
// that a real context clamps, so recorded automation diverged from playback.
test('M617-2 dynamics compressor params clamp to spec ranges', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const comp = ctx.createDynamicsCompressor();
  comp.ratio.value = 100;
  assert.equal(comp.ratio.value, 20);
  comp.ratio.value = 0.5;
  assert.equal(comp.ratio.value, 1);
  comp.attack.value = -1;
  assert.equal(comp.attack.value, 0);
  comp.attack.value = 2;
  assert.equal(comp.attack.value, 1);
  comp.release.value = 5;
  assert.equal(comp.release.value, 1);
  comp.release.value = -0.5;
  assert.equal(comp.release.value, 0);
  comp.threshold.value = 10;
  assert.equal(comp.threshold.value, 0);
  comp.threshold.value = -200;
  assert.equal(comp.threshold.value, -100);
  comp.knee.value = -5;
  assert.equal(comp.knee.value, 0);
  comp.knee.value = 99;
  assert.equal(comp.knee.value, 40);
  // Automation scheduling goes through the same clamp as direct sets.
  comp.ratio.setValueAtTime(50, 0);
  assert.equal(comp.ratio.value, 20);
  assert.equal(comp.threshold.minValue, -100);
  assert.equal(comp.threshold.maxValue, 0);
  shim.dispose();
});

// M617-3: BufferSource loop points are plain fields today: negative, NaN and
// inverted (loopEnd < loopStart) values are accepted silently. WebAudio
// clamps loopStart/loopEnd to [0, buffer.duration] on assignment, and a loop
// range whose end is not after its start never plays. Valid assignments and
// start/stop lifecycles must keep working.
test('M617-3 buffer source loop points clamp and validate', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const src = ctx.createBufferSource();
  src.buffer = ctx.createBuffer(1, 48000, 48000); // 1s buffer
  src.loopStart = -5;
  assert.equal(src.loopStart, 0);
  src.loopEnd = 2;
  assert.equal(src.loopEnd, 1);
  assert.throws(() => { src.loopStart = Number.NaN; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { src.loopStart = 'x'; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(src.loopStart, 0);
  // Inverted range throws at assignment when looping is enabled.
  src.loop = true;
  src.loopStart = 0.8;
  assert.throws(() => { src.loopEnd = 0.2; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(src.loopEnd, 1);
  // A normal loop range is accepted and the source still starts/stops.
  src.loopStart = 0.1;
  src.loopEnd = 0.5;
  src.start(0);
  src.stop(0.9);
  shim.dispose();
});

// M617-4: setValueCurveAtTime with an empty curve or zero duration is a spec
// exception (NotSupportedError). The shim accepted both silently, so game
// code guarding on that exception diverged. Non-finite curve entries fail
// closed too instead of being recorded verbatim.
test('M617-4 setValueCurveAtTime rejects empty curve, zero duration and non-finite entries', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  assert.throws(() => gain.gain.setValueCurveAtTime([], 0, 1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => gain.gain.setValueCurveAtTime([0, 1], 0, 0), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(
    () => gain.gain.setValueCurveAtTime([0, Number.NaN], 0, 1),
    hasCode(CODES.INVALID_ARGUMENT),
  );
  gain.gain.setValueCurveAtTime([0, 0.5, 1], 0, 1);
  const events = gain.gain.getEvents();
  assert.equal(events[events.length - 1].type, 'setValueCurveAtTime');
  assert.equal(gain.gain.value, 1);
  shim.dispose();
});

// M617 perf guard: the new public count fields and param clamps stay O(1)
// per call; building a large compressor/merger graph must not turn quadratic.
test('M617 perf: 2000 compressor/merger builds stay linear', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const started = process.cpuUsage();
  for (let i = 0; i < 2000; i += 1) {
    const comp = ctx.createDynamicsCompressor();
    comp.ratio.value = 12;
    ctx.createChannelMerger(2);
  }
  const used = process.cpuUsage(started);
  const ms = (used.user + used.system) / 1000;
  assert.ok(ms < 500, 'graph build took ' + ms + 'ms for 2000 iterations');
  shim.dispose();
});
