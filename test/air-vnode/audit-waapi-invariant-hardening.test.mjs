import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createVAnimation, VKeyframeEffect, VAnimation } from '../../src/air-vnode/waapi.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const v5CoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const v5InlineAdapter = createInlineCoreAdapter({ exports: v5CoreInstance.exports, memory: v5CoreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(v5InlineAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

// M1125: waapi invariant hardening. animate() must never throw for hostile
// inputs (games call it without try/catch); fallbacks are duration 0,
// iterations 1, playbackRate 1, currentTime unchanged, style writes skipped.

function docWithClock(start = 1000) {
  const d = createVirtualDocument();
  let now = start;
  d.setAnimationClock(() => now);
  return { d, advance(ms) { now += ms; }, now: () => now };
}
function fakeEl() {
  const store = new Map();
  const style = {
    getPropertyValue: (p) => store.get(p) ?? '',
    getPropertyPriority: () => '',
    setProperty: (p, v) => { store.set(p, String(v)); },
    removeProperty: (p) => { store.delete(p); },
  };
  return { style, ownerDocument: null, _animations: [] };
}
function evilPrim(msg = 'prim boom') {
  return { [Symbol.toPrimitive]() { throw new Error(msg); }, valueOf() { throw new Error(msg); }, toString() { throw new Error(msg); } };
}

test('M1125 invariant: keyframe with throwing getter degrades, other props survive', () => {
  const kf = { opacity: '0.25' };
  Object.defineProperty(kf, 'transform', { enumerable: true, get() { throw new Error('boom'); } });
  const a = createVAnimation(fakeEl(), [kf, { opacity: '1' }], { duration: 100 });
  assert.equal(a.effect.keyframes[0].opacity, '0.25');
  assert.equal(a.effect.keyframes.length, 2);
  a.cancel();
});

test('M1125 invariant: Symbol keyframe value is skipped, Symbol keyframes arg is empty', () => {
  const a = createVAnimation(fakeEl(), [{ opacity: Symbol('x'), transform: 'none' }], { duration: 100 });
  assert.equal(a.effect.keyframes[0].opacity, undefined);
  assert.equal(a.effect.keyframes[0].transform, 'none');
  a.cancel();
  const b = createVAnimation(fakeEl(), Symbol('k'), { duration: 100 });
  assert.deepEqual(b.effect.keyframes, []);
  b.cancel();
});

test('M1125 invariant: options with throwing getters fall back per-field', () => {
  const opts = { iterations: 3 };
  for (const k of ['duration', 'delay', 'playbackRate', 'endDelay', 'iterationStart']) {
    Object.defineProperty(opts, k, { enumerable: true, get() { throw new Error(k + ' boom'); } });
  }
  Object.defineProperty(opts, 'direction', { enumerable: true, get() { throw new Error('dir boom'); } });
  Object.defineProperty(opts, 'fill', { enumerable: true, get() { throw new Error('fill boom'); } });
  const a = createVAnimation(fakeEl(), [{ opacity: 0 }, { opacity: 1 }], opts);
  const t = a.effect.getTiming();
  assert.equal(t.duration, 0);
  assert.equal(t.delay, 0);
  assert.equal(t.iterations, 3, 'neighboring valid field preserved');
  assert.equal(t.direction, 'normal');
  assert.equal(t.fill, 'none');
  assert.equal(a.playbackRate, 1);
  a.cancel();
});

test('M1125 invariant: evil Symbol.toPrimitive options/iterations do not throw', () => {
  const a = createVAnimation(fakeEl(), [{ opacity: 0 }], evilPrim());
  assert.equal(a.effect.getTiming().duration, 0);
  assert.equal(a.effect.getTiming().iterations, 1);
  a.cancel();
  const b = createVAnimation(fakeEl(), [{ opacity: 0 }], { iterations: evilPrim('it boom'), duration: 50 });
  assert.equal(b.effect.getTiming().iterations, 1);
  assert.equal(b.effect.getTiming().duration, 50);
  b.cancel();
});

test('M1125 invariant: proxy keyframes array and indexed-keyframes with throwing offset getter', () => {
  const p = new Proxy([], { get(t, prop) { if (prop === 'filter' || prop === 'length') throw new Error('proxy boom'); return Reflect.get(t, prop); } });
  const a = createVAnimation(fakeEl(), p, { duration: 100 });
  assert.ok(Array.isArray(a.effect.keyframes));
  a.cancel();
  const pik = { opacity: [0, 1] };
  Object.defineProperty(pik, 'offset', { enumerable: true, get() { throw new Error('off boom'); } });
  const b = createVAnimation(fakeEl(), pik, { duration: 100 });
  assert.equal(b.effect.keyframes.length, 2, 'indexed keyframes still expand without offset');
  b.cancel();
});

