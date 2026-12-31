// M259: production render-plan core staging adapter tests (src/air-runtime/render-plan-core.mjs).
//
// Covers:
//   - core binding validation (Core ABI 2/3, RENDER + RENDER_EXT, memory,
//     52/55 render export profiles, strides, dispose; M368 S2d feature
//     detection reports `s2dAvailable: false` for the dist-v2/v3 cores so
//     resource pre-scan stays fail-closed — see render-plan-core-s2d.test.mjs);
//   - real StyleResolver rev1 rows -> kernel parity vs the JS oracle
//     (items / item matrices / instances / batches / gradient table) for plain
//     box+border, dashed per-side borders, box-shadow, transform/origin,
//     legacy + backgroundLayers gradients, blur filter, backdrop blur,
//     text glyphs + glyph stroke + text-shadow target 2, clip-path clip table;
//   - rev1 acceptance on Core ABI 3 and documented rev1->rev0 downgrade on
//     Core ABI 2 (identical outputs); host-owned word 115/116/118 stripping;
//     word 119 (images) policy per M255;
//   - kernel feature-code fail-closed matrix (features 1..15, 24) + protocol
//     error mapping;
//   - adapter pre-scan matrix (pseudo, residual legacy extras, resources,
//     animation sampling, text features, baked transform, legacy channels,
//     missing/rev1-invalid rows);
//   - Core ABI v3 handoff segment path (STYLE_ROWS / STYLE_UST1 /
//     LAYOUT_TREE_LINKS + LAYOUT_CHILDREN) parity with the staged word path and
//     fail-closed handoff errors.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import {
  buildRenderPlan,
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan.mjs';
import {
  RENDER_PLAN_CORE_CAPABILITY,
  RENDER_PLAN_CORE_ERROR,
  RENDER_PLAN_CORE_FEATURE,
  RENDER_PLAN_CORE_STATUS,
  RENDER_PLAN_CORE_STRIDE_PROBES,
  RENDER_PLAN_CORE_STRIDES,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
  isRenderPlanCoreAdapter,
  normalizeStyleRowForKernel,
  preparePlanInput,
  resolveRuntimeRenderPlanCore,
} from '../../src/air-runtime/render-plan-core.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  decodeStyleRecordV2Strict,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
} from '../../src/air-contracts/style-record-v2.mjs';
import { groupInstances, ClipShapeTableBuilder } from '../../src/air-render/batch.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';

const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const V2_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url)));
const V1_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
const RENDER_STANDALONE_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm', import.meta.url)));

const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });
const F32 = Math.fround;

const scratchF32 = new Float32Array(1);
const scratchU32 = new Uint32Array(scratchF32.buffer);
function f32Bits(value) {
  scratchF32[0] = F32(value);
  return scratchU32[0] >>> 0;
}

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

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

function buildFixture(rules, options = {}) {
  resetIds();
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  let text = null;
  if (options.text) {
    text = textNode(options.textContent || 'Hi');
    text.parentNode = card;
    card.childNodes.push(text);
    if (options.extraChildren) {
      for (const child of options.extraChildren(card)) card.childNodes.push(child);
    }
  }
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
  ]);
  if (text) boxes.set(text, { x: 12, y: 24, width: 60, height: 16 });
  const layoutOf = (node) => boxes.get(node) || null;
  const input = {
    root,
    styleOf: (node) => res.styles.get(node) || null,
    layoutOf,
    viewport: VP,
    styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
    styleRecordV2SideTables: res.sideTablesV2,
  };
  return { root, card, text, resolver, res, boxes, input };
}

function makeAdapter(core = V3_CORE) {
  return createRenderPlanCoreAdapter(core);
}

function withAdapters(fn) {
  const v3 = makeAdapter(V3_CORE);
  const v2 = makeAdapter(V2_CORE);
  try {
    return fn({ v3, v2 });
  } finally {
    v3.dispose();
    v2.dispose();
  }
}

function approxEqual(a, b, eps = 1e-6) {
  return Math.abs(a - b) <= eps;
}
function arraysApprox(a, b, eps = 1e-6) {
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (!approxEqual(a[i], b[i], eps)) return false;
  return true;
}

function projectItem(item) {
  return {
    kind: Math.round(item.kind),
    role: item.role,
    nodeId: Math.round(item.nodeId),
    rect: item.rect.map(F32),
    radius: item.radius.map(F32),
    radiusY: item.radiusY ? item.radiusY.map(F32) : null,
    color: item.color.map(F32),
    borderColor: item.borderColor.map(F32),
    borderWidth: F32(item.borderWidth),
    clipRect: item.clipRect ? item.clipRect.map(F32) : null,
    textureRef: item.textureRef === null || item.textureRef === undefined ? null : F32(item.textureRef),
    texOrAtlasPage: Math.round(item.texOrAtlasPage || 0),
    glyphUvs: item.glyphUvs ? item.glyphUvs.map(F32) : null,
    uvRect: item.uvRect ? item.uvRect.map(F32) : null,
    auxHandle: item.role === 'filter' || item.role === 'backdrop-blur' ? item.auxHandle : undefined,
    flags: (item.flags || 0) & ~128,
    opacity: F32(item.opacity),
    extra: item.extra.map(F32),
    borderWidths: item.borderWidths ? item.borderWidths.map(F32) : null,
    aExtra: item.aExtra ? item.aExtra.map(F32) : null,
    borderStyle: item.borderStyle === null || item.borderStyle === undefined ? null : Math.round(item.borderStyle),
    textStroke: item.textStroke
      ? { width: F32(item.textStroke.width), color: item.textStroke.color.map(F32) }
      : null,
  };
}

function normalizeJsBatch(b) {
  return {
    firstInstance: b.firstInstance,
    instanceCount: b.instanceCount,
    kind: b.kind,
    texturePage: b.texturePage,
    hasGradient: Boolean(b.hasGradient),
    hasClipPath: Boolean(b.hasClipPath),
    byteOffset: b.byteOffset,
    byteLength: b.byteLength,
  };
}

function assertParity(adapter, input, label) {
  const jsPlan = buildRenderPlan(input);
  const jsPacked = packRenderPlan(jsPlan);
  const jsBatches = groupInstances(jsPacked.buffer, jsPacked.instanceCount).batches.map(normalizeJsBatch);
  const out = adapter.buildPlan(input);
  assert.equal(out.itemCount, jsPlan.items.length, `${label}: item count`);
  assert.deepEqual(out.items.map(projectItem), jsPlan.items.map(projectItem), `${label}: item rows`);
  // Item matrices vs renderPlanItemToInstanceFields aMatLoc1/aMatLoc2.
  for (let i = 0; i < jsPlan.items.length; i += 1) {
    const fields = renderPlanItemToInstanceFields(jsPlan.items[i]);
    const expectedMatrix = [...fields.aMatLoc1, ...fields.aMatLoc2.slice(0, 2)].map(F32);
    assert.ok(arraysApprox(out.itemMatrices[i].matrix, expectedMatrix), `${label}: item ${i} matrix`);
    if (out.itemMatrices[i].origin[0] !== 0 || out.itemMatrices[i].origin[1] !== 0) {
      assert.ok(arraysApprox(out.itemMatrices[i].origin, fields.aMatLoc2.slice(2, 4).map(F32)), `${label}: item ${i} origin`);
    }
  }
  assert.equal(out.instanceCount, jsPacked.instanceCount, `${label}: instance count`);
  assert.equal(out.instances.length, jsPacked.buffer.length, `${label}: instance buffer length`);
  for (let i = 0; i < out.instances.length; i += 1) {
    assert.ok(approxEqual(out.instances[i], jsPacked.buffer[i], 1e-6), `${label}: instance float ${i} ${out.instances[i]} != ${jsPacked.buffer[i]}`);
  }
  assert.deepEqual(out.batches, jsBatches, `${label}: batches`);
  if (jsPlan.gradTable === null) {
    assert.equal(out.gradTable, null, `${label}: gradTable null`);
  } else {
    assert.ok(out.gradTable, `${label}: gradTable present`);
    assert.equal(out.gradTable.width, jsPlan.gradTable.width, `${label}: gradTable width`);
    assert.equal(out.gradTable.height, 1);
    assert.equal(out.gradTable.stopCount, jsPlan.gradTable.stopCount, `${label}: gradTable stopCount`);
    assert.equal(out.gradTable.usedTexels, jsPlan.gradTable.usedTexels, `${label}: gradTable usedTexels`);
    assert.equal(out.gradTable.version, jsPlan.gradTable.version, `${label}: gradTable version`);
    assert.equal(out.gradTable.data.length, jsPlan.gradTable.data.length, `${label}: gradTable data len`);
    for (let i = 0; i < out.gradTable.data.length; i += 1) {
      assert.ok(approxEqual(out.gradTable.data[i], jsPlan.gradTable.data[i], 1e-6), `${label}: gradTable float ${i}`);
    }
  }
  assert.equal(out.packed.instanceCount, out.instanceCount, `${label}: packed instanceCount`);
  assert.equal(out.packed.strideFloats, 44);
  assert.equal(out.packed.floatLength, out.instances.length);
  assert.equal(out.plan.itemCount, out.items.length);
  assert.equal(out.drawPlan.itemCount, out.drawItemCount);
  return { out, jsPlan, jsPacked, jsBatches };
}

function syntheticRow(overrides = {}) {
  const row = new Uint32Array(128);
  row[1] = 2; // STYLE_V2_ENUM.display.block
  row[92] = f32Bits(1); // background-color alpha 1
  for (const [index, value] of Object.entries(overrides)) row[Number(index)] = value >>> 0;
  return row;
}

function syntheticInput(row, extra = {}) {
  resetIds();
  const root = el('div', 'root');
  const input = {
    root,
    styleOf: () => ({ bgColor: [0.2, 0.3, 0.4, 1] }),
    layoutOf: (node) => (node === root ? { x: 0, y: 0, width: 50, height: 50 } : null),
    viewport: VP,
    styleRecordV2Of: () => row,
    ...extra,
  };
  return input;
}

