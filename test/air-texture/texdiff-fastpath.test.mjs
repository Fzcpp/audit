// M672: PERF-TEXDIFF-INLINE fastpath parity — the inlined texel diff
// (bpp === 4 unrolled 4-byte short-circuit, generic loop otherwise) in
// texture-manager's diffFullPageRects must produce dirty rects identical to
// the naive per-byte reference scan, across random pixel diffs, gap-bridging
// boundaries, cross-row vertical merges and the full-upload threshold.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { coalesceDirtyRects } from '../../src/air-texture/atlas-dirty.mjs';
import { createMockGL, GL } from './helpers.mjs';

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Naive byte-by-byte reference of the full-page diff scan: per-texel inner
// loop, <=2 texel gap bridging, vertical merge of identical row runs,
// incremental coalesce at 48 rects (maxRects floor 8), final coalesce.
function referenceDirtyRects(pixels, shadow, width, height, bpp, options = {}) {
  const maxDirtyRects = options.maxDirtyRects || 4;
  const unionAreaRatio = options.unionAreaRatio || 1.5;
  const rowStride = width * bpp;
  let rects = [];
  let pendingRow = null;
  const flushRun = () => {
    if (!pendingRow) return;
    rects.push(pendingRow);
    pendingRow = null;
    if (rects.length >= 48) {
      rects = coalesceDirtyRects(rects, {
        width,
        height,
        maxRects: Math.max(maxDirtyRects, 8),
        unionAreaRatio,
      });
    }
  };
  const differs = (idx) => {
    for (let b = 0; b < bpp; b += 1) {
      if (pixels[idx + b] !== shadow[idx + b]) return true;
    }
    return false;
  };
  for (let y = 0; y < height; y += 1) {
    const rowBase = y * rowStride;
    let x = 0;
    while (x < width) {
      if (!differs(rowBase + x * bpp)) {
        x += 1;
        continue;
      }
      const startX = x;
      let lastDiff = x;
      let scanX = x + 1;
      while (scanX < width) {
        if (differs(rowBase + scanX * bpp)) {
          lastDiff = scanX;
          scanX += 1;
          continue;
        }
        let bridged = -1;
        for (let gap = 1; gap <= 2 && scanX + gap < width; gap += 1) {
          if (differs(rowBase + (scanX + gap) * bpp)) {
            bridged = scanX + gap;
            break;
          }
        }
        if (bridged === -1) break;
        scanX = bridged;
      }
      if (pendingRow
        && pendingRow.y + pendingRow.h === y
        && pendingRow.x === startX
        && pendingRow.w === lastDiff - startX + 1) {
        pendingRow.h += 1;
      } else {
        flushRun();
        pendingRow = { x: startX, y, w: lastDiff - startX + 1, h: 1 };
      }
      x = lastDiff + 1;
    }
  }
  flushRun();
  return coalesceDirtyRects(rects, { width, height, maxRects: maxDirtyRects, unionAreaRatio });
}

function shapeOf(rects) {
  return rects.map((r) => ({ x: r.x, y: r.y, w: r.w !== undefined ? r.w : r.width, h: r.h !== undefined ? r.h : r.height }));
}

function setTexel(pixels, texelIndex, bpp, rng) {
  const base = texelIndex * bpp;
  for (let b = 0; b < bpp; b += 1) {
    if (rng() < 0.5) pixels[base + b] = (pixels[base + b] + 1 + Math.floor(rng() * 255)) & 0xff;
  }
  // Guarantee at least one differing byte in this texel.
  const lane = Math.floor(rng() * bpp);
  pixels[base + lane] = (pixels[base + lane] + 1) & 0xff;
}

