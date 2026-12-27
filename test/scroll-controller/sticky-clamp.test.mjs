import test from 'node:test';
import assert from 'node:assert/strict';
import { createScrollCoordinator } from '../../src/scroll-controller/controller.mjs';
import { createScrollContainer } from '../../src/scroll-controller/scroll-model.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { getOffset, setOffset, absoluteRect } from '../../src/runtime/geometry.mjs';

function makeModel(contentH = 2000) {
  return createScrollContainer({
    containerId: 'sticky-b',
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 2000, h: contentH },
  });
}

test('M846 T1: stickyTop without CB bounds is back-compat one-sided max (no stickyBottom/Right leakage)', () => {
  const m = makeModel();
  m.registerChild('s', { localX: 0, localY: 100, width: 200, height: 30, stickyTop: 10 });
  const rec = m.getChild('s');
  assert.equal(rec.stickyTop, 10);
  assert.equal(rec.stickyBottom, undefined);
  assert.equal(rec.stickyRight, undefined);
  assert.equal(rec.stickyCbTop, undefined);
  assert.equal(rec.stickyCbBottom, undefined);
  assert.equal(rec.stickyCbLeft, undefined);
  assert.equal(rec.stickyCbRight, undefined);

  // localY=100, stickyTop=10 -> threshold scrollTop = 90 (mirrors incremental-dirty).
  for (const [scroll, expected] of [[0, 100], [50, 50], [89, 11], [90, 10], [91, 10], [200, 10], [1800, 10]]) {
    m.setScroll(0, scroll);
    assert.equal(m.readChildRect('s').viewY, expected, `T1 scroll=${scroll}`);
    assert.equal(m.readChildRect('s').originY, expected - 100, `T1 originY scroll=${scroll}`);
  }
});

test('M846 T2: stickyTop pinned, then released by CB bottom clamp (parent content [200..500])', () => {
  const m = makeModel();
  m.registerChild('s', {
    localX: 0, localY: 200, width: 200, height: 30, stickyTop: 0,
    stickyCbTop: 200, stickyCbBottom: 500,
  });
  // flow=200-scroll; stick=max(flow,0); clamp top=200-scroll, bottom=500-scroll-30.
  const cases = [
    [0, 200],    // flow at CB top
    [100, 100],  // flow still below threshold line 0
    [200, 0],    // threshold
    [250, 0],    // pinned
    [469, 0],    // box bottom 30 == CB bottom - scroll (500-469=31)
    [470, 0],    // bottom edge exactly at CB bottom
    [471, -1],   // released: viewY = 500-scroll-30 = -1 == flow
    [600, -130], // follows flow out of the CB
    [470, 0],    // scroll back up re-pins
    [0, 200],
  ];
  for (const [scroll, expected] of cases) {
    m.setScroll(0, scroll);
    assert.equal(m.readChildRect('s').viewY, expected, `T2 scroll=${scroll}`);
  }
});

test('M846 T3: stickyBottom mirror — pinned to bottom line before threshold, static after, CB top clamp releases late', () => {
  const m = makeModel();
  // clientH=200, stickyBottom=10, h=30 -> pinned viewY = 200-10-30 = 160.
  // CB content [800..1000]; box static near CB bottom (localY=970): flow=970-scroll.
  // Bottom stick pulls the box UP to the bottom line (160), but the CB top clamp
  // (viewY >= 800-scroll) forbids rising above the CB top edge, so at small scrolls the
  // box sits at its flow position (inside the CB) — sticking UP requires the flow position
  // to be within the CB while the bottom line is above the CB top edge in view coords,
  // i.e. scroll > 640. Thereafter the box rides the CB top edge until the bottom line
  // passes it (scroll>810), then follows flow.
  m.registerChild('s', {
    localX: 0, localY: 970, width: 200, height: 30, stickyBottom: 10,
    stickyCbTop: 800, stickyCbBottom: 1000,
  });
  // view = clamp(min(flow, 160), [800-scroll, 1000-scroll-30]):
  const cases = [
    [0, 800],    // pulled up toward 160 but CB top edge (800) is the highest allowed
    [640, 160],  // CB top edge (160) reaches the bottom line; box rides it
    [700, 160],  // pinned at bottom line inside CB
    [800, 160],
    [810, 160],  // flow reaches the bottom line
    [811, 159],  // static after threshold: follows flow
    [900, 70],
    [1000, -30],
  ];
  for (const [scroll, expected] of cases) {
    m.setScroll(0, scroll);
    assert.equal(m.readChildRect('s').viewY, expected, `T3 scroll=${scroll}`);
  }

  // Without CB bounds the bottom pin is unbounded: viewY = min(flow, 160).
  const open = makeModel();
  open.registerChild('s', { localX: 0, localY: 970, width: 200, height: 30, stickyBottom: 10 });
  for (const [scroll, expected] of [[0, 160], [800, 160], [810, 160], [811, 159], [970, 0], [1200, -230]]) {
    open.setScroll(0, scroll);
    assert.equal(open.readChildRect('s').viewY, expected, `T3 open scroll=${scroll}`);
  }
});

