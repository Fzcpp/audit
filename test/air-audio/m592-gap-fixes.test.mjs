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

// M592-G1: connect() must accept an AudioParam destination (LFO -> gain.gain),
// return the param, record the edge, and clear it on disconnect/close.
test('M592-G1 connect to AudioParam returns param and records edge until disconnect', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const lfo = ctx.createOscillator();
  const gain = ctx.createGain();
  assert.equal(lfo.connect(gain.gain), gain.gain);
  assert.equal(lfo._paramConnections.size, 1);
  assert.equal(lfo._paramConnections.has(gain.gain), true);
  // Node-node edge count is untouched by param edges.
  assert.deepEqual(lfo.getConnections(), []);
  // Targeted param disconnect removes the edge without an error.
  lfo.disconnect(gain.gain);
  assert.equal(lfo._paramConnections.size, 0);
  // A second targeted disconnect reports the absent edge, not a bad node.
  assert.throws(() => lfo.disconnect(gain.gain), hasCode(CODES.NOT_CONNECTED));
  shim.dispose();
});

// disconnect() is edge-kind symmetric: a node target removes only that node
// edge, a param target removes only that param edge, and each removal
// notifies the sink; absent targeted edges throw NOT_CONNECTED.
test('M592-G1 targeted disconnect keeps the other edge kind intact', () => {
  const disconnects = [];
  const sink = { onDisconnect(src, dest) { disconnects.push([src, dest]); } };
  const { shim } = makeShim({ output: { sink } });
  const ctx = new shim.AudioContext();
  const lfo = ctx.createOscillator();
  const gain = ctx.createGain();
  const other = ctx.createGain();
  const master = ctx.createGain();
  lfo.connect(gain.gain);
  lfo.connect(other.gain);
  lfo.connect(master);
  // Node-target disconnect must not wipe unrelated param edges.
  lfo.disconnect(master);
  assert.equal(lfo._paramConnections.size, 2);
  assert.deepEqual(lfo.getConnections(), []);
  // Param-target disconnect removes only that param edge.
  lfo.disconnect(gain.gain);
  assert.equal(lfo._paramConnections.size, 1);
  assert.equal(lfo._paramConnections.has(other.gain), true);
  // Absent edges throw NOT_CONNECTED (never INVALID_NODE).
  assert.throws(() => lfo.disconnect(gain.gain), hasCode(CODES.NOT_CONNECTED));
  assert.throws(() => lfo.disconnect(master), hasCode(CODES.NOT_CONNECTED));
  // The remaining param edge still disconnects cleanly.
  lfo.disconnect(other.gain);
  assert.equal(lfo._paramConnections.size, 0);
  // Sink saw exactly the three targeted removals, param edges included.
  assert.deepEqual(disconnects.map(([, d]) => d), [master, gain.gain, other.gain]);
  shim.dispose();
});

test('M592-G1 no-arg disconnect clears all edges and notifies sink for param edges', () => {
  const disconnects = [];
  const sink = { onDisconnect(src, dest) { disconnects.push([src, dest]); } };
  const { shim } = makeShim({ output: { sink } });
  const ctx = new shim.AudioContext();
  const lfo = ctx.createOscillator();
  const gain = ctx.createGain();
  const master = ctx.createGain();
  lfo.connect(gain.gain);
  lfo.connect(master);
  lfo.disconnect();
  assert.equal(lfo._paramConnections.size, 0);
  assert.deepEqual(lfo.getConnections(), []);
  assert.equal(disconnects.length, 2);
  assert.ok(disconnects.some(([s, d]) => s === lfo && d === gain.gain));
  assert.ok(disconnects.some(([s, d]) => s === lfo && d === master));
  shim.dispose();
});

test('M592-G1 dispose notifies sink onDisconnect for param edges', () => {
  const disconnects = [];
  const sink = { onDisconnect(src, dest) { disconnects.push([src, dest]); } };
  const { shim } = makeShim({ output: { sink } });
  const ctx = new shim.AudioContext();
  const lfo = ctx.createOscillator();
  const gain = ctx.createGain();
  lfo.connect(gain.gain);
  shim.dispose();
  assert.equal(lfo._paramConnections.size, 0);
  assert.equal(disconnects.length, 1);
  assert.equal(disconnects[0][0], lfo);
  assert.equal(disconnects[0][1], gain.gain);
});

