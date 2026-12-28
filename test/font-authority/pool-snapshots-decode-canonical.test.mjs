// M1102: snapshots invariant hardening (decode side).
// Pins canonical-form invariants shared with the tools/ encoders + reference
// decoders (RFA1-FORMAT.md, format-fbm.mjs header doc): scalar code points,
// zero-kern rejection, adjacent-run merging, canonical UTF-8, profile-hash
// binding, section overlap/padding checks. Corrupt fixtures are built with
// the real encoders and then patched byte-wise with a valid FNV checksum so
// only the invariant under test can fail.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SnapshotDecodeError,
  decodeRfa1Snapshot,
  decodeFbm1Snapshot,
  normalizeSnapshot,
} from '../../src/font-authority/snapshots.mjs';
import { encodeRfa1, fnv1a32Bytes } from '../../tools/rust-font-baker/rfa1-encoder.mjs';
import { encodeFontMetricsBinary } from '../../tools/font-baker/format-fbm.mjs';

function repackRfa1(bytes, mutate) {
  const b = new Uint8Array(bytes);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  mutate(b, dv);
  dv.setUint32(72, fnv1a32Bytes(b, 96, b.length), true);
  return b;
}

function repackFbm1(bytes, mutate) {
  const b = new Uint8Array(bytes);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  mutate(b, dv);
  let h = 0x811c9dc5;
  for (let i = 72; i < b.length; i += 1) { h ^= b[i]; h = Math.imul(h, 0x01000193); }
  dv.setUint32(60, h >>> 0, true);
  return b;
}

function fbmDir(dv, i) {
  const p = 72 + i * 12;
  return { kind: dv.getUint32(p, true), byteOffset: dv.getUint32(p + 4, true), byteLength: dv.getUint32(p + 8, true) };
}

function buildFbm(runs, kern, opts = {}) {
  return encodeFontMetricsBinary({
    fontFamily: 'T', fontSizePx: 16,
    referenceProbes: [{ probeString: 'A', advance: 10 }],
    advanceRuns: runs, kernPairs: kern, ...opts,
  });
}

function assertDecodeError(fn, format) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof SnapshotDecodeError, `expected SnapshotDecodeError, got ${err}`);
    assert.equal(err.format, format);
    assert.equal(err.code, `${format}_DECODE_ERROR`);
    return true;
  });
}

const RFA_BASE = () => encodeRfa1({
  codePoints: [65, 66, 67], advances: [10, 11, 12],
  kernPairs: [[65, 66, -1.5]], fontHash: 123, fontSizePx: 16, unitsPerEm: 1000,
});

test('M1102 RFA1: valid snapshot decodes advances, kern and metrics', () => {
  const t = decodeRfa1Snapshot(RFA_BASE());
  assert.deepEqual(Array.from(t.codePointU32), [65, 66, 67]);
  assert.deepEqual(Array.from(t.advanceF32), [10, 11, 12]);
  assert.deepEqual(Array.from(t.kernLeftU32), [65]);
  assert.deepEqual(Array.from(t.kernRightU32), [66]);
  assert.deepEqual(Array.from(t.kernF32), [-1.5]);
  assert.equal(t.hasKerning, true);
  assert.equal(t.fontHash, 123);
});

test('M1102 RFA1: unaligned byteOffset views decode identically (copy path)', () => {
  for (const padLen of [1, 2, 3]) {
    const padded = new Uint8Array(RFA_BASE().length + padLen);
    padded.set(RFA_BASE(), padLen);
    const t = decodeRfa1Snapshot(padded.subarray(padLen));
    assert.deepEqual(Array.from(t.codePointU32), [65, 66, 67], `pad ${padLen}`);
    assert.deepEqual(Array.from(t.kernF32), [-1.5]);
  }
  const buf = new ArrayBuffer(RFA_BASE().length + 4);
  new Uint8Array(buf).set(RFA_BASE(), 4);
  const viaU16 = decodeRfa1Snapshot(new Uint16Array(buf, 4, RFA_BASE().length / 2));
  assert.deepEqual(Array.from(viaU16.codePointU32), [65, 66, 67]);
});

test('M1102 RFA1: surrogate code point row is rejected as non-scalar', () => {
  const corrupt = repackRfa1(RFA_BASE(), (b, dv) => dv.setUint32(96 + 4, 0xd800, true));
  assertDecodeError(() => decodeRfa1Snapshot(corrupt), 'RFA1');
});

test('M1102 RFA1: surrogate kern pair code point is rejected', () => {
  const corrupt = repackRfa1(RFA_BASE(), (b, dv) => dv.setUint32(dv.getUint32(88, true), 0xd800, true));
  assertDecodeError(() => decodeRfa1Snapshot(corrupt), 'RFA1');
});

