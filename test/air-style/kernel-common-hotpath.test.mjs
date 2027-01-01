import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ByteReader,
  ByteWriter,
  bitsFromF32,
  f32FromBits,
  hexToBytes,
  u32ArraysEqual,
} from '../../src/air-style/kernel-common.mjs';

function hexOf(bytes) {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

test('hexToBytes decodes upper/lower/mixed hex and is repeatable', () => {
  assert.equal(hexOf(hexToBytes('00ff7a10')), '00ff7a10');
  assert.equal(hexOf(hexToBytes('00FF7A10')), '00ff7a10');
  assert.equal(hexOf(hexToBytes('aBcDeF09')), 'abcdef09');
  assert.equal(hexToBytes('').length, 0);
  assert.equal(hexToBytes('abc').length, 1);
  assert.equal(hexOf(hexToBytes('abc')), 'ab');

  for (let i = 0; i < 64; i += 1) {
    assert.equal(hexOf(hexToBytes('deadBEEF01')), 'deadbeef01');
  }
});

test('hexToBytes memo stays isolated from caller mutation and odd inputs', () => {
  const first = hexToBytes('deadbeef');
  assert.equal(hexOf(first), 'deadbeef');
  first.fill(0);
  const second = hexToBytes('deadbeef');
  assert.equal(hexOf(second), 'deadbeef');
  assert.notEqual(first, second);

  const longHex = 'ab'.repeat(400);
  const longA = hexToBytes(longHex);
  longA[0] = 0;
  assert.equal(hexToBytes(longHex)[0], 0xab);

  for (let i = 0; i < 300; i += 1) {
    const h = (0x1000 + i).toString(16);
    assert.equal(hexOf(hexToBytes(h)), h);
  }
  assert.equal(hexOf(hexToBytes('1a2b')), '1a2b');
  assert.equal(hexOf(hexToBytes('0000')), '0000');
});

test('f32FromBits / bitsFromF32 round-trip without shared scratch corruption', () => {
  const samples = [0, 1, -1, 0.5, Math.PI, 1e-30, -3.75];
  for (const value of samples) {
    const bits = bitsFromF32(value);
    assert.equal(f32FromBits(bits), Math.fround(value));
  }
  assert.equal(bitsFromF32(0), 0);
  assert.equal(bitsFromF32(1), 0x3f800000);
  assert.equal(bitsFromF32(-0), 0x80000000);
  const nanBits = 0x7fc00000;
  assert.ok(Number.isNaN(f32FromBits(nanBits)));
  const interleaved = [bitsFromF32(2), bitsFromF32(3), bitsFromF32(4)];
  assert.deepEqual(interleaved.map(f32FromBits), [2, 3, 4]);
  assert.throws(() => bitsFromF32(Symbol('x')), TypeError);
});

test('ByteWriter f64 matches DataView layout for many offsets', () => {
  for (let pad = 0; pad < 9; pad += 1) {
    const w = new ByteWriter(16);
    for (let i = 0; i < pad; i += 1) w.u8(i);
    const values = [0, 1.5, -2.25, Number.MIN_VALUE, Number.MAX_VALUE, -0, Math.PI];
    for (const v of values) w.f64(v);
    const expected = new Uint8Array(pad + values.length * 8);
    const dv = new DataView(expected.buffer);
    for (let i = 0; i < pad; i += 1) expected[i] = i;
    values.forEach((v, idx) => dv.setFloat64(pad + idx * 8, Number(v), true));
    assert.deepEqual(Buffer.from(w.toUint8Array()), Buffer.from(expected));
  }
  const w = new ByteWriter(4);
  w.f64(1.5);
  w.f64(-0.125);
  const r = new ByteReader(w.toUint8Array(), (msg) => new Error(msg));
  assert.equal(r.f64('a'), 1.5);
  assert.equal(r.f64('b'), -0.125);
  assert.equal(r.remaining, 0);
});

test('ByteWriter/ByteReader ascii and string round-trip including multi-chunk text', () => {
  const w = new ByteWriter(16);
  w.ascii('hello-world');
  const big = 'x\u4e2d\u6587\u{1F600}y'.repeat(1500);
  w.string('short');
  w.string(big);
  w.string('');
  const bytes = w.toUint8Array();
  const r = new ByteReader(bytes, (msg) => new Error(msg));
  assert.equal(r.ascii(11, 'ascii'), 'hello-world');
  assert.equal(r.string('s1'), 'short');
  assert.equal(r.string('s2'), big);
  assert.equal(r.string('s3'), '');
  assert.equal(r.remaining, 0);
});

test('ByteReader ascii/string boundaries: zero length, chunks, truncation', () => {
  const w = new ByteWriter(8);
  w.ascii('');
  w.string('');
  w.string('a'.repeat(2048));
  w.string('b'.repeat(2049));
  w.string('\u00ff\u0080\u0000\u0100');
  const r = new ByteReader(w.toUint8Array(), (msg, info) => Object.assign(new Error(msg), info));
  assert.equal(r.ascii(0, 'empty'), '');
  assert.equal(r.string('z'), '');
  assert.equal(r.string('c1'), 'a'.repeat(2048));
  assert.equal(r.string('c2'), 'b'.repeat(2049));
  assert.equal(r.string('u'), '\u00ff\u0080\u0000\u0100');
  assert.equal(r.remaining, 0);

  const short = new ByteWriter(8);
  short.u32(3);
  short.u8(65);
  const rr = new ByteReader(short.toUint8Array(), (msg, info) => Object.assign(new Error(msg), info));
  assert.throws(() => rr.string('trunc'), (err) => err.field === 'trunc');
  const ra = new ByteReader(new Uint8Array([1, 2]), (msg) => new Error(msg));
  assert.throws(() => ra.ascii(3, 'ascii'), /truncated ascii/);
});

test('u32ArraysEqual remains exact and allocation-free of mutation', () => {
  const a = new Uint32Array([1, 2, 3]);
  const b = new Uint32Array([1, 2, 3]);
  assert.equal(u32ArraysEqual(a, b), true);
  assert.equal(u32ArraysEqual(a, a), true);
  assert.equal(u32ArraysEqual(a, new Uint32Array([1, 2, 4])), false);
  assert.equal(u32ArraysEqual(a, new Uint32Array([1, 2])), false);
  assert.equal(u32ArraysEqual(null, b), false);
});
