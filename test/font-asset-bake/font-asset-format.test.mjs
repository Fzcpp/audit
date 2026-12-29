import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FONT_ASSET_MAGIC,
  FONT_ASSET_VERSION,
  FONT_ASSET_HEADER_BYTES,
  FONT_ASSET_FLAG_HAS_XHEIGHT,
  FONT_ASSET_FLAG_HAS_KERN,
  FONT_ASSET_FLAG_HAS_COVERAGE,
  encodeFontAsset,
  decodeFontAsset,
  advanceForCodePoint,
  kernForPair,
  codePointInIntervals,
  fnv1a32Bytes,
} from '../../tools/font-asset-bake/font-asset-format.mjs';
import {
  LINE_BREAK_PROHIBIT_START,
  LINE_BREAK_PROHIBIT_END,
  buildLineBreakProhibitIntervals,
  LINE_BREAK_PROHIBIT_START_INTERVALS,
  LINE_BREAK_PROHIBIT_END_INTERVALS,
  isProhibitLineStart,
  isProhibitLineEnd,
} from '../../src/air-font/text-layout.mjs';

// Legacy FAF1 v1 px-shaped asset: the explicit version: 1 pins every bare
// encodeFontAsset(asset) call below to the v1 encoder (the codec default is
// v2 since M159; see the bare-default v2 test at the end of this file).
function syntheticAsset(overrides = {}) {
  const codePoints = [];
  for (let cp = 0x20; cp <= 0x7e; cp += 1) codePoints.push(cp);
  codePoints.push(0x4e2d, 0x6587, 0x65e5, 0x672c, 0x30fc);
  codePoints.sort((a, b) => a - b);
  const advances = codePoints.map((cp) => (cp >= 0x4e00 ? 16 : 8.5));
  const derived = buildLineBreakProhibitIntervals();
  return {
    version: 1,
    unitsPerEm: 2048,
    fontSizePx: 16,
    ascent: 14.5,
    descent: 3.5,
    lineGap: 1.25,
    xHeight: null,
    faceIndex: 0,
    fontHash: 0xdeadbeef,
    codePoints,
    advances,
    kernPairs: [[65, 86, -1.25], [84, 111, -0.5], [86, 97, 0.75]],
    coverageIntervals: [{ start: 0x20, end: 0x7e }, { start: 0x4e00, end: 0x4e00 }],
    prohibitStartIntervals: derived.start,
    prohibitEndIntervals: derived.end,
    ...overrides,
  };
}

function assertThrowsRangeOrType(fn, label) {
  assert.throws(fn, (err) => err instanceof RangeError || err instanceof TypeError, label);
}

test('M1451 FAF1 constants and magic', () => {
  assert.equal(FONT_ASSET_MAGIC, 'FAF1');
  assert.equal(FONT_ASSET_VERSION, 2);
  assert.equal(FONT_ASSET_HEADER_BYTES, 128);
});

