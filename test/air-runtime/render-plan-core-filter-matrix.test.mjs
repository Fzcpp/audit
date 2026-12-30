// M431 COMP-1 phase 2: render-plan core adapter consumption of the kernel
// abi-v9 composed filter-matrix table (kernel Cargo feature `abi-v9`, export
// feature-detection).
//
// Covers:
//   - feature detection: the 3 abi-v9 exports
//     (`air_render_filter_matrix_count` / `_ptr` / `_stride_floats` = 20 f32);
//     partial surfaces keep `filterMatrixAvailable` false; stride mismatch /
//     throwing probes fail closed with STRIDE_MISMATCH / STRIDE_PROBE_FAILED;
//     `describe().filterMatrixAvailable` stays a non-enumerable own property;
//   - lower cores (dist-v4 / dist-v3 / dist-v2) stay
//     `filterMatrixAvailable: false` and keep the JS `filterMatrixFor` /
//     `composeFilterMatrices` re-derive path byte-identical to the JS oracle;
//     committed dist-v5 carries the abi-v9 exports (M439) and reads the
//     kernel matrix table;
//   - synthetic abi-v9 core (dist-v4 core + composed 20-f32 rows built from
//     its own filter-state / step tables): rows decode into `out.filterMatrices`
//     (itemIndex / matrix 9 / offset 3 / alpha / blurPx / flags / reserved x4),
//     `item.filterState` matrices / offsets / alpha / blurPx come from the
//     kernel rows within the documented f32 bound (`<= 2^-24` relative,
//     asserted `<= 1e-6` absolute) while steps / functions / unsupported /
//     warnings / flag-derived fields still match the JS oracle exactly;
//   - kernel-authored matrix proof: a synthetic kernel row that differs from
//     the JS composition lands verbatim in `item.filterState` (the adapter
//     does not re-derive), while the descriptor `steps[].matrix` stays on the
//     shared JS `filterMatrixFor` and `normalizeGroupFilter` (filter-exec)
//     consumes those descriptor step matrices directly;
//   - malformed filter-matrix tables fail closed (count mismatch, itemIndex
//     mismatch, alpha / blurPx / flags disagreement, non-zero reserved word,
//     non-finite matrix entry, null pointer with non-zero count);
//   - optional standalone abi-v9 kernel wasm (`out/abi-v9/...`, skips when
//     absent) behind synthetic Core ABI 4 probes: real kernel rows match the
//     JS composition and the JS `item.filterState` within 1e-6.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { buildElementFilterState, buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import {
  FILTER_KIND_NAME_BY_CODE,
  FILTER_MATRIX_OFF,
  FILTER_MATRIX_STRIDE_FLOATS,
  FILTER_STATE_STRIDE_FLOATS,
  FILTER_STEP_STRIDE_FLOATS,
  RENDER_PLAN_CORE_ABI_V9_EXPORTS,
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
// NOTE: air-composite is deliberately not imported here —
// test/air-runtime/source-scan.test.mjs pins this directory's imports to
// contracts/runtime/style/assembly. The JS composition oracle is the
// runtime's exported `buildElementFilterState` (the same f64
// `filterMatrixFor` / `composeFilterMatrices` math the kernel mirrors).

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)));
const V4_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v4/audit_core.wasm', import.meta.url)));
const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const V2_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url)));
const ABI_V9_WASM_PATH = process.env.AUDIT_RENDER_ABI_V9_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v9', 'audit_render_plan_kernel.wasm');
const ABI_V9_SKIP = existsSync(ABI_V9_WASM_PATH)
  ? false
  : `abi-v9 render kernel wasm not built at ${ABI_V9_WASM_PATH} (cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v9 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, copy to out/abi-v9/audit_render_plan_kernel.wasm)`;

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

const V5_CORE = instantiate(V5_WASM);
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
// Resolver-backed scene fixtures (same staging contract as the runtime)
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

