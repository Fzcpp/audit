// M85 R3: texture/atlas hot-path round 3 — correctness pins for the
// optimizations (all preserving M4/M23/M53 contracts):
//  1. atlas-dirty: coalesceDirtyRects pass-1 merges use inline union
//     areas (no bounding-box allocation per pair) with identical
//     outcomes; the greedy cap-fold produces byte-identical output
//     (pair scan order + strict-< tie-break preserved, inline union
//     areas + cached per-rect areas only). The merge contract itself
//     is unchanged: overlap/share-edge and the union-area-ratio rule
//     govern; wide-gutter pairs stay split.
//  2. glyph-page blit: word-at-a-time identical/regionHasInk detection
//     keeps the M1332 outcomes exactly (identical re-blit of inked
//     regions stays uncounted + undirtied; zero-destination first-touch
//     still counts; differing ink still counts and dirties) across
//     r8/rgba widths, odd rowBytes tails and unaligned src views.
//  3. texture-manager diffFullPageRects: vertically stacked runs with
//     identical x-spans collapse into one rect at diff time (the rect
//     coalesce would have fused anyway), and the final sub-rect set
//     stays pixel-exact with no extra texSubImage2D calls.
//  4. texture-manager uploadSubRectNow: a full-width sub-rect copies
//     the shadow span with one set(); backing bytes stay exact and
//     the partial-width path is unchanged.

import test from 'node:test';
import assert from 'node:assert/strict';

import { coalesceDirtyRects } from '../../src/air-texture/atlas-dirty.mjs';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL } from './helpers.mjs';

const rect = (x, y, w, h) => ({ x, y, w, h });

function assertCovers(rects, target) {
  const { x, y, w, h } = target;
  assert.ok(
    rects.some((r) => x >= r.x && y >= r.y && x + w <= r.x + r.w && y + h <= r.y + r.h),
    `expected some rect to cover ${JSON.stringify(target)}, got ${JSON.stringify(rects)}`,
  );
}

test('M85 coalesce merge contract unchanged: ratio fuses tight pairs, wide gutters stay split', () => {
  const W = 256;
  const H = 256;

  // gap exactly 2, same row: union 22x10 = 220 <= 1.5 * 200 -> the
  // union-area-ratio rule fuses them (the M85 inline-union-area path
  // must reproduce this exactly).
  const gap2 = coalesceDirtyRects([rect(10, 10, 10, 10), rect(22, 10, 10, 10)], { width: W, height: H });
  assert.equal(gap2.length, 1, 'gap-2 same-row rects fuse via ratio rule');
  assert.deepEqual(gap2[0], { x: 10, y: 10, w: 22, h: 10, width: 22, height: 10 });

  // gap 3, same ratio-passing geometry (23*10=230 <= 300): the ratio
  // rule fuses these too — pinned here so the inline path cannot drift.
  const gap3 = coalesceDirtyRects([rect(10, 10, 10, 10), rect(23, 10, 10, 10)], { width: W, height: H });
  assert.equal(gap3.length, 1, 'gap-3 tight pair fuses via ratio rule');
  assert.deepEqual(gap3[0], { x: 10, y: 10, w: 23, h: 10, width: 23, height: 10 });

  // Wide gutter (30px clean column): union 50x10=500 > 1.5*200 -> split.
  const wide = coalesceDirtyRects([rect(10, 10, 10, 10), rect(50, 10, 10, 10)], { width: W, height: H });
  assert.equal(wide.length, 2, 'wide-gutter rects stay separate');
  assertCovers(wide, rect(10, 10, 10, 10));
  assertCovers(wide, rect(50, 10, 10, 10));

  // gap 2 vertical (stacked bands): union 10x22 passes ratio -> fuse.
  const gap2v = coalesceDirtyRects([rect(10, 10, 10, 10), rect(10, 22, 10, 10)], { width: W, height: H });
  assert.equal(gap2v.length, 1, 'gap-2 vertical rects fuse');
  assert.deepEqual(gap2v[0], { x: 10, y: 10, w: 10, h: 22, width: 10, height: 22 });

  // gap 2 on both axes with ratio failing (union 22x22=484 > 1.5*200):
  // covered by neither rule -> two rects.
  const diag = coalesceDirtyRects([rect(10, 10, 10, 10), rect(22, 22, 10, 10)], { width: W, height: H });
  assert.equal(diag.length, 2, 'corner gap-2 pair with failing ratio stays split');
});

