import test from 'node:test';
import assert from 'node:assert/strict';
import { cubicBezier, steps } from '../../src/transition/easing.mjs';
import {
  TransitionTrack,
  ColorTransitionTrack,
  DirtySpanCollector,
  TransitionManager,
  interpolateCssColor,
  mixCssColor,
  mixRgba,
  parseCssColor,
  formatCssColor,
  interpolateHue,
} from '../../src/transition/color-tween.mjs';
import { sampleAnimationTimeline, directedAnimationProgress } from '../../src/transition/timeline.mjs';
import { parseEasing } from '../../src/transition/easing.mjs';

// M83 round-3 hot-path parity guards. Each test pins ONE round-3
// optimization (branch-free bezier loops, specialized steps evaluators,
// factored premul products, shared-seen parses, the bounded string
// endpoint cache, inlined track dispatch, direction-code timeline) against
// its pre-optimization reference formula so a drift turns red. Values are
// compared bit-exactly (Object.is) except where noted.

// ---------------------------------------------------------------------------
// Reference (pre-round-3) formulas
// ---------------------------------------------------------------------------

function referenceBezier(x1, y1, x2, y2, x) {
  if (x === 0) return 0;
  if (x === 1) return 1;
  const px = (t) => { const o = 1 - t; return 3 * o * o * t * x1 + 3 * o * t * t * x2 + t * t * t; };
  const py = (t) => { const o = 1 - t; return 3 * o * o * t * y1 + 3 * o * t * t * y2 + t * t * t; };
  let lo = 0, hi = 1;
  for (let i = 0; i < 70; i += 1) { const m = (lo + hi) / 2; if (px(m) < x) lo = m; else hi = m; }
  return py((lo + hi) / 2);
}

// Pre-round-3 cubicBezier evaluate() (mirrored branch inside the loop,
// slope recomputed per iteration as (3*ax*t + 2*bx)*t + cx).
function preR3Bezier(x1, y1, x2, y2) {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const mcx = 3 * (1 - x2);
  const mbx = 3 * ((1 - x1) - (1 - x2)) - mcx;
  const max_ = 1 - mcx - mbx;
  const sampleY = (t) => { const o = 1 - t; return 3 * o * o * t * y1 + 3 * o * t * t * y2 + t * t * t; };
  const sampleMirroredY = (s) => { const o = 1 - s; return o * o * o + 3 * o * o * s * y2 + 3 * o * s * s * y1; };
  let negSlope = 0;
  if (x1 > 0) negSlope = y1 / x1;
  else if (y1 === 0 && x2 > 0) negSlope = y2 / x2;
  else if (y1 === 0 && y2 === 0) negSlope = 1;
  let posSlope = 0;
  if (x2 < 1) posSlope = (1 - y2) / (1 - x2);
  else if (y2 === 1 && x1 < 1) posSlope = (1 - y1) / (1 - x1);
  else if (y2 === 1 && y1 === 1) posSlope = 1;
  const maxDyDt = 3 * Math.max(Math.abs(y1), Math.abs(y2 - y1), Math.abs(1 - y2));
  const bracketTol = Number.isFinite(maxDyDt) && maxDyDt > 0
    ? Math.max(1e-16, Math.min(1e-11, 1e-11 / maxDyDt)) : 1e-12;
  const identity = x1 === y1 && x2 === y2;
  return function evaluate(progress) {
    if (typeof progress !== 'number' || Number.isNaN(progress)) {
      throw new TypeError('cubic-bezier progress must be a finite number');
    }
    if (progress === 0) return 0;
    if (progress === 1) return 1;
    if (identity) return progress;
    if (progress < 0) return negSlope === 0 ? 0 : negSlope * progress;
    if (progress > 1) return posSlope === 0 ? 1 : 1 + posSlope * (progress - 1);
    const mirrored = progress >= 0.5;
    const target = mirrored ? 1 - progress : progress;
    let low = 0;
    let high = 1;
    let t = target;
    for (let i = 0; i < 64; i += 1) {
      const value = mirrored
        ? ((max_ * t + mbx) * t + mcx) * t
        : ((ax * t + bx) * t + cx) * t;
      if (value === target) return mirrored ? sampleMirroredY(t) : sampleY(t);
      if (value < target) low = t;
      else high = t;
      if (high - low <= bracketTol) {
        const mid = (low + high) * 0.5;
        return mirrored ? sampleMirroredY(mid) : sampleY(mid);
      }
      const slope = mirrored
        ? (3 * max_ * t + 2 * mbx) * t + mcx
        : (3 * ax * t + 2 * bx) * t + cx;
      let next = NaN;
      if (slope > 1e-14) {
        const candidate = t - (value - target) / slope;
        if (candidate > low && candidate < high) next = candidate;
      }
      if (!(next >= low && next <= high)) next = (low + high) * 0.5;
      t = next;
    }
    const mid = (low + high) * 0.5;
    return mirrored ? sampleMirroredY(mid) : sampleY(mid);
  };
}

