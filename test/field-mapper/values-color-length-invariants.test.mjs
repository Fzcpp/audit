// M1281: field-mapper values color/length finite-clamp and alpha-preservation
// invariants. values.mjs is a pure parser (no packed-slot encoder exists in
// it): parseColor returns straight RGBA floats in [0, 1] in R, G, B, A order
// that vec-layout/style-to-slots write into the f32 V_COLOR / T_TINT slots,
// parseLengthPx returns finite px numbers, and parseOpacity returns a finite
// [0, 1] number. The failure modes pinned here are the ones that corrupt
// Float32Array slots downstream: alpha rounding 0 <-> 1, R<->B channel swaps,
// and NaN/Infinity leaking in as silent opaque black or misplaced boxes.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseColor,
  parseLengthPx,
  parseOpacity,
} from '../../src/field-mapper/values.mjs';

function assertColor(actual, expected, label, eps = 0) {
  assert.equal(actual.length, 4, `${label}: 4 channels`);
  for (let i = 0; i < 4; i += 1) {
    const channel = actual[i];
    assert.ok(Number.isFinite(channel), `${label}: channel[${i}] finite, got ${channel}`);
    assert.ok(channel >= 0 && channel <= 1, `${label}: channel[${i}] in [0,1], got ${channel}`);
    assert.ok(!Object.is(channel, -0), `${label}: channel[${i}] must not be -0`);
    if (eps === 0) {
      assert.equal(channel, expected[i], `${label}: channel[${i}]`);
    } else {
      assert.ok(
        Math.abs(channel - expected[i]) <= eps,
        `${label}: channel[${i}] ${channel} within ${eps} of ${expected[i]}`,
      );
    }
  }
}

test('color channel order is R,G,B,A with no R<->B swap (hex, rgb(), named)', () => {
  assertColor(parseColor('#ff8040'), [1, 128 / 255, 64 / 255, 1], '#ff8040');
  assertColor(parseColor('#4080ff'), [64 / 255, 128 / 255, 1, 1], '#4080ff');
  assertColor(parseColor('rgb(255,128,64)'), [1, 128 / 255, 64 / 255, 1], 'rgb(255,128,64)');
  assertColor(parseColor('rgb(64 128 255)'), [64 / 255, 128 / 255, 1, 1], 'rgb space syntax');
  assertColor(parseColor([1, 0.5, 0.25, 1]), [1, 0.5, 0.25, 1], 'array passthrough order');
  assertColor(parseColor('red'), [1, 0, 0, 1], 'named red');
  assertColor(parseColor('blue'), [0, 0, 1, 1], 'named blue');
  assertColor(parseColor('hsl(0 100% 50%)'), [1, 0, 0, 1], 'hsl hue 0 is red');
  assertColor(parseColor('hsl(240 100% 50%)'), [0, 0, 1, 1], 'hsl hue 240 is blue');
});

test('alpha is preserved exactly: 0 stays 0, 0.5 stays 0.5, 1 stays 1', () => {
  assertColor(parseColor('transparent'), [0, 0, 0, 0], 'transparent keyword');
  assertColor(parseColor('#ff000000'), [1, 0, 0, 0], '#rrggbbaa alpha 0x00');
  assertColor(parseColor('#ff0000ff'), [1, 0, 0, 1], '#rrggbbaa alpha 0xff');
  assertColor(parseColor('#ff000080'), [1, 0, 0, 128 / 255], '#rrggbbaa alpha 0x80');
  assertColor(parseColor('rgba(255,0,0,0)'), [1, 0, 0, 0], 'rgba alpha 0');
  assertColor(parseColor('rgba(255,0,0,0.5)'), [1, 0, 0, 0.5], 'rgba alpha 0.5');
  assertColor(parseColor('rgba(255,0,0,1)'), [1, 0, 0, 1], 'rgba alpha 1');
  assertColor(parseColor('rgb(255 0 0 / 0)'), [1, 0, 0, 0], 'space syntax alpha 0');
  assertColor(parseColor('rgb(255 0 0 / 50%)'), [1, 0, 0, 0.5], 'space syntax alpha 50%');
  assertColor(parseColor('rgb(100% 0% 0% / 0%)'), [1, 0, 0, 0], 'percent channels, alpha 0%');
  assertColor(parseColor([0, 0, 1, 0]), [0, 0, 1, 0], 'array alpha 0');
  assertColor(parseColor([0.25, 0.5, 0.75, 0.5]), [0.25, 0.5, 0.75, 0.5], 'array alpha 0.5');
  assertColor(
    parseColor('currentColor', { currentColor: { r: 1, g: 0, b: 0, a: 0 } }),
    [1, 0, 0, 0],
    'currentColor object alpha 0',
  );
  // The one legitimate opaque black: all-zero channels with alpha 1.
  assertColor(parseColor('#000000'), [0, 0, 0, 1], 'opaque black hex');
  assertColor(parseColor('rgba(0,0,0,1)'), [0, 0, 0, 1], 'opaque black rgba');
});

