// M187: glyph page structure unification parity/regression.
//
// Two glyph page structures previously coexisted: air-font/glyph-atlas.mjs
// (multi-page shelf packing) and air-texture/glyph-page.mjs (single-page CPU
// allocator/blitter). Both now delegate shelf allocation, pixel blitting, UV
// rects, dirty-rect tracking and page format normalization to the canonical
// createGlyphPageSurface in atlas-dirty.mjs. These tests pin:
//   1. single-owner wiring + shared format table;
//   2. shelf placement parity (same rects / wrap / overflow / cursor) between
//      the glyph-page allocator and glyph-atlas pages;
//   3. pixel blit + UV parity and unchanged glyph advance placement;
//   4. canonical page contract + uploader tracking parity (glyph-atlas pages
//      expose the same dirty-rect contract as glyph-page allocators).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  GLYPH_PAGE_FORMAT_CHANNELS,
  createGlyphPageSurface,
  glyphPageBytesPerPixel,
  normalizeGlyphPageFormat,
} from '../../src/air-texture/atlas-dirty.mjs';
import {
  createGlyphPageAllocator,
  createGlyphPageSurface as surfaceFromGlyphPage,
  glyphPageBytesPerPixel as bppFromGlyphPage,
  normalizeGlyphPageFormat as normalizeFromGlyphPage,
} from '../../src/air-texture/glyph-page.mjs';
import {
  ATLAS_FORMAT_BYTES_PER_PIXEL,
  createGlyphAtlas,
  emitGlyphQuads,
} from '../../src/air-font/glyph-atlas.mjs';
import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createMockGL as createBaseMockGL } from './helpers.mjs';

