// M478 COMP-1a: abi-v11 per-step filter-matrix table — alongside the 4-float
// filter-step table the kernel emits one 16-float row per resolved
// colour-matrix filter step with that step's own 3x3 colour matrix + 3 offset
// (same f64 math as JS `filterMatrixFor`) and exposes it through
// `air_render_filter_step_matrix_count` / `_ptr` / `_stride_floats` (stride
// 16 f32: `[itemIndex, stepIndex, matrix 9, offset 3, reserved x2]`).
// Runs against the committed unified core `crates/audit-core/dist/audit_core.wasm`
// (Core ABI 5, render abi 3); all tests run unconditionally.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { filterMatrixFor } from '../../src/air-composite/filters.mjs';
import {
  FILTER_KIND_NAME_BY_CODE,
  REPO_ROOT,
  SceneBuilder,
  buildReference,
  runKernelTables,
} from './helpers.mjs';

const ABI_V11_CORE_WASM_PATH = path.join(
  REPO_ROOT,
  'crates',
  'audit-core',
  'dist',
  'audit_core.wasm',
);


const STATUS_OK = 0;
const FILTER_STEP_STRIDE_FLOATS = 4;
const FILTER_STEP_MATRIX_STRIDE_FLOATS = 16;
const FILTER_STEP_MATRIX_OFF = Object.freeze({
  ITEM_INDEX: 0,
  STEP_INDEX: 1,
  MATRIX: 2,
  OFFSET: 11,
  RESERVED: 14,
});
const FILTER_KIND = Object.freeze({
  blur: 1,
  brightness: 2,
  contrast: 3,
  grayscale: 4,
  invert: 5,
  opacity: 6,
  saturate: 7,
  sepia: 8,
  'hue-rotate': 9,
  url: 10,
  'drop-shadow': 11,
});
const URL_A = 'https://example.invalid/a.svg';

let kernelPromise = null;
function abiV11Kernel() {
  if (!kernelPromise) {
    const bytes = readFileSync(ABI_V11_CORE_WASM_PATH);
    const module = new WebAssembly.Module(bytes);
    kernelPromise = {
      bytes,
      module,
      imports: WebAssembly.Module.imports(module),
      exports: WebAssembly.Module.exports(module),
      wasm: new WebAssembly.Instance(module, {}).exports,
    };
  }
  return kernelPromise;
}

function baseDoc() {
  return {
    tables: {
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
    },
    strings: [],
  };
}

function filterStep(overrides = {}) {
  return {
    kind: 1,
    value: 0,
    resourceId: 0,
    shadowRef: 0,
    offsetX: 0,
    offsetY: 0,
    blur: 0,
    color: [0, 0, 0, 1],
    ...overrides,
  };
}

/**
 * Convert a compact chain spec list into the JS oracle chain (`{type, value}` /
 * structured drop-shadow / url entries) and the matching UST1 filter row.
 */
function filterPair(specs, urlId = 1) {
  const chain = [];
  const steps = [];
  for (const spec of specs) {
    const type = spec[0];
    if (type === 'url') {
      chain.push({ type: 'url', url: spec[1] });
      steps.push(filterStep({ kind: FILTER_KIND.url, resourceId: urlId }));
    } else if (type === 'drop-shadow') {
      const [, offsetX, offsetY, blur, color] = spec;
      chain.push({
        type: 'drop-shadow',
        offsetX,
        offsetY,
        blur,
        color: { r: color[0], g: color[1], b: color[2], a: color[3] },
      });
      steps.push(filterStep({ kind: FILTER_KIND['drop-shadow'], offsetX, offsetY, blur, color }));
    } else {
      const value = spec[1];
      chain.push({ type, value });
      steps.push(filterStep({ kind: FILTER_KIND[type], value }));
    }
  }
  return { chain, steps };
}

function bytesToWords(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = new Uint32Array(bytes.length / 4);
  for (let i = 0; i < words.length; i += 1) words[i] = dv.getUint32(i * 4, true);
  return words;
}

function encodeDoc(doc) {
  return bytesToWords(encodeUst1(doc));
}

function runScene(scene, doc, kernel) {
  const ust1Words = doc ? encodeDoc(doc) : undefined;
  return runKernelTables(kernel, scene.viewport, scene.tables, {
    ...(ust1Words ? { ust1Words } : {}),
    blendRows: scene.blendRows,
  });
}