const TEXT_PROVIDER = () => ({
  runs: [{
    text: 'Hi',
    rect: [12, 24, 60, 16],
    color: [1, 1, 1, 1],
    glyphs: [
      { rect: [12, 24, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
      { rect: [22, 24, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
    ],
  }],
});

// ---------------------------------------------------------------------------
// Core binding validation
// ---------------------------------------------------------------------------

test('M259 core binding validation: Core ABI 2/3 profiles, capability mask, memory, exports and strides', () => {
  const v3 = makeAdapter(V3_CORE);
  assert.equal(isRenderPlanCoreAdapter(v3), true);
  assert.equal(isRenderPlanCoreAdapter({}), false);
  assert.equal(v3.mode, 'core');
  assert.equal(v3.namespace, 'render');
  assert.equal(v3.abiVersion, 3);
  assert.equal(v3.coreAbiVersion, 3);
  assert.equal(v3.capabilities, 0x1ffe);
  assert.equal(v3.handoffAvailable, true);
  // M368 S2d: dist-v3 core has no abi-v5 exports -> resource staging stays
  // feature-detected off (IMG/SVG/background-image keep failing closed).
  assert.equal(v3.s2dAvailable, false);
  // M377 S2e: dist-v3 core has no abi-v4 exports -> blend staging / group +
  // filter-state decode stay feature-detected off (mix-blend/isolation keep
  // failing closed pre-scan).
  assert.equal(v3.s2eAvailable, false);
  // M388 S2f: dist-v3 core has no abi-v6 exports -> context staging and
  // bg-layer-info decode stay feature-detected off (conic / repeating
  // backgroundLayers keep failing closed with kernel features 19 / 22 / 23).
  assert.equal(v3.s2fAvailable, false);
  assert.equal(v3.describe().s2fAvailable, false);
  // M394 S2i: dist-v3 core has no abi-v7 exports -> per-item instance-range
  // decode and the kernel-expanded instance stream stay feature-detected off
  // (the 1:1 item<->instance behavior is kept; see render-plan-core-s2i.test.mjs).
  assert.equal(v3.s2iAvailable, false);
  assert.equal(v3.describe().s2iAvailable, false);
  assert.equal(v3.requiredExports.length, 55);
  assert.equal(v3.disposed, false);
  assert.ok(Object.isFrozen(v3.describe()));
  assert.deepEqual({ ...v3.describe() }, {
    schema: 'render-plan-core/1',
    mode: 'core',
    namespace: 'render',
    abiVersion: 3,
    coreAbiVersion: 3,
    capabilities: 0x1ffe,
    handoffAvailable: true,
    s2dAvailable: false,
    s2eAvailable: false,
    requiredExportCount: 55,
    disposed: false,
  });
  assert.equal(v3.hasCapability(RENDER_PLAN_CORE_CAPABILITY.RENDER), true);
  assert.equal(v3.hasCapability(RENDER_PLAN_CORE_CAPABILITY.RENDER_EXT), true);
  assert.equal(v3.hasCapability(RENDER_PLAN_CORE_CAPABILITY.ARENA_HANDOFF), true);

  const v2 = makeAdapter(V2_CORE);
  assert.equal(v2.coreAbiVersion, 2);
  assert.equal(v2.capabilities, 0xffe);
  assert.equal(v2.requiredExports.length, 52);
  assert.equal(v2.handoffAvailable, false);
  assert.equal(v2.s2dAvailable, false);
  assert.equal(v2.s2eAvailable, false);
  assert.equal(v2.s2fAvailable, false);
  assert.equal(v2.s2iAvailable, false);
  assert.equal(v2.hasCapability(RENDER_PLAN_CORE_CAPABILITY.RENDER_EXT), true);

  // Core ABI 1 (caps 0x7e) is rejected: render kernel staging requires ABI 2 or 3.
  expectCoreError(() => createRenderPlanCoreAdapter(instantiate(V1_WASM)), RENDER_PLAN_CORE_ERROR.CORE_ABI_VERSION_UNSUPPORTED, (err) => err.abiVersion === 1);
  // Standalone render kernel wasm (43 exports, no core probes) fails closed.
  expectCoreError(() => createRenderPlanCoreAdapter(instantiate(RENDER_STANDALONE_WASM)), RENDER_PLAN_CORE_ERROR.CORE_PROBES_MISSING, (err) => err.missing.includes('air_core_abi_version'));
  // ABI 3 profile constants / stride matrix align with the real dist-v3 exports.
  assert.equal(v3.requiredExports.length, 55);
  for (const key of Object.keys(RENDER_PLAN_CORE_STRIDES)) {
    assert.equal(V3_CORE.exports[RENDER_PLAN_CORE_STRIDE_PROBES[key]](), RENDER_PLAN_CORE_STRIDES[key], `stride probe ${key}`);
  }

  // Capability mask missing RENDER_EXT (0x800) fails closed.
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...V3_CORE.exports, air_core_capabilities: () => 0x68 },
      memory: V3_CORE.memory,
    }),
    RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
    (err) => err.requiredBit === 0x800,
  );
  // Capability mask missing the RENDER bit fails closed.
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...V3_CORE.exports, air_core_capabilities: () => 0x800 },
      memory: V3_CORE.memory,
    }),
    RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
    (err) => err.requiredBit === 0x8,
  );
  // Unknown capability bits / reserved bit rejected through capability-router.
  for (const mask of [0x1ffe | (1 << 20), 0x1fff]) {
    expectCoreError(
      () => createRenderPlanCoreAdapter({
        exports: { ...V3_CORE.exports, air_core_capabilities: () => mask },
        memory: V3_CORE.memory,
      }),
      RENDER_PLAN_CORE_ERROR.CAPABILITIES_INVALID,
    );
  }
  // Missing required render exports (abi-v2 surface required on Core ABI 2).
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...V2_CORE.exports, air_render_set_side_tables: undefined },
      memory: V2_CORE.memory,
    }),
    RENDER_PLAN_CORE_ERROR.MISSING_EXPORTS,
    (err) => err.missing.includes('air_render_set_side_tables') && err.coreAbiVersion === 2,
  );
  // Stride mismatch.
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...V3_CORE.exports, air_render_item_stride_floats: () => 71 },
      memory: V3_CORE.memory,
    }),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'itemFloats' && err.actual === 71 && err.expected === 72,
  );
  // Render ABI version mismatch.
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...V3_CORE.exports, air_render_abi_version: () => 2 },
      memory: V3_CORE.memory,
    }),
    RENDER_PLAN_CORE_ERROR.ABI_VERSION_MISMATCH,
  );
  // Memory missing / mismatch / invalid.
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: (() => { const copy = { ...V3_CORE.exports }; delete copy.memory; return copy; })(),
    }),
    RENDER_PLAN_CORE_ERROR.MEMORY_INVALID,
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: V3_CORE.exports,
      memory: { buffer: new ArrayBuffer(16) },
    }),
    RENDER_PLAN_CORE_ERROR.MEMORY_MISMATCH,
    (err) => err.reason === 'exports-vs-wrapper',
  );
  expectCoreError(
    () => createRenderPlanCoreAdapter({ exports: V3_CORE.exports, memory: V2_CORE.memory }),
    RENDER_PLAN_CORE_ERROR.MEMORY_MISMATCH,
  );
  expectCoreError(() => createRenderPlanCoreAdapter(null), RENDER_PLAN_CORE_ERROR.INVALID_OPTIONS);
  expectCoreError(() => createRenderPlanCoreAdapter({}), RENDER_PLAN_CORE_ERROR.INVALID_EXPORTS);

  // Disposal frees the session handle and fails closed afterwards.
  const out = v3.buildPlan(syntheticInput(syntheticRow()));
  assert.equal(out.itemCount, 1);
  assert.equal(v3.buildCount, 1);
  assert.equal(v3.dispose(), true);
  assert.equal(v3.disposed, true);
  assert.equal(v3.dispose(), false);
  expectCoreError(() => v3.buildPlan(syntheticInput(syntheticRow())), RENDER_PLAN_CORE_ERROR.DISPOSED);
  assert.equal(v2.buildPlan(syntheticInput(syntheticRow())).itemCount, 1);
  assert.equal(v2.dispose(), true);
});

test('M259 resolveRuntimeRenderPlanCore: adapter/binding resolution and conflict fail-closed', () => {
  const adapter = makeAdapter(V3_CORE);
  assert.equal(resolveRuntimeRenderPlanCore(null), null);
  assert.equal(resolveRuntimeRenderPlanCore({}), null);
  assert.equal(resolveRuntimeRenderPlanCore({ renderPlanCore: adapter }), adapter);
  const fromBinding = resolveRuntimeRenderPlanCore({ renderPlanCore: { exports: V3_CORE.exports, memory: V3_CORE.memory } });
  assert.equal(isRenderPlanCoreAdapter(fromBinding), true);
  assert.equal(fromBinding.coreAbiVersion, 3);
  assert.equal(fromBinding.buildPlan(syntheticInput(syntheticRow())).itemCount, 1);
  const fromUnified = resolveRuntimeRenderPlanCore({ unifiedCore: { exports: V3_CORE.exports, memory: V3_CORE.memory } });
  assert.equal(isRenderPlanCoreAdapter(fromUnified), true);
  expectCoreError(
    () => resolveRuntimeRenderPlanCore({ renderPlanCore: adapter, unifiedCore: { exports: V3_CORE.exports, memory: V3_CORE.memory } }),
    RENDER_PLAN_CORE_ERROR.INVALID_OPTIONS,
    (err) => err.conflict.includes('renderPlanCore') && err.conflict.includes('unifiedCore'),
  );
  expectCoreError(
    () => resolveRuntimeRenderPlanCore({ renderPlanCoreResolver: 'nope' }),
    RENDER_PLAN_CORE_ERROR.INVALID_OPTIONS,
  );
  const disposed = makeAdapter(V3_CORE);
  disposed.dispose();
  expectCoreError(() => resolveRuntimeRenderPlanCore({ renderPlanCore: disposed }), RENDER_PLAN_CORE_ERROR.DISPOSED);
  adapter.dispose();
  fromBinding.dispose();
  fromUnified.dispose();
});

// ---------------------------------------------------------------------------
// Real resolver parity fixtures
// ---------------------------------------------------------------------------

test('M259 parity: plain box, border, radius, opacity, z-index (v3 + v2 rev1 downgrade)', () => {
  const fixture = buildFixture([
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgba(200, 100, 50, 0.5)',
        border: '2px solid rgb(10, 20, 30)',
        'border-radius': '6px 4px 3px 2px',
        opacity: '0.8',
        'z-index': '3',
      },
    },
  ]);
  withAdapters(({ v3, v2 }) => {
    const r3 = assertParity(v3, fixture.input, 'v3 plain');
    const r2 = assertParity(v2, fixture.input, 'v2 plain');
    assert.equal(r3.out.stats.rev1DowngradedRows, 0, 'Core ABI 3 stages rev1 rows unchanged');
    assert.equal(r2.out.stats.rev1DowngradedRows, 2, 'Core ABI 2 downgrades rev1 -> rev0');
    assert.deepEqual(Array.from(r2.out.instances), Array.from(r3.out.instances));
    // The styled card carries rev1 rows from the resolver (word 0 = 1).
    assert.equal(fixture.res.stylesV2.get(fixture.card)[0], STYLE_RECORD_V2_SCHEMA_REV_V1);
  });
});

test('M259 parity: dashed/dotted per-side borders and box-shadow layers', () => {
  const dashed = buildFixture([
    { selector: '.card', declarations: { border: '2px dashed rgb(1, 2, 3)', 'border-left-width': '5px', 'background-color': 'rgb(9, 9, 9)' } },
  ]);
  withAdapters(({ v3 }) => assertParity(v3, dashed.input, 'dashed'));

  const shadow = buildFixture([
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        'box-shadow': '2px 3px 4px 1px rgba(0, 0, 0, 0.5), inset -1px -2px 0 rgb(255, 0, 0)',
      },
    },
  ]);
  withAdapters(({ v3 }) => {
    const { out } = assertParity(v3, shadow.input, 'shadow');
    assert.equal(out.items.filter((item) => item.role === 'shadow').length, 2);
  });
});

test('M259 parity: transform + transform-origin matrix/origin table', () => {
  const fixture = buildFixture([
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        transform: 'translate(10px, 20px) rotate(30deg)',
        'transform-origin': '25% 75%',
      },
    },
  ]);
  withAdapters(({ v3 }) => {
    const { out } = assertParity(v3, fixture.input, 'transform');
    assert.ok(out.itemMatrices.length >= 1);
    assert.ok(out.itemMatrices[0].matrix[0] !== 1, 'rotation matrix carried');
    assert.ok(arraysApprox(out.itemMatrices[0].origin, [25, 30]), 'origin resolved to px');
    assert.ok(arraysApprox(out.items[0].originPx, [25, 30]), 'item originPx reattached');
  });
});

test('M259 parity: legacy linear/radial gradients and backgroundLayers gradient gramaty', () => {
  const linear = buildFixture([
    { selector: '.card', declarations: { 'background-image': 'linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%)' } },
  ]);
  withAdapters(({ v3 }) => {
    const { out } = assertParity(v3, linear.input, 'legacy linear gradient');
    assert.ok(out.gradTable !== null, 'legacy gradient interns stops');
    assert.equal(out.items.some((item) => item.role === 'gradient'), true);
  });
  const radial = buildFixture([
    { selector: '.card', declarations: { 'background-image': 'radial-gradient(rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%)' } },
  ]);
  withAdapters(({ v3 }) => assertParity(v3, radial.input, 'legacy radial gradient'));
  const layers = buildFixture([
    {
      selector: '.card',
      declarations: {
        'background-image': 'linear-gradient(45deg, rgb(17, 34, 51) 0%, rgb(68, 85, 102) 100%)',
        'background-color': 'rgb(1, 2, 3)',
      },
    },
  ]);
  withAdapters(({ v3 }) => assertParity(v3, layers.input, 'backgroundLayers gradient'));
});

