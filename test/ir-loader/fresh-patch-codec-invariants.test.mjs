import test from 'node:test';
import assert from 'node:assert/strict';

import { ByteWriter } from '../../src/ir/bytes.mjs';
import {
  APPLY_STATE_PATCH,
  PATCH_VALUE_TYPES,
  SET_F32,
  SET_I32,
  SET_U32,
} from '../../src/ir/slots.mjs';
import {
  buildSlotMinMaxBits,
  collectEntriesFromOps,
  collectStatePatchEntries,
  decodeAndValidatePatchEntries,
  decodeSlotMinMax,
  entryByteLengthForType,
  validatePatchWrite,
  writePatchEntry,
} from '../../src/ir-loader/patch-codec.mjs';

const P = PATCH_VALUE_TYPES;

function entryBytes({ offset = 0, type, valueBytes }) {
  const b = new Uint8Array(16);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, offset, true);
  dv.setUint32(4, type, true);
  valueBytes.forEach((v, i) => { b[8 + i] = v; });
  return b;
}

function concatBytes(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

const f32Bytes = (v) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, v, true);
  return [...b];
};
const u32Bytes = (v) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, true);
  return [...b];
};

test('fresh: f32 patch values must be finite float32 (Infinity/-Infinity/overflow rejected, boundary accepted)', () => {
  for (const bad of [Infinity, -Infinity, 1e40, -1e40, Number.MAX_VALUE]) {
    assert.throws(() => validatePatchWrite(P.F32, 0, bad, 't'), /finite|overflows/, `f32 ${bad} must throw`);
  }
  assert.throws(() => validatePatchWrite(P.F32, 0, NaN, 't'), /NaN/);
  // Largest finite float32 and its neighbours are accepted and fround-stable.
  const maxF32 = Math.fround(3.4028235e38);
  assert.ok(Number.isFinite(maxF32));
  assert.equal(validatePatchWrite(P.F32, 0, maxF32, 't').value, maxF32);
  assert.equal(validatePatchWrite(P.F32, 0, -maxF32, 't').value, -maxF32);
  // -0 sign survives the fround round-trip (bits 0x80000000), +0 stays +0.
  const negZero = validatePatchWrite(P.F32, 0, -0, 't');
  assert.ok(Object.is(negZero.value, -0), '-0 must stay -0 after fround');
  assert.equal(1 / negZero.value, -Infinity);
  assert.ok(!Object.is(validatePatchWrite(P.F32, 0, 0, 't').value, -0));
  // Integer types: -0 is the integer 0, boundaries are exact.
  assert.equal(validatePatchWrite(P.U32, 0, -0, 't').value, 0);
  assert.equal(validatePatchWrite(P.U32, 0, 0xffffffff, 't').value, 0xffffffff);
  assert.throws(() => validatePatchWrite(P.U32, 0, 0x100000000, 't'), /out of range/);
  assert.equal(validatePatchWrite(P.I16, 0, -0x8000, 't').value, -0x8000);
  assert.equal(validatePatchWrite(P.I16, 2, 0x7fff, 't').value, 0x7fff);
  assert.throws(() => validatePatchWrite(P.I16, 0, -0x8001, 't'), /out of range/);
  assert.throws(() => validatePatchWrite(P.U8, 1, 0x100, 't'), /out of range/);
});

test('fresh: validatePatchWrite rejects smuggled non-number valueType codes', () => {
  // Object key coercion used to accept '1' and then fail inside writePatchEntry.
  for (const badCode of ['1', 'f32', true, null, undefined, 1.5, 0, 7, NaN]) {
    assert.throws(() => validatePatchWrite(badCode, 0, 1, 't'), /unsupported patch valueType/);
  }
  // Alignment is checked per type, including the 2-byte types at odd offsets.
  assert.throws(() => validatePatchWrite(P.U16, 1, 7, 't'), /2-byte aligned/);
  assert.throws(() => validatePatchWrite(P.I16, 3, 7, 't'), /2-byte aligned/);
  assert.equal(validatePatchWrite(P.U8, 3, 7, 't').byteOffset, 3);
  // Non-number / fractional offsets are RangeErrors, not silent coercions.
  assert.throws(() => validatePatchWrite(P.U32, 1.5, 7, 't'), /non-negative safe integer|aligned/);
  assert.throws(() => validatePatchWrite(P.U32, -4, 7, 't'), /non-negative safe integer/);
  assert.throws(() => validatePatchWrite(P.U32, 0, '7', 't'), /must be a number/);
});

