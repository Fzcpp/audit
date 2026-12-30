// M388 S2f: render-plan core adapter conic / repeating tiled-clipped / unit
// context slice (kernel Cargo feature `abi-v6`, export feature-detection).
//
// Covers:
//   - feature detection: the 4 S2f exports (`air_render_set_context`,
//     `air_render_bg_layer_info_count` / `_ptr` / `_stride_floats` = 12);
//     partial surfaces keep `s2fAvailable` false; stride mismatch / throwing
//     probe fail closed with STRIDE_MISMATCH / STRIDE_PROBE_FAILED;
//   - lower cores (dist-v4 / dist-v3) stay `s2fAvailable: false` and fail
//     closed with kernel features 19 / 22 / 23 (conic / tiled / clipped);
//   - parity vs JS `buildRenderPlan` for repeating tiled / clipped / fallback
//     layers, unit-context stop lengths (em / rem / vw / vh / ch) and
//     `rootFontSize` / `maxGradientRepeatTiles` forwarding;
//   - conic kind 10 parity vs the JS M974 draw view
//     (`applyBackgroundGeometryToPlan(buildRenderPlan(...))`): extra / uvRect /
//     flags / auxHandle / gradient table / mirror, center units and
//     repeating-conic single sweep;
//   - context normalization (JS `normalizeRootFontSize` /
//     `normalizeRepeatTileLimit` semantics), session hygiene across builds and
//     the raw `air_render_set_context` validation contract;
//   - optional standalone abi-v6 kernel wasm (`out/abi-v6/...`, skips when
//     absent) behind synthetic Core ABI 4 probes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  buildRenderPlan,
  packRenderPlan,
} from '../../src/air-runtime/render-plan.mjs';
import {
  applyBackgroundGeometryToPlan,
  conicProceduralParams,
} from '../../src/air-assembly/background-geometry.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RENDER_PLAN_CORE_FEATURE,
  RENDER_PLAN_CORE_S2F_EXPORTS,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const V4_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v4/audit_core.wasm', import.meta.url)));
const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const ABI_V6_WASM_PATH = process.env.AUDIT_RENDER_ABI_V6_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v6', 'audit_render_plan_kernel.wasm');
const ABI_V6_SKIP = existsSync(ABI_V6_WASM_PATH)
  ? false
  : `abi-v6 render kernel wasm not built at ${ABI_V6_WASM_PATH} (cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v6 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, copy to out/abi-v6/audit_render_plan_kernel.wasm)`;

const VP = Object.freeze({ width: 300, height: 200 });
const F32 = Math.fround;

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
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

function abiV6Core() {
  const core = instantiate(new Uint8Array(readFileSync(ABI_V6_WASM_PATH)));
  return {
    exports: {
      ...core.exports,
      air_core_abi_version: () => 4,
      air_core_capabilities: () => 0x7ffe,
    },
    memory: core.memory,
  };
}

function makeAbiV6Adapter() {
  return createRenderPlanCoreAdapter(abiV6Core());
}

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

// Resolver-backed scene (root + one `.card` element) matching the adapter
// staging contract: StyleRecord v2 rows + side tables from the resolver.
function buildScene(declarations, options = {}) {
  nextNodeId = 1;
  const root = el('div', 'root', 1);
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const rect = options.rect || [0, 0, 100, 100];
  const boxes = new Map([
    [root, { x: 0, y: 0, width: VP.width, height: VP.height }],
    [card, { x: rect[0], y: rect[1], width: rect[2], height: rect[3] }],
  ]);
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.card', declarations }]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const input = {
    root,
    viewport: VP,
    styleOf: (node) => res.styles.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    styleRecordV2Of: (node, pseudoName) => resolver.getStyleRecordV2(node, pseudoName === undefined ? null : pseudoName),
    styleRecordV2SideTables: res.sideTablesV2,
    boxExtrasOf: (node) => resolver.getBoxExtras(node),
  };
  if (options.rootFontSize !== undefined) input.rootFontSize = options.rootFontSize;
  if (options.maxGradientRepeatTiles !== undefined) input.maxGradientRepeatTiles = options.maxGradientRepeatTiles;
  return { root, card, boxes, resolver, res, input };
}

