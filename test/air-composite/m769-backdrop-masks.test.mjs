import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, approxArray, approxEqual, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import * as blurModule from '../../src/air-composite/blur.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

// M769 (from the M758 open items): the backdrop-blur composite-back step
// masked only by rounded-rect radii, so clash-royale's polygon cut corners
// painted as full rounded boxes, and stacked backdrop panels had no pinned
// masking semantics. These tests pin: geometry normalization + JS reference
// coverage, shader uniform wiring for every supported mask kind, scale
// handling, fail-closed validation, and the sequential stacked-panel order.

const {
  normalizeBackdropMask,
  computeBackdropMaskCoverage,
  backdropFilterPassPlan,
  MAX_MASK_POINTS,
  createCompositePrograms,
} = blurModule;

const {
  createBackdropBlurPass,
  BACKDROP_SUPPORTED_MASK_TYPES,
  BACKDROP_BLUR_ERROR_CODES,
  computeBackdropBlurRegion,
} = await import(srcModuleUrl('backdrop-blur-pass.mjs'));

function makeItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [10, 20, 100, 80],
    rect: [10, 20, 100, 80],
    radius: [8, 8, 8, 8],
    blur: 6,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

const TRIANGLE = {
  type: 'polygon',
  fillRule: 'nonzero',
  points: [
    { x: 10, y: 20 },
    { x: 110, y: 20 },
    { x: 10, y: 100 },
  ],
};

// M1476: polygon vertices upload to the RGBA32F mask-point data texture
// (1 texel per point: [x, y, 0, 0]) sampled with texelFetch (no 64-point
// uniform array). helpers.createMockGL has no texSubImage2D, so blur.mjs
// falls back to the 9-arg texImage2D(..., RGBA, FLOAT, data); read the first
// `count` x/y pairs back from that data buffer.
function uploadedMaskPointXY(env, count = 3) {
  const calls = env.callsTo('texImage2D');
  assert.ok(calls.length > 0, 'mask point data texture upload recorded');
  const args = calls[calls.length - 1].args;
  const data = args[8];
  assert.ok(data instanceof Float32Array, 'mask point upload carries a Float32Array');
  const flat = [];
  for (let i = 0; i < count; i += 1) flat.push(data[i * 4], data[i * 4 + 1]);
  return flat;
}

test('exports: mask helpers and supported mask types are exported from their owning leaf modules', () => {
  assert.equal(typeof blurModule.normalizeBackdropMask, 'function');
  assert.equal(typeof blurModule.computeBackdropMaskCoverage, 'function');
  assert.equal(blurModule.MAX_MASK_POINTS, MAX_MASK_POINTS);
  assert.deepEqual([...BACKDROP_SUPPORTED_MASK_TYPES], ['rounded-rect', 'polygon', 'inset', 'circle', 'ellipse']);
  assert.deepEqual([...BACKDROP_SUPPORTED_MASK_TYPES], ['rounded-rect', 'polygon', 'inset', 'circle', 'ellipse']);
  assert.ok(Object.isFrozen(BACKDROP_SUPPORTED_MASK_TYPES));
});

test('normalizeBackdropMask: polygon points normalize to flat [x, y] pairs and scale', () => {
  const normalized = normalizeBackdropMask(TRIANGLE, 2);
  assert.equal(normalized.type, 'polygon');
  assert.equal(normalized.fillRule, 'nonzero');
  assert.deepEqual(normalized.points, [[20, 40], [220, 40], [20, 200]]);
  // Array-form points and evenodd pass through.
  const evenodd = normalizeBackdropMask({
    type: 'polygon',
    fillRule: 'evenodd',
    points: [[0, 0], [10, 0], [10, 10], [0, 10]],
  });
  assert.equal(evenodd.fillRule, 'evenodd');
  assert.deepEqual(evenodd.points, [[0, 0], [10, 0], [10, 10], [0, 10]]);
});

test('computeBackdropMaskCoverage: polygon inside/outside and the cut corner', () => {
  // Triangle (10,20)-(110,20)-(10,100): hypotenuse from (110,20) to (10,100).
  // Point (100, 90) is beyond the hypotenuse (cut away); (20, 30) is inside.
  assert.equal(computeBackdropMaskCoverage(TRIANGLE, 20, 30), 1);
  assert.equal(computeBackdropMaskCoverage(TRIANGLE, 100, 90), 0);
  // Centroid is inside.
  assert.equal(computeBackdropMaskCoverage(TRIANGLE, 43, 46), 1);
  // Exactly on the hypotenuse midpoint (60, 60): coverage ~0.5 (AA band).
  const onEdge = computeBackdropMaskCoverage(TRIANGLE, 60, 60);
  assert.ok(onEdge > 0.3 && onEdge < 0.7, `on-edge coverage should be ~0.5, got ${onEdge}`);
});

