// M496 (S5-7b): render-plan-core adapter binds unified core ABI 5 ONLY.
//
// Covers:
//   - the committed crates/audit-core/dist-v5/audit_core.wasm
//     (air_core_abi_version() == 5, air_core_capabilities() == 0x3fffffe,
//     242 exports) instantiates and builds a simple render plan (a
//     background-color div) end-to-end;
//   - ABI-5-only constants: RENDER_PLAN_CORE_SUPPORTED_CORE_ABI == [5],
//     capability known mask 0x3fffffe, 55-export required base;
//   - ABI 2 / 3 / 4 bindings (synthetic probes on the dist-v5 export surface
//     and the real committed dist-v2 / dist-v3 / dist-v4 artifacts) fail
//     closed with the typed RenderPlanCoreError CORE_ABI_VERSION_UNSUPPORTED
//     (and ABI 1 / 6 too);
//   - ABI 5 capability masks outside the dist-v5 known mask or with reserved
//     bit 0 fail closed as CAPABILITIES_INVALID; missing RENDER /
//     RENDER_EXT fail as CAPABILITY_UNSUPPORTED; a missing required render
//     export fails as MISSING_EXPORTS (55-export base);
//   - the kernel staging and feature-detect slices still work on dist-v5:
//     rev1 / rev2 / rev3 StyleRecord rows stage unchanged (no rev0
//     downgrade), S2e blend group staging, abi-v9 composed filter-matrix
//     table, abi-v10 bg-geometry table, S2d / S2f / S2i feature detection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import {
  RENDER_PLAN_CORE_CAPABILITY,
  RENDER_PLAN_CORE_CAPABILITY_V4,
  RENDER_PLAN_CORE_CAPABILITY_V5,
  RENDER_PLAN_CORE_CORE_ABI_VERSION_V4,
  RENDER_PLAN_CORE_CORE_ABI_VERSION_V5,
  RENDER_PLAN_CORE_ERROR,
  RENDER_PLAN_CORE_REQUIRED_EXPORTS_43,
  RENDER_PLAN_CORE_REQUIRED_EXPORTS_52,
  RENDER_PLAN_CORE_REQUIRED_EXPORTS_55,
  RENDER_PLAN_CORE_SUPPORTED_CORE_ABI,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
  normalizeStyleRowForKernel,
} from '../../src/air-runtime/render-plan-core.mjs';
import { STYLE_RECORD_V2_SCHEMA_REV_V1 } from '../../src/air-contracts/style-record-v2.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const V5_WASM = new Uint8Array(readFileSync(DIST_V5_URL));
const DIST_V5_CAPABILITIES = 0x3fffffe;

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

function expectCoreError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof RenderPlanCoreError,
      `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`,
    );
    assert.equal(err.name, 'RenderPlanCoreError');
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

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

function buildFixture(declarations) {
  resetIds();
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.card', declarations }]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
  ]);
  return {
    root,
    card,
    input: {
      root,
      styleOf: (node) => res.styles.get(node) || null,
      layoutOf: (node) => boxes.get(node) || null,
      viewport: VP,
      styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
      styleRecordV2SideTables: res.sideTablesV2,
    },
  };
}

function syntheticRow(overrides = {}) {
  const row = new Uint32Array(128);
  row[1] = 2; // display: block
  const scratchF32 = new Float32Array(1);
  const scratchU32 = new Uint32Array(scratchF32.buffer);
  scratchF32[0] = 1;
  row[92] = scratchU32[0]; // background-color alpha 1
  for (const [index, value] of Object.entries(overrides)) row[Number(index)] = value >>> 0;
  return row;
}

function syntheticInput(row) {
  resetIds();
  const root = el('div', 'root');
  return {
    root,
    styleOf: () => ({ bgColor: [0.2, 0.3, 0.4, 1] }),
    layoutOf: (node) => (node === root ? { x: 0, y: 0, width: 50, height: 50 } : null),
    viewport: VP,
    styleRecordV2Of: () => row,
  };
}

