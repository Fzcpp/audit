import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  NAMED_COLORS,
  formatCssColor,
  interpolateCssColor,
  isCssColorString,
  mixCssColor,
  parseCssColor,
} from '../../src/transition/color-tween.mjs';
import { parseColor } from '../../src/air-style/values.mjs';
import { parseShadowColorAlpha } from '../../src/air-canvas-host/canvas-backend.mjs';

// M1464: color-tween + canvas-backend color convergence parity.
// Canonical owner: air-style/values.mjs parseColor ({r,g,b,a} floats or null).
// color-tween parseCssColor must agree with it within 1e-6 on every string the
// canonical parser accepts (except the documented CT-strict legacy set below,
// where CT throws RangeError by its pre-existing WPT contract), and must keep
// accepting its extended set (148 named colors, modern `none` components).
// canvas-backend parseShadowColorAlpha must report the canonical alpha.

const EPS = 1e-6;

function approxRgba(actual, expected, msg) {
  assert.ok(actual && typeof actual.length === 'number' && actual.length >= 4, `${msg}: expected 4-channel result, got ${String(actual)}`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Number.isFinite(actual[i]), `${msg}: channel[${i}] not finite: ${actual[i]}`);
    assert.ok(Math.abs(actual[i] - expected[i]) <= EPS, `${msg}: channel[${i}] ${actual[i]} != ${expected[i]} (tol ${EPS})`);
  }
}

function valArr(text, currentColor = null) {
  const p = parseColor(text, currentColor);
  return p ? [p.r, p.g, p.b, p.a] : null;
}

// --- Corpus (parity subset: canonical non-null unless noted) ---
const HEX_FORMS = [
  '#f00', '#0f0', '#00f', '#123', '#abc', '#ABC', '#000', '#fff',
  '#f00a', '#1234', '#ABCD', '#f00f', '#f000',
  '#ff8800', '#112233', '#FF8800', '#fedcba', '  #FEDCBA  ',
  '#ff880080', '#11223344', '#00000000', '#ffffffff', '#12345678', '#78f0ffd9',
];

const RGB_FORMS = [
  'rgb(255, 0, 0)', 'rgb(255,0,128)', 'rgba(255, 0, 0, 0.25)', 'rgba(255, 0, 0, 50%)',
  'rgb(100%, 0%, 50%)', 'rgb(100%, 50%, 25%)', 'rgba(100%, 0%, 0%, 25%)',
  'rgb(255 128 0 / 0.25)', 'rgb(255 128 0 / 25%)', 'rgba(255 128 0 / 25%)', 'rgba(255 0 0)',
  'rgb(255 20% 102)', 'rgb(250% 51 40%)', 'rgb(42%, 3%, 50%)',
  'rgb(-2, 3, 4)', 'rgb(100, 200, 300)', 'rgba(20, 10, 0, -10)', 'rgba(20, 10, 0, 12)',
  'rgba(0%, 0%, 0%, 250%)', 'rgba(0%, 0%, 0%, -50%)',
  'rgb(1e2 0.5e2 25 / 2.5e-1)', 'RGB(100%\t0% 0% / 50%)',
  'rgb(0 0 0 / 2)', 'rgb(0 0 0 / -1)', 'rgb(0, 0, 0)', 'rgba(0, 255, 255, 0.5)',
  'rgba(0,255,255,50%)', 'rgb(0, 255, 255)', 'rgb(0 255 255 / 25%)',
];

const HSL_FORMS = [
  'hsl(0, 100%, 50%)', 'hsl(120deg 100% 50%)', 'hsl(240 100% 50%)',
  'hsl(0.5turn 100% 50%)', 'hsl(0.25turn 100% 50%)', 'hsl(100grad 100% 50%)',
  'hsl(2rad 100% 50%)', 'hsl(360 100% 50%)', 'hsl(480deg 100% 50%)',
  'hsl(-120deg 100% 50%)', 'hsl(1turn 100% 50%)', 'hsl(-0.5turn 100% 50%)',
  'hsla(0, 0%, 0%, 0)', 'hsl(0, 0%, 0%, 0)', 'hsl(120, 100%, 50%, 25%)',
  'hsla(120 100% 50% / 50%)', 'HSLA(0 100% 50% / 0.2)', 'HSL(120, 100%, 50%)',
  'hsl(120 30% 50%)', 'hsl(120 100% 30%)', 'hsl(0 -50% 40%)', 'hsl(1rad 0% 50%)',
  'hsla(180, 100%, 50%, 0.35)', 'hsl(780, 100%, 37.5%)', 'hsl(-300, 100%, 37.5%)',
];

