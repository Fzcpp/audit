import test from 'node:test';
import assert from 'node:assert/strict';
import { createScrollCoordinator } from '../../src/scroll-controller/controller.mjs';
import { createScrollContainer } from '../../src/scroll-controller/scroll-model.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { getOffset, setOffset, absoluteRect } from '../../src/runtime/geometry.mjs';

function makeModel() {
  return createScrollContainer({
    containerId: 'adv',
    viewportRect: { x: 0, y: 0, w: 200, h: 300 },
    contentSize: { w: 600, h: 2000 },
  });
}

function makeRuntime() {
  return createRuntime({
    templates: [{
      templateId: 'scroll.card',
      componentShapeKey: 'shape:adv-card',
      skeletonElementCount: 0,
      fields: [],
      slots: [],
    }],
  });
}

test('M181 unregisterChild of a never-applied target child does not throw and drops pending sync', () => {
  const runtime = makeRuntime();
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 300, 'rect.x1': 100, 'rect.y1': 330,
  });
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 300 },
    contentSize: { w: 200, h: 2000 },
  });
  coord.registerChild('a', { localX: 0, localY: 300, width: 100, height: 30, handle: h });
  coord.scrollTop = 100;
  // Child never applied: unappliedSyncCount/pending state exists, unregister must succeed.
  const removed = coord.unregisterChild('a');
  assert.equal(removed, true);
  assert.equal(coord.hasChild('a'), false);

  coord.commit();
  assert.throws(() => coord.readChildRect('a'), /unknown childKey/, 'unregistered child is gone');
});

test('M181 unregisterChild of an applied target child does not throw and stays idempotent', () => {
  const runtime = makeRuntime();
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 300, 'rect.x1': 100, 'rect.y1': 330,
  });
  const m = makeModel();
  m.registerChild('a', { localX: 0, localY: 300, width: 100, height: 30, handle: h });
  const write = m.setScroll(0, 100);
  m.applyOriginShiftToTargets(write.items);
  assert.equal(getOffset(h).y, -100);

  assert.equal(m.unregisterChild('a'), true);
  assert.equal(m.unregisterChild('a'), false, 'second unregister is a safe no-op');
  assert.equal(m.hasPendingTargetSync(), false, 'removed child no longer reports pending sync');
});

test('M181 viewportRect field mutation invalidates mapped origins (x/w/h/y)', () => {
  const runtime = makeRuntime();
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 100, 'rect.x1': 100, 'rect.y1': 130,
  });
  const m = makeModel();
  m.registerChild('a', { localX: 0, localY: 100, width: 100, height: 30, handle: h });
  m.scrollTop = 40;
  m.commit?.(); // model has no commit; use apply below
  const shift = m.computeOriginShift(0, 40, 0, 40, { includeUnapplied: true });
  m.applyOriginShiftToTargets(shift.items);
  assert.equal(absoluteRect(h).y0, 60);

  m.viewportRect.x = 25;
  m.viewportRect.y = 35;
  const shift2 = m.computeOriginShift(0, 40, 0, 40, { includeUnapplied: true });
  m.applyOriginShiftToTargets(shift2.items);
  assert.equal(absoluteRect(h).x0, 25, 'target base re-mapped after viewport x mutation');
  assert.equal(absoluteRect(h).y0, 95, 'target base re-mapped after viewport y mutation');
  assert.equal(m.readChildRect('a').x, 25);
  assert.equal(m.readChildRect('a').y, 95);
});