test('M496 ABI 5 only: committed dist-v5 binds with ABI-5-only constants and builds a background-color div', () => {
  assert.equal(V5_CORE.exports.air_core_abi_version(), 5);
  assert.equal(V5_CORE.exports.air_core_capabilities(), DIST_V5_CAPABILITIES);
  assert.equal(Object.keys(V5_CORE.exports).length, 242, 'committed dist-v5 exposes 242 exports');

  assert.deepEqual([...RENDER_PLAN_CORE_SUPPORTED_CORE_ABI], [5]);
  assert.equal(RENDER_PLAN_CORE_CORE_ABI_VERSION_V5, 5);
  assert.equal(RENDER_PLAN_CORE_CORE_ABI_VERSION_V4, 4, 'historical ABI 4 constant stays exported');
  assert.equal(RENDER_PLAN_CORE_CAPABILITY_V5.KNOWN_MASK, DIST_V5_CAPABILITIES);
  assert.equal(RENDER_PLAN_CORE_CAPABILITY_V4.KNOWN_MASK, 0x7ffe, 'historical ABI 4 mask stays exported');
  assert.equal(RENDER_PLAN_CORE_CAPABILITY.RENDER, 0x8);
  assert.equal(RENDER_PLAN_CORE_CAPABILITY.RENDER_EXT, 0x800);
  assert.equal(RENDER_PLAN_CORE_REQUIRED_EXPORTS_55.length, 55);
  assert.equal(RENDER_PLAN_CORE_REQUIRED_EXPORTS_52.length, 52, 'historical ABI 2 export list stays exported');
  assert.equal(RENDER_PLAN_CORE_REQUIRED_EXPORTS_43.length, 43, 'historical v1 export list stays exported');

  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    assert.equal(adapter.coreAbiVersion, 5);
    assert.equal(adapter.abiVersion, 3, 'render namespace ABI stays 3 under core ABI 5');
    assert.equal(adapter.capabilities, DIST_V5_CAPABILITIES);
    assert.equal(adapter.requiredExports.length, 55, 'ABI 5 requires the 55-export base');
    assert.equal(adapter.handoffAvailable, true);
    assert.deepEqual({ ...adapter.describe() }, {
      schema: 'render-plan-core/1',
      mode: 'core',
      namespace: 'render',
      abiVersion: 3,
      coreAbiVersion: 5,
      capabilities: DIST_V5_CAPABILITIES,
      handoffAvailable: true,
      s2dAvailable: true,
      s2eAvailable: true,
      requiredExportCount: 55,
      disposed: false,
    });
    for (const bit of [
      RENDER_PLAN_CORE_CAPABILITY.RENDER,
      RENDER_PLAN_CORE_CAPABILITY.RENDER_EXT,
      RENDER_PLAN_CORE_CAPABILITY.ARENA_HANDOFF,
      RENDER_PLAN_CORE_CAPABILITY_V5.RENDER_FILTER_MATRIX,
      RENDER_PLAN_CORE_CAPABILITY_V5.RENDER_BG_GEOMETRY,
      RENDER_PLAN_CORE_CAPABILITY_V5.LAYOUT_STICKY_V1,
      RENDER_PLAN_CORE_CAPABILITY_V5.STYLE_SELECTOR_QUERY,
    ]) {
      assert.equal(adapter.hasCapability(bit), true, `capability 0x${bit.toString(16)}`);
    }

    // Simple render plan: one background-color div, parity with the JS oracle.
    const fixture = buildFixture({ 'background-color': 'rgb(9, 9, 9)' });
    const out = adapter.buildPlan(fixture.input);
    assert.equal(out.ok, true);
    assert.equal(out.itemCount, 1);
    assert.equal(out.items.length, 1);
    const item = out.items[0];
    assert.equal(item.role, 'background');
    assert.equal(item.nodeId, fixture.card.nodeId);
    assert.ok(Math.abs(item.color[0] - 9 / 255) < 1e-6, `red ${item.color[0]}`);
    assert.ok(Math.abs(item.color[1] - 9 / 255) < 1e-6, `green ${item.color[1]}`);
    assert.ok(Math.abs(item.color[2] - 9 / 255) < 1e-6, `blue ${item.color[2]}`);
    assert.ok(Math.abs(item.color[3] - 1) < 1e-6, `alpha ${item.color[3]}`);
    assert.equal(out.stats.rev1DowngradedRows, 0, 'no rev0 downgrade path survives on ABI 5');

    const jsPlan = buildRenderPlan(fixture.input);
    assert.equal(jsPlan.items.length, out.itemCount, 'item count parity with JS oracle');
    assert.equal(jsPlan.items[0].role, item.role, 'role parity with JS oracle');
  } finally {
    adapter.dispose();
  }
});

