import test from 'node:test';
import assert from 'node:assert/strict';
import { createScrollContainer } from '../../src/scroll-controller/scroll-model.mjs';
import { createScrollCoordinator } from '../../src/scroll-controller/controller.mjs';
import {
  OVERSCROLL_BEHAVIORS,
  normalizeOverscrollBehavior,
  parseOverscrollBehavior,
  overscrollAllowsChain,
  overscrollShowsBounce,
  computeAxisOverscroll,
  distributeScrollDelta,
} from '../../src/scroll-controller/overscroll-chain.mjs';
import * as scrollControllerExports from '../../src/scroll-controller/index.mjs';

function makeModel({
  id = 'm',
  behavior,
  modeX,
  modeY,
  overflowX,
  overflowY,
  scrollTop = 0,
  scrollLeft = 0,
  w = 200,
  h = 1000,
  vw = 200,
  vh = 200,
} = {}) {
  const m = createScrollContainer({
    containerId: id,
    viewportRect: { x: 0, y: 0, w: vw, h: vh },
    contentSize: { w, h },
    overflowX,
    overflowY,
    overscrollBehavior: behavior,
    overscrollBehaviorX: modeX,
    overscrollBehaviorY: modeY,
  });
  if (scrollTop !== 0 || scrollLeft !== 0) m.setScroll(scrollLeft, scrollTop);
  return m;
}

function assertResultShape(res) {
  assert.deepEqual(Object.keys(res).sort(), ['exhausted', 'remainingDeltaX', 'remainingDeltaY', 'trail']);
  assert.ok(Array.isArray(res.trail));
  assert.equal(typeof res.remainingDeltaX, 'number');
  assert.equal(typeof res.remainingDeltaY, 'number');
  assert.equal(typeof res.exhausted, 'boolean');
  for (const entry of res.trail) {
    assert.deepEqual(Object.keys(entry).sort(), [
      'bounceX', 'bounceY', 'containerId', 'deltaX', 'deltaY', 'model',
      'remainingDeltaX', 'remainingDeltaY', 'scrollLeft', 'scrollTop',
      'swallowedDeltaX', 'swallowedDeltaY',
    ]);
  }
}

test('M1065 modal overscroll-behavior:contain prevents page scroll-through at bottom and top limits', () => {
  const page = makeModel({ id: 'page', scrollTop: 300, h: 3000, vh: 800 }); // max 2200
  const modal = makeModel({ id: 'modal', behavior: 'contain', scrollTop: 800, h: 1000 }); // max 800

  const down = distributeScrollDelta([modal, page], 0, 120);
  assertResultShape(down);
  assert.equal(modal.scrollTop, 800, 'modal already at bottom: must not move past its limit');
  assert.equal(page.scrollTop, 300, 'background page must NOT scroll when modal has overscroll-behavior:contain');
  assert.equal(down.trail.length, 1);
  assert.equal(down.trail[0].deltaY, 0);
  assert.equal(down.trail[0].swallowedDeltaY, 120);
  assert.equal(down.trail[0].remainingDeltaY, 0);
  assert.equal(down.trail[0].bounceY, true, 'contain allows local overscroll affordance');
  assert.equal(down.remainingDeltaY, 0);
  assert.equal(down.exhausted, true);

  modal.scrollTop = 0;
  const up = distributeScrollDelta([modal, page], 0, -90);
  assert.equal(modal.scrollTop, 0, 'modal at top stays at top');
  assert.equal(page.scrollTop, 300, 'background page must NOT scroll upward either');
  assert.equal(up.trail[0].swallowedDeltaY, -90, 'swallowed delta keeps negative sign');
  assert.equal(up.trail[0].bounceY, true);

  // Partial consumption: modal consumes up to bottom, swallows only the excess.
  modal.scrollTop = 780;
  const partial = distributeScrollDelta([modal, page], 0, 100);
  assert.equal(modal.scrollTop, 800);
  assert.equal(page.scrollTop, 300);
  assert.equal(partial.trail[0].deltaY, 20);
  assert.equal(partial.trail[0].swallowedDeltaY, 80);
  assert.equal(partial.trail[0].remainingDeltaY, 0);
});

