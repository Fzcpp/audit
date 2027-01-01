import test from 'node:test';
import assert from 'node:assert/strict';

import {
  asv2ToUst1,
  decodeUst1,
  decodeUst1Clearable,
  encodeUst1,
  ust1ToAsv2,
  validateUst1,
} from '../../src/air-contracts/ust1-codec.mjs';

const emptyTables = () => ({
  gradients: [],
  shadows: [],
  transforms: [],
  clipShapes: [],
  filters: [],
  backdropFilters: [],
  backgroundLayers: [],
  gridTracks: [],
  animations: [],
  textExtras: [],
  tableStyles: [],
  images: [],
});

const stream = (styleCount) => encodeUst1({ tables: emptyTables(), strings: [], styleCount });

function bytesEqual(a, b, label) {
  assert.equal(a.length, b.length, `${label}: byte lengths differ`);
  for (let i = 0; i < a.length; i += 1) assert.equal(a[i], b[i], `${label}: byte ${i} differs`);
}

test('M659 repeated decode of identical bytes returns deep-equal, independent results', () => {
  const bytes = stream(5);
  const first = decodeUst1(bytes);
  const second = decodeUst1(bytes);
  assert.deepEqual(second, first);
  assert.notEqual(second, first, 'memo hits must not hand out the same top-level object');
  assert.notEqual(second.header, first.header);
  assert.notEqual(second.directory, first.directory);
  assert.notEqual(second.tables, first.tables);
  assert.notEqual(second.strings, first.strings);
  assert.equal(first.styleCount, 5);
  assert.equal(first.header.styleCount, 5);
  assert.equal(first.directory.length, 12);
});

test('M659 mutating a decoded result never leaks into later memo hits', () => {
  const bytes = stream(7);
  const first = decodeUst1(bytes);
  first.styleCount = 999;
  first.header.magic = 0;
  first.strings.push('mutated');
  first.directory[0].kind = 77;
  first.tables.gradients.push({ bogus: true });

  const second = decodeUst1(bytes);
  assert.equal(second.styleCount, 7);
  assert.equal(second.header.magic, 0x31545355);
  assert.deepEqual(second.strings, []);
  assert.equal(second.directory[0].kind, 0);
  assert.deepEqual(second.tables.gradients, []);

  // Template stored by the cache must itself be immutable.
  const third = decodeUst1(bytes);
  assert.deepEqual(third, decodeUst1(stream(7)));
});

test('M659 in-place byte mutation invalidates the cache and never serves stale data', () => {
  const a = stream(1);
  const b = stream(2);
  assert.equal(a.length, b.length, 'fixture streams must share a byte length');
  const first = decodeUst1(a);
  assert.equal(first.styleCount, 1);

  // Overwrite the same Uint8Array in place with a different valid stream.
  a.set(b);
  const second = decodeUst1(a);
  assert.equal(second.styleCount, 2);
  assert.equal(second.header.styleCount, 2);
  assert.notEqual(second.styleCount, first.styleCount);

  // And back again, in place, on the same buffer.
  a.set(stream(1));
  const third = decodeUst1(a);
  assert.equal(third.styleCount, 1);
});

test('M659 single-byte in-place tampering fails checksum instead of hitting the memo', () => {
  const bytes = stream(3);
  const decoded = decodeUst1(bytes);
  assert.equal(decoded.styleCount, 3);

  const tampered = bytes.slice();
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decodeUst1(tampered), /decodeUst1: checksum mismatch/);
  assert.throws(() => decodeUst1(tampered), /decodeUst1: checksum mismatch/);

  // Mutating the original buffer in place also bypasses the cached entry.
  bytes[bytes.length - 4] ^= 0x01;
  assert.throws(() => decodeUst1(bytes), /decodeUst1: checksum mismatch/);
});

test('M659 invalid input is never cached as a successful decode', () => {
  const bad = stream(4);
  bad[0] ^= 0xff;
  assert.throws(() => decodeUst1(bad), /decodeUst1: bad UST1 magic/);
  assert.throws(() => decodeUst1(bad), /decodeUst1: bad UST1 magic/);
  assert.equal(validateUst1(bad).valid, false);
  assert.equal(validateUst1(bad).valid, false);
});

test('M659 more than 32 distinct streams stay correct while the cache stays bounded', () => {
  const streams = [];
  const expected = [];
  for (let i = 0; i < 48; i += 1) {
    const bytes = stream(i + 1);
    streams.push(bytes);
    expected.push(decodeUst1(bytes));
  }
  for (let i = 0; i < streams.length; i += 1) {
    const decoded = decodeUst1(streams[i]);
    assert.deepEqual(decoded, expected[i]);
    assert.equal(decoded.styleCount, i + 1);
  }
  // The earliest entries were evicted; re-decoding them must still be exact.
  const firstAgain = decodeUst1(streams[0]);
  assert.deepEqual(firstAgain, expected[0]);
});

test('M659 memo hits preserve round-trip byte identity and clearable/validate paths', () => {
  const bytes = stream(6);
  const decoded = decodeUst1(bytes);
  bytesEqual(encodeUst1(decoded), bytes, 'round-trip');
  bytesEqual(encodeUst1(decodeUst1(bytes)), bytes, 'memo-hit round-trip');
  assert.deepEqual(decodeUst1Clearable(bytes), decoded);
  assert.deepEqual(validateUst1(bytes).decoded, decoded);
  assert.equal(decodeUst1Clearable(new Uint8Array(0)), null);
});

test('M659 offset and unaligned views share exact decode semantics with the memo', () => {
  const bytes = stream(8);
  const decoded = decodeUst1(bytes);

  const aligned = new Uint8Array(bytes.length + 8);
  aligned.set(bytes, 4);
  assert.deepEqual(decodeUst1(aligned.subarray(4, 4 + bytes.length)), decoded);

  const unaligned = new Uint8Array(bytes.length + 5);
  unaligned.set(bytes, 1);
  const view = unaligned.subarray(1, 1 + bytes.length);
  assert.deepEqual(decodeUst1(view), decoded);
  assert.deepEqual(decodeUst1(view), decoded);

  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  assert.deepEqual(decodeUst1(arrayBuffer), decoded);
});

test('M659 ASV2 translation through memoized decode is stable across repeats', () => {
  const bytes = stream(9);
  const first = ust1ToAsv2(bytes);
  const second = ust1ToAsv2(bytes);
  assert.deepEqual(second, first);
  const back = asv2ToUst1(first, { styleCount: 9 });
  bytesEqual(back, bytes, 'asv2 round-trip');
  const fromBytes = ust1ToAsv2(encodeUst1(decodeUst1(bytes)));
  assert.deepEqual(fromBytes, first);
});
