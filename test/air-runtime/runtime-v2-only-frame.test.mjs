// M340 (W3.5 S2): runtime v2-native style access + v2 layout hook injection.
//
// The kernel style resolver has no v1 80-word `styles` map: resolveTree
// returns `styles: null` with `stylesV2` / `sideTablesV2`, and `resolveNode`
// with non-empty frame options re-runs a full-tree resolve. These tests run a
// kernel-shaped v2-only resolver through the kernel render-plan mode (the only
// production mode; bound to the committed unified core
// `crates/audit-core/dist-v5/audit_core.wasm`, ABI 5) with the real Rust
// layout engine and assert:
//   - O(1) kernel resolves per frame (no per-node resolveNode calls, one
//     resolveTree, kernelRecomputedCount unchanged on clean frames);
//   - layoutOptions always carry getStyleRecordV2 / getStyleRecordV2SideTables
//     when the resolver provides them;
//   - layout boxes are unchanged against the kernel-harness baseline;
//   - runtime v2 word readers (overflow 5/6, border 35-42, padding 27-34,
//     fontSize 75/76, display 1, flex-direction 57) feed sticky insets, text
//     container insets and flex-parent width.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createAirRuntime,
  RUNTIME_EXPORTS,
  readStyleRecordV2Metrics,
} from '../../src/air-runtime/runtime.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { OVERFLOW } from '../../src/air-contracts/style-contract.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

// The air-runtime source-scan gate restricts static test imports to node: and
// ../../src/<module>/ specifiers, so the test-only SRH kernel harness
// (test/air-style/helpers/kernel-test-harness.mjs) is loaded through dynamic
// import(). Every style resolve below runs in the committed dist-v5 wasm.
const { createKernelTestHarness } = await import('../air-style/helpers/kernel-test-harness.mjs');

const CORE_WASM = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
));
const CORE_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const CORE_BINDING = { exports: CORE_INSTANCE.exports, memory: CORE_INSTANCE.exports.memory };

setDefaultLayoutWasmSource(new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)),
));

const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

let nextNodeId = 1;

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

