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

// M602-F1: re-connecting an already-recorded edge (node or param) must not
// notify the sink again — one recorded edge, one onConnect. A real host sink
// mirroring edges would otherwise double-connect a single graph edge.
test('M602-F1 duplicate connect records one edge and notifies sink once', () => {
  const connects = [];
  const sink = { onConnect(src, dest) { connects.push(dest); } };
  const { shim } = makeShim({ output: { sink } });
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  const master = ctx.createGain();
  gain.connect(master);
  gain.connect(master);
  gain.connect(gain.gain);
  gain.connect(gain.gain);
  assert.equal(gain.getConnections().length, 1);
  assert.equal(gain._paramConnections.size, 1);
  assert.deepEqual(connects, [master, gain.gain]);
  const diag = shim.diagnostics();
  assert.equal(diag.edgeCount, 1);
  assert.equal(diag.paramEdgeCount, 1);
  assert.equal(diag.contexts[0].paramEdges, 1);
  shim.dispose();
});

// M602-F2 (M592 r2 mutant (a)): disconnect(param) must leave a node edge to
// the same owner node intact; the M592 suite never asserted this.
test('M602-F2 disconnect(param) keeps the node edge to the owner node', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const lfo = ctx.createOscillator();
  const gain = ctx.createGain();
  lfo.connect(gain);
  lfo.connect(gain.gain);
  lfo.disconnect(gain.gain);
  assert.deepEqual(lfo.getConnections(), [gain]);
  assert.equal(lfo._paramConnections.size, 0);
  // And symmetrically, disconnect(node) keeps the param edge to that node.
  lfo.connect(gain.gain);
  lfo.disconnect(gain);
  assert.deepEqual(lfo.getConnections(), []);
  assert.equal(lfo._paramConnections.size, 1);
  shim.dispose();
});

// M602-F2b (M592 r2 mutant (b)): param connect from a closed source context
// must reject with CLOSED on the source guard itself, before any edge work.
test('M602-F2b closed-source param connect rejects CLOSED and records nothing', async () => {
  const { shim } = makeShim();
  const a = new shim.AudioContext();
  const b = new shim.AudioContext();
  const gainB = b.createGain();
  const oscA = a.createOscillator();
  await a.close();
  assert.throws(() => oscA.connect(gainB.gain), hasCode(CODES.CLOSED));
  assert.equal(oscA._paramConnections.size, 0);
  shim.dispose();
});

// M602-F3: a throwing injected clock must not break currentTime or the
// suspend/resume/close transitions that read it; time falls back to the last
// known value and the context stays usable.
test('M602-F3 throwing injected clock fails closed instead of silently substituting stale time', async () => {
  let t = 0;
  let boom = false;
  const shim = createAudioShim({
    now: () => {
      if (boom) throw new Error('clock boom');
      return t;
    },
  });
  const ctx = new shim.AudioContext();
  t = 1;
  assert.equal(ctx.currentTime, 1);
  boom = true;
  assert.throws(() => ctx.currentTime, /clock boom/);
  boom = false;
  assert.equal(ctx.currentTime, 1);
  await ctx.suspend();
  assert.equal(ctx.state, 'suspended');
  assert.equal(ctx.currentTime, 1);
  await ctx.resume();
  assert.equal(ctx.state, 'running');
  await ctx.close();
  assert.equal(ctx.state, 'closed');
  shim.dispose();
});

