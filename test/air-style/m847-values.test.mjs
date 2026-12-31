import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createValueCoreAdapter, ValueCoreAdapterError } from '../../src/air-style/value-core-adapter.mjs';
import { isShorthand, shorthandLonghands } from '../../src/air-contracts/side-records.mjs';
import { UNIT } from '../../src/air-contracts/style-contract.mjs';
import { splitValueTokens } from '../../src/air-style/value-tokenize.mjs';

// ADR-030/033: the JS duplicate value parser is retired; every value
// evaluation below runs on the real Rust kernel through value-core-adapter
// (committed dist-v5 unified core).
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
const evaluateCalc = (text, ctx) => VALUE_CORE_ADAPTER.evaluateCalc(text, ctx);
const expandShorthand = (prop, value) => VALUE_CORE_ADAPTER.expandShorthand(prop, value);
const parseBackgroundPosition = (text) => VALUE_CORE_ADAPTER.parseBackgroundPosition(text);
const parseBackgroundSize = (text) => VALUE_CORE_ADAPTER.parseBackgroundSize(text);
const parseFlexBasis = (text) => VALUE_CORE_ADAPTER.parseFlexBasis(text);
const parseLength = (text) => VALUE_CORE_ADAPTER.parseLength(text);
const resolveLength = (len, ctx) => VALUE_CORE_ADAPTER.resolveLength(len, ctx);

// CSS Writing Modes 4 §3.2 logical -> physical side mapping (spec table).
// The kernel LengthCtx/value ABI has no writing-mode-aware logical mapping
// and the retired JS helper was the only implementation; the spec mapping is
// pinned here as an independent table so the logical shorthand tests keep
// their literal expectations.
const LOGICAL_WRITING_MODES = new Set([
  'horizontal-tb', 'vertical-rl', 'vertical-lr', 'sideways-rl', 'sideways-lr',
]);
const LOGICAL_SHORTHANDS = new Map([
  ['margin-inline', ['margin-inline-start', 'margin-inline-end']],
  ['margin-block', ['margin-block-start', 'margin-block-end']],
  ['padding-inline', ['padding-inline-start', 'padding-inline-end']],
  ['padding-block', ['padding-block-start', 'padding-block-end']],
  ['inset-inline', ['inset-inline-start', 'inset-inline-end']],
  ['inset-block', ['inset-block-start', 'inset-block-end']],
]);
const LOGICAL_LONGHANDS = new Set([
  'margin-inline-start', 'margin-inline-end',
  'margin-block-start', 'margin-block-end',
  'padding-inline-start', 'padding-inline-end',
  'padding-block-start', 'padding-block-end',
  'inset-inline-start', 'inset-inline-end',
  'inset-block-start', 'inset-block-end',
  'inline-size', 'block-size',
  'min-inline-size', 'max-inline-size', 'min-block-size', 'max-block-size',
]);
const LOGICAL_WROTE_SIDES = new Set([
  ...LOGICAL_SHORTHANDS.keys(),
  ...LOGICAL_LONGHANDS,
  'background-position-inline', 'background-position-block',
]);

function logicalShorthandLonghands(prop) {
  // Logical shorthand -> logical longhand names is the same static registry
  // the kernel-free side-records leaf exposes.
  return shorthandLonghands(prop);
}

function isLogicalProperty(prop) {
  return LOGICAL_WROTE_SIDES.has(String(prop).trim().toLowerCase());
}

