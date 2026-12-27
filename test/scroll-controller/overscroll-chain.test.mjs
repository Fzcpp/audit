import test from 'node:test';
import assert from 'node:assert/strict';
import { createScrollContainer } from '../../src/scroll-controller/scroll-model.mjs';
import { createScrollCoordinator } from '../../src/scroll-controller/controller.mjs';
import {
  OVERSCROLL_BEHAVIORS,
  parseOverscrollBehavior,
  computeAxisOverscroll,
  distributeScrollDelta,
} from '../../src/scroll-controller/overscroll-chain.mjs';

function makeModel({ id = 'm', modeY, modeX, behavior, scrollTop = 0, scrollLeft = 0, h = 1000, w = 200 } = {}) {
  const m = createScrollContainer({
    containerId: id,
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w, h },
    overscrollBehavior: behavior,
    overscrollBehaviorX: modeX,
    overscrollBehaviorY: modeY,
  });
  if (scrollTop !== 0 || scrollLeft !== 0) m.setScroll(scrollLeft, scrollTop);
  return m;
}

test('M902 overscroll: shorthand parsing and validation', () => {
  assert.deepEqual(OVERSCROLL_BEHAVIORS, ['auto', 'chain', 'contain', 'none']);
  assert.deepEqual(parseOverscrollBehavior(undefined), { x: 'auto', y: 'auto' });
  assert.deepEqual(parseOverscrollBehavior('contain'), { x: 'contain', y: 'contain' });
  assert.deepEqual(parseOverscrollBehavior('auto contain'), { x: 'auto', y: 'contain' });
  assert.deepEqual(parseOverscrollBehavior('  none   chain '), { x: 'none', y: 'chain' });
  assert.throws(() => parseOverscrollBehavior(''), RangeError);
  assert.throws(() => parseOverscrollBehavior('auto none contain'), RangeError);
  assert.throws(() => parseOverscrollBehavior('bounce'), RangeError);
  assert.throws(() => parseOverscrollBehavior(7), TypeError);

  const m = makeModel({ behavior: 'contain', modeY: 'none' });
  assert.equal(m.overscrollBehaviorX, 'contain', 'per-axis option overrides shorthand on its axis');
  assert.equal(m.overscrollBehaviorY, 'none');
  assert.equal(m.overscrollBehavior, 'contain none');

  const m2 = makeModel({ behavior: 'auto contain' });
  assert.equal(m2.overscrollBehaviorX, 'auto');
  assert.equal(m2.overscrollBehaviorY, 'contain');
  assert.equal(m2.overscrollBehavior, 'auto contain');

  m2.overscrollBehavior = 'chain';
  assert.equal(m2.overscrollBehaviorX, 'chain');
  assert.equal(m2.overscrollBehaviorY, 'chain');
  assert.equal(m2.overscrollBehavior, 'chain');

  assert.throws(() => { m2.overscrollBehavior = 'bogus'; }, RangeError);
  assert.equal(m2.overscrollBehavior, 'chain', 'rejected shorthand leaves both axes intact');
  assert.throws(() => { m2.overscrollBehaviorX = 'emissive'; }, RangeError);
  assert.throws(() => makeModel({ behavior: 'auto bogus' }), RangeError);

  assert.equal(m2.setOverscrollBehavior('contain'), 'contain chain');
  assert.throws(() => m2.setOverscrollBehavior('none', 'bogus'), RangeError);
  assert.equal(m2.overscrollBehavior, 'contain chain', 'setOverscrollBehavior validates before assigning');
});