test('M1125 invariant: currentTime/startTime/updatePlaybackRate reject Symbol & evil values silently', () => {
  const { d } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000 });
  const before = anim.currentTime;
  anim.currentTime = Symbol('t');
  anim.currentTime = evilPrim('ct boom');
  anim.currentTime = NaN;
  assert.equal(anim.currentTime, before);
  anim.startTime = Symbol('s');
  anim.startTime = evilPrim('st boom');
  assert.equal(anim.playState, 'running');
  anim.updatePlaybackRate(Symbol('r'));
  anim.updatePlaybackRate(evilPrim('rate boom'));
  assert.equal(anim.playbackRate, 1);
  anim.cancel();
});

test('M1125 invariant: NaN/Infinity numeric keyframe values become empty, offsets clamp to endpoints', () => {
  const a = createVAnimation(fakeEl(), [
    { opacity: NaN, offset: NaN },
    { opacity: Infinity, offset: Infinity },
  ], { duration: 100 });
  assert.equal(a.effect.keyframes[0].opacity, '');
  assert.equal(a.effect.keyframes[1].opacity, '');
  assert.equal(a.effect.keyframes[0].offset, 0, 'unparseable offset redistributes to start');
  assert.equal(a.effect.keyframes[1].offset, 1, 'unparseable offset redistributes to end');
  a.cancel();
});

test('M1125 invariant: BigInt and -0 timing/values normalize without throwing', () => {
  const a = createVAnimation(fakeEl(), [{ opacity: 0n }, { opacity: 1n }], { duration: 250n, iterations: 2n });
  assert.equal(a.effect.getTiming().duration, 250);
  assert.equal(a.effect.getTiming().iterations, 2);
  assert.equal(a.effect.keyframes[0].opacity, '0');
  a.cancel();
  const b = createVAnimation(fakeEl(), [{ opacity: -0 }], { duration: -0 });
  assert.equal(Object.is(b.effect.getTiming().duration, -0), false);
  assert.equal(b.effect.keyframes[0].opacity, '0');
  b.cancel();
});

test('M1125 invariant: negative string duration clamps to 0; huge string seconds overflow falls back to 0', () => {
  const a = createVAnimation(fakeEl(), [{ opacity: 0 }, { opacity: 1 }], { duration: '-5s', endDelay: '-2s' });
  assert.equal(a.effect.getTiming().duration, 0);
  assert.equal(a.effect.getTiming().endDelay, 0);
  a.cancel();
  const b = createVAnimation(fakeEl(), [{ opacity: 0 }], { duration: '1e999s' });
  assert.equal(Number.isFinite(b.effect.getTiming().duration), true);
  b.cancel();
});

test('M1125 invariant: keyframe value with throwing toString degrades to empty string', () => {
  const evil = { toString() { throw new Error('ts boom'); } };
  const a = createVAnimation(fakeEl(), [{ opacity: evil, transform: 'none' }], { duration: 100 });
  assert.equal(a.effect.keyframes[0].opacity, '');
  assert.equal(a.effect.keyframes[0].transform, 'none');
  a.cancel();
});

test('M1125 invariant: frozen element and throwing ownerDocument getter still animate', () => {
  const frozen = Object.freeze({
    style: { getPropertyValue: () => '', getPropertyPriority: () => '', setProperty: () => {}, removeProperty: () => {} },
    ownerDocument: null,
  });
  const a = createVAnimation(frozen, [{ opacity: 0 }, { opacity: 1 }], { duration: 100 });
  assert.equal(a.playState, 'running');
  a.cancel();
  const hostile = {};
  Object.defineProperty(hostile, 'ownerDocument', { get() { throw new Error('od boom'); } });
  hostile.style = { getPropertyValue: () => '', getPropertyPriority: () => '', setProperty: () => {}, removeProperty: () => {} };
  hostile._animations = [];
  const b = createVAnimation(hostile, [{ opacity: 0 }], { duration: 100 });
  b.cancel();
  assert.equal(b.playState, 'idle');
});

test('M1125 invariant: hostile style whose setProperty/getters throw never breaks construction, tick, cancel, commitStyles', async () => {
  const el = {
    ownerDocument: null,
    _animations: [],
    style: {
      getPropertyValue() { throw new Error('gv boom'); },
      getPropertyPriority() { throw new Error('gp boom'); },
      setProperty() { throw new Error('set boom'); },
      removeProperty() { throw new Error('rp boom'); },
    },
  };
  const a = createVAnimation(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 1000, fill: 'forwards' });
  assert.ok(a);
  a.commitStyles();
  assert.equal(a.playState, 'idle');
  const b = createVAnimation(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 1000 });
  b.finish();
  assert.equal(b.playState, 'finished');
  b.cancel();
  assert.equal(b.playState, 'idle');
  await b.finished.catch(() => {});
});

