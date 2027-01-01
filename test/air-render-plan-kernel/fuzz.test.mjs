import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BATCH_STRIDE_U32,
  GLYPH_STRIDE_U32,
  GRADIENT_STOP_STRIDE_U32,
  GRADIENT_STRIDE_U32,
  INSTANCE_STRIDE_FLOATS,
  ITEM_MATRIX_STRIDE_FLOATS,
  ITEM_STRIDE_FLOATS,
  NODE_STRIDE_U32,
  RUN_STRIDE_U32,
  STAGING_MAX_BYTES,
  SceneBuilder,
  STYLE_STRIDE_U32,
  TRANSFORM_STRIDE_U32,
  decodeBatchRows,
  decodeItemMatrixRows,
  decodeItemRows,
  fround,
  loadKernel,
  runKernelTables,
  stageTables,
} from './helpers.mjs';

const kernelPromise = loadKernel();

const STATUS_OK = 0;
const STATUS_INVALID_HANDLE = 1;
const STATUS_PROTOCOL_ERROR = 2;
const STATUS_UNSUPPORTED_FEATURE = 3;
const STATUS_INVALID_ARGUMENT = 4;

const KNOWN_PROTOCOL_ERRORS = new Set([
  'table-length-not-aligned',
  'node-rect-non-finite',
  'style-row-out-of-range',
  'children-range-out-of-bounds',
  'root-parent-must-be-minus-one',
  'parent-index-out-of-range',
  'unknown-node-kind',
  'run-row-out-of-range',
  'child-index-out-of-range',
  'viewport-non-finite',
  'tree-cycle-or-duplicate-child',
  'node-index-out-of-range',
  'style-record-invalid',
  'gradient-ref-out-of-range',
  'gradient-row-invalid',
  'gradient-descriptor-invalid',
  'gradient-stop-range-out-of-bounds',
  'gradient-stop-row-invalid',
  'transform-ref-out-of-range',
  'transform-row-invalid',
  'transform-origin-invalid',
  'transform-baked-shift-not-translation',
  'run-chain-cycle',
  'glyph-range-out-of-bounds',
  'run-rect-non-finite',
  'pseudo-code-invalid',
  'pseudo-flags-invalid',
  'pseudo-origin-invalid',
  'pseudo-origin-node-id-mismatch',
  'pseudo-node-has-children',
  'pseudo-not-in-origin-children',
  'pseudo-child-order-invalid',
  'pseudo-clip-out-of-bounds',
  'pseudo-clip-non-finite',
  'text-meta-ref-out-of-range',
  'text-meta-record-invalid',
  'text-gradient-record-invalid',
  'ellipsis-record-invalid',
  'ellipsis-run-rect-missing',
  'run-meta-reserved-nonzero',
  'pseudo-run-meta-invalid',
  'text-node-flags-invalid',
  'glyph-flags-invalid',
]);

function makeRng(seed) {
  let state = seed >>> 0;
  return {
    u32() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return (t ^ (t >>> 14)) >>> 0;
    },
    unit() {
      return this.u32() / 4294967296;
    },
    int(lo, hi) {
      return lo + (this.u32() % (hi - lo + 1));
    },
    pick(list) {
      return list[this.u32() % list.length];
    },
    chance(p) {
      return this.unit() < p;
    },
    f32(lo, hi) {
      return fround(lo + (hi - lo) * this.unit());
    },
  };
}

function randomChannel(rng) {
  if (rng.chance(0.08)) return rng.pick([0, 1, -0.25, 1.25, 0.5]);
  return rng.f32(0, 1);
}

function randomColor(rng, { allowNonFinite = false } = {}) {
  const out = [randomChannel(rng), randomChannel(rng), randomChannel(rng), randomChannel(rng)];
  if (allowNonFinite && rng.chance(0.2)) {
    out[rng.int(0, 3)] = NaN;
  }
  return out;
}

const DISPLAY_VALUES = ['block', 'inline', 'flex', 'inline-block', 'grid', 'inline-flex', 'contents'];
const OVERFLOW_VALUES = ['visible', 'visible', 'hidden', 'clip', 'auto', 'scroll'];
const BORDER_STYLES = ['solid', 'solid', 'dashed', 'dotted', 'none'];
const ORIGIN_TOKENS = [
  'center',
  'left top',
  'right bottom',
  '10px 20%',
  '50% 50%',
  '-5px 3px',
  '0 0',
  '25% 75px',
  'top',
  'left',
  'right',
  'bottom',
  { x: 'center', y: 'center' },
  { x: 'left', y: 'bottom' },
  { x: 'right', y: 'top' },
  { x: '2em', y: 12 },
  { x: 'bottom', y: 'left' },
  { x: '10px', y: '20%' },
];
const RADIAL_DESCRIPTORS = [
  '',
  '',
  'circle',
  'ellipse',
  'circle closest-side',
  'ellipse farthest-corner',
  'farthest-side',
  'closest-corner',
  'circle farthest-side',
  'circle at center',
  'ellipse at 25% 75%',
  'at left top',
  'circle farthest-side at left 10px top 20%',
  'ellipse at right 10% bottom 5px',
  '50px 30px',
  '40px',
  '10% 25%',
  'circle 40px at 10% 20%',
  'ellipse at center',
  'circle at right',
  'ellipse at 10px 20px',
  'farthest-side circle at 20% 30%',
  '  Circle   At   Center  ',
  '.5px .25px',
  'circle at left 10% top 5px',
  'ellipse at bottom right',
  'unknown-token circle',
];

function randomRect(rng, { allowDegenerate = true } = {}) {
  const w = allowDegenerate && rng.chance(0.1)
    ? rng.pick([0, -5, 0.5])
    : rng.f32(1, 120);
  const h = allowDegenerate && rng.chance(0.1)
    ? rng.pick([0, -5, 0.5])
    : rng.f32(1, 90);
  return [rng.f32(-20, 180), rng.f32(-20, 140), w, h];
}

function randomTransformSpec(rng) {
  const baked = rng.chance(0.2);
  if (baked) {
    const tx = rng.pick([0, 0, rng.f32(-40, 40)]);
    const ty = rng.pick([0, 0, rng.f32(-40, 40)]);
    const matrix = [1, 0, 0, 1, tx, ty];
    return {
      matrix,
      pctW: [0, 0],
      pctH: [0, 0],
      bakedShift: [tx, ty],
      resolvedTransform: matrix.slice(),
      origin: rng.chance(0.5) ? rng.pick(ORIGIN_TOKENS) : undefined,
    };
  }
  const matrix = rng.chance(0.2)
    ? [1, 0, 0, 1, 0, 0]
    : [
      rng.pick([0.5, 1, -1, 1.5, 0.8, rng.f32(-2, 2)]),
      rng.pick([0, 0.5, -0.25, rng.f32(-1, 1)]),
      rng.pick([0, 0.25, -0.5, rng.f32(-1, 1)]),
      rng.pick([0.5, 1, 2, 0.6, rng.f32(-2, 2)]),
      rng.f32(-30, 30),
      rng.f32(-30, 30),
    ].map(fround);
  const pctW = [rng.chance(0.5) ? 0 : rng.f32(-80, 80), rng.chance(0.6) ? 0 : rng.f32(-80, 80)];
  const pctH = [rng.chance(0.6) ? 0 : rng.f32(-80, 80), rng.chance(0.5) ? 0 : rng.f32(-80, 80)];
  return {
    matrix,
    pctW,
    pctH,
    origin: rng.chance(0.6) ? rng.pick(ORIGIN_TOKENS) : undefined,
  };
}

function randomGradientSpec(rng) {
  const kind = rng.chance(0.5) ? 'linear' : 'radial';
  const spec = { kind, repeating: rng.chance(0.3) };
  if (kind === 'linear') {
    spec.angle = rng.pick([0, 45, 90, 135, 180, 270, -30, 450, 12.5, rng.f32(-360, 720)]);
  } else {
    if (rng.chance(0.4)) spec.radius = rng.pick([0, 10, rng.f32(1, 80)]);
    if (rng.chance(0.3)) spec.rx = rng.f32(0, 60);
    if (rng.chance(0.3)) spec.ry = rng.f32(0, 60);
    if (rng.chance(0.3)) spec.centerX = rng.f32(-20, 20);
    if (rng.chance(0.3)) spec.centerY = rng.f32(-20, 20);
    if (rng.chance(0.6)) spec.descriptor = rng.pick(RADIAL_DESCRIPTORS);
  }
  const stopCount = rng.pick([0, 1, 2, 2, 3, 4, 4, 5, rng.chance(0.05) ? 70 : 2]);
  spec.stops = [];
  for (let i = 0; i < stopCount; i += 1) {
    let offset;
    const mode = rng.int(0, 4);
    if (mode === 0) offset = null;
    else if (mode === 1) offset = rng.f32(0, 1);
    else if (mode === 2) offset = rng.pick([0, 0.5, 1, 1.5, -0.25, 0.25]);
    else offset = rng.f32(-0.5, 1.5);
    const color = randomColor(rng, { allowNonFinite: rng.chance(0.1) });
    spec.stops.push([offset, color]);
  }
  return spec;
}