function preR3Steps(n, position) {
  const pos = String(position).trim().toLowerCase();
  const kindMap = { 'jump-start': 0, start: 0, 'jump-end': 1, end: 1, 'jump-none': 2, 'jump-both': 3 };
  const kind = kindMap[pos];
  const jumps = kind === 2 ? n - 1 : (kind === 3 ? n + 1 : n);
  const inc = kind === 0 || kind === 3;
  return function ref(inputProgress, before = false) {
    if (typeof inputProgress !== 'number' || Number.isNaN(inputProgress)) {
      throw new TypeError('steps progress must be a finite number');
    }
    if (!Number.isFinite(inputProgress)) return inputProgress > 0 ? 1 : 0;
    const scaled = inputProgress * n;
    let currentStep = Math.floor(scaled);
    if (inc) currentStep += 1;
    if (before === true) {
      if (scaled - currentStep + (inc ? 1 : 0) === 0) currentStep -= 1;
    }
    if (inputProgress >= 0 && currentStep < 0) currentStep = 0;
    if (inputProgress <= 1 && currentStep > jumps) currentStep = jumps;
    return currentStep / jumps;
  };
}

function preR3MixPremul(a, b, t, out) {
  if (Number.isNaN(t)) throw new TypeError('NaN');
  if (t === 0) { out[0] = a[0]; out[1] = a[1]; out[2] = a[2]; out[3] = a[3]; return out; }
  if (t === 1) { out[0] = b[0]; out[1] = b[1]; out[2] = b[2]; out[3] = b[3]; return out; }
  const aA = a[3];
  const bA = b[3];
  const outA = aA + (bA - aA) * t;
  const pR = a[0] * aA + (b[0] * bA - a[0] * aA) * t;
  const pG = a[1] * aA + (b[1] * bA - a[1] * aA) * t;
  const pB = a[2] * aA + (b[2] * bA - a[2] * aA) * t;
  if (outA > 0) { out[0] = pR / outA; out[1] = pG / outA; out[2] = pB / outA; }
  else { out[0] = 0; out[1] = 0; out[2] = 0; }
  out[3] = outA;
  return out;
}

// ---------------------------------------------------------------------------
// 1. cubic-bezier split loops + precomputed slope coefficients
// ---------------------------------------------------------------------------

test('M83: cubic-bezier split loops are bit-identical to the pre-round-3 branch loop', () => {
  const curves = [
    [0.25, 0.1, 0.25, 1], [0.42, 0, 1, 1], [0, 0, 0.58, 1], [0.42, 0, 0.58, 1],
    [1, 0, 0, 1], [0, 0.8, 0.2, 1], [0.68, -0.55, 0.26, 1.55], [0, 1, 1, 0],
    [0.5, 1.5, 0.5, -0.5], [0.68, 0, 1, 0.01], [0, 0, 1, 1], [0.5, 1e15, 0.5, -1e15],
    [0.9, 2.5, 0.1, -1.5],
  ];
  for (const [x1, y1, x2, y2] of curves) {
    const fn = cubicBezier(x1, y1, x2, y2);
    const ref = preR3Bezier(x1, y1, x2, y2);
    for (let i = -20; i <= 220; i += 1) {
      const x = i / 200;
      assert.ok(Object.is(fn(x), ref(x)), `bezier(${x1},${y1},${x2},${y2})(${x}): ${fn(x)} vs ${ref(x)}`);
    }
    // endpoint/tangent parity incl. vertical-tangent corners
    for (const x of [-2, -1, -0.001, 0, 0.5, 1, 1.001, 2]) {
      assert.ok(Object.is(fn(x), ref(x)), `bezier(${x1},${y1},${x2},${y2}) tangent (${x})`);
    }
  }
  assert.throws(() => cubicBezier(0.5, 0, 0.5, 1)(NaN), TypeError);
  assert.throws(() => cubicBezier(0.5, 0, 0.5, 1)('0.5'), TypeError);
});

