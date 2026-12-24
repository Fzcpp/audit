import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ByteReader,
  ByteWriter,
  asUint8Array,
  decodeUtf16Units,
  decodeUtf16,
  decodeUtf8,
  decodeVarint5,
  encodeUtf16,
  encodeUtf16Units,
  encodeUtf8,
  encodeVarint,
  encodeVarint5,
  readF32,
  readF64,
  readFixedAscii,
  readI32,
  readU16,
  readU32,
  readU8,
  readUtf16Units,
  readVarint,
  readVarint5,
  utf16ToString,
  varintSize,
  writeF32,
  writeF64,
  writeFixedAscii,
  writeI32,
  writeU16,
  writeU32,
  writeU8,
  writeUtf16Units,
  writeVarint,
  writeVarint5,
  writeVarint5At,
} from '../../src/ir/bytes.mjs';

const U32_BOUNDARIES = [
  0, 1, 127, 128, 255, 300,
  16383, 16384, 2097151, 2097152,
  268435455, 268435456, 0x7fffffff, 0x80000000, 4294967295,
];

test('little-endian scalar read/write supports ArrayBuffer, Uint8Array and subarray offsets', () => {
  const backing = new ArrayBuffer(64);
  const u8 = new Uint8Array(backing);
  writeU8(u8, 0, 0xab);
  writeU16(u8, 1, 0x1234);
  writeU32(u8, 3, 0x89abcdef);
  writeI32(u8, 7, -123456789);
  writeF32(u8, 11, 3.25);
  writeF64(u8, 15, -1234.567890123);

  assert.equal(readU8(backing, 0), 0xab);
  assert.equal(readU16(backing, 1), 0x1234);
  assert.equal(readU32(backing, 3), 0x89abcdef);
  assert.equal(readI32(backing, 7), -123456789);
  assert.equal(readF32(backing, 11), Math.fround(3.25));
  assert.equal(readF64(backing, 15), -1234.567890123);

  assert.deepEqual(Array.from(u8.subarray(1, 3)), [0x34, 0x12]);
  assert.deepEqual(Array.from(u8.subarray(3, 7)), [0xef, 0xcd, 0xab, 0x89]);

  const sub = u8.subarray(16, 40);
  writeU32(sub, 4, 0xdeadbeef);
  assert.equal(readU32(backing, 20), 0xdeadbeef);
  assert.equal(sub.byteOffset, 16);
  assert.equal(asUint8Array(sub).byteOffset, 16);

  assert.throws(() => readU32(u8, 61), /out of bounds/i);
  assert.throws(() => readU16(u8, -1), /byte offset/i);
  assert.throws(() => readU8(u8, 1.5), /byte offset/i);
  assert.throws(() => writeF64(u8, 57, 1.5), /out of bounds/i);
  assert.throws(() => writeU16(u8, 0, 65536), /integer/i);
  assert.throws(() => writeU32(u8, 0, -1), /integer/i);
  assert.throws(() => writeI32(u8, 0, 0x80000000), /integer/i);
});

test('ByteWriter and ByteReader round-trip values, grow dynamically, and support fixed buffers', () => {
  const writer = new ByteWriter(8);
  writer.u8(7).u16(0xabcd).i32(-42).u32(0xfeedface).f32(1.5).f64(0.125).varint(300).varint5(128).utf8('你好🐑').fixedAscii('AIR1', 6).utf16('ok😀');
  const view = writer.toUint8Array();
  assert.equal(view.length, writer.length);
  assert.equal(writer.toArrayBuffer().byteLength, writer.length);

  const reader = new ByteReader(view);
  assert.equal(reader.u8(), 7);
  assert.equal(reader.u16(), 0xabcd);
  assert.equal(reader.i32(), -42);
  assert.equal(reader.u32(), 0xfeedface);
  assert.equal(reader.f32(), 1.5);
  assert.equal(reader.f64(), 0.125);
  assert.equal(reader.varint(), 300);
  assert.equal(reader.varint5(), 128);
  assert.equal(reader.utf8(), '你好🐑');
  assert.equal(reader.fixedAscii(6), 'AIR1\0\0');
  assert.equal(reader.utf16(4), 'ok😀');
  assert.equal(reader.remaining(), 0);

  const fixedBacking = new Uint8Array(16);
  const fixedWriter = new ByteWriter(fixedBacking.subarray(4, 12));
  fixedWriter.u32(0x11223344).u32(0xaabbccdd);
  assert.equal(fixedWriter.length, 8);
  assert.deepEqual(Array.from(fixedBacking.subarray(0, 4)), [0, 0, 0, 0]);
  assert.deepEqual(Array.from(fixedBacking.subarray(4, 12)), [0x44, 0x33, 0x22, 0x11, 0xdd, 0xcc, 0xbb, 0xaa]);
  assert.throws(() => fixedWriter.u8(1), /out of bounds/i);
});

