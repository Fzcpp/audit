import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeImageInput,
  computeVisualDiff,
  buildDiffOverlayImage,
  parseMaskRegions,
  normalizeMaskRegion,
  clipMaskRegions,
  encodeImagePng,
  DEFAULT_TILE_SIZE,
} from '../../tools/air-visual-diff/diff.mjs';
import { decodePng } from '../../tools/air-gate/png-diff.mjs';
import {
  makeImage,
  makeOriginalTiny,
  makeAirTiny,
  makePngBytes,
} from './fixtures.mjs';

test('diff: normalizeImageInput decodes PNG bytes via air-gate decodePng', () => {
  const bytes = makePngBytes(4, 3, (x, y) => [x * 10, y * 20, 128, 255]);
  const image = normalizeImageInput(bytes);
  assert.equal(image.width, 4);
  assert.equal(image.height, 3);
  assert.equal(image.data.length, 4 * 3 * 4);
  assert.equal(image.data[0], 0);
  // pixel (3,2) -> offset (2*4+3)*4 = 44
  assert.equal(image.data[44], 30);
  assert.equal(image.data[45], 40);
});

test('diff: normalizeImageInput copies decoded images and rejects bad shapes', () => {
  const src = makeOriginalTiny();
  const copy = normalizeImageInput(src);
  assert.notEqual(copy.data, src.data);
  src.data[0] = 99;
  assert.equal(copy.data[0], 0);
  assert.throws(() => normalizeImageInput(null), /must be PNG bytes/);
  assert.throws(() => normalizeImageInput({ width: 2, height: 2, data: new Uint8ClampedArray(3) }), /data length/);
  assert.throws(() => normalizeImageInput(new Uint8Array([1, 2, 3])), /PNG|truncated|signature/);
});

test('diff: computeVisualDiff counts differing pixels, bounding box and gate stats agreement', () => {
  const diff = computeVisualDiff(makeOriginalTiny(), makeAirTiny(), { tileSize: 4 });
  assert.equal(diff.width, 8);
  assert.equal(diff.height, 8);
  assert.equal(diff.totalPixels, 64);
  assert.equal(diff.diffPixels, 1); // only (5,5) changed
  assert.equal(diff.diffRatio, 1 / 64);
  assert.equal(diff.maxChannelDiff, 255);
  assert.deepEqual(diff.diffBoundingBox, { x: 5, y: 5, width: 1, height: 1, minX: 5, minY: 5, maxX: 5, maxY: 5 });
  assert.equal(diff.grid.columns, 2);
  assert.equal(diff.grid.rows, 2);
  assert.equal(diff.tiles.length, 4);
  // (5,5) lives in tile column 1, row 1 -> index 3
  const hot = diff.tiles[3];
  assert.equal(hot.diffPixels, 1);
  assert.equal(hot.totalPixels, 16);
  assert.equal(diff.topRegions.length, 1);
  assert.equal(diff.topRegions[0].index, 3);
  // Without masks the overall numbers must agree with air-gate computeDiffStats.
  assert.ok(diff.gateStats);
  assert.equal(diff.gateStats.diffPixels, diff.diffPixels);
  assert.equal(diff.gateStats.maxChannelDiff, diff.maxChannelDiff);
});

test('diff: identical images produce a zero diff with no top regions', () => {
  const diff = computeVisualDiff(makeOriginalTiny(), makeOriginalTiny());
  assert.equal(diff.diffPixels, 0);
  assert.equal(diff.diffRatio, 0);
  assert.equal(diff.diffBoundingBox, null);
  assert.deepEqual(diff.topRegions, []);
  assert.equal(diff.tileSize, DEFAULT_TILE_SIZE);
  assert.equal(diff.grid.columns, 1);
});

test('diff: tolerance suppresses small channel deltas', () => {
  const original = makeImage(2, 1, () => [100, 100, 100, 255]);
  const air = makeImage(2, 1, () => [105, 100, 100, 255]);
  assert.equal(computeVisualDiff(original, air, { tolerance: 0 }).diffPixels, 2);
  assert.equal(computeVisualDiff(original, air, { tolerance: 5 }).diffPixels, 0);
  assert.equal(computeVisualDiff(original, air, { tolerance: 4 }).diffPixels, 2);
  assert.throws(() => computeVisualDiff(original, air, { tolerance: 300 }), /tolerance/);
});

