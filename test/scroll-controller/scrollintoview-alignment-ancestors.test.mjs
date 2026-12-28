import test from 'node:test';
import assert from 'node:assert/strict';
import { createScrollContainer } from '../../src/scroll-controller/scroll-model.mjs';
import { createScrollCoordinator } from '../../src/scroll-controller/controller.mjs';
import {
  SCROLL_INTO_VIEW_ALIGNMENTS,
  SCROLL_INTO_VIEW_BEHAVIORS,
  normalizeScrollIntoViewOptions,
  computeScrollIntoViewAxis,
  computeScrollIntoViewTarget,
  computeScrollIntoViewChain,
  computeScrollIntoViewChainForScrollers,
  scrollIntoViewChainForScrollers,
  scrollIntoViewChainForModel,
} from '../../src/scroll-controller/scroll-into-view.mjs';

function makeScroller({
  id = 's',
  x = 0,
  y = 0,
  w = 200,
  h = 300,
  contentW = 1000,
  contentH = 2000,
  scrollLeft = 0,
  scrollTop = 0,
  overflowX,
  overflowY,
  parentScroller,
  scrollBehavior,
} = {}) {
  const m = createScrollContainer({
    containerId: id,
    viewportRect: { x, y, w, h },
    contentSize: { w: contentW, h: contentH },
    overflowX,
    overflowY,
    parentScroller,
    scrollBehavior,
  });
  if (scrollLeft !== 0 || scrollTop !== 0) m.setScroll(scrollLeft, scrollTop);
  return m;
}

test('M1062 SIV options & boolean contract: true/default vs false, behavior validation', () => {
  // Documented module contract (CSSOM View ScrollIntoViewOptions + legacy alignToTop):
  // - omitted / true / {} -> { block: 'start', inline: 'nearest' }
  //   (inline is 'nearest', NOT 'start', matching CSSOM View inline default).
  // - false (legacy alignToTop = false) -> { block: 'end', inline: 'nearest' }
  //   (block is 'end', NOT 'nearest', matching CSSOM View "if arg is false set block to 'end'").
  assert.deepEqual(normalizeScrollIntoViewOptions(), { block: 'start', inline: 'nearest' });
  assert.deepEqual(normalizeScrollIntoViewOptions(undefined), { block: 'start', inline: 'nearest' });
  assert.deepEqual(normalizeScrollIntoViewOptions(true), { block: 'start', inline: 'nearest' });
  assert.deepEqual(normalizeScrollIntoViewOptions({}), { block: 'start', inline: 'nearest' });
  assert.deepEqual(normalizeScrollIntoViewOptions(false), { block: 'end', inline: 'nearest' });

  // Inline explicit override still works alongside boolean-style block choices.
  assert.deepEqual(normalizeScrollIntoViewOptions({ block: 'nearest' }), { block: 'nearest', inline: 'nearest' });

  // Legacy module contract rejects null and non-boolean/non-object primitives atomically.
  assert.throws(() => normalizeScrollIntoViewOptions(null), TypeError);
  assert.throws(() => normalizeScrollIntoViewOptions('nearest'), TypeError);
  assert.throws(() => normalizeScrollIntoViewOptions(0), TypeError);

  assert.deepEqual(SCROLL_INTO_VIEW_BEHAVIORS, ['auto', 'instant', 'smooth']);
  assert.equal(normalizeScrollIntoViewOptions({ behavior: 'smooth' }).block, 'start');

  // Boolean true vs false produce distinct geometry on a target below the window.
  const mTrue = makeScroller();
  const rTrue = mTrue.scrollIntoViewRect({ x: 20, y: 900, width: 50, height: 40 }, true);
  assert.equal(rTrue.block, 'start');
  assert.equal(rTrue.inline, 'nearest');
  assert.equal(mTrue.scrollTop, 900, 'true aligns target top to container top (900)');

  const mFalse = makeScroller();
  const rFalse = mFalse.scrollIntoViewRect({ x: 20, y: 900, width: 50, height: 40 }, false);
  assert.equal(rFalse.block, 'end');
  assert.equal(rFalse.inline, 'nearest');
  // End edge 940 - clientHeight 300 = 640.
  assert.equal(mFalse.scrollTop, 640, 'false aligns target bottom to container bottom (640)');
  assert.equal(rFalse.block !== rTrue.block, true);

  // behavior auto / instant / smooth all compute synchronously and apply synchronously
  // (matching ScrollModel's synchronous scrollBehavior contract; no Promise, no rAF needed).
  for (const behavior of ['auto', 'instant', 'smooth']) {
    const m = makeScroller({ scrollBehavior: behavior === 'smooth' ? 'smooth' : 'auto' });
    const pure = computeScrollIntoViewTarget(m, { x: 0, y: 900, width: 50, height: 40 }, { block: 'end', behavior });
    assert.equal(typeof pure.then, 'undefined', 'pure computation is synchronous (not a Promise)');
    assert.equal(pure.behavior, behavior);
    assert.equal(pure.scrollTop, 640);
    assert.equal(m.scrollTop, 0, 'pure compute does not mutate');

    const applied = m.scrollIntoViewRect({ x: 0, y: 900, width: 50, height: 40 }, { block: 'end', behavior });
    assert.equal(typeof applied.then, 'undefined', 'apply is synchronous');
    assert.equal(applied.behavior, behavior);
    assert.equal(m.scrollTop, 640, `${behavior} lands on exact target synchronously`);
  }

  // Invalid behavior / container throw BEFORE any scroller moves (atomic validation).
  const mBad = makeScroller({ scrollTop: 120 });
  assert.throws(
    () => mBad.scrollIntoViewRect({ x: 0, y: 900, width: 50, height: 40 }, { block: 'start', behavior: 'fast' }),
    RangeError,
  );
  assert.throws(
    () => mBad.scrollIntoViewRect({ x: 0, y: 900, width: 50, height: 40 }, { block: 'start', container: 'bogus' }),
    RangeError,
  );
  assert.equal(mBad.scrollTop, 120, 'failed validation leaves scrollTop untouched');
});

