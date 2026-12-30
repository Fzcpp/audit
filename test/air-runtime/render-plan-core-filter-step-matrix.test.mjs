// M478 COMP-1a: render-plan core adapter consumption of the kernel abi-v11
// per-step filter-matrix table (kernel Cargo feature `abi-v11`, export
// feature-detection).
//
// Covers:
//   - feature detection: the 3 abi-v11 exports
//     (`air_render_filter_step_matrix_count` / `_ptr` / `_stride_floats` =
//     16 f32); partial surfaces keep `filterStepMatrixAvailable` false; stride
//     mismatch / throwing probes fail closed with STRIDE_MISMATCH /
//     STRIDE_PROBE_FAILED; `describe().filterStepMatrixAvailable` stays a
//     non-enumerable own property;
//   - lower cores (dist-v4 / dist-v3 / dist-v2) stay
//     `filterStepMatrixAvailable: false` and keep the JS `filterMatrixFor`
//     re-derive path byte-identical to the JS oracle;
//   - synthetic abi-v11 core (dist-v4 core + per-step 16-f32 rows built from
//     its own filter-step table): rows decode into `out.filterStepMatrices`
//     (`itemIndex` / `stepIndex` / matrix 9 / offset 3 / reserved x2),
//     `item.filterState.steps[].matrix` / `.offset` come from the kernel rows
//     within the documented f32 bound (asserted `<= 1e-6` absolute) while
//     steps names/values, functions, unsupported, warnings and flag-derived
//     fields still match the JS oracle exactly;
//   - kernel-authored step matrix proof: a synthetic kernel row that differs
//     from `filterMatrixFor` lands verbatim in `item.filterState.steps[].matrix`
//     and the descriptor `item.filter.steps` alias;
//   - malformed per-step filter-matrix tables fail closed (count mismatch,
//     itemIndex / stepIndex mismatch, non-zero reserved word, non-finite
//     matrix entry, null pointer with non-zero count);
//   - optional standalone abi-v11 kernel wasm (`out/abi-v11/...`, skips when
//     absent) behind synthetic Core ABI 4 probes: real kernel rows match the
//     JS single-step oracle within 1e-6 and the descriptor steps match the JS
//     render-plan oracle within 1e-6.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { buildElementFilterState, buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import {
  FILTER_KIND_NAME_BY_CODE,
  FILTER_STEP_MATRIX_OFF,
  FILTER_STEP_MATRIX_STRIDE_FLOATS,
  FILTER_STEP_STRIDE_FLOATS,
  RENDER_PLAN_CORE_ABI_V11_EXPORTS,
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const V4_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v4/audit_core.wasm', import.meta.url)));
const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const V2_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url)));
const ABI_V11_WASM_PATH = process.env.AUDIT_RENDER_ABI_V11_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v11', 'audit_render_plan_kernel.wasm');
const ABI_V11_SKIP = existsSync(ABI_V11_WASM_PATH)
  ? false
  : `abi-v11 render kernel wasm not built at ${ABI_V11_WASM_PATH} (cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v11 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, copy to out/abi-v11/audit_render_plan_kernel.wasm)`;

const VP = Object.freeze({ width: 300, height: 200 });
const F32 = Math.fround;
const F32_TOLERANCE = 1e-6;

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
const V3_CORE = instantiate(V3_WASM);
const V2_CORE = instantiate(V2_WASM);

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
// Resolver-backed scene fixture (same staging contract as the runtime)
// ---------------------------------------------------------------------------

let nextNodeId = 1;

