// M61 KT08: kernel-only verification of layout-kernel grid semantics
// (explicit tracks, fr distribution, repeat, gap) on the committed unified
// core `crates/audit-core/dist/audit_core.wasm` (ABI 5, layout ABI 2).
//
// Paths exercised: style kernel (`air_style_*` via style-core-adapter +
// kernel-resolver facade) -> 128-word StyleRecord v2 rows + UST1 gridTracks
// side tables -> layout kernel (`air_layout_*` via rust-layout / engine).
// Expected values are computed from CSS Grid / Box Alignment semantics.
//
// Known kernel bugs discovered while writing this suite (reported via
// tower.finding, not encoded as passing expectations here):
//   - percentage column-gap/row-gap resolve against the viewport instead of
//     the grid container content box (CSS Grid §7.2);
//   - justify-content space-between/space-around/space-evenly collapse to
//     start/stretch;
//   - fr track sums below 1 are normalized instead of partially filling free
//     space (CSS Grid §12.7.1);
//   - the style kernel drops placement-only gridTracks rows for grid children
//     (grid-column/grid-row/grid-area), so placement is verified through the
//     public getGridStyle hook instead of the side-table path.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { RustLayoutError, createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { createWasmLayoutAdapter } from '../../src/air-layout/engine.mjs';
import {
  STYLE_CORE_ADAPTER_ERROR,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
} from '../../src/air-style/style-core-adapter.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { decodeSideTables } from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';
import { encodeTreeV2 as encodeTree } from '../../src/air-style/kernel-tree-encode.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  SIDE_V2_GRID_AUTO_FLOW,
  SIDE_V2_GRID_AXIS,
  SIDE_V2_GRID_REPEAT_KIND,
  SIDE_V2_GRID_TRACK_KIND,
  SIDE_V2_UNIT,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_BYTES = new Uint8Array(fs.readFileSync(WASM_URL));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);

const VIEWPORT = Object.freeze({ width: 400, height: 300 });
const EPS = 1e-4;
const GRID_TRACKS_INDEX = SIDE_TABLE_KIND.indexOf('gridTracks');
const GRID_TRACKS_REF_WORD = SIDE_TABLE_REF_WORD.gridTracks;

let nextNodeId = 1;

function freshExports() {
  return new WebAssembly.Instance(WASM_MODULE, {}).exports;
}

function funcsOnly(exportsObj) {
  const out = {};
  for (const key of Object.keys(exportsObj)) {
    if (key !== 'memory') out[key] = exportsObj[key];
  }
  return out;
}

function wrapExports(overrides = {}) {
  const real = freshExports();
  const wrapped = { memory: real.memory };
  for (const key of Object.keys(real)) {
    if (key === 'memory') continue;
    wrapped[key] = (...args) => real[key](...args);
  }
  return Object.assign(wrapped, overrides);
}

function injectedBinding(overrides = {}) {
  const exports = wrapExports(overrides);
  return { exports, memory: exports.memory };
}

function f32FromBits(bits) {
  return new Float32Array(new Uint32Array([bits >>> 0]).buffer)[0];
}

