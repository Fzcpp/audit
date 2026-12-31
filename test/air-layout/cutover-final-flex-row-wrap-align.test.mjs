// M60 / KT07: kernel-only verification of flex row wrap layout (justify-content,
// align-items, align-self, align-content, gaps, margins, padding, grow, order,
// reverse axes) on the committed unified core
// `crates/audit-core/dist-v5/audit_core.wasm` (291 exports, core ABI 5,
// layout ABI 2, capabilities 0x7ffffffe).
//
// Every geometry expectation below is a literal derived from CSS Flexbox /
// Box Alignment semantics and cross-checked against Chromium; nothing compares
// a kernel result to a JS oracle or to itself. Coverage runs through the public
// facade (`createRustLayout` / `createLayoutEngine` / `createWasmLayoutAdapter`),
// direct `air_layout_*` wasm exports with explicit ptr/len memory staging, and
// the committed style kernel (`air_style_*`) as the record producer. No JS
// style oracle or resolver module is imported.
//
// Known kernel-vs-CSS divergences filed via tower findings (kept out of the
// assertions so this suite pins only verified spec-correct behavior):
//   1. align-content is ignored on a single-line flex-wrap container because
//      flex.rs gates line distribution on `lines.len() > 1`;
//   2. `flex-direction: column` + `flex-wrap: wrap` forces every line cross
//      size to the full container cross extent, pushing line 2+ outside the
//      container and disabling align-content;
//   3. unset align-content (initial `normal` == stretch for flex) leaves
//      wrapped lines packed while explicit `normal` / `stretch` grows them.
// Multi-line fixtures therefore set align-content explicitly.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createRustLayout, RustLayoutError } from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine, createWasmLayoutAdapter } from '../../src/air-layout/engine.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { encodeTree } from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const wasmBytes = new Uint8Array(readFileSync(WASM_URL));
const wasmModule = new WebAssembly.Module(wasmBytes);
const core = loadCoreWasm({ wasmBytes, abi: 5 });
const API = core.exports;
const MEMORY = core.exports.memory;
const VIEWPORT = { width: 800, height: 600 };
const EPS = 1e-4;
const OUTPUT_STRIDE = 136;
const EMPTY_RULES = encodePrecompiledRules({ version: 1, rules: [] });

function styleNode(style, children = []) {
  const node = {
    tag: 'DIV',
    tagName: 'DIV',
    nodeType: 1,
    styleRecordV2: encodeStyleRecordV2(style),
    childNodes: [],
    children: [],
  };
  node.childNodes = children;
  node.children = children;
  return node;
}

function textNode(value) {
  return {
    nodeType: 3,
    tag: '#TEXT',
    tagName: '#TEXT',
    textContent: value,
    text: value,
    childNodes: [],
    children: [],
  };
}

function layoutWithCore(root, callOptions = {}, engineOptions = {}) {
  const engine = createRustLayout({ layoutCore: core, ...engineOptions });
  try {
    return engine.layoutTree(root, { viewport: VIEWPORT, ...callOptions });
  } finally {
    engine.dispose();
  }
}

function boxOf(result, node) {
  const box = result.nodes.get(node);
  assert.ok(box, 'node has a layout box');
  return [box.x, box.y, box.w, box.h];
}

function assertBox(actual, expected, label) {
  assert.equal(actual.length, 4, `${label}: box tuple`);
  for (let i = 0; i < 4; i += 1) {
    const diff = Math.abs(actual[i] - expected[i]);
    assert.ok(
      Number.isFinite(actual[i]) && diff <= EPS,
      `${label}: [${actual.join(', ')}] != [${expected.join(', ')}]`,
    );
  }
}

// 120x100 flex row wrap container: justify-content center, align-items center,
// align-content flex-start; children 60x20, 60x30, 60x20 -> line 0 (a,b),
// line 1 (c). Verified against Chromium: [0,5],[60,0],[30,30].
function wrapFixture() {
  const a = styleNode({ width: 60, height: 20, display: 'block' });
  const b = styleNode({ width: 60, height: 30, display: 'block' });
  const c = styleNode({ width: 60, height: 20, display: 'block' });
  const root = styleNode({
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignItems: 'center',
    alignContent: 'flex-start',
    width: 120,
    height: 100,
  }, [a, b, c]);
  return { root, kids: [a, b, c] };
}

function spreadExports(overrides = {}, removals = []) {
  const wrapped = { ...API };
  for (const name of removals) delete wrapped[name];
  return Object.assign(wrapped, overrides);
}

function expectRustLayoutError(fn, code, check) {
  let thrown = null;
  try {
    fn();
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, `expected RustLayoutError(${code})`);
  assert.ok(
    thrown instanceof RustLayoutError,
    `expected RustLayoutError, got ${thrown && thrown.name}: ${thrown && thrown.message}`,
  );
  assert.equal(thrown.code, code, `error code ${thrown.code} != ${code}: ${thrown.message}`);
  if (check) check(thrown);
  return thrown;
}

