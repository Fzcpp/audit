import test from 'node:test';
import assert from 'node:assert/strict';
import { createScrollCoordinator } from '../../src/scroll-controller/controller.mjs';
import { cullItemsByViewport } from '../../src/render-plan/visibility.mjs';

function makeCoordinator(overrides = {}) {
  const shifts = [];
  const events = [];
  const coord = createScrollCoordinator({
    containerId: 'scroller',
    viewportRect: { x: 0, y: 0, w: 200, h: 300 },
    contentSize: { w: 600, h: 2000 },
    onOriginShift: (payload) => shifts.push(payload),
    onScrollEvent: (event) => events.push(event),
    ...overrides,
  });
  return { coord, shifts, events };
}

test('2: ten scrollTop writes in one frame merge into one onOriginShift with dy=-100 and exact localY-100 offsets', () => {
  const { coord, shifts } = makeCoordinator();
  coord.registerChild('c0', { localX: 0, localY: 40, width: 100, height: 20 });
  coord.registerChild('c1', { localX: 0, localY: 240, width: 100, height: 20, depth: 2 });
  coord.registerChild('fixed', { localX: 10, localY: 5, width: 50, height: 20, fixedInScroll: true });

  for (let i = 1; i <= 10; i += 1) {
    const res = coord.setScroll(0, i * 10);
    assert.equal(res.scrollTop, i * 10, `setScroll returns latest CSSOM scrollTop immediately at step ${i}`);
  }
  assert.equal(coord.scrollTop, 100, 'scrollTop readable synchronously before commit');
  assert.equal(coord.model.scrollTop, 100);
  assert.equal(shifts.length, 0, 'no origin shift emitted before commit');

  const summary = coord.commit();
  assert.equal(shifts.length, 1, 'onOriginShift called exactly once for 10 writes');
  assert.equal(shifts[0].dx, 0);
  assert.equal(shifts[0].dy, -100);
  assert.equal(summary.kernelDeltaCalls, 0);
  assert.equal(shifts[0].kernelDeltaCalls, 0);

  const c0Item = shifts[0].items.find((it) => it.key === 'c0');
  const c1Item = shifts[0].items.find((it) => it.key === 'c1');
  assert.ok(c0Item && c1Item);
  assert.equal(c0Item.dy, -100);
  assert.equal(c0Item.originY, -100);
  assert.equal(c0Item.y, 40 - 100, 'child y equals initial localY - 100');
  assert.equal(c0Item.viewY, 40 - 100);
  assert.equal(c1Item.y, 240 - 100);
  assert.equal(c0Item.localY + c0Item.originY, 40 - 100);
  assert.equal(shifts[0].items.some((it) => it.key === 'fixed'), false);

  assert.equal(coord.readChildRect('c0').y, 40 - 100);
  assert.equal(coord.readChildRect('fixed').y, 5);

  const second = coord.commit();
  assert.equal(shifts.length, 1, 'second commit without new scroll writes does not re-shift');
  assert.equal(second.kernelDeltaCalls, 0);
  assert.equal(coord.kernelDeltaCalls, 0);
});

