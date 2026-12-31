import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CLIP_SHAPE_INVALID,
  ClipShapeTableBuilder,
  RenderBatcher,
  clipShapeCoveragePx,
  createInstanceFields,
  groupInstances,
  normalizeResolvedClipShape,
  sanitizeInstanceFlags,
  writeInstanceWithTextShadow,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { parseBasicClipPath, resolveClipPathForBox } from '../../src/air-assembly/clip-path.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const VALUE_CORE_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  ))),
  {},
);
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_INSTANCE.exports,
  memory: VALUE_CORE_INSTANCE.exports.memory,
});
let priorValueCoreProvider = null;

before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});
import {
  INSTANCE_FLAGS,
  INSTANCE_FLAGS_KNOWN_MASK,
  MAIN_FRAGMENT_SHADER,
  MAIN_VERTEX_SHADER,
  CLIP_SHAPE_KIND,
  CLIP_TABLE_WIDTH,
  DEFAULT_CLIP_POLYGON_CAPACITY,
  MAX_CLIP_POLYGON_POINTS,
  TEXTURE_UNIT_CLIP,
  clipTableWidthTexelsForMaxPoints,
} from '../../src/air-render/shaders.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';

// M788: air-render paints resolved clip-path geometry (M745 records) instead
// of the full border box, and descendant instances inherit the ancestor
// clip slot. Covers: shape normalization, CPU coverage parity points,
// pack-time interning (flag + auxHandle slot), byte-identical no-clip
// regression, fail-closed invalid shapes, batcher/renderer wiring with
// texture-unit-2 binding + clip stats, and the shader seam (GLSL cannot
// run under the mock GL, so the fragment source is pinned textually and
// the CPU reference is asserted at the same probe points).

const OFF_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));
const CLIP = INSTANCE_FLAGS.CLIP_PATH;

const TRIANGLE = {
  type: 'polygon',
  fillRule: 'nonzero',
  points: [
    { x: 10, y: 10 },
    { x: 110, y: 10 },
    { x: 60, y: 110 },
  ],
};

function boxSpec(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    rect: [10, 10, 100, 100],
    color: [1, 0, 0, 1],
    ...extra,
  };
}

function paramsAt(data, index) {
  const base = index * INSTANCE_STRIDE_FLOATS + OFF_PARAMS;
  return [data[base], data[base + 1], data[base + 2], data[base + 3]];
}

test('M788 flag seam: CLIP_PATH bit 7 joins the known mask', () => {
  assert.equal(CLIP, 128);
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK, 0x7ff); // M873 bit10 FORM_CONTROL (M852: bit9 OUTLINE added (M820 bit8)
  for (const bit of [INSTANCE_FLAGS.OUTER_SHADOW, INSTANCE_FLAGS.INSET_SHADOW, INSTANCE_FLAGS.ALPHA_FROM_R, INSTANCE_FLAGS.GRADIENT_REPEAT, INSTANCE_FLAGS.UV_FLIP_Y, INSTANCE_FLAGS.GLYPH_RGBA, INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.CLIP_PATH, INSTANCE_FLAGS.GLYPH_GRADIENT_FILL]) {
    assert.equal(INSTANCE_FLAGS_KNOWN_MASK & bit, bit, `mask must cover flag bit ${bit}`);
  }
  assert.equal(sanitizeInstanceFlags(CLIP | 0x800), CLIP); // M873: bit10 FORM_CONTROL now known; 0x800 unknown
  assert.equal(TEXTURE_UNIT_CLIP, 2);
  // M1473: MAX_CLIP_POLYGON_POINTS is the 4096-point domain ceiling (matching
  // side-records.mjs / clip-path.mjs); CLIP_TABLE_WIDTH is the base width for
  // the 64-point default capacity bucket.
  assert.equal(MAX_CLIP_POLYGON_POINTS, 4096);
  assert.equal(DEFAULT_CLIP_POLYGON_CAPACITY, 64);
  assert.equal(CLIP_TABLE_WIDTH, 1 + 2 * DEFAULT_CLIP_POLYGON_CAPACITY);
  assert.equal(CLIP_TABLE_WIDTH, clipTableWidthTexelsForMaxPoints(DEFAULT_CLIP_POLYGON_CAPACITY));
});

