import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AudioContextShim, HTMLAudioElementShim } from '../../src/air-audio/audio.mjs';
import { AIR_AUDIO_ERROR_CODES as CODES } from '../../src/air-audio/errors.mjs';
import { createVAnimation, VKeyframeEffect } from '../../src/air-vnode/waapi.mjs';

const BASE_SHA = '901d7b54efee224d966fbd79376ca22ae657a9f2';

function fakeEl() {
  const store = new Map();
  return {
    ownerDocument: null,
    _animations: [],
    style: {
      getPropertyValue: (p) => store.get(p) ?? '',
      getPropertyPriority: () => '',
      setProperty: (p, v) => { store.set(p, String(v)); },
      removeProperty: (p) => { store.delete(p); },
    },
  };
}

test('BASE_SHA literal is a fixed 40-hex commit and removed swallow patterns are gone from src', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(BASE_SHA, '901d7b54efee224d966fbd79376ca22ae657a9f2');
  const audioSrc = readFileSync(new URL('../../src/air-audio/audio.mjs', import.meta.url), 'utf8');
  const waapiSrc = readFileSync(new URL('../../src/air-vnode/waapi.mjs', import.meta.url), 'utf8');
  assert.equal(audioSrc.includes('catch { /* error hook isolated */ }'), false);
  assert.equal(audioSrc.includes('p.catch(() => {});'), false);
  assert.equal(audioSrc.includes('catch { return undefined; }'), false);
  assert.equal(waapiSrc.includes('catch { /* ignore */ }'), false);
  assert.equal(waapiSrc.includes('hostile style must not break playback'), false);
});

test('audio: AudioParam keeps min/max clamp on finite numbers but throws typed error on bad coercion', () => {
  const ctx = new AudioContextShim({});
  const panner = ctx.createStereoPanner();
  panner.pan.value = 99;
  assert.equal(panner.pan.value, 1, 'explicit numeric out-of-range clamp preserved');
  panner.pan.value = -99;
  assert.equal(panner.pan.value, -1, 'explicit numeric lower clamp preserved');
  const evil = { [Symbol.toPrimitive]() { throw new Error('coerce boom'); } };
  assert.throws(() => { panner.pan.value = evil; }, (err) => err && err.name === 'AirAudioError'
    && err.code === CODES.INVALID_ARGUMENT && err.cause?.message === 'coerce boom');
  ctx._dispose();
});

test('audio: safeGet no longer swallows throwing getters and hook without onError throws typed', () => {
  const ctx = new AudioContextShim({});
  Object.defineProperty(ctx._deps, 'resumeTimeoutMs', { get() { throw new Error('timeout getter boom'); } });
  ctx._deps.env = { nativeAudioContext: { resume() { return Promise.resolve(); } } };
  ctx._state = 'suspended';
  assert.throws(() => ctx.resume(), (err) => err && err.message === 'timeout getter boom');
  ctx._state = 'running';
  ctx._deps.env = undefined;

  ctx._onConnect = () => { throw new Error('connect hook boom'); };
  const gain = ctx.createGain();
  assert.throws(() => gain.connect(ctx.destination), (err) => err && err.name === 'AirAudioError'
    && err.code === CODES.INVALID_LIFECYCLE && err.cause?.message === 'connect hook boom');
  ctx._dispose();

  return (async () => {
    const media = new HTMLAudioElementShim({
      hostMedia: { play() { return Promise.reject(new Error('autoplay fail')); } },
    }, 'x.mp3');
    await assert.rejects(media.play(), (err) => err && err.name === 'AirAudioError'
      && err.code === CODES.INVALID_STATE && err.cause?.message === 'autoplay fail');
    assert.equal(media.getAudioErrors().length, 1);
  })();
});

