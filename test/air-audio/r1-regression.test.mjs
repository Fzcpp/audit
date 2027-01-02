import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudioShim } from '../../src/air-audio/shim.mjs';
import { AudioContextShim, AudioBufferShim } from '../../src/air-audio/audio.mjs';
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

// P2-1: installOn must verify wiring and fail closed on sealed windows.
test('P2-1 installOn throws INVALID_WINDOW when AudioContext cannot stick', () => {
  const { shim } = makeShim();
  const sealed = {};
  Object.defineProperty(sealed, 'AudioContext', {
    value: undefined, writable: false, configurable: false, enumerable: true,
  });
  assert.throws(() => shim.installOn(sealed), hasCode(CODES.INVALID_WINDOW));
  assert.equal(shim.diagnostics().installed, false);
  shim.dispose();

  const frozen = Object.freeze({});
  const shim2 = makeShim().shim;
  assert.throws(() => shim2.installOn(frozen), hasCode(CODES.INVALID_WINDOW));
  assert.equal(shim2.diagnostics().installed, false);
  shim2.dispose();
});

test('P2-1 installOn fails closed without defineProperty fallback on getter-only window (ADR-037)', () => {
  const { shim } = makeShim();
  const win = {};
  const getterFn = () => undefined;
  Object.defineProperty(win, 'AudioContext', {
    get: getterFn, configurable: true, enumerable: true,
  });
  assert.throws(() => shim.installOn(win), (err) => {
    assert.ok(hasCode(CODES.INVALID_WINDOW)(err));
    assert.ok(err.cause instanceof TypeError, 'original assignment TypeError preserved on cause');
    return true;
  });
  const desc = Object.getOwnPropertyDescriptor(win, 'AudioContext');
  assert.equal(desc.get, getterFn, 'original getter untouched (no defineProperty fallback)');
  assert.equal(win.AudioContext, undefined);
  assert.equal(shim.diagnostics().installed, false);
  shim.dispose();
});

// P2-2: explicit invalid options/arguments fail closed; ctx sampleRate honored.
test('P2-2 createAudioShim rejects invalid sampleRate, output and decodeAudioData', () => {
  assert.throws(() => createAudioShim({ sampleRate: -5 }), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => createAudioShim({ sampleRate: Number.NaN }), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => createAudioShim({ output: 'bad' }), hasCode(CODES.INVALID_OPTIONS));
  assert.throws(() => createAudioShim({ output: { sink: 'bad' } }), hasCode(CODES.INVALID_OPTIONS));
  assert.throws(() => createAudioShim({ decodeAudioData: 'bad' }), hasCode(CODES.INVALID_OPTIONS));
  assert.throws(() => createAudioShim({ now: 'bad' }), hasCode(CODES.INVALID_OPTIONS));
});

test('P2-2 new AudioContext({ sampleRate }) is honored and validated', () => {
  const { shim } = makeShim({ sampleRate: 48000 });
  const ctx = new shim.AudioContext({ sampleRate: 44100 });
  assert.equal(ctx.sampleRate, 44100);
  assert.throws(() => new shim.AudioContext({ sampleRate: -1 }), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => new shim.AudioContext('bad'), hasCode(CODES.INVALID_ARGUMENT));
  shim.dispose();
});

test('P2-2 AudioBufferShim rejects explicit invalid channels and sampleRate', () => {
  assert.throws(() => new AudioBufferShim({ numberOfChannels: 0 }), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => new AudioBufferShim({ numberOfChannels: 1.5 }), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => new AudioBufferShim({ sampleRate: -22050 }), hasCode(CODES.INVALID_ARGUMENT));
  const ok = new AudioBufferShim({});
  assert.equal(ok.numberOfChannels, 1);
  assert.equal(ok.sampleRate, 48000);
});

test('P2-2 cancelScheduledValues(undefined), createDelay(NaN) and createChannelMerger(0) reject', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  assert.throws(() => gain.gain.cancelScheduledValues(undefined), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => gain.gain.cancelScheduledValues(Number.NaN), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => ctx.createDelay(Number.NaN), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => ctx.createDelay(0), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => ctx.createChannelMerger(0), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => ctx.createChannelSplitter(0), hasCode(CODES.INVALID_ARGUMENT));
  assert.equal(ctx.createChannelMerger()._numberOfInputs, 1);
  assert.throws(() => new AudioContextShim({ sampleRate: -5 }), hasCode(CODES.INVALID_ARGUMENT));
  shim.dispose();
});

// P2-3: env.audioDecode predicate fixed; env methods called with env receiver.
test('P2-3 direct AudioContextShim uses env.audioDecode', async () => {
  const ctx = new AudioContextShim({
    env: { audioDecode: async () => ({ duration: 3, sampleRate: 48000 }) },
  });
  const buffer = await ctx.decodeAudioData(new ArrayBuffer(8));
  assert.equal(buffer.duration, 3);
  assert.equal(ctx.getDecodes()[0].via, 'injected');
});

test('P2-3 env decode methods are called with the env object as receiver', async () => {
  let receiver = null;
  const env = {
    tag: 'env-owner',
    async decodeAudioData(data, context) {
      receiver = this;
      assert.equal(this.tag, 'env-owner');
      return context.createBuffer(1, 480, 48000);
    },
  };
  const { shim } = makeShim({ env });
  const ctx = new shim.AudioContext();
  await ctx.decodeAudioData(new ArrayBuffer(8));
  assert.equal(receiver, env);
  shim.dispose();
});