test('M902 overscroll: computeAxisOverscroll splits applied/propagated/swallowed/bounce per mode', () => {
  // current 80, max 100, delta +50 -> applies 20, remaining 30.
  assert.deepEqual(computeAxisOverscroll(80, 100, 50, 'auto'), {
    applied: 20, remaining: 30, propagated: 30, swallowed: 0, bounce: true, allowsChain: true, target: 100,
  });
  assert.deepEqual(computeAxisOverscroll(80, 100, 50, 'chain'), {
    applied: 20, remaining: 30, propagated: 30, swallowed: 0, bounce: false, allowsChain: true, target: 100,
  });
  assert.deepEqual(computeAxisOverscroll(80, 100, 50, 'contain'), {
    applied: 20, remaining: 30, propagated: 0, swallowed: 30, bounce: true, allowsChain: false, target: 100,
  });
  assert.deepEqual(computeAxisOverscroll(80, 100, 50, 'none'), {
    applied: 20, remaining: 30, propagated: 0, swallowed: 30, bounce: false, allowsChain: false, target: 100,
  });

  // Fully inside bounds: everything consumed locally, no bounce regardless of mode.
  const inside = computeAxisOverscroll(0, 100, 40, 'contain');
  assert.equal(inside.applied, 40);
  assert.equal(inside.remaining, 0);
  assert.equal(inside.bounce, false);

  // At the top boundary with a negative delta: nothing applies.
  const atTop = computeAxisOverscroll(0, 100, -30, 'auto');
  assert.equal(atTop.applied, 0);
  assert.equal(atTop.propagated, -30);
  assert.equal(atTop.bounce, true);

  // maxScroll 0 (visible overflow / short content) is always at the boundary.
  const flat = computeAxisOverscroll(0, 0, 25, 'chain');
  assert.equal(flat.applied, 0);
  assert.equal(flat.propagated, 25);
  assert.equal(flat.bounce, false);

  assert.throws(() => computeAxisOverscroll(Number.NaN, 100, 10, 'auto'), TypeError);
  assert.throws(() => computeAxisOverscroll(0, 100, 10, 'bounce'), RangeError);
});

test('M902 overscroll: inner at bottom limit chains the remainder to the outer scroller', () => {
  const outer = makeModel({ id: 'outer', scrollTop: 0 }); // max 800
  const inner = makeModel({ id: 'inner', scrollTop: 780, h: 1000 }); // max 800, 20px of room
  inner.parentScroller = outer;

  const res = distributeScrollDelta([inner, outer], 0, 50);
  assert.equal(inner.scrollTop, 800, 'inner consumes its last 20px');
  assert.equal(outer.scrollTop, 30, 'outer receives the remaining 30px');
  assert.equal(res.trail.length, 2);
  assert.equal(res.trail[0].model, inner);
  assert.equal(res.trail[0].deltaY, 20);
  assert.equal(res.trail[0].remainingDeltaY, 30);
  assert.equal(res.trail[0].bounceY, true, 'auto still reports the overscroll affordance');
  assert.equal(res.trail[1].model, outer);
  assert.equal(res.trail[1].deltaY, 30);
  assert.equal(res.remainingDeltaY, 0);
  assert.equal(res.exhausted, true);
});

test('M902 overscroll: contain swallows at the boundary (per-axis), chain propagates without bounce', () => {
  // contain on Y: the outer scroller never moves on Y, but X still chains.
  const outer = makeModel({ id: 'outer' });
  const inner = makeModel({ id: 'inner', modeY: 'contain', scrollTop: 800, scrollLeft: 0 });
  inner.parentScroller = outer;
  const res = distributeScrollDelta([inner, outer], 0, 120);
  assert.equal(inner.scrollTop, 800);
  assert.equal(outer.scrollTop, 0, 'contain stops Y chaining at the boundary');
  assert.equal(res.trail.length, 1, 'walk stops on the contained axis');
  assert.equal(res.trail[0].swallowedDeltaY, 120);
  assert.equal(res.trail[0].bounceY, true, 'contain may still show the bounce');
  assert.equal(res.exhausted, true);

  // X chains independently of the contained Y axis.
  const outer2 = makeModel({ id: 'outer2' });
  const inner2 = makeModel({ id: 'inner2', modeY: 'contain', scrollTop: 800, scrollLeft: 0 });
  inner2.parentScroller = outer2;
  const res2 = distributeScrollDelta([inner2, outer2], 30, 120);
  assert.equal(inner2.scrollLeft, 0, 'inner2 has maxScrollLeft 0 (content width == viewport)');
  assert.equal(outer2.scrollLeft, 0, 'outer2 also has maxScrollLeft 0');
  assert.equal(res2.remainingDeltaX, 30, 'unconsumed X remainder survives');
  assert.equal(res2.remainingDeltaY, 0, 'contained Y remainder was swallowed');

  // chain: propagates like auto but without the bounce affordance.
  const o3 = makeModel({ id: 'o3' });
  const i3 = makeModel({ id: 'i3', modeY: 'chain', scrollTop: 800 });
  i3.parentScroller = o3;
  const res3 = distributeScrollDelta([i3, o3], 0, 45);
  assert.equal(o3.scrollTop, 45);
  assert.equal(res3.trail[0].bounceY, false);
  assert.equal(res3.trail[0].remainingDeltaY, 45);

  // none: swallows and shows no bounce.
  const o4 = makeModel({ id: 'o4' });
  const i4 = makeModel({ id: 'i4', modeY: 'none', scrollTop: 800 });
  i4.parentScroller = o4;
  const res4 = distributeScrollDelta([i4, o4], 0, 45);
  assert.equal(o4.scrollTop, 0);
  assert.equal(res4.trail[0].bounceY, false);
  assert.equal(res4.trail[0].swallowedDeltaY, 45);
});