const HWB_LAB_FORMS = [
  'hwb(120 0% 0%)', 'hwb(0 0% 0%)', 'hwb(240 10% 20% / 0.5)', 'hwb(0 60% 60%)', 'hwb(120deg 15% 25%)',
  'lab(50% 20 -30)', 'lab(0% 0 0)', 'lab(100% 0 0)', 'lab(88% -45 -12 / 0.35)', 'lab(50% 20 -30 / 50%)',
  'lch(50% 30 120)', 'lch(70% 40 200 / 0.25)', 'lch(0% 0 0)',
  'oklab(0.7 0.1 -0.1)', 'oklab(0.5 0 0 / 0.8)', 'oklab(1 0 0)', 'oklab(0 0 0)',
  'oklch(0.7 0.15 180)', 'oklch(0.85 0.15 190 / 0.5)', 'oklch(0.5 0.1 90)',
];

const COLOR_FN_FORMS = [
  'color(srgb 1 0 0)', 'color(srgb 1 0 0 / 0.5)', 'color(srgb 100% 0% 0%)',
  'color(srgb 0.2 0.4 0.6 / 25%)', 'color(srgb 0 0 0)',
];

const COLOR_MIX_FORMS = [
  'color-mix(in srgb, red 50%, blue)',
  'color-mix(in srgb, red, blue)',
  'color-mix(in srgb, #f00 50%, #00f)',
  'color-mix(in srgb, rgb(255 0 0) 25%, rgb(0 0 255))',
  'color-mix(in srgb-linear, red, blue)',
  'color-mix(in srgb-linear, red 25%, blue 75%)',
  'color-mix(in srgb, color-mix(in srgb, red, blue), green)',
  'color-mix(in srgb, color-mix(in srgb-linear, red, blue) 50%, white)',
  'color-mix(in srgb, transparent, blue)',
  'color-mix(in srgb, rebeccapurple 50%, blue)',
];

const NAMED_SUBSET = [
  'red', 'green', 'lime', 'blue', 'yellow', 'cyan', 'aqua', 'magenta', 'fuchsia',
  'gray', 'grey', 'silver', 'maroon', 'olive', 'teal', 'navy', 'purple', 'orange',
  'gold', 'pink', 'brown', 'indigo', 'violet', 'coral', 'tomato', 'crimson',
  'darkgray', 'darkgrey', 'lightgray', 'lightgrey', 'dimgray', 'whitesmoke',
  'beige', 'ivory', 'khaki', 'skyblue', 'steelblue', 'slategray', 'midnightblue',
  'darkblue', 'darkgreen', 'darkred', 'darkorange', 'rebeccapurple', 'black', 'white',
];

// CT-extended modern `none`/unitless forms: canonical returns null (or alpha 1
// for `none` alpha in hsl/color), CT resolves per CSS Color 4 S4.4 / WPT.
const CT_EXTENDED = [
  ['rgb(none none none)', [0, 0, 0, 1]],
  ['rgb(none none none / 50%)', [0, 0, 0, 0.5]],
  ['rgb(none none none / none)', [0, 0, 0, 0]],
  ['rgb(128 none none / none)', [128 / 255, 0, 0, 0]],
  ['rgb(255 255 255 / none)', [1, 1, 1, 0]],
  ['hsl(120 30 50)', [0.35, 0.65, 0.35, 1]],
  ['hsl(120 30% 50)', [0.35, 0.65, 0.35, 1]],
  ['hsl(30 -50 60)', [0.6, 0.6, 0.6, 1]],
  ['hsl(none none none)', [0, 0, 0, 1]],
  ['hsl(120 none 50%)', [0.5, 0.5, 0.5, 1]],
  ['hsl(120 100% 50% / none)', [0, 1, 0, 0]],
  ['color(srgb none none none / none)', [0, 0, 0, 0]],
  ['color(srgb 1 none 0.5 / 0.25)', [1, 0, 0.5, 0.25]],
];