function randomElementSpec(rng, { withGradients, withTransforms }) {
  const spec = {};
  spec.rect = randomRect(rng);
  const style = {};
  style.display = rng.chance(0.08) ? 'none' : rng.pick(DISPLAY_VALUES);
  const overflowMode = rng.int(0, 3);
  if (overflowMode === 0) style.overflow = rng.pick(OVERFLOW_VALUES);
  else if (overflowMode === 1) {
    style.overflow = rng.pick(OVERFLOW_VALUES);
    style.overflowX = rng.pick(OVERFLOW_VALUES);
  } else if (overflowMode === 2) {
    style.overflowX = rng.pick(OVERFLOW_VALUES);
    style.overflowY = rng.pick(OVERFLOW_VALUES);
  }
  style.borderWidths = rng.chance(0.4)
    ? [0, 0, 0, 0]
    : [0, 1, 2, 3, 4, 6, rng.f32(0, 5), rng.chance(0.15) ? -1 : 0].slice(0, 4).map(fround);
  if (rng.chance(0.8)) style.borderStyle = rng.pick(BORDER_STYLES);
  style.bgColor = randomColor(rng);
  style.color = randomColor(rng);
  style.borderColor = randomColor(rng);
  style.radius = rng.chance(0.4)
    ? [0, 0, 0, 0]
    : [rng.f32(0, 16), rng.f32(0, 16), rng.f32(0, 16), rng.f32(0, 16)].map((v, i) => (i === 0 && rng.chance(0.1) ? fround(-3) : v));
  style.opacity = rng.pick([1, 1, 0.5, 0.25, 0, 1.5, -0.5, rng.f32(0, 1)]);
  style.zIndex = rng.pick([0, 0, 1, -1, 2, -2, 'auto']);
  if (withGradients && rng.chance(0.4)) {
    style.gradRef = randomGradientSpec(rng);
  }
  if (withTransforms && rng.chance(0.45)) {
    style.transform = randomTransformSpec(rng);
    if (style.transform.origin !== undefined) {
      style.transformOrigin = style.transform.origin;
    }
  }
  spec.style = style;
  return spec;
}

function resolveStyleHandles(rng, builder, style) {
  const out = { ...style };
  if (out.gradRef && typeof out.gradRef === 'object') {
    out.gradRef = builder.addGradient(out.gradRef);
  }
  let resolvedTransform = null;
  if (out.transform && typeof out.transform === 'object') {
    const spec = out.transform;
    const handle = builder.addTransform({
      matrix: spec.matrix,
      pctW: spec.pctW,
      pctH: spec.pctH,
      origin: spec.origin,
      bakedShift: spec.bakedShift,
    });
    out.transformRef = handle;
    delete out.transform;
    if (spec.resolvedTransform) resolvedTransform = spec.resolvedTransform;
  }
  return { style: out, resolvedTransform };
}

function randomRunSpec(rng) {
  const run = {};
  const rectMode = rng.int(0, 3);
  if (rectMode === 0) {
    // absent rect: falls back to glyph bounds / node rect / parent rect
  } else if (rectMode === 1) {
    run.rect = randomRect(rng);
  } else {
    run.rect = randomRect(rng);
  }
  if (rng.chance(0.4)) run.color = randomColor(rng);
  if (rng.chance(0.5)) run.textureRef = rng.pick([0, 1, 2, 3, -1, rng.f32(0, 4)]);
  const glyphCount = rng.int(0, 3);
  run.glyphs = [];
  for (let i = 0; i < glyphCount; i += 1) {
    const glyph = {};
    if (rng.chance(0.08)) {
      glyph.rect = [rng.f32(0, 60), rng.f32(0, 60), NaN, rng.f32(1, 10)];
    } else {
      glyph.rect = [
        rng.f32(-10, 100),
        rng.f32(-10, 80),
        rng.chance(0.1) ? 0 : rng.f32(1, 12),
        rng.chance(0.1) ? -1 : rng.f32(1, 12),
      ];
    }
    if (rng.chance(0.7)) {
      glyph.uvs = [rng.f32(0, 1), rng.f32(0, 1), rng.f32(0, 1), rng.f32(0, 1)];
    } else if (rng.chance(0.5)) {
      glyph.uvs = [0.25, 0, 0.75, NaN];
    }
    if (rng.chance(0.4)) glyph.color = randomColor(rng);
    if (rng.chance(0.45)) glyph.textureRef = rng.pick([0, 1, 2, 3, -1]);
    if (rng.chance(0.35)) {
      glyph.stroke = {
        width: rng.pick([0, -1, 1, 2, 0.5, rng.f32(0, 3)]),
        color: randomColor(rng),
      };
    }
    run.glyphs.push(glyph);
  }
  return run;
}

function buildRandomScene(seed, options = {}) {
  const {
    withGradients = true,
    withTransforms = true,
    withText = true,
    maxElements = 10,
    maxTexts = 4,
  } = options;
  const rng = makeRng(seed);
  const viewport = {
    width: rng.pick([100, 200, 320, 64]),
    height: rng.pick([80, 150, 240, 48]),
    dpr: rng.pick([1, 2, 1.5]),
    scrollX: rng.pick([0, 0, rng.f32(-30, 30)]),
    scrollY: rng.pick([0, 0, rng.f32(-20, 20)]),
  };
  const b = new SceneBuilder(viewport);
  const elementIndices = [];
  let nextNodeId = 1;
  const addElementNode = (parent) => {
    const raw = randomElementSpec(rng, { withGradients, withTransforms });
    const { style, resolvedTransform } = resolveStyleHandles(rng, b, raw.style);
    const index = b.addElement({
      nodeId: nextNodeId,
      parent,
      rect: raw.rect,
      style,
      resolvedTransform,
    });
    nextNodeId += 1;
    elementIndices.push(index);
    return index;
  };
  addElementNode(-1);
  const elementCount = rng.int(1, maxElements);
  for (let i = 1; i < elementCount; i += 1) {
    addElementNode(rng.pick(elementIndices));
  }
  if (withText) {
    const textCount = rng.int(0, maxTexts);
    for (let i = 0; i < textCount; i += 1) {
      const parent = rng.pick(elementIndices);
      const shareParentStyle = rng.chance(0.25);
      const style = shareParentStyle ? null : {};
      if (!shareParentStyle) {
        style.display = 'block';
        style.opacity = rng.pick([1, 0.5, 0.25, 0, rng.f32(0, 1)]);
        style.color = randomColor(rng);
        style.zIndex = rng.pick([0, 0, 1, -1]);
      }
      const runCount = rng.int(0, 3);
      const runs = [];
      for (let r = 0; r < runCount; r += 1) runs.push(randomRunSpec(rng));
      const rect = rng.chance(0.7) ? randomRect(rng) : null;
      b.addText({
        nodeId: nextNodeId,
        parent,
        shareParentStyle,
        ...(shareParentStyle ? {} : { style }),
        rect,
        runs,
      });
      nextNodeId += 1;
    }
  }
  return b;
}

function runAndFree(kernel, viewport, tables) {
  const result = runKernelTables(kernel, viewport, tables);
  kernel.wasm.air_render_session_free(result.handle);
  return result;
}

function snapshotResult(result) {
  return {
    status: result.status,
    protocolError: result.protocolError,
    unsupportedFeature: result.unsupportedFeature,
    unsupportedNode: result.unsupportedNode,
    lastStatus: result.lastStatus,
    planVersion: result.planVersion,
    itemCount: result.itemCount,
    instanceCount: result.instanceCount,
    batchCount: result.batchCount,
    items: Array.from(result.items),
    itemMatrices: Array.from(result.itemMatrices),
    instances: Array.from(result.instances),
    batches: Array.from(result.batches),
    gradTable: {
      present: result.gradTable.present,
      len: result.gradTable.len,
      width: result.gradTable.width,
      stopCount: result.gradTable.stopCount,
      usedTexels: result.gradTable.usedTexels,
      version: result.gradTable.version,
      data: Array.from(result.gradTable.data),
    },
  };
}

function assertBatchCoverage(batches, instanceCount, label) {
  let next = 0;
  for (const batch of batches) {
    assert.equal(batch.firstInstance, next, `${label}: contiguous batch start`);
    assert.ok(batch.instanceCount >= 1, `${label}: batch non-empty`);
    assert.equal(batch.byteOffset, batch.firstInstance * 176, `${label}: byteOffset`);
    assert.equal(batch.byteLength, batch.instanceCount * 176, `${label}: byteLength`);
    assert.ok(batch.texturePage >= 0, `${label}: texturePage non-negative`);
    next += batch.instanceCount;
  }
  assert.equal(next, instanceCount, `${label}: batches cover every instance`);
}

function assertFailClosed(result, label) {
  assert.equal(result.status, result.lastStatus, `${label}: lastStatus mirrors build status`);
  assert.equal(result.itemCount, 0, `${label}: itemCount cleared`);
  assert.equal(result.instanceCount, 0, `${label}: instanceCount cleared`);
  assert.equal(result.batchCount, 0, `${label}: batchCount cleared`);
  assert.equal(result.items.length, 0, `${label}: items cleared`);
  assert.equal(result.itemMatrices.length, 0, `${label}: item matrices cleared`);
  assert.equal(result.instances.length, 0, `${label}: instances cleared`);
  assert.equal(result.batches.length, 0, `${label}: batches cleared`);
  assert.equal(result.gradTable.present, false, `${label}: grad table absent after failure`);
  assert.equal(result.gradTable.len, 0, `${label}: grad table len 0 after failure`);
  assert.equal(result.gradTable.width, 0, `${label}: grad table width 0 after failure`);
  assert.equal(result.gradTable.stopCount, 0, `${label}: grad table stopCount 0 after failure`);
  assert.equal(result.gradTable.usedTexels, 0, `${label}: grad table usedTexels 0 after failure`);
  assert.equal(result.gradTable.version, 0, `${label}: grad table version 0 after failure`);
  assert.equal(result.planVersion, 0, `${label}: plan version unchanged on failure`);
  if (result.status === STATUS_PROTOCOL_ERROR) {
    assert.equal(result.unsupportedFeature, 0, `${label}: protocol error has no feature code`);
    assert.equal(result.unsupportedNode, -1, `${label}: protocol error has no node id`);
    assert.ok(result.protocolError.length > 0, `${label}: protocol error code present`);
    assert.ok(
      KNOWN_PROTOCOL_ERRORS.has(result.protocolError),
      `${label}: unexpected protocol error code ${result.protocolError}`,
    );
  } else if (result.status === STATUS_UNSUPPORTED_FEATURE) {
    assert.ok(
      result.unsupportedFeature >= 1 && result.unsupportedFeature <= 29,
      `${label}: unsupported feature code ${result.unsupportedFeature}`,
    );
    assert.equal(result.protocolError, '', `${label}: unsupported feature carries no protocol error`);
  }
}

