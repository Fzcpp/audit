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

// M837-1 (M617 gap 7 follow-up): there was no createPanner factory at all
// (probe: typeof ctx.createPanner === 'undefined'), so 3D-positional game
// code crashed. PannerNodeShim mirrors the spec surface: position/
// orientation AudioParams with defaults, validated enums and numeric fields.
test('M837-1 createPanner exposes a spec-default panner node', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  assert.equal(typeof ctx.createPanner, 'function');
  const panner = ctx.createPanner();
  assert.equal(panner.kind, 'panner');
  assert.equal(panner.positionX.value, 0);
  assert.equal(panner.positionY.value, 0);
  assert.equal(panner.positionZ.value, 0);
  assert.equal(panner.orientationX.value, 1);
  assert.equal(panner.orientationY.value, 0);
  assert.equal(panner.orientationZ.value, 0);
  assert.equal(panner.panningModel, 'equalpower');
  assert.equal(panner.distanceModel, 'inverse');
  assert.equal(panner.refDistance, 1);
  assert.equal(panner.maxDistance, 10000);
  assert.equal(panner.rolloffFactor, 1);
  assert.equal(panner.coneInnerAngle, 360);
  assert.equal(panner.coneOuterAngle, 360);
  assert.equal(panner.coneOuterGain, 0);
  panner.panningModel = 'HRTF';
  panner.distanceModel = 'linear';
  panner.refDistance = 2;
  panner.maxDistance = 500;
  panner.rolloffFactor = 0;
  panner.coneInnerAngle = 90;
  panner.coneOuterAngle = 180;
  panner.coneOuterGain = 0.5;
  assert.equal(panner.panningModel, 'HRTF');
  assert.equal(panner.distanceModel, 'linear');
  assert.equal(panner.refDistance, 2);
  assert.equal(panner.maxDistance, 500);
  assert.equal(panner.rolloffFactor, 0);
  assert.equal(panner.coneInnerAngle, 90);
  assert.equal(panner.coneOuterAngle, 180);
  assert.equal(panner.coneOuterGain, 0.5);
  // Invalid enums/fields throw and keep the old value.
  assert.throws(() => { panner.panningModel = 'bogus'; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { panner.distanceModel = 'bogus'; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { panner.refDistance = 0; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { panner.maxDistance = -1; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { panner.rolloffFactor = -1; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { panner.coneInnerAngle = 361; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { panner.coneOuterGain = 2; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => { panner.refDistance = Number.NaN; }, hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(panner.panningModel, 'HRTF');
  assert.equal(panner.refDistance, 2);
  // Panner chains like any other node and is counted by kind.
  panner.connect(ctx.destination);
  assert.equal(panner.getConnections().length, 1);
  assert.equal(ctx.getNodes('panner').length, 1);
  shim.dispose();
});

// M837-2: legacy setPosition/setOrientation setters (still called by older
// WebAudio game code) were missing on both the panner and the listener
// (probe: listener.setPosition === undefined). They write the params and
// reject non-finite coordinates.
test('M837-2 panner and listener legacy setPosition/setOrientation write params', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const panner = ctx.createPanner();
  panner.setPosition(1, 2, 3);
  assert.equal(panner.positionX.value, 1);
  assert.equal(panner.positionY.value, 2);
  assert.equal(panner.positionZ.value, 3);
  panner.setOrientation(0, 1, 0);
  assert.equal(panner.orientationX.value, 0);
  assert.equal(panner.orientationY.value, 1);
  assert.equal(panner.orientationZ.value, 0);
  assert.throws(() => panner.setPosition(1, Number.NaN, 3), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => panner.setOrientation('x', 0, 0), hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(panner.positionX.value, 1);
  // Params are independently writable unbounded doubles.
  panner.positionX.value = -3.5;
  assert.equal(panner.positionX.value, -3.5);
  // Listener: same legacy surface over the nine existing params.
  assert.equal(typeof ctx.listener.setPosition, 'function');
  assert.equal(typeof ctx.listener.setOrientation, 'function');
  ctx.listener.setPosition(4, 5, 6);
  assert.equal(ctx.listener.positionX.value, 4);
  assert.equal(ctx.listener.positionY.value, 5);
  assert.equal(ctx.listener.positionZ.value, 6);
  ctx.listener.setOrientation(0, 0, -1);
  assert.equal(ctx.listener.forwardX.value, 0);
  assert.equal(ctx.listener.forwardY.value, 0);
  assert.equal(ctx.listener.forwardZ.value, -1);
  // upX/upY/upZ are untouched by setOrientation (forward only).
  assert.equal(ctx.listener.upZ.value, 1);
  assert.throws(() => ctx.listener.setPosition(1, 2, Infinity), hasCode(CODES.INVALID_ARGUMENT));
  shim.dispose();
});

// M837-3: numberOfInputs/numberOfOutputs were undefined on every node except
// merger/splitter (probe), and destination.numberOfChannels was undefined.
// All nodes now expose port counts; the destination read-only count mirrors
// maxChannelCount.
test('M837-3 nodes expose port counts and destination channel count', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const cases = [
    [ctx.createGain(), 1, 1],
    [ctx.createOscillator(), 0, 1],
    [ctx.createBufferSource(), 0, 1],
    [ctx.createBiquadFilter(), 1, 1],
    [ctx.createDynamicsCompressor(), 1, 1],
    [ctx.createStereoPanner(), 1, 1],
    [ctx.createPanner(), 1, 1],
    [ctx.createDelay(1), 1, 1],
    [ctx.createAnalyser(), 1, 1],
    [ctx.createChannelMerger(3), 3, 1],
    [ctx.createChannelSplitter(2), 1, 2],
    [ctx.destination, 1, 0],
  ];
  for (const [node, inputs, outputs] of cases) {
    assert.equal(node.numberOfInputs, inputs, node.kind + ' inputs');
    assert.equal(node.numberOfOutputs, outputs, node.kind + ' outputs');
  }
  assert.equal(ctx.destination.numberOfChannels, 2);
  assert.equal(ctx.destination.numberOfChannels, ctx.destination.maxChannelCount);
  assert.throws(() => { ctx.destination.numberOfChannels = 99; }, TypeError);
  assert.equal(ctx.destination.numberOfChannels, 2);
  shim.dispose();
});

// M837-4: connect() accepted port selectors at or beyond the channel count
// (probe: gain.connect(other, 7, 0) recorded an edge). Provided selectors
// must be below the node's channelCount on their side; omitted selectors
// and in-range selectors keep working, and disconnect mirrors the guard.
test('M837-4 connect/disconnect reject selectors beyond the channel count', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const a = ctx.createGain();
  const b = ctx.createGain();
  assert.throws(() => a.connect(b, 2), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => a.connect(b, 7, 0), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => a.connect(b, 0, 2), hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(a.getConnections().length, 0);
  a.connect(b, 1, 1);
  assert.equal(a.getConnections().length, 1);
  assert.throws(() => a.disconnect(b, 5), hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(a.getConnections().length, 1);
  a.disconnect(b, 0, 0);
  assert.equal(a.getConnections().length, 0);
  // Param-destination connects guard the output side the same way.
  const lfo = ctx.createOscillator();
  assert.throws(() => lfo.connect(b.gain, 2), hasCode(CODES.INVALID_ARGUMENT));
  lfo.connect(b.gain, 1);
  lfo.disconnect(b.gain);
  // channelCount=0 ('explicit' mono upmix): index 0 is the omitted-selector
  // form (the M805 perf guard path); any index >= 1 still fails closed.
  const mono = ctx.createGain();
  mono.channelCount = 0;
  assert.throws(() => mono.connect(b, 1), hasCode(CODES.INVALID_ARGUMENT));
  mono.connect(b, 0);
  assert.equal(mono.getConnections().length, 1);
  shim.dispose();
});

// M837-5: AnalyserNode float get*Data filled the whole array even when it
// was larger than the available samples (probe: 4096-length float array on
// a 2048 fftSize had its 3000th entry overwritten). Byte variants already
// copied only the available subarray; float variants now match.
test('M837-5 analyser float get*Data fill only the available samples', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const analyser = ctx.createAnalyser();
  const time = new Float32Array(4096).fill(9);
  analyser.getFloatTimeDomainData(time);
  assert.equal(time[0], 0);
  assert.equal(time[2047], 0);
  assert.equal(time[2048], 9);
  assert.equal(time[3000], 9);
  const freq = new Float32Array(4096).fill(9);
  analyser.getFloatFrequencyData(freq);
  assert.equal(freq[0], -100);
  assert.equal(freq[1023], -100);
  assert.equal(freq[1024], 9);
  assert.equal(freq[3000], 9);
  // Exact-size arrays still fill fully (the M805 contract).
  const exact = new Float32Array(2048).fill(9);
  analyser.getFloatTimeDomainData(exact);
  assert.deepEqual(Array.from(exact.slice(0, 3)), [0, 0, 0]);
  assert.equal(exact[2047], 0);
  shim.dispose();
});

// M837 perf guard: the panner accessors, port-arity checks and legacy
// setters stay O(1) per call.
test('M837 perf: 2000 panner sets and port checks stay linear', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const panner = ctx.createPanner();
  const gain = ctx.createGain();
  const started = process.cpuUsage();
  for (let i = 0; i < 2000; i += 1) {
    panner.setPosition(i % 10, 0, 0);
    panner.refDistance = 1 + (i % 5);
    gain.connect(panner, 0, 0);
    gain.disconnect(panner, 0, 0);
  }
  const used = process.cpuUsage(started);
  const ms = (used.user + used.system) / 1000;
  assert.ok(ms < 500, 'guard loop took ' + ms + 'ms for 2000 iterations');
  shim.dispose();
});