test('3: readChildRect before commit flushes pending scroll origin synchronously without losing or repeating shifts', () => {
  const { coord, shifts } = makeCoordinator();
  coord.registerChild('item', { localX: 0, localY: 150, width: 100, height: 20 });

  assert.equal(coord.syncFlushCount, 0);
  coord.scrollTop = 30;
  coord.scrollTop = 60;

  const rectAt60 = coord.readChildRect('item');
  assert.equal(rectAt60.y, 150 - 60, 'synchronous read returns true current coordinate');
  assert.equal(rectAt60.x, 0);
  assert.equal(rectAt60.width, 100);
  assert.equal(rectAt60.height, 20);
  assert.equal(coord.syncFlushCount, 1, 'syncFlushCount incremented on pre-commit geometry read');
  assert.equal(shifts.length, 1, 'flush emitted exactly one origin shift');
  assert.equal(shifts[0].dy, -60, 'shift covers everything from last committed position to read position');

  const commitAfterRead = coord.commit();
  assert.equal(shifts.length, 1, 'later commit does not repeat the already-flushed offset');
  assert.equal(commitAfterRead.originShiftApplied, false);

  coord.scrollTop = 100;
  const rectAt100 = coord.readChildRect('item');
  assert.equal(rectAt100.y, 50, 'next read after further writes sees cumulative 100px scroll');
  assert.equal(coord.syncFlushCount, 2);
  assert.equal(shifts.length, 2);
  assert.equal(shifts[1].dy, -40, 'second shift only covers delta since intermediate flush');
  const sumDy = shifts.reduce((acc, s) => acc + s.dy, 0);
  assert.equal(sumDy, -100, 'total applied shift equals net -100, no lost intermediate state');

  const idleRect = coord.readChildRect('item');
  assert.equal(idleRect.y, 50);
  assert.equal(coord.syncFlushCount, 2, 'geometry read with no pending origin change does not add syncFlushCount');
  assert.equal(coord.metrics.syncFlushCount, 2);
});

test('4: visibility culling with overscanPx keeps touching boundary inclusive and diffs newlyVisible/newlyHidden without repeats', () => {
  const { coord } = makeCoordinator({ viewportRect: { x: 0, y: 0, w: 200, h: 100 } });
  // 10 items, each 50px tall spaced by 50px: localY = i * 50 (0, 50, ..., 450)
  for (let i = 0; i < 10; i += 1) {
    coord.registerChild(`item-${i}`, { localX: 0, localY: i * 50, width: 100, height: 50 });
  }

  const first = coord.commit();
  assert.deepEqual(first, {
    visibleCount: 3, // localY 0..50, 50..100, 100..150 touching y=100 boundary (inclusive)
    culledCount: 7,
    newlyVisible: ['item-0', 'item-1', 'item-2'],
    newlyHidden: [],
    kernelDeltaCalls: 0,
  });

  // Scroll down 120px: screen y = localY - 120.
  // item-0: -120..-70 -> -70 < 0 (culled). item-1: -70..-20 -> culled.
  // item-2: -20..30 -> visible. item-3: 30..80 -> visible. item-4: 80..130 -> visible (touches 100).
  // item-5: 130..180 -> culled.
  coord.scrollTop = 120;
  const second = coord.commit();
  assert.equal(second.visibleCount, 3);
  assert.equal(second.culledCount, 7);
  assert.deepEqual(second.newlyHidden, ['item-0', 'item-1']);
  assert.deepEqual(second.newlyVisible, ['item-3', 'item-4']);
  assert.equal(second.kernelDeltaCalls, 0);

  // Third commit with unchanged scroll: nobody newly visible/hidden, no recreation.
  const third = coord.commit();
  assert.deepEqual(third.newlyVisible, []);
  assert.deepEqual(third.newlyHidden, []);
  assert.equal(third.visibleCount, second.visibleCount);

  // Exact overscan boundary test with overscanPx = 40 and cullMargin passed through.
  const seenOpts = [];
  const seenViewports = [];
  const customCull = (items, viewport, opts) => {
    seenOpts.push(opts);
    seenViewports.push(viewport);
    return cullItemsByViewport(items, viewport, opts);
  };

  const over = makeCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 100 },
    overscanPx: 40,
    renderVisibilityFn: customCull,
  });
  // Viewport [0, 100] with overscan 40 forms cull band [-40, 140]; touching edges are inclusive.
  over.coord.registerChild('touching-child', { localX: 0, localY: -10, width: 50, height: 20 });
  over.coord.registerChild('exact-top-edge', { localX: 0, localY: -100, width: 50, height: 60 }); // bottom = -40 == -overscan -> KEEP
  over.coord.registerChild('outside-top-edge', { localX: 0, localY: -101, width: 50, height: 60 }); // bottom = -41 -> CULL
  over.coord.registerChild('exact-bottom-edge', { localX: 0, localY: 140, width: 50, height: 20 }); // top = 140 == 100+40 -> KEEP
  over.coord.registerChild('outside-bottom-edge', { localX: 0, localY: 140.5, width: 50, height: 20 }); // top = 140.5 -> CULL

  const r = over.coord.commit();
  assert.equal(seenViewports.length, 1);
  assert.equal(seenViewports[0].x, 0);
  assert.equal(seenViewports[0].y, 0);
  assert.equal(seenViewports[0].h, 100);
  assert.equal(seenOpts[0].cullMargin, 40);
  assert.ok(r.newlyVisible.includes('exact-top-edge'), 'item touching viewport top minus overscan is kept');
  assert.ok(r.newlyVisible.includes('exact-bottom-edge'), 'item touching viewport bottom plus overscan is kept');
  assert.ok(!r.newlyVisible.includes('outside-top-edge'), 'item 1px beyond overscan boundary is culled');
  assert.ok(!r.newlyVisible.includes('outside-bottom-edge'), 'item 0.5px beyond overscan boundary is culled');

  over.coord.scrollTop = 50; // touching-child now at -60..-40 -> bottom -40 + margin 40 = 0 <= 100 -> still kept!
  const r2 = over.coord.commit();
  assert.ok(!r2.newlyHidden.includes('touching-child'));
  over.coord.scrollTop = 50.5; // touching-child now at -60.5..-40.5 -> culled -> newlyHidden
  const r3 = over.coord.commit();
  assert.ok(r3.newlyHidden.includes('touching-child'), 'item crossing expanded band boundary enters newlyHidden');
});