test('diff: size mismatch and bad inputs fail closed', () => {
  assert.throws(() => computeVisualDiff(makeOriginalTiny(), makeImage(4, 4, () => [0, 0, 0, 255])), /size mismatch/);
  assert.throws(() => computeVisualDiff(null, makeOriginalTiny()), /must be PNG bytes/);
});

test('diff: topRegions sorted by diffPixels desc then deterministic tie-breaks', () => {
  // 16x4 image, tileSize 4 -> 4 tiles in one row. Diffs: tile2 has 3, tile0 has 1, tile3 has 1.
  const original = makeImage(16, 4, () => [0, 0, 0, 255]);
  const air = makeImage(16, 4, (x, y) => {
    if (x >= 8 && x < 11 && y === 0) return [255, 255, 255, 255]; // tile 2: 3 px
    if (x === 0 && y === 0) return [255, 255, 255, 255]; // tile 0: 1 px
    if (x === 15 && y === 0) return [255, 255, 255, 255]; // tile 3: 1 px
    return [0, 0, 0, 255];
  });
  const diff = computeVisualDiff(original, air, { tileSize: 4, topRegions: 8 });
  assert.deepEqual(diff.topRegions.map((t) => t.index), [2, 0, 3]);
  assert.deepEqual(diff.topRegions.map((t) => t.diffPixels), [3, 1, 1]);
  const limited = computeVisualDiff(original, air, { tileSize: 4, topRegions: 1 });
  assert.deepEqual(limited.topRegions.map((t) => t.index), [2]);
});

test('diff: parseMaskRegions handles csv, json, arrays and repeats', () => {
  assert.deepEqual(parseMaskRegions(undefined), []);
  assert.deepEqual(parseMaskRegions(''), []);
  assert.deepEqual(parseMaskRegions('1,2,3,4'), [{ x: 1, y: 2, width: 3, height: 4 }]);
  assert.deepEqual(parseMaskRegions('1,2,3,4;5,6,7,8'), [
    { x: 1, y: 2, width: 3, height: 4 },
    { x: 5, y: 6, width: 7, height: 8 },
  ]);
  assert.deepEqual(parseMaskRegions(['1,2,3,4', '0,0,1,1']), [
    { x: 1, y: 2, width: 3, height: 4 },
    { x: 0, y: 0, width: 1, height: 1 },
  ]);
  assert.deepEqual(parseMaskRegions('[[1,2,3,4]]'), [{ x: 1, y: 2, width: 3, height: 4 }]);
  assert.deepEqual(parseMaskRegions({ x: 1, y: 2, width: 3, height: 4 }), [{ x: 1, y: 2, width: 3, height: 4 }]);
  assert.throws(() => parseMaskRegions('1,2,3'), /x,y,width,height/);
  assert.throws(() => parseMaskRegions('1,2,0,4'), /width\/height must be positive/);
  assert.deepEqual(normalizeMaskRegion({ x: -5, y: -1, width: 3, height: 4 }), { x: -5, y: -1, width: 3, height: 4 });
});

test('diff: clipMaskRegions intersects with image bounds and flags any clipping', () => {
  const clipped = clipMaskRegions([
    { x: 6, y: 6, width: 10, height: 10 },
    { x: 100, y: 100, width: 2, height: 2 },
    { x: 15, y: 0, width: 10, height: 5 },
    { x: -5, y: 0, width: 10, height: 10 },
    { x: 2, y: 2, width: 3, height: 3 },
  ], 20, 10);
  assert.deepEqual(clipped[0].visible, { x: 6, y: 6, width: 10, height: 4 });
  assert.equal(clipped[0].clipped, true);
  assert.deepEqual(clipped[1].visible, { x: 20, y: 10, width: 0, height: 0 });
  assert.equal(clipped[1].clipped, true);
  assert.deepEqual(clipped[2].visible, { x: 15, y: 0, width: 5, height: 5 });
  assert.equal(clipped[2].clipped, true);
  assert.deepEqual(clipped[3].visible, { x: 0, y: 0, width: 5, height: 10 });
  assert.equal(clipped[3].clipped, true);
  assert.deepEqual(clipped[4].visible, { x: 2, y: 2, width: 3, height: 3 });
  assert.equal(clipped[4].clipped, false);
});

