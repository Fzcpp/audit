// KT28: kernel-only verification of render-plan instance/batch packing and
// change/diff output consistency across frames on the committed unified core
// `crates/audit-core/dist/audit_core.wasm` (Core ABI 5, render abi 3).
//
// Every case drives the Rust kernel through the production facade / adapter
// (`createRenderPlanCoreAdapter`, `createStyleKernelResolver`) or through
// direct `air_render_*` wasm export calls with explicit pointer/length memory
// staging (views are rebuilt after every call that can grow memory). Expected
// values are literal numbers computed from the pack/group contract semantics
// (44-float instance stride, 8-u32 batch rows, consecutive texture-page merge
// with mixed-kind `-1`, byte offsets/lengths, plan-version increments), never
// a comparison of a function against itself.
//
// The unified core exposes NO diff export (verified below); "change/diff
// output" is the frame-to-frame comparison of the
// kernel's packed instance stream and batch table produced by two consecutive
// builds on the same session / adapter: a changed frame yields exactly the
// changed instance slots, an unchanged frame yields an empty diff, and a
// structural or texture-page change moves batch counts/boundaries.
//
// No JS planner oracle, retired JS value/resolver module or `StyleResolver`
// is imported anywhere in this file; every import is on the explicit allowlist.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { INSTANCE_ATTRIBS } from '../../src/air-contracts/instance-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  CORE_ABI_VERSION,
  CORE_FUNCTION_EXPORTS_V5,
  CORE_FUNCTION_EXPORT_COUNT_V5,
  CORE_WASM_RELATIVE_PATH,
} from '../../src/air-kernel-core/core-loader.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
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
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';

const WASM_BYTES = new Uint8Array(readFileSync(new URL(`../../${CORE_WASM_RELATIVE_PATH}`, import.meta.url)));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);

const VP = Object.freeze({ width: 200, height: 120, dpr: 1 });
const EPS = 1e-4;
const INSTANCE_STRIDE_FLOATS = 44;
const BATCH_STRIDE_U32 = 8;
const ITEM_STRIDE_FLOATS = 72;
const CLIP_PATH_FLAG = 128;

function instantiateCore() {
  const instance = new WebAssembly.Instance(WASM_MODULE, {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { core: { exports: exportsObj, memory: instance.exports.memory }, exportsObj, memory: instance.exports.memory, instance };
}

const scratchF32 = new Float32Array(1);
const scratchU32 = new Uint32Array(scratchF32.buffer);

function f32Bits(value) {
  scratchF32[0] = Math.fround(value);
  return scratchU32[0] >>> 0;
}

function bitsToF32(bits) {
  scratchU32[0] = bits >>> 0;
  return scratchF32[0];
}

function close(actual, expected, label, eps = EPS) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${String(actual)}`);
  assert.ok(
    Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected)),
    `${label}: expected ~${expected}, got ${actual}`,
  );
}

function closeArray(actual, expected, label, eps = EPS) {
  assert.ok(actual !== null && actual !== undefined, `${label}: array missing`);
  assert.equal(actual.length, expected.length, `${label}: array length`);
  for (let i = 0; i < expected.length; i += 1) close(actual[i], expected[i], `${label}[${i}]`, eps);
}

function instFields(instances, index) {
  const base = index * INSTANCE_STRIDE_FLOATS;
  const out = {};
  for (const attr of INSTANCE_ATTRIBS) {
    out[attr.name] = Array.from(instances.slice(base + attr.offsetFloats, base + attr.offsetFloats + attr.size));
  }
  return out;
}

function expectInstance(instances, index, expected, label) {
  const fields = instFields(instances, index);
  for (const key of Object.keys(expected)) {
    closeArray(fields[key], expected[key], `${label}.${key}`);
  }
}

function styleRow(fields, paint = {}) {
  const row = encodeStyleRecordV2(fields);
  row[86] = paint.borderStyle ?? 0;
  row[87] = paint.visibility ?? 0;
  const bg = paint.bgColor ?? [0, 0, 0, 0];
  const color = paint.color ?? [0, 0, 0, 1];
  const borderColor = paint.borderColor ?? [0, 0, 0, 1];
  const radius = paint.radius ?? [0, 0, 0, 0];
  for (let i = 0; i < 4; i += 1) {
    row[89 + i] = f32Bits(bg[i]);
    row[93 + i] = f32Bits(color[i]);
    row[97 + i] = f32Bits(borderColor[i]);
    row[101 + i] = f32Bits(radius[i]);
  }
  for (const [word, value] of Object.entries(paint.refs ?? {})) row[Number(word)] = value >>> 0;
  for (const [word, value] of Object.entries(paint.word ?? {})) row[Number(word)] = value >>> 0;
  return row;
}

function element(nodeId, parent = null, extra = {}) {
  const node = {
    nodeType: 1,
    nodeId,
    tagName: 'DIV',
    parentNode: parent,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
    ...extra,
  };
  if (parent) parent.childNodes.push(node);
  return node;
}

function textNode(nodeId, parent, content = 'Hi') {
  const node = {
    nodeType: 3,
    nodeId,
    tagName: '#TEXT',
    parentNode: parent,
    childNodes: [],
    textContent: content,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  parent.childNodes.push(node);
  return node;
}

function runBuild(core, input) {
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    return adapter.buildPlan(input);
  } finally {
    adapter.dispose();
  }
}

function expectCoreError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof RenderPlanCoreError,
      `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`,
    );
    assert.equal(err.code, code, `expected code ${code}, got ${err.code}: ${err.message}`);
    if (check) assert.ok(check(err), `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function gradientRow(angle, stops) {
  return {
    kind: 1,
    angle: { unit: 1, value: angle },
    center: { x: { unit: 0, value: 0 }, y: { unit: 0, value: 0 } },
    end: { x: { unit: 0, value: 0 }, y: { unit: 0, value: 0 } },
    shape: 0,
    sizeKind: 0,
    sizeX: { unit: 0, value: 0 },
    sizeY: { unit: 0, value: 0 },
    stops,
  };
}

function transformRow(matrix, originX = { unit: 0, value: 0 }, originY = { unit: 0, value: 0 }) {
  return {
    matrix,
    originX,
    originY,
    originZ: { unit: 0, value: 0 },
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    perspective: { unit: 0, value: 0 },
  };
}

function apr1FromRules(rules) {
  const tableRules = rules.map((rule, index) => {
    const ast = parseSelectorList(rule.selector);
    return {
      selector: ast,
      declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
        prop,
        value: String(value),
        important: false,
      })),
      media: null,
      specificity: ast.specificity,
      order: index,
    };
  });
  return encodePrecompiledRules({ version: 1, rules: tableRules });
}

// ---------------------------------------------------------------------------
// Direct wasm session staging helpers (manual ptr/len writes)
// ---------------------------------------------------------------------------

function stageWords(wasm, words) {
  const ptr = wasm.air_render_input_ensure_capacity(words.length * 4) >>> 0;
  assert.notEqual(ptr, 0, 'air_render_input_ensure_capacity returned null');
  new Uint32Array(wasm.memory.buffer, ptr, words.length).set(words);
  return ptr;
}

function stageMany(wasm, arrays) {
  const totalWords = arrays.reduce((sum, words) => sum + words.length, 0);
  const combined = new Uint32Array(totalWords);
  const offsets = [];
  let offset = 0;
  for (const words of arrays) {
    combined.set(words, offset);
    offsets.push(offset);
    offset += words.length;
  }
  const ptr = wasm.air_render_input_ensure_capacity(totalWords * 4) >>> 0;
  assert.notEqual(ptr, 0, 'air_render_input_ensure_capacity returned null');
  new Uint32Array(wasm.memory.buffer, ptr, totalWords).set(combined);
  return offsets.map((wordOffset) => ptr + wordOffset * 4);
}

