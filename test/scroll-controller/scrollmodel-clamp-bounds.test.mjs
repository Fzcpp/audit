import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ScrollModel,
  createScrollContainer,
} from '../../src/scroll-controller/scroll-model.mjs';
import { createScrollCoordinator } from '../../src/scroll-controller/controller.mjs';
import {
  computeAxisOverscroll,
  distributeScrollDelta,
} from '../../src/scroll-controller/overscroll-chain.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { getOffset, absoluteRect } from '../../src/runtime/geometry.mjs';

function makeModel(overrides = {}) {
  return createScrollContainer({
    containerId: 'clamp-panel',
    viewportRect: { x: 0, y: 0, w: 600, h: 400 },
    contentSize: { w: 1000, h: 1000 },
    overflowX: 'auto',
    overflowY: 'auto',
    ...overrides,
  });
}

function makeRuntime() {
  return createRuntime({
    templates: [{
      templateId: 'clamp.card',
      componentShapeKey: 'shape:clamp-card',
      skeletonElementCount: 0,
      fields: [],
      slots: [],
    }],
  });
}

function assertInBounds(m) {
  const maxX = m.overflowX === 'visible' ? 0 : Math.max(0, m.contentSize.w - m.clientWidth);
  const maxY = m.overflowY === 'visible' ? 0 : Math.max(0, m.contentSize.h - m.clientHeight);
  assert.ok(Number.isFinite(m.scrollLeft) && m.scrollLeft >= 0 && m.scrollLeft <= maxX,
    `scrollLeft ${m.scrollLeft} must be in [0, ${maxX}]`);
  assert.ok(Number.isFinite(m.scrollTop) && m.scrollTop >= 0 && m.scrollTop <= maxY,
    `scrollTop ${m.scrollTop} must be in [0, ${maxY}]`);
  assert.equal(Object.is(m.scrollLeft, -0), false, 'no -0 scrollLeft');
  assert.equal(Object.is(m.scrollTop, -0), false, 'no -0 scrollTop');
}

test('JS API scrollTop/scrollLeft property setters and setScroll clamp to [0, maxScroll] using clientHeight convention', () => {
  const m = makeModel({
    viewportRect: { x: 10, y: 20, w: 300, h: 400 },
    contentSize: { w: 1000, h: 1000 },
  });
  assert.equal(m.clientHeight, 400, 'clientHeight uses model clientHeight field convention');
  assert.equal(m.clientWidth, 300);
  assert.equal(m.scrollHeight, 1000);
  assert.equal(m.scrollWidth, 1000);
  assert.equal(m.maxScrollTop, 600, 'maxScrollTop = max(0, scrollHeight - clientHeight) = 1000 - 400');
  assert.equal(m.maxScrollLeft, 700);

  m.scrollTop = 99999;
  assert.equal(m.scrollTop, 600, 'setting el.scrollTop = 99999 on 1000px scrollHeight with 400px clientHeight sets 600px');
  m.scrollTop = -50;
  assert.equal(m.scrollTop, 0, 'setting el.scrollTop = -50 on non-rubberband model sets 0');

  m.scrollLeft = 99999;
  assert.equal(m.scrollLeft, 700);
  m.scrollLeft = -123.5;
  assert.equal(m.scrollLeft, 0);

  const setRes = m.setScroll(99999, 99999);
  assert.equal(setRes.scrollLeft, 700);
  assert.equal(setRes.scrollTop, 600);
  m.scrollTo(-1000, -1000);
  assert.equal(m.scrollLeft, 0);
  assert.equal(m.scrollTop, 0);

  for (const mode of ['auto', 'scroll', 'hidden']) {
    const s = makeModel({ overflowX: mode, overflowY: mode });
    s.scrollTop = 999999;
    s.scrollLeft = 999999;
    assert.equal(s.scrollTop, s.maxScrollTop);
    assert.equal(s.scrollLeft, s.maxScrollLeft);
    s.scrollTop = -999999;
    s.scrollLeft = -999999;
    assert.equal(s.scrollTop, 0);
    assert.equal(s.scrollLeft, 0);
  }

  const visible = makeModel({ overflowX: 'visible', overflowY: 'visible' });
  visible.scrollTop = 250;
  visible.scrollLeft = 250;
  assert.equal(visible.scrollTop, 0);
  assert.equal(visible.scrollLeft, 0);
  visible.overflowY = 'hidden';
  visible.scrollTop = 150;
  assert.equal(visible.scrollTop, 150, 'overflow hidden allows programmatic scroll clamped to bounds');
  visible.overflowY = 'visible';
  assert.equal(visible.scrollTop, 0, 'switching overflow to visible immediately re-clamps offset to 0');
});

