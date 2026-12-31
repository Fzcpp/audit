// M381 S2i Stage B: abi-v7 kernel-side instance expansion + per-item
// instance-range table parity against the JS renderer repack oracle
// (`expandShadowSpecs` -> `writeRenderInstance` -> `createInstanceFields`,
// seeded GradientTableBuilder, M970/M304).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  buildRenderPlan,
  createDrawRenderPlan,
  packRenderPlan,
} from '../air-runtime/oracle/render-plan-oracle.mjs';
import {
  GradientTableBuilder,
  expandShadowSpecs,
  groupInstances,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  ITEM_MATRIX_STRIDE_FLOATS,
  ITEM_STRIDE_FLOATS,
  REPO_ROOT,
  SceneBuilder,
  decodeItemMatrixRows,
  decodeItemRows,
  f32Bits,
  fround,
  projectJsItem,
  projectJsItemMatrix,
  runKernelTables,
  textGradientDescriptorRow,
  textPaintDescriptorRow,
} from './helpers.mjs';

const ABI_V7_WASM_PATH = process.env.AUDIT_RENDER_ABI_V7_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v7', 'audit_render_plan_kernel.wasm');
const ABI_V7_SKIP = existsSync(ABI_V7_WASM_PATH)
  ? false
  : `abi-v7 wasm not built at ${ABI_V7_WASM_PATH} (cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v7 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, then copy to out/abi-v7/audit_render_plan_kernel.wasm)`;

function abiV7Test(name, fn) {
  test(name, { skip: ABI_V7_SKIP }, fn);
}

const STATUS_OK = 0;
const STATUS_UNSUPPORTED_FEATURE = 3;

let kernelPromise = null;
function abiV7Kernel() {
  if (!kernelPromise) {
    const bytes = readFileSync(ABI_V7_WASM_PATH);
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

function buildJsPlan(scene) {
  return buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    sideTables: scene.sideTables,
    viewport: scene.viewport,
    ...(scene.pseudoElements ? { pseudoElements: scene.pseudoElements } : {}),
    ...(scene.rootFontSize !== undefined ? { rootFontSize: scene.rootFontSize } : {}),
    ...(scene.maxGradientRepeatTiles !== undefined ? { maxGradientRepeatTiles: scene.maxGradientRepeatTiles } : {}),
  });
}

/**
 * JS renderer repack oracle (mirror of `_repackLegacyPlanItems`):
 * `expandShadowSpecs` per plan item -> `writeRenderInstance` (createInstanceFields)
 * into a fresh buffer, with the gradient builder seeded from the plan table
 * (empty dedupe map; appended glyph-gradient stops start after the plan stops).
 */
function repackOracle(plan) {
  const items = plan.items;
  const expansions = items.map((item) => expandShadowSpecs(item));
  let total = 0;
  for (const expansion of expansions) total += expansion.length;
  const buffer = new Float32Array(total * INSTANCE_STRIDE_FLOATS);
  const builder = new GradientTableBuilder();
  builder.seedFromTable(plan.gradTable ?? null);
  let index = 0;
  const ranges = [];
  for (let i = 0; i < items.length; i += 1) {
    const start = index;
    for (const spec of expansions[i]) {
      writeRenderInstance(buffer, index, spec, builder);
      index += 1;
    }
    ranges.push([start, index - start]);
  }
  const gradTable = builder.stopCount > 0 ? builder.build() : null;
  return {
    buffer,
    instanceCount: total,
    ranges,
    gradTable,
    expansions,
  };
}

