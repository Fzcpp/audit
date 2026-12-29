// M75 visual-diff hotpath optimization parity + fail-closed regression tests.
//
// The M75 optimization rewrote the diff.mjs pixel loops (typed per-tile
// accumulators, segment iteration, u32 identical-pixel fast paths, native
// mask/solid fills, LUT dimming, in-place triptych amplified panel, and a
// from-sums gateStats derivation with the air-gate cross-check kept as a
// fail-closed invariant). These tests pin the EXACT outputs against
// independent brute-force reference implementations computed here from the
// original semantics, so any accumulation-order, masking, tolerance, or
// word-path drift turns red. No test here asserts wall-clock speed (CI-safe);
// the perf budget is evidenced in the mission report, not gated here.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeImageInput,
  computeVisualDiff,
  buildDiffOverlayImage,
  buildAmplifiedDiffImage,
  buildTriptychImage,
  buildHotspotContactSheetImage,
} from '../../tools/air-visual-diff/diff.mjs';
import { computeDiffStats } from '../../tools/air-gate/png-diff.mjs';
import { makeImage } from './fixtures.mjs';

/** Deterministic LCG byte source (same generator used for the before/after
 *  golden-hash comparison during optimization: s = s*1103515245+12345). */
function lcgImage(width, height, seed) {
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s % 256; };
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 1) data[i] = rnd();
  return { width, height, data };
}

/** Brute-force reference for computeVisualDiff's counted/masked totals and
 *  per-tile fields, written directly from the documented semantics (max
 *  channel delta > tolerance = diff; masked excluded from counted stats). */
function referenceDiff(original, air, { tolerance = 0, tileSize = 128, maskRects = [] } = {}) {
  const { width, height } = original;
  const cols = Math.ceil(width / tileSize);
  const rows = Math.ceil(height / tileSize);
  const masked = (x, y) => maskRects.some(
    (r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height,
  );
  const tiles = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      tiles.push({
        index: row * cols + col, column: col, row,
        x: col * tileSize, y: row * tileSize,
        width: Math.min(tileSize, width - col * tileSize),
        height: Math.min(tileSize, height - row * tileSize),
        totalPixels: 0, countedPixels: 0, diffPixels: 0,
        maskedPixels: 0, maskedDiffPixels: 0,
        maskedMaxChannelDiff: 0, maxChannelDiff: 0, sumMaxDiff: 0,
      });
    }
  }
  let diffPixels = 0;
  let maskedPixels = 0;
  let maskedDiffPixels = 0;
  let maxChannelDiff = 0;
  let sumMaxDiff = 0;
  let sumAbsDiff = 0;
  let maskedMaxChannelDiff = 0;
  let maskedSumMaxDiff = 0;
  let maskedSumAbsDiff = 0;
  let minX = Infinity; let minY = Infinity; let maxX = -1; let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      let pixelMax = 0;
      let pixelSum = 0;
      for (let c = 0; c < 4; c += 1) {
        const d = Math.abs(original.data[at + c] - air.data[at + c]);
        pixelSum += d;
        if (d > pixelMax) pixelMax = d;
      }
      const tile = tiles[Math.floor(y / tileSize) * cols + Math.floor(x / tileSize)];
      tile.totalPixels += 1;
      if (masked(x, y)) {
        maskedPixels += 1;
        tile.maskedPixels += 1;
        if (pixelMax > tile.maskedMaxChannelDiff) tile.maskedMaxChannelDiff = pixelMax;
        if (pixelMax > maskedMaxChannelDiff) maskedMaxChannelDiff = pixelMax;
        maskedSumMaxDiff += pixelMax;
        maskedSumAbsDiff += pixelSum;
        if (pixelMax > tolerance) { maskedDiffPixels += 1; tile.maskedDiffPixels += 1; }
        continue;
      }
      tile.countedPixels += 1;
      tile.sumMaxDiff += pixelMax;
      sumMaxDiff += pixelMax;
      sumAbsDiff += pixelSum;
      if (pixelMax > tile.maxChannelDiff) tile.maxChannelDiff = pixelMax;
      if (pixelMax > maxChannelDiff) maxChannelDiff = pixelMax;
      if (pixelMax > tolerance) {
        diffPixels += 1;
        tile.diffPixels += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  const totalPixels = width * height;
  const countedPixels = totalPixels - maskedPixels;
  return {
    diffPixels, maskedPixels, maskedDiffPixels, maxChannelDiff,
    sumMaxDiff, sumAbsDiff, maskedMaxChannelDiff, maskedSumMaxDiff, maskedSumAbsDiff,
    countedPixels, totalPixels,
    inkMass: countedPixels === 0 ? 0 : sumMaxDiff / (255 * countedPixels),
    meanAbsDiff: countedPixels === 0 ? 0 : sumAbsDiff / (countedPixels * 4),
    diffBoundingBox: diffPixels === 0 ? null
      : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, minX, minY, maxX, maxY },
    tiles: tiles.map((t) => ({
      ...t,
      diffRatio: t.countedPixels === 0 ? 0 : t.diffPixels / t.countedPixels,
      inkMass: t.countedPixels === 0 ? 0 : t.sumMaxDiff / (255 * t.countedPixels),
    })),
  };
}

