// M417: render-plan-core Core ABI 5 acceptance + StyleRecord v2 schema rev 2.
//
// Covers:
//   - Core ABI 5 binding acceptance with the committed `dist-v5` unified core
//     (abi 5 / caps 0x3fffffe, 242 exports): 55-export abi-v3 base required set,
//     handoff + S2d/S2e/S2f/S2i/filterMatrix feature detection all on,
//     describe() exact shape unchanged, buildPlan parity with dist-v4;
//   - ABI 5 capability mask validation (known mask 0x3fffffe, reserved bit 0,
//     unknown bits, non-integer, missing RENDER / RENDER_EXT, missing base
//     export, caps without CAP_ARENA_HANDOFF, ABI 6 rejected, ABI 5 subset
//     masks accepted, synthetic ABI 5 probes on a dist-v4 export surface keep
//     S2f/S2i feature detection off);
//   - normalizeStyleRowForKernel rev2 acceptance on Core ABI 3 / 4 / 5: rev2
//     zero-extras and rev2 extras rows validate through decodeStyleRecordV2Strict
//     and stage unchanged (words 120..127 preserved); host-owned words
//     115/116/118 still stripped, paint words 108..114/117/119 kept;
//   - fail-closed: rev > 3 -> schema-rev-unsupported; invalid rev2 payload ->
//     rev2-payload-invalid (reserved extras flag bits, mixBlendMode / isolation
//     / outlineStyle enum overflow, textGradient presence/ref mismatch); rev2
//     on Core ABI 2 -> schema-rev-unsupported (never downgraded); rev1 on Core
//     ABI 2 still downgrades to rev0 (unchanged);
//   - adapter build path: rev2 rows build on dist-v3 / dist-v4 / dist-v5, fail
//     closed pre-scan on dist-v2, and stage through the v2-only path.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  RENDER_PLAN_CORE_CAPABILITY_V5,
  RENDER_PLAN_CORE_CORE_ABI_VERSION_V5,
  RENDER_PLAN_CORE_ERROR,
  RENDER_PLAN_CORE_SUPPORTED_CORE_ABI,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
  normalizeStyleRowForKernel,
} from '../../src/air-runtime/render-plan-core.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV2_BLEND_MAX,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_ISOLATION_MAX,
  STYLE_V2_REV2_OUTLINE_STYLE_MAX,
  STYLE_V2_REV2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)));
const V4_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v4/audit_core.wasm', import.meta.url)));
const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const V2_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url)));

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
  return {
    root,
    styleOf: () => ({ bgColor: [0.2, 0.3, 0.4, 1] }),
    layoutOf: (node) => (node === root ? { x: 0, y: 0, width: 50, height: 50 } : null),
    viewport: VP,
    styleRecordV2Of: () => row,
    ...extra,
  };
}

