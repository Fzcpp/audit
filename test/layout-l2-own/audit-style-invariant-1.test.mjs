import test from 'node:test';
import assert from 'node:assert/strict';

import {
  expandStyleShorthands,
  formatStyleValue,
  isLayoutStyleProp,
  mergeOwnKernelStyle,
  normalizeCssPropName,
  normalizeOwnKernelStyle,
  styleContentKeyOf,
  textBundleContentKeyOf,
} from '../../src/layout-l2-own/style.mjs';

function assertStyleError(fn, code, label, path) {
  assert.throws(fn, (err) => {
    assert.equal(err.name, 'Lk2EncodeError', `${label}: error name`);
    assert.equal(err.code, code, `${label}: error code`);
    assert.ok(typeof err.message === 'string' && err.message.length > 0, `${label}: error message`);
    if (path !== undefined) assert.equal(err.path, path, `${label}: error path`);
    return true;
  }, `${label}: must throw`);
}

function styleWithThrowingGetter(key) {
  return Object.defineProperty({}, key, {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
}

test('M1205 invariant: numeric unitless style values never gain a px suffix (fontWeight/grid lines/order)', () => {
  assert.equal(formatStyleValue('fontWeight', 700), '700', 'numeric fontWeight stays unitless');
  assert.equal(formatStyleValue('gridColumnStart', 2), '2', 'numeric gridColumnStart stays unitless');
  assert.equal(formatStyleValue('gridRowEnd', 3), '3', 'numeric gridRowEnd stays unitless');
  assert.deepEqual(
    normalizeOwnKernelStyle({ fontWeight: 700, display: 'block' }),
    { display: 'block', fontWeight: '700' },
    'normalizeOwnKernelStyle keeps numeric fontWeight unitless',
  );
  // Controls: length keys still gain px and string unitless values pass through.
  assert.equal(formatStyleValue('fontSize', 14), '14px', 'length number control still gains px');
  assert.equal(formatStyleValue('fontWeight', '700'), '700', 'string fontWeight control unchanged');
  // Documented unknown-key rule: bare digits (unknown keys are dropped by
  // normalizeStyle, so no px is promised for keys outside the field set).
  assert.equal(formatStyleValue('someUnknownKey', 5), '5', 'unknown-key numbers stay bare (documented on formatStyleValue)');
});

test('M1205 invariant: paddingBlock/marginBlock expand only the block axis (pair, not four-sided box)', () => {
  assert.deepEqual(
    expandStyleShorthands({ paddingBlock: '4px 6px' }),
    { paddingTop: '4px', paddingBottom: '6px' },
    'paddingBlock sets top/bottom only',
  );
  assert.deepEqual(
    expandStyleShorthands({ marginBlock: '4px 6px' }),
    { marginTop: '4px', marginBottom: '6px' },
    'marginBlock sets top/bottom only',
  );
  assert.deepEqual(
    expandStyleShorthands({ paddingBlock: '4px' }),
    { paddingTop: '4px', paddingBottom: '4px' },
    'single paddingBlock value mirrors to both block edges',
  );
  // Inline controls keep their existing pair behavior.
  assert.deepEqual(
    expandStyleShorthands({ paddingInline: '4px 6px' }),
    { paddingLeft: '4px', paddingRight: '6px' },
    'paddingInline control still sets left/right only',
  );
  assert.deepEqual(
    mergeOwnKernelStyle(
      { paddingTop: '1px', paddingBottom: '2px', paddingLeft: '9px', paddingRight: '8px' },
      { paddingBlock: '5px' },
    ),
    { paddingBottom: '5px', paddingLeft: '9px', paddingRight: '8px', paddingTop: '5px' },
    'merging paddingBlock preserves the inline axis',
  );
});

test('M1205 invariant: a null shorthand deletes its longhands instead of emitting the string "null"', () => {
  assert.deepEqual(
    normalizeOwnKernelStyle({ padding: null }),
    { paddingBottom: null, paddingLeft: null, paddingRight: null, paddingTop: null },
    'padding null normalizes to null longhands, never "null" strings',
  );
  assert.deepEqual(
    normalizeOwnKernelStyle({ gap: null }),
    { columnGap: null, rowGap: null },
    'gap null normalizes to null gaps',
  );
  assert.deepEqual(
    normalizeOwnKernelStyle({ flex: null }),
    { flexBasis: null, flexGrow: null, flexShrink: null },
    'flex null normalizes to null flex longhands',
  );
  assert.deepEqual(
    mergeOwnKernelStyle({ paddingTop: '1px', width: '5px' }, { padding: null }),
    { width: '5px' },
    'merged padding null removes the padding family and keeps other keys',
  );
  assert.deepEqual(
    mergeOwnKernelStyle({ flexGrow: '1', flexShrink: '1', flexBasis: '10px', width: '5px' }, { flex: null }),
    { width: '5px' },
    'merged flex null removes the flex family',
  );
  // Longhand null control: normalizeStyle keeps an explicit null.
  assert.deepEqual(normalizeOwnKernelStyle({ width: null }), { width: null }, 'longhand null control preserved');
});

test('M1205 invariant: numeric shorthand values format like numeric longhands (px suffix, not bare digits)', () => {
  assert.deepEqual(
    normalizeOwnKernelStyle({ padding: 8 }),
    { paddingBottom: '8px', paddingLeft: '8px', paddingRight: '8px', paddingTop: '8px' },
    'numeric padding gains px on every edge',
  );
  assert.deepEqual(
    normalizeOwnKernelStyle({ gap: 8 }),
    { columnGap: '8px', rowGap: '8px' },
    'numeric gap gains px',
  );
  assert.deepEqual(
    normalizeOwnKernelStyle({ inset: 8 }),
    { bottom: '8px', left: '8px', right: '8px', top: '8px' },
    'numeric inset gains px',
  );
  assert.deepEqual(
    normalizeOwnKernelStyle({ borderWidth: 2 }),
    { borderBottomWidth: '2px', borderLeftWidth: '2px', borderRightWidth: '2px', borderTopWidth: '2px' },
    'numeric borderWidth gains px',
  );
  assert.deepEqual(
    normalizeOwnKernelStyle({ padding: 0 }),
    { paddingBottom: '0px', paddingLeft: '0px', paddingRight: '0px', paddingTop: '0px' },
    'numeric zero padding formats as 0px like the numeric longhand',
  );
});

test('M1205 invariant: empty-string shorthands expand to nothing (no invented 0px pair)', () => {
  assert.deepEqual(expandStyleShorthands({ gap: '' }), {}, 'empty gap expands to nothing');
  assert.deepEqual(expandStyleShorthands({ paddingInline: '' }), {}, 'empty paddingInline expands to nothing');
  assert.deepEqual(expandStyleShorthands({ padding: '' }), {}, 'empty padding control still expands to nothing');
  assert.deepEqual(expandStyleShorthands({ gap: '   ' }), {}, 'blank gap expands to nothing');
});

test('M1205 invariant: hostile style inputs fail with Lk2EncodeError codes, never bare TypeError/Error or garbage strings', () => {
  assertStyleError(
    () => normalizeOwnKernelStyle(styleWithThrowingGetter('width')),
    'INVALID_TYPE',
    'throwing width getter',
  );
  assertStyleError(
    () => normalizeOwnKernelStyle({ width: {} }),
    'INVALID_STYLE_VALUE',
    'object width value',
  );
  assertStyleError(
    () => normalizeOwnKernelStyle({ width: 10n }),
    'INVALID_STYLE_VALUE',
    'bigint width value',
  );
  assertStyleError(
    () => expandStyleShorthands({ padding: ['1px', '2px'] }),
    'INVALID_STYLE_VALUE',
    'array padding shorthand',
  );
  assertStyleError(
    () => expandStyleShorthands({ padding: true }),
    'INVALID_STYLE_VALUE',
    'boolean padding shorthand',
  );
  assertStyleError(
    () => mergeOwnKernelStyle({ width: '1px' }, styleWithThrowingGetter('width')),
    'INVALID_TYPE',
    'throwing patch getter in merge',
  );
  assertStyleError(
    () => styleContentKeyOf([1, 2]),
    'INVALID_TYPE',
    'array styleContentKeyOf input',
  );
  // Controls: ordinary values still normalize.
  assert.deepEqual(normalizeOwnKernelStyle({ width: '10px' }), { width: '10px' }, 'valid width control');
});

test('M1205 invariant: invalid flex shorthand grow/shrink tokens reject instead of emitting garbage numbers', () => {
  assertStyleError(
    () => normalizeOwnKernelStyle({ flex: 'abc def' }),
    'INVALID_STYLE_VALUE',
    'non-numeric flex-grow token',
  );
  assertStyleError(
    () => normalizeOwnKernelStyle({ flex: 'auto auto' }),
    'INVALID_STYLE_VALUE',
    'keyword flex-grow in two-token form',
  );
  assertStyleError(
    () => normalizeOwnKernelStyle({ flex: '1,2 100px' }),
    'INVALID_STYLE_VALUE',
    'comma flex-grow token',
  );
  assertStyleError(
    () => normalizeOwnKernelStyle({ flex: '1 none' }),
    'INVALID_STYLE_VALUE',
    'flex none as two-token basis',
  );
  assertStyleError(
    () => normalizeOwnKernelStyle({ flex: '1 initial' }),
    'INVALID_STYLE_VALUE',
    'flex initial as two-token basis',
  );
  // Valid controls from the CSS flex grammar keep working.
  assert.deepEqual(normalizeOwnKernelStyle({ flex: 'none' }), { flexBasis: 'auto', flexGrow: '0', flexShrink: '0' }, 'flex none control');
  assert.deepEqual(normalizeOwnKernelStyle({ flex: '1' }), { flexBasis: '0%', flexGrow: '1', flexShrink: '1' }, 'flex <number> control');
  assert.deepEqual(normalizeOwnKernelStyle({ flex: '1 100px' }), { flexBasis: '100px', flexGrow: '1', flexShrink: '1' }, 'flex <grow> <basis> control');
  assert.deepEqual(normalizeOwnKernelStyle({ flex: '1 auto' }), { flexBasis: 'auto', flexGrow: '1', flexShrink: '1' }, 'flex <grow> <basis:auto> control');
  assert.deepEqual(normalizeOwnKernelStyle({ flex: '1 2 150px' }), { flexBasis: '150px', flexGrow: '1', flexShrink: '2' }, 'flex three-token control');
});

test('M1205 invariant: rootPx resolution tolerates null options/rootPx and rejects non-positive or non-finite roots', () => {
  assert.deepEqual(
    normalizeOwnKernelStyle({ width: '1rem' }, null),
    { width: '16px' },
    'null options fall back to the default 16px root',
  );
  assert.deepEqual(
    normalizeOwnKernelStyle({ width: '1rem' }, { rootPx: null }),
    { width: '16px' },
    'null rootPx falls back to the default 16px root',
  );
  assert.deepEqual(
    expandStyleShorthands({ width: '1rem' }, null),
    { width: '16px' },
    'null positional rootPx falls back to the default',
  );
  assertStyleError(
    () => normalizeOwnKernelStyle({ width: '1rem' }, { rootPx: NaN }),
    'OUT_OF_RANGE',
    'NaN rootPx',
  );
  assertStyleError(
    () => normalizeOwnKernelStyle({ width: '1rem' }, { rootPx: 0 }),
    'OUT_OF_RANGE',
    'zero rootPx',
  );
  assertStyleError(
    () => expandStyleShorthands({ width: '1rem' }, -16),
    'OUT_OF_RANGE',
    'negative positional rootPx',
  );
  assertStyleError(
    () => normalizeOwnKernelStyle({ width: '1rem' }, styleWithThrowingGetter('rootPx')),
    'INVALID_TYPE',
    'throwing rootPx getter',
    'options.rootPx',
  );
  assertStyleError(
    () => normalizeOwnKernelStyle({ width: '1rem' }, { rootPx: '16' }),
    'INVALID_TYPE',
    'string rootPx inside options is a type error',
    'options.rootPx',
  );
  assertStyleError(
    () => formatStyleValue('fontSize', '1.5rem', '16'),
    'INVALID_TYPE',
    'string positional rootPx is a type error',
    'rootPx',
  );
  assertStyleError(
    () => normalizeOwnKernelStyle({ width: '1rem' }, 42),
    'INVALID_TYPE',
    'non-object options reject instead of silently falling back',
    'options',
  );
  assertStyleError(
    () => normalizeOwnKernelStyle({ width: '1rem' }, 'str'),
    'INVALID_TYPE',
    'string options reject instead of silently falling back',
    'options',
  );
  assertStyleError(
    () => normalizeOwnKernelStyle({ width: '1rem' }, []),
    'INVALID_TYPE',
    'array options reject instead of silently falling back',
    'options',
  );
  // Valid custom root control.
  assert.equal(formatStyleValue('fontSize', '1.5rem', 20), '30px', 'valid custom root control');
});

test('M1205 invariant: textBundleContentKeyOf wraps serialization failures; normalizeCssPropName never stringifies non-strings', () => {
  const cyclic = { text: 'x' };
  cyclic.self = cyclic;
  assertStyleError(
    () => textBundleContentKeyOf(cyclic),
    'INVALID_TYPE',
    'cyclic bundle content key',
  );
  assertStyleError(
    () => textBundleContentKeyOf({ text: 10n }),
    'INVALID_TYPE',
    'bigint bundle content key',
  );
  assert.equal(textBundleContentKeyOf(undefined), 'null', 'undefined bundle key control unchanged');
  assert.equal(textBundleContentKeyOf(null), 'null', 'null bundle key control unchanged');
  assert.equal(normalizeCssPropName(42), '', 'numeric prop name yields empty string, not "42"');
  assert.equal(normalizeCssPropName(null), '', 'null prop name yields empty string');
  assert.equal(normalizeCssPropName('font-size'), 'fontSize', 'kebab control still camelizes');
});

test('M1205 invariant: keyword border shorthands and valid rem/plain values keep their established behavior', () => {
  assert.deepEqual(
    normalizeOwnKernelStyle({ border: 'none' }),
    { borderBottomWidth: '0px', borderLeftWidth: '0px', borderRightWidth: '0px', borderTopWidth: '0px' },
    'border none zeroes all widths',
  );
  assert.deepEqual(
    normalizeOwnKernelStyle({ borderTop: '3px solid' }),
    { borderTopWidth: '3px' },
    'borderTop side shorthand control',
  );
  assert.deepEqual(
    normalizeOwnKernelStyle({ border: '2px solid red' }),
    { borderBottomWidth: '2px', borderLeftWidth: '2px', borderRightWidth: '2px', borderTopWidth: '2px' },
    'border width+style+color control ignores the color token',
  );
  assert.equal(formatStyleValue('fontSize', '1.5rem'), '24px', 'rem default-root control');
  assert.deepEqual(
    mergeOwnKernelStyle({ width: '10px' }, { width: '20px' }),
    { width: '20px' },
    'plain merge control',
  );
});

test('M1205 invariant: expanded axis/border shorthands are classified as layout props', () => {
  for (const key of [
    'insetBlock', 'insetInline',
    'borderBlock', 'borderInline',
    'borderBlockStart', 'borderBlockEnd', 'borderInlineStart', 'borderInlineEnd',
  ]) {
    assert.equal(isLayoutStyleProp(key), true, `${key} is a layout shorthand`);
  }
  assert.equal(isLayoutStyleProp('paddingBlock'), true, 'paddingBlock control stays layout');
  assert.equal(isLayoutStyleProp('color'), false, 'color control stays paint-only');
  assert.equal(isLayoutStyleProp('inset-block'), true, 'kebab inset-block camelizes to the layout shorthand');
  assert.deepEqual(
    expandStyleShorthands({ insetBlock: '4px' }),
    { bottom: '4px', top: '4px' },
    'insetBlock expands to top/bottom longhands the classifier now sees',
  );
  assert.deepEqual(
    expandStyleShorthands({ borderBlockStart: '2px solid' }),
    { borderTopWidth: '2px' },
    'borderBlockStart expands to borderTopWidth as a layout longhand',
  );
});