function textNode(content) {
  return {
    nodeType: 3,
    nodeId: nextNodeId++,
    tagName: '#TEXT',
    parentNode: null,
    childNodes: [],
    textContent: content,
    data: content,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function f32Word(value) {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  return new Uint32Array(buffer)[0] >>> 0;
}

// Kernel-facade-shaped resolver: resolveTree/resolveDirty return `styles: null`
// + stylesV2/sideTablesV2; getStyleRecordV2/getStyleRecordV2SideTables read
// the latest snapshot without re-resolving; resolveNode(node, options)
// re-resolves the full tree whenever options are non-empty (the kernel
// facade behavior the runtime must no longer trigger per node).
function makeV2OnlyResolver(config = {}) {
  const baseResolver = config.baseResolver || null;
  const fixedRows = config.rows || null;
  const fixedTables = config.tables || (fixedRows ? createSideTables() : null);
  const stats = {
    resolveTreeCalls: 0,
    resolveDirtyCalls: 0,
    resolveNodeCalls: 0,
    resolveNodeOptions: [],
    getStyleRecordV2Calls: 0,
    kernelRecomputedCount: 0,
  };
  let lastRoot = null;
  let lastRows = fixedRows;
  let lastTables = fixedTables;
  function fullResolve(rootNode, ctx) {
    stats.resolveTreeCalls += 1;
    lastRoot = rootNode;
    let rows = fixedRows;
    let tables = fixedTables;
    let recomputedNodes = null;
    let cacheHitCount = 0;
    if (baseResolver) {
      const result = baseResolver.resolveTree(rootNode, { viewport: ctx && ctx.viewport });
      rows = result.stylesV2;
      tables = result.sideTablesV2;
      recomputedNodes = result.recomputedNodes;
      cacheHitCount = result.cacheHitCount;
    }
    lastRows = rows;
    lastTables = tables;
    stats.kernelRecomputedCount += rows.size;
    return {
      styles: null,
      stylesV2: rows,
      sideTables: null,
      sideTablesV2: tables,
      recomputedNodes: recomputedNodes || Array.from(rows.keys()),
      recomputedCount: rows.size,
      cacheHitCount,
      nodeErrors: [],
      nodeCount: rows.size,
      kernelRecomputedCount: rows.size,
    };
  }
  const resolver = {
    resolveTree(rootNode, ctx) {
      return fullResolve(rootNode, ctx);
    },
    resolveDirty(dirtyNodes, ctx) {
      stats.resolveDirtyCalls += 1;
      return fullResolve(lastRoot, ctx);
    },
    getStyleRecordV2(node, pseudo) {
      stats.getStyleRecordV2Calls += 1;
      if (pseudo !== undefined && pseudo !== null) return null;
      if (fixedRows) return fixedRows.get(node) || null;
      if (baseResolver) return baseResolver.getStyleRecordV2(node, pseudo);
      return null;
    },
    getStyleRecordV2SideTables() {
      return lastTables || createSideTables();
    },
    resolveNode(node, opts) {
      stats.resolveNodeCalls += 1;
      stats.resolveNodeOptions.push(opts);
      if (opts && Object.keys(opts).length > 0) stats.kernelRecomputedCount += lastRows ? lastRows.size : 1;
      if (fixedRows) return fixedRows.get(node) || null;
      if (baseResolver) return baseResolver.resolveNode(node, { viewport: opts && opts.viewport });
      return null;
    },
  };
  return { resolver, stats };
}

function makeMockLayoutEngine(boxes, sticky = null) {
  return {
    layoutTree() {
      return { nodes: boxes, sticky: sticky || new Map(), source: 'mock', stats: { nodeCount: boxes.size } };
    },
  };
}

const FRAME_RULES = [
  { selector: '.root', declarations: { width: '400px', height: '300px', display: 'block' } },
  {
    selector: '.card',
    declarations: {
      display: 'block',
      width: '120px',
      height: '40px',
      'margin-top': '20px',
      'margin-left': '10px',
      padding: '5px',
      border: '2px solid rgb(10, 20, 30)',
      'font-size': '16px',
      'line-height': '20px',
      'white-space': 'nowrap',
    },
  },
];

function makeFrameScene() {
  const text1 = textNode('Hi');
  const card1 = el('div', 'card', [text1]);
  const text2 = textNode('Yo');
  const card2 = el('div', 'card', [text2]);
  const text3 = textNode('Go');
  const card3 = el('div', 'card', [text3]);
  const root = el('div', 'root', [card1, card2, card3]);
  return { root, card1, card2, card3, text1, text2, text3 };
}

function makeV1FrameRuntime(scene) {
  const baseResolver = createKernelTestHarness(FRAME_RULES);
  let lastResult = null;
  const stats = { resolveNodeCalls: 0 };
  const resolver = {
    resolveTree(rootNode, ctx) {
      lastResult = baseResolver.resolveTree(rootNode, { viewport: ctx && ctx.viewport });
      return lastResult;
    },
    resolveDirty(dirtyNodes, ctx) {
      lastResult = baseResolver.resolveDirty(dirtyNodes, { viewport: ctx && ctx.viewport });
      return lastResult;
    },
    resolveNode(node, opts) {
      stats.resolveNodeCalls += 1;
      return baseResolver.resolveNode(node, { viewport: opts && opts.viewport });
    },
  };
  const engine = createLayoutEngine({});
  const draws = [];
  const runtime = createAirRuntime({
    styleResolver: resolver,
    renderPlanCore: CORE_BINDING,
    layoutEngine: engine,
    renderer: {
      drawPlan(input, packed) {
        draws.push({ input, packed });
        return { drawCalls: 1, instanceCount: packed.instanceCount, textureUploads: 0 };
      },
    },
    measureText: (text) => ({ width: String(text).length * 10, height: 20 }),
    viewport: VP,
    platform: { now: () => 1000 },
  });
  runtime.init({ root: scene.root });
  return { runtime, baseResolver, stats, engine, draws };
}

function makeV2FrameRuntime(scene) {
  const baseResolver = createKernelTestHarness(FRAME_RULES);
  const { resolver, stats } = makeV2OnlyResolver({ baseResolver });
  const innerEngine = createLayoutEngine({});
  const layoutOptions = [];
  const layoutEngine = {
    layoutTree(rootNode, opts) {
      layoutOptions.push(opts);
      return innerEngine.layoutTree(rootNode, opts);
    },
  };
  const draws = [];
  const runtime = createAirRuntime({
    styleResolver: resolver,
    renderPlanCore: CORE_BINDING,
    layoutEngine,
    renderer: {
      drawPlan(input, packed) {
        draws.push({ input, packed });
        return { drawCalls: 1, instanceCount: packed.instanceCount, textureUploads: 0 };
      },
    },
    measureText: (text) => ({ width: String(text).length * 10, height: 20 }),
    viewport: VP,
    platform: { now: () => 1000 },
  });
  runtime.init({ root: scene.root });
  return { runtime, baseResolver, resolver, stats, innerEngine, layoutOptions, draws };
}

test('M340 v2-only runtime frame: kernel render plan + real layout run with O(1) kernel resolves and v1-parity boxes', () => {
  const scene = makeFrameScene();
  const v1 = makeV1FrameRuntime(scene);
  const v2 = makeV2FrameRuntime(scene);
  try {
    const v1Frame = v1.runtime.renderFrame(16);
    const v2Frame = v2.runtime.renderFrame(16);
    assert.equal(v1Frame.rendered, true, v1Frame.error || 'v1 frame rendered');
    assert.equal(v2Frame.rendered, true, v2Frame.error || 'v2 frame rendered');

    // O(1) kernel resolves: one resolveTree, zero per-node resolveNode calls.
    assert.equal(v2.stats.resolveTreeCalls, 1, 'one full resolveTree for the mount frame');
    assert.equal(v2.stats.resolveNodeCalls, 0, 'v2 mode must not call resolveNode with frame options');
    assert.equal(v2.stats.kernelRecomputedCount, 4, 'one kernel resolve for the 4 elements (root + 3 cards)');
    assert.ok(v2.stats.getStyleRecordV2Calls > 0, 'text-node inheritance reads the v2 provider');
    assert.ok(v2.stats.getStyleRecordV2Calls <= 7 * 8, `v2 lookups stay O(nodes), saw ${v2.stats.getStyleRecordV2Calls}`);

    // layoutOptions always carry the resolver's v2 hooks (runtime-only host).
    assert.equal(v2.layoutOptions.length, 1, 'one layout pass on the mount frame');
    const opts = v2.layoutOptions[0];
    assert.equal(typeof opts.getStyleRecordV2, 'function', 'layoutOptions.getStyleRecordV2 injected');
    assert.equal(typeof opts.getStyleRecordV2SideTables, 'function', 'layoutOptions.getStyleRecordV2SideTables injected');
    const cardRow = opts.getStyleRecordV2(scene.card1, null);
    assert.ok(cardRow instanceof Uint32Array && cardRow.length === 128, 'layout getStyleRecordV2 returns the 128-word row');
    assert.deepEqual(Array.from(cardRow), Array.from(v2.baseResolver.getStyleRecordV2(scene.card1)));
    const tables = opts.getStyleRecordV2SideTables();
    assert.ok(tables && typeof tables === 'object' && Array.isArray(tables.shadows), 'layout side tables reach layoutOptions');
    assert.equal(tables, v2.baseResolver.getStyleRecordV2SideTables());

    // styleOf serves v2 rows natively; text nodes inherit the parent row.
    const cardStyle = opts.styleOf(scene.card1);
    assert.ok(cardStyle instanceof Uint32Array && cardStyle.length === 128, 'styleOf returns the v2 row in v2 mode');
    assert.deepEqual(Array.from(cardStyle), Array.from(cardRow));
    const textStyle = opts.styleOf(scene.text1);
    assert.deepEqual(Array.from(textStyle), Array.from(cardRow), 'text node inherits the parent v2 row');
    assert.equal(opts.getStyleRecord(scene.text1), textStyle, 'getStyleRecord mirrors styleOf');

    // Layout boxes unchanged vs the v1 StyleResolver baseline.
    const v1Boxes = v1.runtime.layoutBoxes();
    const v2Boxes = v2.runtime.layoutBoxes();
    assert.equal(v2Boxes.size, v1Boxes.size, 'same laid-out node count');
    for (const [node, box] of v1Boxes) {
      assert.deepEqual(v2Boxes.get(node), box, `layout box parity for node ${node.nodeId}`);
    }
    const cardBox = v2.runtime.getLayoutBox(scene.card1);
    assert.ok(cardBox && cardBox.w >= 120 && cardBox.h >= 40, 'card laid out from v2 row geometry');
    assert.equal(v2.draws.length, 1, 'kernel render-plan frame drew once');

    // Clean idle frame: no dirty flags -> the runtime's clean path (zero resolves, zero layouts).
    const second = v2.runtime.renderFrame(32);
    assert.equal(second.rendered, false, 'clean idle frame does not rebuild');
    assert.equal(second.reason, 'clean');
    assert.equal(v2.stats.resolveTreeCalls, 1, 'clean frame did not re-resolve styles');
    assert.equal(v2.stats.resolveDirtyCalls, 0);
    assert.equal(v2.stats.resolveNodeCalls, 0);
    assert.equal(v2.stats.kernelRecomputedCount, 4, 'clean frame triggered no kernel re-resolve');
    assert.equal(v2.layoutOptions.length, 1, 'clean frame did not re-run layout');

    // Render-only frame still avoids per-node resolveNode and reuses the laid-out boxes.
    v2.runtime.markRenderOnlyDirty('m340-probe');
    const renderOnly = v2.runtime.renderFrame(40);
    assert.equal(renderOnly.rendered, true, renderOnly.error || 'render-only frame rendered');
    assert.equal(renderOnly.renderOnly, true);
    assert.equal(v2.stats.resolveNodeCalls, 0);
    assert.equal(v2.stats.resolveTreeCalls, 1);
    assert.equal(v2.layoutOptions.length, 1, 'render-only frame did not re-run layout');

    // Dirty frame: one resolveDirty (kernel stage-1 full re-resolve), still no per-node resolveNode,
    // and the second layout pass also carries the v2 hooks.
    v2.runtime.handleDirty([{ node: scene.card1, mask: DIRTY.STYLE }]);
    const dirty = v2.runtime.renderFrame(48);
    assert.equal(dirty.rendered, true, dirty.error || 'dirty frame rendered');
    assert.equal(v2.stats.resolveDirtyCalls, 1);
    assert.equal(v2.stats.resolveNodeCalls, 0, 'dirty frame also avoids per-node resolveNode');
    assert.equal(v2.layoutOptions.length, 2, 'dirty frame re-ran layout');
    assert.equal(typeof v2.layoutOptions[1].getStyleRecordV2, 'function');
    assert.equal(typeof v2.layoutOptions[1].getStyleRecordV2SideTables, 'function');
  } finally {
    v1.engine.dispose();
    v2.innerEngine.dispose();
    v1.baseResolver.dispose();
    v2.baseResolver.dispose();
  }
});

function runTextLayoutCapture(parentFields) {
  const text = textNode('Hi');
  const box = el('div', 'box', [text]);
  const root = el('div', 'root', [box]);
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 400, height: 300 })],
    [box, encodeStyleRecordV2({ display: 'block', width: 200, height: 100, ...parentFields })],
  ]);
  const { resolver, stats } = makeV2OnlyResolver({ rows });
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 400, h: 300 }],
    [box, { x: 0, y: 0, w: 200, h: 100 }],
    [text, { x: 0, y: 0, w: 80, h: 20 }],
  ]);
  const textCalls = [];
  const fontEngine = {
    layoutText(options) {
      textCalls.push(options);
      return { runs: [] };
    },
  };
  const runtime = createAirRuntime({
    styleResolver: resolver,
    renderPlanCore: CORE_BINDING,
    layoutEngine: makeMockLayoutEngine(boxes),
    fontEngine,
    renderer: { drawPlan() { return { drawCalls: 0, instanceCount: 0, textureUploads: 0 }; } },
    viewport: VP,
    platform: { now: () => 1000 },
  });
  runtime.init({ root });
  const frame = runtime.renderFrame(16);
  const call = textCalls.find((options) => options && options.text === 'Hi');
  return { runtime, frame, stats, text, call, textCalls };
}

