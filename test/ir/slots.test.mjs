import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APPLY_STATE_PATCH,
  OP_APPLY_STATE_PATCH,
  OP_SET_F32,
  OP_SET_I32,
  OP_SET_U32,
  OP_SET_VISIBLE,
  PATCH_VALUE_TYPES,
  SET_F32,
  SET_I32,
  SET_U32,
  SET_VISIBLE,
  SLOT_OPCODES,
  applySlotOps,
  cloneInstanceBlock,
  mergeDirtyRanges,
} from '../../src/ir/slots.mjs';

test('slot opcode enum exports pure frozen numeric constants 1..5', () => {
  assert.deepEqual(SLOT_OPCODES, {
    SET_F32: 1,
    SET_U32: 2,
    SET_I32: 3,
    APPLY_STATE_PATCH: 4,
    SET_VISIBLE: 5,
  });
  assert.ok(Object.isFrozen(SLOT_OPCODES));
  assert.equal(SET_F32, 1);
  assert.equal(SET_U32, 2);
  assert.equal(SET_I32, 3);
  assert.equal(APPLY_STATE_PATCH, 4);
  assert.equal(SET_VISIBLE, 5);
  assert.equal(OP_SET_F32, 1);
  assert.equal(OP_SET_U32, 2);
  assert.equal(OP_SET_I32, 3);
  assert.equal(OP_APPLY_STATE_PATCH, 4);
  assert.equal(OP_SET_VISIBLE, 5);
});

