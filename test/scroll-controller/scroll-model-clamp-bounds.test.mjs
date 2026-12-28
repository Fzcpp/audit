import test from 'node:test';
import assert from 'node:assert/strict';
import { createScrollContainer } from '../../src/scroll-controller/scroll-model.mjs';

// M1327 (wave27 tf52): clamp invariants for scroll-model.
// Contract: scrollTop/scrollLeft are always clamped to [0, max(0, scrollSize - clientSize)]
// per axis independently. Content shorter than the viewport gives maxScroll 0 and offsets 0
// (never negative, never positive overscroll). Shrinking content (2000 -> 500 with a 500px
// viewport) clamps a stale 1500 offset back to the new valid bound via clampToBounds(),
// geometry reads, and every write path. Pure Node only, no Chrome.
//
// Deferred-writeback note (established M120 contract, pinned by
// scrollmodel-clamp-bounds.test.mjs / incremental-dirty.test.mjs /
// overscroll-chain-m1065.test.mjs): setContentSize()/viewport growth do NOT eagerly rewrite
// the stored offset, so the raw getter may briefly report the stale value right after a
// shrink. Every observable surface other than that raw stored field — clampToBounds(),
// geometry reads (readChildRect, buildCullItems, hitTest, origin reads), and all write
// paths (setScroll/scrollBy/property setters, which clamp BOTH axes) — settles the offset
// inside [0, maxScroll] immediately. These tests assert the settled invariant.

function makeModel({ viewport = { x: 0, y: 0, w: 500, h: 500 }, content = { w: 2000, h: 2000 }, init = {} } = {}) {
  return createScrollContainer({
    containerId: 'm1327-clamp',
    viewportRect: viewport,
    contentSize: content,
    overflowX: 'auto',
    overflowY: 'auto',
    ...init,
  });
}

function assertInBounds(m, label) {
  const maxX = m.overflowX === 'visible' ? 0 : Math.max(0, m.contentSize.w - m.clientWidth);
  const maxY = m.overflowY === 'visible' ? 0 : Math.max(0, m.contentSize.h - m.clientHeight);
  assert.equal(m.maxScrollLeft, maxX, `${label}: maxScrollLeft = max(0, contentW - clientW)`);
  assert.equal(m.maxScrollTop, maxY, `${label}: maxScrollTop = max(0, contentH - clientH)`);
  assert.ok(m.scrollLeft >= 0 && m.scrollLeft <= maxX, `${label}: scrollLeft ${m.scrollLeft} in [0, ${maxX}]`);
  assert.ok(m.scrollTop >= 0 && m.scrollTop <= maxY, `${label}: scrollTop ${m.scrollTop} in [0, ${maxY}]`);
  assert.equal(Object.is(m.scrollLeft, -0), false, `${label}: no -0 scrollLeft`);
  assert.equal(Object.is(m.scrollTop, -0), false, `${label}: no -0 scrollTop`);
}

test('M1327 content shorter than viewport: maxScroll 0 and offsets clamp to 0 (no overscroll)', () => {
  // Both axes shorter: content 200x300 inside a 400x500 viewport.
  const m = makeModel({ viewport: { x: 0, y: 0, w: 400, h: 500 }, content: { w: 200, h: 300 } });
  assert.equal(m.maxScrollLeft, 0);
  assert.equal(m.maxScrollTop, 0);
  assert.equal(m.scrollHeight, 500, 'scrollHeight = max(clientHeight, contentH)');
  assert.equal(m.scrollWidth, 400, 'scrollWidth = max(clientWidth, contentW)');
  assertInBounds(m, 'short init');

  // Positive property writes never overscroll.
  m.scrollTop = 100;
  m.scrollLeft = 100;
  assert.equal(m.scrollTop, 0);
  assert.equal(m.scrollLeft, 0);

  // Negative writes never go below 0.
  m.scrollTop = -250;
  m.scrollLeft = -250;
  assert.equal(m.scrollTop, 0);
  assert.equal(m.scrollLeft, 0);

  // setScroll / scrollTo / scrollBy all clamp to 0 on a short axis.
  assert.deepEqual(m.setScroll(999, 999), { scrollLeft: 0, scrollTop: 0, deltaX: 0, deltaY: 0, changed: false });
  m.scrollBy(50, 50);
  m.scrollBy(-50, -50);
  m.scrollTo(123, 456);
  assert.equal(m.scrollLeft, 0);
  assert.equal(m.scrollTop, 0);
  assertInBounds(m, 'short writes');

  // Constructor initial offsets beyond a short bound clamp to 0 immediately.
  const ctor = makeModel({
    viewport: { x: 0, y: 0, w: 400, h: 400 },
    content: { w: 100, h: 100 },
    init: { scrollLeft: 500, scrollTop: 500 },
  });
  assert.equal(ctor.scrollLeft, 0);
  assert.equal(ctor.scrollTop, 0);
  assertInBounds(ctor, 'short ctor');

  // Exactly-fitting content (contentSize == clientSize) is also maxScroll 0.
  const exact = makeModel({ content: { w: 500, h: 500 } });
  assert.equal(exact.maxScrollLeft, 0);
  assert.equal(exact.maxScrollTop, 0);
  exact.setScroll(10, 10);
  assert.equal(exact.scrollLeft, 0);
  assert.equal(exact.scrollTop, 0);

  // One pixel over: maxScroll is exactly 1 and offsets clamp to it.
  const barely = makeModel({ content: { w: 501, h: 501 } });
  assert.equal(barely.maxScrollTop, 1);
  barely.scrollTop = 999;
  assert.equal(barely.scrollTop, 1);
  barely.scrollTop = -999;
  assert.equal(barely.scrollTop, 0);
});