// Documented CT-strict set: canonical accepts leniently, CT throws RangeError
// per its pre-existing WPT-derived contract (must stay a clean RangeError).
const CT_STRICT_REJECTS = [
  'rgb(10%, 50%, 0)',
  'rgb(255, 50%, 0%)',
  'rgb(0, 0, 0deg)',
  'rgb(1px, 0, 0)',
  'rgb(257, 0, 5 / 0)',
  'rgb(0, 0, 0 / 0.5)',
  'hsl(none, 100%, 50%)',
  'hsl(10, 50%, 0)',
];

function isFourDigitHex(s) {
  return /^#[0-9a-f]{4}$/i.test(s.trim());
}

test('M1464 corpus size >= 150 cases', () => {
  const total = HEX_FORMS.length + RGB_FORMS.length + HSL_FORMS.length
    + HWB_LAB_FORMS.length + COLOR_FN_FORMS.length + COLOR_MIX_FORMS.length
    + NAMED_SUBSET.length + Object.keys(NAMED_COLORS).length + CT_EXTENDED.length;
  assert.ok(total >= 150, `corpus must have >=150 cases, got ${total}`);
  assert.equal(Object.keys(NAMED_COLORS).length, 148, 'color-tween NAMED_COLORS keeps the 148-name table');
});

test('M1464 color-tween agrees with canonical parseColor within 1e-6 (hex/rgb/hsl/hwb/lab/color/color-mix/named)', () => {
  const parity = [...HEX_FORMS, ...RGB_FORMS, ...HSL_FORMS, ...HWB_LAB_FORMS, ...COLOR_FN_FORMS, ...COLOR_MIX_FORMS, ...NAMED_SUBSET, 'transparent'];
  for (const s of parity) {
    const expected = valArr(s);
    assert.ok(expected !== null, `canonical parser must accept corpus string: ${s}`);
    let actual;
    assert.doesNotThrow(() => { actual = parseCssColor(s); }, `color-tween must not throw on canonical-valid string: ${s}`);
    approxRgba(actual, expected, `parseCssColor(${JSON.stringify(s)})`);
  }
});

test('M1464 canvas-backend alpha agrees with canonical alpha within 1e-6 (except #rgba nibble form)', () => {
  const parity = [...HEX_FORMS, ...RGB_FORMS, ...HSL_FORMS, ...HWB_LAB_FORMS, ...COLOR_FN_FORMS, ...COLOR_MIX_FORMS, ...NAMED_SUBSET, 'transparent'];
  for (const s of parity) {
    const expected = valArr(s);
    assert.ok(expected !== null, `canonical parser must accept corpus string: ${s}`);
    let alpha;
    assert.doesNotThrow(() => { alpha = parseShadowColorAlpha(s); }, `parseShadowColorAlpha must not throw on: ${s}`);
    assert.ok(Number.isFinite(alpha), `parseShadowColorAlpha(${JSON.stringify(s)}) must be finite, got ${alpha}`);
    if (isFourDigitHex(s)) {
      // Historical tracker reading: alpha nibble / 15 (canonical duplicates
      // nibbles to /255). Both are pinned exactly here.
      const nibble = parseInt(s.trim()[4], 16);
      assert.ok(Math.abs(alpha - nibble / 15) <= 1e-12, `#rgba alpha ${JSON.stringify(s)}: ${alpha} != ${nibble}/15`);
      assert.ok(Math.abs(parseCssColor(s)[3] - expected[3]) <= EPS, `#rgba color-tween alpha ${s}`);
    } else {
      assert.ok(Math.abs(alpha - expected[3]) <= EPS, `alpha(${JSON.stringify(s)}): ${alpha} != canonical ${expected[3]}`);
    }
  }
});

