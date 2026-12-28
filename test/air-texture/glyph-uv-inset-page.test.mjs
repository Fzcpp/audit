// M1036: glyph atlas page UV gutters / bleeding prevention.
// Pure Node, no Chrome. Covers glyph-page.mjs slot packing + UV emission:
// adjacent packed glyphs keep a >= 1px gutter (also when padding/gap are
// passed as 0), first/last (edge) glyphs keep a >= 1px page border, uvRect()
// normalizes by the correct per-axis page size with u1 > u0 / v1 > v0
// (FLIP_Y=false top-origin convention), and a CPU bilinear emulation at
// fractional sample positions never pulls a neighboring glyph's texel
// because the texel just outside every UV rect is zero gutter.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGlyphPageAllocator,
} from '../../src/air-texture/glyph-page.mjs';

// Bilinear sample of a 1-channel (r8) page buffer at normalized (u, v),
// clamp-to-edge. Texel centers sit at (i + 0.5) / size, matching GL.
function bilinearR8(pixels, pageW, pageH, u, v) {
  const fx = Math.min(pageW - 1, Math.max(0, u * pageW - 0.5));
  const fy = Math.min(pageH - 1, Math.max(0, v * pageH - 0.5));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(pageW - 1, x0 + 1);
  const y1 = Math.min(pageH - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const at = (x, y) => pixels[y * pageW + x];
  return (at(x0, y0) * (1 - tx) + at(x1, y0) * tx) * (1 - ty)
    + (at(x0, y1) * (1 - tx) + at(x1, y1) * tx) * ty;
}

test('M1036 adjacent packed glyphs: slot advance is width + gap, UV gap >= 1px', () => {
  const page = createGlyphPageAllocator({ width: 64, height: 32, format: 'r8' });
  const a = page.alloc({ width: 10, height: 8 });
  const b = page.alloc({ width: 10, height: 8 });
  const c = page.alloc({ width: 10, height: 8 });
  assert.deepEqual(a, { x: 1, y: 1 });
  // Advance step = glyphWidth + gap (gap defaults to padding = 1).
  assert.equal(b.x - a.x, 10 + 1);
  assert.equal(c.x - b.x, 10 + 1);
  assert.equal(b.y, a.y);

  const uvA = page.uvRect({ ...a, width: 10, height: 8 });
  const uvB = page.uvRect({ ...b, width: 10, height: 8 });
  // Bitmap-only rects: u1 = (x + w) / pageW, never the padded outer rect.
  assert.equal(uvA.u0, 1 / 64);
  assert.equal(uvA.u1, 11 / 64);
  // Gap between the two bitmap UV rects is exactly 1 texel (>= 1px gutter).
  assert.equal(uvB.u0 - uvA.u1, 1 / 64);
  assert.ok(uvB.u0 - uvA.u1 >= 1 / 64);
  // v axis normalized by page HEIGHT (not swapped with width).
  assert.equal(uvA.v0, 1 / 32);
  assert.equal(uvA.v1, 9 / 32);
});

test('M1036 explicit padding/gap of 2 widen the gutter to 2px on every side', () => {
  const page = createGlyphPageAllocator({ width: 64, height: 32, format: 'r8', padding: 2, gap: 2 });
  const a = page.alloc({ width: 10, height: 8 });
  const b = page.alloc({ width: 10, height: 8 });
  assert.deepEqual(a, { x: 2, y: 2 }, 'first bitmap starts at the padding border');
  assert.equal(b.x - (a.x + 10), 2, '2px gutter between bitmaps');
  const uvA = page.uvRect({ ...a, width: 10, height: 8 });
  const uvB = page.uvRect({ ...b, width: 10, height: 8 });
  assert.equal(uvB.u0 - uvA.u1, 2 / 64);
});

test('M1036 padding:0 / gap:0 are clamped to a >= 1px bleeding guard (never flush)', () => {
  const page = createGlyphPageAllocator({ width: 32, height: 16, format: 'r8', padding: 0, gap: 0 });
  const stats = page.getStats();
  assert.equal(stats.padding, 1, 'effective padding reports the clamp');
  assert.equal(stats.gap, 1, 'effective gap reports the clamp');
  const a = page.alloc({ width: 5, height: 4 });
  const b = page.alloc({ width: 5, height: 4 });
  assert.deepEqual(a, { x: 1, y: 1 }, 'no flush-to-edge placement at padding 0');
  assert.equal(b.x - (a.x + 5), 1, 'no flush-adjacent slots at gap 0');
  // Row wrap also keeps the gutter vertically.
  const page2 = createGlyphPageAllocator({ width: 16, height: 32, format: 'r8', padding: 0, gap: 0 });
  const r1 = page2.alloc({ width: 14, height: 5 });
  const r2 = page2.alloc({ width: 14, height: 5 });
  assert.equal(r2.y - (r1.y + 5), 1, '1px row gutter after wrap');
});

test('M1036 edge glyphs keep a >= 1px page border on all four sides', () => {
  const page = createGlyphPageAllocator({ width: 24, height: 20, format: 'r8' });
  // Largest bitmap that fits the usable area: border 1px left/top/right/bottom.
  const fit = page.alloc({ width: 22, height: 18 });
  assert.deepEqual(fit, { x: 1, y: 1 });
  assert.equal(fit.x + 22, 23, '1px right border (pageW - 1)');
  assert.equal(fit.y + 18, 19, '1px bottom border (pageH - 1)');
  const uv = page.uvRect({ ...fit, width: 22, height: 18 });
  assert.ok(uv.u0 > 0 && uv.v0 > 0, 'UV rect never touches the page edge (no wrap)');
  assert.ok(uv.u1 < 1 && uv.v1 < 1);
  assert.deepEqual(page.alloc({ width: 1, height: 1 }), null, 'page is full, next glyph fails clean');
});

test('M1036 uvRect normalization: width for u, height for v, never swapped, u1>u0 v1>v0', () => {
  // Non-square page discriminates a width/height swap.
  const page = createGlyphPageAllocator({ width: 128, height: 32, format: 'r8' });
  const pos = page.alloc({ width: 16, height: 8 });
  const uv = page.uvRect({ ...pos, width: 16, height: 8 });
  assert.equal(uv.u0, pos.x / 128);
  assert.equal(uv.u1, (pos.x + 16) / 128);
  assert.equal(uv.v0, pos.y / 32);
  assert.equal(uv.v1, (pos.y + 8) / 32);
  assert.ok(uv.u1 > uv.u0 && uv.v1 > uv.v0, 'FLIP_Y=false top-origin: v0 < v1');
  assert.equal(uv.u1 - uv.u0, 16 / 128);
  assert.equal(uv.v1 - uv.v0, 8 / 32);
  assert.equal(uv.pageWidth, 128);
  assert.equal(uv.pageHeight, 32);
});

test('M1036 uvRect rejects out-of-bounds rects instead of emitting wrapped UVs', () => {
  const page = createGlyphPageAllocator({ width: 16, height: 16, format: 'r8' });
  assert.throws(() => page.uvRect({ x: 12, y: 0, width: 8, height: 4 }), /out of page bounds/);
  assert.throws(() => page.uvRect({ x: 0, y: 14, width: 4, height: 4 }), /out of page bounds/);
  assert.throws(() => page.uvRect({ x: 0, y: 0, width: 0, height: 4 }), /width/);
});

test('M1036 fractional sampling bleeds only into zero gutter, never neighbor ink', () => {
  const page = createGlyphPageAllocator({ width: 32, height: 16, format: 'r8' });
  const a = page.alloc({ width: 6, height: 6 }); // x=1..
  const b = page.alloc({ width: 6, height: 6 }); // x=8.. (1px gutter at x=7)
  // Glyph A fully opaque white (255), glyph B fully colored (128): any
  // neighbor bleed across the gutter is measurable.
  page.blit({ x: a.x, y: a.y, width: 6, height: 6, data: new Uint8Array(36).fill(255) });
  page.blit({ x: b.x, y: b.y, width: 6, height: 6, data: new Uint8Array(36).fill(128) });
  const pixels = page.getPixels();
  const uvA = page.uvRect({ ...a, width: 6, height: 6 });
  const uvB = page.uvRect({ ...b, width: 6, height: 6 });

  // Sample A along its right edge at many fractional offsets (scaled HUD
  // text, subpixel pen positions): value must stay within A's own ink and
  // the ZERO gutter — never reach B's 128.
  for (let i = 0; i <= 20; i += 1) {
    const frac = i / 20 - 0.5; // -0.5 .. +0.5 texel outside the right edge
    const u = uvA.u1 + frac / 32;
    const v = (uvA.v0 + uvA.v1) / 2;
    const s = bilinearR8(pixels, 32, 16, u, v);
    assert.ok(s >= 0 && s <= 255, `edge sample in range (${s})`);
    assert.ok(s < 128 + 255 || frac < 0.5, 'trivial bound');
    if (frac >= 0) {
      // Outside A's rect the only texels are gutter (0) then B's left edge;
      // at <= +0.5 texel the footprint is A-edge + gutter only, so the
      // sample decays 255 -> ~127 and can never contain B's 128 ink
      // blended ABOVE that decay... assert the pure gutter decay:
      assert.ok(s <= 255 * (1 - frac) + 1, `gutter decay at frac ${frac}: ${s}`);
    }
  }
  // Just inside B's left edge mirrors the same gutter-only decay toward 128.
  for (let i = 0; i <= 10; i += 1) {
    const frac = i / 10 - 0.5;
    const u = uvB.u0 + frac / 32;
    const s = bilinearR8(pixels, 32, 16, u, (uvB.v0 + uvB.v1) / 2);
    assert.ok(s >= 0 && s <= 128 + 1, `B left-edge sample bounded by B ink + gutter: ${s}`);
  }
  // The gutter column itself is zero and separates the two bitmaps.
  const gutterX = a.x + 6;
  for (let y = a.y; y < a.y + 6; y += 1) {
    assert.equal(pixels[y * 32 + gutterX], 0, 'gutter texel is zero');
  }
});

test('M1036 multi-page UV normalization: each page rect uses its own dimensions', () => {
  // Two pages of different sizes (preset pages can differ); uvRect is
  // per-page state, so normalization stays correct per page.
  const p1 = createGlyphPageAllocator({ width: 64, height: 64, format: 'r8' });
  const p2 = createGlyphPageAllocator({ width: 32, height: 128, format: 'r8' });
  const a = p1.alloc({ width: 8, height: 8 });
  const b = p2.alloc({ width: 8, height: 8 });
  const uvA = p1.uvRect({ ...a, width: 8, height: 8 });
  const uvB = p2.uvRect({ ...b, width: 8, height: 8 });
  assert.equal(uvA.u1 - uvA.u0, 8 / 64);
  assert.equal(uvA.v1 - uvA.v0, 8 / 64);
  assert.equal(uvB.u1 - uvB.u0, 8 / 32, 'page2 u normalized by its own width');
  assert.equal(uvB.v1 - uvB.v0, 8 / 128, 'page2 v normalized by its own height');
});

test('M1036 blit destination is the alloc origin verbatim (no slot+pad shift)', () => {
  const page = createGlyphPageAllocator({ width: 32, height: 16, format: 'r8', padding: 3, gap: 2 });
  const a = page.alloc({ width: 4, height: 4 });
  assert.deepEqual(a, { x: 3, y: 3 });
  page.blit({ x: a.x, y: a.y, width: 4, height: 4, data: new Uint8Array(16).fill(77) });
  const pixels = page.getPixels();
  assert.equal(pixels[3 * 32 + 3], 77, 'bitmap lands exactly at the alloc origin');
  assert.equal(pixels[3 * 32 + 2], 0, 'left padding column untouched');
  assert.equal(pixels[3 * 32 + 7], 0, 'right gutter untouched');
  const uv = page.uvRect({ ...a, width: 4, height: 4 });
  assert.equal(uv.u0, 3 / 32, 'UV rect starts at the same origin blit wrote to');
});