// A filter scene exercising every descriptor shape the abi-v9 row can carry:
// a multi-step colour chain, an opacity-only chain, a blur-only chain, a
// truncated 9-step chain with an opacity fold past truncation, and a
// drop-shadow + url chain (unsupported functions, one colour step).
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
// Synthetic abi-v9 surface on top of a real core
// ---------------------------------------------------------------------------

function readF32(memory, ptr, length) {
  if (ptr === 0 || length <= 0) return new Float32Array(0);
  return new Float32Array(memory.buffer, ptr, length).slice();
}

const IDENTITY_MATRIX = Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]);

// Compose a kernel step-row chain through the runtime's exported JS oracle
// (`buildElementFilterState`, which routes through `filterMatrixFor` /
// `composeFilterMatrices`). An empty / identity-only step list composes to
// the identity matrix + zero offset (matching the abi-v9 Rust emitter).
function composeStepChain(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { matrix: [...IDENTITY_MATRIX], offset: [0, 0, 0] };
  }
  const state = buildElementFilterState(steps.map((step) => ({ type: step.name, value: step.value })));
  if (!state) return { matrix: [...IDENTITY_MATRIX], offset: [0, 0, 0] };
  return { matrix: state.matrix.slice(), offset: state.offset.slice() };
}

/**
 * Wrap a real core binding (dist-v4) with a synthetic abi-v9 filter-matrix
 * table. Rows are composed in f64 from the real kernel's own filter-state /
 * filter-step tables with the shared JS `filterMatrixFor` /
 * `composeFilterMatrices` and stored once as f32 — the same single-rounding
 * math as the Rust `abi-v9` emitter. `rowSpec({ rows, stateCount })` can
 * return `{ rows, count, ptrNull }` to model malformed kernel tables.
 */
function makeAbiV9Core(bytes, { rowSpec = null } = {}) {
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
    const stateCount = orig.air_render_filter_state_count(handle) >>> 0;
    const rows = new Float32Array(stateCount * FILTER_MATRIX_STRIDE_FLOATS);
    if (stateCount === 0) return rows;
    const stateWords = readF32(memory, orig.air_render_filter_state_ptr(handle) >>> 0, stateCount * FILTER_STATE_STRIDE_FLOATS);
    const stepCount = orig.air_render_filter_step_count(handle) >>> 0;
    const stepWords = stepCount > 0
      ? readF32(memory, orig.air_render_filter_step_ptr(handle) >>> 0, stepCount * FILTER_STEP_STRIDE_FLOATS)
      : new Float32Array(0);
    const stepsByItem = new Map();
    for (let i = 0; i < stepCount; i += 1) {
      const base4 = i * FILTER_STEP_STRIDE_FLOATS;
      const itemIndex = Math.round(stepWords[base4]);
      const step = {
        stepIndex: Math.round(stepWords[base4 + 1]),
        kind: Math.round(stepWords[base4 + 2]),
        value: stepWords[base4 + 3],
      };
      const list = stepsByItem.get(itemIndex);
      if (list) list.push(step);
      else stepsByItem.set(itemIndex, [step]);
    }
    for (let s = 0; s < stateCount; s += 1) {
      const sb = s * FILTER_STATE_STRIDE_FLOATS;
      const itemIndex = Math.round(stateWords[sb]);
      const steps = (stepsByItem.get(itemIndex) || [])
        .slice()
        .sort((a, b) => a.stepIndex - b.stepIndex)
        .map((row) => {
          const name = FILTER_KIND_NAME_BY_CODE[row.kind];
          if (name === undefined) throw new Error(`synthetic abi-v9 wrapper: unknown filter step kind ${row.kind}`);
          return { name, value: row.value };
        });
      const composed = composeStepChain(steps);
      const rb = s * FILTER_MATRIX_STRIDE_FLOATS;
      rows[rb + FILTER_MATRIX_OFF.ITEM_INDEX] = itemIndex;
      for (let k = 0; k < 9; k += 1) rows[rb + FILTER_MATRIX_OFF.MATRIX + k] = composed.matrix[k];
      for (let k = 0; k < 3; k += 1) rows[rb + FILTER_MATRIX_OFF.OFFSET + k] = composed.offset[k];
      rows[rb + FILTER_MATRIX_OFF.ALPHA] = stateWords[sb + 4];
      rows[rb + FILTER_MATRIX_OFF.BLUR_PX] = stateWords[sb + 3];
      rows[rb + FILTER_MATRIX_OFF.FLAGS] = stateWords[sb + 5];
    }
    return rows;
  };

  const materialize = (handle) => {
    reset();
    const rows = computeRows(handle);
    const stateCount = Math.floor(rows.length / FILTER_MATRIX_STRIDE_FLOATS);
    const spec = rowSpec ? rowSpec({ rows, stateCount }) : null;
    const outRows = spec && spec.rows instanceof Float32Array ? spec.rows : rows;
    state.count = spec && spec.count !== undefined ? spec.count : Math.floor(outRows.length / FILTER_MATRIX_STRIDE_FLOATS);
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
    air_render_filter_matrix_count: (handle) => {
      if (handle === 0) return 0;
      if (!state.ready) materialize(handle);
      return state.count;
    },
    air_render_filter_matrix_ptr: (handle) => {
      if (handle === 0) return 0;
      if (!state.ready) materialize(handle);
      return state.ptrNull ? 0 : state.ptr;
    },
    air_render_filter_matrix_stride_floats: () => FILTER_MATRIX_STRIDE_FLOATS,
  };
  return { exports: exportsObj, memory };
}