test('M1062 nearest classic bug: fully visible target has 0 delta and never calls setScroll', () => {
  // Container viewport height 300; several targets inside window at scrollTop = 137.
  const m = makeScroller({ h: 300, scrollTop: 137 });
  let notifications = 0;
  m.subscribe(() => { notifications += 1; });

  const visibleTargets = [
    { x: 50, y: 200, width: 40, height: 30 },   // comfortably inside [137, 437]
    { x: 50, y: 137, width: 40, height: 20 },   // start edge flush with top boundary
    { x: 50, y: 407, width: 40, height: 30 },   // end edge flush with bottom boundary (407+30=437)
    { x: 50, y: 137, width: 40, height: 300 },  // exact window size, flush both edges
  ];

  for (const rect of visibleTargets) {
    const pure = computeScrollIntoViewTarget(m, rect, { block: 'nearest', inline: 'nearest' });
    assert.equal(pure.scrollTop, 137, 'computed scrollTop unchanged for fully visible target');
    assert.equal(pure.deltaY, 0);
    assert.equal(pure.changed, false);
    // Non-vacuous: whenever naive start and naive end disagree, nearest stays put (a naive
    // always-align implementation would move on at least one of them).
    if (rect.y !== rect.y + rect.height - 300) {
      assert.ok(
        rect.y !== 137 || rect.y + rect.height !== 137 + 300,
        'scenario differs from at least one naive edge-alignment implementation',
      );
    }

    const applied = m.scrollIntoViewRect(rect, { block: 'nearest', inline: 'nearest' });
    assert.equal(applied.deltaY, 0);
    assert.equal(applied.deltaX, 0);
    assert.equal(applied.changed, false);
    assert.equal(applied.chainChanged, false);
    assert.equal(m.scrollTop, 137);
  }

  // Not a single setScroll notification fired: focus/click on an already-visible item causes no scroll.
  assert.equal(notifications, 0, 'fully visible nearest must not write scroll at all');

  // Inline nearest also produces 0 delta when horizontally visible at non-zero scrollLeft.
  const m2 = makeScroller({ w: 200, scrollLeft: 80 });
  const rx = computeScrollIntoViewTarget(m2, { x: 100, y: 80, width: 60, height: 40 }, { block: 'nearest', inline: 'nearest' });
  assert.equal(rx.deltaX, 0, 'x=100..160 lies inside visible x [80, 280]');
  assert.equal(rx.deltaY, 0, 'y=80..120 lies inside visible y [0, 300]');
  assert.equal(rx.changed, false);

  // scroll-margin expands the effective box: a target whose margin crosses the edge does move,
  // but a target whose margin also fits does not.
  const m3 = makeScroller({ h: 300, scrollTop: 0 });
  const fitsWithMargin = computeScrollIntoViewTarget(
    m3, { x: 0, y: 100, width: 50, height: 40 },
    { block: 'nearest', inline: 'nearest', scrollMarginBlock: { start: 20, end: 20 } },
  );
  assert.equal(fitsWithMargin.deltaY, 0, 'margin box [80,160] still inside [0,300]');
  const marginPushes = computeScrollIntoViewTarget(
    m3, { x: 0, y: 260, width: 50, height: 30 },
    { block: 'nearest', inline: 'nearest', scrollMarginBlock: { start: 10, end: 40 } },
  );
  // Margin box [250, 330] vs window [0, 300]: minimal push is bottom 330 -> 300 = +30.
  assert.equal(marginPushes.scrollTop, 30);
  assert.equal(marginPushes.deltaY, 30);
});