test('LEB128 u32 varint boundaries encode/decode reversibly and reject malformed inputs', () => {
  for (const value of U32_BOUNDARIES) {
    const encoded = encodeVarint(value);
    assert.equal(encoded.byteLength, varintSize(value));
    const decoded = readVarint(encoded, 0);
    assert.equal(decoded.value, value);
    assert.equal(decoded.nextOffset, encoded.byteLength);
    assert.equal(decoded[0], value);
    assert.equal(decoded[1], encoded.byteLength);

    const buf = new Uint8Array(encoded.byteLength + 6).fill(0x5a);
    const written = writeVarint(buf, 3, value);
    assert.equal(written, encoded.byteLength);
    const sub = buf.subarray(3, 3 + written);
    assert.deepEqual(Array.from(sub), Array.from(encoded));
    assert.equal(buf[2], 0x5a);
    assert.equal(buf[3 + written], 0x5a);
    assert.equal(readVarint(buf, 3).value, value);
  }

  assert.deepEqual(Array.from(encodeVarint(0)), [0x00]);
  assert.deepEqual(Array.from(encodeVarint(127)), [0x7f]);
  assert.deepEqual(Array.from(encodeVarint(128)), [0x80, 0x01]);
  assert.deepEqual(Array.from(encodeVarint(16383)), [0xff, 0x7f]);
  assert.deepEqual(Array.from(encodeVarint(16384)), [0x80, 0x80, 0x01]);
  assert.deepEqual(Array.from(encodeVarint(268435455)), [0xff, 0xff, 0xff, 0x7f]);
  assert.deepEqual(Array.from(encodeVarint(4294967295)), [0xff, 0xff, 0xff, 0xff, 0x0f]);

  assert.throws(() => readVarint(Uint8Array.of(0x80), 0), /truncated/i);
  assert.throws(() => readVarint(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x10)), /overflow/i);
  assert.throws(() => readVarint(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80)), /overflow|unterminated/i);
  assert.throws(() => readVarint(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0xff)), /overflow/i);
  assert.throws(() => readVarint(Uint8Array.of(0x01), 1), /out of bounds/i);

  for (const bad of [-1, 4294967296, 1.5, NaN, Infinity]) {
    assert.throws(() => encodeVarint(bad), /integer/i);
  }
});