function directNodeRow(id, parentIndex, childStart, childCount, styleRowIndex, rect) {
  const words = new Uint32Array(12);
  words[0] = parentIndex < 0 ? 0xffffffff : parentIndex >>> 0;
  words[1] = childStart >>> 0;
  words[2] = childCount >>> 0;
  words[3] = id >>> 0;
  words[4] = styleRowIndex >>> 0;
  words[5] = 0xffffffff;
  words[6] = 0;
  words[7] = 1;
  for (let k = 0; k < 4; k += 1) words[8 + k] = f32Bits(rect[k]);
  return words;
}

function snapshotSession(wasm, handle) {
  const instanceCount = wasm.air_render_instance_count(handle) >>> 0;
  const batchCount = wasm.air_render_batch_count(handle) >>> 0;
  const itemCount = wasm.air_render_item_count(handle) >>> 0;
  const instances = instanceCount > 0
    ? Array.from(new Float32Array(wasm.memory.buffer, wasm.air_render_instances_ptr(handle) >>> 0, instanceCount * INSTANCE_STRIDE_FLOATS).slice())
    : [];
  const batchWords = batchCount > 0
    ? Array.from(new Uint32Array(wasm.memory.buffer, wasm.air_render_batches_ptr(handle) >>> 0, batchCount * BATCH_STRIDE_U32).slice())
    : [];
  const items = itemCount > 0
    ? Array.from(new Float32Array(wasm.memory.buffer, wasm.air_render_items_ptr(handle) >>> 0, itemCount * ITEM_STRIDE_FLOATS).slice())
    : [];
  return {
    itemCount,
    instanceCount,
    batchCount,
    planVersion: wasm.air_render_plan_version(handle) >>> 0,
    instances,
    batchWords,
    items,
  };
}

function diffIndices(a, b) {
  assert.equal(a.length, b.length, 'diff inputs must have equal length');
  const out = [];
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) out.push(i);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. dist surface: no diff export, ABI 5, render abi 3, batch stride 8
// ---------------------------------------------------------------------------

test('KT28 T1: dist committed core binds as ABI 5 render-plan core (loader-pinned fns / no diff export, render abi 3, strides 44/8/72)', () => {
  const { core, exportsObj } = instantiateCore();
  assert.deepEqual(WebAssembly.Module.imports(WASM_MODULE), [], 'dist has zero imports');
  const entries = WebAssembly.Module.exports(WASM_MODULE);
  const fns = entries.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(CORE_ABI_VERSION, 5, 'core-loader ABI profile is 5');
  assert.equal(CORE_FUNCTION_EXPORTS_V5.length, CORE_FUNCTION_EXPORT_COUNT_V5, 'core-loader export list matches its pinned count');
  assert.equal(fns.length, CORE_FUNCTION_EXPORT_COUNT_V5, 'wasm function export count matches the core-loader pin');
  assert.equal(exportsObj.air_core_abi_version(), 5);
  assert.equal(exportsObj.air_core_capabilities(), 0x7ffffffe);
  assert.equal(exportsObj.air_render_abi_version(), 3);
  // Every export name the loader requires is present (live surface probe).
  const exportSet = new Set(fns);
  for (const name of CORE_FUNCTION_EXPORTS_V5) {
    assert.ok(exportSet.has(name), `core-loader export ${name} present in dist`);
  }
  // The core exposes no diff/change export: cross-frame diff is caller-side
  // comparison of packed instances / batch rows.
  assert.deepEqual(fns.filter((name) => /diff|change/.test(name)), [], 'no diff/change kernel export');
  // Optional newer-core additions (for example M591 `air_style_extras_*`) are
  // accepted only when the live core-loader export list declares them.
  const loaderExtras = CORE_FUNCTION_EXPORTS_V5.filter((name) => name.startsWith('air_style_extras_'));
  assert.deepEqual(
    fns.filter((name) => name.startsWith('air_style_extras_')).sort(),
    loaderExtras.slice().sort(),
    'air_style_extras_* surface matches the core-loader export list',
  );
  // Batch / instance / item strides straight off the wasm exports.
  assert.equal(exportsObj.air_render_item_stride_floats(), ITEM_STRIDE_FLOATS);
  assert.equal(exportsObj.air_render_instance_stride_floats(), INSTANCE_STRIDE_FLOATS);
  assert.equal(exportsObj.air_render_batch_stride_u32(), BATCH_STRIDE_U32);
  assert.equal(exportsObj.air_render_node_stride_u32(), 12);
  assert.equal(exportsObj.air_render_style_stride_u32(), 128);

  const adapter = createRenderPlanCoreAdapter(core);
  try {
    const info = adapter.describe();
    assert.equal(info.schema, 'render-plan-core/1');
    assert.equal(info.mode, 'core');
    assert.equal(info.abiVersion, 3);
    assert.equal(info.coreAbiVersion, 5);
    assert.equal(info.requiredExportCount, 55);
    assert.equal(info.s2dAvailable, true);
    assert.equal(info.s2eAvailable, true);
    assert.equal(info.s2iAvailable, true);
    assert.equal(info.disposed, false);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. Instance packing: box + glyph scene with literal 44-float rows
// ---------------------------------------------------------------------------

test('KT28 T1: box + glyph scene packs literal 44-float instances and splits batches by texture page', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const card = element(2, root);
  const text = textNode(3, card, 'Hi');
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.5, 0.5, 0.5, 1] })],
    [card, styleRow({ display: 'block', opacity: 0.5 }, { bgColor: [1, 0, 0, 1], color: [0.25, 0.5, 0.75, 1] })],
    [text, styleRow({ display: 'block', opacity: 1 }, { color: [0.25, 0.5, 0.75, 1] })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [card, { x: 10, y: 10, width: 100, height: 40 }],
    [text, { x: 12, y: 12, width: 50, height: 14 }],
  ]);
  const textRunsProvider = () => ({
    runs: [{
      text: 'Hi',
      rect: [12, 12, 40, 14],
      color: [1, 0.5, 0.25, 1],
      glyphs: [
        { rect: [12, 12, 10, 12], uvs: [0, 0, 0.5, 0.5], textureRef: 2 },
        { rect: [22, 12, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [0.2, 0.4, 0.6, 1], textureRef: 2 },
      ],
    }],
  });
  const res = runBuild(core, {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
    textRunsProvider,
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 0);
  assert.equal(res.planVersion, 1);
  assert.equal(res.itemCount, 4);
  assert.deepEqual(
    res.items.map((it) => `${it.role}:${it.nodeId}:k${it.kind}:page=${it.texOrAtlasPage}`),
    ['background:1:k1:page=0', 'background:2:k1:page=0', 'glyph:3:k5:page=2', 'glyph:3:k5:page=2'],
  );
  assert.equal(res.instanceCount, 4);
  assert.equal(res.instances.length, 4 * INSTANCE_STRIDE_FLOATS);
  assert.equal(res.packed.instanceCount, 4);
  assert.equal(res.packed.strideFloats, INSTANCE_STRIDE_FLOATS);
  assert.equal(res.packed.floatLength, 176);
  assert.equal(res.packed.byteLength, 704);
  assert.equal(res.packed.instanceStream, 'kernel-expanded');

  // Root box: [0,0,200,120], bg [0.5,0.5,0.5,1], kind 1, page 0, aux -1.
  expectInstance(res.instances, 0, {
    aPosSize: [0, 0, 200, 120],
    aMatLoc1: [1, 0, 0, 1],
    aMatLoc2: [0, 0, 0, 0],
    aRadius: [0, 0, 0, 0],
    aColor: [0.5, 0.5, 0.5, 1],
    aParams: [1, 0, -1, 0],
    aExtra: [0, 0, 0, 0],
    aBorderColor: [0, 0, 0, 0],
    aClipRect: [0, 0, -1, 0],
    aUVRect: [0, 0, 1, 1],
    aRadiusY: [0, 0, 0, 0],
  }, 'root instance');
  // Card box: opacity 0.5 (card) * 1 (root) scales bg alpha 1 -> 0.5.
  expectInstance(res.instances, 1, {
    aPosSize: [10, 10, 100, 40],
    aColor: [1, 0, 0, 0.5],
    aParams: [1, 0, -1, 0],
  }, 'card instance');
  // Glyph 0 inherits run color [1, 0.5, 0.25, 1], alpha * 0.5 accumulated opacity.
  expectInstance(res.instances, 2, {
    aPosSize: [12, 12, 10, 12],
    aColor: [1, 0.5, 0.25, 0.5],
    aParams: [5, 2, -1, 0],
    aUVRect: [0, 0, 0.5, 0.5],
    aClipRect: [0, 0, -1, 0],
  }, 'glyph0 instance');
  // Glyph 1 own color [0.2, 0.4, 0.6, 1], alpha * 0.5.
  expectInstance(res.instances, 3, {
    aPosSize: [22, 12, 10, 12],
    aColor: [0.2, 0.4, 0.6, 0.5],
    aParams: [5, 2, -1, 0],
    aUVRect: [0.5, 0, 1, 0.5],
  }, 'glyph1 instance');

  // Batches: page 0 boxes merge (2 instances, kind 1), page 2 glyphs merge (2, kind 5).
  assert.deepEqual(res.batches, [
    {
      firstInstance: 0, instanceCount: 2, kind: 1, texturePage: 0,
      hasGradient: false, hasClipPath: false, byteOffset: 0, byteLength: 352,
    },
    {
      firstInstance: 2, instanceCount: 2, kind: 5, texturePage: 2,
      hasGradient: false, hasClipPath: false, byteOffset: 352, byteLength: 352,
    },
  ]);
  // Raw 8-u32 batch rows: [first, count, kind, page, hasGrad, hasClip, byteOff, byteLen].
  assert.deepEqual(Array.from(res.batchWords), [
    0, 2, 1, 0, 0, 0, 0, 352,
    2, 2, 5, 2, 0, 0, 352, 352,
  ]);
  // Per-item instance ranges [start, count] in item order.
  assert.deepEqual(Array.from(res.itemInstanceRanges), [0, 1, 1, 1, 2, 1, 3, 1]);
  assert.equal(res.itemInstanceRangeStride, 2);
  // Draw map is the identity for this scene.
  assert.deepEqual(Array.from(res.drawItems), [0, 1, 2, 3]);
});

