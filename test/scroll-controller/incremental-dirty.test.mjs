import test from 'node:test';
import assert from 'node:assert/strict';
import { createScrollCoordinator } from '../../src/scroll-controller/controller.mjs';
import { createScrollContainer } from '../../src/scroll-controller/scroll-model.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { setOffset, getOffset, absoluteRect } from '../../src/runtime/geometry.mjs';
import { LayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';

test('M120 increment gate: pure scroll write on 2000-node tree visits O(1) nodes, no sticky eval', () => {
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 300 },
    contentSize: { w: 200, h: 100000 },
  });
  for (let i = 0; i < 2000; i += 1) {
    coord.registerChild(`n-${i}`, { localX: 0, localY: i * 50, width: 100, height: 40 });
  }
  coord.registerChild('sticky-0', { localX: 0, localY: 100, width: 200, height: 30, stickyTop: 10 });

  // Baseline commit: this is allowed to be O(N) (culling/materialization), then reset counters.
  coord.commit();
  coord.resetIncMetrics();

  const beforeWrite = coord.getIncMetrics();
  assert.equal(beforeWrite.nodeVisitCount, 0);
  assert.equal(beforeWrite.stickyEvalCount, 0);
  assert.equal(beforeWrite.originSyncCount, 0);

  // Pure write: must not scan children, evaluate sticky, or sync the origin table.
  const res = coord.setScroll(0, 100);
  assert.equal(res.changed, true);
  assert.equal(res.kernelSteps, 0);
  assert.equal(res.kernelDeltaCalls, 0);
  const afterWrite = coord.getIncMetrics();
  assert.equal(afterWrite.nodeVisitCount, 0, 'setScroll must not visit children');
  assert.equal(afterWrite.stickyEvalCount, 0, 'setScroll must not evaluate sticky constraints');
  assert.equal(afterWrite.originSyncCount, 0, 'setScroll must defer origin table sync');
  assert.equal(afterWrite.originTableDirty, true);
  assert.deepEqual(afterWrite.dirtyIntervalY, [0, 100]);
  assert.deepEqual(afterWrite.dirtyIntervalX, [0, 0]);

  // Single-node geometry read with neighbors clamped far offscreen: the read flushes pending
  // origins synchronously, but the rect itself is exact and kernel steps stay 0. (The flush is
  // allowed to materialize changed items; the O(1) guarantee pinned here is the write path
  // above plus the idle-read path below, where no flush work happens at all.)
  const rect = coord.readChildRect('n-100');
  assert.equal(rect.y, 5000 - 100);
  assert.equal(coord.kernelDeltaCalls, 0);
  assert.equal(coord.getMetricsSnapshot().kernelSteps, 0);

  // Idle read (no pending scroll, nothing to flush): exactly one node visit, no table re-sync.
  coord.resetIncMetrics();
  coord.readChildRect('n-101');
  const afterIdle = coord.getIncMetrics();
  assert.equal(afterIdle.nodeVisitCount, 1, 'idle single-node read computes one position');
  assert.ok(afterIdle.nodeVisitCount <= 2, 'idle read stays O(1), not O(N)');
  assert.equal(afterIdle.stickyEvalCount, 0, 'non-sticky read does not evaluate sticky');
  assert.equal(afterIdle.originSyncCount, 0, 'clean table read does not re-sync');
  assert.equal(coord.kernelDeltaCalls, 0);
  assert.equal(coord.getMetricsSnapshot().kernelSteps, 0);
});

