/**
 * M1470: cross-language FontAsset (FAF1) fixture parity chain.
 *
 *   JS encodeFontAsset(buildFixtureAsset()) == font_asset_v1.faf1
 *   JS decodeFontAsset(font_asset_v1.faf1)   == font_asset_v1.expected.json
 *   Rust decode_font_asset(font_asset_v1.faf1) == font_asset_v1.expected.json
 *
 * The Rust half lives in crates/audit-layout-kernel/src/style/font_asset.rs
 * (#[cfg(test)]) and loads the exact same committed binary + expected JSON via
 * include_bytes!/include_str!, so the two test suites together prove
 * JS encode == committed fixture == Rust decode byte-for-byte.
 *
 * Fixture generator (opt-in, writes both committed fixtures from the canonical
 * JS encoder and JS query helpers; normal test runs never write):
 *   FONT_ASSET_UPDATE_FIXTURES=1 node --test test/font-asset-bake/font-asset-rust-fixture-sync.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FONT_ASSET_MAGIC,
  FONT_ASSET_VERSION,
  FONT_ASSET_HEADER_BYTES,
  FONT_ASSET_FLAG_HAS_XHEIGHT,
  FONT_ASSET_FLAG_HAS_KERN,
  FONT_ASSET_FLAG_HAS_COVERAGE,
  FONT_ASSET_ADVANCE_MODE_CODEPOINT,
  encodeFontAsset,
  decodeFontAsset,
  advanceForCodePoint,
  kernForPair,
  codePointInIntervals,
  fnv1a32Bytes,
} from '../../tools/font-asset-bake/font-asset-format.mjs';

const FIXTURE_URL = new URL(
  '../../crates/audit-layout-kernel/tests/fixtures/font_asset_v1.faf1',
  import.meta.url,
);
const EXPECTED_URL = new URL(
  '../../crates/audit-layout-kernel/tests/fixtures/font_asset_v1.expected.json',
  import.meta.url,
);

const MAX_CODE_POINT = 0x10ffff;
const PROBE_RANGE_MAX = 0x110000; // one past the last valid code point, as a lookup miss probe

// ---------------------------------------------------------------------------
// Static fixture inputs (deliberately small, deterministic, self-contained).
// ---------------------------------------------------------------------------

// Sparse codepoint advance table. Input order is reversed by the builder so
// encoder canonicalisation (sort code points with parallel advances) is
// exercised on the committed fixture itself.
const FIXTURE_CODE_POINT_PAIRS = Object.freeze([
  [0x00, 0.0], [0x09, 4.0], [0x0a, 0.0],
  // ASCII printable with gaps (0x26..0x2f and 0x5b..0x60 absent).
  [0x20, 5.125], [0x21, 4.5], [0x22, 4.25], [0x23, 9.125], [0x24, 9.25], [0x25, 14.5],
  [0x30, 9.5], [0x31, 9.5], [0x32, 9.5], [0x33, 9.5], [0x34, 9.5],
  [0x35, 9.5], [0x36, 9.5], [0x37, 9.5], [0x38, 9.5], [0x39, 9.5],
  [0x3a, 4.5], [0x3b, 4.5], [0x3f, 7.0], [0x40, 16.0],
  [0x41, 10.5], [0x42, 10.25], [0x43, 10.75], [0x44, 11.0], [0x45, 9.75], [0x46, 9.0],
  [0x47, 11.5], [0x49, 4.5], [0x4a, 7.25], [0x4f, 11.75], [0x50, 10.0], [0x52, 10.5],
  [0x53, 9.5], [0x54, 9.5], [0x56, 10.25], [0x57, 14.0], [0x58, 10.5], [0x59, 10.0], [0x5a, 9.5],
  [0x61, 8.75], [0x62, 9.5], [0x63, 8.25], [0x64, 9.5], [0x65, 8.75], [0x66, 5.25],
  [0x67, 9.5], [0x68, 9.5], [0x69, 4.0], [0x6a, 4.25], [0x6b, 8.75], [0x6c, 4.0], [0x6d, 14.25],
  [0x6e, 9.5], [0x6f, 9.5], [0x70, 9.5], [0x71, 9.5], [0x72, 6.0], [0x73, 8.0], [0x74, 5.5],
  [0x75, 9.5], [0x76, 8.75], [0x77, 12.5], [0x78, 8.5], [0x79, 8.5], [0x7a, 8.25], [0x7b, 8.5],
  [0x7c, 4.0], [0x7d, 8.5], [0x7e, 8.5],
  // Latin-1; 0xbd / 0x2154 advances are deliberately not binary-exact to pin
  // Math.fround == Rust f32 rounding parity through JSON.
  [0xa0, 4.0], [0xb7, 4.5], [0xbd, 0.7], [0xc9, 11.0], [0xe9, 10.25],
  // CJK punctuation / kinsoku members / ideographs.
  [0x2026, 16.0], [0x2153, 13.3125], [0x2154, 10.1],
  [0x3000, 16.0], [0x3001, 16.0], [0x3002, 16.0], [0x3005, 16.0], [0x300c, 16.0], [0x3010, 16.0],
  [0x3041, 16.0], [0x3042, 16.0], [0x3083, 16.0], [0x30a1, 16.0], [0x30a2, 16.0], [0x30c3, 16.0],
  [0x30fb, 16.0], [0x30fc, 16.0],
  [0x4e00, 16.0], [0x4e2d, 16.0], [0x6587, 16.0], [0x65e5, 16.0], [0x672c, 16.0],
  [0xff08, 16.0], [0xff0c, 16.0], [0xff1a, 16.0],
  // Boundary code points around the surrogate block and the astral planes.
  [0xd7ff, 16.0], [0xe000, 7.75], [0xfffd, 16.0],
  [0x10000, 16.0625], [0x1f600, 16.0], [0x1f601, 16.0], [0x1f64f, 16.0],
  [0x20000, 16.0], [0x2000d, 16.0], [0x10fffe, 12.0], [0x10ffff, 16.0],
].map(([cp, advance]) => Object.freeze([cp, advance])));

// Kern pairs: scrambled order, positive + negative values, astral and boundary
// pairs, and two zero-value entries that the encoder must drop as implicit
// defaults ([0x42, 0x45, 0.0] and [0x41, 0x42, 0.0]).
const FIXTURE_KERN_PAIRS = Object.freeze([
  [0x41, 0x56, -1.25],
  [0x41, 0x42, 0.0],
  [0x56, 0x61, 0.75],
  [0x54, 0x6f, -0.5],
  [0x41, 0x57, -1.5],
  [0x57, 0x41, 0.25],
  [0x41, 0x59, -2.25],
  [0x50, 0x2e, -3.5],
  [0x46, 0x41, -1.0],
  [0x4c, 0x54, -1.75],
  [0x4c, 0x56, -1.125],
  [0x54, 0x41, -0.875],
  [0x56, 0x2e, -1.5],
  [0x59, 0x2c, -2.5],
  [0x59, 0x2e, -3.125],
  [0x72, 0x2c, -0.75],
  [0x76, 0x2e, -1.25],
  [0x77, 0x61, -0.5],
  [0x79, 0x2e, -1.5],
  [0x2c, 0x2c, -1.0],
  [0x00, 0x41, 0.5],
  [0x20, 0x41, -0.5],
  [0x4e2d, 0x6587, -1.0],
  [0x30fc, 0x3002, 0.25],
  [0xd7ff, 0xe000, -1.0],
  [0xe000, 0xd7ff, 0.5],
  [0x1f600, 0x1f601, -0.5],
  [0x10ffff, 0x10fffe, -0.25],
  [0x41, 0x10ffff, -0.125],
  [0x42, 0x43, 2.0],
  [0x42, 0x42, 1.5],
  [0x43, 0x42, 0.125],
  [0x42, 0x44, -0.0625],
  [0x42, 0x45, 0.0],
].map(([left, right, value]) => Object.freeze([left, right, value])));

// Coverage intervals: scrambled, with an adjacent pair ([0x20,0x7e]+[0x7f,0xff])
// and an overlapping pair ([0x4e00,0x4eff]+[0x4e80,0x9fff]) and a 0x3040..0x30ff
// adjacent pair that the encoder must merge; [0xd7b0,0xd7ff] and [0xe000,0xe0ff]
// stay separate across the forbidden surrogate band.
const FIXTURE_COVERAGE_INTERVALS = Object.freeze([
  [0x3000, 0x303f],
  [0x007f, 0x00ff],
  [0x0020, 0x007e],
  [0x4e80, 0x9fff],
  [0x4e00, 0x4eff],
  [0xff00, 0xffef],
  [0x3040, 0x30ff],
  [0xd7b0, 0xd7ff],
  [0xe000, 0xe0ff],
  [0x1f600, 0x1f64f],
  [0x20000, 0x2000d],
  [0x10fffe, 0x10ffff],
  [0x2000, 0x206f],
].map(([start, end]) => Object.freeze([start, end])));

// Snapshot of the M1427 text-layout kinsoku tables (LINE_BREAK_PROHIBIT_START /
// LINE_BREAK_PROHIBIT_END) in inclusive interval form: 57 start intervals and
// 19 end intervals including U+30FB ・ U+30FC ー U+3005 々 and the small kana
// ranges. Kept as static literals so the committed binary fixture is stable.
const KINSOKU_START_INTERVALS = Object.freeze([
  [0x21, 0x21], [0x25, 0x25], [0x29, 0x29], [0x2c, 0x2c], [0x2e, 0x2e], [0x3a, 0x3b],
  [0x3f, 0x3f], [0x5d, 0x5d], [0x7d, 0x7d], [0x2019, 0x2019], [0x201d, 0x201d], [0x2026, 0x2026],
  [0x3001, 0x3002], [0x3005, 0x3005], [0x3009, 0x3009], [0x300b, 0x300b], [0x300d, 0x300d],
  [0x300f, 0x300f], [0x3011, 0x3011], [0x3015, 0x3015], [0x3017, 0x3017], [0x3019, 0x3019],
  [0x301b, 0x301b], [0x3041, 0x3041], [0x3043, 0x3043], [0x3045, 0x3045], [0x3047, 0x3047],
  [0x3049, 0x3049], [0x3063, 0x3063], [0x3083, 0x3083], [0x3085, 0x3085], [0x3087, 0x3087],
  [0x308e, 0x308e], [0x3095, 0x3096], [0x309d, 0x309e], [0x30a1, 0x30a1], [0x30a3, 0x30a3],
  [0x30a5, 0x30a5], [0x30a7, 0x30a7], [0x30a9, 0x30a9], [0x30c3, 0x30c3], [0x30e3, 0x30e3],
  [0x30e5, 0x30e5], [0x30e7, 0x30e7], [0x30ee, 0x30ee], [0x30f5, 0x30f6], [0x30fb, 0x30fe],
  [0xff01, 0xff01], [0xff05, 0xff05], [0xff09, 0xff09], [0xff0c, 0xff0c], [0xff1a, 0xff1b],
  [0xff1f, 0xff1f], [0xff3d, 0xff3d], [0xff5d, 0xff5d], [0xff61, 0xff61], [0xff63, 0xff63],
].map(([start, end]) => Object.freeze([start, end])));

const KINSOKU_END_INTERVALS = Object.freeze([
  [0x28, 0x28], [0x3c, 0x3c], [0x5b, 0x5b], [0x7b, 0x7b], [0x2018, 0x2018], [0x201c, 0x201c],
  [0x3008, 0x3008], [0x300a, 0x300a], [0x300c, 0x300c], [0x300e, 0x300e], [0x3010, 0x3010],
  [0x3014, 0x3014], [0x3016, 0x3016], [0x3018, 0x3018], [0x301a, 0x301a], [0xff08, 0xff08],
  [0xff3b, 0xff3b], [0xff5b, 0xff5b], [0xff62, 0xff62],
].map(([start, end]) => Object.freeze([start, end])));

/**
 * Deterministic canonical FontAsset input for font_asset_v1.faf1.
 * Metrics model a 2048 upem face (raw font units 1638 / -410 / 67 / 1082)
 * baked at 16px; FAF1 stores px magnitudes in the header, so descent is the
 * positive magnitude 410/2048*16. Every table input is reversed/scrambled so
 * encoder canonicalisation is part of the committed fixture contract.
 */
