import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ByteReader,
  ByteWriter,
  encodeUtf8,
  decodeUtf8,
  readUtf16Units,
  writeUtf16Units,
} from '../../src/ir/bytes.mjs';
import {
  buildContainer,
  openContainer,
  encodeStringPool,
  decodeStringPool,
  getString,
} from '../../src/ir/container.mjs';
import {
  applySlotOps,
  SET_F32,
  SET_U32,
  SET_I32,
  SET_VISIBLE,
  APPLY_STATE_PATCH,
} from '../../src/ir/slots.mjs';

test('buildContainer honestly rejects elementStride*elementCount != byteLength instead of writing an inconsistent directory', () => {
  // 显式 stride 与实际长度不整除：旧实现会写出 stride=4/count=10/len=10 的自相矛盾目录项
  assert.throws(
    () => buildContainer([{ sectionType: 1, elementStride: 4, bytes: new Uint8Array(10) }]),
    /elementCount \(10\) \* elementStride \(4\) = 40 does not match byteLength 10/i,
  );
  // 显式 count 与 stride 乘积超出实际长度
  assert.throws(
    () => buildContainer([{ sectionType: 1, elementStride: 4, elementCount: 3, bytes: new Uint8Array(16) }]),
    /elementCount \(3\) \* elementStride \(4\) = 12 does not match byteLength 16/i,
  );
  // count=0 但 stride>0 且长度非零同样矛盾
  assert.throws(
    () => buildContainer([{ sectionType: 1, elementStride: 4, elementCount: 0, bytes: new Uint8Array(8) }]),
    /does not match byteLength 8/i,
  );
  // count 大于可容纳元素数
  assert.throws(
    () => buildContainer([{ sectionType: 1, elementStride: 1, elementCount: 100, bytes: new Uint8Array(4) }]),
    /does not match byteLength 4/i,
  );

  // 显式放行开关只服务于需要构造坏包喂给 loader 拒绝逻辑的测试场景，默认严格拒绝
  assert.doesNotThrow(
    () => buildContainer(
      { allowInconsistentStrideCount: true, sections: [{ sectionType: 1, elementStride: 4, elementCount: 3, bytes: new Uint8Array(16) }] },
    ),
  );

  // 一致组合仍正常构建并对开（stride=0 混合池语义不受影响）
  const ab = buildContainer([
    { sectionType: 1, elementStride: 4, elementCount: 4, bytes: new Uint8Array(16) },
    { sectionType: 2, elementStride: 0, bytes: Uint8Array.of(1, 2, 3) },
    { sectionType: 3, elementStride: 2, elementCount: 3, bytes: new Uint8Array(6) },
  ]);
  const c = openContainer(ab);
  assert.equal(c.section(0).elementStride * c.section(0).elementCount, c.section(0).byteLength);
  assert.equal(c.section(2).elementStride * c.section(2).elementCount, c.section(2).byteLength);
});

test('buildContainer does not mutate caller section payloads and zero-length sections stay openable', () => {
  const payload = Uint8Array.of(9, 9, 9, 9);
  const entry = { sectionType: 7, elementStride: 1, bytes: payload };
  const ab = buildContainer([entry, { sectionType: 8, elementStride: 0, bytes: new Uint8Array(0) }]);
  assert.deepEqual(Array.from(entry.bytes), [9, 9, 9, 9], 'caller payload untouched');
  const c = openContainer(ab);
  assert.equal(c.section(1).byteLength, 0);
  assert.equal(c.viewU8(1).byteLength, 0);
});

test('writeUtf16Units validates every unit before writing any byte (no partial write on invalid unit)', () => {
  const buf = new Uint8Array(8).fill(0xee);
  assert.throws(() => writeUtf16Units(buf, 0, [0x0041, 0x10000, 0x0042]), /writeUtf16Units unit/i);
  assert.deepEqual(Array.from(buf), [0xee, 0xee, 0xee, 0xee, 0xee, 0xee, 0xee, 0xee], 'buffer must be untouched after rejected write');

  const ok = new Uint8Array(6).fill(0xee);
  writeUtf16Units(ok, 0, [0x0041, 0x4e2d]);
  assert.deepEqual(Array.from(readUtf16Units(ok, 0, 2)), [0x0041, 0x4e2d]);
});

