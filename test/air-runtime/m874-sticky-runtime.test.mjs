import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirRuntime, normalizeStickyMeta, computeStickyDisplacement } from '../../src/air-runtime/runtime.mjs';
import { createStyleRecord, writeStyleF32, writeStyleU32, STYLE_U32, POSITION, OVERFLOW, RENDER_KIND } from '../../src/air-contracts/index.mjs';

// M874: sticky side-band scroll integration in runtime (M845 layout meta x
// M846 two-sided scroll math). Displacements are paint-only: base LayoutBox
// coordinates (getLayoutBox) stay unscrolled, scroll-only frames never rerun
// layout, and nested sticky subtrees compose outer-first into plan items.
//
// Harness notes: the air-runtime source-scan gate allows only air-contracts /
// air-runtime / air-style / air-assembly imports from this test directory, so
// the fake layout engine here emits M845-shaped `result.sticky` side-band
// metadata directly (same shape js-layout produces: static box, margins,
// resolved px insets, parent-content-box clamp CB) while the runtime adopts
// it and applies M846 displacement math. Real js-layout integration is covered
// by test/air-layout/sticky.test.mjs (M845) + the unit pins below mirroring
// the M846 scroll-model cases.

function setLenPx(rec, prefix, value) {
  if (value === undefined) return;
  writeStyleU32(rec, STYLE_U32[`${prefix}_U`], 0); // UNIT.PX
  writeStyleF32(rec, STYLE_U32[`${prefix}_U`] + 1, value);
}

function makeRecord(spec = {}) {
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.BG_COLOR_R, 0.2);
  writeStyleF32(rec, STYLE_U32.BG_COLOR_G, 0.2);
  writeStyleF32(rec, STYLE_U32.BG_COLOR_B, 0.2);
  writeStyleF32(rec, STYLE_U32.BG_COLOR_A, 1);
  writeStyleF32(rec, STYLE_U32.OPACITY, 1);
  if (spec.width !== undefined) setLenPx(rec, 'WIDTH', spec.width);
  if (spec.height !== undefined) setLenPx(rec, 'HEIGHT', spec.height);
  if (spec.top !== undefined) setLenPx(rec, 'TOP', spec.top);
  if (spec.right !== undefined) setLenPx(rec, 'RIGHT', spec.right);
  if (spec.bottom !== undefined) setLenPx(rec, 'BOTTOM', spec.bottom);
  if (spec.left !== undefined) setLenPx(rec, 'LEFT', spec.left);
  const position = spec.position === 'sticky' ? POSITION.STICKY : spec.position === 'relative' ? POSITION.RELATIVE : POSITION.STATIC;
  writeStyleU32(rec, STYLE_U32.POSITION, position);
  if (spec.overflow) {
    const v = spec.overflow === 'auto' ? OVERFLOW.AUTO : spec.overflow === 'hidden' ? OVERFLOW.HIDDEN : OVERFLOW.VISIBLE;
    writeStyleU32(rec, STYLE_U32.OVERFLOW_X, v);
    writeStyleU32(rec, STYLE_U32.OVERFLOW_Y, v);
  }
  return rec;
}

let nextId = 1000;
function makeNode(spec = {}, children = []) {
  const node = {
    tag: 'DIV',
    nodeType: 1,
    nodeId: nextId++,
    children,
    childNodes: children,
    parentNode: null,
    record: makeRecord(spec),
    style: spec,
  };
  for (const child of children) child.parentNode = node;
  return node;
}

function makeFrames() {
  const frames = [];
  return {
    frames,
    renderer: {
      drawPlan(input) {
        frames.push(input);
        return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
      },
    },
  };
}

function boxRect(frame, nodeId) {
  const item = frame.items.find((i) => i.nodeId === nodeId && i.kind === RENDER_KIND.BOX);
  return item ? item.rect : null;
}

// Fake layout: static flow boxes + M845 sticky side band derived from them.
// Boxes are hand-placed per scene (lead/sticky/after stacking), which is all
// the runtime needs: it adopts `result.sticky` verbatim.
function fakeLayoutEngine(boxes, sticky) {
  return {
    layoutTree() {
      return { nodes: boxes, sticky, source: 'fake', stats: { nodeCount: boxes.size } };
    },
  };
}

