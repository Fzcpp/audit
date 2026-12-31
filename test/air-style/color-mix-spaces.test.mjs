// M1502: CSS Color 4 color-mix() interpolation spaces in the air-style value
// kernel (`value-core-adapter.mjs` parseColor / parseGradient / parseFilterList).
//
// The kernel parser used to accept only srgb / srgb-linear and returned null
// for every other interpolation space. M1502 adds the six CSS Color 4 spaces
// oklab, oklch, lab, lch, hsl and hwb plus the polar hue interpolation methods
// (shorter [default], longer, increasing, decreasing + `hue`), while
// display-p3 / xyz mix spaces stay unsupported (null).
//
// Every expectation below is checked against a test-side oracle built from the
// CSS Color 4 sample-code matrices (conversions.js) or against hand-computed
// literal goldens; the oracle never imports the implementation's converters.
// Kernel channels are f32, so cross-check tolerances carry f32 rounding slack.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const wasmExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH))),
  {},
).exports;
const adapter = createValueCoreAdapter({ exports: wasmExports, memory: wasmExports.memory });

// The kernel adapter takes `{ currentColor }` in its options object; this test
// historically passed the current color as the second positional argument.
const parseColor = (text, currentColor) => (
  currentColor === undefined || currentColor === null
    ? adapter.parseColor(text)
    : adapter.parseColor(text, { currentColor })
);
const parseFilterList = (text, options) => adapter.parseFilterList(text, options);
const parseGradient = (text, options) => adapter.parseGradient(text, options);

const EPS = 1e-5;
const TIGHT = 1e-6;
// f32 kernel channels: values the double-precision parser returned exactly
// (0.1, 0.3, 1/3, ...) now carry f32 quantization (~6e-8); equality checks
// against literal expectations use this bound, and 1:1 identity checks
// between two kernel outputs stay exact.
const F32_EQ = 1e-6;

function assertRgba(actual, expected, eps, label) {
  assert.ok(actual, `${label}: parses (expected ${JSON.stringify(expected)})`);
  assert.deepEqual(Object.keys(actual).sort(), ['a', 'b', 'g', 'r'], `${label}: shape is {r,g,b,a}`);
  const keys = ['r', 'g', 'b', 'a'];
  for (let i = 0; i < 4; i += 1) {
    const k = keys[i];
    assert.ok(Number.isFinite(actual[k]), `${label}: ${k} finite, got ${actual[k]}`);
    assert.ok(actual[k] >= 0 && actual[k] <= 1, `${label}: ${k} in [0,1], got ${actual[k]}`);
    assert.ok(Math.abs(actual[k] - expected[i]) <= eps, `${label}: ${k}=${actual[k]} vs ${expected[i]} (eps ${eps})`);
  }
}

function assertColor(css, expected, eps = EPS, currentColor = null) {
  const actual = parseColor(css, currentColor);
  const exp = Array.isArray(expected) ? expected : [expected.r, expected.g, expected.b, expected.a];
  assertRgba(actual, exp, eps, css);
  return actual;
}

// ---------------------------------------------------------------------------
// Independent CSS Color 4 reference oracle (test-side only)
// ---------------------------------------------------------------------------