test('4b: visibility updates against nonzero viewportRect origin and respects fixed/hidden items', () => {
  const { coord } = makeCoordinator({
    viewportRect: { x: 20, y: 100, w: 200, h: 100 },
    contentSize: { w: 200, h: 2000 },
  });
  coord.registerChild('top', { localX: 0, localY: 0, width: 100, height: 40 }); // screen 100..140 at scroll 0
  coord.registerChild('stay', { localX: 0, localY: 50, width: 100, height: 40 }); // screen 150..190
  coord.registerChild('bottom-in', { localX: 0, localY: 140, width: 100, height: 40 }); // screen 240..280 -> 120..160 at scroll 120 (visible)
  coord.registerChild('bottom-out', { localX: 0, localY: 140, width: 100, height: 40 }); // duplicate pos, hide below
  coord.registerChild('fixed', { localX: 0, localY: 0, width: 100, height: 40, position: 'fixed' });
  coord.setChildVisible('bottom-out', false); // visible:false -> culled by cullItemsByViewport

  const base = coord.commit();
  assert.equal(base.visibleCount, 3, 'top, stay, fixed visible; bottom-in outside [100,200] at scroll 0');
  assert.deepEqual(base.newlyVisible, ['top', 'stay', 'fixed']);

  coord.scrollTop = 120; // top screen: -20..20 (still touches 100? -20+40=20 < 100 -> culled!); stay: 30..70 (<100 culled); fixed stays 100..140
  const after = coord.commit();
  assert.ok(after.newlyHidden.includes('top'));
  assert.ok(after.newlyHidden.includes('stay'));
  assert.ok(after.newlyVisible.includes('bottom-in'));
  assert.ok(!after.newlyHidden.includes('fixed'), 'fixed child stays visible in viewport');
  assert.equal(after.newlyHidden.includes('bottom-out'), false, 'explicitly hidden child was never visible');
  assert.equal(after.visibleCount + after.culledCount, 5);
});