test('M1065 modal overscroll-behavior:none blocks chaining without local bounce; auto default chains', () => {
  for (const behavior of ['none']) {
    const page = makeModel({ id: `page-${behavior}`, scrollTop: 300 });
    const modal = makeModel({ id: `modal-${behavior}`, behavior, scrollTop: 800 });
    const res = distributeScrollDelta([modal, page], 0, 120);
    assert.equal(modal.scrollTop, 800);
    assert.equal(page.scrollTop, 300);
    assert.equal(res.trail[0].swallowedDeltaY, 120);
    assert.equal(res.trail[0].bounceY, false, 'none suppresses local overscroll affordance');
    assert.equal(res.trail[0].remainingDeltaY, 0);
  }

  // Default (no overscroll behavior passed): auto on the modal lets excess chain to page.
  const pageAuto = makeModel({ id: 'page-auto', scrollTop: 100 });
  const modalAuto = makeModel({ id: 'modal-auto', scrollTop: 800 }); // no behavior option
  assert.equal(modalAuto.overscrollBehaviorX, 'auto');
  assert.equal(modalAuto.overscrollBehaviorY, 'auto');
  const autoRes = distributeScrollDelta([modalAuto, pageAuto], 0, 120);
  assert.equal(modalAuto.scrollTop, 800, 'inner does not move past its limit');
  assert.equal(pageAuto.scrollTop, 220, 'full 120px delta chains to outer under default auto');
  assert.equal(autoRes.trail[0].deltaY, 0);
  assert.equal(autoRes.trail[0].remainingDeltaY, 120);
  assert.equal(autoRes.trail[0].swallowedDeltaY, 0);
  assert.equal(autoRes.trail[0].bounceY, true);
  assert.equal(pageAuto.overscrollBehaviorY, 'auto');
});

test('M1065 overscroll-behavior is NOT inherited: contain on outer does not change inner default auto, and vice versa', () => {
  // Outer contain + inner unset (default auto): inner still chains to outer; outer consumes its own delta.
  const outerContain = makeModel({ id: 'outer-contain', behavior: 'contain', scrollTop: 100 });
  const innerDefault = makeModel({ id: 'inner-default' }); // no overscroll options
  assert.equal(innerDefault.overscrollBehavior, 'auto');
  innerDefault.parentScroller = outerContain;

  const innerCoord = createScrollCoordinator({ model: innerDefault });
  const outerContainCoord = createScrollCoordinator({ model: outerContain });
  innerCoord.setParentScroller(outerContainCoord);
  const res = innerCoord.distributeScrollDelta(0, 60);
  assertResultShape(res);
  assert.equal(innerDefault.scrollTop, 60, 'inner consumes first');
  assert.equal(outerContain.scrollTop, 100, 'outer did not receive anything while inner had room');

  // Now inner is at bottom and outer is at bottom: inner's auto chains to outer, outer's own contain stops further chain.
  innerDefault.scrollTop = 800;
  outerContain.scrollTop = 800;
  const rootPage = makeModel({ id: 'root-page', scrollTop: 50 });
  outerContain.parentScroller = rootPage;
  const chainRes = distributeScrollDelta([innerDefault, outerContain, rootPage], 0, 70);
  assert.equal(innerDefault.scrollTop, 800);
  assert.equal(outerContain.scrollTop, 800);
  assert.equal(rootPage.scrollTop, 50, 'outer contain stops propagation to root, not inner->outer');
  assert.equal(chainRes.trail.length, 2, 'inner passed to outer, then outer swallowed');
  assert.equal(chainRes.trail[0].remainingDeltaY, 70);
  assert.equal(chainRes.trail[1].swallowedDeltaY, 70);
  assert.equal(chainRes.remainingDeltaY, 0);

  // Reverse direction: inner contain does NOT make a sibling/default child inherit contain.
  const innerContain = makeModel({ id: 'inner-contain', behavior: 'contain', scrollTop: 800 });
  const childOfModal = makeModel({ id: 'nested-auto', scrollTop: 0 }); // child of contain modal, unset behavior
  assert.equal(childOfModal.overscrollBehavior, 'auto');
  const outer = makeModel({ id: 'outer-auto', scrollTop: 0 });
  // Chain passed explicitly [innerContain, outer]: inner contain blocks even for descendants' wheel if they propagate to it,
  // and innerContain's own delta is swallowed, never reaching outer.
  const r = distributeScrollDelta([innerContain, outer], 0, 40);
  assert.equal(outer.scrollTop, 0, 'contain on inner blocks outer regardless of child defaults');
  assert.equal(r.trail.length, 1);

  // Also verify duck-typed model without overscrollBehavior* properties never inherits from neighbor in array.
  const duckPlain = {
    containerId: 'duck-plain', scrollLeft: 0, scrollTop: 500,
    maxScrollLeft: 0, maxScrollTop: 500,
    setScroll(l, t) { this.scrollLeft = l; this.scrollTop = t; },
  };
  const outerDuck = makeModel({ id: 'outer-duck', behavior: 'contain' });
  const duckRes = distributeScrollDelta([innerContain, duckPlain, outerDuck], 0, 30);
  assert.equal(duckPlain.scrollTop, 500, 'duckPlain not reached because innerContain swallowed');
  assert.equal(outerDuck.scrollTop, 0);
  assert.ok(duckRes.exhausted);
});