test('fixed 5-byte non-minimal LEB128 and in-place slot patch helpers are reversible and bounds-safe', () => {
  for (const value of U32_BOUNDARIES) {
    const encoded = encodeVarint5(value);
    assert.equal(encoded.byteLength, 5);
    assert.equal(encoded[0] & 0x80, 0x80);
    assert.equal(encoded[1] & 0x80, 0x80);
    assert.equal(encoded[2] & 0x80, 0x80);
    assert.equal(encoded[3] & 0x80, 0x80);
    assert.ok(encoded[4] <= 0x0f, `byte4 must fit top 4 bits without continuation: ${encoded[4]}`);
    if (value < 0x10000000) assert.equal(encoded[4], 0, 'non-minimal encoding pads high bytes with 0x80 continuation');

    assert.equal(readVarint(encoded).value, value);
    assert.equal(readVarint5(encoded), value);
    assert.equal(decodeVarint5(encoded), value);

    const target = new Uint8Array(16).fill(0xee);
    writeVarint5At(target, 5, value);
    assert.equal(target[4], 0xee);
    assert.equal(target[10], 0xee);
    assert.deepEqual(Array.from(target.subarray(5, 10)), Array.from(encoded));
    assert.equal(readVarint(target, 5).value, value);

    const viaOverload = writeVarint5(new Uint8Array(8), 3, value);
    assert.equal(readVarint(viaOverload, 3).value, value);

    const atZero = writeVarint5(new Uint8Array(5), value);
    assert.equal(readVarint5(atZero), value);

    const standalone = writeVarint5(value);
    assert.ok(standalone instanceof Uint8Array);
    assert.equal(standalone.byteLength, 5);
    assert.equal(readVarint5(standalone), value);
  }

  const exact = encodeVarint5(0);
  assert.deepEqual(Array.from(exact), [0x80, 0x80, 0x80, 0x80, 0x00]);
  assert.deepEqual(Array.from(encodeVarint5(0xffffffff)), [0xff, 0xff, 0xff, 0xff, 0x0f]);

  const oob = new Uint8Array(10).fill(7);
  const before = oob.slice();
  assert.throws(() => writeVarint5At(oob, 6, 123), /out of bounds/i);
  assert.throws(() => writeVarint5At(oob, -1, 123), /byte offset/i);
  assert.throws(() => writeVarint5At(oob, 0, 0x100000000), /integer/i);
  assert.deepEqual(oob, before, 'failed write must not partially mutate buffer');

  const writer = new ByteWriter(16);
  writer.u8(1).varint5(42).u8(9);
  writer.patchVarint5(1, 4294967295);
  assert.equal(readVarint5(writer.toUint8Array(), 1), 4294967295);
});

test('encodeUtf8/decodeUtf8 round-trip ASCII, CJK, BMP edges, emoji, and surrogate pairs', () => {
  const samples = [
    '',
    'hello world',
    'ASCII \0 end',
    '中文简体繁體字：羊了个羊、打砖块、水果忍者',
    '日本語・한국어・عربي・Русский',
    'emoji 😀🐑🎲🍉🔥🚀👋🏽',
    String.fromCharCode(0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xffff, 0x10000, 0x10ffff),
    'prefix\u0000suffix-混合🎮尾部',
  ];
  const nativeEncoder = new globalThis.TextEncoder();
  const nativeDecoder = new globalThis.TextDecoder('utf-8', { fatal: true });
  for (const text of samples) {
    const encoded = encodeUtf8(text);
    assert.ok(encoded instanceof Uint8Array);
    assert.deepEqual(Array.from(encoded), Array.from(nativeEncoder.encode(text)));
    assert.equal(decodeUtf8(encoded), text);
    assert.equal(decodeUtf8(encoded, 0, encoded.byteLength), text);
    assert.equal(nativeDecoder.decode(encoded), text);
  }

  const payload = encodeUtf8('偏移包😀测试');
  const framed = new Uint8Array(payload.byteLength + 10).fill(0xcc);
  framed.set(payload, 5);
  assert.equal(decodeUtf8(framed, 5, payload.byteLength), '偏移包😀测试');
});

