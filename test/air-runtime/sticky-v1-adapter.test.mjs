// M448 STICKY-1: runtime wiring for the layout kernel `sticky-v1` solver.
//
// `rust-layout.mjs` attaches a solver facade to each layout result's `sticky`
// Map under `Symbol.for('air-layout.sticky-v1-solver')`. When present,
// `computeStickyDisplacements` builds per-node scroll/viewport rows from the
// same `resolveStickyScroll` / `resolveStickyViewportSize` feeds the JS oracle
// reads, calls the kernel's scroll-only solve, and `stickyPaintLayoutOf`
// applies the kernel's composed ancestor-or-self totals directly. When the
// solver is absent, throws, or does not cover every discovered sticky node,
// the pure-JS oracle (`computeStickyDisplacement`) stays in charge.
//
// The synthetic solver probe pins the wiring without any wasm; the feature-on
// kernel integration (skipped when the optional artifact is not built) pins
// end-to-end parity against the JS oracle and the no-reflow scroll discipline.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAirRuntime, normalizeStickyMeta, computeStickyDisplacement } from '../../src/air-runtime/runtime.mjs';
import {
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
  STYLE_U32,
  POSITION,
  OVERFLOW,
  RENDER_KIND,
} from '../../src/air-contracts/index.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(HERE, '..', '..');
const FEATURE_WASM = process.env.AUDIT_LAYOUT_STICKY_V1_WASM
  || path.join(AUDIT_DIR, 'out', 'sticky-v1', 'audit_layout_kernel.wasm');
const SOLVER_SYMBOL = Symbol.for('air-layout.sticky-v1-solver');
const COMPOSED_SYMBOL = Symbol.for('air-runtime.sticky-composed-totals');

function loadFeatureBytes() {
  if (!existsSync(FEATURE_WASM)) return null;
  return new Uint8Array(readFileSync(FEATURE_WASM));
}

// ---------------------------------------------------------------------------
// Node / style builders (same shape as m874-sticky-runtime.test.mjs)
// ---------------------------------------------------------------------------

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

function stickyMeta(node, parentNode, box, insets, cbContentBox, margins = { top: 0, right: 0, bottom: 0, left: 0 }) {
  return {
    node,
    parentNode,
    box,
    marginBox: { x: box.x - margins.left, y: box.y - margins.top, w: box.w + margins.left + margins.right, h: box.h + margins.top + margins.bottom },
    margins,
    marginsDeclared: { ...margins },
    insets,
    cbContentBox,
    insetCbBox: cbContentBox,
    recordRange: [0, 0],
  };
}

