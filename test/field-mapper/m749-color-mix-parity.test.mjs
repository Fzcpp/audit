// M749: field-mapper color-mix() parity with air-style (M734 R1 P0 follow-up).
//
// air-style resolves color-mix() in every color context through parseColor
// (M739) and as of M1502 supports the srgb, srgb-linear, lab, oklab, lch,
// oklch, hsl and hwb interpolation spaces (with optional hue interpolation
// methods on polar spaces); display-p3/xyz mix spaces still return null.
// Field-mapper parseColor resolves color-mix(in srgb / srgb-linear, ...)
// directly with its own legacy parser (still no hsl/oklab/lab/lch/oklch/hwb
// spaces), reusing the same premultiplied-alpha blend math as air-style, so
// computed-style callers (background-color, border-*-color, box-shadow
// colors, gradient stops) all consume the same form. The air-style gradient
// parser is the oracle for the shared srgb/srgb-linear forms: field-mapper
// results must match its stops channel-for-channel.
//
// Deliberate divergences from the air-style gradient path (field-mapper
// throwing contract + space coverage):
// - M1502: air-style parses lab/oklab/lch/oklch/hsl/hwb mix spaces while
//   field-mapper's legacy parser still throws RangeError for them.
// - `in srgb-linear` linearises before blending (M778, air-style parity):
//   channels are decoded to linear-light sRGB, premultiplied-blended and
//   re-encoded, so the red/blue midpoint is ~0.7354, not the gamma-space
//   0.5 the M749 build produced. Legacy `in srgb linear` / `in srgb gamma`
//   spellings follow the same rule.
// - Nested color-mix() resolves recursively here up to depth 10
//   (air-style COLOR_MIX_MAX_DEPTH); deeper nesting rejects with RangeError
//   instead of recursing unboundedly.
// - Malformed input throws RangeError (field-mapper contract) where
//   air-style returns null.
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseColor, parseColorRGBA } from '../../src/field-mapper/values.mjs';
import { parseGradient as parseAirStyleGradient } from '../../src/air-style/values.mjs';
import { parseLinearGradient } from '../../src/field-mapper/gradient-params.mjs';
import { compileStyleDelta } from '../../src/field-mapper/style-to-slots.mjs';
import { V_COLOR } from '../../src/field-mapper/vec-layout.mjs';
import { applySlotOps } from '../../src/ir/slots.mjs';

const WHITE = { r: 1, g: 1, b: 1, a: 1 };

function assertRgbaClose(actual, expected, eps = 1e-9) {
  assert.equal(actual.length, 4);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `channel[${i}]: ${actual[i]} vs ${expected[i]}`);
  }
}

// Oracle: the color air-style's gradient parser computes for this stop.
function airStyleStopColor(css, currentColor = WHITE) {
  const grad = parseAirStyleGradient(`linear-gradient(${css}, #ffffff)`, { currentColor });
  assert.ok(grad, `air-style gradient oracle parses ${css}`);
  const c = grad.stops[0].color;
  return [c.r, c.g, c.b, c.a];
}

function assertParityWithAirStyle(css, ctx = {}) {
  const oracle = airStyleStopColor(css, ctx.currentColorObject ?? WHITE);
  assertRgbaClose(parseColor(css, { label: css, ...ctx }), oracle);
}

test('M749 color-mix(in srgb, …) matches the air-style gradient oracle', () => {
  const cases = [
    'color-mix(in srgb, #2ee6ff 42%, #232a55)', // M734 random-dice menu border
    'color-mix(in srgb, #2ee6ff 35%, transparent)',
    'color-mix(in srgb, #ffc53d 24%, #0e1330)',
    'color-mix(in srgb, red, blue)',
    'color-mix(in srgb, red 30%, blue)',
    'color-mix(in srgb, red, blue 30%)',
    'color-mix(in srgb, 30% red, blue)',
    'color-mix(in srgb, red, 30% blue)',
    'color-mix(in srgb, red 80%, blue 80%)',
    'color-mix(in srgb, red 150%, blue 50%)',
    'color-mix(in srgb, red 10%, rgba(0,0,255,0.5))',
    'color-mix(in srgb, rgba(255,0,0,0.5) 50%, blue)',
    'color-mix(in srgb, transparent, red)',
    'color-mix(in srgb, transparent 0%, red 100%)',
    'color-mix(in srgb, #fff, #000)',
    'color-mix(in srgb, hsl(120 100% 25%), blue)',
    'color-mix(in srgb, oklch(0.5 0.1 180), lab(50% 20 -30))',
    'color-mix(in srgb , red , blue)',
    'COLOR-MIX(IN SRGB, RED, BLUE)',
  ];
  for (const css of cases) assertParityWithAirStyle(css);
});

