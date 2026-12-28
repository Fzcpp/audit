// M1332: glyph-page rect/UV invariants (pure Node, no Chrome).
// Covers: every alloc() rect fits within the padded page bounds and stays
// in [0,1] UV under the consumer convention (FLIP_Y=false edge UVs,
// u0 = x/pageW, v0 = y/pageH, u1 = (x+w)/pageW, v1 = (y+h)/pageH with
// v0 < v1 — same normalization as glyph-atlas formatLocation); a glyph
// that would straddle the right/bottom edge wraps to the next shelf row
// whole or is rejected with null (+ counter), never split and never
// moving the shelf cursor; dirty rects and blit counters grow only when
// a blit actually changes page bytes; clear()/reset() zero the buffer,
// the cursor, every counter and the failure record, leaving exactly one
// full-page dirty rect.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';

// Deterministic LCG so the fuzz packing test is reproducible.
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return (s & 0x7fffffff) / 0x80000000;
  };
}

function assertRectFits(page, rect, w, h, label) {
  const st = page.getStats();
  assert.ok(rect.x >= st.padding, `${label}: x inside left border`);
  assert.ok(rect.y >= st.padding, `${label}: y inside top border`);
  assert.ok(rect.x + w <= st.width - st.padding, `${label}: right edge inside border`);
  assert.ok(rect.y + h <= st.height - st.padding, `${label}: bottom edge inside border`);
  const uv = page.uvRect({ x: rect.x, y: rect.y, width: w, height: h });
  assert.ok(uv.u0 >= 0 && uv.v0 >= 0 && uv.u1 <= 1 && uv.v1 <= 1, `${label}: UV inside [0,1]`);
  assert.ok(uv.u1 > uv.u0 && uv.v1 > uv.v0, `${label}: FLIP_Y=false top-origin v0 < v1`);
  assert.equal(uv.u0, rect.x / st.width);
  assert.equal(uv.v0, rect.y / st.height);
  assert.equal(uv.u1, (rect.x + w) / st.width);
  assert.equal(uv.v1, (rect.y + h) / st.height);
  // Consumer round-trip (glyph-atlas preset import): pixel rect recovered
  // exactly from the normalized UVs.
  assert.equal(Math.round(uv.u0 * st.width), rect.x);
  assert.equal(Math.round(uv.v0 * st.height), rect.y);
  assert.equal(Math.round(uv.u1 * st.width), rect.x + w);
  assert.equal(Math.round(uv.v1 * st.height), rect.y + h);
  return uv;
}

test('M1332 every allocated rect fits the padded page and its UV stays in [0,1]', () => {
  for (const opts of [
    { width: 64, height: 64, format: 'r8' },
    { width: 64, height: 32, format: 'r8' },
    { width: 32, height: 48, format: 'rgba', padding: 2, gap: 3 },
    { width: 16, height: 16, format: 'r8', padding: 0, gap: 0 },
    { width: 100, height: 30, format: 'r8', padding: 4, gap: 2 },
  ]) {
    const page = createGlyphPageAllocator(opts);
    const st = page.getStats();
    const rnd = makeRng(42);
    const placed = [];
    for (let i = 0; i < 300; i += 1) {
      const w = 1 + Math.floor(rnd() * 20);
      const h = 1 + Math.floor(rnd() * 20);
      const pos = page.alloc({ width: w, height: h });
      if (pos === null) continue;
      assertRectFits(page, pos, w, h, `${opts.width}x${opts.height} glyph ${i}`);
      for (const other of placed) {
        const separated =
          pos.x + w + st.gap <= other.x ||
          other.x + other.w + st.gap <= pos.x ||
          pos.y + h + st.gap <= other.y ||
          other.y + other.h + st.gap <= pos.y;
        assert.ok(separated, 'placed glyphs keep the >= gap separation (never overlap/touch)');
      }
      placed.push({ x: pos.x, y: pos.y, w, h });
    }
    assert.ok(placed.length > 0, 'fuzz placed at least one glyph');
  }
});

test('M1332 a glyph that would straddle the right edge wraps whole to the next shelf row', () => {
  const page = createGlyphPageAllocator({ width: 32, height: 16, format: 'r8' });
  const first = page.alloc({ width: 20, height: 6 }); // x=1, penX=22
  assert.deepEqual(first, { x: 1, y: 1 });
  // 22 + 10 = 32 > maxX(31): straddles the right border, so it must wrap
  // intact to the next row (y = 1 + 6 + gap 1 = 8), never split/clipped.
  const wrapped = page.alloc({ width: 10, height: 6 });
  assert.deepEqual(wrapped, { x: 1, y: 8 }, 'straddling glyph moved whole to the next row');
  assertRectFits(page, wrapped, 10, 6, 'wrapped glyph');
  const st = page.getStats();
  assert.equal(st.failedAllocs, 0, 'a successful wrap is not a failure');
  // The unwrapped remainder of row 1 stays clean for the next placement.
  const third = page.alloc({ width: 4, height: 4 });
  assert.ok(third !== null, 'row below still has room');
  assertRectFits(page, third, 4, 4, 'post-wrap glyph');
});