test('overscroll config (auto/chain/contain/none) never stores rubberband offsets; bounce stays an affordance flag', () => {
  for (const mode of ['auto', 'chain', 'contain', 'none']) {
    const m = makeModel({ overscrollBehavior: mode });
    assert.equal(m.overscrollBehaviorX, mode);
    assert.equal(m.overscrollBehaviorY, mode);

    m.scrollTop = -50;
    assert.equal(m.scrollTop, 0, `${mode}: el.scrollTop = -50 clamps to 0 (model has no stored rubberband offset)`);
    m.scrollTop = 99999;
    assert.equal(m.scrollTop, 600, `${mode}: el.scrollTop above max clamps to maxScrollTop`);

    m.scrollBy(0, -100000);
    assert.equal(m.scrollTop, 0, `${mode}: programmatic scrollBy past top clamps to 0`);

    const atTop = computeAxisOverscroll(m.scrollTop, m.maxScrollTop, -50, m.overscrollBehaviorY);
    assert.equal(atTop.target, 0, `${mode}: axis target never goes negative`);
    assert.equal(atTop.applied, 0);
    assert.equal(atTop.bounce, mode === 'auto' || mode === 'contain');
    assert.equal(m.scrollTop, 0, 'bounce affordance never writes negative scrollTop');

    m.scrollTop = 600;
    const atBottom = computeAxisOverscroll(m.scrollTop, m.maxScrollTop, 50, m.overscrollBehaviorY);
    assert.equal(atBottom.target, 600);
    assert.equal(m.scrollTop, 600);
  }
});

test('content shrink maxScroll 500 -> 100 while scrollTop=480 re-clamps via clampToBounds/commit and syncs G0 origins once', () => {
  const runtime = makeRuntime();
  const h = runtime.mountInstance('clamp.card', {
    'rect.x0': 0, 'rect.y0': 950, 'rect.x1': 100, 'rect.y1': 990,
  });
  const coord = createScrollCoordinator({
    containerId: 'shrink-panel',
    viewportRect: { x: 0, y: 0, w: 400, h: 200 },
    contentSize: { w: 400, h: 700 }, // maxScrollTop = 700 - 200 = 500
  });
  coord.registerChild('tail', { localX: 0, localY: 950, width: 100, height: 40, handle: h });
  coord.scrollTop = 480;
  coord.commit();
  assert.equal(coord.scrollTop, 480);
  assert.equal(coord.readChildRect('tail').y, 950 - 480);
  assert.equal(getOffset(h).y, -480);

  // Shrink content height 700 -> 300 so maxScrollTop drops from 500 to 100 while scrollTop=480.
  coord.setContentSize({ w: 400, h: 300 });
  assert.equal(coord.maxScrollTop, 100, 'maxScrollTop immediately reflects shrunk content: 300 - 200 = 100');
  assert.equal(coord.scrollHeight, 300);
  assert.equal(coord.scrollTop, 480, 'setContentSize defers offset write-back per model contract');

  const clampRes = coord.model.clampToBounds();
  assert.equal(clampRes.changed, true);
  assert.equal(clampRes.deltaY, -380);
  assert.equal(coord.scrollTop, 100, 'clampToBounds re-clamps scrollTop from 480 to new maxScroll 100');
  assertInBounds(coord.model);
  coord.commit();
  assert.equal(absoluteRect(h).y0, 950 - 100, 'G0 handle lands at clamped offset 100 (localY 950 - 100)');
  assert.equal(coord.readChildRect('tail').y, 850);

  // Commit alone (no manual pre-clamp) must also re-clamp an out-of-range offset and emit one shift.
  coord.setContentSize({ w: 400, h: 250 }); // maxScrollTop = 50
  coord.scrollTop = 50;
  coord.commit();
  assert.equal(coord.model.getIncMetrics().originTableDirty, false);

  coord.setContentSize({ w: 400, h: 250 });
  // Put model into deferred stale state via content mutation while scrolled to max 500.
  coord.setContentSize({ w: 400, h: 700 });
  coord.scrollTop = 500;
  coord.commit();
  const shiftsBefore = [];
  const unsub = coord.model.subscribe((r) => shiftsBefore.push(r));
  coord.setContentSize({ w: 400, h: 300 }); // maxScrollTop = 100
  assert.equal(coord.scrollTop, 500);
  coord.commit();
  unsub();
  assert.equal(coord.scrollTop, 100);
  assert.equal(shiftsBefore.length, 1, 're-clamp notifies listeners once');
  assert.equal(shiftsBefore[0].deltaY, -400);
  assert.equal(shiftsBefore[0].originDeltaY, 400);

  // Shrink below clientHeight -> maxScrollTop = 0 -> clamps to exactly 0 (never negative).
  coord.setContentSize({ w: 400, h: 120 });
  assert.equal(coord.maxScrollTop, 0);
  coord.commit();
  assert.equal(coord.scrollTop, 0);
  assert.equal(coord.readChildRect('tail').y, 950, 'scrollTop 0 restores unscrolled content position');
  assertInBounds(coord.model);
});

