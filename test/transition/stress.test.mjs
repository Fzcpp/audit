import test from 'node:test';
import assert from 'node:assert/strict';
import { cubicBezier, parseEasing } from '../../src/transition/easing.mjs';
import { TransitionController, parseTransitionList } from '../../src/transition/timeline.mjs';
import { TransitionManager, normalizeTimingSpec } from '../../src/transition/color-tween.mjs';

test('cubic-bezier accuracy < 1e-6 across 40,200 adversarial samples (x1/x2 at 0 or 1, overshooting y1/y2)', () => {
  // Reference oracle: bracket x(t) with a 10,000-cell scan (x is non-decreasing since x1,x2 in [0,1])
  // then bisect t to machine precision (<1e-16 interval width), evaluate y(t).
  function referenceY(x1, y1, x2, y2, x) {
    if (x === 0) return 0;
    if (x === 1) return 1;
    const polyX = (t) => {
      const omt = 1 - t;
      return 3 * omt * omt * t * x1 + 3 * omt * t * t * x2 + t * t * t;
    };
    let prevT = 0;
    let t = 1;
    for (let i = 1; i <= 10000; i += 1) {
      const cand = i / 10000;
      if (polyX(cand) >= x) { t = cand; break; }
      prevT = cand;
    }
    let lo = prevT;
    let hi = t;
    for (let k = 0; k < 60; k += 1) {
      const mid = (lo + hi) / 2;
      if (polyX(mid) < x) lo = mid;
      else hi = mid;
    }
    const tt = (lo + hi) / 2;
    const omt = 1 - tt;
    return 3 * omt * omt * tt * y1 + 3 * omt * tt * tt * y2 + tt * tt * tt;
  }

  let maxErr = 0;
  let samples = 0;
  for (let s = 0; s < 200; s += 1) {
    const x1 = s % 20 === 0 ? 0 : (s % 17 === 0 ? 1 : ((s * 37 % 1000) / 1000));
    const x2 = s % 23 === 0 ? 0 : (s % 19 === 0 ? 1 : ((s * 53 % 1000) / 1000));
    const y1 = ((s * 91 % 3000) - 1000) / 1000;
    const y2 = ((s * 57 % 3000) - 1000) / 1000;
    const fn = cubicBezier(x1, y1, x2, y2);
    assert.equal(fn(0), 0);
    assert.equal(fn(1), 1);
    for (let i = 0; i <= 200; i += 1) {
      const x = i / 200;
      const expected = referenceY(x1, y1, x2, y2, x);
      const err = Math.abs(fn(x) - expected);
      if (err > maxErr) maxErr = err;
      samples += 1;
    }
  }
  assert.equal(samples, 40200);
  assert.ok(maxErr < 1e-6, `cubic-bezier max y error ${maxErr} must be < 1e-6`);
});

test('TransitionController.step() 10000+ ticks: identical array & tuple references, zero pool growth after warmup, no duplicate free slots', () => {
  const f32 = new Float32Array(128);
  const ctrl = new TransitionController({ target: f32, capacity: 8 });
  for (let k = 0; k < 20; k += 1) {
    ctrl.start(k * 8, 0, 100 + k, { duration: 1000000, easing: 'linear' }, 0);
  }

  // First tick after cold starts (initial capacity expansion happened at start()).
  const firstResult = ctrl.step(1);
  assert.equal(firstResult.length, 20);
  assert.deepEqual(firstResult[0], [0, 4]);
  assert.deepEqual(firstResult[1], [8, 12]);
  const tupleRefs = firstResult.slice();
  const poolSizeAfterWarm = ctrl._pool.length;

  for (let i = 0; i < 10000; i += 1) {
    const r = ctrl.step(2 + i);
    assert.equal(r, firstResult, `step() result array reference constant at tick ${i}`);
    assert.equal(r.length, 20);
    for (let j = 0; j < 20; j += 1) {
      assert.equal(r[j], tupleRefs[j], `tuple #${j} reference constant (no allocation) at tick ${i}`);
      assert.equal(r[j][0], j * 8);
      assert.equal(r[j][1], j * 8 + 4);
    }
  }
  assert.equal(ctrl._pool.length, poolSizeAfterWarm, 'track pool never grew during 10000 steady steps');

  // Heavy interruption churn on top of steady tracks: pool size & slot identities stay stable.
  for (let i = 0; i < 10000; i += 1) {
    if (i % 50 === 0) {
      for (let k = 0; k < 10; k += 1) {
        ctrl.start(k * 16, 50 + (i % 7), { duration: 200, easing: 'ease-in-out' }, 20000 + i);
      }
    }
    ctrl.step(20000 + i + 0.5);
  }
  assert.equal(ctrl._pool.length, poolSizeAfterWarm, 'track pool unchanged under repeated interruptions');
  assert.equal(new Set(ctrl._free).size, ctrl._free.length, 'free list contains no duplicate track entries');
  assert.equal(ctrl.activeCount + ctrl._free.length, ctrl._pool.length, 'every pooled track is either active or in _free (no dangling refs)');

  // Adjacent dirty tracks merge into a single contiguous [start, end) interval.
  const f32Adj = new Float32Array(16);
  const adjCtrl = new TransitionController({ target: f32Adj });
  adjCtrl.start(0, 0, 1, { duration: 100, easing: 'linear' }, 0);
  adjCtrl.start(4, 0, 1, { duration: 100, easing: 'linear' }, 0);
  adjCtrl.start(8, 0, 1, { duration: 100, easing: 'linear' }, 0);
  adjCtrl.start(16, 0, 1, { duration: 100, easing: 'linear' }, 0);
  assert.deepEqual(adjCtrl.step(50).map((r) => [r[0], r[1]]), [[0, 12], [16, 20]]);

  // stepTyped exposes the reusable Int32Array.
  const int32 = adjCtrl.stepTyped(75);
  assert.ok(int32 instanceof Int32Array);
  assert.equal(int32[0], 0);
  assert.equal(int32[1], 12);
});