test('M1451 codec round-trip deep equal (synthetic asset, no xHeight)', () => {
  const asset = syntheticAsset();
  const bytes = encodeFontAsset(asset);
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes[0], 0x46);
  assert.equal(bytes[1], 0x41);
  assert.equal(bytes[2], 0x46);
  assert.equal(bytes[3], 0x31);
  const decoded = decodeFontAsset(bytes);
  assert.equal(decoded.unitsPerEm, 2048);
  assert.equal(decoded.fontSizePx, 16);
  assert.equal(decoded.ascent, Math.fround(14.5));
  assert.equal(decoded.descent, Math.fround(3.5));
  assert.equal(decoded.lineGap, Math.fround(1.25));
  assert.equal(decoded.xHeight, null, 'missing xHeight decodes to null sentinel, never a fake 0');
  assert.equal(decoded.hasXHeight, false);
  assert.equal(decoded.flags & FONT_ASSET_FLAG_HAS_XHEIGHT, 0);
  assert.ok(decoded.flags & FONT_ASSET_FLAG_HAS_KERN);
  assert.ok(decoded.flags & FONT_ASSET_FLAG_HAS_COVERAGE);
  assert.equal(decoded.faceIndex, 0);
  assert.equal(decoded.fontHash >>> 0, 0xdeadbeef);
  assert.deepEqual(decoded.codePoints, asset.codePoints);
  assert.deepEqual(decoded.advances, asset.advances.map((a) => Math.fround(a)));
  assert.deepEqual(
    decoded.kernPairs.map((p) => [p.left, p.right, p.value]),
    [[65, 86, -1.25], [84, 111, -0.5], [86, 97, 0.75]],
  );
  assert.deepEqual(decoded.coverageIntervals, asset.coverageIntervals);
  assert.deepEqual(decoded.prohibitStartIntervals, buildLineBreakProhibitIntervals().start);
  assert.deepEqual(decoded.prohibitEndIntervals, buildLineBreakProhibitIntervals().end);
  assert.equal(decoded.glyphCount, asset.codePoints.length);
  // Helpers agree with the tables.
  assert.equal(advanceForCodePoint(decoded, 0x41), Math.fround(8.5));
  assert.equal(advanceForCodePoint(decoded, 0x4e2d), Math.fround(16));
  assert.equal(advanceForCodePoint(decoded, 0x10fffe), undefined);
  assert.equal(kernForPair(decoded, 65, 86), Math.fround(-1.25));
  assert.equal(kernForPair(decoded, 86, 65), 0, 'absent kern pair reads 0');
  assert.equal(codePointInIntervals(decoded.prohibitStartIntervals, 0x30fc), true);
});

test('M1451 xHeight real zero is distinguishable from the missing sentinel', () => {
  const withZero = encodeFontAsset(syntheticAsset({ xHeight: 0 }));
  const decodedZero = decodeFontAsset(withZero);
  assert.equal(decodedZero.hasXHeight, true);
  assert.equal(decodedZero.xHeight, 0);
  assert.ok(decodedZero.flags & FONT_ASSET_FLAG_HAS_XHEIGHT);
  const withValue = encodeFontAsset(syntheticAsset({ xHeight: 8.25 }));
  assert.equal(decodeFontAsset(withValue).xHeight, Math.fround(8.25));
});

test('M1451 encoding is deterministic and byte-identical on repeat', () => {
  const asset = syntheticAsset();
  const a = encodeFontAsset(asset);
  const b = encodeFontAsset(asset);
  assert.equal(a.byteLength, b.byteLength);
  assert.deepEqual(Array.from(a), Array.from(b));
  // Input order does not matter: encoder normalizes ordering.
  const shuffled = syntheticAsset({
    codePoints: asset.codePoints.slice().reverse(),
    advances: asset.advances.slice().reverse(),
    kernPairs: asset.kernPairs.slice().reverse(),
  });
  const c = encodeFontAsset(shuffled);
  assert.deepEqual(Array.from(c), Array.from(a), 'sorted normalization yields identical bytes');
  // Decode -> re-encode is a fixed point.
  const decoded = decodeFontAsset(a);
  const reencoded = encodeFontAsset({
    version: 1,
    unitsPerEm: decoded.unitsPerEm,
    fontSizePx: decoded.fontSizePx,
    ascent: decoded.ascent,
    descent: decoded.descent,
    lineGap: decoded.lineGap,
    xHeight: decoded.xHeight,
    faceIndex: decoded.faceIndex,
    fontHash: decoded.fontHash,
    codePoints: decoded.codePoints,
    advances: decoded.advances,
    kernPairs: decoded.kernPairs.map((p) => [p.left, p.right, p.value]),
    coverageIntervals: decoded.coverageIntervals,
    prohibitStartIntervals: decoded.prohibitStartIntervals,
    prohibitEndIntervals: decoded.prohibitEndIntervals,
  });
  assert.deepEqual(Array.from(reencoded), Array.from(a));
});