export function buildFixtureAsset() {
  const pairs = FIXTURE_CODE_POINT_PAIRS.slice().reverse();
  return {
    // Committed fixture is a legacy FAF1 v1 asset: pin version 1 so bare
    // encodeFontAsset(buildFixtureAsset()) keeps producing v1 bytes under
    // the v2 encode default (M159/M160).
    version: 1,
    unitsPerEm: 2048,
    fontSizePx: 16,
    ascent: 1638 / 128,
    descent: 410 / 128,
    lineGap: 67 / 128,
    xHeight: 1082 / 128,
    faceIndex: 2,
    fontHash: 0x5eedfa11,
    codePoints: pairs.map(([cp]) => cp),
    advances: pairs.map(([, advance]) => advance),
    kernPairs: FIXTURE_KERN_PAIRS.slice().reverse(),
    coverageIntervals: FIXTURE_COVERAGE_INTERVALS.slice().reverse(),
    prohibitStartIntervals: KINSOKU_START_INTERVALS.slice().reverse(),
    prohibitEndIntervals: KINSOKU_END_INTERVALS.slice().reverse(),
  };
}

// Deterministic probe sets: every entry point/neighbour pair, explicit boundary
// code points, and a fixed LCG sweep over the full code-point space.
function buildProbeCodePoints(decoded) {
  const probes = new Set();
  for (const cp of decoded.codePoints) {
    probes.add(cp);
    if (cp > 0) probes.add(cp - 1);
    if (cp + 1 <= PROBE_RANGE_MAX) probes.add(cp + 1);
  }
  for (const cp of [
    0x00, 0x01, 0x08, 0x0b, 0x1f, 0x20, 0x25, 0x26, 0x2f, 0x30, 0x7e, 0x7f, 0x80, 0xff, 0x100,
    0x1fff, 0x206f, 0x2070, 0x2fff, 0x3000, 0x303f, 0x3040, 0x30ff, 0x3100, 0x4dff, 0x4e00, 0x9fff,
    0xa000, 0xd7af, 0xd7b0, 0xd7fe, 0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xe0ff, 0xe100,
    0xfeff, 0xff00, 0xffef, 0xfff0, 0x1f5ff, 0x1f600, 0x1f64f, 0x1f650, 0x1ffff, 0x20000, 0x2000d,
    0x2000e, 0x10fffd, 0x10fffe, 0x10ffff, 0x110000,
  ]) {
    probes.add(cp);
  }
  let state = 0x5eedfa11;
  const next = () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state;
  };
  for (let i = 0; i < 64; i += 1) probes.add(next() % (PROBE_RANGE_MAX + 1));
  return Array.from(probes).sort((a, b) => a - b);
}