function el(tag, cls, nodeId) {
  return {
    nodeType: 1,
    nodeId: nodeId === undefined ? nextNodeId++ : nodeId,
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

function addEl(parent, boxes, tag, cls, rect, nodeId) {
  const node = el(tag, cls, nodeId);
  parent.childNodes.push(node);
  node.parentNode = parent;
  if (rect) boxes.set(node, { x: rect[0], y: rect[1], width: rect[2], height: rect[3] });
  return node;
}

function buildScene({ rules, build, extrasFor = null }) {
  nextNodeId = 1;
  const root = el('div', 'root', 1);
  const boxes = new Map([[root, { x: 0, y: 0, width: VP.width, height: VP.height }]]);
  const tree = build(root, boxes);
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxExtrasOf = (node) => {
    const base = resolver.getBoxExtras(node);
    const extra = extrasFor ? extrasFor(node, base) : null;
    if (!extra) return base;
    return base ? { ...base, ...extra } : extra;
  };
  const input = {
    root,
    viewport: VP,
    styleOf: (node) => res.styles.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    styleRecordV2Of: (node, pseudoName) => resolver.getStyleRecordV2(node, pseudoName === undefined ? null : pseudoName),
    styleRecordV2SideTables: res.sideTablesV2,
    boxExtrasOf,
  };
  return { root, tree, resolver, res, boxes, input };
}

function filterScene() {
  return buildScene({
    rules: [
      {
        selector: '.multi',
        declarations: {
          'background-color': 'rgb(51, 102, 153)',
          'filter': 'brightness(0.5) contrast(2) grayscale(0.5) invert(0.25) saturate(2) sepia(0.5) hue-rotate(90deg)',
        },
      },
      {
        selector: '.opacityonly',
        declarations: { 'background-color': 'rgb(51, 51, 51)', 'filter': 'opacity(0.5)' },
      },
      {
        selector: '.bluronly',
        declarations: { 'background-color': 'rgb(51, 51, 51)', 'filter': 'blur(2.5px)' },
      },
      {
        selector: '.trunc',
        declarations: {
          'background-color': 'rgb(51, 102, 153)',
          'filter': 'brightness(0.5) contrast(2) grayscale(0.5) invert(0.25) saturate(2) sepia(0.5) hue-rotate(90deg) brightness(0.25) contrast(0.5) opacity(0.5)',
        },
      },
      {
        selector: '.shadowurl',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'filter': 'drop-shadow(1px 2px 3px rgb(0, 0, 0)) brightness(0.5) url(#f)',
        },
      },
      {
        selector: '.ident',
        declarations: {
          'background-color': 'rgb(51, 51, 51)',
          'filter': 'brightness(1) contrast(1) grayscale(0) invert(0) saturate(1) sepia(0) hue-rotate(0deg) opacity(1)',
        },
      },
    ],
    build: (root, boxes) => {
      const nodes = {};
      for (const [name, rect] of [
        ['multi', [0, 0, 50, 30]],
        ['opacityonly', [60, 0, 50, 30]],
        ['bluronly', [120, 0, 50, 30]],
        ['trunc', [180, 0, 50, 30]],
        ['shadowurl', [0, 40, 50, 30]],
        ['ident', [60, 40, 50, 30]],
      ]) {
        nodes[name] = addEl(root, boxes, 'div', name, rect);
      }
      return nodes;
    },
  });
}

// ---------------------------------------------------------------------------
// Oracle helpers
// ---------------------------------------------------------------------------

const IDENTITY_MATRIX = Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]);

// Single-step oracle matrix/offset via the runtime's exported
// `buildElementFilterState` (routes through `filterMatrixFor`). Identity steps
// yield a null state -> identity matrix + zero offset (matching the kernel
// step-matrix emitter fallback).
function stepMatrixOracle(name, value) {
  const state = buildElementFilterState([{ type: name, value }]);
  if (!state || !Array.isArray(state.steps) || state.steps.length === 0) {
    return { matrix: [...IDENTITY_MATRIX], offset: [0, 0, 0] };
  }
  return { matrix: state.steps[0].matrix.slice(), offset: state.steps[0].offset.slice() };
}

function readF32(memory, ptr, length) {
  if (ptr === 0 || length <= 0) return new Float32Array(0);
  return new Float32Array(memory.buffer, ptr, length).slice();
}

