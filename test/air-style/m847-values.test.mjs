import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createValueCoreAdapter, ValueCoreAdapterError } from '../../src/air-style/value-core-adapter.mjs';
import { isShorthand, shorthandLonghands } from '../../src/air-contracts/side-records.mjs';
import { UNIT } from '../../src/air-contracts/style-contract.mjs';

// ADR-030/033: the JS duplicate value parser is retired; every value
// evaluation below runs on the real Rust kernel through value-core-adapter
// (committed dist unified core).
const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const evaluateCalc = (text, ctx) => VALUE_CORE_ADAPTER.evaluateCalc(text, ctx);
const expandShorthand = (prop, value, options) => VALUE_CORE_ADAPTER.expandShorthand(prop, value, options);
const parseBackgroundPosition = (text) => VALUE_CORE_ADAPTER.parseBackgroundPosition(text);
const parseBackgroundSize = (text) => VALUE_CORE_ADAPTER.parseBackgroundSize(text);
const parseFlexBasis = (text) => VALUE_CORE_ADAPTER.parseFlexBasis(text);
const parseLength = (text) => VALUE_CORE_ADAPTER.parseLength(text);
const resolveLength = (len, ctx) => VALUE_CORE_ADAPTER.resolveLength(len, ctx);

// Kernel carrier gaps surfaced by the VALT7 migration and re-audited against
// the live dist core (see finding
// 20270101-wk-valt-182-52103-improve-value-kernel-gaps-writing-mode-aware-logical-mapping-measure.md).
// `air_style_value_expand_shorthand(ptr, len)` takes only the prop/value blob
// (no writingMode/direction argument) and maps only the default
// horizontal-tb/ltr context; `air_style_value_resolve_length` /
// `air_style_value_evaluate_calc` carry no measured-ch advance field. The CSS
// Writing Modes 4 §3.2 and measured-ch spec expectations below stay pinned as
// TODO assertions against the real adapter and turn green once the kernel
// exports land.
const TODO_LOGICAL = 'air_style_value_expand_shorthand ABI takes only prop/value (no writingMode/direction arg); kernel maps only the default horizontal-tb/ltr context — see finding 20270101-wk-valt-182-52103-improve-value-kernel-gaps-writing-mode-aware-logical-mapping-measure.md';
const TODO_MEASURED_CH = 'air_style_value_resolve_length / evaluate_calc ABI carry no measured-ch advance field; adapter fails closed VALUE_CORE_ADAPTER_INVALID_OPTIONS (measured-ch-unsupported) — see finding 20270101-wk-valt-182-52103-improve-value-kernel-gaps-writing-mode-aware-logical-mapping-measure.md';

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