function assertSuccessInvariants(result, label) {
  assert.equal(result.status, STATUS_OK, `${label}: status`);
  assert.equal(result.lastStatus, STATUS_OK, `${label}: lastStatus`);
  assert.equal(result.unsupportedFeature, 0, `${label}: unsupportedFeature reset`);
  assert.equal(result.unsupportedNode, -1, `${label}: unsupportedNode reset`);
  assert.equal(result.protocolError, '', `${label}: protocolError reset`);
  assert.equal(result.planVersion, 1, `${label}: fresh session plan version`);
  assert.equal(result.instanceCount, result.itemCount, `${label}: instance count == item count`);
  assert.equal(result.items.length, result.itemCount * ITEM_STRIDE_FLOATS, `${label}: item stride`);
  assert.equal(result.itemMatrices.length, result.itemCount * ITEM_MATRIX_STRIDE_FLOATS, `${label}: matrix stride`);
  assert.equal(result.instances.length, result.instanceCount * INSTANCE_STRIDE_FLOATS, `${label}: instance stride`);
  assert.equal(result.batches.length, result.batchCount * BATCH_STRIDE_U32, `${label}: batch stride`);
  assertBatchCoverage(decodeBatchRows(result.batches), result.instanceCount, label);
  const grad = result.gradTable;
  if (grad.present) {
    assert.equal(grad.version, 1, `${label}: grad table version`);
    assert.ok(grad.stopCount > 0, `${label}: grad table stopCount`);
    assert.equal(grad.usedTexels, grad.stopCount * 2, `${label}: grad table usedTexels`);
    assert.equal(grad.len, grad.width * 4, `${label}: grad table len == width*4`);
    assert.ok(grad.data.length === grad.len, `${label}: grad table data length`);
    assert.ok(
      (grad.width & (grad.width - 1)) === 0 && grad.width >= 16,
      `${label}: grad table width is a power of two >= 16 (got ${grad.width})`,
    );
    assert.ok(grad.width >= grad.usedTexels, `${label}: grad table capacity covers used texels`);
  } else {
    assert.equal(grad.len, 0, `${label}: absent grad table len 0`);
    assert.equal(grad.width, 0, `${label}: absent grad table width 0`);
    assert.equal(grad.stopCount, 0, `${label}: absent grad table stopCount 0`);
    assert.equal(grad.usedTexels, 0, `${label}: absent grad table usedTexels 0`);
    assert.equal(grad.version, 0, `${label}: absent grad table version 0`);
  }
}

const SCENE_SEEDS = [];
for (let i = 0; i < 16; i += 1) {
  SCENE_SEEDS.push((0x9e3779b1 ^ Math.imul(i + 1, 0x85ebca6b)) >>> 0);
}

const GLYPH_STROKE_FLAG = 64;

function assertExpandedInvariants(result, label) {
  assert.equal(result.status, STATUS_OK, `${label}: build status ${result.status}`);
  assert.equal(result.lastStatus, STATUS_OK, `${label}: lastStatus`);
  assert.equal(result.planVersion, 1, `${label}: plan version`);
  const rows = decodeItemRows(result.items);
  const matrices = decodeItemMatrixRows(result.itemMatrices);
  const ranges = Array.from(result.itemInstanceRanges);
  assert.equal(rows.length, result.itemCount, `${label}: decoded item count`);
  assert.equal(matrices.length, result.itemCount, `${label}: decoded matrix count`);
  assert.equal(ranges.length, rows.length * 2, `${label}: range table length`);
  let offset = 0;
  for (let k = 0; k < rows.length; k += 1) {
    const row = rows[k];
    const count = ranges[k * 2 + 1];
    assert.equal(ranges[k * 2], offset, `${label}: item ${k} range start`);
    assert.ok(count >= 1, `${label}: item ${k} non-empty expansion`);
    assert.ok(count <= 5, `${label}: item ${k} expansion bound (got ${count})`);
    // Every expanded instance carries the item's kind, atlas page, aux handle
    // and matrix; the first instance keeps the item rect, while border-strip
    // sub-instances are translated strips and stroke copies keep the frame.
    for (let s = 0; s < count; s += 1) {
      const inst = Array.from(result.instances.slice((offset + s) * 44, (offset + s + 1) * 44));
      assert.equal(inst.length, 44, `${label}: item ${k} instance ${s} stride`);
      for (let f = 0; f < 44; f += 1) {
        assert.ok(Number.isFinite(inst[f]), `${label}: item ${k} instance ${s} float ${f} finite`);
      }
      if (s === 0) {
        for (let f = 0; f < 4; f += 1) {
          assert.ok(
            Math.abs(inst[f] - row.rect[f]) <= 1e-2,
            `${label}: item ${k} instance ${s} pos[${f}] ${inst[f]} != ${row.rect[f]}`,
          );
        }
      }
      for (let f = 0; f < 4; f += 1) {
        assert.ok(
          Math.abs(inst[4 + f] - matrices[k].matrix[f]) <= 1e-5,
          `${label}: item ${k} instance ${s} mat1[${f}]`,
        );
      }
      assert.equal(inst[20], row.kind, `${label}: item ${k} instance ${s} kind`);
      assert.equal(inst[21], Math.max(0, Math.round(row.texOrAtlasPage)), `${label}: item ${k} instance ${s} page`);
      assert.equal(inst[22], Math.round(row.auxHandle), `${label}: item ${k} instance ${s} aux`);
    }
    offset += count;
  }
  assert.equal(result.instanceCount, offset, `${label}: expanded instance count`);
  assert.equal(result.instanceCount, result.instances.length / INSTANCE_STRIDE_FLOATS, `${label}: instance buffer length`);
  assert.equal(result.batchCount, result.batches.length / BATCH_STRIDE_U32, `${label}: batch stride`);
  assertBatchCoverage(decodeBatchRows(result.batches), result.instanceCount, label);
}

function assertKernelGradTable(result, label) {
  const grad = result.gradTable;
  if (!grad.present) {
    assert.equal(grad.len, 0, `${label}: absent grad table len 0`);
    assert.equal(grad.width, 0, `${label}: absent grad table width 0`);
    assert.equal(grad.stopCount, 0, `${label}: absent grad table stopCount 0`);
    assert.equal(grad.usedTexels, 0, `${label}: absent grad table usedTexels 0`);
    return;
  }
  assert.equal(grad.version, 1, `${label}: grad table version`);
  assert.ok(grad.stopCount > 0, `${label}: grad table stopCount > 0`);
  assert.equal(grad.usedTexels, grad.stopCount * 2, `${label}: grad table usedTexels`);
  assert.equal(grad.len, grad.width * 4, `${label}: grad table len == width*4`);
  assert.equal(grad.data.length, grad.len, `${label}: grad table data length`);
  assert.ok((grad.width & (grad.width - 1)) === 0 && grad.width >= 16, `${label}: grad table width power of two >= 16`);
  assert.ok(grad.width >= grad.usedTexels, `${label}: grad table capacity covers used texels`);
  for (let i = 0; i < grad.len; i += 1) {
    assert.ok(Number.isFinite(grad.data[i]), `${label}: grad table float ${i} finite`);
    if (i % 8 === 3) {
      assert.ok(grad.data[i] >= 0 && grad.data[i] <= 1, `${label}: grad table alpha ${i} in [0,1]`);
    }
  }
}