test('deferred shrink window never leaks stale out-of-bounds offsets into geometry, culling, hitTest, or origin reads', () => {
  const runtime = makeRuntime();
  const h = runtime.mountInstance('clamp.card', {
    'rect.x0': 0, 'rect.y0': 900, 'rect.x1': 100, 'rect.y1': 940,
  });
  const m = makeModel({
    viewportRect: { x: 10, y: 20, w: 200, h: 200 },
    contentSize: { w: 200, h: 700 }, // maxScrollTop = 500
  });
  m.registerChild('c', { localX: 0, localY: 900, width: 100, height: 40, handle: h });
  const w = m.setScroll(0, 480);
  m.applyOriginShiftToTargets(w.items);
  assert.equal(m.readChildRect('c').y, 440);
  assert.equal(absoluteRect(h).y0, 440);

  // Direct contentSize field mutation shrinks maxScrollTop 500 -> 100 without calling clampToBounds.
  m.contentSize.h = 300;
  assert.equal(m.maxScrollTop, 100);
  assert.equal(m.scrollTop, 480, 'field mutation also defers offset write-back');

  const rect = m.readChildRect('c');
  assert.equal(m.scrollTop, 100, 'readChildRect re-clamps lingering scrollTop to [0, maxScroll]');
  assert.equal(rect.y, 20 + (900 - 100), 'readChildRect computes from clamped 100, never stale 480');
  m.applyOriginShiftToTargets(m.computeOriginShift(480, 480).items);
  assert.equal(getOffset(h).y, (20 + 900 - 900) - 100, 'handle offset = baseY(20) + origin(-100)');

  // buildCullItems on a fresh stale model re-clamps before producing cull rects.
  const m2 = makeModel({ viewportRect: { x: 0, y: 0, w: 200, h: 200 }, contentSize: { w: 200, h: 900 } });
  m2.registerChild('k', { localX: 0, localY: 700, width: 100, height: 40 });
  m2.scrollTop = 650; // maxScrollTop = 700
  m2.contentSize.h = 300; // maxScrollTop -> 100
  const cullItems = m2.buildCullItems();
  assert.equal(m2.scrollTop, 100, 'buildCullItems re-clamps lingering scrollTop');
  assert.equal(cullItems[0].rect.y, 700 - 100);

  // getChildOrigin + originOffsets on a fresh stale model.
  const m3 = makeModel({ viewportRect: { x: 5, y: 7, w: 200, h: 200 }, contentSize: { w: 200, h: 900 } });
  m3.registerChild('k', { localX: 0, localY: 700, width: 100, height: 40 });
  m3.scrollTop = 650;
  m3.setViewportRect({ h: 500 }); // viewport grows -> clientHeight 500 -> maxScrollTop = 900 - 500 = 400
  assert.equal(m3.maxScrollTop, 400);
  assert.deepEqual(m3.getChildOrigin('k'), { x: 0, y: -400 });
  assert.equal(m3.scrollTop, 400, 'viewport grow re-clamps via getChildOrigin');
  assert.equal(m3.originOffsets.get('k').y, -400);

  // getChildPosition + computeOriginShift default to clamped current offsets.
  const m4 = makeModel({ viewportRect: { x: 0, y: 0, w: 200, h: 200 }, contentSize: { w: 200, h: 1000 } });
  m4.registerChild('k', { localX: 0, localY: 900, width: 100, height: 40 });
  m4.scrollTop = 700; // maxScrollTop = 800
  m4.contentSize.h = 400; // maxScrollTop -> 200
  assert.equal(m4.getChildPosition('k').viewY, 900 - 200, 'getChildPosition defaults to clamped scrollTop');
  assert.equal(m4.scrollTop, 200);

  const m5 = makeModel({ viewportRect: { x: 0, y: 0, w: 200, h: 200 }, contentSize: { w: 200, h: 1000 } });
  m5.registerChild('k', { localX: 0, localY: 900, width: 100, height: 40 });
  m5.scrollTop = 700;
  m5.contentSize.h = 400; // maxScrollTop -> 200
  const shift = m5.computeOriginShift(0, 0);
  assert.equal(shift.dy, -200, 'computeOriginShift default to-offset clamps current scrollTop');
  assert.equal(shift.items[0].y, 900 - 200);
  assert.equal(m5.scrollTop, 200);

  // hitTest re-clamps before hit-testing and clampOffset is a pure non-mutating clamp.
  const m6 = makeModel({ viewportRect: { x: 0, y: 0, w: 200, h: 200 }, contentSize: { w: 200, h: 1000 } });
  m6.registerChild('k', { localX: 0, localY: 250, width: 100, height: 50 });
  m6.scrollTop = 100; // child view y = 150..200
  m6.contentSize.h = 400; // maxScrollTop -> 200 (still in bounds here)
  m6.setContentSize({ h: 350 }); // maxScrollTop -> 150
  m6.scrollTop = 150;
  m6.setContentSize({ h: 300 }); // maxScrollTop -> 100, child view y becomes 250 - 100 = 150
  const clampedOnly = m6.clampOffset(-50, 999);
  assert.deepEqual(clampedOnly, { scrollLeft: 0, scrollTop: 100 });
  assert.equal(m6.scrollTop, 150, 'clampOffset does not mutate model state');
  assert.equal(m6.hitTest(20, 160), 'k', 'hitTest clamps lingering 150 -> 100 so child [150..200] is hit');
  assert.equal(m6.scrollTop, 100);

  // hasPendingTargetSync repairs stale out-of-bounds scroll before probing target drift.
  m.scrollTop = 0;
  m.contentSize.h = 700;
  m.setScroll(0, 480);
  m.contentSize.h = 300; // maxScrollTop 100, handle still has baseY+origin from earlier state
  m.hasPendingTargetSync();
  assert.equal(m.scrollTop, 100, 'hasPendingTargetSync clamps lingering offset before target probing');
});