function buildProbeKernPairs(decoded) {
  const seen = new Set();
  const probes = [];
  const add = (left, right) => {
    const key = `${left},${right}`;
    if (seen.has(key)) return;
    seen.add(key);
    probes.push({ left, right });
  };
  for (const p of decoded.kernPairs) {
    add(p.left, p.right);
    add(p.right, p.left);
    add(p.left, p.right < MAX_CODE_POINT ? p.right + 1 : p.right - 1);
    add(p.left < MAX_CODE_POINT ? p.left + 1 : p.left - 1, p.right);
    add(p.left, 0x41);
    add(0x41, p.right);
  }
  for (const left of [
    0x00, 0x20, 0x41, 0x42, 0x44, 0x46, 0x4c, 0x50, 0x54, 0x56, 0x57, 0x59, 0x61, 0x72, 0x76,
    0x77, 0x79, 0x7a, 0x3002, 0x30fc, 0x4e2d, 0x6587, 0xd7ff, 0xd800, 0xe000, 0x1f600, 0x1f601,
    0x10fffe, 0x10ffff, 0x110000,
  ]) {
    for (const right of [
      0x00, 0x41, 0x42, 0x43, 0x46, 0x61, 0x69, 0x97, 0x3002, 0x6587, 0xd7ff, 0xe000, 0x1f601,
      0x10fffe, 0x10ffff, 0x110000,
    ]) {
      add(left, right);
    }
  }
  return probes;
}