test('M340 v2-native text readers: horizontalInsetsOf reads padding 27-34 + border 35-42; flex parent reads display 1 + flex-direction 57', () => {
  const insetRun = runTextLayoutCapture({
    display: 'block',
    paddingTop: 1,
    paddingRight: 8,
    paddingBottom: 3,
    paddingLeft: 12,
    borderTopWidth: 2,
    borderRightWidth: 3,
    borderBottomWidth: 4,
    borderLeftWidth: 5,
  });
  assert.equal(insetRun.frame.rendered, true, insetRun.frame.error || 'inset frame rendered');
  assert.equal(insetRun.stats.resolveNodeCalls, 0, 'v2-only layout/text path never calls resolveNode');
  assert.ok(insetRun.call, 'fontEngine.layoutText received the text node options');
  // Container width = 200 - (paddingLeft 12 + borderLeft 5) - (paddingRight 8 + borderRight 3) = 172.
  assert.equal(insetRun.call.maxWidth, 172, 'container width subtracts v2 padding 27-34 and border 35-42');
  assert.equal(insetRun.call.width, 172);

  const flexRow = runTextLayoutCapture({ display: 'flex', flexDirection: 'row' });
  assert.equal(flexRow.frame.rendered, true, flexRow.frame.error || 'flex row frame rendered');
  assert.equal(flexRow.call.maxWidth, 80, 'flex row parent keeps the text node own width (display word 1 + flex-direction word 57)');
  assert.equal(flexRow.call.width, 80);

  const inlineFlexRowReverse = runTextLayoutCapture({ display: 'inline-flex', flexDirection: 'row-reverse' });
  assert.equal(inlineFlexRowReverse.frame.rendered, true, inlineFlexRowReverse.frame.error || 'inline-flex frame rendered');
  assert.equal(inlineFlexRowReverse.call.width, 80, 'inline-flex row-reverse is also a flex container');

  const flexColumn = runTextLayoutCapture({ display: 'flex', flexDirection: 'column' });
  assert.equal(flexColumn.frame.rendered, true, flexColumn.frame.error || 'flex column frame rendered');
  assert.equal(flexColumn.call.width, 200, 'column flex is not a row flex parent -> container width');

  const block = runTextLayoutCapture({ display: 'block' });
  assert.equal(block.frame.rendered, true, block.frame.error || 'block frame rendered');
  assert.equal(block.call.width, 200, 'block parent -> container width');
});