test('M1065 signed excess math: positive and negative deltas never flip sign or use abs subtraction', () => {
  // Pure single-axis checks across modes and boundaries.
  const cases = [
    // [current, max, delta, mode, applied, remaining, propagated, swallowed]
    [80, 100, 50, 'auto', 20, 30, 30, 0],
    [20, 100, -50, 'auto', -20, -30, -30, 0],
    [0, 100, -50, 'auto', 0, -50, -50, 0],
    [100, 100, 50, 'auto', 0, 50, 50, 0],
    [80, 100, -50, 'auto', -50, 0, 0, 0],
    [20, 100, 50, 'auto', 50, 0, 0, 0],
    [80, 100, 50, 'contain', 20, 30, 0, 30],
    [20, 100, -50, 'contain', -20, -30, 0, -30],
    [0, 100, -50, 'none', 0, -50, 0, -50],
    [100, 100, 50, 'none', 0, 50, 0, 50],
    [0, 0, 75, 'auto', 0, 75, 75, 0],
    [0, 0, -75, 'auto', 0, -75, -75, 0],
    [0, -20, 40, 'contain', 0, 40, 0, 40],
  ];
  for (const [current, max, delta, mode, applied, remaining, propagated, swallowed] of cases) {
    const r = computeAxisOverscroll(current, max, delta, mode);
    assert.equal(r.applied, applied, `applied for ${JSON.stringify([current, max, delta, mode])}`);
    assert.equal(r.remaining, remaining, 'remaining = delta - applied with exact sign');
    assert.equal(r.propagated, propagated);
    assert.equal(r.swallowed, swallowed);
    assert.equal(r.remaining, r.propagated + r.swallowed);
    assert.equal(r.applied + r.remaining, delta);
    if (r.applied !== 0) {
      assert.equal(Math.sign(r.applied), Math.sign(delta), 'applied never opposes delta sign');
    }
    if (r.remaining !== 0) {
      assert.equal(Math.sign(r.remaining), Math.sign(delta), 'remaining never opposes delta sign');
    }
    assert.ok(!Object.is(r.applied, -0) && !Object.is(r.remaining, -0));
  }

  // Multi-level negative chaining through inner+mid+outer: upward excess keeps negative sign.
  const outer = makeModel({ id: 'outer', scrollTop: 100 });
  const mid = makeModel({ id: 'mid', scrollTop: 20 });
  const inner = makeModel({ id: 'inner', scrollTop: 10 });
  const res = distributeScrollDelta([inner, mid, outer], 0, -70);
  assert.equal(inner.scrollTop, 0, 'inner consumes 10 upward');
  assert.equal(mid.scrollTop, 0, 'mid consumes 20 upward');
  assert.equal(outer.scrollTop, 60, 'outer consumes remaining 40 upward');
  assert.deepEqual(res.trail.map((t) => t.deltaY), [-10, -20, -40]);
  assert.deepEqual(res.trail.map((t) => t.remainingDeltaY), [-60, -40, 0]);
  assert.equal(res.remainingDeltaY, 0);
  assert.equal(res.exhausted, true);
});

