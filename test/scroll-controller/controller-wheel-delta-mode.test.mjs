import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createScrollCoordinator,
  normalizeWheelDelta,
  dispatchWheelToChain,
  pickScrollTarget,
} from '../../src/scroll-controller/controller.mjs';

// Self-contained helpers (no Chrome, pure Node).
function makeWheelEvent(overrides = {}) {
  return {
    type: 'wheel',
    deltaX: 0,
    deltaY: 0,
    deltaMode: 0,
    cancelable: true,
    defaultPrevented: false,
    preventedCount: 0,
    stoppedCount: 0,
    preventDefault() { this.preventedCount += 1; this.defaultPrevented = true; },
    stopPropagation() { this.stoppedCount += 1; },
    ...overrides,
  };
}

function makeCoord(overrides = {}) {
  return createScrollCoordinator({
    containerId: 'c',
    viewportRect: { x: 0, y: 0, w: 250, h: 200 },
    contentSize: { w: 1250, h: 2000 },
    ...overrides,
  });
}

function makeNode({
  id = 'n', parentNode = null, clientWidth = 250, clientHeight = 200,
  scrollWidth = 1250, scrollHeight = 2000, scrollLeft = 0, scrollTop = 0,
} = {}) {
  const node = { nodeType: 1, tagName: 'DIV', id, parentNode, parentElement: parentNode, overflowX: 'auto', overflowY: 'auto', clientWidth, clientHeight, scrollWidth, scrollHeight };
  let left = scrollLeft; let top = scrollTop;
  Object.defineProperty(node, 'scrollLeft', { enumerable: true, configurable: true, get() { return left; }, set(v) { left = v; } });
  Object.defineProperty(node, 'scrollTop', { enumerable: true, configurable: true, get() { return top; }, set(v) { top = v; } });
  return node;
}

test('deltaMode 0 (pixel) baseline: values pass through unchanged on both axes', () => {
  assert.deepEqual(normalizeWheelDelta(120, -40, 0), { dx: 120, dy: -40 });
  assert.deepEqual(normalizeWheelDelta({ deltaX: 37, deltaY: 53, deltaMode: 0 }), { dx: 37, dy: 53 });
  assert.deepEqual(normalizeWheelDelta(0, 0, 0), { dx: 0, dy: 0 });
  // Omitted deltaMode defaults to pixel.
  assert.deepEqual(normalizeWheelDelta(10, 20), { dx: 10, dy: 20 });
  assert.deepEqual(normalizeWheelDelta({ deltaX: 5, deltaY: 6 }), { dx: 5, dy: 6 });

  const c = makeCoord();
  c.handleWheel(makeWheelEvent({ deltaX: 30, deltaY: 45, deltaMode: 0 }));
  assert.equal(c.scrollLeft, 30);
  assert.equal(c.scrollTop, 45);
});

test('deltaMode 1 (line): converts lines at 16px/line by default, never raw line counts', () => {
  assert.deepEqual(normalizeWheelDelta(0, 3, 1), { dx: 0, dy: 48 });
  assert.deepEqual(normalizeWheelDelta(2, 3, 1), { dx: 32, dy: 48 });
  assert.deepEqual(normalizeWheelDelta(0, 1, 1), { dx: 0, dy: 16 });
  assert.deepEqual(normalizeWheelDelta(0, -2, 1), { dx: 0, dy: -32 });
  // Fractional lines (trackpad) scale linearly.
  assert.deepEqual(normalizeWheelDelta(0, 2.5, 1), { dx: 0, dy: 40 });
  // Guard the mission invariant explicitly: 3 lines is 48px, never 3px.
  assert.equal(normalizeWheelDelta(0, 3, 1).dy, 48);
  assert.notEqual(normalizeWheelDelta(0, 3, 1).dy, 3);

  const c = makeCoord();
  c.handleWheel(makeWheelEvent({ deltaX: 2, deltaY: 3, deltaMode: 1 }));
  assert.equal(c.scrollLeft, 32);
  assert.equal(c.scrollTop, 48);
});

test('deltaMode 1 (line): explicit lineHeight viewport overrides the 16px default', () => {
  assert.deepEqual(normalizeWheelDelta(1, 2, 1, { lineHeight: 24 }), { dx: 24, dy: 48 });
  assert.deepEqual(normalizeWheelDelta({ deltaX: 1, deltaY: 1, deltaMode: 1 }, { lineHeight: 20 }), { dx: 20, dy: 20 });
  // Invalid lineHeight falls back to 16.
  assert.deepEqual(normalizeWheelDelta(0, 2, 1, { lineHeight: 0 }), { dx: 0, dy: 32 });
  // Coordinator-level viewport option carries lineHeight through handleWheel.
  const c = makeCoord();
  c.handleWheel(makeWheelEvent({ deltaY: 2, deltaMode: 1 }), { viewport: { w: 250, h: 200, lineHeight: 24 } });
  assert.equal(c.scrollTop, 48);
});