test('ByteWriter.fixedAscii failure does not advance length or leave partial bytes', () => {
  const writer = new ByteWriter(8);
  writer.u8(0x11);
  assert.throws(() => writer.fixedAscii('A中B', 4), /non-ASCII/i);
  assert.equal(writer.length, 1, 'length must not advance on rejected fixedAscii');
  assert.equal(writer.bytes[1], 0, 'partially written fixedAscii bytes must be rolled back');
  // 合法写入仍正常推进
  writer.fixedAscii('AB', 3);
  assert.equal(writer.length, 4);
  assert.deepEqual(Array.from(writer.toUint8Array()), [0x11, 0x41, 0x42, 0x00]);
});

test('ByteReader.utf16 requires an explicit unitCount instead of corrupting offset to NaN', () => {
  const writer = new ByteWriter(16);
  writer.utf16('ab');
  const reader = new ByteReader(writer.toUint8Array());
  assert.throws(() => reader.utf16(), /unitCount/i);
  assert.equal(reader.offset, 0, 'offset must stay put when unitCount is rejected');
  assert.throws(() => reader.utf16(-1), /unitCount/i);
  assert.equal(reader.utf16(2), 'ab');
  assert.equal(reader.offset, 4);
});

test('applySlotOps is atomic: a rejected op applies zero writes and appends zero dirty ranges', () => {
  // 尾部未知 opcode：首个合法写不得落盘
  const f32 = new Float32Array(4);
  const dirty = [];
  assert.throws(
    () => applySlotOps({ f32 }, [
      { op: SET_F32, byteOffset: 0, value: 111 },
      { op: 99, byteOffset: 4, value: 1 },
    ], dirty),
    /unknown slot opcode/i,
  );
  assert.equal(f32[0], 0, 'first op must not be applied when a later op is rejected');
  assert.deepEqual(dirty, [], 'no dirty range may be recorded for a rejected batch');

  // APPLY_STATE_PATCH 表内第二个 entry 非法：整表不得部分落地
  const f32b = new Float32Array(4);
  const dirtyB = [];
  assert.throws(
    () => applySlotOps({ f32: f32b }, [{ op: APPLY_STATE_PATCH, patches: [[0, 'f32', 222], [2, 'f32', 1]] }], dirtyB),
    /aligned/i,
  );
  assert.equal(f32b[0], 0, 'patch table must be all-or-nothing');
  assert.deepEqual(dirtyB, []);

  // 尾部越界写同样整批拒绝，且既有 dirty 内容保持原样
  const u32 = new Uint32Array(2);
  const dirtyC = [{ start: 100, end: 104 }];
  assert.throws(
    () => applySlotOps({ u32 }, [
      { op: SET_U32, byteOffset: 0, value: 5 },
      { op: SET_U32, byteOffset: 8, value: 6 },
    ], dirtyC),
    /out of bounds/i,
  );
  assert.equal(u32[0], 0);
  assert.deepEqual(dirtyC, [{ start: 100, end: 104 }]);

  // SET_VISIBLE 尾部失败同样原子
  const visible = new Uint16Array(4).fill(1);
  const dirtyD = [];
  assert.throws(
    () => applySlotOps({ visible }, [
      { op: SET_VISIBLE, index: 0, value: 0 },
      { op: SET_VISIBLE, byteOffset: 99, value: 1 },
    ], dirtyD),
    /aligned|out of bounds/i,
  );
  assert.deepEqual(Array.from(visible), [1, 1, 1, 1]);
  assert.deepEqual(dirtyD, []);
});

test('applySlotOps atomicity preserves last-write-wins order and identical results on valid batches', () => {
  const f32 = new Float32Array(4);
  const u32 = new Uint32Array(4);
  const i32 = new Int32Array(4);
  const dirty = [];
  applySlotOps({ f32, u32, i32 }, [
    { op: SET_F32, byteOffset: 0, value: 1 },
    { op: SET_F32, byteOffset: 0, value: 2 },
    { op: SET_U32, byteOffset: 4, value: 0xdeadbeef },
    { op: SET_I32, byteOffset: 8, value: -7 },
    { op: APPLY_STATE_PATCH, patches: [[8, 'f32', 3.5], [12, 'u32', 44]] },
  ], dirty);
  assert.equal(f32[0], 2, 'later write to same offset wins');
  assert.equal(f32[2], 3.5);
  assert.equal(u32[1], 0xdeadbeef);
  assert.equal(u32[3], 44);
  assert.equal(i32[2], -7);
  assert.equal(dirty.length, 6, 'each successful write still records one dirty range');

  // 重复调用同一批 ops 结果幂等
  applySlotOps({ f32, u32, i32 }, [
    { op: SET_F32, byteOffset: 0, value: 2 },
    { op: SET_U32, byteOffset: 4, value: 0xdeadbeef },
  ], []);
  assert.equal(f32[0], 2);
  assert.equal(u32[1], 0xdeadbeef);
});

