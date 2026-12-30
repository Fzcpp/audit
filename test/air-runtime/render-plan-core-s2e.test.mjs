// M377 S2e: render-plan core adapter filters / groups slice (kernel Cargo
// feature `abi-v4`, export feature-detection).
//
// Covers:
//   - Core ABI 4 binding acceptance: the committed `dist-v4` unified core
//     (abi 4 / caps 0x7ffe, 73 render exports) binds with `s2eAvailable: true`
//     and the 55-export abi-v3 base required set; ABI 4 capability masks are
//     validated locally (reserved / unknown bits, missing RENDER /
//     RENDER_EXT); M417 accepts Core ABI 5 on the same base surface (ABI 6
//     rejected); rev1 rows stage unchanged on ABI 4;
//   - feature detection: every one of the 13 S2e exports is required for
//     `s2eAvailable`; wrong strides fail closed with STRIDE_MISMATCH and
//     throwing probes with STRIDE_PROBE_FAILED; dist-v2 / dist-v3 cores stay
//     `s2eAvailable: false` and keep the legacy mix-blend-mode / isolation
//     pre-scan + kernel feature 16/17/18/24 fail-closed behavior;
//   - pre-scan: unsupported mix-blend-mode / isolation keywords fail closed
//     with STAGING_UNSUPPORTED_BLEND (display: none skips validation like the
//     JS walker); supported keywords stage blend rows;
//   - JS-oracle parity (`buildRenderPlan` + `createDrawRenderPlan` +
//     `packRenderPlan`) for: blend / isolation / opacity groups, nested
//     groups, plus-lighter, zero-rect fallback, clipped-away markers and clip
//     stamping, pseudo groups, full filter chains (color steps + opacity fold
//     + blur + drop-shadow + url + truncation + identity/url-only no-item),
//     backdrop non-blur ignore + blur RSS, `plan.groups` / `plan.filters` /
//     `item.filterState` / `item.filter` deep equality, group-marker item
//     metadata and the kernel draw map / `drawPlan` remap;
//   - session hygiene: stale blend rows / filter tables are cleared across
//     builds in the persistent session;
//   - optional standalone abi-v4 kernel wasm (`out/abi-v4/...`, skips when
//     absent) behind synthetic Core ABI 4 probes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  buildRenderPlan,
  createDrawRenderPlan,
  packRenderPlan,
  preparePseudoElements,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan.mjs';
import { groupInstances } from '../../src/air-render/batch.mjs';
import {
  RENDER_PLAN_CORE_CAPABILITY_V4,
  RENDER_PLAN_CORE_ERROR,
  RENDER_PLAN_CORE_FEATURE,
  RENDER_PLAN_CORE_S2E_EXPORTS,
  RENDER_PLAN_CORE_STATUS,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
  normalizeStyleRowForKernel,
} from '../../src/air-runtime/render-plan-core.mjs';
import { STYLE_RECORD_V2_SCHEMA_REV_V1 } from '../../src/air-contracts/style-record-v2.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const V4_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v4/audit_core.wasm', import.meta.url)));
const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const V2_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url)));
const ABI_V4_WASM_PATH = process.env.AUDIT_RENDER_ABI_V4_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v4', 'audit_render_plan_kernel.wasm');
const ABI_V4_SKIP = existsSync(ABI_V4_WASM_PATH)
  ? false
  : `abi-v4 render kernel wasm not built at ${ABI_V4_WASM_PATH} (cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v4 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, copy to out/abi-v4/audit_render_plan_kernel.wasm)`;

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

function makeAdapter(bytes = V4_WASM) {
  return createRenderPlanCoreAdapter(instantiate(bytes));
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

/**
 * Resolver-backed scene fixture. `build(root, boxes)` adds nodes; `extrasFor`
 * returns per-node extras overrides (e.g. mixBlendMode / isolation folded into
 * the resolver box extras exactly like the runtime does).
 */
function buildScene({ rules, build, extrasFor = null, pseudo = null }) {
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
  const styleRecordV2Of = (node, pseudoName) => {
    const key = pseudoName === undefined ? null : pseudoName;
    return resolver.getStyleRecordV2(node, key);
  };
  const input = {
    root,
    viewport: VP,
    styleOf: (node) => res.styles.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    styleRecordV2Of,
    styleRecordV2SideTables: res.sideTablesV2,
    boxExtrasOf,
  };
  if (pseudo) {
    const pseudoBoxes = pseudo.pseudoBoxes || {};
    const contents = pseudo.contents || {};
    const descriptors = preparePseudoElements(root, {
      getPseudoStyle: (node, pseudoName) => resolver.resolvePseudo(node, pseudoName, { viewport: VP }),
      getPseudoContent: (node, pseudoName) => contents[`${node.nodeId}:${pseudoName}`] || '',
      layoutPseudoBox: (node, pseudoName) => pseudoBoxes[`${node.nodeId}:${pseudoName}`] || null,
    });
    input.pseudoElements = descriptors;
    input.pseudoBoxExtrasOf = (node, pseudoName) => {
      const base = typeof resolver.getBoxExtras === 'function' ? resolver.getBoxExtras(node, pseudoName) : null;
      const extra = pseudo.extrasFor ? pseudo.extrasFor(node, pseudoName, base) : null;
      if (!extra) return base;
      return base ? { ...base, ...extra } : extra;
    };
  }
  return { root, tree, resolver, res, boxes, input };
}

// ---------------------------------------------------------------------------
// Parity projections (mirror render-plan-core.test.mjs + group metadata)
// ---------------------------------------------------------------------------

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
    uvRect: item.uvRect ? item.uvRect.map(F32) : null,
    flags: (item.flags || 0) & ~128,
    opacity: F32(item.opacity),
    extra: item.extra.map(F32),
    pseudo: item.pseudo || null,
    groupId: item.groupId === undefined ? null : item.groupId,
    groupBoundary: item.groupBoundary === undefined ? null : item.groupBoundary,
    blendMode: item.blendMode === undefined ? null : item.blendMode,
    mixBlendMode: item.mixBlendMode === undefined ? null : item.mixBlendMode,
    isolation: item.isolation === undefined ? null : item.isolation,
    isolated: item.isolated === undefined ? null : item.isolated,
    itemStart: item.itemStart === undefined ? null : item.itemStart,
    itemEnd: item.itemEnd === undefined ? null : item.itemEnd,
  };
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

