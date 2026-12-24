import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECTORY_ENTRY_SIZE,
  FIXED_HEADER_SIZE,
  FORMAT_VERSION,
  MAGIC,
  align4,
  buildContainer,
  buildStringPool,
  buildStringsSection,
  createStringPool,
  decodeStringPool,
  encodeStringPool,
  getString,
  openContainer,
  stringPoolByteLength,
} from '../../src/ir/container.mjs';

test('buildContainer writes documented little-endian header, 4-byte aligned offsets and zero padding', () => {
  const s0 = Float32Array.of(1.5, -2.25, 3.75, 4.5); // 16 bytes
  const s1 = Uint16Array.of(10, 20, 30, 40, 50, 60); // 12 bytes, stride 2
  const s2 = Uint8Array.of(0xaa, 0xbb, 0xcc); // 3 bytes -> next offset padded by 1 zero byte

  const buffer = buildContainer({
    schemaHash: 0x11112222,
    engineHash: 0x33334444,
    fontProfileHash: 0x55556666,
    flags: 0x00000010,
    sections: [
      { sectionType: 1, flags: 0x03, elementStride: 4, bytes: s0 },
      { sectionType: 2, flags: 0, data: s1 },
      { sectionType: 3, elementStride: 1, elementCount: 3, build: () => s2 },
    ],
  });

  assert.ok(buffer instanceof ArrayBuffer);
  const bytes = new Uint8Array(buffer);
  const dv = new DataView(buffer);
  assert.equal(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]), MAGIC);
  assert.equal(dv.getUint16(4, true), FORMAT_VERSION);
  const headerSize = dv.getUint16(6, true);
  assert.equal(headerSize, FIXED_HEADER_SIZE + 3 * DIRECTORY_ENTRY_SIZE);
  assert.equal(headerSize % 4, 0);
  assert.equal(dv.getUint32(8, true), 0x10);
  assert.equal(dv.getUint32(12, true), 0x11112222);
  assert.equal(dv.getUint32(16, true), 0x33334444);
  assert.equal(dv.getUint32(20, true), 0x55556666);
  assert.equal(dv.getUint16(24, true), 3);
  assert.equal(dv.getUint16(26, true), 0);

  const dirBase = FIXED_HEADER_SIZE;
  assert.equal(dv.getUint16(dirBase + 0 * 20 + 0, true), 1);
  assert.equal(dv.getUint16(dirBase + 0 * 20 + 2, true), 0x03);
  assert.equal(dv.getUint32(dirBase + 0 * 20 + 4, true), 4);
  assert.equal(dv.getUint32(dirBase + 0 * 20 + 8, true), 4);
  assert.equal(dv.getUint32(dirBase + 0 * 20 + 12, true), align4(headerSize));
  assert.equal(dv.getUint32(dirBase + 0 * 20 + 16, true), 16);

  const c = openContainer(buffer);
  assert.equal(c.sectionCount, 3);
  assert.equal(c.formatVersion, 1);
  assert.equal(c.headerSize, headerSize);
  assert.equal(c.flags, 0x10);
  assert.equal(c.schemaHash, 0x11112222);
  assert.equal(c.engineHash, 0x33334444);
  assert.equal(c.fontProfileHash, 0x55556666);
  assert.deepEqual(c.sections.map((s) => s.byteOffset), [headerSize, align4(headerSize + 16), align4(headerSize + 28)]);

  for (const section of c.sections) {
    assert.equal(section.byteOffset % 4, 0);
  }
  const s0Meta = c.section(0);
  const s1Meta = c.section(1);
  const s2Meta = c.section(2);
  assert.equal(s1Meta.byteOffset, align4(s0Meta.byteOffset + s0Meta.byteLength));
  assert.equal(s2Meta.byteOffset, align4(s1Meta.byteOffset + s1Meta.byteLength));
  for (let i = s0Meta.byteOffset + s0Meta.byteLength; i < s1Meta.byteOffset; i += 1) assert.equal(bytes[i], 0);
  for (let i = s1Meta.byteOffset + s1Meta.byteLength; i < s2Meta.byteOffset; i += 1) assert.equal(bytes[i], 0);

  const f32 = c.viewF32(0);
  assert.deepEqual(Array.from(f32), [1.5, -2.25, 3.75, 4.5]);
  assert.equal(f32.buffer, buffer, 'typed view shares underlying ArrayBuffer with zero copy');
  f32[1] = 99.5;
  assert.equal(dv.getFloat32(s0Meta.byteOffset + 4, true), 99.5);

  const u16 = c.viewU16(1);
  assert.deepEqual(Array.from(u16), [10, 20, 30, 40, 50, 60]);
  u16[0] = 777;
  assert.equal(c.viewU8(1)[0], 777 % 256);

  const u8 = c.viewU8(2);
  assert.deepEqual(Array.from(u8), [0xaa, 0xbb, 0xcc]);
  assert.equal(c.sectionByType(2).index, 1);
  assert.equal(c.sectionByType(2).sectionType, 2);
  assert.equal(c.getSection(1).sectionType, 2);
  assert.equal(c.hasSection(99), false);
  assert.throws(() => c.viewU8(3), /out of range/i);
});

