// M1096: style-contract shared-buffer contract regressions.
// The wrapper branch ({ f32, u32 }) historically trusted any truthy views,
// so split-buffer / offset-mismatched / plain-array wrappers silently
// diverged between the f32 and u32 faces of the same record.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STYLE_U32,
  createStyleRecord,
  readStyleF32,
  readStyleI32,
  readStyleU32,
  writeStyleF32,
  writeStyleU32,
} from '../../src/air-contracts/style-contract.mjs';

test('M1096: split-buffer wrapper (f32 buffer A, u32 buffer B) is rejected', () => {
  const bA = new ArrayBuffer(320);
  const bB = new ArrayBuffer(320);
  const split = { f32: new Float32Array(bA), u32: new Uint32Array(bB), buffer: bB };
  assert.throws(() => readStyleF32(split, STYLE_U32.FONT_SIZE), /StyleRecord must be/);
  assert.throws(() => readStyleU32(split, STYLE_U32.DISPLAY), /StyleRecord must be/);
  assert.throws(() => writeStyleF32(split, STYLE_U32.FONT_SIZE, 42), /StyleRecord must be/);
  assert.throws(() => writeStyleU32(split, STYLE_U32.DISPLAY, 1), /StyleRecord must be/);
});

test('M1096: offset-mismatched wrapper over one buffer is rejected', () => {
  const pool = new ArrayBuffer(640);
  const mismatched = {
    f32: new Float32Array(pool, 0, 80),
    u32: new Uint32Array(pool, 320, 80),
    buffer: pool,
  };
  assert.throws(() => readStyleU32(mismatched, 0), /StyleRecord must be/);

  const mismatchedLen = {
    f32: new Float32Array(pool, 0, 80),
    u32: new Uint32Array(pool, 0, 81),
    buffer: pool,
  };
  assert.throws(() => readStyleF32(mismatchedLen, 0), /StyleRecord must be/);
});

test('M1096: plain-array doubles stay admitted (legacy M679 untyped records), split typed+buffer still rejected', () => {
  // Pre-existing contract (m679-vertical-align-followups): records built
  // from plain JS arrays round-trip through readStyle* and normalize in
  // layout. That admission is preserved; only typed wrappers that
  // contradict a declared `buffer` are rejected.
  const buf = new ArrayBuffer(320);
  const fake = { f32: [...new Float32Array(buf)], u32: [...new Uint32Array(buf)] };
  assert.equal(readStyleU32(fake, 0), 0);
  writeStyleF32(fake, 0, 2.5);
  assert.equal(readStyleF32(fake, 0), 2.5);

  const bA = new ArrayBuffer(320);
  const bB = new ArrayBuffer(320);
  const split = { f32: new Float32Array(bA), u32: new Uint32Array(bB), buffer: bB };
  assert.throws(() => readStyleF32(split, 0), /StyleRecord must be/);
});

test('M1096: pooled stride views at a nonzero byteOffset still resolve', () => {
  const pool = new ArrayBuffer(640);
  const allU = new Uint32Array(pool);
  const allF = new Float32Array(pool);
  allU[81] = 12345; // DISPLAY of the second pooled record
  allF[82] = 1.5; // LEFT_V bits of the second pooled record
  const second = new Uint32Array(pool, 320, 80);
  assert.equal(readStyleU32(second, 1), 12345);
  assert.equal(readStyleF32(second, 2), 1.5);

  const wrapped = {
    buffer: pool,
    f32: new Float32Array(pool, 320, 80),
    u32: new Uint32Array(pool, 320, 80),
    i32: new Int32Array(pool, 320, 80),
  };
  assert.equal(readStyleU32(wrapped, 1), 12345);
  assert.equal(readStyleF32(wrapped, 2), 1.5);
  assert.equal(readStyleI32(wrapped, STYLE_U32.Z_INDEX), allU[80 + STYLE_U32.Z_INDEX] | 0);
});

test('M1096: {buffer} wrapper priority and no-buffer wrapper keep working', () => {
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.FONT_SIZE, 42);
  assert.equal(readStyleF32({ buffer: rec.buffer }, STYLE_U32.FONT_SIZE), 42);
  assert.equal(readStyleF32(rec.buffer, STYLE_U32.FONT_SIZE), 42);

  // { f32, u32 } with no buffer field: i32 is derived from the u32 buffer.
  const bare = { f32: rec.f32, u32: rec.u32 };
  assert.equal(readStyleF32(bare, STYLE_U32.FONT_SIZE), 42);
  assert.equal(readStyleI32(bare, STYLE_U32.Z_INDEX), 0);
});

test('M1096: shared-buffer invariant — f32 write is visible through u32 bits and i32', () => {
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.WIDTH_V, 123.5);
  assert.equal(readStyleF32(rec.u32, STYLE_U32.WIDTH_V), 123.5);
  writeStyleU32(rec, STYLE_U32.Z_INDEX, 0xffffffd6);
  assert.equal(readStyleI32(rec, STYLE_U32.Z_INDEX), -42);
});