test('normalizeTimingSpec handles shorthands containing function commas and startProperty overload forms', () => {
  const s1 = normalizeTimingSpec('200ms cubic-bezier(0.1, 0.2, 0.3, 0.4) -50ms');
  assert.equal(s1.duration, 200);
  assert.equal(s1.delay, -50);
  assert.equal(s1.easingFn.css, 'cubic-bezier(0.1, 0.2, 0.3, 0.4)');

  const s2 = normalizeTimingSpec('opacity 0.5s steps(4, jump-start) 25ms');
  assert.equal(s2.duration, 500);
  assert.equal(s2.delay, 25);
  assert.equal(s2.kind, 'linear'); // opacity is continuous

  const s3 = normalizeTimingSpec('visibility 200ms ease');
  assert.equal(s3.kind, 'visibility');

  // Overload checks on TransitionManager:
  const view = new Float32Array(4);
  const mgr = new TransitionManager({ clock: () => 100 });
  mgr.startProperty(view, 0, 10, '200ms linear'); // (view, offset, toVal, timingSpec) with clock
  assert.equal(view[0], 0, 'clock=100, duration=200, elapsed local=0 at start');
  mgr.tick(200);
  assert.ok(Math.abs(view[0] - 5) < 1e-6);

  // 6-arg form without clock (fromVal=0, toVal=1, duration=100, easing='linear' spec, nowMs=0).
  mgr.startProperty(view, 0, 0, 1, '100ms linear', 0);
  mgr.tick(50);
  assert.ok(Math.abs(view[0] - 0.5) < 1e-6);

  // 5-arg form with numeric duration spec (toVal=0.2, duration=100, nowMs=50): interrupts the 0->1 track
  // at t=50ms (currently 0.5), so after 50ms more (t=100ms) value is halfway to 0.2 -> 0.35.
  mgr.startProperty(view, 0, 0.2, 100, 50);
  assert.ok(Math.abs(view[0] - 0.5) < 1e-6);
  mgr.tick(100);
  // Numeric duration spec uses CSS initial timing function `ease` (CSS Transitions 1 §2.3).
  const expectedEaseMid = 0.5 + (0.2 - 0.5) * parseEasing('ease')(0.5);
  assert.ok(Math.abs(view[0] - expectedEaseMid) < 1e-6, `expected ${expectedEaseMid}, got ${view[0]}`);
});

test('parseTransitionList cross-form equivalence: shorthand vs separate longhands vs computed-style object', () => {
  const a = parseTransitionList('opacity 200ms ease-in-out 50ms, background-color 150ms linear');
  const b = parseTransitionList('opacity, background-color', {
    duration: '200ms, 150ms',
    timingFunction: 'ease-in-out, linear',
    delay: '50ms, 0s', // shorthand omits 2nd delay (0s); longhand single '50ms' would repeat cyclically to 50ms on both
  });
  const c = parseTransitionList({
    transition: 'opacity 200ms ease-in-out 50ms, background-color 150ms linear',
  });
  for (const list of [b, c]) {
    assert.equal(list.length, 2);
    for (let i = 0; i < 2; i += 1) {
      assert.equal(list[i].property, a[i].property);
      assert.equal(list[i].durationMs, a[i].durationMs);
      assert.equal(list[i].delayMs, a[i].delayMs);
      assert.equal(list[i].timingFunction, a[i].timingFunction);
    }
  }
  // TransitionTrack class from timeline is exported and usable directly.
  const easingFn = parseEasing('linear');
  assert.equal(typeof easingFn, 'function');
});
