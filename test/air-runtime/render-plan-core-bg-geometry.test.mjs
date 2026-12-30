// M452 GEOM-2 G2-b: render-plan core adapter consumption of the kernel
// abi-v10 background-layer geometry table (kernel Cargo feature `abi-v10`,
// export feature-detection; 3 exports, stride 24 f32, ABI.md "ABI v10").
//
// Covers:
//   - feature detection: the 3 abi-v10 exports
//     (`air_render_bg_geometry_count` / `_ptr` / `_stride_floats` = 24 f32);
//     partial surfaces keep `bgGeometryAvailable` false; stride mismatch /
//     throwing probes fail closed with STRIDE_MISMATCH / STRIDE_PROBE_FAILED;
//     `describe().bgGeometryAvailable` stays a non-enumerable own property;
//   - lower cores (dist-v4 / dist-v3 / dist-v2) stay
//     `bgGeometryAvailable: false`, never call the abi-v10 exports, keep an
//     empty mirror and leave the JS `applyBackgroundGeometryToPlan` re-derive
//     path (and the existing backgroundLayers mirror) untouched;
//   - real dist-v5 parity: the decoded 24-f32 rows (nodeId, layerIndex,
//     layerCount, tileIndex, tileCount, layerKind, sizeKind, repeatX, repeatY,
//     clip, origin, flags, tileRect, areaRect, imageRect) match the JS oracle
//     `resolveLayerTileRects` / `resolveLayerImageGeometry` and the applied
//     `applyBackgroundGeometryToPlan` draw view (tile item rects, mirror
//     backgroundRepeat / tileCount / paint outcome);
//   - session hygiene: plain rebuild clears the mirror; a failed build clears
//     the kernel table and the next build recovers;
//   - malformed kernel tables fail closed (row/group count, tileIndex gaps,
//     unknown enums / flag bits, outcome-flag consistency, non-finite rects,
//     summary-row tileRect, layer-group metadata mismatch, null pointer).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import {
  BG_GEOMETRY_FLAG,
  BG_GEOMETRY_OFF,
  BG_GEOMETRY_STRIDE_FLOATS,
  RENDER_PLAN_CORE_ABI_V10_EXPORTS,
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import {
  applyBackgroundGeometryToPlan,
  resolveBackgroundGeometry,
  resolveLayerImageGeometry,
  resolveLayerTileRects,
} from '../../src/air-assembly/background-geometry.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)));
const V4_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v4/audit_core.wasm', import.meta.url)));
const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const V2_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url)));

const VP = Object.freeze({ width: 300, height: 200 });
const GRADIENT = 'linear-gradient(90deg, rgb(255, 0, 0) 20%, rgb(0, 0, 255) 60%)';
const EXPLICIT_DECLS = Object.freeze({
  'background-image': GRADIENT,
  'background-size': '20px 10px',
  'background-position': '5px 6px',
  'background-repeat': 'no-repeat',
  'background-origin': 'border-box',
  'background-clip': 'padding-box',
});
const TILED_DECLS = Object.freeze({
  'background-image': GRADIENT,
  'background-size': '40px 40px',
  'background-repeat': 'repeat',
});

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

// ---------------------------------------------------------------------------
// Resolver-backed scene fixtures (same staging contract as the runtime)
// ---------------------------------------------------------------------------

function el(nodeId, cls) {
  return {
    nodeType: 1,
    nodeId,
    tagName: 'DIV',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls,
    attributes: {},
    style: {},
    flags: 0,
  };
}