// P2-4: decoder-returned buffers are not double-counted.
test('P2-4 decode via ctx.createBuffer counts exactly one buffer', async () => {
  const { shim } = makeShim({
    decodeAudioData: async (data, context) => context.createBuffer(1, 2400, 48000),
  });
  const ctx = new shim.AudioContext();
  const buffer = await ctx.decodeAudioData(new ArrayBuffer(1234));
  assert.equal(ctx._buffers.length, 1);
  assert.equal(ctx._buffers[0], buffer);
  assert.equal(shim.diagnostics().bufferCount, 1);
  shim.dispose();
});

// P2-5: scheduled setters update value; exponential/negative validation.
test('P2-5 setValueAtTime updates value so a later exponentialRamp succeeds', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  gain.gain.value = 0;
  gain.gain.setValueAtTime(0.5, 0);
  assert.equal(gain.gain.value, 0.5);
  gain.gain.exponentialRampToValueAtTime(1, 1);
  assert.equal(gain.gain.value, 1);
  gain.gain.setTargetAtTime(0.25, 1, 0.1);
  assert.equal(gain.gain.value, 0.25);
  gain.gain.linearRampToValueAtTime(0.75, 2);
  assert.equal(gain.gain.value, 0.75);
  shim.dispose();
});

test('P2-5 negative exponential targets and negative times are rejected', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  assert.throws(() => gain.gain.exponentialRampToValueAtTime(-5, 1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => gain.gain.setValueAtTime(1, -5), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => gain.gain.linearRampToValueAtTime(1, -1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => gain.gain.setTargetAtTime(1, -1, 0.1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => gain.gain.cancelScheduledValues(-1), hasCode(CODES.INVALID_ARGUMENT));
  shim.dispose();
});

// P2-6: closed-context guards, cross-context rejection, teardown sink notices.
test('P2-6 start/stop/connect/disconnect throw on a closed context', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const osc = ctx.createOscillator();
  const src = ctx.createBufferSource();
  src.buffer = ctx.createBuffer(1, 10, 48000);
  const gain = ctx.createGain();
  await ctx.close();
  assert.throws(() => osc.start(0), hasCode(CODES.CLOSED));
  assert.throws(() => src.start(0), hasCode(CODES.CLOSED));
  assert.throws(() => gain.connect(ctx.destination), hasCode(CODES.CLOSED));
  assert.throws(() => gain.disconnect(), hasCode(CODES.CLOSED));

  const ctx2 = new shim.AudioContext();
  const osc2 = ctx2.createOscillator();
  osc2.start(0);
  await ctx2.close();
  assert.throws(() => osc2.stop(0), hasCode(CODES.CLOSED));
  shim.dispose();
});

test('P2-6 cross-context connect is rejected', () => {
  const { shim } = makeShim();
  const a = new shim.AudioContext();
  const b = new shim.AudioContext();
  const gainA = a.createGain();
  assert.throws(() => gainA.connect(b.destination), hasCode(CODES.INVALID_NODE));
  const gainB = b.createGain();
  assert.throws(() => gainB.connect(gainA), hasCode(CODES.INVALID_NODE));
  shim.dispose();
});

test('P2-6 close() cleans peer _inputs and notifies sink onDisconnect', async () => {
  const disconnects = [];
  const sink = {
    onDisconnect(src, dest) { disconnects.push([src.kind, dest ? dest.kind : null]); },
  };
  const { shim } = makeShim({ output: { sink } });
  const a = new shim.AudioContext();
  const b = new shim.AudioContext();
  const gainA = a.createGain();
  gainA.connect(a.destination);
  assert.equal(a.destination.getInputs().length, 1);
  await a.close();
  assert.equal(a.destination.getInputs().length, 0);
  assert.deepEqual(disconnects, [['gain', 'destination']]);

  const ctx = new shim.AudioContext();
  const g = ctx.createGain();
  g.connect(ctx.destination);
  await ctx.close();
  assert.deepEqual(ctx.destination.getInputs(), []);
  assert.ok(disconnects.length >= 2);
  shim.dispose();
});

test('P2-6 dispose() notifies sink onDisconnect and cleans peer inputs', () => {
  let disconnectCalls = 0;
  const sink = {
    onDisconnect() { disconnectCalls += 1; },
  };
  const { shim } = makeShim({ output: { sink } });
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  gain.connect(ctx.destination);
  shim.dispose();
  assert.ok(disconnectCalls >= 1);
  assert.deepEqual(ctx.destination.getInputs(), []);
  assert.deepEqual(gain.getConnections(), []);
});

// P2-7: AudioParam automation is forwarded to the sink; sink exceptions are recorded (ADR-037).
test('P2-7 sink onParam and onParamEvent mirror param automation', () => {
  const paramEvents = [];
  const paramEventCalls = [];
  const sink = {
    onParam(event) { paramEvents.push(event); },
    onParamEvent(event) { paramEventCalls.push(event); throw new Error('sink boom'); },
  };
  const { shim } = makeShim({ output: { sink } });
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  gain.gain.value = 0.5;
  gain.gain.setTargetAtTime(0, 0, 0.04);
  gain.gain.setValueAtTime(0.25, 1);
  assert.equal(paramEvents.length, 3);
  assert.equal(paramEventCalls.length, 3);
  assert.equal(paramEvents[0].type, 'set-value');
  assert.equal(paramEvents[0].node, gain);
  assert.equal(paramEvents[0].param, 'gain');
  assert.equal(paramEvents[1].type, 'setTargetAtTime');
  assert.equal(paramEvents[2].value, 0.25);
  assert.equal(gain.gain.value, 0.25);
  const errs = ctx.getAudioErrors().filter((e) => e.operation === 'param');
  assert.equal(errs.length, 3, 'each throwing sink onParamEvent records a structured param error');
  assert.ok(errs.every((e) => e.code === CODES.INVALID_LIFECYCLE && /sink boom/.test(e.message)));
  shim.dispose();
});
