// M725: field-mapper color-form parity with air-style (closes the M700 report
// follow-up "field-mapper hsl `none` divergence" and the remaining comma-alpha /
// color() `none` gaps found while probing air-style parity).
//
// Scope of the parity contract pinned here:
// - hsl()/hsla(): `none` components at initial values (hue 0, s/l 0%, alpha 1)
//   in both comma and space/slash syntax; legacy comma hsl()/hsla() are
//   aliases (3 components, or 4 with alpha, under either name).
// - color(srgb …): `none` components at 0, `none` alpha at 1.
// - rgb()/rgba() alpha `none` resolves to 1 in field-mapper (CSS Color 4);
//   air-style returns null there, so rgb `none` parity is deliberately NOT
//   asserted against air-style — field-mapper follows the spec/air-render
//   behavior for alpha, while rgb *channels* still reject `none` (air-style
//   also rejects rgb `none` channels, pinned below).
// - Malformed forms keep the field-mapper throwing contract (RangeError):
//   mixed comma/slash, multi-token alpha, wrong component counts, a bare
//   (non-%) saturation/lightness, and color() spaces field-mapper does not
//   implement (M1467: air-style now accepts srgb-linear/display-p3 while
//   field-mapper still throws for them — pinned below).
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseColor } from '../../src/field-mapper/values.mjs';
import { parseColor as parseAirStyleColor } from '../../src/air-style/values.mjs';
import { parseLinearGradient } from '../../src/field-mapper/gradient-params.mjs';

function assertRgbaClose(actual, expected, eps = 1e-9) {
  assert.equal(actual.length, 4);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `channel[${i}]: ${actual[i]} vs ${expected[i]}`);
  }
}

function assertParityWithAirStyle(css) {
  const expected = parseAirStyleColor(css);
  assert.ok(expected, `air-style oracle parses ${css}`);
  assertRgbaClose(parseColor(css, { label: css }), [expected.r, expected.g, expected.b, expected.a]);
}

test('M725 hsl none components resolve to initial values (space/slash syntax)', () => {
  const cases = [
    ['hsl(none none none)', [0, 0, 0, 1]],
    ['hsl(none 100% 25%)', [0.5, 0, 0, 1]],
    ['hsl(120 none 25%)', [0.25, 0.25, 0.25, 1]],
    ['hsl(120 100% none)', [0, 0, 0, 1]],
    ['hsl(none none 50%)', [0.5, 0.5, 0.5, 1]],
    ['hsl(120 none none)', [0, 0, 0, 1]],
    ['hsl(none 100% 25% / none)', [0.5, 0, 0, 1]],
    ['hsl(120 100% 25% / none)', [0, 0.5, 0, 1]],
    ['HSL(NONE 100% 25%)', [0.5, 0, 0, 1]],
  ];
  for (const [css, expected] of cases) {
    assertRgbaClose(parseColor(css), expected);
    assertParityWithAirStyle(css);
  }
});

test('M725 hsl none components resolve to initial values (comma syntax)', () => {
  const cases = [
    ['hsl(none,100%,25%)', [0.5, 0, 0, 1]],
    ['hsl(120,none,25%)', [0.25, 0.25, 0.25, 1]],
    ['hsl(120,100%,none)', [0, 0, 0, 1]],
    ['hsl(none,none,none)', [0, 0, 0, 1]],
    ['hsla(none,none,none,none)', [0, 0, 0, 1]],
    ['hsla(120,100%,25%,none)', [0, 0.5, 0, 1]],
  ];
  for (const [css, expected] of cases) {
    assertRgbaClose(parseColor(css), expected);
    assertParityWithAirStyle(css);
  }
});

test('M725 legacy comma hsl/hsla are aliases: 3 components, or 4 with alpha, under either name', () => {
  const cases = [
    ['hsl(120,100%,25%)', [0, 0.5, 0, 1]],
    ['hsla(120,100%,25%)', [0, 0.5, 0, 1]],
    ['hsl(120,100%,25%,0.5)', [0, 0.5, 0, 0.5]],
    ['hsla(120,100%,25%,0.5)', [0, 0.5, 0, 0.5]],
    ['hsl(120,100%,25%,50%)', [0, 0.5, 0, 0.5]],
  ];
  for (const [css, expected] of cases) {
    assertRgbaClose(parseColor(css), expected);
    assertParityWithAirStyle(css);
  }
  // Space syntax stays name-agnostic too (already true; pin it).
  assertParityWithAirStyle('hsla(120 100% 25% / 0.5)');
  assertParityWithAirStyle('hsla(120 100% 25%)');
});

test('M725 color(srgb …) none components and none alpha resolve to initial values', () => {
  const cases = [
    ['color(srgb none none none)', [0, 0, 0, 1]],
    ['color(srgb none 0.5 1 / none)', [0, 0.5, 1, 1]],
    ['color(srgb 20% none 100%)', [0.2, 0, 1, 1]],
    ['color(srgb 0.2 0.4 0.6 / none)', [0.2, 0.4, 0.6, 1]],
    ['color(SRGB none 0.4 0.6)', [0, 0.4, 0.6, 1]],
  ];
  for (const [css, expected] of cases) {
    assertRgbaClose(parseColor(css), expected);
    assertParityWithAirStyle(css);
  }
});