test('computeBackdropMaskCoverage: evenodd self-intersecting polygon hole', () => {
  // Bowtie: two triangles sharing the center crossing. (25, 25) is inside the
  // left/top lobe under both rules; the center (50, 50) flips parity twice.
  const bowtie = {
    type: 'polygon',
    fillRule: 'evenodd',
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 100 },
      { x: 100, y: 0 },
      { x: 0, y: 100 },
    ],
  };
  assert.equal(computeBackdropMaskCoverage(bowtie, 25, 50), 1);
  // Center lies on both diagonals, so distance-based coverage is ~0.5; use a
  // hair off-center instead to pin the odd-crossing behavior.
  assert.ok(computeBackdropMaskCoverage(bowtie, 50, 50) > 0.3);
  assert.ok(computeBackdropMaskCoverage(bowtie, 50, 50) < 0.7);
});

test('computeBackdropMaskCoverage: circle and ellipse implicit distances', () => {
  const circle = { type: 'circle', center: { x: 50, y: 50 }, radius: 20 };
  assert.equal(computeBackdropMaskCoverage(circle, 50, 50), 1);
  assert.equal(computeBackdropMaskCoverage(circle, 90, 50), 0);
  assert.ok(Math.abs(computeBackdropMaskCoverage(circle, 70, 50) - 0.5) < 0.01);

  const ellipse = { type: 'ellipse', center: [50, 50], radiusX: 40, radiusY: 10 };
  assert.equal(computeBackdropMaskCoverage(ellipse, 50, 50), 1);
  assert.equal(computeBackdropMaskCoverage(ellipse, 85, 50), 1, 'inside along the long axis');
  assert.equal(computeBackdropMaskCoverage(ellipse, 50, 65), 0, 'outside along the short axis');
});

test('computeBackdropMaskCoverage: inset with rounded corners expands past the element box', () => {
  const inset = {
    type: 'inset',
    rect: { x: -10, y: 10, width: 120, height: 80 },
    round: { horizontal: [16, 16, 16, 16], vertical: null },
  };
  // Point left of the element box (x < 10) but inside the inset rect corner region.
  assert.equal(computeBackdropMaskCoverage(inset, 0, 50), 1);
  // Cut corner: near the top-left arc, outside the rounded corner.
  assert.equal(computeBackdropMaskCoverage(inset, -8, 12), 0);
  // Plain sharp inset (no round) is a rect test.
  const sharp = { type: 'inset', rect: { x: 10, y: 20, w: 100, h: 80 } };
  assert.equal(computeBackdropMaskCoverage(sharp, 5, 50), 0);
  assert.equal(computeBackdropMaskCoverage(sharp, 50, 50), 1);
});

test('normalizeBackdropMask: unsupported shapes and bad geometry fail closed', () => {
  assert.throws(() => normalizeBackdropMask({ type: 'url', value: 'x' }), TypeError);
  assert.throws(() => normalizeBackdropMask({ type: 'polygon', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }), RangeError);
  assert.throws(
    () => normalizeBackdropMask({
      type: 'polygon',
      points: Array.from({ length: MAX_MASK_POINTS + 1 }, (_, i) => ({ x: i, y: i })),
    }),
    RangeError,
  );
  assert.throws(() => normalizeBackdropMask({ type: 'circle', center: { x: 0, y: 0 }, radius: -1 }), RangeError);
  assert.throws(() => normalizeBackdropMask({ type: 'ellipse', center: { x: 'a', y: 0 }, radiusX: 5, radiusY: 5 }), RangeError);
  assert.throws(() => normalizeBackdropMask(TRIANGLE, 0), RangeError);
  assert.equal(normalizeBackdropMask(null), null);
  assert.equal(normalizeBackdropMask(undefined), null);
});

test('backdropFilterPassPlan: mask validates eagerly and rides on the plan', () => {
  const plan = backdropFilterPassPlan({
    rect: [10, 20, 100, 80],
    radius: 8,
    mask: TRIANGLE,
    blurPx: 6,
    viewportWidth: 400,
    viewportHeight: 300,
  });
  assert.equal(plan.maskType, 'polygon');
  assert.deepEqual(plan.mask.points, [[10, 20], [110, 20], [10, 100]]);

  const plain = backdropFilterPassPlan({
    rect: [10, 20, 100, 80],
    radius: 8,
    blurPx: 6,
    viewportWidth: 400,
    viewportHeight: 300,
  });
  assert.equal(plain.mask, null);
  assert.equal(plain.maskType, 'rounded-rect');

  assert.throws(() => backdropFilterPassPlan({
    rect: [10, 20, 100, 80],
    mask: { type: 'nope' },
    blurPx: 6,
    viewportWidth: 400,
    viewportHeight: 300,
  }), TypeError);
});