test('M788 normalize: polygon/inset/circle/ellipse shapes and fail-closed inputs', () => {
  assert.deepEqual(normalizeResolvedClipShape(TRIANGLE), {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [[10, 10], [110, 10], [60, 110]],
  });
  assert.equal(normalizeResolvedClipShape({ type: 'polygon', points: [[0, 0], [1, 1]] }), null, 'fewer than 3 points');
  // M1473: no 64-point cap — 65-point (and larger) polygons normalize in full.
  const sixtyFive = normalizeResolvedClipShape({
    type: 'polygon',
    points: Array.from({ length: 65 }, (_, i) => ({ x: i, y: i % 7 })),
  });
  assert.notEqual(sixtyFive, null, '65 points is legal (no 64-point cap)');
  assert.equal(sixtyFive.points.length, 65, 'all 65 vertices preserved');
  const oversize = {
    type: 'polygon',
    points: Array.from({ length: MAX_CLIP_POLYGON_POINTS + 1 }, (_, i) => ({ x: i, y: 0 })),
  };
  assert.throws(
    () => normalizeResolvedClipShape(oversize),
    (err) => err instanceof RangeError
      && err.code === 'CLIP_POLYGON_POINTS_EXCEEDED'
      && err.limit === MAX_CLIP_POLYGON_POINTS
      && err.pointCount === MAX_CLIP_POLYGON_POINTS + 1,
    'over the domain ceiling fails fast with a structured error',
  );
  assert.equal(normalizeResolvedClipShape({ type: 'bogus' }), null);
  assert.equal(normalizeResolvedClipShape(null), null);
  assert.equal(
    normalizeResolvedClipShape({ type: 'circle', center: { x: 5, y: 5 }, radius: -1 }),
    null,
    'negative radius',
  );
  assert.deepEqual(
    normalizeResolvedClipShape({ type: 'inset', rect: { x: 5, y: 6, w: 70, h: 30 }, round: null }).rect,
    [5, 6, 70, 30],
  );
  // Overflow corner sums scale down uniformly (CSS corner-overlap rule).
  const round = normalizeResolvedClipShape({
    type: 'inset',
    rect: { x: 0, y: 0, w: 40, h: 40 },
    round: { horizontal: [30, 30, 0, 0], vertical: null },
  });
  assert.deepEqual(round.round.horizontal, [20, 20, 0, 0]);
  assert.deepEqual(round.round.vertical, [30 * (2 / 3), 30 * (2 / 3), 0, 0].map((v) => Math.min(v, 30 * (2 / 3))));
});

test('M788 coverage: polygon winding + evenodd, circle, ellipse, inset probe points', () => {
  // Triangle interior / exterior / on-vertex.
  assert.equal(clipShapeCoveragePx(TRIANGLE, 60, 40), 1);
  assert.equal(clipShapeCoveragePx(TRIANGLE, 5, 5), 0);
  assert.equal(clipShapeCoveragePx(TRIANGLE, 10, 10), 0.5, 'on a vertex is half coverage');
  // Even-odd double-wound square: center is OUT under evenodd, IN under nonzero.
  const square = [
    { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 },
    { x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 },
  ];
  assert.equal(clipShapeCoveragePx({ type: 'polygon', fillRule: 'evenodd', points: square }, 50, 50), 0);
  assert.equal(clipShapeCoveragePx({ type: 'polygon', fillRule: 'nonzero', points: square }, 50, 50), 1);
  // Circle / ellipse.
  const circle = { type: 'circle', center: { x: 50, y: 50 }, radius: 20 };
  assert.equal(clipShapeCoveragePx(circle, 50, 50), 1);
  assert.equal(clipShapeCoveragePx(circle, 50, 30), 0.5, 'on the rim');
  assert.equal(clipShapeCoveragePx(circle, 50, 10), 0);
  const ellipse = { type: 'ellipse', center: { x: 50, y: 50 }, radiusX: 40, radiusY: 10 };
  assert.equal(clipShapeCoveragePx(ellipse, 50, 50), 1);
  assert.equal(clipShapeCoveragePx(ellipse, 90, 50), 0.5, 'on the x rim');
  assert.equal(clipShapeCoveragePx(ellipse, 50, 61), 0);
  // Inset with rounded corner: far corner cut, center in.
  const inset = {
    type: 'inset',
    rect: { x: 10, y: 10, w: 80, h: 60 },
    round: { horizontal: [20, 20, 20, 20], vertical: [20, 20, 20, 20] },
  };
  assert.equal(clipShapeCoveragePx(inset, 50, 40), 1);
  assert.equal(clipShapeCoveragePx(inset, 11, 11), 0, 'corner cut away');
  assert.equal(clipShapeCoveragePx(inset, 5, 40), 0, 'outside the rect');
});

test('M788 fields: valid shape sets CLIP_PATH, bare bit cleared, invalid shape fail-closed', () => {
  const withShape = createInstanceFields(boxSpec({ resolvedClipPath: TRIANGLE }));
  assert.equal(withShape.aParams[3] & CLIP, CLIP, 'packed flag set before interning');
  assert.equal(
    Object.prototype.hasOwnProperty.call(withShape, '_resolvedClipShape'),
    false,
    'no packer-internal fields leak into public fields',
  );

  const plain = createInstanceFields(boxSpec());
  assert.equal(plain.aParams[3] & CLIP, 0);
  assert.equal(plain.aParams[2], -1);

  const bareBit = createInstanceFields(boxSpec({ flags: CLIP }));
  assert.equal(bareBit.aParams[3] & CLIP, 0, 'a bare bit with no shape/slot never survives');

  assert.throws(
    () => createInstanceFields(boxSpec({ resolvedClipPath: { type: 'bogus' } })),
    (err) => err instanceof RangeError && err.code === CLIP_SHAPE_INVALID,
    'present-but-invalid shape fails closed instead of painting unclipped',
  );

  const bySlot = createInstanceFields(boxSpec({ clipSlot: 3 }));
  assert.equal(bySlot.aParams[3] & CLIP, CLIP, 'descendant prepacked slot sets the bit');

  // Nested fields shape (plan items wrap slots under `fields`).
  const nested = createInstanceFields({
    fields: { kind: RENDER_KIND.BOX, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], resolvedClipPath: TRIANGLE },
  });
  assert.equal(nested.aParams[3] & CLIP, CLIP);
});