test('M1062 nearest minimal-distance geometry for partially clipped and offscreen targets', () => {
  const base = { clientSize: 300, maxScroll: 1700 };

  // 1) Target partially BELOW viewport: window [0, 300], target [280, 330] (30px clipped).
  const partialBelow = computeScrollIntoViewAxis({
    ...base, currentScroll: 0, targetStart: 280, targetSize: 50, alignment: 'nearest',
  });
  assert.equal(partialBelow.target, 30, 'scroll 30 so target bottom 330 lands on container bottom 330');
  assert.equal(partialBelow.delta, 30);
  assert.equal(partialBelow.changed, true);
  // Naive block:'start' would scroll 280; nearest moves 9x less.
  const naiveStart = computeScrollIntoViewAxis({
    ...base, currentScroll: 0, targetStart: 280, targetSize: 50, alignment: 'start',
  });
  assert.equal(naiveStart.target, 280);
  assert.equal(Math.abs(partialBelow.delta) < Math.abs(naiveStart.delta), true);

  // Applied through a model: after scrolling, target bottom equals container bottom on screen.
  const m = makeScroller({ h: 300, scrollTop: 0 });
  m.registerChild('row', { localX: 0, localY: 280, width: 100, height: 50 });
  const res = m.scrollChildIntoView('row', { block: 'nearest', inline: 'nearest' });
  assert.equal(m.scrollTop, 30);
  assert.equal(res.deltaY, 30);
  assert.equal(res.scrollTop, m.scrollTop);
  const pos = m.getChildPosition('row');
  assert.equal(pos.viewY + 50, 300, 'target bottom is flush with container bottom after minimal scroll');
  assert.equal(pos.viewY, 250);
  // Idempotence: a second nearest call moves nothing.
  const second = m.scrollChildIntoView('row', { block: 'nearest', inline: 'nearest' });
  assert.equal(second.changed, false);
  assert.equal(second.deltaY, 0);

  // 2) Target wholly BELOW window: [350, 400] vs [0, 300] -> minimal is end->end: 400-300 = 100 (NOT start 350).
  const below = computeScrollIntoViewAxis({
    ...base, currentScroll: 0, targetStart: 350, targetSize: 50, alignment: 'nearest',
  });
  assert.equal(below.target, 100);
  assert.equal(below.delta, 100);

  // 3) Target partially ABOVE window: window [500, 800], target [470, 520] -> pull up 30 to 470.
  const partialAbove = computeScrollIntoViewAxis({
    ...base, currentScroll: 500, targetStart: 470, targetSize: 50, alignment: 'nearest',
  });
  assert.equal(partialAbove.target, 470);
  assert.equal(partialAbove.delta, -30);

  // 4) Target wholly ABOVE window: [350, 400] vs [500, 800] -> align start to 350 (delta -150, not -400).
  const above = computeScrollIntoViewAxis({
    ...base, currentScroll: 500, targetStart: 350, targetSize: 50, alignment: 'nearest',
  });
  assert.equal(above.target, 350);
  assert.equal(above.delta, -150);

  // 5) Larger target with only end edge outside window and start inside: CSSOM aligns start A.
  // Window [200, 500], target [210, 560] (size 350 > 300; start 210 >= 200 inside, end 560 > 500 outside).
  const endOutLarger = computeScrollIntoViewAxis({
    ...base, currentScroll: 200, targetStart: 210, targetSize: 350, alignment: 'nearest',
  });
  assert.equal(endOutLarger.target, 210, 'larger target with B outside aligns element edge A');
  assert.equal(endOutLarger.delta, 10);

  // 6) Straddling larger target covers whole window: stays put (0 delta).
  const straddle = computeScrollIntoViewAxis({
    ...base, currentScroll: 100, targetStart: 0, targetSize: 600, alignment: 'nearest',
  });
  assert.equal(straddle.target, 100);
  assert.equal(straddle.changed, false);
});