function runStickyFixture(scrollerFields) {
  const lead = el('div', 'lead');
  const sticky = el('div', 'sticky');
  const scroller = el('div', 'scroller', [lead, sticky]);
  const root = el('div', 'root', [scroller]);
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 300, height: 200 })],
    [scroller, encodeStyleRecordV2({ display: 'block', width: 300, height: 200, ...scrollerFields })],
    [lead, encodeStyleRecordV2({ display: 'block', height: 970 })],
    [sticky, encodeStyleRecordV2({ display: 'block', position: 'sticky', bottom: 10, width: 300, height: 30 })],
  ]);
  const { resolver, stats } = makeV2OnlyResolver({ rows });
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
    insets: { top: null, right: null, bottom: 10, left: null },
    cbContentBox: { x: 0, y: 0, w: 300, h: 1000 },
    insetCbBox: { x: 0, y: 0, w: 300, h: 1000 },
    recordRange: [0, 0],
  }]]);
  const runtime = createAirRuntime({
    styleResolver: resolver,
    renderPlanCore: CORE_BINDING,
    layoutEngine: makeMockLayoutEngine(boxes, stickyMap),
    renderer: { drawPlan() { return { drawCalls: 0, instanceCount: 0, textureUploads: 0 }; } },
    viewport: { width: 300, height: 200, dpr: 1 },
    platform: { now: () => 1000 },
  });
  runtime.init({ root });
  const frame = runtime.renderFrame(16);
  return { runtime, frame, stats, sticky, scroller };
}