test('M259 parity: blur filter and backdrop-filter blur composite items + draw map', () => {
  const blur = buildFixture([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', filter: 'blur(2px)' } }]);
  withAdapters(({ v3 }) => {
    const { out } = assertParity(v3, blur.input, 'blur filter');
    assert.equal(out.items.some((item) => item.role === 'filter' && item.kind === 9), true);
    assert.equal(out.drawItemCount, 1, 'filter composite marker excluded from draw view');
    assert.equal(out.drawPlan.items.length, out.drawItemCount);
    assert.equal(out.drawPacked.instanceCount, out.drawItemCount);
    assert.equal(out.plan.filters.length, 1);
    assert.equal(out.plan.filters[0].blur, 2);
  });
  const backdrop = buildFixture([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', 'backdrop-filter': 'blur(3px)' } }]);
  withAdapters(({ v3 }) => {
    const { out } = assertParity(v3, backdrop.input, 'backdrop blur');
    assert.equal(out.items.some((item) => item.role === 'backdrop-blur' && item.kind === 8), true);
    assert.equal(out.drawItemCount, 1, 'backdrop composite marker excluded from draw view');
    assert.equal(out.plan.backdropBlurs.length, 1);
    assert.equal(out.plan.backdropBlurs[0].blur, 3);
    assert.equal(out.drawPacked.instanceCount, 1);
    assert.deepEqual(out.plan.backdropBlurs[0].rect, out.items.find((item) => item.role === 'backdrop-blur').rect);
  });
});

test('M259 parity: text glyphs, glyph stroke, style text-extras, text-shadow table reattachment', () => {
  const plainText = buildFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', color: 'rgb(255, 0, 0)' } },
  ], { text: true });
  withAdapters(({ v3 }) => {
    plainText.input.textRunsProvider = TEXT_PROVIDER;
    const { out } = assertParity(v3, plainText.input, 'text glyphs');
    assert.equal(out.plan.textRuns.length, 1);
    assert.equal(out.plan.textRuns[0].text, 'Hi');
    assert.equal(out.plan.textRuns[0].nodeId, plainText.text.nodeId);
    assert.equal(out.items.filter((item) => item.role === 'glyph').length, 2);
  });

  const glyphStroke = buildFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', '-webkit-text-stroke': '1px rgb(0, 0, 0)' } },
  ], { text: true });
  glyphStroke.input.textRunsProvider = () => ({
    runs: [{
      text: 'Hi',
      rect: [12, 24, 60, 16],
      glyphs: [{
        rect: [12, 24, 10, 12],
        uvs: [0, 0, 0.5, 0.5],
        color: [1, 1, 1, 1],
        textureRef: 2,
        textStroke: { width: 2, color: [0, 0, 0, 1] },
      }],
    }],
  });
  withAdapters(({ v3 }) => {
    const { out } = assertParity(v3, glyphStroke.input, 'glyph stroke');
    const glyphItem = out.items.find((item) => item.role === 'glyph');
    assert.ok(glyphItem.textStroke, 'glyph stroke carried');
    assert.equal(glyphItem.textStroke.width, 2);
  });

  const textShadow = buildFixture([
    { selector: '.card', declarations: { color: 'rgb(255, 255, 255)', 'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75)' } },
  ], { text: true });
  textShadow.input.textRunsProvider = TEXT_PROVIDER;
  withAdapters(({ v3 }) => {
    const jsPlan = buildRenderPlan(textShadow.input);
    const jsGlyph = jsPlan.items.find((item) => item.role === 'glyph');
    assert.ok(Array.isArray(jsGlyph.textShadow) && jsGlyph.textShadow.length === 1, 'JS oracle attaches textShadow');
    const out = v3.buildPlan(textShadow.input);
    const glyphItem = out.items.find((item) => item.role === 'glyph');
    assert.ok(Array.isArray(glyphItem.textShadow), 'kernel text-shadow table reattached');
    assert.equal(glyphItem.textShadow.length, 1);
    assert.ok(arraysApprox(glyphItem.textShadow[0].color, jsGlyph.textShadow[0].color));
    assert.ok(approxEqual(glyphItem.textShadow[0].blur, jsGlyph.textShadow[0].blur));
  });
});

test('M259 parity: clip-path polygon clip table, CLIP_PATH flags and composite resolvedClipPath', () => {
  const fixture = buildFixture([
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        'clip-path': 'polygon(0px 0px, 100px 0px, 100px 40px, 0px 40px)',
        'backdrop-filter': 'blur(2px)',
      },
    },
  ]);
  // Resolver-emitted clipShapes rows are box-relative (ref box w/h); the
  // kernel resolves them against the row ref box, so the expected clip table
  // holds the box-relative vertices.
  const expectedShape = {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [[0, 0], [100, 0], [100, 40], [0, 40]],
  };
  const builder = new ClipShapeTableBuilder();
  const slot = builder.addShape(expectedShape);
  assert.equal(slot, 0);
  const expectedTable = builder.build();
  withAdapters(({ v3 }) => {
    const out = v3.buildPlan(fixture.input);
    assert.ok(out.clipTable, 'clip table present');
    assert.equal(out.clipTable.width, expectedTable.width);
    assert.equal(out.clipTable.height, expectedTable.height);
    assert.equal(out.clipTable.shapeCount, expectedTable.shapeCount);
    assert.equal(out.clipTable.usedRows, expectedTable.usedRows);
    const rowFloats = out.clipTable.width * out.clipTable.height * 4;
    assert.equal(out.clipTable.data.length, rowFloats, 'compact clip table payload length');
    for (let i = 0; i < rowFloats; i += 1) {
      assert.ok(approxEqual(out.clipTable.data[i], expectedTable.data[i], 1e-6), `clip table payload float ${i}`);
    }
    assert.ok(out.packed.clipTable, 'packed carries clip table');
    for (const item of out.items) {
      assert.equal(item.flags & 128, 128, 'CLIP_PATH flag set');
      assert.equal(Math.round(item.auxHandle), 0, 'clip slot in auxHandle');
    }
    const backdrop = out.items.find((item) => item.role === 'backdrop-blur');
    assert.deepEqual(backdrop.resolvedClipPath, expectedShape, 'composite item resolvedClipPath reattached');
    assert.deepEqual(out.plan.backdropBlurs[0].resolvedClipPath, expectedShape);
    assert.ok(out.batches.every((batch) => batch.hasClipPath === true));
  });
});

test('M259 host-owned words 115/116/118 stripped; word 119 images policy (M255)', () => {
  const hostOwned = buildFixture([
    {
      selector: '.card',
      declarations: {
        display: 'grid',
        'grid-template-columns': '1fr 1fr',
        'table-layout': 'fixed',
        animation: 'spin 1s linear infinite',
        'background-color': 'rgb(9, 9, 9)',
      },
    },
  ]);
  const cardRow = hostOwned.res.stylesV2.get(hostOwned.card);
  assert.ok(cardRow[115] !== 0 || cardRow[118] !== 0 || cardRow[116] !== 0, 'resolver emitted host-owned ref words or emitter kept them 0');
  withAdapters(({ v3, v2 }) => {
    const r3 = assertParity(v3, hostOwned.input, 'host-owned words stripped');
    assert.ok(r3.out.stats.strippedHostOwnedWords >= 1, 'host-owned words stripped');
    assertParity(v2, hostOwned.input, 'host-owned words stripped (v2)');
  });

  // Direct normalization contract: host-owned words zeroed; paint words kept.
  const raw = syntheticRow({ 108: 0, 109: 0, 110: 0, 111: 0, 112: 0, 113: 0, 114: 0, 115: 1, 116: 2, 117: 0, 118: 3, 119: 0 });
  const normalized = normalizeStyleRowForKernel(raw, 3, 7);
  assert.equal(normalized.row[115], 0);
  assert.equal(normalized.row[116], 0);
  assert.equal(normalized.row[118], 0);
  assert.equal(normalized.stripped, 3);
  assert.equal(normalized.revDowngraded, false);
  const paint = syntheticRow({ 108: 1, 109: 2, 110: 3, 111: 4, 112: 5, 113: 6, 114: 7, 117: 8, 119: 9 });
  const kept = normalizeStyleRowForKernel(paint, 3, 7);
  assert.deepEqual([kept.row[108], kept.row[109], kept.row[110], kept.row[111], kept.row[112], kept.row[113], kept.row[114], kept.row[117], kept.row[119]], [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(kept.stripped, 0);

  // M255: non-default object-fit emits word 119 and reaches the kernel -> feature 12 (images).
  const objectFit = buildFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', 'object-fit': 'cover' } },
  ]);
  assert.notEqual(objectFit.res.stylesV2.get(objectFit.card)[119], 0, 'M255 word 119 emitted for non-default object-fit');
  withAdapters(({ v3 }) => {
    expectCoreError(
      () => v3.buildPlan(objectFit.input),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.IMAGES && err.nodeId === objectFit.card.nodeId,
    );
  });
  // Boxes that only have shadows/transforms/clip-path keep word 119 == 0 (M255).
  const noImages = buildFixture([
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        'box-shadow': '1px 1px 2px rgb(0, 0, 0)',
        transform: 'translate(2px, 3px)',
        'clip-path': 'inset(2px)',
        filter: 'blur(1px)',
      },
    },
  ]);
  assert.equal(noImages.res.stylesV2.get(noImages.card)[119], 0, 'unrelated computedBox relevance keeps word 119 at 0');
  withAdapters(({ v3 }) => {
    const out = v3.buildPlan(noImages.input);
    assert.ok(out.itemCount > 0);
  });
});

// ---------------------------------------------------------------------------
// Kernel feature / protocol fail-closed matrix
// ---------------------------------------------------------------------------

test('M259 kernel feature matrix: side-ref words without staged side tables fail closed with kernel feature codes', () => {
  const cases = [
    [108, RENDER_PLAN_CORE_FEATURE.GRADIENT_TABLE],
    [109, RENDER_PLAN_CORE_FEATURE.SHADOW_TABLE],
    [110, RENDER_PLAN_CORE_FEATURE.TRANSFORM_TABLE],
    [111, RENDER_PLAN_CORE_FEATURE.CLIP_SHAPE_TABLE],
    [112, RENDER_PLAN_CORE_FEATURE.FILTER_CHAIN],
    [113, RENDER_PLAN_CORE_FEATURE.BACKDROP_FILTER_CHAIN],
    [114, RENDER_PLAN_CORE_FEATURE.BACKGROUND_LAYERS],
    [119, RENDER_PLAN_CORE_FEATURE.IMAGES],
  ];
  withAdapters(({ v3 }) => {
    for (const [word, feature] of cases) {
      const row = syntheticRow({ [word]: 1 });
      expectCoreError(
        () => v3.buildPlan(syntheticInput(row, { sideTablesV2: null })),
        RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
        (err) => err.feature === feature && err.nodeId === 1,
      );
    }
    // 117 textExtras resolves through an element with text (feature 10 when no rows staged).
    const row117 = syntheticRow({ 117: 1 });
    const root = el('div', 'root');
    const text = textNode('Hi');
    text.parentNode = root;
    root.childNodes.push(text);
    expectCoreError(
      () => v3.buildPlan({
        root,
        styleOf: () => ({ bgColor: [0.2, 0.3, 0.4, 1] }),
        layoutOf: () => ({ x: 0, y: 0, width: 50, height: 50 }),
        viewport: VP,
        styleRecordV2Of: () => row117,
        textRunsProvider: () => ({ runs: [{ text: 'Hi', rect: [0, 0, 10, 10], glyphs: [{ rect: [0, 0, 5, 5], uvs: [0, 0, 1, 1], textureRef: 1 }] }] }),
      }),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.TEXT_EXTRAS,
    );
    // 115/116/118 are host-owned and stripped: the build succeeds (no features 8/9/11).
    const hostRow = syntheticRow({ 115: 1, 116: 1, 118: 1 });
    const ok = v3.buildPlan(syntheticInput(hostRow, { sideTablesV2: null }));
    assert.equal(ok.itemCount, 1);
    assert.equal(ok.stats.strippedHostOwnedWords, 3);
  });
});

