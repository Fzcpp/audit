// M448 STICKY-1: rust-layout integration for the `sticky-v1` kernel
// capability. `engine.getStickyCapabilities()` feature-detects the 4 additive
// `air_layout_sticky_*` exports on the resolved layout wasm, and
// `engine.solveStickyDisplacements(rows)` re-solves the per-output-row
// displacement table `[node_row u32, dx f32, dy f32, flags u32]` (composed
// ancestor-or-self totals) without reflowing. A solver facade is attached to
// each layout result's `sticky` Map under
// `Symbol.for('air-layout.sticky-v1-solver')` so the runtime can prefer the
// kernel over its pure-JS oracle.
//
// The committed unified core (dist-v5) links the 4 additive `air_layout_sticky_*`
// exports, so the default binding reports the sticky-v1 capability as available;
// a binding stripped of those exports reports unavailable and
// `solveStickyDisplacements` returns null. The parity matrix below runs against
// the unified core (or AUDIT_LAYOUT_STICKY_V1_WASM when overridden).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createRustLayout,
  RustLayoutError,
  clearDefaultLayoutWasmExports,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';
import {
  computeStickyDisplacement,
  normalizeStickyMeta,
} from '../../src/air-runtime/runtime.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const makeStyle = (spec = {}) => encodeStyleRecordV2(spec);
function el(styleSpec = {}, children = []) {
  const record = makeStyle(styleSpec);
  return { tag: 'DIV', nodeType: 1, children, childNodes: children, record };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(HERE, '..', '..');
const DEFAULT_DIST_WASM = path.join(
  AUDIT_DIR,
  'crates',
  'audit-core',
  'dist-v5',
  'audit_core.wasm',
);
const FEATURE_WASM = process.env.AUDIT_LAYOUT_STICKY_V1_WASM || DEFAULT_DIST_WASM;
const SOLVER_SYMBOL = Symbol.for('air-layout.sticky-v1-solver');

const STICKY_V1_EXPORTS = Object.freeze([
  'air_layout_sticky_set_scroll',
  'air_layout_sticky_disp_count',
  'air_layout_sticky_disp_ptr',
  'air_layout_sticky_disp_stride_u32',
]);

const FLAG_IS_STICKY = 1;
const FLAG_SHIFTED_X = 2;
const FLAG_SHIFTED_Y = 4;
const FLAG_CLAMPED_TOP = 8;
const FLAG_CLAMPED_BOTTOM = 16;
const FLAG_CLAMPED_LEFT = 32;
const FLAG_CLAMPED_RIGHT = 64;

function loadFeatureBytes() {
  if (!existsSync(FEATURE_WASM)) return null;
  return new Uint8Array(readFileSync(FEATURE_WASM));
}

function approxEqual(actual, expected, label) {
  const bound = Math.max(1e-3, 1e-5 * Math.abs(expected));
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= bound,
    `${label}: expected ${expected}, got ${actual} (bound ${bound})`,
  );
}

// ---------------------------------------------------------------------------
// JS f64 oracle: CSS Position 3 sticky solver (mirrors positioning.rs / the
// M423 parity test; also cross-checked against runtime computeStickyDisplacement)
// ---------------------------------------------------------------------------

function solveAxis(staticStart, size, scrollOffset, cbStart, cbSize, viewStart, viewSize, startInset, endInset) {
  if (startInset === null && endInset === null) {
    return { shift: 0, clampedStart: false, clampedEnd: false };
  }
  const start = startInset ?? 0;
  const end = endInset ?? 0;
  const viewportStart = viewStart + scrollOffset;
  const viewportEnd = viewportStart + viewSize;
  const stickyStart = viewportStart + start;
  let stickyEnd = viewportEnd - end;
  if (stickyEnd - stickyStart < size) stickyEnd = stickyStart + size;
  let shift = 0;
  if (startInset !== null && staticStart < stickyStart) shift = stickyStart - staticStart;
  else if (endInset !== null && staticStart + size > stickyEnd) shift = stickyEnd - (staticStart + size);
  let clampedStart = false;
  let clampedEnd = false;
  if (shift > 0) {
    const maxForward = Math.max(0, (cbStart + cbSize) - (staticStart + size));
    if (maxForward < shift) {
      shift = maxForward;
      clampedEnd = true;
    }
  } else if (shift < 0) {
    const maxBackward = Math.min(0, cbStart - staticStart);
    if (shift < maxBackward) {
      shift = maxBackward;
      clampedStart = true;
    }
  }
  return { shift, clampedStart, clampedEnd };
}