test('M496 ABI 5 only: synthetic ABI 2 / 3 / 4 bindings on the dist-v5 surface fail closed typed', () => {
  for (const abi of [1, 2, 3, 4, 6]) {
    expectCoreError(
      () => createRenderPlanCoreAdapter({
        exports: { ...V5_CORE.exports, air_core_abi_version: () => abi },
        memory: V5_CORE.memory,
      }),
      RENDER_PLAN_CORE_ERROR.CORE_ABI_VERSION_UNSUPPORTED,
      (err) => err.abiVersion === abi
        && Array.isArray(err.supported) === true
        && err.supported.length === 1
        && err.supported[0] === 5,
    );
  }
  // Even a synthetic ABI 4 probe that advertises the old v4 known mask 0x7ffe
  // is rejected on ABI version alone (before any capability routing).
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: {
        ...V5_CORE.exports,
        air_core_abi_version: () => 4,
        air_core_capabilities: () => 0x7ffe,
      },
      memory: V5_CORE.memory,
    }),
    RENDER_PLAN_CORE_ERROR.CORE_ABI_VERSION_UNSUPPORTED,
    (err) => err.abiVersion === 4,
  );
});

test('M496 ABI 5 only: real committed dist-v2 / dist-v3 / dist-v4 artifacts are rejected typed', (t) => {
  const artifacts = [
    ['dist-v2', '../../crates/audit-core/dist-v2/audit_core.wasm', 2],
    ['dist-v3', '../../crates/audit-core/dist-v3/audit_core.wasm', 3],
    ['dist-v4', '../../crates/audit-core/dist-v4/audit_core.wasm', 4],
  ];
  for (const [label, rel, expectedAbi] of artifacts) {
    const url = new URL(rel, import.meta.url);
    if (!existsSync(url)) {
      t.diagnostic(`${label} artifact absent; synthetic rejection above still covers ABI ${expectedAbi}`);
      continue;
    }
    const core = instantiate(new Uint8Array(readFileSync(url)));
    assert.equal(core.exports.air_core_abi_version(), expectedAbi, `${label} reports ABI ${expectedAbi}`);
    expectCoreError(
      () => createRenderPlanCoreAdapter(core),
      RENDER_PLAN_CORE_ERROR.CORE_ABI_VERSION_UNSUPPORTED,
      (err) => err.abiVersion === expectedAbi
        && err.supported.length === 1
        && err.supported[0] === 5,
    );
  }
});

test('M496 ABI 5 only: capability masks, missing capabilities and missing exports fail closed typed', () => {
  const withCaps = (mask) => createRenderPlanCoreAdapter({
    exports: { ...V5_CORE.exports, air_core_capabilities: () => mask },
    memory: V5_CORE.memory,
  });
  // Reserved bit 0 / unknown bits outside the dist-v5 known mask 0x3fffffe.
  for (const mask of [0x3fffffd, 0x3fffffe | (1 << 26), 0xfffffff, 0xffffffff, 0.5]) {
    expectCoreError(
      () => withCaps(mask),
      RENDER_PLAN_CORE_ERROR.CAPABILITIES_INVALID,
      (err) => err.capabilities === mask,
    );
  }
  // Missing RENDER namespace bit (0x8).
  expectCoreError(
    () => withCaps(DIST_V5_CAPABILITIES & ~0x8),
    RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
    (err) => err.requiredBit === 0x8,
  );
  // Missing CAP_RENDER_EXT (0x800).
  expectCoreError(
    () => withCaps(DIST_V5_CAPABILITIES & ~0x800),
    RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
    (err) => err.requiredBit === 0x800 && err.reason === 'render-ext-missing',
  );
  // Valid subset mask binds (feature availability is export feature-detected).
  const subset = withCaps(0x1ffe);
  try {
    assert.equal(subset.coreAbiVersion, 5);
    assert.equal(subset.s2dAvailable, true);
    assert.equal(subset.s2eAvailable, true);
  } finally {
    subset.dispose();
  }
  // Missing required render export fails closed with the 55-export base count.
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...V5_CORE.exports, air_render_set_side_tables: undefined },
      memory: V5_CORE.memory,
    }),
    RENDER_PLAN_CORE_ERROR.MISSING_EXPORTS,
    (err) => err.missing.includes('air_render_set_side_tables')
      && err.coreAbiVersion === 5
      && err.expectedExportCount === 55,
  );
});

