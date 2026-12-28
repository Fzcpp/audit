import test from 'node:test';
import assert from 'node:assert/strict';

import {
  L1_ROUTE,
  L2_FALLBACK_ROUTE,
  BROWSER_CANVAS_FALLBACK_ROUTE,
  SHAPE_ROUTE_REASONS,
  resolveShapingRoute,
  isCombiningMarkCodePoint,
  isVariationSelectorCodePoint,
  isComplexScriptCodePoint,
  isRtlCodePoint,
  isSimpleCjkSingleUnit,
} from '../../src/font-authority/routing.mjs';

test('M1101: code-point predicates reject non-integer and out-of-range inputs', () => {
  const badInputs = [NaN, Infinity, -Infinity, -1, 0x110000, 768.5, '768', '0', null, undefined, {}, [], true];
  for (const bad of badInputs) {
    assert.equal(isCombiningMarkCodePoint(bad), false, `isCombiningMarkCodePoint(${String(bad)})`);
    assert.equal(isVariationSelectorCodePoint(bad), false, `isVariationSelectorCodePoint(${String(bad)})`);
    assert.equal(isComplexScriptCodePoint(bad), false, `isComplexScriptCodePoint(${String(bad)})`);
    assert.equal(isRtlCodePoint(bad), false, `isRtlCodePoint(${String(bad)})`);
    assert.equal(isSimpleCjkSingleUnit(bad), false, `isSimpleCjkSingleUnit(${String(bad)})`);
  }
  assert.equal(isCombiningMarkCodePoint(0x0301), true);
  assert.equal(isVariationSelectorCodePoint(0xfe0f), true);
  assert.equal(isRtlCodePoint(0x05d0), true);
  assert.equal(isSimpleCjkSingleUnit(0x4e2d), true);
});

test('M1101: ideographic combining marks U+302A..U+302F route away from L1 and are not simple CJK units', () => {
  assert.equal(isCombiningMarkCodePoint(0x302a), true);
  assert.equal(isCombiningMarkCodePoint(0x302f), true);
  assert.equal(isCombiningMarkCodePoint(0x3029), false);
  assert.equal(isSimpleCjkSingleUnit(0x302a), false);
  assert.equal(isSimpleCjkSingleUnit(0x3030), false, 'U+3030 exclusion preserved');
  const decision = resolveShapingRoute('a\u302ab');
  assert.notEqual(decision.route, L1_ROUTE);
  assert.equal(decision.reasonCode, SHAPE_ROUTE_REASONS.COMBINING_MARK);
  assert.equal(decision.codePoint, 0x302a);
  assert.equal(decision.index, 1);
});

test('M1101: KATAKANA MIDDLE DOT U+30FB and FULLWIDTH WON SIGN U+FFE6 are simple CJK units', () => {
  assert.equal(isSimpleCjkSingleUnit(0x30fb), true);
  assert.equal(isSimpleCjkSingleUnit(0xffe6), true);
  assert.equal(isSimpleCjkSingleUnit(0xffe7), false);
  assert.equal(resolveShapingRoute('\u30fb').route, L1_ROUTE);
  assert.equal(resolveShapingRoute('\uffe6').route, L1_ROUTE);
});

test('M1101: U+FEFF is the BOM/ZWSP reason, not complex-script shaping', () => {
  assert.equal(isComplexScriptCodePoint(0xfeff), false);
  assert.equal(isComplexScriptCodePoint(0xfe70), true);
  const decision = resolveShapingRoute('A\ufeffB');
  assert.equal(decision.route, L2_FALLBACK_ROUTE);
  assert.equal(decision.reasonCode, 'zero-width-space-or-bom');
  assert.equal(decision.codePoint, 0xfeff);
  assert.equal(decision.index, 1);
});

test('M1101: letterSpacing rem resolves against fontSizePx and zero rem stays L1', () => {
  const zero = resolveShapingRoute('AB', { letterSpacing: '0rem' });
  assert.equal(zero.route, L1_ROUTE);
  assert.equal(zero.letterSpacingPx, 0);
  const half = resolveShapingRoute('AB', { letterSpacing: '0.5rem', fontSizePx: 16 });
  assert.equal(half.route, L2_FALLBACK_ROUTE);
  assert.equal(half.reasonCode, SHAPE_ROUTE_REASONS.LETTER_SPACING);
  assert.equal(half.letterSpacingPx, 8);
  const two = resolveShapingRoute('AB', { letterSpacing: '2rem', fontSizePx: 10 });
  assert.equal(two.letterSpacingPx, 20);
});

test('M1101: unparseable or non-finite letterSpacing never silently routes L1', () => {
  const badValues = ['px', 'em', 'rem', '2rems', 'not-a-length', NaN, Infinity, -Infinity, true, false, {}, []];
  for (const bad of badValues) {
    const decision = resolveShapingRoute('AB', { letterSpacing: bad });
    assert.equal(decision.route, L2_FALLBACK_ROUTE, `letterSpacing=${String(bad)} must not route L1`);
    assert.equal(decision.reasonCode, SHAPE_ROUTE_REASONS.LETTER_SPACING);
    assert.equal(decision.needsAdvancedShaping, true);
    assert.equal(Number.isFinite(decision.letterSpacingPx), true, `letterSpacingPx finite for ${String(bad)}`);
  }
  assert.equal(resolveShapingRoute('AB', { letterSpacing: 0 }).route, L1_ROUTE);
  assert.equal(resolveShapingRoute('AB', { letterSpacing: '0px' }).route, L1_ROUTE);
  assert.equal(resolveShapingRoute('AB', { letterSpacing: 'normal' }).route, L1_ROUTE);
  assert.equal(resolveShapingRoute('AB', { letterSpacing: 'NORMAL' }).route, L1_ROUTE);
});