function assertDiffParity(actual, expected, label) {
  for (const key of [
    'diffPixels', 'maskedPixels', 'maskedDiffPixels', 'maxChannelDiff',
    'sumMaxDiff', 'countedPixels', 'totalPixels', 'inkMass', 'meanAbsDiff',
  ]) {
    assert.equal(actual[key], expected[key], `${label}: ${key}`);
  }
  assert.deepEqual(actual.diffBoundingBox, expected.diffBoundingBox, `${label}: diffBoundingBox`);
  assert.equal(actual.tiles.length, expected.tiles.length, `${label}: tile count`);
  for (let i = 0; i < expected.tiles.length; i += 1) {
    const a = actual.tiles[i];
    const e = expected.tiles[i];
    for (const key of [
      'index', 'column', 'row', 'x', 'y', 'width', 'height', 'totalPixels',
      'countedPixels', 'diffPixels', 'diffRatio', 'inkMass', 'maskedPixels',
      'maskedDiffPixels', 'maskedMaxChannelDiff', 'maxChannelDiff',
    ]) {
      assert.equal(a[key], e[key], `${label}: tiles[${i}].${key}`);
    }
  }
}

test('m75: computeVisualDiff matches brute-force reference across sizes/tolerances/masks', () => {
  const cases = [
    { w: 1, h: 1, tileSize: 4, tolerance: 0, maskRegions: [] },
    { w: 3, h: 5, tileSize: 2, tolerance: 7, maskRegions: [{ x: -2, y: 1, width: 5, height: 3 }] },
    { w: 8, h: 8, tileSize: 4, tolerance: 0, maskRegions: [{ x: 5, y: 5, width: 1, height: 1 }] },
    { w: 17, h: 13, tileSize: 4, tolerance: 3, maskRegions: [{ x: 16, y: 0, width: 9, height: 9 }, { x: 0, y: 12, width: 17, height: 3 }] },
    { w: 31, h: 7, tileSize: 128, tolerance: 255, maskRegions: [] },
    { w: 20, h: 19, tileSize: 5, tolerance: 128, maskRegions: [{ x: 0, y: 0, width: 20, height: 19 }] },
  ];
  cases.forEach((c, idx) => {
    const original = lcgImage(c.w, c.h, 12345 + idx * 977);
    const air = lcgImage(c.w, c.h, 555 + idx * 313);
    // Partially equalize air onto original so identical-pixel runs exist
    // (exercises the u32 fast path alongside differing pixels).
    for (let i = 0; i < air.data.length; i += 997) air.data[i] = original.data[i];
    // Clip mask rects to in-image coordinates for the reference predicate;
    // out-of-image/negative parts must not count (intersection semantics).
    const refMasks = c.maskRegions.map((r) => {
      const x0 = Math.max(0, r.x); const y0 = Math.max(0, r.y);
      const x1 = Math.min(c.w, r.x + r.width); const y1 = Math.min(c.h, r.y + r.height);
      return { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) };
    }).filter((r) => r.width > 0 && r.height > 0);
    const actual = computeVisualDiff(original, air, {
      tolerance: c.tolerance, tileSize: c.tileSize, maskRegions: c.maskRegions,
    });
    const expected = referenceDiff(original, air, {
      tolerance: c.tolerance, tileSize: c.tileSize, maskRects: refMasks,
    });
    assertDiffParity(actual, expected, `case ${idx} (${c.w}x${c.h} tol=${c.tolerance} tile=${c.tileSize})`);
    // gateStats: present iff no mask regions were supplied; when present it
    // must equal air-gate computeDiffStats exactly on the same inputs.
    if (c.maskRegions.length === 0) {
      const gate = computeDiffStats(original, air, { tolerance: c.tolerance });
      assert.ok(actual.gateStats, `case ${idx}: gateStats present`);
      assert.equal(actual.gateStats.diffPixels, gate.diffPixels, `case ${idx}: gateStats.diffPixels`);
      assert.equal(actual.gateStats.diffRatio, gate.diffRatio, `case ${idx}: gateStats.diffRatio`);
      assert.equal(actual.gateStats.maxChannelDiff, gate.maxChannelDiff, `case ${idx}: gateStats.maxChannelDiff`);
      assert.equal(actual.gateStats.inkMass, gate.inkMass, `case ${idx}: gateStats.inkMass`);
      assert.equal(actual.gateStats.meanAbsDiff, gate.meanAbsDiff, `case ${idx}: gateStats.meanAbsDiff`);
      assert.deepEqual(actual.gateStats.diffBoundingBox, gate.diffBoundingBox, `case ${idx}: gateStats.diffBoundingBox`);
    } else {
      assert.equal(actual.gateStats, null, `case ${idx}: masked gateStats null`);
    }
  });
});

