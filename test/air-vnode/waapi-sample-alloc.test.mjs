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

// HOT2: waapi per-frame sampling must reuse precomputed interpolation plans and
// per-animation scratch state without changing sampled style values, and must
// never hand out shared mutable internal objects to callers.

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

function docWithClock(start = 1000) {
  const d = createVirtualDocument();
  let now = start;
  d.setAnimationClock(() => now);
  return { d, advance(ms) { now += ms; } };
}

function readProp(el, prop) {
  return el.style.getPropertyValue(prop);
}

function fmt(n) {
  const r = Math.round(n * 10000) / 10000;
  return String(Object.is(r, -0) ? 0 : r);
}

// Independent reference for the crafted numeric pairs used below. Returns null
// when the pair is structurally incompatible (discrete switch semantics).
function refPair(a, b, t) {
  if (t <= 0) return a;
  if (t >= 1) return b;
  const split = (src) => {
    const re = /([+-]?(?:\d+(?:\.\d+)?|\.\d+))([a-z%]*)/gi;
    const parts = []; let last = 0; let m;
    while ((m = re.exec(src)) !== null) {
      parts.push([src.slice(last, m.index), Number(m[1]), m[2].toLowerCase()]);
      last = m.index + m[0].length;
    }
    parts.push([src.slice(last), null, '']);
    return parts;
  };
  const ta = split(a); const tb = split(b);
  if (ta.length !== tb.length) return null;
  let out = '';
  for (let i = 0; i < ta.length; i++) {
    if (ta[i][1] === null || tb[i][1] === null) {
      if (ta[i][1] !== null || tb[i][1] !== null) return null;
      if (ta[i][0] !== tb[i][0]) return null;
      out += ta[i][0];
      continue;
    }
    out += ta[i][0];
    let ua = ta[i][2]; let ub = tb[i][2];
    if (ua !== ub) {
      if (ta[i][1] === 0 && ua === '') ua = ub;
      else if (tb[i][1] === 0 && ub === '') ub = ua;
      else return null;
    }
    out += fmt(ta[i][1] + (tb[i][1] - ta[i][1]) * t) + ua;
  }
  return out;
}

function assertClosePair(actual, a, b, t, label) {
  const expected = refPair(a, b, t);
  if (expected === null) {
    assert.equal(actual, t < 0.5 ? a : b, label);
  } else {
    assert.equal(actual, expected, label);
  }
}

test('HOT2: multi-keyframe sampling matches independent reference across every tick', () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const kf = [
    { transform: 'translateX(0px) scale(1)', opacity: 0 },
    { transform: 'translateX(100px) scale(3)', opacity: 0.5, offset: 0.25 },
    { transform: 'translateX(200px) scale(5)', opacity: 1 },
  ];
  const anim = el.animate(kf, { duration: 1000, delay: 100 });
  // Before the delay with fill:none the style stays untouched.
  assert.equal(readProp(el, 'opacity'), '');
  let elapsed = 0;
  for (const ms of [100, 350, 600, 725, 850, 975]) {
    advance(ms - elapsed);
    elapsed = ms;
    d.tickAnimations();
    const p = (ms - 100) / 1000;
    let segA; let segB; let local; let oa; let ob;
    if (p <= 0.25) {
      segA = 'translateX(0px) scale(1)'; segB = 'translateX(100px) scale(3)'; local = p / 0.25;
      oa = '0'; ob = '0.5';
    } else {
      segA = 'translateX(100px) scale(3)'; segB = 'translateX(200px) scale(5)'; local = (p - 0.25) / 0.75;
      oa = '0.5'; ob = '1';
    }
    assertClosePair(readProp(el, 'transform'), segA, segB, local, `transform t=${ms}`);
    assertClosePair(readProp(el, 'opacity'), oa, ob, local, `opacity t=${ms}`);
  }
  anim.cancel();
});