function runFullUpdate({ width, height, format, bpp, shift, seed, density }) {
  const rng = makeRng(seed);
  const byteLength = width * height * bpp;
  const initial = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i += 1) initial[i] = Math.floor(rng() * 256);
  const next = new Uint8Array(initial);
  const diffTexels = [];
  for (let t = 0; t < width * height; t += 1) {
    if (rng() < density) {
      diffTexels.push(t);
      setTexel(next, t, bpp, rng);
    }
  }
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width, height, format, data: initial });
  const handle = tm.getTextureHandle(texId);
  const subsBefore = handle.subUploads.length;
  const statsBefore = tm.getAtlasDirtyStats();

  const expected = referenceDirtyRects(next, initial, width, height, bpp, { shift: undefined });
  const sumArea = expected.reduce((acc, r) => acc + r.w * r.h, 0);
  const expectCoalesced = expected.length > 0 && sumArea < 0.5 * width * height;

  tm.updateSubTexture(texId, { x: 0, y: 0, width, height, data: next });

  const statsAfter = tm.getAtlasDirtyStats();
  const subs = handle.subUploads.slice(subsBefore);

  assert.deepEqual(handle.backing, next, `${format} ${width}x${height} seed ${seed}: GPU backing matches incoming page exactly`);

  if (expectCoalesced) {
    assert.equal(statsAfter.fullPageCoalescedUploads, statsBefore.fullPageCoalescedUploads + 1,
      `${format} ${width}x${height} seed ${seed}: coalesced branch taken`);
    assert.equal(statsAfter.fullPageUploadsFallback, statsBefore.fullPageUploadsFallback,
      `${format} ${width}x${height} seed ${seed}: no fallback on sparse diff`);
    const uploaded = []
      .concat(subs.map((u) => ({ x: u.x, y: u.y, w: u.width, h: u.height })));
    const refShapes = shapeOf(expected);
    assert.deepEqual(uploaded, refShapes,
      `${format} ${width}x${height} seed ${seed}: uploaded rect list equals naive byte-by-byte reference`);
    // Coverage invariants: every differing texel is inside an uploaded rect.
    const diffSet = new Set(diffTexels);
    for (const t of diffSet) {
      const tx = t % width;
      const ty = Math.floor(t / width);
      const hit = uploaded.some((r) => tx >= r.x && tx < r.x + r.w && ty >= r.y && ty < r.y + r.h);
      assert.ok(hit, `${format} ${width}x${height} seed ${seed}: differing texel (${tx},${ty}) covered`);
    }
    // No uploaded rect is pure-clean: each contains at least one differing texel.
    for (const r of uploaded) {
      let any = false;
      for (let ty = r.y; ty < r.y + r.h && !any; ty += 1) {
        for (let tx = r.x; tx < r.x + r.w; tx += 1) {
          if (diffSet.has(ty * width + tx)) { any = true; break; }
        }
      }
      assert.ok(any, `${format} ${width}x${height} seed ${seed}: rect ${JSON.stringify(r)} not empty of diffs`);
    }
  } else {
    assert.equal(statsAfter.fullPageUploadsFallback, statsBefore.fullPageUploadsFallback + 1,
      `${format} ${width}x${height} seed ${seed}: dense diff falls back to full-page upload`);
    assert.equal(statsAfter.fullPageCoalescedUploads, statsBefore.fullPageCoalescedUploads,
      `${format} ${width}x${height} seed ${seed}: no coalesced upload at/above threshold`);
  }
  tm.destroyAll();
  return { expected, expectCoalesced, sumArea };
}

test('M672 r8 (bpp=1) random sparse diffs: coalesced dirty rects equal naive byte-by-byte reference', () => {
  let coalescedRuns = 0;
  for (const [width, height, seed, density] of [
    [24, 16, 0x672001, 0.08],
    [17, 9, 0x672002, 0.12],
    [40, 20, 0x672003, 0.015],
    [13, 21, 0x672004, 0.10],
    [32, 16, 0x672005, 0.02],
    [40, 6, 0x672006, 0.03],
  ]) {
    const r = runFullUpdate({ width, height, format: 'r8', bpp: 1, shift: 0, seed, density });
    if (r.expectCoalesced) coalescedRuns += 1;
  }
  assert.ok(coalescedRuns >= 1, 'r8 sparse cases exercised the coalesced path');
});

test('M672 rgba8 (bpp=4) random sparse diffs: 4-byte unrolled short-circuit equals naive reference', () => {
  let coalescedRuns = 0;
  for (const [width, height, seed, density] of [
    [16, 12, 0x672101, 0.08],
    [23, 7, 0x672102, 0.12],
    [31, 5, 0x672103, 0.06],
    [9, 19, 0x672104, 0.10],
    [32, 16, 0x672105, 0.02],
    [40, 20, 0x672106, 0.015],
  ]) {
    const r = runFullUpdate({ width, height, format: 'rgba8', bpp: 4, shift: 0, seed, density });
    if (r.expectCoalesced) coalescedRuns += 1;
  }
  assert.ok(coalescedRuns >= 1, 'rgba8 sparse cases exercised the coalesced path');
});