test('m75: identical and tolerance-boundary images stay exact through fast paths', () => {
  const original = lcgImage(16, 16, 4242);
  const same = lcgImage(16, 16, 4242);
  const ident = computeVisualDiff(original, same, { tileSize: 4 });
  assert.equal(ident.diffPixels, 0);
  assert.equal(ident.maxChannelDiff, 0);
  assert.equal(ident.sumMaxDiff, 0);
  assert.equal(ident.inkMass, 0);
  assert.equal(ident.meanAbsDiff, 0);
  assert.equal(ident.diffBoundingBox, null);
  assert.ok(ident.tiles.every((t) => t.diffPixels === 0 && t.maxChannelDiff === 0 && t.totalPixels === 16));
  // Boundary: delta == tolerance is NOT a diff; delta == tolerance+1 is.
  const base = makeImage(2, 1, () => [100, 100, 100, 255]);
  const bumped = makeImage(2, 1, () => [106, 100, 100, 255]);
  assert.equal(computeVisualDiff(base, bumped, { tolerance: 6 }).diffPixels, 0);
  assert.equal(computeVisualDiff(base, bumped, { tolerance: 5 }).diffPixels, 2);
  // Fully masked: counted stats zero even with maximal deltas underneath.
  const full = computeVisualDiff(base, bumped, { tolerance: 0, maskRegions: ['0,0,2,1'] });
  assert.equal(full.countedPixels, 0);
  assert.equal(full.diffPixels, 0);
  assert.equal(full.maskedDiffPixels, 2);
  assert.equal(full.inkMass, 0);
  assert.equal(full.meanAbsDiff, 0);
});