test('UTF-8 encoder replaces lone surrogates with U+FFFD and decoder replaces invalid sequences per WHATWG', () => {
  const nativeEncoder = new globalThis.TextEncoder();
  const nativeDecoder = new globalThis.TextDecoder();
  const loneSurrogates = ['\ud800', '\udc00', '\ud800A', '\udc00\ud800', 'a\udfff😀\ud83d', '\ud800\udc00\udfff'];
  for (const text of loneSurrogates) {
    assert.deepEqual(Array.from(encodeUtf8(text)), Array.from(nativeEncoder.encode(text)));
  }

  const invalidCases = [
    Uint8Array.of(0x80),
    Uint8Array.of(0xbf),
    Uint8Array.of(0xc0, 0xaf),
    Uint8Array.of(0xc1, 0xbf),
    Uint8Array.of(0xe0, 0x80, 0x80),
    Uint8Array.of(0xed, 0xa0, 0x80),
    Uint8Array.of(0xf0, 0x80, 0x80, 0x80),
    Uint8Array.of(0xf4, 0x90, 0x80, 0x80),
    Uint8Array.of(0xf5, 0x80, 0x80, 0x80),
    Uint8Array.of(0xff, 0xfe),
    Uint8Array.of(0xe2, 0x82),
    Uint8Array.of(0xf0, 0x9f, 0x92),
    Uint8Array.of(0xe2, 0x28, 0xa1),
    Uint8Array.of(0xe0, 0xa0, 0x41),
    Uint8Array.of(0xed, 0x9f, 0xbf),
    Uint8Array.of(0xe6, 0x96, 0x87, 0xe2, 0x82, 0x41, 0x80, 0xe7, 0xbe, 0x8a),
  ];
  for (const bytes of invalidCases) {
    assert.equal(decodeUtf8(bytes), nativeDecoder.decode(bytes), `mismatch for ${Array.from(bytes)}`);
  }

  let seed = 0x12345678;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 24;
  };
  for (let trial = 0; trial < 400; trial += 1) {
    const len = (trial % 23) + 1;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) bytes[i] = nextRand();
    assert.equal(decodeUtf8(bytes), nativeDecoder.decode(bytes), `fuzz mismatch seed trial ${trial}`);
  }
});

test('UTF-16 code unit conversion and little-endian block read/write handle long blocks safely', () => {
  const samples = ['', 'a\0b', '中文测试🐑🎲', String.fromCharCode(0, 0xd800, 0xdc00, 0xffff, 0x7f)];
  for (const s of samples) {
    const units = encodeUtf16Units(s);
    assert.ok(units instanceof Uint16Array);
    assert.equal(units.length, s.length);
    assert.equal(decodeUtf16Units(units), s);
    assert.equal(decodeUtf16(units), s);
    assert.equal(encodeUtf16(s).length, s.length);
    assert.equal(utf16ToString(units), s);
  }

  const longText = '羊A🐑中'.repeat(30000); // 120000 UTF-16 码元，验证分块拼接不触发参数溢出
  const longUnits = encodeUtf16Units(longText);
  assert.equal(decodeUtf16Units(longUnits), longText);
  assert.equal(decodeUtf16Units(longUnits, 4, 8), longText.slice(4, 12));

  const buf = new Uint8Array(longUnits.length * 2 + 4);
  writeUtf16Units(buf, 3, longText);
  const readBack = readUtf16Units(buf, 3, longUnits.length);
  assert.deepEqual(readBack, longUnits);
  assert.equal(decodeUtf16Units(readBack), longText);
  assert.throws(() => readUtf16Units(buf, buf.length - 1, 1), /out of bounds/i);
});

test('writeFixedAscii/readFixedAscii pad with zero, keep exact width, and reject non-ASCII or OOB', () => {
  const buf = new Uint8Array(16).fill(0xff);
  writeFixedAscii(buf, 2, 'AIR1', 6);
  assert.deepEqual(Array.from(buf.subarray(0, 10)), [0xff, 0xff, 0x41, 0x49, 0x52, 0x31, 0, 0, 0xff, 0xff]);
  assert.equal(readFixedAscii(buf, 2, 6), 'AIR1\0\0');
  assert.equal(readFixedAscii(buf, 2, 4), 'AIR1');

  writeFixedAscii(buf, 'XY', 3, 4);
  assert.equal(readFixedAscii(buf, 4, 3), 'XY\0');

  writeFixedAscii(buf, 8, 'TOOLONG', 4);
  assert.equal(readFixedAscii(buf, 8, 4), 'TOOL');

  writeFixedAscii(buf, 0, 'LK2\0', 4);
  assert.equal(readFixedAscii(buf, 0, 4), 'LK2\0');

  assert.throws(() => writeFixedAscii(buf, 0, '中', 4), /non-ASCII/i);
  assert.throws(() => writeFixedAscii(buf, 14, 'ABCD', 4), /out of bounds/i);
  assert.throws(() => readFixedAscii(buf, 14, 4), /out of bounds/i);
});