// ---------------------------------------------------------------------------
// 3. Mixed-kind batch merge: box + gradient on one texture page -> kind -1
// ---------------------------------------------------------------------------

test('KT28 T1: box + gradient on the same texture page merge into one mixed-kind (-1) batch with concrete gradient table', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const gradNode = element(2, root);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.2, 0.2, 0.2, 1] })],
    [gradNode, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0, 0, 0, 0], refs: { 108: 1 } })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [gradNode, { x: 10, y: 10, width: 100, height: 60 }],
  ]);
  const sideTables = createSideTables();
  sideTables.gradients.push(gradientRow(45, [
    { offset: { unit: 2, value: 0 }, color: [1, 0, 0, 1] },
    { offset: { unit: 2, value: 50 }, color: [0, 1, 0, 1] },
    { offset: { unit: 2, value: 100 }, color: [0, 0, 1, 1] },
  ]));
  const res = runBuild(core, {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: sideTables,
    layoutOf: (n) => boxes.get(n) || null,
  });

  assert.equal(res.itemCount, 2);
  assert.deepEqual(res.items.map((it) => `${it.role}:${it.nodeId}:k${it.kind}`), ['background:1:k1', 'gradient:2:k2']);
  assert.equal(res.items[1].roleCode, 4);
  closeArray(res.items[1].extra, [45, 0, 3, 0], 'gradient extra [angle, stopBase, stopCount, borderWidth]');
  close(res.items[1].auxHandle, 0, 'gradient aux slot 0');
  closeArray(res.items[1].color, [1, 0, 0, 1], 'gradient color = first stop');

  // Instance 0 is the root box (kind 1); instance 1 is the gradient (kind 2, extra = [45, 0, 3, 0]).
  expectInstance(res.instances, 0, {
    aPosSize: [0, 0, 200, 120],
    aColor: [0.2, 0.2, 0.2, 1],
    aParams: [1, 0, -1, 0],
    aExtra: [0, 0, 0, 0],
  }, 'root box instance');
  expectInstance(res.instances, 1, {
    aPosSize: [10, 10, 100, 60],
    aColor: [1, 0, 0, 1],
    aParams: [2, 0, 0, 0],
    aExtra: [45, 0, 3, 0],
    aUVRect: [0, 0, 1, 1],
  }, 'gradient instance');

  // Consecutive same-page instances merge across kinds; mixed run reports kind -1.
  assert.deepEqual(res.batches, [{
    firstInstance: 0, instanceCount: 2, kind: -1, texturePage: 0,
    hasGradient: true, hasClipPath: false, byteOffset: 0, byteLength: 352,
  }]);
  // The raw u32 row stores kind -1 as 0xffffffff and hasGradient = 1.
  assert.deepEqual(Array.from(res.batchWords), [0, 2, 0xffffffff, 0, 1, 0, 0, 352]);

  // Gradient table: 3 stops x 8 floats/stop = 24 used floats, width 16.
  assert.ok(res.gradTable, 'gradient table present');
  assert.equal(res.gradTable.width, 16);
  assert.equal(res.gradTable.height, 1);
  assert.equal(res.gradTable.stopCount, 3);
  assert.equal(res.gradTable.usedTexels, 6);
  assert.equal(res.gradTable.texelsPerStop, 2);
  assert.equal(res.gradTable.floatsPerStop, 8);
  assert.equal(res.gradTable.version, 1);
  closeArray(Array.from(res.gradTable.data.slice(0, 24)), [
    1, 0, 0, 1, 0, 0, 0, 0,
    0, 1, 0, 1, 0.5, 0, 0, 0,
    0, 0, 1, 1, 1, 0, 0, 0,
  ], 'gradient table stops');
});

// ---------------------------------------------------------------------------
// 4. Cross-frame diff: property + geometry change touches exact instance slots
// ---------------------------------------------------------------------------

test('KT28 T1: cross-frame color+geometry change diffs exactly instance slots [0,1,2,3,16,17,18] and keeps batch layout', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const card = element(2, root);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.1, 0.2, 0.3, 1] })],
    [card, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1] })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
  ]);
  const adapter = createRenderPlanCoreAdapter(core);
  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  };
  try {
    // Frame 1 baseline.
    const f1 = adapter.buildPlan(input);
    assert.equal(f1.planVersion, 1);
    assert.equal(f1.instanceCount, 2);
    assert.deepEqual(f1.batches, [{
      firstInstance: 0, instanceCount: 2, kind: 1, texturePage: 0,
      hasGradient: false, hasClipPath: false, byteOffset: 0, byteLength: 352,
    }]);
    closeArray(Array.from(f1.instances.slice(44, 48)), [10, 20, 100, 40], 'f1 card pos');
    closeArray(Array.from(f1.instances.slice(44 + 16, 44 + 20)), [1, 0, 0, 1], 'f1 card color');

    // Frame 2: card moves to (15,25), grows to 120x50, and turns blue.
    boxes.set(card, { x: 15, y: 25, width: 120, height: 50 });
    rows.set(card, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0, 0, 1, 1] }));
    const f2 = adapter.buildPlan(input);
    assert.equal(f2.planVersion, 2, 'plan version increments per build');
    assert.equal(f2.buildCount, 2);
    assert.equal(f2.instanceCount, 2);
    assert.equal(f2.instances.length, f1.instances.length, 'instance stream length unchanged');
    closeArray(Array.from(f2.instances.slice(44, 48)), [15, 25, 120, 50], 'f2 card pos');
    closeArray(Array.from(f2.instances.slice(44 + 16, 44 + 20)), [0, 0, 1, 1], 'f2 card color');

    // Diff over the 88-float stream: only card aPosSize (44..47) and aColor
    // (60..62) change; root row and alpha slot are byte-identical.
    const diff = diffIndices(Array.from(f1.instances), Array.from(f2.instances));
    assert.deepEqual(diff, [44, 45, 46, 47, 60, 62]);
    // The batch table is unchanged: same single page-0 batch, same byte range.
    assert.deepEqual(f2.batches, f1.batches);
    assert.deepEqual(Array.from(f2.batchWords), Array.from(f1.batchWords));

    // Frame 3: unchanged rebuild yields an empty diff, version still advances.
    const f3 = adapter.buildPlan(input);
    assert.equal(f3.planVersion, 3);
    assert.deepEqual(diffIndices(Array.from(f2.instances), Array.from(f3.instances)), [], 'unchanged frame yields empty instance diff');
    assert.deepEqual(f3.batches, f2.batches);
    assert.deepEqual(Array.from(f3.itemWords), Array.from(f2.itemWords));
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Transform matrix/origin change diffs exactly the translate slots
// ---------------------------------------------------------------------------