test('M85 greedy cap-fold output is unchanged (deterministic closest-pair merges)', () => {
  const W = 512;
  const H = 512;
  // Twenty 8x8 rects scattered on a coarse grid: pass 1 cannot fuse any
  // (gaps >> 2, union ratios >> 1.5), so the cap-fold must fold 20 -> 4
  // by repeatedly merging the closest pair. The expected result is the
  // pre-M85 algorithm's output, pinned byte-for-byte.
  const rects = [];
  for (let i = 0; i < 20; i += 1) {
    rects.push(rect((i % 5) * 100 + 8, Math.floor(i / 5) * 100 + 8, 8, 8));
  }
  const out = coalesceDirtyRects(rects, { width: W, height: H });
  assert.ok(out.length <= 4, 'cap-fold bounds output to maxRects');
  // The greedy fold merges closest pairs first: horizontally adjacent
  // same-row glyphs (92px clean gap, extra area 768) beat any vertical
  // pair, so each row band collapses into one wide rect. Pinned exactly
  // (content, order-insensitive) so the inline-area rewrite cannot drift.
  assert.deepEqual(
    out.slice().sort((a, b) => (a.x - b.x) || (a.y - b.y)),
    [
      { x: 8, y: 8, w: 408, h: 8, width: 408, height: 8 },
      { x: 8, y: 108, w: 408, h: 8, width: 408, height: 8 },
      { x: 8, y: 208, w: 408, h: 8, width: 408, height: 8 },
      { x: 8, y: 308, w: 408, h: 8, width: 408, height: 8 },
    ],
  );
  // Every input rect is covered exactly once-ish (union coverage).
  for (const r of rects) assertCovers(out, r);
});

test('M85 blit word path: identical-reblit, zero-first-touch and differing ink keep M1332 outcomes', () => {
  // r8 compact rows, width 13 (rowBytes 13 -> 3 words + 1 tail byte).
  const page = createGlyphPageAllocator({ width: 64, height: 64, format: 'r8' });
  const ink = new Uint8Array(13 * 3).fill(7);
  ink[13 * 3 - 1] = 200; // last tail byte of last row
  ink[0] = 0; // a zero byte inside an inked word
  page.blit({ x: 4, y: 4, width: 13, height: 3, data: ink });
  const afterFirst = page.getStats();
  assert.equal(afterFirst.blits, 1, 'first inked blit counted');
  assert.equal(afterFirst.blitBytes, 13 * 3);
  assert.ok(page.getDirtyRects().length >= 1, 'first inked blit dirtied');
  page.consumeDirtyRects();

  // Byte-identical re-blit over ink: uncounted, undirtied (M1332).
  page.blit({ x: 4, y: 4, width: 13, height: 3, data: ink });
  assert.equal(page.getStats().blits, afterFirst.blits, 'identical re-blit uncounted');
  assert.equal(page.getStats().blitBytes, afterFirst.blitBytes, 'identical re-blit adds no bytes');
  assert.deepEqual(page.getDirtyRects(), [], 'identical re-blit does not dirty');

  // One differing byte (tail byte): counted and dirtied, pixels exact.
  const changed = ink.slice();
  changed[changed.length - 1] = 201;
  page.blit({ x: 4, y: 4, width: 13, height: 3, data: changed });
  assert.equal(page.getStats().blits, afterFirst.blits + 1, 'differing blit counted');
  assert.ok(page.getDirtyRects().length >= 1, 'differing blit dirtied');
  assert.equal(page.getPixels()[(4 + 2) * 64 + (4 + 12)], 201, 'tail byte landed');
  page.consumeDirtyRects();

  // Zero source onto a zero destination: first-touch still counted
  // (M1332 keeps this counted even though bytes are identical-zeros).
  page.blit({ x: 40, y: 40, width: 5, height: 2, data: new Uint8Array(10) });
  assert.equal(page.getStats().blits, afterFirst.blits + 2, 'zero first-touch counted');
  assert.ok(page.getDirtyRects().length >= 1, 'zero first-touch dirtied');
  page.consumeDirtyRects();

  // rgba page: rows are 4-aligned; odd pixel widths exercise tails.
  const rgba = createGlyphPageAllocator({ width: 64, height: 64, format: 'rgba' });
  const rgbaInk = new Uint8Array(5 * 2 * 4).fill(9);
  rgba.blit({ x: 4, y: 4, width: 5, height: 2, data: rgbaInk });
  rgba.consumeDirtyRects();
  rgba.blit({ x: 4, y: 4, width: 5, height: 2, data: rgbaInk });
  assert.equal(rgba.getStats().blits, 1, 'rgba identical re-blit uncounted');
  assert.deepEqual(rgba.getDirtyRects(), [], 'rgba identical re-blit undirtied');

  // Unaligned src views (byteOffset 1/2): word path must fall back
  // bytewise and still classify exactly.
  for (const off of [1, 2]) {
    const p = createGlyphPageAllocator({ width: 64, height: 64, format: 'r8' });
    const backing = new Uint8Array(64 * 64 + off).fill(0);
    const view = backing.subarray(off, off + 32 * 4);
    view.fill(55);
    p.blit({ x: 3, y: 3, width: 32, height: 4, data: view });
    p.consumeDirtyRects();
    p.blit({ x: 3, y: 3, width: 32, height: 4, data: view });
    assert.equal(p.getStats().blits, 1, `offset ${off}: identical unaligned re-blit uncounted`);
    assert.deepEqual(p.getDirtyRects(), [], `offset ${off}: identical unaligned re-blit undirtied`);
    const view2 = backing.subarray(off, off + 32 * 4).slice();
    view2[7] = 56;
    p.blit({ x: 3, y: 3, width: 32, height: 4, data: view2 });
    assert.equal(p.getStats().blits, 2, `offset ${off}: differing unaligned blit counted`);
    assert.equal(p.getPixels()[3 * 64 + (3 + 7)], 56, `offset ${off}: differing byte landed`);
  }
});

