import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAxisOverscroll,
  distributeScrollDelta,
} from '../../src/scroll-controller/overscroll-chain.mjs';

// Boundary-math invariants for nested scroll chaining (M1329): a scroller
// consumes only what its bounds allow and passes ONLY the unconsumed
// overflow delta to its parent — full delta when the inner scroller is
// mid-range never leaks, and a negative delta at the top boundary chains
// with its sign intact. Self-contained duck models: scrollLeft/scrollTop,
// maxScrollLeft/maxScrollTop, overscrollBehaviorX/Y, setScroll.

function makeDuck({
  id = 'm',
  scrollLeft = 0,
  scrollTop = 0,
  maxScrollLeft = 0,
  maxScrollTop = 100,
  behaviorX = 'auto',
  behaviorY = 'auto',
} = {}) {
  return {
    containerId: id,
    scrollLeft,
    scrollTop,
    maxScrollLeft,
    maxScrollTop,
    overscrollBehaviorX: behaviorX,
    overscrollBehaviorY: behaviorY,
    setScroll(l, t) {
      this.scrollLeft = l;
      this.scrollTop = t;
    },
  };
}

const INNER_MAX = 100;
const OUTER_MAX = 500;

test('M1329 boundary: inner at 80 + 60 delta -> inner reaches 100 and outer gets exactly 40 overflow', () => {
  const inner = makeDuck({ id: 'inner', scrollTop: 80, maxScrollTop: INNER_MAX });
  const outer = makeDuck({ id: 'outer', scrollTop: 0, maxScrollTop: OUTER_MAX });

  const res = distributeScrollDelta([inner, outer], 0, 60);

  assert.equal(inner.scrollTop, 100, 'inner consumes only its 20px of remaining room');
  assert.equal(outer.scrollTop, 40, 'outer receives exactly the unconsumed 40px overflow');
  assert.equal(res.trail.length, 2);
  assert.equal(res.trail[0].containerId, 'inner');
  assert.equal(res.trail[0].deltaY, 20);
  assert.equal(res.trail[0].remainingDeltaY, 40, 'only unconsumed overflow propagates');
  assert.equal(res.trail[0].swallowedDeltaY, 0);
  assert.equal(res.trail[0].bounceY, true, 'boundary hit with leftover reports the affordance under auto');
  assert.equal(res.trail[1].containerId, 'outer');
  assert.equal(res.trail[1].deltaY, 40);
  assert.equal(res.trail[1].remainingDeltaY, 0);
  assert.equal(res.trail[1].bounceY, false);
  assert.equal(res.remainingDeltaY, 0);
  assert.equal(res.exhausted, true);
  // Conservation: applied everywhere + final remainder === original delta.
  const appliedSum = res.trail.reduce((sum, t) => sum + t.deltaY, 0);
  assert.equal(appliedSum + res.remainingDeltaY, 60);
});

test('M1329 boundary: inner in the middle consumes the whole delta (0 leaked to outer)', () => {
  const inner = makeDuck({ id: 'inner', scrollTop: 50, maxScrollTop: INNER_MAX });
  const outer = makeDuck({ id: 'outer', scrollTop: 0, maxScrollTop: OUTER_MAX });

  const res = distributeScrollDelta([inner, outer], 0, 30);

  assert.equal(inner.scrollTop, 80);
  assert.equal(outer.scrollTop, 0, 'outer untouched: nothing leaked past a mid-range inner');
  assert.equal(res.trail.length, 1, 'walk stops once the delta is fully consumed');
  assert.equal(res.trail[0].deltaY, 30);
  assert.equal(res.trail[0].remainingDeltaY, 0);
  assert.equal(res.trail[0].swallowedDeltaY, 0);
  assert.equal(res.trail[0].bounceY, false);
  assert.equal(res.remainingDeltaY, 0);
  assert.equal(res.exhausted, true);

  // Same invariant at the single-axis level.
  const axis = computeAxisOverscroll(50, INNER_MAX, 30, 'auto');
  assert.equal(axis.applied, 30);
  assert.equal(axis.remaining, 0);
  assert.equal(axis.propagated, 0);
  assert.equal(axis.target, 80);
});

test('M1329 boundary: inner at 0 scrolling up chains the negative delta to outer with sign intact', () => {
  const inner = makeDuck({ id: 'inner', scrollTop: 0, maxScrollTop: INNER_MAX });
  const outer = makeDuck({ id: 'outer', scrollTop: 100, maxScrollTop: OUTER_MAX });

  const res = distributeScrollDelta([inner, outer], 0, -60);

  assert.equal(inner.scrollTop, 0, 'inner already at the top boundary consumes nothing');
  assert.equal(outer.scrollTop, 40, 'outer receives the full -60 (100 - 60)');
  assert.equal(res.trail.length, 2);
  assert.equal(res.trail[0].deltaY, 0);
  assert.equal(res.trail[0].remainingDeltaY, -60, 'negative overflow keeps its sign when chained');
  assert.equal(res.trail[0].bounceY, true);
  assert.equal(res.trail[1].deltaY, -60);
  assert.equal(res.trail[1].remainingDeltaY, 0);
  assert.equal(res.remainingDeltaY, 0);
  assert.equal(res.exhausted, true);

  // Partial upward consumption: inner at 20 takes -20, outer takes the remaining -40.
  const inner2 = makeDuck({ id: 'inner2', scrollTop: 20, maxScrollTop: INNER_MAX });
  const outer2 = makeDuck({ id: 'outer2', scrollTop: 100, maxScrollTop: OUTER_MAX });
  const res2 = distributeScrollDelta([inner2, outer2], 0, -60);
  assert.equal(inner2.scrollTop, 0);
  assert.equal(outer2.scrollTop, 60);
  assert.deepEqual(res2.trail.map((t) => t.deltaY), [-20, -40]);
  assert.deepEqual(res2.trail.map((t) => t.remainingDeltaY), [-40, 0]);
});

