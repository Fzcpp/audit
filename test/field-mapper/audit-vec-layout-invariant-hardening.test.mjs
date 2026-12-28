import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CSS_TO_FIELD,
  borderRadiusFields,
  byteOffsetToViewIndex,
  computeComposedTransformSlots,
  computeHoleRadii,
  dirtyClassStringToMask,
  encodePrimParam,
  encodeZIndex,
  viewBytesPerElement,
} from '../../src/field-mapper/vec-layout.mjs';

function throwingCoercion(name) {
  return {
    [Symbol.toPrimitive]() {
      throw new TypeError(`boom-${name}`);
    },
    toString() {
      throw new TypeError(`boom-${name}`);
    },
  };
}

test('viewBytesPerElement and byteOffsetToViewIndex reject throwing coercions with RangeError', () => {
  assert.throws(() => viewBytesPerElement(throwingCoercion('view')), RangeError);
  assert.throws(() => byteOffsetToViewIndex(throwingCoercion('offset'), 'f32'), RangeError);
  assert.throws(() => byteOffsetToViewIndex(2, throwingCoercion('view')), RangeError);
  assert.throws(() => viewBytesPerElement(undefined, throwingCoercion('override')), RangeError);
  // A function viewKind whose BYTES_PER_ELEMENT getter throws must not leak.
  const throwingCtor = function ThrowingCtor() {};
  Object.defineProperty(throwingCtor, 'BYTES_PER_ELEMENT', {
    get() {
      throw new TypeError('boom-getter');
    },
  });
  assert.throws(() => viewBytesPerElement(throwingCtor), RangeError);
  // A function viewKind with an out-of-contract BPE (e.g. 8) must not be
  // silently accepted as a divisor.
  function WeirdCtor() {}
  WeirdCtor.BYTES_PER_ELEMENT = 8;
  assert.throws(() => viewBytesPerElement(WeirdCtor), RangeError);
});

test('encodePrimParam and encodeZIndex reject throwing coercions and out-of-range bias', () => {
  assert.throws(() => encodePrimParam(throwingCoercion('prim')), RangeError);
  assert.throws(() => encodePrimParam(0, throwingCoercion('sub')), RangeError);
  assert.throws(() => encodeZIndex(throwingCoercion('z')), (err) => err instanceof TypeError || err instanceof RangeError);
  assert.throws(() => encodeZIndex(5, throwingCoercion('bias')), (err) => err instanceof TypeError || err instanceof RangeError);
  assert.throws(() => encodeZIndex(5, {}), TypeError);
  assert.throws(() => encodeZIndex({ valueOf: () => 5 }), TypeError);
  assert.throws(() => encodeZIndex(5, 0x100000000), RangeError);
  assert.throws(() => encodeZIndex(5, 0x100000001), RangeError);
});

test('dirtyClassStringToMask rejects non-integer numeric masks with RangeError', () => {
  assert.throws(() => dirtyClassStringToMask(1.5), RangeError);
  assert.throws(() => dirtyClassStringToMask(Number.NaN), RangeError);
  assert.throws(() => dirtyClassStringToMask(Number.POSITIVE_INFINITY), RangeError);
  assert.throws(() => dirtyClassStringToMask(8), RangeError);
  assert.equal(dirtyClassStringToMask(0), 0);
  assert.equal(dirtyClassStringToMask(7), 7);
});

test('font-size keyword lookup rejects prototype-chain names as lengths', () => {
  const fontSize = CSS_TO_FIELD['font-size'].transformValue;
  for (const name of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__']) {
    assert.throws(() => fontSize(name), RangeError, `${name} must not resolve as a font-size keyword`);
  }
  assert.equal(fontSize('medium'), 16);
  assert.equal(fontSize('small'), 13);
});

test('visibility transform normalizes -0 to +0', () => {
  const visibility = CSS_TO_FIELD.visibility.transformValue;
  const value = visibility(-0);
  assert.equal(value, 0);
  assert.equal(Object.is(value, -0), false);
  assert.equal(visibility(1), 1);
  assert.equal(visibility(0), 0);
});