test('M85 tall glyph diff collapses to one sub-rect with pixel-exact backing', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const W = 64;
  const H = 64;
  const data = new Uint8Array(W * H).fill(0);
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data });
  const handle = tm.getTextureHandle(texId);
  const subs0 = handle.subUploads.length;

  // A tall narrow ink column: every row run has the identical span, so
  // the diff collapses rows 5..20 into a single 3x16 rect.
  for (let y = 5; y <= 20; y += 1) {
    for (let x = 10; x <= 12; x += 1) data[y * W + x] = 77;
  }
  // Plus a second column further right on the same rows.
  for (let y = 5; y <= 20; y += 1) data[y * W + 40] = 88;

  tm.updateSubTexture(texId, { x: 0, y: 0, width: W, height: H, data });
  const subs = handle.subUploads.slice(subs0);
  const cols = subs.filter((s) => s.x === 10 && s.width === 3);
  assert.equal(cols.length, 1, 'identical-span rows collapse to one rect');
  assert.equal(cols[0].y, 5);
  assert.equal(cols[0].height, 16, 'collapsed rect spans all 16 rows');
  // Backing is pixel-exact everywhere.
  assert.deepEqual(handle.backing, data, 'GPU backing matches incoming page exactly');
  const stats = tm.getAtlasDirtyStats();
  assert.equal(stats.fullPageCoalescedUploads, 1, 'diff took the coalesced path');
  assert.ok(stats.fullPageCoalescedSubRects <= 2, 'sub-rect count stays bounded');
  tm.destroyAll();
});

test('M85 full-width sub-rect shadow copy stays pixel-exact (partial path unchanged)', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const W = 32;
  const H = 16;
  const data = new Uint8Array(W * H).fill(3);
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data });
  const handle = tm.getTextureHandle(texId);

  // Full-width band update through updateSubTexture exercises the
  // uploadSubRectNow shadow fast copy.
  const band = new Uint8Array(W * 4).fill(9);
  tm.updateSubTexture(texId, { x: 0, y: 4, width: W, height: 4, data: band });
  for (let y = 4; y < 8; y += 1) {
    for (let x = 0; x < W; x += 1) {
      assert.equal(handle.backing[y * W + x], 9, `band pixel (${x},${y}) landed`);
    }
  }
  assert.equal(handle.backing[0], 3, 'rows above band untouched');
  assert.equal(handle.backing[15 * W + 31], 3, 'rows below band untouched');

  // Partial-width update still lands exactly.
  const patch = new Uint8Array(3 * 2).fill(200);
  tm.updateSubTexture(texId, { x: 5, y: 10, width: 3, height: 2, data: patch });
  assert.equal(handle.backing[10 * W + 5], 200);
  assert.equal(handle.backing[10 * W + 7], 200);
  assert.equal(handle.backing[10 * W + 8], 3, 'pixel right of patch untouched');
  tm.destroyAll();
});
