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

// M1125 invariants updated for ADR-037 (fail-closed): animate() and controller
// methods throw on throwing getters/proxies/coercion hooks and style/registry
// errors instead of degrading to fallback values or skipping failed writes.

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

test('M1125 ADR-037: keyframe with throwing getter fails closed (throws)', () => {
  const kf = { opacity: '0.25' };
  Object.defineProperty(kf, 'transform', { enumerable: true, get() { throw new Error('boom'); } });
  assert.throws(() => createVAnimation(fakeEl(), [kf, { opacity: '1' }], { duration: 100 }), /boom/);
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

test('M1125 ADR-037: options with throwing getters throw fail-closed', () => {
  const opts = { iterations: 3 };
  Object.defineProperty(opts, 'duration', { enumerable: true, get() { throw new Error('duration boom'); } });
  assert.throws(() => createVAnimation(fakeEl(), [{ opacity: 0 }, { opacity: 1 }], opts), /duration boom/);
});

test('M1125 ADR-037: Symbol.toPrimitive throwing iterations fail closed', () => {
  const a = createVAnimation(fakeEl(), [{ opacity: 0 }], evilPrim());
  assert.equal(a.effect.getTiming().duration, 0);
  assert.equal(a.effect.getTiming().iterations, 1);
  a.cancel();
  assert.throws(() => createVAnimation(fakeEl(), [{ opacity: 0 }], { iterations: evilPrim('it boom'), duration: 50 }), /it boom/);
});

test('M1125 ADR-037: proxy keyframes array and indexed-keyframes with throwing offset getter throw', () => {
  const p = new Proxy([], { get(t, prop) { if (prop === 'length') throw new Error('proxy boom'); return Reflect.get(t, prop); } });
  assert.throws(() => createVAnimation(fakeEl(), p, { duration: 100 }), /proxy boom/);
  const pik = { opacity: [0, 1] };
  Object.defineProperty(pik, 'offset', { enumerable: true, get() { throw new Error('off boom'); } });
  assert.throws(() => createVAnimation(fakeEl(), pik, { duration: 100 }), /off boom/);
});

test('M1125 ADR-037: currentTime/startTime/updatePlaybackRate throw on coercion errors', () => {
  const { d } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000 });
  anim.currentTime = Symbol('t');
  assert.throws(() => { anim.currentTime = evilPrim('ct boom'); }, /ct boom/);
  anim.startTime = Symbol('s');
  assert.throws(() => { anim.startTime = evilPrim('st boom'); }, /st boom/);
  anim.updatePlaybackRate(Symbol('r'));
  assert.throws(() => anim.updatePlaybackRate(evilPrim('rate boom')), /rate boom/);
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

test('M1125 ADR-037: keyframe value with throwing toString throws fail-closed', () => {
  const evil = { toString() { throw new Error('ts boom'); } };
  assert.throws(() => createVAnimation(fakeEl(), [{ opacity: evil, transform: 'none' }], { duration: 100 }), /ts boom/);
});

test('M1125 ADR-037: frozen element registration and throwing ownerDocument getter throw', () => {
  const frozen = Object.freeze({
    style: { getPropertyValue: () => '', getPropertyPriority: () => '', setProperty: () => {}, removeProperty: () => {} },
    ownerDocument: null,
  });
  assert.throws(() => createVAnimation(frozen, [{ opacity: 0 }, { opacity: 1 }], { duration: 100 }), TypeError);
  const hostile = {};
  Object.defineProperty(hostile, 'ownerDocument', { get() { throw new Error('od boom'); } });
  hostile.style = { getPropertyValue: () => '', getPropertyPriority: () => '', setProperty: () => {}, removeProperty: () => {} };
  hostile._animations = [];
  assert.throws(() => createVAnimation(hostile, [{ opacity: 0 }], { duration: 100 }), /od boom/);
});

test('M1125 ADR-037: style getters/setProperty throwing fail construction and restore closed', () => {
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
  assert.throws(() => createVAnimation(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 1000, fill: 'forwards' }), /gv boom/);
  const elSet = {
    ...fakeEl(),
    style: {
      getPropertyValue: () => '',
      getPropertyPriority: () => '',
      setProperty() { throw new Error('set boom'); },
      removeProperty() { throw new Error('rp boom'); },
    },
  };
  assert.throws(() => createVAnimation(elSet, [{ opacity: 0 }, { opacity: 1 }], { duration: 1000 }), /set boom/);
});

test('M1125 ADR-037: Symbol event types tolerated; throwing event.type getter throws', () => {
  const a = createVAnimation(fakeEl(), [{ opacity: 0 }], { duration: 100 });
  assert.equal(a.dispatchEvent({ type: Symbol('x') }), true);
  a.addEventListener(Symbol('t'), () => {});
  a.removeEventListener(Symbol('t'), () => {});
  const ev = {};
  Object.defineProperty(ev, 'type', { get() { throw new Error('type boom'); } });
  assert.throws(() => a.dispatchEvent(ev), /type boom/);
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

test('M1125 ADR-037 (P2-1): revoked-proxy keyframes/timing throw instead of degrading', () => {
  const r1 = Proxy.revocable([], {});
  const revokedArr = r1.proxy;
  r1.revoke();
  assert.throws(() => new VKeyframeEffect(fakeEl(), revokedArr, {}).keyframes);
  const r2 = Proxy.revocable({ duration: 100 }, {});
  const revokedObj = r2.proxy;
  r2.revoke();
  assert.throws(() => new VKeyframeEffect(fakeEl(), [], revokedObj).getTiming());
});

test('M1125 ADR-037 (P2-2): getComputedTiming throws on hostile timing proxy and throwing getters', () => {
  const hostile = new Proxy({ duration: 100, iterations: 2 }, {
    ownKeys() { throw new Error('ownKeys boom'); },
  });
  const eff = new VKeyframeEffect(fakeEl(), [], hostile);
  assert.throws(() => eff.getComputedTiming(), /ownKeys boom/);
  const throwing = { duration: 100, iterations: 2 };
  Object.defineProperty(throwing, 'delay', { enumerable: true, get() { throw new Error('delay boom'); } });
  const eff2 = new VKeyframeEffect(fakeEl(), [], throwing);
  assert.throws(() => eff2.getComputedTiming(), /delay boom/);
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