test('M1065 inner not at bottom consumes full delta first and outer stays untouched', () => {
  const outer = makeModel({ id: 'outer', scrollTop: 200 });
  const inner = makeModel({ id: 'inner', scrollTop: 300 }); // max 800
  const res = distributeScrollDelta([inner, outer], 0, 120);
  assert.equal(inner.scrollTop, 420);
  assert.equal(outer.scrollTop, 200, 'outer unchanged while inner has room');
  assert.equal(res.trail.length, 1, 'outer not even visited once inner consumes everything');
  assert.equal(res.trail[0].model, inner);
  assert.equal(res.trail[0].deltaY, 120);
  assert.equal(res.trail[0].bounceY, false, 'no boundary bounce when delta consumed inside bounds');
  assert.equal(res.exhausted, true);

  // Exact landing on boundary with zero leftover does not chain or bounce.
  const exact = distributeScrollDelta([inner, outer], 0, 380);
  assert.equal(inner.scrollTop, 800);
  assert.equal(outer.scrollTop, 200);
  assert.equal(exact.trail.length, 1);
  assert.equal(exact.trail[0].bounceY, false, 'landing exactly on limit with 0 remainder is not overscroll');
  assert.equal(exact.exhausted, true);

  // Negative direction: inner not at top consumes full negative delta first.
  inner.scrollTop = 500;
  const up = distributeScrollDelta([inner, outer], 0, -120);
  assert.equal(inner.scrollTop, 380);
  assert.equal(outer.scrollTop, 200);
  assert.equal(up.trail.length, 1);
});

test('M1065 horizontal and vertical axes are independent via longhands and shorthand', () => {
  // overscrollBehaviorY contain, X auto: modal blocks vertical chaining but chains horizontal.
  const outer = makeModel({
    id: 'outer', scrollLeft: 10, scrollTop: 50, w: 1200, h: 3000, vw: 200, vh: 200,
  }); // maxLeft 1000, maxTop 2800
  const inner = makeModel({
    id: 'inner', modeY: 'contain', modeX: 'auto',
    scrollLeft: 600, scrollTop: 800, w: 800, h: 1000, vw: 200, vh: 200,
  }); // maxLeft 600 (at right edge), maxTop 800 (at bottom edge)
  const res = distributeScrollDelta([inner, outer], 50, 80);
  assert.equal(inner.scrollLeft, 600);
  assert.equal(inner.scrollTop, 800);
  assert.equal(outer.scrollLeft, 60, 'X chains because overscrollBehaviorX is auto');
  assert.equal(outer.scrollTop, 50, 'Y contained because overscrollBehaviorY is contain');
  assert.equal(res.remainingDeltaX, 0);
  assert.equal(res.remainingDeltaY, 0);
  assert.equal(res.trail.length, 2, 'inner visited then outer visited to consume X');
  assert.deepEqual(res.trail.map((t) => t.containerId), ['inner', 'outer']);

  // Reverse: shorthand 'contain auto' means X contain, Y auto.
  const outer2 = makeModel({ id: 'outer2', w: 1200, h: 3000 });
  const inner2 = makeModel({
    id: 'inner2', behavior: 'contain auto', scrollLeft: 100, scrollTop: 800, w: 800, h: 1000,
  });
  assert.equal(inner2.overscrollBehaviorX, 'contain');
  assert.equal(inner2.overscrollBehaviorY, 'auto');
  const res2 = distributeScrollDelta([inner2, outer2], -40, 90);
  assert.equal(outer2.scrollLeft, 0, 'X contained: negative X excess does not reach outer');
  assert.equal(outer2.scrollTop, 90, 'Y auto: positive Y excess chains to outer');
  assert.equal(res2.trail[0].deltaX, -40, 'inner consumes full -40px delta locally (100 -> 60)');
  assert.equal(res2.trail[0].swallowedDeltaX, 0, 'negative delta fully consumed locally, nothing swallowed');
  assert.equal(res2.trail[0].remainingDeltaY, 90);

  // Partial negative consumption at X limit under contain: inner 20 -> 0 consumes -20, excess -40 swallowed.
  inner2.scrollLeft = 20;
  const res2PartialX = distributeScrollDelta([inner2, outer2], -60, 0);
  assert.equal(outer2.scrollLeft, 0);
  assert.equal(res2PartialX.trail[0].deltaX, -20);
  assert.equal(res2PartialX.trail[0].swallowedDeltaX, -40, 'swallowed negative X excess keeps negative sign');

  // At inner left edge (scrollLeft 0) with negative X delta under contain: swallowed stays -40.
  inner2.scrollLeft = 0;
  const res2AtLeft = distributeScrollDelta([inner2, outer2], -40, 0);
  assert.equal(outer2.scrollLeft, 0);
  assert.equal(res2AtLeft.trail[0].swallowedDeltaX, -40, 'swallowed negative X excess keeps negative sign');

  // Shorthand 'auto contain' on model: X auto, Y contain.
  const inner3 = makeModel({
    id: 'inner3', behavior: 'auto contain', scrollLeft: 600, scrollTop: 800, w: 800, h: 1000,
  });
  assert.equal(inner3.overscrollBehaviorX, 'auto');
  assert.equal(inner3.overscrollBehaviorY, 'contain');
  assert.equal(inner3.overscrollBehavior, 'auto contain');

  // Controller object-form {dx, dy} / {deltaX, deltaY} preserves axis separation.
  const outerCoord = createScrollCoordinator({
    containerId: 'outer-coord', viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 1000, h: 2000 },
  });
  const innerCoord = createScrollCoordinator({
    containerId: 'inner-coord', viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 800, h: 1000 }, overscrollBehavior: 'contain auto',
  });
  innerCoord.model.setScroll(600, 800); // X at max 600, Y at max 800
  innerCoord.setParentScroller(outerCoord);
  const coordRes = innerCoord.distributeScrollDelta({ deltaX: 30, deltaY: 40 });
  assertResultShape(coordRes);
  assert.equal(innerCoord.scrollLeft, 600);
  assert.equal(innerCoord.scrollTop, 800);
  assert.equal(outerCoord.scrollLeft, 0, 'inner X contain blocks horizontal chaining to outer');
  assert.equal(outerCoord.scrollTop, 40, 'inner Y auto chains vertical delta to outer');
});