function assertClose(actual, expected, eps = EPS, message = '') {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual),
    `${message || 'assertClose'}: expected finite number, got ${String(actual)}`,
  );
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${message || 'assertClose'}: expected ${expected}, got ${actual} (delta ${actual - expected})`,
  );
}

function assertBox(box, expected, message = '') {
  assert.ok(box, `${message || 'assertBox'}: layout box must exist`);
  assertClose(box.x, expected[0], EPS, `${message}.x`);
  assertClose(box.y, expected[1], EPS, `${message}.y`);
  assertClose(box.w, expected[2], EPS, `${message}.w`);
  assertClose(box.h, expected[3], EPS, `${message}.h`);
}

function elNode(className, childNodes = []) {
  return {
    nodeId: nextNodeId++,
    tagName: 'DIV',
    className,
    parentNode: null,
    childNodes,
    attributes: {},
    style: {},
    textContent: '',
  };
}

function docNode(childNodes = []) {
  return {
    nodeId: nextNodeId++,
    tagName: '#DOCUMENT',
    className: '',
    parentNode: null,
    childNodes,
    attributes: {},
    style: {},
    textContent: '',
  };
}

function gridTree(childCount, childClass = 'k') {
  const kids = [];
  for (let i = 0; i < childCount; i += 1) kids.push(elNode(childClass));
  const grid = elNode('g', kids);
  const doc = docNode([grid]);
  grid.parentNode = doc;
  for (const kid of kids) kid.parentNode = grid;
  return { doc, grid, kids };
}

function buildRuleTable(rules, selectorParser) {
  return rules.map((rule, index) => {
    const ast = selectorParser.parseSelectorList(rule.selector);
    const declarations = Object.entries(rule.decls).map(([prop, value]) => ({
      prop,
      value: String(value),
      important: false,
    }));
    return {
      selector: ast,
      declarations,
      media: null,
      specificity: ast.specificity,
      order: index,
    };
  });
}

function resolveStyle(rules, tree, viewport = VIEWPORT) {
  const core = freshExports();
  const adapter = createStyleCoreAdapter({ exports: funcsOnly(core), memory: core.memory });
  try {
    const rulesBytes = encodePrecompiledRules({
      version: 1,
      rules: buildRuleTable(rules, adapter),
    });
    const treeBytes = encodeTree(tree, { viewport });
    const session = adapter.createSession();
    try {
      session.registerRules(rulesBytes);
      session.setTree(treeBytes);
      session.resolve();
      const out = session.readOutputs();
      const sideTables = decodeSideTables(out.sideBytes);
      return { out, sideTables, rulesBytes, treeBytes };
    } finally {
      session.dispose();
    }
  } finally {
    adapter.dispose();
  }
}

function wrapLayoutNodes(tree, records) {
  const wrappers = [];
  const build = (node) => {
    const wrapper = { tag: node.tagName, children: [], record: records[wrappers.length] || null };
    wrappers.push(wrapper);
    wrapper.children = (node.childNodes || []).map(build);
    return wrapper;
  };
  const root = build(tree);
  return { root, wrappers };
}

function layoutWithKernel(rules, tree, options = {}) {
  const { viewport = VIEWPORT, gridStyle } = options;
  const { out, sideTables } = resolveStyle(rules, tree, viewport);
  const { root, wrappers } = wrapLayoutNodes(tree, out.records);
  const core = freshExports();
  const engine = createRustLayout({ layoutExports: { exports: funcsOnly(core), memory: core.memory } });
  try {
    const callOptions = {
      viewport,
      getStyleRecord: (node) => (node && node.record ? node.record : null),
      styleRecordV2SideTables: sideTables,
    };
    if (typeof gridStyle === 'function') callOptions.getGridStyle = gridStyle;
    const result = engine.layoutTree(root, callOptions);
    return { result, wrappers, out, sideTables };
  } finally {
    engine.dispose();
  }
}

function expectRustLayoutError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof RustLayoutError,
      `expected RustLayoutError(${code}), got ${err && err.name}: ${err && err.message}`,
    );
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function expectStyleAdapterError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof StyleCoreAdapterError,
      `expected StyleCoreAdapterError(${code}), got ${err && err.name}: ${err && err.message}`,
    );
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

// ---------------------------------------------------------------------------
// 1. Style kernel gridTracks side table + record words for repeat(3, 1fr)
// ---------------------------------------------------------------------------

test('KT08-1 style kernel emits display:grid, repeat(3, 1fr) gridTracks row and gap words', () => {
  const { doc, grid } = gridTree(4);
  const { out, sideTables } = resolveStyle(
    [
      { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'repeat(3, 1fr)', gap: '10px', width: '300px' } },
      { selector: '.k', decls: { height: '10px' } },
    ],
    doc,
  );

  assert.deepEqual(out.errors, [0, 0, 0, 0, 0, 0], 'no per-node style errors');
  assert.equal(out.sideRowCounts[GRID_TRACKS_INDEX], 1, 'exactly one gridTracks row emitted');
  assert.deepEqual(
    out.sideRowCounts,
    [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0],
    'only the gridTracks side table carries rows',
  );

  const gridRow = out.records[1];
  assert.equal(gridRow[STYLE_V2_WORD.DISPLAY] >>> 0, STYLE_V2_ENUM.display.grid, 'container display word = grid (7)');
  assert.equal(gridRow[GRID_TRACKS_REF_WORD] >>> 0, 1, 'container gridTracks ref word = row 1');
  assert.equal(out.records[2][STYLE_V2_WORD.DISPLAY] >>> 0, STYLE_V2_ENUM.display.block, 'child display word = block (2)');
  assert.equal(out.records[2][GRID_TRACKS_REF_WORD] >>> 0, 0, 'child carries no gridTracks ref');

  assert.equal(gridRow[STYLE_V2_WORD.ROW_GAP_UNIT] >>> 0, STYLE_V2_UNIT.px, 'row-gap unit word = px');
  assertClose(f32FromBits(gridRow[STYLE_V2_WORD.ROW_GAP_VALUE]), 10, EPS, 'row-gap word = 10px');
  assert.equal(gridRow[STYLE_V2_WORD.COLUMN_GAP_UNIT] >>> 0, STYLE_V2_UNIT.px, 'column-gap unit word = px');
  assertClose(f32FromBits(gridRow[STYLE_V2_WORD.COLUMN_GAP_VALUE]), 10, EPS, 'column-gap word = 10px');

  assert.equal(sideTables.gridTracks.length, 1, 'decoded gridTracks row count');
  const row = sideTables.gridTracks[0];
  assert.equal(row.axis, SIDE_V2_GRID_AXIS.columns, 'columns-only axis');
  assert.equal(row.tracks.length, 1, 'one top-level track entry');
  assert.equal(row.tracks[0].kind, SIDE_V2_GRID_TRACK_KIND.repeat, 'top-level track kind = repeat');
  assert.equal(row.tracks[0].countKind, SIDE_V2_GRID_REPEAT_KIND.integer, 'repeat count kind = integer');
  assert.equal(row.tracks[0].count, 3, 'repeat count = 3');
  assert.equal(row.tracks[0].tracks.length, 1, 'repeat body has one track');
  assert.equal(row.tracks[0].tracks[0].kind, SIDE_V2_GRID_TRACK_KIND.fr, 'repeat body track kind = fr');
  assert.equal(row.tracks[0].tracks[0].value, 1, 'repeat body fr factor = 1');

  const { result, wrappers } = layoutWithKernel(
    [
      { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'repeat(3, 1fr)', gap: '10px', width: '300px' } },
      { selector: '.k', decls: { height: '10px' } },
    ],
    doc,
  );
  // (300 - 2 * 10) / 3 = 93.33333 per track; second row starts at 10 + 10.
  assertBox(result.nodes.get(wrappers[1]), [0, 0, 300, 30], 'grid container');
  assertBox(result.nodes.get(wrappers[2]), [0, 0, 93.333333, 10], 'item 0');
  assertBox(result.nodes.get(wrappers[3]), [103.333333, 0, 93.333333, 10], 'item 1');
  assertBox(result.nodes.get(wrappers[4]), [206.666667, 0, 93.333333, 10], 'item 2');
  assertBox(result.nodes.get(wrappers[5]), [0, 20, 93.333333, 10], 'item 3 wraps to row 2');
});

// ---------------------------------------------------------------------------
// 2. Explicit pixel tracks with a uniform gap
// ---------------------------------------------------------------------------

test('KT08-2 explicit pixel tracks place items at cumulative track sizes plus gap', () => {
  const tree = gridTree(4);
  const { result, wrappers } = layoutWithKernel(
    [
      { selector: '.g', decls: { display: 'grid', 'grid-template-columns': '50px 100px 150px', gap: '20px', width: '340px' } },
      { selector: '.k', decls: { height: '10px' } },
    ],
    tree.doc,
  );
  assertBox(result.nodes.get(wrappers[1]), [0, 0, 340, 40], 'container');
  assertBox(result.nodes.get(wrappers[2]), [0, 0, 50, 10], 'item 0 col 1');
  assertBox(result.nodes.get(wrappers[3]), [70, 0, 100, 10], 'item 1 col 2 = 50 + 20');
  assertBox(result.nodes.get(wrappers[4]), [190, 0, 150, 10], 'item 2 col 3 = 50 + 20 + 100 + 20');
  assertBox(result.nodes.get(wrappers[5]), [0, 30, 50, 10], 'item 3 row 2 = height 10 + gap 20');
});

// ---------------------------------------------------------------------------
// 3. fr distribution alongside a fixed track
// ---------------------------------------------------------------------------

test('KT08-3 fr tracks split the leftover space after fixed tracks and gaps', () => {
  const tree = gridTree(3);
  const rules = [
    { selector: '.g', decls: { display: 'grid', 'grid-template-columns': '50px 1fr 2fr', 'column-gap': '8px', width: '300px' } },
    { selector: '.k', decls: { height: '10px' } },
  ];
  const { result, wrappers } = layoutWithKernel(rules, tree.doc);
  // leftover = 300 - 50 - 2 * 8 = 234 -> 1fr = 78, 2fr = 156.
  assertBox(result.nodes.get(wrappers[1]), [0, 0, 300, 10], 'container');
  assertBox(result.nodes.get(wrappers[2]), [0, 0, 50, 10], 'fixed 50px track');
  assertBox(result.nodes.get(wrappers[3]), [58, 0, 78, 10], '1fr track at x = 50 + 8');
  assertBox(result.nodes.get(wrappers[4]), [144, 0, 156, 10], '2fr track at x = 58 + 78 + 8');

  // Public adapter path (engine.mjs) produces identical geometry.
  const { out, sideTables } = resolveStyle(rules, tree.doc);
  const { root, wrappers: engineWrappers } = wrapLayoutNodes(tree.doc, out.records);
  const core = freshExports();
  const adapter = createWasmLayoutAdapter({ layoutExports: { exports: funcsOnly(core), memory: core.memory } });
  try {
    const adapterResult = adapter.layoutTree(root, {
      viewport: VIEWPORT,
      getStyleRecord: (node) => (node && node.record ? node.record : null),
      styleRecordV2SideTables: sideTables,
    });
    assertBox(adapterResult.nodes.get(engineWrappers[2]), [0, 0, 50, 10], 'adapter fixed track');
    assertBox(adapterResult.nodes.get(engineWrappers[3]), [58, 0, 78, 10], 'adapter 1fr track');
    assertBox(adapterResult.nodes.get(engineWrappers[4]), [144, 0, 156, 10], 'adapter 2fr track');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. repeat(n, multi-track body)
// ---------------------------------------------------------------------------

test('KT08-4 repeat(2, 50px 1fr) expands two repetitions and sizes fr tracks per gap budget', () => {
  const tree = gridTree(4);
  const rules = [
    { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'repeat(2, 50px 1fr)', gap: '10px', width: '300px' } },
    { selector: '.k', decls: { height: '10px' } },
  ];
  const { result, wrappers, out, sideTables } = layoutWithKernel(rules, tree.doc);
  // 4 tracks (50, fr, 50, fr) with 3 gaps: leftover = 300 - 100 - 30 = 170 -> 85 each.
  assertBox(result.nodes.get(wrappers[2]), [0, 0, 50, 10], 'track 1 fixed 50px');
  assertBox(result.nodes.get(wrappers[3]), [60, 0, 85, 10], 'track 2 1fr = 85 at x = 60');
  assertBox(result.nodes.get(wrappers[4]), [155, 0, 50, 10], 'track 3 fixed 50px at x = 60 + 85 + 10');
  assertBox(result.nodes.get(wrappers[5]), [215, 0, 85, 10], 'track 4 1fr = 85 at x = 155 + 50 + 10');

  const repeatTrack = sideTables.gridTracks[0].tracks[0];
  assert.equal(repeatTrack.kind, SIDE_V2_GRID_TRACK_KIND.repeat, 'repeat track node');
  assert.equal(repeatTrack.countKind, SIDE_V2_GRID_REPEAT_KIND.integer, 'integer repeat count');
  assert.equal(repeatTrack.count, 2, 'repeat count = 2');
  assert.equal(repeatTrack.tracks.length, 2, 'repeat body carries two tracks');
  assert.equal(repeatTrack.tracks[0].kind, SIDE_V2_GRID_TRACK_KIND.length, 'body track 0 is a length');
  assert.equal(repeatTrack.tracks[0].unit, SIDE_V2_UNIT.px, 'body track 0 unit = px');
  assert.equal(repeatTrack.tracks[0].value, 50, 'body track 0 value = 50');
  assert.equal(repeatTrack.tracks[1].kind, SIDE_V2_GRID_TRACK_KIND.fr, 'body track 1 is fr');
  assert.equal(repeatTrack.tracks[1].value, 1, 'body track 1 factor = 1');
  assertClose(f32FromBits(out.records[1][STYLE_V2_WORD.COLUMN_GAP_VALUE]), 10, EPS, 'column-gap word');
  assertClose(f32FromBits(out.records[1][STYLE_V2_WORD.ROW_GAP_VALUE]), 10, EPS, 'row-gap word');
});

// ---------------------------------------------------------------------------
// 5. minmax floors and minmax(min, fr) distribution
// ---------------------------------------------------------------------------

test('KT08-5 minmax(min, fr) honors its floor and overflows when the floor sum exceeds free space', () => {
  {
    const tree = gridTree(2);
    const { result, wrappers } = layoutWithKernel(
      [
        { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'minmax(50px, 1fr) 2fr', 'column-gap': '6px', width: '300px' } },
        { selector: '.k', decls: { height: '10px' } },
      ],
      tree.doc,
    );
    // leftover = 300 - 6 = 294 over fr sum 3 -> 98 and 196; floor 50 < 98.
    assertBox(result.nodes.get(wrappers[2]), [0, 0, 98, 10], 'minmax(50px, 1fr) track');
    assertBox(result.nodes.get(wrappers[3]), [104, 0, 196, 10], '2fr track at x = 98 + 6');
  }
  {
    const tree = gridTree(4);
    const rules = [
      { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'minmax(100px, 1fr) minmax(100px, 1fr)', gap: '150px', width: '300px' } },
      { selector: '.k', decls: { height: '10px' } },
    ];
    const { result, wrappers, sideTables } = layoutWithKernel(rules, tree.doc);
    // free = 300 - 150 = 150 -> share 75 < min 100, so both tracks freeze at 100.
    assertBox(result.nodes.get(wrappers[1]), [0, 0, 300, 170], 'overflowing container');
    assertBox(result.nodes.get(wrappers[2]), [0, 0, 100, 10], 'first minmax floor 100');
    assertBox(result.nodes.get(wrappers[3]), [250, 0, 100, 10], 'second minmax at x = 100 + 150');
    assertBox(result.nodes.get(wrappers[4]), [0, 160, 100, 10], 'row 2 at y = 10 + 150');
    assertBox(result.nodes.get(wrappers[5]), [250, 160, 100, 10], 'row 2 col 2');

    const minmaxTrack = sideTables.gridTracks[0].tracks[0];
    assert.equal(minmaxTrack.kind, SIDE_V2_GRID_TRACK_KIND.minmax, 'minmax track node');
    assert.equal(minmaxTrack.min.kind, SIDE_V2_GRID_TRACK_KIND.length, 'min side = length');
    assert.equal(minmaxTrack.min.unit, SIDE_V2_UNIT.px, 'min unit = px');
    assert.equal(minmaxTrack.min.value, 100, 'min value = 100');
    assert.equal(minmaxTrack.max.kind, SIDE_V2_GRID_TRACK_KIND.fr, 'max side = fr');
    assert.equal(minmaxTrack.max.value, 1, 'max fr factor = 1');
  }
});

// ---------------------------------------------------------------------------
// 6. auto-fill / auto-fit repetition with fixed and minmax minimums
// ---------------------------------------------------------------------------

test('KT08-6 auto-fill/auto-fit repetition count follows min track size plus gaps', () => {
  {
    const tree = gridTree(4);
    const { result, wrappers, sideTables } = layoutWithKernel(
      [
        { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'repeat(auto-fill, minmax(118px, 1fr))', gap: '10px', width: '380px' } },
        { selector: '.k', decls: { height: '10px' } },
      ],
      tree.doc,
    );
    // 3 * 118 + 2 * 10 = 374 <= 380; 4 * 118 + 3 * 10 = 502 > 380 -> 3 tracks of (380 - 20) / 3 = 120.
    assertBox(result.nodes.get(wrappers[1]), [0, 0, 380, 30], 'container height two rows');
    assertBox(result.nodes.get(wrappers[2]), [0, 0, 120, 10], 'item 0');
    assertBox(result.nodes.get(wrappers[3]), [130, 0, 120, 10], 'item 1 at x = 120 + 10');
    assertBox(result.nodes.get(wrappers[4]), [260, 0, 120, 10], 'item 2 at x = 130 + 120 + 10');
    assertBox(result.nodes.get(wrappers[5]), [0, 20, 120, 10], 'item 3 wraps to row 2');
    assert.equal(sideTables.gridTracks[0].tracks[0].countKind, SIDE_V2_GRID_REPEAT_KIND.autoFill, 'auto-fill count kind');
  }
  {
    // Nothing fits: one repetition is kept and the fr floor overflows the 50px container.
    const tree = gridTree(2);
    const { result, wrappers, sideTables } = layoutWithKernel(
      [
        { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'repeat(auto-fill, minmax(98px, 1fr))', width: '50px' } },
        { selector: '.k', decls: { height: '10px' } },
      ],
      tree.doc,
    );
    assertBox(result.nodes.get(wrappers[1]), [0, 0, 50, 20], 'container keeps 50px width');
    assertBox(result.nodes.get(wrappers[2]), [0, 0, 98, 10], 'single kept track overflows to its 98px floor');
    assertBox(result.nodes.get(wrappers[3]), [0, 10, 98, 10], 'second item on row 2');
    assert.equal(sideTables.gridTracks[0].tracks[0].tracks[0].kind, SIDE_V2_GRID_TRACK_KIND.minmax, 'repeat body is minmax');
  }
  {
    // auto-fit collapses unused trailing tracks and stretches the used ones.
    const autoFillTree = gridTree(2);
    const autoFitTree = gridTree(2);
    const rules = (mode) => [
      { selector: '.g', decls: { display: 'grid', 'grid-template-columns': `repeat(${mode}, minmax(100px, 1fr))`, width: '400px' } },
      { selector: '.k', decls: { height: '10px' } },
    ];
    const autoFill = layoutWithKernel(rules('auto-fill'), autoFillTree.doc);
    const autoFit = layoutWithKernel(rules('auto-fit'), autoFitTree.doc);
    // auto-fill: 4 tracks of 100px, only the first two hold items.
    assertBox(autoFill.result.nodes.get(autoFill.wrappers[2]), [0, 0, 100, 10], 'auto-fill item 0');
    assertBox(autoFill.result.nodes.get(autoFill.wrappers[3]), [100, 0, 100, 10], 'auto-fill item 1');
    assert.equal(autoFill.sideTables.gridTracks[0].tracks[0].countKind, SIDE_V2_GRID_REPEAT_KIND.autoFill, 'auto-fill kind');
    // auto-fit: two unused tracks collapse, the two used tracks take 200px each.
    assertBox(autoFit.result.nodes.get(autoFit.wrappers[2]), [0, 0, 200, 10], 'auto-fit item 0');
    assertBox(autoFit.result.nodes.get(autoFit.wrappers[3]), [200, 0, 200, 10], 'auto-fit item 1');
    assert.equal(autoFit.sideTables.gridTracks[0].tracks[0].countKind, SIDE_V2_GRID_REPEAT_KIND.autoFit, 'auto-fit kind');
  }
});

// ---------------------------------------------------------------------------
// 7. Explicit row templates, fr rows, repeat rows and grid-auto-rows
// ---------------------------------------------------------------------------

test('KT08-7 row templates (fixed, repeat, fr, auto-rows) size row tracks with row-gap', () => {
  {
    const tree = gridTree(4);
    const { result, wrappers } = layoutWithKernel(
      [
        { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'repeat(2, 1fr)', 'grid-template-rows': '40px 60px', gap: '10px', width: '300px', height: '200px' } },
        { selector: '.k', decls: { height: '10px' } },
      ],
      tree.doc,
    );
    assertBox(result.nodes.get(wrappers[1]), [0, 0, 300, 200], 'definite container height');
    assertBox(result.nodes.get(wrappers[2]), [0, 0, 145, 10], 'row 1 col 1 width = (300 - 10) / 2');
    assertBox(result.nodes.get(wrappers[4]), [0, 50, 145, 10], 'row 2 starts at 40 + 10');
  }
  {
    const tree = gridTree(4);
    const { result, wrappers, sideTables } = layoutWithKernel(
      [
        { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'repeat(2, 1fr)', 'grid-template-rows': '1fr 2fr', 'row-gap': '10px', width: '300px', height: '200px' } },
        { selector: '.k', decls: { height: '10px' } },
      ],
      tree.doc,
    );
    // leftover = 200 - 10 = 190 -> 1fr = 63.3333, 2fr = 126.6667; row 2 y = 63.3333 + 10.
    assertBox(result.nodes.get(wrappers[2]), [0, 0, 150, 10], 'row 1 item');
    assertBox(result.nodes.get(wrappers[4]), [0, 73.333333, 150, 10], 'row 2 item at y = 73.333333');
    const rowTracks = sideTables.gridTracks[0].rowTracks;
    assert.equal(rowTracks.length, 2, 'two explicit row tracks');
    assert.equal(rowTracks[0].kind, SIDE_V2_GRID_TRACK_KIND.fr, 'row 1 is fr');
    assert.equal(rowTracks[0].value, 1, 'row 1 factor = 1');
    assert.equal(rowTracks[1].value, 2, 'row 2 factor = 2');
  }
  {
    const tree = gridTree(4);
    const { result, wrappers } = layoutWithKernel(
      [
        { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'repeat(2, 1fr)', 'grid-template-rows': 'repeat(2, 30px)', gap: '10px', width: '300px', height: '200px' } },
        { selector: '.k', decls: { height: '10px' } },
      ],
      tree.doc,
    );
    assertBox(result.nodes.get(wrappers[4]), [0, 40, 145, 10], 'repeat row 2 at y = 30 + 10');
  }
  {
    const tree = gridTree(3);
    const { result, wrappers, sideTables } = layoutWithKernel(
      [
        { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'repeat(2, 1fr)', 'grid-auto-rows': '20px', width: '300px' } },
        { selector: '.k', decls: { height: '10px' } },
      ],
      tree.doc,
    );
    assertBox(result.nodes.get(wrappers[1]), [0, 0, 300, 40], 'two implicit rows of 20px');
    assertBox(result.nodes.get(wrappers[4]), [0, 20, 150, 10], 'third item lands on implicit row 2');
    assert.equal(sideTables.gridTracks[0].autoRows.length, 1, 'autoRows side track emitted');
    assert.equal(sideTables.gridTracks[0].autoRows[0].kind, SIDE_V2_GRID_TRACK_KIND.length, 'autoRows track is a length');
    assert.equal(sideTables.gridTracks[0].autoRows[0].value, 20, 'autoRows value = 20px');
  }
});

// ---------------------------------------------------------------------------
// 8. gap shorthand forms and longhand precedence
// ---------------------------------------------------------------------------

test('KT08-8 gap shorthand forms (one value, two values, longhand override, normal) resolve to exact gutters', () => {
  const cases = [
    {
      name: 'gap: 12px',
      decls: { gap: '12px' },
      containerWidth: 200,
      expectedRowGap: 12,
      expectedColGap: 12,
      expectedItemWidth: 94,
      expectedItem1X: 106,
      expectedRow2Y: 22,
      expectedContainerHeight: 32,
    },
    {
      name: 'gap: 10px 20px',
      decls: { gap: '10px 20px' },
      containerWidth: 300,
      expectedRowGap: 10,
      expectedColGap: 20,
      expectedItemWidth: 140,
      expectedItem1X: 160,
      expectedRow2Y: 20,
      expectedContainerHeight: 30,
    },
    {
      name: 'gap: 20px then column-gap: 5px',
      decls: { gap: '20px', 'column-gap': '5px' },
      containerWidth: 300,
      expectedRowGap: 20,
      expectedColGap: 5,
      expectedItemWidth: 147.5,
      expectedItem1X: 152.5,
      expectedRow2Y: 30,
      expectedContainerHeight: 40,
    },
    {
      name: 'gap: normal',
      decls: { gap: 'normal' },
      containerWidth: 300,
      expectedRowGap: 0,
      expectedColGap: 0,
      expectedItemWidth: 150,
      expectedItem1X: 150,
      expectedRow2Y: 10,
      expectedContainerHeight: 20,
    },
  ];
  for (const c of cases) {
    const tree = gridTree(4);
    const rules = [
      {
        selector: '.g',
        decls: {
          display: 'grid',
          'grid-template-columns': 'repeat(2, 1fr)',
          width: `${c.containerWidth}px`,
          ...c.decls,
        },
      },
      { selector: '.k', decls: { height: '10px' } },
    ];
    const { result, wrappers, out } = layoutWithKernel(rules, tree.doc);
    assertClose(
      f32FromBits(out.records[1][STYLE_V2_WORD.ROW_GAP_VALUE]),
      c.expectedRowGap,
      EPS,
      `${c.name}: row-gap word`,
    );
    assertClose(
      f32FromBits(out.records[1][STYLE_V2_WORD.COLUMN_GAP_VALUE]),
      c.expectedColGap,
      EPS,
      `${c.name}: column-gap word`,
    );
    assertBox(result.nodes.get(wrappers[2]), [0, 0, c.expectedItemWidth, 10], `${c.name}: item 0`);
    assertBox(
      result.nodes.get(wrappers[3]),
      [c.expectedItem1X, 0, c.expectedItemWidth, 10],
      `${c.name}: item 1`,
    );
    assertBox(
      result.nodes.get(wrappers[4]),
      [0, c.expectedRow2Y, c.expectedItemWidth, 10],
      `${c.name}: item 2 row 2`,
    );
    assertBox(
      result.nodes.get(wrappers[1]),
      [0, 0, c.containerWidth, c.expectedContainerHeight],
      `${c.name}: container`,
    );
  }
});

// ---------------------------------------------------------------------------
// 9. grid-template shorthand and explicit placement through getGridStyle
// ---------------------------------------------------------------------------

test('KT08-9 grid-template shorthand and explicit grid-column/grid-row placement produce spec geometry', () => {
  {
    const tree = gridTree(3);
    const { result, wrappers, sideTables } = layoutWithKernel(
      [
        { selector: '.g', decls: { display: 'grid', 'grid-template': '40px 60px / 100px 200px', width: '300px', height: '200px' } },
        { selector: '.k', decls: { height: '10px' } },
      ],
      tree.doc,
    );
    assertBox(result.nodes.get(wrappers[2]), [0, 0, 100, 10], 'row 1 col 1');
    assertBox(result.nodes.get(wrappers[3]), [100, 0, 200, 10], 'row 1 col 2');
    assertBox(result.nodes.get(wrappers[4]), [0, 40, 100, 10], 'row 2 col 1 at y = 40');
    const row = sideTables.gridTracks[0];
    assert.equal(row.axis, SIDE_V2_GRID_AXIS.both, 'grid-template shorthand emits both axes');
    assert.deepEqual(row.columnTracks.map((t) => [t.kind, t.unit, t.value]), [
      [SIDE_V2_GRID_TRACK_KIND.length, SIDE_V2_UNIT.px, 100],
      [SIDE_V2_GRID_TRACK_KIND.length, SIDE_V2_UNIT.px, 200],
    ]);
    assert.deepEqual(row.rowTracks.map((t) => [t.kind, t.unit, t.value]), [
      [SIDE_V2_GRID_TRACK_KIND.length, SIDE_V2_UNIT.px, 40],
      [SIDE_V2_GRID_TRACK_KIND.length, SIDE_V2_UNIT.px, 60],
    ]);
  }
  {
    // The style kernel side-table path drops placement-only rows for children,
    // so placement is exercised through the public getGridStyle hook.
    const span = elNode('s');
    const autoA = elNode('k');
    const autoB = elNode('k');
    const grid = elNode('g', [span, autoA, autoB]);
    const doc = docNode([grid]);
    grid.parentNode = doc;
    for (const kid of grid.childNodes) kid.parentNode = grid;
    const rules = [
      { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'repeat(3, 1fr)', 'grid-template-rows': '30px 40px', gap: '10px', width: '310px', height: '200px' } },
      { selector: '.s', decls: { color: 'red' } },
      { selector: '.k', decls: { height: '10px' } },
    ];
    const { out, sideTables } = resolveStyle(rules, doc);
    const { root, wrappers } = wrapLayoutNodes(doc, out.records);
    const gridStyle = (node) => {
      if (node === wrappers[2]) return { gridColumnStart: '2', gridColumnEnd: '4', gridRowStart: '1', gridRowEnd: '3' };
      return null;
    };
    const core = freshExports();
    const engine = createRustLayout({ layoutExports: { exports: funcsOnly(core), memory: core.memory } });
    try {
      const result = engine.layoutTree(root, {
        viewport: VIEWPORT,
        getStyleRecord: (node) => (node && node.record ? node.record : null),
        styleRecordV2SideTables: sideTables,
        getGridStyle: gridStyle,
      });
      // Track width = (310 - 2 * 10) / 3 = 96.6667; span cols 2..4 = 2 * 96.6667 + 10 = 203.3333.
      // Rows 30 + 10 + 40 = 80.
      assertBox(result.nodes.get(wrappers[1]), [0, 0, 310, 200], 'container');
      assertBox(result.nodes.get(wrappers[2]), [106.666667, 0, 203.333333, 80], 'spanning item');
      assertBox(result.nodes.get(wrappers[3]), [0, 0, 96.666667, 10], 'auto item on row 1 col 1');
      assertBox(result.nodes.get(wrappers[4]), [0, 40, 96.666667, 10], 'auto item on row 2 col 1');
    } finally {
      engine.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 10. grid-auto-flow: column with grid-auto-columns
// ---------------------------------------------------------------------------

test('KT08-10 grid-auto-flow: column fills rows first and sizes implicit columns from grid-auto-columns', () => {
  const tree = gridTree(3);
  const rules = [
    { selector: '.g', decls: { display: 'grid', 'grid-template-rows': '30px 30px', 'grid-auto-flow': 'column', 'grid-auto-columns': '50px', width: '300px' } },
    { selector: '.k', decls: { height: '10px' } },
  ];
  const { result, wrappers, sideTables } = layoutWithKernel(rules, tree.doc);
  assertBox(result.nodes.get(wrappers[1]), [0, 0, 300, 60], 'container height = 30 + 30');
  assertBox(result.nodes.get(wrappers[2]), [0, 0, 50, 10], 'item 0 col 1 row 1');
  assertBox(result.nodes.get(wrappers[3]), [0, 30, 50, 10], 'item 1 col 1 row 2');
  assertBox(result.nodes.get(wrappers[4]), [50, 0, 50, 10], 'item 2 col 2 row 1');

  const row = sideTables.gridTracks[0];
  assert.equal(row.axis, SIDE_V2_GRID_AXIS.rows, 'rows-only template axis');
  assert.equal(row.autoFlow, SIDE_V2_GRID_AUTO_FLOW.column, 'autoFlow word = column (bit 1)');
  assert.deepEqual(row.tracks.map((t) => [t.kind, t.unit, t.value]), [
    [SIDE_V2_GRID_TRACK_KIND.length, SIDE_V2_UNIT.px, 30],
    [SIDE_V2_GRID_TRACK_KIND.length, SIDE_V2_UNIT.px, 30],
  ]);
  assert.equal(row.autoColumns.length, 1, 'one autoColumns track emitted');
  assert.deepEqual(
    [row.autoColumns[0].kind, row.autoColumns[0].unit, row.autoColumns[0].value],
    [SIDE_V2_GRID_TRACK_KIND.length, SIDE_V2_UNIT.px, 50],
    'autoColumns track = 50px',
  );
});

// ---------------------------------------------------------------------------
// 11. Style-kernel facade parity and engine result-cache determinism
// ---------------------------------------------------------------------------

test('KT08-11 style-kernel resolver facade reconstructs the same grid style and drives identical layout boxes', () => {
  const tree = gridTree(4);
  const rules = [
    { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'repeat(3, 1fr)', gap: '10px', width: '300px' } },
    { selector: '.k', decls: { height: '10px' } },
  ];
  const coreForRules = freshExports();
  const parserAdapter = createStyleCoreAdapter({ exports: funcsOnly(coreForRules), memory: coreForRules.memory });
  let rulesBytes;
  try {
    rulesBytes = encodePrecompiledRules({ version: 1, rules: buildRuleTable(rules, parserAdapter) });
  } finally {
    parserAdapter.dispose();
  }

  const coreForFacade = freshExports();
  const facade = createStyleKernelResolver({
    exports: funcsOnly(coreForFacade),
    memory: coreForFacade.memory,
    precompiledRules: rulesBytes,
  });
  try {
    const resolved = facade.resolveTree(tree.doc, { viewport: VIEWPORT });
    assert.equal(resolved.nodeErrors.length, 0, 'facade resolves without node errors');

    const gridStyle = facade.getGridStyle(tree.grid);
    assert.deepEqual(
      gridStyle.templateColumns,
      [{ type: 'repeat', count: 3, tracks: [{ type: 'fr', value: 1 }] }],
      'facade templateColumns round-trips repeat(3, 1fr)',
    );
    assert.equal(gridStyle.columnGap, 10, 'facade columnGap');
    assert.equal(gridStyle.rowGap, 10, 'facade rowGap');
    assert.equal(gridStyle.autoFlow, 'row', 'facade autoFlow default');
    assert.equal(facade.getGridStyle(tree.kids[0]), null, 'plain child has no grid style');

    const row = facade.resolveNode(tree.grid);
    assert.equal(row.length, 128, 'facade resolveNode returns 128-word StyleRecord v2');
    assert.equal(row[STYLE_V2_WORD.DISPLAY] >>> 0, STYLE_V2_ENUM.display.grid, 'facade display word = grid');
    assert.equal(row[GRID_TRACKS_REF_WORD] >>> 0, 1, 'facade gridTracks ref word');

    const sideTables = facade.getStyleRecordV2SideTables();
    assert.equal(sideTables.gridTracks.length, 1, 'facade side tables expose the gridTracks row');

    const { root, wrappers } = wrapLayoutNodes(tree.doc, tree.doc && [
      facade.resolveNode(tree.doc),
      facade.resolveNode(tree.grid),
      ...tree.kids.map((kid) => facade.resolveNode(kid)),
    ]);
    const coreForLayout = freshExports();
    const engine = createRustLayout({ layoutExports: { exports: funcsOnly(coreForLayout), memory: coreForLayout.memory } });
    try {
      const result = engine.layoutTree(root, {
        viewport: VIEWPORT,
        getStyleRecord: (node) => (node && node.record ? node.record : null),
        styleRecordV2SideTables: sideTables,
      });
      assertBox(result.nodes.get(wrappers[2]), [0, 0, 93.333333, 10], 'facade-driven item 0');
      assertBox(result.nodes.get(wrappers[3]), [103.333333, 0, 93.333333, 10], 'facade-driven item 1');
      assertBox(result.nodes.get(wrappers[4]), [206.666667, 0, 93.333333, 10], 'facade-driven item 2');
      assertBox(result.nodes.get(wrappers[5]), [0, 20, 93.333333, 10], 'facade-driven item 3');
    } finally {
      engine.dispose();
    }
  } finally {
    facade.dispose();
  }
});

// ---------------------------------------------------------------------------
// 12. Fail-closed: fault-injected layout exports
// ---------------------------------------------------------------------------

test('KT08-12 layout adapter fails closed on fault-injected or invalid dist exports', () => {
  const root = { tag: 'DIV', children: [], record: null };
  const baseOpts = { viewport: VIEWPORT, getStyleRecord: () => null };

  {
    const engine = createRustLayout({ layoutExports: injectedBinding({ air_layout_relayout: () => 10 }) });
    expectRustLayoutError(
      () => engine.layoutTree(root, baseOpts),
      'AIR_LAYOUT_TREE',
      (err) => {
        assert.equal(err.status, 10, 'relayout status surfaces on the typed error');
        assert.equal(err.details.stage, 'relayout');
        assert.equal(err.details.call, 'air_layout_relayout');
      },
    );
    engine.dispose();
  }
  {
    const core = freshExports();
    const wrapped = { memory: core.memory };
    for (const key of Object.keys(core)) {
      if (key === 'memory') continue;
      wrapped[key] = (...args) => core[key](...args);
    }
    wrapped.air_layout_set_side_tables = () => 36;
    const engine = createRustLayout({ layoutExports: { exports: wrapped, memory: core.memory } });
    expectRustLayoutError(
      () => engine.layoutTree(root, { ...baseOpts, styleRecordV2SideTables: { gridTracks: [] } }),
      'AIR_LAYOUT_INVALID_RECORD',
      (err) => {
        assert.equal(err.status, 36);
        assert.equal(err.details.stage, 'side_tables');
        assert.equal(err.details.call, 'air_layout_set_side_tables');
      },
    );
    engine.dispose();
  }
  {
    const engine = createRustLayout({ layoutExports: injectedBinding({ air_layout_session_new: () => 0 }) });
    expectRustLayoutError(
      () => engine.layoutTree(root, baseOpts),
      'AIR_LAYOUT_SESSION_NEW_FAILED',
      (err) => assert.equal(err.details.stage, 'session'),
    );
    engine.dispose();
  }
  {
    const engine = createRustLayout({ layoutExports: injectedBinding({ air_layout_abi_version: () => 3 }) });
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.available, false, 'wrong layout ABI is reported unavailable');
    assert.equal(caps.wasm.injected, true, 'injected binding is still reported');
    assert.equal(caps.wasm.error.code, 'AIR_LAYOUT_ABI_VERSION', 'capability error code');
    assert.match(caps.wasm.error.message, /expected 2/, 'capability error names the expected ABI');
    expectRustLayoutError(
      () => engine.layoutTree(root, baseOpts),
      'AIR_LAYOUT_ABI_VERSION',
      (err) => {
        assert.equal(err.details.expected, 2);
        assert.equal(err.details.actual, 3);
      },
    );
    engine.dispose();
  }
  {
    const funcs = funcsOnly(freshExports());
    delete funcs.air_layout_relayout;
    const core = freshExports();
    const engine = createRustLayout({ layoutExports: { exports: funcs, memory: core.memory } });
    expectRustLayoutError(
      () => engine.layoutTree(root, baseOpts),
      'AIR_LAYOUT_WASM_INCOMPLETE',
      (err) => assert.ok(err.details.missing.includes('air_layout_relayout'), 'missing export is listed'),
    );
    engine.dispose();
  }
  {
    const core = freshExports();
    const engine = createRustLayout({ layoutExports: { exports: funcsOnly(core), memory: {} } });
    expectRustLayoutError(
      () => engine.layoutTree(root, baseOpts),
      'AIR_LAYOUT_MEMORY_INVALID',
      (err) => assert.equal(err.details.source, 'injected.memory'),
    );
    engine.dispose();
  }
  {
    const core = freshExports();
    const engine = createRustLayout({ layoutExports: { exports: funcsOnly(core), memory: core.memory } });
    engine.dispose();
    expectRustLayoutError(() => engine.layoutTree(root, baseOpts), 'AIR_LAYOUT_DISPOSED');
  }
});

// ---------------------------------------------------------------------------
// 13. Fail-closed: fault-injected style kernel exports
// ---------------------------------------------------------------------------

test('KT08-13 style core adapter fails closed on fault-injected dist exports', () => {
  const tree = gridTree(1);
  const rulesBytes = encodePrecompiledRules({ version: 1, rules: [] });
  const treeBytes = encodeTree(tree.doc, { viewport: VIEWPORT });

  {
    const adapter = createStyleCoreAdapter(injectedBinding({ air_style_resolve: () => 11 }));
    const session = adapter.createSession();
    session.registerRules(rulesBytes);
    session.setTree(treeBytes);
    expectStyleAdapterError(
      () => session.resolve(),
      STYLE_CORE_ADAPTER_ERROR.RESOLVE_FAILED,
      (err) => {
        assert.equal(err.status, 11, 'kernel status 11 is surfaced');
        assert.equal(err.details.operation, 'resolve');
        assert.equal(err.details.status, 11);
      },
    );
    session.dispose();
    adapter.dispose();
  }
  {
    const adapter = createStyleCoreAdapter(injectedBinding({ air_style_session_new: () => 0 }));
    expectStyleAdapterError(
      () => adapter.createSession(),
      STYLE_CORE_ADAPTER_ERROR.SESSION_ALLOC_FAILED,
      (err) => assert.equal(err.details.operation, 'createSession'),
    );
    adapter.dispose();
  }
  {
    const adapter = createStyleCoreAdapter(injectedBinding({ air_style_input_ensure: () => 0 }));
    const session = adapter.createSession();
    expectStyleAdapterError(
      () => session.registerRules(rulesBytes),
      STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
      (err) => {
        assert.equal(err.details.exportName, 'air_style_input_ensure');
        assert.equal(err.details.reason, 'input-ensure-failed');
      },
    );
    session.dispose();
    adapter.dispose();
  }
  {
    const adapter = createStyleCoreAdapter(injectedBinding({ air_style_node_count: () => 1.5 }));
    const session = adapter.createSession();
    session.registerRules(rulesBytes);
    session.setTree(treeBytes);
    session.resolve();
    expectStyleAdapterError(
      () => session.readOutputs(),
      STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
      (err) => {
        assert.equal(err.details.exportName, 'air_style_node_count');
        assert.equal(err.details.actual, 1.5);
      },
    );
    session.dispose();
    adapter.dispose();
  }
  {
    const binding = injectedBinding();
    delete binding.exports.air_style_resolve;
    expectStyleAdapterError(
      () => createStyleCoreAdapter(binding),
      STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      (err) => assert.deepEqual(err.details.missing, ['air_style_resolve']),
    );
  }
  {
    const adapter = createStyleCoreAdapter(injectedBinding());
    adapter.dispose();
    expectStyleAdapterError(
      () => adapter.createSession(),
      STYLE_CORE_ADAPTER_ERROR.DISPOSED,
      (err) => assert.equal(err.details.operation, 'createSession'),
    );
  }
});

// ---------------------------------------------------------------------------
// 14. Invalid inputs and direct wasm status probes fail closed
// ---------------------------------------------------------------------------

test('KT08-14 invalid rules/tree/viewport inputs and direct wasm calls return typed errors or non-zero status', () => {
  {
    const core = freshExports();
    const adapter = createStyleCoreAdapter({ exports: funcsOnly(core), memory: core.memory });
    const session = adapter.createSession();
    expectStyleAdapterError(
      () => session.resolve(),
      STYLE_CORE_ADAPTER_ERROR.RULES_NOT_SET,
      (err) => assert.equal(err.status, 20),
    );
    expectStyleAdapterError(
      () => session.registerRules(new Uint8Array(16).fill(0x41)),
      STYLE_CORE_ADAPTER_ERROR.APR1_REJECTED,
      (err) => {
        assert.equal(err.status, 2);
        assert.equal(err.details.apr1Name, 'BAD_MAGIC');
      },
    );
    session.registerRules(encodePrecompiledRules({ version: 1, rules: [] }));
    expectStyleAdapterError(
      () => session.setTree(new Uint8Array(16).fill(0x42)),
      STYLE_CORE_ADAPTER_ERROR.TREE_REJECTED,
      (err) => {
        assert.equal(err.status, 101);
        assert.equal(err.details.treeName, 'MAGIC');
      },
    );
    session.dispose();
    adapter.dispose();
  }
  {
    const core = freshExports();
    const engine = createRustLayout({ layoutExports: { exports: funcsOnly(core), memory: core.memory } });
    const root = { tag: 'DIV', children: [], record: null };
    for (const viewport of [undefined, null, {}, { width: 0, height: 100 }, { width: Number.NaN, height: 100 }, { width: 100, height: -1 }]) {
      assert.throws(
        () => engine.layoutTree(root, { viewport, getStyleRecord: () => null }),
        (err) => err instanceof TypeError && /viewport/.test(err.message),
        `viewport ${JSON.stringify(viewport)} must fail closed with a TypeError`,
      );
    }
    engine.dispose();
  }
  {
    // Direct wasm calls: refresh memory views after any call that may grow memory.
    const api = freshExports();
    const styleHandle = api.air_style_session_new();
    assert.notEqual(styleHandle, 0, 'style session handle allocated');
    assert.equal(api.air_style_resolve(styleHandle), 20, 'resolve before register_rules = RULES_NOT_SET');
    const garbagePtr = api.air_style_input_ensure(16);
    assert.notEqual(garbagePtr, 0, 'style input staging pointer');
    new Uint8Array(api.memory.buffer, garbagePtr, 16).fill(0x41);
    assert.equal(api.air_style_register_rules(styleHandle, garbagePtr, 16), 2, 'garbage APR1 = BAD_MAGIC');
    const garbageTreePtr = api.air_style_input_ensure(16);
    assert.notEqual(garbageTreePtr, 0, 'style input staging pointer (tree)');
    new Uint8Array(api.memory.buffer, garbageTreePtr, 16).fill(0x42);
    assert.equal(api.air_style_set_tree(styleHandle, garbageTreePtr, 16), 101, 'garbage AST1 = MAGIC');
    assert.equal(api.air_style_resolve(0), 10, 'bad style session handle = BAD_HANDLE');
    api.air_style_session_free(styleHandle);

    const layoutHandle = api.air_layout_session_new();
    assert.notEqual(layoutHandle, 0, 'layout session handle allocated');
    const garbageWordsPtr = api.air_layout_input_ensure_capacity(64);
    assert.notEqual(garbageWordsPtr, 0, 'layout input staging pointer');
    new Uint32Array(api.memory.buffer, garbageWordsPtr, 16).fill(0xdeadbeef);
    assert.equal(
      api.air_layout_set_side_tables(layoutHandle, garbageWordsPtr, 16),
      36,
      'garbage side-table stream = INVALID_RECORD',
    );
    assert.equal(api.air_layout_relayout(layoutHandle, 0, 0, 0), 29, 'null header pointer = NULL_POINTER');
    assert.equal(
      api.air_layout_set_tree(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
      32,
      'bad layout session handle = INVALID_HANDLE',
    );
    api.air_layout_session_free(layoutHandle);
  }
});

// ---------------------------------------------------------------------------
// 15. Hygiene: export surface, immutability of wasm exports, determinism
// ---------------------------------------------------------------------------

test('KT08-15 dist export surface, non-writable wasm exports, determinism and module hygiene', () => {
  const real = freshExports();
  const names = Object.keys(real);
  assert.equal(names.length, 325, 'committed dist export count (324 functions + memory)');
  assert.equal(real.air_core_abi_version(), 5, 'core ABI version');
  assert.equal(real.air_core_capabilities(), 0x7ffffffe, 'core capabilities mask');
  assert.equal(real.air_layout_abi_version(), 2, 'layout ABI version');
  assert.equal(real.air_style_abi_version(), 1, 'style ABI version');
  assert.equal(names.filter((name) => name.startsWith('air_layout_')).length, 54, 'layout export count');
  assert.equal(names.filter((name) => name.startsWith('air_style_')).length, 104, 'style export count');
  assert.ok(
    names.some((name) => /^air_style_extras_/.test(name)),
    'M591 air_style_extras_* exports are present on the unified core',
  );

  // WebAssembly exports are non-writable: fault injection must build a plain
  // wrapper object instead of assigning onto the instance exports.
  const descriptor = Object.getOwnPropertyDescriptor(real, 'air_layout_relayout');
  assert.equal(descriptor.writable, false, 'wasm export property is non-writable');
  assert.equal(descriptor.configurable, false, 'wasm export property is non-configurable');
  assert.throws(() => {
    'use strict';
    real.air_layout_relayout = () => 0;
  }, TypeError, 'assigning to a wasm export throws in strict mode');
  const spread = { ...real, air_layout_relayout: () => 10 };
  assert.equal(spread.air_layout_relayout(), 10, 'spread copy allows overriding an export');
  assert.equal(typeof real.air_layout_relayout, 'function', 'original export is unchanged');

  // Determinism: two fresh instances resolve and lay out byte-identically.
  const rules = [
    { selector: '.g', decls: { display: 'grid', 'grid-template-columns': 'repeat(3, 1fr)', gap: '10px', width: '300px' } },
    { selector: '.k', decls: { height: '10px' } },
  ];
  const firstTree = gridTree(4);
  const secondTree = gridTree(4);
  const first = resolveStyle(rules, firstTree.doc);
  const second = resolveStyle(rules, secondTree.doc);
  assert.deepEqual(first.out.errors, second.out.errors, 'per-node errors deterministic');
  assert.deepEqual(
    first.out.records.map((row) => Array.from(row)),
    second.out.records.map((row) => Array.from(row)),
    '128-word StyleRecord v2 rows deterministic',
  );
  assert.equal(
    Buffer.compare(Buffer.from(first.out.sideBytes), Buffer.from(second.out.sideBytes)),
    0,
    'UST1 side-table bytes deterministic',
  );

  const firstLayout = layoutWithKernel(rules, firstTree.doc);
  const secondLayout = layoutWithKernel(rules, secondTree.doc);
  for (let i = 1; i <= 4; i += 1) {
    const a = firstLayout.result.nodes.get(firstLayout.wrappers[i]);
    const b = secondLayout.result.nodes.get(secondLayout.wrappers[i]);
    assertBox(a, [b.x, b.y, b.w, b.h], `deterministic box ${i}`);
  }

  // Engine result cache serves the identical nodes map on a repeated pass.
  const coreA = freshExports();
  const engine = createWasmLayoutAdapter({ layoutExports: { exports: funcsOnly(coreA), memory: coreA.memory } });
  try {
    const { out, sideTables } = resolveStyle(rules, gridTree(4).doc);
    const { root } = wrapLayoutNodes(gridTree(4).doc, out.records);
    const callOptions = {
      viewport: VIEWPORT,
      getStyleRecord: (node) => (node && node.record ? node.record : null),
      styleRecordV2SideTables: sideTables,
    };
    const pass1 = engine.layoutTree(root, callOptions);
    const pass2 = engine.layoutTree(root, callOptions);
    assert.equal(pass1.nodes, pass2.nodes, 'second identical pass hits the result cache');
    const stats = engine.getStats();
    assert.equal(stats.layoutPasses, 1, 'one underlying kernel layout pass');
    assert.equal(stats.cacheHits, 1, 'one cache hit');
    assert.equal(stats.cacheMisses, 1, 'one cache miss');
  } finally {
    engine.dispose();
  }

  // Module hygiene: this suite never imports the JS value/resolver oracles.
  const source = fs.readFileSync(new URL(import.meta.url), 'utf8');
  assert.equal(source.includes('\r'), false, 'test file uses LF endings only');
  const importSpecifiers = [...source.matchAll(/(?:^|\n)\s*import\b[^;]*?from\s+['"]([^'"]+)['"]/g)]
    .map((match) => match[1]);
  const allowedTestImports = new Set([
    'node:assert/strict',
    'node:fs',
    'node:test',
    '../../src/air-contracts/style-record-v2.mjs',
    '../../src/air-contracts/style-side-tables-core.mjs',
    '../../src/air-contracts/style-side-tables-kernel-codec.mjs',
    '../../src/air-layout/engine.mjs',
    '../../src/air-layout/rust-layout.mjs',
    '../../src/air-style/kernel-resolver.mjs',
    '../../src/air-style/kernel-tree-encode.mjs',
    '../../src/air-style/style-core-adapter.mjs',
    '../../tools/air-compiler/precompiled-rules.mjs',
  ]);
  assert.ok(importSpecifiers.length > 0, 'test file declares its static imports');
  for (const spec of importSpecifiers) {
    assert.equal(
      allowedTestImports.has(spec),
      true,
      `test import specifier must be on the positive allowlist (got ${spec})`,
    );
  }
  assert.deepEqual(
    [...new Set(importSpecifiers)].sort(),
    [...allowedTestImports].sort(),
    'test import specifier set equals the positive allowlist',
  );
  assert.equal(
    allowedTestImports.has('./evil-external-value-parser.mjs'),
    false,
    'allowlist predicate rejects a forged specifier outside the allowlist',
  );
  assert.equal(/\bnew\s+StyleResolver\b/.test(source), false, 'must not construct StyleResolver');
  assert.ok(source.includes('crates/audit-core/dist/audit_core.wasm'), 'suite pins the committed dist wasm path');
});