test('M725 rgb alpha none resolves to 1; rgb none channels still reject (air-style agrees on channels)', () => {
  // Alpha `none`: field-mapper follows CSS Color 4 (none -> initial 1).
  // air-style returns null for rgb alpha `none`, so no oracle parity here —
  // the value is pinned directly instead.
  assertRgbaClose(parseColor('rgb(255 0 0 / none)'), [1, 0, 0, 1]);
  assertRgbaClose(parseColor('rgba(255,0,0,none)'), [1, 0, 0, 1]);
  assertRgbaClose(parseColor('rgb(255,0,0)'), [1, 0, 0, 1]);
  // Channels: both parsers reject `none` (air-style null, field-mapper throws).
  for (const css of ['rgb(none none none)', 'rgb(255 none 0)', 'rgb(none,0,0)', 'rgba(none,0,0,0.5)']) {
    assert.equal(parseAirStyleColor(css), null, `air-style rejects ${css}`);
    assert.throws(() => parseColor(css), RangeError, `field-mapper rejects ${css}`);
  }
});

test('M725 malformed hsl/color forms keep the throwing contract (no silent acceptance)', () => {
  const bad = [
    'hsl(120 100% 25% / 0.5 0.2)', // multi-token alpha (air-style leniently takes the first; field-mapper stays strict)
    'hsl(120,100%,25%/0.5)', // mixed comma and slash
    'hsl(120 100%)', // too few channels
    'hsl(120 100% 25% 0.5)', // 4th space token without slash
    'hsl(120,100%)', // too few comma components
    'hsl(120,100%,25%,0.5,0.2)', // too many comma components
    'hsl(120 100 25%)', // saturation must be a percentage
    'hsl(120 100% 25)', // lightness must be a percentage
    'hsl(120,100,25%)', // comma saturation must be a percentage
    'hsl(120 100% 25% /)', // empty alpha
    'color(srgb 0.2 0.4)', // too few components
    'color(srgb 0.2 0.4 0.6 0.7)', // extra component without slash
    'color(display-p3 0.2 0.4 0.6)', // wide-gamut space unsupported in field-mapper (M1467: air-style accepts)
    'color(srgb-linear 0.2 0.4 0.6)', // unsupported in field-mapper (M1467: air-style accepts)
  ];
  for (const css of bad) {
    assert.throws(() => parseColor(css), RangeError, `field-mapper rejects ${css}`);
  }
  // M1467: canonical air-style now parses both spaces (values.mjs is the
  // owner); field-mapper keeps throwing above — the divergence is pinned
  // here instead of the former "both reject" agreement.
  assertRgbaClose(
    (() => { const c = parseAirStyleColor('color(display-p3 0.2 0.4 0.6)'); return [c.r, c.g, c.b, c.a]; })(),
    [0.10405649654580151, 0.40593247414535655, 0.6170019532400826, 1],
    1e-6,
  );
  const linear = parseAirStyleColor('color(srgb-linear 0.2 0.4 0.6)');
  assert.ok(linear, 'air-style parses color(srgb-linear 0.2 0.4 0.6)');
  assert.ok(Math.abs(linear.r - 0.48452920448170694) <= 1e-9, `srgb-linear r: ${linear.r}`);
  assert.ok(Math.abs(linear.g - 0.6651850846308363) <= 1e-9, `srgb-linear g: ${linear.g}`);
  assert.ok(Math.abs(linear.b - 0.7977377330312598) <= 1e-9, `srgb-linear b: ${linear.b}`);
});

test('M725 hsl none and comma-alpha forms flow through linear-gradient stops', () => {
  const grad = parseLinearGradient('linear-gradient(hsl(none 100% 25%), hsl(120,100%,25%,0.5))');
  assert.ok(grad.stops.length >= 2);
  assertRgbaClose(grad.stops[0].color, [0.5, 0, 0, 1]);
  assertRgbaClose(grad.stops[1].color, [0, 0.5, 0, 0.5]);
});

test('M725 modern color parity matrix against air-style (hsl family, lab/lch/oklab/oklch/hwb/color)', () => {
  const cases = [
    'hsl(120 50% 50%)',
    'hsl(120,50%,50%)',
    'hsla(120,50%,50%,0.5)',
    'hsl(-30deg 100% 50%)',
    'hsl(0.5turn 50% 50% / 25%)',
    'hsl(1e2 100% 25%)',
    'lab(50% 20 -30)',
    'lab(50% 20 -30 / 50%)',
    'lab(none none none / none)',
    'lch(50% 30 120)',
    'oklch(0.5 0.1 180)',
    'oklch(none none none)',
    'oklab(0.5 0.1 -0.1)',
    'hwb(120 20% 30%)',
    'hwb(none none none)',
    'color(srgb 1 0 0.5)',
    'color(srgb 100% 0% 50% / 50%)',
  ];
  for (const css of cases) {
    assertParityWithAirStyle(css);
  }
});
