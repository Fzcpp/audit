// M831: field-mapper follow-ups wave20 (after M802/M778).
//
// M802 round 2 left three numeric calc() surfaces deliberately throwing:
// `opacity: calc(50%)` ("no air-style parseOpacity oracle"), transform quad
// surfaces, and gradient angle calc() (rejects in both). Probing air-style
// this wave found the oracle M802 missed: `src/air-style/resolver.mjs`
// `parseNumberOrPercent` evaluates calc()/clamp()/min()/max() for opacity
// and accepts only a 'number'-kind result; `parseScaleFactor` does the same
// for transform scale (plus bare percentages); `resolveLineHeight` accepts
// both number-kind (scales by font size) and length-kind (absolute) calc
// results; flex-grow/flex-shrink calc() evaluates there too.
//
// Concrete in-scope gaps fixed here, each with focused tests:
// 1. parseOpacity calc(): number-kind math only. `calc(50%)` rejects the
//    same way air-style returns null (its evaluateCalc yields 'px' with
//    the default vw percent base) — field-mapper keeps its throwing
//    contract and adds the per-term base gate so a missing percentBasePx
//    is named instead of a generic invalid-math error.
// 2. border-radius calc(): a `%`-mixing math token (`calc(10% + 10px)`)
//    resolves against the axis box size, exactly like a bare `N%` token.
//    Before it threw "requires ctx.percentBasePx" even with boxWidthPx /
//    boxHeightPx supplied. Negative results still throw.
// 3. flex-grow / flex-shrink / order calc(): number-kind math through the
//    layoutKeywordTransform branch, matching the air-style resolver.
//    Length results (`calc(2px)`) reject.
// 4. line-height calc(): number-kind scales by ctx.fontSizePx (default
//    16, same as the bare-number path), length-kind is absolute with `%`
//    against percentBasePx (defaulting to the font size, mirroring
//    air-style's percentBase: fontSize). em/rem/vw/vh terms without their
//    base throw the named ctx error instead of inventing a base.
// 5. transform scale/matrix/rotate numeric args: calc() numbers, bare and
//    percentage-dimensioned scale factors (`scale(150%)`,
//    `scale(calc(50% * 3))`), scale3d/scaleZ, and angle math
//    (`rotate(calc(45deg * 2))`, `calc(1turn / 4)`) — all mirroring
//    air-style parseScaleFactor / parseTransformAngle. The angle converter
//    rewrites deg/rad/grad/turn literals to unitless degrees and rejects
//    any calc() without an angle literal (`calc(90)`, `calc(90deg + 10px)`).
//
// Deliberately left rejected (both parsers agree): gradient angle
// `calc(90deg)` at parse/transformValue entry, z-index/font-weight calc
// (air-style resolveFontWeight has no calc branch and the resolver z-index
// branch is integer-regex only), bare-number calc where a length is
// required (`calc(30)` opacity stays a *valid* number-kind result — the
// length surfaces already reject it via parseLengthPx).
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseOpacity } from '../../src/field-mapper/values.mjs';
import {
  getCssFieldDescriptor,
  parseCornerRadiiPairs,
  computeComposedTransformSlots,
  V_MAT_LINEAR,
  V_MAT_T,
} from '../../src/field-mapper/vec-layout.mjs';
import { compileStyleDelta } from '../../src/field-mapper/style-to-slots.mjs';
import { applySlotOps } from '../../src/ir/slots.mjs';