test('M1102 RFA1: zero kern value is rejected (unlisted pairs mean 0)', () => {
  const kernOff = new DataView(RFA_BASE().buffer).getUint32(88, true);
  const corrupt = repackRfa1(RFA_BASE(), (b, dv) => dv.setFloat32(kernOff + 8, 0, true));
  assertDecodeError(() => decodeRfa1Snapshot(corrupt), 'RFA1');
});

test('M1102 RFA1: huge codePointCount fails as SnapshotDecodeError, not a typed-array RangeError', () => {
  const corrupt = repackRfa1(RFA_BASE(), (b, dv) => dv.setUint32(48, 0xffffffff, true));
  assertDecodeError(() => decodeRfa1Snapshot(corrupt), 'RFA1');
});

test('M1102 FBM1: valid f32 and quantized snapshots round-trip', () => {
  const runs = [{ startCp: 65, endCp: 67, advance: 10 }];
  const f32 = decodeFbm1Snapshot(buildFbm(runs, [[65, 66, -1]]));
  assert.deepEqual(f32.advanceRuns, runs);
  assert.deepEqual(f32.kernPairs, [[65, 66, -1]]);
  assert.equal(f32.kernEncoding, 'f32');
  const quant = decodeFbm1Snapshot(buildFbm(runs, [[65, 66, -1.25]], { kernEncoding: 'i16-q8' }));
  assert.equal(quant.kernEncoding, 'i16-q8');
  assert.deepEqual(quant.kernPairs, [[65, 66, -1.25]]);
});

test('M1102 FBM1: overlapping section ranges are rejected', () => {
  const corrupt = repackFbm1(buildFbm([{ startCp: 65, endCp: 67, advance: 10 }], [[65, 66, -1]]), (b, dv) => {
    const meta = fbmDir(dv, 0);
    dv.setUint32(84 + 4, meta.byteOffset, true);
    dv.setUint32(84 + 8, meta.byteLength, true);
  });
  assertDecodeError(() => decodeFbm1Snapshot(corrupt), 'FBM1');
});

test('M1102 FBM1: non-zero inter-section padding is rejected as padding, not a reader overrun', () => {
  const good = buildFbm([{ startCp: 65, endCp: 67, advance: 10 }], [[65, 66, -1]]);
  const dv0 = new DataView(good.buffer, good.byteOffset, good.byteLength);
  const meta = fbmDir(dv0, 0);
  const padAt = meta.byteOffset + meta.byteLength;
  assert.ok(padAt < good.length);
  const corrupt = repackFbm1(good, (b) => { b[padAt] = 0xff; });
  assert.throws(() => decodeFbm1Snapshot(corrupt), /non-zero alignment padding/);
});

test('M1102 FBM1: zero kern adjust is rejected in both f32 and quantized modes', () => {
  const f32Good = buildFbm([{ startCp: 65, endCp: 66, advance: 10 }], [[65, 66, -1]]);
  const f32Off = new DataView(f32Good.buffer).getUint32(72 + 36 + 4, true);
  assertDecodeError(
    () => decodeFbm1Snapshot(repackFbm1(f32Good, (b, dv) => dv.setFloat32(f32Off + 8, 0, true))),
    'FBM1',
  );
  const qGood = buildFbm([{ startCp: 65, endCp: 66, advance: 10 }], [[65, 66, -1.25]], { kernEncoding: 'i16-q8' });
  const qOff = new DataView(qGood.buffer).getUint32(72 + 36 + 4, true);
  assertDecodeError(
    () => decodeFbm1Snapshot(repackFbm1(qGood, (b, dv) => dv.setInt16(qOff + 4, 0, true))),
    'FBM1',
  );
});

test('M1102 FBM1: out-of-range kern code point is rejected', () => {
  const good = buildFbm([{ startCp: 65, endCp: 66, advance: 10 }], [[65, 66, -1]]);
  const kernOff = new DataView(good.buffer).getUint32(72 + 36 + 4, true);
  const corrupt = repackFbm1(good, (b, dv) => dv.setUint32(kernOff, 0x110000, true));
  assertDecodeError(() => decodeFbm1Snapshot(corrupt), 'FBM1');
});

