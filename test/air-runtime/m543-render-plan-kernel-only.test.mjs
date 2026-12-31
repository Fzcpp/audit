// M543: render-plan-core kernel-only filter matrices and abi-v12 conic table.
//
// Task 3 audit note (text-shadow alpha f64 recompute):
//   render-plan-core.mjs `decodeKernelOutputs` reattaches text-shadow layers
//   from the kernel text-shadow table geometry (`x`, `y`, `blur`, `r`, `g`,
//   `b` — words 1..6 of each 8-f32 row, plus the kernel item index in word 0)
//   while keeping the f64 alpha recompute `clamp01(raw.color[3] * meta.opacity)`
//   from staged shadow/opacity metadata (falling back to kernel word 7 only
//   when the staged raw layer sequence cannot be aligned 1:1). Replacing it
//   with kernel word 7 is intentionally NOT done: the kernel text-shadow row
//   stores `out_f32(clamp01(rawAlpha * opacity))` (f32-rounded), whereas the
//   JS oracle multiplies in f64. For `rgba(200,100,50,0.63)` at `opacity: 0.73`,
//   f64 alpha is `0.4599000120162964` while kernel word 7 is f32
//   `0.45990002155303955` (1 f32 ulp difference). The last test below documents
//   and proves this by mutating kernel text-shadow alpha words to `0.123456`:
//   the table copy (`out.textShadows`) carries the mutated word while reattached
//   item `textShadow` keeps the exact f64 alpha.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  FILTER_MATRIX_STRIDE_FLOATS,
  FILTER_STEP_MATRIX_STRIDE_FLOATS,
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)));
const CONIC_HEADER_STRIDE_FLOATS = 16;
const CONIC_STOP_STRIDE_FLOATS = 8;
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

function instantiate() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  return { exports: exportsObj, memory: instance.exports.memory };
}

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0];
}

function baseStyleRow() {
  const row = new Uint32Array(128);
  row[0] = 0;
  row[1] = 2;
  row[2] = 1;
  row[3] = 1;
  row[4] = 1;
  row[5] = 1;
  row[6] = 1;
  for (const u of [7, 9, 11, 13, 15, 17, 43, 45, 47, 49]) row[u] = 7;
  for (const u of [19, 21, 23, 25, 27, 29, 31, 33, 35, 37, 39, 41, 51, 53]) row[u] = 1;
  row[57] = 1;
  row[58] = 1;
  row[59] = 1;
  row[61] = 1;
  row[62] = f32Bits(1);
  row[67] = 2;
  row[68] = 1;
  row[75] = 1;
  row[76] = f32Bits(16);
  row[77] = 2;
  row[78] = f32Bits(19.2);
  row[79] = 1;
  row[80] = 1;
  row[81] = 2;
  row[83] = 1;
  row[84] = f32Bits(1);
  row[96] = f32Bits(1);
  row[100] = f32Bits(1);
  row[106] = 1137180672;
  return row;
}

function emptySideTables() {
  return {
    gradients: [],
    shadows: [],
    transforms: [],
    clipShapes: [],
    filters: [],
    backdropFilters: [],
    backgroundLayers: [],
    gridTracks: [],
    animations: [],
    textExtras: [],
    tableStyles: [],
    images: [],
  };
}

function gradientLayerRow(gradientRef) {
  return {
    layers: [{
      attachment: 1,
      clip: 1,
      color: [0, 0, 0, 0],
      gradientRef,
      imageRef: 0,
      kind: 2,
      origin: 2,
      positionX: { keyword: 0, kind: 2, unit: 2, value: 0 },
      positionY: { keyword: 0, kind: 2, unit: 2, value: 0 },
      repeatX: 1,
      repeatY: 1,
      sizeKind: 1,
      sizeX: { unit: 0, value: 0 },
      sizeY: { unit: 0, value: 0 },
    }],
  };
}

function gradientRow(kind, angleUnit, angleValue, centerX, centerY, stops) {
  return {
    angle: { unit: angleUnit, value: angleValue },
    center: { x: centerX, y: centerY },
    end: { x: { unit: 0, value: 0 }, y: { unit: 0, value: 0 } },
    kind,
    shape: 0,
    sizeKind: 0,
    sizeX: { unit: 0, value: 0 },
    sizeY: { unit: 0, value: 0 },
    stops: stops.map(([offsetUnit, offsetValue, color]) => ({
      color,
      offset: { unit: offsetUnit, value: offsetValue },
    })),
  };
}

function filterStep(kind, value) {
  return { kind, value, blur: 0, offsetX: 0, offsetY: 0, color: [0, 0, 0, 0], resourceId: 0, shadowRef: 0 };
}

function el(nodeId, tag, className, parent) {
  return {
    nodeType: 1,
    nodeId,
    tagName: tag.toUpperCase(),
    parentNode: parent || null,
    childNodes: [],
    textContent: '',
    className: className || '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function runAdapter(core, spec) {
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    return adapter.build(spec.input);
  } finally {
    adapter.dispose();
  }
}