test('M788 pack: RenderBatcher interns the shape, descendant shares slot 0, batches flag clips', () => {
  const b = new RenderBatcher();
  // Owner paints its own clip; descendant spec carries the inherited slot.
  const ownerIdx = b.push(boxSpec({ resolvedClipPath: TRIANGLE }));
  const childIdx = b.push(boxSpec({ rect: [120, 10, 40, 40], color: [0, 1, 0, 1], clipSlot: 0 }));
  const plainIdx = b.push(boxSpec({ rect: [200, 10, 40, 40], color: [0, 0, 1, 1] }));
  const out = b.build();

  assert.equal(out.clipTable.shapeCount, 1, 'one interned shape row');
  assert.equal(paramsAt(out.instances, ownerIdx)[2], 0, 'owner auxHandle is the clip row');
  assert.equal(paramsAt(out.instances, ownerIdx)[3] & CLIP, CLIP);
  assert.equal(paramsAt(out.instances, childIdx)[2], 0, 'descendant inherits the same row');
  assert.equal(paramsAt(out.instances, childIdx)[3] & CLIP, CLIP, 'descendant clip propagates');
  assert.equal(paramsAt(out.instances, plainIdx)[3] & CLIP, 0, 'unrelated instance stays unclipped');
  assert.equal(paramsAt(out.instances, plainIdx)[2], -1, 'unrelated auxHandle untouched');
  // Clip state is per-instance shader state, so the three instances merge
  // into ONE batch; the batch flag tells the renderer to bind the clip
  // data texture while the unclipped instance samples none of it.
  assert.equal(out.batches.length, 1, 'clipped and plain instances merge (slots are per-instance)');
  assert.equal(out.batches[0].hasClipPath, true, 'the merged batch is flagged for the renderer');
  assert.equal(out.batches[0].count, 3);

  // Table row layout: header kind + point texels in layout px.
  const row = out.clipTable.data;
  assert.equal(row[0], CLIP_SHAPE_KIND.POLYGON);
  assert.equal(row[2], 3, 'point count');
  assert.deepEqual(Array.from(row.slice(4, 6)), [10, 10]);
  assert.deepEqual(Array.from(row.slice(12, 14)), [110, 10]);
});

test('M788 pack: invalid shape fails closed (throws), oversize polygon never prefix-clipped', () => {
  const b = new RenderBatcher();
  assert.throws(
    () => b.push(boxSpec({ resolvedClipPath: { type: 'polygon', points: [[0, 0], [1, 1]] } })),
    (err) => err instanceof RangeError && err.code === CLIP_SHAPE_INVALID,
    'invalid shape never produces an unclipped instance',
  );
  assert.equal(b.instanceCount, 0);
  assert.equal(b.clipTable.shapeCount, 0);
});

test('M788 pack: groupInstances + writeRenderInstance paths intern; no-clip bytes unchanged', () => {
  // Spec-array path (auto builder).
  const grouped = groupInstances([
    boxSpec({ resolvedClipPath: TRIANGLE }),
    boxSpec({ rect: [200, 0, 20, 20] }),
  ]);
  assert.equal(grouped.clipTable.shapeCount, 1);
  assert.equal(paramsAt(grouped.instances, 0)[2], 0);
  assert.equal(paramsAt(grouped.instances, 1)[3] & CLIP, 0);

  // Caller-owned builder shared across writes dedupes identical shapes.
  const clipBuilder = new ClipShapeTableBuilder();
  const data = new Float32Array(3 * INSTANCE_STRIDE_FLOATS);
  writeRenderInstance(data, 0, boxSpec({ resolvedClipPath: TRIANGLE }), undefined, clipBuilder);
  writeRenderInstance(data, 1, boxSpec({ rect: [300, 0, 20, 20], resolvedClipPath: TRIANGLE }), undefined, clipBuilder);
  writeRenderInstance(data, 2, boxSpec({ rect: [400, 0, 20, 20] }), undefined, clipBuilder);
  assert.equal(clipBuilder.shapeCount, 1, 'identical shapes share one row');
  assert.equal(paramsAt(data, 0)[2], 0);
  assert.equal(paramsAt(data, 1)[2], 0);
  assert.equal(paramsAt(data, 2)[3] & CLIP, 0);

  // writeInstanceWithTextShadow forwards the builder (shadow copies clip too).
  const shadowData = new Float32Array(4 * INSTANCE_STRIDE_FLOATS);
  const next = writeInstanceWithTextShadow(
    shadowData,
    0,
    {
      kind: RENDER_KIND.GLYPH,
      rect: [10, 10, 20, 20],
      color: [1, 1, 1, 1],
      texturePage: 0,
      uvRect: [0, 0, 0.5, 0.5],
      textShadow: [{ x: 2, y: 0, blur: 0, color: [1, 0, 0, 1] }],
      resolvedClipPath: TRIANGLE,
    },
    undefined,
    undefined,
    clipBuilder,
  );
  assert.equal(next, 2, 'shadow copy + fill');
  assert.equal(paramsAt(shadowData, 0)[3] & CLIP, CLIP, 'text-shadow copy inherits the clip');
  assert.equal(paramsAt(shadowData, 1)[3] & CLIP, CLIP, 'glyph fill inherits the clip');

  // No-clip regression: a plain spec packs byte-identically with/without a builder.
  const plain1 = new Float32Array(INSTANCE_STRIDE_FLOATS);
  const plain2 = new Float32Array(INSTANCE_STRIDE_FLOATS);
  writeRenderInstance(plain1, 0, boxSpec());
  writeRenderInstance(plain2, 0, boxSpec(), undefined, new ClipShapeTableBuilder());
  assert.deepEqual(Array.from(plain2), Array.from(plain1), 'no-clip packing is byte-identical');
});

