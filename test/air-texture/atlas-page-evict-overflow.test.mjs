// M1037: atlas page-overflow eviction + dirty-upload failure retention.
// Scope: texture-manager / atlas-dirty behavior only (glyph-page + air-font
// allocator behavior is the system context documented in the header).
// Pure Node mock GL — no Chrome.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import {
  coalesceDirtyRects,
  createAtlasUploadBatcher,
  normalizeDirtyRect,
} from '../../src/air-texture/atlas-dirty.mjs';
import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';
import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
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

function makeGlyph(key, cp, w, h, fill) {
  return {
    key, codePoint: cp, width: w, height: h,
    data: new Uint8Array(w * h).fill(fill & 0xff),
    bearingX: 1, baselineY: h - 2, advancePx: w + 2,
  };
}

// ---------------------------------------------------------------------------
// (1) Page overflow: glyph-atlas allocator (system context) never returns a
//     blank quad — null + structured lastError, or LRU whole-page eviction.
// ---------------------------------------------------------------------------

test('M1037 fill: small glyph atlas fills page 0, opens page 1, never returns blank UV for a cached glyph', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, format: 'r8', maxPages: 2, overflowPolicy: 'fail' });
  const infos = [];
  for (let i = 0; i < 40; i += 1) {
    const info = atlas.addGlyph(makeGlyph(`cn${i}`, 0x4e00 + i, 14, 14, 40 + i));
    if (!info) {
      // Deterministic failure — must carry a structured reason, never a
      // fabricated {pageIndex:0,x:0,y:0,w:0,h:0} blank quad.
      const err = atlas.lastError || atlas.getLastError?.();
      assert.ok(err, 'failed alloc exposes lastError');
      assert.equal(err.code, 'max-pages');
      break;
    }
    infos.push(info);
  }
  assert.ok(infos.length > 4, `packed several glyphs before overflow (${infos.length})`);
  assert.ok(new Set(infos.map((g) => g.pageIndex)).size >= 2 || infos.length === 40, 'second page opened before failing, or everything fit');
  // Every returned glyph has a real non-empty rect inside its page bounds.
  const pages = atlas.getPages();
  for (const g of infos) {
    assert.ok(g.width > 0 && g.height > 0, `glyph ${g.key} has non-zero size`);
    const page = pages[g.pageIndex];
    assert.ok(page, `page ${g.pageIndex} exists for ${g.key}`);
    assert.ok(g.x >= 0 && g.y >= 0 && g.x + g.width <= page.width && g.y + g.height <= page.height,
      `glyph ${g.key} rect inside page ${g.pageIndex}`);
    assert.ok(g.u1 > g.u0 && g.v1 > g.v0, `glyph ${g.key} UV non-empty`);
  }
  // Cached glyphs still resolve to the SAME rect (no silent remap to blank).
  for (const g of infos.slice(0, 3)) {
    const again = atlas.getGlyph(g.key);
    assert.ok(again);
    assert.equal(again.pageIndex, g.pageIndex);
    assert.equal(again.x, g.x);
    assert.equal(again.y, g.y);
  }
});