function buildCardScene(declarations, options = {}) {
  const root = el(1, 'root');
  const card = el(2, 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const rect = options.rect || [10, 20, 100, 60];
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
  return { root, card, boxes, resolver, res, input };
}

function closeTo(actual, expected, eps = 1e-4) {
  return Number.isFinite(actual) && Math.abs(actual - expected) <= eps;
}

function assertRectClose(actual, expected, label, eps = 1e-4) {
  assert.ok(Array.isArray(actual) && actual.length === 4, `${label}: rect shape`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(closeTo(actual[i], expected[i], eps), `${label}[${i}]: got ${actual[i]} expected ${expected[i]}`);
  }
}

// ---------------------------------------------------------------------------
// JS oracle (src/air-assembly/background-geometry.mjs)
// ---------------------------------------------------------------------------

function resolveOracle(scene) {
  const entry = scene.resolver._lookupSideEntry(scene.card);
  const layerCount = scene.res.sideTablesV2.backgroundLayers[0].layers.length;
  const fontSize = entry.fontSize ?? 16;
  const rootFontSize = scene.input.rootFontSize ?? 16;
  const geom = resolveBackgroundGeometry(entry.effective, {
    layerCount,
    fontSize,
    rootFontSize,
    viewport: VP,
  });
  const box = scene.boxes.get(scene.card);
  return {
    layerCount,
    fontSize,
    rootFontSize,
    geom,
    rect: { x: box.x, y: box.y, w: box.width, h: box.height },
    ctx: { fontSize, rootFontSize, viewport: VP },
  };
}

function assertBgGeometryParity(adapter, scene, label, options = {}) {
  const card = scene.card;
  const oracle = resolveOracle(scene);
  const out = adapter.buildPlan(scene.input);
  const jsPlan = buildRenderPlan(scene.input);
  assert.deepEqual(out.plan.backgroundLayers, jsPlan.backgroundLayers, `${label}: backgroundLayers mirror untouched`);
  assert.equal(out.plan.bgGeometry, out.bgGeometryRows, `${label}: plan.bgGeometry is the decoded row array`);
  assert.equal(out.bgGeometryCount, out.bgGeometryRows.length, `${label}: count mirrors rows`);

  const infoByKey = new Map([[`${card.nodeId}|`, {
    geometry: oracle.geom,
    conic: new Map(),
    fontSize: oracle.fontSize,
    rootFontSize: oracle.rootFontSize,
    viewport: VP,
  }]]);
  const applied = applyBackgroundGeometryToPlan(jsPlan, infoByKey);
  const expectAppliedChanged = options.expectAppliedChanged !== undefined
    ? options.expectAppliedChanged
    : oracle.geom !== null;
  assert.equal(applied.changed, expectAppliedChanged, `${label}: applyBackgroundGeometryToPlan changed`);
  const appliedEntry = Array.isArray(applied.plan.backgroundLayers)
    ? applied.plan.backgroundLayers.find((entry) => entry.nodeId === card.nodeId) || null
    : null;

  for (let layerIndex = 0; layerIndex < oracle.layerCount; layerIndex += 1) {
    const rows = out.bgGeometryRows.filter((row) => row.nodeId === card.nodeId && row.layerIndex === layerIndex);
    if (oracle.geom === null) {
      assert.equal(rows.length, 1, `${label}: layer ${layerIndex} default summary row`);
      const row = rows[0];
      assert.equal(row.tileIndex, 0, `${label}: default summary tileIndex`);
      assert.equal(row.tileCount, 0, `${label}: default summary tileCount`);
      assert.equal(row.keepLegacy, true, `${label}: default summary keepLegacy`);
      assert.equal(row.layerCount, oracle.layerCount, `${label}: default summary layerCount`);
      assert.deepEqual(row.tileRect, [0, 0, 0, 0], `${label}: default summary tileRect`);
      continue;
    }
    const geom = oracle.geom.layers[layerIndex];
    const jsTiles = resolveLayerTileRects(oracle.rect, geom, oracle.geom, null, oracle.ctx);
    const jsImg = resolveLayerImageGeometry(oracle.rect, geom, oracle.geom, null, oracle.ctx);
    const expectedTileCount = Array.isArray(jsTiles) ? jsTiles.length : 0;
    const expectedRows = expectedTileCount > 0 ? expectedTileCount : 1;
    assert.equal(rows.length, expectedRows, `${label}: layer ${layerIndex} row count`);
    const jsOrigin = geom.origin ?? 'padding-box';
    const jsClip = geom.clip ?? 'border-box';
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      assert.equal(row.nodeId, card.nodeId, `${label}: row ${i} nodeId`);
      assert.equal(row.layerIndex, layerIndex, `${label}: row ${i} layerIndex`);
      assert.equal(row.layerCount, oracle.layerCount, `${label}: row ${i} layerCount`);
      assert.equal(row.layerKind, 2, `${label}: row ${i} gradient layer kind`);
      assert.equal(row.layerKindName, 'gradient', `${label}: row ${i} layer kind name`);
      assert.equal(row.repeatXName, geom.repeat.x, `${label}: row ${i} repeatX`);
      assert.equal(row.repeatYName, geom.repeat.y, `${label}: row ${i} repeatY`);
      assert.equal(row.originName, jsOrigin, `${label}: row ${i} origin`);
      assert.equal(row.clipName, jsClip, `${label}: row ${i} clip`);
      assert.equal(row.tileIndex, i, `${label}: row ${i} tileIndex`);
      assert.equal(row.tileCount, expectedTileCount, `${label}: row ${i} tileCount`);
      assert.equal(row.keepLegacy, jsTiles === null, `${label}: row ${i} keepLegacy`);
      assert.equal(row.empty, Array.isArray(jsTiles) && jsTiles.length === 0, `${label}: row ${i} empty`);
      assert.equal(row.tileBudget, options.expectTileBudget === true, `${label}: row ${i} tileBudget`);
      assert.equal(row.clipText, false, `${label}: row ${i} clipText`);
      if (expectedTileCount > 0) {
        assertRectClose(
          row.tileRect,
          [jsTiles[i].x, jsTiles[i].y, jsTiles[i].w, jsTiles[i].h],
          `${label}: layer ${layerIndex} tile ${i}`,
        );
      } else {
        assert.deepEqual(row.tileRect, [0, 0, 0, 0], `${label}: layer ${layerIndex} summary tileRect`);
      }
      if (jsImg === null) {
        assert.deepEqual(row.areaRect, [0, 0, 0, 0], `${label}: layer ${layerIndex} area (null geometry)`);
        assert.deepEqual(row.imageRect, [0, 0, 0, 0], `${label}: layer ${layerIndex} image (null geometry)`);
      } else {
        assertRectClose(
          row.areaRect,
          [jsImg.area.x, jsImg.area.y, jsImg.area.w, jsImg.area.h],
          `${label}: layer ${layerIndex} areaRect`,
        );
        assertRectClose(
          row.imageRect,
          [jsImg.imageRect.x, jsImg.imageRect.y, jsImg.imageRect.w, jsImg.imageRect.h],
          `${label}: layer ${layerIndex} imageRect`,
        );
      }
    }
    if (appliedEntry) {
      const appliedLayer = appliedEntry.layers[layerIndex];
      assert.ok(appliedLayer, `${label}: applied layer ${layerIndex}`);
      if (appliedLayer.backgroundRepeat) {
        assert.equal(appliedLayer.backgroundRepeat.x, rows[0].repeatXName, `${label}: applied repeat.x`);
        assert.equal(appliedLayer.backgroundRepeat.y, rows[0].repeatYName, `${label}: applied repeat.y`);
      }
      if (expectedTileCount > 0) {
        assert.equal(appliedLayer.paint, 'tiles', `${label}: applied tiled paint`);
        assert.equal(appliedLayer.tileCount, expectedTileCount, `${label}: applied tileCount`);
        for (let k = 0; k < expectedTileCount; k += 1) {
          const item = applied.plan.items[appliedLayer.itemIndex + k];
          assert.ok(item, `${label}: applied item ${k}`);
          assertRectClose(
            rows[k].tileRect,
            [item.rect[0], item.rect[1], item.rect[2], item.rect[3]],
            `${label}: applied item ${k} matches kernel tileRect`,
          );
        }
      } else if (jsTiles === null) {
        assert.equal(appliedLayer.paint, 'single', `${label}: applied keep-legacy paint`);
      } else {
        assert.equal(appliedLayer.paint, 'metadata-only', `${label}: applied empty paint`);
        assert.equal(appliedLayer.reason, 'background-empty', `${label}: applied empty reason`);
      }
    }
  }
  return { out, jsPlan, applied, oracle };
}