test('pass region: resolvedClipPath polygon scales with dpr and is carried per item', () => {
  const item = makeItem({ resolvedClipPath: TRIANGLE });
  const geo = computeBackdropBlurRegion(item, { scale: 2, viewportWidth: 400, viewportHeight: 300 });
  assert.equal(geo.maskType, 'polygon');
  assert.deepEqual(geo.mask.points, [[20, 40], [220, 40], [20, 200]]);
  assert.equal(geo.skipped, false);

  // Plain polygon clipPath with absolute numeric points is accepted too.
  const clipped = computeBackdropBlurRegion(
    makeItem({ clipPath: { type: 'polygon', points: TRIANGLE.points } }),
    { viewportWidth: 400, viewportHeight: 300 },
  );
  assert.equal(clipped.maskType, 'polygon');
  assert.deepEqual(clipped.mask.points, [[10, 20], [110, 20], [10, 100]]);

  // No mask fields: rounded-rect fallback preserved.
  const plain = computeBackdropBlurRegion(makeItem(), { viewportWidth: 400, viewportHeight: 300 });
  assert.equal(plain.mask, null);
  assert.equal(plain.maskType, 'rounded-rect');
});

test('pass uniforms: polygon mask uploads point array, count and fill rule to the composite shader', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply({ items: [makeItem({ resolvedClipPath: TRIANGLE, blur: 4 })] });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].maskType, 'polygon');
  assert.deepEqual(res.items[0].mask.points, [[10, 20], [110, 20], [10, 100]]);

  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 1);
  const uniforms = draws[0].uniforms;
  assert.equal(uniforms.u_maskType, 1);
  assert.equal(uniforms.u_maskPointCount, 3);
  assert.equal(uniforms.u_maskFillRule, 0);
  assert.equal(uniforms.u_maskPointsTex, 1, 'mask points sampled from the dedicated data-texture unit');
  approxArray(uploadedMaskPointXY(env), [10, 20, 110, 20, 10, 100], 1e-9);
  assert.equal(env.errors.length, 0);
});

test('pass uniforms: circle, ellipse and inset masks upload their data uniforms', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });

  const res = pass.apply({
    items: [
      makeItem({ nodeId: 1, mask: { type: 'circle', center: { x: 60, y: 60 }, radius: 30 } }),
      makeItem({ nodeId: 2, mask: { type: 'ellipse', center: { x: 60, y: 60 }, radiusX: 40, radiusY: 12 } }),
      makeItem({
        nodeId: 3,
        mask: {
          type: 'inset',
          rect: { x: 0, y: 10, width: 120, height: 90 },
          round: { horizontal: [12, 12, 12, 12] },
        },
      }),
    ],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.items.map((i) => i.maskType), ['circle', 'ellipse', 'inset']);

  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 3);
  assert.equal(draws[0].uniforms.u_maskType, 3);
  approxArray(draws[0].uniforms.u_maskData, [60, 60, 30, 0]);
  assert.equal(draws[1].uniforms.u_maskType, 4);
  approxArray(draws[1].uniforms.u_maskData, [60, 60, 40, 12]);
  assert.equal(draws[2].uniforms.u_maskType, 2);
  approxArray(draws[2].uniforms.u_maskData, [0, 10, 120, 90]);
  approxArray(draws[2].uniforms.u_maskRadii, [12, 12, 12, 12]);
  assert.equal(env.errors.length, 0);
});

test('pass uniforms: no mask keeps the legacy rounded-rect path (maskType 0, count 0)', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply({ items: [makeItem({ blur: 4 })] });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].mask, null);
  assert.equal(res.items[0].maskType, 'rounded-rect');

  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 1);
  assert.equal(draws[0].uniforms.u_maskType, 0);
  assert.equal(draws[0].uniforms.u_maskPointCount, 0);
  approxArray(draws[0].uniforms.u_maskData, [0, 0, 0, 0]);
  approxArray(draws[0].uniforms.u_radius, [8, 8, 8, 8]);
  assert.equal(env.errors.length, 0);
});

