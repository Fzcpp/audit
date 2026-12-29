/**
 * M140: FAF1 v2 JS codec (units-based metrics, metricAlgoVersion, shapingFlags,
 * coverageSource, explicit xHeight sentinel, whole-buffer checksum) plus
 * read-only v1 decode compatibility. M159 flipped the encode default to v2
 * (M149 N2/D): the default output is now v2, while v1 remains available by
 * explicit opt-in (options.version === 1 or asset.version === 1). The pinned
 * v1 fixture is still reproduced byte-for-byte through that explicit path.
 *
 * Version routing through the existing 15-export surface:
 *   encodeFontAsset(asset)                  -> v2 (default since M159)
 *   encodeFontAsset(asset, { version: 1 })  -> v1 (legacy px layout)
 *   encodeFontAsset(asset, { version: 2 })  -> v2
 *   decodeFontAsset(bytes)                  -> auto-detects v1 / v2
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  FONT_ASSET_MAGIC,
  FONT_ASSET_VERSION,
  FONT_ASSET_HEADER_BYTES,
  FONT_ASSET_FLAG_HAS_XHEIGHT,
  FONT_ASSET_FLAG_HAS_KERN,
  FONT_ASSET_FLAG_HAS_COVERAGE,
  FONT_ASSET_ADVANCE_MODE_CODEPOINT,
  FONT_ASSET_KERN_RECORD_BYTES,
  FONT_ASSET_INTERVAL_BYTES,
  fnv1a32Bytes,
  encodeFontAsset,
  decodeFontAsset,
  advanceForCodePoint,
  kernForPair,
  codePointInIntervals,
} from '../../src/air-font/font-asset.mjs';

const V1_FIXTURE_URL = new URL(
  '../../crates/audit-layout-kernel/tests/fixtures/font_asset_v1.faf1',
  import.meta.url,
);

const V2_VERSION = 2;
const V2_XHEIGHT_SENTINEL = 0xffffffff;
const V2_CHECKSUM_OFFSET = 104;

// Header word offsets (v2 mirrors v1 at 0..104, then adds metadata at 108..116).
const OFF = Object.freeze({
  version: 4,
  flags: 8,
  headerBytes: 12,
  totalBytes: 16,
  faceIndex: 20,
  unitsPerEm: 24,
  fontSizePx: 28,
  ascenderUnits: 32,
  descenderUnits: 36,
  lineGapUnits: 40,
  xHeightUnits: 44,
  fontHash: 48,
  glyphCount: 52,
  advanceMode: 56,
  advanceCount: 60,
  kernCount: 64,
  coverageCount: 68,
  prohibitStartCount: 72,
  prohibitEndCount: 76,
  codepointsOffset: 80,
  advancesOffset: 84,
  kernOffset: 88,
  coverageOffset: 92,
  prohibitStartOffset: 96,
  prohibitEndOffset: 100,
  checksum: 104,
  metricAlgoVersion: 108,
  shapingFlags: 112,
  coverageSource: 116,
  reserved0: 120,
  reserved1: 124,
});

const SHAPING_GPOS_KERN = 1 << 0;
const SHAPING_KERN_TABLE = 1 << 1;
const SHAPING_GSUB_LIGA = 1 << 2;
const SHAPING_GSUB_CONTEXTUAL = 1 << 3;

const COVERAGE_NONE = 0;
const COVERAGE_CMAP_PROBE = 1;
const COVERAGE_EXPLICIT = 2;
const COVERAGE_ADVANCE_TABLE = 3;

function richV2Asset(overrides = {}) {
  return {
    version: 2,
    unitsPerEm: 2048,
    fontSizePx: 16,
    ascenderUnits: 1638,
    descenderUnits: 410,
    lineGapUnits: 67,
    xHeightUnits: 1082,
    faceIndex: 3,
    fontHash: 0x5eedfa11,
    metricAlgoVersion: 1,
    shapingFlags: SHAPING_GPOS_KERN | SHAPING_GSUB_LIGA,
    coverageSource: COVERAGE_EXPLICIT,
    codePoints: [0x20, 0x41, 0x42, 0x56, 0x61, 0x7e, 0xbd, 0x3001, 0x4e2d, 0x1f600, 0x10ffff],
    advancesUnits: [656, 1344, 1312, 1408, 1120, 1088, 90, 2048, 2048, 2056, 1536],
    kernPairsUnits: [
      [0x41, 0x56, -160],
      { left: 0x20, right: 0x41, value: -64 },
      [0x10ffff, 0x10fffe, -32],
    ],
    coverageIntervals: [
      { start: 0x20, end: 0x7e },
      [0xd7b0, 0xd7ff],
      { start: 0x4e00, end: 0x9fff },
    ],
    prohibitStartIntervals: [[0x3001, 0x3002], [0x30fb, 0x30fe]],
    prohibitEndIntervals: [{ start: 0xff08, end: 0xff08 }],
    ...overrides,
  };
}

function minimalV2Asset(overrides = {}) {
  return {
    version: 2,
    unitsPerEm: 1000,
    fontSizePx: 16,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    codePoints: [],
    advancesUnits: [],
    ...overrides,
  };
}

const RICH_V2_GOLDEN_HEX =
  '464146310200000007000000800000003801000003000000000800000000804100c0cc440000cd43000086420040874411faed5e0b000000010000000b0000000300000003000000020000000100000080000000ac000000d80000000801000020010000300100009feee0bd010000000500000002000000000000000000000020000000410000004200000056000000610000007e000000bd000000013000002d4e000000f60100ffff1000000024440000a8440000a4440000b04400008c44000088440000b4420000004500000045008000450000c0442000000041000000000080c2000000004100000056000000000020c300000000ffff1000feff1000000000c200000000200000007e000000004e0000ff9f0000b0d70000ffd700000130000002300000fb300000fe30000008ff000008ff0000';

const MINIMAL_V2_GOLDEN_HEX =
  '464146310200000000000000800000008000000000000000e803000000008041000048440000484300000000ffffffff0000000000000000010000000000000000000000000000000000000000000000800000008000000080000000800000008000000080000000f81749330100000000000000000000000000000000000000';

function toHex(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

function toDataView(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// Mirrors the v2 checksum definition: FNV-1a32 over the whole buffer with the
// four checksum bytes at offset 104 fed as zero.
function resealV2(bytes) {
  const out = bytes.slice();
  const dv = toDataView(out);
  dv.setUint32(V2_CHECKSUM_OFFSET, 0, true);
  let hash = 0x811c9dc5;
  for (let i = 0; i < out.byteLength; i += 1) {
    hash ^= out[i];
    hash = Math.imul(hash, 0x01000193);
  }
  dv.setUint32(V2_CHECKSUM_OFFSET, hash >>> 0, true);
  return out;
}

function mutateV2(base, mutate, { reseal = true } = {}) {
  const out = base.slice();
  const dv = toDataView(out);
  mutate(dv, out);
  return reseal ? resealV2(out) : out;
}

function setU32(bytes, offset, value) {
  return mutateV2(bytes, (dv) => dv.setUint32(offset, value >>> 0, true));
}

function setF32(bytes, offset, value) {
  return mutateV2(bytes, (dv) => dv.setFloat32(offset, value, true));
}

function setF32Bits(bytes, offset, bits) {
  return mutateV2(bytes, (dv) => dv.setUint32(offset, bits >>> 0, true));
}

function assertRejects(bytes, label, pattern) {
  assert.throws(
    () => decodeFontAsset(bytes),
    (err) => {
      assert.ok(err instanceof RangeError || err instanceof TypeError, `${label}: expected RangeError/TypeError, got ${err && err.name}`);
      if (pattern) assert.match(err.message, pattern, label);
      return true;
    },
    `decodeFontAsset must reject ${label}`,
  );
}

function assertEncodeRejects(asset, options, label, pattern) {
  assert.throws(
    () => (options === undefined ? encodeFontAsset(asset) : encodeFontAsset(asset, options)),
    (err) => {
      assert.ok(err instanceof RangeError || err instanceof TypeError, `${label}: expected RangeError/TypeError, got ${err && err.name}`);
      if (pattern) assert.match(err.message, pattern, label);
      return true;
    },
    `encodeFontAsset must reject ${label}`,
  );
}

// Offsets for the fixed rich golden sample (11 codes, 3 kerns, 3 coverage, 2
// prohibitStart, 1 prohibitEnd intervals).
const RICH_OFFSETS = Object.freeze({
  codepoints: 128,
  advances: 172,
  kern: 216,
  coverage: 264,
  prohibitStart: 288,
  prohibitEnd: 304,
  total: 312,
});

test('M159 v1 decode stays read-only compatible; default encode is v2 and v1 fixture stays byte-identical via explicit version 1', () => {
  const fixture = new Uint8Array(readFileSync(V1_FIXTURE_URL));
  const decodedV1 = decodeFontAsset(fixture);

  assert.equal(decodedV1.version, 1);
  assert.equal(FONT_ASSET_VERSION, 2);
  // v1 decode returns exactly the legacy shape: no v2 units/metadata keys leak in.
  for (const key of [
    'ascenderUnits', 'descenderUnits', 'lineGapUnits', 'xHeightUnits',
    'ascenderPx', 'descenderPx', 'lineGapPx', 'xHeightPx',
    'advancesUnits', 'kernPairsUnits',
    'metricAlgoVersion', 'shapingFlags', 'coverageSource',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(decodedV1, key), false, `v1 decode must not expose ${key}`);
  }

  // Explicit { version: 1 } and an explicit asset.version === 1 still
  // reproduce the committed v1 fixture byte-for-byte (migration-window path).
  assert.equal(toHex(encodeFontAsset(decodedV1, { version: 1 })), toHex(fixture));
  assert.equal(toHex(encodeFontAsset({ ...decodedV1, version: 1 })), toHex(fixture));
  // decodedV1 carries version: 1 itself, so a bare default encode of it also
  // stays on the v1 path and reproduces the fixture exactly.
  assert.equal(toHex(encodeFontAsset(decodedV1)), toHex(fixture));

  // Default encode (no version anywhere) now emits v2: the rich v2 asset
  // without its version field encodes to the same pinned v2 golden bytes.
  const v2Bytes = encodeFontAsset(richV2Asset());
  assert.equal(decodeFontAsset(v2Bytes).version, 2);
  assert.equal(toDataView(v2Bytes).getUint32(OFF.version, true), 2);
  assert.equal(toHex(encodeFontAsset({ ...richV2Asset(), version: undefined })), toHex(v2Bytes));
  assert.equal(toHex(encodeFontAsset(richV2Asset())), RICH_V2_GOLDEN_HEX);

  // Fail-closed flip: a legacy v1 px-shaped asset (advances/ascent, no units
  // fields and no version) can no longer ride the default path into v1; the
  // default v2 encoder demands the units-based shape and rejects it. Callers
  // that still hold v1 input must opt in explicitly.
  const v1ShapedDefault = {
    unitsPerEm: 2048,
    fontSizePx: 16,
    ascent: 12.75,
    descent: 3.5,
    lineGap: 0.5,
    xHeight: null,
    codePoints: [0x41],
    advances: [10],
  };
  assertEncodeRejects(v1ShapedDefault, undefined, 'v1 px-shaped asset on the new v2 default', /advancesUnits/);

  // Unsupported versions fail closed.
  assertRejects(setU32(fixture, OFF.version, 3), 'version 3 (v1 payload)', /unsupported FAF1 version/);
  assertRejects(setU32(fixture, OFF.version, 0), 'version 0 (v1 payload)', /unsupported FAF1 version/);
  // A v1 payload relabelled as v2 must never pass the v2 checksum/validation.
  assertRejects(setU32(fixture, OFF.version, 2), 'v1 payload relabelled v2');
  // Malformed magic throws TypeError regardless of version.
  const badMagic = fixture.slice();
  badMagic[0] = 0x00;
  assertRejects(badMagic, 'bad magic', /invalid FAF1 magic/);
});

test('M140 v2 rich sample encodes to pinned golden bytes and decodes to full units+px shape', () => {
  const asset = richV2Asset();
  const bytes = encodeFontAsset(asset);
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.byteLength, RICH_OFFSETS.total);
  assert.equal(toHex(bytes), RICH_V2_GOLDEN_HEX, 'rich v2 sample must match the pinned golden vector');

  const dv = toDataView(bytes);
  assert.equal(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]), FONT_ASSET_MAGIC);
  assert.equal(dv.getUint32(OFF.version, true), V2_VERSION);
  assert.equal(dv.getUint32(OFF.flags, true), FONT_ASSET_FLAG_HAS_XHEIGHT | FONT_ASSET_FLAG_HAS_KERN | FONT_ASSET_FLAG_HAS_COVERAGE);
  assert.equal(dv.getUint32(OFF.headerBytes, true), FONT_ASSET_HEADER_BYTES);
  assert.equal(dv.getUint32(OFF.totalBytes, true), RICH_OFFSETS.total);
  assert.equal(dv.getUint32(OFF.faceIndex, true), 3);
  assert.equal(dv.getUint32(OFF.unitsPerEm, true), 2048);
  assert.equal(dv.getFloat32(OFF.fontSizePx, true), 16);
  assert.equal(dv.getFloat32(OFF.ascenderUnits, true), 1638);
  assert.equal(dv.getFloat32(OFF.descenderUnits, true), 410);
  assert.equal(dv.getFloat32(OFF.lineGapUnits, true), 67);
  assert.equal(dv.getUint32(OFF.xHeightUnits, true), new DataView(new Float32Array([1082]).buffer).getUint32(0, true));
  assert.equal(dv.getUint32(OFF.fontHash, true), 0x5eedfa11);
  assert.equal(dv.getUint32(OFF.glyphCount, true), 11);
  assert.equal(dv.getUint32(OFF.advanceMode, true), FONT_ASSET_ADVANCE_MODE_CODEPOINT);
  assert.equal(dv.getUint32(OFF.advanceCount, true), 11);
  assert.equal(dv.getUint32(OFF.kernCount, true), 3);
  assert.equal(dv.getUint32(OFF.coverageCount, true), 3);
  assert.equal(dv.getUint32(OFF.prohibitStartCount, true), 2);
  assert.equal(dv.getUint32(OFF.prohibitEndCount, true), 1);
  assert.equal(dv.getUint32(OFF.codepointsOffset, true), RICH_OFFSETS.codepoints);
  assert.equal(dv.getUint32(OFF.advancesOffset, true), RICH_OFFSETS.advances);
  assert.equal(dv.getUint32(OFF.kernOffset, true), RICH_OFFSETS.kern);
  assert.equal(dv.getUint32(OFF.coverageOffset, true), RICH_OFFSETS.coverage);
  assert.equal(dv.getUint32(OFF.prohibitStartOffset, true), RICH_OFFSETS.prohibitStart);
  assert.equal(dv.getUint32(OFF.prohibitEndOffset, true), RICH_OFFSETS.prohibitEnd);
  assert.equal(dv.getUint32(OFF.metricAlgoVersion, true), 1);
  assert.equal(dv.getUint32(OFF.shapingFlags, true), SHAPING_GPOS_KERN | SHAPING_GSUB_LIGA);
  assert.equal(dv.getUint32(OFF.coverageSource, true), COVERAGE_EXPLICIT);
  assert.equal(dv.getUint32(OFF.reserved0, true), 0);
  assert.equal(dv.getUint32(OFF.reserved1, true), 0);

  // The stored checksum is over the whole buffer with 104..107 zeroed, and is
  // therefore distinct from the v1 payload-only FNV-1a32 over [128, total).
  assert.equal(dv.getUint32(OFF.checksum, true), toDataView(resealV2(bytes)).getUint32(OFF.checksum, true));
  assert.notEqual(
    dv.getUint32(OFF.checksum, true),
    fnv1a32Bytes(bytes, FONT_ASSET_HEADER_BYTES, bytes.byteLength),
    'v2 whole-buffer checksum must cover header metadata, not just payload',
  );

  const decoded = decodeFontAsset(bytes);
  assert.deepEqual(decoded, {
    version: 2,
    flags: 7,
    faceIndex: 3,
    unitsPerEm: 2048,
    fontSizePx: 16,
    ascenderUnits: 1638,
    descenderUnits: 410,
    lineGapUnits: 67,
    xHeightUnits: 1082,
    ascenderPx: 12.796875,
    descenderPx: 3.203125,
    lineGapPx: 0.5234375,
    xHeightPx: 8.453125,
    ascent: 12.796875,
    descent: 3.203125,
    lineGap: 0.5234375,
    xHeight: 8.453125,
    hasXHeight: true,
    fontHash: 0x5eedfa11,
    glyphCount: 11,
    advanceMode: FONT_ASSET_ADVANCE_MODE_CODEPOINT,
    metricAlgoVersion: 1,
    shapingFlags: SHAPING_GPOS_KERN | SHAPING_GSUB_LIGA,
    coverageSource: COVERAGE_EXPLICIT,
    advancesUnits: [656, 1344, 1312, 1408, 1120, 1088, 90, 2048, 2048, 2056, 1536],
    advances: [5.125, 10.5, 10.25, 11, 8.75, 8.5, 0.703125, 16, 16, 16.0625, 12],
    kernPairsUnits: [
      { left: 0x20, right: 0x41, value: -64 },
      { left: 0x41, right: 0x56, value: -160 },
      { left: 0x10ffff, right: 0x10fffe, value: -32 },
    ],
    kernPairs: [
      { left: 0x20, right: 0x41, value: -0.5 },
      { left: 0x41, right: 0x56, value: -1.25 },
      { left: 0x10ffff, right: 0x10fffe, value: -0.25 },
    ],
    codePoints: [0x20, 0x41, 0x42, 0x56, 0x61, 0x7e, 0xbd, 0x3001, 0x4e2d, 0x1f600, 0x10ffff],
    coverageIntervals: [
      { start: 0x20, end: 0x7e },
      { start: 0x4e00, end: 0x9fff },
      { start: 0xd7b0, end: 0xd7ff },
    ],
    prohibitStartIntervals: [
      { start: 0x3001, end: 0x3002 },
      { start: 0x30fb, end: 0x30fe },
    ],
    prohibitEndIntervals: [{ start: 0xff08, end: 0xff08 }],
  });

  // Legacy lookup helpers operate on the derived px compatibility tables.
  assert.equal(advanceForCodePoint(decoded, 0x41), 10.5);
  assert.equal(advanceForCodePoint(decoded, 0xbd), 0.703125);
  assert.equal(advanceForCodePoint(decoded, 0x9999), undefined);
  assert.equal(kernForPair(decoded, 0x41, 0x56), -1.25);
  assert.equal(kernForPair(decoded, 0x41, 0x42), 0);
  assert.equal(codePointInIntervals(decoded.coverageIntervals, 0x41), true);
  assert.equal(codePointInIntervals(decoded.coverageIntervals, 0x7f), false);

  // Decode -> re-encode is a byte-exact fixed point carrying version 2 itself.
  assert.equal(toHex(encodeFontAsset(decoded)), RICH_V2_GOLDEN_HEX);

  // ArrayBuffer and offset views decode the same.
  assert.deepEqual(decodeFontAsset(bytes.buffer.slice(0)), decoded);
  const padded = new Uint8Array(bytes.byteLength + 16);
  padded.set(bytes, 16);
  assert.deepEqual(decodeFontAsset(padded.subarray(16, 16 + bytes.byteLength)), decoded);
});

test('M140 v2 minimal asset uses the explicit xHeight sentinel and pins minimal bytes', () => {
  const bytes = encodeFontAsset(minimalV2Asset());
  assert.equal(bytes.byteLength, 128, 'empty v2 asset is header-only');
  assert.equal(toHex(bytes), MINIMAL_V2_GOLDEN_HEX);

  const dv = toDataView(bytes);
  assert.equal(dv.getUint32(OFF.version, true), V2_VERSION);
  assert.equal(dv.getUint32(OFF.flags, true), 0);
  assert.equal(dv.getUint32(OFF.xHeightUnits, true), V2_XHEIGHT_SENTINEL);
  assert.equal(dv.getUint32(OFF.metricAlgoVersion, true), 1);
  assert.equal(dv.getUint32(OFF.shapingFlags, true), 0);
  assert.equal(dv.getUint32(OFF.coverageSource, true), COVERAGE_NONE);
  assert.equal(dv.getUint32(OFF.reserved0, true), 0);
  assert.equal(dv.getUint32(OFF.reserved1, true), 0);

  const decoded = decodeFontAsset(bytes);
  assert.equal(decoded.version, 2);
  assert.equal(decoded.flags, 0);
  assert.equal(decoded.xHeightUnits, null);
  assert.equal(decoded.xHeightPx, null);
  assert.equal(decoded.xHeight, null);
  assert.equal(decoded.hasXHeight, false);
  assert.equal(decoded.metricAlgoVersion, 1);
  assert.equal(decoded.shapingFlags, 0);
  assert.equal(decoded.coverageSource, COVERAGE_NONE);
  assert.equal(decoded.ascenderPx, Math.fround(800 * 16 / 1000));
  assert.equal(decoded.descenderPx, Math.fround(200 * 16 / 1000));
  assert.equal(decoded.lineGapPx, 0);
  assert.deepEqual(decoded.codePoints, []);
  assert.deepEqual(decoded.advancesUnits, []);
  assert.deepEqual(decoded.advances, []);
  assert.deepEqual(decoded.kernPairsUnits, []);
  assert.deepEqual(decoded.kernPairs, []);
  assert.deepEqual(decoded.coverageIntervals, []);
  assert.equal(toHex(encodeFontAsset(decoded)), MINIMAL_V2_GOLDEN_HEX);

  // Real zero xHeight is distinct from the missing sentinel (flag + raw 0).
  const zero = encodeFontAsset(minimalV2Asset({ xHeightUnits: 0 }));
  const zeroDv = toDataView(zero);
  assert.equal(zeroDv.getUint32(OFF.flags, true) & FONT_ASSET_FLAG_HAS_XHEIGHT, FONT_ASSET_FLAG_HAS_XHEIGHT);
  assert.equal(zeroDv.getUint32(OFF.xHeightUnits, true), 0);
  const decodedZero = decodeFontAsset(zero);
  assert.equal(decodedZero.hasXHeight, true);
  assert.equal(decodedZero.xHeightUnits, 0);
  assert.equal(decodedZero.xHeightPx, 0);
  assert.equal(decodedZero.xHeight, 0);

  // Explicit null is the same as omitting xHeightUnits.
  assert.equal(toHex(encodeFontAsset(minimalV2Asset({ xHeightUnits: null }))), MINIMAL_V2_GOLDEN_HEX);
});

test('M140 v2 metadata: metricAlgoVersion, shapingFlags, coverageSource defaults and round-trips', () => {
  // Default coverageSource follows coverage table presence: explicit when the
  // caller supplied intervals, none when the table is empty.
  assert.equal(decodeFontAsset(encodeFontAsset(minimalV2Asset({ coverageIntervals: [[0x20, 0x7e]] }))).coverageSource, COVERAGE_EXPLICIT);
  assert.equal(decodeFontAsset(encodeFontAsset(minimalV2Asset())).coverageSource, COVERAGE_NONE);

  for (const source of [COVERAGE_CMAP_PROBE, COVERAGE_EXPLICIT, COVERAGE_ADVANCE_TABLE]) {
    const asset = minimalV2Asset({ coverageIntervals: [[0x20, 0x7e]], coverageSource: source });
    const decoded = decodeFontAsset(encodeFontAsset(asset));
    assert.equal(decoded.coverageSource, source);
    assert.equal(decoded.metricAlgoVersion, 1);
  }

  // shapingFlags accepts every documented bit and preserves the value.
  for (const flags of [0, 1, 2, 4, 8, SHAPING_GPOS_KERN | SHAPING_KERN_TABLE, 0xf]) {
    const decoded = decodeFontAsset(encodeFontAsset(minimalV2Asset({ shapingFlags: flags })));
    assert.equal(decoded.shapingFlags, flags);
  }

  // metricAlgoVersion defaults to 1 and surfaces nonzero caller values for
  // cache-key binding (0 stays an invalid sentinel).
  assert.equal(decodeFontAsset(encodeFontAsset(minimalV2Asset({ metricAlgoVersion: 7 }))).metricAlgoVersion, 7);
  assert.equal(decodeFontAsset(encodeFontAsset(minimalV2Asset({ metricAlgoVersion: 0xffffffff }))).metricAlgoVersion, 0xffffffff);

  // Encoder fail-closed metadata validation.
  assertEncodeRejects(minimalV2Asset({ metricAlgoVersion: 0 }), undefined, 'metricAlgoVersion 0');
  assertEncodeRejects(minimalV2Asset({ metricAlgoVersion: -1 }), undefined, 'metricAlgoVersion -1');
  assertEncodeRejects(minimalV2Asset({ metricAlgoVersion: 1.5 }), undefined, 'metricAlgoVersion 1.5');
  assertEncodeRejects(minimalV2Asset({ shapingFlags: 0x10 }), undefined, 'shapingFlags bit 4');
  assertEncodeRejects(minimalV2Asset({ shapingFlags: 0x80000000 }), undefined, 'shapingFlags high bit');
  assertEncodeRejects(minimalV2Asset({ shapingFlags: -1 }), undefined, 'shapingFlags -1');
  assertEncodeRejects(minimalV2Asset({ coverageSource: 4 }), undefined, 'coverageSource 4');
  assertEncodeRejects(minimalV2Asset({ coverageSource: COVERAGE_EXPLICIT }), undefined, 'coverageSource explicit without table');
  assertEncodeRejects(minimalV2Asset({ coverageIntervals: [[0x20, 0x7e]], coverageSource: COVERAGE_NONE }), undefined, 'coverageSource none with table');
  assertEncodeRejects(minimalV2Asset({ coverageSource: -1 }), undefined, 'coverageSource -1');
});

test('M140 v2 encoder/decoder normalize ordering and preserve determinism', () => {
  const asset = richV2Asset();
  const canonical = encodeFontAsset(asset);

  const shuffled = richV2Asset({
    codePoints: asset.codePoints.slice().reverse(),
    advancesUnits: asset.advancesUnits.slice().reverse(),
    kernPairsUnits: asset.kernPairsUnits.slice().reverse(),
    coverageIntervals: [
      { start: 0x4e00, end: 0x9fff },
      { start: 0x20, end: 0x7e },
      [0xd7b0, 0xd7ff],
    ],
    prohibitStartIntervals: asset.prohibitStartIntervals.slice().reverse(),
    prohibitEndIntervals: asset.prohibitEndIntervals.slice().reverse(),
  });
  assert.equal(toHex(encodeFontAsset(shuffled)), toHex(canonical), 'shuffled input must normalize to identical bytes');

  // The golden sample's coverage/prohibit intervals survive exactly (the
  // sort order moves 0x4e00 before 0xd7b0, matching the decoder's canonical order).
  const decoded = decodeFontAsset(canonical);
  assert.deepEqual(decoded.coverageIntervals, [
    { start: 0x20, end: 0x7e },
    { start: 0x4e00, end: 0x9fff },
    { start: 0xd7b0, end: 0xd7ff },
  ]);

  // Adjacent/overlapping intervals merge; zero kern pairs are dropped silently.
  const merged = encodeFontAsset(minimalV2Asset({
    codePoints: [0x41],
    advancesUnits: [500],
    kernPairsUnits: [[0x41, 0x42, 0.0]],
    coverageIntervals: [[0x20, 0x30], [0x31, 0x40], [0x40, 0x45]],
  }));
  const decodedMerged = decodeFontAsset(merged);
  assert.deepEqual(decodedMerged.coverageIntervals, [{ start: 0x20, end: 0x45 }]);
  assert.deepEqual(decodedMerged.kernPairsUnits, []);
  assert.deepEqual(decodedMerged.kernPairs, []);
  assert.equal(decodedMerged.flags & FONT_ASSET_FLAG_HAS_KERN, 0);

  // Duplicate or invalid entries still fail closed.
  assertEncodeRejects(minimalV2Asset({ codePoints: [0x41, 0x41], advancesUnits: [1, 2] }), undefined, 'duplicate code point');
  assertEncodeRejects(minimalV2Asset({ kernPairsUnits: [[0x41, 0x42, 1], [0x41, 0x42, 2]] }), undefined, 'duplicate kern pair');
  assertEncodeRejects(minimalV2Asset({ codePoints: [0xd800], advancesUnits: [1] }), undefined, 'surrogate code point');
  assertEncodeRejects(minimalV2Asset({ codePoints: [0x110000], advancesUnits: [1] }), undefined, 'out-of-range code point');
  assertEncodeRejects(minimalV2Asset({ codePoints: [0x41, 0x42], advancesUnits: [1] }), undefined, 'advancesUnits missing entry');
  assertEncodeRejects(minimalV2Asset({ codePoints: [0x41], advancesUnits: [] }), undefined, 'advancesUnits length mismatch');
  assertEncodeRejects(minimalV2Asset({ codePoints: [0x41], advancesUnits: [-1] }), undefined, 'negative advance units');
  assertEncodeRejects(minimalV2Asset({ codePoints: [0x41], advancesUnits: [Number.NaN] }), undefined, 'NaN advance units');
  assertEncodeRejects(minimalV2Asset({ codePoints: [0x41], advancesUnits: [Number.POSITIVE_INFINITY] }), undefined, 'infinite advance units');
  assertEncodeRejects(minimalV2Asset({ kernPairsUnits: [[0xd800, 0x41, -1]] }), undefined, 'surrogate kern code point');
  assertEncodeRejects(minimalV2Asset({ coverageIntervals: [[0x40, 0x20]] }), undefined, 'inverted interval');
  assertEncodeRejects(minimalV2Asset({ coverageIntervals: [[0xd7ff, 0xe000]] }), undefined, 'interval intersecting surrogates');

  // Repeated encode is byte-identical and decode->encode is a fixed point.
  assert.equal(toHex(encodeFontAsset(asset)), toHex(encodeFontAsset(asset)));
});

test('M140 v2 f32 px derivation uses the pinned two-step op order and rejects overflow', () => {
  // Probe where one-step f32(u*s/upem) differs from the canonical two-step
  // f32(f32(f32(u) * f32(s)) / f32(upem)) order.
  const units = Math.fround(0.1);
  const sizePx = 13;
  const upem = 1000;
  const twoStep = Math.fround(Math.fround(Math.fround(units) * Math.fround(sizePx)) / Math.fround(upem));
  const oneStep = Math.fround((units * sizePx) / upem);
  assert.equal(twoStep, 0.0013000001199543476);
  assert.equal(oneStep, 0.0013000000035390258);
  assert.notEqual(twoStep, oneStep, 'probe must discriminate the two-step f32 rounding order');

  const bytes = encodeFontAsset(minimalV2Asset({
    unitsPerEm: upem,
    fontSizePx: sizePx,
    ascenderUnits: 777,
    descenderUnits: 215,
    lineGapUnits: -37,
    xHeightUnits: 500,
    codePoints: [0x41, 0x42],
    advancesUnits: [units, 510],
    kernPairsUnits: [[0x41, 0x42, -81]],
  }));
  const decoded = decodeFontAsset(bytes);
  assert.equal(decoded.advances[0], twoStep);
  assert.notEqual(decoded.advances[0], oneStep);
  assert.equal(decoded.advances[1], Math.fround(Math.fround(Math.fround(510) * Math.fround(sizePx)) / Math.fround(upem)));
  assert.equal(decoded.ascenderPx, Math.fround(Math.fround(Math.fround(777) * Math.fround(sizePx)) / Math.fround(upem)));
  assert.equal(decoded.descenderPx, Math.fround(Math.fround(Math.fround(215) * Math.fround(sizePx)) / Math.fround(upem)));
  assert.equal(decoded.lineGapPx, Math.fround(Math.fround(Math.fround(-37) * Math.fround(sizePx)) / Math.fround(upem)));
  assert.equal(decoded.xHeightPx, Math.fround(Math.fround(Math.fround(500) * Math.fround(sizePx)) / Math.fround(upem)));
  assert.equal(decoded.kernPairs[0].value, Math.fround(Math.fround(Math.fround(-81) * Math.fround(sizePx)) / Math.fround(upem)));

  // A metrics-scale probe whose product rounding is visible in ascenderPx.
  const metricDecoded = decodeFontAsset(encodeFontAsset(minimalV2Asset({
    unitsPerEm: upem,
    fontSizePx: sizePx,
    ascenderUnits: units,
    descenderUnits: 0,
    lineGapUnits: 0,
    codePoints: [],
    advancesUnits: [],
  })));
  assert.equal(metricDecoded.ascenderPx, twoStep);
  assert.notEqual(metricDecoded.ascenderPx, oneStep);

  // Encoder rejects unit values whose derived px would overflow f32.
  assertEncodeRejects(
    minimalV2Asset({ ascenderUnits: 3.4028234663852886e38, fontSizePx: 16 }),
    undefined,
    'ascender px overflow',
    /overflows f32/,
  );
  assertEncodeRejects(
    minimalV2Asset({ codePoints: [0x41], advancesUnits: [3.4028234663852886e38], fontSizePx: 16 }),
    undefined,
    'advance px overflow',
    /overflows f32/,
  );
  // Decoder rejects the same overflow when it is present in a resealed buffer
  // (max finite f32 units * 16px / 2048upem overflows the multiply).
  const base = encodeFontAsset(richV2Asset());
  const overflowDecode = setF32Bits(
    base,
    RICH_OFFSETS.advances,
    0x7f7fffff,
  );
  assertRejects(overflowDecode, 'decoded advance units overflow', /overflows f32/);
});

test('M140 v2 checksum covers header and payload; any unrepaired mutation fails', () => {
  const base = encodeFontAsset(richV2Asset());
  const dv = toDataView(base);
  const expectedChecksum = dv.getUint32(OFF.checksum, true);

  // Payload bit flip without resealing.
  const payload = base.slice();
  payload[RICH_OFFSETS.kern + 9] ^= 0xff;
  assertRejects(payload, 'payload flip without reseal', /checksum mismatch/);

  // Header-only metadata/count/offset flips without resealing must also fail:
  // this is what distinguishes the v2 whole-buffer checksum from v1's payload-only one.
  for (const [label, mutate] of [
    ['faceIndex', (d) => d.setUint32(OFF.faceIndex, 4, true)],
    ['unitsPerEm', (d) => d.setUint32(OFF.unitsPerEm, 4096, true)],
    ['fontSizePx', (d) => d.setFloat32(OFF.fontSizePx, 32, true)],
    ['flags', (d) => d.setUint32(OFF.flags, 3, true)],
    ['metricAlgoVersion', (d) => d.setUint32(OFF.metricAlgoVersion, 2, true)],
    ['shapingFlags', (d) => d.setUint32(OFF.shapingFlags, 7, true)],
    ['coverageSource', (d) => d.setUint32(OFF.coverageSource, 1, true)],
    ['kernCount', (d) => d.setUint32(OFF.kernCount, 2, true)],
    ['codepointsOffset', (d) => d.setUint32(OFF.codepointsOffset, 132, true)],
    ['reserved0', (d) => d.setUint32(OFF.reserved0, 1, true)],
  ]) {
    const mutated = base.slice();
    mutate(toDataView(mutated));
    assertRejects(mutated, `header ${label} flip without reseal`, /checksum mismatch/);
  }

  // Corrupting the stored checksum itself (without resealing) fails too.
  const badChecksum = mutateV2(base, (d) => d.setUint32(OFF.checksum, expectedChecksum ^ 1, true), { reseal: false });
  assertRejects(badChecksum, 'stored checksum corruption', /checksum mismatch/);

  // Resealing proves the semantic gate (not the checksum) rejects bad metadata.
  assertRejects(setU32(base, OFF.metricAlgoVersion, 0), 'resealed metricAlgoVersion 0', /metricAlgoVersion/);
  assertRejects(setU32(base, OFF.shapingFlags, 0x10), 'resealed shapingFlags 0x10', /shapingFlags/);
  assertRejects(setU32(base, OFF.coverageSource, 4), 'resealed coverageSource 4', /coverageSource/);
});

test('M140 v2 decoder rejects xHeight sentinel/flag inconsistencies and header violations (resealed)', () => {
  const base = encodeFontAsset(richV2Asset());
  const minimal = encodeFontAsset(minimalV2Asset());

  // Sentinel semantics on rich base (HAS_XHEIGHT set, real units 1082).
  assertRejects(
    mutateV2(base, (dv) => {
      dv.setUint32(OFF.flags, dv.getUint32(OFF.flags, true) & ~FONT_ASSET_FLAG_HAS_XHEIGHT, true);
      dv.setUint32(OFF.xHeightUnits, 1082, true);
    }),
    'flag clear with non-sentinel xHeight',
    /sentinel/,
  );
  assertRejects(
    mutateV2(base, (dv) => dv.setUint32(OFF.xHeightUnits, V2_XHEIGHT_SENTINEL, true)),
    'flag set with sentinel xHeight',
    /sentinel/,
  );
  // Sentinel semantics on minimal base (HAS_XHEIGHT clear, sentinel 0xFFFFFFFF).
  assertRejects(
    mutateV2(minimal, (dv) => dv.setUint32(OFF.xHeightUnits, 0, true)),
    'flag clear with legacy zero xHeight',
    /sentinel/,
  );
  assertRejects(
    mutateV2(minimal, (dv) => {
      dv.setUint32(OFF.flags, dv.getUint32(OFF.flags, true) | FONT_ASSET_FLAG_HAS_XHEIGHT, true);
      dv.setUint32(OFF.xHeightUnits, V2_XHEIGHT_SENTINEL, true);
    }),
    'flag set with sentinel xHeight (minimal)',
    /sentinel/,
  );
  assertRejects(setF32Bits(base, OFF.xHeightUnits, 0x80000000), 'xHeight -0', /negative zero/);
  assertRejects(setF32Bits(base, OFF.xHeightUnits, 0x7fc00000), 'xHeight NaN', /finite/);
  assertRejects(setF32(base, OFF.xHeightUnits, -1), 'xHeight negative', />= 0/);

  // Header metadata.
  assertRejects(setU32(base, OFF.headerBytes, 127), 'headerBytes 127', /header size/);
  assertRejects(setU32(base, OFF.advanceMode, 2), 'advanceMode 2', /advance mode/);
  assertRejects(setU32(base, OFF.glyphCount, 10), 'glyphCount != advanceCount', /glyphCount/);
  assertRejects(setU32(base, OFF.unitsPerEm, 0), 'unitsPerEm 0', /unitsPerEm/);
  assertRejects(setU32(base, OFF.flags, 0x8), 'unknown flag bit3', /unknown flag/);
  assertRejects(setU32(base, OFF.flags, 0x80000000), 'unknown flag high bit', /unknown flag/);
  assertRejects(setU32(base, OFF.reserved0, 1), 'reserved0 nonzero', /reserved/);
  assertRejects(setU32(base, OFF.reserved1, 1), 'reserved1 nonzero', /reserved/);
  assertRejects(setU32(base, OFF.shapingFlags, 0x80000000), 'shapingFlags high bit', /shapingFlags/);

  // Flag/count consistency.
  assertRejects(
    mutateV2(base, (dv) => dv.setUint32(OFF.flags, dv.getUint32(OFF.flags, true) & ~FONT_ASSET_FLAG_HAS_KERN, true)),
    'HAS_KERN flag clear with kernCount 3',
    /HAS_KERN/,
  );
  assertRejects(
    mutateV2(minimal, (dv) => dv.setUint32(OFF.flags, FONT_ASSET_FLAG_HAS_KERN, true)),
    'HAS_KERN flag set with kernCount 0',
    /HAS_KERN/,
  );
  assertRejects(
    mutateV2(base, (dv) => dv.setUint32(OFF.flags, dv.getUint32(OFF.flags, true) & ~FONT_ASSET_FLAG_HAS_COVERAGE, true)),
    'HAS_COVERAGE flag clear with coverageCount 3',
    /HAS_COVERAGE/,
  );
  assertRejects(
    mutateV2(minimal, (dv) => dv.setUint32(OFF.flags, FONT_ASSET_FLAG_HAS_COVERAGE, true)),
    'HAS_COVERAGE flag set with coverageCount 0',
    /HAS_COVERAGE/,
  );
  assertRejects(
    mutateV2(base, (dv) => dv.setUint32(OFF.coverageSource, COVERAGE_NONE, true)),
    'coverageSource none with coverage table',
    /coverageSource/,
  );
  assertRejects(
    mutateV2(minimal, (dv) => dv.setUint32(OFF.coverageSource, COVERAGE_EXPLICIT, true)),
    'coverageSource explicit without coverage table',
    /coverageSource/,
  );

  // Non-finite, negative, negative-zero and out-of-range metric fields.
  for (const [offset, value, label] of [
    [OFF.fontSizePx, 0, 'fontSizePx 0'],
    [OFF.fontSizePx, -1, 'fontSizePx -1'],
    [OFF.fontSizePx, Number.NaN, 'fontSizePx NaN'],
    [OFF.fontSizePx, Number.POSITIVE_INFINITY, 'fontSizePx +Inf'],
    [OFF.ascenderUnits, -1, 'ascenderUnits -1'],
    [OFF.ascenderUnits, Number.NaN, 'ascenderUnits NaN'],
    [OFF.descenderUnits, -1, 'descenderUnits -1'],
    [OFF.descenderUnits, Number.POSITIVE_INFINITY, 'descenderUnits +Inf'],
    [OFF.lineGapUnits, Number.NaN, 'lineGapUnits NaN'],
  ]) {
    assertRejects(setF32(base, offset, value), label);
  }
  for (const [offset, label] of [
    [OFF.fontSizePx, 'fontSizePx -0'],
    [OFF.ascenderUnits, 'ascenderUnits -0'],
    [OFF.descenderUnits, 'descenderUnits -0'],
    [OFF.lineGapUnits, 'lineGapUnits -0'],
  ]) {
    assertRejects(setF32Bits(base, offset, 0x80000000), label, /negative zero/);
  }

  // Buffer length / canonical section offsets.
  assertRejects(base.subarray(0, base.byteLength - 1), 'truncated v2 buffer', /totalBytes/);
  const padded = new Uint8Array(base.byteLength + 4);
  padded.set(base);
  assertRejects(padded, 'over-long v2 buffer', /totalBytes/);
  assertRejects(setU32(base, OFF.totalBytes, base.byteLength - 8), 'totalBytes smaller than buffer', /totalBytes/);
  for (const [offset, value, label] of [
    [OFF.codepointsOffset, 132, 'codepointsOffset 132'],
    [OFF.advancesOffset, RICH_OFFSETS.advances + 4, 'advancesOffset +4'],
    [OFF.kernOffset, RICH_OFFSETS.kern + 4, 'kernOffset +4'],
    [OFF.coverageOffset, RICH_OFFSETS.coverage + 4, 'coverageOffset +4'],
    [OFF.prohibitStartOffset, RICH_OFFSETS.prohibitStart + 4, 'prohibitStartOffset +4'],
    [OFF.prohibitEndOffset, RICH_OFFSETS.prohibitEnd + 4, 'prohibitEndOffset +4'],
  ]) {
    assertRejects(setU32(base, offset, value), label, /canonical layout/);
  }
  assertRejects(mutateV2(base, (dv) => {
    dv.setUint32(OFF.glyphCount, 0xffffffff, true);
    dv.setUint32(OFF.advanceCount, 0xffffffff, true);
  }), 'forged huge advance/glyph count', /canonical layout/);
});

test('M140 v2 decoder rejects non-canonical sections and malformed tables (resealed)', () => {
  const base = encodeFontAsset(richV2Asset());
  const cpOff = RICH_OFFSETS.codepoints;
  const advOff = RICH_OFFSETS.advances;
  const kernOff = RICH_OFFSETS.kern;
  const covOff = RICH_OFFSETS.coverage;
  const psOff = RICH_OFFSETS.prohibitStart;

  // codePoints: out-of-range, surrogate, unsorted, duplicate.
  assertRejects(setU32(base, cpOff, 0x110000), 'codePoints out of range', /out of range/);
  assertRejects(setU32(base, cpOff, 0xd800), 'codePoints surrogate', /surrogate/);
  assertRejects(mutateV2(base, (dv) => {
    dv.setUint32(cpOff + 4, 0x41, true);
    dv.setUint32(cpOff + 8, 0x20, true);
  }), 'codePoints unsorted', /strictly ascending/);
  assertRejects(setU32(base, cpOff + 8, 0x20), 'codePoints duplicate', /strictly ascending/);

  // advancesUnits: negative, NaN, -0, non-canonical.
  assertRejects(setF32(base, advOff, -1), 'advancesUnits negative', />= 0/);
  assertRejects(setF32(base, advOff, Number.NaN), 'advancesUnits NaN', /finite/);
  assertRejects(setF32Bits(base, advOff, 0x80000000), 'advancesUnits -0', /negative zero/);
  assertRejects(setF32(base, advOff, Number.POSITIVE_INFINITY), 'advancesUnits +Inf', /finite/);

  // kern records: reserved, code point range/surrogate, zero, -0, NaN, sorting.
  assertRejects(setU32(base, kernOff + 12, 1), 'kern reserved nonzero', /reserved/);
  assertRejects(setU32(base, kernOff + 4, 0x110000), 'kern right out of range', /out of range/);
  assertRejects(setU32(base, kernOff, 0xd800), 'kern left surrogate', /surrogate/);
  assertRejects(setU32(base, kernOff + 4, 0xdfff), 'kern right surrogate', /surrogate/);
  assertRejects(setF32(base, kernOff + 8, 0), 'kern zero value', /zero kern/);
  assertRejects(setF32Bits(base, kernOff + 8, 0x80000000), 'kern -0 value', /negative zero/);
  assertRejects(setF32(base, kernOff + 8, Number.NaN), 'kern NaN value', /finite/);
  assertRejects(setU32(base, kernOff + FONT_ASSET_KERN_RECORD_BYTES, 0x10), 'kern unsorted left', /sorted strictly/);
  assertRejects(mutateV2(base, (dv) => {
    dv.setUint32(kernOff + FONT_ASSET_KERN_RECORD_BYTES, 0x20, true);
    dv.setUint32(kernOff + FONT_ASSET_KERN_RECORD_BYTES + 4, 0x41, true);
  }), 'kern duplicate pair', /sorted strictly/);

  // coverage intervals: inverted, out-of-range, overlap, unsorted, surrogate, adjacent.
  assertRejects(setU32(base, covOff + 4, 0x10), 'interval inverted', /end 16 < start 32/);
  assertRejects(setU32(base, covOff + 4, 0x110000), 'interval out of range', /out of range/);
  assertRejects(setU32(base, covOff + FONT_ASSET_INTERVAL_BYTES, 0x50), 'interval overlapping', /sorted and non-overlapping/);
  assertRejects(setU32(base, covOff + FONT_ASSET_INTERVAL_BYTES + 4, 0xd800), 'interval intersecting surrogates', /surrogates/);
  assertRejects(setU32(base, psOff + 4, 0x30fa), 'adjacent intervals not merged', /adjacent intervals/);
  assertRejects(setU32(base, psOff + 4, 0xd800), 'prohibitStart surrogate intersection', /surrogates/);
  assertRejects(mutateV2(base, (dv) => {
    dv.setUint32(covOff, 0x4e00, true);
    dv.setUint32(covOff + 4, 0x9fff, true);
    dv.setUint32(covOff + FONT_ASSET_INTERVAL_BYTES, 0x20, true);
    dv.setUint32(covOff + FONT_ASSET_INTERVAL_BYTES + 4, 0x7e, true);
  }), 'coverage unsorted record pair', /sorted and non-overlapping/);
  // Boundary code points immediately around the surrogate block remain valid.
  const boundary = encodeFontAsset(minimalV2Asset({
    coverageIntervals: [[0xd7ff, 0xd7ff], [0xe000, 0xe000]],
    prohibitStartIntervals: [[0xd7ff, 0xd7ff], [0xe000, 0xe000]],
    prohibitEndIntervals: [[0xd7ff, 0xd7ff], [0xe000, 0xe000]],
  }));
  assert.deepEqual(decodeFontAsset(boundary).coverageIntervals, [{ start: 0xd7ff, end: 0xd7ff }, { start: 0xe000, end: 0xe000 }]);
});

test('M140 v2 encoder rejects malformed units input and validates options/versions', () => {
  const v2 = richV2Asset();

  // v2 requires units-based fields; legacy v1 px-only assets are not accepted for v2.
  const v1Shaped = {
    unitsPerEm: 2048,
    fontSizePx: 16,
    ascent: 12.75,
    descent: 3.5,
    lineGap: 0.5,
    xHeight: null,
    codePoints: [0x41],
    advances: [10],
  };
  assertEncodeRejects(v1Shaped, { version: 2 }, 'v1 px-only asset as v2', /advancesUnits/);
  for (const field of ['fontSizePx', 'ascenderUnits', 'descenderUnits', 'lineGapUnits']) {
    const missing = { ...v2 };
    delete missing[field];
    assertEncodeRejects(missing, undefined, `v2 missing ${field}`);
  }
  assertEncodeRejects({ ...v2, unitsPerEm: 0 }, undefined, 'v2 unitsPerEm 0');
  assertEncodeRejects({ ...v2, unitsPerEm: 1.5 }, undefined, 'v2 unitsPerEm fractional');
  assertEncodeRejects({ ...v2, fontSizePx: 0 }, undefined, 'v2 fontSizePx 0');
  assertEncodeRejects({ ...v2, fontSizePx: -16 }, undefined, 'v2 fontSizePx negative');
  assertEncodeRejects({ ...v2, fontSizePx: Number.NaN }, undefined, 'v2 fontSizePx NaN');
  assertEncodeRejects({ ...v2, ascenderUnits: -1 }, undefined, 'v2 ascenderUnits negative');
  assertEncodeRejects({ ...v2, ascenderUnits: Number.NaN }, undefined, 'v2 ascenderUnits NaN');
  assertEncodeRejects({ ...v2, descenderUnits: -1 }, undefined, 'v2 descenderUnits negative');
  assertEncodeRejects({ ...v2, descenderUnits: Number.POSITIVE_INFINITY }, undefined, 'v2 descenderUnits Inf');
  assertEncodeRejects({ ...v2, lineGapUnits: Number.NaN }, undefined, 'v2 lineGapUnits NaN');
  assertEncodeRejects({ ...v2, xHeightUnits: -1 }, undefined, 'v2 xHeightUnits negative');
  assertEncodeRejects({ ...v2, xHeightUnits: Number.NaN }, undefined, 'v2 xHeightUnits NaN');
  assertEncodeRejects({ ...v2, faceIndex: -1 }, undefined, 'v2 faceIndex negative');
  assertEncodeRejects({ ...v2, fontHash: 0x1_0000_0000 }, undefined, 'v2 fontHash > u32');
  assertEncodeRejects(null, undefined, 'null asset');
  assertEncodeRejects(undefined, { version: 2 }, 'undefined asset');
  assertEncodeRejects({ ...v2, coverageIntervals: [[0x20, 0x7e]], coverageSource: 4 }, undefined, 'v2 coverageSource 4');
  assertEncodeRejects({ ...v2, shapingFlags: 0x20 }, undefined, 'v2 shapingFlags 0x20');
  assertEncodeRejects({ ...v2, metricAlgoVersion: 0 }, undefined, 'v2 metricAlgoVersion 0');
  assertEncodeRejects({ ...v2, kernPairsUnits: [[0x41, 0x42, Number.NaN]] }, undefined, 'v2 kern NaN');
  assertEncodeRejects({ ...v2, prohibitEndIntervals: [[0x50, 0x40]] }, undefined, 'v2 prohibitEnd inverted');

  // Options/version resolution.
  assert.equal(encodeFontAsset({ ...v2, version: undefined }, { version: 2 }).byteLength, RICH_OFFSETS.total);
  assertEncodeRejects(v2, { version: 1 }, 'v2 asset with conflicting options version 1', /version conflict/);
  assertEncodeRejects({ ...v2, version: 3 }, undefined, 'asset.version 3', /asset\.version/);
  assertEncodeRejects(v2, { version: 3 }, 'options.version 3', /encode version/);
  assertEncodeRejects(v2, { version: 2, extra: true }, 'unknown options key', /unsupported option/);
  assertEncodeRejects(v2, 'v2', 'non-object options', /plain object/);
  assertEncodeRejects(v2, [2], 'array options', /plain object/);

  // v1 encode is now explicit-only (M159): the px-shaped asset needs
  // { version: 1 } (or asset.version === 1) and the bare default path
  // rejects it fail-closed instead of silently emitting v1.
  const v1Bytes = encodeFontAsset(v1Shaped, { version: 1 });
  assert.equal(toDataView(v1Bytes).getUint32(OFF.version, true), 1);
  assert.equal(toHex(encodeFontAsset({ ...v1Shaped, version: 1 })), toHex(v1Bytes));
  assertEncodeRejects(v1Shaped, undefined, 'v1 px-shaped asset on the v2 default', /advancesUnits/);
  assertEncodeRejects(v1Shaped, { version: 3 }, 'v1 asset with options version 3');
  assertEncodeRejects({ ...v1Shaped, version: 2 }, undefined, 'asset.version 2 without units');
});

test('M140 v2 deterministic round-trip fuzz over random valid unit assets', () => {
  let state = 0x0faf140;
  const next = () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state;
  };
  const pick = (max) => next() % max;
  for (let trial = 0; trial < 60; trial += 1) {
    const unitsPerEm = [1000, 1024, 2048, 4096, 600, 1200][pick(6)];
    const fontSizePx = Math.fround([8, 12, 13, 16, 17, 24, 32][pick(7)]);
    const count = 1 + pick(12);
    const cpSet = new Set();
    while (cpSet.size < count) {
      const cp = pick(0xd800);
      if (cp <= 0x10ffff) cpSet.add(cp);
    }
    const codePoints = Array.from(cpSet).sort((a, b) => a - b);
    const advancesUnits = codePoints.map(() => Math.fround(pick(3000) + pick(100) / 100));
    const kernPairsUnits = [];
    if (count >= 2) {
      kernPairsUnits.push([codePoints[0], codePoints[1], Math.fround((pick(200) + 1) * (pick(2) ? -1 : 1) / 16)]);
    }
    const xHeight = pick(2) ? Math.fround(pick(1200)) : null;
    const coverageIntervals = pick(2) ? [[0x20, 0x7e], [0x4e00, 0x9fff]] : [];
    const asset = {
      version: 2,
      unitsPerEm,
      fontSizePx,
      ascenderUnits: Math.fround(pick(1500)),
      descenderUnits: Math.fround(pick(500)),
      lineGapUnits: Math.fround(pick(400) - 200),
      xHeightUnits: xHeight,
      faceIndex: pick(8),
      fontHash: next() >>> 0,
      metricAlgoVersion: 1 + pick(5),
      shapingFlags: pick(16),
      coverageSource: coverageIntervals.length > 0 ? 1 + pick(3) : 0,
      codePoints,
      advancesUnits,
      kernPairsUnits,
      coverageIntervals,
      prohibitStartIntervals: [[0x3001, 0x3002]],
      prohibitEndIntervals: [[0xff08, 0xff08]],
    };
    const bytes = encodeFontAsset(asset);
    const decoded = decodeFontAsset(bytes);
    assert.equal(decoded.version, 2);
    assert.equal(decoded.unitsPerEm, unitsPerEm);
    assert.equal(decoded.fontSizePx, fontSizePx);
    assert.deepEqual(decoded.codePoints, codePoints);
    assert.deepEqual(decoded.advancesUnits, advancesUnits);
    assert.equal(decoded.xHeightUnits, xHeight);
    assert.equal(toHex(encodeFontAsset(decoded)), toHex(bytes), `trial ${trial} must re-encode byte-identically`);
  }
});

test('M140 v2 fuzz: raw mutations throw or stay canonical; resealed mutations throw or stay canonical', () => {
  const base = encodeFontAsset(richV2Asset());
  let state = 0x51eedfa2;
  const next = () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state;
  };

  let rawThrew = 0;
  let rawDecoded = 0;
  for (let trial = 0; trial < 400; trial += 1) {
    const mutated = base.slice();
    const flips = 1 + (next() % 4);
    for (let f = 0; f < flips; f += 1) {
      const pos = next() % mutated.byteLength;
      mutated[pos] ^= 1 + (next() % 255);
    }
    try {
      const decoded = decodeFontAsset(mutated);
      rawDecoded += 1;
      assert.equal(decoded.version, 2);
      assert.equal(toHex(encodeFontAsset(decoded)), toHex(mutated), 'any accepted raw mutation must be canonical');
    } catch (err) {
      assert.ok(err instanceof RangeError || err instanceof TypeError, `raw trial ${trial}: unexpected ${err && err.stack}`);
      rawThrew += 1;
    }
  }
  assert.ok(rawThrew > 0, 'raw mutations must be rejected');
  assert.ok(rawDecoded <= 1, 'raw bit flips should essentially never remain canonical');

  let resealedThrew = 0;
  let resealedDecoded = 0;
  for (let trial = 0; trial < 400; trial += 1) {
    const mutated = base.slice();
    const flips = 1 + (next() % 3);
    for (let f = 0; f < flips; f += 1) {
      const pos = next() % mutated.byteLength;
      mutated[pos] ^= 1 + (next() % 255);
    }
    const resealed = resealV2(mutated);
    try {
      const decoded = decodeFontAsset(resealed);
      resealedDecoded += 1;
      assert.equal(decoded.version, 2);
      assert.equal(toHex(encodeFontAsset(decoded)), toHex(resealed), 'any accepted resealed mutation must be canonical');
    } catch (err) {
      assert.ok(err instanceof RangeError || err instanceof TypeError, `resealed trial ${trial}: unexpected ${err && err.stack}`);
      resealedThrew += 1;
    }
  }
  assert.ok(resealedThrew > 0, 'resealed structural mutations must be rejected by semantic validators');
  assert.ok(resealedDecoded > 0, 'some resealed mutations (e.g. fontHash/faceIndex flips) must remain valid to prove the invariant');
});