test('M1464 all 148 named colors: color-tween parses to canonical-hex values; canvas alpha is opaque 1', () => {
  for (const [name, hex] of Object.entries(NAMED_COLORS)) {
    const ct = parseCssColor(name);
    const viaHex = valArr(hex);
    assert.ok(viaHex !== null, `canonical parser must accept table hex for ${name}: ${hex}`);
    approxRgba(ct, viaHex, `named ${name}`);
    assert.equal(parseShadowColorAlpha(name), 1, `named ${name} alpha`);
  }
  assert.deepEqual(parseCssColor('transparent'), [0, 0, 0, 0]);
  assert.equal(parseShadowColorAlpha('transparent'), 0);
  assert.equal(parseShadowColorAlpha(''), 0);
});

test('M1464 currentColor resolves through color-tween (string/array/object/wrapper) and canonical agrees', () => {
  const cases = [
    ['currentColor', '#00ff00'],
    ['CURRENTCOLOR', 'rgba(255, 0, 0, 0.5)'],
    ['currentcolor', [0.25, 0.5, 0.75, 0.4]],
    ['currentcolor', { r: 1, g: 0.5, b: 0, a: 0.25 }],
    ['currentcolor', { currentColor: '#0000ff' }],
    ['color-mix(in srgb, currentColor 50%, blue)', '#00ff00'],
  ];
  for (const [input, cc] of cases) {
    const ct = parseCssColor(input, cc);
    // Canonical only accepts string/object({r,g,b,a}) contexts; array/wrapper
    // contexts are color-tween extensions asserted against known values.
    if (typeof cc === 'string' || (cc && typeof cc === 'object' && !Array.isArray(cc) && 'r' in cc)) {
      const expected = valArr(input, cc);
      assert.ok(expected !== null, `canonical must accept ${JSON.stringify(input)} with string/object currentColor`);
      approxRgba(ct, expected, `currentColor ${JSON.stringify(input)}`);
    }
  }
  assert.deepEqual(parseCssColor('currentcolor', [0.25, 0.5, 0.75, 0.4]), [0.25, 0.5, 0.75, 0.4]);
  assert.deepEqual(parseCssColor('currentcolor', { currentColor: '#0000ff' }), [0, 0, 1, 1]);
  assert.throws(() => parseCssColor('currentColor'), RangeError);
  assert.throws(() => parseCssColor('currentColor', null), RangeError);
  assert.throws(() => parseCssColor('currentColor', 'currentColor'), RangeError);
  // Canvas backend never throws and reports opaque for the identifier form.
  assert.equal(parseShadowColorAlpha('currentColor'), 1);
});

test('M1464 CT-extended modern none/unitless forms keep CSS Color 4 S4.4 values', () => {
  for (const [s, expected] of CT_EXTENDED) {
    let actual;
    assert.doesNotThrow(() => { actual = parseCssColor(s); }, `extended form must parse: ${s}`);
    approxRgba(actual, expected, `extended ${JSON.stringify(s)}`);
  }
});

test('M1464 CT-strict legacy set throws clean RangeError (never partial/garbage)', () => {
  for (const s of CT_STRICT_REJECTS) {
    assert.throws(() => parseCssColor(s), RangeError, `must reject with RangeError: ${s}`);
  }
  // Canonical-invalid strings also reject cleanly in color-tween.
  for (const s of ['', '   ', 'not-a-color', '#12', '#ggg', 'rgb(0,0,light)', 'rgb(1e999, 0, 0)']) {
    assert.throws(() => parseCssColor(s), RangeError, `must reject: ${JSON.stringify(s)}`);
  }
  for (const bad of [null, undefined, 42, true]) {
    assert.throws(() => parseCssColor(bad), TypeError);
  }
});