test('M846 T4: top+bottom both definite with band narrower than box — top wins, bottom dropped', () => {
  const m = makeModel(); // clientH = 200
  // Band between stickyTop=10 and bottom line (200-10-30=160) is wide; use h=170 so bottom
  // line = 200-10-170 = 20 < stickyTop=10? No: 20 > 10 still valid. Use stickyBottom=100:
  // bottom line = 200-100-170 = -70 < stickyTop=10 -> bottom dropped entirely.
  m.registerChild('s', {
    localX: 0, localY: 100, width: 200, height: 170, stickyTop: 10, stickyBottom: 100,
  });
  for (const [scroll, expected] of [[0, 100], [50, 50], [90, 10], [200, 10], [800, 10]]) {
    m.setScroll(0, scroll);
    assert.equal(m.readChildRect('s').viewY, expected, `T4 scroll=${scroll} (top wins)`);
  }

  // Horizontal mirror: stickyLeft wins over stickyRight when band < box width.
  m.registerChild('sx', {
    localX: 100, localY: 0, width: 170, height: 30, stickyLeft: 10, stickyRight: 100,
  });
  // clientW=200; right line = 200-100-170 = -70 < stickyLeft=10 -> right dropped.
  for (const [scroll, expected] of [[0, 100], [90, 10], [500, 10]]) {
    m.setScroll(scroll, 0);
    assert.equal(m.readChildRect('sx').viewX, expected, `T4 x scrollLeft=${scroll} (left wins)`);
  }

  // Both defined but band >= box: both constraints apply (top stick, then bottom stick).
  const both = createScrollContainer({
    viewportRect: { x: 0, y: 0, w: 200, h: 300 }, contentSize: { w: 200, h: 2000 },
  });
  // clientH=300, h=30, stickyTop=10, stickyBottom=10 -> bottom line = 260.
  both.registerChild('b', {
    localX: 0, localY: 100, width: 200, height: 30, stickyTop: 10, stickyBottom: 10,
  });
  for (const [scroll, expected] of [[0, 100], [90, 10], [200, 10]]) {
    both.setScroll(0, scroll);
    assert.equal(both.readChildRect('b').viewY, expected, `T4 both-fit scroll=${scroll}`);
  }
});

test('M846 T5: box taller than CB never sticks (empty clamp range falls back to flow)', () => {
  const m = makeModel();
  m.registerChild('s', {
    localX: 0, localY: 200, width: 200, height: 400, stickyTop: 0,
    stickyCbTop: 200, stickyCbBottom: 500, // CB height 300 < box 400
  });
  for (const scroll of [0, 100, 250, 470, 800]) {
    m.setScroll(0, scroll);
    assert.equal(m.readChildRect('s').viewY, 200 - scroll, `T5 scroll=${scroll} follows flow`);
    assert.equal(m.readChildRect('s').originY, scroll === 0 ? 0 : -scroll, `T5 originY scroll=${scroll} (flow origin, no stick offset)`);
  }

  // Horizontal mirror.
  m.registerChild('sx', {
    localX: 200, localY: 0, width: 400, height: 30, stickyLeft: 0,
    stickyCbLeft: 200, stickyCbRight: 500,
  });
  for (const scroll of [0, 100, 300, 800]) {
    m.setScroll(scroll, 0);
    assert.equal(m.readChildRect('sx').viewX, 200 - scroll, `T5 x scrollLeft=${scroll}`);
  }
});