// ---------------------------------------------------------------------------
// Synthetic abi-v10 surface on top of the real dist-v5 core
// ---------------------------------------------------------------------------

function makeAbiV10Core(bytes, { rowSpec = null } = {}) {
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

  const materialize = (handle) => {
    reset();
    const count = orig.air_render_bg_geometry_count(handle) >>> 0;
    let rows = new Float32Array(0);
    if (count > 0) {
      const ptr = orig.air_render_bg_geometry_ptr(handle) >>> 0;
      rows = new Float32Array(memory.buffer, ptr, count * BG_GEOMETRY_STRIDE_FLOATS).slice();
    }
    const spec = rowSpec ? rowSpec({ rows, rowCount: count }) : null;
    const outRows = spec && spec.rows instanceof Float32Array ? spec.rows : rows;
    state.count = spec && spec.count !== undefined
      ? spec.count
      : Math.floor(outRows.length / BG_GEOMETRY_STRIDE_FLOATS);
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
      const status = orig.air_render_build(handle);
      if (status === 0) materialize(handle);
      return status;
    },
    air_render_bg_geometry_count: (handle) => {
      if (handle === 0) return 0;
      if (!state.ready) materialize(handle);
      return state.count;
    },
    air_render_bg_geometry_ptr: (handle) => {
      if (handle === 0) return 0;
      if (!state.ready) materialize(handle);
      return state.ptrNull ? 0 : state.ptr;
    },
    air_render_bg_geometry_stride_floats: () => BG_GEOMETRY_STRIDE_FLOATS,
  };
  return { exports: exportsObj, memory };
}