function buildExpectedObject(fixtureBytes) {
  const decoded = decodeFontAsset(fixtureBytes);
  const dv = new DataView(fixtureBytes.buffer, fixtureBytes.byteOffset, fixtureBytes.byteLength);
  const checksum = dv.getUint32(104, true);
  const recomputed = fnv1a32Bytes(fixtureBytes, FONT_ASSET_HEADER_BYTES, fixtureBytes.byteLength);
  if (checksum !== recomputed) {
    throw new Error(`fixture checksum 0x${checksum.toString(16)} != fnv1a32 0x${recomputed.toString(16)}`);
  }
  const codePointProbes = buildProbeCodePoints(decoded).map((codePoint) => {
    const advance = advanceForCodePoint(decoded, codePoint);
    return {
      codePoint,
      advance: advance === undefined ? null : advance,
      covered: codePointInIntervals(decoded.coverageIntervals, codePoint),
      prohibitLineStart: codePointInIntervals(decoded.prohibitStartIntervals, codePoint),
      prohibitLineEnd: codePointInIntervals(decoded.prohibitEndIntervals, codePoint),
    };
  });
  const kernPairs = buildProbeKernPairs(decoded).map(({ left, right }) => ({
    left,
    right,
    value: kernForPair(decoded, left, right),
  }));
  return {
    format: FONT_ASSET_MAGIC,
    version: 1,
    headerBytes: FONT_ASSET_HEADER_BYTES,
    byteLength: fixtureBytes.byteLength,
    checksum,
    decoded,
    probes: { codePoints: codePointProbes, kernPairs },
  };
}

