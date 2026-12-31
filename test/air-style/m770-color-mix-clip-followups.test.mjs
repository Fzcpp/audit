import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const parseColor = (text, currentColor) => (
  currentColor === undefined || currentColor === null
    ? VALUE_CORE_ADAPTER.parseColor(text)
    : VALUE_CORE_ADAPTER.parseColor(text, { currentColor })
);
const parseClipPath = (text) => VALUE_CORE_ADAPTER.parseClipPath(text);
const resolveClipPath = (shape, box) => VALUE_CORE_ADAPTER.resolveClipPath(shape, box);

// Kernel colour channels are f32: literals like 0.3 come back as
// 0.30000001192092896, so comparisons carry f32 quantization slack.
function closeColor(actual, expected, eps = 1e-6) {
  assert.ok(actual, 'color present');
  for (const k of ['r', 'g', 'b', 'a']) {
    assert.ok(Math.abs(actual[k] - expected[k]) < eps, `${k}: ${actual[k]} != ${expected[k]}`);
  }
}

function closeNum(actual, expected, eps = 1e-6) {
  assert.ok(Number.isFinite(actual), 'finite');
  assert.ok(Math.abs(actual - expected) < eps, `${actual} != ${expected}`);
}

test('M770 color-mix percentage accepts calc()/clamp()/min() percentage expressions', () => {
  closeColor(parseColor('color-mix(in srgb, red calc(30%), blue)'), { r: 0.3, g: 0, b: 0.7, a: 1 });
  closeColor(parseColor('color-mix(in srgb, red calc(15% * 2), blue)'), { r: 0.3, g: 0, b: 0.7, a: 1 });
  closeColor(parseColor('color-mix(in srgb, red calc(50% / 2), blue)'), { r: 0.25, g: 0, b: 0.75, a: 1 });
  closeColor(parseColor('color-mix(in srgb, red clamp(10%, 30%, 90%), blue)'), { r: 0.3, g: 0, b: 0.7, a: 1 });
  closeColor(parseColor('color-mix(in srgb, red min(40%, 30%), blue)'), { r: 0.3, g: 0, b: 0.7, a: 1 });
  // percentage-first order with a math token
  closeColor(parseColor('color-mix(in srgb, calc(30%) red, blue)'), { r: 0.3, g: 0, b: 0.7, a: 1 });
});

test('M770 color-mix percentage rejects non-percentage math and accepts exponent literals', () => {
  // bare number calc() is a <number>, not a <percentage>
  assert.equal(parseColor('color-mix(in srgb, red calc(30), blue)'), null);
  // px-bearing math cannot be a percentage component
  assert.equal(parseColor('color-mix(in srgb, red calc(30% * 2px), blue)'), null);
  // pure length-typed math is a length, not a percentage
  assert.equal(parseColor('color-mix(in srgb, red calc(30px), blue)'), null);
  assert.equal(parseColor('color-mix(in srgb, red calc(1em), blue)'), null);
  assert.equal(parseColor('color-mix(in srgb, red calc(30% + 5px), blue)'), null);
  // negative percentage (literal or calc) stays invalid
  assert.equal(parseColor('color-mix(in srgb, red calc(-30%), blue)'), null);
  // exponent-notation percentage literals are CSS numbers
  closeColor(parseColor('color-mix(in srgb, red 3e1%, blue)'), { r: 0.3, g: 0, b: 0.7, a: 1 });
  closeColor(parseColor('color-mix(in srgb, red 1.5e1%, blue)'), { r: 0.15, g: 0, b: 0.85, a: 1 });
  // uppercase exponent (CSS numbers are case-insensitive, as in hsl)
  closeColor(parseColor('color-mix(in srgb, red 3E+1%, blue)'), { r: 0.3, g: 0, b: 0.7, a: 1 });
  closeColor(parseColor('color-mix(in srgb, red 1E2%, blue)'), { r: 1, g: 0, b: 0, a: 1 });
});

test('M770 clip-path position accepts 3/4-value edge-offset forms', () => {
  const box = { width: 200, height: 100 };
  const four = resolveClipPath(parseClipPath('circle(20px at right 10px bottom 20px)'), box);
  closeNum(four.centerX, 190);
  closeNum(four.centerY, 80);
  // pair order is irrelevant
  const reversed = resolveClipPath(parseClipPath('circle(20px at bottom 20px right 10px)'), box);
  closeNum(reversed.centerX, 190);
  closeNum(reversed.centerY, 80);
  const three = resolveClipPath(parseClipPath('circle(20px at left 10px top)'), box);
  closeNum(three.centerX, 10);
  closeNum(three.centerY, 0);
  const threeY = resolveClipPath(parseClipPath('circle(20px at top 10% left)'), box);
  closeNum(threeY.centerX, 0);
  closeNum(threeY.centerY, 10);
  // offset percentages resolve against the offset axis (x: width, y: height)
  const pct = resolveClipPath(parseClipPath('circle(20px at left 10% top 20%)'), box);
  closeNum(pct.centerX, 20);
  closeNum(pct.centerY, 20);
  // malformed extended positions stay null
  assert.equal(parseClipPath('circle(20px at center 10px top)'), null);
  assert.equal(parseClipPath('circle(20px at left 10px right 5px top)'), null);
  assert.equal(parseClipPath('circle(20px at left 10px bottom 20px right)'), null);
  assert.equal(parseClipPath('circle(20px at 10px top bottom)'), null);
  // bare `center` pairs with the opposite-axis edge form (either order)
  const centerX = resolveClipPath(parseClipPath('circle(20px at center left 10px)'), box);
  closeNum(centerX.centerX, 10);
  closeNum(centerX.centerY, 50);
  const centerY = resolveClipPath(parseClipPath('circle(20px at center top 10px)'), box);
  closeNum(centerY.centerX, 100);
  closeNum(centerY.centerY, 10);
  // two bare centers cover both axes without an offset pair
  const bothCenter = resolveClipPath(parseClipPath('circle(20px at center center)'), box);
  closeNum(bothCenter.centerX, 100);
  closeNum(bothCenter.centerY, 50);
  assert.equal(parseClipPath('circle(20px at center center top)'), null);
  assert.equal(parseClipPath('circle(20px at center left 10px right 5px)'), null);
});

test('M770 resolveClipPath inset round without slash resolves vertical radii on the height axis', () => {
  const pct = resolveClipPath(parseClipPath('inset(0px round 10%)'), { width: 200, height: 100 });
  assert.deepEqual(pct.round.horizontal, [20, 20, 20, 20]);
  assert.deepEqual(pct.round.vertical, [10, 10, 10, 10]);
  const calc = resolveClipPath(parseClipPath('inset(0px round calc(10% + 2px))'), { width: 200, height: 100 });
  assert.deepEqual(calc.round.horizontal, [22, 22, 22, 22]);
  assert.deepEqual(calc.round.vertical, [12, 12, 12, 12]);
  // corner-overlap scaling applies to both axes of a single-list round
  const big = resolveClipPath(parseClipPath('inset(0px round 80px)'), { width: 100, height: 50 });
  assert.deepEqual(big.round.horizontal, [25, 25, 25, 25]);
  assert.deepEqual(big.round.vertical, [25, 25, 25, 25]);
  // explicit slash form is unchanged
  const slash = resolveClipPath(parseClipPath('inset(0px round 10px / 20px)'), { width: 200, height: 100 });
  assert.deepEqual(slash.round.horizontal, [10, 10, 10, 10]);
  assert.deepEqual(slash.round.vertical, [20, 20, 20, 20]);
});