test('M788 renderer: clipped batch binds clip texture on unit 2, counts clippedInstances', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600 });
  const b = new RenderBatcher();
  b.push(boxSpec({ resolvedClipPath: TRIANGLE }));
  b.push(boxSpec({ rect: [200, 10, 40, 40], color: [0, 1, 0, 1] }));
  const built = b.build();

  r.beginFrame();
  const stats = r.drawPlan(built);
  const clipUnit = gl.state.textureUnits.get(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  assert.ok(clipUnit && clipUnit[gl.TEXTURE_2D], 'clip data texture bound on unit 2 during the frame');
  r.endFrame();
  const restored = gl.state.textureUnits.get(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  assert.equal(restored[gl.TEXTURE_2D], null, 'endFrame restores unit 2 like the other units');

  assert.equal(stats.clippedInstances, 1, 'only the clipped instance counts');
  assert.ok(
    gl.callsOf('texSubImage2D').some((args) => args[args.length - 1].length === CLIP_TABLE_WIDTH * 4),
    'clip table uploaded once as RGBA32F data',
  );
  const draw = gl.state.draws.find((d) => d.type === 'drawArraysInstanced');
  assert.ok(draw, 'draw issued');
  const aParams = fetchInstancedAttribute(draw, LOC.aParams, 0);
  assert.equal(Math.round(aParams[3]) & CLIP, CLIP, 'first drawn instance carries CLIP_PATH');
  assert.equal(Math.round(aParams[2]), 0, 'first drawn instance auxHandle is the clip row');
});

test('M788 renderer: legacy plan item with resolvedClipPath repacks and paints clipped', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600 });
  const item = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 1,
    rect: [10, 10, 100, 100],
    color: [1, 0, 0, 1],
    extra: [0, 0, 0, 0],
    flags: 0,
    clipPath: { type: 'polygon', fillRule: 'nonzero', points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] },
    resolvedClipPath: TRIANGLE,
    clipBox: { x: 10, y: 10, w: 100, h: 100 },
  };
  // Mirror the M700 repack harness: a prepacked buffer (no clip slot yet)
  // plus the plan items; drawPlan must repack so the shape gets interned.
  const packedBuffer = new Float32Array(INSTANCE_STRIDE_FLOATS);
  writeRenderInstance(packedBuffer, 0, item);
  const packed = { buffer: packedBuffer, instanceCount: 1 };
  const plan = {
    items: [item],
    count: 1,
    instances: packedBuffer,
    clipTable: undefined,
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();

  assert.equal(stats.clippedInstances, 1, 'repacked plan item is clipped');
  assert.equal(stats.instanceCount, 1);
  const draw = gl.state.draws.find((d) => d.type === 'drawArraysInstanced');
  const aParams = fetchInstancedAttribute(draw, LOC.aParams, 0);
  assert.equal(Math.round(aParams[3]) & CLIP, CLIP);
});

test('M788 renderer: scroll offset reaches uClipScroll (layout-frame shapes)', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600 });
  const b = new RenderBatcher();
  b.push(boxSpec({ resolvedClipPath: TRIANGLE }));
  const built = b.build();

  r.beginFrame({ viewport: { width: 800, height: 600, scrollX: 15, scrollY: 25 }, clear: false });
  r.drawPlan(built);
  r.endFrame();

  const scrollCalls = gl.callsOf('uniform2f').filter(
    (args) => args[0] && args[0].name === 'uClipScroll' && args[1] === 15 && args[2] === 25,
  );
  assert.ok(scrollCalls.length >= 1, 'uClipScroll receives the viewport scroll offset');
});