test('m75: overlay matches brute-force reference (red/yellow/dim LUT, masked, identical runs)', () => {
  const original = lcgImage(13, 11, 777);
  const air = lcgImage(13, 11, 778);
  for (let i = 0; i < air.data.length; i += 401) air.data[i] = original.data[i];
  const maskRects = [{ x: 2, y: 3, width: 5, height: 4 }];
  const tolerance = 9;
  const overlay = buildDiffOverlayImage(original, air, { tolerance, maskRegions: maskRects });
  assert.equal(overlay.width, 13);
  assert.equal(overlay.height, 11);
  for (let y = 0; y < 11; y += 1) {
    for (let x = 0; x < 13; x += 1) {
      const at = (y * 13 + x) * 4;
      let pixelMax = 0;
      for (let c = 0; c < 4; c += 1) {
        pixelMax = Math.max(pixelMax, Math.abs(original.data[at + c] - air.data[at + c]));
      }
      const isMasked = x >= 2 && x < 7 && y >= 3 && y < 7;
      const expected = pixelMax > tolerance
        ? (isMasked ? [255, 214, 0, 255] : [255, 0, 0, 255])
        : [Math.round(original.data[at] * 0.4), Math.round(original.data[at + 1] * 0.4), Math.round(original.data[at + 2] * 0.4), 255];
      assert.deepEqual(
        [overlay.data[at], overlay.data[at + 1], overlay.data[at + 2], overlay.data[at + 3]],
        expected,
        `pixel (${x},${y})`,
      );
    }
  }
});

test('m75: amplified + triptych panels match brute-force reference; triptych uses no extra frame semantics', () => {
  const original = lcgImage(9, 7, 2024);
  const air = lcgImage(9, 7, 2025);
  for (let i = 0; i < air.data.length; i += 307) air.data[i] = original.data[i];
  const tolerance = 4;
  const amplify = 2.5;
  const amplified = buildAmplifiedDiffImage(original, air, { tolerance, amplify });
  const triptych = buildTriptychImage(original, air, { tolerance, amplify });
  const gutter = 8;
  assert.equal(triptych.width, 9 * 3 + gutter * 2);
  assert.equal(triptych.height, 7);
  for (let y = 0; y < 7; y += 1) {
    for (let x = 0; x < 9; x += 1) {
      const at = (y * 9 + x) * 4;
      let pixelMax = 0;
      const expectedAmp = [];
      for (let c = 0; c < 4; c += 1) {
        const d = Math.abs(original.data[at + c] - air.data[at + c]);
        pixelMax = Math.max(pixelMax, d);
        // Uint8ClampedArray storage rounds ties-to-even; mirror that here.
        expectedAmp.push(new Uint8ClampedArray([Math.min(255, d * amplify)])[0]);
      }
      expectedAmp[3] = 255;
      if (pixelMax <= tolerance) expectedAmp.splice(0, 3, 0, 0, 0);
      assert.deepEqual(
        [amplified.data[at], amplified.data[at + 1], amplified.data[at + 2], amplified.data[at + 3]],
        expectedAmp,
        `amplified (${x},${y})`,
      );
      // Triptych panel 3 must be byte-identical to the standalone amplified frame.
      const tripAt = (y * triptych.width + (9 + gutter) * 2 + x) * 4;
      assert.deepEqual(
        [triptych.data[tripAt], triptych.data[tripAt + 1], triptych.data[tripAt + 2], triptych.data[tripAt + 3]],
        expectedAmp,
        `triptych panel (${x},${y})`,
      );
      // Panels 1/2 are verbatim copies; gutters stay solid #33404f.
      const p1 = (y * triptych.width + x) * 4;
      const p2 = (y * triptych.width + 9 + gutter + x) * 4;
      assert.deepEqual([...triptych.data.subarray(p1, p1 + 4)], [...original.data.subarray(at, at + 4)]);
      assert.deepEqual([...triptych.data.subarray(p2, p2 + 4)], [...air.data.subarray(at, at + 4)]);
    }
    // Gutter columns are the solid gray fill.
    for (const gx of [9, 9 + gutter + 9]) {
      const at = (y * triptych.width + gx) * 4;
      assert.deepEqual([triptych.data[at], triptych.data[at + 1], triptych.data[at + 2], triptych.data[at + 3]], [51, 64, 79, 255]);
    }
  }
  // Determinism: identical inputs -> byte-identical triptych/sheet.
  const again = buildTriptychImage(original, air, { tolerance, amplify });
  assert.deepEqual(again.data, triptych.data);
});