test('pass uniforms: polygon points scale by dpr', () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  env.gl.viewport(0, 0, 800, 600);
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, viewport: { width: 400, height: 300, dpr: 2 } });
  const res = pass.apply({ items: [makeItem({ resolvedClipPath: TRIANGLE, blur: 4 })] });
  assert.equal(res.ok, true);
  assert.deepEqual(res.items[0].mask.points, [[20, 40], [220, 40], [20, 200]]);

  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 1);
  assert.equal(draws[0].uniforms.u_maskPointsTex, 1, 'mask sampler points at the dedicated data-texture unit');
  approxArray(uploadedMaskPointXY(env), [20, 40, 220, 40, 20, 200], 1e-9);
  assert.equal(env.errors.length, 0);
});

test('fail-closed: invalid mask fails before any GL work (atomic pre-validation)', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });

  assert.throws(
    () => pass.apply(
      { items: [makeItem({ nodeId: 1 }), makeItem({ nodeId: 2, mask: { type: 'polygon', points: [{ x: 0, y: 0 }] } })] },
      { throwOnError: false },
    ),
    (err) => err
      && err.name === 'BackdropBlurPassError'
      && err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM
      && err.cause instanceof RangeError
      && /polygon needs at least 3 points, got 1/.test(String(err.cause.message)),
    '1-point polygon rejects atomically with INVALID_ITEM and RangeError cause',
  );
  assert.equal(env.state.copyHistory.length, 0, 'no snapshot copy ran for the valid first item');
  assert.equal(env.drawsWithProgram(createCompositePrograms(env.gl).composite).length, 0);

  // Symbolic (unresolved) clipPath lengths are not absolute numbers: fail closed.
  assert.throws(
    () => pass.apply(
      {
        items: [makeItem({
          clipPath: {
            type: 'polygon',
            points: [
              { x: { type: 'length', value: 0, unit: '%' }, y: { type: 'length', value: 0, unit: '%' } },
              { x: { type: 'length', value: 10, unit: '%' }, y: { type: 'length', value: 0, unit: '%' } },
              { x: { type: 'length', value: 0, unit: '%' }, y: { type: 'length', value: 10, unit: '%' } },
            ],
          },
        })],
      },
      { throwOnError: false },
    ),
    (err) => err
      && err.name === 'BackdropBlurPassError'
      && err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM
      && err.cause instanceof RangeError,
    'symbolic clipPath polygon rejects with INVALID_ITEM',
  );
  assert.equal(pool.getStats().inUse, 0);
});

test('stacked panels: overlapping masked items apply sequentially in paint order, each with its own mask', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });

  // Lower scrim: full-box rounded rect. Upper modal: polygon cut corner
  // overlapping the lower panel. Semantics pinned here: items composite
  // sequentially in plan order; the upper item snapshots the live target
  // AFTER the lower item composited (so the modal blur sees the blurred
  // scrim), and each item masks only its own region.
  const lower = makeItem({
    nodeId: 1,
    bounds: [0, 0, 200, 200],
    mask: null,
    radius: [16, 16, 16, 16],
    blur: 5,
  });
  const upper = makeItem({
    nodeId: 2,
    bounds: [50, 50, 200, 160],
    radius: 0,
    blur: 5,
    resolvedClipPath: {
      type: 'polygon',
      points: [
        { x: 50, y: 50 },
        { x: 250, y: 50 },
        { x: 250, y: 194 },
        { x: 66, y: 210 },
        { x: 50, y: 160 },
      ],
    },
  });
  const res = pass.apply({ items: [lower, upper] });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  assert.equal(res.items[0].maskType, 'rounded-rect');
  assert.equal(res.items[1].maskType, 'polygon');
  assert.equal(res.items[1].mask.points.length, 5);

  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 2);
  assert.equal(draws[0].uniforms.u_maskType, 0, 'lower panel composites with the rounded-rect mask');
  assert.equal(draws[1].uniforms.u_maskType, 1, 'upper panel composites with its polygon mask');
  assert.equal(draws[1].uniforms.u_maskPointCount, 5);
  // Sequential live-target snapshots: item 2 copies after item 1 composited.
  assert.equal(env.state.copyHistory.length, 2);
  assert.equal(res.items[0].liveCanvas, true);
  assert.equal(res.items[1].liveCanvas, true);
  assert.ok(res.items.every((i) => i.snapshotFlushed), 'each snapshot flushed before copy');
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('shader sources: composite fragment declares every mask uniform and the texture-backed mask table', () => {
  const source = blurModule.shaderSources.backdropCompositeFragment;
  assert.ok(source.includes('uniform int u_maskType'));
  assert.ok(source.includes('uniform vec4 u_maskData'));
  assert.ok(source.includes('uniform vec4 u_maskRadii'));
  assert.ok(source.includes('uniform int u_maskFillRule'));
  assert.ok(source.includes('uniform int u_maskPointCount'));
  assert.ok(source.includes('uniform sampler2D u_maskPointsTex'));
  assert.ok(source.includes('texelFetch(u_maskPointsTex, ivec2(i % u_maskTexWidth, i / u_maskTexWidth), 0)'));
  assert.equal(source.includes('uniform vec2 u_maskPoints[64]'), false, '64-point uniform array removed (M1476)');
  assert.ok(source.includes('float maskSignedDistance'));
});