test('M902 overscroll: three-level chain stops at the first contain container', () => {
  const root = makeModel({ id: 'root' });
  const mid = makeModel({ id: 'mid', modeY: 'auto', scrollTop: 790 });
  const inner = makeModel({ id: 'inner', modeY: 'auto', scrollTop: 800 });
  inner.parentScroller = mid;
  mid.parentScroller = root;

  const res = distributeScrollDelta([inner, mid, root], 0, 100);
  assert.equal(inner.scrollTop, 800, 'inner already at its limit');
  assert.equal(mid.scrollTop, 800, 'mid consumes its last 10px');
  assert.equal(root.scrollTop, 90, 'root takes the rest');
  assert.deepEqual(res.trail.map((t) => t.containerId), ['inner', 'mid', 'root']);

  // Second wheel: mid now contains, so root must not move even though inner chains to mid.
  mid.overscrollBehaviorY = 'contain';
  const res2 = distributeScrollDelta([inner, mid, root], 0, 100);
  assert.equal(root.scrollTop, 90, 'root untouched: mid contained the chain');
  assert.equal(res2.trail.length, 2);
  assert.equal(res2.trail[1].swallowedDeltaY, 100);
});

test('M902 overscroll: coordinator.distributeScrollDelta walks parentScroller incl. coordinators', () => {
  const outerCoord = createScrollCoordinator({
    containerId: 'outer-coord',
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 200, h: 3000 },
  });
  const innerCoord = createScrollCoordinator({
    containerId: 'inner-coord',
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 200, h: 1000 },
    overscrollBehaviorY: 'chain',
  });
  innerCoord.model.setScroll(0, 800); // at inner limit (max 800)
  innerCoord.setParentScroller(outerCoord);

  const res = innerCoord.distributeScrollDelta(0, 70);
  assert.equal(innerCoord.scrollTop, 800);
  assert.equal(outerCoord.scrollTop, 70, 'delta reached the outer coordinator model');
  assert.equal(res.trail[0].model, innerCoord.model);
  assert.equal(res.trail[1].model, outerCoord.model);
  assert.equal(res.trail[0].bounceY, false, 'chain suppresses bounce');

  // Object form + containment on the inner coordinator.
  innerCoord.overscrollBehaviorY = 'contain';
  const res2 = innerCoord.distributeScrollDelta({ dx: 0, dy: 40 });
  assert.equal(outerCoord.scrollTop, 70, 'contain keeps the outer scroller put');
  assert.equal(res2.trail[0].swallowedDeltaY, 40);

  // Explicit models escape hatch.
  const solo = makeModel({ id: 'solo', scrollTop: 800 });
  const res3 = innerCoord.distributeScrollDelta(0, 25, { models: [solo] });
  assert.equal(res3.remainingDeltaY, 25);
  assert.equal(solo.scrollTop, 800);
});

test('M902 overscroll: whoChainsTo reflects per-axis mode and the registered parent', () => {
  const parent = makeModel({ id: 'parent' });
  const child = makeModel({ id: 'child', modeX: 'auto', modeY: 'contain' });
  assert.equal(child.whoChainsTo('x'), null, 'no parent registered yet');

  child.parentScroller = parent;
  assert.equal(child.whoChainsTo('x'), parent, 'auto X chains to parent');
  assert.equal(child.whoChainsTo('y'), null, 'contain Y does not chain');

  child.overscrollBehaviorY = 'chain';
  assert.equal(child.whoChainsTo('vertical'), parent);
  child.overscrollBehaviorX = 'none';
  assert.equal(child.whoChainsTo('horizontal'), null);

  assert.equal(child.setParentScroller(parent), parent);
  assert.equal(child.parentScroller, parent);
  child.setParentScroller(null);
  assert.equal(child.whoChainsTo('y'), null);
  assert.throws(() => child.whoChainsTo('z'), RangeError);

  // Self-parent (cycle) never receives its own overflow.
  child.parentScroller = child;
  child.overscrollBehaviorY = 'auto';
  assert.equal(child.whoChainsTo('y'), null);
});