function createMockGL() {
  const gl = createBaseMockGL();
  gl.TEXTURE_BINDING_2D = 0x8069;
  gl.UNPACK_ROW_LENGTH = 0x0cf2;
  gl.UNPACK_IMAGE_HEIGHT = 0x806e;
  gl.UNPACK_COLORSPACE_CONVERSION_WEBGL = 0x9243;
  gl.BROWSER_DEFAULT_WEBGL = 0x9244;
  gl.PIXEL_UNPACK_BUFFER = 0x88ec;
  gl.PIXEL_UNPACK_BUFFER_BINDING = 0x88ef;
  gl.pixelStore.set(gl.UNPACK_ROW_LENGTH, 0);
  gl.pixelStore.set(gl.UNPACK_IMAGE_HEIGHT, 0);
  gl.pixelStore.set(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
  const enabledCaps = new Set();
  let pboBinding = null;
  const baseGetParameter = gl.getParameter;
  gl.getParameter = function getParameter(pname) {
    const base = baseGetParameter.call(this, pname);
    if (pname === gl.TEXTURE_BINDING_2D) return gl.boundByUnit.get(gl.activeUnit) || null;
    if (pname === gl.PIXEL_UNPACK_BUFFER_BINDING) return pboBinding;
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return base;
  };
  gl.isEnabled = function isEnabled(cap) {
    gl.calls.push({ method: 'isEnabled', args: [cap], activeUnit: gl.activeUnit });
    return enabledCaps.has(cap);
  };
  gl.enable = function enable(cap) {
    gl.calls.push({ method: 'enable', args: [cap], activeUnit: gl.activeUnit });
    enabledCaps.add(cap);
  };
  gl.disable = function disable(cap) {
    gl.calls.push({ method: 'disable', args: [cap], activeUnit: gl.activeUnit });
    enabledCaps.delete(cap);
  };
  gl.bindBuffer = function bindBuffer(target, buffer) {
    gl.calls.push({ method: 'bindBuffer', args: [target, buffer], activeUnit: gl.activeUnit });
    if (target === gl.PIXEL_UNPACK_BUFFER) pboBinding = buffer;
  };
  return gl;
}

const here = dirname(fileURLToPath(import.meta.url));
const auditRoot = join(here, '..', '..');
const readSource = (rel) => readFileSync(join(auditRoot, rel), 'utf8').replace(/\r\n?/g, '\n');

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test('M187 canonical page surface is owned by atlas-dirty.mjs and re-exported by glyph-page.mjs', () => {
  assert.equal(surfaceFromGlyphPage, createGlyphPageSurface, 'glyph-page re-exports the canonical factory');
  assert.equal(normalizeFromGlyphPage, normalizeGlyphPageFormat, 'glyph-page re-exports canonical format normalization');
  assert.equal(bppFromGlyphPage, glyphPageBytesPerPixel, 'glyph-page re-exports canonical bytes-per-pixel');
  assert.deepEqual({ ...GLYPH_PAGE_FORMAT_CHANNELS }, { r8: 1, alpha: 1, rgba: 4, rgba8: 4 });
  assert.deepEqual({ ...ATLAS_FORMAT_BYTES_PER_PIXEL }, { r8: 1, alpha: 1, rgba8: 4, rgba: 4 });

  assert.equal(normalizeGlyphPageFormat(undefined), 'r8');
  assert.equal(normalizeGlyphPageFormat(null), 'r8');
  assert.equal(normalizeGlyphPageFormat('RGBA'), 'rgba8');
  assert.equal(normalizeGlyphPageFormat('rgba'), 'rgba8');
  assert.equal(normalizeGlyphPageFormat('alpha'), 'r8');
  assert.equal(normalizeGlyphPageFormat('r8'), 'r8');
  assert.equal(normalizeGlyphPageFormat(''), null);
  assert.throws(
    () => normalizeGlyphPageFormat(Symbol('fmt')),
    (err) => err.code === 'ATLAS_DIRTY_FORMAT_INVALID',
  );
  assert.equal(glyphPageBytesPerPixel('r8'), 1);
  assert.equal(glyphPageBytesPerPixel('alpha'), 1);
  assert.equal(glyphPageBytesPerPixel('rgba'), 4);
  assert.equal(glyphPageBytesPerPixel('rgba8'), 4);
  assert.equal(glyphPageBytesPerPixel('unknown-format'), 1);

  // Single-owner static guard: glyph-atlas must build pages on the canonical
  // surface (no private shelf allocator / blitter) and glyph-page must wrap it.
  const atlasSource = readSource('src/air-font/glyph-atlas.mjs');
  const pageSource = readSource('src/air-texture/glyph-page.mjs');
  assert.ok(atlasSource.includes("from '../air-texture/atlas-dirty.mjs'"), 'glyph-atlas imports the canonical surface module');
  assert.ok(atlasSource.includes('createGlyphPageSurface({'), 'glyph-atlas builds pages on the canonical surface');
  assert.equal(/function\s+tryPlaceOnPage\b/.test(atlasSource), false, 'duplicate shelf allocator stays removed');
  assert.equal(/function\s+writeSubRect\b/.test(atlasSource), false, 'duplicate page blitter stays removed');
  assert.ok(pageSource.includes("from './atlas-dirty.mjs'"), 'glyph-page builds on the canonical surface module');
  assert.ok(pageSource.includes('createGlyphPageSurface({'), 'glyph-page allocator wraps the canonical surface');
  assert.equal(/function\s+writeSubRect\b/.test(pageSource), false, 'glyph-page has no private blitter');
});

test('M187 allocator and glyph-atlas page shelf placement agree for the same sequence (wrap, exact fit, overflow, cursor)', () => {
  const W = 64;
  const H = 48;
  const padding = 2;
  const page = createGlyphPageAllocator({ width: W, height: H, format: 'r8', padding, gap: padding });
  const atlas = createGlyphAtlas({ maxWidth: W, maxHeight: H, padding, format: 'r8', maxPages: 1, overflowPolicy: 'fail' });
  const rng = makeRng(0x187);
  const sizes = [
    [8, 10], [20, 24], [30, 8], [12, 14], [5, 30], [24, 12], [16, 18],
    [60, 44], [62, 44], [4, 4], [1, 1], [60, 1], [1, 44],
  ];
  for (let i = 0; i < 120; i += 1) {
    sizes.push([1 + Math.floor(rng() * 34), 1 + Math.floor(rng() * 26)]);
  }
  let placed = 0;
  let failed = 0;
  for (let i = 0; i < sizes.length; i += 1) {
    const [w, h] = sizes[i];
    const allocated = page.alloc({ width: w, height: h });
    const added = atlas.addGlyph({ key: `g${i}`, width: w, height: h });
    assert.equal(Boolean(added), allocated !== null, `step ${i} (${w}x${h}) placement outcome parity`);
    if (allocated !== null) {
      placed += 1;
      assert.equal(added.x, allocated.x, `step ${i}: x parity`);
      assert.equal(added.y, allocated.y, `step ${i}: y parity`);
      const atlasPage = atlas.getPages()[0];
      const stats = page.getStats();
      assert.equal(atlasPage.shelf.cursorX, stats.penX, `step ${i}: shelf cursorX parity`);
      assert.equal(atlasPage.shelf.cursorY, stats.penY, `step ${i}: shelf cursorY parity`);
      assert.equal(atlasPage.shelf.shelfHeight, stats.rowHeight, `step ${i}: rowHeight parity`);
      assert.equal(atlasPage.glyphCount, placed, `step ${i}: glyphCount parity`);
    } else {
      failed += 1;
      assert.ok(
        atlas.lastError && (atlas.lastError.code === 'max-pages' || atlas.lastError.code === 'glyph-too-large'),
        `step ${i}: atlas failure carries a structured code`,
      );
      assert.equal(page.getStats().allocated, placed, `step ${i}: failed alloc leaves accounting untouched`);
      assert.equal(atlas.size, placed, `step ${i}: failed addGlyph records no glyph`);
    }
  }
  assert.ok(placed > 0, 'fixture placed glyphs');
  assert.ok(failed > 0, 'fixture exercised overflow/oversize failures');
  assert.equal(page.getStats().failedAllocs, failed, 'allocator failure counter matches failed atlas inserts');
});

test('M187 allocator blit and glyph-atlas addGlyph data copy write identical page bytes and UVs', () => {
  const W = 32;
  const H = 32;
  const padding = 1;
  const w = 7;
  const h = 5;
  const page = createGlyphPageAllocator({ width: W, height: H, format: 'r8', padding, gap: padding });
  const atlas = createGlyphAtlas({ maxWidth: W, maxHeight: H, padding, format: 'r8', maxPages: 1 });
  const ink = new Uint8Array(w * h);
  for (let i = 0; i < ink.length; i += 1) ink[i] = (i * 37 + 11) & 0xff;

  const pos = page.alloc({ width: w, height: h });
  page.blit({ x: pos.x, y: pos.y, width: w, height: h, data: ink });
  const info = atlas.addGlyph({
    key: 'A',
    codePoint: 65,
    width: w,
    height: h,
    data: ink,
    bearingX: 1,
    baselineY: h - 2,
    advancePx: w + 3,
  });
  assert.ok(pos && info);
  assert.equal(info.x, pos.x);
  assert.equal(info.y, pos.y);
  assert.deepEqual(Array.from(atlas.getPages()[0].data), Array.from(page.getPixels()), 'canonical blit writes identical page bytes');
  const uv = page.uvRect({ x: pos.x, y: pos.y, width: w, height: h });
  assert.equal(info.u0, uv.u0);
  assert.equal(info.v0, uv.v0);
  assert.equal(info.u1, uv.u1);
  assert.equal(info.v1, uv.v1);
  assert.equal(info.u0, pos.x / W);
  assert.equal(info.v1, (pos.y + h) / H);

  // Advance placement semantics unchanged through the canonical surface.
  assert.equal(info.advancePx, w + 3);
  assert.equal(info.penOffsetX, 1);
  assert.equal(info.baselineY, h - 2);
  const quads = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ codePoint: 65, key: 'A', x: 4, advancePx: w + 3 }] }],
    atlas,
    originX: 10,
    originY: 6,
  });
  assert.equal(quads.length, 1);
  assert.equal(quads[0].x, 10 + 4 + 1, 'quad left = pen + penOffsetX (bearingX)');
  assert.equal(quads[0].y, 6 + 20 - (h - 2), 'quad top = baselineScreenY - baselineY');
  assert.equal(quads[0].w, w);
  assert.equal(quads[0].h, h);
  assert.equal(quads[0].pageIndex, 0);

  // Format alias parity: glyph-page 'rgba' and glyph-atlas 'rgba8' both use
  // 4 channels and identical page bytes.
  const rgbaInk = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgbaInk.length; i += 1) rgbaInk[i] = (i * 13 + 5) & 0xff;
  const rgbaPage = createGlyphPageAllocator({ width: W, height: H, format: 'rgba', padding, gap: padding });
  const rgbaAtlas = createGlyphAtlas({ maxWidth: W, maxHeight: H, padding, format: 'rgba8', maxPages: 1 });
  const rgbaPos = rgbaPage.alloc({ width: w, height: h });
  rgbaPage.blit({ x: rgbaPos.x, y: rgbaPos.y, width: w, height: h, data: rgbaInk });
  const rgbaInfo = rgbaAtlas.addGlyph({ key: 'R', width: w, height: h, data: rgbaInk });
  assert.equal(rgbaInfo.u0, rgbaPage.uvRect({ x: rgbaPos.x, y: rgbaPos.y, width: w, height: h }).u0);
  assert.deepEqual(Array.from(rgbaAtlas.getPages()[0].data), Array.from(rgbaPage.getPixels()));
  assert.equal(rgbaPage.getStats().channels, 4);
  assert.equal(rgbaAtlas.getPages()[0].format, 'rgba8');
});

