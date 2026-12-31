import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { composeFilterMatrices, filterMatrixFor } from '../../src/air-composite/filters.mjs';
import { createDrawRenderPlan } from '../air-runtime/oracle/render-plan-oracle.mjs';
import {
  BLEND_MODE_BY_CODE,
  FILTER_KIND_NAME_BY_CODE,
  REPO_ROOT,
  SceneBuilder,
  assertParity,
  decodeItemRows,
  runKernelTables,
  stageTables,
} from './helpers.mjs';

const ABI_V4_WASM_PATH = process.env.AUDIT_RENDER_ABI_V4_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v4', 'audit_render_plan_kernel.wasm');

const ABI_V4_SKIP = existsSync(ABI_V4_WASM_PATH)
  ? false
  : `abi-v4 wasm not built at ${ABI_V4_WASM_PATH} (cargo build --offline --release --target wasm32-unknown-unknown --features abi-v4 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, then copy to out/abi-v4/audit_render_plan_kernel.wasm)`;

function abiV4Test(name, fn) {
  test(name, { skip: ABI_V4_SKIP }, fn);
}

const STATUS_OK = 0;
const STATUS_PROTOCOL_ERROR = 2;
const STATUS_UNSUPPORTED_FEATURE = 3;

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

const URL_A = 'https://example.invalid/a.svg';

