/**
 * M981 — radial-gradient ellipse focal radii + premultiplied interpolation.
 *
 * Contract under test (RENDER_KIND.RADIAL_GRAD = 3, instance-layout.mjs;
 * there is no separate ELLIPSE_RADIAL kind):
 * - Packed aExtra = [rx, ry, centerOffX, centerOffY] in CSS px, where the
 *   center offsets are relative to the box center (the render-plan
 *   `radialGeometryOf` convention: `at 50% 20%` on a 100px-tall box packs
 *   cy = 20 - 50 = -30, not an absolute top-left offset). stopBase/stopCount
 *   ride aUVRect[0..1]. Attribute offsets are frozen and unchanged.
 * - The fragment shader converts centre-origin `vLocalPx` to the top-left
 *   frame (`localCss = vLocalPx/uDpr + halfSize/uDpr`, same conversion as
 *   KIND_CONIC_GRAD) and subtracts `halfSize/uDpr + vExtra.zw`, so the
 *   default packed center (0, 0) lands on the box center. Before M981 the
 *   branch subtracted vExtra.zw directly from centre-origin coordinates,
 *   shifting every default radial gradient by (-w/2, -h/2) — only an
 *   explicitly packed centre of (-w/2, -h/2) appeared centred.
 * - rx/ry are kept separate: on a non-square box the default ellipse packs
 *   rx = w/2, ry = h/2 (200x100 -> [100, 50]) and contours stay elliptical;
 *   an explicit scalar radius is a CSS circle and still mirrors to both
 *   axes. Elliptical distance t = hypot(dx/rx, dy/ry) is mirrored by the
 *   exported CPU helper `radialGradientT`.
 * - `sampleGradientPremul` mixes premultiplied rgb (`r*a` etc.) and alpha
 *   together and returns premultiplied output for the
 *   ONE / ONE_MINUS_SRC_ALPHA blend pipeline; the exported CPU mirror is
 *   `sampleGradient`. A fade to a transparent stop therefore darkens by
 *   alpha only: opaque red -> transparent blue passes through premul
 *   [0.5, 0, 0, 0.5] at t=0.5, never a muddy gray/purple [0.25, 0, 0.25, 0.5].
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockGL2 } from './mock-gl.mjs';
import {
  MAIN_FRAGMENT_SHADER,
  EXTRA_SLOTS,
  GRADIENT_TABLE_LAYOUT,
  radialGradientT,
  sampleGradient,
} from '../../src/air-render/shaders.mjs';
import {
  createInstanceFields,
  GradientTableBuilder,
  RenderBatcher,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';

const STOPS = [
  { color: [1, 0, 0, 1], pos: 0 },
  { color: [0, 0, 1, 1], pos: 1 },
];

function closeTo(actual, expected, eps = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected}`);
}

function closeArray(actual, expected, eps = 1e-9) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i += 1) closeTo(actual[i], expected[i], eps);
}

function radialBranchSource() {
  const start = MAIN_FRAGMENT_SHADER.indexOf('if (kind == KIND_RADIAL_GRAD)');
  const end = MAIN_FRAGMENT_SHADER.indexOf('if (kind == KIND_CONIC_GRAD)', start);
  assert.ok(start >= 0 && end > start, 'radial branch precedes the conic branch');
  return MAIN_FRAGMENT_SHADER.slice(start, end);
}

test('M981 shader: radial branch converts to the top-left frame before subtracting the packed centre', () => {
  const branch = radialBranchSource();
  assert.ok(
    branch.includes('vec2 localCss = vLocalPx / max(uDpr, 0.0001) + vHalfSizePx / max(uDpr, 0.0001);'),
    'centre-origin vLocalPx converts to the top-left frame (conic parity)',
  );
  assert.ok(
    branch.includes('vec2 center = vHalfSizePx / max(uDpr, 0.0001) + vExtra.zw;'),
    'packed centre is a box-centre offset added to the half-size, not subtracted raw from centre-origin coords',
  );
  assert.ok(!branch.includes('vec2 center = vExtra.zw;'), 'pre-M981 raw centre subtraction is gone');
  assert.ok(branch.includes('vec2 radii = max(vExtra.xy, vec2(0.0001));'), 'rx/ry read separately from aExtra.xy');
  assert.ok(branch.includes('float t = length((localCss - center) / radii);'), 'elliptical normalized distance');
  assert.ok(
    branch.includes('sampleGradientPremul(t, int(vUVRect.x + 0.5), int(vUVRect.y + 0.5))'),
    'stopBase/stopCount stay in aUVRect[0..1] (M970 slot discipline unchanged)',
  );
  // Attribute layout frozen: no slot shifts for other kinds.
  const extra = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra');
  const uv = INSTANCE_ATTRIBS.find((a) => a.name === 'aUVRect');
  assert.equal(extra.offsetFloats, 24);
  assert.equal(uv.offsetFloats, 36);
  assert.equal(INSTANCE_STRIDE_FLOATS, 44);
  assert.equal(EXTRA_SLOTS.radialRx, 0);
  assert.equal(EXTRA_SLOTS.radialRy, 1);
  assert.equal(EXTRA_SLOTS.radialCenterX, 2);
  assert.equal(EXTRA_SLOTS.radialCenterY, 3);
  assert.equal(RENDER_KIND.RADIAL_GRAD, 3);
  // Premultiplied mixing stays in the shared sampler (linear/conic reuse it).
  assert.ok(MAIN_FRAGMENT_SHADER.includes('return mix(toPremul(c0), toPremul(ci), f);'));
});

test('M981 radialGradientT: non-square default ellipse keeps rx != ry contours', () => {
  // 200x100 box, default ellipse packed radii [100, 50], centre at box centre.
  // Elliptical t=1 contour passes through (100, 0) and (0, 50) relative to the
  // centre; a forced circle of radius 100 would read t=0.5 at (0, 50) instead.
  closeTo(radialGradientT(0, 0, 0, 0, 100, 50), 0);
  closeTo(radialGradientT(100, 0, 0, 0, 100, 50), 1);
  closeTo(radialGradientT(-100, 0, 0, 0, 100, 50), 1);
  closeTo(radialGradientT(0, 50, 0, 0, 100, 50), 1);
  closeTo(radialGradientT(0, -50, 0, 0, 100, 50), 1);
  closeTo(radialGradientT(50, 0, 0, 0, 100, 50), 0.5);
  closeTo(radialGradientT(0, 25, 0, 0, 100, 50), 0.5);
  // Diagonal at 45deg in px: hypot(50/100, 50/50) = hypot(0.5, 1) = sqrt(1.25).
  closeTo(radialGradientT(50, 50, 0, 0, 100, 50), Math.sqrt(1.25));
  // Equal radii (explicit circle) degenerate to circular distance.
  closeTo(radialGradientT(30, 40, 0, 0, 50, 50), 1);
  closeTo(radialGradientT(0, 50, 0, 0, 50, 50), 1);
});

test('M981 radialGradientT: off-centre `at` origin shifts the gradient centre', () => {
  // Box 200x100, `at 50% 20%`: centre offset from box centre is (0, -30) px.
  // Fragment coordinates here are box-centre-relative CSS px.
  closeTo(radialGradientT(0, -30, 0, -30, 100, 50), 0, 1e-12);
  // The box centre itself is 30px below the gradient centre: t = 30/50 = 0.6
  // (versus t = 0 for the default 50% 50% origin).
  closeTo(radialGradientT(0, 0, 0, -30, 100, 50), 0.6);
  closeTo(radialGradientT(0, 0, 0, 0, 100, 50), 0);
  // Top-centre of the box: |−50 − (−30)| / 50 = 0.4 (default origin gives 1).
  closeTo(radialGradientT(0, -50, 0, -30, 100, 50), 0.4);
  // Bottom-centre: |50 + 30| / 50 = 1.6.
  closeTo(radialGradientT(0, 50, 0, -30, 100, 50), 1.6);
  // Horizontal offset composes per-axis: centre at (+40, −30).
  closeTo(radialGradientT(40, -30, 40, -30, 100, 50), 0);
  closeTo(radialGradientT(140, -30, 40, -30, 100, 50), 1);
  closeTo(radialGradientT(40, 20, 40, -30, 100, 50), 1);
});

test('M981 radialGradientT: hostile inputs degrade without throwing', () => {
  closeTo(radialGradientT(NaN, NaN, NaN, NaN, NaN, NaN), 0);
  closeTo(radialGradientT(undefined, null, 'x', {}, Infinity, -Infinity), 0);
  // Radii floor at 0.0001 like the GLSL max(): a zero radius means any
  // non-zero offset saturates far past t=1 rather than dividing by zero.
  assert.ok(radialGradientT(1, 0, 0, 0, 0, 50) > 1);
  closeTo(radialGradientT(0, 0, 0, 0, 0, 0), 0);
});

test('M981 packing: default ellipse on a non-square box packs rx=w/2, ry=h/2 (not one scalar)', () => {
  const builder = new GradientTableBuilder();
  const f = createInstanceFields({
    kind: RENDER_KIND.RADIAL_GRAD,
    x: 0, y: 0, w: 200, h: 100,
    stops: STOPS,
  }, builder);
  assert.equal(Math.round(f.aParams[0]), RENDER_KIND.RADIAL_GRAD);
  assert.deepEqual(f.aExtra, [100, 50, 0, 0], 'rx != ry preserves elliptical contours on 200x100');
  assert.deepEqual(f.aUVRect, [0, 2, 0, 0]);
  assert.equal(builder.stopCount, 2);

  // Square boxes are unaffected: radii still agree.
  const sq = createInstanceFields({
    kind: RENDER_KIND.RADIAL_GRAD, x: 0, y: 0, w: 50, h: 50, stops: STOPS,
  }, new GradientTableBuilder());
  assert.deepEqual(sq.aExtra, [25, 25, 0, 0]);
});

test('M981 packing: explicit scalar radius stays a circle; explicit rx/ry are preserved verbatim', () => {
  const circle = createInstanceFields({
    kind: RENDER_KIND.RADIAL_GRAD, x: 0, y: 0, w: 200, h: 100,
    gradient: { kind: 'radial', radius: 40, stops: STOPS },
  }, new GradientTableBuilder());
  assert.deepEqual(circle.aExtra, [40, 40, 0, 0], 'scalar radius mirrors to both axes (CSS circle)');

  const ellipse = createInstanceFields({
    kind: RENDER_KIND.RADIAL_GRAD, x: 0, y: 0, w: 200, h: 100,
    gradient: { kind: 'radial', rx: 120, ry: 30, stops: STOPS },
  }, new GradientTableBuilder());
  assert.deepEqual(ellipse.aExtra, [120, 30, 0, 0]);

  // A single explicit axis keeps the other axis at its box-half-size
  // default (only a scalar radius mirrors to both axes, above).
  const rxOnly = createInstanceFields({
    kind: RENDER_KIND.RADIAL_GRAD, x: 0, y: 0, w: 80, h: 40, rx: 60, stops: STOPS,
  }, new GradientTableBuilder());
  assert.deepEqual(rxOnly.aExtra, [60, 20, 0, 0]);
});

test('M981 packing: centre offsets are box-centre-relative and compose with the shader formula', () => {
  // `at 50% 20%` on 200x100 arrives from render-plan as centre offset
  // (0, -30) px: the packed fields feed radialGradientT identically.
  const f = createInstanceFields({
    kind: RENDER_KIND.RADIAL_GRAD, x: 0, y: 0, w: 200, h: 100,
    gradient: { kind: 'radial', centerX: 0, centerY: -30, stops: STOPS },
  }, new GradientTableBuilder());
  assert.deepEqual(f.aExtra, [100, 50, 0, -30]);
  const [rx, ry, cx, cy] = f.aExtra;
  closeTo(radialGradientT(0, -30, cx, cy, rx, ry), 0);
  closeTo(radialGradientT(0, 0, cx, cy, rx, ry), 0.6);
  closeTo(radialGradientT(0, -50, cx, cy, rx, ry), 0.4);

  // Flat center array wins per the existing precedence; a missing axis
  // keeps the plan-slot value (canonical plan item extra [rx,ry,cx,cy]).
  const builder = new GradientTableBuilder();
  const base = builder.addStops(STOPS);
  const planItem = {
    kind: RENDER_KIND.RADIAL_GRAD,
    role: 'gradient',
    rect: [0, 0, 200, 100],
    radius: [0, 0, 0, 0],
    color: [1, 0, 0, 1],
    opacity: 1,
    extra: [55, 33, 7, -3],
    gradient: { kind: 'radial', stops: STOPS, stopBase: base, stopCount: 2, centerX: 20 },
  };
  const canonical = createInstanceFields(planItem, builder);
  assert.deepEqual(canonical.aExtra, [55, 33, 20, -3], 'centerX override keeps slot centerY');
  assert.deepEqual(canonical.aUVRect, [base, 2, 0, 0], 'M970 gradTable indices unchanged');

  const flatCenter = createInstanceFields({
    kind: RENDER_KIND.RADIAL_GRAD, x: 0, y: 0, w: 200, h: 100,
    center: [10, -20], stops: STOPS,
  }, new GradientTableBuilder());
  assert.deepEqual(flatCenter.aExtra, [100, 50, 10, -20]);
});

test('M981 packing: RenderBatcher writes the elliptical fields at the frozen aExtra offset', () => {
  const out = new RenderBatcher().batch([{
    kind: RENDER_KIND.RADIAL_GRAD, x: 0, y: 0, w: 200, h: 100,
    gradient: { kind: 'radial', centerX: 0, centerY: -30, stops: STOPS },
  }]);
  const off = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
  assert.deepEqual(Array.from(out.instances.slice(off, off + 4)), [100, 50, 0, -30]);
  assert.equal(out.gradTable.stopCount, 2);
});

test('M981 sampleGradient: premultiplied interpolation across differing alpha (no gray halo)', () => {
  const fade = [
    { pos: 0, color: [1, 0, 0, 1] }, // opaque red
    { pos: 1, color: [0, 0, 1, 0] }, // transparent blue (premul [0,0,0,0])
  ];
  // Midpoint premul mix: [0.5, 0, 0, 0.5]. A naive non-premul mix would
  // produce purple [0.5, 0, 0.5] at alpha 0.5 (premul [0.25, 0, 0.25, 0.5]).
  closeArray(sampleGradient(fade, 0.5), [0.5, 0, 0, 0.5]);
  closeArray(sampleGradient(fade, 0.25), [0.75, 0, 0, 0.75]);
  closeArray(sampleGradient(fade, 0.75), [0.25, 0, 0, 0.25]);
  // Opaque -> opaque midpoint is the premul purple [0.5, 0, 0.5, 1].
  closeArray(sampleGradient([
    { pos: 0, color: [1, 0, 0, 1] },
    { pos: 1, color: [0, 0, 1, 1] },
  ], 0.5), [0.5, 0, 0.5, 1]);
  // Both stops translucent: premul channels scale by their own alpha.
  // c0 premul [0.5, 0, 0, 0.5], c1 premul [0, 0, 0.25, 0.25] -> mid below.
  closeArray(sampleGradient([
    { pos: 0, color: [1, 0, 0, 0.5] },
    { pos: 1, color: [0, 0, 1, 0.25] },
  ], 0.5), [0.25, 0, 0.125, 0.375]);
});

test('M981 sampleGradient: edge early-returns return the exact end stops premultiplied', () => {
  const stops = [
    { pos: 0.25, color: [1, 0.5, 0, 1] },
    { pos: 0.5, color: [0, 1, 0, 0.5] },
    { pos: 0.75, color: [0, 0, 1, 0] },
  ];
  closeArray(sampleGradient(stops, 0), [1, 0.5, 0, 1]);
  closeArray(sampleGradient(stops, -1), [1, 0.5, 0, 1]);
  closeArray(sampleGradient(stops, 0.25), [1, 0.5, 0, 1], 1e-12);
  closeArray(sampleGradient(stops, 0.75), [0, 0, 0, 0], 1e-12);
  closeArray(sampleGradient(stops, 1), [0, 0, 0, 0]);
  closeArray(sampleGradient(stops, 2), [0, 0, 0, 0]);
  // Mid-segment: t=0.375 is f=0.5 between stop0 premul [1,0.5,0,1] and
  // stop1 premul [0,0.5,0,0.5].
  closeArray(sampleGradient(stops, 0.375), [0.5, 0.5, 0, 0.75]);
  // Single stop is constant at every t.
  const single = [{ pos: 0.4, color: [0.2, 0.4, 0.6, 0.5] }];
  closeArray(sampleGradient(single, 0), [0.1, 0.2, 0.3, 0.5]);
  closeArray(sampleGradient(single, 1), [0.1, 0.2, 0.3, 0.5]);
  // Zero-width segment at an authored hard stop: t equal to the shared
  // position resolves to the earlier stop (GLSL `t <= p0` fast return),
  // matching the f=0 fallback for a zero span inside the walk.
  const hard = [
    { pos: 0, color: [1, 0, 0, 1] },
    { pos: 0.5, color: [0, 0, 1, 1] },
    { pos: 0.5, color: [0, 1, 0, 1] },
    { pos: 1, color: [1, 1, 1, 1] },
  ];
  closeArray(sampleGradient(hard, 0.5), [0, 0, 1, 1]);
});

test('M981 sampleGradient: stop cap and hostile inputs degrade without throwing', () => {
  assert.deepEqual(sampleGradient(null, 0.5), [0, 0, 0, 0]);
  assert.deepEqual(sampleGradient([], 0.5), [0, 0, 0, 0]);
  assert.deepEqual(sampleGradient(undefined, NaN), [0, 0, 0, 0]);
  // Non-finite t degrades to the t=0 walk (first stop when p0 >= 0).
  closeArray(sampleGradient(STOPS, NaN), [1, 0, 0, 1]);
  closeArray(sampleGradient(STOPS, Infinity), [1, 0, 0, 1]);
  // Stops beyond MAX_STOPS are ignored exactly like the shader loop bound:
  // stop 65 would be green, but the walk caps at 64 stops (indices 0..63),
  // so t past the last kept stop returns stop 63's colour.
  const many = [];
  for (let i = 0; i < 70; i += 1) {
    many.push({ pos: i / 69, color: [i === 69 ? 0 : 1, i === 69 ? 1 : 0, 0, 1] });
  }
  const capped = sampleGradient(many, 1);
  assert.equal(capped[1], 0, 'stop 69 (green) is beyond the shader cap');
  assert.equal(GRADIENT_TABLE_LAYOUT.MAX_STOPS, 64);
});

test('M981 renderer (mock-GL): radial batch binds the grad table and fetches packed ellipse fields', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  const tex = gl.createTexture();
  const batcher = new RenderBatcher();
  const out = batcher.batch([{
    kind: RENDER_KIND.RADIAL_GRAD, x: 0, y: 0, w: 200, h: 100,
    gradient: { kind: 'radial', centerY: -30, stops: STOPS },
  }]);
  r.beginFrame();
  gl.clearCallLog();
  const stats = r.drawPlan({ ...out, textures: [tex] });
  r.endFrame();
  assert.equal(stats.instanceCount, 1);
  assert.ok(gl.callsOf('texSubImage2D').length >= 1, 'grad table uploaded for the radial batch');
  r.dispose();
});