test('viewport grow shrinking maxScroll and scrollHeight < clientHeight enforce maxScroll = 0 and [0, maxScroll] invariants', () => {
  const m = makeModel({
    viewportRect: { x: 0, y: 0, w: 400, h: 300 },
    contentSize: { w: 400, h: 500 }, // maxScrollTop = 200, maxScrollLeft = 0
  });
  m.scrollTop = 200;
  m.setViewportRect({ w: 400, h: 450 }); // clientHeight 450 < contentSize 500 -> maxScrollTop = 50
  assert.equal(m.clientHeight, 450);
  assert.equal(m.maxScrollTop, 50);
  m.clampToBounds();
  assert.equal(m.scrollTop, 50);

  m.setViewportRect({ w: 400, h: 600 }); // clientHeight 600 > contentSize 500 -> maxScrollTop = 0
  assert.equal(m.scrollHeight, 600, 'scrollHeight = max(clientHeight, contentSize.h)');
  assert.equal(m.maxScrollTop, 0);
  m.clampToBounds();
  assert.equal(m.scrollTop, 0);
  m.scrollTop = 1000;
  m.scrollBy(0, 500);
  assert.equal(m.scrollTop, 0, 'cannot scroll when scrollHeight < clientHeight (maxScroll = 0)');

  m.scrollTop = -99999;
  assert.equal(m.scrollTop, 0);

  // Direct viewportRect.h field write + scrollBy also stays within [0, maxScroll].
  m.setViewportRect({ w: 400, h: 200 });
  m.scrollTop = 300; // maxScrollTop = 500 - 200 = 300
  m.viewportRect.h = 550; // maxScrollTop -> max(0, 500 - 550) = 0
  assert.equal(m.maxScrollTop, 0);
  m.scrollBy(0, 10);
  assert.equal(m.scrollTop, 0, 'scrollBy from lingering out-of-bounds offset clamps to new maxScroll');
  assertInBounds(m);

  // scrollWidth/scrollHeight and maxScroll* derived from scrollHeight/clientHeight agree:
  // when contentSize >= clientSize, maxScroll === scrollSize - clientSize exactly.
  const s = makeModel({ viewportRect: { x: 0, y: 0, w: 320, h: 400 }, contentSize: { w: 500, h: 1000 } });
  assert.equal(s.maxScrollLeft, s.scrollWidth - s.clientWidth);
  assert.equal(s.maxScrollTop, s.scrollHeight - s.clientHeight);
  s.setContentSize({ w: 100, h: 200 }); // both smaller than client
  assert.equal(s.maxScrollLeft, 0);
  assert.equal(s.maxScrollTop, 0);
  assert.equal(s.scrollWidth - s.clientWidth, 0);
  assert.equal(s.scrollHeight - s.clientHeight, 0);
});