function stickyMeta(node, parentNode, box, insets, cbContentBox, margins = { top: 0, right: 0, bottom: 0, left: 0 }) {
  return {
    node,
    parentNode,
    box,
    marginBox: { x: box.x - margins.left, y: box.y - margins.top, w: box.w + margins.left + margins.right, h: box.h + margins.top + margins.bottom },
    margins,
    marginsDeclared: hasAllMargins(margins) ? { ...margins } : null,
    insets,
    cbContentBox,
    insetCbBox: cbContentBox,
    recordRange: [0, 0],
  };
}

function hasAllMargins(m) {
  return m && Number.isFinite(m.top) && Number.isFinite(m.right) && Number.isFinite(m.bottom) && Number.isFinite(m.left);
}

function makeStickyScene() {
  // Scroller 300x200 (content box 300x530); lead 100, sticky (top:10) 30, after 400.
  const inner = makeNode({ height: 30 });
  const sticky = makeNode({ position: 'sticky', top: 10, height: 30 }, [inner]);
  const lead = makeNode({ height: 100 });
  const after = makeNode({ height: 400 });
  const scroller = makeNode({ overflow: 'auto', width: 300, height: 200 }, [lead, sticky, after]);
  const root = makeNode({ width: 300, height: 200 }, [scroller]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 300, h: 200, contentX: 0, contentY: 0, contentW: 300, contentH: 200 }],
    [scroller, { x: 0, y: 0, w: 300, h: 200, contentX: 0, contentY: 0, contentW: 300, contentH: 200 }],
    [lead, { x: 0, y: 0, w: 300, h: 100, contentX: 0, contentY: 0, contentW: 300, contentH: 100 }],
    [sticky, { x: 0, y: 100, w: 300, h: 30, contentX: 0, contentY: 100, contentW: 300, contentH: 30 }],
    [inner, { x: 0, y: 100, w: 300, h: 30, contentX: 0, contentY: 100, contentW: 300, contentH: 30 }],
    [after, { x: 0, y: 130, w: 300, h: 400, contentX: 0, contentY: 130, contentW: 300, contentH: 400 }],
  ]);
  // Clamp CB is the parent content box. The scroller's content extends to
  // y=530 in layout space (its content box for sticky clamp purposes is the
  // full content extent, per M845 parent content box semantics the fake
  // models as the scroll content height).
  const stickyMap = new Map([
    [sticky, stickyMeta(sticky, scroller, { x: 0, y: 100, w: 300, h: 30 }, { top: 10, right: null, bottom: null, left: null }, { x: 0, y: 0, w: 300, h: 530 })],
  ]);
  return { root, scroller, lead, sticky, inner, after, boxes, stickyMap };
}

function makeRuntime(scene, extraDeps = {}) {
  const records = new Map();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    records.set(node, node.record);
    for (const kid of node.childNodes || node.children || []) walk(kid);
  };
  walk(scene.root);
  const styleOf = (node) => records.get(node) || null;
  const { frames, renderer } = makeFrames();
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: { styleOf, resolveNode: styleOf },
    layoutEngine: fakeLayoutEngine(scene.boxes, scene.stickyMap),
    renderer,
    viewport: { width: 300, height: 200, dpr: 1 },
    ...extraDeps,
  });
  return { runtime, frames };
}

test('M874 unit: normalizeStickyMeta + computeStickyDisplacement mirror M846 two-sided math', () => {
  const meta = normalizeStickyMeta({
    box: { x: 0, y: 200, w: 200, h: 30 },
    margins: { top: 0, right: 0, bottom: 0, left: 0 },
    insets: { top: 0, right: null, bottom: null, left: null },
    cbContentBox: { x: 0, y: 200, w: 200, h: 300 },
  });
  assert.ok(meta);
  // scroll 0 -> flow (dy 0); scroll 250 -> pinned at view 0 => stuck layout
  // y = 250, dy = 250-200 = 50; scroll 600 -> CB bottom clamp releases:
  // stuck layout y = 500-30 = 470, dy = 470-200 = 270.
  assert.equal(computeStickyDisplacement(meta, { scrollY: 0 }, { w: 200, h: 200 }).dy, 0);
  const pinned = computeStickyDisplacement(meta, { scrollY: 250 }, { w: 200, h: 200 });
  assert.equal(pinned.dy, 50);
  assert.equal(pinned.stuckY, 250);
  assert.equal(pinned.dx, 0);
  const released = computeStickyDisplacement(meta, { scrollY: 600 }, { w: 200, h: 200 });
  assert.equal(released.stuckY, 470);
  assert.equal(released.dy, 270);
  // Malformed meta never throws and reports zero displacement.
  assert.equal(normalizeStickyMeta({}), null);
  assert.equal(normalizeStickyMeta(null), null);
  assert.deepEqual(computeStickyDisplacement(null, { scrollY: 100 }, { w: 10, h: 10 }), { dx: 0, dy: 0, stuckX: null, stuckY: null });
});