test('bytes.mjs codecs run with globalThis.TextEncoder/TextDecoder set to undefined and restore globals', async () => {
  const sourcePath = new URL('../../src/ir/bytes.mjs', import.meta.url);
  const sourceText = readFileSync(sourcePath, 'utf8');
  assert.equal(sourceText.includes('TextEncoder'), false, 'bytes.mjs must not reference TextEncoder');
  assert.equal(sourceText.includes('TextDecoder'), false, 'bytes.mjs must not reference TextDecoder');

  const taggedSource = `${sourceText}\n// sandbox-isolated-${Date.now()}-${Math.random()}\n`;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(taggedSource, 'utf8').toString('base64')}`;

  const savedEncoder = globalThis.TextEncoder;
  const savedDecoder = globalThis.TextDecoder;
  assert.equal(typeof savedEncoder, 'function');
  assert.equal(typeof savedDecoder, 'function');

  try {
    globalThis.TextEncoder = undefined;
    globalThis.TextDecoder = undefined;
    assert.equal(globalThis.TextEncoder, undefined);
    assert.equal(globalThis.TextDecoder, undefined);

    const m = await import(dataUrl);
    const roundTrip = '沙箱内无原生编码器：中文 + emoji 🐑🎲🚀 + ASCII';
    const utf8 = m.encodeUtf8(roundTrip);
    assert.equal(m.decodeUtf8(utf8), roundTrip);
    assert.equal(m.decodeUtf8(Uint8Array.of(0xff, 0xe4, 0xb8)), '\ufffd\ufffd');
    assert.deepEqual(Array.from(m.encodeUtf8('\ud800')), [0xef, 0xbf, 0xbd]);

    for (const v of U32_BOUNDARIES) {
      assert.equal(m.readVarint5(m.writeVarint5(v)), v);
      assert.equal(m.readVarint(m.encodeVarint(v)).value, v);
    }

    const writer = new m.ByteWriter(4);
    writer.u8(0x5a).u16(0xbeef).i32(-7).u32(0xfedcba98).f32(2.5).f64(-0.75).varint(16384).varint5(268435455).utf8('wx😀').fixedAscii('AIR1', 4).utf16('中🐑');
    const reader = new m.ByteReader(writer.toUint8Array());
    assert.equal(reader.u8(), 0x5a);
    assert.equal(reader.u16(), 0xbeef);
    assert.equal(reader.i32(), -7);
    assert.equal(reader.u32(), 0xfedcba98);
    assert.equal(reader.f32(), 2.5);
    assert.equal(reader.f64(), -0.75);
    assert.equal(reader.varint(), 16384);
    assert.equal(reader.varint5(), 268435455);
    assert.equal(reader.utf8(), 'wx😀');
    assert.equal(reader.fixedAscii(4), 'AIR1');
    assert.equal(reader.utf16(3), '中🐑');

    const units = m.encodeUtf16Units('UTF16🐑');
    assert.equal(m.decodeUtf16Units(units), 'UTF16🐑');
    m.writeFixedAscii(writer.bytes, 0, 'TEST', 4);
    assert.equal(m.readFixedAscii(writer.bytes, 0, 4), 'TEST');
  } finally {
    globalThis.TextEncoder = savedEncoder;
    globalThis.TextDecoder = savedDecoder;
  }

  assert.equal(globalThis.TextEncoder, savedEncoder, 'TextEncoder global restored');
  assert.equal(globalThis.TextDecoder, savedDecoder, 'TextDecoder global restored');
  assert.equal(new globalThis.TextDecoder().decode(globalThis.TextEncoder ? new globalThis.TextEncoder().encode('恢复') : Uint8Array.of()), '恢复');
});