function buildFixture(rules) {
  resetIds();
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const resolver = new StyleResolver();
  resolver.setRules(rules);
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

function projectItem(item) {
  return {
    kind: Math.round(item.kind),
    role: item.role,
    nodeId: Math.round(item.nodeId),
    rect: item.rect.map(F32),
    radius: item.radius.map(F32),
    color: item.color.map(F32),
    borderColor: item.borderColor.map(F32),
    borderWidth: F32(item.borderWidth),
    opacity: F32(item.opacity),
    flags: (item.flags || 0) & ~128,
  };
}

function rev2ExtrasRow(extraFlags, extrasRef = 0) {
  return syntheticRow({
    0: STYLE_RECORD_V2_SCHEMA_REV_V2,
    121: STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis,
    [STYLE_V2_REV2_WORD.EXTRAS_FLAGS]: extraFlags,
    [STYLE_V2_REV2_WORD.EXTRAS_REF]: extrasRef,
  });
}

test('M417 Core ABI 5 binding: dist-v5 accepted (abi 5 / caps 0x3fffffe, 242 exports), feature detection all on', () => {
  assert.equal(Object.keys(V5_CORE.exports).length, 242, 'committed dist-v5 core exposes 242 exports');
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    assert.equal(adapter.coreAbiVersion, 5);
    assert.equal(adapter.coreAbiVersion, RENDER_PLAN_CORE_CORE_ABI_VERSION_V5);
    assert.equal(adapter.abiVersion, 3, 'render namespace ABI stays 3 under core ABI 5');
    assert.equal(adapter.capabilities, 0x3fffffe);
    assert.equal(adapter.capabilities, RENDER_PLAN_CORE_CAPABILITY_V5.KNOWN_MASK);
    assert.equal(adapter.requiredExports.length, 55, 'abi-v3 55-export base is the required set');
    assert.equal(adapter.handoffAvailable, true);
    assert.equal(adapter.s2dAvailable, true);
    assert.equal(adapter.s2eAvailable, true);
    assert.equal(adapter.s2fAvailable, true);
    assert.equal(adapter.s2iAvailable, true);
    assert.equal(adapter.filterMatrixAvailable, true);
    assert.equal(adapter.describe().s2fAvailable, true);
    assert.equal(adapter.describe().s2iAvailable, true);
    // Exact enumerable describe() shape is unchanged (M417 adds no key).
    assert.deepEqual({ ...adapter.describe() }, {
      schema: 'render-plan-core/1',
      mode: 'core',
      namespace: 'render',
      abiVersion: 3,
      coreAbiVersion: 5,
      capabilities: 0x3fffffe,
      handoffAvailable: true,
      s2dAvailable: true,
      s2eAvailable: true,
      requiredExportCount: 55,
      disposed: false,
    });
    for (const bit of [
      RENDER_PLAN_CORE_CAPABILITY_V5.RENDER_S2F_CONTEXT,
      RENDER_PLAN_CORE_CAPABILITY_V5.RENDER_S2I_INSTANCE_RANGE,
      RENDER_PLAN_CORE_CAPABILITY_V5.RENDER_GEOM_CLIP,
      RENDER_PLAN_CORE_CAPABILITY_V5.LAYOUT_TEXT,
      RENDER_PLAN_CORE_CAPABILITY_V5.STYLE_SELECTOR_PARSE,
      RENDER_PLAN_CORE_CAPABILITY_V5.SVG_QUERY,
      RENDER_PLAN_CORE_CAPABILITY_V5.FONT_ATLAS_PLAN,
      RENDER_PLAN_CORE_CAPABILITY_V5.RENDER_FILTER_MATRIX,
      RENDER_PLAN_CORE_CAPABILITY_V5.RENDER_BG_GEOMETRY,
      RENDER_PLAN_CORE_CAPABILITY_V5.LAYOUT_STICKY_V1,
      RENDER_PLAN_CORE_CAPABILITY_V5.STYLE_SELECTOR_QUERY,
    ]) {
      assert.equal(adapter.hasCapability(bit), true, `capability bit 0x${bit.toString(16)}`);
    }
    assert.equal(adapter.hasCapability(1 << 26), false, 'bit 26 is outside the v5 known mask');
    // A simple build works end-to-end on the committed dist-v5 core.
    const out = adapter.buildPlan(syntheticInput(syntheticRow()));
    assert.equal(out.ok, true);
    assert.equal(out.itemCount, 1);
    assert.equal(out.stats.rev1DowngradedRows, 0);
  } finally {
    adapter.dispose();
  }
  assert.deepEqual(RENDER_PLAN_CORE_SUPPORTED_CORE_ABI, [2, 3, 4, 5]);
});