test('fractional wheel/delta accumulation is exact CSS px and never multiplies by devicePixelRatio', () => {
  const prevDpr = globalThis.devicePixelRatio;
  try {
    globalThis.devicePixelRatio = 2; // simulate HiDPI host: model must ignore it
    const m = makeModel({
      devicePixelRatio: 2,
      dpr: 3,
      viewportRect: { x: 0, y: 0, w: 300, h: 400 },
      contentSize: { w: 300, h: 1000 }, // maxScrollTop = 600
    });
    m.scrollBy(0, 10.5);
    assert.equal(m.scrollTop, 10.5, 'scrollBy accumulates CSS px directly (no DPR multiply)');
    m.scrollBy(0, 0.25);
    assert.equal(m.scrollTop, 10.75);
    m.scrollBy(0, -0.5);
    assert.equal(m.scrollTop, 10.25);

    // Fractional accumulation across many small wheel ticks never leaves [0, maxScroll].
    for (let i = 0; i < 2000; i += 1) {
      m.scrollBy(0, 0.37);
      assertInBounds(m);
    }
    assert.equal(m.scrollTop, 600, 'fractional accumulation clamps at exact maxScrollTop 600');

    for (let i = 0; i < 2000; i += 1) {
      m.scrollBy(0, -0.53);
      assertInBounds(m);
    }
    assert.equal(m.scrollTop, 0, 'negative fractional accumulation clamps at exact 0');

    // distributeScrollDelta (the coordinator wheel-chain entry point) is also CSS px only.
    const outer = makeModel({ viewportRect: { x: 0, y: 0, w: 300, h: 400 }, contentSize: { w: 300, h: 1000 } });
    const inner = makeModel({
      viewportRect: { x: 0, y: 0, w: 300, h: 400 },
      contentSize: { w: 300, h: 1000 },
      overscrollBehaviorY: 'auto',
      parentScroller: outer,
    });
    inner.scrollTop = 599.25;
    const res = distributeScrollDelta([inner, outer], 0, 2.5);
    assert.equal(inner.scrollTop, 600, 'inner consumes remaining 0.75 CSS px');
    assert.equal(outer.scrollTop, 1.75, 'outer receives remaining 1.75 CSS px (no DPR scaling)');
    assert.equal(res.exhausted, true);

    // Subpixel coordinates on children reflect fractional CSS px 1:1.
    m.scrollTo(0, 123.75);
    m.registerChild('sub', { localX: 0, localY: 500, width: 50, height: 20 });
    assert.equal(m.readChildRect('sub').y, 500 - 123.75);
    assert.equal(m.readChildRect('sub').viewY, 500 - 123.75);
  } finally {
    if (prevDpr === undefined) delete globalThis.devicePixelRatio;
    else globalThis.devicePixelRatio = prevDpr;
  }
});