test('5: sticky child pins screenY at stickyTop after crossing threshold and follows flow before it', () => {
  const { coord } = makeCoordinator({ viewportRect: { x: 0, y: 0, w: 200, h: 300 } });
  coord.registerChild('sticky-a', { localX: 0, localY: 100, width: 200, height: 30, stickyTop: 10 });
  coord.registerChild('sticky-b', { localX: 0, localY: 100, width: 200, height: 30, stickyOffsetTop: 10, position: 'sticky' });
  coord.registerChild('normal', { localX: 0, localY: 100, width: 200, height: 30 });

  for (const st of [0, 50, 89, 90, 100, 200]) {
    coord.setScroll(0, st);
    coord.commit();
    const sA = coord.readChildRect('sticky-a');
    const sB = coord.readChildRect('sticky-b');
    const norm = coord.readChildRect('normal');
    if (st <= 90) {
      assert.equal(sA.y, 100 - st, `before threshold scroll=${st}: sticky moves with document flow`);
      assert.equal(sB.y, 100 - st);
    } else {
      assert.equal(sA.y, 10, `after crossing threshold scroll=${st}: sticky pinned at stickyTop`);
      assert.equal(sB.y, 10);
    }
    assert.equal(norm.y, 100 - st, 'normal sibling continues moving up');
  }

  // Also with nonzero container viewport y: viewport-relative viewY matches formula, screenY includes viewportRect.y.
  const off = createScrollCoordinator({
    viewportRect: { x: 0, y: 50, w: 200, h: 300 },
    contentSize: { w: 200, h: 1000 },
  });
  off.registerChild('s', { localX: 0, localY: 80, width: 50, height: 20, stickyTop: 10 });
  off.scrollTop = 200;
  off.commit();
  const r = off.readChildRect('s');
  assert.equal(r.viewY, 10);
  assert.equal(r.screenY, 60);
  assert.equal(r.y, 50 + 10);
});

test('6: scroll event is dispatched via scheduleFrame at most once per frame with final scrollLeft/scrollTop and bubbles:false', () => {
  // Default manual queue + flushFrame
  const { coord, events } = makeCoordinator();
  coord.scrollTop = 10;
  coord.scrollTop = 20;
  coord.scrollTop = 30;
  coord.scrollLeft = 15;
  assert.equal(events.length, 0, 'scroll events are async via scheduleFrame, not synchronous');
  assert.equal(coord.flushFrame(), 1, 'exactly one scheduled frame callback queued');
  assert.equal(events.length, 1, 'at most one scroll event in the frame');
  assert.deepEqual(events[0], { type: 'scroll', scrollLeft: 15, scrollTop: 30, bubbles: false });
  assert.equal(events[0].bubbles, false);
  assert.equal(events[0].cancelable, false);
  assert.equal(events[0].target, coord);

  coord.flushFrame();
  assert.equal(events.length, 1, 'empty next frame does not emit extra events');

  coord.scrollTop = 50;
  coord.scrollTop = 70;
  coord.commit();
  coord.flushFrame();
  assert.equal(events.length, 2);
  assert.equal(events[1].scrollTop, 70, 'payload carries latest position at dispatch time');

  // Injected scheduleFrame / cancelFrame collection
  const scheduled = [];
  const cancelled = [];
  const customEvents = [];
  const custom = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 100, h: 100 },
    contentSize: { w: 100, h: 1000 },
    scheduleFrame: (fn) => { scheduled.push(fn); return scheduled.length; },
    cancelFrame: (id) => { cancelled.push(id); },
    onScrollEvent: (e) => customEvents.push(e),
  });
  for (let i = 1; i <= 5; i += 1) custom.scrollTop = i * 10;
  assert.equal(scheduled.length, 1, 'scheduleFrame called once per frame regardless of write count');
  assert.equal(customEvents.length, 0);
  scheduled.shift()();
  assert.equal(customEvents.length, 1);
  assert.equal(customEvents[0].scrollTop, 50);
  assert.equal(customEvents[0].bubbles, false);

  custom.scrollTop = 60;
  custom.scrollTop = 80;
  assert.equal(scheduled.length, 1, 'next frame schedules again once');
  custom.destroy();
  assert.equal(cancelled.length, 1, 'destroy cancels pending frame via cancelFrame when handle pending');
});

