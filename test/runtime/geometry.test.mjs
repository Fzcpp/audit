import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import {
  DIRTY_GEOM,
} from '../../src/runtime/dirty.mjs';
import {
  absoluteRect,
  canUseG0,
  g0MissReason,
  getOffset,
  hitTest,
  invalidateG0,
  relativeRect,
  resolveG0Route,
  setG0Guard,
  setOffset,
} from '../../src/runtime/geometry.mjs';
import {
  FALLBACK_REASON_CODES,
  createMetrics,
} from '../../src/runtime/metrics.mjs';

function makeRuntime() {
  const metrics = createMetrics();
  const runtime = createRuntime({
    templates: [{
      templateId: 'geo.box',
      componentShapeKey: 'shape:geo',
      skeletonElementCount: 0,
      fields: [],
      slots: [],
    }],
    metrics,
  });
  return { runtime, metrics };
}

function mountBox(runtime, values = {}) {
  return runtime.mountInstance('geo.box', {
    'rect.x0': 10,
    'rect.y0': 20,
    'rect.x1': 110,
    'rect.y1': 70,
    ...values,
  });
}

test('relativeRect reads rect fields as f32 and setOffset updates f32 offset without touching base fields', () => {
  const { runtime } = makeRuntime();
  const h = mountBox(runtime);

  const rel = relativeRect(h);
  assert.deepEqual(rel, { x0: 10, y0: 20, x1: 110, y1: 70, width: 100, height: 50 });
  assert.deepEqual(absoluteRect(h), rel);

  const res = setOffset(h, 5.5, -3.25);
  assert.deepEqual(res, { x: 5.5, y: -3.25, changed: true });
  assert.deepEqual(getOffset(h), { x: 5.5, y: -3.25 });
  assert.deepEqual(absoluteRect(h), { x0: 15.5, y0: 16.75, x1: 115.5, y1: 66.75, width: 100, height: 50 });
  assert.deepEqual(relativeRect(h), rel, 'base rect fields unchanged by G0 offset');

  let dirty = runtime.getDirty(h);
  assert.equal(dirty.geom, true);
  assert.equal(dirty.field, false);
  assert.equal(dirty.flags, DIRTY_GEOM);
  assert.deepEqual(dirty.dirtyRanges, []);
  runtime.takeDirty(h);

  const same = setOffset(h, 5.5, -3.25);
  assert.equal(same.changed, false);
  assert.equal(runtime.getDirty(h).flags, 0);
  assert.throws(() => setOffset(h, NaN, 0), /setOffset\.x: expected finite number/);
  assert.throws(() => setOffset(h, 0, Infinity), /setOffset\.y: expected finite number/);
});

test('absoluteRect uses f32 arithmetic and promises only the <=0.5px box gate, not cross-path bit equality', () => {
  const { runtime } = makeRuntime();
  const h = mountBox(runtime, {
    'rect.x0': 0.1,
    'rect.y0': 0.1,
    'rect.x1': 10.3,
    'rect.y1': 5.7,
  });
  setOffset(h, 0.2, 0.3);
  const rect = absoluteRect(h);
  const baseX0 = Math.fround(0.1);
  const offX = Math.fround(0.2);
  assert.equal(rect.x0, Math.fround(baseX0 + offX));
  // The double-precision sum differs in the last bits from the f32 step-wise
  // composition; this is exactly why G0 only promises the <= 0.5px box gate.
  assert.notEqual(rect.x0, baseX0 + offX);
  assert.ok(Math.abs(rect.x0 - (baseX0 + offX)) < 1e-6);
  assert.equal(rect.width, Math.fround(rect.x1 - rect.x0));
  assert.equal(rect.height, Math.fround(rect.y1 - rect.y0));
  for (const value of [rect.x0, rect.y0, rect.x1, rect.y1, rect.width, rect.height]) {
    assert.equal(value, Math.fround(value), 'every coordinate is an f32 value');
  }
  assert.ok(Math.abs(rect.x0 - 0.3) <= 0.5);
  assert.ok(Math.abs(rect.y0 - 0.4) <= 0.5);
  assert.ok(Math.abs(rect.width - 10.2) <= 0.5);
  assert.ok(Math.abs(rect.height - 5.6) <= 0.5);
});

test('canUseG0 compares the guard against the instance G0 baseline and exposes miss reasons', () => {
  const { runtime, metrics } = makeRuntime();
  const h = mountBox(runtime);
  const guard = { widthChanged: false, advancesChanged: false, metricsRev: 0, rootPx: 16 };

  assert.equal(canUseG0(h, guard), true);
  assert.equal(canUseG0(runtime.store.getG0State(h), guard), true);
  assert.deepEqual(resolveG0Route(h, guard), { tier: 1, useL2: false, reason: null });
  assert.equal(g0MissReason(h, guard), null);

  assert.equal(canUseG0(h, { ...guard, widthChanged: true }), false);
  assert.equal(g0MissReason(h, { ...guard, widthChanged: true }), 'g0-width-or-advance-changed');
  assert.deepEqual(resolveG0Route(h, { ...guard, widthChanged: true }), {
    tier: 2,
    useL2: true,
    reason: 'g0-width-or-advance-changed',
  });

  assert.equal(canUseG0(h, { ...guard, advancesChanged: true }), false);
  assert.equal(g0MissReason(h, { ...guard, advancesChanged: true }), 'g0-width-or-advance-changed');
  assert.equal(canUseG0(h, { ...guard, metricsRev: 1 }), false);
  assert.equal(g0MissReason(h, { ...guard, metricsRev: 1 }), 'g0-global-epoch-changed');
  assert.equal(canUseG0(h, { ...guard, rootPx: 18 }), false);
  assert.equal(g0MissReason(h, { ...guard, rootPx: 18 }), 'g0-global-epoch-changed');
  assert.equal(canUseG0(h, { widthChanged: false }), false);
  assert.equal(g0MissReason(h, { widthChanged: false }), 'g0-guard-invalid');
  assert.equal(canUseG0(h, null), false);

  setG0Guard(h, { metricsRev: 5, rootPx: 20 });
  assert.equal(canUseG0(h, { widthChanged: false, advancesChanged: false, metricsRev: 5, rootPx: 20 }), true);
  assert.equal(canUseG0(h, guard), false);

  invalidateG0(h);
  assert.equal(canUseG0(h, { widthChanged: false, advancesChanged: false, metricsRev: 5, rootPx: 20 }), false);
  assert.equal(g0MissReason(h, { widthChanged: false, advancesChanged: false, metricsRev: 5, rootPx: 20 }), 'g0-invalid');
  assert.equal(metrics.snapshot().tierCounts.l1, 0);
});