function refMul3(m, v) {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

function refLinSrgb(v) {
  const abs = Math.abs(v);
  if (abs <= 0.04045) return v / 12.92;
  return Math.sign(v) * Math.pow((abs + 0.055) / 1.055, 2.4);
}

function refGamSrgb(v) {
  const sign = v < 0 ? -1 : 1;
  const abs = Math.abs(v);
  return abs > 0.0031308 ? sign * (1.055 * Math.pow(abs, 1 / 2.4) - 0.055) : 12.92 * v;
}

function refClamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function refNormHue(h) {
  return ((h % 360) + 360) % 360;
}

// CSS Color 4 sample-code rational matrices for linear sRGB <-> XYZ (D65).
const REF_LIN_SRGB_TO_XYZ = [
  [506752 / 1228815, 87881 / 245763, 12673 / 70218],
  [87098 / 409605, 175762 / 245763, 12673 / 175545],
  [7918 / 409605, 87881 / 737289, 1001167 / 1053270],
];
const REF_XYZ_TO_LIN_SRGB = [
  [12831 / 3959, -329 / 214, -1974 / 3959],
  [-851781 / 878810, 1648619 / 878810, 36519 / 878810],
  [705 / 12673, -2585 / 12673, 705 / 667],
];
const REF_XYZ_TO_OKLAB = [
  [0.8190224379967030, 0.3619062600528904, -0.1288737815209879],
  [0.0329836539323885, 0.9292868615863434, 0.0361446663506424],
  [0.0481771893596242, 0.2642395317527308, 0.6335478284694309],
];
const REF_LMS_TO_OKLAB = [
  [0.2104542683093140, 0.7936177747023054, -0.0040720430116193],
  [1.9779985324311684, -2.4285922420485799, 0.4505937096174110],
  [0.0259040424655478, 0.7827717124575296, -0.8086757549230774],
];
const REF_OKLAB_TO_XYZ = [
  [1.2268798758459243, -0.5578149944602171, 0.2813910456659647],
  [-0.0405757452148008, 1.1122868032803170, -0.0717110580655164],
  [-0.0763729366746601, -0.4214933324022432, 1.5869240198367816],
];
const REF_OKLAB_TO_LMS = [
  [1.0, 0.3963377773761749, 0.2158037573099136],
  [1.0, -0.1055613458156586, -0.0638541728258133],
  [1.0, -0.0894841775298119, -1.2914855480194092],
];

function refOklabFromSrgb(rgb) {
  const lms = refMul3(REF_XYZ_TO_OKLAB, refMul3(REF_LIN_SRGB_TO_XYZ, rgb.map(refLinSrgb))).map(Math.cbrt);
  return refMul3(REF_LMS_TO_OKLAB, lms);
}

function refSrgbFromOklab(lab) {
  const lms = refMul3(REF_OKLAB_TO_LMS, lab).map((c) => c ** 3);
  return refMul3(REF_XYZ_TO_LIN_SRGB, refMul3(REF_OKLAB_TO_XYZ, lms)).map(refGamSrgb).map(refClamp01);
}

// Lab/LCH anchor: the kernel srgbFromLab()/lab() pair uses the classic D65
// sRGB matrix with white point (0.95047, 1, 1.08883); the forward oracle is
// the exact inverse of that documented pair so identity mixes agree.
const REF_SRGB_TO_XYZ = [
  [0.41245643226823603, 0.3575760762800275, 0.18043748029445011],
  [0.21267284631836203, 0.715152167154881, 0.07217499957321263],
  [0.019333904103299025, 0.11919202824322098, 0.9503040736774041],
];
const REF_XYZ_TO_LIN = [
  [3.2404542, -1.5371385, -0.4985314],
  [-0.969266, 1.8760108, 0.041556],
  [0.0556434, -0.2040259, 1.0572252],
];
const REF_LAB_EPS = 216 / 24389;
const REF_LAB_KAPPA = 24389 / 27;

function refLabFromSrgb(rgb) {
  const xyz = refMul3(REF_SRGB_TO_XYZ, rgb.map(refLinSrgb));
  const f = (t) => (t > REF_LAB_EPS ? Math.cbrt(t) : (REF_LAB_KAPPA * t + 16) / 116);
  const fx = f(xyz[0] / 0.95047);
  const fy = f(xyz[1]);
  const fz = f(xyz[2] / 1.08883);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function refSrgbFromLab([l, a, b]) {
  const fy = (l + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const xr = fx ** 3 > REF_LAB_EPS ? fx ** 3 : (116 * fx - 16) / REF_LAB_KAPPA;
  const yr = l > REF_LAB_KAPPA * REF_LAB_EPS ? fy ** 3 : l / REF_LAB_KAPPA;
  const zr = fz ** 3 > REF_LAB_EPS ? fz ** 3 : (116 * fz - 16) / REF_LAB_KAPPA;
  return refMul3(REF_XYZ_TO_LIN, [xr * 0.95047, yr, zr * 1.08883]).map(refGamSrgb).map(refClamp01);
}

function refPolarFromCartesian(l, a, b, epsilon) {
  // CSS Color 4 §4.4.1: once hue is powerless/missing, chroma is zeroed too.
  const c = Math.hypot(a, b);
  if (c <= epsilon) return [l, 0, NaN];
  return [l, c, refNormHue((Math.atan2(b, a) * 180) / Math.PI)];
}

function refCartesianFromPolar(l, c, h) {
  const rad = (h * Math.PI) / 180;
  const chroma = Math.max(0, c);
  return [l, chroma * Math.cos(rad), chroma * Math.sin(rad)];
}

function refHueMix(hueA, hueB, w1, w2, method) {
  const aMissing = !Number.isFinite(hueA);
  const bMissing = !Number.isFinite(hueB);
  if (aMissing && bMissing) return 0;
  let h1 = refNormHue(aMissing ? hueB : hueA);
  let h2 = refNormHue(bMissing ? hueA : hueB);
  if (method === 'shorter') {
    if (h2 - h1 > 180) h1 += 360;
    else if (h2 - h1 < -180) h2 += 360;
  } else if (method === 'longer') {
    if (h2 - h1 > 0 && h2 - h1 < 180) h1 += 360;
    else if (h2 - h1 > -180 && h2 - h1 <= 0) h2 += 360;
  } else if (method === 'increasing') {
    if (h2 < h1) h2 += 360;
  } else if (method === 'decreasing') {
    if (h1 < h2) h1 += 360;
  }
  return refNormHue(h1 * w1 + h2 * w2);
}

function refHueChannel(p, q, t) {
  let x = t;
  if (x < 0) x += 1;
  if (x > 1) x -= 1;
  if (x < 1 / 6) return p + (q - p) * 6 * x;
  if (x < 1 / 2) return q;
  if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
  return p;
}

function refHslToRgb(h, s, l) {
  const hh = refNormHue(h) / 360;
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [refHueChannel(p, q, hh + 1 / 3), refHueChannel(p, q, hh), refHueChannel(p, q, hh - 1 / 3)];
}

// CSS Color 4 §4.4.1 / §7.1 sample code: saturation <= 1e-5 (0.001% on the
// 0..100 scale) or near-black/near-white lightness (|L| <= 1e-5 or
// |1 - L| <= 1e-5) makes hue powerless -> sat 0 and hue NaN.
function refRgbToHsl([r, g, b]) {
  const eps = 1e-5;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0 || Math.min(l, 1 - l) <= eps) return [NaN, 0, l];
  const s = (max - l) / Math.min(l, 1 - l);
  if (s <= eps) return [NaN, 0, l];
  let h;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [refNormHue(h * 60), s, l];
}

function refHwbToRgb(h, w, b) {
  if (w + b >= 1) {
    const gray = w / (w + b);
    return [gray, gray, gray];
  }
  const pure = refHslToRgb(h, 1, 0.5);
  const f = 1 - w - b;
  return [pure[0] * f + w, pure[1] * f + w, pure[2] * f + w];
}

// CSS Color 4 §4.4.1 / §8.1 sample code: whiteness + blackness >= 99.999%
// (1 - 1e-5 on the 0..1 scale) makes the HWB hue powerless (NaN).
function refRgbToHwb(rgb) {
  const w = Math.min(...rgb);
  const bl = 1 - Math.max(...rgb);
  if (w + bl >= 1 - 1e-5) return [NaN, w, bl];
  return [refRgbToHsl(rgb)[0], w, bl];
}

const REF_SPACES = {
  lab: {
    polar: false,
    fromSrgb: (rgb) => refLabFromSrgb(rgb),
    toSrgb: (coords) => refSrgbFromLab(coords),
  },
  oklab: {
    polar: false,
    fromSrgb: (rgb) => refOklabFromSrgb(rgb),
    toSrgb: (coords) => refSrgbFromOklab(coords),
  },
  lch: {
    polar: true,
    hueIndex: 2,
    fromSrgb: (rgb) => refPolarFromCartesian(...refLabFromSrgb(rgb), 0.0015),
    toSrgb: (coords) => refSrgbFromLab(refCartesianFromPolar(coords[0], coords[1], coords[2])),
  },
  oklch: {
    polar: true,
    hueIndex: 2,
    fromSrgb: (rgb) => refPolarFromCartesian(...refOklabFromSrgb(rgb), 0.000004),
    toSrgb: (coords) => refSrgbFromOklab(refCartesianFromPolar(coords[0], coords[1], coords[2])),
  },
  hsl: {
    polar: true,
    hueIndex: 0,
    fromSrgb: (rgb) => refRgbToHsl(rgb),
    toSrgb: (coords) => refHslToRgb(coords[0], refClamp01(coords[1]), refClamp01(coords[2])),
  },
  hwb: {
    polar: true,
    hueIndex: 0,
    fromSrgb: (rgb) => refRgbToHwb(rgb),
    toSrgb: (coords) => refHwbToRgb(coords[0], refClamp01(coords[1]), refClamp01(coords[2])),
  },
};

function referenceMix(space, aRgba, bRgba, wa, wb, method = 'shorter', alphaMult = 1) {
  const def = REF_SPACES[space];
  const premulA = aRgba[3] * wa + bRgba[3] * wb;
  if (!(premulA > 0)) return [0, 0, 0, 0];
  const ca = def.fromSrgb(aRgba.slice(0, 3));
  const cb = def.fromSrgb(bRgba.slice(0, 3));
  const mixed = [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    if (def.polar && i === def.hueIndex) continue;
    mixed[i] = (ca[i] * aRgba[3] * wa + cb[i] * bRgba[3] * wb) / premulA;
  }
  if (def.polar) mixed[def.hueIndex] = refHueMix(ca[def.hueIndex], cb[def.hueIndex], wa, wb, method);
  return [...def.toSrgb(mixed).map(refClamp01), premulA * alphaMult];
}

const RED = [1, 0, 0, 1];
const BLUE = [0, 0, 1, 1];
const LIME = [0, 1, 0, 1];
const WHITE = [1, 1, 1, 1];
const BLACK = [0, 0, 0, 1];

function oklchHueOf(color) {
  const rgb = Array.isArray(color) ? color.slice(0, 3) : [color.r, color.g, color.b];
  return refPolarFromCartesian(...refOklabFromSrgb(rgb), 0.000004)[2];
}

function angularDistanceDeg(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// ---------------------------------------------------------------------------
// 1. Rectangular space: oklab
// ---------------------------------------------------------------------------

test('M1502 oklab: red/blue midpoint golden differs from srgb purple and matches CSS Color 4 math', () => {
  const mid = assertColor('color-mix(in oklab, red, blue)', [0.5504410676, 0.3256206764, 0.6365006972, 1]);
  assertRgba(mid, referenceMix('oklab', RED, BLUE, 0.5, 0.5), TIGHT, 'oklab red/blue oracle');
  // The srgb midpoint is purple (0.5, 0, 0.5); the oklab midpoint lifts green
  // and rotates red/blue strongly: they must not collapse to the same color.
  assert.ok(Math.abs(mid.r - 0.5) > 0.04, `oklab r ${mid.r} differs from srgb midpoint 0.5`);
  assert.ok(Math.abs(mid.g) > 0.3, `oklab g ${mid.g} differs from srgb midpoint 0`);
  assert.ok(Math.abs(mid.b - 0.5) > 0.13, `oklab b ${mid.b} differs from srgb midpoint 0.5`);
  // Rectangular 50/50 mixes are order independent.
  assertRgba(parseColor('color-mix(in oklab, blue, red)'), [mid.r, mid.g, mid.b, mid.a], 1e-9, 'oklab blue/red symmetric');
  // Identity mixes reproduce the operand.
  assertColor('color-mix(in oklab, red, red)', RED, TIGHT);
  assertColor('color-mix(in oklab, white, white)', WHITE, TIGHT);
});

test('M1502 oklab: white/black and red/lime goldens', () => {
  // Oklab L midpoint 0.5 -> gamma sRGB ~0.38857, not the 0.5 srgb gray.
  const gray = assertColor('color-mix(in oklab, white, black)', [0.388572859, 0.388572859, 0.388572859, 1]);
  assertRgba(gray, referenceMix('oklab', WHITE, BLACK, 0.5, 0.5), TIGHT, 'oklab white/black oracle');
  assert.ok(Math.abs(gray.r - 0.5) > 0.1, `oklab gray ${gray.r} must differ from srgb 0.5`);
  // red + lime: Oklab midpoint sits slightly outside sRGB blue but stays in [0,1].
  const yl = assertColor('color-mix(in oklab, red, lime)', [0.816296347, 0.6603637342, 0.001770678, 1]);
  assertRgba(yl, referenceMix('oklab', RED, LIME, 0.5, 0.5), TIGHT, 'oklab red/lime oracle');
  // hsl(120 100% 25%) is green (0, 0.5, 0) in sRGB; mixing it with blue in oklab.
  const greenBlue = assertColor('color-mix(in oklab, hsl(120 100% 25%), blue)', [0, 0.4160431195, 0.6077130978, 1]);
  assertRgba(greenBlue, referenceMix('oklab', [0, 0.5, 0, 1], BLUE, 0.5, 0.5), TIGHT, 'oklab green/blue oracle');
});

test('M1502 oklab: percentage weights (20/80, 30/70, omitted side, >100 sides, under-total alpha)', () => {
  assertColor('color-mix(in oklab, red 20%, blue)', [0.2667324511, 0.2567734961, 0.8577647316, 1]);
  assertColor('color-mix(in oklab, red 30%, blue)', [0.3646874635, 0.2957790112, 0.7855941526, 1]);
  // Omitted second percentage takes 100% - 30% = 70%.
  const omitted = parseColor('color-mix(in oklab, red 30%, blue)');
  assertRgba(parseColor('color-mix(in oklab, red 30%, blue 70%)'), [omitted.r, omitted.g, omitted.b, omitted.a], 1e-12, 'omitted percent == explicit 70%');
  assertRgba(omitted, referenceMix('oklab', RED, BLUE, 0.3, 0.7), TIGHT, 'oklab 30/70 oracle');
  // Sum > 100%: weights renormalize to 50/50 and alpha stays 1.
  assertColor('color-mix(in oklab, red 80%, blue 80%)', [0.5504410676, 0.3256206764, 0.6365006972, 1]);
  // Sum < 100%: weights renormalize (20/60 -> 25/75) and alpha multiplies by 0.8.
  assertColor('color-mix(in oklab, red 20%, blue 60%)', [0.3164174757, 0.2788379121, 0.8218085755, 0.8]);
  assertColor('color-mix(in oklab, red 0%, blue 100%)', BLUE, TIGHT);
  // Existing >100-on-one-side contract (omitted other side clamps to 0).
  assertColor('color-mix(in oklab, red 120%, blue)', RED, TIGHT);
  // calc() percentages resolve through the same parser in new spaces.
  assertColor('color-mix(in oklab, red calc(30%), blue)', [0.3646874635, 0.2957790112, 0.7855941526, 1]);
  // Both sides above 100% renormalize by the sum (150/50 -> 75/25 weights).
  assertRgba(parseColor('color-mix(in oklch, red 150%, blue 50%)'), referenceMix('oklch', RED, BLUE, 0.75, 0.25, 'shorter'), TIGHT, 'oklch >100 renormalize');
});

test('M1502 oklab: alpha premultiplication, transparent operands and zero-alpha edge', () => {
  // rgba(red, .5) 50% + blue 50%: weights .5/.5, mixed alpha .75; premultiplied
  // Oklab channels are (a*0.5*0.5 + b*1*0.5)/0.75.
  const halfRedBlue = assertColor('color-mix(in oklab, rgba(255,0,0,0.5) 50%, blue 50%)', [0.3963111316, 0.3046894087, 0.7612742577, 0.75]);
  assertRgba(halfRedBlue, referenceMix('oklab', [1, 0, 0, 0.5], BLUE, 0.5, 0.5), TIGHT, 'oklab alpha premul oracle');
  // Order does not change the premultiplied result.
  assertRgba(parseColor('color-mix(in oklab, blue 50%, rgba(255,0,0,0.5) 50%)'), [halfRedBlue.r, halfRedBlue.g, halfRedBlue.b, halfRedBlue.a], 1e-9, 'oklab alpha symmetric');
  // Transparent contributes no premultiplied color: pure red at alpha .5.
  assertColor('color-mix(in oklab, transparent, red)', [1, 0, 0, 0.5], TIGHT);
  assertColor('color-mix(in oklab, transparent, #00ff00 25%)', [0, 1, 0, 0.25], TIGHT);
  // Zero-alpha red contributes nothing to premultiplied channels -> pure blue.
  const zeroRedBlue = assertColor('color-mix(in oklab, rgba(255,0,0,0) 50%, blue 50%)', [0, 0, 1, 0.5], TIGHT);
  assertRgba(zeroRedBlue, referenceMix('oklab', [1, 0, 0, 0], BLUE, 0.5, 0.5), TIGHT, 'oklab zero-alpha oracle');
  // Fully transparent mix: alpha 0, channels 0, no NaN from 0/0 unpremultiply.
  assertColor('color-mix(in oklab, transparent, transparent)', [0, 0, 0, 0], 0);
  // Under-total translucent mix: alpha = premulA * sum/100 = .75 * .5 = .375.
  const under = assertColor('color-mix(in oklab, rgba(255,0,0,0.5) 25%, blue 25%)', [0.3963111316, 0.3046894087, 0.7612742577, 0.375]);
  assertRgba(under, referenceMix('oklab', [1, 0, 0, 0.5], BLUE, 0.5, 0.5, 'shorter', 0.5), TIGHT, 'oklab under-total oracle');
});

// ---------------------------------------------------------------------------
// 2. Polar space: oklch
// ---------------------------------------------------------------------------

test('M1502 oklch: shorter vs longer hue goldens for red/blue', () => {
  const shortMix = assertColor('color-mix(in oklch, red, blue)', [0.7299065466, 0, 0.760082902, 1]);
  const longMix = assertColor('color-mix(in oklch longer hue, red, blue)', [0, 0.5757782527, 0, 1]);
  assertRgba(shortMix, referenceMix('oklch', RED, BLUE, 0.5, 0.5, 'shorter'), TIGHT, 'oklch shorter oracle');
  assertRgba(longMix, referenceMix('oklch', RED, BLUE, 0.5, 0.5, 'longer'), TIGHT, 'oklch longer oracle');
  // red hue 29.23deg, blue hue 264.05deg: shorter arc = 326.64deg, longer arc
  // = 146.64deg. The two result hues differ by 180deg (>= 60deg required).
  assert.ok(Math.abs(shortMix.r - longMix.r) > 0.7, 'shorter/longer red channel differ strongly');
  assert.ok(Math.abs(shortMix.b - longMix.b) > 0.7, 'shorter/longer blue channel differ strongly');
  const hueDelta = angularDistanceDeg(oklchHueOf(shortMix), oklchHueOf(longMix));
  assert.ok(hueDelta >= 60, `shorter/longer result hue distance ${hueDelta}deg must be >= 60deg`);
  // The two mixed hues are antipodal (326.64deg vs 146.64deg); converting
  // back through clamped sRGB shifts the measured hue slightly (~3.7deg).
  assert.ok(hueDelta > 170, `expected near-antipodal result hues (~180deg), got ${hueDelta}deg`);
  // Explicit `shorter hue` is the default.
  assertRgba(parseColor('color-mix(in oklch shorter hue, red, blue)'), [shortMix.r, shortMix.g, shortMix.b, shortMix.a], 1e-12, 'oklch shorter hue == default');
});

test('M1502 oklch: increasing/decreasing hue obey CSS Color 4 pairwise equivalences', () => {
  const shortMix = [0.7299065466, 0, 0.760082902, 1];
  const longMix = [0, 0.5757782527, 0, 1];
  // red -> blue: theta2 - theta1 = +234.82deg (> 180) => shorter == decreasing, longer == increasing.
  assertColor('color-mix(in oklch increasing hue, red, blue)', longMix, TIGHT);
  assertColor('color-mix(in oklch decreasing hue, red, blue)', shortMix, TIGHT);
  // blue -> red: theta2 - theta1 = -234.82deg (< -180) => shorter == increasing, longer == decreasing.
  assertColor('color-mix(in oklch increasing hue, blue, red)', shortMix, TIGHT);
  assertColor('color-mix(in oklch decreasing hue, blue, red)', longMix, TIGHT);
  // Matches the independent oracle for all four explicit forms.
  assertRgba(parseColor('color-mix(in oklch increasing hue, red, blue)'), referenceMix('oklch', RED, BLUE, 0.5, 0.5, 'increasing'), TIGHT, 'oklch increasing oracle');
  assertRgba(parseColor('color-mix(in oklch decreasing hue, blue, red)'), referenceMix('oklch', BLUE, RED, 0.5, 0.5, 'decreasing'), TIGHT, 'oklch decreasing oracle');
});

test('M1502 oklch: equal hues (d = 0) rotate 360deg for longer, 0deg for others', () => {
  // red oklch hue 29.23deg: longer hue full circle -> hue 209.23deg at L,C of red.
  const longRed = assertColor('color-mix(in oklch longer hue, red, red)', [0, 0.6634160014, 0.8580790646, 1]);
  assertRgba(longRed, referenceMix('oklch', RED, RED, 0.5, 0.5, 'longer'), TIGHT, 'oklch longer d=0 oracle');
  assertColor('color-mix(in oklch shorter hue, red, red)', RED, TIGHT);
  assertColor('color-mix(in oklch increasing hue, red, red)', RED, TIGHT);
  assertColor('color-mix(in oklch decreasing hue, red, red)', RED, TIGHT);
  // longer d=0 is visibly different from a no-op identity mix.
  assert.ok(Math.abs(longRed.r - 1) > 0.5, 'longer d=0 rotates away from red');
});

test('M1502 oklch: weights, under-total alpha, transparent and zero-alpha premultiplication', () => {
  assertColor('color-mix(in oklch, red 20%, blue)', [0.4214797278, 0, 0.9786719328, 1]);
  assertColor('color-mix(in oklch, red 30%, blue)', [0.5351582409, 0, 0.9263602134, 1]);
  const p20 = parseColor('color-mix(in oklch, red 20%, blue)');
  assertRgba(p20, referenceMix('oklch', RED, BLUE, 0.2, 0.8, 'shorter'), TIGHT, 'oklch 20/80 oracle');
  // Sum < 100%: weights renormalize to 50/50, alpha multiplies by .5.
  const under = assertColor('color-mix(in oklch, red 25%, blue 25%)', [0.7299065466, 0, 0.760082902, 0.5]);
  assert.ok(Math.abs(under.a - 0.5) < 1e-12, 'under-total alpha 0.5');
  // Missing (powerless) hue of transparent takes red's hue -> pure red at alpha .5.
  assertColor('color-mix(in oklch, transparent, red)', [1, 0, 0, 0.5], TIGHT);
  // Zero-alpha red still carries red's hue (hue is never premultiplied) while
  // L/C come only from opaque blue -> hue shifts from blue 264deg toward red.
  const zeroRedBlue = assertColor('color-mix(in oklch, rgba(255,0,0,0) 50%, blue 50%)', [0.6335468835, 0, 0.6745041086, 0.5]);
  assertRgba(zeroRedBlue, referenceMix('oklch', [1, 0, 0, 0], BLUE, 0.5, 0.5, 'shorter'), TIGHT, 'oklch zero-alpha hue oracle');
  assert.ok(zeroRedBlue.r > 0.5, `zero-alpha red must still pull the hue (r=${zeroRedBlue.r})`);
  // Translucent red + opaque blue: premultiplied L/C, unpremultiplied hue, alpha .75.
  const halfRedBlue = assertColor('color-mix(in oklch, rgba(255,0,0,0.5) 50%, blue 50%)', [0.698075376, 0, 0.7316350621, 0.75]);
  assertRgba(halfRedBlue, referenceMix('oklch', [1, 0, 0, 0.5], BLUE, 0.5, 0.5, 'shorter'), TIGHT, 'oklch translucent oracle');
  // Under-total translucent: alpha .75 * .5 = .375, channels unchanged.
  const underTranslucent = assertColor('color-mix(in oklch, rgba(255,0,0,0.5) 25%, blue 25%)', [0.698075376, 0, 0.7316350621, 0.375]);
  assertRgba(underTranslucent, referenceMix('oklch', [1, 0, 0, 0.5], BLUE, 0.5, 0.5, 'shorter', 0.5), TIGHT, 'oklch under-total translucent oracle');
  assertColor('color-mix(in oklch, transparent, transparent)', [0, 0, 0, 0], 0);
});

test('M1502 oklch: identity and neutral mixes stay finite', () => {
  assertColor('color-mix(in oklch, red, red)', RED, TIGHT);
  const whiteMix = assertColor('color-mix(in oklch, white, white)', WHITE, TIGHT);
  for (const k of ['r', 'g', 'b', 'a']) assert.ok(Number.isFinite(whiteMix[k]), `oklch white ${k} finite`);
  const mixedGreenBlue = assertColor('color-mix(in oklch, hsl(120 100% 25%), blue)', [0, 0.4892298599, 0.6105717775, 1]);
  assertRgba(mixedGreenBlue, referenceMix('oklch', [0, 0.5, 0, 1], BLUE, 0.5, 0.5, 'shorter'), TIGHT, 'oklch green/blue oracle');
  // Sum > 100% keeps alpha 1 and renormalizes weights.
  assertColor('color-mix(in oklch, red 80%, blue 80%)', [0.7299065466, 0, 0.760082902, 1]);
  assertColor('color-mix(in oklch, red 120%, blue)', RED, TIGHT);
  assertColor('color-mix(in oklch, red 0%, blue 100%)', BLUE, TIGHT);
});

// ---------------------------------------------------------------------------
// 3. Rectangular lab and polar lch
// ---------------------------------------------------------------------------

test('M1502 lab: red/blue, weights and white/black goldens', () => {
  const mid = assertColor('color-mix(in lab, red, blue)', [0.7902415341, 0, 0.5352759089, 1]);
  assertRgba(mid, referenceMix('lab', RED, BLUE, 0.5, 0.5), TIGHT, 'lab red/blue oracle');
  // Distinct from the srgb midpoint purple (0.5, 0, 0.5).
  assert.ok(Math.abs(mid.r - 0.5) > 0.2, `lab r ${mid.r} differs from srgb 0.5`);
  assert.ok(Math.abs(mid.b - 0.5) > 0.02, `lab b ${mid.b} differs from srgb 0.5`);
  assertColor('color-mix(in lab, red 25%, blue)', [0.6051144456, 0, 0.7629858597, 1]);
  assertColor('color-mix(in lab, white, black)', [0.4663266108, 0.4663266083, 0.4663266092, 1]);
  assertRgba(parseColor('color-mix(in lab, red 25%, blue)'), referenceMix('lab', RED, BLUE, 0.25, 0.75), TIGHT, 'lab 25/75 oracle');
  // Identity on a functional lab() color matches parseColor('lab(...)') exactly.
  const labBase = parseColor('lab(50% 20 -30)');
  assert.ok(labBase);
  assertColor('color-mix(in lab, lab(50% 20 -30), lab(50% 20 -30))', [labBase.r, labBase.g, labBase.b, labBase.a], TIGHT);
  assertColor('color-mix(in lab, red, red)', RED, TIGHT);
  // Lab L midpoint 50 -> gamma sRGB ~0.4663 gray for white/black, not 0.5.
  assert.ok(Math.abs(parseColor('color-mix(in lab, white, black)').r - 0.5) > 0.02, 'lab gray differs from srgb 0.5');
});

test('M1502 lab: alpha premultiplication and translucent operands', () => {
  const halfRedBlue = assertColor('color-mix(in lab, rgba(255,0,0,0.5) 50%, blue 50%)', [0.6786164559, 0, 0.6861194295, 0.75]);
  assertRgba(halfRedBlue, referenceMix('lab', [1, 0, 0, 0.5], BLUE, 0.5, 0.5), TIGHT, 'lab alpha premul oracle');
  assertColor('color-mix(in lab, transparent, red)', [1, 0, 0, 0.5], TIGHT);
  assertColor('color-mix(in lab, transparent 0%, red 100%)', [1, 0, 0, 1], TIGHT);
  assertColor('color-mix(in lab, transparent, transparent)', [0, 0, 0, 0], 0);
  // Under-total alpha: premul weights .25/.25 renormalize to .5/.5, alpha .375.
  const under = assertColor('color-mix(in lab, rgba(255,0,0,0.5) 25%, blue 25%)', [0.6786164559, 0, 0.6861194295, 0.375]);
  assertRgba(under, referenceMix('lab', [1, 0, 0, 0.5], BLUE, 0.5, 0.5, 'shorter', 0.5), TIGHT, 'lab under-total oracle');
});

test('M1502 lch: red/blue shorter vs longer goldens and hue equivalences', () => {
  const shortMix = assertColor('color-mix(in lch, red, blue)', [0.982282155, 0, 0.5034235533, 1]);
  const longMix = assertColor('color-mix(in lch longer hue, red, blue)', [0, 0.5164254002, 0.2924833817, 1]);
  assertRgba(shortMix, referenceMix('lch', RED, BLUE, 0.5, 0.5, 'shorter'), TIGHT, 'lch shorter oracle');
  assertRgba(longMix, referenceMix('lch', RED, BLUE, 0.5, 0.5, 'longer'), TIGHT, 'lch longer oracle');
  assert.ok(Math.abs(shortMix.r - longMix.r) > 0.9, 'lch shorter/longer red channel differ');
  assert.ok(Math.abs(shortMix.b - longMix.b) > 0.2, 'lch shorter/longer blue channel differ');
  // lch red hue 40.0deg, blue hue 306.28deg (d = +266.29deg > 180):
  // shorter == decreasing, longer == increasing.
  assertColor('color-mix(in lch increasing hue, red, blue)', longMix, TIGHT);
  assertColor('color-mix(in lch decreasing hue, red, blue)', shortMix, TIGHT);
  assertColor('color-mix(in lch increasing hue, blue, red)', shortMix, TIGHT);
  assertColor('color-mix(in lch decreasing hue, blue, red)', longMix, TIGHT);
  assertColor('color-mix(in lch shorter hue, red, blue)', shortMix, TIGHT);
});

test('M1502 lch: weights, identity, alpha premultiplication and longer d=0 full circle', () => {
  assertColor('color-mix(in lch, red, red)', RED, TIGHT);
  const lchBase = parseColor('lch(50% 30 120)');
  assert.ok(lchBase);
  assertColor('color-mix(in lch, lch(50% 30 120), lch(50% 30 120))', [lchBase.r, lchBase.g, lchBase.b, lchBase.a], TIGHT);
  assertColor('color-mix(in lch longer hue, red, red)', [0, 0.6334398158, 0.9526684702, 1]);
  assertRgba(parseColor('color-mix(in lch longer hue, red, red)'), referenceMix('lch', RED, RED, 0.5, 0.5, 'longer'), TIGHT, 'lch longer d=0 oracle');
  const weighted = parseColor('color-mix(in lch, red 25%, blue)');
  assertRgba(weighted, referenceMix('lch', RED, BLUE, 0.25, 0.75, 'shorter'), TIGHT, 'lch 25/75 oracle');
  const halfRedBlue = assertColor('color-mix(in lch, rgba(255,0,0,0.5) 50%, blue 50%)', [0.9576968242, 0, 0.4731796807, 0.75]);
  assertRgba(halfRedBlue, referenceMix('lch', [1, 0, 0, 0.5], BLUE, 0.5, 0.5, 'shorter'), TIGHT, 'lch translucent oracle');
  assertColor('color-mix(in lch, transparent, red)', [1, 0, 0, 0.5], TIGHT);
  assertColor('color-mix(in lch, transparent, transparent)', [0, 0, 0, 0], 0);
});

// ---------------------------------------------------------------------------
// 4. Polar spaces hsl and hwb: exact hue angle goldens
// ---------------------------------------------------------------------------

test('M1502 hsl: 350deg -> 10deg wrap-around methods give exact red/cyan goldens', () => {
  const A = 'hsl(350 100% 50%)';
  const B = 'hsl(10 100% 50%)';
  // shorter: theta2 10 + 360 = 370, midpoint 360 -> 0deg = red.
  assertColor(`color-mix(in hsl, ${A}, ${B})`, [1, 0, 0, 1], F32_EQ);
  assertColor(`color-mix(in hsl shorter hue, ${A}, ${B})`, [1, 0, 0, 1], F32_EQ);
  // increasing: theta2 < theta1 -> theta2 += 360 -> 370, midpoint 360 -> red.
  assertColor(`color-mix(in hsl increasing hue, ${A}, ${B})`, [1, 0, 0, 1], F32_EQ);
  // longer: no adjustment -> midpoint (350 + 10) / 2 = 180 -> cyan.
  assertColor(`color-mix(in hsl longer hue, ${A}, ${B})`, [0, 1, 1, 1], F32_EQ);
  // decreasing: theta1 < theta2 false -> no adjustment -> midpoint 180 -> cyan.
  assertColor(`color-mix(in hsl decreasing hue, ${A}, ${B})`, [0, 1, 1, 1], F32_EQ);
  // Reversed order swaps the increasing/decreasing outcomes.
  assertColor(`color-mix(in hsl shorter hue, ${B}, ${A})`, [1, 0, 0, 1], F32_EQ);
  assertColor(`color-mix(in hsl decreasing hue, ${B}, ${A})`, [1, 0, 0, 1], F32_EQ);
  assertColor(`color-mix(in hsl longer hue, ${B}, ${A})`, [0, 1, 1, 1], F32_EQ);
  assertColor(`color-mix(in hsl increasing hue, ${B}, ${A})`, [0, 1, 1, 1], F32_EQ);
  // weighted 20/80 shorter: 350*.2 + 370*.8 = 366 -> 6deg = rgb(1, 0.1, 0).
  assertColor(`color-mix(in hsl, ${A} 20%, ${B} 80%)`, [1, 0.1, 0, 1], F32_EQ);
  // weighted 20/80 longer: 350*.2 + 10*.8 = 78deg = rgb(0.7, 1, 0).
  assertColor(`color-mix(in hsl longer hue, ${A} 20%, ${B} 80%)`, [0.7, 1, 0, 1], F32_EQ);
  // weighted 25/75 shorter 0->120: hue 90 = rgb(0.5, 1, 0).
  assertColor('color-mix(in hsl, hsl(0 100% 50%) 25%, hsl(120 100% 50%) 75%)', [0.5, 1, 0, 1], F32_EQ);
  // 0->120 default shorter = hue 60 = yellow; longer = hue 240 = blue.
  assertColor('color-mix(in hsl, hsl(0 100% 50%), hsl(120 100% 50%))', [1, 1, 0, 1], F32_EQ);
  assertColor('color-mix(in hsl longer hue, hsl(0 100% 50%), hsl(120 100% 50%))', [0, 0, 1, 1], F32_EQ);
});

test('M1502 hsl: red/blue (240deg apart), 180deg boundary and equal-hue longer full circle', () => {
  // red 0deg -> blue 240deg: shorter adjusts theta1 += 360 -> midpoint 300 -> magenta.
  assertColor('color-mix(in hsl, red, blue)', [1, 0, 1, 1], F32_EQ);
  assertColor('color-mix(in hsl shorter hue, red, blue)', [1, 0, 1, 1], F32_EQ);
  assertColor('color-mix(in hsl decreasing hue, red, blue)', [1, 0, 1, 1], F32_EQ);
  // longer/increasing: 240deg arc -> midpoint 120 -> lime.
  assertColor('color-mix(in hsl longer hue, red, blue)', [0, 1, 0, 1], F32_EQ);
  assertColor('color-mix(in hsl increasing hue, red, blue)', [0, 1, 0, 1], F32_EQ);
  // d = 180 boundary: shorter and longer both take the theta1 -> theta2 arc.
  assertColor('color-mix(in hsl, hsl(0 100% 50%), hsl(180 100% 50%))', [0.5, 1, 0, 1], F32_EQ);
  assertColor('color-mix(in hsl longer hue, hsl(0 100% 50%), hsl(180 100% 50%))', [0.5, 1, 0, 1], F32_EQ);
  assertColor('color-mix(in hsl, hsl(90 100% 50%), hsl(270 100% 50%))', [0, 1, 1, 1], F32_EQ);
  assertColor('color-mix(in hsl longer hue, hsl(90 100% 50%), hsl(270 100% 50%))', [0, 1, 1, 1], F32_EQ);
  // d = 0: longer sweeps the full 360deg circle -> hue 180 cyan; others stay red.
  assertColor('color-mix(in hsl longer hue, hsl(0 100% 50%), hsl(0 100% 50%))', [0, 1, 1, 1], F32_EQ);
  assertColor('color-mix(in hsl, hsl(0 100% 50%), hsl(0 100% 50%))', [1, 0, 0, 1], F32_EQ);
  assertColor('color-mix(in hsl shorter hue, hsl(0 100% 50%), hsl(0 100% 50%))', [1, 0, 0, 1], F32_EQ);
  assertColor('color-mix(in hsl increasing hue, hsl(0 100% 50%), hsl(0 100% 50%))', [1, 0, 0, 1], F32_EQ);
  assertColor('color-mix(in hsl decreasing hue, hsl(0 100% 50%), hsl(0 100% 50%))', [1, 0, 0, 1], F32_EQ);
  // Sum > 100% keeps alpha 1 after renormalization.
  assertColor('color-mix(in hsl, red 80%, blue 80%)', [1, 0, 1, 1], F32_EQ);
});

test('M1502 hsl: powerless hue, alpha premultiplication, under-total alpha and transparent', () => {
  // white has no hue (saturation 0): it takes red's hue 0 -> hsl(0 50% 75%).
  assertColor('color-mix(in hsl, white, red)', [0.875, 0.625, 0.625, 1], F32_EQ);
  // Identity round trip through hsl.
  assertColor('color-mix(in hsl, hsl(120 50% 50%), hsl(120 50% 50%))', [0.25, 0.75, 0.25, 1], F32_EQ);
  assertColor('color-mix(in hsl, red 30%, blue)', [0.6, 0, 1, 1], F32_EQ);
  // Under-total: 25/25 -> magenta with alpha .5.
  assertColor('color-mix(in hsl, red 25%, blue 25%)', [1, 0, 1, 0.5], F32_EQ);
  // Translucent red + opaque blue: hue is not premultiplied, so magenta at alpha .75.
  assertColor('color-mix(in hsl, rgba(255,0,0,0.5) 50%, blue 50%)', [1, 0, 1, 0.75], F32_EQ);
  // Under-total translucent: alpha .75 * .5 = .375.
  assertColor('color-mix(in hsl, rgba(255,0,0,0.5) 25%, blue 25%)', [1, 0, 1, 0.375], F32_EQ);
  // Transparent black has a missing hue -> red's hue, red's s/l, alpha .5.
  assertColor('color-mix(in hsl, transparent, red)', [1, 0, 0, 0.5], F32_EQ);
  assertColor('color-mix(in hsl, transparent, transparent)', [0, 0, 0, 0], 0);
});

test('M1502 hwb: hue interpolation, gray normalization and channel mixing goldens', () => {
  // hwb(0 0% 0%) is red, hwb(240 0% 0%) is blue: shorter -> magenta, longer -> lime.
  assertColor('color-mix(in hwb, hwb(0 0% 0%), hwb(240 0% 0%))', [1, 0, 1, 1], F32_EQ);
  assertColor('color-mix(in hwb longer hue, hwb(0 0% 0%), hwb(240 0% 0%))', [0, 1, 0, 1], F32_EQ);
  assertColor('color-mix(in hwb decreasing hue, hwb(0 0% 0%), hwb(240 0% 0%))', [1, 0, 1, 1], F32_EQ);
  assertColor('color-mix(in hwb increasing hue, hwb(0 0% 0%), hwb(240 0% 0%))', [0, 1, 0, 1], F32_EQ);
  // d = 180 boundary keeps the theta1 -> theta2 arc for both shorter and longer.
  assertColor('color-mix(in hwb, hwb(0 0% 0%), hwb(180 0% 0%))', [0.5, 1, 0, 1], F32_EQ);
  assertColor('color-mix(in hwb longer hue, hwb(0 0% 0%), hwb(180 0% 0%))', [0.5, 1, 0, 1], F32_EQ);
  // d = 0 longer full circle: hwb(0) -> hue 180 -> cyan; others stay red.
  assertColor('color-mix(in hwb longer hue, hwb(0 0% 0%), hwb(0 0% 0%))', [0, 1, 1, 1], F32_EQ);
  assertColor('color-mix(in hwb, hwb(0 0% 0%), hwb(0 0% 0%))', [1, 0, 0, 1], F32_EQ);
  // Channel mix: w .2/.4 -> .3, b .4/.2 -> .3, hue 0/120 -> 60 -> (0.7, 0.7, 0.3).
  assertColor('color-mix(in hwb, hwb(0 20% 40%), hwb(120 40% 20%))', [0.7, 0.7, 0.3, 1], F32_EQ);
  // White (hue missing) + red: gray w/b mix .5/0 at hue 0 -> rgb(1, .5, .5).
  assertColor('color-mix(in hwb, white, red)', [1, 0.5, 0.5, 1], F32_EQ);
  // White + black: both hues missing, w .5 + b .5 = 1 -> gray .5 (w/(w+b)).
  assertColor('color-mix(in hwb, white, black)', [0.5, 0.5, 0.5, 1], F32_EQ);
  // Sum > 100%: renormalize weights, alpha 1.
  assertColor('color-mix(in hwb, hwb(0 0% 0%) 80%, hwb(240 0% 0%) 80%)', [1, 0, 1, 1], F32_EQ);
});

test('M1502 hwb: alpha premultiplication, under-total alpha and transparent', () => {
  // Translucent red + opaque blue: w/b stay 0, hue magenta, alpha .75.
  assertColor('color-mix(in hwb, rgba(255,0,0,0.5) 50%, blue 50%)', [1, 0, 1, 0.75], F32_EQ);
  // Under-total: hue 300 -> magenta, alpha .5.
  assertColor('color-mix(in hwb, hwb(0 0% 0%) 25%, hwb(240 0% 0%) 25%)', [1, 0, 1, 0.5], F32_EQ);
  // Under-total translucent: alpha .75 * .5 = .375.
  assertColor('color-mix(in hwb, rgba(255,0,0,0.5) 25%, blue 25%)', [1, 0, 1, 0.375], F32_EQ);
  // Transparent (black, hue missing) + red: red at alpha .5.
  assertColor('color-mix(in hwb, transparent, red)', [1, 0, 0, 0.5], F32_EQ);
  // Zero-alpha red contributes no premultiplied whiteness/blackness, so white's
  // w = 1 dominates -> white at alpha .5 (w + b >= 1 gray normalization).
  assertColor('color-mix(in hwb, rgba(255,0,0,0) 50%, white 50%)', [1, 1, 1, 0.5], F32_EQ);
  assertColor('color-mix(in hwb, transparent, transparent)', [0, 0, 0, 0], 0);
});

test('M1502 R1: HSL/HWB powerless-hue epsilons (CSS Color 4 §4.4.1/§7.1/§8.1) match review repro goldens', () => {
  const cases = [
    ['color-mix(in hsl, color(display-p3 0.5 0.5 0.5), blue)', [0.25, 0.25, 0.75, 1]],
    ['color-mix(in hwb, color(display-p3 0.5 0.5 0.5), blue)', [0.25, 0.25, 0.75, 1]],
    ['color-mix(in hsl, lab(50 0 0), blue)', [0.24158165, 0.24158165, 0.72474496, 1]],
    ['color-mix(in hsl, oklab(0.55 0 0), blue)', [0.23617399, 0.23617399, 0.70852196, 1]],
    ['color-mix(in hsl, oklch(0.9 0 0), blue)', [0.52736242, 0.52736242, 0.84245414, 1]],
    ['color-mix(in hwb, lab(50 0 0), blue)', [0.2331633, 0.2331633, 0.73316331, 1]],
    ['color-mix(in hwb, hwb(120 59.999% 40%), blue)', [0.299995, 0.299995, 0.8, 1]],
    ['color-mix(in hsl, rgb(0.00001% 0 0), blue)', [0.125, 0.125, 0.375, 1]],
  ];
  const lefts = [
    'color(display-p3 0.5 0.5 0.5)',
    'lab(50 0 0)',
    'oklab(0.55 0 0)',
    'oklch(0.9 0 0)',
    'rgb(0.00001% 0 0)',
  ];
  // Every left operand is achromatic within the CSS Color 4 epsilons: both
  // hsl and hwb forward conversions must mark hue powerless (NaN) and hsl
  // must zero saturation once the hue is missing.
  for (const css of lefts) {
    const left = parseColor(css);
    assert.ok(left, `${css} parses`);
    const hsl = refRgbToHsl([left.r, left.g, left.b]);
    assert.ok(Number.isNaN(hsl[0]), `${css}: hsl hue powerless (NaN), got ${hsl[0]}`);
    assert.equal(hsl[1], 0, `${css}: hsl saturation zeroed`);
    assert.ok(Number.isNaN(hsl[0]) || Number.isFinite(hsl[0]), `${css}: hue is NaN or finite`);
    assert.ok(Number.isFinite(hsl[2]) && hsl[2] >= 0 && hsl[2] <= 1, `${css}: hsl lightness finite in [0,1]`);
    const hwb = refRgbToHwb([left.r, left.g, left.b]);
    assert.ok(Number.isNaN(hwb[0]), `${css}: hwb hue powerless (NaN), got ${hwb[0]}`);
    assert.ok(Number.isNaN(hwb[0]) || Number.isFinite(hwb[0]), `${css}: hwb hue is NaN or finite`);
  }
  // hwb(120 59.999% 40%): W + B = 99.999% >= 1 - 1e-5 -> HWB hue powerless,
  // while HSL saturation (~1.25e-5) sits just above the HSL epsilon so hsl
  // still sees hue 120deg. The kernel applies the epsilon to the parsed
  // operand (59.999% + 40% = 99.999% >= 99.999%), which the mix golden pins;
  // recomputing w + b from the f32-quantized channels lands 1.3e-8 under the
  // threshold, so the test-side forward oracle cannot be used at this edge.
  const edge = parseColor('hwb(120 59.999% 40%)');
  assert.ok(edge);
  assert.ok(59.999 + 40 >= 100 - 1e-3, 'hwb edge: operand W+B at the powerless threshold');
  const edgeRgb = [edge.r, edge.g, edge.b];
  const edgeMix = parseColor('color-mix(in hwb, hwb(120 59.999% 40%), blue)');
  assert.ok(edgeMix, 'hwb edge mix parses');
  // Powerless left hue -> blue's hue 240 is used: hwb(240 0.299995 0.2).
  assert.ok(Math.abs(edgeMix.g - 0.299995) <= EPS, `hwb edge mix g: ${edgeMix.g}`);
  assert.ok(Math.abs(edgeMix.b - 0.8) <= EPS, `hwb edge mix b: ${edgeMix.b}`);
  assert.ok(Math.abs(refRgbToHsl(edgeRgb)[0] - 120) < 1e-3, 'hwb edge: hsl hue stays 120');
  for (const [css, expected] of cases) {
    const mixed = assertColor(css, expected, EPS);
    for (const k of ['r', 'g', 'b', 'a']) {
      assert.ok(Number.isFinite(mixed[k]), `${css}: ${k} finite (NaN hue never leaks): ${mixed[k]}`);
    }
  }
  // The test-side oracle with the same epsilon rules reproduces every golden.
  // (For the hwb edge the oracle takes the spec-exact operand rgb, since the
  // f32-quantized channels land 1.3e-8 below the powerlessness threshold.)
  const p3Gray = parseColor('color(display-p3 0.5 0.5 0.5)');
  assert.ok(p3Gray);
  const p3Rgba = [p3Gray.r, p3Gray.g, p3Gray.b, p3Gray.a];
  assertRgba(parseColor('color-mix(in hsl, color(display-p3 0.5 0.5 0.5), blue)'), referenceMix('hsl', p3Rgba, BLUE, 0.5, 0.5), TIGHT, 'oracle hsl p3 gray');
  assertRgba(parseColor('color-mix(in hwb, color(display-p3 0.5 0.5 0.5), blue)'), referenceMix('hwb', p3Rgba, BLUE, 0.5, 0.5), TIGHT, 'oracle hwb p3 gray');
  const labGray = parseColor('lab(50 0 0)');
  assert.ok(labGray);
  const labRgba = [labGray.r, labGray.g, labGray.b, labGray.a];
  assertRgba(parseColor('color-mix(in hsl, lab(50 0 0), blue)'), referenceMix('hsl', labRgba, BLUE, 0.5, 0.5), TIGHT, 'oracle hsl lab gray');
  assertRgba(parseColor('color-mix(in hwb, lab(50 0 0), blue)'), referenceMix('hwb', labRgba, BLUE, 0.5, 0.5), TIGHT, 'oracle hwb lab gray');
  const oklabGray = parseColor('oklab(0.55 0 0)');
  assert.ok(oklabGray);
  assertRgba(parseColor('color-mix(in hsl, oklab(0.55 0 0), blue)'), referenceMix('hsl', [oklabGray.r, oklabGray.g, oklabGray.b, 1], BLUE, 0.5, 0.5), TIGHT, 'oracle hsl oklab gray');
  const oklchGray = parseColor('oklch(0.9 0 0)');
  assert.ok(oklchGray);
  assertRgba(parseColor('color-mix(in hsl, oklch(0.9 0 0), blue)'), referenceMix('hsl', [oklchGray.r, oklchGray.g, oklchGray.b, 1], BLUE, 0.5, 0.5), TIGHT, 'oracle hsl oklch gray');
  assertRgba(parseColor('color-mix(in hwb, hwb(120 59.999% 40%), blue)'), referenceMix('hwb', [0.59999, 0.6, 0.59999, 1], BLUE, 0.5, 0.5), EPS, 'oracle hwb edge');
  const nearBlack = parseColor('rgb(0.00001% 0 0)');
  assert.ok(nearBlack);
  assertRgba(parseColor('color-mix(in hsl, rgb(0.00001% 0 0), blue)'), referenceMix('hsl', [nearBlack.r, nearBlack.g, nearBlack.b, 1], BLUE, 0.5, 0.5), TIGHT, 'oracle hsl near-black');
  // §4.4.1: polarCoordsFromCartesian zeroes tiny chroma once hue is missing.
  assertColor('color-mix(in lch, white, white)', WHITE, TIGHT);
  assertColor('color-mix(in oklch, white, white)', WHITE, TIGHT);
  const okGrayMix = assertColor('color-mix(in oklch, white, black)', [0.388572859, 0.388572859, 0.388572859, 1], TIGHT);
  for (const k of ['r', 'g', 'b', 'a']) assert.ok(Number.isFinite(okGrayMix[k]), `oklch white/black ${k} finite`);
});

// ---------------------------------------------------------------------------
// 5. Nested mixes and cross-space chaining
// ---------------------------------------------------------------------------

test('M1502 nested color-mix across different spaces', () => {
  // inner hsl(red, yellow): hue 30, s 100%, l 50% = rgb(1, 0.5, 0); then
  // mix that with blue in oklch.
  const nested = assertColor('color-mix(in oklch, color-mix(in hsl, red, yellow), blue)', [0.8243015236, 0.086233884, 0.6843725247, 1]);
  assertRgba(nested, referenceMix('oklch', [1, 0.5, 0, 1], BLUE, 0.5, 0.5, 'shorter'), TIGHT, 'nested hsl->oklch oracle');
  // inner oklab(red, blue) then outer oklab with lime.
  const innerOklab = referenceMix('oklab', RED, BLUE, 0.5, 0.5);
  const nestedOklab = assertColor('color-mix(in oklab, color-mix(in oklab, red, blue), lime)', [0.4889017415, 0.6811741885, 0.5123970301, 1]);
  assertRgba(nestedOklab, referenceMix('oklab', innerOklab, LIME, 0.5, 0.5), TIGHT, 'nested oklab oracle');
  // inner hsl mix feeds hwb mix; inner oklab feeds lch mix.
  const innerHsl = parseColor('color-mix(in hsl, red, blue)');
  const outerHwb = parseColor('color-mix(in hwb, color-mix(in hsl, red, blue), white)');
  assert.ok(innerHsl && outerHwb);
  assertRgba(outerHwb, referenceMix('hwb', [innerHsl.r, innerHsl.g, innerHsl.b, innerHsl.a], WHITE, 0.5, 0.5, 'shorter'), TIGHT, 'nested hsl->hwb oracle');
  const innerOklab2 = parseColor('color-mix(in oklab, red, blue)');
  const outerLch = parseColor('color-mix(in lch, color-mix(in oklab, red, blue), blue)');
  assert.ok(innerOklab2 && outerLch);
  assertRgba(outerLch, referenceMix('lch', [innerOklab2.r, innerOklab2.g, innerOklab2.b, innerOklab2.a], BLUE, 0.5, 0.5, 'shorter'), TIGHT, 'nested oklab->lch oracle');
  // Nested mix with weights and alpha multiplier across spaces.
  const nestedAlpha = parseColor('color-mix(in oklch, color-mix(in hsl, red 25%, blue 25%), transparent 20%)');
  assert.ok(nestedAlpha);
  assert.ok(Number.isFinite(nestedAlpha.r) && Number.isFinite(nestedAlpha.a), 'nested under-total stays finite');
});

// ---------------------------------------------------------------------------
// 6. currentColor inside new spaces
// ---------------------------------------------------------------------------

test('M1502 currentColor resolves inside every new interpolation space', () => {
  const redObj = { r: 1, g: 0, b: 0, a: 1 };
  const oklabMid = parseColor('color-mix(in oklab, red, blue)');
  assertColor('color-mix(in oklab, currentColor, blue)', [oklabMid.r, oklabMid.g, oklabMid.b, oklabMid.a], 1e-12, redObj);
  assertColor('color-mix(in oklab, currentColor, blue)', [oklabMid.r, oklabMid.g, oklabMid.b, oklabMid.a], 1e-12, 'red');
  assertColor('color-mix(in oklab, CURRENTCOLOR, blue)', [oklabMid.r, oklabMid.g, oklabMid.b, oklabMid.a], 1e-12, redObj);
  assertColor('color-mix(in hsl, currentColor, blue)', [1, 0, 1, 1], 1e-9, redObj);
  assertColor('color-mix(in hwb, currentColor, blue)', [1, 0, 1, 1], 1e-9, redObj);
  const oklchExpected = parseColor('color-mix(in oklch, red, blue)');
  assertColor('color-mix(in oklch, currentColor, blue)', [oklchExpected.r, oklchExpected.g, oklchExpected.b, oklchExpected.a], 1e-12, redObj);
  // currentColor as a string resolves through parseColor recursively.
  const limeBlue = parseColor('color-mix(in oklch, lime, blue)');
  assertColor('color-mix(in oklch, currentColor, blue)', [limeBlue.r, limeBlue.g, limeBlue.b, limeBlue.a], 1e-12, 'lime');
  // Missing currentColor fails closed to null.
  assert.equal(parseColor('color-mix(in oklab, currentColor, blue)'), null);
  assert.equal(parseColor('color-mix(in oklch, currentColor, blue)'), null);
  assert.equal(parseColor('color-mix(in hsl, currentColor, blue)'), null);
  assert.equal(parseColor('color-mix(in hwb, currentColor, blue)'), null);
});

// ---------------------------------------------------------------------------
// 7. Syntax gate: unsupported spaces and invalid hue-method forms return null
// ---------------------------------------------------------------------------

test('M1502 unsupported interpolation spaces stay fail-safe null', () => {
  for (const space of ['display-p3', 'xyz', 'xyz-d50', 'xyz-d65', 'a98-rgb', 'prophoto-rgb', 'rec2020', 'foo']) {
    assert.equal(parseColor(`color-mix(in ${space}, red, blue)`), null, `${space} unsupported -> null`);
  }
  // Unsupported space also fails a gradient stop.
  assert.equal(parseGradient('linear-gradient(color-mix(in display-p3, red, blue), #fff)'), null);
  assert.equal(parseGradient('linear-gradient(color-mix(in xyz, red, blue), #fff)'), null);
  // A hue interpolation method is only valid on polar spaces.
  assert.equal(parseColor('color-mix(in srgb longer hue, red, blue)'), null);
  assert.equal(parseColor('color-mix(in srgb-linear shorter hue, red, blue)'), null);
  assert.equal(parseColor('color-mix(in srgb gamma longer hue, red, blue)'), null);
  assert.equal(parseColor('color-mix(in lab longer hue, red, blue)'), null);
  assert.equal(parseColor('color-mix(in oklab decreasing hue, red, blue)'), null);
});

test('M1502 malformed hue interpolation method forms return null', () => {
  const bad = [
    'color-mix(in oklch hue longer, red, blue)', // wrong token order
    'color-mix(in oklch hue shorter, red, blue)',
    'color-mix(in oklch hue, red, blue)', // missing method keyword
    'color-mix(in oklch longer, red, blue)', // missing literal `hue`
    'color-mix(in oklch shorter, red, blue)',
    'color-mix(in oklch increasing, red, blue)',
    'color-mix(in oklch longer hue extra, red, blue)', // extra token
    'color-mix(in oklch bogus hue, red, blue)', // unknown method
    'color-mix(in hsl shorter huee, red, blue)', // misspelled `hue`
    'color-mix(in hsl longer hue hue, red, blue)',
    'color-mix(in lch shorter uhe, red, blue)',
    'color-mix(in hwb longest hue, red, blue)',
    'color-mix(in , red, blue)',
  ];
  for (const css of bad) assert.equal(parseColor(css), null, `${css} -> null`);
  // Valid method spellings with different casing/whitespace still parse.
  const longMix = parseColor('color-mix(in oklch longer hue, red, blue)');
  assert.ok(longMix);
  assertRgba(parseColor('COLOR-MIX(IN OKLCH LONGER HUE, RED, BLUE)'), [longMix.r, longMix.g, longMix.b, longMix.a], 1e-12, 'uppercase method');
  assertRgba(parseColor('color-mix( in   oklch   longer   hue , red , blue )'), [longMix.r, longMix.g, longMix.b, longMix.a], 1e-12, 'extra whitespace method');
  assertRgba(parseColor('color-mix(in oklch Longer Hue, red, blue)'), [longMix.r, longMix.g, longMix.b, longMix.a], 1e-12, 'mixed-case method');
});

test('M1502 malformed operands in new spaces still return null', () => {
  const bad = [
    'color-mix(red, blue)',
    'color-mix(oklch, red, blue)',
    'color-mix(in oklch, red)',
    'color-mix(in oklch, red, blue, green)',
    'color-mix(in oklch, , blue)',
    'color-mix(in oklch, red -10%, blue)',
    'color-mix(in oklch, red 50% 50%, blue)',
    'color-mix(in oklch, red blue, green)',
    'color-mix(in oklch, 50%, blue)',
    'color-mix(in oklch, notacolor, blue)',
    'color-mix(in hsl, red 0%, blue 0%)',
    'color-mix(in hwb, red 50%, blue',
    'color-mix(in lab, red 50%, blue',
  ];
  for (const css of bad) assert.equal(parseColor(css), null, `${css} -> null`);
});

test('M1502 nesting depth guard preserved for new spaces', () => {
  let ok = 'red';
  for (let i = 0; i < 10; i += 1) ok = `color-mix(in oklch, ${ok}, blue)`;
  assert.ok(parseColor(ok), '10 nested oklch mixes still parse (within COLOR_MIX_MAX_DEPTH)');
  let deep = 'red';
  for (let i = 0; i < 30; i += 1) deep = `color-mix(in oklab, ${deep}, blue)`;
  assert.equal(parseColor(deep), null, '30 nested oklab mixes fail safe to null');
  let deepHsl = 'red';
  for (let i = 0; i < 30; i += 1) deepHsl = `color-mix(in hsl longer hue, ${deepHsl}, blue)`;
  assert.equal(parseColor(deepHsl), null, '30 nested hsl long mixes fail safe to null');
});

// ---------------------------------------------------------------------------
// 8. Integration into gradient/filter color slots and unchanged srgb behavior
// ---------------------------------------------------------------------------

test('M1502 new mix spaces flow into gradient stops and filter drop-shadow colors', () => {
  const gradHsl = parseGradient('linear-gradient(color-mix(in hsl longer hue, red, blue), #fff)');
  assert.ok(gradHsl, 'gradient with hsl longer hue mix parses');
  assertRgba(gradHsl.stops[0].color, [0, 1, 0, 1], 1e-9, 'gradient hsl longer stop');
  const gradOklch = parseGradient('linear-gradient(color-mix(in oklch, red, blue) 20%, #fff)');
  assert.ok(gradOklch, 'gradient with oklch mix parses');
  assert.ok(Math.abs(gradOklch.stops[0].position - 0.2) <= F32_EQ, `gradient stop position: ${gradOklch.stops[0].position}`);
  assertRgba(gradOklch.stops[0].color, [0.7299065466, 0, 0.760082902, 1], EPS, 'gradient oklch stop');
  const gradOklab = parseGradient('linear-gradient(color-mix(in oklab, red, blue) 25%, blue)');
  assert.ok(gradOklab);
  assertRgba(gradOklab.stops[0].color, [0.5504410676, 0.3256206764, 0.6365006972, 1], EPS, 'gradient oklab stop');
  const filters = parseFilterList('drop-shadow(1px 2px color-mix(in oklab, red, blue))');
  assert.ok(filters && filters.length === 1);
  assertRgba(filters[0].color, [0.5504410676, 0.3256206764, 0.6365006972, 1], EPS, 'filter oklab color');
  const filtersHsl = parseFilterList('drop-shadow(1px 2px color-mix(in hsl longer hue, red, blue))');
  assert.ok(filtersHsl && filtersHsl.length === 1);
  assertRgba(filtersHsl[0].color, [0, 1, 0, 1], 1e-9, 'filter hsl longer color');
  // Still-unsupported display-p3 mix fails the drop-shadow closed.
  assert.equal(parseFilterList('drop-shadow(1px 2px color-mix(in display-p3, red, blue))'), null);
});

test('M1502 existing srgb and srgb-linear color-mix behavior is unchanged', () => {
  assertColor('color-mix(in srgb, red, blue)', [0.5, 0, 0.5, 1], F32_EQ);
  assertColor('color-mix(in srgb, red 25%, blue 25%)', [0.5, 0, 0.5, 0.5], F32_EQ);
  assertColor('color-mix(in srgb, red 30%, blue)', [0.3, 0, 0.7, 1], F32_EQ);
  assertColor('color-mix(in srgb, red 80%, blue 80%)', [0.5, 0, 0.5, 1], F32_EQ);
  assertColor('color-mix(in srgb, red 150%, blue 50%)', [0.75, 0, 0.25, 1], F32_EQ);
  assertColor('color-mix(in srgb, red 120%, blue)', [1, 0, 0, 1], F32_EQ);
  assertColor('color-mix(in srgb, transparent, transparent)', [0, 0, 0, 0], 0);
  assertColor('color-mix(in srgb, rgba(255,0,0,0.5) 50%, blue 50%)', [1 / 3, 0, 2 / 3, 0.75], F32_EQ);
  // srgb-linear still linearizes before mixing (linear midpoint 0.5 -> gamma 0.73536).
  const gammaMid = 1.055 * Math.pow(0.5, 1 / 2.4) - 0.055;
  assertColor('color-mix(in srgb-linear, red, blue)', [gammaMid, 0, gammaMid, 1], F32_EQ);
  assertColor('color-mix(in srgb linear, red, blue)', [gammaMid, 0, gammaMid, 1], F32_EQ);
  assertColor('color-mix(in srgb gamma, red, blue)', [0.5, 0, 0.5, 1], F32_EQ);
  // Legacy spellings still reject a hue method and bad spaces.
  assert.equal(parseColor('color-mix(in srgb linear longer hue, red, blue)'), null);
  assert.equal(parseColor('color-mix(in srgb gamma shorter hue, red, blue)'), null);
});