test('M831 opacity calc() accepts number-kind math, rejects percentage/length math', () => {
  assert.equal(parseOpacity('calc(0.5)'), 0.5);
  assert.equal(parseOpacity('calc(1 / 2)'), 0.5);
  assert.equal(parseOpacity('clamp(0.2, 0.5, 0.8)'), 0.5);
  assert.equal(parseOpacity('min(0.6, 0.4)'), 0.4);
  assert.equal(parseOpacity('calc(var(--o))', { vars: { '--o': '0.25' } }), 0.25);
  assert.equal(parseOpacity('calc(0.5)', { resolveCalc: () => '0.75' }), 0.75);
  // Clamping matches the bare-number path.
  assert.equal(parseOpacity('calc(2)'), 1);
  assert.equal(parseOpacity('calc(-1)'), 0);
  // Percentage-dimensioned math is a length in evaluateCalc terms ('px'),
  // never an opacity — air-style parseNumberOrPercent returns null for it.
  assert.throws(() => parseOpacity('calc(50%)'), /requires ctx\.percentBasePx/);
  assert.throws(() => parseOpacity('calc(50%)', { percentBasePx: 100 }), /expected a unitless number/);
  assert.throws(() => parseOpacity('calc(50% * 2)'), /requires ctx\.percentBasePx/);
  assert.throws(() => parseOpacity('calc(2px)'), /expected a unitless number/);
  assert.throws(() => parseOpacity('calc(1em)', { fontSizePx: 16 }), /expected a unitless number/);
  assert.throws(() => parseOpacity('calc(1em)'), /requires ctx\.fontSizePx/);
  // Descriptor + compile paths inherit the behaviour.
  const desc = getCssFieldDescriptor('opacity');
  assert.equal(desc.transformValue('calc(0.5)', {}), 0.5);
  const compiled = compileStyleDelta({ opacity: 'calc(0.25)' });
  assert.deepEqual(compiled.ops, [[1, 40, 0.25]]);
  assert.throws(() => compileStyleDelta({ opacity: 'calc(50%)' }), /percentBasePx/);
});

test('M831 border-radius calc() resolves % against the axis box size', () => {
  const ctx = { boxWidthPx: 100, boxHeightPx: 80 };
  assert.deepEqual(parseCornerRadiiPairs('calc(10%)', ctx)[0], [10, 8]);
  assert.deepEqual(parseCornerRadiiPairs('calc(10% + 10px)', ctx)[0], [20, 18]);
  assert.deepEqual(parseCornerRadiiPairs('calc(10px + 5px)', ctx)[0], [15, 15]);
  assert.deepEqual(parseCornerRadiiPairs('calc(50%)', ctx)[0], [50, 40]);
  // Axis separation: X uses the box width, Y the box height. Two-token
  // shorthand repeats (h0,v0) across all four corners, so corner 0 takes
  // (10% of width, 20% of height) — see parseRadiusQuadTokens.
  assert.deepEqual(parseCornerRadiiPairs('calc(10%) calc(20%) / calc(10%) calc(20%)', ctx), [
    [10, 8], [20, 16], [10, 8], [20, 16],
  ]);
  // Negative results throw like negative literals.
  assert.throws(() => parseCornerRadiiPairs('calc(-5%)', ctx), RangeError);
  assert.throws(() => parseCornerRadiiPairs('calc(10% - 20px)', ctx), RangeError);
  // A caller-supplied percentBasePx still wins for the non-% fast path.
  assert.deepEqual(parseCornerRadiiPairs('calc(10%)', { percentBasePx: 200 })[0], [20, 20]);
  // End to end: border-radius writes land in V_R01/V_R23.
  const compiled = compileStyleDelta(
    { 'border-radius': 'calc(10% + 10px)' },
    { boxWidthPx: 100, boxHeightPx: 80 },
  );
  const f = new Float32Array(52);
  applySlotOps({ f32: f }, compiled.ops, []);
  assert.equal(f[64 / 4], 20);
});

test('M831 flex-grow/flex-shrink/order accept number-kind calc() only', () => {
  for (const prop of ['flex-grow', 'flex-shrink', 'order']) {
    const desc = getCssFieldDescriptor(prop);
    assert.ok(desc, `${prop} descriptor exists`);
    assert.equal(desc.transformValue('calc(1 + 1)', {}), 2, prop);
    assert.equal(desc.transformValue('clamp(0, 3, 2)', {}), 2, prop);
    assert.throws(() => desc.transformValue('calc(2px)', {}), /unitless number/, prop);
    assert.throws(() => desc.transformValue('calc(1em)', {}), /unitless number/, prop);
    assert.throws(() => desc.transformValue('calc(50%)', { percentBasePx: 100 }), /unitless number/, prop);
  }
  assert.equal(getCssFieldDescriptor('flex-grow').transformValue('calc(var(--g))', { vars: { '--g': '2' } }), 2);
  assert.equal(getCssFieldDescriptor('flex-grow').transformValue('1.5', {}), 1.5);
  // Length-valued layout props keep the M802 length contract untouched.
  assert.throws(() => getCssFieldDescriptor('column-width').transformValue('calc(2)', {}), /calc\(\)/);
});