test('M1065 CSS Overscroll Behavior: non-scrollable overflow axes (visible/clip) ignore contain/none and pass delta through', () => {
  // overflow:visible is not a scroll container on that axis: overscroll-behavior is ignored per spec §4.
  const outer = makeModel({ id: 'outer', scrollTop: 100 });
  const nonScroll = makeModel({
    id: 'wrapper', behavior: 'contain', overflowX: 'visible', overflowY: 'visible',
    scrollTop: 0, h: 2000,
  });
  // ScrollModel forces maxScrollTop = 0 when overflowY === 'visible'.
  assert.equal(nonScroll.maxScrollTop, 0);
  const res = distributeScrollDelta([nonScroll, outer], 0, 75);
  assert.equal(nonScroll.scrollTop, 0);
  assert.equal(outer.scrollTop, 175, 'overflow:visible wrapper must not block page scroll even with contain');
  assert.equal(res.trail.length, 2);
  assert.equal(res.trail[0].deltaY, 0);
  assert.equal(res.trail[0].remainingDeltaY, 75, 'full delta passes through non-scrollable axis');
  assert.equal(res.trail[0].swallowedDeltaY, 0);
  assert.equal(res.trail[0].bounceY, false, 'no overscroll affordance on a non-scrollable axis');

  // Duck model explicitly declaring overflowY: 'visible' with non-zero maxScrollTop still must not consume or contain.
  const duckVisible = {
    containerId: 'duck-visible', overflowX: 'visible', overflowY: 'visible',
    scrollLeft: 0, scrollTop: 10, maxScrollLeft: 50, maxScrollTop: 500,
    overscrollBehaviorY: 'none',
    setScroll(l, t) { this.scrollLeft = l; this.scrollTop = t; },
  };
  const outerDuck = makeModel({ id: 'outer-duck2', w: 1000, scrollLeft: 50 }); // maxScrollLeft = 800
  const r2 = distributeScrollDelta([duckVisible, outerDuck], 25, -40);
  assert.equal(duckVisible.scrollLeft, 0);
  assert.equal(duckVisible.scrollTop, 10);
  assert.equal(outerDuck.scrollLeft, 75, 'overflowX visible passes dx (50 + 25)');
  assert.equal(outerDuck.scrollTop, 0, 'overflowY visible passes dy (outer auto clamps negative delta to 0 and retains excess)');
  assert.equal(r2.remainingDeltaY, -40, 'unconsumed negative excess at outer top keeps negative sign');

  // Single-axis scroll container with overflowX:'visible' (or explicit non-scroll X) still consumes and contains Y.
  const singleAxis = makeModel({
    id: 'single-axis', overflowX: 'visible', overflowY: 'auto', modeY: 'contain',
    scrollTop: 800, w: 500, h: 1000,
  });
  const outerSingle = makeModel({ id: 'outer-single', w: 1200, h: 2000 });
  const r3 = distributeScrollDelta([singleAxis, outerSingle], 30, 50);
  assert.equal(singleAxis.scrollLeft, 0, 'visible X never consumes locally');
  assert.equal(singleAxis.scrollTop, 800);
  assert.equal(outerSingle.scrollLeft, 30, 'X passes to outer');
  assert.equal(outerSingle.scrollTop, 0, 'Y contained on the scrollable Y axis');
});

