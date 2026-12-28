import test from 'node:test';
import assert from 'node:assert/strict';

import { compileStyleDelta, compileComputedFields } from '../../src/field-mapper/style-to-slots.mjs';
import { applySlotOps, SET_F32 } from '../../src/ir/slots.mjs';
import { V_COLOR } from '../../src/field-mapper/vec-layout.mjs';

test('M1099: misaligned f32 byteOffset throws at compile time with a named RangeError', () => {
  assert.throws(
    () => compileStyleDelta({ 'background-color': '#ff0000' }, { fieldOverrides: { 'background-color': { byteOffset: 42 } } }),
    (err) => err instanceof RangeError && /f32@42/.test(err.message) && /aligned/.test(err.message),
  );
  // strict:false does not swallow the alignment error into a deferred slot write;
  // the op is dropped and the property is recorded as an error, never a dirty range.
  const relaxed = compileStyleDelta(
    { 'background-color': '#ff0000' },
    { strict: false, fieldOverrides: { 'background-color': { byteOffset: 42 } } },
  );
  assert.ok(!relaxed.ops.some((op) => op[0] === SET_F32 && op[1] === 42));
  for (const range of relaxed.dirtyRanges) assert.ok(range.start >= 0 && range.end > range.start);
});

test('M1099: aligned overrides still round-trip through applySlotOps', () => {
  const r = compileStyleDelta(
    { 'background-color': '#010203' },
    { fieldOverrides: { 'background-color': { byteOffset: 20 } } },
  );
  const f = new Float32Array(16);
  applySlotOps({ f32: f }, r.ops, []);
  assert.ok(Math.abs(f[5] - 1 / 255) < 1e-6);
  assert.ok(Math.abs(f[6] - 2 / 255) < 1e-6);
  assert.ok(Math.abs(f[7] - 3 / 255) < 1e-6);
  assert.equal(V_COLOR % 4, 0);
});

test('M1099: misaligned visible byteOffset rejected for u16 visible views, accepted for u8', () => {
  assert.throws(
    () => compileStyleDelta({ visibility: 'hidden' }, { visibleByteOffset: 1, visibleBytesPerElement: 2 }),
    (err) => err instanceof RangeError && /SET_VISIBLE@1/.test(err.message) && /2-byte aligned/.test(err.message),
  );
  // u8 visible view: byteOffset 2 is unit-aligned and must keep working.
  const r = compileStyleDelta({ visibility: 'hidden' }, { poolByteOffset: 1000, visibleByteOffset: 2, visibleBytesPerElement: 1 });
  assert.deepEqual(r.dirtyRanges, [{ start: 1002, end: 1003 }]);
  // Odd u8 offsets (@1, @3) are 1-byte aligned and valid too; covered
  // end-to-end in pool-style-to-slots-review-r1.test.mjs (P1-1).
});

test('M1099: truncated override offsets fail cleanly instead of NaN dirty ranges', () => {
  // Missing channels no longer surface as mergeDirtyRanges [NaN, NaN): the
  // undefined byteOffset is caught by the alignment guard (strict) and, under
  // strict:false, recorded as an error with no leaked op or dirty range.
  assert.throws(
    () => compileStyleDelta(
      { 'background-color': '#ff0000' },
      { fieldOverrides: { 'background-color': { offsets: [48] } } },
    ),
    (err) => err instanceof RangeError && /aligned/.test(err.message),
  );
  const relaxed = compileStyleDelta(
    { 'background-color': '#ff0000' },
    { strict: false, fieldOverrides: { 'background-color': { offsets: [48] } } },
  );
  assert.ok(relaxed.ops.every((op) => op[0] !== SET_F32 || Number.isInteger(op[1])));
  for (const range of relaxed.dirtyRanges) assert.ok(Number.isInteger(range.start) && range.end > range.start);
  assert.ok(relaxed.errors.length >= 1 || relaxed.ops.length === 0);
});

test('M1099: valid computed styles still compile (no false alignment positives)', () => {
  const r = compileComputedFields({
    backgroundColor: 'rgb(255, 0, 0)',
    opacity: '0.8',
    visibility: 'visible',
    borderRadius: '4px',
    width: '100px',
    height: '50px',
  });
  assert.equal(r.errors.length, 0);
  const f = new Float32Array(52);
  applySlotOps({ f32: f, visible: new Uint16Array(4) }, r.ops, []);
  assert.equal(f[V_COLOR / 4], 1);
});