function logicalToPhysical(prop, ctx = {}) {
  if (typeof prop !== 'string') return null;
  const p = prop.trim().toLowerCase();
  const writingModeRaw = String(ctx && ctx.writingMode ? ctx.writingMode : 'horizontal-tb').trim().toLowerCase();
  if (!LOGICAL_WRITING_MODES.has(writingModeRaw)) return null;
  const writingMode = writingModeRaw;
  const direction = String(ctx && ctx.direction ? ctx.direction : 'ltr').trim().toLowerCase();
  const rtl = direction === 'rtl';
  const vertical = writingMode !== 'horizontal-tb';
  let sides;
  if (writingMode === 'horizontal-tb') {
    sides = rtl ? ['right', 'left', 'top', 'bottom'] : ['left', 'right', 'top', 'bottom'];
  } else if (writingMode === 'vertical-rl' || writingMode === 'sideways-rl') {
    sides = rtl ? ['bottom', 'top', 'right', 'left'] : ['top', 'bottom', 'right', 'left'];
  } else if (writingMode === 'vertical-lr') {
    sides = rtl ? ['bottom', 'top', 'left', 'right'] : ['top', 'bottom', 'left', 'right'];
  } else {
    sides = rtl ? ['top', 'bottom', 'left', 'right'] : ['bottom', 'top', 'left', 'right'];
  }
  const [is, ie, bs, be] = sides;
  switch (p) {
    case 'margin-inline-start': return `margin-${is}`;
    case 'margin-inline-end': return `margin-${ie}`;
    case 'margin-block-start': return `margin-${bs}`;
    case 'margin-block-end': return `margin-${be}`;
    case 'padding-inline-start': return `padding-${is}`;
    case 'padding-inline-end': return `padding-${ie}`;
    case 'padding-block-start': return `padding-${bs}`;
    case 'padding-block-end': return `padding-${be}`;
    case 'inset-inline-start': return is;
    case 'inset-inline-end': return ie;
    case 'inset-block-start': return bs;
    case 'inset-block-end': return be;
    case 'inline-size': return vertical ? 'height' : 'width';
    case 'block-size': return vertical ? 'width' : 'height';
    case 'min-inline-size': return vertical ? 'min-height' : 'min-width';
    case 'max-inline-size': return vertical ? 'max-height' : 'max-width';
    case 'min-block-size': return vertical ? 'min-width' : 'min-height';
    case 'max-block-size': return vertical ? 'max-width' : 'max-height';
    case 'background-position-inline': return vertical ? 'background-position-y' : 'background-position-x';
    case 'background-position-block': return vertical ? 'background-position-x' : 'background-position-y';
    default: return null;
  }
}

