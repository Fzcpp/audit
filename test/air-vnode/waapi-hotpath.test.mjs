import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createVAnimation } from '../../src/air-vnode/waapi.mjs';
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

// HOT13: waapi hotpath optimizations — numeric-token cache, numeric-shorthand
// timing memo, and keyframe normalization allocation reduction must keep
// observable behavior identical and must not let callers poison caches.

function docWithClock(start = 1000) {
  const d = createVirtualDocument();
  let now = start;
  d.setAnimationClock(() => now);
  return { d, advance(ms) { now += ms; } };
}

function fakeEl() {
  const store = new Map();
  const style = {
    getPropertyValue: (p) => store.get(p) ?? '',
    getPropertyPriority: () => '',
    setProperty: (p, v) => { store.set(p, String(v)); },
    removeProperty: (p) => { store.delete(p); },
  };
  return { style, getPropertyValue: (p) => store.get(p) ?? '', ownerDocument: null, _animations: [] };
}

function readProp(el, prop) {
  const s = el.style;
  if (typeof s.getPropertyValue === 'function') return s.getPropertyValue(prop);
  return s[prop];
}

test('HOT13: numeric shorthand timing is memoized and tolerated mutations of returned copies', () => {
  const a = createVAnimation(fakeEl(), [{ opacity: 0 }, { opacity: 1 }], 1000);
  assert.equal(a.effect.getTiming().duration, 1000);
  assert.equal(a.effect.getTiming().delay, 0);
  assert.equal(a.effect.getTiming().fill, 'none');
  const ta = a.effect.getTiming();
  ta.duration = 1;
  ta.endDelay = 999;
  ta.fill = 'forwards';
  ta.iterations = 7;
  ta.playbackRate = 0;
  ta.direction = 'reverse';
  assert.equal(a.effect.getTiming().duration, 1000);
  const b = createVAnimation(fakeEl(), [{ opacity: 0 }, { opacity: 1 }], 1000);
  const tb = b.effect.getTiming();
  assert.equal(tb.duration, 1000);
  assert.equal(tb.endDelay, 0);
  assert.equal(tb.fill, 'none');
  assert.equal(tb.iterations, 1);
  assert.equal(tb.playbackRate, 1);
  assert.equal(tb.direction, 'normal');
  assert.notEqual(ta, a.effect.getTiming());
  assert.notEqual(a.effect.getTiming(), b.effect.getTiming());
  a.cancel();
  b.cancel();
});

test('HOT13: shorthand timing edge values normalize like the object form', () => {
  const neg = createVAnimation(fakeEl(), [], -50);
  assert.equal(neg.effect.getTiming().duration, 0);
  const nan = createVAnimation(fakeEl(), [], NaN);
  assert.equal(nan.effect.getTiming().duration, 0);
  const obj = createVAnimation(fakeEl(), [], { duration: 0 });
  assert.deepEqual(nan.effect.getTiming(), obj.effect.getTiming());
  const two = createVAnimation(fakeEl(), [], 250);
  assert.equal(two.effect.getTiming().duration, 250);
  const u = createVAnimation(fakeEl(), [], undefined);
  assert.equal(u.effect.getTiming().duration, 0);
  neg.cancel();
  nan.cancel();
  obj.cancel();
  two.cancel();
  u.cancel();
});

test('HOT13: object timing options are re-read on each animate (no identity memo)', () => {
  const opts = { duration: 1000, iterations: 1, fill: 'none' };
  const a = createVAnimation(fakeEl(), [{ opacity: 0 }], opts);
  assert.equal(a.effect.getTiming().duration, 1000);
  opts.duration = 250;
  opts.iterations = 3;
  opts.fill = 'forwards';
  const b = createVAnimation(fakeEl(), [{ opacity: 0 }], opts);
  assert.equal(b.effect.getTiming().duration, 250);
  assert.equal(b.effect.getTiming().iterations, 3);
  assert.equal(b.effect.getTiming().fill, 'forwards');
  assert.equal(a.effect.getTiming().duration, 1000);
  assert.equal(a.effect.getTiming().iterations, 1);
  assert.equal(a.effect.getTiming().fill, 'none');
  a.cancel();
  b.cancel();
});