function buildFilterAndConicScene(core, extras = {}) {
  const root = el(1, 'div', 'root');
  const filterNode = el(2, 'div', 'filter-card', root);
  const conicNode = el(3, 'div', 'conic-card', root);
  const mixedNode = el(4, 'div', 'mixed-card', root);
  const plainNode = el(5, 'div', 'plain-card', root);
  root.childNodes.push(filterNode, conicNode, mixedNode, plainNode);

  const sideTables = emptySideTables();
  sideTables.gradients.push(
    gradientRow(3, 1, 45, { unit: 2, value: 25 }, { unit: 2, value: 75 }, [
      [2, 10, [1, 0, 0, 1]],
      [2, 60, [0, 0, 1, 1]],
      [0, 0, [0, 0.5, 0, 1]],
    ]),
    gradientRow(6, 1, -30, { unit: 1, value: 10 }, { unit: 2, value: 20 }, [
      [2, 0, [1, 0, 0, 1]],
      [2, 25, [1, 0, 0, 1]],
      [2, 25, [0, 0, 1, 1]],
      [2, 50, [0, 0, 1, 1]],
    ]),
  );
  sideTables.backgroundLayers.push(gradientLayerRow(1));
  sideTables.backgroundLayers.push({
    layers: [gradientLayerRow(2).layers[0], gradientLayerRow(1).layers[0]],
  });
  sideTables.gradients.push(gradientRow(1, 1, 90, { unit: 0, value: 0 }, { unit: 0, value: 0 }, [
    [2, 0, [0.2, 0.4, 0.6, 1]],
    [2, 100, [0.8, 0.2, 0.4, 1]],
  ]));
  sideTables.backgroundLayers.push(gradientLayerRow(3));
  sideTables.filters.push({
    steps: [filterStep(1, 2.5), filterStep(2, 0.6), filterStep(3, 1.4)],
  });

  const rows = new Map();
  const rootRow = baseStyleRow();
  rows.set(root.nodeId, rootRow);
  const filterRow = baseStyleRow();
  filterRow[112] = 1;
  rows.set(filterNode.nodeId, filterRow);
  const conicRow = baseStyleRow();
  conicRow[114] = 1;
  rows.set(conicNode.nodeId, conicRow);
  const mixedRow = baseStyleRow();
  mixedRow[114] = 2;
  rows.set(mixedNode.nodeId, mixedRow);
  const plainRow = baseStyleRow();
  plainRow[114] = 3;
  rows.set(plainNode.nodeId, plainRow);

  const layoutOf = (node) => {
    const byId = {
      [root.nodeId]: { x: 0, y: 0, width: 400, height: 300 },
      [filterNode.nodeId]: { x: 0, y: 0, width: 100, height: 60 },
      [conicNode.nodeId]: { x: 110, y: 0, width: 100, height: 60 },
      [mixedNode.nodeId]: { x: 220, y: 0, width: 100, height: 60 },
      [plainNode.nodeId]: { x: 330, y: 0, width: 100, height: 60 },
    };
    return byId[node.nodeId] || null;
  };

  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    layoutOf,
    styleRecordV2Of: (node) => rows.get(node.nodeId) || null,
    styleRecordV2SideTables: sideTables,
    ...(extras.inputExtra || {}),
  };
  const result = runAdapter(core, { input });
  return { result, nodes: { root, filterNode, conicNode, mixedNode, plainNode }, input };
}

function readKernelConicHeaders(memory, count, ptr) {
  const view = new Float32Array(memory.buffer, ptr >>> 0, count * 64).slice();
  const headers = [];
  let cursor = 0;
  for (let i = 0; i < count; i += 1) {
    const header = Array.from(view.slice(cursor, cursor + CONIC_HEADER_STRIDE_FLOATS));
    const stopCount = header[15];
    const stops = [];
    for (let s = 0; s < stopCount; s += 1) {
      const sb = cursor + CONIC_HEADER_STRIDE_FLOATS + s * CONIC_STOP_STRIDE_FLOATS;
      stops.push({
        offset: view[sb],
        color: Array.from(view.slice(sb + 1, sb + 5)),
        flags: view[sb + 5],
      });
    }
    headers.push({ words: header, stops });
    cursor += CONIC_HEADER_STRIDE_FLOATS + stopCount * CONIC_STOP_STRIDE_FLOATS;
  }
  return headers;
}

function expectCoreError(fn, code, extraCheck) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `expected code ${code}, got ${err.code}: ${err.message}`);
    if (extraCheck) assert.ok(extraCheck(err), `extra error check failed for ${code}: ${err.message}`);
    return true;
  });
}