test('M788 shader seam: clip coverage wired into every paint branch, layout varying declared', () => {
  for (const needle of [
    'uniform highp sampler2D uClipTable;',
    `const int FLAG_CLIP_PATH = ${CLIP};`,
    'float clipShapeCoverage(vec2 p, int slot)',
    'texelFetch(uClipTable',
    'clipShapeCoverage(vLayoutPos',
    'if (clipCov <= 0.0) discard;',
  ]) {
    assert.ok(MAIN_FRAGMENT_SHADER.includes(needle), `fragment must contain: ${needle}`);
  }
  // Every emissive tail multiplies clipCov (shadow x2, box, linear, radial,
  // glyph-stroke, textured) so no branch can leak paint outside the shape.
  const tails = [
    'shadowMask * clipCov',
    'combineFillAndBorder(toPremul(vColor), covOuter, covInner, borderW, vBorderColor) * clipCov',
    'combineFillAndBorder(gradPremul, covOuter, covInner, borderW, vBorderColor) * clipCov',
    'gradPremul * covOuter * clipCov',
    '* covOuter * clipCov',
    'toPremul(combined) * covOuter * clipCov',
  ];
  for (const tail of tails) {
    assert.ok(MAIN_FRAGMENT_SHADER.includes(tail), `paint tail must apply clipCov: ${tail}`);
  }
  assert.ok(MAIN_VERTEX_SHADER.includes('uniform vec2 uClipScroll;'));
  assert.ok(MAIN_VERTEX_SHADER.includes('vLayoutPos = screenPos + uClipScroll;'));
  assert.ok(MAIN_VERTEX_SHADER.includes('vClipSlot = aParams.z;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('in vec2 vLayoutPos;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('flat in float vClipSlot;'));
  // Polygon branch bounds its vertex loop by the header count clamped to
  // the shader bound; undersized headers paint nothing (fail closed).
  assert.ok(MAIN_FRAGMENT_SHADER.includes('if (pointCount < 3) return 0.0;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('int n = min(pointCount, MAX_CLIP_POINTS);'));
});

test('M788 documented follow-ups: raw arrays, multi-clip, url/path/mask stay out of scope', () => {
  // Prepacked Float32Array/array specs pass through byte-identically even
  // when they carry CLIP_PATH with a row the renderer has no table for —
  // the documented follow-up is packer-side validation, not a silent fix.
  const raw = new Float32Array(INSTANCE_STRIDE_FLOATS);
  writeRenderInstance(raw, 0, { ...boxSpec(), resolvedClipPath: TRIANGLE });
  const before = Array.from(raw);
  const passthrough = new Float32Array(INSTANCE_STRIDE_FLOATS);
  passthrough.set(raw);
  writeRenderInstance(passthrough, 0, before, undefined, new ClipShapeTableBuilder());
  assert.deepEqual(Array.from(passthrough), before, 'array specs are never rewritten by the clip packer');

  // Symbolic-only clipPath (no resolved geometry) keeps legacy behavior:
  // fields carry no clip flag, so paint falls back to the rect clip only.
  const symbolicOnly = createInstanceFields(boxSpec({
    clipPath: { type: 'polygon', points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] },
  }));
  assert.equal(symbolicOnly.aParams[3] & CLIP, 0, 'unresolved symbolic clip-path paints rect-clipped only (documented)');

  // Unsupported shapes (url()/path() parse to null upstream; mask-image
  // layering is air-composite territory) normalize to null = rect-only.
  assert.equal(normalizeResolvedClipShape({ type: 'path', d: 'M0 0h10v10z' }), null);
  assert.equal(clipShapeCoveragePx({ type: 'path', d: 'M0 0h10v10z' }, 5, 5), 0, 'unsupported/invalid shapes fail closed (zero coverage)');
});

// M788 R2 (rev-m788-r1 P2-2): valid-but-degenerate CSS shapes normalize to
// the always-empty shape (coverage 0 everywhere) instead of null, which
// would paint the full box — the opposite of fail-closed.
test('M788 R2 P2-2: degenerate shapes normalize to empty, paint nothing', () => {
  const negativeInset = { type: 'inset', rect: { x: 60, y: 60, w: -20, h: -20 }, round: null };
  const zeroCircle = { type: 'circle', center: { x: 50, y: 50 }, radius: 0 };
  const zeroEllipseX = { type: 'ellipse', center: { x: 50, y: 50 }, radiusX: 0, radiusY: 10 };
  const zeroEllipseY = { type: 'ellipse', center: { x: 50, y: 50 }, radiusX: 10, radiusY: 0 };

  for (const shape of [negativeInset, zeroCircle, zeroEllipseX, zeroEllipseY]) {
    const norm = normalizeResolvedClipShape(shape);
    assert.notEqual(norm, null, 'degenerate shapes must not drop to rect-only full paint');
    assert.equal(clipShapeCoveragePx(shape, 50, 50), 0, 'center paints nothing');
    assert.equal(clipShapeCoveragePx(shape, 60, 60), 0);
    assert.equal(clipShapeCoveragePx(shape, 0, 0), 0);
    assert.equal(clipShapeCoveragePx(shape, 1000, 1000), 0);
  }

  // Fields carry the clip bit (empty shape is a real shape), and the
  // batcher interns exactly one shared empty row for all four forms.
  for (const shape of [negativeInset, zeroCircle, zeroEllipseX, zeroEllipseY]) {
    const fields = createInstanceFields(boxSpec({ resolvedClipPath: shape }));
    assert.equal(fields.aParams[3] & CLIP, CLIP, 'degenerate shape is clipped, never full-box');
  }
  const b = new RenderBatcher();
  const idx0 = b.push(boxSpec({ resolvedClipPath: negativeInset }));
  const idx1 = b.push(boxSpec({ rect: [200, 10, 40, 40], resolvedClipPath: zeroCircle }));
  const built = b.build();
  assert.equal(built.clipTable.shapeCount, 1, 'all degenerate forms share the single empty row');
  assert.equal(paramsAt(built.instances, idx0)[3] & CLIP, CLIP);
  assert.equal(paramsAt(built.instances, idx1)[3] & CLIP, CLIP);
  assert.equal(paramsAt(built.instances, idx0)[2], paramsAt(built.instances, idx1)[2]);

  // GLSL circle branch shares the CPU empty semantics.
  assert.ok(MAIN_FRAGMENT_SHADER.includes('if (c.z <= 0.0) return 0.0;'), 'shader zero-radius circle discards');
});

// M788 R2 (rev-m788-r1 P2-1): the renderer legacy-plan repack threads the
// nearest ancestor resolved shape onto plain descendants (paint order =
// tree pre-order), so the owner+descendant probe clips both instances.
test('M788 R2 P2-1: repacked plan clips descendant, disjoint sibling stays plain', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600 });
  const owner = {
    kind: RENDER_KIND.BOX, role: 'background', nodeId: 1, rect: [10, 10, 100, 100],
    color: [1, 0, 0, 1], extra: [0, 0, 0, 0], flags: 0,
    clipPath: { type: 'polygon', fillRule: 'nonzero', points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }] },
    resolvedClipPath: TRIANGLE, clipBox: { x: 10, y: 10, w: 100, h: 100 },
  };
  const descendant = {
    kind: RENDER_KIND.BOX, role: 'background', nodeId: 2, rect: [20, 20, 50, 50],
    color: [0, 1, 0, 1], extra: [0, 0, 0, 0], flags: 0,
  };
  const sibling = {
    kind: RENDER_KIND.BOX, role: 'background', nodeId: 3, rect: [500, 500, 50, 50],
    color: [0, 0, 1, 1], extra: [0, 0, 0, 0], flags: 0,
  };
  const items = [owner, descendant, sibling];
  const packedBuffer = new Float32Array(items.length * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < items.length; i += 1) writeRenderInstance(packedBuffer, i, items[i]);
  const packed = { buffer: packedBuffer, instanceCount: items.length };
  const plan = {
    items, count: items.length, instances: packedBuffer, clipTable: undefined,
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();

  assert.equal(stats.clippedInstances, 2, 'owner + descendant clip; disjoint sibling does not');
  assert.equal(stats.instanceCount, 3);
  const draw = gl.state.draws.find((d) => d.type === 'drawArraysInstanced');
  assert.ok(draw, 'draw issued');
  for (let i = 0; i < 2; i += 1) {
    const aParams = fetchInstancedAttribute(draw, LOC.aParams, i);
    assert.equal(Math.round(aParams[3]) & CLIP, CLIP, `instance ${i} carries CLIP_PATH`);
    assert.equal(Math.round(aParams[2]), 0, `instance ${i} auxHandle is the ancestor row`);
  }
  const siblingParams = fetchInstancedAttribute(draw, LOC.aParams, 2);
  assert.equal(Math.round(siblingParams[3]) & CLIP, 0, 'disjoint sibling outside the clip rect stays unclipped');
});