test('M181 setScroll/setOverflow reject invalid input atomically (other axis untouched)', () => {
  const m = makeModel();
  m.registerChild('a', { localX: 10, localY: 500, width: 100, height: 30 });
  m.setScroll(20, 100);
  const beforeY = m.readChildRect('a').y;

  assert.throws(() => m.setScroll({ left: 90, top: Number.NaN }), TypeError);
  assert.equal(m.scrollLeft, 20, 'valid axis must not move when sibling axis is invalid');
  assert.equal(m.scrollTop, 100);

  assert.throws(() => m.setScroll([90, 100]), TypeError);
  assert.equal(m.scrollLeft, 20);
  assert.equal(m.scrollTop, 100);

  assert.throws(() => m.setOverflow('bogus', 'visible'), RangeError);
  assert.equal(m.overflowY, 'auto', 'invalid first axis must not leave second axis applied');
  assert.equal(m.scrollTop, 100);

  assert.throws(() => m.setOverflow('visible', 'bogus'), RangeError);
  assert.equal(m.overflowX, 'auto');
  assert.equal(m.overflowY, 'auto');

  assert.equal(m.readChildRect('a').y, beforeY);
});

test('M181 retarget registration resets bases when handle identity changes', () => {
  const runtime = makeRuntime();
  const h1 = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 100, 'rect.x1': 100, 'rect.y1': 130,
  });
  const h2 = runtime.mountInstance('scroll.card', {
    'rect.x0': 50, 'rect.y0': 150, 'rect.x1': 150, 'rect.y1': 180,
  });
  const m = makeModel();
  m.registerChild('a', { localX: 0, localY: 100, width: 100, height: 30, handle: h1 });
  m.setScroll(0, 40);
  m.applyOriginShiftToTargets(m.computeOriginShift(0, 40, 0, 40, { includeUnapplied: true }).items);
  assert.equal(getOffset(h1).y, -40);

  // Same childKey, different handle at same localY: bases must come from h2's rect.
  // h2 base = (viewportY 0 + localY 100) - relY0 150 = -50; origin at scrollTop 40 is -40,
  // so the applied offset is -90 and the absolute position is 150 - 90 = 60 (= localY - 40).
  m.registerChild('a', { localX: 0, localY: 100, width: 100, height: 30, handle: h2 });
  m.applyOriginShiftToTargets(m.computeOriginShift(0, 40, 0, 40, { includeUnapplied: true }).items);
  assert.equal(getOffset(h2).y, -90, 'new handle receives base(-50) + origin(-40)');
  assert.equal(absoluteRect(h2).y0, 60, 'new handle absolute position equals localY - scrollTop');
});

test('M181 sticky drift repair re-applies absolute origin on flush', () => {
  const runtime = makeRuntime();
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 100, 'rect.x1': 100, 'rect.y1': 130,
  });
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 300 },
    contentSize: { w: 200, h: 2000 },
  });
  coord.registerChild('s', { localX: 0, localY: 100, width: 100, height: 30, handle: h, stickyTop: 10 });
  coord.scrollTop = 200;
  coord.commit();
  assert.equal(getOffset(h).y, -90, 'sticky pinned: origin = stickyTop - localY = -90');
  assert.equal(coord.readChildRect('s').y, 10);

  setOffset(h, 0, -50); // external tamper while pinned (scroll unchanged)
  const rect = coord.readChildRect('s');
  assert.equal(rect.y, 10);
  assert.equal(getOffset(h).y, -90, 'pinned drift repaired to absolute sticky origin, not delta');
});

test('M181 retained setScroll result with object x/y aliases stays frozen and consistent', () => {
  const m = makeModel();
  m.registerChild('a', { localX: 0, localY: 500, width: 100, height: 30 });
  const res = m.setScroll({ x: 30, y: 120 });
  assert.equal(res.scrollLeft, 30);
  assert.equal(res.scrollTop, 120);
  assert.equal(res.originDeltaX, -30);
  assert.equal(res.originDeltaY, -120);
  assert.equal(res.originShift.dx, -30);
  assert.equal(res.originShift.dy, -120);
  assert.equal(res.items[0].originX, -30);
  assert.equal(res.items[0].originY, -120);

  m.setScroll(0, 400);
  assert.equal(res.originShift.dy, -120, 'retained snapshot does not drift');
  assert.equal(res.items[0].originY, -120);
  assert.equal(res.items, res.originShift.items, 'lazy aliases share one frozen array');
});