function f32Bytes(view) {
  return Array.from(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
}

function assertKernelMatchesOracle(scene, result, label) {
  assert.equal(
    result.status,
    STATUS_OK,
    `${label}: build status ${result.status} (feature=${result.unsupportedFeature}, error=${result.protocolError})`,
  );
  const plan = buildJsPlan(scene);
  const oracle = repackOracle(plan);
  // Item rows / matrices stay 1:1 and unchanged by the expansion.
  assert.equal(result.itemCount, plan.items.length, `${label}: item count`);
  assert.deepEqual(
    decodeItemRows(result.items),
    plan.items.map(projectJsItem),
    `${label}: item row parity`,
  );
  assert.deepEqual(
    decodeItemMatrixRows(result.itemMatrices),
    plan.items.map((item) => {
      const row = projectJsItemMatrix(item);
      return { matrix: row.slice(0, 6), origin: row.slice(6, 8) };
    }),
    `${label}: item matrix parity`,
  );
  // Expanded instance stream byte parity.
  assert.equal(result.instanceCount, oracle.instanceCount, `${label}: expanded instance count`);
  assert.equal(result.instances.length, oracle.instanceCount * INSTANCE_STRIDE_FLOATS);
  assert.deepEqual(
    f32Bytes(result.instances),
    f32Bytes(oracle.buffer),
    `${label}: expanded instance bytes`,
  );
  // Range table: one row per item, contiguous, sum == instance_count, and
  // each row matches the JS expansion length.
  assert.equal(result.itemInstanceRangeStride, 2, `${label}: range stride`);
  assert.equal(result.itemInstanceRangeCount, plan.items.length, `${label}: range row count`);
  assert.deepEqual(
    Array.from({ length: result.itemInstanceRangeCount }, (_, i) => [
      result.itemInstanceRanges[i * 2],
      result.itemInstanceRanges[i * 2 + 1],
    ]),
    oracle.ranges,
    `${label}: instance ranges`,
  );
  let total = 0;
  for (let i = 0; i < result.itemInstanceRangeCount; i += 1) {
    const start = result.itemInstanceRanges[i * 2];
    const count = result.itemInstanceRanges[i * 2 + 1];
    assert.ok(count >= 1, `${label}: row ${i} count >= 1`);
    assert.equal(start, total, `${label}: row ${i} contiguous start`);
    total += count;
  }
  assert.equal(total, result.instanceCount, `${label}: range sum`);
  // Gradient table content parity (data prefix + stopCount/usedTexels; the
  // kernel keeps its own power-of-two capacity and version 1).
  if (oracle.gradTable) {
    assert.equal(result.gradTable.present, true, `${label}: grad table present`);
    assert.equal(result.gradTable.stopCount, oracle.gradTable.stopCount, `${label}: grad stopCount`);
    assert.equal(result.gradTable.usedTexels, oracle.gradTable.usedTexels, `${label}: grad usedTexels`);
    const usedFloats = oracle.gradTable.stopCount * 8;
    assert.deepEqual(
      f32Bytes(result.gradTable.data.subarray(0, usedFloats)),
      f32Bytes(oracle.gradTable.data.subarray(0, usedFloats)),
      `${label}: grad table data prefix`,
    );
  } else {
    assert.equal(result.gradTable.present, false, `${label}: grad table absent`);
  }
  // Batches are computed over the expanded stream and match JS groupInstances.
  const grouped = groupInstances(oracle.buffer, oracle.instanceCount);
  const jsBatches = grouped.batches.map((b) => ({
    firstInstance: b.firstInstance,
    instanceCount: b.instanceCount,
    kind: b.kind | 0,
    texturePage: b.texturePage | 0,
    hasGradient: b.hasGradient === true,
    hasClipPath: b.hasClipPath === true,
    byteOffset: b.byteOffset,
    byteLength: b.byteLength,
  }));
  const kernelBatches = [];
  for (let i = 0; i < result.batchCount; i += 1) {
    const base = i * 8;
    kernelBatches.push({
      firstInstance: result.batches[base],
      instanceCount: result.batches[base + 1],
      kind: result.batches[base + 2] | 0,
      texturePage: result.batches[base + 3] | 0,
      hasGradient: result.batches[base + 4] === 1,
      hasClipPath: result.batches[base + 5] === 1,
      byteOffset: result.batches[base + 6],
      byteLength: result.batches[base + 7],
    });
  }
  assert.deepEqual(kernelBatches, jsBatches, `${label}: batches over expanded stream`);
  // Draw map unchanged (identity for composite-free fixtures).
  const drawPlan = createDrawRenderPlan(plan);
  assert.equal(result.drawItemCount, drawPlan.items.length, `${label}: draw item count`);
  return { plan, oracle };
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

function bytesToWords(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = new Uint32Array(bytes.length / 4);
  for (let i = 0; i < words.length; i += 1) words[i] = dv.getUint32(i * 4, true);
  return words;
}

function encodeDoc(doc) {
  return bytesToWords(encodeUst1(doc));
}

function shadowRow(layers, { target = 2 } = {}) {
  return {
    target,
    boxLayers: 0,
    textLayers: 0,
    layers: layers.map((layer) => ({
      offsetX: layer.x,
      offsetY: layer.y,
      blur: layer.blur,
      spread: layer.spread ?? 0,
      color: layer.color,
      inset: layer.inset === true,
    })),
  };
}

function setStyleWord(scene, styleRowIndex, word, value) {
  scene.tables.styles[styleRowIndex * 128 + word] = value;
}

// UST1 stores shadow layer numbers as f32, so the JS oracle must see the
// same f32-widened values the kernel receives.
function f32Layers(layers) {
  return layers.map((layer) => ({
    x: fround(layer.x ?? 0),
    y: fround(layer.y ?? 0),
    blur: fround(layer.blur ?? 0),
    color: (layer.color ?? [0, 0, 0, 0.5]).map(fround),
  }));
}

function runScene(kernel, scene, doc) {
  return runKernelTables(kernel, scene.viewport, scene.tables, {
    ...(doc ? { ust1Words: encodeDoc(doc) } : {}),
  });
}

function glyph(x, y, w, h, extra = {}) {
  return {
    rect: [x, y, w, h],
    uvs: [0, 0, 1, 1],
    textureRef: 3,
    ...extra,
  };
}

function linearStops() {
  return [
    { offset: 0, color: [1, 0, 0, 1] },
    { offset: 1, color: [0, 0, 1, 1] },
  ];
}

function textGradientScene({ textGradient, radial, repeating, angle = 90, stops, frame, glyphs }) {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 200, 40],
    style: { backgroundClip: 'text', textGradient },
  });
  const grad = b.addDescriptorRow(textGradientDescriptorRow({
    radial,
    repeating,
    angle,
    frame,
    stops: stops ?? [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]],
  }));
  const paint = b.addDescriptorRow(textPaintDescriptorRow({ gradientRef: grad }));
  b.addText({
    nodeId: 2,
    parent: root,
    rect: [10, 0, 100, 20],
    textContent: 'AB',
    style: { fontSize: 16, color: [0.2, 0.2, 0.2, 1] },
    textPaintRef: paint,
    runs: [{
      text: 'AB',
      rect: [10, 0, 100, 20],
      glyphs,
    }],
  });
  return b;
}