test('HOT2: repeated/interleaved ticks and same-pair animations keep exact values', () => {
  const { d, advance } = docWithClock();
  const els = [0, 1, 2].map(() => { const e = d.createElement('div'); d.body.appendChild(e); return e; });
  const specs = [
    [{ transform: 'translateX(0px)' }, { transform: 'translateX(-48px)' }],
    [{ transform: 'translateX(-48px)' }, { transform: 'translateX(0px)' }],
    [{ transform: 'translateX(0px)' }, { transform: 'translateX(-48px)' }],
  ];
  const anims = els.map((el, i) => el.animate(specs[i], { duration: 1000, fill: 'forwards' }));
  for (let step = 1; step <= 10; step++) {
    advance(100);
    d.tickAnimations();
    const t = step / 10;
    assertClosePair(readProp(els[0], 'transform'), 'translateX(0px)', 'translateX(-48px)', t, `a step=${step}`);
    assertClosePair(readProp(els[1], 'transform'), 'translateX(-48px)', 'translateX(0px)', t, `b step=${step}`);
    assertClosePair(readProp(els[2], 'transform'), 'translateX(0px)', 'translateX(-48px)', t, `c step=${step}`);
  }
  // A second tick at the same clock value must be idempotent (no cache drift).
  d.tickAnimations();
  assert.equal(readProp(els[0], 'transform'), 'translateX(-48px)');
  for (const a of anims) a.cancel();
});

test('HOT2: unit promotion, rounding and incompatible-pair fallback unchanged', () => {
  const cases = [
    ['width', '0', '100px'],
    ['marginTop', '0px', '10px'],
    ['transform', 'translateX(1.23456px)', 'translateX(2.34567px)'],
    ['transform', 'translateX(10px) rotate(0deg)', 'translateX(20px) rotate(90deg)'],
    ['transform', 'translateX(10px)', 'none'],
  ];
  for (const [prop, a, b] of cases) {
    const { d, advance } = docWithClock();
    const el = d.createElement('div');
    d.body.appendChild(el);
    const anim = el.animate([{ [prop]: a }, { [prop]: b }], { duration: 1000 });
    advance(250);
    d.tickAnimations();
    assertClosePair(readProp(el, prop), a, b, 0.25, `${prop} ${a}->${b} @0.25`);
    advance(500);
    d.tickAnimations();
    assertClosePair(readProp(el, prop), a, b, 0.75, `${prop} ${a}->${b} @0.75`);
    anim.cancel();
  }
  // Same-value pair passes through untouched.
  const { d, advance } = docWithClock();
  const same = d.createElement('div');
  d.body.appendChild(same);
  const sameAnim = same.animate([{ opacity: '0.5' }, { opacity: '0.5' }], { duration: 1000 });
  advance(500);
  d.tickAnimations();
  assert.equal(readProp(same, 'opacity'), '0.5');
  sameAnim.cancel();
});

test('HOT2: mutating keyframe/timing copies or caller input cannot poison sampling', () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const input = [{ transform: 'translateX(0px)', opacity: '0' }, { transform: 'translateX(80px)', opacity: '1' }];
  const anim = el.animate(input, { duration: 1000 });
  const kfCopy = anim.effect.keyframes;
  kfCopy[0].transform = 'translateX(999px)';
  kfCopy[1].opacity = '0.99';
  kfCopy.push({ transform: 'scale(9)' });
  input[0].transform = 'translateX(-999px)';
  input[1].opacity = '0.01';
  const timingCopy = anim.effect.getTiming();
  timingCopy.duration = 1;
  timingCopy.direction = 'reverse';
  advance(250);
  d.tickAnimations();
  assert.equal(readProp(el, 'transform'), 'translateX(20px)');
  assert.equal(readProp(el, 'opacity'), '0.25');
  advance(250);
  d.tickAnimations();
  assert.equal(readProp(el, 'transform'), 'translateX(40px)');
  assert.equal(readProp(el, 'opacity'), '0.5');
  // A fresh animation with the same value pair is unaffected by the tampering.
  const el2 = d.createElement('div');
  d.body.appendChild(el2);
  const anim2 = el2.animate([{ transform: 'translateX(0px)' }, { transform: 'translateX(80px)' }], { duration: 1000 });
  advance(250);
  d.tickAnimations();
  assert.equal(readProp(el2, 'transform'), 'translateX(20px)');
  anim.cancel();
  anim2.cancel();
});