test('M1062 block/inline start, center, end and clamping to [0, max(0, scrollSize - clientSize)]', () => {
  // container client 200x300, content 1000x2000 -> maxScrollLeft 800, maxScrollTop 1700.
  const m = makeScroller({ w: 200, h: 300, contentW: 1000, contentH: 2000 });
  assert.equal(m.maxScrollLeft, 800);
  assert.equal(m.maxScrollTop, 1700);

  // Center both axes: target {x:600, y:900, w:40, h:60} -> center (620, 930).
  // scrollLeft = 620 - 100 = 520; scrollTop = 930 - 150 = 780.
  const centered = m.scrollIntoViewRect(
    { x: 600, y: 900, width: 40, height: 60 },
    { block: 'center', inline: 'center' },
  );
  assert.equal(centered.scrollLeft, 520);
  assert.equal(centered.scrollTop, 780);
  const targetScreenX = 600 - m.scrollLeft;
  const targetScreenY = 900 - m.scrollTop;
  assert.equal(targetScreenX + 20, 100, 'target horizontal center lands on container center 100');
  assert.equal(targetScreenY + 30, 150, 'target vertical center lands on container center 150');

  // All start/center/end alignments for both axes on exact numbers.
  const axisBase = { clientSize: 200, currentScroll: 0, maxScroll: 1000 };
  assert.equal(computeScrollIntoViewAxis({ ...axisBase, targetStart: 300, targetSize: 50, alignment: 'start' }).target, 300);
  assert.equal(computeScrollIntoViewAxis({ ...axisBase, targetStart: 300, targetSize: 50, alignment: 'center' }).target, 225);
  assert.equal(computeScrollIntoViewAxis({ ...axisBase, targetStart: 300, targetSize: 50, alignment: 'end' }).target, 150);

  // Last item in list: block:'start' would want localY 960 > maxScroll 800 -> clamps to 800
  // so there is NO overscroll / blank area below the last item.
  const list = makeScroller({ w: 200, h: 200, contentW: 500, contentH: 1000 });
  assert.equal(list.maxScrollTop, 800);
  list.registerChild('last', { localX: 460, localY: 960, width: 40, height: 40 });
  const lastStart = list.scrollChildIntoView('last', { block: 'start', inline: 'start' });
  assert.equal(lastStart.scrollTop, 800, 'clamped to maxScrollTop 800 (scrollHeight 1000 - clientHeight 200)');
  assert.equal(lastStart.scrollLeft, 300, 'clamped to maxScrollLeft 300 (scrollWidth 500 - clientWidth 200)');
  assert.ok(list.scrollTop <= list.scrollHeight - list.clientHeight);
  assert.ok(list.scrollLeft <= list.scrollWidth - list.clientWidth);
  assert.ok(list.scrollTop >= 0 && list.scrollLeft >= 0);
  const lastPos = list.getChildPosition('last');
  assert.equal(lastPos.viewY, 160, 'last item occupies bottom 40px [160, 200] of the 200px viewport');
  assert.equal(lastPos.viewY + lastPos.height, 200);

  // block:'center' on an item near top/bottom also stays inside [0, maxScroll].
  const topCenter = computeScrollIntoViewTarget(list, { x: 10, y: 5, width: 10, height: 10 }, { block: 'center', inline: 'center' });
  assert.equal(topCenter.scrollTop, 0, 'negative desired scrollTop clamps to 0');
  assert.equal(topCenter.scrollLeft, 0);
  const bottomCenter = computeScrollIntoViewTarget(list, { x: 490, y: 990, width: 10, height: 10 }, { block: 'center', inline: 'center' });
  assert.equal(bottomCenter.scrollTop, 800, 'desired 995 - 100 = 895 clamps to maxScrollTop 800');
  assert.equal(bottomCenter.scrollLeft, 300, 'desired 495 - 100 = 395 clamps to maxScrollLeft 300');
  assert.ok(bottomCenter.scrollTop <= list.maxScrollTop && bottomCenter.scrollLeft <= list.maxScrollLeft);
});