// ---------------------------------------------------------------------------
// 1. Export surface
// ---------------------------------------------------------------------------

abiV7Test('abi-v7: export surface pins 80 functions / 83 exports, stride 2, no imports', () => {
  const kernel = abiV7Kernel();
  assert.deepEqual(kernel.imports, [], '0 imports');
  const names = kernel.exports.map((e) => e.name);
  const funcs = kernel.exports.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(kernel.exports.length, 83, '83 total exports');
  assert.equal(funcs.length, 80, '80 function exports');
  for (const added of [
    'air_render_item_instance_range_count',
    'air_render_item_instance_range_ptr',
    'air_render_item_instance_range_stride_u32',
  ]) {
    assert.ok(names.includes(added), `missing ${added}`);
  }
  assert.equal(kernel.wasm.air_render_item_instance_range_stride_u32(), 2);
  assert.equal(kernel.wasm.air_render_abi_version(), 3);
  // Invalid handle probes fail closed.
  assert.equal(kernel.wasm.air_render_item_instance_range_count(0), 0);
  assert.equal(kernel.wasm.air_render_item_instance_range_count(999), 0);
  assert.equal(kernel.wasm.air_render_item_instance_range_ptr(0), 0);
});

// ---------------------------------------------------------------------------
// 2. Identity scene byte parity + ranges [i, 1]
// ---------------------------------------------------------------------------