// Fake layout engine carrying M845 sticky metadata and an optional solver
// facade attached to the sticky Map (same channel rust-layout uses).
function fakeLayoutEngine(boxes, sticky, solver) {
  let calls = 0;
  if (solver) {
    Object.defineProperty(sticky, SOLVER_SYMBOL, {
      value: solver,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
  return {
    get calls() { return calls; },
    layoutTree() {
      calls += 1;
      return { nodes: boxes, sticky, source: 'fake', stats: { nodeCount: boxes.size } };
    },
  };
}

function attachSolver(stickyMap, solver) {
  Object.defineProperty(stickyMap, SOLVER_SYMBOL, {
    value: solver,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return stickyMap;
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
    layoutEngine: scene.layoutEngine,
    renderer,
    viewport: { width: 300, height: 200, dpr: 1 },
    ...extraDeps,
  });
  return { runtime, frames };
}

// ---------------------------------------------------------------------------
// Scenes (mirroring m874-sticky-runtime.test.mjs)
// ---------------------------------------------------------------------------

function makeStickyScene(solver) {
  // Scroller 300x200 (content box 300x530); lead 100, sticky (top:10) 30, after 400.
  const inner = makeNode({ height: 10 });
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
  const stickyMap = new Map([
    [sticky, stickyMeta(sticky, scroller, { x: 0, y: 100, w: 300, h: 30 }, { top: 10, right: null, bottom: null, left: null }, { x: 0, y: 0, w: 300, h: 530 })],
  ]);
  const layoutEngine = fakeLayoutEngine(boxes, stickyMap, solver);
  return { root, scroller, lead, sticky, inner, after, boxes, stickyMap, layoutEngine };
}

function makeNestedScene(solver) {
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
  const layoutEngine = fakeLayoutEngine(boxes, stickyMap, solver);
  return { root, scroller, lead, outerSticky, innerSticky, innerKid, tail, boxes, stickyMap, layoutEngine };
}

// Synthetic kernel solver: returns a fixed composed-total table for the given
// preorder node list and records every rows Map the runtime passes.
function makeProbeSolver(allNodes, totalOf, flagsOf = () => 0) {
  const calls = [];
  const solver = {
    available: true,
    strideU32: 4,
    calls,
    solve(rows) {
      calls.push(rows);
      const outRows = [];
      const byNode = new Map();
      for (let i = 0; i < allNodes.length; i += 1) {
        const node = allNodes[i];
        const total = totalOf(node) || { dx: 0, dy: 0 };
        const flags = flagsOf(node);
        outRows.push({ nodeRow: i, originRow: i, node, dx: total.dx, dy: total.dy, flags });
        byNode.set(node, { dx: total.dx, dy: total.dy, flags, nodeRow: i });
      }
      return { strideU32: 4, rows: outRows, byNode };
    },
  };
  return solver;
}

function stickyNodesOf(scene) {
  // Preorder list matching the synthetic probe's row table.
  const order = [];
  const stack = [scene.root];
  while (stack.length > 0) {
    const node = stack.pop();
    order.push(node);
    const kids = node.childNodes || node.children || [];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return order;
}

// ---------------------------------------------------------------------------
// Synthetic solver probe
// ---------------------------------------------------------------------------

test('M448 runtime: kernel solver rows come from resolveStickyScroll/resolveStickyViewportSize and composed totals paint directly', () => {
  const scene = makeStickyScene();
  const order = stickyNodesOf(scene);
  const probe = makeProbeSolver(
    order,
    (node) => (node === scene.sticky || node === scene.inner ? { dx: 0, dy: 60 } : { dx: 0, dy: 0 }),
    (node) => (node === scene.sticky ? 5 : 0),
  );
  scene.layoutEngine = fakeLayoutEngine(scene.boxes, scene.stickyMap, probe);
  const { runtime, frames } = makeRuntime(scene);
  runtime.init({ root: scene.root });
  assert.equal(runtime.renderFrame(16).rendered, true);

  assert.equal(probe.calls.length, 1, 'kernel solver called on the first build frame');
  const firstRows = probe.calls[0];
  assert.equal(firstRows instanceof Map, true);
  assert.deepEqual(firstRows.get(scene.sticky), {
    scrollX: 0, scrollY: 0, viewX: 0, viewY: 0, viewW: 300, viewH: 200,
  }, 'row built from frame viewport scroll + scroller padding box');

  // Composed totals apply directly: sticky and its plain child both shift by 60
  // exactly once (ancestor accumulation would double-count the child to 120).
  const f0 = frames[frames.length - 1];
  assert.deepEqual(boxRect(f0, scene.sticky.nodeId), [0, 160, 300, 30]);
  assert.deepEqual(boxRect(f0, scene.inner.nodeId), [0, 160, 300, 30]);
  const snap = runtime.getStickyDisplacements();
  assert.equal(snap[COMPOSED_SYMBOL], true, 'kernel table is marked as composed totals');
  assert.deepEqual(snap.get(scene.sticky), { dx: 0, dy: 60 });
  assert.deepEqual(snap.get(scene.inner), { dx: 0, dy: 60 });

  // Scroll feed: per-node row carries the feed offset; scroll-only frame does
  // not rerun layout and re-solves in the kernel.
  runtime.setScrollOffsets({ scrollY: 150 });
  const res = runtime.renderFrame(32);
  assert.equal(res.rendered, true, res.error || 'scroll frame failed');
  assert.equal(res.renderOnly, true);
  assert.equal(scene.layoutEngine.calls, 1, 'scroll-only frame must not rerun layout');
  assert.equal(probe.calls.length, 2, 'kernel solver re-run for the scroll frame');
  assert.equal(probe.calls[1].get(scene.sticky).scrollY, 150);
  assert.deepEqual(boxRect(frames[frames.length - 1], scene.sticky.nodeId), [0, 160, 300, 30]);

  // Per-node scroll feed wins over the global feed for that sticky node.
  runtime.setScrollOffsets({ node: scene.sticky, scrollY: 250 });
  assert.equal(runtime.renderFrame(48).rendered, true);
  assert.equal(probe.calls[2].get(scene.sticky).scrollY, 250);
  assert.equal(scene.layoutEngine.calls, 1);
});

test('M448 runtime: absent, throwing, or incomplete kernel solvers fall back to the JS oracle', () => {
  // (a) No solver attached: legacy JS oracle path (own displacements, unmarked).
  {
    const scene = makeStickyScene();
    const { runtime, frames } = makeRuntime(scene);
    runtime.init({ root: scene.root });
    assert.equal(runtime.renderFrame(16).rendered, true);
    runtime.setScrollOffsets({ scrollY: 150 });
    assert.equal(runtime.renderFrame(32).rendered, true);
    const disp = runtime.getStickyDisplacements();
    assert.equal(disp.get(scene.sticky).dy, 60);
    assert.equal(disp[COMPOSED_SYMBOL], undefined, 'JS oracle map is not marked composed');
    assert.deepEqual(boxRect(frames[frames.length - 1], scene.sticky.nodeId), [0, 160, 300, 30]);
  }
  // (b) Solver throws: frame still renders through the JS oracle.
  {
    const scene = makeStickyScene();
    const throwing = { available: true, strideU32: 4, solve() { throw new Error('kernel boom'); } };
    scene.layoutEngine = fakeLayoutEngine(scene.boxes, scene.stickyMap, throwing);
    const { runtime, frames } = makeRuntime(scene);
    runtime.init({ root: scene.root });
    assert.equal(runtime.renderFrame(16).rendered, true);
    runtime.setScrollOffsets({ scrollY: 150 });
    assert.equal(runtime.renderFrame(32).rendered, true);
    const disp = runtime.getStickyDisplacements();
    assert.equal(disp.get(scene.sticky).dy, 60);
    assert.equal(disp[COMPOSED_SYMBOL], undefined);
    assert.deepEqual(boxRect(frames[frames.length - 1], scene.sticky.nodeId), [0, 160, 300, 30]);
  }
  // (c) Solver table does not cover the discovered sticky node: fall back.
  {
    const scene = makeStickyScene();
    const partial = {
      available: true,
      strideU32: 4,
      solve() {
        return { strideU32: 4, rows: [], byNode: new Map([[scene.lead, { dx: 0, dy: 0, flags: 0, nodeRow: 0 }]]) };
      },
    };
    scene.layoutEngine = fakeLayoutEngine(scene.boxes, scene.stickyMap, partial);
    const { runtime } = makeRuntime(scene);
    runtime.init({ root: scene.root });
    assert.equal(runtime.renderFrame(16).rendered, true);
    runtime.setScrollOffsets({ scrollY: 150 });
    assert.equal(runtime.renderFrame(32).rendered, true);
    const disp = runtime.getStickyDisplacements();
    assert.equal(disp.get(scene.sticky).dy, 60);
    assert.equal(disp[COMPOSED_SYMBOL], undefined);
  }
  // (d) Solver returns all-zero totals: JS oracle still decides.
  {
    const scene = makeStickyScene();
    const order = stickyNodesOf(scene);
    const zeroProbe = makeProbeSolver(order, () => ({ dx: 0, dy: 0 }));
    scene.layoutEngine = fakeLayoutEngine(scene.boxes, scene.stickyMap, zeroProbe);
    const { runtime } = makeRuntime(scene);
    runtime.init({ root: scene.root });
    assert.equal(runtime.renderFrame(16).rendered, true);
    runtime.setScrollOffsets({ scrollY: 150 });
    assert.equal(runtime.renderFrame(32).rendered, true);
    const disp = runtime.getStickyDisplacements();
    assert.equal(disp.get(scene.sticky).dy, 60);
    assert.equal(disp[COMPOSED_SYMBOL], undefined);
  }
});

test('M448 runtime: composed kernel totals are not double-counted on nested sticky subtrees', () => {
  const scene = makeNestedScene();
  const order = stickyNodesOf(scene);
  const totals = new Map([
    [scene.outerSticky, { dx: 0, dy: 50 }],
    [scene.innerSticky, { dx: 0, dy: 90 }],
    [scene.innerKid, { dx: 0, dy: 90 }],
  ]);
  const probe = makeProbeSolver(
    order,
    (node) => totals.get(node) || { dx: 0, dy: 0 },
    (node) => (node === scene.outerSticky || node === scene.innerSticky ? 5 : 0),
  );
  scene.layoutEngine = fakeLayoutEngine(scene.boxes, scene.stickyMap, probe);
  const { runtime, frames } = makeRuntime(scene);
  runtime.init({ root: scene.root });
  assert.equal(runtime.renderFrame(16).rendered, true);
  runtime.setScrollOffsets({ scrollY: 200 });
  assert.equal(runtime.renderFrame(32).rendered, true);

  const f = frames[frames.length - 1];
  // Base y=50 for outer/inner/kid. Composed totals: outer +50 -> 100,
  // inner +90 -> 140, kid +90 -> 140 (an ancestor sum would give inner 190).
  assert.deepEqual(boxRect(f, scene.outerSticky.nodeId), [0, 100, 300, 100]);
  assert.deepEqual(boxRect(f, scene.innerSticky.nodeId), [0, 140, 300, 40]);
  assert.deepEqual(boxRect(f, scene.innerKid.nodeId), [0, 140, 300, 10]);
  const disp = runtime.getStickyDisplacements();
  assert.equal(disp[COMPOSED_SYMBOL], true);
  assert.equal(disp.get(scene.outerSticky).dy, 50);
  assert.equal(disp.get(scene.innerSticky).dy, 90);
  assert.equal(disp.get(scene.innerKid).dy, 90);
});

// ---------------------------------------------------------------------------
// Real feature-on kernel integration (skipped when the artifact is not built)
// ---------------------------------------------------------------------------

function makeRealStickyScene() {
  const inner = makeNode({ width: 100, height: 10 });
  const sticky = makeNode({ position: 'sticky', top: 10, width: 100, height: 30 }, [inner]);
  const lead = makeNode({ width: 300, height: 100 });
  const tail = makeNode({ width: 300, height: 400 });
  const scroller = makeNode({ overflow: 'auto', width: 300, height: 200 }, [lead, sticky, tail]);
  const root = makeNode({ width: 300, height: 200 }, [scroller]);
  return { root, scroller, lead, sticky, inner, tail };
}

function makeRealNestedScene() {
  const innerKid = makeNode({ width: 100, height: 10 });
  const innerSticky = makeNode({ position: 'sticky', top: 5, width: 100, height: 40 }, [innerKid]);
  const outerSticky = makeNode({ position: 'sticky', top: 0, width: 300, height: 100 }, [innerSticky]);
  const lead = makeNode({ width: 300, height: 50 });
  const tail = makeNode({ width: 300, height: 600 });
  const scroller = makeNode({ overflow: 'auto', width: 300, height: 200 }, [lead, outerSticky, tail]);
  const root = makeNode({ width: 300, height: 200 }, [scroller]);
  return { root, scroller, lead, outerSticky, innerSticky, innerKid, tail };
}

function jsOracleTotal(metaByNode, node, scroll, view) {
  // Own displacement from the runtime JS oracle, composed outer-first along
  // the parentNode chain (the JS fallback paint model).
  let dx = 0;
  let dy = 0;
  let cur = node;
  let hops = 0;
  while (cur && typeof cur === 'object' && hops <= 200) {
    hops += 1;
    const raw = metaByNode.get(cur);
    if (raw) {
      const own = computeStickyDisplacement(normalizeStickyMeta(raw), scroll, view);
      dx += own.dx;
      dy += own.dy;
    }
    cur = cur.parentNode || null;
  }
  return { dx, dy };
}

function makeRealRuntime(root, engine) {
  let lastResult = null;
  const layoutEngine = {
    layoutTree(rootNode, ctx) {
      lastResult = engine.layoutTree(rootNode, ctx);
      return lastResult;
    },
    get lastResult() { return lastResult; },
  };
  const records = new Map();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    records.set(node, node.record);
    for (const kid of node.childNodes || node.children || []) walk(kid);
  };
  walk(root);
  const styleOf = (node) => records.get(node) || null;
  const { frames, renderer } = makeFrames();
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: { styleOf, resolveNode: styleOf },
    layoutEngine,
    renderer,
    viewport: { width: 300, height: 200, dpr: 1 },
  });
  return { runtime, frames, layoutEngine };
}

test('M448 runtime + feature-on kernel: scroll-only frames solve in the kernel without reflow and match the JS oracle', (t) => {
  const bytes = loadFeatureBytes();
  if (!bytes) {
    t.skip('sticky-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features sticky-v1');
    return;
  }
  // Production wrapper (engine.mjs) must forward the sticky Map (and its solver
  // facade) by reference to the runtime.
  const engine = createLayoutEngine({ layoutWasmBytes: bytes });
  try {
    const scene = makeRealStickyScene();
    const { runtime, frames, layoutEngine } = makeRealRuntime(scene.root, engine);
    runtime.init({ root: scene.root });
    const first = runtime.renderFrame(16);
    assert.equal(first.rendered, true, first.error || 'first frame failed');
    assert.equal(engine.getStats().layoutPasses, 1);
    assert.ok(layoutEngine.lastResult && layoutEngine.lastResult.sticky instanceof Map);
    const solver = layoutEngine.lastResult.sticky[SOLVER_SYMBOL];
    assert.ok(solver && solver.available === true, 'layout result carries the kernel sticky-v1 solver');
    assert.equal(runtime.getStickyDisplacements(), null, 'no displacement at scroll 0');

    const metaByNode = layoutEngine.lastResult.sticky;
    for (const scrollY of [120, 150, 300]) {
      runtime.setScrollOffsets({ scrollY });
      const res = runtime.renderFrame(32 + scrollY);
      assert.equal(res.rendered, true, res.error || `scroll ${scrollY} frame failed`);
      assert.equal(res.renderOnly, true, 'scroll-only frame is render-only');
      assert.equal(engine.getStats().layoutPasses, 1, 'scroll-only frame must not reflow the kernel');
      const expected = jsOracleTotal(metaByNode, scene.sticky, { scrollX: 0, scrollY }, { w: 300, h: 200 });
      const disp = runtime.getStickyDisplacements();
      assert.ok(disp, `scroll ${scrollY}: displacement table present`);
      assert.equal(disp[COMPOSED_SYMBOL], true, 'kernel-solved table is marked composed');
      assert.ok(
        Math.abs(disp.get(scene.sticky).dy - expected.dy) <= Math.max(1e-3, 1e-5 * Math.abs(expected.dy)),
        `scroll ${scrollY}: kernel dy ${disp.get(scene.sticky).dy} vs JS oracle ${expected.dy}`,
      );
      // Paint: base y=100 + composed dy (single sticky, so own == total).
      const rect = boxRect(frames[frames.length - 1], scene.sticky.nodeId);
      assert.ok(rect, `scroll ${scrollY}: sticky box emitted`);
      assert.ok(Math.abs(rect[1] - (100 + expected.dy)) <= 0.01, `scroll ${scrollY}: sticky paint y ${rect[1]} vs ${100 + expected.dy}`);
      // Base layout box stays unscrolled.
      assert.equal(runtime.getLayoutBox(scene.sticky).y, 100);
    }
  } finally {
    engine.dispose();
  }
});

test('M448 runtime + feature-on kernel: nested sticky composed totals match the JS oracle and paint once', (t) => {
  const bytes = loadFeatureBytes();
  if (!bytes) {
    t.skip('sticky-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features sticky-v1');
    return;
  }
  const engine = createLayoutEngine({ layoutWasmBytes: bytes });
  try {
    const scene = makeRealNestedScene();
    const { runtime, frames, layoutEngine } = makeRealRuntime(scene.root, engine);
    runtime.init({ root: scene.root });
    assert.equal(runtime.renderFrame(16).rendered, true);
    assert.equal(engine.getStats().layoutPasses, 1);
    const metaByNode = layoutEngine.lastResult.sticky;
    for (const scrollY of [200, 400]) {
      runtime.setScrollOffsets({ scrollY });
      assert.equal(runtime.renderFrame(32 + scrollY).rendered, true);
      assert.equal(engine.getStats().layoutPasses, 1, 'no reflow on scroll-only frames');
      const disp = runtime.getStickyDisplacements();
      assert.equal(disp[COMPOSED_SYMBOL], true);
      for (const node of [scene.outerSticky, scene.innerSticky, scene.innerKid]) {
        const expected = jsOracleTotal(metaByNode, node, { scrollX: 0, scrollY }, { w: 300, h: 200 });
        const actual = disp.get(node);
        assert.ok(actual, `scroll ${scrollY}: displacement for node ${node.nodeId}`);
        assert.ok(
          Math.abs(actual.dy - expected.dy) <= Math.max(1e-3, 1e-5 * Math.abs(expected.dy)),
          `scroll ${scrollY} node ${node.nodeId}: kernel dy ${actual.dy} vs JS oracle ${expected.dy}`,
        );
      }
      // Paint: inner total applies once (not ancestor-summed twice).
      const f = frames[frames.length - 1];
      const innerExpected = jsOracleTotal(metaByNode, scene.innerSticky, { scrollX: 0, scrollY }, { w: 300, h: 200 });
      const innerRect = boxRect(f, scene.innerSticky.nodeId);
      assert.ok(innerRect, 'inner sticky box emitted');
      assert.ok(
        Math.abs(innerRect[1] - (50 + innerExpected.dy)) <= 0.01,
        `scroll ${scrollY}: inner paint y ${innerRect[1]} vs ${50 + innerExpected.dy}`,
      );
      assert.equal(runtime.getLayoutBox(scene.innerSticky).y, 50);
    }
  } finally {
    engine.dispose();
  }
});