function projectItem(item) {
  return {
    kind: Math.round(item.kind),
    role: item.role,
    nodeId: Math.round(item.nodeId),
    rect: item.rect.map(F32),
    radius: item.radius.map(F32),
    flags: item.flags || 0,
    opacity: F32(item.opacity),
    extra: item.extra.map(F32),
    uvRect: item.uvRect ? item.uvRect.map(F32) : null,
    auxHandle: F32(item.auxHandle),
    gradientRepeat: item.gradientRepeat === undefined ? null : item.gradientRepeat,
    gradientFallback: item.gradientFallback === undefined ? null : item.gradientFallback,
    tileIndex: item.tileIndex === undefined ? null : item.tileIndex,
    tileCount: item.tileCount === undefined ? null : item.tileCount,
  };
}

// Parity helper for the repeating / unit-context slice: `buildRenderPlan`
// consumes the same resolver-backed input (v2 rows + side tables) directly.
function assertBuildPlanParity(adapter, input, label, options = {}) {
  const jsPlan = buildRenderPlan(input);
  const out = adapter.buildPlan(input);
  assert.equal(out.itemCount, jsPlan.items.length, `${label}: item count`);
  assert.deepEqual(out.items.map(projectItem), jsPlan.items.map(projectItem), `${label}: items`);
  assert.deepEqual(out.plan.backgroundLayers, jsPlan.backgroundLayers, `${label}: backgroundLayers mirror`);
  assert.equal(out.bgLayerInfoCount, out.items.length, `${label}: bg-layer-info row count`);
  const jsStops = jsPlan.gradTable ? Array.from(jsPlan.gradTable.data) : [];
  const adStops = out.gradTable ? Array.from(out.gradTable.data) : [];
  assert.deepEqual(adStops, jsStops, `${label}: gradient table data`);
  if (options.checkInstances) {
    const jsPacked = packRenderPlan(jsPlan);
    assert.equal(out.instanceCount, jsPacked.instanceCount, `${label}: instance count`);
    assert.equal(out.instances.length, jsPacked.buffer.length, `${label}: instance buffer length`);
    for (let i = 0; i < out.instances.length; i += 1) {
      assert.ok(Math.abs(out.instances[i] - jsPacked.buffer[i]) <= 1e-6, `${label}: instance float ${i}`);
    }
  }
  return { out, jsPlan };
}

// Conic parity helper: the JS runtime emits a linear carrier item that the
// M974 draw view converts to kind 10 via `applyBackgroundGeometryToPlan`; the
// adapter's kernel emits kind 10 directly, so the oracle is the applied plan.
function assertConicParity(adapter, scene, conicGrad, label, options = {}) {
  const input = { ...scene.input, ...(options.input || {}) };
  const out = adapter.buildPlan(input);
  assert.equal(out.itemCount, 1, `${label}: item count`);
  const jsInput = {
    root: scene.root,
    viewport: VP,
    styleOf: (node) => (node === scene.card
      ? { backgroundLayers: [{ type: 'gradient', gradient: conicGrad }] }
      : null),
    layoutOf: (node) => scene.boxes.get(node) || null,
    ...(input.rootFontSize !== undefined ? { rootFontSize: input.rootFontSize } : {}),
  };
  const jsPlan = buildRenderPlan(jsInput);
  const procedural = conicProceduralParams(conicGrad);
  assert.ok(procedural, `${label}: conicProceduralParams`);
  const applied = applyBackgroundGeometryToPlan(jsPlan, new Map([
    [`${scene.card.nodeId}|`, { geometry: null, conic: new Map([[0, procedural]]), viewport: VP }],
  ]));
  assert.equal(applied.changed, true, `${label}: JS applied changed`);
  const jsItem = applied.plan.items[0];
  assert.equal(jsItem.kind, 10, `${label}: JS conic kind`);
  assert.deepEqual(projectItem(out.items[0]), projectItem(jsItem), `${label}: conic item`);
  assert.equal(out.bgLayerInfoCount, 1, `${label}: bg-layer-info rows`);
  const jsStops = jsPlan.gradTable ? Array.from(jsPlan.gradTable.data) : [];
  const adStops = out.gradTable ? Array.from(out.gradTable.data) : [];
  assert.deepEqual(adStops, jsStops, `${label}: gradient table data`);
  // The JS draw view adds `procedural` to the mirror layer; compare the
  // kernel-mirrored fields without it.
  const jsMirror = applied.plan.backgroundLayers.map((entry) => ({
    ...entry,
    layers: entry.layers.map((layer) => {
      const copy = { ...layer };
      delete copy.procedural;
      return copy;
    }),
  }));
  assert.deepEqual(out.plan.backgroundLayers, jsMirror, `${label}: backgroundLayers mirror`);
  return { out, jsPlan, applied };
}