test('M874 unit: bottom mirror, empty CB cancels sticking, margins offset the stick line', () => {
  const bottom = normalizeStickyMeta({
    box: { x: 0, y: 970, w: 200, h: 30 },
    insets: { top: null, right: null, bottom: 10, left: null },
    cbContentBox: { x: 0, y: 0, w: 200, h: 2000 },
  });
  // clientH 200, bottom line view = 160; at scroll 0 stuck layout y = 160.
  assert.equal(computeStickyDisplacement(bottom, { scrollY: 0 }, { w: 200, h: 200 }).stuckY, 160);
  // Empty CB range: box taller than CB on Y -> flow (no stick).
  const tall = normalizeStickyMeta({
    box: { x: 0, y: 200, w: 200, h: 400 },
    insets: { top: 0, right: null, bottom: null, left: null },
    cbContentBox: { x: 0, y: 200, w: 200, h: 300 },
  });
  for (const scrollY of [0, 250, 800]) {
    const d = computeStickyDisplacement(tall, { scrollY }, { w: 200, h: 200 });
    assert.equal(d.dy, 0, `empty CB falls back to flow at scroll=${scrollY}`);
  }
  // Margins: border box sticks at inset + lead margin.
  const withMargin = normalizeStickyMeta({
    box: { x: 7, y: 115, w: 284, h: 30 },
    margins: { top: 15, right: 9, bottom: 4, left: 7 },
    insets: { top: 10, right: null, bottom: null, left: null },
    cbContentBox: { x: 0, y: 100, w: 300, h: 200 },
  });
  // scroll 200: flow view = -85; stick line = 10+15 = 25; stuck layout
  // y = 225; dy = 225-115 = 110.
  assert.equal(computeStickyDisplacement(withMargin, { scrollY: 200 }, { w: 300, h: 200 }).dy, 110);
});

test('M874: layout side band adopted; scroll feed sticks paint items, base boxes stay unscrolled', () => {
  const scene = makeStickyScene();
  const { runtime, frames } = makeRuntime(scene);
  runtime.init({ root: scene.root });
  const first = runtime.renderFrame(16);
  assert.equal(first.rendered, true, first.error || 'first frame failed');
  // Static paint (scroll 0): sticky at flow y=100.
  const f0 = frames[frames.length - 1];
  assert.deepEqual(boxRect(f0, scene.sticky.nodeId), [0, 100, 300, 30]);

  // Host scroll feed: scroll 150px. The paint model is frame-relative:
  // buildRenderPlan subtracts only the frame viewport scroll (0 here), so a
  // dispatched layout-space displacement puts the stuck box at layout y
  // 160 (=scroll 150 + inset 10); screen pinning to inset 10 happens when the
  // host also feeds the same offset through the viewport scroll (covered by
  // the viewport-fallback test below).
  const feed = runtime.setScrollOffsets({ scrollY: 150 });
  assert.equal(feed.accepted, true);
  assert.equal(feed.renderOnly, true);
  const beforeLayout = runtime.getStats().layoutCount;
  const second = runtime.renderFrame(32);
  assert.equal(second.rendered, true, second.error || 'scroll frame failed');
  assert.equal(second.renderOnly, true, 'scroll-only frame is render-only');
  assert.equal(runtime.getStats().layoutCount, beforeLayout, 'scroll-only frame must not rerun layout (paint-only discipline)');
  const f1 = frames[frames.length - 1];
  assert.deepEqual(boxRect(f1, scene.sticky.nodeId), [0, 160, 300, 30], 'stuck layout y = scroll(150) + inset(10)');
  // Inner child rides along with its sticky ancestor.
  assert.deepEqual(boxRect(f1, scene.inner.nodeId), [0, 160, 300, 30]);
  // Base layout boxes are never mutated by the paint displacement.
  assert.deepEqual(runtime.getLayoutBox(scene.sticky), { x: 0, y: 100, w: 300, h: 30, contentW: 300 });
  assert.equal(runtime.getStickyDisplacements().get(scene.sticky).dy, 60);
  assert.equal(runtime.getStats().stickyScrollRequests, 1);
  assert.ok(runtime.getStats().stickyFramesApplied >= 1);

  // Scroll back to 0: header returns to flow position.
  runtime.setScrollOffsets({ scrollY: 0 });
  const third = runtime.renderFrame(48);
  assert.equal(third.rendered, true, third.error || 'unscroll frame failed');
  assert.equal(runtime.getStats().layoutCount, beforeLayout);
  assert.deepEqual(boxRect(frames[frames.length - 1], scene.sticky.nodeId), [0, 100, 300, 30]);
});