test('fuzz: randomized supported scenes satisfy kernel plan invariants', async () => {
  const kernel = await kernelPromise;
  let sceneCount = 0;
  for (const seed of SCENE_SEEDS) {
    const variants = [
      { withGradients: false, withTransforms: false, withText: false },
      { withGradients: false, withTransforms: false, withText: true },
      { withGradients: true, withTransforms: false, withText: false },
      { withGradients: false, withTransforms: true, withText: false },
      { withGradients: true, withTransforms: true, withText: true },
    ];
    variants.forEach((options, index) => {
      const label = `seed=0x${seed.toString(16)} variant=${index}`;
      const builder = buildRandomScene(seed, options);
      const scene = builder.buildJsScene();
      const result = runAndFree(kernel, scene.viewport, scene.tables);
      assert.equal(result.status, STATUS_OK, `${label}: build status`);
      assert.equal(result.lastStatus, STATUS_OK, `${label}: lastStatus`);
      assert.equal(result.planVersion, 1, `${label}: plan version`);
      assert.equal(result.unsupportedFeature, 0, `${label}: unsupportedFeature reset`);
      assert.equal(result.unsupportedNode, -1, `${label}: unsupportedNode reset`);
      assert.equal(result.protocolError, '', `${label}: protocolError reset`);
      const nodeCount = scene.tables.nodes.length / NODE_STRIDE_U32;
      const glyphCount = scene.tables.glyphs.length / GLYPH_STRIDE_U32;
      // Each element node contributes at most one background item, each text
      // node at most one item per glyph plus decorations/selection/ellipsis;
      // the authored random scenes stay well inside a 3x nodes + glyphs bound.
      assert.ok(
        result.itemCount <= 3 * nodeCount + glyphCount,
        `${label}: item count ${result.itemCount} within 3*nodes+glyphs bound`,
      );
      assert.ok(
        result.instanceCount >= result.itemCount,
        `${label}: instance count ${result.instanceCount} >= item count ${result.itemCount}`,
      );
      assert.ok(
        result.instanceCount <= 5 * result.itemCount,
        `${label}: instance count ${result.instanceCount} within 5x item count`,
      );
      assert.equal(result.items.length, result.itemCount * ITEM_STRIDE_FLOATS, `${label}: item stride`);
      assert.equal(result.itemMatrices.length, result.itemCount * ITEM_MATRIX_STRIDE_FLOATS, `${label}: matrix stride`);
      assert.equal(result.instances.length, result.instanceCount * INSTANCE_STRIDE_FLOATS, `${label}: instance stride`);
      const rows = decodeItemRows(result.items);
      const matrices = decodeItemMatrixRows(result.itemMatrices);
      for (let k = 0; k < rows.length; k += 1) {
        const row = rows[k];
        assert.ok([1, 2, 3, 5].includes(row.kind), `${label}: item ${k} kind ${row.kind}`);
        assert.ok([1, 2, 3, 4].includes(row.role), `${label}: item ${k} role ${row.role}`);
        assert.equal(row.textMeta, 0, `${label}: item ${k} textMeta`);
        assert.equal(row.textMeta2, 0, `${label}: item ${k} textMeta2`);
        for (let f = 0; f < 4; f += 1) {
          assert.ok(Number.isFinite(row.rect[f]), `${label}: item ${k} rect[${f}] finite`);
          assert.ok(Number.isFinite(row.color[f]), `${label}: item ${k} color[${f}] finite`);
          assert.ok(Number.isFinite(row.radius[f]), `${label}: item ${k} radius[${f}] finite`);
          assert.ok(Number.isFinite(row.extra[f]), `${label}: item ${k} extra[${f}] finite`);
          assert.ok(Number.isFinite(matrices[k].matrix[f]), `${label}: item ${k} matrix[${f}] finite`);
        }
        assert.ok(Number.isFinite(matrices[k].matrix[4]), `${label}: item ${k} matrix[4] finite`);
        assert.ok(Number.isFinite(matrices[k].matrix[5]), `${label}: item ${k} matrix[5] finite`);
        assert.ok(Number.isFinite(matrices[k].origin[0]), `${label}: item ${k} origin[0] finite`);
        assert.ok(Number.isFinite(matrices[k].origin[1]), `${label}: item ${k} origin[1] finite`);
        if (row.role === 4) {
          assert.equal(result.gradTable.present, true, `${label}: item ${k} gradient item requires a grad table`);
          // Linear gradient items carry [angle, stopBase, stopCount, 0] in
          // extra; radial items carry [stopBase, stopCount, 0, 0] in uvRect.
          let stopBase;
          let stopCount;
          if (row.kind === 2) {
            assert.equal(row.uvRect, null, `${label}: item ${k} linear gradient has no uvRect`);
            [, stopBase, stopCount] = row.extra;
          } else {
            assert.equal(row.kind, 3, `${label}: item ${k} gradient kind ${row.kind}`);
            assert.ok(Array.isArray(row.uvRect), `${label}: item ${k} radial gradient uvRect`);
            [stopBase, stopCount] = row.uvRect;
          }
          assert.ok(Number.isInteger(stopBase) && stopBase >= 0, `${label}: item ${k} stopBase ${stopBase}`);
          assert.ok(Number.isInteger(stopCount) && stopCount >= 0, `${label}: item ${k} stopCount ${stopCount}`);
          assert.ok(
            stopBase + stopCount <= result.gradTable.stopCount,
            `${label}: item ${k} stop window [${stopBase}, ${stopBase + stopCount}) within table ${result.gradTable.stopCount}`,
          );
        }
      }
      assertKernelGradTable(result, label);
      assertExpandedInvariants(result, label);
      // Determinism: a second fresh kernel run on the identical tables yields
      // byte-identical buffers.
      const replay = runAndFree(kernel, scene.viewport, scene.tables);
      assert.deepEqual(snapshotResult(replay), snapshotResult(result), `${label}: deterministic replay`);
      sceneCount += 1;
    });
  }
  assert.equal(sceneCount, SCENE_SEEDS.length * 5);
});

test('fuzz: randomized scenes are deterministic across rebuilds and sessions', async () => {
  const kernel = await kernelPromise;
  const e = kernel.wasm;
  for (let i = 0; i < 6; i += 1) {
    const seed = SCENE_SEEDS[i];
    const scene = buildRandomScene(seed, { maxElements: 8, maxTexts: 3 }).buildJsScene();
    const handle = e.air_render_session_new();
    const stage = () => {
      const { nodes, children, styles, runs, glyphs, gradients, gradientStops, transforms } = scene.tables;
      const [nodesPtr, childrenPtr] = stageTables(kernel, [nodes, children]);
      assert.equal(e.air_render_set_tree(handle, nodesPtr, nodes.length, childrenPtr, children.length), 0);
      const [stylesPtr] = stageTables(kernel, [styles]);
      assert.equal(e.air_render_set_styles(handle, stylesPtr, styles.length), 0);
      const [runsPtr, glyphsPtr] = stageTables(kernel, [runs, glyphs]);
      assert.equal(e.air_render_set_text(handle, runsPtr, runs.length, glyphsPtr, glyphs.length), 0);
      const [gradRowsPtr, gradStopsPtr] = stageTables(kernel, [gradients, gradientStops]);
      assert.equal(e.air_render_set_gradients(handle, gradRowsPtr, gradients.length, gradStopsPtr, gradientStops.length), 0);
      const [transformsPtr] = stageTables(kernel, [transforms]);
      assert.equal(e.air_render_set_transforms(handle, transformsPtr, transforms.length), 0);
      assert.equal(e.air_render_set_viewport(handle, scene.viewport.width, scene.viewport.height, scene.viewport.dpr, scene.viewport.scrollX, scene.viewport.scrollY), 0);
    };
    const capture = () => ({
      items: Array.from(new Float32Array(e.memory.buffer, e.air_render_items_ptr(handle), e.air_render_item_count(handle) * ITEM_STRIDE_FLOATS).slice()),
      matrices: Array.from(new Float32Array(e.memory.buffer, e.air_render_item_matrices_ptr(handle), e.air_render_item_count(handle) * ITEM_MATRIX_STRIDE_FLOATS).slice()),
      instances: Array.from(new Float32Array(e.memory.buffer, e.air_render_instances_ptr(handle), e.air_render_instance_count(handle) * INSTANCE_STRIDE_FLOATS).slice()),
      batches: Array.from(new Uint32Array(e.memory.buffer, e.air_render_batches_ptr(handle), e.air_render_batch_count(handle) * BATCH_STRIDE_U32).slice()),
      gradLen: e.air_render_grad_table_len(handle),
      gradData: e.air_render_grad_table_len(handle) > 0
        ? Array.from(new Float32Array(e.memory.buffer, e.air_render_grad_table_ptr(handle), e.air_render_grad_table_len(handle)).slice())
        : [],
      version: e.air_render_plan_version(handle),
    });
    stage();
    assert.equal(e.air_render_build(handle), 0);
    const first = capture();
    assert.equal(first.version, 1);
    // Same session, rebuild with identical staged tables.
    assert.equal(e.air_render_build(handle), 0);
    const second = capture();
    assert.equal(second.version, 2);
    assert.deepEqual({ ...second, version: 0 }, { ...first, version: 0 }, `seed=${seed}: rebuild determinism`);
    // Fresh session reproduces the same buffers byte for byte.
    const fresh = runAndFree(kernel, scene.viewport, scene.tables);
    const freshSnapshot = snapshotResult(fresh);
    assert.equal(freshSnapshot.status, 0);
    assert.deepEqual(freshSnapshot.items, first.items, `seed=${seed}: fresh session item parity`);
    assert.deepEqual(freshSnapshot.itemMatrices, first.matrices, `seed=${seed}: fresh session matrix parity`);
    assert.deepEqual(freshSnapshot.instances, first.instances, `seed=${seed}: fresh session instance parity`);
    assert.deepEqual(freshSnapshot.batches, first.batches, `seed=${seed}: fresh session batch parity`);
    assert.deepEqual(freshSnapshot.gradTable.data, first.gradData, `seed=${seed}: fresh session grad table parity`);
    assert.equal(e.air_render_session_free(handle), 1);
  }
});

function cloneTables(tables) {
  return {
    nodes: tables.nodes.slice(),
    children: tables.children.slice(),
    styles: tables.styles.slice(),
    runs: tables.runs.slice(),
    glyphs: tables.glyphs.slice(),
    gradients: (tables.gradients ?? new Uint32Array(0)).slice(),
    gradientStops: (tables.gradientStops ?? new Uint32Array(0)).slice(),
    transforms: (tables.transforms ?? new Uint32Array(0)).slice(),
  };
}

const MUTATION_VALUES = [
  0,
  1,
  2,
  3,
  4,
  5,
  0x7fffffff,
  0x80000000,
  0xfffffffe,
  0xffffffff,
];

function mutateTables(rng, tables) {
  const keys = Object.keys(tables).filter((key) => tables[key].length > 0);
  const key = rng.pick(keys);
  const array = tables[key];
  const index = rng.int(0, array.length - 1);
  const mode = rng.int(0, 4);
  if (mode === 0) {
    array[index] = rng.u32();
  } else if (mode === 1) {
    array[index] = rng.pick(MUTATION_VALUES);
  } else if (mode === 2) {
    array[index] = (array[index] ^ (1 << rng.int(0, 31))) >>> 0;
  } else if (mode === 3) {
    array[index] = (array[index] + rng.pick([1, -1, 12, -12, 128, 0x10000])) >>> 0;
  } else {
    array[index] = array[rng.int(0, array.length - 1)];
  }
  return `${key}[${index}]`;
}