test('M259 kernel feature matrix: enum/border/visibility/filter/group codes and protocol errors', () => {
  withAdapters(({ v3 }) => {
    // non-px border width unit (word 35 unit = 3 em) -> feature 13
    expectCoreError(
      () => v3.buildPlan(syntheticInput(syntheticRow({ 35: 3 }))),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.BORDER_WIDTH_UNIT,
    );
    // unknown display enum (code 15) -> feature 14
    expectCoreError(
      () => v3.buildPlan(syntheticInput(syntheticRow({ 1: 15 }))),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.UNKNOWN_ENUM,
    );
    // M346 KG-vis: visibility hidden (word 87 = 1) / collapse (2) are supported
    // kernel features now (hidden element emits no items instead of feature 15).
    for (const visibilityCode of [1, 2]) {
      const hidden = v3.buildPlan(syntheticInput(syntheticRow({ 87: visibilityCode })));
      assert.equal(hidden.itemCount, 0, `visibility code ${visibilityCode} emits no items`);
      assert.equal(hidden.stats.v2OnlyRows, 0, 'plain-object raw style keeps the legacy normalize path');
    }

    // Resolver-driven sub-family codes: drop-shadow (17), url filter (16),
    // non-identity filter composite (18), conic background layer (19),
    // group isolation with opacity < 1 + filter (24).
    const filterCases = [
      ['filter: drop-shadow(1px 2px 3px rgb(10, 20, 30))', RENDER_PLAN_CORE_FEATURE.FILTER_DROP_SHADOW],
      ['filter: url(#blur)', RENDER_PLAN_CORE_FEATURE.FILTER_URL],
      ['filter: brightness(0.5)', RENDER_PLAN_CORE_FEATURE.FILTER_COMPOSITE],
    ];
    for (const [decl, feature] of filterCases) {
      const fixture = buildFixture([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', [decl.split(':')[0]]: decl.slice(decl.indexOf(':') + 1).trim() } }]);
      expectCoreError(
        () => v3.buildPlan(fixture.input),
        RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
        (err) => err.feature === feature && err.nodeId === fixture.card.nodeId,
      );
    }
    const conic = buildFixture([{ selector: '.card', declarations: { 'background-image': 'conic-gradient(rgb(255, 0, 0), rgb(0, 0, 255))' } }]);
    expectCoreError(
      () => v3.buildPlan(conic.input),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.BG_LAYER_CONIC,
    );
    const groupIsolation = buildFixture([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', opacity: '0.5', filter: 'blur(2px)' } }]);
    expectCoreError(
      () => v3.buildPlan(groupIsolation.input),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.GROUP_ISOLATION,
    );

    // Protocol error: rev0 reserved word 120 non-zero -> kernel style-record-invalid.
    expectCoreError(
      () => v3.buildPlan(syntheticInput(syntheticRow({ 120: 1 }))),
      RENDER_PLAN_CORE_ERROR.KERNEL_PROTOCOL_ERROR,
      (err) => err.status === RENDER_PLAN_CORE_STATUS.PROTOCOL_ERROR && err.protocolError === 'style-record-invalid',
    );
    // M417: schema rev 2 rows are accepted on Core ABI 3+ (validated through
    // decodeStyleRecordV2Strict; a zero-extras rev2 row stages like rev1).
    const rev2Ok = v3.buildPlan(syntheticInput(syntheticRow({ 0: STYLE_RECORD_V2_SCHEMA_REV_V2 })));
    assert.equal(rev2Ok.ok, true);
    assert.equal(rev2Ok.itemCount, 1);
    // rev > 3 rejected by the adapter pre-scan (typed code + nodeId).
    expectCoreError(
      () => v3.buildPlan(syntheticInput(syntheticRow({ 0: 4 }))),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'schema-rev-unsupported' && err.nodeId === 1 && err.schemaRev === 4,
    );
  });
});

// ---------------------------------------------------------------------------
// Adapter pre-scan matrix
// ---------------------------------------------------------------------------

test('M259 pre-scan: pseudo elements, animation sampling inputs, resources fail closed', () => {
  const fixture = buildFixture([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)' } }]);
  withAdapters(({ v3 }) => {
    // M315 S2b: pseudoElements containers are staged as kernel node kind 2;
    // empty descriptor lists and resolver functions returning nothing keep the
    // element-only plan unchanged.
    assert.ok(v3.buildPlan({ ...fixture.input, pseudoElements: [] }).itemCount >= 1, 'empty pseudo list allowed');
    assert.ok(v3.buildPlan({ ...fixture.input, pseudoElements: () => [] }).itemCount >= 1, 'empty pseudo resolver allowed');
    // Provider functions wired unconditionally by the runtime (e.g.
    // StyleResolver.getBackgroundLayers) are not pseudo usage on their own.
    assert.ok(v3.buildPlan({ ...fixture.input, pseudoBackgroundLayersOf: () => null }).itemCount >= 1);
    // A staged pseudo without a StyleRecord v2 row fails closed (missing row).
    expectCoreError(
      () => v3.buildPlan({
        ...fixture.input,
        styleRecordV2Of: () => null,
        pseudoElements: [{ originNode: fixture.card, pseudo: '::before', style: {}, content: 'x' }],
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'missing-style-record-v2' && err.nodeId === fixture.card.nodeId && err.pseudo === '::before',
    );
    expectCoreError(
      () => v3.buildPlan({
        ...fixture.input,
        styleRecordV2Of: () => null,
        pseudoElements: new Map([[fixture.card, { pseudo: '::before', style: {} }]]),
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'missing-style-record-v2' && err.pseudo === '::before',
    );
    // Active animation/transition sampling inputs only fail closed when the tree
    // actually carries animation/transition side rows (word 116); static pages
    // with a keyframes lookup available stay permitted.
    assert.ok(v3.buildPlan({ ...fixture.input, keyframesOf: () => null, animationTimeMs: 100 }).itemCount >= 1);
    const animated = buildFixture([{
      selector: '.card',
      declarations: { 'background-color': 'rgb(9, 9, 9)', animation: 'spin 1s linear infinite' },
    }]);
    assert.notEqual(animated.res.stylesV2.get(animated.card)[116], 0, 'resolver emits word 116 animations ref');
    expectCoreError(
      () => v3.buildPlan({ ...animated.input, keyframesOf: () => null, animationTimeMs: 100 }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION,
      (err) => err.nodeId === animated.card.nodeId,
    );
    // M345 S2h-3 gate tightening: a present-but-unclocked transition registry
    // is not an active sampling input (mirrors the JS walker's
    // `transitionSamplingActive = registry && transitionTimeMs`), so the row's
    // word 116 is stripped and the static paint stages. A finite transition
    // clock turns the gate back on.
    const unclockedRegistry = v3.buildPlan({ ...animated.input, transitionRegistry: { advance: () => null } });
    assert.ok(unclockedRegistry.itemCount >= 1, 'unclocked transition registry no longer trips the animation gate');
    expectCoreError(
      () => v3.buildPlan({ ...animated.input, transitionRegistry: { advance: () => null }, transitionTimeMs: 100 }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION,
      (err) => err.nodeId === animated.card.nodeId,
    );
    // Legacy `animationStyleOf` alone still marks active sampling (JS walker
    // consults the provider whenever animation sampling is active).
    expectCoreError(
      () => v3.buildPlan({ ...animated.input, animationStyleOf: () => null }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION,
      (err) => err.nodeId === animated.card.nodeId,
    );
    expectCoreError(
      () => v3.buildPlan({ ...fixture.input, svgResourceOf: (node) => (node === fixture.card ? { key: 'svg-1' } : null) }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_RESOURCE,
      (err) => err.nodeId === fixture.card.nodeId && err.reason === 'svg-resource',
    );

    // IMG nodes and background-image resources fail closed as resources.
    resetIds();
    const rootImg = el('div', 'root');
    const img = el('img', '');
    rootImg.childNodes.push(img);
    img.parentNode = rootImg;
    expectCoreError(
      () => v3.buildPlan({
        root: rootImg,
        styleOf: () => ({ bgColor: [0, 0, 0, 0] }),
        layoutOf: () => ({ x: 0, y: 0, width: 20, height: 20 }),
        viewport: VP,
        styleRecordV2Of: () => syntheticRow(),
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_RESOURCE,
      (err) => err.reason === 'img',
    );
    const imageBg = buildFixture([
      { selector: '.card', declarations: { 'background-image': 'url("https://example.com/a.png")' } },
    ]);
    expectCoreError(
      () => v3.buildPlan({ ...imageBg.input, resourceMap: { 'https://example.com/a.png': { page: 1 } } }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_RESOURCE,
    );
  });
});

test('M259 pre-scan: residual legacy paint extras fail closed (mix-blend, isolation, outline) and S2c text sources fail closed', () => {
  const fixture = buildFixture([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)' } }]);
  const extraCases = [
    [{ mixBlendMode: 'multiply' }, 'mix-blend-mode'],
    [{ isolation: 'isolate' }, 'isolation'],
    [{ outline: '1px solid rgb(255, 0, 0)' }, 'outline'],
  ];
  withAdapters(({ v3 }) => {
    for (const [extras, field] of extraCases) {
      expectCoreError(
        () => v3.buildPlan({ ...fixture.input, boxExtrasOf: (node) => (node === fixture.card ? extras : null) }),
        RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_LEGACY_EXTRAS,
        (err) => err.field === field && err.nodeId === fixture.card.nodeId,
      );
    }
    // Resolver-declared mix-blend-mode (folded into extras by the runtime) also fails closed.
    const blend = buildFixture([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', 'mix-blend-mode': 'multiply' } }]);
    expectCoreError(
      () => v3.buildPlan({ ...blend.input, boxExtrasOf: (node) => (node === blend.card ? { mixBlendMode: 'multiply' } : null) }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_LEGACY_EXTRAS,
      (err) => err.field === 'mix-blend-mode',
    );
    // M268 S2c: text-decoration now resolves decoration bars through text
    // metadata descriptors instead of failing closed.
    const deco = buildFixture([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', 'text-decoration': 'underline' } }], { text: true });
    deco.input.textRunsProvider = TEXT_PROVIDER;
    // (decoration bars themselves come from the rebuilt kernel; staging
    // contract asserted in the M268 S2c adapter test below).
    const decoOut = v3.buildPlan({ ...deco.input, boxExtrasOf: (node) => (node === deco.card ? { textDecoration: 'underline' } : null) });
    assert.equal(decoOut.ok, true);
    // Unsupported background-clip:text gradient sources / shapes stay typed fail-closed.
    const gradRefClip = buildFixture([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', 'background-image': 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255))', 'background-clip': 'text' } }]);
    expectCoreError(
      () => v3.buildPlan(gradRefClip.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT,
      (err) => err.reason === 'background-clip-text-gradient-ref' && err.nodeId === gradRefClip.card.nodeId,
    );
    const layersClip = buildFixture([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', 'background-image': 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255)), linear-gradient(0deg, rgb(0, 255, 0), rgb(255, 255, 255))', 'background-clip': 'text' } }]);
    expectCoreError(
      () => v3.buildPlan(layersClip.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT,
      (err) => err.reason === 'background-clip-text-layers' && err.nodeId === layersClip.card.nodeId,
    );
    const stopsCss = `linear-gradient(90deg, ${Array.from({ length: 23 }, (_, i) => `rgb(${i}, ${i}, ${i}) ${(i * 100) / 22}%`).join(', ')})`;
    const stopsClip = buildFixture([{ selector: '.card', declarations: { 'background-clip': 'text', 'text-gradient': stopsCss } }]);
    expectCoreError(
      () => v3.buildPlan(stopsClip.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT,
      (err) => err.reason === 'text-gradient-stops' && err.nodeId === stopsClip.card.nodeId,
    );
    const lenClip = buildFixture([{ selector: '.card', declarations: { 'background-clip': 'text', 'text-gradient': 'linear-gradient(90deg, rgb(255, 0, 0) 0px, rgb(0, 0, 255) 10px)' } }]);
    expectCoreError(
      () => v3.buildPlan(lenClip.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT,
      (err) => err.reason === 'text-gradient-stop-length' && err.nodeId === lenClip.card.nodeId,
    );
  });
});

test('M259 pre-scan: text run/glyph features without row slots, ellipsis, baked transform, legacy channels and rev1 errors', () => {
  const textFixture = buildFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', color: 'rgb(255, 255, 255)' } },
  ], { text: true });
  const runCases = [
    [{ runs: [{ text: 'Hi', rect: [12, 24, 60, 16], textFillColor: [1, 0, 0, 1], glyphs: [{ rect: [12, 24, 10, 12], uvs: [0, 0, 1, 1], textureRef: 1 }] }] }, 'run-text-fill'],
    [{ runs: [{ text: 'Hi', rect: [12, 24, 60, 16], textStroke: { width: 1, color: [0, 0, 0, 1] }, glyphs: [{ rect: [12, 24, 10, 12], uvs: [0, 0, 1, 1], textureRef: 1 }] }] }, 'run-text-stroke'],
    [{ runs: [{ text: 'Hi', rect: [12, 24, 60, 16], textShadow: [{ x: 1, y: 1, blur: 1, color: [0, 0, 0, 1] }], glyphs: [{ rect: [12, 24, 10, 12], uvs: [0, 0, 1, 1], textureRef: 1 }] }] }, 'run-text-shadow'],
    [{ runs: [{ text: 'Hi', rect: [12, 24, 60, 16], textGradient: { kind: 'linear', stops: [] }, glyphs: [{ rect: [12, 24, 10, 12], uvs: [0, 0, 1, 1], textureRef: 1 }] }] }, 'text-gradient'],
    [{ runs: [{ text: 'Hi', rect: [12, 24, 60, 16], glyphs: [{ rect: [12, 24, 10, 12], uvs: [0, 0, 1, 1], textureRef: 1, textShadow: [{ x: 1, y: 1, blur: 1, color: [0, 0, 0, 1] }] }] }] }, 'glyph-text-shadow'],
    [{ runs: [{ text: 'Hi', rect: [12, 24, 60, 16], glyphs: [{ rect: [12, 24, 10, 12], uvs: [0, 0, 1, 1], textureRef: 1, textFillColor: [1, 0, 0, 1] }] }] }, 'glyph-text-fill'],
    [{ runs: [{ text: 'Hi', rect: [12, 24, 60, 16], glyphs: [{ rect: [12, 24, 10, 12], uvs: [0, 0, 1, 1], textureRef: 1, textDecoration: 'underline' }] }] }, 'glyph-text-decoration'],
    [{ runs: [{ text: 'Hi', rect: [12, 24, 60, 16], glyphs: [{ rect: [12, 24, 10, 12], uvs: [0, 0, 1, 1], textureRef: 1, textGradient: { kind: 'linear', stops: [] } }] }] }, 'glyph-text-gradient'],
  ];
  withAdapters(({ v3 }) => {
    for (const [providerOutput, reason] of runCases) {
      expectCoreError(
        () => v3.buildPlan({ ...textFixture.input, textRunsProvider: () => providerOutput }),
        RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT,
        (err) => err.reason === reason && err.nodeId === textFixture.text.nodeId,
      );
    }
    // M268 S2c: layout ellipsis flag is staged through the ellipsis descriptor
    // contract; an ancestor overflow clip edge cannot be reproduced by the
    // adapter and fails closed.
    const ellipsisFixture = buildFixture([
      { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', color: 'rgb(255, 255, 255)', 'white-space': 'nowrap' } },
    ], { text: true });
    const ellipsisOk = v3.buildPlan({
      ...ellipsisFixture.input,
      textRunsProvider: TEXT_PROVIDER,
      layoutOf: (node) => (node === ellipsisFixture.text
        ? { x: 12, y: 24, width: 60, height: 16, ellipsis: true, contentW: 10, contentX: 12 }
        : ellipsisFixture.boxes.get(node) || null),
    });
    assert.equal(ellipsisOk.ok, true);
    const clippedFixture = buildFixture([
      { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', color: 'rgb(255, 255, 255)', 'white-space': 'nowrap', overflow: 'hidden' } },
    ], { text: true });
    expectCoreError(
      () => v3.buildPlan({
        ...clippedFixture.input,
        textRunsProvider: TEXT_PROVIDER,
        layoutOf: (node) => (node === clippedFixture.text
          ? { x: 12, y: 24, width: 60, height: 16, ellipsis: true, contentW: 30, contentX: 12 }
          : clippedFixture.boxes.get(node) || null),
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT,
      (err) => err.reason === 'ellipsis-clip' && err.nodeId === clippedFixture.text.nodeId,
    );
    // AD-baked: a painted layout resolvedTransform without a staged transform
    // row ref (word 110) fails closed with the typed pre-scan reason.
    const baked = buildFixture([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)' } }]);
    expectCoreError(
      () => v3.buildPlan({
        ...baked.input,
        layoutOf: (node) => (node === baked.card
          ? { x: 10, y: 20, width: 100, height: 40, resolvedTransform: [1, 0, 0, 1, 10, 0] }
          : baked.boxes.get(node) || null),
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.nodeId === baked.card.nodeId && err.reason === 'resolved-transform-without-row',
    );
    // S6-4a: plain styleOf transform with row word 110 == 0 is ignored on v2-only staging.
    resetIds();
    const root = el('div', 'root');
    const plainTransformOnly = v3.buildPlan({
      root,
      styleOf: () => ({ bgColor: [0, 0, 0, 1], transform: [1, 0, 0, 1, 5, 0] }),
      layoutOf: () => ({ x: 0, y: 0, width: 50, height: 50 }),
      viewport: VP,
      styleRecordV2Of: () => syntheticRow(),
    });
    assert.equal(plainTransformOnly.ok, true, 'plain styleOf transform does not diverge from v2 row staging');
    // missing v2 row
    expectCoreError(
      () => v3.buildPlan({
        root,
        styleOf: () => ({ bgColor: [0, 0, 0, 1] }),
        layoutOf: () => ({ x: 0, y: 0, width: 50, height: 50 }),
        viewport: VP,
        styleRecordV2Of: () => null,
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'missing-style-record-v2',
    );
    // rev1 invalid payload on both cores (validated before the rev0 downgrade)
    const invalidRev1 = syntheticRow({ 0: STYLE_RECORD_V2_SCHEMA_REV_V1, 120: 99 });
    expectCoreError(
      () => v3.buildPlan(syntheticInput(invalidRev1)),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'rev1-payload-invalid',
    );
    // non-aligned / malformed row shape
    expectCoreError(
      () => v3.buildPlan(syntheticInput(new Uint32Array(64))),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'style-row-shape',
    );
  });
});

// ---------------------------------------------------------------------------
// Core ABI v3 handoff segment path
// ---------------------------------------------------------------------------

const EMPTY_APR1 = Uint8Array.from([0x41, 0x50, 0x52, 0x31, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

function writeStyleBytes(core, bytes) {
  const ptr = core.exports.air_style_input_ensure(bytes.length) >>> 0;
  assert.notEqual(ptr, 0);
  new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

function publishStyleSegments(core, treeBytes, rulesBytes) {
  const e = core.exports;
  const handle = e.air_style_session_new() >>> 0;
  assert.notEqual(handle, 0);
  assert.equal(e.air_style_register_rules(handle, writeStyleBytes(core, rulesBytes), rulesBytes.length) >>> 0, 0);
  assert.equal(e.air_style_set_tree(handle, writeStyleBytes(core, treeBytes), treeBytes.length) >>> 0, 0);
  assert.equal(e.air_style_resolve(handle) >>> 0, 0);
  const nodeCount = e.air_style_node_count(handle) >>> 0;
  const stylesPtr = e.air_style_styles_ptr(handle) >>> 0;
  const flat = new Uint32Array(core.memory.buffer, stylesPtr, nodeCount * 128).slice();
  const rows = [];
  for (let i = 0; i < nodeCount; i += 1) rows.push(flat.slice(i * 128, (i + 1) * 128));
  assert.equal(e.air_style_publish_segments(handle) >>> 0, 0);
  const rowsId = e.air_style_segment_id(handle, 1) >>> 0;
  const ust1Id = e.air_style_segment_id(handle, 2) >>> 0;
  assert.ok(rowsId > 0 && ust1Id > 0);
  return { handle, nodeCount, rows, rowsId, ust1Id };
}

function buildSegmentScene() {
  const ast = {
    nodeType: 1,
    tagName: 'DIV',
    style: { width: '300px', 'background-color': '#123456' },
    childNodes: [
      { nodeType: 1, tagName: 'DIV', style: { height: '50px', 'background-color': '#abcdef' }, childNodes: [] },
      { nodeType: 1, tagName: 'DIV', style: { height: '40px', 'background-color': '#fedcba' }, childNodes: [] },
    ],
  };
  return { ast, treeBytes: encodeTreeV2(ast, { viewport: { width: 400, height: 300 } }) };
}

function makeLayoutDom(ast, records) {
  let index = 0;
  const build = (node) => {
    const dom = {
      nodeType: 1,
      nodeId: index,
      tagName: node.tagName,
      childNodes: [],
      children: [],
      styleRecordV2: records[index],
      style: node.style || {},
    };
    index += 1;
    dom.childNodes = (node.childNodes || []).map(build);
    return dom;
  };
  const root = build(ast);
  const wire = (node) => {
    node.children = node.childNodes.map((child) => {
      wire(child);
      return child;
    });
    return node;
  };
  wire(root);
  return root;
}

test('M259 segment path (Core ABI v3): STYLE_ROWS/STYLE_UST1 + LAYOUT_TREE_LINKS/LAYOUT_CHILDREN parity with staged words; fail-closed handoff errors', () => {
  const adapter = makeAdapter(V3_CORE);
  const { ast, treeBytes } = buildSegmentScene();
  const style = publishStyleSegments(V3_CORE, treeBytes, EMPTY_APR1);
  const domRoot = makeLayoutDom(ast, style.rows);
  const layoutEngine = createRustLayout({ layoutCore: V3_CORE });
  const layoutStaged = layoutEngine.layoutTree(domRoot, { viewport: { width: 400, height: 300 } });
  const layoutHandoff = layoutEngine.layoutTree(domRoot, {
    viewport: { width: 400, height: 300 },
    handoff: { styleRowsSegmentId: style.rowsId, styleUst1SegmentId: style.ust1Id, publishSegments: true },
  });
  assert.ok(layoutHandoff.segmentIds && layoutHandoff.segmentIds.treeLinksId > 0 && layoutHandoff.segmentIds.childrenId > 0);
  const layoutOf = (node) => (layoutStaged.nodes ? layoutStaged.nodes.get(node) || null : null);
  const baseInput = {
    root: domRoot,
    styleOf: () => null,
    layoutOf,
    viewport: { width: 400, height: 300 },
    styleRecordV2Of: (node) => node.styleRecordV2 || null,
  };
  const stagedOut = adapter.buildPlan(baseInput);
  assert.ok(stagedOut.itemCount >= 3, 'staged word path emits boxes');
  const segmentOut = adapter.buildFromSegments(baseInput, {
    stylesSegmentId: style.rowsId,
    sideTablesSegmentId: style.ust1Id,
    nodesSegmentId: layoutHandoff.segmentIds.treeLinksId,
    childrenSegmentId: layoutHandoff.segmentIds.childrenId,
  });
  assert.equal(segmentOut.segmentBuild, true);
  assert.equal(segmentOut.itemCount, stagedOut.itemCount);
  assert.equal(segmentOut.instanceCount, stagedOut.instanceCount);
  assert.equal(segmentOut.batchCount, stagedOut.batchCount);
  assert.equal(segmentOut.items.length, stagedOut.items.length);
  for (let i = 0; i < segmentOut.items.length; i += 1) {
    assert.deepEqual(projectItem(segmentOut.items[i]), projectItem(stagedOut.items[i]), `segment item ${i}`);
  }
  assert.deepEqual(Array.from(segmentOut.instances), Array.from(stagedOut.instances));
  assert.deepEqual(Array.from(segmentOut.itemWords), Array.from(stagedOut.itemWords));
  assert.deepEqual(segmentOut.batches, stagedOut.batches);

  // buildPlan({ segments }) routes through the same segment path.
  const viaProperty = adapter.buildPlan({ ...baseInput, segments: {
    stylesSegmentId: style.rowsId,
    sideTablesSegmentId: style.ust1Id,
    nodesSegmentId: layoutHandoff.segmentIds.treeLinksId,
    childrenSegmentId: layoutHandoff.segmentIds.childrenId,
  } });
  assert.equal(viaProperty.segmentBuild, true);
  assert.deepEqual(Array.from(viaProperty.instances), Array.from(stagedOut.instances));

  // Invalid segment ids / wrong kinds map to HANDOFF_REJECTED typed errors.
  expectCoreError(
    () => adapter.setStylesFromSegment(0),
    RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
  );
  expectCoreError(
    () => adapter.setStylesFromSegment(99999),
    RENDER_PLAN_CORE_ERROR.HANDOFF_REJECTED,
    (err) => err.protocolError === 'handoff-invalid-id' && err.segmentError === 1,
  );
  expectCoreError(
    () => adapter.setStylesFromSegment(style.ust1Id),
    RENDER_PLAN_CORE_ERROR.HANDOFF_REJECTED,
    (err) => err.protocolError === 'handoff-kind' && err.segmentError === 2,
  );
  expectCoreError(
    () => adapter.setSideTablesFromSegment(style.rowsId),
    RENDER_PLAN_CORE_ERROR.HANDOFF_REJECTED,
    (err) => err.protocolError === 'handoff-kind',
  );
  expectCoreError(
    () => adapter.buildFromSegments(baseInput, { stylesSegmentId: 1, nodesSegmentId: 2 }),
    RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
  );
  expectCoreError(
    () => adapter.buildFromSegments(baseInput, null),
    RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
  );

  // Session state after failed handoff calls: staged word build still works.
  const recovered = adapter.buildPlan(baseInput);
  assert.equal(recovered.itemCount, stagedOut.itemCount);
  adapter.dispose();
  V3_CORE.exports.air_style_session_free(style.handle);
});

test('M259 segment path: Core ABI 2 / capability-less cores fail closed with HANDOFF_UNAVAILABLE', () => {
  const v2 = makeAdapter(V2_CORE);
  expectCoreError(
    () => v2.setStylesFromSegment(1),
    RENDER_PLAN_CORE_ERROR.HANDOFF_UNAVAILABLE,
    (err) => err.coreAbiVersion === 2,
  );
  expectCoreError(
    () => v2.buildFromSegments(syntheticInput(syntheticRow()), { stylesSegmentId: 1, nodesSegmentId: 2, childrenSegmentId: 3 }),
    RENDER_PLAN_CORE_ERROR.HANDOFF_UNAVAILABLE,
  );
  v2.dispose();

  const noHandoff = makeAdapter({
    exports: { ...V3_CORE.exports, air_core_capabilities: () => 0xffe },
    memory: V3_CORE.memory,
  });
  assert.equal(noHandoff.handoffAvailable, false);
  expectCoreError(
    () => noHandoff.setTreeFromSegments(1, 2),
    RENDER_PLAN_CORE_ERROR.HANDOFF_UNAVAILABLE,
    (err) => err.requiredCapability === 0x1000,
  );
  noHandoff.dispose();
});

// ---------------------------------------------------------------------------
// Rework round 1: P1-1 + P2 regression guards
// ---------------------------------------------------------------------------

function buildClippedContainerFixture({ childRules = [], childPaint = true } = {}) {
  resetIds();
  const root = el('div', 'root');
  const card = el('div', 'card');
  const child = el('div', 'child');
  root.childNodes.push(card);
  card.parentNode = root;
  card.childNodes.push(child);
  child.parentNode = card;
  const resolver = new StyleResolver();
  resolver.setRules([
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        'clip-path': 'polygon(0px 0px, 100px 0px, 100px 40px, 0px 40px)',
        'backdrop-filter': 'blur(3px)',
      },
    },
    {
      selector: '.child',
      declarations: childPaint
        ? { 'background-color': 'rgb(200, 0, 0)', 'box-shadow': '1px 1px 2px rgb(0, 0, 0)', transform: 'translate(2px, 3px)' }
        : { 'background-color': 'rgba(0, 0, 0, 0)' },
    },
    ...childRules,
  ]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
    [child, { x: 12, y: 22, width: 20, height: 20 }],
  ]);
  const input = {
    root,
    styleOf: (node) => res.styles.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    viewport: VP,
    styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
    styleRecordV2SideTables: res.sideTablesV2,
  };
  return { root, card, child, resolver, res, input };
}

test('M259 P1-1: clipped element with paint-relevant descendants fails closed (clip-path-descendants)', () => {
  // Reviewer scenario: card clip-path polygon + backdrop-filter; child with
  // background/box-shadow/transform. The kernel attaches the resolved clip
  // shape only to the owning element's items (no descendant propagation), so
  // the adapter must reject instead of silently rendering the child unclipped.
  const elementChild = buildClippedContainerFixture();
  assert.notEqual(elementChild.res.stylesV2.get(elementChild.card)[111], 0, 'card carries clipShapes ref');
  withAdapters(({ v3 }) => {
    expectCoreError(
      () => v3.buildPlan(elementChild.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'clip-path-descendants'
        && err.feature === 'clip-path-descendants'
        && err.clippedNodeId === elementChild.card.nodeId
        && err.descendantNodeId === elementChild.child.nodeId
        && err.descendantKind === 'element',
    );
  });

  // Text descendant carrying glyph runs also paints items -> fail closed.
  const textChild = buildFixture([
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        'clip-path': 'polygon(0px 0px, 100px 0px, 100px 40px, 0px 40px)',
      },
    },
  ], { text: true });
  textChild.input.textRunsProvider = TEXT_PROVIDER;
  withAdapters(({ v3 }) => {
    expectCoreError(
      () => v3.buildPlan(textChild.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'clip-path-descendants'
        && err.clippedNodeId === textChild.card.nodeId
        && err.descendantNodeId === textChild.text.nodeId
        && err.descendantKind === 'text',
    );
  });

  // A clipped element with a non-painting (transparent, borderless) child stays
  // supported: element-only clip-path parity is preserved.
  const nonPaintingChild = buildClippedContainerFixture({ childPaint: false });
  withAdapters(({ v3 }) => {
    const out = v3.buildPlan(nonPaintingChild.input);
    assert.ok(out.itemCount >= 1, 'clipped element own items still build');
    for (const item of out.items) {
      assert.equal(item.flags & 128, 128, 'own items keep CLIP_PATH');
    }
  });
  // Element-only clip (existing fixture) still succeeds: own items carry the shape.
  const ownOnly = buildFixture([
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        'clip-path': 'polygon(0px 0px, 100px 0px, 100px 40px, 0px 40px)',
        'backdrop-filter': 'blur(2px)',
      },
    },
  ]);
  withAdapters(({ v3 }) => {
    const out = v3.buildPlan(ownOnly.input);
    assert.ok(out.clipTable !== null);
    assert.equal(out.items.some((item) => item.role === 'backdrop-blur'), true);
  });
});

test('M259 P2: provider-only backgroundLayersOf / pseudoBackgroundLayersOf fail closed when word 114 is 0', () => {
  const fixture = buildFixture([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)' } }]);
  assert.equal(fixture.res.stylesV2.get(fixture.card)[114], 0, 'word 114 unset');
  const layer = [{ type: 'gradient', gradient: { type: 'linear', angle: 0, stops: [] } }];
  withAdapters(({ v3 }) => {
    expectCoreError(
      () => v3.buildPlan({ ...fixture.input, backgroundLayersOf: (node) => (node === fixture.card ? layer : null) }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'background-layers-not-in-row'
        && err.source === 'provider'
        && err.nodeId === fixture.card.nodeId
        && err.layerCount === 1,
    );
    // M315 S2b: the pseudo provider is only consulted for staged pseudo
    // descriptors; without one it is not pseudo usage on its own.
    assert.ok(v3.buildPlan({
      ...fixture.input,
      pseudoBackgroundLayersOf: (node, pseudo) => (node === fixture.card && pseudo === '::before' ? layer : null),
    }).itemCount >= 1, 'pseudo provider without descriptors is harmless');
    expectCoreError(
      () => v3.buildPlan({
        ...fixture.input,
        pseudoElements: [{
          originNode: fixture.card,
          pseudo: '::before',
          style: fixture.res.styles.get(fixture.card),
          layoutBox: { x: 0, y: 0, w: 10, h: 10 },
          content: '',
        }],
        pseudoBackgroundLayersOf: (node, pseudo) => (node === fixture.card && pseudo === '::before' ? layer : null),
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'background-layers-not-in-row'
        && err.source === 'pseudo-provider'
        && err.nodeId === fixture.card.nodeId
        && err.pseudo === '::before',
    );
    // Providers returning null / empty arrays stay permitted.
    assert.ok(v3.buildPlan({
      ...fixture.input,
      backgroundLayersOf: () => null,
      pseudoBackgroundLayersOf: () => [],
    }).itemCount >= 1);
  });
});

test('M259 P2: corrupt-core output counts/pointers fail closed with typed INVALID_OUTPUT_POINTER (bounds-checked)', () => {
  const corruptItems = createRenderPlanCoreAdapter({
    exports: { ...V3_CORE.exports, air_render_item_count: () => 0x100000 },
    memory: V3_CORE.memory,
  });
  expectCoreError(
    () => corruptItems.buildPlan(syntheticInput(syntheticRow())),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'items' && err.itemCount === 0x100000,
  );
  corruptItems.dispose();

  const corruptGrad = createRenderPlanCoreAdapter({
    exports: {
      ...V3_CORE.exports,
      air_render_grad_table_present: () => 1,
      air_render_grad_table_len: () => 0x7fffffff,
      air_render_grad_table_ptr: () => V3_CORE.memory.buffer.byteLength - 4,
    },
    memory: V3_CORE.memory,
  });
  expectCoreError(
    () => corruptGrad.buildPlan(syntheticInput(syntheticRow())),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'gradTable',
  );
  corruptGrad.dispose();

  const corruptInstances = createRenderPlanCoreAdapter({
    exports: { ...V3_CORE.exports, air_render_instance_count: () => 0xffffffff },
    memory: V3_CORE.memory,
  });
  expectCoreError(
    () => corruptInstances.buildPlan(syntheticInput(syntheticRow())),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'instances' && err.instanceCount === 0xffffffff,
  );
  corruptInstances.dispose();
});

test('M259 P2: segment build with staged text runs/glyphs fails closed (STAGING_UNSUPPORTED_SEGMENT)', () => {
  const adapter = makeAdapter(V3_CORE);
  const { ast, treeBytes } = buildSegmentScene();
  const style = publishStyleSegments(V3_CORE, treeBytes, EMPTY_APR1);
  const domRoot = makeLayoutDom(ast, style.rows);
  const layoutEngine = createRustLayout({ layoutCore: V3_CORE });
  const layoutStaged = layoutEngine.layoutTree(domRoot, { viewport: { width: 400, height: 300 } });
  const layoutHandoff = layoutEngine.layoutTree(domRoot, {
    viewport: { width: 400, height: 300 },
    handoff: { styleRowsSegmentId: style.rowsId, styleUst1SegmentId: style.ust1Id, publishSegments: true },
  });
  const segments = {
    stylesSegmentId: style.rowsId,
    sideTablesSegmentId: style.ust1Id,
    nodesSegmentId: layoutHandoff.segmentIds.treeLinksId,
    childrenSegmentId: layoutHandoff.segmentIds.childrenId,
  };
  const baseInput = {
    root: domRoot,
    styleOf: () => null,
    layoutOf: (node) => (layoutStaged.nodes ? layoutStaged.nodes.get(node) || null : null),
    viewport: { width: 400, height: 300 },
    styleRecordV2Of: (node) => node.styleRecordV2 || null,
  };
  // Element-only segment build still works.
  const ok = adapter.buildFromSegments(baseInput, segments);
  assert.ok(ok.itemCount >= 3);

  // Staging text runs onto a segment build cannot be aligned with layout
  // LAYOUT_TREE_LINKS text_run_id row indices -> fail closed before build.
  const textChild = { nodeType: 3, nodeId: 99, tagName: '#TEXT', textContent: 'Hi', parentNode: domRoot, childNodes: [] };
  domRoot.childNodes.push(textChild);
  expectCoreError(
    () => adapter.buildFromSegments({
      ...baseInput,
      textRunsProvider: () => ({
        runs: [{
          text: 'Hi',
          rect: [5, 5, 30, 12],
          glyphs: [{ rect: [5, 5, 10, 12], uvs: [0, 0, 1, 1], textureRef: 1 }],
        }],
      }),
    }, segments),
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_SEGMENT,
    (err) => err.feature === 'segment-text-runs' && err.runWords === 16 && err.glyphWords === 20,
  );
  // Session remains usable for a subsequent segment or staged build.
  const recovered = adapter.buildFromSegments(baseInput, segments);
  assert.ok(recovered.itemCount >= 3);
  adapter.dispose();
  V3_CORE.exports.air_style_session_free(style.handle);
});


function createStandaloneAbiV3Adapter() {
  let standalone = null;
  try {
    standalone = new Uint8Array(readFileSync(new URL('../../out/abi-v3/audit_render_plan_kernel.wasm', import.meta.url)));
  } catch (_missing) {
    standalone = null;
  }
  if (!standalone) return null;
  const instance = new WebAssembly.Instance(new WebAssembly.Module(standalone), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  exportsObj.air_core_abi_version = () => 3;
  exportsObj.air_core_capabilities = () => 0x1ffe;
  return createRenderPlanCoreAdapter({ exports: exportsObj, memory: instance.exports.memory });
}

function buildAdapterTextScene({
  rootStyle = {},
  textStyle = {},
  rootRect = [0, 0, 200, 100],
  textRect,
  layoutExtra = null,
  provider,
  textContent = 'A',
}) {
  resetIds();
  const root = el('div', 'root');
  const text = textNode(textContent);
  root.childNodes.push(text);
  text.parentNode = root;
  const rowFor = (display, color) => {
    const row = encodeStyleRecordV2({ display, overflow: 'visible' });
    for (let i = 0; i < 4; i += 1) row[93 + i] = f32Bits(color[i]);
    return row;
  };
  const rootColor = rootStyle.color || [1, 1, 1, 1];
  const textColor = textStyle.color || [0.25, 0.5, 0.75, 1];
  const rowRoot = rowFor('block', rootColor);
  const rowText = rowFor('inline', textColor);
  const layoutMap = new Map([
    [root, { x: rootRect[0], y: rootRect[1], width: rootRect[2], height: rootRect[3] }],
    [text, { x: textRect[0], y: textRect[1], width: textRect[2], height: textRect[3], ...(layoutExtra || {}) }],
  ]);
  const styleMap = new Map([
    [root, { display: 'block', overflow: 'visible', bgColor: [0, 0, 0, 0], color: rootColor, ...rootStyle }],
    [text, { display: 'inline', overflow: 'visible', bgColor: [0, 0, 0, 0], color: textColor, fontSize: 16, ...textStyle }],
  ]);
  const rowMap = new Map([[root, rowRoot], [text, rowText]]);
  return {
    root,
    text,
    input: {
      root,
      viewport: VP,
      styleOf: (node) => styleMap.get(node) || null,
      layoutOf: (node) => layoutMap.get(node) || null,
      styleRecordV2Of: (node) => rowMap.get(node) || null,
      textRunsProvider: provider,
    },
  };
}

const INTERIOR_ELLIPSIS_RUNS = {
  runs: [{
    text: 'A\u2026B',
    rect: [10, 20, 30, 20],
    glyphs: [
      { rect: [10, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2 },
      { rect: [20, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2, codePoint: 0x2026 },
      { rect: [30, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2 },
    ],
  }],
};

test('M268 S2c rework: interior U+2026 ellipsis is not already-present (no overflow keeps run)', async (t) => {
  const adapter = createStandaloneAbiV3Adapter();
  if (!adapter) {
    t.skip('out/abi-v3/audit_render_plan_kernel.wasm not built');
    return;
  }
  try {
    let probeCalls = 0;
    const provider = (node) => {
      if (node && node.nodeType === 3 && node.textContent === '\u2026\u2026') {
        probeCalls += 1;
        return null;
      }
      return INTERIOR_ELLIPSIS_RUNS;
    };
    const scene = buildAdapterTextScene({
      textStyle: { whiteSpace: 'nowrap' },
      textRect: [10, 20, 30, 20],
      layoutExtra: { ellipsis: true, contentW: 60, contentX: 10 },
      provider,
      textContent: 'A\u2026B',
    });
    const { out, jsPlan } = assertParity(adapter, scene.input, 'interior U+2026 no overflow');
    const glyphs = out.items.filter((item) => item.role === 'glyph');
    assert.equal(glyphs.length, 3);
    assert.ok(glyphs.every((item) => item.ellipsis !== true), 'no ellipsis markers on untruncated run');
    assert.equal(jsPlan.items.filter((item) => item.role === 'glyph').every((item) => item.ellipsis !== true), true);
    assert.equal(out.plan.textRuns.length, 1);
    assert.equal(out.plan.textRuns[0].text, 'A\u2026B');
    assert.equal(out.plan.textRuns[0].ellipsis, undefined);
    assert.equal(probeCalls, 0, 'lazy probe not invoked when the run neither ends in U+2026 nor overflows');
  } finally {
    adapter.dispose();
  }
});

test('M268 S2c rework: interior U+2026 supplies overflow descriptor with already bit clear', async (t) => {
  const adapter = createStandaloneAbiV3Adapter();
  if (!adapter) {
    t.skip('out/abi-v3/audit_render_plan_kernel.wasm not built');
    return;
  }
  try {
    let probeCalls = 0;
    const provider = (node) => {
      if (node && node.nodeType === 3 && node.textContent === '\u2026\u2026') {
        probeCalls += 1;
        return null;
      }
      return INTERIOR_ELLIPSIS_RUNS;
    };
    const scene = buildAdapterTextScene({
      textStyle: { whiteSpace: 'nowrap' },
      textRect: [10, 20, 30, 20],
      layoutExtra: { ellipsis: true, contentW: 15, contentX: 10 },
      provider,
      textContent: 'A\u2026B',
    });
    const { out, jsPlan } = assertParity(adapter, scene.input, 'interior U+2026 overflow descriptor');
    const glyphs = out.items.filter((item) => item.role === 'glyph');
    assert.equal(glyphs.length, 1, 'prefix 0 + appended ellipsis quad');
    assert.ok(arraysApprox(glyphs[0].rect, [10, 20, 10, 20].map(F32)));
    assert.equal(glyphs[0].ellipsis, true);
    assert.equal(jsPlan.items.filter((item) => item.role === 'glyph').length, 1);
    assert.equal(out.plan.textRuns.length, 1);
    assert.equal(out.plan.textRuns[0].text, '\u2026');
    assert.equal(out.plan.textRuns[0].glyphCount, 1);
    assert.equal(out.plan.textRuns[0].ellipsis, true);
    assert.equal(probeCalls, 0, 'interior U+2026 next-glyph delta supplies the advance without probing');
  } finally {
    adapter.dispose();
  }
});

test('M268 S2c rework: interior U+2026 with no advance falls back to legacy UV proxy', async (t) => {
  const adapter = createStandaloneAbiV3Adapter();
  if (!adapter) {
    t.skip('out/abi-v3/audit_render_plan_kernel.wasm not built');
    return;
  }
  try {
    let probeCalls = 0;
    const runs = {
      runs: [{
        text: 'A\u2026B',
        rect: [10, 20, 20, 20],
        glyphs: [
          { rect: [10, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2 },
          { rect: [20, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2, codePoint: 0x2026 },
          { rect: [20, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2 },
        ],
      }],
    };
    const provider = (node) => {
      if (node && node.nodeType === 3 && node.textContent === '\u2026\u2026') {
        probeCalls += 1;
        return null;
      }
      return runs;
    };
    const scene = buildAdapterTextScene({
      textStyle: { whiteSpace: 'nowrap' },
      textRect: [10, 20, 20, 20],
      layoutExtra: { ellipsis: true, contentW: 15, contentX: 10 },
      provider,
      textContent: 'A\u2026B',
    });
    const { out } = assertParity(adapter, scene.input, 'interior U+2026 legacy fallback');
    const glyphs = out.items.filter((item) => item.role === 'glyph');
    assert.equal(glyphs.length, 1);
    assert.ok(arraysApprox(glyphs[0].rect, [10, 20, 10, 20].map(F32)));
    assert.equal(glyphs[0].ellipsis, true);
    assert.equal(probeCalls, 2, 'adapter + JS oracle each probe once then use the legacy proxy');
  } finally {
    adapter.dispose();
  }
});

test('M268 S2c rework: textGradient radial descriptor geometry parity', async (t) => {
  const adapter = createStandaloneAbiV3Adapter();
  if (!adapter) {
    t.skip('out/abi-v3/audit_render_plan_kernel.wasm not built');
    return;
  }
  try {
    const cases = [
      {
        name: 'circle sizes + px position',
        descriptor: '20px at 10px 10px',
        expected: [[0.75, 0, 0.25, 1], [0, 0, 1, 1]],
      },
      {
        name: 'ellipse sizes + percent position',
        descriptor: 'ellipse 30px 10px at 50% 50%',
        expected: [[0, 0, 1, 1], [0.5, 0, 0.5, 1]],
      },
    ];
    for (const c of cases) {
      const provider = () => ({
        runs: [{
          text: 'AB',
          rect: [10, 0, 60, 20],
          glyphs: [
            { rect: [10, 0, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2 },
            { rect: [30, 0, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2 },
          ],
        }],
      });
      const scene = buildAdapterTextScene({
        rootStyle: {
          backgroundClip: 'text',
          color: [1, 1, 1, 1],
          textGradient: {
            kind: 'radial',
            descriptor: c.descriptor,
            stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
          },
        },
        rootRect: [0, 0, 100, 20],
        textStyle: { color: [0.25, 0.5, 0.75, 1] },
        textRect: [10, 0, 60, 20],
        provider,
        textContent: 'AB',
      });
      const { out } = assertParity(adapter, scene.input, `text gradient radial descriptor ${c.name}`);
      const glyphs = out.items.filter((item) => item.role === 'glyph');
      assert.equal(glyphs.length, 2, c.name);
      for (let i = 0; i < 2; i += 1) {
        assert.ok(arraysApprox(glyphs[i].color, c.expected[i].map(F32), 1e-5), `${c.name} glyph ${i} color ${glyphs[i].color}`);
        assert.equal(glyphs[i].textGradient.descriptor, c.descriptor);
      }
      assert.equal(glyphs[0].textGradient.radius, null);
      assert.equal(glyphs[0].textGradient.rx, null);
    }
  } finally {
    adapter.dispose();
  }
});

test('M268 S2c rework: textGradient percent-string stop offsets and angleDeg precedence parity', async (t) => {
  const adapter = createStandaloneAbiV3Adapter();
  if (!adapter) {
    t.skip('out/abi-v3/audit_render_plan_kernel.wasm not built');
    return;
  }
  try {
    const glyphsFor = (text) => [
      { rect: [10, 0, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2 },
      { rect: [30, 0, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2 },
    ];
    const provider = (node) => ({
      runs: [{
        text: 'AB',
        rect: [10, 0, 30, 20],
        glyphs: glyphsFor('AB'),
      }],
    });
    // (b) object stops with percent-string offsets (readStopOffset).
    const scene = buildAdapterTextScene({
      rootStyle: {
        backgroundClip: 'text',
        color: [1, 1, 1, 1],
        textGradient: {
          kind: 'linear',
          angle: 90,
          stops: [
            { offset: '0%', color: [1, 0, 0, 1] },
            { offset: '25%', color: [0.5, 0.5, 0.5, 1] },
            { offset: '100%', color: [0, 0, 1, 1] },
          ],
        },
      },
      rootRect: [0, 0, 100, 20],
      textStyle: { color: [0.25, 0.5, 0.75, 1] },
      textRect: [10, 0, 30, 20],
      provider,
      textContent: 'AB',
    });
    const r1 = assertParity(adapter, scene.input, 'text gradient string stop offsets');
    const g1 = r1.out.items.filter((item) => item.role === 'glyph');
    assert.ok(arraysApprox(g1[0].color, [0.7, 0.3, 0.3, 1].map(F32), 1e-5), `glyph 0 color ${g1[0].color}`);
    assert.ok(arraysApprox(g1[1].color, [0.43333333333333335, 0.43333333333333335, 0.5666666666666667, 1].map(F32), 1e-5));
    assert.ok(arraysApprox(r1.out.items.filter((item) => item.role === 'glyph')[0].textGradient.stops.map((s) => s.offset), [0, 0.25, 1]));

    // Array-form stop offsets keep JS Number() semantics ('25%' -> NaN -> omitted).
    const sceneArray = buildAdapterTextScene({
      rootStyle: {
        backgroundClip: 'text',
        color: [1, 1, 1, 1],
        textGradient: {
          kind: 'linear',
          angle: 90,
          stops: [['25%', [1, 0, 0, 1]], ['75%', [0, 0, 1, 1]]],
        },
      },
      rootRect: [0, 0, 100, 20],
      textStyle: { color: [0.25, 0.5, 0.75, 1] },
      textRect: [10, 0, 30, 20],
      provider,
      textContent: 'AB',
    });
    const r2 = assertParity(adapter, sceneArray.input, 'text gradient array string offsets');
    const g2 = r2.out.items.filter((item) => item.role === 'glyph');
    assert.ok(arraysApprox(g2[0].color, [0.85, 0, 0.15, 1].map(F32), 1e-5), `array offsets glyph 0 ${g2[0].color}`);
    assert.ok(arraysApprox(g2[0].textGradient.stops.map((s) => s.offset), [0, 1]));

    // (c) angle: null uses angleDeg (JS raw.angle !== null ? raw.angle : raw.angleDeg).
    const sceneAngle = buildAdapterTextScene({
      rootStyle: {
        backgroundClip: 'text',
        color: [1, 1, 1, 1],
        textGradient: {
          kind: 'linear',
          angle: null,
          angleDeg: 90,
          stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
        },
      },
      rootRect: [0, 0, 100, 20],
      textStyle: { color: [0.25, 0.5, 0.75, 1] },
      textRect: [10, 0, 30, 20],
      provider,
      textContent: 'AB',
    });
    const r3 = assertParity(adapter, sceneAngle.input, 'text gradient angle null + angleDeg');
    const g3 = r3.out.items.filter((item) => item.role === 'glyph');
    assert.ok(arraysApprox(g3[0].color, [0.85, 0, 0.15, 1].map(F32), 1e-5), `angleDeg glyph 0 ${g3[0].color}`);
    assert.equal(g3[0].textGradient.angle, 90);

    // angle absent + angleDeg also uses angleDeg.
    const sceneAngleAbsent = buildAdapterTextScene({
      rootStyle: {
        backgroundClip: 'text',
        color: [1, 1, 1, 1],
        textGradient: {
          kind: 'linear',
          angleDeg: 90,
          stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
        },
      },
      rootRect: [0, 0, 100, 20],
      textStyle: { color: [0.25, 0.5, 0.75, 1] },
      textRect: [10, 0, 30, 20],
      provider,
      textContent: 'AB',
    });
    const r4 = assertParity(adapter, sceneAngleAbsent.input, 'text gradient angle absent + angleDeg');
    const g4 = r4.out.items.filter((item) => item.role === 'glyph');
    assert.ok(arraysApprox(g4[0].color, [0.85, 0, 0.15, 1].map(F32), 1e-5));
  } finally {
    adapter.dispose();
  }
});

test('M268 S2c staging contract: descriptor rows, run meta refs and text paint ref in rect_flags', () => {
  resetIds();
  const root = el('div', 'root');
  const card = el('div', 'card');
  const text = textNode('ABCD');
  root.childNodes.push(card);
  card.parentNode = root;
  card.childNodes.push(text);
  text.parentNode = card;
  const cardStyle = {
    display: 'block',
    overflow: 'visible',
    bgColor: [0, 0, 0, 0],
    color: [0.25, 0.5, 0.75, 1],
    fontSize: 16,
    textDecoration: { lines: ['underline'], style: 'solid', color: null, thickness: 2, offset: null },
    selectionStyle: { backgroundColor: [0, 0, 1, 0.5], color: [1, 1, 1, 1] },
    backgroundClip: 'text',
    textGradient: {
      kind: 'linear',
      angle: 90,
      stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
    },
  };
  const textStyle = {
    display: 'inline',
    overflow: 'visible',
    bgColor: [0, 0, 0, 0],
    color: [0.25, 0.5, 0.75, 1],
    fontSize: 16,
    whiteSpace: 'nowrap',
  };
  const rowRoot = encodeStyleRecordV2({ display: 'block', overflow: 'visible' });
  const rowCard = encodeStyleRecordV2({ display: 'block', overflow: 'visible' });
  rowCard[0] = 3;
  rowCard[89] = f32Bits(0); rowCard[90] = f32Bits(0); rowCard[91] = f32Bits(0); rowCard[92] = f32Bits(0);
  rowCard[93] = f32Bits(0.25); rowCard[94] = f32Bits(0.5); rowCard[95] = f32Bits(0.75); rowCard[96] = f32Bits(1);
  rowCard[126] = (1 << 20) | (1 << 7) | (1 << 10);
  rowCard[127] = 1;
  const rowText = encodeStyleRecordV2({ display: 'inline', overflow: 'visible', whiteSpace: 'nowrap' });
  rowText[0] = 2;
  rowText[89] = f32Bits(0); rowText[90] = f32Bits(0); rowText[91] = f32Bits(1); rowText[92] = f32Bits(0.5);
  rowText[93] = f32Bits(1); rowText[94] = f32Bits(1); rowText[95] = f32Bits(1); rowText[96] = f32Bits(1);
  rowText[126] = (1 << 7) | (1 << 9) | (1 << 10);
  rowText[127] = 1;
  const baseResolver = new StyleResolver();
  baseResolver.setRules([{ selector: '.card', declarations: { 'background-clip': 'text', 'text-gradient': 'linear-gradient(90deg, #ff0000 0%, #0000ff 100%)' } }]);
  const baseRes = baseResolver.resolveTree(root, { viewport: VP });
  const v2SideTables = baseRes.sideTablesV2;
  assert.equal(v2SideTables.gradients.length, 1, 'emitter interned exactly one text-gradient row');
  rowCard[127] = 1;
  rowText[127] = 1;
  const layoutMap = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [card, { x: 10, y: 20, width: 100, height: 20 }],
    [text, { x: 10, y: 20, width: 40, height: 20, ellipsis: true, contentW: 35, contentX: 10 }],
  ]);
  const styleMap = new Map([[root, { display: 'block', overflow: 'visible', bgColor: [0, 0, 0, 0], color: [1, 1, 1, 1] }], [card, cardStyle], [text, textStyle]]);
  const rowMap = new Map([[root, rowRoot], [card, rowCard], [text, rowText]]);
  const provider = (node) => {
    if (node && node.nodeType === 3 && node.textContent === '\u2026\u2026') {
      return {
        runs: [{
          text: '\u2026\u2026',
          rect: [10, 20, 20, 20],
          glyphs: [
            { rect: [10, 20, 8, 12], uvs: [0, 0, 1, 1], textureRef: 2, codePoint: 0x2026 },
            { rect: [20, 20, 8, 12], uvs: [0, 0, 1, 1], textureRef: 2, codePoint: 0x2026 },
          ],
        }],
      };
    }
    return {
      runs: [{
        text: 'ABCD',
        rect: [10, 20, 40, 20],
        glyphs: [
          { rect: [10, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [0.25, 0.5, 0.75, 1], selection: true },
          { rect: [20, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [0.25, 0.5, 0.75, 1] },
          { rect: [30, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [0.25, 0.5, 0.75, 1] },
          { rect: [40, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [0.25, 0.5, 0.75, 1], selection: true },
        ],
      }],
    };
  };
  const input = {
    root,
    viewport: VP,
    styleOf: (node) => styleMap.get(node) || null,
    layoutOf: (node) => layoutMap.get(node) || null,
    styleRecordV2Of: (node) => rowMap.get(node) || null,
    styleRecordV2SideTables: v2SideTables,
    textRunsProvider: provider,
  };
  const prepared = preparePlanInput(input, { coreAbiVersion: 3 });
  // Text node index 2: rect_flags bits 8..31 carry the 1-based TEXT_PAINT row.
  const textBase = 2 * 12;
  const flags = prepared.nodeWords[textBase + 7] >>> 0;
  assert.equal(flags & 0xff, 1, 'has_rect only in low bits');
  const paintRef = flags >>> 8;
  assert.ok(paintRef > 0, 'TEXT_PAINT ref staged');
  const styleRowsCount = prepared.styleWords.length / 128;
  const readRow = (ref) => Array.from(prepared.styleWords.subarray((ref - 1) * 128, ref * 128));
  const paintRow = readRow(paintRef);
  assert.equal(paintRow[0], 0x53430005, 'TEXT_PAINT magic|kind');
  assert.equal(paintRow[1], 3, 'selection + gradient refs');
  const selectionRow = readRow(paintRow[2]);
  assert.equal(selectionRow[0], 0x53430002, 'SELECTION magic|kind');
  assert.equal(selectionRow[1], 3, 'bg + fg flags');
  const gradientRow = readRow(paintRow[3]);
  assert.equal(gradientRow[0], 0x53430004, 'TEXT_GRADIENT magic|kind');
  assert.equal(gradientRow[2], f32Bits(90), 'linear angle');
  assert.equal(gradientRow[12], 2, '2 stops');
  // Run row 0: decoration ref + ellipsis ref in words 13/14, word 15 zero.
  const run = prepared.runWords.subarray(0, 16);
  assert.ok(run[13] > 0, 'decoration descriptor ref');
  assert.ok(run[14] > 0, 'ellipsis descriptor ref');
  assert.equal(run[15], 0, 'reserved word');
  const decoRow = readRow(run[13]);
  assert.equal(decoRow[0], 0x53430001, 'DECORATION magic|kind');
  // line bit 0 underline + color flag bit 9 (v2 rev2 textDecoration has no thickness slot).
  assert.equal(decoRow[1], 1 | (1 << 9));
  const ellRow = readRow(run[14]);
  assert.equal(ellRow[0], 0x53430003, 'ELLIPSIS magic|kind');
  assert.equal(ellRow[2], f32Bits(45), 'right edge contentX + contentW');
  // Glyph rows: selected flags on glyphs 0 and 3.
  assert.equal(prepared.glyphWords[0 * 20 + 12] & 4, 4);
  assert.equal(prepared.glyphWords[1 * 20 + 12] & 4, 0);
  assert.equal(prepared.glyphWords[3 * 20 + 12] & 4, 4);
  assert.ok(styleRowsCount >= 5, 'node rows + descriptor rows staged');
});

test('M268 S2c adapter parity: decoration + selection + ellipsis + background-clip:text gradient (standalone abi-v3 kernel)', async (t) => {
  let standalone = null;
  try {
    standalone = new Uint8Array(readFileSync(new URL('../../out/abi-v3/audit_render_plan_kernel.wasm', import.meta.url)));
  } catch (_missing) {
    standalone = null;
  }
  if (!standalone) {
    t.skip('out/abi-v3/audit_render_plan_kernel.wasm not built (cargo build --release --target wasm32-unknown-unknown --features abi-v3, copy to out/abi-v3/)');
    return;
  }
  const instance = new WebAssembly.Instance(new WebAssembly.Module(standalone), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  // Standalone render kernel + injected core probes = minimal Core ABI 3 binding.
  exportsObj.air_core_abi_version = () => 3;
  exportsObj.air_core_capabilities = () => 0x1ffe;
  const adapter = createRenderPlanCoreAdapter({ exports: exportsObj, memory: instance.exports.memory });
  try {
    resetIds();
    const root = el('div', 'root');
    const card = el('div', 'card');
    const text = textNode('ABCD');
    root.childNodes.push(card);
    card.parentNode = root;
    card.childNodes.push(text);
    text.parentNode = card;
    const cardStyle = {
      display: 'block',
      overflow: 'visible',
      bgColor: [0, 0, 0, 0],
      color: [0.25, 0.5, 0.75, 1],
      fontSize: 16,
      textDecoration: { lines: ['underline'], style: 'solid', color: null, thickness: 2, offset: null },
      selectionStyle: { backgroundColor: [0, 0, 1, 0.5], color: [1, 1, 1, 1] },
      backgroundClip: 'text',
      textGradient: {
        kind: 'linear',
        angle: 90,
        stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
      },
    };
    const textStyle = {
      display: 'inline',
      overflow: 'visible',
      bgColor: [0, 0, 0, 0],
      color: [0.25, 0.5, 0.75, 1],
      fontSize: 16,
      whiteSpace: 'nowrap',
    };
    const rowRoot = encodeStyleRecordV2({ display: 'block', overflow: 'visible' });
    const rowCard = encodeStyleRecordV2({ display: 'block', overflow: 'visible' });
    const rowText = encodeStyleRecordV2({ display: 'inline', overflow: 'visible' });
    for (const row of [rowRoot, rowCard, rowText]) {
      for (let i = 0; i < 4; i += 1) row[93 + i] = f32Bits([0.25, 0.5, 0.75, 1][i]);
    }
    const layoutMap = new Map([
      [root, { x: 0, y: 0, width: 300, height: 200 }],
      [card, { x: 10, y: 20, width: 100, height: 20 }],
      [text, { x: 10, y: 20, width: 40, height: 20, ellipsis: true, contentW: 35, contentX: 10 }],
    ]);
    const styleMap = new Map([[root, { display: 'block', overflow: 'visible', bgColor: [0, 0, 0, 0], color: [1, 1, 1, 1] }], [card, cardStyle], [text, textStyle]]);
    const rowMap = new Map([[root, rowRoot], [card, rowCard], [text, rowText]]);
    const provider = (node) => {
      if (node && node.nodeType === 3 && node.textContent === '\u2026\u2026') {
        return {
          runs: [{
            text: '\u2026\u2026',
            rect: [10, 20, 20, 20],
            glyphs: [
              { rect: [10, 20, 8, 12], uvs: [0, 0, 1, 1], textureRef: 2, codePoint: 0x2026 },
              { rect: [20, 20, 8, 12], uvs: [0, 0, 1, 1], textureRef: 2, codePoint: 0x2026 },
            ],
          }],
        };
      }
      return {
        runs: [{
          text: 'ABCD',
          rect: [10, 20, 40, 20],
          glyphs: [
            { rect: [10, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [0.25, 0.5, 0.75, 1], selection: true },
            { rect: [20, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [0.25, 0.5, 0.75, 1] },
            { rect: [30, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [0.25, 0.5, 0.75, 1] },
            { rect: [40, 20, 10, 20], uvs: [0, 0, 1, 1], textureRef: 2, color: [0.25, 0.5, 0.75, 1], selection: true },
          ],
        }],
      };
    };
    const input = {
      root,
      viewport: VP,
      styleOf: (node) => styleMap.get(node) || null,
      layoutOf: (node) => layoutMap.get(node) || null,
      styleRecordV2Of: (node) => rowMap.get(node) || null,
      textRunsProvider: provider,
    };
    const { out, jsPlan } = assertParity(adapter, input, 'S2c text decorations/selection/ellipsis/gradient');
    assert.equal(out.plan.textDecorations.length, jsPlan.textDecorations.length, 'textDecorations mirror count');
    assert.equal(out.plan.selectionHighlights.length, jsPlan.selectionHighlights.length, 'selectionHighlights mirror count');
    for (let i = 0; i < jsPlan.textDecorations.length; i += 1) {
      const got = out.plan.textDecorations[i];
      const want = jsPlan.textDecorations[i];
      assert.equal(got.nodeId, want.nodeId);
      assert.equal(got.itemIndex, want.itemIndex);
      assert.equal(got.line, want.line);
      assert.equal(got.style, want.style);
      assert.equal(F32(got.thickness), F32(want.thickness));
      assert.ok(arraysApprox(got.rect, want.rect.map(F32)));
      assert.ok(arraysApprox(got.color, want.color.map(F32)));
    }
    for (let i = 0; i < jsPlan.selectionHighlights.length; i += 1) {
      const got = out.plan.selectionHighlights[i];
      const want = jsPlan.selectionHighlights[i];
      assert.equal(got.nodeId, want.nodeId);
      assert.equal(got.itemIndex, want.itemIndex);
      assert.ok(arraysApprox(got.rect, want.rect.map(F32)));
      assert.ok(arraysApprox(got.color, want.color.map(F32)));
    }
    const glyphs = out.items.filter((item) => item.role === 'glyph');
    assert.ok(glyphs.length >= 2);
    assert.ok(glyphs.every((item) => item.ellipsis === true));
    assert.ok(glyphs.every((item) => item.textGradient && item.textGradient.kind === 'linear'));
    assert.ok(glyphs.some((item) => item.selected === true));
    assert.ok(out.items.some((item) => item.role === 'selection' && item.selectionStyle));
    assert.ok(out.items.some((item) => item.role === 'text-decoration' && item.textDecoration));
    assert.equal(out.drawPlan.textDecorations.length, out.plan.textDecorations.length);
    assert.equal(out.drawPlan.selectionHighlights.length, out.plan.selectionHighlights.length);
  } finally {
    adapter.dispose();
  }
});