test('deltaMode 2 (page): converts via viewport/client size multiples, incl. fallbacks', () => {
  assert.deepEqual(normalizeWheelDelta(1, 1, 2, { w: 500, h: 400 }), { dx: 500, dy: 400 });
  assert.deepEqual(normalizeWheelDelta(0, 2, 2, { width: 500, height: 300 }), { dx: 0, dy: 600 });
  assert.deepEqual(normalizeWheelDelta(1, 1, 2, { clientWidth: 320, clientHeight: 180 }), { dx: 320, dy: 180 });
  assert.deepEqual(normalizeWheelDelta(0, -1, 2, { w: 100, h: 250 }), { dx: 0, dy: -250 });
  // Nested viewportRect (ScrollModel shape) is honored.
  assert.deepEqual(normalizeWheelDelta(1, 1, 2, { viewportRect: { w: 640, h: 480 } }), { dx: 640, dy: 480 });
  // No viewport: falls back to 400px page.
  assert.deepEqual(normalizeWheelDelta(1, 1, 2), { dx: 400, dy: 400 });
  assert.deepEqual(normalizeWheelDelta(1, 1, 2, { w: 0, h: -10 }), { dx: 400, dy: 400 });

  const c = makeCoord();
  c.handleWheel(makeWheelEvent({ deltaY: 1, deltaMode: 2 }));
  assert.equal(c.scrollTop, 200, 'page uses coordinator viewport height 200');
  const c2 = makeCoord();
  c2.handleWheel(makeWheelEvent({ deltaY: 1, deltaMode: 2 }), { viewport: { w: 800, h: 600 } });
  assert.equal(c2.scrollTop, 600, 'explicit viewport overrides page height');

  // dispatchWheelToChain with a bare DOM-like node pages by its clientHeight.
  const node = makeNode({ clientWidth: 300, clientHeight: 150 });
  const res = dispatchWheelToChain(node, makeWheelEvent({ deltaY: 2, deltaMode: 2, deltaX: 1 }));
  assert.equal(node.scrollTop, 300);
  assert.equal(node.scrollLeft, 300);
  assert.equal(res.appliedY, 300);
  assert.equal(res.appliedX, 300);
});

test('deltaX scrolls the horizontal axis (pixel, line, and page modes)', () => {
  const c = makeCoord();
  c.handleWheel(makeWheelEvent({ deltaX: 120, deltaY: 0, deltaMode: 0 }));
  assert.equal(c.scrollLeft, 120);
  assert.equal(c.scrollTop, 0, 'deltaX-only wheel never moves the vertical axis');

  c.handleWheel(makeWheelEvent({ deltaX: 3, deltaY: 0, deltaMode: 1 }));
  assert.equal(c.scrollLeft, 120 + 48, '3 horizontal lines = 48px');
  assert.equal(c.scrollTop, 0);

  c.handleWheel(makeWheelEvent({ deltaX: 1, deltaY: 0, deltaMode: 2 }));
  assert.equal(c.scrollLeft, 120 + 48 + 250, '1 horizontal page = viewport width 250');
  assert.equal(c.scrollTop, 0);

  // Negative deltaX scrolls back toward the origin on the same axis.
  c.handleWheel(makeWheelEvent({ deltaX: -1, deltaY: 0, deltaMode: 1 }));
  assert.equal(c.scrollLeft, 120 + 48 + 250 - 16);

  // pickScrollTarget with a converted delta respects axis room: a node at
  // horizontal max cannot consume +deltaX but can consume -deltaX.
  const node = makeNode({ clientWidth: 250, scrollWidth: 1250, scrollLeft: 1000 });
  assert.notEqual(pickScrollTarget(node, 50, 0), node);
  assert.equal(pickScrollTarget(node, -50, 0), node);
});

test('deltaMode edge cases: non-finite, string mode, unknown mode, zero lines/pages', () => {
  assert.equal(normalizeWheelDelta(NaN, 10, 1), null);
  assert.equal(normalizeWheelDelta(10, Infinity, 2), null);
  assert.equal(normalizeWheelDelta({ deltaX: 1, deltaY: NaN, deltaMode: 1 }), null);
  // Unknown / non-numeric deltaMode falls back to pixel scale.
  assert.deepEqual(normalizeWheelDelta(10, 20, 99), { dx: 10, dy: 20 });
  assert.deepEqual(normalizeWheelDelta(10, 20, '1'), { dx: 10, dy: 20 });
  // Zero lines/pages stay zero (strict no-op downstream).
  assert.deepEqual(normalizeWheelDelta(0, 0, 1), { dx: 0, dy: 0 });
  assert.deepEqual(normalizeWheelDelta(0, 0, 2, { w: 500, h: 400 }), { dx: 0, dy: 0 });

  const c = makeCoord();
  const ev = makeWheelEvent({ deltaY: NaN, deltaMode: 1 });
  assert.equal(c.handleWheel(ev).consumed, false);
  assert.equal(c.scrollTop, 0);
  assert.equal(ev.preventedCount, 0);
});
