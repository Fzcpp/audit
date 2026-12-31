// M460 COMP-1: assembly consumption of the kernel abi-v10 background-layer
// geometry rows (`plan.bgGeometry`, render-plan-core M452) instead of calling
// the JS `applyBackgroundGeometryToPlan` re-derive path.
//
// Covers:
//   - parity of the kernel-row path (`applyKernelBackgroundGeometryToPlan`)
//     against the JS oracle (`applyBackgroundGeometryToPlan`) on real
//     dist-v5 kernel plans across fixtures: per-layer tile rects, area/image
//     rects, conic (tiled + default), repeating/space/round, multi-layer,
//     per-layer clip/origin, cover/contain, units, tile budget, empty size,
//     and url tile uv sub-rects;
//   - kernel row tileRect / areaRect / imageRect parity with
//     `resolveLayerTileRects` / `resolveLayerImageGeometry`;
//   - fail-closed validation of malformed row tables (plan untouched,
//     `invalid: true` with a reason) and fallback signalling for ambiguous
//     or unmatched rows;
//   - assembly draw-boundary wiring: dist-v5 kernel rows drive retiling and
//     the mirror `backgroundGeometry.source === 'kernel-bg-geometry'` stamp;
//     dist-v4 (no abi-v10 rows) and element+pseudo ambiguity fall back to the
//     JS oracle; default kernel style mode + dist-v5 unifiedCore end-to-end.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { buildRenderPlan } from '../air-runtime/oracle/render-plan-oracle.mjs';
import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { adaptBackgroundLayersForPaint } from '../../src/air-assembly/background-layers-adapter.mjs';
import {
  KERNEL_BG_GEOMETRY_SOURCE,
  applyBackgroundGeometryToPlan,
  applyKernelBackgroundGeometryToPlan,
  conicProceduralParams,
  resolveBackgroundGeometry,
  resolveLayerImageGeometry,
  resolveLayerTileRects,
} from '../../src/air-assembly/background-geometry.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createFakePlatform,
  createMockGL2,
  decodeNewInstances,
  readFontShaperWasm,
} from './helpers.mjs';

const V5_WASM = new Uint8Array(fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)));
const V4_WASM = new Uint8Array(fs.readFileSync(new URL('../../crates/audit-core/dist-v4/audit_core.wasm', import.meta.url)));
const FONT_WASM = readFontShaperWasm();

const VP = Object.freeze({ width: 300, height: 200 });
const VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });
const GRADIENT = 'linear-gradient(90deg, rgb(255, 0, 0) 20%, rgb(0, 0, 255) 60%)';
const CONIC = 'conic-gradient(from 45deg at 30% 70%, red, blue)';
const RESOURCE_MAP = new Map([['a.png', {
  textureRef: 0, page: 0, uvRect: [0, 0, 1, 1], width: 200, height: 100, src: 'a.png',
}]]);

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
    backgroundLayersOf: (node) => adaptBackgroundLayersForPaint(resolver.getBackgroundLayers(node)),
  };
  if (options.resourceMap) input.resourceMap = options.resourceMap;
  if (options.rootFontSize !== undefined) input.rootFontSize = options.rootFontSize;
  return { root, card, boxes, resolver, res, input, rect };
}

function layerCountOf(scene) {
  const rows = scene.res && scene.res.sideTablesV2 ? scene.res.sideTablesV2.backgroundLayers : null;
  const row = Array.isArray(rows) ? rows[0] : null;
  return row && Array.isArray(row.layers) && row.layers.length > 0 ? row.layers.length : 1;
}

function oracleInfoFor(scene) {
  const entry = scene.resolver._lookupSideEntry(scene.card);
  const layerCount = layerCountOf(scene);
  const fontSize = entry.fontSize ?? 16;
  const rootFontSize = scene.input.rootFontSize ?? 16;
  const geom = resolveBackgroundGeometry(entry.effective, {
    layerCount,
    fontSize,
    rootFontSize,
    viewport: VP,
  });
  const layers = scene.resolver.getBackgroundLayers(scene.card) || [];
  let conic = null;
  for (let i = 0; i < layers.length; i += 1) {
    const gradient = layers[i] && layers[i].gradient;
    if (!gradient || typeof gradient !== 'object') continue;
    if (gradient.type === 'conic' || gradient.kind === 'conic' || gradient.gradientType === 'conic') {
      const params = conicProceduralParams(gradient);
      if (params) {
        if (conic === null) conic = new Map();
        conic.set(i, params);
      }
    }
  }
  return new Map([['2|', {
    geometry: geom,
    conic,
    fontSize,
    rootFontSize,
    viewport: VP,
  }]]);
}

function closeTo(actual, expected, eps = 1e-4) {
  return typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= eps;
}

function assertRectClose(actual, expected, label, eps = 1e-4) {
  assert.ok(Array.isArray(actual) && actual.length === 4, `${label}: rect shape`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(closeTo(actual[i], expected[i], eps), `${label}[${i}]: got ${actual[i]} expected ${expected[i]}`);
  }
}