function assertS2eParity(adapter, input, label, options = {}) {
  const jsPlan = buildRenderPlan(input);
  const jsDraw = createDrawRenderPlan(jsPlan);
  const jsPacked = packRenderPlan(jsPlan);
  const out = adapter.buildPlan(input);
  assert.equal(out.itemCount, jsPlan.items.length, `${label}: item count`);
  assert.deepEqual(out.items.map(projectItem), jsPlan.items.map(projectItem), `${label}: items`);
  for (let i = 0; i < jsPlan.items.length; i += 1) {
    const jsItem = jsPlan.items[i];
    const outItem = out.items[i];
    if (jsItem.role === 'filter') {
      assert.deepEqual(outItem.filterState, jsItem.filterState, `${label}: item ${i} filterState`);
      assert.deepEqual(outItem.filter, jsItem.filter, `${label}: item ${i} filter alias`);
    } else {
      assert.equal(outItem.filterState, undefined, `${label}: item ${i} has no filterState`);
    }
  }
  assert.deepEqual(out.plan.groups, jsPlan.groups, `${label}: plan.groups`);
  assert.deepEqual(out.plan.filters, jsPlan.filters, `${label}: plan.filters`);
  assert.equal(out.groupCount, jsPlan.groups.length, `${label}: group table count`);
  assert.equal(out.filterStateCount, jsPlan.filters.length, `${label}: filter state table count`);
  // Item matrices vs renderPlanItemToInstanceFields (includes group markers).
  for (let i = 0; i < jsPlan.items.length; i += 1) {
    const fields = renderPlanItemToInstanceFields(jsPlan.items[i]);
    const expectedMatrix = [...fields.aMatLoc1, ...fields.aMatLoc2.slice(0, 2)].map(F32);
    assert.deepEqual(out.itemMatrices[i].matrix.map(F32), expectedMatrix, `${label}: item ${i} matrix`);
  }
  // Draw map excludes group markers / filter items like createDrawRenderPlan.
  assert.deepEqual(Array.from(out.drawItems), expectedDrawIndices(jsPlan), `${label}: draw map`);
  assert.equal(out.drawItemCount, jsDraw.items.length, `${label}: draw item count`);
  assert.deepEqual(out.drawPlan.items.map(projectItem), jsDraw.items.map(projectItem), `${label}: drawPlan items`);
  assert.deepEqual(out.drawPlan.groups, jsDraw.groups, `${label}: drawPlan.groups stays full-plan`);
  assert.deepEqual(out.drawPlan.filters, jsDraw.filters, `${label}: drawPlan.filters stays full-plan`);
  assert.equal(out.drawPlan.itemCount, jsDraw.items.length, `${label}: drawPlan itemCount`);
  if (options.checkInstances) {
    assert.equal(out.instanceCount, jsPacked.instanceCount, `${label}: instance count`);
    assert.equal(out.instances.length, jsPacked.buffer.length, `${label}: instance buffer length`);
    for (let i = 0; i < out.instances.length; i += 1) {
      assert.ok(Math.abs(out.instances[i] - jsPacked.buffer[i]) <= 1e-6, `${label}: instance float ${i}`);
    }
  }
  return { out, jsPlan, jsDraw, jsPacked };
}

// ---------------------------------------------------------------------------
// 1. Core ABI 4 binding + feature detection
// ---------------------------------------------------------------------------

test('M377 S2e binding: dist-v4 core (Core ABI 4 / caps 0x7ffe) accepted, s2eAvailable true, rev1 staged unchanged', () => {
  const adapter = makeAdapter(V4_WASM);
  try {
    assert.equal(adapter.coreAbiVersion, 4);
    assert.equal(adapter.capabilities, 0x7ffe);
    assert.equal(adapter.abiVersion, 3);
    assert.equal(adapter.requiredExports.length, 55);
    assert.equal(adapter.handoffAvailable, true);
    assert.equal(adapter.s2dAvailable, true);
    assert.equal(adapter.s2eAvailable, true);
    assert.ok(Object.isFrozen(adapter.describe()));
    assert.deepEqual({ ...adapter.describe() }, {
      schema: 'render-plan-core/1',
      mode: 'core',
      namespace: 'render',
      abiVersion: 3,
      coreAbiVersion: 4,
      capabilities: 0x7ffe,
      handoffAvailable: true,
      s2dAvailable: true,
      s2eAvailable: true,
      requiredExportCount: 55,
      disposed: false,
    });
    assert.equal(adapter.hasCapability(RENDER_PLAN_CORE_CAPABILITY_V4.RENDER_FILTERS_GROUPS), true);
    assert.equal(adapter.hasCapability(RENDER_PLAN_CORE_CAPABILITY_V4.RENDER_RESOURCES), true);
    // Core ABI 4 keeps the ABI 3-or-better rev1 staging policy: rev1 rows are
    // validated and staged unchanged (no rev0 downgrade).
    const rev1 = new Uint32Array(128);
    rev1[0] = STYLE_RECORD_V2_SCHEMA_REV_V1;
    const staged = normalizeStyleRowForKernel(rev1, 4);
    assert.equal(staged.revDowngraded, false);
    assert.equal(staged.row[0], STYLE_RECORD_V2_SCHEMA_REV_V1);
  } finally {
    adapter.dispose();
  }
});