abiV7Test('abi-v7: identity scene ranges [i, 1] and instance parity vs JS repack', () => {
  const kernel = abiV7Kernel();
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 200, 100],
    style: {
      bgColor: [0.1, 0.2, 0.3, 1],
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'solid',
      borderColor: [1, 1, 1, 1],
      radius: [4, 4, 4, 4],
    },
  });
  b.addText({
    nodeId: 2,
    parent: root,
    rect: [10, 10, 60, 20],
    style: { color: [0.5, 0.25, 0.125, 1] },
    runs: [{
      text: 'AB',
      rect: [10, 10, 60, 20],
      glyphs: [glyph(10, 10, 10, 20), glyph(25, 10, 12, 20)],
    }],
  });
  const scene = b.buildJsScene();
  const result = runScene(kernel, scene);
  const { oracle } = assertKernelMatchesOracle(scene, result, 'identity');
  assert.deepEqual(oracle.ranges, [[0, 1], [1, 1], [2, 1]]);
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// 3. Halo expansion parity
// ---------------------------------------------------------------------------

abiV7Test('abi-v7: halo expansion byte parity (blur 0/0.5/2/12/300, layers reversed, opacity)', () => {
  const kernel = abiV7Kernel();
  const layers = f32Layers([
    { x: 1, y: 2, blur: 0, color: [0, 0, 0, 1] },
    { x: 0, y: 1, blur: 2, color: [1, 0.5, 0, 0.75] },
    { x: -1, y: 3, blur: 12, color: [0.2, 0.4, 1, 0.5] },
    { x: 2, y: -2, blur: 0.5, color: [1, 1, 1, 0.3] },
    { x: 0, y: 0, blur: 300, color: [0.5, 0.5, 0.5, 0.4] },
  ]);
  const b = new SceneBuilder({ width: 400, height: 220, dpr: 1 });
  const shadowHandle = b.addShadow(layers);
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 300, 120],
    style: { bgColor: [0.1, 0.1, 0.1, 1], textShadowRef: layers },
  });
  b.addText({
    nodeId: 2,
    parent: root,
    rect: [10, 10, 120, 30],
    style: { color: [0.2, 0.3, 0.4, 1], textShadowRef: layers },
    runs: [{
      text: 'Halo',
      rect: [10, 10, 120, 30],
      glyphs: [
        glyph(10, 10, 20, 20, { stroke: { width: 2, color: [1, 0, 0, 1] } }),
        glyph(35, 10, 20, 20, { color: [0, 1, 0, 0.5] }),
        glyph(60, 10, 20, 20, { color: [1, 1, 1, 0] }),
      ],
    }],
  });
  const scene = b.buildJsScene();
  setStyleWord(scene, 0, 109, 1);
  setStyleWord(scene, 1, 109, 1);
  const doc = baseDoc();
  doc.tables.shadows = [shadowRow(layers, { target: 2 })];
  const result = runScene(kernel, scene, doc);
  const { plan, oracle } = assertKernelMatchesOracle(scene, result, 'halo');
  // 5 layers: blur 0 -> 1 tap, blur 2/12/0.5/300 -> 24 taps each = 97 copies
  // + 1 fill = 98 instances per expanded glyph.
  const glyphItems = plan.items.filter((item) => item.kind === 5);
  assert.equal(glyphItems.length, 3);
  // Hollow fill (alpha 0) without stroke stays identity (M700 carve-out);
  // hollow + stroke expands with full alpha.
  for (const item of glyphItems) {
    const idx = plan.items.indexOf(item);
    const expanded = oracle.expansions[idx].length;
    if (item.textStroke) assert.equal(expanded, 98, 'stroked halo glyph expands');
    else if (item.color[3] > 0) assert.equal(expanded, 98, 'visible fill halo glyph expands');
    else assert.equal(expanded, 1, 'hollow no-stroke glyph identity');
  }
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// 4. Glyph stroke split parity
// ---------------------------------------------------------------------------