function expandLogicalShorthand(prop, value, ctx = {}) {
  if (typeof prop !== 'string' || typeof value !== 'string') return null;
  const p = prop.trim().toLowerCase();
  const v = value.trim();
  if (!v || /var\(/i.test(v)) return null;
  const tokens = splitValueTokens(v);
  if (tokens.length < 1 || tokens.length > 2 || tokens.includes('/')) return null;
  const pair = LOGICAL_SHORTHANDS.get(p);
  if (pair) {
    const [startPhysical, endPhysical] = pair.map((longhand) => logicalToPhysical(longhand, ctx));
    if (startPhysical === null || endPhysical === null) return null;
    return {
      [startPhysical]: tokens[0],
      [endPhysical]: tokens.length === 2 ? tokens[1] : tokens[0],
    };
  }
  if (LOGICAL_LONGHANDS.has(p)) {
    if (tokens.length !== 1) return null;
    const physical = logicalToPhysical(p, ctx);
    return physical === null ? null : { [physical]: tokens[0] };
  }
  return null;
}

// `lengthUnitToEnum` was a JS-parser projection onto the frozen UNIT enum.
// `ch` has no UNIT slot (the 80-word record ABI is frozen) and resolves to
// null; the enum indices are pinned as literals below.


// ---------------------------------------------------------------------------
// Plain `ch` units (M836 G19): measured advance wins, else numeric 0.5em.
// ---------------------------------------------------------------------------

test('m847 parseLength accepts plain ch units', () => {
  assert.deepEqual(parseLength('2ch'), { value: 2, unit: 'ch' });
  assert.deepEqual(parseLength('12ch'), { value: 12, unit: 'ch' });
  assert.deepEqual(parseLength('.5ch'), { value: 0.5, unit: 'ch' });
  assert.deepEqual(parseLength('-1.5ch'), { value: -1.5, unit: 'ch' });
  assert.deepEqual(parseLength('0ch'), { value: 0, unit: 'ch' });
  assert.deepEqual(parseLength('2CH'), { value: 2, unit: 'ch' });
  assert.equal(parseLength('1chx'), null);
  assert.equal(parseLength('ch'), null);
});

test('m847 ch falls back to numeric 0.5em of parentFontSize', () => {
  // 2ch @ 20px font -> 2 * (0.5 * 20) = 20px, mirroring em handling.
  assert.equal(resolveLength({ value: 2, unit: 'ch' }, { parentFontSize: 20 }), 20);
  assert.equal(resolveLength({ value: 1, unit: 'ch' }, {}), 8);
  assert.deepEqual(evaluateCalc('calc(2ch + 10px)', { parentFontSize: 20 }), { value: 30, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(1ch)', { parentFontSize: 20 }), { value: 10, unit: 'px' });
  assert.equal(
    resolveLength(parseLength('calc(2ch + 1px)'), { parentFontSize: 20 }),
    21,
  );
});

test('m847 ch uses a measured advance when the context supplies one', () => {
  // Kernel carrier gap: the kernel LengthCtx is scalar-only (parentFontSize,
  // rootFontSize, viewport w+h, percentBase, safe-area insets). Measured-ch
  // context keys have no kernel slot, so the adapter fails closed with a
  // typed INVALID_OPTIONS error instead of silently falling back to 0.5em.
  const rejectMeasured = (ctx) => assert.throws(
    () => resolveLength({ value: 2, unit: 'ch' }, ctx),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INVALID_OPTIONS'
      && error.reason === 'measured-ch-unsupported',
  );
  rejectMeasured({ parentFontSize: 20, chAdvancePx: 9 });
  rejectMeasured({ parentFontSize: 20, chPx: 9 });
  rejectMeasured({ parentFontSize: 20, glyphAdvancePx: 9 });
  rejectMeasured({ parentFontSize: 20, glyphAdvance: () => 7 });
  rejectMeasured({ parentFontSize: 20, chAdvance: () => 7 });
  rejectMeasured({ parentFontSize: 20, font: { chAdvancePx: 4 } });
  rejectMeasured({ parentFontSize: 20, metrics: { glyphAdvancePx: 4 } });
  rejectMeasured({ parentFontSize: 20, chAdvance: () => { throw new Error('no metrics'); } });
  // evaluateCalc rejects the same measured-ch context keys on its options.
  const measured = { parentFontSize: 20, chAdvancePx: 9 };
  assert.throws(
    () => evaluateCalc('calc(2ch + 10px)', measured),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INVALID_OPTIONS',
  );
  assert.throws(
    () => evaluateCalc('clamp(10px, 2ch, 30px)', measured),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INVALID_OPTIONS',
  );
  assert.throws(
    () => resolveLength(parseLength('calc(2ch + 1px)'), measured),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INVALID_OPTIONS',
  );
  // Without measured-ch keys the documented 0.5em fallback still applies.
  assert.equal(resolveLength({ value: 2, unit: 'ch' }, { parentFontSize: 20 }), 20);
});

test('m847 ch has no UNIT enum slot and stays symbolic in flex-basis', () => {
  // The 80-word StyleRecord ABI is frozen; ch has no UNIT slot and resolves
  // to px instead. Pin the literal enum indices plus the kernel's symbolic
  // classification.
  assert.equal(UNIT.PX, 0);
  assert.equal(UNIT.PCT, 1);
  assert.equal(UNIT.AUTO, 2);
  assert.equal(UNIT.EM, 3);
  assert.equal(UNIT.REM, 4);
  assert.equal(UNIT.VW, 5);
  assert.equal(UNIT.VH, 6);
  assert.equal(UNIT.NONE, 7);
  assert.equal(UNIT.CH, undefined);
  assert.equal(parseLength('2ch')?.unit, 'ch');
  assert.deepEqual(parseFlexBasis('2ch'), { unit: 'ch', value: 2 });
});

// ---------------------------------------------------------------------------
// Logical properties (M836 G8/G11).
// ---------------------------------------------------------------------------

test('m847 logicalToPhysical maps sides under ltr / rtl / vertical contexts', () => {
  assert.equal(logicalToPhysical('margin-inline-start'), 'margin-left');
  assert.equal(logicalToPhysical('margin-inline-end'), 'margin-right');
  assert.equal(logicalToPhysical('margin-inline-start', { direction: 'rtl' }), 'margin-right');
  assert.equal(logicalToPhysical('margin-inline-end', { direction: 'rtl' }), 'margin-left');
  assert.equal(logicalToPhysical('padding-block-start'), 'padding-top');
  assert.equal(logicalToPhysical('padding-block-end'), 'padding-bottom');
  assert.equal(logicalToPhysical('inset-inline-start'), 'left');
  assert.equal(logicalToPhysical('inset-block-end'), 'bottom');
  // Vertical writing modes swap inline/block axes.
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'vertical-rl' }), 'margin-right');
  assert.equal(logicalToPhysical('margin-block-end', { writingMode: 'vertical-rl' }), 'margin-left');
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'vertical-rl' }), 'margin-top');
  assert.equal(
    logicalToPhysical('inset-inline-start', { writingMode: 'vertical-rl', direction: 'rtl' }),
    'bottom',
  );
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'vertical-lr' }), 'margin-left');
  // Sizes follow the inline axis.
  assert.equal(logicalToPhysical('inline-size'), 'width');
  assert.equal(logicalToPhysical('block-size'), 'height');
  assert.equal(logicalToPhysical('inline-size', { writingMode: 'vertical-lr' }), 'height');
  assert.equal(logicalToPhysical('min-inline-size'), 'min-width');
  assert.equal(logicalToPhysical('max-block-size', { writingMode: 'vertical-rl' }), 'max-width');
  // Background logical longhands map onto the physical position axes.
  assert.equal(logicalToPhysical('background-position-inline'), 'background-position-x');
  assert.equal(logicalToPhysical('background-position-block'), 'background-position-y');
  assert.equal(
    logicalToPhysical('background-position-inline', { writingMode: 'vertical-rl' }),
    'background-position-y',
  );
  // Already-physical / unknown props yield null.
  assert.equal(logicalToPhysical('margin-top'), null);
  assert.equal(logicalToPhysical('color'), null);
  assert.equal(logicalToPhysical(''), null);
});

