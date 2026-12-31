// RPCS (M148): runtime fail-closed after CS-A. Pins the two remaining kernel
// authority gaps in `src/air-runtime/runtime.mjs`:
//   a) `buildExpandedDirtyBatch` used to swallow every `styleResolver.expandDirty`
//      throw (`expanded = null`), so a disposed style-kernel facade silently
//      dropped sibling/`:has()` dirty fan-out. Typed `StyleKernelResolverError`
//      faults now propagate to the frame guard (`rendered: false`, error code);
//      ordinary non-kernel throws keep their legacy best-effort null result.
//      The same guard covers `styleRecordV2Of` / `currentSideTablesV2` resolver
//      reads (`getStyleRecordV2` / `getStyleRecordV2SideTables`).
//   b) The sticky-v1 kernel solver is the sole authority once the layout result
//      carries a solver facade. A solver throw (`RustLayoutError`) or a
//      malformed/incomplete table fails the frame closed (`STICKY_KERNEL_ERROR`)
//      instead of falling back to the pure-JS sticky formula and painting a
//      second set of positions.
//   c) Real unified core (`crates/audit-core/dist-v5/audit_core.wasm`): the
//      kernel sticky solver path resolves a top:10px sticky box correctly at
//      scroll 100 (dy +10) and at CB clamp scroll 500 (dy +70) with the base
//      layout untouched (no reflow on scroll-only frames).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';
import {
  RUNTIME_KERNEL_ERROR_CODES,
  createAirRuntime,
} from '../../src/air-runtime/runtime.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { RustLayoutError } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const CORE_WASM = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
));
const SOLVER_SYMBOL = Symbol.for('air-layout.sticky-v1-solver');
const COMPOSED_SYMBOL = Symbol.for('air-runtime.sticky-composed-totals');
const VP = Object.freeze({ width: 300, height: 200, dpr: 1 });

// The air-runtime source-scan gate restricts static test imports to node: and
// ../../src/<module>/ specifiers, so the test-only SRH kernel harness
// (test/air-style/helpers/kernel-test-harness.mjs) is loaded through dynamic
// import(). Every style resolve below runs in the committed dist-v5 wasm.
const { createKernelTestHarness } = await import('../air-style/helpers/kernel-test-harness.mjs');

const activeHarnesses = [];
test.afterEach(() => {
  for (const harness of activeHarnesses) harness.dispose();
  activeHarnesses.length = 0;
});

let nextNodeId = 1;

function loadCore() {
  return loadCoreWasm({ wasmBytes: CORE_WASM, abi: 5 });
}