// Direct `air_layout_*` ABI driver. All staging happens through
// `air_layout_input_ensure_capacity`; every memory view is rebuilt from the
// current `api.memory.buffer` because the arena may grow memory between calls.
function rawLayout(api, rootWords, childRows) {
  const rows = [rootWords, ...childRows];
  const n = rows.length;
  const flat = new Uint32Array(n * 128);
  for (let i = 0; i < n; i += 1) flat.set(rows[i], i * 128);

  const handle = api.air_layout_session_new() >>> 0;
  assert.notEqual(handle, 0, 'air_layout_session_new');
  try {
    const base = api.air_layout_input_ensure_capacity(16384 + flat.length * 4) >>> 0;
    assert.notEqual(base, 0, 'air_layout_input_ensure_capacity');
    let cursor = 0;
    const alloc = (bytes, align = 4) => {
      cursor = Math.ceil(cursor / align) * align;
      const ptr = base + cursor;
      cursor += Math.max(bytes, 1);
      return ptr;
    };
    const put = (ptr, writer) => writer(new DataView(api.memory.buffer), ptr);

    const headerPtr = alloc(48, 4);
    put(headerPtr, (dv, p) => {
      dv.setUint32(p + 0, 2, true); // ABI v2
      dv.setUint32(p + 4, 1, true); // full header
      dv.setFloat32(p + 8, VIEWPORT.width, true);
      dv.setFloat32(p + 12, VIEWPORT.height, true);
      dv.setFloat32(p + 16, 16, true); // root font size
      dv.setUint32(p + 20, n, true);
      dv.setUint32(p + 24, n, true);
      dv.setUint32(p + 28, 0, true); // text runs
      dv.setUint32(p + 32, 0xffffffff, true); // no default font asset
      dv.setFloat32(p + 36, 0, true);
      dv.setFloat32(p + 40, 0, true);
      dv.setFloat32(p + 44, 1, true); // dpr
    });
    const parentPtr = alloc(n * 4, 4);
    put(parentPtr, (dv, p) => {
      dv.setInt32(p, -1, true);
      for (let i = 1; i < n; i += 1) dv.setInt32(p + i * 4, 0, true);
    });
    const styleIdPtr = alloc(n * 4, 4);
    put(styleIdPtr, (dv, p) => {
      for (let i = 0; i < n; i += 1) dv.setUint32(p + i * 4, i, true);
    });
    const flagsPtr = alloc(n * 4, 4);
    put(flagsPtr, (dv, p) => {
      for (let i = 0; i < n; i += 1) dv.setUint32(p + i * 4, 0, true);
    });
    const textRunPtr = alloc(n * 4, 4);
    put(textRunPtr, (dv, p) => {
      for (let i = 0; i < n; i += 1) dv.setUint32(p + i * 4, 0xffffffff, true);
    });
    const intrinsicWPtr = alloc(n * 4, 4);
    put(intrinsicWPtr, (dv, p) => {
      for (let i = 0; i < n; i += 1) dv.setFloat32(p + i * 4, 0, true);
    });
    const intrinsicHPtr = alloc(n * 4, 4);
    put(intrinsicHPtr, (dv, p) => {
      for (let i = 0; i < n; i += 1) dv.setFloat32(p + i * 4, 0, true);
    });
    const colSpanPtr = alloc(n * 2, 2);
    put(colSpanPtr, (dv, p) => {
      for (let i = 0; i < n; i += 1) dv.setUint16(p + i * 2, 1, true);
    });
    const rowSpanPtr = alloc(n * 2, 2);
    put(rowSpanPtr, (dv, p) => {
      for (let i = 0; i < n; i += 1) dv.setUint16(p + i * 2, 1, true);
    });
    const externalPtr = alloc(n * 4, 4);
    put(externalPtr, (dv, p) => {
      for (let i = 0; i < n; i += 1) dv.setUint32(p + i * 4, i, true);
    });
    const styleTablePtr = alloc(flat.length * 4, 4);
    put(styleTablePtr, (dv, p) => {
      for (let i = 0; i < flat.length; i += 1) dv.setUint32(p + i * 4, flat[i] >>> 0, true);
    });

    const setStatus = api.air_layout_set_tree(
      handle,
      headerPtr,
      parentPtr,
      styleIdPtr,
      flagsPtr,
      textRunPtr,
      intrinsicWPtr,
      intrinsicHPtr,
      colSpanPtr,
      rowSpanPtr,
      externalPtr,
      styleTablePtr,
    ) >>> 0;
    let relayoutStatus = null;
    let stride = 0;
    const boxes = new Array(n).fill(null);
    if (setStatus === 0) {
      const dirtyPtr = alloc(n * 4, 4);
      put(dirtyPtr, (dv, p) => {
        for (let i = 0; i < n; i += 1) dv.setUint32(p + i * 4, i, true);
      });
      relayoutStatus = api.air_layout_relayout(handle, headerPtr, dirtyPtr, n) >>> 0;
      if (relayoutStatus === 0) {
        stride = api.air_layout_output_stride() >>> 0;
        const count = api.air_layout_output_count(handle) >>> 0;
        const outPtr = api.air_layout_output_ptr(handle) >>> 0;
        const dv = new DataView(api.memory.buffer);
        for (let i = 0; i < count; i += 1) {
          const row = outPtr + i * stride;
          const extId = dv.getUint32(row + 132, true);
          const box = [
            dv.getFloat32(row + 8, true),
            dv.getFloat32(row + 12, true),
            dv.getFloat32(row + 16, true),
            dv.getFloat32(row + 20, true),
          ];
          if (extId < n) boxes[extId] = box;
        }
      }
    }
    return { setStatus, relayoutStatus, stride, boxes };
  } finally {
    api.air_layout_session_free(handle);
  }
}

// Publish StyleRecord v2 rows from the committed style kernel (`air_style_*`)
// for a CSS-declaration AST and hand the records to the layout kernel.
function publishStyleRecords(api, ast) {
  const treeBytes = encodeTree(ast, { viewport: VIEWPORT });
  const handle = api.air_style_session_new() >>> 0;
  assert.notEqual(handle, 0, 'air_style_session_new');
  try {
    const stage = (bytes) => {
      const ptr = api.air_style_input_ensure(bytes.length) >>> 0;
      assert.notEqual(ptr, 0, 'air_style_input_ensure');
      new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes);
      return ptr;
    };
    const rulesStatus = api.air_style_register_rules(handle, stage(EMPTY_RULES), EMPTY_RULES.length) >>> 0;
    assert.equal(rulesStatus, 0, 'air_style_register_rules status');
    const treeStatus = api.air_style_set_tree(handle, stage(treeBytes), treeBytes.length) >>> 0;
    assert.equal(treeStatus, 0, 'air_style_set_tree status');
    const resolveStatus = api.air_style_resolve(handle) >>> 0;
    assert.equal(resolveStatus, 0, 'air_style_resolve status');
    const nodeCount = api.air_style_node_count(handle) >>> 0;
    const stylesPtr = api.air_style_styles_ptr(handle) >>> 0;
    const flat = new Uint32Array(api.memory.buffer, stylesPtr, nodeCount * 128);
    const records = [];
    for (let i = 0; i < nodeCount; i += 1) records.push(flat.slice(i * 128, (i + 1) * 128));
    return { nodeCount, records };
  } finally {
    api.air_style_session_free(handle);
  }
}

function buildDomFromRecords(ast, records) {
  let index = 0;
  const build = (node) => {
    const dom = {
      tag: node.tagName,
      tagName: node.tagName,
      nodeType: 1,
      childNodes: [],
      children: [],
      styleRecordV2: records[index],
    };
    index += 1;
    dom.childNodes = (node.childNodes || []).map(build);
    dom.children = dom.childNodes;
    return dom;
  };
  return build(ast);
}

// ---------------------------------------------------------------------------
// Green: flex row wrap geometry (literal CSS expectations)
// ---------------------------------------------------------------------------