test('M120 sticky switch frame: pinned before/after threshold crossing with exact boundaries', () => {
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 300 },
    contentSize: { w: 200, h: 2000 },
  });
  coord.registerChild('sticky', { localX: 0, localY: 100, width: 200, height: 30, stickyTop: 10 });
  coord.registerChild('flow', { localX: 0, localY: 100, width: 200, height: 30 });

  // localY=100, stickyTop=10 => threshold scrollTop = 90.
  const cases = [
    { scrollTop: 0, stickyY: 100, flowY: 100 },
    { scrollTop: 50, stickyY: 50, flowY: 50 },
    { scrollTop: 89, stickyY: 11, flowY: 11 },
    { scrollTop: 90, stickyY: 10, flowY: 10 },
    { scrollTop: 91, stickyY: 10, flowY: 9 },
    { scrollTop: 200, stickyY: 10, flowY: -100 },
    { scrollTop: 90, stickyY: 10, flowY: 10 },
    { scrollTop: 0, stickyY: 100, flowY: 100 },
  ];
  for (const c of cases) {
    coord.setScroll(0, c.scrollTop);
    coord.commit();
    assert.equal(coord.readChildRect('sticky').y, c.stickyY, `sticky at scrollTop=${c.scrollTop}`);
    assert.equal(coord.readChildRect('sticky').viewY, c.stickyY);
    assert.equal(coord.readChildRect('flow').y, c.flowY, `flow at scrollTop=${c.scrollTop}`);
    assert.equal(coord.kernelDeltaCalls, 0);
    assert.equal(coord.getMetricsSnapshot().kernelSteps, 0);
  }

  // Nonzero viewport origin: viewY stays pinned at stickyTop, screenY adds viewportRect.y.
  const off = createScrollCoordinator({
    viewportRect: { x: 0, y: 50, w: 200, h: 300 },
    contentSize: { w: 200, h: 1000 },
  });
  off.registerChild('s', { localX: 0, localY: 80, width: 50, height: 20, stickyTop: 10 });
  off.scrollTop = 200;
  off.commit();
  const r = off.readChildRect('s');
  assert.equal(r.viewY, 10);
  assert.equal(r.y, 60);
});

test('M120 nested scroll containers compose independently with separate dirty intervals', () => {
  const outer = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 300 },
    contentSize: { w: 200, h: 2000 },
  });
  outer.registerChild('outer-item', { localX: 0, localY: 400, width: 100, height: 50 });
  outer.registerChild('outer-sticky', { localX: 0, localY: 100, width: 200, height: 30, stickyTop: 5 });

  const inner = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 180, h: 200 },
    contentSize: { w: 180, h: 1000 },
  });
  inner.registerChild('inner-item', { localX: 0, localY: 300, width: 100, height: 50 });
  inner.registerChild('inner-sticky', { localX: 0, localY: 60, width: 180, height: 20, stickyTop: 0 });

  outer.setScroll(0, 150);
  outer.commit();
  assert.equal(outer.readChildRect('outer-item').y, 250);
  assert.equal(outer.readChildRect('outer-sticky').y, 5, 'outer sticky pinned at 5');

  inner.setScroll(0, 100);
  inner.commit();
  assert.equal(inner.readChildRect('inner-item').y, 200);
  assert.equal(inner.readChildRect('inner-sticky').y, 0, 'inner sticky pinned at 0');

  // Inner scroll must not disturb outer positions or dirty state.
  assert.equal(outer.readChildRect('outer-item').y, 250);
  assert.equal(outer.readChildRect('outer-sticky').y, 5);

  inner.setScroll(0, 9999);
  assert.equal(inner.scrollTop, 800, 'inner clamps to its own maxScroll');
  inner.commit();
  assert.equal(inner.readChildRect('inner-item').y, -500);
  assert.equal(inner.readChildRect('inner-sticky').y, 0);
  assert.equal(outer.scrollTop, 150, 'outer scroll untouched by inner clamping');
  assert.equal(outer.kernelDeltaCalls, 0);
  assert.equal(inner.kernelDeltaCalls, 0);
});

test('M120 DPR1/DPR2 coordinate conversion: model stays in CSS px, fractional scroll exact', () => {
  for (const dpr of [1, 2]) {
    const coord = createScrollCoordinator({
      viewportRect: { x: 0, y: 0, w: 200, h: 300 },
      contentSize: { w: 200, h: 2000 },
    });
    coord.registerChild('item', { localX: 0, localY: 500, width: 100, height: 50, depth: dpr });
    // Fractional CSS px scroll (subpixel at DPR1, half-device-px at DPR2) stays exact.
    coord.setScroll(0, 100.5);
    coord.commit();
    const y = coord.readChildRect('item').y;
    assert.equal(y, 399.5, `DPR${dpr}: CSS px y = localY - scrollTop`);
    assert.equal(y * dpr, (500 - 100.5) * dpr, `DPR${dpr}: device px scales linearly`);
    assert.equal(coord.readChildRect('item').viewY, 399.5);
    assert.equal(coord.kernelDeltaCalls, 0);
  }
});