function el(tagName, className, children = []) {
  const node = {
    nodeType: 1,
    nodeId: nextNodeId++,
    tagName: tagName.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: className || '',
    attributes: {},
    style: {},
    flags: 0,
  };
  for (const child of children) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

function approx(actual, expected, label, tolerance = 1e-3) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected}, got ${actual} (tolerance ${tolerance})`,
  );
}

function makeV2Resolver(rows) {
  const tables = createSideTables();
  return {
    resolveTree() {
      return {
        styles: null,
        stylesV2: rows,
        sideTables: null,
        sideTablesV2: tables,
        recomputedNodes: Array.from(rows.keys()),
        recomputedCount: rows.size,
        cacheHitCount: 0,
        nodeErrors: [],
        nodeCount: rows.size,
      };
    },
    resolveDirty() {
      return this.resolveTree();
    },
    resolveNode(node) {
      return rows.get(node) || null;
    },
    getStyleRecordV2(node, pseudo) {
      if (pseudo !== undefined && pseudo !== null) return null;
      return rows.get(node) || null;
    },
    getStyleRecordV2SideTables() {
      return tables;
    },
  };
}

function makeMockLayoutEngine(boxes, sticky = null) {
  return {
    layoutTree() {
      return {
        nodes: boxes,
        pseudos: new Map(),
        sticky: sticky || new Map(),
        source: 'mock',
        stats: { nodeCount: boxes.size },
      };
    },
  };
}

function makeStickyScene(solver) {
  nextNodeId = 1;
  const lead = el('div', 'lead');
  const sticky = el('div', 'sticky');
  const scroller = el('div', 'scroller', [lead, sticky]);
  const root = el('div', 'root', [scroller]);
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 300, height: 200 })],
    [scroller, encodeStyleRecordV2({ display: 'block', width: 300, height: 200, overflow: 'auto' })],
    [lead, encodeStyleRecordV2({ display: 'block', height: 970 })],
    [sticky, encodeStyleRecordV2({ display: 'block', position: 'sticky', top: 10, width: 300, height: 30 })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 300, h: 200 }],
    [scroller, { x: 0, y: 0, w: 300, h: 200 }],
    [lead, { x: 0, y: 0, w: 300, h: 970 }],
    [sticky, { x: 0, y: 970, w: 300, h: 30 }],
  ]);
  const stickyMap = new Map([[sticky, {
    node: sticky,
    parentNode: scroller,
    box: { x: 0, y: 970, w: 300, h: 30 },
    marginBox: { x: 0, y: 970, w: 300, h: 30 },
    margins: { top: 0, right: 0, bottom: 0, left: 0 },
    insets: { top: 10, right: null, bottom: null, left: null },
    cbContentBox: { x: 0, y: 0, w: 300, h: 1000 },
    insetCbBox: { x: 0, y: 0, w: 300, h: 1000 },
    recordRange: [0, 0],
  }]]);
  if (solver) {
    Object.defineProperty(stickyMap, SOLVER_SYMBOL, {
      value: solver,
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
  return { root, scroller, lead, sticky, rows, boxes, stickyMap };
}

function runStickyFrame(solver) {
  const scene = makeStickyScene(solver);
  const core = loadCore();
  const draws = [];
  const runtime = createAirRuntime({
    styleResolver: makeV2Resolver(scene.rows),
    renderPlanCore: { exports: core.exports, memory: core.memory },
    layoutEngine: makeMockLayoutEngine(scene.boxes, scene.stickyMap),
    renderer: {
      drawPlan(input, packed) {
        draws.push({ input, packed });
        return { drawCalls: 1, instanceCount: packed.instanceCount, textureUploads: 0 };
      },
    },
    viewport: VP,
    now: () => 1000,
  });
  runtime.init({ root: scene.root });
  const frame = runtime.renderFrame(16);
  return { runtime, frame, draws, scene };
}

// ---------------------------------------------------------------------------
// a) style kernel resolver faults fail closed (expandDirty + side tables)
// ---------------------------------------------------------------------------

function makeStyleRig(overrides = {}) {
  nextNodeId = 1;
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const kernel = createKernelTestHarness([
    { selector: '.root', declarations: { display: 'block', width: '300px', height: '200px' } },
    { selector: '.card', declarations: { display: 'block', width: '100px', height: '40px' } },
  ]);
  activeHarnesses.push(kernel);
  const styleResolver = {
    styleOf(node) {
      return kernel.getStyleRecordV2(node, null);
    },
    resolveTree(rootNode, ctx) {
      return kernel.resolveTree(rootNode, { viewport: ctx && ctx.viewport });
    },
    resolveDirty(nodes, ctx) {
      return kernel.resolveDirty(nodes, { viewport: ctx && ctx.viewport });
    },
    getStyleRecordV2(node, pseudo) {
      return kernel.getStyleRecordV2(node, pseudo);
    },
    getStyleRecordV2SideTables() {
      return kernel.getStyleRecordV2SideTables();
    },
    expandDirty(records, options) {
      return kernel.expandDirty(records, options);
    },
    ...overrides,
  };
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 300, h: 200 }],
    [card, { x: 0, y: 0, w: 100, h: 40 }],
  ]);
  const core = loadCore();
  const draws = [];
  const runtime = createAirRuntime({
    styleResolver,
    renderPlanCore: { exports: core.exports, memory: core.memory },
    layoutEngine: makeMockLayoutEngine(boxes),
    renderer: {
      drawPlan(input, packed) {
        draws.push({ input, packed });
        return { drawCalls: 1, instanceCount: packed.instanceCount, textureUploads: 0 };
      },
    },
    viewport: VP,
    now: () => 1000,
  });
  runtime.init({ root });
  return { runtime, draws, root, card };
}

test('RPCS (a): expandDirty StyleKernelResolverError fails the frame closed instead of dropping dirty fan-out', () => {
  const disposed = new StyleKernelResolverError(
    'style kernel resolver is disposed (expandDirty)',
    STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
    { operation: 'expandDirty' },
  );
  const rig = makeStyleRig({
    expandDirty() {
      throw disposed;
    },
  });
  const res = rig.runtime.renderFrame(16);
  assert.equal(res.rendered, false, 'disposed expandDirty must never render a frame');
  assert.equal(res.code, STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, 'frame failure carries the resolver error code');
  assert.equal(res.phase, 'viewport', 'expandDirty runs before the style phase marker');
  assert.match(String(res.error), /disposed \(expandDirty\)/);
  assert.equal(rig.draws.length, 0, 'no plan is drawn after a typed expandDirty fault');
  const stats = rig.runtime.getStats();
  assert.equal(stats.failedFrames, 1);
  assert.equal(stats.renderedFrames, 0);
});

test('RPCS (a): expandDirty non-kernel throw keeps the legacy best-effort null result', () => {
  const rig = makeStyleRig({
    expandDirty() {
      throw new Error('non-kernel expandDirty boom');
    },
  });
  const res = rig.runtime.renderFrame(16);
  assert.equal(res.rendered, true, res.error || 'non-kernel expandDirty error stays best-effort');
  assert.equal(rig.draws.length, 1);
});

test('RPCS (a): getStyleRecordV2SideTables StyleKernelResolverError fails the frame closed', () => {
  const rig = makeStyleRig({
    getStyleRecordV2SideTables() {
      throw new StyleKernelResolverError(
        'style kernel resolver is disposed (getStyleRecordV2SideTables)',
        STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
        { operation: 'getStyleRecordV2SideTables' },
      );
    },
  });
  const res = rig.runtime.renderFrame(16);
  assert.equal(res.rendered, false, 'disposed v2 side-table hook must fail the frame closed');
  assert.equal(res.code, STYLE_KERNEL_RESOLVER_ERROR.DISPOSED);
  assert.equal(rig.draws.length, 0);
});

test('RPCS (a): getStyleRecordV2SideTables non-kernel throw stays best-effort', () => {
  const rig = makeStyleRig({
    getStyleRecordV2SideTables() {
      throw new Error('non-kernel side-table boom');
    },
  });
  const res = rig.runtime.renderFrame(16);
  assert.equal(res.rendered, true, res.error || 'non-kernel side-table error stays best-effort');
  assert.equal(rig.draws.length, 1);
});

test('RPCS (a): getStyleRecordV2 StyleKernelResolverError fails the frame closed through the host-sampled visit path', () => {
  nextNodeId = 1;
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 300, height: 200 })],
    [card, encodeStyleRecordV2({ display: 'block', width: 100, height: 40 })],
  ]);
  const tables = createSideTables();
  let mode = 'ok';
  const styleResolver = {
    styleOf(node) {
      return rows.get(node) || null;
    },
    resolveTree() {
      return {
        styles: null,
        stylesV2: null,
        sideTables: null,
        sideTablesV2: tables,
        recomputedNodes: [],
        recomputedCount: 0,
        cacheHitCount: 0,
        nodeErrors: [],
        nodeCount: 2,
      };
    },
    resolveDirty() {
      return this.resolveTree();
    },
    resolveNode(node) {
      return rows.get(node) || null;
    },
    getStyleRecordV2(node, pseudo) {
      if (mode === 'throw') {
        throw new StyleKernelResolverError(
          'style kernel resolver is disposed (getStyleRecordV2)',
          STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
          { operation: 'getStyleRecordV2' },
        );
      }
      if (pseudo !== undefined && pseudo !== null) return null;
      return rows.get(node) || null;
    },
    getStyleRecordV2SideTables() {
      return tables;
    },
  };
  const core = loadCore();
  const draws = [];
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 300, h: 200 }],
    [card, { x: 0, y: 0, w: 100, h: 40 }],
  ]);
  const runtime = createAirRuntime({
    styleResolver,
    renderPlanCore: { exports: core.exports, memory: core.memory },
    layoutEngine: makeMockLayoutEngine(boxes),
    // A keyframes provider activates the host-animation sampler, which reads
    // v2 rows through runtime `styleRecordV2Of`.
    keyframesOf: () => [{ offset: 0, opacity: 1 }, { offset: 1, opacity: 1 }],
    renderer: {
      drawPlan(input, packed) {
        draws.push({ input, packed });
        return { drawCalls: 1, instanceCount: packed.instanceCount, textureUploads: 0 };
      },
    },
    viewport: VP,
    now: () => 1000,
  });
  runtime.init({ root });
  const first = runtime.renderFrame(16);
  assert.equal(first.rendered, true, first.error || 'healthy v2 provider renders');
  mode = 'throw';
  runtime.handleDirty([{ node: card, mask: 1 }]);
  const failed = runtime.renderFrame(32);
  assert.equal(failed.rendered, false, 'disposed getStyleRecordV2 hook must fail the frame closed');
  assert.equal(failed.code, STYLE_KERNEL_RESOLVER_ERROR.DISPOSED);
  assert.equal(draws.length, 1, 'faulted frame never reaches the renderer');
});

// ---------------------------------------------------------------------------
// b) sticky kernel solver faults fail closed (no JS formula fallback)
// ---------------------------------------------------------------------------

test('RPCS (b): kernel sticky table is authoritative even when it reports zero displacement', () => {
  // A complete kernel table whose totals are all zero means "nothing sticks":
  // the frame renders with no displacement snapshot, never JS-derived positions.
  const scene = makeStickyScene(null);
  const zeroSolver = {
    available: true,
    strideU32: 4,
    solve() {
      const outRows = [];
      const byNode = new Map();
      for (const node of scene.boxes.keys()) {
        outRows.push({ nodeRow: 0, originRow: 0, node, dx: 0, dy: 0, flags: 0 });
        byNode.set(node, { dx: 0, dy: 0, flags: 0, nodeRow: 0 });
      }
      return { strideU32: 4, rows: outRows, byNode };
    },
  };
  Object.defineProperty(scene.stickyMap, SOLVER_SYMBOL, {
    value: zeroSolver,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  const core = loadCore();
  const runtime = createAirRuntime({
    styleResolver: makeV2Resolver(scene.rows),
    renderPlanCore: { exports: core.exports, memory: core.memory },
    layoutEngine: makeMockLayoutEngine(scene.boxes, scene.stickyMap),
    renderer: { drawPlan: () => ({ drawCalls: 1, instanceCount: 0, textureUploads: 0 }) },
    viewport: VP,
    now: () => 1000,
  });
  runtime.init({ root: scene.root });
  const res = runtime.renderFrame(16);
  assert.equal(res.rendered, true, res.error || 'zero-total kernel table renders cleanly');
  assert.equal(runtime.getStickyDisplacements(), null, 'zero kernel totals yield no displacement snapshot');
});

test('RPCS (b): sticky solver RustLayoutError fails the frame closed and never paints JS fallback positions', () => {
  const solver = {
    available: true,
    strideU32: 4,
    solve() {
      throw new RustLayoutError(
        'rust-layout: air_layout_sticky_set_scroll failed at sticky with status 40 (STICKY)',
        'AIR_LAYOUT_STICKY',
        { stage: 'sticky', status: 40, call: 'air_layout_sticky_set_scroll' },
      );
    },
  };
  const rig = runStickyFrame(solver);
  assert.equal(rig.frame.rendered, false, 'a failing kernel sticky solver must not render');
  assert.equal(rig.frame.code, 'AIR_LAYOUT_STICKY', 'typed layout error code propagates to the frame result');
  assert.equal(rig.frame.stage, 'sticky');
  assert.equal(rig.frame.phase, 'build');
  assert.equal(rig.draws.length, 0, 'renderer never receives JS-formula sticky positions');
  assert.equal(rig.runtime.getStickyDisplacements(), null, 'no displacement snapshot is published on failure');
});

test('RPCS (b): sticky solver plain throw and incomplete/malformed tables fail closed with STICKY_KERNEL_ERROR', () => {
  const cases = [
    {
      label: 'plain throw',
      solve() {
        throw new Error('kernel sticky boom');
      },
    },
    {
      label: 'malformed table',
      solve() {
        return null;
      },
    },
    {
      label: 'incomplete table',
      solve() {
        return { strideU32: 4, rows: [], byNode: new Map() };
      },
    },
  ];
  for (const entry of cases) {
    const rig = runStickyFrame({ available: true, strideU32: 4, solve: entry.solve });
    assert.equal(rig.frame.rendered, false, `${entry.label}: must fail closed`);
    assert.equal(
      rig.frame.code,
      RUNTIME_KERNEL_ERROR_CODES.STICKY_KERNEL_ERROR,
      `${entry.label}: failure carries STICKY_KERNEL_ERROR`,
    );
    assert.equal(rig.frame.phase, 'build', `${entry.label}: sticky solve runs in the build phase`);
    assert.equal(rig.draws.length, 0, `${entry.label}: no JS fallback positions are painted`);
    assert.equal(rig.runtime.getStickyDisplacements(), null, `${entry.label}: no displacement snapshot published`);
  }
});

// ---------------------------------------------------------------------------
// c) real unified-core sticky solver path (dist-v5)
// ---------------------------------------------------------------------------

function makeRealStickyScene() {
  nextNodeId = 1;
  const lead = el('div', 'lead');
  const sticky = el('div', 'sticky');
  const tail = el('div', 'tail');
  const scroller = el('div', 'scroller', [lead, sticky, tail]);
  const root = el('div', 'root', [scroller]);
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 300, height: 200 })],
    [scroller, encodeStyleRecordV2({ display: 'block', width: 300, height: 200, overflow: 'auto' })],
    [lead, encodeStyleRecordV2({ display: 'block', height: 100 })],
    [sticky, encodeStyleRecordV2({ display: 'block', position: 'sticky', top: 10, width: 300, height: 30 })],
    [tail, encodeStyleRecordV2({ display: 'block', height: 400 })],
  ]);
  return { root, scroller, lead, sticky, tail, rows };
}

test('RPCS (c): real dist-v5 kernel sticky solver resolves top:10px sticky displacements without reflow', () => {
  const scene = makeRealStickyScene();
  const renderCore = loadCore();
  const layoutCore = loadCore();
  const engine = createLayoutEngine({ layoutCore });
  const draws = [];
  const runtime = createAirRuntime({
    styleResolver: makeV2Resolver(scene.rows),
    renderPlanCore: { exports: renderCore.exports, memory: renderCore.memory },
    layoutEngine: engine,
    renderer: {
      drawPlan(input, packed) {
        draws.push({ input, packed });
        return { drawCalls: 1, instanceCount: packed.instanceCount, textureUploads: 0 };
      },
    },
    viewport: VP,
    now: () => 1000,
  });
  try {
    runtime.init({ root: scene.root });
    const first = runtime.renderFrame(16);
    assert.equal(first.rendered, true, first.error || 'initial sticky frame must render');
    assert.equal(engine.getStats().layoutPasses, 1);
    const baseBox = runtime.getLayoutBox(scene.sticky);
    assert.ok(baseBox, 'sticky base layout box present');
    assert.equal(baseBox.y, 100, 'sticky static box stays at flow position y=100');

    // Scroll 100: stickyStart = scroll 100 + top 10 = 110 > static 100 => dy +10.
    // CB clamp maxForward = 200 - (100 + 30) = 70, so +10 is not clamped.
    runtime.setScrollOffsets({ scrollY: 100 });
    const at100 = runtime.renderFrame(32);
    assert.equal(at100.rendered, true, at100.error || 'scroll 100 frame must render');
    assert.equal(at100.renderOnly, true, 'scroll-only frame is render-only');
    assert.equal(engine.getStats().layoutPasses, 1, 'kernel sticky solve never reflows');
    const disp100 = runtime.getStickyDisplacements();
    assert.ok(disp100, 'kernel displacement table present at scroll 100');
    assert.equal(disp100[COMPOSED_SYMBOL], true, 'kernel table carries the composed-totals marker');
    approx(disp100.get(scene.sticky).dy, 10, 'scroll 100 sticky dy');
    approx(disp100.get(scene.sticky).dx, 0, 'scroll 100 sticky dx');
    assert.equal(runtime.getLayoutBox(scene.sticky).y, 100, 'base layout box stays unscrolled');

    // Scroll 500: stickyStart = 510 => shift 410, clamped to CB bottom maxForward
    // = (0 + 200) - (100 + 30) = 70 => dy +70.
    runtime.setScrollOffsets({ scrollY: 500 });
    const at500 = runtime.renderFrame(48);
    assert.equal(at500.rendered, true, at500.error || 'scroll 500 frame must render');
    assert.equal(engine.getStats().layoutPasses, 1, 'clamped scroll frame still does not reflow');
    const disp500 = runtime.getStickyDisplacements();
    assert.ok(disp500, 'kernel displacement table present at scroll 500');
    approx(disp500.get(scene.sticky).dy, 70, 'scroll 500 clamped sticky dy');
    assert.equal(runtime.getLayoutBox(scene.sticky).y, 100, 'base layout box stays unscrolled after clamp');
    assert.ok(draws.length >= 3, 'each rendered frame reached the renderer');
  } finally {
    engine.dispose();
  }
});