test('7: shrinking contentSize clamps out-of-range scrollTop at commit and syncs origin once', () => {
  const { coord, shifts } = makeCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 200, h: 1000 },
  });
  coord.registerChild('tail', { localX: 0, localY: 800, width: 100, height: 50 });
  coord.scrollTop = 700; // maxScrollTop = 800
  coord.commit();
  assert.equal(shifts.length, 1);
  assert.equal(coord.readChildRect('tail').y, 100); // 800 - 700 (already committed -> no new origin shift, syncFlushCount 0)
  assert.equal(shifts.length, 1);

  // Shrink content height from 1000 to 400 -> maxScrollTop = 200, scrollTop 700 out of range.
  coord.setContentSize({ w: 200, h: 400 });
  assert.equal(coord.scrollHeight, 400, 'scrollHeight reflects shrunk content immediately (>= clientHeight)');
  assert.equal(coord.scrollHeight >= coord.clientHeight, true);

  const summary = coord.commit();
  assert.equal(coord.scrollTop, 200, 'commit clamps out-of-range scrollTop to new maxScroll = 400 - 200');
  assert.equal(shifts.length, 2, 'clamp produced exactly one origin shift at commit');
  // Previous committed scrollTop was 700, clamped to 200 -> content translation dy = -(200 - 700) = +500.
  assert.equal(shifts[1].dy, 500);
  assert.equal(shifts[1].dx, 0);
  assert.equal(coord.readChildRect('tail').y, 800 - 200, 'child origin synced to clamped scroll offset');
  assert.equal(summary.scrollTop, 200);
  assert.equal(summary.kernelDeltaCalls, 0);

  // Shrinking further while also mutating contentSize object directly.
  coord.contentSize.h = 150; // maxScrollTop = 0
  coord.commit();
  assert.equal(coord.scrollTop, 0);
  assert.equal(coord.readChildRect('tail').y, 800);
  assert.equal(shifts.length, 3);

  // Content growth: scrollWidth/scrollHeight >= clientWidth/clientHeight and new range scrollable.
  coord.contentSize = { w: 500, h: 1200 };
  assert.equal(coord.scrollWidth, 500);
  assert.equal(coord.scrollHeight, 1200);
  coord.scrollTo(999, 9999);
  assert.equal(coord.scrollLeft, 300, 'maxScrollLeft = 500 - 200');
  assert.equal(coord.scrollTop, 1000, 'maxScrollTop = 1200 - 200');
});

test('model passed directly to coordinator via .model or .container mutations still coalesces at commit', () => {
  const shifts = [];
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 100, h: 100 },
    contentSize: { w: 100, h: 1000 },
    onOriginShift: (s) => shifts.push(s),
  });
  coord.registerChild('a', { localX: 0, localY: 120, width: 50, height: 50 });
  assert.equal(coord.container, coord.model);
  assert.equal(coord.scrollModel, coord.model);
  coord.model.scrollTop = 40;
  coord.container.setScroll(0, 90);
  assert.equal(coord.scrollTop, 90);
  assert.equal(shifts.length, 0);
  coord.commit();
  assert.equal(shifts.length, 1);
  assert.equal(shifts[0].dy, -90);
  assert.equal(coord.readChildRect('a').y, 30);
});

test('continuous rAF frames via injected scheduleFrame each deliver one scroll event without requiring commit between frames', () => {
  const queue = [];
  const events = [];
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 100, h: 100 },
    contentSize: { w: 100, h: 2000 },
    scheduleFrame: (fn) => { queue.push(fn); return queue.length; },
    onScrollEvent: (e) => events.push(e),
  });

  for (let frame = 1; frame <= 3; frame += 1) {
    coord.scrollTop = frame * 10;
    coord.scrollTop = frame * 10 + 5;
    assert.equal(queue.length, 1, `frame ${frame} schedules one callback`);
    queue.shift()();
    assert.equal(events.length, frame);
    assert.equal(events[frame - 1].scrollTop, frame * 10 + 5);
  }
});
