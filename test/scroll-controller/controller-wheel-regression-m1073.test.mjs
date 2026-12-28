import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createScrollCoordinator,
  dispatchWheelToChain,
  pickScrollTarget,
  canConsumeScrollDelta,
} from '../../src/scroll-controller/controller.mjs';

function makeWheelEvent(overrides = {}) {
  const ev = {
    type: 'wheel',
    deltaX: 0,
    deltaY: 0,
    deltaMode: 0,
    cancelable: true,
    defaultPrevented: false,
    preventedCount: 0,
    stoppedCount: 0,
    preventDefault() {
      this.preventedCount += 1;
      if (this.cancelable !== false) this.defaultPrevented = true;
    },
    stopPropagation() { this.stoppedCount += 1; },
    ...overrides,
  };
  return ev;
}

function makeMockNode({
  id = 'node',
  parentNode = null,
  overflowX = 'auto',
  overflowY = 'auto',
  clientWidth = 200,
  clientHeight = 200,
  scrollWidth = 200,
  scrollHeight = 1000,
  scrollLeft = 0,
  scrollTop = 0,
  overscrollBehaviorX,
  overscrollBehaviorY,
  overscrollBehavior,
  computedOverflow,
  withListeners = true,
} = {}) {
  const listeners = new Map();
  const node = {
    nodeType: 1,
    tagName: 'DIV',
    id,
    parentNode,
    parentElement: parentNode,
    clientWidth,
    clientHeight,
    scrollWidth,
    scrollHeight,
    _scrollWrites: [],
    _dispatched: [],
  };
  if (overflowX !== undefined) node.overflowX = overflowX;
  if (overflowY !== undefined) node.overflowY = overflowY;
  if (overscrollBehaviorX !== undefined) node.overscrollBehaviorX = overscrollBehaviorX;
  if (overscrollBehaviorY !== undefined) node.overscrollBehaviorY = overscrollBehaviorY;
  if (overscrollBehavior !== undefined) node.overscrollBehavior = overscrollBehavior;
  if (computedOverflow !== undefined) {
    node._computedOverflow = computedOverflow;
    node.ownerDocument = {
      defaultView: {
        getComputedStyle: (el) => {
          const c = el._computedOverflow || {};
          return { overflowX: c.overflowX, overflowY: c.overflowY, overflow: c.overflowY !== undefined ? c.overflowY : c.overflowX };
        },
      },
    };
  }
  const defineOffset = (prop, initial) => {
    let value = initial;
    Object.defineProperty(node, prop, {
      enumerable: true,
      configurable: true,
      get() { return value; },
      set(next) { node._scrollWrites.push({ prop, value: next }); value = next; },
    });
  };
  defineOffset('scrollLeft', scrollLeft);
  defineOffset('scrollTop', scrollTop);
  if (withListeners) {
    node.addEventListener = (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      const arr = listeners.get(type);
      if (!arr.includes(fn)) arr.push(fn);
    };
    node.removeEventListener = (type, fn) => {
      const arr = listeners.get(type) || [];
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    };
    node.dispatchEvent = (ev) => {
      node._dispatched.push(ev);
      const arr = (listeners.get(ev.type) || []).slice();
      for (const fn of arr) fn(ev);
      return !ev.defaultPrevented;
    };
    node.listenerCount = (type) => (listeners.get(type) || []).length;
  }
  return node;
}

function makeModelPair(innerModel = {}, outerModel = {}) {
  const outer = createScrollCoordinator({
    containerId: 'outer',
    viewportRect: { x: 0, y: 0, w: 300, h: 600 },
    contentSize: { w: 300, h: 2400 },
    ...outerModel,
  });
  const inner = createScrollCoordinator({
    containerId: 'inner',
    viewportRect: { x: 20, y: 40, w: 250, h: 200 },
    contentSize: { w: 250, h: 1000 },
    ...innerModel,
  });
  inner.setParentScroller(outer);
  return { inner, outer };
}

// Review finding 1: single-scroller mode must never escape to an outer scroller.
test('regression P1-1: scrollByDelta at inner limit with contain never scrolls outer', () => {
  const { inner, outer } = makeModelPair({ scrollTop: 800, overscrollBehaviorY: 'contain' });
  const res = inner.scrollByDelta(0, 100);
  assert.equal(inner.scrollTop, 800);
  assert.equal(outer.scrollTop, 0, 'outer must not move when inner is contained at its limit');
  assert.equal(res.target, inner.model);
  assert.equal(res.appliedY, 0);
  assert.equal(res.consumed, false);
});

test('regression P1-1b: handleWheel chainRemainder:false at inner limit never scrolls outer', () => {
  const { inner, outer } = makeModelPair({ scrollTop: 800 });
  inner.handleWheel(makeWheelEvent({ deltaY: 100 }), { chainRemainder: false });
  assert.equal(inner.scrollTop, 800);
  assert.equal(outer.scrollTop, 0, 'chainRemainder:false resolves to the single innermost scroller');
});