test('applySlotOps writes SET_F32/SET_U32/SET_I32 directly into typed views and records dirty ranges', () => {
  const f32 = new Float32Array(8);
  const u32 = new Uint32Array(8);
  const i32 = new Int32Array(8);
  const target = { f32, u32, i32 };
  const dirty = [];

  const returned = applySlotOps(target, [
    { op: SET_F32, byteOffset: 8, value: 3.25 },
    [SET_F32, 12, -1.5],
    { op: SET_F32, index: 0, value: 7.5 },
    { op: SET_U32, byteOffset: 4, value: 0xdeadbeef },
    [SET_U32, 8, 0xffffffff],
    { op: SET_I32, byteOffset: 0, value: -123456 },
    [SET_I32, 4, -1],
  ], dirty);

  assert.equal(returned, dirty);
  assert.deepEqual(Array.from(f32), [7.5, 0, 3.25, -1.5, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(u32), [0, 0xdeadbeef, 0xffffffff, 0, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(i32), [-123456, -1, 0, 0, 0, 0, 0, 0]);

  const merged = mergeDirtyRanges(dirty);
  assert.deepEqual(merged, [{ start: 0, end: 16 }]);
});

test('SET_I32 falls back to u32 bit storage when i32 view is not supplied', () => {
  const u32 = new Uint32Array(2);
  applySlotOps({ u32 }, [{ op: SET_I32, byteOffset: 0, value: -1 }], []);
  assert.equal(u32[0], 0xffffffff);
});

test('applySlotOps SET_VISIBLE only touches visible view and APPLY_STATE_PATCH executes tuple table', () => {
  const f32 = new Float32Array(8).fill(1.25);
  const u32 = new Uint32Array(8).fill(0x11111111);
  const i32 = new Int32Array(8).fill(-3);
  const u16 = new Uint16Array(16).fill(7);
  const u8 = new Uint8Array(32).fill(0x40);
  const visible = new Uint16Array(8).fill(1);

  const target = { f32, u32, i32, u16, u8, visible, poolByteOffset: 0 };
  const dirty = [];

  const table = [
    [0, PATCH_VALUE_TYPES.F32, 9.5],
    [4, 'u32', 0xcafebabe],
    [8, 'i32', -77],
    [12, 'u16', 0x2222],
    [14, 'u8', 0x55],
    [16, 1, -0.5],
    [20, 'uint16', 99],
    [22, 6, -12],
  ];
  const frozenTable = table.map((row) => Object.freeze(row.slice()));
  Object.freeze(frozenTable);

  applySlotOps(target, [
    { op: SET_VISIBLE, index: 2, value: 0 },
    [SET_VISIBLE, 6, true],
    { op: SET_VISIBLE, byteOffset: 8, value: false },
    { op: APPLY_STATE_PATCH, patches: frozenTable },
  ], dirty);

  assert.deepEqual(Array.from(visible), [1, 1, 0, 1, 0, 1, 1, 1], 'visibleFlag updated by index or byteOffset');
  assert.equal(u16[0], 7, 'untouched u16 element keeps original value');
  assert.equal(u16[6], 0x2222); // 字节偏移 12 / 2 = u16 索引 6
  assert.equal(u16[10], 99); // 字节偏移 20 / 2 = u16 索引 10
  assert.equal(i16Value(u16, 11), -12); // 字节偏移 22 / 2 = u16 索引 11
  assert.deepEqual(Array.from(f32), [9.5, 1.25, 1.25, 1.25, -0.5, 1.25, 1.25, 1.25]);
  assert.equal(u32[1], 0xcafebabe);
  assert.equal(i32[2], -77);
  assert.equal(u8[14], 0x55);

  // 不带独立 visible 视图时回退到 u16 视图
  const u16Only = new Uint16Array(4);
  applySlotOps({ u16: u16Only }, [{ op: SET_VISIBLE, byteOffset: 4, value: 1 }], []);
  assert.deepEqual(Array.from(u16Only), [0, 0, 1, 0]);

  // APPLY_STATE_PATCH 支持数组形式与 instanceByteOffset / poolByteOffset 映射
  const f32Pool = new Float32Array(8);
  const u32Pool = new Uint32Array(8);
  const poolDirty = [];
  applySlotOps(
    { f32: f32Pool, u32: u32Pool, poolByteOffset: 64 },
    [{ op: 4, instanceByteOffset: 64, patches: [[8, 'f32', 5.5], [12, 'u32', 123]] }],
    poolDirty,
  );
  assert.equal(f32Pool[2], 5.5);
  assert.equal(u32Pool[3], 123);
  assert.deepEqual(mergeDirtyRanges(poolDirty), [{ start: 72, end: 80 }]);

  const arrTarget = { f32: new Float32Array(4), u32: new Uint32Array(4) };
  applySlotOps(arrTarget, [[4, [[0, 'f32', 2.5]]], [4, 4, [[0, 'u32', 44]]]], []);
  assert.equal(arrTarget.f32[0], 2.5);
  assert.equal(arrTarget.u32[1], 44);
});

function i16Value(u16, index) {
  const v = u16[index];
  return v >= 0x8000 ? v - 0x10000 : v;
}

test('applySlotOps rejects unknown opcodes, misaligned/OOB writes, bad values and missing views', () => {
  const target = { f32: new Float32Array(4), u32: new Uint32Array(4), u16: new Uint16Array(4) };
  assert.throws(() => applySlotOps(target, [{ op: 99, byteOffset: 0, value: 1 }], []), /unknown slot opcode/i);
  assert.throws(() => applySlotOps(target, [{ op: SET_F32, byteOffset: 2, value: 1 }], []), /aligned/i);
  assert.throws(() => applySlotOps(target, [{ op: SET_F32, byteOffset: 16, value: 1 }], []), /out of bounds/i);
  assert.throws(() => applySlotOps(target, [{ op: SET_U32, byteOffset: 0, value: -1 }], []), /u32/i);
  assert.throws(() => applySlotOps(target, [{ op: SET_I32, byteOffset: 0, value: 0x80000000 }], []), /i32/i);
  assert.throws(() => applySlotOps(target, [{ op: 4, patches: [[0, 'badType', 1]] }], []), /valueType/i);
  assert.throws(() => applySlotOps(target, [{ op: 4 }], []), /patch table/i);
  assert.throws(() => applySlotOps(target, [{ op: 4, patches: [[2, 'u32', 1]] }], []), /aligned/i);
  assert.throws(() => applySlotOps({ f32: new Float32Array(2) }, [{ op: SET_U32, byteOffset: 0, value: 1 }], []), /u32 typed array view/i);
  assert.throws(() => applySlotOps(target, null, []), /ops must be iterable/i);
  assert.throws(() => applySlotOps(target, [null], []), /each op must be an array or object/i);
});

test('mergeDirtyRanges merges overlapping and adjacent intervals, sorts, and never mutates input', () => {
  const tupleInput = [
    Object.freeze([50, 60]),
    Object.freeze([10, 20]),
    Object.freeze([20, 30]),
    Object.freeze([25, 40]),
    Object.freeze([100, 110]),
    Object.freeze([5, 5]),
    Object.freeze([60, 65]),
    Object.freeze([40, 45]),
  ];
  Object.freeze(tupleInput);
  const tupleSnapshot = JSON.stringify(tupleInput);
  const tupleMerged = mergeDirtyRanges(tupleInput);
  assert.deepEqual(tupleMerged, [[10, 45], [50, 65], [100, 110]]);
  assert.equal(JSON.stringify(tupleInput), tupleSnapshot, 'frozen input unchanged');
  assert.notEqual(tupleMerged[0], tupleInput[1]);

  const objectInput = [
    Object.freeze({ start: 16, end: 24 }),
    Object.freeze({ start: 0, end: 8 }),
    Object.freeze({ start: 8, end: 16 }),
    Object.freeze({ start: 4, end: 6 }),
    Object.freeze({ start: 30, end: 32 }),
  ];
  Object.freeze(objectInput);
  const objMerged = mergeDirtyRanges(objectInput);
  assert.deepEqual(objMerged, [{ start: 0, end: 24 }, { start: 30, end: 32 }]);
  assert.deepEqual(objectInput[0], { start: 16, end: 24 });

  const byByteLength = mergeDirtyRanges([{ byteOffset: 0, byteLength: 4 }, { byteOffset: 4, byteLength: 4 }]);
  assert.deepEqual(byByteLength, [{ start: 0, end: 8 }]);

  assert.deepEqual(mergeDirtyRanges([]), []);
  assert.deepEqual(mergeDirtyRanges([[3, 3]]), []);
  assert.throws(() => mergeDirtyRanges([[10, 2]]), /invalid range/i);
  assert.throws(() => mergeDirtyRanges([[-1, 2]]), /invalid range/i);
});

test('cloneInstanceBlock performs pure TypedArray set deep copies including subarray slices', () => {
  const srcF32 = Float32Array.of(1, 2, 3, 4, 5, 6);
  const srcU32 = Uint32Array.of(10, 20, 30, 40, 50, 60);
  const cloned = cloneInstanceBlock(srcF32.subarray(1, 4), srcU32.subarray(2, 5));

  assert.ok(cloned.f32 instanceof Float32Array);
  assert.ok(cloned.u32 instanceof Uint32Array);
  assert.deepEqual(Array.from(cloned.f32), [2, 3, 4]);
  assert.deepEqual(Array.from(cloned.u32), [30, 40, 50]);
  assert.notEqual(cloned.f32.buffer, srcF32.buffer);
  assert.notEqual(cloned.u32.buffer, srcU32.buffer);

  cloned.f32[0] = 999;
  cloned.u32[0] = 9999;
  assert.equal(srcF32[1], 2);
  assert.equal(srcU32[2], 30);
  assert.throws(() => cloneInstanceBlock([1, 2], srcU32), /Float32Array/);
});