// ---------------------------------------------------------------------------
// 2. steps specialized evaluators
// ---------------------------------------------------------------------------

test('M83: specialized steps evaluators are bit-identical to the generic pre-round-3 form', () => {
  const positions = ['jump-start', 'jump-end', 'jump-none', 'jump-both', 'start', 'end'];
  for (const pos of positions) {
    for (const n of [1, 2, 3, 4, 7, 16]) {
      if (pos === 'jump-none' && n < 2) continue;
      const fn = steps(n, pos);
      const ref = preR3Steps(n, pos);
      for (let i = -30; i <= 60; i += 1) {
        for (const before of [false, true, undefined]) {
          const x = i / 20;
          const expected = before === undefined ? ref(x) : ref(x, before);
          const got = before === undefined ? fn(x) : fn(x, before);
          assert.ok(Object.is(got, expected), `steps(${n}, ${pos})(${x}, ${before}): ${got} vs ${expected}`);
        }
      }
      assert.equal(fn(Infinity), 1);
      assert.equal(fn(-Infinity), 0);
      assert.ok(Object.is(fn(Infinity, true), ref(Infinity, true)));
      assert.throws(() => fn(NaN), TypeError);
      assert.throws(() => fn('0.5'), TypeError);
    }
  }
});

// ---------------------------------------------------------------------------
// 3. mixRgba factored premul products
// ---------------------------------------------------------------------------

