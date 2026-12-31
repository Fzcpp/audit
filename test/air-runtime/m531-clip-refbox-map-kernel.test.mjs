// M531: style kernel clip reference-box map linked into core dist-v5 and
// consumed by render-plan-core for kernel-resolved style rows.
//
// Layers:
//   1. Committed crates/audit-core/dist-v5/audit_core.wasm (built with the
//      `abi-v5` feature, which enables
//      `audit-style-kernel/clip-geometry-box`) exports the two style map
//      exports `air_style_clip_refbox_map_ptr` / `air_style_clip_refbox_map_len`:
//      300 exports = 297 functions + memory + __data_end + __heap_base (M545
//      linked style `values-parse-ext` + `inline-parse-ext` and moved the
//      `#[no_mangle]` test probe `air_style_clip_parse_box_kind` behind its
//      own `clip-parse-box-probe` feature, so the probe is NOT in dist-v5),
//      style namespace 77 functions, caps unchanged 0x7ffffffe. The export set
//      is EXACT-equal to the production pin lists (core-loader, core-gate,
//      wx-wasm-loader, package-gate).
//   2. render-plan-core consumes the kernel map for kernel-resolved style rows
//      (style kernel resolver -> style-core-adapter rows, where the JS M502
//      WeakMap keyword channel is empty): per-node CSS codes translate
//      1->1 border-box, 2->2 padding-box, 3->3 content-box, 4->3 fill-box,
//      5->1 stroke-box; absence means the CSS default border-box (never "no
//      clip"). A 100x80 content box with border:10px and padding:8px (border
//      box 136x116) resolves padding-box inset(0) to the 116x96 padding box,
//      content-box / fill-box to the 100x80 content box and border-box /
//      stroke-box / plain to the 136x116 border box.
//   3. Cross-frame reuse: two sequential plans with swapped box assignments on
//      the same node indices never leak the earlier frame's reference box.
//   4. Fail-closed: malformed maps (odd word count, null pointer with non-zero
//      length) throw a typed RenderPlanCoreError(STYLE_REFBOX_MAP_INVALID); a
//      core without the map exports leaves `styleRefboxMapAvailable` false and
//      kernel-resolved rows keep the default border-box kind.
//
// Pure Node, self-contained (no Chrome, no cargo): reads the committed
// dist-v5 wasm.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';

// The air-runtime source-scan gate restricts static test imports to node: and
// ../../src/<module>/ specifiers, so the offline rule baker and the tools/src
// pin tables are loaded through dynamic import().
const { bakeCssTextsToPrecompiledTable } = await import('../../tools/air-compiler/bake-rules.mjs');
const coreLoader = await import('../../src/air-kernel-core/core-loader.mjs');
const coreGate = await import('../../tools/air-core-gate/core-gate.mjs');
const wxLoader = await import('../../src/platform/wx/wx-wasm-loader.mjs');
const packageGate = await import('../../tools/wx-package-gate/package-gate.mjs');

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)));

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V5_CORE = instantiate(V5_WASM);

const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });
const CLIP_PATH_FLAG = 128;