test('M1332 a glyph that fits nowhere is rejected (null + counter), cursor and buffer untouched', () => {
  const page = createGlyphPageAllocator({ width: 32, height: 16, format: 'r8' });
  const first = page.alloc({ width: 20, height: 6 }); // penX=22, penY=1, rowH=6
  page.blit({ x: first.x, y: first.y, width: 20, height: 6, data: new Uint8Array(120).fill(0xAB) });
  // 12 wide wraps to y=8, but 8 + 9 = 17 > maxY(15): no shelf fits -> reject.
  let result;
  assert.doesNotThrow(() => { result = page.alloc({ width: 12, height: 9 }); });
  assert.equal(result, null, 'straddling-and-too-tall glyph rejected, not split');
  let st = page.getStats();
  assert.equal(st.failedAllocs, 1);
  assert.equal(st.fullAllocs, 1, 'fits an empty page but not this one: full, not oversized');
  assert.equal(st.oversizedAllocs, 0);
  assert.equal(st.lastFailureReason, 'full');
  assert.deepEqual(st.lastFailureSize, { width: 12, height: 9 });
  assert.equal(st.penX, 22, 'failed alloc never moves the shelf pen');
  assert.equal(st.penY, 1);
  assert.equal(st.allocated, 1);
  // Packed neighbor bytes intact (no partial overwrite).
  for (let i = first.y * 32 + first.x; i < first.y * 32 + first.x + 20; i += 1) {
    assert.equal(page.getPixels()[i], 0xAB, 'neighbor glyph bytes intact');
  }
  // A smaller glyph that fits the CURRENT row still lands there (the
  // failed wrap was rolled back, not half-applied).
  const smaller = page.alloc({ width: 5, height: 5 });
  assert.deepEqual(smaller, { x: 22, y: 1 }, 'smaller glyph takes the unmoved cursor slot');
  st = page.getStats();
  assert.equal(st.lastFailureReason, null, 'success clears the sticky failure');
  assert.equal(st.lastFailureSize, null);
  assert.equal(st.failedAllocs, 1, 'counters stay cumulative');
});

test('M1332 usable-size boundary: exact fit places, +1px is oversized-rejected without cursor drift', () => {
  const exact = createGlyphPageAllocator({ width: 16, height: 16, format: 'r8' });
  assert.deepEqual(exact.alloc({ width: 14, height: 14 }), { x: 1, y: 1 }, 'exact usable size fits');

  for (const [w, h] of [[15, 1], [1, 15], [99, 2], [2, 99]]) {
    const page = createGlyphPageAllocator({ width: 16, height: 16, format: 'r8' });
    assert.equal(page.alloc({ width: w, height: h }), null, `${w}x${h} exceeds usable 14x14`);
    const st = page.getStats();
    assert.equal(st.lastFailureReason, 'oversized', `${w}x${h} can never fit even an empty page`);
    assert.deepEqual(st.lastFailureSize, { width: w, height: h });
    assert.equal(st.penX, 1, 'cursor unmoved after oversized rejection');
    assert.equal(st.penY, 1);
    assert.deepEqual(page.alloc({ width: 2, height: 2 }), { x: 1, y: 1 }, 'next alloc uses the pristine cursor');
  }

  // Padding shrinks the usable area: padding 3 on 16px leaves 10x10.
  const padded = createGlyphPageAllocator({ width: 16, height: 16, format: 'r8', padding: 3 });
  assert.equal(padded.alloc({ width: 11, height: 1 }), null);
  assert.equal(padded.getStats().lastFailureReason, 'oversized');
  assert.deepEqual(padded.alloc({ width: 10, height: 10 }), { x: 3, y: 3 });
});

