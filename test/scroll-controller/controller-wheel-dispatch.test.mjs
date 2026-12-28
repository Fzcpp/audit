import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ScrollCoordinator,
  createScrollCoordinator,
  normalizeWheelDelta,
  pickScrollTarget,
  canConsumeScrollDelta,
  dispatchWheelToChain,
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
    stopPropagation() {
      this.stoppedCount += 1;
    },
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
  rect,
  withListeners = true,
} = {}) {
  const listeners = new Map();
  const node = {
    nodeType: 1,
    tagName: 'DIV',
    id,
    parentNode,
    parentElement: parentNode,
    overflowX,
    overflowY,
    clientWidth,
    clientHeight,
    scrollWidth,
    scrollHeight,
    scrollLeft,
    scrollTop,
    overscrollBehaviorX,
    overscrollBehaviorY,
    overscrollBehavior,
    _scrollWrites: [],
    _dispatched: [],
  };
  if (overscrollBehaviorX === undefined) delete node.overscrollBehaviorX;
  if (overscrollBehaviorY === undefined) delete node.overscrollBehaviorY;
  if (overscrollBehavior === undefined) delete node.overscrollBehavior;

  if (rect) {
    node.getBoundingClientRect = () => ({ ...rect });
  }

  const defineOffset = (prop, initial) => {
    let value = initial;
    Object.defineProperty(node, prop, {
      enumerable: true,
      configurable: true,
      get() { return value; },
      set(next) {
        node._scrollWrites.push({ prop, value: next });
        value = next;
      },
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

function makePair({ innerOverrides = {}, outerOverrides = {}, innerModel = {}, outerModel = {} } = {}) {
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
  const outerEl = makeMockNode({
    id: 'outer-el',
    scrollHeight: 2400,
    clientHeight: 600,
    ...outerOverrides,
  });
  const innerEl = makeMockNode({
    id: 'inner-el',
    parentNode: outerEl,
    scrollHeight: 1000,
    clientHeight: 200,
    ...innerOverrides,
  });
  return { inner, outer, innerEl, outerEl };
}

test('wheel: inner consumes first, outer unchanged, event default prevented once, no double-apply', () => {
  const { inner, outer } = makePair({ innerModel: { overscrollBehaviorY: 'contain' } });
  const ev = makeWheelEvent({ deltaY: 120 });
  const res = inner.handleWheel(ev);

  assert.equal(inner.scrollTop, 120, 'inner scrollTop advances by exact delta');
  assert.equal(outer.scrollTop, 0, 'outer background page does NOT move simultaneously');
  assert.equal(res.consumed, true);
  assert.equal(res.prevented, true);
  assert.equal(res.appliedY, 120);
  assert.equal(ev.preventedCount, 1, 'preventDefault called exactly once');
  assert.equal(ev.defaultPrevented, true);
  assert.equal(ev.stoppedCount, 1, 'stopPropagation prevents an outer listener re-applying');
  assert.equal(inner.trailDeltaSum ?? res.appliedY, 120);
  assert.equal(res.trail.length, 1, 'only one scroller consumed the slice');
  assert.equal(outer.model.getIncMetrics().originTableDirty, false, 'outer model received zero writes');

  inner.flushFrame();
  assert.equal(inner.commit().originShiftApplied, true, 'model origin shift contract is driven by wheel write');
});

test('wheel: never applies full delta to both inner and outer on partial-limit slice', () => {
  const { inner, outer } = makePair({
    innerModel: { scrollTop: 540, overscrollBehaviorY: 'auto' },
  });
  // inner max = 1000 - 200 = 800, so remaining room is 260. delta 300 -> inner 260, outer 40 (chain).
  const ev = makeWheelEvent({ deltaY: 300 });
  const res = inner.handleWheel(ev);

  assert.equal(inner.scrollTop, 800, 'inner consumes up to its 260px limit');
  assert.equal(outer.scrollTop, 40, 'outer receives ONLY the 40px unconsumed remainder');
  assert.equal(res.appliedY, 300, 'total applied across chain equals the original delta (never 600)');
  assert.equal(res.remainingDeltaY, 0);
  assert.equal(ev.defaultPrevented, true);
});

test('wheel: outer unchanged at inner limit under contain/none, chains under auto/chain per CSS overscroll', () => {
  for (const mode of ['contain', 'none']) {
    const { inner, outer } = makePair({
      innerModel: { scrollTop: 800, overscrollBehaviorY: mode },
    });
    const ev = makeWheelEvent({ deltaY: 75 });
    const res = inner.handleWheel(ev);
    assert.equal(inner.scrollTop, 800);
    assert.equal(outer.scrollTop, 0, `${mode} blocks outer movement at inner boundary`);
    assert.equal(res.consumed, false);
    assert.equal(ev.defaultPrevented, true, `${mode} still contains wheel so outer page cannot scroll`);
  }

  for (const mode of ['auto', 'chain']) {
    const { inner, outer } = makePair({
      innerModel: { scrollTop: 800, overscrollBehaviorY: mode },
    });
    const ev = makeWheelEvent({ deltaY: 75 });
    const res = inner.handleWheel(ev);
    assert.equal(inner.scrollTop, 800);
    assert.equal(outer.scrollTop, 75, `${mode} chains remainder to outer when inner cannot consume`);
    assert.equal(res.appliedY, 75);
    assert.equal(ev.defaultPrevented, true);
  }
});

test('wheel: explicit single-scroller mode never chains remainder to outer', () => {
  const { inner, outer } = makePair({
    innerModel: { scrollTop: 750 },
  });
  const ev = makeWheelEvent({ deltaY: 100 });
  const res = inner.scrollByDelta(0, 100);
  assert.equal(inner.scrollTop, 800);
  assert.equal(outer.scrollTop, 0, 'scrollByDelta is local single-scroller: remainder is not re-applied to outer');
  assert.equal(res.appliedY, 50);
  assert.equal(res.remainingDeltaY, 50, 'unconsumed remainder reported honestly without chaining');

  const fresh = makePair({ innerModel: { scrollTop: 750 } });
  const res2 = fresh.inner.handleWheel(makeWheelEvent({ deltaY: 100 }), { chainRemainder: false });
  assert.equal(fresh.inner.scrollTop, 800);
  assert.equal(fresh.outer.scrollTop, 0, 'chainRemainder:false consumes with one scroller only');
  assert.equal(res2.appliedY, 50);
});

test('wheel: chooses nearest scrollable child under pointer instead of document root first', () => {
  const rootEl = makeMockNode({ id: 'doc-root', overflowY: 'scroll', scrollHeight: 5000, clientHeight: 900 });
  const outerEl = makeMockNode({ id: 'outer-el', parentNode: rootEl, scrollHeight: 2000, clientHeight: 500 });
  const innerEl = makeMockNode({ id: 'inner-el', parentNode: outerEl, scrollHeight: 900, clientHeight: 200 });
  const leafEl = makeMockNode({
    id: 'leaf-card',
    parentNode: innerEl,
    overflowY: 'visible',
    overflowX: 'visible',
    scrollHeight: 200,
    clientHeight: 200,
  });

  const innerCoord = createScrollCoordinator({
    model: undefined,
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 200, h: 900 },
  });
  // Plain DOM mock chain (no ScrollModel on nodes): pure chain dispatch from leaf target.
  const res = dispatchWheelToChain(leafEl, 0, 90, { root: rootEl });
  assert.equal(innerEl.scrollTop, 90, 'inner scrollable child consumes before outer/root');
  assert.equal(outerEl.scrollTop, 0);
  assert.equal(rootEl.scrollTop, 0);
  assert.equal(res.target, innerEl);
  innerCoord.destroy();

  // Direction-aware targeting: inner at bottom + downward delta skips inner and picks outer, not root.
  innerEl.scrollTop = 700; // max = 900 - 200 = 700
  const picked = pickScrollTarget(leafEl, 0, 50, { root: rootEl });
  assert.equal(picked, outerEl, 'inner at bottom cannot consume downward delta so outer is picked over root');

  const res2 = dispatchWheelToChain(leafEl, 0, 50, { root: rootEl });
  assert.equal(innerEl.scrollTop, 700);
  assert.equal(outerEl.scrollTop, 50);
  assert.equal(rootEl.scrollTop, 0);

  // Scrolling UP when inner has room picks inner again.
  const res3 = dispatchWheelToChain(leafEl, 0, -40, { root: rootEl });
  assert.equal(innerEl.scrollTop, 660);
  assert.equal(outerEl.scrollTop, 50, 'outer unchanged when inner can consume upward delta');
  assert.equal(rootEl.scrollTop, 0);
  assert.equal(res3.appliedY, -40);

  // overflow:visible inner never consumes and never blocks outer.
  const res4 = dispatchWheelToChain(leafEl, 0, 30, { chain: [leafEl, innerEl, outerEl, rootEl] });
  assert.equal(innerEl.scrollTop, 690, 'inner has 40px room so consumes 30');
  assert.equal(outerEl.scrollTop, 50, 'outer unchanged while inner still consumes');
  assert.equal(rootEl.scrollTop, 0);
  innerEl.overflowY = 'visible';
  const res5 = dispatchWheelToChain(leafEl, 0, 30, { chain: [leafEl, innerEl, outerEl, rootEl] });
  assert.equal(innerEl.scrollTop, 690, 'overflow:visible element never moves');
  assert.equal(outerEl.scrollTop, 80, 'overflow:visible wrapper passes delta straight to outer');
  assert.equal(res4.appliedY, 30);
  assert.equal(res5.appliedY, 30);
});

test('wheel: non-finite delta on either axis and non-number deltas are ignored without side effects', () => {
  const { inner, outer } = makePair({ innerModel: { scrollTop: 50 } });
  const badInputs = [
    { deltaX: 0, deltaY: NaN },
    { deltaX: NaN, deltaY: 50 },
    { deltaX: 0, deltaY: Infinity },
    { deltaX: -Infinity, deltaY: 40 },
    { deltaX: 30, deltaY: NaN },
    { deltaY: undefined },
    { deltaY: '120' },
    { deltaY: null },
    null,
    undefined,
  ];

  for (const input of badInputs) {
    const ev = input && typeof input === 'object' ? makeWheelEvent(input) : input;
    const beforeInner = inner.scrollTop;
    const beforeOuter = outer.scrollTop;
    let res;
    assert.doesNotThrow(() => { res = inner.handleWheel(ev); });
    assert.equal(res.consumed, false);
    assert.equal(inner.scrollTop, beforeInner, `inner unchanged for ${JSON.stringify(input)}`);
    assert.equal(outer.scrollTop, beforeOuter, `outer unchanged for ${JSON.stringify(input)}`);
    if (ev) assert.equal(ev.preventedCount, 0, 'ignored wheel does not preventDefault');

    assert.doesNotThrow(() => inner.scrollByDelta(
      input && typeof input === 'object' ? input.deltaX : NaN,
      input && typeof input === 'object' ? input.deltaY : undefined,
    ));
    assert.equal(inner.scrollTop, beforeInner);
    assert.equal(outer.scrollTop, beforeOuter);

    const dres = inner.distributeScrollDelta(
      input && typeof input === 'object' ? input.deltaX : NaN,
      input && typeof input === 'object' ? input.deltaY : undefined,
    );
    assert.equal(inner.scrollTop, beforeInner);
    assert.equal(outer.scrollTop, beforeOuter);
    assert.equal(dres.ignored ?? true, true);
  }

  inner.scrollTop = NaN;
  inner.scrollLeft = Infinity;
  assert.equal(inner.scrollTop, 50, 'direct coordinator scrollTop=NaN ignored without corrupting position');
  assert.equal(Number.isNaN(inner.scrollTop), false);
  assert.equal(inner.flushFrame(), 0, 'no phantom scroll frames scheduled by ignored deltas');
  assert.equal(inner.commit().originShiftApplied, false, 'no origin shift produced by ignored deltas');
  assert.equal(inner.originShiftCount, 0, 'originShiftCount stays zero');
  assert.equal(inner.scrollTop, 50);
});

test('wheel: zero delta (and -0) is a strict no-op without preventDefault or writes', () => {
  const { inner, outer } = makePair({ innerModel: { scrollTop: 100 } });
  const beforeWrites = inner.model.getIncMetrics();
  const ev1 = makeWheelEvent({ deltaX: 0, deltaY: 0 });
  const ev2 = makeWheelEvent({ deltaX: -0, deltaY: -0 });
  const r1 = inner.handleWheel(ev1);
  const r2 = inner.handleWheel(ev2);

  assert.equal(r1.consumed, false);
  assert.equal(r2.consumed, false);
  assert.equal(inner.scrollTop, 100);
  assert.equal(outer.scrollTop, 0);
  assert.equal(ev1.preventedCount, 0);
  assert.equal(ev2.preventedCount, 0);
  assert.equal(ev1.stoppedCount, 0);
  assert.equal(inner.flushFrame(), 0, 'zero delta schedules zero scroll events');
  assert.equal(inner.model.getIncMetrics().originTableDirty, beforeWrites.originTableDirty);

  // Zero delta on one axis still allows the non-zero axis.
  inner.handleWheel(makeWheelEvent({ deltaX: 0, deltaY: 25 }));
  assert.equal(inner.scrollTop, 125);
  assert.equal(inner.scrollLeft, 0);
});

test('wheel: pre-existing defaultPrevented event is not applied; already-handled event never double-applies', () => {
  const { inner, outer } = makePair();
  const prePrevented = makeWheelEvent({ deltaY: 80, defaultPrevented: true, preventedCount: 1 });
  const res1 = inner.handleWheel(prePrevented);
  assert.equal(res1.consumed, false);
  assert.equal(inner.scrollTop, 0, 'defaultPrevented=true wheel does not scroll');
  assert.equal(outer.scrollTop, 0);
  assert.equal(prePrevented.preventedCount, 1, 'handler did not re-prevent');

  const shared = makeWheelEvent({ deltaY: 60 });
  const first = inner.handleWheel(shared);
  assert.equal(first.consumed, true);
  assert.equal(inner.scrollTop, 60);
  const second = inner.handleWheel(shared);
  const third = outer.handleWheel(shared);
  assert.equal(second.consumed, false);
  assert.equal(third.consumed, false);
  assert.equal(inner.scrollTop, 60, 'same wheel object never applied twice to inner');
  assert.equal(outer.scrollTop, 0, 'outer listener receiving the same event does not re-apply delta');
});

test('wheel: deltaMode line (1) and page (2) normalize to CSS pixels; viewport override respected', () => {
  assert.deepEqual(normalizeWheelDelta(2, 3, 1), { dx: 32, dy: 48 });
  assert.deepEqual(normalizeWheelDelta({ deltaX: -1, deltaY: 2, deltaMode: 1 }), { dx: -16, dy: 32 });
  assert.deepEqual(normalizeWheelDelta(1, 1, 2, { w: 500, h: 400 }), { dx: 500, dy: 400 });
  assert.equal(normalizeWheelDelta(NaN, 10, 0), null);
  assert.equal(normalizeWheelDelta(10, Infinity, 0), null);

  const { inner } = makePair();
  inner.handleWheel(makeWheelEvent({ deltaY: 2, deltaMode: 1 }));
  assert.equal(inner.scrollTop, 32, 'line delta scaled by 16px');

  inner.handleWheel(makeWheelEvent({ deltaY: 1, deltaMode: 2 }));
  assert.equal(inner.scrollTop, 32 + 200, 'page delta uses scroller viewport height 200');

  inner.model.setScroll(0, 0);
  inner.handleWheel(makeWheelEvent({ deltaY: 1, deltaMode: 2 }), { viewport: { w: 800, h: 600 } });
  assert.equal(inner.scrollTop, 600, 'explicit viewport option overrides page height');
});

test('wheel: chain ordering and clamp contract with default auto overflow propagation', () => {
  const { inner, outer } = makePair({
    innerModel: { overflowX: 'visible', contentSize: { w: 900, h: 600 }, overscrollBehaviorX: 'contain', overscrollBehaviorY: 'contain' },
  });
  inner.handleWheel(makeWheelEvent({ deltaX: 200, deltaY: 10000 }));
  assert.equal(inner.scrollLeft, 0);
  assert.equal(inner.scrollTop, 400, 'inner scrollTop clamped to [0, maxScrollTop]');

  inner.setContentSize({ w: 900, h: 300 });
  assert.equal(inner.commit().originShiftApplied, true);
  assert.equal(inner.scrollTop, 100, 'commit clamps scrollTop to shrunk max = 300 - 200');
  assert.ok(inner.scrollTop >= 0 && inner.scrollTop <= inner.maxScrollTop);
  inner.handleWheel(makeWheelEvent({ deltaY: 500 }));
  assert.equal(inner.scrollTop, 100, 'further downward wheel at clamped limit stays at max');
  assert.equal(outer.scrollTop, 0, 'contain still contains remainder after shrink');
});

test('attachment: never throws on non-overflowing elements; cleans up listeners; ignores defaultPrevented', () => {
  const flatEl = makeMockNode({
    id: 'flat',
    overflowX: 'visible',
    overflowY: 'visible',
    scrollWidth: 200,
    clientWidth: 200,
    scrollHeight: 200,
    clientHeight: 200,
  });
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 200, h: 200 },
    overflowY: 'visible',
  });

  let cleanup;
  assert.doesNotThrow(() => { cleanup = coord.attach(flatEl); });
  assert.equal(typeof cleanup, 'function');
  assert.equal(flatEl.listenerCount('wheel'), 1, 'one wheel listener attached');

  const ev = makeWheelEvent({ deltaY: 100 });
  assert.doesNotThrow(() => flatEl.dispatchEvent(ev));
  assert.equal(coord.scrollTop, 0);
  assert.equal(ev.defaultPrevented, false, 'non-overflowing container cannot consume so does not preventDefault');

  // Re-attaching replaces old listeners rather than stacking duplicates.
  coord.attach(flatEl);
  assert.equal(flatEl.listenerCount('wheel'), 1, 're-attach never stacks duplicate listeners');

  coord.detach();
  assert.equal(flatEl.listenerCount('wheel'), 0, 'detach removes wheel listener');
  assert.equal(flatEl.listenerCount('pointerdown'), 0);

  assert.doesNotThrow(() => coord.attach(null));
  assert.doesNotThrow(() => coord.detach());
  assert.doesNotThrow(() => coord.destroy());
  assert.doesNotThrow(() => coord.destroy(), 'double destroy is idempotent');
  assert.doesNotThrow(() => coord.handleWheel(makeWheelEvent({ deltaY: 50 })), 'post-destroy wheel handler is safe no-op');
});