// M602-F4: decoder results with non-finite or negative durations fail closed
// as DECODE_FAILED (promise + errorCallback), for both the plain-wrap shape
// and a buffer-like with getChannelData; a valid zero duration still wraps.
test('M602-F4 decoder results with bad durations reject as DECODE_FAILED', async () => {
  const badDurations = [Number.POSITIVE_INFINITY, Number.NaN, -2];
  for (const duration of badDurations) {
    const { shim } = makeShim({
      decodeAudioData: async () => ({ duration, sampleRate: 48000, numberOfChannels: 1 }),
    });
    const ctx = new shim.AudioContext();
    let callbackError = null;
    await assert.rejects(
      ctx.decodeAudioData(new ArrayBuffer(8), null, (err) => { callbackError = err; }),
      hasCode(CODES.DECODE_FAILED),
    );
    assert.equal(callbackError.code, CODES.DECODE_FAILED);
    assert.equal(ctx.getDecodes().length, 0);
    shim.dispose();
  }
  const { shim: shim2 } = makeShim({
    decodeAudioData: async () => ({ duration: -1, getChannelData: () => new Float32Array(1) }),
  });
  const ctx2 = new shim2.AudioContext();
  await assert.rejects(ctx2.decodeAudioData(new ArrayBuffer(8)), hasCode(CODES.DECODE_FAILED));
  shim2.dispose();

  const { shim: shim3 } = makeShim({
    decodeAudioData: async () => ({ duration: 0, sampleRate: 48000, numberOfChannels: 1 }),
  });
  const ctx3 = new shim3.AudioContext();
  const ok = await ctx3.decodeAudioData(new ArrayBuffer(8));
  assert.equal(ok.duration, 0);
  assert.equal(ok.length, 0);
  shim3.dispose();
});

// M602-F4c: plain decoder results whose wrap inputs are malformed — a
// non-positive/non-finite sampleRate, a string rate, or a finite duration
// whose frame count exceeds the wrap maximum — fail closed as DECODE_FAILED
// (promise + errorCallback) instead of leaking a raw RangeError from the
// Float32Array allocation. An absent sampleRate keeps the context-rate
// fallback and still wraps.
test('M602-F4c decoder results with bad wrap rates or huge durations reject as DECODE_FAILED', async () => {
  const badResults = [
    { duration: 1, sampleRate: -48000, numberOfChannels: 1 },
    { duration: 1, sampleRate: Number.POSITIVE_INFINITY, numberOfChannels: 1 },
    { duration: 1, sampleRate: Number.NaN, numberOfChannels: 1 },
    { duration: 1, sampleRate: 0, numberOfChannels: 1 },
    { duration: 1, sampleRate: '48000', numberOfChannels: 1 },
    { duration: 1e9, sampleRate: 48000, numberOfChannels: 1 },
  ];
  for (const result of badResults) {
    const { shim } = makeShim({ decodeAudioData: async () => result });
    const ctx = new shim.AudioContext();
    let callbackError = null;
    await assert.rejects(
      ctx.decodeAudioData(new ArrayBuffer(8), null, (err) => { callbackError = err; }),
      hasCode(CODES.DECODE_FAILED),
    );
    assert.equal(callbackError.code, CODES.DECODE_FAILED);
    assert.equal(ctx.getDecodes().length, 0);
    shim.dispose();
  }
  const { shim: shim2 } = makeShim({
    decodeAudioData: async () => ({ duration: 1, numberOfChannels: 1 }),
  });
  const ctx2 = new shim2.AudioContext();
  const ok = await ctx2.decodeAudioData(new ArrayBuffer(8));
  assert.equal(ok.sampleRate, 48000);
  assert.equal(ok.length, 48000);
  assert.equal(ok.duration, 1);
  shim2.dispose();
});

// M602-F4b: a buffer with negative duration is not buffer-like for
// BufferSource (mirrors the decode-side duration invariant). M805: the
// rejection happens at the buffer assignment with the same INVALID_STATE
// code start() used to report.
test('M602-F4b buffer source rejects a negative-duration buffer shape', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const src = ctx.createBufferSource();
  assert.throws(
    () => { src.buffer = { duration: -1, getChannelData: () => new Float32Array(1) }; src.start(0); },
    hasCode(CODES.INVALID_STATE),
  );
  shim.dispose();
});

// M602 perf guard: duplicate connects and diagnostics over a large graph
// stay linear (Set membership, no per-connect scan).
test('M602 perf: 2000 duplicate connects stay linear', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  const master = ctx.createGain();
  const started = process.cpuUsage();
  for (let i = 0; i < 2000; i += 1) {
    gain.connect(master);
    gain.connect(gain.gain);
  }
  const used = process.cpuUsage(started);
  const ms = (used.user + used.system) / 1000;
  assert.ok(ms < 500, 'duplicate connect loop took ' + ms + 'ms for 4000 calls');
  assert.equal(shim.diagnostics().paramEdgeCount, 1);
  shim.dispose();
});