test('M1037 evict-lru: overflow at maxPages evicts whole LRU page and invalidates its old keys (no dangling UV)', () => {
  // Distinct keys/codePoints per glyph (see probe: 64x64 pad2 fits 4x 20x20
  // per page, so 6 glyphs = 4 on p0 + 2 on p1). tryPlaceOnPage scans pages
  // newest-first, so overflow only triggers once BOTH pages are full.
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, format: 'r8', maxPages: 2, overflowPolicy: 'evict-lru' });
  const early = [];
  for (let i = 0; i < 8; i += 1) {
    const info = atlas.addGlyph(makeGlyph(`early-${i}`, 0x5000 + i * 7, 20, 20, 50 + i));
    assert.ok(info, `early-${i} placed`);
    early.push(info);
  }
  assert.equal(atlas.getPages().length, 2, 'both pages created and filled');
  assert.equal(new Set(early.map((g) => g.pageIndex)).size, 2);
  // Touch every page-0 glyph AFTER page-1 glyphs were added: victim selection
  // picks the page whose OLDEST glyph lastUsed is smallest (glyph-atlas.mjs
  // pickEvictionVictim), so page 1 (last touched at add time) becomes victim.
  for (const g of early) if (g.pageIndex === 0) atlas.getGlyph(g.key);
  const before = new Map(early.map((g) => [g.key, { pageIndex: g.pageIndex, x: g.x, y: g.y }]));
  // Both pages full -> next alloc must evict (pages never exceeds maxPages).
  const placed = atlas.addGlyph(makeGlyph('late-0', 0x6000, 20, 20, 90));
  assert.ok(placed, 'late glyph placed after LRU eviction');
  assert.ok(atlas.getPages().length <= 2, 'maxPages cap respected');
  const page = atlas.getPages()[placed.pageIndex];
  assert.ok(placed.x + placed.width <= page.width && placed.y + placed.height <= page.height,
    'new glyph has a real in-bounds rect on the evicted page');
  assert.ok(placed.width > 0 && placed.height > 0 && placed.u1 > placed.u0 && placed.v1 > placed.v0,
    'new glyph UV is non-empty (never a blank 0,0 quad)');
  assert.equal(placed.pageIndex, 1, 'LRU victim is the least-recently-touched page');
  // Every key that lived on the evicted page is invalidated (whole-page
  // clear); keys on the surviving page still resolve to their ORIGINAL rect.
  for (const [key, rect] of before) {
    const now = atlas.getGlyph(key);
    if (rect.pageIndex === placed.pageIndex) {
      assert.equal(now, null, `evicted key ${key} invalidated, no dangling UV`);
    } else {
      assert.ok(now, `surviving key ${key} still cached`);
      assert.equal(now.pageIndex, rect.pageIndex);
      assert.equal(now.x, rect.x);
      assert.equal(now.y, rect.y);
    }
  }
  // Re-adding an evicted key re-rasterizes to a REAL rect (never blank quad).
  const readded = atlas.addGlyph(makeGlyph('early-4', 0x5000 + 4 * 7, 20, 20, 54));
  assert.ok(readded && readded.width > 0 && readded.u1 > readded.u0);
});

test('M1037 texture-manager budget: release() always destroys sole-ref immediately (even with pending); releaseToZero() opts into deferred eviction', () => {
  const gl = createMockGL();
  // 64x64 r8 = 4096 bytes each; budget holds exactly 2 pages.
  const tm = createTextureManager({ gl, maxTextureBytes: 8192 });
  const p0 = tm.createTexture({ key: 'page0', width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(11) });
  const p1 = tm.createTexture({ key: 'page1', width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(22) });

  // Pending uploads never defer release(): a released page's dirty rects are
  // dropped with it (destroyRecord clears atlasBatcher) and its budget freed.
  tm.updateSubTexture(p0, { x: 2, y: 2, width: 4, height: 4, data: new Uint8Array(16).fill(99), defer: true });
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1);
  const h0 = tm.getTextureHandle(p0);
  assert.equal(tm.release(p0), true, 'sole-reference release destroys immediately');
  assert.equal(tm.has(p0), false);
  assert.equal(h0.deleted, true, 'GL texture deleted immediately');
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 0, 'dead texture pending rects cleared');
  assert.equal(tm.getBudgetStats().totalTextureBytes, 4096, 'bytes unaccounted immediately');

  // Keyed recreate after release gets a brand-new texture and fresh pixels.
  const p0b = tm.createTexture({ key: 'page0', width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(55) });
  assert.notEqual(p0b, p0, 'new texId after immediate release');
  assert.equal(tm.getTextureHandle(p0b).backing[0], 55);

  // Explicit opt-in eviction candidate: releaseToZero keeps it zero-ref and
  // evictable under budget pressure, while live p0b is untouched.
  assert.equal(tm.releaseToZero(p1), true);
  assert.equal(tm.has(p1), true, 'releaseToZero parks record for budget eviction');
  const p2 = tm.createTexture({ key: 'page2', width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(33) });
  assert.ok(p2 > 0);
  assert.equal(tm.has(p1), false, 'zero-ref parked page evicted under budget pressure');
  assert.equal(tm.has(p0b), true, 'live referenced page never evicted');
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 1);
  assert.equal(tm.getBudgetStats().totalTextureBytes, 8192, 'budget met exactly after eviction');
  assert.equal(tm.getCumulativeStats().budgetRejections, 0, 'eviction freed room — no hard reject needed');

  // Keyed recreate on a zero-ref parked record never resurrects stale pixels.
  assert.equal(tm.releaseToZero(p0b), true);
  tm.updateSubTexture(p0b, { x: 0, y: 0, width: 4, height: 4, data: new Uint8Array(16).fill(77), defer: true });
  const p0c = tm.createTexture({ key: 'page0', width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(200) });
  assert.notEqual(p0c, p0b, 'zero-ref byKey record is replaced, not reused');
  assert.equal(tm.getTextureHandle(p0c).backing[0], 200, 'new pixels uploaded (no stale data)');
  assert.equal(tm.getTextureInfo(p0c).refCount, 1);

  // Multi-ref records survive a single release entirely (still live).
  tm.acquire(p2);
  assert.equal(tm.release(p2), false);
  assert.equal(tm.getTextureInfo(p2).refCount, 1);
  assert.equal(tm.has(p2), true);
  tm.destroyAll();
});