if (process.env.FONT_ASSET_UPDATE_FIXTURES === '1') {
  const generated = encodeFontAsset(buildFixtureAsset());
  mkdirSync(dirname(fileURLToPath(FIXTURE_URL)), { recursive: true });
  writeFileSync(FIXTURE_URL, Buffer.from(generated.buffer, generated.byteOffset, generated.byteLength));
  writeFileSync(EXPECTED_URL, `${JSON.stringify(buildExpectedObject(generated), null, 2)}\n`, 'utf8');
}

function loadCommittedFixture() {
  const bytes = new Uint8Array(readFileSync(FIXTURE_URL));
  return bytes;
}

function loadCommittedExpected() {
  return JSON.parse(readFileSync(EXPECTED_URL, 'utf8'));
}

test('M1470 committed FAF1 fixture byte-matches canonical JS encodeFontAsset output', () => {
  const committed = loadCommittedFixture();
  const fresh = encodeFontAsset(buildFixtureAsset());
  const committedBuffer = Buffer.from(committed.buffer, committed.byteOffset, committed.byteLength);
  const freshBuffer = Buffer.from(fresh.buffer, fresh.byteOffset, fresh.byteLength);
  if (Buffer.compare(freshBuffer, committedBuffer) !== 0) {
    assert.fail(
      `committed fixture font_asset_v1.faf1 (${committedBuffer.length} B, fnv1a32 0x${fnv1a32Bytes(committedBuffer).toString(16)}) `
      + `!= fresh encodeFontAsset(buildFixtureAsset()) (${freshBuffer.length} B, fnv1a32 0x${fnv1a32Bytes(freshBuffer).toString(16)}). `
      + 'Run FONT_ASSET_UPDATE_FIXTURES=1 node --test test/font-asset-bake/font-asset-rust-fixture-sync.test.mjs '
      + 'to regenerate fixtures if the format intentionally changed.',
    );
  }
  assert.equal(committed[0], 0x46);
  assert.equal(committed[1], 0x41);
  assert.equal(committed[2], 0x46);
  assert.equal(committed[3], 0x31);
  assert.ok(committed.byteLength > FONT_ASSET_HEADER_BYTES, 'fixture carries payload sections');
});

