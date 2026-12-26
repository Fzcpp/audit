import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';
import { createGlyphPageAllocator as exportedFromIndex } from '../../src/air-texture/index.mjs';

function rectsOverlap(a, aw, ah, b, bw, bh) {
  return a.x < b.x + bw && b.x < a.x + aw && a.y < b.y + bh && b.y < a.y + ah;
}

test('exposes createGlyphPageAllocator via index.mjs and returns {x, y} with non-overlapping slots', () => {
  assert.equal(exportedFromIndex, createGlyphPageAllocator);
  const page = createGlyphPageAllocator({ width: 32, height: 32, format: 'r8' });
  const sizes = [
    [7, 5], [4, 9], [12, 3], [6, 6], [8, 8], [3, 11], [5, 4], [10, 7], [4, 4], [9, 2],
  ];
  const placed = [];
  for (const [w, h] of sizes) {
    const pos = page.alloc({ width: w, height: h });
    assert.ok(pos !== null, `expected room for ${w}x${h}`);
    assert.ok(Number.isInteger(pos.x) && Number.isInteger(pos.y));
    assert.ok(pos.x >= 1 && pos.y >= 1);
    assert.ok(pos.x + w <= 31 && pos.y + h <= 31, 'keeps 1px outer border');
    for (const other of placed) {
      assert.equal(rectsOverlap(pos, w, h, other.pos, other.w, other.h), false, 'slots never overlap');
      const expandedOverlap = rectsOverlap(
        { x: pos.x - 1, y: pos.y - 1 },
        w + 2,
        h + 2,
        other.pos,
        other.w,
        other.h,
      );
      assert.equal(expandedOverlap, false, 'slots separated by at least 1px gap');
    }
    placed.push({ pos, w, h });
  }
});

test('alloc returns null when the page is full or glyph exceeds page dimensions without corrupting cursor', () => {
  const page = createGlyphPageAllocator({ width: 4, height: 4, format: 'r8' });
  assert.deepEqual(page.alloc({ width: 3, height: 2 }), null, 'glyph larger than inner 2x2 area returns null');
  assert.deepEqual(page.alloc({ width: 2, height: 2 }), { x: 1, y: 1 });
  assert.deepEqual(page.alloc({ width: 1, height: 1 }), null, 'full page returns null');
  assert.deepEqual(page.alloc({ width: 4, height: 4 }), null);

  const larger = createGlyphPageAllocator({ width: 16, height: 16, format: 'r8' });
  assert.ok(larger.alloc({ width: 6, height: 6 }) !== null);
  assert.deepEqual(larger.alloc({ width: 20, height: 2 }), null, 'oversize glyph returns null');

  assert.throws(() => page.alloc({ width: 0, height: 2 }), /width/);
  assert.throws(() => page.alloc({ width: 2, height: -1 }), /height/);
});

test('r8 blit writes 1 byte per pixel at exact offsets and leaves surrounding pixels untouched', () => {
  const page = createGlyphPageAllocator({ width: 8, height: 8, format: 'r8' });
  const pos = page.alloc({ width: 3, height: 2 });
  assert.deepEqual(pos, { x: 1, y: 1 });

  page.blit({
    x: pos.x,
    y: pos.y,
    width: 3,
    height: 2,
    data: new Uint8Array([1, 2, 3, 4, 5, 6]),
  });

  const pixels = page.getPixels();
  assert.equal(pixels.length, 64);
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      const expected = y === 1 && x >= 1 && x <= 3
        ? x
        : (y === 2 && x >= 1 && x <= 3 ? x + 3 : 0);
      assert.equal(pixels[y * 8 + x], expected, `pixel (${x},${y})`);
    }
  }
});

test('r8 blit respects srcWidth row stride (padded source rows) and writes compact rows into atlas', () => {
  const page = createGlyphPageAllocator({ width: 10, height: 10, format: 'r8' });
  // Source has 2 pixels of glyph per row plus 3 padding bytes per row (srcWidth = 5).
  const src = new Uint8Array([
    11, 12, 99, 99, 99,
    21, 22, 99, 99, 99,
    31, 32, 99, 99, 99,
  ]);
  page.blit({ x: 4, y: 2, width: 2, height: 3, srcWidth: 5, data: src });

  const pixels = page.getPixels();
  assert.deepEqual([pixels[2 * 10 + 4], pixels[2 * 10 + 5]], [11, 12]);
  assert.deepEqual([pixels[3 * 10 + 4], pixels[3 * 10 + 5]], [21, 22]);
  assert.deepEqual([pixels[4 * 10 + 4], pixels[4 * 10 + 5]], [31, 32]);
  // Stride padding bytes 99 never leak into adjacent atlas columns.
  assert.equal(pixels[2 * 10 + 6], 0);
  assert.equal(pixels[3 * 10 + 6], 0);
});

