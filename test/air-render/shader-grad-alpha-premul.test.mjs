/**
 * M1264 — gradient stop clamping, duplicate-offset and premultiplied
 * interpolation robustness in shaders.mjs (`sampleGradientPremul` GLSL +
 * the exported pure-JS CPU mirror `sampleGradient`).
 *
 * Pre-fix audit (why these tests are shaped this way):
 * - Exact duplicate stop offsets were ALREADY guarded in GLSL:
 *   `float f = pi > p0 ? clamp((t - p0) / (pi - p0), 0.0, 1.0) : 0.0;`
 *   never divides by zero, and every gradient-length denominator already
 *   floors at 0.0001 (linear `len`, radial `radii`, glyph-gradient radii).
 *   Those pins below are regression tests that pass before and after.
 * - The real hole was NaN/Inf propagation with CPU/shader parity drift:
 *   the CPU mirror sanitizes non-finite `t`, stop positions and stop
 *   colors to 0 (`finiteNumber`), but the GLSL `fetchStopColor` /
 *   `fetchStopPos` / `sampleGradientPremul` path did not sanitize at all,
 *   so a NaN/Inf texel or NaN `t` (e.g. from a zero-length gradient
 *   upstream) flowed into `mix(toPremul(...))` and could blacken or
 *   discard fragments. Inf `t` also diverged: CPU walks the t=0 path
 *   while GLSL fell through to the last stop.
 * - Near-duplicate offsets with a positive-but-tiny span (< 1e-6, the
 *   f32 rounding quantum near 0.5) could blow the quotient up; the fix
 *   floors the denominator at `max(span, 1e-6)` in both GLSL and CPU so
 *   the two implementations stay in exact parity.
 *
 * Failing-first expectations before the fix: the GLSL finite-guard
 * source test, the `sampleGradientStopsCpu` alias test, and the
 * sub-epsilon span CPU test fail; hard-stop / clamp / radius pins pass.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAIN_FRAGMENT_SHADER,
  GRADIENT_TABLE_LAYOUT,
  radialGradientT,
  sampleGradient,
} from '../../src/air-render/shaders.mjs';

const RED = [1, 0, 0, 1];
const GREEN = [0, 1, 0, 1];
const BLUE = [0, 0, 1, 1];
const WHITE = [1, 1, 1, 1];

function closeTo(actual, expected, eps = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected}`);
}

function closeArray(actual, expected, eps = 1e-9) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i += 1) closeTo(actual[i], expected[i], eps);
}

function assertFiniteColor(actual, label) {
  assert.equal(actual.length, 4, `${label}: premul color must have 4 channels`);
  for (const v of actual) {
    assert.ok(Number.isFinite(v), `${label}: non-finite component ${v} in [${actual}]`);
  }
}

// --- Literal transliteration of the post-fix GLSL sampleGradientPremul ---
// finiteOr0() on every fetched texel component and on the stop position,
// tt = (isnan(t) || isinf(t)) ? 0 : t, span floored via max(span, 1e-6),
// authored order walked (never sorted), count clamped to MAX_STOPS.
function finiteOr0(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function readStop(stop) {
  const color = stop && stop.color && typeof stop.color.length === 'number'
    ? stop.color
    : [];
  const posRaw = stop ? (stop.pos !== undefined ? stop.pos : stop.offset) : undefined;
  const a = finiteOr0(color[3]);
  return {
    premul: [
      finiteOr0(color[0]) * a,
      finiteOr0(color[1]) * a,
      finiteOr0(color[2]) * a,
      a,
    ],
    pos: finiteOr0(posRaw),
  };
}

function sampleGradientPremulModel(startStops, t) {
  const stops = Array.isArray(startStops)
    ? startStops.slice(0, GRADIENT_TABLE_LAYOUT.MAX_STOPS)
    : [];
  if (!stops.length) return [0, 0, 0, 0];
  const tt = finiteOr0(t);
  const first = readStop(stops[0]);
  if (stops.length <= 1 || tt <= first.pos) return first.premul;
  const fallback = readStop(stops[stops.length - 1]).premul;
  let prev = first;
  for (let i = 1; i < stops.length; i += 1) {
    const cur = readStop(stops[i]);
    if (tt <= cur.pos) {
      const span = cur.pos - prev.pos;
      const f = span > 0
        ? Math.min(1, Math.max(0, (tt - prev.pos) / Math.max(span, 1e-6)))
        : 0;
      return prev.premul.map((v, k) => v + (cur.premul[k] - v) * f);
    }
    prev = cur;
  }
  return fallback;
}

function assertParity(stops, t) {
  const cpu = sampleGradient(stops, t);
  const model = sampleGradientPremulModel(stops, t);
  assertFiniteColor(cpu, `cpu t=${t}`);
  assertFiniteColor(model, `model t=${t}`);
  closeArray(cpu, model, 1e-9);
}

test('M1264 GLSL: finite guards on gradTable fetches, tt and the span denominator', () => {
  const src = MAIN_FRAGMENT_SHADER;
  assert.ok(src.includes('float finiteOr0(float v)'), 'finiteOr0 helper present');
  assert.ok(
    src.includes('(isnan(v) || isinf(v)) ? 0.0 : v;'),
    'finiteOr0 maps NaN/Inf to 0',
  );
  for (const ch of ['c.r', 'c.g', 'c.b', 'c.a']) {
    assert.ok(src.includes(`finiteOr0(${ch})`), `fetchStopColor sanitizes ${ch}`);
  }
  assert.ok(
    src.includes('return finiteOr0(texelFetch(uGradTable, ivec2(stopIndex * 2 + 1, 0), 0).x);'),
    'fetchStopPos sanitizes the position texel',
  );
  assert.ok(
    src.includes('float tt = (isnan(t) || isinf(t)) ? 0.0 : t;'),
    'sampleGradientPremul sanitizes t to the t=0 walk',
  );
  assert.ok(src.includes('float span = pi - p0;'), 'span extracted for the epsilon floor');
  assert.ok(
    src.includes('clamp((tt - p0) / max(span, 1e-6), 0.0, 1.0)'),
    'span denominator floored at 1e-6',
  );
  assert.ok(src.includes('span > 0.0 ?'), 'zero/negative span keeps the hard-stop f=0 branch');
  assert.ok(!src.includes('(t - p0) / (pi - p0)'), 'old unguarded-size division is gone');
  assert.ok(!src.includes('/ (pi - p0)'), 'no division by the raw span remains');
  // Pre-existing pin (M981): premultiplied mixing stays in the shared sampler.
  assert.ok(src.includes('return mix(toPremul(c0), toPremul(ci), f);'));
});

test('M1264 gradTable stride: 2 texels / 8 floats per stop, texelFetch stride matches', () => {
  assert.equal(GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP, 2);
  assert.equal(GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP, 8);
  assert.equal(GRADIENT_TABLE_LAYOUT.MAX_STOPS, 64);
  assert.ok(
    MAIN_FRAGMENT_SHADER.includes('ivec2(stopIndex * 2, 0)'),
    'color texel stride is 2 texels per stop',
  );
  assert.ok(
    MAIN_FRAGMENT_SHADER.includes('ivec2(stopIndex * 2 + 1, 0)'),
    'position texel sits immediately after the color texel',
  );
});

test('M1264 CPU mirror is exported under the sampleGradientStopsCpu alias', async () => {
  const mod = await import('../../src/air-render/shaders.mjs');
  assert.equal(typeof mod.sampleGradientStopsCpu, 'function');
  assert.equal(mod.sampleGradientStopsCpu, mod.sampleGradient, 'alias is the same function object');
  closeArray(mod.sampleGradientStopsCpu([
    { pos: 0, color: RED },
    { pos: 1, color: BLUE },
  ], 0.5), [0.5, 0, 0.5, 1]);
});

test('M1264 hard stops: duplicate offsets resolve to the earlier stop at the edge, later stop above it', () => {
  const hardMid = [
    { pos: 0, color: RED },
    { pos: 0.5, color: BLUE },
    { pos: 0.5, color: GREEN },
    { pos: 1, color: WHITE },
  ];
  closeArray(sampleGradient(hardMid, 0.5), [0, 0, 1, 1], 1e-12);
  // Above 0.5 the zero-width blue->green segment is already passed; the
  // walk is on green->white with f = (0.51 - 0.5) / 0.5 = 0.02.
  closeArray(sampleGradient(hardMid, 0.51), [0.02, 1, 0.02, 1], 1e-9);
  closeArray(sampleGradient(hardMid, 0.75), [0.5, 1, 0.5, 1], 1e-12);

  const hardStart = [
    { pos: 0.5, color: RED },
    { pos: 0.5, color: BLUE },
    { pos: 1, color: GREEN },
  ];
  closeArray(sampleGradient(hardStart, 0.5), RED, 1e-12);
  closeArray(sampleGradient(hardStart, 0.75), [0, 0.5, 0.5, 1], 1e-12);

  const hardEnd = [
    { pos: 0, color: RED },
    { pos: 1, color: BLUE },
    { pos: 1, color: WHITE },
  ];
  closeArray(sampleGradient(hardEnd, 1), BLUE, 1e-12);
  closeArray(sampleGradient(hardEnd, 1.5), WHITE, 1e-12);

  const dupZero = [
    { pos: 0, color: RED },
    { pos: 0, color: BLUE },
    { pos: 1, color: GREEN },
  ];
  closeArray(sampleGradient(dupZero, 0), RED, 1e-12);
  closeArray(sampleGradient(dupZero, 0.5), [0, 0.5, 0.5, 1], 1e-12);
});

test('M1264 t outside [0,1] clamps to the first/last stop; negative and >1 offsets stay authored', () => {
  const stops = [
    { pos: 0.25, color: [1, 0.5, 0, 1] },
    { pos: 0.75, color: [0, 0, 1, 1] },
  ];
  closeArray(sampleGradient(stops, -5), [1, 0.5, 0, 1]);
  closeArray(sampleGradient(stops, 5), [0, 0, 1, 1]);
  closeArray(sampleGradient(stops, -0), [1, 0.5, 0, 1]);

  // Raw (pre-fixup) negative / beyond-1 positions: never sorted, never
  // clamped by the sampler itself — the walk interpolates in authored
  // order (-0.5 red -> 0.5 blue -> 1.5 green), matching the GLSL fetch.
  const wide = [
    { pos: -0.5, color: RED },
    { pos: 0.5, color: BLUE },
    { pos: 1.5, color: GREEN },
  ];
  closeArray(sampleGradient(wide, -2), RED);
  closeArray(sampleGradient(wide, 0), [0.5, 0, 0.5, 1]);
  closeArray(sampleGradient(wide, 1), [0, 0.5, 0.5, 1]);
  closeArray(sampleGradient(wide, 3), GREEN);
});

test('M1264 sub-epsilon span uses the 1e-6 denominator floor (no quotient blow-up)', () => {
  const stops = [
    { pos: 0, color: RED },
    { pos: 5e-7, color: BLUE },
    { pos: 1, color: GREEN },
  ];
  // f = 2.5e-7 / max(5e-7, 1e-6) = 0.25 (true-span division would give 0.5).
  closeArray(sampleGradient(stops, 2.5e-7), [0.75, 0, 0.25, 1], 1e-12);
  assertFiniteColor(sampleGradient(stops, 5e-7), 'sub-epsilon edge');
  closeArray(sampleGradient(stops, 5e-7), [0.5, 0, 0.5, 1], 1e-12);
});

test('M1264 non-finite t degrades to the t=0 walk in CPU mirror and GLSL model', () => {
  const stops = [
    { pos: 0.25, color: [1, 0.5, 0, 1] },
    { pos: 0.75, color: [0, 0, 1, 0] },
  ];
  for (const t of [NaN, Infinity, -Infinity, undefined, 'x']) {
    closeArray(sampleGradient(stops, t), [1, 0.5, 0, 1]);
    assertParity(stops, t);
  }
});

test('M1264 non-finite stop positions/colors sanitize to 0 instead of NaN-poisoning the mix', () => {
  const nanPos = [
    { pos: 0, color: RED },
    { pos: NaN, color: BLUE },
    { pos: 1, color: GREEN },
  ];
  // NaN pos -> 0: at t=0.5 the walk mixes blue (pos 0) -> green at f=0.5.
  closeArray(sampleGradient(nanPos, 0.5), [0, 0.5, 0.5, 1]);

  const infColor = [
    { pos: 0, color: [1, 0, 0, Infinity] },
    { pos: 1, color: BLUE },
  ];
  // Inf alpha -> 0: premul first stop is transparent [0,0,0,0], midpoint
  // is half of blue premul — finite and invisible-dark-free, never NaN.
  closeArray(sampleGradient(infColor, 0), [0, 0, 0, 0]);
  closeArray(sampleGradient(infColor, 0.5), [0, 0, 0.5, 0.5]);

  const nanColor = [
    { pos: 0, color: [NaN, 0, 0, 1] },
    { pos: 1, color: BLUE },
  ];
  closeArray(sampleGradient(nanColor, 0.5), [0, 0, 0.5, 1]);
});

test('M1264 descending raw offsets stay finite and authored-order (sampler never sorts)', () => {
  const stops = [
    { pos: 0.8, color: RED },
    { pos: 0.2, color: BLUE },
    { pos: 0.9, color: GREEN },
  ];
  closeArray(sampleGradient(stops, 0.5), RED);
  // t=0.85 is on blue(0.2) -> green(0.9) with f = (0.85 - 0.2) / 0.7.
  const f85 = 0.65 / 0.7;
  closeArray(sampleGradient(stops, 0.85), [0, f85, 1 - f85, 1], 1e-9);
  for (const t of [0, 0.2, 0.5, 0.8, 0.9, 1]) assertParity(stops, t);
});

test('M1264 premultiplied fade passes through alpha-scaled hue (no gray/black midpoint)', () => {
  const fade = [
    { pos: 0, color: [1, 0, 0, 1] },
    { pos: 1, color: [0, 0, 1, 0] },
  ];
  closeArray(sampleGradient(fade, 0.5), [0.5, 0, 0, 0.5]);
  closeArray(sampleGradient(fade, 0.25), [0.75, 0, 0, 0.75]);
  const reverse = [fade[1], fade[0]].map((s, i) => ({ pos: i, color: s.color }));
  closeArray(sampleGradient(reverse, 0.5), [0.5, 0, 0, 0.5]);
});

test('M1264 CPU mirror and GLSL model agree across stop shapes and t grid (all finite)', () => {
  const lists = [
    [{ pos: 0, color: RED }, { pos: 1, color: BLUE }],
    [{ pos: 0, color: [1, 0, 0, 1] }, { pos: 1, color: [0, 0, 1, 0] }],
    [
      { pos: 0.25, color: [1, 0.5, 0, 1] },
      { pos: 0.5, color: [0, 1, 0, 0.5] },
      { pos: 0.75, color: [0, 0, 1, 0] },
    ],
    [
      { pos: 0, color: RED }, { pos: 0.5, color: BLUE },
      { pos: 0.5, color: GREEN }, { pos: 1, color: WHITE },
    ],
    [{ pos: 0.5, color: RED }, { pos: 0.5, color: BLUE }, { pos: 1, color: GREEN }],
    [{ pos: 0, color: RED }, { pos: 1, color: BLUE }, { pos: 1, color: WHITE }],
    [{ pos: 0, color: RED }, { pos: 0, color: BLUE }, { pos: 1, color: GREEN }],
    [{ pos: -0.5, color: RED }, { pos: 0.5, color: BLUE }, { pos: 1.5, color: GREEN }],
    [{ pos: 0.8, color: RED }, { pos: 0.2, color: BLUE }, { pos: 0.9, color: GREEN }],
    [{ pos: 0, color: RED }, { pos: 5e-7, color: BLUE }, { pos: 1, color: GREEN }],
    [{ pos: 0, color: RED }, { pos: 0.5001, color: BLUE }, { pos: 1, color: GREEN }],
    [{ pos: 0, color: RED }, { pos: NaN, color: BLUE }, { pos: 1, color: GREEN }],
    [{ pos: 0, color: RED }, { pos: Infinity, color: BLUE }, { pos: 1, color: GREEN }],
    [{ pos: 0, color: [NaN, 0, 0, 1] }, { pos: 1, color: BLUE }],
    [{ pos: 0, color: [1, 0, 0, Infinity] }, { pos: 1, color: BLUE }],
    [{ pos: 0.4, color: [0.2, 0.4, 0.6, 0.5] }],
    [{ offset: 0, color: RED }, { offset: 1, color: BLUE }],
  ];
  const tGrid = [
    -1e9, -2, -0.5, -1e-9, -0, 0, 0.1, 0.25, 0.4999999, 0.5,
    0.5000001, 0.75, 0.9999999, 1, 1.5, 2, 1e9, NaN, Infinity, -Infinity,
  ];
  for (const stops of lists) {
    for (const t of tGrid) assertParity(stops, t);
  }
  // Empty list: CPU mirror returns transparent premul zero (the GLSL
  // count clamp would fetch texel 0 of a real table, which is zeroed
  // on upload); pin the CPU side only.
  assert.deepEqual(sampleGradient([], 0.5), [0, 0, 0, 0]);
  assert.deepEqual(sampleGradient(null, NaN), [0, 0, 0, 0]);
});

test('M1264 stop cap: both implementations stop at MAX_STOPS=64', () => {
  const many = [];
  for (let i = 0; i < 70; i += 1) {
    many.push({
      pos: i / 69,
      color: [i === 69 ? 0 : 1, i === 69 ? 1 : 0, 0, 1],
    });
  }
  assert.deepEqual(sampleGradient(many, 1), [1, 0, 0, 1], 'stop 63 kept, stop 69 green ignored');
  assertParity(many, 1);
  assertParity(many, 0.95);
});

test('M1264 gradient geometry denominators floor at 0.0001 (zero-size radial/linear stay finite)', () => {
  // GLSL pins: radial radii, linear length and glyph-gradient radii/length.
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec2 radii = max(vExtra.xy, vec2(0.0001));'));
  assert.ok(
    MAIN_FRAGMENT_SHADER.includes('float len = max(abs(sizePx.x * dir.x) + abs(sizePx.y * dir.y), 0.0001);'),
  );
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec2 radii = max(vColor.zw, vec2(0.0001));'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float len = max(vColor.w, 0.0001);'));
  // CPU mirror of the radial branch floors identically.
  closeTo(radialGradientT(0, 0, 0, 0, 0, 0), 0);
  closeTo(radialGradientT(0, 0, 0, 0, -5, NaN), 0);
  const saturated = radialGradientT(1, 0, 0, 0, 0, 50);
  assert.ok(Number.isFinite(saturated) && saturated > 1, 'zero radius saturates past t=1, never NaN');
  assert.ok(Number.isFinite(radialGradientT(3, 4, 0, 0, 0, 0)));
});
