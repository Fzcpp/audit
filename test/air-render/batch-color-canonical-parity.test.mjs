import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  parseColor,
  parseColorRGBA,
  normalizeStops,
} from '../../src/air-render/batch.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const priorValueProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
setValueCoreAdapterProvider(valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});

// M1446: per-property golden parity between air-render/batch.mjs parseColor
// and the bound value core kernel adapter (`value-core-adapter.mjs` parseColor
// over crates/audit-core/dist-v5/audit_core.wasm). The retired JS canonical
// parser is no longer imported: literal CSS Color 4 spec goldens below pin the
// expected channels per family (hex/rgb/hsl/hwb/lab/oklch/color()/color-mix/
// named), while the corpus loop proves the batch wrapper forwards every valid
// corpus entry to the kernel within 1e-6 per channel without throwing.
// Independent literal spec coverage for the color-mix interpolation spaces and
// color() spaces lives in test/air-style/color-mix-spaces.test.mjs and
// test/air-style-kernel/cutover-final-color-length-parse.test.mjs.
const EPS = 1e-6;

function kernelReferenceColor(css, currentColor) {
  return currentColor === undefined
    ? valueCoreAdapter.parseColor(css)
    : valueCoreAdapter.parseColor(css, { currentColor });
}

function assertBatchParity(css, currentColor) {
  const expected = kernelReferenceColor(css, currentColor);
  assert.ok(expected, `bound kernel adapter accepts ${css}`);
  let actual;
  try {
    actual = currentColor === undefined ? parseColor(css) : parseColor(css, currentColor);
  } catch (err) {
    assert.fail(`batch parseColor threw on canonical-valid ${css}: ${err && err.constructor.name}: ${err && err.message}`);
  }
  assert.ok(Array.isArray(actual), `${css}: expected array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length, 4, `${css}: expected 4 channels`);
  const want = [expected.r, expected.g, expected.b, expected.a];
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Number.isFinite(actual[i]), `${css}[${i}] must be finite, got ${actual[i]}`);
    assert.ok(Math.abs(actual[i] - want[i]) <= EPS,
      `${css}[${i}]: expected ${want[i]}, got ${actual[i]}`);
  }
  return actual;
}

const HEX_COLORS = [
  '#f00', '#0f8', '#abc', '#123',
  '#f008', '#0f80', '#abcd', '#1234',
  '#ff0000', '#00ff88', '#aabbcc', '#336699',
  '#ff000080', '#00ff88cc', '#aabbccdd', '#336699ff',
  '#FFA500', '#Ff00Aa', '#000', '#ffffff',
];

const RGB_COLORS = [
  'rgb(255, 0, 0)', 'rgb(0, 128, 255)', 'rgb(255, 50%, 0)', 'rgb(128, 0%, 0)',
  'rgb(255 0 0)', 'rgb(255 50% 0)', 'rgb(10 20 30)', 'rgb(100% 0% 0%)',
  'rgba(255,0,0,50%)', 'rgba(255, 0, 0, 0.25)', 'rgba(255, 0, 0, 1)',
  'rgb(100% 0% 0% / 0.5)', 'rgb(255 0 0 / 50%)', 'rgb(0 0 0 / 0)',
  'rgb(255.0 0.0 0.0)', 'rgb(300, -10, 0)', 'rgb(120% 0% 0%)',
  'rgba(0, 0, 0, 2)', 'rgb(0 0 0 / 150%)',
];

const HSL_COLORS = [
  'hsl(120 50% 50%)', 'hsl(120,50%,50%)', 'hsla(120,50%,50%,0.5)',
  'hsla(120 50% 50% / 0.5)', 'hsl(-30deg 100% 50%)', 'hsl(0 100% 50%)',
  'hsl(360 100% 50%)', 'hsl(720 100% 50%)', 'hsl(0.5turn 50% 50% / 25%)',
  'hsl(200grad 50% 50%)', 'hsl(3.14159rad 50% 50%)', 'hsl(none none none)',
  'hsl(none 100% 25%)', 'hsl(120 none 25%)', 'hsl(120 100% 25% / none)',
  'hsl(none,100%,25%)', 'hsla(none,none,none,none)', 'hsl(120,100%,25%,0.5)',
  'hsla(120,100%,25%)', 'hsl(0 0% 100%)', 'hsl(0 0% 0%)',
];

const HWB_COLORS = [
  'hwb(120 20% 30%)', 'hwb(0 60% 60%)', 'hwb(0 0% 0%)', 'hwb(240 10% 10%)',
  'hwb(120 20% 30% / 0.5)', 'hwb(0 100% 0%)', 'hwb(0 0% 100%)',
  'hwb(-30 50% 50%)', 'hwb(none none none)',
];

const LAB_COLORS = [
  'lab(50% 20 -30)', 'lab(50% 20 -30 / 50%)', 'lab(100% 0 0)', 'lab(0% 0 0)',
  'lab(29.2345% 39.3825 20.0664)', 'lab(50% 20.5 -30.25)',
  'lch(50% 30 120)', 'lch(70% 50 240)', 'lch(0% 0 0)', 'lch(100% 0 0 / 0.75)',
  'lab(50% none none)', 'lch(50% 30 none)',
];

const OK_COLORS = [
  'oklab(0.5 0.1 -0.1)', 'oklab(1 0 0)', 'oklab(0 0 0)', 'oklab(40% 0.1 -0.05)',
  'oklab(0.5 0.1 -0.1 / 0.5)', 'oklch(0.5 0.1 180)', 'oklch(50% 0.1 180deg / 0.5)',
  'oklch(0.7 0.15 30)', 'oklch(1 0 0)', 'oklch(0 0 0)', 'oklch(none none none)',
  'oklab(none none none)', 'oklch(0.5 none 180)', 'oklch(0.5 0.1 none)',
];

const COLOR_FN_COLORS = [
  'color(srgb 1 0 0.5)', 'color(srgb 100% 0% 50% / 50%)', 'color(srgb 0 0 0)',
  'color(srgb 1 1 1 / 0.25)', 'color(srgb none none none)',
  'color(srgb 2 0 0)', 'color(srgb -1 0 0)',
  // M1467: canonical owner gained srgb-linear + display-p3; batch forwards
  // both at parity (golden values pinned in color-function-spaces.test.mjs).
  'color(srgb-linear 0.25 0.5 1)', 'color(srgb-linear 0 0 0 / 0.5)',
  'color(display-p3 1 0 0)', 'color(display-p3 0.2 0.4 0.6)',
];

const COLOR_MIX_COLORS = [
  'color-mix(in srgb, red, blue)',
  'color-mix(in srgb, red 50%, blue)',
  'color-mix(in srgb, red 25%, blue 75%)',
  'color-mix(in srgb, red 30%, blue)',
  'color-mix(in srgb, red, blue 30%)',
  'color-mix(in srgb, red 80%, blue 80%)',
  'color-mix(in srgb, red 10%, blue 10%)',
  'color-mix(in srgb-linear, red, blue)',
  'color-mix(in srgb-linear, red 25%, blue)',
  'color-mix(in srgb, rgb(255 0 0) 25%, blue)',
  'color-mix(in srgb, #ff0000 50%, #0000ff)',
  'color-mix(in srgb, hsl(120 50% 50%), oklch(0.5 0.1 180))',
  'color-mix(in srgb, transparent, red)',
  'color-mix(in srgb, red 0%, blue 100%)',
  'color-mix(in srgb, color-mix(in srgb, red, blue), green)',
  'color-mix(in srgb-linear, color-mix(in srgb, red 30%, blue), transparent 20%)',
  'COLOR-MIX(IN SRGB, RED, BLUE)',
];

const NAMED_COLORS = [
  'transparent', 'black', 'white', 'red', 'green', 'lime', 'blue', 'yellow',
  'cyan', 'aqua', 'magenta', 'fuchsia', 'gray', 'grey', 'silver', 'maroon',
  'olive', 'teal', 'navy', 'purple', 'orange', 'gold', 'pink', 'brown',
  'indigo', 'violet', 'coral', 'tomato', 'crimson', 'darkgray', 'darkgrey',
  'lightgray', 'lightgrey', 'dimgray', 'whitesmoke', 'beige', 'ivory',
  'khaki', 'skyblue', 'steelblue', 'slategray', 'midnightblue', 'darkblue',
  'darkgreen', 'darkred', 'darkorange', 'rebeccapurple',
  // M163: canonical NAMED_COLORS expanded 47 -> 149 keys (incl. transparent),
  // so these standard CSS names resolve at parity instead of throwing.
  'aliceblue', 'dimgrey', 'slategrey',
  'RED', ' blue ', 'RebeccaPurple', '  #F00  ', ' RGB(255, 0, 0) ',
];

const VALID_CORPUS = [
  ...HEX_COLORS, ...RGB_COLORS, ...HSL_COLORS, ...HWB_COLORS,
  ...LAB_COLORS, ...OK_COLORS, ...COLOR_FN_COLORS, ...COLOR_MIX_COLORS,
  ...NAMED_COLORS,
];

test(`M1446 parity corpus is large (count=${VALID_CORPUS.length})`, () => {
  assert.ok(VALID_CORPUS.length >= 120, `expected >=120 cases, got ${VALID_CORPUS.length}`);
});

for (const css of VALID_CORPUS) {
  test(`M1446 batch==canonical: ${css}`, () => {
    assertBatchParity(css);
  });
}

test('M1446 color-mix cases never throw', () => {
  for (const css of COLOR_MIX_COLORS) {
    assertBatchParity(css, { r: 0, g: 0.5, b: 1, a: 1 });
  }
});

test('M1446 currentColor resolves through the wrapper second argument', () => {
  assertBatchParity('currentColor', { r: 0.1, g: 0.2, b: 0.3, a: 0.4 });
  assertBatchParity('currentColor', 'red');
  assertBatchParity('color-mix(in srgb, currentColor, blue)', { r: 1, g: 0, b: 0, a: 1 });
  assertBatchParity('color-mix(in srgb-linear, currentColor 25%, blue)', 'lime');
  assert.throws(() => parseColor('currentColor'), TypeError);
  assert.throws(() => parseColor('color-mix(in srgb, currentColor, blue)'), RangeError);
});

const RANGE_ERROR_STRINGS = [
  'rgb(blah, 0, 0)', 'rgb(255 0 0 / blah)', 'rgb(255, %, 0)', 'rgb(255, 0)',
  'rgb(none none none)', 'hsl(120)', 'hsl(120 50 50)', 'hsla(120, 50%, 50%, blah)',
  'hwb(120,20%,30%)', 'hwb(120 20% 30% / blah)',
  'lab(50%,20,-30)', 'lab(50% 20)', 'lab(50% 20 -30 / blah)',
  'lch(50% 30 120 / blah)', 'oklch(0.5 0.1)', 'oklch(0.5 0.1 180 / blah)',
  'oklab(0.5 0.1 0.1 / blah)', 'color(srgb 1 0)',
  'color(srgb 0.1 0.2 0.3 / blah)', 'color(undefined)',
  '#12345', '#zz', '#', '#12',
  'color-mix(in display-p3, red, blue)', 'color-mix(in srgb, red)',
  'color-mix(in srgb, red blah, blue)', 'color-mix(in srgb, red 50, blue)',
  'color-mix(in srgb, red -10%, blue)', 'color-mix(in srgb, red 0%, blue 0%)',
];

test('M1446 malformed color-shaped strings still throw RangeError', () => {
  for (const css of RANGE_ERROR_STRINGS) {
    assert.equal(valueCoreAdapter.parseColor(css), null, `kernel rejects ${css}`);
    assert.throws(() => parseColor(css), RangeError, `batch RangeError for ${css}`);
  }
});

test('M1502 batch parseColor matches bound kernel for hsl/oklab/oklch/lab/lch/hwb color-mix within 1e-6', () => {
  for (const css of [
    'color-mix(in hsl, red, blue)',
    'color-mix(in hsl longer hue, red, blue)',
    'color-mix(in oklab, red, blue)',
    'color-mix(in oklch, red, blue)',
    'color-mix(in oklch increasing hue, red, blue)',
    'color-mix(in lab, red 25%, blue)',
    'color-mix(in lch longer hue, red, blue)',
    'color-mix(in hwb, hwb(0 20% 40%), hwb(120 40% 20%))',
    'color-mix(in oklch, color-mix(in hsl, red, yellow), blue)',
  ]) assertBatchParity(css);
  // display-p3 mix stays unsupported (kernel null, batch RangeError).
  assert.equal(valueCoreAdapter.parseColor('color-mix(in display-p3, red, blue)'), null);
  assert.throws(() => parseColor('color-mix(in display-p3, red, blue)'), RangeError);
});

test('M1467 color(display-p3 1 0 0) resolves to sRGB red (no longer malformed)', () => {
  const batch = parseColor('color(display-p3 1 0 0)');
  assert.ok(Array.isArray(batch) && batch.length === 4, `batch array: ${JSON.stringify(batch)}`);
  const want = [1, 0, 0, 1];
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(batch[i] - want[i]) <= 1e-6, `batch[${i}]: ${batch[i]} vs ${want[i]}`);
  }
});

test('M163 non-color inputs still throw TypeError (M1446; standard names now resolve)', () => {
  // M163 widened the canonical NAMED_COLORS table to the full standard CSS
  // set, so aliceblue/dimgrey/slategrey resolve (see VALID_CORPUS parity
  // entries above) instead of throwing.
  for (const bad of ['not-a-color', '', '   ']) {
    assert.throws(() => parseColor(bad), TypeError, `batch TypeError for ${JSON.stringify(bad)}`);
  }
  assert.throws(() => parseColor(null), TypeError);
  assert.throws(() => parseColor(undefined), TypeError);
  assert.throws(() => parseColor(42), TypeError);
  assert.throws(() => parseColor(true), TypeError);
  assert.throws(() => parseColor('currentColor'), TypeError);
});

test('M1446 array, typed-array and object passthrough preserved', () => {
  assert.deepEqual(parseColor([0.2, 0.3, 0.4]), [0.2, 0.3, 0.4, 1]);
  assert.deepEqual(parseColor([0.2, 0.3, 0.4, 0.5]), [0.2, 0.3, 0.4, 0.5]);
  assert.deepEqual(parseColor([2, -1, 0.5, 2]), [1, 0, 0.5, 1]);
  assert.deepEqual(parseColor([NaN, Infinity, 'x']), [0, 0, 0, 1]);
  assert.deepEqual(parseColor(new Float32Array([1, 0, 0, 0.5])), [1, 0, 0, 0.5]);
  assert.deepEqual(parseColor(new Uint8Array([255, 0, 0])), [1, 0, 0, 1]);
  assert.deepEqual(parseColor({ r: 0.1, g: 0.2, b: 0.3, a: 0.4 }), [0.1, 0.2, 0.3, 0.4]);
  assert.deepEqual(parseColor({ r: 1, g: 0, b: 0 }), [1, 0, 0, 1]);
  assert.deepEqual(parseColor({}), [0, 0, 0, 1]);
  assert.throws(() => parseColor([1, 2]), RangeError);
  assert.throws(() => parseColor([]), RangeError);
});

test('M1446 parseColorRGBA alias is the same function', () => {
  assert.equal(parseColorRGBA, parseColor);
  assert.deepEqual(parseColorRGBA('#ff0000'), [1, 0, 0, 1]);
  assert.deepEqual(parseColorRGBA('color-mix(in srgb, red, blue)'), [0.5, 0, 0.5, 1]);
  assert.throws(() => parseColorRGBA('rgb(blah, 0, 0)'), RangeError);
});

test('M1446 gradient stops accept color-mix without throwing', () => {
  const stops = normalizeStops([
    { color: 'color-mix(in srgb, red 50%, blue)', pos: 0 },
    { color: 'color-mix(in srgb-linear, red, blue)', pos: 0.5 },
    { color: 'color-mix(in srgb, color-mix(in srgb, red, blue), green)', pos: 1 },
  ]);
  // Expected CSS Color 4 values: srgb midpoint red/blue; srgb-linear midpoint
  // 0.5 linear -> gamma 1.055*0.5^(1/2.4)-0.055 = 0.73535698; nested srgb mix
  // of [0.5,0,0.5] with CSS green #008000 (0, 128/255, 0) -> [0.25, 64/255, 0.25].
  const want = [
    [0.5, 0, 0.5, 1],
    [0.7353569830524495, 0, 0.7353569830524495, 1],
    [0.25, 64 / 255, 0.25, 1],
  ];
  for (let i = 0; i < stops.length; i += 1) {
    for (let ch = 0; ch < 4; ch += 1) {
      assert.ok(Math.abs(stops[i].color[ch] - want[i][ch]) <= EPS,
        `stop[${i}][${ch}]: expected ${want[i][ch]}, got ${stops[i].color[ch]}`);
    }
  }
  // String stop entries and mixed stop shapes go through the same parser.
  const bare = normalizeStops([
    'color-mix(in srgb, red, blue)',
    ['color-mix(in srgb-linear, red, blue)', 1],
  ]);
  assert.deepEqual(bare[0].color, parseColor('color-mix(in srgb, red, blue)'));
  assert.deepEqual(bare[1].color, parseColor('color-mix(in srgb-linear, red, blue)'));
  assert.equal(bare[1].pos, 1);
});

test('M1446 spot golden values (spec examples)', () => {
  assert.deepEqual(parseColor('color-mix(in srgb, red 50%, blue)'), [0.5, 0, 0.5, 1]);
  assert.deepEqual(parseColor('transparent'), [0, 0, 0, 0]);
  assert.deepEqual(parseColor('rgb(255, 50%, 0)'), [1, 0.5, 0, 1]);
  assert.deepEqual(parseColor('hsl(120 50% 50%)'), [0.25, 0.75, 0.25, 1]);
});

// Hand-verified CSS Color 4 spec goldens per color family (independent of the
// kernel adapter): hex nibbles, rgb() channel/255 + clamping, hsl()/hwb()
// definitions, named table entries (CSS Color 4 sRGB values), color() sRGB
// clamping, and color-mix() srgb / srgb-linear midpoints. Tolerance 1e-6 for
// f32 kernel channels.
test('M1446 spec goldens: each color family resolves to CSS Color 4 literals', () => {
  const goldens = [
    ['#f00', [1, 0, 0, 1]],
    ['#0f8', [0, 1, 136 / 255, 1]],
    ['#1234', [17 / 255, 34 / 255, 51 / 255, 68 / 255]],
    ['#ff000080', [1, 0, 0, 128 / 255]],
    ['#336699', [0.2, 0.4, 0.6, 1]],
    ['rgb(255, 50%, 0)', [1, 0.5, 0, 1]],
    ['rgb(10 20 30 / 50%)', [10 / 255, 20 / 255, 30 / 255, 0.5]],
    ['rgb(300, -10, 0)', [1, 0, 0, 1]],
    ['rgba(0, 0, 0, 2)', [0, 0, 0, 1]],
    ['hsl(120 50% 50%)', [0.25, 0.75, 0.25, 1]],
    ['hsl(0 0% 100%)', [1, 1, 1, 1]],
    ['hsl(0.5turn 50% 50% / 25%)', [0.25, 0.75, 0.75, 0.25]],
    ['hwb(120 20% 30%)', [0.2, 0.7, 0.2, 1]],
    ['hwb(0 60% 60%)', [0.5, 0.5, 0.5, 1]],
    ['lab(100% 0 0)', [1, 1, 1, 1]],
    ['lab(0% 0 0)', [0, 0, 0, 1]],
    ['oklab(1 0 0)', [1, 1, 1, 1]],
    ['oklab(0 0 0)', [0, 0, 0, 1]],
    ['color(srgb 1 0 0.5)', [1, 0, 0.5, 1]],
    ['color(srgb 2 0 0)', [1, 0, 0, 1]],
    ['color(srgb -1 0 0)', [0, 0, 0, 1]],
    ['color(display-p3 1 0 0)', [1, 0, 0, 1]],
    ['color-mix(in srgb, red, blue)', [0.5, 0, 0.5, 1]],
    ['color-mix(in srgb-linear, red, blue)', [0.7353569830524495, 0, 0.7353569830524495, 1]],
    ['color-mix(in srgb, red 25%, blue 75%)', [0.25, 0, 0.75, 1]],
    ['transparent', [0, 0, 0, 0]],
    ['red', [1, 0, 0, 1]],
    ['rebeccapurple', [0.4, 0.2, 0.6, 1]],
    ['goldenrod', [218 / 255, 165 / 255, 32 / 255, 1]],
    ['aliceblue', [240 / 255, 248 / 255, 1, 1]],
    ['  #F00  ', [1, 0, 0, 1]],
    [' RGB(255, 0, 0) ', [1, 0, 0, 1]],
  ];
  for (const [css, want] of goldens) {
    const actual = parseColor(css);
    for (let i = 0; i < 4; i += 1) {
      assert.ok(
        Math.abs(actual[i] - want[i]) <= EPS,
        `${JSON.stringify(css)}[${i}]: expected ${want[i]}, got ${actual[i]}`,
      );
    }
  }
});