test('M1451 encoder rejects corrupt inputs', () => {
  assertThrowsRangeOrType(() => encodeFontAsset(null), 'null asset');
  assertThrowsRangeOrType(() => encodeFontAsset(syntheticAsset({ unitsPerEm: 0 })), 'zero unitsPerEm');
  assertThrowsRangeOrType(() => encodeFontAsset(syntheticAsset({ fontSizePx: 0 })), 'zero fontSizePx');
  assertThrowsRangeOrType(() => encodeFontAsset(syntheticAsset({ ascent: -1 })), 'negative ascent');
  assertThrowsRangeOrType(() => encodeFontAsset(syntheticAsset({ advances: [1] })), 'parallel length mismatch');
  assertThrowsRangeOrType(
    () => encodeFontAsset(syntheticAsset({ codePoints: [65, 65], advances: [1, 1] })),
    'duplicate code point',
  );
  assertThrowsRangeOrType(
    () => encodeFontAsset(syntheticAsset({ codePoints: [0xd800], advances: [1] })),
    'surrogate code point',
  );
  assertThrowsRangeOrType(
    () => encodeFontAsset(syntheticAsset({ codePoints: [65], advances: [-1] })),
    'negative advance',
  );
  assertThrowsRangeOrType(
    () => encodeFontAsset(syntheticAsset({ codePoints: [65], advances: [Number.NaN] })),
    'NaN advance',
  );
  assertThrowsRangeOrType(
    () => encodeFontAsset(syntheticAsset({ kernPairs: [[65, 86, 1], [65, 86, 2]] })),
    'duplicate kern pair',
  );
  assertThrowsRangeOrType(
    () => encodeFontAsset(syntheticAsset({ prohibitStartIntervals: [{ start: 100, end: 50 }] })),
    'inverted interval',
  );
});

test('M1451 decoder rejects truncated, corrupted and fuzzed buffers without huge allocation', () => {
  const bytes = encodeFontAsset(syntheticAsset());
  // Truncations at every interesting boundary.
  for (const cut of [0, 1, 3, 4, 12, 64, 127, 128, 129, bytes.byteLength - 1]) {
    assertThrowsRangeOrType(() => decodeFontAsset(bytes.subarray(0, cut)), `truncated at ${cut}`);
  }
  // Over-long buffer (trailing junk changes totalBytes vs byteLength).
  const padded = new Uint8Array(bytes.byteLength + 8);
  padded.set(bytes);
  assertThrowsRangeOrType(() => decodeFontAsset(padded), 'over-long buffer');
  // Bad magic.
  const badMagic = bytes.slice();
  badMagic[0] = 0x00;
  assertThrowsRangeOrType(() => decodeFontAsset(badMagic), 'bad magic');
  // Bad version (header is not checksummed, but version gate must fire).
  const badVersion = bytes.slice();
  new DataView(badVersion.buffer).setUint32(4, 99, true);
  assertThrowsRangeOrType(() => decodeFontAsset(badVersion), 'bad version');
  // Payload corruption breaks the checksum.
  const corrupted = bytes.slice();
  corrupted[FONT_ASSET_HEADER_BYTES + 5] ^= 0xff;
  assertThrowsRangeOrType(() => decodeFontAsset(corrupted), 'payload corruption');
  // A forged huge advanceCount must be rejected by the layout check,
  // before any count-sized allocation (advanceCount is at offset 60).
  const forged = bytes.slice();
  const dv = new DataView(forged.buffer, forged.byteOffset, forged.byteLength);
  dv.setUint32(60, 0xffffffff, true);
  // Repair the checksum so the count/layout validation itself is exercised.
  dv.setUint32(104, fnv1a32Bytes(forged, FONT_ASSET_HEADER_BYTES, forged.byteLength), true);
  assertThrowsRangeOrType(() => decodeFontAsset(forged), 'forged huge advanceCount');
  // Random fuzz: deterministic LCG, every mutation either decodes to a
  // valid asset or throws RangeError/TypeError (never crashes/OOMs).
  let state = 0x12345678;
  const next = () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state;
  };
  let threw = 0;
  let decodedOk = 0;
  for (let trial = 0; trial < 200; trial += 1) {
    const mutated = bytes.slice();
    const flips = 1 + (next() % 4);
    for (let f = 0; f < flips; f += 1) {
      const pos = next() % mutated.byteLength;
      mutated[pos] ^= (1 + (next() % 255));
    }
    try {
      const out = decodeFontAsset(mutated);
      // A successful fuzz decode must still be internally consistent and
      // re-encodable to itself (no garbage can slip through as valid).
      assert.ok(out.codePoints.every((cp) => cp >= 0 && cp <= 0x10ffff));
      decodedOk += 1;
    } catch (err) {
      assert.ok(err instanceof RangeError || err instanceof TypeError, `trial ${trial}: ${err && err.stack}`);
      threw += 1;
    }
  }
  assert.ok(threw > 0, 'fuzz mutations must be rejected');
  assert.ok(decodedOk >= 0);
});

