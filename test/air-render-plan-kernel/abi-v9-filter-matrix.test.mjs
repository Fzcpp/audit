// M415 COMP-1 phase 2: abi-v9 composed filter-matrix table — for every
// filter-state descriptor row the kernel composes the 3x3 colour matrix +
// 3-element offset from the resolved filter step tables (CSS Filter Effects
// color-matrix composition) and exposes it through
// `air_render_filter_matrix_count` / `_ptr` / `_stride_floats` (stride 20 f32:
// `[itemIndex, matrix 9, offset 3, alpha, blurPx, flags, reserved x4]`).
// Runs against the committed unified core `crates/audit-core/dist/audit_core.wasm`
// (ABI 5, which links abi-v2..abi-v13 including the abi-v9 filter slice).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  WASM_PATH,
  SceneBuilder,
  decodeItemRows,
  runKernelTables,
} from './helpers.mjs';

const STATUS_OK = 0;
const FILTER_MATRIX_STRIDE_FLOATS = 20;
const FILTER_MATRIX_OFF = Object.freeze({
  ITEM_INDEX: 0,
  MATRIX: 1,
  OFFSET: 10,
  ALPHA: 13,
  BLUR_PX: 14,
  FLAGS: 15,
  RESERVED: 16,
});
const FILTER_STATE_FLAG = Object.freeze({
  SUPPORTED: 1 << 0,
  TRUNCATED: 1 << 1,
  HAS_COLOR_OPS: 1 << 2,
  NEEDS_OFFSCREEN_PASS: 1 << 3,
  HAS_DROP_SHADOW: 1 << 4,
  HAS_URL: 1 << 5,
  HAS_STEPS_WORK: 1 << 6,
  HAS_ALPHA_WORK: 1 << 7,
  HAS_BLUR_WORK: 1 << 8,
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
function abiV9Kernel() {
  if (!kernelPromise) {
    const bytes = readFileSync(WASM_PATH);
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
 * Convert a compact chain spec list into the scene filter chain (`{type, value}` /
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

function readFilterStateRows(result) {
  const stride = result.filterStateStride || 8;
  const states = [];
  for (let i = 0; i < result.filterStateCount; i += 1) {
    const b = i * stride;
    states.push({
      itemIndex: result.filterStates[b],
      stepCount: result.filterStates[b + 1],
      functionCount: result.filterStates[b + 2],
      blurPx: result.filterStates[b + 3],
      alpha: result.filterStates[b + 4],
      flags: result.filterStates[b + 5],
    });
  }
  return states;
}

function readFilterStepRows(result) {
  const stride = result.filterStepStride || 4;
  const byItem = new Map();
  for (let i = 0; i < result.filterStepCount; i += 1) {
    const b = i * stride;
    const itemIndex = result.filterSteps[b];
    if (!byItem.has(itemIndex)) byItem.set(itemIndex, []);
    byItem.get(itemIndex).push({
      stepIndex: result.filterSteps[b + 1],
      kind: result.filterSteps[b + 2],
      value: result.filterSteps[b + 3],
    });
  }
  return byItem;
}

function readFilterMatrixRows(result) {
  const stride = result.filterMatrixStride || FILTER_MATRIX_STRIDE_FLOATS;
  const rows = [];
  for (let i = 0; i < result.filterMatrixCount; i += 1) {
    const b = i * stride;
    rows.push({
      itemIndex: result.filterMatrices[b + FILTER_MATRIX_OFF.ITEM_INDEX],
      matrix: Array.from(result.filterMatrices.subarray(
        b + FILTER_MATRIX_OFF.MATRIX,
        b + FILTER_MATRIX_OFF.MATRIX + 9,
      )),
      offset: Array.from(result.filterMatrices.subarray(
        b + FILTER_MATRIX_OFF.OFFSET,
        b + FILTER_MATRIX_OFF.OFFSET + 3,
      )),
      alpha: result.filterMatrices[b + FILTER_MATRIX_OFF.ALPHA],
      blurPx: result.filterMatrices[b + FILTER_MATRIX_OFF.BLUR_PX],
      flags: result.filterMatrices[b + FILTER_MATRIX_OFF.FLAGS],
      reserved: Array.from(result.filterMatrices.subarray(
        b + FILTER_MATRIX_OFF.RESERVED,
        b + stride,
      )),
    });
  }
  return rows;
}

/** f32 vs f64 bound: the table stores f32 (round-to-nearest of the CSS-spec
 * double math); per-entry absolute tolerance 1e-6 covers the 2^-24 relative
 * rounding plus libm vs V8 trig last-ulp differences. */
function assertCloseArray(actual, expected, label, tolerance = 1e-6) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= tolerance,
      `${label}[${i}]: kernel ${actual[i]} vs expected ${expected[i]}`,
    );
  }
}

const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;
const COLOR_STEP_TYPES = new Set([
  'brightness', 'contrast', 'grayscale', 'invert', 'saturate', 'sepia', 'hue-rotate',
]);
const FILTER_MAX_OPS = 8;

/** CSS Filter Effects 6.1 per-function colour matrix (3x3 row-major) + offset. */
function cssFilterStepMatrix(type, value) {
  switch (type) {
    case 'brightness': {
      const v = Math.max(0, value);
      return { matrix: [v, 0, 0, 0, v, 0, 0, 0, v], offset: [0, 0, 0] };
    }
    case 'contrast': {
      const v = Math.max(0, value);
      const o = 0.5 - 0.5 * v;
      return { matrix: [v, 0, 0, 0, v, 0, 0, 0, v], offset: [o, o, o] };
    }
    case 'grayscale': {
      const p = Math.min(1, Math.max(0, value));
      const inv = 1 - p;
      return {
        matrix: [
          inv + LUMA_R * p, LUMA_G * p, LUMA_B * p,
          LUMA_R * p, inv + LUMA_G * p, LUMA_B * p,
          LUMA_R * p, LUMA_G * p, inv + LUMA_B * p,
        ],
        offset: [0, 0, 0],
      };
    }
    case 'invert': {
      const p = Math.min(1, Math.max(0, value));
      const a = 1 - 2 * p;
      return { matrix: [a, 0, 0, 0, a, 0, 0, 0, a], offset: [p, p, p] };
    }
    case 'saturate': {
      const v = Math.max(0, value);
      const inv = 1 - v;
      return {
        matrix: [
          inv * LUMA_R + v, inv * LUMA_G, inv * LUMA_B,
          inv * LUMA_R, inv * LUMA_G + v, inv * LUMA_B,
          inv * LUMA_R, inv * LUMA_G, inv * LUMA_B + v,
        ],
        offset: [0, 0, 0],
      };
    }
    case 'sepia': {
      const p = Math.min(1, Math.max(0, value));
      const inv = 1 - p;
      return {
        matrix: [
          inv + p * 0.393, p * 0.769, p * 0.189,
          p * 0.349, inv + p * 0.686, p * 0.168,
          p * 0.272, p * 0.534, inv + p * 0.131,
        ],
        offset: [0, 0, 0],
      };
    }
    case 'hue-rotate': {
      const rad = (value * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      return {
        matrix: [
          LUMA_R + cos * (1 - LUMA_R) - sin * LUMA_R,
          LUMA_G - cos * LUMA_G - sin * LUMA_G,
          LUMA_B - cos * LUMA_B + sin * (1 - LUMA_B),
          LUMA_R - cos * LUMA_R + sin * 0.143,
          LUMA_G + cos * (1 - LUMA_G) + sin * 0.140,
          LUMA_B - cos * LUMA_B - sin * 0.283,
          LUMA_R - cos * LUMA_R - sin * (1 - LUMA_R),
          LUMA_G - cos * LUMA_G + sin * LUMA_G,
          LUMA_B + cos * (1 - LUMA_B) + sin * LUMA_B,
        ],
        offset: [0, 0, 0],
      };
    }
    default:
      throw new Error(`unsupported colour filter type ${type}`);
  }
}

/** Compose ordered steps: M' = M_step * M, o' = M_step * o + o_step. */
function composeCssFilterSteps(steps) {
  let matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  let offset = [0, 0, 0];
  for (const step of steps) {
    const next = new Array(9);
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 3; c += 1) {
        next[r * 3 + c] =
          step.matrix[r * 3] * matrix[c]
          + step.matrix[r * 3 + 1] * matrix[3 + c]
          + step.matrix[r * 3 + 2] * matrix[6 + c];
      }
    }
    const nextOffset = [0, 1, 2].map(
      (r) => step.matrix[r * 3] * offset[0]
        + step.matrix[r * 3 + 1] * offset[1]
        + step.matrix[r * 3 + 2] * offset[2]
        + step.offset[r],
    );
    matrix = next;
    offset = nextOffset;
  }
  return { matrix, offset };
}

/** Expected kernel colour-step list for a fixture chain: the colour-matrix
 * functions in order, capped at FILTER_MAX_OPS (opacity/blur/url/drop-shadow
 * never occupy a matrix step). */
function expectedColorSteps(specs) {
  return specs
    .filter(([type]) => COLOR_STEP_TYPES.has(type))
    .slice(0, FILTER_MAX_OPS)
    .map(([type, value]) => ({ type, value, ...cssFilterStepMatrix(type, value) }));
}

// ---------------------------------------------------------------------------
// Export surface / stride probes
// ---------------------------------------------------------------------------

test('abi-v9 surface: unified core export contract, 0 imports, stride 20, abi version 3', () => {
  const kernel = abiV9Kernel();
  assert.equal(kernel.imports.length, 0);
  const funcExports = kernel.exports.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(kernel.exports.length, 322, 'unified core total exports');
  assert.equal(funcExports.length, 321, 'unified core function exports');
  assert.equal(
    funcExports.filter((name) => name.startsWith('air_render_')).length,
    101,
    'unified core air_render_* exports',
  );
  const memoryExports = kernel.exports.filter((e) => e.kind === 'memory');
  assert.equal(memoryExports.length, 1, 'unified core memory exports');
  assert.equal(memoryExports[0].name, 'memory');
  assert.equal(
    kernel.exports.filter((e) => e.kind === 'global').length,
    0,
    'unified core global exports',
  );
  for (const name of [
    'air_render_filter_matrix_count',
    'air_render_filter_matrix_ptr',
    'air_render_filter_matrix_stride_floats',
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
    'air_render_set_clip_refbox',
    'air_render_clip_refbox_stride_u32',
  ]) {
    assert.ok(funcExports.includes(name), `missing lower-profile export ${name}`);
  }
  const e = kernel.wasm;
  assert.equal(e.air_render_abi_version(), 3);
  assert.equal(e.air_render_filter_matrix_stride_floats(), FILTER_MATRIX_STRIDE_FLOATS);
  // Existing table strides untouched.
  assert.equal(e.air_render_filter_state_stride_floats(), 8);
  assert.equal(e.air_render_filter_step_stride_floats(), 4);
  assert.equal(e.air_render_filter_function_stride_floats(), 12);
  assert.equal(e.air_render_group_stride_floats(), 12);
  assert.equal(e.air_render_clip_refbox_stride_u32(), 16);
  assert.equal(e.air_render_item_stride_floats(), 72);
  // Invalid handles fail closed.
  assert.equal(e.air_render_filter_matrix_count(0), 0);
  assert.equal(e.air_render_filter_matrix_count(999), 0);
  assert.equal(e.air_render_filter_matrix_ptr(0), 0);
  assert.equal(e.air_render_filter_matrix_ptr(999), 0);
});

// ---------------------------------------------------------------------------
// Composed matrix rows match the CSS Filter Effects step composition
// ---------------------------------------------------------------------------

test('abi-v9: composed filter matrix rows match CSS filter step composition', () => {
  const kernel = abiV9Kernel();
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
  // Kernel item table: 7 element backgrounds + 5 filter items (cases 2
  // identity-only and 3 url-only emit no filter item), each filter item
  // painted immediately after its element background.
  const items = decodeItemRows(result.items);
  assert.equal(result.itemCount, 12, 'kernel item count');
  assert.equal(items.length, 12);
  const backgroundItems = items.filter((item) => item.role === 1);
  const filterItems = items.filter((item) => item.role === 7);
  assert.equal(backgroundItems.length, 7, '7 background items');
  assert.equal(filterItems.length, 5, '5 filter items');
  assert.deepEqual(
    backgroundItems.map((item) => item.nodeId),
    [200, 201, 202, 203, 204, 205, 206],
    'background items in DOM paint order',
  );
  assert.deepEqual(
    filterItems.map((item) => item.nodeId),
    [200, 201, 204, 205, 206],
    'filter items only for chains that emit filter state',
  );
  const filterItemIndices = items
    .map((item, index) => (item.role === 7 ? index : -1))
    .filter((index) => index >= 0);
  assert.deepEqual(filterItemIndices, [1, 3, 7, 9, 11], 'filter item paint indices');
  for (const index of filterItemIndices) {
    assert.equal(items[index - 1].role, 1, `filter item ${index} follows its background`);
    assert.equal(items[index - 1].nodeId, items[index].nodeId, `filter item ${index} same node`);
    assert.deepEqual(
      items[index].rect.map((v) => Number(v.toFixed(3))),
      items[index - 1].rect.map((v) => Number(v.toFixed(3))),
      `filter item ${index} rect matches background`,
    );
  }
  for (const item of backgroundItems) {
    const caseIndex = item.nodeId - 200;
    assert.deepEqual(
      item.rect.map((v) => Number(v.toFixed(3))),
      [caseIndex * 55, 10, 45, 40],
      `background item node ${item.nodeId} rect`,
    );
  }

  const states = readFilterStateRows(result);
  const stepsByItem = readFilterStepRows(result);
  const matrixRows = readFilterMatrixRows(result);
  assert.equal(matrixRows.length, states.length, 'one matrix row per filter-state row');
  assert.equal(result.filterMatrixCount, result.filterStateCount, 'matrix count == state count');
  assert.equal(result.filterMatrixStride, FILTER_MATRIX_STRIDE_FLOATS);
  assert.equal(matrixRows.length, filterItems.length, 'matrix rows == kernel filter items');
  // 5 emitting chains (identity-only and url-only emit no filter state).
  assert.equal(matrixRows.length, 5);

  // Which fixture case each filter item belongs to (nodeId - 200) and the
  // CSS-spec expected composition for its chain.
  const emittingCaseByItem = new Map(filterItems.map((item, i) => [filterItemIndices[i], item.nodeId - 200]));
  assert.deepEqual([...emittingCaseByItem.values()], [0, 1, 4, 5, 6]);

  for (let i = 0; i < matrixRows.length; i += 1) {
    const row = matrixRows[i];
    const state = states[i];
    const expectedItemIndex = filterItemIndices[i];
    assert.equal(row.itemIndex, state.itemIndex, `row ${i}: itemIndex mirrors state row`);
    assert.equal(row.itemIndex, expectedItemIndex, `row ${i}: itemIndex matches kernel filter item`);
    assert.equal(row.flags, state.flags, `row ${i}: flags mirror state row`);
    assert.ok(Number.isInteger(row.flags), `row ${i}: flags is an integer bitfield`);
    assert.equal(row.alpha, state.alpha, `row ${i}: alpha mirrors state row`);
    assert.equal(row.blurPx, state.blurPx, `row ${i}: blurPx mirrors state row`);
    for (const [j, v] of row.reserved.entries()) {
      assert.equal(v, 0, `row ${i}: reserved[${j}] must be 0`);
    }

    const caseIndex = emittingCaseByItem.get(row.itemIndex);
    const expectedSteps = expectedColorSteps(cases[caseIndex].filter);
    // Kernel step rows for this item must list exactly the expected colour
    // steps (kind code, value) in chain order.
    const kernelSteps = (stepsByItem.get(state.itemIndex) || [])
      .slice()
      .sort((a, b) => a.stepIndex - b.stepIndex);
    assert.equal(kernelSteps.length, expectedSteps.length, `row ${i}: colour step count`);
    expectedSteps.forEach((step, stepIndex) => {
      assert.equal(
        kernelSteps[stepIndex].kind,
        FILTER_KIND[step.type],
        `row ${i}: step ${stepIndex} kind for ${step.type}`,
      );
      assert.ok(
        Math.abs(kernelSteps[stepIndex].value - step.value) <= 1e-6,
        `row ${i}: step ${stepIndex} value ${kernelSteps[stepIndex].value} vs ${step.value}`,
      );
    });

    // Independent CSS Filter Effects composition of the fixture chain.
    const composed = composeCssFilterSteps(expectedSteps);
    assertCloseArray(row.matrix, composed.matrix, `row ${i}: matrix vs CSS spec composition`);
    assertCloseArray(row.offset, composed.offset, `row ${i}: offset vs CSS spec composition`);
  }

  // Case 0 chain (brightness .5 contrast 2 grayscale .5 invert .25 saturate 2
  // sepia .5 hue-rotate 90, opacity .5*2 -> alpha .25, blur 2): state row.
  assert.equal(states[0].itemIndex, 1);
  assert.equal(states[0].stepCount, 7);
  assert.equal(states[0].functionCount, 10);
  assert.equal(states[0].blurPx, 2);
  assert.equal(states[0].alpha, 0.25);
  assert.ok((states[0].flags & FILTER_STATE_FLAG.HAS_COLOR_OPS) !== 0);
  assert.ok((states[0].flags & FILTER_STATE_FLAG.HAS_BLUR_WORK) !== 0);
  assert.ok((states[0].flags & FILTER_STATE_FLAG.HAS_ALPHA_WORK) !== 0);
  assert.ok((states[0].flags & FILTER_STATE_FLAG.NEEDS_OFFSCREEN_PASS) !== 0);
  assert.equal(states[0].flags & FILTER_STATE_FLAG.TRUNCATED, 0);

  // Truncated chain (row 1): 8 kept steps, alpha 0.5, flags include TRUNCATED.
  const truncated = matrixRows[1];
  assert.ok((truncated.flags & FILTER_STATE_FLAG.TRUNCATED) !== 0, 'row 1 truncated flag');
  assert.ok((truncated.flags & FILTER_STATE_FLAG.HAS_ALPHA_WORK) !== 0, 'row 1 alpha flag');
  assert.ok((truncated.flags & FILTER_STATE_FLAG.HAS_DROP_SHADOW) !== 0, 'row 1 drop-shadow flag');
  assert.ok((truncated.flags & FILTER_STATE_FLAG.HAS_URL) !== 0, 'row 1 url flag');
  assert.equal(truncated.alpha, 0.5);
  assert.equal(truncated.blurPx, 0);
  assert.equal(states[1].stepCount, 8);
  assert.equal(states[1].functionCount, 12);

  // Opacity-only chain (row 2: cases 2/3 emit no filter state): no colour
  // steps -> identity matrix + zero offset, alpha 0.5.
  const opacityOnly = matrixRows[2];
  assert.deepEqual(opacityOnly.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  assert.deepEqual(opacityOnly.offset, [0, 0, 0]);
  assert.equal(opacityOnly.alpha, 0.5);
  assert.equal(states[2].stepCount, 0);
  assert.equal(states[2].functionCount, 1);
  assert.equal(states[2].blurPx, 0);
  assert.equal(states[2].flags & FILTER_STATE_FLAG.HAS_COLOR_OPS, 0);

  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// Empty / failed builds
// ---------------------------------------------------------------------------

test('abi-v9: matrix table is empty without filter states and cleared on failure', () => {
  const kernel = abiV9Kernel();
  const e = kernel.wasm;

  // No filter at all.
  {
    const b = new SceneBuilder({ width: 200, height: 120 });
    b.addElement({ nodeId: 1, rect: [0, 0, 100, 60], style: { bgColor: [1, 0, 0, 1] } });
    const scene = b.buildJsScene();
    const result = runKernelTables(kernel, scene.viewport, scene.tables, {});
    assert.equal(result.status, STATUS_OK);
    assert.equal(result.filterStateCount, 0);
    assert.equal(result.filterMatrixCount, 0);
    e.air_render_session_free(result.handle);
  }

  // Identity-only filter emits no state and no matrix row.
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
    assert.equal(result.filterMatrixCount, 0);
    e.air_render_session_free(result.handle);
  }

  // Build then fail on a NaN viewport: the matrix table is cleared.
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
    assert.equal(result.filterMatrixCount, 1);
    assert.equal(e.air_render_set_viewport(result.handle, NaN, 120, 1, 0, 0), STATUS_OK);
    assert.notEqual(e.air_render_build(result.handle), STATUS_OK);
    assert.equal(e.air_render_filter_matrix_count(result.handle), 0);
    assert.equal(e.air_render_filter_state_count(result.handle), 0);
    e.air_render_session_free(result.handle);
  }
});