function preorderOf(root) {
  const order = [];
  const stack = [{ node: root, parent: null }];
  while (stack.length > 0) {
    const item = stack.pop();
    order.push(item);
    const kids = item.node.children || item.node.childNodes || [];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push({ node: kids[i], parent: item.node });
  }
  return order;
}

// Expected per-row displacement totals + flags for a scene.
// `scrollFor(node)` / `viewFor(node)` default to `scrolls.global` / `views.global`.
function expectedRows(root, stickyMeta, scrolls, views) {
  const order = preorderOf(root);
  const own = new Map();
  for (const { node } of order) {
    const raw = stickyMeta.get(node);
    if (!raw) continue;
    const meta = normalizeStickyMeta(raw);
    const scroll = (scrolls.byNode && scrolls.byNode.get(node)) || scrolls.global;
    const view = (views.byNode && views.byNode.get(node)) || views.global;
    const marginBox = {
      x: meta.box.x - meta.margins.left,
      y: meta.box.y - meta.margins.top,
      w: meta.box.w + meta.margins.left + meta.margins.right,
      h: meta.box.h + meta.margins.top + meta.margins.bottom,
    };
    const cb = meta.cbContentBox || { x: 0, y: 0, w: 300, h: 200 };
    const x = solveAxis(
      marginBox.x, marginBox.w, scroll.scrollX, cb.x, cb.w, 0, view.w,
      meta.insets.left, meta.insets.right,
    );
    const y = solveAxis(
      marginBox.y, marginBox.h, scroll.scrollY, cb.y, cb.h, 0, view.h,
      meta.insets.top, meta.insets.bottom,
    );
    let flags = FLAG_IS_STICKY;
    if (x.shift !== 0) flags |= FLAG_SHIFTED_X;
    if (y.shift !== 0) flags |= FLAG_SHIFTED_Y;
    if (y.clampedStart) flags |= FLAG_CLAMPED_TOP;
    if (y.clampedEnd) flags |= FLAG_CLAMPED_BOTTOM;
    if (x.clampedStart) flags |= FLAG_CLAMPED_LEFT;
    if (x.clampedEnd) flags |= FLAG_CLAMPED_RIGHT;
    own.set(node, { dx: x.shift, dy: y.shift, flags });
  }
  const total = new Map();
  const rows = [];
  for (const { node, parent } of order) {
    const o = own.get(node);
    const p = parent && total.has(parent) ? total.get(parent) : { dx: 0, dy: 0 };
    const composed = { dx: (o ? o.dx : 0) + p.dx, dy: (o ? o.dy : 0) + p.dy };
    total.set(node, composed);
    rows.push({ node, dx: composed.dx, dy: composed.dy, flags: o ? o.flags : 0 });
  }
  return rows;
}