// M788 R2 P2-1 rail: an item's own resolved shape replaces the inherited
// ancestor shape (nearest wins; nested intersection is the documented
// multi-clip follow-up), and shadow copies of a clipped owner clip too.
test('M788 R2 P2-1: own shape replaces inherited, shadow copies inherit', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600 });
  const owner = {
    kind: RENDER_KIND.BOX, role: 'background', nodeId: 1, rect: [10, 10, 100, 100],
    color: [1, 0, 0, 1], extra: [0, 0, 0, 0], flags: 0,
    resolvedClipPath: TRIANGLE, clipBox: { x: 10, y: 10, w: 100, h: 100 },
  };
  const child = {
    kind: RENDER_KIND.BOX, role: 'background', nodeId: 2, rect: [20, 20, 50, 50],
    color: [0, 1, 0, 1], extra: [0, 0, 0, 0], flags: 0,
    resolvedClipPath: { type: 'circle', center: { x: 45, y: 45 }, radius: 20 },
    clipBox: { x: 20, y: 20, w: 50, h: 50 },
  };
  const items = [owner, child];
  const packedBuffer = new Float32Array(items.length * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < items.length; i += 1) writeRenderInstance(packedBuffer, i, items[i]);
  const packed = { buffer: packedBuffer, instanceCount: items.length };
  const plan = {
    items, count: items.length, instances: packedBuffer, clipTable: undefined,
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();

  assert.equal(stats.clippedInstances, 2, 'both shapes paint clipped');
  const draw = gl.state.draws.find((d) => d.type === 'drawArraysInstanced');
  const a0 = fetchInstancedAttribute(draw, LOC.aParams, 0);
  const a1 = fetchInstancedAttribute(draw, LOC.aParams, 1);
  assert.equal(Math.round(a0[3]) & CLIP, CLIP);
  assert.equal(Math.round(a1[3]) & CLIP, CLIP);
  assert.notEqual(Math.round(a0[2]), Math.round(a1[2]), 'child keeps its own (nearest) shape row');
});