test('buildContainer supports builder(scratch), Uint8Array subviews and openContainer on sub-ArrayBuffer views', () => {
  const inner = new Uint8Array(40);
  inner.fill(0x77, 4, 20);
  const payload = inner.subarray(4, 20); // 16 bytes with non-zero byteOffset
  const ab = buildContainer([
    { sectionType: 10, elementStride: 4, byteLength: 12, build: (scratch) => { scratch.fill(0x11); } },
    { sectionType: 11, elementStride: 4, bytes: payload },
    { sectionType: 12, elementStride: 0, build: () => Uint8Array.of(1, 2, 3, 4, 5, 6, 7) },
  ]);

  const outer = new Uint8Array(ab.byteLength + 16).fill(0xee);
  outer.set(new Uint8Array(ab), 8); // 8-byte aligned sub-view
  const subView = outer.subarray(8, 8 + ab.byteLength);
  const c = openContainer(subView);
  assert.equal(c.sectionCount, 3);
  assert.deepEqual(Array.from(c.viewU8(0).subarray(0, 4)), [0x11, 0x11, 0x11, 0x11]);
  assert.deepEqual(Array.from(c.viewU8(1)), Array.from(payload));
  assert.equal(c.viewF32(1).length, 4);
  assert.deepEqual(Array.from(c.viewU8(2)), [1, 2, 3, 4, 5, 6, 7]);

  const viaArray = openContainer(ab);
  assert.equal(viaArray.viewU32(0).length, 3);
  assert.deepEqual(Array.from(viaArray.viewU32(0)), [0x11111111, 0x11111111, 0x11111111]);
});

test('openContainer rejects bad magic, version, header/directory OOB, overlap, and misalignment', () => {
  const good = buildContainer([
    { sectionType: 1, elementStride: 4, bytes: new Float32Array([1, 2, 3, 4]) }, // 16 bytes
    { sectionType: 2, elementStride: 4, bytes: new Uint32Array([5, 6, 7, 8]) }, // 16 bytes
  ]);

  const mutate = (fn) => {
    const copy = good.slice(0);
    const dv = new DataView(copy);
    const bytes = new Uint8Array(copy);
    fn(dv, bytes, copy);
    return copy;
  };

  assert.throws(() => openContainer(new ArrayBuffer(10)), /too small/i);
  assert.throws(() => openContainer(mutate((dv, b) => { b[0] = 0x58; })), /magic/i);
  assert.throws(() => openContainer(mutate((dv) => dv.setUint16(4, 99, true))), /formatVersion/i);
  assert.throws(() => openContainer(mutate((dv) => dv.setUint16(6, 29, true))), /aligned/i);
  assert.throws(() => openContainer(mutate((dv) => dv.setUint16(6, 8, true))), /headerSize/i);
  assert.throws(() => openContainer(mutate((dv) => dv.setUint16(6, 70, true))), /headerSize/i);
  assert.throws(() => openContainer(mutate((dv) => dv.setUint16(24, 50, true))), /directory/i);

  const dir0 = FIXED_HEADER_SIZE;
  const dir1 = FIXED_HEADER_SIZE + DIRECTORY_ENTRY_SIZE;
  assert.throws(() => openContainer(mutate((dv) => dv.setUint32(dir0 + 12, 100000, true))), /exceeds byteLength/i);
  assert.throws(() => openContainer(mutate((dv) => dv.setUint32(dir0 + 16, 0x7fffffff, true))), /exceeds byteLength/i);
  assert.throws(() => openContainer(mutate((dv) => dv.setUint32(dir0 + 12, 4, true))), /header\/directory|overlap/i);
  assert.throws(() => openContainer(mutate((dv) => dv.setUint32(dir1 + 12, dv.getUint32(dir0 + 12, true), true))), /overlapping sections/i);
  assert.throws(() => openContainer(mutate((dv) => {
    const firstOffset = dv.getUint32(dir0 + 12, true);
    dv.setUint32(dir1 + 12, firstOffset + 8, true); // 4-aligned, overlaps first section [0..16)
  })), /overlapping sections/i);
  assert.throws(() => openContainer(mutate((dv) => dv.setUint32(dir0 + 12, dv.getUint32(dir0 + 12, true) + 2, true))), /4-byte aligned/i);
});