// ---------------------------------------------------------------------------
// 1. Feature detection + lower cores
// ---------------------------------------------------------------------------

test('M388 S2f feature detection: synthetic abi-v6 export surface sets s2fAvailable; partial surfaces stay off; stride probes fail closed', () => {
  const v4 = instantiate(V4_WASM);
  const s2fStubs = {
    air_render_set_context: () => 0,
    air_render_bg_layer_info_count: () => 0,
    air_render_bg_layer_info_ptr: () => 0,
    air_render_bg_layer_info_stride_floats: () => 12,
  };
  const withS2f = (overrides = {}) => createRenderPlanCoreAdapter({
    exports: { ...v4.exports, ...s2fStubs, ...overrides },
    memory: v4.memory,
  });

  const complete = withS2f();
  try {
    assert.equal(complete.s2fAvailable, true);
    assert.equal(complete.describe().s2fAvailable, true);
    assert.ok(Object.isFrozen(complete.describe()));
  } finally {
    complete.dispose();
  }

  // Every single missing S2f export keeps feature detection off.
  for (const name of RENDER_PLAN_CORE_S2F_EXPORTS) {
    const exportsObj = { ...v4.exports, ...s2fStubs };
    delete exportsObj[name];
    const adapter = createRenderPlanCoreAdapter({ exports: exportsObj, memory: v4.memory });
    try {
      assert.equal(adapter.s2fAvailable, false, `missing ${name} keeps s2fAvailable false`);
      assert.equal(adapter.describe().s2fAvailable, false);
    } finally {
      adapter.dispose();
    }
  }

  // Wrong stride fails closed with STRIDE_MISMATCH.
  expectCoreError(
    () => withS2f({ air_render_bg_layer_info_stride_floats: () => 11 }),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'bgLayerInfoFloats' && err.actual === 11 && err.expected === 12,
  );
  // Throwing stride probe maps to STRIDE_PROBE_FAILED.
  expectCoreError(
    () => withS2f({ air_render_bg_layer_info_stride_floats: () => { throw new Error('s2f probe boom'); } }),
    RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
    (err) => err.stride === 's2f',
  );
  // Non-function S2f export keeps the surface off (no probe).
  const nonFunction = createRenderPlanCoreAdapter({
    exports: { ...v4.exports, ...s2fStubs, air_render_set_context: 1 },
    memory: v4.memory,
  });
  try {
    assert.equal(nonFunction.s2fAvailable, false);
  } finally {
    nonFunction.dispose();
  }
});