test('M496 ABI 5 only: kernel staging and feature-detect slices keep working on dist-v5', () => {
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    // Feature detection: S2d / S2e / S2f / S2i / abi-v9 / abi-v10 exports present
    // on dist-v5; abi-v11 per-step filter matrix is not in dist-v5 yet.
    assert.equal(adapter.s2dAvailable, true);
    assert.equal(adapter.s2eAvailable, true);
    assert.equal(adapter.s2fAvailable, true);
    assert.equal(adapter.s2iAvailable, true);
    assert.equal(adapter.filterMatrixAvailable, true);
    assert.equal(adapter.bgGeometryAvailable, true);
    assert.equal(adapter.filterStepMatrixAvailable, false);

    // rev1 / rev2 / rev3 StyleRecord rows stage unchanged (no downgrade).
    for (const rev of [1, 2, 3]) {
      const staged = normalizeStyleRowForKernel(syntheticRow({ 0: rev }), 5, 3);
      assert.equal(staged.row[0], rev, `rev ${rev} staged unchanged`);
      assert.equal(staged.revDowngraded, false, `rev ${rev} never downgraded`);
    }
    const rev1 = new Uint32Array(128);
    rev1[0] = STYLE_RECORD_V2_SCHEMA_REV_V1;
    const stagedRev1 = normalizeStyleRowForKernel(rev1, 5);
    assert.equal(stagedRev1.row[0], STYLE_RECORD_V2_SCHEMA_REV_V1);
    assert.equal(stagedRev1.revDowngraded, false);

    // rev1/2/3 rows build end-to-end on dist-v5.
    for (const rev of [1, 2, 3]) {
      const out = adapter.buildPlan(syntheticInput(syntheticRow({ 0: rev })));
      assert.equal(out.ok, true, `rev ${rev} build ok`);
      assert.equal(out.itemCount, 1, `rev ${rev} emits the box item`);
      assert.equal(out.stats.rev1DowngradedRows, 0, `rev ${rev} not downgraded`);
    }

    // S2e blend/group staging + abi-v9 composed filter-matrix table.
    const blendScene = buildFixture({
      'background-color': 'rgb(9, 9, 9)',
      'mix-blend-mode': 'multiply',
      isolation: 'isolate',
    });
    const blendOut = adapter.buildPlan(blendScene.input);
    assert.equal(blendOut.ok, true);
    assert.deepEqual(blendOut.items.map((item) => item.role), ['group-open', 'background', 'group-close']);
    assert.equal(blendOut.plan.groups.length, 1);
    assert.equal(blendOut.plan.groups[0].mixBlendMode, 'multiply');
    assert.equal(blendOut.plan.groups[0].isolation, 'isolate');

    const filterScene = buildFixture({
      'background-color': 'rgb(9, 9, 9)',
      filter: 'blur(2px)',
    });
    const filterOut = adapter.buildPlan(filterScene.input);
    assert.equal(filterOut.ok, true);
    assert.ok(filterOut.filterStateCount >= 1, 'filter state rows decoded');
    assert.equal(filterOut.filterMatrixCount, filterOut.filterStateCount, 'abi-v9 matrix rows per filter state');
    assert.ok(filterOut.filterMatrices.length > 0, 'abi-v9 filter matrices read');

    // abi-v10 bg-geometry table decoded for a gradient background layer.
    const bgScene = buildFixture({
      'background-color': 'rgb(9, 9, 9)',
      'background-image': 'linear-gradient(90deg, red, blue)',
    });
    const bgOut = adapter.buildPlan(bgScene.input);
    assert.equal(bgOut.ok, true);
    assert.ok(bgOut.bgGeometryCount >= 1, 'abi-v10 bg-geometry rows decoded');
    assert.ok(bgOut.bgGeometryRows.length >= 1, 'bgGeometryRows materialized');
  } finally {
    adapter.dispose();
  }
});
