import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ScrollModel,
  createScrollContainer,
  OVERFLOW_MODES,
  SCROLL_BEHAVIORS,
} from '../../src/scroll-controller/scroll-model.mjs';
import { createScrollContainer as reExportedCreate } from '../../src/scroll-controller/controller.mjs';

function makeModel(overrides = {}) {
  return createScrollContainer({
    containerId: 'deck-scroll',
    viewportRect: { x: 0, y: 0, w: 100, h: 200 },
    contentSize: { w: 300, h: 1000 },
    overflowX: 'auto',
    overflowY: 'auto',
    ...overrides,
  });
}

test('createScrollContainer exposes container state and validates overflow/scrollBehavior enums', () => {
  const m = makeModel({ scrollBehavior: 'smooth' });
  assert.ok(m instanceof ScrollModel);
  assert.equal(reExportedCreate, createScrollContainer);
  assert.equal(m.containerId, 'deck-scroll');
  assert.deepEqual(m.viewportRect, { x: 0, y: 0, w: 100, h: 200 });
  assert.deepEqual(m.contentSize, { w: 300, h: 1000 });
  assert.equal(m.scrollTop, 0);
  assert.equal(m.scrollLeft, 0);
  assert.equal(m.overflowX, 'auto');
  assert.equal(m.overflowY, 'auto');
  assert.equal(m.scrollBehavior, 'smooth');
  assert.deepEqual(OVERFLOW_MODES, ['auto', 'scroll', 'visible', 'hidden']);
  assert.deepEqual(SCROLL_BEHAVIORS, ['auto', 'smooth']);

  m.scrollBehavior = 'auto';
  assert.equal(m.scrollBehavior, 'auto');
  assert.throws(() => { m.scrollBehavior = 'inertia'; }, RangeError);
  assert.throws(() => makeModel({ overflowX: 'bogus' }), RangeError);
  assert.throws(() => makeModel({ scrollBehavior: 'fast' }), RangeError);
});

test('clamp boundaries: negatives clamp to 0, above max clamps to maxScroll, content smaller than viewport gives maxScroll 0', () => {
  const m = makeModel(); // maxScrollLeft = 200, maxScrollTop = 800
  assert.equal(m.maxScrollLeft, 200);
  assert.equal(m.maxScrollTop, 800);

  assert.deepEqual(m.setScroll(-50, -20), {
    scrollLeft: 0,
    scrollTop: 0,
    deltaX: 0,
    deltaY: 0,
    changed: false,
  });

  const toEnd = m.setScroll(999, 5000);
  assert.deepEqual(toEnd, {
    scrollLeft: 200,
    scrollTop: 800,
    deltaX: 200,
    deltaY: 800,
    changed: true,
  });
  assert.equal(toEnd.originDeltaX, -200);
  assert.equal(toEnd.originDeltaY, -800);
  assert.equal(toEnd.kernelSteps, 0);
  assert.equal(toEnd.kernelDeltaCalls, 0);

  const same = m.setScroll(200, 800);
  assert.deepEqual(same, {
    scrollLeft: 200,
    scrollTop: 800,
    deltaX: 0,
    deltaY: 0,
    changed: false,
  });

  assert.throws(() => m.setScroll(Number.NaN, 0), TypeError);
  assert.throws(() => m.setScroll(0, Infinity), TypeError);

  const small = makeModel({
    viewportRect: { x: 0, y: 0, w: 300, h: 400 },
    contentSize: { w: 120, h: 50 },
  });
  assert.equal(small.maxScrollLeft, 0);
  assert.equal(small.maxScrollTop, 0);
  assert.deepEqual(small.setScroll(80, 300), {
    scrollLeft: 0,
    scrollTop: 0,
    deltaX: 0,
    deltaY: 0,
    changed: false,
  });
});

test('CSSOM overflow rules: visible clamps axis to 0, hidden allows programmatic scroll clamped to [0, maxScroll]', () => {
  const m = makeModel({ overflowX: 'visible', overflowY: 'hidden' });
  const r1 = m.setScroll(120, 250);
  assert.equal(r1.scrollLeft, 0, 'overflowX visible cannot scroll');
  assert.equal(r1.scrollTop, 250, 'overflowY hidden scrolls programmatically');
  assert.equal(r1.changed, true);

  const r2 = m.scrollBy(50, 100);
  assert.equal(r2.scrollLeft, 0);
  assert.equal(r2.scrollTop, 350);
  assert.equal(r2.deltaX, 0);
  assert.equal(r2.deltaY, 100);

  m.scrollLeft = 80;
  assert.equal(m.scrollLeft, 0);
  m.overflowX = 'scroll';
  m.scrollLeft = 80;
  assert.equal(m.scrollLeft, 80, 'changing overflow back to scroll makes axis scrollable');
  m.overflowY = 'visible';
  assert.equal(m.scrollTop, 0, 'switching axis to visible resets its scroll offset to 0');

  for (const mode of ['auto', 'scroll', 'hidden']) {
    const one = makeModel({ overflowY: mode });
    assert.equal(one.setScroll(0, -10).scrollTop, 0, `${mode} negative -> 0`);
    assert.equal(one.setScroll(0, 10000).scrollTop, 800, `${mode} above max -> maxScroll`);
  }

  m.overflowY = 'auto';
  m.scrollBehavior = 'smooth';
  const smoothRes = m.scrollTo({ left: 40, top: 100 });
  assert.equal(m.scrollBehavior, 'smooth');
  assert.equal(smoothRes.scrollLeft, 40);
  assert.equal(smoothRes.scrollTop, 100, 'smooth is recorded and applied synchronously without fake physics');
});