test('attachment: nested inner+outer mock elements route wheel to inner only and detach cleanly', () => {
  const { inner, outer, innerEl, outerEl } = makePair({
    innerModel: { overscrollBehaviorY: 'contain' },
  });
  inner.attach(innerEl, { drag: false });
  outer.attach(outerEl, { drag: false });

  assert.equal(innerEl.listenerCount('wheel'), 1);
  assert.equal(outerEl.listenerCount('wheel'), 1);

  const ev = makeWheelEvent({ deltaY: 70, target: innerEl });
  innerEl.dispatchEvent(ev);
  assert.equal(inner.scrollTop, 70, 'inner element listener scrolls inner model');
  assert.equal(outer.scrollTop, 0, 'outer background page stays put');

  // Simulate host also delivering the same event object to outer listener: guarded by handled marker.
  outerEl.dispatchEvent(ev);
  assert.equal(outer.scrollTop, 0, 'outer listener never double-applies the inner-consumed event');

  inner.detach();
  assert.equal(innerEl.listenerCount('wheel'), 0);
  innerEl.dispatchEvent(makeWheelEvent({ deltaY: 50 }));
  assert.equal(inner.scrollTop, 70, 'detached listener no longer scrolls');

  // Auto-attach through constructor element option.
  const auto = createScrollCoordinator({
    element: innerEl,
    viewportRect: { x: 0, y: 0, w: 250, h: 200 },
    contentSize: { w: 250, h: 1000 },
    overscrollBehaviorY: 'contain',
  });
  assert.equal(innerEl.listenerCount('wheel'), 1);
  innerEl.dispatchEvent(makeWheelEvent({ deltaY: 40 }));
  assert.equal(auto.scrollTop, 40);
  auto.destroy();
  assert.equal(innerEl.listenerCount('wheel'), 0, 'destroy detaches auto-attached listeners');
  assert.equal(outer.scrollTop, 0);
});