test('computeHoleRadii validates pairs and insets instead of propagating NaN', () => {
  const pairs = [[10, 10], [10, 10], [10, 10], [10, 10]];
  assert.deepEqual(computeHoleRadii(pairs, { left: 2, top: 3, right: 4, bottom: 5 }), [
    [8, 7],
    [6, 7],
    [6, 5],
    [8, 5],
  ]);
  assert.throws(() => computeHoleRadii(pairs, { left: Number.NaN }), RangeError);
  assert.throws(() => computeHoleRadii(pairs, { left: Number.POSITIVE_INFINITY }), RangeError);
  assert.throws(() => computeHoleRadii(pairs, { left: -1 }), RangeError);
  assert.throws(() => computeHoleRadii(pairs, { left: 'x' }), RangeError);
  assert.throws(() => computeHoleRadii([[10, 10]], {}), RangeError);
  assert.throws(() => computeHoleRadii([[Number.NaN, 10], [10, 10], [10, 10], [10, 10]], {}), RangeError);
  assert.throws(() => computeHoleRadii([[-1, 10], [10, 10], [10, 10], [10, 10]], {}), RangeError);
  // Sparse pairs must not produce NaN hole radii.
  const sparse = [[10, 10], [10, 10], [10, 10]];
  sparse.length = 4;
  assert.throws(() => computeHoleRadii(sparse, {}), (err) => err instanceof RangeError || err instanceof TypeError);
});

test('borderRadiusFields validates onlyCornerIndex and ctx.radii', () => {
  const radii = [[1, 1], [2, 2], [3, 3], [4, 4]];
  assert.throws(() => borderRadiusFields('10px', { radii }, 4), RangeError);
  assert.throws(() => borderRadiusFields('10px', { radii }, -1), RangeError);
  assert.throws(() => borderRadiusFields('10px', { radii }, 1.5), RangeError);
  assert.throws(() => borderRadiusFields('10px', { radii: [[1, 1]] }, 0), RangeError);
  assert.throws(() => borderRadiusFields('10px', { radii: [[Number.NaN, 1], [2, 2], [3, 3], [4, 4]] }, 0), RangeError);
  assert.throws(() => borderRadiusFields('10px', { radii: [[1, 1], [2, 2], [3, 3], [-4, 4]] }, 0), RangeError);
  // Valid corner update still lands at the corner's own outer/hole offsets.
  const fields = borderRadiusFields('10px', { radii }, 2);
  assert.ok(fields.length >= 2);
});

test('transform composition rejects malformed baseMatrix instead of treating it as identity', () => {
  assert.throws(
    () => computeComposedTransformSlots(undefined, undefined, { baseMatrix: [1, 2, 3] }),
    RangeError,
  );
  assert.throws(
    () => computeComposedTransformSlots(undefined, undefined, { baseMatrix: [1, 0, 0, 1, Number.NaN, 0] }),
    RangeError,
  );
  const translate = CSS_TO_FIELD.translate.transformValue;
  assert.throws(() => translate('10px', { baseMatrix: [1, 2, 3] }), RangeError);
  assert.deepEqual(
    computeComposedTransformSlots(undefined, undefined, { baseMatrix: [2, 0, 0, 2, 5, 7] }),
    [2, 0, 0, 2, 5, 7],
  );
});

test('radius array parsing rejects holes and mutation-shrunk arrays', () => {
  const holey = [1, , 3, 4];
  assert.throws(() => borderRadiusFieldsImpl(holey), (err) => err instanceof RangeError || err instanceof TypeError);
  const shrunk = [1, 2, 3, 4];
  shrunk.length = 3;
  assert.throws(() => borderRadiusFieldsImpl(shrunk), RangeError);
});

function borderRadiusFieldsImpl(raw) {
  return borderRadiusFields(raw, {});
}