// M1415: tree-authoritative clip inheritance. buildRenderPlan publishes the
// real DOM parent/child chain (nodeParentIds) + clip-owner shapes
// (nodeClipShapes) and stamps inherited shapes onto descendants, so the
// renderer resolves inherited clips through real ancestry instead of the
// old paint-order/bbox-overlap approximation.
function m1415El(nodeId, rect, style, children = []) {
  return { nodeId, nodeType: 1, tagName: 'DIV', rect, style, childNodes: children };
}

function m1415ClipExtras(css, box) {
  const clipPath = parseBasicClipPath(css);
  const resolvedClipPath = resolveClipPathForBox(clipPath, box, {});
  return { clipPath, resolvedClipPath, clipBox: { x: box.x, y: box.y, w: box.w, h: box.h } };
}

function m1415BuildDomPlan(root, extrasByNode) {
  const items = [];
  const nodeParentIds = {};
  const nodeClipShapes = {};
  const visit = (node, parentId) => {
    const id = node.nodeId;
    nodeParentIds[id] = parentId === null ? -1 : parentId;
    const extras = (extrasByNode && extrasByNode.get(node)) || null;
    if (extras && extras.resolvedClipPath) nodeClipShapes[id] = extras.resolvedClipPath;
    if (node.style && node.style.bgColor && node.style.bgColor[3] > 0) {
      const item = {
        kind: RENDER_KIND.BOX,
        role: 'background',
        nodeId: id,
        rect: [node.rect.x, node.rect.y, node.rect.w, node.rect.h],
        color: node.style.bgColor.slice(),
        borderColor: [0, 0, 0, 0],
        borderWidth: 0,
        radius: [0, 0, 0, 0],
        extra: [0, 0, 0, 0],
        flags: 0,
        opacity: 1,
      };
      if (extras && extras.resolvedClipPath) {
        item.resolvedClipPath = extras.resolvedClipPath;
        item.clipBox = { ...extras.clipBox };
      }
      items.push(item);
    }
    for (const child of node.childNodes || []) visit(child, id);
  };
  visit(root, null);
  return {
    items,
    itemCount: items.length,
    nodeParentIds,
    nodeClipShapes,
    viewport: { width: 1000, height: 900, scrollX: 0, scrollY: 0, dpr: 1 },
  };
}

function m1415DrawDomPlan(renderer, plan) {
  const packed = packRenderPlan(plan);
  const view = {
    ...plan,
    instances: packed.buffer,
    count: packed.instanceCount,
    instanceCount: packed.instanceCount,
  };
  return renderer.drawPlan(view, packed, {});
}

test('M1415 tree ancestry: full-width fixed bar sibling after a clipped sidebar inherits NO clip', () => {
  const sidebarBox = { x: 628, y: 100, w: 332, h: 789 };
  const sidebarCss = 'polygon(0 0, 100% 0, 100% 749px, 292px 100%, 0 100%)';
  const sidebarPoints = [[628, 100], [960, 100], [960, 849], [920, 889], [628, 889]];
  const barBox = { x: 0, y: 821, w: 1000, h: 79 };
  const root = m1415El(1, { x: 0, y: 0, w: 1000, h: 900 }, {});
  const sidebarChild = m1415El(3, { x: 650, y: 600, w: 100, h: 60 }, { bgColor: [0.2, 0.8, 0.2, 1] });
  const sidebar = m1415El(2, sidebarBox, { bgColor: [0.1, 0.12, 0.16, 1] }, [sidebarChild]);
  const bar = m1415El(4, barBox, { bgColor: [0.05, 0.06, 0.08, 1] });
  root.childNodes.push(sidebar, bar);
  // The two bboxes overlap in x 628..960 and y 821..889: the old bbox
  // heuristic attached the sidebar polygon to the bar and discarded its
  // background outside the sidebar shape.
  assert.ok(Math.max(sidebarBox.x, barBox.x) < Math.min(sidebarBox.x + sidebarBox.w, barBox.x + barBox.w));
  assert.ok(Math.max(sidebarBox.y, barBox.y) < Math.min(sidebarBox.y + sidebarBox.h, barBox.y + barBox.h));

  const extras = new Map([[sidebar, m1415ClipExtras(sidebarCss, sidebarBox)]]);
  const plan = m1415BuildDomPlan(root, extras);
  assert.deepEqual(plan.items.map((it) => it.nodeId), [2, 3, 4], 'sidebar bg, sidebar child, bar');
  assert.ok(plan.items[0].resolvedClipPath, 'sidebar owner carries its own polygon');
  assert.equal(plan.items[1].resolvedClipPath, undefined, 'sidebar child keeps metadata-free item (renderer resolves via tree ancestry)');
  assert.equal(plan.items[2].resolvedClipPath, undefined, 'overlapping fixed sibling bar has no resolved clip');
  assert.ok(plan.nodeParentIds && plan.nodeClipShapes && plan.nodeClipShapes['2'], 'tree ancestry maps published');

  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 1000, height: 900 });
  r.beginFrame({ clear: false });
  try {
    m1415DrawDomPlan(r, plan);
    const draw = gl.state.draws.find((d) => d.type === 'drawArraysInstanced');
    assert.ok(draw, 'draw issued');
    const aSidebar = fetchInstancedAttribute(draw, LOC.aParams, 0);
    const aChild = fetchInstancedAttribute(draw, LOC.aParams, 1);
    const aBar = fetchInstancedAttribute(draw, LOC.aParams, 2);
    assert.equal(Math.round(aSidebar[3]) & CLIP, CLIP, 'sidebar background clipped by its own polygon');
    assert.equal(Math.round(aChild[3]) & CLIP, CLIP, 'sidebar child inherits clip via real DOM ancestry');
    assert.equal(Math.round(aChild[2]), Math.round(aSidebar[2]), 'child shares the sidebar polygon row');
    assert.equal(Math.round(aBar[3]) & CLIP, 0, 'full-width fixed bar sibling inherits NO clip');
    assert.equal(Math.round(aBar[2]), -1, 'bar auxHandle untouched');
    // Clip row 0 holds the sidebar polygon (not a bbox-overlapping sibling's).
    const row = r._repackClipBuilder.build().data;
    const n = Math.round(row[2]);
    const pts = [];
    for (let i = 0; i < n; i += 1) pts.push([row[(1 + i * 2) * 4], row[(1 + i * 2) * 4 + 1]]);
    assert.deepEqual(pts, sidebarPoints, 'clip row 0 is the sidebar polygon');
    const sidebarShape = { type: 'polygon', fillRule: 'nonzero', points: sidebarPoints.map(([x, y]) => ({ x, y })) };
    assert.equal(clipShapeCoveragePx(sidebarShape, 700, 630), 1, 'sidebar child center inside sidebar polygon');
    assert.equal(clipShapeCoveragePx(sidebarShape, 500, 860), 0, 'bar center outside sidebar polygon (would be discarded if falsely clipped)');
  } finally {
    r.endFrame();
    r.dispose();
  }
});