test('M120 scrollTop clamp after mid-flight content shrink and child height growth', () => {
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 200, h: 1000 },
  });
  coord.registerChild('tail', { localX: 0, localY: 800, width: 100, height: 50 });
  coord.scrollTop = 700;
  coord.commit();
  assert.equal(coord.readChildRect('tail').y, 100);

  // Shrink content under the current offset: commit re-clamps and re-origins exactly once.
  coord.setContentSize({ w: 200, h: 400 });
  assert.equal(coord.scrollTop, 700, 'shrink does not eagerly rewrite scrollTop');
  const summary = coord.commit();
  assert.equal(coord.scrollTop, 200);
  assert.equal(coord.readChildRect('tail').y, 600);
  assert.equal(summary.kernelDeltaCalls, 0);

  // Grow a child height mid-flight, then shrink content below the new tail again.
  coord.updateChild('tail', { height: 80 });
  assert.equal(coord.readChildRect('tail').height, 80);
  coord.setContentSize({ w: 200, h: 300 });
  coord.commit();
  assert.equal(coord.scrollTop, 100, 'maxScroll = 300 - 200');
  assert.equal(coord.readChildRect('tail').y, 700);

  // Bounce to top and bottom: clamp holds at both ends.
  coord.scrollTo(0, 9999);
  assert.equal(coord.scrollTop, 100);
  coord.scrollTo(0, -50);
  assert.equal(coord.scrollTop, 0);
  coord.commit();
  assert.equal(coord.readChildRect('tail').y, 800);
  assert.equal(coord.getMetricsSnapshot().kernelSteps, 0);
});

test('M120 invalid scroll inputs throw and roll back offsets, origins, and dirty state', () => {
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 300 },
    contentSize: { w: 600, h: 2000 },
  });
  coord.registerChild('a', { localX: 10, localY: 300, width: 100, height: 50 });
  coord.setScroll(20, 120);
  coord.commit();
  const before = { x: coord.scrollLeft, y: coord.scrollTop, rectY: coord.readChildRect('a').y };
  assert.equal(before.x, 20);
  assert.equal(before.y, 120);
  assert.equal(before.rectY, 180);
  coord.resetIncMetrics();

  // Note: `undefined` axis (and an object/array with no left/top/x/y fields) is the model's
  // documented "keep current value" object-unpack form (setScroll(x) scrolls only Y), so those
  // are not rejected inputs; every other non-finite or non-number axis must throw atomically
  // before either axis moves.
  const badInputs = [Number.NaN, Infinity, -Infinity, '100', null];
  for (const bad of badInputs) {
    assert.throws(() => coord.setScroll(bad, 200), TypeError, `setScroll(${String(bad)}, 200) throws`);
    assert.throws(() => coord.setScroll(30, bad), TypeError, `setScroll(30, ${String(bad)}) throws`);
    assert.throws(() => coord.scrollBy(bad, 10), TypeError, `scrollBy(${String(bad)}, 10) throws`);
  }
  // Object form with NaN fields must also throw atomically.
  assert.throws(() => coord.setScroll({ left: Number.NaN, top: 50 }), TypeError);
  assert.throws(() => coord.scrollBy({ left: 5, top: Infinity }), TypeError);

  assert.equal(coord.scrollLeft, before.x, 'scrollLeft rolled back after rejected writes');
  assert.equal(coord.scrollTop, before.y, 'scrollTop rolled back after rejected writes');
  assert.equal(coord.readChildRect('a').y, before.rectY, 'origin unchanged after rejected writes');
  const metrics = coord.getIncMetrics();
  assert.equal(metrics.nodeVisitCount, 1, 'only the final verification read visited a node');
  assert.equal(metrics.dirtyIntervalX, null, 'rejected writes leave no dirty interval');
  assert.equal(metrics.dirtyIntervalY, null);
  assert.equal(metrics.originTableDirty, false);
  assert.equal(coord.kernelDeltaCalls, 0);

  // Model-level rollback: direct ScrollModel rejects before mutating either axis.
  const m = createScrollContainer({
    viewportRect: { x: 0, y: 0, w: 100, h: 200 },
    contentSize: { w: 300, h: 1000 },
  });
  m.registerChild('m1', { localX: 0, localY: 400, width: 50, height: 20 });
  m.setScroll(10, 50);
  assert.throws(() => m.setScroll(Infinity, 999), TypeError);
  assert.equal(m.scrollLeft, 10);
  assert.equal(m.scrollTop, 50);
  assert.equal(m.readChildRect('m1').y, 350);
});

