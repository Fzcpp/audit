import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockGL, GL_CONSTANTS as GL, approxEqual, approxArray } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import * as blurModule from '../../src/air-composite/blur.mjs';
import {
  createBackdropBlurPass,
  computeBackdropBlurRegion,
  BACKDROP_BLUR_ERROR_CODES,
} from '../../src/air-composite/backdrop-blur-pass.mjs';
import { resolveBoxRadii } from '../../src/air-runtime/render-plan-style.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

// M1489: backdrop-filter rounded border clip no bleed.
//
// The composite-back SDF used to (1) evaluate its rounded box over the
// clipRect/viewport-clipped region and normalize radii against that clipped
// region, (2) pick a single scalar corner radius through the cornerRadiusFor
// heuristic (radii.x seeded), and (3) have no elliptical rx/ry path at all.
// Clipped pills, bottom-rounded bars ([0, 0, r, r]) and unequal per-corner
// radii therefore painted blurred backdrop OUTSIDE the element's real rounded
// outline ("faint backdrop bleed behind AIR bottom bar"). These tests pin:
//   - the rounded-rect SDF frame stays the element's unclipped scaled bounds
//     (u_shapeRect) while u_rect stays the clipped composite region;
//   - exact per-corner elliptical rounded-box coverage in JS + GLSL;
//   - clipRect intersection and scroll offsets never distort the mask;
//   - multi-item lists keep each item's own mask;
//   - the radius-0 fast path is unchanged.

const {
  computeBackdropRoundedRectCoverage,
  computeBackdropMaskCoverage,
  backdropFilterPassPlan,
  createCompositePrograms,
  shaderSources,
  runBackdropPass,
} = blurModule;

function makeItem(overrides = {}) {
  return {
    kind: 8,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [50, 100, 200, 60],
    radius: 30,
    blur: 8,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function makeEnv(width = 400, height = 300) {
  const env = createMockGL({ defaultViewportWidth: width, defaultViewportHeight: height });
  env.gl.viewport(0, 0, width, height);
  return env;
}

function runPass(items, options = {}) {
  const {
    width = 400,
    height = 300,
    applyOptions = undefined,
    passOptions = {},
  } = options;
  const env = makeEnv(width, height);
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, ...passOptions });
  const input = Array.isArray(items) ? { items } : items;
  const res = pass.apply(input, applyOptions);
  const compProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compProg);
  return { env, pool, pass, res, draws };
}

// Mirrors BACKDROP_COMPOSITE_FRAGMENT main(): discard outside u_rect, then
// maskSignedDistance(frag) -> coverage = clamp(0.5 - d) driven by the RECORDED
// uniforms of the real composite draw.
function coverageFromUniforms(u, x, y) {
  const clip = u.u_rect;
  if (x < clip[0] || y < clip[1] || x > clip[0] + clip[2] || y > clip[1] + clip[3]) return 0;
  if (u.u_maskType === 0) {
    const shape = u.u_shapeRect || u.u_rect;
    const opts = u.u_radiusY ? { verticalRadii: u.u_radiusY } : {};
    return computeBackdropRoundedRectCoverage(shape, u.u_radius, x, y, opts);
  }
  if (u.u_maskType === 2) {
    const radii = u.u_maskRadii;
    const vertical = u.u_maskVerticalRadii || radii;
    return computeBackdropRoundedRectCoverage(u.u_maskData, radii, x, y, { verticalRadii: vertical });
  }
  throw new Error(`coverageFromUniforms: unexpected maskType ${u.u_maskType}`);
}

function uploadedMaskPoints(env, count) {
  const calls = env.callsTo('texImage2D');
  assert.ok(calls.length > 0, 'mask point data texture upload recorded');
  const data = calls[calls.length - 1].args[8];
  assert.ok(data instanceof Float32Array, 'mask point upload carries a Float32Array');
  const points = [];
  for (let i = 0; i < count; i += 1) points.push([data[i * 4], data[i * 4 + 1]]);
  return points;
}