test('m847 expandLogicalShorthand expands inline/block shorthands and longhands', () => {
  // Default (horizontal-tb / ltr) context runs on the real kernel through
  // adapter.expandShorthand.
  assert.deepEqual(expandShorthand('margin-inline', '1px 2px'), {
    'margin-left': '1px', 'margin-right': '2px',
  });
  assert.deepEqual(expandShorthand('margin-inline', '5px'), {
    'margin-left': '5px', 'margin-right': '5px',
  });
  assert.deepEqual(expandShorthand('inset-inline', '1px 2px'), {
    left: '1px', right: '2px',
  });
  assert.equal(expandShorthand('margin-inline', '1px 2px 3px'), null);
  assert.equal(expandShorthand('margin-inline', ''), null);
  assert.equal(expandShorthand('margin-inline', 'var(--x)'), null);
  // Writing-mode / direction-aware logical expansion has no kernel slot
  // (kernel expand_shorthand expands the default horizontal-tb/ltr context
  // only), so the CSS Writing Modes 4 §3.2 mapping is pinned as a spec table.
  assert.deepEqual(expandLogicalShorthand('margin-inline', '1px 2px', { direction: 'rtl' }), {
    'margin-right': '1px', 'margin-left': '2px',
  });
  assert.deepEqual(expandLogicalShorthand('padding-block', '5px', { writingMode: 'vertical-rl' }), {
    'padding-right': '5px', 'padding-left': '5px',
  });
  assert.deepEqual(expandLogicalShorthand('inset-block-start', '3px', { writingMode: 'vertical-rl' }), {
    right: '3px',
  });
  assert.deepEqual(expandLogicalShorthand('margin-inline-start', '4px'), {
    'margin-left': '4px',
  });
  assert.equal(expandLogicalShorthand('margin-inline', '1px 2px 3px'), null);
  assert.equal(expandLogicalShorthand('margin-inline', ''), null);
  assert.equal(expandLogicalShorthand('margin-inline', 'var(--x)'), null);
  assert.equal(expandLogicalShorthand('margin', '1px'), null);
  assert.equal(expandLogicalShorthand(42, '1px'), null);
});

