import test from 'node:test';
import assert from 'node:assert/strict';

import { ByteWriter } from '../../src/ir/bytes.mjs';
import { APPLY_STATE_PATCH, PATCH_VALUE_TYPES } from '../../src/ir/slots.mjs';
import {
  collectEntriesFromOps,
  collectStatePatchEntries,
  decodeAndValidatePatchEntries,
  validatePatchWrite,
  writePatchEntry,
} from '../../src/ir-loader/patch-codec.mjs';

const P = PATCH_VALUE_TYPES;
const STRIDE = 16;

function sentinelBuffer(byteLength, seed = 0) {
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i += 1) {
    // Nonzero position-dependent sentinel: a stray write of 0 onto a neighbor
    // is as visible as a stray payload byte.
    bytes[i] = ((i * 37 + seed * 17 + 5) % 255) + 1;
  }
  return bytes;
}

function diffIndices(before, after) {
  assert.equal(before.byteLength, after.byteLength, 'buffer length must not change');
  const indices = [];
  for (let i = 0; i < before.byteLength; i += 1) {
    if (before[i] !== after[i]) indices.push(i);
  }
  return indices;
}

function patchSlotInPlace(opsBuffer, slotIndex, entry) {
  const start = slotIndex * STRIDE;
  const view = opsBuffer.subarray(start, start + STRIDE);
  // Fixed 16-byte writer aliasing the slot window: any overrun throws instead
  // of silently growing a copy.
  const writer = new ByteWriter(view);
  writePatchEntry(writer, entry);
  assert.equal(writer.length, STRIDE, 'one patch entry must occupy exactly one 16-byte slot');
  return opsBuffer;
}

const SAMPLE_ENTRIES = [
  { byteOffset: 0, valueTypeCode: P.F32, value: -12.5 },
  { byteOffset: 4, valueTypeCode: P.U32, value: 0x11223344 },
  { byteOffset: 0, valueTypeCode: P.I32, value: -123456 },
  { byteOffset: 2, valueTypeCode: P.U16, value: 0xbeef },
  { byteOffset: 6, valueTypeCode: P.I16, value: -2 },
  { byteOffset: 1, valueTypeCode: P.U8, value: 0xab },
  { byteOffset: 8, valueTypeCode: P.F32, value: 3.25 },
];

test('isolated-slots: patching slot k in a sentinel-filled ops buffer changes only slot k bytes', () => {
  const slotCount = SAMPLE_ENTRIES.length;
  const base = sentinelBuffer(slotCount * STRIDE, 1);

  for (let k = 0; k < slotCount; k += 1) {
    const work = base.slice();
    patchSlotInPlace(work, k, SAMPLE_ENTRIES[k]);
    const diff = diffIndices(base, work);
    assert.ok(diff.length > 0, `slot ${k} patch must write bytes`);
    for (const idx of diff) {
      assert.ok(idx >= k * STRIDE && idx < (k + 1) * STRIDE, `slot ${k} patch leaked to byte ${idx}`);
    }
  }

  // Same isolation check against a fully valid buffer so every untouched slot
  // is also verified at the decoded level.
  const writer = new ByteWriter(slotCount * STRIDE);
  for (const entry of SAMPLE_ENTRIES) writePatchEntry(writer, entry);
  const original = writer.toUint8Array();
  assert.equal(original.byteLength, slotCount * STRIDE);
  const beforeDecoded = decodeAndValidatePatchEntries(original, 0, slotCount, 't');
  assert.deepEqual(
    beforeDecoded,
    [
      [0, P.F32, -12.5],
      [4, P.U32, 0x11223344],
      [0, P.I32, -123456],
      [2, P.U16, 0xbeef],
      [6, P.I16, -2],
      [1, P.U8, 0xab],
      [8, P.F32, 3.25],
    ],
  );

  const replacement = { byteOffset: 4, valueTypeCode: P.U32, value: 0x55667788 };
  for (let k = 0; k < slotCount; k += 1) {
    const work = original.slice();
    patchSlotInPlace(work, k, replacement);
    const diff = diffIndices(original, work);
    assert.ok(diff.length > 0);
    for (const idx of diff) {
      assert.ok(idx >= k * STRIDE && idx < (k + 1) * STRIDE, `slot ${k} patch leaked to byte ${idx}`);
    }
    const decoded = decodeAndValidatePatchEntries(work, 0, slotCount, 't');
    for (let j = 0; j < slotCount; j += 1) {
      if (j === k) assert.deepEqual(decoded[j], [4, P.U32, 0x55667788]);
      else assert.deepEqual(decoded[j], beforeDecoded[j], `slot ${j} changed when patching slot ${k}`);
    }
  }
});