abiV7Test('abi-v7: glyph stroke split byte parity (visible/partial/hollow/alpha-0/width clamp)', () => {
  const kernel = abiV7Kernel();
  const b = new SceneBuilder({ width: 300, height: 160, dpr: 1 });
  const root = b.addElement({ nodeId: 20, rect: [0, 0, 200, 100], style: { bgColor: [0.1, 0.1, 0.1, 1] } });
  b.addText({
    nodeId: 21,
    parent: root,
    style: { color: [0.2, 0.3, 0.4, 1] },
    rect: [10, 10, 160, 30],
    runs: [{
      text: 'Strokes',
      rect: [10, 10, 160, 30],
      glyphs: [
        glyph(10, 10, 20, 20, { stroke: { width: 2, color: [1, 0, 0, 1] } }),
        glyph(30, 10, 20, 20, { color: [0, 1, 0, 0.5], stroke: { width: 1.5, color: [0, 0, 1, 1] } }),
        glyph(50, 10, 20, 20, { color: [1, 1, 1, 0], stroke: { width: 3, color: [1, 0, 1, 1] } }),
        glyph(70, 10, 20, 20, { stroke: { width: 0.5, color: [1, 0, 0, 0] } }),
        glyph(90, 10, 20, 20),
        glyph(110, 10, 20, 20, { stroke: { width: 2048, color: [0.25, 0.5, 0.75, 1] } }),
      ],
    }],
  });
  const scene = b.buildJsScene();
  const result = runScene(kernel, scene);
  const { oracle } = assertKernelMatchesOracle(scene, result, 'stroke split');
  const glyphExpansions = oracle.expansions.slice(1).map((e) => e.length);
  assert.deepEqual(glyphExpansions, [2, 2, 1, 1, 1, 2], 'stroke split counts');
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// 5. Per-side border strip parity
// ---------------------------------------------------------------------------

abiV7Test('abi-v7: per-side border strips byte parity (bands, radii, transform, uniform/dashed identity)', () => {
  const kernel = abiV7Kernel();
  const build = (style, rect = [10, 10, 100, 60], transformSpec = null) => {
    const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
    const s = { ...style };
    let resolvedTransform = null;
    if (transformSpec) {
      const handle = b.addTransform(transformSpec);
      s.transformRef = handle;
      s.transformOrigin = transformSpec.origin;
      resolvedTransform = transformSpec.matrix.slice();
    }
    b.addElement({
      nodeId: 1,
      rect,
      style: s,
      ...(resolvedTransform ? { resolvedTransform } : {}),
    });
    return b.buildJsScene();
  };
  const cases = [
    {
      name: 'four sides',
      style: {
        bgColor: [0.1, 0.1, 0.1, 1],
        borderWidths: [2, 4, 6, 8],
        borderStyle: 'solid',
        borderColor: [0.9, 0.2, 0.1, 1],
        radius: [5, 5, 5, 5],
      },
    },
    {
      name: 'top only + radius',
      style: {
        bgColor: [0.2, 0.3, 0.4, 1],
        borderWidths: [3, 0, 0, 0],
        borderStyle: 'solid',
        borderColor: [1, 1, 0, 0.75],
        radius: [8, 2, 4, 6],
      },
    },
    {
      name: 'oversized bands',
      style: {
        bgColor: [0.1, 0.2, 0.3, 1],
        borderWidths: [80, 10, 5, 10],
        borderStyle: 'solid',
        borderColor: [0.9, 0.2, 0.1, 1],
      },
    },
    {
      name: 'uniform identity',
      style: {
        bgColor: [0.1, 0.2, 0.3, 1],
        borderWidths: [2, 2, 2, 2],
        borderStyle: 'solid',
        borderColor: [0.9, 0.2, 0.1, 1],
      },
    },
    {
      name: 'dashed identity',
      style: {
        bgColor: [0.1, 0.2, 0.3, 1],
        borderWidths: [2, 1, 0, 3],
        borderStyle: 'dashed',
        borderColor: [0.9, 0.2, 0.1, 1],
      },
    },
    {
      name: 'invisible border identity',
      style: {
        bgColor: [0.1, 0.2, 0.3, 1],
        borderWidths: [2, 1, 0, 3],
        borderStyle: 'solid',
        borderColor: [0.9, 0.2, 0.1, 0],
      },
    },
    {
      name: 'rotate + origin',
      style: {
        bgColor: [0.1, 0.2, 0.3, 1],
        borderWidths: [4, 0, 0, 0],
        borderStyle: 'solid',
        borderColor: [0.9, 0.2, 0.1, 1],
        radius: [6, 6, 6, 6],
      },
      transformSpec: {
        matrix: [0, 1, -1, 0, 0, 0],
        origin: { x: '50%', y: '50%' },
      },
    },
  ];
  for (const c of cases) {
    const scene = build(c.style, [10, 10, 100, 60], c.transformSpec ?? null);
    const result = runScene(kernel, scene);
    assertKernelMatchesOracle(scene, result, `per-side ${c.name}`);
    kernel.wasm.air_render_session_free(result.handle);
  }
});

// ---------------------------------------------------------------------------
// 6. Glyph text-gradient fill parity
// ---------------------------------------------------------------------------

abiV7Test('abi-v7: glyph text-gradient fill parity (linear/radial/repeating, grad table append)', () => {
  const kernel = abiV7Kernel();
  const cases = [
    {
      name: 'linear',
      textGradient: { kind: 'linear', angle: 90, stops: linearStops() },
      radial: false,
      repeating: false,
      angle: 90,
      frame: [0, 0, 200, 40],
      stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]],
    },
    {
      name: 'radial',
      textGradient: { kind: 'radial', stops: linearStops() },
      radial: true,
      repeating: false,
      angle: 0,
      frame: [0, 0, 200, 40],
      stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]],
    },
    {
      name: 'repeating',
      textGradient: {
        kind: 'linear',
        angle: 45,
        repeating: true,
        stops: [{ offset: 0, color: [1, 1, 1, 1] }, { offset: 0.5, color: [0, 0, 0, 1] }],
      },
      radial: false,
      repeating: true,
      angle: 45,
      frame: [0, 0, 200, 40],
      stops: [[0, [1, 1, 1, 1]], [0.5, [0, 0, 0, 1]]],
    },
    {
      name: 'three-stop gradient',
      textGradient: {
        kind: 'linear',
        angle: 30,
        stops: [
          { offset: 0, color: [1, 0, 0, 1] },
          { offset: 0.25, color: [0, 1, 0, 1] },
          { offset: 1, color: [0, 0, 1, 1] },
        ],
      },
      radial: false,
      repeating: false,
      angle: 30,
      frame: [0, 0, 200, 40],
      stops: [[0, [1, 0, 0, 1]], [0.25, [0, 1, 0, 1]], [1, [0, 0, 1, 1]]],
    },
  ];
  for (const c of cases) {
    const scene = textGradientScene({
      ...c,
      glyphs: [glyph(10, 0, 10, 20), glyph(60, 0, 10, 20)],
    }).buildJsScene();
    const result = runScene(kernel, scene);
    const { plan } = assertKernelMatchesOracle(scene, result, `text gradient ${c.name}`);
    // Both glyphs pack a gradient fill; the second glyph's identical stop
    // list reuses the first appended list (dedupe among appended lists).
    assert.equal(result.gradTable.stopCount, c.stops.length, `${c.name}: appended once`);
    const glyphRows = decodeItemRows(result.items).filter((row) => row.role === 3);
    assert.equal(glyphRows.length, 2);
    for (const row of glyphRows) {
      assert.notEqual(row.textMeta & 4, 0, `${c.name}: TEXT_GRADIENT meta bit`);
    }
    assert.equal(plan.items.length, 2, 'two glyph items');
    kernel.wasm.air_render_session_free(result.handle);
  }
});