test('M672 rgba8 single-lane mutations: every byte lane 0..3 triggers detection (unrolled || short-circuit complete)', () => {
  const width = 8;
  const height = 4;
  const bpp = 4;
  const base = new Uint8Array(width * height * bpp).fill(20);
  for (let lane = 0; lane < 4; lane += 1) {
    const gl = createMockGL();
    const tm = createTextureManager({ gl });
    const texId = tm.createTexture({ width, height, format: 'rgba8', data: base });
    const handle = tm.getTextureHandle(texId);
    const subs0 = handle.subUploads.length;
    const next = new Uint8Array(base);
    const texel = 2 * width + 5;
    next[texel * bpp + lane] = 21;
    const stats0 = tm.getAtlasDirtyStats().fullPageCoalescedUploads;
    tm.updateSubTexture(texId, { x: 0, y: 0, width, height, data: next });
    assert.equal(tm.getAtlasDirtyStats().fullPageCoalescedUploads, stats0 + 1, `lane ${lane}: single differing byte coalesced`);
    const subs = handle.subUploads.slice(subs0).map((u) => ({ x: u.x, y: u.y, w: u.width, h: u.height }));
    assert.deepEqual(subs, [{ x: 5, y: 2, w: 1, h: 1 }], `lane ${lane}: exact single-texel dirty rect`);
    assert.deepEqual(handle.backing, next, `lane ${lane}: mutated byte landed`);
    tm.destroyAll();
  }
});

test('M672 rgba8 gap-bridge boundary (1/2-texel gaps bridged, 3-texel gap splits) and cross-row vertical merge', () => {
  const width = 16;
  const height = 5;
  const bpp = 4;
  const base = new Uint8Array(width * height * bpp).fill(40);
  const next = new Uint8Array(base);
  const mark = (x, y) => { next[(y * width + x) * bpp + 1] = 99; };
  // Row 0: x=2 and x=4 (one-texel gap at 3) + x=7 -> 4 and 7 separated by 2 texels (5,6) -> bridged.
  for (const x of [2, 4, 7]) mark(x, 0);
  // Row 1: identical span x=2..7 (same run) -> vertical merge into h=2.
  for (const x of [2, 4, 7]) mark(x, 1);
  // Row 2: x=2 and x=6 -> gap of 3 texels (3,4,5) -> splits into two runs.
  mark(2, 2);
  mark(6, 2);
  const expected = shapeOf(referenceDirtyRects(next, base, width, height, bpp));

  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width, height, format: 'rgba8', data: base });
  const handle = tm.getTextureHandle(texId);
  const subs0 = handle.subUploads.length;
  tm.updateSubTexture(texId, { x: 0, y: 0, width, height, data: next });
  const uploaded = handle.subUploads.slice(subs0).map((u) => ({ x: u.x, y: u.y, w: u.width, h: u.height }));
  assert.deepEqual(uploaded, expected, 'gap-bridge/vertical-merge rects equal naive reference');
  // Cross-row merge actually happened: one rect spans x=2..7 across rows 0..1.
  assert.ok(uploaded.some((r) => r.x <= 2 && r.x + r.w >= 8 && r.y === 0 && r.h >= 2),
    'rows 0-1 merged into a single spanning rect');
  assert.ok(uploaded.some((r) => r.x <= 2 && r.x + r.w >= 3 && r.y <= 2 && r.y + r.h >= 3),
    'row 2 x=2 run covered');
  assert.ok(uploaded.some((r) => r.x <= 6 && r.x + r.w >= 7 && r.y <= 2 && r.y + r.h >= 3),
    'row 2 x=6 run covered');
  assert.deepEqual(handle.backing, next, 'GPU backing equals incoming page');
  tm.destroyAll();
});