test('M846 T6: horizontal mirror of T2 (stickyLeft pin + CB right clamp; stickyRight mirror pin)', () => {
  const m = makeModel();
  m.registerChild('s', {
    localX: 200, localY: 0, width: 30, height: 200, stickyLeft: 0,
    stickyCbLeft: 200, stickyCbRight: 500,
  });
  const cases = [
    [0, 200],
    [100, 100],
    [200, 0],
    [250, 0],
    [469, 0],
    [470, 0],
    [471, -1],
    [600, -130],
    [0, 200],
  ];
  for (const [scroll, expected] of cases) {
    m.setScroll(scroll, 0);
    assert.equal(m.readChildRect('s').viewX, expected, `T6 scrollLeft=${scroll}`);
  }

  // stickyRight mirror: clientW=200, stickyRight=10, w=30 -> pinned viewX = 200-10-30 = 160.
  const open = makeModel();
  open.registerChild('r', { localX: 970, localY: 0, width: 30, height: 200, stickyRight: 10 });
  for (const [scroll, expected] of [[0, 160], [810, 160], [811, 159], [970, 0]]) {
    open.setScroll(scroll, 0);
    assert.equal(open.readChildRect('r').viewX, expected, `T6 right scrollLeft=${scroll}`);
  }
});

test('M846 T7: nonzero viewportRect offset — view pinned at inset, screen adds viewport origin (two-sided + CB)', () => {
  const coord = createScrollCoordinator({
    viewportRect: { x: 40, y: 50, w: 200, h: 200 },
    contentSize: { w: 2000, h: 2000 },
  });
  coord.registerChild('top', {
    localX: 0, localY: 200, width: 200, height: 30, stickyTop: 0,
    stickyCbTop: 200, stickyCbBottom: 500,
  });
  coord.registerChild('bot', {
    localX: 0, localY: 970, width: 200, height: 30, stickyBottom: 10,
  });
  coord.setScroll(0, 300);
  coord.commit();
  const rTop = coord.readChildRect('top');
  assert.equal(rTop.viewY, 0, 'top pinned at stickyTop in view coords');
  assert.equal(rTop.y, 50, 'screen y = viewportRect.y + viewY');
  assert.equal(rTop.screenY, 50);

  coord.setScroll(0, 0);
  coord.commit();
  const rBot = coord.readChildRect('bot');
  assert.equal(rBot.viewY, 160, 'bottom pinned at clientH - stickyBottom - h');
  assert.equal(rBot.y, 210, 'screen y = 50 + 160');
});

test('M846 T8: nested coordinators — CB clamp releases in inner scroller only, outer scroll rigid', () => {
  const outer = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 300 },
    contentSize: { w: 200, h: 2000 },
  });
  outer.registerChild('outer-sticky', {
    localX: 0, localY: 200, width: 200, height: 30, stickyTop: 5,
    stickyCbTop: 200, stickyCbBottom: 500,
  });

  const inner = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 180, h: 200 },
    contentSize: { w: 180, h: 1000 },
  });
  inner.registerChild('inner-sticky', {
    localX: 0, localY: 100, width: 180, height: 20, stickyTop: 0,
    stickyCbTop: 100, stickyCbBottom: 300,
  });

  inner.setScroll(0, 250);
  inner.commit();
  // Inner: stick at 0, CB bottom clamp = 300-250-20 = 30 > 0, so still pinned at 0.
  assert.equal(inner.readChildRect('inner-sticky').viewY, 0, 'inner pinned at 0');
  inner.setScroll(0, 290);
  inner.commit();
  // CB bottom clamp = 300-290-20 = -10 -> released, rides CB bottom edge.
  assert.equal(inner.readChildRect('inner-sticky').viewY, -10, 'inner released past CB bottom');
  assert.equal(outer.readChildRect('outer-sticky').viewY, 200, 'outer untouched by inner scroll');

  outer.setScroll(0, 400);
  outer.commit();
  // Outer: stick at 5, CB bottom clamp = 500-400-30 = 70 > 5 -> pinned at 5.
  assert.equal(outer.readChildRect('outer-sticky').viewY, 5, 'outer pinned at 5');
  outer.setScroll(0, 480);
  outer.commit();
  // CB bottom clamp = 500-480-30 = -10 -> released.
  assert.equal(outer.readChildRect('outer-sticky').viewY, -10, 'outer released past CB bottom');
  assert.equal(inner.scrollTop, 290, 'inner scroll untouched by outer scroll');
});