test('M1065 stale out-of-bounds offsets (content shrank) clamp to bounds and keep remainder signs consistent', () => {
  // Content shrank without clampToBounds: inner.scrollTop stays 900 while maxScrollTop becomes 700.
  const inner = makeModel({ id: 'inner-shrink', scrollTop: 800 }); // max 800
  inner.setContentSize({ w: 200, h: 900 }); // maxScrollTop = 700, current scrollTop still 800 (per ScrollModel contract)
  assert.equal(inner.scrollTop, 800);
  assert.equal(inner.maxScrollTop, 700);

  const outer = makeModel({ id: 'outer-stale', scrollTop: 50 });
  // delta +50 downward: stale offset is already past bottom, inner applies 0, full +50 chains to outer.
  const down = distributeScrollDelta([inner, outer], 0, 50);
  assert.equal(inner.scrollTop, 800, 'inner setScroll not called with wrong position for zero applied');
  assert.equal(outer.scrollTop, 100);
  assert.equal(down.trail[0].deltaY, 0);
  assert.equal(down.trail[0].remainingDeltaY, 50);

  // delta -50 upward from stale 800 (clamped base 700): target 650. Inner moves to 650, nothing chains.
  const up = distributeScrollDelta([inner, outer], 0, -50);
  assert.equal(inner.scrollTop, 650, 'inner lands at clamped base 700 + (-50) = 650');
  assert.equal(outer.scrollTop, 100, 'outer receives nothing: inner consumed full 50px from clamped base');
  assert.equal(up.trail[0].deltaY, -50, 'deltaY reported relative to clamped base, not raw 900');
  assert.equal(up.trail[0].remainingDeltaY, 0);
  assert.equal(up.trail[0].swallowedDeltaY, 0);
  assert.equal(up.trail[0].scrollTop, 650);
  assert.equal(up.trail[0].bounceY, false);
  assert.equal(up.exhausted, true);

  // Duck model with negative stale scrollTop (-80 < min 0) and delta -30:
  const negDuck = {
    containerId: 'neg-stale', scrollLeft: 0, scrollTop: -80,
    maxScrollLeft: 0, maxScrollTop: 500, overscrollBehaviorY: 'auto',
    setScroll(l, t) { this.scrollLeft = Math.max(0, Math.min(500, l)); this.scrollTop = Math.max(0, Math.min(500, t)); },
  };
  const outerNeg = makeModel({ id: 'outer-neg', scrollTop: 100 });
  const negRes = distributeScrollDelta([negDuck, outerNeg], 0, -30);
  assert.equal(negDuck.scrollTop, -80, 'outward delta at negative stale boundary consumes 0 and does not rewrite inner');
  assert.equal(negRes.trail[0].deltaY, 0, 'applied relative to clamped base 0 is 0');
  assert.equal(negRes.trail[0].remainingDeltaY, -30);
  assert.equal(outerNeg.scrollTop, 70, 'outer receives the -30 excess with negative sign');

  // Same negative stale base (-80), inward positive delta +30: inner consumes 30 to reach 30 (not +110).
  const inRes = distributeScrollDelta([negDuck, outerNeg], 0, 30);
  assert.equal(negDuck.scrollTop, 30);
  assert.equal(inRes.trail[0].deltaY, 30);
  assert.equal(inRes.trail[0].remainingDeltaY, 0);
  assert.equal(outerNeg.scrollTop, 70, 'outer untouched: inner consumed full +30 from clamped base 0');
});