// --- M769 round-2 (review rev-m769-r1): P2-1..P2-5 + nits -------------------

test('P2-3: inset number/array/object round radii scale with `scale` (normalize at CSS scale first)', () => {
  const rect = { x: 0, y: 0, width: 100, height: 80 };
  // Number form at scale=2: rect doubles to 200 wide, radii must double to 40
  // (round-1 bug: radii stayed 20 CSS px against the scaled rect).
  const byNumber = normalizeBackdropMask({ type: 'inset', rect, round: 20 }, 2);
  assert.deepEqual(byNumber.rect, [0, 0, 200, 160]);
  assert.deepEqual(byNumber.round.radii, [40, 40, 40, 40]);
  assert.equal(byNumber.round.verticalRadii, null);
  const byArray = normalizeBackdropMask({ type: 'inset', rect, round: [20, 20, 20, 20] }, 2);
  assert.deepEqual(byArray.round.radii, [40, 40, 40, 40]);
  const byRadiiObj = normalizeBackdropMask({ type: 'inset', rect, round: { radii: 20 } }, 2);
  assert.deepEqual(byRadiiObj.round.radii, [40, 40, 40, 40]);
  const byRadiusObj = normalizeBackdropMask({ type: 'inset', rect, round: { radius: 20 } }, 2);
  assert.deepEqual(byRadiusObj.round.radii, [40, 40, 40, 40]);
  // Horizontal quad (the real resolver shape) keeps its correct scaling.
  const byHorizontal = normalizeBackdropMask(
    { type: 'inset', rect, round: { horizontal: [20, 20, 20, 20], vertical: null } },
    2,
  );
  assert.deepEqual(byHorizontal.round.radii, [40, 40, 40, 40]);
  assert.equal(byHorizontal.round.verticalRadii, null, 'uniform corners stay on the circular path');
  // Scale 1 is unchanged.
  assert.deepEqual(normalizeBackdropMask({ type: 'inset', rect, round: 20 }).round.radii, [20, 20, 20, 20]);
});

test('P2-2: elliptical inset corners (horizontal != vertical radii) are honored, vertical-only no longer throws', () => {
  const elliptical = {
    type: 'inset',
    rect: { x: 0, y: 0, width: 100, height: 100 },
    round: { horizontal: [10, 10, 10, 10], vertical: [40, 40, 40, 40] },
  };
  const normalized = normalizeBackdropMask(elliptical);
  assert.deepEqual(normalized.round.radii, [10, 10, 10, 10]);
  assert.deepEqual(normalized.round.verticalRadii, [40, 40, 40, 40]);
  // (2, 2) and (5, 5): outside the rx=10/ry=40 corner ellipse but inside a
  // circular r=10 corner — round-1 dropped the vertical radii and painted 1.
  assert.equal(computeBackdropMaskCoverage(elliptical, 2, 2), 0);
  assert.ok(computeBackdropMaskCoverage(elliptical, 5, 5) < 0.5, 'outside the tall ellipse');
  // (1, 35): inside the tall ellipse (q ~= 0.91).
  assert.equal(computeBackdropMaskCoverage(elliptical, 1, 35), 1);
  // Center and straight edges are unaffected.
  assert.equal(computeBackdropMaskCoverage(elliptical, 50, 50), 1);
  assert.equal(computeBackdropMaskCoverage(elliptical, 50, 2), 1);
  assert.equal(computeBackdropMaskCoverage(elliptical, -5, 50), 0);

  // Vertical-only record (horizontal null): mirrors vertical, never throws.
  const verticalOnly = {
    type: 'inset',
    rect: { x: 0, y: 0, width: 100, height: 100 },
    round: { horizontal: null, vertical: [16, 16, 16, 16] },
  };
  const normalizedVertical = normalizeBackdropMask(verticalOnly, 2);
  assert.deepEqual(normalizedVertical.round.radii, [32, 32, 32, 32]);
  assert.equal(normalizedVertical.round.verticalRadii, null, 'mirrored quads are uniform');
  assert.equal(computeBackdropMaskCoverage(verticalOnly, 50, 50), 1);
  assert.equal(computeBackdropMaskCoverage(verticalOnly, 1, 1), 0, 'cut corner with r=16');

  // Malformed quads still fail closed.
  assert.throws(() => normalizeBackdropMask({
    type: 'inset',
    rect: { x: 0, y: 0, width: 100, height: 100 },
    round: { horizontal: [10, 10, 10, 10], vertical: [10, 10] },
  }), RangeError);
});