test('M1062 maxScroll fallback uses max(0, scrollSize - clientSize) when maxScroll* is absent', () => {
  // Plain scroller-like objects exposing DOM-style scroll* / client* only (no maxScrollLeft/Top).
  const plain = {
    clientWidth: 200,
    clientHeight: 200,
    scrollWidth: 600,
    scrollHeight: 1000,
    scrollLeft: 0,
    scrollTop: 0,
  };
  const r1 = computeScrollIntoViewTarget(plain, { x: 550, y: 950, width: 40, height: 40 }, { block: 'start', inline: 'start' });
  assert.equal(r1.scrollLeft, 400, 'clamped to scrollWidth 600 - clientWidth 200 = 400');
  assert.equal(r1.scrollTop, 800, 'clamped to scrollHeight 1000 - clientHeight 200 = 800');

  // Content smaller than client area: max(0, scrollSize - clientSize) = 0, never negative.
  const smallContent = {
    clientWidth: 300,
    clientHeight: 300,
    scrollWidth: 120,
    scrollHeight: 80,
    scrollLeft: 0,
    scrollTop: 0,
  };
  const r2 = computeScrollIntoViewTarget(smallContent, { x: 50, y: 40, width: 20, height: 20 }, { block: 'center', inline: 'end' });
  assert.equal(r2.scrollLeft, 0);
  assert.equal(r2.scrollTop, 0);
  assert.equal(r2.changed, false);

  // overflow: visible on an axis forbids programmatic scrolling on that axis (0) while the other axis scrolls.
  const overflowVisibleX = { ...plain, overflowX: 'visible', overflowY: 'auto' };
  const r3 = computeScrollIntoViewTarget(overflowVisibleX, { x: 500, y: 900, width: 30, height: 30 }, { block: 'start', inline: 'start' });
  assert.equal(r3.scrollLeft, 0, 'overflow visible X keeps scrollLeft 0');
  assert.equal(r3.scrollTop, 800, 'overflow auto Y still scrolls');

  // overflow: hidden still allows programmatic scrolling (CSSOM rule).
  const overflowHidden = { ...plain, overflowX: 'hidden', overflowY: 'hidden' };
  const r4 = computeScrollIntoViewTarget(overflowHidden, { x: 500, y: 900, width: 30, height: 30 }, { block: 'start', inline: 'start' });
  assert.equal(r4.scrollLeft, 400);
  assert.equal(r4.scrollTop, 800);
});

test('M1062 ancestor chain: inner first, outer adjusted for inner movement (outer skipped if inner reveals target)', () => {
  // Outer viewport screen [0, 100]..[400, 500] (height 400). Inner viewport screen [30, 50]..[230, 250].
  const outer = makeScroller({ id: 'outer', x: 0, y: 100, w: 400, h: 400, contentW: 600, contentH: 2000 });
  const inner = makeScroller({
    id: 'inner', x: 30, y: 50, w: 200, h: 200, contentW: 400, contentH: 1000, parentScroller: outer,
  });

  // Target at inner content-local y [500, 540]: initially way below both inner window [0, 200]
  // and outer's visible part of inner.
  inner.registerChild('target', { localX: 40, localY: 500, width: 60, height: 40 });

  // Subscribe to both to observe inner setScroll strictly precedes outer (and outer never writes).
  const writeOrder = [];
  inner.subscribe(() => writeOrder.push('inner'));
  outer.subscribe(() => writeOrder.push('outer'));

  // Pure chain compute must not move either scroller.
  const pure = computeScrollIntoViewChain(inner, { x: 40, y: 500, width: 60, height: 40 }, { block: 'nearest', inline: 'nearest' });
  assert.equal(inner.scrollTop, 0);
  assert.equal(outer.scrollTop, 0);
  assert.equal(pure.steps.length, 2);
  assert.equal(pure.steps[0].scroller, inner);
  assert.equal(pure.steps[1].scroller, outer);
  assert.equal(pure.steps[0].deltaY, 340, 'inner aligns target bottom 540 to inner bottom 200 -> 340');
  assert.equal(pure.steps[1].deltaY, 0, 'outer needs no move once inner scrolls target into [210, 250]');
  assert.equal(pure.ancestors.length, 1);

  // Apply through model's scrollChildIntoView (uses parentScroller chain automatically).
  const res = inner.scrollChildIntoView('target', { block: 'nearest', inline: 'nearest' });
  assert.equal(inner.scrollTop, 340);
  assert.equal(outer.scrollTop, 0, 'outer must NOT jump from stale pre-inner position (which was screen 550)');
  assert.deepEqual(writeOrder, ['inner'], 'only inner wrote, inner first');

  // Top-level fields describe model (inner); chainChanged reflects inner movement.
  assert.equal(res.scrollTop, 340);
  assert.equal(res.deltaY, 340);
  assert.equal(res.changed, true);
  assert.equal(res.chainChanged, true);
  assert.equal(res.ancestors.length, 1);
  assert.equal(res.ancestors[0].deltaY, 0);
  assert.equal(res.ancestors[0].scrollTop, 0);

  // Final target screen position = inner screen top (50) + (localY 500 - inner.scrollTop 340) = 210.
  const finalTargetScreenY = inner.viewportRect.y + (500 - inner.scrollTop);
  assert.equal(finalTargetScreenY, 210);
  assert.ok(finalTargetScreenY >= outer.viewportRect.y, 'target top visible inside outer viewport');
  assert.ok(finalTargetScreenY + 40 <= outer.viewportRect.y + outer.clientHeight, 'target bottom visible inside outer viewport');
  assert.ok(finalTargetScreenY >= inner.viewportRect.y && finalTargetScreenY + 40 <= inner.viewportRect.y + inner.clientHeight);
});

