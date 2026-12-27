// M778: field-mapper follow-ups after the M749 color-mix landing.
//
// M749 (audit/out/m749-field-mapper/report.md) closed the srgb color-mix
// slice; its header recorded two deliberate divergences from the air-style
// oracle that M739 (test/air-style/m739-color-mix-clip-path.test.mjs) has
// since superseded:
// - `in srgb-linear` was blended in gamma space. air-style linearises
//   (decode -> premultiplied blend -> re-encode), so red/blue midpoint is
//   ~0.7354, not 0.5. Field-mapper now matches channel-for-channel,
//   legacy `in srgb linear` / `in srgb gamma` spellings included.
// - Nested color-mix() recursed without a bound. air-style caps nesting at
//   COLOR_MIX_MAX_DEPTH (= VAR_MAX_DEPTH = 10) and fails safe; field-mapper
//   now rejects deeper nesting with RangeError (its throwing contract).
// Also pinned here: ctx.currentColor as an air-style { r, g, b, a? } object
// (the shape air-style/gradient resolvers pass) converts clamped instead of
// TypeError, and the vec-layout box-shadow transformValue returns structured
// layers — color-mix/modern colors and var() resolve, rgba() components are
// never scraped as lengths (docs/02 §5.1 forbids regex number scraping).
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseColor } from '../../src/field-mapper/values.mjs';
import { parseColor as parseAirStyleColor } from '../../src/air-style/values.mjs';
import { getCssFieldDescriptor } from '../../src/field-mapper/vec-layout.mjs';
import { compileStyleDelta } from '../../src/field-mapper/style-to-slots.mjs';

function assertRgbaClose(actual, expected, eps = 1e-9) {
  assert.equal(actual.length, 4);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `channel[${i}]: ${actual[i]} vs ${expected[i]}`);
  }
}

function assertParityWithAirStyle(css, ctx = {}) {
  const expected = parseAirStyleColor(css, ctx.currentColor ?? null);
  assert.ok(expected, `air-style oracle parses ${css}`);
  assertRgbaClose(parseColor(css, { label: css, ...ctx }), [expected.r, expected.g, expected.b, expected.a]);
}

function nestedMix(levels) {
  let s = 'red';
  for (let i = 0; i < levels; i += 1) s = `color-mix(in srgb, ${s} 50%, blue)`;
  return s;
}

test('M778 color-mix(in srgb-linear, …) matches air-style linear-light blend', () => {
  for (const css of [
    'color-mix(in srgb-linear, red, blue)',
    'color-mix(in srgb-linear, #2ee6ff 42%, #232a55)',
    'color-mix(in srgb-linear, white, black)',
    'color-mix(in srgb-linear, rgba(255,0,0,0.5), blue)',
    'color-mix(in srgb-linear, transparent, red)',
  ]) assertParityWithAirStyle(css);
  // Direct pins: linear midpoint re-encodes above the gamma midpoint.
  const gammaMid = 1.055 * Math.pow(0.5, 1 / 2.4) - 0.055;
  assertRgbaClose(parseColor('color-mix(in srgb-linear, red, blue)'), [gammaMid, 0, gammaMid, 1]);
  assertRgbaClose(parseColor('color-mix(in srgb-linear, red 25%, blue)'), [
    1.055 * Math.pow(0.25, 1 / 2.4) - 0.055, 0, 1.055 * Math.pow(0.75, 1 / 2.4) - 0.055, 1,
  ]);
});

test('M778 legacy in srgb linear / in srgb gamma spellings match air-style', () => {
  assertParityWithAirStyle('color-mix(in srgb linear, red, blue)');
  assertParityWithAirStyle('color-mix(in srgb linear, #2ee6ff 42%, #232a55)');
  assertParityWithAirStyle('color-mix(in srgb gamma, red, blue)');
  assertParityWithAirStyle('color-mix(in srgb gamma, rgba(255,0,0,0.5) 30%, blue)');
  // Unknown legacy modifier still rejects (air-style returns null).
  assert.equal(parseAirStyleColor('color-mix(in srgb xyz, red, blue)'), null);
  assert.throws(() => parseColor('color-mix(in srgb xyz, red, blue)'), RangeError);
});