let nextNodeId = 1;
function resetIds() {
  nextNodeId = 1;
}
function el(tag, cls) {
  return {
    nodeType: 1,
    nodeId: nextNodeId++,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

// 100x80 content box with border:10px and padding:8px -> border box 136x116.
// Reference boxes: border-box 136x116 at (x,y); padding-box 116x96 at (x+10,
// y+10); content-box 100x80 at (x+18, y+18).
const BOX_W = 136;
const BOX_H = 116;

const BOXES = [
  ['a', 'padding-box inset(0)', { dx: 10, dy: 10, w: 116, h: 96 }],
  ['b', 'border-box inset(0)', { dx: 0, dy: 0, w: 136, h: 116 }],
  ['c', 'content-box inset(0)', { dx: 18, dy: 18, w: 100, h: 80 }],
  ['d', 'fill-box inset(0)', { dx: 18, dy: 18, w: 100, h: 80 }],
  ['e', 'stroke-box inset(0)', { dx: 0, dy: 0, w: 136, h: 116 }],
  ['f', 'inset(0)', { dx: 0, dy: 0, w: 136, h: 116 }],
];

function buildFixture() {
  resetIds();
  const root = el('div', 'root');
  const kids = BOXES.map(([cls]) => el('div', cls));
  for (const kid of kids) {
    root.childNodes.push(kid);
    kid.parentNode = root;
  }
  const rules = ['.root { width: 800px; height: 600px; }'];
  const boxes = new Map([[root, { x: 0, y: 0, width: 800, height: 600 }]]);
  kids.forEach((kid, i) => {
    const base = `width: 100px; height: 80px; border: 10px solid rgb(0, 0, 0); padding: 8px; clip-path: ${BOXES[i][1]};`;
    rules.push(`.${BOXES[i][0]} { ${base} }`);
    boxes.set(kid, { x: 10 + i * 150, y: 10, width: BOX_W, height: BOX_H });
  });
  return { root, kids, rules, boxes };
}

// Wrap the core's `air_render_set_clip_refbox` export with a spy that records
// the staged 16-u32 rows (kind at word 0 of each row) after the call.
function spyCore(core) {
  const calls = [];
  const exportsObj = { ...core.exports };
  const original = exportsObj.air_render_set_clip_refbox;
  exportsObj.air_render_set_clip_refbox = function spySetClipRefbox(handle, ptr, rowCount) {
    const status = original.call(this, handle, ptr, rowCount);
    const rows = [];
    if (rowCount > 0 && ptr > 0) {
      const words = new Uint32Array(exportsObj.memory.buffer, ptr, rowCount * 16);
      for (let i = 0; i < rowCount; i += 1) rows.push(words[i * 16] >>> 0);
    }
    calls.push({ rowCount, rows });
    return status;
  };
  return { core: { exports: exportsObj, memory: core.memory }, calls };
}

function buildKernelPlan(fixture, baked, core = V5_CORE) {
  const facade = createStyleKernelResolver({ core, precompiledRules: baked.bytes });
  try {
    const res = facade.resolveTree(fixture.root, { viewport: VP });
    assert.equal(res.nodeErrors.length, 0, 'kernel resolve produced no node errors');
    const adapter = createRenderPlanCoreAdapter(core);
    try {
      const out = adapter.buildPlan({
        root: fixture.root,
        layoutOf: (node) => fixture.boxes.get(node) || null,
        viewport: VP,
        styleOf: () => null,
        styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
        styleRecordV2SideTables: res.sideTablesV2,
      });
      return { out, res };
    } finally {
      adapter.dispose();
    }
  } finally {
    facade.dispose();
  }
}

function clipRectByNodeId(out) {
  const byNode = new Map();
  for (const item of out.items) {
    if ((item.flags & CLIP_PATH_FLAG) === 0) continue;
    const base = Math.round(item.auxHandle) * out.clipTable.width * 4;
    assert.equal(Math.round(out.clipTable.data[base]), 2, 'clip slot is an inset shape');
    byNode.set(item.nodeId, {
      x: out.clipTable.data[base + 4],
      y: out.clipTable.data[base + 5],
      w: out.clipTable.data[base + 6],
      h: out.clipTable.data[base + 7],
    });
  }
  return byNode;
}

function closeTo(actual, expected, label, eps = 1e-3) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${String(actual)}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: ${actual} != ${expected}`);
}

function assertRect(rect, expected, label) {
  closeTo(rect.x, expected.x, `${label}.x`);
  closeTo(rect.y, expected.y, `${label}.y`);
  closeTo(rect.w, expected.w, `${label}.w`);
  closeTo(rect.h, expected.h, `${label}.h`);
}

// ---------------------------------------------------------------------------
// 1. dist-v5 export surface + production pin Set equality
// ---------------------------------------------------------------------------

test('M531/M545 dist-v5 surface: 300 exports / style 77 with the 2 refbox map exports and probe absent, exact-equal to every pin list', () => {
  const module = new WebAssembly.Module(V5_WASM);
  assert.deepEqual(WebAssembly.Module.imports(module), [], 'dist-v5 must have 0 imports');
  const entries = WebAssembly.Module.exports(module);
  const names = entries.map((e) => e.name);
  const fns = entries.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(names.length, 300, '300 exports = 297 functions + memory + __data_end + __heap_base');
  assert.equal(fns.length, 297, '297 function exports');
  const styleNames = fns.filter((n) => n.startsWith('air_style_'));
  assert.equal(styleNames.length, 77, 'style namespace 77 functions (67 + 2 clip-geometry-box map exports + 8 computed-extras exports)');
  for (const name of ['air_style_clip_refbox_map_ptr', 'air_style_clip_refbox_map_len']) {
    assert.ok(styleNames.includes(name), `dist-v5 must export ${name}`);
  }
  assert.equal(styleNames.includes('air_style_clip_parse_box_kind'), false, 'M545: the clip-parse-box-probe test probe is not compiled into dist-v5');
  assert.equal(V5_CORE.exports.air_style_abi_version(), 1);
  assert.equal(V5_CORE.exports.air_core_abi_version(), 5);
  assert.equal(V5_CORE.exports.air_core_capabilities(), 0x7ffffffe);

  const sortedNames = [...names].sort();
  // core-loader: 297 function exports + memory = 298 required; memory + 2
  // linker globals complete the 300-name surface.
  assert.equal(coreLoader.CORE_FUNCTION_EXPORTS_V5.length, 297);
  assert.equal(coreLoader.CORE_FUNCTION_EXPORT_COUNT_V5, 297);
  assert.equal(coreLoader.CORE_REQUIRED_EXPORTS_V5.length, 298);
  assert.equal(coreLoader.CORE_STYLE_EXPORTS_V5.length, 77);
  assert.deepEqual([...coreLoader.CORE_FUNCTION_EXPORTS_V5].sort(), [...fns].sort(), 'core-loader function set equals dist-v5');
  assert.deepEqual(
    [...coreLoader.CORE_REQUIRED_EXPORTS_V5, '__data_end', '__heap_base'].sort(),
    sortedNames,
    'core-loader required + linker globals equals dist-v5',
  );
  // core-gate
  assert.equal(coreGate.EXPECTED_EXPORTS_V5.length, 300);
  assert.equal(coreGate.EXPECTED_EXPORT_COUNT_V5, 300);
  assert.deepEqual(
    coreGate.EXPECTED_EXPORTS_V5.filter((e) => e.kind === 'function').map((e) => e.name).sort(),
    [...fns].sort(),
    'core-gate function table equals dist-v5',
  );
  // wx loader
  assert.equal(wxLoader.AUDIT_CORE_V5_EXPORTS.length, 300);
  assert.equal(wxLoader.AUDIT_CORE_V5_REQUIRED_EXPORTS.length, 298);
  assert.equal(wxLoader.AUDIT_CORE_V5_ADDITIVE_EXPORTS.length, 95);
  assert.deepEqual([...wxLoader.AUDIT_CORE_V5_EXPORTS].sort(), sortedNames, 'wx loader allowed set equals dist-v5');
  // package gate
  assert.equal(packageGate.AUDIT_WASM_FINAL_FORM.core.allowedExports.length, 300);
  assert.equal(packageGate.AUDIT_WASM_FINAL_FORM.core.requiredNames.length, 298);
  assert.deepEqual([...packageGate.AUDIT_WASM_FINAL_FORM.core.allowedExports].sort(), sortedNames, 'package-gate allowed set equals dist-v5');
});

// ---------------------------------------------------------------------------
// 2. render-plan-core consumes the kernel refbox map for kernel-resolved rows
// ---------------------------------------------------------------------------

test('M531 kernel-resolved rows: CSS box codes 1->1, 2->2, 3->3, 4->3, 5->1, absence = border-box; staged kinds and clip rects', () => {
  const fixture = buildFixture();
  const baked = bakeCssTextsToPrecompiledTable(fixture.rules);
  const { core, calls } = spyCore(V5_CORE);
  const { out } = buildKernelPlan(fixture, baked, core);
  assert.equal(calls.length, 1, 'one air_render_set_clip_refbox call per build');
  const rows = calls[0].rows;
  // Node order: root (0), then the 6 siblings in DOM order.
  assert.equal(rows.length, 7, 'staged refbox rows align with the 7 node rows');
  assert.equal(rows[0], 0, 'root (no clip) keeps kind 0');
  // a padding-box -> 2, b border-box -> 1, c content-box -> 3, d fill-box ->
  // 3 (content used value), e stroke-box -> 1 (border used value), f plain
  // (absent from the map) -> 1 default border-box.
  assert.deepEqual(rows.slice(1), [2, 1, 3, 3, 1, 1], 'kernel refbox kinds staged per node');
  assert.equal(out.stats.clipRefboxStaged, 6);
  assert.equal(out.stats.clipRefboxRows, 7);

  const rects = clipRectByNodeId(out);
  fixture.kids.forEach((kid, i) => {
    const box = fixture.boxes.get(kid);
    const spec = BOXES[i][2];
    const expected = { x: box.x + spec.dx, y: box.y + spec.dy, w: spec.w, h: spec.h };
    const rect = rects.get(kid.nodeId);
    assert.ok(rect, `${BOXES[i][0]} (${BOXES[i][1]}) clip rect present`);
    assertRect(rect, expected, `${BOXES[i][0]} ${BOXES[i][1]}`);
  });
});

// ---------------------------------------------------------------------------
// 3. Cross-frame reuse: no stale refbox leaks across plans on same node indices
// ---------------------------------------------------------------------------

test('M531 cross-frame reuse: swapped box assignments on the same node indices never leak the earlier plan refbox', () => {
  const fixture = buildFixture();
  const [a, b] = fixture.kids;
  // Frame 1: a padding-box, b plain.
  a.style['clip-path'] = 'padding-box inset(0)';
  b.style['clip-path'] = 'inset(0)';
  const frame1 = fixture.rules.map((r) => r);
  const baked1 = bakeCssTextsToPrecompiledTable(frame1);
  const { out: out1, res: res1 } = buildKernelPlan(fixture, baked1);
  // res1 is disposed with its facade; rebuild a plan from the same styles by
  // resolving again inside buildKernelPlan on frame 2.
  const boxA = fixture.boxes.get(a);
  const boxB = fixture.boxes.get(b);
  const r1 = clipRectByNodeId(out1);
  assertRect(r1.get(a.nodeId), { x: boxA.x + 10, y: boxA.y + 10, w: 116, h: 96 }, 'frame1 a padding-box');
  assertRect(r1.get(b.nodeId), { x: boxB.x, y: boxB.y, w: 136, h: 116 }, 'frame1 b border-box');
  assert.equal(res1.nodeErrors.length, 0);

  // Frame 2: swap — a plain, b padding-box. Same node objects/indices.
  a.style['clip-path'] = 'inset(0)';
  b.style['clip-path'] = 'padding-box inset(0)';
  const baked2 = bakeCssTextsToPrecompiledTable(fixture.rules);
  const { out: out2 } = buildKernelPlan(fixture, baked2);
  const r2 = clipRectByNodeId(out2);
  assertRect(r2.get(a.nodeId), { x: boxA.x, y: boxA.y, w: 136, h: 116 }, 'frame2 a border-box (no leak)');
  assertRect(r2.get(b.nodeId), { x: boxB.x + 10, y: boxB.y + 10, w: 116, h: 96 }, 'frame2 b padding-box');
});

// ---------------------------------------------------------------------------
// 4. Fail-closed on malformed maps + partial-surface fallback
// ---------------------------------------------------------------------------

test('M531 malformed refbox maps fail closed: odd word count and null pointer with non-zero length throw STYLE_REFBOX_MAP_INVALID', () => {
  const fixture = buildFixture();
  const baked = bakeCssTextsToPrecompiledTable(fixture.rules);
  for (const [label, lenValue, ptrValue] of [
    ['odd length', 3, 1024],
    ['null pointer with length', 2, 0],
  ]) {
    const exportsObj = { ...V5_CORE.exports };
    exportsObj.air_style_clip_refbox_map_len = () => lenValue;
    exportsObj.air_style_clip_refbox_map_ptr = () => ptrValue;
    const core = { exports: exportsObj, memory: V5_CORE.memory };
    assert.throws(
      () => buildKernelPlan(fixture, baked, core),
      (err) => {
        assert.ok(err instanceof RenderPlanCoreError, `${label}: expected RenderPlanCoreError, got ${err && err.name}`);
        assert.equal(err.code, RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID, `${label}: typed error code`);
        return true;
      },
      `${label}: malformed map must fail closed`,
    );
  }
});

test('M531 partial surface: a core without the map exports leaves styleRefboxMapAvailable false and rows keep the default border-box', () => {
  const stripped = { ...V5_CORE.exports };
  delete stripped.air_style_clip_refbox_map_ptr;
  delete stripped.air_style_clip_refbox_map_len;
  const core = { exports: stripped, memory: V5_CORE.memory };
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    assert.equal(adapter.styleRefboxMapAvailable, false, 'partial map surface is not available');
    assert.equal(adapter.clipRefboxAvailable, true, 'render abi-v8 refbox staging still detected');
    assert.equal(adapter.describe().styleRefboxMapAvailable, false);
  } finally {
    adapter.dispose();
  }
  // Real dist-v5 core advertises the map.
  const realAdapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    assert.equal(realAdapter.styleRefboxMapAvailable, true, 'dist-v5 carries the style refbox map exports');
    assert.equal(realAdapter.describe().styleRefboxMapAvailable, true);
  } finally {
    realAdapter.dispose();
  }

  // Without the map exports, a kernel-resolved padding-box row has no JS
  // keyword side channel and falls back to the default border-box kind.
  const fixture = buildFixture();
  const baked = bakeCssTextsToPrecompiledTable(fixture.rules);
  const { out } = buildKernelPlan(fixture, baked, core);
  const a = fixture.kids[0];
  const boxA = fixture.boxes.get(a);
  const rects = clipRectByNodeId(out);
  assertRect(rects.get(a.nodeId), { x: boxA.x, y: boxA.y, w: 136, h: 116 }, 'no-map fallback: padding-box row resolves border-box');
});