test('M1102 FBM1: surrogate advance-run bounds accepted (canonical encoder/decoder parity)', () => {
  // tools/font-baker/format-fbm.mjs bounds code points only by
  // [0, 0x10FFFF]; both its encoder and reference decoder accept
  // surrogate-valued bounds (advance-run [0xD800,0xD801] and the single-point
  // glyph0-style run [0xD800,0xD800]). snapshots must not reject files the
  // canonical tools produce (M1102 rework P2-1).
  const ranged = decodeFbm1Snapshot(buildFbm([{ startCp: 0xd800, endCp: 0xd801, advance: 10 }], []));
  assert.deepEqual(ranged.advanceRuns, [{ startCp: 0xd800, endCp: 0xd801, advance: 10 }]);
  const single = decodeFbm1Snapshot(buildFbm([{ startCp: 0xd800, endCp: 0xd800, advance: 5 }], []));
  assert.deepEqual(single.advanceRuns, [{ startCp: 0xd800, endCp: 0xd800, advance: 5 }]);
});

test('M1102 FBM1: surrogate kern code points accepted (canonical encoder/decoder parity)', () => {
  // Same parity contract as above: format-fbm.mjs kern decode checks only
  // >0x10FFFF, so ((0xD800, 65)) from the canonical encoder must decode.
  const good = buildFbm([{ startCp: 65, endCp: 66, advance: 10 }], [[0xd800, 65, -1]]);
  const decoded = decodeFbm1Snapshot(repackFbm1(good, () => {}));
  assert.deepEqual(decoded.kernPairs, [[0xd800, 65, -1]]);
});

test('M1102 FBM1: adjacent equal-advance runs merge in the encoder and decode as one run', () => {
  const d = decodeFbm1Snapshot(buildFbm(
    [{ startCp: 65, endCp: 66, advance: 10 }, { startCp: 67, endCp: 68, advance: 10 }], [],
  ));
  assert.deepEqual(d.advanceRuns, [{ startCp: 65, endCp: 68, advance: 10 }]);
});

test('M1102 FBM1: non-canonical adjacent equal-advance runs in bytes are rejected', () => {
  // Hand-craft two runs by splitting the single run record in place:
  // widen ADV_RUNS is impossible in place, so instead corrupt run 2 of a
  // two-run snapshot whose advances differ, then equalize its advance.
  const good = buildFbm(
    [{ startCp: 65, endCp: 66, advance: 10 }, { startCp: 67, endCp: 68, advance: 20 }], [],
  );
  const runOff = new DataView(good.buffer).getUint32(72 + 24 + 4, true);
  const corrupt = repackFbm1(good, (b, dv) => dv.setFloat32(runOff + 12 + 8, 10, true));
  assertDecodeError(() => decodeFbm1Snapshot(corrupt), 'FBM1');
});

test('M1102 FBM1: header profile hash must match recomputation from probes', () => {
  const good = buildFbm([{ startCp: 65, endCp: 66, advance: 10 }], []);
  const corrupt = repackFbm1(good, (b, dv) => dv.setUint32(24, (dv.getUint32(24, true) ^ 0xffff) >>> 0, true));
  assertDecodeError(() => decodeFbm1Snapshot(corrupt), 'FBM1');
});

test('M1102 FBM1: non-canonical UTF-8 in META strings is rejected', () => {
  const good = buildFbm([{ startCp: 65, endCp: 66, advance: 10 }], []);
  const metaOff = new DataView(good.buffer).getUint32(72 + 4, true);
  const corrupt = repackFbm1(good, (b) => { b[metaOff + 1] = 0xff; });
  assertDecodeError(() => decodeFbm1Snapshot(corrupt), 'FBM1');
});

test('M1102 FBM1: directory entries in any order still decode (lookup by kind)', () => {
  const good = buildFbm([{ startCp: 65, endCp: 66, advance: 10 }], [[65, 66, -1]]);
  const swapped = repackFbm1(good, (b, dv) => {
    const e0 = fbmDir(dv, 0);
    const e1 = fbmDir(dv, 1);
    dv.setUint32(72, e1.kind, true); dv.setUint32(76, e1.byteOffset, true); dv.setUint32(80, e1.byteLength, true);
    dv.setUint32(84, e0.kind, true); dv.setUint32(88, e0.byteOffset, true); dv.setUint32(92, e0.byteLength, true);
  });
  const d = decodeFbm1Snapshot(swapped);
  assert.equal(d.fontFamily, 'T');
  assert.deepEqual(d.kernPairs, [[65, 66, -1]]);
});

test('M1102 FBM1: normalizeSnapshot on decoded bytes serves runs and kern', () => {
  const n = normalizeSnapshot(buildFbm([{ startCp: 65, endCp: 67, advance: 10 }], [[65, 66, -1]], { kernEncoding: 'i16-q8' }));
  assert.equal(n.ok, true);
  assert.equal(n.kind, 'fbm1-snapshot');
  assert.equal(n.baseAdvanceOf(66), 10);
  assert.equal(n.baseAdvanceOf(68), undefined);
  assert.equal(n.kernOf(65, 66), -1);
});
