import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CSS_TO_FIELD,
  getCssFieldDescriptor,
  decodePrimParam,
  decodeZIndex,
  encodeZIndex,
  computeComposedTransformSlots,
  parseCornerRadiiPairs,
} from '../../src/field-mapper/vec-layout.mjs';
import {
  parseColor,
  resolveCssVars,
  normalizeCssPropertyName,
  splitTopLevelWords,
  expandQuadTokens,
} from '../../src/field-mapper/values.mjs';
import { compileStyleDelta } from '../../src/field-mapper/style-to-slots.mjs';

test('M130: prototype-chain names are unknown properties, not field descriptors', () => {
  for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.equal(getCssFieldDescriptor(name), undefined, `${name} must not resolve via Object.prototype`);
    assert.equal(Object.prototype.hasOwnProperty.call(CSS_TO_FIELD, name), false, `${name} must not be an own CSS_TO_FIELD key`);
  }

  const r = compileStyleDelta({ constructor: 'red' }, { strict: false });
  assert.deepEqual(r.unknownProperties, ['constructor']);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.unresolvedProperties, []);
  assert.equal(r.ops.length, 0);

  // fieldOverrides lookup must not read Object.prototype members either
  const r2 = compileStyleDelta({ toString: '42' }, { fieldOverrides: {} });
  assert.equal(r2.ops.length, 0);
  assert.ok(r2.unknownProperties.includes('toString'));
  const r3 = compileStyleDelta({ 'to-string': '42' }, { fieldOverrides: { opacity: { byteOffset: 40 } } });
  assert.equal(r3.ops.length, 0);
  assert.ok(r3.unknownProperties.includes('to-string'));
});

test('M130: decodePrimParam / decodeZIndex validate inputs symmetrically with encode', () => {
  assert.deepEqual(decodePrimParam(256), { primMode: 0, subFlags: 1 });
  assert.throws(() => decodePrimParam(-1), RangeError);
  assert.throws(() => decodePrimParam(1.5), RangeError);
  assert.throws(() => decodePrimParam(256.4), RangeError);
  assert.throws(() => decodePrimParam(70000), RangeError);
  assert.throws(() => decodePrimParam(Number.NaN), RangeError);

  assert.equal(decodeZIndex(encodeZIndex(3, 100), 100), 3);
  assert.equal(decodeZIndex(103, '100'), 3);
  assert.throws(() => decodeZIndex(5, 'x'), RangeError);
  assert.throws(() => decodeZIndex(5, -1), RangeError);
  assert.throws(() => decodeZIndex(5, 1.5), RangeError);
});

test('M130: CSS custom property names in var() are case-sensitive', () => {
  const vars = { '--MyColor': 'red', '--mycolor': 'blue' };
  assert.deepEqual(parseColor('var(--MyColor)', { vars }), [1, 0, 0, 1]);
  assert.deepEqual(parseColor('var(--mycolor)', { vars }), [0, 0, 1, 1]);
  assert.equal(resolveCssVars('var(--MyColor)', { vars }), 'red');
  // var() function name itself is ASCII case-insensitive, the custom property name is not
  assert.equal(resolveCssVars('VAR(--MyColor)', { vars }), 'red');
  assert.deepEqual(parseColor('VAR(--MyColor)', { vars }), [1, 0, 0, 1]);
});