test('m75: hotspot sheet matches brute-force reference incl. labels, padding and empty case', () => {
  const original = lcgImage(17, 13, 99);
  const air = lcgImage(17, 13, 100);
  const diff = computeVisualDiff(original, air, { tileSize: 4 });
  const sheet = buildHotspotContactSheetImage(original, air, { diff });
  assert.ok(sheet, 'sheet exists when hotspots exist');
  assert.equal(sheet.width, 4 * 160 + 5 * 8);
  // Default layout: 8 tiles max, 4 columns -> 2 rows.
  assert.ok(sheet.tiles.length >= 1 && sheet.tiles.length <= 8);
  assert.equal(sheet.height, Math.ceil(sheet.tiles.length / 4) * 140 + (Math.ceil(sheet.tiles.length / 4) + 1) * 8);
  // No diffs -> null sheet (unchanged fail-visible behavior).
  assert.equal(buildHotspotContactSheetImage(original, original, { diff: computeVisualDiff(original, original) }), null);
  // limit 0 -> null.
  assert.equal(buildHotspotContactSheetImage(original, air, { diff, limit: 0 }), null);
  // Determinism.
  const sheet2 = buildHotspotContactSheetImage(original, air, { diff });
  assert.deepEqual(sheet2.data, sheet.data);
  assert.deepEqual(sheet2.tiles, sheet.tiles);
  // Spot-check first cell crop pixel (0,0) against the NN+blend rule.
  const tolerance = 0;
  const amplify = 4;
  const tile = sheet.tiles[0];
  const cellX = 8;
  const cellY = 8;
  const cropHeight = 140 - 10;
  const scale = Math.min(160 / tile.width, cropHeight / tile.height);
  const srcX = tile.x;
  const srcY = tile.y;
  const srcAt = (srcY * 17 + srcX) * 4;
  let pixelMax = 0;
  for (let c = 0; c < 4; c += 1) pixelMax = Math.max(pixelMax, Math.abs(original.data[srcAt + c] - air.data[srcAt + c]));
  const dstAt = (cellY * sheet.width + cellX) * 4;
  if (pixelMax > tolerance) {
    for (let c = 0; c < 3; c += 1) {
      const d = Math.abs(original.data[srcAt + c] - air.data[srcAt + c]);
      assert.equal(sheet.data[dstAt + c], Math.round((original.data[srcAt + c] + Math.min(255, d * amplify)) / 2));
    }
  } else {
    assert.equal(sheet.data[dstAt], original.data[srcAt]);
  }
  assert.equal(sheet.data[dstAt + 3], 255);
});