abiV7Test('abi-v7: glyph text-gradient appends after plan stops and duplicates append at tail', () => {
  const kernel = abiV7Kernel();
  // Root with a legacy background gradient (2 plan stops: red -> blue) plus a
  // child element with background-clip:text whose text gradient duplicates the
  // same stops. The repack builder is seeded with the plan table and registers
  // no dedupe keys, so the glyph stops append at the tail (stopBase 2), not
  // alias into prefix.
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const gradHandle = b.addGradient({
    kind: 'linear',
    angle: 180,
    stops: [
      { offset: 0, color: [1, 0, 0, 1] },
      { offset: 1, color: [0, 0, 1, 1] },
    ],
  });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 200, 40],
    style: { gradRef: gradHandle },
  });
  const clipText = b.addElement({
    nodeId: 3,
    parent: root,
    rect: [0, 0, 200, 40],
    style: {
      backgroundClip: 'text',
      textGradient: { kind: 'linear', angle: 90, stops: linearStops() },
    },
  });
  const grad = b.addDescriptorRow(textGradientDescriptorRow({
    radial: false,
    repeating: false,
    angle: 90,
    frame: [0, 0, 200, 40],
    stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]],
  }));
  const paint = b.addDescriptorRow(textPaintDescriptorRow({ gradientRef: grad }));
  b.addText({
    nodeId: 2,
    parent: clipText,
    rect: [10, 0, 100, 20],
    textContent: 'A',
    style: { fontSize: 16, color: [0.2, 0.2, 0.2, 1] },
    textPaintRef: paint,
    runs: [{ text: 'A', rect: [10, 0, 100, 20], glyphs: [glyph(10, 0, 10, 20)] }],
  });
  const scene = b.buildJsScene();
  const result = runScene(kernel, scene);
  const { oracle } = assertKernelMatchesOracle(scene, result, 'plan-stop duplicate append');
  assert.equal(result.gradTable.stopCount, 4, '2 plan stops + 2 appended glyph stops');
  // stopBase = 2 in the gradient fill instance aRadius[0].
  const glyphInstance = oracle.buffer.subarray(
    (oracle.instanceCount - 1) * INSTANCE_STRIDE_FLOATS,
    oracle.instanceCount * INSTANCE_STRIDE_FLOATS,
  );
  assert.equal(glyphInstance[12], 2, 'glyph gradient stopBase after plan stops');
  assert.equal(glyphInstance[13], 2, 'glyph gradient stopCount');
  kernel.wasm.air_render_session_free(result.handle);
});