test('M181 clampToBounds repeated calls are idempotent and alias-fresh', () => {
  const m = makeModel();
  m.registerChild('a', { localX: 0, localY: 500, width: 100, height: 30 });
  m.setScroll(0, 100);
  for (let i = 0; i < 3; i += 1) {
    const r = m.clampToBounds();
    assert.equal(r.changed, false);
    assert.equal(r.originDeltaY, 0);
    assert.deepEqual(r.items, []);
    assert.equal(m.scrollTop, 100);
    assert.equal(m.readChildRect('a').y, 400);
  }
  const r1 = m.clampToBounds();
  const r2 = m.clampToBounds();
  assert.notEqual(r1.items, r2.items);
  assert.notEqual(r1.originShift, r2.originShift);
});

test('M181 scroll event coalescing: no-change writes and post-destroy writes emit nothing', () => {
  const events = [];
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 100, h: 100 },
    contentSize: { w: 100, h: 1000 },
    onScrollEvent: (e) => events.push(e),
  });
  coord.scrollTop = 0; // no change
  assert.equal(coord.flushFrame(), 0, 'no-change write schedules no frame');
  coord.scrollTop = 50;
  assert.equal(coord.flushFrame(), 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].scrollTop, 50);

  coord.destroy();
  coord.scrollTop = 80;
  assert.equal(coord.flushFrame(), 0, 'destroyed coordinator schedules nothing');
  assert.equal(events.length, 1, 'no scroll event after destroy');
});

test('M181 viewportRect direct field writes reject invalid values without mutating', () => {
  const m = makeModel();
  m.registerChild('a', { localX: 0, localY: 100, width: 100, height: 30 });
  assert.throws(() => { m.viewportRect.w = -1; }, RangeError);
  assert.equal(m.viewportRect.w, 200, 'rejected width write leaves prior value intact');
  assert.throws(() => { m.viewportRect.x = Number.NaN; }, TypeError);
  assert.equal(m.viewportRect.x, 0);
  assert.equal(m.readChildRect('a').y, 100);
});

test('M181 stickyLeft drift repair re-applies absolute origin on flush', () => {
  const runtime = makeRuntime();
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 100, 'rect.y0': 0, 'rect.x1': 200, 'rect.y1': 30,
  });
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 300, h: 300 },
    contentSize: { w: 2000, h: 300 },
  });
  coord.registerChild('sx', { localX: 100, localY: 0, width: 100, height: 30, handle: h, stickyLeft: 10 });
  coord.scrollLeft = 200;
  coord.commit();
  assert.equal(getOffset(h).x, -90, 'stickyLeft pinned: origin = stickyLeft - localX = -90');
  assert.equal(coord.readChildRect('sx').x, 10);

  setOffset(h, -50, 0);
  const rect = coord.readChildRect('sx');
  assert.equal(rect.x, 10);
  assert.equal(getOffset(h).x, -90, 'pinned horizontal drift repaired to absolute origin');
});