test('rgb channel boundaries 0 and 255 map to exactly 0 and 1, out-of-range clamps', () => {
  assertColor(parseColor('rgb(0,0,0)'), [0, 0, 0, 1], 'rgb zeros');
  assertColor(parseColor('rgb(255,255,255)'), [1, 1, 1, 1], 'rgb maxes');
  assertColor(parseColor('rgb(300,-5,128)'), [1, 0, 128 / 255, 1], 'rgb out-of-range clamps');
  assertColor(parseColor('rgb(150% -10% 50%)'), [1, 0, 0.5, 1], 'percent out-of-range clamps');
  assertColor(parseColor('rgba(0,0,0,2)'), [0, 0, 0, 1], 'alpha > 1 clamps');
  assertColor(parseColor('rgba(0,0,0,-1)'), [0, 0, 0, 0], 'alpha < 0 clamps');
  assertColor(parseColor([2, -1, 0.5, 3]), [1, 0, 0.5, 1], 'array channels clamp');
  assertColor(parseColor(new Float32Array([0, 0, 1, 0.5])), [0, 0, 1, 0.5], 'Float32Array input');
});

test('parsed colors survive a Float32Array slot round-trip at V_COLOR (byte 48)', () => {
  const slots = new Float32Array(52);
  const color = parseColor('rgba(255,128,64,0.5)');
  slots.set(color, 48 / 4);
  assertColor([slots[12], slots[13], slots[14], slots[15]], color, 'V_COLOR round-trip', 1e-7);
  // Alpha 0 must still read back as 0 after the f32 round-trip (an opaque
  // slot here is the "invisible element drawn opaque" corruption).
  const invisible = parseColor('#ff804000');
  slots.set(invisible, 48 / 4);
  assert.equal(slots[15], 0, 'alpha 0 survives f32 storage');
  assert.ok(Math.abs(slots[12] - 1) < 1e-7, 'red survives f32 storage');
});

test('NaN/Infinity color inputs reject cleanly, never silent opaque black', () => {
  for (const bad of [
    [NaN, 0, 0, 1],
    [Infinity, 0, 0, 1],
    [0, 0, 0, NaN],
    [0, 0, 0, -Infinity],
    [1n, 0, 0, 1],
    [true, 0, 0, 1],
    [null, 0, 0, 1],
  ]) {
    assert.throws(() => parseColor(bad), RangeError, `array channel ${String(bad[0])}/${String(bad[3])}`);
  }
  for (const css of [
    'rgb(NaN,0,0)',
    'rgb(Infinity,0,0)',
    'rgb(1e999,0,0)',
    'rgba(0,0,0,NaN)',
    'rgba(0,0,0,1e999)',
    'hsl(NaN 100% 50%)',
    'hsl(120 1e999% 50%)',
  ]) {
    assert.throws(() => parseColor(css), RangeError, css);
  }
  assert.throws(
    () => parseColor('currentColor', { currentColor: { r: NaN, g: 0, b: 0 } }),
    RangeError,
    'currentColor NaN channel',
  );
});