abiV7Test('abi-v7: glyph text-gradient composes with stroke split and halo', () => {
  const kernel = abiV7Kernel();
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const layers = f32Layers([{ x: 1, y: 1, blur: 2, color: [0, 0, 0, 1] }]);
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 200, 40],
    style: { backgroundClip: 'text', textGradient: { kind: 'linear', angle: 90, stops: linearStops() } },
  });
  const grad = b.addDescriptorRow(textGradientDescriptorRow({
    radial: false,
    repeating: false,
    angle: 90,
    frame: [0, 0, 200, 40],
    stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]],
  }));
  const paint = b.addDescriptorRow(textPaintDescriptorRow({ gradientRef: grad }));
  b.addText({
    nodeId: 2,
    parent: root,
    rect: [10, 0, 100, 20],
    textContent: 'AB',
    style: { fontSize: 16, color: [0.2, 0.2, 0.2, 1], textShadowRef: layers },
    textPaintRef: paint,
    runs: [{
      text: 'AB',
      rect: [10, 0, 100, 20],
      glyphs: [
        glyph(10, 0, 10, 20, { stroke: { width: 1.5, color: [0.5, 0.5, 0.5, 1] } }),
        glyph(30, 0, 10, 20),
      ],
    }],
  });
  const scene = b.buildJsScene();
  setStyleWord(scene, 0, 109, 1); // root element style row
  setStyleWord(scene, 3, 109, 1); // text style row (rows 1/2 are descriptor rows)
  const doc = baseDoc();
  doc.tables.shadows = [shadowRow(layers, { target: 2 })];
  const result = runScene(kernel, scene, doc);
  const { plan, oracle } = assertKernelMatchesOracle(scene, result, 'gradient+stroke+halo');
  // Halo copies carry no gradient/stroke bits; fill carries both.
  assert.equal(plan.items.length, 2, 'root has no box paint; 2 glyph items');
  assert.equal(oracle.expansions[0].length, 25, 'glyph 1: 24 halo taps + fill');
  assert.equal(oracle.expansions[1].length, 25, 'glyph 2: 24 halo taps + fill');
  kernel.wasm.air_render_session_free(result.handle);
});