test('updateGeometryOffset routes to tier 2 without mutating offset when the G0 guard fails', () => {
  const { runtime, metrics } = makeRuntime();
  const h = mountBox(runtime);
  const goodGuard = { widthChanged: false, advancesChanged: false, metricsRev: 0, rootPx: 16 };

  const ok = runtime.updateGeometryOffset(h, 4, 6, goodGuard);
  assert.equal(ok.tier, 1);
  assert.equal(ok.changed, true);
  assert.deepEqual(ok.offset, { x: 4, y: 6 });
  assert.deepEqual(ok.rect, { x0: 14, y0: 26, x1: 114, y1: 76, width: 100, height: 50 });
  assert.deepEqual(getOffset(h), { x: 4, y: 6 });
  runtime.takeDirty(h);

  const missWidth = runtime.updateGeometryOffset(h, 9, 9, { ...goodGuard, widthChanged: true });
  assert.equal(missWidth.tier, 2);
  assert.equal(missWidth.reason, 'g0-width-or-advance-changed');
  assert.equal(missWidth.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(missWidth.changed, false);
  assert.deepEqual(getOffset(h), { x: 4, y: 6 });
  assert.equal(runtime.getDirty(h).flags, 0);

  const missEpoch = runtime.updateGeometryOffset(h, 1, 1, { ...goodGuard, rootPx: 99 });
  assert.equal(missEpoch.tier, 2);
  assert.equal(missEpoch.reason, 'g0-global-epoch-changed');
  assert.equal(missEpoch.reasonCode, FALLBACK_REASON_CODES.GLOBAL_EPOCH_CHANGED);
  assert.deepEqual(getOffset(h), { x: 4, y: 6 });

  const snap = metrics.snapshot();
  assert.equal(snap.tierCounts.l1, 1);
  assert.equal(snap.tierCounts.l2, 2);
  assert.equal(snap.tierCounts.l1ToL2, 1);
  assert.equal(snap.fallbackCounts[FALLBACK_REASON_CODES.L1_ADMISSION_FAIL], 1);
  assert.equal(snap.fallbackCounts[FALLBACK_REASON_CODES.GLOBAL_EPOCH_CHANGED], 1);
  assert.throws(() => runtime.updateGeometryOffset(h, NaN, 0, goodGuard), /dx must be a finite number/);
  assert.throws(() => runtime.updateGeometryOffset(h, 0, '1', goodGuard), /dy must be a finite number/);
});

test('hitTest scans the order list topmost-first with visibility and absolute rects', () => {
  const { runtime } = makeRuntime();
  const bottom = mountBox(runtime, { 'rect.x0': 0, 'rect.y0': 0, 'rect.x1': 100, 'rect.y1': 100 });
  const top = mountBox(runtime, { 'rect.x0': 20, 'rect.y0': 20, 'rect.x1': 80, 'rect.y1': 80 });
  const hidden = mountBox(runtime, { 'rect.x0': 0, 'rect.y0': 0, 'rect.x1': 100, 'rect.y1': 100 });
  runtime.writeField(hidden, 'visibleFlag', 0);
  runtime.takeDirty(hidden);
  runtime.takeDirty(bottom);
  runtime.takeDirty(top);

  const order = [bottom, top, hidden];
  assert.equal(hitTest(order, 30, 30), top);
  assert.equal(hitTest(order, 5, 5), bottom);
  assert.equal(hitTest(order, 200, 200), null);
  assert.equal(runtime.hitTest(30, 30, order), top);
  assert.equal(runtime.hitTest(30, 30), top, 'runtime default order is mount order');

  runtime.writeField(top, 'visibleFlag', 0);
  assert.equal(hitTest(order, 30, 30), bottom);

  runtime.writeField(top, 'visibleFlag', 1);
  setOffset(top, 100, 100);
  assert.equal(hitTest(order, 30, 30), bottom, 'offset moves the absolute rect');
  assert.equal(hitTest(order, 125, 125), top);

  const stale = runtime.mountInstance('geo.box', {
    'rect.x0': 500,
    'rect.y0': 500,
    'rect.x1': 510,
    'rect.y1': 510,
  });
  assert.equal(hitTest([bottom, stale], 50, 50), bottom);
  runtime.unmountInstance(stale);
  assert.equal(hitTest([bottom, stale], 50, 50), bottom, 'stale handles are skipped');

  assert.throws(() => hitTest('nope', 1, 1), /iterable of instance handles/);
  assert.throws(() => hitTest(order, NaN, 1), /hitTest\.x: expected finite number/);
  assert.throws(() => hitTest(order, 1, Infinity), /hitTest\.y: expected finite number/);
});