test('m75: normalize fast paths preserve copy isolation; slow paths still fail closed', () => {
  // Uint8ClampedArray input: native copy, mutating source must not leak.
  const clampedSrc = { width: 2, height: 1, data: new Uint8ClampedArray([1, 2, 3, 4, 5, 6, 7, 8]) };
  const clampedCopy = normalizeImageInput(clampedSrc);
  assert.ok(clampedCopy.data instanceof Uint8ClampedArray);
  assert.deepEqual([...clampedCopy.data], [1, 2, 3, 4, 5, 6, 7, 8]);
  clampedSrc.data[0] = 99;
  assert.equal(clampedCopy.data[0], 1);
  // Uint8Array input: converted to clamped copy with identical bytes.
  const u8Src = { width: 1, height: 1, data: new Uint8Array([9, 8, 7, 6]) };
  const u8Copy = normalizeImageInput(u8Src);
  assert.ok(u8Copy.data instanceof Uint8ClampedArray);
  assert.deepEqual([...u8Copy.data], [9, 8, 7, 6]);
  u8Src.data[0] = 0;
  assert.equal(u8Copy.data[0], 9);
  // Subarray view (non-zero byteOffset) over byte data: copy respects the view.
  const backing = new Uint8ClampedArray([0, 0, 10, 20, 30, 40, 0]);
  const viewSrc = { width: 1, height: 1, data: backing.subarray(2, 6) };
  const viewCopy = normalizeImageInput(viewSrc);
  assert.deepEqual([...viewCopy.data], [10, 20, 30, 40]);
  // Plain arrays still validate every value (fail-closed preserved).
  assert.throws(() => normalizeImageInput({ width: 1, height: 1, data: [1, 2, 3, 999] }), /data\[3\] must be a finite number/);
  assert.throws(() => normalizeImageInput({ width: 1, height: 1, data: [1, 2, 3, -1] }), /data\[3\] must be a finite number/);
  assert.throws(() => normalizeImageInput({ width: 1, height: 1, data: [1, 2, 3, Number.NaN] }), /data\[3\] must be a finite number/);
  assert.throws(() => normalizeImageInput({ width: 1, height: 1, data: [1, 2, 3, '4'] }), /data\[3\] must be a finite number/);
  // Wider typed arrays still validate (Uint16 value 300 must reject, not wrap).
  assert.throws(() => normalizeImageInput({ width: 1, height: 1, data: new Uint16Array([1, 2, 3, 300]) }), /data\[3\] must be a finite number/);
  assert.throws(() => normalizeImageInput({ width: 1, height: 1, data: new Float64Array([1, 2, 3, Infinity]) }), /data\[3\] must be a finite number/);
  // Float values inside range still clamp-convert identically to the old loop.
  const floats = normalizeImageInput({ width: 1, height: 1, data: [10.6, 20.2, 30.9, 255] });
  assert.deepEqual([...floats.data], [11, 20, 31, 255]);
});

test('m75: word fast paths handle misaligned subarray views without throwing', () => {
  // Misaligned (byteOffset % 4 !== 0) byte views must take the byte-loop path
  // and produce identical results to the aligned equivalent.
  const mkMisaligned = (seed) => {
    const backing = new Uint8ClampedArray(1 + 4 * 4 + 3);
    const img = lcgImage(4, 1, seed);
    backing.set(img.data, 1);
    return { width: 4, height: 1, data: backing.subarray(1, 1 + 16) };
  };
  const a = mkMisaligned(11);
  const b = mkMisaligned(12);
  assert.notEqual(a.data.byteOffset % 4, 0);
  const diff = computeVisualDiff(a, b, {});
  const alignedA = { width: 4, height: 1, data: new Uint8ClampedArray(a.data) };
  const alignedB = { width: 4, height: 1, data: new Uint8ClampedArray(b.data) };
  assert.deepEqual(diff, computeVisualDiff(alignedA, alignedB, {}));
  // Overlay/amplified builders must also survive misaligned views.
  const overlay = buildDiffOverlayImage(a, b, {});
  assert.deepEqual(overlay.data, buildDiffOverlayImage(alignedA, alignedB, {}).data);
  const amplified = buildAmplifiedDiffImage(a, b, {});
  assert.deepEqual(amplified.data, buildAmplifiedDiffImage(alignedA, alignedB, {}).data);
  const triptych = buildTriptychImage(a, b, {});
  assert.deepEqual(triptych.data, buildTriptychImage(alignedA, alignedB, {}).data);
});