test('scrollBy/scrollTo delegate to setScroll with clamping and exact scroll deltas', () => {
  const m = makeModel();
  assert.deepEqual(m.scrollBy(30, 100), {
    scrollLeft: 30, scrollTop: 100, deltaX: 30, deltaY: 100, changed: true,
  });
  assert.deepEqual(m.scrollBy(500, -50), {
    scrollLeft: 200, scrollTop: 50, deltaX: 170, deltaY: -50, changed: true,
  });
  assert.deepEqual(m.scrollBy(10, -10), {
    scrollLeft: 200, scrollTop: 40, deltaX: 0, deltaY: -10, changed: true,
  });
  assert.deepEqual(m.scrollTo(10, 20), {
    scrollLeft: 10, scrollTop: 20, deltaX: -190, deltaY: -20, changed: true,
  });
  assert.deepEqual(m.scrollTo({ left: 15, top: 25 }), {
    scrollLeft: 15, scrollTop: 25, deltaX: 5, deltaY: 5, changed: true,
  });
});

test('clientWidth/clientHeight and scrollWidth/scrollHeight track content and viewport sizes with >= invariant', () => {
  const m = makeModel();
  assert.equal(m.clientWidth, 100);
  assert.equal(m.clientHeight, 200);
  assert.equal(m.scrollWidth, 300);
  assert.equal(m.scrollHeight, 1000);

  m.contentSize = { w: 40, h: 120 };
  assert.equal(m.scrollWidth, m.clientWidth, 'scrollWidth never smaller than clientWidth');
  assert.equal(m.scrollHeight, m.clientHeight, 'scrollHeight never smaller than clientHeight');
  assert.equal(m.scrollHeight >= m.clientHeight, true);

  m.contentSize.h = 2000;
  assert.equal(m.scrollHeight, 2000, 'mutating contentSize.h updates scrollHeight immediately');
  m.contentSize = { w: 150, h: 2500 };
  assert.equal(m.scrollHeight, 2500);
  assert.equal(m.scrollWidth, 150);

  m.setViewportRect({ x: 10, y: 20, w: 120, h: 260 });
  assert.equal(m.clientWidth, 120);
  assert.equal(m.clientHeight, 260);
  assert.equal(m.scrollWidth, 150);
});

test('model maintains internal origin offset table and per-child view/screen positions', () => {
  const m = makeModel({ viewportRect: { x: 10, y: 50, w: 200, h: 300 }, contentSize: { w: 200, h: 2000 } });
  m.registerChild('a', { localX: 5, localY: 80, width: 50, height: 30, depth: 1 });
  m.registerChild('fixed', { localX: 5, localY: 10, width: 40, height: 20, fixedInScroll: true });
  m.registerChild('nofollow', { localX: 7, localY: 12, width: 40, height: 20, followsScroll: false });

  const r0 = m.setScroll(0, 100);
  assert.equal(r0.deltaY, 100);
  assert.equal(r0.originDeltaY, -100);
  assert.equal(m.getChildOrigin('a').y, -100);
  assert.equal(m.getChildOrigin('fixed').y, 0);
  assert.deepEqual(m.readChildRect('a'), {
    x: 15, y: 30, width: 50, height: 30,
  });
  assert.equal(m.readChildRect('a').screenY, 30);
  assert.equal(m.readChildRect('a').viewY, -20);
  assert.deepEqual(m.readChildRect('fixed'), { x: 15, y: 60, width: 40, height: 20 });
  assert.deepEqual(m.readChildRect('nofollow'), { x: 17, y: 62, width: 40, height: 20 });

  const shiftedKeys = r0.items.map((it) => it.key);
  assert.ok(shiftedKeys.includes('a'));
  assert.equal(shiftedKeys.includes('fixed'), false, 'fixed item does not need origin shift');
  assert.equal(m.hitTest(20, 55), 'a', 'point inside both viewport clip and child a hits a');
  assert.equal(m.hitTest(20, 40), null, 'point above viewport top y=50 is clipped out');
  assert.equal(m.hitTest(20, 40, { clipToViewport: false }), 'a', 'disabling clip sees straddling child');
  assert.throws(() => m.readChildRect('missing'), /unknown childKey/);
});