test('M1464 parseShadowColorAlpha never throws on hostile input (NaN verdict)', () => {
  assert.ok(Number.isNaN(parseShadowColorAlpha('rgba(0,0)')));
  assert.ok(Number.isNaN(parseShadowColorAlpha('!!!not-a-color')));
  assert.ok(Number.isNaN(parseShadowColorAlpha(null)));
  assert.ok(Number.isNaN(parseShadowColorAlpha(42)));
  assert.ok(Number.isNaN(parseShadowColorAlpha({ toString() { throw new Error('hostile'); } })));
  assert.ok(Number.isNaN(parseShadowColorAlpha(Symbol('x'))));
  assert.equal(parseShadowColorAlpha('#0ff8'), 8 / 15);
  assert.equal(parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'), 0.5);
  assert.equal(parseShadowColorAlpha('rgb(0 255 255 / 25%)'), 0.25);
});

test('M1464 interpolation precision preserved: srgb default, premultiplied WPT midpoint, hsl polar space', () => {
  // sRGB default midpoint (pre-branch behavior).
  approxRgba(interpolateCssColor('red', 'blue', 0.5), [0.5, 0, 0.5, 1], 'red/blue srgb midpoint');
  approxRgba(mixCssColor('red', 'blue', 0.5, { premul: false }), [0.5, 0, 0.5, 1], 'mixCssColor srgb midpoint');
  // WPT premultiplied midpoint rgba(255,0,0,0.4) -> rgba(0,0,255,0.8) = rgba(85,0,170,0.6).
  approxRgba(interpolateCssColor('rgba(255, 0, 0, 0.4)', 'rgba(0, 0, 255, 0.8)', 0.5), [85 / 255, 0, 170 / 255, 0.6], 'WPT premul midpoint');
  approxRgba(interpolateCssColor('#ff000066', '#0000ffcc', 0.5), [85 / 255, 0, 170 / 255, 0.6], 'WPT premul hex midpoint');
  // transparent -> green premultiplied (hidden RGB never bleeds).
  approxRgba(interpolateCssColor('transparent', 'green', 0.5), [0, 128 / 255, 0, 0.5], 'transparent->green premul');
  approxRgba(interpolateCssColor('rgba(255,0,0,0)', 'rgba(0,0,255,1)', 0.5), [0, 0, 1, 0.5], 'hidden-red no-bleed');
  // HSL endpoints interpolate in sRGB by default; explicit hsl space is polar.
  approxRgba(interpolateCssColor('hsl(0, 100%, 50%)', 'hsl(240, 100%, 50%)', 0.5), [0.5, 0, 0.5, 1], 'hsl endpoints default srgb');
  approxRgba(interpolateCssColor('hsl(30 100% 50%)', 'hsl(90 100% 50%)', 0.5, { space: 'hsl' }), [1, 1, 0, 1], 'polar hsl midpoint hue 60');
  // Endpoints in newly accepted spaces resolve via canonical sRGB, then mix.
  const labMid = interpolateCssColor('lab(50% 20 -30)', 'blue', 0.5);
  const labArr = valArr('lab(50% 20 -30)');
  const labExpected = interpolateCssColor(labArr, [0, 0, 1, 1], 0.5);
  approxRgba(labMid, labExpected, 'lab endpoint midpoint equals canonical-array midpoint');
  const mixMid = interpolateCssColor('color-mix(in srgb, red 50%, blue)', 'green', 0.5);
  const mixExpected = interpolateCssColor(valArr('color-mix(in srgb, red 50%, blue)'), parseCssColor('green'), 0.5);
  approxRgba(mixMid, mixExpected, 'color-mix endpoint midpoint equals canonical-array midpoint');
  // Exact endpoints.
  approxRgba(interpolateCssColor('lab(50% 20 -30)', 'blue', 0), labArr, 't=0 exact from');
  approxRgba(interpolateCssColor('lab(50% 20 -30)', 'blue', 1), [0, 0, 1, 1], 't=1 exact to');
});

test('M1464 formatCssColor roundtrips (rgba within 8-bit rounding, hex exact for hex inputs)', () => {
  const samples = ['red', '#33669980', 'rgb(255, 128, 0)', 'rgba(255, 128, 0, 0.5)', 'hsl(120 30% 50%)', 'lab(50% 20 -30)', 'transparent'];
  for (const s of samples) {
    const parsed = parseCssColor(s);
    const formatted = formatCssColor(s);
    const roundTrip = parseCssColor(formatted);
    for (let i = 0; i < 3; i += 1) {
      assert.ok(Math.abs(roundTrip[i] - parsed[i]) <= 0.5 / 255 + EPS, `roundtrip ${s} -> ${formatted} channel[${i}]`);
    }
    assert.ok(Math.abs(roundTrip[3] - parsed[3]) <= 1e-6, `roundtrip alpha ${s} -> ${formatted}`);
    // Canonical parser agrees on the serialized form too.
    const viaVal = valArr(formatted);
    assert.ok(viaVal !== null, `canonical must accept formatted ${formatted}`);
    approxRgba(roundTrip, viaVal, `formatted ${formatted}`);
  }
  assert.equal(formatCssColor('#f00a', { format: 'hex' }), '#ff0000aa');
  assert.deepEqual(parseCssColor(formatCssColor('#33669980', { format: 'hex' })), [0x33 / 255, 0x66 / 255, 0x99 / 255, 0x80 / 255]);
});

test('M1464 isCssColorString recognizes canonical families and rejects timing strings', () => {
  for (const s of ['#f00', 'rgba(0,0,0,0.5)', 'hsl(120deg 100% 50%)', 'red', 'aliceblue', 'currentColor', 'transparent', 'hwb(120 0% 0%)', 'lab(50% 0 0)', 'oklch(0.7 0.1 90)', 'color-mix(in srgb, red, blue)', 'color(srgb 1 0 0)']) {
    assert.equal(isCssColorString(s), true, `must classify as color: ${s}`);
  }
  for (const s of ['200ms linear', 'ease-in-out', 'linear', 'opacity 200ms ease', 'none', 'all']) {
    assert.equal(isCssColorString(s), false, `timing string must not classify as color: ${s}`);
  }
});

test('M1464 boot import resolves and air-canvas-host index dynamically imports', async () => {
  const bootPath = fileURLToPath(new URL('../../src/air-web-boot/boot.mjs', import.meta.url));
  execFileSync(process.execPath, ['--check', bootPath], { stdio: 'pipe' });
  const indexMod = await import('../../src/air-canvas-host/index.mjs');
  assert.equal(typeof indexMod.createCanvasBackend, 'function', 'index must export createCanvasBackend');
  const backendMod = await import('../../src/air-canvas-host/canvas-backend.mjs');
  assert.equal(typeof backendMod.createCanvasBackend, 'function');
  assert.equal(typeof backendMod.parseShadowColorAlpha, 'function');
});

test('M1464 converged sources stay browser/wx safe (zero node: imports)', () => {
  for (const rel of ['../../src/transition/color-tween.mjs', '../../src/air-canvas-host/canvas-backend.mjs']) {
    const text = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    assert.ok(!/from\s+['"]node:/.test(text), `${rel} must not import node:* builtins`);
    assert.ok(!text.includes('\r\n'), `${rel} must use LF line endings`);
  }
});

test('M1464 converged sources do NOT import D1 legacy field-mapper', () => {
  const banned = 'field' + '-mapper';
  for (const rel of ['../../src/transition/color-tween.mjs', '../../src/air-canvas-host/canvas-backend.mjs']) {
    const text = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    const importSpecs = [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    assert.ok(
      importSpecs.every((spec) => !spec.includes(banned)),
      `${rel} must not import ${banned} (D1 legacy, scheduled for deletion): got ${importSpecs.join(', ')}`,
    );
    assert.ok(!/import\s*\(\s*['"][^'"]*field-mapper/.test(text), `${rel} must not dynamically import ${banned}`);
  }
  // The local 148-entry table must stay behavior-identical without the alias:
  // spot-check known CSS named hex values end-to-end through the parser.
  assert.equal(Object.keys(NAMED_COLORS).length, 148);
  assert.deepEqual(NAMED_COLORS.aliceblue, '#f0f8ff');
  assert.deepEqual(NAMED_COLORS.rebeccapurple, '#663399');
  assert.deepEqual(NAMED_COLORS.darkslategrey, '#2f4f4f');
  assert.deepEqual(parseCssColor('aliceblue'), [0xf0 / 255, 0xf8 / 255, 0xff / 255, 1]);
  assert.deepEqual(parseCssColor('transparent'), [0, 0, 0, 0]);
});