test('KT28 T1: transform translate change diffs exactly aMatLoc2 tx/ty slots [52,53] while origin slots stay fixed', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const child = element(2, root);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.5, 0.5, 0.5, 1] })],
    [child, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1], refs: { 110: 1 } })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [child, { x: 20, y: 30, width: 100, height: 80 }],
  ]);
  const mkTables = (tx, ty) => {
    const st = createSideTables();
    st.transforms.push(transformRow([2, 0, 0, 3, tx, ty], { unit: 1, value: 12 }, { unit: 1, value: 8 }));
    return st;
  };
  const adapter = createRenderPlanCoreAdapter(core);
  const mkInput = (tables) => ({
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: tables,
    layoutOf: (n) => boxes.get(n) || null,
  });
  try {
    const f1 = adapter.buildPlan(mkInput(mkTables(5, 6)));
    const f2 = adapter.buildPlan(mkInput(mkTables(9, 14)));
    // Child instance (index 1): aMatLoc1 [2,0,0,3], aMatLoc2 [tx,ty,originX,originY].
    closeArray(Array.from(f1.instances.slice(44 + 4, 44 + 8)), [2, 0, 0, 3], 'f1 child aMatLoc1');
    closeArray(Array.from(f1.instances.slice(44 + 8, 44 + 12)), [5, 6, 12, 8], 'f1 child aMatLoc2');
    closeArray(Array.from(f2.instances.slice(44 + 8, 44 + 12)), [9, 14, 12, 8], 'f2 child aMatLoc2');
    assert.deepEqual(f1.itemMatrices[1], { matrix: [2, 0, 0, 3, 5, 6], origin: [12, 8] });
    assert.deepEqual(f2.itemMatrices[1], { matrix: [2, 0, 0, 3, 9, 14], origin: [12, 8] });

    // Only aMatLoc2 tx/ty change (floats 52, 53 of the 88-float stream).
    const diff = diffIndices(Array.from(f1.instances), Array.from(f2.instances));
    assert.deepEqual(diff, [52, 53]);
    assert.deepEqual(f1.batches, f2.batches, 'batch rows unaffected by transform values');
    assert.equal(f1.planVersion, 1);
    assert.equal(f2.planVersion, 2);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 6. Texture-page change re-groups batches across frames
// ---------------------------------------------------------------------------

test('KT28 T1: texture page change re-groups 3 batches (352/176/176) into 1 merged batch (704) and diffs exactly the page slot', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const a = element(2, root);
  const b = element(4, root);
  const t = textNode(3, a, 'Hi');
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.5, 0.5, 0.5, 1] })],
    [a, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1], color: [1, 1, 1, 1] })],
    [b, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0, 1, 0, 1] })],
    [t, styleRow({ display: 'block', opacity: 1 }, { color: [1, 1, 1, 1] })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [a, { x: 10, y: 10, width: 40, height: 30 }],
    [b, { x: 60, y: 10, width: 40, height: 30 }],
    [t, { x: 12, y: 12, width: 20, height: 14 }],
  ]);
  const mkProvider = (tex) => () => ({
    runs: [{
      text: 'Hi',
      rect: [12, 12, 20, 14],
      color: [1, 1, 1, 1],
      glyphs: [{ rect: [12, 12, 10, 12], uvs: [0, 0, 0.5, 0.5], textureRef: tex }],
    }],
  });
  const adapter = createRenderPlanCoreAdapter(core);
  const mkInput = (tex) => ({
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
    textRunsProvider: mkProvider(tex),
  });
  try {
    // Frame 1: box(root,page0), box(a,page0), glyph(page2), box(b,page0) ->
    // three batches because the glyph's page 2 breaks the page-0 run.
    const f1 = adapter.buildPlan(mkInput(2));
    assert.deepEqual(f1.items.map((it) => `${it.role}:${it.nodeId}:page=${it.texOrAtlasPage}`), [
      'background:1:page=0', 'background:2:page=0', 'glyph:3:page=2', 'background:4:page=0',
    ]);
    assert.deepEqual(f1.batches, [
      {
        firstInstance: 0, instanceCount: 2, kind: 1, texturePage: 0,
        hasGradient: false, hasClipPath: false, byteOffset: 0, byteLength: 352,
      },
      {
        firstInstance: 2, instanceCount: 1, kind: 5, texturePage: 2,
        hasGradient: false, hasClipPath: false, byteOffset: 352, byteLength: 176,
      },
      {
        firstInstance: 3, instanceCount: 1, kind: 1, texturePage: 0,
        hasGradient: false, hasClipPath: false, byteOffset: 528, byteLength: 176,
      },
    ]);
    assert.deepEqual(Array.from(f1.batchWords), [
      0, 2, 1, 0, 0, 0, 0, 352,
      2, 1, 5, 2, 0, 0, 352, 176,
      3, 1, 1, 0, 0, 0, 528, 176,
    ]);

    // Frame 2: glyph moves to page 0 -> every instance shares page 0, so the
    // whole run merges into one mixed-kind (-1) batch covering all 4 instances.
    const f2 = adapter.buildPlan(mkInput(0));
    assert.equal(f2.planVersion, 2);
    assert.equal(f2.batchCount, 1);
    assert.deepEqual(f2.batches, [{
      firstInstance: 0, instanceCount: 4, kind: -1, texturePage: 0,
      hasGradient: false, hasClipPath: false, byteOffset: 0, byteLength: 704,
    }]);
    assert.deepEqual(Array.from(f2.batchWords), [0, 4, 0xffffffff, 0, 0, 0, 0, 704]);
    // Glyph instance (index 2) aParams = [kind 5, texPage 0, aux -1, flags 0].
    assert.deepEqual(Array.from(f2.instances.slice(2 * INSTANCE_STRIDE_FLOATS + 20, 2 * INSTANCE_STRIDE_FLOATS + 24)), [5, 0, -1, 0]);

    // Instance stream geometry/colors are identical; only the glyph page float
    // at index 2*44+21 = 109 changes. The batch table carries the structural diff.
    const diff = diffIndices(Array.from(f1.instances), Array.from(f2.instances));
    assert.deepEqual(diff, [109]);
    assert.notDeepEqual(f2.batches, f1.batches, 'batch grouping reflects the page change');
    // Per-item ranges stay 1:1 item->instance in both frames.
    assert.deepEqual(Array.from(f2.itemInstanceRanges), Array.from(f1.itemInstanceRanges));
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 7. Structural change across frames shrinks the batch table
// ---------------------------------------------------------------------------

test('KT28 T1: removing a child shrinks items/instances/batches from 3 to 2 and keeps remaining rows byte-identical', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const a = element(2, root);
  const b = element(3, root);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.1, 0.2, 0.3, 1] })],
    [a, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1] })],
    [b, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0, 1, 0, 1] })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [a, { x: 10, y: 20, width: 30, height: 40 }],
    [b, { x: 50, y: 20, width: 30, height: 40 }],
  ]);
  const adapter = createRenderPlanCoreAdapter(core);
  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  };
  try {
    const f1 = adapter.buildPlan(input);
    assert.equal(f1.itemCount, 3);
    assert.equal(f1.instanceCount, 3);
    assert.equal(f1.batchCount, 1);
    assert.deepEqual(Array.from(f1.batchWords), [0, 3, 1, 0, 0, 0, 0, 528]);
    assert.deepEqual(f1.items.map((it) => it.nodeId), [1, 2, 3]);

    // Frame 2: child b is removed from the tree.
    root.childNodes.pop();
    b.parentNode = null;
    const f2 = adapter.buildPlan(input);
    assert.equal(f2.planVersion, 2);
    assert.equal(f2.itemCount, 2);
    assert.equal(f2.instanceCount, 2);
    assert.equal(f2.batchCount, 1);
    assert.deepEqual(Array.from(f2.batchWords), [0, 2, 1, 0, 0, 0, 0, 352]);
    assert.deepEqual(f2.items.map((it) => it.nodeId), [1, 2]);
    // Remaining two instance rows are byte-identical to the first frame prefix.
    assert.deepEqual(Array.from(f2.instances), Array.from(f1.instances.slice(0, 2 * INSTANCE_STRIDE_FLOATS)));
    // Batch count did not change, but byteLength dropped by one instance (176B).
    assert.equal(f1.batches[0].byteLength - f2.batches[0].byteLength, 176);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 8. Empty plan (display:none) yields an empty batch table
// ---------------------------------------------------------------------------

test('KT28 T1: display:none root produces an empty plan with zero items/instances/batches and empty diff vs itself', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const rows = new Map([
    [root, styleRow({ display: 'none', opacity: 1 }, { bgColor: [1, 0, 0, 1] })],
  ]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 100, height: 80 }]]);
  const adapter = createRenderPlanCoreAdapter(core);
  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  };
  try {
    const f1 = adapter.buildPlan(input);
    assert.equal(f1.ok, true);
    assert.equal(f1.status, 0);
    assert.equal(f1.itemCount, 0);
    assert.equal(f1.instanceCount, 0);
    assert.equal(f1.batchCount, 0);
    assert.deepEqual(f1.batches, []);
    assert.equal(f1.batchWords.length, 0);
    assert.equal(f1.instances.length, 0);
    assert.equal(f1.itemInstanceRangeCount, 0);
    assert.equal(f1.packed.instanceCount, 0);
    assert.equal(f1.packed.byteLength, 0);

    // An unchanged empty frame yields an empty diff and still bumps version.
    const f2 = adapter.buildPlan(input);
    assert.equal(f2.planVersion, 2);
    assert.deepEqual(diffIndices(Array.from(f1.instances), Array.from(f2.instances)), []);
    assert.deepEqual(f2.batches, []);
    assert.deepEqual(Array.from(f2.batchWords), []);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 9. Style-kernel facade -> adapter: clip shape and batch hasClipPath
// ---------------------------------------------------------------------------

test('KT28 T1: style-kernel resolver clip-path flows into CLIP_PATH flag, clip slot 0 and hasClipPath batch flag across frames', () => {
  const { core } = instantiateCore();
  const root = element(1, null, { className: 'root' });
  const card = element(2, root, { className: 'card' });
  card.parentNode = root;
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [card, { x: 20, y: 30, width: 100, height: 60 }],
  ]);
  const mkRules = (inset) => [
    { selector: '.root', declarations: { display: 'block', width: '200px', height: '120px', 'background-color': 'rgb(10, 20, 30)' } },
    {
      selector: '.card',
      declarations: {
        display: 'block',
        width: '100px',
        height: '60px',
        'background-color': 'rgba(200, 100, 50, 0.5)',
        'clip-path': inset,
      },
    },
  ];
  const adapter = createRenderPlanCoreAdapter(core);
  const buildFrame = (inset) => {
    const facade = createStyleKernelResolver({ core, precompiledRules: apr1FromRules(mkRules(inset)) });
    try {
      const resolved = facade.resolveTree(root, { viewport: VP });
      assert.deepEqual(resolved.nodeErrors, [], 'style kernel resolve produced no node errors');
      return adapter.buildPlan({
        root,
        layoutOf: (n) => boxes.get(n) || null,
        viewport: VP,
        styleOf: () => null,
        styleRecordV2Of: (n) => resolved.stylesV2.get(n) || null,
        styleRecordV2SideTables: resolved.sideTablesV2,
      });
    } finally {
      facade.dispose();
    }
  };
  try {
    // Frame 1: inset(10px 20px 30px 40px) on a 100x60 card at (20,30).
    // Inset clip rect: x = 20+40 = 60, y = 30+10 = 40, w = 100-40-20 = 40, h = 60-10-30 = 20.
    const f1 = buildFrame('inset(10px 20px 30px 40px)');
    assert.deepEqual(f1.items.map((it) => `${it.role}:${it.nodeId}:flags=${it.flags}:aux=${it.auxHandle}`), [
      'background:1:flags=0:aux=-1', 'background:2:flags=128:aux=0',
    ]);
    assert.ok(f1.clipTable, 'clip table present');
    assert.equal(f1.clipTable.width, 129);
    assert.equal(f1.clipTable.height, 1);
    // Clip row header [kind=2 inset, fillRule, p0, p1, rect x,y,w,h].
    assert.deepEqual(Array.from(f1.clipTable.data.slice(0, 8)), [2, 0, 0, 0, 60, 40, 40, 20]);
    assert.deepEqual(f1.batches, [{
      firstInstance: 0, instanceCount: 2, kind: 1, texturePage: 0,
      hasGradient: false, hasClipPath: true, byteOffset: 0, byteLength: 352,
    }]);
    // Card instance aParams = [kind 1, page 0, clipSlot 0, CLIP_PATH 128].
    assert.deepEqual(Array.from(f1.instances.slice(44 + 20, 44 + 24)), [1, 0, 0, 128]);
    closeArray(Array.from(f1.instances.slice(44 + 16, 44 + 20)), [0.7843137, 0.3921569, 0.1960784, 0.5], 'card rgba(200,100,50,0.5)');

    // Frame 2: inset(5px) -> rect x = 20+5 = 25, y = 30+5 = 35, w = 90, h = 50.
    const f2 = buildFrame('inset(5px)');
    assert.equal(f2.planVersion, 2);
    assert.deepEqual(Array.from(f2.clipTable.data.slice(0, 8)), [2, 0, 0, 0, 25, 35, 90, 50]);
    assert.deepEqual(f2.batches, f1.batches, 'batch shape unchanged by clip geometry');
    // The instance stream is clip-slot keyed, so both frames pack identical
    // instance bytes while the clip table carries the geometry change.
    assert.deepEqual(diffIndices(Array.from(f1.instances), Array.from(f2.instances)), []);
    assert.notDeepEqual(Array.from(f2.clipTable.data.slice(4, 8)), Array.from(f1.clipTable.data.slice(4, 8)));
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 10. Direct wasm export calls: manual staging, memory growth, two-frame diff
// ---------------------------------------------------------------------------

test('KT28 T1: direct air_render_* session staging matches adapter bytes, diffs exactly [44..47,60,62] across frames, survives memory growth', () => {
  const { core, exportsObj: e, memory } = instantiateCore();
  const handle = e.air_render_session_new() >>> 0;
  assert.notEqual(handle, 0);
  assert.equal(e.air_render_set_viewport(handle, 200, 120, 1, 0, 0), 0);

  const children = Uint32Array.from([1]);
  const mkNodes = (rect) => {
    const nodes = new Uint32Array(24);
    nodes.set(directNodeRow(1, -1, 0, 1, 0, [0, 0, 200, 120]), 0);
    nodes.set(directNodeRow(2, 0, 0, 0, 1, rect), 12);
    return nodes;
  };
  const mkStyles = (color) => {
    const styles = new Uint32Array(256);
    styles.set(styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.2, 0.3, 0.4, 1] }), 0);
    styles.set(styleRow({ display: 'block', opacity: 1 }, { bgColor: color }), 128);
    return styles;
  };
  const applyFrame = (nodes, styles) => {
    const [nodesPtr, childrenPtr] = stageMany(e, [nodes, children]);
    assert.equal(e.air_render_set_tree(handle, nodesPtr, nodes.length, childrenPtr, children.length), 0);
    const [stylesPtr] = stageMany(e, [styles]);
    assert.equal(e.air_render_set_styles(handle, stylesPtr, styles.length), 0);
    return e.air_render_build(handle);
  };

  // Frame 1: child rect [10,20,100,40], red.
  assert.equal(applyFrame(mkNodes([10, 20, 100, 40]), mkStyles([1, 0, 0, 1])), 0);
  const s1 = snapshotSession(e, handle);
  assert.equal(s1.planVersion, 1);
  assert.equal(s1.itemCount, 2);
  assert.equal(s1.instanceCount, 2);
  assert.equal(s1.batchCount, 1);
  assert.deepEqual(s1.batchWords, [0, 2, 1, 0, 0, 0, 0, 352]);
  assert.equal(e.air_render_last_status(handle), 0);
  assert.equal(e.air_render_protocol_error_len(handle), 0);

  // Grow wasm memory (forces every earlier view to detach) and confirm the
  // contract: stale views detach and a freshly constructed view over the new
  // memory.buffer works. The staging slot may be reallocated by growth, so the
  // caller must re-stage and rebuild fresh views after any capacity call.
  const stagedProbePtr = stageWords(e, mkNodes([10, 20, 100, 40]));
  const preGrowView = new Uint32Array(memory.buffer, stagedProbePtr, 24);
  assert.equal(preGrowView[12], 0, 'child parent index 0');
  const grownPtr = e.air_render_input_ensure_capacity(2 * 1024 * 1024) >>> 0;
  assert.notEqual(grownPtr, 0);
  assert.ok(memory.buffer.byteLength > 2 * 1024 * 1024, 'memory grew past 2 MiB');
  assert.equal(preGrowView.buffer.byteLength, 0, 'pre-growth view detached');
  // Fresh view over the grown buffer is readable (no detached-buffer throw).
  const freshProbe = new Uint32Array(memory.buffer, grownPtr, 4);
  assert.equal(freshProbe.length, 4, 'fresh view constructed over grown memory');
  assert.equal(e.air_render_input_capacity_u32() >= 512 * 1024, true, 'capacity covers the 2 MiB request');
  // Re-stage frame 1 after growth: build must still succeed with fresh views.
  assert.equal(applyFrame(mkNodes([10, 20, 100, 40]), mkStyles([1, 0, 0, 1])), 0);
  const s1AfterGrow = snapshotSession(e, handle);
  assert.equal(s1AfterGrow.planVersion, 2);
  assert.deepEqual(s1AfterGrow.instances, s1.instances, 're-staged rebuild after growth is byte-identical');
  assert.deepEqual(s1AfterGrow.batchWords, s1.batchWords);

  // Frame 2: child rect [15,25,120,50], blue.
  assert.equal(applyFrame(mkNodes([15, 25, 120, 50]), mkStyles([0, 0, 1, 1])), 0);
  const s2 = snapshotSession(e, handle);
  assert.equal(s2.planVersion, 3);
  assert.equal(s2.instanceCount, 2);
  assert.deepEqual(s2.batchWords, s1.batchWords);
  // Literal child row values: aPosSize [15,25,120,50], aColor [0,0,1,1].
  closeArray(s2.instances.slice(44, 48), [15, 25, 120, 50], 'direct frame2 child pos');
  closeArray(s2.instances.slice(44 + 16, 44 + 20), [0, 0, 1, 1], 'direct frame2 child color');
  // Cross-frame instance diff: exactly the four pos floats + rgb slots.
  assert.deepEqual(diffIndices(s1.instances, s2.instances), [44, 45, 46, 47, 60, 62]);
  // Batch rows unchanged across the geometry/color change.
  assert.deepEqual(diffIndices(s1.batchWords, s2.batchWords), []);

  // Unchanged frame 3: empty instance and batch diffs, version bumps.
  assert.equal(applyFrame(mkNodes([15, 25, 120, 50]), mkStyles([0, 0, 1, 1])), 0);
  const s3 = snapshotSession(e, handle);
  assert.equal(s3.planVersion, 4);
  assert.deepEqual(diffIndices(s2.instances, s3.instances), [], 'unchanged frame yields empty instance diff');
  assert.deepEqual(diffIndices(s2.batchWords, s3.batchWords), [], 'unchanged frame yields empty batch diff');
  assert.deepEqual(s3.items, s2.items, 'item rows byte-identical on rebuild');

  // Cross-check: a fresh adapter building the same frame-2 input produces the
  // same literal instance bytes as the manual session staging.
  const root = element(1);
  const child = element(2, root);
  const rows = new Map([
    [root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.2, 0.3, 0.4, 1] })],
    [child, styleRow({ display: 'block', opacity: 1 }, { bgColor: [0, 0, 1, 1] })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [child, { x: 15, y: 25, width: 120, height: 50 }],
  ]);
  const adapterRes = runBuild(core, {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  });
  assert.deepEqual(s2.instances, Array.from(adapterRes.instances), 'manual session instances byte-equal adapter');
  assert.deepEqual(s2.batchWords, Array.from(adapterRes.batchWords), 'manual session batches byte-equal adapter');
  assert.deepEqual(s2.items, Array.from(adapterRes.itemWords), 'manual session items byte-equal adapter');

  // Session free is idempotent (1 then 0) and freed handles fail closed.
  assert.equal(e.air_render_session_free(handle), 1);
  assert.equal(e.air_render_session_free(handle), 0);
  assert.equal(e.air_render_build(handle), 1, 'freed handle build -> STATUS_INVALID_HANDLE');
  assert.equal(e.air_render_instance_count(handle), 0);
  assert.equal(e.air_render_batch_count(handle), 0);
  assert.equal(e.air_render_plan_version(handle), 0);
});