test('M1332 uvRect mirrors the glyph-atlas consumer convention and rejects out-of-page rects', () => {
  const page = createGlyphPageAllocator({ width: 128, height: 32, format: 'r8' });
  const pos = page.alloc({ width: 16, height: 8 });
  const uv = page.uvRect({ ...pos, width: 16, height: 8 });
  // Same formulas as glyph-atlas.mjs formatLocation: u by width, v by height.
  assert.equal(uv.u0, pos.x / 128);
  assert.equal(uv.v0, pos.y / 32);
  assert.equal(uv.u1, (pos.x + 16) / 128);
  assert.equal(uv.v1, (pos.y + 8) / 32);
  assert.ok(uv.v0 < uv.v1, 'top-origin: v grows downward from CPU row 0');

  // Wrapped-row glyph: v normalized by page height, round-trips exactly.
  const p2 = createGlyphPageAllocator({ width: 64, height: 32, format: 'r8' });
  p2.alloc({ width: 62, height: 10 });
  const b = p2.alloc({ width: 10, height: 10 });
  assert.deepEqual(b, { x: 1, y: 12 });
  const uvB = p2.uvRect({ ...b, width: 10, height: 10 });
  assert.equal(Math.round(uvB.u0 * 64), 1);
  assert.equal(Math.round(uvB.v0 * 32), 12);
  assert.equal(Math.round(uvB.u1 * 64), 11);
  assert.equal(Math.round(uvB.v1 * 32), 22);

  // Rects crossing any page edge throw instead of emitting UVs outside [0,1].
  assert.throws(() => page.uvRect({ x: 120, y: 0, width: 16, height: 4 }), /out of page bounds/);
  assert.throws(() => page.uvRect({ x: 0, y: 28, width: 4, height: 8 }), /out of page bounds/);
  assert.throws(() => page.uvRect({ x: 127, y: 0, width: 2, height: 1 }), /out of page bounds/);
  assert.throws(() => page.uvRect({ x: 0, y: 0, width: 0, height: 4 }), /width/);
  assert.throws(() => page.uvRect({ x: -1, y: 0, width: 4, height: 4 }), /x/);
});

test('M1332 dirty/blit accounting grows only when a blit changes page bytes', () => {
  const page = createGlyphPageAllocator({ width: 16, height: 16, format: 'r8' });
  const a = page.alloc({ width: 4, height: 4 });
  assert.equal(page.consumeDirtyRects().length, 0, 'alloc alone dirties nothing');

  const rect = { x: a.x, y: a.y, width: 4, height: 4 };
  page.blit({ ...rect, data: new Uint8Array(16).fill(9) });
  assert.equal(page.consumeDirtyRects().length, 1, 'first ink blit dirties its rect');
  let st = page.getStats();
  assert.equal(st.blits, 1);
  assert.equal(st.blitBytes, 16);

  // Byte-identical re-blit: no new glyph lands, so no count, no dirty.
  page.blit({ ...rect, data: new Uint8Array(16).fill(9) });
  assert.equal(page.consumeDirtyRects().length, 0, 'identical re-blit stays clean');
  st = page.getStats();
  assert.equal(st.blits, 1, 'identical re-blit does not count');
  assert.equal(st.blitBytes, 16);

  // A zero-filled first-touch blit onto a clean region keeps the normal
  // counted path (existing m692 accounting contract): it counts + dirties.
  page.blit({ x: 10, y: 10, width: 2, height: 2, data: new Uint8Array(4) });
  assert.equal(page.consumeDirtyRects().length, 1, 'first-touch zero blit dirties its rect');
  st = page.getStats();
  assert.equal(st.blits, 2, 'first-touch zero blit counts');
  assert.equal(st.blitBytes, 20);

  // One differing byte re-arms the normal counted dirty path.
  const changed = new Uint8Array(16).fill(9);
  changed[5] = 10; // compact row 1, col 1
  page.blit({ ...rect, data: changed });
  assert.equal(page.consumeDirtyRects().length, 1, 'changed re-blit dirties again');
  st = page.getStats();
  assert.equal(st.blits, 3);
  assert.equal(st.blitBytes, 36);
  assert.equal(page.getPixels()[(a.y + 1) * 16 + (a.x + 1)], 10, 'the changed byte landed');

  // rgba: identical bytes across all channels also stay clean.
  const rgba = createGlyphPageAllocator({ width: 16, height: 16, format: 'rgba' });
  const pos = rgba.alloc({ width: 4, height: 4 });
  const data = new Uint8Array(64).fill(7);
  rgba.blit({ x: pos.x, y: pos.y, width: 4, height: 4, data });
  rgba.consumeDirtyRects();
  rgba.blit({ x: pos.x, y: pos.y, width: 4, height: 4, data: new Uint8Array(data) });
  assert.equal(rgba.consumeDirtyRects().length, 0, 'rgba identical re-blit stays clean');
  assert.equal(rgba.getStats().blits, 1);
  assert.equal(rgba.getStats().blitBytes, 64);

  // Strided source: identical compact rows stay clean; a stride-padding
  // byte difference alone (never written to the page) stays clean too.
  const strided = createGlyphPageAllocator({ width: 16, height: 16, format: 'r8' });
  const sPos = strided.alloc({ width: 2, height: 2 });
  const srcA = new Uint8Array([5, 6, 0xEE, 0xEE, 7, 8, 0xEE, 0xEE]);
  strided.blit({ x: sPos.x, y: sPos.y, width: 2, height: 2, srcWidth: 4, data: srcA });
  strided.consumeDirtyRects();
  const srcB = new Uint8Array([5, 6, 0x11, 0x11, 7, 8, 0x11, 0x11]);
  strided.blit({ x: sPos.x, y: sPos.y, width: 2, height: 2, srcWidth: 4, data: srcB });
  assert.equal(strided.consumeDirtyRects().length, 0, 'stride-padding-only difference stays clean');
  assert.equal(strided.getStats().blits, 1);
});