test('M831 line-height calc(): number-kind scales by font size, length-kind is absolute', () => {
  const desc = getCssFieldDescriptor('line-height');
  assert.equal(desc.transformValue('calc(1.5)', { fontSizePx: 16 }), 24);
  assert.equal(desc.transformValue('calc(1.5)', {}), 24, 'bare-number default font size 16');
  assert.equal(desc.transformValue('calc(1 + 0.5)', { fontSizePx: 20 }), 30);
  assert.equal(desc.transformValue('calc(120%)', { fontSizePx: 20 }), 24, '% defaults to the font size');
  assert.equal(desc.transformValue('calc(120%)', { fontSizePx: 20, percentBasePx: 50 }), 60);
  assert.equal(desc.transformValue('calc(18px)', {}), 18);
  assert.equal(desc.transformValue('calc(1em)', { fontSizePx: 20 }), 20);
  assert.equal(desc.transformValue('calc(1rem)', { rootPx: 24 }), 24);
  assert.throws(() => desc.transformValue('calc(1em)', {}), /ctx\.fontSizePx/);
  assert.throws(() => desc.transformValue('calc(1vw)', {}), /ctx\.viewportWidthPx/);
  assert.equal(desc.transformValue('calc(-1)', { fontSizePx: 16 }), 0, 'negative number-kind floors at 0');
  assert.equal(desc.transformValue('calc(var(--lh))', { vars: { '--lh': '1.5' }, fontSizePx: 16 }), 24);
  // Bare forms unchanged.
  assert.equal(desc.transformValue('1.5', { fontSizePx: 16 }), 24);
  assert.equal(desc.transformValue('normal', {}), 'normal');
});

