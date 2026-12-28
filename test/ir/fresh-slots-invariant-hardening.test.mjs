import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SET_F32,
  SET_U32,
  SET_VISIBLE,
  APPLY_STATE_PATCH,
  PATCH_VALUE_TYPES,
  VALUE_TYPES,
  OPCODES,
  applySlotOps,
  mergeDirtyRanges,
  normalizeDirtyRange,
} from '../../src/ir/slots.mjs';

function makeTarget() {
  return {
    f32: new Float32Array(4),
    u32: new Uint32Array(4),
    i32: new Int32Array(4),
    u16: new Uint16Array(16),
    u8: new Uint8Array(32),
    visible: new Uint16Array(8).fill(1),
  };
}

test('fresh: SET_F32 rejects NaN and both infinities atomically, accepts finite extremes', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const target = makeTarget();
    target.f32.fill(7);
    const dirty = [];
    assert.throws(
      () => applySlotOps(target, [
        { op: SET_F32, byteOffset: 0, value: 111 },
        { op: SET_F32, byteOffset: 4, value: bad },
      ], dirty),
      /finite number/i,
      `value ${bad} must be rejected`,
    );
    assert.deepEqual(Array.from(target.f32), [7, 7, 7, 7], `batch containing ${bad} must apply zero writes`);
    assert.deepEqual(dirty, [], 'rejected batch records zero dirty ranges');
  }
  const target = makeTarget();
  applySlotOps(target, [
    { op: SET_F32, byteOffset: 0, value: Number.MAX_VALUE },
    { op: SET_F32, byteOffset: 4, value: -Number.MAX_VALUE },
    { op: SET_F32, byteOffset: 8, value: 0 },
    { op: SET_F32, byteOffset: 12, value: -0 },
  ], []);
  assert.equal(target.f32[0], Infinity, 'MAX_VALUE overflows f32 storage to Infinity (storage semantics, input was finite)');
  assert.equal(target.f32[1], -Infinity);
  assert.equal(target.f32[2], 0);
  assert.ok(Object.is(target.f32[3], -0) || target.f32[3] === 0);
});

test('fresh: APPLY_STATE_PATCH f32 entries reject non-finite values atomically', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const target = makeTarget();
    target.f32.fill(3);
    const dirty = [];
    assert.throws(
      () => applySlotOps(target, [{ op: APPLY_STATE_PATCH, patches: [[0, 'f32', 9], [4, PATCH_VALUE_TYPES.F32, bad]] }], dirty),
      /finite number/i,
    );
    assert.deepEqual(Array.from(target.f32), [3, 3, 3, 3]);
    assert.deepEqual(dirty, []);
  }
});

test('fresh: SET_VISIBLE accepts only boolean or 0/1; larger integers are rejected atomically', () => {
  for (const bad of [2, 255, -1, 1.5, '1', NaN]) {
    const target = makeTarget();
    const dirty = [];
    assert.throws(
      () => applySlotOps(target, [
        { op: SET_VISIBLE, byteOffset: 0, value: 0 },
        { op: SET_VISIBLE, byteOffset: 2, value: bad },
      ], dirty),
      /boolean or 0\/1/i,
      `value ${String(bad)} must be rejected`,
    );
    assert.deepEqual(Array.from(target.visible), [1, 1, 1, 1, 1, 1, 1, 1], `batch with ${String(bad)} applies zero writes`);
    assert.deepEqual(dirty, []);
  }
  const target = makeTarget();
  applySlotOps(target, [
    { op: SET_VISIBLE, byteOffset: 0, value: true },
    { op: SET_VISIBLE, byteOffset: 2, value: false },
    { op: SET_VISIBLE, byteOffset: 4, value: 1 },
    { op: SET_VISIBLE, byteOffset: 6, value: 0 },
    { op: SET_VISIBLE, index: 4, visible: true },
  ], []);
  assert.deepEqual(Array.from(target.visible), [1, 0, 1, 0, 1, 1, 1, 1]);
});

test('fresh: two-element SET_VISIBLE array form throws instead of silently showing the slot', () => {
  const target = makeTarget();
  const dirty = [];
  assert.throws(() => applySlotOps(target, [[SET_VISIBLE, 0]], dirty), /three elements/i);
  assert.throws(() => applySlotOps(target, [[SET_VISIBLE]], dirty), /three elements/i);
  assert.deepEqual(Array.from(target.visible), [1, 1, 1, 1, 1, 1, 1, 1], 'omitted value must not flip the flag to 1');
  assert.deepEqual(dirty, []);
  // sanity: the well-formed three-element form still works
  applySlotOps(target, [[SET_VISIBLE, 0, 0]], dirty);
  assert.equal(target.visible[0], 0);
  assert.deepEqual(mergeDirtyRanges(dirty), [{ start: 0, end: 2 }]);
});

test('fresh: viewByteOffset NaN/negative and visiblePoolByteOffset NaN/negative fail closed', () => {
  for (const bad of [NaN, -4, Infinity, 4.5]) {
    assert.throws(
      () => applySlotOps({ ...makeTarget(), viewByteOffset: bad }, [{ op: SET_F32, byteOffset: 0, value: 1 }], []),
      /poolByteOffset/i,
      `viewByteOffset ${bad} must not be coerced to 0`,
    );
    assert.throws(
      () => applySlotOps({ ...makeTarget(), visiblePoolByteOffset: bad }, [{ op: SET_VISIBLE, byteOffset: 0, value: 1 }], []),
      /visiblePoolByteOffset/i,
      `visiblePoolByteOffset ${bad} must be validated`,
    );
  }
  // zero / absent offsets still mean pool base 0
  const a = makeTarget();
  applySlotOps({ ...a, viewByteOffset: 0 }, [{ op: SET_F32, byteOffset: 0, value: 2 }], []);
  assert.equal(a.f32[0], 2);
  const b = makeTarget();
  applySlotOps({ ...b, viewByteOffset: 64 }, [{ op: SET_F32, byteOffsetInPool: 68, value: 3 }], []);
  assert.equal(b.f32[1], 3);
});