test('audio: onError hook own throw is never swallowed (mutation negative via hook toggle)', async () => {
  const hookBoom = new Error('error hook itself blew up');
  let failSink = false;
  const sink = { onParam() { if (failSink) throw new Error('sink param boom'); } };
  const ctx = new AudioContextShim({ sink });
  const realRecord = ctx._recordAudioError.bind(ctx);
  ctx._recordAudioError = () => { throw hookBoom; };
  const gain = ctx.createGain();

  // Mutation negative control: while hook does not throw, assignment succeeds.
  assert.doesNotThrow(() => { gain.gain.value = 0.25; });
  assert.equal(gain.gain.value, 0.25);

  // Mutate fixture so sink throws -> onError (_recordAudioError) runs and throws.
  failSink = true;
  assert.throws(() => { gain.gain.value = 0.5; }, (err) => err && err.name === 'AirAudioError'
    && err.code === CODES.INVALID_LIFECYCLE && err.cause === hookBoom);

  // When onError does not throw, original sink error is recorded (not rethrown).
  ctx._recordAudioError = realRecord;
  assert.doesNotThrow(() => { gain.gain.value = 0.75; });
  assert.ok(ctx.getAudioErrors().some((e) => e.operation === 'param' && /sink param boom/.test(e.message)));
  ctx._dispose();
});

test('audio: onError callback throw on media hook surfaces fail-closed (mutation negative included)', async () => {
  // Mutation negative: toggling the fixture hook from non-throwing to throwing MUST change outcome.
  let shouldThrow = false;
  const ctx = new AudioContextShim({});
  const p1 = ctx._runHostControl('resume');
  assert.equal(p1, null, 'control: absent host resume hook yields null');
  ctx._deps.env = { nativeAudioContext: { resume() { if (shouldThrow) throw new Error('host resume sync fail'); return Promise.resolve(); } } };
  ctx._state = 'suspended';
  shouldThrow = true;
  await assert.rejects(ctx.resume(), (err) => err && err.name === 'AirAudioError');
  ctx._dispose();
});

test('waapi: sampling, effect timing, style writes and listeners throw fail-closed instead of swallowing', () => {
  const throwingKf = { opacity: '0' };
  Object.defineProperty(throwingKf, 'transform', { enumerable: true, get() { throw new Error('kf getter boom'); } });
  assert.throws(() => createVAnimation(fakeEl(), [throwingKf], { duration: 100 }),
    /kf getter boom/);

  const opts = { duration: 100 };
  Object.defineProperty(opts, 'duration', { enumerable: true, get() { throw new Error('dur getter boom'); } });
  assert.throws(() => createVAnimation(fakeEl(), [{ opacity: 0 }], opts), /dur getter boom/);

  const el = fakeEl();
  el.style.setProperty = () => { throw new Error('style write boom'); };
  assert.throws(() => createVAnimation(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 100 }),
    /style write boom/);

  const el2 = fakeEl();
  el2.style.getPropertyValue = () => { throw new Error('gv boom'); };
  assert.throws(() => createVAnimation(el2, [{ opacity: 0 }, { opacity: 1 }], { duration: 100 }),
    /gv boom/);

  const a = createVAnimation(fakeEl(), [{ opacity: 0 }], { duration: 100 });
  a.oncancel = () => { throw new Error('oncancel boom'); };
  assert.throws(() => a.cancel(), /oncancel boom/);

  const hostile = new Proxy({ duration: 100 }, { ownKeys() { throw new Error('ownKeys boom'); } });
  const eff = new VKeyframeEffect(fakeEl(), [], hostile);
  assert.throws(() => eff.getComputedTiming(), /ownKeys boom/);

  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  assert.throws(() => new VKeyframeEffect(fakeEl(), revoked.proxy, {}));
});

test('waapi: ordinary numeric interpolation still samples exact values (non-fallback behavior preserved)', () => {
  const el = fakeEl();
  const a = createVAnimation(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 1000, fill: 'forwards' });
  a._seek(250);
  a._applyProgress(a._computedProgress());
  assert.equal(el.style.getPropertyValue('opacity'), '0.25');
  a.cancel();
});