test('M672 r8 gap-bridge boundary and cross-row merge mirror the naive reference', () => {
  const width = 14;
  const height = 4;
  const base = new Uint8Array(width * height).fill(7);
  const next = new Uint8Array(base);
  const mark = (x, y) => { next[y * width + x] = 200; };
  for (const x of [1, 3]) mark(x, 0); // one-texel gap at 2 -> bridged
  for (const x of [1, 3]) mark(x, 1); // same span -> vertical merge
  mark(8, 1); // far from span -> separate run
  mark(2, 3); mark(5, 3); // two-texel gap (3,4) -> bridged
  const expected = shapeOf(referenceDirtyRects(next, base, width, height, 1));

  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width, height, format: 'r8', data: base });
  const handle = tm.getTextureHandle(texId);
  const subs0 = handle.subUploads.length;
  tm.updateSubTexture(texId, { x: 0, y: 0, width, height, data: next });
  const uploaded = handle.subUploads.slice(subs0).map((u) => ({ x: u.x, y: u.y, w: u.width, h: u.height }));
  assert.deepEqual(uploaded, expected, 'r8 rects equal naive reference');
  assert.ok(uploaded.some((r) => r.x <= 1 && r.x + r.w >= 4 && r.y === 0 && r.h >= 2),
    'rows 0-1 merged spanning x=1..3');
  assert.ok(uploaded.some((r) => r.x <= 8 && r.x + r.w >= 9 && r.y <= 1 && r.y + r.h >= 2),
    'row 1 x=8 covered');
  assert.ok(uploaded.some((r) => r.x <= 2 && r.x + r.w >= 6 && r.y <= 3 && r.y + r.h >= 4),
    'row 3 x=2..5 bridged run covered');
  assert.deepEqual(handle.backing, next, 'GPU backing equals incoming page');
  tm.destroyAll();
});

test('M672 threshold boundary: sumArea < half area coalesces, at/above half falls back to full-page upload', () => {
  // Sweep densities for both bpp=1 and bpp=4 and assert the branch chosen by
  // the texture manager matches the naive reference prediction every time.
  let sawCoalesced = false;
  let sawFallback = false;
  for (const spec of [
    { width: 20, height: 10, format: 'r8', bpp: 1, seed: 0x672201, densities: [0.05, 0.2, 0.35, 0.45, 0.5, 0.6, 0.8] },
    { width: 16, height: 8, format: 'rgba8', bpp: 4, seed: 0x672202, densities: [0.05, 0.2, 0.35, 0.45, 0.5, 0.6, 0.8] },
  ]) {
    for (const density of spec.densities) {
      const r = runFullUpdate({ ...spec, density, shift: 0 });
      if (r.expectCoalesced) sawCoalesced = true; else sawFallback = true;
    }
  }
  assert.ok(sawCoalesced, 'at least one density stayed under the coalesce threshold');
  assert.ok(sawFallback, 'at least one density crossed into the full-page fallback');
});

test('M672 coalesce overflow path (>48 raw runs) still matches the naive reference for rgba8 (bpp=4)', () => {
  // 64x64 rgba8 with scattered single-texel diffs on every other row -> many runs.
  const width = 96;
  const height = 64;
  const bpp = 4;
  const rng = makeRng(0x672301);
  const base = new Uint8Array(width * height * bpp);
  for (let i = 0; i < base.length; i += 1) base[i] = Math.floor(rng() * 256);
  const next = new Uint8Array(base);
  // Sparse scattered single texels with >=4 texel spacing on varying rows so
  // raw runs exceed the 48-rect incremental coalesce floor.
  let placed = 0;
  for (let y = 0; y < height && placed < 70; y += 1) {
    for (let x = 0; x < width && placed < 70; x += 8) {
      const tx = (x + y * 2) % width;
      const ty = y;
      if (next[(ty * width + tx) * bpp] === 3) continue;
      next[(ty * width + tx) * bpp] = (base[(ty * width + tx) * bpp] + 1) & 0xff;
      if (next[(ty * width + tx) * bpp] !== base[(ty * width + tx) * bpp]) placed += 1;
    }
  }
  const expected = shapeOf(referenceDirtyRects(next, base, width, height, bpp));
  const sumArea = expected.reduce((acc, r) => acc + r.w * r.h, 0);
  assert.ok(sumArea < 0.5 * width * height, 'scattered diff under threshold');

  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width, height, format: 'rgba8', data: base });
  const handle = tm.getTextureHandle(texId);
  const subs0 = handle.subUploads.length;
  tm.updateSubTexture(texId, { x: 0, y: 0, width, height, data: next });
  assert.equal(tm.getAtlasDirtyStats().fullPageCoalescedUploads, 1, 'coalesced branch taken');
  const uploaded = handle.subUploads.slice(subs0).map((u) => ({ x: u.x, y: u.y, w: u.width, h: u.height }));
  assert.deepEqual(uploaded, expected, 'overflow coalesce rects equal naive reference');
  assert.deepEqual(handle.backing, next, 'GPU backing equals incoming page');
  tm.destroyAll();
});