test('M1065 duck-typed models support overscrollBehavior shorthand fallback and longhand override', () => {
  const outer = { containerId: 'o', scrollLeft: 0, scrollTop: 0, maxScrollLeft: 100, maxScrollTop: 100, setScroll(l, t) { this.scrollLeft = l; this.scrollTop = t; } };
  const innerShorthandOnly = {
    containerId: 'i', overscrollBehavior: 'contain', // no overscrollBehaviorX/Y longhands
    scrollLeft: 100, scrollTop: 100, maxScrollLeft: 100, maxScrollTop: 100,
    setScroll(l, t) { this.scrollLeft = l; this.scrollTop = t; },
  };
  const res = distributeScrollDelta([innerShorthandOnly, outer], 50, 60);
  assert.equal(outer.scrollLeft, 0);
  assert.equal(outer.scrollTop, 0);
  assert.equal(res.trail[0].swallowedDeltaX, 50);
  assert.equal(res.trail[0].swallowedDeltaY, 60);
  assert.equal(res.exhausted, true);

  // Longhand overrides shorthand on that axis only (both directions).
  const innerMixed = {
    containerId: 'im', overscrollBehavior: 'contain', overscrollBehaviorY: 'auto',
    scrollLeft: 100, scrollTop: 100, maxScrollLeft: 100, maxScrollTop: 100,
    setScroll(l, t) { this.scrollLeft = l; this.scrollTop = t; },
  };
  outer.scrollLeft = 0;
  outer.scrollTop = 0;
  const res2 = distributeScrollDelta([innerMixed, outer], 50, 60);
  assert.equal(outer.scrollLeft, 0, 'shorthand contain still governs X');
  assert.equal(outer.scrollTop, 60, 'longhand auto overrides shorthand contain on Y');
  assert.equal(res2.trail[0].swallowedDeltaX, 50);
  assert.equal(res2.trail[0].remainingDeltaY, 60);

  const innerMixedX = {
    containerId: 'imx', overscrollBehavior: 'contain', overscrollBehaviorX: 'auto',
    scrollLeft: 100, scrollTop: 100, maxScrollLeft: 100, maxScrollTop: 100,
    setScroll(l, t) { this.scrollLeft = l; this.scrollTop = t; },
  };
  outer.scrollLeft = 0;
  outer.scrollTop = 0;
  const res2X = distributeScrollDelta([innerMixedX, outer], 50, 60);
  assert.equal(outer.scrollLeft, 50, 'longhand auto overrides shorthand contain on X');
  assert.equal(outer.scrollTop, 0, 'shorthand contain still governs Y');
  assert.equal(res2X.trail[0].remainingDeltaX, 50);
  assert.equal(res2X.trail[0].swallowedDeltaY, 60);

  // Invalid shorthand on duck model is validated atomically up front (nothing moves).
  const badShorthand = { ...innerShorthandOnly, overscrollBehavior: 'bogus-mode' };
  assert.throws(() => distributeScrollDelta([innerMixed, badShorthand], 20, 20), RangeError);
  assert.equal(innerMixed.scrollLeft, 100);
  assert.equal(innerMixed.scrollTop, 100);
});

test('M1065 three-level ancestor chain, outer exhaustion remainder, and coordinator return shape', () => {
  const root = makeModel({ id: 'root', scrollTop: 480 }); // max 800
  const mid = makeModel({ id: 'mid', scrollTop: 790 }); // max 800, 10px room
  const inner = makeModel({ id: 'inner', scrollTop: 790 }); // max 800, 10px room

  const res = distributeScrollDelta([inner, mid, root], 0, 100);
  assertResultShape(res);
  assert.equal(inner.scrollTop, 800, 'inner takes 10');
  assert.equal(mid.scrollTop, 800, 'mid takes 10 of remaining 90');
  assert.equal(root.scrollTop, 560, 'root takes 80 of remaining 80');
  assert.deepEqual(res.trail.map((t) => t.deltaY), [10, 10, 80]);
  assert.deepEqual(res.trail.map((t) => t.remainingDeltaY), [90, 80, 0]);
  assert.equal(res.remainingDeltaY, 0);
  assert.equal(res.exhausted, true);

  // Now push beyond root's capacity: root max is 800, give 300 -> root consumes 240, unconsumed 60 remains.
  const res2 = distributeScrollDelta([inner, mid, root], 0, 300);
  assert.equal(inner.scrollTop, 800);
  assert.equal(mid.scrollTop, 800);
  assert.equal(root.scrollTop, 800);
  assert.equal(res2.remainingDeltaX, 0);
  assert.equal(res2.remainingDeltaY, 60, 'unconsumed outer overflow reported with positive sign');
  assert.equal(res2.trail[2].remainingDeltaY, 60);
  assert.equal(res2.exhausted, false);

  // Zero delta is a no-op and reports exhausted without touching any model or visiting trail.
  let writes = 0;
  const tracked = makeModel({ id: 'tracked', scrollTop: 10 });
  const origSet = tracked.setScroll.bind(tracked);
  tracked.setScroll = (l, t) => { writes += 1; return origSet(l, t); };
  const zero = distributeScrollDelta([tracked], 0, 0);
  assertResultShape(zero);
  assert.equal(writes, 0);
  assert.deepEqual(zero.trail, []);
  assert.equal(zero.exhausted, true);
  assert.equal(zero.remainingDeltaX, 0);
  assert.equal(zero.remainingDeltaY, 0);

  // Negative unexhausted remainder at the very top of chain.
  root.scrollTop = 0;
  mid.scrollTop = 0;
  inner.scrollTop = 0;
  const topRes = distributeScrollDelta([inner, mid, root], 0, -85);
  assert.equal(topRes.remainingDeltaY, -85);
  assert.equal(topRes.exhausted, false);
  assert.equal(topRes.trail[2].bounceY, true, 'outermost at limit with auto also reports affordance');
});