test('M1037 P1-1 uploader repack with pending dirty rects and exact 2-page budget: no RangeError, no leak, fresh pixels', () => {
  // Real createGlyphAtlas + real createGlyphAtlasUploader + real manager,
  // reproducing the review's exact reproduction 1 on a 2-page budget.
  const gl = createMockGL();
  const tm = createTextureManager({ gl, maxTextureBytes: 8192 });
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, format: 'r8', maxPages: 2 });
  const up = createGlyphAtlasUploader({ gl, textureManager: tm, atlas });

  for (let i = 0; i < 8; i += 1) atlas.addGlyph(makeGlyph(`init-${i}`, 0x4e00 + i, 20, 20, 30 + i));
  up.flush();
  assert.equal(atlas.getPages().length, 2);
  assert.equal(tm.getBudgetStats().totalTextureBytes, 8192);

  // Queue pending dirty rects on live textures, then force a full repack.
  for (const texId of [1, 2]) {
    tm.queueAtlasUpdate(texId, { x: 1, y: 1, w: 4, h: 4, data: new Uint8Array(16).fill(250) });
  }
  atlas.clear();
  for (let i = 0; i < 8; i += 1) atlas.addGlyph(makeGlyph(`repack-${i}`, 0x6e00 + i, 20, 20, 60 + i));
  assert.doesNotThrow(() => up.flush(), 'repack on exact budget must not throw RangeError');
  assert.equal(tm.getBudgetStats().totalTextureBytes, 8192, 'byte accounting matches live pages');
  assert.equal(gl.textures.filter((t) => !t.deleted).length, 2, 'exactly 2 live GL textures after repack');
  assert.equal(up.getTexture(0) !== null && up.getTexture(1) !== null, true);
  up.destroyAll();
});

test('M1037 P1-1 uploader page replacement under default (uncapped) budget never leaks GL textures', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl }); // maxTextureBytes defaults to Infinity
  const page0 = { width: 64, height: 64, format: 'r8', pageIndex: 0, data: new Uint8Array(4096).fill(11) };
  let current = page0;
  const up = createGlyphAtlasUploader({ gl, textureManager: tm, atlas: { getPages: () => [current] } });

  up.flush();
  for (let cycle = 0; cycle < 5; cycle += 1) {
    for (let id = 1; id < 50; id += 1) {
      if (tm.has(id)) tm.queueAtlasUpdate(id, { x: 0, y: 0, w: 4, h: 4, data: new Uint8Array(16).fill(cycle + 1) });
    }
    current = { width: 64, height: 64, format: 'r8', pageIndex: 0, data: new Uint8Array(4096).fill(20 + cycle) };
    assert.doesNotThrow(() => up.flush());
    assert.equal(gl.textures.filter((t) => !t.deleted).length, 1, `cycle ${cycle}: exactly one live GL texture`);
    assert.equal(tm.getBudgetStats().totalTextureBytes, 4096, `cycle ${cycle}: no byte leak`);
  }
  const created = gl.callsTo('createTexture').length;
  const deleted = gl.callsTo('deleteTexture').length;
  assert.equal(created, 6);
  assert.equal(deleted, 5, '5 replaced textures deleted; 1 current texture remains');
  up.destroyAll();
});

test('M1037 texture-manager budget (P2-2): nothing evictable -> hard RangeError reject (legacy contract), live pages untouched', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl, maxTextureBytes: 8192 });
  const p0 = tm.createTexture({ width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(11) });
  const p1 = tm.createTexture({ width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(22) });

  // Both pages live (refCount>=1): eviction is illegal and the budget
  // cannot be met, so createTexture hard-rejects deterministically. The
  // caller (uploader/glyph-atlas) must evict a page first — release ->
  // flush -> evict — instead of receiving a silently over-budget page.
  assert.throws(
    () => tm.createTexture({ width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(33) }),
    /budget exceeded/,
  );
  assert.equal(tm.has(p0), true, 'live page0 never evicted');
  assert.equal(tm.has(p1), true, 'live page1 never evicted');
  assert.equal(tm.getBudgetStats().totalTextureBytes, 8192, 'no phantom bytes leaked by the reject');
  assert.equal(tm.getBudgetStats().budgetRejections, 1);
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 0, 'nothing was evicted to make room');
  assert.equal(gl.callsTo('createTexture').length, 2, 'budget checked before gl.createTexture');

  // Release page0 (no pending -> immediate destroy, legacy ledger contract),
  // then the same allocation fits again.
  assert.equal(tm.release(p0), true, 'clean sole-reference release destroys immediately');
  assert.equal(tm.has(p0), false);
  const p2 = tm.createTexture({ width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(33) });
  assert.ok(p2 > 0);
  assert.equal(tm.getBudgetStats().totalTextureBytes, 8192);
  tm.destroyAll();
});