test('M846 T9: lazy discipline — pure setScroll evaluates no sticky (per-write and per-axis counts)', () => {
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 2000, h: 2000 },
  });
  coord.registerChild('s', {
    localX: 200, localY: 200, width: 30, height: 30,
    stickyTop: 0, stickyBottom: 0, stickyLeft: 0, stickyRight: 0,
    stickyCbTop: 200, stickyCbBottom: 500, stickyCbLeft: 200, stickyCbRight: 500,
  });
  coord.commit();
  coord.resetIncMetrics();

  const res = coord.setScroll(100, 100);
  assert.equal(res.changed, true);
  const afterWrite = coord.getIncMetrics();
  assert.equal(afterWrite.stickyEvalCount, 0, 'pure write evaluates no sticky constraints');
  assert.equal(afterWrite.nodeVisitCount, 0, 'pure write visits no children');
  assert.equal(afterWrite.originSyncCount, 0, 'pure write defers origin sync');

  // Sticky evaluation happens only at observation points. The read flushes the pending
  // write first (origin sync over the one sensitive child), so counts are bounded by the
  // sensitive-set size, not by the full child table.
  coord.resetIncMetrics();
  coord.readChildRect('s');
  const afterRead = coord.getIncMetrics();
  assert.ok(afterRead.stickyEvalCount >= 1, 'flush/read evaluates sticky constraints');
  assert.ok(afterRead.stickyEvalCount <= 8, `sticky evals bounded by sensitive set, got ${afterRead.stickyEvalCount}`);
  assert.ok(afterRead.nodeVisitCount <= 8, `node visits bounded, got ${afterRead.nodeVisitCount}`);
});

test('M846 T10: drift repair parity — tampered G0 origin repaired to absolute CB-clamped stuck origin', () => {
  const runtime = createRuntime({
    templates: [{
      templateId: 'scroll.card',
      componentShapeKey: 'shape:sticky-card',
      skeletonElementCount: 0,
      fields: [],
      slots: [],
    }],
  });
  const h = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 200, 'rect.x1': 200, 'rect.y1': 230,
  });
  const coord = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 200, h: 2000 },
  });
  coord.registerChild('s', {
    localX: 0, localY: 200, width: 200, height: 30, handle: h, stickyTop: 0,
    stickyCbTop: 200, stickyCbBottom: 500,
  });
  coord.scrollTop = 600; // past CB bottom (500): stuck viewY = 500-600-30 = -130, originY = -330
  coord.commit();
  assert.equal(coord.readChildRect('s').viewY, -130);
  assert.equal(getOffset(h).y, -330, 'applied origin = CB-clamped stuck origin');

  setOffset(h, 0, -50); // external tamper while stuck at CB-clamped position
  const rect = coord.readChildRect('s');
  assert.equal(rect.viewY, -130);
  assert.equal(getOffset(h).y, -330, 'drift repaired to absolute CB-clamped origin, not delta');

  // Bottom-stick drift parity.
  const h2 = runtime.mountInstance('scroll.card', {
    'rect.x0': 0, 'rect.y0': 970, 'rect.x1': 200, 'rect.y1': 1000,
  });
  const coord2 = createScrollCoordinator({
    viewportRect: { x: 0, y: 0, w: 200, h: 200 },
    contentSize: { w: 200, h: 2000 },
  });
  coord2.registerChild('b', {
    localX: 0, localY: 970, width: 200, height: 30, handle: h2, stickyBottom: 10,
  });
  coord2.scrollTop = 0;
  coord2.commit();
  // pinned viewY = 160, originY = 160-970 = -810
  assert.equal(getOffset(h2).y, -810, 'bottom-stuck origin applied');
  setOffset(h2, 0, -100);
  assert.equal(coord2.readChildRect('b').viewY, 160);
  assert.equal(getOffset(h2).y, -810, 'bottom-stick drift repaired to absolute origin');
  assert.equal(absoluteRect(h2).y0, 160);
});