test('flex row wrap: justify-content center + align-items center across two lines', () => {
  const { root, kids } = wrapFixture();
  const res = layoutWithCore(root);
  assertBox(boxOf(res, root), [0, 0, 120, 100], 'container');
  assertBox(boxOf(res, kids[0]), [0, 5, 60, 20], 'a: centered in 30px line 0');
  assertBox(boxOf(res, kids[1]), [60, 0, 60, 30], 'b: line 0 tallest, y=0');
  assertBox(boxOf(res, kids[2]), [30, 30, 60, 20], 'c: line 1 starts at y=30, horizontally centered');
});

test('justify-content on a single wrapped line: all six keywords', () => {
  const cases = [
    ['flex-start', [0, 0], [40, 0]],
    ['center', [60, 0], [100, 0]],
    ['flex-end', [120, 0], [160, 0]],
    ['space-between', [0, 0], [160, 0]],
    ['space-around', [30, 0], [130, 0]],
    ['space-evenly', [40, 0], [120, 0]],
  ];
  for (const [justifyContent, ax, bx] of cases) {
    const a = styleNode({ width: 40, height: 10, display: 'block' });
    const b = styleNode({ width: 40, height: 10, display: 'block' });
    const root = styleNode({
      display: 'flex',
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent,
      alignItems: 'flex-start',
      alignContent: 'flex-start',
      width: 200,
      height: 60,
    }, [a, b]);
    const res = layoutWithCore(root);
    assertBox(boxOf(res, a), [...ax, 40, 10], `${justifyContent}: a`);
    assertBox(boxOf(res, b), [...bx, 40, 10], `${justifyContent}: b`);
  }
});

test('justify-content distributes each wrapped line independently across two lines', () => {
  const cases = [
    ['flex-start', [[0, 0], [40, 0], [0, 10], [40, 10]]],
    ['center', [[10, 0], [50, 0], [10, 10], [50, 10]]],
    ['flex-end', [[20, 0], [60, 0], [20, 10], [60, 10]]],
    ['space-between', [[0, 0], [60, 0], [0, 10], [60, 10]]],
    ['space-around', [[5, 0], [55, 0], [5, 10], [55, 10]]],
    ['space-evenly', [[20 / 3, 0], [160 / 3, 0], [20 / 3, 10], [160 / 3, 10]]],
  ];
  for (const [justifyContent, expected] of cases) {
    const kids = [
      styleNode({ width: 40, height: 10, display: 'block' }),
      styleNode({ width: 40, height: 10, display: 'block' }),
      styleNode({ width: 40, height: 10, display: 'block' }),
      styleNode({ width: 40, height: 10, display: 'block' }),
    ];
    const root = styleNode({
      display: 'flex',
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent,
      alignItems: 'flex-start',
      alignContent: 'flex-start',
      width: 100,
      height: 100,
    }, kids);
    const res = layoutWithCore(root);
    kids.forEach((kid, i) => {
      assertBox(boxOf(res, kid), [...expected[i], 40, 10], `${justifyContent}: child ${i}`);
    });
  }
});

test('align-items aligns mixed-height items within a single wrapped line', () => {
  const cases = [
    ['flex-start', [0, 0], [50, 0]],
    ['center', [0, 10], [50, 0]],
    ['flex-end', [0, 20], [50, 0]],
    ['stretch', [0, 0], [50, 0]],
    ['baseline', [0, 20], [50, 0]],
  ];
  for (const [alignItems, ay, by] of cases) {
    const a = styleNode({ width: 50, height: 20, display: 'block' });
    const b = styleNode({ width: 50, height: 40, display: 'block' });
    const root = styleNode({
      display: 'flex',
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'flex-start',
      alignItems,
      alignContent: 'flex-start',
      width: 200,
      height: 100,
    }, [a, b]);
    const res = layoutWithCore(root);
    assertBox(boxOf(res, a), [...ay, 50, 20], `align-items ${alignItems}: a`);
    assertBox(boxOf(res, b), [...by, 50, 40], `align-items ${alignItems}: b`);
  }
});

test('align-items applies per wrapped line (two lines, mixed heights)', () => {
  const expectedByMode = {
    center: [[0, 10, 50, 20], [50, 0, 50, 40], [0, 40, 50, 30], [50, 50, 50, 10]],
    'flex-end': [[0, 20, 50, 20], [50, 0, 50, 40], [0, 40, 50, 30], [50, 60, 50, 10]],
  };
  for (const [alignItems, expected] of Object.entries(expectedByMode)) {
    const kids = [
      styleNode({ width: 50, height: 20, display: 'block' }),
      styleNode({ width: 50, height: 40, display: 'block' }),
      styleNode({ width: 50, height: 30, display: 'block' }),
      styleNode({ width: 50, height: 10, display: 'block' }),
    ];
    const root = styleNode({
      display: 'flex',
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'flex-start',
      alignItems,
      alignContent: 'flex-start',
      width: 120,
      height: 200,
    }, kids);
    const res = layoutWithCore(root);
    kids.forEach((kid, i) => assertBox(boxOf(res, kid), expected[i], `${alignItems}: child ${i}`));
  }
});

test('align-self overrides align-items per item across wrapped lines', () => {
  const a = styleNode({ width: 50, height: 20, display: 'block' });
  const b = styleNode({ width: 50, height: 40, display: 'block', alignSelf: 'flex-end' });
  const c = styleNode({ width: 50, height: 30, display: 'block' });
  const d = styleNode({ width: 50, height: 10, display: 'block', alignSelf: 'flex-start' });
  const root = styleNode({
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-start',
    alignItems: 'center',
    alignContent: 'flex-start',
    width: 120,
    height: 200,
  }, [a, b, c, d]);
  const res = layoutWithCore(root);
  assertBox(boxOf(res, a), [0, 10, 50, 20], 'a: inherits align-items center in 40px line');
  assertBox(boxOf(res, b), [50, 0, 50, 40], 'b: align-self flex-end in 40px line');
  assertBox(boxOf(res, c), [0, 40, 50, 30], 'c: line 1 cross 30, centered 0 offset');
  assertBox(boxOf(res, d), [50, 40, 50, 10], 'd: align-self flex-start overrides center');
});