test('isolated-slots: boundary slots (first and last) never write past the ops buffer or into guard bytes', () => {
  const slotCount = 4;
  const guard = 8;
  const backing = sentinelBuffer(guard + slotCount * STRIDE + guard, 2);
  const ops = backing.subarray(guard, guard + slotCount * STRIDE);

  const initial = new ByteWriter(slotCount * STRIDE);
  for (let i = 0; i < slotCount; i += 1) {
    writePatchEntry(initial, { byteOffset: (i % 2) * 4, valueTypeCode: P.U32, value: 100 + i });
  }
  ops.set(initial.toUint8Array());
  const snapshot = backing.slice();
  const guardBefore = snapshot.slice(0, guard);
  const guardAfter = snapshot.slice(guard + slotCount * STRIDE);

  patchSlotInPlace(ops, 0, { byteOffset: 0, valueTypeCode: P.U8, value: 0xff });
  patchSlotInPlace(ops, slotCount - 1, { byteOffset: 4, valueTypeCode: P.F32, value: 1.5 });

  assert.deepEqual(Array.from(backing.subarray(0, guard)), Array.from(guardBefore), 'prefix guard bytes must stay untouched');
  assert.deepEqual(
    Array.from(backing.subarray(guard + slotCount * STRIDE)),
    Array.from(guardAfter),
    'suffix guard bytes must stay untouched (no write past buffer end)',
  );
  for (const idx of diffIndices(snapshot, backing)) {
    const rel = idx - guard;
    const inFirst = rel >= 0 && rel < STRIDE;
    const inLast = rel >= (slotCount - 1) * STRIDE && rel < slotCount * STRIDE;
    assert.ok(inFirst || inLast, `boundary patch touched byte ${rel} outside slots 0 and ${slotCount - 1}`);
  }

  const decoded = decodeAndValidatePatchEntries(ops, 0, slotCount, 't');
  assert.deepEqual(decoded[0], [0, P.U8, 0xff]);
  assert.deepEqual(decoded[slotCount - 1], [4, P.F32, 1.5]);
  for (let i = 1; i < slotCount - 1; i += 1) {
    assert.deepEqual(decoded[i], [(i % 2) * 4, P.U32, 100 + i]);
  }

  // Exact-fit window for the last slot; claiming one more entry runs past the
  // view end even though the backing buffer has guard bytes after it.
  assert.deepEqual(decodeAndValidatePatchEntries(ops, (slotCount - 1) * STRIDE, 1, 't'), [[4, P.F32, 1.5]]);
  assert.throws(() => decodeAndValidatePatchEntries(ops, (slotCount - 1) * STRIDE, 2, 't'), /out of bounds/);
  assert.throws(() => decodeAndValidatePatchEntries(ops, slotCount * STRIDE, 1, 't'), /out of bounds/);
  assert.deepEqual(decodeAndValidatePatchEntries(ops, slotCount * STRIDE, 0, 't'), []);

  // A fixed 16-byte writer for a lone boundary slot fills exactly to the end.
  const exact = new Uint8Array(STRIDE).fill(0xee);
  patchSlotInPlace(exact, 0, { byteOffset: 2, valueTypeCode: P.U16, value: 0x1234 });
  assert.deepEqual(Array.from(exact), [2, 0, 0, 0, 4, 0, 0, 0, 0x34, 0x12, 0, 0, 0, 0, 0, 0]);
});

