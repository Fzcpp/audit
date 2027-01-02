// M53 R2: texture/atlas hot-path round 2 — correctness pins for the
// three optimizations (all preserving M4/M23 contracts):
//  1. texture-manager: byte-identical full-page updateSubTexture skips the
//     per-pixel diff AND the redundant whole-page texSubImage2D, while
//     keeping legacy uploads/bytes accounting and the fallback counter.
//     A single differing byte must still take the coalesced path and land.
//  2. glyph-page: getDirtyRects() coalesced snapshot is cached across
//     idle-probe calls (uploader probes every frame while pending) and
//     invalidated on blit/consume/clear; returned rects stay mutation-
//     isolated clones.
//  3. atlas-texture-uploader: sameBytesInRect word-at-a-time dedupe keeps
//     exact upload/no-upload outcomes across alignments, odd widths and
//     rgba8 (bpp=4) rects (observable through duplicate-rect dedupe).

import test from 'node:test';
import assert from 'node:assert/strict';

import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';
import { createMockGL as createBaseMockGL, GL } from './helpers.mjs';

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

test('M53 identical full-page re-upload with skipIdenticalFullUpload issues zero extra texSubImage2D but keeps legacy accounting', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const W = 64;
  const H = 64;
  const data = new Uint8Array(W * H).fill(9);
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data });
  const handle = tm.getTextureHandle(texId);
  const subsAfterCreate = handle.subUploads.length;
  const uploadsAfterCreate = tm.getStats().uploads;
  const bytesAfterCreate = tm.getStats().uploadBytes;
  const fallbackAfterCreate = tm.getAtlasDirtyStats().fullPageUploadsFallback;

  for (let k = 0; k < 3; k += 1) {
    const ret = tm.updateSubTexture(texId, { x: 0, y: 0, width: W, height: H, data, skipIdenticalFullUpload: true });
    assert.equal(ret, W * H, 'identical re-upload returns the full byteLength');
  }
  assert.equal(handle.subUploads.length, subsAfterCreate, 'zero extra texSubImage2D for byte-identical pages');
  assert.equal(tm.getStats().uploads, uploadsAfterCreate + 3, 'legacy uploads accounting preserved');
  assert.equal(tm.getStats().uploadBytes, bytesAfterCreate + 3 * W * H, 'legacy upload-bytes accounting preserved');
  assert.equal(
    tm.getAtlasDirtyStats().fullPageUploadsFallback,
    fallbackAfterCreate + 3,
    'identical pages still count as the fallback branch (as before)',
  );
  assert.equal(tm.getAtlasDirtyStats().fullPageCoalescedUploads, 0, 'identical pages never coalesce');
  assert.deepEqual(handle.backing, data, 'GPU backing unchanged and exact');
  tm.destroyAll();
});

test('M53 one differing byte still coalesces and lands; odd sizes and rgba8 stay exact', () => {
  const cases = [
    { W: 64, H: 64, format: 'r8', mut: 3 * 64 + 5 },
    { W: 63, H: 17, format: 'r8', mut: 63 * 17 - 1 },
    { W: 31, H: 7, format: 'rgba8', mut: 0 },
    { W: 32, H: 32, format: 'rgba8', mut: 32 * 32 * 4 - 1 },
  ];
  for (const { W, H, format, mut } of cases) {
    const bpp = format === 'rgba8' ? 4 : 1;
    const gl = createMockGL();
    const tm = createTextureManager({ gl });
    const data = new Uint8Array(W * H * bpp).fill(11);
    const texId = tm.createTexture({ width: W, height: H, format, data });
    const handle = tm.getTextureHandle(texId);
    const subs0 = handle.subUploads.length;

    tm.updateSubTexture(texId, { x: 0, y: 0, width: W, height: H, data, skipIdenticalFullUpload: true });
    assert.equal(handle.subUploads.length, subs0, `${format} ${W}x${H}: identical page uploads nothing`);

    data[mut] = 250;
    tm.updateSubTexture(texId, { x: 0, y: 0, width: W, height: H, data, skipIdenticalFullUpload: true });
    assert.ok(handle.subUploads.length > subs0, `${format} ${W}x${H}: differing page uploads`);
    assert.equal(handle.backing[mut], 250, `${format} ${W}x${H}: mutated byte landed at ${mut}`);
    assert.equal(tm.getAtlasDirtyStats().fullPageCoalescedUploads, 1, `${format} ${W}x${H}: single-byte diff coalesced`);
    tm.destroyAll();
  }
});