test('M1062 ancestor chain: inner non-scrollable/no-move -> outer scrolls minimal amount for inner box position', () => {
  // Outer window on screen [0, 350] (origin y=0, h=350). Inner viewport on screen [300, 500] (origin y=300, h=200),
  // partially outside outer's bottom edge (300..350 visible, 350..500 clipped by outer).
  const outer = makeScroller({ id: 'outer', x: 0, y: 0, w: 300, h: 350, contentW: 500, contentH: 2000 });
  const inner = makeScroller({
    id: 'inner', x: 10, y: 300, w: 200, h: 200, contentW: 200, contentH: 400, parentScroller: outer,
  });
  // contentW == inner clientWidth (200) -> inner maxScrollLeft = 0 (X not scrollable in inner).

  // Target inside inner's content [50, 80] vertically and [20, 60] horizontally:
  // Already FULLY VISIBLE inside inner's own scrollport [0, 200] -> inner must NOT move (nearest 0 delta).
  // On screen target is at y = 300 + 50 = 350 -> [350, 380], which lies below outer window [0, 350].
  const computed = inner.scrollIntoViewRect(
    { x: 20, y: 50, width: 40, height: 30 },
    { block: 'nearest', inline: 'nearest' },
  );
  assert.equal(inner.scrollTop, 0, 'inner unchanged: target already fully inside inner');
  assert.equal(computed.steps[0].deltaY, 0);
  assert.equal(computed.steps[0].deltaX, 0);
  assert.equal(inner.scrollLeft, 0, 'inner X maxScroll = 0');
  // Outer reveals target [350, 380] on screen by aligning its bottom (380) with outer bottom (350) -> +30.
  assert.equal(outer.scrollTop, 30, 'outer moves exactly 30px so target bottom 380 meets outer bottom 380-30=350');
  assert.equal(computed.steps[1].deltaY, 30);
  assert.equal(computed.steps[1].scrollTop, 30);
});