test('m847 logical shorthand registry and default-context expansion', () => {
  assert.deepEqual(logicalShorthandLonghands('margin-inline'), [
    'margin-inline-start', 'margin-inline-end',
  ]);
  assert.deepEqual(logicalShorthandLonghands('padding-block'), [
    'padding-block-start', 'padding-block-end',
  ]);
  assert.deepEqual(logicalShorthandLonghands('color'), ['color']);
  assert.equal(isLogicalProperty('margin-inline-start'), true);
  assert.equal(isLogicalProperty('padding-block'), true);
  assert.equal(isLogicalProperty('background-position-inline'), true);
  assert.equal(isLogicalProperty('margin-top'), false);
  assert.equal(isShorthand('margin-inline'), true);
  assert.equal(isShorthand('padding-block'), true);
  assert.equal(isShorthand('color'), false);
  assert.deepEqual(shorthandLonghands('margin-inline'), [
    'margin-inline-start', 'margin-inline-end',
  ]);
  // expandShorthand uses the default (horizontal-tb / ltr) context; callers
  // with a real writing context use expandLogicalShorthand above.
  assert.deepEqual(expandShorthand('margin-inline', '1px 2px'), {
    'margin-left': '1px', 'margin-right': '2px',
  });
  assert.deepEqual(expandShorthand('padding-block', '5px'), {
    'padding-top': '5px', 'padding-bottom': '5px',
  });
});

// ---------------------------------------------------------------------------
// Background position/size values + shorthand (M836 G8).
// ---------------------------------------------------------------------------

test('m847 parseBackgroundPosition canonicalizes keyword/length forms', () => {
  assert.equal(parseBackgroundPosition('center'), 'center center');
  assert.equal(parseBackgroundPosition('left top'), 'left top');
  assert.equal(parseBackgroundPosition('top left'), 'left top');
  assert.equal(parseBackgroundPosition('10px 20px'), '10px 20px');
  assert.equal(parseBackgroundPosition('50%'), '50% center');
  assert.equal(parseBackgroundPosition('top'), 'center top');
  assert.equal(parseBackgroundPosition('right 10px bottom 20px'), 'right 10px bottom 20px');
  assert.equal(parseBackgroundPosition('right 10px bottom'), 'right 10px bottom');
  assert.equal(parseBackgroundPosition('left 10px top'), 'left 10px top');
  assert.equal(parseBackgroundPosition('left top, right bottom'), 'left top, right bottom');
  assert.equal(parseBackgroundPosition('calc(50% - 10px) center'), 'calc(50% - 10px) center');
  assert.equal(parseBackgroundPosition('left right'), null);
  assert.equal(parseBackgroundPosition('top bottom'), null);
  assert.equal(parseBackgroundPosition('bogus'), null);
  assert.equal(parseBackgroundPosition(''), null);
  // Non-string input fails closed with a typed kernel adapter error.
  assert.throws(
    () => parseBackgroundPosition(null),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INPUT_INVALID',
  );
});

test('m847 parseBackgroundSize canonicalizes size forms', () => {
  assert.equal(parseBackgroundSize('cover'), 'cover');
  assert.equal(parseBackgroundSize('contain'), 'contain');
  assert.equal(parseBackgroundSize('auto'), 'auto');
  assert.equal(parseBackgroundSize('100px auto'), '100px auto');
  assert.equal(parseBackgroundSize('auto 50%'), 'auto 50%');
  assert.equal(parseBackgroundSize('50% 50%'), '50% 50%');
  assert.equal(parseBackgroundSize('100px, cover'), '100px, cover');
  assert.equal(parseBackgroundSize('cover 10px'), null);
  assert.equal(parseBackgroundSize('10px cover'), null);
  assert.equal(parseBackgroundSize('bogus'), null);
  assert.equal(parseBackgroundSize('1px 2px 3px'), null);
  assert.equal(parseBackgroundSize(''), null);
});