test('M749 color-mix percentage normalization and premultiplied alpha', () => {
  assertRgbaClose(parseColor('color-mix(in srgb, red, blue)'), [0.5, 0, 0.5, 1]);
  assertRgbaClose(parseColor('color-mix(in srgb, red 30%)'.replace('%)', '%, blue)')), [0.3, 0, 0.7, 1]);
  // Both percentages omitted -> 50/50; one omitted -> remainder to 100%.
  assertRgbaClose(parseColor('color-mix(in srgb, white, black)'), [0.5, 0.5, 0.5, 1]);
  // Sum > 100% renormalizes weights but keeps alpha multiplier at 1.
  assertRgbaClose(parseColor('color-mix(in srgb, red 80%, blue 80%)'), [0.5, 0, 0.5, 1]);
  // Transparent side contributes no premultiplied color.
  assertRgbaClose(parseColor('color-mix(in srgb, transparent, red)'), [1, 0, 0, 0.5]);
  // Premultiplied blend: red a=1 @10% + blue a=0.5 @90% (sum 100%):
  // result alpha = 0.1*1 + 0.9*0.5 = 0.55; r = 0.1/0.55, b = 0.45/0.55.
  assertRgbaClose(
    parseColor('color-mix(in srgb, red 10%, rgba(0,0,255,0.5))'),
    [0.1 / 0.55, 0, 0.45 / 0.55, 0.55],
  );
  // parseColorRGBA alias sees the same form.
  assertRgbaClose(parseColorRGBA('color-mix(in srgb, red, blue)'), [0.5, 0, 0.5, 1]);
});

test('M749 nested color-mix() resolves recursively', () => {
  // inner = [0.5,0,0.5,1]; outer 50% with white -> [0.75,0.5,0.75,1].
  assertRgbaClose(
    parseColor('color-mix(in srgb, color-mix(in srgb, red, blue) 50%, #ffffff)'),
    [0.75, 0.5, 0.75, 1],
  );
});

test('M749 color-mix(in srgb-linear, …) linearises before blending (M778 parity)', () => {
  // Linear-light midpoint of 1 and 0 is 0.5 -> gamma ~0.73536, twice the
  // naive gamma-space 0.5: proves the linear branch really linearises.
  const gammaMid = 1.055 * Math.pow(0.5, 1 / 2.4) - 0.055;
  assertRgbaClose(parseColor('color-mix(in srgb-linear, red, blue)'), [gammaMid, 0, gammaMid, 1]);
  const gammaQuarter = 1.055 * Math.pow(0.25, 1 / 2.4) - 0.055;
  const gammaThreeQuarter = 1.055 * Math.pow(0.75, 1 / 2.4) - 0.055;
  assertRgbaClose(parseColor('color-mix(in srgb-linear, red 25%, blue)'), [gammaQuarter, 0, gammaThreeQuarter, 1]);
  // Oracle parity for the linear branch, incl. premultiplied alpha.
  for (const css of [
    'color-mix(in srgb-linear, #2ee6ff 42%, #232a55)',
    'color-mix(in srgb-linear, rgba(255,0,0,0.5), blue)',
    'color-mix(in srgb-linear, white, black)',
    'color-mix(in srgb linear, red, blue)',
    'color-mix(in srgb gamma, red, blue)',
  ]) assertParityWithAirStyle(css);
});

