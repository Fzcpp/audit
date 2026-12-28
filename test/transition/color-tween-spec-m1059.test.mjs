import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NAMED_COLORS,
  TransitionManager,
  fixupHueAngles,
  formatCssColor,
  interpolateColor,
  interpolateCssColor,
  interpolateHue,
  isCssColorString,
  mixCssColor,
  parseColorString,
  parseCssColor,
  parseCssColorRGBA,
} from '../../src/transition/color-tween.mjs';
import { TransitionController } from '../../src/transition/timeline.mjs';
import { NAMED_COLORS as FIELD_MAPPER_NAMED_COLORS } from '../../src/field-mapper/values.mjs';

const EPS = 1e-12;

function approx(actual, expected, eps = EPS, msg = '') {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual), `expected finite number, got ${String(actual)} ${msg}`);
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected} (tol ${eps}) ${msg}`);
}

function approxArr(actual, expected, eps = EPS, msg = '') {
  assert.ok(actual && typeof actual.length === 'number' && actual.length >= 4, `expected 4-channel result, got ${String(actual)}`);
  for (let i = 0; i < 4; i += 1) {
    approx(actual[i], expected[i], eps, `${msg} channel[${i}]`);
  }
}

function assertChannelsInUnitInterval(rgba, msg = '') {
  for (let i = 0; i < 4; i += 1) {
    const v = rgba[i];
    assert.ok(Number.isFinite(v), `${msg}: channel[${i}] is not finite: ${String(v)}`);
    assert.ok(v >= 0 && v <= 1, `${msg}: channel[${i}] out of [0,1]: ${v}`);
  }
}

test('M1059 hex parsing: #rgb/#rgba nibble duplication, #rrggbb/#rrggbbaa, and alpha hex precision', () => {
  assert.deepEqual(parseCssColor('#f00'), [1, 0, 0, 1]);
  assert.deepEqual(parseCssColor('#0f0'), [0, 1, 0, 1]);
  assert.deepEqual(parseCssColor('#00f'), [0, 0, 1, 1]);

  // #RGBA 4-digit: each nibble is duplicated (`a` -> `aa` = 0xaa = 170 -> 170/255).
  const f00a = parseCssColor('#f00a');
  approxArr(f00a, [1, 0, 0, 0xaa / 255], EPS, '#f00a');
  assert.equal(f00a[3], 0xaa / 255, '#f00a alpha must be exactly 0xaa/255, not 0.667 or 10/16');
  assert.notEqual(f00a[3], 10 / 16);
  assert.notEqual(f00a[3], 0.667);

  approxArr(parseCssColor('#1234'), [0x11 / 255, 0x22 / 255, 0x33 / 255, 0x44 / 255], EPS, '#1234');
  approxArr(parseCssColor('#ABCD'), [0xaa / 255, 0xbb / 255, 0xcc / 255, 0xdd / 255], EPS, '#ABCD uppercase');
  approxArr(parseCssColor('#f00f'), [1, 0, 0, 1], EPS, '#f00f full alpha');
  approxArr(parseCssColor('#f000'), [1, 0, 0, 0], EPS, '#f000 zero alpha');

  approxArr(parseCssColor('#ff8800'), [1, 0x88 / 255, 0, 1]);
  approxArr(parseCssColor('#ff880080'), [1, 0x88 / 255, 0, 0x80 / 255]);
  approxArr(parseCssColor('#11223344'), [0x11 / 255, 0x22 / 255, 0x33 / 255, 0x44 / 255]);
  approxArr(parseCssColor('  #FEDCBA  '), [0xfe / 255, 0xdc / 255, 0xba / 255, 1]);

  // Writing into a caller-provided buffer returns that exact reference.
  const out32 = new Float32Array(4);
  const ret = parseCssColor('#f00a', undefined, out32);
  assert.equal(ret, out32);
  approxArr(out32, [1, 0, 0, 0xaa / 255], 1e-7, 'Float32Array out');
  assert.throws(() => parseCssColor('#ff0000', undefined, [0, 0]), RangeError);
});

test('M1059 rgb()/rgba() parsing: numbers, percentages, alpha %, legacy comma vs modern space/slash', () => {
  // 100% = 255 -> 1.0; percentages scale against [0,255] so 50% = 127.5/255 = 0.5.
  assert.deepEqual(parseCssColor('rgb(100%, 0%, 50%)'), [1, 0, 0.5, 1]);
  assert.deepEqual(parseCssColor('rgb(255, 0, 128)'), [1, 0, 128 / 255, 1]);
  assert.deepEqual(parseCssColor('rgb(100%, 50%, 25%)'), [1, 0.5, 0.25, 1]);
  approxArr(parseCssColor('rgba(255, 0, 0, 0.25)'), [1, 0, 0, 0.25]);
  approxArr(parseCssColor('rgba(255, 0, 0, 50%)'), [1, 0, 0, 0.5]);
  approxArr(parseCssColor('rgb(255, 0, 0, 50%)'), [1, 0, 0, 0.5], EPS, 'rgb() legacy 4-arg alpha');
  approxArr(parseCssColor('rgba(100%, 0%, 0%, 25%)'), [1, 0, 0, 0.25], EPS, 'rgba() legacy % alpha');

  // Modern space + slash syntax (both rgb() and rgba() spellings per CSS Color 4).
  approxArr(parseCssColor('rgb(255 128 0 / 0.25)'), [1, 128 / 255, 0, 0.25]);
  approxArr(parseCssColor('rgb(255 128 0 / 25%)'), [1, 128 / 255, 0, 0.25]);
  approxArr(parseCssColor('rgba(255 128 0 / 25%)'), [1, 128 / 255, 0, 0.25]);
  approxArr(parseCssColor('rgba(255 0 0)'), [1, 0, 0, 1], EPS, 'rgba() 3-arg modern syntax');
  approxArr(parseCssColor('RGB(100%\t0% 0% / 50%)'), [1, 0, 0, 0.5]);
  approxArr(parseCssColor('rgb(1e2 0.5e2 25 / 2.5e-1)'), [100 / 255, 50 / 255, 25 / 255, 0.25], EPS, 'scientific notation');

  // CSS Color 4 / WPT color-valid-rgb.html: modern syntax permits mixed number & % channels.
  approxArr(parseCssColor('rgb(250% 51 40%)'), [1, 51 / 255, 0.4, 1], 1e-12, 'WPT rgb(250% 51 40%)');
  approxArr(parseCssColor('rgb(255 20% 102)'), [1, 0.2, 102 / 255, 1], 1e-12, 'WPT rgb(255 20% 102)');
  approxArr(parseCssColor('rgb(42%, 3%, 50%)'), [0.42, 0.03, 0.5, 1], 1e-12, 'exact float percentages before 8-bit rounding');

  // Out-of-range channels are clamped (WPT color-valid.html: rgb(300,...)->255, rgb(-2,..)->0, alpha clamped).
  assert.deepEqual(parseCssColor('rgb(-2, 3, 4)'), [0, 3 / 255, 4 / 255, 1]);
  assert.deepEqual(parseCssColor('rgb(100, 200, 300)'), [100 / 255, 200 / 255, 1, 1]);
  assert.deepEqual(parseCssColor('rgb(100%, 200%, 300%)'), [1, 1, 1, 1]);
  assert.deepEqual(parseCssColor('rgba(20, 10, 0, -10)'), [20 / 255, 10 / 255, 0, 0]);
  assert.deepEqual(parseCssColor('rgba(20, 10, 0, 12)'), [20 / 255, 10 / 255, 0, 1]);
  assert.deepEqual(parseCssColor('rgba(0%, 0%, 0%, 250%)'), [0, 0, 0, 1]);
  assert.deepEqual(parseCssColor('rgba(0%, 0%, 0%, -50%)'), [0, 0, 0, 0]);

  // CSS comments inside functional notation (WPT color-computed-rgb.html).
  assert.deepEqual(parseCssColor('rgb(/* R */255, /* G */0, /* B */0)'), [1, 0, 0, 1]);

  // Modern `none` components behave as 0 (including `none` alpha -> 0 per CSS Color 4 §4.4 + WPT).
  assert.deepEqual(parseCssColor('rgb(none none none)'), [0, 0, 0, 1]);
  assert.deepEqual(parseCssColor('rgb(none none none / 50%)'), [0, 0, 0, 0.5]);
  approxArr(parseCssColor('rgb(128 none none / none)'), [128 / 255, 0, 0, 0]);
});

test('M1059 legacy rgb()/rgba() grammar rejects invalid mixed syntax per WPT color-invalid-rgb.html', () => {
  const invalid = [
    'rgb(none, none, none)',
    'rgba(none, none, none, none)',
    'rgb(128, 0, none)',
    'rgb(255, 255, 255, none)',
    'rgb(10%, 50%, 0)',
    'rgb(255, 50%, 0%)',
    'rgba(10%, 50%, 0, 1)',
    'rgb(0, 0 0)',
    'rgb(0 0, 0)',
    'rgb(,0, 0, 0)',
    'rgb(0, 0, 0,)',
    'rgb(0, 0,, 0)',
    'rgb(0, 0, 0deg)',
    'rgb(0, 0, light)',
    'rgb()',
    'rgb(0)',
    'rgb(0, 0)',
    'rgb(0, 0, 0, 0, 0)',
    'rgb(257, 0, 5 / 0)',
    'rgb(0, 0, 0 / 0.5)',
    'rgba(0, 0, 0 0)',
    'rgb(1e999, 0, 0)',
    'rgb(1px, 0, 0)',
    'rgb(NaN, 0, 0)',
  ];
  for (const s of invalid) {
    assert.throws(() => parseCssColor(s), RangeError, `must reject invalid color: ${s}`);
  }
});

test('M1059 hsl()/hsla() hue units (deg, unitless, turn, rad, grad), hue wrap and S/L forms', () => {
  // Primary hues.
  assert.deepEqual(parseCssColor('hsl(0, 100%, 50%)'), [1, 0, 0, 1]);
  approxArr(parseCssColor('hsl(120deg 100% 50%)'), [0, 1, 0, 1], EPS, '120deg green');
  approxArr(parseCssColor('hsl(240 100% 50%)'), [0, 0, 1, 1], EPS, '240 blue');
  approxArr(parseCssColor('hsl(0.5turn 100% 50%)'), [0, 1, 1, 1], EPS, '0.5turn = 180deg cyan');
  approxArr(parseCssColor('hsl(0.25turn 100% 50%)'), [0.5, 1, 0, 1], EPS, '0.25turn = 90deg');
  approxArr(parseCssColor('hsl(100grad 100% 50%)'), [0.5, 1, 0, 1], EPS, '100grad = 90deg');

  const twoRadDeg = (2 * 180) / Math.PI; // 114.591559026... deg, between yellow (60deg) and green (120deg)
  const twoRadColor = parseCssColor('hsl(2rad 100% 50%)');
  const hueFrac = twoRadDeg / 360; // = 1/π
  // For pure hue in (60deg, 120deg): r = (120 - h) / 60 = (1/3 - hueFrac) * 6, g = 1, b = 0.
  const expectedR = (1 / 3 - hueFrac) * 6;
  approxArr(twoRadColor, [expectedR, 1, 0, 1], 1e-12, 'hsl(2rad 100% 50%) exact sRGB');
  assert.ok(twoRadColor[0] > 0.09 && twoRadColor[0] < 0.091, `2rad red ~0.09014, got ${twoRadColor[0]}`);
  assert.notDeepEqual(twoRadColor, parseCssColor('hsl(120 100% 50%)'));

  // Hue wrap modulo 360 for positive and negative angles and units.
  approxArr(parseCssColor('hsl(360 100% 50%)'), [1, 0, 0, 1], EPS, '360deg wraps to 0');
  approxArr(parseCssColor('hsl(480deg 100% 50%)'), [0, 1, 0, 1], EPS, '480deg wraps to 120');
  approxArr(parseCssColor('hsl(-120deg 100% 50%)'), [0, 0, 1, 1], EPS, '-120deg wraps to 240');
  approxArr(parseCssColor('hsl(780, 100%, 37.5%)'), parseCssColor('hsl(60, 100%, 37.5%)'), EPS, 'WPT hsl(780) -> hsl(60)');
  approxArr(parseCssColor('hsl(-300, 100%, 37.5%)'), parseCssColor('hsl(60, 100%, 37.5%)'), EPS, 'WPT hsl(-300) -> hsl(60)');
  approxArr(parseCssColor('hsl(1turn 100% 50%)'), [1, 0, 0, 1], EPS, '1turn = 360deg wraps to red');
  approxArr(parseCssColor('hsl(-0.5turn 100% 50%)'), [0, 1, 1, 1], EPS, '-0.5turn = -180deg -> 180 cyan');
  approxArr(parseCssColor('hsl(1rad 0% 50%)'), [0.5, 0.5, 0.5, 1], EPS, 'S=0 ignores hue');

  // hsl()/hsla() are aliases (CSS Color 4) for both comma and modern syntax.
  approxArr(parseCssColor('hsla(0, 0%, 0%, 0)'), [0, 0, 0, 0]);
  approxArr(parseCssColor('hsl(0, 0%, 0%, 0)'), [0, 0, 0, 0], EPS, 'hsl 4 comma args');
  approxArr(parseCssColor('hsl(120, 100%, 50%, 25%)'), [0, 1, 0, 0.25]);
  approxArr(parseCssColor('hsla(120 100% 50% / 50%)'), [0, 1, 0, 0.5]);
  approxArr(parseCssColor('HSLA(0 100% 50% / 0.2)'), [1, 0, 0, 0.2]);

  // Modern number S/L allowed (WPT color-valid-hsl.html: hsl(120 30 50) == hsl(120 30% 50%) -> rgb(89,166,89)).
  approxArr(parseCssColor('hsl(120 30% 50%)'), [0.35, 0.65, 0.35, 1], 1e-12, 'hsl(120 30% 50%)');
  approxArr(parseCssColor('hsl(120 30 50)'), [0.35, 0.65, 0.35, 1], 1e-12, 'hsl(120 30 50) numbers');
  approxArr(parseCssColor('hsl(120 30% 50)'), [0.35, 0.65, 0.35, 1], 1e-12, 'mixed % S and number L in modern');

  // Parse-time negative saturation clamps to 0% (WPT color-valid-hsl.html).
  approxArr(parseCssColor('hsl(0 -50% 40%)'), [0.4, 0.4, 0.4, 1], EPS, 'negative S clamps to grey');
  approxArr(parseCssColor('hsl(30 -50 60)'), [0.6, 0.6, 0.6, 1], EPS, 'negative unitless S clamps to grey');
  assert.deepEqual(parseCssColor('hsl(120 100% 30%)'), [0, 0.6, 0, 1]);

  // Modern `none` components -> 0; legacy rejects `none` and unitless S/L per WPT color-invalid-hsl.html.
  assert.deepEqual(parseCssColor('hsl(none 100% 50%)'), [1, 0, 0, 1]);
  assert.deepEqual(parseCssColor('hsl(120 none 50%)'), [0.5, 0.5, 0.5, 1]);
  assert.deepEqual(parseCssColor('hsl(120 100% 50% / none)'), [0, 1, 0, 0]);
  for (const bad of [
    'hsl(none, none, none)',
    'hsl(none, 100%, 50%)',
    'hsla(120, 100%, 50%, none)',
    'hsl(10, 50%, 0)',
    'hsl(50%, 50%, 0%)',
    'hsl(0, 0% 0%)',
    'hsl(0, 50, 30%)',
    'hsl(0, 50%, 30)',
    'hsl()', 'hsl(0)', 'hsl(0, 0%)', 'hsla(0, 0%, 0%, 0, 1)',
  ]) {
    assert.throws(() => parseCssColor(bad), RangeError, `must reject invalid hsl: ${bad}`);
  }
});

test('M1059 named colors (all 148 CSS named colors), transparent, and currentColor resolution', () => {
  assert.equal(Object.keys(NAMED_COLORS).length, 148, 'all 148 CSS named colors present');
  // Cross-check table parity with the repo's field-mapper named table (verified against CSS Color 4 spec).
  for (const [name, hex] of Object.entries(FIELD_MAPPER_NAMED_COLORS)) {
    assert.equal(NAMED_COLORS[name], hex, `hex match for ${name}`);
  }

  assert.deepEqual(parseCssColor('red'), [1, 0, 0, 1]);
  assert.deepEqual(parseCssColor('ReD'), [1, 0, 0, 1]);
  assert.deepEqual(parseCssColor('green'), [0, 128 / 255, 0, 1], 'CSS named green is #008000, NOT lime #00ff00');
  assert.deepEqual(parseCssColor('lime'), [0, 1, 0, 1]);
  assert.deepEqual(parseCssColor('blue'), [0, 0, 1, 1]);
  assert.deepEqual(parseCssColor('white'), [1, 1, 1, 1]);
  assert.deepEqual(parseCssColor('black'), [0, 0, 0, 1]);
  assert.deepEqual(parseCssColor('gray'), [128 / 255, 128 / 255, 128 / 255, 1]);
  assert.deepEqual(parseCssColor('grey'), [128 / 255, 128 / 255, 128 / 255, 1]);
  assert.deepEqual(parseCssColor('rebeccapurple'), [0.4, 0.2, 0.6, 1]);
  assert.deepEqual(parseCssColor('RebeccaPurple'), [0.4, 0.2, 0.6, 1]);
  assert.deepEqual(parseCssColor('transparent'), [0, 0, 0, 0]);
  assert.deepEqual(parseCssColor('TRANSPARENT'), [0, 0, 0, 0]);

  // Every named color entry parses to its hex RGBA values and stays in [0,1].
  for (const [name, hex] of Object.entries(NAMED_COLORS)) {
    const rgba = parseCssColor(name);
    assert.deepEqual(rgba, parseCssColor(hex), `named color ${name}`);
    assertChannelsInUnitInterval(rgba, name);
  }

  // currentColor: resolved from explicit context (string, array, object, or context wrapper).
  assert.deepEqual(parseCssColor('currentColor', '#00ff00'), [0, 1, 0, 1]);
  assert.deepEqual(parseCssColor('CURRENTCOLOR', 'rgba(255, 0, 0, 0.5)'), [1, 0, 0, 0.5]);
  assert.deepEqual(parseCssColor('currentcolor', [0.25, 0.5, 0.75, 0.4]), [0.25, 0.5, 0.75, 0.4]);
  assert.deepEqual(parseCssColor('currentcolor', { r: 1, g: 0.5, b: 0, a: 0.25 }), [1, 0.5, 0, 0.25]);
  assert.deepEqual(parseCssColor('currentcolor', { currentColor: '#0000ff' }), [0, 0, 1, 1]);

  // Unresolved or cyclic currentColor must fail loudly, never return garbage or recurse forever.
  assert.throws(() => parseCssColor('currentColor'), RangeError);
  assert.throws(() => parseCssColor('currentColor', null), RangeError);
  assert.throws(() => parseCssColor('currentColor', ''), RangeError);
  assert.throws(() => parseCssColor('currentColor', 'currentColor'), RangeError);

  // Object-form currentColor context wrappers must hit the same documented
  // cyclic/depth RangeErrors as the string path, never a stack overflow.
  const selfCyclicCtx = {};
  selfCyclicCtx.currentColor = selfCyclicCtx;
  assert.throws(() => parseCssColor('currentColor', selfCyclicCtx), RangeError);
  assert.throws(() => parseCssColor('currentColor', selfCyclicCtx), /cyclic or unresolved currentColor reference/);
  const mutualA = {};
  const mutualB = { color: mutualA };
  mutualA.currentColorRaw = mutualB;
  assert.throws(() => parseCssColor('currentColor', mutualA), /cyclic or unresolved currentColor reference/);
  assert.deepEqual(
    parseCssColor('currentcolor', { currentColor: { color: { currentColorRaw: 'blue' } } }),
    [0, 0, 1, 1],
    'shallow object-form wrapper chain still resolves',
  );
  let deepCtx = 'red';
  for (let i = 0; i < 20000; i += 1) deepCtx = { currentColor: deepCtx };
  assert.throws(() => parseCssColor('currentColor', deepCtx), RangeError);
  assert.throws(() => parseCssColor('currentColor', deepCtx), /currentColor resolution depth exceeded/);

  // Out-of-scope CSS keywords and malformed strings are rejected.
  for (const bad of [
    '', '   ', 'none', 'inherit', 'initial', 'unset', 'not-a-color', 'darkblurple',
    '#', '#12', '#ff', '#12345', '#ggg', '#1234567', '#123456789', 'ff0000',
    'rgb(1,2,3))', 'rgb((1,2,3)', 'rgb(0,0,0) extra', '#fff extra', 'hsl(0,0%,0%) trailing',
  ]) {
    assert.throws(() => parseCssColor(bad), RangeError, `must reject "${bad}"`);
  }
  for (const badType of [null, undefined, 42, true, Symbol('x')]) {
    assert.throws(() => parseCssColor(badType), TypeError, `non-string/non-array ${typeof badType} throws TypeError`);
  }

  // Invalid input never partially mutates a caller's `out` buffer.
  const out = [0.1, 0.2, 0.3, 0.4];
  assert.throws(() => parseCssColor('not-a-color', undefined, out), RangeError);
  assert.deepEqual(out, [0.1, 0.2, 0.3, 0.4]);

  // Aliases exported on the module agree.
  assert.deepEqual(parseCssColorRGBA('#f00a'), parseCssColor('#f00a'));
  assert.deepEqual(parseColorString('red'), parseCssColor('red'));
});

test('M1059 rgba midpoint t=0.5 and straight vs premultiplied alpha space (WPT + CSS Color 4 §13.5)', () => {
  // WPT Web Animations colorType & CSS Color 4 §13.5 premultiplied sRGB:
  // rgba(255,0,0,0.4) -> rgba(0,0,255,0.8) midpoint is rgba(85, 0, 170, 0.6).
  const wptMid = interpolateCssColor('rgba(255, 0, 0, 0.4)', 'rgba(0, 0, 255, 0.8)', 0.5);
  approxArr(wptMid, [85 / 255, 0, 170 / 255, 0.6], 1e-12, 'WPT premultiplied rgba midpoint');
  assert.equal(formatCssColor(wptMid), 'rgba(85, 0, 170, 0.6)');
  assert.notEqual(formatCssColor(wptMid), 'rgba(128, 0, 128, 0.6)');

  // Equivalent 8-digit hex endpoints #ff000066 -> #0000ffcc produce the identical premultiplied midpoint.
  approxArr(interpolateCssColor('#ff000066', '#0000ffcc', 0.5), [85 / 255, 0, 170 / 255, 0.6], 1e-12, 'WPT #RGBa premul midpoint');

  // Straight (non-premultiplied) space at premul: false gives [0.5, 0, 0.5, 0.6].
  approxArr(interpolateCssColor('rgba(255, 0, 0, 0.4)', 'rgba(0, 0, 255, 0.8)', 0.5, { premul: false }),
    [0.5, 0, 0.5, 0.6], 1e-12, 'explicit non-premultiplied midpoint');

  // Both fully opaque endpoints have identical midpoints in premultiplied and straight space (spec §13.5 note).
  approxArr(interpolateCssColor('rgb(255, 0, 0)', 'rgb(0, 0, 255)', 0.5, true), [0.5, 0, 0.5, 1]);
  approxArr(interpolateCssColor('rgb(255, 0, 0)', 'rgb(0, 0, 255)', 0.5, false), [0.5, 0, 0.5, 1]);

  // Default space for CSS transitions is sRGB (WPT colorType: hsl(0,100%,50%)->hsl(240,100%,50%) midpoint is rgb(128,0,128)).
  approxArr(interpolateCssColor('hsl(0, 100%, 50%)', 'hsl(240, 100%, 50%)', 0.5), [0.5, 0, 0.5, 1], 1e-12,
    'WPT colorType hsl endpoints interpolate in sRGB by default');
  assert.equal(formatCssColor(interpolateCssColor('hsl(0, 100%, 50%)', 'hsl(240, 100%, 50%)', 0.5)), 'rgb(128, 0, 128)');

  // mixCssColor supports (from, to, t), (from, to, t, out4), and (from, to, t, opts).
  const out4 = new Float32Array(4);
  assert.equal(mixCssColor('red', 'blue', 0.5, out4, { premul: false }), out4);
  approxArr(out4, [0.5, 0, 0.5, 1], 1e-7);
  approxArr(mixCssColor('red', 'blue', 0.5, { premul: false }), [0.5, 0, 0.5, 1]);
  approxArr(interpolateColor('red', 'blue', 0.5), [0.5, 0, 0.5, 1], 1e-12, 'interpolateColor alias');
});

test('M1059 alpha=0 endpoint interpolation never bleeds hidden RGB or produces NaN', () => {
  // CSS Color 4 §13.5 classic example: `transparent` (rgba(0,0,0,0)) -> `green` (rgb(0,128,0)):
  // premultiplied midpoint is rgba(0, 128, 0, 0.5) (WPT color-transition-premultiplied.html exact string).
  const wptTransparentGreen = interpolateCssColor('transparent', 'green', 0.5);
  approxArr(wptTransparentGreen, [0, 128 / 255, 0, 0.5], 1e-12);
  assert.equal(formatCssColor(wptTransparentGreen), 'rgba(0, 128, 0, 0.5)');

  // Hidden red in an alpha=0 endpoint (`rgba(255,0,0,0)`) must NOT bleed into blue destination.
  for (const t of [0.01, 0.25, 0.5, 0.75, 0.99]) {
    const premulOut = interpolateCssColor('rgba(255, 0, 0, 0)', 'rgba(0, 0, 255, 1)', t);
    assertChannelsInUnitInterval(premulOut, `premul t=${t}`);
    approx(premulOut[0], 0, 1e-12, `zero red bleed from alpha=0 endpoint at t=${t}`);
    approx(premulOut[2], 1, 1e-12, `pure blue hue at t=${t}`);
    approx(premulOut[3], t, 1e-12, `linear alpha at t=${t}`);

    // Reverse direction: opaque red -> transparent blue (`rgba(0,0,255,0)`): pure red hue, no blue fringe.
    const rev = interpolateCssColor('red', 'rgba(0, 0, 255, 0)', t);
    approx(rev[0], 1, 1e-12, `opaque endpoint keeps pure hue at t=${t}`);
    approx(rev[2], 0, 1e-12, `zero hidden blue bleed from alpha=0 endpoint at t=${t}`);
    approx(rev[3], 1 - t, 1e-12);
  }

  // Exact endpoints at t=0 and t=1 preserve authored RGB even when alpha=0 (CSS Values §3 endpoint exactness).
  approxArr(interpolateCssColor('rgba(255, 0, 0, 0)', 'blue', 0), [1, 0, 0, 0]);
  approxArr(interpolateCssColor('red', 'rgba(0, 0, 255, 0)', 1), [0, 0, 1, 0]);

  // Both endpoints fully transparent: RGB is 0, alpha 0, never 0/0 NaN.
  for (const t of [-1, 0, 0.25, 0.5, 0.75, 1, 2]) {
    const bothZero = interpolateCssColor('rgba(255,0,0,0)', 'rgba(0,255,0,0)', t);
    assert.deepEqual(bothZero, t <= 0 ? [1, 0, 0, 0] : (t >= 1 ? [0, 1, 0, 0] : [0, 0, 0, 0]));
    assertChannelsInUnitInterval(bothZero, `both alpha=0 at t=${t}`);
  }

  // Straight mode (premul: false) IS documented non-premultiplied and mixes channels linearly.
  approxArr(interpolateCssColor('rgba(255, 0, 0, 0)', 'rgba(0, 0, 255, 1)', 0.5, { premul: false }), [0.5, 0, 0.5, 0.5]);
});

test('M1059 hsl hue interpolation direction: shorter arc across 0deg/360deg, 180deg tie, longer/increasing/decreasing', () => {
  // Shorter-arc fixup pairs (CSS Color 4 §13.6.1): θ₂ - θ₁ ∈ [-180, 180] via the spec's
  // exact pseudo-code (`if (θ₂ - θ₁ > 180) θ₁ += 360; else if (θ₂ - θ₁ < -180) θ₂ += 360`).
  assert.deepEqual(fixupHueAngles(350, 10), [350, 370]);
  assert.deepEqual(fixupHueAngles(10, 350), [370, 350]); // θ₁ += 360 -> 370, θ₂ = 350 (still -20° arc)
  assert.deepEqual(fixupHueAngles(0, 180), [0, 180]);
  assert.deepEqual(fixupHueAngles(180, 0), [180, 0]);
  // Normalization modulo 360 first: 720 % 360 = 0, -350 % 360 = 10 -> d = +10 (shorter arc unchanged).
  assert.deepEqual(fixupHueAngles(720, -350), [0, 10]);
  assert.deepEqual(fixupHueAngles(710, 0), [350, 360]); // 710%360=350, d=-350 < -180 -> t2 += 360 = 360

  // Crossing 350° -> 10° goes UP through 360° (NOT down through 180°):
  // at t=0.25 -> 355°, t=0.5 -> 0°, t=0.75 -> 5°. Raw numeric interpolation would give 265°, 180°, 95°!
  approx(interpolateHue(350, 10, 0.25), 355, 1e-9, 'shorter arc 350->10 at t=0.25 is 355, not 265');
  approx(interpolateHue(350, 10, 0.5), 0, 1e-9, 'shorter arc 350->10 midpoint is 0, not 180');
  approx(interpolateHue(350, 10, 0.75), 5, 1e-9, 'shorter arc 350->10 at t=0.75 is 5, not 95');
  assert.notEqual(Math.round(interpolateHue(350, 10, 0.5)), 180);

  // Reverse 10° -> 350° goes DOWN through 0°/360° (at t=0.25 -> 5°, midpoint -> 0°, t=0.75 -> 355°).
  approx(interpolateHue(10, 350, 0.25), 5, 1e-9, 'shorter arc 10->350 at t=0.25 is 5');
  approx(interpolateHue(10, 350, 0.5), 0, 1e-9, 'shorter arc 10->350 midpoint is 0, not 180');
  approx(interpolateHue(10, 350, 0.75), 355, 1e-9, 'shorter arc 10->350 at t=0.75 is 355');

  // Equal angles are stationary; CSS Color 4 §4.3 normalizes angle tokens modulo 360 at parse time,
  // so `hsl(370deg)` normalizes to `10deg` and `hsl(350deg)` -> `hsl(370deg)` is 350 -> 10 (midpoint 360 ≡ 0°).
  approx(interpolateHue(350, 350, 0.5), 350, 1e-9, '350 -> 350 is stationary');
  approx(interpolateHue(350, 370, 0.5), 0, 1e-9, '370deg normalizes to 10deg, so 350->370 shortest arc goes through 360 (0deg)');

  // Exact 180° tie keeps raw sign per spec pseudo-code (`> 180` / `< -180`):
  // 0 -> 180 midpoint 90 (cyan-ish green side); 180 -> 0 midpoint 90 as well since -180 is not < -180.
  approx(interpolateHue(0, 180, 0.5), 90, 1e-12, '0 -> 180 tie midpoint 90');
  approx(interpolateHue(180, 0, 0.5), 90, 1e-12, '180 -> 0 tie midpoint 90');

  // Other CSS hue interpolation strategies (§13.6.2 - §13.6.4).
  approx(interpolateHue(30, 90, 0.5, 'longer'), 240, 1e-12, 'longer hue 30->90 midpoint 240');
  approx(interpolateHue(30, 30, 0.5, 'longer'), 210, 1e-12, 'longer hue equal angles takes 360 turn');
  // 30 -> 350 increasing: θ₂' = 350 + 360 = 710, so Δ = +680? No: fixupHueAngles normalizes to [0,360) first,
  // so 30 -> 350 has d = +320 >= 0 (already increasing without adding 360), and midpoint is (30 + 350)/2 = 190.
  approx(interpolateHue(30, 350, 0.5, 'increasing'), 190, 1e-12, 'increasing 30->350 midpoint is 190 (already increasing)');
  approx(interpolateHue(350, 30, 0.5, 'increasing'), 10, 1e-12, 'increasing 350->30 wraps 30 to 390 -> mid 370 -> 10deg');
  approx(interpolateHue(30, 60, 0.5, 'decreasing'), 225, 1e-12, 'decreasing 30->60 goes to -300 (mid 225)');
  approx(interpolateHue(350, 10, 0.5, 'increasing'), 0, 1e-12, 'increasing 350->10 goes 350->370 mid 360 -> 0');
  assert.throws(() => interpolateHue(0, 90, NaN), TypeError);
  assert.throws(() => fixupHueAngles(0, Infinity), TypeError);
  assert.throws(() => interpolateHue(0, 90, 0.5, 'sideways'), RangeError);
});

test('M1059 polar HSL interpolation space (`space: "hsl"`) uses shortest-arc hue + CSS Color 4 §13.5 polar premultiplication', () => {
  // HSL 30° (orange #ff8000) -> 90° (chartreuse #80ff00) at t=0.5 has hue 60° = pure yellow [1, 1, 0, 1] in polar HSL,
  // versus sRGB component mixing which averages orange [1, 0.5, 0] and chartreuse [0.5, 1, 0] to [0.75, 0.75, 0].
  approxArr(interpolateCssColor('hsl(30 100% 50%)', 'hsl(90 100% 50%)', 0.5, { space: 'hsl' }), [1, 1, 0, 1], 1e-12, 'polar HSL midpoint is hue 60 yellow');
  approxArr(interpolateCssColor('hsl(30 100% 50%)', 'hsl(90 100% 50%)', 0.5, { space: 'srgb', premul: false }), [0.75, 0.75, 0, 1], 1e-12, 'sRGB midpoint averages R,G channels');

  // Hue wrap in polar HSL: hsl(350 100% 50%) -> hsl(10 100% 50%) midpoint is pure red (hue 0), not cyan-ish/greenish at 180.
  approxArr(interpolateCssColor('hsl(350 100% 50%)', 'hsl(10 100% 50%)', 0.5, { space: 'hsl' }), [1, 0, 0, 1], 1e-12, 'polar HSL wrap midpoint hue 0');
  // At t=0.25 hue must be 355° (red with a touch of blue on the magenta side), NOT raw average (350+10)*0.25:
  // hsl(355, 100%, 50%) -> R = 1, G = 0, B = 1/12 (computed via CSS Color 4 §7.1 f(n) with [f(0), f(8), f(4)]).
  const qHsl = interpolateCssColor('hsl(350 100% 50%)', 'hsl(10 100% 50%)', 0.25, { space: 'hsl', premul: false });
  approxArr(qHsl, [1, 0, 1 / 12, 1], 1e-12, 'polar HSL t=0.25 of 350->10 lands at exact hue 355deg');

  // Polar premultiplication per §13.5: hue is NOT premultiplied, S and L ARE premultiplied.
  // Verified by hand earlier: hsl(240 100% 50% / 0) -> hsl(120 50% 50% / 1) at t=0.5 -> alpha=0.5, S=(0+0.25)/0.5=0.5, L=(0+0.25)/0.5=0.5,
  // hue midpoint of 240 and 120 is 180 (cyan) -> RGB [0.25, 0.75, 0.75, 0.5].
  approxArr(interpolateCssColor('hsl(240 100% 50% / 0)', 'hsl(120 50% 50% / 1)', 0.5, { space: 'hsl', premul: true }),
    [0.25, 0.75, 0.75, 0.5], 1e-12, 'polar premultiplied S/L and non-premultiplied H');

  // Both alpha=0 in polar HSL premul -> [0,0,0,0] (no NaN from 0/0).
  assert.deepEqual(interpolateCssColor('hsl(20 100% 50% / 0)', 'hsl(200 100% 50% / 0)', 0.5, { space: 'hsl' }), [0, 0, 0, 0]);

  // Powerless hue at S=0 borrows the other endpoint's hue (CSS Color 4 §13.4 analogous component + powerless rule):
  // grey hsl(0 0% 50%) -> hsl(120 100% 50%) at t=0.5 (premul: false): hue takes 120 (not 0), S=0.5, L=0.5 -> [0.25, 0.75, 0.25, 1].
  approxArr(interpolateCssColor('hsl(0 0% 50%)', 'hsl(120 100% 50%)', 0.5, { space: 'hsl', premul: false }),
    [0.25, 0.75, 0.25, 1], 1e-12, 'powerless grey hue adopts green hue');
});

test('M1059 out-of-range t clamping to [0, 1] and channel clamping keep outputs exact and never NaN', () => {
  const from = 'rgba(255, 0, 0, 0.2)';
  const to = 'rgb(0, 0, 255)';
  const expectedFrom = [1, 0, 0, 0.2];
  const expectedTo = [0, 0, 1, 1];

  for (const t of [-100, -2, -1, -0.5, -1e-9, -Infinity]) {
    approxArr(interpolateCssColor(from, to, t), expectedFrom, 1e-12, `t=${t} clamps to from`);
    approxArr(interpolateCssColor(from, to, t, { premul: false }), expectedFrom, 1e-12, `straight t=${t} clamps to from`);
  }
  for (const t of [1 + 1e-9, 1.5, 2, 100, Infinity]) {
    approxArr(interpolateCssColor(from, to, t), expectedTo, 1e-12, `t=${t} clamps to to`);
    approxArr(interpolateCssColor(from, to, t, { premul: false }), expectedTo, 1e-12, `straight t=${t} clamps to to`);
  }
  assert.deepEqual(interpolateCssColor(from, to, 0), expectedFrom);
  assert.deepEqual(interpolateCssColor(from, to, 1), expectedTo);

  // NaN / non-number progress throws TypeError (never returns NaN channels or silently picks an endpoint).
  for (const badT of [NaN, '0.5', null, undefined, {}]) {
    assert.throws(() => interpolateCssColor(from, to, badT), TypeError, `bad t ${String(badT)} must throw TypeError`);
    assert.throws(() => mixCssColor(from, to, badT), TypeError);
  }

  // Dense sweep across t in [-2, 3] for multiple pairs, spaces, and premul flags:
  // channels always finite and within [0, 1].
  const pairs = [
    ['#f00a', '#00ff80'],
    ['rgba(255, 0, 0, 0)', 'rgba(0, 0, 255, 1)'],
    ['rgba(12, 240, 99, 0.3)', 'hsl(350deg 80% 40% / 70%)'],
    ['transparent', 'rebeccapurple'],
    ['currentColor', '#123456'],
  ];
  for (const [a, b] of pairs) {
    for (const premul of [true, false]) {
      for (const space of ['srgb', 'hsl']) {
        for (let k = -200; k <= 300; k += 5) {
          const t = k / 100;
          const rgba = interpolateCssColor(a, b, t, { premul, space, currentColor: '#808080' });
          assertChannelsInUnitInterval(rgba, `${a}->${b} premul=${premul} space=${space} t=${t}`);
        }
      }
    }
  }

  // formatCssColor -> parseCssColor round-trip and hex formatting.
  const rgbaStr = formatCssColor('rgba(255, 128, 0, 0.5)');
  assert.equal(rgbaStr, 'rgba(255, 128, 0, 0.5)');
  approxArr(parseCssColor(rgbaStr), [1, 128 / 255, 0, 0.5], 1e-12);
  assert.equal(formatCssColor('red'), 'rgb(255, 0, 0)');
  assert.equal(formatCssColor('#f00a', { format: 'hex' }), '#ff0000aa');
  assert.equal(formatCssColor('#f00', { format: 'hex' }), '#ff0000');
  assert.deepEqual(parseCssColor(formatCssColor('#33669980', { format: 'hex' })), [0x33 / 255, 0x66 / 255, 0x99 / 255, 0x80 / 255]);
});

test('M1059 TransitionManager CSS color string endpoints + currentColor work without breaking numeric contracts', () => {
  assert.equal(isCssColorString('#f00'), true);
  assert.equal(isCssColorString('rgba(0,0,0,0.5)'), true);
  assert.equal(isCssColorString('hsl(120deg 100% 50%)'), true);
  assert.equal(isCssColorString('red'), true);
  assert.equal(isCssColorString('currentColor'), true);
  assert.equal(isCssColorString('transparent'), true);
  // Timing/easing/property strings are NEVER misclassified as colors.
  for (const timingStr of ['200ms linear', 'ease-in-out', 'linear', 'opacity 200ms ease', '100ms', '0.2s', 'cubic-bezier(0.4, 0, 0.2, 1)', 'none', 'all']) {
    assert.equal(isCssColorString(timingStr), false, `timing string "${timingStr}" is not a color`);
  }

  // 6-arg overload with hex strings: fromVal '#f00a' -> toVal '#0000ff', premul: false, linear.
  {
    const view = new Float32Array(4);
    const mgr = new TransitionManager();
    mgr.startProperty(view, 0, '#f00a', '#0000ff', { duration: 100, easing: 'linear', premul: false }, 0);
    approxArr(view, [1, 0, 0, 0xaa / 255], 1e-6, 't=0 start written to view');
    mgr.tick(50);
    approxArr(view, [0.5, 0, 0.5, (1 + 0xaa / 255) / 2], 1e-6, 't=50ms straight midpoint');
    mgr.tick(100);
    approxArr(view, [0, 0, 1, 1], 1e-7, 't=duration exact target');
  }

  // 5-arg overload with CSS string toVal and string timingSpec ('200ms linear'): not misrouted to scalar path.
  {
    const view = new Float32Array(4);
    view.set([1, 0, 0, 1]);
    const mgr = new TransitionManager();
    const tr = mgr.startProperty(view, 0, '#00f', '200ms linear', 0);
    assert.equal(tr.isColor, true, 'track is a color track');
    mgr.tick(100);
    approxArr(view, [0.5, 0, 0.5, 1], 1e-6, 'midpoint of red -> blue');
  }

  // 5-arg overload with CSS string toVal and object timingSpec + currentColor context.
  {
    const view = new Float32Array(4);
    view.set([0, 0, 0, 0]); // transparent black start
    const mgr = new TransitionManager();
    mgr.startProperty(view, 0, 'currentColor', { duration: 200, easing: 'linear' }, 0, { currentColor: 'rgba(255, 128, 0, 0.5)' });
    // Default premul=true from transparent [0,0,0,0] to [1, 128/255, 0, 0.5]:
    // at t=50 (p=0.25): alpha=0.125, premul RGB = (1, 128/255, 0)*0.5*0.25 -> straight RGB = (1, 128/255, 0)!
    mgr.tick(50);
    approxArr(view, [1, 128 / 255, 0, 0.125], 1e-6, 'premultiplied currentColor fade-in has zero dark bleed');
  }

  // 4-arg overload (view, offset, toValColor, timingSpecObj) with manager clock.
  {
    const view = new Float32Array(4);
    view.set([1, 0, 0, 1]);
    const mgr = new TransitionManager({ clock: () => 0 });
    mgr.startProperty(view, 0, 'rgba(0, 255, 0, 1)', { duration: 100, easing: 'linear', premul: false });
    mgr.tick(50);
    approxArr(view, [0.5, 0.5, 0, 1], 1e-6);
  }

  // Invalid color string on a fresh lane rejects cleanly; on an active color lane rejects without killing the running transition.
  {
    const view = new Float32Array(4);
    view.set([1, 0, 0, 1]);
    const mgr = new TransitionManager();
    assert.throws(() => mgr.startProperty(view, 0, '#nothex', 'blue', { duration: 100 }, 0), RangeError);
    assert.deepEqual(Array.from(view), [1, 0, 0, 1], 'rejected fresh color string leaves view untouched');
    assert.equal(mgr.activeCount, 0);

    const tr = mgr.startProperty(view, 0, '#ff0000', '#0000ff', { duration: 200, easing: 'linear' }, 0);
    mgr.tick(100);
    assert.throws(() => mgr.startProperty(view, 0, undefined, '#zzzzzz', { duration: 100, easing: 'linear' }, 120), RangeError);
    assert.equal(mgr.getTrack(view, 0), tr, 'running color track survives rejected color-string retarget');
    mgr.tick(200);
    approxArr(view, [0, 0, 1, 1], 1e-7, 'original target still reached');
  }

  // Non-color strings like '200ms linear' passed as timingSpec stay on the scalar path (never parsed as colors).
  {
    const sv = new Float32Array(1);
    const smgr = new TransitionManager();
    smgr.startProperty(sv, 0, 0, 1, '200ms linear', 0);
    smgr.tick(100);
    approx(sv[0], 0.5, 1e-6, 'scalar string timingSpec still uses scalar track');
  }
  {
    const v = new Float32Array(2);
    const ctrl = new TransitionController({ target: v });
    ctrl.start(0, 0, 10, { duration: 100, easing: 'linear' }, 0);
    ctrl.step(50);
    assert.equal(v[0], 5, 'timeline TransitionController scalar track unaffected');
    assert.throws(() => ctrl.start(0, 'red', { duration: 100 }, 50), TypeError, 'timeline scalar controller still rejects color strings');
  }
});