test('M187 glyph-atlas pages expose the canonical page contract and dirty-rect tracking', () => {
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 2, format: 'r8', maxPages: 1, overflowPolicy: 'evict-lru' });
  const a = atlas.addGlyph({ key: 'a', codePoint: 97, width: 10, height: 10, data: new Uint8Array(100).fill(7) });
  assert.ok(a);
  const page = atlas.getPages()[0];
  assert.equal(page.getPixels(), page.data, 'getPixels() returns the page pixel buffer');
  assert.equal(typeof page.consumeDirtyRects, 'function');
  assert.equal(typeof page.getDirtyRects, 'function');
  assert.deepEqual(
    Object.keys(page).sort(),
    ['data', 'format', 'glyphCount', 'height', 'pageIndex', 'placements', 'preset', 'shelf', 'source', 'width'].sort(),
    'canonical hooks stay non-enumerable (page enumerable shape unchanged)',
  );
  const dirtyAfterA = page.getDirtyRects();
  assert.ok(dirtyAfterA.length >= 1, 'raw pixel copy marks a dirty rect');
  assert.ok(
    dirtyAfterA.some((r) => a.x >= r.x && a.y >= r.y && a.x + a.width <= r.x + r.w && a.y + a.height <= r.y + r.h),
    'dirty rect covers the glyph cell',
  );
  assert.equal(page.consumeDirtyRects().length, dirtyAfterA.length, 'consume returns the pending dirty rects');
  assert.deepEqual(page.getDirtyRects(), [], 'dirty set drained after consume');

  // Cached re-add of an existing key writes nothing and dirties nothing.
  const again = atlas.addGlyph({ key: 'a', codePoint: 97, width: 10, height: 10, data: new Uint8Array(100).fill(99) });
  assert.equal(again.x, a.x);
  assert.equal(again.y, a.y);
  assert.deepEqual(page.getDirtyRects(), [], 'cache hit leaves the dirty set empty');
  assert.equal(page.data[(a.y + 1) * 32 + (a.x + 1)], 7, 'cache hit keeps the original pixels');

  // Fill the single 2x2-cell page, then force evict-lru: clearDynamicPage
  // zeroes pixels, replaces the shelf object (identity change stays visible)
  // and reports one full-page dirty rect.
  atlas.addGlyph({ key: 'b', codePoint: 98, width: 10, height: 10, data: new Uint8Array(100).fill(11) });
  atlas.addGlyph({ key: 'c', codePoint: 99, width: 10, height: 10, data: new Uint8Array(100).fill(12) });
  atlas.addGlyph({ key: 'd', codePoint: 100, width: 10, height: 10, data: new Uint8Array(100).fill(13) });
  assert.equal(page.glyphCount, 4);
  page.consumeDirtyRects();
  const shelfBefore = page.shelf;
  const evictor = atlas.addGlyph({ key: 'e', codePoint: 101, width: 10, height: 10, data: new Uint8Array(100).fill(14) });
  assert.ok(evictor);
  assert.equal(evictor.pageIndex, 0);
  assert.equal(atlas.getGlyph('a'), null, 'eviction invalidates old keys');
  assert.equal(page.shelf === shelfBefore, false, 'eviction replaces the shelf object');
  assert.equal(page.glyphCount, 1);
  assert.deepEqual(page.getDirtyRects(), [{ x: 0, y: 0, w: 32, h: 32, width: 32, height: 32 }], 'eviction reports one full-page dirty rect');
  assert.equal(page.consumeDirtyRects().length, 1);
  assert.equal(page.data[(evictor.y + 1) * 32 + (evictor.x + 1)], 14, 'new glyph ink written after eviction');
  assert.equal(page.data[14 * 32 + 14], 0, 'old glyph cells zeroed by the canonical reset');
});