test('fresh: decode rejects Infinity f32 payloads and reserved-byte smuggling, accepts signed extremes', () => {
  // Infinity bits (0x7f800000) must not decode into a usable patch entry.
  assert.throws(
    () => decodeAndValidatePatchEntries(entryBytes({ type: P.F32, valueBytes: f32Bytes(Infinity) }), 0, 1, 't'),
    /finite/,
  );
  assert.throws(
    () => decodeAndValidatePatchEntries(entryBytes({ type: P.F32, valueBytes: f32Bytes(-Infinity) }), 0, 1, 't'),
    /finite/,
  );
  // -0.0 bits round-trip with sign preserved; NaN bits still rejected.
  const negZero = decodeAndValidatePatchEntries(entryBytes({ type: P.F32, valueBytes: f32Bytes(-0) }), 0, 1, 't');
  assert.ok(Object.is(negZero[0][2], -0));
  assert.throws(
    () => decodeAndValidatePatchEntries(entryBytes({ type: P.F32, valueBytes: f32Bytes(NaN) }), 0, 1, 't'),
    /NaN/,
  );
  // Reserved high bytes: u16/u8 payloads must leave bytes +2..+7 zero.
  assert.throws(
    () => decodeAndValidatePatchEntries(entryBytes({ type: P.U16, valueBytes: [0x34, 0x12, 0xff, 0, 0, 0, 0, 0] }), 0, 1, 't'),
    /reserved/,
  );
  assert.throws(
    () => decodeAndValidatePatchEntries(entryBytes({ type: P.U8, valueBytes: [7, 0, 0, 1, 0, 0, 0, 0] }), 0, 1, 't'),
    /reserved/,
  );
  // Signed extremes decode exactly.
  assert.deepEqual(
    decodeAndValidatePatchEntries(entryBytes({ offset: 4, type: P.I32, valueBytes: u32Bytes(-0x80000000) }), 0, 1, 't')[0],
    [4, P.I32, -0x80000000],
  );
  assert.deepEqual(
    decodeAndValidatePatchEntries(entryBytes({ type: P.I16, valueBytes: [0x00, 0x80, 0, 0, 0, 0, 0, 0] }), 0, 1, 't')[0],
    [0, P.I16, -0x8000],
  );
  // Unknown type codes name the offending entry.
  assert.throws(
    () => decodeAndValidatePatchEntries(entryBytes({ type: 99, valueBytes: [0, 0, 0, 0] }), 0, 1, 't'),
    /entry\[0\].*unsupported patch valueType 99/,
  );
});

test('fresh: decode entry window must be 16-byte aligned (not merely 4-byte)', () => {
  const two = concatBytes([
    entryBytes({ type: P.U32, valueBytes: u32Bytes(11) }),
    entryBytes({ offset: 4, type: P.U32, valueBytes: u32Bytes(22) }),
  ]);
  // Second entry starts at 16: in bounds and aligned.
  assert.deepEqual(decodeAndValidatePatchEntries(two, 16, 1, 't'), [[4, P.U32, 22]]);
  // Starts 4/8/12 are inside the byte range but mid-entry: must be rejected.
  for (const badStart of [4, 8, 12]) {
    assert.throws(() => decodeAndValidatePatchEntries(two, badStart, 1, 't'), /16-byte aligned/);
  }
  // Window running past the end is still a bounds RangeError.
  assert.throws(() => decodeAndValidatePatchEntries(two, 16, 2, 't'), /out of bounds/);
  assert.throws(() => decodeAndValidatePatchEntries(two, 32, 1, 't'), /out of bounds/);
  // Empty window at exact end is valid and frozen.
  const empty = decodeAndValidatePatchEntries(two, 32, 0, 't');
  assert.deepEqual(empty, []);
  assert.ok(Object.isFrozen(empty));
  // Fractional / negative counts and starts are rejected before any read.
  assert.throws(() => decodeAndValidatePatchEntries(two, 0, 1.5, 't'), /entryCount/);
  assert.throws(() => decodeAndValidatePatchEntries(two, -16, 1, 't'), /entryByteOffsetInPatchOps/);
  assert.throws(() => decodeAndValidatePatchEntries(two, 0, -1, 't'), /entryCount/);
});