function compareRows(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: row count`);
  for (let i = 0; i < expected.length; i += 1) {
    const a = actual[i];
    const e = expected[i];
    assert.equal(a.nodeRow, i, `${label}: row ${i} nodeRow`);
    assert.equal(a.node, e.node, `${label}: row ${i} node identity`);
    approxEqual(a.dx, e.dx, `${label}: row ${i} dx`);
    approxEqual(a.dy, e.dy, `${label}: row ${i} dy`);
    assert.equal(a.flags, e.flags, `${label}: row ${i} flags`);
  }
}

// ---------------------------------------------------------------------------
// Scenes
// ---------------------------------------------------------------------------

function makeScrollerScene() {
  const lead = el({ width: 300, height: 100 });
  const inner = el({ width: 100, height: 10 });
  const sticky = el({ position: 'sticky', top: 10, width: 100, height: 30 }, [inner]);
  const tail = el({ width: 300, height: 400 });
  const scroller = el({ width: 300, height: 200, overflow: 'auto' }, [lead, sticky, tail]);
  const root = el({ width: 300, height: 200 }, [scroller]);
  return { root, lead, sticky, inner, tail, scroller };
}

function makeNestedScene() {
  const innerKid = el({ width: 100, height: 10 });
  const innerSticky = el({ position: 'sticky', top: 5, width: 100, height: 40 }, [innerKid]);
  const outerSticky = el({ position: 'sticky', top: 0, width: 300, height: 100 }, [innerSticky]);
  const lead = el({ width: 300, height: 50 });
  const tail = el({ width: 300, height: 600 });
  const scroller = el({ width: 300, height: 200, overflow: 'auto' }, [lead, outerSticky, tail]);
  const root = el({ width: 300, height: 200 }, [scroller]);
  return { root, lead, outerSticky, innerSticky, innerKid, tail, scroller };
}

function makeClampScene() {
  // root 300x200 -> scroller 300x200 (CB content 300x150) -> lead 150 + sticky top:0 h:30
  const lead = el({ width: 300, height: 150 });
  const sticky = el({ position: 'sticky', top: 0, width: 100, height: 30 });
  const scroller = el({ width: 300, height: 200, overflow: 'auto' }, [lead, sticky]);
  const root = el({ width: 300, height: 200 }, [scroller]);
  return { root, lead, sticky, scroller };
}

function layoutWith(engine, root, viewport) {
  return engine.layoutTree(root, {
    getStyleRecordV2: (node) => node.record,
    viewport,
  });
}

function snapshotBoxes(result) {
  const out = [];
  for (const [node, box] of result.nodes) {
    out.push([node, box.x, box.y, box.w, box.h, box.contentX, box.contentY, box.contentW, box.contentH]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Feature-off default dist
// ---------------------------------------------------------------------------

test('M448 rust-layout default dist: unified core exposes sticky-v1; a binding without the sticky exports reports unavailable and returns null', () => {
  const bytes = new Uint8Array(readFileSync(DEFAULT_DIST_WASM));
  const engine = createRustLayout({ layoutWasmBytes: bytes });
  try {
    const caps = engine.getCapabilities();
    assert.deepEqual(Object.keys(caps).sort(), ['engine', 'source', 'wasm']);
    assert.equal(caps.wasm.available, true);

    const stickyCaps = engine.getStickyCapabilities();
    assert.equal(stickyCaps.available, true, 'unified core exposes the sticky-v1 exports');
    assert.equal(stickyCaps.strideU32, 4);
    assert.deepEqual(stickyCaps.missing, []);
    assert.equal(stickyCaps.reason, null);
    assert.equal(stickyCaps.layoutBindingAvailable, true);

    const scene = makeScrollerScene();
    const result = layoutWith(engine, scene.root, { width: 300, height: 200 });
    assert.equal(result.sticky instanceof Map, true);
    assert.equal(result.sticky.size, 1, 'sticky side band emitted');
    const solver = result.sticky[SOLVER_SYMBOL];
    assert.ok(solver && solver.available === true, 'solver facade attached to the sticky Map');
    const solved = engine.solveStickyDisplacements(new Map([[scene.sticky, { scrollX: 0, scrollY: 100, viewW: 300, viewH: 200 }]]));
    assert.ok(solved && solved.rows.length > 0, 'unified-core sticky solver returns rows');
  } finally {
    engine.dispose();
  }

  // Binding stripped of the 4 additive exports: fail-soft unavailable + null solve.
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const stripped = {};
  for (const key of Object.keys(instance.exports)) {
    if (!STICKY_V1_EXPORTS.includes(key)) stripped[key] = instance.exports[key];
  }
  const engineNoSticky = createRustLayout({ layoutExports: { exports: stripped, memory: instance.exports.memory } });
  try {
    const stickyCaps = engineNoSticky.getStickyCapabilities();
    assert.equal(stickyCaps.available, false);
    assert.equal(stickyCaps.strideU32, null);
    assert.equal(stickyCaps.reason, 'missing-exports');
    assert.equal(stickyCaps.layoutBindingAvailable, true);
    assert.deepEqual(stickyCaps.missing, STICKY_V1_EXPORTS);
    const scene = makeScrollerScene();
    const result = layoutWith(engineNoSticky, scene.root, { width: 300, height: 200 });
    assert.equal(result.sticky.size, 1, 'sticky side band still emitted without the kernel solver');
    assert.equal(result.sticky[SOLVER_SYMBOL], undefined, 'no solver facade without sticky exports');
    assert.equal(engineNoSticky.solveStickyDisplacements(new Map([[scene.sticky, { scrollX: 0, scrollY: 100, viewW: 300, viewH: 200 }]])), null);
  } finally {
    engineNoSticky.dispose();
  }
});

test('M448 rust-layout without wasm: getStickyCapabilities reports wasm-unavailable and solve returns null', () => {
  const defaultBytes = new Uint8Array(readFileSync(DEFAULT_DIST_WASM));
  clearDefaultLayoutWasmExports();
  const engine = createRustLayout();
  try {
    const stickyCaps = engine.getStickyCapabilities();
    assert.equal(stickyCaps.available, false);
    assert.equal(stickyCaps.strideU32, null);
    assert.equal(stickyCaps.reason, 'wasm-unavailable');
    assert.deepEqual(stickyCaps.missing, STICKY_V1_EXPORTS);
    assert.equal(stickyCaps.error, null);
    assert.equal(engine.solveStickyDisplacements(), null);
  } finally {
    engine.dispose();
    setDefaultLayoutWasmSource(defaultBytes);
  }
});

// ---------------------------------------------------------------------------
// Feature-on sticky-v1 artifact (optional; skipped when not built)
// ---------------------------------------------------------------------------

test('M448 sticky-v1 feature wasm: capability detection and solver facade on layout results', (t) => {
  const bytes = loadFeatureBytes();
  if (!bytes) {
    t.skip('sticky-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features sticky-v1');
    return;
  }
  const engine = createRustLayout({ layoutWasmBytes: bytes });
  try {
    const stickyCaps = engine.getStickyCapabilities();
    assert.equal(stickyCaps.available, true);
    assert.equal(stickyCaps.strideU32, 4);
    assert.deepEqual(stickyCaps.missing, []);
    assert.equal(stickyCaps.reason, null);
    assert.equal(stickyCaps.layoutBindingAvailable, true);

    const scene = makeScrollerScene();
    const result = layoutWith(engine, scene.root, { width: 300, height: 200 });
    assert.equal(result.sticky.size, 1);
    const solver = result.sticky[SOLVER_SYMBOL];
    assert.ok(solver && solver.available === true, 'solver facade attached to the sticky Map');
    assert.equal(solver.strideU32, 4);
    assert.equal(typeof solver.solve, 'function');
    // Non-enumerable: the sticky Map stays a plain Map for consumers/scans.
    assert.equal(Object.keys(result.sticky).length, 0);
    assert.equal(Object.getOwnPropertySymbols(result.sticky).includes(SOLVER_SYMBOL), true);
    assert.equal(Object.getOwnPropertyDescriptor(result.sticky, SOLVER_SYMBOL).enumerable, false);

    // No overrides: the kernel table matches the JS oracle at header scroll/viewport.
    const expected = expectedRows(
      scene.root,
      result.sticky,
      { global: { scrollX: 0, scrollY: 0 } },
      { global: { w: 300, h: 200 } },
    );
    const decoded = engine.solveStickyDisplacements();
    assert.equal(decoded.strideU32, 4);
    compareRows(decoded.rows, expected, 'header solve');
    assert.equal(decoded.byNode.get(scene.sticky).flags, FLAG_IS_STICKY);
    assert.equal(decoded.byNode.has(scene.lead), true);
  } finally {
    engine.dispose();
  }
});

test('M448 sticky-v1 solver matches the JS oracle across scroll/viewport overrides and never reflows', (t) => {
  const bytes = loadFeatureBytes();
  if (!bytes) {
    t.skip('sticky-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features sticky-v1');
    return;
  }
  const engine = createRustLayout({ layoutWasmBytes: bytes });
  try {
    const scene = makeScrollerScene();
    const result = layoutWith(engine, scene.root, { width: 300, height: 200, scrollX: 0, scrollY: 20 });
    const boxesBefore = snapshotBoxes(result);
    const statsBefore = engine.getStats().layoutPasses;

    const cases = [
      { label: 'scroll 0', scroll: { scrollX: 0, scrollY: 0 }, view: { w: 300, h: 200 } },
      { label: 'scroll 20', scroll: { scrollX: 0, scrollY: 20 }, view: { w: 300, h: 200 } },
      { label: 'scroll 100', scroll: { scrollX: 0, scrollY: 100 }, view: { w: 300, h: 200 } },
      { label: 'scroll 500 (CB clamp)', scroll: { scrollX: 0, scrollY: 500 }, view: { w: 300, h: 200 } },
      { label: 'horizontal scroll', scroll: { scrollX: 40, scrollY: 0 }, view: { w: 300, h: 200 } },
    ];
    for (const entry of cases) {
      const rowsMap = new Map([[scene.sticky, {
        scrollX: entry.scroll.scrollX,
        scrollY: entry.scroll.scrollY,
        viewW: entry.view.w,
        viewH: entry.view.h,
      }]]);
      const decoded = engine.solveStickyDisplacements(rowsMap);
      const expected = expectedRows(
        scene.root,
        result.sticky,
        { global: entry.scroll },
        { global: entry.view },
      );
      compareRows(decoded.rows, expected, entry.label);

      // Cross-check the JS fallback oracle (`computeStickyDisplacement`) on the
      // sticky node's own displacement.
      const meta = normalizeStickyMeta(result.sticky.get(scene.sticky));
      const own = computeStickyDisplacement(meta, entry.scroll, entry.view);
      const kernelOwn = decoded.byNode.get(scene.sticky);
      approxEqual(kernelOwn.dx, own.dx, `${entry.label}: own dx vs runtime oracle`);
      approxEqual(kernelOwn.dy, own.dy, `${entry.label}: own dy vs runtime oracle`);
    }

    // Array form indexed by input row produces the same table.
    const preorder = preorderOf(scene.root).map((item) => item.node);
    const stickyRow = preorder.indexOf(scene.sticky);
    const list = new Array(preorder.length).fill(null);
    list[stickyRow] = { scrollX: 0, scrollY: 100, viewW: 300, viewH: 200 };
    const fromList = engine.solveStickyDisplacements(list);
    const fromMap = engine.solveStickyDisplacements(new Map([[scene.sticky, {
      scrollX: 0, scrollY: 100, viewW: 300, viewH: 200,
    }]]));
    compareRows(
      fromList.rows,
      expectedRows(scene.root, result.sticky, { global: { scrollX: 0, scrollY: 100 } }, { global: { w: 300, h: 200 } }),
      'array form',
    );
    assert.equal(fromList.rows[stickyRow].dy, fromMap.rows[stickyRow].dy);

    // Clear overrides: row_count == 0 restores the last layout header scroll/viewport.
    const cleared = engine.solveStickyDisplacements(null);
    compareRows(
      cleared.rows,
      expectedRows(scene.root, result.sticky, { global: { scrollX: 0, scrollY: 20 } }, { global: { w: 300, h: 200 } }),
      'cleared overrides',
    );

    // Scroll-only solves never reflow: output boxes and layoutPasses are unchanged.
    assert.deepEqual(snapshotBoxes(result), boxesBefore, 'layout boxes unchanged by sticky solves');
    assert.equal(engine.getStats().layoutPasses, statsBefore, 'layoutPasses unchanged by sticky solves');
  } finally {
    engine.dispose();
  }
});

test('M448 sticky-v1 solver composes nested sticky totals and reports clamp flags', (t) => {
  const bytes = loadFeatureBytes();
  if (!bytes) {
    t.skip('sticky-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features sticky-v1');
    return;
  }
  const engine = createRustLayout({ layoutWasmBytes: bytes });
  try {
    const nested = makeNestedScene();
    const result = layoutWith(engine, nested.root, { width: 300, height: 200, scrollY: 0 });
    for (const scrollY of [0, 200, 400]) {
      const rows = new Map([
        [nested.outerSticky, { scrollX: 0, scrollY, viewW: 300, viewH: 200 }],
        [nested.innerSticky, { scrollX: 0, scrollY, viewW: 300, viewH: 200 }],
      ]);
      const decoded = engine.solveStickyDisplacements(rows);
      const expected = expectedRows(
        nested.root,
        result.sticky,
        { global: { scrollX: 0, scrollY } },
        { global: { w: 300, h: 200 } },
      );
      compareRows(decoded.rows, expected, `nested scrollY=${scrollY}`);
      const innerRow = decoded.byNode.get(nested.innerSticky);
      const outerRow = decoded.byNode.get(nested.outerSticky);
      assert.ok(innerRow.dy >= outerRow.dy, 'inner total composes the outer displacement');
      assert.equal(decoded.byNode.has(nested.innerKid), true, 'plain descendants inherit totals');
    }

    // CB-clamped bottom scene: the clamp flag lands on the sticky row.
    const clampScene = makeClampScene();
    const clampResult = layoutWith(engine, clampScene.root, { width: 300, height: 200, scrollY: 0 });
    const clampRows = engine.solveStickyDisplacements(new Map([[clampScene.sticky, {
      scrollX: 0, scrollY: 200, viewW: 300, viewH: 200,
    }]]));
    const expectedClamp = expectedRows(
      clampScene.root,
      clampResult.sticky,
      { global: { scrollX: 0, scrollY: 200 } },
      { global: { w: 300, h: 200 } },
    );
    compareRows(clampRows.rows, expectedClamp, 'cb clamp');
    const clamped = clampRows.byNode.get(clampScene.sticky);
    assert.equal((clamped.flags & FLAG_CLAMPED_BOTTOM) !== 0, true, 'bottom clamp flag set');
    assert.equal((clamped.flags & FLAG_SHIFTED_Y) !== 0, true, 'shifted-y flag set');
  } finally {
    engine.dispose();
  }
});

test('M448 sticky-v1 solver rejects malformed rows and leaves the layout untouched', (t) => {
  const bytes = loadFeatureBytes();
  if (!bytes) {
    t.skip('sticky-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features sticky-v1');
    return;
  }
  const engine = createRustLayout({ layoutWasmBytes: bytes });
  try {
    const scene = makeScrollerScene();
    const result = layoutWith(engine, scene.root, { width: 300, height: 200 });
    const boxesBefore = snapshotBoxes(result);
    const statsBefore = engine.getStats().layoutPasses;
    const good = engine.solveStickyDisplacements(new Map([[scene.sticky, {
      scrollX: 0, scrollY: 100, viewW: 300, viewH: 200,
    }]]));
    assert.equal(good.rows.length, preorderOf(scene.root).length);

    for (const [label, entry] of [
      ['NaN scroll', { scrollX: NaN, scrollY: 0, viewW: 300, viewH: 200 }],
      ['infinite scroll', { scrollX: 0, scrollY: Infinity, viewW: 300, viewH: 200 }],
      ['negative viewport', { scrollX: 0, scrollY: 0, viewW: -1, viewH: 200 }],
    ]) {
      assert.throws(
        () => engine.solveStickyDisplacements(new Map([[scene.sticky, entry]])),
        (error) => error instanceof RustLayoutError
          && error.code === 'AIR_LAYOUT_INVALID_RECORD'
          && error.details.status === 36,
        label,
      );
    }

    assert.throws(
      () => engine.solveStickyDisplacements('not-a-row-table'),
      (error) => error instanceof RustLayoutError && error.code === 'AIR_LAYOUT_STICKY_ROWS_INVALID',
    );

    // No failed call reflowed or mutated layout output; a valid solve still works.
    assert.deepEqual(snapshotBoxes(result), boxesBefore, 'layout boxes unchanged after rejected solves');
    assert.equal(engine.getStats().layoutPasses, statsBefore, 'layoutPasses unchanged after rejected solves');
    const after = engine.solveStickyDisplacements(new Map([[scene.sticky, {
      scrollX: 0, scrollY: 100, viewW: 300, viewH: 200,
    }]]));
    assert.deepEqual(
      after.rows.map((row) => [row.nodeRow, row.dx, row.dy, row.flags]),
      good.rows.map((row) => [row.nodeRow, row.dx, row.dy, row.flags]),
      'valid solve after rejections reproduces the same table',
    );
  } finally {
    engine.dispose();
  }
});