test('M120 geometry read without handles never triggers kernel steps and idle reads stay O(1)', () => {
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 300 },
    contentSize: { w: 200, h: 5000 },
  });
  for (let i = 0; i < 500; i += 1) {
    coord.registerChild(`h-${i}`, { localX: 0, localY: i * 20, width: 100, height: 20 });
  }
  coord.commit();
  coord.resetIncMetrics();

  // Pending flush on read: rect exact, kernel steps 0 (flush materialization itself is allowed
  // to be O(changed); the pinned O(1) gates are the write path and the idle read below).
  coord.scrollTop = 333;
  const rect = coord.readChildRect('h-250');
  assert.equal(rect.y, 5000 - 333);
  assert.equal(coord.syncFlushCount, 1, 'pending scroll flushes once on read');
  assert.equal(coord.kernelDeltaCalls, 0);
  assert.equal(coord.getMetricsSnapshot().kernelSteps, 0);

  coord.resetIncMetrics();
  const idle = coord.readChildRect('h-251');
  assert.equal(idle.y, 5020 - 333);
  const metrics = coord.getIncMetrics();
  assert.equal(metrics.nodeVisitCount, 1, 'idle handle-less read computes one position');
  assert.ok(metrics.nodeVisitCount <= 3, `handle-less idle read stays O(1), got ${metrics.nodeVisitCount}`);
  assert.equal(metrics.stickyEvalCount, 0);
  assert.equal(metrics.originSyncCount, 0, 'idle read does not re-sync the origin table');
});

test('M120 R1 P1-1: external G0 tamper is detected and repaired on every geometry read (not just the first)', () => {
  const runtime = createRuntime({
    templates: [{
      templateId: 'scroll.card',
      componentShapeKey: 'shape:scroll-card',
      skeletonElementCount: 0,
      fields: [],
      slots: [],
    }],
  });
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 300, 'rect.x1': 100, 'rect.y1': 350,
  });
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 100, h: 200 },
    contentSize: { w: 100, h: 2000 },
  });
  coord.registerChild('a', { localX: 0, localY: 300, width: 100, height: 50, handle: h });
  coord.setScroll(0, 100);
  coord.commit();
  assert.equal(getOffset(h).y, -100);
  assert.equal(absoluteRect(h).y0, 200);
  assert.equal(coord.syncFlushCount, 0);

  // Round 1: tamper the applied offset, geometric read must flush and repair it.
  setOffset(h, 0, -50);
  let rect = coord.readChildRect('a');
  assert.equal(rect.y, 200);
  assert.equal(absoluteRect(h).y0, 200, 'round 1: tampered offset repaired to -100');
  assert.equal(getOffset(h).y, -100);
  assert.equal(coord.syncFlushCount, 1);

  // Round 2 (the R1 regression): tamper again after a successful repair.
  setOffset(h, 0, -50);
  rect = coord.readChildRect('a');
  assert.equal(rect.y, 200);
  assert.equal(absoluteRect(h).y0, 200, 'round 2: second tamper must not be silently accepted');
  assert.equal(getOffset(h).y, -100);
  assert.equal(coord.syncFlushCount, 2);

  // Round 3: detection must stay armed indefinitely, and idle reads must not flush.
  setOffset(h, 0, -50);
  rect = coord.readChildRect('a');
  assert.equal(absoluteRect(h).y0, 200);
  assert.equal(getOffset(h).y, -100);
  assert.equal(coord.syncFlushCount, 3);
  assert.equal(coord.readChildRect('a').y, 200);
  assert.equal(coord.syncFlushCount, 3, 'clean read does not flush');
  assert.equal(coord.kernelDeltaCalls, 0);
});