test('M1062 ancestor chain: 3-level inner -> mid -> outer where inner and outer both move, mid does not', () => {
  // outer screen [0, 300] (h=300); mid screen [280, 430] (h=150); inner screen [300, 400] (h=100).
  const outer = makeScroller({ id: 'outer', x: 0, y: 0, w: 300, h: 300, contentW: 400, contentH: 2000 });
  const mid = makeScroller({
    id: 'mid', x: 20, y: 280, w: 260, h: 150, contentW: 300, contentH: 1200, parentScroller: outer,
  });
  const inner = makeScroller({
    id: 'inner', x: 40, y: 300, w: 200, h: 100, contentW: 250, contentH: 800, parentScroller: mid,
  });

  const writeOrder = [];
  inner.subscribe(() => writeOrder.push('inner'));
  mid.subscribe(() => writeOrder.push('mid'));
  outer.subscribe(() => writeOrder.push('outer'));

  // Target in inner content-local: y [500, 540] (size 40).
  // 1) Inner window [0, 100]: wholly below -> align end: 540 - 100 = 440.
  //    After inner scrolls to 440, target screen y = 300 + (500 - 440) = 360 -> screen box [360, 400].
  // 2) Mid window on screen [280, 430]: target local in mid = 360 - 280 + 0 = 80 -> [80, 120],
  //    which is fully inside mid's [0, 150] -> mid delta 0 (proves outer-level computation saw post-inner position!).
  // 3) Outer window on screen [0, 300]: target [360, 400] (inside mid's visible [280, 430]) is wholly below 300
  //    -> align end: 400 - 300 = 100.
  const res = inner.scrollIntoViewRect(
    { x: 30, y: 500, width: 50, height: 40 },
    { block: 'nearest', inline: 'nearest' },
  );
  assert.equal(inner.scrollTop, 440);
  assert.equal(mid.scrollTop, 0);
  assert.equal(outer.scrollTop, 100);
  assert.deepEqual(writeOrder, ['inner', 'outer'], 'inner applied before outer; unchanged mid not written');
  assert.equal(res.steps.length, 3);
  assert.deepEqual(res.steps.map((s) => s.scrollTop), [440, 0, 100]);
  assert.equal(res.chainChanged, true);

  // Compute via explicit scroller array helper (innermost -> outermost) — pure and identical.
  inner.setScroll(0, 0);
  outer.setScroll(0, 0);
  const pureExplicit = computeScrollIntoViewChainForScrollers(
    [inner, mid, outer], { x: 30, y: 500, width: 50, height: 40 }, { block: 'nearest', inline: 'nearest' },
  );
  assert.deepEqual(pureExplicit.steps.map((s) => s.scrollTop), [440, 0, 100]);
  assert.equal(inner.scrollTop, 0, 'pure explicit-chain compute does not mutate inner');
  assert.equal(outer.scrollTop, 0, 'pure explicit-chain compute does not mutate outer');

  // Apply via scrollIntoViewChainForScrollers and scrollIntoViewChainForModel wrappers.
  const appliedExplicit = scrollIntoViewChainForScrollers(
    [inner, mid, outer], { x: 30, y: 500, width: 50, height: 40 }, { block: 'nearest', inline: 'nearest', behavior: 'instant' },
  );
  assert.equal(appliedExplicit.behavior, 'instant');
  assert.equal(inner.scrollTop, 440);
  assert.equal(outer.scrollTop, 100);

  inner.setScroll(0, 0);
  outer.setScroll(0, 0);
  const viaHelper = scrollIntoViewChainForModel(
    inner, { x: 30, y: 500, width: 50, height: 40 }, { block: 'nearest', inline: 'nearest', ancestors: [outer] },
  );
  assert.equal(viaHelper.steps.length, 2, 'options.ancestors overrides parentScroller discovery');
  assert.equal(inner.scrollTop, 440);
  assert.equal(outer.scrollTop, 100);
  assert.equal(mid.scrollTop, 0, 'mid bypassed when explicit ancestors = [outer]');
});

test('M1062 ancestor chain: container "nearest" stops after model; coordinator parents and cycles are safe', () => {
  const outer = makeScroller({ id: 'outer', x: 0, y: 0, w: 300, h: 300, contentW: 400, contentH: 2000 });
  const inner = makeScroller({
    id: 'inner', x: 10, y: 400, w: 200, h: 150, contentW: 200, contentH: 800, parentScroller: outer,
  });
  // Inner screen box [400, 550] is completely below outer [0, 300]. Target inside inner at local y [20, 50]
  // is already visible inside inner ([0, 150]), so inner nearest = 0. Default chain scrolls outer;
  // container:'nearest' scrolls neither (inner already shows it, outer is outside allowed chain).
  const stopped = inner.scrollIntoViewRect(
    { x: 10, y: 20, width: 40, height: 30 },
    { block: 'nearest', inline: 'nearest', container: 'nearest' },
  );
  assert.equal(stopped.steps.length, 1);
  assert.equal(inner.scrollTop, 0);
  assert.equal(outer.scrollTop, 0, 'container: "nearest" prevents outer scrolling');

  // Now without container:'nearest', outer scrolls inner's visible region into view.
  const all = inner.scrollIntoViewRect(
    { x: 10, y: 20, width: 40, height: 30 },
    { block: 'nearest', inline: 'nearest' },
  );
  assert.equal(all.steps.length, 2);
  assert.ok(outer.scrollTop > 0, 'default container "all" scrolls outer to reveal inner content');

  // Coordinator as parentScroller unwraps to its model and receives the scroll write.
  const coordOuter = createScrollCoordinator({
    containerOptions: { viewportRect: { x: 0, y: 0, w: 300, h: 300 }, contentSize: { w: 400, h: 2000 } },
  });
  const mInner = makeScroller({
    id: 'inner2', x: 10, y: 400, w: 200, h: 150, contentW: 200, contentH: 800, parentScroller: coordOuter,
  });
  mInner.scrollIntoViewRect({ x: 10, y: 20, width: 40, height: 30 }, { block: 'nearest', inline: 'nearest' });
  assert.ok(coordOuter.scrollTop > 0, 'coordinator parent model scrolls');

  // Cyclic parentScroller links terminate cleanly (visited-set guard).
  const a = makeScroller({ id: 'a', y: 0, h: 200 });
  const b = makeScroller({ id: 'b', y: 300, h: 200, parentScroller: a });
  a.parentScroller = b;
  const cyc = computeScrollIntoViewChain(a, { x: 0, y: 150, width: 40, height: 30 }, { block: 'nearest', inline: 'nearest' });
  assert.equal(cyc.steps.length, 2, 'cycle [a, b] visited once each and terminated');
});