test('M778 color-mix nesting is capped at depth 10 (air-style parity)', () => {
  // air-style checks `depth <= COLOR_MIX_MAX_DEPTH (10)` on entry, so an
  // 11-level nest (depths 0..10) still resolves there; 12+ yields null.
  // Field-mapper mirrors that boundary exactly.
  for (const levels of [1, 5, 10, 11]) {
    assertParityWithAirStyle(nestedMix(levels));
  }
  for (const levels of [12, 30, 100]) {
    assert.equal(parseAirStyleColor(nestedMix(levels)), null, `air-style rejects depth ${levels}`);
    assert.throws(() => parseColor(nestedMix(levels)), RangeError, `field-mapper rejects depth ${levels}`);
  }
  // Shallow nesting still computes the exact premultiplied result.
  assertRgbaClose(parseColor(nestedMix(2)), [0.25, 0, 0.75, 1]);
});

test('M778 currentColor accepts air-style {r,g,b,a?} object, clamped', () => {
  const white = { r: 1, g: 1, b: 1, a: 1 };
  assertRgbaClose(parseColor('currentColor', { currentColor: white }), [1, 1, 1, 1]);
  assertRgbaClose(parseColor('color-mix(in srgb, currentcolor 50%, blue)', { currentColor: white }), [0.5, 0.5, 1, 1]);
  assertParityWithAirStyle('color-mix(in srgb, currentcolor 50%, blue)', { currentColor: white });
  // Missing alpha defaults to 1; out-of-range channels clamp (air-style rgba()).
  assertRgbaClose(parseColor('currentColor', { currentColor: { r: 2, g: -1, b: 0.5 } }), [1, 0, 0.5, 1]);
  assertParityWithAirStyle('currentColor', { currentColor: { r: 2, g: -1, b: 0.5 } });
  // Nested mix and var()-mediated currentColor resolve the object too.
  assertRgbaClose(
    parseColor('color-mix(in srgb, color-mix(in srgb, currentcolor, blue), red)', { currentColor: white }),
    [0.75, 0.25, 0.5, 1],
  );
  assertRgbaClose(
    parseColor('color-mix(in srgb, var(--x) 50%, blue)', { vars: { '--x': 'currentColor' }, currentColor: white }),
    [0.5, 0.5, 1, 1],
  );
  // Non-finite channels reject; missing channels default 0.
  assert.throws(() => parseColor('currentColor', { currentColor: { r: NaN, g: 0, b: 0 } }), RangeError);
  assertRgbaClose(parseColor('currentColor', { currentColor: {} }), [0, 0, 0, 1]);
});

test('M778 box-shadow transformValue returns structured layers', () => {
  const desc = getCssFieldDescriptor('box-shadow');
  assert.ok(desc, 'box-shadow descriptor exists');
  assert.equal(desc.transformValue('none', {}), 0);

  const layers = desc.transformValue('2px 3px 4px 5px red', {});
  assert.deepEqual(layers, [{ offsetX: 2, offsetY: 3, blur: 4, spread: 5, color: [1, 0, 0, 1], inset: false }]);

  // inset anywhere, color anywhere; omitted blur/spread default to 0.
  assert.deepEqual(desc.transformValue('inset red 1px 1px', {}), [
    { offsetX: 1, offsetY: 1, blur: 0, spread: 0, color: [1, 0, 0, 1], inset: true },
  ]);
  // Comma layers stay separate; rgba() components are never lengths.
  const two = desc.transformValue('0 0 0 2px rgba(255,0,0,0.5), 3px 3px blue', {});
  assert.equal(two.length, 2);
  assert.deepEqual(two[0], { offsetX: 0, offsetY: 0, blur: 0, spread: 2, color: [1, 0, 0, 0.5], inset: false });
  assert.deepEqual(two[1], { offsetX: 3, offsetY: 3, blur: 0, spread: 0, color: [0, 0, 1, 1], inset: false });
});

