// M394 S2i Stage B: render-plan core adapter per-item instance-range decode,
// kernel-expanded instance stream (kernel Cargo feature `abi-v7`) and draw-view
// compaction.
//
// Covers:
//   - feature detection: the 3 S2i exports
//     (`air_render_item_instance_range_count` / `_ptr` / `_stride_u32` = 2);
//     partial surfaces keep `s2iAvailable` false; stride mismatch / throwing
//     probes fail closed with STRIDE_MISMATCH / STRIDE_PROBE_FAILED;
//     `describe().s2iAvailable` stays a non-enumerable own property;
//   - lower cores (dist-v4 / dist-v3 / dist-v2) stay `s2iAvailable: false` and
//     keep the 1:1 item<->instance behavior (no marker, no range table);
//   - synthetic expanded core: per-item `[instanceStart, instanceCount]` range
//     decode, packed marker + range mapping, drawPacked compaction by draw-map
//     order, and fail-closed range invariant validation
//     (INVALID_OUTPUT_RANGE / INVALID_OUTPUT_POINTER);
//   - standalone abi-v7 kernel parity vs the JS renderer repack oracle
//     (`expandShadowSpecs` -> `writeRenderInstance` with a seeded
//     GradientTableBuilder): identity scenes, per-side border strips, glyph
//     text-shadow halos, glyph stroke split, glyph text-gradient fill +
//     gradient-table append, mixed halo + stroke + per-side scene and composite
//     draw-map drawPacked compaction; expanded-stream batches vs groupInstances.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  buildRenderPlan,
  createDrawRenderPlan,
} from '../../src/air-runtime/render-plan.mjs';
import {
  ITEM_INSTANCE_RANGE_STRIDE_U32,
  KERNEL_EXPANDED_INSTANCE_STREAM,
  RENDER_PLAN_CORE_ERROR,
  RENDER_PLAN_CORE_S2I_EXPORTS,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import {
  GradientTableBuilder,
  expandShadowSpecs,
  groupInstances,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const V4_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v4/audit_core.wasm', import.meta.url)));
const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const V2_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url)));
const ABI_V7_WASM_PATH = process.env.AUDIT_RENDER_ABI_V7_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v7', 'audit_render_plan_kernel.wasm');
const ABI_V7_SKIP = existsSync(ABI_V7_WASM_PATH)
  ? false
  : `abi-v7 render kernel wasm not built at ${ABI_V7_WASM_PATH} (cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v7 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, copy to out/abi-v7/audit_render_plan_kernel.wasm)`;

const VP = Object.freeze({ width: 400, height: 300 });

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V4_CORE = instantiate(V4_WASM);

function abiV7Core() {
  const core = instantiate(new Uint8Array(readFileSync(ABI_V7_WASM_PATH)));
  return {
    exports: {
      ...core.exports,
      air_core_abi_version: () => 4,
      air_core_capabilities: () => 0x7ffe,
    },
    memory: core.memory,
  };
}

function expectCoreError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.name, 'RenderPlanCoreError');
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Resolver-backed scene fixtures (same staging contract as the runtime)
// ---------------------------------------------------------------------------

let nextNodeId = 1;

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