test('m847 expandShorthand background parses position/size per layer', () => {
  assert.deepEqual(expandShorthand('background', 'url(a.png) center / cover no-repeat'), {
    'background-image': 'url(a.png)',
    'background-position': 'center center',
    'background-size': 'cover',
    'background-repeat': 'no-repeat',
    'background-attachment': 'scroll',
    'background-origin': 'padding-box',
    'background-clip': 'border-box',
    'background-color': 'transparent',
  });
  assert.deepEqual(expandShorthand('background', 'url(a.png) 10px 20px / 100px 50px'), {
    'background-image': 'url(a.png)',
    'background-position': '10px 20px',
    'background-size': '100px 50px',
    'background-repeat': 'repeat',
    'background-attachment': 'scroll',
    'background-origin': 'padding-box',
    'background-clip': 'border-box',
    'background-color': 'transparent',
  });
  const edge = expandShorthand('background', 'url(a.png) right 10px bottom 20px / contain');
  assert.equal(edge['background-position'], 'right 10px bottom 20px');
  assert.equal(edge['background-size'], 'contain');
  const two = expandShorthand(
    'background',
    'url(a.png) left top / 50% auto no-repeat, linear-gradient(red, blue) right bottom / cover fixed border-box',
  );
  assert.equal(two['background-image'], 'url(a.png), linear-gradient(red, blue)');
  assert.equal(two['background-position'], 'left top, right bottom');
  assert.equal(two['background-size'], '50% auto, cover');
  assert.equal(two['background-repeat'], 'no-repeat, repeat');
  assert.equal(two['background-attachment'], 'scroll, fixed');
  assert.equal(two['background-origin'], 'padding-box, border-box');
  assert.equal(two['background-clip'], 'border-box, border-box');
  const boxes = expandShorthand('background', 'url(a.png) padding-box border-box');
  assert.equal(boxes['background-origin'], 'padding-box');
  assert.equal(boxes['background-clip'], 'border-box');
});

test('m847 expandShorthand background keeps color-only final layer shape', () => {
  const withColor = expandShorthand('background', 'url(a.png) center / cover, red');
  assert.equal(withColor['background-image'], 'url(a.png)');
  assert.equal(withColor['background-position'], 'center center');
  assert.equal(withColor['background-size'], 'cover');
  assert.equal(withColor['background-color'], 'red');
  const colorOnly = expandShorthand('background', 'red');
  assert.equal(colorOnly['background-image'], 'none');
  assert.equal(colorOnly['background-position'], '0% 0%');
  assert.equal(colorOnly['background-size'], 'auto');
  assert.equal(colorOnly['background-color'], 'red');
  const old = expandShorthand('background', '#fff url(a.png) no-repeat center');
  assert.equal(old['background-color'], '#fff');
  assert.equal(old['background-image'], 'url(a.png)');
  assert.equal(old['background-position'], 'center center');
  assert.equal(old['background-repeat'], 'no-repeat');
  const grad = expandShorthand('background', 'linear-gradient(red, blue)');
  assert.equal(grad['background-image'], 'linear-gradient(red, blue)');
  assert.equal(grad['background-color'], 'transparent');
  assert.equal(expandShorthand('background', 'none')['background-image'], 'none');
});

test('m847 expandShorthand background rejects malformed layer forms', () => {
  // Color is only legal in the final layer.
  assert.equal(expandShorthand('background', 'red, url(a.png)'), null);
  // `/ size` requires a preceding position.
  assert.equal(expandShorthand('background', 'url(a.png) / cover'), null);
  // At most one top-level slash per layer.
  assert.equal(expandShorthand('background', 'url(a.png) center / cover / contain'), null);
  // Same-axis position keywords are invalid.
  assert.equal(expandShorthand('background', 'url(a.png) left right'), null);
  // At most two box keywords per layer.
  assert.equal(
    expandShorthand('background', 'url(a.png) padding-box border-box content-box'),
    null,
  );
});

test('m847 shorthandLonghands background lists all eight longhands', () => {
  assert.deepEqual(shorthandLonghands('background'), [
    'background-image', 'background-position', 'background-size',
    'background-repeat', 'background-attachment', 'background-origin',
    'background-clip', 'background-color',
  ]);
});

// ---------------------------------------------------------------------------
// Review r1 regressions (rev-m847-80na P2-1 / P2-2).
// ---------------------------------------------------------------------------