test('M377 S2e binding: ABI 4 capability mask validation, missing exports, ABI 5 accepted (M417) and ABI 6 unsupported', () => {
  const v4 = instantiate(V4_WASM);
  const withCaps = (mask) => createRenderPlanCoreAdapter({
    exports: { ...v4.exports, air_core_capabilities: () => mask },
    memory: v4.memory,
  });
  // Valid subset masks are accepted (the binding requires RENDER + RENDER_EXT).
  const subset = withCaps(0x1ffe);
  assert.equal(subset.coreAbiVersion, 4);
  assert.equal(subset.s2eAvailable, true, 'S2e availability is export feature-detected');
  subset.dispose();
  // Reserved bit 0 / unknown bits (outside the v4 known mask 0x7ffe) fail closed.
  for (const mask of [0x7ffe | (1 << 20), 0x7fff, 0xffffffff]) {
    expectCoreError(
      () => withCaps(mask),
      RENDER_PLAN_CORE_ERROR.CAPABILITIES_INVALID,
      (err) => err.capabilities === mask,
    );
  }
  // Non-integer capability values fail closed.
  expectCoreError(() => withCaps(0.5), RENDER_PLAN_CORE_ERROR.CAPABILITIES_INVALID);
  // Missing RENDER namespace bit (0x8).
  expectCoreError(
    () => withCaps(0x7ffe & ~0x8),
    RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
    (err) => err.requiredBit === 0x8,
  );
  // Missing CAP_RENDER_EXT (0x800).
  expectCoreError(
    () => withCaps(0x7ffe & ~0x800),
    RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
    (err) => err.requiredBit === 0x800 && err.reason === 'render-ext-missing',
  );
  // Missing required base render export on ABI 4 fails closed.
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...v4.exports, air_render_set_side_tables: undefined },
      memory: v4.memory,
    }),
    RENDER_PLAN_CORE_ERROR.MISSING_EXPORTS,
    (err) => err.missing.includes('air_render_set_side_tables') && err.coreAbiVersion === 4 && err.expectedExportCount === 55,
  );
  // M417: Core ABI 5 is accepted on the 55-export abi-v3 base surface (the v4
  // core exports satisfy it and its 0x7ffe capability mask is inside the v5
  // known mask 0x3fffffe); ABI 6 remains unsupported.
  const abi5 = createRenderPlanCoreAdapter({
    exports: { ...v4.exports, air_core_abi_version: () => 5 },
    memory: v4.memory,
  });
  assert.equal(abi5.coreAbiVersion, 5);
  assert.equal(abi5.s2eAvailable, true, 'ABI 5 keeps S2e export feature detection');
  abi5.dispose();
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...v4.exports, air_core_abi_version: () => 6 },
      memory: v4.memory,
    }),
    RENDER_PLAN_CORE_ERROR.CORE_ABI_VERSION_UNSUPPORTED,
    (err) => err.abiVersion === 6,
  );
});

test('M377 S2e feature detection: partial export surfaces stay off; stride probes fail closed', () => {
  const v4 = instantiate(V4_WASM);
  // Every single missing S2e export keeps feature detection off.
  for (const name of RENDER_PLAN_CORE_S2E_EXPORTS) {
    const partialExports = { ...v4.exports };
    delete partialExports[name];
    const adapter = createRenderPlanCoreAdapter({ exports: partialExports, memory: v4.memory });
    assert.equal(adapter.s2eAvailable, false, `missing ${name} keeps s2eAvailable false`);
    assert.equal(adapter.describe().s2eAvailable, false);
    adapter.dispose();
  }
  // Wrong strides fail closed with STRIDE_MISMATCH.
  const strideCases = [
    ['air_render_group_stride_floats', 11, 'groupFloats', 12],
    ['air_render_filter_state_stride_floats', 7, 'filterStateFloats', 8],
    ['air_render_filter_step_stride_floats', 3, 'filterStepFloats', 4],
    ['air_render_filter_function_stride_floats', 11, 'filterFunctionFloats', 12],
  ];
  for (const [exportName, actual, stride, expected] of strideCases) {
    expectCoreError(
      () => createRenderPlanCoreAdapter({
        exports: { ...v4.exports, [exportName]: () => actual },
        memory: v4.memory,
      }),
      RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
      (err) => err.stride === stride && err.actual === actual && err.expected === expected,
    );
  }
  // Throwing stride probe maps to STRIDE_PROBE_FAILED.
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...v4.exports, air_render_group_stride_floats: () => { throw new Error('s2e probe boom'); } },
      memory: v4.memory,
    }),
    RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
    (err) => err.stride === 's2e',
  );
});