test('M874: fake scroll-controller offsets feed drives the same displacement (no setScrollOffsets)', () => {
  const scene = makeStickyScene();
  const controller = {
    _left: 0,
    _top: 0,
    get scrollLeft() { return this._left; },
    get scrollTop() { return this._top; },
    setScroll(left, top) { this._left = left; this._top = top; },
  };
  const { runtime, frames } = makeRuntime(scene, { scrollController: controller });
  runtime.init({ root: scene.root });
  assert.equal(runtime.renderFrame(16).rendered, true);
  controller.setScroll(0, 150);
  runtime.markRenderOnlyDirty('scroll');
  const res = runtime.renderFrame(32);
  assert.equal(res.rendered, true, res.error || 'controller-scroll frame failed');
  assert.deepEqual(boxRect(frames[frames.length - 1], scene.sticky.nodeId), [0, 160, 300, 30]);
  assert.equal(runtime.getLayoutBox(scene.sticky).y, 100);
});

test('M874: frame-viewport scrollY fallback pins the screen rect at the inset', () => {
  const scene = makeStickyScene();
  let viewport = { width: 300, height: 200, dpr: 1, scrollY: 0 };
  const platform = { getViewport: () => viewport };
  const { runtime, frames } = makeRuntime(scene, { platform });
  runtime.init({ root: scene.root });
  assert.equal(runtime.renderFrame(16).rendered, true);
  viewport = { width: 300, height: 200, dpr: 1, scrollY: 150 };
  runtime.markRenderOnlyDirty('scroll');
  const res = runtime.renderFrame(32);
  assert.equal(res.rendered, true, res.error || 'viewport-scroll frame failed');
  // Frame scroll moves every box up by 150 in screen space, but the sticky
  // box is displaced back DOWN by the stick delta in layout space, so its
  // screen rect pins at the inset (10) rather than flowing to -50.
  assert.deepEqual(boxRect(frames[frames.length - 1], scene.sticky.nodeId), [0, 10, 300, 30]);
  assert.equal(runtime.getLayoutBox(scene.sticky).y, 100);
});