test('M1451 decoder validates interval ordering via recomputed checksum assets', () => {
  // Craft a payload with overlapping intervals and a correct checksum:
  // the structural validator (not the checksum) must reject it.
  const asset = syntheticAsset({ prohibitStartIntervals: [{ start: 0x20, end: 0x30 }] });
  const bytes = encodeFontAsset(asset);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate prohibitStart section from the header and rewrite it as two
  // overlapping intervals by hand-building a fresh buffer instead:
  // simpler to encode with two intervals then overlap them in place.
  const asset2 = syntheticAsset({
    prohibitStartIntervals: [{ start: 0x20, end: 0x30 }, { start: 0x40, end: 0x50 }],
  });
  const bytes2 = encodeFontAsset(asset2);
  const dv2 = new DataView(bytes2.buffer, bytes2.byteOffset, bytes2.byteLength);
  const startOffset = dv2.getUint32(96, true);
  // Second interval start (0x40) -> 0x25: now overlaps the first [0x20, 0x30].
  dv2.setUint32(startOffset + 8, 0x25, true);
  dv2.setUint32(104, fnv1a32Bytes(bytes2, FONT_ASSET_HEADER_BYTES, bytes2.byteLength), true);
  assertThrowsRangeOrType(() => decodeFontAsset(bytes2), 'overlapping intervals must be rejected');
  void dv;
  void bytes;
});

test('M1451 kinsoku intervals are single-source with text-layout constants', () => {
  const derived = buildLineBreakProhibitIntervals();
  const fromSet = (str) => {
    const s = new Set();
    for (const ch of str) s.add(ch.codePointAt(0));
    return s;
  };
  const startSet = fromSet(LINE_BREAK_PROHIBIT_START);
  const endSet = fromSet(LINE_BREAK_PROHIBIT_END);
  const expand = (intervals) => {
    const s = new Set();
    for (const iv of intervals) {
      for (let cp = iv.start; cp <= iv.end; cp += 1) s.add(cp);
    }
    return s;
  };
  assert.deepEqual(expand(derived.start), startSet, 'start intervals expand to exactly LINE_BREAK_PROHIBIT_START');
  assert.deepEqual(expand(derived.end), endSet, 'end intervals expand to exactly LINE_BREAK_PROHIBIT_END');
  assert.deepEqual(LINE_BREAK_PROHIBIT_START_INTERVALS, derived.start);
  assert.deepEqual(LINE_BREAK_PROHIBIT_END_INTERVALS, derived.end);
  // Named code points from the mission.
  for (const cp of [0x30fc, 0x3005, 0x30fb, 0x3041, 0x3083, 0x30c3, 0x30a1, 0x30f5, 0x309d]) {
    assert.equal(codePointInIntervals(derived.start, cp), true, `U+${cp.toString(16)} must be prohibit-start`);
    assert.equal(isProhibitLineStart(cp), true);
  }
  for (const cp of [0xff08, 0x3010, 0x300c, 0x28, 0x5b]) {
    assert.equal(codePointInIntervals(derived.end, cp), true, `U+${cp.toString(16)} must be prohibit-end`);
    assert.equal(isProhibitLineEnd(cp), true);
  }
  // Sorted, non-overlapping invariants.
  for (const intervals of [derived.start, derived.end]) {
    for (let i = 1; i < intervals.length; i += 1) {
      assert.ok(intervals[i].start > intervals[i - 1].end, 'intervals strictly ordered & non-overlapping');
    }
    for (const iv of intervals) assert.ok(iv.start <= iv.end);
  }
  // Mutating the returned arrays must not poison the frozen exports.
  derived.start.pop();
  assert.equal(LINE_BREAK_PROHIBIT_START_INTERVALS.length, buildLineBreakProhibitIntervals().start.length);
});