function makeAdapter(core) {
  return createRenderPlanCoreAdapter({ exports: core.exports, memory: core.memory });
}

// ---------------------------------------------------------------------------
// Oracle helpers
// ---------------------------------------------------------------------------

const KERNEL_AUTHORED_KEYS = new Set(['matrix', 'offset', 'colorMatrix', 'colorOffset', 'alpha', 'filterAlpha', 'blurPx']);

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

function assertDescriptorMatchesJs(kernelDesc, jsDesc, label) {
  assert.deepEqual(Object.keys(kernelDesc).sort(), Object.keys(jsDesc).sort(), `${label}: descriptor keys`);
  for (const key of Object.keys(jsDesc)) {
    if (KERNEL_AUTHORED_KEYS.has(key)) continue;
    assert.deepEqual(kernelDesc[key], jsDesc[key], `${label}: filterState.${key}`);
  }
  for (const key of ['matrix', 'offset', 'colorMatrix', 'colorOffset']) {
    assertArrayWithin(kernelDesc[key], jsDesc[key], `${label}: filterState.${key}`);
  }
  assertWithin(kernelDesc.alpha, jsDesc.alpha, `${label}: filterState.alpha`);
  assertWithin(kernelDesc.filterAlpha, jsDesc.filterAlpha, `${label}: filterState.filterAlpha`);
  assertWithin(kernelDesc.blurPx, jsDesc.blurPx, `${label}: filterState.blurPx`);
}

// Compose the expected f32 matrix/offset from the decoded kernel step rows
// (mirrors the abi-v9 Rust test: parity against the JS composition over the
// kernel step rows).
function expectedCompositionFromStepRows(stepRows) {
  const steps = stepRows
    .slice()
    .sort((a, b) => a.stepIndex - b.stepIndex)
    .map((row) => ({ name: FILTER_KIND_NAME_BY_CODE[row.kind], value: row.value }));
  return composeStepChain(steps);
}