let kernelPromise = null;
function abiV4Kernel() {
  if (!kernelPromise) {
    const bytes = readFileSync(ABI_V4_WASM_PATH);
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
 * Specs: `['brightness', 0.5]`, `['opacity', 0.5]`, `['blur', 2]`,
 * `['drop-shadow', dx, dy, blur, [r, g, b, a]]`, `['url', URL_A]`.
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

function expectedDrawIndices(plan) {
  const drawPlan = createDrawRenderPlan(plan);
  if (drawPlan === plan) return plan.items.map((_, index) => index);
  const indices = [];
  let cursor = 0;
  for (let i = 0; i < plan.items.length; i += 1) {
    if (cursor < drawPlan.items.length && drawPlan.items[cursor] === plan.items[i]) {
      indices.push(i);
      cursor += 1;
    }
  }
  assert.equal(cursor, drawPlan.items.length, 'draw plan identity remap');
  return indices;
}

function readFilterTables(result) {
  const stateStride = result.filterStateStride || 8;
  const stepStride = result.filterStepStride || 4;
  const functionStride = result.filterFunctionStride || 12;
  const states = [];
  for (let i = 0; i < result.filterStateCount; i += 1) {
    const b = i * stateStride;
    states.push({
      itemIndex: result.filterStates[b],
      stepCount: result.filterStates[b + 1],
      functionCount: result.filterStates[b + 2],
      blurPx: result.filterStates[b + 3],
      alpha: result.filterStates[b + 4],
      flags: result.filterStates[b + 5],
      reserved0: result.filterStates[b + 6],
      reserved1: result.filterStates[b + 7],
    });
  }
  const stepsByItem = new Map();
  for (let i = 0; i < result.filterStepCount; i += 1) {
    const b = i * stepStride;
    const itemIndex = result.filterSteps[b];
    if (!stepsByItem.has(itemIndex)) stepsByItem.set(itemIndex, []);
    stepsByItem.get(itemIndex).push({
      stepIndex: result.filterSteps[b + 1],
      kind: result.filterSteps[b + 2],
      value: result.filterSteps[b + 3],
    });
  }
  const functionsByItem = new Map();
  for (let i = 0; i < result.filterFunctionCount; i += 1) {
    const b = i * functionStride;
    const itemIndex = result.filterFunctions[b];
    if (!functionsByItem.has(itemIndex)) functionsByItem.set(itemIndex, []);
    functionsByItem.get(itemIndex).push({
      functionIndex: result.filterFunctions[b + 1],
      kind: result.filterFunctions[b + 2],
      value: result.filterFunctions[b + 3],
      offsetX: result.filterFunctions[b + 4],
      offsetY: result.filterFunctions[b + 5],
      blur: result.filterFunctions[b + 6],
      r: result.filterFunctions[b + 7],
      g: result.filterFunctions[b + 8],
      b: result.filterFunctions[b + 9],
      a: result.filterFunctions[b + 10],
      resourceId: result.filterFunctions[b + 11],
    });
  }
  return { states, stepsByItem, functionsByItem };
}

/**
 * Rebuild the JS `filterState` descriptor from the kernel descriptor tables
 * using the shared JS `filterMatrixFor` / `composeFilterMatrices` for f64
 * matrices and alpha (mirrors the adapter-side re-derivation contract).
 */
function reconstructFilterDescriptor(state, stepRows, functionRows, strings) {
  const functions = functionRows
    .slice()
    .sort((a, b) => a.functionIndex - b.functionIndex)
    .map((row) => {
      const name = FILTER_KIND_NAME_BY_CODE[row.kind];
      if (name === 'drop-shadow') {
        return {
          name,
          value: {
            type: 'drop-shadow',
            offsetX: row.offsetX,
            offsetY: row.offsetY,
            blur: row.blur,
            color: { r: row.r, g: row.g, b: row.b, a: row.a },
          },
        };
      }
      if (name === 'url') return { name, value: strings[(row.resourceId >>> 0) - 1] };
      return { name, value: row.value };
    });
  const steps = stepRows
    .slice()
    .sort((a, b) => a.stepIndex - b.stepIndex)
    .map((row) => {
      const name = FILTER_KIND_NAME_BY_CODE[row.kind];
      const computed = filterMatrixFor(name, row.value);
      return { name, value: row.value, matrix: computed.matrix, offset: computed.offset, alpha: 1 };
    });
  let alpha = 1;
  for (const fn of functions) {
    if (fn.name === 'opacity') alpha *= filterMatrixFor('opacity', fn.value).alpha;
  }
  const composed = steps.length > 0
    ? composeFilterMatrices(steps)
    : { matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, 0, 0], alpha: 1 };
  const truncated = (state.flags & FILTER_STATE_FLAG.TRUNCATED) !== 0;
  const unsupported = [];
  for (const fn of functions) {
    if ((fn.name === 'drop-shadow' || fn.name === 'url') && !unsupported.includes(fn.name)) {
      unsupported.push(fn.name);
    }
  }
  const warnings = [];
  if (truncated) {
    if (!unsupported.includes('chain>8')) unsupported.push('chain>8');
    warnings.push('chain>8');
  }
  return {
    brightness: 1,
    grayscale: 0,
    contrast: 1,
    saturate: 1,
    sepia: 0,
    invert: 0,
    hueRotateDeg: 0,
    blurPx: state.blurPx,
    opacity: 1,
    supported: (state.flags & FILTER_STATE_FLAG.SUPPORTED) !== 0,
    unsupported,
    functions,
    warnings,
    steps,
    clampEachStep: true,
    stepCount: steps.length,
    truncated,
    alpha,
    filterAlpha: alpha,
    hasColorOps: (state.flags & FILTER_STATE_FLAG.HAS_COLOR_OPS) !== 0,
    needsOffscreenPass: (state.flags & FILTER_STATE_FLAG.NEEDS_OFFSCREEN_PASS) !== 0,
    colorMatrix: composed.matrix.slice(),
    colorOffset: composed.offset.slice(),
    matrix: composed.matrix.slice(),
    offset: composed.offset.slice(),
  };
}

function reconstructGroups(result) {
  const stride = result.groupStride || 12;
  const rows = decodeItemRows(result.items);
  const groups = [];
  for (let i = 0; i < result.groupCount; i += 1) {
    const b = i * stride;
    const g = result.groups;
    const openIndex = g[b + 2];
    const open = rows[openIndex];
    assert.ok(open && open.role === 11, `group ${i} open marker role 11`);
    const blendMode = BLEND_MODE_BY_CODE[g[b + 7]];
    const pseudoCode = g[b + 10];
    groups.push({
      groupId: g[b + 0],
      nodeId: g[b + 1],
      openItemIndex: openIndex,
      closeItemIndex: g[b + 3],
      itemStart: g[b + 4],
      itemEnd: g[b + 5],
      bounds: open.rect.slice(),
      rect: open.rect.slice(),
      radius: open.radius.slice(),
      ...(open.radiusY ? { radiusY: open.radiusY.slice() } : {}),
      opacity: g[b + 6],
      blendMode,
      mixBlendMode: blendMode,
      isolation: g[b + 8] === 1 ? 'isolate' : 'auto',
      isolated: g[b + 9] === 1,
      ...(pseudoCode === 1 ? { pseudo: '::before' } : {}),
      ...(pseudoCode === 2 ? { pseudo: '::after' } : {}),
    });
  }
  return groups;
}

function assertFilterStateParity(result, plan, strings, label) {
  const tables = readFilterTables(result);
  const jsFilterItems = [];
  plan.items.forEach((item, index) => {
    if (item.role === 'filter') jsFilterItems.push({ item, index });
  });
  assert.equal(tables.states.length, jsFilterItems.length, `${label}: filter state count`);
  for (let i = 0; i < tables.states.length; i += 1) {
    const state = tables.states[i];
    const js = jsFilterItems[i];
    assert.equal(state.itemIndex, js.index, `${label}: state ${i} item index`);
    const descriptor = reconstructFilterDescriptor(
      state,
      tables.stepsByItem.get(state.itemIndex) || [],
      tables.functionsByItem.get(state.itemIndex) || [],
      strings,
    );
    assert.deepEqual(descriptor, js.item.filterState, `${label}: filter state ${i} descriptor`);
    assert.equal(descriptor.stepCount, state.stepCount, `${label}: stepCount summary`);
    assert.equal(descriptor.functions.length, state.functionCount, `${label}: functionCount summary`);
  }
}

// ---------------------------------------------------------------------------
// Export surface
// ---------------------------------------------------------------------------

abiV4Test('abi-v4 surface: 68 functions / 71 exports, 0 imports, new strides', () => {
  const kernel = abiV4Kernel();
  assert.equal(kernel.imports.length, 0);
  const funcExports = kernel.exports.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(funcExports.length, 68);
  assert.equal(kernel.exports.length, 71);
  for (const name of [
    'air_render_set_blend',
    'air_render_group_count',
    'air_render_group_ptr',
    'air_render_group_stride_floats',
    'air_render_filter_state_count',
    'air_render_filter_state_ptr',
    'air_render_filter_state_stride_floats',
    'air_render_filter_step_count',
    'air_render_filter_step_ptr',
    'air_render_filter_step_stride_floats',
    'air_render_filter_function_count',
    'air_render_filter_function_ptr',
    'air_render_filter_function_stride_floats',
  ]) {
    assert.ok(funcExports.includes(name), `missing export ${name}`);
  }
  const e = kernel.wasm;
  assert.equal(e.air_render_abi_version(), 3);
  assert.equal(e.air_render_group_stride_floats(), 12);
  assert.equal(e.air_render_filter_state_stride_floats(), 8);
  assert.equal(e.air_render_filter_step_stride_floats(), 4);
  assert.equal(e.air_render_filter_function_stride_floats(), 12);
});

// ---------------------------------------------------------------------------
// Filter state parity (color steps, opacity fold, truncation, blur,
// drop-shadow, url, identity-only)
// ---------------------------------------------------------------------------

abiV4Test('abi-v4 parity: full filter state chains match JS filterState and items', () => {
  const kernel = abiV4Kernel();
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
      rect: [index * 60, 10, 50, 40],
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
  const { plan } = assertParity(scene, result, 'filter chains');
  assertFilterStateParity(result, plan, doc.strings, 'filter chains');
  assert.deepEqual(Array.from(result.drawItems), expectedDrawIndices(plan), 'filter chains draw map');
  // 4 emitting chains: color-steps-blur-opacity, truncated-drop-shadow-url,
  // opacity-only, drop-shadow-blur-zero; identity-only and url-only emit no
  // filter item.
  const jsFilterIndexes = plan.items
    .map((item, index) => (item.role === 'filter' ? index : -1))
    .filter((index) => index >= 0);
  assert.equal(jsFilterIndexes.length, 4);
  assert.equal(result.filterStateCount, 4);
  // Truncated chain: 8 steps kept, 12 functions, alpha 0.5 folded past
  // truncation, supported false (url + drop-shadow + chain>8).
  const truncatedState = readFilterTables(result).states[1];
  assert.equal(truncatedState.stepCount, 8);
  assert.equal(truncatedState.functionCount, 12);
  assert.equal(truncatedState.blurPx, 0);
  assert.equal(truncatedState.alpha, 0.5);
  assert.equal(
    truncatedState.flags,
    (FILTER_STATE_FLAG.TRUNCATED | FILTER_STATE_FLAG.HAS_COLOR_OPS
      | FILTER_STATE_FLAG.NEEDS_OFFSCREEN_PASS
      | FILTER_STATE_FLAG.HAS_DROP_SHADOW | FILTER_STATE_FLAG.HAS_URL
      | FILTER_STATE_FLAG.HAS_STEPS_WORK | FILTER_STATE_FLAG.HAS_ALPHA_WORK),
  );
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// Backdrop filter parity (non-blur ignored, RSS over blur)
// ---------------------------------------------------------------------------

abiV4Test('abi-v4 parity: backdrop non-blur ignored and blur RSS matches JS', () => {
  const kernel = abiV4Kernel();
  const b = new SceneBuilder({ width: 400, height: 240 });
  const cases = [
    { label: 'non-blur', filter: [['brightness', 0.5]], backdropBlur: 0 },
    { label: 'blur-rss', filter: [['blur', 2], ['blur', 3]], backdropBlur: Math.fround(Math.sqrt(13)) },
    {
      label: 'mixed-rss',
      filter: [['url', URL_A], ['blur', 2], ['brightness', 0.5], ['drop-shadow', 1, 2, 3, [0, 0, 0, 1]]],
      backdropBlur: 2,
    },
    { label: 'blur-zero', filter: [['blur', 0]], backdropBlur: 0 },
  ];
  const doc = baseDoc();
  const rows = [];
  const backdropRoot = b.addElement({ nodeId: 229, rect: [0, 0, 400, 240], style: {} });
  cases.forEach((entry, index) => {
    const pair = filterPair(entry.filter, 1);
    rows.push({ steps: pair.steps });
    b.addElement({
      nodeId: 230 + index,
      parent: backdropRoot,
      rect: [index * 70, 10, 60, 40],
      style: {
        bgColor: [0.3, 0.3, 0.3, 1],
        backdropFilterRef: index,
        backdropFilter: pair.chain,
        backdropBlur: entry.backdropBlur,
      },
    });
  });
  doc.tables.backdropFilters = rows;
  doc.strings = [URL_A];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  const { plan } = assertParity(scene, result, 'backdrop filters');
  assert.deepEqual(Array.from(result.drawItems), expectedDrawIndices(plan), 'backdrop draw map');
  // Backdrop rows never emit filter-state descriptors.
  assert.equal(result.filterStateCount, 0);
  const backdropItems = plan.items.filter((item) => item.kind === 8);
  assert.equal(backdropItems.length, 2, 'JS emits backdrop items only for positive blur');
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// Group semantics parity (blend / isolation / opacity / descendants / nested /
// pseudo / clip)
// ---------------------------------------------------------------------------

abiV4Test('abi-v4 parity: blend / isolation / opacity groups match JS plan.groups and items', () => {
  const kernel = abiV4Kernel();
  const b = new SceneBuilder({ width: 300, height: 220 });
  const doc = baseDoc();
  const filterRows = [];
  const addFilterRow = (specs) => {
    const pair = filterPair(specs, 1);
    filterRows.push({ steps: pair.steps });
    return pair.chain;
  };

  const root = b.addElement({ nodeId: 300, rect: [0, 0, 300, 220], style: {} });

  // child1: blend multiply with a grandchild (nested content).
  const child1 = b.addElement({
    nodeId: 301,
    parent: root,
    rect: [0, 0, 100, 50],
    style: { bgColor: [1, 0, 0, 1], mixBlendMode: 'multiply', radius: [6, 6, 6, 6] },
  });
  b.addElement({
    nodeId: 302,
    parent: child1,
    rect: [10, 10, 20, 20],
    style: { bgColor: [0, 0, 1, 1] },
  });

  // child2: opacity 0.5 + own filter blur -> group with own filter item.
  const blurChain = addFilterRow([['blur', 2]]);
  b.addElement({
    nodeId: 303,
    parent: root,
    rect: [110, 0, 50, 50],
    style: {
      bgColor: [0, 1, 0, 1],
      opacity: 0.5,
      filterRef: 0,
      filter: blurChain,
    },
  });

  // child3: opacity 0.5 without trigger -> ungrouped legacy multiply.
  b.addElement({
    nodeId: 304,
    parent: root,
    rect: [170, 0, 50, 50],
    style: { bgColor: [1, 1, 0, 1], opacity: 0.5 },
  });

  // child4: isolation isolate + opacity 0.5 -> group blend 0 / isolation isolate.
  b.addElement({
    nodeId: 305,
    parent: root,
    rect: [230, 0, 50, 50],
    style: { bgColor: [0.5, 0, 0.5, 1], isolation: 'isolate', opacity: 0.5 },
  });

  // child5: opacity 0.5 with descendant non-identity filter -> ancestor group;
  // child6: opacity 0.5 with descendant identity-only filter -> no group.
  const brightChain = addFilterRow([['brightness', 0.5]]);
  const identityChain = addFilterRow([['brightness', 1], ['opacity', 1]]);
  const child5 = b.addElement({
    nodeId: 306,
    parent: root,
    rect: [0, 60, 100, 50],
    style: { bgColor: [0, 1, 1, 1], opacity: 0.5 },
  });
  b.addElement({
    nodeId: 307,
    parent: child5,
    rect: [5, 65, 20, 20],
    style: { bgColor: [1, 0, 1, 1], filterRef: 1, filter: brightChain },
  });
  const child6 = b.addElement({
    nodeId: 308,
    parent: root,
    rect: [110, 60, 50, 50],
    style: { bgColor: [1, 0.5, 0, 1], opacity: 0.5 },
  });
  b.addElement({
    nodeId: 309,
    parent: child6,
    rect: [115, 65, 20, 20],
    style: { bgColor: [0.5, 0.5, 0.5, 1], filterRef: 2, filter: identityChain },
  });

  // child7: nested groups (ancestor opacity 0.5 + descendant blend screen).
  const child7 = b.addElement({
    nodeId: 310,
    parent: root,
    rect: [170, 60, 50, 50],
    style: { bgColor: [1, 0.75, 0.8, 1], opacity: 0.5 },
  });
  b.addElement({
    nodeId: 311,
    parent: child7,
    rect: [175, 65, 20, 20],
    style: { bgColor: [0.8, 0.2, 0.3, 1], opacity: 0.5, mixBlendMode: 'screen' },
  });

  // child8: plus-lighter blend (code 16).
  b.addElement({
    nodeId: 312,
    parent: root,
    rect: [230, 60, 50, 50],
    style: { bgColor: [1, 1, 1, 1], mixBlendMode: 'plus-lighter' },
  });

  // child9: pseudo blend group + pseudo opacity/filter group.
  const child9 = b.addElement({
    nodeId: 313,
    parent: root,
    rect: [0, 120, 100, 50],
    style: { bgColor: [0.2, 0.2, 0.2, 1] },
  });
  b.addPseudo({
    nodeId: 313,
    parent: child9,
    pseudo: '::before',
    style: { bgColor: [0.1, 0.2, 0.3, 1], mixBlendMode: 'difference' },
    rect: [5, 125, 20, 10],
    content: 'A',
  });
  const pseudoFilterChain = addFilterRow([['blur', 1]]);
  const child10 = b.addElement({
    nodeId: 314,
    parent: root,
    rect: [110, 120, 100, 50],
    style: { bgColor: [0.4, 0.4, 0.4, 1] },
  });
  b.addPseudo({
    nodeId: 314,
    parent: child10,
    pseudo: '::after',
    style: {
      bgColor: [0.2, 0.5, 0.2, 1],
      opacity: 0.5,
      filterRef: 3,
      filter: pseudoFilterChain,
    },
    rect: [115, 125, 20, 10],
    content: 'B',
  });

  // child11: zero-size rect with blend -> no group.
  b.addElement({
    nodeId: 315,
    parent: root,
    rect: [230, 120, 0, 40],
    style: { bgColor: [1, 0, 0, 1], mixBlendMode: 'multiply' },
  });

  doc.tables.filters = filterRows;
  doc.strings = [URL_A];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  const { plan } = assertParity(scene, result, 'groups');
  assert.ok(plan.groups.length >= 7, `expected several JS groups, got ${plan.groups.length}`);
  assert.deepEqual(reconstructGroups(result), plan.groups, 'group table parity');
  assert.equal(result.groupCount, plan.groups.length, 'group count');
  assert.deepEqual(Array.from(result.drawItems), expectedDrawIndices(plan), 'group draw map');
  assertFilterStateParity(result, plan, doc.strings, 'groups');
  kernel.wasm.air_render_session_free(result.handle);
});

abiV4Test('abi-v4 parity: clipped-away group markers keep clip rect and straddle skipped paint', () => {
  const kernel = abiV4Kernel();
  const b = new SceneBuilder({ width: 300, height: 200 });
  const parent = b.addElement({
    nodeId: 330,
    rect: [0, 0, 50, 50],
    style: { bgColor: [0.2, 0.2, 0.2, 1], overflow: 'hidden' },
  });
  b.addElement({
    nodeId: 331,
    parent,
    rect: [80, 80, 40, 40],
    style: { bgColor: [1, 0, 0, 1], mixBlendMode: 'multiply' },
  });
  const scene = b.buildJsScene();
  const result = runScene(scene, null, kernel);
  const { plan } = assertParity(scene, result, 'clipped group');
  assert.deepEqual(reconstructGroups(result), plan.groups, 'clipped group table parity');
  assert.equal(plan.groups.length, 1);
  const open = decodeItemRows(result.items)[plan.groups[0].openItemIndex];
  assert.equal(open.role, 11);
  assert.deepEqual(open.clipRect, [0, 0, 50, 50]);
  assert.deepEqual(Array.from(result.drawItems), expectedDrawIndices(plan), 'clipped group draw map');
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// Clip stamping on group markers (kernel-side contract)
// ---------------------------------------------------------------------------

abiV4Test('abi-v4: group markers carry own and inherited clip slots', () => {
  const kernel = abiV4Kernel();
  const b = new SceneBuilder({ width: 300, height: 200 });
  const root = b.addElement({
    nodeId: 340,
    rect: [0, 0, 100, 60],
    style: {
      bgColor: [0.2, 0.4, 0.6, 1],
      mixBlendMode: 'multiply',
      clipShapeRef: 0,
      clipPath: { type: 'inset', top: '10px', right: '10px', bottom: '10px', left: '10px' },
    },
  });
  b.addElement({
    nodeId: 341,
    parent: root,
    rect: [10, 10, 20, 20],
    style: { bgColor: [1, 0, 0, 1] },
  });
  const doc = baseDoc();
  doc.tables.clipShapes = [{
    kind: 2,
    fillRule: 0,
    points: [],
    insetTop: { unit: 1, value: 10, pxTerm: 0 },
    insetRight: { unit: 1, value: 10, pxTerm: 0 },
    insetBottom: { unit: 1, value: 10, pxTerm: 0 },
    insetLeft: { unit: 1, value: 10, pxTerm: 0 },
    roundHorizontal: [],
    roundVertical: [],
    radius: { kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 },
    radiusX: { kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 },
    radiusY: { kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 },
    positionX: { kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 },
    positionY: { kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 },
    refBoxX: 0,
    refBoxY: 0,
    refBoxW: 100,
    refBoxH: 60,
  }];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  assert.equal(result.status, STATUS_OK, `build status (error=${result.protocolError})`);
  // open(0), root bg(1), child bg(2), close(3): all four carry clip slot 0.
  assert.equal(result.itemCount, 4);
  const rows = decodeItemRows(result.items);
  assert.equal(rows[0].role, 11);
  assert.equal(rows[3].role, 12);
  for (let i = 0; i < 4; i += 1) {
    assert.equal(rows[i].flags & 128, 128, `item ${i} CLIP_PATH flag`);
    assert.equal(rows[i].auxHandle, 0, `item ${i} clip slot`);
  }
  assert.equal(result.clipTable.height, 1);
  for (let i = 0; i < result.groupCount; i += 1) {
    const stride = result.groupStride;
    const openIndex = result.groups[i * stride + 2];
    const closeIndex = result.groups[i * stride + 3];
    assert.equal(rows[openIndex].flags & 128, 128);
    assert.equal(rows[closeIndex].flags & 128, 128);
  }
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// Negatives: blend staging + ref errors
// ---------------------------------------------------------------------------

abiV4Test('abi-v4 negatives: blend staging validation and ref errors', () => {
  const kernel = abiV4Kernel();
  const e = kernel.wasm;
  const b = new SceneBuilder({ width: 200, height: 120 });
  const root = b.addElement({ nodeId: 350, rect: [0, 0, 100, 60], style: {} });
  b.addElement({ nodeId: 351, parent: root, rect: [5, 5, 20, 20], style: { bgColor: [1, 0, 0, 1] } });
  const scene = b.buildJsScene();

  const stage = (words) => {
    const ptr = e.air_render_input_ensure_capacity(Math.max(4, words.length * 4));
    if (words.length > 0) new Uint32Array(e.memory.buffer, ptr, words.length).set(words);
    return ptr;
  };

  const handle = e.air_render_session_new();
  assert.ok(handle);
  assert.equal(e.air_render_set_viewport(handle, 200, 120, 1, 0, 0), STATUS_OK);
  const [nodesPtr, childrenPtr] = stageTables(kernel, [scene.tables.nodes, scene.tables.children]);
  assert.equal(
    e.air_render_set_tree(handle, nodesPtr, scene.tables.nodes.length, childrenPtr, scene.tables.children.length),
    STATUS_OK,
  );
  let ptr = stage(scene.tables.styles);
  assert.equal(e.air_render_set_styles(handle, ptr, scene.tables.styles.length), STATUS_OK);

  const protocolError = () => {
    const len = e.air_render_protocol_error_len(handle);
    if (len === 0) return '';
    const p = e.air_render_protocol_error_ptr(handle);
    return new TextDecoder().decode(new Uint8Array(e.memory.buffer, p, len).slice());
  };

  // Wrong row count (1 row for 2 nodes) -> protocol error, previous rows kept.
  let blendPtr = stage([1, 0]);
  assert.equal(e.air_render_set_blend(handle, blendPtr, 1), STATUS_PROTOCOL_ERROR);
  assert.equal(protocolError(), 'blend-row-count-invalid');
  // Out-of-range codes.
  blendPtr = stage([17, 0, 0, 0]);
  assert.equal(e.air_render_set_blend(handle, blendPtr, 2), STATUS_PROTOCOL_ERROR);
  assert.equal(protocolError(), 'blend-row-invalid');
  blendPtr = stage([0, 2, 0, 0]);
  assert.equal(e.air_render_set_blend(handle, blendPtr, 2), STATUS_PROTOCOL_ERROR);
  assert.equal(protocolError(), 'blend-row-invalid');
  // Valid rows clear the protocol error and build groups.
  blendPtr = stage([1, 0, 0, 0]);
  assert.equal(e.air_render_set_blend(handle, blendPtr, 2), STATUS_OK);
  assert.equal(protocolError(), '');
  assert.equal(e.air_render_build(handle), STATUS_OK);
  assert.equal(e.air_render_group_count(handle), 1);
  // Zero rows clear blend state.
  assert.equal(e.air_render_set_blend(handle, 0, 0), STATUS_OK);
  assert.equal(e.air_render_build(handle), STATUS_OK);
  assert.equal(e.air_render_group_count(handle), 0);
  assert.equal(e.air_render_session_free(handle), 1);

  // Filter ref out of range -> protocol error.
  {
    const bb = new SceneBuilder({ width: 200, height: 120 });
    bb.addElement({
      nodeId: 352,
      rect: [0, 0, 40, 40],
      style: { bgColor: [1, 0, 0, 1], filterRef: 1, filter: [{ type: 'blur', value: 2 }] },
    });
    const d = baseDoc();
    d.tables.filters = [{ steps: [filterStep({ kind: 1, value: 2 })] }];
    const s2 = bb.buildJsScene();
    const r2 = runScene(s2, d, kernel);
    assert.equal(r2.status, STATUS_PROTOCOL_ERROR);
    assert.equal(r2.protocolError, 'filter-ref-out-of-range');
    e.air_render_session_free(r2.handle);
  }
  // Backdrop ref out of range -> protocol error.
  {
    const bb = new SceneBuilder({ width: 200, height: 120 });
    bb.addElement({
      nodeId: 353,
      rect: [0, 0, 40, 40],
      style: {
        bgColor: [1, 0, 0, 1],
        backdropFilterRef: 1,
        backdropFilter: [{ type: 'blur', value: 2 }],
        backdropBlur: 2,
      },
    });
    const d = baseDoc();
    d.tables.backdropFilters = [{ steps: [filterStep({ kind: 1, value: 2 })] }];
    const s2 = bb.buildJsScene();
    const r2 = runScene(s2, d, kernel);
    assert.equal(r2.status, STATUS_PROTOCOL_ERROR);
    assert.equal(r2.protocolError, 'backdrop-filter-ref-out-of-range');
    e.air_render_session_free(r2.handle);
  }
  // Blend row count mismatch in the staging harness -> protocol error.
  {
    const bb = new SceneBuilder({ width: 200, height: 120 });
    bb.addElement({ nodeId: 354, rect: [0, 0, 40, 40], style: { bgColor: [1, 0, 0, 1] } });
    const s2 = bb.buildJsScene();
    const r2 = runKernelTables(kernel, s2.viewport, s2.tables, { blendRows: new Uint32Array(4) });
    assert.equal(r2.statuses.blend, STATUS_PROTOCOL_ERROR);
    // The rejected rows leave the session blend state untouched: the build
    // succeeds with no groups.
    assert.equal(r2.status, 0);
    assert.equal(r2.groupCount, 0);
    e.air_render_session_free(r2.handle);
  }
  // Empty filters table with a filter ref keeps the pre-slice unsupported
  // feature 5 code.
  {
    const bb = new SceneBuilder({ width: 200, height: 120 });
    bb.addElement({
      nodeId: 355,
      rect: [0, 0, 40, 40],
      style: { bgColor: [1, 0, 0, 1], filterRef: 0, filter: [{ type: 'blur', value: 2 }] },
    });
    const d = baseDoc();
    const s2 = bb.buildJsScene();
    const r2 = runScene(s2, d, kernel);
    assert.equal(r2.status, STATUS_UNSUPPORTED_FEATURE);
    assert.equal(r2.unsupportedFeature, 5);
    assert.equal(r2.unsupportedNode, 355);
    e.air_render_session_free(r2.handle);
  }
});