test('m847 ch measured-advance context fails closed INVALID_OPTIONS and keeps flat 0.5em fallback', () => {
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

test('m847 ch measured advance resolves via spec table (18/28/12/19)', { todo: TODO_MEASURED_CH }, () => {
  const measured = { parentFontSize: 20, chAdvancePx: 9 };
  assert.equal(resolveLength({ value: 2, unit: 'ch' }, measured), 18);
  assert.deepEqual(evaluateCalc('calc(2ch + 10px)', measured), { value: 28, unit: 'px' });
  assert.deepEqual(evaluateCalc('clamp(10px, 2ch, 30px)', measured), { value: 18, unit: 'px' });
  assert.equal(resolveLength(parseLength('calc(2ch + 1px)'), measured), 19);
  // Alternate spellings and callback / nested forms resolve the same way.
  assert.equal(resolveLength({ value: 2, unit: 'ch' }, { parentFontSize: 20, chPx: 9 }), 18);
  assert.equal(resolveLength({ value: 2, unit: 'ch' }, { parentFontSize: 20, glyphAdvancePx: 9 }), 18);
  assert.equal(resolveLength({ value: 1, unit: 'ch' }, { parentFontSize: 20, glyphAdvance: () => 7 }), 7);
  assert.equal(resolveLength({ value: 1, unit: 'ch' }, { parentFontSize: 20, chAdvance: () => 7 }), 7);
  assert.equal(resolveLength({ value: 3, unit: 'ch' }, { parentFontSize: 20, font: { chAdvancePx: 4 } }), 12);
  assert.equal(resolveLength({ value: 3, unit: 'ch' }, { parentFontSize: 20, metrics: { glyphAdvancePx: 4 } }), 12);
  // A throwing callback falls back instead of propagating.
  assert.equal(
    resolveLength(
      { value: 1, unit: 'ch' },
      { parentFontSize: 20, chAdvance: () => { throw new Error('no metrics'); } },
    ),
    10,
  );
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

test('m847 logical shorthand default context expands on the kernel adapter', () => {
  assert.deepEqual(expandShorthand('margin-inline', '1px 2px'), {
    'margin-left': '1px', 'margin-right': '2px',
  });
  assert.deepEqual(expandShorthand('margin-inline', '5px'), {
    'margin-left': '5px', 'margin-right': '5px',
  });
  assert.deepEqual(expandShorthand('margin-block', '1px 2px'), {
    'margin-top': '1px', 'margin-bottom': '2px',
  });
  assert.deepEqual(expandShorthand('padding-inline', '3px 4px'), {
    'padding-left': '3px', 'padding-right': '4px',
  });
  assert.deepEqual(expandShorthand('padding-block', '5px'), {
    'padding-top': '5px', 'padding-bottom': '5px',
  });
  assert.deepEqual(expandShorthand('inset-inline', '1px 2px'), {
    left: '1px', right: '2px',
  });
  assert.deepEqual(expandShorthand('inset-block', '1px 2px'), {
    top: '1px', bottom: '2px',
  });
  assert.equal(expandShorthand('margin-inline', '1px 2px 3px'), null);
  assert.equal(expandShorthand('margin-inline', ''), null);
  assert.equal(expandShorthand('margin-inline', 'var(--x)'), null);
  // Logical longhands/sizes have no kernel expansion slot: the kernel
  // expand_shorthand match routes only the six logical shorthands.
  assert.equal(expandShorthand('margin-inline-start', '4px'), null);
  assert.equal(expandShorthand('inline-size', '10px'), null);
  assert.equal(expandShorthand('background-position-inline', '10px'), null);
  // Non-string prop fails closed with a typed adapter error.
  assert.throws(
    () => expandShorthand(42, '1px'),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INPUT_INVALID',
  );
});

// CSS Writing Modes 4 §3.2 spec table for writing-mode / direction-aware
// logical mapping. adapter.expandShorthand forwards no writingMode/direction
// to air_style_value_expand_shorthand, so these expectations run as TODOs
// against the real adapter.
const LOGICAL_SHORTHAND_SPEC = [
  ['margin-inline', '1px 2px', { direction: 'rtl' }, { 'margin-right': '1px', 'margin-left': '2px' }],
  ['padding-block', '5px', { writingMode: 'vertical-rl' }, { 'padding-right': '5px', 'padding-left': '5px' }],
  ['margin-inline', '1px 2px', { writingMode: 'vertical-rl' }, { 'margin-top': '1px', 'margin-bottom': '2px' }],
  ['margin-block', '1px 2px', { writingMode: 'vertical-rl' }, { 'margin-right': '1px', 'margin-left': '2px' }],
  ['margin-block', '1px 2px', { writingMode: 'vertical-lr' }, { 'margin-left': '1px', 'margin-right': '2px' }],
  ['margin-inline', '1px 2px', { writingMode: 'vertical-rl', direction: 'rtl' }, { 'margin-bottom': '1px', 'margin-top': '2px' }],
  ['inset-inline', '1px 2px', { writingMode: 'vertical-rl', direction: 'rtl' }, { bottom: '1px', top: '2px' }],
  ['margin-inline', '1px 2px', { writingMode: 'sideways-rl' }, { 'margin-top': '1px', 'margin-bottom': '2px' }],
  ['margin-block', '1px 2px', { writingMode: 'sideways-rl' }, { 'margin-right': '1px', 'margin-left': '2px' }],
  ['margin-inline', '1px 2px', { writingMode: 'sideways-rl', direction: 'rtl' }, { 'margin-bottom': '1px', 'margin-top': '2px' }],
  ['margin-inline', '1px 2px', { writingMode: 'sideways-lr' }, { 'margin-bottom': '1px', 'margin-top': '2px' }],
  ['margin-block', '1px 2px', { writingMode: 'sideways-lr' }, { 'margin-left': '1px', 'margin-right': '2px' }],
  ['margin-inline', '1px 2px', { writingMode: 'sideways-lr', direction: 'rtl' }, { 'margin-top': '1px', 'margin-bottom': '2px' }],
  ['margin-inline', '1px 2px', { writingMode: ' Sideways-RL ' }, { 'margin-top': '1px', 'margin-bottom': '2px' }],
];

const LOGICAL_LONGHAND_SPEC = [
  ['margin-inline-start', '4px', {}, { 'margin-left': '4px' }],
  ['inset-block-start', '3px', { writingMode: 'vertical-rl' }, { right: '3px' }],
  ['inline-size', '10px', {}, { width: '10px' }],
  ['inline-size', '10px', { writingMode: 'vertical-lr' }, { height: '10px' }],
  ['block-size', '10px', {}, { height: '10px' }],
  ['inline-size', '10px', { writingMode: 'sideways-rl' }, { height: '10px' }],
  ['block-size', '10px', { writingMode: 'sideways-lr' }, { width: '10px' }],
  ['min-inline-size', '10px', {}, { 'min-width': '10px' }],
  ['max-block-size', '10px', { writingMode: 'vertical-rl' }, { 'max-width': '10px' }],
  ['background-position-inline', '10px', {}, { 'background-position-x': '10px' }],
  ['background-position-block', '10px', {}, { 'background-position-y': '10px' }],
  ['background-position-inline', '10px', { writingMode: 'vertical-rl' }, { 'background-position-y': '10px' }],
  ['background-position-block', '10px', { writingMode: 'sideways-lr' }, { 'background-position-x': '10px' }],
];

test('m847 logical shorthand expansion honors direction/writing-mode context (spec table)', { todo: TODO_LOGICAL }, () => {
  for (const [prop, value, ctx, expected] of LOGICAL_SHORTHAND_SPEC) {
    assert.deepEqual(
      expandShorthand(prop, value, ctx),
      expected,
      `${prop} ${value} ${JSON.stringify(ctx)}`,
    );
  }
});

test('m847 logical longhand and size mapping under writing modes (spec table)', { todo: TODO_LOGICAL }, () => {
  for (const [prop, value, ctx, expected] of LOGICAL_LONGHAND_SPEC) {
    assert.deepEqual(
      expandShorthand(prop, value, ctx),
      expected,
      `${prop} ${JSON.stringify(ctx)}`,
    );
  }
});

test('m847 logical mapping rejects unknown writing modes (spec table)', { todo: TODO_LOGICAL }, () => {
  assert.equal(expandShorthand('margin-inline', '1px', { writingMode: 'bogus' }), null);
  assert.equal(expandShorthand('margin-inline', '1px', { writingMode: 'inherit' }), null);
});

test('m847 logical shorthand registry and default-context expansion', () => {
  assert.deepEqual(shorthandLonghands('margin-inline'), [
    'margin-inline-start', 'margin-inline-end',
  ]);
  assert.deepEqual(shorthandLonghands('padding-block'), [
    'padding-block-start', 'padding-block-end',
  ]);
  assert.deepEqual(shorthandLonghands('color'), ['color']);
  assert.equal(isShorthand('margin-inline'), true);
  assert.equal(isShorthand('padding-block'), true);
  assert.equal(isShorthand('color'), false);
  assert.deepEqual(shorthandLonghands('margin-inline'), [
    'margin-inline-start', 'margin-inline-end',
  ]);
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

test('m847 ch empty nested font/metrics fails closed INVALID_OPTIONS and keeps outer 0.5em fallback', () => {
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

test('m847 logical mapping sideways writing-mode spec table', { todo: TODO_LOGICAL }, () => {
  // CSS Writing Modes 4 §3.2: sideways-rl shares vertical-rl's block axis
  // (right-to-left), sideways-lr shares vertical-lr's (left-to-right);
  // only the inline direction differs. sideways-rl starts inline at top
  // (ltr); sideways-lr starts inline at bottom (ltr).
  assert.deepEqual(expandShorthand('margin-inline', '1px 2px', { writingMode: 'sideways-lr' }), {
    'margin-bottom': '1px', 'margin-top': '2px',
  });
  assert.deepEqual(expandShorthand('margin-block', '1px 2px', { writingMode: 'sideways-rl' }), {
    'margin-right': '1px', 'margin-left': '2px',
  });
  assert.deepEqual(expandShorthand('margin-inline', '1px 2px', { writingMode: 'sideways-rl', direction: 'rtl' }), {
    'margin-bottom': '1px', 'margin-top': '2px',
  });
  assert.deepEqual(expandShorthand('margin-block', '1px 2px', { writingMode: 'sideways-lr', direction: 'rtl' }), {
    'margin-left': '1px', 'margin-right': '2px',
  });
  assert.deepEqual(expandShorthand('inset-block', '1px 2px', { writingMode: 'sideways-lr' }), {
    left: '1px', right: '2px',
  });
  assert.deepEqual(expandShorthand('inline-size', '10px', { writingMode: 'sideways-rl' }), {
    height: '10px',
  });
  assert.deepEqual(expandShorthand('block-size', '10px', { writingMode: 'sideways-lr' }), {
    width: '10px',
  });
});