test('regression P1-1c: drag partial room under auto chains remainder to outer like wheel', () => {
  const { inner, outer } = makeModelPair({ scrollTop: 780 });
  inner.handleDragStart({ pointerId: 7, button: 0, clientX: 100, clientY: 300 });
  const res = inner.handleDragMove({ pointerId: 7, clientX: 100, clientY: 200 });
  assert.equal(inner.scrollTop, 800, 'inner consumes its 20px room');
  assert.equal(outer.scrollTop, 80, 'unconsumed 80px chains to outer under auto');
  assert.equal(res.appliedY, 100);
  assert.ok(res.trail.length >= 2);
});

test('regression P1-1d: drag under contain swallows remainder at inner limit', () => {
  const { inner, outer } = makeModelPair({ scrollTop: 780, overscrollBehaviorY: 'contain' });
  inner.handleDragStart({ pointerId: 7, button: 0, clientX: 100, clientY: 300 });
  inner.handleDragMove({ pointerId: 7, clientX: 100, clientY: 200 });
  assert.equal(inner.scrollTop, 800);
  assert.equal(outer.scrollTop, 0, 'contain swallows the drag remainder');
});

test('regression P1-1e: attached drag at contain limit never scrolls outer via bubbling handlers', () => {
  const { inner, outer } = makeModelPair({ scrollTop: 800, overscrollBehaviorY: 'contain' });
  const outerEl = makeMockNode({ id: 'outer-el', scrollHeight: 2400, clientHeight: 600 });
  const innerEl = makeMockNode({ id: 'inner-el', parentNode: outerEl, scrollHeight: 1000, clientHeight: 200 });
  inner.attach(innerEl);
  outer.attach(outerEl);
  const down = { type: 'pointerdown', pointerId: 3, button: 0, clientX: 10, clientY: 100, defaultPrevented: false };
  const move = {
    type: 'pointermove', pointerId: 3, clientX: 10, clientY: 0, defaultPrevented: false,
    stopPropagation() { this._stopped = true; },
  };
  innerEl.dispatchEvent(down);
  outerEl.dispatchEvent(down);
  innerEl.dispatchEvent(move);
  outerEl.dispatchEvent(move);
  assert.equal(inner.scrollTop, 800);
  assert.equal(outer.scrollTop, 0, 'bubbled pointermove to outer must not scroll the background page');
  inner.destroy();
  outer.destroy();
});

// Review finding 2: DOM overscroll-behavior must be honored (no undefined helper swallowing it).
test('regression P1-2: dispatchWheelToChain honors DOM overscrollBehaviorY contain', () => {
  const outerEl = makeMockNode({ id: 'outer-el', scrollHeight: 2400, clientHeight: 600 });
  const innerEl = makeMockNode({
    id: 'inner-el', parentNode: outerEl, scrollTop: 800, overscrollBehaviorY: 'contain',
  });
  const res = dispatchWheelToChain(innerEl, 0, 50);
  assert.equal(innerEl.scrollTop, 800);
  assert.equal(outerEl.scrollTop, 0, 'contain on a DOM node blocks chaining to the outer background');
  assert.equal(res.handled, true);
});

test('regression P1-2b: DOM overscroll shorthand and inline style modes are honored', () => {
  const outerEl = makeMockNode({ id: 'outer-el', scrollHeight: 2400, clientHeight: 600 });
  const innerEl = makeMockNode({
    id: 'inner-el', parentNode: outerEl, scrollTop: 800, overscrollBehavior: 'none',
  });
  dispatchWheelToChain(innerEl, 0, 50);
  assert.equal(outerEl.scrollTop, 0, 'shorthand none swallows the remainder');

  const outerEl2 = makeMockNode({ id: 'outer-el-2', scrollHeight: 2400, clientHeight: 600 });
  const styledEl = makeMockNode({ id: 'styled-el', parentNode: outerEl2, scrollTop: 800 });
  styledEl.style = { overscrollBehaviorY: 'contain' };
  dispatchWheelToChain(styledEl, 0, 50);
  assert.equal(outerEl2.scrollTop, 0, 'inline style overscroll-behavior-y contain swallows the remainder');
});

// Review finding 3: target resolution starts at the innermost coordinator under the pointer.
test('regression P1-3: unattached inner coordinator model receives wheel for child event target', () => {
  const outerEl = makeMockNode({ id: 'outer-el', scrollHeight: 2400, clientHeight: 600 });
  const innerEl = makeMockNode({ id: 'inner-el', parentNode: outerEl, scrollHeight: 1000 });
  const child = makeMockNode({
    id: 'child', parentNode: innerEl, overflowY: 'visible', overflowX: 'visible', scrollHeight: 200, clientHeight: 200,
  });
  const coord = createScrollCoordinator({
    target: innerEl,
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 200, h: 1000 },
  });
  // Not attach()ed to innerEl: the coordinator model must still own the delta, not the raw DOM node.
  coord.handleWheel(makeWheelEvent({ deltaY: 50, target: child }));
  assert.equal(coord.model.scrollTop, 50, 'inner coordinator model consumes the delta');
  assert.equal(innerEl.scrollTop, 0, 'raw DOM node is not scrolled behind the coordinator model');
  assert.equal(outerEl.scrollTop, 0);
  coord.destroy();
});