test('huge finite hues wrap instead of silently collapsing to opaque black (M1281 fix)', () => {
  // parseHueDegrees reduces to [0, 360) so (h * PI / 180) stays finite;
  // before the fix, oklch/lch with a 1e308 hue overflowed the radian
  // conversion to Infinity, cos/sin went NaN, and srgbFromOklabUnit /
  // srgbFromLabUnit returned [0, 0, 0, clamp01(alpha)] — opaque black.
  for (const css of [
    'oklch(0.5 0.1 1e308)',
    'oklch(0.5 0.1 1e308deg)',
    'oklch(0.5 0.1 -1e308)',
    'lch(50% 10 1e308)',
  ]) {
    const color = parseColor(css);
    assertColor(color, color, css);
    assert.ok(
      !(color[0] === 0 && color[1] === 0 && color[2] === 0 && color[3] === 1),
      `${css}: must not silently become opaque black`,
    );
  }
  // The reduced hue equals the wrapped hue: 1e308 % 360 === 296.
  assertColor(
    parseColor('oklch(0.5 0.1 1e308)'),
    parseColor('oklch(0.5 0.1 296)'),
    'oklch 1e308 hue wraps to 296',
    1e-9,
  );
  // Ordinary hue wrapping is exact.
  assertColor(parseColor('oklch(0.5 0.1 360)'), parseColor('oklch(0.5 0.1 0)'), '360 wraps to 0', 1e-9);
  assertColor(parseColor('oklch(0.5 0.1 720)'), parseColor('oklch(0.5 0.1 0)'), '720 wraps to 0', 1e-9);
  assertColor(parseColor('oklch(0.5 0.1 -120)'), parseColor('oklch(0.5 0.1 240)'), '-120 wraps to 240', 1e-9);
  // Overflowed hue units still reject (existing contract, unchanged).
  assert.throws(() => parseColor('oklch(0.5 0.1 1e308turn)'), RangeError, 'turn overflow');
  assert.throws(() => parseColor('oklch(0.5 0.1 1e306rad)'), RangeError, 'rad overflow');
  assert.throws(() => parseColor('oklch(0.5 0.1 1e999)'), RangeError, 'non-finite hue');
});

test('wide-gamut extremes stay finite and saturated, never NaN channels', () => {
  assertColor(parseColor('oklab(0.5 0.1 -0.1)'), [0.5050078301625797, 0.2724751436283078, 0.6021294563180773, 1], 'oklab ordinary');
  for (const css of [
    'oklab(1e308 1e308 1e308)',
    'oklch(1e308 1e308 1e308)',
    'lab(1e308 1e308 1e308)',
    'lch(50% 1e308 1e308)',
    'oklch(0.5 1e308 120)',
    'lab(50% 1e308 0)',
  ]) {
    assertColor(parseColor(css), parseColor(css), css);
  }
});

test('length packing: zero, fractional, and negative px keep their exact value', () => {
  assert.equal(parseLengthPx('0'), 0);
  assert.equal(parseLengthPx('0px'), 0);
  assert.equal(parseLengthPx('-0px'), 0);
  assert.ok(!Object.is(parseLengthPx('-0px'), -0), '-0 canonicalizes to +0');
  assert.equal(parseLengthPx(0), 0);
  assert.equal(parseLengthPx('12.5px'), 12.5, 'fractional px preserved');
  assert.equal(parseLengthPx('.5px'), 0.5);
  assert.equal(parseLengthPx('12.5'), 12.5, 'unitless number treated as px');
  assert.equal(parseLengthPx(12.5), 12.5);
  assert.equal(parseLengthPx('-8px'), -8, 'negative allowed by default (margins/offsets)');
  assert.equal(parseLengthPx('-8px', {}, { allowNegative: true }), -8);
  assert.throws(
    () => parseLengthPx('-8px', {}, { allowNegative: false }),
    RangeError,
    'negative rejected where the caller forbids it',
  );
  assert.throws(
    () => parseLengthPx(-8, {}, { allowNegative: false }),
    RangeError,
    'negative number rejected where forbidden',
  );
});

test('length packing: percentages and relative units resolve against their base', () => {
  assert.equal(parseLengthPx('50%', { percentBasePx: 200 }), 100);
  assert.equal(parseLengthPx('12.5%', { percentBasePx: 200 }), 25);
  assert.equal(parseLengthPx('-50%', { percentBasePx: 200 }), -100);
  assert.equal(parseLengthPx('50%', {}, { percentBasePx: 200 }), 100, 'opts percentBasePx honored');
  assert.equal(parseLengthPx('2em', { fontSizePx: 16 }), 32);
  assert.equal(parseLengthPx('2rem', { rootPx: 16 }), 32);
  assert.equal(parseLengthPx('calc(50% - 10px)', { percentBasePx: 200 }), 90);
  // A missing base is a clean throw, never a silently misplaced box.
  assert.throws(() => parseLengthPx('50%'), /percentBasePx/, 'percent without base');
  assert.throws(() => parseLengthPx('2em'), /fontSizePx/, 'em without base');
  assert.throws(() => parseLengthPx('2rem'), /rootPx/, 'rem without base');
});