function assertWithin(actual, expected, label, tolerance = F32_TOLERANCE) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label}: ${actual} vs ${expected} exceeds ${tolerance}`,
  );
}

function assertArrayWithin(actual, expected, label, tolerance = F32_TOLERANCE) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    assertWithin(actual[i], expected[i], `${label}[${i}]`, tolerance);
  }
}

/**
 * Wrap a real core binding with a synthetic abi-v11 per-step filter-matrix
 * table. Rows are computed in f64 from the real kernel's own filter-step
 * table with the shared JS single-step oracle and stored once as f32 — the
 * same single-rounding math as the Rust `abi-v11` emitter.
 * `rowSpec({ rows, stepCount })` can return `{ rows, count, ptrNull }` to
 * model malformed kernel tables.
 */
function makeAbiV11Core(bytes, { rowSpec = null } = {}) {
  const base = instantiate(bytes);
  const orig = base.exports;
  const memory = base.memory;
  const state = { ready: false, count: 0, ptr: 0, ptrNull: false };

  const reset = () => {
    state.ready = false;
    state.count = 0;
    state.ptr = 0;
    state.ptrNull = false;
  };

  const computeRows = (handle) => {
    const stepCount = orig.air_render_filter_step_count(handle) >>> 0;
    const rows = new Float32Array(stepCount * FILTER_STEP_MATRIX_STRIDE_FLOATS);
    if (stepCount === 0) return rows;
    const stepWords = readF32(
      memory,
      orig.air_render_filter_step_ptr(handle) >>> 0,
      stepCount * FILTER_STEP_STRIDE_FLOATS,
    );
    for (let i = 0; i < stepCount; i += 1) {
      const sb = i * FILTER_STEP_STRIDE_FLOATS;
      const itemIndex = Math.round(stepWords[sb]);
      const stepIndex = Math.round(stepWords[sb + 1]);
      const kind = Math.round(stepWords[sb + 2]);
      const value = stepWords[sb + 3];
      const name = FILTER_KIND_NAME_BY_CODE[kind];
      if (name === undefined) throw new Error(`synthetic abi-v11 wrapper: unknown filter step kind ${kind}`);
      const oracle = stepMatrixOracle(name, value);
      const rb = i * FILTER_STEP_MATRIX_STRIDE_FLOATS;
      rows[rb + FILTER_STEP_MATRIX_OFF.ITEM_INDEX] = itemIndex;
      rows[rb + FILTER_STEP_MATRIX_OFF.STEP_INDEX] = stepIndex;
      for (let k = 0; k < 9; k += 1) rows[rb + FILTER_STEP_MATRIX_OFF.MATRIX + k] = oracle.matrix[k];
      for (let k = 0; k < 3; k += 1) rows[rb + FILTER_STEP_MATRIX_OFF.OFFSET + k] = oracle.offset[k];
    }
    return rows;
  };

  const materialize = (handle) => {
    reset();
    const rows = computeRows(handle);
    const stepCount = Math.floor(rows.length / FILTER_STEP_MATRIX_STRIDE_FLOATS);
    const spec = rowSpec ? rowSpec({ rows, stepCount }) : null;
    const outRows = spec && spec.rows instanceof Float32Array ? spec.rows : rows;
    state.count = spec && spec.count !== undefined
      ? spec.count
      : Math.floor(outRows.length / FILTER_STEP_MATRIX_STRIDE_FLOATS);
    state.ptrNull = Boolean(spec && spec.ptrNull);
    if (outRows.length > 0 && !state.ptrNull) {
      const ptr = orig.air_render_input_ensure_capacity(outRows.length * 4) >>> 0;
      new Float32Array(memory.buffer, ptr, outRows.length).set(outRows);
      state.ptr = ptr;
    }
    state.ready = true;
  };

  const exportsObj = {
    ...orig,
    air_render_build: (handle) => {
      reset();
      return orig.air_render_build(handle);
    },
    air_render_filter_step_matrix_count: (handle) => {
      if (handle === 0) return 0;
      if (!state.ready) materialize(handle);
      return state.count;
    },
    air_render_filter_step_matrix_ptr: (handle) => {
      if (handle === 0) return 0;
      if (!state.ready) materialize(handle);
      return state.ptrNull ? 0 : state.ptr;
    },
    air_render_filter_step_matrix_stride_floats: () => FILTER_STEP_MATRIX_STRIDE_FLOATS,
  };
  return { exports: exportsObj, memory };
}

// ---------------------------------------------------------------------------
// 1. Feature detection
// ---------------------------------------------------------------------------

test('M478 COMP-1a feature detection: synthetic abi-v11 export surface sets filterStepMatrixAvailable; partial surfaces stay off; stride probes fail closed', () => {
  const stepMatrixStubs = {
    air_render_filter_step_matrix_count: () => 0,
    air_render_filter_step_matrix_ptr: () => 0,
    air_render_filter_step_matrix_stride_floats: () => FILTER_STEP_MATRIX_STRIDE_FLOATS,
  };
  const withStepMatrix = (overrides = {}) => createRenderPlanCoreAdapter({
    exports: { ...V4_CORE.exports, ...stepMatrixStubs, ...overrides },
    memory: V4_CORE.memory,
  });

  const complete = withStepMatrix();
  try {
    assert.equal(complete.filterStepMatrixAvailable, true);
    assert.equal(complete.describe().filterStepMatrixAvailable, true);
    assert.ok(Object.isFrozen(complete.describe()));
    // Non-enumerable describe field keeps the exact-spread key set stable.
    assert.equal(Object.prototype.hasOwnProperty.call({ ...complete.describe() }, 'filterStepMatrixAvailable'), false);
  } finally {
    complete.dispose();
  }

  // Every single missing abi-v11 export keeps feature detection off.
  for (const name of RENDER_PLAN_CORE_ABI_V11_EXPORTS) {
    const exportsObj = { ...V4_CORE.exports, ...stepMatrixStubs };
    delete exportsObj[name];
    const adapter = createRenderPlanCoreAdapter({ exports: exportsObj, memory: V4_CORE.memory });
    try {
      assert.equal(adapter.filterStepMatrixAvailable, false, `missing ${name} keeps filterStepMatrixAvailable false`);
      assert.equal(adapter.describe().filterStepMatrixAvailable, false);
    } finally {
      adapter.dispose();
    }
  }

  // Wrong stride fails closed with STRIDE_MISMATCH.
  expectCoreError(
    () => withStepMatrix({ air_render_filter_step_matrix_stride_floats: () => 15 }),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'filterStepMatrixFloats' && err.actual === 15 && err.expected === 16,
  );
  // Throwing stride probe maps to STRIDE_PROBE_FAILED.
  expectCoreError(
    () => withStepMatrix({ air_render_filter_step_matrix_stride_floats: () => { throw new Error('abi-v11 probe boom'); } }),
    RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
    (err) => err.stride === 'filterStepMatrix',
  );
  // Non-function abi-v11 export keeps the surface off (no probe).
  const nonFunction = createRenderPlanCoreAdapter({
    exports: { ...V4_CORE.exports, ...stepMatrixStubs, air_render_filter_step_matrix_ptr: 1 },
    memory: V4_CORE.memory,
  });
  try {
    assert.equal(nonFunction.filterStepMatrixAvailable, false);
  } finally {
    nonFunction.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. Lower cores keep the JS filterMatrixFor fallback
// ---------------------------------------------------------------------------

test('M478 COMP-1a lower cores: dist-v4 / dist-v3 / dist-v2 stay filterStepMatrixAvailable=false and keep the JS re-derive path', () => {
  for (const [label, core] of [['dist-v4', V4_CORE], ['dist-v3', V3_CORE], ['dist-v2', V2_CORE]]) {
    const adapter = createRenderPlanCoreAdapter({ exports: core.exports, memory: core.memory });
    try {
      assert.equal(adapter.filterStepMatrixAvailable, false, `${label}: filterStepMatrixAvailable false`);
      assert.equal(adapter.describe().filterStepMatrixAvailable, false, `${label}: describe filterStepMatrixAvailable false`);
      assert.equal(
        Object.prototype.hasOwnProperty.call({ ...adapter.describe() }, 'filterStepMatrixAvailable'),
        false,
        `${label}: non-enumerable describe field`,
      );
    } finally {
      adapter.dispose();
    }
  }

  // dist-v4 filter scenes keep the exact f64 JS re-derive path for per-step
  // matrices: the descriptor is deep-equal to the JS oracle and no step-matrix
  // rows are read.
  {
    const adapter = createRenderPlanCoreAdapter({ exports: V4_CORE.exports, memory: V4_CORE.memory });
    try {
      const scene = filterScene();
      const jsPlan = buildRenderPlan(scene.input);
      const out = adapter.buildPlan(scene.input);
      assert.equal(out.filterStepMatrixCount, 0, 'no step-matrix rows on lower cores');
      assert.deepEqual(out.filterStepMatrices, [], 'filterStepMatrices empty');
      assert.ok(out.filterStepCount > 0, 'lower cores still emit filter step rows');
      for (const mirror of jsPlan.filters) {
        const jsItem = jsPlan.items[mirror.itemIndex];
        const outItem = out.items[mirror.itemIndex];
        assert.equal(outItem.role, 'filter', `item ${mirror.itemIndex} role`);
        assert.deepEqual(outItem.filterState.steps, jsItem.filterState.steps, `item ${mirror.itemIndex} steps (JS re-derive)`);
        assert.deepEqual(outItem.filterState, jsItem.filterState, `item ${mirror.itemIndex} filterState (JS re-derive)`);
      }
    } finally {
      adapter.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 3. Synthetic abi-v11 core: row decode + JS oracle parity within f32 bound
// ---------------------------------------------------------------------------

test('M478 COMP-1a synthetic abi-v11 core: per-step rows decode into item.filterState.steps and match the JS oracle within the f32 bound', () => {
  const core = makeAbiV11Core(V4_WASM);
  const adapter = createRenderPlanCoreAdapter({ exports: core.exports, memory: core.memory });
  try {
    assert.equal(adapter.filterStepMatrixAvailable, true);
    const scene = filterScene();
    const jsPlan = buildRenderPlan(scene.input);
    const out = adapter.buildPlan(scene.input);
    assert.equal(out.filterStepCount, out.filterStepMatrixCount, 'step-matrix count mirrors step count');
    assert.equal(out.filterStepCount, 16, 'multi 7 + trunc 8 + shadowurl 1 + drop-shadow/blur none');
    for (const row of out.filterStepMatrices) {
      assert.ok(Number.isInteger(row.itemIndex), 'step-matrix row itemIndex integer');
      assert.ok(Number.isInteger(row.stepIndex), 'step-matrix row stepIndex integer');
      assert.equal(row.matrix.length, 9);
      assert.equal(row.offset.length, 3);
      assert.deepEqual(row.reserved, [0, 0]);
    }
    // Rows mirror the filter-step table order / keys.
    for (let i = 0; i < out.filterSteps.length; i += 1) {
      const step = out.filterSteps[i];
      const row = out.filterStepMatrices[i];
      assert.equal(row.itemIndex, step.itemIndex, `row ${i} itemIndex mirrors step row`);
      assert.equal(row.stepIndex, step.stepIndex, `row ${i} stepIndex mirrors step row`);
    }

    for (const mirror of jsPlan.filters) {
      const jsItem = jsPlan.items[mirror.itemIndex];
      const outItem = out.items[mirror.itemIndex];
      assert.equal(outItem.role, 'filter', `item ${mirror.itemIndex} role`);
      const jsState = jsItem.filterState;
      const outState = outItem.filterState;
      // Per-step matrices come from the kernel rows (f32-rounded), within 1e-6.
      assert.equal(outState.steps.length, jsState.steps.length, `item ${mirror.itemIndex} step count`);
      for (let i = 0; i < jsState.steps.length; i += 1) {
        assert.equal(outState.steps[i].name, jsState.steps[i].name, `item ${mirror.itemIndex} step ${i} name`);
        assert.equal(outState.steps[i].value, jsState.steps[i].value, `item ${mirror.itemIndex} step ${i} value`);
        assert.equal(outState.steps[i].alpha, 1, `item ${mirror.itemIndex} step ${i} alpha`);
        assertArrayWithin(outState.steps[i].matrix, jsState.steps[i].matrix, `item ${mirror.itemIndex} step ${i} matrix`);
        assertArrayWithin(outState.steps[i].offset, jsState.steps[i].offset, `item ${mirror.itemIndex} step ${i} offset`);
      }
      // The descriptor's `filter.steps` alias is the same array.
      assert.equal(outItem.filter.steps, outState.steps, `item ${mirror.itemIndex} filter.steps alias`);
      // Other descriptor fields stay exact JS matches (composed matrix is
      // re-derived from the f32 step matrices on a non-abi-v9 base core).
      assert.deepEqual(outState.functions, jsState.functions, `item ${mirror.itemIndex} functions`);
      assert.deepEqual(outState.unsupported, jsState.unsupported, `item ${mirror.itemIndex} unsupported`);
      assert.deepEqual(outState.warnings, jsState.warnings, `item ${mirror.itemIndex} warnings`);
      assert.equal(outState.truncated, jsState.truncated, `item ${mirror.itemIndex} truncated`);
      assert.equal(outState.stepCount, jsState.stepCount, `item ${mirror.itemIndex} stepCount`);
      assert.equal(outState.supported, jsState.supported, `item ${mirror.itemIndex} supported`);
      assertArrayWithin(outState.matrix, jsState.matrix, `item ${mirror.itemIndex} composed matrix`);
      assertArrayWithin(outState.offset, jsState.offset, `item ${mirror.itemIndex} composed offset`);
      assertWithin(outState.alpha, jsState.alpha, `item ${mirror.itemIndex} alpha`);
      assertWithin(outState.blurPx, jsState.blurPx, `item ${mirror.itemIndex} blurPx`);
    }
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Kernel-authored per-step matrix lands verbatim
// ---------------------------------------------------------------------------

test('M478 COMP-1a kernel-authored step matrix: descriptor steps use the kernel row verbatim instead of JS filterMatrixFor', () => {
  const DELTA_M = 0.25;
  const DELTA_O = 0.125;
  const core = makeAbiV11Core(V4_WASM, {
    rowSpec: ({ rows }) => {
      const copy = rows.slice();
      for (let i = 0; i < copy.length; i += FILTER_STEP_MATRIX_STRIDE_FLOATS) {
        copy[i + FILTER_STEP_MATRIX_OFF.MATRIX] = F32(copy[i + FILTER_STEP_MATRIX_OFF.MATRIX] + DELTA_M);
        copy[i + FILTER_STEP_MATRIX_OFF.OFFSET] = F32(copy[i + FILTER_STEP_MATRIX_OFF.OFFSET] + DELTA_O);
      }
      return { rows: copy };
    },
  });
  const adapter = createRenderPlanCoreAdapter({ exports: core.exports, memory: core.memory });
  try {
    const scene = filterScene();
    const jsPlan = buildRenderPlan(scene.input);
    const out = adapter.buildPlan(scene.input);
    const mirror = jsPlan.filters.find((m) => m.nodeId === scene.tree.multi.nodeId);
    const jsItem = jsPlan.items[mirror.itemIndex];
    const outItem = out.items[mirror.itemIndex];
    const rows = out.filterStepMatrices.filter((r) => r.itemIndex === mirror.itemIndex);
    assert.equal(rows.length, jsItem.filterState.steps.length, 'one kernel row per multi-step filter step');

    // Every descriptor step matrix/offset is the kernel row verbatim.
    for (let i = 0; i < rows.length; i += 1) {
      const step = outItem.filterState.steps[i];
      assert.deepEqual(step.matrix, rows[i].matrix, `step ${i} matrix is the kernel row`);
      assert.deepEqual(step.offset, rows[i].offset, `step ${i} offset is the kernel row`);
      assertWithin(step.matrix[0], F32(jsItem.filterState.steps[i].matrix[0] + DELTA_M), `step ${i} matrix[0] delta`);
      assertWithin(step.offset[0], F32(jsItem.filterState.steps[i].offset[0] + DELTA_O), `step ${i} offset[0] delta`);
      assert.ok(
        Math.abs(step.matrix[0] - jsItem.filterState.steps[i].matrix[0]) > 0.1,
        `step ${i} matrix is not the JS re-derived matrix`,
      );
    }
    assert.equal(outItem.filter.steps, outItem.filterState.steps, 'filter.steps alias uses the same steps');
    // Names / values / alpha stay exact JS matches.
    for (let i = 0; i < rows.length; i += 1) {
      assert.equal(outItem.filterState.steps[i].name, jsItem.filterState.steps[i].name, `step ${i} name`);
      assert.equal(outItem.filterState.steps[i].value, jsItem.filterState.steps[i].value, `step ${i} value`);
      assert.equal(outItem.filterState.steps[i].alpha, 1, `step ${i} alpha`);
    }
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Malformed per-step filter-matrix tables fail closed
// ---------------------------------------------------------------------------

test('M478 COMP-1a malformed per-step filter-matrix tables fail closed', () => {
  const scene = filterScene();
  const buildWith = (rowSpec) => {
    const core = makeAbiV11Core(V4_WASM, { rowSpec });
    const adapter = createRenderPlanCoreAdapter({ exports: core.exports, memory: core.memory });
    try {
      return adapter.buildPlan(scene.input);
    } finally {
      adapter.dispose();
    }
  };

  // Row count mismatch (kernel reports one extra row).
  expectCoreError(
    () => buildWith(({ rows, stepCount }) => ({ rows: rows.slice(), count: stepCount + 1 })),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterStepMatrices' && err.stepCount === 16,
  );
  // Zero rows while filter steps exist.
  expectCoreError(
    () => buildWith(() => ({ rows: new Float32Array(0), count: 0 })),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterStepMatrices' && err.matrixCount === 0 && err.stepCount === 16,
  );
  // itemIndex disagreement with the filter-step row.
  expectCoreError(
    () => buildWith(({ rows }) => {
      const copy = rows.slice();
      copy[0] = 77;
      return { rows: copy };
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'filterStepMatrices' && err.itemIndex === 77,
  );
  // stepIndex disagreement with the filter-step row.
  expectCoreError(
    () => buildWith(({ rows }) => {
      const copy = rows.slice();
      copy[FILTER_STEP_MATRIX_OFF.STEP_INDEX] = 5;
      return { rows: copy };
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'filterStepMatrices' && err.stepIndex === 5,
  );
  // Non-zero reserved word.
  expectCoreError(
    () => buildWith(({ rows }) => {
      const copy = rows.slice();
      copy[FILTER_STEP_MATRIX_OFF.RESERVED] = 1;
      return { rows: copy };
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterStepMatrices',
  );
  expectCoreError(
    () => buildWith(({ rows }) => {
      const copy = rows.slice();
      copy[FILTER_STEP_MATRIX_OFF.RESERVED + 1] = 1;
      return { rows: copy };
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterStepMatrices',
  );
  // Non-finite matrix entry.
  expectCoreError(
    () => buildWith(({ rows }) => {
      const copy = rows.slice();
      copy[FILTER_STEP_MATRIX_OFF.MATRIX] = Number.NaN;
      return { rows: copy };
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterStepMatrices',
  );
  // Non-finite offset entry.
  expectCoreError(
    () => buildWith(({ rows }) => {
      const copy = rows.slice();
      copy[FILTER_STEP_MATRIX_OFF.OFFSET] = Number.POSITIVE_INFINITY;
      return { rows: copy };
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterStepMatrices',
  );
  // Null pointer with a non-zero row count.
  expectCoreError(
    () => buildWith(({ rows }) => ({ rows: rows.slice(), ptrNull: true })),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'filterStepMatrices',
  );
});

// ---------------------------------------------------------------------------
// 6. Optional standalone abi-v11 kernel wasm behind synthetic Core ABI 4 probes
// ---------------------------------------------------------------------------

test('M478 COMP-1a standalone abi-v11 kernel: synthetic Core ABI 4 probes detect filterStepMatrix and rows match JS within 1e-6', { skip: ABI_V11_SKIP }, () => {
  const core = instantiate(new Uint8Array(readFileSync(ABI_V11_WASM_PATH)));
  const adapter = createRenderPlanCoreAdapter({
    exports: {
      ...core.exports,
      air_core_abi_version: () => 4,
      air_core_capabilities: () => 0x7ffe,
    },
    memory: core.memory,
  });
  try {
    assert.equal(adapter.coreAbiVersion, 4);
    assert.equal(adapter.s2eAvailable, true);
    assert.equal(adapter.filterStepMatrixAvailable, true);
    assert.equal(adapter.describe().filterStepMatrixAvailable, true);
    // Real kernel stride probe reports 16 f32 words.
    assert.equal(adapter.exports.air_render_filter_step_matrix_stride_floats(), FILTER_STEP_MATRIX_STRIDE_FLOATS);

    const scene = filterScene();
    const jsPlan = buildRenderPlan(scene.input);
    const out = adapter.buildPlan(scene.input);
    assert.equal(out.filterStepCount, out.filterStepMatrixCount, 'step-matrix count == step count');
    assert.equal(out.filterStepCount, 16, 'sixteen colour filter steps');
    assert.equal(out.filterStepMatrixCount, 16, 'sixteen per-step matrix rows');

    // Rows mirror the step table and match the single-step JS oracle <= 1e-6.
    for (let i = 0; i < out.filterSteps.length; i += 1) {
      const step = out.filterSteps[i];
      const row = out.filterStepMatrices[i];
      assert.equal(row.itemIndex, step.itemIndex, `row ${i} itemIndex`);
      assert.equal(row.stepIndex, step.stepIndex, `row ${i} stepIndex`);
      assert.deepEqual(row.reserved, [0, 0], `row ${i} reserved`);
      const name = FILTER_KIND_NAME_BY_CODE[step.kind];
      assert.ok(name, `row ${i} known step kind ${step.kind}`);
      const oracle = stepMatrixOracle(name, step.value);
      assertArrayWithin(row.matrix, oracle.matrix, `row ${i} (${name}) matrix`);
      assertArrayWithin(row.offset, oracle.offset, `row ${i} (${name}) offset`);
    }

    // Descriptor steps mirror the JS oracle <= 1e-6; other descriptor fields
    // stay exact matches.
    for (const mirror of jsPlan.filters) {
      const jsItem = jsPlan.items[mirror.itemIndex];
      const outItem = out.items[mirror.itemIndex];
      assert.equal(outItem.role, 'filter', `item ${mirror.itemIndex} role`);
      const jsState = jsItem.filterState;
      const outState = outItem.filterState;
      assert.equal(outState.steps.length, jsState.steps.length, `item ${mirror.itemIndex} step count`);
      for (let i = 0; i < jsState.steps.length; i += 1) {
        assert.equal(outState.steps[i].name, jsState.steps[i].name, `item ${mirror.itemIndex} step ${i} name`);
        assert.equal(outState.steps[i].value, jsState.steps[i].value, `item ${mirror.itemIndex} step ${i} value`);
        assertArrayWithin(outState.steps[i].matrix, jsState.steps[i].matrix, `item ${mirror.itemIndex} step ${i} matrix`);
        assertArrayWithin(outState.steps[i].offset, jsState.steps[i].offset, `item ${mirror.itemIndex} step ${i} offset`);
      }
      assert.deepEqual(outState.functions, jsState.functions, `item ${mirror.itemIndex} functions`);
      assert.deepEqual(outState.unsupported, jsState.unsupported, `item ${mirror.itemIndex} unsupported`);
      assert.equal(outState.truncated, jsState.truncated, `item ${mirror.itemIndex} truncated`);
      assertArrayWithin(outState.matrix, jsState.matrix, `item ${mirror.itemIndex} composed matrix`);
      assertArrayWithin(outState.offset, jsState.offset, `item ${mirror.itemIndex} composed offset`);
    }

    // Session hygiene: a second build without filters clears the table.
    const plain = buildScene({
      rules: [{ selector: '.plain', declarations: { 'background-color': 'rgb(1, 2, 3)' } }],
      build: (root, boxes) => ({ plain: addEl(root, boxes, 'div', 'plain', [0, 0, 20, 20]) }),
    });
    const plainOut = adapter.buildPlan(plain.input);
    assert.equal(plainOut.filterStepCount, 0, 'second build has no filter steps');
    assert.equal(plainOut.filterStepMatrixCount, 0, 'stale step-matrix rows cleared on the next build');
    assert.deepEqual(plainOut.filterStepMatrices, [], 'empty filterStepMatrices on the next build');
  } finally {
    adapter.dispose();
  }
});