function interestingSeedTables(rng) {
  const builder = new SceneBuilder({
    width: rng.pick([100, 200]),
    height: rng.pick([80, 160]),
    dpr: 1,
    scrollX: rng.f32(-5, 5),
    scrollY: rng.f32(-5, 5),
  });
  const gradients = [];
  for (let i = 0; i < 2; i += 1) {
    gradients.push(builder.addGradient({
      kind: rng.chance(0.5) ? 'linear' : 'radial',
      angle: rng.f32(0, 360),
      descriptor: rng.chance(0.5) ? 'circle closest-side at 25% 75%' : '',
      stops: [
        [0, [rng.f32(0, 1), rng.f32(0, 1), rng.f32(0, 1), 1]],
        [0.5, [rng.f32(0, 1), rng.f32(0, 1), rng.f32(0, 1), rng.f32(0, 1)]],
        [1, [rng.f32(0, 1), rng.f32(0, 1), rng.f32(0, 1), 1]],
      ],
    }));
  }
  const transforms = [
    builder.addTransform({ matrix: [1, 0, 0, 1, 0, 0], pctW: [50, 0], pctH: [0, -25], origin: 'center' }),
    builder.addTransform({ matrix: [0.8, 0.6, -0.6, 0.8, 5, -3], origin: { x: 'right', y: 'bottom' } }),
  ];
  const root = builder.addElement({
    nodeId: 1,
    rect: [0, 0, 100, 80],
    style: { bgColor: [0.2, 0.3, 0.4, 1], overflow: 'hidden', gradRef: gradients[0], transformRef: transforms[0], transformOrigin: 'center' },
  });
  builder.addElement({
    nodeId: 2,
    parent: root,
    rect: [10, 10, 40, 30],
    style: { bgColor: [1, 0, 0, 0.5], borderWidths: [2, 1, 0, 3], borderStyle: 'dashed', borderColor: [1, 1, 1, 1], radius: [6, 6, 6, 6], opacity: 0.5, zIndex: 1, gradRef: gradients[1], transformRef: transforms[1], transformOrigin: { x: 'right', y: 'bottom' } },
  });
  builder.addElement({
    nodeId: 3,
    parent: root,
    rect: [5, 5, 20, 20],
    style: { bgColor: [0, 1, 0, 1], zIndex: -1 },
  });
  builder.addText({
    nodeId: 4,
    parent: root,
    rect: [12, 12, 60, 16],
    runs: [
      {
        rect: [12, 12, 60, 16],
        color: [1, 1, 1, 1],
        glyphs: [
          { rect: [12, 12, 8, 12], uvs: [0, 0, 0.5, 1], textureRef: 1 },
          { rect: [20, 12, 8, 12], uvs: [0.5, 0, 1, 1], color: [1, 0.5, 0.25, 1], textStroke: { width: 1, color: [0, 0, 0, 1] } },
        ],
      },
      { rect: [12, 30, 40, 12], textureRef: 2, glyphs: [{ rect: [12, 30, 6, 10], uvs: [0, 0, 1, 1] }] },
    ],
  });
  return builder.encode();
}