function assertMatrixRowsMatchStatesAndSteps(out, label) {
  assert.equal(out.filterMatrices.length, out.filterStateCount, `${label}: matrix row count`);
  assert.equal(out.filterMatrixCount, out.filterStateCount, `${label}: matrix count field`);
  for (let i = 0; i < out.filterStates.length; i += 1) {
    const state = out.filterStates[i];
    const row = out.filterMatrices[i];
    assert.equal(row.itemIndex, state.itemIndex, `${label}: row ${i} itemIndex mirrors state`);
    assert.equal(row.flags, state.flags, `${label}: row ${i} flags mirrors state`);
    assert.equal(row.alpha, state.alpha, `${label}: row ${i} alpha mirrors state`);
    assert.equal(row.blurPx, state.blurPx, `${label}: row ${i} blurPx mirrors state`);
    assert.deepEqual(row.reserved, [0, 0, 0, 0], `${label}: row ${i} reserved words zero`);
    const stepRows = out.filterSteps.filter((step) => step.itemIndex === state.itemIndex);
    const expected = expectedCompositionFromStepRows(stepRows);
    assertArrayWithin(row.matrix, expected.matrix, `${label}: row ${i} matrix vs step composition`);
    assertArrayWithin(row.offset, expected.offset, `${label}: row ${i} offset vs step composition`);
    const item = out.items[state.itemIndex];
    assert.deepEqual(item.filterState.matrix, row.matrix, `${label}: item ${i} filterState.matrix is the kernel row`);
    assert.deepEqual(item.filterState.offset, row.offset, `${label}: item ${i} filterState.offset is the kernel row`);
    assert.deepEqual(item.filterState.colorMatrix, row.matrix, `${label}: item ${i} colorMatrix alias`);
    assert.deepEqual(item.filterState.colorOffset, row.offset, `${label}: item ${i} colorOffset alias`);
    assert.equal(item.filterState.alpha, row.alpha, `${label}: item ${i} alpha from kernel row`);
    assert.equal(item.filterState.filterAlpha, row.alpha, `${label}: item ${i} filterAlpha from kernel row`);
    assert.equal(item.filterState.blurPx, row.blurPx, `${label}: item ${i} blurPx from kernel row`);
  }
}

// ---------------------------------------------------------------------------
// 1. Feature detection
// ---------------------------------------------------------------------------