test('HOT2: phase sampling never returns shared scratch objects to callers', () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ opacity: '0' }, { opacity: '1' }], { duration: 1000, iterations: 2, direction: 'alternate' });
  advance(250);
  d.tickAnimations();
  const p1 = anim.effect.getComputedTiming().progress;
  assert.equal(p1, 0.25);
  const scratch = anim._phaseScratch;
  assert.equal(typeof scratch, 'object');
  // Internal scratch is reused in place by sampling...
  assert.equal(anim._phaseInto(250, scratch), scratch);
  // ...but getComputedTiming must observe the current progress, not stale scratch.
  advance(250);
  d.tickAnimations();
  assert.equal(anim.effect.getComputedTiming().progress, 0.5);
  // Public _phaseAt returns a fresh object each call, never the scratch itself.
  const phA = anim._phaseAt(600);
  const phB = anim._phaseAt(600);
  assert.notEqual(phA, scratch);
  assert.notEqual(phA, phB);
  assert.deepEqual(phA, phB);
  phA.phase = 'corrupted'; phA.progress = 42;
  assert.deepEqual(anim._phaseAt(600), phB);
  // Calling getComputedTiming must not disturb a subsequent tick value.
  advance(250);
  d.tickAnimations();
  assert.equal(anim.effect.getComputedTiming().progress, 0.75);
  assert.equal(readProp(el, 'opacity'), '0.75');
  anim.cancel();
});

test('HOT2: commitStyles and reverse keep sampled values identical with scratch reuse', () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ transform: 'translateX(0px)' }, { transform: 'translateX(100px)' }], { duration: 1000 });
  advance(500);
  d.tickAnimations();
  assert.equal(readProp(el, 'transform'), 'translateX(50px)');
  // Running reverse flips rate and seeks from the same clock instant.
  anim.reverse();
  assert.equal(anim.playbackRate, -1);
  advance(100);
  d.tickAnimations();
  assertClosePair(readProp(el, 'transform'), 'translateX(0px)', 'translateX(100px)', 0.4, 'after reverse');
  anim.reverse();
  advance(100);
  d.tickAnimations();
  assertClosePair(readProp(el, 'transform'), 'translateX(0px)', 'translateX(100px)', 0.5, 'after re-reverse');

  // commitStyles bakes the current values without corrupting cached tracks.
  const el2 = d.createElement('div');
  d.body.appendChild(el2);
  const anim2 = el2.animate([{ width: '0px' }, { width: '40px' }], { duration: 1000 });
  advance(250);
  d.tickAnimations();
  assert.equal(readProp(el2, 'width'), '10px');
  anim2.commitStyles();
  assert.equal(readProp(el2, 'width'), '10px');
  const el3 = d.createElement('div');
  d.body.appendChild(el3);
  const anim3 = el3.animate([{ width: '0px' }, { width: '40px' }], { duration: 1000 });
  advance(250);
  d.tickAnimations();
  assert.equal(readProp(el3, 'width'), '10px');
  advance(250);
  d.tickAnimations();
  assert.equal(readProp(el3, 'width'), '20px');
  anim.cancel();
  anim2.cancel();
  anim3.cancel();
});

test('HOT2: repeated scheduling reuses one timer callback (no per-frame closure)', () => {
  const { d, advance } = docWithClock();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const anim = el.animate([{ opacity: '0' }, { opacity: '1' }], { duration: 1000 });
  const cb = anim._timerCallback;
  assert.equal(typeof cb, 'function');
  for (let i = 0; i < 5; i++) {
    advance(100);
    d.tickAnimations();
    assert.equal(anim._timerCallback, cb, 'timer callback identity stays stable across frames');
  }
  assert.equal(readProp(el, 'opacity'), '0.5');
  anim.cancel();
  assert.equal(anim._timerCallback, cb);
});