test('m75: hotspot sheet with out-of-int32 tile.x/tile.y via opts.tiles matches unwrapped reference', () => {
  const original = lcgImage(8, 8, 424242);
  const air = lcgImage(8, 8, 535353);
  const tolerance = 0;
  const amplify = 4;
  const labelHeight = 10;
  const cellWidth = 160;
  const cellHeight = 140;
  const gutter = 8;
  const columns = 4;

  // opts.tiles accepts any integer x/y (Number.isInteger passes 2**32). Coordinates
  // like 2**32 or 3*2**32 wrap to 0 under Int32Array storage and would paint pixels
  // from the origin; 2**32+1 wraps to 1. All must stay out-of-bounds and keep the
  // gray cell background, matching base float64 arithmetic.
  const rawTiles = [
    { x: 2 ** 32, y: 0, width: 4, height: 4, diffPixels: 100 },
    { x: 2 ** 32 + 1, y: 1, width: 4, height: 4, diffPixels: 90 },
    { x: -(2 ** 32), y: 0, width: 4, height: 4, diffPixels: 80 },
    { x: 0, y: 2 ** 32, width: 4, height: 4, diffPixels: 70 },
    { x: 3 * (2 ** 32), y: 2, width: 8, height: 8, diffPixels: 60 },
    { x: 2, y: 2, width: 4, height: 4, diffPixels: 50 }, // in-bounds control tile
  ];

  const sheet = buildHotspotContactSheetImage(original, air, {
    tiles: rawTiles, tolerance, amplify,
  });
  assert.ok(sheet, 'sheet renders for out-of-range integer tiles');
  assert.equal(sheet.tiles.length, rawTiles.length);
  assert.equal(sheet.width, columns * cellWidth + (columns + 1) * gutter);

  const rows = Math.ceil(rawTiles.length / columns);
  const outWidth = sheet.width;
  const outHeight = rows * cellHeight + (rows + 1) * gutter;
  assert.equal(sheet.height, outHeight);

  // Brute-force reference using the pre-hoist per-pixel formula.
  const expected = new Uint8ClampedArray(outWidth * outHeight * 4);
  for (let i = 0; i < expected.length; i += 4) {
    expected[i] = 51; expected[i + 1] = 64; expected[i + 2] = 79; expected[i + 3] = 255;
  }
  // Mirror fillRect + label bar + rank label of an all-out-of-bounds cell so a
  // regression that only wraps *some* columns cannot hide behind labels.
  const cropHeight = Math.max(0, cellHeight - labelHeight);
  const sorted = rawTiles.map((t, index) => ({ ...t, index })).sort((a, b) => (
    (b.diffPixels - a.diffPixels) || (b.index - a.index)
  ));
  sorted.forEach((tile, rankIndex) => {
    const cellCol = rankIndex % columns;
    const cellRow = Math.floor(rankIndex / columns);
    const cellX = gutter + cellCol * (cellWidth + gutter);
    const cellY = gutter + cellRow * (cellHeight + gutter);
    const scale = Math.min(cellWidth / tile.width, cropHeight > 0 ? cropHeight / tile.height : 1);
    const drawW = Math.max(1, Math.floor(tile.width * scale));
    const drawH = Math.max(1, Math.floor(tile.height * scale));
    for (let dy = 0; dy < drawH; dy += 1) {
      const srcY = tile.y + Math.min(tile.height - 1, Math.floor(dy / scale));
      for (let dx = 0; dx < drawW; dx += 1) {
        const srcX = tile.x + Math.min(tile.width - 1, Math.floor(dx / scale));
        if (srcX < 0 || srcY < 0 || srcX >= original.width || srcY >= original.height) continue;
        const srcAt = (srcY * original.width + srcX) * 4;
        const d0 = Math.abs(original.data[srcAt] - air.data[srcAt]);
        const d1 = Math.abs(original.data[srcAt + 1] - air.data[srcAt + 1]);
        const d2 = Math.abs(original.data[srcAt + 2] - air.data[srcAt + 2]);
        const d3 = Math.abs(original.data[srcAt + 3] - air.data[srcAt + 3]);
        const pixelMax = Math.max(d0, d1, d2, d3);
        const at = ((cellY + dy) * outWidth + (cellX + dx)) * 4;
        if (pixelMax > tolerance) {
          expected[at] = Math.round((original.data[srcAt] + Math.min(255, d0 * amplify)) / 2);
          expected[at + 1] = Math.round((original.data[srcAt + 1] + Math.min(255, d1 * amplify)) / 2);
          expected[at + 2] = Math.round((original.data[srcAt + 2] + Math.min(255, d2 * amplify)) / 2);
        } else {
          expected[at] = original.data[srcAt];
          expected[at + 1] = original.data[srcAt + 1];
          expected[at + 2] = original.data[srcAt + 2];
        }
        expected[at + 3] = 255;
      }
    }
  });

  // Compare the whole crop region (all rows above the label bar) byte-for-byte.
  // Label bars / rank text are identical inputs for sheet and reference, so mask
  // only label-bar rows; every crop pixel must match including out-of-bounds gray.
  for (let rankIndex = 0; rankIndex < sorted.length; rankIndex += 1) {
    const cellCol = rankIndex % columns;
    const cellRow = Math.floor(rankIndex / columns);
    const cellX = gutter + cellCol * (cellWidth + gutter);
    const cellY = gutter + cellRow * (cellHeight + gutter);
    for (let y = cellY; y < cellY + cropHeight; y += 1) {
      for (let x = cellX; x < cellX + cellWidth; x += 1) {
        const at = (y * outWidth + x) * 4;
        for (let c = 0; c < 4; c += 1) {
          assert.equal(sheet.data[at + c], expected[at + c], `cell ${rankIndex} (${x},${y}) channel ${c}`);
        }
      }
    }
  }

  // Explicit anchor on the P2-1 repro: cell pixel (0,0) for tile.x = 2**32 stays gray.
  const firstAt = (gutter * sheet.width + gutter) * 4;
  assert.deepEqual(
    Array.from(sheet.data.subarray(firstAt, firstAt + 4)),
    [51, 64, 79, 255],
  );
});