test('M83: mixRgba factored premul products are bit-identical to the unfactored formula', () => {
  const cases = [
    [[1, 0, 0, 0], [0, 0, 1, 1]],
    [[0.2, 0.4, 0.6, 0], [0.9, 0.1, 0.3, 0.5]],
    [[0.2, 0.4, 0.6, 0.25], [0.9, 0.1, 0.3, 0.75]],
    [[0, 0, 0, 0], [1, 1, 1, 0]],
    [[0.3333333333333333, 0.6666666666666666, 0.1111111111111111, 0.1], [0.5, 0.25, 0.75, 0.9]],
    [[1e-300, 1e300, 0.5, 1e-10], [0.25, 0.5, 0.75, 0.9999999999999999]],
    [[1, 0, 0, 1], [0, 0, 1, 1]],
  ];
  const got = [0, 0, 0, 0];
  const exp = [0, 0, 0, 0];
  for (const [a, b] of cases) {
    for (let i = 0; i <= 40; i += 1) {
      const t = i / 40;
      mixRgba(a, b, t, got, true);
      preR3MixPremul(a, b, t, exp);
      for (let c = 0; c < 4; c += 1) {
        assert.ok(Object.is(got[c], exp[c]), `mixRgba ${a}->${b} t=${t} ch${c}: ${got[c]} vs ${exp[c]}`);
      }
    }
    for (const t of [Infinity, -Infinity, -0.5, 1.5]) {
      mixRgba(a, b, t, got, true);
      preR3MixPremul(a, b, t, exp);
      for (let c = 0; c < 4; c += 1) {
        assert.ok(Object.is(got[c], exp[c]), `mixRgba ${a}->${b} t=${t} ch${c}: ${got[c]} vs ${exp[c]}`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 4. Bounded string endpoint cache: repeat parses stay value/freshness-safe
// ---------------------------------------------------------------------------

test('M83: endpoint cache keeps interpolation values bit-identical across repeats, spaces, and out forms', () => {
  const out = new Float32Array(4);
  const pairs = [
    ['#ff8040', '#4080ff'],
    ['rgb(12, 34, 56)', 'hsl(120 50% 50% / 0.25)'],
    ['rebeccapurple', 'transparent'],
    ['hsl(350 100% 50%)', 'hsl(10 100% 50%)'],
    ['color(srgb 0.2 0.4 0.6)', '#12345678'],
  ];
  for (const [from, to] of pairs) {
    for (const opts of [{}, { premul: false }, { space: 'hsl' }, { space: 'hsl', premul: false }, { clamp: false }]) {
      const first = interpolateCssColor(from, to, 0.37, opts);
      for (let i = 0; i < 8; i += 1) {
        const again = interpolateCssColor(from, to, 0.37, opts);
        assert.deepEqual(again, first, `${from}->${to} ${JSON.stringify(opts)} repeat ${i}`);
      }
      // Float32 out form must equal fround of the plain path every time.
      const r = interpolateCssColor(from, to, 0.37, { ...opts, out });
      assert.equal(r, out);
      for (let c = 0; c < 4; c += 1) assert.equal(out[c], Math.fround(first[c]), `fround ${from} ch${c}`);
      // mixCssColor out-form (core entry) agrees bit-exactly.
      const m = mixCssColor(from, to, 0.37, new Float32Array(4), opts);
      for (let c = 0; c < 4; c += 1) assert.equal(m[c], Math.fround(first[c]), `mixCssColor core ${from} ch${c}`);
    }
  }
  // Cache eviction (clear at 256) must never change values.
  for (let i = 0; i < 400; i += 1) {
    const hex = `#${((i * 2654435761) >>> 8).toString(16).padStart(6, '0').slice(0, 6)}`;
    interpolateCssColor(hex, '#000000', 0.5);
  }
  assert.deepEqual(interpolateCssColor('#ff8040', '#4080ff', 0.37), interpolateCssColor('#ff8040', '#4080ff', 0.37));
  // currentColor contexts are never cached: same string, different context
  // must resolve differently (and repeatedly).
  const cc1 = interpolateCssColor('currentColor', '#0000ff', 0.5, { currentColor: '#ff0000' });
  const cc2 = interpolateCssColor('currentColor', '#0000ff', 0.5, { currentColor: '#00ff00' });
  const cc1b = interpolateCssColor('currentColor', '#0000ff', 0.5, { currentColor: '#ff0000' });
  assert.deepEqual(cc1, cc1b);
  assert.notDeepEqual(cc1, cc2);
  // Embedded currentColor without a context rejects with the pre-round-3
  // unsupported-or-invalid message (pinned exact text, P2-1) — no cache
  // freeze; with a context it resolves via the context color.
  assert.throws(
    () => interpolateCssColor('color-mix(in srgb, currentColor 50%, #0000ff)', '#000000', 0.5),
    (e) => e instanceof RangeError && e.message === 'interpolateCssColor(from): unsupported or invalid CSS color "color-mix(in srgb, currentColor 50%, #0000ff)"',
    'embedded currentColor no-context keeps the base unsupported-or-invalid message',
  );
  const embedded = interpolateCssColor('color-mix(in srgb, currentColor 50%, #0000ff)', '#000000', 0.5, { currentColor: '#ff0000' });
  assert.ok([...embedded].every(Number.isFinite));
  assert.throws(
    () => interpolateCssColor('currentColor(#ff0000)', '#000000', 0.5),
    (e) => e instanceof RangeError && e.message === 'interpolateCssColor(from): unsupported or invalid CSS color "currentColor(#ff0000)"',
    'currentColor(...) no-context keeps the base unsupported-or-invalid message',
  );
  assert.throws(
    () => parseCssColor('currentColor(red)'),
    (e) => e instanceof RangeError && e.message === 'parseCssColor: unsupported or invalid CSS color "currentColor(red)"',
    'parseCssColor embedded currentColor(...) keeps the base message',
  );
  assert.throws(
    () => formatCssColor('currentColor(red)'),
    (e) => e instanceof RangeError && e.message === 'formatCssColor: unsupported or invalid CSS color "currentColor(red)"',
    'formatCssColor embedded currentColor(...) keeps the base message',
  );
  // Bare `currentColor` keeps its distinct requires-context message.
  assert.throws(
    () => parseCssColor('currentColor'),
    (e) => e instanceof RangeError && e.message.includes('currentColor requires a currentColor context value'),
    'bare currentColor keeps the requires-context message',
  );
  // Invalid endpoints are never cached: repeat throws the same error,
  // and a later valid parse of a distinct string is unaffected.
  for (let i = 0; i < 3; i += 1) {
    assert.throws(() => interpolateCssColor('notacolor', '#000000', 0.5), RangeError);
    assert.throws(() => parseCssColor('notacolor'), RangeError);
  }
  assert.deepEqual(interpolateCssColor('#ff0000', '#0000ff', 0.5), mixCssColor('#ff0000', '#0000ff', 0.5));
  // formatCssColor through the cached endpoint matches the direct serialize.
  assert.equal(formatCssColor('#ff8040'), 'rgb(255, 128, 64)');
  assert.equal(formatCssColor('#ff8040', { format: 'hex' }), '#ff8040');
  assert.equal(formatCssColor('rgba(255, 0, 0, 0.5)'), 'rgba(255, 0, 0, 0.5)');
  assert.equal(formatCssColor('currentColor', { currentColor: '#00ff00' }), 'rgb(0, 255, 0)');
});

// ---------------------------------------------------------------------------
// 5. parseCssColor: shared-seen parses still return fresh, independent arrays
// ---------------------------------------------------------------------------

test('M83: parseCssColor returns fresh arrays and rejects bad contexts exactly as before', () => {
  const a = parseCssColor('#123456');
  const b = parseCssColor('#123456');
  assert.deepEqual(a, b);
  assert.notEqual(a, b, 'each parse owns its result array');
  a[0] = 999;
  assert.deepEqual(parseCssColor('#123456'), b, 'mutating a returned array never poisons later parses');
  assert.deepEqual(parseCssColor('currentColor', '#ff0000'), [1, 0, 0, 1]);
  const cyclic = {};
  cyclic.currentColor = cyclic;
  assert.throws(() => parseCssColor('currentColor', cyclic), RangeError);
  assert.throws(() => parseCssColor('currentColor'), RangeError);
  assert.deepEqual(parseCssColor('#ff0000'), [1, 0, 0, 1]);
});

// ---------------------------------------------------------------------------
// 6. Scalar/color track advance: direct compute parity + reject-before-write
// ---------------------------------------------------------------------------

test('M83: scalar advance() direct compute matches valueAt across kinds and rejects before writing', () => {
  const configs = [
    { kind: 'linear', easing: 'linear', from: 2, to: 12, duration: 100, delay: 0 },
    { kind: 'linear', easing: 'ease-in-out', from: -5, to: 5, duration: 200, delay: 30 },
    { kind: 'linear', easing: 'steps(4, jump-start)', from: 0, to: 40, duration: 100, delay: 50 },
    { kind: 'discrete', easing: 'ease-in', from: 0, to: 1, duration: 100, delay: 0 },
    { kind: 'visibility', easing: 'linear', from: 0, to: 1, duration: 100, delay: 0 },
    { kind: 'visibility', easing: 'linear', from: 1, to: 0, duration: 100, delay: 0 },
    { kind: 'display', easing: 'linear', from: 0, to: 7, duration: 100, delay: 0 },
    { kind: 'integer', easing: 'linear', from: -3, to: 3, duration: 100, delay: 0 },
    { kind: 'number', easing: 'ease-out', from: 0, to: 10, duration: 100, delay: -20 },
    { kind: 'enum', easing: 'linear', from: 1, to: 2, duration: 100, delay: 0 },
    { kind: 'css-integer', easing: 'linear', from: 0, to: 5, duration: 100, delay: 0 },
  ];
  for (const cfg of configs) {
    const view = new Float32Array([999]);
    const tr = new TransitionTrack();
    tr.configure(view, 0, cfg.from, cfg.to, { duration: cfg.duration, delay: cfg.delay, easingFn: parseEasing(cfg.easing), kind: cfg.kind }, 0);
    for (const now of [-100, -1, 0, 1, 25, 49.999, 50, 99, 100, 130, 200, 1000]) {
      const expected = tr.valueAt(now);
      tr.advance(now);
      assert.ok(Object.is(tr.currentVal, expected), `kind=${cfg.kind} now=${now} currentVal`);
      assert.ok(Object.is(view[0], Math.fround(expected)) || Object.is(view[0], expected), `kind=${cfg.kind} now=${now} view`);
    }
  }
  // NaN easing rejects before any write for EVERY kind (each mix* helper
  // throws TypeError on NaN progress, and advance() computes the value
  // before touching currentVal/view/reportedValue).
  for (const kind of ['linear', 'integer', 'discrete', 'visibility', 'display']) {
    const v = new Float32Array([3]);
    const tr = new TransitionTrack();
    let bad = false;
    tr.configure(v, 0, 0, 10, { duration: 100, delay: 0, easingFn: () => (bad ? NaN : 0.5), kind }, 0);
    const before = v[0];
    const beforeCurrent = tr.currentVal;
    bad = true;
    assert.throws(() => tr.advance(50), TypeError, `kind=${kind} NaN easing`);
    assert.equal(v[0], before, `kind=${kind}: NaN advance writes nothing to view`);
    assert.equal(tr.currentVal, beforeCurrent, `kind=${kind}: currentVal untouched`);
  }
  // Non-finite nowMs rejects before writing (all entry kinds).
  const vz = new Float32Array([1]);
  const trz = new TransitionTrack();
  trz.configure(vz, 0, 0, 10, { duration: 100, delay: 0, easingFn: parseEasing('linear'), kind: 'linear' }, 0);
  trz.advance(50);
  const snap = vz[0];
  for (const bad of [NaN, Infinity, -Infinity, '50', null, undefined]) {
    assert.throws(() => trz.advance(bad), RangeError, `advance(${String(bad)})`);
    assert.equal(vz[0], snap);
  }
});

test('M83: color track advance() via sampleAtLocal matches sampleAt and rejects before writing', () => {
  const cv = new Float32Array(4);
  const ctr = new ColorTransitionTrack();
  ctr.configure(cv, 0, [1, 0, 0, 0.25], [0, 0, 1, 0.75], { duration: 1000, delay: 100, easingFn: parseEasing('ease-in-out') }, 0);
  const out = [0, 0, 0, 0];
  for (const now of [-50, 0, 100, 350, 600, 1100, 2000]) {
    const expected = ctr.sampleAt(now, out).slice();
    ctr.advance(now);
    for (let c = 0; c < 4; c += 1) {
      assert.ok(Object.is(cv[c], Math.fround(expected[c])) || Object.is(cv[c], expected[c]), `color advance now=${now} ch${c}`);
    }
    assert.equal(ctr.finished, now - 100 >= 1000, `finished now=${now}`);
  }
  const snap = [...cv];
  ctr.finished = false;
  for (const bad of [NaN, Infinity, -Infinity, '50', null, undefined]) {
    assert.throws(() => ctr.advance(bad), RangeError, `color advance(${String(bad)})`);
    assert.deepEqual([...cv], snap, `view untouched advance(${String(bad)})`);
  }
});

// ---------------------------------------------------------------------------
// 7. interpolateHue/mixCssColor out-form regression pins (core entry parity)
// ---------------------------------------------------------------------------

test('M83: mixCssColor out-form core path matches interpolateCssColor exactly incl. error order', () => {
  const pairs = [['#ff0000', '#0000ff'], ['transparent', 'rgba(0,0,255,1)'], ['hsl(30 100% 50%)', 'hsl(90 100% 50%)']];
  for (const [from, to] of pairs) {
    for (const t of [0, 0.25, 0.5, 0.75, 1, -0.5, 1.5]) {
      for (const opts of [{}, { premul: false }, { space: 'hsl' }, { clamp: false }]) {
        const a = interpolateCssColor(from, to, t, { ...opts, out: new Float32Array(4) });
        const b = mixCssColor(from, to, t, new Float32Array(4), opts);
        assert.deepEqual([...b], [...a], `mixCssColor core ${from}->${to} t=${t} ${JSON.stringify(opts)}`);
      }
    }
  }
  // Error order preserved: NaN t throws before any endpoint parse.
  assert.throws(() => mixCssColor('notacolor', '#000000', NaN, new Float32Array(4)), TypeError);
  assert.throws(() => interpolateCssColor('notacolor', '#000000', NaN, { out: new Float32Array(4) }), TypeError);
  assert.throws(() => mixCssColor('#000000', '#ffffff', Infinity, new Float32Array(4), { clamp: false }), RangeError);
  assert.throws(() => mixCssColor('#000000', '#ffffff', 0.5, new Float32Array(4), { space: 'bogus' }), RangeError);
  assert.throws(() => mixCssColor('notacolor', '#000000', 0.5, new Float32Array(4)), RangeError);
  // Boolean/array/view option forms still route correctly.
  const viaBool = mixCssColor('#ff0000', '#0000ff', 0.5, new Float32Array(4), false);
  const viaBoolRef = interpolateCssColor('#ff0000', '#0000ff', 0.5, { premul: false, out: new Float32Array(4) });
  assert.deepEqual([...viaBool], [...viaBoolRef]);
  const arr = [0, 0, 0, 0];
  assert.equal(mixCssColor('#ff0000', '#0000ff', 0.5, arr), arr);
  assert.deepEqual(arr, [...mixCssColor('#ff0000', '#0000ff', 0.5, new Float32Array(4))].map((v) => v));
  // Hue scratch parity (unchanged entry, still pinned).
  assert.equal(interpolateHue(350, 10, 0.5), interpolateHue(350, 10, 0.5));
});

// ---------------------------------------------------------------------------
// 8. DirtySpanCollector bounded fill + TransitionManager stale-view clearing
// ---------------------------------------------------------------------------

test('M83: DirtySpanCollector single-view merge is unchanged by the bounded rank fill', () => {
  const c = new DirtySpanCollector(8);
  const v = { id: 'V' };
  c.add(v, 20, 28);
  c.add(v, 0, 8);
  c.add(v, 8, 16);
  c.add(v, 40, 48);
  const pool = [[0, 0], [0, 0], [0, 0], [0, 0]];
  const ov = new Array(4).fill(null);
  assert.equal(c.mergeInto(pool, ov), 3);
  assert.deepEqual(pool.slice(0, 3), [[0, 16], [20, 28], [40, 48]]);
  // Repeated merges stay deterministic after growth (rank array reused).
  c.ensureCapacity(64);
  for (let k = 0; k < 20; k += 1) c.add(v, 48 + k * 4, 52 + k * 4);
  const pool2 = [];
  for (let i = 0; i < 64; i += 1) pool2.push([0, 0]);
  const ov2 = new Array(64).fill(null);
  const n = c.mergeInto(pool2, ov2);
  assert.deepEqual(pool2.slice(0, n), [[0, 16], [20, 28], [40, 128]]);
});

test('M83: TransitionManager tick clears only stale dirtyViews across shrinking dirty counts', () => {
  const mgr = new TransitionManager({ capacity: 8 });
  const v1 = new Float32Array(8);
  const v2 = new Float32Array(8);
  mgr.startProperty(v1, 0, 0, 10, '100ms linear', 0);
  mgr.startProperty(v1, 4, 0, 10, '100ms linear', 0);
  mgr.startProperty(v2, 0, 0, 10, '100ms linear', 0);
  mgr.tick(50);
  const wideCount = mgr.dirtyCount;
  assert.ok(wideCount >= 2, `wide tick dirtyCount ${wideCount}`);
  for (let k = 0; k < wideCount; k += 1) assert.ok(mgr.dirtyViews[k] instanceof Float32Array);
  // Finish everything: next tick reports terminal spans, then an idle tick
  // reports zero and every previously used slot is nulled.
  mgr.tick(200);
  const endCount = mgr.dirtyCount;
  mgr.tick(300);
  assert.equal(mgr.dirtyCount, 0);
  // Slots below the previous count are nulled (bounded clearing); slots at or
  // beyond `dirtyCount` are never read by consumers, so their stale refs are
  // inert. The invariant pinned here: no live slot still points at a view,
  // and after shrink-then-grow every slot at or beyond the live count up to
  // the historical high-water mark is null (the null-fill/growth invariant
  // the bounded clear relies on, P2-2).
  for (let k = 0; k < Math.max(wideCount, endCount); k += 1) {
    assert.equal(mgr.dirtyViews[k], null, `dirtyViews[${k}] cleared after idle tick`);
  }
  assert.ok(mgr.dirtyViews.length > 0);
  // Shrink-then-grow: a fresh transition after idle still routes dirty views
  // correctly, and slots >= dirtyCount remain null within the live breadth.
  mgr.startProperty(v2, 4, 0, 5, '100ms linear', 300);
  mgr.tick(350);
  assert.equal(mgr.dirtyCount, 1);
  assert.equal(mgr.dirtyViews[0], v2);
  const highWater = Math.max(wideCount, endCount, mgr.dirtyCount);
  for (let k = mgr.dirtyCount; k < highWater; k += 1) {
    assert.equal(mgr.dirtyViews[k], null, `dirtyViews[${k}] null beyond dirtyCount after shrink-then-grow`);
  }
});

// ---------------------------------------------------------------------------
// 9. Animation timeline direction codes + fill flags
// ---------------------------------------------------------------------------

test('M83: directedAnimationProgress public switch unchanged; timeline direction codes match it', () => {
  for (const dir of ['normal', 'reverse', 'alternate', 'alternate-reverse', 'bogus', undefined]) {
    for (const iter of [0, 1, 2, 3]) {
      for (const lp of [0, 0.25, 0.5, 1]) {
        const v = directedAnimationProgress(lp, iter, dir);
        assert.ok(Number.isFinite(v), `directed(${lp}, ${iter}, ${dir})`);
      }
    }
  }
  assert.equal(directedAnimationProgress(0.25, 0, 'reverse'), 0.75);
  assert.equal(directedAnimationProgress(0.25, 1, 'alternate'), 0.75);
  assert.equal(directedAnimationProgress(0.25, 0, 'alternate'), 0.25);
  assert.equal(directedAnimationProgress(0.25, 0, 'alternate-reverse'), 0.75);
  assert.equal(directedAnimationProgress(0.25, 1, 'alternate-reverse'), 0.25);
  assert.equal(directedAnimationProgress(0.25, 2, 'bogus'), 0.25);
  // Timeline samples across all directions/fills stay consistent with the
  // public directed-progress helper at the same instant.
  for (const direction of ['normal', 'reverse', 'alternate', 'alternate-reverse']) {
    for (const fillMode of ['none', 'forwards', 'backwards', 'both']) {
      const spec = { durationMs: 1000, iterations: 2, direction, fillMode };
      for (const t of [0, 250, 1000, 1250, 2000, 2500]) {
        const s = sampleAnimationTimeline(spec, t);
        if (s === null) continue;
        const expected = directedAnimationProgress(s.localProgress, s.iteration, direction);
        assert.ok(Object.is(s.progress, expected), `${direction}/${fillMode} t=${t} progress ${s.progress} vs ${expected}`);
        assert.ok(Object.is(s.easedProgress, s.progress), 'linear default easing');
      }
    }
  }
  assert.equal(sampleAnimationTimeline({ durationMs: 1000, direction: 'sideways' }, 0), null);
  assert.equal(sampleAnimationTimeline({ durationMs: 1000, fillMode: 'everywhere' }, 0), null);
  assert.equal(sampleAnimationTimeline({ durationMs: 1000, iterations: 2, direction: 'ALTERNATE' }, 1500).iteration, 1);
  assert.notEqual(sampleAnimationTimeline({ durationMs: 1000, iterations: 2, direction: 'ALTERNATE' }, 1500), null);
});