test('M1329 boundary: exact landing on the inner boundary chains nothing (no phantom overflow)', () => {
  const inner = makeDuck({ id: 'inner', scrollTop: 80, maxScrollTop: INNER_MAX });
  const outer = makeDuck({ id: 'outer', scrollTop: 0, maxScrollTop: OUTER_MAX });

  const res = distributeScrollDelta([inner, outer], 0, 20);

  assert.equal(inner.scrollTop, 100);
  assert.equal(outer.scrollTop, 0, '20 exactly reaches the boundary: zero overflow to propagate');
  assert.equal(res.trail.length, 1);
  assert.equal(res.trail[0].deltaY, 20);
  assert.equal(res.trail[0].remainingDeltaY, 0);
  assert.equal(res.trail[0].bounceY, false, 'landing exactly on the limit with 0 remainder is not overscroll');
  assert.equal(res.exhausted, true);

  // One pixel past the boundary propagates exactly one pixel.
  const inner2 = makeDuck({ id: 'inner2', scrollTop: 80, maxScrollTop: INNER_MAX });
  const outer2 = makeDuck({ id: 'outer2', scrollTop: 0, maxScrollTop: OUTER_MAX });
  const res2 = distributeScrollDelta([inner2, outer2], 0, 21);
  assert.equal(inner2.scrollTop, 100);
  assert.equal(outer2.scrollTop, 1);
  assert.equal(res2.trail[0].remainingDeltaY, 1);
});

test('M1329 boundary: overflow beyond the outer max (500) is reported unconsumed, signs preserved', () => {
  // Positive: inner 80 takes 20 of +100, outer 480 takes 20 of the remaining 80, 60 unconsumed.
  const inner = makeDuck({ id: 'inner', scrollTop: 80, maxScrollTop: INNER_MAX });
  const outer = makeDuck({ id: 'outer', scrollTop: 480, maxScrollTop: OUTER_MAX });
  const res = distributeScrollDelta([inner, outer], 0, 100);
  assert.equal(inner.scrollTop, 100);
  assert.equal(outer.scrollTop, 500, 'outer clamps at its own max, never beyond');
  assert.deepEqual(res.trail.map((t) => t.deltaY), [20, 20]);
  assert.deepEqual(res.trail.map((t) => t.remainingDeltaY), [80, 60]);
  assert.equal(res.remainingDeltaY, 60, 'unconsumed remainder past the outermost scroller keeps positive sign');
  assert.equal(res.exhausted, false);

  // Negative: inner 20 takes -20 of -100, outer 10 takes -10 of the remaining -80, -70 unconsumed.
  const innerN = makeDuck({ id: 'innerN', scrollTop: 20, maxScrollTop: INNER_MAX });
  const outerN = makeDuck({ id: 'outerN', scrollTop: 10, maxScrollTop: OUTER_MAX });
  const resN = distributeScrollDelta([innerN, outerN], 0, -100);
  assert.equal(innerN.scrollTop, 0);
  assert.equal(outerN.scrollTop, 0, 'outer clamps at 0, never below');
  assert.deepEqual(resN.trail.map((t) => t.deltaY), [-20, -10]);
  assert.deepEqual(resN.trail.map((t) => t.remainingDeltaY), [-80, -70]);
  assert.equal(resN.remainingDeltaY, -70, 'unconsumed negative remainder keeps negative sign');
  assert.equal(resN.exhausted, false);
});