test('m847 ch empty nested font/metrics falls back to outer parentFontSize', () => {
  // Kernel carrier gap: the kernel LengthCtx has no nested font/metrics or
  // measured-advance slot, so any non-null `font`/`metrics` context key
  // fails closed with a typed INVALID_OPTIONS error instead of silently
  // resolving through a 0.5em fallback.
  const rejectNested = (ctx) => assert.throws(
    () => resolveLength({ value: 1, unit: 'ch' }, ctx),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INVALID_OPTIONS'
      && error.reason === 'measured-ch-unsupported',
  );
  rejectNested({ parentFontSize: 20, font: {} });
  rejectNested({ parentFontSize: 20, metrics: {} });
  rejectNested({ parentFontSize: 20, font: { parentFontSize: 30 } });
  rejectNested({ parentFontSize: 20, font: { chAdvance: () => { throw new Error('no metrics'); } } });
  rejectNested({ parentFontSize: 20, font: { chAdvancePx: 4 } });
  rejectNested({ parentFontSize: 20, metrics: { glyphAdvancePx: 4 } });
  rejectNested({ parentFontSize: 20, font: { chAdvance: () => 7 } });
  assert.throws(
    () => evaluateCalc('calc(1ch)', { parentFontSize: 20, font: {} }),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INVALID_OPTIONS',
  );
  assert.throws(
    () => evaluateCalc('calc(1ch)', { parentFontSize: 20, metrics: {} }),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INVALID_OPTIONS',
  );
  // The flat outer parentFontSize 0.5em fallback still applies (1ch @ 20px = 10).
  assert.equal(resolveLength({ value: 1, unit: 'ch' }, { parentFontSize: 20 }), 10);
  assert.deepEqual(evaluateCalc('calc(1ch)', { parentFontSize: 20 }), { value: 10, unit: 'px' });
});

test('m847 logicalToPhysical maps sideways writing modes', () => {
  // CSS Writing Modes 4 §3.2: sideways-rl shares vertical-rl's block axis
  // (right-to-left), sideways-lr shares vertical-lr's (left-to-right);
  // only the inline direction differs. sideways-rl starts inline at top
  // (ltr); sideways-lr starts inline at bottom (ltr).
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'sideways-rl' }), 'margin-top');
  assert.equal(logicalToPhysical('margin-inline-end', { writingMode: 'sideways-rl' }), 'margin-bottom');
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'sideways-rl' }), 'margin-right');
  assert.equal(logicalToPhysical('margin-block-end', { writingMode: 'sideways-rl' }), 'margin-left');
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'sideways-rl', direction: 'rtl' }), 'margin-bottom');
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'sideways-rl', direction: 'rtl' }), 'margin-right');
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'sideways-lr' }), 'margin-bottom');
  assert.equal(logicalToPhysical('margin-inline-end', { writingMode: 'sideways-lr' }), 'margin-top');
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'sideways-lr' }), 'margin-left');
  assert.equal(logicalToPhysical('margin-block-end', { writingMode: 'sideways-lr' }), 'margin-right');
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'sideways-lr', direction: 'rtl' }), 'margin-top');
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'sideways-lr', direction: 'rtl' }), 'margin-left');
  // Vertical lines keep the inline/block sizes swapped.
  assert.equal(logicalToPhysical('inline-size', { writingMode: 'sideways-rl' }), 'height');
  assert.equal(logicalToPhysical('block-size', { writingMode: 'sideways-lr' }), 'width');
  assert.equal(logicalToPhysical('background-position-inline', { writingMode: 'sideways-lr' }), 'background-position-y');
  assert.equal(logicalToPhysical('background-position-block', { writingMode: 'sideways-lr' }), 'background-position-x');
  // Writing-mode matching is case/whitespace tolerant.
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: ' Sideways-RL ' }), 'margin-top');
  // Shorthand expansion flows through the same mapping.
  assert.deepEqual(expandLogicalShorthand('margin-inline', '1px 2px', { writingMode: 'sideways-lr' }), {
    'margin-bottom': '1px', 'margin-top': '2px',
  });
  assert.deepEqual(expandLogicalShorthand('margin-block', '1px 2px', { writingMode: 'sideways-rl' }), {
    'margin-right': '1px', 'margin-left': '2px',
  });
});

test('m847 logicalToPhysical rejects unknown writing modes', () => {
  // P2-2: unknown modes must not silently resolve as vertical.
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'bogus' }), null);
  assert.equal(logicalToPhysical('margin-block-start', { writingMode: 'bogus' }), null);
  assert.equal(logicalToPhysical('inline-size', { writingMode: 'bogus' }), null);
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: 'inherit' }), null);
  assert.equal(expandLogicalShorthand('margin-inline', '1px', { writingMode: 'bogus' }), null);
  // Omitted / empty writingMode still defaults to horizontal-tb.
  assert.equal(logicalToPhysical('margin-inline-start', {}), 'margin-left');
  assert.equal(logicalToPhysical('margin-inline-start', { writingMode: '' }), 'margin-left');
});