test('align-items stretch fills each wrapped line cross size and respects max-height', () => {
  {
    const a = styleNode({ width: 50, display: 'block' }, [styleNode({ width: 20, height: 20, display: 'block' })]);
    const b = styleNode({ width: 50, height: 40, display: 'block' });
    const c = styleNode({ width: 50, display: 'block' }, [styleNode({ width: 20, height: 20, display: 'block' })]);
    const d = styleNode({ width: 50, height: 30, display: 'block' });
    const root = styleNode({
      display: 'flex',
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'flex-start',
      alignItems: 'stretch',
      alignContent: 'flex-start',
      width: 120,
      height: 200,
    }, [a, b, c, d]);
    const res = layoutWithCore(root);
    assertBox(boxOf(res, a), [0, 0, 50, 40], 'a stretches to line 0 cross size 40');
    assertBox(boxOf(res, b), [50, 0, 50, 40], 'b keeps explicit 40');
    assertBox(boxOf(res, c), [0, 40, 50, 30], 'c stretches to line 1 cross size 30');
    assertBox(boxOf(res, d), [50, 40, 50, 30], 'd keeps explicit 30');
  }
  {
    const a = styleNode({ width: 50, display: 'block', maxHeight: 25 }, [styleNode({ width: 20, height: 20, display: 'block' })]);
    const b = styleNode({ width: 50, height: 60, display: 'block' });
    const root = styleNode({
      display: 'flex',
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'flex-start',
      alignItems: 'stretch',
      alignContent: 'flex-start',
      width: 120,
      height: 200,
    }, [a, b]);
    const res = layoutWithCore(root);
    assertBox(boxOf(res, a), [0, 0, 50, 25], 'stretch target clamped by max-height');
    assertBox(boxOf(res, b), [50, 0, 50, 60], 'sibling keeps explicit height');
  }
});

test('row-gap and column-gap feed wrapped line breaking and space-between', () => {
  const a = styleNode({ width: 40, height: 10, display: 'block' });
  const b = styleNode({ width: 40, height: 10, display: 'block' });
  const c = styleNode({ width: 40, height: 10, display: 'block' });
  const root = styleNode({
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    alignContent: 'flex-start',
    columnGap: 10,
    rowGap: 5,
    width: 130,
    height: 100,
  }, [a, b, c]);
  const res = layoutWithCore(root);
  assertBox(boxOf(res, a), [0, 0, 40, 10], 'a');
  assertBox(boxOf(res, b), [90, 0, 40, 10], 'b: 130 - 40 = 90 after space-between');
  assertBox(boxOf(res, c), [0, 15, 40, 10], 'c: line 1 at row-gap 5 below line 0');
});

test('container padding offsets the content box for justify-content', () => {
  const mk = (justifyContent) => {
    const a = styleNode({ width: 40, height: 10, display: 'block' });
    const b = styleNode({ width: 40, height: 10, display: 'block' });
    const root = styleNode({
      display: 'flex',
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent,
      alignItems: 'flex-start',
      alignContent: 'flex-start',
      width: 200,
      height: 60,
      paddingTop: 5,
      paddingLeft: 10,
      paddingRight: 20,
    }, [a, b]);
    return { root, a, b, res: layoutWithCore(root) };
  };
  {
    const { root, a, b, res } = mk('space-between');
    assertBox(boxOf(res, root), [0, 0, 230, 65], 'border box includes padding');
    assertBox(boxOf(res, a), [10, 5, 40, 10], 'a starts at padding-left/top');
    assertBox(boxOf(res, b), [170, 5, 40, 10], 'b ends at 230 - 20 padding-right - 40');
  }
  {
    const { a, b, res } = mk('center');
    // Content box 200 wide (content-box), free = 120, centered lead 60 ->
    // a at padding-left 10 + 60 = 70, b at 70 + 40 = 110.
    assertBox(boxOf(res, a), [70, 5, 40, 10], 'a centered inside the 200px content box plus 10px padding');
    assertBox(boxOf(res, b), [110, 5, 40, 10], 'second centered item');
  }
});

test('item margins participate in the space-between free space', () => {
  {
    const kids = [
      styleNode({ width: 40, height: 10, display: 'block', marginLeft: 5, marginRight: 5 }),
      styleNode({ width: 40, height: 10, display: 'block', marginLeft: 5, marginRight: 5 }),
      styleNode({ width: 40, height: 10, display: 'block', marginLeft: 5, marginRight: 5 }),
    ];
    const root = styleNode({
      display: 'flex',
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'flex-start',
      alignContent: 'flex-start',
      width: 200,
      height: 60,
    }, kids);
    const res = layoutWithCore(root);
    assertBox(boxOf(res, kids[0]), [5, 0, 40, 10], 'a: left margin 5');
    assertBox(boxOf(res, kids[1]), [80, 0, 40, 10], 'b: centered by space-between');
    assertBox(boxOf(res, kids[2]), [155, 0, 40, 10], 'c: right margin 5 to 200');
  }
  {
    const kids = [
      styleNode({ width: 40, height: 10, display: 'block', marginLeft: 5, marginRight: 5 }),
      styleNode({ width: 40, height: 10, display: 'block', marginLeft: 5, marginRight: 5 }),
      styleNode({ width: 40, height: 10, display: 'block', marginLeft: 5, marginRight: 5 }),
    ];
    const root = styleNode({
      display: 'flex',
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'flex-start',
      alignContent: 'flex-start',
      width: 140,
      height: 60,
    }, kids);
    const res = layoutWithCore(root);
    assertBox(boxOf(res, kids[0]), [5, 0, 40, 10], 'a: 5 + 40 + 5 = 50');
    assertBox(boxOf(res, kids[1]), [95, 0, 40, 10], 'b: wraps to line 0 right edge 140 - 5 - 40');
    assertBox(boxOf(res, kids[2]), [5, 10, 40, 10], 'c: line 1 (5+40+5 + 5+40+5 + 5+40+5 = 150 > 140)');
  }
});

test('flex-grow distributes free space inside each wrapped line', () => {
  const a = styleNode({ width: 40, flexGrow: 1, height: 20, display: 'block' });
  const b = styleNode({ width: 40, height: 20, display: 'block' });
  const c = styleNode({ width: 40, flexGrow: 2, height: 20, display: 'block' });
  const root = styleNode({
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-start',
    alignItems: 'flex-start',
    alignContent: 'flex-start',
    width: 100,
    height: 200,
  }, [a, b, c]);
  const res = layoutWithCore(root);
  assertBox(boxOf(res, a), [0, 0, 60, 20], 'a grows by 20 of 40 free on line 0');
  assertBox(boxOf(res, b), [60, 0, 40, 20], 'b stays 40');
  assertBox(boxOf(res, c), [0, 20, 100, 20], 'c alone on line 1 grows to full 100');
});

test('order reorders items before line breaking with justify-content center', () => {
  const a = styleNode({ width: 60, height: 20, display: 'block' });
  const b = styleNode({ width: 60, height: 20, display: 'block' });
  const c = styleNode({ width: 60, height: 20, display: 'block', order: -1 });
  const root = styleNode({
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignItems: 'flex-start',
    alignContent: 'flex-start',
    width: 120,
    height: 100,
  }, [a, b, c]);
  const res = layoutWithCore(root);
  assertBox(boxOf(res, c), [0, 0, 60, 20], 'c first on line 0');
  assertBox(boxOf(res, a), [60, 0, 60, 20], 'a second on line 0');
  assertBox(boxOf(res, b), [30, 20, 60, 20], 'b wraps to centered line 1');
});

