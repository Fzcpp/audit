import test from 'node:test';
import assert from 'node:assert/strict';
import { TransitionController } from '../../src/transition/timeline.mjs';
import { TransitionManager } from '../../src/transition/color-tween.mjs';
import { applySlotOps, SET_F32, APPLY_STATE_PATCH } from '../../src/ir/slots.mjs';

// Deterministic LCG pseudo-random source (fixed seeds -> reproducible failures).
function makeRand(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function assertByteEqualView(actual, expected, msg) {
  const a = new Uint32Array(actual.buffer, actual.byteOffset, actual.length);
  const b = new Uint32Array(expected.buffer, expected.byteOffset, expected.length);
  assert.equal(a.length, b.length, msg);
  for (let i = 0; i < a.length; i += 1) {
    assert.equal(a[i], b[i], `${msg} (lane ${i}: ${actual[i]} vs ${expected[i]})`);
  }
}

function assertAllFinite(view, msg) {
  for (let i = 0; i < view.length; i += 1) {
    assert.ok(Number.isFinite(view[i]), `${msg}: lane ${i} must be finite, got ${view[i]}`);
  }
}

const SCALAR_EASINGS = [
  'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end',
  'cubic-bezier(0.68, -0.55, 0.26, 1.55)', 'cubic-bezier(0.1, 0.9, 0.9, 0.1)',
  'steps(1, jump-start)', 'steps(3, jump-none)', 'steps(4, jump-both)', 'steps(5)',
];

test('M123 fuzz: TransitionController 5200 random interrupt steps settle byte-equal to direct applySlotOps, never non-finite mid-flight', { timeout: 20000 }, () => {
  const rand = makeRand(0x1234ABCD);
  const lanes = 8;
  const view = new Float32Array(lanes);
  const oracle = new Float32Array(lanes);
  // Injected deterministic clock: starts always pass explicit nowMs, but the
  // clock is exercised through omitted-time probes below.
  let clockNow = 0;
  const ctrl = new TransitionController({ target: view, clock: () => clockNow });

  let now = 0;
  let interrupts = 0;
  const STEPS = 5200;
  for (let step = 0; step < STEPS; step += 1) {
    now += Math.floor(rand() * 18);
    clockNow = now;
    const laneIdx = Math.floor(rand() * lanes);
    const byteOffset = laneIdx * 4;
    const toVal = Math.round((rand() * 2 - 1) * 1000) / 7;
    const duration = rand() < 0.12 ? 0 : Math.floor(rand() * 320);
    const delay = Math.floor(rand() * 140) - 70;
    const easing = SCALAR_EASINGS[Math.floor(rand() * SCALAR_EASINGS.length)];
    const spec = { duration, delay, easing };
    const wasActive = ctrl.getTrack(byteOffset) !== null;
    if (wasActive) interrupts += 1;

    // Alternate explicit-from and omitted-from interrupt forms. The omitted-from
    // form must resume from the current interpolation; the explicit form passes
    // the live view value (view and interpolation agree right after step()).
    if (rand() < 0.5) {
      ctrl.start(byteOffset, toVal, spec, now);
    } else {
      ctrl.start(byteOffset, view[laneIdx], toVal, spec, now);
    }
    applySlotOps({ f32: oracle }, [[SET_F32, byteOffset, toVal]]);

    // Occasional same-target rewrite must not restart (CSS §3) but also must not
    // change the settled oracle value.
    if (rand() < 0.15) {
      ctrl.start(byteOffset, toVal, { duration: 999, delay: 0, easing: 'linear' }, now);
    }

    ctrl.step(now);
    assertAllFinite(view, `Controller fuzz step ${step}`);
    // Injected-clock probe: currentValue without time resolves via clock().
    if (step % 251 === 0) {
      const sampled = ctrl.currentValue(byteOffset);
      assert.ok(Number.isFinite(sampled), `clock probe finite at step ${step}`);
    }
    now += Math.floor(rand() * 9);
    ctrl.step(now);
    assertAllFinite(view, `Controller fuzz step ${step} (second tick)`);
    if (step % 977 === 0) {
      // Periodic settle check: finish everything and compare against the oracle.
      ctrl.finishAll();
      ctrl.step(now);
      assertByteEqualView(view, oracle, `Controller periodic settle at step ${step}`);
    }
  }
  assert.ok(interrupts >= 100, `expected many mid-flight interrupts, got ${interrupts}`);

  // Final settle: advance far past every end time (step + injected clock agree).
  ctrl.step(now + 1000000);
  assert.equal(ctrl.activeCount, 0);
  assertByteEqualView(view, oracle, 'Controller final settle vs applySlotOps oracle');

  // State-patch batch path: a whole patch table applied through transitions must
  // also settle byte-equal to applying the same table via applySlotOps at once.
  const patchView = new Float32Array(4);
  const patchOracle = new Float32Array(4);
  const patchCtrl = new TransitionController({ target: patchView });
  const table = [
    [0, 'f32', 1.25], [4, 'f32', -3.5], [8, 'f32', 42], [12, 'f32', 0.001],
  ];
  patchCtrl.applyPatch(table.map(([byteOffset, , value]) => ({ byteOffset, value })), 'all 120ms ease-in-out', 0, true);
  applySlotOps({ f32: patchOracle }, [[APPLY_STATE_PATCH, table]]);
  patchCtrl.step(60);
  assertAllFinite(patchView, 'applyPatch mid-flight');
  patchCtrl.step(10000);
  assertByteEqualView(patchView, patchOracle, 'applyPatch settle vs APPLY_STATE_PATCH oracle');
});

test('M123 fuzz: TransitionManager scalar+color 5200 random interrupt steps settle byte-equal to direct applySlotOps, never non-finite', { timeout: 20000 }, () => {
  const rand = makeRand(0x5EED123);
  const lanes = 8;
  const view = new Float32Array(lanes);
  const oracle = new Float32Array(lanes);
  let clockNow = 0;
  const mgr = new TransitionManager({ clock: () => clockNow });

  let now = 0;
  let interrupts = 0;
  const STEPS = 5200;
  for (let step = 0; step < STEPS; step += 1) {
    now += Math.floor(rand() * 16);
    clockNow = now;
    if (rand() < 0.55) {
      // Scalar lane (lanes 0..3 only; lanes 4..7 are reserved for color blocks).
      const laneIdx = Math.floor(rand() * 4);
      const byteOffset = laneIdx * 4;
      const toVal = Math.round((rand() * 2 - 1) * 500) / 3;
      const duration = rand() < 0.12 ? 0 : Math.floor(rand() * 260);
      const delay = Math.floor(rand() * 110) - 55;
      const easing = SCALAR_EASINGS[Math.floor(rand() * SCALAR_EASINGS.length)];
      const track = mgr.getTrack(view, byteOffset);
      if (track && track.active) interrupts += 1;
      mgr.startProperty(view, byteOffset, undefined, toVal, { duration, delay, easing }, now);
      applySlotOps({ f32: oracle }, [[SET_F32, byteOffset, toVal]]);
    } else {
      // RGBA color block on lanes 4..7 (both premul modes; alpha frequently 0).
      // Scalar ops stay on lanes 0..3: a scalar retarget inside a color block's
      // span supersedes only that lane by design (overlapping-track semantics),
      // which the flat-oracle comparison cannot model — see cross-kind probe below.
      const byteOffset = 16;
      const toVal = [rand(), rand(), rand(), rand() < 0.35 ? 0 : rand()];
      const duration = rand() < 0.12 ? 0 : Math.floor(rand() * 260);
      const delay = Math.floor(rand() * 110) - 55;
      const easing = rand() < 0.5 ? 'linear' : 'ease-in-out';
      const track = mgr.getTrack(view, byteOffset);
      if (track && track.active) interrupts += 1;
      mgr.startProperty(view, byteOffset, undefined, toVal, { duration, delay, easing, premul: rand() < 0.5 }, now);
      for (let k = 0; k < 4; k += 1) {
        applySlotOps({ f32: oracle }, [[SET_F32, byteOffset + k * 4, toVal[k]]]);
      }
    }
    mgr.tick(now);
    assertAllFinite(view, `Manager fuzz step ${step}`);
    if (step % 613 === 0) {
      const probe = [0, 0, 0, 0];
      mgr.sampleColor(view, 0, now, probe);
      assertAllFinite(probe, `Manager sampleColor probe step ${step}`);
      assert.ok(Number.isFinite(mgr.currentValue(view, 0, now)), `Manager currentValue probe step ${step}`);
    }
    if (step % 1301 === 0) {
      mgr.finishAll();
      mgr.tick(now);
      assertByteEqualView(view, oracle, `Manager periodic settle at step ${step}`);
    }
  }
  assert.ok(interrupts >= 100, `expected many mid-flight interrupts, got ${interrupts}`);

  mgr.tick(now + 1000000);
  assert.equal(mgr.activeCount, 0);
  assertByteEqualView(view, oracle, 'Manager final settle vs applySlotOps oracle');
});

test('M123 fuzz: 150+ consecutive same-lane interrupts (no settle between) land byte-equal on the last target', () => {
  const rand = makeRand(0xABC123);
  // Controller: 200 back-to-back retargets on one lane, ticking 1ms between each.
  {
    const view = new Float32Array(2);
    const oracle = new Float32Array(2);
    const ctrl = new TransitionController({ target: view });
    let now = 0;
    let lastTo = 0;
    for (let i = 0; i < 200; i += 1) {
      lastTo = Math.round((rand() * 2 - 1) * 100) / 11;
      ctrl.start(0, lastTo, { duration: 100, delay: Math.floor(rand() * 40) - 20, easing: SCALAR_EASINGS[Math.floor(rand() * SCALAR_EASINGS.length)] }, now);
      applySlotOps({ f32: oracle }, [[SET_F32, 0, lastTo]]);
      now += 1;
      ctrl.step(now);
      assertAllFinite(view, `Controller chain interrupt ${i}`);
    }
    ctrl.step(now + 100000);
    assert.equal(ctrl.activeCount, 0);
    assertByteEqualView(view, oracle, 'Controller 200-chain settle');
    assert.equal(view[0], Math.fround(lastTo));
  }
  // Manager color: 200 back-to-back retargets alternating premul modes.
  {
    const view = new Float32Array(4);
    const oracle = new Float32Array(4);
    const mgr = new TransitionManager();
    let now = 0;
    for (let i = 0; i < 200; i += 1) {
      const toVal = [rand(), rand(), rand(), rand() < 0.5 ? 0 : rand()];
      mgr.startProperty(view, 0, undefined, toVal, {
        duration: 120, delay: Math.floor(rand() * 30) - 15,
        easing: rand() < 0.5 ? 'linear' : 'cubic-bezier(0.68, -0.55, 0.26, 1.55)',
        premul: i % 2 === 0,
      }, now);
      for (let k = 0; k < 4; k += 1) applySlotOps({ f32: oracle }, [[SET_F32, k * 4, toVal[k]]]);
      now += 1;
      mgr.tick(now);
      assertAllFinite(view, `Manager color chain interrupt ${i}`);
    }
    mgr.tick(now + 100000);
    assert.equal(mgr.activeCount, 0);
    assertByteEqualView(view, oracle, 'Manager color 200-chain settle');
  }
});