test('M846 registration: stickyCb object forms, retention, clearing, and validation', () => {
  const m = makeModel();
  m.registerChild('a', {
    localX: 0, localY: 200, width: 200, height: 30, stickyTop: 0,
    stickyCb: { x: 10, y: 200, w: 300, h: 300 },
  });
  let rec = m.getChild('a');
  assert.equal(rec.stickyCbLeft, 10);
  assert.equal(rec.stickyCbTop, 200);
  assert.equal(rec.stickyCbRight, 310);
  assert.equal(rec.stickyCbBottom, 500);

  // {top,bottom,left,right} form.
  m.registerChild('b', {
    localX: 0, localY: 200, width: 200, height: 30, stickyTop: 0,
    stickyCb: { top: 200, bottom: 500, left: 0, right: 400 },
  });
  rec = m.getChild('b');
  assert.equal(rec.stickyCbTop, 200);
  assert.equal(rec.stickyCbBottom, 500);
  assert.equal(rec.stickyCbLeft, 0);
  assert.equal(rec.stickyCbRight, 400);

  // Retention: re-register without CB options keeps bounds; null clears one bound.
  m.registerChild('a', { localX: 0, localY: 200, width: 200, height: 30 });
  rec = m.getChild('a');
  assert.equal(rec.stickyCbTop, 200, 'CB bounds retained across re-registration');
  assert.equal(rec.stickyTop, 0, 'stickyTop retained');
  m.registerChild('a', { stickyCbTop: null });
  rec = m.getChild('a');
  assert.equal(rec.stickyCbTop, undefined, 'null clears stickyCbTop');
  assert.equal(rec.stickyCbBottom, 500, 'other bounds retained');

  // Invalid values throw TypeError before mutation.
  const before = m.getChild('a').stickyCbBottom;
  assert.throws(() => m.registerChild('a', { stickyBottom: Number.NaN }), TypeError);
  assert.throws(() => m.registerChild('a', { stickyRight: Infinity }), TypeError);
  assert.throws(() => m.registerChild('a', { stickyCbTop: '200' }), TypeError);
  assert.throws(() => m.registerChild('a', { stickyCb: { w: -1, x: 0, y: 0 } }), RangeError);
  assert.equal(m.getChild('a').stickyCbBottom, before, 'rejected registration leaves record intact');
});

test('M846 one-sided CB bound: only stickyCbBottom registered clamps only the far edge', () => {
  const m = makeModel();
  m.registerChild('s', {
    localX: 0, localY: 200, width: 200, height: 30, stickyTop: 0, stickyCbBottom: 500,
  });
  for (const [scroll, expected] of [[250, 0], [470, 0], [471, -1], [600, -130]]) {
    m.setScroll(0, scroll);
    assert.equal(m.readChildRect('s').viewY, expected, `scroll=${scroll}`);
  }
});

test('M846 shift items: exposed sticky aliases and axis sensitivity for new fields', () => {
  const m = makeModel();
  // A lazy setScroll result's items materialize on first read; a pure Y scroll of a
  // bottom-pinned (already stuck) child changes its origin, so it must emit an item.
  m.registerChild('b', {
    localX: 0, localY: 970, width: 200, height: 30, stickyBottom: 10,
  });
  m.setScroll(0, 900); // reaches flow position (viewY=70, originY=-900)
  const res = m.setScroll(0, 1000); // originY -900 -> -970: origin changes, item emitted
  const item = res.items.find((it) => it.key === 'b');
  assert.ok(item, 'bottom-sticky child emits a shift item when its origin changes');
  assert.equal(item.stickyBottom, 10);
  assert.equal(item.stickyTop, null);
  assert.equal(item.stickyRight, null);
  assert.equal(item.viewY, -30, 'item carries flow viewY after the bottom threshold');

  // Sensitive without followsScroll: a non-following bottom-sticky child still tracks Y scrolls.
  const m2 = makeModel();
  m2.registerChild('nb', {
    localX: 0, localY: 970, width: 200, height: 30, followsScroll: false, stickyBottom: 10,
  });
  m2.setScroll(0, 100);
  assert.equal(m2.readChildRect('nb').viewY, 160, 'non-following bottom-sticky still pins');
});
