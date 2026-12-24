import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OFFICIAL_GATE_THRESHOLDS,
  computeOfficialVsChrome,
  buildReferenceEdgeMask,
  computeBlobMask,
  largestBlobSize,
  evaluateVsChromePass,
  computeM21LegacyRawMetrics,
  makePngLike,
  setPixel,
  fillRect,
  resolveTestDeps,
  toPngBuffer,
  fromPngBuffer,
  pixelmatchFallback,
  encodePngFallback,
  decodePngFallback,
} from './metrics.mjs';

const deps = resolveTestDeps();

function makeOfficialFixtures(width = 64, height = 64, background = [20, 30, 40, 255]) {
  const baseImg = makePngLike(width, height, background);
  // Strong edge in reference: left half dark [10,10,10], right half bright [240,240,240]
  // Only paint a square so we can control edge vs interior pixels.
  fillRect(baseImg, 20, 20, 20, 20, [240, 240, 240, 255]);
  const expected = deps ? fromPngBuffer(deps?.PNG || null, toPngBuffer(deps?.PNG || null, baseImg)) : baseImg;
  return expected;
}

test('official vsChrome: empty diff yields paint=0, blob=0 and ink/inkMass notApplicable for non-text fixture', (t) => {
    const expected = makeOfficialFixtures();
  const actual = fromPngBuffer(deps?.PNG || null, toPngBuffer(deps?.PNG || null, expected));
  const result = computeOfficialVsChrome(actual, expected, deps?.pixelmatch || pixelmatchFallback, { text: false });
  assert.equal(result.paint, 0);
  assert.equal(result.blob, 0);
  assert.equal(result.changed, 0);
  assert.equal(result.diffPixels, 0);
  assert.equal(result.maxDelta, 0);
  assert.equal(result.ink, 'notApplicable');
  assert.equal(result.inkMass, 'notApplicable');
  assert.ok(String(result.notApplicableReason).includes('TYPORA_TEXT=1'));
  assert.equal(result.passFlags.pixelsAndText, true);
  assert.equal(result.pixelPass, true);
});

test('official vsChrome: reference strong-gradient edges (>8) are whitened on BOTH images before pixelmatch and blob', (t) => {
    // 4x4 reference with a sharp boundary at x=2: delta=230 > 8 marks columns x=1 and x=2 (and their neighbours in mask).
  const expected = makePngLike(8, 8, [10, 10, 10, 255]);
  fillRect(expected, 4, 0, 4, 8, [240, 240, 240, 255]);
  const edge = buildReferenceEdgeMask(expected);
  assert.equal(edge[0 * 8 + 3], 1, 'pixel just left of strong edge marked');
  assert.equal(edge[0 * 8 + 4], 1, 'pixel just right of strong edge marked');
  assert.equal(edge[0 * 8 + 1], 0, 'interior flat pixel 2 steps away is not marked');

  // Candidate differs ONLY along the strong edge (e.g. Skia AA vs stencil hard clip: [125,125,125] instead of [240] or [10])
  // where those pixels are inside the edge mask.
  const actual = makePngLike(8, 8, [10, 10, 10, 255]);
  fillRect(actual, 4, 0, 4, 8, [240, 240, 240, 255]);
  for (let y = 0; y < 8; y += 1) {
    setPixel(actual, 3, y, [128, 128, 128, 255]);
    setPixel(actual, 4, y, [130, 130, 130, 255]);
  }
  const r = computeOfficialVsChrome(actual, expected, deps?.pixelmatch || pixelmatchFallback, { text: false });
  assert.equal(r.paint, 0, 'edge AA difference whitened out -> paint=0');
  assert.equal(r.blob, 0, 'edge AA difference whitened out -> blob=0');
  assert.ok(r.maxDelta >= 110, 'raw maxDelta still high and reported transparently (reference-only)');
  assert.equal(r.nonEdgeMaxDelta, 0);

  // Teeth check: an off-edge interior pixel with the same delta is NOT whitened and must fail.
  const bad = makePngLike(8, 8, [10, 10, 10, 255]);
  fillRect(bad, 4, 0, 4, 8, [240, 240, 240, 255]);
  setPixel(bad, 1, 1, [240, 240, 240, 255]);
  const rBad = computeOfficialVsChrome(bad, expected, deps?.pixelmatch || pixelmatchFallback, { text: false });
  assert.ok(rBad.changed >= 1);
  assert.equal(rBad.blob, 1);
});