test('row-reverse + wrap keeps the main axis reversed per line while centering', () => {
  const a = styleNode({ width: 60, height: 20, display: 'block' });
  const b = styleNode({ width: 60, height: 30, display: 'block' });
  const c = styleNode({ width: 60, height: 20, display: 'block' });
  const root = styleNode({
    display: 'flex',
    flexDirection: 'row-reverse',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignItems: 'center',
    alignContent: 'flex-start',
    width: 120,
    height: 100,
  }, [a, b, c]);
  const res = layoutWithCore(root);
  assertBox(boxOf(res, a), [60, 5, 60, 20], 'a: main-start reversed to right, centered in 30px line');
  assertBox(boxOf(res, b), [0, 0, 60, 30], 'b: tallest on line 0 at y=0');
  assertBox(boxOf(res, c), [30, 30, 60, 20], 'c: line 1 centered horizontally');
});

test('wrap-reverse mirrors the line stack and applies justify-content per line', () => {
  const cases = [
    ['flex-start', [0, 80], [60, 80], [0, 60]],
    ['center', [0, 80], [60, 80], [30, 60]],
    ['flex-end', [0, 80], [60, 80], [60, 60]],
  ];
  for (const [justifyContent, ax, bx, cx] of cases) {
    const a = styleNode({ width: 60, height: 20, display: 'block' });
    const b = styleNode({ width: 60, height: 20, display: 'block' });
    const c = styleNode({ width: 60, height: 20, display: 'block' });
    const root = styleNode({
      display: 'flex',
      flexDirection: 'row',
      flexWrap: 'wrap-reverse',
      justifyContent,
      alignItems: 'flex-start',
      alignContent: 'flex-start',
      width: 120,
      height: 100,
    }, [a, b, c]);
    const res = layoutWithCore(root);
    assertBox(boxOf(res, a), [...ax, 60, 20], `${justifyContent}: a on physical top line`);
    assertBox(boxOf(res, b), [...bx, 60, 20], `${justifyContent}: b on physical top line`);
    assertBox(boxOf(res, c), [...cx, 60, 20], `${justifyContent}: c on second physical line`);
  }
});

test('wrap-reverse align-content modes mirror against the definite cross size', () => {
  const cases = [
    ['flex-start', [180, 160, 140]],
    ['center', [110, 90, 70]],
    ['flex-end', [40, 20, 0]],
    ['space-between', [180, 90, 0]],
  ];
  for (const [alignContent, ys] of cases) {
    const kids = [
      styleNode({ width: 60, height: 20, display: 'block' }),
      styleNode({ width: 60, height: 20, display: 'block' }),
      styleNode({ width: 60, height: 20, display: 'block' }),
    ];
    const root = styleNode({
      display: 'flex',
      flexDirection: 'row',
      flexWrap: 'wrap-reverse',
      justifyContent: 'flex-start',
      alignItems: 'flex-start',
      alignContent,
      width: 100,
      height: 200,
    }, kids);
    const res = layoutWithCore(root);
    kids.forEach((kid, i) => assertBox(boxOf(res, kid), [0, ys[i], 60, 20], `align-content ${alignContent}: child ${i}`));
  }
});

test('wrap-reverse two-line center/center/center stays inside the container', () => {
  const a = styleNode({ width: 60, height: 20, display: 'block' });
  const b = styleNode({ width: 60, height: 30, display: 'block' });
  const c = styleNode({ width: 60, height: 20, display: 'block' });
  const root = styleNode({
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap-reverse',
    justifyContent: 'center',
    alignItems: 'center',
    alignContent: 'center',
    width: 120,
    height: 100,
  }, [a, b, c]);
  const res = layoutWithCore(root);
  // Lines: line 0 (a,b) cross 30, line 1 (c) cross 20; total 50, free cross 50,
  // centered lead 25. Mirroring across the 100px cross size gives line 0
  // physical start 100 - 25 - 30 = 45 (a centered inside it at 45 + 5 = 50)
  // and line 1 physical start 100 - 25 - 20 = 55 -> mirrored to 25.
  assertBox(boxOf(res, a), [0, 50, 60, 20], 'a: centered inside the 30px physical line 0');
  assertBox(boxOf(res, b), [60, 45, 60, 30], 'b: tallest item of line 0 at y=45');
  assertBox(boxOf(res, c), [30, 25, 60, 20], 'c: line 1 mirrored to y=25 and centered horizontally');
});

test('align-content stretch grows wrapped lines to fill the definite cross size', () => {
  const a = styleNode({ width: 60, display: 'block' }, [styleNode({ width: 20, height: 20, display: 'block' })]);
  const b = styleNode({ width: 60, display: 'block' }, [styleNode({ width: 20, height: 20, display: 'block' })]);
  const root = styleNode({
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-start',
    alignItems: 'stretch',
    alignContent: 'stretch',
    width: 100,
    height: 100,
  }, [a, b]);
  const res = layoutWithCore(root);
  assertBox(boxOf(res, a), [0, 0, 60, 50], 'line 0 stretched from 20 to 50');
  assertBox(boxOf(res, b), [0, 50, 60, 50], 'line 1 stretched from 20 to 50');
});

test('auto margins absorb free space before justify-content on a wrapped line', () => {
  const a = styleNode({ width: 40, height: 10, display: 'block', marginLeft: 'auto' });
  const b = styleNode({ width: 40, height: 10, display: 'block' });
  const c = styleNode({ width: 40, height: 10, display: 'block' });
  const root = styleNode({
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignItems: 'flex-start',
    alignContent: 'flex-start',
    width: 100,
    height: 100,
  }, [a, b, c]);
  const res = layoutWithCore(root);
  assertBox(boxOf(res, a), [20, 0, 40, 10], 'a: auto margin consumes 20px free space on line 0');
  assertBox(boxOf(res, b), [60, 0, 40, 10], 'b: after a');
  assertBox(boxOf(res, c), [30, 10, 40, 10], 'c: line 1 centered by justify-content');
});