test('M874: nested sticky composes outer-first (CB-clamped layout space)', () => {
  const innerKid = makeNode({ height: 10 });
  const innerSticky = makeNode({ position: 'sticky', top: 5, height: 40 }, [innerKid]);
  const outerSticky = makeNode({ position: 'sticky', top: 0, height: 100 }, [innerSticky]);
  const lead = makeNode({ height: 50 });
  const tail = makeNode({ height: 600 });
  const scroller = makeNode({ overflow: 'auto', width: 300, height: 200 }, [lead, outerSticky, tail]);
  const root = makeNode({ width: 300, height: 200 }, [scroller]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 300, h: 200, contentX: 0, contentY: 0, contentW: 300, contentH: 200 }],
    [scroller, { x: 0, y: 0, w: 300, h: 200, contentX: 0, contentY: 0, contentW: 300, contentH: 200 }],
    [lead, { x: 0, y: 0, w: 300, h: 50, contentX: 0, contentY: 0, contentW: 300, contentH: 50 }],
    [outerSticky, { x: 0, y: 50, w: 300, h: 100, contentX: 0, contentY: 50, contentW: 300, contentH: 100 }],
    [innerSticky, { x: 0, y: 50, w: 300, h: 40, contentX: 0, contentY: 50, contentW: 300, contentH: 40 }],
    [innerKid, { x: 0, y: 50, w: 300, h: 10, contentX: 0, contentY: 50, contentW: 300, contentH: 10 }],
    [tail, { x: 0, y: 150, w: 300, h: 600, contentX: 0, contentY: 150, contentW: 300, contentH: 600 }],
  ]);
  const stickyMap = new Map([
    [outerSticky, stickyMeta(outerSticky, scroller, { x: 0, y: 50, w: 300, h: 100 }, { top: 0, right: null, bottom: null, left: null }, { x: 0, y: 0, w: 300, h: 200 })],
    [innerSticky, stickyMeta(innerSticky, outerSticky, { x: 0, y: 50, w: 300, h: 40 }, { top: 5, right: null, bottom: null, left: null }, { x: 0, y: 50, w: 300, h: 100 })],
  ]);
  const scene = { root, boxes, stickyMap };
  const { runtime, frames } = makeRuntime(scene);
  runtime.init({ root });
  assert.equal(runtime.renderFrame(16).rendered, true);
  runtime.setScrollOffsets({ scrollY: 200 });
  assert.equal(runtime.renderFrame(32).rendered, true);
  const f = frames[frames.length - 1];
  // CB-clamped layout-space positions at scroll 200: the outer box (CB =
  // scroller content [0..200]) bottom-clamps at layout y 100; the inner box
  // (CB = outer content [50..150]) bottom-clamps at 110, then the outer
  // ancestor offset (+50) composes at paint time to 160.
  assert.deepEqual(boxRect(f, outerSticky.nodeId), [0, 100, 300, 100]);
  assert.deepEqual(boxRect(f, innerSticky.nodeId), [0, 160, 300, 40]);
  assert.equal(runtime.getLayoutBox(innerSticky).y, 50);
  assert.equal(runtime.getLayoutBox(outerSticky).y, 50);
});

test('M874: bottom-stick resolves against the scroller viewport on the default path (no scrollViewportOf)', () => {
  // Review P2 repro shape: tall wrapper CB {0,0,300,1000}, sticky box at
  // y=970 h=30 with bottom:10, small 300x200 scroller, scroll 0. Correct
  // viewport (200px scroller padding box) pins at view 160 => dy=-810; sizing
  // the far line from the CB height gave dy=-10 (never engages).
  const sticky = makeNode({ position: 'sticky', bottom: 10, height: 30 });
  const lead = makeNode({ height: 970 });
  const scroller = makeNode({ overflow: 'auto', width: 300, height: 200 }, [lead, sticky]);
  const root = makeNode({ width: 300, height: 200 }, [scroller]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 300, h: 200, contentX: 0, contentY: 0, contentW: 300, contentH: 200 }],
    [scroller, { x: 0, y: 0, w: 300, h: 200, contentX: 0, contentY: 0, contentW: 300, contentH: 200 }],
    [lead, { x: 0, y: 0, w: 300, h: 970, contentX: 0, contentY: 0, contentW: 300, contentH: 970 }],
    [sticky, { x: 0, y: 970, w: 300, h: 30, contentX: 0, contentY: 970, contentW: 300, contentH: 30 }],
  ]);
  const stickyMap = new Map([
    [sticky, stickyMeta(sticky, scroller, { x: 0, y: 970, w: 300, h: 30 }, { top: null, right: null, bottom: 10, left: null }, { x: 0, y: 0, w: 300, h: 1000 })],
  ]);
  const scene = { root, boxes, stickyMap };
  const { runtime, frames } = makeRuntime(scene);
  runtime.init({ root });
  assert.equal(runtime.renderFrame(16).rendered, true);
  // No host feed: frame-viewport scroll is 0, so bottom-stick displaces up.
  assert.equal(runtime.getStickyDisplacements().get(sticky).dy, -810);
  assert.deepEqual(boxRect(frames[frames.length - 1], sticky.nodeId), [0, 160, 300, 30]);
  assert.equal(runtime.getLayoutBox(sticky).y, 970);

  // Scrolled past the point where flow reaches the bottom line (scroll 810):
  // no stick, box paints at flow position (clipped out of the frame here, so
  // assert via the displacement table + base box instead of a plan rect).
  runtime.setScrollOffsets({ scrollY: 900 });
  assert.equal(runtime.renderFrame(32).rendered, true);
  assert.equal(runtime.getStickyDisplacements()?.get(sticky), undefined);
  assert.equal(runtime.getLayoutBox(sticky).y, 970);
});