test('M543 filter descriptors use kernel composed and per-step matrix rows verbatim (not JS re-derive)', () => {
  const base = instantiate();
  assert.equal(typeof base.exports.air_render_filter_matrix_count, 'function');
  assert.equal(typeof base.exports.air_render_filter_step_matrix_count, 'function');

  const sentinelMatrix = [11, 12, 13, 14, 15, 16, 17, 18, 19];
  const sentinelOffset = [0.25, -0.5, 0.75];
  const sentinelStepMatrix = [21, 22, 23, 24, 25, 26, 27, 28, 29];
  const sentinelStepOffset = [1.5, 2.5, 3.5];
  let composedPtrCalls = 0;
  let stepPtrCalls = 0;

  const wrapped = {
    memory: base.memory,
    exports: {
      ...base.exports,
      air_render_filter_matrix_ptr(handle) {
        composedPtrCalls += 1;
        const ptr = base.exports.air_render_filter_matrix_ptr(handle) >>> 0;
        const count = base.exports.air_render_filter_matrix_count(handle) >>> 0;
        if (ptr !== 0 && count > 0) {
          const words = new Float32Array(base.memory.buffer, ptr, count * FILTER_MATRIX_STRIDE_FLOATS);
          for (let r = 0; r < count; r += 1) {
            const b = r * FILTER_MATRIX_STRIDE_FLOATS;
            for (let k = 0; k < 9; k += 1) words[b + 1 + k] = sentinelMatrix[k] + r * 100;
            for (let k = 0; k < 3; k += 1) words[b + 10 + k] = sentinelOffset[k];
          }
        }
        return ptr;
      },
      air_render_filter_step_matrix_ptr(handle) {
        stepPtrCalls += 1;
        const ptr = base.exports.air_render_filter_step_matrix_ptr(handle) >>> 0;
        const count = base.exports.air_render_filter_step_matrix_count(handle) >>> 0;
        if (ptr !== 0 && count > 0) {
          const words = new Float32Array(base.memory.buffer, ptr, count * FILTER_STEP_MATRIX_STRIDE_FLOATS);
          for (let r = 0; r < count; r += 1) {
            const b = r * FILTER_STEP_MATRIX_STRIDE_FLOATS;
            for (let k = 0; k < 9; k += 1) words[b + 2 + k] = sentinelStepMatrix[k] + r * 100;
            for (let k = 0; k < 3; k += 1) words[b + 11 + k] = sentinelStepOffset[k];
          }
        }
        return ptr;
      },
    },
  };

  const { result, nodes } = buildFilterAndConicScene(wrapped);
  assert.ok(composedPtrCalls > 0, 'kernel filter_matrix_ptr was queried');
  assert.ok(stepPtrCalls > 0, 'kernel filter_step_matrix_ptr was queried');

  const filterItem = result.items.find((item) => item.nodeId === nodes.filterNode.nodeId && item.role === 'filter');
  assert.ok(filterItem && filterItem.filterState, 'filter item carries filterState');
  const state = filterItem.filterState;
  assert.deepEqual(state.matrix, sentinelMatrix);
  assert.deepEqual(state.colorMatrix, sentinelMatrix);
  assert.deepEqual(state.offset, sentinelOffset);
  assert.deepEqual(state.colorOffset, sentinelOffset);
  assert.equal(state.blurPx, 2.5);
  assert.equal(state.steps.length, 2);
  assert.deepEqual(state.steps.map((step) => step.name), ['brightness', 'contrast']);
  assert.deepEqual(state.steps[0].matrix, sentinelStepMatrix);
  assert.deepEqual(state.steps[0].offset, sentinelStepOffset);
  assert.deepEqual(state.steps[1].matrix, sentinelStepMatrix.map((v) => v + 100));
  assert.deepEqual(state.steps[1].offset, sentinelStepOffset);
  assert.deepEqual(filterItem.filter.steps, state.steps, 'item.filter.steps aliases filterState.steps');

  const coreSource = readFileSync(new URL('../../src/air-runtime/render-plan-core.mjs', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
  assert.doesNotMatch(coreSource, /\bfilterMatrixFor\s*\(/, 'render-plan-core.mjs has no filterMatrixFor(...) call');
  assert.doesNotMatch(coreSource, /\bcomposeFilterMatrices\s*\(/, 'render-plan-core.mjs has no composeFilterMatrices(...) call');
  assert.doesNotMatch(coreSource, /from\s+['"][^'"]*air-composite\/filters\.mjs['"]/, 'no filters.mjs import remains');
});

test('M543 missing/malformed filter-matrix and filter-step-matrix rows fail closed with INVALID_OUTPUT_RANGE', () => {
  const missingStepMatrix = instantiate();
  expectCoreError(
    () => buildFilterAndConicScene({
      memory: missingStepMatrix.memory,
      exports: { ...missingStepMatrix.exports, air_render_filter_step_matrix_count: () => 0 },
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterStepMatrices',
  );

  const missingComposedMatrix = instantiate();
  expectCoreError(
    () => buildFilterAndConicScene({
      memory: missingComposedMatrix.memory,
      exports: { ...missingComposedMatrix.exports, air_render_filter_matrix_count: () => 0 },
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterMatrices',
  );

  const nonFiniteStepMatrix = instantiate();
  expectCoreError(
    () => buildFilterAndConicScene({
      memory: nonFiniteStepMatrix.memory,
      exports: {
        ...nonFiniteStepMatrix.exports,
        air_render_filter_step_matrix_ptr(handle) {
          const ptr = nonFiniteStepMatrix.exports.air_render_filter_step_matrix_ptr(handle) >>> 0;
          if (ptr !== 0) {
            new Float32Array(nonFiniteStepMatrix.memory.buffer, ptr, FILTER_STEP_MATRIX_STRIDE_FLOATS)[3] = NaN;
          }
          return ptr;
        },
      },
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterStepMatrices',
  );
});

test('M543 abi-v12 conic table decodes onto kind-10 items and backgroundLayers mirror layers matching raw kernel rows', () => {
  const core = instantiate();
  assert.equal(core.exports.air_render_bg_conic_stride_floats(), CONIC_HEADER_STRIDE_FLOATS);

  const adapter = createRenderPlanCoreAdapter(core);
  let rawHeaders = [];
  let itemSnapshot = [];
  let mirrorSnapshot = [];
  try {
    const root = el(1, 'div', 'root');
    const conicNode = el(3, 'div', 'conic-card', root);
    const mixedNode = el(4, 'div', 'mixed-card', root);
    root.childNodes.push(conicNode, mixedNode);
    const sideTables = emptySideTables();
    sideTables.gradients.push(
      gradientRow(3, 1, 45, { unit: 2, value: 25 }, { unit: 2, value: 75 }, [
        [2, 10, [1, 0, 0, 1]],
        [2, 60, [0, 0, 1, 1]],
        [0, 0, [0, 0.5, 0, 1]],
      ]),
      gradientRow(6, 1, -30, { unit: 1, value: 10 }, { unit: 2, value: 20 }, [
        [2, 0, [1, 0, 0, 1]],
        [2, 25, [1, 0, 0, 1]],
        [2, 25, [0, 0, 1, 1]],
        [2, 50, [0, 0, 1, 1]],
      ]),
    );
    sideTables.backgroundLayers.push(gradientLayerRow(1));
    sideTables.backgroundLayers.push({
      layers: [gradientLayerRow(2).layers[0], gradientLayerRow(1).layers[0]],
    });
    const c1 = baseStyleRow();
    c1[114] = 1;
    const c2 = baseStyleRow();
    c2[114] = 2;
    const rootRow = baseStyleRow();
    const out = adapter.build({
      root,
      viewport: VP,
      styleOf: () => null,
      layoutOf: (node) => {
        if (node === root) return { x: 0, y: 0, width: 400, height: 300 };
        if (node === conicNode) return { x: 110, y: 0, width: 100, height: 60 };
        if (node === mixedNode) return { x: 220, y: 0, width: 100, height: 60 };
        return null;
      },
      styleRecordV2Of: (node) => (node === conicNode ? c1 : (node === mixedNode ? c2 : rootRow)),
      styleRecordV2SideTables: sideTables,
    });
    const sessionCount = core.exports.air_render_bg_conic_count(adapter.handle) >>> 0;
    const sessionPtr = core.exports.air_render_bg_conic_ptr(adapter.handle) >>> 0;
    rawHeaders = readKernelConicHeaders(core.memory, sessionCount, sessionPtr);
    assert.equal(sessionCount, 3, 'air_render_bg_conic_count reports 3 header rows on the adapter session');
    itemSnapshot = out.items.filter((item) => item.kind === 10).map((item) => ({
      nodeId: item.nodeId,
      extra: item.extra.slice(),
      uvRect: item.uvRect.slice(),
      procedural: item.procedural,
      gradient: item.gradient,
    }));
    mirrorSnapshot = out.plan.backgroundLayers;
  } finally {
    adapter.dispose();
  }

  assert.equal(itemSnapshot.length, 3, '3 kind-10 conic plan items');
  assert.equal(mirrorSnapshot.length, 2, '2 backgroundLayers mirror entries');

  // Match raw headers to items by (nodeId, layerIndex, layerCount) triple.
  // Note: itemSnapshot carries items in reverse CSS emission order inside each
  // surface, so match each item via the mirror entry that points at it.
  for (const entry of mirrorSnapshot) {
    assert.ok(Array.isArray(entry.layers));
    for (const layer of entry.layers) {
      const isConicLayer = layer.procedural !== undefined;
      if (entry.nodeId === 3) {
        assert.equal(isConicLayer, true, 'single conic layer carries procedural');
      } else if (entry.nodeId === 4) {
        // layer 0 is repeating-conic, layer 1 is conic, both have procedural
        assert.equal(isConicLayer, true, `mixed layer ${layer.index} carries procedural`);
      }
      if (!isConicLayer) continue;
      const item = itemSnapshot.find((it) => it.nodeId === entry.nodeId && it.extra[0] === layer.procedural.fromAngleDeg && it.procedural === layer.procedural);
      assert.ok(item, 'mirror layer.procedural is the same object attached to its plan item');
      const matchingHeaders = rawHeaders.filter((h) => Math.round(h.words[0]) === entry.nodeId && Math.round(h.words[1]) === layer.index);
      assert.equal(matchingHeaders.length, 1, `exactly one raw header for node ${entry.nodeId} layer ${layer.index}`);
      const header = matchingHeaders[0];
      const w = header.words;
      const p = layer.procedural;
      assert.equal(p.kind, 'conic');
      assert.equal(p.repeating, Boolean(w[4] & 1));
      assert.equal(p.fromAngleDeg, (w[4] & 2) !== 0 ? null : w[5]);
      assert.ok(Math.abs(p.angleDeg - (w[6] % 360)) < 1e-6, `angleDeg ${p.angleDeg} matches header word 6 (${w[6]}) mod 360`);
      assert.equal(p.center.x.length.unit, w[7] === 2 ? '%' : 'px');
      assert.equal(p.center.x.length.value, w[8]);
      assert.equal(p.center.y.length.unit, w[11] === 2 ? '%' : 'px');
      assert.equal(p.center.y.length.value, w[12]);
      assert.equal(p.stops.length, header.stops.length);
      for (let s = 0; s < p.stops.length; s += 1) {
        const expectedOffset = (header.stops[s].flags & 1) !== 0 ? null : header.stops[s].offset;
        assert.ok(Object.is(p.stops[s].offset, expectedOffset) || Math.abs(p.stops[s].offset - expectedOffset) < 1e-6, `stop ${s} offset`);
        assert.equal(p.stops[s].color.length, 4);
        for (let c = 0; c < 4; c += 1) {
          assert.ok(Math.abs(p.stops[s].color[c] - header.stops[s].color[c]) < 1e-6, `stop ${s} channel ${c}`);
        }
      }
    }
  }

  // Verify batch.conicGradientGeometry-equivalent field reads on each item:
  // gradient.fromAngleDeg / gradient.center.{x,y} / gradient.stopBase/stopCount
  // reflect the kernel conic item slots (pre-interned stops and resolved px center).
  for (const it of itemSnapshot) {
    assert.equal(it.gradient.kind, 'conic');
    assert.equal(it.gradient.fromAngleDeg, it.extra[0]);
    assert.equal(it.gradient.center.x, it.extra[1]);
    assert.equal(it.gradient.center.y, it.extra[2]);
    assert.equal(it.gradient.stopBase, it.uvRect[0]);
    assert.equal(it.gradient.stopCount, it.uvRect[1]);
  }
});

test('M543 non-conic elements get no conic procedural params and cores without abi-v12 conic exports skip cleanly', () => {
  const core = instantiate();
  const { result, nodes } = buildFilterAndConicScene(core);
  const plainItems = result.items.filter((item) => item.nodeId === nodes.plainNode.nodeId);
  assert.ok(plainItems.length > 0, 'plain element produced plan items');
  for (const item of plainItems) {
    assert.equal(item.procedural, undefined);
    assert.equal(item.gradient, undefined);
  }
  const plainMirror = result.plan.backgroundLayers.find((entry) => entry.nodeId === nodes.plainNode.nodeId);
  assert.ok(plainMirror && plainMirror.layers.length === 1, 'plain linear-gradient mirror entry exists');
  assert.equal(plainMirror.layers[0].procedural, undefined);

  // Pre-abi-v12 export surface (no conic exports): skip decode without throwing.
  const lower = instantiate();
  const lowerExports = { ...lower.exports };
  delete lowerExports.air_render_bg_conic_count;
  delete lowerExports.air_render_bg_conic_ptr;
  delete lowerExports.air_render_bg_conic_stride_floats;
  const lowerOut = buildFilterAndConicScene({ exports: lowerExports, memory: lower.memory });
  assert.equal(lowerOut.result.bgConicCount, 0);
  for (const item of lowerOut.result.items) {
    assert.equal(item.procedural, undefined);
  }
});

test('M543 malformed conic stride, OOB pointer and malformed conic rows fail closed instead of JS fallback', () => {
  const badStride = instantiate();
  expectCoreError(
    () => buildFilterAndConicScene({
      memory: badStride.memory,
      exports: { ...badStride.exports, air_render_bg_conic_stride_floats: () => 12 },
    }),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
  );

  const oobPtr = instantiate();
  expectCoreError(
    () => buildFilterAndConicScene({
      memory: oobPtr.memory,
      exports: {
        ...oobPtr.exports,
        air_render_bg_conic_ptr: () => oobPtr.memory.buffer.byteLength - 16,
      },
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'bgConic',
  );

  const corruptStopCount = instantiate();
  expectCoreError(
    () => buildFilterAndConicScene({
      memory: corruptStopCount.memory,
      exports: {
        ...corruptStopCount.exports,
        air_render_bg_conic_ptr(handle) {
          const ptr = corruptStopCount.exports.air_render_bg_conic_ptr(handle) >>> 0;
          new Float32Array(corruptStopCount.memory.buffer, ptr, CONIC_HEADER_STRIDE_FLOATS)[15] = 5000;
          return ptr;
        },
      },
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'bgConic',
  );

  // Kernel table values are authoritative: mutating valid center/angle words in
  // the conic header lands on decoded procedural params verbatim (no JS
  // conicProceduralParams re-derive).
  const mutated = instantiate();
  const { result } = buildFilterAndConicScene({
    memory: mutated.memory,
    exports: {
      ...mutated.exports,
      air_render_bg_conic_ptr(handle) {
        const ptr = mutated.exports.air_render_bg_conic_ptr(handle) >>> 0;
        if (ptr !== 0) {
          const firstHeader = new Float32Array(mutated.memory.buffer, ptr, CONIC_HEADER_STRIDE_FLOATS);
          // First header belongs to layer 0 of the conic gradient (45deg from).
          firstHeader[5] = 123.5;
          firstHeader[6] = 123.5;
          firstHeader[8] = 33;
          firstHeader[12] = 44;
        }
        return ptr;
      },
    },
  });
  const itemWith123 = result.items.find((item) => item.procedural && item.procedural.fromAngleDeg === 123.5);
  assert.ok(itemWith123, 'mutated kernel fromAngleDeg (123.5) reached plan item.procedural');
  assert.equal(itemWith123.procedural.center.x.length.value, 33);
  assert.equal(itemWith123.procedural.center.y.length.value, 44);
});

function buildCssConicPlan(cssText, mutateConic) {
  const core = instantiate();
  let rawHeaders = [];
  const wrapped = {
    memory: core.memory,
    exports: {
      ...core.exports,
      air_render_bg_conic_ptr(handle) {
        const ptr = core.exports.air_render_bg_conic_ptr(handle) >>> 0;
        const count = core.exports.air_render_bg_conic_count(handle) >>> 0;
        if (ptr !== 0 && count > 0 && mutateConic) {
          const span = new Float32Array(core.memory.buffer, ptr, count * 64);
          mutateConic(span, ptr, count);
        }
        if (ptr !== 0 && count > 0) rawHeaders = readKernelConicHeaders(core.memory, count, ptr);
        return ptr;
      },
    },
  };
  const root = el(1, 'div', 'root');
  const card = el(2, 'div', 'card', root);
  root.childNodes.push(card);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: VP.width, height: VP.height }],
    [card, { x: 10, y: 20, width: 100, height: 60 }],
  ]);
  const resolver = createKernelTestHarness([{ selector: '.card', declarations: { 'background-image': cssText } }]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const adapter = createRenderPlanCoreAdapter(wrapped);
  try {
    const result = adapter.buildPlan({
      root,
      viewport: VP,
      styleOf: (node) => res.stylesV2.get(node) || null,
      layoutOf: (node) => boxes.get(node) || null,
      styleRecordV2Of: (node, pseudoName) => resolver.getStyleRecordV2(node, pseudoName === undefined ? null : pseudoName),
      styleRecordV2SideTables: res.sideTablesV2,
      boxExtrasOf: (node) => resolver.getComputedBox(node),
    });
    return { result, rawHeaders, card, core };
  } finally {
    adapter.dispose();
    resolver.dispose();
  }
}

test('M543 valid CSS conic stops outside [0, 1] and f32-rounded angleDeg 360 decode via dist-v5 buildPlan', () => {
  const cases = [
    {
      label: 'conic-gradient(red 0%, blue 150%)',
      css: 'conic-gradient(red 0%, blue 150%)',
      check(header, procedural) {
        assert.equal(header.stops[1].offset, 1.5, 'kernel stop 1 offset is 1.5');
        assert.deepEqual(procedural.stops.map((s) => s.offset), [0, 1.5]);
        assert.ok(procedural.stops.some((s) => s.offset > 1), 'decoded offsets include value > 1');
        assert.equal(procedural.angleDeg, 0);
        assert.equal(procedural.fromAngleDeg, null);
      },
    },
    {
      label: 'conic-gradient(red -20%, blue 80%)',
      css: 'conic-gradient(red -20%, blue 80%)',
      check(header, procedural) {
        assert.ok(Math.abs(header.stops[0].offset - (-0.2)) < 1e-6, 'kernel stop 0 offset is f32(-0.2)');
        assert.ok(Math.abs(procedural.stops[0].offset - (-0.2)) < 1e-6, 'decoded stop 0 offset is approx -0.2');
        assert.equal(procedural.stops[0].offset, header.stops[0].offset);
        assert.equal(procedural.stops[1].offset, header.stops[1].offset);
        assert.ok(procedural.stops.some((s) => s.offset < 0), 'decoded offsets include value < 0');
        assert.equal(procedural.angleDeg, 0);
        assert.equal(procedural.fromAngleDeg, null);
      },
    },
    {
      label: 'conic-gradient(red 0deg, blue 400deg)',
      css: 'conic-gradient(red 0deg, blue 400deg)',
      check(header, procedural) {
        assert.ok(Math.abs(header.stops[1].offset - 400 / 360) < 1e-6, 'kernel stop 1 offset is 400deg / 360');
        assert.equal(procedural.stops[0].offset, 0);
        assert.equal(procedural.stops[1].offset, header.stops[1].offset);
        assert.ok(procedural.stops.some((s) => s.offset > 1), 'decoded angle-position offsets include value > 1');
        assert.equal(procedural.angleDeg, 0);
      },
    },
    {
      label: 'conic-gradient(from -0.000001deg, red, blue)',
      css: 'conic-gradient(from -0.000001deg, red, blue)',
      expectedFrom: -0.000001,
      check(header, procedural) {
        assert.equal(header.words[6], 360, 'kernel word 6 rounded up to 360.0f32');
        assert.equal(procedural.angleDeg, 0, 'procedural.angleDeg normalizes 360 to 0');
      },
    },
    {
      label: 'conic-gradient(from -0.00001deg, red, blue)',
      css: 'conic-gradient(from -0.00001deg, red, blue)',
      expectedFrom: -0.00001,
      check(header, procedural) {
        assert.equal(header.words[6], 360, 'kernel word 6 rounded up to 360.0f32');
        assert.equal(procedural.angleDeg, 0, 'procedural.angleDeg normalizes 360 to 0');
      },
    },
  ];

  for (const entry of cases) {
    const { result, rawHeaders, card } = buildCssConicPlan(entry.css);
    assert.equal(rawHeaders.length, 1, `${entry.label}: one kernel conic header row`);
    const conicItems = result.items.filter((item) => item.kind === 10 && item.nodeId === card.nodeId);
    assert.ok(conicItems.length > 0, `${entry.label}: emits kind-10 conic item(s)`);
    const header = rawHeaders[0];
    const w = header.words;
    for (const item of conicItems) {
      const p = item.procedural;
      assert.ok(p && p.kind === 'conic', `${entry.label}: item carries conic procedural params`);
      assert.ok(Number.isFinite(p.angleDeg) && p.angleDeg >= 0 && p.angleDeg < 360, `${entry.label}: angleDeg ${p.angleDeg} finite in [0, 360)`);
      assert.equal(p.fromAngleDeg, (w[4] & 2) !== 0 ? null : w[5]);
      if (p.fromAngleDeg !== null) {
        assert.ok(Number.isFinite(p.fromAngleDeg), `${entry.label}: fromAngleDeg finite`);
      }
      assert.equal(p.stops.length, header.stops.length);
      for (let s = 0; s < p.stops.length; s += 1) {
        const expectedOffset = (header.stops[s].flags & 1) !== 0 ? null : header.stops[s].offset;
        assert.equal(p.stops[s].offset, expectedOffset, `${entry.label}: stop ${s} offset from kernel row`);
        assert.ok(expectedOffset === null || Number.isFinite(p.stops[s].offset), `${entry.label}: stop ${s} offset finite`);
      }
      const mirror = result.plan.backgroundLayers.find((m) => m.nodeId === card.nodeId);
      assert.ok(mirror && mirror.layers.some((layer) => layer.procedural === p), `${entry.label}: mirror layer shares kernel procedural object`);
      entry.check(header, p);
    }
    const first = conicItems[0];
    assert.equal(first.gradient.fromAngleDeg, first.extra[0], `${entry.label}: gradient.fromAngleDeg aliases packed extra[0]`);
    assert.equal(first.gradient.angleDeg, first.extra[0]);
    if (entry.expectedFrom !== undefined) {
      assert.ok(Math.abs(first.procedural.fromAngleDeg - entry.expectedFrom) < 1e-9, `${entry.label}: raw fromAngleDeg preserved`);
      assert.equal(first.gradient.fromAngleDeg, first.procedural.fromAngleDeg, `${entry.label}: gradient.fromAngleDeg keeps raw authored angle`);
    }
  }
});

test('M543 conic decoder still fails closed on NaN/Infinity offsets and out-of-range angles', () => {
  const badMutations = [
    ['NaN stop offset', (span) => { span[CONIC_HEADER_STRIDE_FLOATS] = NaN; }],
    ['+Infinity stop offset', (span) => { span[CONIC_HEADER_STRIDE_FLOATS + CONIC_STOP_STRIDE_FLOATS] = Infinity; }],
    ['-Infinity stop offset', (span) => { span[CONIC_HEADER_STRIDE_FLOATS] = -Infinity; }],
    ['negative angleDeg', (span) => { span[6] = -0.5; }],
    ['angleDeg > 360', (span) => { span[6] = 361; }],
    ['NaN angleDeg', (span) => { span[6] = NaN; }],
    ['FROM_ANGLE_NULL with angleDeg 360', (span) => { span[4] |= 2; span[5] = 0; span[6] = 360; }],
  ];
  for (const [label, mutate] of badMutations) {
    expectCoreError(
      () => buildCssConicPlan('conic-gradient(from 45deg, red 10%, blue 60%)', mutate),
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      (err) => {
        assert.equal(err.label, 'bgConic', `${label}: err.label is bgConic`);
        return true;
      },
    );
  }

  // Boundary wrap word 360 with explicit `from` is accepted and normalizes
  // angleDeg to 0 while preserving raw fromAngleDeg for paint slots.
  const wrap360 = buildCssConicPlan('conic-gradient(from 0deg, red 10%, blue 60%)', (span) => { span[6] = 360; });
  const wrapItem = wrap360.result.items.find((item) => item.kind === 10 && item.procedural);
  assert.ok(wrapItem, 'angleDegRaw 360 with explicit from builds cleanly');
  assert.equal(wrapItem.procedural.angleDeg, 0);
  assert.equal(wrapItem.procedural.fromAngleDeg, 0);

  // Arbitrary finite stop offsets are accepted without re-fixing in JS.
  const wideOffsets = buildCssConicPlan('conic-gradient(red 0%, blue 50%)', (span) => {
    span[CONIC_HEADER_STRIDE_FLOATS] = -12.5;
    span[CONIC_HEADER_STRIDE_FLOATS + CONIC_STOP_STRIDE_FLOATS] = 42.25;
  });
  const wideItem = wideOffsets.result.items.find((item) => item.kind === 10 && item.procedural);
  assert.ok(wideItem);
  assert.deepEqual(wideItem.procedural.stops.map((s) => s.offset), [-12.5, 42.25]);
});

test('M543 text-shadow audit: f64 alpha recompute is kept for pixel parity over f32 kernel alpha words', () => {
  const root = el(1, 'div', 'root');
  const text = {
    nodeType: 3,
    nodeId: 2,
    tagName: '#TEXT',
    parentNode: root,
    childNodes: [],
    textContent: 'Hi',
    data: 'Hi',
    attributes: {},
    style: {},
    flags: 0,
  };
  const card = el(3, 'div', 'card', root);
  text.parentNode = card;
  root.childNodes.push(text, card);
  // Rebuild proper hierarchy: card contains text.
  root.childNodes.length = 0;
  root.childNodes.push(card);
  card.childNodes.push(text);
  text.parentNode = card;

  const rootRow = baseStyleRow();
  const cardRow = baseStyleRow();
  cardRow[7] = 1;
  cardRow[8] = f32Bits(200);
  cardRow[9] = 1;
  cardRow[10] = f32Bits(60);
  cardRow[83] = 1;
  cardRow[84] = f32Bits(0.73);
  cardRow[109] = 1;

  const shadowColor = [200 / 255, 100 / 255, 50 / 255, 0.63];
  const sideTables = emptySideTables();
  sideTables.shadows.push({
    boxLayers: 0,
    textLayers: 0,
    target: 2,
    layers: [{ blur: 4, color: shadowColor.slice(), inset: false, offsetX: 2, offsetY: 3, spread: 0 }],
  });

  const base = instantiate();
  const makeInput = () => ({
    root,
    viewport: VP,
    styleOf: (node) => (node === card ? {
      opacity: 0.73,
      color: [20 / 255, 30 / 255, 40 / 255, 1],
      fontSize: 16,
      textShadow: [{ offsetX: 2, offsetY: 3, blur: 4, color: { r: shadowColor[0], g: shadowColor[1], b: shadowColor[2], a: shadowColor[3] } }],
    } : null),
    layoutOf: (node) => {
      if (node === root) return { x: 0, y: 0, width: 400, height: 300 };
      if (node === card) return { x: 10, y: 10, width: 200, height: 60 };
      if (node === text) return { x: 10, y: 10, width: 60, height: 16 };
      return null;
    },
    styleRecordV2Of: (node) => (node === card ? cardRow : (node === root ? rootRow : null)),
    styleRecordV2SideTables: sideTables,
    textRunsProvider: () => ({
      runs: [{
        text: 'Hi',
        rect: [12, 24, 60, 16],
        color: [20 / 255, 30 / 255, 40 / 255, 1],
        glyphs: [{ rect: [12, 24, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [20 / 255, 30 / 255, 40 / 255, 1], textureRef: 2 }],
      }],
    }),
  });

  const clean = runAdapter(base, { input: makeInput() });
  const cleanGlyph = clean.items.find((item) => item.role === 'glyph' && Array.isArray(item.textShadow) && item.textShadow.length === 1);
  assert.ok(cleanGlyph, 'kernel plan produced a glyph item with one text-shadow layer');
  const f64Alpha = cleanGlyph.textShadow[0].color[3];
  const kernelF32Alpha = clean.textShadows[7];
  assert.notEqual(f64Alpha, kernelF32Alpha, 'f64 alpha differs from kernel f32 alpha word (the 1-ulp rounding gap)');
  assert.ok(Math.abs(f64Alpha - kernelF32Alpha) <= 1e-7, 'f32 kernel row is within 1 ulp but not f64-identical');
  assert.ok(Math.abs(f64Alpha - shadowColor[3] * Math.fround(0.73)) < 1e-12, 'f64 alpha matches rawAlpha * staged f32 opacity in f64');

  const mutated = instantiate();
  const wrapped = {
    memory: mutated.memory,
    exports: {
      ...mutated.exports,
      air_render_text_shadow_ptr(handle) {
        const ptr = mutated.exports.air_render_text_shadow_ptr(handle) >>> 0;
        const count = mutated.exports.air_render_text_shadow_count(handle) >>> 0;
        if (ptr !== 0 && count > 0) {
          const words = new Float32Array(mutated.memory.buffer, ptr, count * 8);
          for (let i = 0; i < count; i += 1) words[i * 8 + 7] = 0.123456;
        }
        return ptr;
      },
    },
  };
  const after = runAdapter(wrapped, { input: makeInput() });
  const afterGlyph = after.items.find((item) => item.role === 'glyph' && Array.isArray(item.textShadow) && item.textShadow.length === 1);
  assert.ok(afterGlyph, 'glyph item still present after mutating text-shadow alpha words');
  assert.equal(after.textShadows[7], Math.fround(0.123456), 'kernel table row itself carried the mutated alpha');
  assert.equal(afterGlyph.textShadow[0].color[3], f64Alpha, 'reattached text-shadow keeps f64 alpha instead of f32 word 7');
});