function readFilterStepRows(result) {
  const stride = result.filterStepStride || FILTER_STEP_STRIDE_FLOATS;
  const rows = [];
  for (let i = 0; i < result.filterStepCount; i += 1) {
    const b = i * stride;
    rows.push({
      itemIndex: result.filterSteps[b],
      stepIndex: result.filterSteps[b + 1],
      kind: result.filterSteps[b + 2],
      value: result.filterSteps[b + 3],
    });
  }
  return rows;
}

function readFilterStepMatrixRows(result) {
  const stride = result.filterStepMatrixStride || FILTER_STEP_MATRIX_STRIDE_FLOATS;
  const rows = [];
  for (let i = 0; i < result.filterStepMatrixCount; i += 1) {
    const b = i * stride;
    rows.push({
      itemIndex: result.filterStepMatrices[b + FILTER_STEP_MATRIX_OFF.ITEM_INDEX],
      stepIndex: result.filterStepMatrices[b + FILTER_STEP_MATRIX_OFF.STEP_INDEX],
      matrix: Array.from(result.filterStepMatrices.subarray(
        b + FILTER_STEP_MATRIX_OFF.MATRIX,
        b + FILTER_STEP_MATRIX_OFF.MATRIX + 9,
      )),
      offset: Array.from(result.filterStepMatrices.subarray(
        b + FILTER_STEP_MATRIX_OFF.OFFSET,
        b + FILTER_STEP_MATRIX_OFF.OFFSET + 3,
      )),
      reserved: Array.from(result.filterStepMatrices.subarray(
        b + FILTER_STEP_MATRIX_OFF.RESERVED,
        b + stride,
      )),
    });
  }
  return rows;
}

/** f32 vs f64 parity bound: the table stores f32 (round-to-nearest of the
 * f64 oracle); per-entry absolute tolerance 1e-6 covers the 2^-24 relative
 * rounding plus libm vs V8 trig last-ulp differences. */