test('M120 R1 P1-1: external scheduler tamper is detected and repaired on every geometry read', () => {
  const scheduler = new LayoutScheduler({
    session: {
      sendDelta() { throw new Error('sendDelta must not be called for pure scroll'); },
      sendFull() { throw new Error('sendFull must not be called for pure scroll'); },
    },
  });
  scheduler.registerInstance({
    instanceId: 's-a',
    relativeRects: [0, 300, 100, 30],
    width: 100,
    height: 30,
  });
  scheduler.flush('init');
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 100, h: 200 },
    contentSize: { w: 100, h: 2000 },
  });
  coord.registerChild('s-a', {
    localX: 0, localY: 300, width: 100, height: 30, instanceId: 's-a', scheduler,
  });
  coord.setScroll(0, 100);
  coord.commit();
  assert.equal(scheduler.getInstance('s-a').originY, -100);
  assert.equal(scheduler.getRect('s-a').y, 200);
  assert.equal(coord.syncFlushCount, 0);

  setOriginTamper(scheduler, -50);
  let rect = coord.readChildRect('s-a');
  assert.equal(rect.y, 200);
  assert.equal(scheduler.getInstance('s-a').originY, -100, 'round 1 scheduler origin repaired');
  assert.equal(scheduler.getRect('s-a').y, 200);
  assert.equal(coord.syncFlushCount, 1);

  setOriginTamper(scheduler, -50);
  rect = coord.readChildRect('s-a');
  assert.equal(rect.y, 200);
  assert.equal(scheduler.getInstance('s-a').originY, -100, 'round 2 scheduler tamper repaired');
  assert.equal(scheduler.getRect('s-a').y, 200);
  assert.equal(coord.syncFlushCount, 2);

  assert.equal(coord.readChildRect('s-a').y, 200);
  assert.equal(coord.syncFlushCount, 2, 'clean read does not flush');
  assert.equal(coord.kernelDeltaCalls, 0);
  assert.equal(scheduler.metrics.kernelDeltaCalls, 0);
});

function setOriginTamper(scheduler, originY) {
  scheduler.setOrigin('s-a', 0, originY);
  scheduler.flush('tamper');
}

test('M120 R1 P1-2: retained setScroll result freezes originShift/items at write moment (memoized)', () => {
  const m = createScrollContainer({
    viewportRect: { x: 0, y: 0, w: 100, h: 200 },
    contentSize: { w: 100, h: 2000 },
  });
  m.registerChild('item', { localX: 0, localY: 300, width: 100, height: 50 });

  const res1 = m.setScroll(0, 100);
  assert.equal(res1.originShift.dy, -100);
  assert.equal(res1.items.length, 1);
  assert.equal(res1.items[0].originY, -100);
  assert.equal(res1.originDeltaY, -100);
  assert.equal(res1.items, res1.originShift.items, 'items and originShift.items share the frozen array');

  // Later scrolls (including a commit-equivalent origin-table sync) must not drift res1.
  const res2 = m.setScroll(0, 300);
  m.originOffsets;
  assert.equal(res1.originShift.dy, -100, 'retained originShift stays at first-write snapshot');
  assert.equal(res1.items.length, 1);
  assert.equal(res1.items[0].originY, -100);
  assert.equal(res1.originDeltaY, -100);
  assert.equal(res1.originShift.dy, res1.originDeltaY, 'originShift consistent with originDeltaY');

  assert.equal(res2.originShift.dy, -200);
  assert.equal(res2.items[0].originY, -300);
  assert.equal(res2.originDeltaY, -200);

  // Delayed first read: value must still be the write-moment snapshot, not current offsets.
  const m2 = createScrollContainer({
    viewportRect: { x: 0, y: 0, w: 100, h: 200 },
    contentSize: { w: 100, h: 2000 },
  });
  m2.registerChild('item', { localX: 0, localY: 300, width: 100, height: 50 });
  const delayed = m2.setScroll(0, 100);
  m2.setScroll(0, 300);
  assert.equal(delayed.originShift.dy, -100, 'first read after later scrolls still returns write snapshot');
  assert.equal(delayed.items[0].originY, -100);
  assert.equal(delayed.originDeltaY, -100);
});