test('M902 fix: distributeScrollDelta is atomic — mid-chain validation failure moves nothing', () => {
  // A malformed model later in the chain must not leave earlier containers already scrolled:
  // the whole chain's state is read/validated before the first setScroll.
  const inner = makeModel({ id: 'fix-inner', scrollTop: 750 });
  const bad = {
    containerId: 'bad', scrollLeft: 0, scrollTop: Number.NaN,
    maxScrollLeft: 0, maxScrollTop: 800,
    overscrollBehaviorX: 'auto', overscrollBehaviorY: 'auto', setScroll() {},
  };
  assert.throws(() => distributeScrollDelta([inner, bad], 0, 100), TypeError);
  assert.equal(inner.scrollTop, 750, 'inner untouched: validation happens before any write');
});

test('M902 fix: a throwing setScroll mid-chain rolls back earlier writes', () => {
  const inner = makeModel({ id: 'fix-inner2', scrollTop: 750 });
  const outer = makeModel({ id: 'fix-outer2', scrollTop: 0 });
  const orig = outer.setScroll.bind(outer);
  let calls = 0;
  outer.setScroll = () => { calls += 1; throw new Error('outer boom'); };
  assert.throws(() => distributeScrollDelta([inner, outer], 0, 100), /outer boom/);
  assert.equal(inner.scrollTop, 750, 'inner write rolled back to its pre-call offset');
  // The throwing write is attempted, then the rollback retries it (a setScroll that moved
  // before throwing is restored the same way), so the stub sees exactly two calls.
  assert.equal(calls, 2, 'throwing write + its rollback retry');
  outer.setScroll = orig;
});

test('M902 fix: computeAxisOverscroll never flips the remainder sign for a stale current offset', () => {
  // current 900 > max 800 (content shrank, clampToBounds not yet run). delta -50 must apply
  // -50 from the clamped base 800 with no remainder — never propagated +50.
  const up = computeAxisOverscroll(900, 800, -50, 'auto');
  assert.equal(up.applied, -50);
  assert.equal(up.remaining, 0);
  assert.equal(up.propagated, 0);
  assert.equal(up.target, 750);
  // delta +50 from the stale base: already past the max, nothing applies, +50 propagates.
  const down = computeAxisOverscroll(900, 800, 50, 'auto');
  assert.equal(down.applied, 0);
  assert.equal(down.propagated, 50);
  assert.equal(down.target, 800);
});

test('M902 fix: trail reports what setScroll actually applied (tighter clamp keeps the shortfall)', () => {
  // Duck model whose setScroll clamps tighter than maxScrollTop advertises: the 5px shortfall
  // must stay in the propagated remainder, not vanish from the trail.
  const duck = {
    containerId: 'duck', scrollLeft: 0, scrollTop: 90,
    maxScrollLeft: 0, maxScrollTop: 100,
    overscrollBehaviorX: 'auto', overscrollBehaviorY: 'auto',
    setScroll(l, t) { this.scrollTop = Math.min(t, 95); },
  };
  const res = distributeScrollDelta([duck], 0, 50);
  assert.equal(res.trail[0].deltaY, 5, 'actual applied, not the pre-clamp 10');
  assert.equal(res.trail[0].remainingDeltaY, 45);
  assert.equal(res.remainingDeltaY, 45);
  assert.equal(res.exhausted, false);
});

test('M902 fix: coordinator object-form delta defaults a missing axis to 0', () => {
  const inner = makeModel({ id: 'fix-coord', scrollTop: 0 });
  const coord = createScrollCoordinator({ model: inner });
  const res = coord.distributeScrollDelta({ dy: 40 });
  assert.equal(inner.scrollTop, 40);
  assert.equal(res.trail[0].deltaY, 40);
  const res2 = coord.distributeScrollDelta({ dx: 0, dy: 0 });
  assert.equal(res2.exhausted, true);
});

test('M902 overscroll: programmatic setScroll at the limit reports no propagation fields (dispatch stays local)', () => {
  // setScroll/scrollBy remain purely local clamps: chain distribution is the explicit
  // distributeScrollDelta entry point, so a direct write past the max just clamps.
  const m = makeModel({ id: 'local', scrollTop: 780 });
  const res = m.scrollBy(0, 100);
  assert.equal(m.scrollTop, 800);
  assert.equal(res.deltaY, 20);
  assert.equal(res.scrollTop, 800);
});