test('fresh: unsupported direct typed-array targets fail loudly instead of aliasing f32 storage', () => {
  assert.throws(
    () => applySlotOps(new Float64Array(4), [{ op: SET_F32, byteOffset: 0, value: 1 }], []),
    /unsupported typed array/i,
  );
  assert.throws(
    () => applySlotOps(new Uint8ClampedArray(16), [{ op: SET_VISIBLE, byteOffset: 0, value: 1 }], []),
    /unsupported typed array/i,
  );
  assert.throws(
    () => applySlotOps(new DataView(new ArrayBuffer(16)), [{ op: SET_F32, byteOffset: 0, value: 1 }], []),
    /missing f32 typed array view/i,
  );
  // supported direct targets keep working
  const u16 = new Uint16Array(4);
  applySlotOps(u16, [{ op: SET_VISIBLE, byteOffset: 2, value: 1 }], []);
  assert.equal(u16[1], 1);
  const u8 = new Uint8Array(8);
  applySlotOps(u8, [{ op: SET_VISIBLE, byteOffset: 3, value: 1 }], []);
  assert.equal(u8[3], 1);
});

test('fresh: string ops / string patch tables are rejected before any write', () => {
  const target = makeTarget();
  assert.throws(() => applySlotOps(target, 'ab', []), /ops must be iterable/i);
  assert.throws(() => applySlotOps(target, [{ op: APPLY_STATE_PATCH, patches: 'abc' }], []), /patch table/i);
  assert.throws(() => applySlotOps(target, [[APPLY_STATE_PATCH, 'x']], []), /patch table/i);
  assert.deepEqual(Array.from(target.f32), [0, 0, 0, 0]);
});

test('fresh: normalizeDirtyRange rejects non-object entries with a TypeError, merges reject string input', () => {
  for (const bad of ['abc', 42, true]) {
    assert.throws(() => normalizeDirtyRange(bad), TypeError);
    assert.throws(() => normalizeDirtyRange(bad), /array or object/i);
  }
  assert.throws(() => mergeDirtyRanges('ab'), /iterable/i);
  assert.throws(() => mergeDirtyRanges(['ab']), /array or object/i);
  assert.throws(() => mergeDirtyRanges([42]), /array or object/i);
  // established null-entry contract is unchanged
  assert.throws(() => normalizeDirtyRange(null), /must not be null/i);
  assert.deepEqual(mergeDirtyRanges(null), []);
  assert.deepEqual(mergeDirtyRanges(undefined), []);
});

test('fresh: rejected batches leave no shared-state residue; the next valid batch is unaffected', () => {
  const target = makeTarget();
  const dirty = [];
  assert.throws(() => applySlotOps(target, [{ op: SET_F32, byteOffset: 0, value: Infinity }], dirty));
  assert.deepEqual(Array.from(target.f32), [0, 0, 0, 0]);
  assert.deepEqual(dirty, []);
  applySlotOps(target, [{ op: SET_F32, byteOffset: 0, value: 42 }], dirty);
  assert.equal(target.f32[0], 42);
  assert.deepEqual(mergeDirtyRanges(dirty), [{ start: 0, end: 4 }]);

  // default dirty array is fresh per call (no module-level accumulation)
  const first = makeTarget();
  const second = makeTarget();
  const d1 = applySlotOps(first, [{ op: SET_U32, byteOffset: 0, value: 1 }]);
  const d2 = applySlotOps(second, [{ op: SET_U32, byteOffset: 4, value: 2 }]);
  assert.notEqual(d1, d2);
  assert.deepEqual(mergeDirtyRanges(d1), [{ start: 0, end: 4 }]);
  assert.deepEqual(mergeDirtyRanges(d2), [{ start: 4, end: 8 }]);
});

test('fresh: boundary writes at the exact last element succeed, one past the end fails', () => {
  const target = makeTarget();
  applySlotOps(target, [
    { op: SET_F32, byteOffset: 12, value: 1 },
    { op: SET_VISIBLE, byteOffset: 14, value: 0 },
    { op: APPLY_STATE_PATCH, patches: [[31, 'u8', 0xab]] },
  ], []);
  assert.equal(target.f32[3], 1);
  assert.equal(target.visible[7], 0);
  assert.equal(target.u8[31], 0xab);
  assert.throws(() => applySlotOps(makeTarget(), [{ op: SET_F32, byteOffset: 16, value: 1 }], []), /out of bounds/i);
  assert.throws(() => applySlotOps(makeTarget(), [{ op: SET_VISIBLE, byteOffset: 16, value: 1 }], []), /out of bounds/i);
  assert.throws(() => applySlotOps(makeTarget(), [{ op: APPLY_STATE_PATCH, patches: [[32, 'u8', 1]] }], []), /out of bounds/i);
});

test('fresh: exported alias tables stay frozen and identical to their primary names', () => {
  assert.ok(Object.isFrozen(OPCODES));
  assert.ok(Object.isFrozen(VALUE_TYPES));
  assert.deepEqual({ ...OPCODES }, { SET_F32: 1, SET_U32: 2, SET_I32: 3, APPLY_STATE_PATCH: 4, SET_VISIBLE: 5 });
  assert.deepEqual({ ...VALUE_TYPES }, { F32: 1, U32: 2, I32: 3, U16: 4, U8: 5, I16: 6 });
  assert.throws(() => { OPCODES.SET_F32 = 99; }, TypeError);
  assert.equal(OPCODES.SET_F32, 1);
});