function assertArrayClose(actual, expected, label, eps = 1e-4) {
  if (expected === null || expected === undefined) {
    assert.equal(actual, expected, `${label}: null shape`);
    return;
  }
  assert.ok(Array.isArray(actual) && actual.length === expected.length, `${label}: array length`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(closeTo(actual[i], expected[i], eps), `${label}[${i}]: got ${actual[i]} expected ${expected[i]}`);
  }
}

function rowsFor(rows, nodeId, layerIndex) {
  return rows.filter((row) => row.nodeId === nodeId && row.layerIndex === layerIndex);
}

function assertRowTableAgainstOracle(scene, out, info) {
  const oracle = info.get('2|');
  const geom = oracle.geometry;
  const card = scene.card;
  const box = scene.boxes.get(card);
  const rect = { x: box.x, y: box.y, w: box.width, h: box.height };
  const ctx = { fontSize: oracle.fontSize, rootFontSize: oracle.rootFontSize, viewport: VP };
  const layerCount = layerCountOf(scene);
  for (let layerIndex = 0; layerIndex < layerCount; layerIndex += 1) {
    const rows = rowsFor(out.bgGeometryRows, card.nodeId, layerIndex);
    assert.ok(rows.length >= 1, `layer ${layerIndex}: rows present`);
    if (geom === null) {
      assert.equal(rows.length, 1, `layer ${layerIndex}: default summary row`);
      assert.equal(rows[0].keepLegacy, true, `layer ${layerIndex}: default keepLegacy`);
      assert.equal(rows[0].tileCount, 0, `layer ${layerIndex}: default tileCount`);
      continue;
    }
    const layerGeom = geom.layers[layerIndex];
    const jsTiles = resolveLayerTileRects(rect, layerGeom, geom, null, ctx);
    const jsImage = resolveLayerImageGeometry(rect, layerGeom, geom, null, ctx);
    const expectedRows = Array.isArray(jsTiles) && jsTiles.length > 0 ? jsTiles.length : 1;
    assert.equal(rows.length, expectedRows, `layer ${layerIndex}: row count`);
    if (Array.isArray(jsTiles) && jsTiles.length > 0) {
      for (let i = 0; i < rows.length; i += 1) {
        assertRectClose(
          rows[i].tileRect,
          [jsTiles[i].x, jsTiles[i].y, jsTiles[i].w, jsTiles[i].h],
          `layer ${layerIndex} tile ${i} tileRect`,
        );
      }
    }
    if (jsImage !== null) {
      assertRectClose(rows[0].areaRect, [jsImage.area.x, jsImage.area.y, jsImage.area.w, jsImage.area.h], `layer ${layerIndex} areaRect`);
      assertRectClose(rows[0].imageRect, [jsImage.imageRect.x, jsImage.imageRect.y, jsImage.imageRect.w, jsImage.imageRect.h], `layer ${layerIndex} imageRect`);
    }
  }
}

function mirrorSemantics(plan) {
  return plan.backgroundLayers.map((entry) => ({
    nodeId: entry.nodeId,
    pseudo: entry.pseudo || null,
    layers: entry.layers.map((layer) => ({
      index: layer.index,
      type: layer.type,
      paint: layer.paint,
      itemIndex: layer.itemIndex,
      itemCount: layer.itemCount,
      tileCount: layer.tileCount,
      backgroundTiles: layer.backgroundTiles,
      backgroundRepeat: layer.backgroundRepeat || null,
      procedural: layer.procedural
        ? {
          kind: layer.procedural.kind,
          angleDeg: layer.procedural.angleDeg,
          fromAngleDeg: layer.procedural.fromAngleDeg,
          repeating: layer.procedural.repeating,
          stops: layer.procedural.stops,
        }
        : null,
    })),
  }));
}

function assertAppliedPlanParity(kernelApplied, jsApplied, label) {
  assert.equal(kernelApplied.changed, jsApplied.changed, `${label}: changed`);
  assert.equal(kernelApplied.plan.items.length, jsApplied.plan.items.length, `${label}: item count`);
  for (let i = 0; i < jsApplied.plan.items.length; i += 1) {
    const kernelItem = kernelApplied.plan.items[i];
    const jsItem = jsApplied.plan.items[i];
    assert.equal(kernelItem.kind, jsItem.kind, `${label}: item ${i} kind`);
    assert.equal(kernelItem.role, jsItem.role, `${label}: item ${i} role`);
    assertRectClose(kernelItem.rect, jsItem.rect, `${label}: item ${i} rect`);
    assertArrayClose(kernelItem.extra, jsItem.extra, `${label}: item ${i} extra`);
    if (jsItem.uvRect === null || jsItem.uvRect === undefined) {
      assert.equal(kernelItem.uvRect, jsItem.uvRect, `${label}: item ${i} uvRect`);
    } else if (kernelItem.kind === 10) {
      // Kernel conic items index their own gradient table (stopBase may differ
      // from the JS renderer's repacked slot); stopCount and the tail match.
      assert.ok(Array.isArray(kernelItem.uvRect) && kernelItem.uvRect.length === 4, `${label}: item ${i} conic uvRect shape`);
      assert.ok(closeTo(kernelItem.uvRect[1], jsItem.uvRect[1]), `${label}: item ${i} conic stopCount`);
      assert.ok(closeTo(kernelItem.uvRect[2], jsItem.uvRect[2]), `${label}: item ${i} conic uvRect[2]`);
      assert.ok(closeTo(kernelItem.uvRect[3], jsItem.uvRect[3]), `${label}: item ${i} conic uvRect[3]`);
    } else {
      assertArrayClose(kernelItem.uvRect, jsItem.uvRect, `${label}: item ${i} uvRect`);
    }
  }
  const kernelMirror = mirrorSemantics(kernelApplied.plan);
  const jsMirror = mirrorSemantics(jsApplied.plan);
  assert.deepEqual(kernelMirror, jsMirror, `${label}: mirror semantics`);
}