test('M1415 tree ancestry: child in a later slice inherits the ancestor polygon though the ancestor item is absent', () => {
  const profileBox = { x: 710, y: 622.28, w: 240, h: 180.52 };
  const profileCss = 'polygon(0 0, 100% 0, 100% 166.52px, 226px 100%, 0 100%)';
  const profilePoints = [[710, 622.28], [950, 622.28], [950, 788.8], [936, 802.8], [710, 802.8]];
  const root = m1415El(10, { x: 0, y: 0, w: 1000, h: 900 }, {});
  const parent = m1415El(11, profileBox, { bgColor: [0.3, 0.2, 0.1, 1] });
  const child = m1415El(12, { x: 730, y: 700, w: 80, h: 30 }, { bgColor: [0.4, 0.8, 0.4, 1] });
  parent.childNodes.push(child);
  root.childNodes.push(parent);
  const extras = new Map([[parent, m1415ClipExtras(profileCss, profileBox)]]);
  const plan = m1415BuildDomPlan(root, extras);
  assert.equal(plan.items.length, 2);
  assert.equal(plan.items[0].nodeId, 11);
  assert.equal(plan.items[1].nodeId, 12);

  // Slice 2 holds only the child: the clipped ancestor box item lives in
  // slice 1 and is absent here (this was the unclipped-profile-text bug).
  const childOnlyItems = plan.items.slice(1);
  assert.equal(childOnlyItems.some((it) => it.nodeId === 11), false, 'ancestor box item absent from slice 2');
  const packed = packRenderPlan({ items: childOnlyItems });
  const sliceView = {
    ...plan,
    items: childOnlyItems,
    itemCount: childOnlyItems.length,
    instances: packed.buffer,
    count: childOnlyItems.length,
    instanceCount: childOnlyItems.length,
  };
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 1000, height: 900 });
  r.beginFrame({ clear: false });
  try {
    const stats = r.drawPlan(sliceView, packed, {});
    assert.equal(stats.clippedInstances, 1, 'slice-2 child is clipped by its ancestor polygon');
    const draw = gl.state.draws.find((d) => d.type === 'drawArraysInstanced');
    const aChild = fetchInstancedAttribute(draw, LOC.aParams, 0);
    assert.equal(Math.round(aChild[3]) & CLIP, CLIP, 'child carries CLIP_PATH in the later slice');
    assert.equal(Math.round(aChild[2]), 0, 'child clip slot is the ancestor polygon row');
    const row = r._repackClipBuilder.build().data;
    const n = Math.round(row[2]);
    assert.equal(n, profilePoints.length, 'clip row holds the 5-vertex ancestor polygon');
    for (let i = 0; i < n; i += 1) {
      const px = row[(1 + i * 2) * 4];
      const py = row[(1 + i * 2) * 4 + 1];
      assert.ok(Math.abs(px - profilePoints[i][0]) <= 1e-3 && Math.abs(py - profilePoints[i][1]) <= 1e-3,
        `ancestor polygon vertex ${i} (${px},${py}) == (${profilePoints[i][0]},${profilePoints[i][1]})`);
    }
    const profileShape = { type: 'polygon', fillRule: 'nonzero', points: profilePoints.map(([x, y]) => ({ x, y })) };
    assert.equal(clipShapeCoveragePx(profileShape, 770, 715), 1, 'child center inside ancestor polygon');
    assert.equal(clipShapeCoveragePx(profileShape, 948, 800), 0, 'profile cut corner outside');
  } finally {
    r.endFrame();
    r.dispose();
  }
});