test('M1037 (P2-2) uploader integration: evicted page releases cleanly; next pages fit the budget without escaping RangeError', () => {
  // End-to-end through the REAL production owner (atlas-texture-uploader,
  // read-only in this mission): flush() releases vanished pages via
  // manager.release(), which destroys immediately and returns budget
  // headroom for the next page. When every page is live and budget is full,
  // createTexture hard-rejects deterministically rather than blanking a glyph.
  const gl = createMockGL();
  const tm = createTextureManager({ gl, maxTextureBytes: 8192 }); // exactly two 64x64 r8 pages
  const mkPage = (idx, fill) => ({
    width: 64, height: 64, format: 'r8', pageIndex: idx,
    data: new Uint8Array(4096).fill(fill), glyphCount: 1,
  });
  const page0 = mkPage(0, 11);
  const page1 = mkPage(1, 22);
  const page2 = mkPage(2, 33);
  const page3 = mkPage(3, 44);
  let pages = [page0];
  const atlasSim = { getPages: () => pages };
  const up = createGlyphAtlasUploader({ gl, textureManager: tm, atlas: atlasSim });

  up.flush();
  const page0TexId = 1;
  assert.equal(tm.has(page0TexId), true);

  // Page 1 opens: budget exactly full (2 pages), page0 still live.
  pages = [page0, page1];
  up.flush();
  assert.equal(tm.getBudgetStats().totalTextureBytes, 8192);
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 0);

  // Page 0 vanishes (glyph-atlas evict-lru): flush releases its texture.
  // No pending uploads remain (flush-before-release), so the release
  // destroys immediately and the freed budget is reusable.
  pages = [page1];
  up.flush();
  assert.equal(tm.has(page0TexId), false, 'evicted page texture destroyed on clean release');
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 0, 'clean release is accounting, not eviction');

  // Page 2 opens into the freed budget — no RangeError escapes the flush.
  pages = [page1, page2];
  assert.doesNotThrow(() => up.flush());
  assert.ok(up.getTexture(2), 'page2 got a real GL texture (never a blank quad)');
  assert.equal(tm.getBudgetStats().totalTextureBytes, 8192);

  // All-live overflow: page 3 arrives while pages 1+2 are still live and
  // nothing is evictable. createTexture hard-rejects deterministically
  // (legacy contract) — the uploader must surface it rather than silently
  // mapping page-3 glyphs onto a blank quad.
  pages = [page1, page2, page3];
  assert.throws(() => up.flush(), /budget exceeded/);
  assert.equal(tm.getBudgetStats().budgetRejections, 1);
  assert.ok(up.getTexture(1) && up.getTexture(2), 'live pages 1 and 2 never evicted');
  assert.equal(up.getTexture(3), null, 'page3 has no texture until a slot frees — never a fake blank one');
  up.destroyAll();
});

test('M1037 evictUnusedTexture: deterministic oldest-first, skips pending-upload textures', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl, maxTextureBytes: 1024 * 1024 });
  const a = tm.createTexture({ width: 8, height: 8, format: 'r8', data: new Uint8Array(64) });
  const b = tm.createTexture({ width: 8, height: 8, format: 'r8', data: new Uint8Array(64) });
  assert.equal(tm.evictUnusedTexture(), null, 'nothing zero-ref yet');
  assert.equal(tm.releaseToZero(a), true);
  assert.equal(tm.releaseToZero(b), true);
  // a has pending dirty rect -> not evictable; b evicted first despite newer id.
  tm.updateSubTexture(a, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(4).fill(9), defer: true });
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1);
  assert.equal(tm.evictUnusedTexture(), b, 'pending texture skipped, clean zero-ref evicted');
  assert.equal(tm.has(b), false);
  assert.equal(tm.has(a), true);
  tm.flushAtlasUploads();
  assert.equal(tm.evictUnusedTexture(), a, 'after flush, zero-ref a evictable');
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 2);
  tm.destroyAll();
});
