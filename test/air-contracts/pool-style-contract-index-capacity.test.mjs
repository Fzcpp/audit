// M1096: style-contract accessor hardening regressions.
// Before the fix, out-of-range / fractional indices and sub-80-word records
// silently read `undefined` (and writeStyleDefaults silently half-initialized
// a 79-word record), so callers comparing against enum 0 never saw a failure.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STYLE_STRIDE_U32,
  STYLE_U32,
  createStyleRecord,
  readStyleF32,
  readStyleI32,
  readStyleU32,
  writeStyleDefaults,
  writeStyleF32,
  writeStyleI32,
  writeStyleU32,
} from '../../src/air-contracts/style-contract.mjs';

test('M1096: valid boundary indices 0 and 79 round-trip on a full record', () => {
  const rec = createStyleRecord();
  writeStyleU32(rec, 0, 7);
  assert.equal(readStyleU32(rec, 0), 7);
  writeStyleU32(rec, STYLE_STRIDE_U32 - 1, 0xffffffff);
  assert.equal(readStyleU32(rec, STYLE_STRIDE_U32 - 1), 0xffffffff);
  writeStyleF32(rec, STYLE_U32.LEFT_V, -0);
  assert.equal(rec.u32[STYLE_U32.LEFT_V], 0x80000000, '-0 keeps its sign bit');
  assert.equal(1 / readStyleF32(rec, STYLE_U32.LEFT_V), -Infinity);
  writeStyleI32(rec, STYLE_U32.Z_INDEX, -42);
  assert.equal(readStyleI32(rec, STYLE_U32.Z_INDEX), -42);
});

test('M1096: out-of-range and fractional indices throw RangeError instead of returning undefined', () => {
  const rec = createStyleRecord();
  for (const bad of [80, -1, 1.5, 79.9, NaN, Infinity, '3', null, undefined]) {
    assert.throws(() => readStyleU32(rec, bad), RangeError, `readStyleU32 index ${String(bad)}`);
    assert.throws(() => readStyleF32(rec, bad), RangeError, `readStyleF32 index ${String(bad)}`);
    assert.throws(() => readStyleI32(rec, bad), RangeError, `readStyleI32 index ${String(bad)}`);
    assert.throws(() => writeStyleU32(rec, bad, 1), RangeError, `writeStyleU32 index ${String(bad)}`);
    assert.throws(() => writeStyleF32(rec, bad, 1), RangeError, `writeStyleF32 index ${String(bad)}`);
    assert.throws(() => writeStyleI32(rec, bad, 1), RangeError, `writeStyleI32 index ${String(bad)}`);
  }
});

test('M1096: sub-80-word records are rejected instead of reading undefined slots', () => {
  for (const short of [new Uint32Array(79), new Float32Array(79), new ArrayBuffer(316), { buffer: new ArrayBuffer(316) }]) {
    assert.throws(() => readStyleU32(short, STYLE_U32.Z_INDEX), RangeError);
    assert.throws(() => readStyleU32(short, STYLE_U32.POINTER_EVENTS), RangeError);
    assert.throws(() => readStyleF32(short, STYLE_U32.FONT_SIZE), RangeError);
    assert.throws(() => writeStyleU32(short, 0, 1), RangeError);
    assert.throws(() => writeStyleDefaults(short), RangeError);
  }
  // Exactly 80 words still works through every container shape.
  const exact = new Uint32Array(80);
  writeStyleDefaults(exact);
  assert.equal(readStyleU32(exact, STYLE_U32.DISPLAY), 1);
  assert.equal(readStyleF32(exact, STYLE_U32.OPACITY), 1);
});

test('M1096: NaN payload bits written via u32 survive an f32 read (auto-margin sentinel)', () => {
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.MT, 0x7fc00001);
  assert.equal(readStyleU32(rec, STYLE_U32.MT), 0x7fc00001);
  assert.ok(Number.isNaN(readStyleF32(rec, STYLE_U32.MT)));
  writeStyleF32(rec, STYLE_U32.MT, NaN);
  assert.ok(Number.isNaN(readStyleF32(rec, STYLE_U32.MT)));
});