test('M749 color-mix operands resolve var() and currentColor', () => {
  assertRgbaClose(
    parseColor('color-mix(in srgb, var(--x) 50%, blue)', { vars: { '--x': 'red' } }),
    [0.5, 0, 0.5, 1],
  );
  assertRgbaClose(
    parseColor('color-mix(in srgb, var(--x, #00ff00) 50%, blue)', {}),
    [0, 0.5, 0.5, 1],
  );
  assertRgbaClose(
    parseColor('color-mix(in srgb, currentcolor 50%, blue)', { currentColor: '#ffffff' }),
    [0.5, 0.5, 1, 1],
  );
  assertRgbaClose(
    parseColor('color-mix(in srgb, CURRENTCOLOR 50%, blue)', { currentColor: [1, 1, 1, 1] }),
    [0.5, 0.5, 1, 1],
  );
  assert.throws(() => parseColor('color-mix(in srgb, currentcolor 50%, blue)'), /currentColor requires/);
  assert.throws(
    () => parseColor('color-mix(in srgb, currentcolor 50%, blue)', { currentColor: 'currentColor' }),
    /cyclic currentColor/,
  );
  assert.throws(() => parseColor('color-mix(in srgb, var(--missing) 50%, blue)'), /unresolved CSS variable/);
});

test('M749 malformed color-mix() keeps the throwing contract', () => {
  const bad = [
    'color-mix(in hsl, red, blue)', // unsupported by field-mapper's legacy parser (air-style parses it since M1502)
    'color-mix(in oklab, red, blue)', // unsupported by field-mapper's legacy parser (air-style parses it since M1502)
    'color-mix(srgb, red, blue)', // missing `in`
    'color-mix(in srgb red, blue)', // missing comma after the space
    'color-mix(in srgb, red, blue, green)', // three colors
    'color-mix(in srgb, red)', // one color
    'color-mix(in srgb, , blue)', // empty side
    'color-mix(in srgb, red -10%, blue)', // negative percentage
    'color-mix(in srgb, red 0%, blue 0%)', // zero sum
    'color-mix(in srgb, red 50% 50%, blue)', // two percentages on one side
    'color-mix(in srgb, red blue, green)', // two colors on one side
    'color-mix(in srgb, 50%, blue)', // percentage without a color
    'color-mix(in srgb, notacolor, blue)', // unknown operand color
    'color-mix(in srgb, red 50%, blue', // unclosed (extractFunctionCall miss -> unsupported)
  ];
  for (const css of bad) {
    assert.throws(() => parseColor(css), RangeError, `field-mapper rejects ${css}`);
  }
  // Field-mapper's own legacy parser still rejects hsl/oklab mixes (asserted
  // above via the RangeError contract). Air-style (M1502) parses hsl/oklab
  // mixes in gradients, while display-p3 mix spaces stay unsupported (null)
  // in both parsers, so the shared unsupported-space rejection agrees there.
  assert.equal(parseAirStyleGradient('linear-gradient(color-mix(in display-p3, red, blue), #fff)'), null);
  const airHsl = parseAirStyleGradient('linear-gradient(color-mix(in hsl, red, blue), #fff)');
  assert.ok(airHsl, 'air-style gradient parses color-mix(in hsl, ...)');
  assertRgbaClose([airHsl.stops[0].color.r, airHsl.stops[0].color.g, airHsl.stops[0].color.b, airHsl.stops[0].color.a], [1, 0, 1, 1], 1e-9);
  const airOklab = parseAirStyleGradient('linear-gradient(color-mix(in oklab, red, blue), #fff)');
  assert.ok(airOklab, 'air-style gradient parses color-mix(in oklab, ...)');
  assertRgbaClose([airOklab.stops[0].color.r, airOklab.stops[0].color.g, airOklab.stops[0].color.b, airOklab.stops[0].color.a], [0.5504410676, 0.3256206764, 0.6365006972, 1], 1e-5);
});

test('M749 color-mix flows through linear-gradient stops and style slots', () => {
  const grad = parseLinearGradient(
    'linear-gradient(color-mix(in srgb, #2ee6ff 42%, #232a55), color-mix(in srgb, red, var(--x)))',
    { vars: { '--x': 'blue' } },
  );
  assert.equal(grad.stops.length, 2);
  assertRgbaClose(grad.stops[0].color, airStyleStopColor('color-mix(in srgb, #2ee6ff 42%, #232a55)'));
  assertRgbaClose(grad.stops[1].color, [0.5, 0, 0.5, 1]);

  // background-color carrying color-mix lands in V_COLOR (the M734 R1 path).
  const compiled = compileStyleDelta({ 'background-color': 'color-mix(in srgb, red 25%, blue)' });
  const f = new Float32Array(16);
  applySlotOps({ f32: f }, compiled.ops, []);
  assertRgbaClose(Array.from(f.slice(V_COLOR / 4, V_COLOR / 4 + 4)), [0.25, 0, 0.75, 1]);
});