test('M120 R1 P1-3: clampToBounds fast path exposes originShift/items/originDelta aliases as fresh objects', () => {
  const m = createScrollContainer({
    viewportRect: { x: 0, y: 0, w: 100, h: 200 },
    contentSize: { w: 100, h: 1000 },
  });
  m.registerChild('x', { localX: 0, localY: 300, width: 50, height: 20 });

  const fast = m.clampToBounds();
  assert.equal(fast.changed, false);
  assert.equal(fast.deltaX, 0);
  assert.equal(fast.deltaY, 0);
  assert.equal('originShift' in fast, true);
  assert.deepEqual(fast.originShift, { dx: 0, dy: 0, items: [], kernelSteps: 0, kernelDeltaCalls: 0 });
  assert.equal('items' in fast, true);
  assert.deepEqual(fast.items, []);
  assert.equal(fast.originDeltaX, 0);
  assert.equal(fast.originDeltaY, 0);
  assert.equal(fast.kernelSteps, 0);
  assert.equal(fast.kernelDeltaCalls, 0);
  assert.equal(fast.sendDeltaCalls, 0);
  assert.equal(Object.prototype.propertyIsEnumerable.call(fast, 'originShift'), false);

  // Each fast-path return owns a fresh items array: mutating one must not pollute the next.
  fast.items.push('polluted');
  fast.originShift.items.push('polluted');
  const fast2 = m.clampToBounds();
  assert.deepEqual(fast2.items, []);
  assert.notEqual(fast2.items, fast.items);
  assert.notEqual(fast2.originShift, fast.originShift);

  // Still a pure clamp: in-bounds offset is untouched and no origin work is triggered.
  m.setScroll(0, 500);
  const clamped = m.clampToBounds();
  assert.equal(m.scrollTop, 500);
  assert.equal(clamped.changed, false);
  assert.equal(clamped.originShift.dy, 0);
  assert.deepEqual(clamped.items, []);
});

test('M120 R1: idle read with targets probes only the target set, never the full child table', () => {
  const runtime = createRuntime({
    templates: [{
      templateId: 'scroll.card',
      componentShapeKey: 'shape:scroll-card',
      skeletonElementCount: 0,
      fields: [],
      slots: [],
    }],
  });
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 300, 'rect.x1': 100, 'rect.y1': 350,
  });
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 100, h: 200 },
    contentSize: { w: 100, h: 100000 },
  });
  for (let i = 0; i < 500; i += 1) {
    coord.registerChild(`n-${i}`, { localX: 0, localY: i * 50, width: 100, height: 40 });
  }
  coord.registerChild('tgt', { localX: 0, localY: 300, width: 100, height: 50, handle: h });
  coord.setScroll(0, 100);
  coord.commit();
  coord.resetIncMetrics();

  // One position for the drift probe of the single target + one for the rect itself.
  // A full-table scan would visit ~501 nodes here.
  const rect = coord.readChildRect('tgt');
  assert.equal(rect.y, 200);
  const metrics = coord.getIncMetrics();
  assert.ok(metrics.nodeVisitCount <= 3, `idle target read stays O(targets), got ${metrics.nodeVisitCount}`);
  assert.equal(metrics.originSyncCount, 0);
  assert.equal(coord.syncFlushCount, 0);

  coord.resetIncMetrics();
  coord.readChildRect('n-10');
  const afterPlain = coord.getIncMetrics();
  assert.ok(afterPlain.nodeVisitCount <= 3, `idle plain read stays O(targets), got ${afterPlain.nodeVisitCount}`);
});
