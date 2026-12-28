import test from 'node:test';
import assert from 'node:assert/strict';

import { compileStyleDelta } from '../../src/field-mapper/style-to-slots.mjs';
import { applySlotOps } from '../../src/ir/slots.mjs';
import { decodePrimParam, encodePrimParam, PRIM_MODE } from '../../src/field-mapper/vec-layout.mjs';

// Round-1 review (P1-1, P1-2) regression tests. Both original guards narrowed
// the public contract: SET_VISIBLE alignment hardcoded 2 bytes (rejecting
// valid odd u8 visible offsets) and fillPrimParam was capped at [0, 255]
// (rejecting the module's own encodePrimParam(FILL, subFlags>0) = 256*subFlags
// encodings). PRIM_MODE.FILL === 0 is exactly why the [0, 255] cap masked the
// bug: with subFlags defaulting to 0 the fallback stayed inside [0, 255].

test('M1099 r1 P1-1: u8 visible odd byte offsets (@1, @3) compile and round-trip via applySlotOps', () => {
  for (const offset of [1, 3]) {
    const r = compileStyleDelta(
      { visibility: 'hidden' },
      { poolByteOffset: 1000, visibleByteOffset: offset, visibleBytesPerElement: 1 },
    );
    assert.deepEqual(r.ops, [[5, offset, 0]], `offset ${offset} emits SET_VISIBLE@offset`);
    assert.deepEqual(r.dirtyRanges, [{ start: 1000 + offset, end: 1000 + offset + 1 }], `offset ${offset} dirty range is 1 byte`);
    const u8 = new Uint8Array(8).fill(7);
    applySlotOps({ visible: u8, poolByteOffset: 1000 }, r.ops, []);
    assert.equal(u8[offset], 0, `offset ${offset} slot cleared`);
    assert.equal(u8[offset === 1 ? 2 : 2], 7, 'neighbouring slot untouched');
  }
});

test('M1099 r1 P1-1: u8 visible odd offsets also accepted non-strict (no error recorded)', () => {
  const r = compileStyleDelta(
    { visibility: 'hidden' },
    { strict: false, visibleByteOffset: 3, visibleBytesPerElement: 1 },
  );
  assert.equal(r.errors.length, 0);
  assert.deepEqual(r.ops, [[5, 3, 0]]);
});

test('M1099 r1 P1-1: u16 visible odd offsets still rejected (strict throws, non-strict records error)', () => {
  assert.throws(
    () => compileStyleDelta({ visibility: 'hidden' }, { visibleByteOffset: 1, visibleBytesPerElement: 2 }),
    (err) => err instanceof RangeError && /SET_VISIBLE@1/.test(err.message) && /2-byte aligned/.test(err.message),
  );
  const relaxed = compileStyleDelta(
    { visibility: 'hidden' },
    { strict: false, visibleByteOffset: 1, visibleBytesPerElement: 2 },
  );
  assert.equal(relaxed.ops.length, 0);
  assert.ok(relaxed.errors.length >= 1);
  for (const range of relaxed.dirtyRanges) assert.ok(range.start >= 0 && range.end > range.start);
});

test('M1099 r1 P1-1: border-visible path honours bpe 1 at odd offset and rejects at bpe 2', () => {
  const hidden = compileStyleDelta(
    { 'border-style': 'none' },
    { ctx: { borderVisibleByteOffset: 1, visibleBytesPerElement: 1 } },
  );
  assert.deepEqual(hidden.ops, [[5, 1, 0]]);

  const solid = compileStyleDelta(
    { 'border-style': 'solid' },
    { ctx: { borderVisibleByteOffset: 3, visibleBytesPerElement: 1 } },
  );
  assert.ok(solid.ops.some((op) => op[0] === 5 && op[1] === 3 && op[2] === 1), 'ring restore visible write at odd u8 offset');
  const u8 = new Uint8Array(8);
  applySlotOps({ visible: u8, poolByteOffset: 0 }, solid.ops.filter((op) => op[0] === 5), []);
  assert.equal(u8[3], 1);

  assert.throws(
    () => compileStyleDelta(
      { 'border-style': 'none' },
      { ctx: { borderVisibleByteOffset: 1, visibleBytesPerElement: 2 } },
    ),
    (err) => err instanceof RangeError && /SET_VISIBLE@1/.test(err.message) && /2-byte aligned/.test(err.message),
  );
});

test('M1099 r1 P1-2: ctx.subFlags=1 yields fillPrimParam 256 decoding to FILL/subFlags 1', () => {
  assert.equal(PRIM_MODE.FILL, 0, 'FILL is 0, so encodePrimParam(FILL, 1) = 256 > 255 exposes the old cap');
  assert.equal(encodePrimParam(PRIM_MODE.FILL, 1), 256);
  const r = compileStyleDelta({ 'background-image': 'none' }, { ctx: { subFlags: 1 } });
  const prim = r.ops.find((op) => op[1] === 44);
  assert.ok(prim, 'primParam write present');
  assert.equal(prim[2], 256);
  assert.deepEqual(decodePrimParam(prim[2]), { primMode: 0, subFlags: 1 });
});

test('M1099 r1 P1-2: explicit encodable fillPrimParam values 256 and 65295 accepted', () => {
  for (const value of [256, 65539 % 65296, 65295]) {
    const r = compileStyleDelta({ 'background-image': 'none' }, { fillPrimParam: value });
    const prim = r.ops.find((op) => op[1] === 44);
    assert.ok(prim, `fillPrimParam=${value} writes primParam`);
    assert.equal(prim[2], value);
    assert.equal(decodePrimParam(value).primMode, value % 256);
  }
});

test('M1099 r1 P1-2: unencodable fillPrimParam values (-1, 1.5, 65296, NaN) rejected', () => {
  for (const bad of [-1, 1.5, 65296, NaN, Infinity]) {
    assert.throws(
      () => compileStyleDelta({ 'background-image': 'none' }, { fillPrimParam: bad }),
      (err) => err instanceof RangeError && /fillPrimParam/.test(err.message) && /\[0, 65295\]/.test(err.message),
      `fillPrimParam=${bad}`,
    );
  }
});