test('M53 glyph-page getDirtyRects cache: probe-stable, mutation-isolated, invalidated on blit/consume/clear', () => {
  const page = createGlyphPageAllocator({ width: 256, height: 256, format: 'r8' });
  const data16 = new Uint8Array(16 * 16).fill(3);
  const placed = [];
  for (let i = 0; i < 5; i += 1) {
    const a = page.alloc({ width: 16, height: 16 });
    page.blit({ x: a.x, y: a.y, width: 16, height: 16, data: data16 });
    placed.push(a);
  }

  const first = page.getDirtyRects();
  assert.ok(first.length >= 1, 'pending rects reported');
  const firstJson = JSON.stringify(first);
  // Idle-probe stability: repeated reads return equal (but cloned) rects.
  for (let k = 0; k < 3; k += 1) {
    assert.equal(JSON.stringify(page.getDirtyRects()), firstJson, 'repeated probe is stable');
  }
  // Mutation isolation: caller mutation never corrupts the cache.
  first[0].x = 99999;
  first.push({ x: 1, y: 1, w: 1, h: 1, width: 1, height: 1 });
  assert.equal(JSON.stringify(page.getDirtyRects()), firstJson, 'snapshot mutation does not corrupt the cache');

  // Invalidation on new blit: a far-away blit must appear in the next read.
  const far = page.alloc({ width: 16, height: 16 });
  page.blit({ x: far.x, y: far.y, width: 16, height: 16, data: data16 });
  const after = page.getDirtyRects();
  assert.notEqual(JSON.stringify(after), firstJson, 'new blit invalidates the cached snapshot');
  const covers = (rects, x, y) => Math.min(...rects.map((r) => Math.abs(r.x - x) + Math.abs(r.y - y))) < 4;
  // The far blit is edge-adjacent to the previous row band, so coalescing
  // extends the single rect to cover it (coverage, not a separate rect).
  assert.ok(
    after.some((r) => far.x >= r.x && far.y >= r.y && far.x + 16 <= r.x + r.w && far.y + 16 <= r.y + r.h),
    'new blit covered after invalidation',
  );

  // Consume clears; subsequent reads are empty and a fresh blit re-populates.
  const consumed = page.consumeDirtyRects();
  assert.equal(JSON.stringify(consumed), JSON.stringify(after), 'consume returns the same coalesced rects');
  assert.deepEqual(page.getDirtyRects(), [], 'consume clears pending rects');
  const again = page.alloc({ width: 8, height: 8 });
  page.blit({ x: again.x, y: again.y, width: 8, height: 8, data: new Uint8Array(64).fill(200) });
  assert.ok(page.getDirtyRects().length >= 1, 'post-consume blit repopulates dirty rects');

  // Clear reports the full-page dirty rect exactly as before.
  page.clear();
  assert.deepEqual(page.getDirtyRects(), [{ x: 0, y: 0, w: 256, h: 256, width: 256, height: 256 }]);
  assert.deepEqual(page.consumeDirtyRects(), [{ x: 0, y: 0, w: 256, h: 256, width: 256, height: 256 }]);
  assert.deepEqual(page.getDirtyRects(), []);
});