test('M831 transform scale/matrix accept calc() numbers and percentage factors', () => {
  assert.deepEqual(computeComposedTransformSlots('scale(calc(2))', undefined, {}), [2, 0, 0, 2, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('scale(150%)', undefined, {}), [1.5, 0, 0, 1.5, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('scale(calc(50% * 3))', undefined, {}), [1.5, 0, 0, 1.5, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('scale(calc(150%))', undefined, {}), [1.5, 0, 0, 1.5, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('scaleX(calc(3))', undefined, {}), [3, 0, 0, 1, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('scaleY(50%)', undefined, {}), [1, 0, 0, 0.5, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('scale3d(calc(2), 3, 1)', undefined, {}), [2, 0, 0, 3, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('scaleZ(calc(5))', undefined, {}), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('matrix(calc(1), 0, 0, 1, 0, 0)', undefined, {}), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('scale(var(--s))', undefined, { vars: { '--s': '2' } }), [2, 0, 0, 2, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('scale(var(--s))', undefined, { vars: { '--s': '150%' } }), [1.5, 0, 0, 1.5, 0, 0]);
  assert.throws(() => computeComposedTransformSlots('scale(calc(2px))', undefined, {}), RangeError);
  assert.throws(() => computeComposedTransformSlots('scale(calc(150% + 0.5))', undefined, {}), RangeError);
  assert.throws(() => computeComposedTransformSlots('scale(2px)', undefined, {}), RangeError);
  // Bare forms regress-checked.
  assert.deepEqual(computeComposedTransformSlots('scale(2)', undefined, {}), [2, 0, 0, 2, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('SCALE(2)', undefined, {}), [2, 0, 0, 2, 0, 0]);
  // Independent scale property shares the factor parser.
  const scaleDesc = getCssFieldDescriptor('scale');
  assert.deepEqual(scaleDesc.transformValue('calc(2) 150%', {}), [2, 0, 0, 1.5, 0, 0]);
  assert.deepEqual(scaleDesc.transformValue('2 1.5', {}), [2, 0, 0, 1.5, 0, 0]);
  // End to end through compileStyleDelta.
  const compiled = compileStyleDelta({ transform: 'scale(calc(2))' });
  const f = new Float32Array(52);
  applySlotOps({ f32: f }, compiled.ops, []);
  assert.equal(f[V_MAT_LINEAR / 4], 2);
  assert.equal(f[(V_MAT_LINEAR + 12) / 4], 2);
  assert.equal(compiled.errors.length, 0);
});

test('M831 transform rotate accepts angle calc(), rejects unitless/length math', () => {
  assert.deepEqual(computeComposedTransformSlots('rotate(calc(90deg))', undefined, {}), [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('rotate(calc(45deg * 2))', undefined, {}), [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('rotate(calc(1turn / 4))', undefined, {}), [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('rotate(var(--a))', undefined, { vars: { '--a': '90deg' } }), [0, 1, -1, 0, 0, 0]);
  // Bare angle regress.
  assert.deepEqual(computeComposedTransformSlots('rotate(90deg)', undefined, {}), [0, 1, -1, 0, 0, 0]);
  // No angle literal -> reject; mixed length term -> reject.
  assert.throws(() => computeComposedTransformSlots('rotate(calc(90))', undefined, {}), RangeError);
  assert.throws(() => computeComposedTransformSlots('rotate(calc(90deg + 10px))', undefined, {}), RangeError);
  // Independent rotate property shares the angle parser.
  const rotateDesc = getCssFieldDescriptor('rotate');
  assert.deepEqual(rotateDesc.transformValue('calc(90deg)', {}), [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(rotateDesc.transformValue('90deg', {}), [0, 1, -1, 0, 0, 0]);
  // End to end.
  const compiled = compileStyleDelta({ transform: 'rotate(calc(90deg))' });
  const f = new Float32Array(52);
  applySlotOps({ f32: f }, compiled.ops, []);
  assert.equal(f[V_MAT_LINEAR / 4], 0);
  assert.equal(f[(V_MAT_LINEAR + 4) / 4], 1);
  assert.equal(f[(V_MAT_LINEAR + 8) / 4], -1);
  assert.equal(f[(V_MAT_LINEAR + 12) / 4], 0);
  assert.equal(compiled.errors.length, 0);
});

test('M831 transform scale*/rotate/translate* arity is enforced (P2-1, round 2)', () => {
  // scaleX/scaleY/scaleZ/rotate previously dropped extra args (and scaleZ()
  // with no arg silently became identity); air-style parseTransform
  // returns null for all of these. Now arities throw RangeError naming the
  // function, matching the scale()/scale3d()/matrix() guards.
  for (const bad of [
    'scaleX(2, 3)', 'scaleY(2, 3)', 'scaleZ(2, 3)',
    'scaleX()', 'scaleY()', 'scaleZ()',
    'rotate(90deg, 99)', 'rotate()',
    'translateX(5px, 99px)', 'translateY(5px, 99px)',
    'translateX()', 'translateY()',
  ]) {
    assert.throws(() => computeComposedTransformSlots(bad, undefined, {}), RangeError, bad);
  }
  // Error messages name the offending function.
  assert.throws(() => computeComposedTransformSlots('scaleZ()', undefined, {}), /scaleZ\(\) expects 1 arg/);
  assert.throws(() => computeComposedTransformSlots('rotate(90deg, 99)', undefined, {}), /rotate\(\) expects 1 arg/);
  assert.throws(() => computeComposedTransformSlots('scaleX(2, 3)', undefined, {}), /scaleX\(\) expects 1 arg/);
  // Single-arg forms still work.
  assert.deepEqual(computeComposedTransformSlots('scaleX(2)', undefined, {}), [2, 0, 0, 1, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('scaleY(2)', undefined, {}), [1, 0, 0, 2, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('scaleZ(2)', undefined, {}), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('rotate(90deg)', undefined, {}), [0, 1, -1, 0, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('translateX(5px)', undefined, {}), [1, 0, 0, 1, 5, 0]);
  assert.deepEqual(computeComposedTransformSlots('translateY(5px)', undefined, {}), [1, 0, 0, 1, 0, 5]);
  // End to end: a malformed transform throws through compileStyleDelta
  // instead of silently baking into slots.
  assert.throws(() => compileStyleDelta({ transform: 'scaleX(2, 3)' }), /scaleX\(\) expects 1 arg/);
});

test('M831 translate calc() lengths keep working alongside the new numeric paths', () => {
  assert.deepEqual(
    computeComposedTransformSlots('translate(calc(1em), 10px)', undefined, { fontSizePx: 16 }),
    [1, 0, 0, 1, 16, 10],
  );
  const translateDesc = getCssFieldDescriptor('translate');
  assert.deepEqual(translateDesc.transformValue('calc(1em) 10px', { fontSizePx: 16 }), [1, 0, 0, 1, 16, 10]);
  // A bare-number translate stays a length error (parseLengthPx contract).
  assert.throws(() => translateDesc.transformValue('calc(30) 10px', {}), /calc\(\)/);
});