test('isolated-slots: rewriting a slot with a narrower type zeroes stale payload/reserved bytes (no leftover)', () => {
  // Wide entry fills every payload byte with nonzero data, like a longer
  // string in a reused buffer.
  const slot = new Uint8Array(STRIDE).fill(0xff);
  patchSlotInPlace(slot, 0, { byteOffset: 4, valueTypeCode: P.U32, value: 0xdeadbeef });
  assert.deepEqual(Array.from(slot), [4, 0, 0, 0, 2, 0, 0, 0, 0xef, 0xbe, 0xad, 0xde, 0, 0, 0, 0]);

  // Rewrite in place with a short u8 entry: bytes 9..15 must be zero, not
  // leftover 0xbe/0xad/0xde/0xff from the previous wider entry.
  patchSlotInPlace(slot, 0, { byteOffset: 1, valueTypeCode: P.U8, value: 0x11 });
  assert.deepEqual(Array.from(slot), [1, 0, 0, 0, 5, 0, 0, 0, 0x11, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(decodeAndValidatePatchEntries(slot, 0, 1, 't'), [[1, P.U8, 0x11]]);

  // Repeated width changes on the same 16 bytes; decode rejects nonzero
  // reserved bytes, so a leftover byte would throw instead of decoding.
  const sequence = [
    [{ byteOffset: 2, valueTypeCode: P.I16, value: -2 }, [2, P.I16, -2]],
    [{ byteOffset: 0, valueTypeCode: P.U16, value: 0x0102 }, [0, P.U16, 0x0102]],
    [{ byteOffset: 0, valueTypeCode: P.I32, value: -123456 }, [0, P.I32, -123456]],
    [{ byteOffset: 8, valueTypeCode: P.F32, value: -1.25 }, [8, P.F32, -1.25]],
    [{ byteOffset: 0, valueTypeCode: P.U8, value: 0x7f }, [0, P.U8, 0x7f]],
  ];
  for (const [entry, expected] of sequence) {
    patchSlotInPlace(slot, 0, entry);
    assert.deepEqual(decodeAndValidatePatchEntries(slot, 0, 1, 't'), [expected]);
    assert.deepEqual(Array.from(slot.subarray(12, 16)), [0, 0, 0, 0], 'reserved bytes must stay zero after rewrite');
  }

  // Shorter then wider: the new payload is fully written, never truncated.
  patchSlotInPlace(slot, 0, { byteOffset: 0, valueTypeCode: P.U8, value: 0x5a });
  patchSlotInPlace(slot, 0, { byteOffset: 0, valueTypeCode: P.U32, value: 0x0a0b0c0d });
  assert.deepEqual(Array.from(slot.subarray(8, 12)), [0x0d, 0x0c, 0x0b, 0x0a]);
  assert.deepEqual(decodeAndValidatePatchEntries(slot, 0, 1, 't'), [[0, P.U32, 0x0a0b0c0d]]);
});

test('isolated-slots: slot byteOffset is bounded to the u32 entry field width (no late write failure)', () => {
  // The format stores slotByteOffsetInPool as u32; validation must reject
  // offsets that cannot be encoded instead of letting writePatchEntry fail
  // late inside ByteWriter with a generic error.
  assert.equal(validatePatchWrite(P.U8, 0xffffffff, 1, 't').byteOffset, 0xffffffff);
  assert.equal(validatePatchWrite(P.U32, 0xfffffffc, 1, 't').byteOffset, 0xfffffffc);
  for (const huge of [0x100000000, 0x100000004, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => validatePatchWrite(P.U8, huge, 1, 't'), /u32/);
  }
  assert.throws(() => validatePatchWrite(P.U32, 0x100000000, 1, 't'), /u32/);
  assert.throws(() => validatePatchWrite(P.U16, 0x100000002, 1, 't'), /u32/);

  // Collectors reject at collect time, including rebased APPLY_STATE_PATCH offsets.
  assert.throws(() => collectStatePatchEntries({ patches: [[0x100000000, 'u8', 1]] }), /u32/);
  assert.throws(
    () => collectEntriesFromOps([{ op: APPLY_STATE_PATCH, instanceByteOffset: 0x100000000, patches: [[0, 'u8', 1]] }]),
    /u32/,
  );
  assert.throws(
    () => collectEntriesFromOps([[APPLY_STATE_PATCH, 0x100000000, [[0, 'u8', 1]]]]),
    /u32/,
  );

  // writePatchEntry rejects before appending any byte.
  const writer = new ByteWriter(64);
  assert.throws(() => writePatchEntry(writer, { byteOffset: 0x100000000, valueTypeCode: P.U32, value: 1 }), /u32/);
  assert.equal(writer.length, 0, 'failed write must not leave a partial record');

  // Largest encodable offsets round-trip through the little-endian u32 header.
  const edge = new ByteWriter(32);
  writePatchEntry(edge, { byteOffset: 0xfffffffc, valueTypeCode: P.U32, value: 0x01020304 });
  writePatchEntry(edge, { byteOffset: 0xffffffff, valueTypeCode: P.U8, value: 9 });
  const bytes = edge.toUint8Array();
  assert.deepEqual(Array.from(bytes.subarray(0, 4)), [0xfc, 0xff, 0xff, 0xff]);
  assert.deepEqual(Array.from(bytes.subarray(16, 20)), [0xff, 0xff, 0xff, 0xff]);
  assert.deepEqual(decodeAndValidatePatchEntries(bytes, 0, 2, 't'), [
    [0xfffffffc, P.U32, 0x01020304],
    [0xffffffff, P.U8, 9],
  ]);
});

test('isolated-slots: decode reads offsets relative to the ops view, not the backing ArrayBuffer', () => {
  const slotCount = 3;
  const prefix = 12;
  const suffix = 20;
  const backing = sentinelBuffer(prefix + slotCount * STRIDE + suffix, 3);
  const ops = backing.subarray(prefix, prefix + slotCount * STRIDE);
  const writer = new ByteWriter(slotCount * STRIDE);
  writePatchEntry(writer, { byteOffset: 0, valueTypeCode: P.U8, value: 7 });
  writePatchEntry(writer, { byteOffset: 4, valueTypeCode: P.F32, value: 2.5 });
  writePatchEntry(writer, { byteOffset: 2, valueTypeCode: P.I16, value: -3 });
  ops.set(writer.toUint8Array());
  const before = backing.slice();

  assert.deepEqual(decodeAndValidatePatchEntries(ops, 0, slotCount, 't'), [
    [0, P.U8, 7],
    [4, P.F32, 2.5],
    [2, P.I16, -3],
  ]);
  assert.deepEqual(diffIndices(before, backing), [], 'decode must not mutate the buffer');

  // View-relative window math: suffix bytes in the backing buffer must not be
  // readable through the ops view.
  assert.throws(() => decodeAndValidatePatchEntries(ops, 0, slotCount + 1, 't'), /out of bounds/);
  assert.throws(() => decodeAndValidatePatchEntries(ops, slotCount * STRIDE, 1, 't'), /out of bounds/);
  assert.deepEqual(decodeAndValidatePatchEntries(ops, 2 * STRIDE, 1, 't'), [[2, P.I16, -3]]);
  assert.throws(() => decodeAndValidatePatchEntries(ops, 4, 1, 't'), /16-byte aligned/);

  // In-place patching a slot inside the offset view affects only that slot in
  // the backing buffer as well.
  const snapshot = backing.slice();
  patchSlotInPlace(ops, 1, { byteOffset: 8, valueTypeCode: P.U32, value: 0x01020304 });
  for (const idx of diffIndices(snapshot, backing)) {
    const rel = idx - prefix;
    assert.ok(rel >= STRIDE && rel < 2 * STRIDE, `offset-view patch leaked to backing byte ${idx}`);
  }
  assert.deepEqual(decodeAndValidatePatchEntries(ops, 0, slotCount, 't'), [
    [0, P.U8, 7],
    [8, P.U32, 0x01020304],
    [2, P.I16, -3],
  ]);
});