test('m75: invalid inputs still fail closed after optimization', () => {
  const tiny = makeImage(2, 2, () => [0, 0, 0, 255]);
  // Size mismatch across every builder.
  assert.throws(() => computeVisualDiff(tiny, makeImage(3, 2, () => [0, 0, 0, 255])), /size mismatch/);
  assert.throws(() => buildDiffOverlayImage(tiny, makeImage(2, 3, () => [0, 0, 0, 255])), /size mismatch/);
  assert.throws(() => buildAmplifiedDiffImage(tiny, makeImage(3, 2, () => [0, 0, 0, 255])), /size mismatch/);
  assert.throws(() => buildTriptychImage(tiny, makeImage(2, 3, () => [0, 0, 0, 255])), /size mismatch/);
  // Tolerance range still enforced in every entry point that parses it.
  assert.throws(() => computeVisualDiff(tiny, tiny, { tolerance: 256 }), /tolerance/);
  assert.throws(() => buildDiffOverlayImage(tiny, tiny, { tolerance: -1 }), /tolerance/);
  assert.throws(() => buildAmplifiedDiffImage(tiny, tiny, { tolerance: Number.NaN }), /tolerance/);
  assert.throws(() => buildTriptychImage(tiny, tiny, { tolerance: 300 }), /tolerance/);
  // Bad pixel payloads still reject (plain-array path).
  assert.throws(
    () => computeVisualDiff({ width: 1, height: 1, data: [0, 0, 0, 999] }, tiny),
    /data\[3\] must be a finite number/,
  );
});