test('M1327 content shrink 2000 -> 500 clamps stale scrollTop 1500 to the new valid bound', () => {
  const m = makeModel(); // 500x500 viewport, 2000x2000 content -> max 1500 per axis
  assert.equal(m.maxScrollTop, 1500);
  m.setScroll(1500, 1500);
  assert.equal(m.scrollTop, 1500);
  assert.equal(m.scrollLeft, 1500);

  // Shrink both axes to exactly the viewport: new max is 0.
  m.setContentSize({ w: 500, h: 500 });
  assert.equal(m.maxScrollTop, 0, 'maxScrollTop immediately reflects shrink: max(0, 500 - 500)');
  assert.equal(m.maxScrollLeft, 0);
  // Deferred writeback: the stored field still holds the stale 1500 until a clamp/write/read.
  assert.equal(m.scrollTop, 1500, 'stored field defers writeback after shrink (M120 contract)');
  const res = m.clampToBounds();
  assert.equal(res.changed, true);
  assert.equal(res.deltaY, -1500);
  assert.equal(res.deltaX, -1500);
  assert.equal(m.scrollTop, 0, 'clampToBounds clamps stale 1500 to new max 0');
  assert.equal(m.scrollLeft, 0);
  assertInBounds(m, 'shrunk to viewport');
  assert.equal(m.clampToBounds().changed, false, 'second clamp is a no-op');

  // Re-writing the old offset after the shrink still clamps to the new bound.
  m.setScroll(1500, 1500);
  assert.equal(m.scrollTop, 0);
  assert.equal(m.scrollLeft, 0);
  m.scrollTop = 1500;
  assert.equal(m.scrollTop, 0);
  m.scrollBy(0, -100);
  assert.equal(m.scrollTop, 0, 'never negative after shrink');

  // Partial shrink: 2000 -> 1200 (max 1500 -> 700) clamps stale 1500 to 700, not to 0.
  const p = makeModel();
  p.setScroll(400, 1500);
  p.setContentSize({ w: 1200, h: 1200 });
  assert.equal(p.maxScrollTop, 700);
  p.clampToBounds();
  assert.equal(p.scrollTop, 700, 'stale 1500 clamps to new max 700');
  assert.equal(p.scrollLeft, 400, 'in-bounds other-axis offset is preserved');
  assertInBounds(p, 'partial shrink');

  // Growing the viewport past the content has the same effect (maxScroll -> 0).
  const g = makeModel();
  g.setScroll(1500, 1500);
  g.setViewportRect({ w: 500, h: 2500 });
  assert.equal(g.maxScrollTop, 0);
  g.clampToBounds();
  assert.equal(g.scrollTop, 0, 'viewport grow past content clamps scrollTop to 0');
  assertInBounds(g, 'viewport grow');

  // Direct contentSize field mutation (no setContentSize call) settles on clamp too.
  const f = makeModel();
  f.scrollTop = 1500;
  f.contentSize.h = 500;
  assert.equal(f.maxScrollTop, 0);
  f.clampToBounds();
  assert.equal(f.scrollTop, 0, 'direct field shrink clamps via clampToBounds');
});

