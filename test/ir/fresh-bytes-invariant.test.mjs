import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ByteReader,
  ByteWriter,
  writeFixedAscii,
  readFixedAscii,
} from '../../src/ir/bytes.mjs';

test('writeFixedAscii rejects non-ASCII without mutating the target window', () => {
  const buf = new Uint8Array(8).fill(0xff);
  assert.throws(() => writeFixedAscii(buf, 0, 'A中', 4), /non-ASCII/i);
  assert.deepEqual(Array.from(buf), Array(8).fill(0xff), 'failed write must not leave a prefix behind');

  const offsetBuf = new Uint8Array(10).fill(0xff);
  assert.throws(() => writeFixedAscii(offsetBuf, 2, 'AB中D', 6), /non-ASCII/i);
  assert.deepEqual(Array.from(offsetBuf), Array(10).fill(0xff));

  // A non-ASCII char beyond the fixed width is not written, so it stays unchecked.
  writeFixedAscii(buf, 0, 'TOOLONG中', 4);
  assert.equal(readFixedAscii(buf, 0, 4), 'TOOL');
});

test('ByteReader.utf8 restores the offset when the length-prefixed payload is truncated', () => {
  const writer = new ByteWriter(16);
  writer.varint(10); // declares 10 payload bytes...
  writer.raw(Uint8Array.of(65, 66)); // ...but only 2 follow
  const reader = new ByteReader(writer.toUint8Array());
  assert.throws(() => reader.utf8(), RangeError);
  assert.equal(reader.offset, 0, 'failed utf8() must not advance past the length varint');

  // A truncated length varint (unterminated) also leaves the offset untouched.
  const truncated = new ByteReader(Uint8Array.of(0x80));
  assert.throws(() => truncated.utf8(), RangeError);
  assert.equal(truncated.offset, 0);
});

test('ByteWriter.reserve rejects non-integer, negative and non-finite extras without growing spuriously', () => {
  for (const bad of [NaN, Infinity, -Infinity, -1, 1.5, '5', null, undefined, {}]) {
    const writer = new ByteWriter(4);
    writer.u8(1);
    assert.throws(() => writer.reserve(bad), RangeError, `reserve(${String(bad)})`);
    assert.equal(writer.capacity, 4, 'rejected reserve must not change capacity');
    assert.equal(writer.length, 1);
  }

  const writer = new ByteWriter(4);
  writer.reserve(0);
  writer.reserve(4);
  assert.equal(writer.capacity, 4, 'in-capacity reserve is a no-op');
  writer.reserve(5);
  assert.equal(writer.capacity, 16, 'reserve at least doubles capacity and covers the needed length');
});