test('official vsChrome: blobDelta=32 strict threshold (delta==32 is NOT counted, delta==33 IS) and 4-connectivity', (t) => {
    const w = 20;
  const h = 20;
  // Uniform gradient-free background (all channels equal, no adjacent diff > 8) so no pixels are whitened.
  const expected = makePngLike(w, h, [50, 50, 50, 255]);
  const actual = makePngLike(w, h, [50, 50, 50, 255]);

  // Cluster A: a 2x2 block (4 px) with delta = 33 (> 32) at (2,2)
  fillRect(actual, 2, 2, 2, 2, [50 + 33, 50 + 33, 50 + 33, 255]);
  // Pixel with delta = 32 (== blobDelta, not > 32) adjacent to A at (4,2): must NOT join or create a blob
  setPixel(actual, 4, 2, [50 + 32, 50 + 32, 50 + 32, 255]);
  // Diagonal-only touch: (8,8) and (9,9) are 8-connected but NOT 4-connected -> two blobs of 1px
  setPixel(actual, 8, 8, [50 + 100, 50 + 100, 50 + 100, 255]);
  setPixel(actual, 9, 9, [50 + 100, 50 + 100, 50 + 100, 255]);

  const r = computeOfficialVsChrome(actual, expected, deps?.pixelmatch || pixelmatchFallback, { text: false });
  assert.equal(r.edgePixels, 0, 'flat reference produces no strong-gradient edges');
  assert.equal(r.blob, 4, 'largest 4-connected blob is the 2x2 block (4px), not merged with delta==32 or diagonal pixels');
  assert.equal(r.blobCount, 3, 'three blobs: 4px block + two diagonal 1px islands');
  assert.equal(r.blobDelta, 32);

  // Verify computeBlobMask directly for threshold exactness
  const mask = computeBlobMask(actual.data, expected.data, new Uint8Array(w * h), 32);
  assert.equal(mask[2 * w + 4], 0, 'delta == 32 excluded (strict > blobDelta)');
  assert.equal(mask[2 * w + 2], 1, 'delta == 33 included');

  // Pass thresholds: blob 4 <= 16 passes; blob 17 > 16 fails even when paint <= 0.005 on a large canvas.
  const bigExp = makePngLike(400, 400, [50, 50, 50, 255]);
  const bigAct = makePngLike(400, 400, [50, 50, 50, 255]);
  fillRect(bigAct, 10, 10, 5, 4, [200, 200, 200, 255]); // 20 px > 16, ratio 20/160000 = 0.000125 <= 0.005
  const rBlobFail = computeOfficialVsChrome(bigAct, bigExp, deps?.pixelmatch || pixelmatchFallback, { text: false });
  assert.ok(rBlobFail.paint <= OFFICIAL_GATE_THRESHOLDS.paintMax);
  assert.equal(rBlobFail.blob, 20);
  assert.equal(rBlobFail.passFlags.paint, true);
  assert.equal(rBlobFail.passFlags.blob, false, 'blobMax=16 rejects 20px blob even when paint ratio is tiny');
  assert.equal(rBlobFail.pixelPass, false);
});

test('official vsChrome: pixelmatch threshold 0.12 + includeAA default false semantics are exact', (t) => {
    // Non-edge small differences below pixelmatch threshold: changed=0, but diffPixels (>0 raw channel diff) counts them.
  const expected = makePngLike(30, 30, [100, 100, 100, 255]);
  const actual = makePngLike(30, 30, [103, 103, 103, 255]); // uniform +3 difference everywhere (not a gradient edge)
  const r = computeOfficialVsChrome(actual, expected, deps?.pixelmatch || pixelmatchFallback, { text: false });
  assert.equal(r.changed, 0, 'uniform +3 delta is below pixelmatch threshold 0.12');
  assert.equal(r.paint, 0);
  assert.equal(r.diffPixels, 30 * 30, 'diffPixels reports non-whitened pixels with raw diff > 0');
  assert.equal(r.maxDelta, 3);
  assert.equal(r.blob, 0);
});