test('fresh: decoded entries are frozen tuples with no shared mutation between calls', () => {
  const bytes = entryBytes({ type: P.U8, valueBytes: [9, 0, 0, 0, 0, 0, 0, 0] });
  const first = decodeAndValidatePatchEntries(bytes, 0, 1, 't');
  const second = decodeAndValidatePatchEntries(bytes, 0, 1, 't');
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first[0]));
  assert.notEqual(first, second);
  assert.notEqual(first[0], second[0]);
  assert.throws(() => { first[0][2] = 123; }, TypeError);
  assert.equal(second[0][2], 9, 'mutating one result must not leak into another call');
  // entryByteLengthForType is exact for every code and throws otherwise.
  assert.equal(entryByteLengthForType(P.F32), 4);
  assert.equal(entryByteLengthForType(P.U32), 4);
  assert.equal(entryByteLengthForType(P.I32), 4);
  assert.equal(entryByteLengthForType(P.U16), 2);
  assert.equal(entryByteLengthForType(P.I16), 2);
  assert.equal(entryByteLengthForType(P.U8), 1);
  for (const bad of [0, 7, '1', true, null, undefined, 1.5]) {
    assert.throws(() => entryByteLengthForType(bad), /unsupported patch valueType/);
  }
});

test('fresh: writePatchEntry validates before writing (no partial 16B record on failure)', () => {
  const badEntries = [
    [{ byteOffset: 0, valueTypeCode: P.F32, value: Infinity }, /finite/],
    [{ byteOffset: 0, valueTypeCode: P.F32, value: NaN }, /NaN/],
    [{ byteOffset: 2, valueTypeCode: P.U32, value: 7 }, /aligned/],
    [{ byteOffset: 0, valueTypeCode: P.U32, value: -1 }, /out of range/],
    [{ byteOffset: 0, valueTypeCode: P.U8, value: 256 }, /out of range/],
    [{ byteOffset: 0, valueTypeCode: 99, value: 1 }, /unsupported patch valueType/],
    [{ byteOffset: 0, valueTypeCode: '1', value: 1 }, /unsupported patch valueType/],
  ];
  for (const [entry, pattern] of badEntries) {
    const writer = new ByteWriter(64);
    assert.throws(() => writePatchEntry(writer, entry), pattern);
    assert.equal(writer.length, 0, 'failed write must not append partial bytes');
  }
  assert.throws(() => writePatchEntry(new ByteWriter(64), null), /entry must be an object/);
  assert.throws(() => writePatchEntry(new ByteWriter(64), undefined), /entry must be an object/);

  // Valid writes are exactly 16 bytes and decode back byte-identically (golden bytes pinned).
  const writer = new ByteWriter(64);
  writePatchEntry(writer, { byteOffset: 4, valueTypeCode: P.F32, value: 1.5 });
  writePatchEntry(writer, { byteOffset: 2, valueTypeCode: P.I16, value: -2 });
  assert.equal(writer.length, 32);
  const bytes = writer.toUint8Array();
  assert.deepEqual(Array.from(bytes.subarray(0, 16)), [4, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0xc0, 0x3f, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(bytes.subarray(16, 32)), [2, 0, 0, 0, 6, 0, 0, 0, 0xfe, 0xff, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(decodeAndValidatePatchEntries(bytes, 0, 2, 't'), [[4, P.F32, 1.5], [2, P.I16, -2]]);
});

test('fresh: slot min/max bits reject non-finite and float32-overflowing bounds', () => {
  for (const bad of [Infinity, -Infinity, 1e40, -1e40]) {
    assert.throws(() => buildSlotMinMaxBits(bad, undefined, 'slot'), /finite|overflows/);
    assert.throws(() => buildSlotMinMaxBits(undefined, bad, 'slot'), /finite|overflows/);
  }
  assert.throws(() => buildSlotMinMaxBits(NaN, undefined, 'slot'), /min must be a non-NaN number/);
  assert.throws(() => buildSlotMinMaxBits(undefined, 'x', 'slot'), /max must be a non-NaN number/);
  assert.throws(() => buildSlotMinMaxBits(2, 1, 'slot'), /min 2 must be <= max 1/);
  // -0/+0 bounds are equal (not inverted) and keep their sign bits.
  const negZeroMin = buildSlotMinMaxBits(-0, 0, 'slot');
  assert.equal(negZeroMin.extFlags, 3);
  assert.equal(negZeroMin.minBits, 0x80000000);
  assert.equal(negZeroMin.maxBits, 0);
  assert.doesNotThrow(() => buildSlotMinMaxBits(0, -0, 'slot'));
  // Round-trip through decode preserves finite bounds exactly (f32-rounded).
  const built = buildSlotMinMaxBits(-1.5, 2.5, 'slot');
  assert.deepEqual(decodeSlotMinMax(built.extFlags, built.minBits, built.maxBits, 'slot'), { min: -1.5, max: 2.5 });
  // Absent bounds stay absent (flags 0, bits 0) in both directions.
  assert.deepEqual(buildSlotMinMaxBits(undefined, null, 'slot'), { extFlags: 0, minBits: 0, maxBits: 0 });
  assert.deepEqual(decodeSlotMinMax(0, 0x7f800000, 0x7fc00000, 'slot'), { min: null, max: null });
});

test('fresh: decodeSlotMinMax rejects Infinity bit patterns and malformed flag words', () => {
  const bitsOf = (v) => {
    const dv = new DataView(new ArrayBuffer(4));
    dv.setFloat32(0, v, true);
    return dv.getUint32(0, true);
  };
  assert.throws(() => decodeSlotMinMax(2, 0, bitsOf(Infinity), 'slot'), /Infinity/);
  assert.throws(() => decodeSlotMinMax(1, bitsOf(-Infinity), 0, 'slot'), /Infinity/);
  assert.throws(() => decodeSlotMinMax(1, bitsOf(NaN), 0, 'slot'), /NaN/);
  // Inverted finite bounds in the file are rejected, never clamped silently.
  assert.throws(() => decodeSlotMinMax(3, bitsOf(2), bitsOf(1), 'slot'), /exceeds max/);
  // Flag words: unknown bits, negatives, fractions and NaN are all malformed.
  // (NaN/fraction previously truncated through `&` and masked as "no bounds".)
  for (const badFlags of [0x04, 0xff, -1, 1.5, NaN, Infinity, '1', null, undefined]) {
    assert.throws(() => decodeSlotMinMax(badFlags, 0, 0, 'slot'), /flags/);
  }
  // The two known bits decode independently.
  assert.deepEqual(decodeSlotMinMax(1, bitsOf(-3.25), 0, 'slot'), { min: -3.25, max: null });
  assert.deepEqual(decodeSlotMinMax(2, 0, bitsOf(9.75), 'slot'), { min: null, max: 9.75 });
});

test('fresh: numeric `type` on a patch entry object names the value type (not an opcode)', () => {
  // slots.mjs applySlotOps reads a numeric `type` as kind only when no op/opcode
  // is present, and patch entries carry valueType in `type` — the codec dropped
  // numeric types entirely (returned kind/undefined) before this hardening.
  const viaPatches = collectStatePatchEntries({ patches: [{ byteOffset: 0, type: 2, value: 7 }] });
  assert.deepEqual(viaPatches.map((e) => [e.byteOffset, e.valueTypeCode, e.value]), [[0, P.U32, 7]]);
  const viaOps = collectEntriesFromOps([{ byteOffset: 4, type: P.F32, value: 2.5 }]);
  assert.deepEqual(viaOps.map((e) => [e.byteOffset, e.valueTypeCode, e.value]), [[4, P.F32, 2.5]]);
  // Slots-opcode numerics 1..5 in `type` still win as opcodes when the object
  // is in ops position (SET_F32=1 here), matching applySlotOps' op resolution.
  const asOp = collectEntriesFromOps([{ type: SET_F32, byteOffset: 8, value: 3.5 }]);
  assert.deepEqual(asOp.map((e) => [e.byteOffset, e.valueTypeCode, e.value]), [[8, P.F32, 3.5]]);
  // An out-of-range numeric type is rejected with the entry label, not dropped.
  assert.throws(() => collectStatePatchEntries({ patches: [{ byteOffset: 0, type: 99, value: 7 }] }), /unsupported patch valueType 99/);
  // Explicit valueType still takes precedence over `type`, and kind over type.
  const precedence = collectStatePatchEntries({ patches: [{ byteOffset: 0, valueType: 'u16', type: 2, value: 5 }] });
  assert.equal(precedence[0].valueTypeCode, P.U16);
});

test('fresh: APPLY_STATE_PATCH base offsets are added (and alignment re-validated after rebasing)', () => {
  // Tuple form [APPLY, basePoolOffset, table]: slots.mjs adds base to every entry.
  const tupleForm = collectEntriesFromOps([[APPLY_STATE_PATCH, 64, [[8, 'f32', 1.5], [0, 'u32', 3]]]]);
  assert.deepEqual(tupleForm.map((e) => [e.byteOffset, e.valueTypeCode, e.value]), [[72, P.F32, 1.5], [64, P.U32, 3]]);
  // Object forms: instanceByteOffset / baseByteOffset (materializeStateOps shape).
  const objectForm = collectEntriesFromOps([{ op: APPLY_STATE_PATCH, instanceByteOffset: 64, patches: [[8, 'f32', 1.5]] }]);
  assert.deepEqual(objectForm.map((e) => e.byteOffset), [72]);
  const objectForm2 = collectEntriesFromOps([{ op: APPLY_STATE_PATCH, baseByteOffset: 32, patches: [{ byteOffset: 4, valueType: 'u16', value: 9 }] }]);
  assert.deepEqual(objectForm2.map((e) => [e.byteOffset, e.value]), [[36, 9]]);
  // Zero base is a no-op; inline-table tuple form [APPLY, table] keeps offsets.
  assert.deepEqual(collectEntriesFromOps([[APPLY_STATE_PATCH, [[4, 'u32', 5]]]]).map((e) => e.byteOffset), [4]);
  assert.deepEqual(collectEntriesFromOps([{ op: APPLY_STATE_PATCH, baseByteOffset: 0, patches: [[4, 'u32', 5]] }]).map((e) => e.byteOffset), [4]);
  // Rebasing must re-check alignment: base 2 + offset 0 misaligns an f32 write.
  assert.throws(
    () => collectEntriesFromOps([[APPLY_STATE_PATCH, 2, [[0, 'f32', 1.5]]]]),
    /aligned/,
  );
  // Non-integer / negative bases are rejected, matching applySlotOps.
  assert.throws(() => collectEntriesFromOps([[APPLY_STATE_PATCH, -4, [[0, 'u32', 1]]]]), /basePoolOffset/);
  assert.throws(() => collectEntriesFromOps([{ op: APPLY_STATE_PATCH, instanceByteOffset: 1.5, patches: [[0, 'u32', 1]] }]), /basePoolOffset/);
  // A string in table position is not an iterable patch table.
  assert.throws(() => collectEntriesFromOps([[APPLY_STATE_PATCH, 'nope']]), /requires table|APPLY_STATE_PATCH/);
});

test('fresh: ops-position entries reject non-object items and fractional field indexes', () => {
  assert.throws(() => collectEntriesFromOps([null]), /op must be an array or object/);
  assert.throws(() => collectEntriesFromOps([42]), /op must be an array or object/);
  assert.throws(() => collectStatePatchEntries({ patches: [null] }), /patch entry must be an array or object/);
  assert.throws(() => collectStatePatchEntries({ patches: ['abc'] }), /patch tuple requires/);
  // index/fieldIndex are element indexes: fractional values must not truncate.
  assert.throws(() => collectEntriesFromOps([{ op: SET_U32, index: 1.5, value: 3 }]), /non-negative safe integer|aligned/);
  assert.throws(() => collectEntriesFromOps([{ op: SET_U32, index: -1, value: 3 }]), /non-negative safe integer/);
  assert.throws(() => collectEntriesFromOps([{ op: SET_I32, fieldIndex: NaN, value: 3 }]), /non-negative safe integer|aligned/);
  // Integer element indexes scale by the type width exactly.
  assert.equal(collectEntriesFromOps([{ op: SET_F32, index: 2, value: 1.25 }])[0].byteOffset, 8);
  assert.equal(collectEntriesFromOps([{ op: SET_I32, fieldIndex: 3, value: -1 }])[0].byteOffset, 12);
  // Infinity f32 values are rejected at collection time too (single choke point).
  assert.throws(() => collectEntriesFromOps([{ op: SET_F32, byteOffset: 0, value: Infinity }]), /finite/);
  assert.throws(() => collectStatePatchEntries({ patches: [[0, 'f32', Infinity]] }), /finite/);
  assert.throws(() => collectStatePatchEntries([[0, 'f32', -Infinity]]), /finite/);
});