// ---------------------------------------------------------------------------
// 11. T2 fail-closed: invalid inputs and kernel status errors
// ---------------------------------------------------------------------------

test('KT28 T2: invalid build inputs fail closed with typed staging/input errors (no silent empty plan)', () => {
  const { core } = instantiateCore();
  const root = element(1);
  const boxes = new Map([[root, { x: 0, y: 0, width: 100, height: 80 }]]);
  const mkInput = (rows, extra = {}) => ({
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
    ...extra,
  });
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    expectCoreError(() => adapter.buildPlan(null), RENDER_PLAN_CORE_ERROR.INVALID_INPUT);
    expectCoreError(() => adapter.buildPlan(42), RENDER_PLAN_CORE_ERROR.INVALID_INPUT);
    expectCoreError(() => adapter.buildPlan({}), RENDER_PLAN_CORE_ERROR.INVALID_INPUT, (err) => err.field === 'root');
    expectCoreError(
      () => adapter.buildPlan({ root, viewport: VP, layoutOf: () => null }),
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      (err) => err.field === 'styleOf',
    );
    // Missing style row for an element node.
    expectCoreError(
      () => adapter.buildPlan(mkInput(new Map())),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'missing-style-record-v2' && err.nodeId === 1,
    );
    // Unsupported schema revision 9.
    const badRev = styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1], word: { 0: 9 } });
    expectCoreError(
      () => adapter.buildPlan(mkInput(new Map([[root, badRev]]))),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'schema-rev-unsupported' && err.nodeId === 1,
    );
    // Unknown z-index kind 7.
    const badZ = styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1], word: { 81: 7 } });
    expectCoreError(
      () => adapter.buildPlan(mkInput(new Map([[root, badZ]]))),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'v2-normalize-failed' && err.normalizeCode === 'INVALID_KIND',
    );
    // Malformed viewport fails closed before touching the kernel.
    const goodRow = styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1] });
    expectCoreError(
      () => adapter.buildPlan(mkInput(new Map([[root, goodRow]]), { viewport: 'nope' })),
      RENDER_PLAN_CORE_ERROR.INVALID_VIEWPORT,
    );
    // A failed build leaves buildCount untouched, then a good build works.
    assert.equal(adapter.buildCount, 0);
    const good = adapter.buildPlan(mkInput(new Map([[root, goodRow]])));
    assert.equal(good.planVersion, 1);
    assert.equal(good.instanceCount, 1);
    assert.equal(adapter.buildCount, 1);
    // Failed rebuild keeps the version; next good rebuild increments it.
    expectCoreError(
      () => adapter.buildPlan(mkInput(new Map())),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
    );
    assert.equal(adapter.buildCount, 1);
    const rebuilt = adapter.buildPlan(mkInput(new Map([[root, goodRow]])));
    assert.equal(rebuilt.planVersion, 2);
    assert.equal(rebuilt.instanceCount, 1);
  } finally {
    adapter.dispose();
  }
  // Disposed adapter fails closed with DISPOSED.
  expectCoreError(
    () => adapter.buildPlan(mkInput(new Map([[root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1] })]]))),
    RENDER_PLAN_CORE_ERROR.DISPOSED,
  );
});