test('M874: right-stick resolves against the scroller viewport on the default path (no scrollViewportOf)', () => {
  // Horizontal mirror of the bottom repro: CB {0,0,1000,200}, sticky box at
  // x=970 w=30 with right:10, small 300x200 scroller, scrollX 0 => right line
  // view = 300-10-30 = 260, dx = 260-970 = -710.
  const sticky = makeNode({ position: 'sticky', right: 10, width: 30, height: 200 });
  const lead = makeNode({ width: 970, height: 200 });
  const scroller = makeNode({ overflow: 'auto', width: 300, height: 200 }, [lead, sticky]);
  const root = makeNode({ width: 300, height: 200 }, [scroller]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 300, h: 200, contentX: 0, contentY: 0, contentW: 300, contentH: 200 }],
    [scroller, { x: 0, y: 0, w: 300, h: 200, contentX: 0, contentY: 0, contentW: 300, contentH: 200 }],
    [lead, { x: 0, y: 0, w: 970, h: 200, contentX: 0, contentY: 0, contentW: 970, contentH: 200 }],
    [sticky, { x: 970, y: 0, w: 30, h: 200, contentX: 970, contentY: 0, contentW: 30, contentH: 200 }],
  ]);
  const stickyMap = new Map([
    [sticky, stickyMeta(sticky, scroller, { x: 970, y: 0, w: 30, h: 200 }, { top: null, right: 10, bottom: null, left: null }, { x: 0, y: 0, w: 1000, h: 200 })],
  ]);
  const scene = { root, boxes, stickyMap };
  const { runtime, frames } = makeRuntime(scene);
  runtime.init({ root });
  assert.equal(runtime.renderFrame(16).rendered, true);
  assert.equal(runtime.getStickyDisplacements().get(sticky).dx, -710);
  const rect = boxRect(frames[frames.length - 1], sticky.nodeId);
  assert.equal(rect[0], 260);
  assert.equal(runtime.getLayoutBox(sticky).x, 970);

  runtime.setScrollOffsets({ scrollX: 900 });
  assert.equal(runtime.renderFrame(32).rendered, true);
  assert.equal(runtime.getStickyDisplacements()?.get(sticky), undefined);
  assert.equal(runtime.getLayoutBox(sticky).x, 970);
});

test('M874: bottom-stick in real M845 wrapper shape (tall wrapper in small scroller, no scrollViewportOf)', () => {
  // Round-2 P2 shape: sticky inside a plain tall wrapper inside a 300x200
  // overflow:auto scroller. Real M845 emits parentNode = wrapper and
  // cbContentBox = wrapper content box {0,0,300,1000} — the combination the
  // earlier synthetic tests never pinned (they paired CB h=1000 with the
  // 200px scroller as parent). The far line must size from the scroller
  // padding box (200), pinning at view 160 => dy=-810 at scroll 0.
  const sticky = makeNode({ position: 'sticky', bottom: 10, height: 30 });
  const lead = makeNode({ height: 970 });
  const wrapper = makeNode({ height: 1000 }, [lead, sticky]);
  const scroller = makeNode({ overflow: 'auto', width: 300, height: 200 }, [wrapper]);
  const root = makeNode({ width: 300, height: 200 }, [scroller]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 300, h: 200, contentX: 0, contentY: 0, contentW: 300, contentH: 200 }],
    [scroller, { x: 0, y: 0, w: 300, h: 200, contentX: 0, contentY: 0, contentW: 300, contentH: 200 }],
    [wrapper, { x: 0, y: 0, w: 300, h: 1000, contentX: 0, contentY: 0, contentW: 300, contentH: 1000 }],
    [lead, { x: 0, y: 0, w: 300, h: 970, contentX: 0, contentY: 0, contentW: 300, contentH: 970 }],
    [sticky, { x: 0, y: 970, w: 300, h: 30, contentX: 0, contentY: 970, contentW: 300, contentH: 30 }],
  ]);
  const stickyMap = new Map([
    [sticky, stickyMeta(sticky, wrapper, { x: 0, y: 970, w: 300, h: 30 }, { top: null, right: null, bottom: 10, left: null }, { x: 0, y: 0, w: 300, h: 1000 })],
  ]);
  const scene = { root, boxes, stickyMap };
  const { runtime, frames } = makeRuntime(scene);
  runtime.init({ root });
  assert.equal(runtime.renderFrame(16).rendered, true);
  assert.equal(runtime.getStickyDisplacements().get(sticky).dy, -810);
  assert.deepEqual(boxRect(frames[frames.length - 1], sticky.nodeId), [0, 160, 300, 30]);
  assert.equal(runtime.getLayoutBox(sticky).y, 970);

  // Clears at the threshold: once scroll reaches 810 the flow position
  // reaches the bottom line (view 160) and the displacement is gone.
  runtime.setScrollOffsets({ scrollY: 810 });
  assert.equal(runtime.renderFrame(32).rendered, true);
  assert.equal(runtime.getStickyDisplacements()?.get(sticky), undefined);
  assert.equal(runtime.getLayoutBox(sticky).y, 970);
});