// ---------------------------------------------------------------------------
// 1. Feature detection
// ---------------------------------------------------------------------------

test('M452 GEOM-2 feature detection: dist-v5 exposes abi-v10 bg-geometry (stride 24); lower cores stay off; partial surfaces / stride probes fail closed', () => {
  // Committed dist-v5 carries the abi-v10 exports (M439 aggregation).
  const v5 = createRenderPlanCoreAdapter({ exports: V5_CORE.exports, memory: V5_CORE.memory });
  try {
    assert.equal(v5.coreAbiVersion, 5);
    assert.equal(v5.bgGeometryAvailable, true);
    assert.equal(v5.describe().bgGeometryAvailable, true);
    assert.ok(Object.isFrozen(v5.describe()));
    assert.equal(Object.prototype.hasOwnProperty.call({ ...v5.describe() }, 'bgGeometryAvailable'), false);
    assert.equal(V5_CORE.exports.air_render_bg_geometry_stride_floats(), BG_GEOMETRY_STRIDE_FLOATS);
    assert.equal(BG_GEOMETRY_STRIDE_FLOATS, 24);
    // Invalid handle probes fail closed.
    assert.equal(V5_CORE.exports.air_render_bg_geometry_count(0), 0);
    assert.equal(V5_CORE.exports.air_render_bg_geometry_count(999), 0);
    assert.equal(V5_CORE.exports.air_render_bg_geometry_ptr(0), 0);
    assert.equal(V5_CORE.exports.air_render_bg_geometry_ptr(999), 0);
  } finally {
    v5.dispose();
  }

  // Lower cores (dist-v4 / dist-v3 / dist-v2) lack the abi-v10 exports.
  for (const [label, core] of [['dist-v4', V4_CORE], ['dist-v3', V3_CORE], ['dist-v2', V2_CORE]]) {
    const adapter = createRenderPlanCoreAdapter({ exports: core.exports, memory: core.memory });
    try {
      assert.equal(adapter.bgGeometryAvailable, false, `${label}: bgGeometryAvailable false`);
      assert.equal(adapter.describe().bgGeometryAvailable, false, `${label}: describe bgGeometryAvailable false`);
      assert.equal(
        Object.prototype.hasOwnProperty.call({ ...adapter.describe() }, 'bgGeometryAvailable'),
        false,
        `${label}: non-enumerable describe field`,
      );
    } finally {
      adapter.dispose();
    }
  }

  // Synthetic abi-v10 export surface on top of dist-v4.
  const bgStubs = {
    air_render_bg_geometry_count: () => 0,
    air_render_bg_geometry_ptr: () => 0,
    air_render_bg_geometry_stride_floats: () => BG_GEOMETRY_STRIDE_FLOATS,
  };
  const withBg = (overrides = {}) => createRenderPlanCoreAdapter({
    exports: { ...V4_CORE.exports, ...bgStubs, ...overrides },
    memory: V4_CORE.memory,
  });

  const complete = withBg();
  try {
    assert.equal(complete.bgGeometryAvailable, true);
    assert.equal(complete.describe().bgGeometryAvailable, true);
  } finally {
    complete.dispose();
  }

  // Every single missing abi-v10 export keeps feature detection off.
  for (const name of RENDER_PLAN_CORE_ABI_V10_EXPORTS) {
    const exportsObj = { ...V4_CORE.exports, ...bgStubs };
    delete exportsObj[name];
    const adapter = createRenderPlanCoreAdapter({ exports: exportsObj, memory: V4_CORE.memory });
    try {
      assert.equal(adapter.bgGeometryAvailable, false, `missing ${name} keeps bgGeometryAvailable false`);
      assert.equal(adapter.describe().bgGeometryAvailable, false);
    } finally {
      adapter.dispose();
    }
  }

  // Non-function abi-v10 export keeps the surface off (no probe).
  const nonFunction = createRenderPlanCoreAdapter({
    exports: { ...V4_CORE.exports, ...bgStubs, air_render_bg_geometry_ptr: 1 },
    memory: V4_CORE.memory,
  });
  try {
    assert.equal(nonFunction.bgGeometryAvailable, false);
  } finally {
    nonFunction.dispose();
  }

  // Wrong stride fails closed with STRIDE_MISMATCH.
  expectCoreError(
    () => withBg({ air_render_bg_geometry_stride_floats: () => 23 }),
    RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'bgGeometryFloats' && err.actual === 23 && err.expected === 24,
  );
  // Throwing stride probe maps to STRIDE_PROBE_FAILED.
  expectCoreError(
    () => withBg({ air_render_bg_geometry_stride_floats: () => { throw new Error('abi-v10 probe boom'); } }),
    RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
    (err) => err.stride === 'bgGeometry',
  );
});