test('M417 Core ABI 5 capability mask validation, missing exports and unsupported ABI rejection', () => {
  const withCaps = (mask) => createRenderPlanCoreAdapter({
    exports: { ...V5_CORE.exports, air_core_capabilities: () => mask },
    memory: V5_CORE.memory,
  });
  // Valid subset masks are accepted (binding requires RENDER + RENDER_EXT;
  // additive feature availability is export feature-detected).
  for (const mask of [0x1ffe, 0x7ffe, 0x3ffffe, 0xfffffe, 0x3fffffe]) {
    const adapter = withCaps(mask);
    assert.equal(adapter.coreAbiVersion, 5);
    assert.equal(adapter.capabilities, mask);
    assert.equal(adapter.s2fAvailable, true, 'S2f availability is export feature-detected, not cap-gated');
    assert.equal(adapter.s2iAvailable, true, 'S2i availability is export feature-detected, not cap-gated');
    adapter.dispose();
  }
  // Reserved bit 0 / unknown bits outside the v5 known mask 0x3fffffe fail closed.
  for (const mask of [0x3fffffe | (1 << 26), 0xfffffff, 0xffffffff]) {
    expectCoreError(
      () => withCaps(mask),
      RENDER_PLAN_CORE_ERROR.CAPABILITIES_INVALID,
      (err) => err.capabilities === mask,
    );
  }
  expectCoreError(() => withCaps(0.5), RENDER_PLAN_CORE_ERROR.CAPABILITIES_INVALID);
  expectCoreError(() => withCaps(0x3fffffe + 0.5), RENDER_PLAN_CORE_ERROR.CAPABILITIES_INVALID);
  // Missing RENDER namespace bit (0x8).
  expectCoreError(
    () => withCaps(0x3fffffe & ~0x8),
    RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
    (err) => err.requiredBit === 0x8,
  );
  // Missing CAP_RENDER_EXT (0x800).
  expectCoreError(
    () => withCaps(0x3fffffe & ~0x800),
    RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
    (err) => err.requiredBit === 0x800 && err.reason === 'render-ext-missing',
  );
  // Missing required base render export on ABI 5 fails closed.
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
  // Core ABI 6 is not supported.
  expectCoreError(
    () => createRenderPlanCoreAdapter({
      exports: { ...V5_CORE.exports, air_core_abi_version: () => 6 },
      memory: V5_CORE.memory,
    }),
    RENDER_PLAN_CORE_ERROR.CORE_ABI_VERSION_UNSUPPORTED,
    (err) => err.abiVersion === 6 && err.supported.includes(5),
  );
  // Caps without CAP_ARENA_HANDOFF bind but keep the handoff segment path closed.
  const noHandoff = withCaps(0x3fffffe & ~0x1000);
  try {
    assert.equal(noHandoff.handoffAvailable, false);
    expectCoreError(
      () => noHandoff.buildFromSegments(syntheticInput(syntheticRow()), {
        stylesSegmentId: 1,
        nodesSegmentId: 1,
        childrenSegmentId: 1,
      }),
      RENDER_PLAN_CORE_ERROR.HANDOFF_UNAVAILABLE,
      (err) => err.coreAbiVersion === 5 && err.handoffAvailable === false,
    );
    expectCoreError(
      () => noHandoff.setStylesFromSegment(1),
      RENDER_PLAN_CORE_ERROR.HANDOFF_UNAVAILABLE,
    );
  } finally {
    noHandoff.dispose();
  }
  // Synthetic Core ABI 5 probes on a dist-v4 export surface: the 55-export
  // base binds, S2d/S2e stay export-detected on, S2f/S2i stay off (no abi-v6/
  // abi-v7 exports) and the build path still works.
  const synthetic = createRenderPlanCoreAdapter({
    exports: {
      ...V4_CORE.exports,
      air_core_abi_version: () => 5,
      air_core_capabilities: () => 0x3fffffe,
    },
    memory: V4_CORE.memory,
  });
  try {
    assert.equal(synthetic.coreAbiVersion, 5);
    assert.equal(synthetic.capabilities, 0x3fffffe);
    assert.equal(synthetic.handoffAvailable, true);
    assert.equal(synthetic.s2dAvailable, true);
    assert.equal(synthetic.s2eAvailable, true);
    assert.equal(synthetic.s2fAvailable, false);
    assert.equal(synthetic.s2iAvailable, false);
    assert.equal(synthetic.buildPlan(syntheticInput(syntheticRow())).itemCount, 1);
  } finally {
    synthetic.dispose();
  }
});

test('M417 Core ABI 5 build parity: dist-v5 matches dist-v4 for a StyleResolver fixture', () => {
  const fixture = buildFixture([{
    selector: '.card',
    declarations: {
      'background-color': 'rgb(9, 9, 9)',
      'border-radius': '4px',
      border: '2px solid rgb(255, 0, 0)',
      'box-shadow': '1px 2px 3px rgb(0, 0, 0)',
      transform: 'translate(2px, 3px)',
      opacity: '0.75',
    },
  }]);
  const v4 = createRenderPlanCoreAdapter(V4_CORE);
  const v5 = createRenderPlanCoreAdapter(V5_CORE);
  try {
    const out4 = v4.buildPlan(fixture.input);
    const out5 = v5.buildPlan(fixture.input);
    assert.equal(out5.ok, true);
    assert.equal(out5.itemCount, out4.itemCount, 'itemCount parity v5 vs v4');
    assert.equal(out5.batchCount, out4.batchCount, 'batchCount parity v5 vs v4');
    assert.equal(out5.drawItemCount, out4.drawItemCount, 'drawItemCount parity v5 vs v4');
    assert.deepEqual(out5.items.map(projectItem), out4.items.map(projectItem), 'item stream parity v5 vs v4');
    // Session hygiene: the persistent dist-v5 session builds twice identically.
    const again = v5.buildPlan(fixture.input);
    assert.deepEqual(again.items.map(projectItem), out5.items.map(projectItem), 'repeat build parity');
  } finally {
    v4.dispose();
    v5.dispose();
  }
});