test('M1065 overscroll mode predicates, parser/normalize contracts, and index re-exports stay stable', () => {
  assert.deepEqual([...OVERSCROLL_BEHAVIORS], ['auto', 'chain', 'contain', 'none']);
  assert.deepEqual(parseOverscrollBehavior(undefined), { x: 'auto', y: 'auto' });
  assert.deepEqual(parseOverscrollBehavior('contain'), { x: 'contain', y: 'contain' });
  assert.deepEqual(parseOverscrollBehavior('none auto'), { x: 'none', y: 'auto' });
  assert.equal(normalizeOverscrollBehavior(undefined), 'auto');
  assert.equal(overscrollAllowsChain('auto'), true);
  assert.equal(overscrollAllowsChain('chain'), true);
  assert.equal(overscrollAllowsChain('contain'), false);
  assert.equal(overscrollAllowsChain('none'), false);
  assert.equal(overscrollShowsBounce('auto'), true);
  assert.equal(overscrollShowsBounce('contain'), true);
  assert.equal(overscrollShowsBounce('chain'), false);
  assert.equal(overscrollShowsBounce('none'), false);
  assert.throws(() => normalizeOverscrollBehavior('bogus'), RangeError);
  assert.throws(() => parseOverscrollBehavior('contain bogus'), RangeError);

  // Module re-exports through scroll-controller/index.mjs remain bound to the same functions.
  assert.equal(scrollControllerExports.distributeScrollDelta, distributeScrollDelta);
  assert.equal(scrollControllerExports.computeAxisOverscroll, computeAxisOverscroll);
  assert.equal(scrollControllerExports.parseOverscrollBehavior, parseOverscrollBehavior);
  assert.equal(scrollControllerExports.overscrollAllowsChain, overscrollAllowsChain);
  assert.equal(scrollControllerExports.overscrollShowsBounce, overscrollShowsBounce);
});

test('M1065 scrollable zero-max (short content) container IS at scroll boundary: contain/none block outer chaining', () => {
  // Per CSS Overscroll Behavior §3: "If a scroll container has no potential to scroll, because
  // it does not overflow in the direction of the scroll, the element is always considered to be
  // at the scroll boundary." With overflow:auto/scroll and short content, it is still a scroll
  // container, so overscroll-behavior applies. (Contrast overflow:visible, which is not a scroll container.)
  for (const behavior of ['contain', 'none', 'auto']) {
    const outer = makeModel({ id: `outer-z-${behavior}`, scrollTop: 10 });
    const inner = makeModel({ id: `inner-z-${behavior}`, behavior, overflowY: 'scroll', h: 150 }); // maxScrollTop = 0
    assert.equal(inner.maxScrollTop, 0);
    const res = distributeScrollDelta([inner, outer], 0, 40);
    assert.equal(inner.scrollTop, 0);
    if (behavior === 'auto') {
      assert.equal(outer.scrollTop, 50, 'auto on zero-overflow scroll container chains');
      assert.equal(res.trail[0].remainingDeltaY, 40);
    } else {
      assert.equal(outer.scrollTop, 10, `${behavior} on zero-overflow scroll container still blocks chaining`);
      assert.equal(res.trail[0].swallowedDeltaY, 40);
      assert.equal(res.trail[0].bounceY, behavior === 'contain');
    }
  }
});