test('M130: transform-origin resolves single vertical keywords and swapped keyword order', () => {
  const ctx = { boxWidthPx: 100, boxHeightPx: 80 };
  // scale(2): C = (-ox, -oy)
  assert.deepEqual(computeComposedTransformSlots('scale(2)', 'top', ctx), [2, 0, 0, 2, -50, 0]);
  assert.deepEqual(computeComposedTransformSlots('scale(2)', 'bottom', ctx), [2, 0, 0, 2, -50, -80]);
  assert.deepEqual(computeComposedTransformSlots('scale(2)', 'left', ctx), [2, 0, 0, 2, 0, -40]);
  assert.deepEqual(computeComposedTransformSlots('scale(2)', 'right', ctx), [2, 0, 0, 2, -100, -40]);
  assert.deepEqual(computeComposedTransformSlots('scale(2)', 'center', ctx), [2, 0, 0, 2, -50, -40]);
  assert.deepEqual(computeComposedTransformSlots('scale(2)', 'top left', ctx), [2, 0, 0, 2, 0, 0]);
  assert.deepEqual(computeComposedTransformSlots('scale(2)', 'top right', ctx), [2, 0, 0, 2, -100, 0]);
  assert.deepEqual(computeComposedTransformSlots('scale(2)', 'right bottom', ctx), [2, 0, 0, 2, -100, -80]);
  assert.deepEqual(computeComposedTransformSlots('scale(2)', 'bottom right', ctx), [2, 0, 0, 2, -100, -80]);

  // TypedArray transformOrigin in ctx takes the array branch, like originRaw does
  assert.deepEqual(
    computeComposedTransformSlots('scale(2)', undefined, { transformOrigin: new Float32Array([10, 20]) }),
    [2, 0, 0, 2, -10, -20],
  );
});

test('M130: negative percentage border-radius throws like negative px; radius arrays must have 4 entries', () => {
  assert.throws(() => parseCornerRadiiPairs('-10%', { boxWidthPx: 100, boxHeightPx: 100 }), RangeError);
  assert.throws(() => parseCornerRadiiPairs('-10px', {}), RangeError);
  assert.throws(() => parseCornerRadiiPairs([1, 2, 3], {}), /4/);
  assert.deepEqual(parseCornerRadiiPairs('10%', { boxWidthPx: 100, boxHeightPx: 80 })[0], [10, 8]);
});

test('M130: splitTopLevelWords rejects unbalanced brackets/quotes; expandQuadTokens validates arity', () => {
  assert.throws(() => splitTopLevelWords('a (b c'), RangeError);
  assert.throws(() => splitTopLevelWords('a)b c'), RangeError);
  assert.throws(() => splitTopLevelWords('a "b c'), RangeError);
  assert.deepEqual(splitTopLevelWords('rgb(1, 2, 3) solid'), ['rgb(1, 2, 3)', 'solid']);

  assert.throws(() => expandQuadTokens([]), RangeError);
  assert.throws(() => expandQuadTokens(['1', '2', '3', '4', '5']), RangeError);
  assert.throws(() => expandQuadTokens('1px'), RangeError);
  assert.deepEqual(expandQuadTokens(['1px']), { top: '1px', right: '1px', bottom: '1px', left: '1px' });
});

test('M130: PascalCase and all-caps property names normalize to kebab-case', () => {
  assert.equal(normalizeCssPropertyName('BackgroundColor'), 'background-color');
  assert.equal(normalizeCssPropertyName('Opacity'), 'opacity');
  assert.equal(normalizeCssPropertyName('WIDTH'), 'width');
  assert.equal(normalizeCssPropertyName('backgroundColor'), 'background-color');
  assert.equal(normalizeCssPropertyName('-webkit-line-clamp'), '-webkit-line-clamp');
  assert.equal(normalizeCssPropertyName('webkitLineClamp'), '-webkit-line-clamp');
  assert.equal(getCssFieldDescriptor('BackgroundColor'), getCssFieldDescriptor('background-color'));
  assert.equal(getCssFieldDescriptor('WIDTH'), getCssFieldDescriptor('width'));
  assert.equal(getCssFieldDescriptor('Opacity'), getCssFieldDescriptor('opacity'));
});

test('M130: cyclic zIndexAutoValue throws a named RangeError instead of overflowing the stack', () => {
  assert.throws(
    () => compileStyleDelta({ 'z-index': 'auto' }, { zIndexAutoValue: 'auto' }),
    (err) => err instanceof RangeError && /cyclic/.test(err.message),
  );
  // Non-cyclic auto override still resolves
  const r = compileStyleDelta({ 'z-index': 'auto' }, { zIndexAutoValue: 3 });
  assert.equal(r.ops.length, 1);
  assert.equal(r.ops[0][2], 3 + 0x80000000);
});