test('M1062 randomized grid invariant sweep (pure Node, deterministic seeds) for all alignments', () => {
  let seed = 0x5eed1062;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  const cases = 1200;
  let visibleNearestChecked = 0;
  let partialBelowChecked = 0;

  for (let i = 0; i < cases; i += 1) {
    const clientSize = 100 + Math.floor(rand() * 200);
    const maxScroll = 2000;
    const currentScroll = Math.floor(rand() * (maxScroll + 1));
    let targetSize;
    let targetStart;
    let marginStart = 0;
    let marginEnd = 0;
    if (i % 3 === 0) {
      // Deliberate already-fully-visible case with margin room to spare.
      marginStart = 5;
      marginEnd = 5;
      const innerSpan = clientSize - marginStart - marginEnd;
      targetSize = Math.floor(rand() * (innerSpan + 1));
      targetStart = currentScroll + marginStart + Math.floor(rand() * (innerSpan - targetSize + 1));
    } else if (i % 3 === 1) {
      // Deliberate partially-below smaller target.
      targetSize = Math.floor(rand() * (clientSize - 20)) + 10;
      const roomBelow = Math.min(clientSize - targetSize, maxScroll - currentScroll);
      const overhang = roomBelow > 0 ? 1 + Math.floor(rand() * roomBelow) : 0;
      targetStart = currentScroll + clientSize - targetSize + overhang;
    } else {
      targetSize = Math.floor(rand() * (clientSize * 3));
      targetStart = Math.floor(rand() * (maxScroll + clientSize + 200)) - 100;
      marginStart = Math.floor(rand() * 15);
      marginEnd = Math.floor(rand() * 15);
    }

    for (const alignment of SCROLL_INTO_VIEW_ALIGNMENTS) {
      const r = computeScrollIntoViewAxis({
        targetStart, targetSize, clientSize, currentScroll, maxScroll,
        alignment, marginStart, marginEnd,
      });
      assert.ok(r.target >= 0 && r.target <= maxScroll, `target in [0, ${maxScroll}], got ${r.target}`);
      assert.equal(r.changed, r.target !== currentScroll);
      assert.equal(Math.sign(r.delta), Math.sign(r.target - currentScroll));

      const effStart = targetStart - marginStart;
      const effEnd = targetStart + targetSize + marginEnd;
      assert.equal(r.effectiveStart, effStart);
      assert.equal(r.effectiveEnd, effEnd);

      if (alignment === 'nearest') {
        const fullyVisible = effStart >= currentScroll && effEnd <= currentScroll + clientSize;
        if (fullyVisible) {
          visibleNearestChecked += 1;
          assert.equal(r.target, currentScroll, 'nearest fully-visible always 0 delta');
          assert.equal(r.delta, 0);
          assert.equal(r.changed, false);
        }
        // Partially below by a smaller target with unclamped room: minimal end-to-end alignment.
        const partialBelow = effStart < currentScroll + clientSize
          && effEnd > currentScroll + clientSize
          && effStart > currentScroll
          && targetSize + marginStart + marginEnd < clientSize
          && effEnd - clientSize <= maxScroll
          && effEnd - clientSize >= 0;
        if (partialBelow) {
          partialBelowChecked += 1;
          assert.equal(r.target, effEnd - clientSize, 'partial below smaller target scrolls exact minimal amount');
        }
      } else if (alignment === 'center') {
        const raw = (effStart + effEnd) / 2 - clientSize / 2;
        const expected = Math.min(Math.max(raw, 0), maxScroll);
        assert.ok(Math.abs(r.target - expected) < 1e-9);
      } else if (alignment === 'start') {
        assert.equal(r.target, Math.min(Math.max(effStart, 0), maxScroll));
      } else if (alignment === 'end') {
        assert.equal(r.target, Math.min(Math.max(effEnd - clientSize, 0), maxScroll));
      }
    }
  }

  assert.ok(visibleNearestChecked > 50, `non-vacuous sample count for fully-visible nearest (${visibleNearestChecked})`);
  assert.ok(partialBelowChecked > 30, `non-vacuous sample count for partial-below nearest (${partialBelowChecked})`);
});