test('M874: right-stick in real M845 wrapper shape (wide wrapper in small scroller, no scrollViewportOf)', () => {
  // Horizontal mirror: wrapper is 1000 wide inside a 300x200 scroller,
  // parentNode = wrapper, CB = wrapper content box {0,0,1000,200}; the
  // right line sizes from the scroller padding box (300): view =
  // 300-10-30 = 260 => dx = 260-970 = -710 at scrollX 0.
  const sticky = makeNode({ position: 'sticky', right: 10, width: 30, height: 200 });
  const lead = makeNode({ width: 970, height: 200 });
  const wrapper = makeNode({ width: 1000, height: 200 }, [lead, sticky]);
  const scroller = makeNode({ overflow: 'auto', width: 300, height: 200 }, [wrapper]);
  const root = makeNode({ width: 300, height: 200 }, [scroller]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 300, h: 200, contentX: 0, contentY: 0, contentW: 300, contentH: 200 }],
    [scroller, { x: 0, y: 0, w: 300, h: 200, contentX: 0, contentY: 0, contentW: 300, contentH: 200 }],
    [wrapper, { x: 0, y: 0, w: 1000, h: 200, contentX: 0, contentY: 0, contentW: 1000, contentH: 200 }],
    [lead, { x: 0, y: 0, w: 970, h: 200, contentX: 0, contentY: 0, contentW: 970, contentH: 200 }],
    [sticky, { x: 970, y: 0, w: 30, h: 200, contentX: 970, contentY: 0, contentW: 30, contentH: 200 }],
  ]);
  const stickyMap = new Map([
    [sticky, stickyMeta(sticky, wrapper, { x: 970, y: 0, w: 30, h: 200 }, { top: null, right: 10, bottom: null, left: null }, { x: 0, y: 0, w: 1000, h: 200 })],
  ]);
  const scene = { root, boxes, stickyMap };
  const { runtime, frames } = makeRuntime(scene);
  runtime.init({ root });
  assert.equal(runtime.renderFrame(16).rendered, true);
  assert.equal(runtime.getStickyDisplacements().get(sticky).dx, -710);
  assert.equal(boxRect(frames[frames.length - 1], sticky.nodeId)[0], 260);
  assert.equal(runtime.getLayoutBox(sticky).x, 970);

  runtime.setScrollOffsets({ scrollX: 710 });
  assert.equal(runtime.renderFrame(32).rendered, true);
  assert.equal(runtime.getStickyDisplacements()?.get(sticky), undefined);
  assert.equal(runtime.getLayoutBox(sticky).x, 970);
});