test('drag dispatch: drag delta consumes inner first, outer only via chain, ignores non-finite moves', () => {
  const { inner, outer } = makePair({
    innerModel: { overscrollBehaviorY: 'contain' },
  });
  inner.handleDragStart({ pointerId: 7, button: 0, clientX: 100, clientY: 300 });
  const r1 = inner.handleDragMove({ pointerId: 7, clientX: 100, clientY: 240 });
  assert.equal(r1.consumed, true);
  assert.equal(inner.scrollTop, 60, 'dragging content up by 60px increases scrollTop by 60');
  assert.equal(outer.scrollTop, 0);

  const rBad = inner.handleDragMove({ pointerId: 7, clientX: NaN, clientY: 100 });
  assert.equal(rBad.consumed, false);
  assert.equal(inner.scrollTop, 60, 'non-finite drag coordinate ignored');

  // Different pointerId cannot hijack active drag.
  inner.handleDragMove({ pointerId: 99, clientX: 100, clientY: 0 });
  assert.equal(inner.scrollTop, 60);

  // Move up past bottom: contain stops outer.
  inner.handleDragMove({ pointerId: 7, clientX: 100, clientY: -500 });
  assert.equal(inner.scrollTop, 800);
  assert.equal(outer.scrollTop, 0);

  assert.equal(inner.handleDragEnd({ pointerId: 7 }), true);
  assert.equal(inner.handleDragEnd({ pointerId: 7 }), false, 'ending inactive drag reports false');
  const afterEnd = inner.handleDragMove({ pointerId: 7, clientX: 100, clientY: -900 });
  assert.equal(afterEnd.consumed, false);
  assert.equal(inner.scrollTop, 800, 'no scroll after drag ended');

  // Attached pointer drag path on mock node.
  const { inner: inner2, outer: outer2, innerEl: innerEl2 } = makePair();
  inner2.attach(innerEl2);
  innerEl2.dispatchEvent({ type: 'pointerdown', pointerId: 3, button: 0, clientX: 10, clientY: 100, defaultPrevented: false });
  innerEl2.dispatchEvent({ type: 'pointermove', pointerId: 3, clientX: 10, clientY: 40, defaultPrevented: false });
  innerEl2.dispatchEvent({ type: 'pointerup', pointerId: 3, clientX: 10, clientY: 40 });
  assert.equal(inner2.scrollTop, 60);
  assert.equal(outer2.scrollTop, 0, 'drag never simultaneously moves background page');
  inner2.destroy();
});