test('min-width forces a wrap and space-between pins the wrapped line', () => {
  const a = styleNode({ width: 80, minWidth: 80, height: 10, display: 'block' });
  const b = styleNode({ width: 80, height: 10, display: 'block' });
  const root = styleNode({
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    alignContent: 'flex-start',
    width: 150,
    height: 60,
  }, [a, b]);
  const res = layoutWithCore(root);
  assertBox(boxOf(res, a), [0, 0, 80, 10], 'a alone on line 0');
  assertBox(boxOf(res, b), [0, 10, 80, 10], 'b alone on line 1 (80+80 > 150)');
});

// ---------------------------------------------------------------------------
// Green: direct wasm ABI and style-kernel producer cross-checks
// ---------------------------------------------------------------------------

test('direct wasm ABI: air_layout_set_tree/relayout rows match the facade', () => {
  const rootWords = encodeStyleRecordV2({
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    alignContent: 'flex-start',
    width: 120,
    height: 100,
  });
  const childRows = [
    encodeStyleRecordV2({ display: 'block', width: 50, height: 20 }),
    encodeStyleRecordV2({ display: 'block', width: 50, height: 40 }),
    encodeStyleRecordV2({ display: 'block', width: 50, height: 30 }),
  ];
  const raw = rawLayout(API, rootWords, childRows);
  assert.equal(raw.setStatus, 0, 'air_layout_set_tree status');
  assert.equal(raw.relayoutStatus, 0, 'air_layout_relayout status');
  assert.equal(raw.stride, OUTPUT_STRIDE, 'output stride bytes');
  const expected = [
    [0, 0, 120, 100],
    [0, 10, 50, 20],
    [70, 0, 50, 40],
    [0, 40, 50, 30],
  ];
  raw.boxes.forEach((box, i) => assertBox(box, expected[i], `raw row ${i}`));

  const a = styleNode({ width: 50, height: 20, display: 'block' });
  const b = styleNode({ width: 50, height: 40, display: 'block' });
  const c = styleNode({ width: 50, height: 30, display: 'block' });
  const root = styleNode({
    display: 'flex',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    alignContent: 'flex-start',
    width: 120,
    height: 100,
  }, [a, b, c]);
  const facade = layoutWithCore(root);
  assertBox(boxOf(facade, root), expected[0], 'facade root');
  assertBox(boxOf(facade, a), expected[1], 'facade a');
  assertBox(boxOf(facade, b), expected[2], 'facade b');
  assertBox(boxOf(facade, c), expected[3], 'facade c');
});

test('style kernel records feed the layout kernel end to end', () => {
  const ast = {
    tagName: 'DIV',
    style: {
      display: 'flex',
      'flex-direction': 'row',
      'flex-wrap': 'wrap',
      'justify-content': 'center',
      'align-items': 'center',
      'align-content': 'flex-start',
      width: '120px',
      height: '100px',
    },
    childNodes: [
      { tagName: 'DIV', style: { width: '60px', height: '20px' }, childNodes: [] },
      { tagName: 'DIV', style: { width: '60px', height: '30px' }, childNodes: [] },
      { tagName: 'DIV', style: { width: '60px', height: '20px' }, childNodes: [] },
    ],
  };
  const published = publishStyleRecords(API, ast);
  assert.equal(published.nodeCount, 4, 'style kernel node count');
  const rootRecord = published.records[0];
  const dv = new DataView(rootRecord.buffer, rootRecord.byteOffset, rootRecord.byteLength);
  assert.equal(rootRecord[0], 0, 'schema rev 0');
  assert.equal(rootRecord[1], 5, 'display: flex');
  assert.equal(rootRecord[57], 1, 'flex-direction: row');
  assert.equal(rootRecord[58], 2, 'flex-wrap: wrap');
  assert.equal(rootRecord[67], 4, 'justify-content: center');
  assert.equal(rootRecord[68], 4, 'align-items: center');
  assert.equal(rootRecord[70], 2, 'align-content: flex-start');
  assert.equal(rootRecord[7], 1, 'width unit px');
  assert.equal(dv.getFloat32(8 * 4, true), 120, 'width value 120px');
  assert.equal(rootRecord[9], 1, 'height unit px');
  assert.equal(dv.getFloat32(10 * 4, true), 100, 'height value 100px');

  const dom = buildDomFromRecords(ast, published.records);
  const res = layoutWithCore(dom);
  assertBox(boxOf(res, dom.childNodes[0]), [0, 5, 60, 20], 'a from style-kernel record');
  assertBox(boxOf(res, dom.childNodes[1]), [60, 0, 60, 30], 'b from style-kernel record');
  assertBox(boxOf(res, dom.childNodes[2]), [30, 30, 60, 20], 'c from style-kernel record');
});

test('layout facade, engine and wasm adapter agree on the wrapped flex fixture', () => {
  const expected = [[0, 5, 60, 20], [60, 0, 60, 30], [30, 30, 60, 20]];
  const factories = [
    ['createRustLayout', () => createRustLayout({ layoutCore: core })],
    ['createLayoutEngine', () => createLayoutEngine({ layoutCore: core })],
    ['createWasmLayoutAdapter', () => createWasmLayoutAdapter({ layoutCore: core })],
  ];
  for (const [label, factory] of factories) {
    const { root, kids } = wrapFixture();
    const engine = factory();
    try {
      const caps = engine.getCapabilities();
      assert.equal(caps.wasm.available, true, `${label}: wasm available`);
      assert.equal(caps.wasm.injected, true, `${label}: injected core binding`);
      assert.deepEqual(caps.wasm.missingExports, [], `${label}: no missing exports`);
      const res = engine.layoutTree(root, { viewport: VIEWPORT });
      kids.forEach((kid, i) => assertBox(boxOf(res, kid), expected[i], `${label}: child ${i}`));
    } finally {
      engine.dispose();
    }
  }
});

test('repeated passes are deterministic, cached and do not mutate input records', () => {
  const { root, kids } = wrapFixture();
  const before = Uint32Array.from(root.styleRecordV2);
  const engine = createLayoutEngine({ layoutCore: core });
  try {
    const first = engine.layoutTree(root, { viewport: VIEWPORT });
    const second = engine.layoutTree(root, { viewport: VIEWPORT });
    assertBox(boxOf(first, kids[0]), [0, 5, 60, 20], 'first pass a');
    assertBox(boxOf(second, kids[0]), [0, 5, 60, 20], 'second pass a');
    assertBox(boxOf(second, kids[1]), [60, 0, 60, 30], 'second pass b');
    assertBox(boxOf(second, kids[2]), [30, 30, 60, 20], 'second pass c');
    const stats = engine.getStats();
    assert.equal(stats.layoutPasses, 1, 'cache hit does not run a second kernel pass');
    assert.equal(stats.cacheHits, 1, 'second pass served from the result cache');
    for (let i = 0; i < before.length; i += 1) {
      assert.equal(root.styleRecordV2[i], before[i], `style word ${i} not mutated`);
    }
  } finally {
    engine.dispose();
  }
});