test('M53 uploader word-wise dedupe: unchanged rects upload nothing across alignments and rgba8', () => {
  const mkPage = (format, W, H, fill) => ({
    width: W,
    height: H,
    format,
    pageIndex: 0,
    data: new Uint8Array(W * H * (format === 'rgba8' ? 4 : 1)).fill(fill),
  });

  // r8, several rect origins/widths (word-aligned, odd-width tails).
  {
    const gl = createMockGL();
    const tm = createTextureManager({ gl });
    const page = mkPage('r8', 128, 128, 5);
    const up = createGlyphAtlasUploader({ page, textureManager: tm });
    up.flush();
    const handle = up.getTexture(0);
    const rects = [
      { x: 0, y: 0, w: 16, h: 16 },
      { x: 1, y: 3, w: 13, h: 9 },
      { x: 5, y: 40, w: 7, h: 21 },
      { x: 100, y: 100, w: 28, h: 28 },
    ];
    for (const r of rects) {
      up.markDirty(0, r);
      assert.equal(up.flush().textureUploads, 0, `unchanged r8 rect ${JSON.stringify(r)} dedupes`);
    }
    assert.equal(up.getStats().pendingDirtyPages, 0, 'no pending bookkeeping after dedupe');
    // Real change inside one rect still uploads exactly that change.
    page.data[(40 + 4) * 128 + (5 + 3)] = 77;
    up.markDirty(0, rects[2]);
    assert.equal(up.flush().textureUploads, 1, 'changed r8 rect uploads');
    assert.equal(handle.backing[(40 + 4) * 128 + (5 + 3)], 77);
    up.destroyAll();
  }

  // rgba8 (bpp=4): word path with x offsets not multiplying to byte
  // alignment quirks must stay exact in both directions.
  {
    const gl = createMockGL();
    const tm = createTextureManager({ gl });
    const page = mkPage('rgba8', 64, 64, 6);
    const up = createGlyphAtlasUploader({ page, textureManager: tm });
    up.flush();
    const handle = up.getTexture(0);
    up.markDirty(0, { x: 3, y: 2, w: 11, h: 5 });
    assert.equal(up.flush().textureUploads, 0, 'unchanged rgba8 rect dedupes');
    // Mutate only the last byte of the rect's last row.
    const idx = ((2 + 4) * 64 + (3 + 10)) * 4 + 3;
    page.data[idx] = 99;
    up.markDirty(0, { x: 3, y: 2, w: 11, h: 5 });
    assert.equal(up.flush().textureUploads, 1, 'changed rgba8 rect uploads');
    assert.equal(handle.backing[idx], 99);
    up.destroyAll();
  }

  // Allocator-backed page: idle probe path (getDirtyRects cache) plus a
  // real blit flush through the draw hook, pixel-exact end state.
  {
    const gl = createMockGL();
    gl.drawArrays = function drawArrays(...args) {
      gl.calls.push({ method: 'drawArrays', args, activeUnit: gl.activeUnit });
    };
    const page = createGlyphPageAllocator({ width: 64, height: 64, format: 'r8', padding: 1 });
    const up = createGlyphAtlasUploader({ page, gl });
    page.blit({ x: 1, y: 1, width: 8, height: 8, data: new Uint8Array(64).fill(41) });
    assert.equal(up.sync().textureUploads, 1, 'initial allocator page uploaded');
    gl.resetCalls();
    up.sync();
    up.flush();
    gl.drawArrays(GL.TRIANGLES, 0, 3);
    const idleSubs = gl.calls.filter((c) => c.method === 'texSubImage2D').length;
    assert.equal(idleSubs, 0, 'idle allocator-backed probe uploads nothing');
    page.blit({ x: 20, y: 20, width: 4, height: 4, data: new Uint8Array(16).fill(123) });
    gl.drawArrays(GL.TRIANGLES, 0, 3);
    assert.ok(gl.calls.filter((c) => c.method === 'texSubImage2D').length > idleSubs, 'new blit flushes on draw');
    assert.equal(up.getTexture(0).backing[20 * 64 + 20], 123);
    assert.equal(up.getTexture(0).backing[1 * 64 + 1], 41);
    up.destroyAll();
  }
});

test('M53 uploader dedupe is alignment-safe for unaligned subarray page data (byteOffset 1/2)', () => {
  for (const off of [1, 2]) {
    const W = 128;
    const H = 128;
    const gl = createMockGL();
    const tm = createTextureManager({ gl });
    const backingBuf = new Uint8Array(W * H + off).fill(5);
    const page = {
      width: W,
      height: H,
      format: 'r8',
      pageIndex: 0,
      data: backingBuf.subarray(off, off + W * H),
    };
    assert.equal(page.data.byteOffset, off, `fixture: view is ${off}-byte unaligned`);
    const up = createGlyphAtlasUploader({ page, textureManager: tm });
    up.flush();
    const handle = up.getTexture(0);
    // Aligned rect origin (x=0,y=0 offsets are 4-aligned in view space), so
    // the word path must additionally require view byteOffset alignment and
    // fall back bytewise instead of throwing RangeError.
    up.markDirty(0, { x: 0, y: 0, w: 16, h: 16 });
    assert.equal(up.flush().textureUploads, 0, `offset ${off}: unchanged rect dedupes without throwing`);
    const idx = 4 * W + 4;
    page.data[idx] = 77;
    up.markDirty(0, { x: 0, y: 0, w: 16, h: 16 });
    assert.equal(up.flush().textureUploads, 1, `offset ${off}: changed rect uploads once`);
    assert.equal(handle.backing[idx], 77, `offset ${off}: changed byte lands pixel-exact`);
    up.destroyAll();
  }
  // Same unaligned-subarray case via new Uint8Array(buf, 1, N) at an aligned rect origin.
  {
    const W = 128;
    const H = 128;
    const buf = new ArrayBuffer(W * H + 1);
    const full = new Uint8Array(buf).fill(5);
    const gl = createMockGL();
    const tm = createTextureManager({ gl });
    const page = { width: W, height: H, format: 'r8', pageIndex: 0, data: new Uint8Array(buf, 1, W * H) };
    assert.equal(page.data.byteOffset, 1);
    const up = createGlyphAtlasUploader({ page, textureManager: tm });
    up.flush();
    up.markDirty(0, { x: 4, y: 4, w: 16, h: 16 });
    assert.equal(up.flush().textureUploads, 0, 'Uint8Array(buf,1,N) page dedupes without throwing');
    full[1 + 4 * W + 4] = 88;
    up.markDirty(0, { x: 4, y: 4, w: 16, h: 16 });
    assert.equal(up.flush().textureUploads, 1, 'Uint8Array(buf,1,N) changed rect uploads');
    assert.equal(up.getTexture(0).backing[4 * W + 4], 88);
    up.destroyAll();
  }
});