test('M1101: fontKerning off/NONE/whitespace variants trigger kern-disable-unsupported', () => {
  for (const mode of ['off', 'NONE', 'None', ' none ', false]) {
    const decision = resolveShapingRoute('AV', { fontKerning: mode }, { supportsKernDisable: false });
    assert.equal(decision.route, L2_FALLBACK_ROUTE, `fontKerning=${String(mode)}`);
    assert.equal(decision.reasonCode, SHAPE_ROUTE_REASONS.KERN_DISABLE_UNSUPPORTED);
  }
  const supported = resolveShapingRoute('AV', { fontKerning: 'none' }, { supportsKernDisable: true });
  assert.equal(supported.route, L1_ROUTE);
  const included = resolveShapingRoute('AV', { fontKerning: 'none', includeKerning: true }, { supportsKernDisable: false });
  assert.equal(included.route, L1_ROUTE, 'explicit includeKerning:true overrides fontKerning:none');
});

test('M1101: direction and whiteSpace tolerate surrounding whitespace and case', () => {
  const rtl = resolveShapingRoute('AB', { direction: ' rtl ' });
  assert.equal(rtl.route, L2_FALLBACK_ROUTE);
  assert.equal(rtl.reasonCode, SHAPE_ROUTE_REASONS.DIRECTION_RTL);
  const pre = resolveShapingRoute(' AB ', { whiteSpace: ' pre ' });
  assert.equal(pre.route, L1_ROUTE, 'trimmed pre keeps edge spaces literal');
  const preWrap = resolveShapingRoute('AB', { whiteSpace: ' pre-wrap ' });
  assert.equal(preWrap.reasonCode, SHAPE_ROUTE_REASONS.PRE_WRAP);
});

test('M1101: throwing knowsKernPair fails closed to L2 instead of throwing', () => {
  const decision = resolveShapingRoute('AV', {}, {
    knowsKernPair: () => { throw new Error('boom'); },
  });
  assert.equal(decision.route, L2_FALLBACK_ROUTE);
  assert.equal(decision.reasonCode, SHAPE_ROUTE_REASONS.KERN_DISABLE_UNSUPPORTED);
  assert.equal(decision.needsAdvancedShaping, true);
  assert.equal(Number.isFinite(decision.letterSpacingPx), true);
});

test('M1101: preserved ligature and simple-run contracts', () => {
  assert.equal(resolveShapingRoute('fi').reasonCode, SHAPE_ROUTE_REASONS.LIGATURE_CAPABILITY_UNKNOWN);
  assert.equal(resolveShapingRoute('fi', {}, { hasLiga: true }).reasonCode, SHAPE_ROUTE_REASONS.LIGATURE_SEQUENCE);
  assert.equal(resolveShapingRoute('fi', {}, { hasLiga: false }).route, L1_ROUTE);
  assert.equal(resolveShapingRoute('Th', {}, { hasLiga: true }).reasonCode, SHAPE_ROUTE_REASONS.LIGATURE_SEQUENCE);
  const ffAbsent = resolveShapingRoute('\ufb00', {}, { hasLiga: false });
  assert.notEqual(ffAbsent.route, L1_ROUTE, 'single-unit ligature glyph stays off L1 even when liga absent');
  assert.equal(ffAbsent.reasonCode, SHAPE_ROUTE_REASONS.NON_BMP_OR_EMOJI);
  assert.equal(resolveShapingRoute('Hello').route, L1_ROUTE);
  assert.equal(resolveShapingRoute('').route, L1_ROUTE);
  assert.equal(resolveShapingRoute(null).route, L1_ROUTE);
  assert.equal(resolveShapingRoute('AB', null, null).route, L1_ROUTE);
});

test('M1101: kern-pair letterSpacing reason preserved', () => {
  const decision = resolveShapingRoute('AV', { letterSpacingPx: 1 }, {
    knowsKernPair: (left, right) => left === 0x41 && right === 0x56,
  });
  assert.equal(decision.route, L2_FALLBACK_ROUTE);
  assert.equal(decision.reasonCode, SHAPE_ROUTE_REASONS.LETTER_SPACING_KERN);
  assert.equal(decision.hasKernPairInRun, true);
  assert.equal(decision.letterSpacingPx, 1);
});

test('M1101: SHAPE_ROUTE_REASONS stays frozen and routes stay in the documented enum', () => {
  assert.equal(Object.isFrozen(SHAPE_ROUTE_REASONS), true);
  const allowed = new Set([L1_ROUTE, L2_FALLBACK_ROUTE, BROWSER_CANVAS_FALLBACK_ROUTE]);
  const samples = [
    resolveShapingRoute('Hello'),
    resolveShapingRoute('e\u0301'),
    resolveShapingRoute('AB', { direction: 'rtl' }),
    resolveShapingRoute('AB', { letterSpacing: 'garbage' }),
    resolveShapingRoute('\uac00'),
  ];
  for (const decision of samples) {
    assert.ok(allowed.has(decision.route), `route ${decision.route}`);
    assert.equal(decision.reason, decision.reasonCode);
    assert.equal(decision.tier, decision.route === L1_ROUTE ? 1 : 2);
  }
});