test('M1329 boundary: contain swallows only the overflow past the inner boundary; chain propagates it without bounce', () => {
  const innerC = makeDuck({ id: 'innerC', scrollTop: 80, maxScrollTop: INNER_MAX, behaviorY: 'contain' });
  const outerC = makeDuck({ id: 'outerC', scrollTop: 0, maxScrollTop: OUTER_MAX });
  const resC = distributeScrollDelta([innerC, outerC], 0, 60);
  assert.equal(innerC.scrollTop, 100, 'contain still consumes its own 20px of room');
  assert.equal(outerC.scrollTop, 0, 'outer receives nothing: the 40px overflow is swallowed');
  assert.equal(resC.trail.length, 1);
  assert.equal(resC.trail[0].deltaY, 20);
  assert.equal(resC.trail[0].remainingDeltaY, 0);
  assert.equal(resC.trail[0].swallowedDeltaY, 40);
  assert.equal(resC.trail[0].bounceY, true, 'contain may still show the local affordance');
  assert.equal(resC.exhausted, true);

  const innerCh = makeDuck({ id: 'innerCh', scrollTop: 80, maxScrollTop: INNER_MAX, behaviorY: 'chain' });
  const outerCh = makeDuck({ id: 'outerCh', scrollTop: 0, maxScrollTop: OUTER_MAX });
  const resCh = distributeScrollDelta([innerCh, outerCh], 0, 60);
  assert.equal(innerCh.scrollTop, 100);
  assert.equal(outerCh.scrollTop, 40, 'chain propagates the same 40px overflow as auto');
  assert.equal(resCh.trail[0].remainingDeltaY, 40);
  assert.equal(resCh.trail[0].swallowedDeltaY, 0);
  assert.equal(resCh.trail[0].bounceY, false, 'chain suppresses the affordance');
});

test('M1329 boundary: horizontal axis follows the same 100/500 split independently of Y', () => {
  const inner = makeDuck({ id: 'inner', scrollLeft: 80, maxScrollLeft: INNER_MAX, maxScrollTop: 0 });
  const outer = makeDuck({ id: 'outer', scrollLeft: 0, maxScrollLeft: OUTER_MAX, maxScrollTop: 0 });

  const res = distributeScrollDelta([inner, outer], 60, 0);
  assert.equal(inner.scrollLeft, 100);
  assert.equal(outer.scrollLeft, 40);
  assert.equal(res.trail[0].deltaX, 20);
  assert.equal(res.trail[0].remainingDeltaX, 40);
  assert.equal(res.trail[1].deltaX, 40);
  assert.equal(res.remainingDeltaX, 0);
  assert.equal(res.exhausted, true);

  // Negative horizontal chain at the left boundary.
  const innerL = makeDuck({ id: 'innerL', scrollLeft: 0, maxScrollLeft: INNER_MAX, maxScrollTop: 0 });
  const outerL = makeDuck({ id: 'outerL', scrollLeft: 100, maxScrollLeft: OUTER_MAX, maxScrollTop: 0 });
  const resL = distributeScrollDelta([innerL, outerL], -60, 0);
  assert.equal(innerL.scrollLeft, 0);
  assert.equal(outerL.scrollLeft, 40);
  assert.equal(resL.trail[0].remainingDeltaX, -60);
  assert.equal(resL.trail[1].deltaX, -60);
});

test('M1329 boundary: fractional deltas split exactly at the boundary (no rounding of the overflow)', () => {
  const inner = makeDuck({ id: 'inner', scrollTop: 80.5, maxScrollTop: INNER_MAX });
  const outer = makeDuck({ id: 'outer', scrollTop: 0.25, maxScrollTop: OUTER_MAX });

  const res = distributeScrollDelta([inner, outer], 0, 60.5);
  assert.equal(inner.scrollTop, 100);
  assert.equal(outer.scrollTop, 41.25, 'outer gains exactly the 41px overflow past the boundary');
  assert.equal(res.trail[0].deltaY, 19.5);
  assert.equal(res.trail[0].remainingDeltaY, 41);
  assert.equal(res.trail[1].deltaY, 41);
  assert.equal(res.exhausted, true);
});

test('M1329 boundary: computeAxisOverscroll conserves delta and never flips the remainder sign', () => {
  const cases = [
    // [current, max, delta, mode, applied, remaining, propagated, swallowed]
    [80, 100, 60, 'auto', 20, 40, 40, 0],
    [50, 100, 30, 'auto', 30, 0, 0, 0],
    [0, 100, -60, 'auto', 0, -60, -60, 0],
    [20, 100, -60, 'auto', -20, -40, -40, 0],
    [100, 100, 50, 'auto', 0, 50, 50, 0],
    [0, 100, -50, 'contain', 0, -50, 0, -50],
    [80, 100, 60, 'contain', 20, 40, 0, 40],
    [80, 100, 20, 'auto', 20, 0, 0, 0],
  ];
  for (const [current, max, delta, mode, applied, remaining, propagated, swallowed] of cases) {
    const r = computeAxisOverscroll(current, max, delta, mode);
    assert.equal(r.applied, applied, `applied for ${[current, max, delta, mode].join(',')}`);
    assert.equal(r.remaining, remaining, 'remaining = delta - applied, sign intact');
    assert.equal(r.propagated, propagated);
    assert.equal(r.swallowed, swallowed);
    assert.equal(r.applied + r.remaining, delta, 'delta is conserved: applied + remaining === delta');
    assert.equal(r.remaining, r.propagated + r.swallowed, 'remainder is fully accounted as propagated + swallowed');
    if (r.applied !== 0) assert.equal(Math.sign(r.applied), Math.sign(delta));
    if (r.remaining !== 0) assert.equal(Math.sign(r.remaining), Math.sign(delta));
    assert.ok(!Object.is(r.applied, -0) && !Object.is(r.remaining, -0), 'no negative zero leaks into the split');
  }
});