function assertCloseArray(actual, expected, label, tolerance = 1e-6) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= tolerance,
      `${label}[${i}]: kernel ${actual[i]} vs JS oracle ${expected[i]}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Export surface / stride probes
// ---------------------------------------------------------------------------

test('abi-v11 surface: unified core 321 functions / 322 exports (101 air_render_*), 0 imports, stride 16, abi version 3', () => {
  const kernel = abiV11Kernel();
  assert.equal(kernel.imports.length, 0);
  const funcExports = kernel.exports.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(funcExports.length, 321);
  assert.equal(kernel.exports.length, 322);
  assert.equal(funcExports.filter((n) => n.startsWith('air_render_')).length, 101, 'air_render_ function exports');
  assert.equal(kernel.exports.filter((e) => e.kind === 'memory').length, 1, 'memory exports');
  assert.ok(kernel.exports.some((e) => e.kind === 'memory' && e.name === 'memory'), 'memory export named memory');
  assert.equal(kernel.exports.filter((e) => e.kind === 'global').length, 0, 'global exports');
  for (const name of [
    'air_render_filter_step_matrix_count',
    'air_render_filter_step_matrix_ptr',
    'air_render_filter_step_matrix_stride_floats',
  ]) {
    assert.ok(funcExports.includes(name), `missing export ${name}`);
  }
  // Lower-profile exports stay present.
  for (const name of [
    'air_render_filter_state_count',
    'air_render_filter_state_ptr',
    'air_render_filter_state_stride_floats',
    'air_render_filter_step_count',
    'air_render_filter_step_ptr',
    'air_render_filter_step_stride_floats',
    'air_render_filter_function_count',
    'air_render_filter_function_ptr',
    'air_render_filter_function_stride_floats',
    'air_render_filter_matrix_count',
    'air_render_filter_matrix_ptr',
    'air_render_filter_matrix_stride_floats',
    'air_render_bg_geometry_count',
    'air_render_bg_geometry_ptr',
    'air_render_bg_geometry_stride_floats',
    'air_render_set_clip_refbox',
    'air_render_clip_refbox_stride_u32',
  ]) {
    assert.ok(funcExports.includes(name), `missing lower-profile export ${name}`);
  }
  const e = kernel.wasm;
  assert.equal(e.air_render_abi_version(), 3);
  assert.equal(
    e.air_render_filter_step_matrix_stride_floats(),
    FILTER_STEP_MATRIX_STRIDE_FLOATS,
  );
  // Existing table strides untouched.
  assert.equal(e.air_render_filter_state_stride_floats(), 8);
  assert.equal(e.air_render_filter_step_stride_floats(), 4);
  assert.equal(e.air_render_filter_function_stride_floats(), 12);
  assert.equal(e.air_render_filter_matrix_stride_floats(), 20);
  assert.equal(e.air_render_group_stride_floats(), 12);
  assert.equal(e.air_render_clip_refbox_stride_u32(), 16);
  assert.equal(e.air_render_bg_geometry_stride_floats(), 24);
  assert.equal(e.air_render_item_stride_floats(), 72);
  // Invalid handles fail closed.
  assert.equal(e.air_render_filter_step_matrix_count(0), 0);
  assert.equal(e.air_render_filter_step_matrix_count(999), 0);
  assert.equal(e.air_render_filter_step_matrix_ptr(0), 0);
  assert.equal(e.air_render_filter_step_matrix_ptr(999), 0);
});

// ---------------------------------------------------------------------------
// Per-step matrix parity against JS filterMatrixFor
// ---------------------------------------------------------------------------

test('abi-v11 parity: per-step filter matrix rows match JS filterMatrixFor', () => {
  const kernel = abiV11Kernel();
  const b = new SceneBuilder({ width: 400, height: 240 });
  const cases = [
    {
      label: 'color-steps-blur-opacity',
      filter: [
        ['brightness', 0.5], ['contrast', 2], ['grayscale', 0.5], ['invert', 0.25],
        ['saturate', 2], ['sepia', 0.5], ['hue-rotate', 90],
        ['opacity', 0.5], ['blur', 2], ['opacity', 0.5],
      ],
    },
    {
      label: 'truncated-drop-shadow-url',
      filter: [
        ['url', URL_A], ['brightness', 0.5], ['drop-shadow', 2, -3, 4, [0, 0, 0, 1]],
        ['contrast', 2], ['grayscale', 0.5], ['invert', 0.25], ['saturate', 2],
        ['sepia', 0.5], ['hue-rotate', 90], ['brightness', 0.25], ['contrast', 0.5],
        ['opacity', 0.5],
      ],
    },
    {
      label: 'identity-only',
      filter: [
        ['brightness', 1], ['contrast', 1], ['grayscale', 0], ['invert', 0],
        ['saturate', 1], ['sepia', 0], ['hue-rotate', 0], ['opacity', 1],
      ],
    },
    {
      label: 'url-only',
      filter: [['url', URL_A]],
    },
    {
      label: 'opacity-only',
      filter: [['opacity', 0.5]],
    },
    {
      label: 'drop-shadow-blur-zero',
      filter: [['blur', 0], ['drop-shadow', 1, 2, 3, [0.25, 0.5, 0.75, 1]]],
    },
    {
      label: 'hue-rotate-negative',
      filter: [['hue-rotate', -45], ['saturate', 0.25]],
    },
  ];
  const doc = baseDoc();
  const filterRows = [];
  const filterRoot = b.addElement({ nodeId: 199, rect: [0, 0, 400, 240], style: {} });
  cases.forEach((entry, index) => {
    const pair = filterPair(entry.filter, 1);
    filterRows.push({ steps: pair.steps });
    b.addElement({
      nodeId: 200 + index,
      parent: filterRoot,
      rect: [index * 55, 10, 45, 40],
      style: {
        bgColor: [0.2, 0.4, 0.6, 1],
        filterRef: index,
        filter: pair.chain,
      },
    });
  });
  doc.tables.filters = filterRows;
  doc.strings = [URL_A];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  assert.equal(result.status, STATUS_OK);
  const { plan } = buildReference(scene);
  assert.equal(result.itemCount, plan.items.length, 'item count matches JS plan');

  const stepRows = readFilterStepRows(result);
  const matrixRows = readFilterStepMatrixRows(result);
  assert.equal(result.filterStepMatrixStride, FILTER_STEP_MATRIX_STRIDE_FLOATS);
  assert.equal(matrixRows.length, stepRows.length, 'one step-matrix row per step row');
  assert.equal(result.filterStepMatrixCount, result.filterStepCount, 'step-matrix count == step count');
  // 7 colour steps (case 0) + 8 kept colour steps (case 1, truncated) +
  // 2 (case 6) = 17; identity-only, url-only, opacity-only and
  // drop-shadow/blur-only carry no colour steps.
  assert.equal(matrixRows.length, 17);
  assert.equal(stepRows.length, 17);

  for (let i = 0; i < matrixRows.length; i += 1) {
    const row = matrixRows[i];
    const step = stepRows[i];
    assert.equal(row.itemIndex, step.itemIndex, `row ${i}: itemIndex mirrors step row`);
    assert.equal(row.stepIndex, step.stepIndex, `row ${i}: stepIndex mirrors step row`);
    assert.ok(Number.isInteger(row.itemIndex), `row ${i}: itemIndex integer`);
    assert.ok(Number.isInteger(row.stepIndex), `row ${i}: stepIndex integer`);
    for (const [j, v] of row.reserved.entries()) {
      assert.equal(v, 0, `row ${i}: reserved[${j}] must be 0`);
    }
    const name = FILTER_KIND_NAME_BY_CODE[step.kind];
    assert.ok(name, `row ${i}: known step kind ${step.kind}`);
    const oracle = filterMatrixFor(name, step.value);
    assertCloseArray(row.matrix, oracle.matrix, `row ${i} (${name}): matrix vs filterMatrixFor`);
    assertCloseArray(row.offset, oracle.offset, `row ${i} (${name}): offset vs filterMatrixFor`);
  }

  // Step indices are contiguous 0..n-1 within each filter item.
  const byItem = new Map();
  for (const row of matrixRows) {
    const list = byItem.get(row.itemIndex) || [];
    list.push(row.stepIndex);
    byItem.set(row.itemIndex, list);
  }
  for (const [itemIndex, indices] of byItem) {
    assert.deepEqual(
      indices,
      indices.map((_, k) => k),
      `item ${itemIndex}: step indices contiguous from 0`,
    );
  }
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// Empty / failed builds
// ---------------------------------------------------------------------------

test('abi-v11: step-matrix table is empty without filter steps and cleared on failure', () => {
  const kernel = abiV11Kernel();
  const e = kernel.wasm;

  // No filter at all.
  {
    const b = new SceneBuilder({ width: 200, height: 120 });
    b.addElement({ nodeId: 1, rect: [0, 0, 100, 60], style: { bgColor: [1, 0, 0, 1] } });
    const scene = b.buildJsScene();
    const result = runKernelTables(kernel, scene.viewport, scene.tables, {});
    assert.equal(result.status, STATUS_OK);
    assert.equal(result.filterStepCount, 0);
    assert.equal(result.filterStepMatrixCount, 0);
    e.air_render_session_free(result.handle);
  }

  // Identity-only colour filter emits no step rows and no step-matrix rows.
  {
    const b = new SceneBuilder({ width: 200, height: 120 });
    const pair = filterPair([['brightness', 1], ['opacity', 1]]);
    const doc = baseDoc();
    doc.tables.filters = [{ steps: pair.steps }];
    b.addElement({
      nodeId: 1,
      rect: [0, 0, 100, 60],
      style: { bgColor: [1, 0, 0, 1], filterRef: 0, filter: pair.chain },
    });
    const scene = b.buildJsScene();
    const result = runKernelTables(kernel, scene.viewport, scene.tables, {
      ust1Words: encodeDoc(doc),
    });
    assert.equal(result.status, STATUS_OK);
    assert.equal(result.filterStateCount, 0);
    assert.equal(result.filterStepCount, 0);
    assert.equal(result.filterStepMatrixCount, 0);
    e.air_render_session_free(result.handle);
  }

  // Build then fail on a NaN viewport: the step-matrix table is cleared.
  {
    const b = new SceneBuilder({ width: 200, height: 120 });
    const pair = filterPair([['brightness', 0.5], ['contrast', 2]]);
    const doc = baseDoc();
    doc.tables.filters = [{ steps: pair.steps }];
    b.addElement({
      nodeId: 1,
      rect: [0, 0, 100, 60],
      style: { bgColor: [1, 0, 0, 1], filterRef: 0, filter: pair.chain },
    });
    const scene = b.buildJsScene();
    const result = runKernelTables(kernel, scene.viewport, scene.tables, {
      ust1Words: encodeDoc(doc),
    });
    assert.equal(result.status, STATUS_OK);
    assert.equal(result.filterStepMatrixCount, 2);
    assert.equal(e.air_render_set_viewport(result.handle, NaN, 120, 1, 0, 0), STATUS_OK);
    assert.notEqual(e.air_render_build(result.handle), STATUS_OK);
    assert.equal(e.air_render_filter_step_matrix_count(result.handle), 0);
    assert.equal(e.air_render_filter_step_count(result.handle), 0);
    e.air_render_session_free(result.handle);
  }
});