test('M417 normalizeStyleRowForKernel rev2 acceptance: Core ABI 3 / 4 / 5 stage rev2 rows unchanged', () => {
  const rev2Zero = syntheticRow({ 0: STYLE_RECORD_V2_SCHEMA_REV_V2 });
  for (const abi of [3, 4, 5]) {
    const staged = normalizeStyleRowForKernel(rev2Zero, abi, 9);
    assert.equal(staged.revDowngraded, false, `Core ABI ${abi} never downgrades rev2`);
    assert.equal(staged.row[0], STYLE_RECORD_V2_SCHEMA_REV_V2);
    assert.equal(staged.stripped, 0);
    assert.deepEqual([...staged.row.subarray(120, 128)], [0, 0, 0, 0, 0, 0, 0, 0]);
  }
  // Valid rev2 extras payload: blend multiply (1), isolation isolate (1),
  // text-decoration underline (1), selection style, radius TL+BR, outline
  // solid (4), outline width present, textGradient present + ref 3.
  const flags = 1
    | (1 << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT)
    | (1 << STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT)
    | STYLE_V2_REV2_FLAG.SELECTION_STYLE_BIT
    | STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT
    | ((1 | 4) << STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT)
    | (4 << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT)
    | STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT;
  const rev2Extras = rev2ExtrasRow(flags, 3);
  rev2Extras[120] = 2; // rev1 displayOverride block
  rev2Extras[125] = 15; // rev1 transformPctFlags mask
  const decoded = decodeStyleRecordV2Strict(rev2Extras);
  assert.equal(decoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal(decoded.mixBlendModeKeyword, 'multiply');
  assert.equal(decoded.isolationKeyword, 'isolate');
  assert.equal(decoded.textGradientRef, 3);
  for (const abi of [3, 4, 5]) {
    const staged = normalizeStyleRowForKernel(rev2Extras, abi, 4);
    assert.equal(staged.revDowngraded, false);
    assert.equal(staged.row[0], STYLE_RECORD_V2_SCHEMA_REV_V2);
    assert.equal(staged.row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], flags >>> 0);
    assert.equal(staged.row[STYLE_V2_REV2_WORD.EXTRAS_REF], 3);
    assert.equal(staged.row[120], 2);
    assert.equal(staged.row[121], STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis);
    assert.equal(staged.row[125], 15);
    assert.equal(staged.stripped, 0);
  }
  // Host-owned words 115/116/118 are still stripped on rev2 rows; paint words
  // 108..114/117/119 are kept untouched.
  const hostOwnedRev2 = syntheticRow({
    0: STYLE_RECORD_V2_SCHEMA_REV_V2,
    108: 4,
    115: 1,
    116: 2,
    118: 3,
    119: 5,
  });
  for (const abi of [3, 4, 5]) {
    const staged = normalizeStyleRowForKernel(hostOwnedRev2, abi, 6);
    assert.equal(staged.stripped, 3);
    assert.equal(staged.row[115], 0);
    assert.equal(staged.row[116], 0);
    assert.equal(staged.row[118], 0);
    assert.equal(staged.row[108], 4);
    assert.equal(staged.row[119], 5);
    assert.equal(staged.row[0], STYLE_RECORD_V2_SCHEMA_REV_V2);
    assert.equal(staged.revDowngraded, false);
  }
  // rev1 rows on Core ABI 5 are staged unchanged (no downgrade), while Core
  // ABI 2 still downgrades rev1 -> rev0 (unchanged lower-ABI behavior).
  const rev1 = syntheticRow({ 0: STYLE_RECORD_V2_SCHEMA_REV_V1, 121: STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis });
  const stagedRev1V5 = normalizeStyleRowForKernel(rev1, 5, 2);
  assert.equal(stagedRev1V5.revDowngraded, false);
  assert.equal(stagedRev1V5.row[0], STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(stagedRev1V5.row[121], STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis);
  const stagedRev1V2 = normalizeStyleRowForKernel(rev1, 2, 2);
  assert.equal(stagedRev1V2.revDowngraded, true);
  assert.equal(stagedRev1V2.row[0], 0);
  assert.deepEqual([...stagedRev1V2.row.subarray(120, 128)], [0, 0, 0, 0, 0, 0, 0, 0]);
});

test('M417 normalizeStyleRowForKernel rev2 fail-closed: rev > 3, invalid rev2 payload, rev2 on Core ABI 2', () => {
  // Schema rev > 3 is rejected (typed code + nodeId + schemaRev).
  for (const rev of [4, 7, 0xffffffff]) {
    expectCoreError(
      () => normalizeStyleRowForKernel(syntheticRow({ 0: rev }), 3, 5),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'schema-rev-unsupported' && err.nodeId === 5 && err.schemaRev === rev,
    );
  }
  // Invalid rev2 payloads are validated through decodeStyleRecordV2Strict.
  const invalidPayloads = [
    ['reserved extras flag bit', syntheticRow({
      0: STYLE_RECORD_V2_SCHEMA_REV_V2,
      [STYLE_V2_REV2_WORD.EXTRAS_FLAGS]: 1 << 20,
    })],
    ['mixBlendMode out of range', rev2ExtrasRow(STYLE_V2_REV2_BLEND_MAX + 1, 0)],
    ['isolation out of range', rev2ExtrasRow((STYLE_V2_REV2_ISOLATION_MAX + 1) << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT, 0)],
    ['outlineStyle out of range', rev2ExtrasRow((STYLE_V2_REV2_OUTLINE_STYLE_MAX + 1) << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT, 0)],
    ['textGradient presence without ref', rev2ExtrasRow(STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT, 0)],
    ['textGradient ref without presence bit', rev2ExtrasRow(0, 1)],
    ['rev1 payload word out of range', syntheticRow({
      0: STYLE_RECORD_V2_SCHEMA_REV_V2,
      120: 99,
    })],
  ];
  for (const [label, row] of invalidPayloads) {
    for (const abi of [3, 4, 5]) {
      expectCoreError(
        () => normalizeStyleRowForKernel(row, abi, 8),
        RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
        (err) => err.reason === 'rev2-payload-invalid'
          && err.nodeId === 8
          && err.schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V2,
      );
    }
  }
  // rev2 rows are never downgraded: Core ABI 2 fails closed.
  expectCoreError(
    () => normalizeStyleRowForKernel(syntheticRow({ 0: STYLE_RECORD_V2_SCHEMA_REV_V2 }), 2, 3),
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
    (err) => err.reason === 'schema-rev-unsupported' && err.nodeId === 3 && err.schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V2,
  );
});

test('M417 adapter build path: rev2 rows build on dist-v3 / dist-v4 / dist-v5, fail closed on dist-v2, and stage v2-only', () => {
  const rev2Zero = syntheticRow({ 0: STYLE_RECORD_V2_SCHEMA_REV_V2 });
  for (const [label, core] of [['v3', V3_CORE], ['v4', V4_CORE], ['v5', V5_CORE]]) {
    const adapter = createRenderPlanCoreAdapter(core);
    try {
      const out = adapter.buildPlan(syntheticInput(rev2Zero));
      assert.equal(out.ok, true, `${label}: rev2 row builds`);
      assert.equal(out.itemCount, 1, `${label}: rev2 row emits the box item`);
      assert.equal(out.stats.rev1DowngradedRows, 0, `${label}: rev2 is never downgraded`);
      // Invalid rev2 extras fail closed through the adapter pre-scan.
      expectCoreError(
        () => adapter.buildPlan(syntheticInput(syntheticRow({
          0: STYLE_RECORD_V2_SCHEMA_REV_V2,
          [STYLE_V2_REV2_WORD.EXTRAS_FLAGS]: 1 << 20,
        }))),
        RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
        (err) => err.reason === 'rev2-payload-invalid'
          && err.nodeId === 1
          && err.schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V2,
      );
      // v2-only path: styleOf omitted, rev2 row supplied by the v2 provider.
      const v2Only = adapter.buildPlan(syntheticInput(rev2Zero, { styleOf: undefined }));
      assert.equal(v2Only.ok, true, `${label}: v2-only rev2 row builds`);
      assert.equal(v2Only.stats.v2OnlyRows, 1, `${label}: rev2 row counted on the v2-only path`);
    } finally {
      adapter.dispose();
    }
  }
  // Core ABI 2 never accepts rev2 rows (adapter pre-scan fail-closed).
  const v2 = createRenderPlanCoreAdapter(V2_CORE);
  try {
    expectCoreError(
      () => v2.buildPlan(syntheticInput(rev2Zero)),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'schema-rev-unsupported'
        && err.nodeId === 1
        && err.schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V2,
    );
    // Core ABI 2 still downgrades rev1 rows (unchanged lower-ABI behavior).
    const rev1 = syntheticRow({ 0: STYLE_RECORD_V2_SCHEMA_REV_V1 });
    const out = v2.buildPlan(syntheticInput(rev1));
    assert.equal(out.ok, true);
    assert.equal(out.stats.rev1DowngradedRows, 1);
  } finally {
    v2.dispose();
  }
});