function stripGlslComments(source) {
  return String(source).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

test('pill 200x60 r30: inside painted, rounded corner outside bbox point NOT painted (no blurred backdrop bleed)', () => {
  const { res, draws, env } = runPass([makeItem()]);
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.equal(draws.length, 1);
  const u = draws[0].uniforms;
  assert.equal(u.u_maskType, 0);
  approxArray(u.u_rect, [50, 100, 200, 60], 1e-9);
  approxArray(u.u_shapeRect, [50, 100, 200, 60], 1e-9);
  approxArray(u.u_radius, [30, 30, 30, 30], 1e-9);
  approxArray(u.u_radiusY, [30, 30, 30, 30], 1e-9);
  // Center and straight-edge band inside the pill.
  assert.equal(coverageFromUniforms(u, 150, 130), 1);
  assert.equal(coverageFromUniforms(u, 57, 130), 1, 'left straight band of the capsule');
  assert.equal(coverageFromUniforms(u, 160, 102), 1, 'top straight band between the corner arcs');
  // Corner pixels inside the element bounding box but outside the rounded pill.
  assert.equal(coverageFromUniforms(u, 51, 101), 0, 'top-left bbox corner outside the pill');
  assert.equal(coverageFromUniforms(u, 60, 103), 0, 'inside bbox, outside the TL arc');
  assert.equal(coverageFromUniforms(u, 249, 159), 0, 'bottom-right bbox corner outside the pill');
  // Inside near the arc.
  assert.equal(coverageFromUniforms(u, 65, 108), 1, 'inside the TL arc');
  assert.deepEqual(env.errors, []);
});

test('pill clipped by viewport bottom keeps full shapeRect + radius 30 (old clipped-region radius 15 bled at corners)', () => {
  const { res, draws, env } = runPass([makeItem({ bounds: [50, 270, 200, 60] })]);
  assert.equal(res.ok, true);
  const u = draws[0].uniforms;
  approxArray(u.u_rect, [50, 270, 200, 30], 1e-9, 'clipped composite region ends at viewport bottom');
  approxArray(u.u_shapeRect, [50, 270, 200, 60], 1e-9, 'SDF frame is the unclipped element bounds');
  approxArray(u.u_radius, [30, 30, 30, 30], 1e-9, 'radius normalized against element 60px height, not clipped 30px');
  approxArray(u.u_radiusY, [30, 30, 30, 30], 1e-9);
  // Point (60, 272): inside the old clipped box [50,270,200,30] r=15 SDF (probe showed paint)
  // but outside the real 200x60 capsule's top-left arc (center (80,300), r 30).
  assert.ok(
    computeBackdropRoundedRectCoverage([50, 270, 200, 30], 15, 60, 272) > 0.5,
    'old clipped-region SDF painted this point (the bleed)',
  );
  assert.equal(coverageFromUniforms(u, 60, 272), 0, 'no blurred backdrop outside the real pill outline');
  assert.equal(coverageFromUniforms(u, 150, 285), 1, 'center of visible strip painted');
  assert.equal(coverageFromUniforms(u, 150, 299.5), 1, 'inside clip region');
  assert.equal(coverageFromUniforms(u, 150, 301), 0, 'outside viewport-clipped u_rect discarded');
  assert.deepEqual(env.errors, []);
});

test('60x60 r30 clipped to a 10px strip: corners outside the true circle stay unpainted', () => {
  const { res, draws } = runPass([
    makeItem({ bounds: [50, 80, 60, 60], radius: 30, clipRect: [0, 120, 400, 10] }),
  ]);
  assert.equal(res.ok, true);
  const u = draws[0].uniforms;
  approxArray(u.u_rect, [50, 120, 60, 10], 1e-9);
  approxArray(u.u_shapeRect, [50, 80, 60, 60], 1e-9);
  approxArray(u.u_radius, [30, 30, 30, 30], 1e-9);
  // (54, 129.5) = local (4, 49.5) of the 60x60 circle: outside the real r=30
  // circle (hypot(26, 19.5) = 32.5) but inside the old clipped box 60x10 r=5 SDF.
  assert.ok(
    computeBackdropRoundedRectCoverage([50, 120, 60, 10], 5, 54, 129.5) > 0.5,
    'old clamped-radius box painted this strip corner',
  );
  assert.equal(coverageFromUniforms(u, 54, 129.5), 0, 'strip corner outside real circle not painted');
  assert.equal(coverageFromUniforms(u, 80, 125), 1, 'circle interior at top of the strip painted');
});

test('elliptical border-radius 50% / 25% (rx=100, ry=15 on 200x60) clips to the ellipse, not a collapsed circle', () => {
  const pairs = [[100, 15], [100, 15], [100, 15], [100, 15]];
  const { res, draws } = runPass([makeItem({ radius: pairs })]);
  assert.equal(res.ok, true);
  const u = draws[0].uniforms;
  approxArray(u.u_shapeRect, [50, 100, 200, 60], 1e-9);
  approxArray(u.u_radius, [100, 100, 100, 100], 1e-9, 'horizontal % resolved against width');
  approxArray(u.u_radiusY, [15, 15, 15, 15], 1e-9, 'vertical % resolved against height');
  approxArray(res.items[0].radius, [100, 100, 100, 100], 1e-9);
  approxArray(res.items[0].verticalRadii, [15, 15, 15, 15], 1e-9);
  // (65, 105.5) = local (15, 5.5): OUTSIDE the rx100/ry15 corner ellipse
  // (q = hypot(0.85, 0.6333) = 1.06) but INSIDE the collapsed scalar capsule
  // r=min(rx, ry)=30 that render-plan emits today.
  assert.equal(
    computeBackdropRoundedRectCoverage([50, 100, 200, 60], 30, 65, 105.5),
    1,
    'collapsed scalar r=30 capsule would paint this point',
  );
  assert.equal(coverageFromUniforms(u, 65, 105.5), 0, 'true ellipse corner is not painted');
  assert.equal(coverageFromUniforms(u, 110, 105), 1, 'inside the ellipse (local (60,5)) on the top edge');
  assert.equal(coverageFromUniforms(u, 150, 103), 1, 'top straight band at x=100');
  assert.equal(coverageFromUniforms(u, 150, 130), 1, 'center');
  assert.equal(coverageFromUniforms(u, 52, 130), 1, 'rx=100 ellipse touches the left edge at mid-height');
  approxEqual(coverageFromUniforms(u, 50, 124), 0.5, 1e-9, 'left edge point above mid-height is on the boundary');
});

test('elliptical radius object forms { radii, verticalRadii }, { horizontal, vertical } and corner pairs upload identical quads', () => {
  const pair = [100, 15];
  const { res, draws } = runPass([
    makeItem({ nodeId: 1, radius: [[100, 15], [100, 15], [100, 15], [100, 15]] }),
    makeItem({ nodeId: 2, radius: { radii: [100, 100, 100, 100], verticalRadii: [15, 15, 15, 15] } }),
    makeItem({ nodeId: 3, radius: { horizontal: [100, 100, 100, 100], vertical: [15, 15, 15, 15] } }),
    makeItem({ nodeId: 4, radius: { topLeft: pair, topRight: pair, bottomRight: pair, bottomLeft: pair } }),
    makeItem({ nodeId: 5, radius: [{ rx: 100, ry: 15 }, { rx: 100, ry: 15 }, { rx: 100, ry: 15 }, { rx: 100, ry: 15 }] }),
  ]);
  assert.equal(res.ok, true);
  assert.equal(draws.length, 5);
  for (const draw of draws) {
    approxArray(draw.uniforms.u_radius, [100, 100, 100, 100], 1e-9);
    approxArray(draw.uniforms.u_radiusY, [15, 15, 15, 15], 1e-9);
  }
});

test('per-corner asymmetric circular radii [0, 20, 20, 0]: right-rounded corners are honored (cornerRadiusFor heuristic bled)', () => {
  const { res, draws } = runPass([
    makeItem({ bounds: [50, 100, 100, 60], radius: [0, 20, 20, 0] }),
  ]);
  assert.equal(res.ok, true);
  const u = draws[0].uniforms;
  approxArray(u.u_radius, [0, 20, 20, 0], 1e-9);
  approxArray(u.u_radiusY, [0, 20, 20, 0], 1e-9);
  // Top-right bbox corner (local 98,2): the old cornerRadiusFor heuristic
  // seeded r = radii.x = 0 and returned a square corner (coverage 1).
  assert.equal(coverageFromUniforms(u, 148, 102), 0, 'TR rounded corner cuts the bbox bleed point');
  assert.equal(coverageFromUniforms(u, 148, 158), 0, 'BR rounded corner cuts the bbox point');
  assert.equal(coverageFromUniforms(u, 148, 130), 1, 'right straight edge mid-height');
  assert.equal(coverageFromUniforms(u, 52, 102), 1, 'TL is square by declaration');
  assert.equal(coverageFromUniforms(u, 52, 158), 1, 'BL is square by declaration');
  assert.equal(coverageFromUniforms(u, 135, 110), 1, 'inside the TR arc');
});

test('bottom-rounded bar [0, 0, 30, 30] on 200x60: bottom corners cut, top corners square (resolved box radii)', () => {
  const bounds = [20, 60, 200, 60];
  const { radius } = resolveBoxRadii({ radiusRaw: '0 0 30px 30px' }, { w: bounds[2], h: bounds[3] });
  assert.deepEqual(radius, [0, 0, 30, 30]);
  const item = makeItem({ nodeId: 2, bounds, radius, blur: 10 });
  const plan = { viewport: { width: 400, height: 300, dpr: 1 }, items: [item] };

  const env = makeEnv(400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.composite({ viewport: plan.viewport, plan });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  const draws = env.drawsWithProgram(createCompositePrograms(env.gl).composite);
  assert.equal(draws.length, 1);
  const u = draws[0].uniforms;
  approxArray(u.u_shapeRect, [20, 60, 200, 60], 1e-9);
  approxArray(u.u_radius, [0, 0, 30, 30], 1e-9);
  // Bottom-right corner pixel inside the bar's bbox but outside the rounded
  // corner: with the old radii.x=0-seeded heuristic this painted coverage 1.
  assert.equal(coverageFromUniforms(u, 218, 118), 0, 'bottom-right rounded corner not bled');
  assert.equal(coverageFromUniforms(u, 22, 118), 0, 'bottom-left rounded corner not bled');
  assert.equal(coverageFromUniforms(u, 218, 62), 1, 'top-right corner is square by declaration');
  assert.equal(coverageFromUniforms(u, 22, 62), 1, 'top-left square corner painted');
  assert.equal(coverageFromUniforms(u, 120, 118), 1, 'bottom straight edge painted');
  assert.deepEqual(env.errors, []);
});

test('clipRect intersection clips left/right/top/bottom backdrop output while shapeRect and radius stay the element bounds', () => {
  const bounds = [50, 50, 200, 60];
  const cases = [
    { label: 'left', clipRect: [70, 0, 400, 300], expected: [70, 50, 180, 60], outside: [60, 80], inside: [90, 80] },
    { label: 'right', clipRect: [0, 0, 230, 300], expected: [50, 50, 180, 60], outside: [240, 80], inside: [210, 80] },
    { label: 'top', clipRect: [0, 70, 400, 300], expected: [50, 70, 200, 40], outside: [150, 60], inside: [150, 90] },
    { label: 'bottom', clipRect: [0, 0, 400, 90], expected: [50, 50, 200, 40], outside: [150, 100], inside: [150, 80] },
  ];
  for (const entry of cases) {
    const { res, draws } = runPass([makeItem({ bounds, radius: 30, clipRect: entry.clipRect })]);
    assert.equal(res.ok, true, `${entry.label}: ok`);
    const u = draws[0].uniforms;
    approxArray(u.u_rect, entry.expected, 1e-9, `${entry.label}: clipped composite region`);
    approxArray(u.u_shapeRect, bounds, 1e-9, `${entry.label}: SDF frame stays the unclipped element`);
    approxArray(u.u_radius, [30, 30, 30, 30], 1e-9, `${entry.label}: radius unchanged by clipping`);
    approxArray(u.u_radiusY, [30, 30, 30, 30], 1e-9, `${entry.label}: vertical radius unchanged`);
    assert.equal(coverageFromUniforms(u, entry.outside[0], entry.outside[1]), 0, `${entry.label}: clipped-out point not painted`);
    assert.equal(coverageFromUniforms(u, entry.inside[0], entry.inside[1]), 1, `${entry.label}: inside point painted`);
  }
});

test('clipped pill coverage equals unclipped pill coverage everywhere inside the clip region; clip edges cut straight', () => {
  const full = runPass([makeItem({ bounds: [50, 50, 200, 60], radius: 30 })]);
  const clipped = runPass([makeItem({ bounds: [50, 50, 200, 60], radius: 30, clipRect: [70, 70, 160, 30] })]);
  const uf = full.draws[0].uniforms;
  const uc = clipped.draws[0].uniforms;
  approxArray(uc.u_rect, [70, 70, 160, 30], 1e-9);
  for (let y = 70; y <= 100; y += 2.5) {
    for (let x = 70; x <= 230; x += 2.5) {
      approxEqual(
        coverageFromUniforms(uc, x, y),
        coverageFromUniforms(uf, x, y),
        1e-12,
        `coverage parity at (${x}, ${y})`,
      );
    }
  }
  // (60, 80) is inside the unclipped pill's left straight band but outside the clipRect.
  assert.equal(coverageFromUniforms(uf, 60, 80), 1);
  assert.equal(coverageFromUniforms(uc, 60, 80), 0);
  // Hard cut at the clip boundary: the corner touching the clip rect keeps
  // the element's own arc coverage, and points above the clip top edge are cut.
  approxEqual(
    coverageFromUniforms(uc, 70, 70),
    coverageFromUniforms(uf, 70, 70),
    1e-12,
    'clip edge preserves the element arc coverage',
  );
  assert.equal(coverageFromUniforms(uc, 70, 69.5), 0, 'outside the clipped rect top edge');
  assert.ok(coverageFromUniforms(uf, 70, 69.5) > 0, 'the unclipped item paints that point');
});

test('scroll offset applied once: resolvedClipPath (layout coords) shifts by -scroll once, rounded rect stays screen bounds', () => {
  const scrollX = 120;
  const scrollY = 80;
  const viewport = { width: 400, height: 300, dpr: 1, scrollX, scrollY };
  // Layout element at (140, 180), size 200x60 -> screen bounds (20, 100, 200, 60).
  const layoutPolygon = {
    type: 'polygon',
    points: [
      { x: 140, y: 180 },
      { x: 340, y: 180 },
      { x: 340, y: 240 },
      { x: 140, y: 240 },
    ],
  };
  const item = makeItem({
    nodeId: 7,
    bounds: [20, 100, 200, 60],
    radius: 30,
    blur: 8,
    resolvedClipPath: layoutPolygon,
  });
  const plan = { items: [item], viewport };
  const env = makeEnv(400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.composite({ viewport, plan });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  const expectedPoints = [[20, 100], [220, 100], [220, 160], [20, 160]];
  assert.deepEqual(res.items[0].mask.points, expectedPoints, 'mask shifted into the screen frame exactly once');
  const draws = env.drawsWithProgram(createCompositePrograms(env.gl).composite);
  assert.equal(draws.length, 1);
  const u = draws[0].uniforms;
  assert.equal(u.u_maskType, 1);
  assert.equal(u.u_maskPointCount, 4);
  assert.deepEqual(uploadedMaskPoints(env, 4), expectedPoints, 'uploaded polygon points are shifted once');
  // Not shifted twice (that would be [-100, 20]...) and the rounded-rect frame is not shifted by scroll again.
  assert.notDeepEqual(uploadedMaskPoints(env, 4)[0], [-100, 20]);
  approxArray(u.u_shapeRect, [20, 100, 200, 60], 1e-9, 'rounded-box frame stays the scroll-subtracted screen bounds');
  approxArray(u.u_rect, [20, 100, 200, 60], 1e-9);
  approxArray(u.u_radius, [30, 30, 30, 30], 1e-9);

  // Per-call scrollX/scrollY produces the identical coordinates (no double shift, same precedence).
  const env2 = makeEnv(400, 300);
  const pool2 = createFboPool({ gl: env2.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass2 = createBackdropBlurPass({ gl: env2.gl, fboPool: pool2 });
  const res2 = pass2.apply(
    { items: [item], viewport: { width: 400, height: 300, dpr: 1 } },
    { scrollX, scrollY },
  );
  assert.equal(res2.ok, true);
  assert.deepEqual(res2.items[0].mask.points, expectedPoints, 'per-call scroll shifts by exactly the same -scroll');
  assert.deepEqual(uploadedMaskPoints(env2, 4), expectedPoints);
});

test('scroll offset does not shift the rounded-rect mask at all (bounds are already screen coords)', () => {
  const viewport = { width: 400, height: 300, dpr: 1, scrollX: 120, scrollY: 80 };
  const plan = { items: [makeItem({ bounds: [20, 100, 200, 60], radius: 30 })], viewport };
  const env = makeEnv(400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.composite({ viewport, plan });
  assert.equal(res.ok, true);
  const u = env.drawsWithProgram(createCompositePrograms(env.gl).composite)[0].uniforms;
  assert.equal(u.u_maskType, 0);
  approxArray(u.u_radius, [30, 30, 30, 30], 1e-9, 'radius untouched by scroll');
  // Coverage evaluated at the on-screen element frame, not at layout coordinates.
  assert.equal(coverageFromUniforms(u, 150, 130), 1, 'screen center painted');
  assert.equal(coverageFromUniforms(u, 22, 102), 0, 'screen corner outside pill not painted');
  assert.equal(coverageFromUniforms(u, 150 + 120, 130 + 80), 0, 'layout-offset point is outside the composite');
  approxEqual(computeBackdropRoundedRectCoverage([20, 100, 200, 60], 30, 22, 102), 0, 1e-12);
});

test('multi-item backdrop list: rounded item does not bleed into neighbor item; each draw keeps its own mask', () => {
  const itemA = makeItem({ nodeId: 1, bounds: [20, 20, 120, 60], radius: 30 });
  const itemB = makeItem({ nodeId: 2, bounds: [100, 20, 120, 60], radius: 12 });
  const { res, draws, env } = runPass([itemA, itemB]);
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  assert.deepEqual(res.items.map((entry) => entry.nodeId), [1, 2]);
  assert.equal(draws.length, 2);
  assert.equal(env.state.copyHistory.length, 2, 'sequential live snapshots in paint order');
  const ua = draws[0].uniforms;
  const ub = draws[1].uniforms;
  approxArray(ua.u_shapeRect, [20, 20, 120, 60], 1e-9);
  approxArray(ua.u_radius, [30, 30, 30, 30], 1e-9);
  approxArray(ub.u_shapeRect, [100, 20, 120, 60], 1e-9);
  approxArray(ub.u_radius, [12, 12, 12, 12], 1e-9);
  // (119.5, 20.5): outside item A's right pill arc (A local (99.5, 0.5): q = hypot(0.3167, -0.9833) = 1.033 > 1)
  // but on item B's top straight edge (B local (19.5, 0.5)).
  assert.equal(coverageFromUniforms(ua, 119.5, 20.5), 0, 'item A does not paint outside its rounded pill');
  assert.equal(coverageFromUniforms(ub, 119.5, 20.5), 1, 'item B paints its own box at that point');
  // (60, 50) is inside item A and left of item B's bounds.
  assert.equal(coverageFromUniforms(ua, 60, 50), 1);
  assert.equal(coverageFromUniforms(ub, 60, 50), 0, 'item B mask stays within item B shape rect');
  assert.deepEqual(env.errors, []);
});

test('non-rounded rect fast path unchanged: radius 0 keeps square corners, zero radius uniforms and shapeRect === u_rect', () => {
  const { res, draws } = runPass([makeItem({ radius: 0 })]);
  assert.equal(res.ok, true);
  assert.deepEqual(res.items[0].radius, [0, 0, 0, 0]);
  assert.deepEqual(res.items[0].verticalRadii, [0, 0, 0, 0]);
  const u = draws[0].uniforms;
  approxArray(u.u_radius, [0, 0, 0, 0], 1e-9);
  approxArray(u.u_radiusY, [0, 0, 0, 0], 1e-9);
  approxArray(u.u_shapeRect, [50, 100, 200, 60], 1e-9);
  approxArray(u.u_rect, [50, 100, 200, 60], 1e-9);
  assert.equal(coverageFromUniforms(u, 51, 101), 1, 'bbox corner painted (square)');
  assert.equal(coverageFromUniforms(u, 249, 159), 1, 'opposite bbox corner painted');
  assert.equal(coverageFromUniforms(u, 49.5, 130), 0, 'outside bounds discarded');

  // Direct region-only runBackdropPass call (no shapeRect) defaults shapeRect to the clamped rect
  // and uploads zero vertical radii.
  const env = makeEnv(400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const direct = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    region: [20, 30, 160, 90],
    blurPx: 0,
    viewportWidth: 400,
    viewportHeight: 300,
  });
  const directDraw = env.state.drawHistory.find((d) => d.uniforms.u_rect && d.uniforms.u_window);
  assert.ok(directDraw, 'direct composite draw recorded');
  assert.equal(direct.passCount, 1, 'blur(0) emits only the composite draw');
  approxArray(directDraw.uniforms.u_rect, [20, 30, 160, 90], 1e-12);
  approxArray(directDraw.uniforms.u_shapeRect, [20, 30, 160, 90], 1e-12);
  approxArray(directDraw.uniforms.u_radius, [0, 0, 0, 0], 1e-12);
  approxArray(directDraw.uniforms.u_radiusY, [0, 0, 0, 0], 1e-12);
  assert.equal(coverageFromUniforms(directDraw.uniforms, 20.5, 30.5), 1, 'direct radius-0 corner painted');
});

test('shader source contract: exact elliptical rounded-box SDF over u_shapeRect/u_radius/u_radiusY; heuristic removed; M1476 preserved', () => {
  const source = shaderSources.backdropCompositeFragment;
  const code = stripGlslComments(source);
  assert.ok(source.includes('uniform vec4 u_shapeRect;'), 'declares u_shapeRect');
  assert.ok(source.includes('uniform vec4 u_radiusY;'), 'declares u_radiusY');
  assert.ok(code.includes('float ellipseCornerSignedDistance('), 'per-corner ellipse distance helper present');
  assert.ok(code.includes('float roundedBoxEllipticalSdf('), 'rounded box elliptical SDF present');
  assert.equal(code.includes('cornerRadiusFor'), false, 'single-radius cornerRadiusFor heuristic removed from the composite shader');
  assert.ok(code.includes('roundedBoxEllipticalSdf(p - u_shapeRect.xy, u_shapeRect.zw, u_radius, u_radiusY)'), 'maskType 0 SDF uses unclipped shapeRect + both radius quads');
  assert.ok(code.includes('roundedBoxEllipticalSdf(p - u_maskData.xy, u_maskData.zw, u_maskRadii, u_maskVerticalRadii)'), 'inset mask shares the same elliptical SDF');
  // M1263/M1476 pinned lines stay intact.
  assert.ok(code.includes('float coverage = clamp(0.5 - d, 0.0, 1.0);'));
  assert.ok(source.includes('uniform sampler2D u_maskPointsTex'));
  assert.ok(source.includes('texelFetch(u_maskPointsTex, ivec2(i % u_maskTexWidth, i / u_maskTexWidth), 0)'));
  assert.ok(source.includes('if (u_maskData.z <= 0.0) return 1e9;'), 'circle degenerate guard preserved');

  const env = makeEnv(400, 300);
  const programs = createCompositePrograms(env.gl);
  const uniformNames = Array.from(programs.composite.uniforms.keys());
  assert.ok(uniformNames.includes('u_shapeRect'));
  assert.ok(uniformNames.includes('u_radiusY'));
  assert.ok(uniformNames.includes('u_maskPointsTex'));
});

test('M1434 bucketed snapshot padY: rounded-rect shapeRect and radii shift into the virtual padded frame', () => {
  const CONTENT_W = 1000;
  const CONTENT_H = 900;
  const TEX_W = 1024;
  const TEX_H = 928;
  const PAD_TOP = TEX_H - CONTENT_H;
  const VIEWPORT = { width: CONTENT_W, height: CONTENT_H, dpr: 1 };
  const env = createMockGL({ defaultViewportWidth: CONTENT_W, defaultViewportHeight: CONTENT_H });
  env.gl.viewport(0, 0, CONTENT_W, CONTENT_H);
  const pool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  // Bottom bar extending past the viewport bottom: clipped region is 80px high,
  // the element's rounded-box frame is 160px high.
  const item = makeItem({
    nodeId: 3,
    bounds: [50, 820, 460, 160],
    rect: [50, 820, 460, 160],
    radius: 24,
    blur: 0,
    clipRect: null,
  });
  const ctx = { viewport: VIEWPORT, backdropItems: [{ item, itemIndex: 0 }] };
  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  assert.equal(snap.sourceWidth, TEX_W);
  assert.equal(snap.sourceHeight, TEX_H);
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.deepEqual(env.errors, []);
  const composite = env.state.drawHistory[env.state.drawHistory.length - 1];
  approxArray(composite.uniforms.u_rect, [50, 820 + PAD_TOP, 460, 80], 1e-9, 'clipped region rides the padded frame');
  approxArray(composite.uniforms.u_shapeRect, [50, 820 + PAD_TOP, 460, 160], 1e-9, 'shapeRect rides the same padded shift');
  approxArray(composite.uniforms.u_radius, [24, 24, 24, 24], 1e-9);
  approxArray(composite.uniforms.u_radiusY, [24, 24, 24, 24], 1e-9);
  assert.deepEqual(composite.viewport, [0, 0, CONTENT_W, TEX_H]);
  assert.equal(pool.getStats().inUse, 0, 'present already released the snapshot lease');
  pass.dispose();
});

test('computeBackdropBlurRegion: clipped pill keeps full shapeRect and unclipped radius; elliptical pairs normalize per axis', () => {
  const geo = computeBackdropBlurRegion(
    makeItem({ bounds: [50, 270, 200, 60], radius: 30, blur: 8 }),
    { viewportWidth: 400, viewportHeight: 300 },
  );
  assert.equal(geo.skipped, false);
  approxArray(geo.region, [50, 270, 200, 30], 1e-9);
  approxArray(geo.shapeRect, [50, 270, 200, 60], 1e-9);
  approxArray(geo.radius, [30, 30, 30, 30], 1e-9);
  approxArray(geo.verticalRadii, [30, 30, 30, 30], 1e-9);

  // Elliptical pairs resolve against element width/height (scale 2 doubles both).
  const scaled = computeBackdropBlurRegion(
    makeItem({
      bounds: [20, 60, 200, 60],
      radius: [[50, 7.5], [50, 7.5], [50, 7.5], [50, 7.5]],
      blur: 8,
    }),
    { scale: 2, viewportWidth: 800, viewportHeight: 600 },
  );
  assert.deepEqual(scaled.shapeRect, [40, 120, 400, 120]);
  approxArray(scaled.radius, [100, 100, 100, 100], 1e-9, 'rx scaled by 2 (50 CSS px -> 100 device px, <= w/2=200)');
  approxArray(scaled.verticalRadii, [15, 15, 15, 15], 1e-9, 'ry scaled by 2 (7.5 -> 15, <= h/2=60)');

  // Per-axis clamp: rx may exceed min(w,h)/2 when the vertical axis is smaller.
  const clamped = computeBackdropBlurRegion(
    makeItem({ bounds: [0, 0, 200, 60], radius: [[150, 25], [150, 25], [150, 25], [150, 25]] }),
    { viewportWidth: 400, viewportHeight: 300 },
  );
  approxArray(clamped.radius, [100, 100, 100, 100], 1e-9, 'rx clamps to width/2 = 100 (not min(w,h)/2 = 30)');
  approxArray(clamped.verticalRadii, [25, 25, 25, 25], 1e-9, 'ry stays 25 <= height/2 = 30');

  // Skipped (clipped-out) items still report the element shapeRect and unclipped radii.
  const skipped = computeBackdropBlurRegion(
    makeItem({ bounds: [50, 270, 200, 60], radius: 30, clipRect: [0, 0, 100, 100] }),
    { viewportWidth: 400, viewportHeight: 300 },
  );
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'clipped-out');
  approxArray(skipped.shapeRect, [50, 270, 200, 60], 1e-9);
  approxArray(skipped.radius, [30, 30, 30, 30], 1e-9);
});

test('backdropFilterPassPlan: shapeRect defaults to clampedRect; explicit shapeRect frames the radii and clamps per axis', () => {
  const legacy = backdropFilterPassPlan({
    rect: [20, 30, 160, 90],
    radius: 12,
    blurPx: 4,
    viewportWidth: 400,
    viewportHeight: 300,
  });
  assert.deepEqual(legacy.shapeRect, legacy.clampedRect);
  assert.deepEqual(legacy.verticalRadii, legacy.radii);

  // Clipped region 100x30, element shape 200x60: radius 40 clamps against the
  // element (200x60 -> 30), not the clipped region (100x30 -> 15).
  const framed = backdropFilterPassPlan({
    rect: [30, 20, 100, 30],
    shapeRect: [10, 20, 200, 60],
    radius: 40,
    blurPx: 4,
    viewportWidth: 400,
    viewportHeight: 300,
  });
  assert.deepEqual(framed.clampedRect, [30, 20, 100, 30]);
  assert.deepEqual(framed.shapeRect, [10, 20, 200, 60]);
  approxArray(framed.radii, [30, 30, 30, 30], 1e-9);
  approxArray(framed.verticalRadii, [30, 30, 30, 30], 1e-9);

  const elliptical = backdropFilterPassPlan({
    rect: [10, 20, 200, 60],
    shapeRect: [10, 20, 200, 60],
    radius: [120, 120, 120, 120],
    verticalRadii: [45, 45, 45, 45],
    blurPx: 4,
    viewportWidth: 400,
    viewportHeight: 300,
  });
  approxArray(elliptical.radii, [100, 100, 100, 100], 1e-9, 'horizontal radii clamp to w/2');
  approxArray(elliptical.verticalRadii, [30, 30, 30, 30], 1e-9, 'vertical radii clamp to h/2');

  assert.throws(
    () => backdropFilterPassPlan({
      rect: [10, 20, 200, 60],
      shapeRect: [10, 20, -5, 60],
      blurPx: 4,
      viewportWidth: 400,
      viewportHeight: 300,
    }),
    RangeError,
  );
});

test('fail-closed: malformed elliptical radii and percentage strings reject before any GL work', () => {
  const env = makeEnv(400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });

  const badRadii = [
    [[Number.NaN, 10], [10, 10], [10, 10], [10, 10]],
    [[10, 10, 10], [10, 10], [10, 10], [10, 10]],
    [[10]],
    ['50%', '50%'],
    { radii: [10, 10, 10, 10], verticalRadii: [10, 10, 10, 10, 10] },
  ];
  for (const radius of badRadii) {
    assert.throws(
      () => pass.apply(
        { items: [makeItem({ nodeId: 1 }), makeItem({ nodeId: 2, radius })] },
        { throwOnError: false },
      ),
      (err) => err
        && err.name === 'BackdropBlurPassError'
        && err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
      `rejects ${JSON.stringify(radius)} with typed INVALID_ITEM error`,
    );
  }
  assert.equal(env.state.copyHistory.length, 0, 'no snapshot copy ran for any invalid item');
  assert.equal(env.drawsWithProgram(createCompositePrograms(env.gl).composite).length, 0);
  // Percentage strings are resolved upstream (horizontal % of width, vertical % of height) and fail closed here.
  assert.throws(
    () => pass.apply([makeItem({ radius: '50%' })]),
    (err) => err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
  );
  assert.equal(pool.getStats().inUse, 0);
});

test('inset mask elliptical and asymmetric corners use the same exact SDF; unequal per-corner inset no longer uses the heuristic', () => {
  // [0, 20, 20, 0] inset: TL/BL square, TR/BR rounded 20. The old heuristic
  // seeded r = radii.x = 0 and painted (98, 2) coverage 1.
  const inset = {
    type: 'inset',
    rect: { x: 0, y: 0, width: 100, height: 60 },
    round: { horizontal: [0, 20, 20, 0], vertical: null },
  };
  assert.equal(computeBackdropMaskCoverage(inset, 98, 2), 0, 'TR/BR rounded corner cut');
  assert.equal(computeBackdropMaskCoverage(inset, 98, 58), 0, 'bottom-right rounded corner cut');
  assert.equal(computeBackdropMaskCoverage(inset, 50, 58), 1, 'bottom straight edge inside');
  assert.equal(computeBackdropMaskCoverage(inset, 2, 2), 1, 'square TL corner inside');

  const elliptical = {
    type: 'inset',
    rect: { x: 0, y: 0, width: 100, height: 100 },
    round: { horizontal: [10, 10, 10, 10], vertical: [40, 40, 40, 40] },
  };
  assert.equal(computeBackdropMaskCoverage(elliptical, 2, 2), 0);
  assert.equal(computeBackdropMaskCoverage(elliptical, 1, 35), 1);
  assert.equal(computeBackdropMaskCoverage(elliptical, 50, 50), 1);
  assert.ok(computeBackdropMaskCoverage(elliptical, 5, 5) < 0.5);
  // JS inset reference and rounded-rect reference share the same signed distance.
  for (const [x, y] of [[2, 2], [5, 5], [1, 35], [10, 40], [50, 2], [99, 99]]) {
    approxEqual(
      computeBackdropMaskCoverage(elliptical, x, y),
      computeBackdropRoundedRectCoverage([0, 0, 100, 100], [10, 10, 10, 10], x, y, { verticalRadii: [40, 40, 40, 40] }),
      1e-12,
      `inset vs rounded-rect parity at (${x}, ${y})`,
    );
  }

  // Pass uniforms: an elliptical inset uploads both quads, and the JS composite
  // reference driven by the recorded uniforms matches computeBackdropMaskCoverage.
  const { res, draws } = runPass([
    makeItem({ bounds: [0, 0, 100, 100], radius: 0, mask: elliptical }),
  ]);
  assert.equal(res.ok, true);
  const u = draws[0].uniforms;
  assert.equal(u.u_maskType, 2);
  approxArray(u.u_maskData, [0, 0, 100, 100], 1e-9);
  approxArray(u.u_maskRadii, [10, 10, 10, 10], 1e-9);
  approxArray(u.u_maskVerticalRadii, [40, 40, 40, 40], 1e-9);
  for (const [x, y] of [[2, 2], [5, 5], [1, 35], [50, 50], [50, 2]]) {
    approxEqual(coverageFromUniforms(u, x, y), computeBackdropMaskCoverage(elliptical, x, y), 1e-12, `uniform-driven coverage at (${x}, ${y})`);
  }
});

test('target-framebuffer composite: clipped rounded item composites into the clipped destination rect with unclipped shapeRect', () => {
  const env = makeEnv(400, 300);
  const targetFb = env.createFramebuffer();
  const targetTex = env.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, targetTex);
  env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 400, 300);
  env.gl.bindTexture(GL.TEXTURE_2D, null);
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, targetFb);
  env.gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, targetTex, 0);
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply(
    { items: [makeItem({ bounds: [50, 270, 200, 60], radius: 30 })] },
    { targetFramebuffer: targetFb },
  );
  assert.equal(res.ok, true);
  assert.deepEqual(env.errors, []);
  const draws = env.drawsWithProgram(createCompositePrograms(env.gl).composite);
  assert.equal(draws.length, 1);
  const u = draws[0].uniforms;
  // Destination viewport is the clipped rect mapped into GL framebuffer coords:
  // y = 300 - (270 + 30) = 0, height 30.
  const blurResult = res.items[0].result;
  assert.deepEqual(blurResult.compositeViewport, [50, 0, 200, 30]);
  assert.deepEqual(blurResult.compositeQuadRect, [50, 270, 200, 30]);
  assert.deepEqual(draws[0].viewport, [50, 0, 200, 30]);
  approxArray(u.u_rect, [50, 270, 200, 30], 1e-9);
  approxArray(u.u_shapeRect, [50, 270, 200, 60], 1e-9);
  approxArray(u.u_radius, [30, 30, 30, 30], 1e-9);
  assert.equal(draws[0].framebuffer, targetFb);
  assert.equal(coverageFromUniforms(u, 60, 272), 0, 'clipped pill corner outside real outline not painted');
  assert.equal(coverageFromUniforms(u, 150, 285), 1);
  assert.equal(pool.getStats().inUse, 0);
});