// ---------------------------------------------------------------------------
// 2. Lower cores keep the JS re-derive fallback
// ---------------------------------------------------------------------------

test('M452 GEOM-2 lower cores: dist-v4 / dist-v3 / dist-v2 keep bgGeometryAvailable=false, never call abi-v10 exports and keep the JS fallback mirrors', () => {
  const scene = buildCardScene(EXPLICIT_DECLS);
  const jsPlan = buildRenderPlan(scene.input);
  for (const [label, core] of [['dist-v4', V4_CORE], ['dist-v3', V3_CORE], ['dist-v2', V2_CORE]]) {
    const adapter = createRenderPlanCoreAdapter({ exports: core.exports, memory: core.memory });
    try {
      const out = adapter.buildPlan(scene.input);
      assert.equal(out.bgGeometryCount, 0, `${label}: no bg-geometry rows`);
      assert.deepEqual(out.bgGeometryRows, [], `${label}: empty bgGeometryRows`);
      assert.deepEqual(out.plan.bgGeometry, [], `${label}: empty plan.bgGeometry mirror`);
      assert.equal(out.itemCount, jsPlan.items.length, `${label}: item count`);
      // dist-v4 carries the S2d/S2f mirrors; dist-v3 / dist-v2 keep the
      // pre-existing empty backgroundLayers mirror and never touch abi-v10.
      if (label === 'dist-v4') {
        assert.deepEqual(out.plan.backgroundLayers, jsPlan.backgroundLayers, `${label}: backgroundLayers mirror`);
      }
    } finally {
      adapter.dispose();
    }
  }

  // Build on a lower core never touches the abi-v10 exports (only the
  // feature-detection probe reads the first name once).
  const exportsObj = { ...V4_CORE.exports };
  let touches = 0;
  Object.defineProperty(exportsObj, 'air_render_bg_geometry_count', {
    enumerable: true,
    configurable: true,
    get() {
      touches += 1;
      return undefined;
    },
  });
  const adapter = createRenderPlanCoreAdapter({ exports: exportsObj, memory: V4_CORE.memory });
  try {
    assert.equal(adapter.bgGeometryAvailable, false);
    assert.equal(touches, 1, 'feature detection reads the first abi-v10 name once');
    const out = adapter.buildPlan(scene.input);
    assert.equal(touches, 1, 'build never calls the abi-v10 exports on a lower core');
    assert.equal(out.bgGeometryCount, 0);
    assert.deepEqual(out.plan.bgGeometry, []);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. Real dist-v5 parity vs the JS oracle
// ---------------------------------------------------------------------------

test('M452 GEOM-2 real dist-v5 parity: bg-geometry rows match resolveLayerTileRects / resolveLayerImageGeometry and applyBackgroundGeometryToPlan', () => {
  const adapter = createRenderPlanCoreAdapter({ exports: V5_CORE.exports, memory: V5_CORE.memory });
  try {
    assert.equal(adapter.bgGeometryAvailable, true);
    const cases = [
      ['explicit 20x10 @5px 6px no-repeat', EXPLICIT_DECLS, {}],
      ['repeat both axes (30 tiles)', TILED_DECLS, {}],
      ['default geometry (no longhands, JS geometry null)', { 'background-image': GRADIENT }, {}],
      ['explicit default longhands (keep legacy)', {
        'background-image': GRADIENT,
        'background-size': 'auto',
        'background-repeat': 'repeat',
        'background-position': '0% 0%',
        'background-origin': 'padding-box',
        'background-clip': 'border-box',
      }, {}],
      ['empty explicit size', {
        'background-image': GRADIENT,
        'background-size': '0px 10px',
        'background-repeat': 'no-repeat',
      }, {}],
      ['multi layer (2 layers, different sizes)', {
        'background-image': `${GRADIENT}, ${GRADIENT}`,
        'background-size': '20px 10px, 30px 15px',
        'background-repeat': 'no-repeat, no-repeat',
        'background-position': '5px 6px, 0px 0px',
      }, {}],
      ['padding insets content-box', {
        'background-image': GRADIENT,
        'padding': '6px 8px',
        'background-origin': 'content-box',
        'background-clip': 'content-box',
        'background-size': '30px 20px',
        'background-repeat': 'no-repeat',
        'background-position': '0px 0px',
      }, {}],
      ['cover', {
        'background-image': GRADIENT,
        'background-size': 'cover',
        'background-position': 'center',
        'background-repeat': 'no-repeat',
      }, {}],
      ['contain', {
        'background-image': GRADIENT,
        'background-size': 'contain',
        'background-position': 'center',
        'background-repeat': 'no-repeat',
      }, {}],
      ['space x / round y', {
        'background-image': GRADIENT,
        'background-size': '30px 25px',
        'background-repeat': 'space round',
      }, {}],
      ['units em / rem with rootFontSize', {
        'background-image': GRADIENT,
        'font-size': '20px',
        'background-size': '2em 1rem',
        'background-repeat': 'no-repeat',
        'background-position': '10% 20%',
      }, { rootFontSize: 32 }],
      ['units vw / vh', {
        'background-image': GRADIENT,
        'background-size': '10vw 20vh',
        'background-repeat': 'no-repeat',
        'background-position': '5% 5%',
      }, {}],
    ];
    for (const [label, declarations, options] of cases) {
      const scene = buildCardScene(declarations, options);
      assertBgGeometryParity(adapter, scene, label);
    }

    // Tile-budget summary row: JS resolveLayerTileRects returns null for the
    // budget case; the kernel sets KEEP_LEGACY | TILE_BUDGET with tileCount 0.
    const budgetScene = buildCardScene({
      'background-image': GRADIENT,
      'background-size': '1px 1px',
      'background-repeat': 'repeat',
    }, { rect: [0, 0, 4000, 4000] });
    const { out: budgetOut } = assertBgGeometryParity(adapter, budgetScene, 'tile budget', {
      expectTileBudget: true,
    });
    assert.equal(budgetOut.bgGeometryCount, 1);
    const budgetRow = budgetOut.bgGeometryRows[0];
    assert.equal(budgetRow.flags, BG_GEOMETRY_FLAG.KEEP_LEGACY | BG_GEOMETRY_FLAG.TILE_BUDGET);
    assert.equal(budgetRow.keepLegacy, true);
    assert.equal(budgetRow.tileBudget, true);
    assert.equal(budgetRow.tileCount, 0);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Mirror layout + session hygiene
// ---------------------------------------------------------------------------

test('M452 GEOM-2 real dist-v5: decoded rows mirror the ABI v10 24-float layout; plain rebuild clears the mirror; failed build clears the kernel table and recovers', () => {
  const adapter = createRenderPlanCoreAdapter({ exports: V5_CORE.exports, memory: V5_CORE.memory });
  try {
    const scene = buildCardScene(EXPLICIT_DECLS);
    const out = adapter.buildPlan(scene.input);
    assert.equal(out.bgGeometryCount, 1);
    assert.equal(out.bgGeometryRows.length, 1);
    const row = out.bgGeometryRows[0];
    assert.equal(row.nodeId, scene.card.nodeId);
    assert.equal(row.layerIndex, 0);
    assert.equal(row.layerCount, 1);
    assert.equal(row.tileIndex, 0);
    assert.equal(row.tileCount, 1);
    assert.equal(row.layerKind, 2);
    assert.equal(row.layerKindName, 'gradient');
    assert.equal(row.sizeKind, 4);
    assert.equal(row.sizeKindName, 'explicit');
    assert.equal(row.repeatX, 2);
    assert.equal(row.repeatXName, 'no-repeat');
    assert.equal(row.repeatY, 2);
    assert.equal(row.repeatYName, 'no-repeat');
    assert.equal(row.clip, 2);
    assert.equal(row.clipName, 'padding-box');
    assert.equal(row.origin, 1);
    assert.equal(row.originName, 'border-box');
    assert.equal(row.flags, 0);
    assert.equal(row.keepLegacy, false);
    assert.equal(row.empty, false);
    assert.equal(row.tileBudget, false);
    assert.equal(row.clipText, false);
    assert.deepEqual(row.tileRect, [15, 26, 20, 10]);
    assert.deepEqual(row.areaRect, [10, 20, 100, 60]);
    assert.deepEqual(row.imageRect, [15, 26, 20, 10]);
    // Offsets match the documented M424 ABI v10 row layout.
    assert.equal(BG_GEOMETRY_OFF.NODE_ID, 0);
    assert.equal(BG_GEOMETRY_OFF.FLAGS, 11);
    assert.equal(BG_GEOMETRY_OFF.TILE_RECT, 12);
    assert.equal(BG_GEOMETRY_OFF.AREA_RECT, 16);
    assert.equal(BG_GEOMETRY_OFF.IMAGE_RECT, 20);

    // Plain rebuild without a backgroundLayers row clears the mirror.
    const plain = buildCardScene({ 'background-color': 'rgb(1, 2, 3)' });
    const plainOut = adapter.buildPlan(plain.input);
    assert.equal(plainOut.bgGeometryCount, 0);
    assert.deepEqual(plainOut.bgGeometryRows, []);
    assert.deepEqual(plainOut.plan.bgGeometry, []);

    // Successful build then a failing kernel build clears the kernel table.
    const again = adapter.buildPlan(scene.input);
    assert.equal(again.bgGeometryCount, 1);
    const handle = adapter.handle;
    assert.equal(V5_CORE.exports.air_render_set_viewport(handle, Number.NaN, 200, 1, 0, 0), 0);
    assert.notEqual(V5_CORE.exports.air_render_build(handle), 0);
    assert.equal(V5_CORE.exports.air_render_bg_geometry_count(handle), 0);

    // The next adapter build recovers with the geometry rows again.
    const recovered = adapter.buildPlan(scene.input);
    assert.equal(recovered.bgGeometryCount, 1);
    assert.deepEqual(recovered.plan.bgGeometry, recovered.bgGeometryRows);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Malformed kernel tables fail closed
// ---------------------------------------------------------------------------

test('M452 GEOM-2 malformed bg-geometry tables fail closed', () => {
  const tiledScene = buildCardScene(TILED_DECLS);
  const summaryScene = buildCardScene({ 'background-image': GRADIENT });
  const buildWith = (scene, rowSpec) => {
    const core = makeAbiV10Core(V5_WASM, { rowSpec });
    const adapter = createRenderPlanCoreAdapter({ exports: core.exports, memory: core.memory });
    try {
      return adapter.buildPlan(scene.input);
    } finally {
      adapter.dispose();
    }
  };
  const malformed = (label, scene, rowSpec, check) => {
    expectCoreError(
      () => buildWith(scene, rowSpec),
      RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_RANGE,
      (err) => err.label === 'bgGeometry' && (!check || check(err)),
    );
  };

  // Tiled layer group has 6 rows (3 x intervals * 2 y intervals).
  const baseline = buildWith(tiledScene, null);
  assert.equal(baseline.bgGeometryCount, 6);

  // Group row count mismatch: tileCount says 7 but only 6 rows exist.
  malformed('tileCount group short', tiledScene, ({ rows }) => {
    const copy = rows.slice();
    for (let i = 0; i < copy.length; i += BG_GEOMETRY_STRIDE_FLOATS) {
      copy[i + BG_GEOMETRY_OFF.TILE_COUNT] = 7;
    }
    return { rows: copy };
  }, (err) => err.observed === 6 && err.expected === 7);

  // Extra zero row (kernel count > valid rows) fails validation.
  malformed('extra zero row', tiledScene, ({ rows, rowCount }) => {
    const copy = new Float32Array((rowCount + 1) * BG_GEOMETRY_STRIDE_FLOATS);
    copy.set(rows);
    return { rows: copy };
  }, (err) => err.field === 'layerIndex');

  // tileIndex gap inside a layer group.
  malformed('tileIndex gap', tiledScene, ({ rows }) => {
    const copy = rows.slice();
    copy[BG_GEOMETRY_STRIDE_FLOATS + BG_GEOMETRY_OFF.TILE_INDEX] = 5;
    return { rows: copy };
  }, (err) => err.field === 'tileIndex');

  // Layer-group metadata mismatch (layerCount changes on row 1).
  malformed('layer group metadata mismatch', tiledScene, ({ rows }) => {
    const copy = rows.slice();
    copy[BG_GEOMETRY_STRIDE_FLOATS + BG_GEOMETRY_OFF.LAYER_COUNT] = 2;
    return { rows: copy };
  }, (err) => err.field === 'layerCount');

  // Unknown flag bit.
  malformed('unknown flag bit', tiledScene, ({ rows }) => {
    const copy = rows.slice();
    copy[BG_GEOMETRY_OFF.FLAGS] = 0x10;
    return { rows: copy };
  }, (err) => err.field === 'flags' && err.reason === 'unknown-flag-bit');

  // Tile row carrying an outcome flag (KEEP_LEGACY on a concrete tile).
  malformed('tile row with outcome flag', tiledScene, ({ rows }) => {
    const copy = rows.slice();
    copy[BG_GEOMETRY_OFF.FLAGS] = BG_GEOMETRY_FLAG.KEEP_LEGACY;
    return { rows: copy };
  }, (err) => err.field === 'flags' && err.reason === 'tile-row-with-outcome-flag');

  // Unknown enum codes.
  for (const [field, off, value] of [
    ['layerKind', BG_GEOMETRY_OFF.LAYER_KIND, 9],
    ['sizeKind', BG_GEOMETRY_OFF.SIZE_KIND, 9],
    ['repeatX', BG_GEOMETRY_OFF.REPEAT_X, 9],
    ['repeatY', BG_GEOMETRY_OFF.REPEAT_Y, 9],
    ['clip', BG_GEOMETRY_OFF.CLIP, 9],
    ['origin', BG_GEOMETRY_OFF.ORIGIN, 9],
  ]) {
    malformed(`unknown ${field}`, tiledScene, ({ rows }) => {
      const copy = rows.slice();
      copy[off] = value;
      return { rows: copy };
    }, (err) => err.field === field);
  }

  // layerIndex >= layerCount and non-integer header fields.
  malformed('layerIndex out of range', tiledScene, ({ rows }) => {
    const copy = rows.slice();
    copy[BG_GEOMETRY_OFF.LAYER_INDEX] = 1;
    return { rows: copy };
  }, (err) => err.field === 'layerIndex');
  malformed('non-integer layerIndex', tiledScene, ({ rows }) => {
    const copy = rows.slice();
    copy[BG_GEOMETRY_OFF.LAYER_INDEX] = 0.5;
    return { rows: copy };
  }, (err) => err.field === 'layerIndex');

  // Non-finite rect entry.
  malformed('non-finite tileRect', tiledScene, ({ rows }) => {
    const copy = rows.slice();
    copy[BG_GEOMETRY_OFF.TILE_RECT] = Number.NaN;
    return { rows: copy };
  }, (err) => err.field === 'tileRect[0]');

  // Summary-row invariants (default geometry emits one tileCount-0 row).
  const summaryBaseline = buildWith(summaryScene, null);
  assert.equal(summaryBaseline.bgGeometryCount, 1);
  assert.equal(summaryBaseline.bgGeometryRows[0].keepLegacy, true);

  malformed('summary row without outcome flag', summaryScene, ({ rows }) => {
    const copy = rows.slice();
    copy[BG_GEOMETRY_OFF.FLAGS] = 0;
    return { rows: copy };
  }, (err) => err.field === 'flags' && err.reason === 'summary-row-without-outcome');

  malformed('summary row non-zero tileRect', summaryScene, ({ rows }) => {
    const copy = rows.slice();
    copy[BG_GEOMETRY_OFF.TILE_RECT] = 1;
    return { rows: copy };
  }, (err) => err.field === 'tileRect');

  malformed('keep-legacy and empty together', summaryScene, ({ rows }) => {
    const copy = rows.slice();
    copy[BG_GEOMETRY_OFF.FLAGS] = BG_GEOMETRY_FLAG.KEEP_LEGACY | BG_GEOMETRY_FLAG.EMPTY;
    return { rows: copy };
  }, (err) => err.field === 'flags' && err.reason === 'keep-legacy-and-empty');

  malformed('tile budget without keep-legacy', summaryScene, ({ rows }) => {
    const copy = rows.slice();
    copy[BG_GEOMETRY_OFF.FLAGS] = BG_GEOMETRY_FLAG.TILE_BUDGET;
    return { rows: copy };
  }, (err) => err.field === 'flags' && err.reason === 'tile-budget-without-keep-legacy');

  malformed('clip-text flag mismatch', summaryScene, ({ rows }) => {
    const copy = rows.slice();
    copy[BG_GEOMETRY_OFF.FLAGS] = BG_GEOMETRY_FLAG.KEEP_LEGACY | BG_GEOMETRY_FLAG.CLIP_TEXT;
    return { rows: copy };
  }, (err) => err.field === 'flags' && err.reason === 'clip-text-flag-mismatch');

  // Null pointer with a non-zero row count.
  expectCoreError(
    () => buildWith(tiledScene, ({ rows }) => ({ rows: rows.slice(), ptrNull: true })),
    RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
    (err) => err.label === 'bgGeometry',
  );
});