test('P2-2 uniforms: elliptical inset uploads u_maskVerticalRadii; uniform inset mirrors radii', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply({
    items: [
      makeItem({
        nodeId: 1,
        mask: {
          type: 'inset',
          rect: { x: 0, y: 0, width: 100, height: 100 },
          round: { horizontal: [10, 10, 10, 10], vertical: [40, 40, 40, 40] },
        },
      }),
      makeItem({
        nodeId: 2,
        mask: {
          type: 'inset',
          rect: { x: 10, y: 20, width: 100, height: 80 },
          round: { horizontal: [12, 12, 12, 12] },
        },
      }),
    ],
  });
  assert.equal(res.ok, true);
  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 2);
  approxArray(draws[0].uniforms.u_maskRadii, [10, 10, 10, 10]);
  approxArray(draws[0].uniforms.u_maskVerticalRadii, [40, 40, 40, 40]);
  approxArray(draws[1].uniforms.u_maskRadii, [12, 12, 12, 12]);
  approxArray(draws[1].uniforms.u_maskVerticalRadii, [12, 12, 12, 12], 1e-9, 'uniform corners mirror');
  assert.equal(env.errors.length, 0);
});

test('nits: garbage fillRule fails closed; zero-radius ellipse/circle paint nothing; offset shifts geometry', () => {
  assert.throws(() => normalizeBackdropMask({
    type: 'polygon',
    fillRule: 'banana',
    points: TRIANGLE.points,
  }), TypeError);
  assert.equal(normalizeBackdropMask({ type: 'polygon', points: TRIANGLE.points }).fillRule, 'nonzero');
  assert.equal(normalizeBackdropMask({ type: 'polygon', fillRule: null, points: TRIANGLE.points }).fillRule, 'nonzero');

  // Degenerate ellipse: coverage 0 even at the exact center (was 0.5).
  assert.equal(
    computeBackdropMaskCoverage({ type: 'ellipse', center: { x: 50, y: 50 }, radiusX: 0, radiusY: 0 }, 50, 50),
    0,
  );
  assert.equal(
    computeBackdropMaskCoverage({ type: 'ellipse', center: { x: 50, y: 50 }, radiusX: 10, radiusY: 0 }, 50, 50),
    0,
  );

  // Offset (scroll shift) in CSS px, applied before scaling.
  const shifted = normalizeBackdropMask(TRIANGLE, 2, { offsetX: 30, offsetY: 40 });
  assert.deepEqual(shifted.points, [[-40, -40], [160, -40], [-40, 120]]);
  assert.equal(computeBackdropMaskCoverage(TRIANGLE, 20, 30, { offsetX: 30, offsetY: 40 }), 0);
  assert.equal(computeBackdropMaskCoverage(TRIANGLE, -10, -10, { offsetX: 30, offsetY: 40 }), 1);
  assert.throws(() => normalizeBackdropMask(TRIANGLE, 1, { offsetX: 'x' }), RangeError);
});