test('official vsChrome: paintMax=0.005 boundary and TYPORA_TEXT=1 branch behaviour', (t) => {
    const w = 100;
  const h = 100; // 10000 px -> 50 px changed = exactly 0.005
  const expected = makePngLike(w, h, [0, 0, 0, 255]);
  const exactMax = makePngLike(w, h, [0, 0, 0, 255]);
  // Scatter 50 isolated changed pixels so they don't form a blob > 16
  let placed = 0;
  for (let y = 0; y < h && placed < 50; y += 4) {
    for (let x = 0; x < w && placed < 50; x += 4) {
      setPixel(exactMax, x, y, [255, 255, 255, 255]);
      placed += 1;
    }
  }
  const rExact = computeOfficialVsChrome(exactMax, expected, deps?.pixelmatch || pixelmatchFallback, { text: false });
  assert.ok(Math.abs(rExact.paint - 0.005) < 1e-12, `paint=${rExact.paint}`);
  assert.equal(rExact.passFlags.paint, true, 'paint == 0.005 passes (<=)');

  // ink / inkMass pass logic when text=true is simulated via options.ink / options.inkMass
  const rTextFail = computeOfficialVsChrome(exactMax, expected, deps?.pixelmatch || pixelmatchFallback, { text: true, ink: 0.6, inkMass: 0.2 });
  assert.equal(rTextFail.ink, 0.6);
  assert.equal(rTextFail.passFlags.ink, false);
  assert.equal(rTextFail.passFlags.inkMass, false);
  assert.equal(rTextFail.pixelPass, false);

  // verify evaluateVsChromePass helper with box gate
  assert.equal(evaluateVsChromePass({ ...rExact, maxBoxDelta: 0.5 }), true);
  assert.equal(evaluateVsChromePass({ ...rExact, maxBoxDelta: 0.51 }), false);
});

test('M21 legacy raw metrics reproduce unwhitened maxDelta semantics (negative control has teeth)', (t) => {
    const expected = makePngLike(40, 40, [15, 20, 32, 255]);
  const actual = makePngLike(40, 40, [15, 20, 32, 255]);
  fillRect(actual, 5, 5, 4, 3, [230, 115, 68, 255]); // orange bar clip edge: max delta = 230-15 = 215
  const r = computeM21LegacyRawMetrics(actual, expected, deps?.pixelmatch || pixelmatchFallback);
  assert.equal(r.diffGt4Pixels, 12);
  assert.equal(r.maxDelta, 215);
  assert.equal(r.blobs.maxBlobPixels, 12);
  assert.equal(r.blobs.count, 1);
});

test('fallback PNG codec and pixelmatch fallback cross-checked against real pngjs/pixelmatch when available', (t) => {
  if (!deps) return t.skip('cross-check requires pngjs/pixelmatch present in workspace');
  const img = makePngLike(37, 29, [12, 34, 56, 255]);
  for (let i = 0; i < 300; i += 1) {
    const x = (i * 13) % 37, y = (i * 7) % 29;
    setPixel(img, x, y, [(i * 17) % 256, (i * 31) % 256, (i * 47) % 256, i % 3 === 0 ? 180 : 255]);
  }
  const pngBuf = toPngBuffer(deps.PNG, img);
  const decodedFallback = decodePngFallback(pngBuf);
  assert.deepEqual(Array.from(decodedFallback.data), Array.from(img.data), 'fallback PNG decoder must round-trip pngjs output');
  const encodedFallback = encodePngFallback(img);
  const decodedPngjs = fromPngBuffer(deps.PNG, encodedFallback);
  assert.deepEqual(Array.from(decodedPngjs.data), Array.from(img.data), 'pngjs must read fallback PNG encoding');

  const expected = makePngLike(37, 29, [12, 34, 56, 255]);
  for (let i = 0; i < 80; i += 1) setPixel(expected, (i * 11) % 37, (i * 5) % 29, [240, 240, 240, 255]);
  const rReal = computeOfficialVsChrome(img, expected, deps.pixelmatch, { text: false, includeDiffData: true });
  const rFallback = computeOfficialVsChrome(img, expected, pixelmatchFallback, { text: false, includeDiffData: true });
  assert.equal(rFallback.paint, rReal.paint);
  assert.equal(rFallback.blob, rReal.blob);
  assert.deepEqual(Array.from(rFallback.diffData), Array.from(rReal.diffData), 'pixelmatch fallback diff buffer matches official pixelmatch');
});