test('M1327 horizontal and vertical clamp independently', () => {
  // Shrink only width: X clamps, Y untouched.
  const m = makeModel({ viewport: { x: 0, y: 0, w: 400, h: 400 }, content: { w: 2000, h: 2000 } });
  m.setScroll(1600, 1600);
  m.setContentSize({ w: 500 }); // maxX 1600 -> 100, maxY stays 1600
  assert.equal(m.maxScrollLeft, 100);
  assert.equal(m.maxScrollTop, 1600);
  m.clampToBounds();
  assert.equal(m.scrollLeft, 100, 'X clamps to shrunk bound');
  assert.equal(m.scrollTop, 1600, 'Y unaffected by width shrink');
  assertInBounds(m, 'width-only shrink');

  // Shrink only height: Y clamps, X untouched.
  const n = makeModel({ viewport: { x: 0, y: 0, w: 400, h: 400 }, content: { w: 2000, h: 2000 } });
  n.setScroll(1600, 1600);
  n.setContentSize({ h: 500 }); // maxY 1600 -> 100
  n.clampToBounds();
  assert.equal(n.scrollTop, 100);
  assert.equal(n.scrollLeft, 1600, 'X unaffected by height shrink');

  // Short on one axis only: that axis pins to 0, the other scrolls freely within its bound.
  const mixed = makeModel({ viewport: { x: 0, y: 0, w: 400, h: 500 }, content: { w: 200, h: 2000 } });
  assert.equal(mixed.maxScrollLeft, 0);
  assert.equal(mixed.maxScrollTop, 1500);
  mixed.setScroll(300, 1400);
  assert.equal(mixed.scrollLeft, 0, 'short X axis pins to 0');
  assert.equal(mixed.scrollTop, 1400, 'tall Y axis scrolls');
  mixed.scrollBy(100, 200);
  assert.equal(mixed.scrollLeft, 0);
  assert.equal(mixed.scrollTop, 1500, 'Y clamps at its own max');
  assertInBounds(mixed, 'short X only');

  const mixedY = makeModel({ viewport: { x: 0, y: 0, w: 500, h: 400 }, content: { w: 2000, h: 200 } });
  mixedY.setScroll(1400, 300);
  assert.equal(mixedY.scrollTop, 0, 'short Y axis pins to 0');
  assert.equal(mixedY.scrollLeft, 1400, 'wide X axis scrolls');

  // Any write path repairs a stale other axis (writes clamp BOTH axes through _clampPair):
  // stale Y (1500 > new max 700) with an X-only scrollBy lands Y at 700, X shifted by delta.
  const stale = makeModel();
  stale.setScroll(400, 1500);
  stale.setContentSize({ w: 1200, h: 1200 }); // max 700/700
  stale.scrollBy(-100, 0);
  assert.equal(stale.scrollLeft, 300);
  assert.equal(stale.scrollTop, 700, 'X-only scrollBy still repairs stale Y to 700');
  assertInBounds(stale, 'cross-axis repair via scrollBy');

  // Property setter on one axis likewise repairs the stale other axis.
  const staleProp = makeModel();
  staleProp.setScroll(100, 1500);
  staleProp.setContentSize({ h: 500 }); // maxY -> 0, maxX stays 1500
  staleProp.scrollLeft = 50;
  assert.equal(staleProp.scrollLeft, 50);
  assert.equal(staleProp.scrollTop, 0, 'scrollLeft write repairs stale scrollTop to 0');
  assertInBounds(staleProp, 'cross-axis repair via setter');
});

test('M1327 clamp probes are pure while clamp/geometry/write paths settle stale offsets', () => {
  const m = makeModel();
  m.setScroll(1500, 1500);
  m.setContentSize({ w: 500, h: 500 }); // stored offsets now stale (1500 > max 0)

  // Pure probes report the bound and never mutate offsets or notify.
  assert.equal(m.maxScrollTop, 0);
  assert.equal(m.maxScrollLeft, 0);
  assert.deepEqual(m.clampOffset(-10, 1500), { scrollLeft: 0, scrollTop: 0 });
  assert.deepEqual(m.clampOffset(1500, 1500), { scrollLeft: 0, scrollTop: 0 });
  assert.equal(m.scrollTop, 1500, 'pure probes leave the stored (deferred) field untouched');

  // Geometry reads settle the offset before computing positions.
  const g = makeModel({ viewport: { x: 0, y: 0, w: 200, h: 200 }, content: { w: 200, h: 2000 } });
  g.registerChild('k', { localX: 0, localY: 900, width: 100, height: 40 });
  g.scrollTop = 1500; // max 1800
  g.setContentSize({ h: 500 }); // max -> 300
  const rect = g.readChildRect('k');
  assert.equal(g.scrollTop, 300, 'geometry read repairs stale offset');
  assert.equal(rect.y, 900 - 300);
  assertInBounds(g, 'geometry read');

  // Shrink below the viewport via geometry read pins to exactly 0 (never negative).
  const short = makeModel({ viewport: { x: 0, y: 0, w: 400, h: 500 }, content: { w: 400, h: 2000 } });
  short.registerChild('k', { localX: 0, localY: 900, width: 100, height: 40 });
  short.scrollTop = 1400;
  short.setContentSize({ h: 300 }); // content now shorter than viewport -> max 0
  assert.equal(short.readChildRect('k').y, 900, 'short-content geometry read uses scrollTop 0');
  assert.equal(short.scrollTop, 0);
  assertInBounds(short, 'short geometry read');
});