test('M1470 expected JSON equals JS decode of committed fixture and packs all sections', () => {
  const fixtureBytes = loadCommittedFixture();
  const expected = loadCommittedExpected();
  const decoded = decodeFontAsset(fixtureBytes);
  const dv = new DataView(fixtureBytes.buffer, fixtureBytes.byteOffset, fixtureBytes.byteLength);

  assert.equal(expected.format, FONT_ASSET_MAGIC);
  assert.equal(expected.version, 1);
  assert.equal(expected.headerBytes, FONT_ASSET_HEADER_BYTES);
  assert.equal(expected.byteLength, fixtureBytes.byteLength);
  assert.equal(expected.checksum, dv.getUint32(104, true));
  assert.equal(expected.checksum, fnv1a32Bytes(fixtureBytes, FONT_ASSET_HEADER_BYTES, fixtureBytes.byteLength));
  assert.deepEqual(decoded, expected.decoded);

  assert.equal(decoded.version, 1);
  assert.equal(decoded.flags, FONT_ASSET_FLAG_HAS_XHEIGHT | FONT_ASSET_FLAG_HAS_KERN | FONT_ASSET_FLAG_HAS_COVERAGE);
  assert.equal(decoded.advanceMode, FONT_ASSET_ADVANCE_MODE_CODEPOINT);
  assert.equal(decoded.faceIndex, 2);
  assert.equal(decoded.unitsPerEm, 2048);
  assert.equal(decoded.fontSizePx, 16);
  assert.equal(decoded.ascent, Math.fround(1638 / 128));
  assert.equal(decoded.descent, Math.fround(410 / 128));
  assert.equal(decoded.lineGap, Math.fround(67 / 128));
  assert.equal(decoded.xHeight, Math.fround(1082 / 128));
  assert.equal(decoded.hasXHeight, true);
  assert.equal(decoded.fontHash, 0x5eedfa11);
  assert.equal(decoded.glyphCount, decoded.codePoints.length);
  assert.ok(decoded.descent > 0, 'FAF1 stores descent as a px magnitude');

  // Canonicalised sparse advance table: strictly ascending, boundary + astral entries present.
  assert.ok(decoded.codePoints.length >= 80);
  for (let i = 1; i < decoded.codePoints.length; i += 1) {
    assert.ok(decoded.codePoints[i] > decoded.codePoints[i - 1], 'codePoints strictly ascending');
  }
  for (const cp of [0x00, 0xd7ff, 0xe000, 0x10ffff, 0x1f600]) {
    assert.ok(decoded.codePoints.includes(cp), `fixture advance table includes U+${cp.toString(16).toUpperCase()}`);
  }
  assert.equal(advanceForCodePoint(decoded, 0x00), 0);
  assert.equal(advanceForCodePoint(decoded, 0xbd), Math.fround(0.7));
  assert.equal(advanceForCodePoint(decoded, 0x1f600), 16);

  // Kern table canonicalised: sorted strictly by (left, right), zero kern dropped.
  assert.ok(decoded.kernPairs.length >= 30);
  for (let i = 1; i < decoded.kernPairs.length; i += 1) {
    const prev = decoded.kernPairs[i - 1];
    const cur = decoded.kernPairs[i];
    assert.ok(
      cur.left > prev.left || (cur.left === prev.left && cur.right > prev.right),
      'kernPairs sorted strictly by (left, right)',
    );
  }
  for (const p of decoded.kernPairs) assert.notEqual(p.value, 0, 'zero kern pairs are never stored');
  assert.equal(kernForPair(decoded, 0x41, 0x42), 0, 'zero-value kern input is dropped');
  assert.equal(kernForPair(decoded, 0x42, 0x45), 0, 'zero-value kern input is dropped');

  // Coverage intervals merged: adjacent + overlapping inputs coalesce, surrogate gap stays split.
  assert.deepEqual(decoded.coverageIntervals, [
    { start: 0x0020, end: 0x00ff },
    { start: 0x2000, end: 0x206f },
    { start: 0x3000, end: 0x30ff },
    { start: 0x4e00, end: 0x9fff },
    { start: 0xd7b0, end: 0xd7ff },
    { start: 0xe000, end: 0xe0ff },
    { start: 0xff00, end: 0xffef },
    { start: 0x1f600, end: 0x1f64f },
    { start: 0x20000, end: 0x2000d },
    { start: 0x10fffe, end: 0x10ffff },
  ]);

  // Real M1427 kinsoku characters are prohibit-start / prohibit-end members.
  for (const cp of [0x30fc, 0x3005, 0x30fb, 0x3041, 0x3083, 0x30c3, 0x30a1, 0x30f5, 0x309d]) {
    assert.equal(codePointInIntervals(decoded.prohibitStartIntervals, cp), true, `U+${cp.toString(16)} prohibit-start`);
  }
  for (const cp of [0xff08, 0x3010, 0x300c, 0x28, 0x5b]) {
    assert.equal(codePointInIntervals(decoded.prohibitEndIntervals, cp), true, `U+${cp.toString(16)} prohibit-end`);
  }
  assert.equal(decoded.prohibitStartIntervals.length, 57);
  assert.equal(decoded.prohibitEndIntervals.length, 19);

  // Probe budgets required by the Rust parity half.
  assert.ok(expected.probes.codePoints.length >= 200, 'expected JSON carries >=200 codepoint probes');
  assert.ok(expected.probes.kernPairs.length >= 100, 'expected JSON carries >=100 kern probes');
});