test('P2-1: scrolled stacked panels shift resolved geometry by -scroll (plan viewport and per-call)', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });

  // Layout element at (40, 60); scroll (30, 40) puts its screen bounds at
  // (10, 20). resolvedClipPath is layout coords; bounds are screen coords.
  const overlay = makeItem({
    nodeId: 2,
    bounds: [10, 20, 100, 80],
    radius: 0,
    blur: 5,
    resolvedClipPath: {
      type: 'polygon',
      points: [
        { x: 40, y: 60 },
        { x: 140, y: 60 },
        { x: 40, y: 140 },
      ],
    },
  });
  const res = pass.apply({
    viewport: { width: 400, height: 300, scrollX: 30, scrollY: 40 },
    items: [overlay],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.items[0].mask.points,
    [[10, 20], [110, 20], [10, 100]],
    'mask shifted into the screen frame of bounds',
  );
  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 1);
  assert.equal(draws[0].uniforms.u_maskPointsTex, 1, 'mask sampler points at the dedicated data-texture unit');
  approxArray(uploadedMaskPointXY(env), [10, 20, 110, 20, 10, 100], 1e-9);
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);

  // computeBackdropBlurRegion: per-call scrollX/scrollY does the same shift.
  const geo = computeBackdropBlurRegion(overlay, {
    viewportWidth: 400,
    viewportHeight: 300,
    scrollX: 30,
    scrollY: 40,
  });
  assert.deepEqual(geo.mask.points, [[10, 20], [110, 20], [10, 100]]);

  // Absolute polygon clipPath shifts too; explicit item.mask stays screen-frame
  // unless maskLayoutCoords says otherwise.
  const viaClipPath = computeBackdropBlurRegion(
    makeItem({
      bounds: [10, 20, 100, 80],
      clipPath: { type: 'polygon', points: [{ x: 40, y: 60 }, { x: 140, y: 60 }, { x: 40, y: 140 }] },
    }),
    { viewportWidth: 400, viewportHeight: 300, scrollX: 30, scrollY: 40 },
  );
  assert.deepEqual(viaClipPath.mask.points, [[10, 20], [110, 20], [10, 100]]);
  const viaMask = computeBackdropBlurRegion(
    makeItem({ bounds: [10, 20, 100, 80], mask: TRIANGLE }),
    { viewportWidth: 400, viewportHeight: 300, scrollX: 30, scrollY: 40 },
  );
  assert.deepEqual(viaMask.mask.points, [[10, 20], [110, 20], [10, 100]], 'explicit mask already screen-frame');
  const viaMaskLayout = computeBackdropBlurRegion(
    makeItem({
      bounds: [10, 20, 100, 80],
      maskLayoutCoords: true,
      mask: {
        type: 'polygon',
        points: [{ x: 40, y: 60 }, { x: 140, y: 60 }, { x: 40, y: 140 }],
      },
    }),
    { viewportWidth: 400, viewportHeight: 300, scrollX: 30, scrollY: 40 },
  );
  assert.deepEqual(viaMaskLayout.mask.points, [[10, 20], [110, 20], [10, 100]]);
});