test('M181 w/h-only viewport mutation does not wedge unapplied counter or degrade probes', () => {
  const runtime = makeRuntime();
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 100, 'rect.x1': 100, 'rect.y1': 130,
  });
  const m = makeModel();
  for (let i = 0; i < 30; i += 1) {
    m.registerChild(`n-${i}`, { localX: 0, localY: i * 50, width: 100, height: 20 });
  }
  m.registerChild('tgt', { localX: 0, localY: 100, width: 100, height: 30, handle: h });
  const write = m.setScroll(0, 40);
  m.applyOriginShiftToTargets(write.items);
  assert.equal(getOffset(h).y, -40);
  assert.equal(m.getIncMetrics().unappliedSyncCount, 0);

  // Baseline idle probe is target-set cheap (1 target out of 31 children).
  m.resetIncMetrics();
  assert.equal(m.hasPendingTargetSync(), false);
  assert.ok(m.getIncMetrics().nodeVisitCount <= 3,
    `baseline probe stays O(targets), got ${m.getIncMetrics().nodeVisitCount}`);

  // w-only direct write: sizes move no origin, so applied state must survive.
  m.viewportRect.w = 250;
  assert.equal(m.getIncMetrics().unappliedSyncCount, 0, 'w-only mutation must not wedge unappliedSyncCount');
  assert.equal(m.getIncMetrics().dirtyUnapplied, false, 'w-only mutation must not set dirtyUnapplied');
  m.resetIncMetrics();
  assert.equal(m.hasPendingTargetSync(), false);
  assert.ok(m.getIncMetrics().nodeVisitCount <= 3,
    `probe after w-only mutation stays O(targets), got ${m.getIncMetrics().nodeVisitCount}`);
  m.resetIncMetrics();
  assert.equal(m.hasPendingTargetSync(), false, 'repeated idle probe stays settled');
  assert.ok(m.getIncMetrics().nodeVisitCount <= 3,
    `repeated probe stays O(targets), got ${m.getIncMetrics().nodeVisitCount}`);

  // h-only direct write: same contract.
  m.viewportRect.h = 320;
  assert.equal(m.getIncMetrics().unappliedSyncCount, 0, 'h-only mutation must not wedge unappliedSyncCount');
  assert.equal(m.getIncMetrics().dirtyUnapplied, false);
  m.resetIncMetrics();
  assert.equal(m.hasPendingTargetSync(), false);
  assert.ok(m.getIncMetrics().nodeVisitCount <= 3,
    `probe after h-only mutation stays O(targets), got ${m.getIncMetrics().nodeVisitCount}`);

  // setViewportRect with only w/h: counter survives and probes settle cheap.
  m.setViewportRect({ w: 280, h: 340 });
  assert.equal(m.getIncMetrics().unappliedSyncCount, 0, 'setViewportRect w/h-only must not wedge unappliedSyncCount');
  assert.equal(m.hasPendingTargetSync(), false);
  m.resetIncMetrics();
  assert.equal(m.hasPendingTargetSync(), false);
  assert.ok(m.getIncMetrics().nodeVisitCount <= 3,
    `probe after setViewportRect w/h stays O(targets), got ${m.getIncMetrics().nodeVisitCount}`);

  // Positions untouched by size-only mutations.
  assert.equal(absoluteRect(h).y0, 60);
  assert.equal(absoluteRect(h).x0, 0);
});

test('M181 scrollBy rejects array argument atomically like setScroll', () => {
  const m = makeModel();
  m.registerChild('a', { localX: 0, localY: 500, width: 100, height: 30 });
  m.setScroll(20, 30);

  assert.throws(() => m.scrollBy([5, 7]), TypeError);
  assert.equal(m.scrollLeft, 20, 'array scrollBy must not silently no-op or move one axis');
  assert.equal(m.scrollTop, 30);

  // Valid forms still apply.
  const r1 = m.scrollBy({ left: 5, top: 7 });
  assert.equal(r1.changed, true);
  assert.equal(m.scrollLeft, 25);
  assert.equal(m.scrollTop, 37);
  const r2 = m.scrollBy(5, 3);
  assert.equal(r2.changed, true);
  assert.equal(m.scrollLeft, 30);
  assert.equal(m.scrollTop, 40);
});

test('M181 stickyLeft horizontal pinning mirrors stickyTop boundaries', () => {
  const m = makeModel();
  m.registerChild('sx', { localX: 100, localY: 0, width: 100, height: 30, stickyLeft: 10 });
  for (const [sx, expectedViewX] of [[0, 100], [89, 11], [90, 10], [91, 10], [300, 10], [0, 100]]) {
    m.setScroll(sx, 0);
    assert.equal(m.readChildRect('sx').viewX, expectedViewX, `stickyLeft at scrollLeft=${sx}`);
    assert.equal(m.readChildRect('sx').originX, expectedViewX - 100);
  }
});