test('HOT13: keyframe normalization semantics preserved and copies survive mutation', () => {
  const input = [
    { opacity: 0.25, transform: ' translateX(10px) ', zIndex: Infinity, color: null, width: undefined, height: Symbol('h'), offset: 2, easing: 'ease', composite: 'add' },
    { opacity: ' 0.75 ' },
  ];
  const a = createVAnimation(fakeEl(), input, { duration: 100 });
  const kf = a.effect.keyframes;
  assert.equal(kf[0].opacity, '0.25');
  assert.equal(kf[0].transform, 'translateX(10px)');
  assert.equal(kf[0].zIndex, '');
  assert.equal('color' in kf[0], false);
  assert.equal('width' in kf[0], false);
  assert.equal('height' in kf[0], false);
  assert.equal(kf[0].offset, 1);
  assert.equal(kf[0].easing, 'ease');
  assert.equal(kf[0].composite, 'add');
  assert.equal(kf[1].opacity, '0.75');
  assert.equal(kf[1].offset, 1);
  kf[0].opacity = '0.99';
  kf[0].offset = 0.7;
  kf.push({ opacity: '0.5' });
  input[0].opacity = 0.999;
  input.pop();
  const again = a.effect.keyframes;
  assert.equal(again.length, 2);
  assert.equal(again[0].opacity, '0.25');
  assert.equal(again[0].offset, 1);
  assert.equal(again[1].opacity, '0.75');
  const b = createVAnimation(fakeEl(), [{ opacity: 0 }, { opacity: 1 }], 1000);
  assert.deepEqual(b.effect.keyframes, [{ opacity: '0', offset: 0 }, { opacity: '1', offset: 1 }]);
  a.cancel();
  b.cancel();
});

test('HOT13: property-indexed keyframes expansion unchanged', () => {
  const indexed = createVAnimation(
    fakeEl(),
    { opacity: [0, 1], offset: [0.25, 0.75], transform: ['none', 'scale(2)'] },
    { duration: 1000 },
  );
  assert.deepEqual(indexed.effect.keyframes, [
    { opacity: '0', transform: 'none', offset: 0.25 },
    { opacity: '1', transform: 'scale(2)', offset: 0.75 },
  ]);
  indexed.cancel();
});

test('HOT13: numeric token cache keeps repeated and interleaved interpolation results identical', () => {
  const { d, advance } = docWithClock();
  const elA = d.createElement('div');
  const elB = d.createElement('div');
  d.body.appendChild(elA);
  d.body.appendChild(elB);
  const animA = elA.animate(
    [{ transform: 'translateX(0px) scale(1)' }, { transform: 'translateX(100px) scale(3)' }],
    { duration: 1000 },
  );
  const animB = elB.animate(
    [{ transform: 'translateX(100px) scale(3)' }, { transform: 'translateX(0px) scale(1)' }],
    { duration: 1000 },
  );
  advance(250);
  d.tickAnimations();
  assert.equal(readProp(elA, 'transform'), 'translateX(25px) scale(1.5)');
  assert.equal(readProp(elB, 'transform'), 'translateX(75px) scale(2.5)');
  advance(250);
  d.tickAnimations();
  assert.equal(readProp(elA, 'transform'), 'translateX(50px) scale(2)');
  assert.equal(readProp(elB, 'transform'), 'translateX(50px) scale(2)');
  advance(250);
  d.tickAnimations();
  assert.equal(readProp(elA, 'transform'), 'translateX(75px) scale(2.5)');
  assert.equal(readProp(elB, 'transform'), 'translateX(25px) scale(1.5)');
  animA.cancel();
  animB.cancel();
});

test('HOT13: unit coercion, zero-unit promotion and incompatible-structure fallback unchanged', () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  const el2 = d.createElement('div');
  const el3 = d.createElement('div');
  d.body.appendChild(el);
  d.body.appendChild(el2);
  d.body.appendChild(el3);
  const unitAnim = el.animate([{ width: '0' }, { width: '100px' }], { duration: 1000 });
  const fallbackAnim = el2.animate([{ transform: 'translateX(10px)' }, { transform: 'none' }], { duration: 1000 });
  const sameAnim = el3.animate([{ opacity: '0.5' }, { opacity: '0.5' }], { duration: 1000 });
  advance(250);
  d.tickAnimations();
  assert.equal(readProp(el, 'width'), '25px');
  assert.equal(readProp(el2, 'transform'), 'translateX(10px)');
  assert.equal(readProp(el3, 'opacity'), '0.5');
  advance(500);
  d.tickAnimations();
  assert.equal(readProp(el, 'width'), '75px');
  assert.equal(readProp(el2, 'transform'), 'none');
  assert.equal(readProp(el3, 'opacity'), '0.5');
  unitAnim.cancel();
  fallbackAnim.cancel();
  sameAnim.cancel();
});

test('HOT13: missing keyframes still degrade to empty and interpolation never throws', () => {
  const a = createVAnimation(fakeEl(), null, { duration: 100 });
  assert.deepEqual(a.effect.keyframes, []);
  const b = createVAnimation(fakeEl(), Symbol('k'), { duration: 100 });
  assert.deepEqual(b.effect.keyframes, []);
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ opacity: Symbol('x'), color: 'red' }, { color: 'blue' }], { duration: 1000 });
  advance(250);
  d.tickAnimations();
  assert.equal(readProp(el, 'color'), 'red');
  anim.cancel();
  a.cancel();
  b.cancel();
});