test('diff: negative-origin mask clips instead of shifting into the image', () => {
  // 20x10 image: air is white on x=0..9 at y=0 (10 differing pixels).
  const original = makeImage(20, 10, () => [0, 0, 0, 255]);
  const air = makeImage(20, 10, (x, y) => (y === 0 && x < 10 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  const diff = computeVisualDiff(original, air, {
    tileSize: 128,
    maskRegions: ['-5,0,10,10'],
  });
  // Mask covers x=0..4 only (50 px); x=5..9 remain counted diffs.
  assert.equal(diff.maskedPixels, 50);
  assert.equal(diff.maskedDiffPixels, 5);
  assert.equal(diff.diffPixels, 5);
  assert.equal(diff.countedPixels, 150);
  assert.deepEqual(diff.diffBoundingBox, { x: 5, y: 0, width: 5, height: 1, minX: 5, minY: 0, maxX: 9, maxY: 0 });
  assert.deepEqual(diff.mask.regions[0].visible, { x: 0, y: 0, width: 5, height: 10 });
  assert.equal(diff.mask.regions[0].clipped, true);
});

test('diff: masked pixels are excluded from counts but disclosed', () => {
  // Mask covers (5,5) — the only differing pixel.
  const diff = computeVisualDiff(makeOriginalTiny(), makeAirTiny(), {
    tileSize: 4,
    maskRegions: [{ x: 5, y: 5, width: 1, height: 1 }],
  });
  assert.equal(diff.diffPixels, 0);
  assert.equal(diff.maskedPixels, 1);
  assert.equal(diff.maskedDiffPixels, 1);
  assert.equal(diff.countedPixels, 63);
  assert.equal(diff.diffBoundingBox, null);
  assert.deepEqual(diff.topRegions, []);
  assert.equal(diff.mask.regions.length, 1);
  // Masked-only differences contribute nothing to counted statistics.
  assert.equal(diff.maxChannelDiff, 0);
  assert.equal(diff.sumMaxDiff, 0);
  assert.equal(diff.inkMass, 0);
  assert.equal(diff.meanAbsDiff, 0);
  assert.equal(diff.maskedMaxChannelDiff, 255);
  assert.equal(diff.maskedInkMass, 1);
  // gateStats stays null when masks are active (overall numbers are masked).
  assert.equal(diff.gateStats, null);
  const tile = diff.tiles[3];
  assert.equal(tile.maskedPixels, 1);
  assert.equal(tile.maskedDiffPixels, 1);
  assert.equal(tile.maxChannelDiff, 0);
  assert.equal(tile.diffRatio, 0);
  assert.equal(tile.countedPixels, 15);
  assert.equal(tile.maskedMaxChannelDiff, 255);
  assert.ok(diff.inkMass <= 1);
});

test('diff: mask accounting keeps inkMass <= 1 and tile ratios over unmasked pixels', () => {
  // 4x4 image, single tile: 8 masked diffs (rows 0-1) + 1 unmasked diff at (0,2).
  const original = makeImage(4, 4, () => [0, 0, 0, 255]);
  const air = makeImage(4, 4, (x, y) => {
    if (y < 2) return [255, 255, 255, 255];
    if (x === 0 && y === 2) return [255, 255, 255, 255];
    return [0, 0, 0, 255];
  });
  const diff = computeVisualDiff(original, air, {
    tileSize: 128,
    maskRegions: ['0,0,4,2'],
  });
  assert.equal(diff.totalPixels, 16);
  assert.equal(diff.maskedPixels, 8);
  assert.equal(diff.maskedDiffPixels, 8);
  assert.equal(diff.countedPixels, 8);
  assert.equal(diff.diffPixels, 1);
  assert.equal(diff.diffRatio, 1 / 8);
  assert.equal(diff.maxChannelDiff, 255);
  assert.equal(diff.sumMaxDiff, 255);
  assert.equal(diff.inkMass, 1 / 8);
  assert.ok(diff.inkMass <= 1);
  assert.equal(diff.meanAbsDiff, (3 * 255) / (8 * 4));
  assert.equal(diff.maskedMaxChannelDiff, 255);
  const tile = diff.tiles[0];
  assert.equal(tile.totalPixels, 16);
  assert.equal(tile.countedPixels, 8);
  assert.equal(tile.diffPixels, 1);
  assert.equal(tile.diffRatio, 1 / 8);
  assert.equal(tile.maxChannelDiff, 255);
  assert.equal(tile.inkMass, 1 / 8);
  assert.equal(tile.maskedPixels, 8);
  assert.equal(tile.maskedDiffPixels, 8);
  assert.equal(tile.maskedMaxChannelDiff, 255);
});

test('diff: fully masked tile reports zero counted ratio and channel diff', () => {
  // 8x8 with tileSize 4: tile 3 is (4..7, 4..7). Differ only inside tile 3.
  const original = makeImage(8, 8, () => [0, 0, 0, 255]);
  const air = makeImage(8, 8, (x, y) => (x >= 4 && y >= 4 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  const diff = computeVisualDiff(original, air, {
    tileSize: 4,
    maskRegions: ['4,4,4,4'],
  });
  const tile = diff.tiles[3];
  assert.equal(tile.maskedPixels, 16);
  assert.equal(tile.maskedDiffPixels, 16);
  assert.equal(tile.countedPixels, 0);
  assert.equal(tile.diffPixels, 0);
  assert.equal(tile.diffRatio, 0);
  assert.equal(tile.maxChannelDiff, 0);
  assert.equal(tile.inkMass, 0);
  assert.equal(tile.maskedMaxChannelDiff, 255);
  assert.deepEqual(diff.topRegions, []);
  assert.equal(diff.maxChannelDiff, 0);
});

test('diff: topRegions ties break on unmasked maxChannelDiff, not masked-only diffs', () => {
  // 16x4, tileSize 4: tile 0 has one dim unmasked diff (delta 60) plus a
  // masked full delta; tile 1 has one full unmasked diff (delta 255).
  const original = makeImage(16, 4, () => [0, 0, 0, 255]);
  const air = makeImage(16, 4, (x, y) => {
    if (x === 1 && y === 0) return [60, 60, 60, 255]; // tile 0 unmasked, delta 60
    if (x === 2 && y === 0) return [255, 255, 255, 255]; // tile 0 masked, delta 255
    if (x === 5 && y === 0) return [255, 255, 255, 255]; // tile 1 unmasked, delta 255
    return [0, 0, 0, 255];
  });
  const diff = computeVisualDiff(original, air, {
    tileSize: 4,
    maskRegions: ['2,0,1,1'],
  });
  assert.deepEqual(diff.topRegions.map((t) => t.index), [1, 0]);
  assert.deepEqual(diff.topRegions.map((t) => t.maxChannelDiff), [255, 60]);
  assert.equal(diff.topRegions[1].maskedMaxChannelDiff, 255);
});

test('diff: buildDiffOverlayImage paints diffs red and round-trips through encodePng', () => {
  const overlay = buildDiffOverlayImage(makeOriginalTiny(), makeAirTiny());
  const at = (5 * 8 + 5) * 4;
  assert.equal(overlay.data[at], 255);
  assert.equal(overlay.data[at + 1], 0);
  assert.equal(overlay.data[at + 2], 0);
  assert.equal(overlay.data[at + 3], 255);
  const bytes = encodeImagePng(overlay);
  const decoded = decodePng(bytes);
  assert.equal(decoded.width, 8);
  assert.equal(decoded.height, 8);
  assert.equal(decoded.data[at], 255);
  // Masked diff paints amber instead of red.
  const masked = buildDiffOverlayImage(makeOriginalTiny(), makeAirTiny(), {
    maskRegions: [{ x: 5, y: 5, width: 1, height: 1 }],
  });
  assert.equal(masked.data[at + 1], 214);
});

test('diff: computeVisualDiff is deterministic for identical inputs', () => {
  const a = computeVisualDiff(makeOriginalTiny(), makeAirTiny(), { tileSize: 4, maskRegions: ['0,0,2,2'] });
  const b = computeVisualDiff(makeOriginalTiny(), makeAirTiny(), { tileSize: 4, maskRegions: ['0,0,2,2'] });
  assert.deepEqual(a, b);
});

test('diff: PNG byte inputs diff the same as decoded images', () => {
  const fromBytes = computeVisualDiff(
    makePngBytes(8, 8, (x, y) => makeOriginalTiny().data.slice((y * 8 + x) * 4, (y * 8 + x) * 4 + 4)),
    makeAirTiny(),
    { tileSize: 4 },
  );
  const fromImages = computeVisualDiff(makeOriginalTiny(), makeAirTiny(), { tileSize: 4 });
  assert.equal(fromBytes.diffPixels, fromImages.diffPixels);
  assert.deepEqual(fromBytes.tiles, fromImages.tiles);
});