test('large positive/negative deltas and non-finite inputs never push offsets out of [0, maxScroll]', () => {
  const m = makeModel({
    viewportRect: { x: 0, y: 0, w: 400, h: 400 },
    contentSize: { w: 1000, h: 1000 }, // maxScrollLeft 600, maxScrollTop 600
  });

  // Huge finite deltas (would overflow addition to Infinity) must still land on bounds.
  const huge = m.scrollBy(1e308, Number.MAX_VALUE);
  assert.equal(huge.scrollLeft, 600);
  assert.equal(huge.scrollTop, 600);
  assertInBounds(m);

  const hugeNeg = m.scrollBy(-1e308, -Number.MAX_VALUE);
  assert.equal(hugeNeg.scrollLeft, 0);
  assert.equal(hugeNeg.scrollTop, 0);
  assertInBounds(m);

  const edge = m.setScroll(Number.MAX_VALUE, -Number.MAX_VALUE);
  assert.equal(edge.scrollLeft, 600);
  assert.equal(edge.scrollTop, 0);
  m.setScroll(-1e300, 1e300);
  assert.equal(m.scrollLeft, 0);
  assert.equal(m.scrollTop, 600);

  // Non-finite property writes (NaN / +Infinity / -Infinity) are ignored safely per CSSOM View.
  m.setScroll(120, 240);
  m.registerChild('keep', { localX: 0, localY: 300, width: 50, height: 30 });
  m.readChildRect('keep');
  m.resetIncMetrics();
  const dirtyBefore = m.getIncMetrics();
  let notified = 0;
  const unsub = m.subscribe(() => { notified += 1; });
  for (const bad of [Number.NaN, Infinity, -Infinity]) {
    m.scrollTop = bad;
    m.scrollLeft = bad;
    assert.equal(m.scrollTop, 240, `scrollTop = ${String(bad)} ignored`);
    assert.equal(m.scrollLeft, 120, `scrollLeft = ${String(bad)} ignored`);
    assertInBounds(m);
  }
  unsub();
  assert.equal(notified, 0, 'ignored non-finite writes emit no scroll change notifications');
  assert.equal(m.getIncMetrics().nodeVisitCount, 0, 'ignored non-finite writes visit no nodes');
  assert.equal(m.getIncMetrics().originTableDirty, dirtyBefore.originTableDirty,
    'ignored non-finite writes do not alter origin dirty state');
  assert.deepEqual(m.getIncMetrics().dirtyIntervalY, dirtyBefore.dirtyIntervalY,
    'ignored non-finite writes add no dirty intervals');

  // Programmatic setScroll / scrollBy reject non-finite deltas atomically (existing M120/M181 contract)
  // leaving both axes, origins, and dirty intervals untouched.
  const beforeMetrics = m.getIncMetrics();
  for (const bad of [Number.NaN, Infinity, -Infinity]) {
    assert.throws(() => m.setScroll(bad, 500), TypeError);
    assert.throws(() => m.setScroll(500, bad), TypeError);
    assert.throws(() => m.setScroll({ left: bad, top: 500 }), TypeError);
    assert.throws(() => m.setScroll({ left: 500, top: bad }), TypeError);
    assert.throws(() => m.scrollBy(bad, 10), TypeError);
    assert.throws(() => m.scrollBy(10, bad), TypeError);
    assert.throws(() => m.scrollBy({ dx: bad, dy: 10 }), TypeError);
    assert.throws(() => m.scrollBy({ dx: 10, dy: bad }), TypeError);
    assert.throws(() => m.scrollTo(0, bad), TypeError);
    assert.throws(() => distributeScrollDelta([m], 0, bad), TypeError);
    assertInBounds(m);
  }
  assert.equal(m.scrollLeft, 120);
  assert.equal(m.scrollTop, 240);
  assert.equal(m.readChildRect('keep').y, 300 - 240, 'child origin unmoved after all rejected writes');
  const afterMetrics = m.getIncMetrics();
  assert.deepEqual(afterMetrics.dirtyIntervalX, beforeMetrics.dirtyIntervalX);
  assert.deepEqual(afterMetrics.dirtyIntervalY, beforeMetrics.dirtyIntervalY);

  // Overscroll chain distribution with huge finite deltas also keeps every scroller bounded.
  const parent = makeModel();
  m.setParentScroller(parent);
  const chainRes = m.setParentScroller && distributeScrollDelta([m, parent], 0, 1e308);
  assert.equal(m.scrollTop, m.maxScrollTop);
  assert.equal(parent.scrollTop, parent.maxScrollTop);
  assert.ok(Number.isFinite(chainRes.remainingDeltaY));
  assertInBounds(m);
  assertInBounds(parent);
});