test('M778 box-shadow layers resolve color-mix, modern colors, var() and currentColor', () => {
  const desc = getCssFieldDescriptor('box-shadow');

  const mix = desc.transformValue('2px 2px color-mix(in srgb, red 25%, blue)', {});
  assert.deepEqual(mix[0].color, [0.25, 0, 0.75, 1]);

  const linear = desc.transformValue('2px 2px color-mix(in srgb-linear, red, blue)', {});
  const gammaMid = 1.055 * Math.pow(0.5, 1 / 2.4) - 0.055;
  assertRgbaClose(linear[0].color, [gammaMid, 0, gammaMid, 1]);

  const modern = desc.transformValue('inset 1px 1px 2px hsla(120,50%,50%,0.5)', {});
  assert.deepEqual(modern[0], { offsetX: 1, offsetY: 1, blur: 2, spread: 0, color: [0.25, 0.75, 0.25, 0.5], inset: true });

  const viaVar = desc.transformValue('var(--sh)', { vars: { '--sh': '1px 2px 3px color-mix(in srgb, red, blue)' } });
  assert.deepEqual(viaVar, [{ offsetX: 1, offsetY: 2, blur: 3, spread: 0, color: [0.5, 0, 0.5, 1], inset: false }]);

  // Missing color defaults to currentColor: ctx object when supplied,
  // opaque black otherwise (mirrors air-style parseShadowList).
  assert.deepEqual(desc.transformValue('2px 2px', {})[0].color, [0, 0, 0, 1]);
  assert.deepEqual(desc.transformValue('2px 2px currentColor', {})[0].color, [0, 0, 0, 1]);
  assert.deepEqual(
    desc.transformValue('2px 2px currentColor', { currentColor: { r: 0, g: 1, b: 0, a: 1 } })[0].color,
    [0, 1, 0, 1],
  );
  assert.deepEqual(
    desc.transformValue('2px 2px', { currentColor: '#00ff00' })[0].color,
    [0, 1, 0, 1],
  );
  // em lengths resolve through ctx.fontSizePx like every other length.
  assert.equal(desc.transformValue('2em 2px red', { fontSizePx: 16 })[0].offsetX, 32);
  assert.throws(() => desc.transformValue('2em 2px red', {}), /fontSizePx/);
});

test('M778 box-shadow malformed layers keep the throwing contract', () => {
  const desc = getCssFieldDescriptor('box-shadow');
  for (const css of [
    '2px', // too few lengths
    '2px 2px 2px 2px 2px red', // too many lengths
    '2px 2px red blue', // two colors
    '2px 2px notacolor', // unknown color
    '2px 2px red,', // empty trailing layer
    'inset inset 2px 2px red', // duplicate inset
    '2px 2px 50% red', // percentage length without a percent base
  ]) {
    assert.throws(() => desc.transformValue(css, {}), undefined, `box-shadow rejects ${css}`);
  }
  // Strict compile surfaces the same rejection; relaxed compile collects it
  // as an error and writes no shadow value.
  assert.throws(() => compileStyleDelta({ 'box-shadow': '2px 2px notacolor' }), RangeError);
  const relaxed = compileStyleDelta({ 'box-shadow': '2px 2px notacolor' }, { strict: false });
  assert.equal(relaxed.errors.length, 1);
  assert.ok(relaxed.unresolvedProperties.includes('box-shadow'));
});

test('M778 box-shadow parsed layers reach shadowWriter; default path defers', () => {
  let seen = null;
  const compiled = compileStyleDelta(
    { 'box-shadow': '2px 3px 4px 5px color-mix(in srgb, red 25%, blue)' },
    { shadowWriter: (value, parsed) => { seen = parsed; return []; } },
  );
  assert.deepEqual(seen, [{ offsetX: 2, offsetY: 3, blur: 4, spread: 5, color: [0.25, 0, 0.75, 1], inset: false }]);
  assert.equal(compiled.errors.length, 0);
  assert.equal(compiled.deferredProperties.length, 0);

  // Without a writer the structured value rides the deferred record (the
  // pre-M778 numeric array is gone; color-mix layers no longer lose color).
  const deferred = compileStyleDelta({ 'box-shadow': '2px 2px color-mix(in srgb, red, blue)' });
  assert.equal(deferred.errors.length, 0);
  assert.deepEqual(deferred.deferredProperties[0].value, [
    { offsetX: 2, offsetY: 2, blur: 0, spread: 0, color: [0.5, 0, 0.5, 1], inset: false },
  ]);
});