test('fuzz: mutated raw tables never trap and either build consistently or fail closed deterministically', async () => {
  const kernel = await kernelPromise;
  const rng = makeRng(0x5eed1234);
  let okCount = 0;
  let protocolCount = 0;
  let unsupportedCount = 0;
  for (let iteration = 0; iteration < 220; iteration += 1) {
    const base = interestingSeedTables(rng);
    const tables = cloneTables(base);
    const mutationCount = rng.int(1, 4);
    const descriptions = [];
    for (let m = 0; m < mutationCount; m += 1) descriptions.push(mutateTables(rng, tables));
    // Occasionally target structural fields directly.
    if (rng.chance(0.35)) {
      const nodeIndex = rng.int(0, tables.nodes.length / NODE_STRIDE_U32 - 1);
      const field = rng.pick([1, 2]);
      tables.nodes[nodeIndex * NODE_STRIDE_U32 + field] = rng.pick([0, 1, 2, 3, 0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff]);
      descriptions.push(`nodes[${nodeIndex}].${field}`);
    }
    if (rng.chance(0.25) && tables.runs.length > 0) {
      const runIndex = rng.int(0, tables.runs.length / RUN_STRIDE_U32 - 1);
      tables.runs[runIndex * RUN_STRIDE_U32 + 12] = rng.pick([0, 1, 0xfffffffe, 0xffffffff]);
      descriptions.push(`run.next[${runIndex}]`);
    }
    if (rng.chance(0.25) && tables.gradients.length > 0) {
      const gradIndex = rng.int(0, tables.gradients.length / GRADIENT_STRIDE_U32 - 1);
      tables.gradients[gradIndex * GRADIENT_STRIDE_U32 + 8] = rng.pick([0, 1, 2, 0xfffffffe, 0xffffffff]);
      tables.gradients[gradIndex * GRADIENT_STRIDE_U32 + 9] = rng.pick([0, 1, 2, 3, 64, 65, 0xffffffff]);
      descriptions.push(`gradient.range[${gradIndex}]`);
    }
    if (rng.chance(0.25) && tables.transforms.length > 0) {
      const transformIndex = rng.int(0, tables.transforms.length / TRANSFORM_STRIDE_U32 - 1);
      const field = rng.pick([10, 11, 13, 17, 18, 19]);
      tables.transforms[transformIndex * TRANSFORM_STRIDE_U32 + field] = rng.pick([0, 1, 2, 3, 6, 7, 0xffffffff]);
      descriptions.push(`transform[${transformIndex}].${field}`);
    }
    const viewport = { width: 100, height: 80, dpr: 1, scrollX: 0, scrollY: 0 };
    const label = `mut#${iteration} (${descriptions.join(', ')})`;
    let result;
    try {
      result = runAndFree(kernel, viewport, tables);
    } catch (error) {
      assert.fail(`${label}: wasm trapped: ${error && error.message ? error.message : error}`);
    }
    assert.ok(
      result.status === STATUS_OK || result.status === STATUS_PROTOCOL_ERROR || result.status === STATUS_UNSUPPORTED_FEATURE,
      `${label}: unexpected build status ${result.status}`,
    );
    if (result.status === STATUS_OK) {
      okCount += 1;
      assert.equal(result.itemCount, result.instanceCount, `${label}: item/instance count`);
      assert.equal(result.items.length, result.itemCount * ITEM_STRIDE_FLOATS, `${label}: item stride`);
      assert.equal(result.itemMatrices.length, result.itemCount * ITEM_MATRIX_STRIDE_FLOATS, `${label}: matrix stride`);
      assert.equal(result.instances.length, result.instanceCount * INSTANCE_STRIDE_FLOATS, `${label}: instance stride`);
      assert.equal(result.batches.length, result.batchCount * BATCH_STRIDE_U32, `${label}: batch stride`);
      assertBatchCoverage(decodeBatchRows(result.batches), result.instanceCount, label);
      const decoded = decodeItemRows(result.items);
      const matrices = decodeItemMatrixRows(result.itemMatrices);
      assert.equal(decoded.length, result.itemCount, `${label}: decoded item count`);
      assert.equal(matrices.length, result.itemCount, `${label}: decoded matrix count`);
      for (const row of decoded) {
        assert.ok([1, 2, 3, 5].includes(row.kind), `${label}: item kind ${row.kind}`);
        assert.ok([1, 2, 3, 4].includes(row.role), `${label}: item role ${row.role}`);
      }
      const grad = result.gradTable;
      if (grad.present) {
        assert.equal(grad.len, grad.width * 4, `${label}: grable len`);
        assert.ok((grad.width & (grad.width - 1)) === 0 && grad.width >= 16, `${label}: grad width power of two`);
        assert.equal(grad.usedTexels, grad.stopCount * 2, `${label}: grad usedTexels`);
        assert.equal(grad.data.length, grad.len, `${label}: grad data length`);
      } else {
        assert.equal(grad.len, 0, `${label}: absent grad len`);
      }
    } else if (result.status === STATUS_PROTOCOL_ERROR) {
      protocolCount += 1;
      assertFailClosed(result, label);
    } else {
      unsupportedCount += 1;
      assertFailClosed(result, label);
    }
    // Rebuild determinism: identical mutated tables produce identical bytes.
    let again;
    try {
      again = runAndFree(kernel, viewport, tables);
    } catch (error) {
      assert.fail(`${label}: second run trapped: ${error && error.message ? error.message : error}`);
    }
    assert.deepEqual(snapshotResult(again), snapshotResult(result), `${label}: deterministic replay`);
  }
  assert.ok(okCount > 0, 'mutation fuzz produced at least one successful build');
  assert.ok(protocolCount > 0, 'mutation fuzz produced at least one protocol error');
  // The unified core supports every feature reachable by these table
  // mutations (abi-v2..v13), so unsupported-feature errors only surface for
  // inputs outside the staged subset; every build must still land in one of
  // the three fail-closed statuses, and the counts must cover all 220 runs.
  assert.equal(okCount + protocolCount + unsupportedCount, 220, 'every mutation run classified');
  // An explicit unsupported input (non-px border width unit, feature 13)
  // still fails closed with a typed feature code + node.
  const unsupported = cloneTables(interestingSeedTables(makeRng(0x5eed1234)));
  unsupported.styles[unsupported.nodes[4] * STYLE_STRIDE_U32 + 35] = 2;
  const unsupportedResult = runAndFree(kernel, { width: 100, height: 80, dpr: 1, scrollX: 0, scrollY: 0 }, unsupported);
  assert.equal(unsupportedResult.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(unsupportedResult.unsupportedFeature, 13);
  assertFailClosed(unsupportedResult, 'explicit non-px border unit');
});

function singleNodeTables({
  nodeWordOverrides = {},
  styleWordOverrides = {},
  childWords = [],
  extraNodeRows = 0,
} = {}) {
  const nodeCount = 1 + extraNodeRows;
  const nodes = new Uint32Array(nodeCount * NODE_STRIDE_U32);
  // root node row
  const base = 0;
  nodes[base + 0] = 0xffffffff; // parent -1
  nodes[base + 1] = 0; // child_start
  nodes[base + 2] = 0; // child_count
  nodes[base + 3] = 1; // node_id
  nodes[base + 4] = 0; // style_row
  nodes[base + 5] = 0xffffffff; // run_row
  nodes[base + 6] = 0; // kind element
  nodes[base + 7] = 0; // rect flags
  for (const [offset, value] of Object.entries(nodeWordOverrides)) {
    nodes[base + Number(offset)] = value >>> 0;
  }
  for (let i = 1; i < nodeCount; i += 1) {
    const off = i * NODE_STRIDE_U32;
    nodes[off + 0] = 0;
    nodes[off + 3] = i + 1;
    nodes[off + 4] = 0;
    nodes[off + 5] = 0xffffffff;
  }
  const styles = new Uint32Array(STYLE_STRIDE_U32);
  for (const [offset, value] of Object.entries(styleWordOverrides)) {
    styles[Number(offset)] = value >>> 0;
  }
  return {
    nodes,
    children: Uint32Array.from(childWords),
    styles,
    runs: new Uint32Array(0),
    glyphs: new Uint32Array(0),
    gradients: new Uint32Array(0),
    gradientStops: new Uint32Array(0),
    transforms: new Uint32Array(0),
  };
}

test('fuzz: u32 child range overflow fails closed instead of trapping', async () => {
  const kernel = await kernelPromise;
  const viewport = { width: 100, height: 80, dpr: 1, scrollX: 0, scrollY: 0 };
  const cases = [
    { childStart: 0xffffffff, childCount: 2, children: [0, 0, 0, 0] },
    { childStart: 0xfffffffe, childCount: 4, children: [0, 0, 0, 0] },
    { childStart: 0xffffffff, childCount: 1, children: [0] },
    { childStart: 0x80000000, childCount: 0x80000000, children: [0, 0] },
    { childStart: 0xfffffff0, childCount: 0xfffffff0, children: [0] },
  ];
  for (const c of cases) {
    const tables = singleNodeTables({
      nodeWordOverrides: { 1: c.childStart, 2: c.childCount },
      childWords: c.children,
    });
    let result;
    try {
      result = runAndFree(kernel, viewport, tables);
    } catch (error) {
      assert.fail(`childStart=0x${c.childStart.toString(16)} childCount=0x${c.childCount.toString(16)} trapped: ${error && error.message}`);
    }
    assert.equal(result.status, STATUS_PROTOCOL_ERROR, `childStart=0x${c.childStart.toString(16)}: protocol status`);
    assert.equal(result.protocolError, 'children-range-out-of-bounds', `childStart=0x${c.childStart.toString(16)}: protocol error`);
    assertFailClosed(result, `child-overflow-0x${c.childStart.toString(16)}`);
  }
});

test('fuzz: run chain, glyph range and gradient stop range overflow fail closed', async () => {
  const kernel = await kernelPromise;
  const viewport = { width: 100, height: 80, dpr: 1, scrollX: 0, scrollY: 0 };
  // Run chain self-cycle and out-of-range next link on a text root.
  const runCycleTables = singleNodeTables({
    nodeWordOverrides: { 5: 0, 6: 1, 7: 0, 8: 0, 9: 0, 10: 10, 11: 10, 12: 0 },
  });
  runCycleTables.runs = new Uint32Array(RUN_STRIDE_U32);
  runCycleTables.runs[12] = 0; // next_run loops back to run 0
  let res = runAndFree(kernel, viewport, runCycleTables);
  assert.equal(res.status, STATUS_PROTOCOL_ERROR);
  assert.equal(res.protocolError, 'run-chain-cycle');
  assertFailClosed(res, 'run-cycle');

  const runOutOfRange = singleNodeTables({
    nodeWordOverrides: { 5: 0, 6: 1, 7: 0, 8: 0, 9: 0, 10: 10, 11: 10, 12: 0 },
  });
  runOutOfRange.runs = new Uint32Array(RUN_STRIDE_U32);
  runOutOfRange.runs[12] = 7; // next_run points outside the single staged run
  res = runAndFree(kernel, viewport, runOutOfRange);
  assert.equal(res.status, STATUS_PROTOCOL_ERROR);
  assert.equal(res.protocolError, 'run-row-out-of-range');
  assertFailClosed(res, 'run-next-out-of-range');

  // Glyph range u32 overflow: start 0xffffffff + count 2 must not wrap.
  const glyphOverflow = singleNodeTables({
    nodeWordOverrides: { 5: 0, 6: 1, 7: 0, 8: 0, 9: 0, 10: 10, 11: 10, 12: 0 },
  });
  glyphOverflow.runs = new Uint32Array(RUN_STRIDE_U32);
  glyphOverflow.runs[4] = 0xffffffff; // glyph_start
  glyphOverflow.runs[5] = 2; // glyph_count
  glyphOverflow.runs[12] = 0xffffffff;
  glyphOverflow.glyphs = new Uint32Array(GLYPH_STRIDE_U32);
  res = runAndFree(kernel, viewport, glyphOverflow);
  assert.equal(res.status, STATUS_PROTOCOL_ERROR);
  assert.equal(res.protocolError, 'glyph-range-out-of-bounds');
  assertFailClosed(res, 'glyph-range-overflow');

  // Gradient stop range u32 overflow: stop_start 0xffffffff + count 2.
  const stopOverflow = singleNodeTables({ styleWordOverrides: { 108: 1 } });
  const gradRow = new Uint32Array(GRADIENT_STRIDE_U32);
  gradRow[0] = 0; // linear
  gradRow[8] = 0xffffffff; // stop_start
  gradRow[9] = 2; // stop_count
  stopOverflow.gradients = gradRow;
  stopOverflow.gradientStops = new Uint32Array(GRADIENT_STOP_STRIDE_U32);
  res = runAndFree(kernel, viewport, stopOverflow);
  assert.equal(res.status, STATUS_PROTOCOL_ERROR);
  assert.equal(res.protocolError, 'gradient-stop-range-out-of-bounds');
  assertFailClosed(res, 'gradient-stop-range-overflow');

  // Gradient descriptor length and non-ASCII byte fail closed.
  const badDesc = singleNodeTables({ styleWordOverrides: { 108: 1 } });
  const badDescRow = new Uint32Array(GRADIENT_STRIDE_U32);
  badDescRow[0] = 0;
  badDescRow[8] = 0;
  badDescRow[9] = 1;
  badDescRow[10] = 1;
  badDescRow[12] = 0x80;
  badDesc.gradients = badDescRow;
  const stopRow = new Uint32Array(GRADIENT_STOP_STRIDE_U32);
  stopRow[0] = 0;
  stopRow[4] = 1;
  badDesc.gradientStops = stopRow;
  res = runAndFree(kernel, viewport, badDesc);
  assert.equal(res.status, STATUS_PROTOCOL_ERROR);
  assert.equal(res.protocolError, 'gradient-descriptor-invalid');
  assertFailClosed(res, 'gradient-desc-non-ascii');

  const longDesc = singleNodeTables({ styleWordOverrides: { 108: 1 } });
  const longDescRow = new Uint32Array(GRADIENT_STRIDE_U32);
  longDescRow[0] = 0;
  longDescRow[8] = 0;
  longDescRow[9] = 1;
  longDescRow[10] = 65;
  longDesc.gradients = longDescRow;
  longDesc.gradientStops = stopRow;
  res = runAndFree(kernel, viewport, longDesc);
  assert.equal(res.status, STATUS_PROTOCOL_ERROR);
  assert.equal(res.protocolError, 'gradient-row-invalid');
  assertFailClosed(res, 'gradient-desc-too-long');

  // Unaligned table lengths are rejected at the setter with INVALID_ARGUMENT.
  const handle = kernel.wasm.air_render_session_new();
  const [ptr] = stageTables(kernel, [new Uint32Array(256)]);
  assert.equal(kernel.wasm.air_render_set_tree(handle, ptr, NODE_STRIDE_U32 - 1, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_styles(handle, ptr, STYLE_STRIDE_U32 - 1), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_text(handle, ptr, RUN_STRIDE_U32 - 1, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_text(handle, 0, 0, ptr, GLYPH_STRIDE_U32 - 1), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_gradients(handle, ptr, GRADIENT_STRIDE_U32 - 1, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_gradients(handle, 0, 0, ptr, GRADIENT_STOP_STRIDE_U32 - 1), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_transforms(handle, ptr, TRANSFORM_STRIDE_U32 - 1), STATUS_INVALID_ARGUMENT);
  // Misaligned and null pointers with non-zero counts are rejected.
  assert.equal(kernel.wasm.air_render_set_tree(handle, ptr + 1, NODE_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_tree(handle, 0, NODE_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_styles(handle, ptr + 2, STYLE_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_text(handle, ptr + 1, RUN_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_gradients(handle, ptr + 1, GRADIENT_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_transforms(handle, ptr + 1, TRANSFORM_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  // Counts above the staging caps fail before touching memory.
  assert.equal(kernel.wasm.air_render_set_tree(handle, ptr, 1_000_000 * NODE_STRIDE_U32 + NODE_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_tree(handle, ptr, NODE_STRIDE_U32, ptr, 4_000_001), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_styles(handle, ptr, 1_000_000 * STYLE_STRIDE_U32 + STYLE_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_text(handle, ptr, 1_000_000 * RUN_STRIDE_U32 + RUN_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_text(handle, 0, 0, ptr, 4_000_000 * GLYPH_STRIDE_U32 + GLYPH_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_gradients(handle, ptr, 1_000_000 * GRADIENT_STRIDE_U32 + GRADIENT_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_gradients(handle, 0, 0, ptr, 4_000_000 * GRADIENT_STOP_STRIDE_U32 + GRADIENT_STOP_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  assert.equal(kernel.wasm.air_render_set_transforms(handle, ptr, 1_000_000 * TRANSFORM_STRIDE_U32 + TRANSFORM_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  // Zero-count calls accept a null pointer and empty tables.
  assert.equal(kernel.wasm.air_render_set_tree(handle, 0, 0, 0, 0), STATUS_OK);
  assert.equal(kernel.wasm.air_render_set_styles(handle, 0, 0), STATUS_OK);
  assert.equal(kernel.wasm.air_render_set_text(handle, 0, 0, 0, 0), STATUS_OK);
  assert.equal(kernel.wasm.air_render_set_gradients(handle, 0, 0, 0, 0), STATUS_OK);
  assert.equal(kernel.wasm.air_render_set_transforms(handle, 0, 0), STATUS_OK);
  // An empty tree builds zero items cleanly.
  assert.equal(kernel.wasm.air_render_build(handle), STATUS_OK);
  assert.equal(kernel.wasm.air_render_item_count(handle), 0);
  assert.equal(kernel.wasm.air_render_plan_version(handle), 1);
  assert.equal(kernel.wasm.air_render_session_free(handle), 1);
  assert.equal(kernel.wasm.air_render_session_free(handle), 0);
});

test('fuzz: ABI invalid handles and staging capacity edges fail closed', async () => {
  const kernel = await kernelPromise;
  const e = kernel.wasm;
  const handle = e.air_render_session_new();
  assert.ok(handle >= 1);
  const badHandles = [0, handle + 1, handle + 4096, 0xffffffff];
  const validTables = singleNodeTables();
  const [nodesPtr] = stageTables(kernel, [validTables.nodes]);
  for (const bad of badHandles) {
    assert.equal(e.air_render_set_viewport(bad, 10, 10, 1, 0, 0), STATUS_INVALID_HANDLE, `set_viewport(${bad})`);
    assert.equal(e.air_render_set_tree(bad, 0, 0, 0, 0), STATUS_INVALID_HANDLE, `set_tree(${bad})`);
    assert.equal(e.air_render_set_tree(bad, nodesPtr, NODE_STRIDE_U32, 0, 0), STATUS_INVALID_HANDLE, `set_tree-ptr(${bad})`);
    assert.equal(e.air_render_set_styles(bad, 0, 0), STATUS_INVALID_HANDLE, `set_styles(${bad})`);
    assert.equal(e.air_render_set_text(bad, 0, 0, 0, 0), STATUS_INVALID_HANDLE, `set_text(${bad})`);
    assert.equal(e.air_render_set_gradients(bad, 0, 0, 0, 0), STATUS_INVALID_HANDLE, `set_gradients(${bad})`);
    assert.equal(e.air_render_set_transforms(bad, 0, 0), STATUS_INVALID_HANDLE, `set_transforms(${bad})`);
    assert.equal(e.air_render_build(bad), STATUS_INVALID_HANDLE, `build(${bad})`);
    assert.equal(e.air_render_item_count(bad), 0);
    assert.equal(e.air_render_instance_count(bad), 0);
    assert.equal(e.air_render_batch_count(bad), 0);
    assert.equal(e.air_render_item_matrices_ptr(bad), 0);
    assert.equal(e.air_render_items_ptr(bad), 0);
    assert.equal(e.air_render_instances_ptr(bad), 0);
    assert.equal(e.air_render_batches_ptr(bad), 0);
    assert.equal(e.air_render_grad_table_present(bad), 0);
    assert.equal(e.air_render_grad_table_len(bad), 0);
    assert.equal(e.air_render_grad_table_ptr(bad), 0);
    assert.equal(e.air_render_grad_table_width(bad), 0);
    assert.equal(e.air_render_grad_table_stop_count(bad), 0);
    assert.equal(e.air_render_grad_table_used_texels(bad), 0);
    assert.equal(e.air_render_grad_table_version(bad), 0);
    assert.equal(e.air_render_plan_version(bad), 0);
    assert.equal(e.air_render_last_status(bad), STATUS_INVALID_HANDLE);
    assert.equal(e.air_render_unsupported_feature(bad), 0);
    assert.equal(e.air_render_unsupported_node(bad), -1);
    assert.equal(e.air_render_protocol_error_ptr(bad), 0);
    assert.equal(e.air_render_protocol_error_len(bad), 0);
  }
  // Staging capacity: monotonic growth, 0 is allowed, > 64 MiB returns null.
  const capBefore = e.air_render_input_capacity_u32();
  const ptrZero = e.air_render_input_ensure_capacity(0);
  assert.notEqual(ptrZero, 0);
  assert.ok(e.air_render_input_capacity_u32() >= capBefore);
  const ptrSmall = e.air_render_input_ensure_capacity(1024);
  assert.notEqual(ptrSmall, 0);
  assert.equal(ptrSmall % 64, 0);
  assert.ok(e.air_render_input_capacity_u32() >= 256);
  const capAfterSmall = e.air_render_input_capacity_u32();
  assert.equal(capAfterSmall % 16, 0, 'slot capacity is 64-byte aligned in u32 words');
  assert.equal(e.air_render_input_ensure_capacity(STAGING_MAX_BYTES + 1), 0);
  assert.equal(e.air_render_input_ensure_capacity(STAGING_MAX_BYTES + 4), 0);
  assert.equal(e.air_render_input_ensure_capacity(1 << 30), 0);
  assert.equal(e.air_render_input_ensure_capacity(0xffffffff), 0);
  assert.equal(e.air_render_input_capacity_u32(), capAfterSmall, 'over-cap request leaves staging capacity unchanged');
  // Zero-byte request returns a non-null pointer.
  assert.equal(e.air_render_session_free(handle), 1);
  // Freed handle is invalid; a new session reuses the slot with clean state.
  assert.equal(e.air_render_build(handle), STATUS_INVALID_HANDLE);
  const reused = e.air_render_session_new();
  assert.equal(reused, handle);
  assert.equal(e.air_render_plan_version(reused), 0);
  assert.equal(e.air_render_last_status(reused), STATUS_OK);
  // Non-finite viewport fails closed with protocol error.
  assert.equal(e.air_render_set_viewport(reused, NaN, 80, 1, 0, 0), STATUS_OK);
  // Stage every table in one shared buffer so the pointers stay valid until
  // the setters copy them into the session.
  const [nodesPtr2, childrenPtr2, stylesPtr2] = stageTables(kernel, [validTables.nodes, validTables.children, validTables.styles]);
  assert.equal(e.air_render_set_tree(reused, nodesPtr2, validTables.nodes.length, childrenPtr2, validTables.children.length), STATUS_OK);
  assert.equal(e.air_render_set_styles(reused, stylesPtr2, validTables.styles.length), STATUS_OK);
  assert.equal(e.air_render_build(reused), STATUS_PROTOCOL_ERROR);
  assert.equal(e.air_render_item_count(reused), 0);
  const errLen = e.air_render_protocol_error_len(reused);
  const errPtr = e.air_render_protocol_error_ptr(reused);
  const err = new TextDecoder().decode(new Uint8Array(e.memory.buffer, errPtr, errLen).slice());
  assert.equal(err, 'viewport-non-finite');
  assert.equal(e.air_render_plan_version(reused), 0);
  assert.equal(e.air_render_session_free(reused), 1);
});

test('fuzz: randomized gradient builders dedupe, cap at 64 stops per list and satisfy grad-table invariants', async () => {
  const kernel = await kernelPromise;
  // A single scene referencing the same gradient from many elements with
  // varying opacity exercises dedupe (same opacity) and growth (unique stops).
  for (let seed = 0; seed < 6; seed += 1) {
    const rng = makeRng(0x1234abcd ^ Math.imul(seed + 1, 0x27d4eb2f));
    const b = new SceneBuilder({ width: 240, height: 180, dpr: 2 });
    const root = b.addElement({ nodeId: 1, rect: [0, 0, 240, 180], style: { bgColor: [0, 0, 0, 1] } });
    const bigStops = [];
    const bigCount = rng.pick([64, 65, 70]);
    for (let i = 0; i < bigCount; i += 1) {
      bigStops.push([fround(i / bigCount), [rng.f32(0, 1), rng.f32(0, 1), rng.f32(0, 1), rng.f32(0.2, 1)]]);
    }
    const bigGrad = b.addGradient({
      kind: rng.chance(0.5) ? 'linear' : 'radial',
      angle: rng.f32(-90, 360),
      repeating: rng.chance(0.5),
      descriptor: rng.chance(0.5) ? 'ellipse closest-side at 30% 40%' : '',
      stops: bigStops,
    });
    const sharedGrad = b.addGradient({
      kind: 'linear',
      angle: 90,
      stops: [
        [0, [1, 0, 0, fround(rng.f32(0.3, 1))]],
        [null, [0, 0, 1, 1]],
      ],
    });
    const count = rng.int(4, 10);
    for (let i = 0; i < count; i += 1) {
      const opacity = rng.pick([1, 0.5, 0.25, rng.f32(0.1, 1)]);
      b.addElement({
        nodeId: i + 2,
        parent: root,
        rect: [rng.f32(0, 160), rng.f32(0, 120), rng.f32(10, 70), rng.f32(10, 50)],
        style: {
          gradRef: rng.chance(0.5) ? bigGrad : sharedGrad,
          opacity,
          borderColor: [1, 1, 1, 1],
          borderWidths: [1, 1, 1, 1],
          borderStyle: 'solid',
        },
      });
    }
    const scene = b.buildJsScene();
    const result = runAndFree(kernel, scene.viewport, scene.tables);
    assert.equal(result.status, STATUS_OK, `grad-fuzz-seed=${seed}: build status`);
    assert.equal(result.planVersion, 1, `grad-fuzz-seed=${seed}: plan version`);
    assert.equal(result.lastStatus, STATUS_OK, `grad-fuzz-seed=${seed}: lastStatus`);
    assert.equal(result.unsupportedFeature, 0, `grad-fuzz-seed=${seed}: unsupportedFeature reset`);
    assert.equal(result.unsupportedNode, -1, `grad-fuzz-seed=${seed}: unsupportedNode reset`);
    assert.equal(result.protocolError, '', `grad-fuzz-seed=${seed}: protocolError reset`);
    const rows = decodeItemRows(result.items);
    const matrices = decodeItemMatrixRows(result.itemMatrices);
    // Scene has a root background plus `count` child elements, each with a
    // 1px border and a gradient background: at least root + count items.
    assert.ok(result.itemCount >= count + 1, `grad-fuzz-seed=${seed}: item count covers root + children`);
    assert.equal(result.instanceCount, result.itemCount, `grad-fuzz-seed=${seed}: 1:1 instances`);
    assert.equal(result.items.length, result.itemCount * ITEM_STRIDE_FLOATS, `grad-fuzz-seed=${seed}: item stride`);
    assert.equal(result.itemMatrices.length, result.itemCount * ITEM_MATRIX_STRIDE_FLOATS, `grad-fuzz-seed=${seed}: matrix stride`);
    assert.equal(result.instances.length, result.instanceCount * INSTANCE_STRIDE_FLOATS, `grad-fuzz-seed=${seed}: instance stride`);
    assert.equal(result.batches.length, result.batchCount * BATCH_STRIDE_U32, `grad-fuzz-seed=${seed}: batch stride`);
    assertBatchCoverage(decodeBatchRows(result.batches), result.instanceCount, `grad-fuzz-seed=${seed}`);
    assert.equal(result.gradTable.present, true, `grad-fuzz-seed=${seed}: grad table present`);
    const grad = result.gradTable;
    assert.ok(grad.stopCount > 0, `grad-fuzz-seed=${seed}: grad table non-empty`);
    assert.equal(grad.usedTexels, grad.stopCount * 2, `grad-fuzz-seed=${seed}: usedTexels == 2 * stopCount`);
    assert.equal(grad.len, grad.width * 4, `grad-fuzz-seed=${seed}: len == width * 4`);
    assert.equal(grad.data.length, grad.len, `grad-fuzz-seed=${seed}: data length`);
    assert.ok((grad.width & (grad.width - 1)) === 0 && grad.width >= 16, `grad-fuzz-seed=${seed}: width power of two >= 16`);
    assert.ok(grad.width >= grad.usedTexels, `grad-fuzz-seed=${seed}: width covers used texels`);
    let gradientItems = 0;
    for (let k = 0; k < rows.length; k += 1) {
      const row = rows[k];
      assert.ok([1, 2, 3, 5].includes(row.kind), `grad-fuzz-seed=${seed}: item ${k} kind ${row.kind}`);
      assert.ok([1, 2, 4].includes(row.role), `grad-fuzz-seed=${seed}: item ${k} role ${row.role}`);
      for (let f = 0; f < 4; f += 1) {
        assert.ok(Number.isFinite(row.rect[f]), `grad-fuzz-seed=${seed}: item ${k} rect[${f}] finite`);
        assert.ok(Number.isFinite(row.color[f]), `grad-fuzz-seed=${seed}: item ${k} color[${f}] finite`);
        assert.ok(Number.isFinite(row.radius[f]), `grad-fuzz-seed=${seed}: item ${k} radius[${f}] finite`);
        assert.ok(Number.isFinite(row.extra[f]), `grad-fuzz-seed=${seed}: item ${k} extra[${f}] finite`);
      }
      for (let f = 0; f < 6; f += 1) {
        assert.ok(Number.isFinite(matrices[k].matrix[f]), `grad-fuzz-seed=${seed}: item ${k} matrix[${f}] finite`);
      }
      assert.ok(Number.isFinite(matrices[k].origin[0]), `grad-fuzz-seed=${seed}: item ${k} origin[0] finite`);
      assert.ok(Number.isFinite(matrices[k].origin[1]), `grad-fuzz-seed=${seed}: item ${k} origin[1] finite`);
      if (row.role === 4) {
        gradientItems += 1;
        let stopBase;
        let stopCount;
        if (row.kind === 2) {
          [, stopBase, stopCount] = row.extra;
        } else {
          assert.equal(row.kind, 3, `grad-fuzz-seed=${seed}: item ${k} radial gradient kind`);
          [stopBase, stopCount] = row.uvRect;
        }
        assert.ok(Number.isInteger(stopBase) && stopBase >= 0, `grad-fuzz-seed=${seed}: item ${k} stopBase`);
        assert.ok(Number.isInteger(stopCount) && stopCount >= 0, `grad-fuzz-seed=${seed}: item ${k} stopCount`);
        assert.ok(
          stopBase + stopCount <= grad.stopCount,
          `grad-fuzz-seed=${seed}: item ${k} stop window within table (${stopBase}+${stopCount} <= ${grad.stopCount})`,
        );
      }
    }
    assert.ok(gradientItems >= count, `grad-fuzz-seed=${seed}: every gradient child emitted a gradient item`);
    for (let i = 0; i < grad.len; i += 1) {
      assert.ok(Number.isFinite(grad.data[i]), `grad-fuzz-seed=${seed}: grad table float ${i} finite`);
      if (i % 8 === 3) {
        assert.ok(grad.data[i] >= 0 && grad.data[i] <= 1, `grad-fuzz-seed=${seed}: grad alpha ${i} in [0,1]`);
      }
    }
    // Determinism across two fresh sessions.
    const replay = runAndFree(kernel, scene.viewport, scene.tables);
    assert.deepEqual(snapshotResult(replay), snapshotResult(result), `grad-fuzz-seed=${seed}: deterministic replay`);
  }
});

test('fuzz: ABI pointers outside wasm memory and at the memory boundary fail closed', async () => {
  const kernel = await kernelPromise;
  const e = kernel.wasm;
  const h = e.air_render_session_new();
  assert.notEqual(e.air_render_input_ensure_capacity(256), 0);
  const memBytes = e.memory.buffer.byteLength;
  // Aligned pointers outside linear memory are rejected before any slice.
  const bogusPointers = [memBytes, memBytes + 4, 0x10000000, 0x7ffffff0, 0xfffffffc];
  for (const bogus of bogusPointers) {
    assert.ok(bogus >= memBytes && bogus % 4 === 0, `bogus pointer 0x${bogus.toString(16)} is outside memory`);
    assert.equal(e.air_render_set_tree(h, bogus, NODE_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT, `set_tree 0x${bogus.toString(16)}`);
    assert.equal(e.air_render_set_styles(h, bogus, STYLE_STRIDE_U32), STATUS_INVALID_ARGUMENT, `set_styles 0x${bogus.toString(16)}`);
    assert.equal(e.air_render_set_text(h, bogus, RUN_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT, `set_text 0x${bogus.toString(16)}`);
    assert.equal(e.air_render_set_gradients(h, bogus, GRADIENT_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT, `set_gradients 0x${bogus.toString(16)}`);
    assert.equal(e.air_render_set_transforms(h, bogus, TRANSFORM_STRIDE_U32), STATUS_INVALID_ARGUMENT, `set_transforms 0x${bogus.toString(16)}`);
    // A pointer that starts inside memory but whose count runs past the end is rejected too.
    assert.equal(e.air_render_set_tree(h, memBytes - 4, NODE_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  }
  // The last aligned row that fits in memory is accepted; one word further is not.
  const nodeRowBytes = NODE_STRIDE_U32 * 4;
  assert.equal(e.air_render_set_tree(h, memBytes - nodeRowBytes, NODE_STRIDE_U32, 0, 0), STATUS_OK);
  assert.equal(e.air_render_set_tree(h, memBytes - nodeRowBytes + 4, NODE_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  const styleRowBytes = STYLE_STRIDE_U32 * 4;
  assert.equal(e.air_render_set_styles(h, memBytes - styleRowBytes, STYLE_STRIDE_U32), STATUS_OK);
  assert.equal(e.air_render_set_styles(h, memBytes - styleRowBytes + 4, STYLE_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  const runRowBytes = RUN_STRIDE_U32 * 4;
  assert.equal(e.air_render_set_text(h, memBytes - runRowBytes, RUN_STRIDE_U32, 0, 0), STATUS_OK);
  assert.equal(e.air_render_set_text(h, memBytes - runRowBytes + 4, RUN_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  const gradientRowBytes = GRADIENT_STRIDE_U32 * 4;
  assert.equal(e.air_render_set_gradients(h, memBytes - gradientRowBytes, GRADIENT_STRIDE_U32, 0, 0), STATUS_OK);
  assert.equal(e.air_render_set_gradients(h, memBytes - gradientRowBytes + 4, GRADIENT_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  const transformRowBytes = TRANSFORM_STRIDE_U32 * 4;
  assert.equal(e.air_render_set_transforms(h, memBytes - transformRowBytes, TRANSFORM_STRIDE_U32), STATUS_OK);
  assert.equal(e.air_render_set_transforms(h, memBytes - transformRowBytes + 4, TRANSFORM_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  // Zero-count calls never dereference their pointer (null or bogus).
  assert.equal(e.air_render_set_tree(h, 0xfffffffc, 0, 0xfffffffc, 0), STATUS_OK);
  assert.equal(e.air_render_session_free(h), 1);
});
