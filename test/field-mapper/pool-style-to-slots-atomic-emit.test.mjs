import test from 'node:test';
import assert from 'node:assert/strict';

import { compileStyleDelta } from '../../src/field-mapper/style-to-slots.mjs';
import { DIRTY_MASK } from '../../src/field-mapper/vec-layout.mjs';

const nanOpacity = { strict: false, fieldOverrides: { opacity: { transformValue: () => NaN } } };

test('M1099: non-finite value in a single-property emit is collected, not thrown, under strict:false', () => {
  const r = compileStyleDelta({ opacity: '0.5' }, nanOpacity);
  assert.deepEqual(r.ops, []);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].property, 'opacity');
  assert.deepEqual(r.dirtyRanges, []);
  assert.deepEqual(r.batches, []);
  assert.deepEqual(r.unresolvedProperties, ['opacity']);
});

test('M1099: a failing property does not leak partial ops or dirty ranges from its own emit', () => {
  const r = compileStyleDelta({ 'background-color': '#ff0000', opacity: '0.5' }, nanOpacity);
  // Only the background-color writes survive; opacity contributes no op/range/batch.
  assert.ok(r.ops.length > 0);
  assert.ok(r.ops.every((op) => op[1] !== 40), 'opacity slot @40 must not be written');
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].property, 'opacity');
  const totalRangeLen = r.dirtyRanges.reduce((acc, x) => acc + (x.end - x.start), 0);
  assert.equal(totalRangeLen, 16, 'only the 4-channel color range remains');
  assert.ok(r.batches.every((b) => b.ops.every((op) => op[1] !== 40)));
});

test('M1099: strict mode still throws on the same non-finite transform', () => {
  assert.throws(
    () => compileStyleDelta({ opacity: '0.5' }, { fieldOverrides: { opacity: { transformValue: () => NaN } } }),
    (err) => err instanceof RangeError && /non-finite/.test(err.message),
  );
});

test('M1099: valid delta under strict:false is unaffected by the atomic-emit guard', () => {
  const r = compileStyleDelta({ opacity: '0.25' }, { strict: false });
  assert.equal(r.errors.length, 0);
  assert.equal(r.dirtyClassMask & DIRTY_MASK.FIELD, DIRTY_MASK.FIELD);
  assert.deepEqual(r.dirtyRanges, [{ start: 40, end: 44 }]);
});