test('M874: bordered scroller sizes far lines from its padding box, not its border box', () => {
  // Scroller border box is 300x200 with a 10px border on every side (padding
  // box 280x180). The bottom line must use the padding box: view =
  // 180-10-30 = 140; stuck layout y = 140 + scroll(0) - ... the box sits at
  // layout y=980, so dy = 140-980 = -840 (border-box sizing oversizes the
  // far line by the border thickness and would give dy=-820).
  const sticky = makeNode({ position: 'sticky', bottom: 10, height: 30 });
  const lead = makeNode({ height: 970 });
  const wrapper = makeNode({ height: 1000 }, [lead, sticky]);
  const scroller = makeNode({ overflow: 'auto', width: 300, height: 200 }, [wrapper]);
  const root = makeNode({ width: 300, height: 200 }, [scroller]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 300, h: 200, contentX: 0, contentY: 0, contentW: 300, contentH: 200 }],
    [scroller, { x: 0, y: 0, w: 300, h: 200, contentX: 10, contentY: 10, contentW: 280, contentH: 180, paddingBox: [10, 10, 280, 180] }],
    [wrapper, { x: 10, y: 10, w: 280, h: 1000, contentX: 10, contentY: 10, contentW: 280, contentH: 1000 }],
    [lead, { x: 10, y: 10, w: 280, h: 970, contentX: 10, contentY: 10, contentW: 280, contentH: 970 }],
    [sticky, { x: 10, y: 980, w: 280, h: 30, contentX: 10, contentY: 980, contentW: 280, contentH: 30 }],
  ]);
  const stickyMap = new Map([
    [sticky, stickyMeta(sticky, wrapper, { x: 10, y: 980, w: 280, h: 30 }, { top: null, right: null, bottom: 10, left: null }, { x: 10, y: 10, w: 280, h: 1000 })],
  ]);
  const scene = { root, boxes, stickyMap };
  const { runtime, frames } = makeRuntime(scene);
  runtime.init({ root });
  assert.equal(runtime.renderFrame(16).rendered, true);
  assert.equal(runtime.getStickyDisplacements().get(sticky).dy, -840);
  assert.equal(runtime.getLayoutBox(sticky).y, 980);
});

test('M874: absent sticky side band leaves legacy plans unchanged under scroll feeds', () => {
  const plain = makeNode({ height: 20 });
  const root = makeNode({ width: 200, height: 100 }, [plain]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 200, h: 100, contentX: 0, contentY: 0, contentW: 200, contentH: 100 }],
    [plain, { x: 0, y: 0, w: 200, h: 20, contentX: 0, contentY: 0, contentW: 200, contentH: 20 }],
  ]);
  const scene = { root, boxes, stickyMap: new Map() };
  const { runtime, frames } = makeRuntime(scene);
  runtime.init({ root });
  assert.equal(runtime.renderFrame(16).rendered, true);
  const before = frames[frames.length - 1].items.map((i) => ({ ...i }));
  runtime.setScrollOffsets({ scrollY: 40 });
  const res = runtime.renderFrame(32);
  assert.equal(res.rendered, true, res.error || 'legacy scroll frame failed');
  const after = frames[frames.length - 1].items.map((i) => ({ ...i }));
  assert.deepEqual(after, before);
  assert.equal(runtime.getStickyDisplacements(), null);
  assert.equal(runtime.getStats().stickyFramesApplied, 0);
});

test('M874: malformed sticky meta / throwing feeds fail soft (frame still renders)', () => {
  const kid = makeNode({ height: 20 });
  const root = makeNode({ width: 200, height: 100 }, [kid]);
  const boxes = new Map([[root, { x: 0, y: 0, w: 200, h: 100 }], [kid, { x: 0, y: 0, w: 200, h: 20 }]]);
  const frames = [];
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: { styleOf: () => ({}) },
    layoutEngine: {
      layoutTree() {
        return {
          nodes: boxes,
          sticky: new Map([[kid, { box: { x: 'nope' }, insets: { top: 0 } }]]),
        };
      },
    },
    stickyOf: () => { throw new Error('provider boom'); },
    scrollOffsetsOf: () => { throw new Error('feed boom'); },
    scrollViewportOf: () => { throw new Error('viewport boom'); },
    renderer: {
      drawPlan(input) {
        frames.push(input);
        return { instanceCount: input.count, drawCalls: 1 };
      },
    },
    viewport: { width: 200, height: 100, dpr: 1 },
  });
  runtime.init({ root });
  const res = runtime.renderFrame(16);
  assert.equal(res.rendered, true, res.error || 'malformed sticky frame must still render');
  assert.equal(runtime.getStickyDisplacements(), null);
  runtime.setScrollOffsets({ scrollY: 50 });
  assert.equal(runtime.renderFrame(32).rendered, true);
});