test('M1332 failed blits never count, never dirty, and never partially write', () => {
  const page = createGlyphPageAllocator({ width: 16, height: 16, format: 'r8' });
  const a = page.alloc({ width: 4, height: 4 });
  page.blit({ x: a.x, y: a.y, width: 4, height: 4, data: new Uint8Array(16).fill(5) });
  page.consumeDirtyRects();

  assert.throws(() => page.blit({ x: 13, y: 0, width: 4, height: 1, data: new Uint8Array(4).fill(9) }), /out of page bounds/);
  assert.throws(() => page.blit({ x: a.x, y: a.y, width: 4, height: 4, data: new Uint8Array(15) }), /byteLength/);
  assert.throws(() => page.blit({ x: a.x, y: a.y, width: 4, height: 2, srcWidth: 3, data: new Uint8Array(24) }), /srcWidth/);

  const st = page.getStats();
  assert.equal(st.blits, 1, 'throwing blits never increment');
  assert.equal(st.blitBytes, 16);
  assert.equal(page.consumeDirtyRects().length, 0, 'failed blits dirty nothing');
  assert.equal(page.getPixels()[13], 0, 'no partial write at the rejected destination');
  assert.equal(page.getPixels()[a.y * 16 + a.x], 5, 'existing ink intact');
});

test('M1332 clear/reset zero the buffer, cursor, counters and failure record; one full dirty', () => {
  for (const resetter of ['clear', 'reset']) {
    const page = createGlyphPageAllocator({ width: 16, height: 16, format: 'rgba' });
    const a = page.alloc({ width: 4, height: 4 });
    page.blit({ x: a.x, y: a.y, width: 4, height: 4, data: new Uint8Array(64).fill(200) });
    page.alloc({ width: 99, height: 2 }); // oversized failure on record
    page.alloc({ width: 4, height: 4 }); // sticky failure cleared by success

    page[resetter]();

    assert.ok(page.getPixels().every((v) => v === 0), `${resetter} zeroes the pixel buffer`);
    const st = page.getStats();
    assert.equal(st.allocated, 0);
    assert.equal(st.allocatedPixels, 0);
    assert.equal(st.occupancy, 0);
    assert.equal(st.failedAllocs, 0);
    assert.equal(st.oversizedAllocs, 0);
    assert.equal(st.fullAllocs, 0);
    assert.equal(st.skippedAllocs, 0);
    assert.equal(st.lastFailureReason, null);
    assert.equal(st.lastFailureSize, null);
    assert.equal(st.blits, 0);
    assert.equal(st.blitBytes, 0);
    assert.equal(st.penX, st.padding, 'cursor back to the padding border');
    assert.equal(st.penY, st.padding);
    assert.equal(st.rowHeight, 0);

    // Exactly one full-page dirty rect, drained by the first consume.
    assert.deepEqual(page.getDirtyRects(), [{ x: 0, y: 0, w: 16, h: 16, width: 16, height: 16 }]);
    assert.equal(page.consumeDirtyRects().length, 1);
    assert.equal(page.consumeDirtyRects().length, 0, 'second consume is empty (lookups cleared)');

    // Pristine cursor: the same first glyph lands at the same origin.
    assert.deepEqual(page.alloc({ width: 4, height: 4 }), a);
  }
});

test('M1332 getStats hands out a copy of the failure record (caller mutation cannot rewrite it)', () => {
  const page = createGlyphPageAllocator({ width: 8, height: 8, format: 'r8' });
  page.alloc({ width: 99, height: 2 });
  const snapshot = page.getStats();
  assert.deepEqual(snapshot.lastFailureSize, { width: 99, height: 2 });
  snapshot.lastFailureSize.width = 12345;
  snapshot.lastFailureSize.height = 54321;
  assert.deepEqual(
    page.getStats().lastFailureSize,
    { width: 99, height: 2 },
    'mutating a stats snapshot leaves the allocator record intact',
  );
});