test('value and inline core adapter providers bind from committed core and restore', () => {
  const priorValue = getValueCoreAdapterProvider();
  const priorInline = getInlineCoreAdapterProvider();
  const valueAdapter = createValueCoreAdapter({ exports: API, memory: MEMORY });
  const inlineAdapter = createInlineCoreAdapter({ exports: API, memory: MEMORY });
  try {
    setValueCoreAdapterProvider(valueAdapter);
    setInlineCoreAdapterProvider(inlineAdapter);
    assert.equal(getValueCoreAdapterProvider(), valueAdapter, 'value provider bound');
    assert.equal(getInlineCoreAdapterProvider(), inlineAdapter, 'inline provider bound');
    assert.deepEqual(valueAdapter.parseLength('12px'), { value: 12, unit: 'px' }, 'kernel length parse px');
    assert.deepEqual(valueAdapter.parseLength('2.5rem'), { value: 2.5, unit: 'rem' }, 'kernel length parse rem');
  } finally {
    setValueCoreAdapterProvider(priorValue);
    setInlineCoreAdapterProvider(priorInline);
  }
  assert.equal(getValueCoreAdapterProvider(), priorValue, 'value provider restored');
  assert.equal(getInlineCoreAdapterProvider(), priorInline, 'inline provider restored');
});

// ---------------------------------------------------------------------------
// Negative / fail-closed and hygiene
// ---------------------------------------------------------------------------

test('fail-closed: missing layout export throws AIR_LAYOUT_WASM_INCOMPLETE on every pass', () => {
  const wrapped = spreadExports({}, ['air_layout_relayout']);
  const engine = createRustLayout({ layoutCore: { exports: wrapped, memory: MEMORY } });
  try {
    for (let pass = 0; pass < 2; pass += 1) {
      const { root } = wrapFixture();
      expectRustLayoutError(
        () => engine.layoutTree(root, { viewport: VIEWPORT }),
        'AIR_LAYOUT_WASM_INCOMPLETE',
        (err) => assert.deepEqual(err.details.missing, ['air_layout_relayout']),
      );
    }
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.available, false, 'capabilities report unavailable');
    assert.equal(caps.wasm.error.code, 'AIR_LAYOUT_WASM_INCOMPLETE', 'capabilities carry typed error');
    assert.deepEqual(caps.wasm.missingExports, ['air_layout_relayout'], 'missing export listed');
  } finally {
    engine.dispose();
  }
});

test('fail-closed: injected kernel status faults surface as typed errors, never silent success', () => {
  // WebAssembly export bindings are frozen non-writable, so a fault wrapper must
  // be a spread copy of the exports table plus the shared memory.
  const relayoutDesc = Object.getOwnPropertyDescriptor(API, 'air_layout_relayout');
  assert.equal(relayoutDesc.writable, false, 'wasm export binding is non-writable');
  assert.equal(relayoutDesc.configurable, false, 'wasm export binding is non-configurable');
  const copy = spreadExports({ air_layout_relayout: () => 11 });
  assert.equal(typeof copy.air_layout_relayout, 'function');
  assert.notEqual(copy.air_layout_relayout, API.air_layout_relayout, 'override replaces the export');

  const cases = [
    ['relayout status 11', { air_layout_relayout: () => 11 }, 'AIR_LAYOUT_STYLE_DECODE', { stage: 'relayout', status: 11 }],
    ['set_tree status 9', { air_layout_set_tree: () => 9 }, 'AIR_LAYOUT_STYLE_RECORD_LENGTH', { stage: 'set_tree', status: 9 }],
    ['set_side_tables status 3', { air_layout_set_side_tables: () => 3 }, 'AIR_LAYOUT_HEADER_FLAG_MODE', { stage: 'side_tables', status: 3 }],
    ['session_new status 0', { air_layout_session_new: () => 0 }, 'AIR_LAYOUT_SESSION_NEW_FAILED', { stage: 'session' }],
  ];
  for (const [label, overrides, code, details] of cases) {
    const { root } = wrapFixture();
    const engine = createRustLayout({ layoutCore: { exports: spreadExports(overrides), memory: MEMORY } });
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root, { viewport: VIEWPORT }),
        code,
        (err) => {
          for (const [key, value] of Object.entries(details)) {
            assert.equal(err.details[key], value, `${label}: details.${key}`);
          }
        },
      );
    } finally {
      engine.dispose();
    }
  }

  {
    const text = textNode('hi');
    const child = styleNode({ display: 'block', width: 80, height: 20 }, [text]);
    const root = styleNode({
      display: 'flex',
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'center',
      alignItems: 'center',
      alignContent: 'flex-start',
      width: 120,
      height: 100,
    }, [child]);
    const engine = createRustLayout({
      layoutCore: { exports: spreadExports({ air_layout_stage_text_run: () => 5 }), memory: MEMORY },
    });
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root, { viewport: VIEWPORT, measureTextRun: () => ({ width: 10, height: 20 }) }),
        'AIR_LAYOUT_INVALID_ROOT_FONT_SIZE',
        (err) => {
          assert.equal(err.details.stage, 'stage_text_run');
          assert.equal(err.details.status, 5);
        },
      );
    } finally {
      engine.dispose();
    }
  }
});

test('fail-closed: ABI and capability probes reject mismatched or incomplete cores', () => {
  const cases = [
    ['layout ABI 3', { air_layout_abi_version: () => 3 }, 'AIR_LAYOUT_ABI_VERSION', (err) => {
      assert.equal(err.details.expected, 2);
      assert.equal(err.details.actual, 3);
    }],
    ['core ABI 4', { air_core_abi_version: () => 4 }, 'AIR_LAYOUT_CORE_ABI_VERSION', (err) => {
      assert.equal(err.details.expected, 5);
      assert.equal(err.details.actual, 4);
    }],
    ['caps without layout bit', { air_core_capabilities: () => 0x7ffffffc }, 'AIR_LAYOUT_CAPABILITY_MISSING', (err) => {
      assert.equal(err.details.mask, 0x7ffffffc);
    }],
    ['caps with reserved bit 0', { air_core_capabilities: () => 0x7fffffff }, 'AIR_LAYOUT_CAPABILITY_INVALID', (err) => {
      assert.equal(err.details.mask, 0x7fffffff);
    }],
    ['non-callable session_new', { air_layout_session_new: 12345 }, 'AIR_LAYOUT_WASM_INCOMPLETE', (err) => {
      assert.deepEqual(err.details.missing, ['air_layout_session_new']);
    }],
  ];
  for (const [label, overrides, code, check] of cases) {
    const { root } = wrapFixture();
    const engine = createRustLayout({ layoutCore: { exports: spreadExports(overrides), memory: MEMORY } });
    try {
      expectRustLayoutError(() => engine.layoutTree(root, { viewport: VIEWPORT }), code, check);
      assert.equal(engine.getCapabilities().wasm.available, false, `${label}: capabilities unavailable`);
    } finally {
      engine.dispose();
    }
  }
});