test('fuzz/property sweep: randomized shrink/grow, fractional and huge writes always settle inside [0, maxScroll]', () => {
  let seed = 0x5eed1063;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const m = new ScrollModel({
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 400, h: 600 },
  });
  const modes = ['auto', 'scroll', 'hidden', 'visible'];
  for (let i = 0; i < 500; i += 1) {
    const op = Math.floor(rand() * 6);
    if (op === 0) {
      m.scrollTop = (rand() - 0.4) * 2000;
    } else if (op === 1) {
      m.scrollBy((rand() - 0.5) * 500, (rand() - 0.5) * 500);
    } else if (op === 2) {
      m.setContentSize({ w: rand() * 800, h: rand() * 800 });
    } else if (op === 3) {
      m.setViewportRect({ w: rand() * 600, h: rand() * 600 });
    } else if (op === 4) {
      m.setOverflow(modes[Math.floor(rand() * modes.length)], modes[Math.floor(rand() * modes.length)]);
    } else {
      m.scrollTop = [Number.NaN, Infinity, -Infinity][Math.floor(rand() * 3)];
    }
    // Explicit clamp must always land in [0, maxScroll] with no negative or above-max residue.
    m.clampToBounds();
    assertInBounds(m);
    // And a geometry read on a fresh model with deferred stale offset must also settle in bounds.
    if (op === 2 || op === 3) {
      const probe = makeModel({
        viewportRect: { x: 0, y: 0, w: m.clientWidth, h: m.clientHeight },
        contentSize: { w: m.contentSize.w, h: m.contentSize.h },
        overflowX: m.overflowX,
        overflowY: m.overflowY,
      });
      probe.registerChild('p', { localX: 0, localY: 50, width: 10, height: 10 });
      probe.setScroll(probe.maxScrollLeft, probe.maxScrollTop);
      probe.setContentSize({ w: rand() * 400, h: rand() * 400 });
      probe.setViewportRect({ w: rand() * 500, h: rand() * 500 });
      probe.readChildRect('p');
      assertInBounds(probe);
    }
  }
});