// ---------------------------------------------------------------------------
// 12. T2 fault-injected export wrappers fail closed (no silent success)
// ---------------------------------------------------------------------------

test('KT28 T2: fault-injected export wrappers fail closed with typed kernel errors and wasm exports are non-writable', () => {
  const { exportsObj, memory } = instantiateCore();
  const rawInstance = new WebAssembly.Instance(WASM_MODULE, {});
  const rawDesc = Object.getOwnPropertyDescriptor(rawInstance.exports, 'air_render_build');
  assert.equal(rawDesc.writable, false, 'wasm exports are non-writable');
  assert.equal(Object.isFrozen(rawInstance.exports), true, 'wasm exports object is frozen');

  // Fault injection must spread into a plain object; overriding the frozen
  // exports object directly would throw in strict mode.
  const wrapped = { ...rawInstance.exports };
  assert.equal(Object.getOwnPropertyDescriptor(wrapped, 'air_render_build').writable, true, 'spread wrapper is writable');

  const root = element(1);
  const rows = new Map([[root, styleRow({ display: 'block', opacity: 1 }, { bgColor: [1, 0, 0, 1] })]]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 10, height: 10 }]]);
  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  };
  const withOverrides = (overrides) => ({ exports: { ...exportsObj, ...overrides }, memory });
  const run = (overrides) => {
    const adapter = createRenderPlanCoreAdapter(withOverrides(overrides));
    try {
      return adapter.buildPlan(input);
    } finally {
      adapter.dispose();
    }
  };

  // Kernel build status mapping: 3 -> UNSUPPORTED_FEATURE (feature + node),
  // 2 -> PROTOCOL_ERROR, 4 -> INVALID_ARGUMENT, 9 -> UNKNOWN_STATUS.
  expectCoreError(
    () => run({ air_render_build: () => 3, air_render_unsupported_feature: () => 7, air_render_unsupported_node: () => 42 }),
    RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
    (err) => err.status === 3 && err.feature === 7 && err.featureName === 'background-layers' && err.nodeId === 42 && err.stage === 'build',
  );
  expectCoreError(
    () => run({ air_render_build: () => 2 }),
    RENDER_PLAN_CORE_ERROR.KERNEL_PROTOCOL_ERROR,
    (err) => err.status === 2 && err.stage === 'build',
  );
  expectCoreError(
    () => run({ air_render_build: () => 4 }),
    RENDER_PLAN_CORE_ERROR.KERNEL_INVALID_ARGUMENT,
    (err) => err.status === 4 && err.stage === 'build',
  );
  expectCoreError(
    () => run({ air_render_build: () => 9 }),
    RENDER_PLAN_CORE_ERROR.KERNEL_UNKNOWN_STATUS,
    (err) => err.status === 9,
  );
  // Setter failures map to their exact stage.
  expectCoreError(
    () => run({ air_render_set_tree: () => 4 }),
    RENDER_PLAN_CORE_ERROR.KERNEL_INVALID_ARGUMENT,
    (err) => err.stage === 'set_tree',
  );
  expectCoreError(
    () => run({ air_render_set_blend: () => 4 }),
    RENDER_PLAN_CORE_ERROR.KERNEL_INVALID_ARGUMENT,
    (err) => err.stage === 'set_blend',
  );
  // Output pointer / count faults -> INVALID_OUTPUT_POINTER, never a silent
  // empty plan or empty batch table.
  expectCoreError(
    () => run({ air_render_instances_ptr: () => 0 }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'instances',
  );
  expectCoreError(
    () => run({ air_render_batches_ptr: () => 0 }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'batches',
  );
  expectCoreError(
    () => run({ air_render_batch_count: () => 0xffffffff }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'batches',
  );
  expectCoreError(
    () => run({ air_render_session_new: () => 0 }),
    RENDER_PLAN_CORE_ERROR.SESSION_NEW_FAILED,
  );
  expectCoreError(
    () => run({ air_render_input_ensure_capacity: () => 0 }),
    RENDER_PLAN_CORE_ERROR.STAGING_CAPACITY_EXCEEDED,
  );

  // Bind-time fail-closed: retired ABI, invalid caps, missing render-ext,
  // stride mismatch, missing export, memory mismatch.
  expectCoreError(
    () => createRenderPlanCoreAdapter(withOverrides({ air_core_abi_version: () => 1 })),
    RENDER_PLAN_CORE_ERROR.CORE_ABI_VERSION_UNSUPPORTED,
    (err) => err.abiVersion === 1,
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(withOverrides({ air_core_capabilities: () => 0x80000000 })),
    RENDER_PLAN_CORE_ERROR.CAPABILITIES_INVALID,
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(withOverrides({ air_core_capabilities: () => 0x8 })),
    RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
    (err) => err.reason === 'render-ext-missing',
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(withOverrides({ air_render_instance_stride_floats: () => 43 })),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'instanceFloats' && err.actual === 43 && err.expected === 44,
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(withOverrides({ air_render_batch_stride_u32: () => 7 })),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'batchU32' && err.actual === 7 && err.expected === 8,
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter(withOverrides({ air_render_build: undefined })),
    RENDER_PLAN_CORE_ERROR.MISSING_EXPORTS,
    (err) => err.missing.includes('air_render_build'),
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter({ exports: { ...exportsObj }, memory: { buffer: new ArrayBuffer(8) } }),
    RENDER_PLAN_CORE_ERROR.MEMORY_MISMATCH,
    (err) => err.reason === 'exports-vs-wrapper',
  );
});

// ---------------------------------------------------------------------------
// 13. T2 direct session hostile inputs and failure-clearing semantics
// ---------------------------------------------------------------------------

test('KT28 T2: direct session rejects invalid handles/misaligned staging and a failed build clears outputs while keeping plan version', () => {
  const { exportsObj: e } = instantiateCore();
  const handle = e.air_render_session_new() >>> 0;
  assert.notEqual(handle, 0);
  assert.equal(e.air_render_set_viewport(handle, 200, 120, 1, 0, 0), 0);

  const nodes = new Uint32Array(12);
  nodes.set(directNodeRow(1, -1, 0, 0, 0, [0, 0, 100, 80]), 0);
  const goodStyle = styleRow({ display: 'block', opacity: 1 }, { bgColor: [0.2, 0.3, 0.4, 1] });

  // Misaligned / null / wrong-word-count staging -> STATUS_INVALID_ARGUMENT (4).
  const nodesPtr = stageWords(e, nodes);
  assert.equal(e.air_render_set_tree(handle, nodesPtr + 1, 12, 0, 0), 4, 'misaligned tree pointer');
  assert.equal(e.air_render_set_tree(handle, 0, 12, 0, 0), 4, 'null tree pointer');
  assert.equal(e.air_render_set_tree(handle, nodesPtr, 11, 0, 0), 4, 'non-multiple-of-12 node words');
  assert.equal(e.air_render_set_tree(handle, nodesPtr, 12, 0, 0), 0, 'valid tree accepted');
  const stylesPtr = stageWords(e, goodStyle);
  assert.equal(e.air_render_set_styles(handle, stylesPtr, 127), 4, 'non-multiple-of-128 style words');
  assert.equal(e.air_render_set_styles(handle, stylesPtr, 128), 0, 'valid styles accepted');

  // Invalid handle: build -> 1 (INVALID_HANDLE); count/pointer probes -> 0.
  assert.equal(e.air_render_build(0xdead), 1, 'invalid handle build status');
  assert.equal(e.air_render_instance_count(0xdead), 0);
  assert.equal(e.air_render_batch_count(0xdead), 0);
  assert.equal(e.air_render_instances_ptr(0xdead), 0);
  assert.equal(e.air_render_batches_ptr(0xdead), 0);
  assert.equal(e.air_render_plan_version(0xdead), 0);
  assert.equal(e.air_render_last_status(0xdead), 1);

  // Good build: 1 instance, 1 batch.
  assert.equal(e.air_render_build(handle), 0);
  assert.equal(e.air_render_plan_version(handle), 1);
  assert.equal(e.air_render_instance_count(handle), 1);
  assert.equal(e.air_render_batch_count(handle), 1);
  const s1 = snapshotSession(e, handle);
  assert.deepEqual(s1.batchWords, [0, 1, 1, 0, 0, 0, 0, 176]);
  closeArray(s1.instances.slice(16, 20), [0.2, 0.3, 0.4, 1], 'direct good build color');

  // Corrupt style schema rev to 4 (unsupported) -> STATUS_PROTOCOL_ERROR (2),
  // outputs cleared to zero, plan version unchanged, protocol error recorded.
  const badStyle = new Uint32Array(goodStyle);
  badStyle[0] = 4;
  const badPtr = stageWords(e, badStyle);
  assert.equal(e.air_render_set_styles(handle, badPtr, 128), 0);
  assert.equal(e.air_render_build(handle), 2, 'unsupported schema rev -> STATUS_PROTOCOL_ERROR');
  assert.equal(e.air_render_last_status(handle), 2);
  assert.equal(e.air_render_plan_version(handle), 1, 'failed build keeps plan version');
  assert.equal(e.air_render_item_count(handle), 0, 'failed build clears items');
  assert.equal(e.air_render_instance_count(handle), 0, 'failed build clears instances');
  assert.equal(e.air_render_batch_count(handle), 0, 'failed build clears batches');
  const peLen = e.air_render_protocol_error_len(handle) >>> 0;
  assert.ok(peLen > 0, 'protocol error recorded');
  const peMsg = new TextDecoder().decode(
    new Uint8Array(e.memory.buffer, e.air_render_protocol_error_ptr(handle) >>> 0, peLen).slice(),
  );
  assert.equal(peMsg, 'style-record-invalid');

  // Restore the valid style row: build succeeds again and version increments.
  const restorePtr = stageWords(e, goodStyle);
  assert.equal(e.air_render_set_styles(handle, restorePtr, 128), 0);
  assert.equal(e.air_render_build(handle), 0);
  assert.equal(e.air_render_plan_version(handle), 2);
  assert.equal(e.air_render_instance_count(handle), 1);
  assert.equal(e.air_render_batch_count(handle), 1);
  assert.equal(e.air_render_protocol_error_len(handle), 0, 'protocol error cleared on success');
  assert.equal(e.air_render_session_free(handle), 1);
});

// ---------------------------------------------------------------------------
// 14. T2 provider binding, determinism across cores, and source hygiene
// ---------------------------------------------------------------------------

test('KT28 T2: valueCore/inlineCore providers bind and restore, two cores build byte-identical output, and source stays kernel-only', () => {
  const first = instantiateCore();
  const second = instantiateCore();
  const root = element(1);
  const style = styleRow({ display: 'block', opacity: 0.75 }, { bgColor: [0.1, 0.2, 0.3, 1], radius: [1, 2, 3, 4] });
  const rows = new Map([[root, style]]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 100, height: 60 }]]);
  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: createSideTables(),
    layoutOf: (n) => boxes.get(n) || null,
  };

  const previousValue = getValueCoreAdapterProvider();
  const previousInline = getInlineCoreAdapterProvider();
  const valueAdapter = createValueCoreAdapter({ exports: first.exportsObj, memory: first.memory });
  const inlineAdapter = createInlineCoreAdapter({ exports: first.exportsObj, memory: first.memory });
  let withProviders;
  try {
    setValueCoreAdapterProvider(valueAdapter);
    setInlineCoreAdapterProvider(inlineAdapter);
    assert.equal(getValueCoreAdapterProvider(), valueAdapter);
    assert.equal(getInlineCoreAdapterProvider(), inlineAdapter);
    withProviders = runBuild(first.core, input);
  } finally {
    setValueCoreAdapterProvider(previousValue);
    setInlineCoreAdapterProvider(previousInline);
  }
  assert.equal(getValueCoreAdapterProvider(), previousValue, 'valueCore provider restored');
  assert.equal(getInlineCoreAdapterProvider(), previousInline, 'inlineCore provider restored');
  assert.equal(withProviders.instanceCount, 1);
  assert.equal(withProviders.batchCount, 1);
  // opacity 0.75 scales bg alpha 1 -> 0.75; radius [1,2,3,4] mirrors into aRadiusY.
  closeArray(withProviders.instances.slice(16, 20), [0.1, 0.2, 0.3, 0.75], 'provider-bound build color');
  closeArray(withProviders.instances.slice(12, 16), [1, 2, 3, 4], 'provider-bound build radius');
  closeArray(withProviders.instances.slice(40, 44), [1, 2, 3, 4], 'provider-bound build radiusY');

  // Determinism: a second fresh core instance produces byte-identical output.
  const plain = runBuild(second.core, input);
  assert.deepEqual(Array.from(plain.itemWords), Array.from(withProviders.itemWords), 'item rows deterministic across cores');
  assert.deepEqual(Array.from(plain.instances), Array.from(withProviders.instances), 'instances deterministic across cores');
  assert.deepEqual(Array.from(plain.batchWords), Array.from(withProviders.batchWords), 'batches deterministic across cores');

  // Source hygiene: LF endings, kernel-only imports on an explicit allowlist.
  const source = readFileSync(new URL(import.meta.url), 'utf8');
  assert.equal(source.includes('\r'), false, 'test file uses LF line endings only');
  assert.ok(source.length > 0);
  const imports = [...source.matchAll(/^import[\s\S]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
  const allowedImports = new Set([
    'node:test',
    'node:assert/strict',
    'node:fs',
    '../../src/air-contracts/instance-layout.mjs',
    '../../src/air-contracts/style-record-v2.mjs',
    '../../src/air-contracts/style-side-tables-core.mjs',
    '../../src/air-kernel-core/core-loader.mjs',
    '../../src/air-runtime/render-plan-core.mjs',
    '../../src/air-style/kernel-resolver.mjs',
    '../../src/air-style/selector.mjs',
    '../../src/air-style/value-core-adapter.mjs',
    '../../src/air-vnode/inline-core-adapter.mjs',
    '../../tools/air-compiler/precompiled-rules.mjs',
  ]);
  const isAllowlistedSpecifier = (allowed, specifier) => allowed.has(specifier);
  assert.deepEqual([...new Set(imports)].sort(), [...allowedImports].sort(), 'test imports equal the allowlist');
  for (const spec of imports) {
    assert.ok(isAllowlistedSpecifier(allowedImports, spec), `disallowed import ${spec}`);
  }
  assert.equal(
    isAllowlistedSpecifier(allowedImports, './evil-external-value-parser.mjs'),
    false,
    'mutation self-check: test allowlist rejects an unknown external value parser',
  );
  assert.match(source, /\bcreateRenderPlanCoreAdapter\b/);
  assert.match(source, /\bcreateStyleKernelResolver\b/);
  assert.match(source, /air_render_build/);
  assert.match(source, /air_render_input_ensure_capacity/);
  const executable = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
  const styleResolverToken = ['Style', 'Resolver'].join('');
  assert.equal(executable.includes(styleResolverToken), false, 'JS style resolver is never referenced in executable code');
  // No retired JS planner mode selector anywhere in the file.
  const modeToken = ['render', 'Plan', 'Mode'].join('');
  assert.equal(executable.includes(modeToken), false, 'no planner mode option is passed');
});