test('corner AA edge consistency: arc midpoint coverage is 0.5, monotonic across the arc, symmetric on the pill', () => {
  const rect = [0, 0, 200, 60];
  // TL arc midpoint: corner circle center (30, 30), radius 30, 225 degrees.
  const mid = 30 - 30 / Math.SQRT2;
  approxEqual(computeBackdropRoundedRectCoverage(rect, 30, mid, mid), 0.5, 1e-9, 'arc midpoint coverage 0.5');
  // Radial gradient across the boundary: inside r-1 -> 1, outside r+1 -> 0.
  const diag = (t) => [30 - t / Math.SQRT2, 30 - t / Math.SQRT2];
  const [ix, iy] = diag(29);
  const [ox, oy] = diag(31);
  assert.equal(computeBackdropRoundedRectCoverage(rect, 30, ix, iy), 1, 'one px inside the arc fully covered');
  assert.equal(computeBackdropRoundedRectCoverage(rect, 30, ox, oy), 0, 'one px outside the arc uncovered');
  approxEqual(computeBackdropRoundedRectCoverage(rect, 30, ...diag(29.75)), 0.75, 1e-9, 'quarter-px inside -> 0.75');
  approxEqual(computeBackdropRoundedRectCoverage(rect, 30, ...diag(30.25)), 0.25, 1e-9, 'quarter-px outside -> 0.25');
  // Horizontal / vertical mirror symmetry of the pill coverage.
  for (const [x, y] of [[3, 5], [7, 12], [15, 3], [25, 2], [1, 30]]) {
    approxEqual(
      computeBackdropRoundedRectCoverage(rect, 30, x, y),
      computeBackdropRoundedRectCoverage(rect, 30, 200 - x, y),
      1e-12,
      `X mirror parity at (${x}, ${y})`,
    );
    approxEqual(
      computeBackdropRoundedRectCoverage(rect, 30, x, y),
      computeBackdropRoundedRectCoverage(rect, 30, x, 60 - y),
      1e-12,
      `Y mirror parity at (${x}, ${y})`,
    );
  }
  // Validation of the JS reference.
  assert.throws(() => computeBackdropRoundedRectCoverage([0, 0, -1, 10], 0, 0, 0), RangeError);
  assert.throws(() => computeBackdropRoundedRectCoverage([0, 0, 10, 10], 0, Number.NaN, 0), RangeError);
});

test('computeBackdropRoundedRectCoverage: elliptical quadrant boundaries are continuous (corner cut meets straight edges cleanly)', () => {
  const rect = [0, 0, 200, 60];
  const rx = [100, 100, 100, 100];
  const ry = [15, 15, 15, 15];
  const cov = (x, y) => computeBackdropRoundedRectCoverage(rect, rx, x, y, { verticalRadii: ry });
  // Along the top edge y=0, the TL quadrant ends at x=rx=100: coverage must be
  // continuous across the quadrant boundary (ellipse at x=100 -> q=1 -> 0.5;
  // straight band at x=100 -> d=0 -> 0.5).
  approxEqual(cov(100, 0), 0.5, 1e-9, 'quadrant/straight seam at top edge');
  approxEqual(cov(99.999, 0.001), cov(100.001, 0.001), 0.01, 'continuous across the seam');
  assert.equal(cov(1, 15), 1, 'ellipse interior on the major axis');
  assert.equal(cov(0, 0), 0, 'bbox corner outside the ellipse');
  assert.equal(cov(100, 15), 1, 'corner ellipse center covered');
  // No cross-quadrant leakage at y=ry with x in the top band.
  assert.equal(cov(40, 15), 1, 'top straight band at y=ry is covered');
});