test('viewF32/viewU32/viewU16 reject unaligned stride or byteLength while viewU8 stays accessible', () => {
  const ab = buildContainer([
    { sectionType: 1, elementStride: 6, elementCount: 2, bytes: new Uint8Array(12) }, // stride 6 not multiple of 4, byteLength 12 ok
    { sectionType: 2, elementStride: 3, elementCount: 4, bytes: new Uint8Array(12) }, // stride 3 not multiple of 2, byteLength 12 ok
    { sectionType: 3, elementStride: 0, bytes: Uint8Array.of(1, 2, 3, 4, 5) }, // byteLength 5 not multiple of 4/2
  ]);
  const c = openContainer(ab);
  assert.throws(() => c.viewF32(0), /elementStride/i);
  assert.throws(() => c.viewU32(0), /elementStride/i);
  assert.throws(() => c.viewU16(1), /elementStride/i);
  assert.throws(() => c.viewF32(2), /byteLength/i);
  assert.throws(() => c.viewU16(2), /byteLength/i);
  assert.equal(c.viewU8(0).byteLength, 12);
  assert.deepEqual(Array.from(c.viewU8(2)), [1, 2, 3, 4, 5]);
});

test('string pool helpers round-trip UTF-16 pools, survive huge strings, and embed in container', () => {
  const bigText = '汉字😀ab'.repeat(25000); // 100000 UTF-16 code units
  const strings = ['', 'hello', '羊了个羊🐑', bigText, '\0\ud800\udc00', ''];
  const pool = buildStringPool(strings);
  assert.ok(pool.offsets instanceof Uint32Array);
  assert.ok(pool.units instanceof Uint16Array);
  assert.equal(pool.offsets.length, strings.length + 1);
  for (let i = 0; i < strings.length; i += 1) {
    assert.equal(getString(pool, i), strings[i]);
  }
  assert.throws(() => getString(pool, strings.length), /out of range/i);
  assert.throws(() => getString(pool, -1), /out of range/i);

  const serialized = encodeStringPool(strings);
  assert.equal(serialized.byteLength, stringPoolByteLength(pool));
  const decoded = decodeStringPool(serialized);
  assert.deepEqual(decoded, pool, 'decoded pool equals original { offsets, units } without extra keys');
  for (let i = 0; i < strings.length; i += 1) assert.equal(getString(decoded, i), strings[i]);

  const poolSection = buildStringsSection(strings, 77, 1);
  const ab = buildContainer({ sections: [poolSection, { sectionType: 78, elementStride: 4, bytes: new Float32Array([9, 8]) }] });
  const c = openContainer(ab);
  const embeddedPool = decodeStringPool(c.viewU8(0));
  assert.equal(c.section(0).elementCount, strings.length);
  for (let i = 0; i < strings.length; i += 1) assert.equal(getString(embeddedPool, i), strings[i]);
  assert.equal(c.viewF32(1)[0], 9);

  // 零拷贝验证：修改底层字节里的 UTF-16 码元会直接改变 getString 结果
  const directBytes = encodeStringPool(['abc']);
  const directPool = decodeStringPool(directBytes);
  assert.equal(directPool.units.buffer, directBytes.buffer);
  directBytes[20] = 0x58; // header 12 + offsets 2*4 = 20 -> units[0] ('a' = 0x61) 的低字节
  assert.equal(directPool.units[0], 0x58);
  assert.equal(getString(directPool, 0), 'Xbc');

  assert.throws(() => decodeStringPool(directBytes, 2), /aligned|out of bounds/i);
  const unalignedBacking = new Uint8Array(serialized.byteLength + 4);
  unalignedBacking.set(serialized, 2); // byteOffset 2 -> offsetsAbs = 14, 非 4 对齐
  assert.throws(() => decodeStringPool(unalignedBacking, 2), /aligned/i);

  assert.throws(() => createStringPool(Uint32Array.of(0, 5, 3), Uint16Array.of(1, 2, 3, 4, 5)), /offsets/i);

  const badReserved = encodeStringPool(['a']);
  new DataView(badReserved.buffer).setUint32(8, 1, true);
  assert.throws(() => decodeStringPool(badReserved), /reserved/i);

  const badOffsets = encodeStringPool(['a', 'b']);
  new DataView(badOffsets.buffer).setUint32(16, 5, true); // offsets[1] = 5 > unitCount 2
  assert.throws(() => decodeStringPool(badOffsets), /corrupt offsets/i);
});