// ---------------------------------------------------------------------------
// 7. Range invariants on a mixed scene + fail-closed clearing
// ---------------------------------------------------------------------------

abiV7Test('abi-v7: mixed scene ranges/batches/grad-table parity and fail-closed clearing', () => {
  const kernel = abiV7Kernel();
  const b = new SceneBuilder({ width: 400, height: 220, dpr: 1 });
  const layers = f32Layers([{ x: 1, y: 2, blur: 2, color: [0, 0, 0, 0.75] }]);
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 300, 120],
    style: {
      bgColor: [0.1, 0.1, 0.1, 1],
      borderWidths: [2, 1, 0, 3],
      borderStyle: 'solid',
      borderColor: [0.9, 0.2, 0.1, 1],
      textShadowRef: layers,
    },
  });
  // Child element owns the background-clip:text gradient (no bgColor) so the
  // glyphs inherit activeTextGradient without changing the root box item.
  const clipText = b.addElement({
    nodeId: 3,
    parent: root,
    rect: [10, 10, 120, 30],
    style: {
      backgroundClip: 'text',
      textGradient: { kind: 'linear', angle: 90, stops: linearStops() },
    },
  });
  const grad = b.addDescriptorRow(textGradientDescriptorRow({
    radial: false,
    repeating: false,
    angle: 90,
    frame: [10, 10, 120, 30],
    stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]],
  }));
  const paint = b.addDescriptorRow(textPaintDescriptorRow({ gradientRef: grad }));
  b.addText({
    nodeId: 2,
    parent: clipText,
    rect: [10, 10, 120, 30],
    textContent: 'Mix',
    style: { fontSize: 16, color: [0.2, 0.3, 0.4, 1], textShadowRef: layers },
    textPaintRef: paint,
    runs: [{
      text: 'Mix',
      rect: [10, 10, 120, 30],
      glyphs: [
        glyph(10, 10, 20, 20, { stroke: { width: 2, color: [1, 0, 0, 1] } }),
        glyph(35, 10, 20, 20, { color: [1, 1, 1, 0] }),
        glyph(60, 10, 20, 20),
      ],
    }],
  });
  const scene = b.buildJsScene();
  setStyleWord(scene, 0, 109, 1); // root element style row
  setStyleWord(scene, 1, 109, 1); // clip-text child element style row
  setStyleWord(scene, 4, 109, 1); // text style row (rows 2/3 are descriptor rows)
  const doc = baseDoc();
  doc.tables.shadows = [shadowRow(layers, { target: 2 })];
  const result = runScene(kernel, scene, doc);
  const { plan } = assertKernelMatchesOracle(scene, result, 'mixed scene');
  assert.ok(result.instanceCount > plan.items.length, 'expanded stream larger than item count');
  kernel.wasm.air_render_session_free(result.handle);

  // Fail-closed: a build failure clears ranges, instances, items and batches.
  const b2 = new SceneBuilder({ width: 200, height: 120, dpr: 1 });
  const bad = b2.addElement({ nodeId: 1, rect: [0, 0, 40, 40], style: { bgColor: [0.1, 0.1, 0.1, 1] } });
  const scene2 = b2.buildJsScene();
  const kernel2 = abiV7Kernel();
  const ok = runScene(kernel2, scene2);
  assert.equal(ok.status, STATUS_OK);
  assert.equal(ok.itemInstanceRangeCount, 1);
  assert.equal(ok.instanceCount, 1);
  // Stage a shadow ref against an empty shadows table -> feature 2.
  scene2.tables.styles[0 * 128 + 109] = 1;
  const bad2 = runKernelTables(kernel2, scene2.viewport, scene2.tables, {});
  assert.equal(bad2.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(bad2.itemInstanceRangeCount, 0, 'ranges cleared on fail');
  assert.equal(bad2.instanceCount, 0, 'instances cleared on fail');
  assert.equal(bad2.itemCount, 0, 'items cleared on fail');
  assert.equal(bad2.batchCount, 0, 'batches cleared on fail');
  kernel2.wasm.air_render_session_free(bad2.handle);
  void bad;
});