test('regression P1-3b: outer.pickTarget(ev) resolves to inner scroller under pointer, not outer', () => {
  const outerEl = makeMockNode({ id: 'outer-el', scrollHeight: 2400, clientHeight: 600 });
  const innerEl = makeMockNode({ id: 'inner-el', parentNode: outerEl, scrollHeight: 1000 });
  const leaf = makeMockNode({
    id: 'leaf', parentNode: innerEl, overflowY: 'visible', overflowX: 'visible', scrollHeight: 200, clientHeight: 200,
  });
  const outer = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 300, h: 600 },
    contentSize: { w: 300, h: 2400 },
  });
  outer.attach(outerEl, { drag: false });
  const picked = outer.pickTarget(makeWheelEvent({ deltaY: 50, target: leaf }));
  assert.equal(picked, innerEl, 'pickTarget starts at event.target and finds the inner scrollable child');
  const pickedFrom = outer.pickTarget(0, 50, { from: innerEl });
  assert.equal(pickedFrom, innerEl, 'explicit from origin is never preempted by unshifting outer model');
  outer.destroy();
});

// Review finding 4: computed overflow must gate gesture consumption.
test('regression P1-4: computed overflow visible wrapper is skipped, computed auto outer picked', () => {
  const outerEl = makeMockNode({
    id: 'outer-el', scrollHeight: 2400, clientHeight: 600,
    overflowY: undefined, overflowX: undefined, computedOverflow: { overflowY: 'auto', overflowX: 'auto' },
  });
  const visibleWrap = makeMockNode({
    id: 'visible-wrap', parentNode: outerEl, scrollHeight: 900, clientHeight: 200,
    overflowY: undefined, overflowX: undefined, computedOverflow: { overflowY: 'visible', overflowX: 'visible' },
  });
  const leaf = makeMockNode({
    id: 'leaf', parentNode: visibleWrap, overflowY: 'visible', overflowX: 'visible', scrollHeight: 200, clientHeight: 200,
  });
  // Real DOM elements carry no own overflowX/Y: drop the mock defaults so only computed style speaks.
  delete outerEl.overflowY; delete outerEl.overflowX;
  delete visibleWrap.overflowY; delete visibleWrap.overflowX;
  assert.equal(canConsumeScrollDelta(visibleWrap, 0, 50), false, 'overflow:visible wrapper cannot consume wheel delta');
  assert.equal(pickScrollTarget(leaf, 0, 50), outerEl, 'nearest gesture-consumable scroller is the computed-auto outer');
  const res = dispatchWheelToChain(leaf, 0, 50);
  assert.equal(visibleWrap.scrollTop, 0, 'visible wrapper never moves');
  assert.equal(outerEl.scrollTop, 50);
  assert.equal(res.appliedY, 50);
});

test('regression P1-4b: computed overflow hidden wrapper never consumes wheel delta', () => {
  const outerEl = makeMockNode({
    id: 'outer-el', scrollHeight: 2400, clientHeight: 600,
    overflowY: undefined, overflowX: undefined, computedOverflow: { overflowY: 'auto', overflowX: 'auto' },
  });
  const hiddenCard = makeMockNode({
    id: 'hidden-card', parentNode: outerEl, scrollHeight: 900, clientHeight: 200,
    overflowY: undefined, overflowX: undefined, computedOverflow: { overflowY: 'hidden', overflowX: 'hidden' },
  });
  const leaf = makeMockNode({
    id: 'leaf', parentNode: hiddenCard, overflowY: 'visible', overflowX: 'visible', scrollHeight: 200, clientHeight: 200,
  });
  delete outerEl.overflowY; delete outerEl.overflowX;
  delete hiddenCard.overflowY; delete hiddenCard.overflowX;
  assert.equal(canConsumeScrollDelta(hiddenCard, 0, 50), false, 'overflow:hidden is programmatic-only, not wheel-consumable');
  dispatchWheelToChain(leaf, 0, 50);
  assert.equal(hiddenCard.scrollTop, 0, 'hidden wrapper is never wheel-scrolled');
  assert.equal(outerEl.scrollTop, 50, 'delta passes through the hidden wrapper to the real scroller');
});

// Review finding 5: constructor with a non-EventTarget element must not throw.
test('regression P1-5: new ScrollCoordinator({element}) without addEventListener does not throw', () => {
  let coord;
  assert.doesNotThrow(() => {
    coord = createScrollCoordinator({
      element: { scrollHeight: 100, clientHeight: 100, overflowY: 'visible' },
      viewportRect: { x: 0, y: 0, w: 100, h: 100 },
      contentSize: { w: 100, h: 100 },
    });
  });
  assert.ok(coord);
  assert.equal(coord.scrollTop, 0);
  coord.destroy();
});