test('wheel: ctrlKey pinch-zoom wheel is ignored without preventDefault unless allowCtrlWheel', () => {
  const { inner, outer } = makePair();
  const ev = makeWheelEvent({ deltaY: 120, ctrlKey: true });
  const res = inner.handleWheel(ev);
  assert.equal(res.consumed, false);
  assert.equal(inner.scrollTop, 0);
  assert.equal(outer.scrollTop, 0);
  assert.equal(ev.preventedCount, 0);
  inner.handleWheel(ev, { allowCtrlWheel: true });
  assert.equal(inner.scrollTop, 120);
});

test('exported pure targeting helpers: canConsumeScrollDelta and pickScrollTarget handle ScrollModel and mocks', () => {
  const outer = createScrollCoordinator({ viewportRect: { x: 0, y: 0, w: 100, h: 200 }, contentSize: { w: 100, h: 1000 } });
  const inner = createScrollCoordinator({ viewportRect: { x: 0, y: 0, w: 100, h: 100 }, contentSize: { w: 100, h: 500 } });
  inner.model.parentScroller = outer.model;

  assert.equal(canConsumeScrollDelta(inner.model, 0, 50), true);
  inner.model.setScroll(0, 400); // inner at bottom (max = 500 - 100)
  assert.equal(canConsumeScrollDelta(inner.model, 0, 50), false, 'inner at bottom cannot consume +50');
  assert.equal(canConsumeScrollDelta(inner.model, 0, -50), true, 'inner at bottom can still consume -50');

  assert.equal(pickScrollTarget(inner.model, 0, 50), outer.model, 'picks outer model when inner cannot consume delta');
  assert.equal(pickScrollTarget(inner.model, 0, -50), inner.model, 'picks inner model when inner can consume');
  assert.equal(pickScrollTarget(inner.model, NaN, 50), null);
  assert.equal(canConsumeScrollDelta(inner.model, NaN, 50), false);

  const r = dispatchWheelToChain(inner.model, { deltaY: 80, deltaMode: 0, preventDefault() {}, stopPropagation() {} });
  assert.equal(outer.scrollTop, 80, 'dispatchWheelToChain chains to parentScroller model');
  assert.equal(inner.model.scrollTop, 400);
  assert.equal(r.appliedY, 80);
  assert.ok(r.trail.length >= 1);
  assert.ok(ScrollCoordinator);
});