test('fail-closed: invalid viewport throws and invalid style rows fall back to default style', () => {
  const engine = createRustLayout({ layoutCore: core });
  try {
    const { root } = wrapFixture();
    for (const bad of [{ width: -100, height: 50 }, { width: NaN, height: 50 }, { width: 0, height: 0 }]) {
      assert.throws(
        () => engine.layoutTree(root, { viewport: bad }),
        TypeError,
        `viewport ${JSON.stringify(bad)} must be rejected`,
      );
    }

    const child = styleNode({ display: 'block', width: 50, height: 20 });
    const badRow = encodeStyleRecordV2({
      display: 'flex',
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'center',
      alignItems: 'center',
      width: 120,
      height: 100,
    });
    badRow[0] = 4; // unsupported schema revision
    const invalidRoot = {
      tag: 'DIV',
      tagName: 'DIV',
      nodeType: 1,
      styleRecordV2: badRow,
      childNodes: [child],
      children: [child],
    };
    const res = engine.layoutTree(invalidRoot, { viewport: VIEWPORT });
    const rootBox = boxOf(res, invalidRoot);
    assert.equal(rootBox[2], VIEWPORT.width, 'invalid row falls back to block flow at viewport width');
    assert.equal(rootBox[3], 20, 'fallback root height wraps the child block');
    assertBox(boxOf(res, child), [0, 0, 50, 20], 'valid child row still consumes its record');
  } finally {
    engine.dispose();
  }
});

test('raw wasm ABI rejects malformed headers, enum words, pointers and handles', () => {
  const handle = API.air_layout_session_new() >>> 0;
  assert.notEqual(handle, 0, 'session handle');
  try {
    assert.equal(API.air_layout_relayout(handle, 0, 0, 0) >>> 0, 29, 'null header pointer status');
    const headerPtr = API.air_layout_input_ensure_capacity(64) >>> 0;
    assert.notEqual(headerPtr, 0, 'header arena pointer');
    new DataView(API.memory.buffer).setUint32(headerPtr, 99, true); // unsupported ABI version
    assert.equal(
      API.air_layout_set_tree(handle, headerPtr, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) >>> 0,
      1,
      'set_tree rejects bad ABI version',
    );
    assert.equal(API.air_layout_relayout(handle, headerPtr, 0, 0) >>> 0, 1, 'relayout rejects bad ABI version');
    assert.equal(API.air_layout_output_count(0xdeadbeef) >>> 0, 0, 'bad handle yields no output rows');
    assert.equal(API.air_layout_relayout(0xdeadbeef, headerPtr, 0, 0) >>> 0, 32, 'bad handle relayout status');
    assert.equal(
      API.air_layout_set_tree(0xdeadbeef, headerPtr, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) >>> 0,
      32,
      'bad handle set_tree status',
    );
  } finally {
    API.air_layout_session_free(handle);
  }

  const badWrap = encodeStyleRecordV2({ display: 'flex', flexDirection: 'row', width: 120, height: 100 });
  badWrap[58] = 99; // flex-wrap enum out of range
  const child = encodeStyleRecordV2({ display: 'block', width: 50, height: 20 });
  const rejected = rawLayout(API, badWrap, [child]);
  assert.equal(rejected.setStatus, 11, 'invalid flex-wrap enum word rejected by set_tree (STYLE_DECODE)');
  assert.equal(rejected.relayoutStatus, null, 'relayout never ran on a rejected tree');
});

test('disposed engine rejects further layout passes with AIR_LAYOUT_DISPOSED', () => {
  const { root } = wrapFixture();
  const engine = createRustLayout({ layoutCore: core });
  engine.layoutTree(root, { viewport: VIEWPORT });
  engine.dispose();
  expectRustLayoutError(
    () => engine.layoutTree(root, { viewport: VIEWPORT }),
    'AIR_LAYOUT_DISPOSED',
    (err) => assert.equal(err.details.stage, 'layout'),
  );
});

test('hygiene: committed dist-v5 surface, LF source, and no JS style oracle imports', () => {
  assert.equal(WebAssembly.Module.imports(wasmModule).length, 0, 'wasm has no host imports');
  const exportNames = WebAssembly.Module.exports(wasmModule).map((entry) => entry.name);
  assert.equal(exportNames.length, 291, 'dist-v5 export count');
  assert.equal(
    exportNames.some((name) => name.startsWith('air_style_extras_')),
    false,
    'unmerged extras exports are absent from the committed dist-v5 surface',
  );
  assert.equal(API.air_core_abi_version(), 5, 'core ABI version');
  assert.equal(API.air_core_capabilities() >>> 0, 0x7ffffffe, 'core capability mask');
  assert.equal(API.air_layout_abi_version(), 2, 'layout ABI version');
  assert.equal(API.air_layout_output_stride() >>> 0, OUTPUT_STRIDE, 'layout output stride');

  const selfSource = readFileSync(new URL(import.meta.url), 'utf8');
  assert.equal(selfSource.includes('\r'), false, 'test file uses LF line endings');
  const forbiddenImport = /from\s+['"][^'"]*(?:air-style\/values\.mjs|air-style\/resolver\.mjs)['"]/;
  assert.equal(forbiddenImport.test(selfSource), false, 'test file imports no JS style oracle/resolver');
  const forbiddenResolverClass = new RegExp(`Style${'Resolver'}`);
  assert.equal(forbiddenResolverClass.test(selfSource), false, 'test file references no JS resolver class');
  const rustLayoutSource = readFileSync(new URL('../../src/air-layout/rust-layout.mjs', import.meta.url), 'utf8');
  assert.equal(rustLayoutSource.includes('resolver.mjs'), false, 'rust-layout facade has no resolver import');
  assert.equal(forbiddenResolverClass.test(rustLayoutSource), false, 'rust-layout facade has no resolver class');
  const engineSource = readFileSync(new URL('../../src/air-layout/engine.mjs', import.meta.url), 'utf8');
  assert.equal(engineSource.includes('resolver.mjs'), false, 'engine adapter has no resolver import');
});