test('length packing: vw/vh resolve from ctx or opts bases (M1281 fix)', () => {
  assert.equal(parseLengthPx('50vw', { viewportWidthPx: 800 }), 400, 'ctx viewportWidthPx');
  assert.equal(parseLengthPx('50vw', { viewportWidth: 800 }), 400, 'ctx viewportWidth alias');
  assert.equal(parseLengthPx('50vh', { viewportHeightPx: 900 }), 450, 'ctx viewportHeightPx');
  assert.equal(parseLengthPx('50vw', {}, { viewportWidthPx: 800 }), 400, 'opts viewportWidthPx honored');
  assert.equal(parseLengthPx('25vh', {}, { viewportHeightPx: 900 }), 225, 'opts viewportHeightPx honored');
  // ctx still wins over opts when both are supplied.
  assert.equal(
    parseLengthPx('50vw', { viewportWidthPx: 800 }, { viewportWidthPx: 1000 }),
    400,
    'ctx base takes precedence over opts',
  );
  assert.throws(() => parseLengthPx('50vw'), /viewportWidthPx/, 'vw without base rejects');
  assert.throws(() => parseLengthPx('50vh'), /viewportHeightPx/, 'vh without base rejects');
  assert.equal(parseLengthPx('calc(50vw)', { viewportWidthPx: 800 }), 400, 'calc vw via ctx');
});

test('NaN/Infinity length inputs reject cleanly, never a silent 0 box', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.throws(() => parseLengthPx(bad), RangeError, `number ${bad}`);
  }
  for (const css of ['NaNpx', 'Infinitypx', '1e999px', '']) {
    assert.throws(() => parseLengthPx(css), css === '' ? RangeError : Error, JSON.stringify(css));
  }
  assert.throws(() => parseLengthPx(null), TypeError);
  assert.throws(() => parseLengthPx(undefined), TypeError);
  // calc() paths that cannot produce a finite px value reject, not 0.
  assert.throws(() => parseLengthPx('calc(10px / 0)'), Error, 'division by zero');
  assert.throws(() => parseLengthPx('calc(1e999px)'), Error, 'overflowing calc term');
  assert.throws(
    () => parseLengthPx('calc(5px - 10px)', {}, { allowNegative: false }),
    RangeError,
    'negative calc result rejected where forbidden',
  );
  assert.equal(parseLengthPx('calc(5px - 10px)'), -5, 'negative calc result kept where allowed');
});

test('opacity packing: 0 and 1 preserved, out-of-range clamped, non-finite rejected', () => {
  assert.equal(parseOpacity(0), 0, 'opacity 0 stays 0 (invisible)');
  assert.equal(parseOpacity(0.5), 0.5);
  assert.equal(parseOpacity(1), 1, 'opacity 1 stays 1');
  assert.ok(!Object.is(parseOpacity(-0), -0), '-0 canonicalizes');
  assert.equal(parseOpacity('0'), 0);
  assert.equal(parseOpacity('50%'), 0.5);
  assert.equal(parseOpacity('150%'), 1, 'percent clamps at 1');
  assert.equal(parseOpacity('-10%'), 0, 'percent clamps at 0');
  assert.equal(parseOpacity(2), 1, 'number clamps at 1');
  assert.equal(parseOpacity(-1), 0, 'number clamps at 0');
  assert.equal(parseOpacity('calc(0.25)'), 0.25, 'unitless calc');
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.throws(() => parseOpacity(bad), RangeError, `number ${bad}`);
  }
  assert.throws(() => parseOpacity('Infinity'), RangeError, 'Infinity literal');
  assert.throws(() => parseOpacity('1e999'), RangeError, 'overflowing literal');
  assert.throws(() => parseOpacity(null), TypeError);
  // A percentage-dimensioned calc is not an opacity (M831 contract).
  assert.throws(() => parseOpacity('calc(50%)'), RangeError, 'percent calc is not opacity');
});