test('M431 COMP-1 feature detection: synthetic abi-v9 export surface sets filterMatrixAvailable; partial surfaces stay off; stride probes fail closed', () => {
  const matrixStubs = {
    air_render_filter_matrix_count: () => 0,
    air_render_filter_matrix_ptr: () => 0,
    air_render_filter_matrix_stride_floats: () => FILTER_MATRIX_STRIDE_FLOATS,
  };
  const withMatrix = (overrides = {}) => createRenderPlanCoreAdapter({
    exports: { ...V4_CORE.exports, ...matrixStubs, ...overrides },
    memory: V4_CORE.memory,
  });

  const complete = withMatrix();
  try {
    assert.equal(complete.filterMatrixAvailable, true);
    assert.equal(complete.describe().filterMatrixAvailable, true);
    assert.ok(Object.isFrozen(complete.describe()));
    // Non-enumerable describe field keeps the exact-spread key set stable.
    assert.equal(Object.prototype.hasOwnProperty.call({ ...complete.describe() }, 'filterMatrixAvailable'), false);
  } finally {
    complete.dispose();
  }

  // Every single missing abi-v9 export keeps feature detection off.
  for (const name of RENDER_PLAN_CORE_ABI_V9_EXPORTS) {
    const exportsObj = { ...V4_CORE.exports, ...matrixStubs };
    delete exportsObj[name];
    const adapter = createRenderPlanCoreAdapter({ exports: exportsObj, memory: V4_CORE.memory });
    try {
      assert.equal(adapter.filterMatrixAvailable, false, `missing ${name} keeps filterMatrixAvailable false`);
      assert.equal(adapter.describe().filterMatrixAvailable, false);
    } finally {
      adapter.dispose();
    }
  }

  // Wrong stride fails closed with STRIDE_MISMATCH.
  expectCoreError(
    () => withMatrix({ air_render_filter_matrix_stride_floats: () => 19 }),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'filterMatrixFloats' && err.actual === 19 && err.expected === 20,
  );
  // Throwing stride probe maps to STRIDE_PROBE_FAILED.
  expectCoreError(
    () => withMatrix({ air_render_filter_matrix_stride_floats: () => { throw new Error('abi-v9 probe boom'); } }),
    RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
    (err) => err.stride === 'filterMatrix',
  );
  // Non-function abi-v9 export keeps the surface off (no probe).
  const nonFunction = createRenderPlanCoreAdapter({
    exports: { ...V4_CORE.exports, ...matrixStubs, air_render_filter_matrix_ptr: 1 },
    memory: V4_CORE.memory,
  });
  try {
    assert.equal(nonFunction.filterMatrixAvailable, false);
  } finally {
    nonFunction.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. Lower cores keep the JS re-derive fallback
// ---------------------------------------------------------------------------

test('M431 COMP-1 lower cores: dist-v4 / dist-v3 / dist-v2 stay filterMatrixAvailable=false and keep the JS re-derive path', () => {
  for (const [label, core] of [['dist-v4', V4_CORE], ['dist-v3', V3_CORE], ['dist-v2', V2_CORE]]) {
    const adapter = createRenderPlanCoreAdapter({ exports: core.exports, memory: core.memory });
    try {
      assert.equal(adapter.filterMatrixAvailable, false, `${label}: filterMatrixAvailable false`);
      assert.equal(adapter.describe().filterMatrixAvailable, false, `${label}: describe filterMatrixAvailable false`);
      assert.equal(
        Object.prototype.hasOwnProperty.call({ ...adapter.describe() }, 'filterMatrixAvailable'),
        false,
        `${label}: non-enumerable describe field`,
      );
      // Only the abi-v4+ cores expose the S2e filter tables; dist-v3 / dist-v2
      // lack them entirely and stay on the non-S2e fallback.
      assert.equal(adapter.s2eAvailable, label === 'dist-v4', `${label}: s2e export presence`);
    } finally {
      adapter.dispose();
    }
  }

  // M444: committed dist-v5 carries the abi-v9 exports (M439 aggregation) and
  // binds as Core ABI 5 / caps 0x3fffffe with filterMatrixAvailable true.
  {
    const adapter = createRenderPlanCoreAdapter({ exports: V5_CORE.exports, memory: V5_CORE.memory });
    try {
      assert.equal(adapter.coreAbiVersion, 5);
      assert.equal(adapter.capabilities, 0x3fffffe);
      assert.equal(adapter.filterMatrixAvailable, true, 'dist-v5: filterMatrixAvailable true');
      assert.equal(adapter.describe().filterMatrixAvailable, true, 'dist-v5: describe filterMatrixAvailable true');
      assert.equal(adapter.s2eAvailable, true, 'dist-v5: s2e export presence');
    } finally {
      adapter.dispose();
    }
  }

  // dist-v4 filter scenes keep the exact f64 JS re-derive path: the
  // descriptor is deep-equal to the JS oracle and no matrix rows are read.
  for (const [label, core] of [['dist-v4', V4_CORE]]) {
    const adapter = createRenderPlanCoreAdapter({ exports: core.exports, memory: core.memory });
    try {
      const scene = filterScene();
      const jsPlan = buildRenderPlan(scene.input);
      const out = adapter.buildPlan(scene.input);
      assert.equal(out.filterMatrixCount, 0, `${label}: no matrix rows on lower cores`);
      assert.deepEqual(out.filterMatrices, [], `${label}: filterMatrices empty`);
      assert.equal(out.filterStateCount, jsPlan.filters.length, `${label}: filter state count`);
      for (const mirror of jsPlan.filters) {
        const jsItem = jsPlan.items[mirror.itemIndex];
        const outItem = out.items[mirror.itemIndex];
        assert.equal(outItem.role, 'filter', `${label}: item ${mirror.itemIndex} role`);
        assert.deepEqual(outItem.filterState, jsItem.filterState, `${label}: item ${mirror.itemIndex} filterState (JS re-derive)`);
      }
    } finally {
      adapter.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 3. Synthetic abi-v9 core: row decode + JS oracle parity within f32 bound
// ---------------------------------------------------------------------------

test('M431 COMP-1 synthetic abi-v9 core: matrix rows decode into item.filterState and match the JS oracle within the f32 bound', () => {
  const core = makeAbiV9Core(V4_WASM);
  const adapter = createRenderPlanCoreAdapter({ exports: core.exports, memory: core.memory });
  try {
    assert.equal(adapter.filterMatrixAvailable, true);
    const scene = filterScene();
    const jsPlan = buildRenderPlan(scene.input);
    const out = adapter.buildPlan(scene.input);
    assert.equal(out.filterStateCount, jsPlan.filters.length, 'filter state count matches JS plan');
    assert.equal(out.filterStateCount, 5, 'multi + opacityonly + bluronly + trunc + shadowurl emit filter states');
    assertMatrixRowsMatchStatesAndSteps(out, 'synthetic abi-v9');

    for (const mirror of jsPlan.filters) {
      const jsItem = jsPlan.items[mirror.itemIndex];
      const outItem = out.items[mirror.itemIndex];
      assert.equal(outItem.role, 'filter', `item ${mirror.itemIndex} role`);
      assertDescriptorMatchesJs(outItem.filterState, jsItem.filterState, `item ${mirror.itemIndex}`);
      assert.equal(outItem.filter.state, outItem.filterState, `item ${mirror.itemIndex} filter alias state`);
      assert.equal(outItem.filter.alpha, outItem.filterState.alpha, `item ${mirror.itemIndex} filter alias alpha`);
      assert.equal(outItem.filter.blurPx, outItem.filterState.blurPx, `item ${mirror.itemIndex} filter alias blurPx`);
      assert.deepEqual(outItem.filter.steps, outItem.filterState.steps, `item ${mirror.itemIndex} filter alias steps`);
    }

    // Specific descriptor shapes: truncation folds opacity past the 8-step cap,
    // blur-only keeps the identity matrix with blurPx from the kernel row,
    // drop-shadow + url stay unsupported with the colour step preserved.
    const truncItem = out.items[out.plan.filters.find((m) => m.nodeId === scene.tree.trunc.nodeId).itemIndex];
    assert.equal(truncItem.filterState.truncated, true);
    assert.equal(truncItem.filterState.stepCount, 8);
    assert.deepEqual(truncItem.filterState.unsupported, ['chain>8']);
    assertWithin(truncItem.filterState.alpha, 0.5, 'trunc opacity fold alpha');
    const blurItem = out.items[out.plan.filters.find((m) => m.nodeId === scene.tree.bluronly.nodeId).itemIndex];
    assert.deepEqual(blurItem.filterState.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 'blur-only identity matrix');
    assertWithin(blurItem.filterState.blurPx, 2.5, 'blur-only blurPx');
    assert.equal(blurItem.filterState.steps.length, 0, 'blur-only has no colour steps');
    const shadowItem = out.items[out.plan.filters.find((m) => m.nodeId === scene.tree.shadowurl.nodeId).itemIndex];
    assert.deepEqual(shadowItem.filterState.unsupported, ['drop-shadow', 'url']);
    assert.equal(shadowItem.filterState.steps.length, 1, 'drop-shadow + url keeps the brightness step');
    assert.equal(shadowItem.filterState.steps[0].name, 'brightness');
    assert.deepEqual(shadowItem.filterState.functions.map((fn) => fn.name), ['drop-shadow', 'brightness', 'url']);
    assert.equal(shadowItem.filterState.functions[2].value, '#f');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Kernel-authored matrix + filter-exec step consumption
// ---------------------------------------------------------------------------

test('M431 COMP-1 kernel-authored matrix: descriptor uses the kernel row verbatim while filter-exec consumes descriptor step matrices', () => {
  const DELTA_M = 0.25;
  const DELTA_O = 0.125;
  const core = makeAbiV9Core(V4_WASM, {
    rowSpec: ({ rows }) => {
      const copy = rows.slice();
      for (let i = 0; i < copy.length; i += FILTER_MATRIX_STRIDE_FLOATS) {
        copy[i + FILTER_MATRIX_OFF.MATRIX] = F32(copy[i + FILTER_MATRIX_OFF.MATRIX] + DELTA_M);
        copy[i + FILTER_MATRIX_OFF.OFFSET] = F32(copy[i + FILTER_MATRIX_OFF.OFFSET] + DELTA_O);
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
    const row = out.filterMatrices.find((r) => r.itemIndex === mirror.itemIndex);
    assert.ok(row, 'decoded matrix row for the multi-step filter');

    // The kernel-authored matrix/offset land verbatim in the descriptor.
    assert.deepEqual(outItem.filterState.matrix, row.matrix, 'descriptor matrix is the kernel row');
    assert.deepEqual(outItem.filterState.offset, row.offset, 'descriptor offset is the kernel row');
    assertWithin(outItem.filterState.matrix[0], F32(jsItem.filterState.matrix[0] + DELTA_M), 'kernel matrix m00 delta');
    assertWithin(outItem.filterState.offset[0], F32(jsItem.filterState.offset[0] + DELTA_O), 'kernel offset o0 delta');
    assert.ok(
      Math.abs(outItem.filterState.matrix[0] - jsItem.filterState.matrix[0]) > 0.1,
      'descriptor matrix is not the JS re-derived matrix',
    );

    // Per-step matrices stay on the shared JS filterMatrixFor and match the
    // JS oracle exactly; the descriptor keeps the stepwise `steps` array the
    // composite filter-exec consumes directly (per-step matrices / offsets).
    assert.deepEqual(outItem.filterState.steps, jsItem.filterState.steps, 'steps stay JS filterMatrixFor');
    assert.equal(outItem.filterState.stepCount, jsItem.filterState.stepCount);
    assert.equal(outItem.filterState.clampEachStep, true, 'stepwise clamp contract stays intact');
    assert.equal(outItem.filterState.steps.length, outItem.filterState.stepCount, 'steps length matches stepCount');
    for (let i = 0; i < outItem.filterState.steps.length; i += 1) {
      const step = outItem.filterState.steps[i];
      assert.equal(step.alpha, 1, `descriptor step ${i} alpha`);
      assert.equal(step.matrix.length, 9, `descriptor step ${i} matrix length`);
      assert.equal(step.offset.length, 3, `descriptor step ${i} offset length`);
      assert.deepEqual(step.matrix, jsItem.filterState.steps[i].matrix, `descriptor step ${i} matrix is JS filterMatrixFor`);
      assert.deepEqual(step.offset, jsItem.filterState.steps[i].offset, `descriptor step ${i} offset is JS filterMatrixFor`);
    }
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Malformed filter-matrix tables fail closed
// ---------------------------------------------------------------------------

test('M431 COMP-1 malformed filter-matrix tables fail closed', () => {
  const scene = filterScene();
  const buildWith = (rowSpec) => {
    const core = makeAbiV9Core(V4_WASM, { rowSpec });
    const adapter = createRenderPlanCoreAdapter({ exports: core.exports, memory: core.memory });
    try {
      return adapter.buildPlan(scene.input);
    } finally {
      adapter.dispose();
    }
  };

  // Row count mismatch (kernel reports one extra row).
  expectCoreError(
    () => buildWith(({ rows, stateCount }) => ({ rows: rows.slice(), count: stateCount + 1 })),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterMatrices' && err.stateCount === 5,
  );
  // Zero rows while filter states exist.
  expectCoreError(
    () => buildWith(() => ({ rows: new Float32Array(0), count: 0 })),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterMatrices' && err.matrixCount === 0 && err.stateCount === 5,
  );
  // itemIndex disagreement with the filter-state row.
  expectCoreError(
    () => buildWith(({ rows }) => {
      const copy = rows.slice();
      copy[0] = 77;
      return { rows: copy };
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'filterMatrices' && err.itemIndex === 77,
  );
  // flags disagreement.
  expectCoreError(
    () => buildWith(({ rows }) => {
      const copy = rows.slice();
      copy[FILTER_MATRIX_OFF.FLAGS] = copy[FILTER_MATRIX_OFF.FLAGS] + 1;
      return { rows: copy };
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterMatrices',
  );
  // alpha disagreement.
  expectCoreError(
    () => buildWith(({ rows }) => {
      const copy = rows.slice();
      copy[FILTER_MATRIX_OFF.ALPHA] = F32(copy[FILTER_MATRIX_OFF.ALPHA] * 0.5);
      return { rows: copy };
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterMatrices',
  );
  // blurPx disagreement.
  expectCoreError(
    () => buildWith(({ rows }) => {
      const copy = rows.slice();
      copy[FILTER_MATRIX_OFF.BLUR_PX] = copy[FILTER_MATRIX_OFF.BLUR_PX] + 1;
      return { rows: copy };
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterMatrices',
  );
  // Non-zero reserved word.
  expectCoreError(
    () => buildWith(({ rows }) => {
      const copy = rows.slice();
      copy[FILTER_MATRIX_OFF.RESERVED] = 1;
      return { rows: copy };
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterMatrices',
  );
  // Non-finite matrix entry.
  expectCoreError(
    () => buildWith(({ rows }) => {
      const copy = rows.slice();
      copy[FILTER_MATRIX_OFF.MATRIX] = Number.NaN;
      return { rows: copy };
    }),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
    (err) => err.label === 'filterMatrices',
  );
  // Null pointer with a non-zero row count.
  expectCoreError(
    () => buildWith(({ rows }) => ({ rows: rows.slice(), ptrNull: true })),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'filterMatrices',
  );
});

// ---------------------------------------------------------------------------
// 6. Optional standalone abi-v9 kernel wasm behind synthetic Core ABI 4 probes
// ---------------------------------------------------------------------------

test('M431 COMP-1 standalone abi-v9 kernel: synthetic Core ABI 4 probes detect filterMatrix and rows match JS within 1e-6', { skip: ABI_V9_SKIP }, () => {
  const core = instantiate(new Uint8Array(readFileSync(ABI_V9_WASM_PATH)));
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
    assert.equal(adapter.filterMatrixAvailable, true);
    assert.equal(adapter.describe().filterMatrixAvailable, true);
    // Real kernel stride probe reports 20 f32 words.
    assert.equal(adapter.exports.air_render_filter_matrix_stride_floats(), FILTER_MATRIX_STRIDE_FLOATS);

    const scene = filterScene();
    const jsPlan = buildRenderPlan(scene.input);
    const out = adapter.buildPlan(scene.input);
    assert.equal(out.filterStateCount, jsPlan.filters.length, 'filter state count');
    assert.equal(out.filterStateCount, 5, 'five filter states emitted');
    assertMatrixRowsMatchStatesAndSteps(out, 'standalone abi-v9');

    for (const mirror of jsPlan.filters) {
      const jsItem = jsPlan.items[mirror.itemIndex];
      const outItem = out.items[mirror.itemIndex];
      assert.equal(outItem.role, 'filter', `item ${mirror.itemIndex} role`);
      assertDescriptorMatchesJs(outItem.filterState, jsItem.filterState, `item ${mirror.itemIndex}`);
      // Steps and functions are still exact JS matches; only the composed
      // matrix / offset / alpha / blurPx carry the single f32 rounding.
      assert.deepEqual(outItem.filterState.steps, jsItem.filterState.steps, `item ${mirror.itemIndex} steps exact`);
      assert.deepEqual(outItem.filterState.functions, jsItem.filterState.functions, `item ${mirror.itemIndex} functions exact`);
    }

    // Session hygiene: a second build without filters clears the matrix table.
    const plain = buildScene({
      rules: [{ selector: '.plain', declarations: { 'background-color': 'rgb(1, 2, 3)' } }],
      build: (root, boxes) => ({ plain: addEl(root, boxes, 'div', 'plain', [0, 0, 20, 20]) }),
    });
    const plainOut = adapter.buildPlan(plain.input);
    assert.equal(plainOut.filterStateCount, 0, 'second build has no filter states');
    assert.equal(plainOut.filterMatrixCount, 0, 'stale filter-matrix rows cleared on the next build');
    assert.deepEqual(plainOut.filterMatrices, [], 'empty filterMatrices on the next build');
  } finally {
    adapter.dispose();
  }
});