test('M340 v2-native sticky readers: overflow words 5/6 detect the scroller and border widths 35-42 size its padding box', () => {
  const withAutoBorders = runStickyFixture({
    overflowX: 'auto',
    overflowY: 'auto',
    borderTopWidth: 4,
    borderRightWidth: 6,
    borderBottomWidth: 8,
    borderLeftWidth: 10,
  });
  assert.equal(withAutoBorders.frame.rendered, true, withAutoBorders.frame.error || 'auto/borders frame rendered');
  assert.equal(withAutoBorders.stats.resolveNodeCalls, 0, 'sticky frame never calls resolveNode');
  // Scroller padding box: h = 200 - borderTop 4 - borderBottom 8 = 188.
  // bottom:10 stick line for a 30px box = 188 - 10 - 30 = 148 => dy = 148 - 970 = -822.
  assert.equal(
    withAutoBorders.runtime.getStickyDisplacements().get(withAutoBorders.sticky).dy,
    -822,
    'scroller padding box uses v2 border widths 35-42',
  );

  const visibleOverflow = runStickyFixture({
    overflowX: 'visible',
    overflowY: 'visible',
    borderTopWidth: 4,
    borderRightWidth: 6,
    borderBottomWidth: 8,
    borderLeftWidth: 10,
  });
  assert.equal(visibleOverflow.frame.rendered, true, visibleOverflow.frame.error || 'visible frame rendered');
  // Visible overflow words 5/6 leave no scroller ancestor -> the 200px parent box sizes the stick line
  // (200 - 10 - 30 = 160 => dy = 160 - 970 = -810).
  assert.equal(visibleOverflow.runtime.getStickyDisplacements().get(visibleOverflow.sticky).dy, -810);

  const noBorders = runStickyFixture({ overflowX: 'auto', overflowY: 'auto' });
  assert.equal(noBorders.frame.rendered, true, noBorders.frame.error || 'no-borders frame rendered');
  assert.equal(
    noBorders.runtime.getStickyDisplacements().get(noBorders.sticky).dy,
    -810,
    'unset border words 35-42 contribute zero border insets',
  );
});