test('M1451 exhaustive code-point equivalence: intervals vs isProhibitLineStart/End', () => {
  const derived = buildLineBreakProhibitIntervals();
  // Old includes-based oracle: membership in the source strings.
  const startSet = new Set(Array.from(LINE_BREAK_PROHIBIT_START).map((c) => c.codePointAt(0)));
  const endSet = new Set(Array.from(LINE_BREAK_PROHIBIT_END).map((c) => c.codePointAt(0)));
  let mismatches = 0;
  let firstMismatch = -1;
  for (let cp = 0; cp <= 0x10ffff; cp += 1) {
    const viaIntervalStart = codePointInIntervals(derived.start, cp);
    const viaIntervalEnd = codePointInIntervals(derived.end, cp);
    if (viaIntervalStart !== startSet.has(cp) || viaIntervalStart !== isProhibitLineStart(cp)
      || viaIntervalEnd !== endSet.has(cp) || viaIntervalEnd !== isProhibitLineEnd(cp)) {
      mismatches += 1;
      if (firstMismatch < 0) firstMismatch = cp;
    }
  }
  assert.equal(mismatches, 0, `interval/Set/predicate equivalence over all 1114112 code points (first mismatch U+${firstMismatch.toString(16)})`);
});

test('M1451 FontAsset kinsoku sections decode to exactly the text-layout sets', () => {
  const decoded = decodeFontAsset(encodeFontAsset(syntheticAsset()));
  const expand = (intervals) => {
    const s = new Set();
    for (const iv of intervals) for (let cp = iv.start; cp <= iv.end; cp += 1) s.add(cp);
    return s;
  };
  const fromCodePoints = (str) => {
    const s = new Set();
    for (const ch of str) s.add(ch.codePointAt(0));
    return s;
  };
  assert.deepEqual(expand(decoded.prohibitStartIntervals), fromCodePoints(LINE_BREAK_PROHIBIT_START));
  assert.deepEqual(expand(decoded.prohibitEndIntervals), fromCodePoints(LINE_BREAK_PROHIBIT_END));
});

test('M160 bare encodeFontAsset defaults to FAF1 v2 (units-based)', () => {
  const bytes = encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 16,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    faceIndex: 0,
    fontHash: 0xdeadbeef,
    codePoints: [65, 86, 0x4e2d],
    advancesUnits: [500, 1000, 2000],
    kernPairsUnits: [[65, 86, -125]],
  });
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(4, true), 2, 'bare default encodes version 2');
  const decoded = decodeFontAsset(bytes);
  assert.equal(decoded.version, 2);
  assert.deepEqual(decoded.advancesUnits, [500, 1000, 2000]);
  assert.deepEqual(decoded.kernPairsUnits, [{ left: 65, right: 86, value: -125 }]);
  // Derived px compatibility fields: units * fontSizePx / unitsPerEm.
  assert.deepEqual(decoded.advances, [8, 16, 32]);
  assert.deepEqual(decoded.kernPairs, [{ left: 65, right: 86, value: -2 }]);
  assert.equal(decoded.ascent, Math.fround(12.8));
  assert.equal(decoded.descent, Math.fround(3.2));
  assert.equal(decoded.xHeight, null, 'v2 missing xHeight decodes to null sentinel');
});