function textNode(text) {
  return {
    nodeType: 3,
    nodeId: nextNodeId++,
    tagName: '#TEXT',
    parentNode: null,
    childNodes: [],
    textContent: text,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

/**
 * Root + element chain (default `.card`, 100x60 at 10,20) + optional text node
 * (default rect [12, 24, 60, 16]). `styleReplace(node, base)` may return a full
 * replacement normalized style (plain object, NOT a spread of the resolver
 * record) for fields the resolver StyleRecord cannot carry (e.g.
 * `backgroundClip: 'text'` + `textGradient`); `normalizeStyle` treats any
 * `{ f32, u32 }` record as a packed StyleRecord and ignores explicit fields.
 */
function buildScene({ rules, elements = [], text = null, textRect = [12, 24, 60, 16], styleReplace = null, textProvider = null }) {
  nextNodeId = 1;
  const root = el('div', 'root');
  const boxes = new Map([[root, { x: 0, y: 0, width: VP.width, height: VP.height }]]);
  const nodes = { root };
  let parent = root;
  for (const cls of elements) {
    const node = el('div', cls);
    parent.childNodes.push(node);
    node.parentNode = parent;
    boxes.set(node, { x: 10, y: 20, width: 100, height: 60 });
    nodes[cls] = node;
    parent = node;
  }
  let tn = null;
  if (text !== null) {
    tn = textNode(text);
    parent.childNodes.push(tn);
    tn.parentNode = parent;
    boxes.set(tn, { x: textRect[0], y: textRect[1], width: textRect[2], height: textRect[3] });
  }
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
  const styleOf = (node) => {
    const base = res.styles.get(node) || null;
    if (styleReplace) {
      const replacement = styleReplace(node, base);
      if (replacement !== undefined && replacement !== null) return replacement;
    }
    return base;
  };
  const input = {
    root,
    viewport: VP,
    styleOf,
    layoutOf: (node) => boxes.get(node) || null,
    styleRecordV2Of: (node, pseudoName) => resolver.getStyleRecordV2(node, pseudoName === undefined ? null : pseudoName),
    styleRecordV2SideTables: res.sideTablesV2,
    boxExtrasOf: (node) => resolver.getBoxExtras(node),
  };
  if (text !== null) {
    input.textRunsProvider = textProvider || (() => ({
      runs: [{
        text,
        rect: textRect,
        glyphs: [
          { rect: [textRect[0], textRect[1], 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
          { rect: [textRect[0] + 10, textRect[1], 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
        ],
      }],
    }));
  }
  return { root, nodes, textNode: tn, resolver, res, boxes, input };
}

// ---------------------------------------------------------------------------
// JS repack oracle (mirror of renderer `_repackLegacyPlanItems`)
// ---------------------------------------------------------------------------

function repackOracle(plan) {
  const items = plan.items;
  const expansions = items.map((item) => expandShadowSpecs(item));
  let total = 0;
  for (const expansion of expansions) total += expansion.length;
  const buffer = new Float32Array(total * INSTANCE_STRIDE_FLOATS);
  const builder = new GradientTableBuilder();
  builder.seedFromTable(plan.gradTable ?? null);
  let index = 0;
  const ranges = [];
  for (let i = 0; i < items.length; i += 1) {
    const start = index;
    for (const spec of expansions[i]) {
      writeRenderInstance(buffer, index, spec, builder);
      index += 1;
    }
    ranges.push([start, index - start]);
  }
  const gradTable = builder.stopCount > 0 ? builder.build() : null;
  return { buffer, instanceCount: total, ranges, gradTable, expansions };
}

function byteView(view) {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function assertBytesEqual(actual, expected, label) {
  const a = byteView(actual);
  const b = byteView(expected);
  assert.equal(a.length, b.length, `${label}: byte length ${a.length} != ${b.length}`);
  for (let i = 0; i < b.length; i += 1) {
    if (a[i] !== b[i]) assert.fail(`${label}: byte ${i} ${a[i]} != ${b[i]}`);
  }
}

function normalizeJsBatch(batch) {
  return {
    firstInstance: batch.firstInstance,
    instanceCount: batch.instanceCount,
    kind: batch.kind | 0,
    texturePage: batch.texturePage | 0,
    hasGradient: batch.hasGradient === true,
    hasClipPath: batch.hasClipPath === true,
    byteOffset: batch.byteOffset,
    byteLength: batch.byteLength,
  };
}

function assertExpandedParity(adapter, input, label) {
  const jsPlan = buildRenderPlan(input);
  const oracle = repackOracle(jsPlan);
  const out = adapter.buildPlan(input);
  assert.equal(out.ok, true, `${label}: ok`);
  assert.equal(out.itemCount, jsPlan.items.length, `${label}: item count`);
  assert.equal(out.instanceCount, oracle.instanceCount, `${label}: expanded instance count`);
  assert.equal(out.instances.length, oracle.instanceCount * INSTANCE_STRIDE_FLOATS, `${label}: instance buffer length`);

  // Per-item range table: one row per item, contiguous, sum == instanceCount,
  // each row equal to the JS expansion length.
  assert.equal(out.itemInstanceRangeStride, ITEM_INSTANCE_RANGE_STRIDE_U32, `${label}: range stride`);
  assert.equal(out.itemInstanceRangeCount, jsPlan.items.length, `${label}: range row count`);
  const rows = [];
  for (let i = 0; i < out.itemInstanceRangeCount; i += 1) {
    rows.push([
      out.itemInstanceRanges[i * ITEM_INSTANCE_RANGE_STRIDE_U32],
      out.itemInstanceRanges[i * ITEM_INSTANCE_RANGE_STRIDE_U32 + 1],
    ]);
  }
  assert.deepEqual(rows, oracle.ranges, `${label}: instance ranges`);
  let total = 0;
  for (let i = 0; i < out.itemInstanceRangeCount; i += 1) {
    const start = out.itemInstanceRanges[i * ITEM_INSTANCE_RANGE_STRIDE_U32];
    const count = out.itemInstanceRanges[i * ITEM_INSTANCE_RANGE_STRIDE_U32 + 1];
    assert.ok(count >= 1, `${label}: row ${i} count >= 1`);
    assert.equal(start, total, `${label}: row ${i} contiguous start`);
    total += count;
  }
  assert.equal(total, out.instanceCount, `${label}: range sum`);

  // Expanded instance stream byte parity.
  assertBytesEqual(out.instances, oracle.buffer, `${label}: expanded instances`);

  // packed = full expanded stream + enumerable kernel-expanded marker + ranges.
  assert.equal(out.packed.buffer, out.instances, `${label}: packed buffer is the kernel instance stream`);
  assert.equal(out.packed.instanceCount, out.instanceCount, `${label}: packed instanceCount`);
  assert.equal(out.packed.strideFloats, INSTANCE_STRIDE_FLOATS, `${label}: packed strideFloats`);
  assert.equal(out.packed.floatLength, out.instances.length, `${label}: packed floatLength`);
  assert.equal(out.packed.byteLength, out.instances.length * 4, `${label}: packed byteLength`);
  assert.equal(out.packed.gradTable, out.gradTable, `${label}: packed gradTable`);
  assert.equal(out.packed.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, `${label}: packed marker`);
  assert.equal({ ...out.packed }.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, `${label}: packed marker is enumerable`);
  assert.equal(out.packed.itemInstanceRanges, out.itemInstanceRanges, `${label}: packed ranges`);
  assert.equal(out.packed.itemInstanceRangeCount, out.itemInstanceRangeCount, `${label}: packed range count`);

  // drawPacked carries the marker; identity draw maps reuse packed, composite
  // draw maps compact the expanded stream by draw-map order.
  const jsDraw = createDrawRenderPlan(jsPlan);
  assert.equal(out.drawItemCount, jsDraw.items.length, `${label}: draw item count`);
  assert.equal(out.drawPacked.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, `${label}: drawPacked marker`);
  const identityDrawMap = out.drawItems.length === out.items.length
    && out.drawItems.every((value, index) => value === index);
  if (identityDrawMap) {
    assert.equal(out.drawPacked, out.packed, `${label}: identity draw map reuses packed`);
  } else {
    const drawOracle = repackOracle(jsDraw);
    assert.equal(out.drawPacked.instanceCount, drawOracle.instanceCount, `${label}: drawPacked instance count`);
    assertBytesEqual(out.drawPacked.buffer, drawOracle.buffer, `${label}: drawPacked expanded instances`);
  }

  // Gradient table content parity (kernel metadata stays its own capacity /
  // version; compare data bytes, stopCount and usedTexels per M304 R6).
  if (oracle.gradTable) {
    assert.ok(out.gradTable, `${label}: gradTable present`);
    assert.equal(out.gradTable.stopCount, oracle.gradTable.stopCount, `${label}: grad stopCount`);
    assert.equal(out.gradTable.usedTexels, oracle.gradTable.usedTexels, `${label}: grad usedTexels`);
    const usedFloats = oracle.gradTable.stopCount * 8;
    assertBytesEqual(
      out.gradTable.data.subarray(0, usedFloats),
      oracle.gradTable.data.subarray(0, usedFloats),
      `${label}: grad table data prefix`,
    );
  } else {
    assert.equal(out.gradTable, null, `${label}: gradTable absent`);
  }

  // Batches are computed over the expanded stream.
  const jsBatches = groupInstances(oracle.buffer, oracle.instanceCount).batches.map(normalizeJsBatch);
  assert.deepEqual(out.batches, jsBatches, `${label}: batches over expanded stream`);
  return { out, jsPlan, oracle };
}

// ---------------------------------------------------------------------------
// Synthetic expanded core (dist-v3 core + fake abi-v7 range/expanded stream)
// ---------------------------------------------------------------------------

function makeExpandedCore(bytes, { factor = 2, rangeSpec = null } = {}) {
  const base = instantiate(bytes);
  const orig = base.exports;
  const memory = base.memory;
  const state = { rangePtr: 0, rowCount: 0, ptrNull: false, instancePtr: 0, instanceCount: 0 };
  const exportsObj = {
    ...orig,
    air_render_build: (handle) => {
      const status = orig.air_render_build(handle) >>> 0;
      if (status !== 0) {
        state.rangePtr = 0;
        state.rowCount = 0;
        state.ptrNull = false;
        state.instancePtr = 0;
        state.instanceCount = 0;
        return status;
      }
      const itemCount = orig.air_render_item_count(handle) >>> 0;
      const origCount = orig.air_render_instance_count(handle) >>> 0;
      const origPtr = orig.air_render_instances_ptr(handle) >>> 0;
      const expandedCount = origCount * factor;
      let spec = { rows: new Uint32Array(0), rowCount: 0, ptrNull: false };
      if (itemCount > 0) {
        const defaultRows = new Uint32Array(itemCount * ITEM_INSTANCE_RANGE_STRIDE_U32);
        for (let i = 0; i < itemCount; i += 1) {
          defaultRows[i * ITEM_INSTANCE_RANGE_STRIDE_U32] = i * factor;
          defaultRows[i * ITEM_INSTANCE_RANGE_STRIDE_U32 + 1] = factor;
        }
        spec = rangeSpec
          ? rangeSpec({ itemCount, origCount, expandedCount, defaultRows })
          : { rows: defaultRows, rowCount: itemCount, ptrNull: false };
      } else if (rangeSpec) {
        spec = rangeSpec({ itemCount, origCount, expandedCount, defaultRows: new Uint32Array(0) });
      }
      const rows = spec.rows instanceof Uint32Array ? spec.rows : new Uint32Array(0);
      const rangeBytes = rows.length * 4;
      const instBytes = expandedCount * INSTANCE_STRIDE_FLOATS * 4;
      const totalBytes = rangeBytes + instBytes;
      const basePtr = totalBytes > 0 ? orig.air_render_input_ensure_capacity(totalBytes) >>> 0 : 0;
      const rangePtr = rows.length > 0 ? basePtr : 0;
      const scratchPtr = instBytes > 0 ? basePtr + rangeBytes : 0;
      if (rows.length > 0 && rangePtr !== 0) {
        new Uint32Array(memory.buffer, rangePtr, rows.length).set(rows);
      }
      if (expandedCount > 0 && origCount > 0) {
        const src = new Float32Array(memory.buffer, origPtr, origCount * INSTANCE_STRIDE_FLOATS);
        const dst = new Float32Array(memory.buffer, scratchPtr, expandedCount * INSTANCE_STRIDE_FLOATS);
        for (let i = 0; i < origCount; i += 1) {
          for (let k = 0; k < factor; k += 1) {
            dst.set(
              src.subarray(i * INSTANCE_STRIDE_FLOATS, (i + 1) * INSTANCE_STRIDE_FLOATS),
              (i * factor + k) * INSTANCE_STRIDE_FLOATS,
            );
          }
        }
      }
      state.rangePtr = rangePtr;
      state.rowCount = spec.rowCount !== undefined ? spec.rowCount : itemCount;
      state.ptrNull = spec.ptrNull === true;
      state.instancePtr = scratchPtr;
      state.instanceCount = expandedCount;
      return status;
    },
    air_render_instance_count: (handle) => (handle === 0 ? orig.air_render_instance_count(handle) : state.instanceCount),
    air_render_instances_ptr: (handle) => (handle === 0 ? orig.air_render_instances_ptr(handle) : state.instancePtr),
    air_render_item_instance_range_count: (handle) => (handle === 0 ? 0 : state.rowCount),
    air_render_item_instance_range_ptr: (handle) => (handle === 0 ? 0 : (state.ptrNull ? 0 : state.rangePtr)),
    air_render_item_instance_range_stride_u32: () => ITEM_INSTANCE_RANGE_STRIDE_U32,
  };
  return { exports: exportsObj, memory };
}

// ---------------------------------------------------------------------------
// 1. Feature detection
// ---------------------------------------------------------------------------

test('M394 S2i feature detection: synthetic abi-v7 export surface sets s2iAvailable; partial surfaces stay off; stride probes fail closed', () => {
  const s2iStubs = {
    air_render_item_instance_range_count: () => 0,
    air_render_item_instance_range_ptr: () => 0,
    air_render_item_instance_range_stride_u32: () => ITEM_INSTANCE_RANGE_STRIDE_U32,
  };
  const withS2i = (overrides = {}) => createRenderPlanCoreAdapter({
    exports: { ...V4_CORE.exports, ...s2iStubs, ...overrides },
    memory: V4_CORE.memory,
  });

  const complete = withS2i();
  try {
    assert.equal(complete.s2iAvailable, true);
    assert.equal(complete.describe().s2iAvailable, true);
    assert.ok(Object.isFrozen(complete.describe()));
    // Non-enumerable describe field keeps the exact-spread key set stable.
    assert.equal(Object.prototype.hasOwnProperty.call({ ...complete.describe() }, 's2iAvailable'), false);
  } finally {
    complete.dispose();
  }

  // Every single missing S2i export keeps feature detection off.
  for (const name of RENDER_PLAN_CORE_S2I_EXPORTS) {
    const exportsObj = { ...V4_CORE.exports, ...s2iStubs };
    delete exportsObj[name];
    const adapter = createRenderPlanCoreAdapter({ exports: exportsObj, memory: V4_CORE.memory });
    try {
      assert.equal(adapter.s2iAvailable, false, `missing ${name} keeps s2iAvailable false`);
      assert.equal(adapter.describe().s2iAvailable, false);
    } finally {
      adapter.dispose();
    }
  }

  // Wrong stride fails closed with STRIDE_MISMATCH.
  expectCoreError(
    () => withS2i({ air_render_item_instance_range_stride_u32: () => 3 }),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'itemInstanceRangeStrideU32' && err.actual === 3 && err.expected === 2,
  );
  // Throwing stride probe maps to STRIDE_PROBE_FAILED.
  expectCoreError(
    () => withS2i({ air_render_item_instance_range_stride_u32: () => { throw new Error('s2i probe boom'); } }),
    RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
    (err) => err.stride === 's2i',
  );
  // Non-function S2i export keeps the surface off (no probe).
  const nonFunction = createRenderPlanCoreAdapter({
    exports: { ...V4_CORE.exports, ...s2iStubs, air_render_item_instance_range_ptr: 1 },
    memory: V4_CORE.memory,
  });
  try {
    assert.equal(nonFunction.s2iAvailable, false);
  } finally {
    nonFunction.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. Lower cores keep 1:1 behavior
// ---------------------------------------------------------------------------

test('M394 S2i lower cores: dist-v4 / dist-v3 / dist-v2 stay s2iAvailable=false and keep the 1:1 behavior', () => {
  const boxScene = buildScene({
    rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', 'border-width': '2px', 'border-style': 'solid', 'border-color': 'rgb(255, 255, 255)' } }],
    elements: ['card'],
  });
  const filterScene = buildScene({
    rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', filter: 'blur(2px)' } }],
    elements: ['card'],
  });
  for (const [label, bytes] of [['v4', V4_WASM], ['v3', V3_WASM], ['v2', V2_WASM]]) {
    const adapter = createRenderPlanCoreAdapter(instantiate(bytes));
    try {
      assert.equal(adapter.s2iAvailable, false, `${label}: s2iAvailable false`);
      assert.equal(adapter.describe().s2iAvailable, false, `${label}: describe s2iAvailable false`);
      assert.equal(Object.prototype.hasOwnProperty.call({ ...adapter.describe() }, 's2iAvailable'), false, `${label}: non-enumerable describe field`);

      const out = adapter.buildPlan(boxScene.input);
      assert.equal(out.ok, true, `${label}: ok`);
      assert.equal(out.itemCount, 1, `${label}: item count`);
      assert.equal(out.instanceCount, 1, `${label}: 1:1 instance count`);
      assert.equal(out.itemInstanceRangeCount, 0, `${label}: no range rows`);
      assert.equal(out.itemInstanceRanges.length, 0, `${label}: empty range table`);
      assert.equal(out.itemInstanceRangeStride, 0, `${label}: no range stride`);
      assert.equal('instanceStream' in out.packed, false, `${label}: packed carries no marker`);
      assert.equal('itemInstanceRanges' in out.packed, false, `${label}: packed carries no range table`);
      assert.equal('itemInstanceRangeCount' in out.packed, false, `${label}: packed carries no range count`);
      assert.equal('instanceStream' in out.drawPacked, false, `${label}: drawPacked carries no marker`);
      assert.equal(out.drawPacked, out.packed, `${label}: identity draw map reuses packed`);

      // Composite draw map keeps the legacy 1:1 slice (filter marker excluded).
      const filterOut = adapter.buildPlan(filterScene.input);
      assert.equal(filterOut.itemCount, 2, `${label}: filter scene item count`);
      assert.equal(filterOut.instanceCount, 2, `${label}: filter scene 1:1 instances`);
      assert.equal(filterOut.drawItemCount, 1, `${label}: filter marker excluded from draw view`);
      assert.equal(filterOut.drawPacked.instanceCount, 1, `${label}: drawPacked 1:1 slice`);
      assert.equal('instanceStream' in filterOut.packed, false, `${label}: filter packed has no marker`);
      assert.equal('instanceStream' in filterOut.drawPacked, false, `${label}: filter drawPacked has no marker`);
    } finally {
      adapter.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 3. Synthetic expanded core: range decode + packed/drawPacked compaction
// ---------------------------------------------------------------------------

test('M394 S2i synthetic expanded core: range decode, packed marker/ranges and drawPacked compaction by draw-map order', () => {
  const boxScene = buildScene({
    rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', 'border-width': '2px', 'border-style': 'solid', 'border-color': 'rgb(255, 255, 255)' } }],
    elements: ['card'],
  });
  // Reference 1:1 instance row from the plain dist-v3 core.
  const plain = createRenderPlanCoreAdapter(instantiate(V3_WASM));
  let referenceRow;
  try {
    const plainOut = plain.buildPlan(boxScene.input);
    assert.equal(plainOut.instanceCount, 1);
    referenceRow = Array.from(plainOut.instances);
  } finally {
    plain.dispose();
  }

  // Identity draw map: packed = expanded stream; drawPacked === packed.
  const identityAdapter = createRenderPlanCoreAdapter(makeExpandedCore(V3_WASM, { factor: 2 }));
  try {
    const out = identityAdapter.buildPlan(boxScene.input);
    assert.equal(out.itemCount, 1, 'item count');
    assert.equal(out.instanceCount, 2, 'expanded instance count');
    assert.equal(out.itemInstanceRangeCount, 1, 'range rows');
    assert.equal(out.itemInstanceRangeStride, 2, 'range stride');
    assert.deepEqual(Array.from(out.itemInstanceRanges), [0, 2], 'identity range [0, 2]');
    assert.equal(out.packed.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, 'packed marker');
    assert.equal(out.packed.itemInstanceRanges, out.itemInstanceRanges, 'packed exposes the range mapping');
    assert.equal(out.packed.itemInstanceRangeCount, 1, 'packed range count');
    assert.equal(out.packed.floatLength, 2 * INSTANCE_STRIDE_FLOATS, 'packed float length');
    assert.equal(out.packed.byteLength, 2 * INSTANCE_STRIDE_FLOATS * 4, 'packed byte length');
    assert.equal(out.drawPacked, out.packed, 'identity draw map reuses packed');
    assert.equal(out.drawPacked.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, 'drawPacked marker');
    assert.equal({ ...out.packed }.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, 'marker survives spread');
    assert.deepEqual(Array.from(out.instances.subarray(0, INSTANCE_STRIDE_FLOATS)), referenceRow, 'expanded row 0 equals the 1:1 kernel row');
    assert.deepEqual(Array.from(out.instances.subarray(INSTANCE_STRIDE_FLOATS, 2 * INSTANCE_STRIDE_FLOATS)), referenceRow, 'expanded row 1 duplicates the 1:1 kernel row');
  } finally {
    identityAdapter.dispose();
  }

  // Composite draw map: drawPacked concatenates only the draw items' ranges.
  const filterScene = buildScene({
    rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', filter: 'blur(2px)' } }],
    elements: ['card'],
  });
  const compositeAdapter = createRenderPlanCoreAdapter(makeExpandedCore(V3_WASM, { factor: 3 }));
  try {
    const out = compositeAdapter.buildPlan(filterScene.input);
    assert.equal(out.itemCount, 2, 'items (filter marker + box)');
    assert.equal(out.instanceCount, 6, 'expanded instances (2 items x 3)');
    assert.equal(out.drawItemCount, 1, 'filter marker excluded from draw view');
    assert.deepEqual(Array.from(out.drawItems), [0], 'draw map order');
    assert.deepEqual(Array.from(out.itemInstanceRanges), [0, 3, 3, 3], 'ranges per item');
    assert.equal(out.drawPacked === out.packed, false, 'composite draw map builds a compacted draw view');
    assert.equal(out.drawPacked.instanceCount, 3, 'drawPacked holds only the draw item range');
    assert.equal(out.drawPacked.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, 'drawPacked marker');
    assert.equal(out.drawPacked.floatLength, 3 * INSTANCE_STRIDE_FLOATS, 'drawPacked float length');
    assert.equal(out.drawPacked.gradTable, out.gradTable, 'drawPacked gradTable');
    const drawSrc = out.drawItems[0];
    const start = out.itemInstanceRanges[drawSrc * 2];
    const count = out.itemInstanceRanges[drawSrc * 2 + 1];
    assertBytesEqual(
      out.drawPacked.buffer,
      out.instances.subarray(start * INSTANCE_STRIDE_FLOATS, (start + count) * INSTANCE_STRIDE_FLOATS),
      'drawPacked equals the draw item expanded range',
    );
  } finally {
    compositeAdapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Range invariant validation fails closed
// ---------------------------------------------------------------------------

test('M394 S2i range validation: malformed range tables fail closed with INVALID_OUTPUT_RANGE / INVALID_OUTPUT_POINTER', () => {
  // Three-item scene (box + 2 glyphs) -> 3 range rows on the synthetic core.
  const scene = buildScene({
    rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', 'border-width': '2px 4px 6px 8px', 'border-style': 'solid', 'border-color': 'rgb(200, 50, 30)' } }],
    elements: ['card'],
    text: 'Hi',
  });
  const cases = [
    {
      label: 'row count 0 with items',
      spec: () => ({ rows: new Uint32Array(0), rowCount: 0 }),
      code: RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      check: (err) => err.label === 'itemInstanceRanges' && err.rangeCount === 0 && err.itemCount === 3,
    },
    {
      label: 'row count mismatch',
      spec: ({ itemCount }) => ({ rows: new Uint32Array((itemCount + 1) * 2), rowCount: itemCount + 1 }),
      code: RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      check: (err) => err.label === 'itemInstanceRanges' && err.rangeCount === 4 && err.itemCount === 3,
    },
    {
      label: 'zero instance count row',
      spec: ({ itemCount, defaultRows }) => {
        const rows = defaultRows.slice();
        rows[3] = 0;
        return { rows, rowCount: itemCount };
      },
      code: RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      check: (err) => err.row === 1 && err.start === 2 && err.count === 0,
    },
    {
      label: 'non-contiguous start',
      spec: ({ itemCount, defaultRows }) => {
        const rows = defaultRows.slice();
        rows[4] = 99;
        return { rows, rowCount: itemCount };
      },
      code: RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      check: (err) => err.row === 2 && err.start === 99 && err.expectedStart === 4,
    },
    {
      label: 'range sum mismatch',
      spec: ({ itemCount, defaultRows }) => {
        const rows = defaultRows.slice();
        rows[(itemCount - 1) * 2 + 1] += 1;
        return { rows, rowCount: itemCount };
      },
      code: RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      check: (err) => err.label === 'itemInstanceRanges' && err.rangeSum === 7 && err.instanceCount === 6,
    },
    {
      label: 'null range pointer with rows',
      spec: ({ itemCount, defaultRows }) => ({ rows: defaultRows, rowCount: itemCount, ptrNull: true }),
      code: RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
      check: (err) => err.label === 'itemInstanceRanges' && err.count === 3,
    },
  ];
  for (const c of cases) {
    const adapter = createRenderPlanCoreAdapter(makeExpandedCore(V3_WASM, { factor: 2, rangeSpec: c.spec }));
    try {
      expectCoreError(() => adapter.buildPlan(scene.input), c.code, c.check);
    } finally {
      adapter.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 5. Standalone abi-v7 kernel: binding + raw probes
// ---------------------------------------------------------------------------

test('M394 S2i standalone abi-v7 kernel: synthetic Core ABI 4 probes detect s2i; range exports probe stride 2', { skip: ABI_V7_SKIP }, () => {
  const core = abiV7Core();
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    assert.equal(adapter.coreAbiVersion, 4);
    assert.equal(adapter.capabilities, 0x7ffe);
    assert.equal(adapter.s2dAvailable, true);
    assert.equal(adapter.s2eAvailable, true);
    assert.equal(adapter.s2fAvailable, true);
    assert.equal(adapter.s2iAvailable, true);
    assert.equal(adapter.describe().s2iAvailable, true);
  } finally {
    adapter.dispose();
  }
  const e = core.exports;
  assert.equal(e.air_render_abi_version(), 3, 'render ABI version stays 3');
  assert.equal(e.air_render_item_instance_range_stride_u32(), ITEM_INSTANCE_RANGE_STRIDE_U32, 'range stride 2');
  assert.equal(e.air_render_item_instance_range_count(0) >>> 0, 0, 'invalid handle count 0');
  assert.equal(e.air_render_item_instance_range_count(999) >>> 0, 0, 'unknown handle count 0');
  assert.equal(e.air_render_item_instance_range_ptr(0) >>> 0, 0, 'invalid handle ptr 0');
});

// ---------------------------------------------------------------------------
// 6. Identity scene parity
// ---------------------------------------------------------------------------

test('M394 S2i parity: identity scene ranges [i, 1] and expanded stream byte parity vs JS repack', { skip: ABI_V7_SKIP }, () => {
  const adapter = createRenderPlanCoreAdapter(abiV7Core());
  try {
    const scene = buildScene({
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'border-width': '2px',
          'border-style': 'solid',
          'border-color': 'rgb(255, 255, 255)',
          'border-radius': '4px',
        },
      }],
      elements: ['card'],
      text: 'Hi',
    });
    const { out, oracle } = assertExpandedParity(adapter, scene.input, 'identity');
    assert.equal(out.itemCount, 3, 'box + 2 glyphs');
    assert.equal(out.instanceCount, 3, 'identity scene does not expand');
    assert.deepEqual(oracle.ranges, [[0, 1], [1, 1], [2, 1]], 'identity ranges [i, 1]');
    assert.deepEqual(Array.from(out.itemInstanceRanges), [0, 1, 1, 1, 2, 1]);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 7. Per-side border strip parity
// ---------------------------------------------------------------------------

test('M394 S2i parity: per-side border strips expand and match JS repack (four sides, top-only, oversized, uniform/dashed/invisible identity, rotate+origin)', { skip: ABI_V7_SKIP }, () => {
  const adapter = createRenderPlanCoreAdapter(abiV7Core());
  try {
    const cases = [
      {
        name: 'four sides + radius',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'border-width': '2px 4px 6px 8px',
          'border-style': 'solid',
          'border-color': 'rgb(200, 50, 30)',
          'border-radius': '5px',
        },
        expansion: 5,
      },
      {
        name: 'top only + radius',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'border-width': '3px 0 0 0',
          'border-style': 'solid',
          'border-color': 'rgb(200, 50, 30)',
          'border-radius': '8px 2px 4px 6px',
        },
        expansion: 2,
      },
      {
        name: 'oversized bands',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'border-width': '80px 10px 5px 10px',
          'border-style': 'solid',
          'border-color': 'rgb(200, 50, 30)',
        },
        expansion: 2,
      },
      {
        name: 'uniform identity',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'border-width': '2px',
          'border-style': 'solid',
          'border-color': 'rgb(200, 50, 30)',
        },
        expansion: 1,
      },
      {
        name: 'dashed identity',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'border-width': '2px 1px 0 3px',
          'border-style': 'dashed',
          'border-color': 'rgb(200, 50, 30)',
        },
        expansion: 1,
      },
      {
        name: 'invisible border identity',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'border-width': '2px 1px 0 3px',
          'border-style': 'solid',
          'border-color': 'rgba(200, 50, 30, 0)',
        },
        expansion: 1,
      },
      {
        name: 'rotate + origin',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'border-width': '4px 0 0 0',
          'border-style': 'solid',
          'border-color': 'rgb(200, 50, 30)',
          'border-radius': '6px',
          transform: 'rotate(90deg)',
          'transform-origin': '50% 50%',
        },
        expansion: 2,
      },
    ];
    for (const c of cases) {
      const scene = buildScene({ rules: [{ selector: '.card', declarations: c.declarations }], elements: ['card'] });
      const { out, oracle } = assertExpandedParity(adapter, scene.input, `per-side ${c.name}`);
      assert.equal(oracle.expansions.length, 1, `${c.name}: single box item`);
      assert.equal(oracle.expansions[0].length, c.expansion, `${c.name}: box expansion count`);
      assert.equal(out.instanceCount, c.expansion, `${c.name}: kernel expansion count`);
    }
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 8. Glyph text-shadow halo parity
// ---------------------------------------------------------------------------

test('M394 S2i parity: glyph text-shadow halo taps match JS repack (layers, opacity, hollow fill carve-out)', { skip: ABI_V7_SKIP }, () => {
  const adapter = createRenderPlanCoreAdapter(abiV7Core());
  try {
    // f32-exact layer alphas: the kernel reads the staged UST1 shadow row as
    // f32 while the JS oracle uses the resolver's f64 layer alpha (M381).
    const haloOnly = buildScene({
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          color: 'rgb(255, 255, 255)',
          opacity: '0.8',
          'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75)',
        },
      }],
      elements: ['card'],
      text: 'Hi',
      textProvider: () => ({
        runs: [{
          text: 'Hi',
          rect: [12, 24, 60, 16],
          glyphs: [
            { rect: [12, 24, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
            // Hollow fill without a paintable stroke stays identity (M700).
            { rect: [22, 24, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 0], textureRef: 2 },
          ],
        }],
      }),
    });
    const r1 = assertExpandedParity(adapter, haloOnly.input, 'halo single layer');
    assert.equal(r1.out.itemCount, 3, 'box + 2 glyphs');
    assert.equal(r1.out.instanceCount, 27, '1 box + 1 glyph x 25 (24 taps + fill) + 1 hollow identity');
    assert.deepEqual(r1.oracle.ranges, [[0, 1], [1, 25], [26, 1]], 'hollow no-stroke glyph identity');
    assert.deepEqual(Array.from(r1.out.itemInstanceRanges), [0, 1, 1, 25, 26, 1]);

    // Two layers (blur 3 -> 24 taps, blur 12 -> 24 taps) reversed order plus a
    // hollow glyph with a paintable stroke: halo copies keep the full layer
    // alpha (M923) and the glyph expands to 49.
    const twoLayers = buildScene({
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          color: 'rgb(255, 255, 255)',
          opacity: '0.8',
          'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75), 0 0 12px rgba(255, 176, 58, 0.5)',
          '-webkit-text-stroke': '1px rgb(0, 0, 0)',
        },
      }],
      elements: ['card'],
      text: 'Hi',
      textProvider: () => ({
        runs: [{
          text: 'Hi',
          rect: [12, 24, 60, 16],
          glyphs: [
            { rect: [12, 24, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2, textStroke: { width: 2, color: [0, 0, 0, 1] } },
            { rect: [22, 24, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 0.5], textureRef: 2 },
            { rect: [32, 24, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 0], textureRef: 2 },
          ],
        }],
      }),
    });
    const r2 = assertExpandedParity(adapter, twoLayers.input, 'halo two layers + hollow with stroke');
    assert.equal(r2.out.itemCount, 4, 'box + 3 glyphs');
    assert.equal(r2.out.instanceCount, 148, '1 box + 3 glyphs x 49 (2 layers x 24 taps + fill)');
    assert.deepEqual(r2.oracle.ranges, [[0, 1], [1, 49], [50, 49], [99, 49]], 'each glyph expands to 49');
    // Halo copies clear the glyph-stroke bit (64); the fill stays last and
    // keeps the stroke payload.
    const GLYPH_STROKE_FLAG = 64;
    const haloCopy = r2.out.instances.subarray(1 * INSTANCE_STRIDE_FLOATS, 2 * INSTANCE_STRIDE_FLOATS);
    const glyph1Fill = r2.out.instances.subarray(49 * INSTANCE_STRIDE_FLOATS, 50 * INSTANCE_STRIDE_FLOATS);
    assert.equal(Math.round(haloCopy[23]) & GLYPH_STROKE_FLAG, 0, 'halo copy clears GLYPH_STROKE');
    assert.notEqual(Math.round(glyph1Fill[23]) & GLYPH_STROKE_FLAG, 0, 'fill keeps GLYPH_STROKE');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 9. Glyph stroke split parity
// ---------------------------------------------------------------------------

test('M394 S2i parity: glyph stroke split matches JS repack (visible, partial, hollow, alpha-0 stroke, width clamp)', { skip: ABI_V7_SKIP }, () => {
  const adapter = createRenderPlanCoreAdapter(abiV7Core());
  try {
    const scene = buildScene({
      rules: [{
        selector: '.card',
        declarations: { 'background-color': 'rgb(9, 9, 9)' },
      }],
      elements: ['card'],
      text: 'Strokes',
      textProvider: () => ({
        runs: [{
          text: 'Strokes',
          rect: [12, 24, 160, 30],
          glyphs: [
            { rect: [10, 10, 20, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [1, 1, 1, 1], textStroke: { width: 2, color: [1, 0, 0, 1] } },
            { rect: [30, 10, 20, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [0, 1, 0, 0.5], textStroke: { width: 1.5, color: [0, 0, 1, 1] } },
            { rect: [50, 10, 20, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [1, 1, 1, 0], textStroke: { width: 3, color: [1, 0, 1, 1] } },
            { rect: [70, 10, 20, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [1, 1, 1, 1], textStroke: { width: 0.5, color: [1, 0, 0, 0] } },
            { rect: [90, 10, 20, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [1, 1, 1, 1] },
            { rect: [110, 10, 20, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [1, 1, 1, 1], textStroke: { width: 2048, color: [0.25, 0.5, 0.75, 1] } },
          ],
        }],
      }),
    });
    const { out, oracle } = assertExpandedParity(adapter, scene.input, 'stroke split');
    assert.equal(out.itemCount, 7, 'box + 6 glyphs');
    // Expansion per glyph: visible/partial/width-clamp split to 2 ([hollow
    // copy, fill]); hollow fill, alpha-0 stroke and stroke-free stay identity.
    assert.deepEqual(oracle.expansions.slice(1).map((expansion) => expansion.length), [2, 2, 1, 1, 1, 2], 'stroke split counts');
    assert.deepEqual(oracle.ranges, [[0, 1], [1, 2], [3, 2], [5, 1], [6, 1], [7, 1], [8, 2]], 'stroke ranges');
    assert.deepEqual(Array.from(out.itemInstanceRanges), oracle.ranges.flat());
    assert.equal(out.instanceCount, 10, 'expanded instance count');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 10. Glyph text-gradient fill + gradient-table append parity
// ---------------------------------------------------------------------------

test('M394 S2i parity: glyph text-gradient fill matches JS repack (linear, radial, repeating, gradient table append)', { skip: ABI_V7_SKIP }, () => {
  const adapter = createRenderPlanCoreAdapter(abiV7Core());
  try {
    const cases = [
      { name: 'linear', textGradient: { kind: 'linear', angle: 90, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } },
      // Explicit radius: the default farthest-corner radial resolves its rx/ry
      // from the element frame in the staged descriptor row (color sampling)
      // while the JS glyph pack uses the glyph rect; explicit geometry is the
      // parity-exact radial contract shared by both sides.
      { name: 'radial', textGradient: { kind: 'radial', radius: 20, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] } },
      { name: 'repeating', textGradient: { kind: 'linear', angle: 45, repeating: true, stops: [{ offset: 0, color: [1, 1, 1, 1] }, { offset: 0.5, color: [0, 0, 0, 1] }] } },
    ];
    for (const c of cases) {
      const scene = buildScene({
        rules: [{ selector: '.card', declarations: { color: 'rgb(255, 255, 255)' } }],
        elements: ['card'],
        text: 'AB',
        styleReplace: (node) => (node && node.className === 'card'
          ? {
            display: 'block',
            overflow: 'visible',
            bgColor: [0, 0, 0, 0],
            color: [1, 1, 1, 1],
            backgroundClip: 'text',
            textGradient: c.textGradient,
          }
          : null),
      });
      const { out, oracle } = assertExpandedParity(adapter, scene.input, `text gradient ${c.name}`);
      assert.equal(out.itemCount, 2, `${c.name}: two glyph items`);
      assert.equal(out.instanceCount, 2, `${c.name}: one instance per glyph`);
      assert.ok(out.gradTable, `${c.name}: gradient table present`);
      assert.equal(out.gradTable.stopCount, 2, `${c.name}: two appended glyph stops`);
      assert.equal(out.gradTable.usedTexels, 4, `${c.name}: used texels`);
      assert.deepEqual(oracle.ranges, [[0, 1], [1, 1]], `${c.name}: ranges`);
      // Both glyph fills reference the appended stop list (stopBase 0, stopCount 2).
      for (let g = 0; g < 2; g += 1) {
        const row = out.instances.subarray(g * INSTANCE_STRIDE_FLOATS, (g + 1) * INSTANCE_STRIDE_FLOATS);
        assert.equal(row[12], 0, `${c.name}: glyph ${g} aRadius stopBase`);
        assert.equal(row[13], 2, `${c.name}: glyph ${g} aRadius stopCount`);
      }
    }

    // Plan stops are seeded as a prefix; glyph stops append after them (a
    // duplicate of a plan stop appends at the tail, never aliases the prefix).
    const planStopScene = buildScene({
      rules: [
        { selector: '.card', declarations: { 'background-image': 'linear-gradient(180deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%)' } },
        { selector: '.clip', declarations: { color: 'rgb(255, 255, 255)' } },
      ],
      elements: ['card', 'clip'],
      text: 'AB',
      styleReplace: (node) => (node && node.className === 'clip'
        ? {
          display: 'block',
          overflow: 'visible',
          bgColor: [0, 0, 0, 0],
          color: [1, 1, 1, 1],
          backgroundClip: 'text',
          textGradient: { kind: 'linear', angle: 90, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] },
        }
        : null),
    });
    const r = assertExpandedParity(adapter, planStopScene.input, 'plan stops + glyph append');
    assert.deepEqual(r.jsPlan.items.map((item) => item.role), ['gradient', 'glyph', 'glyph'], 'plan gradient item + 2 glyphs');
    assert.equal(r.out.gradTable.stopCount, 4, '2 plan stops + 2 appended glyph stops');
    assert.equal(r.out.gradTable.usedTexels, 8, 'used texels');
    assert.deepEqual(r.oracle.ranges, [[0, 1], [1, 1], [2, 1]], 'plan-stop scene ranges');
    // stopBase = 2 (after the plan prefix) in the glyph gradient fill aRadius.
    for (const glyphIndex of [1, 2]) {
      const row = r.out.instances.subarray(glyphIndex * INSTANCE_STRIDE_FLOATS, (glyphIndex + 1) * INSTANCE_STRIDE_FLOATS);
      assert.equal(row[12], 2, `glyph ${glyphIndex} aRadius stopBase after plan stops`);
      assert.equal(row[13], 2, `glyph ${glyphIndex} aRadius stopCount`);
    }
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 11. Mixed scene + composite draw map compaction
// ---------------------------------------------------------------------------

test('M394 S2i parity: mixed halo + stroke + per-side scene and composite draw-map drawPacked compaction', { skip: ABI_V7_SKIP }, () => {
  const adapter = createRenderPlanCoreAdapter(abiV7Core());
  try {
    const mixed = buildScene({
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'border-width': '2px 4px 6px 8px',
          'border-style': 'solid',
          'border-color': 'rgb(200, 50, 30)',
          color: 'rgb(255, 255, 255)',
          opacity: '0.8',
          'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75)',
          '-webkit-text-stroke': '1px rgb(0, 0, 0)',
        },
      }],
      elements: ['card'],
      text: 'Hi',
      textProvider: () => ({
        runs: [{
          text: 'Hi',
          rect: [12, 24, 60, 16],
          glyphs: [
            { rect: [12, 24, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2, textStroke: { width: 2, color: [0, 0, 0, 1] } },
            { rect: [22, 24, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 0], textureRef: 2 },
          ],
        }],
      }),
    });
    const r1 = assertExpandedParity(adapter, mixed.input, 'mixed halo + stroke + per-side');
    assert.equal(r1.out.itemCount, 3, 'box + 2 glyphs');
    assert.equal(r1.out.instanceCount, 55, '5 per-side strips + 2 glyphs x 25 halo taps');
    assert.deepEqual(r1.oracle.ranges, [[0, 5], [5, 25], [30, 25]], 'mixed ranges');
    assert.deepEqual(Array.from(r1.out.itemInstanceRanges), [0, 5, 5, 25, 30, 25]);
    assert.equal(r1.out.drawPacked, r1.out.packed, 'identity draw map reuses packed');

    // Composite draw map: the filter marker item is excluded from the draw
    // view, so drawPacked compacts the expanded stream to the drawable ranges.
    const composite = buildScene({
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          filter: 'blur(2px)',
          color: 'rgb(255, 255, 255)',
          'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75)',
        },
      }],
      elements: ['card'],
      text: 'Hi',
    });
    const r2 = assertExpandedParity(adapter, composite.input, 'composite draw map halo');
    assert.equal(r2.out.itemCount, 4, 'filter marker + box + 2 glyphs');
    assert.equal(r2.out.drawItemCount, 3, 'filter marker excluded from draw view');
    assert.equal(r2.out.instanceCount, 52, '1 + 1 + 25 + 25 expanded instances');
    assert.equal(r2.out.drawPacked === r2.out.packed, false, 'composite draw map builds a compacted draw view');
    assert.equal(r2.out.drawPacked.instanceCount, 51, 'drawPacked excludes the filter marker instance');
    assert.deepEqual(Array.from(r2.out.itemInstanceRanges), [0, 1, 1, 1, 2, 25, 27, 25]);
    assert.equal(r2.out.drawPacked.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, 'drawPacked marker');
  } finally {
    adapter.dispose();
  }
});