test('M388 S2f lower cores: dist-v4 / dist-v3 stay s2fAvailable=false and fail closed with features 19 / 22 / 23', () => {
  for (const [label, bytes] of [['v4', V4_WASM], ['v3', V3_WASM]]) {
    const adapter = createRenderPlanCoreAdapter(instantiate(bytes));
    try {
      assert.equal(adapter.s2fAvailable, false, `${label}: s2fAvailable false`);
      assert.equal(adapter.describe().s2fAvailable, false, `${label}: describe s2fAvailable false`);
      const cases = [
        ['conic', { 'background-image': 'conic-gradient(rgb(255, 0, 0), rgb(0, 0, 255))' }, RENDER_PLAN_CORE_FEATURE.BG_LAYER_CONIC],
        ['tiled', { 'background-image': 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 20%, rgb(0, 0, 255) 60%)' }, RENDER_PLAN_CORE_FEATURE.BG_LAYER_REPEATING_TILED],
        ['clipped', { 'background-image': 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 50%, rgb(0, 0, 255) 150%)' }, RENDER_PLAN_CORE_FEATURE.BG_LAYER_REPEATING_CLIPPED],
      ];
      for (const [name, declarations, feature] of cases) {
        const scene = buildScene(declarations);
        expectCoreError(
          () => adapter.buildPlan(scene.input),
          RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
          (err) => err.feature === feature && err.nodeId === scene.card.nodeId,
        );
      }
    } finally {
      adapter.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Standalone abi-v6 kernel: binding + raw context contract
// ---------------------------------------------------------------------------

test('M388 S2f standalone abi-v6 kernel: synthetic Core ABI 4 probes detect s2f (s2d + s2e) and air_render_set_context validates', { skip: ABI_V6_SKIP }, () => {
  const core = abiV6Core();
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    assert.equal(adapter.coreAbiVersion, 4);
    assert.equal(adapter.capabilities, 0x7ffe);
    assert.equal(adapter.s2dAvailable, true);
    assert.equal(adapter.s2eAvailable, true);
    assert.equal(adapter.s2fAvailable, true);
    assert.equal(adapter.describe().s2fAvailable, true);
  } finally {
    adapter.dispose();
  }
  // Raw kernel `air_render_set_context` validation contract.
  const e = core.exports;
  const handle = e.air_render_session_new() >>> 0;
  assert.notEqual(handle, 0);
  try {
    assert.equal(e.air_render_set_context(0, 16, 512) >>> 0, 1, 'invalid handle -> INVALID_HANDLE');
    assert.equal(e.air_render_set_context(handle, Number.NaN, 512) >>> 0, 4, 'NaN root font -> INVALID_ARGUMENT');
    assert.equal(e.air_render_set_context(handle, Infinity, 512) >>> 0, 4, 'Inf root font -> INVALID_ARGUMENT');
    assert.equal(e.air_render_set_context(handle, -1, 512) >>> 0, 4, 'negative root font -> INVALID_ARGUMENT');
    assert.equal(e.air_render_set_context(handle, 32, 0) >>> 0, 0, 'tiles 0 -> default 512');
    assert.equal(e.air_render_set_context(handle, 0, 99999) >>> 0, 0, 'tiles > 4096 -> clamped');
  } finally {
    e.air_render_session_free(handle);
  }
});

// ---------------------------------------------------------------------------
// 3. Repeating tiled / clipped / fallback parity vs JS buildRenderPlan
// ---------------------------------------------------------------------------

test('M388 S2f parity: repeating tiled linear layers match JS buildRenderPlan (20%/60%, px 10/50, -20%/30%, 90%/130%)', { skip: ABI_V6_SKIP }, () => {
  const adapter = makeAbiV6Adapter();
  try {
    const cases = [
      ['red 20% blue 60%', 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 20%, rgb(0, 0, 255) 60%)', 3],
      ['red 10px blue 50px', 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 10px, rgb(0, 0, 255) 50px)', 4],
      ['red -20% blue 30%', 'repeating-linear-gradient(90deg, rgb(255, 0, 0) -20%, rgb(0, 0, 255) 30%)', 2],
      ['red 90% blue 130%', 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 90%, rgb(0, 0, 255) 130%)', 4],
    ];
    for (const [label, decl, expectedTiles] of cases) {
      const scene = buildScene({ 'background-image': decl });
      const { out } = assertBuildPlanParity(adapter, scene.input, `tiled ${label}`, { checkInstances: true });
      assert.equal(out.itemCount, expectedTiles, `${label}: tile count`);
      assert.equal(out.bgLayerInfoRows.length, expectedTiles, `${label}: info rows`);
      for (let i = 0; i < expectedTiles; i += 1) {
        assert.equal(out.items[i].gradientRepeat, 'tiles', `${label}: tile ${i} gradientRepeat`);
        assert.equal(out.items[i].tileIndex, i, `${label}: tile ${i} tileIndex`);
        assert.equal(out.items[i].tileCount, expectedTiles, `${label}: tile ${i} tileCount`);
        assert.equal(out.items[i].flags, 0, `${label}: tile ${i} flags`);
        assert.equal(out.items[i].auxHandle, -1, `${label}: tile ${i} auxHandle`);
      }
      const layer = out.plan.backgroundLayers[0].layers[0];
      assert.equal(layer.paint, 'tiles');
      assert.equal(layer.repeat, true);
      assert.equal(layer.gradientRepeat, 'tiles');
      assert.equal(layer.tileCount, expectedTiles);
      assert.equal(layer.itemIndex, 0);
      assert.equal(layer.itemCount, expectedTiles);
    }
  } finally {
    adapter.dispose();
  }
});

test('M388 S2f parity: repeating clipped ramp (50%/150%) and inBoxOrdered single repeat (0%/100%) match JS', { skip: ABI_V6_SKIP }, () => {
  const adapter = makeAbiV6Adapter();
  try {
    // Clipped: period 1 >= 1-eps -> one item flags 0 with the sliced ramp.
    const clipped = buildScene({ 'background-image': 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 50%, rgb(0, 0, 255) 150%)' });
    const clippedOut = assertBuildPlanParity(adapter, clipped.input, 'repeating clipped 50%/150%', { checkInstances: true }).out;
    assert.equal(clippedOut.itemCount, 1);
    assert.equal(clippedOut.items[0].flags, 0);
    assert.equal(clippedOut.items[0].gradientRepeat, 'clipped');
    const clippedLayer = clippedOut.plan.backgroundLayers[0].layers[0];
    assert.equal(clippedLayer.paint, 'single');
    assert.equal(clippedLayer.repeat, true);
    assert.equal(clippedLayer.gradientRepeat, 'clipped');

    // inBoxOrdered: stops span [0, 1] with period >= 1 -> single repeat item
    // flags 8; the JS mirror carries no `gradientRepeat` field.
    const inBox = buildScene({ 'background-image': 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%)' });
    const inBoxOut = assertBuildPlanParity(adapter, inBox.input, 'inBoxOrdered 0%/100%', { checkInstances: true }).out;
    assert.equal(inBoxOut.itemCount, 1);
    assert.equal(inBoxOut.items[0].flags, 8);
    assert.equal(inBoxOut.items[0].gradientRepeat, undefined);
    const inBoxLayer = inBoxOut.plan.backgroundLayers[0].layers[0];
    assert.equal(inBoxLayer.paint, 'single');
    assert.equal(inBoxLayer.repeat, true);
    assert.equal('gradientRepeat' in inBoxLayer, false);
  } finally {
    adapter.dispose();
  }
});

test('M388 S2f parity: repeating fallbacks (angled, rounded-corners, tile-budget, zero-period, radial cycle-phase, ch length-unresolved) match JS', { skip: ABI_V6_SKIP }, () => {
  const adapter = makeAbiV6Adapter();
  try {
    const linearRepeat = 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 20%, rgb(0, 0, 255) 60%)';
    const cases = [
      ['angled-repeating', { 'background-image': 'repeating-linear-gradient(45deg, rgb(255, 0, 0) 20%, rgb(0, 0, 255) 60%)' }, {}, 'angled-repeating', false],
      ['rounded-corners', { 'background-image': linearRepeat, 'border-radius': '6px' }, {}, 'rounded-corners', false],
      ['tile-budget', { 'background-image': linearRepeat }, { maxGradientRepeatTiles: 2 }, 'tile-budget', false],
      ['zero-period', { 'background-image': 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 50%, rgb(0, 0, 255) 50%)' }, {}, 'zero-period', false],
      ['radial cycle-phase', { 'background-image': 'repeating-radial-gradient(rgb(255, 0, 0) 10%, rgb(0, 0, 255) 30%)' }, {}, 'cycle-phase', true],
      ['ch length-unresolved', { 'background-image': 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 2ch, rgb(0, 0, 255) 100%)' }, {}, 'length-stop-unresolved', false],
    ];
    for (const [label, declarations, options, expectedFallback, radial] of cases) {
      const scene = buildScene(declarations, options);
      const { out } = assertBuildPlanParity(adapter, scene.input, `fallback ${label}`, { checkInstances: true });
      assert.equal(out.itemCount, 1, `${label}: single fallback item`);
      assert.equal(out.items[0].flags, 8, `${label}: GRADIENT_REPEAT flag`);
      assert.equal(out.items[0].gradientRepeat, 'fallback', `${label}: item gradientRepeat`);
      assert.equal(out.items[0].gradientFallback, expectedFallback, `${label}: item gradientFallback`);
      const layer = out.plan.backgroundLayers[0].layers[0];
      assert.equal(layer.paint, 'fallback', `${label}: mirror paint`);
      assert.equal(layer.gradientRepeat, 'fallback', `${label}: mirror gradientRepeat`);
      assert.equal(layer.gradientFallback, expectedFallback, `${label}: mirror gradientFallback`);
      assert.equal(layer.itemIndex, 0);
      assert.equal(layer.itemCount, 1);
      if (radial) assert.equal(out.items[0].kind, 3, 'radial fallback keeps RADIAL_GRAD kind');
    }

    // Radial scaled (unphased, period < 1) -> paint/repeat 'scaled'.
    const scaled = buildScene({ 'background-image': 'repeating-radial-gradient(rgb(255, 0, 0) 0%, rgb(0, 0, 255) 30%)' });
    const scaledOut = assertBuildPlanParity(adapter, scaled.input, 'radial scaled', { checkInstances: true }).out;
    assert.equal(scaledOut.itemCount, 1);
    assert.equal(scaledOut.items[0].kind, 3);
    assert.equal(scaledOut.items[0].flags, 8);
    assert.equal(scaledOut.items[0].gradientRepeat, 'scaled');
    const scaledLayer = scaledOut.plan.backgroundLayers[0].layers[0];
    assert.equal(scaledLayer.paint, 'scaled');
    assert.equal(scaledLayer.gradientRepeat, 'scaled');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Unit / context resolution parity
// ---------------------------------------------------------------------------

test('M388 S2f parity: unit-context stop lengths (em / rem / vw / vh / ch) match JS and forward rootFontSize', { skip: ABI_V6_SKIP }, () => {
  const adapter = makeAbiV6Adapter();
  try {
    const cases = [
      ['em', { 'font-size': '20px', 'background-image': 'linear-gradient(180deg, rgb(255, 0, 0) 2em, rgb(0, 0, 255) 100%)' }, { rootFontSize: 32 }, 0.4],
      ['rem', { 'background-image': 'linear-gradient(180deg, rgb(255, 0, 0) 1rem, rgb(0, 0, 255) 100%)' }, { rootFontSize: 32 }, 0.32],
      ['vw/vh', { 'background-image': 'linear-gradient(180deg, rgb(255, 0, 0) 10vw, rgb(0, 0, 255) 10vh)' }, {}, 0.3],
      ['ch non-repeating', { 'background-image': 'linear-gradient(180deg, rgb(255, 0, 0) 2ch, rgb(0, 0, 255) 100%)' }, {}, 0],
    ];
    for (const [label, declarations, options, expectedOffset] of cases) {
      const scene = buildScene(declarations, options);
      const { out } = assertBuildPlanParity(adapter, scene.input, `unit ${label}`, { checkInstances: true });
      const stops = Array.from(out.gradTable.data).filter((_, i) => i % 8 === 4);
      assert.ok(Math.abs(stops[0] - expectedOffset) <= 1e-6, `${label}: first stop offset ${stops[0]} != ${expectedOffset}`);
    }
    // Context persistence: the same session observes a new rootFontSize on the
    // next build (rem stop scales 32px -> 16px).
    const rem32 = buildScene({ 'background-image': 'linear-gradient(180deg, rgb(255, 0, 0) 1rem, rgb(0, 0, 255) 100%)' }, { rootFontSize: 32 });
    const first = adapter.buildPlan(rem32.input);
    const rem16 = buildScene({ 'background-image': 'linear-gradient(180deg, rgb(255, 0, 0) 1rem, rgb(0, 0, 255) 100%)' });
    const second = adapter.buildPlan(rem16.input);
    const firstStop = Array.from(first.gradTable.data).filter((_, i) => i % 8 === 4)[0];
    const secondStop = Array.from(second.gradTable.data).filter((_, i) => i % 8 === 4)[0];
    assert.ok(Math.abs(firstStop - 0.32) <= 1e-6, `rootFontSize 32 -> ${firstStop}`);
    assert.ok(Math.abs(secondStop - 0.16) <= 1e-6, `default rootFontSize 16 -> ${secondStop}`);
  } finally {
    adapter.dispose();
  }
});

test('M388 S2f context normalization: invalid rootFontSize / maxGradientRepeatTiles fall back to JS defaults, floor and clamp', { skip: ABI_V6_SKIP }, () => {
  const adapter = makeAbiV6Adapter();
  try {
    const linearRepeat = 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 20%, rgb(0, 0, 255) 60%)';
    // Invalid rootFontSize (NaN / negative / string) normalizes to 16 (JS
    // normalizeRootFontSize), so the rem stop resolves 16px / 100 = 0.16.
    for (const bad of [Number.NaN, -4, 'nope']) {
      const scene = buildScene({ 'background-image': 'linear-gradient(180deg, rgb(255, 0, 0) 1rem, rgb(0, 0, 255) 100%)' }, { rootFontSize: bad });
      const out = adapter.buildPlan(scene.input);
      const stop = Array.from(out.gradTable.data).filter((_, i) => i % 8 === 4)[0];
      assert.ok(Math.abs(stop - 0.16) <= 1e-6, `rootFontSize ${String(bad)} -> ${stop}`);
    }
    // Tile budget: 0 / invalid -> default 512 (3 tiles), 2 -> tile-budget
    // fallback, 99999 -> clamped to 4096 (3 tiles), 1.9 -> floor 1 (fallback).
    for (const [budget, expectedItems, expectedFallback] of [
      [0, 3, undefined],
      ['x', 3, undefined],
      [2, 1, 'tile-budget'],
      [99999, 3, undefined],
      [1.9, 1, 'tile-budget'],
    ]) {
      const scene = buildScene({ 'background-image': linearRepeat }, { maxGradientRepeatTiles: budget });
      const out = adapter.buildPlan(scene.input);
      assert.equal(out.itemCount, expectedItems, `tile budget ${String(budget)}: items`);
      assert.equal(out.items[0].gradientFallback, expectedFallback, `tile budget ${String(budget)}: fallback`);
    }
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Conic parity vs the JS M974 draw view
// ---------------------------------------------------------------------------

test('M388 S2f conic parity: kind 10 item, mirror and gradient table match the JS M974 applyBackgroundGeometryToPlan view', { skip: ABI_V6_SKIP }, () => {
  const adapter = makeAbiV6Adapter();
  try {
    const cases = [
      [
        'from -90deg',
        { 'background-image': 'conic-gradient(from -90deg, rgb(255, 0, 0) 40%, rgba(0, 0, 0, 0.14) 0%)' },
        { type: 'conic', angle: -90, descriptor: null, stops: [
          { color: [1, 0, 0, 1], position: 0.4 },
          { color: [0, 0, 0, 0.14], position: 0 },
        ] },
      ],
      [
        'from 45deg at 30% 70%',
        { 'background-image': 'conic-gradient(from 45deg at 30% 70%, rgb(255, 0, 0), rgb(0, 0, 255))' },
        { type: 'conic', angle: 45, descriptor: 'at 30% 70%', stops: [
          { color: [1, 0, 0, 1], position: 0 },
          { color: [0, 0, 1, 1], position: 1 },
        ] },
      ],
      [
        'default',
        { 'background-image': 'conic-gradient(rgb(255, 0, 0), rgb(0, 0, 255))' },
        { type: 'conic', angle: 0, descriptor: null, stops: [
          { color: [1, 0, 0, 1], position: 0 },
          { color: [0, 0, 1, 1], position: 1 },
        ] },
      ],
    ];
    for (const [label, declarations, conicGrad] of cases) {
      const scene = buildScene(declarations);
      const { out } = assertConicParity(adapter, scene, conicGrad, `conic ${label}`);
      assert.equal(out.items[0].kind, 10, `${label}: CONIC_GRAD kind`);
      assert.equal(out.items[0].role, 'gradient');
      assert.equal(out.items[0].flags, 0);
      assert.equal(out.items[0].auxHandle, -1);
      assert.equal(out.items[0].uvRect[1], 2, `${label}: uvRect stopCount`);
      const layer = out.plan.backgroundLayers[0].layers[0];
      assert.equal(layer.paint, 'single');
      assert.equal(layer.repeat, false);
      assert.equal(layer.itemIndex, 0);
      assert.equal(layer.itemCount, 1);
    }
  } finally {
    adapter.dispose();
  }
});

test('M388 S2f conic: center unit matrix (percent / em / rem / vw / vh / ch) and repeating-conic single sweep', { skip: ABI_V6_SKIP }, () => {
  const adapter = makeAbiV6Adapter();
  try {
    // 100x100 card: percent 30%/70% -> 30/70.
    const pct = buildScene({ 'background-image': 'conic-gradient(from 45deg at 30% 70%, rgb(255, 0, 0), rgb(0, 0, 255))' });
    const pctOut = adapter.buildPlan(pct.input);
    assert.equal(pctOut.itemCount, 1);
    assert.equal(pctOut.items[0].kind, 10);
    assert.deepEqual(pctOut.items[0].extra.map(F32), [45, 30, 70, 0].map(F32));

    // Unit matrix: em 2 x 20 = 40; rem 1 x 32 = 32; vw 10% of 300 = 30;
    // vh 10% of 200 = 20; ch 4 x 0.5 x 20 = 40 (JS conicCenterAxisPx).
    const cases = [
      ['em/rem', { 'font-size': '20px', 'background-image': 'conic-gradient(from 45deg at 2em 1rem, rgb(255, 0, 0), rgb(0, 0, 255))' }, { rootFontSize: 32 }, [45, 40, 32, 0]],
      ['vw/vh', { 'background-image': 'conic-gradient(at 10vw 10vh, rgb(255, 0, 0), rgb(0, 0, 255))' }, {}, [0, 30, 20, 0]],
      ['ch', { 'font-size': '20px', 'background-image': 'conic-gradient(at 4ch 2ch, rgb(255, 0, 0), rgb(0, 0, 255))' }, {}, [0, 40, 20, 0]],
    ];
    for (const [label, declarations, options, expectedExtra] of cases) {
      const scene = buildScene(declarations, options);
      const out = adapter.buildPlan(scene.input);
      assert.equal(out.itemCount, 1, `${label}: item count`);
      assert.equal(out.items[0].kind, 10, `${label}: conic kind`);
      for (let k = 0; k < 4; k += 1) {
        assert.ok(Math.abs(out.items[0].extra[k] - expectedExtra[k]) <= 1e-3, `${label}: extra[${k}] ${out.items[0].extra[k]} != ${expectedExtra[k]}`);
      }
    }

    // Repeating-conic (UST1 kind 6) uses the pinned M974 approximation: one
    // single sweep, flags 0, mirror repeat false.
    const repeat = buildScene({ 'background-image': 'repeating-conic-gradient(rgb(255, 0, 0) 0%, rgb(0, 0, 255) 50%)' });
    const repeatOut = adapter.buildPlan(repeat.input);
    assert.equal(repeatOut.itemCount, 1);
    assert.equal(repeatOut.items[0].kind, 10);
    assert.equal(repeatOut.items[0].flags, 0);
    assert.equal(repeatOut.bgLayerInfoCount, 1);
    const repeatLayer = repeatOut.plan.backgroundLayers[0].layers[0];
    assert.equal(repeatLayer.paint, 'single');
    assert.equal(repeatLayer.repeat, false);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 6. Session hygiene: stale bg-layer-info rows / item metadata cleared
// ---------------------------------------------------------------------------

test('M388 S2f session hygiene: bg-layer-info rows and gradient item metadata do not leak across builds', { skip: ABI_V6_SKIP }, () => {
  const adapter = makeAbiV6Adapter();
  try {
    const tiled = buildScene({ 'background-image': 'repeating-linear-gradient(90deg, rgb(255, 0, 0) 20%, rgb(0, 0, 255) 60%)' });
    const first = adapter.buildPlan(tiled.input);
    assert.equal(first.itemCount, 3);
    assert.equal(first.bgLayerInfoCount, 3);
    assert.equal(first.plan.backgroundLayers.length, 1);
    assert.equal(first.items[0].gradientRepeat, 'tiles');

    const plain = buildScene({ 'background-color': 'rgb(9, 9, 9)' });
    const second = adapter.buildPlan(plain.input);
    assert.equal(second.itemCount, 1);
    assert.equal(second.bgLayerInfoCount, 0, 'stale bg-layer-info rows cleared on the next build');
    assert.deepEqual(second.plan.backgroundLayers, [], 'stale backgroundLayers mirror cleared');
    assert.equal(second.items[0].kind, 1);
    assert.equal(second.items[0].gradientRepeat, undefined, 'no stale item gradientRepeat');
    assert.equal(second.items[0].gradientFallback, undefined, 'no stale item gradientFallback');
    assert.equal(second.items[0].tileIndex, undefined, 'no stale item tileIndex');
    assert.equal(second.items[0].tileCount, undefined, 'no stale item tileCount');

    // Rebuild the tiled scene on the same persistent session: parity again.
    const third = adapter.buildPlan(tiled.input);
    assert.equal(third.itemCount, first.itemCount);
    assert.equal(third.bgLayerInfoCount, first.bgLayerInfoCount);
    assert.deepEqual(third.plan.backgroundLayers, first.plan.backgroundLayers);
    assert.deepEqual(third.items.map(projectItem), first.items.map(projectItem));
  } finally {
    adapter.dispose();
  }
});