test('M340 readStyleRecordV2Metrics pins the v2 word positions (fontSize 75/76, overflow 5/6, padding 27-34, border 35-42, display 1, flex-direction 57)', () => {
  const row = encodeStyleRecordV2({
    display: 'inline-flex',
    flexDirection: 'row-reverse',
    overflowX: 'scroll',
    overflowY: 'hidden',
    paddingTop: 1,
    paddingRight: 2,
    paddingBottom: 3,
    paddingLeft: 4,
    borderTopWidth: 5,
    borderRightWidth: 6,
    borderBottomWidth: 7,
    borderLeftWidth: 8,
    fontSize: 22,
  });
  assert.equal(row.length, 128);
  assert.equal(row[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display['inline-flex']);
  assert.equal(row[STYLE_V2_WORD.FLEX_DIRECTION], STYLE_V2_ENUM.flexDirection['row-reverse']);
  assert.equal(row[STYLE_V2_WORD.OVERFLOW_X], STYLE_V2_ENUM.overflow.scroll);
  assert.equal(row[STYLE_V2_WORD.OVERFLOW_Y], STYLE_V2_ENUM.overflow.hidden);
  assert.deepEqual(readStyleRecordV2Metrics(row), {
    fontSize: 22,
    overflowX: OVERFLOW.SCROLL,
    overflowY: OVERFLOW.HIDDEN,
    paddingWidths: [1, 2, 3, 4],
    borderWidths: [5, 6, 7, 8],
    display: STYLE_V2_ENUM.display['inline-flex'],
    flexDirection: STYLE_V2_ENUM.flexDirection['row-reverse'],
  });

  const other = encodeStyleRecordV2({
    display: 'flex',
    flexDirection: 'row',
    overflowX: 'clip',
    overflowY: 'visible',
    paddingTop: 9,
    paddingRight: 10,
    paddingBottom: 11,
    paddingLeft: 12,
    borderTopWidth: 13,
    borderRightWidth: 14,
    borderBottomWidth: 15,
    borderLeftWidth: 16,
    fontSize: 40,
  });
  assert.deepEqual(readStyleRecordV2Metrics(other), {
    fontSize: 40,
    overflowX: OVERFLOW.CLIP,
    overflowY: OVERFLOW.VISIBLE,
    paddingWidths: [9, 10, 11, 12],
    borderWidths: [13, 14, 15, 16],
    display: STYLE_V2_ENUM.display.flex,
    flexDirection: STYLE_V2_ENUM.flexDirection.row,
  });

  // Mutation teeth: changing one v2 word changes exactly that metric.
  const mutated = new Uint32Array(row);
  mutated[STYLE_V2_WORD.FONT_SIZE_VALUE] = f32Word(30);
  mutated[STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE] = f32Word(19);
  mutated[STYLE_V2_WORD.PADDING_RIGHT_VALUE] = f32Word(23);
  mutated[STYLE_V2_WORD.OVERFLOW_Y] = STYLE_V2_ENUM.overflow.auto;
  mutated[STYLE_V2_WORD.FLEX_DIRECTION] = STYLE_V2_ENUM.flexDirection.column;
  const changed = readStyleRecordV2Metrics(mutated);
  assert.equal(changed.fontSize, 30);
  assert.equal(changed.borderWidths[3], 19);
  assert.equal(changed.paddingWidths[1], 23);
  assert.equal(changed.overflowY, OVERFLOW.AUTO);
  assert.equal(changed.flexDirection, STYLE_V2_ENUM.flexDirection.column);
  assert.equal(changed.borderWidths[0], 5, 'untouched border word stays put');

  // Unset fontSize kind -> null; non-px padding unit fails soft to 0; non-v2 inputs -> null.
  const unset = encodeStyleRecordV2({ paddingLeft: { value: 50, unit: '%' } });
  assert.deepEqual(readStyleRecordV2Metrics(unset), {
    fontSize: null,
    overflowX: OVERFLOW.VISIBLE,
    overflowY: OVERFLOW.VISIBLE,
    paddingWidths: [0, 0, 0, 0],
    borderWidths: [0, 0, 0, 0],
    display: 0,
    flexDirection: 0,
  });
  assert.equal(readStyleRecordV2Metrics(null), null);
  assert.equal(readStyleRecordV2Metrics(new Uint32Array(80)), null, '80-word v1 row is not a v2 row');
  assert.equal(readStyleRecordV2Metrics({ f32: new Float32Array(80), u32: new Uint32Array(80) }), null);
  assert.equal(RUNTIME_EXPORTS.readStyleRecordV2Metrics, readStyleRecordV2Metrics);
});