test('M187 loadPresetPage shelfState feeds the canonical surface shelf as before', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, format: 'r8', maxPages: 2 });
  const result = atlas.loadPresetPage({
    width: 32,
    height: 32,
    shelfState: { cursorX: 5, cursorY: 6, shelfHeight: 7 },
    glyphs: [{ key: 'p', x: 3, y: 3, width: 8, height: 8 }],
  });
  assert.ok(result);
  assert.deepEqual({ ...result.page.shelf }, { cursorX: 5, cursorY: 6, shelfHeight: 7 });
  assert.equal(result.page.getPixels(), result.page.data);
});

test('M187 uploader tracks glyph-atlas pages and glyph-page allocators through the same canonical dirty-rect contract', () => {
  // glyph-atlas: raw calls captured BEFORE uploader wrapping are picked up via
  // the page dirty rects (parity with the pre-captured glyph-page blit path).
  const gl = createMockGL();
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 2, format: 'r8', maxPages: 1 });
  const rawAddGlyph = atlas.addGlyph;
  const uploader = createGlyphAtlasUploader({ atlas, gl });
  uploader.sync();
  const first = rawAddGlyph({ key: 'raw1', codePoint: 114, width: 8, height: 8, data: new Uint8Array(64).fill(66) });
  assert.ok(first);
  const firstSync = uploader.sync();
  assert.ok(firstSync.textureUploads >= 1, 'pre-captured glyph-atlas addGlyph is uploaded via canonical dirty rects');
  const page = atlas.getPages()[0];
  const handle = uploader.getTexture(0);
  assert.ok(handle && handle.backing);
  assert.deepEqual(
    Array.from(handle.backing.subarray(0, 32 * 32)),
    Array.from(page.data.subarray(0, 32 * 32)),
    'GPU page mirrors CPU page for glyph-atlas (initial create)',
  );

  // Second pre-captured raw add on the existing page: only the dirty sub-rect
  // path runs (syncExistingEntry -> consume page dirty rects -> upload).
  const second = rawAddGlyph({ key: 'raw2', codePoint: 115, width: 8, height: 8, data: new Uint8Array(64).fill(77) });
  assert.ok(second);
  assert.equal(second.pageIndex, 0);
  const secondSync = uploader.sync();
  assert.ok(secondSync.textureUploads >= 1, 'pre-captured glyph-atlas addGlyph on an existing page uploads');
  assert.deepEqual(
    Array.from(uploader.getTexture(0).backing.subarray(0, 32 * 32)),
    Array.from(page.data.subarray(0, 32 * 32)),
    'GPU page mirrors CPU page after the dirty-rect upload',
  );
  assert.equal(uploader.sync().textureUploads, 0, 'idle glyph-atlas page issues zero uploads');

  // wrapped path still works and stays clean on idle frames
  const wrapped = atlas.addGlyph({ key: 'raw3', codePoint: 116, width: 8, height: 8, data: new Uint8Array(64).fill(88) });
  assert.ok(wrapped);
  assert.ok(uploader.sync().textureUploads >= 1, 'wrapped glyph-atlas addGlyph still uploads');
  assert.equal(uploader.sync().textureUploads, 0, 'wrapped glyph-atlas addGlyph idle is clean');
  uploader.destroyAll();

  // glyph-page allocator: same page contract (blit -> dirty rects -> upload)
  // and identical final backing shape.
  const gl2 = createMockGL();
  const allocPage = createGlyphPageAllocator({ width: 32, height: 32, format: 'r8', padding: 2, gap: 2 });
  const uploader2 = createGlyphAtlasUploader({ page: allocPage, gl: gl2 });
  uploader2.sync();
  const pos = allocPage.alloc({ width: 8, height: 8 });
  allocPage.blit({ x: pos.x, y: pos.y, width: 8, height: 8, data: new Uint8Array(64).fill(66) });
  assert.ok(uploader2.sync().textureUploads >= 1, 'glyph-page blit uploads via the same dirty-rect contract');
  assert.deepEqual(
    Array.from(uploader2.getTexture(0).backing.subarray(0, 32 * 32)),
    Array.from(allocPage.getPixels()),
    'GPU page mirrors CPU page for glyph-page allocator',
  );
  assert.equal(uploader2.sync().textureUploads, 0, 'idle glyph-page allocator issues zero uploads');
  uploader2.destroyAll();
});