test('M592-G1 param connect rejects cross-context and closed contexts', async () => {
  const { shim } = makeShim();
  const a = new shim.AudioContext();
  const b = new shim.AudioContext();
  const oscA = a.createOscillator();
  const gainB = b.createGain();
  assert.throws(() => oscA.connect(gainB.gain), hasCode(CODES.INVALID_NODE));
  // Listener params are owned by the context itself; the same guards apply.
  assert.throws(() => oscA.connect(b.listener.positionX), hasCode(CODES.INVALID_NODE));
  assert.equal(oscA._paramConnections.size, 0);
  const gainA = a.createGain();
  await a.close();
  assert.throws(() => oscA.connect(gainA.gain), hasCode(CODES.CLOSED));
  // Closed-destination listener param from a live source also fails closed.
  const oscB = b.createOscillator();
  assert.throws(() => oscB.connect(a.listener.positionX), hasCode(CODES.CLOSED));
  assert.equal(oscB._paramConnections.size, 0);
  shim.dispose();
});

test('M592-G1 close clears param edges and notifies sink like node edges', async () => {
  const disconnects = [];
  const sink = { onDisconnect(src, dest) { disconnects.push([src, dest]); } };
  const { shim } = makeShim({ output: { sink } });
  const ctx = new shim.AudioContext();
  const lfo = ctx.createOscillator();
  const gain = ctx.createGain();
  lfo.connect(gain.gain);
  await ctx.close();
  assert.equal(lfo._paramConnections.size, 0);
  assert.equal(disconnects.length, 1);
  assert.equal(disconnects[0][0], lfo);
  assert.equal(disconnects[0][1], gain.gain);
  shim.dispose();
});

// M592-G2: negative start/stop/offset/duration times fail closed (INVALID_ARGUMENT)
// for both oscillators and buffer sources; valid zero times still pass.
test('M592-G2 negative oscillator and buffer-source times reject, zero passes', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const osc = ctx.createOscillator();
  assert.throws(() => osc.start(-1), hasCode(CODES.INVALID_ARGUMENT));
  osc.start(0);
  assert.throws(() => osc.stop(-0.5), hasCode(CODES.INVALID_ARGUMENT));
  osc.stop(0);

  const src = ctx.createBufferSource();
  src.buffer = ctx.createBuffer(1, 10, 48000);
  assert.throws(() => src.start(-1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => src.start(0, -1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => src.start(0, 0, -1), hasCode(CODES.INVALID_ARGUMENT));
  src.start(0, 0);
  assert.throws(() => src.stop(-1), hasCode(CODES.INVALID_ARGUMENT));
  src.stop(0);
  shim.dispose();
});

// M592-G3: BufferSource rejects a buffer that is not buffer-like
// (no finite duration / no getChannelData) instead of silently starting.
// M805: the rejection moved from start() to the buffer assignment itself
// (same INVALID_STATE code), matching native assignment semantics.
test('M592-G3 buffer source rejects non-buffer shapes at assignment', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const badShapes = [{ duration: 1 }, { getChannelData: () => new Float32Array(1) }, 'nope', 42];
  for (const shape of badShapes) {
    const src = ctx.createBufferSource();
    assert.throws(() => { src.buffer = shape; src.start(0); }, hasCode(CODES.INVALID_STATE));
  }
  const good = ctx.createBufferSource();
  good.buffer = ctx.createBuffer(1, 10, 48000);
  good.start(0);
  shim.dispose();
});

// M592-G4: decodeAudioData on a closed context reports through errorCallback
// as well as rejecting; also rejects negative / non-finite byteLength views.
test('M592-G4 decodeAudioData closed context notifies errorCallback and rejects', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  await ctx.close();
  let callbackError = null;
  await assert.rejects(
    ctx.decodeAudioData(new ArrayBuffer(4), null, (err) => { callbackError = err; }),
    hasCode(CODES.CLOSED),
  );
  assert.equal(callbackError.code, CODES.CLOSED);
  shim.dispose();
});

test('M592-G4 decodeAudioData rejects negative and non-finite byteLength', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const badLengths = [-1, Number.POSITIVE_INFINITY, Number.NaN];
  for (const byteLength of badLengths) {
    let callbackError = null;
    await assert.rejects(
      ctx.decodeAudioData({ byteLength }, null, (err) => { callbackError = err; }),
      hasCode(CODES.INVALID_ARGUMENT),
    );
    assert.equal(callbackError.code, CODES.INVALID_ARGUMENT);
  }
  const ok = await ctx.decodeAudioData(new ArrayBuffer(0));
  assert.ok(ok.duration > 0);
  shim.dispose();
});

// Perf guard: building a large param graph stays linear (no quadratic scan).
test('M592 perf: 2000 param edges connect and disconnect in linear time', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  const started = process.cpuUsage();
  for (let i = 0; i < 2000; i += 1) {
    const osc = ctx.createOscillator();
    osc.connect(gain.gain);
  }
  for (const node of ctx.getNodes('oscillator')) node.disconnect();
  const used = process.cpuUsage(started);
  const ms = (used.user + used.system) / 1000;
  assert.ok(ms < 500, 'param graph build/teardown took ' + ms + 'ms for 2000 edges');
  shim.dispose();
});