test('M377 S2e: dist-v2/v3 cores keep s2eAvailable=false and fail closed for filters/groups/mix-blend', () => {
  for (const [label, core] of [['v3', V3_CORE], ['v2', V2_CORE]]) {
    const adapter = createRenderPlanCoreAdapter(core);
    try {
      assert.equal(adapter.s2eAvailable, false, `${label}: s2eAvailable false`);
      assert.equal(adapter.describe().s2eAvailable, false, `${label}: describe s2eAvailable false`);
    } finally {
      adapter.dispose();
    }
  }
  const v3 = createRenderPlanCoreAdapter(V3_CORE);
  try {
    // mix-blend-mode / isolation keep failing closed pre-scan (no row slot on
    // non-S2e kernels).
    const blendScene = buildScene({
      rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)' } }],
      build: (root, boxes) => ({ card: addEl(root, boxes, 'div', 'card', [10, 20, 100, 60]) }),
      extrasFor: (node) => (node.className === 'card' ? { mixBlendMode: 'multiply' } : null),
    });
    expectCoreError(
      () => v3.buildPlan(blendScene.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_LEGACY_EXTRAS,
      (err) => err.field === 'mix-blend-mode' && err.nodeId === blendScene.tree.card.nodeId,
    );
    const isoScene = buildScene({
      rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)' } }],
      build: (root, boxes) => ({ card: addEl(root, boxes, 'div', 'card', [10, 20, 100, 60]) }),
      extrasFor: (node) => (node.className === 'card' ? { isolation: 'isolate' } : null),
    });
    expectCoreError(
      () => v3.buildPlan(isoScene.input),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_LEGACY_EXTRAS,
      (err) => err.field === 'isolation',
    );
    // Kernel feature 16/17/18/24 keep failing closed on abi-v2/v3 kernels.
    const filterCases = [
      ['filter: drop-shadow(1px 2px 3px rgb(0, 0, 0))', RENDER_PLAN_CORE_FEATURE.FILTER_DROP_SHADOW],
      ['filter: url(#blur)', RENDER_PLAN_CORE_FEATURE.FILTER_URL],
      ['filter: brightness(0.5)', RENDER_PLAN_CORE_FEATURE.FILTER_COMPOSITE],
    ];
    for (const [decl, feature] of filterCases) {
      const scene = buildScene({
        rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', filter: decl.slice(decl.indexOf(':') + 1).trim() } }],
        build: (root, boxes) => ({ card: addEl(root, boxes, 'div', 'card', [10, 20, 100, 60]) }),
      });
      expectCoreError(
        () => v3.buildPlan(scene.input),
        RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
        (err) => err.feature === feature && err.nodeId === scene.tree.card.nodeId,
      );
    }
    const groupScene = buildScene({
      rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', opacity: '0.5', filter: 'blur(2px)' } }],
      build: (root, boxes) => ({ card: addEl(root, boxes, 'div', 'card', [10, 20, 100, 60]) }),
    });
    expectCoreError(
      () => v3.buildPlan(groupScene.input),
      RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
      (err) => err.feature === RENDER_PLAN_CORE_FEATURE.GROUP_ISOLATION,
    );
  } finally {
    v3.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. Pre-scan: blend keyword validation
// ---------------------------------------------------------------------------

test('M377 S2e pre-scan: unsupported blend/isolation keywords fail closed with STAGING_UNSUPPORTED_BLEND', () => {
  const adapter = makeAdapter(V4_WASM);
  try {
    const makeScene = (extras) => buildScene({
      rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)' } }],
      build: (root, boxes) => ({ card: addEl(root, boxes, 'div', 'card', [10, 20, 100, 60]) }),
      extrasFor: (node) => (node.className === 'card' ? extras : null),
    });
    for (const [extras, field] of [
      [{ mixBlendMode: 'bogus-mode' }, 'mix-blend-mode'],
      [{ mixBlendMode: 'initial' }, 'mix-blend-mode'],
      [{ mixBlendMode: 42 }, 'mix-blend-mode'],
      [{ isolation: 'bogus-iso' }, 'isolation'],
      [{ isolation: 'initial' }, 'isolation'],
    ]) {
      const scene = makeScene(extras);
      expectCoreError(
        () => adapter.buildPlan(scene.input),
        RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_BLEND,
        (err) => err.field === field && err.nodeId === scene.tree.card.nodeId && err.stage === 'pre-scan',
      );
    }
    // display:none elements skip blend validation like the JS walker.
    const hidden = buildScene({
      rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', display: 'none' } }],
      build: (root, boxes) => ({ card: addEl(root, boxes, 'div', 'card', [10, 20, 100, 60]) }),
      extrasFor: (node) => (node.className === 'card' ? { mixBlendMode: 'bogus-mode' } : null),
    });
    const hiddenOut = adapter.buildPlan(hidden.input);
    assert.equal(hiddenOut.groupCount, 0);
    assert.equal(hiddenOut.stats.blendNonDefaultRows, 0);
    // Supported keywords stage blend rows (mix-blend-mode: multiply=1,
    // isolation isolate=1, plus-lighter=16).
    const supported = buildScene({
      rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)' } }],
      build: (root, boxes) => ({ card: addEl(root, boxes, 'div', 'card', [10, 20, 100, 60]) }),
      extrasFor: (node) => (node.className === 'card' ? { mixBlendMode: 'plus-lighter', isolation: 'isolate' } : null),
    });
    const supportedOut = adapter.buildPlan(supported.input);
    assert.equal(supportedOut.stats.blendRows, supportedOut.stats.nodes);
    assert.equal(supportedOut.stats.blendNonDefaultRows, 1);
    assert.equal(supportedOut.plan.groups.length, 1);
    assert.equal(supportedOut.plan.groups[0].blendMode, 'plus-lighter');
    assert.equal(supportedOut.plan.groups[0].isolation, 'isolate');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. JS-oracle parity
// ---------------------------------------------------------------------------

test('M377 S2e parity: mix-blend-mode / isolation / opacity groups + full filter chain match JS buildRenderPlan', () => {
  const adapter = makeAdapter(V4_WASM);
  try {
    const scene = buildScene({
      rules: [
        {
          selector: '.card',
          declarations: {
            'background-color': 'rgb(9, 9, 9)',
            'border-radius': '6px',
            'filter': 'drop-shadow(1px 2px 3px rgb(0, 0, 0)) brightness(0.5) url(#f)',
            'opacity': '0.5',
          },
        },
        { selector: '.kid', declarations: { 'background-color': 'rgb(0, 0, 255)' } },
      ],
      build: (root, boxes) => {
        const card = addEl(root, boxes, 'div', 'card', [10, 20, 100, 60]);
        const kid = addEl(card, boxes, 'div', 'kid', [20, 30, 20, 20]);
        return { card, kid };
      },
      extrasFor: (node) => (node.className === 'card' ? { mixBlendMode: 'multiply', isolation: 'isolate' } : null),
    });
    const { out, jsPlan } = assertS2eParity(adapter, scene.input, 'groups+filter', { checkInstances: true });
    // Group boundary markers straddle the own paint + filter item + kid paint.
    assert.deepEqual(jsPlan.items.map((item) => item.role), ['group-open', 'background', 'filter', 'background', 'group-close']);
    assert.equal(out.plan.groups.length, 1);
    assert.equal(out.plan.groups[0].opacity, 0.5);
    assert.equal(out.plan.groups[0].blendMode, 'multiply');
    assert.equal(out.plan.groups[0].isolation, 'isolate');
    assert.equal(out.plan.groups[0].isolated, true);
    assert.equal(out.plan.groups[0].openItemIndex, 0);
    assert.equal(out.plan.groups[0].closeItemIndex, 4);
    assert.equal(out.plan.groups[0].itemStart, 1);
    assert.equal(out.plan.groups[0].itemEnd, 4);
    assert.deepEqual(out.plan.groups[0].radius, [6, 6, 6, 6]);
    // Marker metadata reattached to both markers; itemStart/itemEnd on open only.
    const open = out.items[0];
    const close = out.items[4];
    assert.equal(open.groupId, 0);
    assert.equal(open.groupBoundary, 'open');
    assert.equal(open.blendMode, 'multiply');
    assert.equal(open.mixBlendMode, 'multiply');
    assert.equal(open.isolation, 'isolate');
    assert.equal(open.isolated, true);
    assert.equal(open.itemStart, 1);
    assert.equal(open.itemEnd, 4);
    assert.equal(close.groupId, 0);
    assert.equal(close.groupBoundary, 'close');
    assert.equal(close.itemStart, undefined);
    assert.equal(close.itemEnd, undefined);
    // Filter item descriptor tables decoded (1 state row, 1 step, 3 functions).
    assert.equal(out.filterStateCount, 1);
    assert.equal(out.filterStepCount, 1);
    assert.equal(out.filterFunctionCount, 3);
    const filterItem = out.items[2];
    assert.equal(filterItem.filterState.supported, false);
    assert.deepEqual(filterItem.filterState.unsupported, ['drop-shadow', 'url']);
    assert.equal(filterItem.filterState.steps[0].name, 'brightness');
    assert.deepEqual(filterItem.filterState.functions.map((fn) => fn.name), ['drop-shadow', 'brightness', 'url']);
    assert.equal(filterItem.filterState.functions[2].value, '#f');
    assert.equal(filterItem.filter.blur, 0);
    assert.equal(filterItem.filter.state, filterItem.filterState);
    assert.equal(out.plan.filters[0].supported, false);
    assert.equal(out.plan.filters[0].needsOffscreenPass, true);
    // Draw map excludes the group markers and the filter item (only the
    // backgrounds + kid background draw).
    assert.deepEqual(Array.from(out.drawItems), [1, 3]);
    assert.equal(out.drawPlan.itemCount, 2);
    // drawPlan.groups keeps full-plan indices (like createDrawRenderPlan).
    assert.equal(out.drawPlan.groups[0].openItemIndex, 0);
    assert.equal(out.drawPlan.filters[0].itemIndex, 2);
  } finally {
    adapter.dispose();
  }
});

test('M377 S2e parity: nested groups, plus-lighter, zero-rect fallback, descendant filter triggers and identity-only non-trigger', () => {
  const adapter = makeAdapter(V4_WASM);
  try {
    const scene = buildScene({
      rules: [
        { selector: '.a', declarations: { 'background-color': 'rgb(255, 0, 0)' } },
        { selector: '.b', declarations: { 'background-color': 'rgb(0, 0, 255)', opacity: '0.5' } },
        { selector: '.c', declarations: { 'background-color': 'rgb(255, 255, 255)' } },
        { selector: '.d', declarations: { 'background-color': 'rgb(128, 0, 128)', opacity: '0.5' } },
        { selector: '.e', declarations: { 'background-color': 'rgb(255, 255, 0)', opacity: '0.5' } },
        { selector: '.f', declarations: { 'background-color': 'rgb(255, 0, 0)' } },
        { selector: '.g', declarations: { 'background-color': 'rgb(0, 255, 255)', opacity: '0.5' } },
        { selector: '.h', declarations: { 'background-color': 'rgb(255, 0, 255)', filter: 'brightness(0.5)' } },
        { selector: '.i', declarations: { 'background-color': 'rgb(255, 128, 0)', opacity: '0.5' } },
        { selector: '.j', declarations: { 'background-color': 'rgb(128, 128, 128)', filter: 'brightness(1) opacity(1)' } },
      ],
      build: (root, boxes) => {
        const a = addEl(root, boxes, 'div', 'a', [0, 0, 100, 50]);
        const b = addEl(a, boxes, 'div', 'b', [10, 10, 20, 20]);
        const c = addEl(root, boxes, 'div', 'c', [110, 0, 50, 50]);
        const d = addEl(root, boxes, 'div', 'd', [170, 0, 50, 50]);
        const e = addEl(root, boxes, 'div', 'e', [230, 0, 50, 50]);
        const f = addEl(root, boxes, 'div', 'f', [230, 60, 0, 40]);
        const g = addEl(root, boxes, 'div', 'g', [0, 60, 100, 50]);
        const h = addEl(g, boxes, 'div', 'h', [5, 65, 20, 20]);
        const i = addEl(root, boxes, 'div', 'i', [110, 60, 50, 50]);
        const j = addEl(i, boxes, 'div', 'j', [115, 65, 20, 20]);
        return { a, b, c, d, e, f, g, h, i, j };
      },
      extrasFor: (node) => {
        if (node.className === 'a') return { mixBlendMode: 'multiply' };
        if (node.className === 'b') return { mixBlendMode: 'screen' };
        if (node.className === 'c') return { mixBlendMode: 'plus-lighter' };
        if (node.className === 'd') return { isolation: 'isolate' };
        if (node.className === 'f') return { mixBlendMode: 'multiply' };
        return null;
      },
    });
    const { out, jsPlan } = assertS2eParity(adapter, scene.input, 'nested-groups');
    // Groups: a (outer), b (nested screen), c (plus-lighter), d (isolate),
    // g (opacity + descendant filter trigger). e/f/i form no group.
    assert.deepEqual(
      out.plan.groups.map((group) => [group.nodeId, group.blendMode, group.isolation, group.opacity]),
      [
        [scene.tree.a.nodeId, 'multiply', 'auto', 1],
        [scene.tree.b.nodeId, 'screen', 'auto', 0.5],
        [scene.tree.c.nodeId, 'plus-lighter', 'auto', 1],
        [scene.tree.d.nodeId, 'normal', 'isolate', 0.5],
        [scene.tree.g.nodeId, 'normal', 'auto', 0.5],
      ],
    );
    assert.equal(jsPlan.groups.length, 5);
    // Nested group b sits inside a's [itemStart, itemEnd) range.
    const outer = out.plan.groups[0];
    const inner = out.plan.groups[1];
    assert.ok(inner.openItemIndex > outer.itemStart && inner.closeItemIndex < outer.itemEnd);
    // No group for zero-rect f, un-triggered e, or identity-only-filter i.
    assert.equal(out.plan.groups.some((group) => group.nodeId === scene.tree.f.nodeId), false);
    assert.equal(out.plan.groups.some((group) => group.nodeId === scene.tree.e.nodeId), false);
    assert.equal(out.plan.groups.some((group) => group.nodeId === scene.tree.i.nodeId), false);
    // Items inside emitted groups paint at opacity 1 (group applies once).
    for (const group of out.plan.groups) {
      for (let i = group.itemStart; i < group.itemEnd; i += 1) {
        const item = out.items[i];
        if (item.role === 'group-open' || item.role === 'group-close') continue;
        assert.equal(item.opacity, 1, `group ${group.groupId} item ${i} paints at opacity 1`);
      }
    }
    // Ungrouped opacity 0.5 element e keeps the legacy per-item multiply.
    const eItem = out.items.find((item) => item.role === 'background' && item.nodeId === scene.tree.e.nodeId);
    assert.equal(eItem.opacity, 0.5);
    // Descendant filter h inside group g paints at opacity 1 with full state.
    const hFilter = out.items.find((item) => item.role === 'filter' && item.nodeId === scene.tree.h.nodeId);
    assert.equal(hFilter.opacity, 1);
    assert.equal(hFilter.filterState.steps.length, 1);
    assert.equal(hFilter.filterState.steps[0].name, 'brightness');
  } finally {
    adapter.dispose();
  }
});

test('M377 S2e parity: pseudo groups (blend + opacity/filter) and clipped-away markers', () => {
  const adapter = makeAdapter(V4_WASM);
  try {
    const scene = buildScene({
      rules: [
        { selector: '.card', declarations: { 'background-color': 'rgb(51, 51, 51)' } },
        { selector: '.card::before', declarations: { content: '"A"', 'background-color': 'rgb(26, 51, 77)' } },
        { selector: '.card2', declarations: { 'background-color': 'rgb(102, 102, 102)' } },
        { selector: '.card2::after', declarations: { content: '"B"', 'background-color': 'rgb(51, 128, 51)', opacity: '0.5', filter: 'blur(1px)' } },
      ],
      build: (root, boxes) => {
        const card = addEl(root, boxes, 'div', 'card', [0, 0, 100, 50]);
        const card2 = addEl(root, boxes, 'div', 'card2', [110, 0, 100, 50]);
        return { card, card2 };
      },
      pseudo: {
        pseudoBoxes: {
          '2:::before': { x: 5, y: 5, width: 20, height: 10 },
          '3:::after': { x: 115, y: 5, width: 20, height: 10 },
        },
        contents: { '2:::before': '"A"', '3:::after': '"B"' },
        extrasFor: (node, pseudoName) => (node.className === 'card' && pseudoName === '::before' ? { mixBlendMode: 'difference' } : null),
      },
    });
    const { out } = assertS2eParity(adapter, scene.input, 'pseudo-groups');
    const beforeGroup = out.plan.groups.find((group) => group.pseudo === '::before');
    assert.ok(beforeGroup, 'pseudo ::before blend group');
    assert.equal(beforeGroup.blendMode, 'difference');
    const afterGroup = out.plan.groups.find((group) => group.pseudo === '::after');
    assert.ok(afterGroup, 'pseudo ::after opacity+filter group');
    assert.equal(afterGroup.opacity, 0.5);
    const afterFilter = out.plan.filters.find((mirror) => mirror.pseudo === '::after');
    assert.ok(afterFilter, 'pseudo filter mirror carries pseudo');
    assert.equal(out.items[afterFilter.itemIndex].pseudo, '::after');
    // Pseudo group markers carry the pseudo field.
    assert.equal(out.items[beforeGroup.openItemIndex].pseudo, '::before');

    // Clipped-away group marker keeps the inherited clip rect and straddles
    // the skipped paint (markers only in the plan, draw map empty).
    const clipped = buildScene({
      rules: [
        { selector: '.clip', declarations: { 'background-color': 'rgb(51, 51, 51)', overflow: 'hidden' } },
        { selector: '.out', declarations: { 'background-color': 'rgb(255, 0, 0)' } },
      ],
      build: (root, boxes) => {
        const clip = addEl(root, boxes, 'div', 'clip', [0, 0, 50, 50]);
        const outNode = addEl(clip, boxes, 'div', 'out', [80, 80, 40, 40]);
        return { clip, outNode };
      },
      extrasFor: (node) => (node.className === 'out' ? { mixBlendMode: 'multiply' } : null),
    });
    const clippedOut = adapter.buildPlan(clipped.input);
    assert.equal(clippedOut.plan.groups.length, 1);
    const marker = clippedOut.items[clippedOut.plan.groups[0].openItemIndex];
    assert.equal(marker.role, 'group-open');
    assert.deepEqual(marker.clipRect, [0, 0, 50, 50]);
    // Only the clip container's own background draws; the clipped-away child
    // contributes group markers only (excluded from the draw map).
    assert.equal(clippedOut.drawItemCount, 1);
    assert.deepEqual(Array.from(clippedOut.drawItems), [0]);
  } finally {
    adapter.dispose();
  }
});

test('M377 S2e parity: filter truncation, opacity-only, identity/url-only no-item, backdrop non-blur ignore + blur RSS', () => {
  const adapter = makeAdapter(V4_WASM);
  try {
    const scene = buildScene({
      rules: [
        {
          selector: '.trunc',
          declarations: {
            'background-color': 'rgb(51, 102, 153)',
            // 9 colour-matrix steps -> truncated at 8 + opacity fold past truncation.
            'filter': 'brightness(0.5) contrast(2) grayscale(0.5) invert(0.25) saturate(2) sepia(0.5) hue-rotate(90deg) brightness(0.25) contrast(0.5) opacity(0.5)',
          },
        },
        { selector: '.ident', declarations: { 'background-color': 'rgb(51, 51, 51)', filter: 'brightness(1) contrast(1) grayscale(0) invert(0) saturate(1) sepia(0) hue-rotate(0deg) opacity(1)' } },
        { selector: '.urlonly', declarations: { 'background-color': 'rgb(51, 51, 51)', filter: 'url(#f)' } },
        { selector: '.opacityonly', declarations: { 'background-color': 'rgb(51, 51, 51)', filter: 'opacity(0.5)' } },
        { selector: '.blurzero', declarations: { 'background-color': 'rgb(51, 51, 51)', filter: 'blur(0px)' } },
        { selector: '.backdrop-nonblur', declarations: { 'background-color': 'rgb(51, 51, 51)', 'backdrop-filter': 'brightness(0.5)' } },
        { selector: '.backdrop-mixed', declarations: { 'background-color': 'rgb(51, 51, 51)', 'backdrop-filter': 'url(#f) blur(2px) brightness(0.5) drop-shadow(1px 2px 3px rgb(0, 0, 0))' } },
      ],
      build: (root, boxes) => {
        const nodes = {};
        for (const [name, rect] of [
          ['trunc', [0, 0, 50, 30]],
          ['ident', [60, 0, 50, 30]],
          ['urlonly', [120, 0, 50, 30]],
          ['opacityonly', [180, 0, 50, 30]],
          ['blurzero', [240, 0, 50, 30]],
          ['backdrop-nonblur', [0, 40, 50, 30]],
          ['backdrop-mixed', [60, 40, 50, 30]],
        ]) {
          nodes[name] = addEl(root, boxes, 'div', name, rect);
        }
        return nodes;
      },
    });
    const { out, jsPlan } = assertS2eParity(adapter, scene.input, 'filter-matrix');
    // 4 emitting chains: trunc, opacityonly, backdrop-mixed (backdrop item is
    // kind 8, not a filter item). ident / urlonly / blurzero emit nothing.
    const jsFilterNodes = jsPlan.items.filter((item) => item.role === 'filter').map((item) => item.nodeId);
    assert.deepEqual(
      jsFilterNodes,
      [scene.tree.trunc.nodeId, scene.tree.opacityonly.nodeId],
      'only trunc + opacity-only emit filter items',
    );
    assert.equal(out.filterStateCount, 2);
    const trunc = out.plan.filters.find((mirror) => mirror.nodeId === scene.tree.trunc.nodeId);
    assert.equal(trunc.supported, false);
    assert.equal(trunc.alpha, 0.5, 'opacity() folds past the 8-step truncation');
    const truncItem = out.items[trunc.itemIndex];
    assert.equal(truncItem.filterState.truncated, true);
    assert.equal(truncItem.filterState.stepCount, 8);
    assert.deepEqual(truncItem.filterState.unsupported, ['chain>8']);
    assert.deepEqual(truncItem.filterState.warnings, ['chain>8']);
    assert.equal(truncItem.filterState.functions.length, 10);
    const opacityItem = out.items[out.plan.filters.find((mirror) => mirror.nodeId === scene.tree.opacityonly.nodeId).itemIndex];
    assert.equal(opacityItem.filterState.alpha, 0.5);
    assert.equal(opacityItem.filterState.steps.length, 0);
    assert.equal(opacityItem.filterState.hasColorOps, false);
    assert.equal(opacityItem.filterState.functions[0].name, 'opacity');
    // Backdrop: non-blur ignored (no item/mirror); mixed RSS = sqrt(4) = 2.
    assert.equal(out.plan.backdropBlurs.some((mirror) => mirror.nodeId === scene.tree['backdrop-nonblur'].nodeId), false);
    const mixedBackdrop = out.plan.backdropBlurs.find((mirror) => mirror.nodeId === scene.tree['backdrop-mixed'].nodeId);
    assert.ok(mixedBackdrop);
    assert.equal(mixedBackdrop.blur, 2);
    assert.equal(jsPlan.backdropBlurs.length, 1);
    // Backdrop rows never emit filter-state descriptor rows.
    assert.equal(out.filterStateCount, jsPlan.filters.length);
  } finally {
    adapter.dispose();
  }
});

test('M377 S2e parity: group markers and filter items carry own / inherited clip slots', () => {
  const adapter = makeAdapter(V4_WASM);
  try {
    // Resolver-emitted polygon clipShapes rows are box-relative; the kernel
    // resolves them against the row ref box, so the expected clip table holds
    // the box-relative vertices (same fixture shape as the M259 clip parity).
    const expectedShape = {
      type: 'polygon',
      fillRule: 'nonzero',
      points: [[0, 0], [100, 0], [100, 40], [0, 40]],
    };
    const scene = buildScene({
      rules: [
        {
          selector: '.card',
          declarations: {
            'background-color': 'rgb(51, 102, 153)',
            'clip-path': 'polygon(0px 0px, 100px 0px, 100px 40px, 0px 40px)',
          },
        },
      ],
      build: (root, boxes) => ({ card: addEl(root, boxes, 'div', 'card', [0, 0, 100, 60]) }),
      extrasFor: (node) => (node.className === 'card' ? { mixBlendMode: 'multiply' } : null),
    });
    const { out } = assertS2eParity(adapter, scene.input, 'clip-markers');
    // open(0), card bg(1), close(2): all three carry the clip slot; the
    // composite group markers carry the decoded resolvedClipPath (ordinary
    // background items only carry the packed slot, like the JS plan).
    assert.equal(out.itemCount, 3);
    for (let i = 0; i < 3; i += 1) {
      assert.equal(out.items[i].flags & 128, 128, `item ${i} CLIP_PATH flag`);
      assert.equal(out.items[i].auxHandle, 0, `item ${i} clip slot`);
    }
    assert.equal(out.clipTable.height, 1);
    const open = out.items[out.plan.groups[0].openItemIndex];
    const close = out.items[out.plan.groups[0].closeItemIndex];
    assert.equal(open.role, 'group-open');
    assert.equal(close.role, 'group-close');
    assert.deepEqual(open.resolvedClipPath, expectedShape, 'open marker resolvedClipPath');
    assert.deepEqual(close.resolvedClipPath, expectedShape, 'close marker resolvedClipPath');
    // Filter item with own clip-path: the filter marker carries the clip slot
    // and the decoded shape (no painting descendants).
    const filterScene = buildScene({
      rules: [
        {
          selector: '.card',
          declarations: {
            'background-color': 'rgb(51, 102, 153)',
            'clip-path': 'polygon(0px 0px, 100px 0px, 100px 40px, 0px 40px)',
            'filter': 'blur(2px)',
          },
        },
      ],
      build: (root, boxes) => ({ card: addEl(root, boxes, 'div', 'card', [0, 0, 100, 60]) }),
    });
    const filterOut = adapter.buildPlan(filterScene.input);
    const filterItem = filterOut.items.find((item) => item.role === 'filter');
    assert.ok(filterItem);
    assert.equal(filterItem.flags & 128, 128);
    assert.equal(filterItem.auxHandle, 0);
    assert.deepEqual(filterItem.resolvedClipPath, expectedShape, 'filter item resolvedClipPath');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Session hygiene: stale blend rows / filter tables cleared across builds
// ---------------------------------------------------------------------------

test('M377 S2e session hygiene: blend rows and filter-state tables do not leak across builds', () => {
  const adapter = makeAdapter(V4_WASM);
  try {
    const withGroups = buildScene({
      rules: [
        { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', filter: 'blur(2px)', opacity: '0.5' } },
        { selector: '.kid', declarations: { 'background-color': 'rgb(0, 0, 255)' } },
      ],
      build: (root, boxes) => {
        const card = addEl(root, boxes, 'div', 'card', [10, 20, 100, 60]);
        const kid = addEl(card, boxes, 'div', 'kid', [20, 30, 20, 20]);
        return { card, kid };
      },
      extrasFor: (node) => (node.className === 'card' ? { mixBlendMode: 'multiply' } : null),
    });
    const first = adapter.buildPlan(withGroups.input);
    assert.ok(first.groupCount >= 1);
    assert.equal(first.filterStateCount, 1);

    const plain = buildScene({
      rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)' } }],
      build: (root, boxes) => ({ card: addEl(root, boxes, 'div', 'card', [10, 20, 100, 60]) }),
    });
    const second = adapter.buildPlan(plain.input);
    assert.equal(second.groupCount, 0, 'stale blend rows cleared on the next build');
    assert.equal(second.filterStateCount, 0, 'stale filter state cleared on the next build');
    assert.equal(second.filterStepCount, 0);
    assert.equal(second.filterFunctionCount, 0);
    assert.equal(second.plan.groups.length, 0);
    assert.equal(second.plan.filters.length, 0);
    assert.equal(second.stats.blendNonDefaultRows, 0);

    // Rebuild the group scene on the same persistent session: parity again.
    const third = adapter.buildPlan(withGroups.input);
    assert.equal(third.groupCount, first.groupCount);
    assert.equal(third.filterStateCount, first.filterStateCount);
    assert.deepEqual(third.plan.groups, first.plan.groups);
    assert.deepEqual(third.plan.filters, first.plan.filters);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Optional standalone abi-v4 kernel wasm behind synthetic Core ABI 4 probes
// ---------------------------------------------------------------------------

test('M377 S2e standalone abi-v4 kernel: synthetic Core ABI 4 probes detect s2e (no s2d) and match JS', { skip: ABI_V4_SKIP }, () => {
  const core = instantiate(new Uint8Array(readFileSync(ABI_V4_WASM_PATH)));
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
    assert.equal(adapter.capabilities, 0x7ffe);
    assert.equal(adapter.s2eAvailable, true);
    assert.equal(adapter.s2dAvailable, false);
    const scene = buildScene({
      rules: [
        {
          selector: '.card',
          declarations: {
            'background-color': 'rgb(9, 9, 9)',
            'filter': 'drop-shadow(1px 2px 3px rgb(0, 0, 0)) brightness(0.5)',
            'opacity': '0.5',
          },
        },
      ],
      build: (root, boxes) => ({ card: addEl(root, boxes, 'div', 'card', [10, 20, 100, 60]) }),
      extrasFor: (node) => (node.className === 'card' ? { mixBlendMode: 'multiply' } : null),
    });
    assertS2eParity(adapter, scene.input, 'standalone abi-v4');
  } finally {
    adapter.dispose();
  }
});