test('M1476/P2-5: 100-point polygon composites; >4096 points fails fast atomically (never skipped)', () => {
  const hundredPoints = Array.from({ length: 100 }, (_, i) => ({
    x: 10 + (i % 10) * 10,
    y: 20 + Math.floor(i / 10) * 10,
  }));
  // 100 points normalize and pass validation (the old 64-point cap is gone).
  const normalized = normalizeBackdropMask({ type: 'polygon', points: hundredPoints });
  assert.equal(normalized.points.length, 100);
  const geo = computeBackdropBlurRegion(
    makeItem({ resolvedClipPath: { type: 'polygon', points: hundredPoints } }),
    { viewportWidth: 400, viewportHeight: 300 },
  );
  assert.equal(geo.skipped, false);
  assert.equal(geo.reason, null);
  assert.equal(geo.maskOversize, false);
  assert.equal(geo.maskType, 'polygon');
  assert.equal(geo.mask.points.length, 100);
  assert.equal(geo.maskPointCount, 100);

  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply({
    items: [
      makeItem({ nodeId: 1, resolvedClipPath: { type: 'polygon', points: hundredPoints } }),
      makeItem({ nodeId: 2, resolvedClipPath: TRIANGLE }),
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  assert.equal(res.skippedCount, 0);
  assert.equal(res.items[0].skipped, false);
  assert.equal(res.items[0].maskType, 'polygon');
  assert.equal(res.items[0].mask.points.length, 100);
  assert.equal(res.items[0].maskPointCount, 100);
  assert.equal(res.items[1].maskType, 'polygon');
  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 2, 'both items composite (no mask-polygon-too-large skip)');
  assert.equal(draws[0].uniforms.u_maskPointCount, 100);
  assert.equal(draws[0].uniforms.u_maskPointsTex, 1);
  const uploadData = env.callsTo('texImage2D')[0].args[8];
  assert.equal(uploadData[64 * 4], hundredPoints[64].x, 'vertex 64 beyond the old 64-point cap uploaded');
  assert.equal(uploadData[64 * 4 + 1], hundredPoints[64].y);
  assert.equal(uploadData[99 * 4], hundredPoints[99].x, 'last vertex uploaded');
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);

  // Above the 4096-point domain ceiling: fail fast with a structured error,
  // zero GL work, never a per-item skip and never an unmasked blur.
  const manyPoints = Array.from({ length: MAX_MASK_POINTS + 1 }, (_, i) => ({
    x: 10 + (i % 64) * 10,
    y: 20 + Math.floor(i / 64) * 10,
  }));
  assert.throws(
    () => normalizeBackdropMask({ type: 'polygon', points: manyPoints }),
    RangeError,
  );
  assert.throws(
    () => computeBackdropBlurRegion(
      makeItem({ resolvedClipPath: { type: 'polygon', points: manyPoints } }),
      { viewportWidth: 400, viewportHeight: 300 },
    ),
    (err) => err.name === 'BackdropBlurPassError'
      && err.code === BACKDROP_BLUR_ERROR_CODES.MASK_POINTS_EXCEEDED
      && err.pointCount === MAX_MASK_POINTS + 1,
  );

  const env2 = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env2.gl.viewport(0, 0, 400, 300);
  const pool2 = createFboPool({ gl: env2.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass2 = createBackdropBlurPass({ gl: env2.gl, fboPool: pool2 });
  assert.throws(
    () => pass2.apply({
      items: [
        makeItem({ nodeId: 1, resolvedClipPath: TRIANGLE }),
        makeItem({ nodeId: 2, resolvedClipPath: { type: 'polygon', points: manyPoints } }),
      ],
    }),
    (err) => err.name === 'BackdropBlurPassError'
      && err.code === BACKDROP_BLUR_ERROR_CODES.MASK_POINTS_EXCEEDED,
  );
  const compositeProg2 = createCompositePrograms(env2.gl).composite;
  assert.equal(env2.drawsWithProgram(compositeProg2).length, 0, 'atomic pre-validation: no sibling drawn');
  assert.equal(env2.state.copyHistory.length, 0, 'no snapshot copy before the overflow rejection');

  assert.throws(
    () => pass2.apply(
      {
        items: [
          makeItem({ nodeId: 1 }),
          makeItem({ nodeId: 2, resolvedClipPath: { type: 'polygon', points: manyPoints } }),
        ],
      },
      { throwOnError: false },
    ),
    (err) => err
      && err.name === 'BackdropBlurPassError'
      && err instanceof RangeError
      && err.code === BACKDROP_BLUR_ERROR_CODES.MASK_POINTS_EXCEEDED
      && err.cause
      && /4097 points, exceeding the 4096 point domain ceiling/.test(String(err.cause.message)),
    'throwOnError:false still throws MASK_POINTS_EXCEEDED with RangeError cause',
  );
  assert.equal(env2.drawsWithProgram(compositeProg2).length, 0, 'no unmasked blur drawn');
  assert.equal(env2.state.copyHistory.length, 0);
});

test('P2-4: backdropBlurs input carries the mask when present; bare mirror stays rounded-rect (documented)', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });

  // backdropBlurs entries carrying resolvedClipPath composite masked, exactly
  // like the same entry under items.
  const maskedMirror = [{
    nodeId: 7,
    itemIndex: 0,
    bounds: [10, 20, 100, 80],
    rect: [10, 20, 100, 80],
    radius: [8, 8, 8, 8],
    blur: 4,
    opacity: 1,
    resolvedClipPath: TRIANGLE,
  }];
  const res = pass.apply({ backdropBlurs: maskedMirror });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].maskType, 'polygon');
  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 1);
  assert.equal(draws[0].uniforms.u_maskType, 1);
  assert.equal(draws[0].uniforms.u_maskPointCount, 3);

  // A bare render-plan mirror (no mask fields) composites the legacy
  // rounded-rect mask — the documented dual-path behavior pinned here so it
  // is a chosen contract, and render-plan builds the mirror that way.
  const bareMirror = [{
    nodeId: 7,
    itemIndex: 0,
    bounds: [10, 20, 100, 80],
    rect: [10, 20, 100, 80],
    radius: [8, 8, 8, 8],
    blur: 4,
    opacity: 1,
  }];
  const res2 = pass.apply({ backdropBlurs: bareMirror });
  assert.equal(res2.ok, true);
  assert.equal(res2.items[0].mask, null);
  assert.equal(res2.items[0].maskType, 'rounded-rect');
  assert.equal(env.errors.length, 0);
});

test('shader sources (round-2): vertical radii uniform, polygon guard, degenerate ellipse', () => {
  const source = blurModule.shaderSources.backdropCompositeFragment;
  assert.ok(source.includes('uniform vec4 u_maskVerticalRadii'));
  assert.ok(source.includes('u_maskPointCount < 3'), 'pointCount 0 with type 1 must not index u_maskPoints[-1]');
  assert.ok(source.includes('radii.x <= 0.0 || radii.y <= 0.0'));
});