// ---------------------------------------------------------------------------
// 1. Kernel-row path parity vs the JS oracle
// ---------------------------------------------------------------------------

const PARITY_CASES = [
  ['explicit 20x10 @5px 6px no-repeat', {
    'background-image': GRADIENT,
    'background-size': '20px 10px',
    'background-position': '5px 6px',
    'background-repeat': 'no-repeat',
  }, {}],
  ['repeat 40x40 grid', {
    'background-image': GRADIENT,
    'background-size': '40px 40px',
    'background-repeat': 'repeat',
  }, {}],
  ['default geometry (no longhands)', { 'background-image': GRADIENT }, {}],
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
  ['multi layer different sizes', {
    'background-image': `${GRADIENT}, ${GRADIENT}`,
    'background-size': '20px 10px, 30px 15px',
    'background-repeat': 'no-repeat, no-repeat',
    'background-position': '5px 6px, 0px 0px',
  }, {}],
  ['padding insets content-box origin/clip', {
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
  ['units em/rem with rootFontSize', {
    'background-image': GRADIENT,
    'font-size': '20px',
    'background-size': '2em 1rem',
    'background-repeat': 'no-repeat',
    'background-position': '10% 20%',
  }, { rootFontSize: 32 }],
  ['units vw/vh', {
    'background-image': GRADIENT,
    'background-size': '10vw 20vh',
    'background-repeat': 'no-repeat',
    'background-position': '5% 5%',
  }, {}],
  ['tile budget summary row', {
    'background-image': GRADIENT,
    'background-size': '1px 1px',
    'background-repeat': 'repeat',
  }, { rect: [0, 0, 4000, 4000] }],
  ['conic explicit tiled', {
    'background-image': CONIC,
    'background-size': '20px 10px',
    'background-position': '5px 6px',
    'background-repeat': 'no-repeat',
  }, {}],
  ['conic default (no longhands)', { 'background-image': CONIC }, {}],
  ['conic mixed with linear', {
    'background-image': `${CONIC}, ${GRADIENT}`,
    'background-size': '20px 10px',
    'background-position': '5px 6px',
    'background-repeat': 'no-repeat',
  }, {}],
];

test('M460 kernel bg-geometry rows parity: kernel-row path matches applyBackgroundGeometryToPlan across fixtures', () => {
  const adapter = createRenderPlanCoreAdapter({ exports: V5_CORE.exports, memory: V5_CORE.memory });
  try {
    assert.equal(adapter.bgGeometryAvailable, true);
    for (const [label, declarations, options] of PARITY_CASES) {
      const scene = buildCardScene(declarations, options);
      const info = oracleInfoFor(scene);
      const kernelOut = adapter.buildPlan(scene.input);
      const jsPlan = buildRenderPlan(scene.input);
      assert.ok(kernelOut.bgGeometryCount > 0, `${label}: kernel rows present`);
      assertRowTableAgainstOracle(scene, kernelOut, info);
      const jsApplied = applyBackgroundGeometryToPlan(jsPlan, info, { naturalSizeOf: () => null });
      const kernelApplied = applyKernelBackgroundGeometryToPlan(kernelOut.plan, { infoByKey: info });
      assert.equal(kernelApplied.applied, true, `${label}: kernel rows consumed (${kernelApplied.reason || 'ok'})`);
      assert.equal(kernelApplied.invalid, undefined, `${label}: rows valid`);
      assert.equal(kernelApplied.fallback, undefined, `${label}: no fallback`);
      assertAppliedPlanParity(kernelApplied, jsApplied, label);
      // Kernel path mirror stamps carry the row-derived geometry with the
      // kernel source marker; tile/area/image rects stay consistent with the
      // row table.
      for (const entry of kernelApplied.plan.backgroundLayers) {
        for (const layer of entry.layers) {
          if (layer.backgroundGeometry) {
            assert.equal(layer.backgroundGeometry.source, KERNEL_BG_GEOMETRY_SOURCE, `${label}: kernel stamp source`);
            const rows = rowsFor(kernelOut.bgGeometryRows, entry.nodeId, layer.index);
            assert.equal(rows.length >= 1, true, `${label}: stamp rows present`);
            assertRectClose(layer.backgroundGeometry.areaRect, rows[0].areaRect, `${label}: stamp areaRect`);
            assertRectClose(layer.backgroundGeometry.imageRect, rows[0].imageRect, `${label}: stamp imageRect`);
          }
        }
      }
    }
  } finally {
    adapter.dispose();
  }
});

test('M460 kernel bg-geometry rows: url tiles map uv sub-rects from row area/image rects (gradient + url multi-layer)', () => {
  const adapter = createRenderPlanCoreAdapter({ exports: V5_CORE.exports, memory: V5_CORE.memory });
  try {
    const scene = buildCardScene({
      'background-image': `${GRADIENT}, url(a.png)`,
      'background-size': '20px 10px',
      'background-position': '5px 6px',
      'background-repeat': 'repeat',
    }, { resourceMap: RESOURCE_MAP });
    const info = oracleInfoFor(scene);
    const kernelOut = adapter.buildPlan(scene.input);
    const jsPlan = buildRenderPlan(scene.input);
    assert.equal(kernelOut.bgGeometryCount, 84, '2 layers x 42 tiles');
    const jsApplied = applyBackgroundGeometryToPlan(jsPlan, info, {
      naturalSizeOf: () => ({ width: 200, height: 100 }),
    });
    const kernelApplied = applyKernelBackgroundGeometryToPlan(kernelOut.plan, { infoByKey: info });
    assert.equal(kernelApplied.applied, true, `kernel rows consumed (${kernelApplied.reason || 'ok'})`);
    assertAppliedPlanParity(kernelApplied, jsApplied, 'gradient+url repeat');

    const urlItems = kernelApplied.plan.items.filter((item) => item.kind === 4);
    assert.equal(urlItems.length, 42, 'url layer tiled into 42 items');
    // Clipped top-left tile samples the bottom-right 5x6 of the placement.
    assertRectClose(urlItems[0].rect, [10, 20, 5, 6], 'clipped url tile rect');
    assertArrayClose(urlItems[0].uvRect, [0.75, 0.4, 1, 1], 'clipped url tile uv', 1e-6);
    const fullTile = urlItems.find((item) => closeTo(item.rect[0], 15) && closeTo(item.rect[1], 26));
    assert.ok(fullTile, 'interior url tile present');
    assertArrayClose(fullTile.uvRect, [0, 0, 1, 1], 'interior url tile uv', 1e-6);
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. Fail-closed validation of malformed rows
// ---------------------------------------------------------------------------

test('M460 malformed bg-geometry rows fail closed: invalid, changed false, plan untouched', () => {
  const adapter = createRenderPlanCoreAdapter({ exports: V5_CORE.exports, memory: V5_CORE.memory });
  try {
    const scene = buildCardScene({
      'background-image': GRADIENT,
      'background-size': '40px 40px',
      'background-repeat': 'repeat',
    });
    const info = oracleInfoFor(scene);
    const out = adapter.buildPlan(scene.input);
    assert.equal(out.bgGeometryCount, 6, '6 tile rows');
    const baseRows = out.plan.bgGeometry;
    const expectInvalid = (label, mutate, reason) => {
      const rows = JSON.parse(JSON.stringify(baseRows));
      const next = mutate(rows);
      const plan = { ...out.plan, bgGeometry: next === undefined ? rows : next };
      const result = applyKernelBackgroundGeometryToPlan(plan, { infoByKey: info });
      assert.equal(result.invalid, true, `${label}: invalid flag`);
      assert.equal(result.changed, false, `${label}: changed false`);
      assert.equal(result.applied, false, `${label}: not applied`);
      assert.equal(result.plan, plan, `${label}: plan identity preserved`);
      if (reason) assert.equal(result.reason, reason, `${label}: reason`);
    };

    expectInvalid('row not object', (rows) => { rows[0] = 7; return rows; }, 'row-not-object');
    expectInvalid('non-integer nodeId', (rows) => { rows[0].nodeId = 1.5; return rows; }, 'integer-field-invalid');
    expectInvalid('layerIndex out of range', (rows) => { rows[0].layerIndex = 1; return rows; }, 'layer-index-invalid');
    expectInvalid('unknown layerKind code', (rows) => { rows[0].layerKind = 9; return rows; }, 'layer-kind-invalid');
    expectInvalid('size kind name mismatch', (rows) => { rows[0].sizeKindName = 'cover'; return rows; }, 'size-kind-invalid');
    expectInvalid('repeat x name mismatch', (rows) => { rows[0].repeatXName = 'round'; return rows; }, 'repeat-x-invalid');
    expectInvalid('clip code mismatch', (rows) => { rows[0].clip = 9; return rows; }, 'clip-invalid');
    expectInvalid('unknown flag bit', (rows) => { rows[0].flags = 0x10; return rows; }, 'flags-invalid');
    expectInvalid('flags boolean mismatch', (rows) => { rows[0].keepLegacy = true; return rows; }, 'flags-boolean-mismatch');
    expectInvalid('tile row with outcome flag', (rows) => { rows[0].flags = 1; rows[0].keepLegacy = true; return rows; }, 'tile-row-with-outcome-flag');
    expectInvalid('tile row outcome flag all rows', (rows) => {
      for (const row of rows) { row.flags = 1; row.keepLegacy = true; }
      return rows;
    }, 'tile-row-with-outcome-flag');
    expectInvalid('clip text flag mismatch', (rows) => {
      for (const row of rows) { row.flags |= 8; row.clipText = true; }
      return rows;
    }, 'clip-text-flag-mismatch');
    expectInvalid('non-finite tileRect', (rows) => { rows[0].tileRect[0] = Number.NaN; return rows; }, 'tile-rect-invalid');
    expectInvalid('areaRect wrong shape', (rows) => { rows[0].areaRect = [0, 0, 1]; return rows; }, 'area-rect-invalid');
    expectInvalid('tileIndex out of range', (rows) => { rows[0].tileIndex = 6; return rows; }, 'tile-index-out-of-range');
    expectInvalid('tileIndex gap', (rows) => { rows[1].tileIndex = 4; return rows; }, 'layer-group-tile-index-gap');
    expectInvalid('group metadata mismatch', (rows) => { rows[1].tileCount = 7; return rows; }, 'layer-group-metadata-mismatch');
    expectInvalid('group areaRect mismatch', (rows) => { rows[1].areaRect[2] = 99; return rows; }, 'layer-group-metadata-mismatch');
    expectInvalid('group row count short', (rows) => rows.slice(0, 5), 'layer-group-row-count');

    // A node layer set missing a layer (layerCount 2, only layer 0 rows).
    const incompleteRows = [keepLegacyRow(2, 0, 2)];
    const incompletePlan = { ...out.plan, bgGeometry: incompleteRows };
    const incomplete = applyKernelBackgroundGeometryToPlan(incompletePlan, { infoByKey: info });
    assert.equal(incomplete.invalid, true, 'layer set incomplete: invalid');
    assert.equal(incomplete.reason, 'layer-set-incomplete', 'layer set incomplete: reason');
    assert.equal(incomplete.plan, incompletePlan, 'layer set incomplete: plan identity');

    // Summary-row invariants on a keep-legacy layer.
    const summaryScene = buildCardScene({ 'background-image': GRADIENT });
    const summaryOut = adapter.buildPlan(summaryScene.input);
    const summaryRows = JSON.parse(JSON.stringify(summaryOut.plan.bgGeometry));
    const summaryPlan = { ...summaryOut.plan, bgGeometry: summaryRows };
    const summaryInfo = oracleInfoFor(summaryScene);
    const mutateSummary = (label, mutate, reason) => {
      const rows = JSON.parse(JSON.stringify(summaryRows));
      mutate(rows[0]);
      const plan = { ...summaryPlan, bgGeometry: rows };
      const result = applyKernelBackgroundGeometryToPlan(plan, { infoByKey: summaryInfo });
      assert.equal(result.invalid, true, `${label}: invalid`);
      assert.equal(result.reason, reason, `${label}: reason`);
      assert.equal(result.plan, plan, `${label}: plan identity`);
    };
    mutateSummary('summary without outcome', (row) => { row.flags = 0; row.keepLegacy = false; }, 'summary-without-outcome');
    mutateSummary('summary keep-legacy + empty', (row) => { row.flags = 3; row.keepLegacy = true; row.empty = true; }, 'keep-legacy-and-empty');
    mutateSummary('tile budget without keep-legacy', (row) => { row.flags = 4; row.keepLegacy = false; row.tileBudget = true; }, 'tile-budget-without-keep-legacy');
    mutateSummary('summary tileRect nonzero', (row) => { row.tileRect = [1, 0, 0, 0]; }, 'summary-tile-rect-nonzero');
    mutateSummary('summary tileIndex nonzero', (row) => { row.tileIndex = 1; }, 'summary-tile-index');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. Fallback signalling (ambiguous / unmatched rows)
// ---------------------------------------------------------------------------

function keepLegacyRow(nodeId, layerIndex, layerCount) {
  return {
    nodeId,
    layerIndex,
    layerCount,
    tileIndex: 0,
    tileCount: 0,
    layerKind: 2,
    layerKindName: 'gradient',
    sizeKind: 1,
    sizeKindName: 'auto',
    repeatX: 1,
    repeatXName: 'repeat',
    repeatY: 1,
    repeatYName: 'repeat',
    clip: 1,
    clipName: 'border-box',
    origin: 2,
    originName: 'padding-box',
    flags: 1,
    keepLegacy: true,
    empty: false,
    tileBudget: false,
    clipText: false,
    tileRect: [0, 0, 0, 0],
    areaRect: [0, 0, 10, 10],
    imageRect: [0, 0, 10, 10],
  };
}

function syntheticPlan(backgroundLayers, items) {
  return {
    items,
    boxes: [],
    images: [],
    textRuns: [],
    backgroundLayers,
    bgGeometry: [],
    itemCount: items.length,
    texturePages: [0],
  };
}

const GRADIENT_ITEM = Object.freeze({
  kind: 2, role: 'gradient', nodeId: 2, rect: [0, 0, 10, 10], texOrAtlasPage: 0, extra: [90, 0, 2, 0],
});

test('M460 kernel bg-geometry path falls back when rows are absent, ambiguous or unmatched', () => {
  // Absent / empty rows: nothing to consume.
  const noRows = syntheticPlan([], []);
  const absent = applyKernelBackgroundGeometryToPlan(noRows, { infoByKey: new Map() });
  assert.equal(absent.applied, false);
  assert.equal(absent.changed, false);
  assert.equal(absent.plan, noRows);

  // Element + pseudo share one node id: two mirror entries, two row sets
  // (pseudo rows restart at layerIndex 0 after other-node rows in between).
  const ambiguousPlan = syntheticPlan([
    { nodeId: 2, layerCount: 1, layers: [{ index: 0, type: 'gradient', paint: 'single', itemIndex: 0, itemCount: 1 }] },
    { nodeId: 2, pseudo: '::before', layerCount: 1, layers: [{ index: 0, type: 'gradient', paint: 'single', itemIndex: 1, itemCount: 1 }] },
  ], [GRADIENT_ITEM, GRADIENT_ITEM]);
  ambiguousPlan.bgGeometry = [keepLegacyRow(2, 0, 1), keepLegacyRow(3, 0, 1), keepLegacyRow(2, 0, 1)];
  const ambiguous = applyKernelBackgroundGeometryToPlan(ambiguousPlan, { infoByKey: new Map() });
  assert.equal(ambiguous.fallback, true);
  assert.equal(ambiguous.reason, 'ambiguous-node-rows');
  assert.equal(ambiguous.changed, false);
  assert.equal(ambiguous.plan, ambiguousPlan);

  // Mirror entry with items but no rows for its node.
  const missingPlan = syntheticPlan([
    { nodeId: 2, layerCount: 1, layers: [{ index: 0, type: 'gradient', paint: 'single', itemIndex: 0, itemCount: 1 }] },
  ], [GRADIENT_ITEM]);
  missingPlan.bgGeometry = [keepLegacyRow(99, 0, 1)];
  const missing = applyKernelBackgroundGeometryToPlan(missingPlan, { infoByKey: new Map() });
  assert.equal(missing.fallback, true);
  assert.equal(missing.reason, 'missing-node-rows');
  assert.equal(missing.plan, missingPlan);

  // Concrete tile rows with no mirror entry (single legacy url path shape).
  const orphanPlan = syntheticPlan([], [GRADIENT_ITEM]);
  const tileRow = keepLegacyRow(2, 0, 1);
  tileRow.flags = 0;
  tileRow.keepLegacy = false;
  tileRow.tileCount = 1;
  tileRow.tileIndex = 0;
  tileRow.tileRect = [0, 0, 5, 5];
  orphanPlan.bgGeometry = [tileRow];
  const orphan = applyKernelBackgroundGeometryToPlan(orphanPlan, { infoByKey: new Map() });
  assert.equal(orphan.fallback, true);
  assert.equal(orphan.reason, 'rows-without-mirror');
  assert.equal(orphan.plan, orphanPlan);

  // Conic-only info key without a mirror entry keeps the JS synthesis path.
  const conicPlan = syntheticPlan([], [GRADIENT_ITEM]);
  conicPlan.bgGeometry = [keepLegacyRow(2, 0, 1)];
  const conicInfo = new Map([['2|::before', {
    geometry: null,
    conic: new Map([[0, { kind: 'conic', angleDeg: 0, stops: [], repeating: false }]]),
  }]]);
  const conicFallback = applyKernelBackgroundGeometryToPlan(conicPlan, { infoByKey: conicInfo });
  assert.equal(conicFallback.fallback, true);
  assert.equal(conicFallback.reason, 'conic-only-mirror-unsupported');
  assert.equal(conicFallback.plan, conicPlan);

  // Layer kind mismatch between mirror and row table.
  const mismatchPlan = syntheticPlan([
    { nodeId: 2, layerCount: 1, layers: [{ index: 0, type: 'url', paint: 'image', itemIndex: 0, itemCount: 1 }] },
  ], [GRADIENT_ITEM]);
  mismatchPlan.bgGeometry = [keepLegacyRow(2, 0, 1)];
  const mismatch = applyKernelBackgroundGeometryToPlan(mismatchPlan, { infoByKey: new Map() });
  assert.equal(mismatch.fallback, true);
  assert.equal(mismatch.reason, 'layer-kind-mismatch');
});

test('M460 kernel bg-geometry path never mutates the input plan', () => {
  const adapter = createRenderPlanCoreAdapter({ exports: V5_CORE.exports, memory: V5_CORE.memory });
  try {
    const scene = buildCardScene({
      'background-image': GRADIENT,
      'background-size': '40px 40px',
      'background-repeat': 'repeat',
    });
    const info = oracleInfoFor(scene);
    const out = adapter.buildPlan(scene.input);
    const snapshot = JSON.stringify({
      items: out.plan.items.map((item) => ({ rect: item.rect, kind: item.kind })),
      mirror: out.plan.backgroundLayers,
      itemCount: out.plan.itemCount,
    });
    const applied = applyKernelBackgroundGeometryToPlan(out.plan, { infoByKey: info });
    assert.equal(applied.changed, true);
    assert.notEqual(applied.plan, out.plan);
    const after = JSON.stringify({
      items: out.plan.items.map((item) => ({ rect: item.rect, kind: item.kind })),
      mirror: out.plan.backgroundLayers,
      itemCount: out.plan.itemCount,
    });
    assert.equal(after, snapshot, 'input plan untouched');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Assembly draw-boundary wiring (end-to-end)
// ---------------------------------------------------------------------------

function buildAssembly({ coreVersion = 'v5', html, rules, styleKernelMode = 'js' }) {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: VIEWPORT });
  const baked = bakeCssTextsToPrecompiledTable(rules);
  const options = {
    platform,
    html,
    precompiledRules: styleKernelMode === 'kernel' ? baked.bytes : baked.table,
    viewport: VIEWPORT,
    styleKernelMode,
    renderPlanMode: 'kernel',
  };
  if (styleKernelMode === 'kernel') {
    options.unifiedCore = coreVersion === 'v5'
      ? { exports: V5_CORE.exports, memory: V5_CORE.memory, capabilities: 0xfffffe }
      : { exports: V4_CORE.exports, memory: V4_CORE.memory, capabilities: 0x7ffe };
  } else {
    options.shaperWasmBytes = FONT_WASM;
    options.renderPlanCore = coreVersion === 'v5'
      ? { exports: V5_CORE.exports, memory: V5_CORE.memory }
      : { exports: V4_CORE.exports, memory: V4_CORE.memory };
  }
  const handle = createAir1RuntimeAssembly(options);
  return { gl, handle };
}

function closeHandle(handle) {
  try {
    if (handle && typeof handle.dispose === 'function') handle.dispose();
  } catch (_disposeError) {
    // best-effort teardown
  }
}

const LINEAR_RULES = [
  '#bg { width: 100px; height: 50px; background-image: linear-gradient(red, blue); background-size: 20px 10px; background-position: 5px 6px; background-repeat: no-repeat; }',
];
const REPEAT_RULES = [
  '#bg { width: 100px; height: 50px; background-image: linear-gradient(red, blue); background-size: 40px 40px; background-repeat: repeat; }',
];
const CONIC_RULES = [
  '#bg { width: 40px; height: 20px; background-image: conic-gradient(from 45deg at 30% 70%, red, blue); background-size: 20px 10px; background-position: 5px 6px; background-repeat: no-repeat; }',
];
const PSEUDO_RULES = [
  '.p { position: relative; width: 60px; height: 40px; }',
  '.p::before { content: ""; position: absolute; left: 0; top: 0; width: 30px; height: 20px; background-image: linear-gradient(red, blue); background-size: 10px 5px; background-position: 2px 3px; background-repeat: no-repeat; }',
];
const ELEMENT_PLUS_PSEUDO_RULES = [
  '#bg { width: 100px; height: 50px; background-image: linear-gradient(red, blue); background-size: 20px 10px; background-position: 5px 6px; background-repeat: no-repeat; }',
  '#bg::before { content: ""; position: absolute; left: 0; top: 0; width: 30px; height: 20px; background-image: linear-gradient(red, blue); background-size: 10px 5px; background-position: 2px 3px; background-repeat: no-repeat; }',
];

test('M460 assembly wiring: dist-v5 kernel rows drive the retile and mirror stamp; dist-v4 falls back to the JS oracle', () => {
  const v5 = buildAssembly({ html: '<div id="bg"></div>', rules: LINEAR_RULES });
  const v4 = buildAssembly({ coreVersion: 'v4', html: '<div id="bg"></div>', rules: LINEAR_RULES });
  try {
    const v5Frame = v5.handle.renderFrame(16);
    assert.equal(v5Frame.rendered, true, `v5 frame rendered: ${v5Frame.error}`);
    const v5Instances = decodeNewInstances(v5.gl);
    assert.equal(v5Instances.length, 1);
    assert.deepEqual(v5Instances[0].posSize, [5, 6, 20, 10]);
    const v5Mirror = v5.handle.getBackgroundMirror();
    assert.equal(v5Mirror.length, 1);
    assert.equal(v5Mirror[0].layers[0].paint, 'tiles');
    assert.equal(v5Mirror[0].layers[0].tileCount, 1);
    assert.equal(v5Mirror[0].layers[0].backgroundGeometry.source, KERNEL_BG_GEOMETRY_SOURCE);

    const v4Frame = v4.handle.renderFrame(16);
    assert.equal(v4Frame.rendered, true, `v4 frame rendered: ${v4Frame.error}`);
    const v4Instances = decodeNewInstances(v4.gl);
    assert.equal(v4Instances.length, 1);
    assert.deepEqual(v4Instances[0].posSize, [5, 6, 20, 10]);
    const v4Mirror = v4.handle.getBackgroundMirror();
    assert.equal(v4Mirror.length, 1);
    assert.equal(v4Mirror[0].layers[0].paint, 'tiles');
    assert.equal(v4Mirror[0].layers[0].tileCount, 1);
    assert.equal(v4Mirror[0].layers[0].backgroundGeometry.source, undefined, 'dist-v4 keeps the JS oracle stamp');
    assert.ok(v4Mirror[0].layers[0].backgroundGeometry.size, 'JS oracle stamp carries symbolic size');
  } finally {
    closeHandle(v5.handle);
    closeHandle(v4.handle);
  }
});

test('M460 assembly wiring: dist-v5 repeat grid tiles from kernel rows; conic keeps per-tile center; pseudo-only uses kernel rows', () => {
  const repeat = buildAssembly({ html: '<div id="bg"></div>', rules: REPEAT_RULES });
  const conic = buildAssembly({ html: '<div id="bg"></div>', rules: CONIC_RULES });
  const pseudo = buildAssembly({ html: '<div class="p"></div>', rules: PSEUDO_RULES });
  try {
    assert.equal(repeat.handle.renderFrame(16).rendered, true);
    const repeatInstances = decodeNewInstances(repeat.gl);
    assert.equal(repeatInstances.length, 6, '40x40 tiles over 100x50');
    const expectedRects = [[0, 0, 40, 40], [40, 0, 40, 40], [80, 0, 20, 40], [0, 40, 40, 10], [40, 40, 40, 10], [80, 40, 20, 10]];
    for (let i = 0; i < expectedRects.length; i += 1) {
      assert.deepEqual(repeatInstances[i].posSize, expectedRects[i], `repeat tile ${i}`);
    }
    const repeatMirror = repeat.handle.getBackgroundMirror();
    assert.equal(repeatMirror[0].layers[0].tileCount, 6);
    assert.equal(repeatMirror[0].layers[0].backgroundGeometry.source, KERNEL_BG_GEOMETRY_SOURCE);

    assert.equal(conic.handle.renderFrame(16).rendered, true);
    const conicInstances = decodeNewInstances(conic.gl);
    assert.equal(conicInstances.length, 1);
    assert.equal(conicInstances[0].params[0], 10, 'conic paints as kind 10');
    assert.deepEqual(conicInstances[0].posSize, [5, 6, 20, 10]);
    // Per-tile conic center: 30% x 70% of the 20x10 tile = (6, 7).
    assert.ok(closeTo(conicInstances[0].extra[0], 45, 1e-4), 'conic from angle');
    assert.ok(closeTo(conicInstances[0].extra[1], 6, 1e-4), 'conic center x on the tile');
    assert.ok(closeTo(conicInstances[0].extra[2], 7, 1e-4), 'conic center y on the tile');
    const conicMirror = conic.handle.getBackgroundMirror();
    assert.equal(conicMirror[0].layers[0].procedural.kind, 'conic');
    assert.equal(conicMirror[0].layers[0].backgroundGeometry.source, KERNEL_BG_GEOMETRY_SOURCE);

    assert.equal(pseudo.handle.renderFrame(16).rendered, true);
    const pseudoInstances = decodeNewInstances(pseudo.gl);
    assert.equal(pseudoInstances.length, 1);
    assert.deepEqual(pseudoInstances[0].posSize, [2, 3, 10, 5]);
    const pseudoMirror = pseudo.handle.getBackgroundMirror();
    const pseudoEntry = pseudoMirror.find((entry) => entry.pseudo === '::before');
    assert.ok(pseudoEntry, 'pseudo mirror entry present');
    assert.equal(pseudoEntry.layers[0].paint, 'tiles');
    assert.equal(pseudoEntry.layers[0].backgroundGeometry.source, KERNEL_BG_GEOMETRY_SOURCE);
  } finally {
    closeHandle(repeat.handle);
    closeHandle(conic.handle);
    closeHandle(pseudo.handle);
  }
});

test('M460 assembly wiring: element + pseudo sharing a node id falls back to the JS oracle and still retiles both', () => {
  const { gl, handle } = buildAssembly({ html: '<div id="bg"></div>', rules: ELEMENT_PLUS_PSEUDO_RULES });
  try {
    const frame = handle.renderFrame(16);
    assert.equal(frame.rendered, true, `frame rendered: ${frame.error}`);
    const instances = decodeNewInstances(gl);
    assert.equal(instances.length, 2);
    assert.deepEqual(instances[0].posSize, [5, 6, 20, 10]);
    assert.deepEqual(instances[1].posSize, [2, 3, 10, 5]);
    const mirror = handle.getBackgroundMirror();
    assert.equal(mirror.length, 2);
    for (const entry of mirror) {
      assert.equal(entry.layers[0].paint, 'tiles');
      assert.equal(entry.layers[0].backgroundGeometry.source, undefined, 'ambiguous rows fall back to the JS stamp');
      assert.ok(entry.layers[0].backgroundGeometry.size, 'JS oracle stamp present');
    }
  } finally {
    closeHandle(handle);
  }
});

test('M460 assembly wiring: default kernel style mode + dist-v5 unifiedCore retiles from kernel rows', () => {
  const { gl, handle } = buildAssembly({
    html: '<div id="bg"></div>',
    rules: REPEAT_RULES,
    styleKernelMode: 'kernel',
  });
  try {
    assert.equal(handle.styleKernelMode, 'kernel');
    assert.equal(handle.renderPlanMode, 'kernel');
    const frame = handle.renderFrame(16);
    assert.equal(frame.rendered, true, `frame rendered: ${frame.error}`);
    const instances = decodeNewInstances(gl);
    assert.equal(instances.length, 6, 'kernel style + kernel render rows retile');
    assert.deepEqual(instances[0].posSize, [0, 0, 40, 40]);
    const mirror = handle.getBackgroundMirror();
    assert.equal(mirror.length, 1);
    assert.equal(mirror[0].layers[0].tileCount, 6);
    assert.equal(mirror[0].layers[0].backgroundGeometry.source, KERNEL_BG_GEOMETRY_SOURCE);
  } finally {
    closeHandle(handle);
  }
});