test('applySlotOps accepts a directly-passed typed array target for its own view kind', () => {
  const u32Target = new Uint32Array(4);
  applySlotOps(u32Target, [{ op: SET_U32, byteOffset: 4, value: 0x12345678 }], []);
  assert.equal(u32Target[1], 0x12345678, 'Uint32Array target must receive SET_U32 writes');

  const f32Target = new Float32Array(4);
  applySlotOps(f32Target, [{ op: SET_F32, byteOffset: 0, value: 1.5 }], []);
  assert.equal(f32Target[0], 1.5);

  const i32Target = new Int32Array(2);
  applySlotOps(i32Target, [{ op: SET_I32, byteOffset: 0, value: -3 }], []);
  assert.equal(i32Target[0], -3);

  const u16Target = new Uint16Array(4);
  applySlotOps(u16Target, [{ op: SET_VISIBLE, byteOffset: 2, value: 1 }], []);
  assert.equal(u16Target[1], 1);

  // 视图种类与 opcode 不匹配时仍诚实报错（Float32Array 目标不能承接 SET_U32）
  assert.throws(
    () => applySlotOps(new Float32Array(2), [{ op: SET_U32, byteOffset: 0, value: 1 }], []),
    /u32 typed array view/i,
  );
});

test('UTF-8 codec fuzz-matches native TextEncoder/TextDecoder including lone-surrogate replacement bytes', () => {
  const nativeEncoder = new TextEncoder();
  const nativeDecoder = new TextDecoder();
  let seed = 0x13579bdf;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 16;
  };

  // 随机字节解码逐字节对拍原生宽松解码器（截断/过长/代理区编码等非法序列替换语义）
  for (let trial = 0; trial < 1500; trial += 1) {
    const len = 1 + (trial % 12);
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) bytes[i] = nextRand() & 0xff;
    assert.equal(decodeUtf8(bytes), nativeDecoder.decode(bytes), `decode fuzz trial ${trial}: ${Array.from(bytes)}`);
  }

  // 含孤立代理的随机码元序列编码逐字节对拍原生编码器（必须产出 U+FFFD 的 EF BF BD，不得产非法序列）
  const units = [0x00, 0x41, 0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xffff, 0x20ac];
  for (let trial = 0; trial < 1000; trial += 1) {
    const len = 1 + (trial % 9);
    let text = '';
    for (let i = 0; i < len; i += 1) text += String.fromCharCode(units[nextRand() % units.length]);
    assert.deepEqual(Array.from(encodeUtf8(text)), Array.from(nativeEncoder.encode(text)), `encode fuzz trial ${trial}`);
  }
});

test('decodeStringPool zero-copy views stay live but createStringPool/getString reject corrupt offsets', () => {
  // decodeStringPool 返回零拷贝视图：源字节改动实时反映（既有契约，防误判为别名缺陷）
  const serialized = encodeStringPool(['hello', 'world']);
  const pool = decodeStringPool(serialized);
  assert.equal(getString(pool, 0), 'hello');
  serialized.fill(0);
  assert.equal(getString(pool, 0), '', 'zero-copy pool reflects source mutation by design');

  // 篡改 offsets 致非单调/越界时 decodeStringPool 与 getString 均诚实拒绝
  const bad = encodeStringPool(['ab', 'cd']);
  new DataView(bad.buffer).setUint32(16, 99, true); // offsets[1] = 99 > unitCount 4
  assert.throws(() => decodeStringPool(bad), /corrupt offsets/i);

  const badPool = { offsets: Uint32Array.of(0, 3, 2), units: Uint16Array.of(0x61, 0x62, 0x63, 0x64) };
  assert.throws(() => getString(badPool, 1), /corrupt offsets/i);
});