test('M1470 codepoint probes match JS advanceForCodePoint / codePointInIntervals results', () => {
  const decoded = decodeFontAsset(loadCommittedFixture());
  const expected = loadCommittedExpected();
  const probes = expected.probes.codePoints;
  assert.ok(probes.length >= 200);
  let advanceHits = 0;
  let advanceMisses = 0;
  let prohibitStartHits = 0;
  let prohibitEndHits = 0;
  let coveredHits = 0;
  for (const probe of probes) {
    const cp = probe.codePoint;
    const advance = advanceForCodePoint(decoded, cp);
    const expectedAdvance = advance === undefined ? null : advance;
    assert.equal(probe.advance, expectedAdvance, `advance probe U+${cp.toString(16)}`);
    assert.equal(probe.covered, codePointInIntervals(decoded.coverageIntervals, cp), `covered probe U+${cp.toString(16)}`);
    assert.equal(
      probe.prohibitLineStart,
      codePointInIntervals(decoded.prohibitStartIntervals, cp),
      `prohibitLineStart probe U+${cp.toString(16)}`,
    );
    assert.equal(
      probe.prohibitLineEnd,
      codePointInIntervals(decoded.prohibitEndIntervals, cp),
      `prohibitLineEnd probe U+${cp.toString(16)}`,
    );
    if (expectedAdvance === null) advanceMisses += 1; else advanceHits += 1;
    if (probe.prohibitLineStart) prohibitStartHits += 1;
    if (probe.prohibitLineEnd) prohibitEndHits += 1;
    if (probe.covered) coveredHits += 1;
  }
  assert.ok(advanceHits > 0 && advanceMisses > 0, 'probes cover both advance hits and misses');
  assert.ok(prohibitStartHits > 0 && prohibitEndHits > 0 && coveredHits > 0);
});

test('M1470 kern probes match JS kernForPair results including 0-default misses', () => {
  const decoded = decodeFontAsset(loadCommittedFixture());
  const expected = loadCommittedExpected();
  const probes = expected.probes.kernPairs;
  assert.ok(probes.length >= 100);
  let hits = 0;
  let misses = 0;
  for (const probe of probes) {
    const value = kernForPair(decoded, probe.left, probe.right);
    assert.equal(probe.value, value, `kern probe (${probe.left}, ${probe.right})`);
    if (value === 0) misses += 1; else hits += 1;
  }
  assert.ok(hits > 0 && misses > 0, 'probes cover stored pairs and absent-pair 0 default');
});

test('M1470 encoder canonicalises independently shuffled inputs to the committed bytes', () => {
  const committed = loadCommittedFixture();
  const base = buildFixtureAsset();
  const n = base.codePoints.length;
  // Deterministic non-trivial permutation (coprime stride), untouched orderings
  // yield the same canonical bytes.
  const order = [];
  const seen = new Set();
  let cursor = 0;
  for (let step = 0; step < n; step += 1) {
    while (seen.has(cursor)) cursor = (cursor + 1) % n;
    seen.add(cursor);
    order.push(cursor);
    cursor = (cursor + 17) % n;
  }
  assert.equal(order.length, n);
  const shuffled = {
    ...base,
    codePoints: order.map((index) => base.codePoints[index]),
    advances: order.map((index) => base.advances[index]),
    kernPairs: base.kernPairs.slice().sort((a, b) => (a[1] - b[1]) || (a[0] - b[0])),
    coverageIntervals: base.coverageIntervals.slice().sort((a, b) => a[1] - b[1] || a[0] - b[0]),
    prohibitStartIntervals: base.prohibitStartIntervals.slice().sort((a, b) => b[0] - a[0]),
    prohibitEndIntervals: base.prohibitEndIntervals.slice().sort((a, b) => b[1] - a[1]),
  };
  const encoded = encodeFontAsset(shuffled);
  const encodedBuffer = Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  const committedBuffer = Buffer.from(committed.buffer, committed.byteOffset, committed.byteLength);
  assert.equal(Buffer.compare(encodedBuffer, committedBuffer), 0, 'shuffled input must encode to identical bytes');
  assert.deepEqual(decodeFontAsset(encoded), decodeFontAsset(committed));
});