test('M1125 invariant: dispatchEvent/addEventListener/removeEventListener tolerate Symbol types and throwing getters', () => {
  const a = createVAnimation(fakeEl(), [{ opacity: 0 }], { duration: 100 });
  assert.equal(a.dispatchEvent({ type: Symbol('x') }), true);
  a.addEventListener(Symbol('t'), () => {});
  a.removeEventListener(Symbol('t'), () => {});
  const ev = {};
  Object.defineProperty(ev, 'type', { get() { throw new Error('type boom'); } });
  assert.equal(a.dispatchEvent(ev), true);
  a.cancel();
});

test('M1125 invariant: VKeyframeEffect with undefined keyframes/timing is inert, getters never throw', () => {
  const eff = new VKeyframeEffect(fakeEl(), undefined, undefined);
  assert.deepEqual(eff.keyframes, []);
  assert.equal(eff.getTiming().duration, 0);
  const ct = eff.getComputedTiming();
  assert.equal(ct.endTime, 0);
  assert.equal(ct.localTime, null);
  const eff2 = new VKeyframeEffect(fakeEl(), null, null);
  assert.deepEqual(eff2.keyframes, []);
  assert.equal(typeof eff2.getComputedTiming().progress, 'object'); // null, typeof null === 'object'
});

test('M1125 invariant: getComputedTiming activeDuration is null on overflow, endTime null', () => {
  const a = createVAnimation(fakeEl(), [{ opacity: 0 }], { duration: Number.MAX_VALUE, iterations: 10 });
  const ct = a.effect.getComputedTiming();
  assert.equal(ct.activeDuration, null);
  assert.equal(ct.endTime, null);
  a.cancel();
});

test('M1125 invariant: function-valued element target is accepted (typeof function)', () => {
  function fn() {}
  fn.style = fakeEl().style;
  fn.ownerDocument = null;
  const a = createVAnimation(fn, [{ opacity: 0 }], { duration: 100 });
  assert.equal(a.playState, 'running');
  a.cancel();
  assert.throws(() => createVAnimation(null, [], {}), TypeError);
  assert.throws(() => createVAnimation(42, [], {}), TypeError);
  assert.throws(() => createVAnimation('div', [], {}), TypeError);
});

test('M1125 invariant (P2-1): revoked-proxy keyframes/timing in VKeyframeEffect constructor degrade to empty/defaults', () => {
  const r1 = Proxy.revocable([], {});
  const revokedArr = r1.proxy;
  r1.revoke();
  const eff = new VKeyframeEffect(fakeEl(), revokedArr, {});
  assert.deepEqual(eff.keyframes, []);
  assert.deepEqual(eff.getTiming(), {});
  const r2 = Proxy.revocable({}, {});
  const revokedObj = r2.proxy;
  r2.revoke();
  const eff2 = new VKeyframeEffect(fakeEl(), revokedObj, revokedObj);
  assert.deepEqual(eff2.keyframes, []);
  const ct = eff2.getComputedTiming();
  assert.equal(ct.localTime, null);
  assert.equal(ct.endTime, null);
});

test('M1125 invariant (P2-2): getComputedTiming survives hostile timing proxy and throwing getters', () => {
  const hostile = new Proxy({ duration: 100, iterations: 2 }, {
    ownKeys() { throw new Error('ownKeys boom'); },
  });
  const eff = new VKeyframeEffect(fakeEl(), [], hostile);
  const ct = eff.getComputedTiming();
  assert.equal(ct.activeDuration, 200);
  assert.equal(ct.localTime, null);
  const throwing = { duration: 100, iterations: 2 };
  Object.defineProperty(throwing, 'delay', { enumerable: true, get() { throw new Error('delay boom'); } });
  const eff2 = new VKeyframeEffect(fakeEl(), [], throwing);
  const ct2 = eff2.getComputedTiming();
  assert.equal(ct2.duration, 100, 'sibling field preserved when delay getter throws');
  assert.equal(ct2.iterations, 2);
  assert.equal(ct2.activeDuration, 200);
  assert.equal(ct2.endTime, null, 'throwing delay degrades endTime to null');
});

test('M1125 invariant: valid ordinary behavior preserved end-to-end via document', () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  el.style.opacity = '0.5';
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000, iterations: 'Infinity', easing: 'ease' });
  assert.equal(anim.effect.getTiming().iterations, Infinity);
  advance(500);
  d.tickAnimations();
  assert.equal(el.style.opacity, '0.5', 'midpoint interpolation value coincides with base; tick applied');
  const timed = anim.effect.getComputedTiming();
  assert.equal(timed.progress, 0.5);
  anim.cancel();
  assert.equal(el.style.opacity, '0.5');
  assert.ok(anim instanceof VAnimation);
});