test('rgba blit uses 4-byte channels and srcWidth stride without cross-channel bleed', () => {
  const page = createGlyphPageAllocator({ width: 6, height: 6, format: 'rgba' });
  const src = new Uint8Array([
    10, 11, 12, 13, 20, 21, 22, 23, 99, 99, 99, 99,
    30, 31, 32, 33, 40, 41, 42, 43, 99, 99, 99, 99,
  ]);
  page.blit({ x: 1, y: 2, width: 2, height: 2, srcWidth: 3, data: src });

  const pixels = page.getPixels();
  assert.equal(pixels.length, 6 * 6 * 4);
  const at = (x, y) => Array.from(pixels.subarray((y * 6 + x) * 4, (y * 6 + x) * 4 + 4));
  assert.deepEqual(at(1, 2), [10, 11, 12, 13]);
  assert.deepEqual(at(2, 2), [20, 21, 22, 23]);
  assert.deepEqual(at(1, 3), [30, 31, 32, 33]);
  assert.deepEqual(at(2, 3), [40, 41, 42, 43]);
  assert.deepEqual(at(3, 2), [0, 0, 0, 0]);
});

test('blit throws on destination out-of-bounds and never partially writes pixels', () => {
  const page = createGlyphPageAllocator({ width: 8, height: 8, format: 'r8' });
  page.blit({ x: 0, y: 0, width: 8, height: 8, data: new Uint8Array(64).fill(5) });

  assert.throws(() => page.blit({ x: 6, y: 0, width: 3, height: 1, data: new Uint8Array(3).fill(9) }), /out of page bounds/);
  assert.throws(() => page.blit({ x: 0, y: 6, width: 1, height: 3, data: new Uint8Array(3).fill(9) }), /out of page bounds/);
  assert.throws(() => page.blit({ x: 8, y: 0, width: 1, height: 1, data: new Uint8Array(1) }), /out of page bounds/);
  assert.throws(() => page.blit({ x: -1, y: 0, width: 1, height: 1, data: new Uint8Array(1) }), /x/);

  assert.ok(page.getPixels().every((v) => v === 5), 'failed blit must not modify existing pixels');
});

test('blit throws when srcWidth stride or data length is insufficient', () => {
  const page = createGlyphPageAllocator({ width: 16, height: 16, format: 'rgba' });
  assert.throws(
    () => page.blit({ x: 0, y: 0, width: 4, height: 2, srcWidth: 3, data: new Uint8Array(24) }),
    /srcWidth/,
  );
  assert.throws(
    () => page.blit({ x: 0, y: 0, width: 2, height: 3, srcWidth: 4, data: new Uint8Array((3 - 1) * 16 + 8 - 1) }),
    /byteLength/,
  );
  assert.throws(
    () => page.blit({ x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(15) }),
    /byteLength/,
  );
});

test('clear zeroes pixel buffer and resets allocation cursor', () => {
  const page = createGlyphPageAllocator({ width: 8, height: 8, format: 'rgba' });
  const first = page.alloc({ width: 3, height: 3 });
  page.blit({ x: first.x, y: first.y, width: 3, height: 3, data: new Uint8Array(36).fill(200) });
  assert.ok(page.getPixels().some((v) => v === 200));

  page.clear();
  assert.ok(page.getPixels().every((v) => v === 0));
  assert.deepEqual(page.alloc({ width: 3, height: 3 }), first);
});

test('invalid page format or dimensions throw at construction', () => {
  assert.throws(() => createGlyphPageAllocator({ width: 0, height: 8 }), /width/);
  assert.throws(() => createGlyphPageAllocator({ width: 8, height: 0 }), /height/);
  assert.throws(() => createGlyphPageAllocator({ width: 8, height: 8, format: 'rgb' }), /format/);
});
